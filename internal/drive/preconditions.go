package drive

import (
	"context"
	"io/fs"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// MutationConflict reports that a targeted Drive item's live write_etag did not
// match the caller's If-Match or expected_write_etag precondition.
type MutationConflict struct {
	ItemID       string
	Name         string
	ExpectedETag string
	CurrentETag  string
	ModifiedAt   time.Time
}

func (e *MutationConflict) Error() string {
	return "drive: item version changed"
}

// MutationOptions configures optional optimistic-concurrency preconditions and
// transactional idempotency hooks for Drive rename, transfer, and trash
// mutations across both Local Disk and S3 Storage Backends.
type MutationOptions[T any] struct {
	// IfMatch is the optional strong write_etag precondition for single-item
	// rename (PATCH /api/v1/drive/items/{id}).
	IfMatch string

	// ExpectedWriteETags maps Drive item IDs to their expected strong write_etag
	// for bulk transfer (POST /api/v1/drive/items/transfer) and bulk soft Trash
	// (POST /api/v1/drive/trash).
	ExpectedWriteETags map[string]string

	// Before runs under the Workspace mutation lock (and before staging on
	// local copy) to authorize and load any saved idempotency replay.
	// Returning a non-nil outcome short-circuits the mutation.
	Before func(context.Context) (*MutationOutcome[T], error)

	// Remember persists the encrypted idempotency response inside the exact
	// same SQLite write transaction as the local index commit or S3 job enqueue.
	Remember func(context.Context, *sqlcgen.Queries, MutationOutcome[T]) error

	// UpdateRemember refreshes an already-committed idempotency response after
	// post-commit incoming link rewrites finish under the Workspace lock.
	UpdateRemember func(context.Context, *sqlcgen.Queries, MutationOutcome[T]) error
}

func checkLocalWriteETag(workspaceID string, row sqlcgen.DriveItem, info fs.FileInfo, expected string) error {
	if expected == "" {
		return nil
	}
	if row.Kind != "file" || info == nil || !info.Mode().IsRegular() {
		return &MutationConflict{
			ItemID:       row.ID,
			Name:         row.Name,
			ExpectedETag: expected,
		}
	}
	current := uploadETag(workspaceID, row.RelPath, info)
	if current != expected {
		return &MutationConflict{
			ItemID:       row.ID,
			Name:         row.Name,
			ExpectedETag: expected,
			CurrentETag:  current,
			ModifiedAt:   info.ModTime().UTC(),
		}
	}
	return nil
}

func checkS3WriteETag(ctx context.Context, backend *s3StorageBackend, row sqlcgen.DriveItem, expected string) error {
	if expected == "" {
		return nil
	}
	if row.Kind != "file" {
		return &MutationConflict{
			ItemID:       row.ID,
			Name:         row.Name,
			ExpectedETag: expected,
		}
	}
	meta, err := backend.liveFile(ctx, row)
	if err != nil {
		return err
	}
	current := s3ContentETag(meta)
	if current != expected {
		return &MutationConflict{
			ItemID:       row.ID,
			Name:         row.Name,
			ExpectedETag: expected,
			CurrentETag:  current,
			ModifiedAt:   meta.LastModified.UTC(),
		}
	}
	return nil
}
