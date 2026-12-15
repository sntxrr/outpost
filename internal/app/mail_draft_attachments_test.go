package app_test

import (
	"bytes"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/emersion/go-message"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// uploadAttachment stores a file on a draft the way the composer's paperclip
// and paste do: the raw bytes, with the name and kind in the query.
func (f composeFixture) uploadAttachment(t *testing.T, draftID, name, contentType string, data []byte, inline bool, wantStatus int, wantCode string) mail.MailDraftAttachment {
	t.Helper()
	q := url.Values{"name": {name}}
	if inline {
		q.Set("inline", "true")
	}
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath+"/"+draftID+"/attachments?"+q.Encode(),
		rawRequestBody{contentType: contentType, bytes: data}, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, wantStatus, wantCode)
	if wantStatus != http.StatusCreated {
		return mail.MailDraftAttachment{}
	}
	return decodeIsolation[mail.MailDraftAttachment](t, raw)
}

func attachmentRefs(ids ...string) []map[string]string {
	refs := make([]map[string]string, len(ids))
	for i, id := range ids {
		refs[i] = map[string]string{"id": id}
	}
	return refs
}

// sentPart is one leaf of a sent message.
type sentPart struct {
	path        string // the multipart types above it, e.g. "mixed/alternative"
	contentType string
	disposition string
	filename    string
	contentID   string
	body        []byte
}

// sentMessage reads the exact bytes the SMTP server received into its top
// content type and its leaves.
func sentMessage(t *testing.T, raw []byte) (string, []sentPart) {
	t.Helper()
	e, err := message.Read(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("read sent message: %v", err)
	}
	top, _, _ := e.Header.ContentType()
	var parts []sentPart
	var walk func(e *message.Entity, path string)
	walk = func(e *message.Entity, path string) {
		if mr := e.MultipartReader(); mr != nil {
			mediaType, _, _ := e.Header.ContentType()
			sub := strings.TrimPrefix(mediaType, "multipart/")
			if path != "" {
				sub = path + "/" + sub
			}
			for {
				p, err := mr.NextPart()
				if err == io.EOF {
					return
				}
				if err != nil {
					t.Fatalf("read sent part: %v", err)
				}
				walk(p, sub)
			}
		}
		mediaType, _, _ := e.Header.ContentType()
		disposition, params, _ := mime.ParseMediaType(e.Header.Get("Content-Disposition"))
		body, err := io.ReadAll(e.Body)
		if err != nil {
			t.Fatalf("read sent part body: %v", err)
		}
		parts = append(parts, sentPart{
			path: path, contentType: mediaType, disposition: disposition, filename: params["filename"],
			contentID: strings.Trim(e.Header.Get("Content-Id"), "<>"), body: body,
		})
	}
	walk(e, "")
	return top, parts
}

func (f composeFixture) sendAndWait(t *testing.T, draftID string) []byte {
	t.Helper()
	before := len(f.fake.SMTPMessages())
	f.send(t, draftID, "", http.StatusAccepted, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	msgs := f.fake.SMTPMessages()
	if len(msgs) != before+1 {
		t.Fatalf("SMTP received %d messages, want %d", len(msgs), before+1)
	}
	return msgs[len(msgs)-1].Data
}

func TestMailDraftAttachmentIsSentAsAFile(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	fields := map[string]any{
		"to":        []map[string]string{{"address": "bob@example.test"}},
		"subject":   "Quarterly report",
		"body_html": "<p>Here it is.</p>",
	}
	d := f.createDraft(t, fields)
	pdf := []byte("%PDF-1.4\nnot really a report\n")
	att := f.uploadAttachment(t, d.ID, "report.pdf", "application/pdf", pdf, false, http.StatusCreated, "")
	staged := f.uploadAttachment(t, d.ID, "unused.txt", "text/plain", []byte("staged"), false, http.StatusCreated, "")
	if att.Filename != "report.pdf" || att.ContentType != "application/pdf" || att.SizeBytes != int64(len(pdf)) || att.Inline {
		t.Fatalf("uploaded attachment = %+v", att)
	}

	fields["attachments"] = attachmentRefs(att.ID)
	d = f.saveDraft(t, d, fields)
	if len(d.Attachments) != 1 || d.Attachments[0].ID != att.ID || d.Attachments[0].Filename != "report.pdf" {
		t.Fatalf("saved draft attachments = %+v", d.Attachments)
	}

	top, parts := sentMessage(t, f.sendAndWait(t, d.ID))
	if top != "multipart/mixed" || len(parts) != 3 {
		t.Fatalf("sent %s with %d parts, want multipart/mixed with text, html and the file", top, len(parts))
	}
	file := parts[2]
	if file.path != "mixed" || file.contentType != "application/pdf" || file.disposition != "attachment" ||
		file.filename != "report.pdf" || !bytes.Equal(file.body, pdf) {
		t.Fatalf("sent file part = %+v", file)
	}
	// Once the mail server accepts the message, both attached and staged files are gone.
	for _, a := range []mail.MailDraftAttachment{att, staged} {
		if got := f.attachmentStatus(t, a); got != http.StatusNotFound {
			t.Fatalf("%s after the send: status %d, want 404", a.Filename, got)
		}
	}
}

// TestMailFirstSendLearnsTheServerLimit covers an account whose SMTP server
// has not said how large a message it takes yet: a file as large as the
// upload limit still fits, and a send the server is too small for fails
// with a plain reason, before the message is handed over.
func TestMailFirstSendLearnsTheServerLimit(t *testing.T) {
	t.Parallel()
	f := newComposeFixtureWith(t, fakemail.Options{SMTPMaxMessageBytes: 8000}, nil,
		testutil.WithEnv(map[string]string{"OUTPOST_DRIVE_MAX_SIMPLE_UPLOAD_BYTES": "7000"}))
	d := f.createDraft(t, map[string]any{
		"to":        []map[string]string{{"address": "bob@example.test"}},
		"subject":   "One big file",
		"body_html": "<p>One file.</p>",
	})
	file := f.uploadAttachment(t, d.ID, "big.bin", "application/octet-stream", bytes.Repeat([]byte{'a'}, 7000), false, http.StatusCreated, "")
	d = f.saveDraft(t, d, map[string]any{
		"account_id": f.account.ID, "to": []map[string]string{{"address": "bob@example.test"}},
		"subject": "One big file", "body_html": "<p>One file.</p>", "attachments": attachmentRefs(file.ID),
	})

	o := f.send(t, d.ID, "", http.StatusAccepted, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "failed")
	if got := f.outbox(t, o.ID); got.Status != mail.OutboxFailed || !strings.Contains(got.LastError, "larger than this account's mail server accepts") {
		t.Fatalf("outbox = %+v, want failed as too large", got)
	}
	if n := len(f.fake.SMTPMessages()); n != 0 {
		t.Fatalf("SMTP received %d messages, want none", n)
	}
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/accounts/"+f.account.ID, nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if acct := decodeIsolation[mail.MailAccountResource](t, raw); acct.SMTPMaxMessageBytes != 8000 {
		t.Fatalf("smtp_max_message_bytes = %d, want 8000", acct.SMTPMaxMessageBytes)
	}
}

func TestMailDraftAttachmentLimits(t *testing.T) {
	t.Parallel()
	f := newComposeFixtureWith(t, fakemail.Options{SMTPMaxMessageBytes: 8000}, nil,
		testutil.WithEnv(map[string]string{"OUTPOST_DRIVE_MAX_SIMPLE_UPLOAD_BYTES": "4096"}))
	d := f.createDraft(t, map[string]any{
		"to":        []map[string]string{{"address": "bob@example.test"}},
		"subject":   "Big files",
		"body_html": "<p>Two files.</p>",
	})

	// One file may be as large as the upload limit /me/capabilities reports.
	f.uploadAttachment(t, d.ID, "too-big.bin", "application/octet-stream", bytes.Repeat([]byte{'a'}, 4097), false,
		http.StatusRequestEntityTooLarge, "payload_too_large")

	// Testing the account records what its SMTP server accepts.
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/mail/accounts/"+f.account.ID+"/test", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/accounts/"+f.account.ID, nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if acct := decodeIsolation[mail.MailAccountResource](t, raw); acct.SMTPMaxMessageBytes != 8000 {
		t.Fatalf("smtp_max_message_bytes = %d, want 8000", acct.SMTPMaxMessageBytes)
	}

	// 3,000 bytes take 4,134 in base64, so a second such file is over 8,000.
	first := f.uploadAttachment(t, d.ID, "one.bin", "application/octet-stream", bytes.Repeat([]byte{'b'}, 3000), false, http.StatusCreated, "")
	f.uploadAttachment(t, d.ID, "two.bin", "application/octet-stream", bytes.Repeat([]byte{'c'}, 3000), false,
		http.StatusUnprocessableEntity, "message_too_large")
	second := f.uploadAttachment(t, d.ID, "two.bin", "application/octet-stream", bytes.Repeat([]byte{'c'}, 2000), false, http.StatusCreated, "")

	// The files fit, but not with the rest of the message: the send is refused
	// before it reaches the Outbox.
	d = f.saveDraft(t, d, map[string]any{
		"account_id": f.account.ID, "to": []map[string]string{{"address": "bob@example.test"}},
		"subject": "Big files", "body_html": "<p>Two files.</p>", "attachments": attachmentRefs(first.ID, second.ID),
	})
	f.send(t, d.ID, "", http.StatusUnprocessableEntity, "message_too_large")
	if got := f.outboxList(t); len(got) != 0 {
		t.Fatalf("outbox = %+v, want empty", got)
	}
}

// A tiny PNG: the signature and an IHDR chunk are what browsers and
// http.DetectContentType go by.
var pngBytes = append([]byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89"),
	[]byte("\x00\x00\x00\x00IEND\xaeB`\x82")...)

func TestMailDraftInlineImageIsSentAsRelated(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	fields := map[string]any{
		"to":        []map[string]string{{"address": "bob@example.test"}},
		"subject":   "Look at this",
		"body_html": "<p>Look:</p>",
	}
	d := f.createDraft(t, fields)

	// Only a real image goes in the body, whatever the upload claims.
	f.uploadAttachment(t, d.ID, "fake.png", "image/png", []byte("<svg onload=alert(1)>"), true, http.StatusUnprocessableEntity, "validation_failed")
	img := f.uploadAttachment(t, d.ID, "pasted.png", "image/png", pngBytes, true, http.StatusCreated, "")
	if !img.Inline || img.ContentType != "image/png" || img.ContentURL != mailDraftsPath+"/"+d.ID+"/attachments/"+img.ID {
		t.Fatalf("uploaded image = %+v", img)
	}

	// The composer shows it from the Instance, private to the Workspace.
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, img.ContentURL, nil, f.aliceCookie, f.headers())
	if resp.StatusCode != http.StatusOK || !bytes.Equal(raw, pngBytes) {
		t.Fatalf("GET image: %d, %d bytes", resp.StatusCode, len(raw))
	}
	for header, want := range map[string]string{
		"Content-Type": "image/png", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin",
		"Content-Security-Policy": "default-src 'none'; sandbox", "Cache-Control": "private, no-store",
	} {
		if got := resp.Header.Get(header); got != want {
			t.Errorf("GET image %s = %q, want %q", header, got, want)
		}
	}

	fields["body_html"] = `<p>Look:</p><img src="` + img.ContentURL + `">`
	d = f.saveDraft(t, d, fields)
	if len(d.Attachments) != 1 || d.Attachments[0].ID != img.ID || !d.Attachments[0].Inline {
		t.Fatalf("saved draft attachments = %+v", d.Attachments)
	}

	top, parts := sentMessage(t, f.sendAndWait(t, d.ID))
	if top != "multipart/alternative" || len(parts) != 3 {
		t.Fatalf("sent %s with %d parts, want multipart/alternative with text, and html related to the image", top, len(parts))
	}
	html, image := parts[1], parts[2]
	if html.path != "alternative/related" || html.contentType != "text/html" ||
		image.path != "alternative/related" || image.contentType != "image/png" || image.disposition != "inline" ||
		image.contentID == "" || !bytes.Equal(image.body, pngBytes) {
		t.Fatalf("sent html %+v and image %+v", html, image)
	}
	if !strings.Contains(string(html.body), `src="cid:`+image.contentID+`"`) || strings.Contains(string(html.body), "/api/v1/") {
		t.Fatalf("sent html does not show the image by cid alone: %s", html.body)
	}
}

func TestMailDraftPlainTextSendsTextOnly(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	// The account's default starts new messages in plain text.
	resp, raw := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+f.account.ID,
		map[string]any{"plain_text_default": true}, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if acct := decodeIsolation[mail.MailAccountResource](t, raw); !acct.PlainTextDefault {
		t.Fatalf("plain_text_default not saved: %+v", acct)
	}
	fields := map[string]any{
		"to":      []map[string]string{{"address": "bob@example.test"}},
		"subject": "Plain",
	}
	d := f.createDraft(t, fields)
	if !d.PlainText {
		t.Fatalf("new draft plain_text = false, want the account's default")
	}
	img := f.uploadAttachment(t, d.ID, "pasted.png", "image/png", pngBytes, true, http.StatusCreated, "")
	file := f.uploadAttachment(t, d.ID, "notes.txt", "text/plain", []byte("notes"), false, http.StatusCreated, "")

	// Even with HTML and an image in the save, only the text and the file go.
	fields["body_text"] = "Hello Bob,\nsee the notes."
	fields["body_html"] = `<p><b>Hello</b></p><img src="` + img.ContentURL + `">`
	fields["attachments"] = attachmentRefs(file.ID)
	d = f.saveDraft(t, d, fields)
	if !d.PlainText || d.BodyText != "Hello Bob,\nsee the notes." || len(d.Attachments) != 1 || d.Attachments[0].ID != file.ID {
		t.Fatalf("saved plain draft = %+v", d)
	}

	top, parts := sentMessage(t, f.sendAndWait(t, d.ID))
	if top != "multipart/mixed" || len(parts) != 2 {
		t.Fatalf("sent %s with %d parts, want multipart/mixed with the text and the file", top, len(parts))
	}
	if parts[0].contentType != "text/plain" || string(parts[0].body) != "Hello Bob,\r\nsee the notes.\r\n" {
		t.Fatalf("sent text part = %+v (%q)", parts[0], parts[0].body)
	}
	if parts[1].filename != "notes.txt" || parts[1].disposition != "attachment" {
		t.Fatalf("sent file part = %+v", parts[1])
	}
}

const forwardOriginalRaw = "From: Bob <bob@example.test>\r\n" +
	"To: alice@example.test\r\n" +
	"Subject: Figures\r\n" +
	"Date: Mon, 30 Nov 2026 09:00:00 +0000\r\n" +
	"Message-ID: <figures@example.test>\r\n" +
	"MIME-Version: 1.0\r\n" +
	"Content-Type: multipart/mixed; boundary=\"b1\"\r\n" +
	"\r\n" +
	"--b1\r\n" +
	"Content-Type: text/plain; charset=utf-8\r\n" +
	"\r\n" +
	"The figures are attached.\r\n" +
	"--b1\r\n" +
	"Content-Type: application/pdf; name=\"figures.pdf\"\r\n" +
	"Content-Disposition: attachment; filename=\"figures.pdf\"\r\n" +
	"Content-Transfer-Encoding: base64\r\n" +
	"\r\n" +
	"JVBERi0xLjQKZmlndXJlcwo=\r\n" +
	"--b1\r\n" +
	"Content-Type: text/csv; name=\"raw.csv\"\r\n" +
	"Content-Disposition: attachment; filename=\"raw.csv\"\r\n" +
	"\r\n" +
	"a,b\r\n1,2\r\n" +
	"--b1--\r\n"

func TestMailForwardSendsTheOriginalFiles(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	if _, err := f.box.Deliver("INBOX", []byte(forwardOriginalRaw)); err != nil {
		t.Fatal(err)
	}
	original := f.inboxBySubject(t)["Figures"]
	if original.ID == "" {
		t.Fatal("the original message did not sync")
	}
	if reply := f.replySeed(t, original.ID, mail.ReplyKindReply); len(reply.Attachments) != 0 {
		t.Fatalf("reply seed attachments = %+v, want none", reply.Attachments)
	}
	seed := f.replySeed(t, original.ID, mail.ReplyKindForward)
	if len(seed.Attachments) != 2 || seed.Attachments[0].Filename != "figures.pdf" || seed.Attachments[1].Filename != "raw.csv" {
		t.Fatalf("forward seed attachments = %+v", seed.Attachments)
	}

	// Only a forward can carry another message's files.
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, map[string]any{
		"account_id": f.account.ID, "subject": "Not a forward",
		"attachments": []map[string]string{{"source_part_id": seed.Attachments[0].PartID}},
	}, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "validation_failed")

	// Alice removes raw.csv and forwards figures.pdf.
	fields := draftFromSeed(seed, "<p>See below.</p>")
	fields["to"] = []map[string]string{{"address": "carol@example.test"}}
	fields["attachments"] = []map[string]string{{"source_part_id": seed.Attachments[0].PartID}}
	d := f.createDraft(t, fields)
	if len(d.Attachments) != 1 || d.Attachments[0].Filename != "figures.pdf" || d.Attachments[0].SourcePartID != seed.Attachments[0].PartID {
		t.Fatalf("forward draft attachments = %+v", d.Attachments)
	}
	// Saving again keeps the same stored copy.
	d = f.saveDraft(t, d, fields)
	if len(d.Attachments) != 1 {
		t.Fatalf("forward draft attachments after a save = %+v", d.Attachments)
	}

	top, parts := sentMessage(t, f.sendAndWait(t, d.ID))
	if top != "multipart/mixed" || len(parts) != 3 {
		t.Fatalf("sent %s with %d parts, want multipart/mixed with text, html and figures.pdf", top, len(parts))
	}
	if p := parts[2]; p.filename != "figures.pdf" || p.contentType != "application/pdf" || string(p.body) != "%PDF-1.4\nfigures\n" {
		t.Fatalf("forwarded file = %+v (%q)", p, p.body)
	}
}

// A forward of files too large for the account still saves, so the note
// is never lost; only the send is refused until a file is removed.
func TestMailOversizedForwardStillSaves(t *testing.T) {
	t.Parallel()
	f := newComposeFixtureWith(t, fakemail.Options{SMTPMaxMessageBytes: 8000}, nil)
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/mail/accounts/"+f.account.ID+"/test", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	big := "From: Bob <bob@example.test>\r\nTo: alice@example.test\r\nSubject: Survey\r\n" +
		"Date: Mon, 30 Nov 2026 09:00:00 +0000\r\nMessage-ID: <survey@example.test>\r\nMIME-Version: 1.0\r\n" +
		"Content-Type: multipart/mixed; boundary=\"b1\"\r\n\r\n" +
		"--b1\r\nContent-Type: text/plain\r\n\r\nThe survey.\r\n" +
		"--b1\r\nContent-Type: text/plain; name=\"survey.txt\"\r\nContent-Disposition: attachment; filename=\"survey.txt\"\r\n\r\n" +
		strings.Repeat("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd\r\n", 100) +
		"--b1--\r\n"
	if _, err := f.box.Deliver("INBOX", []byte(big)); err != nil {
		t.Fatal(err)
	}
	original := f.inboxBySubject(t)["Survey"]
	if original.ID == "" {
		t.Fatal("the original message did not sync")
	}
	seed := f.replySeed(t, original.ID, mail.ReplyKindForward)
	fields := draftFromSeed(seed, "<p>Have a look.</p>")
	fields["to"] = []map[string]string{{"address": "carol@example.test"}}
	if len(seed.Attachments) != 1 {
		t.Fatalf("forward seed attachments = %+v", seed.Attachments)
	}
	fields["attachments"] = []map[string]string{{"source_part_id": seed.Attachments[0].PartID}}
	d := f.createDraft(t, fields)
	if len(d.Attachments) != 1 || d.Attachments[0].Filename != "survey.txt" {
		t.Fatalf("forward draft attachments = %+v", d.Attachments)
	}
	f.send(t, d.ID, "", http.StatusUnprocessableEntity, "message_too_large")
}

func (f composeFixture) attachmentStatus(t *testing.T, a mail.MailDraftAttachment) int {
	t.Helper()
	resp, _ := doJSONReq(t, f.ti, http.MethodGet, a.ContentURL, nil, f.aliceCookie, nil)
	return resp.StatusCode
}

// Undo Send brings the draft back with its files and its plain-text body;
// discarding or sending the message drops the stored files.
func TestMailUndoSendKeepsTheDraftFiles(t *testing.T) {
	t.Parallel()
	f := newComposeFixture(t, nil)
	f.setUndoDelay(t, 30)
	fields := map[string]any{
		"to":         []map[string]string{{"address": "bob@example.test"}},
		"subject":    "Notes",
		"plain_text": true,
		"body_text":  "Hello Bob,\nsee the notes.",
	}
	d := f.createDraft(t, fields)
	att := f.uploadAttachment(t, d.ID, "notes.txt", "text/plain", []byte("one\ntwo\n"), false, http.StatusCreated, "")
	fields["attachments"] = attachmentRefs(att.ID)
	d = f.saveDraft(t, d, fields)

	o := f.send(t, d.ID, "", http.StatusAccepted, "")
	if got := f.attachmentStatus(t, att); got != http.StatusOK {
		t.Fatalf("file while the message waits in the Outbox: status %d, want 200", got)
	}
	back := f.undo(t, o.ID, http.StatusOK, "")
	if !back.PlainText || back.BodyText != "Hello Bob,\nsee the notes." ||
		len(back.Attachments) != 1 || back.Attachments[0].ID != att.ID || back.Attachments[0].Filename != "notes.txt" {
		t.Fatalf("undone draft = %+v, want the plain-text draft with notes.txt", back)
	}
	if got := f.attachmentStatus(t, att); got != http.StatusOK {
		t.Fatalf("file after Undo: status %d, want 200", got)
	}

	// Discarding the queued message drops the file with it.
	o = f.send(t, back.ID, "", http.StatusAccepted, "")
	f.discardOutbox(t, o.ID, http.StatusNoContent, "")
	if got := f.attachmentStatus(t, att); got != http.StatusNotFound {
		t.Fatalf("file after discard: status %d, want 404", got)
	}
}

// The copy in the provider's Drafts folder carries the draft's files and
// images, so another mail app can finish it.
func TestMailDraftFilesSyncToTheProvider(t *testing.T) {
	t.Parallel()
	f := newDraftsSyncFixture(t, fakemail.Options{})
	fields := map[string]any{"to": []map[string]string{{"address": "bob@example.test"}}, "subject": "Synced"}
	d := f.createDraft(t, fields)
	file := f.uploadAttachment(t, d.ID, "notes.txt", "text/plain", []byte("one\ntwo\n"), false, http.StatusCreated, "")
	img := f.uploadAttachment(t, d.ID, "dot.png", "image/png", pngBytes, true, http.StatusCreated, "")
	fields["attachments"] = attachmentRefs(file.ID)
	fields["body_html"] = `<p>Look:</p><img src="` + img.ContentURL + `" alt="dot">`
	f.saveDraft(t, d, fields)
	f.syncDrafts(t)

	remote := f.assertOneRemoteDraft(t, "Subject: Synced")
	if strings.Contains(string(remote.Raw), "/api/v1/") {
		t.Fatalf("provider draft leaks an Instance address:\n%s", remote.Raw)
	}
	top, parts := sentMessage(t, remote.Raw)
	if top != "multipart/mixed" || len(parts) != 4 {
		t.Fatalf("provider draft is %s with %d parts, want mixed(alternative(text, related(html, png)), notes.txt)", top, len(parts))
	}
	if p := parts[2]; p.path != "mixed/alternative/related" || p.contentType != "image/png" || !bytes.Equal(p.body, pngBytes) {
		t.Fatalf("provider draft image = %+v", p)
	}
	if p := parts[3]; p.filename != "notes.txt" || string(p.body) != "one\ntwo\n" {
		t.Fatalf("provider draft file = %+v", p)
	}
}

func TestMailPlainTextDraftSyncsAsText(t *testing.T) {
	t.Parallel()
	f := newDraftsSyncFixture(t, fakemail.Options{})
	f.createDraft(t, map[string]any{
		"to": []map[string]string{{"address": "bob@example.test"}}, "subject": "Plain",
		"plain_text": true, "body_text": "Just text.",
	})
	f.syncDrafts(t)
	top, parts := sentMessage(t, f.assertOneRemoteDraft(t, "Subject: Plain").Raw)
	if top != "text/plain" || len(parts) != 1 || string(parts[0].body) != "Just text.\r\n" {
		t.Fatalf("provider draft is %s with parts %+v, want text/plain only", top, parts)
	}
}

func TestMailDraftInlineImageMetadataAnd2xUploadCapHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixtureWith(t, fakemail.Options{SMTPMaxMessageBytes: 8000}, nil,
		testutil.WithEnv(map[string]string{"OUTPOST_DRIVE_MAX_SIMPLE_UPLOAD_BYTES": "10000"}))
	// Learn the 8000-byte SMTP limit.
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/mail/accounts/"+f.account.ID+"/test", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	d := f.createDraft(t, map[string]any{
		"to":        []map[string]string{{"address": "bob@example.test"}},
		"subject":   "Inline caps",
		"body_html": "<p>Photos</p>",
	})

	pngData, _, gifData, _ := encodeTestRasterImages(t)
	// Pad PNG with an ancillary tEXt chunk so its size is ~9000 bytes (> 8000 1x SMTP limit, <= 16000 2x cap, <= 10000 per-file cap).
	padPayload := bytes.Repeat([]byte("a"), 9000-len(pngData))
	bigPNG := make([]byte, 0, len(pngData)+len(padPayload))
	bigPNG = append(bigPNG, pngData...)
	bigPNG = append(bigPNG, padPayload...) // trailing bytes after IEND still valid PNG header (80x60)

	att1 := f.uploadAttachment(t, d.ID, "photo1.png", "image/png", bigPNG, true, http.StatusCreated, "")
	if att1.Width != 80 || att1.Height != 60 || att1.Animated || !att1.Inline {
		t.Fatalf("uploaded inline PNG = %+v, want 80x60 static inline", att1)
	}
	// Animated GIF exposes animated=true and dimensions.
	attGIF := f.uploadAttachment(t, d.ID, "wave.gif", "image/gif", gifData, true, http.StatusCreated, "")
	if attGIF.Width != 40 || attGIF.Height != 30 || !attGIF.Animated || !attGIF.Inline {
		t.Fatalf("uploaded inline GIF = %+v, want 40x30 animated inline", attGIF)
	}
	// A second 9000-byte inline image pushes raw inline total to >18000 > 2*8000 -> rejected with 422 message_too_large.
	f.uploadAttachment(t, d.ID, "photo2.png", "image/png", bigPNG, true, http.StatusUnprocessableEntity, "message_too_large")
	// A single upload over the 10000-byte per-file limit is still rejected with 413 payload_too_large.
	tooBigSingle := append(append([]byte(nil), pngData...), bytes.Repeat([]byte("b"), 10001)...)
	f.uploadAttachment(t, d.ID, "huge.png", "image/png", tooBigSingle, true, http.StatusRequestEntityTooLarge, "payload_too_large")
}
