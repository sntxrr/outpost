package app_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

type sseFrame struct {
	Event string
	Data  string
}

type mailSSEStream struct {
	events <-chan sseFrame
	errCh  <-chan error
}

// openMailSSE subscribes to /api/v1/events so tests wait on real server-emitted
// job.updated and sync.status events rather than fixed wall-clock deadlines.
func openMailSSE(t *testing.T, f isolationFixture, cookie *http.Cookie) *mailSSEStream {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.ti.URL+"/api/v1/events", nil)
	if err != nil {
		cancel()
		t.Fatalf("new SSE request: %v", err)
	}
	req.AddCookie(cookie)
	client := f.ti.NewHTTPClient()
	resp, err := client.Do(req)
	if err != nil {
		cancel()
		t.Fatalf("open SSE stream: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		cancel()
		t.Fatalf("SSE stream status = %d, want 200", resp.StatusCode)
	}

	events := make(chan sseFrame, 256)
	errCh := make(chan error, 1)
	go func() {
		defer close(events)
		defer func() { _ = resp.Body.Close() }()
		scanner := bufio.NewScanner(resp.Body)
		scanner.Buffer(make([]byte, 0, 64<<10), 1<<20)
		var evName string
		var dataLines []string
		for scanner.Scan() {
			line := scanner.Text()
			if line == "" {
				if evName != "" || len(dataLines) > 0 {
					select {
					case events <- sseFrame{Event: evName, Data: strings.Join(dataLines, "\n")}:
					case <-ctx.Done():
						return
					}
					evName = ""
					dataLines = nil
				}
				continue
			}
			if strings.HasPrefix(line, ":") {
				continue
			}
			if v, ok := strings.CutPrefix(line, "event: "); ok {
				evName = strings.TrimSpace(v)
			} else if v, ok := strings.CutPrefix(line, "data: "); ok {
				dataLines = append(dataLines, v)
			}
		}
		if err := scanner.Err(); err != nil && ctx.Err() == nil {
			errCh <- err
		}
	}()
	t.Cleanup(func() {
		cancel()
		_ = resp.Body.Close()
		client.CloseIdleConnections()
	})
	return &mailSSEStream{events: events, errCh: errCh}
}

// jobError is the text of a job's last error, or "none".
func jobError(lastError *string) string {
	if lastError == nil {
		return "none"
	}
	return *lastError
}

// waitJobs waits until a job of each kind has succeeded, in whichever order
// they finish. Two jobs started by one action can finish either way round,
// and waiting for them one after the other loses the event of the one that
// finished first.
func (s *mailSSEStream) waitJobs(t *testing.T, kinds ...string) {
	t.Helper()
	pending := make(map[string]bool, len(kinds))
	for _, k := range kinds {
		pending[k] = true
	}
	for len(pending) > 0 {
		select {
		case <-t.Context().Done():
			t.Fatalf("test context ended waiting for jobs %v: %v", pending, t.Context().Err())
		case err := <-s.errCh:
			t.Fatalf("SSE stream error waiting for jobs %v: %v", pending, err)
		case frame, ok := <-s.events:
			if !ok {
				t.Fatalf("SSE stream closed waiting for jobs %v", pending)
			}
			if frame.Event != sse.EventJobUpdated {
				continue
			}
			var ev sse.JobUpdatedEvent
			if err := json.Unmarshal([]byte(frame.Data), &ev); err != nil || !pending[ev.Kind] {
				continue
			}
			switch ev.Status {
			case "succeeded":
				delete(pending, ev.Kind)
			case "failed", "cancelled":
				t.Fatalf("job %s (%s) finished with status %q, want succeeded (err=%s)", ev.JobID, ev.Kind, ev.Status, jobError(ev.LastError))
			}
		}
	}
}

// waitSyncStatus waits for the account's sync.status event with this state.
func (s *mailSSEStream) waitSyncStatus(t *testing.T, accountID, state string) {
	t.Helper()
	for {
		select {
		case <-t.Context().Done():
			t.Fatalf("test context ended waiting for sync.status %q: %v", state, t.Context().Err())
		case err := <-s.errCh:
			t.Fatalf("SSE stream error waiting for sync.status %q: %v", state, err)
		case frame, ok := <-s.events:
			if !ok {
				t.Fatalf("SSE stream closed before sync.status %q", state)
			}
			if frame.Event == sse.EventSyncStatus && syncStatus(accountID, state)([]byte(frame.Data)) {
				return
			}
		}
	}
}

func (s *mailSSEStream) waitJob(t *testing.T, matchJobID, matchKind, wantStatus string) sse.JobUpdatedEvent {
	t.Helper()
	for {
		select {
		case <-t.Context().Done():
			t.Fatalf("test context ended waiting for job.updated (id=%q kind=%q status=%q): %v", matchJobID, matchKind, wantStatus, t.Context().Err())
		case err := <-s.errCh:
			t.Fatalf("SSE stream error waiting for job.updated: %v", err)
		case frame, ok := <-s.events:
			if !ok {
				t.Fatalf("SSE stream closed before job.updated (id=%q kind=%q status=%q)", matchJobID, matchKind, wantStatus)
			}
			if frame.Event != sse.EventJobUpdated {
				continue
			}
			var ev sse.JobUpdatedEvent
			if err := json.Unmarshal([]byte(frame.Data), &ev); err != nil {
				continue
			}
			if matchJobID != "" && ev.JobID != matchJobID {
				continue
			}
			if matchKind != "" && ev.Kind != matchKind {
				continue
			}
			switch ev.Status {
			case "succeeded", "failed", "cancelled":
				if ev.Status != wantStatus {
					t.Fatalf("job %s (%s) finished with status %q, want %q (err=%s)", ev.JobID, ev.Kind, ev.Status, wantStatus, jobError(ev.LastError))
				}
				return ev
			}
		}
	}
}

func triggerMailSyncAndWaitSSE(t *testing.T, f isolationFixture, stream *mailSSEStream, cookie *http.Cookie, accountID, wantStatus string) {
	t.Helper()
	// A sync asked for while one is going joins it, and that one may have
	// read the mailbox before the change the caller just made. Wait for it
	// to finish so this request gets a sync of its own.
	waitForNoPendingJobs(t, f, mail.KindSyncAccount)
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+accountID+"/sync", nil, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	var accepted struct {
		JobID string `json:"job_id"`
	}
	if err := json.Unmarshal(body, &accepted); err != nil {
		t.Fatalf("decode sync accepted: %v", err)
	}
	if !id.IsValid(id.PrefixJob, accepted.JobID) {
		t.Fatalf("invalid job_id %q", accepted.JobID)
	}
	if gotLoc := resp.Header.Get("Location"); gotLoc != "/api/v1/jobs/"+accepted.JobID {
		t.Fatalf("Location = %q, want /api/v1/jobs/%s", gotLoc, accepted.JobID)
	}
	stream.waitJob(t, accepted.JobID, mail.KindSyncAccount, wantStatus)
}

func countSucceededPollJobs(t *testing.T, f isolationFixture) int {
	t.Helper()
	var n int
	if err := f.ti.DB.Reader().QueryRowContext(
		t.Context(),
		`SELECT count(*) FROM jobs WHERE kind = ? AND status = 'succeeded'`,
		mail.KindPollAccounts,
	).Scan(&n); err != nil {
		t.Fatalf("count poll jobs: %v", err)
	}
	return n
}

func countJobsOfKind(t *testing.T, f isolationFixture, kind string) int {
	t.Helper()
	var n int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM jobs WHERE kind = ?`, kind).Scan(&n); err != nil {
		t.Fatalf("count %s jobs: %v", kind, err)
	}
	return n
}

func waitForPollJobCount(t *testing.T, f isolationFixture, minCount int) {
	t.Helper()
	for countSucceededPollJobs(t, f) < minCount {
		if err := t.Context().Err(); err != nil {
			t.Fatalf("timed out waiting for %s count >= %d: %v", mail.KindPollAccounts, minCount, err)
		}
		runtime.Gosched()
	}
}

func listMailMessagesHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, query string) struct {
	Items      []mail.MailMessageSummary `json:"items"`
	NextCursor *string                   `json:"next_cursor"`
	HasMore    bool                      `json:"has_more"`
} {
	t.Helper()
	path := mailMessagesPath
	if query != "" {
		path += "?" + query
	}
	resp, body := doJSONReq(t, f.ti, http.MethodGet, path, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var page struct {
		Items      []mail.MailMessageSummary `json:"items"`
		NextCursor *string                   `json:"next_cursor"`
		HasMore    bool                      `json:"has_more"`
	}
	if err := json.Unmarshal(body, &page); err != nil {
		t.Fatalf("decode mail messages page: %v", err)
	}
	return page
}

func TestMailInboxSyncPollReadAndWriteBackHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{
		Hostnames: []string{"imap.example.test"},
		// No IDLE, so step 5 sees the poll, not IDLE, pick up new mail
		// (mail_live_test.go covers IDLE).
		DisableIdle: true,
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	imapPass := "alice-inbox-app-password"
	fakeAcct, err := fake.AddAccount("alice@example.test", imapPass)
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	// Deliver initial INBOX messages:
	// 1. Plain text with threading headers & Cc (unread).
	uidPlain, err := fakeAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira Chen <samira@studio.example>",
		To:      []string{"Alice <alice@example.test>"},
		Subject: "Weekend cabin checklist",
		Body:    "Hi Alice,\nCheck-in opens at 4:00 PM on Friday.\nSee you there!",
		Date:    time.Date(2026, 11, 30, 10, 0, 0, 0, time.UTC),
		Headers: map[string]string{
			"Cc":          "Devon Ortiz <devon@workshop.example>",
			"Reply-To":    "replies@studio.example",
			"Message-ID":  "<cabin-2@studio.example>",
			"In-Reply-To": "<cabin-1@studio.example>",
			"References":  "<cabin-0@studio.example> <cabin-1@studio.example>",
			"X-Custom":    "outpost-header-probe",
		},
	})
	if err != nil {
		t.Fatalf("DeliverMessage plain: %v", err)
	}

	// 2. Multipart message with attachment, already \Seen and \Flagged.
	rawMultipart := strings.Join([]string{
		"From: Billing <billing@northwind.example>",
		"To: alice@example.test",
		"Subject: November invoice",
		"Date: Mon, 30 Nov 2026 11:00:00 +0000",
		"Message-ID: <inv-nov@northwind.example>",
		"MIME-Version: 1.0",
		`Content-Type: multipart/mixed; boundary="b1"`,
		"",
		"--b1",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Please find your November invoice attached.",
		"--b1",
		`Content-Type: application/pdf; name="november.pdf"`,
		`Content-Disposition: attachment; filename="november.pdf"`,
		"Content-Transfer-Encoding: base64",
		"",
		"JVBERi0xLjQK",
		"--b1--",
		"",
	}, "\r\n")
	uidMultipart, err := fakeAcct.Deliver(
		"INBOX",
		[]byte(rawMultipart),
		fakemail.WithFlags(imap.FlagSeen, imap.FlagFlagged),
		fakemail.WithInternalDate(time.Date(2026, 11, 30, 11, 0, 0, 0, time.UTC)),
	)
	if err != nil {
		t.Fatalf("Deliver multipart: %v", err)
	}

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)

	// Connect Alice's Mail Account over verified implicit TLS.
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Personal",
		"email":         "alice@example.test",
		"color":         "#10b981",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": imapPass,
	})

	// 1. Trigger first sync and wait for job.updated over SSE.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	// Account status updated to ready with last_synced_at populated.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+acct.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	syncedAcct := decodeIsolation[mail.MailAccountResource](t, body)
	if syncedAcct.State != "ready" || syncedAcct.LastSyncedAt == "" || syncedAcct.LastError != "" {
		t.Fatalf("synced account = %+v, want state=ready with last_synced_at", syncedAcct)
	}

	// Folders list includes INBOX with 2 total, 1 unread.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailFoldersPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var foldersResp struct {
		Items []mail.MailFolderResource `json:"items"`
	}
	if err := json.Unmarshal(body, &foldersResp); err != nil {
		t.Fatal(err)
	}
	if len(foldersResp.Items) != 1 || foldersResp.Items[0].Role != "inbox" ||
		foldersResp.Items[0].TotalCount != 2 || foldersResp.Items[0].UnreadCount != 1 {
		t.Fatalf("folders = %+v, want 1 inbox with total=2 unread=1", foldersResp.Items)
	}
	inboxFolder := foldersResp.Items[0]

	// First sync fetched bodies with BODY.PEEK[] so uidPlain is still UNSEEN on the IMAP server.
	serverFlags, err := fakeAcct.MessageFlags("INBOX", uidPlain)
	if err != nil {
		t.Fatalf("MessageFlags(uidPlain): %v", err)
	}
	if slices.Contains(serverFlags, imap.FlagSeen) {
		t.Fatalf("first sync must not set \\Seen on server; got flags %v", serverFlags)
	}

	// Messages list returns both newest-first with stable msg_ IDs.
	page := listMailMessagesHTTP(t, f, f.aliceCookie, "")
	if len(page.Items) != 2 {
		t.Fatalf("messages len = %d, want 2", len(page.Items))
	}
	if page.Items[0].UID != int64(uidMultipart) || page.Items[1].UID != int64(uidPlain) {
		t.Fatalf("unexpected message order: got UIDs [%d, %d], want [%d, %d]",
			page.Items[0].UID, page.Items[1].UID, uidMultipart, uidPlain)
	}
	plainSummary := page.Items[1]
	multipartSummary := page.Items[0]
	if !id.IsValid(id.PrefixMessage, plainSummary.ID) || !id.IsValid(id.PrefixMessage, multipartSummary.ID) {
		t.Fatalf("message IDs missing msg_ prefix: %q, %q", plainSummary.ID, multipartSummary.ID)
	}
	if plainSummary.IsRead || !multipartSummary.IsRead || !multipartSummary.IsFlagged || !multipartSummary.HasAttachments {
		t.Fatalf("unexpected flags/attachment summary: plain=%+v multipart=%+v", plainSummary, multipartSummary)
	}

	// Verify zstd content-addressed blob exists on disk under dataDir/cache/mail/<workspace_id>.
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acct.ID)
	var blobSHA, bodyStructJSON string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT raw_blob_sha256, body_structure_json FROM mail_messages WHERE id = ?`, plainSummary.ID,
	).Scan(&blobSHA, &bodyStructJSON); err != nil {
		t.Fatalf("query stored message metadata: %v", err)
	}
	if len(blobSHA) != 64 || bodyStructJSON == "" || bodyStructJSON == "{}" {
		t.Fatalf("unexpected blobSHA=%q bodyStructJSON=%q", blobSHA, bodyStructJSON)
	}
	blobDiskPath := filepath.Join(f.ti.DataDir, "cache", "mail", wsID, blobSHA[:2], blobSHA+".zst")
	onDisk, err := os.ReadFile(blobDiskPath)
	if err != nil {
		t.Fatalf("ReadFile(%s): %v", blobDiskPath, err)
	}
	if !bytes.HasPrefix(onDisk, []byte{0x28, 0xb5, 0x2f, 0xfd}) {
		t.Fatalf("expected zstd-compressed blob at %s", blobDiskPath)
	}

	// 2. Read full message details: plain-text body, sender, recipients, threading headers, attachments.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+plainSummary.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	detail := decodeIsolation[mail.MailMessageDetail](t, body)
	if detail.Subject != "Weekend cabin checklist" ||
		detail.From == nil || detail.From.Name != "Samira Chen" || detail.From.Address != "samira@studio.example" ||
		len(detail.To) != 1 || detail.To[0].Address != "alice@example.test" ||
		len(detail.Cc) != 1 || detail.Cc[0].Address != "devon@workshop.example" ||
		detail.MessageID != "cabin-2@studio.example" ||
		detail.InReplyTo != "cabin-1@studio.example" ||
		len(detail.References) != 2 ||
		!strings.Contains(detail.TextBody, "Check-in opens at 4:00 PM on Friday.") {
		t.Fatalf("unexpected message detail: %+v", detail)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+multipartSummary.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	mpDetail := decodeIsolation[mail.MailMessageDetail](t, body)
	if len(mpDetail.Attachments) != 1 || mpDetail.Attachments[0].Filename != "november.pdf" {
		t.Fatalf("unexpected multipart attachments: %+v", mpDetail.Attachments)
	}

	// 3. View original source and headers.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+plainSummary.ID+"/source", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	src := decodeIsolation[mail.MailMessageSourceResource](t, body)
	if !strings.Contains(src.Raw, "X-Custom: outpost-header-probe") || !strings.Contains(src.Raw, "Check-in opens at 4:00 PM") {
		t.Fatalf("raw source missing expected content: %q", src.Raw)
	}
	foundCustom := false
	for _, h := range src.Headers {
		if strings.EqualFold(h.Name, "X-Custom") && h.Value == "outpost-header-probe" {
			foundCustom = true
		}
	}
	if !foundCustom {
		t.Fatalf("parsed headers missing X-Custom: %+v", src.Headers)
	}

	// 4. Mark message read via PATCH and wait on SSE job.updated for UID STORE write-back.
	patchHeaders := sameOriginHeaders(f.ti)
	patchHeaders["If-Match"] = detail.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, mailMessagesPath+"/"+plainSummary.ID, map[string]any{
		"is_read": true,
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	markedRead := decodeIsolation[mail.MailMessageDetail](t, body)
	if !markedRead.IsRead || markedRead.ETag == detail.ETag {
		t.Fatalf("expected is_read=true with bumped ETag, got %+v", markedRead)
	}

	// Stale If-Match returns 412 version_conflict.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, mailMessagesPath+"/"+plainSummary.ID, map[string]any{
		"is_read": false,
	}, f.aliceCookie, patchHeaders)
	assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")

	stream.waitJob(t, "", mail.KindStoreFlags, "succeeded")
	serverFlags, err = fakeAcct.MessageFlags("INBOX", uidPlain)
	if err != nil {
		t.Fatalf("MessageFlags after mark read: %v", err)
	}
	if !slices.Contains(serverFlags, imap.FlagSeen) {
		t.Fatalf("expected \\Seen on IMAP server after mark read, got %v", serverFlags)
	}

	// Folder unread count dropped to 0.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailFoldersPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if err := json.Unmarshal(body, &foldersResp); err != nil {
		t.Fatal(err)
	}
	if foldersResp.Items[0].ID != inboxFolder.ID || foldersResp.Items[0].UnreadCount != 0 {
		t.Fatalf("expected inbox unread_count=0 after marking read, got %+v", foldersResp.Items[0])
	}

	// Mark unread again and verify \Seen is removed on the fake IMAP server.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, mailMessagesPath+"/"+plainSummary.ID, map[string]any{
		"is_read": false,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	stream.waitJob(t, "", mail.KindStoreFlags, "succeeded")
	serverFlags, err = fakeAcct.MessageFlags("INBOX", uidPlain)
	if err != nil {
		t.Fatalf("MessageFlags after mark unread: %v", err)
	}
	if slices.Contains(serverFlags, imap.FlagSeen) {
		t.Fatalf("expected \\Seen removed on IMAP server after mark unread, got %v", serverFlags)
	}

	// 5. Scheduled poll on the Instance test clock. Alice has Outpost open
	// (the SSE stream) and the server has no IDLE, so the account is checked
	// every 3 minutes.
	uidPolled, err := fakeAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Alerts <alerts@example.test>",
		To:      []string{"alice@example.test"},
		Subject: "Scheduled poll arrival",
		Body:    "Delivered after first sync to verify active polling.",
		Date:    time.Date(2026, 11, 30, 12, 30, 0, 0, time.UTC),
	})
	if err != nil {
		t.Fatalf("DeliverMessage polled: %v", err)
	}

	// Two minutes in, the poller runs but enqueues no sync: the poll job's
	// transaction is where a sync would be enqueued, so its success is the
	// point to look.
	f.waitSyncsSettled(t)
	prevPolls := countSucceededPollJobs(t, f)
	prevSyncs := countJobsOfKind(t, f, mail.KindSyncAccount)
	f.ti.Clock.Advance(2 * time.Minute)
	waitForPollJobCount(t, f, prevPolls+1)
	if got := countJobsOfKind(t, f, mail.KindSyncAccount); got != prevSyncs {
		t.Fatalf("poll enqueued a sync at 2m (active interval is 3m): %d sync jobs, want %d", got, prevSyncs)
	}

	// Two more minutes crosses the 3-minute active interval.
	advanceAfterPollQueued(t, f, 2*time.Minute)
	stream.waitJob(t, "", mail.KindSyncAccount, "succeeded")

	afterPoll := listMailMessagesHTTP(t, f, f.aliceCookie, "")
	var foundPolled, foundStable bool
	for _, item := range afterPoll.Items {
		if item.UID == int64(uidPolled) && item.Subject == "Scheduled poll arrival" {
			foundPolled = true
		}
		if item.UID == int64(uidPlain) {
			if item.ID != plainSummary.ID {
				t.Fatalf("stable msg_ ID changed across poll: %q -> %q", plainSummary.ID, item.ID)
			}
			foundStable = true
		}
	}
	if !foundPolled {
		t.Fatal("active 3-minute poll did not sync new message")
	}
	if !foundStable {
		t.Fatal("previously synced message disappeared after poll")
	}
}

func TestMailInboxKeysetPaginationNoSkipsOrDuplicatesHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	fakeAcct, err := fake.AddAccount("alice@example.test", "keyset-pw")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	// Deliver 7 messages, with #3 and #4 sharing the exact same timestamp to test tie-breaking by ID.
	base := time.Date(2026, 11, 30, 9, 0, 0, 0, time.UTC)
	for i := 1; i <= 7; i++ {
		ts := base.Add(time.Duration(i) * time.Minute)
		if i == 4 {
			ts = base.Add(3 * time.Minute)
		}
		if _, err := fakeAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
			From:    fmt.Sprintf("sender%d@example.test", i),
			To:      []string{"alice@example.test"},
			Subject: fmt.Sprintf("Initial message %d", i),
			Body:    fmt.Sprintf("Body %d", i),
			Date:    ts,
		}); err != nil {
			t.Fatalf("DeliverMessage %d: %v", i, err)
		}
	}

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Personal",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "keyset-pw",
	})
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	// Page 1 (limit=3) captures the 3 newest of the original 7 messages.
	page1 := listMailMessagesHTTP(t, f, f.aliceCookie, "limit=3")
	if len(page1.Items) != 3 || !page1.HasMore || page1.NextCursor == nil {
		t.Fatalf("page1 = %+v, want 3 items with next_cursor", page1)
	}

	// Deliver 2 brand-new messages mid-scroll and sync them!
	for i := 8; i <= 9; i++ {
		if _, err := fakeAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
			From:    fmt.Sprintf("new%d@example.test", i),
			To:      []string{"alice@example.test"},
			Subject: fmt.Sprintf("Mid-scroll arrival %d", i),
			Body:    fmt.Sprintf("New body %d", i),
			Date:    base.Add(time.Duration(i+10) * time.Minute),
		}); err != nil {
			t.Fatalf("DeliverMessage %d: %v", i, err)
		}
	}
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	// Continue scrolling from page1.NextCursor: must return the remaining 4 original messages with zero skips or duplicates.
	page2 := listMailMessagesHTTP(t, f, f.aliceCookie, "limit=3&cursor="+*page1.NextCursor)
	if len(page2.Items) != 3 || !page2.HasMore || page2.NextCursor == nil {
		t.Fatalf("page2 = %+v, want 3 items with next_cursor", page2)
	}
	page3 := listMailMessagesHTTP(t, f, f.aliceCookie, "limit=3&cursor="+*page2.NextCursor)
	if len(page3.Items) != 1 || page3.HasMore || page3.NextCursor != nil {
		t.Fatalf("page3 = %+v, want 1 item with has_more=false", page3)
	}

	seenIDs := make(map[string]bool)
	seenSubjects := make(map[string]bool)
	for _, item := range append(append(page1.Items, page2.Items...), page3.Items...) {
		if seenIDs[item.ID] {
			t.Fatalf("duplicate message %q across keyset pages", item.ID)
		}
		seenIDs[item.ID] = true
		seenSubjects[item.Subject] = true
	}
	if len(seenIDs) != 7 {
		t.Fatalf("collected %d unique messages across pages, want 7", len(seenIDs))
	}
	for i := 1; i <= 7; i++ {
		want := fmt.Sprintf("Initial message %d", i)
		if !seenSubjects[want] {
			t.Fatalf("keyset pagination skipped %q", want)
		}
	}
}

func TestMailInboxBatchedSyncDedupeAndAuthFailureHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	fakeAcct, err := fake.AddAccount("alice@example.test", "batch-pw")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	// Deliver 55 messages (more than one 50-message sync batch), including 2 byte-identical copies.
	base := time.Date(2026, 11, 29, 8, 0, 0, 0, time.UTC)
	identicalRaw := []byte("From: Same <same@example.test>\r\nTo: alice@example.test\r\nSubject: Duplicate raw payload\r\nDate: Sun, 29 Nov 2026 08:00:00 +0000\r\nMessage-ID: <dup@example.test>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nIdentical body stored once.\r\n")
	if _, err := fakeAcct.Deliver("INBOX", identicalRaw, fakemail.WithInternalDate(base)); err != nil {
		t.Fatal(err)
	}
	if _, err := fakeAcct.Deliver("INBOX", identicalRaw, fakemail.WithInternalDate(base.Add(time.Second))); err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 53; i++ {
		if _, err := fakeAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
			From:    "sender@example.test",
			To:      []string{"alice@example.test"},
			Subject: fmt.Sprintf("Batch message %02d", i),
			Body:    fmt.Sprintf("Payload %02d", i),
			Date:    base.Add(time.Duration(i+1) * time.Minute),
		}); err != nil {
			t.Fatalf("DeliverMessage %d: %v", i, err)
		}
	}

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Batch Account",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "batch-pw",
	})
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	page := listMailMessagesHTTP(t, f, f.aliceCookie, "limit=100")
	if len(page.Items) != 55 {
		t.Fatalf("batched sync returned %d messages, want 55", len(page.Items))
	}

	// Verify content-addressed deduplication: 55 messages with 2 identical payloads produce 54 mail_blobs rows.
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acct.ID)
	var blobCount int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT count(*) FROM mail_blobs WHERE workspace_id = ?`, wsID,
	).Scan(&blobCount); err != nil {
		t.Fatal(err)
	}
	if blobCount != 54 {
		t.Fatalf("mail_blobs count = %d, want 54 (identical raw message deduplicated)", blobCount)
	}

	// Permanent auth failure marks account reauthorization_required without leaking password.
	badPass := "wrong-sync-password-secret"
	badAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Wrong Password",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": badPass,
	})
	// The sign-in is refused for this sync or for the account's open
	// connection, whichever gets there first. Either one pauses the account
	// and says so, and a sync that starts after the pause does nothing and
	// succeeds. So the pause is what to wait on, not a failed job.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+badAcct.ID+"/sync", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	stream.waitSyncStatus(t, badAcct.ID, "auth_error")

	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+badAcct.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	gotBad := decodeIsolation[mail.MailAccountResource](t, body)
	if gotBad.State != "reauthorization_required" || gotBad.LastError == "" {
		t.Fatalf("expected reauthorization_required after bad password, got %+v", gotBad)
	}
	if bytes.Contains(body, []byte(badPass)) {
		t.Fatal("account error response leaked IMAP password")
	}
}

func TestMailInboxUIDValidityResetPreservesMessageIDHTTP(t *testing.T) {
	t.Parallel()

	// Disable IDLE so a background sync cannot fire mid-setup between bumping
	// stored uidvalidity and expunging/delivering on the fake server.
	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}, DisableIdle: true})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	fakeAcct, err := fake.AddAccount("alice@example.test", "uidval-pw")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	keptRaw := []byte("From: Samira <samira@example.test>\r\nTo: alice@example.test\r\nSubject: Kept across reset\r\nDate: Mon, 30 Nov 2026 10:00:00 +0000\r\nMessage-ID: <kept-reset@example.test>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSame body survives UIDVALIDITY reset.\r\n")
	if _, err := fakeAcct.Deliver("INBOX", keptRaw, fakemail.WithInternalDate(time.Date(2026, 11, 30, 10, 0, 0, 0, time.UTC))); err != nil {
		t.Fatal(err)
	}
	if _, err := fakeAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "gone@example.test",
		To:      []string{"alice@example.test"},
		Subject: "Gone after reset",
		Body:    "Should be purged on UIDVALIDITY change.",
		Date:    time.Date(2026, 11, 30, 10, 5, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Reset Account",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "uidval-pw",
	})
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	before := listMailMessagesHTTP(t, f, f.aliceCookie, "")
	if len(before.Items) != 2 {
		t.Fatalf("before reset len = %d, want 2", len(before.Items))
	}
	var keptOriginalID string
	for _, m := range before.Items {
		if m.Subject == "Kept across reset" {
			keptOriginalID = m.ID
		}
	}
	if keptOriginalID == "" {
		t.Fatal("missing kept message before reset")
	}

	// Simulate an IMAP UIDVALIDITY reset by recreating INBOX (imapmemserver assigns a new UIDVALIDITY)
	// or bumping the stored folder uidvalidity to simulate a server-side reset.
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `UPDATE mail_folders SET uidvalidity = uidvalidity + 999 WHERE mail_account_id = ?`, acct.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `UPDATE mail_messages SET uidvalidity = uidvalidity + 999 WHERE mail_account_id = ?`, acct.ID); err != nil {
		t.Fatal(err)
	}
	// Remove the second message on the server and deliver a fresh one.
	if err := fakeAcct.SetFlags("INBOX", []imap.UID{2}, imap.StoreFlagsAdd, imap.FlagDeleted); err != nil {
		t.Fatal(err)
	}
	if err := fakeAcct.Expunge("INBOX"); err != nil {
		t.Fatal(err)
	}
	if _, err := fakeAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "fresh@example.test",
		To:      []string{"alice@example.test"},
		Subject: "Fresh after reset",
		Body:    "New message after UIDVALIDITY reset.",
		Date:    time.Date(2026, 11, 30, 11, 0, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}

	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	after := listMailMessagesHTTP(t, f, f.aliceCookie, "")
	if len(after.Items) != 2 {
		t.Fatalf("after reset len = %d, want 2 (kept + fresh, old gone purged): %+v", len(after.Items), after.Items)
	}
	var foundKept, foundFresh bool
	for _, m := range after.Items {
		switch m.Subject {
		case "Kept across reset":
			if m.ID != keptOriginalID {
				t.Fatalf("kept message ID changed across UIDVALIDITY reset: %q -> %q", keptOriginalID, m.ID)
			}
			foundKept = true
		case "Fresh after reset":
			foundFresh = true
		default:
			t.Fatalf("unexpected message remaining after UIDVALIDITY reset: %+v", m)
		}
	}
	if !foundKept || !foundFresh {
		t.Fatalf("expected kept and fresh messages after reset: kept=%v fresh=%v", foundKept, foundFresh)
	}
}
