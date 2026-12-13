package mail

import (
	"fmt"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/fts"
)

// mailTextColumns are the columns plain search words look in.
const mailTextColumns = "{subject sender recipients attachments body}"

// searchPredicate is one relational condition on the message m, its folder f
// or its Mail Account a, paired with the matching predicate on a draft d and
// its optional Drafts folder df. Values are always bound, never spliced into SQL.
type searchPredicate struct {
	sql      string
	draftSQL string
	args     []any
}

func (p searchPredicate) forDraft() string {
	if p.draftSQL != "" {
		return p.draftSQL
	}
	return p.sql
}

// mailSearchQuery is a parsed Email search.
type mailSearchQuery struct {
	positive []fts.ColumnTerm
	excluded []fts.ColumnTerm
	// where conditions all hold.
	where []searchPredicate
	// accounts and folders each hold when any one of them does, so
	// account:work account:home finds mail in either.
	accounts []searchPredicate
	folders  []searchPredicate
	// with holds the addresses of with: operators. A message matches when
	// any one of them is its sender or one of its To or Cc recipients.
	with []string
	// anywhere includes Trash and Spam without naming a folder.
	anywhere bool
}

// empty reports a query with nothing to search for, such as "!!!".
func (q mailSearchQuery) empty() bool {
	return len(q.positive)+len(q.excluded)+len(q.where)+len(q.accounts)+len(q.folders)+len(q.with) == 0 && !q.anywhere
}

// hasText reports whether the full-text index takes part in the search.
func (q mailSearchQuery) hasText() bool {
	return len(q.positive)+len(q.excluded) > 0
}

// hasPositiveFreeText reports whether the query contains at least one positive
// free-text term (as opposed to sender/recipient operators like from:/to: or
// purely relational/exclusion filters).
func (q mailSearchQuery) hasPositiveFreeText() bool {
	for _, term := range q.positive {
		if term.Columns == mailTextColumns {
			return true
		}
	}
	return false
}

// operatorFTSConstraints returns the FTS-backed operator filters that must hold
// on every semantic candidate: positive column-scoped operators (from:, to:)
// and all negated text/operator exclusions (-word, -from:, -to:).
func (q mailSearchQuery) operatorFTSConstraints() (positive, excluded []fts.ColumnTerm) {
	for _, term := range q.positive {
		if term.Columns != mailTextColumns {
			positive = append(positive, term)
		}
	}
	if len(q.excluded) > 0 {
		excluded = append([]fts.ColumnTerm(nil), q.excluded...)
	}
	return positive, excluded
}

// conditions returns every relational condition, including the rule that
// Trash and Spam stay out of results unless the query asks for a folder or
// for in:anywhere. wsToken scopes the full-text lookup that narrows with:.
func (q mailSearchQuery) conditions(wsToken string) []searchPredicate {
	out := append([]searchPredicate(nil), q.where...)
	if len(q.with) > 0 {
		out = append(out, withPredicate(wsToken, q.with))
	}
	for _, group := range [][]searchPredicate{q.accounts, q.folders} {
		if len(group) == 0 {
			continue
		}
		parts := make([]string, len(group))
		draftParts := make([]string, len(group))
		var args []any
		for i, p := range group {
			parts[i] = p.sql
			draftParts[i] = p.forDraft()
			args = append(args, p.args...)
		}
		out = append(out, searchPredicate{
			sql:      "(" + strings.Join(parts, " OR ") + ")",
			draftSQL: "(" + strings.Join(draftParts, " OR ") + ")",
			args:     args,
		})
	}
	if len(q.folders) == 0 && !q.anywhere {
		out = append(out, searchPredicate{sql: "f.role NOT IN ('trash', 'spam')", draftSQL: "1 = 1"})
	}
	return out
}

var mailRoleAliases = map[string]string{
	"inbox": "inbox", "drafts": "drafts", "draft": "drafts", "sent": "sent", "archive": "archive",
	"trash": "trash", "bin": "trash", "spam": "spam", "junk": "spam", "snoozed": "snoozed",
}

// withAddress is the exact-address test for one with: value: the sender,
// or any To or Cc recipient, ignoring case. A draft's sender is its account.
func withAddress(address string) searchPredicate {
	const recipient = "EXISTS (SELECT 1 FROM json_each(%s.%s) WHERE value->>'address' = ? COLLATE NOCASE)"
	return searchPredicate{
		sql: "(m.from_address = ? COLLATE NOCASE OR " + fmt.Sprintf(recipient, "m", "to_json") +
			" OR " + fmt.Sprintf(recipient, "m", "cc_json") + ")",
		draftSQL: "(a.email = ? COLLATE NOCASE OR " + fmt.Sprintf(recipient, "d", "to_json") +
			" OR " + fmt.Sprintf(recipient, "d", "cc_json") + ")",
		args: []any{address, address, address},
	}
}

// withPredicate matches mail with any of the addresses. The search index
// narrows the messages first, since its sender and recipients columns hold
// every address, and the exact test then drops a longer address that only
// contains one of them, and Bcc.
func withPredicate(wsToken string, addresses []string) searchPredicate {
	phrases := make([][]string, len(addresses))
	parts := make([]string, len(addresses))
	draftParts := make([]string, len(addresses))
	args := []any{nil} // the MATCH expression, set once every phrase is known
	for i, address := range addresses {
		phrases[i] = fts.Tokenize(address)
		p := withAddress(address)
		parts[i], draftParts[i] = p.sql, p.forDraft()
		args = append(args, p.args...)
	}
	args[0] = fts.MatchAnyPhrase(wsToken, "{sender recipients}", phrases)
	const indexed = "%s.id IN (SELECT message_id FROM mail_fts WHERE mail_fts MATCH ?)"
	return searchPredicate{
		sql:      "(" + fmt.Sprintf(indexed, "m") + " AND (" + strings.Join(parts, " OR ") + "))",
		draftSQL: "(" + fmt.Sprintf(indexed, "d") + " AND (" + strings.Join(draftParts, " OR ") + "))",
		args:     args,
	}
}

// parseMailSearch reads words, "quoted phrases", -exclusions and operators.
// Most operators with a value they do not understand are searched as text, so a
// typo still finds something rather than failing; account:, folder: and
// non-role in: values match Mail Accounts or folders directly and yield no rows
// when none matches.
func parseMailSearch(raw string, loc *time.Location) mailSearchQuery {
	var q mailSearchQuery
	for _, lex := range fts.Lex(raw) {
		if !lex.Quoted {
			if key, value, quoted, ok := fts.SplitOperator(lex.Text); ok && q.applyOperator(key, value, quoted, lex.Negated, loc) {
				continue
			}
		}
		q.addText(mailTextColumns, lex.Text, lex.Quoted, lex.Negated)
	}
	return q
}

func (q *mailSearchQuery) addText(columns, text string, phrase, negated bool) {
	tokens := fts.Tokenize(text)
	if len(tokens) == 0 {
		return
	}
	term := fts.ColumnTerm{Columns: columns, Term: fts.Term{Tokens: tokens, Phrase: phrase}}
	if negated {
		q.excluded = append(q.excluded, term)
	} else {
		q.positive = append(q.positive, term)
	}
}

func (q *mailSearchQuery) addWhere(p searchPredicate, negated bool) {
	if negated {
		// Read the draft form before p.sql changes: forDraft falls back to p.sql.
		draft := p.forDraft()
		p.sql = "NOT " + p.sql
		p.draftSQL = "NOT " + draft
	}
	q.where = append(q.where, p)
}

func (q *mailSearchQuery) addAccount(value string, negated bool) {
	trimmed := strings.TrimSpace(value)
	p := searchPredicate{
		sql:  "(a.id = ? OR a.email = ? COLLATE NOCASE OR a.name = ? COLLATE NOCASE)",
		args: []any{trimmed, trimmed, trimmed},
	}
	if negated {
		q.addWhere(p, true)
	} else {
		q.accounts = append(q.accounts, p)
	}
}

func (q *mailSearchQuery) applyOperator(key, value string, quoted, negated bool, loc *time.Location) bool {
	lower := strings.ToLower(strings.TrimSpace(value))
	switch key {
	case "from":
		q.addText("{sender}", value, quoted, negated)
		return len(fts.Tokenize(value)) > 0
	case "to":
		q.addText("{recipients}", value, quoted, negated)
		return len(fts.Tokenize(value)) > 0
	case "with":
		address := strings.TrimSpace(value)
		if !strings.Contains(address, "@") || len(fts.Tokenize(address)) == 0 {
			return false
		}
		if negated {
			q.addWhere(withAddress(address), true)
		} else {
			q.with = append(q.with, address)
		}
	case "has":
		if lower != "attachment" && lower != "attachments" {
			return false
		}
		q.addWhere(searchPredicate{sql: "(m.has_attachments = 1)", draftSQL: "(0 = 1)"}, negated)
	case "is":
		switch lower {
		case "unread":
			q.addWhere(searchPredicate{sql: "(m.is_read = 0)", draftSQL: "(1 = 0)"}, negated)
		case "read":
			q.addWhere(searchPredicate{sql: "(m.is_read = 1)", draftSQL: "(1 = 1)"}, negated)
		case "flagged", "starred":
			q.addWhere(searchPredicate{sql: "(m.is_flagged = 1)", draftSQL: "(0 = 1)"}, negated)
		default:
			return false
		}
	case "account":
		q.addAccount(value, negated)
	case "folder":
		p := searchPredicate{
			sql:      "(f.id = ? OR f.display_name = ? COLLATE NOCASE OR f.imap_name = ? COLLATE NOCASE)",
			draftSQL: "(coalesce(df.id, '') = ? OR coalesce(df.display_name, 'Drafts') = ? COLLATE NOCASE OR coalesce(df.imap_name, 'Drafts') = ? COLLATE NOCASE)",
			args:     []any{value, value, value},
		}
		if negated {
			q.addWhere(p, true)
		} else {
			q.folders = append(q.folders, p)
		}
	case "in":
		if lower == "anywhere" || lower == "all" {
			if negated {
				return false
			}
			q.anywhere = true
			return true
		}
		if !negated && (lower == "mail" || lower == "email") {
			return true
		}
		if role, ok := mailRoleAliases[lower]; ok {
			p := searchPredicate{sql: "(f.role = ?)", draftSQL: "('drafts' = ?)", args: []any{role}}
			if negated {
				q.addWhere(p, true)
			} else {
				q.folders = append(q.folders, p)
			}
			return true
		}
		q.addAccount(value, negated)
	case "before", "after":
		day, ok := parseSearchDate(value, loc)
		if !ok {
			return false
		}
		op := ">="
		if key == "before" {
			op = "<"
		}
		q.addWhere(searchPredicate{
			sql:      "(m.received_at " + op + " ?)",
			draftSQL: "(d.updated_at " + op + " ?)",
			args:     []any{db.FormatTime(day)},
		}, negated)
	default:
		return false
	}
	return true
}

// parseSearchDate reads 2026-11-30 or 2026/11/30 as the start of that day in
// the searcher's timezone. Where a clock change skips midnight, Go places the
// missing midnight in the day before, so step forward to the day's first
// moment that exists.
func parseSearchDate(value string, loc *time.Location) (time.Time, bool) {
	for _, layout := range []string{"2006-01-02", "2006/01/02"} {
		named, err := time.Parse(layout, strings.TrimSpace(value))
		if err != nil {
			continue
		}
		y, m, d := named.Date()
		day := time.Date(y, m, d, 0, 0, 0, 0, loc)
		for start := day; start.Sub(day) <= 3*time.Hour; start = start.Add(15 * time.Minute) {
			if sy, sm, sd := start.Date(); sy == y && sm == m && sd == d {
				return start, true
			}
		}
		return day, true
	}
	return time.Time{}, false
}
