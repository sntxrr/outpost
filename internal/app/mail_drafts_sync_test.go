package app_test

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"maps"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	vpxwebp "github.com/gen2brain/vpx/webp"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

const mailDraftsViewPath = mailDraftsPath + "/view"

// newDraftsSyncFixture is newComposeFixture with a Drafts folder on the
// provider, so saved drafts are copied there.
func newDraftsSyncFixture(t *testing.T, opts fakemail.Options) composeFixture {
	t.Helper()
	opts.Hostnames = []string{"imap.example.test", "smtp.example.test"}
	fake, err := fakemail.Start(opts)
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	box, err := fake.AddAccount("alice@example.test", "drafts-pw")
	if err != nil {
		t.Fatal(err)
	}
	if err := box.CreateMailbox("Sent", imap.MailboxAttrSent); err != nil {
		t.Fatal(err)
	}
	if err := box.CreateMailbox("Drafts", imap.MailboxAttrDrafts); err != nil {
		t.Fatal(err)
	}
	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test", "smtp.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Work",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "drafts-pw",
		"smtp_host":     "smtp.example.test",
		"smtp_port":     587,
		"smtp_security": "starttls",
	})
	// The first sync finds the Sent and Drafts folders.
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	cf := composeFixture{isolationFixture: f, fake: fake, box: box, stream: stream, account: acct}
	cf.setUndoDelay(t, 0)
	return cf
}

// remoteDrafts returns what the provider holds in Drafts.
func (f composeFixture) remoteDrafts(t *testing.T) []fakemail.StoredMessage {
	t.Helper()
	msgs, err := f.box.Messages("Drafts")
	if err != nil {
		t.Fatalf("read provider Drafts: %v", err)
	}
	return msgs
}

// assertOneRemoteDraft checks the provider holds exactly one draft, flagged as
// a draft, whose raw message contains every want string.
func (f composeFixture) assertOneRemoteDraft(t *testing.T, want ...string) fakemail.StoredMessage {
	t.Helper()
	msgs := f.remoteDrafts(t)
	if len(msgs) != 1 {
		t.Fatalf("provider Drafts holds %d messages, want 1", len(msgs))
	}
	if !slices.Contains(msgs[0].Flags, imap.FlagDraft) {
		t.Fatalf("provider draft flags = %v, want \\Draft", msgs[0].Flags)
	}
	for _, w := range want {
		if !strings.Contains(string(msgs[0].Raw), w) {
			t.Fatalf("provider draft does not contain %q:\n%s", w, msgs[0].Raw)
		}
	}
	return msgs[0]
}

// syncDrafts lets the autosave pause run out and waits for the drafts sync job.
func (f composeFixture) syncDrafts(t *testing.T) {
	t.Helper()
	f.ti.Clock.Advance(mail.DraftSyncDebounce)
	f.stream.waitJob(t, "", mail.KindSyncDraft, "succeeded")
}

// saveDraft overwrites a draft the way the composer's autosave does.
func (f composeFixture) saveDraft(t *testing.T, d mail.MailDraftResource, body map[string]any) mail.MailDraftResource {
	t.Helper()
	payload := map[string]any{"account_id": d.AccountID}
	maps.Copy(payload, body)
	resp, raw := doJSONReq(t, f.ti, http.MethodPut, mailDraftsPath+"/"+d.ID, payload, f.aliceCookie, f.headers("If-Match", d.ETag))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	return decodeIsolation[mail.MailDraftResource](t, raw)
}

func draftsViewHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie) mail.MailDraftsViewPage {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, mailDraftsViewPath, nil, cookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	return decodeIsolation[mail.MailDraftsViewPage](t, raw)
}

// assertDraftsView checks the Drafts view counts total drafts and lists one
// item of the given kind and ID (ID may be empty to skip that check).
func assertDraftsView(t *testing.T, f isolationFixture, cookie *http.Cookie, kind, id string) mail.MailDraftsViewItem {
	t.Helper()
	page := draftsViewHTTP(t, f, cookie)
	if page.TotalCount != 1 || len(page.Items) != 1 || page.Items[0].Kind != kind || (id != "" && page.Items[0].ID != id) {
		t.Fatalf("Drafts view = %+v, want one %s %s", page, kind, id)
	}
	return page.Items[0]
}

// waitJobRetry reads the stream until a job of kind is put back in the queue
// after a failed attempt.
func (s *mailSSEStream) waitJobRetry(t *testing.T, kind string) sse.JobUpdatedEvent {
	t.Helper()
	for {
		select {
		case <-t.Context().Done():
			t.Fatalf("test context ended waiting for a %s retry: %v", kind, t.Context().Err())
		case err := <-s.errCh:
			t.Fatalf("SSE stream error: %v", err)
		case frame, ok := <-s.events:
			if !ok {
				t.Fatalf("SSE stream closed before a %s retry", kind)
			}
			var ev sse.JobUpdatedEvent
			if frame.Event != sse.EventJobUpdated || json.Unmarshal([]byte(frame.Data), &ev) != nil || ev.Kind != kind {
				continue
			}
			if ev.Status == "queued" && ev.LastError != nil {
				return ev
			}
			if ev.Status == "succeeded" || ev.Status == "failed" {
				t.Fatalf("%s job finished %q before any retry", kind, ev.Status)
			}
		}
	}
}

// TestMailDraftsSyncToProviderHTTP saves a draft, finds it by search at once,
// copies each new version to the provider's Drafts folder in place of the
// last, refuses a stale autosave, and removes the copy when it is discarded.
func TestMailDraftsSyncToProviderHTTP(t *testing.T) {
	t.Parallel()
	f := newDraftsSyncFixture(t, fakemail.Options{})

	d := f.createDraft(t, map[string]any{
		"to":        []map[string]string{{"name": "Bob", "address": "bob@example.test"}},
		"bcc":       []map[string]string{{"address": "carol@example.test"}},
		"subject":   "Lighthouse trip",
		"body_html": "<p>Pack the lanterns</p>",
	})
	// Search finds it as soon as it is saved, before anything reaches the provider.
	assertSearchSubjects(t, f.isolationFixture, f.aliceCookie, "lanterns", "Lighthouse trip")
	assertSearchSubjects(t, f.isolationFixture, f.aliceCookie, "lanterns account:alice@example.test", "Lighthouse trip")
	assertSearchSubjects(t, f.isolationFixture, f.aliceCookie, "lanterns -account:alice@example.test")
	if n := len(f.remoteDrafts(t)); n != 0 {
		t.Fatalf("provider Drafts holds %d messages before the autosave pause ran out", n)
	}

	f.syncDrafts(t)
	// The draft copy keeps Bcc so another device can finish it.
	first := f.assertOneRemoteDraft(t, "Subject: Lighthouse trip", "carol@example.test", "Pack the lanterns")

	// A newer version replaces the copy on the provider.
	tabA := f.saveDraft(t, d, map[string]any{"subject": "Lighthouse trip v2", "body_html": "<p>Pack the lanterns and rope</p>"})
	f.syncDrafts(t)
	second := f.assertOneRemoteDraft(t, "Subject: Lighthouse trip v2", "lanterns and rope")
	if second.UID == first.UID {
		t.Fatalf("provider kept UID %d for the new version", first.UID)
	}

	// Account sync recognises Outpost's own copy and does not import it as a
	// second draft.
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	assertDraftsView(t, f.isolationFixture, f.aliceCookie, "draft", d.ID)
	assertSearchSubjects(t, f.isolationFixture, f.aliceCookie, "lanterns", "Lighthouse trip v2")

	// A second tab still holding the first version cannot overwrite the newer
	// save; it is told the current version, and keeping its own text is a
	// deliberate save against that version.
	stale := map[string]any{"account_id": f.account.ID, "subject": "Lighthouse trip (tab B)", "body_html": "<p>Tab B text</p>"}
	resp, raw := doJSONReq(t, f.ti, http.MethodPut, mailDraftsPath+"/"+d.ID, stale, f.aliceCookie, f.headers("If-Match", d.ETag))
	assertAccountStatus(t, resp, raw, http.StatusPreconditionFailed, "version_conflict")
	if problem := decodeIsolation[struct {
		CurrentETag string `json:"current_etag"`
	}](t, raw); problem.CurrentETag != tabA.ETag {
		t.Fatalf("412 names ETag %q, want %q", problem.CurrentETag, tabA.ETag)
	}
	f.assertOneRemoteDraft(t, "Subject: Lighthouse trip v2")
	tabB := f.saveDraft(t, tabA, stale)
	f.syncDrafts(t)
	f.assertOneRemoteDraft(t, "Subject: Lighthouse trip (tab B)", "Tab B text")

	// Bob sees none of Alice's drafts.
	if page := draftsViewHTTP(t, f.isolationFixture, f.bobCookie); page.TotalCount != 0 || len(page.Items) != 0 {
		t.Fatalf("Bob's Drafts view = %+v", page)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailDraftsViewPath+"?account_id="+f.account.ID, nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	assertSearchSubjects(t, f.isolationFixture, f.bobCookie, "lanterns")

	// Discarding removes the copy on the provider.
	resp, raw = doJSONReq(t, f.ti, http.MethodDelete, mailDraftsPath+"/"+d.ID, nil, f.aliceCookie, f.headers("If-Match", tabB.ETag))
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")
	f.stream.waitJob(t, "", mail.KindCleanupDraft, "succeeded")
	if n := len(f.remoteDrafts(t)); n != 0 {
		t.Fatalf("provider Drafts holds %d messages after the draft was discarded", n)
	}
	if page := draftsViewHTTP(t, f.isolationFixture, f.aliceCookie); page.TotalCount != 0 {
		t.Fatalf("Drafts view after discard = %+v", page)
	}
	assertSearchSubjects(t, f.isolationFixture, f.aliceCookie, "lanterns")
}

// TestMailDraftsRemoteCopyAfterSendHTTP keeps the provider's draft through the
// Undo delay and an Undo, and removes it once the message is really sent.
func TestMailDraftsRemoteCopyAfterSendHTTP(t *testing.T) {
	t.Parallel()
	f := newDraftsSyncFixture(t, fakemail.Options{})
	f.setUndoDelay(t, 10)

	d := f.createDraft(t, map[string]any{
		"to":        []map[string]string{{"address": "bob@example.test"}},
		"bcc":       []map[string]string{{"address": "carol@example.test"}},
		"subject":   "Quarterly numbers",
		"body_html": "<p>Attached below</p>",
	})
	f.syncDrafts(t)
	kept := f.assertOneRemoteDraft(t, "Subject: Quarterly numbers")

	o := f.send(t, d.ID, "", http.StatusAccepted, "")
	f.assertOneRemoteDraft(t, "Subject: Quarterly numbers")
	back := f.undo(t, o.ID, http.StatusOK, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "cancelled")
	// Undo brings back the same draft, and the copy on the provider was never touched.
	if got := f.assertOneRemoteDraft(t, "Subject: Quarterly numbers"); got.UID != kept.UID {
		t.Fatalf("provider draft UID %d after Undo, want the untouched %d", got.UID, kept.UID)
	}
	assertDraftsView(t, f.isolationFixture, f.aliceCookie, "draft", d.ID)

	f.send(t, back.ID, "", http.StatusAccepted, "")
	f.ti.Clock.Advance(10 * time.Second)
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	if n := len(f.remoteDrafts(t)); n != 0 {
		t.Fatalf("provider Drafts holds %d messages after the send", n)
	}
	if page := draftsViewHTTP(t, f.isolationFixture, f.aliceCookie); page.TotalCount != 0 {
		t.Fatalf("Drafts view after the send = %+v", page)
	}
	// Bcc stays out of the message that went out.
	msgs := f.fake.SMTPMessages()
	if len(msgs) != 1 || strings.Contains(string(msgs[0].Data), "carol@example.test") || !slices.Contains(msgs[0].To, "carol@example.test") {
		t.Fatalf("SMTP got %d messages; Bcc must be a recipient but not a header", len(msgs))
	}
	// An account sync afterwards brings nothing back.
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	if page := draftsViewHTTP(t, f.isolationFixture, f.aliceCookie); page.TotalCount != 0 {
		t.Fatalf("Drafts view after an account sync = %+v", page)
	}
}

// TestMailDraftsOpenRemoteDraftHTTP opens a draft saved on another device,
// finishes it in Outpost, and sends it.
func TestMailDraftsOpenRemoteDraftHTTP(t *testing.T) {
	t.Parallel()
	f := newDraftsSyncFixture(t, fakemail.Options{})

	raw := "From: Alice <alice@example.test>\r\nTo: Dan <dan@example.test>\r\nSubject: Started on my phone\r\n" +
		"Date: Mon, 30 Nov 2026 09:00:00 +0000\r\nMessage-ID: <phone-draft-1@example.test>\r\n" +
		"Content-Type: text/plain; charset=utf-8\r\n\r\nFirst half of the note\r\n"
	if _, err := f.box.Deliver("Drafts", []byte(raw), fakemail.WithFlags(imap.FlagDraft, imap.FlagSeen)); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	item := assertDraftsView(t, f.isolationFixture, f.aliceCookie, "message", "")
	if item.Subject != "Started on my phone" {
		t.Fatalf("Drafts view item = %+v", item)
	}

	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailMessagesPath+"/"+item.ID+"/draft", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	d := decodeIsolation[mail.MailDraftResource](t, body)
	if d.Subject != "Started on my phone" || len(d.To) != 1 || d.To[0].Address != "dan@example.test" ||
		!strings.Contains(d.BodyHTML, "First half of the note") || resp.Header.Get("ETag") != d.ETag {
		t.Fatalf("opened draft = %+v", d)
	}
	// The view now lists it once, as Outpost's draft.
	assertDraftsView(t, f.isolationFixture, f.aliceCookie, "draft", d.ID)
	// A second tab opening the same message finds it already moved into Outpost.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailMessagesPath+"/"+item.ID+"/draft", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
	// Opening it changes nothing on the provider until it is edited.
	f.assertOneRemoteDraft(t, "phone-draft-1@example.test")

	// Finishing it in Outpost replaces the phone's copy.
	f.saveDraft(t, d, map[string]any{
		"to":        []map[string]string{{"address": "dan@example.test"}},
		"subject":   "Started on my phone",
		"body_html": "<p>First half of the note, and the second half</p>",
	})
	f.syncDrafts(t)
	got := f.assertOneRemoteDraft(t, "and the second half")
	if strings.Contains(string(got.Raw), "phone-draft-1@example.test") {
		t.Fatal("provider still holds the phone's copy")
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	assertDraftsView(t, f.isolationFixture, f.aliceCookie, "draft", d.ID)

	f.send(t, d.ID, "", http.StatusAccepted, "")
	f.stream.waitJob(t, "", mail.KindSendMessage, "succeeded")
	if n := len(f.remoteDrafts(t)); n != 0 {
		t.Fatalf("provider Drafts holds %d messages after the send", n)
	}
}

// TestMailDraftsSyncRetryLeavesOneCopyHTTP drops the link right after the
// provider stores a draft, on a server without UIDPLUS (which reports no UID
// for an append), and checks retries never leave a second copy.
func TestMailDraftsSyncRetryLeavesOneCopyHTTP(t *testing.T) {
	t.Parallel()
	f := newDraftsSyncFixture(t, fakemail.Options{DisableUIDPlus: true})

	d := f.createDraft(t, map[string]any{"subject": "Packing list", "body_html": "<p>Tent</p>"})
	// The retry finds the copy the dropped attempt stored instead of appending again.
	f.fake.DropAfterAppend("Drafts")
	f.ti.Clock.Advance(mail.DraftSyncDebounce)
	f.stream.waitJobRetry(t, mail.KindSyncDraft)
	f.ti.Clock.Advance(time.Minute)
	f.stream.waitJob(t, "", mail.KindSyncDraft, "succeeded")
	f.assertOneRemoteDraft(t, "Tent")

	// The next version's append is dropped too, and the draft changes again
	// before the retry: the retry appends the newest version and removes both
	// the old copy and the one the dropped attempt left behind.
	d2 := f.saveDraft(t, d, map[string]any{"subject": "Packing list", "body_html": "<p>Tent, stove</p>"})
	f.fake.DropAfterAppend("Drafts")
	f.ti.Clock.Advance(mail.DraftSyncDebounce)
	f.stream.waitJobRetry(t, mail.KindSyncDraft)
	if n := len(f.remoteDrafts(t)); n != 2 {
		t.Fatalf("provider Drafts holds %d messages after the dropped append, want the old copy and the dropped one", n)
	}
	f.saveDraft(t, d2, map[string]any{"subject": "Packing list", "body_html": "<p>Tent, stove, map</p>"})
	f.ti.Clock.Advance(time.Minute)
	f.stream.waitJob(t, "", mail.KindSyncDraft, "succeeded")
	f.assertOneRemoteDraft(t, "Tent, stove, map")

	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	assertDraftsView(t, f.isolationFixture, f.aliceCookie, "draft", d.ID)
}

func encodeTestRasterImages(t *testing.T) (pngData, jpgData, gifData, webpData []byte) {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 80, 60))
	for y := range 60 {
		for x := range 80 {
			img.SetNRGBA(x, y, color.NRGBA{R: uint8(x * 3), G: uint8(y * 4), B: 180, A: 255})
		}
	}
	var b bytes.Buffer
	if err := png.Encode(&b, img); err != nil {
		t.Fatalf("png.Encode: %v", err)
	}
	pngData = append([]byte(nil), b.Bytes()...)

	b.Reset()
	if err := jpeg.Encode(&b, img, &jpeg.Options{Quality: 85}); err != nil {
		t.Fatalf("jpeg.Encode: %v", err)
	}
	jpgData = append([]byte(nil), b.Bytes()...)

	b.Reset()
	pal := color.Palette{color.Black, color.White}
	g := &gif.GIF{
		Image: []*image.Paletted{
			image.NewPaletted(image.Rect(0, 0, 40, 30), pal),
			image.NewPaletted(image.Rect(0, 0, 40, 30), pal),
		},
		Delay: []int{10, 10},
	}
	if err := gif.EncodeAll(&b, g); err != nil {
		t.Fatalf("gif.EncodeAll: %v", err)
	}
	gifData = append([]byte(nil), b.Bytes()...)

	b.Reset()
	if err := vpxwebp.Encode(&b, img, vpxwebp.EncodeOptions{Quality: 85, Method: 1, Threads: 1}); err != nil {
		t.Fatalf("webp.Encode: %v", err)
	}
	webpData = append([]byte(nil), b.Bytes()...)
	return pngData, jpgData, gifData, webpData
}

// TestMailDraftsOpenRemoteDraftWithAttachmentHTTP imports both bundled cid:
// raster inline images (PNG, JPEG, GIF, WebP) and regular file attachments from
// a remote IMAP draft, rewriting matched cid: <img src> to Outpost draft URLs,
// preserving alt and custom pixel widths, and dropping external URLs, data:
// SVGs, and unknown or non-raster cid: parts.
func TestMailDraftsOpenRemoteDraftWithAttachmentHTTP(t *testing.T) {
	t.Parallel()
	f := newDraftsSyncFixture(t, fakemail.Options{})
	pngData, jpgData, gifData, webpData := encodeTestRasterImages(t)

	htmlBody := `<p>Route details:</p>` +
		`<img src="cid:png1@example.test" alt="Trail map" width="375">` +
		`<img src="cid:jpg1@example.test" alt="Camp" style="display:block; width: 512px; max-width: 100%">` +
		`<img src="cid:gif1@example.test" alt="Wave" width="50%">` +
		`<img src="cid:webp1@example.test" alt="Gear" width="99999">` +
		`<img src="https://tracker.example.test/px.png" alt="tracker">` +
		`<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" alt="data-svg">` +
		`<img src="cid:svg1@example.test" alt="cid-svg">` +
		`<img src="cid:missing@example.test" alt="missing">`

	raw := "From: Alice <alice@example.test>\r\nTo: Dan <dan@example.test>\r\nSubject: Route map\r\n" +
		"Date: Mon, 30 Nov 2026 09:00:00 +0000\r\nMessage-ID: <phone-draft-2@example.test>\r\n" +
		"MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=mix1\r\n\r\n" +
		"--mix1\r\nContent-Type: multipart/related; boundary=rel1; type=\"text/html\"\r\n\r\n" +
		"--rel1\r\nContent-Type: text/html; charset=utf-8\r\n\r\n" + htmlBody + "\r\n" +
		"--rel1\r\nContent-Type: image/png; name=\"trail.png\"\r\nContent-Disposition: inline; filename=\"trail.png\"\r\nContent-ID: <png1@example.test>\r\nContent-Transfer-Encoding: base64\r\n\r\n" + base64.StdEncoding.EncodeToString(pngData) + "\r\n" +
		"--rel1\r\nContent-Type: image/jpeg; name=\"camp.jpg\"\r\nContent-Disposition: inline; filename=\"camp.jpg\"\r\nContent-ID: <jpg1@example.test>\r\nContent-Transfer-Encoding: base64\r\n\r\n" + base64.StdEncoding.EncodeToString(jpgData) + "\r\n" +
		"--rel1\r\nContent-Type: image/gif; name=\"wave.gif\"\r\nContent-Disposition: inline; filename=\"wave.gif\"\r\nContent-ID: <gif1@example.test>\r\nContent-Transfer-Encoding: base64\r\n\r\n" + base64.StdEncoding.EncodeToString(gifData) + "\r\n" +
		"--rel1\r\nContent-Type: image/webp; name=\"gear.webp\"\r\nContent-Disposition: inline; filename=\"gear.webp\"\r\nContent-ID: <webp1@example.test>\r\nContent-Transfer-Encoding: base64\r\n\r\n" + base64.StdEncoding.EncodeToString(webpData) + "\r\n" +
		"--rel1\r\nContent-Type: image/svg+xml; name=\"bad.svg\"\r\nContent-Disposition: inline; filename=\"bad.svg\"\r\nContent-ID: <svg1@example.test>\r\nContent-Transfer-Encoding: base64\r\n\r\n" + base64.StdEncoding.EncodeToString([]byte("<svg onload=alert(1)></svg>")) + "\r\n" +
		"--rel1--\r\n" +
		"--mix1\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=map.pdf\r\n" +
		"Content-Transfer-Encoding: base64\r\n\r\nJVBERi0xLjQK\r\n" +
		"--mix1\r\nContent-Type: text/csv; name=\"waypoints.csv\"\r\nContent-Disposition: inline; filename=\"waypoints.csv\"\r\n\r\nlat,lon\r\n1,2\r\n--mix1--\r\n"
	if _, err := f.box.Deliver("Drafts", []byte(raw), fakemail.WithFlags(imap.FlagDraft, imap.FlagSeen)); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	item := assertDraftsView(t, f.isolationFixture, f.aliceCookie, "message", "")

	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailMessagesPath+"/"+item.ID+"/draft", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	d := decodeIsolation[mail.MailDraftResource](t, body)

	if len(d.Attachments) != 6 {
		t.Fatalf("imported attachments count = %d (%+v), want 6 (4 raster inline + map.pdf + inline waypoints.csv)", len(d.Attachments), d.Attachments)
	}
	byName := map[string]mail.MailDraftAttachment{}
	for _, a := range d.Attachments {
		byName[a.Filename] = a
	}
	if a := byName["waypoints.csv"]; a.Inline || a.ContentType != "text/csv" || a.SizeBytes == 0 {
		t.Fatalf("waypoints.csv = %+v, want regular text/csv attachment", a)
	}
	if a := byName["trail.png"]; !a.Inline || a.Width != 80 || a.Height != 60 || a.Animated {
		t.Fatalf("trail.png = %+v, want inline 80x60 static", a)
	}
	if a := byName["camp.jpg"]; !a.Inline || a.Width != 80 || a.Height != 60 || a.Animated {
		t.Fatalf("camp.jpg = %+v, want inline 80x60 static", a)
	}
	if a := byName["wave.gif"]; !a.Inline || a.Width != 40 || a.Height != 30 || !a.Animated {
		t.Fatalf("wave.gif = %+v, want inline 40x30 animated", a)
	}
	if a := byName["gear.webp"]; !a.Inline || a.Width != 80 || a.Height != 60 || a.Animated {
		t.Fatalf("gear.webp = %+v, want inline 80x60 static", a)
	}
	if a := byName["map.pdf"]; a.Inline || a.ContentType != "application/pdf" || a.SizeBytes != 9 {
		t.Fatalf("map.pdf = %+v, want regular PDF attachment", a)
	}

	// Verify matched cid: rewritten to Outpost URLs with preserved alt and custom widths.
	for _, want := range []string{
		`src="` + byName["trail.png"].ContentURL + `" alt="Trail map" width="375"/>`,
		`src="` + byName["camp.jpg"].ContentURL + `" alt="Camp" width="512"/>`,
		`src="` + byName["wave.gif"].ContentURL + `" alt="Wave"/>`,
		`src="` + byName["gear.webp"].ContentURL + `" alt="Gear"/>`,
	} {
		if !strings.Contains(d.BodyHTML, want) {
			t.Errorf("imported body_html missing %q:\n%s", want, d.BodyHTML)
		}
	}
	// Verify external URLs, data: SVGs, non-raster cid: SVGs, and unknown cid: dropped.
	for _, forbid := range []string{"tracker.example.test", "data:image/svg", "svg1@example.test", "missing@example.test", "bad.svg", `width="50%"`, `width="99999"`} {
		if strings.Contains(d.BodyHTML, forbid) {
			t.Errorf("imported body_html leaked %q:\n%s", forbid, d.BodyHTML)
		}
	}
	// Verify the imported bytes are downloadable from their Outpost draft URLs.
	getResp, gotPDF := doJSONReq(t, f.ti, http.MethodGet, byName["map.pdf"].ContentURL, nil, f.aliceCookie, nil)
	if getResp.StatusCode != http.StatusOK || string(gotPDF) != "%PDF-1.4\n" {
		t.Fatalf("GET imported map.pdf = (%d, %q)", getResp.StatusCode, gotPDF)
	}
	assertDraftsView(t, f.isolationFixture, f.aliceCookie, "draft", d.ID)
}

// TestMailDraftsOpenRemoteDraftEnforcesUploadAndCountCapsHTTP verifies that
// importing a remote IMAP draft enforces per-file upload limits (413) and the
// 100-attachment count limit (422) with clear errors, leaving the remote draft
// intact.
func TestMailDraftsOpenRemoteDraftEnforcesUploadAndCountCapsHTTP(t *testing.T) {
	t.Parallel()
	f := newComposeFixtureWith(t, fakemail.Options{}, nil,
		testutil.WithEnv(map[string]string{"OUTPOST_DRIVE_MAX_SIMPLE_UPLOAD_BYTES": "2048"}))
	if err := f.box.CreateMailbox("Drafts", imap.MailboxAttrDrafts); err != nil {
		t.Fatal(err)
	}

	// 1. Single attachment exceeding the 2048-byte per-file upload limit -> 413 payload_too_large.
	oversized := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("X"), 3000))
	rawBig := "From: Alice <alice@example.test>\r\nSubject: Too big\r\n" +
		"Date: Mon, 30 Nov 2026 09:00:00 +0000\r\nMessage-ID: <remote-big@example.test>\r\n" +
		"MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b1\r\n\r\n" +
		"--b1\r\nContent-Type: text/plain\r\n\r\nBody\r\n" +
		"--b1\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename=\"huge.bin\"\r\n" +
		"Content-Transfer-Encoding: base64\r\n\r\n" + oversized + "\r\n--b1--\r\n"
	if _, err := f.box.Deliver("Drafts", []byte(rawBig), fakemail.WithFlags(imap.FlagDraft, imap.FlagSeen)); err != nil {
		t.Fatal(err)
	}

	// 2. 101 attachments exceeding the 100-file draft limit -> 422 validation_failed.
	var many strings.Builder
	many.WriteString("From: Alice <alice@example.test>\r\nSubject: Too many\r\n" +
		"Date: Mon, 30 Nov 2026 09:01:00 +0000\r\nMessage-ID: <remote-many@example.test>\r\n" +
		"MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b2\r\n\r\n" +
		"--b2\r\nContent-Type: text/plain\r\n\r\nBody\r\n")
	for i := range 101 {
		fmt.Fprintf(&many, "--b2\r\nContent-Type: text/plain\r\nContent-Disposition: attachment; filename=\"f%d.txt\"\r\n\r\nhi\r\n", i)
	}
	many.WriteString("--b2--\r\n")
	if _, err := f.box.Deliver("Drafts", []byte(many.String()), fakemail.WithFlags(imap.FlagDraft, imap.FlagSeen)); err != nil {
		t.Fatal(err)
	}

	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	page := draftsViewHTTP(t, f.isolationFixture, f.aliceCookie)
	bySubj := map[string]mail.MailDraftsViewItem{}
	for _, it := range page.Items {
		bySubj[it.Subject] = it
	}

	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailMessagesPath+"/"+bySubj["Too big"].ID+"/draft", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, body, http.StatusRequestEntityTooLarge, "payload_too_large")

	resp, body = doJSONReq(t, f.ti, http.MethodPost, mailMessagesPath+"/"+bySubj["Too many"].ID+"/draft", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	if !strings.Contains(string(body), "100") {
		t.Fatalf("count cap error does not mention 100-file limit: %s", body)
	}
}

// TestMailDraftsCleanupKeepsOtherDeletedMailHTTP removes a discarded draft on
// a server without UIDPLUS, where EXPUNGE would also remove every message
// another mail app had marked deleted. With such a message present, the copy
// is only marked deleted and the other message stays. (With none present the
// copy is removed: TestMailDraftsSyncRetryLeavesOneCopyHTTP.)
func TestMailDraftsCleanupKeepsOtherDeletedMailHTTP(t *testing.T) {
	t.Parallel()
	f := newDraftsSyncFixture(t, fakemail.Options{DisableUIDPlus: true})

	otherRaw := "From: Alice <alice@example.test>\r\nSubject: Old idea\r\nMessage-ID: <old-idea@example.test>\r\n\r\nMaybe later\r\n"
	if _, err := f.box.Deliver("Drafts", []byte(otherRaw), fakemail.WithFlags(imap.FlagDraft, imap.FlagSeen, imap.FlagDeleted)); err != nil {
		t.Fatal(err)
	}

	d := f.createDraft(t, map[string]any{"subject": "Camp menu", "body_html": "<p>Beans</p>"})
	f.syncDrafts(t)
	var ours fakemail.StoredMessage
	for _, m := range f.remoteDrafts(t) {
		if strings.Contains(string(m.Raw), "Camp menu") {
			ours = m
		}
	}
	if ours.UID == 0 {
		t.Fatal("provider Drafts has no copy of the draft")
	}

	resp, raw := doJSONReq(t, f.ti, http.MethodDelete, mailDraftsPath+"/"+d.ID, nil, f.aliceCookie, f.headers("If-Match", d.ETag))
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")
	f.stream.waitJob(t, "", mail.KindCleanupDraft, "succeeded")
	msgs := f.remoteDrafts(t)
	if len(msgs) != 2 {
		t.Fatalf("provider Drafts holds %d messages, want the other app's and ours (marked deleted)", len(msgs))
	}
	for _, m := range msgs {
		if !slices.Contains(m.Flags, imap.FlagDeleted) {
			t.Fatalf("message %d flags = %v, want \\Deleted", m.UID, m.Flags)
		}
	}
}

// TestMailDraftsBulkDiscardAndEmptyHTTP exercises POST /api/v1/mail/drafts/discard
// (mixed local & remote drafts including drafts with attachments, strict 404
// atomicity with zero partial discards, and all=true) and EmptyFolder on RoleDrafts.
func TestMailDraftsBulkDiscardAndEmptyHTTP(t *testing.T) {
	t.Parallel()
	f := newDraftsSyncFixture(t, fakemail.Options{})
	discardPath := mailDraftsPath + "/discard"

	// Deliver an INBOX message so we can verify non-Drafts message_ids are refused.
	inboxRaw := "From: Dan <dan@example.test>\r\nTo: Alice <alice@example.test>\r\nSubject: Keep inbox\r\n" +
		"Date: Mon, 30 Nov 2026 09:00:00 +0000\r\nMessage-ID: <inbox-keep-1@example.test>\r\n\r\nStay put\r\n"
	if _, err := f.box.Deliver("INBOX", []byte(inboxRaw)); err != nil {
		t.Fatal(err)
	}
	// Deliver an unowned remote draft WITH an attachment (cannot be opened in composer,
	// but MUST discard directly and expunge from IMAP).
	attRaw := "From: Alice <alice@example.test>\r\nTo: Dan <dan@example.test>\r\nSubject: Phone draft with file\r\n" +
		"Date: Mon, 30 Nov 2026 09:05:00 +0000\r\nMessage-ID: <phone-att-discard@example.test>\r\n" +
		"MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=attb\r\n\r\n" +
		"--attb\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nDraft body\r\n" +
		"--attb\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"plan.pdf\"\r\n" +
		"Content-Transfer-Encoding: base64\r\n\r\nJVBERi0xLjQ=\r\n--attb--\r\n"
	if _, err := f.box.Deliver("Drafts", []byte(attRaw), fakemail.WithFlags(imap.FlagDraft, imap.FlagSeen)); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")

	folders := listMailFoldersHTTP(t, f.isolationFixture, f.aliceCookie, f.account.ID)
	inboxMsg := subjectsInFolder(t, f.isolationFixture, f.aliceCookie, folders["INBOX"].ID)["Keep inbox"]
	if inboxMsg.ID == "" {
		t.Fatal("missing Keep inbox message")
	}
	remoteAttDraft := assertDraftsView(t, f.isolationFixture, f.aliceCookie, "message", "")
	if remoteAttDraft.Subject != "Phone draft with file" {
		t.Fatalf("unexpected remote draft: %+v", remoteAttDraft)
	}

	// Create one synced local draft and one unsynced local draft (sync job still queued).
	syncedLocal := f.createDraft(t, map[string]any{"subject": "Synced local", "body_html": "<p>On IMAP</p>"})
	f.syncDrafts(t)
	unsyncedLocal := f.createDraft(t, map[string]any{"subject": "Unsynced local", "body_html": "<p>Queued only</p>"})

	// Seed a draft in Bob's Workspace for cross-Workspace isolation checks.
	bobAcct := createMailAccountHTTP(t, f.isolationFixture, f.bobCookie, map[string]any{
		"name": "Bob", "email": "bob@example.test",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "bob@example.test", "imap_password": "bob-password",
	})
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath, map[string]any{
		"account_id": bobAcct.ID, "subject": "Bob private draft", "body_html": "<p>Secret</p>",
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	bobDraft := decodeIsolation[mail.MailDraftResource](t, raw)

	// 1. Validation errors return 422.
	for _, bad := range []map[string]any{
		{},
		{"all": true, "draft_ids": []string{syncedLocal.ID}},
		{"draft_ids": []string{syncedLocal.ID}, "account_id": f.account.ID},
	} {
		resp, raw = doJSONReq(t, f.ti, http.MethodPost, discardPath, bad, f.aliceCookie, f.headers())
		assertAccountStatus(t, resp, raw, http.StatusUnprocessableEntity, "validation_failed")
	}

	// 2. Strict 404 atomicity: any invalid/missing/foreign/non-Drafts ID fails the whole batch with zero partial discards.
	for _, bad := range []map[string]any{
		{"draft_ids": []string{syncedLocal.ID, "drf_00000000000000000000000000"}},
		{"draft_ids": []string{syncedLocal.ID}, "message_ids": []string{inboxMsg.ID}},
		{"draft_ids": []string{syncedLocal.ID, bobDraft.ID}},
		{"message_ids": []string{remoteAttDraft.ID, "msg_00000000000000000000000000"}},
		{"all": true, "account_id": bobAcct.ID},
	} {
		resp, raw = doJSONReq(t, f.ti, http.MethodPost, discardPath, bad, f.aliceCookie, f.headers())
		assertAccountStatus(t, resp, raw, http.StatusNotFound, "not_found")
	}
	if page := draftsViewHTTP(t, f.isolationFixture, f.aliceCookie); page.TotalCount != 3 {
		t.Fatalf("partial discard occurred after 404s: total=%d items=%+v", page.TotalCount, page.Items)
	}
	if page := draftsViewHTTP(t, f.isolationFixture, f.bobCookie); page.TotalCount != 1 {
		t.Fatalf("Bob's draft touched after Alice's 404: %+v", page)
	}

	// 3. Mixed batch discard: synced local + unsynced local + remote draft with attachment.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, discardPath, map[string]any{
		"draft_ids":   []string{syncedLocal.ID, unsyncedLocal.ID},
		"message_ids": []string{remoteAttDraft.ID},
	}, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	discardRes := decodeIsolation[mail.DiscardMailDraftsResult](t, raw)
	if discardRes.DeletedCount != 3 || len(discardRes.DraftIDs) != 2 || len(discardRes.MessageIDs) != 1 {
		t.Fatalf("mixed discard result = %+v, want deleted=3 (2 drafts, 1 message)", discardRes)
	}
	if page := draftsViewHTTP(t, f.isolationFixture, f.aliceCookie); page.TotalCount != 0 {
		t.Fatalf("Drafts view after mixed discard = %+v, want empty", page)
	}
	// Cleanup job removes both the synced local draft and the remote attachment draft from IMAP.
	f.stream.waitJob(t, "", mail.KindCleanupDraft, "succeeded")
	if got := f.remoteDrafts(t); len(got) != 0 {
		t.Fatalf("provider Drafts after mixed discard = %d, want 0", len(got))
	}
	// Advancing the clock past DraftSyncDebounce must NOT sync the cancelled unsyncedLocal draft.
	f.ti.Clock.Advance(mail.DraftSyncDebounce * 2)
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	if got := f.remoteDrafts(t); len(got) != 0 {
		t.Fatalf("cancelled unsynced draft leaked to provider Drafts: %d", len(got))
	}
	// INBOX message and Bob's draft are untouched.
	if got := subjectsInFolder(t, f.isolationFixture, f.aliceCookie, folders["INBOX"].ID); got["Keep inbox"].ID != inboxMsg.ID {
		t.Fatalf("INBOX changed unexpectedly: %v", got)
	}
	if page := draftsViewHTTP(t, f.isolationFixture, f.bobCookie); page.TotalCount != 1 {
		t.Fatalf("Bob's draft changed unexpectedly: %+v", page)
	}

	// 4. EmptyFolder on RoleDrafts discards local + remote drafts while preserving
	// an Undo Send draft and a remote draft arriving after the snapshot.
	f.setUndoDelay(t, 30)
	sendingDraft := f.createDraft(t, map[string]any{
		"to":        []map[string]string{{"address": "dan@example.test"}},
		"subject":   "Held for undo send",
		"body_html": "<p>Keep me</p>",
	})
	f.syncDrafts(t)
	_ = f.send(t, sendingDraft.ID, "", http.StatusAccepted, "")

	d1 := f.createDraft(t, map[string]any{"subject": "Empty me local", "body_html": "<p>Local</p>"})
	f.syncDrafts(t)
	remoteRaw := "From: Alice <alice@example.test>\r\nSubject: Empty me remote\r\n" +
		"Date: Mon, 30 Nov 2026 09:10:00 +0000\r\nMessage-ID: <empty-remote-1@example.test>\r\n\r\nRemote\r\n"
	if _, err := f.box.Deliver("Drafts", []byte(remoteRaw), fakemail.WithFlags(imap.FlagDraft, imap.FlagSeen)); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	if page := draftsViewHTTP(t, f.isolationFixture, f.aliceCookie); page.TotalCount != 2 {
		t.Fatalf("Drafts view before EmptyFolder = %+v, want 2", page)
	}

	// Deliver another remote draft AFTER Outpost's sync snapshot; EmptyFolder must not touch it.
	afterRaw := "From: Alice <alice@example.test>\r\nSubject: Arrived after snapshot\r\n" +
		"Date: Mon, 30 Nov 2026 09:15:00 +0000\r\nMessage-ID: <after-snapshot@example.test>\r\n\r\nSurvive\r\n"
	if _, err := f.box.Deliver("Drafts", []byte(afterRaw), fakemail.WithFlags(imap.FlagDraft, imap.FlagSeen)); err != nil {
		t.Fatal(err)
	}

	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailFoldersManagePath+"/"+folders["Drafts"].ID+"/empty", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	emptyRes := decodeIsolation[mail.EmptyMailFolderResult](t, raw)
	if emptyRes.DeletedCount != 2 || !slices.Equal(emptyRes.DiscardedDraftIDs, []string{d1.ID}) || len(emptyRes.DiscardedMessageIDs) != 1 {
		t.Fatalf("EmptyFolder(Drafts) = %+v, want deleted=2 (1 local, 1 remote)", emptyRes)
	}
	f.stream.waitJob(t, "", mail.KindCleanupDraft, "succeeded")

	// On the provider, both emptied drafts are gone while Held for undo send AND Arrived after snapshot survive!
	var remainingSubjects []string
	for _, m := range f.remoteDrafts(t) {
		rawStr := string(m.Raw)
		switch {
		case strings.Contains(rawStr, "Held for undo send"):
			remainingSubjects = append(remainingSubjects, "Held for undo send")
		case strings.Contains(rawStr, "Arrived after snapshot"):
			remainingSubjects = append(remainingSubjects, "Arrived after snapshot")
		default:
			t.Fatalf("unexpected remote draft survived EmptyFolder:\n%s", rawStr)
		}
	}
	slices.Sort(remainingSubjects)
	if !slices.Equal(remainingSubjects, []string{"Arrived after snapshot", "Held for undo send"}) {
		t.Fatalf("remaining remote drafts after EmptyFolder = %v, want [Arrived after snapshot, Held for undo send]", remainingSubjects)
	}

	// 5. Sync picks up Arrived after snapshot, then discard all=true clears everything for Alice (leaving Bob untouched).
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	_ = f.createDraft(t, map[string]any{"subject": "Final local draft", "body_html": "<p>Bye</p>"})
	if page := draftsViewHTTP(t, f.isolationFixture, f.aliceCookie); page.TotalCount != 2 {
		t.Fatalf("Drafts view before discard all = %+v, want 2", page)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, discardPath, map[string]any{"all": true}, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	allRes := decodeIsolation[mail.DiscardMailDraftsResult](t, raw)
	if allRes.DeletedCount != 2 || len(allRes.DraftIDs) != 1 || len(allRes.MessageIDs) != 1 {
		t.Fatalf("discard all = %+v, want deleted=2 (1 draft, 1 message)", allRes)
	}
	if page := draftsViewHTTP(t, f.isolationFixture, f.aliceCookie); page.TotalCount != 0 {
		t.Fatalf("Drafts view after discard all = %+v, want 0", page)
	}
	if page := draftsViewHTTP(t, f.isolationFixture, f.bobCookie); page.TotalCount != 1 {
		t.Fatalf("Bob's draft affected by Alice's discard all: %+v", page)
	}

	// 6. A message still moving into Drafts (uidvalidity = 0) fails with 409
	// mail_message_moving and leaves companion local drafts untouched.
	movingRaw := "From: Alice <alice@example.test>\r\nSubject: Moving into drafts\r\n" +
		"Date: Mon, 30 Nov 2026 09:20:00 +0000\r\nMessage-ID: <moving-draft@example.test>\r\n\r\nBody\r\n"
	if _, err := f.box.Deliver("Drafts", []byte(movingRaw), fakemail.WithFlags(imap.FlagDraft, imap.FlagSeen)); err != nil {
		t.Fatal(err)
	}
	triggerMailSyncAndWaitSSE(t, f.isolationFixture, f.stream, f.aliceCookie, f.account.ID, "succeeded")
	movingMsg := subjectsInFolder(t, f.isolationFixture, f.aliceCookie, folders["Drafts"].ID)["Moving into drafts"]
	if movingMsg.ID == "" {
		t.Fatal("missing Moving into drafts message")
	}
	keepLocal := f.createDraft(t, map[string]any{"subject": "Stay during 409", "body_html": "<p>Keep</p>"})
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE mail_messages SET uidvalidity = 0, uid = -1 WHERE id = ?`, movingMsg.ID); err != nil {
		t.Fatal(err)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, discardPath, map[string]any{
		"draft_ids":   []string{keepLocal.ID},
		"message_ids": []string{movingMsg.ID},
	}, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusConflict, "mail_message_moving")
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, discardPath, map[string]any{"all": true}, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusConflict, "mail_message_moving")
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailFoldersManagePath+"/"+folders["Drafts"].ID+"/empty", nil, f.aliceCookie, f.headers())
	assertAccountStatus(t, resp, raw, http.StatusConflict, "mail_message_moving")
	if page := draftsViewHTTP(t, f.isolationFixture, f.aliceCookie); page.TotalCount != 2 {
		t.Fatalf("Drafts view after 409 conflict = %+v, want both drafts preserved (2)", page)
	}
}
