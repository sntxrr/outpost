package drive

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"time"

	"golang.org/x/sys/unix"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

var ErrContentChanged = errors.New("drive: content changed during read")

// LiveFileInfo describes a live regular file verified directly on the Storage Backend.
type LiveFileInfo struct {
	Name       string
	Size       int64
	ModifiedAt time.Time
	ETag       string
}

// InspectLiveFile verifies that an indexed visible file still exists as a
// regular file on the Storage Backend and returns its live metadata.
func (s *Service) InspectLiveFile(ctx context.Context, workspaceID, itemID string) (LiveFileInfo, error) {
	unlock := s.lockWorkspace(workspaceID)
	row, backend, err := s.resolveBrowsableReadBackend(ctx, workspaceID, itemID, false)
	if err != nil {
		unlock()
		return LiveFileInfo{}, err
	}
	defer backend.Close()
	if row.Kind != "file" {
		unlock()
		return LiveFileInfo{}, ErrNotFound
	}
	if backend.Kind() == StorageBackendS3 {
		unlock()
	} else {
		defer unlock()
	}
	entry, err := backend.Stat(ctx, row.RelPath, storageStatOptions{Kind: "file"})
	if backend.Kind() == StorageBackendS3 {
		s.reconcileS3ReadStat(ctx, workspaceID, row, entry, err)
	}
	if err != nil {
		return LiveFileInfo{}, err
	}
	return LiveFileInfo{
		Name:       row.Name,
		Size:       entry.Size,
		ModifiedAt: entry.ModifiedAt,
		ETag:       entry.ContentETag,
	}, nil
}

// Content is an opened representation of a live file. The caller owns Reader
// and must close it. Authorization for the Workspace and item stays with the
// caller, so previews and Share Links can apply their own access policies.
type Content struct {
	ID         string
	Name       string
	Path       string
	Size       int64
	ModifiedAt time.Time
	ETag       string
	WriteETag  string
	Reader     io.ReadSeekCloser

	contentHash     string
	thumbnailOrigin string
	thumbnailS3Tag  string
}

func (s *Service) OpenContent(ctx context.Context, workspaceID, itemID string) (*Content, error) {
	return s.OpenBrowsableContent(ctx, workspaceID, itemID, false)
}

func (s *Service) OpenBrowsableContent(ctx context.Context, workspaceID, itemID string, showHidden bool) (*Content, error) {
	s.TouchWorkspace(workspaceID)
	return s.openBrowsableContent(ctx, workspaceID, itemID, showHidden)
}

func (s *Service) openBrowsableContent(ctx context.Context, workspaceID, itemID string, showHidden bool) (*Content, error) {
	unlock := s.lockWorkspace(workspaceID)
	row, backend, err := s.resolveBrowsableReadBackend(ctx, workspaceID, itemID, showHidden)
	if err != nil {
		unlock()
		return nil, err
	}
	defer backend.Close()
	if row.Kind != "file" {
		unlock()
		return nil, ErrNotFound
	}
	if backend.Kind() == StorageBackendS3 {
		unlock()
	} else {
		defer unlock()
	}
	res, err := backend.OpenRead(ctx, row.RelPath, storageReadOptions{
		ItemID:       row.ID,
		Name:         row.Name,
		LocalVersion: row.LocalVersion,
		ContentHash:  row.ContentHash,
	})
	if backend.Kind() == StorageBackendS3 {
		s.reconcileS3ReadContent(ctx, workspaceID, row, res.Content, err)
	}
	if err != nil {
		return nil, err
	}
	return res.Content, nil
}

type contentReader struct {
	section *io.SectionReader
	file    *os.File
	version string
}

func (r *contentReader) Read(p []byte) (int, error) {
	n, err := r.section.Read(p)
	if n == 0 {
		return n, err
	}
	// Drop this chunk if an external in-place edit changed the file after
	// it was opened. A resumed range must never mix two file versions.
	if err := r.checkVersion(); err != nil {
		return 0, err
	}
	return n, err
}

func (r *contentReader) ReadAt(p []byte, off int64) (int, error) {
	n, err := r.section.ReadAt(p, off)
	if n == 0 {
		return n, err
	}
	if verr := r.checkVersion(); verr != nil {
		return 0, verr
	}
	return n, err
}

func (r *contentReader) checkVersion() error {
	info, statErr := r.file.Stat()
	if statErr != nil || selfWriteFingerprint(info) != r.version {
		return errors.Join(ErrContentChanged, statErr)
	}
	return nil
}

func (r *contentReader) Seek(offset int64, whence int) (int64, error) {
	return r.section.Seek(offset, whence)
}

func (r *contentReader) Close() error { return r.file.Close() }

func contentETag(version string) string {
	// Includes the storage identity and change time. Restoring the mtime
	// after a same-size edit must not validate an older byte range.
	return fmt.Sprintf(`"%x"`, sha256.Sum256([]byte(version)))
}

// resolveReadSelection pairs the index rows with their current Storage Backend.
// Callers hold the mutation lock and release it before streaming file bytes.
func (s *Service) resolveReadSelection(ctx context.Context, workspaceID string, ids []string) (storageBackend, []sqlcgen.DriveItem, error) {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return nil, nil, err
	}
	q := s.store.Queries()
	rows := make([]sqlcgen.DriveItem, 0, len(ids))
	for _, itemID := range ids {
		row, err := findVisibleItem(ctx, q, workspaceID, itemID)
		if err != nil {
			return nil, nil, err
		}
		rows = append(rows, row)
	}
	backend, err := s.openReadBackend(ctx, q, workspaceID)
	return backend, rows, err
}

func (s *Service) resolveBrowsableReadBackend(ctx context.Context, workspaceID, itemID string, showHidden bool) (sqlcgen.DriveItem, storageBackend, error) {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return sqlcgen.DriveItem{}, nil, err
	}
	q := s.store.Queries()
	row, err := findBrowsableItem(ctx, q, workspaceID, itemID, showHidden)
	if err != nil {
		return sqlcgen.DriveItem{}, nil, err
	}
	backend, err := s.openReadBackend(ctx, q, workspaceID)
	return row, backend, err
}

func openIndexedParent(root *os.Root, row sqlcgen.DriveItem) (*os.Root, error) {
	if row.Name != path.Base(row.RelPath) || row.RelPath == "." || !fs.ValidPath(row.RelPath) {
		return nil, ErrUnsafePath
	}
	parent, err := openRelativeDirectory(root, path.Dir(row.RelPath))
	return parent, readPathError(err)
}

func readPathError(err error) error {
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, unix.ELOOP) || errors.Is(err, unix.ENOTDIR) {
		return ErrNotFound
	}
	return err
}

func openIndexedFile(root *os.Root, row sqlcgen.DriveItem) (*os.File, fs.FileInfo, error) {
	parent, err := openIndexedParent(root, row)
	if err != nil {
		return nil, nil, err
	}
	defer parent.Close()
	before, err := liveItem(parent, row)
	if err != nil {
		return nil, nil, err
	}
	// Protect the final open against a symlink or FIFO swapped in after lstat.
	file, err := parent.OpenFile(row.Name, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, readPathError(err)
	}
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || !os.SameFile(before, info) {
		file.Close()
		return nil, nil, ErrUnsafePath
	}
	return file, info, nil
}
