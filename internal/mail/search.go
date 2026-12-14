package mail

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

var (
	// ErrInvalidSearch reports a search request the server cannot run.
	ErrInvalidSearch = errors.New("mail: invalid search")
	// ErrInvalidSearchCursor reports a cursor from another search or a corrupted one.
	ErrInvalidSearchCursor = errors.New("mail: invalid search cursor")
)

const (
	defaultSearchLimit = 25
	maxSearchLimit     = 100
)

// SearchParams is one page of a mail search.
type SearchParams struct {
	Query              string
	Timezone           string
	Cursor             string
	Limit              int
	QueryVector        []float32
	QueryVectorIndexID int64
	QueryVectorModel   string
	SkipSemantic       bool
}

// MailSearchHit is one message that matched a mail search.
type MailSearchHit struct {
	MailMessageSummary
	FolderName       string               `json:"folder_name" doc:"Display name of the folder that holds the message."`
	FolderRole       string               `json:"folder_role" doc:"Role of that folder, such as inbox, trash or spam, or empty."`
	SubjectHighlight fts.HighlightedText  `json:"subject_highlight"`
	Excerpt          *fts.HighlightedText `json:"excerpt,omitempty" doc:"Matching text from the body, sender, recipients or attachment names."`
}

// MailSearchResults is a page of mail search hits.
type MailSearchResults struct {
	pagination.Page[MailSearchHit]
	TotalCount int `json:"total_count" doc:"Total matching messages in the authenticated Workspace."`
}

// Search finds messages in one Workspace. Words match the subject, sender,
// recipients, attachment names and body text; operators filter by sender,
// recipient, flags, account, folder and date. Trash and Spam are left out
// unless the query names a folder or says in:anywhere.
//
// Results rank by field-weighted BM25 with a gentle boost for recent mail.
// A query with operators but no words lists the newest matches first.
func (s *Service) Search(ctx context.Context, workspaceID string, params SearchParams) (MailSearchResults, error) {
	return s.searchWithHybridFTSCap(ctx, workspaceID, params, hybridFTSCandidateLimit)
}

func (s *Service) searchWithHybridFTSCap(ctx context.Context, workspaceID string, params SearchParams, ftsCap int) (MailSearchResults, error) {
	result := MailSearchResults{Page: pagination.Page[MailSearchHit]{Items: []MailSearchHit{}}}
	raw := strings.TrimSpace(params.Query)
	tz := params.Timezone
	if tz == "" {
		tz = "UTC"
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return result, fmt.Errorf("%w: unknown timezone", ErrInvalidSearch)
	}
	limit := params.Limit
	if limit == 0 {
		limit = defaultSearchLimit
	}
	if limit < 1 || limit > maxSearchLimit {
		return result, fmt.Errorf("%w: limit out of range", ErrInvalidSearch)
	}
	scope := fmt.Sprintf("%x:", sha256.Sum256([]byte(workspaceID+"\x00"+tz+"\x00"+raw)))
	ref := s.clock.Now().UTC()
	query := parseMailSearch(raw, loc)
	freeText := embeddings.ExtractPositiveFreeText(raw)
	hybridEligible := !query.empty() &&
		query.hasPositiveFreeText() &&
		embeddings.HasMinSemanticQueryChars(freeText) &&
		len(fts.Tokenize(freeText)) > 0

	var after *searchCursor
	if params.Cursor != "" {
		if embeddings.IsHybridCursor(params.Cursor) {
			if !hybridEligible {
				return result, ErrInvalidSearchCursor
			}
			return s.searchHybridWithCursor(ctx, workspaceID, raw, tz, query, freeText, params, limit, ftsCap)
		}
		c, err := decodeSearchCursor(params.Cursor, scope)
		if err != nil {
			return result, err
		}
		ref, after = c.ref, &c
	}
	if query.empty() {
		return result, nil
	}

	if after == nil && hybridEligible && !params.SkipSemantic {
		if hybridRes, used, err := s.tryHybridSearch(ctx, workspaceID, raw, tz, query, freeText, params, ref, limit, ftsCap); err != nil {
			return result, err
		} else if used {
			return hybridRes, nil
		}
	}

	built := buildMailSearchSQL(workspaceID, query, ref, after, limit)

	type rankedHit struct {
		hit  MailSearchHit
		rank float64
	}
	err = s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		if err := tx.QueryRowContext(ctx, built.countSQL, built.countArgs...).Scan(&result.TotalCount); err != nil {
			return fmt.Errorf("count mail search: %w", err)
		}
		rows, err := tx.QueryContext(ctx, built.pageSQL, built.pageArgs...)
		if err != nil {
			return fmt.Errorf("mail search: %w", err)
		}
		var ranked []rankedHit
		var subjects []string
		for rows.Next() {
			var row rankedHit
			var subjectMarked string
			var excerpts [4]string
			if err := rows.Scan(&row.hit.ID, &row.hit.FolderName, &row.hit.FolderRole, &row.rank, &subjectMarked,
				&excerpts[0], &excerpts[1], &excerpts[2], &excerpts[3]); err != nil {
				rows.Close()
				return err
			}
			for _, marked := range excerpts {
				if row.hit.Excerpt = fts.Snippet(marked); row.hit.Excerpt != nil {
					break
				}
			}
			ranked = append(ranked, row)
			subjects = append(subjects, subjectMarked)
		}
		if err := rows.Close(); err != nil {
			return err
		}
		if err := rows.Err(); err != nil {
			return err
		}
		for i := range ranked {
			if id.IsValid(id.PrefixMailDraft, ranked[i].hit.ID) {
				summary, err := loadSearchDraftSummaryRow(ctx, tx, workspaceID, ranked[i].hit.ID)
				if err != nil {
					return fmt.Errorf("load mail draft search hit: %w", err)
				}
				ranked[i].hit.MailMessageSummary = summary
				ranked[i].hit.SubjectHighlight = fts.Highlights(subjects[i], summary.Subject)
				continue
			}
			msg, err := loadSearchSummaryRow(ctx, tx, workspaceID, ranked[i].hit.ID)
			if err != nil {
				return fmt.Errorf("load mail search hit: %w", err)
			}
			ranked[i].hit.MailMessageSummary = messageSummaryFromRow(msg)
			ranked[i].hit.SubjectHighlight = fts.Highlights(subjects[i], msg.Subject)
		}
		page, err := pagination.BuildPage(ranked, limit, func(row rankedHit) pagination.Cursor {
			return encodeSearchCursor(scope, ref, row.rank, row.hit.ID)
		})
		if err != nil {
			return err
		}
		result.HasMore, result.NextCursor = page.HasMore, page.NextCursor
		for _, row := range page.Items {
			result.Items = append(result.Items, row.hit)
		}
		return nil
	})
	return result, err
}

type mailSearchSQL struct {
	msgFrom        string
	msgWhereArgs   []any
	draftFrom      string
	draftWhereArgs []any
	countSQL       string
	countArgs      []any
	pageSQL        string
	pageArgs       []any
}

// mailDraftShadowExclusionSQL excludes synced IMAP messages in a Drafts folder
// that are shadowed by an active local draft, pending outbox send, or pending
// remote draft delete. Shared by FTS5 search and hybrid semantic candidate
// filtering so both enforce identical draft-shadowing rules.
const mailDraftShadowExclusionSQL = `NOT (
      f.role = 'drafts' AND (
          EXISTS (
              SELECT 1 FROM mail_drafts md
              WHERE md.workspace_id = m.workspace_id
                AND (
                    (md.remote_account_id = m.mail_account_id AND md.remote_folder_name = f.imap_name AND md.remote_uid > 0 AND md.remote_uidvalidity = m.uidvalidity AND md.remote_uid = m.uid)
                    OR (m.message_id_header <> '' AND md.remote_account_id = m.mail_account_id AND md.remote_message_id = m.message_id_header AND (md.remote_uid = 0 OR md.remote_uidvalidity <> m.uidvalidity))
                    OR (m.message_id_header <> '' AND md.mail_account_id = m.mail_account_id AND md.pending_sync_message_id = m.message_id_header)
                )
          )
          OR EXISTS (
              SELECT 1 FROM mail_outbox mo
              WHERE mo.workspace_id = m.workspace_id
                AND mo.status NOT IN ('sent', 'pending_approval')
                AND (
                    (mo.remote_draft_account_id = m.mail_account_id AND mo.remote_draft_folder = f.imap_name AND mo.remote_draft_uid > 0 AND mo.remote_draft_uidvalidity = m.uidvalidity AND mo.remote_draft_uid = m.uid)
                    OR (m.message_id_header <> '' AND mo.remote_draft_account_id = m.mail_account_id AND mo.remote_draft_message_id = m.message_id_header AND (mo.remote_draft_uid = 0 OR mo.remote_draft_uidvalidity <> m.uidvalidity))
                    OR (m.message_id_header <> '' AND mo.mail_account_id = m.mail_account_id AND mo.remote_draft_pending_message_id = m.message_id_header)
                )
          )
          OR EXISTS (
              SELECT 1 FROM mail_draft_remote_deletes rd
              WHERE rd.workspace_id = m.workspace_id
                AND rd.mail_account_id = m.mail_account_id
                AND rd.folder_name = f.imap_name
                AND (
                    (rd.uid > 0 AND rd.uidvalidity = m.uidvalidity AND rd.uid = m.uid)
                    OR (m.message_id_header <> '' AND rd.message_id_header = m.message_id_header)
                )
          )
      )
  )`

func buildMailSearchSQL(workspaceID string, query mailSearchQuery, ref time.Time, after *searchCursor, limit int) mailSearchSQL {
	var (
		msgFrom, draftFrom           string
		msgWhereArgs, draftWhereArgs []any
	)
	if query.hasText() {
		msgFrom = `
FROM mail_fts
CROSS JOIN mail_fts_entries e ON e.fts_rowid = mail_fts.rowid
CROSS JOIN mail_messages m ON m.id = e.message_id AND m.id = mail_fts.message_id
CROSS JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
CROSS JOIN mail_accounts a ON a.id = m.mail_account_id AND a.workspace_id = m.workspace_id`
		draftFrom = `
FROM mail_fts
CROSS JOIN mail_draft_fts_entries de ON de.fts_rowid = -mail_fts.rowid
CROSS JOIN mail_drafts d ON d.id = de.draft_id AND d.id = mail_fts.message_id
CROSS JOIN mail_accounts a ON a.id = d.mail_account_id AND a.workspace_id = d.workspace_id`
	} else {
		msgFrom = `
FROM mail_messages m
JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
JOIN mail_accounts a ON a.id = m.mail_account_id AND a.workspace_id = m.workspace_id`
		draftFrom = `
FROM mail_drafts d
JOIN mail_accounts a ON a.id = d.mail_account_id AND a.workspace_id = d.workspace_id`
	}
	msgFrom += "\nWHERE m.workspace_id = ?\n  AND " + mailDraftShadowExclusionSQL
	draftFrom += `
LEFT JOIN mail_folders df ON df.id = (
    SELECT f2.id FROM mail_folders f2
    WHERE f2.workspace_id = d.workspace_id AND f2.mail_account_id = d.mail_account_id AND f2.role = 'drafts'
    LIMIT 1
)
WHERE d.workspace_id = ?`

	msgWhereArgs = append(msgWhereArgs, workspaceID)
	draftWhereArgs = append(draftWhereArgs, workspaceID)
	if query.hasText() {
		matchExpr := fts.MatchColumns(fts.WorkspaceToken(workspaceID), query.positive, query.excluded)
		msgFrom += " AND mail_fts MATCH ?"
		msgWhereArgs = append(msgWhereArgs, matchExpr)
		draftFrom += " AND mail_fts MATCH ?"
		draftWhereArgs = append(draftWhereArgs, matchExpr)
	}
	for _, p := range query.conditions(fts.WorkspaceToken(workspaceID)) {
		msgFrom += " AND " + p.sql
		msgWhereArgs = append(msgWhereArgs, p.args...)
		draftFrom += " AND " + p.forDraft()
		draftWhereArgs = append(draftWhereArgs, p.args...)
	}

	// Rank: lower sorts first. BM25 is negative, so the recency factor,
	// between 1 and 1.25, lifts newer matches a little without burying an
	// older message that matches much better.
	buildSelect := func(idExpr, folderNameExpr, folderRoleExpr, dateExpr string) (string, []any) {
		age := "(julianday(?) - julianday(" + dateExpr + "))"
		sel := idExpr + ", " + folderNameExpr + ", " + folderRoleExpr + ", "
		var sArgs []any
		if len(query.positive) > 0 {
			sel += "bm25(mail_fts, 0, 0, 10, 5, 3, 4, 1) * (1 + 0.25 / (1 + max(0, " + age + ") / 30.0)) AS score"
		} else {
			sel += age + " AS score"
		}
		sArgs = append(sArgs, db.FormatTime(ref))
		if query.hasText() {
			sel += `,
    highlight(mail_fts, 2, ?, ?),
    snippet(mail_fts, 6, ?, ?, '…', 16),
    snippet(mail_fts, 3, ?, ?, '…', 16),
    snippet(mail_fts, 4, ?, ?, '…', 16),
    snippet(mail_fts, 5, ?, ?, '…', 16)`
			for range 5 {
				sArgs = append(sArgs, fts.HighlightStart, fts.HighlightEnd)
			}
		} else {
			sel += ", '', '', '', '', ''"
		}
		return sel, sArgs
	}
	msgSelect, msgSelectArgs := buildSelect("m.id", "f.display_name", "f.role", "m.received_at")
	draftSelect, draftSelectArgs := buildSelect("d.id", "coalesce(df.display_name, 'Drafts')", "'drafts'", "d.updated_at")

	pageSQL := "WITH matched (id, folder_name, folder_role, score, subject_marked, body, sender, recipients, attachments) AS (\nSELECT " +
		msgSelect + msgFrom + "\nUNION ALL\nSELECT " + draftSelect + draftFrom +
		"\n)\nSELECT id, folder_name, folder_role, score, subject_marked, body, sender, recipients, attachments FROM matched"
	pageArgs := make([]any, 0, len(msgSelectArgs)+len(msgWhereArgs)+len(draftSelectArgs)+len(draftWhereArgs)+3)
	pageArgs = append(pageArgs, msgSelectArgs...)
	pageArgs = append(pageArgs, msgWhereArgs...)
	pageArgs = append(pageArgs, draftSelectArgs...)
	pageArgs = append(pageArgs, draftWhereArgs...)
	if after != nil {
		pageSQL += " WHERE (score, id) > (?, ?)"
		pageArgs = append(pageArgs, after.rank, after.id)
	}
	pageSQL += " ORDER BY score, id LIMIT ?"
	pageArgs = append(pageArgs, limit+1)

	countSQL := "SELECT (SELECT count(*)" + msgFrom + ") + (SELECT count(*)" + draftFrom + ")"
	countArgs := append(append([]any{}, msgWhereArgs...), draftWhereArgs...)

	return mailSearchSQL{
		msgFrom:        msgFrom,
		msgWhereArgs:   msgWhereArgs,
		draftFrom:      draftFrom,
		draftWhereArgs: draftWhereArgs,
		countSQL:       countSQL,
		countArgs:      countArgs,
		pageSQL:        pageSQL,
		pageArgs:       pageArgs,
	}
}

func loadSearchDraftSummaryRow(ctx context.Context, tx *sql.Tx, workspaceID, draftID string) (MailMessageSummary, error) {
	var (
		d           sqlcgen.MailDraft
		folderID    string
		displayName string
		accountMail string
		htmlBytes   int64
	)
	err := tx.QueryRowContext(ctx, `
SELECT d.id, d.mail_account_id, coalesce(df.id, ''), d.remote_uid, d.subject,
       coalesce(u.display_name, ''), a.email, d.to_json, d.snippet, d.updated_at,
       length(d.body_html), d.version
FROM mail_drafts d
JOIN mail_accounts a ON a.id = d.mail_account_id AND a.workspace_id = d.workspace_id
JOIN workspaces w ON w.id = d.workspace_id
LEFT JOIN users u ON u.id = w.user_id
LEFT JOIN mail_folders df ON df.id = (
    SELECT f2.id FROM mail_folders f2
    WHERE f2.workspace_id = d.workspace_id AND f2.mail_account_id = d.mail_account_id AND f2.role = 'drafts'
    LIMIT 1
)
WHERE d.workspace_id = ? AND d.id = ?`, workspaceID, draftID).Scan(
		&d.ID, &d.MailAccountID, &folderID, &d.RemoteUid, &d.Subject,
		&displayName, &accountMail, &d.ToJson, &d.Snippet, &d.UpdatedAt,
		&htmlBytes, &d.Version)
	if err != nil {
		return MailMessageSummary{}, err
	}
	return MailMessageSummary{
		ID:         d.ID,
		AccountID:  d.MailAccountID,
		FolderID:   folderID,
		UID:        d.RemoteUid,
		Subject:    d.Subject,
		From:       &MailAddress{Name: displayName, Address: accountMail},
		To:         decodeAddressList(d.ToJson),
		Snippet:    d.Snippet,
		ReceivedAt: d.UpdatedAt,
		IsRead:     true,
		IsDraft:    true,
		HasHTML:    htmlBytes > 0,
		SizeBytes:  htmlBytes,
		ETag:       mailDraftETag(d.ID, d.Version),
	}, nil
}

// loadSearchSummaryRow reads only the columns a result summary shows. The
// stored body and MIME structure stay in the database, so a page of large
// messages costs no more than a page of small ones.
func loadSearchSummaryRow(ctx context.Context, tx *sql.Tx, workspaceID, messageID string) (sqlcgen.MailMessage, error) {
	var m sqlcgen.MailMessage
	err := tx.QueryRowContext(ctx, `
SELECT id, mail_account_id, folder_id, thread_id, uid, subject, from_name, from_address, to_json, snippet,
    sent_at, received_at, is_read, is_flagged, pinned_at, is_answered, is_draft, has_attachments, has_html,
    size_bytes, version
FROM mail_messages WHERE workspace_id = ? AND id = ?`, workspaceID, messageID).Scan(
		&m.ID, &m.MailAccountID, &m.FolderID, &m.ThreadID, &m.Uid, &m.Subject, &m.FromName, &m.FromAddress, &m.ToJson, &m.Snippet,
		&m.SentAt, &m.ReceivedAt, &m.IsRead, &m.IsFlagged, &m.PinnedAt, &m.IsAnswered, &m.IsDraft, &m.HasAttachments, &m.HasHtml,
		&m.SizeBytes, &m.Version)
	return m, err
}

// searchCursor is where the next page starts. It keeps the time the first
// page ranked against, so recency does not shift between pages.
type searchCursor struct {
	ref  time.Time
	rank float64
	id   string
}

func encodeSearchCursor(scope string, ref time.Time, rank float64, messageID string) pagination.Cursor {
	return pagination.Cursor{
		Timestamp: scope + db.FormatTime(ref) + "|" + strconv.FormatFloat(rank, 'g', -1, 64),
		ID:        messageID,
	}
}

func decodeSearchCursor(raw, scope string) (searchCursor, error) {
	c, err := pagination.DecodeCursor(raw)
	if err != nil || (!id.IsValid(id.PrefixMessage, c.ID) && !id.IsValid(id.PrefixMailDraft, c.ID)) {
		return searchCursor{}, ErrInvalidSearchCursor
	}
	rest, ok := strings.CutPrefix(c.Timestamp, scope)
	if !ok {
		return searchCursor{}, ErrInvalidSearchCursor
	}
	refText, rankText, ok := strings.Cut(rest, "|")
	if !ok {
		return searchCursor{}, ErrInvalidSearchCursor
	}
	ref, err := time.Parse(db.TimestampFormat, refText)
	if err != nil {
		return searchCursor{}, ErrInvalidSearchCursor
	}
	rank, err := strconv.ParseFloat(rankText, 64)
	if err != nil || math.IsNaN(rank) || math.IsInf(rank, 0) {
		return searchCursor{}, ErrInvalidSearchCursor
	}
	return searchCursor{ref: ref, rank: rank, id: c.ID}, nil
}
