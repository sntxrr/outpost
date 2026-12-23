package tasks

import (
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
)

const (
	// taskTextColumns are the FTS5 columns searched by ordinary words so bare
	// numbers in unscoped Unified Search never accidentally match task_ref.
	taskTextColumns = "{title tags description waiting_on}"
	// taskRefAndTextColumns includes task_ref for explicit T- references.
	taskRefAndTextColumns = "{task_ref title tags description waiting_on}"
)

// FormatTaskRefIndex returns the space-separated T- forms indexed in tasks_fts.task_ref
// (e.g. "T-07 T-7" for single-digit numbers, "T-12" for >= 10).
func FormatTaskRefIndex(taskNumber int64) string {
	formatted := FormatRef(taskNumber)
	if taskNumber > 0 && taskNumber < 10 {
		return fmt.Sprintf("%s T-%d", formatted, taskNumber)
	}
	return formatted
}

type taskSearchPredicate struct {
	sql  string
	args []any
}

// taskSearchQuery is a parsed Tasks search query compiled into FTS5 terms and
// parameterized SQL predicates.
type taskSearchQuery struct {
	pinnedNumber int64
	// positive holds all positive FTS terms (including ref/number terms for
	// non-pinned hits).
	positive []fts.ColumnTerm
	// extraPositive holds positive FTS terms other than the pinned ref/number,
	// applied to the pinned task row so queries like "T-12 plumber" require T-12
	// to also match "plumber".
	extraPositive []fts.ColumnTerm
	excluded      []fts.ColumnTerm

	where      []taskSearchPredicate
	columns    []taskSearchPredicate
	priorities []taskSearchPredicate
	inArchive  bool
	inTrash    bool

	// anyTags (OR semantics from repeatable ?tag= params), includeTags (AND
	// semantics from typed #tag / tag:), and excludeTags (NOT semantics from
	// -#tag / -tag:) are normalized via notemeta.NormalizeTag and evaluated
	// against task_tag_paths so exact tags and nested descendants match cleanly.
	anyTags     []string
	includeTags []string
	excludeTags []string
}

func (q taskSearchQuery) empty() bool {
	return q.pinnedNumber == 0 &&
		len(q.positive) == 0 &&
		len(q.excluded) == 0 &&
		len(q.where) == 0 &&
		len(q.columns) == 0 &&
		len(q.priorities) == 0 &&
		!q.inArchive &&
		!q.inTrash &&
		len(q.anyTags) == 0 &&
		len(q.includeTags) == 0 &&
		len(q.excludeTags) == 0
}

func (q taskSearchQuery) hasText() bool {
	return len(q.positive)+len(q.excluded) > 0
}

func (q taskSearchQuery) conditions(wsToken, trashCutoff string) []taskSearchPredicate {
	out := append([]taskSearchPredicate(nil), q.where...)
	var inScopes []taskSearchPredicate
	if q.inArchive {
		inScopes = append(inScopes, taskSearchPredicate{sql: "(t.archived_at IS NOT NULL AND t.deleted_at IS NULL)"})
	}
	if q.inTrash {
		inScopes = append(inScopes, taskSearchPredicate{
			sql:  "(t.deleted_at IS NOT NULL AND t.deleted_at > ?)",
			args: []any{trashCutoff},
		})
	}
	for _, group := range [][]taskSearchPredicate{q.columns, q.priorities, inScopes} {
		if len(group) == 0 {
			continue
		}
		parts := make([]string, len(group))
		var args []any
		for i, p := range group {
			parts[i] = p.sql
			args = append(args, p.args...)
		}
		out = append(out, taskSearchPredicate{
			sql:  "(" + strings.Join(parts, " OR ") + ")",
			args: args,
		})
	}
	if len(inScopes) == 0 {
		out = append(out, taskSearchPredicate{sql: "(t.archived_at IS NULL AND t.deleted_at IS NULL)"})
	}
	if len(q.anyTags) > 0 {
		placeholders := make([]string, len(q.anyTags))
		args := make([]any, len(q.anyTags))
		for i, tag := range q.anyTags {
			placeholders[i] = "?"
			args[i] = tag
		}
		out = append(out, taskSearchPredicate{
			sql:  "(EXISTS (SELECT 1 FROM task_tag_paths tp WHERE tp.workspace_id = t.workspace_id AND tp.task_id = t.id AND tp.path IN (" + strings.Join(placeholders, ", ") + ")))",
			args: args,
		})
	}
	for _, tag := range q.includeTags {
		out = append(out, taskTagPredicate(tag, false))
	}
	for _, tag := range q.excludeTags {
		out = append(out, taskTagPredicate(tag, true))
	}
	return out
}

// taskTagPredicate builds the SQL predicate for tag:<tag> filtering using
// task_tag_paths so exact tags and nested descendants match without false
// positives (mirroring Notes' note_tag_paths predicate).
func taskTagPredicate(normalizedTag string, negated bool) taskSearchPredicate {
	if normalizedTag == "" {
		if negated {
			return taskSearchPredicate{sql: "(1 = 1)"}
		}
		return taskSearchPredicate{sql: "(0 = 1)"}
	}
	if negated {
		return taskSearchPredicate{
			sql:  "(NOT EXISTS (SELECT 1 FROM task_tag_paths tp WHERE tp.workspace_id = t.workspace_id AND tp.task_id = t.id AND tp.path = ?))",
			args: []any{normalizedTag},
		}
	}
	return taskSearchPredicate{
		sql:  "(EXISTS (SELECT 1 FROM task_tag_paths tp WHERE tp.workspace_id = t.workspace_id AND tp.task_id = t.id AND tp.path = ?))",
		args: []any{normalizedTag},
	}
}

// parseTaskSearch parses words, "quoted phrases", -exclusions, T- refs,
// bare numbers (only when scopedToTasks is true), and Tasks search operators.
// An operator with an unrecognized value is searched as plain text.
func parseTaskSearch(raw, today string, loc *time.Location, scopedToTasks bool) taskSearchQuery {
	var q taskSearchQuery
	todayDate, err := time.Parse("2006-01-02", today)
	if err != nil {
		if loc == nil {
			loc = time.UTC
		}
		todayDate = time.Now().In(loc)
		today = todayDate.Format("2006-01-02")
	}

	for _, lex := range fts.Lex(raw) {
		if !lex.Quoted {
			if tag, shorthandNeg, ok := notemeta.ParseSearchTagShorthand(lex.Text, false); ok && !(lex.Negated && shorthandNeg) {
				if lex.Negated || shorthandNeg {
					if !slices.Contains(q.excludeTags, tag) {
						q.excludeTags = append(q.excludeTags, tag)
					}
				} else {
					if !slices.Contains(q.includeTags, tag) {
						q.includeTags = append(q.includeTags, tag)
					}
				}
				continue
			}
			if key, value, quoted, ok := fts.SplitOperator(lex.Text); ok && q.applyOperator(key, value, quoted, lex.Negated, today, todayDate) {
				continue
			}
			if num, ok := parseTaskRefToken(lex.Text); ok {
				if lex.Negated {
					if num > 0 {
						q.where = append(q.where, taskSearchPredicate{
							sql:  "(t.task_number <> ?)",
							args: []any{num},
						})
						q.addText(taskRefAndTextColumns, FormatRef(num), true, true, false)
					} else {
						q.addText(taskRefAndTextColumns, lex.Text, true, true, false)
					}
					continue
				}
				isPin := num > 0 && q.pinnedNumber == 0
				if isPin {
					q.pinnedNumber = num
				}
				var alts []fts.Term
				if num > 0 {
					canonical := FormatRef(num)
					if !strings.EqualFold(lex.Text, canonical) {
						if altTokens := fts.Tokenize(canonical); len(altTokens) > 0 {
							alts = []fts.Term{{Tokens: altTokens, Phrase: true}}
						}
					}
				}
				q.addTextWithAlts(taskRefAndTextColumns, lex.Text, false, false, !isPin, alts)
				continue
			}
			if scopedToTasks && !lex.Negated {
				if num, ok := parseBareTaskNumber(lex.Text); ok {
					isPin := q.pinnedNumber == 0
					if isPin {
						q.pinnedNumber = num
					}
					q.addText(taskTextColumns, lex.Text, false, false, !isPin)
					continue
				}
			}
		}
		q.addText(taskTextColumns, lex.Text, lex.Quoted, lex.Negated, true)
	}
	return q
}

func (q *taskSearchQuery) addText(columns, text string, phrase, negated, isExtra bool) {
	q.addTextWithAlts(columns, text, phrase, negated, isExtra, nil)
}

func (q *taskSearchQuery) addTextWithAlts(columns, text string, phrase, negated, isExtra bool, alts []fts.Term) {
	tokens := fts.Tokenize(text)
	if len(tokens) == 0 {
		return
	}
	term := fts.ColumnTerm{Columns: columns, Term: fts.Term{Tokens: tokens, Phrase: phrase}, Alternatives: alts}
	if negated {
		q.excluded = append(q.excluded, term)
		return
	}
	q.positive = append(q.positive, term)
	if isExtra {
		q.extraPositive = append(q.extraPositive, term)
	}
}

func (q *taskSearchQuery) addWhere(p taskSearchPredicate, negated bool) {
	if negated {
		p.sql = "NOT " + p.sql
	}
	q.where = append(q.where, p)
}

func (q *taskSearchQuery) applyOperator(key, value string, _ bool, negated bool, today string, todayDate time.Time) bool {
	trimmed := strings.TrimSpace(value)
	lower := strings.ToLower(trimmed)
	switch key {
	case "column":
		p := taskSearchPredicate{
			sql:  "(c.id = ? OR c.name = ? COLLATE NOCASE OR (c.role <> '' AND c.role = ? COLLATE NOCASE))",
			args: []any{trimmed, trimmed, lower},
		}
		if negated {
			q.addWhere(p, true)
		} else {
			q.columns = append(q.columns, p)
		}
		return true

	case "priority":
		switch lower {
		case "none", "low", "medium", "high":
			p := taskSearchPredicate{
				sql:  "(t.priority = ?)",
				args: []any{lower},
			}
			if negated {
				q.addWhere(p, true)
			} else {
				q.priorities = append(q.priorities, p)
			}
			return true
		default:
			return false
		}

	case "due":
		switch lower {
		case "today":
			q.addWhere(taskSearchPredicate{
				sql:  "(t.due_date = ?)",
				args: []any{today},
			}, negated)
			return true
		case "tomorrow":
			tomorrow := todayDate.AddDate(0, 0, 1).Format("2006-01-02")
			q.addWhere(taskSearchPredicate{
				sql:  "(t.due_date = ?)",
				args: []any{tomorrow},
			}, negated)
			return true
		case "overdue":
			q.addWhere(taskSearchPredicate{
				sql:  "(t.due_date IS NOT NULL AND t.due_date < ? AND (t.completed_at IS NULL OR (t.return_date IS NOT NULL AND t.return_date <= ?)))",
				args: []any{today, today},
			}, negated)
			return true
		case "week":
			weekEnd := todayDate.AddDate(0, 0, 6).Format("2006-01-02")
			q.addWhere(taskSearchPredicate{
				sql:  "(t.due_date IS NOT NULL AND t.due_date >= ? AND t.due_date <= ?)",
				args: []any{today, weekEnd},
			}, negated)
			return true
		case "none":
			q.addWhere(taskSearchPredicate{
				sql: "(t.due_date IS NULL)",
			}, negated)
			return true
		default:
			day, ok := parseTaskSearchDate(trimmed, today, todayDate)
			if !ok {
				return false
			}
			q.addWhere(taskSearchPredicate{
				sql:  "(t.due_date = ?)",
				args: []any{day},
			}, negated)
			return true
		}

	case "before", "after":
		day, ok := parseTaskSearchDate(trimmed, today, todayDate)
		if !ok {
			return false
		}
		op := ">="
		if key == "before" {
			op = "<"
		}
		q.addWhere(taskSearchPredicate{
			sql:  "(t.due_date IS NOT NULL AND t.due_date " + op + " ?)",
			args: []any{day},
		}, negated)
		return true

	case "is":
		switch lower {
		case "open":
			q.addWhere(taskSearchPredicate{
				sql:  "(t.completed_at IS NULL OR (t.return_date IS NOT NULL AND t.return_date <= ?))",
				args: []any{today},
			}, negated)
			return true
		case "done":
			q.addWhere(taskSearchPredicate{
				sql:  "(t.completed_at IS NOT NULL AND (t.return_date IS NULL OR t.return_date > ?))",
				args: []any{today},
			}, negated)
			return true
		case "blocked":
			q.addWhere(taskSearchPredicate{
				sql: "(EXISTS (SELECT 1 FROM task_waiting_on w WHERE w.workspace_id = t.workspace_id AND w.task_id = t.id))",
			}, negated)
			return true
		case "recurring":
			q.addWhere(taskSearchPredicate{
				sql: "(t.recurrence_freq IS NOT NULL AND t.recurrence_freq <> '')",
			}, negated)
			return true
		default:
			return false
		}

	case "in":
		switch lower {
		case "archive":
			if negated {
				q.addWhere(taskSearchPredicate{sql: "(t.archived_at IS NOT NULL AND t.deleted_at IS NULL)"}, true)
			} else {
				q.inArchive = true
			}
			return true
		case "trash":
			if negated {
				q.addWhere(taskSearchPredicate{sql: "(t.deleted_at IS NOT NULL)"}, true)
			} else {
				q.inTrash = true
			}
			return true
		default:
			return false
		}

	case "tag":
		norm := notemeta.NormalizeTag(trimmed)
		if norm == "" {
			return false
		}
		if negated {
			if !slices.Contains(q.excludeTags, norm) {
				q.excludeTags = append(q.excludeTags, norm)
			}
		} else {
			if !slices.Contains(q.includeTags, norm) {
				q.includeTags = append(q.includeTags, norm)
			}
		}
		return true

	default:
		return false
	}
}

// parseTaskRefToken recognizes unquoted T-<digits> tokens (case-insensitive),
// including zero-leading partial prefixes such as T-0 and T-00. It returns
// (num, true) with num > 0 for positive task numbers and (0, true) for
// zero-only (or int64-overflow) digit prefixes that still query task_ref.
func parseTaskRefToken(raw string) (int64, bool) {
	if len(raw) < 3 {
		return 0, false
	}
	if (raw[0] != 'T' && raw[0] != 't') || raw[1] != '-' {
		return 0, false
	}
	digits := raw[2:]
	for i := 0; i < len(digits); i++ {
		if digits[i] < '0' || digits[i] > '9' {
			return 0, false
		}
	}
	num, _ := parseBareTaskNumber(digits)
	return num, true
}

func parseBareTaskNumber(digits string) (int64, bool) {
	if len(digits) == 0 {
		return 0, false
	}
	for i := 0; i < len(digits); i++ {
		if digits[i] < '0' || digits[i] > '9' {
			return 0, false
		}
	}
	n, err := strconv.ParseInt(digits, 10, 64)
	if err != nil || n <= 0 {
		return 0, false
	}
	return n, true
}

func parseTaskSearchDate(value, today string, todayDate time.Time) (string, bool) {
	trimmed := strings.TrimSpace(value)
	switch strings.ToLower(trimmed) {
	case "today":
		return today, true
	case "tomorrow":
		return todayDate.AddDate(0, 0, 1).Format("2006-01-02"), true
	}
	for _, layout := range []string{"2006-01-02", "2006/01/02"} {
		parsed, err := time.Parse(layout, trimmed)
		if err == nil {
			return parsed.Format("2006-01-02"), true
		}
	}
	return "", false
}
