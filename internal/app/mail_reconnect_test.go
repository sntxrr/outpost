package app_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func getMailAccountHTTP(t *testing.T, f isolationFixture, accountID string) (mail.MailAccountResource, []byte) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailAccountsPath+"/"+accountID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	return decodeIsolation[mail.MailAccountResource](t, body), body
}

// postSyncNow asks for an immediate sync and returns the accepted job ID when
// wantStatus is 202 Accepted.
func postSyncNow(t *testing.T, f isolationFixture, accountID string, wantStatus int, wantCode string) string {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+accountID+"/sync", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, wantStatus, wantCode)
	if wantStatus != http.StatusAccepted {
		return ""
	}
	var accepted struct {
		JobID string `json:"job_id"`
	}
	if err := json.Unmarshal(body, &accepted); err != nil {
		t.Fatalf("decode sync accepted: %v", err)
	}
	return accepted.JobID
}

func reconnectHTTP(t *testing.T, f isolationFixture, accountID string, payload map[string]any, wantStatus int, wantCode string) ([]byte, *http.Response) {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+accountID+"/reconnect", payload, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, wantStatus, wantCode)
	return body, resp
}

// waitForNoPendingJobs waits until no job of the given kinds is queued or
// running, so a test can then check what those jobs did.
func waitForNoPendingJobs(t *testing.T, f isolationFixture, kinds ...string) {
	t.Helper()
	query := `SELECT count(*) FROM jobs WHERE kind IN (?` + strings.Repeat(", ?", len(kinds)-1) + `) AND status IN ('queued', 'running')`
	args := make([]any, len(kinds))
	for i, k := range kinds {
		args[i] = k
	}
	for {
		var n int
		if err := f.ti.DB.Reader().QueryRowContext(t.Context(), query, args...).Scan(&n); err != nil {
			t.Fatalf("count pending jobs: %v", err)
		}
		if n == 0 {
			return
		}
		if err := t.Context().Err(); err != nil {
			t.Fatalf("timed out waiting for %v jobs to settle (remaining=%d): %v", kinds, n, err)
		}
		runtime.Gosched()
	}
}

// TestMailReconnectPauseAndResumeHTTP changes the password at the provider
// under a synced, idling account. The next sign-in pauses the account: the
// state reaches REST and the event stream, IDLE closes, and nothing dials the
// server again (sync, drafts, Outbox) until Reconnect checks a new password
// against the server, saves it and resumes sync and IDLE.
func TestMailReconnectPauseAndResumeHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	if _, err := f.box.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Idling == 1 }); err != nil {
		t.Fatalf("wait for IDLE: %v", err)
	}
	before, _ := getMailAccountHTTP(t, f.isolationFixture, f.account.ID)

	const rotated = "rotated-app-password"
	waitForNoPendingJobs(t, f.isolationFixture, mail.KindSyncAccount)
	f.box.SetPassword(rotated)
	jobID := postSyncNow(t, f.isolationFixture, f.account.ID, http.StatusAccepted, "")
	frames := f.stream.collectUntilJobID(t, jobID, mail.KindSyncAccount, "failed")
	findFrame(t, frames, sse.EventSyncStatus, syncStatus(f.account.ID, "auth_error"))

	paused, raw := getMailAccountHTTP(t, f.isolationFixture, f.account.ID)
	if paused.State != "reauthorization_required" || paused.LastError != mail.ErrMailAuthFailed.Error() {
		t.Fatalf("account after a refused sign-in = %+v", paused)
	}
	if paused.ETag == before.ETag {
		t.Fatal("pausing the account kept its ETag, so other tabs would not refetch it")
	}
	if bytes.Contains(raw, []byte("compose-pw")) || bytes.Contains(raw, []byte(rotated)) {
		t.Fatal("account response leaked a password")
	}
	for _, fr := range frames {
		if strings.Contains(fr.Data, "compose-pw") {
			t.Fatalf("event %s leaked the password: %s", fr.Event, fr.Data)
		}
	}

	// The IDLE connection closes and stays closed.
	if _, err := f.box.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Idling == 0 && s.Open == 0 }); err != nil {
		t.Fatalf("wait for IDLE to close: %v (stats=%+v)", err, f.box.Connections())
	}
	attempts := f.box.LoginAttempts()
	smtpAttempts := f.box.SMTPAuthAttempts()

	// Sync now is refused without dialing.
	postSyncNow(t, f.isolationFixture, f.account.ID, http.StatusUnprocessableEntity, "mail_auth_failed")

	// A draft saves locally but is not uploaded, and a send fails without
	// signing in to SMTP.
	d := f.createDraft(t, map[string]any{"to": []map[string]string{{"address": "bob@example.test"}}, "subject": "While paused"})
	o := f.send(t, d.ID, "", http.StatusAccepted, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "failed")
	if got := f.outbox(t, o.ID); got.Status != mail.OutboxFailed || got.LastError != mail.ErrMailAuthFailed.Error() {
		t.Fatalf("outbox on a paused account = %+v", got)
	}

	// A poll hours later still dials nothing.
	polls := countSucceededPollJobs(t, f.isolationFixture)
	advanceAfterPollQueued(t, f.isolationFixture, 3*time.Hour)
	waitForPollJobCount(t, f.isolationFixture, polls+1)
	waitForNoPendingJobs(t, f.isolationFixture, mail.KindSyncAccount, mail.KindSyncDraft, mail.KindSendMessage)
	if got := f.box.LoginAttempts(); got != attempts {
		t.Fatalf("paused account signed in %d more times", got-attempts)
	}
	if got := f.box.SMTPAuthAttempts(); got != smtpAttempts {
		t.Fatalf("paused account signed in to SMTP %d more times", got-smtpAttempts)
	}
	if n := len(f.fake.SMTPMessages()); n != 0 {
		t.Fatalf("SMTP received %d messages from a paused account", n)
	}

	// A wrong password is checked against the server and not saved.
	reconnectHTTP(t, f.isolationFixture, f.account.ID, map[string]any{"imap_password": "still-wrong"}, http.StatusUnprocessableEntity, "mail_auth_failed")
	if got, _ := getMailAccountHTTP(t, f.isolationFixture, f.account.ID); got.State != "reauthorization_required" || got.ETag != paused.ETag {
		t.Fatalf("a refused Reconnect changed the account: %+v", got)
	}
	if got := f.box.LoginAttempts(); got != attempts+1 {
		t.Fatalf("a refused Reconnect signed in %d times, want 1", got-attempts)
	}

	// A stale If-Match is refused before any sign-in.
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+f.account.ID+"/reconnect",
		map[string]any{"imap_password": rotated}, f.aliceCookie, f.headers("If-Match", before.ETag))
	assertAccountStatus(t, resp, body, http.StatusPreconditionFailed, "version_conflict")

	// The right password is saved and sync and IDLE resume.
	body, resp = reconnectHTTP(t, f.isolationFixture, f.account.ID, map[string]any{"imap_password": rotated}, http.StatusOK, "")
	resumed := decodeIsolation[mail.MailAccountResource](t, body)
	if resumed.State == "reauthorization_required" || resumed.LastError != "" || resp.Header.Get("ETag") != resumed.ETag {
		t.Fatalf("account after Reconnect = %+v (ETag %q)", resumed, resp.Header.Get("ETag"))
	}
	if bytes.Contains(body, []byte(rotated)) {
		t.Fatal("Reconnect response leaked the password")
	}
	frames = f.stream.collectUntilSyncReady(t, f.account.ID)
	if _, err := f.box.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Idling == 1 }); err != nil {
		t.Fatalf("wait for IDLE after Reconnect: %v", err)
	}
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From: "bob@example.test", Subject: "After reconnect", Body: "Arrives over IDLE.",
		Date: time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC),
	}); err != nil {
		t.Fatal(err)
	}
	waitForMailSubject(t, f.isolationFixture, f.aliceCookie, "After reconnect")

	// The failed send goes out once asked again.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailOutboxPath+"/"+o.ID+"/send-now", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	if n := len(f.fake.SMTPMessages()); n != 1 {
		t.Fatalf("SMTP received %d messages after Reconnect, want 1", n)
	}
}

// TestMailReconnectTemporaryRefusalKeepsRetryingHTTP shows a provider that is
// down or busy (NO [UNAVAILABLE]) does not pause the account: the sync is
// left in the error state, and the next poll signs in again by itself.
func TestMailReconnectTemporaryRefusalKeepsRetryingHTTP(t *testing.T) {
	t.Parallel()
	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	box, err := fake.AddAccount("alice@example.test", "busy-pw")
	if err != nil {
		t.Fatal(err)
	}
	f := newSingleUserFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name": "Busy", "email": "alice@example.test",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "alice@example.test", "imap_password": "busy-pw",
	})
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	box.FailLogins(&imap.Error{Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeUnavailable, Text: "Service temporarily unavailable"})
	postSyncNow(t, f, acct.ID, http.StatusAccepted, "")
	stream.waitJob(t, "", mail.KindSyncAccount, "failed")
	got, _ := getMailAccountHTTP(t, f, acct.ID)
	if got.State != "error" || !strings.Contains(got.LastError, "not accepting sign-ins") {
		t.Fatalf("account after a temporary refusal = %+v, want state error", got)
	}

	// The next poll tries again by itself.
	box.FailLogins(nil)
	advanceAfterPollQueued(t, f, time.Hour)
	stream.waitJob(t, "", mail.KindSyncAccount, "succeeded")
	if got, _ := getMailAccountHTTP(t, f, acct.ID); got.State != "ready" {
		t.Fatalf("account after the provider recovered = %+v", got)
	}
}

// TestMailReconnectSMTPRefusalPausesAccountHTTP shows a permanent SMTP
// sign-in refusal (535) fails the send, pauses the whole account, and that
// Reconnect checks the outgoing password too before it saves.
func TestMailReconnectSMTPRefusalPausesAccountHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, map[string]any{"smtp_password": "stale-smtp-pw"})

	d := f.createDraft(t, map[string]any{"to": []map[string]string{{"address": "bob@example.test"}}, "subject": "Refused"})
	o := f.send(t, d.ID, "", http.StatusAccepted, "")
	frames := f.stream.collectUntilJob(t, mail.KindSendMessage, "failed")
	findFrame(t, frames, sse.EventSyncStatus, syncStatus(f.account.ID, "auth_error"))
	if got := f.outbox(t, o.ID); got.Status != mail.OutboxFailed || got.Attempts != 1 || got.LastError != mail.ErrSMTPAuthFailed.Error() {
		t.Fatalf("outbox after SMTP 535 = %+v", got)
	}
	if got, _ := getMailAccountHTTP(t, f.isolationFixture, f.account.ID); got.State != "reauthorization_required" {
		t.Fatalf("account after SMTP 535 = %+v, want paused", got)
	}

	// The saved SMTP password is kept when none is given, and it is still
	// wrong, so nothing is saved.
	smtpAttempts := f.box.SMTPAuthAttempts()
	reconnectHTTP(t, f.isolationFixture, f.account.ID, map[string]any{"imap_password": "compose-pw"}, http.StatusUnprocessableEntity, "smtp_auth_failed")
	if got := f.box.SMTPAuthAttempts(); got != smtpAttempts+1 {
		t.Fatalf("Reconnect tried SMTP %d times, want 1", got-smtpAttempts)
	}
	if got, _ := getMailAccountHTTP(t, f.isolationFixture, f.account.ID); got.State != "reauthorization_required" {
		t.Fatalf("a refused Reconnect resumed the account: %+v", got)
	}

	reconnectHTTP(t, f.isolationFixture, f.account.ID, map[string]any{"imap_password": "compose-pw", "smtp_password": "compose-pw"}, http.StatusOK, "")
	f.stream.waitJob(t, "", mail.KindSyncAccount, "succeeded")
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailOutboxPath+"/"+o.ID+"/send-now", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	if n := len(f.fake.SMTPMessages()); n != 1 {
		t.Fatalf("SMTP received %d messages after Reconnect, want 1", n)
	}
}

// TestMailReconnectUploadsDraftsSavedWhilePausedHTTP pauses an account from
// Test connection, saves a draft that cannot reach the provider, and checks
// Reconnect uploads it.
func TestMailReconnectUploadsDraftsSavedWhilePausedHTTP(t *testing.T) {
	t.Parallel()
	f := newDraftsSyncFixture(t, fakemail.Options{})

	// Test connection on the saved account sees the refusal and pauses it,
	// as a sync would.
	const rotated = "rotated-drafts-pw"
	f.box.SetPassword(rotated)
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+f.account.ID+"/test", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "mail_auth_failed")
	if got, _ := getMailAccountHTTP(t, f.isolationFixture, f.account.ID); got.State != "reauthorization_required" {
		t.Fatalf("account after a refused connection test = %+v", got)
	}

	// A draft saved while paused stays local: its upload ends without
	// signing in. A sync that began before the pause may still sign in, so
	// the count starts once none is going.
	f.waitSyncsSettled(t)
	attempts := f.box.LoginAttempts()
	f.createDraft(t, map[string]any{"subject": "Written while paused", "body_html": "<p>Keep me</p>"})
	f.ti.Clock.Advance(mail.DraftSyncDebounce)
	f.stream.waitJob(t, "", mail.KindSyncDraft, "failed")
	if got := f.box.LoginAttempts(); got != attempts {
		t.Fatalf("draft upload on a paused account signed in %d times", got-attempts)
	}
	if n := len(f.remoteDrafts(t)); n != 0 {
		t.Fatalf("provider Drafts holds %d messages while paused", n)
	}

	// Reconnect queues the upload again.
	reconnectHTTP(t, f.isolationFixture, f.account.ID, map[string]any{"imap_password": rotated}, http.StatusOK, "")
	f.syncDrafts(t)
	f.assertOneRemoteDraft(t, "Subject: Written while paused", "Keep me")
}
