package drive

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const (
	MaxSimpleUploadBytes = 25 << 20
	DefaultTUSChunkBytes = 16 << 20
	TUSUploadTTL         = 24 * time.Hour
)

// UploadResult includes the live version immediately after publication.
type UploadResult struct {
	Item
	ETag string `json:"etag"`
}

type UploadConflict struct {
	Stale      bool
	Name       string
	ETag       string
	ModifiedAt time.Time
}

func (e *UploadConflict) Error() string {
	if e.Stale {
		return "drive: file version changed"
	}
	return ErrNameTaken.Error()
}

func (e *UploadConflict) Is(target error) bool {
	return !e.Stale && target == ErrNameTaken
}

type FileCommitOptions struct {
	KeepBoth bool
	IfMatch  string
	// Item-ID writes must use the indexed spelling, even when an equivalent
	// S3 key independently exists.
	exactName     bool
	preserveMode  bool
	skipThumbnail bool
	contentSHA256 string

	// Before runs under the mutation lock after streaming. It can return an
	// earlier result for the same request. Remember commits alongside the
	// new index row and its change record.
	Before   func(context.Context) (*UploadResult, error)
	Remember func(context.Context, *sqlcgen.Queries, UploadResult) error
}

// CreateFile is the create-only byte commit for internal callers.
func (s *Service) CreateFile(ctx context.Context, workspaceID, parentID, name string, source io.Reader) (Item, error) {
	result, err := s.CommitFile(ctx, workspaceID, parentID, name, source, FileCommitOptions{})
	return result.Item, err
}

// CommitFile stages incoming bytes outside the Workspace and publishes them
// through the same mutation lock, index transaction, and SSE path as Drive.
func (s *Service) CommitFile(ctx context.Context, workspaceID, parentID, rawName string, source io.Reader, options FileCommitOptions) (UploadResult, error) {
	name, err := normalizeName(rawName)
	if err != nil {
		return UploadResult{}, err
	}
	if err := s.workspaceStatus(workspaceID); err != nil {
		return UploadResult{}, err
	}
	if err := s.CheckWritable(ctx, workspaceID); err != nil {
		return UploadResult{}, err
	}
	staging, err := s.openUploadStaging()
	if err != nil {
		return UploadResult{}, err
	}
	defer staging.Close()
	stage := s.uploadStagePrefix() + uuid.NewString() + ".tmp"
	contentSHA256, err := stageBytesWithSHA256(staging, stage, cancelableCopy{ctx: ctx, input: source})
	if err != nil {
		return UploadResult{}, err
	}
	defer staging.Remove(stage)
	options.contentSHA256 = contentSHA256

	var replay *UploadResult
	var etag string
	items, err := s.mutate(ctx, workspaceID, func(m *storageMutation) error {
		if options.Before != nil {
			replayed, err := options.Before(ctx)
			replay = replayed
			if err != nil || replay != nil {
				return err
			}
		}
		parentPath, err := m.folderPath(ctx, parentID)
		if err != nil {
			return err
		}
		etag, err = m.commitStagedAt(ctx, staging, stage, stage, parentPath, name, options)
		if etag != "" && options.Remember != nil {
			m.finalize = func(ctx context.Context, q *sqlcgen.Queries, items []Item) error {
				item := firstItem(items)
				item.WriteETag = etag
				return options.Remember(ctx, q, UploadResult{Item: item, ETag: etag})
			}
		}
		return err
	})
	if replay != nil {
		return *replay, err
	}
	item := firstItem(items)
	if etag != "" {
		item.WriteETag = etag
	}
	return UploadResult{Item: item, ETag: etag}, err
}

func liveUploadConflict(parent *os.Root, workspaceID, parentPath, name string, stale bool) (*UploadConflict, error) {
	current := &UploadConflict{Stale: stale}
	existing, err := findEquivalentName(parent, name)
	if err != nil || existing == "" {
		return current, err
	}
	info, err := parent.Lstat(existing)
	if errors.Is(err, fs.ErrNotExist) {
		return current, nil
	}
	if err != nil {
		return nil, err
	}
	current.Name = existing
	if info.Mode().IsRegular() {
		current.ETag = uploadETag(workspaceID, itemPath(parentPath, existing), info)
		current.ModifiedAt = info.ModTime().UTC()
	}
	return current, nil
}

func uploadETag(workspaceID, rel string, info fs.FileInfo) string {
	return uploadETagFromVersion(workspaceID, rel, selfWriteFingerprint(info))
}

func uploadETagFromVersion(workspaceID, rel, version string) string {
	digest := sha256.Sum256([]byte(workspaceID + "\x00" + rel + "\x00" + version))
	return fmt.Sprintf(`"%x"`, digest)
}

func numberedUploadName(name string, n int) string {
	return suffixedName(name, " ("+strconv.Itoa(n)+")", true)
}

func (s *Service) openUploadStaging() (*os.Root, error) {
	data, err := os.OpenRoot(s.dataDir)
	if err != nil {
		return nil, err
	}
	defer data.Close()
	if err := data.Mkdir("uploads", 0o700); err != nil && !errors.Is(err, fs.ErrExist) {
		return nil, err
	}
	return openDirectory(data, "uploads")
}

func (s *Service) uploadStagePrefix() string {
	return ".outpost.upload." + s.stageID + "."
}

func (s *Service) reapPrivateUploads(ctx context.Context) error {
	root, err := s.openUploadStaging()
	if err != nil {
		return err
	}
	defer root.Close()
	dir, err := root.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	for {
		entries, err := dir.ReadDir(128)
		for _, entry := range entries {
			if removeErr := s.reapUploadStage(root, entry.Name(), entry.Type()); removeErr != nil {
				s.logger.WarnContext(ctx, "could not remove abandoned upload stage", "stage", entry.Name(), "error", removeErr)
			}
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
	}
	_, err = s.PruneExpiredUploads(ctx)
	return err
}

func (s *Service) reapLocalStage(parent *os.Root, name string, info fs.FileInfo) error {
	if info.IsDir() {
		return s.reapCopyStage(parent, name, info)
	}
	return s.reapUploadStage(parent, name, info.Mode())
}

func (s *Service) reapUploadStage(parent *os.Root, name string, mode fs.FileMode) error {
	if !mode.IsRegular() {
		return nil
	}
	token, ok := strings.CutPrefix(name, s.uploadStagePrefix())
	if !ok {
		return nil
	}
	token, ok = strings.CutSuffix(token, ".tmp")
	parsed, err := uuid.Parse(token)
	if !ok || err != nil || parsed.String() != token {
		return nil
	}
	if err := parent.Remove(name); !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}
