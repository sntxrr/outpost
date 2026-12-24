package tasks

import (
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

var invertedTasksFTSPlanRE = regexp.MustCompile(`VIRTUAL TABLE INDEX \d+:=`)

func assertTasksFTSQueryPlan(t *testing.T, store *db.Store, name string, pinned bool, isPage bool, query string, args ...any) {
	t.Helper()
	rows, err := store.Reader().QueryContext(t.Context(), "EXPLAIN QUERY PLAN "+query, args...)
	if err != nil {
		t.Fatalf("%s EXPLAIN QUERY PLAN: %v", name, err)
	}
	defer func() { _ = rows.Close() }()

	var details []string
	for rows.Next() {
		var rowID, parent, notUsed int
		var detail string
		if err := rows.Scan(&rowID, &parent, &notUsed, &detail); err != nil {
			t.Fatalf("%s scan plan: %v", name, err)
		}
		details = append(details, detail)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("%s rows err: %v", name, err)
	}

	plan := strings.Join(details, "\n")
	if !strings.Contains(plan, "tasks_fts VIRTUAL TABLE INDEX") {
		t.Errorf("%s plan did not scan tasks_fts via FTS5 virtual table index:\n%s", name, plan)
	}
	if invertedTasksFTSPlanRE.MatchString(plan) {
		t.Errorf("%s plan inverted into per-row FTS5 rowid probe:\n%s", name, plan)
	}
	if !pinned && isPage {
		if len(details) == 0 || !strings.HasPrefix(details[0], "SCAN tasks_fts VIRTUAL TABLE INDEX") {
			t.Errorf("%s page plan did not drive from tasks_fts as outer loop:\n%s", name, plan)
		}
	}
	if pinned && isPage {
		// Branch B sits on the RIGHT side of the UNION ALL and must drive from tasks_fts first.
		foundBranchBFTSFirst := false
		for i := 0; i+1 < len(details); i++ {
			if (details[i] == "RIGHT" || details[i] == "UNION ALL") && strings.HasPrefix(details[i+1], "SCAN tasks_fts VIRTUAL TABLE INDEX") {
				foundBranchBFTSFirst = true
				break
			}
		}
		if !foundBranchBFTSFirst {
			t.Errorf("%s pinned branch B did not drive from tasks_fts as outer loop:\n%s", name, plan)
		}
	}
}

func TestTasksSearchFTSQueryPlans(t *testing.T) {
	t.Parallel()

	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir()})

	wsID := id.MustNew(id.PrefixUser)
	colID := id.MustNew(id.PrefixTaskColumn)
	ref := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	today := ref.Format("2006-01-02")
	cursor := &taskSearchCursor{
		ref:     ref,
		pinRank: 1,
		rank:    -1.5,
		id:      id.MustNew(id.PrefixTask),
	}

	cases := []struct {
		name          string
		raw           string
		anyTags       []string
		colID         string
		scopedToTasks bool
		after         *taskSearchCursor
	}{
		{name: "normal_text", raw: "plumber"},
		{name: "normal_text_with_cursor", raw: "plumber", after: cursor},
		{name: "normal_text_with_column_and_filters", raw: "plumber tag:home -tag:done priority:high due:today", colID: colID, after: cursor},
		{name: "normal_text_with_hashtag_and_sidebar_or_tags", raw: "plumber #urgent -#done", anyTags: []string{"home", "work"}, colID: colID, after: cursor},
		{name: "normal_text_in_archive", raw: "plumber in:archive"},
		{name: "normal_text_in_trash", raw: "plumber in:trash"},
		{name: "normal_excluded_only", raw: "-noise", colID: colID},
		{name: "pinned_ref_branch_b", raw: "T-12"},
		{name: "pinned_ref_with_text_branch_b", raw: "T-12 plumber", colID: colID, after: cursor},
		{name: "pinned_bare_number_branch_b", raw: "12 plumber", scopedToTasks: true},
		{name: "partial_ref_zero_prefix", raw: "T-0"},
		{name: "partial_ref_double_zero_prefix", raw: "T-00"},
		{name: "partial_ref_single_digit_branch_b", raw: "T-1"},
		{name: "partial_ref_leading_zeros_branch_b", raw: "T-0007"},
	}

	for _, tc := range cases {
		parsed := parseTaskSearch(tc.raw, today, time.UTC, tc.scopedToTasks)
		parsed.anyTags = tc.anyTags
		if !parsed.hasText() {
			t.Fatalf("%s expected hasText() == true", tc.name)
		}
		built := buildTaskSearchSQL(wsID, tc.colID, parsed, ref, trashCutoffAt(ref), tc.after, 25)
		pinned := parsed.pinnedNumber > 0
		assertTasksFTSQueryPlan(t, store, tc.name+"_count", pinned, false, built.countSQL, built.countArgs...)
		assertTasksFTSQueryPlan(t, store, tc.name+"_page", pinned, true, built.pageSQL, built.pageArgs...)
	}
}
