package drive

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"io/fs"
	"os"
	"time"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

type storageEntryKind uint8

const (
	storageEntryMissing storageEntryKind = iota
	storageEntryFile
	storageEntryFolder
	storageEntryOther
)

// storageEntry describes a live file or folder observed directly on a Storage Backend.
type storageEntry struct {
	RelPath     string
	Name        string
	Kind        storageEntryKind
	Size        int64
	ModifiedAt  time.Time
	Version     string // Backend-native live version fingerprint (selfWriteFingerprint or s3Version).
	ContentETag string // Strong ETag for HTTP GET/HEAD /content and InspectLiveFile.
	WriteETag   string // Strong ETag for optimistic-concurrency writes (Uploads, TUS, Notes).
	RawETag     string // Raw S3 ETag when backed by S3; empty on Local.
	LocalInfo   fs.FileInfo
	LocalID     string
}

type storageChild struct {
	Name string
	Kind storageEntryKind
}

type storageStatOptions struct {
	// Kind hints whether the caller expects "file" or "folder" (empty accepts either).
	Kind string
	// LocalIdentity, when set on a folder stat, verifies the local directory inode matches.
	LocalIdentity string
	// FallbackModifiedNs supplies the indexed modification time for virtual S3 folders.
	FallbackModifiedNs int64
	// VerifyFolderPresence checks that an S3 folder prefix contains at least one object.
	VerifyFolderPresence bool
	// RequireETag rejects S3 file responses with an empty ETag as ErrUnavailable.
	RequireETag bool
	// MetadataOnly inspects local file metadata via Lstat without opening file bytes
	// (used for upload conflict checks where an unreadable existing file is still a conflict).
	MetadataOnly bool
}

type storageReadOptions struct {
	ItemID            string
	Name              string
	LocalVersion      string
	ContentHash       string
	ExpectedVersion   string
	ExpectedRawETag   string
	ExpectedSize      int64
	CheckExpectedSize bool
	RequireETag       bool
	SharedRoot        *sqlcgen.DriveItem
	SharedRelative    string
	Immediate         bool
}

type storageReadResult struct {
	Content   *Content
	WriteETag string
}

type storageStagedWrite struct {
	Staging          *os.Root
	Stage            string
	Sibling          string
	ParentPath       string
	Name             string
	KeepBoth         bool
	IfMatch          string
	ExactName        bool
	PreserveMode     bool
	ContentSHA256    string
	NoteProjection   *noteProjection
	DriveContentTags *[]string
}

type storageWriteResult struct {
	Found     foundItem
	WriteETag string
	Partial   bool
}

type storageFolderResult struct {
	Created     *foundItem
	Existing    *foundItem
	DeleteToken string
}

type storageDeleteOptions struct {
	IsDir         bool
	ExpectedInfo  fs.FileInfo
	IfMatch       string
	MutationToken string
}

type versionCheckedReader interface {
	checkVersion() error
}

// storageBackend is Drive's narrow internal seam over the Local filesystem and
// S3-compatible object storage for primitives that share one shape.
// Local atomic moves and asynchronous checkpointed S3 copy+delete jobs remain
// explicitly outside this interface. Implementations never touch SQLite.
type storageBackend interface {
	Kind() string
	Close() error

	Stat(ctx context.Context, relPath string, opts storageStatOptions) (storageEntry, error)
	OpenRead(ctx context.Context, relPath string, opts storageReadOptions) (storageReadResult, error)
	RequireFolder(ctx context.Context, relPath string) error
	LookupEquivalentChild(ctx context.Context, parentPath, name, except string) (storageChild, error)
	CreateFolder(ctx context.Context, parentPath, name string, reuseExisting bool) (storageFolderResult, error)
	WriteStaged(ctx context.Context, req storageStagedWrite) (storageWriteResult, error)
	DeleteEntry(ctx context.Context, relPath string, opts storageDeleteOptions) error
}

func readNoteFromBackend(ctx context.Context, backend storageBackend, row sqlcgen.DriveItem, folders []sqlcgen.DriveItem) (NoteDocument, error) {
	return readNoteFromBackendWithHook(ctx, backend, row, folders, nil)
}

func readNoteFromBackendWithHook(ctx context.Context, backend storageBackend, row sqlcgen.DriveItem, folders []sqlcgen.DriveItem, onOpen func(*Content, error)) (NoteDocument, error) {
	for range 2 {
		res, err := backend.OpenRead(ctx, row.RelPath, storageReadOptions{
			ItemID:       row.ID,
			Name:         row.Name,
			LocalVersion: row.LocalVersion,
			ContentHash:  row.ContentHash,
			RequireETag:  true,
		})
		if onOpen != nil {
			onOpen(res.Content, err)
		}
		if err != nil {
			return NoteDocument{}, err
		}
		if res.Content.Size > MaxNoteBytes {
			_ = res.Content.Reader.Close()
			return NoteDocument{}, ErrNoteTooLarge
		}
		raw, readErr := io.ReadAll(io.LimitReader(res.Content.Reader, MaxNoteBytes+1))
		var verifyErr error
		if readErr == nil {
			if checked, ok := res.Content.Reader.(versionCheckedReader); ok {
				verifyErr = checked.checkVersion()
			}
		}
		closeErr := res.Content.Reader.Close()
		if errors.Is(readErr, ErrContentChanged) || errors.Is(verifyErr, ErrContentChanged) {
			continue
		}
		if readErr != nil {
			return NoteDocument{}, readErr
		}
		if verifyErr != nil {
			return NoteDocument{}, verifyErr
		}
		if closeErr != nil {
			return NoteDocument{}, closeErr
		}
		if len(raw) > MaxNoteBytes {
			return NoteDocument{}, ErrNoteTooLarge
		}
		if !utf8.Valid(raw) {
			return NoteDocument{}, ErrInvalidUTF8
		}
		summary, inFolder := noteSummaryView(row, folders)
		summary.SizeBytes = int64(len(raw))
		summary.ModifiedAt = res.Content.ModifiedAt
		return NoteDocument{
			NoteSummary:  summary,
			ETag:         res.WriteETag,
			InNoteFolder: inFolder,
			Content:      string(raw),
		}, nil
	}
	return NoteDocument{}, ErrContentChanged
}

func uploadConflictFromBackend(ctx context.Context, backend storageBackend, parentPath, name string, stale bool) (*UploadConflict, error) {
	conflict := &UploadConflict{Stale: stale}
	child, err := backend.LookupEquivalentChild(ctx, parentPath, name, "")
	if err != nil || child.Name == "" {
		return conflict, err
	}
	conflict.Name = child.Name
	if child.Kind != storageEntryFile {
		return conflict, nil
	}
	entry, err := backend.Stat(ctx, itemPath(parentPath, child.Name), storageStatOptions{Kind: "file", MetadataOnly: true})
	if errors.Is(err, ErrNotFound) {
		return &UploadConflict{Stale: stale}, nil
	}
	if err != nil {
		return nil, err
	}
	conflict.ETag = entry.WriteETag
	conflict.ModifiedAt = entry.ModifiedAt
	return conflict, nil
}

func (s *Service) openReadBackend(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (storageBackend, error) {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return nil, err
	}
	slug, err := q.GetDriveStorageSlug(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if target, ok := s.resolveS3Target(workspaceID, slug); ok {
		return s.newS3ReadBackend(target), nil
	}
	root, err := s.openWorkspace(workspaceID, slug)
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, ErrUnsafePath) {
		return nil, ErrUnavailable
	}
	if err != nil {
		return nil, err
	}
	return newLocalStorageBackend(root, workspaceID, true), nil
}
