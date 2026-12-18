package app_test

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/backup"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/system"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

const (
	adminEventsPath         = "/api/v1/admin/events"
	adminSystemLogsPath     = "/api/v1/admin/system/logs"
	adminSystemOverviewPath = "/api/v1/admin/system/overview"
	adminSystemReadingsPath = "/api/v1/admin/system/readings"
)

func init() {
	// Deliberate backstop alongside the hand-written OpenAPI path so raw chi
	// Admin streaming coverage survives even if OpenAPI documentation changes.
	registerAdminAccessRoutes(adminAccessRoute{
		method: http.MethodGet,
		path:   adminEventsPath,
	})
	registerAdminContentCheck("admin_system_overview", func(t *testing.T, f adminContentFixture) []byte {
		// Record a real failed scheduled backup run so last_scheduled_backup.error
		// carries live failure text when scanned for private Workspace markers.
		sseCtx, sseCancel := context.WithCancel(t.Context())
		defer sseCancel()
		sseResp, sseReader := openSSEWithCookie(t, f.ti, sseCtx, adminEventsPath, f.adminCookie)
		defer sseResp.Body.Close()

		restoreSchedDir := blockScheduledBackupDir(t, f.ti.DataDir)
		if _, err := f.ti.Instance.Jobs().Enqueue(t.Context(), jobs.EnqueueInput{
			Pool:        jobs.PoolMaintenance,
			Kind:        backup.JobKindScheduled,
			MaxAttempts: 1,
		}); err != nil {
			restoreSchedDir()
			t.Fatalf("enqueue failed scheduled backup for content check: %v", err)
		}
		for {
			ev := waitBackupUpdatedEvent(t, sseReader)
			if ev.Kind == backup.KindScheduled && ev.Status == backup.RunStatusFailed {
				break
			}
		}
		restoreSchedDir()

		body := f.getAdmin(t, adminSystemOverviewPath)
		parsed := decodeIsolation[system.Overview](t, body)
		if len(parsed.MediaTools) != 3 {
			t.Fatalf("expected 3 media tools in overview, got %+v", parsed.MediaTools)
		}
		if len(parsed.StorageBackends) == 0 {
			t.Fatalf("expected at least 1 Storage Backend in overview, got %s", body)
		}
		if parsed.LastScheduledBackup == nil || parsed.LastScheduledBackup.Status != string(backup.RunStatusFailed) || parsed.LastScheduledBackup.Error == "" {
			t.Fatalf("expected failed last_scheduled_backup with error text in overview, got %+v", parsed.LastScheduledBackup)
		}
		var sawAliceBytes bool
		for _, row := range parsed.UserStorage {
			if row.UserID == f.alice.ID {
				if row.TotalBytes == 0 || row.OtherBytes == 0 {
					t.Fatalf("expected Alice's planted file in custom folder to be counted under OtherBytes, got %+v", row)
				}
				sawAliceBytes = true
			}
		}
		if !sawAliceBytes {
			t.Fatalf("expected Alice (%s) in user_storage: %s", f.alice.ID, body)
		}
		return body
	})
	registerAdminContentCheck("admin_system_readings", func(t *testing.T, f adminContentFixture) []byte {
		body := f.getAdmin(t, adminSystemReadingsPath)
		parsed := decodeIsolation[httpapi.AdminSystemReadingsResponseBody](t, body)
		if len(parsed.Readings) == 0 {
			t.Fatalf("expected at least the start-up reading in readings buffer, got %s", body)
		}
		return body
	})
	registerAdminContentCheck("admin_log_tail", func(t *testing.T, f adminContentFixture) []byte {
		driveLogTailMarkerTraffic(t, f)
		body := f.getAdmin(t, adminSystemLogsPath)
		parsed := decodeIsolation[httpapi.AdminSystemLogsResponseBody](t, body)
		if len(parsed.Entries) == 0 {
			t.Fatalf("expected non-empty log tail after seeding markers, got %s", body)
		}
		return body
	})
	registerAdminContentCheck("admin_event_stream", func(t *testing.T, f adminContentFixture) []byte {
		return driveLogTailMarkerTraffic(t, f)
	})
}

// driveLogTailMarkerTraffic sends real requests whose paths carry Workspace
// markers (a CalDAV handle, calendar slug and resource name, and a Drive file
// name) and logs a mail error whose text quotes a marker folder, the way the
// mail code logs a failed IMAP command. It reads the Admin event stream until
// the log entry for every one of them has arrived, so the REST tail read that
// follows is certain to hold them, and returns the collected stream frames.
func driveLogTailMarkerTraffic(t *testing.T, f adminContentFixture) []byte {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	resp, reader := openSSEWithCookie(t, f.ti, ctx, adminEventsPath, f.adminCookie)
	defer resp.Body.Close()

	pending := map[string]bool{}
	send := func(method, path string) {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, f.ti.URL+path, nil)
		if err != nil {
			t.Fatalf("new request %s %s: %v", method, path, err)
		}
		if strings.HasPrefix(path, "/api/") {
			req.AddCookie(f.aliceCookie)
		}
		res, err := f.ti.Client.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		_, _ = io.Copy(io.Discard, res.Body)
		_ = res.Body.Close()
		reqID := res.Header.Get("X-Request-Id")
		if reqID == "" {
			t.Fatalf("%s %s: response has no X-Request-Id", method, path)
		}
		pending[reqID] = true
	}
	davPath := "/dav/" + f.markers.DAVHandle + "/calendars/" + f.markers.CalendarName + "/" + f.markers.DAVResource
	send("PROPFIND", davPath)
	send(http.MethodPut, davPath)
	send(http.MethodGet, "/files/"+f.markers.FolderName+"/"+f.markers.FileName)
	send(http.MethodGet, "/api/v1/drive/"+f.markers.FileName)

	const probeMsg = "mail body download failed"
	f.ti.Instance.Logger().Warn(probeMsg,
		"subsystem", "mail",
		"folder", f.markers.FolderName,
		"error", errors.New(`imap: SELECT "`+f.markers.FolderName+`" for `+f.markers.Address+`: [NONEXISTENT] Unknown Mailbox: `+f.markers.FolderName),
	)

	var collected bytes.Buffer
	sawProbe := false
	for len(pending) > 0 || !sawProbe {
		ev, err := readAdminSSEEvent(reader)
		if err != nil {
			t.Fatalf("read admin event stream: %v", err)
		}
		collected.WriteString(ev.Raw)
		if ev.Event != adminstream.EventLogEntry {
			continue
		}
		var entry logging.LogEntry
		if err := json.Unmarshal([]byte(ev.Data), &entry); err != nil {
			t.Fatalf("decode log entry %s: %v", ev.Data, err)
		}
		if entry.Message == probeMsg {
			sawProbe = true
		}
		delete(pending, entry.Attrs["request_id"])
	}
	return collected.Bytes()
}

type rawAdminSSEEvent struct {
	ID    string
	Event string
	Data  string
	Raw   string
}

func openSSEWithCookie(t *testing.T, ti *testutil.TestInstance, ctx context.Context, path string, cookie *http.Cookie) (*http.Response, *bufio.Reader) {
	t.Helper()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ti.URL+path, nil)
	if err != nil {
		t.Fatalf("new SSE request %s: %v", path, err)
	}
	req.Header.Set("Accept", "text/event-stream")
	if cookie != nil {
		req.AddCookie(cookie)
	}
	resp, err := ti.Client.Do(req)
	if err != nil {
		t.Fatalf("open SSE %s: %v", path, err)
	}
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		t.Fatalf("open SSE %s status = %d, want 200: %s", path, resp.StatusCode, body)
	}
	return resp, bufio.NewReader(resp.Body)
}

func readAdminSSEEvent(br *bufio.Reader) (rawAdminSSEEvent, error) {
	var ev rawAdminSSEEvent
	var raw strings.Builder
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			ev.Raw = raw.String()
			return ev, err
		}
		raw.WriteString(line)
		trimmed := strings.TrimRight(line, "\r\n")
		if trimmed == "" {
			if ev.Event != "" || ev.Data != "" || ev.ID != "" {
				ev.Raw = raw.String()
				return ev, nil
			}
			continue
		}
		switch {
		case strings.HasPrefix(trimmed, ":"):
			// keepalive comment; keep reading until an event arrives
		case strings.HasPrefix(trimmed, "id:"):
			ev.ID = strings.TrimSpace(strings.TrimPrefix(trimmed, "id:"))
		case strings.HasPrefix(trimmed, "event:"):
			ev.Event = strings.TrimSpace(strings.TrimPrefix(trimmed, "event:"))
		case strings.HasPrefix(trimmed, "data:"):
			if ev.Data != "" {
				ev.Data += "\n"
			}
			ev.Data += strings.TrimSpace(strings.TrimPrefix(trimmed, "data:"))
		}
	}
}

func waitForAdminLogEvent(t *testing.T, br *bufio.Reader, matchMsg string) logging.LogEntry {
	t.Helper()
	for {
		ev, err := readAdminSSEEvent(br)
		if err != nil {
			t.Fatalf("waiting for log.entry %q: %v", matchMsg, err)
		}
		if ev.Event != adminstream.EventLogEntry {
			continue
		}
		var entry logging.LogEntry
		if err := json.Unmarshal([]byte(ev.Data), &entry); err != nil {
			t.Fatalf("decode log.entry %q: %v", ev.Data, err)
		}
		if entry.Message == matchMsg {
			return entry
		}
	}
}

func TestAdminStreamAndLogTailLiveAndRedacted(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)

	// 1. Non-Admin and unauthenticated callers cannot open the Admin stream or read logs.
	for _, tc := range []struct {
		name       string
		path       string
		cookie     *http.Cookie
		wantStatus int
		wantCode   string
	}{
		{"unauth stream", adminEventsPath, nil, http.StatusUnauthorized, "unauthenticated"},
		{"bob stream", adminEventsPath, f.bobCookie, http.StatusForbidden, "admin_required"},
		{"unauth logs", adminSystemLogsPath, nil, http.StatusUnauthorized, "unauthenticated"},
		{"bob logs", adminSystemLogsPath, f.bobCookie, http.StatusForbidden, "admin_required"},
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, tc.path, nil, tc.cookie, nil)
		assertAccountStatus(t, resp, body, tc.wantStatus, tc.wantCode)
	}

	// 2. Open the Admin stream as Admin and the per-User stream as Bob.
	adminCtx, adminCancel := context.WithCancel(t.Context())
	defer adminCancel()
	adminResp, adminReader := openSSEWithCookie(t, f.ti, adminCtx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	if ct := adminResp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Fatalf("Admin stream Content-Type = %q, want text/event-stream", ct)
	}
	if cc := adminResp.Header.Get("Cache-Control"); cc != "no-cache" {
		t.Fatalf("Admin stream Cache-Control = %q, want no-cache", cc)
	}
	if xab := adminResp.Header.Get("X-Accel-Buffering"); xab != "no" {
		t.Fatalf("Admin stream X-Accel-Buffering = %q, want no", xab)
	}

	bobCtx, bobCancel := context.WithCancel(t.Context())
	defer bobCancel()
	bobResp, bobReader := openSSEWithCookie(t, f.ti, bobCtx, "/api/v1/events", f.bobCookie)
	defer bobResp.Body.Close()

	// 3. Emit a log line carrying secrets and verify it reads back redacted on BOTH the Admin stream and REST.
	const secretMsg = "smtp credential test failure"
	const rawPassword = "super-secret-smtp-password-991"
	const rawToken = "tok_secret_value_882"
	const rawBearer = "Bearer secret-bearer-773"
	const rawDAV = "op_dav_secret_token_664"
	const rawNested = "nested-oidc-secret-555"

	visibleAccountID := id.MustNew(id.PrefixMailAccount)
	logging.WithSubsystem(f.ti.Instance.Logger(), "mail").Warn(secretMsg,
		"password", rawPassword,
		"access_token", rawToken,
		"header_value", rawBearer,
		"dav_token", rawDAV,
		"account_id", visibleAccountID,
		slog.Group("oidc", "client_secret", rawNested, "issuer", "https://idp.example.test"),
	)

	streamed := waitForAdminLogEvent(t, adminReader, secretMsg)
	if streamed.Level != "warn" || streamed.Subsystem != "mail" {
		t.Fatalf("streamed entry level/subsystem = %q/%q, want warn/mail", streamed.Level, streamed.Subsystem)
	}
	for _, key := range []string{"password", "access_token", "header_value", "dav_token", "oidc.client_secret"} {
		if got := streamed.Attrs[key]; got != logging.RedactedValue {
			t.Fatalf("streamed.Attrs[%q] = %q, want %q", key, got, logging.RedactedValue)
		}
	}
	if streamed.Attrs["account_id"] != visibleAccountID {
		t.Fatalf("streamed.Attrs[account_id] = %q, want %q", streamed.Attrs["account_id"], visibleAccountID)
	}

	// Verify the per-User stream never receives Admin log.entry events:
	// create a Drive folder for Bob so an observable item.changed arrives on Bob's stream,
	// and assert no log.entry preceded it.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/folders", map[string]any{
		"name": "bob-stream-fence",
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")

	for {
		ev, err := readAdminSSEEvent(bobReader)
		if err != nil {
			t.Fatalf("read bob user stream: %v", err)
		}
		if ev.Event == adminstream.EventLogEntry {
			t.Fatalf("per-User stream leaked Admin log.entry event: %+v", ev)
		}
		if ev.Event == "item.changed" {
			break
		}
	}

	// 4. Verify REST returns the same redacted entry and never exposes raw secrets.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminSystemLogsPath+"?level=warn&subsystem=mail", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("logs Cache-Control = %q, want no-store", cc)
	}
	rawBody := string(body)
	for _, leaked := range []string{rawPassword, rawToken, "secret-bearer-773", rawDAV, rawNested} {
		if strings.Contains(rawBody, leaked) {
			t.Fatalf("REST log tail leaked secret %q: %s", leaked, rawBody)
		}
	}

	logsResp := decodeIsolation[httpapi.AdminSystemLogsResponseBody](t, body)
	if logsResp.Capacity != logging.DefaultTailCapacity {
		t.Fatalf("capacity = %d, want %d", logsResp.Capacity, logging.DefaultTailCapacity)
	}
	found := false
	for _, entry := range logsResp.Entries {
		if entry.Level != "warn" || entry.Subsystem != "mail" {
			t.Fatalf("filtered entry did not match warn/mail: %+v", entry)
		}
		if entry.Message == secretMsg {
			found = true
			if entry.Seq != streamed.Seq {
				t.Fatalf("REST seq %d != streamed seq %d", entry.Seq, streamed.Seq)
			}
			if entry.Attrs["password"] != logging.RedactedValue {
				t.Fatalf("REST entry password = %q, want %q", entry.Attrs["password"], logging.RedactedValue)
			}
		}
	}
	if !found {
		t.Fatalf("did not find %q in REST log tail response: %s", secretMsg, rawBody)
	}

	// 5. Verify since_seq and limit query filters.
	logging.WithSubsystem(f.ti.Instance.Logger(), "drive").Error("drive probe error", "code", "timeout")
	errEntry := waitForAdminLogEvent(t, adminReader, "drive probe error")

	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminSystemLogsPath+"?level=error&subsystem=drive&limit=1", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	limited := decodeIsolation[httpapi.AdminSystemLogsResponseBody](t, body)
	if len(limited.Entries) != 1 || limited.Entries[0].Seq != errEntry.Seq {
		t.Fatalf("level=error&subsystem=drive&limit=1 returned %+v, want seq %d", limited.Entries, errEntry.Seq)
	}
}

func TestAdminStreamDoesNotHangHarnessCleanup(t *testing.T) {
	t.Parallel()

	// Run a nested subtest whose TestInstance cleanup executes while an Admin
	// SSE connection is deliberately still open. Because the harness shuts down
	// AdminStream before httptest.Server.Close(), the subtest returns immediately.
	var openResp *http.Response
	t.Run("open stream during cleanup", func(t *testing.T) {
		f := newIsolationFixture(t)

		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, f.ti.URL+adminEventsPath, nil)
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("Accept", "text/event-stream")
		req.AddCookie(f.adminCookie)

		resp, err := f.ti.Client.Do(req)
		if err != nil {
			t.Fatalf("open admin stream: %v", err)
		}
		if resp.StatusCode != http.StatusOK {
			resp.Body.Close()
			t.Fatalf("status = %d, want 200", resp.StatusCode)
		}
		openResp = resp
		// Deliberately leave openResp open until after subtest cleanup finishes.
	})
	if openResp != nil {
		// Stream must have been closed by harness cleanup before server shutdown.
		_, _ = io.Copy(io.Discard, openResp.Body)
		openResp.Body.Close()
	}
}

func TestAdminStreamDisconnectsOnLogout(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	resp, reader := openSSEWithCookie(t, f.ti, ctx, adminEventsPath, f.adminCookie)
	defer resp.Body.Close()

	// Logging out revokes the Admin session and must disconnect the Admin stream.
	logoutResp, logoutBody := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/logout", nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, logoutResp, logoutBody, http.StatusNoContent, "")

	for {
		_, err := readAdminSSEEvent(reader)
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("expected clean EOF after logout, got %v", err)
		}
	}
}

func TestAdminStreamDisconnectsOnAdminRoleRevocation(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)

	// Promote Alice to Admin so she can open the Admin stream, then revoke her Admin role.
	grantResp, grantBody := doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+f.alice.ID, map[string]any{
		"is_admin": true,
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, grantResp, grantBody, http.StatusOK, "")

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	resp, reader := openSSEWithCookie(t, f.ti, ctx, adminEventsPath, f.aliceCookie)
	defer resp.Body.Close()

	// Demote Alice while her Admin stream is open; her stream must close cleanly.
	revokeResp, revokeBody := doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+f.alice.ID, map[string]any{
		"is_admin": false,
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, revokeResp, revokeBody, http.StatusOK, "")

	for {
		_, err := readAdminSSEEvent(reader)
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatalf("expected clean EOF after Admin role revocation, got %v", err)
		}
	}

	// Reopening the Admin stream with Alice's still-active User session must now fail with 403.
	reopenResp, reopenBody := doJSONReq(t, f.ti, http.MethodGet, adminEventsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, reopenResp, reopenBody, http.StatusForbidden, "admin_required")
}

func TestAdminSystemOverviewHealthStorageToolsAndUsers(t *testing.T) {
	t.Parallel()

	f := newIsolationFixture(t)

	// 1. Signed-out and non-Admin callers are rejected.
	for _, tc := range []struct {
		name       string
		cookie     *http.Cookie
		wantStatus int
		wantCode   string
	}{
		{"unauth", nil, http.StatusUnauthorized, "unauthenticated"},
		{"non-admin", f.bobCookie, http.StatusForbidden, "admin_required"},
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, adminSystemOverviewPath, nil, tc.cookie, nil)
		assertAccountStatus(t, resp, body, tc.wantStatus, tc.wantCode)
	}

	// 2. Seed files across categories (Files, Photos, Notes, custom folder, Trash)
	// for Alice and ensure private names never leak into the overview response.
	filesFolder := driveCreateFolder(t, f, "", "Files", nil)
	photosFolder := driveCreateFolder(t, f, "", "Photos", nil)
	customFolder := driveCreateFolder(t, f, "", "PrivateClientVault", nil)

	filesPayload := bytes.Repeat([]byte("a"), 1200)
	photosPayload := bytes.Repeat([]byte("b"), 2400)
	customPayload := bytes.Repeat([]byte("c"), 800)
	trashPayload := bytes.Repeat([]byte("d"), 600)
	noteBody := "# Private Note Heading\nBody text for note sizing."

	successfulUpload(t, f, filesFolder.ID, "secret-contract.pdf", filesPayload, nil)
	successfulUpload(t, f, photosFolder.ID, "private-scan.png", photosPayload, nil)
	successfulUpload(t, f, customFolder.ID, "confidential-ledger.csv", customPayload, nil)
	trashed := successfulUpload(t, f, filesFolder.ID, "discarded-draft.txt", trashPayload, nil)
	trashResp, trashBody := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/trash", map[string]any{
		"item_ids": []string{trashed.ID},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, trashResp, trashBody, http.StatusNoContent, "")

	noteResp, noteRespBody := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/notes", map[string]any{
		"name":    "SecretDiaryTitle.md",
		"content": noteBody,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, noteResp, noteRespBody, http.StatusCreated, "")

	// 3. Configure deterministic media tools (two found, one missing) and advance uptime.
	f.ti.Instance.System().SetGOOS("linux")
	f.ti.Instance.System().SetLookPath(func(name string) (string, error) {
		switch name {
		case "prlimit", "ffmpeg", "ffprobe", "vips", "vipsheader":
			return "/usr/bin/" + name, nil
		default:
			return "", errors.New("not found")
		}
	})
	f.ti.Clock.Advance(2*time.Hour + 15*time.Minute + 7*time.Second)

	// 4. Write a file in the backups folder and verify backups_bytes reflects it.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, adminSystemOverviewPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("overview Cache-Control = %q, want no-store", cc)
	}
	baseOverview := decodeIsolation[system.Overview](t, body)

	backupFile := filepath.Join(f.ti.DataDir, "backups", "manual", "snapshot.tar.gz")
	if err := os.MkdirAll(filepath.Dir(backupFile), 0o750); err != nil {
		t.Fatalf("mkdir backups/manual: %v", err)
	}
	const extraBackupBytes = 4096
	if err := os.WriteFile(backupFile, make([]byte, extraBackupBytes), 0o600); err != nil {
		t.Fatalf("write backup file: %v", err)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminSystemOverviewPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	overview := decodeIsolation[system.Overview](t, body)

	if overview.Status != "healthy" || !overview.DatabaseOK {
		t.Fatalf("health = %q / db_ok=%v, want healthy / true", overview.Status, overview.DatabaseOK)
	}
	if overview.Version != version.ServerVersion {
		t.Fatalf("version = %q, want %q", overview.Version, version.ServerVersion)
	}
	wantUptime := int64((2*time.Hour + 15*time.Minute + 7*time.Second) / time.Second)
	if overview.UptimeSeconds != wantUptime {
		t.Fatalf("uptime_seconds = %d, want %d", overview.UptimeSeconds, wantUptime)
	}
	if overview.Goroutines <= 0 || overview.HeapAllocBytes <= 0 {
		t.Fatalf("expected positive goroutines and heap, got %d / %d", overview.Goroutines, overview.HeapAllocBytes)
	}
	if overview.DatabaseBytes <= 0 {
		t.Fatalf("database_bytes = %d, want > 0", overview.DatabaseBytes)
	}
	if overview.BackupsBytes != baseOverview.BackupsBytes+extraBackupBytes {
		t.Fatalf("backups_bytes = %d, want %d", overview.BackupsBytes, baseOverview.BackupsBytes+extraBackupBytes)
	}
	if !overview.LocalStorage.Available || overview.LocalStorage.FreeBytes <= 0 || overview.LocalStorage.TotalBytes < overview.LocalStorage.FreeBytes {
		t.Fatalf("unexpected local_storage = %+v", overview.LocalStorage)
	}

	// Verify media tools report found vs missing accurately.
	toolByName := make(map[string]system.MediaToolStatus, len(overview.MediaTools))
	for _, tool := range overview.MediaTools {
		toolByName[tool.Name] = tool
	}
	if !toolByName["ffmpeg"].Found || !toolByName["ffmpeg"].Active {
		t.Fatalf("ffmpeg = %+v, want found+active", toolByName["ffmpeg"])
	}
	if !toolByName["libvips"].Found || !toolByName["libvips"].Active {
		t.Fatalf("libvips = %+v, want found+active", toolByName["libvips"])
	}
	if toolByName["poppler"].Found || toolByName["poppler"].Active {
		t.Fatalf("poppler = %+v, want missing", toolByName["poppler"])
	}

	// Verify default local Storage Backend is reachable and writable.
	if len(overview.StorageBackends) != 1 {
		t.Fatalf("storage_backends = %+v, want 1 default backend", overview.StorageBackends)
	}
	def := overview.StorageBackends[0]
	if def.ID != "default" || def.Kind != "local" || !def.Reachable || !def.Writable {
		t.Fatalf("default backend = %+v, want reachable writable local default", def)
	}

	// Verify per-User category totals and ordering (heaviest User first), with zero private names leaked.
	if len(overview.UserStorage) < 3 {
		t.Fatalf("expected at least 3 users in user_storage, got %+v", overview.UserStorage)
	}
	if overview.UserStorage[0].UserID != f.alice.ID {
		t.Fatalf("expected Alice first by total_bytes, got %+v", overview.UserStorage)
	}
	aliceRow := overview.UserStorage[0]
	if aliceRow.FilesBytes != int64(len(filesPayload)) {
		t.Fatalf("alice files_bytes = %d, want %d", aliceRow.FilesBytes, len(filesPayload))
	}
	if aliceRow.PhotosBytes != int64(len(photosPayload)) {
		t.Fatalf("alice photos_bytes = %d, want %d", aliceRow.PhotosBytes, len(photosPayload))
	}
	if aliceRow.OtherBytes != int64(len(customPayload)) {
		t.Fatalf("alice other_bytes = %d, want %d", aliceRow.OtherBytes, len(customPayload))
	}
	if aliceRow.TrashBytes != int64(len(trashPayload)) {
		t.Fatalf("alice trash_bytes = %d, want %d", aliceRow.TrashBytes, len(trashPayload))
	}
	if aliceRow.NotesBytes <= 0 {
		t.Fatalf("alice notes_bytes = %d, want > 0", aliceRow.NotesBytes)
	}
	wantTotal := aliceRow.FilesBytes + aliceRow.PhotosBytes + aliceRow.MusicBytes + aliceRow.VideosBytes + aliceRow.NotesBytes + aliceRow.OtherBytes + aliceRow.TrashBytes
	if aliceRow.TotalBytes != wantTotal {
		t.Fatalf("alice total_bytes = %d, want sum %d", aliceRow.TotalBytes, wantTotal)
	}

	raw := string(body)
	for _, secret := range []string{
		"PrivateClientVault",
		"secret-contract.pdf",
		"private-scan.png",
		"confidential-ledger.csv",
		"discarded-draft.txt",
		"SecretDiaryTitle",
	} {
		if strings.Contains(raw, secret) {
			t.Fatalf("overview leaked private Workspace string %q: %s", secret, raw)
		}
	}

	// 5. Missing backups folder reports backups_bytes == 0.
	if err := os.RemoveAll(filepath.Join(f.ti.DataDir, "backups")); err != nil {
		t.Fatalf("remove backups dir: %v", err)
	}
	// Also exercise injected statfs failure without breaking the endpoint.
	f.ti.Instance.System().SetStatFS(func(string) (int64, int64, error) {
		return 0, 0, errors.New("statfs unavailable")
	})

	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminSystemOverviewPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterMissing := decodeIsolation[system.Overview](t, body)
	if afterMissing.BackupsBytes != 0 {
		t.Fatalf("missing backups folder reported %d, want 0", afterMissing.BackupsBytes)
	}
	if afterMissing.LocalStorage.Available || afterMissing.LocalStorage.FreeBytes != 0 {
		t.Fatalf("expected unavailable local_storage after statfs error, got %+v", afterMissing.LocalStorage)
	}
}

func TestAdminSystemOverviewUnreachableBackends(t *testing.T) {
	t.Parallel()

	s3 := newFakeS3Server(t, s3TestAccessKey, s3TestSecretKey, s3TestRegion, "overview-bucket")
	f := newIsolationFixture(t, testutil.WithS3HTTPClient(s3.Client()))
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)

	// Attach a local override for Alice and an S3 override for Bob.
	aliceLocalDir := t.TempDir()
	putResp, putBody := doJSONReq(t, f.ti, http.MethodPut, adminUserPath+"/"+f.alice.ID+"/storage", map[string]any{
		"backend":    "local",
		"local_root": aliceLocalDir,
	}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, putResp, putBody, http.StatusOK, "")

	attachWorkspaceS3(t, f.ti, f.adminCookie, f.bob.ID, s3, "overview-bucket", "bob-data")

	// All three backends (default local, Alice local override, Bob S3 override) are reachable.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, adminSystemOverviewPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(string(body), s3TestAccessKey) || strings.Contains(string(body), s3TestSecretKey) {
		t.Fatalf("overview leaked S3 credentials: %s", body)
	}
	healthy := decodeIsolation[system.Overview](t, body)
	if healthy.Status != "healthy" {
		t.Fatalf("status = %q, want healthy (%+v)", healthy.Status, healthy.StorageBackends)
	}
	if len(healthy.StorageBackends) != 3 {
		t.Fatalf("expected 3 backends, got %+v", healthy.StorageBackends)
	}
	for _, b := range healthy.StorageBackends {
		if !b.Reachable {
			t.Fatalf("expected backend %s reachable, got %+v", b.ID, b)
		}
	}

	// Remove Alice's local directory and fail Bob's S3 bucket with 403.
	if err := os.RemoveAll(aliceLocalDir); err != nil {
		t.Fatalf("remove alice local dir: %v", err)
	}
	s3.SetListFail(http.StatusForbidden)

	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminSystemOverviewPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(string(body), s3TestAccessKey) || strings.Contains(string(body), s3TestSecretKey) {
		t.Fatalf("degraded overview leaked S3 credentials: %s", body)
	}
	degraded := decodeIsolation[system.Overview](t, body)
	if degraded.Status != "degraded" || !degraded.DatabaseOK {
		t.Fatalf("status = %q / db_ok=%v, want degraded / true", degraded.Status, degraded.DatabaseOK)
	}

	byID := make(map[string]system.StorageBackendStatus, len(degraded.StorageBackends))
	for _, b := range degraded.StorageBackends {
		byID[b.ID] = b
	}
	if !byID["default"].Reachable {
		t.Fatalf("expected default backend still reachable, got %+v", byID["default"])
	}
	localOverride := byID["local:alice"]
	if localOverride.Reachable || localOverride.Detail == "" {
		t.Fatalf("expected local:alice unreachable with detail, got %+v", localOverride)
	}
	s3Override := byID["s3:bob"]
	if s3Override.Reachable || !strings.Contains(s3Override.Detail, "403") {
		t.Fatalf("expected s3:bob unreachable with 403 detail, got %+v", s3Override)
	}
}

func waitForAdminSystemTickEvents(t *testing.T, br *bufio.Reader, wantSeq int64) (system.Reading, system.Overview) {
	t.Helper()
	var (
		gotReading  bool
		gotOverview bool
		reading     system.Reading
		overview    system.Overview
	)
	for !(gotReading && gotOverview) {
		ev, err := readAdminSSEEvent(br)
		if err != nil {
			t.Fatalf("waiting for system.reading seq=%d and system.overview: %v", wantSeq, err)
		}
		switch ev.Event {
		case adminstream.EventSystemReading:
			var r system.Reading
			if err := json.Unmarshal([]byte(ev.Data), &r); err != nil {
				t.Fatalf("decode system.reading %q: %v", ev.Data, err)
			}
			if r.Seq == wantSeq {
				reading = r
				gotReading = true
			}
		case adminstream.EventSystemOverview:
			var o system.Overview
			if err := json.Unmarshal([]byte(ev.Data), &o); err != nil {
				t.Fatalf("decode system.overview %q: %v", ev.Data, err)
			}
			overview = o
			gotOverview = true
		}
	}
	return reading, overview
}

func TestAdminSystemMonitoringSamplerAndStream(t *testing.T) {
	t.Parallel()

	// Real in-process iCal feed server so we verify genuine background sync throughput.
	feedServer, _, feedOpt := testFeed(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(gardenEvent))
	})
	f := newIsolationFixture(t, feedOpt)

	// 1. Unauthenticated and non-Admin callers are rejected.
	for _, tc := range []struct {
		name       string
		cookie     *http.Cookie
		wantStatus int
		wantCode   string
	}{
		{"unauth", nil, http.StatusUnauthorized, "unauthenticated"},
		{"non-admin", f.bobCookie, http.StatusForbidden, "admin_required"},
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, adminSystemReadingsPath, nil, tc.cookie, nil)
		assertAccountStatus(t, resp, body, tc.wantStatus, tc.wantCode)
	}

	// 2. Start-up reading (seq=1) is already present right after startup.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, adminSystemReadingsPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("readings Cache-Control = %q, want no-store", cc)
	}
	initial := decodeIsolation[httpapi.AdminSystemReadingsResponseBody](t, body)
	if initial.Capacity != system.DefaultSamplerCapacity || initial.IntervalSeconds != 60 {
		t.Fatalf("unexpected buffer metadata: capacity=%d interval=%d", initial.Capacity, initial.IntervalSeconds)
	}
	if len(initial.Readings) != 1 || initial.Readings[0].Seq != 1 || initial.LatestSeq != 1 {
		t.Fatalf("expected single start-up reading seq=1, got %+v", initial.Readings)
	}
	r1 := initial.Readings[0]
	if r1.IntervalSeconds != 0 || r1.UptimeSeconds != 0 {
		t.Fatalf("start-up reading timing = %+v, want interval=0 uptime=0", r1)
	}
	if r1.RSSBytes <= 0 || r1.HeapAllocBytes <= 0 || r1.Goroutines <= 0 || r1.DatabaseBytes <= 0 || !r1.LocalStorageAvailable {
		t.Fatalf("expected positive runtime/disk gauges on start-up reading, got %+v", r1)
	}

	// 3. Inject deterministic process and disk readers for clock-driven ticks.
	var procMu sync.Mutex
	curCPU := 10 * time.Second
	curRSS := int64(48 << 20)
	f.ti.Instance.SystemSampler().SetProcessReader(func() (system.ProcessStats, error) {
		procMu.Lock()
		defer procMu.Unlock()
		return system.ProcessStats{CPUTime: curCPU, RSSBytes: curRSS, NumCPU: 2}, nil
	})
	var diskMu sync.Mutex
	curFree := int64(80 << 30)
	curTotal := int64(100 << 30)
	f.ti.Instance.System().SetStatFS(func(string) (int64, int64, error) {
		diskMu.Lock()
		defer diskMu.Unlock()
		return curFree, curTotal, nil
	})

	// 4. Open Admin SSE stream and Bob's per-User SSE stream.
	adminCtx, adminCancel := context.WithCancel(t.Context())
	defer adminCancel()
	adminResp, adminReader := openSSEWithCookie(t, f.ti, adminCtx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	bobCtx, bobCancel := context.WithCancel(t.Context())
	defer bobCancel()
	bobResp, bobReader := openSSEWithCookie(t, f.ti, bobCtx, "/api/v1/events", f.bobCookie)
	defer bobResp.Body.Close()

	// 5. Generate real HTTP traffic (2xx + 4xx + request/response bytes) and a real
	// background Calendar feed sync before advancing the first minute.
	notFoundResp, _ := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/nonexistent-monitoring-probe", nil, f.adminCookie, nil)
	if notFoundResp.StatusCode != http.StatusNotFound {
		t.Fatalf("probe 404 status = %d, want 404", notFoundResp.StatusCode)
	}
	source := feedAddress(feedServer, "published.example.test") + "/calendar.ics"
	feedJobID := submitSubscription(t, f, source, uuid.NewString())
	doneFeedJob(t, f, feedJobID, "succeeded")

	backupFile := filepath.Join(f.ti.DataDir, "backups", "manual", "sampler-probe.tar.gz")
	if err := os.MkdirAll(filepath.Dir(backupFile), 0o750); err != nil {
		t.Fatalf("mkdir backups: %v", err)
	}
	const backupSize = 2048
	if err := os.WriteFile(backupFile, make([]byte, backupSize), 0o600); err != nil {
		t.Fatalf("write backup probe: %v", err)
	}

	// Advance minute 1 -> wait for seq=2 reading + system.overview on Admin stream.
	f.ti.Clock.Advance(time.Minute)
	r2, ov2 := waitForAdminSystemTickEvents(t, adminReader, 2)
	if r2.IntervalSeconds != 60 || r2.UptimeSeconds != 60 {
		t.Fatalf("r2 timing = %+v, want interval=60 uptime=60", r2)
	}
	if r2.RSSBytes != 48<<20 || r2.BackupsBytes != backupSize || !r2.LocalStorageAvailable || r2.LocalFreeBytes != 80<<30 || r2.LocalTotalBytes != 100<<30 {
		t.Fatalf("r2 gauges = %+v", r2)
	}
	if r2.Requests2xx <= 0 || r2.Requests4xx <= 0 || r2.RequestsPerMin <= 0 {
		t.Fatalf("r2 request counts/rate = %+v, want > 0 for 2xx, 4xx, and rate", r2)
	}
	if r2.BytesIn <= 0 || r2.BytesOut <= 0 || r2.BytesInPerMin <= 0 || r2.BytesOutPerMin <= 0 {
		t.Fatalf("r2 bandwidth = %+v, want > 0 bytes in/out and rates", r2)
	}
	if r2.SyncCalendarItems != 1 || r2.SyncItems != 1 || r2.SyncItemsPerMin != 1 {
		t.Fatalf("r2 sync throughput = %+v, want 1 calendar sync item (1/min)", r2)
	}
	if ov2.Status != "healthy" || ov2.UptimeSeconds != 60 || ov2.BackupsBytes != backupSize {
		t.Fatalf("streamed system.overview = %+v, want healthy / 60s / backups=%d", ov2, backupSize)
	}

	// 6. Advance minute 2 with +12s CPU across 2 CPUs (= 10% CPU) and updated RSS/free space.
	procMu.Lock()
	curCPU += 12 * time.Second
	curRSS = 52 << 20
	procMu.Unlock()
	diskMu.Lock()
	curFree = 75 << 30
	diskMu.Unlock()

	f.ti.Clock.Advance(time.Minute)
	r3, ov3 := waitForAdminSystemTickEvents(t, adminReader, 3)
	if r3.IntervalSeconds != 60 || r3.UptimeSeconds != 120 {
		t.Fatalf("r3 timing = %+v, want interval=60 uptime=120", r3)
	}
	if r3.CPUPercent != 10 {
		t.Fatalf("r3 CPUPercent = %v, want 10", r3.CPUPercent)
	}
	if r3.RSSBytes != 52<<20 || r3.LocalFreeBytes != 75<<30 {
		t.Fatalf("r3 rss/free = %+v, want 52MiB / 75GiB", r3)
	}
	if ov3.UptimeSeconds != 120 || ov3.LocalStorage.FreeBytes != 75<<30 {
		t.Fatalf("ov3 = %+v, want uptime=120 free=75GiB", ov3)
	}

	// 7. Advance minute 3 cleanly one minute at a time (seq=4, interval=60s, uptime=180s).
	procMu.Lock()
	curCPU += 24 * time.Second // 24s / (60s * 2 CPUs) = 20% CPU
	procMu.Unlock()
	f.ti.Clock.Advance(time.Minute)
	r4, _ := waitForAdminSystemTickEvents(t, adminReader, 4)
	if r4.IntervalSeconds != 60 || r4.UptimeSeconds != 180 || r4.CPUPercent != 20 {
		t.Fatalf("minute 3 r4 = %+v, want interval=60 uptime=180 cpu=20", r4)
	}

	// 8. Verify REST returns all 4 readings chronologically and supports since_seq.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminSystemReadingsPath, nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	all := decodeIsolation[httpapi.AdminSystemReadingsResponseBody](t, body)
	if len(all.Readings) != 4 || all.LatestSeq != 4 {
		t.Fatalf("REST readings len=%d latest_seq=%d, want 4/4", len(all.Readings), all.LatestSeq)
	}
	for i, wantSeq := range []int64{1, 2, 3, 4} {
		if all.Readings[i].Seq != wantSeq {
			t.Fatalf("REST readings[%d].Seq = %d, want %d", i, all.Readings[i].Seq, wantSeq)
		}
	}
	if all.Totals.SyncCalendarItems != 1 || all.Totals.SyncItems != 1 || all.Totals.Requests2xx <= 0 || all.Totals.Requests4xx <= 0 {
		t.Fatalf("unexpected running totals: %+v", all.Totals)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, adminSystemReadingsPath+"?since_seq=2", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	filtered := decodeIsolation[httpapi.AdminSystemReadingsResponseBody](t, body)
	if len(filtered.Readings) != 2 || filtered.Readings[0].Seq != 3 || filtered.Readings[1].Seq != 4 {
		t.Fatalf("since_seq=2 returned %+v, want [3, 4]", filtered.Readings)
	}

	// 9. Verify the per-User SSE stream never receives Admin system.reading or system.overview events.
	folderResp, folderBody := doJSONReq(t, f.ti, http.MethodPost, driveItemsPath+"/folders", map[string]any{
		"name": "bob-monitoring-fence",
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, folderResp, folderBody, http.StatusCreated, "")
	for {
		ev, err := readAdminSSEEvent(bobReader)
		if err != nil {
			t.Fatalf("read bob user stream: %v", err)
		}
		if ev.Event == adminstream.EventSystemReading || ev.Event == adminstream.EventSystemOverview {
			t.Fatalf("per-User stream leaked Admin event %q: %+v", ev.Event, ev)
		}
		if ev.Event == "item.changed" {
			break
		}
	}

	// 10. Verify nothing is written to SQLite: no monitoring table exists and
	// restarting an Instance on the same data directory starts fresh with only
	// its own start-up reading (seq=1), losing all prior in-memory history.
	adminCancel()
	_ = adminResp.Body.Close()

	rows, err := f.ti.DB.Reader().QueryContext(t.Context(), "SELECT name FROM sqlite_master WHERE type='table'")
	if err != nil {
		t.Fatalf("query sqlite_master: %v", err)
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatalf("scan table name: %v", err)
		}
		lower := strings.ToLower(name)
		for _, forbidden := range []string{"monitor", "metric", "reading", "sampler", "telemetry"} {
			if strings.Contains(lower, forbidden) {
				t.Fatalf("unexpected monitoring table %q in SQLite; readings must stay in memory only", name)
			}
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate sqlite_master: %v", err)
	}
	_ = rows.Close()

	// Verify restart resets the in-memory readings buffer to a fresh start-up reading (seq=1).
	dataDir := f.ti.DataDir
	bobCancel()
	_ = bobResp.Body.Close()
	if hub := f.ti.Instance.SSE(); hub != nil {
		hub.Shutdown()
	}
	if adminHub := f.ti.Instance.AdminStream(); adminHub != nil {
		adminHub.Shutdown()
	}
	f.ti.Server.Close()
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatalf("close initial instance: %v", err)
	}

	restarted := testutil.NewTestInstance(t, testutil.WithDataDir(dataDir))
	restartedAdminCookie := loginAccount(t, restarted, "admin", isolationPassword)
	restartResp, restartBody := doJSONReq(t, restarted, http.MethodGet, adminSystemReadingsPath, nil, restartedAdminCookie, nil)
	assertAccountStatus(t, restartResp, restartBody, http.StatusOK, "")
	afterRestart := decodeIsolation[httpapi.AdminSystemReadingsResponseBody](t, restartBody)
	if len(afterRestart.Readings) != 1 || afterRestart.LatestSeq != 1 || afterRestart.Readings[0].Seq != 1 {
		t.Fatalf("restarted instance readings = %+v (latest_seq=%d), want fresh start-up reading seq=1 only", afterRestart.Readings, afterRestart.LatestSeq)
	}
}

// blockScheduledBackupDir replaces <dataDir>/backups/scheduled with a regular
// file so the next scheduled backup fails naturally with ENOTDIR, and returns
// an idempotent restore function also registered with t.Cleanup.
func blockScheduledBackupDir(t *testing.T, dataDir string) func() {
	t.Helper()
	schedDir, err := backup.KindDir(dataDir, backup.KindScheduled)
	if err != nil {
		t.Fatalf("KindDir(scheduled): %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(schedDir), 0o750); err != nil {
		t.Fatalf("mkdir backups parent: %v", err)
	}
	savedSchedDir := schedDir + ".saved"
	hadExisting := false
	if _, statErr := os.Stat(schedDir); statErr == nil {
		if err := os.Rename(schedDir, savedSchedDir); err != nil {
			t.Fatalf("move scheduled dir aside: %v", err)
		}
		hadExisting = true
	}
	if err := os.WriteFile(schedDir, []byte("not-a-directory"), 0o600); err != nil {
		if hadExisting {
			_ = os.Rename(savedSchedDir, schedDir)
		}
		t.Fatalf("write blocking file at scheduled dir: %v", err)
	}
	var once sync.Once
	restore := func() {
		once.Do(func() {
			_ = os.Remove(schedDir)
			if hadExisting {
				_ = os.Rename(savedSchedDir, schedDir)
			}
		})
	}
	t.Cleanup(restore)
	return restore
}

func TestAdminSystemOverviewLastScheduledBackup(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_BACKUP_SCHEDULE_INTERVAL_HOURS": "12",
	}))
	headers := sameOriginHeaders(ti)

	resp, body := doJSONReq(t, ti, http.MethodPost, "/api/v1/auth/setup", map[string]any{
		"email":        "sys-backup-admin@example.test",
		"username":     "sysbackupadmin",
		"display_name": "Sys Backup Admin",
		"password":     isolationPassword,
	}, nil, headers)
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	adminCookie := requireAuditSessionCookie(t, ti, resp)

	// 1. Before any scheduled backup has run, last_scheduled_backup is omitted.
	resp, body = doJSONReq(t, ti, http.MethodGet, adminSystemOverviewPath, nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(string(body), `"last_scheduled_backup"`) {
		t.Fatalf("expected last_scheduled_backup omitted before any scheduled run: %s", body)
	}
	initial := decodeIsolation[system.Overview](t, body)
	if initial.LastScheduledBackup != nil {
		t.Fatalf("initial.LastScheduledBackup = %+v, want nil", initial.LastScheduledBackup)
	}

	sseCtx, sseCancel := context.WithCancel(t.Context())
	defer sseCancel()
	sseResp, sseReader := openSSEWithCookie(t, ti, sseCtx, adminEventsPath, adminCookie)
	defer sseResp.Body.Close()

	// 2. When a scheduled backup fails, the overview reports the failed status, timestamp, and error.
	restoreSchedDir := blockScheduledBackupDir(t, ti.DataDir)
	ti.Clock.Advance(12 * time.Hour)
	failEv := waitBackupUpdatedEvent(t, sseReader)
	if failEv.Kind != backup.KindScheduled || failEv.Status != backup.RunStatusFailed || failEv.Error == "" {
		t.Fatalf("expected failed scheduled backup.updated event, got %+v", failEv)
	}
	restoreSchedDir()

	resp, body = doJSONReq(t, ti, http.MethodGet, adminSystemOverviewPath, nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterFail := decodeIsolation[system.Overview](t, body)
	if afterFail.LastScheduledBackup == nil {
		t.Fatalf("expected last_scheduled_backup after failure, got nil: %s", body)
	}
	if afterFail.LastScheduledBackup.Status != string(backup.RunStatusFailed) {
		t.Fatalf("last_scheduled_backup.status = %q, want failed", afterFail.LastScheduledBackup.Status)
	}
	if afterFail.LastScheduledBackup.Error != failEv.Error {
		t.Fatalf("last_scheduled_backup.error = %q, want %q", afterFail.LastScheduledBackup.Error, failEv.Error)
	}
	if afterFail.LastScheduledBackup.StartedAt.IsZero() || !afterFail.LastScheduledBackup.FinishedAt.Equal(failEv.FinishedAt) {
		t.Fatalf("last_scheduled_backup timestamps = (%v, %v), want finished=%v",
			afterFail.LastScheduledBackup.StartedAt, afterFail.LastScheduledBackup.FinishedAt, failEv.FinishedAt)
	}

	// Streamed system.overview events also carry the failed last_scheduled_backup.
	ti.Clock.Advance(time.Minute)
	var streamedFail system.Overview
	for {
		ev, err := readAdminSSEEvent(sseReader)
		if err != nil {
			t.Fatalf("waiting for system.overview after failure: %v", err)
		}
		if ev.Event != adminstream.EventSystemOverview {
			continue
		}
		if err := json.Unmarshal([]byte(ev.Data), &streamedFail); err != nil {
			t.Fatalf("decode system.overview %q: %v", ev.Data, err)
		}
		if streamedFail.LastScheduledBackup != nil && streamedFail.LastScheduledBackup.Status == string(backup.RunStatusFailed) {
			break
		}
	}
	if streamedFail.LastScheduledBackup.Error != failEv.Error {
		t.Fatalf("streamed overview last_scheduled_backup.error = %q, want %q", streamedFail.LastScheduledBackup.Error, failEv.Error)
	}

	// 3. When a later scheduled backup succeeds, the overview switches to succeeded and clears the error.
	ti.Clock.Advance(12 * time.Hour)
	okEv := waitBackupUpdatedEvent(t, sseReader)
	if okEv.Kind != backup.KindScheduled || okEv.Status != backup.RunStatusSucceeded {
		t.Fatalf("expected succeeded scheduled backup.updated event, got %+v", okEv)
	}

	resp, body = doJSONReq(t, ti, http.MethodGet, adminSystemOverviewPath, nil, adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterSuccess := decodeIsolation[system.Overview](t, body)
	if afterSuccess.LastScheduledBackup == nil {
		t.Fatalf("expected last_scheduled_backup after success, got nil: %s", body)
	}
	if afterSuccess.LastScheduledBackup.Status != string(backup.RunStatusSucceeded) || afterSuccess.LastScheduledBackup.Error != "" {
		t.Fatalf("last_scheduled_backup after success = %+v, want succeeded with empty error", afterSuccess.LastScheduledBackup)
	}
	if !afterSuccess.LastScheduledBackup.FinishedAt.Equal(okEv.FinishedAt) || !afterSuccess.LastScheduledBackup.FinishedAt.After(failEv.FinishedAt) {
		t.Fatalf("last_scheduled_backup.finished_at = %v, want %v (after %v)",
			afterSuccess.LastScheduledBackup.FinishedAt, okEv.FinishedAt, failEv.FinishedAt)
	}

	// 4. When scheduled backups are disabled, last_scheduled_backup stays omitted
	// even if a prior failed scheduled run exists in backup_runs.
	disabled := testutil.NewTestInstance(t, testutil.WithEnv(map[string]string{
		"OUTPOST_BACKUP_SCHEDULE_ENABLED": "false",
	}))
	resp, body = doJSONReq(t, disabled, http.MethodPost, "/api/v1/auth/setup", map[string]any{
		"email":        "sys-backup-disabled@example.test",
		"username":     "sysbackupdisabled",
		"display_name": "Sys Backup Disabled",
		"password":     isolationPassword,
	}, nil, sameOriginHeaders(disabled))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	disabledCookie := requireAuditSessionCookie(t, disabled, resp)

	now := disabled.Clock.Now().UTC()
	if err := disabled.DB.WriteTx(t.Context(), func(txCtx context.Context, q *sqlcgen.Queries) error {
		return q.InsertBackupRun(txCtx, sqlcgen.InsertBackupRunParams{
			ID:           id.MustNew(id.PrefixBackup),
			Kind:         string(backup.KindScheduled),
			Status:       string(backup.RunStatusFailed),
			ErrorMessage: sql.NullString{String: "prior failure before disabling schedule", Valid: true},
			StartedAt:    db.FormatTime(now.Add(-time.Minute)),
			FinishedAt:   db.FormatTime(now),
		})
	}); err != nil {
		t.Fatalf("seed historical failed scheduled run: %v", err)
	}

	resp, body = doJSONReq(t, disabled, http.MethodGet, adminSystemOverviewPath, nil, disabledCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if strings.Contains(string(body), `"last_scheduled_backup"`) {
		t.Fatalf("expected last_scheduled_backup omitted when scheduled backups are disabled: %s", body)
	}
	disabledOverview := decodeIsolation[system.Overview](t, body)
	if disabledOverview.LastScheduledBackup != nil {
		t.Fatalf("disabledOverview.LastScheduledBackup = %+v, want nil", disabledOverview.LastScheduledBackup)
	}
}
