package drive

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"io/fs"
	"os"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

var ErrUploadLengthExceeded = errors.New("drive: upload chunk exceeds declared length")

// UploadOffsetMismatchError reports the persisted offset when a tus PATCH
// arrives with a stale or out-of-order Upload-Offset header.
type UploadOffsetMismatchError struct {
	Offset int64
}

func (e *UploadOffsetMismatchError) Error() string {
	return "drive: upload offset mismatch"
}

// UploadSession describes a persisted tus v1.0 resumable upload session.
type UploadSession struct {
	ID              string
	WorkspaceID     string
	ParentID        string
	Name            string
	Collision       string
	IfMatch         string
	TotalBytes      int64
	OffsetBytes     int64
	CommittedItemID string
	CommittedETag   string
	CreatedAt       time.Time
	UpdatedAt       time.Time
	ExpiresAt       time.Time
}

// TUSCreateReplay carries the cached session metadata for an idempotent create retry.
type TUSCreateReplay struct {
	ID        string `json:"id"`
	ExpiresAt string `json:"expires_at"`
}

// CreateTUSUploadInput specifies destination, length, collision policy, and
// transactional idempotency hooks for POST /api/v1/uploads.
type CreateTUSUploadInput struct {
	WorkspaceID string
	ParentID    string
	Name        string
	Collision   string
	IfMatch     string
	TotalBytes  int64

	AuthorizeTx func(context.Context, *sqlcgen.Queries) error
	ReplayTx    func(context.Context, *sqlcgen.Queries) (*TUSCreateReplay, error)
	RememberTx  func(context.Context, *sqlcgen.Queries, UploadSession) error
}

// TUSPatchResult reports the updated byte offset and, on the final chunk, the
// atomically committed Drive item.
type TUSPatchResult struct {
	Offset    int64
	ExpiresAt time.Time
	Completed bool
	Committed UploadResult
}

func (s *Service) lockUpload(uploadID string) func() {
	s.uploadLocksMu.Lock()
	lock := s.uploadLocks[uploadID]
	if lock == nil {
		lock = &workspaceMutationLock{}
		s.uploadLocks[uploadID] = lock
	}
	lock.users++
	s.uploadLocksMu.Unlock()
	lock.Lock()
	return func() {
		lock.Unlock()
		s.uploadLocksMu.Lock()
		lock.users--
		if lock.users == 0 {
			delete(s.uploadLocks, uploadID)
		}
		s.uploadLocksMu.Unlock()
	}
}

func (s *Service) tusStagePrefix() string {
	return ".outpost.tus." + s.stageID + "."
}

func (s *Service) tusStageName(uploadID string) string {
	return s.tusStagePrefix() + uploadID + ".part"
}

// CreateTUSUpload validates the destination, creates a private stage file under
// OUTPOST_DATA_DIR/uploads/, and persists the upload session atomically with
// any Idempotency-Key record.
func (s *Service) CreateTUSUpload(ctx context.Context, in CreateTUSUploadInput) (UploadSession, *TUSCreateReplay, error) {
	if in.TotalBytes < 0 {
		return UploadSession{}, nil, ErrInvalidName
	}
	name, err := normalizeName(in.Name)
	if err != nil {
		return UploadSession{}, nil, err
	}
	if err := s.workspaceStatus(in.WorkspaceID); err != nil {
		return UploadSession{}, nil, err
	}
	if err := s.CheckWritable(ctx, in.WorkspaceID); err != nil {
		return UploadSession{}, nil, err
	}

	// Fast-path idempotent replay before checking live collisions so a retried
	// create replays cleanly even if the target file was later committed.
	if in.ReplayTx != nil {
		q := s.store.Queries()
		if in.AuthorizeTx != nil {
			if err := in.AuthorizeTx(ctx, q); err != nil {
				return UploadSession{}, nil, err
			}
		}
		if replayed, err := in.ReplayTx(ctx, q); err != nil || replayed != nil {
			return UploadSession{}, replayed, err
		}
	}

	if err := s.preflightTUSUpload(ctx, in.WorkspaceID, in.ParentID, name, in.Collision, in.IfMatch); err != nil {
		return UploadSession{}, nil, err
	}

	uploadID := id.MustNew(id.PrefixUpload)
	stageName := s.tusStageName(uploadID)
	unlock := s.lockUpload(uploadID)
	defer unlock()

	staging, err := s.openUploadStaging()
	if err != nil {
		return UploadSession{}, nil, err
	}
	defer staging.Close()

	file, err := staging.OpenFile(stageName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return UploadSession{}, nil, err
	}
	if err := file.Close(); err != nil {
		_ = staging.Remove(stageName)
		return UploadSession{}, nil, err
	}
	committed := false
	defer func() {
		if !committed {
			_ = staging.Remove(stageName)
		}
	}()

	var session UploadSession
	var replayed *TUSCreateReplay
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if in.AuthorizeTx != nil {
			if err := in.AuthorizeTx(ctx, q); err != nil {
				return err
			}
		}
		if in.ReplayTx != nil {
			r, err := in.ReplayTx(ctx, q)
			if err != nil || r != nil {
				replayed = r
				return err
			}
		}
		now := s.clock.Now().UTC()
		expiresAt := now.Add(TUSUploadTTL)
		nowStr := db.FormatTime(now)
		expStr := db.FormatTime(expiresAt)
		if err := q.InsertDriveUploadSession(ctx, sqlcgen.InsertDriveUploadSessionParams{
			ID:          uploadID,
			WorkspaceID: in.WorkspaceID,
			ParentID:    in.ParentID,
			Name:        name,
			Collision:   in.Collision,
			IfMatch:     in.IfMatch,
			TotalBytes:  in.TotalBytes,
			OffsetBytes: 0,
			StageName:   stageName,
			CreatedAt:   nowStr,
			UpdatedAt:   nowStr,
			ExpiresAt:   expStr,
		}); err != nil {
			return err
		}
		session = UploadSession{
			ID:          uploadID,
			WorkspaceID: in.WorkspaceID,
			ParentID:    in.ParentID,
			Name:        name,
			Collision:   in.Collision,
			IfMatch:     in.IfMatch,
			TotalBytes:  in.TotalBytes,
			OffsetBytes: 0,
			CreatedAt:   now,
			UpdatedAt:   now,
			ExpiresAt:   expiresAt,
		}
		if in.RememberTx != nil {
			return in.RememberTx(ctx, q, session)
		}
		return nil
	})
	if err != nil {
		return UploadSession{}, nil, err
	}
	if replayed != nil {
		return UploadSession{}, replayed, nil
	}
	committed = true
	return session, nil, nil
}

func (s *Service) preflightTUSUpload(ctx context.Context, workspaceID, parentID, name, collision, ifMatch string) error {
	unlock := s.lockWorkspace(workspaceID)
	defer unlock()
	m, err := s.openMutation(ctx, s.store.Queries(), workspaceID)
	if err != nil {
		return err
	}
	defer m.close()
	parentPath, err := m.folderPath(ctx, parentID)
	if err != nil {
		return err
	}
	if m.enforceShareLinkWall {
		checkPath := itemPath(parentPath, name)
		if ifMatch == "" && collision == "keep_both" {
			checkPath = parentPath
		}
		if err := s.checkShareLinkWriteWallTx(ctx, m.queries.DB(), workspaceID, "", checkPath, false); err != nil {
			return err
		}
	}
	if err := m.backend.RequireFolder(ctx, parentPath); err != nil {
		return err
	}
	if ifMatch == "" && collision != "" {
		return nil
	}
	conflict, err := uploadConflictFromBackend(ctx, m.backend, parentPath, name, ifMatch != "")
	if err != nil {
		return err
	}
	if ifMatch != "" && conflict.ETag != ifMatch || ifMatch == "" && conflict.Name != "" {
		return conflict
	}
	return nil
}

// GetTUSUpload inspects an active, unexpired tus upload session and verifies
// its private stage file on disk.
func (s *Service) GetTUSUpload(ctx context.Context, workspaceID, uploadID string) (UploadSession, error) {
	if !id.IsValid(id.PrefixUpload, uploadID) {
		return UploadSession{}, ErrNotFound
	}
	if err := s.workspaceStatus(workspaceID); err != nil {
		return UploadSession{}, err
	}
	unlock := s.lockUpload(uploadID)
	defer unlock()

	row, err := s.store.Queries().GetDriveUploadSession(ctx, sqlcgen.GetDriveUploadSessionParams{
		WorkspaceID: workspaceID,
		ID:          uploadID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return UploadSession{}, ErrNotFound
	}
	if err != nil {
		return UploadSession{}, err
	}
	session, err := uploadSessionFromRow(row)
	if err != nil {
		return UploadSession{}, err
	}
	if !session.ExpiresAt.After(s.clock.Now().UTC()) {
		return UploadSession{}, ErrNotFound
	}
	if session.CommittedItemID != "" {
		return session, nil
	}

	staging, err := s.openUploadStaging()
	if err != nil {
		return UploadSession{}, err
	}
	defer staging.Close()
	info, err := staging.Lstat(row.StageName)
	if errors.Is(err, fs.ErrNotExist) || err == nil && (!info.Mode().IsRegular() || info.Size() < row.OffsetBytes) {
		return UploadSession{}, ErrNotFound
	}
	if err != nil {
		return UploadSession{}, err
	}
	return session, nil
}

// PatchTUSUpload appends bytes at the expected offset, persists partial progress
// on stream interruption for HEAD recovery, and commits atomically through the
// shared Drive mutation path once all declared bytes arrive.
func (s *Service) PatchTUSUpload(
	ctx context.Context,
	workspaceID, uploadID string,
	offset, contentLength int64,
	body io.Reader,
	authorize func(context.Context, *sqlcgen.Queries) error,
) (TUSPatchResult, error) {
	if !id.IsValid(id.PrefixUpload, uploadID) {
		return TUSPatchResult{}, ErrNotFound
	}
	if err := s.workspaceStatus(workspaceID); err != nil {
		return TUSPatchResult{}, err
	}
	unlock := s.lockUpload(uploadID)
	defer unlock()

	if authorize != nil {
		if err := authorize(ctx, s.store.Queries()); err != nil {
			return TUSPatchResult{}, err
		}
	}

	row, err := s.store.Queries().GetDriveUploadSession(ctx, sqlcgen.GetDriveUploadSessionParams{
		WorkspaceID: workspaceID,
		ID:          uploadID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return TUSPatchResult{}, ErrNotFound
	}
	if err != nil {
		return TUSPatchResult{}, err
	}
	session, err := uploadSessionFromRow(row)
	if err != nil {
		return TUSPatchResult{}, err
	}
	if !session.ExpiresAt.After(s.clock.Now().UTC()) {
		return TUSPatchResult{}, ErrNotFound
	}
	if row.CommittedItemID != "" {
		if offset != row.TotalBytes {
			return TUSPatchResult{}, &UploadOffsetMismatchError{Offset: row.TotalBytes}
		}
		if contentLength > 0 {
			return TUSPatchResult{}, ErrUploadLengthExceeded
		}
		var probe [1]byte
		if n, _ := body.Read(probe[:]); n > 0 {
			return TUSPatchResult{}, ErrUploadLengthExceeded
		}
		return TUSPatchResult{
			Offset:    row.TotalBytes,
			Completed: true,
			Committed: UploadResult{
				Item: Item{ID: row.CommittedItemID, Name: row.Name, WriteETag: row.CommittedEtag},
				ETag: row.CommittedEtag,
			},
		}, nil
	}
	if offset != row.OffsetBytes {
		return TUSPatchResult{}, &UploadOffsetMismatchError{Offset: row.OffsetBytes}
	}

	remaining := row.TotalBytes - row.OffsetBytes
	if contentLength >= 0 && contentLength > remaining {
		return TUSPatchResult{}, ErrUploadLengthExceeded
	}

	staging, err := s.openUploadStaging()
	if err != nil {
		return TUSPatchResult{}, err
	}
	defer staging.Close()

	file, err := staging.OpenFile(row.StageName, os.O_RDWR, 0o600)
	if errors.Is(err, fs.ErrNotExist) {
		return TUSPatchResult{}, ErrNotFound
	}
	if err != nil {
		return TUSPatchResult{}, err
	}
	info, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return TUSPatchResult{}, err
	}
	if !info.Mode().IsRegular() || info.Size() < row.OffsetBytes {
		_ = file.Close()
		return TUSPatchResult{}, ErrNotFound
	}
	if info.Size() > row.OffsetBytes {
		if err := file.Truncate(row.OffsetBytes); err != nil {
			_ = file.Close()
			return TUSPatchResult{}, err
		}
	}
	if _, err := file.Seek(row.OffsetBytes, io.SeekStart); err != nil {
		_ = file.Close()
		return TUSPatchResult{}, err
	}

	written, readErr := appendChunk(ctx, file, body, remaining)
	if readErr == nil && contentLength >= 0 && written != contentLength {
		readErr = io.ErrUnexpectedEOF
	}
	if errors.Is(readErr, ErrUploadLengthExceeded) {
		_ = file.Truncate(row.OffsetBytes)
		_ = file.Sync()
		_ = file.Close()
		return TUSPatchResult{}, ErrUploadLengthExceeded
	}
	if readErr != nil {
		// Persist partial chunk progress so HEAD recovers bytes already flushed
		// before a connection drop, while never committing an interrupted final byte.
		if written > 0 && row.OffsetBytes+written < row.TotalBytes {
			syncErr := file.Sync()
			closeErr := file.Close()
			if syncErr == nil && closeErr == nil {
				if _, persistErr := s.persistPartialOffset(workspaceID, uploadID, row.OffsetBytes, row.OffsetBytes+written, authorize); persistErr != nil {
					truncateStage(staging, row.StageName, row.OffsetBytes)
					s.logger.WarnContext(ctx, "could not persist interrupted tus upload offset", "upload_id", uploadID, "error", persistErr)
				}
			} else {
				truncateStage(staging, row.StageName, row.OffsetBytes)
			}
		} else {
			_ = file.Truncate(row.OffsetBytes)
			_ = file.Close()
		}
		return TUSPatchResult{}, readErr
	}

	if err := errors.Join(file.Sync(), file.Close()); err != nil {
		truncateStage(staging, row.StageName, row.OffsetBytes)
		return TUSPatchResult{}, err
	}

	newOffset := row.OffsetBytes + written
	if newOffset < row.TotalBytes {
		var expiresAt time.Time
		err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if authorize != nil {
				if err := authorize(ctx, q); err != nil {
					return err
				}
			}
			now := s.clock.Now().UTC()
			expiresAt = now.Add(TUSUploadTTL)
			affected, err := q.UpdateDriveUploadOffset(ctx, sqlcgen.UpdateDriveUploadOffsetParams{
				OffsetBytes:   newOffset,
				UpdatedAt:     db.FormatTime(now),
				ExpiresAt:     db.FormatTime(expiresAt),
				WorkspaceID:   workspaceID,
				ID:            uploadID,
				OffsetBytes_2: row.OffsetBytes,
			})
			if err != nil {
				return err
			}
			if affected != 1 {
				return ErrNotFound
			}
			return nil
		})
		if err != nil {
			truncateStage(staging, row.StageName, row.OffsetBytes)
			return TUSPatchResult{}, err
		}
		return TUSPatchResult{Offset: newOffset, ExpiresAt: expiresAt}, nil
	}

	// All declared bytes arrived cleanly: hash the completed local staged file
	// before committing to Local Disk or S3 using a bounded detached context so
	// a client disconnect right after sending the final byte does not discard
	// the completed chunk, then commit atomically through the shared Drive
	// mutation path and mark the upload session completed in the same SQLite tx.
	hashCtx, cancelHash := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	contentSHA256, err := hashStagedFileSHA256(hashCtx, staging, row.StageName, row.TotalBytes)
	cancelHash()
	if err != nil {
		truncateStage(staging, row.StageName, row.OffsetBytes)
		return TUSPatchResult{}, err
	}
	var etag string
	items, err := s.mutate(ctx, workspaceID, func(m *storageMutation) error {
		if authorize != nil {
			if err := authorize(ctx, m.queries); err != nil {
				return err
			}
		}
		parentPath, err := m.folderPath(ctx, row.ParentID)
		if err != nil {
			return err
		}
		sibling := s.uploadStagePrefix() + uuid.NewString() + ".tmp"
		etag, err = m.commitStagedAt(ctx, staging, row.StageName, sibling, parentPath, row.Name, FileCommitOptions{
			KeepBoth:      row.Collision == "keep_both",
			IfMatch:       row.IfMatch,
			contentSHA256: contentSHA256,
		})
		if etag != "" {
			m.finalize = func(ctx context.Context, q *sqlcgen.Queries, committedItems []Item) error {
				now := s.clock.Now().UTC()
				_, err := q.MarkDriveUploadCompleted(ctx, sqlcgen.MarkDriveUploadCompletedParams{
					CommittedItemID: firstItem(committedItems).ID,
					CommittedEtag:   etag,
					UpdatedAt:       db.FormatTime(now),
					ExpiresAt:       db.FormatTime(now.Add(TUSUploadTTL)),
					WorkspaceID:     workspaceID,
					ID:              uploadID,
				})
				return err
			}
		}
		return err
	})
	if err != nil {
		if errors.Is(err, ErrPartialMutation) {
			cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			_, _ = s.store.WriteQueries().DeleteDriveUploadSession(cleanupCtx, sqlcgen.DeleteDriveUploadSessionParams{
				WorkspaceID: workspaceID,
				ID:          uploadID,
			})
		} else {
			truncateStage(staging, row.StageName, row.OffsetBytes)
		}
		return TUSPatchResult{}, err
	}

	// Remove the private stage file when cross-device commit copied instead of renaming.
	_ = staging.Remove(row.StageName)
	item := firstItem(items)
	if etag != "" {
		item.WriteETag = etag
	}
	return TUSPatchResult{
		Offset:    row.TotalBytes,
		Completed: true,
		Committed: UploadResult{Item: item, ETag: etag},
	}, nil
}

// CancelTUSUpload terminates a resumable upload session and removes its staged
// partial bytes immediately.
func (s *Service) CancelTUSUpload(
	ctx context.Context,
	workspaceID, uploadID string,
	authorize func(context.Context, *sqlcgen.Queries) error,
) error {
	if !id.IsValid(id.PrefixUpload, uploadID) {
		return ErrNotFound
	}
	unlock := s.lockUpload(uploadID)
	defer unlock()

	var stageName string
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if authorize != nil {
			if err := authorize(ctx, q); err != nil {
				return err
			}
		}
		row, err := q.GetDriveUploadSession(ctx, sqlcgen.GetDriveUploadSessionParams{
			WorkspaceID: workspaceID,
			ID:          uploadID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if row.CommittedItemID != "" {
			return ErrNotFound
		}
		stageName = row.StageName
		affected, err := q.DeleteDriveUploadSession(ctx, sqlcgen.DeleteDriveUploadSessionParams{
			WorkspaceID: workspaceID,
			ID:          uploadID,
		})
		if err != nil {
			return err
		}
		if affected != 1 {
			return ErrNotFound
		}
		return nil
	})
	if err != nil {
		return err
	}

	staging, err := s.openUploadStaging()
	if err != nil {
		return err
	}
	defer staging.Close()
	if err := staging.Remove(stageName); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// PruneExpiredUploads removes abandoned tus upload sessions past their 24-hour
// expiration window and sweeps any orphaned tus stage files owned by this Instance.
func (s *Service) PruneExpiredUploads(ctx context.Context) (int64, error) {
	var hasTable bool
	if err := s.store.Reader().QueryRowContext(ctx,
		`SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'drive_upload_sessions')`,
	).Scan(&hasTable); err != nil {
		return 0, err
	}
	if !hasTable {
		return 0, nil
	}

	staging, err := s.openUploadStaging()
	if err != nil {
		return 0, err
	}
	defer staging.Close()

	var pruned int64
	for {
		if err := ctx.Err(); err != nil {
			return pruned, err
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		rows, err := s.store.Queries().ListExpiredDriveUploadSessions(ctx, nowStr)
		if err != nil {
			return pruned, err
		}
		if len(rows) == 0 {
			break
		}
		progressed := false
		for _, row := range rows {
			unlock := s.lockUpload(row.ID)
			affected, delErr := s.store.WriteQueries().DeleteExpiredDriveUploadSession(ctx, sqlcgen.DeleteExpiredDriveUploadSessionParams{
				ID:        row.ID,
				ExpiresAt: db.FormatTime(s.clock.Now().UTC()),
			})
			if delErr == nil && affected > 0 {
				progressed = true
				pruned += affected
				if removeErr := staging.Remove(row.StageName); removeErr != nil && !errors.Is(removeErr, fs.ErrNotExist) {
					s.logger.WarnContext(ctx, "could not remove expired tus upload stage", "upload_id", row.ID, "error", removeErr)
				}
			}
			unlock()
			if delErr != nil {
				return pruned, delErr
			}
		}
		if !progressed {
			break
		}
	}

	// Sweep orphaned .outpost.tus.<rootID>.<uploadID>.part files whose DB rows
	// were already deleted (e.g. account deletion cascade or crash during cleanup).
	dir, err := staging.Open(".")
	if err != nil {
		return pruned, err
	}
	defer dir.Close()
	prefix := s.tusStagePrefix()
	for {
		entries, err := dir.ReadDir(128)
		for _, entry := range entries {
			if !entry.Type().IsRegular() {
				continue
			}
			uploadID, ok := strings.CutPrefix(entry.Name(), prefix)
			if !ok {
				continue
			}
			uploadID, ok = strings.CutSuffix(uploadID, ".part")
			if !ok || !id.IsValid(id.PrefixUpload, uploadID) {
				continue
			}
			unlock := s.lockUpload(uploadID)
			exists, checkErr := s.store.WriteQueries().DriveUploadSessionExists(ctx, uploadID)
			if checkErr == nil && !exists {
				if removeErr := staging.Remove(entry.Name()); removeErr != nil && !errors.Is(removeErr, fs.ErrNotExist) {
					s.logger.WarnContext(ctx, "could not remove orphaned tus upload stage", "stage", entry.Name(), "error", removeErr)
				} else if removeErr == nil {
					pruned++
				}
			}
			unlock()
			if checkErr != nil {
				return pruned, checkErr
			}
		}
		if errors.Is(err, io.EOF) {
			return pruned, nil
		}
		if err != nil {
			return pruned, err
		}
	}
}

func (s *Service) persistPartialOffset(
	workspaceID, uploadID string,
	oldOffset, newOffset int64,
	authorize func(context.Context, *sqlcgen.Queries) error,
) (time.Time, error) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(context.Background()), 5*time.Second)
	defer cancel()
	var expiresAt time.Time
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if authorize != nil {
			if err := authorize(ctx, q); err != nil {
				return err
			}
		}
		now := s.clock.Now().UTC()
		expiresAt = now.Add(TUSUploadTTL)
		affected, err := q.UpdateDriveUploadOffset(ctx, sqlcgen.UpdateDriveUploadOffsetParams{
			OffsetBytes:   newOffset,
			UpdatedAt:     db.FormatTime(now),
			ExpiresAt:     db.FormatTime(expiresAt),
			WorkspaceID:   workspaceID,
			ID:            uploadID,
			OffsetBytes_2: oldOffset,
		})
		if err != nil {
			return err
		}
		if affected != 1 {
			return ErrNotFound
		}
		return nil
	})
	return expiresAt, err
}

func appendChunk(ctx context.Context, dst *os.File, src io.Reader, remaining int64) (int64, error) {
	buf := make([]byte, 32*1024)
	var written int64
	for {
		if err := ctx.Err(); err != nil {
			return written, err
		}
		limit := int64(len(buf))
		if left := remaining - written; limit > left+1 {
			limit = left + 1
		}
		n, readErr := src.Read(buf[:limit])
		if n > 0 {
			if written+int64(n) > remaining {
				return written, ErrUploadLengthExceeded
			}
			w, writeErr := dst.Write(buf[:n])
			written += int64(w)
			if writeErr != nil {
				return written, writeErr
			}
			if w != n {
				return written, io.ErrShortWrite
			}
		}
		if readErr == io.EOF {
			return written, nil
		}
		if readErr != nil {
			return written, readErr
		}
	}
}

func truncateStage(staging *os.Root, stageName string, size int64) {
	file, err := staging.OpenFile(stageName, os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	_ = file.Truncate(size)
	_ = file.Sync()
	_ = file.Close()
}

func uploadSessionFromRow(row sqlcgen.DriveUploadSession) (UploadSession, error) {
	createdAt, err := time.Parse(db.TimestampFormat, row.CreatedAt)
	if err != nil {
		return UploadSession{}, err
	}
	updatedAt, err := time.Parse(db.TimestampFormat, row.UpdatedAt)
	if err != nil {
		return UploadSession{}, err
	}
	expiresAt, err := time.Parse(db.TimestampFormat, row.ExpiresAt)
	if err != nil {
		return UploadSession{}, err
	}
	return UploadSession{
		ID:              row.ID,
		WorkspaceID:     row.WorkspaceID,
		ParentID:        row.ParentID,
		Name:            row.Name,
		Collision:       row.Collision,
		IfMatch:         row.IfMatch,
		TotalBytes:      row.TotalBytes,
		OffsetBytes:     row.OffsetBytes,
		CommittedItemID: row.CommittedItemID,
		CommittedETag:   row.CommittedEtag,
		CreatedAt:       createdAt,
		UpdatedAt:       updatedAt,
		ExpiresAt:       expiresAt,
	}, nil
}
