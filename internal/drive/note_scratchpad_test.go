package drive_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

func getScratchpadHTTP(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie) drive.ScratchpadDocument {
	t.Helper()
	resp, body := apiclient.DoJSON(t, ti, http.MethodGet, notesBasePath+"/scratchpad", nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if resp.Header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("unexpected Cache-Control: %q", resp.Header.Get("Cache-Control"))
	}
	doc := apiclient.Decode[drive.ScratchpadDocument](t, body)
	if doc.ETag == "" || resp.Header.Get("ETag") != doc.ETag {
		t.Fatalf("invalid Scratchpad response: %+v (ETag header=%q)", doc, resp.Header.Get("ETag"))
	}
	return doc
}

func saveScratchpadHTTP(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie, ifMatch, content string) drive.ScratchpadDocument {
	t.Helper()
	headers := apiclient.SameOriginHeaders(ti)
	headers["If-Match"] = ifMatch
	resp, body := apiclient.DoJSON(t, ti, http.MethodPut, notesBasePath+"/scratchpad", map[string]string{
		"content": content,
	}, cookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if resp.Header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("unexpected Cache-Control: %q", resp.Header.Get("Cache-Control"))
	}
	doc := apiclient.Decode[drive.ScratchpadDocument](t, body)
	if doc.ETag == "" || resp.Header.Get("ETag") != doc.ETag || doc.Content != content || doc.UpdatedAt == nil {
		t.Fatalf("invalid saved Scratchpad response: %+v (ETag header=%q)", doc, resp.Header.Get("ETag"))
	}
	return doc
}

func listNotesHTTP(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie) drive.NoteList {
	t.Helper()
	resp, body := apiclient.DoJSON(t, ti, http.MethodGet, notesBasePath, nil, cookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	return apiclient.Decode[drive.NoteList](t, body)
}

func TestScratchpadPathSafety(t *testing.T) {
	t.Parallel()
	valid := []string{"wsp_0193a5b0-1234-7000-8000-000000000001", "ws_alice", "workspace-123"}
	for _, id := range valid {
		if !drive.IsSafeScratchpadWorkspaceID(id) {
			t.Errorf("IsSafeScratchpadWorkspaceID(%q) = false, want true", id)
		}
		got, err := drive.ScratchpadPath("/var/lib/outpost", id)
		if err != nil {
			t.Errorf("ScratchpadPath(%q): %v", id, err)
		}
		want := filepath.Join("/var/lib/outpost", "scratchpads", id+".md")
		if got != want {
			t.Errorf("ScratchpadPath(%q) = %q, want %q", id, got, want)
		}
	}

	invalid := []string{
		"",
		".",
		"..",
		"../secret",
		"a/b",
		`a\b`,
		"ws\x00evil",
		"ws space",
		"ws.md",
		strings.Repeat("a", 129),
	}
	for _, id := range invalid {
		if drive.IsSafeScratchpadWorkspaceID(id) {
			t.Errorf("IsSafeScratchpadWorkspaceID(%q) = true, want false", id)
		}
		if _, err := drive.ScratchpadPath("/var/lib/outpost", id); err == nil {
			t.Errorf("ScratchpadPath(%q) succeeded, want error", id)
		}
	}
	if _, err := drive.ScratchpadPath("", "ws_alice"); err == nil {
		t.Error("ScratchpadPath with empty dataDir succeeded, want error")
	}
}

func TestScratchpadPrivateDiskStorageConcurrencySSEAndLifecycle(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)

	scratchPath, err := drive.ScratchpadPath(f.TI.DataDir, f.Alice.WorkspaceID)
	if err != nil {
		t.Fatalf("ScratchpadPath: %v", err)
	}

	// Untouched GET returns empty content and deterministic strong ETag without creating a file.
	initial := getScratchpadHTTP(t, f.TI, f.AliceCookie)
	if initial.Content != "" || initial.UpdatedAt != nil {
		t.Fatalf("unexpected initial Scratchpad: %+v", initial)
	}
	if _, err := os.Stat(scratchPath); !os.IsNotExist(err) {
		t.Fatalf("GET on untouched Scratchpad created file on disk: err=%v", err)
	}

	// Missing and malformed If-Match are rejected.
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/scratchpad", map[string]string{
		"content": "no if-match",
	}, f.AliceCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusPreconditionRequired, "if_match_required")

	badHeaders := apiclient.SameOriginHeaders(f.TI)
	badHeaders["If-Match"] = "not-a-strong-etag"
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/scratchpad", map[string]string{
		"content": "bad if-match",
	}, f.AliceCookie, badHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "invalid_if_match")

	// Save writes private file under <data_dir>/scratchpads/<workspace_id>.md (0700 dir, 0600 file),
	// never touches Drive Notes/ or note_pins, and publishes a sync/SSE change.
	saved := saveScratchpadHTTP(t, f.TI, f.AliceCookie, initial.ETag, "# Quick note\n\n- [ ] Ship it\n")
	if saved.ETag == initial.ETag {
		t.Fatalf("expected ETag to change after save, stayed %q", saved.ETag)
	}

	dirInfo, err := os.Stat(filepath.Dir(scratchPath))
	if err != nil {
		t.Fatalf("stat scratchpads dir: %v", err)
	}
	if perm := dirInfo.Mode().Perm(); perm != 0o700 {
		t.Fatalf("scratchpads dir perm = %#o, want 0700", perm)
	}
	fileInfo, err := os.Stat(scratchPath)
	if err != nil {
		t.Fatalf("stat scratchpad file: %v", err)
	}
	if perm := fileInfo.Mode().Perm(); perm != 0o600 {
		t.Fatalf("scratchpad file perm = %#o, want 0600", perm)
	}
	diskBytes, err := os.ReadFile(scratchPath)
	if err != nil {
		t.Fatalf("read scratchpad file: %v", err)
	}
	if string(diskBytes) != "# Quick note\n\n- [ ] Ship it\n" {
		t.Fatalf("disk bytes = %q, want saved content", string(diskBytes))
	}

	// Never creates Notes/Scratchpad.md in Drive or pins anything in Notes.
	aliceDriveNotes := filepath.Join(f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID), "Notes", "Scratchpad.md")
	if _, err := os.Stat(aliceDriveNotes); !os.IsNotExist(err) {
		t.Fatalf("Scratchpad unexpectedly appeared in Drive Notes/: err=%v", err)
	}
	if list := listNotesHTTP(t, f.TI, f.AliceCookie); len(list.Items) != 0 {
		t.Fatalf("Scratchpad unexpectedly appeared in Notes listing: %+v", list.Items)
	}
	var pinCount int
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM note_pins WHERE workspace_id = ?`, f.Alice.WorkspaceID).Scan(&pinCount); err != nil {
		t.Fatalf("count note_pins: %v", err)
	}
	if pinCount != 0 {
		t.Fatalf("expected 0 note_pins, got %d", pinCount)
	}

	// Verify workspace_changes recorded the realtime scratchpad change.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/sync/changes?pillars=notes", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	var changes struct {
		Items []struct {
			Pillar       string `json:"pillar"`
			ResourceType string `json:"resource_type"`
			ResourceID   string `json:"resource_id"`
			Op           string `json:"op"`
			ETag         string `json:"etag"`
		} `json:"items"`
	}
	if err := json.Unmarshal(body, &changes); err != nil {
		t.Fatalf("decode sync changes: %v", err)
	}
	foundChange := false
	for _, ch := range changes.Items {
		if ch.Pillar == "notes" && ch.ResourceType == "scratchpad" && ch.ResourceID == "scratchpad" && ch.Op == "upsert" && ch.ETag == saved.ETag {
			foundChange = true
			break
		}
	}
	if !foundChange {
		t.Fatalf("expected notes/scratchpad upsert change in workspace_changes, got %+v", changes.Items)
	}

	// Stale If-Match returns 412 version_conflict with current_etag and leaves file untouched.
	staleHeaders := apiclient.SameOriginHeaders(f.TI)
	staleHeaders["If-Match"] = initial.ETag
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/scratchpad", map[string]string{
		"content": "stale overwrite",
	}, f.AliceCookie, staleHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")
	if resp.Header.Get("ETag") != saved.ETag {
		t.Fatalf("412 ETag header = %q, want %q", resp.Header.Get("ETag"), saved.ETag)
	}

	// Oversized content returns 413 note_too_large.
	tooBigHeaders := apiclient.SameOriginHeaders(f.TI)
	tooBigHeaders["If-Match"] = saved.ETag
	oversized := strings.Repeat("x", drive.MaxNoteBytes+1)
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPut, notesBasePath+"/scratchpad", map[string]string{
		"content": oversized,
	}, f.AliceCookie, tooBigHeaders)
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized status = %d, want 413 (body=%s)", resp.StatusCode, body)
	}

	// Concurrent writers against the same ETag: exactly one succeeds and the rest get 412.
	const writers = 6
	start := make(chan struct{})
	statuses := make(chan int, writers)
	var wg sync.WaitGroup
	for i := range writers {
		wg.Go(func() {
			<-start
			payload, _ := json.Marshal(map[string]string{"content": "writer-" + string(rune('a'+i))})
			req, err := http.NewRequestWithContext(t.Context(), http.MethodPut, f.TI.URL+notesBasePath+"/scratchpad", bytes.NewReader(payload))
			if err != nil {
				statuses <- 0
				return
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("If-Match", saved.ETag)
			for k, v := range apiclient.SameOriginHeaders(f.TI) {
				req.Header.Set(k, v)
			}
			req.AddCookie(f.AliceCookie)
			r, err := f.TI.Client.Do(req)
			if err != nil {
				statuses <- 0
				return
			}
			_, _ = io.Copy(io.Discard, r.Body)
			_ = r.Body.Close()
			statuses <- r.StatusCode
		})
	}
	close(start)
	wg.Wait()
	close(statuses)
	okCount, conflictCount := 0, 0
	for code := range statuses {
		switch code {
		case http.StatusOK:
			okCount++
		case http.StatusPreconditionFailed:
			conflictCount++
		default:
			t.Fatalf("unexpected concurrent write status %d", code)
		}
	}
	if okCount != 1 || conflictCount != writers-1 {
		t.Fatalf("concurrent writers: ok=%d conflict=%d, want 1 and %d", okCount, conflictCount, writers-1)
	}

	// Re-materialization: if the disk file is removed, GET restores it from the SQLite mirror.
	latest := getScratchpadHTTP(t, f.TI, f.AliceCookie)
	if err := os.Remove(scratchPath); err != nil {
		t.Fatalf("remove scratchpad file: %v", err)
	}
	rematerialized := getScratchpadHTTP(t, f.TI, f.AliceCookie)
	if rematerialized.Content != latest.Content || rematerialized.ETag != latest.ETag {
		t.Fatalf("rematerialized = %+v, want %+v", rematerialized, latest)
	}
	diskAfter, err := os.ReadFile(scratchPath)
	if err != nil || string(diskAfter) != latest.Content {
		t.Fatalf("rematerialized disk file = %q (%v), want %q", string(diskAfter), err, latest.Content)
	}

	// External disk edit is detected on next GET and bumps ETag.
	if err := os.WriteFile(scratchPath, []byte("Edited directly on disk\n"), 0o600); err != nil {
		t.Fatalf("external disk edit: %v", err)
	}
	afterExternal := getScratchpadHTTP(t, f.TI, f.AliceCookie)
	if afterExternal.Content != "Edited directly on disk\n" || afterExternal.ETag == latest.ETag {
		t.Fatalf("external disk edit not detected: %+v (prev etag=%q)", afterExternal, latest.ETag)
	}

	// Deleting the User removes both the SQLite row and the private .md file on disk.
	stepUp(t, f.TI, f.AdminCookie)
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodDelete, "/api/v1/admin/users/"+f.Alice.ID, nil, f.AdminCookie, apiclient.SameOriginHeaders(f.TI))
	apiclient.AssertStatus(t, resp, body, http.StatusNoContent, "")
	if _, err := os.Stat(scratchPath); !os.IsNotExist(err) {
		t.Fatalf("deleted user's scratchpad file still exists on disk: err=%v", err)
	}
	var dbRows int
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM note_scratchpads WHERE workspace_id = ?`, f.Alice.WorkspaceID).Scan(&dbRows); err != nil {
		t.Fatalf("count note_scratchpads after delete: %v", err)
	}
	if dbRows != 0 {
		t.Fatalf("expected 0 note_scratchpads rows for deleted workspace, got %d", dbRows)
	}
}

func TestS3ReadOnlyWorkspaceScratchpadStillWorksLocally(t *testing.T) {
	t.Parallel()
	const bucket = "scratchpad-s3-readonly-bucket"
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, bucket)
	s3.Put(bucket, "alice/Notes/Keep.md", []byte("Keep folder present\n"), time.Time{})

	f := newSingleUserDriveFixture(t, testutil.WithS3HTTPClient(s3.Client()), testutil.WithStartTime(time.Date(2026, 3, 7, 8, 30, 0, 0, time.UTC)))
	attachWorkspaceS3(t, f.TI, f.AdminCookie, f.Alice.ID, s3, bucket, "alice", true)

	// Block all S3 writes to prove Scratchpad never touches S3.
	s3.FailWrite(http.MethodPut, "*", http.StatusForbidden)

	initial := getScratchpadHTTP(t, f.TI, f.AliceCookie)
	saved := saveScratchpadHTTP(t, f.TI, f.AliceCookie, initial.ETag, "Private local scratchpad on read-only S3\n")
	if saved.Content != "Private local scratchpad on read-only S3\n" {
		t.Fatalf("unexpected saved content: %+v", saved)
	}
	reloaded := getScratchpadHTTP(t, f.TI, f.AliceCookie)
	if reloaded.Content != saved.Content || reloaded.ETag != saved.ETag {
		t.Fatalf("reloaded = %+v, want %+v", reloaded, saved)
	}
	if _, found := s3.Object(bucket, "alice/Notes/Scratchpad.md"); found {
		t.Fatal("Scratchpad unexpectedly wrote to S3")
	}

	// POST /api/v1/notes/scratchpad/append also works locally on read-only S3.
	appendHeaders := apiclient.SameOriginHeaders(f.TI)
	appendHeaders["Idempotency-Key"] = uuid.NewString()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, notesBasePath+"/scratchpad/append", map[string]string{
		"text": "Appended on read-only S3",
	}, f.AliceCookie, appendHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	appended := apiclient.Decode[drive.ScratchpadDocument](t, body)
	want := "Private local scratchpad on read-only S3\nAppended on read-only S3"
	if appended.Content != want || resp.Header.Get("ETag") != appended.ETag {
		t.Fatalf("unexpected read-only S3 append response: %+v (ETag=%q)", appended, resp.Header.Get("ETag"))
	}
	if _, found := s3.Object(bucket, "alice/Notes/Scratchpad.md"); found {
		t.Fatal("Scratchpad append unexpectedly wrote to S3")
	}
}

func appendScratchpadHTTP(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie, headers map[string]string, text string) drive.ScratchpadDocument {
	t.Helper()
	resp, body := apiclient.DoJSON(t, ti, http.MethodPost, notesBasePath+"/scratchpad/append", map[string]string{
		"text": text,
	}, cookie, headers)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	if resp.Header.Get("Cache-Control") != "private, no-store" {
		t.Fatalf("unexpected Cache-Control: %q", resp.Header.Get("Cache-Control"))
	}
	doc := apiclient.Decode[drive.ScratchpadDocument](t, body)
	if doc.ETag == "" || resp.Header.Get("ETag") != doc.ETag || doc.UpdatedAt == nil {
		t.Fatalf("invalid appended Scratchpad response: %+v (ETag header=%q)", doc, resp.Header.Get("ETag"))
	}
	return doc
}

func TestScratchpadAppendEndpointIdempotencyConcurrencyAndIsolation(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	endpoint := notesBasePath + "/scratchpad/append"

	// 1. Missing, empty, malformed, and duplicate Idempotency-Key headers return 422 invalid_idempotency_key.
	for _, tc := range []struct {
		name string
		keys []string
	}{
		{"missing", nil},
		{"empty", []string{""}},
		{"not-uuid", []string{"not-a-uuid"}},
		{"duplicate", []string{uuid.NewString(), uuid.NewString()}},
	} {
		payload, _ := json.Marshal(map[string]string{"text": "hello"})
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, f.TI.URL+endpoint, bytes.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/json")
		for k, v := range apiclient.SameOriginHeaders(f.TI) {
			req.Header.Set(k, v)
		}
		for _, key := range tc.keys {
			req.Header.Add("Idempotency-Key", key)
		}
		req.AddCookie(f.AliceCookie)
		resp, err := f.TI.Client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		apiclient.AssertStatus(t, resp, raw, http.StatusUnprocessableEntity, "invalid_idempotency_key")
	}

	// Empty text returns 422.
	emptyHeaders := apiclient.SameOriginHeaders(f.TI)
	emptyHeaders["Idempotency-Key"] = uuid.NewString()
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPost, endpoint, map[string]string{"text": ""}, f.AliceCookie, emptyHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "")

	// 2. Append to empty Scratchpad adds verbatim without leading newline and records a sync change.
	key1 := uuid.NewString()
	h1 := apiclient.SameOriginHeaders(f.TI)
	h1["Idempotency-Key"] = key1
	first := appendScratchpadHTTP(t, f.TI, f.AliceCookie, h1, "First line")
	if first.Content != "First line" {
		t.Fatalf("first append content = %q, want %q", first.Content, "First line")
	}

	// Replay with identical key and payload returns stored document + ETag without double-appending.
	replayed := appendScratchpadHTTP(t, f.TI, f.AliceCookie, h1, "First line")
	if replayed.Content != first.Content || replayed.ETag != first.ETag {
		t.Fatalf("replayed = %+v, want %+v", replayed, first)
	}

	// Reusing the same key with a different payload returns 422 idempotency_key_reused without mutating Scratchpad.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, endpoint, map[string]string{"text": "Different line"}, f.AliceCookie, h1)
	apiclient.AssertStatus(t, resp, body, http.StatusUnprocessableEntity, "idempotency_key_reused")
	if cur := getScratchpadHTTP(t, f.TI, f.AliceCookie); cur.Content != "First line" {
		t.Fatalf("Scratchpad mutated on key reuse: %q", cur.Content)
	}

	// 3. Newline normalization: non-empty without trailing '\n' inserts '\n'; trailing '\n' does not double-insert.
	h2 := apiclient.SameOriginHeaders(f.TI)
	h2["Idempotency-Key"] = uuid.NewString()
	second := appendScratchpadHTTP(t, f.TI, f.AliceCookie, h2, "Second line\n")
	if second.Content != "First line\nSecond line\n" {
		t.Fatalf("second append content = %q, want %q", second.Content, "First line\nSecond line\n")
	}
	h3 := apiclient.SameOriginHeaders(f.TI)
	h3["Idempotency-Key"] = uuid.NewString()
	third := appendScratchpadHTTP(t, f.TI, f.AliceCookie, h3, "Third line")
	if third.Content != "First line\nSecond line\nThird line" {
		t.Fatalf("third append content = %q, want %q", third.Content, "First line\nSecond line\nThird line")
	}

	// Verify sync change emitted for notes/scratchpad upsert with latest ETag.
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/sync/changes?pillars=notes", nil, f.AliceCookie, nil)
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	var changes struct {
		Items []struct {
			Pillar       string `json:"pillar"`
			ResourceType string `json:"resource_type"`
			ResourceID   string `json:"resource_id"`
			Op           string `json:"op"`
			ETag         string `json:"etag"`
		} `json:"items"`
	}
	if err := json.Unmarshal(body, &changes); err != nil {
		t.Fatalf("decode sync changes: %v", err)
	}
	foundSync := false
	for _, ch := range changes.Items {
		if ch.Pillar == "notes" && ch.ResourceType == "scratchpad" && ch.ResourceID == "scratchpad" && ch.Op == "upsert" && ch.ETag == third.ETag {
			foundSync = true
			break
		}
	}
	if !foundSync {
		t.Fatalf("expected notes/scratchpad sync change with ETag %q, got %+v", third.ETag, changes.Items)
	}

	// 4. OAuth Bearer token support: workspace:read rejected with 403; workspace:write succeeds.
	st, readTok := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.AliceCookie, auth.ScopeRead))
	if st != http.StatusOK || readTok.Access == "" {
		t.Fatalf("OAuth read token exchange failed: %d", st)
	}
	readHeaders := apiclient.BearerHeader(readTok.Access)
	readHeaders["Idempotency-Key"] = uuid.NewString()
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, endpoint, map[string]string{"text": "read-only"}, nil, readHeaders)
	apiclient.AssertStatus(t, resp, body, http.StatusForbidden, "insufficient_scope")

	st, writeTok := apiclient.OAuthPost(t, f.TI, "token", apiclient.OAuthCode(t, f.TI, f.AliceCookie, auth.ScopeWrite))
	if st != http.StatusOK || writeTok.Access == "" {
		t.Fatalf("OAuth write token exchange failed: %d", st)
	}
	writeHeaders := apiclient.BearerHeader(writeTok.Access)
	writeHeaders["Idempotency-Key"] = uuid.NewString()
	oauthDoc := appendScratchpadHTTP(t, f.TI, nil, writeHeaders, "Via OAuth")
	if !strings.HasSuffix(oauthDoc.Content, "\nVia OAuth") {
		t.Fatalf("OAuth append content = %q", oauthDoc.Content)
	}

	// 5. Two-User Workspace isolation: Bob can reuse Alice's Idempotency-Key independently and never sees Alice's content.
	bobHeaders := apiclient.SameOriginHeaders(f.TI)
	bobHeaders["Idempotency-Key"] = key1
	bobDoc := appendScratchpadHTTP(t, f.TI, f.BobCookie, bobHeaders, "Bob private note")
	if bobDoc.Content != "Bob private note" {
		t.Fatalf("Bob scratchpad content = %q, want only Bob's text", bobDoc.Content)
	}
	if aliceAfter := getScratchpadHTTP(t, f.TI, f.AliceCookie); strings.Contains(aliceAfter.Content, "Bob private note") {
		t.Fatalf("Bob's append leaked into Alice's Scratchpad: %q", aliceAfter.Content)
	}

	// 6. Concurrent appends under Scratchpad lock: every writer succeeds with zero lost lines.
	const writers = 8
	start := make(chan struct{})
	errCh := make(chan error, writers)
	var wg sync.WaitGroup
	for i := range writers {
		line := "concurrent-line-" + string(rune('a'+i))
		idem := uuid.NewString()
		wg.Go(func() {
			<-start
			payload, _ := json.Marshal(map[string]string{"text": line})
			req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, f.TI.URL+endpoint, bytes.NewReader(payload))
			if err != nil {
				errCh <- err
				return
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Idempotency-Key", idem)
			for k, v := range apiclient.SameOriginHeaders(f.TI) {
				req.Header.Set(k, v)
			}
			req.AddCookie(f.BobCookie)
			r, err := f.TI.Client.Do(req)
			if err != nil {
				errCh <- err
				return
			}
			raw, _ := io.ReadAll(r.Body)
			_ = r.Body.Close()
			if r.StatusCode != http.StatusOK {
				errCh <- io.ErrUnexpectedEOF
				t.Errorf("concurrent append %s status = %d body = %s", line, r.StatusCode, raw)
				return
			}
			errCh <- nil
		})
	}
	close(start)
	wg.Wait()
	close(errCh)
	for err := range errCh {
		if err != nil {
			t.Fatalf("concurrent append failed: %v", err)
		}
	}
	bobFinal := getScratchpadHTTP(t, f.TI, f.BobCookie)
	for i := range writers {
		line := "concurrent-line-" + string(rune('a'+i))
		if !strings.Contains(bobFinal.Content, line) {
			t.Fatalf("concurrent append lost %q in final Scratchpad:\n%s", line, bobFinal.Content)
		}
	}

	// 7. MaxNoteBytes bound: appending past MaxNoteBytes returns 413 without mutating Scratchpad.
	remaining := drive.MaxNoteBytes - len(bobFinal.Content)
	bigHeaders := apiclient.SameOriginHeaders(f.TI)
	bigHeaders["Idempotency-Key"] = uuid.NewString()
	resp, body = apiclient.DoJSON(t, f.TI, http.MethodPost, endpoint, map[string]string{
		"text": strings.Repeat("z", remaining+1),
	}, f.BobCookie, bigHeaders)
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized append status = %d, want 413 (body=%s)", resp.StatusCode, body)
	}
	if bobAfterBig := getScratchpadHTTP(t, f.TI, f.BobCookie); bobAfterBig.Content != bobFinal.Content {
		t.Fatalf("oversized append mutated Scratchpad")
	}
}

func stepUp(t testing.TB, ti *testutil.TestInstance, cookie *http.Cookie) {
	t.Helper()
	resp, body := apiclient.DoJSON(t, ti, http.MethodPost, "/api/v1/auth/step-up", map[string]string{
		"password": testPassword,
	}, cookie, apiclient.SameOriginHeaders(ti))
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
}

var _ = context.Background
