package tasks

import (
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/fts"
)

func TestParseTaskSearch_RefsAndBareNumbers(t *testing.T) {
	t.Parallel()
	today := "2026-12-06"
	loc := time.UTC

	for _, tc := range []struct {
		name         string
		raw          string
		scoped       bool
		wantPinned   int64
		wantHasText  bool
		wantRefCols  bool // whether FTS positive terms include task_ref
		wantExcluded int
	}{
		{"T-12 unscoped pins", "T-12", false, 12, true, true, 0},
		{"t-012 unscoped pins", "t-012", false, 12, true, true, 0},
		{"T-0007 scoped pins", "T-0007", true, 7, true, true, 0},
		{"bare 12 scoped pins", "12", true, 12, true, false, 0},
		{"bare 012 scoped pins", "012", true, 12, true, false, 0},
		{"bare 12 unscoped does not pin or match task_ref", "12", false, 0, true, false, 0},
		{"bare 0 scoped does not pin", "0", true, 0, true, false, 0},
		{"T-0 is a valid ref prefix without pinning", "T-0", true, 0, true, true, 0},
		{"t-00 unscoped is a valid ref prefix without pinning", "t-00", false, 0, true, true, 0},
		{"T-1 unscoped pins 1 and searches task_ref", "T-1", false, 1, true, true, 0},
		{"T- without digits is plain text not ref", "T-", false, 0, true, false, 0},
		{"quoted T-12 is literal phrase not pinned", `"T-12"`, false, 0, true, false, 0},
		{"negated -T-12 excludes rather than pins", "-T-12", true, 0, true, false, 1},
		{"negated -T-0 excludes literal ref without pinning", "-T-0", false, 0, true, false, 1},
		{"T-12 with extra word pins and keeps extra term", "T-12 plumber", false, 12, true, true, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			q := parseTaskSearch(tc.raw, today, loc, tc.scoped)
			if q.pinnedNumber != tc.wantPinned {
				t.Fatalf("pinnedNumber = %d, want %d", q.pinnedNumber, tc.wantPinned)
			}
			if q.hasText() != tc.wantHasText {
				t.Fatalf("hasText() = %v, want %v", q.hasText(), tc.wantHasText)
			}
			if len(q.excluded) != tc.wantExcluded {
				t.Fatalf("len(excluded) = %d, want %d", len(q.excluded), tc.wantExcluded)
			}
			hasRefCol := false
			for _, term := range q.positive {
				if strings.Contains(term.Columns, "task_ref") {
					hasRefCol = true
				}
			}
			if hasRefCol != tc.wantRefCols {
				t.Fatalf("positive terms include task_ref = %v, want %v (terms: %+v)", hasRefCol, tc.wantRefCols, q.positive)
			}
		})
	}

	t.Run("raw prefix and canonical ref FTS5 MATCH expressions", func(t *testing.T) {
		ws := fts.WorkspaceToken("ws_1")
		for _, tc := range []struct {
			raw       string
			wantMatch string
		}{
			{
				raw:       "T-0",
				wantMatch: `ws_token : ` + ws + ` AND ` + taskRefAndTextColumns + ` : ("T" + "0"*)`,
			},
			{
				raw:       "T-00",
				wantMatch: `ws_token : ` + ws + ` AND ` + taskRefAndTextColumns + ` : ("T" + "00"*)`,
			},
			{
				raw:       "T-1",
				wantMatch: `ws_token : ` + ws + ` AND (` + taskRefAndTextColumns + ` : ("T" + "1"*) OR ` + taskRefAndTextColumns + ` : ("T" + "01"))`,
			},
			{
				raw:       "T-04",
				wantMatch: `ws_token : ` + ws + ` AND ` + taskRefAndTextColumns + ` : ("T" + "04"*)`,
			},
			{
				raw:       "T-0007",
				wantMatch: `ws_token : ` + ws + ` AND (` + taskRefAndTextColumns + ` : ("T" + "0007"*) OR ` + taskRefAndTextColumns + ` : ("T" + "07"))`,
			},
		} {
			q := parseTaskSearch(tc.raw, today, loc, false)
			got := fts.MatchColumns(ws, q.positive, q.excluded)
			if got != tc.wantMatch {
				t.Fatalf("MatchColumns(%q) =\n%s\nwant\n%s", tc.raw, got, tc.wantMatch)
			}
		}
	})
}

func TestParseTaskSearch_Operators(t *testing.T) {
	t.Parallel()
	today := "2026-12-06"
	loc := time.UTC

	t.Run("empty and punctuation queries", func(t *testing.T) {
		for _, raw := range []string{"", "   ", "!!!", "---", `""`} {
			q := parseTaskSearch(raw, today, loc, true)
			if !q.empty() {
				t.Fatalf("parseTaskSearch(%q).empty() = false, want true", raw)
			}
		}
	})

	t.Run("column operator supports quotes, OR, and negation", func(t *testing.T) {
		q := parseTaskSearch(`column:Inbox column:"In Progress" -column:Done`, today, loc, true)
		if q.empty() || q.hasText() {
			t.Fatalf("expected operator-only query, got %+v", q)
		}
		if len(q.columns) != 2 {
			t.Fatalf("len(columns) = %d, want 2", len(q.columns))
		}
		if len(q.where) != 1 || !strings.HasPrefix(q.where[0].sql, "NOT ") {
			t.Fatalf("expected negated column predicate in where, got %+v", q.where)
		}
	})

	t.Run("priority operator validates values and falls back on unknown", func(t *testing.T) {
		q := parseTaskSearch("priority:HIGH priority:medium -priority:low", today, loc, true)
		if q.hasText() || len(q.priorities) != 2 || len(q.where) != 1 {
			t.Fatalf("unexpected priority parse: %+v", q)
		}
		unknown := parseTaskSearch("priority:urgent", today, loc, true)
		if !unknown.hasText() || len(unknown.priorities) != 0 {
			t.Fatalf("unknown priority should fall back to text, got %+v", unknown)
		}
	})

	t.Run("due operator handles relative keywords and dates", func(t *testing.T) {
		for _, tc := range []struct {
			raw      string
			wantArgs []any
			wantSub  string
		}{
			{"due:today", []any{"2026-12-06"}, "t.due_date = ?"},
			{"due:tomorrow", []any{"2026-12-07"}, "t.due_date = ?"},
			{"due:overdue", []any{"2026-12-06", "2026-12-06"}, "t.due_date < ?"},
			{"due:week", []any{"2026-12-06", "2026-12-12"}, "t.due_date >= ? AND t.due_date <= ?"},
			{"due:none", nil, "t.due_date IS NULL"},
			{"due:2026-12-25", []any{"2026-12-25"}, "t.due_date = ?"},
			{"due:2026/12/25", []any{"2026-12-25"}, "t.due_date = ?"},
		} {
			q := parseTaskSearch(tc.raw, today, loc, true)
			if q.hasText() || len(q.where) != 1 {
				t.Fatalf("%s: expected 1 where predicate, got %+v", tc.raw, q)
			}
			if !strings.Contains(q.where[0].sql, tc.wantSub) {
				t.Fatalf("%s: sql = %q, want substring %q", tc.raw, q.where[0].sql, tc.wantSub)
			}
			if len(q.where[0].args) != len(tc.wantArgs) {
				t.Fatalf("%s: args = %v, want %v", tc.raw, q.where[0].args, tc.wantArgs)
			}
			for i := range tc.wantArgs {
				if q.where[0].args[i] != tc.wantArgs[i] {
					t.Fatalf("%s: arg[%d] = %v, want %v", tc.raw, i, q.where[0].args[i], tc.wantArgs[i])
				}
			}
		}

		bad := parseTaskSearch("due:someday", today, loc, true)
		if !bad.hasText() || len(bad.where) != 0 {
			t.Fatalf("unknown due value should fall back to text, got %+v", bad)
		}
	})

	t.Run("before and after apply to due_date", func(t *testing.T) {
		q := parseTaskSearch("after:2026-12-01 before:2026/12/15", today, loc, true)
		if q.hasText() || len(q.where) != 2 {
			t.Fatalf("expected 2 date predicates, got %+v", q)
		}
		if !strings.Contains(q.where[0].sql, "t.due_date >= ?") || q.where[0].args[0] != "2026-12-01" {
			t.Fatalf("after predicate = %+v", q.where[0])
		}
		if !strings.Contains(q.where[1].sql, "t.due_date < ?") || q.where[1].args[0] != "2026-12-15" {
			t.Fatalf("before predicate = %+v", q.where[1])
		}
	})

	t.Run("is:open, is:done, is:blocked, is:recurring and negation", func(t *testing.T) {
		for _, raw := range []string{"is:open", "is:done", "is:blocked", "is:recurring", "-is:done", "-is:blocked", "-is:recurring"} {
			q := parseTaskSearch(raw, today, loc, true)
			if q.hasText() || len(q.where) != 1 {
				t.Fatalf("%s: expected 1 where predicate, got %+v", raw, q)
			}
		}
		unknown := parseTaskSearch("is:bogus", today, loc, true)
		if !unknown.hasText() || len(unknown.where) != 0 {
			t.Fatalf("unknown is: value should fall back to text, got %+v", unknown)
		}
	})

	t.Run("in:archive and in:trash control default scope", func(t *testing.T) {
		const cutoff = "2026-11-06T12:00:00.000000Z"
		def := parseTaskSearch("plumber", today, loc, true)
		conds := def.conditions("ws01", cutoff)
		if len(conds) != 1 || !strings.Contains(conds[0].sql, "t.archived_at IS NULL AND t.deleted_at IS NULL") {
			t.Fatalf("default scope = %+v", conds)
		}

		arch := parseTaskSearch("in:archive", today, loc, true)
		if arch.empty() {
			t.Fatal("in:archive should not be empty")
		}
		archConds := arch.conditions("ws01", cutoff)
		if len(archConds) != 1 || !strings.Contains(archConds[0].sql, "t.archived_at IS NOT NULL AND t.deleted_at IS NULL") {
			t.Fatalf("in:archive scope = %+v", archConds)
		}

		trash := parseTaskSearch("in:trash", today, loc, true)
		trashConds := trash.conditions("ws01", cutoff)
		if len(trashConds) != 1 || !strings.Contains(trashConds[0].sql, "t.deleted_at IS NOT NULL AND t.deleted_at > ?") || len(trashConds[0].args) != 1 || trashConds[0].args[0] != cutoff {
			t.Fatalf("in:trash scope = %+v", trashConds)
		}

		both := parseTaskSearch("in:archive in:trash", today, loc, true)
		bothConds := both.conditions("ws01", cutoff)
		if len(bothConds) != 1 || !strings.Contains(bothConds[0].sql, " OR ") || !strings.Contains(bothConds[0].sql, "t.deleted_at > ?") {
			t.Fatalf("in:archive in:trash should OR scopes with trash cutoff, got %+v", bothConds)
		}
	})

	t.Run("tag operator parses normalized tag without leaking literal text", func(t *testing.T) {
		q := parseTaskSearch("tag:#Project/Outpost -tag:archive", today, loc, false)
		if len(q.includeTags) != 1 || q.includeTags[0] != "project/outpost" {
			t.Fatalf("includeTags = %v, want [project/outpost]", q.includeTags)
		}
		if len(q.excludeTags) != 1 || q.excludeTags[0] != "archive" {
			t.Fatalf("excludeTags = %v, want [archive]", q.excludeTags)
		}
		if q.hasText() {
			t.Fatalf("tag-only query should not leak literal text terms, got %+v", q)
		}
	})

	t.Run("bare #tag and -#tag shorthand mirror tag: and -tag: with plain-text fallbacks", func(t *testing.T) {
		q := parseTaskSearch("#Project/Outpost #Urgent #urgent -#Archive", today, loc, true)
		if len(q.includeTags) != 2 || q.includeTags[0] != "project/outpost" || q.includeTags[1] != "urgent" {
			t.Fatalf("includeTags = %v, want [project/outpost urgent]", q.includeTags)
		}
		if len(q.excludeTags) != 1 || q.excludeTags[0] != "archive" {
			t.Fatalf("excludeTags = %v, want [archive]", q.excludeTags)
		}
		if q.hasText() || q.empty() {
			t.Fatalf("pure shorthand query should have no text and not be empty, got %+v", q)
		}

		// Mixed shorthand + free text preserves text terms and tag predicates together.
		mixed := parseTaskSearch("#work -#archive boiler repair", today, loc, true)
		if len(mixed.includeTags) != 1 || mixed.includeTags[0] != "work" || len(mixed.excludeTags) != 1 || mixed.excludeTags[0] != "archive" {
			t.Fatalf("mixed tags = (+%v -%v), want (+[work] -[archive])", mixed.includeTags, mixed.excludeTags)
		}
		if len(mixed.positive) != 2 {
			t.Fatalf("mixed positive terms = %+v, want 2 terms", mixed.positive)
		}

		// Numeric #828, negated -#828, invalid #foo!, double-hash ##heading, quoted "#tag",
		// and double-negated --#urgent stay plain text and never pin task numbers.
		for _, tc := range []struct {
			raw          string
			wantPositive int
			wantExcluded int
		}{
			{"#828", 1, 0},
			{"-#828", 0, 1},
			{"#foo!", 1, 0},
			{"##heading", 1, 0},
			{`"#tag"`, 1, 0},
			{"--#urgent", 0, 1},
		} {
			got := parseTaskSearch(tc.raw, today, loc, true)
			if len(got.includeTags) != 0 || len(got.excludeTags) != 0 {
				t.Fatalf("parseTaskSearch(%q) parsed tags +%v -%v, want none", tc.raw, got.includeTags, got.excludeTags)
			}
			if got.pinnedNumber != 0 {
				t.Fatalf("parseTaskSearch(%q) pinnedNumber = %d, want 0", tc.raw, got.pinnedNumber)
			}
			if len(got.positive) != tc.wantPositive || len(got.excluded) != tc.wantExcluded {
				t.Fatalf("parseTaskSearch(%q) terms = (+%d -%d), want (+%d -%d)",
					tc.raw, len(got.positive), len(got.excluded), tc.wantPositive, tc.wantExcluded)
			}
		}

		// anyTags (OR) combines with includeTags (AND) and excludeTags (NOT) in SQL conditions.
		combo := parseTaskSearch("#urgent -#archive", today, loc, true)
		combo.anyTags = []string{"personal", "work"}
		conds := combo.conditions("ws01", "2026-11-06T12:00:00.000000Z")
		var joined strings.Builder
		for _, c := range conds {
			joined.WriteString(c.sql)
			joined.WriteByte('\n')
		}
		sqlText := joined.String()
		if !strings.Contains(sqlText, "tp.path IN (?, ?)") || !strings.Contains(sqlText, "EXISTS (SELECT 1 FROM task_tag_paths tp WHERE tp.workspace_id = t.workspace_id AND tp.task_id = t.id AND tp.path = ?)") || !strings.Contains(sqlText, "NOT EXISTS (SELECT 1 FROM task_tag_paths tp WHERE tp.workspace_id = t.workspace_id AND tp.task_id = t.id AND tp.path = ?)") {
			t.Fatalf("unexpected combined tag SQL conditions:\n%s", sqlText)
		}
	})
}

func TestTaskDescriptionPlainText(t *testing.T) {
	t.Parallel()
	md := "# Boiler Notes\n\nCheck **pressure** with @Dana and #home.\nSee [[Trip Plan|Itinerary]] and [[T-12]].\n\n- Valve A\n- Valve B\n\n<script>alert(1)</script>"
	got := taskDescriptionPlainText(md)
	for _, want := range []string{"Boiler Notes", "pressure", "@Dana", "#home", "Itinerary", "T-12", "Valve A", "Valve B"} {
		if !strings.Contains(got, want) {
			t.Fatalf("plain text %q missing %q", got, want)
		}
	}
	for _, unwanted := range []string{"**", "[[", "]]", "<script>", "alert(1)"} {
		if strings.Contains(got, unwanted) {
			t.Fatalf("plain text %q should not contain %q", got, unwanted)
		}
	}
}
