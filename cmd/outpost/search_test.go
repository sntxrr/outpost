package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/embeddings"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/search"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestSearchReindexCLIUsageAndLockRefusal(t *testing.T) {
	t.Parallel()
	cli := newTestCLI(t)

	// Top-level help includes search reindex.
	help := cli.run("--help")
	if help.ExitCode != 0 || !strings.Contains(help.Stdout, "outpost search reindex") {
		t.Fatalf("help missing search reindex: exit=%d stdout=%q stderr=%q", help.ExitCode, help.Stdout, help.Stderr)
	}

	// Subcommand missing / unknown.
	if res := cli.run("search"); res.ExitCode != 1 || !strings.Contains(res.Stderr, "outpost search reindex") {
		t.Fatalf("search without subcommand: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}
	if res := cli.run("search", "reindex", "--help"); res.ExitCode != 0 || !strings.Contains(res.Stderr, "Rebuild search index") || !strings.Contains(res.Stderr, "tasks") {
		t.Fatalf("search reindex --help: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}

	// Invalid pillar fails before touching the database.
	if res := cli.run("search", "reindex", "--pillar", "bogus"); res.ExitCode != 1 || !strings.Contains(res.Stderr, "pillar must be") {
		t.Fatalf("invalid pillar: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}

	// Unexpected positional argument fails cleanly.
	if res := cli.run("search", "reindex", "extra"); res.ExitCode != 1 || !strings.Contains(res.Stderr, "unexpected positional arguments") {
		t.Fatalf("positional arg: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}

	// Missing database fails cleanly.
	if res := cli.run("search", "reindex"); res.ExitCode != 1 || !strings.Contains(res.Stderr, "open existing Outpost database") {
		t.Fatalf("missing db: exit=%d stderr=%q", res.ExitCode, res.Stderr)
	}

	// Seed a migrated DB and hold the data-directory lock (simulating a running Instance).
	seedBackupCLIDB(t, cli.DataDir)
	lock, err := db.LockDataDir(cli.DataDir)
	if err != nil {
		t.Fatalf("LockDataDir: %v", err)
	}
	defer lock.Close()

	lockedRes := cli.run("search", "reindex")
	if lockedRes.ExitCode != 1 {
		t.Fatalf("expected non-zero exit under lock, got exit=%d stdout=%q stderr=%q", lockedRes.ExitCode, lockedRes.Stdout, lockedRes.Stderr)
	}
	for _, want := range []string{"data directory is in use", "Admin -> Jobs", "Rebuild search index"} {
		if !strings.Contains(lockedRes.Stderr, want) {
			t.Errorf("locked stderr missing %q:\n%s", want, lockedRes.Stderr)
		}
	}
}

func TestSearchReindexCLISkipsUnreachableWorkspaceAndPreservesBody(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()

	ti := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	adminCookie, workspaceID := setupCLISearchAdmin(t, ti)

	cliUploadDriveFile(t, ti, adminCookie, "preserved.txt", "PreservedBodyToken5150 intact")
	calBody := cliPostJSON(t, ti, adminCookie, "/api/v1/calendars", map[string]any{
		"name": "Offline Volume Cal",
	}, http.StatusCreated)
	var calResp struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(calBody, &calResp); err != nil {
		t.Fatalf("decode calendar: %v", err)
	}
	cliPostJSON(t, ti, adminCookie, "/api/v1/calendar/events", map[string]any{
		"calendar_id": calResp.ID,
		"summary":     "UnblockedCalToken5150",
		"start":       "2027-07-04",
	}, http.StatusCreated)

	// Wait for the initial Drive body extraction so PreservedBodyToken5150 is in drive_fts.
	waitCLIDriveBodyIndexed(t, ti, adminCookie, "PreservedBodyToken5150")
	storagePath := ti.WorkspaceStoragePath(t, workspaceID)

	if hub := ti.Instance.SSE(); hub != nil {
		hub.Shutdown()
	}
	if adminHub := ti.Instance.AdminStream(); adminHub != nil {
		adminHub.Shutdown()
	}
	ti.Server.Close()
	if err := ti.Instance.Close(); err != nil {
		t.Fatalf("close instance: %v", err)
	}

	// Simulate an unmounted/missing workspace directory while wiping calendar_fts.
	if err := os.RemoveAll(storagePath); err != nil {
		t.Fatalf("remove workspace storage: %v", err)
	}
	{
		store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir})
		if err != nil {
			t.Fatalf("db.Open: %v", err)
		}
		if _, err := store.Writer().ExecContext(ctx, `DELETE FROM calendar_fts`); err != nil {
			_ = store.Close()
			t.Fatalf("wipe calendar_fts: %v", err)
		}
		_ = store.Close()
	}

	cli := newTestCLIWithDir(t, dataDir)
	res := cli.run("search", "reindex", "--json")
	if res.ExitCode != 0 {
		t.Fatalf("expected reindex to skip unreachable workspace and succeed: exit=%d stdout=%q stderr=%q", res.ExitCode, res.Stdout, res.Stderr)
	}
	if !strings.Contains(res.Stderr, "skipping workspace") {
		t.Fatalf("expected warning on stderr for skipped workspace, got %q", res.Stderr)
	}
	var parsed search.ReindexResult
	if err := json.Unmarshal([]byte(res.Stdout), &parsed); err != nil {
		t.Fatalf("decode JSON output: %v\n%s", err, res.Stdout)
	}
	byPillar := map[search.Pillar]search.PillarResult{}
	for _, p := range parsed.Pillars {
		byPillar[p.Pillar] = p
	}
	if byPillar[search.PillarDrive].SkippedWorkspaces != 1 {
		t.Fatalf("drive skipped_workspaces = %d, want 1 (%+v)", byPillar[search.PillarDrive].SkippedWorkspaces, parsed)
	}
	if byPillar[search.PillarCalendar].Items != 1 {
		t.Fatalf("calendar items = %d, want 1 (%+v)", byPillar[search.PillarCalendar].Items, parsed)
	}

	// Existing drive_fts body must remain intact and calendar_fts must be rebuilt.
	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir})
	if err != nil {
		t.Fatalf("db.Open verify: %v", err)
	}
	defer store.Close()
	var driveHits, calHits int64
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM drive_fts WHERE drive_fts MATCH 'PreservedBodyToken5150'`).Scan(&driveHits); err != nil || driveHits != 1 {
		t.Fatalf("expected preserved drive body hit after unreachable-storage reindex, got %d (err=%v)", driveHits, err)
	}
	if err := store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM calendar_fts WHERE calendar_fts MATCH 'UnblockedCalToken5150'`).Scan(&calHits); err != nil || calHits != 1 {
		t.Fatalf("expected rebuilt calendar hit after unreachable-storage reindex, got %d (err=%v)", calHits, err)
	}
}

func TestSearchReindexCLIRebuildsAllPillarsOnStoppedInstance(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()

	// 1. Start a real Instance, populate all six pillars via HTTP/store, then stop it.
	ti := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	adminCookie, workspaceID := setupCLISearchAdmin(t, ti)

	// Drive text file (metadata + body extraction).
	cliUploadDriveFile(t, ti, adminCookie, "reindex-ledger.txt", "DriveLedgerToken7741 quarterly notes")

	// Note in default Notes folder (title, body, tag, property).
	cliPostJSON(t, ti, adminCookie, "/api/v1/notes", map[string]any{
		"name":    "ReindexFieldGuide.md",
		"content": "---\ntopic: ReindexPropToken8852\ntags:\n  - reindex-tag\n---\n# Field Guide\n\nNoteBodyToken8852 inside markdown.",
	}, http.StatusCreated)

	// Calendar + Event.
	calBody := cliPostJSON(t, ti, adminCookie, "/api/v1/calendars", map[string]any{
		"name": "Ops Calendar",
	}, http.StatusCreated)
	var calResp struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(calBody, &calResp); err != nil {
		t.Fatalf("decode calendar: %v", err)
	}
	cliPostJSON(t, ti, adminCookie, "/api/v1/calendar/events", map[string]any{
		"calendar_id": calResp.ID,
		"summary":     "CalendarSummitToken9963",
		"description": "Quarterly planning sync",
		"start":       "2027-04-10",
	}, http.StatusCreated)

	// Address Book + Contact.
	bookBody := cliPostJSON(t, ti, adminCookie, "/api/v1/address-books", map[string]any{
		"name": "Ops Contacts",
	}, http.StatusCreated)
	var bookResp struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(bookBody, &bookResp); err != nil {
		t.Fatalf("decode address book: %v", err)
	}
	contactBody := cliPostJSON(t, ti, adminCookie, "/api/v1/address-books/"+bookResp.ID+"/contacts", map[string]any{
		"first_name": "ContactAdaToken1124",
		"last_name":  "Lovelace",
		"details": []map[string]any{
			{"line": -1, "kind": "EMAIL", "label": "Work", "value": "ada.token1124@example.test"},
		},
	}, http.StatusCreated)
	var contactResp struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(contactBody, &contactResp); err != nil {
		t.Fatalf("decode contact: %v", err)
	}

	// Mail message + draft + correspondent.
	seedCLIMailSearchFixture(t, ti, workspaceID, "MailSubjectToken3345", "MailBodyToken3345", "MailDraftToken4456", "correspondent5567@example.test")

	// Task with Markdown description, tags, plain-text Waiting On, and Contact Waiting On.
	cliPostJSON(t, ti, adminCookie, "/api/v1/tasks", map[string]any{
		"title":       "TaskTitleToken7788",
		"description": "Review **TaskDescToken7788** checklist",
		"tags":        []string{"ops/taskreindex"},
		"waiting_on": []map[string]string{
			{"kind": "text", "label": "TaskWaitingTextToken7788"},
			{"kind": "contact", "target_id": contactResp.ID},
		},
	}, http.StatusCreated)

	// Stop the first Instance cleanly so the data directory is unlocked and closed.
	if hub := ti.Instance.SSE(); hub != nil {
		hub.Shutdown()
	}
	if adminHub := ti.Instance.AdminStream(); adminHub != nil {
		adminHub.Shutdown()
	}
	ti.Server.Close()
	if err := ti.Instance.Close(); err != nil {
		t.Fatalf("close first instance: %v", err)
	}

	// 2. Delete all search index rows directly from SQLite while stopped.
	wipeAllSearchIndexes := func() {
		t.Helper()
		store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir})
		if err != nil {
			t.Fatalf("db.Open for wipe: %v", err)
		}
		defer store.Close()
		stmts := []string{
			`DELETE FROM drive_fts`,
			`DELETE FROM drive_fts_entries`,
			`DELETE FROM notes_fts`,
			`DELETE FROM notes_fts_entries`,
			`DELETE FROM calendar_fts`,
			`DELETE FROM contacts_fts`,
			`DELETE FROM contacts_fts_entries`,
			`DELETE FROM mail_fts`,
			`DELETE FROM mail_fts_entries`,
			`DELETE FROM mail_draft_fts_entries`,
			`DELETE FROM mail_correspondents_fts`,
			`DELETE FROM tasks_fts`,
			`DELETE FROM tasks_fts_entries`,
		}
		for _, stmt := range stmts {
			if _, err := store.Writer().ExecContext(ctx, stmt); err != nil {
				t.Fatalf("wipe %q: %v", stmt, err)
			}
		}
	}
	countFTS := func(table string) int64 {
		t.Helper()
		store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir})
		if err != nil {
			t.Fatalf("db.Open for count: %v", err)
		}
		defer store.Close()
		var n int64
		if err := store.Reader().QueryRowContext(ctx, "SELECT COUNT(*) FROM "+table).Scan(&n); err != nil {
			t.Fatalf("count %s: %v", table, err)
		}
		return n
	}

	wipeAllSearchIndexes()
	for _, tbl := range []string{"drive_fts", "notes_fts", "calendar_fts", "contacts_fts", "mail_fts", "mail_correspondents_fts", "tasks_fts"} {
		if n := countFTS(tbl); n != 0 {
			t.Fatalf("expected %s to be empty after wipe, got %d", tbl, n)
		}
	}

	cli := newTestCLIWithDir(t, dataDir)

	// 3a. Single-pillar reindex (--pillar tasks) rebuilds only tasks_fts.
	tasksRes := cli.run("search", "reindex", "--pillar", "tasks")
	if tasksRes.ExitCode != 0 || tasksRes.Stderr != "" {
		t.Fatalf("tasks reindex failed: exit=%d stdout=%q stderr=%q", tasksRes.ExitCode, tasksRes.Stdout, tasksRes.Stderr)
	}
	if !strings.Contains(tasksRes.Stdout, "tasks: 1 item") {
		t.Fatalf("unexpected tasks reindex stdout:\n%s", tasksRes.Stdout)
	}
	if countFTS("tasks_fts") != 1 {
		t.Fatalf("expected tasks_fts to have 1 row after --pillar tasks, got %d", countFTS("tasks_fts"))
	}
	for _, tbl := range []string{"drive_fts", "notes_fts", "calendar_fts", "contacts_fts", "mail_fts", "mail_correspondents_fts"} {
		if n := countFTS(tbl); n != 0 {
			t.Fatalf("expected %s to stay empty after --pillar tasks, got %d", tbl, n)
		}
	}

	// 3b. Single-pillar reindex (--pillar calendar) rebuilds only calendar_fts.
	wipeAllSearchIndexes()
	calRes := cli.run("search", "reindex", "--pillar", "calendar")
	if calRes.ExitCode != 0 || calRes.Stderr != "" {
		t.Fatalf("calendar reindex failed: exit=%d stdout=%q stderr=%q", calRes.ExitCode, calRes.Stdout, calRes.Stderr)
	}
	if !strings.Contains(calRes.Stdout, "calendar: 1 item") {
		t.Fatalf("unexpected calendar reindex stdout:\n%s", calRes.Stdout)
	}
	if countFTS("calendar_fts") == 0 {
		t.Fatal("expected calendar_fts to be populated after --pillar calendar")
	}
	for _, tbl := range []string{"drive_fts", "notes_fts", "contacts_fts", "mail_fts", "mail_correspondents_fts", "tasks_fts"} {
		if n := countFTS(tbl); n != 0 {
			t.Fatalf("expected %s to stay empty after --pillar calendar, got %d", tbl, n)
		}
	}

	// 4. Wipe again and rebuild all pillars with --json.
	wipeAllSearchIndexes()
	allRes := cli.run("search", "reindex", "--json")
	if allRes.ExitCode != 0 || allRes.Stderr != "" {
		t.Fatalf("full reindex failed: exit=%d stdout=%q stderr=%q", allRes.ExitCode, allRes.Stdout, allRes.Stderr)
	}
	var parsed search.ReindexResult
	if err := json.Unmarshal([]byte(allRes.Stdout), &parsed); err != nil {
		t.Fatalf("decode JSON output: %v\n%s", err, allRes.Stdout)
	}
	if parsed.Pillar != search.PillarAll || len(parsed.Pillars) != 6 || parsed.Total < 6 {
		t.Fatalf("unexpected JSON summary: %+v", parsed)
	}

	// Verify CLI rebuilt every pillar's FTS rows BEFORE starting the server again
	// (proving the offline CLI itself rebuilt bodies, properties, tags, and waiting_on).
	{
		store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir})
		if err != nil {
			t.Fatalf("db.Open for pre-restart FTS check: %v", err)
		}
		for _, check := range []struct {
			name  string
			query string
		}{
			{"drive body", `SELECT COUNT(*) FROM drive_fts WHERE drive_fts MATCH 'DriveLedgerToken7741'`},
			{"note body", `SELECT COUNT(*) FROM notes_fts WHERE notes_fts MATCH 'NoteBodyToken8852'`},
			{"note property", `SELECT COUNT(*) FROM note_search_properties WHERE name_key = 'topic'`},
			{"calendar", `SELECT COUNT(*) FROM calendar_fts WHERE calendar_fts MATCH 'CalendarSummitToken9963'`},
			{"contacts", `SELECT COUNT(*) FROM contacts_fts WHERE contacts_fts MATCH 'ContactAdaToken1124'`},
			{"mail body", `SELECT COUNT(*) FROM mail_fts WHERE mail_fts MATCH 'MailBodyToken3345'`},
			{"mail draft", `SELECT COUNT(*) FROM mail_fts WHERE mail_fts MATCH 'MailDraftToken4456'`},
			{"mail correspondent", `SELECT COUNT(*) FROM mail_correspondents_fts WHERE mail_correspondents_fts MATCH 'correspondent5567'`},
			{"task title", `SELECT COUNT(*) FROM tasks_fts WHERE tasks_fts MATCH 'TaskTitleToken7788'`},
			{"task description", `SELECT COUNT(*) FROM tasks_fts WHERE tasks_fts MATCH 'TaskDescToken7788'`},
			{"task tag", `SELECT COUNT(*) FROM tasks_fts WHERE tasks_fts MATCH 'taskreindex'`},
			{"task waiting_on text", `SELECT COUNT(*) FROM tasks_fts WHERE tasks_fts MATCH 'TaskWaitingTextToken7788'`},
			{"task waiting_on contact", `SELECT COUNT(*) FROM tasks_fts WHERE tasks_fts MATCH 'ContactAdaToken1124'`},
		} {
			var n int64
			if err := store.Reader().QueryRowContext(ctx, check.query).Scan(&n); err != nil {
				_ = store.Close()
				t.Fatalf("pre-restart FTS check %s: %v", check.name, err)
			}
			if n == 0 {
				_ = store.Close()
				t.Fatalf("pre-restart FTS check %s returned 0 rows after CLI reindex", check.name)
			}
		}
		var auditCount int64
		if err := store.Reader().QueryRowContext(ctx,
			`SELECT COUNT(*) FROM audit_logs WHERE actor_type = 'cli' AND action = ?`,
			auditCLISearchReindexed,
		).Scan(&auditCount); err != nil {
			_ = store.Close()
			t.Fatalf("count cli audit logs: %v", err)
		}
		_ = store.Close()
		if auditCount != 3 {
			t.Fatalf("cli.search_reindex audit count = %d, want 3", auditCount)
		}
	}

	// 5. Start a fresh Instance on the same DataDir, wait for its startup Drive
	// scan to clear drive_indexing, and verify all six pillars are found again
	// through the real HTTP search endpoints.
	restarted := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	loginCookie := cliLoginAdmin(t, restarted)
	waitCLIDriveReady(t, restarted, loginCookie)

	assertSearchHit := func(query, pillar string) {
		t.Helper()
		resp, body := cliGetJSON(t, restarted, loginCookie, "/api/v1/search?q="+url.QueryEscape(query))
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("search %q: status=%d body=%s", query, resp.StatusCode, body)
		}
		var result map[string][]json.RawMessage
		if err := json.Unmarshal(body, &result); err != nil {
			t.Fatalf("decode search %q: %v", query, err)
		}
		if len(result[pillar]) == 0 {
			t.Fatalf("search %q returned 0 hits for pillar %q: %s", query, pillar, body)
		}
	}

	assertSearchHit("DriveLedgerToken7741", "drive")
	assertSearchHit("NoteBodyToken8852", "notes")
	assertSearchHit("notes:topic = ReindexPropToken8852", "notes")
	assertSearchHit("CalendarSummitToken9963", "calendar")
	assertSearchHit("ContactAdaToken1124", "contacts")
	assertSearchHit("MailBodyToken3345", "mail")
	assertSearchHit("MailDraftToken4456", "mail")
	assertSearchHit("TaskTitleToken7788", "tasks")
	assertSearchHit("TaskDescToken7788", "tasks")
	assertSearchHit("TaskWaitingTextToken7788", "tasks")
	assertSearchHit("tasks:tag:ops/taskreindex", "tasks")

	// Also confirm mail_correspondents_fts was rebuilt (recipient suggestions).
	suggResp, suggBody := cliGetJSON(t, restarted, loginCookie, "/api/v1/mail/recipient-suggestions?q=correspondent5567")
	if suggResp.StatusCode != http.StatusOK || !strings.Contains(string(suggBody), "correspondent5567@example.test") {
		t.Fatalf("recipient suggest after reindex: status=%d body=%s", suggResp.StatusCode, suggBody)
	}
}

func TestSearchReindexCLISemanticResetAndQueuedBackfill(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	dataDir := t.TempDir()

	embedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Model string   `json:"model"`
			Input []string `json:"input"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		type datum struct {
			Index     int       `json:"index"`
			Embedding []float32 `json:"embedding"`
		}
		resp := struct {
			Data []datum `json:"data"`
		}{Data: make([]datum, len(req.Input))}
		for i, text := range req.Input {
			lower := strings.ToLower(text)
			vec := []float32{0, 0, 0, 1}
			if strings.Contains(lower, "ripgrep") || strings.Contains(lower, "fast terminal tool") {
				vec = []float32{1, 0, 0, 0}
			}
			resp.Data[i] = datum{Index: i, Embedding: vec}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	}))
	t.Cleanup(embedSrv.Close)

	embEnv := map[string]string{
		"OUTPOST_AI_EMBEDDINGS_URL":   embedSrv.URL,
		"OUTPOST_AI_EMBEDDINGS_MODEL": "cli-semantic-reindex-model",
	}

	ti := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir), testutil.WithEnv(embEnv))
	adminCookie, workspaceID := setupCLISearchAdmin(t, ti)

	// Wait for active index promotion.
	var active embeddings.Index
	apiclient.Eventually(t, 30*time.Second, "active embedding index", func() bool {
		idx, ok, err := ti.Embeddings.ActiveIndex(ctx)
		if err != nil || !ok {
			return false
		}
		active = idx
		return true
	})

	cliUploadDriveFile(t, ti, adminCookie, "cli-sem-drive.txt", "Ripgrep drive body for CLI semantic reindex.")
	cliPostJSON(t, ti, adminCookie, "/api/v1/notes", map[string]any{
		"name":    "CLISemNote.md",
		"content": "Ripgrep note body for CLI semantic reindex.\n",
	}, http.StatusCreated)
	seedCLIMailSearchFixture(t, ti, workspaceID, "CLI Mail Subject", "Ripgrep mail body for CLI semantic reindex.", "CLIDraft", "cli-sem@example.test")
	if err := ti.Embeddings.WakeDirtyWorker(ctx); err != nil {
		t.Fatalf("WakeDirtyWorker: %v", err)
	}

	apiclient.Eventually(t, 30*time.Second, "all three semantic kinds embedded", func() bool {
		var notes, drives, mails int64
		_ = ti.DB.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM embedding_item_refs WHERE index_id = ? AND item_kind = 'note'`, active.ID).Scan(&notes)
		_ = ti.DB.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM embedding_item_refs WHERE index_id = ? AND item_kind = 'drive'`, active.ID).Scan(&drives)
		_ = ti.DB.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM embedding_item_refs WHERE index_id = ? AND item_kind = 'mail'`, active.ID).Scan(&mails)
		return notes == 1 && drives == 1 && mails == 1
	})

	// Stop the first Instance cleanly before running offline CLI reindex.
	if hub := ti.Instance.SSE(); hub != nil {
		hub.Shutdown()
	}
	if adminHub := ti.Instance.AdminStream(); adminHub != nil {
		adminHub.Shutdown()
	}
	ti.Server.Close()
	if err := ti.Instance.Close(); err != nil {
		t.Fatalf("close first instance: %v", err)
	}

	// Running offline CLI reindex WITHOUT embeddings env/config warns that
	// semantic vectors were left unchanged.
	unconfiguredCLI := newTestCLIWithDir(t, dataDir)
	warnRes := unconfiguredCLI.run("search", "reindex", "--pillar", "notes")
	if warnRes.ExitCode != 0 || !strings.Contains(warnRes.Stderr, "semantic vectors were left unchanged") {
		t.Fatalf("expected stderr warning when embeddings env omitted: exit=%d stdout=%q stderr=%q", warnRes.ExitCode, warnRes.Stdout, warnRes.Stderr)
	}

	// Run offline CLI reindex for notes only with embeddings configured.
	cli := newTestCLIWithDir(t, dataDir)
	cli.Env["OUTPOST_AI_EMBEDDINGS_URL"] = embedSrv.URL
	cli.Env["OUTPOST_AI_EMBEDDINGS_MODEL"] = "cli-semantic-reindex-model"
	res := cli.run("search", "reindex", "--pillar", "notes", "--json")
	if res.ExitCode != 0 || res.Stderr != "" {
		t.Fatalf("cli search reindex --pillar notes failed: exit=%d stdout=%q stderr=%q", res.ExitCode, res.Stdout, res.Stderr)
	}
	var parsed search.ReindexResult
	if err := json.Unmarshal([]byte(res.Stdout), &parsed); err != nil {
		t.Fatalf("decode JSON output: %v\n%s", err, res.Stdout)
	}
	if !parsed.SemanticBackfillEnqueued || len(parsed.Pillars) != 1 || parsed.Pillars[0].SemanticVectorsCleared != 1 {
		t.Fatalf("unexpected semantic CLI reindex result: %+v", parsed)
	}

	// Before restarting: note vector ref is cleared, drive & mail vector refs survive,
	// and an embeddings.backfill job is durably queued in jobs.
	{
		store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir})
		if err != nil {
			t.Fatalf("db.Open check: %v", err)
		}
		var notes, drives, mails, queuedBackfills int64
		_ = store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM embedding_item_refs WHERE index_id = ? AND item_kind = 'note'`, active.ID).Scan(&notes)
		_ = store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM embedding_item_refs WHERE index_id = ? AND item_kind = 'drive'`, active.ID).Scan(&drives)
		_ = store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM embedding_item_refs WHERE index_id = ? AND item_kind = 'mail'`, active.ID).Scan(&mails)
		_ = store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM jobs WHERE kind = ? AND status = 'queued'`, embeddings.JobKindBackfill).Scan(&queuedBackfills)
		_ = store.Close()
		if notes != 0 || drives != 1 || mails != 1 {
			t.Fatalf("post-CLI-reindex refs = (notes=%d, drive=%d, mail=%d), want (0, 1, 1)", notes, drives, mails)
		}
		if queuedBackfills != 1 {
			t.Fatalf("queued embeddings.backfill jobs = %d, want 1", queuedBackfills)
		}
	}

	// Restart Outpost with embeddings enabled (advancing FakeClock past the
	// CLI RealClock timestamp so the queued embeddings.backfill job is immediately due).
	restarted := testutil.NewTestInstance(t,
		testutil.WithDataDir(dataDir),
		testutil.WithEnv(embEnv),
		testutil.WithStartTime(time.Now().UTC().Add(time.Minute)),
	)
	loginCookie := cliLoginAdmin(t, restarted)
	waitCLIDriveReady(t, restarted, loginCookie)

	apiclient.Eventually(t, 30*time.Second, "note re-embedded by queued backfill after restart", func() bool {
		var notes int64
		_ = restarted.DB.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM embedding_item_refs WHERE index_id = ? AND item_kind = 'note'`, active.ID).Scan(&notes)
		return notes == 1
	})

	resp, body := cliGetJSON(t, restarted, loginCookie, "/api/v1/search?q="+url.QueryEscape("fast terminal tool"))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("semantic search after restart: status=%d body=%s", resp.StatusCode, body)
	}
	var searchOut map[string][]json.RawMessage
	if err := json.Unmarshal(body, &searchOut); err != nil {
		t.Fatalf("decode semantic search after restart: %v", err)
	}
	if len(searchOut["notes"]) != 1 || len(searchOut["drive"]) != 1 || len(searchOut["mail"]) != 1 {
		t.Fatalf("expected semantic hits across notes, drive, and mail after restart, got %s", body)
	}
}

func setupCLISearchAdmin(t *testing.T, ti *testutil.TestInstance) (*http.Cookie, string) {
	t.Helper()
	body, _ := json.Marshal(map[string]any{
		"email":        "cli-reindex@example.test",
		"username":     "clireindex",
		"display_name": "CLI Reindex Admin",
		"password":     "cli-reindex-password-123",
	})
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, ti.URL+"/api/v1/auth/setup", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("new setup request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", ti.URL)
	resp, err := ti.Client.Do(req)
	if err != nil {
		t.Fatalf("setup request: %v", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("setup status = %d body = %s", resp.StatusCode, raw)
	}
	cookieName := apiclient.SessionCookieName(ti)
	var sessionCookie *http.Cookie
	for _, c := range resp.Cookies() {
		if c.Name == cookieName {
			sessionCookie = c
			break
		}
	}
	if sessionCookie == nil {
		t.Fatalf("missing %s cookie from setup", cookieName)
	}
	var payload struct {
		User struct {
			WorkspaceID string `json:"workspace_id"`
		} `json:"user"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil || payload.User.WorkspaceID == "" {
		t.Fatalf("decode setup response: err=%v body=%s", err, raw)
	}
	return sessionCookie, payload.User.WorkspaceID
}

func cliLoginAdmin(t *testing.T, ti *testutil.TestInstance) *http.Cookie {
	t.Helper()
	body, _ := json.Marshal(map[string]any{
		"identifier": "cli-reindex@example.test",
		"password":   "cli-reindex-password-123",
	})
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, ti.URL+"/api/v1/auth/login", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("new login request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", ti.URL)
	resp, err := ti.Client.Do(req)
	if err != nil {
		t.Fatalf("login request: %v", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("login status = %d body = %s", resp.StatusCode, raw)
	}
	cookieName := apiclient.SessionCookieName(ti)
	for _, c := range resp.Cookies() {
		if c.Name == cookieName {
			return c
		}
	}
	t.Fatalf("missing %s cookie from login", cookieName)
	return nil
}

func cliPostJSON(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, path string, payload any, wantStatus int) []byte {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal %s: %v", path, err)
	}
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, ti.URL+path, bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("new POST %s: %v", path, err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", ti.URL)
	req.AddCookie(cookie)
	resp, err := ti.Client.Do(req)
	if err != nil {
		t.Fatalf("POST %s: %v", path, err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != wantStatus {
		t.Fatalf("POST %s status = %d, want %d: %s", path, resp.StatusCode, wantStatus, body)
	}
	return body
}

func cliGetJSON(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, path string) (*http.Response, []byte) {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, ti.URL+path, nil)
	if err != nil {
		t.Fatalf("new GET %s: %v", path, err)
	}
	req.AddCookie(cookie)
	resp, err := ti.Client.Do(req)
	if err != nil {
		t.Fatalf("GET %s: %v", path, err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp, body
}

func waitCLIDriveReady(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie) {
	t.Helper()
	if resp, _ := cliGetJSON(t, ti, cookie, "/api/v1/drive/items"); resp.StatusCode == http.StatusOK {
		return
	}
	streamCtx, cancel := context.WithCancel(t.Context())
	defer cancel()
	req, err := http.NewRequestWithContext(streamCtx, http.MethodGet, ti.URL+"/api/v1/events", nil)
	if err != nil {
		t.Fatalf("new SSE request: %v", err)
	}
	req.AddCookie(cookie)
	resp, err := ti.Client.Do(req)
	if err != nil {
		t.Fatalf("open SSE stream: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("SSE status = %d", resp.StatusCode)
	}
	// Re-check after subscribing in case the startup scan finished before SSE connected.
	if checkResp, _ := cliGetJSON(t, ti, cookie, "/api/v1/drive/items"); checkResp.StatusCode == http.StatusOK {
		return
	}
	scanner := bufio.NewScanner(resp.Body)
	var eventName string
	for scanner.Scan() {
		line := scanner.Text()
		if name, ok := strings.CutPrefix(line, "event: "); ok {
			eventName = strings.TrimSpace(name)
			continue
		}
		if data, ok := strings.CutPrefix(line, "data: "); ok {
			if eventName == "sync.status" && strings.Contains(data, `"drive"`) && strings.Contains(data, `"idle"`) {
				return
			}
			eventName = ""
		}
	}
	if err := scanner.Err(); err != nil {
		t.Fatalf("read SSE stream waiting for Drive startup scan: %v", err)
	}
	t.Fatal("SSE stream ended before Drive startup scan finished")
}

func waitCLIDriveBodyIndexed(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, token string) {
	t.Helper()
	hasHit := func() bool {
		resp, body := cliGetJSON(t, ti, cookie, "/api/v1/search?q="+url.QueryEscape("drive:"+token))
		return resp.StatusCode == http.StatusOK && strings.Contains(string(body), "preserved.txt")
	}
	if hasHit() {
		return
	}
	streamCtx, cancel := context.WithCancel(t.Context())
	defer cancel()
	req, err := http.NewRequestWithContext(streamCtx, http.MethodGet, ti.URL+"/api/v1/admin/events", nil)
	if err != nil {
		t.Fatalf("new admin SSE request: %v", err)
	}
	req.AddCookie(cookie)
	resp, err := ti.Client.Do(req)
	if err != nil {
		t.Fatalf("open admin SSE stream: %v", err)
	}
	defer resp.Body.Close()
	if hasHit() {
		return
	}
	scanner := bufio.NewScanner(resp.Body)
	for scanner.Scan() {
		line := scanner.Text()
		if strings.HasPrefix(line, "data: ") && strings.Contains(line, `"drive.search.extract"`) && strings.Contains(line, `"succeeded"`) {
			if hasHit() {
				return
			}
		}
	}
	if err := scanner.Err(); err != nil {
		t.Fatalf("read admin SSE stream waiting for drive body extraction: %v", err)
	}
	t.Fatalf("admin SSE stream ended before %q was indexed", token)
}

func cliUploadDriveFile(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, name, content string) {
	t.Helper()
	uploadURL := ti.URL + "/api/v1/drive/items/upload?" + (url.Values{"name": {name}}).Encode()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, uploadURL, strings.NewReader(content))
	if err != nil {
		t.Fatalf("new upload req: %v", err)
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("Origin", ti.URL)
	req.AddCookie(cookie)
	resp, err := ti.Client.Do(req)
	if err != nil {
		t.Fatalf("upload req: %v", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("upload %s status = %d: %s", name, resp.StatusCode, body)
	}
}

func seedCLIMailSearchFixture(t *testing.T, ti *testutil.TestInstance, workspaceID, subject, textBody, draftToken, correspondentAddr string) {
	t.Helper()
	now := ti.Clock.Now().UTC()
	nowStr := db.FormatTime(now)
	acctID := id.MustNew(id.PrefixMailAccount)
	folderID := id.MustNew(id.PrefixMailFolder)
	msgID := id.MustNew(id.PrefixMessage)
	draftID := id.MustNew(id.PrefixMailDraft)

	if err := ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.DB().ExecContext(ctx, `
INSERT INTO mail_accounts (
    id, workspace_id, name, email, color, provider, protocol, auth_kind,
    imap_host, imap_port, imap_security, imap_username,
    smtp_host, smtp_port, smtp_security, smtp_username,
    state, created_at, updated_at
) VALUES (?, ?, 'Ops Mail', 'cli-reindex@example.test', '#2563eb', 'generic', 'imap', 'password',
          'imap.example.test', 993, 'tls', 'cli-reindex@example.test',
          'smtp.example.test', 465, 'tls', 'cli-reindex@example.test',
          'ready', ?, ?)`,
			acctID, workspaceID, nowStr, nowStr,
		); err != nil {
			return err
		}
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID:            folderID,
			WorkspaceID:   workspaceID,
			MailAccountID: acctID,
			ImapName:      "INBOX",
			DisplayName:   "Inbox",
			Delimiter:     "/",
			Role:          "inbox",
			Uidvalidity:   1,
			LastSyncedUid: 1,
			UnreadCount:   1,
			TotalCount:    1,
			LastSyncedAt:  nowStr,
			CreatedAt:     nowStr,
			UpdatedAt:     nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
			ID:                msgID,
			WorkspaceID:       workspaceID,
			MailAccountID:     acctID,
			FolderID:          folderID,
			Uidvalidity:       1,
			Uid:               1,
			MessageIDHeader:   "cli-reindex-msg@example.test",
			ReferencesJson:    "[]",
			Subject:           subject,
			FromName:          "Correspondent",
			FromAddress:       correspondentAddr,
			FromJson:          `[{"name":"Correspondent","address":"` + correspondentAddr + `"}]`,
			ToJson:            `[{"address":"cli-reindex@example.test"}]`,
			CcJson:            "[]",
			BccJson:           "[]",
			ReplyToJson:       "[]",
			SentAt:            now.Format(time.RFC3339),
			ReceivedAt:        nowStr,
			SizeBytes:         int64(len(textBody)),
			FlagsJson:         "[]",
			IsRead:            0,
			BodyStructureJson: "{}",
			AttachmentsJson:   "[]",
			Snippet:           textBody,
			TextBody:          textBody,
			RawBlobSha256:     "",
			BodyFetched:       1,
			CreatedAt:         nowStr,
			UpdatedAt:         nowStr,
		}); err != nil {
			return err
		}
		_, err := q.DB().ExecContext(ctx, `
INSERT INTO mail_drafts (
    id, workspace_id, mail_account_id, to_json, cc_json, bcc_json,
    subject, body_html, body_text, snippet, version, created_at, updated_at
) VALUES (?, ?, ?, '[{"address":"bob@example.test"}]', '[]', '[]',
          ?, '<p>draft</p>', ?, ?, 1, ?, ?)`,
			draftID, workspaceID, acctID, draftToken, draftToken, draftToken, nowStr, nowStr,
		)
		return err
	}); err != nil {
		t.Fatalf("seed mail fixture: %v", err)
	}
}
