package drive

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
)

func detectEmbeddingsTables(ctx context.Context, store *db.Store) bool {
	var count int
	err := store.Reader().QueryRowContext(ctx, `
		SELECT COUNT(*)
		FROM sqlite_master
		WHERE type = 'table'
		  AND name IN (
			'embedding_indexes',
			'embedding_chunks',
			'embedding_item_refs',
			'embedding_dirty_items',
			'embedding_runtime_state'
		  )
	`).Scan(&count)
	return err == nil && count == 5
}

// SetEmbeddings attaches the runtime embeddings Service so Drive/Notes write
// paths can short-circuit disabled installs and wake the dirty-item worker
// after committing Note changes.
func (s *Service) SetEmbeddings(svc *embeddings.Service) {
	s.embeddings.Store(svc)
}

// NoteEmbeddingsProvider returns the embeddings.Provider that extracts
// canonical Note text (title, headings, and normalized body) and lists
// eligible Notes for resumable backfill.
func (s *Service) NoteEmbeddingsProvider() embeddings.Provider {
	return &noteEmbeddingsProvider{svc: s}
}

type noteEmbeddingsProvider struct {
	svc *Service
}

func (p *noteEmbeddingsProvider) Kind() embeddings.ItemKind {
	return embeddings.ItemKindNote
}

func (p *noteEmbeddingsProvider) FetchText(ctx context.Context, workspaceID, itemID string) (string, bool, error) {
	if workspaceID == "" || itemID == "" {
		return "", false, nil
	}
	if !p.svc.noteMetadataEnabled || !p.svc.noteSearchEnabled {
		return "", false, nil
	}

	var (
		title        string
		headingsJSON string
		bodyText     string
		found        bool
	)
	err := p.svc.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		err := tx.QueryRowContext(ctx, `
			SELECT m.title, m.headings, COALESCE(f.body_text, '')
			FROM indexed_note_metadata AS m
			JOIN notes_fts_entries AS e
			  ON e.workspace_id = m.workspace_id AND e.item_id = m.item_id
			LEFT JOIN notes_fts AS f
			  ON f.rowid = e.fts_rowid
			WHERE m.workspace_id = ? AND m.item_id = ?
		`, workspaceID, itemID).Scan(&title, &headingsJSON, &bodyText)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("drive embeddings: fetch note text: %w", err)
		}
		found = true
		return nil
	})
	if err != nil || !found {
		return "", false, err
	}

	text, err := buildNoteEmbeddingText(title, headingsJSON, bodyText)
	if err != nil {
		return "", false, err
	}
	if text == "" {
		return "", false, nil
	}
	return text, true, nil
}

func buildNoteEmbeddingText(title, headingsJSON, bodyText string) (string, error) {
	var headings []notemeta.Heading
	if trimmed := strings.TrimSpace(headingsJSON); trimmed != "" {
		if err := json.Unmarshal([]byte(trimmed), &headings); err != nil {
			return "", fmt.Errorf("drive embeddings: decode note headings: %w", err)
		}
	}

	headingLines := make([]string, 0, len(headings))
	for _, h := range headings {
		if text := strings.TrimSpace(h.Text); text != "" {
			headingLines = append(headingLines, text)
		}
	}

	sections := make([]string, 0, 3)
	if t := strings.TrimSpace(title); t != "" {
		sections = append(sections, t)
	}
	if len(headingLines) > 0 {
		sections = append(sections, strings.Join(headingLines, "\n"))
	}
	if b := strings.TrimSpace(bodyText); b != "" {
		sections = append(sections, b)
	}
	return strings.Join(sections, "\n\n"), nil
}

func (p *noteEmbeddingsProvider) ListBackfillBatch(ctx context.Context, _ int64, after embeddings.BackfillCursor, limit int) ([]embeddings.BackfillItem, error) {
	if !p.svc.noteMetadataEnabled || !p.svc.noteSearchEnabled || limit <= 0 {
		return nil, nil
	}

	var (
		rows *sql.Rows
		err  error
	)
	if after.WorkspaceID == "" && after.ItemID == "" {
		rows, err = p.svc.store.Reader().QueryContext(ctx, `
			SELECT m.workspace_id, m.item_id
			FROM indexed_note_metadata AS m
			JOIN notes_fts_entries AS e
			  ON e.workspace_id = m.workspace_id AND e.item_id = m.item_id
			ORDER BY m.workspace_id ASC, m.item_id ASC
			LIMIT ?
		`, limit)
	} else {
		rows, err = p.svc.store.Reader().QueryContext(ctx, `
			SELECT m.workspace_id, m.item_id
			FROM indexed_note_metadata AS m
			JOIN notes_fts_entries AS e
			  ON e.workspace_id = m.workspace_id AND e.item_id = m.item_id
			WHERE (m.workspace_id > ? OR (m.workspace_id = ? AND m.item_id > ?))
			ORDER BY m.workspace_id ASC, m.item_id ASC
			LIMIT ?
		`, after.WorkspaceID, after.WorkspaceID, after.ItemID, limit)
	}
	if err != nil {
		return nil, fmt.Errorf("drive embeddings: list note backfill batch: %w", err)
	}
	defer rows.Close()

	out := make([]embeddings.BackfillItem, 0, limit)
	for rows.Next() {
		var item embeddings.BackfillItem
		if err := rows.Scan(&item.WorkspaceID, &item.ItemID); err != nil {
			return nil, fmt.Errorf("drive embeddings: scan note backfill item: %w", err)
		}
		out = append(out, item)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("drive embeddings: iterate note backfill items: %w", err)
	}
	return out, nil
}

func (p *noteEmbeddingsProvider) HasUnembeddedItems(ctx context.Context, indexID int64) (bool, error) {
	if !p.svc.noteMetadataEnabled || !p.svc.noteSearchEnabled || !p.svc.embeddingsTableEnabled {
		return false, nil
	}

	var found int
	var err error
	if indexID <= 0 {
		err = p.svc.store.Reader().QueryRowContext(ctx, `
			SELECT 1
			FROM indexed_note_metadata AS m
			JOIN notes_fts_entries AS e
			  ON e.workspace_id = m.workspace_id AND e.item_id = m.item_id
			LIMIT 1
		`).Scan(&found)
	} else {
		err = p.svc.store.Reader().QueryRowContext(ctx, `
			SELECT 1
			FROM indexed_note_metadata AS m
			JOIN notes_fts_entries AS e
			  ON e.workspace_id = m.workspace_id AND e.item_id = m.item_id
			WHERE NOT EXISTS (
				SELECT 1
				FROM embedding_item_refs AS r
				WHERE r.index_id = ?
				  AND r.workspace_id = m.workspace_id
				  AND r.item_kind = ?
				  AND r.item_id = m.item_id
			)
			LIMIT 1
		`, indexID, string(embeddings.ItemKindNote)).Scan(&found)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("drive embeddings: check unembedded notes: %w", err)
	}
	return true, nil
}

func (p *noteEmbeddingsProvider) CountEligibleItems(ctx context.Context) (int64, error) {
	if !p.svc.noteMetadataEnabled || !p.svc.noteSearchEnabled {
		return 0, nil
	}
	var count int64
	err := p.svc.store.Reader().QueryRowContext(ctx, `
		SELECT COUNT(*)
		FROM indexed_note_metadata AS m
		JOIN notes_fts_entries AS e
		  ON e.workspace_id = m.workspace_id AND e.item_id = m.item_id
	`).Scan(&count)
	if err != nil {
		return 0, fmt.Errorf("drive embeddings: count eligible notes: %w", err)
	}
	return count, nil
}

// markNoteEmbeddingDirtyTx records a dirty Note inside the caller's SQLite
// write transaction only when embeddings are enabled. Disabled installs write
// zero dirty rows.
func (s *Service) markNoteEmbeddingDirtyTx(ctx context.Context, dbtx sqlcgen.DBTX, workspaceID, itemID string) (bool, error) {
	if !s.embeddingsTableEnabled || workspaceID == "" || itemID == "" {
		return false, nil
	}
	if svc := s.embeddings.Load(); svc != nil && !svc.Enabled() {
		return false, nil
	}
	_, marked, err := embeddings.MarkDirtyIfEnabledTx(ctx, dbtx, workspaceID, embeddings.ItemKindNote, itemID, s.clock.Now())
	return marked, err
}

// wakeEmbeddingsDirtyWorker nudges the background dirty-item drain job after a
// write transaction commits. Detaches from caller cancellation so a client
// disconnect right after commit cannot strand the newly written dirty row.
// Must never be called while holding a SQLite WriteTx.
func (s *Service) wakeEmbeddingsDirtyWorker(ctx context.Context) {
	svc := s.embeddings.Load()
	if svc == nil || !svc.Enabled() {
		return
	}
	wakeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := svc.WakeDirtyWorker(wakeCtx); err != nil && s.logger != nil {
		s.logger.WarnContext(wakeCtx, "could not wake embeddings dirty worker", "error", err)
	}
}

// purgeNoteEmbeddingsTx explicitly removes Note embedding references, pending
// dirty rows, and newly unreferenced chunks/vectors inside the caller's write
// transaction regardless of whether embeddings are currently enabled.
func (s *Service) purgeNoteEmbeddingsTx(ctx context.Context, dbtx sqlcgen.DBTX, workspaceID string, itemIDs []string) error {
	if !s.embeddingsTableEnabled || workspaceID == "" || len(itemIDs) == 0 {
		return nil
	}
	return embeddings.PurgeItemsTx(ctx, dbtx, workspaceID, embeddings.ItemKindNote, itemIDs)
}

// purgeIneligibleNoteEmbeddingsTx removes Note embedding references, pending
// dirty rows, and unreferenced chunks/vectors for any Note in workspaceID that
// is no longer in eligible_notes (outside the transient missing-item grace
// window), regardless of whether embeddings are enabled.
func (s *Service) purgeIneligibleNoteEmbeddingsTx(ctx context.Context, dbtx sqlcgen.DBTX, workspaceID string) error {
	if !s.embeddingsTableEnabled || !s.noteMetadataEnabled || workspaceID == "" {
		return nil
	}
	rows, err := dbtx.QueryContext(ctx, `
		SELECT DISTINCT item_id FROM (
			SELECT item_id
			FROM embedding_item_refs
			WHERE workspace_id = ? AND item_kind = ?
			  AND NOT EXISTS (
				SELECT 1 FROM eligible_notes AS e
				WHERE e.workspace_id = embedding_item_refs.workspace_id
				  AND e.item_id = embedding_item_refs.item_id
			  )
			  AND NOT EXISTS (
				SELECT 1 FROM drive_items AS d
				WHERE d.workspace_id = embedding_item_refs.workspace_id
				  AND d.id = embedding_item_refs.item_id
				  AND d.missing_since <> 0
			  )
			UNION
			SELECT item_id
			FROM embedding_dirty_items
			WHERE workspace_id = ? AND item_kind = ?
			  AND NOT EXISTS (
				SELECT 1 FROM eligible_notes AS e
				WHERE e.workspace_id = embedding_dirty_items.workspace_id
				  AND e.item_id = embedding_dirty_items.item_id
			  )
			  AND NOT EXISTS (
				SELECT 1 FROM drive_items AS d
				WHERE d.workspace_id = embedding_dirty_items.workspace_id
				  AND d.id = embedding_dirty_items.item_id
				  AND d.missing_since <> 0
			  )
		)
	`, workspaceID, string(embeddings.ItemKindNote), workspaceID, string(embeddings.ItemKindNote))
	if err != nil {
		return fmt.Errorf("drive embeddings: list ineligible notes: %w", err)
	}
	var itemIDs []string
	for rows.Next() {
		var itemID string
		if err := rows.Scan(&itemID); err != nil {
			_ = rows.Close()
			return fmt.Errorf("drive embeddings: scan ineligible note id: %w", err)
		}
		itemIDs = append(itemIDs, itemID)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return fmt.Errorf("drive embeddings: iterate ineligible note ids: %w", err)
	}
	if err := rows.Close(); err != nil {
		return fmt.Errorf("drive embeddings: close ineligible note ids: %w", err)
	}
	if len(itemIDs) == 0 {
		return nil
	}
	return embeddings.PurgeItemsTx(ctx, dbtx, workspaceID, embeddings.ItemKindNote, itemIDs)
}

// purgeWorkspaceDriveAndNoteEmbeddingsTx removes all Note and Drive embedding
// references, pending dirty rows, and newly unreferenced chunks/vectors for
// workspaceID inside the caller's write transaction regardless of whether
// embeddings are currently enabled, while leaving Mail embeddings intact on
// Storage Backend rebind.
func (s *Service) purgeWorkspaceDriveAndNoteEmbeddingsTx(ctx context.Context, dbtx sqlcgen.DBTX, workspaceID string) error {
	if !s.embeddingsTableEnabled || workspaceID == "" {
		return nil
	}
	if _, err := dbtx.ExecContext(ctx, `
		DELETE FROM embedding_item_refs
		WHERE workspace_id = ? AND item_kind IN (?, ?)
	`, workspaceID, string(embeddings.ItemKindNote), string(embeddings.ItemKindDrive)); err != nil {
		return fmt.Errorf("drive embeddings: purge workspace item refs: %w", err)
	}
	if _, err := dbtx.ExecContext(ctx, `
		DELETE FROM embedding_dirty_items
		WHERE workspace_id = ? AND item_kind IN (?, ?)
	`, workspaceID, string(embeddings.ItemKindNote), string(embeddings.ItemKindDrive)); err != nil {
		return fmt.Errorf("drive embeddings: purge workspace dirty items: %w", err)
	}
	if _, err := dbtx.ExecContext(ctx, `
		DELETE FROM embedding_chunks
		WHERE workspace_id = ?
		  AND NOT EXISTS (
			SELECT 1 FROM embedding_item_refs AS r
			WHERE r.index_id = embedding_chunks.index_id
			  AND r.workspace_id = embedding_chunks.workspace_id
			  AND r.content_hash = embedding_chunks.content_hash
		  )
	`, workspaceID); err != nil {
		return fmt.Errorf("drive embeddings: purge workspace unreferenced chunks: %w", err)
	}
	return nil
}

// syncRelocatedNoteEmbeddingsTx reconciles Note embedding state after one or
// more file rows were renamed, moved, or restored:
//   - Files no longer in eligible_notes (moved out of an active Note Folder,
//     renamed away from .md, hidden) have their Note embeddings and dirty rows
//     purged immediately regardless of whether embeddings are enabled.
//   - Files still in eligible_notes that already have current indexed metadata
//     and FTS rows (renamed/moved inside an active Note Folder) are marked
//     dirty when embeddings are enabled.
//   - Newly eligible files lacking FTS rows are left to refreshNoteMetadata ->
//     writeNoteSearchTx, which parses them and marks them dirty once indexed.
func (s *Service) syncRelocatedNoteEmbeddingsTx(ctx context.Context, dbtx sqlcgen.DBTX, workspaceID string, itemIDs []string) (bool, error) {
	if !s.embeddingsTableEnabled || !s.noteMetadataEnabled || !s.noteSearchEnabled || workspaceID == "" || len(itemIDs) == 0 {
		return false, nil
	}
	seen := make(map[string]struct{}, len(itemIDs))
	deduped := make([]string, 0, len(itemIDs))
	for _, itemID := range itemIDs {
		if itemID == "" {
			continue
		}
		if _, ok := seen[itemID]; ok {
			continue
		}
		seen[itemID] = struct{}{}
		deduped = append(deduped, itemID)
	}
	if len(deduped) == 0 {
		return false, nil
	}

	rawIDs, err := json.Marshal(deduped)
	if err != nil {
		return false, err
	}
	rows, err := dbtx.QueryContext(ctx, `
		SELECT req.value,
		       EXISTS(SELECT 1 FROM eligible_notes AS e WHERE e.workspace_id = ? AND e.item_id = req.value) AS eligible,
		       EXISTS(
			       SELECT 1
			       FROM indexed_note_metadata AS m
			       JOIN notes_fts_entries AS f
			         ON f.workspace_id = m.workspace_id AND f.item_id = m.item_id
			       WHERE m.workspace_id = ? AND m.item_id = req.value
		       ) AS indexed
		FROM json_each(?) AS req
	`, workspaceID, workspaceID, string(rawIDs))
	if err != nil {
		return false, fmt.Errorf("drive embeddings: classify relocated notes: %w", err)
	}
	var purgeIDs, dirtyIDs []string
	for rows.Next() {
		var (
			itemID   string
			eligible int
			indexed  int
		)
		if err := rows.Scan(&itemID, &eligible, &indexed); err != nil {
			_ = rows.Close()
			return false, fmt.Errorf("drive embeddings: scan relocated note state: %w", err)
		}
		if eligible == 0 {
			purgeIDs = append(purgeIDs, itemID)
		} else if indexed == 1 {
			dirtyIDs = append(dirtyIDs, itemID)
		}
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return false, fmt.Errorf("drive embeddings: iterate relocated note state: %w", err)
	}
	if err := rows.Close(); err != nil {
		return false, fmt.Errorf("drive embeddings: close relocated note state: %w", err)
	}

	if len(purgeIDs) > 0 {
		if err := s.purgeNoteEmbeddingsTx(ctx, dbtx, workspaceID, purgeIDs); err != nil {
			return false, err
		}
	}
	anyDirty := false
	for _, itemID := range dirtyIDs {
		marked, err := s.markNoteEmbeddingDirtyTx(ctx, dbtx, workspaceID, itemID)
		if err != nil {
			return false, err
		}
		if marked {
			anyDirty = true
		}
	}
	return anyDirty, nil
}

func (s *Service) syncReconciledNoteEmbeddingsTx(ctx context.Context, dbtx sqlcgen.DBTX, workspaceID string, batch []reconciledItem) (bool, error) {
	if !s.embeddingsTableEnabled || !s.noteMetadataEnabled || !s.noteSearchEnabled || workspaceID == "" || len(batch) == 0 {
		return false, nil
	}
	var (
		fileIDs       []string
		folderChanged bool
	)
	for _, item := range batch {
		if !item.changed || item.created {
			continue
		}
		if item.kind == "folder" {
			folderChanged = true
		} else if item.kind == "file" {
			fileIDs = append(fileIDs, item.id)
		}
	}
	if folderChanged {
		if err := s.purgeIneligibleNoteEmbeddingsTx(ctx, dbtx, workspaceID); err != nil {
			return false, err
		}
	}
	if len(fileIDs) == 0 {
		return false, nil
	}
	return s.syncRelocatedNoteEmbeddingsTx(ctx, dbtx, workspaceID, fileIDs)
}
