package drive

import (
	"regexp"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

var invertedDriveFTSPlanRE = regexp.MustCompile(`VIRTUAL TABLE INDEX \d+:=`)

func assertDriveFTSQueryPlan(t *testing.T, store *db.Store, name, ftsTable, query string, args ...any) string {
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
	if !strings.Contains(plan, ftsTable+" VIRTUAL TABLE INDEX") {
		t.Errorf("%s plan did not scan %s via FTS5 virtual table index:\n%s", name, ftsTable, plan)
	}
	if invertedDriveFTSPlanRE.MatchString(plan) {
		t.Errorf("%s plan inverted into per-row FTS5 rowid probe:\n%s", name, plan)
	}
	if len(details) == 0 || !strings.HasPrefix(details[0], "SCAN "+ftsTable+" VIRTUAL TABLE INDEX") {
		t.Errorf("%s plan did not drive from %s as outer loop:\n%s", name, ftsTable, plan)
	}
	return plan
}

func TestNotesSearchFTSQueryPlans(t *testing.T) {
	t.Parallel()

	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir()})

	wsID := id.MustNew(id.PrefixUser)
	cursor := &searchCursor{
		rank:     -1.5,
		modified: 1700000000000000000,
		name:     "budget.md",
		id:       id.MustNew(id.PrefixItem),
	}

	cases := []struct {
		name              string
		opts              NoteSearchOptions
		exactFolders      []string
		propertiesEnabled bool
		sortBy            string
		after             *searchCursor
	}{
		{
			name:              "plain_text",
			opts:              NoteSearchOptions{Query: "quarterly roadmap"},
			propertiesEnabled: true,
			sortBy:            "relevance",
		},
		{
			name:              "plain_text_with_cursor",
			opts:              NoteSearchOptions{Query: "quarterly roadmap"},
			propertiesEnabled: true,
			sortBy:            "relevance",
			after:             cursor,
		},
		{
			name:              "plain_text_properties_disabled",
			opts:              NoteSearchOptions{Query: "quarterly roadmap"},
			propertiesEnabled: false,
			sortBy:            "newest",
		},
		{
			name:              "property_exists",
			opts:              NoteSearchOptions{Query: "status = draft"},
			propertiesEnabled: true,
			sortBy:            "relevance",
		},
		{
			name:              "property_exists_with_tag_and_folder",
			opts:              NoteSearchOptions{Query: "status = draft", Tags: []string{"work/q4"}, Folder: "Notes/Projects"},
			exactFolders:      []string{"Notes/Projects"},
			propertiesEnabled: true,
			sortBy:            "name",
			after:             cursor,
		},
		{
			name:              "text_with_tag_and_folder_filters",
			opts:              NoteSearchOptions{Query: "budget tag:finance -tag:archive folder:Work -folder:Old"},
			exactFolders:      []string{"Notes/Work"},
			propertiesEnabled: true,
			sortBy:            "relevance",
			after:             cursor,
		},
		{
			name:              "tag_filter_only",
			opts:              NoteSearchOptions{Tags: []string{"inbox"}},
			propertiesEnabled: true,
			sortBy:            "newest",
		},
		{
			name:              "multi_tag_or_with_typed_and",
			opts:              NoteSearchOptions{Query: "tag:urgent -tag:archived", Tags: []string{"work", "personal"}},
			propertiesEnabled: true,
			sortBy:            "relevance",
			after:             cursor,
		},
	}

	for _, tc := range cases {
		parsed, err := parseNoteSearch(tc.opts)
		if err != nil {
			t.Fatalf("%s parseNoteSearch: %v", tc.name, err)
		}
		parsed.includeExactFolders = append(parsed.includeExactFolders, tc.exactFolders...)

		fromWhere, baseArgs := buildNoteSearchFromWhere(wsID, parsed, tc.propertiesEnabled)
		assertDriveFTSQueryPlan(t, store, tc.name+"_count", "notes_fts", "SELECT count(*) "+fromWhere, baseArgs...)

		pageQuery, pageArgs := buildNoteSearchPageQuery(fromWhere, baseArgs, len(parsed.positiveTerms) > 0, tc.sortBy, 20000, tc.after, 20, tc.propertiesEnabled)
		assertDriveFTSQueryPlan(t, store, tc.name+"_page", "notes_fts", pageQuery, pageArgs...)
	}
}

func TestDriveSearchFTSQueryPlans(t *testing.T) {
	t.Parallel()

	store := dbtest.Open(t, db.OpenOptions{DataDir: t.TempDir()})

	wsID := id.MustNew(id.PrefixUser)
	wsToken := fts.WorkspaceToken(wsID)
	nowUnix := int64(1700000000)
	cursor := &searchCursor{
		rank:     -1.25,
		modified: 1700000000000000000,
		size:     4096,
		name:     "report.pdf",
		id:       id.MustNew(id.PrefixItem),
	}

	cases := []struct {
		name           string
		opts           SearchOptions
		exactFolders   []string
		sortBy         string
		after          *searchCursor
		expectTagPaths bool
	}{
		{
			name:   "normal_text",
			opts:   SearchOptions{Query: "quarterly report"},
			sortBy: "relevance",
		},
		{
			name:         "normal_text_with_filters_and_cursor",
			opts:         SearchOptions{Query: "report is:starred type:document ext:pdf folder:Work -folder:Archive"},
			exactFolders: []string{"Work/2026"},
			sortBy:       "relevance",
			after:        cursor,
		},
		{
			name:   "normal_filter_only",
			opts:   SearchOptions{Query: "is:starred type:file"},
			sortBy: "newest",
		},
		{
			name:           "tag_only_or_and_exclude",
			opts:           SearchOptions{Tags: []string{"work", "personal"}, Query: "#urgent -#archived"},
			sortBy:         "name",
			after:          cursor,
			expectTagPaths: true,
		},
		{
			name:           "text_with_tag_shorthand_and_repeatable_tags",
			opts:           SearchOptions{Tags: []string{"finance", "legal"}, Query: "quarterly #urgent -tag:draft"},
			sortBy:         "relevance",
			after:          cursor,
			expectTagPaths: true,
		},
		{
			name:   "trash_text",
			opts:   SearchOptions{Query: "quarterly report", InTrash: true},
			sortBy: "relevance",
		},
		{
			name:           "trash_tag_only",
			opts:           SearchOptions{Query: "in:trash #urgent -#archived"},
			sortBy:         "name",
			expectTagPaths: true,
		},
		{
			name:   "trash_text_with_filters_and_cursor",
			opts:   SearchOptions{Query: "report is:starred type:document ext:pdf folder:Work", InTrash: true, IncludeHidden: true},
			sortBy: "size",
			after:  cursor,
		},
		{
			name:   "trash_filter_only",
			opts:   SearchOptions{Query: "is:starred", InTrash: true},
			sortBy: "name",
		},
		{
			name:   "normal_text_exclude_note_folders",
			opts:   SearchOptions{Query: "quarterly report", ExcludeNoteFolders: true},
			sortBy: "relevance",
			after:  cursor,
		},
		{
			name:           "tag_and_text_exclude_note_folders",
			opts:           SearchOptions{Tags: []string{"finance"}, Query: "report #urgent", ExcludeNoteFolders: true},
			sortBy:         "relevance",
			after:          cursor,
			expectTagPaths: true,
		},
		{
			name:   "trash_text_exclude_note_folders",
			opts:   SearchOptions{Query: "quarterly report", InTrash: true, ExcludeNoteFolders: true},
			sortBy: "relevance",
			after:  cursor,
		},
	}

	for _, tc := range cases {
		parsed, err := parseSearchQuery(tc.opts)
		if err != nil {
			t.Fatalf("%s parseSearchQuery: %v", tc.name, err)
		}
		parsed.includeExactFolders = append(parsed.includeExactFolders, tc.exactFolders...)
		matchExpr := buildDriveFTSMatch(wsToken, parsed)

		fromWhere, baseArgs := buildDriveSearchFromWhere(wsID, matchExpr, parsed, nowUnix, true)
		countPlan := assertDriveFTSQueryPlan(t, store, tc.name+"_count", "drive_fts", "SELECT COUNT(*) "+fromWhere, baseArgs...)

		pageQuery, pageArgs := buildDriveSearchPageQuery(fromWhere, baseArgs, parsed, tc.sortBy, tc.after, 20, true)
		pagePlan := assertDriveFTSQueryPlan(t, store, tc.name+"_page", "drive_fts", pageQuery, pageArgs...)

		if tc.expectTagPaths {
			for label, plan := range map[string]string{"count": countPlan, "page": pagePlan} {
				if !strings.Contains(plan, "SEARCH tp USING PRIMARY KEY") &&
					!strings.Contains(plan, "SEARCH tp EXISTS USING PRIMARY KEY") &&
					!strings.Contains(plan, "SEARCH tp EXISTS USING COVERING INDEX drive_item_tag_paths_by_tag") {
					t.Errorf("%s_%s plan did not use primary key or covering index lookup on drive_item_tag_paths:\n%s", tc.name, label, plan)
				}
				if strings.Contains(plan, "SCAN tp") || strings.Contains(plan, "SCAN drive_item_tag_paths") {
					t.Errorf("%s_%s plan performed a full scan of drive_item_tag_paths:\n%s", tc.name, label, plan)
				}
			}
		}
	}
}
