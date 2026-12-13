package mail

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/logging"
)

const (
	// maxMailEmbeddingBodyBytes matches mail_fts's 256 KiB plain-text body cap
	// so unusually large plain-text dumps do not explode embedding chunk counts.
	maxMailEmbeddingBodyBytes = embeddings.MaxMailEmbeddingBodyBytes

	// wakeEmbeddingsTimeout bounds the best-effort post-commit WakeDirtyWorker
	// call so a cancelled request context does not drop a wake signal.
	wakeEmbeddingsTimeout = 5 * time.Second
)

// mailEmbeddingsEligibleTextSQL mirrors formatMailEmbeddingText and the gated
// SQL triggers in 00110_mail_embedding_triggers.sql so backfill listing,
// startup unembedded checks, and trigger firing agree on eligibility.
const mailEmbeddingsEligibleTextSQL = `(
	m.body_fetched = 1
	AND (
		trim(m.subject, ' ' || char(9) || char(10) || char(13)) <> ''
		OR (m.text_body <> '' AND trim(m.text_body, ' ' || char(9) || char(10) || char(13)) <> '')
		OR trim(m.snippet, ' ' || char(9) || char(10) || char(13)) <> ''
	)
)`

// SetEmbeddings attaches the optional runtime embeddings service so body-store
// paths wake the dirty-item worker immediately after committing changes.
func (s *Service) SetEmbeddings(emb *embeddings.Service) {
	s.mu.Lock()
	s.embeddings = emb
	s.mu.Unlock()
}

// EmbeddingsProvider returns the embeddings.Provider that extracts canonical
// text and lists eligible cached Email messages for resumable backfill.
func (s *Service) EmbeddingsProvider() embeddings.Provider {
	return NewEmbeddingsProvider(s.store)
}

// NewEmbeddingsProvider builds an embeddings.Provider backed by store for
// cached Email messages (ItemKindMail).
func NewEmbeddingsProvider(store *db.Store) embeddings.Provider {
	return &mailEmbeddingsProvider{store: store}
}

// wakeEmbeddingsDirtyWorker best-effort wakes the embeddings dirty-item drain
// job after a mail body or message commit when embeddings are wired and enabled.
// Trigger-only paths still record durable dirty rows in SQLite even when emb is nil.
func (s *Service) wakeEmbeddingsDirtyWorker(ctx context.Context) {
	s.mu.Lock()
	emb := s.embeddings
	s.mu.Unlock()
	if emb == nil || !emb.Enabled() {
		return
	}
	wakeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), wakeEmbeddingsTimeout)
	defer cancel()
	if err := emb.WakeDirtyWorker(wakeCtx); err != nil {
		s.logger.WarnContext(wakeCtx, "mail: wake embeddings dirty worker failed",
			"error_summary", logging.SummarizeError(err.Error(), "wake embeddings dirty worker failed"),
		)
	}
}

type mailEmbeddingsProvider struct {
	store *db.Store
}

func (p *mailEmbeddingsProvider) Kind() embeddings.ItemKind {
	return embeddings.ItemKindMail
}

// FetchText returns the canonical embedding text for one cached Mail message:
// subject plus stored text_body (falling back to snippet when text_body is
// empty). Headers-only messages (body_fetched = 0), draft messages, and
// messages in Drafts folders return eligible=false.
func (p *mailEmbeddingsProvider) FetchText(ctx context.Context, workspaceID, itemID string) (string, bool, error) {
	if p == nil || p.store == nil || workspaceID == "" || itemID == "" {
		return "", false, nil
	}
	var (
		subject     string
		textBody    string
		snippet     string
		bodyFetched int64
		isDraft     int64
		folderRole  string
	)
	err := p.store.Reader().QueryRowContext(ctx, `
		SELECT m.subject, m.text_body, m.snippet, m.body_fetched, m.is_draft, f.role
		FROM mail_messages m
		JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
		WHERE m.workspace_id = ? AND m.id = ?
	`, workspaceID, itemID).Scan(&subject, &textBody, &snippet, &bodyFetched, &isDraft, &folderRole)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("mail: fetch embedding text: %w", err)
	}
	if bodyFetched == 0 || isDraft != 0 || folderRole == RoleDrafts {
		return "", false, nil
	}
	text, ok := formatMailEmbeddingText(subject, textBody, snippet)
	if !ok {
		return "", false, nil
	}
	return text, true, nil
}

// ListBackfillBatch returns up to limit eligible non-draft mail messages
// strictly after the (workspace_id, item_id) keyset cursor, ordered
// deterministically by (workspace_id ASC, id ASC).
func (p *mailEmbeddingsProvider) ListBackfillBatch(ctx context.Context, _ int64, after embeddings.BackfillCursor, limit int) ([]embeddings.BackfillItem, error) {
	if p == nil || p.store == nil {
		return nil, nil
	}
	if limit <= 0 {
		limit = embeddings.DefaultBatchSize
	}

	rows, err := p.store.Reader().QueryContext(ctx, `
		SELECT m.workspace_id, m.id
		FROM mail_messages m
		JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
		WHERE m.is_draft = 0
		  AND f.role <> 'drafts'
		  AND `+mailEmbeddingsEligibleTextSQL+`
		  AND (
		      (? = '' AND ? = '')
		      OR m.workspace_id > ?
		      OR (m.workspace_id = ? AND m.id > ?)
		  )
		ORDER BY m.workspace_id ASC, m.id ASC
		LIMIT ?
	`, after.WorkspaceID, after.ItemID, after.WorkspaceID, after.WorkspaceID, after.ItemID, limit)
	if err != nil {
		return nil, fmt.Errorf("mail: list embedding backfill batch: %w", err)
	}
	defer rows.Close()

	items := make([]embeddings.BackfillItem, 0, limit)
	for rows.Next() {
		var item embeddings.BackfillItem
		if err := rows.Scan(&item.WorkspaceID, &item.ItemID); err != nil {
			return nil, fmt.Errorf("mail: scan embedding backfill item: %w", err)
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("mail: iterate embedding backfill items: %w", err)
	}
	return items, nil
}

// HasUnembeddedItems reports whether at least one eligible non-draft mail
// message lacks an embedding_item_refs entry for indexID (or whether any
// eligible message exists when indexID <= 0). Candidate rows are verified with
// formatMailEmbeddingText so messages containing only non-ASCII whitespace or
// invalid UTF-8 bytes do not repeatedly re-trigger startup backfill.
func (p *mailEmbeddingsProvider) HasUnembeddedItems(ctx context.Context, indexID int64) (bool, error) {
	if p == nil || p.store == nil {
		return false, nil
	}
	var (
		rows *sql.Rows
		err  error
	)
	if indexID <= 0 {
		rows, err = p.store.Reader().QueryContext(ctx, `
			SELECT m.subject, m.text_body, m.snippet
			FROM mail_messages m
			JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
			WHERE m.is_draft = 0
			  AND f.role <> 'drafts'
			  AND `+mailEmbeddingsEligibleTextSQL+`
			ORDER BY m.workspace_id ASC, m.id ASC
		`)
	} else {
		rows, err = p.store.Reader().QueryContext(ctx, `
			SELECT m.subject, m.text_body, m.snippet
			FROM mail_messages m
			JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
			WHERE m.is_draft = 0
			  AND f.role <> 'drafts'
			  AND `+mailEmbeddingsEligibleTextSQL+`
			  AND NOT EXISTS (
			      SELECT 1 FROM embedding_item_refs r
			      WHERE r.index_id = ?
			        AND r.workspace_id = m.workspace_id
			        AND r.item_kind = 'mail'
			        AND r.item_id = m.id
			  )
			ORDER BY m.workspace_id ASC, m.id ASC
		`, indexID)
	}
	if err != nil {
		return false, fmt.Errorf("mail: check unembedded messages: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		var subject, textBody, snippet string
		if err := rows.Scan(&subject, &textBody, &snippet); err != nil {
			return false, fmt.Errorf("mail: scan unembedded message candidate: %w", err)
		}
		if _, ok := formatMailEmbeddingText(subject, textBody, snippet); ok {
			return true, nil
		}
	}
	if err := rows.Err(); err != nil {
		return false, fmt.Errorf("mail: iterate unembedded message candidates: %w", err)
	}
	return false, nil
}

// CountEligibleItems returns the privacy-safe SQL candidate count of non-draft
// cached mail messages across all Workspaces matching ListBackfillBatch
// (excluding drafts, Drafts folders, headers-only, and ASCII-empty rows; rare
// non-ASCII-whitespace-only rows are filtered during FetchText).
func (p *mailEmbeddingsProvider) CountEligibleItems(ctx context.Context) (int64, error) {
	if p == nil || p.store == nil {
		return 0, nil
	}
	var count int64
	err := p.store.Reader().QueryRowContext(ctx, `
		SELECT COUNT(*)
		FROM mail_messages m
		JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
		WHERE m.is_draft = 0
		  AND f.role <> 'drafts'
		  AND `+mailEmbeddingsEligibleTextSQL,
	).Scan(&count)
	if err != nil {
		return 0, fmt.Errorf("mail: count eligible messages: %w", err)
	}
	return count, nil
}

func formatMailEmbeddingText(subject, textBody, snippet string) (string, bool) {
	return embeddings.FormatMailEmbeddingText(subject, textBody, snippet)
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}
