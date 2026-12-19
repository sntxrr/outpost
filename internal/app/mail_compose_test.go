package app_test

import (
	"bytes"
	"encoding/json"
	"maps"
	"net/http"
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

const (
	mailDraftsPath = "/api/v1/mail/drafts"
	mailOutboxPath = "/api/v1/mail/outbox"
)

// composeFixture is an Instance whose Alice has a Mail Account on the fake
// mail server, with IMAP and SMTP, and an open SSE stream.
type composeFixture struct {
	isolationFixture
	fake    *fakemail.Server
	box     *fakemail.Account
	stream  *mailSSEStream
	account mail.MailAccountResource
}

func newComposeFixture(t *testing.T, accountFields map[string]any, opts ...testutil.Option) composeFixture {
	t.Helper()
	return newComposeFixtureWith(t, fakemail.Options{}, accountFields, opts...)
}

func newComposeIsolationFixture(t *testing.T, accountFields map[string]any, opts ...testutil.Option) composeFixture {
	t.Helper()
	return newComposeFixtureInternal(t, true, fakemail.Options{}, accountFields, opts...)
}

func newComposeIsolationFixtureWith(t *testing.T, fakeOpts fakemail.Options, accountFields map[string]any, opts ...testutil.Option) composeFixture {
	t.Helper()
	return newComposeFixtureInternal(t, true, fakeOpts, accountFields, opts...)
}

// newComposeFixtureWith is newComposeFixture with fake mail server options.
func newComposeFixtureWith(t *testing.T, fakeOpts fakemail.Options, accountFields map[string]any, opts ...testutil.Option) composeFixture {
	t.Helper()
	return newComposeFixtureInternal(t, false, fakeOpts, accountFields, opts...)
}

func newComposeFixtureInternal(t *testing.T, multiUser bool, fakeOpts fakemail.Options, accountFields map[string]any, opts ...testutil.Option) composeFixture {
	t.Helper()
	fakeOpts.Hostnames = []string{"imap.example.test", "smtp.example.test"}
	fake, err := fakemail.Start(fakeOpts)
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	box, err := fake.AddAccount("alice@example.test", "compose-pw")
	if err != nil {
		t.Fatal(err)
	}
	if err := box.CreateMailbox("Sent", imap.MailboxAttrSent); err != nil {
		t.Fatal(err)
	}
	allOpts := append([]testutil.Option{testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test", "smtp.example.test"))}, opts...)
	var f isolationFixture
	if multiUser {
		f = newIsolationFixture(t, allOpts...)
	} else {
		f = newSingleUserFixture(t, allOpts...)
	}
	stream := openMailSSE(t, f, f.aliceCookie)
	payload := map[string]any{
		"name":          "Work",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "compose-pw",
		"smtp_host":     "smtp.example.test",
		"smtp_port":     587,
		"smtp_security": "starttls",
	}
	maps.Copy(payload, accountFields)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, payload)
	// The first sync finds the Sent folder.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	cf := composeFixture{isolationFixture: f, fake: fake, box: box, stream: stream, account: acct}
	// Sends leave at once unless a test sets an Undo delay.
	cf.setUndoDelay(t, 0)
	return cf
}

func (f composeFixture) headers(extra ...string) map[string]string {
	h := sameOriginHeaders(f.ti)
	for i := 0; i+1 < len(extra); i += 2 {
		h[extra[i]] = extra[i+1]
	}
	return h
}

func (f composeFixture) createDraft(t *testing.T, body map[string]any) mail.MailDraftResource {
	t.Helper()
	if _, ok := body["account_id"]; !ok {
		body["account_id"] = f.account.ID
	}
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, body, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	d := decodeIsolation[mail.MailDraftResource](t, raw)
	if !id.IsValid(id.PrefixMailDraft, d.ID) || resp.Header.Get("ETag") != d.ETag || resp.Header.Get("Location") != mailDraftsPath+"/"+d.ID {
		t.Fatalf("created draft %+v, ETag %q, Location %q", d, resp.Header.Get("ETag"), resp.Header.Get("Location"))
	}
	return d
}

func (f composeFixture) send(t *testing.T, draftID, key string, wantStatus int, wantCode string) mail.MailOutboxResource {
	t.Helper()
	var h map[string]string
	if key != "" {
		h = f.headers("Idempotency-Key", key)
	} else {
		h = f.headers()
	}
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath+"/"+draftID+"/send", nil, f.aliceCookie, h)
	assertAccountStatus(t, resp, raw, wantStatus, wantCode)
	if wantStatus != http.StatusAccepted {
		return mail.MailOutboxResource{}
	}
	o := decodeIsolation[mail.MailOutboxResource](t, raw)
	if !id.IsValid(id.PrefixMailOutbox, o.ID) || resp.Header.Get("Location") != mailOutboxPath+"/"+o.ID {
		t.Fatalf("send returned %+v, Location %q", o, resp.Header.Get("Location"))
	}
	return o
}

func (f composeFixture) outbox(t *testing.T, outboxID string) mail.MailOutboxResource {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailOutboxPath+"/"+outboxID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	return decodeIsolation[mail.MailOutboxResource](t, raw)
}

// waitSendRetry reads the stream until a send job is put back in the queue
// after a failed attempt.
func (s *mailSSEStream) waitSendRetry(t *testing.T) sse.JobUpdatedEvent {
	t.Helper()
	for {
		select {
		case <-t.Context().Done():
			t.Fatalf("test context ended waiting for a send retry: %v", t.Context().Err())
		case err := <-s.errCh:
			t.Fatalf("SSE stream error: %v", err)
		case frame, ok := <-s.events:
			if !ok {
				t.Fatal("SSE stream closed before a send retry")
			}
			var ev sse.JobUpdatedEvent
			if frame.Event != sse.EventJobUpdated || json.Unmarshal([]byte(frame.Data), &ev) != nil || ev.Kind != mail.KindSendMessage {
				continue
			}
			if ev.Status == "queued" && ev.LastError != nil {
				return ev
			}
			if ev.Status == "succeeded" || ev.Status == "failed" {
				t.Fatalf("send job finished %q before any retry", ev.Status)
			}
		}
	}
}

// TestMailComposeDraftsHTTP saves, overwrites and discards a draft, with
// If-Match guarding every overwrite.
func TestMailComposeDraftsHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)

	d := f.createDraft(t, map[string]any{
		"to":        []map[string]string{{"name": "Bob", "address": "bob@example.test"}},
		"subject":   "Plans",
		"body_html": "<p>Half writ",
	})
	if d.AccountID != f.account.ID || d.Subject != "Plans" || len(d.To) != 1 || d.To[0].Address != "bob@example.test" {
		t.Fatalf("draft = %+v", d)
	}

	// Half-typed addresses are kept while composing.
	update := map[string]any{"account_id": f.account.ID, "to": []map[string]string{{"address": "bob@"}}, "subject": "Plans v2", "body_html": "<p>Half written</p>"}
	path := mailDraftsPath + "/" + d.ID
	resp, raw := doJSONReq(t, f.ti, http.MethodPut, path, update, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusPreconditionRequired, "if_match_required")
	resp, raw = doJSONReq(t, f.ti, http.MethodPut, path, update, f.aliceCookie, f.headers("If-Match", `"`+d.ID+`-99"`))
	assertAccountStatus(t, resp, raw, http.StatusPreconditionFailed, "version_conflict")
	if problem := decodeIsolation[struct {
		CurrentETag string `json:"current_etag"`
	}](t, raw); problem.CurrentETag != d.ETag {
		t.Fatalf("412 body does not name the current ETag %s: %s", d.ETag, raw)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodPut, path, update, f.aliceCookie, f.headers("If-Match", d.ETag))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	saved := decodeIsolation[mail.MailDraftResource](t, raw)
	if saved.ETag == d.ETag || saved.Subject != "Plans v2" || saved.To[0].Address != "bob@" || resp.Header.Get("ETag") != saved.ETag {
		t.Fatalf("saved = %+v", saved)
	}
	// The old ETag is stale now: a second tab cannot overwrite the newer save.
	resp, raw = doJSONReq(t, f.ti, http.MethodPut, path, update, f.aliceCookie, f.headers("If-Match", d.ETag))
	assertAccountStatus(t, resp, raw, http.StatusPreconditionFailed, "version_conflict")

	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailDraftsPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	var list struct {
		Items []mail.MailDraftResource `json:"items"`
	}
	if err := json.Unmarshal(raw, &list); err != nil || len(list.Items) != 1 || list.Items[0].ID != d.ID {
		t.Fatalf("drafts = %s (%v)", raw, err)
	}

	// Sending refuses the half-typed address and keeps the draft.
	f.send(t, d.ID, "", http.StatusUnprocessableEntity, "validation_failed")
	if got := len(f.fake.SMTPMessages()); got != 0 {
		t.Fatalf("SMTP received %d messages for an invalid draft", got)
	}

	// A draft on another user's account, or with no account, is refused.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, map[string]any{"account_id": id.MustNew(id.PrefixMailAccount)}, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")

	resp, raw = doJSONReq(t, f.ti, http.MethodDelete, path, nil, f.aliceCookie, f.headers("If-Match", d.ETag))
	assertAccountStatus(t, resp, raw, http.StatusPreconditionFailed, "version_conflict")
	resp, raw = doJSONReq(t, f.ti, http.MethodDelete, path, nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, path, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
}

// TestMailComposeSendHTTP sends a draft once even when the request is
// retried, checks what the fake SMTP server received, and checks the copy
// appended to Sent and synced back without a duplicate.
func TestMailComposeSendHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)

	d := f.createDraft(t, map[string]any{
		"to":        []map[string]string{{"name": "Bob Example", "address": "bob@example.test"}},
		"cc":        []map[string]string{{"name": "Zoë Ünal", "address": "zoe@example.test"}},
		"bcc":       []map[string]string{{"address": "hidden@example.test"}},
		"subject":   "Grüße\r\nBcc: evil@example.test",
		"body_html": `<h1>Hello</h1><p>See <a href="https://example.test/doc" onclick="x()">the doc</a></p><script>alert(1)</script><p style="color:red">Bye</p>`,
	})
	other := f.createDraft(t, map[string]any{"to": []map[string]string{{"address": "bob@example.test"}}, "subject": "Other"})

	key := "6f1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
	first := f.send(t, d.ID, key, http.StatusAccepted, "")
	if first.DraftID != d.ID || first.Subject == "" || !slices.Contains(first.Recipients, "hidden@example.test") {
		t.Fatalf("outbox entry = %+v", first)
	}
	// A retried request with the same key, or with no key, gets the same entry.
	if again := f.send(t, d.ID, key, http.StatusAccepted, ""); again.ID != first.ID {
		t.Fatalf("retry with the same key made %s, want %s", again.ID, first.ID)
	}
	if again := f.send(t, d.ID, "", http.StatusAccepted, ""); again.ID != first.ID {
		t.Fatalf("retry without a key made %s, want %s", again.ID, first.ID)
	}
	// The key cannot be reused for another draft, and two keys are refused.
	f.send(t, other.ID, key, http.StatusUnprocessableEntity, "idempotency_key_reused")
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailDraftsPath+"/"+d.ID, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")

	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	got := f.fake.SMTPMessages()
	if len(got) != 1 {
		t.Fatalf("SMTP received %d messages, want exactly 1", len(got))
	}
	msg := got[0]
	slices.Sort(msg.To)
	if msg.From != "alice@example.test" || !slices.Equal(msg.To, []string{"bob@example.test", "hidden@example.test", "zoe@example.test"}) || !msg.TLS {
		t.Fatalf("SMTP envelope from %q to %q, TLS %v", msg.From, msg.To, msg.TLS)
	}
	for _, bad := range []string{"hidden@example.test", "<script", "onclick", "alert(1)", "\r\nBcc:", "color:red"} {
		if bytes.Contains(msg.Data, []byte(bad)) {
			t.Errorf("sent message contains %q", bad)
		}
	}
	parsed, err := mail.ParseMIME(msg.Data)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.Subject != "Grüße  Bcc: evil@example.test" || parsed.MessageID != first.MessageID || len(parsed.Cc) != 1 || parsed.Cc[0].Name != "Zoë Ünal" {
		t.Fatalf("parsed subject %q, Message-ID %q (want %q), Cc %+v", parsed.Subject, parsed.MessageID, first.MessageID, parsed.Cc)
	}
	if !strings.Contains(parsed.TextBody, "the doc <https://example.test/doc>") || !parsed.HasHTML {
		t.Fatalf("text body %q, has HTML %v", parsed.TextBody, parsed.HasHTML)
	}

	// The exact bytes are saved to Sent, marked read.
	sent, err := f.box.Messages("Sent")
	if err != nil {
		t.Fatal(err)
	}
	if len(sent) != 1 || !bytes.Equal(sent[0].Raw, msg.Data) || !slices.Contains(sent[0].Flags, imap.FlagSeen) {
		t.Fatalf("Sent holds %d messages (flags %v), want the sent bytes once with \\Seen", len(sent), sent)
	}
	done := f.outbox(t, first.ID)
	if done.Status != mail.OutboxSent || done.SentCopy != mail.SentCopyAppended || done.SMTPAcceptedAt == "" || done.Attempts != 1 {
		t.Fatalf("outbox after send = %+v", done)
	}

	// The send asks for a sync, which brings the Sent copy in. The provider
	// then files its own copy too: sync keeps one.
	f.stream.waitJob(t, "", mail.KindSyncAccount, "succeeded")
	if _, err := f.box.Deliver("Sent", msg.Data); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	sentFolder := listMailFoldersHTTP(t, f.isolationFixture, f.aliceCookie, f.account.ID)["Sent"]
	page := listMailMessagesHTTP(t, f.isolationFixture, f.aliceCookie, "folder_id="+sentFolder.ID)
	if len(page.Items) != 1 || !page.Items[0].IsRead || page.Items[0].Subject != parsed.Subject {
		t.Fatalf("Sent in Outpost = %+v, want the one sent message, read", page.Items)
	}

	// The job never resubmits: still one message at the SMTP server.
	if n := len(f.fake.SMTPMessages()); n != 1 {
		t.Fatalf("SMTP received %d messages, want 1", n)
	}
}

// TestMailComposeSendRetriesAndFailuresHTTP covers a temporary SMTP refusal
// (retried on the test clock), a permanent one (no retry), and a provider
// that saves sent mail itself (no append).
func TestMailComposeSendRetriesAndFailuresHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, map[string]any{"saves_sent_mail": true})

	f.fake.FailSMTP(fakemail.SMTPFailure{Stage: "rcpt", Code: 451, Message: "try again later"})
	d := f.createDraft(t, map[string]any{"to": []map[string]string{{"address": "bob@example.test"}}, "subject": "Retried"})
	o := f.send(t, d.ID, "", http.StatusAccepted, "")
	ev := f.stream.waitSendRetry(t)
	if !strings.Contains(*ev.LastError, "451") {
		t.Fatalf("retry error = %q", *ev.LastError)
	}
	if got := f.outbox(t, o.ID); got.Status != mail.OutboxQueued || got.Attempts != 1 || !strings.Contains(got.LastError, "451") {
		t.Fatalf("outbox after a 451 = %+v", got)
	}
	f.ti.Clock.Advance(time.Minute)
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	if got := f.outbox(t, o.ID); got.Status != mail.OutboxSent || got.Attempts != 2 || got.SentCopy != mail.SentCopySkipped {
		t.Fatalf("outbox after the retry = %+v", got)
	}
	if n := len(f.fake.SMTPMessages()); n != 1 {
		t.Fatalf("SMTP received %d messages, want 1", n)
	}
	if sent, err := f.box.Messages("Sent"); err != nil || len(sent) != 0 {
		t.Fatalf("Sent holds %d messages (%v); the provider saves sent mail itself", len(sent), err)
	}

	f.fake.FailSMTP(fakemail.SMTPFailure{Stage: "rcpt", Code: 550, Message: "no such user"})
	d = f.createDraft(t, map[string]any{"to": []map[string]string{{"address": "nobody@example.test"}}, "subject": "Bounced"})
	o = f.send(t, d.ID, "", http.StatusAccepted, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "failed")
	if got := f.outbox(t, o.ID); got.Status != mail.OutboxFailed || got.Attempts != 1 || !strings.Contains(got.LastError, "550") {
		t.Fatalf("outbox after a 550 = %+v", got)
	}
	if n := len(f.fake.SMTPMessages()); n != 1 {
		t.Fatalf("SMTP received %d messages, want still 1", n)
	}

	// The server takes the message but the link drops before it answers: it
	// may have gone out, so it is never handed over a second time.
	f.fake.FailSMTP(fakemail.SMTPFailure{Stage: "drop"})
	d = f.createDraft(t, map[string]any{"to": []map[string]string{{"address": "bob@example.test"}}, "subject": "Unanswered"})
	o = f.send(t, d.ID, "", http.StatusAccepted, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "failed")
	if got := f.outbox(t, o.ID); got.Status != mail.OutboxFailed || got.Attempts != 1 || !strings.Contains(got.LastError, "may have been sent") {
		t.Fatalf("outbox after a lost reply = %+v", got)
	}
	if n := len(f.fake.SMTPMessages()); n != 2 {
		t.Fatalf("SMTP received %d messages, want 2", n)
	}
}

// TestMailComposeConnectionTestChecksSMTPHTTP runs Settings -> Mail's
// connection test against both servers.
func TestMailComposeConnectionTestChecksSMTPHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+f.account.ID+"/test", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	res := decodeIsolation[mail.IMAPTestResult](t, raw)
	if !res.OK || res.SMTP == nil || !res.SMTP.OK {
		t.Fatalf("connection test = %s", raw)
	}

	wrong := createMailAccountHTTP(t, f.isolationFixture, f.aliceCookie, map[string]any{
		"name": "Wrong SMTP", "email": "alice@example.test",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "alice@example.test", "imap_password": "compose-pw",
		"smtp_host": "smtp.example.test", "smtp_port": 465, "smtp_security": "tls", "smtp_password": "not-it",
	})
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+wrong.ID+"/test", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "smtp_auth_failed")

	// Settings tests the form before it is saved: SMTP is checked when given.
	unsaved := map[string]any{
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "alice@example.test", "imap_password": "compose-pw",
		"smtp_host": "smtp.example.test", "smtp_port": 587, "smtp_security": "starttls",
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/test", unsaved, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if res := decodeIsolation[mail.IMAPTestResult](t, raw); !res.OK || res.SMTP == nil || !res.SMTP.OK {
		t.Fatalf("unsaved connection test = %s", raw)
	}
	unsaved["smtp_password"] = "not-it"
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/test", unsaved, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "smtp_auth_failed")
	delete(unsaved, "smtp_host")
	delete(unsaved, "smtp_password")
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/test", unsaved, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if res := decodeIsolation[mail.IMAPTestResult](t, raw); res.SMTP != nil {
		t.Fatalf("IMAP-only test reported SMTP: %s", raw)
	}
}

func TestMailDraftCreateIdempotencyHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeIsolationFixture(t, nil)

	if _, err := f.fake.AddAccount("bob@example.test", "bob-pw"); err != nil {
		t.Fatal(err)
	}
	bobAcct := createMailAccountHTTP(t, f.isolationFixture, f.bobCookie, map[string]any{
		"name":          "Bob Work",
		"email":         "bob@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "bob@example.test",
		"imap_password": "bob-pw",
		"smtp_host":     "smtp.example.test",
		"smtp_port":     587,
		"smtp_security": "starttls",
	})

	listDrafts := func(cookie *http.Cookie) []mail.MailDraftResource {
		t.Helper()
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailDraftsPath, nil, cookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		return decodeIsolation[struct {
			Items []mail.MailDraftResource `json:"items"`
		}](t, raw).Items
	}

	const key = "9b2a0f44-6e2b-4d4a-9c7c-7f0c7d3b2101"
	aliceBody := map[string]any{
		"account_id": f.account.ID,
		"to":         []map[string]string{{"address": "carol@example.test"}},
		"subject":    "Quarterly notes",
		"body_html":  "<p>Offline draft</p>",
	}

	// Malformed Idempotency-Key is rejected with 422 invalid_idempotency_key.
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, aliceBody, f.aliceCookie, f.headers("Idempotency-Key", "not-a-uuid"))
	assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "invalid_idempotency_key")

	// Duplicate Idempotency-Key headers are rejected with 422 invalid_idempotency_key.
	dupPayload, err := json.Marshal(aliceBody)
	if err != nil {
		t.Fatal(err)
	}
	dupReq, err := http.NewRequestWithContext(t.Context(), http.MethodPost, f.ti.URL+mailDraftsPath, bytes.NewReader(dupPayload))
	if err != nil {
		t.Fatal(err)
	}
	dupReq.AddCookie(f.aliceCookie)
	for k, v := range f.headers() {
		dupReq.Header.Set(k, v)
	}
	dupReq.Header.Set("Content-Type", "application/json")
	dupReq.Header.Add("Idempotency-Key", key)
	dupReq.Header.Add("Idempotency-Key", key)
	dupResp, err := f.ti.Client.Do(dupReq)
	if err != nil {
		t.Fatal(err)
	}
	var dupBuf bytes.Buffer
	_, _ = dupBuf.ReadFrom(dupResp.Body)
	_ = dupResp.Body.Close()
	assertAccountStatus(t, dupResp, dupBuf.Bytes(), http.StatusUnprocessableEntity, "invalid_idempotency_key")

	// First create succeeds with 201.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, aliceBody, f.aliceCookie, f.headers("Idempotency-Key", key))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	d1 := decodeIsolation[mail.MailDraftResource](t, raw)
	if resp.Header.Get("Location") != mailDraftsPath+"/"+d1.ID || resp.Header.Get("ETag") != d1.ETag {
		t.Fatalf("first create headers Location=%q ETag=%q, want %q %q", resp.Header.Get("Location"), resp.Header.Get("ETag"), mailDraftsPath+"/"+d1.ID, d1.ETag)
	}

	// Cross-Workspace isolation: Bob reuses the exact same Idempotency-Key UUID
	// and gets his own draft without leaking Alice's draft or hitting 422.
	bobBody := map[string]any{
		"account_id": bobAcct.ID,
		"to":         []map[string]string{{"address": "dave@example.test"}},
		"subject":    "Bob's draft with same key",
		"body_html":  "<p>Bob content</p>",
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, bobBody, f.bobCookie, f.headers("Idempotency-Key", key))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	bobDraft := decodeIsolation[mail.MailDraftResource](t, raw)
	if bobDraft.ID == d1.ID || bobDraft.AccountID != bobAcct.ID || bobDraft.Subject != "Bob's draft with same key" {
		t.Fatalf("bob draft = %+v, leaked or mismatched Alice's %+v", bobDraft, d1)
	}
	if len(listDrafts(f.bobCookie)) != 1 {
		t.Fatalf("Bob draft count = %d, want 1", len(listDrafts(f.bobCookie)))
	}

	// Replaying within 24h returns the identical draft and creates no duplicates.
	f.ti.Clock.Advance(23*time.Hour + 59*time.Minute)
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, aliceBody, f.aliceCookie, f.headers("Idempotency-Key", key))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	d1Replay := decodeIsolation[mail.MailDraftResource](t, raw)
	if d1Replay.ID != d1.ID || d1Replay.ETag != d1.ETag || resp.Header.Get("Location") != mailDraftsPath+"/"+d1.ID {
		t.Fatalf("replay draft = %+v (Location=%q), want %+v", d1Replay, resp.Header.Get("Location"), d1)
	}
	if got := listDrafts(f.aliceCookie); len(got) != 1 {
		t.Fatalf("Alice draft count after replay = %d, want 1", len(got))
	}

	// Reusing the same Idempotency-Key with a different payload returns 422 idempotency_key_reused.
	modifiedBody := map[string]any{
		"account_id": f.account.ID,
		"to":         []map[string]string{{"address": "carol@example.test"}},
		"subject":    "Quarterly notes (changed)",
		"body_html":  "<p>Offline draft</p>",
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, modifiedBody, f.aliceCookie, f.headers("Idempotency-Key", key))
	assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "idempotency_key_reused")
	if got := listDrafts(f.aliceCookie); len(got) != 1 {
		t.Fatalf("Alice draft count after conflict = %d, want 1", len(got))
	}

	// Past 24h TTL, the key expires cleanly and creates a fresh draft.
	f.ti.Clock.Advance(2 * time.Minute)
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, modifiedBody, f.aliceCookie, f.headers("Idempotency-Key", key))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	d2 := decodeIsolation[mail.MailDraftResource](t, raw)
	if d2.ID == d1.ID || d2.Subject != "Quarterly notes (changed)" {
		t.Fatalf("post-expiry draft = %+v, want new draft distinct from %s", d2, d1.ID)
	}
	if got := listDrafts(f.aliceCookie); len(got) != 2 {
		t.Fatalf("Alice draft count after expiry = %d, want 2", len(got))
	}
}
