package drive

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"path"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// driveSearchSchemaVersion tracks the FTS5 table/tokenizer/tokenization
	// schema version. Bumping this triggers a non-blocking background rebuild
	// via the durable jobs queue for existing Workspaces. Version 5 adds the
	// drive_fts.tags column and backfills Drive tags + standalone Markdown tags.
	driveSearchSchemaVersion = 5

	// DriveSearchRebuildJobKind is the durable job kind for rebuilding a
	// Workspace's Drive FTS5 search index in bounded batches.
	DriveSearchRebuildJobKind = "drive.search.rebuild"
)

// detectDriveSearchTables reports whether the Drive FTS5 migration has been
// applied. Pre-upgrade test fixtures that intentionally mount an older subset
// of migrations run without Drive search tables until the upgrade completes.
func detectDriveSearchTables(ctx context.Context, store *db.Store) bool {
	var count int
	err := store.Reader().QueryRowContext(ctx,
		`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('drive_fts', 'drive_fts_entries', 'drive_search_state')`,
	).Scan(&count)
	return err == nil && count == 3
}

func pathClassification(relPath, kind string) string {
	if relPath == "" || relPath == "." {
		return visible
	}
	parts := strings.Split(relPath, "/")
	class := visible
	for i, part := range parts {
		isDir := i < len(parts)-1 || kind == "folder"
		class = classify(part, isDir, class)
	}
	return class
}

// syncDriveFTSTx keeps drive_fts current inside the canonical SQLite
// transaction. External tool directories are never indexed. When preserveBody
// is true, any previously stored body_text is retained across metadata-only
// updates (such as renames or reconciled moves with an unchanged content hash).
func (s *Service) syncDriveFTSTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID, name, relPath, kind, classification string, knownNew, preserveBody bool) error {
	_, err := s.syncDriveFTSWithDirtyTx(ctx, q, workspaceID, itemID, name, relPath, kind, classification, knownNew, preserveBody)
	return err
}

func (s *Service) syncDriveFTSWithDirtyTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID, name, relPath, kind, classification string, knownNew, preserveBody bool) (bool, error) {
	var batch driveBodyBatch
	if err := s.syncDriveFTSItemTx(ctx, q, workspaceID, itemID, name, relPath, kind, classification, knownNew, preserveBody, false, &batch); err != nil {
		return false, err
	}
	if err := s.enqueueDriveBodyBatchTx(ctx, q, workspaceID, batch); err != nil {
		return false, err
	}
	return batch.embeddingsDirty, nil
}

func (s *Service) syncDriveFTSItemTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID, name, relPath, kind, classification string,
	knownNew, preserveBody, retryPending bool, batch *driveBodyBatch,
) error {
	if !s.searchEnabled {
		return nil
	}
	if classification == externalTool || classification == protected || classification == transient {
		if knownNew {
			return nil
		}
		return s.deleteDriveFTSTx(ctx, q, workspaceID, itemID)
	}
	ext := fileExtension(name, kind)
	format := driveBodyFormat(name, kind)
	var body sql.NullString
	var rowID int64
	var oldExt, oldName, oldRelPath string
	if !knownNew {
		err := q.DB().QueryRowContext(ctx, `SELECT e.fts_rowid, COALESCE(f.extension, ''), COALESCE(f.name, ''), COALESCE(f.rel_path, ''), f.body_text
			FROM drive_fts_entries AS e LEFT JOIN drive_fts AS f ON f.rowid = e.fts_rowid
			WHERE e.workspace_id = ? AND e.item_id = ?`, workspaceID, itemID).Scan(&rowID, &oldExt, &oldName, &oldRelPath, &body)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("drive search: read previous FTS row: %w", err)
		}
	}

	eligible, inTrash, err := driveBodyEligibility(ctx, q, workspaceID, itemID, name, classification, format)
	if err != nil {
		return err
	}
	keepBody := preserveBody && format == bodyFormatForExtension(oldExt) && body.Valid &&
		(eligible || (inTrash && body.String != "" && body.String != pendingDriveBody))
	if s.driveTagsEnabled && eligible && IsMarkdownName(name) && oldName != "" && !IsMarkdownName(oldName) {
		// Renaming a non-Markdown text file to .md must trigger extraction so
		// standalone Markdown content tags are parsed (including on S3).
		keepBody = false
	}
	if retryPending && body.String == pendingDriveBody {
		keepBody = false
	}
	needsExtraction := eligible && (!keepBody || body.String == "")
	var nextBody sql.NullString
	if keepBody {
		nextBody = body
	}
	if needsExtraction {
		nextBody = sql.NullString{String: pendingDriveBody, Valid: true}
	}
	purgedEmbeddings := false
	if rowID != 0 {
		if !keepBody && (body.Valid || nextBody.Valid) {
			// A fresh mapping is a new extraction generation. Jobs for old
			// bytes or old Note Folder membership can never publish to it.
			if needsExtraction {
				// Preserve existing Drive chunk vectors until the new
				// extraction publishes so unchanged chunks can be skipped via
				// chunk_hash reuse; if the new extraction yields an empty or
				// unsupported body, publishExtractedDriveBodies purges them.
				if err := s.deleteDriveFTSRowOnlyTx(ctx, q, workspaceID, itemID); err != nil {
					return err
				}
			} else {
				if err := s.deleteDriveFTSTx(ctx, q, workspaceID, itemID); err != nil {
					return err
				}
				purgedEmbeddings = true
			}
			rowID = 0
		} else if _, err := q.DB().ExecContext(ctx, "DELETE FROM drive_fts WHERE rowid = ?", rowID); err != nil {
			return fmt.Errorf("drive search: delete prior FTS row: %w", err)
		}
	}
	if !eligible && !purgedEmbeddings && !knownNew && kind == "file" && (inTrash || body.Valid || bodyFormatForExtension(oldExt) != bodyUnsupported) {
		// Top-level Trash moves preserve drive_fts.body_text for in:trash FTS
		// search, and ineligible files without prior body_text skip the branch
		// above; always purge Drive vectors/dirty rows whenever an existing
		// potentially-embedded file is no longer eligible (trashed, moved into
		// Notes, renamed to an unsupported extension, etc.).
		if err := s.purgeDriveEmbeddingsTx(ctx, q.DB(), workspaceID, []string{itemID}); err != nil {
			return err
		}
	}
	if rowID == 0 {
		rowID, err = q.InsertDriveFTSEntry(ctx, sqlcgen.InsertDriveFTSEntryParams{
			WorkspaceID: workspaceID,
			ItemID:      itemID,
		})
		if err != nil {
			return fmt.Errorf("drive search: insert FTS entry mapping: %w", err)
		}
	}

	_, _, mediaTokens := mediaClassification(name, kind)
	if s.driveFTSTagsEnabled {
		tagsText, err := s.loadDriveFTSTagsTextTx(ctx, q, workspaceID, itemID, name, relPath, kind, classification)
		if err != nil {
			return err
		}
		if _, err := q.DB().ExecContext(ctx,
			`INSERT INTO drive_fts (rowid, ws_token, item_id, name, rel_path, extension, media_category, body_text, tags)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			rowID, fts.WorkspaceToken(workspaceID), itemID, name, relPath, ext, mediaTokens, nextBody, tagsText,
		); err != nil {
			return fmt.Errorf("drive search: insert FTS row: %w", err)
		}
	} else {
		if _, err := q.DB().ExecContext(ctx,
			`INSERT INTO drive_fts (rowid, ws_token, item_id, name, rel_path, extension, media_category, body_text)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			rowID, fts.WorkspaceToken(workspaceID), itemID, name, relPath, ext, mediaTokens, nextBody,
		); err != nil {
			return fmt.Errorf("drive search: insert FTS row: %w", err)
		}
	}
	if needsExtraction {
		batch.add(driveBodyTask{ItemID: itemID, RowID: rowID}, format)
	} else if eligible && keepBody && !retryPending && hasExtractedDriveBody(nextBody) {
		// Re-queue relocated (renamed/moved) or restored-from-Trash extracted
		// files when embeddings are enabled so metadata updates and restored
		// items are reflected without re-reading storage.
		metadataChanged := oldName != name || oldRelPath != relPath
		if !metadataChanged && s.embeddingsTableEnabled {
			if svc := s.embeddings.Load(); svc == nil || svc.Enabled() {
				hasRef, err := s.hasDriveEmbeddingRefTx(ctx, q.DB(), workspaceID, itemID)
				if err != nil {
					return err
				}
				metadataChanged = !hasRef
			}
		}
		if metadataChanged {
			marked, err := s.markDriveEmbeddingDirtyTx(ctx, q.DB(), workspaceID, itemID)
			if err != nil {
				return err
			}
			if marked {
				batch.embeddingsDirty = true
			}
		}
	}
	return nil
}

// syncDriveFTSBatchTx inserts newly created items into drive_fts_entries and
// drive_fts using batched multi-row INSERT statements (2 SQL statements per
// batch instead of 2*N), keeping bulk scans fast under SQLite's single writer.
func (s *Service) syncDriveFTSBatchTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, batch []reconciledItem) (bool, error) {
	if !s.searchEnabled {
		return false, nil
	}
	var newItems []reconciledItem
	var extraction driveBodyBatch
	for _, item := range batch {
		if !item.created && !item.changed {
			continue
		}
		if item.created && driveBodyFormat(path.Base(item.found.relPath), item.kind) == bodyUnsupported {
			if item.found.class == externalTool || item.found.class == protected || item.found.class == transient {
				continue
			}
			newItems = append(newItems, item)
			continue
		}
		if err := s.syncDriveFTSItemTx(ctx, q, workspaceID, item.id, path.Base(item.found.relPath), item.found.relPath, item.kind, item.found.class,
			item.created, !item.contentChanged, false, &extraction); err != nil {
			return false, err
		}
	}
	if err := s.enqueueDriveBodyBatchTx(ctx, q, workspaceID, extraction); err != nil {
		return false, err
	}
	if len(newItems) == 0 {
		return extraction.embeddingsDirty, nil
	}

	var entrySQL strings.Builder
	entrySQL.WriteString("INSERT INTO drive_fts_entries (workspace_id, item_id) VALUES ")
	entryArgs := make([]any, 0, len(newItems)*2)
	for i, item := range newItems {
		if i > 0 {
			entrySQL.WriteByte(',')
		}
		entrySQL.WriteString("(?,?)")
		entryArgs = append(entryArgs, workspaceID, item.id)
	}
	entrySQL.WriteString(" RETURNING fts_rowid, item_id")

	rows, err := q.DB().QueryContext(ctx, entrySQL.String(), entryArgs...)
	if err != nil {
		return false, fmt.Errorf("drive search: batch insert FTS entries: %w", err)
	}
	rowIDs := make(map[string]int64, len(newItems))
	for rows.Next() {
		var rowID int64
		var itemID string
		if err := rows.Scan(&rowID, &itemID); err != nil {
			_ = rows.Close()
			return false, fmt.Errorf("drive search: scan FTS entry rowid: %w", err)
		}
		rowIDs[itemID] = rowID
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return false, fmt.Errorf("drive search: iterate FTS entry rowids: %w", err)
	}
	if err := rows.Close(); err != nil {
		return false, fmt.Errorf("drive search: close FTS entry rowids: %w", err)
	}

	wsToken := fts.WorkspaceToken(workspaceID)
	var tagBuckets map[string]*driveItemTagBucket
	if s.driveFTSTagsEnabled && s.driveTagsEnabled {
		ids := make([]string, 0, len(newItems))
		for _, item := range newItems {
			ids = append(ids, item.id)
		}
		var tagErr error
		tagBuckets, tagErr = s.loadDriveTagBucketsTx(ctx, q, workspaceID, ids)
		if tagErr != nil {
			return false, tagErr
		}
	}
	var ftsSQL strings.Builder
	var ftsArgs []any
	if s.driveFTSTagsEnabled {
		ftsSQL.WriteString("INSERT INTO drive_fts (rowid, ws_token, item_id, name, rel_path, extension, media_category, body_text, tags) VALUES ")
		ftsArgs = make([]any, 0, len(newItems)*9)
	} else {
		ftsSQL.WriteString("INSERT INTO drive_fts (rowid, ws_token, item_id, name, rel_path, extension, media_category, body_text) VALUES ")
		ftsArgs = make([]any, 0, len(newItems)*8)
	}
	for i, item := range newItems {
		rowID, ok := rowIDs[item.id]
		if !ok {
			return false, fmt.Errorf("drive search: missing FTS entry rowid for %s", item.id)
		}
		name := path.Base(item.found.relPath)
		ext := fileExtension(name, item.kind)
		_, _, mediaTokens := mediaClassification(name, item.kind)
		if i > 0 {
			ftsSQL.WriteByte(',')
		}
		if s.driveFTSTagsEnabled {
			tagsText := ""
			if bucket := tagBuckets[item.id]; bucket != nil {
				tagsText = strings.Join(bucket.tags, " ")
			}
			ftsSQL.WriteString("(?,?,?,?,?,?,?,?,?)")
			ftsArgs = append(ftsArgs, rowID, wsToken, item.id, name, item.found.relPath, ext, mediaTokens, nil, tagsText)
		} else {
			ftsSQL.WriteString("(?,?,?,?,?,?,?,?)")
			ftsArgs = append(ftsArgs, rowID, wsToken, item.id, name, item.found.relPath, ext, mediaTokens, nil)
		}
	}
	if _, err := q.DB().ExecContext(ctx, ftsSQL.String(), ftsArgs...); err != nil {
		return false, fmt.Errorf("drive search: batch insert FTS rows: %w", err)
	}
	return extraction.embeddingsDirty, nil
}

func (s *Service) deleteDriveFTSTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID string) error {
	if err := s.purgeDriveEmbeddingsTx(ctx, q.DB(), workspaceID, []string{itemID}); err != nil {
		return err
	}
	if !s.searchEnabled {
		return nil
	}
	return s.deleteDriveFTSRowOnlyTx(ctx, q, workspaceID, itemID)
}

func (s *Service) deleteDriveFTSRowOnlyTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID string) error {
	rowID, err := q.GetDriveFTSEntryRowID(ctx, sqlcgen.GetDriveFTSEntryRowIDParams{
		WorkspaceID: workspaceID,
		ItemID:      itemID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("drive search: lookup FTS entry for delete: %w", err)
	}
	if _, err := q.DB().ExecContext(ctx, "DELETE FROM drive_fts WHERE rowid = ?", rowID); err != nil {
		return fmt.Errorf("drive search: delete FTS row: %w", err)
	}
	if err := q.DeleteDriveFTSEntry(ctx, sqlcgen.DeleteDriveFTSEntryParams{
		WorkspaceID: workspaceID,
		ItemID:      itemID,
	}); err != nil {
		return fmt.Errorf("drive search: delete FTS entry mapping: %w", err)
	}
	return nil
}

// DeleteWorkspaceSearchIndexTx removes every Drive FTS5 row and Note/Drive
// embedding artifact owned by workspaceID inside the caller's SQLite write
// transaction (used on Workspace deletion and Storage Backend rebinding
// because SQLite foreign-key cascades do not fire on FTS5 virtual tables).
func (s *Service) DeleteWorkspaceSearchIndexTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) error {
	if err := s.purgeWorkspaceDriveAndNoteEmbeddingsTx(ctx, q.DB(), workspaceID); err != nil {
		return err
	}
	if !s.searchEnabled {
		return nil
	}
	if _, err := q.DB().ExecContext(ctx,
		"DELETE FROM drive_fts WHERE rowid IN (SELECT fts_rowid FROM drive_fts_entries WHERE workspace_id = ?)",
		workspaceID,
	); err != nil {
		return fmt.Errorf("drive search: delete workspace FTS rows by entry: %w", err)
	}
	wsMatch := "ws_token : " + fts.WorkspaceToken(workspaceID)
	if _, err := q.DB().ExecContext(ctx,
		"DELETE FROM drive_fts WHERE rowid IN (SELECT rowid FROM drive_fts WHERE drive_fts MATCH ?)",
		wsMatch,
	); err != nil {
		return fmt.Errorf("drive search: delete workspace FTS rows by token: %w", err)
	}
	if err := q.DeleteWorkspaceDriveFTSEntries(ctx, workspaceID); err != nil {
		return fmt.Errorf("drive search: delete workspace FTS entries: %w", err)
	}
	return nil
}

func (s *Service) markSearchSchemaCurrentTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) error {
	if !s.searchEnabled {
		return nil
	}
	return q.UpsertDriveSearchState(ctx, sqlcgen.UpsertDriveSearchStateParams{
		WorkspaceID:   workspaceID,
		SchemaVersion: driveSearchSchemaVersion,
		RebuiltAt:     s.clock.Now().Unix(),
	})
}

// RegisterSearchJobs binds Drive's durable search handlers to the
// Instance job manager. Call before jobs.Manager.Start.
func (s *Service) RegisterSearchJobs(m *jobs.Manager) error {
	if m == nil {
		return nil
	}
	s.jobs = m
	if err := m.Register(driveBodyExtractionJob, jobs.PoolMaintenance, s.runDriveBodyExtraction); err != nil {
		return err
	}
	return m.Register(DriveSearchRebuildJobKind, jobs.PoolMaintenance, func(ctx context.Context, rc jobs.RunContext) error {
		if rc.Job.WorkspaceID == "" {
			return nil
		}
		if s.isIndexing(rc.Job.WorkspaceID) {
			return jobs.Defer(jobs.DefaultBaseBackoff, func() bool {
				return s.isIndexing(rc.Job.WorkspaceID)
			})
		}
		err := s.RebuildSearchIndex(ctx, rc.Job.WorkspaceID)
		if errors.Is(err, ErrIndexing) {
			return jobs.Defer(jobs.DefaultBaseBackoff, func() bool {
				return s.isIndexing(rc.Job.WorkspaceID)
			})
		}
		return err
	})
}

// EnqueueSearchRebuild schedules a deduplicated durable background job to
// rebuild drive_fts for workspaceID without blocking interactive traffic.
func (s *Service) EnqueueSearchRebuild(ctx context.Context, workspaceID string) (jobs.Job, error) {
	if s.jobs == nil {
		return jobs.Job{}, errors.New("drive: jobs manager not configured")
	}
	return s.jobs.Enqueue(ctx, jobs.EnqueueInput{
		WorkspaceID: workspaceID,
		Pool:        jobs.PoolMaintenance,
		Kind:        DriveSearchRebuildJobKind,
		DedupeKey:   DriveSearchRebuildJobKind + ":" + workspaceID,
		MaxAttempts: 3,
	})
}

// ensureSearchIndexCurrent checks whether workspaceID's Drive FTS5 schema
// version lags or an Instance restarted with PDF extraction available.
func (s *Service) ensureSearchIndexCurrent(ctx context.Context, workspaceID string, startup bool) {
	if !s.searchEnabled || s.jobs == nil {
		return
	}
	state, err := s.store.Queries().GetDriveSearchState(ctx, workspaceID)
	if err == nil && state.SchemaVersion >= driveSearchSchemaVersion {
		if !startup {
			return
		}
		needed, err := s.hasPDFSearchBackfill(ctx, workspaceID)
		if err != nil {
			s.logger.WarnContext(ctx, "could not check Drive PDF backfill", "workspace_id", workspaceID, "error", err)
			return
		}
		if !needed {
			return
		}
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		s.logger.WarnContext(ctx, "could not read Drive search state", "workspace_id", workspaceID, "error", err)
		return
	}
	if _, err := s.EnqueueSearchRebuild(ctx, workspaceID); err != nil {
		s.logger.WarnContext(ctx, "could not enqueue Drive search rebuild", "workspace_id", workspaceID, "error", err)
	}
}

// RebuildSearchIndex synchronizes drive_fts for workspaceID from the canonical
// drive_items and drive_trash_items tables in short batches (indexBatchSize per
// transaction) without taking the index offline during rebuild.
func (s *Service) RebuildSearchIndex(ctx context.Context, workspaceID string) error {
	if _, err := s.store.Queries().GetDriveStorageSlug(ctx, workspaceID); errors.Is(err, sql.ErrNoRows) {
		return nil
	} else if err != nil {
		return err
	}

	// Only backfill standalone Markdown content tags from storage when upgrading
	// from a pre-v5 schema (where drive_item_tags did not yet exist); once at
	// schema_version >= 5, live write and reconcile paths keep content tags current
	// so PDF-backfill or maintenance rebuilds avoid re-reading every .md file.
	needsMarkdownTagBackfill := false
	if s.driveTagsEnabled {
		state, err := s.store.Queries().GetDriveSearchState(ctx, workspaceID)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && state.SchemaVersion < driveSearchSchemaVersion) {
			needsMarkdownTagBackfill = true
		} else if err != nil {
			return fmt.Errorf("drive search rebuild: read search state: %w", err)
		}
	}

	// 1. Re-index active non-tool Drive items in bounded batches.
	var afterID string
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		batch, err := s.store.Queries().ListDriveItemsForSearchRebuild(ctx, sqlcgen.ListDriveItemsForSearchRebuildParams{
			WorkspaceID: workspaceID,
			AfterID:     afterID,
			PageSize:    indexBatchSize,
		})
		if err != nil {
			return fmt.Errorf("drive search rebuild: list active items: %w", err)
		}
		if len(batch) == 0 {
			break
		}
		var mdBackfillIDs []string
		if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			mdBackfillIDs = nil
			var extraction driveBodyBatch
			for _, candidate := range batch {
				live, err := q.GetDriveItemForSearch(ctx, sqlcgen.GetDriveItemForSearchParams{
					WorkspaceID: workspaceID,
					ID:          candidate.ID,
				})
				if errors.Is(err, sql.ErrNoRows) {
					if err := s.deleteDriveFTSTx(ctx, q, workspaceID, candidate.ID); err != nil {
						return err
					}
					continue
				}
				if err != nil {
					return err
				}
				if strings.HasPrefix(live.RelPath, ".trash/") || live.Classification == externalTool {
					continue
				}
				beforeText := len(extraction.text)
				beforePDF := len(extraction.pdf)
				if err := s.syncDriveFTSItemTx(ctx, q, workspaceID, live.ID, live.Name, live.RelPath, live.Kind, live.Classification,
					false, true, true, &extraction); err != nil {
					return err
				}
				addedToExtraction := len(extraction.text) > beforeText || len(extraction.pdf) > beforePDF
				if needsMarkdownTagBackfill && !addedToExtraction && live.Kind == "file" && IsMarkdownName(live.Name) && live.MissingSince == 0 {
					standalone, err := isStandaloneDriveMarkdownRowTx(ctx, q, live)
					if err != nil {
						return err
					}
					if standalone {
						mdBackfillIDs = append(mdBackfillIDs, live.ID)
					}
				}
			}
			return s.enqueueDriveBodyBatchTx(ctx, q, workspaceID, extraction)
		}); err != nil {
			return fmt.Errorf("drive search rebuild: commit active batch: %w", err)
		}
		if err := s.backfillStandaloneMarkdownTagsInline(ctx, workspaceID, mdBackfillIDs); err != nil {
			return fmt.Errorf("drive search rebuild: backfill standalone Markdown tags: %w", err)
		}
		afterID = batch[len(batch)-1].ID
	}

	// 2. Re-index recoverable top-level Trash items using their original_path.
	afterID = ""
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		batch, err := s.store.Queries().ListDriveTrashForSearchRebuild(ctx, sqlcgen.ListDriveTrashForSearchRebuildParams{
			WorkspaceID: workspaceID,
			AfterID:     afterID,
			PageSize:    indexBatchSize,
		})
		if err != nil {
			return fmt.Errorf("drive search rebuild: list trash items: %w", err)
		}
		if len(batch) == 0 {
			break
		}
		if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			for _, candidate := range batch {
				live, err := q.GetDriveTrashItem(ctx, sqlcgen.GetDriveTrashItemParams{
					WorkspaceID: workspaceID,
					ItemID:      candidate.ItemID,
				})
				if errors.Is(err, sql.ErrNoRows) || (err == nil && live.State != trashReady) {
					continue
				}
				if err != nil {
					return err
				}
				class := pathClassification(live.OriginalPath, live.Kind)
				if err := s.syncDriveFTSTx(ctx, q, workspaceID, live.ItemID, path.Base(live.OriginalPath), live.OriginalPath, live.Kind, class, false, true); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			return fmt.Errorf("drive search rebuild: commit trash batch: %w", err)
		}
		afterID = batch[len(batch)-1].ItemID
	}

	// 3. Remove orphaned entries and any stray FTS5 rows, then stamp version.
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.GetDriveStorageSlug(ctx, workspaceID); errors.Is(err, sql.ErrNoRows) {
			return nil
		} else if err != nil {
			return err
		}
		orphans, err := q.ListOrphanedDriveFTSEntries(ctx, workspaceID)
		if err != nil {
			return fmt.Errorf("drive search rebuild: list orphans: %w", err)
		}
		orphanIDs := make([]string, 0, len(orphans))
		for _, orphan := range orphans {
			orphanIDs = append(orphanIDs, orphan.ItemID)
			if _, err := q.DB().ExecContext(ctx, "DELETE FROM drive_fts WHERE rowid = ?", orphan.FtsRowid); err != nil {
				return fmt.Errorf("drive search rebuild: delete orphan FTS row: %w", err)
			}
			if err := q.DeleteDriveFTSEntry(ctx, sqlcgen.DeleteDriveFTSEntryParams{
				WorkspaceID: workspaceID,
				ItemID:      orphan.ItemID,
			}); err != nil {
				return fmt.Errorf("drive search rebuild: delete orphan entry: %w", err)
			}
		}
		if len(orphanIDs) > 0 {
			if err := s.purgeDriveEmbeddingsTx(ctx, q.DB(), workspaceID, orphanIDs); err != nil {
				return fmt.Errorf("drive search rebuild: purge orphan drive embeddings: %w", err)
			}
		}
		wsMatch := "ws_token : " + fts.WorkspaceToken(workspaceID)
		if _, err := q.DB().ExecContext(ctx,
			`DELETE FROM drive_fts WHERE rowid IN (
				SELECT drive_fts.rowid FROM drive_fts
				WHERE drive_fts MATCH ?
				AND NOT EXISTS (
					SELECT 1 FROM drive_fts_entries AS e
					WHERE e.workspace_id = ? AND e.fts_rowid = drive_fts.rowid
				)
			)`,
			wsMatch, workspaceID,
		); err != nil {
			return fmt.Errorf("drive search rebuild: purge stray rows: %w", err)
		}
		return s.markSearchSchemaCurrentTx(ctx, q, workspaceID)
	})
}

// backfillStandaloneMarkdownTagsInline extracts content-sourced Markdown tags
// for active standalone .md items whose body_text was preserved across a
// drive_fts schema rebuild so upgraded databases backfill standalone .md tags
// without discarding or re-extracting existing PDF/text bodies.
func (s *Service) backfillStandaloneMarkdownTagsInline(ctx context.Context, workspaceID string, itemIDs []string) error {
	if !s.driveTagsEnabled || len(itemIDs) == 0 {
		return nil
	}
	type mdTagUpdate struct {
		itemID string
		tags   []string
	}
	updates := make([]mdTagUpdate, 0, len(itemIDs))
	for _, itemID := range itemIDs {
		if err := ctx.Err(); err != nil {
			return err
		}
		row, err := s.store.Queries().GetDriveItemForSearch(ctx, sqlcgen.GetDriveItemForSearchParams{
			WorkspaceID: workspaceID,
			ID:          itemID,
		})
		if err != nil {
			continue
		}
		if row.SizeBytes == 0 || row.SizeBytes > maxIndexedNoteBytes {
			updates = append(updates, mdTagUpdate{itemID: row.ID, tags: nil})
			continue
		}
		workCtx, cancel := context.WithTimeout(ctx, searchExtractionLimit)
		content, err := s.openBrowsableContent(workCtx, workspaceID, row.ID, true)
		if err != nil {
			cancel()
			if errors.Is(err, ErrIndexing) {
				return ErrIndexing
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if s.logger != nil {
				s.logger.WarnContext(ctx, "drive search rebuild: skipped standalone Markdown tag backfill", "workspace_id", workspaceID, "item_id", itemID)
			}
			continue
		}
		if row.LocalVersion != "" && content.ETag != contentETag(row.LocalVersion) {
			_ = content.Reader.Close()
			cancel()
			continue
		}
		if content.Size == 0 || content.Size > maxIndexedNoteBytes {
			_ = content.Reader.Close()
			cancel()
			updates = append(updates, mdTagUpdate{itemID: row.ID, tags: nil})
			continue
		}
		raw, readErr := io.ReadAll(io.LimitReader(content.Reader, maxIndexedNoteBytes+1))
		_ = content.Reader.Close()
		cancel()
		if readErr != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			continue
		}
		var tags []string
		if int64(len(raw)) <= maxIndexedNoteBytes {
			tags = parseDriveMarkdownContentTags(raw)
		}
		updates = append(updates, mdTagUpdate{itemID: row.ID, tags: tags})
	}
	if len(updates) == 0 {
		return nil
	}
	var tagChanges []wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		tagChanges = nil
		nowStr := db.FormatTime(s.clock.Now())
		for _, u := range updates {
			live, err := q.GetDriveItemForSearch(ctx, sqlcgen.GetDriveItemForSearchParams{
				WorkspaceID: workspaceID,
				ID:          u.itemID,
			})
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			standalone, err := isStandaloneDriveMarkdownRowTx(ctx, q, live)
			if err != nil {
				return err
			}
			if !standalone {
				continue
			}
			changed, err := s.replaceDriveItemTagsBySourceTx(ctx, q, workspaceID, live.ID, DriveTagSourceContent, u.tags, nowStr)
			if err != nil {
				return err
			}
			if changed {
				change, err := s.appendChange(ctx, q, workspaceID, live.ID, live.ParentID, wsync.OpUpsert)
				if err != nil {
					return err
				}
				tagChanges = append(tagChanges, change)
			}
		}
		return nil
	})
	if err == nil && len(tagChanges) > 0 {
		s.notifyChanges(tagChanges)
	}
	return err
}
