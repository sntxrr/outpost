package tasks

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/text"
	"github.com/yuin/goldmark/util"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const (
	defaultSearchLimit     = 25
	maxSearchLimit         = 100
	maxSearchTagFilters    = 20
	maxTaskSearchDescBytes = 256 * 1024
	taskListItemSeparator  = " · "
)

var taskMarkdownParser = goldmark.New(goldmark.WithExtensions(extension.GFM))

func init() {
	db.RegisterTaskDescriptionPlainText(taskDescriptionPlainText)
}

// TaskSearchExtra supplies optional cross-table text indexed alongside a task
// row (tags from #589 and plain-text/Contact Waiting On labels).
type TaskSearchExtra struct {
	Tags      string
	WaitingOn string
}

// SearchParams configures one page of a Tasks search.
type SearchParams struct {
	Query         string
	Tags          []string
	ColumnID      string
	Timezone      string
	Cursor        string
	Limit         int
	ScopedToTasks bool
}

// TaskSearchHit is one Task or Subtask that matched a Tasks search.
type TaskSearchHit struct {
	ID             string               `json:"id" doc:"Type-prefixed UUIDv7 task identifier (tsk_...)."`
	TaskNumber     int64                `json:"task_number" doc:"Workspace-scoped monotonic task number."`
	Ref            string               `json:"ref" doc:"Permanent human-readable reference (T-01..T-99, then T-100+)."`
	ParentID       *string              `json:"parent_id,omitempty" doc:"Parent Task ID when this hit is a Subtask."`
	ParentRef      *string              `json:"parent_ref,omitempty" doc:"Parent Task T- reference when this hit is a Subtask."`
	ParentTitle    *string              `json:"parent_title,omitempty" doc:"Parent Task title when this hit is a Subtask."`
	ColumnID       string               `json:"column_id" doc:"Current Board Column ID (col_...)."`
	ColumnName     string               `json:"column_name" doc:"Display name of the Task's current Column."`
	ColumnRole     string               `json:"column_role,omitempty" doc:"Protected Column role (inbox or done), omitted for user Columns."`
	Title          string               `json:"title" doc:"Plain-text task title."`
	Priority       string               `json:"priority" enum:"none,low,medium,high" doc:"Task priority."`
	DueDate        *string              `json:"due_date,omitempty" doc:"Current due date (YYYY-MM-DD)."`
	DueTime        *string              `json:"due_time,omitempty" doc:"Optional floating local clock time (HH:MM)."`
	StartDate      *string              `json:"start_date,omitempty" doc:"Optional 'Show on Board from' date (YYYY-MM-DD)."`
	ReturnDate     *string              `json:"return_date,omitempty" doc:"Date a finished recurring task returns to its previous Column (YYYY-MM-DD)."`
	HasRecurrence  bool                 `json:"has_recurrence" doc:"True when the task repeats on a schedule."`
	IsDone         bool                 `json:"is_done" doc:"True when the task is currently finished as of the searcher's today."`
	CompletedAt    *time.Time           `json:"completed_at,omitempty" doc:"UTC timestamp when checked off."`
	ArchivedAt     *time.Time           `json:"archived_at,omitempty" doc:"UTC timestamp when archived."`
	DeletedAt      *time.Time           `json:"deleted_at,omitempty" doc:"UTC timestamp when moved to Trash."`
	Tags           []string             `json:"tags,omitempty" nullable:"false" doc:"Normalized explicit tags attached to this Task (without leading #)."`
	Pinned         bool                 `json:"pinned,omitempty" doc:"True when this Task matched an exact T- reference (or bare number in Tasks scope) and is pinned first."`
	TitleHighlight fts.HighlightedText  `json:"title_highlight" doc:"Plain task title with Unicode code point highlight spans."`
	Excerpt        *fts.HighlightedText `json:"excerpt,omitempty" doc:"Plain-text matching excerpt from description, tags, or Waiting On."`
}

// TaskSearchResults is a paginated list of Tasks search hits.
type TaskSearchResults struct {
	pagination.Page[TaskSearchHit]
	TotalCount int `json:"total_count" doc:"Total matching Tasks in the authenticated Workspace."`
}

func detectTasksSearch(ctx context.Context, store *db.Store, logger *slog.Logger) bool {
	if store == nil || store.Reader() == nil {
		return false
	}
	var name string
	err := store.Reader().QueryRowContext(ctx,
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tasks_fts_entries'").Scan(&name)
	if err == nil {
		return true
	}
	if !errors.Is(err, sql.ErrNoRows) && logger != nil {
		logger.WarnContext(ctx, "tasks search index detection failed; synchronous indexing disabled", "error", err)
	}
	return false
}

// IndexTaskTx synchronously upserts one Task row into tasks_fts inside the
// caller's SQLite write transaction.
func IndexTaskTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.Task, extra TaskSearchExtra) error {
	rowID, err := q.EnsureTaskFTSEntry(ctx, row.ID)
	if err != nil {
		return fmt.Errorf("tasks: ensure fts entry: %w", err)
	}
	if _, err := q.DB().ExecContext(ctx, "DELETE FROM tasks_fts WHERE rowid = ?", rowID); err != nil {
		return fmt.Errorf("tasks: clear fts row: %w", err)
	}
	_, err = q.DB().ExecContext(ctx, `
		INSERT INTO tasks_fts (rowid, ws_token, task_id, task_ref, title, tags, description, waiting_on)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		rowID,
		fts.WorkspaceToken(row.WorkspaceID),
		row.ID,
		FormatTaskRefIndex(row.TaskNumber),
		row.Title,
		strings.TrimSpace(extra.Tags),
		taskDescriptionPlainText(row.Description),
		strings.TrimSpace(extra.WaitingOn),
	)
	if err != nil {
		return fmt.Errorf("tasks: insert fts row: %w", err)
	}
	return nil
}

func (s *Service) indexTaskTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.Task) error {
	if !s.ftsEnabled {
		return nil
	}
	tagsText, err := s.loadTaskSearchTagsTx(ctx, q, row.WorkspaceID, row.ID)
	if err != nil {
		return err
	}
	waitingText, err := s.loadTaskSearchWaitingOnTx(ctx, q, row.WorkspaceID, row.ID)
	if err != nil {
		return err
	}
	return IndexTaskTx(ctx, q, row, TaskSearchExtra{Tags: tagsText, WaitingOn: waitingText})
}

// taskDescriptionPlainText converts Markdown task descriptions into clean
// plain text suitable for FTS5 indexing and safe excerpts. Headings, #tags,
// and @mentions stay readable plain text (ADR-0028), while [[Target|Label]]
// wiki-links keep their visible label.
func taskDescriptionPlainText(raw string) string {
	if strings.TrimSpace(raw) == "" {
		return ""
	}
	src := []byte(raw)
	if len(src) > maxTaskSearchDescBytes {
		src = trimValidUTF8(src[:maxTaskSearchDescBytes])
	}
	root := taskMarkdownParser.Parser().Parse(text.NewReader(src))
	var b strings.Builder
	separate := false
	write := func(part []byte) {
		if len(part) == 0 {
			return
		}
		if separate {
			b.WriteString(taskListItemSeparator)
			separate = false
		}
		b.Write(part)
	}
	_ = ast.Walk(root, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			if node.Type() == ast.TypeBlock {
				b.WriteByte(' ')
			}
			if _, ok := node.(*ast.List); ok && !isTaskListItem(node.Parent()) {
				separate = false
			}
			return ast.WalkContinue, nil
		}
		switch n := node.(type) {
		case *ast.HTMLBlock, *ast.RawHTML:
			return ast.WalkSkipChildren, nil
		case *ast.ListItem:
			if n.PreviousSibling() != nil || isTaskListItem(n.Parent().Parent()) {
				separate = true
			}
		case *ast.Text:
			val := util.UnescapePunctuations(n.Value(src))
			val = util.ResolveNumericReferences(util.ResolveEntityNames(val))
			write(val)
			if n.SoftLineBreak() || n.HardLineBreak() {
				b.WriteByte(' ')
			}
		case *ast.String:
			write(n.Value)
		case *ast.AutoLink:
			write(n.Label(src))
		case *ast.CodeBlock, *ast.FencedCodeBlock:
			for i := range n.Lines().Len() {
				seg := n.Lines().At(i)
				write(seg.Value(src))
			}
		}
		return ast.WalkContinue, nil
	})
	cleaned := string(stripWikiLinkSyntax([]byte(b.String())))
	collapsed := strings.Join(strings.Fields(cleaned), " ")
	if len(collapsed) > maxTaskSearchDescBytes {
		collapsed = string(trimValidUTF8([]byte(collapsed[:maxTaskSearchDescBytes])))
	}
	return collapsed
}

func isTaskListItem(n ast.Node) bool {
	_, ok := n.(*ast.ListItem)
	return ok
}

func stripWikiLinkSyntax(in []byte) []byte {
	s := string(in)
	if !strings.Contains(s, "[[") {
		return in
	}
	var out strings.Builder
	out.Grow(len(s))
	for len(s) > 0 {
		start := strings.Index(s, "[[")
		if start < 0 {
			out.WriteString(s)
			break
		}
		out.WriteString(s[:start])
		rest := s[start+2:]
		end := strings.Index(rest, "]]")
		if end < 0 {
			out.WriteString(s[start:])
			break
		}
		inner := rest[:end]
		if _, label, ok := strings.Cut(inner, "|"); ok && strings.TrimSpace(label) != "" {
			out.WriteString(label)
		} else {
			out.WriteString(inner)
		}
		s = rest[end+2:]
	}
	return []byte(out.String())
}

func trimValidUTF8(raw []byte) []byte {
	end := len(raw)
	for cut := 0; cut < utf8.UTFMax && cut < len(raw); cut++ {
		if utf8.Valid(raw[:end-cut]) {
			return raw[:end-cut]
		}
	}
	return nil
}

// Search finds Tasks and Subtasks in one Workspace.
//
// Results pin any exact T- reference (or bare number when ScopedToTasks is true)
// first, then rank remaining matches by field-weighted BM25 (title highest,
// then tags, then task_ref, waiting_on, description). Operator-only queries
// return newest-updated tasks first.
func (s *Service) Search(ctx context.Context, workspaceID string, params SearchParams) (TaskSearchResults, error) {
	result := TaskSearchResults{Page: pagination.Page[TaskSearchHit]{Items: []TaskSearchHit{}}}
	raw := strings.TrimSpace(params.Query)
	colID := strings.TrimSpace(params.ColumnID)

	if tz := strings.TrimSpace(params.Timezone); tz != "" {
		if _, err := time.LoadLocation(tz); err != nil {
			return result, fmt.Errorf("%w: unknown timezone %q", ErrValidation, tz)
		}
	}
	limit := params.Limit
	if limit == 0 {
		limit = defaultSearchLimit
	}
	if limit < 1 || limit > maxSearchLimit {
		return result, fmt.Errorf("%w: limit must be between 1 and %d", ErrValidation, maxSearchLimit)
	}
	if len(params.Tags) > maxSearchTagFilters {
		return result, fmt.Errorf("%w: at most %d tag filters allowed", ErrValidation, maxSearchTagFilters)
	}
	anyTags, err := normalizeTagFilter(params.Tags)
	if err != nil {
		return result, err
	}
	slices.Sort(anyTags)

	_, loc := s.resolveToday(ctx, workspaceID, params.Timezone)
	scope := fmt.Sprintf("%x:", sha256.Sum256([]byte(fmt.Sprintf("%s\x00%s\x00%s\x00%t\x00%s\x00%d\x00%s",
		workspaceID, loc.String(), colID, params.ScopedToTasks, raw, len(anyTags), strings.Join(anyTags, "\x00")))))

	ref := s.clock.Now().UTC()
	var after *taskSearchCursor
	if strings.TrimSpace(params.Cursor) != "" {
		c, err := decodeTaskSearchCursor(params.Cursor, scope)
		if err != nil {
			return result, err
		}
		ref, after = c.ref, &c
	}
	today := ref.In(loc).Format("2006-01-02")

	parsed := parseTaskSearch(raw, today, loc, params.ScopedToTasks)
	parsed.anyTags = anyTags

	type rankedHit struct {
		id          string
		pinRank     int
		score       float64
		titleMarked string
		excerpts    [3]string
		hit         TaskSearchHit
	}

	err = s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		q := sqlcgen.New(tx)
		if colID != "" {
			if _, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
				WorkspaceID: workspaceID,
				ID:          colID,
			}); errors.Is(err, sql.ErrNoRows) {
				return ErrNotFound
			} else if err != nil {
				return err
			}
		}

		if parsed.empty() && colID == "" {
			return nil
		}

		wsToken := fts.WorkspaceToken(workspaceID)
		built := buildTaskSearchSQL(workspaceID, colID, parsed, ref, s.trashCutoff(), after, limit)
		if err := tx.QueryRowContext(ctx, built.countSQL, built.countArgs...).Scan(&result.TotalCount); err != nil {
			return fmt.Errorf("tasks: count search: %w", err)
		}

		rows, err := tx.QueryContext(ctx, built.pageSQL, built.pageArgs...)
		if err != nil {
			return fmt.Errorf("tasks: search query: %w", err)
		}
		var ranked []rankedHit
		for rows.Next() {
			var r rankedHit
			if err := rows.Scan(&r.id, &r.pinRank, &r.score, &r.titleMarked, &r.excerpts[0], &r.excerpts[1], &r.excerpts[2]); err != nil {
				_ = rows.Close()
				return err
			}
			ranked = append(ranked, r)
		}
		if err := rows.Close(); err != nil {
			return err
		}
		if err := rows.Err(); err != nil {
			return err
		}

		page, err := pagination.BuildPage(ranked, limit, func(r rankedHit) pagination.Cursor {
			return encodeTaskSearchCursor(scope, ref, r.pinRank, r.score, r.id)
		})
		if err != nil {
			return err
		}
		result.HasMore, result.NextCursor = page.HasMore, page.NextCursor

		if len(page.Items) == 0 {
			return nil
		}

		ids := make([]string, len(page.Items))
		for i, r := range page.Items {
			ids[i] = r.id
		}
		idsJSON, err := json.Marshal(ids)
		if err != nil {
			return fmt.Errorf("tasks: marshal search hit ids: %w", err)
		}
		loadedRows, err := q.ListTaskSearchRowsByIDs(ctx, sqlcgen.ListTaskSearchRowsByIDsParams{
			WorkspaceID: workspaceID,
			IdsJson:     string(idsJSON),
		})
		if err != nil {
			return fmt.Errorf("tasks: batch load search hits: %w", err)
		}
		byID := make(map[string]sqlcgen.ListTaskSearchRowsByIDsRow, len(loadedRows))
		for _, row := range loadedRows {
			byID[row.ID] = row
		}

		var tagsByTask map[string][]string
		if s.taskTagsEnabled {
			tagRows, err := q.ListTaskExplicitTagsByTaskIDs(ctx, sqlcgen.ListTaskExplicitTagsByTaskIDsParams{
				WorkspaceID: workspaceID,
				IdsJson:     string(idsJSON),
			})
			if err != nil {
				return fmt.Errorf("tasks: batch load search hit tags: %w", err)
			}
			tagsByTask = make(map[string][]string, len(page.Items))
			for _, tr := range tagRows {
				tagsByTask[tr.TaskID] = append(tagsByTask[tr.TaskID], tr.Path)
			}
		}

		for _, r := range page.Items {
			// If this row was pinned via exact task_number lookup and the query
			// had FTS text terms (e.g. "T-12 plumber" or bare "12" matching title),
			// fetch highlights for the pinned task when it also matches FTS.
			if r.pinRank == 0 && parsed.hasText() {
				matchExpr := fts.MatchColumns(wsToken, parsed.positive, parsed.excluded)
				if len(parsed.extraPositive) > 0 {
					matchExpr = fts.MatchColumns(wsToken, parsed.extraPositive, parsed.excluded)
				}
				err := tx.QueryRowContext(ctx, `
					SELECT
						highlight(tasks_fts, 3, ?, ?),
						snippet(tasks_fts, 5, ?, ?, '…', 16),
						snippet(tasks_fts, 4, ?, ?, '…', 16),
						snippet(tasks_fts, 6, ?, ?, '…', 16)
					FROM tasks_fts
					JOIN tasks_fts_entries e ON e.fts_rowid = tasks_fts.rowid
					WHERE e.task_id = ? AND tasks_fts MATCH ?`,
					fts.HighlightStart, fts.HighlightEnd,
					fts.HighlightStart, fts.HighlightEnd,
					fts.HighlightStart, fts.HighlightEnd,
					fts.HighlightStart, fts.HighlightEnd,
					r.id, matchExpr,
				).Scan(&r.titleMarked, &r.excerpts[0], &r.excerpts[1], &r.excerpts[2])
				if err != nil && !errors.Is(err, sql.ErrNoRows) {
					return fmt.Errorf("tasks: highlight pinned hit %s: %w", r.id, err)
				}
			}

			row, ok := byID[r.id]
			if !ok {
				continue
			}
			hit, err := taskSearchHitFromRow(row, today, r.pinRank == 0, r.titleMarked, r.excerpts, tagsByTask[r.id])
			if err != nil {
				return err
			}
			result.Items = append(result.Items, hit)
		}
		return nil
	})
	return result, err
}

type taskSearchSQL struct {
	countSQL  string
	countArgs []any
	pageSQL   string
	pageArgs  []any
}

func buildTaskSearchSQL(workspaceID, colID string, parsed taskSearchQuery, ref time.Time, trashCutoff string, after *taskSearchCursor, limit int) taskSearchSQL {
	wsToken := fts.WorkspaceToken(workspaceID)
	conds := parsed.conditions(wsToken, trashCutoff)
	if colID != "" {
		conds = append(conds, taskSearchPredicate{
			sql:  "(t.column_id = ?)",
			args: []any{colID},
		})
	}

	var condSQL strings.Builder
	var condArgs []any
	for _, p := range conds {
		condSQL.WriteString(" AND ")
		condSQL.WriteString(p.sql)
		condArgs = append(condArgs, p.args...)
	}

	var (
		cteBranches []string
		selectArgs  []any
		countParts  []string
		countArgs   []any
	)

	refStr := db.FormatTime(ref)

	if parsed.pinnedNumber > 0 {
		// Branch A: exact pinned task_number match (pin_rank = 0).
		pinFrom := `
FROM tasks t
JOIN task_columns c ON c.id = t.column_id AND c.workspace_id = t.workspace_id
WHERE t.workspace_id = ? AND t.task_number = ?`
		pinWhereArgs := []any{workspaceID, parsed.pinnedNumber}
		if len(parsed.extraPositive) > 0 || len(parsed.excluded) > 0 {
			pinFrom += " AND t.id IN (SELECT task_id FROM tasks_fts WHERE tasks_fts MATCH ?)"
			pinWhereArgs = append(pinWhereArgs, fts.MatchColumns(wsToken, parsed.extraPositive, parsed.excluded))
		}
		pinFrom += condSQL.String()
		pinWhereArgs = append(pinWhereArgs, condArgs...)

		cteBranches = append(cteBranches, "SELECT t.id, 0 AS pin_rank, 0.0 AS score, '', '', '', ''"+pinFrom)
		selectArgs = append(selectArgs, pinWhereArgs...)
		countParts = append(countParts, "(SELECT count(*)"+pinFrom+")")
		countArgs = append(countArgs, pinWhereArgs...)

		// Branch B: remaining FTS matches excluding the pinned task_number.
		if parsed.hasText() {
			matchExpr := fts.MatchColumns(wsToken, parsed.positive, parsed.excluded)
			ftsFrom := `
FROM tasks_fts
CROSS JOIN tasks_fts_entries e ON e.fts_rowid = tasks_fts.rowid
CROSS JOIN tasks t ON t.id = e.task_id AND t.id = tasks_fts.task_id
CROSS JOIN task_columns c ON c.id = t.column_id AND c.workspace_id = t.workspace_id
WHERE t.workspace_id = ? AND t.task_number <> ? AND tasks_fts MATCH ?` + condSQL.String()
			ftsWhereArgs := append([]any{workspaceID, parsed.pinnedNumber, matchExpr}, condArgs...)

			ftsSel := `SELECT t.id, 1 AS pin_rank, bm25(tasks_fts, 0, 0, 6, 10, 7, 1, 2) AS score,
    highlight(tasks_fts, 3, ?, ?),
    snippet(tasks_fts, 5, ?, ?, '…', 16),
    snippet(tasks_fts, 4, ?, ?, '…', 16),
    snippet(tasks_fts, 6, ?, ?, '…', 16)`
			ftsSelArgs := []any{
				fts.HighlightStart, fts.HighlightEnd,
				fts.HighlightStart, fts.HighlightEnd,
				fts.HighlightStart, fts.HighlightEnd,
				fts.HighlightStart, fts.HighlightEnd,
			}
			cteBranches = append(cteBranches, ftsSel+ftsFrom)
			selectArgs = append(selectArgs, ftsSelArgs...)
			selectArgs = append(selectArgs, ftsWhereArgs...)
			countParts = append(countParts, "(SELECT count(*)"+ftsFrom+")")
			countArgs = append(countArgs, ftsWhereArgs...)
		}
	} else if parsed.hasText() {
		matchExpr := fts.MatchColumns(wsToken, parsed.positive, parsed.excluded)
		ftsFrom := `
FROM tasks_fts
CROSS JOIN tasks_fts_entries e ON e.fts_rowid = tasks_fts.rowid
CROSS JOIN tasks t ON t.id = e.task_id AND t.id = tasks_fts.task_id
CROSS JOIN task_columns c ON c.id = t.column_id AND c.workspace_id = t.workspace_id
WHERE t.workspace_id = ? AND tasks_fts MATCH ?` + condSQL.String()
		ftsWhereArgs := append([]any{workspaceID, matchExpr}, condArgs...)

		var scoreExpr string
		var ftsSelArgs []any
		if len(parsed.positive) > 0 {
			scoreExpr = "bm25(tasks_fts, 0, 0, 6, 10, 7, 1, 2) AS score"
		} else {
			scoreExpr = "(julianday(?) - julianday(t.updated_at)) AS score"
			ftsSelArgs = append(ftsSelArgs, refStr)
		}
		ftsSel := "SELECT t.id, 1 AS pin_rank, " + scoreExpr + `,
    highlight(tasks_fts, 3, ?, ?),
    snippet(tasks_fts, 5, ?, ?, '…', 16),
    snippet(tasks_fts, 4, ?, ?, '…', 16),
    snippet(tasks_fts, 6, ?, ?, '…', 16)`
		ftsSelArgs = append(ftsSelArgs,
			fts.HighlightStart, fts.HighlightEnd,
			fts.HighlightStart, fts.HighlightEnd,
			fts.HighlightStart, fts.HighlightEnd,
			fts.HighlightStart, fts.HighlightEnd,
		)
		cteBranches = append(cteBranches, ftsSel+ftsFrom)
		selectArgs = append(selectArgs, ftsSelArgs...)
		selectArgs = append(selectArgs, ftsWhereArgs...)
		countParts = append(countParts, "(SELECT count(*)"+ftsFrom+")")
		countArgs = append(countArgs, ftsWhereArgs...)
	} else {
		relFrom := `
FROM tasks t
JOIN task_columns c ON c.id = t.column_id AND c.workspace_id = t.workspace_id
WHERE t.workspace_id = ?` + condSQL.String()
		relWhereArgs := append([]any{workspaceID}, condArgs...)
		relSel := "SELECT t.id, 1 AS pin_rank, (julianday(?) - julianday(t.updated_at)) AS score, '', '', '', ''"
		cteBranches = append(cteBranches, relSel+relFrom)
		selectArgs = append(selectArgs, refStr)
		selectArgs = append(selectArgs, relWhereArgs...)
		countParts = append(countParts, "(SELECT count(*)"+relFrom+")")
		countArgs = append(countArgs, relWhereArgs...)
	}

	countSQL := "SELECT " + strings.Join(countParts, " + ")

	querySQL := "WITH matched (id, pin_rank, score, title_marked, desc_snip, tags_snip, waiting_snip) AS (\n" +
		strings.Join(cteBranches, "\nUNION ALL\n") +
		"\n)\nSELECT id, pin_rank, score, title_marked, desc_snip, tags_snip, waiting_snip FROM matched"
	if after != nil {
		querySQL += " WHERE (pin_rank, score, id) > (?, ?, ?)"
		selectArgs = append(selectArgs, after.pinRank, after.rank, after.id)
	}
	querySQL += " ORDER BY pin_rank ASC, score ASC, id ASC LIMIT ?"
	selectArgs = append(selectArgs, limit+1)

	return taskSearchSQL{
		countSQL:  countSQL,
		countArgs: countArgs,
		pageSQL:   querySQL,
		pageArgs:  selectArgs,
	}
}

func taskSearchHitFromRow(row sqlcgen.ListTaskSearchRowsByIDsRow, today string, pinned bool, titleMarked string, excerpts [3]string, tags []string) (TaskSearchHit, error) {
	hit := TaskSearchHit{
		ID:             row.ID,
		TaskNumber:     row.TaskNumber,
		Ref:            FormatRef(row.TaskNumber),
		ParentID:       nullStringPtr(row.ParentID),
		ParentTitle:    nullStringPtr(row.ParentTitle),
		ColumnID:       row.ColumnID,
		ColumnName:     row.ColumnName,
		ColumnRole:     row.ColumnRole,
		Title:          row.Title,
		Priority:       row.Priority,
		DueDate:        nullStringPtr(row.DueDate),
		DueTime:        nullStringPtr(row.DueTime),
		StartDate:      nullStringPtr(row.StartDate),
		ReturnDate:     nullStringPtr(row.ReturnDate),
		HasRecurrence:  (row.RecurrenceFreq.Valid && row.RecurrenceFreq.String != "") || row.FollowKind == FollowKindBirthday,
		IsDone:         row.CompletedAt.Valid && (!row.ReturnDate.Valid || row.ReturnDate.String > today),
		Tags:           tags,
		Pinned:         pinned,
		TitleHighlight: fts.Highlights(titleMarked, row.Title),
	}
	if row.ParentID.Valid && row.ParentTaskNumber.Valid && row.ParentTaskNumber.Int64 > 0 {
		pr := FormatRef(row.ParentTaskNumber.Int64)
		hit.ParentRef = &pr
	}
	for _, marked := range excerpts {
		if snippet := fts.Snippet(marked); snippet != nil {
			hit.Excerpt = snippet
			break
		}
	}
	if row.CompletedAt.Valid {
		ts, err := time.Parse(time.RFC3339Nano, row.CompletedAt.String)
		if err != nil {
			return TaskSearchHit{}, err
		}
		u := ts.UTC()
		hit.CompletedAt = &u
	}
	if row.ArchivedAt.Valid {
		ts, err := time.Parse(time.RFC3339Nano, row.ArchivedAt.String)
		if err != nil {
			return TaskSearchHit{}, err
		}
		u := ts.UTC()
		hit.ArchivedAt = &u
	}
	if row.DeletedAt.Valid {
		ts, err := time.Parse(time.RFC3339Nano, row.DeletedAt.String)
		if err != nil {
			return TaskSearchHit{}, err
		}
		u := ts.UTC()
		hit.DeletedAt = &u
	}
	return hit, nil
}

type taskSearchCursor struct {
	ref     time.Time
	pinRank int
	rank    float64
	id      string
}

func encodeTaskSearchCursor(scope string, ref time.Time, pinRank int, rank float64, taskID string) pagination.Cursor {
	return pagination.Cursor{
		Timestamp: fmt.Sprintf("%s%s|%d|%s", scope, db.FormatTime(ref), pinRank, strconv.FormatFloat(rank, 'g', -1, 64)),
		ID:        taskID,
	}
}

func decodeTaskSearchCursor(raw, scope string) (taskSearchCursor, error) {
	c, err := pagination.DecodeCursor(raw)
	if err != nil || !id.IsValid(id.PrefixTask, c.ID) {
		return taskSearchCursor{}, ErrInvalidCursor
	}
	rest, ok := strings.CutPrefix(c.Timestamp, scope)
	if !ok {
		return taskSearchCursor{}, ErrInvalidCursor
	}
	refText, tail, ok := strings.Cut(rest, "|")
	if !ok {
		return taskSearchCursor{}, ErrInvalidCursor
	}
	pinText, rankText, ok := strings.Cut(tail, "|")
	if !ok {
		return taskSearchCursor{}, ErrInvalidCursor
	}
	ref, err := time.Parse(db.TimestampFormat, refText)
	if err != nil {
		return taskSearchCursor{}, ErrInvalidCursor
	}
	pinRank, err := strconv.Atoi(pinText)
	if err != nil || (pinRank != 0 && pinRank != 1) {
		return taskSearchCursor{}, ErrInvalidCursor
	}
	rank, err := strconv.ParseFloat(rankText, 64)
	if err != nil || math.IsNaN(rank) || math.IsInf(rank, 0) {
		return taskSearchCursor{}, ErrInvalidCursor
	}
	return taskSearchCursor{ref: ref, pinRank: pinRank, rank: rank, id: c.ID}, nil
}
