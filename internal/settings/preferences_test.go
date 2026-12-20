package settings

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/virtualdav"
)

func TestThemeValidationMatchesOpenAPIEnum(t *testing.T) {
	t.Parallel()

	wantThemes := []string{
		"graphite", "cobalt", "crimson", "stone", "evergreen", "tokyo-night", "catppuccin", "nordic",
		"starship", "retro-82", "lumon", "jade-horse", "hackerman", "ethereal",
	}

	field, ok := reflect.TypeOf(PreferencePatch{}).FieldByName("Theme")
	if !ok {
		t.Fatal("PreferencePatch.Theme field not found")
	}
	enumTag := field.Tag.Get("enum")
	enumValues := strings.Split(enumTag, ",")
	if len(enumValues) != len(wantThemes) {
		t.Fatalf("PreferencePatch.Theme enum has %d values (%q), want %d", len(enumValues), enumTag, len(wantThemes))
	}
	for i, want := range wantThemes {
		if enumValues[i] != want {
			t.Errorf("enum[%d] = %q, want %q", i, enumValues[i], want)
		}
		if !isValidTheme(want) {
			t.Errorf("isValidTheme(%q) = false, want true", want)
		}
	}

	for _, bad := range []string{"", "nord", "nordic-frost", "catppuccin-latte", "retro82", "unknown"} {
		if isValidTheme(bad) {
			t.Errorf("isValidTheme(%q) = true, want false", bad)
		}
	}
}

type prefTestEnv struct {
	store *db.Store
	svc   *Service
	clock *clock.FakeClock
}

func newPrefTestEnv(t *testing.T) *prefTestEnv {
	t.Helper()
	ctx := t.Context()
	dataDir := t.TempDir()
	fc := clock.NewFake(time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC))

	cfg, err := config.Resolve(config.Input{Env: map[string]string{
		"OUTPOST_DATA_DIR":   dataDir,
		"OUTPOST_PUBLIC_URL": "https://outpost.example.test",
		"OUTPOST_MASTER_KEY": base64.StdEncoding.EncodeToString([]byte("0123456789abcdef0123456789abcdef")),
	}})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	store := dbtest.Open(t, db.OpenOptions{DataDir: dataDir, Clock: fc})
	ring, err := crypto.LoadKeyRingWithAutoGenerate(cfg.MasterKey, cfg.MasterKeyFile, cfg.DataDir, true)
	if err != nil {
		t.Fatalf("LoadKeyRingWithAutoGenerate: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, fc)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)
	if err := cryptoSvc.EnsureInstanceDEK(ctx); err != nil {
		t.Fatalf("EnsureInstanceDEK: %v", err)
	}
	svc, err := NewService(Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Clock:             fc,
		Config:            func() *config.Config { return cfg },
		AuthorizeMutation: func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error { return nil },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	return &prefTestEnv{store: store, svc: svc, clock: fc}
}

func (e *prefTestEnv) createWorkspace(t *testing.T, slug string) *authctx.Principal {
	t.Helper()
	ctx := t.Context()
	now := db.FormatTime(e.clock.Now().UTC())
	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_" + slug
	if _, err := e.store.Writer().ExecContext(ctx, `
		INSERT INTO users (id, email, username, display_name, status, storage_slug, created_at, updated_at)
		VALUES (?, ?, ?, ?, 'active', ?, ?, ?)`,
		userID, slug+"@example.test", slug, slug, slug, now, now,
	); err != nil {
		t.Fatalf("insert user %s: %v", slug, err)
	}
	if _, err := e.store.Writer().ExecContext(ctx, `
		INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`,
		wsID, userID, now,
	); err != nil {
		t.Fatalf("insert workspace %s: %v", slug, err)
	}
	return &authctx.Principal{UserID: userID, WorkspaceID: wsID, AuthKind: authctx.AuthKindSession}
}

func (e *prefTestEnv) insertTaskColumn(t *testing.T, workspaceID, name, role, pos string) string {
	t.Helper()
	now := db.FormatTime(e.clock.Now().UTC())
	colID := id.MustNew(id.PrefixTaskColumn)
	if err := e.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.InsertTaskColumn(ctx, sqlcgen.InsertTaskColumnParams{
			ID:          colID,
			WorkspaceID: workspaceID,
			Name:        name,
			Role:        role,
			Position:    pos,
			CreatedAt:   now,
			UpdatedAt:   now,
		})
		return err
	}); err != nil {
		t.Fatalf("InsertTaskColumn: %v", err)
	}
	return colID
}

func (e *prefTestEnv) saveRawPreferences(t *testing.T, workspaceID, document string, revision int64) {
	t.Helper()
	now := db.FormatTime(e.clock.Now().UTC())
	if err := e.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.SavePreferences(ctx, sqlcgen.SavePreferencesParams{
			WorkspaceID: workspaceID,
			Document:    document,
			Revision:    revision,
			UpdatedAt:   now,
		})
	}); err != nil {
		t.Fatalf("SavePreferences(%s): %v", workspaceID, err)
	}
}

func TestTasksAndTwoLevelCalendarPreferenceDefaults(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	env := newPrefTestEnv(t)
	alice := env.createWorkspace(t, "alice")

	prefs, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences: %v", err)
	}

	if !prefs.CalendarBirthdaysEnabled || !prefs.CalendarBirthdaysVisible || !prefs.CalendarBirthdaysDAVExposed {
		t.Errorf("Birthdays defaults = (enabled=%v, visible=%v, dav=%v), want (true, true, true)",
			prefs.CalendarBirthdaysEnabled, prefs.CalendarBirthdaysVisible, prefs.CalendarBirthdaysDAVExposed)
	}
	if !prefs.CalendarTasksEnabled || !prefs.CalendarTasksVisible || !prefs.CalendarTasksDAVExposed {
		t.Errorf("Tasks calendar defaults = (enabled=%v, visible=%v, dav=%v), want (true, true, true)",
			prefs.CalendarTasksEnabled, prefs.CalendarTasksVisible, prefs.CalendarTasksDAVExposed)
	}
	if prefs.TasksAutoArchive != "2w" {
		t.Errorf("TasksAutoArchive = %q, want 2w", prefs.TasksAutoArchive)
	}
	if prefs.TasksDefaultTimedReminder != "at_time" {
		t.Errorf("TasksDefaultTimedReminder = %q, want at_time", prefs.TasksDefaultTimedReminder)
	}
	if prefs.TasksDefaultDateReminder != "none" {
		t.Errorf("TasksDefaultDateReminder = %q, want none", prefs.TasksDefaultDateReminder)
	}
	if prefs.TasksDateReminderTime != "09:00" {
		t.Errorf("TasksDateReminderTime = %q, want 09:00", prefs.TasksDateReminderTime)
	}
	if !prefs.TasksFloatShown {
		t.Errorf("TasksFloatShown = false, want true")
	}
	if prefs.TasksFloatSource != "today" {
		t.Errorf("TasksFloatSource = %q, want today", prefs.TasksFloatSource)
	}
	if prefs.TasksDesktopNotifications {
		t.Errorf("TasksDesktopNotifications = true, want false")
	}
	if prefs.BadgeMode != "dot" {
		t.Errorf("BadgeMode = %q, want dot", prefs.BadgeMode)
	}
	if prefs.MailBadgeMode != "dot" {
		t.Errorf("MailBadgeMode = %q, want dot", prefs.MailBadgeMode)
	}
	if prefs.TasksBadgeMode != "dot" {
		t.Errorf("TasksBadgeMode = %q, want dot", prefs.TasksBadgeMode)
	}
	if prefs.WorkbenchTaskScope != "columns" {
		t.Errorf("WorkbenchTaskScope = %q, want columns", prefs.WorkbenchTaskScope)
	}
	if prefs.WorkbenchTaskColumns == nil || len(prefs.WorkbenchTaskColumns) != 0 {
		t.Errorf("WorkbenchTaskColumns = %#v, want empty non-nil slice", prefs.WorkbenchTaskColumns)
	}
	if prefs.WorkbenchTaskTags == nil || len(prefs.WorkbenchTaskTags) != 0 {
		t.Errorf("WorkbenchTaskTags = %#v, want empty non-nil slice", prefs.WorkbenchTaskTags)
	}
}

func TestLegacyBirthdaysHiddenMigrationOnReadAndSave(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	env := newPrefTestEnv(t)
	alice := env.createWorkspace(t, "alice-hidden")
	bob := env.createWorkspace(t, "bob-shown")
	carol := env.createWorkspace(t, "carol-explicit")

	// Legacy JSON with calendar_birthdays_hidden: true and no new fields.
	env.saveRawPreferences(t, alice.WorkspaceID, `{"theme":"cobalt","calendar_birthdays_hidden":true}`, 3)

	// Read migrates calendar_birthdays_hidden: true -> enabled: true, visible: false without writing to DB.
	got, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(alice): %v", err)
	}
	if got.Theme != "cobalt" {
		t.Errorf("Theme = %q, want cobalt", got.Theme)
	}
	if !got.CalendarBirthdaysEnabled || got.CalendarBirthdaysVisible {
		t.Errorf("alice Birthdays = (enabled=%v, visible=%v), want (true, false)", got.CalendarBirthdaysEnabled, got.CalendarBirthdaysVisible)
	}
	if !got.CalendarTasksEnabled || !got.CalendarTasksVisible {
		t.Errorf("alice Tasks calendar = (enabled=%v, visible=%v), want (true, true)", got.CalendarTasksEnabled, got.CalendarTasksVisible)
	}
	if got.TasksAutoArchive != "2w" || got.TasksFloatSource != "today" || !got.TasksFloatShown {
		t.Errorf("alice Tasks defaults lost on legacy read: %+v", got)
	}
	if got.ETag != preferenceETag(3) {
		t.Errorf("ETag = %q, want %q", got.ETag, preferenceETag(3))
	}

	// Confirm read did not mutate the database row.
	rawRow, err := env.store.Queries().GetPreferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("GetPreferences(alice): %v", err)
	}
	if rawRow.Revision != 3 || !strings.Contains(rawRow.Document, "calendar_birthdays_hidden") {
		t.Fatalf("read mutated stored preferences row: rev=%d doc=%s", rawRow.Revision, rawRow.Document)
	}

	// Unrelated PATCH persists the migrated two-level fields and drops calendar_birthdays_hidden.
	mode := "dark"
	saved, err := env.svc.UpdatePreferences(ctx, alice, got.ETag, PreferencePatch{Mode: &mode}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences(alice): %v", err)
	}
	if !saved.CalendarBirthdaysEnabled || saved.CalendarBirthdaysVisible {
		t.Errorf("saved alice Birthdays = (enabled=%v, visible=%v), want (true, false)", saved.CalendarBirthdaysEnabled, saved.CalendarBirthdaysVisible)
	}
	savedRow, err := env.store.Queries().GetPreferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("GetPreferences(alice after save): %v", err)
	}
	var doc map[string]any
	if err := json.Unmarshal([]byte(savedRow.Document), &doc); err != nil {
		t.Fatalf("unmarshal saved document: %v", err)
	}
	if _, hasLegacy := doc["calendar_birthdays_hidden"]; hasLegacy {
		t.Errorf("saved document still contains legacy calendar_birthdays_hidden: %s", savedRow.Document)
	}
	if doc["calendar_birthdays_enabled"] != true || doc["calendar_birthdays_visible"] != false {
		t.Errorf("saved document Birthdays fields = (%v, %v), want (true, false)", doc["calendar_birthdays_enabled"], doc["calendar_birthdays_visible"])
	}

	// Legacy JSON with calendar_birthdays_hidden: false keeps both enabled & visible true.
	env.saveRawPreferences(t, bob.WorkspaceID, `{"calendar_birthdays_hidden":false}`, 1)
	bobPrefs, err := env.svc.Preferences(ctx, bob.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(bob): %v", err)
	}
	if !bobPrefs.CalendarBirthdaysEnabled || !bobPrefs.CalendarBirthdaysVisible {
		t.Errorf("bob Birthdays = (enabled=%v, visible=%v), want (true, true)", bobPrefs.CalendarBirthdaysEnabled, bobPrefs.CalendarBirthdaysVisible)
	}

	// Explicit calendar_birthdays_visible wins over stale calendar_birthdays_hidden if both appear.
	env.saveRawPreferences(t, carol.WorkspaceID, `{"calendar_birthdays_hidden":true,"calendar_birthdays_enabled":false,"calendar_birthdays_visible":true}`, 2)
	carolPrefs, err := env.svc.Preferences(ctx, carol.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(carol): %v", err)
	}
	if carolPrefs.CalendarBirthdaysEnabled || !carolPrefs.CalendarBirthdaysVisible {
		t.Errorf("carol Birthdays = (enabled=%v, visible=%v), want (false, true)", carolPrefs.CalendarBirthdaysEnabled, carolPrefs.CalendarBirthdaysVisible)
	}
}

func TestTasksPreferencesValidationAndFloatSource(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	env := newPrefTestEnv(t)
	alice := env.createWorkspace(t, "alice-val")
	bob := env.createWorkspace(t, "bob-val")

	aliceCol := env.insertTaskColumn(t, alice.WorkspaceID, "To Do", "", "b")
	bobCol := env.insertTaskColumn(t, bob.WorkspaceID, "Bob Col", "", "b")

	strPtr := func(s string) *string { return &s }
	boolPtr := func(b bool) *bool { return &b }

	// Valid updates including falsy overrides persist cleanly.
	updated, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{
		CalendarBirthdaysEnabled:  boolPtr(false),
		CalendarBirthdaysVisible:  boolPtr(false),
		CalendarTasksEnabled:      boolPtr(false),
		CalendarTasksVisible:      boolPtr(false),
		TasksAutoArchive:          strPtr("1m"),
		TasksDefaultTimedReminder: strPtr("15m"),
		TasksDefaultDateReminder:  strPtr("day_before"),
		TasksDateReminderTime:     strPtr("08:30"),
		TasksFloatShown:           boolPtr(false),
		TasksFloatSource:          strPtr(aliceCol),
		TasksDesktopNotifications: boolPtr(true),
		TasksBadgeMode:            strPtr("count"),
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences valid patch: %v", err)
	}
	if updated.CalendarBirthdaysEnabled || updated.CalendarBirthdaysVisible ||
		updated.CalendarTasksEnabled || updated.CalendarTasksVisible ||
		updated.TasksAutoArchive != "1m" ||
		updated.TasksDefaultTimedReminder != "15m" ||
		updated.TasksDefaultDateReminder != "day_before" ||
		updated.TasksDateReminderTime != "08:30" ||
		updated.TasksFloatShown ||
		updated.TasksFloatSource != aliceCol ||
		!updated.TasksDesktopNotifications ||
		updated.BadgeMode != "count" ||
		updated.MailBadgeMode != "count" ||
		updated.TasksBadgeMode != "count" {
		t.Fatalf("unexpected updated preferences: %+v", updated)
	}

	// Re-reading preserves false overrides (must not reset to true defaults).
	reloaded, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences reload: %v", err)
	}
	if reloaded.CalendarBirthdaysEnabled || reloaded.CalendarBirthdaysVisible ||
		reloaded.CalendarTasksEnabled || reloaded.CalendarTasksVisible ||
		reloaded.TasksFloatShown {
		t.Fatalf("false overrides reverted to true on reload: %+v", reloaded)
	}

	// Deleting the Column saved as tasks_float_source falls back to "today" on read without bumping ETag.
	if _, err := env.store.Writer().ExecContext(ctx, `DELETE FROM task_columns WHERE workspace_id = ? AND id = ?`, alice.WorkspaceID, aliceCol); err != nil {
		t.Fatalf("delete alice column: %v", err)
	}
	afterDelete, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences after column delete: %v", err)
	}
	if afterDelete.TasksFloatSource != "today" {
		t.Errorf("TasksFloatSource after column delete = %q, want today", afterDelete.TasksFloatSource)
	}
	if afterDelete.ETag != reloaded.ETag {
		t.Errorf("ETag changed on deleted-column fallback read: got %q, want %q", afterDelete.ETag, reloaded.ETag)
	}

	// Built-in float sources (today, upcoming, inbox) are accepted.
	for _, src := range []string{"today", "upcoming", "inbox"} {
		got, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{TasksFloatSource: strPtr(src)}, nil)
		if err != nil {
			t.Fatalf("TasksFloatSource=%q failed: %v", src, err)
		}
		if got.TasksFloatSource != src {
			t.Errorf("TasksFloatSource = %q, want %q", got.TasksFloatSource, src)
		}
	}

	// Foreign Workspace Column ID and unknown col_ ID return ErrNotFound.
	for _, colID := range []string{bobCol, "col_nonexistent"} {
		if _, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{TasksFloatSource: strPtr(colID)}, nil); !errors.Is(err, ErrNotFound) {
			t.Errorf("TasksFloatSource=%q err = %v, want ErrNotFound", colID, err)
		}
	}

	// Invalid enum / time / float source values return ErrValidation.
	invalidPatches := map[string]PreferencePatch{
		"bad auto archive":       {TasksAutoArchive: strPtr("3w")},
		"bad timed reminder":     {TasksDefaultTimedReminder: strPtr("10m")},
		"bad date reminder":      {TasksDefaultDateReminder: strPtr("at_time")},
		"short time":             {TasksDateReminderTime: strPtr("9:00")},
		"24:00 time":             {TasksDateReminderTime: strPtr("24:00")},
		"bad minute":             {TasksDateReminderTime: strPtr("09:60")},
		"space hour":             {TasksDateReminderTime: strPtr(" 9:00")},
		"empty time":             {TasksDateReminderTime: strPtr("")},
		"bad float source":       {TasksFloatSource: strPtr("archive")},
		"empty float source":     {TasksFloatSource: strPtr("")},
		"task id float source":   {TasksFloatSource: strPtr(id.MustNew(id.PrefixTask))},
		"bad badge mode":         {TasksBadgeMode: strPtr("number")},
		"bad unified badge mode": {BadgeMode: strPtr("number")},
		"bad mail badge mode":    {MailBadgeMode: strPtr("number")},
	}
	for name, patch := range invalidPatches {
		t.Run(name, func(t *testing.T) {
			if _, err := env.svc.UpdatePreferences(ctx, alice, "", patch, nil); !errors.Is(err, ErrValidation) {
				t.Errorf("%s: err = %v, want ErrValidation", name, err)
			}
		})
	}
}

func (e *prefTestEnv) insertNoteFixture(t *testing.T, workspaceID, relPath, name, kind string, registerFolder bool) string {
	t.Helper()
	ctx := t.Context()
	itemID := id.MustNew(id.PrefixItem)
	now := e.clock.Now().UTC().UnixNano()
	if _, err := e.store.Writer().ExecContext(ctx, `
		INSERT INTO drive_items (id, workspace_id, parent_id, rel_path, name, kind, size_bytes, modified_ns, classification, missing_since)
		VALUES (?, ?, '', ?, ?, ?, 0, ?, 'visible', 0)`,
		itemID, workspaceID, relPath, name, kind, now,
	); err != nil {
		t.Fatalf("insert drive_item %s: %v", relPath, err)
	}
	if registerFolder {
		if _, err := e.store.Writer().ExecContext(ctx, `
			INSERT INTO note_folders (workspace_id, item_id, position) VALUES (?, ?, 0)`,
			workspaceID, itemID,
		); err != nil {
			t.Fatalf("insert note_folder %s: %v", relPath, err)
		}
	}
	return itemID
}

func TestWorkbenchPreferencesValidationLegacyFallbackAndPruning(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	env := newPrefTestEnv(t)
	alice := env.createWorkspace(t, "alice-wb")
	bob := env.createWorkspace(t, "bob-wb")

	colA := env.insertTaskColumn(t, alice.WorkspaceID, "Inbox", "inbox", "a")
	colB := env.insertTaskColumn(t, alice.WorkspaceID, "To Do", "", "b")
	colC := env.insertTaskColumn(t, alice.WorkspaceID, "In Progress", "", "c")
	bobCol := env.insertTaskColumn(t, bob.WorkspaceID, "Bob Inbox", "inbox", "a")

	strPtr := func(s string) *string { return &s }

	// Valid Workbench scope, columns (deduplicated preserving order), and tags (normalized & deduplicated).
	updated, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{
		WorkbenchTaskScope:   strPtr("upcoming"),
		WorkbenchTaskColumns: []string{colB, colA, colB},
		WorkbenchTaskTags:    []string{"#Work", "Project/Alpha", "WORK", " #urgent "},
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences valid workbench patch: %v", err)
	}
	if updated.WorkbenchTaskScope != "upcoming" {
		t.Errorf("WorkbenchTaskScope = %q, want upcoming", updated.WorkbenchTaskScope)
	}
	if !slices.Equal(updated.WorkbenchTaskColumns, []string{colB, colA}) {
		t.Errorf("WorkbenchTaskColumns = %v, want [%s %s]", updated.WorkbenchTaskColumns, colB, colA)
	}
	if !slices.Equal(updated.WorkbenchTaskTags, []string{"work", "project/alpha", "urgent"}) {
		t.Errorf("WorkbenchTaskTags = %v, want [work project/alpha urgent]", updated.WorkbenchTaskTags)
	}

	// Omitting slice fields leaves them unchanged.
	unchanged, err := env.svc.UpdatePreferences(ctx, alice, updated.ETag, PreferencePatch{
		WorkbenchTaskScope: strPtr("columns"),
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences scope only: %v", err)
	}
	if unchanged.WorkbenchTaskScope != "columns" ||
		!slices.Equal(unchanged.WorkbenchTaskColumns, []string{colB, colA}) ||
		!slices.Equal(unchanged.WorkbenchTaskTags, []string{"work", "project/alpha", "urgent"}) {
		t.Fatalf("omitted workbench slices were altered: %+v", unchanged)
	}

	// Deleting a saved column prunes it on read without bumping ETag.
	if _, err := env.store.Writer().ExecContext(ctx, `DELETE FROM task_columns WHERE workspace_id = ? AND id = ?`, alice.WorkspaceID, colB); err != nil {
		t.Fatalf("delete colB: %v", err)
	}
	pruned, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences after column delete: %v", err)
	}
	if !slices.Equal(pruned.WorkbenchTaskColumns, []string{colA}) {
		t.Errorf("pruned WorkbenchTaskColumns = %v, want [%s]", pruned.WorkbenchTaskColumns, colA)
	}
	if pruned.ETag != unchanged.ETag {
		t.Errorf("pruning read bumped ETag: got %q, want %q", pruned.ETag, unchanged.ETag)
	}

	// Deleting all remaining saved columns prunes to an empty non-nil slice.
	if _, err := env.store.Writer().ExecContext(ctx, `DELETE FROM task_columns WHERE workspace_id = ? AND id = ?`, alice.WorkspaceID, colA); err != nil {
		t.Fatalf("delete colA: %v", err)
	}
	allPruned, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences after deleting all saved columns: %v", err)
	}
	if allPruned.WorkbenchTaskColumns == nil || len(allPruned.WorkbenchTaskColumns) != 0 {
		t.Errorf("all-pruned WorkbenchTaskColumns = %#v, want empty non-nil slice", allPruned.WorkbenchTaskColumns)
	}

	// Passing empty slices clears both columns and tags.
	cleared, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{
		WorkbenchTaskColumns: []string{colC},
		WorkbenchTaskTags:    []string{"alpha"},
	}, nil)
	if err != nil {
		t.Fatalf("set colC + alpha: %v", err)
	}
	if !slices.Equal(cleared.WorkbenchTaskColumns, []string{colC}) || !slices.Equal(cleared.WorkbenchTaskTags, []string{"alpha"}) {
		t.Fatalf("unexpected pre-clear prefs: %+v", cleared)
	}
	cleared, err = env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{
		WorkbenchTaskColumns: []string{},
		WorkbenchTaskTags:    []string{},
	}, nil)
	if err != nil {
		t.Fatalf("clear workbench slices: %v", err)
	}
	if cleared.WorkbenchTaskColumns == nil || len(cleared.WorkbenchTaskColumns) != 0 ||
		cleared.WorkbenchTaskTags == nil || len(cleared.WorkbenchTaskTags) != 0 {
		t.Fatalf("empty slices did not clear cleanly: %+v", cleared)
	}

	// Foreign and nonexistent column IDs return ErrNotFound.
	for _, badCols := range [][]string{{bobCol}, {colC, bobCol}, {"col_nonexistent"}} {
		if _, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{WorkbenchTaskColumns: badCols}, nil); !errors.Is(err, ErrNotFound) {
			t.Errorf("WorkbenchTaskColumns=%v err = %v, want ErrNotFound", badCols, err)
		}
	}

	// Validation errors return ErrValidation.
	tooManyTags := make([]string, maxWorkbenchTaskTags+1)
	for i := range tooManyTags {
		tooManyTags[i] = "tag_" + string(rune('a'+(i%26))) + string(rune('0'+(i/26)))
	}
	invalidPatches := map[string]PreferencePatch{
		"bad scope":            {WorkbenchTaskScope: strPtr("inbox")},
		"empty scope":          {WorkbenchTaskScope: strPtr("")},
		"non-col column id":    {WorkbenchTaskColumns: []string{"today"}},
		"empty column id":      {WorkbenchTaskColumns: []string{""}},
		"task id as column":    {WorkbenchTaskColumns: []string{id.MustNew(id.PrefixTask)}},
		"too many tags":        {WorkbenchTaskTags: tooManyTags},
		"empty tag":            {WorkbenchTaskTags: []string{""}},
		"hash only tag":        {WorkbenchTaskTags: []string{"#"}},
		"numeric only tag":     {WorkbenchTaskTags: []string{"12345"}},
		"whitespace in tag":    {WorkbenchTaskTags: []string{"bad tag"}},
		"empty nested segment": {WorkbenchTaskTags: []string{"work//alpha"}},
	}
	for name, patch := range invalidPatches {
		t.Run(name, func(t *testing.T) {
			if _, err := env.svc.UpdatePreferences(ctx, alice, "", patch, nil); !errors.Is(err, ErrValidation) {
				t.Errorf("%s: err = %v, want ErrValidation", name, err)
			}
		})
	}

	// Legacy tasks_float_source fallback when workbench_task_scope is unset.
	// Legacy Preferences always serialized tasks_float_source:"today" by default, so
	// only an explicit non-default "upcoming" carries over while "today" lands on "columns".
	legacyCases := []struct {
		slug      string
		doc       string
		wantScope string
	}{
		{"legacy-today-default", `{"tasks_float_source":"today"}`, "columns"},
		{"legacy-upcoming", `{"tasks_float_source":"upcoming"}`, "upcoming"},
		{"legacy-inbox", `{"tasks_float_source":"inbox"}`, "columns"},
		{"legacy-col", `{"tasks_float_source":"col_0123456789"}`, "columns"},
		{"legacy-none", `{"theme":"nordic"}`, "columns"},
		{"explicit-columns", `{"tasks_float_source":"upcoming","workbench_task_scope":"columns"}`, "columns"},
		{"explicit-today", `{"tasks_float_source":"today","workbench_task_scope":"today"}`, "today"},
		{"explicit-upcoming", `{"tasks_float_source":"today","workbench_task_scope":"upcoming"}`, "upcoming"},
	}
	for _, tc := range legacyCases {
		t.Run(tc.slug, func(t *testing.T) {
			ws := env.createWorkspace(t, tc.slug)
			env.saveRawPreferences(t, ws.WorkspaceID, tc.doc, 4)
			got, err := env.svc.Preferences(ctx, ws.WorkspaceID)
			if err != nil {
				t.Fatalf("Preferences(%s): %v", tc.slug, err)
			}
			if got.WorkbenchTaskScope != tc.wantScope {
				t.Errorf("%s: WorkbenchTaskScope = %q, want %q", tc.slug, got.WorkbenchTaskScope, tc.wantScope)
			}
			if got.ETag != preferenceETag(4) {
				t.Errorf("%s: ETag = %q, want %q", tc.slug, got.ETag, preferenceETag(4))
			}
			if got.WorkbenchTaskColumns == nil || got.WorkbenchTaskTags == nil {
				t.Errorf("%s: nil slice on legacy read: cols=%#v tags=%#v", tc.slug, got.WorkbenchTaskColumns, got.WorkbenchTaskTags)
			}
		})
	}
}

func TestVirtualDAVExposurePreferencesRotateTokenEpoch(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	env := newPrefTestEnv(t)
	alice := env.createWorkspace(t, "alice-vdav")

	boolPtr := func(b bool) *bool { return &b }
	strPtr := func(s string) *string { return &s }

	readState := func(kind string) virtualdav.State {
		t.Helper()
		var st virtualdav.State
		if err := env.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			st, err = virtualdav.ReadStateTx(ctx, q, alice.WorkspaceID, kind)
			return err
		}); err != nil {
			t.Fatalf("ReadStateTx(%s): %v", kind, err)
		}
		return st
	}

	if b := readState(virtualdav.KindBirthdays); b.TokenEpoch != 1 || b.Revision != 0 {
		t.Fatalf("initial birthdays state = %+v, want epoch=1 rev=0", b)
	}

	// Unrelated preference patch must not rotate either virtual collection.
	if _, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{Mode: strPtr("dark")}, nil); err != nil {
		t.Fatalf("unrelated patch: %v", err)
	}
	if b := readState(virtualdav.KindBirthdays); b.TokenEpoch != 1 || b.Revision != 0 {
		t.Fatalf("unrelated patch moved birthdays state: %+v", b)
	}
	if ts := readState(virtualdav.KindTasks); ts.TokenEpoch != 1 || ts.Revision != 0 {
		t.Fatalf("unrelated patch moved tasks state: %+v", ts)
	}

	// Toggling calendar_birthdays_dav_exposed rotates birthdays epoch only.
	updated, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{CalendarBirthdaysDAVExposed: boolPtr(false)}, nil)
	if err != nil {
		t.Fatalf("disable birthdays dav: %v", err)
	}
	if updated.CalendarBirthdaysDAVExposed {
		t.Fatal("CalendarBirthdaysDAVExposed stayed true")
	}
	if b := readState(virtualdav.KindBirthdays); b.TokenEpoch != 2 || b.Revision != 1 {
		t.Fatalf("birthdays after dav toggle = %+v, want epoch=2 rev=1", b)
	}
	if ts := readState(virtualdav.KindTasks); ts.TokenEpoch != 1 || ts.Revision != 0 {
		t.Fatalf("birthdays toggle rotated tasks: %+v", ts)
	}

	// Re-applying same value does not rotate again.
	if _, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{CalendarBirthdaysDAVExposed: boolPtr(false)}, nil); err != nil {
		t.Fatalf("repeat birthdays dav false: %v", err)
	}
	if b := readState(virtualdav.KindBirthdays); b.TokenEpoch != 2 {
		t.Fatalf("no-op patch rotated birthdays: %+v", b)
	}

	// Toggling calendar_birthdays_enabled rotates birthdays again.
	if _, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{CalendarBirthdaysEnabled: boolPtr(false)}, nil); err != nil {
		t.Fatalf("disable birthdays enabled: %v", err)
	}
	if b := readState(virtualdav.KindBirthdays); b.TokenEpoch != 3 {
		t.Fatalf("birthdays after enabled toggle = %+v, want epoch=3", b)
	}

	// Toggling calendar_tasks_dav_exposed, calendar_tasks_enabled, and calendar_timezone rotates tasks.
	if _, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{CalendarTasksDAVExposed: boolPtr(false)}, nil); err != nil {
		t.Fatalf("disable tasks dav: %v", err)
	}
	if ts := readState(virtualdav.KindTasks); ts.TokenEpoch != 2 {
		t.Fatalf("tasks after dav toggle = %+v, want epoch=2", ts)
	}
	if _, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{CalendarTasksEnabled: boolPtr(false)}, nil); err != nil {
		t.Fatalf("disable tasks enabled: %v", err)
	}
	if ts := readState(virtualdav.KindTasks); ts.TokenEpoch != 3 {
		t.Fatalf("tasks after enabled toggle = %+v, want epoch=3", ts)
	}
	if _, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{CalendarTimezone: strPtr("America/Los_Angeles")}, nil); err != nil {
		t.Fatalf("change timezone: %v", err)
	}
	if ts := readState(virtualdav.KindTasks); ts.TokenEpoch != 4 {
		t.Fatalf("tasks after timezone change = %+v, want epoch=4", ts)
	}
}

func TestUnifiedBadgeModeDefaultsUpgradeAndSync(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	env := newPrefTestEnv(t)
	strPtr := func(s string) *string { return &s }

	// 1. Brand-new Workspace with no saved row defaults to "dot" across all three fields.
	fresh := env.createWorkspace(t, "fresh-badge")
	gotFresh, err := env.svc.Preferences(ctx, fresh.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(fresh): %v", err)
	}
	if gotFresh.BadgeMode != "dot" || gotFresh.MailBadgeMode != "dot" || gotFresh.TasksBadgeMode != "dot" {
		t.Fatalf("fresh badge modes = (%q, %q, %q), want (dot, dot, dot)", gotFresh.BadgeMode, gotFresh.MailBadgeMode, gotFresh.TasksBadgeMode)
	}

	// 2. Explicit upgrade rules when loading existing rows.
	readCases := []struct {
		slug string
		doc  string
		want string
	}{
		{"legacy-both-count", `{"mail_badge_mode":"count","tasks_badge_mode":"count"}`, "count"},
		{"legacy-mail-wins-over-tasks", `{"mail_badge_mode":"off","tasks_badge_mode":"count"}`, "off"},
		{"legacy-tasks-fallback", `{"tasks_badge_mode":"count"}`, "count"},
		{"legacy-neither-present", `{"theme":"cobalt"}`, "dot"},
		{"explicit-badge-mode-wins", `{"badge_mode":"off","mail_badge_mode":"count","tasks_badge_mode":"dot"}`, "off"},
	}
	for _, tc := range readCases {
		t.Run(tc.slug, func(t *testing.T) {
			ws := env.createWorkspace(t, tc.slug)
			env.saveRawPreferences(t, ws.WorkspaceID, tc.doc, 5)
			got, err := env.svc.Preferences(ctx, ws.WorkspaceID)
			if err != nil {
				t.Fatalf("Preferences(%s): %v", tc.slug, err)
			}
			if got.BadgeMode != tc.want || got.MailBadgeMode != tc.want || got.TasksBadgeMode != tc.want {
				t.Errorf("%s: badge modes = (%q, %q, %q), want all %q", tc.slug, got.BadgeMode, got.MailBadgeMode, got.TasksBadgeMode, tc.want)
			}
			if got.ETag != preferenceETag(5) {
				t.Errorf("%s: ETag = %q, want %q", tc.slug, got.ETag, preferenceETag(5))
			}
			// Confirm read did not mutate the database row.
			rawRow, err := env.store.Queries().GetPreferences(ctx, ws.WorkspaceID)
			if err != nil {
				t.Fatalf("GetPreferences(%s): %v", tc.slug, err)
			}
			if rawRow.Revision != 5 || rawRow.Document != tc.doc {
				t.Errorf("%s: read mutated DB row: rev=%d doc=%s", tc.slug, rawRow.Revision, rawRow.Document)
			}
		})
	}

	// Unrelated PATCH on a legacy row persists the derived badge_mode across all three fields.
	upgraded := env.createWorkspace(t, "legacy-upgrade-save")
	env.saveRawPreferences(t, upgraded.WorkspaceID, `{"mail_badge_mode":"count","tasks_badge_mode":"count"}`, 2)
	saved, err := env.svc.UpdatePreferences(ctx, upgraded, preferenceETag(2), PreferencePatch{Mode: strPtr("dark")}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences(upgraded): %v", err)
	}
	if saved.BadgeMode != "count" || saved.MailBadgeMode != "count" || saved.TasksBadgeMode != "count" {
		t.Fatalf("saved legacy upgrade badge modes = (%q, %q, %q), want all count", saved.BadgeMode, saved.MailBadgeMode, saved.TasksBadgeMode)
	}
	rawUpgraded, err := env.store.Queries().GetPreferences(ctx, upgraded.WorkspaceID)
	if err != nil {
		t.Fatalf("GetPreferences(upgraded): %v", err)
	}
	var doc map[string]any
	if err := json.Unmarshal([]byte(rawUpgraded.Document), &doc); err != nil {
		t.Fatalf("unmarshal upgraded doc: %v", err)
	}
	if doc["badge_mode"] != "count" || doc["mail_badge_mode"] != "count" || doc["tasks_badge_mode"] != "count" {
		t.Fatalf("persisted doc badge modes = (%v, %v, %v), want all count", doc["badge_mode"], doc["mail_badge_mode"], doc["tasks_badge_mode"])
	}

	// 3. Patching badge_mode or either legacy alias syncs all three fields; agreeing values succeed.
	for _, step := range []struct {
		name  string
		patch PreferencePatch
		want  string
	}{
		{"patch badge_mode count", PreferencePatch{BadgeMode: strPtr("count")}, "count"},
		{"patch mail_badge_mode off", PreferencePatch{MailBadgeMode: strPtr("off")}, "off"},
		{"patch tasks_badge_mode dot", PreferencePatch{TasksBadgeMode: strPtr("dot")}, "dot"},
		{"patch agreeing all three", PreferencePatch{BadgeMode: strPtr("count"), MailBadgeMode: strPtr("count"), TasksBadgeMode: strPtr("count")}, "count"},
	} {
		got, err := env.svc.UpdatePreferences(ctx, fresh, "", step.patch, nil)
		if err != nil {
			t.Fatalf("%s: %v", step.name, err)
		}
		if got.BadgeMode != step.want || got.MailBadgeMode != step.want || got.TasksBadgeMode != step.want {
			t.Fatalf("%s: got (%q, %q, %q), want all %q", step.name, got.BadgeMode, got.MailBadgeMode, got.TasksBadgeMode, step.want)
		}
	}

	// 4. Conflicting simultaneous values and invalid values return ErrValidation.
	for name, patch := range map[string]PreferencePatch{
		"badge_mode vs mail_badge_mode":       {BadgeMode: strPtr("dot"), MailBadgeMode: strPtr("count")},
		"badge_mode vs tasks_badge_mode":      {BadgeMode: strPtr("off"), TasksBadgeMode: strPtr("dot")},
		"mail_badge_mode vs tasks_badge_mode": {MailBadgeMode: strPtr("count"), TasksBadgeMode: strPtr("off")},
		"empty badge_mode":                    {BadgeMode: strPtr("")},
		"invalid badge_mode":                  {BadgeMode: strPtr("pill")},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := env.svc.UpdatePreferences(ctx, fresh, "", patch, nil); !errors.Is(err, ErrValidation) {
				t.Errorf("%s: err = %v, want ErrValidation", name, err)
			}
		})
	}
}

func TestLegacyNotesDailyPreferencesIgnoredGracefully(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	env := newPrefTestEnv(t)
	alice := env.createWorkspace(t, "alice-legacy-daily")

	env.saveRawPreferences(t, alice.WorkspaceID, `{"theme":"cobalt","notes_templates_folder_id":"itm_tpl_dir","notes_daily_folder_id":"itm_daily_dir","notes_daily_template_id":"itm_daily_tpl"}`, 3)
	got, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences with legacy notes_daily_* fields: %v", err)
	}
	if got.Theme != "cobalt" || got.NotesTemplatesFolderID != "itm_tpl_dir" || got.ETag != preferenceETag(3) {
		t.Fatalf("unexpected Preferences = %+v", got)
	}

	dailyDir := "itm_other_daily_dir"
	dailyTpl := "itm_other_daily_tpl"
	updated, err := env.svc.UpdatePreferences(ctx, alice, got.ETag, PreferencePatch{
		NotesDailyFolderID:   &dailyDir,
		NotesDailyTemplateID: &dailyTpl,
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences with legacy notes_daily_* patch: %v", err)
	}
	if updated.NotesTemplatesFolderID != "itm_tpl_dir" || updated.Theme != "cobalt" {
		t.Fatalf("legacy patch mutated unrelated preferences: %+v", updated)
	}

	row, err := env.store.Queries().GetPreferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("GetPreferences after legacy patch: %v", err)
	}
	if strings.Contains(row.Document, "notes_daily_folder_id") || strings.Contains(row.Document, "notes_daily_template_id") {
		t.Fatalf("stored preferences JSON still contains deprecated notes_daily_* keys: %s", row.Document)
	}
}

func TestNotesEditorWidthPreferences(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	env := newPrefTestEnv(t)
	alice := env.createWorkspace(t, "alice-editor-width")
	strPtr := func(s string) *string { return &s }

	// Fresh workspace defaults to standard.
	got, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(default): %v", err)
	}
	if got.NotesEditorWidth != "standard" {
		t.Fatalf("default NotesEditorWidth = %q, want standard", got.NotesEditorWidth)
	}

	// Valid updates round-trip through SQLite and advance ETag.
	for _, want := range []string{"wide", "full", "standard"} {
		updated, err := env.svc.UpdatePreferences(ctx, alice, got.ETag, PreferencePatch{
			NotesEditorWidth: strPtr(want),
		}, nil)
		if err != nil {
			t.Fatalf("UpdatePreferences(%q): %v", want, err)
		}
		if updated.NotesEditorWidth != want {
			t.Fatalf("updated NotesEditorWidth = %q, want %q", updated.NotesEditorWidth, want)
		}
		reloaded, err := env.svc.Preferences(ctx, alice.WorkspaceID)
		if err != nil {
			t.Fatalf("Preferences(reload %q): %v", want, err)
		}
		if reloaded.NotesEditorWidth != want {
			t.Fatalf("reloaded NotesEditorWidth = %q, want %q", reloaded.NotesEditorWidth, want)
		}
		got = reloaded
	}

	// Move to wide so we can verify invalid values never mutate the saved setting.
	got, err = env.svc.UpdatePreferences(ctx, alice, got.ETag, PreferencePatch{
		NotesEditorWidth: strPtr("wide"),
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences(wide): %v", err)
	}

	for _, invalid := range []string{"", "narrow", "WIDE", "extra", "full-width"} {
		if _, err := env.svc.UpdatePreferences(ctx, alice, got.ETag, PreferencePatch{
			NotesEditorWidth: strPtr(invalid),
		}, nil); !errors.Is(err, ErrValidation) {
			t.Errorf("UpdatePreferences(%q) err = %v, want ErrValidation", invalid, err)
		}
	}
	afterInvalid, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(after invalid): %v", err)
	}
	if afterInvalid.NotesEditorWidth != "wide" {
		t.Fatalf("invalid patch mutated NotesEditorWidth to %q, want wide", afterInvalid.NotesEditorWidth)
	}

	// Existing JSON documents missing or holding invalid notes_editor_width default safely to standard.
	for _, tc := range []struct {
		slug string
		doc  string
	}{
		{"missing-width", `{"theme":"nordic","notes_layout":"comfortable"}`},
		{"empty-width", `{"theme":"nordic","notes_editor_width":""}`},
		{"unknown-width", `{"theme":"nordic","notes_editor_width":"giant"}`},
	} {
		t.Run(tc.slug, func(t *testing.T) {
			ws := env.createWorkspace(t, tc.slug)
			env.saveRawPreferences(t, ws.WorkspaceID, tc.doc, 2)
			prefs, err := env.svc.Preferences(ctx, ws.WorkspaceID)
			if err != nil {
				t.Fatalf("Preferences(%s): %v", tc.slug, err)
			}
			if prefs.NotesEditorWidth != "standard" {
				t.Errorf("%s: NotesEditorWidth = %q, want standard", tc.slug, prefs.NotesEditorWidth)
			}
		})
	}
}

func TestDateTimePreferencesDefaultValidationAndBackwardCompatibility(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	env := newPrefTestEnv(t)
	alice := env.createWorkspace(t, "alice-datetime")
	legacy := env.createWorkspace(t, "legacy-datetime")

	// OpenAPI enum tags on Preferences and PreferencePatch stay aligned.
	for _, typ := range []reflect.Type{reflect.TypeOf(Preferences{}), reflect.TypeOf(PreferencePatch{})} {
		field, ok := typ.FieldByName("DateFormat")
		if !ok {
			t.Fatalf("%s.DateFormat field not found", typ.Name())
		}
		if got := field.Tag.Get("enum"); got != "auto,mdy,dmy,ymd" {
			t.Errorf("%s.DateFormat enum = %q, want auto,mdy,dmy,ymd", typ.Name(), got)
		}
	}

	// Fresh workspace defaults.
	defaults, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences defaults: %v", err)
	}
	if defaults.DateFormat != "auto" {
		t.Errorf("default DateFormat = %q, want auto", defaults.DateFormat)
	}
	if defaults.CalendarWeekStart != "sunday" || defaults.CalendarTimeFormat != "12h" || defaults.CalendarTimezone != "" {
		t.Errorf("unexpected calendar date/time defaults: week_start=%q time_format=%q timezone=%q",
			defaults.CalendarWeekStart, defaults.CalendarTimeFormat, defaults.CalendarTimezone)
	}

	// Legacy stored preferences without date_format (or with empty string) default to "auto" without mutating ETag.
	env.saveRawPreferences(t, legacy.WorkspaceID, `{"calendar_timezone":"America/New_York","calendar_time_format":"24h","calendar_week_start":"monday"}`, 5)
	legacyPrefs, err := env.svc.Preferences(ctx, legacy.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(legacy): %v", err)
	}
	if legacyPrefs.DateFormat != "auto" {
		t.Errorf("legacy DateFormat = %q, want auto", legacyPrefs.DateFormat)
	}
	if legacyPrefs.CalendarTimezone != "America/New_York" || legacyPrefs.CalendarTimeFormat != "24h" || legacyPrefs.CalendarWeekStart != "monday" {
		t.Errorf("legacy calendar fields lost: %+v", legacyPrefs)
	}
	if legacyPrefs.ETag != preferenceETag(5) {
		t.Errorf("legacy ETag = %q, want %q", legacyPrefs.ETag, preferenceETag(5))
	}

	strPtr := func(s string) *string { return &s }

	// Valid date_format values persist alongside existing calendar_* fields.
	for _, fmtVal := range []string{"mdy", "dmy", "ymd", "auto"} {
		updated, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{
			DateFormat:         strPtr(fmtVal),
			CalendarTimezone:   strPtr("Asia/Tokyo"),
			CalendarTimeFormat: strPtr("24h"),
			CalendarWeekStart:  strPtr("monday"),
		}, nil)
		if err != nil {
			t.Fatalf("UpdatePreferences(date_format=%q): %v", fmtVal, err)
		}
		if updated.DateFormat != fmtVal {
			t.Errorf("updated DateFormat = %q, want %q", updated.DateFormat, fmtVal)
		}
		reloaded, err := env.svc.Preferences(ctx, alice.WorkspaceID)
		if err != nil {
			t.Fatalf("Preferences reload(%q): %v", fmtVal, err)
		}
		if reloaded.DateFormat != fmtVal ||
			reloaded.CalendarTimezone != "Asia/Tokyo" ||
			reloaded.CalendarTimeFormat != "24h" ||
			reloaded.CalendarWeekStart != "monday" {
			t.Fatalf("reloaded mismatch for %q: %+v", fmtVal, reloaded)
		}
	}

	// Clearing timezone back to browser auto-detect ("") succeeds.
	clearedTZ, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{CalendarTimezone: strPtr("")}, nil)
	if err != nil {
		t.Fatalf("clear CalendarTimezone: %v", err)
	}
	if clearedTZ.CalendarTimezone != "" {
		t.Errorf("cleared CalendarTimezone = %q, want empty", clearedTZ.CalendarTimezone)
	}

	// Invalid date_format values return ErrValidation.
	for _, bad := range []string{"", "iso", "us", "eu", "MDY", "yyyy-mm-dd", "dd/mm/yyyy"} {
		if _, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{DateFormat: strPtr(bad)}, nil); !errors.Is(err, ErrValidation) {
			t.Errorf("DateFormat=%q err = %v, want ErrValidation", bad, err)
		}
	}
}

func TestMailFilingMarkReadPreferencesDefaultsAndPatch(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	env := newPrefTestEnv(t)
	alice := env.createWorkspace(t, "alice-mail-filing")
	legacy := env.createWorkspace(t, "legacy-mail-filing")

	// Fresh workspace defaults: Trash=true, Archive=true, Move=false.
	defaults, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences defaults: %v", err)
	}
	if !defaults.MailMarkReadOnTrash || !defaults.MailMarkReadOnArchive || defaults.MailMarkReadOnMove {
		t.Errorf("defaults = (trash=%v, archive=%v, move=%v), want (true, true, false)",
			defaults.MailMarkReadOnTrash, defaults.MailMarkReadOnArchive, defaults.MailMarkReadOnMove)
	}

	// Legacy stored preferences document without the new keys inherits defaults without bumping ETag.
	env.saveRawPreferences(t, legacy.WorkspaceID, `{"mail_layout":"list","mail_mark_read_delay":"manual"}`, 4)
	legacyPrefs, err := env.svc.Preferences(ctx, legacy.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(legacy): %v", err)
	}
	if !legacyPrefs.MailMarkReadOnTrash || !legacyPrefs.MailMarkReadOnArchive || legacyPrefs.MailMarkReadOnMove {
		t.Errorf("legacy defaults = (trash=%v, archive=%v, move=%v), want (true, true, false)",
			legacyPrefs.MailMarkReadOnTrash, legacyPrefs.MailMarkReadOnArchive, legacyPrefs.MailMarkReadOnMove)
	}
	if legacyPrefs.ETag != preferenceETag(4) {
		t.Errorf("legacy ETag = %q, want %q", legacyPrefs.ETag, preferenceETag(4))
	}

	boolPtr := func(b bool) *bool { return &b }

	// Explicit overrides (including false overriding true defaults) persist and survive reload.
	updated, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{
		MailMarkReadOnTrash:   boolPtr(false),
		MailMarkReadOnArchive: boolPtr(false),
		MailMarkReadOnMove:    boolPtr(true),
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences overrides: %v", err)
	}
	if updated.MailMarkReadOnTrash || updated.MailMarkReadOnArchive || !updated.MailMarkReadOnMove {
		t.Fatalf("updated = (trash=%v, archive=%v, move=%v), want (false, false, true)",
			updated.MailMarkReadOnTrash, updated.MailMarkReadOnArchive, updated.MailMarkReadOnMove)
	}

	reloaded, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences reload: %v", err)
	}
	if reloaded.MailMarkReadOnTrash || reloaded.MailMarkReadOnArchive || !reloaded.MailMarkReadOnMove {
		t.Fatalf("reloaded = (trash=%v, archive=%v, move=%v), want (false, false, true)",
			reloaded.MailMarkReadOnTrash, reloaded.MailMarkReadOnArchive, reloaded.MailMarkReadOnMove)
	}

	// Partial patch updates only the named preference and leaves the others alone.
	partial, err := env.svc.UpdatePreferences(ctx, alice, reloaded.ETag, PreferencePatch{
		MailMarkReadOnArchive: boolPtr(true),
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences partial: %v", err)
	}
	if partial.MailMarkReadOnTrash || !partial.MailMarkReadOnArchive || !partial.MailMarkReadOnMove {
		t.Fatalf("partial = (trash=%v, archive=%v, move=%v), want (false, true, true)",
			partial.MailMarkReadOnTrash, partial.MailMarkReadOnArchive, partial.MailMarkReadOnMove)
	}
}

func TestMailInlineImageSizePreference(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	env := newPrefTestEnv(t)
	alice := env.createWorkspace(t, "alice-inline-size")
	strPtr := func(s string) *string { return &s }

	// OpenAPI enum tags on Preferences and PreferencePatch stay aligned.
	for _, typ := range []reflect.Type{reflect.TypeOf(Preferences{}), reflect.TypeOf(PreferencePatch{})} {
		field, ok := typ.FieldByName("MailInlineImageSize")
		if !ok {
			t.Fatalf("%s.MailInlineImageSize field not found", typ.Name())
		}
		if got := field.Tag.Get("enum"); got != "small,medium,large,original" {
			t.Errorf("%s.MailInlineImageSize enum = %q, want small,medium,large,original", typ.Name(), got)
		}
	}

	// Fresh workspace defaults to "large".
	got, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(default): %v", err)
	}
	if got.MailInlineImageSize != "large" {
		t.Fatalf("default MailInlineImageSize = %q, want large", got.MailInlineImageSize)
	}

	// All four valid presets round-trip through SQLite and advance ETag.
	for _, want := range []string{"small", "medium", "original", "large"} {
		updated, err := env.svc.UpdatePreferences(ctx, alice, got.ETag, PreferencePatch{
			MailInlineImageSize: strPtr(want),
		}, nil)
		if err != nil {
			t.Fatalf("UpdatePreferences(%q): %v", want, err)
		}
		if updated.MailInlineImageSize != want {
			t.Fatalf("updated MailInlineImageSize = %q, want %q", updated.MailInlineImageSize, want)
		}
		reloaded, err := env.svc.Preferences(ctx, alice.WorkspaceID)
		if err != nil {
			t.Fatalf("Preferences(reload %q): %v", want, err)
		}
		if reloaded.MailInlineImageSize != want {
			t.Fatalf("reloaded MailInlineImageSize = %q, want %q", reloaded.MailInlineImageSize, want)
		}
		got = reloaded
	}

	// Invalid values are rejected without mutating saved state.
	got, err = env.svc.UpdatePreferences(ctx, alice, got.ETag, PreferencePatch{
		MailInlineImageSize: strPtr("small"),
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences(small): %v", err)
	}
	for _, bad := range []string{"", "tiny", "LARGE", "640", "full"} {
		if _, err := env.svc.UpdatePreferences(ctx, alice, got.ETag, PreferencePatch{
			MailInlineImageSize: strPtr(bad),
		}, nil); !errors.Is(err, ErrValidation) {
			t.Errorf("UpdatePreferences(%q) err = %v, want ErrValidation", bad, err)
		}
	}
	afterInvalid, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(after invalid): %v", err)
	}
	if afterInvalid.MailInlineImageSize != "small" {
		t.Fatalf("invalid patch mutated MailInlineImageSize to %q, want small", afterInvalid.MailInlineImageSize)
	}

	// Legacy/corrupt documents fall back to "large" without bumping ETag.
	for _, tc := range []struct {
		slug string
		doc  string
	}{
		{"missing-inline-size", `{"theme":"nordic"}`},
		{"empty-inline-size", `{"theme":"nordic","mail_inline_image_size":""}`},
		{"unknown-inline-size", `{"theme":"nordic","mail_inline_image_size":"huge"}`},
	} {
		t.Run(tc.slug, func(t *testing.T) {
			ws := env.createWorkspace(t, tc.slug)
			env.saveRawPreferences(t, ws.WorkspaceID, tc.doc, 6)
			prefs, err := env.svc.Preferences(ctx, ws.WorkspaceID)
			if err != nil {
				t.Fatalf("Preferences(%s): %v", tc.slug, err)
			}
			if prefs.MailInlineImageSize != "large" {
				t.Errorf("%s: MailInlineImageSize = %q, want large", tc.slug, prefs.MailInlineImageSize)
			}
			if prefs.ETag != preferenceETag(6) {
				t.Errorf("%s: ETag = %q, want %q", tc.slug, prefs.ETag, preferenceETag(6))
			}
		})
	}
}

func TestMailSendChecksEnabledPreference(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	env := newPrefTestEnv(t)
	alice := env.createWorkspace(t, "alice-send-checks")
	legacy := env.createWorkspace(t, "legacy-send-checks")
	boolPtr := func(b bool) *bool { return &b }

	// Fresh workspace defaults to true.
	defaults, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences defaults: %v", err)
	}
	if !defaults.MailSendChecksEnabled {
		t.Fatalf("default MailSendChecksEnabled = false, want true")
	}

	// Legacy stored preferences document without mail_send_checks_enabled inherits true without bumping ETag.
	env.saveRawPreferences(t, legacy.WorkspaceID, `{"mail_layout":"right_split","mail_undo_send_seconds":5}`, 7)
	legacyPrefs, err := env.svc.Preferences(ctx, legacy.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(legacy): %v", err)
	}
	if !legacyPrefs.MailSendChecksEnabled {
		t.Errorf("legacy MailSendChecksEnabled = false, want true")
	}
	if legacyPrefs.ETag != preferenceETag(7) {
		t.Errorf("legacy ETag = %q, want %q", legacyPrefs.ETag, preferenceETag(7))
	}

	// Explicit false persists across reload and survives unrelated patches.
	updated, err := env.svc.UpdatePreferences(ctx, alice, defaults.ETag, PreferencePatch{
		MailSendChecksEnabled: boolPtr(false),
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences(false): %v", err)
	}
	if updated.MailSendChecksEnabled {
		t.Fatalf("updated MailSendChecksEnabled = true, want false")
	}
	reloaded, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(reload false): %v", err)
	}
	if reloaded.MailSendChecksEnabled {
		t.Fatalf("reloaded MailSendChecksEnabled = true, want false")
	}
	strPtr := func(s string) *string { return &s }
	afterUnrelated, err := env.svc.UpdatePreferences(ctx, alice, reloaded.ETag, PreferencePatch{
		Mode: strPtr("dark"),
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences(unrelated): %v", err)
	}
	if afterUnrelated.MailSendChecksEnabled {
		t.Fatalf("unrelated patch reverted MailSendChecksEnabled to true")
	}

	// Explicit true re-enables and persists.
	reenabled, err := env.svc.UpdatePreferences(ctx, alice, afterUnrelated.ETag, PreferencePatch{
		MailSendChecksEnabled: boolPtr(true),
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences(true): %v", err)
	}
	if !reenabled.MailSendChecksEnabled {
		t.Fatalf("reenabled MailSendChecksEnabled = false, want true")
	}
}

func TestMailHiddenViewsPreference(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	env := newPrefTestEnv(t)
	alice := env.createWorkspace(t, "alice-hidden-views")

	// Reflection check: Preferences and PreferencePatch expose MailHiddenViews with expected JSON tags.
	pField, ok := reflect.TypeOf(Preferences{}).FieldByName("MailHiddenViews")
	if !ok || pField.Tag.Get("json") != "mail_hidden_views" {
		t.Fatalf("Preferences.MailHiddenViews field missing or bad json tag: %+v", pField)
	}
	patchField, ok := reflect.TypeOf(PreferencePatch{}).FieldByName("MailHiddenViews")
	if !ok || patchField.Tag.Get("json") != "mail_hidden_views,omitempty" {
		t.Fatalf("PreferencePatch.MailHiddenViews field missing or bad json tag: %+v", patchField)
	}

	// Fresh workspace defaults to empty non-nil slice.
	defaults, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences defaults: %v", err)
	}
	if defaults.MailHiddenViews == nil || len(defaults.MailHiddenViews) != 0 {
		t.Fatalf("default MailHiddenViews = %#v, want empty non-nil slice", defaults.MailHiddenViews)
	}

	// Valid slugs persist and deduplicate in order; unrelated patches preserve them.
	allValid := []string{"vip", "invites", "notifications", "newsletters", "purchases", "invites"}
	updated, err := env.svc.UpdatePreferences(ctx, alice, defaults.ETag, PreferencePatch{
		MailHiddenViews: allValid,
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences(all valid): %v", err)
	}
	wantAll := []string{"vip", "invites", "notifications", "newsletters", "purchases"}
	if !slices.Equal(updated.MailHiddenViews, wantAll) {
		t.Fatalf("updated MailHiddenViews = %v, want %v", updated.MailHiddenViews, wantAll)
	}

	strPtr := func(s string) *string { return &s }
	afterUnrelated, err := env.svc.UpdatePreferences(ctx, alice, updated.ETag, PreferencePatch{
		Mode: strPtr("dark"),
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences(unrelated): %v", err)
	}
	if !slices.Equal(afterUnrelated.MailHiddenViews, wantAll) {
		t.Fatalf("unrelated patch mutated MailHiddenViews to %v", afterUnrelated.MailHiddenViews)
	}

	// Explicit empty slice clears back to [].
	empty := []string{}
	cleared, err := env.svc.UpdatePreferences(ctx, alice, afterUnrelated.ETag, PreferencePatch{
		MailHiddenViews: empty,
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences(clear): %v", err)
	}
	if cleared.MailHiddenViews == nil || len(cleared.MailHiddenViews) != 0 {
		t.Fatalf("cleared MailHiddenViews = %#v, want []", cleared.MailHiddenViews)
	}

	// Invalid slugs are rejected with ErrValidation without mutating stored value.
	for _, bad := range [][]string{
		{"unknown"},
		{"invites", "social"},
		{""},
		{"NEWSLETTERS"},
	} {
		badCopy := bad
		if _, err := env.svc.UpdatePreferences(ctx, alice, cleared.ETag, PreferencePatch{
			MailHiddenViews: badCopy,
		}, nil); !errors.Is(err, ErrValidation) {
			t.Fatalf("UpdatePreferences(%v) err = %v, want ErrValidation", bad, err)
		}
	}

	// Legacy / corrupt documents sanitize unknown entries on read without bumping ETag.
	legacy := env.createWorkspace(t, "legacy-hidden-views")
	env.saveRawPreferences(t, legacy.WorkspaceID, `{"theme":"nordic","mail_hidden_views":["newsletters","stale_slug","newsletters","vip"]}`, 9)
	gotLegacy, err := env.svc.Preferences(ctx, legacy.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(legacy): %v", err)
	}
	if !slices.Equal(gotLegacy.MailHiddenViews, []string{"newsletters", "vip"}) {
		t.Fatalf("legacy MailHiddenViews = %v, want [newsletters vip]", gotLegacy.MailHiddenViews)
	}
	if gotLegacy.ETag != preferenceETag(9) {
		t.Fatalf("legacy ETag = %q, want %q", gotLegacy.ETag, preferenceETag(9))
	}
}

func TestMailPurchasesIncludeShippingPreferenceAndHook(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	env := newPrefTestEnv(t)
	alice := env.createWorkspace(t, "alice-purchases-shipping")

	// Reflection check: Preferences and PreferencePatch expose MailPurchasesIncludeShipping with expected JSON tags.
	pField, ok := reflect.TypeOf(Preferences{}).FieldByName("MailPurchasesIncludeShipping")
	if !ok || pField.Tag.Get("json") != "mail_purchases_include_shipping" {
		t.Fatalf("Preferences.MailPurchasesIncludeShipping field missing or bad json tag: %+v", pField)
	}
	patchField, ok := reflect.TypeOf(PreferencePatch{}).FieldByName("MailPurchasesIncludeShipping")
	if !ok || patchField.Tag.Get("json") != "mail_purchases_include_shipping,omitempty" {
		t.Fatalf("PreferencePatch.MailPurchasesIncludeShipping field missing or bad json tag: %+v", patchField)
	}

	// Default is true on fresh Workspace and legacy documents omitting the key.
	defaults, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences defaults: %v", err)
	}
	if !defaults.MailPurchasesIncludeShipping {
		t.Fatal("default MailPurchasesIncludeShipping = false, want true")
	}
	legacy := env.createWorkspace(t, "legacy-purchases-shipping")
	env.saveRawPreferences(t, legacy.WorkspaceID, `{"theme":"nordic"}`, 4)
	gotLegacy, err := env.svc.Preferences(ctx, legacy.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(legacy): %v", err)
	}
	if !gotLegacy.MailPurchasesIncludeShipping {
		t.Fatal("legacy MailPurchasesIncludeShipping = false, want true")
	}

	// Transactional OnPreferencesChanged hook sees (prev, next) inside WriteTx
	// and rolls back the preference save if it returns an error.
	var hookCalls []struct {
		ws   string
		prev bool
		next bool
	}
	var failHook bool
	env.svc.RegisterOnPreferencesChanged(func(_ context.Context, q *sqlcgen.Queries, workspaceID string, prev, next Preferences) error {
		if q == nil {
			return errors.New("expected non-nil WriteTx Queries in OnPreferencesChanged")
		}
		if failHook {
			return errors.New("simulated hook failure")
		}
		hookCalls = append(hookCalls, struct {
			ws   string
			prev bool
			next bool
		}{ws: workspaceID, prev: prev.MailPurchasesIncludeShipping, next: next.MailPurchasesIncludeShipping})
		return nil
	})

	boolPtr := func(b bool) *bool { return &b }
	failHook = true
	if _, err := env.svc.UpdatePreferences(ctx, alice, defaults.ETag, PreferencePatch{
		MailPurchasesIncludeShipping: boolPtr(false),
	}, nil); err == nil {
		t.Fatal("expected UpdatePreferences error when OnPreferencesChanged fails")
	}
	afterFail, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences after hook rollback: %v", err)
	}
	if !afterFail.MailPurchasesIncludeShipping {
		t.Fatal("MailPurchasesIncludeShipping persisted despite hook rollback")
	}

	failHook = false
	off, err := env.svc.UpdatePreferences(ctx, alice, afterFail.ETag, PreferencePatch{
		MailPurchasesIncludeShipping: boolPtr(false),
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences(false): %v", err)
	}
	if off.MailPurchasesIncludeShipping {
		t.Fatal("updated MailPurchasesIncludeShipping = true, want false")
	}
	on, err := env.svc.UpdatePreferences(ctx, alice, off.ETag, PreferencePatch{
		MailPurchasesIncludeShipping: boolPtr(true),
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences(true): %v", err)
	}
	if !on.MailPurchasesIncludeShipping {
		t.Fatal("reenabled MailPurchasesIncludeShipping = false, want true")
	}
	if len(hookCalls) != 2 || !hookCalls[0].prev || hookCalls[0].next || hookCalls[1].prev || !hookCalls[1].next {
		t.Fatalf("unexpected hookCalls = %+v", hookCalls)
	}
}

func TestPreferencesLatestSeq(t *testing.T) {
	t.Parallel()
	env := newPrefTestEnv(t)
	ctx := context.Background()
	alice := env.createWorkspace(t, "alice")
	bob := env.createWorkspace(t, "bob")

	initial, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(alice initial): %v", err)
	}
	if initial.LatestSeq != 0 {
		t.Fatalf("initial.LatestSeq = %d, want 0", initial.LatestSeq)
	}

	dark := "dark"
	updated, err := env.svc.UpdatePreferences(ctx, alice, initial.ETag, PreferencePatch{Mode: &dark}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences(alice): %v", err)
	}
	if updated.LatestSeq <= initial.LatestSeq {
		t.Fatalf("updated.LatestSeq = %d, want > %d", updated.LatestSeq, initial.LatestSeq)
	}

	reloaded, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(alice reloaded): %v", err)
	}
	if reloaded.LatestSeq != updated.LatestSeq {
		t.Fatalf("reloaded.LatestSeq = %d, want %d", reloaded.LatestSeq, updated.LatestSeq)
	}

	bobPrefs, err := env.svc.Preferences(ctx, bob.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(bob): %v", err)
	}
	if bobPrefs.LatestSeq != 0 {
		t.Fatalf("bobPrefs.LatestSeq = %d, want 0 (Workspace isolation)", bobPrefs.LatestSeq)
	}
}

func TestMailSwipePreferences(t *testing.T) {
	t.Parallel()

	wantActions := []string{"archive", "trash", "toggle_read", "snooze", "pin", "star", "move", "none"}

	for _, fieldName := range []string{"MailSwipeLeft", "MailSwipeRight"} {
		for _, typ := range []reflect.Type{reflect.TypeOf(Preferences{}), reflect.TypeOf(PreferencePatch{})} {
			field, ok := typ.FieldByName(fieldName)
			if !ok {
				t.Fatalf("%s.%s field not found", typ.Name(), fieldName)
			}
			gotEnum := strings.Split(field.Tag.Get("enum"), ",")
			if !slices.Equal(gotEnum, wantActions) {
				t.Fatalf("%s.%s enum = %v, want %v", typ.Name(), fieldName, gotEnum, wantActions)
			}
		}
	}

	env := newPrefTestEnv(t)
	ctx := context.Background()
	alice := env.createWorkspace(t, "alice")

	// Fresh workspace gets defaults.
	prefs, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(initial): %v", err)
	}
	if prefs.MailSwipeLeft != "archive" {
		t.Fatalf("default MailSwipeLeft = %q, want archive", prefs.MailSwipeLeft)
	}
	if prefs.MailSwipeRight != "toggle_read" {
		t.Fatalf("default MailSwipeRight = %q, want toggle_read", prefs.MailSwipeRight)
	}

	// All 8 valid enum values persist for both left and right.
	etag := prefs.ETag
	for i, left := range wantActions {
		right := wantActions[(i+3)%len(wantActions)]
		l, r := left, right
		updated, err := env.svc.UpdatePreferences(ctx, alice, etag, PreferencePatch{
			MailSwipeLeft:  &l,
			MailSwipeRight: &r,
		}, nil)
		if err != nil {
			t.Fatalf("UpdatePreferences(%q, %q): %v", left, right, err)
		}
		if updated.MailSwipeLeft != left || updated.MailSwipeRight != right {
			t.Fatalf("updated swipe = (%q, %q), want (%q, %q)", updated.MailSwipeLeft, updated.MailSwipeRight, left, right)
		}
		reloaded, err := env.svc.Preferences(ctx, alice.WorkspaceID)
		if err != nil {
			t.Fatalf("Preferences(reloaded): %v", err)
		}
		if reloaded.MailSwipeLeft != left || reloaded.MailSwipeRight != right {
			t.Fatalf("reloaded swipe = (%q, %q), want (%q, %q)", reloaded.MailSwipeLeft, reloaded.MailSwipeRight, left, right)
		}
		etag = updated.ETag
	}

	// Invalid enum values are rejected with ErrValidation.
	for _, bad := range []string{"", "delete", "mark_read", "flag", "reply", "ARCHIVE"} {
		b := bad
		if _, err := env.svc.UpdatePreferences(ctx, alice, etag, PreferencePatch{MailSwipeLeft: &b}, nil); !errors.Is(err, ErrValidation) {
			t.Fatalf("MailSwipeLeft=%q err = %v, want ErrValidation", bad, err)
		}
		if _, err := env.svc.UpdatePreferences(ctx, alice, etag, PreferencePatch{MailSwipeRight: &b}, nil); !errors.Is(err, ErrValidation) {
			t.Fatalf("MailSwipeRight=%q err = %v, want ErrValidation", bad, err)
		}
	}

	// Stale If-Match returns PreferenceConflict.
	archive := "archive"
	var conflict *PreferenceConflict
	if _, err := env.svc.UpdatePreferences(ctx, alice, `"preferences-1"`, PreferencePatch{MailSwipeLeft: &archive}, nil); !errors.As(err, &conflict) {
		t.Fatalf("stale If-Match err = %v, want *PreferenceConflict", err)
	}

	// Legacy stored document without swipe keys falls back to defaults.
	if err := env.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.SavePreferences(ctx, sqlcgen.SavePreferencesParams{
			WorkspaceID: alice.WorkspaceID,
			Document:    `{"theme":"graphite","mode":"dark"}`,
			Revision:    99,
			UpdatedAt:   db.FormatTime(env.clock.Now().UTC()),
		})
	}); err != nil {
		t.Fatalf("SavePreferences(legacy): %v", err)
	}
	legacyPrefs, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(legacy): %v", err)
	}
	if legacyPrefs.MailSwipeLeft != "archive" || legacyPrefs.MailSwipeRight != "toggle_read" {
		t.Fatalf("legacy fallback swipe = (%q, %q), want (archive, toggle_read)", legacyPrefs.MailSwipeLeft, legacyPrefs.MailSwipeRight)
	}
}

func TestExternalLookupsEnabledPreferenceDefaultPatchAndDeltaSync(t *testing.T) {
	t.Parallel()

	env := newPrefTestEnv(t)
	ctx := t.Context()
	alice := env.createWorkspace(t, "alice-ext")

	// Fresh workspace defaults to true.
	initial, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(initial): %v", err)
	}
	if !initial.ExternalLookupsEnabled {
		t.Fatal("default ExternalLookupsEnabled = false, want true")
	}

	// Patching to false persists, rotates ETag, advances LatestSeq, and records a delta-sync row.
	disabled := false
	updated, err := env.svc.UpdatePreferences(ctx, alice, initial.ETag, PreferencePatch{
		ExternalLookupsEnabled: &disabled,
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences(false): %v", err)
	}
	if updated.ExternalLookupsEnabled {
		t.Fatal("updated ExternalLookupsEnabled = true, want false")
	}
	if updated.ETag == initial.ETag {
		t.Fatalf("ETag did not change: %q", updated.ETag)
	}
	if updated.LatestSeq <= initial.LatestSeq {
		t.Fatalf("LatestSeq = %d, want > %d", updated.LatestSeq, initial.LatestSeq)
	}

	reloaded, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(reloaded): %v", err)
	}
	if reloaded.ExternalLookupsEnabled || reloaded.ETag != updated.ETag || reloaded.LatestSeq != updated.LatestSeq {
		t.Fatalf("reloaded = (ext=%v etag=%q seq=%d), want (false, %q, %d)",
			reloaded.ExternalLookupsEnabled, reloaded.ETag, reloaded.LatestSeq, updated.ETag, updated.LatestSeq)
	}

	var pillar, resType, resID, etag string
	if err := env.store.Reader().QueryRowContext(ctx,
		`SELECT pillar, resource_type, resource_id, etag FROM workspace_changes WHERE workspace_id = ? AND seq = ?`,
		alice.WorkspaceID, updated.LatestSeq,
	).Scan(&pillar, &resType, &resID, &etag); err != nil {
		t.Fatalf("query workspace_changes: %v", err)
	}
	if pillar != "settings" || resType != "preferences" || resID != alice.UserID || etag != updated.ETag {
		t.Fatalf("workspace_changes row = (%q, %q, %q, %q), want (settings, preferences, %q, %q)",
			pillar, resType, resID, etag, alice.UserID, updated.ETag)
	}

	// Patching an unrelated field keeps external_lookups_enabled=false.
	cobalt := "cobalt"
	afterTheme, err := env.svc.UpdatePreferences(ctx, alice, updated.ETag, PreferencePatch{
		Theme: &cobalt,
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences(theme): %v", err)
	}
	if afterTheme.ExternalLookupsEnabled || afterTheme.Theme != "cobalt" {
		t.Fatalf("afterTheme = (ext=%v theme=%q), want (false, cobalt)", afterTheme.ExternalLookupsEnabled, afterTheme.Theme)
	}

	// Stale If-Match returns PreferenceConflict without mutating state.
	enabled := true
	var conflict *PreferenceConflict
	if _, err := env.svc.UpdatePreferences(ctx, alice, initial.ETag, PreferencePatch{
		ExternalLookupsEnabled: &enabled,
	}, nil); !errors.As(err, &conflict) {
		t.Fatalf("stale If-Match err = %v, want *PreferenceConflict", err)
	}

	// Re-enabling with current ETag succeeds and advances LatestSeq again.
	reEnabled, err := env.svc.UpdatePreferences(ctx, alice, afterTheme.ETag, PreferencePatch{
		ExternalLookupsEnabled: &enabled,
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences(true): %v", err)
	}
	if !reEnabled.ExternalLookupsEnabled || reEnabled.LatestSeq <= afterTheme.LatestSeq {
		t.Fatalf("reEnabled = (ext=%v seq=%d), want (true, >%d)", reEnabled.ExternalLookupsEnabled, reEnabled.LatestSeq, afterTheme.LatestSeq)
	}

	// Legacy stored document without external_lookups_enabled defaults to true.
	env.saveRawPreferences(t, alice.WorkspaceID, `{"theme":"stone"}`, 42)
	legacy, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(legacy): %v", err)
	}
	if !legacy.ExternalLookupsEnabled {
		t.Fatal("legacy ExternalLookupsEnabled = false, want true")
	}
}
