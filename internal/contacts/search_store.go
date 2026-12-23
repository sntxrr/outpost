package contacts

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"math"
	netmail "net/mail"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

// SearchParams configures FTS5 Contact search in a Workspace.
type SearchParams struct {
	Query         string
	AddressBookID string
	GroupID       string
	HasEmail      bool
	Cursor        string
	Limit         int
}

// SearchHit is one relevance-ranked Contact match with highlight spans.
type SearchHit struct {
	ID                 string
	AddressBookID      string
	AddressBook        string
	AddressBookTrashID string
	Organization       string
	NameHighlight      fts.HighlightedText
	Snippet            *fts.HighlightedText
	Emails             []string
	Trashed            bool
	DeletedAt          string
	PhotoURL           string
}

// SearchResults is a paginated Contact FTS5 search response.
type SearchResults struct {
	pagination.Page[SearchHit]
	TotalCount int
}

// Search executes a Workspace-scoped FTS5 search across Contacts.
func (s *Service) Search(ctx context.Context, workspaceID string, params SearchParams) (SearchResults, error) {
	result := SearchResults{Page: pagination.Page[SearchHit]{Items: []SearchHit{}}}
	params.Query = strings.TrimSpace(params.Query)
	scope := fmt.Sprintf("%x:", sha256.Sum256([]byte(workspaceID+"\x00"+params.AddressBookID+"\x00"+params.GroupID+"\x00"+strconv.FormatBool(params.HasEmail)+"\x00"+params.Query)))
	cursor, err := ReadCursor(params.Cursor, scope, id.PrefixContact)
	if err != nil {
		return result, err
	}
	var rank float64
	if params.Cursor != "" {
		rank, err = strconv.ParseFloat(strings.TrimPrefix(cursor.Timestamp, scope), 64)
		if err != nil || math.IsNaN(rank) || math.IsInf(rank, 0) {
			return result, httpx.NewProblem(400, "invalid_cursor", "Invalid pagination cursor")
		}
	}

	var positive, excluded []fts.Term
	inTrash := false
	for _, lex := range fts.Lex(params.Query) {
		if !lex.Quoted && strings.EqualFold(lex.Text, "in:trash") {
			if !lex.Negated {
				inTrash = true
			}
			continue
		}
		tokens := fts.Tokenize(lex.Text)
		if len(tokens) == 0 {
			continue
		}
		term := fts.Term{Tokens: tokens, Phrase: lex.Quoted}
		if lex.Negated {
			excluded = append(excluded, term)
		} else {
			positive = append(positive, term)
		}
	}
	match := fts.Match(fts.WorkspaceToken(workspaceID), "{display_name aliases emails phones org_title groups categories notes}", positive, excluded)
	err = s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		book := params.AddressBookID
		q := sqlcgen.New(tx)
		if book != "" {
			if err := CheckAddressBookTx(ctx, q, workspaceID, book); err != nil {
				return err
			}
		}
		if params.GroupID != "" {
			group, err := GetContactGroupTx(ctx, q, workspaceID, params.GroupID)
			if err != nil {
				return err
			}
			if book != "" && book != group.AddressBookID {
				return httpx.NewProblem(404, "not_found", "Contact Group not found")
			}
			book = group.AddressBookID
		}
		if !inTrash && len(positive)+len(excluded) == 0 && book == "" {
			return nil
		}
		trashCutoff := ""
		if inTrash {
			trashCutoff = s.trashCutoff()
		}
		fromWhere, baseArgs := buildSearchFromWhere(match, workspaceID, book, params.HasEmail, params.GroupID, inTrash, trashCutoff)
		if err := tx.QueryRowContext(ctx, "SELECT count(*) "+fromWhere, baseArgs...).Scan(&result.TotalCount); err != nil {
			return err
		}

		type rankedHit struct {
			hit  SearchHit
			rank float64
		}
		hasTerms := len(positive) != 0
		query, pageArgs := buildSearchPageQuery(fromWhere, baseArgs, hasTerms, inTrash, params.Cursor != "", rank, cursor.ID, params.Limit+1)
		rows, err := tx.QueryContext(ctx, query, pageArgs...)
		if err != nil {
			return err
		}
		defer rows.Close()
		var hits []rankedHit
		for rows.Next() {
			var row rankedHit
			var name, emailList, marked, aliases, emails, phones, orgTitle, groups, categories, notes, deletedAt string
			if err := rows.Scan(&row.hit.ID, &row.hit.AddressBookID, &row.hit.AddressBook, &row.hit.AddressBookTrashID, &row.hit.Organization, &name, &emailList, &row.rank, &marked, &aliases, &emails, &phones, &orgTitle, &groups, &categories, &notes, &deletedAt); err != nil {
				return err
			}
			row.hit.Trashed = inTrash
			row.hit.DeletedAt = deletedAt
			row.hit.NameHighlight = fts.Highlights(marked, name)
			row.hit.Emails = usableEmails(emailList)
			for _, text := range []string{emails, phones, orgTitle, groups, categories, notes} {
				if row.hit.Snippet = fts.Snippet(text); row.hit.Snippet != nil {
					break
				}
			}
			if row.hit.Snippet == nil && len(row.hit.NameHighlight.Spans) == 0 {
				row.hit.Snippet = fts.Snippet(aliases)
			}
			hits = append(hits, row)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		page, err := pagination.BuildPage(hits, params.Limit, func(row rankedHit) pagination.Cursor {
			return pagination.Cursor{ID: row.hit.ID, Timestamp: scope + strconv.FormatFloat(row.rank, 'g', -1, 64)}
		})
		if err != nil {
			return err
		}
		result.HasMore, result.NextCursor = page.HasMore, page.NextCursor
		for _, row := range page.Items {
			result.Items = append(result.Items, row.hit)
		}
		if inTrash {
			// The photo endpoint serves live Contacts only.
			return nil
		}
		return fillSearchHitPhotos(ctx, tx, workspaceID, result.Items)
	})
	return result, err
}

// fillSearchHitPhotos sets PhotoURL on hits whose card carries a supported
// embedded photo, with one query for the whole page.
func fillSearchHitPhotos(ctx context.Context, tx *sql.Tx, workspaceID string, hits []SearchHit) error {
	if len(hits) == 0 {
		return nil
	}
	ids := make([]string, len(hits))
	for i, hit := range hits {
		ids[i] = hit.ID
	}
	raw, err := json.Marshal(ids)
	if err != nil {
		return err
	}
	rows, err := tx.QueryContext(ctx, `
SELECT id, CASE WHEN card NOT GLOB '*[Pp][Hh][Oo][Tt][Oo]*' THEN 0
     WHEN outpost_contact_has_embedded_photo(card) THEN version ELSE 0 END
FROM contacts
WHERE workspace_id = ? AND id IN (SELECT value FROM json_each(?))`, workspaceID, string(raw))
	if err != nil {
		return err
	}
	defer rows.Close()
	photos := make(map[string]string, len(hits))
	for rows.Next() {
		var contactID string
		var version int64
		if err := rows.Scan(&contactID, &version); err != nil {
			return err
		}
		photos[contactID] = PhotoURL(contactID, version)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for i := range hits {
		hits[i].PhotoURL = photos[hits[i].ID]
	}
	return nil
}

func buildSearchFromWhere(match, workspaceID, bookID string, hasEmail bool, groupID string, inTrash bool, trashCutoff string) (string, []any) {
	if inTrash {
		fromWhere := `
FROM contact_trash_fts
JOIN contact_trash c ON c.id = contact_trash_fts.contact_id
LEFT JOIN address_books b ON b.workspace_id = c.workspace_id AND b.id = c.address_book_id
WHERE contact_trash_fts MATCH ? AND c.workspace_id = ? AND c.deleted_at > ?`
		args := []any{match, workspaceID, trashCutoff}
		if bookID != "" {
			fromWhere += " AND c.address_book_id = ?"
			args = append(args, bookID)
		}
		if hasEmail {
			fromWhere += " AND contact_trash_fts.emails <> ''"
		}
		if groupID != "" {
			fromWhere += " AND EXISTS (SELECT 1 FROM json_each(c.groups_json) WHERE json_extract(value, '$.id') = ?)"
			args = append(args, groupID)
		}
		return fromWhere, args
	}
	fromWhere := `
FROM contacts_fts
CROSS JOIN contacts_fts_entries e ON e.fts_rowid = contacts_fts.rowid
CROSS JOIN contacts c ON c.id = e.contact_id AND c.id = contacts_fts.contact_id
CROSS JOIN address_books b ON b.workspace_id = c.workspace_id AND b.id = c.address_book_id
WHERE contacts_fts MATCH ? AND c.workspace_id = ?`
	args := []any{match, workspaceID}
	if bookID != "" {
		fromWhere += " AND c.address_book_id = ?"
		args = append(args, bookID)
	}
	if hasEmail {
		fromWhere += " AND contacts_fts.emails <> ''"
	}
	if groupID != "" {
		fromWhere += " AND EXISTS (SELECT 1 FROM contact_group_members m WHERE m.group_id = ? AND m.member_uid = c.uid)"
		args = append(args, groupID)
	}
	return fromWhere, args
}

func buildSearchPageQuery(fromWhere string, baseArgs []any, hasTerms, inTrash, hasCursor bool, rank float64, cursorID string, limit int) (string, []any) {
	// Target user fields explicitly. Automatic snippet selection can
	// pick the Workspace token because it is also part of MATCH.
	var query string
	if inTrash {
		// contact_trash_fts columns: 0 ws_token, 1 contact_token, 2 contact_id, 3 display_name,
		// 4 aliases, 5 emails, 6 phones, 7 org_title, 8 groups, 9 categories, 10 notes.
		query = `WITH matched AS (
SELECT c.id, COALESCE(c.address_book_id, '') AS book_id, COALESCE(b.name, c.address_book_name) AS book_name, COALESCE(c.address_book_trash_id, '') AS book_trash_id, c.organization, contact_trash_fts.display_name, contact_trash_fts.emails AS email_list,
    CASE WHEN ?1 THEN bm25(contact_trash_fts, 0, 0, 0, 12, 5, 5, 4, 4, 3, 3, 1) ELSE 0 END AS score,
    highlight(contact_trash_fts, 3, ?2, ?3) AS name_marked,
    CASE WHEN ?1 THEN snippet(contact_trash_fts, 4, ?2, ?3, '…', 20) ELSE '' END AS aliases,
    CASE WHEN ?1 THEN snippet(contact_trash_fts, 5, ?2, ?3, '…', 20) ELSE '' END AS emails,
    CASE WHEN ?1 THEN snippet(contact_trash_fts, 6, ?2, ?3, '…', 20) ELSE '' END AS phones,
    CASE WHEN ?1 THEN snippet(contact_trash_fts, 7, ?2, ?3, '…', 20) ELSE '' END AS org_title,
    CASE WHEN ?1 THEN snippet(contact_trash_fts, 8, ?2, ?3, '…', 20) ELSE '' END AS groups,
    CASE WHEN ?1 THEN snippet(contact_trash_fts, 9, ?2, ?3, '…', 20) ELSE '' END AS categories,
    CASE WHEN ?1 THEN snippet(contact_trash_fts, 10, ?2, ?3, '…', 20) ELSE '' END AS notes,
    c.deleted_at AS deleted_at
` + fromWhere + `
)
SELECT id, book_id, book_name, book_trash_id, organization, display_name, email_list, score, name_marked, aliases, emails, phones, org_title, groups, categories, notes, deleted_at FROM matched`
	} else {
		query = `WITH matched AS (
SELECT c.id, b.id AS book_id, b.name AS book_name, '' AS book_trash_id, c.organization, contacts_fts.display_name, contacts_fts.emails AS email_list,
    CASE WHEN ?1 THEN bm25(contacts_fts, 0, 0, 12, 5, 5, 4, 4, 3, 3, 1) ELSE 0 END AS score,
    highlight(contacts_fts, 2, ?2, ?3) AS name_marked,
    CASE WHEN ?1 THEN snippet(contacts_fts, 3, ?2, ?3, '…', 20) ELSE '' END AS aliases,
    CASE WHEN ?1 THEN snippet(contacts_fts, 4, ?2, ?3, '…', 20) ELSE '' END AS emails,
    CASE WHEN ?1 THEN snippet(contacts_fts, 5, ?2, ?3, '…', 20) ELSE '' END AS phones,
    CASE WHEN ?1 THEN snippet(contacts_fts, 6, ?2, ?3, '…', 20) ELSE '' END AS org_title,
    CASE WHEN ?1 THEN snippet(contacts_fts, 7, ?2, ?3, '…', 20) ELSE '' END AS groups,
    CASE WHEN ?1 THEN snippet(contacts_fts, 8, ?2, ?3, '…', 20) ELSE '' END AS categories,
    CASE WHEN ?1 THEN snippet(contacts_fts, 9, ?2, ?3, '…', 20) ELSE '' END AS notes,
    '' AS deleted_at
` + fromWhere + `
)
SELECT id, book_id, book_name, book_trash_id, organization, display_name, email_list, score, name_marked, aliases, emails, phones, org_title, groups, categories, notes, deleted_at FROM matched`
	}
	args := make([]any, 0, 3+len(baseArgs)+3)
	args = append(args, hasTerms, fts.HighlightStart, fts.HighlightEnd)
	args = append(args, baseArgs...)
	if hasCursor {
		query += " WHERE (score, id) > (?, ?)"
		args = append(args, rank, cursorID)
	}
	query += " ORDER BY score, id LIMIT ?"
	args = append(args, limit)
	return query, args
}

// usableEmails keeps valid RFC 5322 bare email addresses (matching Calendar's
// attendee rules without importing internal/calendar), deduplicated across
// domain case in card order.
func usableEmails(list string) []string {
	emails := []string{}
	seen := make(map[string]bool)
	for _, email := range strings.Split(list, "\n") {
		email = strings.TrimSpace(email)
		if !validInviteEmail(email) {
			continue
		}
		key := emailDedupKey(email)
		if !seen[key] {
			seen[key] = true
			emails = append(emails, email)
		}
	}
	return emails
}

func validInviteEmail(value string) bool {
	address, err := netmail.ParseAddress(value)
	return err == nil && address.Address == value && !strings.ContainsAny(value, "\r\n,;")
}

func emailDedupKey(address string) string {
	at := strings.LastIndexByte(address, '@') + 1
	return address[:at] + strings.ToLower(address[at:])
}
