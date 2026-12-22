package drive

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	scratchpadDirName      = "scratchpads"
	scratchpadResourceType = "scratchpad"
	scratchpadResourceID   = "scratchpad"
)

// ErrEmptyScratchpadAppend is returned when appending empty text to Scratchpad.
var ErrEmptyScratchpadAppend = errors.New("drive: scratchpad append text is required")

// ScratchpadAppendOptions configures Service.AppendScratchpad.
type ScratchpadAppendOptions struct {
	// Separator, when non-nil, is inserted between non-empty existing content
	// and the appended text. When nil, a single '\n' is inserted if existing
	// content is non-empty and does not already end with '\n'.
	Separator *string

	// Authorize validates the caller's live session/permissions before reading
	// and again inside the write transaction.
	Authorize func(context.Context, *sqlcgen.Queries) error

	// Before runs under the Workspace Scratchpad lock before reading or
	// mutating the Scratchpad (and again inside WriteTx before persisting) to
	// support transactional Idempotency-Key replay.
	Before func(context.Context, *sqlcgen.Queries) (*ScratchpadDocument, error)

	// Remember runs inside the same WriteTx as the Scratchpad upsert and sync
	// change record so the idempotency record commits atomically.
	Remember func(context.Context, *sqlcgen.Queries, ScratchpadDocument) error
}

// ScratchpadDocument is the Workspace's private Markdown Scratchpad stored
// outside Drive at <data_dir>/scratchpads/<workspace_id>.md and mirrored in
// SQLite for ETag tracking and backup preservation.
type ScratchpadDocument struct {
	Content   string     `json:"content" doc:"Exact UTF-8 Markdown Scratchpad content."`
	ETag      string     `json:"etag" doc:"Current strong ETag for optimistic concurrency."`
	UpdatedAt *time.Time `json:"updated_at,omitempty" doc:"Last time the Scratchpad was modified (UTC RFC 3339)."`
}

// ScratchpadPath returns the local filesystem path for a Workspace's private
// Scratchpad Markdown file after verifying workspaceID is path-safe.
func ScratchpadPath(dataDir, workspaceID string) (string, error) {
	if dataDir == "" {
		return "", ErrUnavailable
	}
	if !IsSafeScratchpadWorkspaceID(workspaceID) {
		return "", ErrInvalidName
	}
	return filepath.Join(dataDir, scratchpadDirName, workspaceID+".md"), nil
}

// IsSafeScratchpadWorkspaceID reports whether workspaceID can safely name a
// single file inside <data_dir>/scratchpads/ without any path traversal.
func IsSafeScratchpadWorkspaceID(workspaceID string) bool {
	if len(workspaceID) == 0 || len(workspaceID) > 128 {
		return false
	}
	for i := 0; i < len(workspaceID); i++ {
		c := workspaceID[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}

func scratchpadETag(revision int64, content []byte) string {
	sum := sha256.Sum256(content)
	return fmt.Sprintf("\"sp-%d-%s\"", revision, hex.EncodeToString(sum[:8]))
}

func (s *Service) lockScratchpad(workspaceID string) func() {
	s.scratchpadLocksMu.Lock()
	if s.scratchpadLocks == nil {
		s.scratchpadLocks = make(map[string]*workspaceMutationLock)
	}
	lock := s.scratchpadLocks[workspaceID]
	if lock == nil {
		lock = &workspaceMutationLock{}
		s.scratchpadLocks[workspaceID] = lock
	}
	lock.users++
	s.scratchpadLocksMu.Unlock()
	lock.Lock()
	return func() {
		lock.Unlock()
		s.scratchpadLocksMu.Lock()
		lock.users--
		if lock.users == 0 {
			delete(s.scratchpadLocks, workspaceID)
		}
		s.scratchpadLocksMu.Unlock()
	}
}

func (s *Service) scratchpadDir() string {
	return filepath.Join(s.dataDir, scratchpadDirName)
}

type scratchpadState struct {
	content       string
	revision      int64
	etag          string
	updatedAt     *time.Time
	hasDiskFile   bool
	diskBytes     []byte
	needsDBSync   bool
	needsDiskSync bool
}

// readScratchpadState inspects both the local Markdown file and the SQLite
// mirror under the Workspace's Scratchpad lock without mutating either.
func (s *Service) readScratchpadState(ctx context.Context, workspaceID string) (scratchpadState, error) {
	if s.dataDir == "" {
		return scratchpadState{}, ErrUnavailable
	}
	if !IsSafeScratchpadWorkspaceID(workspaceID) {
		return scratchpadState{}, ErrInvalidName
	}

	var row sqlcgen.NoteScratchpad
	var hasRow bool
	var rowUpdatedAt time.Time
	dbRow, err := s.store.Queries().GetNoteScratchpad(ctx, workspaceID)
	switch {
	case err == nil:
		row = dbRow
		hasRow = true
		if parsed, parseErr := parseScratchpadTimestamp(row.UpdatedAt); parseErr == nil {
			rowUpdatedAt = parsed
		}
	case errors.Is(err, sql.ErrNoRows):
		hasRow = false
	default:
		return scratchpadState{}, err
	}

	diskBytes, diskModTime, hasDisk, err := readScratchpadFile(s.scratchpadDir(), workspaceID+".md")
	if err != nil {
		return scratchpadState{}, err
	}

	if hasDisk {
		content := string(diskBytes)
		if hasRow && row.Content == content {
			var ts *time.Time
			if !rowUpdatedAt.IsZero() {
				t := rowUpdatedAt
				ts = &t
			}
			return scratchpadState{
				content:     content,
				revision:    row.Revision,
				etag:        row.Etag,
				updatedAt:   ts,
				hasDiskFile: true,
				diskBytes:   diskBytes,
			}, nil
		}
		// File was created or edited directly on disk outside the HTTP API.
		nextRev := int64(1)
		if hasRow {
			nextRev = row.Revision + 1
		}
		modTime := diskModTime.UTC()
		return scratchpadState{
			content:     content,
			revision:    nextRev,
			etag:        scratchpadETag(nextRev, diskBytes),
			updatedAt:   &modTime,
			hasDiskFile: true,
			diskBytes:   diskBytes,
			needsDBSync: true,
		}, nil
	}

	if hasRow {
		// Mirror exists in SQLite (e.g. after restoring/copying outpost.db),
		// so re-materialize the private .md file on disk.
		var ts *time.Time
		if !rowUpdatedAt.IsZero() {
			t := rowUpdatedAt
			ts = &t
		}
		return scratchpadState{
			content:       row.Content,
			revision:      row.Revision,
			etag:          row.Etag,
			updatedAt:     ts,
			hasDiskFile:   false,
			needsDiskSync: true,
		}, nil
	}

	return scratchpadState{
		content:  "",
		revision: 0,
		etag:     scratchpadETag(0, nil),
	}, nil
}

// GetScratchpad returns the Workspace's private Markdown Scratchpad. Works
// independently of Drive Storage Backends (including S3 and read-only Drive).
func (s *Service) GetScratchpad(ctx context.Context, workspaceID string) (ScratchpadDocument, error) {
	if s.dataDir == "" {
		return ScratchpadDocument{}, ErrUnavailable
	}
	if !IsSafeScratchpadWorkspaceID(workspaceID) {
		return ScratchpadDocument{}, ErrInvalidName
	}
	unlock := s.lockScratchpad(workspaceID)
	defer unlock()

	state, err := s.readScratchpadState(ctx, workspaceID)
	if err != nil {
		return ScratchpadDocument{}, err
	}

	if state.needsDiskSync {
		if writeErr := writeScratchpadFileAtomic(s.scratchpadDir(), workspaceID+".md", []byte(state.content)); writeErr != nil {
			return ScratchpadDocument{}, writeErr
		}
	}
	if state.needsDBSync {
		ts := s.clock.Now().UTC()
		if state.updatedAt != nil {
			ts = *state.updatedAt
		}
		var syncedChange wsync.Change
		if dbErr := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := q.UpsertNoteScratchpad(ctx, sqlcgen.UpsertNoteScratchpadParams{
				WorkspaceID: workspaceID,
				Content:     state.content,
				Revision:    state.revision,
				Etag:        state.etag,
				UpdatedAt:   db.FormatTime(ts),
			}); err != nil {
				return err
			}
			var changeErr error
			syncedChange, changeErr = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  workspaceID,
				Pillar:       "notes",
				ResourceType: scratchpadResourceType,
				ResourceID:   scratchpadResourceID,
				Op:           wsync.OpUpsert,
				ETag:         state.etag,
			})
			return changeErr
		}); dbErr != nil {
			return ScratchpadDocument{}, dbErr
		}
		if s.sync != nil && syncedChange.Seq != 0 {
			s.sync.NotifyChange(syncedChange)
		}
	}

	return ScratchpadDocument{
		Content:   state.content,
		ETag:      state.etag,
		UpdatedAt: state.updatedAt,
	}, nil
}

// SaveScratchpad conditionally saves the Workspace's private Scratchpad to
// <data_dir>/scratchpads/<workspace_id>.md with strong ETag concurrency,
// mirrors it in SQLite, and publishes a realtime SSE change notification.
func (s *Service) SaveScratchpad(
	ctx context.Context,
	workspaceID, ifMatch string,
	content []byte,
	authorize func(context.Context, *sqlcgen.Queries) error,
) (ScratchpadDocument, error) {
	if s.dataDir == "" {
		return ScratchpadDocument{}, ErrUnavailable
	}
	if !IsSafeScratchpadWorkspaceID(workspaceID) {
		return ScratchpadDocument{}, ErrInvalidName
	}
	if len(content) > MaxNoteBytes {
		return ScratchpadDocument{}, ErrNoteTooLarge
	}
	if !utf8.Valid(content) {
		return ScratchpadDocument{}, ErrInvalidUTF8
	}

	unlock := s.lockScratchpad(workspaceID)
	defer unlock()

	if authorize != nil {
		if err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return authorize(ctx, q)
		}); err != nil {
			return ScratchpadDocument{}, err
		}
	}

	state, err := s.readScratchpadState(ctx, workspaceID)
	if err != nil {
		return ScratchpadDocument{}, err
	}
	if ifMatch != state.etag {
		var modAt time.Time
		if state.updatedAt != nil {
			modAt = *state.updatedAt
		}
		return ScratchpadDocument{}, &UploadConflict{
			Stale:      true,
			Name:       "Scratchpad.md",
			ETag:       state.etag,
			ModifiedAt: modAt,
		}
	}

	return s.persistScratchpadLocked(ctx, workspaceID, state, content, authorize, nil, nil)
}

// AppendScratchpad atomically appends UTF-8 Markdown text to the Workspace's
// private Scratchpad under the per-Workspace Scratchpad lock, inserting a
// clean newline separator (or explicit options.Separator) when existing content
// is non-empty. Shared by the HTTP append endpoint and MCP append tool.
func (s *Service) AppendScratchpad(
	ctx context.Context,
	workspaceID, text string,
	options ScratchpadAppendOptions,
) (ScratchpadDocument, error) {
	if s.dataDir == "" {
		return ScratchpadDocument{}, ErrUnavailable
	}
	if !IsSafeScratchpadWorkspaceID(workspaceID) {
		return ScratchpadDocument{}, ErrInvalidName
	}
	if text == "" {
		return ScratchpadDocument{}, ErrEmptyScratchpadAppend
	}
	if !utf8.ValidString(text) {
		return ScratchpadDocument{}, ErrInvalidUTF8
	}
	if options.Separator != nil && !utf8.ValidString(*options.Separator) {
		return ScratchpadDocument{}, ErrInvalidUTF8
	}
	if len(text) > MaxNoteBytes {
		return ScratchpadDocument{}, ErrNoteTooLarge
	}

	unlock := s.lockScratchpad(workspaceID)
	defer unlock()

	if options.Authorize != nil || options.Before != nil {
		var replayed *ScratchpadDocument
		if err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if options.Authorize != nil {
				if err := options.Authorize(ctx, q); err != nil {
					return err
				}
			}
			if options.Before != nil {
				doc, err := options.Before(ctx, q)
				if err != nil {
					return err
				}
				replayed = doc
			}
			return nil
		}); err != nil {
			return ScratchpadDocument{}, err
		}
		if replayed != nil {
			return *replayed, nil
		}
	}

	state, err := s.readScratchpadState(ctx, workspaceID)
	if err != nil {
		return ScratchpadDocument{}, err
	}

	next := joinScratchpadAppend(state.content, text, options.Separator)
	if len(next) > MaxNoteBytes {
		return ScratchpadDocument{}, ErrNoteTooLarge
	}

	return s.persistScratchpadLocked(ctx, workspaceID, state, []byte(next), options.Authorize, options.Before, options.Remember)
}

func joinScratchpadAppend(existing, addition string, separator *string) string {
	if existing == "" {
		return addition
	}
	if separator != nil {
		return existing + *separator + addition
	}
	if strings.HasSuffix(existing, "\n") {
		return existing + addition
	}
	return existing + "\n" + addition
}

func (s *Service) persistScratchpadLocked(
	ctx context.Context,
	workspaceID string,
	state scratchpadState,
	content []byte,
	authorize func(context.Context, *sqlcgen.Queries) error,
	before func(context.Context, *sqlcgen.Queries) (*ScratchpadDocument, error),
	remember func(context.Context, *sqlcgen.Queries, ScratchpadDocument) error,
) (ScratchpadDocument, error) {
	nextRev := state.revision + 1
	nextETag := scratchpadETag(nextRev, content)
	now := s.clock.Now().UTC()
	fileName := workspaceID + ".md"
	doc := ScratchpadDocument{
		Content:   string(content),
		ETag:      nextETag,
		UpdatedAt: &now,
	}

	var (
		change      wsync.Change
		replayed    *ScratchpadDocument
		wroteToDisk bool
	)
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if authorize != nil {
			if err := authorize(ctx, q); err != nil {
				return err
			}
		}
		if before != nil {
			existing, err := before(ctx, q)
			if err != nil {
				return err
			}
			if existing != nil {
				replayed = existing
				return nil
			}
		}
		if err := q.UpsertNoteScratchpad(ctx, sqlcgen.UpsertNoteScratchpadParams{
			WorkspaceID: workspaceID,
			Content:     doc.Content,
			Revision:    nextRev,
			Etag:        nextETag,
			UpdatedAt:   db.FormatTime(now),
		}); err != nil {
			return err
		}
		var changeErr error
		change, changeErr = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "notes",
			ResourceType: scratchpadResourceType,
			ResourceID:   scratchpadResourceID,
			Op:           wsync.OpUpsert,
			ETag:         nextETag,
		})
		if changeErr != nil {
			return changeErr
		}
		if remember != nil {
			if err := remember(ctx, q, doc); err != nil {
				return err
			}
		}
		if err := writeScratchpadFileAtomic(s.scratchpadDir(), fileName, content); err != nil {
			return err
		}
		wroteToDisk = true
		return nil
	}); err != nil {
		// Roll back the on-disk file only when it was written and the DB commit failed.
		if wroteToDisk {
			var rollbackErr error
			if state.hasDiskFile {
				rollbackErr = writeScratchpadFileAtomic(s.scratchpadDir(), fileName, state.diskBytes)
			} else {
				rollbackErr = removeScratchpadFile(s.scratchpadDir(), fileName)
			}
			if rollbackErr != nil {
				logger := s.logger
				if logger == nil {
					logger = slog.Default()
				}
				logger.WarnContext(ctx, "scratchpad: failed to roll back disk file after db commit error",
					"workspace_id", workspaceID,
					"commit_error", err,
					"rollback_error", rollbackErr,
				)
			}
		}
		return ScratchpadDocument{}, err
	}

	if replayed != nil {
		return *replayed, nil
	}
	if s.sync != nil && change.Seq != 0 {
		s.sync.NotifyChange(change)
	}
	return doc, nil
}

// DeleteWorkspaceScratchpad removes a deleted Workspace's private Scratchpad
// file from <data_dir>/scratchpads/. Missing directories or files are ignored.
func (s *Service) DeleteWorkspaceScratchpad(workspaceID string) error {
	if s.dataDir == "" || !IsSafeScratchpadWorkspaceID(workspaceID) {
		return nil
	}
	unlock := s.lockScratchpad(workspaceID)
	defer unlock()
	return removeScratchpadFile(s.scratchpadDir(), workspaceID+".md")
}

func readScratchpadFile(dir, fileName string) ([]byte, time.Time, bool, error) {
	root, err := os.OpenRoot(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, time.Time{}, false, nil
	}
	if err != nil {
		return nil, time.Time{}, false, err
	}
	defer root.Close()

	info, err := root.Lstat(fileName)
	if errors.Is(err, os.ErrNotExist) {
		return nil, time.Time{}, false, nil
	}
	if err != nil {
		return nil, time.Time{}, false, err
	}
	if !info.Mode().IsRegular() {
		return nil, time.Time{}, false, ErrUnavailable
	}
	if info.Size() > MaxNoteBytes {
		return nil, time.Time{}, false, ErrNoteTooLarge
	}

	f, err := root.Open(fileName)
	if errors.Is(err, os.ErrNotExist) {
		return nil, time.Time{}, false, nil
	}
	if err != nil {
		return nil, time.Time{}, false, err
	}
	defer f.Close()

	raw, err := io.ReadAll(io.LimitReader(f, MaxNoteBytes+1))
	if err != nil {
		return nil, time.Time{}, false, err
	}
	if len(raw) > MaxNoteBytes {
		return nil, time.Time{}, false, ErrNoteTooLarge
	}
	if !utf8.Valid(raw) {
		return nil, time.Time{}, false, ErrInvalidUTF8
	}
	return raw, info.ModTime().UTC(), true, nil
}

func writeScratchpadFileAtomic(dir, fileName string, content []byte) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()

	tmpName := ".scratchpad-" + uuid.NewString() + ".tmp"
	f, err := root.OpenFile(tmpName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = root.Remove(tmpName)
		}
	}()

	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		return err
	}
	if len(content) > 0 {
		if _, err := f.Write(content); err != nil {
			_ = f.Close()
			return err
		}
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := root.Rename(tmpName, fileName); err != nil {
		return err
	}
	cleanup = false
	syncScratchpadDirBestEffort(dir)
	return nil
}

func removeScratchpadFile(dir, fileName string) error {
	root, err := os.OpenRoot(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer root.Close()

	if err := root.Remove(fileName); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	syncScratchpadDirBestEffort(dir)
	return nil
}

func syncScratchpadDirBestEffort(dir string) {
	d, err := os.Open(dir)
	if err != nil {
		return
	}
	_ = d.Sync()
	_ = d.Close()
}

func parseScratchpadTimestamp(raw string) (time.Time, error) {
	if t, err := time.Parse(db.TimestampFormat, raw); err == nil {
		return t.UTC(), nil
	}
	t, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return time.Time{}, err
	}
	return t.UTC(), nil
}
