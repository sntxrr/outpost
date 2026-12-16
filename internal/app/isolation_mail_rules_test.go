package app_test

import (
	"net/http"
	"slices"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
)

const mailRulesPath = "/api/v1/mail/rules"

func listMailRulesHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie) []mail.MailRuleResource {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailRulesPath, nil, cookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	return decodeIsolation[struct {
		Items []mail.MailRuleResource `json:"items"`
	}](t, raw).Items
}

func listMailRuleIDsHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie) []string {
	t.Helper()
	rules := listMailRulesHTTP(t, f, cookie)
	ids := make([]string, len(rules))
	for i, r := range rules {
		ids[i] = r.ID
	}
	return ids
}

func createMailRuleHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, payload map[string]any, wantStatus int, wantCode string) mail.MailRuleResource {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailRulesPath, payload, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, wantStatus, wantCode)
	if wantStatus != http.StatusCreated {
		return mail.MailRuleResource{}
	}
	out := decodeIsolation[mail.MailRuleResource](t, raw)
	if !id.IsValid(id.PrefixMailRule, out.ID) || resp.Header.Get("ETag") != out.ETag || resp.Header.Get("Location") != mailRulesPath+"/"+out.ID {
		t.Fatalf("created rule %+v, ETag %q, Location %q", out, resp.Header.Get("ETag"), resp.Header.Get("Location"))
	}
	return out
}

func seedMailFolderForIsolation(t *testing.T, f isolationFixture, workspaceID, accountID, name, role string) string {
	t.Helper()
	folderID := id.MustNew(id.PrefixMailFolder)
	now := db.FormatTime(f.ti.Clock.Now().UTC())
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_folders (id, workspace_id, mail_account_id, imap_name, display_name, delimiter, role, detected_role, selectable, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, '/', ?, ?, 1, ?, ?)`,
		folderID, workspaceID, accountID, name, name, role, role, now, now); err != nil {
		t.Fatalf("seed mail folder %s: %v", name, err)
	}
	return folderID
}

// Cross-Workspace isolation cases for the Mail Rule endpoints that take an ID
// in the path or request body.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, mailRulesPath}: {
			target:  mailRuleCreateIsolationTarget,
			allowed: http.StatusCreated,
		},
		{http.MethodPatch, mailRulesPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				target := mailRuleIsolationTarget(t, f)
				target.payload = map[string]any{
					"name":    "Tampered rule",
					"enabled": false,
				}
				return target
			},
			allowed: http.StatusOK,
		},
		{http.MethodDelete, mailRulesPath + "/{id}"}: {
			target:  mailRuleIsolationTarget,
			allowed: http.StatusNoContent,
		},
		{http.MethodPut, mailRulesPath + "/order"}: {
			target:  mailRuleReorderIsolationTarget,
			allowed: http.StatusOK,
		},
		{http.MethodPost, mailRulesPath + "/{id}/run"}: {
			target:  mailRuleRunIsolationTarget,
			allowed: http.StatusOK,
		},
	})
}

func mailRuleCreateIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Rules Acct",
		"email":         "alice-rules@example.test",
		"color":         "#3b82f6",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice-rules@example.test",
		"imap_password": "alice-secret-password",
	})
	folderID := seedMailFolderForIsolation(t, f, f.alice.WorkspaceID, acct.ID, "Receipts", "")
	before := listMailRuleIDsHTTP(t, f, f.aliceCookie)
	return isolationTarget{
		id: acct.ID,
		payload: map[string]any{
			"name":            "File receipts",
			"mail_account_id": acct.ID,
			"match_mode":      "all",
			"conditions": []map[string]any{
				{"field": "subject", "operator": "contains", "value": "receipt"},
			},
			"actions": []map[string]any{
				{"type": "move_to_folder", "folder_id": folderID},
			},
		},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			if got := listMailRuleIDsHTTP(t, f, f.aliceCookie); !slices.Equal(got, before) {
				t.Fatalf("cross-Workspace POST changed Alice's rules: got %v, want %v", got, before)
			}
		},
	}
}

func mailRuleIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	rule := createMailRuleHTTP(t, f, f.aliceCookie, map[string]any{
		"name":       "Alice VIP",
		"match_mode": "all",
		"conditions": []map[string]any{
			{"field": "from", "operator": "contains", "value": "boss@example.test"},
		},
		"actions": []map[string]any{
			{"type": "star"},
		},
	}, http.StatusCreated, "")
	return isolationTarget{
		id:      rule.ID,
		headers: map[string]string{"If-Match": rule.ETag},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			var got mail.MailRuleResource
			for _, r := range listMailRulesHTTP(t, f, f.aliceCookie) {
				if r.ID == rule.ID {
					got = r
				}
			}
			if got.ID != rule.ID || got.Name != "Alice VIP" || !got.Enabled || got.ETag != rule.ETag {
				t.Fatalf("cross-Workspace call changed Alice's rule: %+v", got)
			}
		},
	}
}

func mailRuleReorderIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	first := createMailRuleHTTP(t, f, f.aliceCookie, map[string]any{
		"name":       "Alice Order 1",
		"match_mode": "all",
		"conditions": []map[string]any{{"field": "subject", "operator": "contains", "value": "one"}},
		"actions":    []map[string]any{{"type": "mark_read"}},
	}, http.StatusCreated, "")
	createMailRuleHTTP(t, f, f.aliceCookie, map[string]any{
		"name":       "Alice Order 2",
		"match_mode": "all",
		"conditions": []map[string]any{{"field": "subject", "operator": "contains", "value": "two"}},
		"actions":    []map[string]any{{"type": "star"}},
	}, http.StatusCreated, "")
	before := listMailRuleIDsHTTP(t, f, f.aliceCookie)
	reordered := slices.Clone(before)
	slices.Reverse(reordered)
	return isolationTarget{
		id:      first.ID,
		payload: map[string]any{"rule_ids": reordered},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			if got := listMailRuleIDsHTTP(t, f, f.aliceCookie); !slices.Equal(got, before) {
				t.Fatalf("cross-Workspace reorder mutated Alice's rule order: got %v, want %v", got, before)
			}
		},
	}
}

func mailRuleRunIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Run Acct",
		"email":         "alice-run@example.test",
		"color":         "#10b981",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice-run@example.test",
		"imap_password": "alice-secret-password",
	})
	inboxID := seedMailFolderForIsolation(t, f, f.alice.WorkspaceID, acct.ID, "INBOX", mail.RoleInbox)
	msgID := id.MustNew(id.PrefixMessage)
	threadID := id.MustNew(id.PrefixThread)
	now := db.FormatTime(f.ti.Clock.Now().UTC())
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			subject, from_name, from_address, from_json, received_at, sort_at,
			is_read, is_flagged, body_fetched, created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, 10, ?, 'Run target', 'Boss', 'boss@example.test', '[{"name":"Boss","address":"boss@example.test"}]', ?, ?, 0, 0, 1, ?, ?)`,
		msgID, f.alice.WorkspaceID, acct.ID, inboxID, threadID, now, now, now, now); err != nil {
		t.Fatalf("seed alice inbox message: %v", err)
	}
	rule := createMailRuleHTTP(t, f, f.aliceCookie, map[string]any{
		"name":            "Alice Run Rule",
		"mail_account_id": acct.ID,
		"match_mode":      "all",
		"conditions":      []map[string]any{{"field": "from", "operator": "contains", "value": "boss@example.test"}},
		"actions":         []map[string]any{{"type": "mark_read"}, {"type": "star"}},
	}, http.StatusCreated, "")

	return isolationTarget{
		id:      rule.ID,
		payload: map[string]any{"dry_run": false},
		assertUnchanged: func(t *testing.T) {
			t.Helper()
			var isRead, isFlagged int
			if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
				`SELECT is_read, is_flagged FROM mail_messages WHERE workspace_id = ? AND id = ?`,
				f.alice.WorkspaceID, msgID).Scan(&isRead, &isFlagged); err != nil {
				t.Fatalf("read alice message: %v", err)
			}
			if isRead != 0 || isFlagged != 0 {
				t.Fatalf("cross-Workspace run mutated Alice's message: is_read=%d is_flagged=%d", isRead, isFlagged)
			}
			for _, r := range listMailRulesHTTP(t, f, f.aliceCookie) {
				if r.ID == rule.ID && r.MatchCount != 0 {
					t.Fatalf("cross-Workspace run incremented Alice's rule match_count to %d", r.MatchCount)
				}
			}
		},
	}
}

// TestMailRulesWorkspaceListIsolation verifies that GET /api/v1/mail/rules never
// leaks rules across Workspaces (including to Admins) and that missing or stale
// If-Match headers on another Workspace's rule still return 404.
func TestMailRulesWorkspaceListIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailRulesPath, nil, nil, nil)
	assertAccountStatus(t, resp, raw, http.StatusUnauthorized, "unauthenticated")

	aliceRule := createMailRuleHTTP(t, f, f.aliceCookie, map[string]any{
		"name":       "Alice Rule",
		"match_mode": "all",
		"conditions": []map[string]any{{"field": "from", "operator": "contains", "value": "alice-list@example.test"}},
		"actions":    []map[string]any{{"type": "archive"}},
	}, http.StatusCreated, "")
	bobRule := createMailRuleHTTP(t, f, f.bobCookie, map[string]any{
		"name":       "Bob Rule",
		"match_mode": "any",
		"conditions": []map[string]any{{"field": "has_attachment", "operator": "is_true"}},
		"actions":    []map[string]any{{"type": "star"}},
	}, http.StatusCreated, "")

	if got := listMailRuleIDsHTTP(t, f, f.aliceCookie); !slices.Equal(got, []string{aliceRule.ID}) {
		t.Fatalf("Alice rules = %v, want [%s]", got, aliceRule.ID)
	}
	if got := listMailRuleIDsHTTP(t, f, f.bobCookie); !slices.Equal(got, []string{bobRule.ID}) {
		t.Fatalf("Bob rules = %v, want [%s]", got, bobRule.ID)
	}
	if got := listMailRuleIDsHTTP(t, f, f.adminCookie); len(got) != 0 {
		t.Fatalf("Admin rules = %v, want empty", got)
	}

	// Missing If-Match on PATCH: 428 for Alice, 404 for Bob and Admin.
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, mailRulesPath+"/"+aliceRule.ID, map[string]any{"name": "Renamed"}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusPreconditionRequired, "if_match_required")
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		resp, raw = doJSONReq(t, f.ti, http.MethodPatch, mailRulesPath+"/"+aliceRule.ID, map[string]any{"name": "Renamed"}, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	}

	// Stale If-Match on DELETE: 412 for Alice, 404 for Bob and Admin.
	staleHeaders := sameOriginHeaders(f.ti)
	staleHeaders["If-Match"] = `"mrl_stale-999"`
	resp, raw = doJSONReq(t, f.ti, http.MethodDelete, mailRulesPath+"/"+aliceRule.ID, nil, f.aliceCookie, staleHeaders)
	assertAccountStatus(t, resp, raw, http.StatusPreconditionFailed, "version_conflict")
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		resp, raw = doJSONReq(t, f.ti, http.MethodDelete, mailRulesPath+"/"+aliceRule.ID, nil, cookie, staleHeaders)
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	}
}

// TestMailRulesReorderIsolation checks PUT /api/v1/mail/rules/order with
// cross-Workspace rule IDs alone or mixed with the caller's own rule IDs.
func TestMailRulesReorderIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	mk := func(cookie *http.Cookie, name string) mail.MailRuleResource {
		t.Helper()
		return createMailRuleHTTP(t, f, cookie, map[string]any{
			"name":       name,
			"match_mode": "all",
			"conditions": []map[string]any{{"field": "subject", "operator": "contains", "value": name}},
			"actions":    []map[string]any{{"type": "mark_read"}},
		}, http.StatusCreated, "")
	}

	alice1 := mk(f.aliceCookie, "Alice 1")
	alice2 := mk(f.aliceCookie, "Alice 2")
	bob1 := mk(f.bobCookie, "Bob 1")
	bob2 := mk(f.bobCookie, "Bob 2")

	for _, payload := range [][]string{
		{alice2.ID, alice1.ID},
		{bob1.ID, alice1.ID},
		{bob2.ID, bob1.ID, alice1.ID},
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodPut, mailRulesPath+"/order", map[string]any{
			"rule_ids": payload,
		}, f.bobCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	}

	if got := listMailRuleIDsHTTP(t, f, f.aliceCookie); !slices.Equal(got, []string{alice1.ID, alice2.ID}) {
		t.Fatalf("Alice order mutated after Bob's 404 calls: %v", got)
	}
	if got := listMailRuleIDsHTTP(t, f, f.bobCookie); !slices.Equal(got, []string{bob1.ID, bob2.ID}) {
		t.Fatalf("Bob order mutated after Bob's 404 calls: %v", got)
	}

	resp, body := doJSONReq(t, f.ti, http.MethodPut, mailRulesPath+"/order", map[string]any{
		"rule_ids": []string{alice2.ID, alice1.ID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if got := listMailRuleIDsHTTP(t, f, f.aliceCookie); !slices.Equal(got, []string{alice2.ID, alice1.ID}) {
		t.Fatalf("Alice order after reorder = %v", got)
	}
	if got := listMailRuleIDsHTTP(t, f, f.bobCookie); !slices.Equal(got, []string{bob1.ID, bob2.ID}) {
		t.Fatalf("Bob order changed when Alice reordered: %v", got)
	}
}

// TestMailRulesNestedFolderAndAccountIsolation explicitly verifies that
// cross-Workspace mail_account_id and nested actions[].folder_id references
// are rejected with 404 on both POST and PATCH without mutating any rule.
func TestMailRulesNestedFolderAndAccountIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	aliceAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice Mail",
		"email":         "alice-nested@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice-nested@example.test",
		"imap_password": "secret",
	})
	bobAcct := createMailAccountHTTP(t, f, f.bobCookie, map[string]any{
		"name":          "Bob Mail",
		"email":         "bob-nested@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "bob-nested@example.test",
		"imap_password": "secret",
	})

	aliceFolderID := seedMailFolderForIsolation(t, f, f.alice.WorkspaceID, aliceAcct.ID, "Alice Archive Custom", "")
	bobFolderID := seedMailFolderForIsolation(t, f, f.bob.WorkspaceID, bobAcct.ID, "Bob Custom", "")

	// Bob creates a valid rule on his own account/folder.
	bobRule := createMailRuleHTTP(t, f, f.bobCookie, map[string]any{
		"name":            "Bob Valid",
		"mail_account_id": bobAcct.ID,
		"match_mode":      "all",
		"conditions":      []map[string]any{{"field": "subject", "operator": "contains", "value": "invoice"}},
		"actions":         []map[string]any{{"type": "move_to_folder", "folder_id": bobFolderID}},
	}, http.StatusCreated, "")

	// 1. POST with cross-Workspace mail_account_id (Bob and Admin targeting Alice's account).
	for _, cookie := range []*http.Cookie{f.bobCookie, f.adminCookie} {
		createMailRuleHTTP(t, f, cookie, map[string]any{
			"name":            "Cross Acct",
			"mail_account_id": aliceAcct.ID,
			"match_mode":      "all",
			"conditions":      []map[string]any{{"field": "subject", "operator": "contains", "value": "hi"}},
			"actions":         []map[string]any{{"type": "archive"}},
		}, http.StatusNotFound, "not_found")
	}

	// 2. POST with Bob's own mail_account_id + Alice's nested actions[].folder_id.
	createMailRuleHTTP(t, f, f.bobCookie, map[string]any{
		"name":            "Cross Nested Folder",
		"mail_account_id": bobAcct.ID,
		"match_mode":      "all",
		"conditions":      []map[string]any{{"field": "subject", "operator": "contains", "value": "hi"}},
		"actions":         []map[string]any{{"type": "move_to_folder", "folder_id": aliceFolderID}},
	}, http.StatusNotFound, "not_found")

	// 3. PATCH Bob's own rule with Alice's mail_account_id (and compatible action).
	bobHeaders := sameOriginHeaders(f.ti)
	bobHeaders["If-Match"] = bobRule.ETag
	resp, raw := doJSONReq(t, f.ti, http.MethodPatch, mailRulesPath+"/"+bobRule.ID, map[string]any{
		"mail_account_id": aliceAcct.ID,
		"actions":         []map[string]any{{"type": "star"}},
	}, f.bobCookie, bobHeaders)
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")

	// 4. PATCH Bob's own rule keeping Bob's mail_account_id but pointing actions[].folder_id at Alice's folder.
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, mailRulesPath+"/"+bobRule.ID, map[string]any{
		"actions": []map[string]any{{"type": "move_to_folder", "folder_id": aliceFolderID}},
	}, f.bobCookie, bobHeaders)
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")

	// Verify neither Workspace was mutated.
	if got := listMailRulesHTTP(t, f, f.aliceCookie); len(got) != 0 {
		t.Fatalf("Alice rules mutated by cross-Workspace attempts: %+v", got)
	}
	bobRules := listMailRulesHTTP(t, f, f.bobCookie)
	if len(bobRules) != 1 || bobRules[0].ID != bobRule.ID || bobRules[0].ETag != bobRule.ETag || bobRules[0].Actions[0].FolderID != bobFolderID {
		t.Fatalf("Bob rule mutated by failed cross-Workspace PATCH: %+v", bobRules)
	}
}

func listMailRuleRunsHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie) []mail.MailRuleRunResource {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailRulesPath+"/runs", nil, cookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	return decodeIsolation[struct {
		Items []mail.MailRuleRunResource `json:"items"`
	}](t, raw).Items
}

// TestMailRuleRunsWorkspaceListIsolation verifies that GET /api/v1/mail/rules/runs
// requires authentication, isolates completed/failed runs strictly per Workspace
// (never leaking to another User or Admin), and excludes non-terminal queued/running rows.
func TestMailRuleRunsWorkspaceListIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailRulesPath+"/runs", nil, nil, nil)
	assertAccountStatus(t, resp, raw, http.StatusUnauthorized, "unauthenticated")

	now := db.FormatTime(f.ti.Clock.Now().UTC())
	aliceDoneID := id.MustNew(id.PrefixMailRuleRun)
	aliceQueuedID := id.MustNew(id.PrefixMailRuleRun)
	bobFailedID := id.MustNew(id.PrefixMailRuleRun)

	for _, seed := range []struct {
		id          string
		wsID        string
		ruleName    string
		status      string
		completedAt any
	}{
		{aliceDoneID, f.alice.WorkspaceID, "Alice receipts", "completed", now},
		{aliceQueuedID, f.alice.WorkspaceID, "Alice in progress", "queued", nil},
		{bobFailedID, f.bob.WorkspaceID, "Bob newsletters", "failed", now},
	} {
		if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
			`INSERT INTO mail_rule_runs (id, workspace_id, rule_id, rule_name, dest_folder_id, status, applied_count, skipped_count, completed_at, created_at)
			 VALUES (?, ?, NULL, ?, '', ?, 42, 0, ?, ?)`,
			seed.id, seed.wsID, seed.ruleName, seed.status, seed.completedAt, now); err != nil {
			t.Fatalf("seed mail_rule_runs %s: %v", seed.ruleName, err)
		}
	}

	aliceRuns := listMailRuleRunsHTTP(t, f, f.aliceCookie)
	if len(aliceRuns) != 1 || aliceRuns[0].ID != aliceDoneID || aliceRuns[0].RuleName != "Alice receipts" {
		t.Fatalf("Alice rule runs = %+v, want only [%s]", aliceRuns, aliceDoneID)
	}
	bobRuns := listMailRuleRunsHTTP(t, f, f.bobCookie)
	if len(bobRuns) != 1 || bobRuns[0].ID != bobFailedID || bobRuns[0].Status != "failed" {
		t.Fatalf("Bob rule runs = %+v, want only [%s]", bobRuns, bobFailedID)
	}
	if adminRuns := listMailRuleRunsHTTP(t, f, f.adminCookie); len(adminRuns) != 0 {
		t.Fatalf("Admin rule runs = %+v, want empty", adminRuns)
	}
}
