package drive

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// ReindexStats reports rebuilt item counts and any Workspaces skipped because
// their storage was temporarily unavailable or still running its startup scan.
type ReindexStats struct {
	Items               int64
	SkippedWorkspaces   int64
	SkippedWorkspaceIDs []string
}

func checkDriveReindexStop(ctx context.Context, shouldStop func() bool) error {
	if shouldStop != nil && shouldStop() {
		return db.ErrSearchReindexCancelled
	}
	return ctx.Err()
}

func (s *Service) listDriveWorkspaceIDs(ctx context.Context) ([]string, error) {
	rows, err := s.store.Reader().QueryContext(ctx, `SELECT workspace_id FROM drive_workspaces ORDER BY workspace_id`)
	if err != nil {
		return nil, fmt.Errorf("drive search reindex: list workspaces: %w", err)
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var wsID string
		if err := rows.Scan(&wsID); err != nil {
			return nil, fmt.Errorf("drive search reindex: scan workspace id: %w", err)
		}
		ids = append(ids, wsID)
	}
	return ids, rows.Err()
}

// workspaceAvailableForReindex checks whether workspaceID's storage is online
// and not currently running its startup scan. Returns (ok=false, err=nil) when
// the Workspace should be skipped rather than failing the whole rebuild.
func (s *Service) workspaceAvailableForReindex(ctx context.Context, workspaceID string) (bool, error) {
	if statusErr := s.workspaceStatus(workspaceID); statusErr != nil {
		if s.logger != nil {
			s.logger.WarnContext(ctx, "search reindex: skipping workspace whose storage is not ready", "workspace_id", workspaceID, "reason", statusErr.Error())
		}
		return false, nil
	}
	_, isS3, err := s.resolveS3WorkspaceForRead(ctx, workspaceID)
	if errors.Is(err, ErrNotFound) {
		return false, nil
	}
	if err != nil {
		if s.logger != nil {
			s.logger.WarnContext(ctx, "search reindex: skipping workspace with unavailable storage configuration", "workspace_id", workspaceID, "reason", err.Error())
		}
		return false, nil
	}
	if isS3 {
		return true, nil
	}
	slug, err := s.store.Queries().GetDriveStorageSlug(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	root, err := s.openWorkspaceRoot(slug, s.workspaceOverride(workspaceID, slug))
	if err != nil {
		if s.logger != nil {
			s.logger.WarnContext(ctx, "search reindex: skipping workspace with unreachable local storage", "workspace_id", workspaceID, "reason", err.Error())
		}
		return false, nil
	}
	_ = root.Close()
	return true, nil
}

// ReindexDriveSearch rebuilds drive_fts and drive_fts_entries across every
// reachable Workspace from canonical drive_items and drive_trash_items rows.
// Existing body_text is preserved until a fresh read succeeds, and any pending
// extractions left behind by a read error or cancellation fall back to the
// background extraction queue when running inside a live server.
func (s *Service) ReindexDriveSearch(ctx context.Context, shouldStop func() bool) (ReindexStats, error) {
	if !s.searchEnabled {
		return ReindexStats{}, nil
	}
	workspaces, err := s.listDriveWorkspaceIDs(ctx)
	if err != nil {
		return ReindexStats{}, err
	}
	var stats ReindexStats
	for _, workspaceID := range workspaces {
		if err := checkDriveReindexStop(ctx, shouldStop); err != nil {
			return stats, err
		}
		ok, err := s.workspaceAvailableForReindex(ctx, workspaceID)
		if err != nil {
			return stats, err
		}
		if !ok {
			stats.SkippedWorkspaces++
			stats.SkippedWorkspaceIDs = append(stats.SkippedWorkspaceIDs, workspaceID)
			continue
		}
		n, err := s.reindexWorkspaceDriveSearch(ctx, workspaceID, shouldStop)
		stats.Items += n
		if err != nil {
			return stats, err
		}
	}

	if err := checkDriveReindexStop(ctx, shouldStop); err != nil {
		return stats, err
	}
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if s.embeddingsTableEnabled {
			rows, err := q.DB().QueryContext(ctx, `
				SELECT DISTINCT workspace_id
				FROM drive_fts_entries
				WHERE NOT EXISTS (SELECT 1 FROM drive_workspaces AS w WHERE w.workspace_id = drive_fts_entries.workspace_id)
			`)
			if err != nil {
				return err
			}
			var staleWS []string
			for rows.Next() {
				var wsID string
				if err := rows.Scan(&wsID); err != nil {
					_ = rows.Close()
					return err
				}
				staleWS = append(staleWS, wsID)
			}
			if err := rows.Err(); err != nil {
				_ = rows.Close()
				return err
			}
			if err := rows.Close(); err != nil {
				return err
			}
			for _, wsID := range staleWS {
				if err := s.purgeWorkspaceDriveAndNoteEmbeddingsTx(ctx, q.DB(), wsID); err != nil {
					return err
				}
			}
		}
		if _, err := q.DB().ExecContext(ctx, `
DELETE FROM drive_fts_entries
WHERE NOT EXISTS (SELECT 1 FROM drive_workspaces AS w WHERE w.workspace_id = drive_fts_entries.workspace_id)`); err != nil {
			return err
		}
		_, err := q.DB().ExecContext(ctx, `
DELETE FROM drive_fts
WHERE rowid NOT IN (SELECT fts_rowid FROM drive_fts_entries)`)
		return err
	}); err != nil {
		return stats, fmt.Errorf("drive search reindex: sweep stray rows: %w", err)
	}
	return stats, nil
}

type driveBodyRefreshTask struct {
	itemID string
	rowID  int64
}

func (s *Service) reindexWorkspaceDriveSearch(ctx context.Context, workspaceID string, shouldStop func() bool) (int64, error) {
	if _, err := s.store.Queries().GetDriveStorageSlug(ctx, workspaceID); errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	} else if err != nil {
		return 0, err
	}
	var indexed int64

	// 1. Re-index active non-tool Drive items in bounded batches. Keep existing
	// body_text intact during the metadata write so a failed read or mid-run
	// cancellation never destroys searchable bodies.
	var afterID string
	for {
		if err := checkDriveReindexStop(ctx, shouldStop); err != nil {
			return indexed, err
		}
		batch, err := s.store.Queries().ListDriveItemsForSearchRebuild(ctx, sqlcgen.ListDriveItemsForSearchRebuildParams{
			WorkspaceID: workspaceID,
			AfterID:     afterID,
			PageSize:    indexBatchSize,
		})
		if err != nil {
			return indexed, fmt.Errorf("drive search reindex: list active items: %w", err)
		}
		if len(batch) == 0 {
			break
		}
		var extraction driveBodyBatch
		var refreshTasks []driveBodyRefreshTask
		var batchIndexed int64
		if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := checkDriveReindexStop(ctx, shouldStop); err != nil {
				return err
			}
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
				batchIndexed++
				// If the item kept an existing body_text (was not queued into extraction),
				// record it for safe read-then-replace refresh so corrupted bodies are
				// also repaired without wiping before a successful read.
				addedToExtraction := len(extraction.text) > beforeText || len(extraction.pdf) > beforePDF
				if !addedToExtraction && live.MissingSince == 0 {
					format := driveBodyFormat(live.Name, live.Kind)
					if format != bodyUnsupported {
						eligible, _, err := driveBodyEligibility(ctx, q, workspaceID, live.ID, live.Name, live.Classification, format)
						if err != nil {
							return err
						}
						if eligible {
							rowID, err := q.GetDriveFTSEntryRowID(ctx, sqlcgen.GetDriveFTSEntryRowIDParams{
								WorkspaceID: workspaceID,
								ItemID:      live.ID,
							})
							if err == nil && rowID != 0 {
								refreshTasks = append(refreshTasks, driveBodyRefreshTask{itemID: live.ID, rowID: rowID})
							}
						} else if s.driveTagsEnabled && live.Kind == "file" && IsMarkdownName(live.Name) && (live.SizeBytes == 0 || live.SizeBytes > maxIndexedNoteBytes) {
							// driveBodyEligibility skips empty and >2 MiB Markdown files (matching
							// maxIndexedNoteBytes), so clear any stale content-sourced tags here
							// because those rows never reach refreshExistingDriveBodiesInline.
							standalone, checkErr := isStandaloneDriveMarkdownRowTx(ctx, q, live)
							if checkErr != nil {
								return checkErr
							}
							if standalone {
								if _, tagErr := s.replaceDriveItemTagsBySourceTx(ctx, q, workspaceID, live.ID, DriveTagSourceContent, nil, db.FormatTime(s.clock.Now())); tagErr != nil {
									return tagErr
								}
							}
						}
					}
				}
			}
			return nil
		}); err != nil {
			return indexed, fmt.Errorf("drive search reindex: commit active batch: %w", err)
		}
		indexed += batchIndexed
		if err := s.extractDriveBodyBatchInline(ctx, workspaceID, extraction, shouldStop); err != nil {
			return indexed, err
		}
		if err := s.refreshExistingDriveBodiesInline(ctx, workspaceID, refreshTasks, shouldStop); err != nil {
			return indexed, err
		}
		afterID = batch[len(batch)-1].ID
	}

	// 2. Re-index recoverable top-level Trash items using their original_path.
	afterID = ""
	for {
		if err := checkDriveReindexStop(ctx, shouldStop); err != nil {
			return indexed, err
		}
		batch, err := s.store.Queries().ListDriveTrashForSearchRebuild(ctx, sqlcgen.ListDriveTrashForSearchRebuildParams{
			WorkspaceID: workspaceID,
			AfterID:     afterID,
			PageSize:    indexBatchSize,
		})
		if err != nil {
			return indexed, fmt.Errorf("drive search reindex: list trash items: %w", err)
		}
		if len(batch) == 0 {
			break
		}
		var batchIndexed int64
		if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := checkDriveReindexStop(ctx, shouldStop); err != nil {
				return err
			}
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
				batchIndexed++
			}
			return nil
		}); err != nil {
			return indexed, fmt.Errorf("drive search reindex: commit trash batch: %w", err)
		}
		indexed += batchIndexed
		afterID = batch[len(batch)-1].ItemID
	}

	// 3. Remove orphaned entries and any stray FTS5 rows, then stamp version.
	if err := checkDriveReindexStop(ctx, shouldStop); err != nil {
		return indexed, err
	}
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.GetDriveStorageSlug(ctx, workspaceID); errors.Is(err, sql.ErrNoRows) {
			return nil
		} else if err != nil {
			return err
		}
		orphans, err := q.ListOrphanedDriveFTSEntries(ctx, workspaceID)
		if err != nil {
			return fmt.Errorf("drive search reindex: list orphans: %w", err)
		}
		orphanIDs := make([]string, 0, len(orphans))
		for _, orphan := range orphans {
			orphanIDs = append(orphanIDs, orphan.ItemID)
			if _, err := q.DB().ExecContext(ctx, "DELETE FROM drive_fts WHERE rowid = ?", orphan.FtsRowid); err != nil {
				return fmt.Errorf("drive search reindex: delete orphan FTS row: %w", err)
			}
			if err := q.DeleteDriveFTSEntry(ctx, sqlcgen.DeleteDriveFTSEntryParams{
				WorkspaceID: workspaceID,
				ItemID:      orphan.ItemID,
			}); err != nil {
				return fmt.Errorf("drive search reindex: delete orphan entry: %w", err)
			}
		}
		if len(orphanIDs) > 0 {
			if err := s.purgeDriveEmbeddingsTx(ctx, q.DB(), workspaceID, orphanIDs); err != nil {
				return fmt.Errorf("drive search reindex: purge orphan drive embeddings: %w", err)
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
			return fmt.Errorf("drive search reindex: purge stray rows: %w", err)
		}
		return s.markSearchSchemaCurrentTx(ctx, q, workspaceID)
	}); err != nil {
		return indexed, err
	}
	return indexed, nil
}

type pendingBodyItem struct {
	task   driveBodyTask
	format bodyFormat
}

func (s *Service) extractDriveBodyBatchInline(ctx context.Context, workspaceID string, batch driveBodyBatch, shouldStop func() bool) error {
	items := make([]pendingBodyItem, 0, len(batch.text)+len(batch.pdf))
	for _, t := range batch.text {
		items = append(items, pendingBodyItem{task: t, format: bodyText})
	}
	for _, t := range batch.pdf {
		items = append(items, pendingBodyItem{task: t, format: bodyPDF})
	}
	if len(items) == 0 {
		return nil
	}

	results := make([]extractedDriveBody, 0, len(items))
	var fallback driveBodyBatch
	var stopErr error
	for idx, item := range items {
		if err := checkDriveReindexStop(ctx, shouldStop); err != nil {
			// Fall back any remaining pending tasks to the durable extraction queue
			// when running in a live server so rows are never stranded as pending.
			for _, rem := range items[idx:] {
				fallback.add(rem.task, rem.format)
			}
			stopErr = err
			break
		}
		body, contentTags, err := s.extractDriveBody(ctx, workspaceID, item.task)
		switch {
		case errors.Is(err, sql.ErrNoRows):
			continue // Superseded by a concurrent write.
		case err != nil:
			if ctx.Err() != nil {
				for _, rem := range items[idx:] {
					fallback.add(rem.task, rem.format)
				}
				stopErr = ctx.Err()
				break
			}
			fallback.add(item.task, item.format)
			if s.logger != nil {
				s.logger.WarnContext(ctx, "drive search reindex: failed to extract file body inline", "workspace_id", workspaceID, "item_id", item.task.ItemID)
			}
			continue
		default:
			results = append(results, extractedDriveBody{task: item.task, body: body, contentTags: contentTags})
		}
		if stopErr != nil {
			break
		}
	}

	publishCtx := ctx
	if stopErr != nil && ctx.Err() != nil {
		publishCtx = context.WithoutCancel(ctx)
	}
	if len(results) > 0 {
		if err := s.publishExtractedDriveBodies(publishCtx, workspaceID, results); err != nil && stopErr == nil {
			return err
		}
	}
	if s.jobs != nil && (len(fallback.text) > 0 || len(fallback.pdf) > 0) {
		_ = s.store.WriteTx(publishCtx, func(ctx context.Context, q *sqlcgen.Queries) error {
			return s.enqueueDriveBodyBatchTx(ctx, q, workspaceID, fallback)
		})
	}
	return stopErr
}

// refreshExistingDriveBodiesInline re-reads file bodies for rows that already
// have stored body_text and replaces body_text only after a successful read,
// ensuring failed reads or cancellation never wipe an existing searchable body.
func (s *Service) refreshExistingDriveBodiesInline(ctx context.Context, workspaceID string, tasks []driveBodyRefreshTask, shouldStop func() bool) error {
	if len(tasks) == 0 {
		return nil
	}
	type refreshedBody struct {
		task        driveBodyRefreshTask
		body        sql.NullString
		contentTags *[]string
	}
	updates := make([]refreshedBody, 0, len(tasks))
	for _, task := range tasks {
		if err := checkDriveReindexStop(ctx, shouldStop); err != nil {
			return err
		}
		row, err := s.store.Queries().GetDriveItemForSearch(ctx, sqlcgen.GetDriveItemForSearchParams{
			WorkspaceID: workspaceID,
			ID:          task.itemID,
		})
		if err != nil {
			continue
		}
		format := driveBodyFormat(row.Name, row.Kind)
		if format == bodyUnsupported {
			continue
		}
		workCtx, cancel := context.WithTimeout(ctx, searchExtractionLimit)
		body, contentTags, err := s.readDriveSearchBody(workCtx, workspaceID, row, format)
		cancel()
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if s.logger != nil && !errors.Is(err, errPDFToolMissing) {
				s.logger.WarnContext(ctx, "drive search reindex: kept existing body after read failure", "workspace_id", workspaceID, "item_id", task.itemID)
			}
			continue
		}
		if body == "" {
			body = emptyDriveBody
		}
		updates = append(updates, refreshedBody{
			task:        task,
			body:        sql.NullString{String: body, Valid: true},
			contentTags: contentTags,
		})
	}
	if len(updates) == 0 {
		return nil
	}
	var tagChanges []wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		tagChanges = nil
		var tagNowStr string
		getTagNow := func() string {
			if tagNowStr == "" {
				tagNowStr = db.FormatTime(s.clock.Now())
			}
			return tagNowStr
		}
		for _, u := range updates {
			res, err := q.DB().ExecContext(ctx, `UPDATE drive_fts SET body_text = ?
				WHERE rowid = ? AND EXISTS (
					SELECT 1 FROM drive_fts_entries AS e JOIN drive_items AS i
						ON i.workspace_id = e.workspace_id AND i.id = e.item_id
					WHERE e.workspace_id = ? AND e.item_id = ? AND e.fts_rowid = ?
					AND (i.rel_path < '.trash/' OR i.rel_path >= '.trash0')
				)`, u.body, u.task.rowID, workspaceID, u.task.itemID, u.task.rowID)
			if err != nil {
				return err
			}
			affected, err := res.RowsAffected()
			if err != nil {
				return err
			}
			if affected == 0 || !s.driveTagsEnabled || u.contentTags == nil {
				continue
			}
			live, liveErr := q.GetDriveItemForSearch(ctx, sqlcgen.GetDriveItemForSearchParams{
				WorkspaceID: workspaceID,
				ID:          u.task.itemID,
			})
			if liveErr != nil && !errors.Is(liveErr, sql.ErrNoRows) {
				return liveErr
			}
			if liveErr == nil {
				standalone, checkErr := isStandaloneDriveMarkdownRowTx(ctx, q, live)
				if checkErr != nil {
					return checkErr
				}
				if standalone {
					changed, err := s.replaceDriveItemTagsBySourceTx(ctx, q, workspaceID, live.ID, DriveTagSourceContent, *u.contentTags, getTagNow())
					if err != nil {
						return err
					}
					if changed {
						change, chErr := s.appendChange(ctx, q, workspaceID, live.ID, live.ParentID, wsync.OpUpsert)
						if chErr != nil {
							return chErr
						}
						tagChanges = append(tagChanges, change)
					}
				}
			}
		}
		return nil
	})
	if err == nil && len(tagChanges) > 0 {
		s.notifyChanges(tagChanges)
	}
	return err
}

type eligibleNoteRow struct {
	item           sqlcgen.DriveItem
	contentVersion string
}

// ReindexNotesSearch rebuilds notes_fts, notes_fts_entries, and
// note_search_properties across every reachable Workspace from canonical
// eligible notes in storage, reusing the standard note parser and
// writeNoteSearchTx.
func (s *Service) ReindexNotesSearch(ctx context.Context, shouldStop func() bool) (ReindexStats, error) {
	if !s.noteMetadataEnabled || !s.noteSearchEnabled {
		return ReindexStats{}, nil
	}
	workspaces, err := s.listDriveWorkspaceIDs(ctx)
	if err != nil {
		return ReindexStats{}, err
	}
	var stats ReindexStats
	for _, workspaceID := range workspaces {
		if err := checkDriveReindexStop(ctx, shouldStop); err != nil {
			return stats, err
		}
		ok, err := s.workspaceAvailableForReindex(ctx, workspaceID)
		if err != nil {
			return stats, err
		}
		if !ok {
			stats.SkippedWorkspaces++
			stats.SkippedWorkspaceIDs = append(stats.SkippedWorkspaceIDs, workspaceID)
			continue
		}
		n, err := s.reindexWorkspaceNotesSearch(ctx, workspaceID, shouldStop)
		stats.Items += n
		if err != nil {
			return stats, err
		}
	}

	if err := checkDriveReindexStop(ctx, shouldStop); err != nil {
		return stats, err
	}
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.DB().ExecContext(ctx, `
DELETE FROM notes_fts_entries
WHERE NOT EXISTS (SELECT 1 FROM drive_workspaces AS w WHERE w.workspace_id = notes_fts_entries.workspace_id)`); err != nil {
			return err
		}
		_, err := q.DB().ExecContext(ctx, `
DELETE FROM notes_fts
WHERE rowid NOT IN (SELECT fts_rowid FROM notes_fts_entries)`)
		return err
	}); err != nil {
		return stats, fmt.Errorf("notes search reindex: sweep stray rows: %w", err)
	}
	return stats, nil
}

func (s *Service) listEligibleNotesBatch(ctx context.Context, workspaceID, afterID string, limit int) ([]eligibleNoteRow, error) {
	rows, err := s.store.Reader().QueryContext(ctx, `
SELECT i.id, i.workspace_id, i.rel_path, i.parent_id, i.name, i.kind,
       i.size_bytes, i.modified_ns, i.classification, i.scan_generation,
       i.self_write, i.sort_key, i.local_identity, i.local_version,
       i.content_hash, i.missing_since, CAST(e.content_version AS TEXT)
FROM drive_items AS i
JOIN eligible_notes AS e ON e.workspace_id = i.workspace_id AND e.item_id = i.id
WHERE i.workspace_id = ? AND i.id > ?
ORDER BY i.id
LIMIT ?`, workspaceID, afterID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]eligibleNoteRow, 0, limit)
	for rows.Next() {
		var r eligibleNoteRow
		if err := rows.Scan(
			&r.item.ID, &r.item.WorkspaceID, &r.item.RelPath, &r.item.ParentID,
			&r.item.Name, &r.item.Kind, &r.item.SizeBytes, &r.item.ModifiedNs,
			&r.item.Classification, &r.item.ScanGeneration, &r.item.SelfWrite,
			&r.item.SortKey, &r.item.LocalIdentity, &r.item.LocalVersion,
			&r.item.ContentHash, &r.item.MissingSince, &r.contentVersion,
		); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Service) reindexWorkspaceNotesSearch(ctx context.Context, workspaceID string, shouldStop func() bool) (int64, error) {
	target, isS3, err := s.resolveS3WorkspaceForRead(ctx, workspaceID)
	if errors.Is(err, ErrNotFound) {
		return 0, nil
	}
	if err != nil {
		return 0, fmt.Errorf("notes search reindex: resolve storage: %w", err)
	}
	var indexed int64
	var afterID string
	for {
		if err := checkDriveReindexStop(ctx, shouldStop); err != nil {
			return indexed, err
		}
		batch, err := s.listEligibleNotesBatch(ctx, workspaceID, afterID, indexBatchSize)
		if err != nil {
			return indexed, fmt.Errorf("notes search reindex: list eligible notes: %w", err)
		}
		if len(batch) == 0 {
			break
		}
		if isS3 {
			n, err := s.reindexS3NotesBatch(ctx, workspaceID, target, batch, shouldStop)
			indexed += n
			if err != nil {
				return indexed, err
			}
		} else {
			n, err := s.reindexLocalNotesBatch(ctx, workspaceID, batch, shouldStop)
			indexed += n
			if err != nil {
				return indexed, err
			}
		}
		afterID = batch[len(batch)-1].item.ID
	}

	// Remove orphaned notes_fts_entries and stray notes_fts rows for this workspace.
	if err := checkDriveReindexStop(ctx, shouldStop); err != nil {
		return indexed, err
	}
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.DB().ExecContext(ctx, `
DELETE FROM notes_fts_entries
WHERE workspace_id = ?
  AND NOT EXISTS (
      SELECT 1 FROM indexed_note_metadata AS m
      WHERE m.workspace_id = notes_fts_entries.workspace_id AND m.item_id = notes_fts_entries.item_id
  )`, workspaceID); err != nil {
			return err
		}
		wsMatch := "ws_token : " + fts.WorkspaceToken(workspaceID)
		if _, err := q.DB().ExecContext(ctx, `
DELETE FROM notes_fts WHERE rowid IN (
    SELECT notes_fts.rowid FROM notes_fts
    WHERE notes_fts MATCH ?
      AND NOT EXISTS (
          SELECT 1 FROM notes_fts_entries AS e
          WHERE e.workspace_id = ? AND e.fts_rowid = notes_fts.rowid
      )
)`, wsMatch, workspaceID); err != nil {
			return err
		}
		return s.purgeIneligibleNoteEmbeddingsTx(ctx, q.DB(), workspaceID)
	}); err != nil {
		return indexed, fmt.Errorf("notes search reindex: sweep workspace orphans: %w", err)
	}
	return indexed, nil
}

func (s *Service) reindexLocalNotesBatch(ctx context.Context, workspaceID string, batch []eligibleNoteRow, shouldStop func() bool) (int64, error) {
	unlock := s.lockWorkspace(workspaceID)
	defer unlock()
	if err := s.workspaceStatus(workspaceID); err != nil {
		if s.logger != nil {
			s.logger.WarnContext(ctx, "notes search reindex: workspace became unavailable mid-rebuild", "workspace_id", workspaceID, "reason", err.Error())
		}
		return 0, nil
	}
	slug, err := s.store.Queries().GetDriveStorageSlug(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	root, err := s.openWorkspaceRoot(slug, s.workspaceOverride(workspaceID, slug))
	if err != nil {
		if s.logger != nil {
			s.logger.WarnContext(ctx, "notes search reindex: workspace root became unreachable", "workspace_id", workspaceID, "reason", err.Error())
		}
		return 0, nil
	}
	defer root.Close()

	opts := s.noteProjectionOptions()
	updates := make([]noteMetadataUpdate, 0, len(batch))
	for _, row := range batch {
		if err := checkDriveReindexStop(ctx, shouldStop); err != nil {
			return 0, err
		}
		meta, err := readLocalNoteMetadata(root, row.item, opts)
		if err != nil {
			if !errors.Is(err, ErrSourceChanged) && !errors.Is(err, ErrNotFound) &&
				!errors.Is(err, ErrNoteTooLarge) && !errors.Is(err, ErrInvalidUTF8) && s.logger != nil {
				s.logger.WarnContext(ctx, "notes search reindex: could not read Note metadata", "workspace_id", workspaceID, "item_id", row.item.ID, scanErrorAttr(err))
			}
			continue
		}
		updates = append(updates, noteMetadataUpdate{id: row.item.ID, version: row.contentVersion, meta: meta})
	}
	if len(updates) == 0 {
		return 0, nil
	}
	var embeddingsDirty bool
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for _, update := range updates {
			_, dirty, err := s.writeNoteMetadataTxWithForce(ctx, q, workspaceID, update.id, update.version, update.meta, true)
			if err != nil {
				return err
			}
			if dirty {
				embeddingsDirty = true
			}
		}
		return nil
	}); err != nil {
		return 0, fmt.Errorf("notes search reindex: commit local batch: %w", err)
	}
	if embeddingsDirty {
		s.wakeEmbeddingsDirtyWorker(ctx)
	}
	return int64(len(updates)), nil
}

func (s *Service) reindexS3NotesBatch(ctx context.Context, workspaceID string, target s3WorkspaceTarget, batch []eligibleNoteRow, shouldStop func() bool) (int64, error) {
	client := s.newS3Client(target.cfg)
	opts := s.noteProjectionOptions()
	updates := make([]noteMetadataUpdate, 0, len(batch))
	for _, row := range batch {
		if err := checkDriveReindexStop(ctx, shouldStop); err != nil {
			return 0, err
		}
		etag := s3RowETag(row.item)
		if etag == "" {
			continue
		}
		reader := newS3ContentReader(ctx, client, target.objectKey(row.item.RelPath), s3ObjectMeta{ETag: etag, Size: row.item.SizeBytes})
		meta, err := readNoteMetadata(reader, row.item.SizeBytes, opts)
		_ = reader.Close()
		if err != nil {
			if !errors.Is(err, ErrSourceChanged) && !errors.Is(err, ErrNotFound) &&
				!errors.Is(err, ErrNoteTooLarge) && !errors.Is(err, ErrInvalidUTF8) && s.logger != nil {
				s.logger.WarnContext(ctx, "notes search reindex: could not read S3 Note metadata", "workspace_id", workspaceID, "item_id", row.item.ID, scanErrorAttr(err))
			}
			continue
		}
		updates = append(updates, noteMetadataUpdate{id: row.item.ID, version: row.contentVersion, meta: meta})
	}
	if len(updates) == 0 {
		return 0, nil
	}
	unlock := s.lockWorkspace(workspaceID)
	defer unlock()
	current, isS3, err := s.resolveS3WorkspaceForRead(ctx, workspaceID)
	if errors.Is(err, ErrNotFound) || (err == nil && (!isS3 || current != target)) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	var committed int64
	var embeddingsDirty bool
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		ok, err := noteMetadataStorageCurrent(ctx, q, workspaceID, &target)
		if err != nil || !ok {
			return err
		}
		for _, update := range updates {
			_, dirty, err := s.writeNoteMetadataTxWithForce(ctx, q, workspaceID, update.id, update.version, update.meta, true)
			if err != nil {
				return err
			}
			if dirty {
				embeddingsDirty = true
			}
			committed++
		}
		return nil
	}); err != nil {
		return 0, fmt.Errorf("notes search reindex: commit S3 batch: %w", err)
	}
	if embeddingsDirty {
		s.wakeEmbeddingsDirtyWorker(ctx)
	}
	return committed, nil
}
