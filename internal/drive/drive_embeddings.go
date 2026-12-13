package drive

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
)

// DriveEmbeddingsProvider returns the embeddings.Provider that extracts
// canonical Drive file text directly from SQLite drive_fts.body_text (plus
// filename/path metadata) and lists eligible extracted Drive files for
// resumable backfill.
func (s *Service) DriveEmbeddingsProvider() embeddings.Provider {
	return &driveEmbeddingsProvider{svc: s}
}

type driveEmbeddingsProvider struct {
	svc *Service
}

func (p *driveEmbeddingsProvider) Kind() embeddings.ItemKind {
	return embeddings.ItemKindDrive
}

// driveEmbeddingsEligibleSQL returns the SQL predicate identifying active,
// non-trashed, non-missing, non-Note Drive files that already have non-empty
// extracted drive_fts.body_text.
func driveEmbeddingsEligibleSQL(noteMetadataEnabled bool) string {
	sql := `i.kind = 'file'
		AND i.classification IN ('visible', 'hidden')
		AND i.missing_since = 0
		AND (i.rel_path < '.trash/' OR i.rel_path >= '.trash0')
		AND f.body_text IS NOT NULL
		AND f.body_text <> ''
		AND f.body_text <> ' '
		AND f.body_text <> '  '
		AND trim(f.body_text, ' ' || char(9) || char(10) || char(13)) <> ''`
	if noteMetadataEnabled {
		sql += `
		AND NOT EXISTS (
			SELECT 1 FROM eligible_notes AS n
			WHERE n.workspace_id = i.workspace_id
			  AND n.item_id = i.id
		)`
	}
	return sql
}

// FetchText loads the canonical embedding text for one Drive file directly from
// SQLite drive_fts.body_text plus filename/path metadata without reading or
// re-parsing the file from storage.
func (p *driveEmbeddingsProvider) FetchText(ctx context.Context, workspaceID, itemID string) (string, bool, error) {
	if workspaceID == "" || itemID == "" {
		return "", false, nil
	}
	if !p.svc.searchEnabled {
		return "", false, nil
	}

	var (
		name     string
		relPath  string
		bodyText string
		found    bool
	)
	err := p.svc.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		err := tx.QueryRowContext(ctx, `
			SELECT i.name, i.rel_path, COALESCE(f.body_text, '')
			FROM drive_items AS i
			JOIN drive_fts_entries AS e
			  ON e.workspace_id = i.workspace_id AND e.item_id = i.id
			JOIN drive_fts AS f
			  ON f.rowid = e.fts_rowid
			WHERE i.workspace_id = ?
			  AND i.id = ?
			  AND `+driveEmbeddingsEligibleSQL(p.svc.noteMetadataEnabled), workspaceID, itemID).Scan(&name, &relPath, &bodyText)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("drive embeddings: fetch drive text: %w", err)
		}
		found = true
		return nil
	})
	if err != nil || !found {
		return "", false, err
	}

	text, ok := buildDriveEmbeddingText(name, relPath, bodyText)
	if !ok {
		return "", false, nil
	}
	return text, true, nil
}

// buildDriveEmbeddingText formats filename/path metadata and extracted
// drive_fts.body_text into canonical document text, enforcing the 256 KiB
// extracted-body cap and rejecting empty/whitespace-only bodies.
func buildDriveEmbeddingText(name, relPath, bodyText string) (string, bool) {
	body := strings.TrimSpace(embeddings.SanitizeUTF8(bodyText))
	if body == "" {
		return "", false
	}
	if len(body) > maxSearchBody {
		body = strings.TrimSpace(truncateDriveUTF8Bytes(body, maxSearchBody))
		if body == "" {
			return "", false
		}
	}

	cleanName := strings.TrimSpace(embeddings.SanitizeUTF8(name))
	cleanPath := strings.TrimSpace(embeddings.SanitizeUTF8(relPath))
	header := cleanPath
	if header == "" {
		header = cleanName
	} else if cleanName != "" && header != cleanName && !strings.HasSuffix(header, "/"+cleanName) {
		header = cleanName + "\n" + header
	}
	if header != "" {
		return header + "\n\n" + body, true
	}
	return body, true
}

func truncateDriveUTF8Bytes(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

// hasExtractedDriveBody reports whether body contains real extracted text
// (excluding NULL, legacy empty string, pendingDriveBody, emptyDriveBody, and
// whitespace-only strings).
func hasExtractedDriveBody(body sql.NullString) bool {
	if !body.Valid {
		return false
	}
	if body.String == "" || body.String == pendingDriveBody || body.String == emptyDriveBody {
		return false
	}
	return strings.TrimSpace(embeddings.SanitizeUTF8(body.String)) != ""
}

// ListBackfillBatch returns up to limit active extracted Drive files strictly
// after the (workspace_id, item_id) keyset cursor, ordered deterministically
// by (workspace_id ASC, id ASC).
func (p *driveEmbeddingsProvider) ListBackfillBatch(ctx context.Context, _ int64, after embeddings.BackfillCursor, limit int) ([]embeddings.BackfillItem, error) {
	if !p.svc.searchEnabled || limit <= 0 {
		return nil, nil
	}

	eligibleSQL := driveEmbeddingsEligibleSQL(p.svc.noteMetadataEnabled)
	var (
		rows *sql.Rows
		err  error
	)
	if after.WorkspaceID == "" && after.ItemID == "" {
		rows, err = p.svc.store.Reader().QueryContext(ctx, `
			SELECT i.workspace_id, i.id
			FROM drive_items AS i
			JOIN drive_fts_entries AS e
			  ON e.workspace_id = i.workspace_id AND e.item_id = i.id
			JOIN drive_fts AS f
			  ON f.rowid = e.fts_rowid
			WHERE `+eligibleSQL+`
			ORDER BY i.workspace_id ASC, i.id ASC
			LIMIT ?
		`, limit)
	} else {
		rows, err = p.svc.store.Reader().QueryContext(ctx, `
			SELECT i.workspace_id, i.id
			FROM drive_items AS i
			JOIN drive_fts_entries AS e
			  ON e.workspace_id = i.workspace_id AND e.item_id = i.id
			JOIN drive_fts AS f
			  ON f.rowid = e.fts_rowid
			WHERE `+eligibleSQL+`
			  AND (i.workspace_id > ? OR (i.workspace_id = ? AND i.id > ?))
			ORDER BY i.workspace_id ASC, i.id ASC
			LIMIT ?
		`, after.WorkspaceID, after.WorkspaceID, after.ItemID, limit)
	}
	if err != nil {
		return nil, fmt.Errorf("drive embeddings: list drive backfill batch: %w", err)
	}
	defer rows.Close()

	out := make([]embeddings.BackfillItem, 0, limit)
	for rows.Next() {
		var item embeddings.BackfillItem
		if err := rows.Scan(&item.WorkspaceID, &item.ItemID); err != nil {
			return nil, fmt.Errorf("drive embeddings: scan drive backfill item: %w", err)
		}
		out = append(out, item)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("drive embeddings: iterate drive backfill items: %w", err)
	}
	return out, nil
}

// HasUnembeddedItems reports whether at least one eligible extracted Drive
// file lacks an embedding_item_refs row for indexID (or whether any eligible
// extracted Drive file exists when indexID <= 0).
func (p *driveEmbeddingsProvider) HasUnembeddedItems(ctx context.Context, indexID int64) (bool, error) {
	if !p.svc.searchEnabled || !p.svc.embeddingsTableEnabled {
		return false, nil
	}

	eligibleSQL := driveEmbeddingsEligibleSQL(p.svc.noteMetadataEnabled)
	var (
		rows *sql.Rows
		err  error
	)
	if indexID <= 0 {
		rows, err = p.svc.store.Reader().QueryContext(ctx, `
			SELECT i.name, i.rel_path, COALESCE(f.body_text, '')
			FROM drive_items AS i
			JOIN drive_fts_entries AS e
			  ON e.workspace_id = i.workspace_id AND e.item_id = i.id
			JOIN drive_fts AS f
			  ON f.rowid = e.fts_rowid
			WHERE `+eligibleSQL+`
			ORDER BY i.workspace_id ASC, i.id ASC
		`)
	} else {
		rows, err = p.svc.store.Reader().QueryContext(ctx, `
			SELECT i.name, i.rel_path, COALESCE(f.body_text, '')
			FROM drive_items AS i
			JOIN drive_fts_entries AS e
			  ON e.workspace_id = i.workspace_id AND e.item_id = i.id
			JOIN drive_fts AS f
			  ON f.rowid = e.fts_rowid
			WHERE `+eligibleSQL+`
			  AND NOT EXISTS (
				SELECT 1
				FROM embedding_item_refs AS r
				WHERE r.index_id = ?
				  AND r.workspace_id = i.workspace_id
				  AND r.item_kind = ?
				  AND r.item_id = i.id
			  )
			ORDER BY i.workspace_id ASC, i.id ASC
		`, indexID, string(embeddings.ItemKindDrive))
	}
	if err != nil {
		return false, fmt.Errorf("drive embeddings: check unembedded drive files: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		var name, relPath, bodyText string
		if err := rows.Scan(&name, &relPath, &bodyText); err != nil {
			return false, fmt.Errorf("drive embeddings: scan unembedded drive candidate: %w", err)
		}
		if _, ok := buildDriveEmbeddingText(name, relPath, bodyText); ok {
			return true, nil
		}
	}
	if err := rows.Err(); err != nil {
		return false, fmt.Errorf("drive embeddings: iterate unembedded drive candidates: %w", err)
	}
	return false, nil
}

// CountEligibleItems returns the exact privacy-safe count of active extracted
// Drive files across all Workspaces that match ListBackfillBatch eligibility.
func (p *driveEmbeddingsProvider) CountEligibleItems(ctx context.Context) (int64, error) {
	if !p.svc.searchEnabled {
		return 0, nil
	}
	eligibleSQL := driveEmbeddingsEligibleSQL(p.svc.noteMetadataEnabled)
	var count int64
	err := p.svc.store.Reader().QueryRowContext(ctx, `
		SELECT COUNT(*)
		FROM drive_items AS i
		JOIN drive_fts_entries AS e
		  ON e.workspace_id = i.workspace_id AND e.item_id = i.id
		JOIN drive_fts AS f
		  ON f.rowid = e.fts_rowid
		WHERE `+eligibleSQL,
	).Scan(&count)
	if err != nil {
		return 0, fmt.Errorf("drive embeddings: count eligible drive files: %w", err)
	}
	return count, nil
}

// markDriveEmbeddingDirtyTx records a dirty Drive item inside the caller's
// SQLite write transaction only when embeddings are enabled. Disabled installs
// write zero dirty rows.
func (s *Service) markDriveEmbeddingDirtyTx(ctx context.Context, dbtx sqlcgen.DBTX, workspaceID, itemID string) (bool, error) {
	if !s.embeddingsTableEnabled || workspaceID == "" || itemID == "" {
		return false, nil
	}
	if svc := s.embeddings.Load(); svc != nil && !svc.Enabled() {
		return false, nil
	}
	_, marked, err := embeddings.MarkDirtyIfEnabledTx(ctx, dbtx, workspaceID, embeddings.ItemKindDrive, itemID, s.clock.Now())
	return marked, err
}

// purgeDriveEmbeddingsTx explicitly removes Drive embedding references,
// pending dirty rows, and newly unreferenced chunks/vectors inside the
// caller's write transaction regardless of whether embeddings are currently
// enabled.
func (s *Service) purgeDriveEmbeddingsTx(ctx context.Context, dbtx sqlcgen.DBTX, workspaceID string, itemIDs []string) error {
	if !s.embeddingsTableEnabled || workspaceID == "" || len(itemIDs) == 0 {
		return nil
	}
	return embeddings.PurgeItemsTx(ctx, dbtx, workspaceID, embeddings.ItemKindDrive, itemIDs)
}

func (s *Service) hasDriveEmbeddingRefTx(ctx context.Context, dbtx sqlcgen.DBTX, workspaceID, itemID string) (bool, error) {
	if !s.embeddingsTableEnabled || workspaceID == "" || itemID == "" {
		return false, nil
	}
	var found int
	err := dbtx.QueryRowContext(ctx, `
		SELECT 1
		FROM embedding_item_refs AS r
		JOIN embedding_indexes AS idx
		  ON idx.id = r.index_id
		WHERE r.workspace_id = ?
		  AND r.item_kind = ?
		  AND r.item_id = ?
		  AND idx.status IN ('active', 'building')
		LIMIT 1
	`, workspaceID, string(embeddings.ItemKindDrive), itemID).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("drive embeddings: check existing drive item ref: %w", err)
	}
	return true, nil
}
