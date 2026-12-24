package calendar

import (
	"regexp"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

var invertedCalendarFTSPlanRE = regexp.MustCompile(`VIRTUAL TABLE INDEX \d+:=`)

func assertCalendarFTSQueryPlan(t *testing.T, store *db.Store, name string, allowCalendarLookupFirst bool, query string, args ...any) {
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
	if !strings.Contains(plan, "calendar_fts VIRTUAL TABLE INDEX") {
		t.Errorf("%s plan did not scan calendar_fts via FTS5 virtual table index:\n%s", name, plan)
	}
	if invertedCalendarFTSPlanRE.MatchString(plan) {
		t.Errorf("%s plan inverted into per-row FTS5 rowid probe:\n%s", name, plan)
	}
	ftsFirst := len(details) > 0 && strings.HasPrefix(details[0], "SCAN calendar_fts VIRTUAL TABLE INDEX")
	calendarPKThenFTS := allowCalendarLookupFirst &&
		len(details) > 1 &&
		strings.HasPrefix(details[0], "SEARCH c USING ") &&
		strings.Contains(details[0], "(workspace_id=? AND id=?)") &&
		strings.HasPrefix(details[1], "SCAN calendar_fts VIRTUAL TABLE INDEX")
	if !ftsFirst && !calendarPKThenFTS {
		t.Errorf("%s plan placed an unexpected outer loop before calendar_fts:\n%s", name, plan)
	}
}

func TestCalendarSearchFTSQueryPlans(t *testing.T) {
	t.Parallel()

	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir()})

	wsID := id.MustNew(id.PrefixUser)
	calID := id.MustNew(id.PrefixCalendar)
	cursorID := id.MustNew(id.PrefixEvent)
	wsToken := fts.WorkspaceToken(wsID)

	window, err := NewOccurrenceWindow("2026-12-01", "2026-12-31", "UTC")
	if err != nil {
		t.Fatalf("NewOccurrenceWindow: %v", err)
	}

	textMatch := fts.Match(
		wsToken,
		"{summary location attendees description}",
		[]fts.Term{{Tokens: []string{"standup"}}},
		nil,
	)
	filterOnlyMatch := fts.Match(
		wsToken,
		"{summary location attendees description}",
		nil,
		nil,
	)

	cases := []struct {
		name       string
		match      string
		calendarID string
		hasTerms   bool
		window     *OccurrenceWindow
		hasCursor  bool
	}{
		{name: "plain_text", match: textMatch, hasTerms: true},
		{name: "plain_text_with_cursor", match: textMatch, hasTerms: true, hasCursor: true},
		{name: "calendar_filter_text", match: textMatch, calendarID: calID, hasTerms: true},
		{name: "calendar_filter_only", match: filterOnlyMatch, calendarID: calID, hasTerms: false},
		{name: "date_window_text", match: textMatch, hasTerms: true, window: &window},
		{name: "calendar_filter_and_date_window_with_cursor", match: textMatch, calendarID: calID, hasTerms: true, window: &window, hasCursor: true},
		{name: "date_window_filter_only", match: filterOnlyMatch, hasTerms: false, window: &window},
	}

	for _, tc := range cases {
		query, args := buildCalendarSearchQuery(wsID, tc.match, tc.calendarID, tc.hasTerms, false, "", tc.window, tc.hasCursor, -1.5, cursorID, "", 20)
		assertCalendarFTSQueryPlan(t, store, tc.name, tc.calendarID != "", query, args...)
	}
}
