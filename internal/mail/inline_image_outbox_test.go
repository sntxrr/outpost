package mail_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"mime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-message"
	vpxwebp "github.com/gen2brain/vpx/webp"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type inlineOutboxHarness struct {
	svc         *mail.Service
	store       *db.Store
	jobs        *jobs.Manager
	clk         *clock.FakeClock
	fake        *fakemail.Server
	box         *fakemail.Account
	workspaceID string
	userID      string
	accountID   string
	evMu        sync.Mutex
	events      []jobs.Job
	evCursor    int
	evSignal    chan struct{}
}

func newInlineOutboxHarness(t *testing.T, fakeOpts fakemail.Options, protocol string, savesSent bool, undoSeconds int) *inlineOutboxHarness {
	t.Helper()
	fakeOpts.Hostnames = []string{"imap.example.test", "pop3.example.test", "smtp.example.test"}
	fake, err := fakemail.Start(fakeOpts)
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	box, err := fake.AddAccount("alice@example.test", "pw")
	if err != nil {
		t.Fatal(err)
	}
	if err := box.CreateMailbox("Sent", imap.MailboxAttrSent); err != nil {
		t.Fatal(err)
	}
	if err := box.CreateMailbox("Drafts", imap.MailboxAttrDrafts); err != nil {
		t.Fatal(err)
	}

	dir := t.TempDir()
	store := dbtest.Open(t, db.OpenOptions{DataDir: dir})
	ring, err := crypto.LoadKeyRing("", "", dir)
	if err != nil {
		t.Fatalf("LoadKeyRing: %v", err)
	}
	clk := clock.NewFake(time.Date(2026, 12, 10, 10, 0, 0, 0, time.UTC))
	crypt, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(crypt.Close)

	userID := id.MustNew(id.PrefixUser)
	workspaceID := "wks_" + strings.TrimPrefix(userID, "usr_")
	now := db.FormatTime(clk.Now())
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice",
			Status: "active", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: workspaceID, UserID: userID, CreatedAt: now,
		}); err != nil {
			return err
		}
		if err := crypt.EnsureUserDEKTx(ctx, q, userID); err != nil {
			return err
		}
		return q.SavePreferences(ctx, sqlcgen.SavePreferencesParams{
			WorkspaceID: workspaceID,
			Document:    `{"mail_undo_send_seconds":` + itoa(undoSeconds) + `}`,
			Revision:    1,
			UpdatedAt:   now,
		})
	}); err != nil {
		t.Fatalf("seed workspace: %v", err)
	}

	h := &inlineOutboxHarness{
		store:       store,
		clk:         clk,
		fake:        fake,
		box:         box,
		workspaceID: workspaceID,
		userID:      userID,
		evSignal:    make(chan struct{}, 1),
	}
	mgr, err := jobs.NewManager(jobs.Options{
		Store:       store,
		Clock:       clk,
		BaseBackoff: 10 * time.Millisecond,
		MaxBackoff:  50 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("jobs.NewManager: %v", err)
	}
	mgr.SetOnJobUpdated(func(j jobs.Job) {
		h.evMu.Lock()
		h.events = append(h.events, j)
		h.evMu.Unlock()
		select {
		case h.evSignal <- struct{}{}:
		default:
		}
	})

	syncSvc := wsync.NewService(store, clk)
	svc, err := mail.NewService(mail.Options{
		Config:          func() *config.Config { return &config.Config{DataDir: dir} },
		Store:           store,
		Crypto:          crypt,
		Clock:           clk,
		Sync:            syncSvc,
		Jobs:            mgr,
		ProviderNetwork: fake.ProviderNetwork(true, "imap.example.test", "pop3.example.test", "smtp.example.test"),
	})
	if err != nil {
		t.Fatalf("mail.NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })
	if err := svc.RegisterJobs(mgr); err != nil {
		t.Fatalf("RegisterJobs: %v", err)
	}
	if err := mgr.Start(t.Context()); err != nil {
		t.Fatalf("mgr.Start: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Shutdown(context.Background()) })

	params := mail.CreateAccountParams{
		Name:          "Work",
		Email:         "alice@example.test",
		IMAPHost:      "imap.example.test",
		IMAPPort:      993,
		IMAPSecurity:  mail.SecurityTLS,
		IMAPUsername:  "alice@example.test",
		IMAPPassword:  "pw",
		SMTPHost:      "smtp.example.test",
		SMTPPort:      587,
		SMTPSecurity:  mail.SecurityStartTLS,
		SavesSentMail: &savesSent,
	}
	if protocol == "pop3" {
		params.Provider = "pop3"
		params.IMAPHost = "pop3.example.test"
		params.IMAPPort = 995
	}
	acct, err := svc.CreateAccount(t.Context(), workspaceID, userID, params)
	if err != nil {
		t.Fatalf("CreateAccount: %v", err)
	}
	h.svc = svc
	h.jobs = mgr
	h.accountID = acct.ID

	// Sync IMAP folders so Sent / Drafts exist in mail_folders before send.
	if protocol == "imap" {
		syncJob, err := svc.EnqueueAccountSync(t.Context(), workspaceID, userID, acct.ID)
		if err != nil {
			t.Fatalf("EnqueueAccountSync: %v", err)
		}
		h.waitJobByID(t, syncJob.ID, jobs.StatusSucceeded)
	}
	return h
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[i:])
}

func (h *inlineOutboxHarness) waitJob(t *testing.T, kind string, want jobs.Status) jobs.Job {
	t.Helper()
	return h.waitJobWhere(t, kind, func(ev jobs.Job) bool {
		if ev.Status == jobs.StatusFailed && want != jobs.StatusFailed {
			t.Fatalf("job %s unexpectedly failed: %+v", kind, ev)
		}
		return ev.Status == want
	})
}

func (h *inlineOutboxHarness) waitJobWhere(t *testing.T, kind string, match func(jobs.Job) bool) jobs.Job {
	t.Helper()
	for {
		h.evMu.Lock()
		for h.evCursor < len(h.events) {
			ev := h.events[h.evCursor]
			h.evCursor++
			if ev.Kind != kind {
				continue
			}
			if match(ev) {
				h.evMu.Unlock()
				return ev
			}
		}
		h.evMu.Unlock()
		select {
		case <-t.Context().Done():
			t.Fatalf("context ended waiting for job %s", kind)
		case <-h.evSignal:
		}
	}
}

func (h *inlineOutboxHarness) waitJobByID(t *testing.T, jobID string, want jobs.Status) {
	t.Helper()
	for {
		j, err := h.jobs.GetJob(t.Context(), jobID)
		if err != nil {
			t.Fatalf("GetJob(%s): %v", jobID, err)
		}
		if j.Status == want {
			return
		}
		if j.Status == jobs.StatusFailed && want != jobs.StatusFailed {
			t.Fatalf("job %s failed: %+v", jobID, j)
		}
		select {
		case <-t.Context().Done():
			t.Fatalf("context ended waiting for job %s", jobID)
		case <-h.evSignal:
		}
	}
}

func (h *inlineOutboxHarness) outboxRawLen(t *testing.T, outboxID string) int {
	t.Helper()
	row, err := h.store.Queries().GetMailOutbox(t.Context(), sqlcgen.GetMailOutboxParams{
		WorkspaceID: h.workspaceID, ID: outboxID,
	})
	if err != nil {
		t.Fatalf("GetMailOutbox: %v", err)
	}
	return len(row.RawMessage)
}

func makeOutboxTestImage(w, h int, withAlpha bool) *image.NRGBA {
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	var state uint32 = 0xabcdef01
	for y := range h {
		for x := range w {
			state = state*1664525 + 1013904223
			a := uint8(255)
			if withAlpha && x < w/3 && y < h/3 {
				a = 90
			}
			img.SetNRGBA(x, y, color.NRGBA{
				R: uint8(state >> 24),
				G: uint8(state >> 16),
				B: uint8(state >> 8),
				A: a,
			})
		}
	}
	return img
}

func encodeOutboxJPEGWithEXIF(t *testing.T, img image.Image, quality int, orientation uint16) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: quality}); err != nil {
		t.Fatalf("jpeg.Encode: %v", err)
	}
	if orientation == 0 {
		return buf.Bytes()
	}
	exif := []byte("Exif\x00\x00II\x2a\x00\x08\x00\x00\x00\x01\x00\x12\x01\x03\x00\x01\x00\x00\x00")
	exif = binary.LittleEndian.AppendUint16(exif, orientation)
	exif = append(exif, 0, 0, 0, 0, 0, 0)
	exif = append(exif, []byte("CAMERA-SERIAL-999")...)
	app1 := binary.BigEndian.AppendUint16([]byte{0xff, 0xe1}, uint16(len(exif)+2))
	raw := buf.Bytes()
	out := make([]byte, 0, len(raw)+len(app1)+len(exif))
	out = append(out, raw[:2]...)
	out = append(out, app1...)
	out = append(out, exif...)
	out = append(out, raw[2:]...)
	return out
}

func encodeOutboxWebP(t *testing.T, img image.Image, lossless bool) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := vpxwebp.Encode(&buf, img, vpxwebp.EncodeOptions{Quality: 95, Lossless: lossless, Method: 1, Threads: 1}); err != nil {
		t.Fatalf("webp.Encode: %v", err)
	}
	return buf.Bytes()
}

func encodeOutboxGIF(t *testing.T, w, h, frames int) []byte {
	t.Helper()
	pal := color.Palette{color.Black, color.White}
	g := &gif.GIF{}
	for i := range frames {
		f := image.NewPaletted(image.Rect(0, 0, w, h), pal)
		f.SetColorIndex(i%w, 0, uint8(i%2))
		g.Image = append(g.Image, f)
		g.Delay = append(g.Delay, 10)
	}
	var buf bytes.Buffer
	if err := gif.EncodeAll(&buf, g); err != nil {
		t.Fatalf("gif.EncodeAll: %v", err)
	}
	return buf.Bytes()
}

type parsedLeafPart struct {
	contentType string
	disposition string
	filename    string
	contentID   string
	body        []byte
}

func parseAllMIMEParts(t *testing.T, raw []byte) []parsedLeafPart {
	t.Helper()
	ent, err := message.Read(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("message.Read: %v", err)
	}
	var out []parsedLeafPart
	var walk func(*message.Entity)
	walk = func(e *message.Entity) {
		if mr := e.MultipartReader(); mr != nil {
			for {
				p, err := mr.NextPart()
				if errors.Is(err, io.EOF) {
					return
				}
				if err != nil {
					t.Fatalf("NextPart: %v", err)
				}
				walk(p)
			}
		}
		ct, _, _ := e.Header.ContentType()
		disp, params, _ := mime.ParseMediaType(e.Header.Get("Content-Disposition"))
		b, err := io.ReadAll(e.Body)
		if err != nil {
			t.Fatalf("ReadAll part: %v", err)
		}
		out = append(out, parsedLeafPart{
			contentType: ct,
			disposition: disp,
			filename:    params["filename"],
			contentID:   strings.Trim(e.Header.Get("Content-Id"), "<>"),
			body:        b,
		})
	}
	walk(ent)
	return out
}

func TestDeferredInlineImageDownscaleSendRetryAndSentAppend(t *testing.T) {
	t.Parallel()
	// Undo delay 10s so we can inspect the queued Outbox entry with empty raw_message
	// before mail.send fires, and savesSent=false so IMAP Sent append is verified.
	h := newInlineOutboxHarness(t, fakemail.Options{}, "imap", false, 10)

	draft, err := h.svc.CreateDraft(t.Context(), h.workspaceID, h.userID, mail.DraftParams{
		AccountID: h.accountID,
		To:        []mail.MailAddress{{Name: "Bob", Address: "bob@example.test"}},
		Subject:   "Site photos",
		BodyHTML:  "<p>Loading</p>",
	})
	if err != nil {
		t.Fatalf("CreateDraft: %v", err)
	}

	// 1600x1200 stored with EXIF Orientation=6 -> natural 1200x1600.
	jpegRaw := encodeOutboxJPEGWithEXIF(t, makeOutboxTestImage(1600, 1200, false), 95, 6)
	webpRaw := encodeOutboxWebP(t, makeOutboxTestImage(1000, 800, true), true)
	gifRaw := encodeOutboxGIF(t, 900, 600, 2)

	attJPEG, err := h.svc.UploadDraftAttachment(t.Context(), h.workspaceID, h.userID, draft.ID, mail.AttachmentUpload{
		Filename: "photo.jpg", ContentType: "image/jpeg", Inline: true, Data: jpegRaw,
	})
	if err != nil {
		t.Fatalf("upload JPEG: %v", err)
	}
	if attJPEG.Width != 1200 || attJPEG.Height != 1600 || attJPEG.Animated {
		t.Fatalf("JPEG metadata = %+v, want 1200x1600 static (EXIF rotated)", attJPEG)
	}

	attWebP, err := h.svc.UploadDraftAttachment(t.Context(), h.workspaceID, h.userID, draft.ID, mail.AttachmentUpload{
		Filename: "overlay.webp", ContentType: "image/webp", Inline: true, Data: webpRaw,
	})
	if err != nil {
		t.Fatalf("upload WebP: %v", err)
	}
	if attWebP.Width != 1000 || attWebP.Height != 800 || attWebP.Animated {
		t.Fatalf("WebP metadata = %+v, want 1000x800 static", attWebP)
	}

	attGIF, err := h.svc.UploadDraftAttachment(t.Context(), h.workspaceID, h.userID, draft.ID, mail.AttachmentUpload{
		Filename: "anim.gif", ContentType: "image/gif", Inline: true, Data: gifRaw,
	})
	if err != nil {
		t.Fatalf("upload GIF: %v", err)
	}
	if attGIF.Width != 900 || attGIF.Height != 600 || !attGIF.Animated {
		t.Fatalf("GIF metadata = %+v, want 900x600 animated", attGIF)
	}

	// Reference JPEG twice (240px and 480px -> largest cap 480 -> 2x = 960px),
	// WebP once (240px -> 2x = 480px PNG), GIF once (240px -> untouched GIF).
	bodyHTML := `<p>Compare:</p>` +
		`<img src="` + attJPEG.ContentURL + `" alt="Thumb" width="240">` +
		`<img src="` + attJPEG.ContentURL + `" alt="Full" width="480">` +
		`<img src="` + attWebP.ContentURL + `" alt="Overlay" width="240">` +
		`<img src="` + attGIF.ContentURL + `" alt="Anim" width="240">`

	draft, err = h.svc.UpdateDraft(t.Context(), h.workspaceID, h.userID, draft.ID, draft.ETag, mail.DraftParams{
		AccountID: h.accountID,
		To:        []mail.MailAddress{{Name: "Bob", Address: "bob@example.test"}},
		Subject:   "Site photos",
		BodyHTML:  bodyHTML,
	})
	if err != nil {
		t.Fatalf("UpdateDraft: %v", err)
	}

	// Queue send with Undo Send hold -> raw_message MUST be empty (non-blocking).
	obx, created, err := h.svc.SendDraft(t.Context(), h.workspaceID, h.userID, draft.ID, draft.ETag, "")
	if err != nil || !created {
		t.Fatalf("SendDraft = (%+v, %v, %v)", obx, created, err)
	}
	if gotLen := h.outboxRawLen(t, obx.ID); gotLen != 0 {
		t.Fatalf("queued mail_outbox.raw_message len = %d, want 0 (deferred)", gotLen)
	}

	// Outbox preview (GetOutbox and ListOutbox) must render cleanly from draft_json + mail_draft_attachments.
	preview, err := h.svc.GetOutbox(t.Context(), h.workspaceID, obx.ID)
	if err != nil {
		t.Fatalf("GetOutbox: %v", err)
	}
	if preview.From == nil || preview.From.Address != "alice@example.test" || preview.From.Name != "Alice" {
		t.Fatalf("Outbox preview From = %+v, want Alice <alice@example.test>", preview.From)
	}
	if len(preview.To) != 1 || preview.To[0].Address != "bob@example.test" {
		t.Fatalf("Outbox preview To = %+v", preview.To)
	}
	if len(preview.Attachments) != 3 || !strings.Contains(preview.BodyHTML, attJPEG.ContentURL) {
		t.Fatalf("Outbox preview missing attachments or inline image URL: atts=%+v html=%s", preview.Attachments, preview.BodyHTML)
	}

	// Inject one transient 421 SMTP error so retry is exercised AFTER raw_message is persisted.
	h.fake.FailSMTP(fakemail.SMTPFailure{Stage: "data", Code: 421, Message: "temporary failure"})

	// Advance clock past Undo delay -> first attempt downscales, persists raw_message, hits 421 -> queued retry.
	h.clk.Advance(11 * time.Second)
	h.waitJobWhere(t, mail.KindSendMessage, func(ev jobs.Job) bool {
		if ev.Status == jobs.StatusFailed {
			t.Fatalf("mail.send unexpectedly failed: %+v", ev)
		}
		return ev.Status == jobs.StatusQueued && ev.Attempts >= 1
	})
	if gotLen := h.outboxRawLen(t, obx.ID); gotLen == 0 {
		t.Fatal("mail_outbox.raw_message was not persisted before SMTP submission")
	}

	// Advance past retry backoff -> retry submits finalized raw_message and appends to IMAP Sent.
	h.clk.Advance(time.Minute)
	h.waitJob(t, mail.KindSendMessage, jobs.StatusSucceeded)

	smtpMsgs := h.fake.SMTPMessages()
	if len(smtpMsgs) != 1 {
		t.Fatalf("SMTP received %d messages, want 1", len(smtpMsgs))
	}
	parts := parseAllMIMEParts(t, smtpMsgs[0].Data)
	var (
		htmlStr  string
		jpgPart  *parsedLeafPart
		pngPart  *parsedLeafPart
		gifPart  *parsedLeafPart
	)
	for i := range parts {
		p := &parts[i]
		switch p.contentType {
		case "text/html":
			htmlStr = string(p.body)
		case "image/jpeg":
			jpgPart = p
		case "image/png":
			pngPart = p
		case "image/gif":
			gifPart = p
		}
	}
	if jpgPart == nil || pngPart == nil || gifPart == nil {
		t.Fatalf("unexpected MIME parts: %+v", parts)
	}
	// Verify multi-ref deduplication used largest cap (480px -> 2x = 960px upright) and stripped EXIF.
	jpgCfg, err := jpeg.DecodeConfig(bytes.NewReader(jpgPart.body))
	if err != nil {
		t.Fatalf("sent JPEG DecodeConfig: %v", err)
	}
	if jpgCfg.Width != 960 || jpgCfg.Height != 1280 {
		t.Fatalf("sent JPEG dims = %dx%d, want 960x1280", jpgCfg.Width, jpgCfg.Height)
	}
	if bytes.Contains(jpgPart.body, []byte("CAMERA-SERIAL-999")) || bytes.Contains(jpgPart.body, []byte("Exif\x00\x00")) {
		t.Fatal("sent JPEG leaked EXIF metadata")
	}
	// Verify transparent WebP converted to 480px PNG (2x 240px).
	pngCfg, err := png.DecodeConfig(bytes.NewReader(pngPart.body))
	if err != nil {
		t.Fatalf("sent PNG DecodeConfig: %v", err)
	}
	if pngCfg.Width != 480 || pngCfg.Height != 384 || pngPart.filename != "overlay.png" {
		t.Fatalf("sent converted WebP = %dx%d (%q), want 480x384 overlay.png", pngCfg.Width, pngCfg.Height, pngPart.filename)
	}
	// Verify GIF was left untouched.
	if !bytes.Equal(gifPart.body, gifRaw) {
		t.Fatal("sent GIF bytes were altered")
	}
	// Verify both JPEG references share one CID while keeping individual widths + Outlook CSS.
	if strings.Count(htmlStr, "cid:"+jpgPart.contentID) != 2 ||
		!strings.Contains(htmlStr, `width="240"`) ||
		!strings.Contains(htmlStr, `width="480"`) ||
		!strings.Contains(htmlStr, `width:480px;max-width:100%;height:auto;margin:0 0 12px`) {
		t.Fatalf("sent HTML missing deduplicated cid or Outlook-safe width CSS:\n%s", htmlStr)
	}

	// Verify IMAP Sent append received the exact finalized message.
	sentMsgs, err := h.box.Messages("Sent")
	if err != nil {
		t.Fatalf("box.Messages(Sent): %v", err)
	}
	if len(sentMsgs) != 1 || !bytes.Equal(sentMsgs[0].Raw, smtpMsgs[0].Data) {
		t.Fatalf("IMAP Sent messages count=%d, want 1 matching finalized SMTP bytes", len(sentMsgs))
	}
}

func TestDeferredInlineImageScheduledPreviewAndOversizedEditAsDraft(t *testing.T) {
	t.Parallel()
	// Small SMTP limit: 40 KB (2x raw inline draft upload cap = 80 KB).
	const smtpLimit = 40_000
	h := newInlineOutboxHarness(t, fakemail.Options{SMTPMaxMessageBytes: smtpLimit}, "imap", true, 0)

	// Record the account's SMTP limit on mail_accounts.
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.SetMailAccountSMTPMaxMessageBytes(ctx, sqlcgen.SetMailAccountSMTPMaxMessageBytesParams{
			SmtpMaxMessageBytes: smtpLimit, WorkspaceID: h.workspaceID, ID: h.accountID,
		})
	}); err != nil {
		t.Fatalf("set smtp limit: %v", err)
	}

	draft, err := h.svc.CreateDraft(t.Context(), h.workspaceID, h.userID, mail.DraftParams{
		AccountID: h.accountID,
		To:        []mail.MailAddress{{Address: "bob@example.test"}},
		Subject:   "Big scheduled photo",
		BodyHTML:  "<p>Hi</p>",
	})
	if err != nil {
		t.Fatalf("CreateDraft: %v", err)
	}

	// Build a noisy PNG around ~55 KB (> 40 KB 1x limit, <= 80 KB 2x inline cap).
	var rawPNG bytes.Buffer
	if err := png.Encode(&rawPNG, makeOutboxTestImage(160, 120, false)); err != nil {
		t.Fatalf("png.Encode: %v", err)
	}
	// Make it ~55 KB by using a larger noisy image.
	rawPNG.Reset()
	if err := png.Encode(&rawPNG, makeOutboxTestImage(150, 120, false)); err != nil {
		t.Fatalf("png.Encode: %v", err)
	}
	// Guarantee raw size sits strictly in (40 KB, 80 KB].
	imgBytes := rawPNG.Bytes()
	if len(imgBytes) <= smtpLimit || len(imgBytes) > 2*smtpLimit {
		t.Fatalf("test image len=%d not in (%d, %d]", len(imgBytes), smtpLimit, 2*smtpLimit)
	}

	att, err := h.svc.UploadDraftAttachment(t.Context(), h.workspaceID, h.userID, draft.ID, mail.AttachmentUpload{
		Filename: "photo.png", ContentType: "image/png", Inline: true, Data: imgBytes,
	})
	if err != nil {
		t.Fatalf("UploadDraftAttachment (>1x, <=2x): %v", err)
	}

	// Uploading a second 55 KB inline image pushes raw total to 110 KB > 2x (80 KB) -> rejected.
	if _, err := h.svc.UploadDraftAttachment(t.Context(), h.workspaceID, h.userID, draft.ID, mail.AttachmentUpload{
		Filename: "photo2.png", ContentType: "image/png", Inline: true, Data: imgBytes,
	}); !errors.Is(err, mail.ErrMessageTooLarge) {
		t.Fatalf("second inline upload (>2x) err = %v, want ErrMessageTooLarge", err)
	}

	// Resize to 100px (2x = 200px >= 150px natural width -> no downscale, stays ~55 KB > 40 KB SMTP limit).
	draft, err = h.svc.UpdateDraft(t.Context(), h.workspaceID, h.userID, draft.ID, draft.ETag, mail.DraftParams{
		AccountID: h.accountID,
		To:        []mail.MailAddress{{Address: "bob@example.test"}},
		Subject:   "Big scheduled photo",
		BodyHTML:  `<p>Preview me</p><img src="` + att.ContentURL + `" width="100" alt="Dense">`,
	})
	if err != nil {
		t.Fatalf("UpdateDraft: %v", err)
	}

	// Schedule send for +1h -> queues with empty raw_message and renders Scheduled preview cleanly.
	deliverAt := h.clk.Now().UTC().Add(time.Hour)
	obx, created, err := h.svc.SendDraftAt(t.Context(), h.workspaceID, h.userID, draft.ID, draft.ETag, "", &deliverAt)
	if err != nil || !created {
		t.Fatalf("SendDraftAt = (%+v, %v, %v)", obx, created, err)
	}
	if gotLen := h.outboxRawLen(t, obx.ID); gotLen != 0 {
		t.Fatalf("scheduled outbox raw_message len = %d, want 0", gotLen)
	}
	schedPage, err := h.svc.ListScheduled(t.Context(), h.workspaceID, mail.ScheduledListParams{})
	if err != nil {
		t.Fatalf("ListScheduled: %v", err)
	}
	if len(schedPage.Items) != 1 || schedPage.Items[0].From == nil || schedPage.Items[0].From.Name != "Alice" ||
		len(schedPage.Items[0].Attachments) != 1 || !strings.Contains(schedPage.Items[0].BodyHTML, att.ContentURL) {
		t.Fatalf("Scheduled preview = %+v", schedPage.Items)
	}

	// Advance clock to deliver_at -> mail.send enforces exact smtp_max_message_bytes and fails into Outbox.
	h.clk.Advance(time.Hour + time.Second)
	h.waitJob(t, mail.KindSendMessage, jobs.StatusFailed)

	failedOutbox, err := h.svc.GetOutbox(t.Context(), h.workspaceID, obx.ID)
	if err != nil {
		t.Fatalf("GetOutbox(failed): %v", err)
	}
	if failedOutbox.Status != mail.OutboxFailed || !strings.Contains(failedOutbox.LastError, "larger than this account's mail server accepts") {
		t.Fatalf("failed outbox = %+v, want failed with message too large", failedOutbox)
	}
	if len(h.fake.SMTPMessages()) != 0 {
		t.Fatalf("SMTP received %d messages, want 0", len(h.fake.SMTPMessages()))
	}

	// Edit as draft (UndoSend) restores the draft with original full-resolution bytes intact.
	restored, err := h.svc.UndoSend(t.Context(), h.workspaceID, h.userID, obx.ID)
	if err != nil {
		t.Fatalf("UndoSend (Edit as draft): %v", err)
	}
	if len(restored.Attachments) != 1 || restored.Attachments[0].ID != att.ID || restored.Attachments[0].Width != 150 {
		t.Fatalf("restored draft attachments = %+v", restored.Attachments)
	}
	gotContent, err := h.svc.GetDraftAttachment(t.Context(), h.workspaceID, restored.ID, att.ID)
	if err != nil {
		t.Fatalf("GetDraftAttachment after Edit as draft: %v", err)
	}
	if !bytes.Equal(gotContent.Data, imgBytes) {
		t.Fatal("Edit as draft did not preserve untouched full-resolution inline image bytes")
	}
}

func TestDeferredInlineImagePOP3LocalSentSave(t *testing.T) {
	t.Parallel()
	h := newInlineOutboxHarness(t, fakemail.Options{}, "pop3", false, 0)

	draft, err := h.svc.CreateDraft(t.Context(), h.workspaceID, h.userID, mail.DraftParams{
		AccountID: h.accountID,
		To:        []mail.MailAddress{{Address: "bob@example.test"}},
		Subject:   "POP3 inline photo",
		BodyHTML:  "<p>Hi</p>",
	})
	if err != nil {
		t.Fatalf("CreateDraft: %v", err)
	}
	jpegRaw := encodeOutboxJPEGWithEXIF(t, makeOutboxTestImage(1200, 900, false), 95, 0)
	att, err := h.svc.UploadDraftAttachment(t.Context(), h.workspaceID, h.userID, draft.ID, mail.AttachmentUpload{
		Filename: "pic.jpg", ContentType: "image/jpeg", Inline: true, Data: jpegRaw,
	})
	if err != nil {
		t.Fatalf("UploadDraftAttachment: %v", err)
	}
	draft, err = h.svc.UpdateDraft(t.Context(), h.workspaceID, h.userID, draft.ID, draft.ETag, mail.DraftParams{
		AccountID: h.accountID,
		To:        []mail.MailAddress{{Address: "bob@example.test"}},
		Subject:   "POP3 inline photo",
		BodyHTML:  `<p>Hi</p><img src="` + att.ContentURL + `" width="240">`,
	})
	if err != nil {
		t.Fatalf("UpdateDraft: %v", err)
	}

	obx, _, err := h.svc.SendDraft(t.Context(), h.workspaceID, h.userID, draft.ID, draft.ETag, "")
	if err != nil {
		t.Fatalf("SendDraft: %v", err)
	}
	h.waitJob(t, mail.KindSendMessage, jobs.StatusSucceeded)

	gotObx, err := h.svc.GetOutbox(t.Context(), h.workspaceID, obx.ID)
	if err != nil {
		t.Fatalf("GetOutbox: %v", err)
	}
	if gotObx.Status != mail.OutboxSent || gotObx.SentCopy != mail.SentCopyAppended {
		t.Fatalf("POP3 outbox = %+v, want sent + appended", gotObx)
	}

	// Verify SMTP received downscaled 480x360 JPEG and POP3 local Sent folder holds the message.
	smtpMsgs := h.fake.SMTPMessages()
	if len(smtpMsgs) != 1 {
		t.Fatalf("SMTP received %d messages, want 1", len(smtpMsgs))
	}
	var jpgBody []byte
	for _, p := range parseAllMIMEParts(t, smtpMsgs[0].Data) {
		if p.contentType == "image/jpeg" {
			jpgBody = p.body
		}
	}
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(jpgBody))
	if err != nil || cfg.Width != 480 || cfg.Height != 360 {
		t.Fatalf("POP3 sent JPEG = (%+v, %v), want 480x360", cfg, err)
	}

	folders, err := h.svc.ListFolders(t.Context(), h.workspaceID, h.accountID)
	if err != nil {
		t.Fatalf("ListFolders: %v", err)
	}
	var sentFolderID string
	for _, f := range folders {
		if f.Role == mail.RoleSent {
			sentFolderID = f.ID
			break
		}
	}
	if sentFolderID == "" {
		t.Fatal("POP3 local Sent folder not created")
	}
	page, err := h.svc.ListMessages(t.Context(), h.workspaceID, mail.ListMessagesParams{FolderID: sentFolderID})
	if err != nil || len(page.Items) != 1 || page.Items[0].Subject != "POP3 inline photo" {
		t.Fatalf("POP3 local Sent messages = (%+v, %v), want 1 message", page.Items, err)
	}
}

func TestMCPOutboxBuildsRawMessageEagerly(t *testing.T) {
	t.Parallel()
	h := newInlineOutboxHarness(t, fakemail.Options{}, "imap", true, 0)

	obx, created, err := h.svc.StageMCPOutbox(t.Context(), mail.StageMCPOutboxInput{
		WorkspaceID: h.workspaceID,
		UserID:      h.userID,
		AccountID:   h.accountID,
		To:          []mail.MailAddress{{Address: "bob@example.test"}},
		Subject:     "MCP staged",
		BodyHTML:    "<p>Hello from MCP</p>",
		SourceKind:  mail.MCPSourceKindToken,
		SourceID:    "mct_1",
		SourceLabel: "CLI",
	})
	if err != nil || !created {
		t.Fatalf("StageMCPOutbox = (%+v, %v, %v)", obx, created, err)
	}
	if gotLen := h.outboxRawLen(t, obx.ID); gotLen == 0 {
		t.Fatal("MCP pending_approval mail_outbox.raw_message should be built eagerly, got empty")
	}
}
