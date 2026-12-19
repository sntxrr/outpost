package mail

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	stdhtml "html"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
	"github.com/emersion/go-message"
	gomail "github.com/emersion/go-message/mail"
	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// KindSyncDraft appends a saved draft to the provider's Drafts folder and
	// deletes the older remote version.
	KindSyncDraft = "mail.sync_draft"
	// KindCleanupDraft deletes discarded, moved, or sent remote drafts from the
	// provider's Drafts folder.
	KindCleanupDraft = "mail.cleanup_draft"

	// DraftSyncDebounce is how long a draft waits after an edit before syncing
	// to the provider's Drafts folder, so rapid autosaves coalesce into one
	// IMAP APPEND. Runs on the Instance clock.
	DraftSyncDebounce = 5 * time.Second
	// maxDraftSyncDelay caps trailing-edge debouncing so continuous typing
	// still flushes to the provider periodically.
	maxDraftSyncDelay = 30 * time.Second

	draftSyncMaxAttempts   = 6
	draftSyncTimeout       = 2 * time.Minute
	maxDraftSyncIterations = 5
)

type syncDraftPayload struct {
	DraftID string `json:"draft_id"`
}

type cleanupDraftPayload struct {
	AccountID string `json:"account_id"`
}

// DraftsViewParams filters and paginates GET /api/v1/mail/drafts/view.
type DraftsViewParams struct {
	AccountID string
	Cursor    string
	Limit     int
}

// MailDraftsViewItem is one row in the Drafts view: either a local Outpost
// draft (kind="draft", id="drf_...") or a remote draft in a provider's Drafts
// folder started on another device (kind="message", id="msg_...").
type MailDraftsViewItem struct {
	Kind      string        `json:"kind" enum:"draft,message"`
	ID        string        `json:"id"`
	AccountID string        `json:"account_id"`
	To        []MailAddress `json:"to"`
	Subject   string        `json:"subject"`
	Snippet   string        `json:"snippet"`
	Date      string        `json:"date"`
}

// MailDraftsViewPage is a keyset-paginated page of the Drafts view with total
// counts for both the current scope and each Mail Account.
type MailDraftsViewPage struct {
	pagination.Page[MailDraftsViewItem]
	TotalCount    int            `json:"total_count" doc:"Total unsent drafts in this view (or for the selected account)."`
	AccountCounts map[string]int `json:"account_counts,omitempty" doc:"Total unsent drafts per Mail Account in the authenticated Workspace."`
}

func draftSyncDedupeKey(draftID string) string      { return KindSyncDraft + ":" + draftID }
func draftCleanupDedupeKey(accountID string) string { return KindCleanupDraft + ":" + accountID }

func draftTextAndSnippet(bodyHTML string) (text, snippet string) {
	_, text = composeBody(bodyHTML)
	return text, makeSnippet(text)
}

// BuildDraftMessage turns a draft into RFC 5322 bytes suitable for IMAP APPEND
// to the user's own Drafts folder. Unlike BuildMessage (which builds outgoing
// mail for SMTP and Sent), it allows zero recipients, skips half-typed invalid
// addresses, and keeps the Bcc header inside the draft itself so another device
// or mail app can finish it.
func BuildDraftMessage(m OutgoingMessage) (BuiltMessage, error) {
	from, err := checkAddress(m.From)
	if err != nil {
		return BuiltMessage{}, err
	}
	filterAddrs := func(in []MailAddress) []MailAddress {
		out := make([]MailAddress, 0, len(in))
		for _, a := range in {
			if checked, err := checkAddress(a); err == nil {
				out = append(out, checked)
			}
		}
		return out
	}
	to := filterAddrs(m.To)
	cc := filterAddrs(m.Cc)
	bcc := filterAddrs(m.Bcc)

	subject := cleanHeaderText(m.Subject)
	if len(subject) > maxComposeSubject {
		subject = subject[:maxComposeSubject]
	}
	messageID := strings.Trim(strings.TrimSpace(m.MessageID), "<>")
	if messageID == "" || checkMsgID(messageID) != nil {
		messageID = newMessageID(from.Address)
	}

	var h gomail.Header
	h.SetDate(m.Date)
	h.SetAddressList("From", toGoAddresses([]MailAddress{from}))
	if replyTo, err := checkReplyTo(m.ReplyTo); err == nil && len(replyTo) > 0 {
		h.SetAddressList("Reply-To", toGoAddresses(replyTo))
	}
	if len(to) > 0 {
		h.SetAddressList("To", toGoAddresses(to))
	}
	if len(cc) > 0 {
		h.SetAddressList("Cc", toGoAddresses(cc))
	}
	// Bcc is kept ONLY inside the user's own Drafts folder copy; BuildMessage
	// never writes Bcc into sent mail or Sent copies.
	if len(bcc) > 0 {
		h.SetAddressList("Bcc", toGoAddresses(bcc))
	}
	h.SetSubject(subject)
	h.SetMessageID(messageID)
	if inReplyTo := strings.Trim(strings.TrimSpace(m.InReplyTo), "<>"); inReplyTo != "" && checkMsgID(inReplyTo) == nil {
		h.SetMsgIDList("In-Reply-To", []string{inReplyTo})
	}
	if len(m.References) > 0 {
		refs := make([]string, 0, len(m.References))
		for _, r := range m.References {
			r = strings.Trim(strings.TrimSpace(r), "<>")
			if checkMsgID(r) == nil {
				refs = append(refs, r)
			}
		}
		if len(refs) > 0 {
			h.SetMsgIDList("References", refs)
		}
	}
	h.Set("MIME-Version", "1.0")

	body, text, err := composeMIMEBody(m, from.Address)
	if err != nil {
		return BuiltMessage{}, err
	}
	raw, err := writeComposedMessage(h, body)
	if err != nil {
		return BuiltMessage{}, err
	}
	return BuiltMessage{Raw: raw, MessageID: messageID, Text: text}, nil
}

// composeEditorHTML cleans HTML from a remote draft against the composer's own
// allowlist (without inline styles or wrapper document) so it loads safely into
// the rich-text editor.
func composeEditorHTML(raw string) string {
	return composeEditorHTMLWithImages(raw, nil)
}

// composeEditorHTMLWithImages cleans HTML from a remote draft against the
// composer's allowlist, rewriting matched inline <img> references via
// resolveImage while preserving alt text and bounded pixel widths (from HTML
// width or inline style, ignoring percentages and out-of-range values).
// Unmatched images (external http(s):// URLs, data: SVGs, unknown or
// non-raster cid: parts) are dropped.
func composeEditorHTMLWithImages(raw string, resolveImage func(src string) (url string, ok bool)) string {
	root := &html.Node{Type: html.ElementNode, Data: "div", DataAtom: atom.Div}
	bodyCtx := &html.Node{Type: html.ElementNode, Data: "body", DataAtom: atom.Body}
	nodes, err := html.ParseFragment(strings.NewReader(raw), bodyCtx)
	if err == nil {
		for _, n := range nodes {
			copyComposeEditorNode(n, root, 0, resolveImage)
		}
	}
	var buf bytes.Buffer
	for c := root.FirstChild; c != nil; c = c.NextSibling {
		_ = html.Render(&buf, c)
	}
	return strings.TrimSpace(buf.String())
}

func copyComposeEditorNode(src, dst *html.Node, depth int, resolveImage func(src string) (string, bool)) {
	switch src.Type {
	case html.TextNode:
		dst.AppendChild(&html.Node{Type: html.TextNode, Data: src.Data})
		return
	case html.ElementNode:
	default:
		return
	}
	if depth >= composeMaxDepth || src.Namespace != "" {
		return
	}
	if src.DataAtom == atom.Img && resolveImage != nil {
		if imgURL, ok := resolveImage(strings.TrimSpace(htmlAttr(src, "src"))); ok {
			attrs := []html.Attribute{
				{Key: "src", Val: imgURL},
				{Key: "alt", Val: cleanHeaderText(htmlAttr(src, "alt"))},
			}
			if w, hasWidth := parseInlineImageWidth(src); hasWidth {
				attrs = append(attrs, html.Attribute{Key: "width", Val: strconv.Itoa(w)})
			}
			dst.AppendChild(&html.Node{Type: html.ElementNode, Data: "img", DataAtom: atom.Img, Attr: attrs})
		}
		return
	}
	if composeDropped[src.DataAtom] {
		return
	}
	target, kept := composeElements[src.DataAtom]
	var href string
	if kept && target == atom.A {
		href = strings.TrimSpace(htmlAttr(src, "href"))
		if !composeLinkPattern.MatchString(href) || strings.ContainsAny(href, "\x00\r\n") {
			kept = false
		}
	}
	if !kept {
		for c := src.FirstChild; c != nil; c = c.NextSibling {
			copyComposeEditorNode(c, dst, depth+1, resolveImage)
		}
		return
	}
	el := &html.Node{Type: html.ElementNode, Data: target.String(), DataAtom: target}
	if href != "" {
		el.Attr = append(el.Attr, html.Attribute{Key: "href", Val: href})
	}
	dst.AppendChild(el)
	for c := src.FirstChild; c != nil; c = c.NextSibling {
		copyComposeEditorNode(c, el, depth+1, resolveImage)
	}
}

type importedDraftPart struct {
	id          string
	inline      bool
	filename    string
	contentType string
	data        []byte
	meta        inlineImageMeta
}

func parseCIDRef(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if len(s) < 4 || !strings.EqualFold(s[:4], "cid:") {
		return "", false
	}
	rest := s[4:]
	if unescaped, err := url.PathUnescape(rest); err == nil {
		rest = unescaped
	}
	cid := trimAngleBrackets(strings.TrimSpace(rest))
	if cid == "" {
		return "", false
	}
	return strings.ToLower(cid), true
}

func collectReferencedCIDs(rawHTML string) map[string]bool {
	if strings.TrimSpace(rawHTML) == "" {
		return nil
	}
	bodyCtx := &html.Node{Type: html.ElementNode, Data: "body", DataAtom: atom.Body}
	nodes, err := html.ParseFragment(strings.NewReader(rawHTML), bodyCtx)
	if err != nil {
		return nil
	}
	refs := map[string]bool{}
	var walk func(n *html.Node, depth int)
	walk = func(n *html.Node, depth int) {
		if n.Type != html.ElementNode || depth >= composeMaxDepth || n.Namespace != "" {
			return
		}
		if n.DataAtom == atom.Img {
			if cidKey, ok := parseCIDRef(htmlAttr(n, "src")); ok {
				refs[cidKey] = true
			}
			return
		}
		if composeDropped[n.DataAtom] {
			return
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c, depth+1)
		}
	}
	for _, n := range nodes {
		walk(n, 0)
	}
	return refs
}

func defaultInlineImageFilename(contentType string) string {
	switch contentType {
	case "image/png":
		return "image.png"
	case "image/jpeg":
		return "image.jpg"
	case "image/gif":
		return "image.gif"
	case "image/webp":
		return "image.webp"
	default:
		return "image"
	}
}

// importRemoteDraftParts extracts bundled cid: raster images (image/png,
// image/jpeg, image/gif, image/webp) referenced by rawHTML and regular file
// attachments from a remote IMAP draft, enforcing maxDraftAttachments and the
// per-file upload limit.
func importRemoteDraftParts(raw []byte, rawHTML, draftID string, fileLimit int64) (parts []importedDraftPart, cidToURL map[string]string, err error) {
	referencedCIDs := collectReferencedCIDs(rawHTML)
	cidToURL = map[string]string{}
	seenCID := map[string]bool{}

	var importErr error
	walkMIMEParts(raw, func(ph gomail.PartHeader, r io.Reader) bool {
		var (
			h                  message.Header
			declaredCT         string
			rawFilename        string
			explicitAttachment bool
		)
		switch t := ph.(type) {
		case *gomail.InlineHeader:
			ct, params, _ := t.ContentType()
			ct = strings.ToLower(strings.TrimSpace(ct))
			disp, dispParams, _ := t.ContentDisposition()
			rawFilename = dispParams["filename"]
			if rawFilename == "" {
				rawFilename = params["name"]
			}
			// Keep non-text inline parts, explicit attachments, and named text/*
			// parts (e.g. Apple Mail / Thunderbird inline .txt/.csv/.ics files).
			isInlineMedia := !strings.HasPrefix(ct, "text/") || strings.EqualFold(disp, "attachment") || strings.TrimSpace(rawFilename) != ""
			if !isInlineMedia {
				return true
			}
			h = t.Header
			declaredCT = ct
			explicitAttachment = strings.EqualFold(disp, "attachment")
		case *gomail.AttachmentHeader:
			h = t.Header
			declaredCT, _, _ = t.ContentType()
			declaredCT = strings.ToLower(strings.TrimSpace(declaredCT))
			rawFilename, _ = t.Filename()
			explicitAttachment = true
		default:
			return true
		}

		cidKey := strings.ToLower(trimAngleBrackets(h.Get("Content-ID")))
		referencedAsCID := cidKey != "" && referencedCIDs[cidKey]

		// Determine if this part is a candidate to import at all before reading.
		if referencedAsCID {
			if seenCID[cidKey] {
				return true
			}
		} else if !explicitAttachment {
			// Skip unreferenced inline cid: resources (such as orphan related
			// parts) and unnamed non-text inline parts. Keep named inline parts
			// without a Content-ID (e.g. Apple Mail inline PDFs) as attachments.
			if cidKey != "" || strings.TrimSpace(rawFilename) == "" {
				return true
			}
		}

		data, readErr := io.ReadAll(io.LimitReader(r, fileLimit+1))
		if readErr != nil {
			importErr = readErr
			return false
		}
		if int64(len(data)) > fileLimit {
			importErr = ErrAttachmentTooLarge
			return false
		}
		if len(data) == 0 && referencedAsCID && !explicitAttachment {
			return true
		}

		sniffed := cleanAttachmentType(http.DetectContentType(data))
		if referencedAsCID {
			if composeImageTypes[sniffed] {
				if len(parts) >= maxDraftAttachments {
					importErr = fmt.Errorf("%w: a message can hold at most %d files", ErrInvalidDraft, maxDraftAttachments)
					return false
				}
				attID, idErr := id.New(id.PrefixMailAttachment)
				if idErr != nil {
					importErr = idErr
					return false
				}
				filename := strings.TrimSpace(rawFilename)
				if filename == "" {
					filename = defaultInlineImageFilename(sniffed)
				} else {
					filename = cleanAttachmentFilename(filename)
				}
				meta := inspectDraftImage(data, sniffed)
				parts = append(parts, importedDraftPart{
					id:          attID,
					inline:      true,
					filename:    filename,
					contentType: sniffed,
					data:        data,
					meta:        meta,
				})
				seenCID[cidKey] = true
				cidToURL[cidKey] = draftAttachmentURL(draftID, attID)
				return true
			}
			// Non-raster cid: part (e.g. SVG): never wire into <img src>; drop
			// unless it was explicitly marked Content-Disposition: attachment.
			if !explicitAttachment {
				return true
			}
		}

		// Regular file attachment.
		if len(parts) >= maxDraftAttachments {
			importErr = fmt.Errorf("%w: a message can hold at most %d files", ErrInvalidDraft, maxDraftAttachments)
			return false
		}
		attID, idErr := id.New(id.PrefixMailAttachment)
		if idErr != nil {
			importErr = idErr
			return false
		}
		filename := cleanAttachmentFilename(rawFilename)
		contentType := attachmentTypeFor(filename, declaredCT, data)
		var meta inlineImageMeta
		if composeImageTypes[sniffed] {
			meta = inspectDraftImage(data, sniffed)
		}
		parts = append(parts, importedDraftPart{
			id:          attID,
			inline:      false,
			filename:    filename,
			contentType: contentType,
			data:        data,
			meta:        meta,
		})
		return true
	})
	if importErr != nil {
		return nil, nil, importErr
	}
	return parts, cidToURL, nil
}

// plainTextToComposeHTML wraps a plain-text remote draft in safe <p> paragraphs
// so it opens cleanly in the rich-text editor.
func plainTextToComposeHTML(text string) string {
	text = normalizeTextBody(text)
	if strings.TrimSpace(text) == "" {
		return ""
	}
	paras := strings.Split(text, "\n\n")
	var b strings.Builder
	for _, p := range paras {
		escaped := stdhtml.EscapeString(p)
		escaped = strings.ReplaceAll(escaped, "\n", "<br>")
		b.WriteString("<p>")
		b.WriteString(escaped)
		b.WriteString("</p>")
	}
	return b.String()
}

// dialDraftIMAP is the single place where draft sync and remote-draft cleanup
// dial IMAP, passing WorkspaceID and AccountID on IMAPConnectConfig. It takes
// the account's command slot before it dials, and the returned cleanup gives
// the slot back after the connection is closed.
func (s *Service) dialDraftIMAP(ctx context.Context, acct sqlcgen.GetMailAccountForSyncRow) (*imapclient.Client, func(), error) {
	creds, err := s.AccountCredentials(ctx, acct.WorkspaceID, acct.UserID, acct.ID)
	if err != nil {
		return nil, nil, err
	}
	ctx, releaseSlot, err := s.acquireDialSlot(ctx, acct.WorkspaceID, acct.ID)
	if err != nil {
		return nil, nil, err
	}
	client, conn, err := s.DialIMAP(ctx, IMAPConnectConfig{
		WorkspaceID: acct.WorkspaceID,
		AccountID:   acct.ID,
		Host:        acct.ImapHost,
		Port:        int(acct.ImapPort),
		Security:    acct.ImapSecurity,
		Username:    acct.ImapUsername,
		Password:    creds.IMAPPassword,
	})
	if err != nil {
		releaseSlot()
		return nil, nil, err
	}
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	stopWatch := cancelConnOnDone(ctx, conn)
	if err := s.imapLogin(ctx, client, acct.ImapUsername, &creds); err != nil {
		stopWatch()
		_ = client.Close()
		releaseSlot()
		return nil, nil, s.loginFailed(ctx, acct.WorkspaceID, acct.ID, creds.sealed, err, acct.ImapSecurity == SecurityLocalBridge)
	}
	cleanup := func() {
		stopWatch()
		logoutAndCloseIMAP(client, conn, 5*time.Second)
		releaseSlot()
	}
	return client, cleanup, nil
}

// enqueueDraftSyncTx schedules (or pushes forward) the debounced provider-sync
// job for draftID on the Instance clock.
func (s *Service) enqueueDraftSyncTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, draftID string) error {
	if s.jobs == nil {
		return nil
	}
	now := s.clock.Now().UTC()
	runAt := now.Add(DraftSyncDebounce)
	payload, err := json.Marshal(syncDraftPayload{DraftID: draftID})
	if err != nil {
		return err
	}
	key := draftSyncDedupeKey(draftID)
	job, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: workspaceID,
		Pool:        jobs.PoolIO,
		Kind:        KindSyncDraft,
		DedupeKey:   key,
		Payload:     payload,
		MaxAttempts: draftSyncMaxAttempts,
		RunAt:       runAt,
	})
	if err != nil {
		return err
	}
	if job.Status == jobs.StatusQueued {
		target := runAt
		if maxAt := job.CreatedAt.Add(maxDraftSyncDelay); target.After(maxAt) {
			target = maxAt
		}
		if target.After(job.RunAt) {
			if err := s.jobs.DelayQueuedTx(ctx, q, workspaceID, key, target); err != nil {
				return err
			}
		}
	}
	return nil
}

// enqueueDraftCleanupTx schedules an immediate remote-draft cleanup job for
// accountID.
func (s *Service) enqueueDraftCleanupTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string) error {
	if s.jobs == nil || accountID == "" {
		return nil
	}
	payload, err := json.Marshal(cleanupDraftPayload{AccountID: accountID})
	if err != nil {
		return err
	}
	_, err = s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: workspaceID,
		Pool:        jobs.PoolIO,
		Kind:        KindCleanupDraft,
		DedupeKey:   draftCleanupDedupeKey(accountID),
		Payload:     payload,
		MaxAttempts: draftSyncMaxAttempts,
		RunAt:       s.clock.Now().UTC(),
	})
	return err
}

func (s *Service) enqueueRemoteDeleteTx(
	ctx context.Context, q *sqlcgen.Queries,
	workspaceID, accountID, folderName string, uidValidity, uid int64, messageID string,
) error {
	if accountID == "" || folderName == "" || (uid <= 0 && messageID == "") {
		return nil
	}
	// If the account was already removed, there is nothing left to clean up.
	if _, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: workspaceID, ID: accountID}); errors.Is(err, sql.ErrNoRows) {
		return nil
	} else if err != nil {
		return err
	}
	return q.EnqueueMailDraftRemoteDelete(ctx, sqlcgen.EnqueueMailDraftRemoteDeleteParams{
		WorkspaceID:     workspaceID,
		MailAccountID:   accountID,
		FolderName:      folderName,
		Uidvalidity:     uidValidity,
		Uid:             uid,
		MessageIDHeader: messageID,
		CreatedAt:       db.FormatTime(s.clock.Now().UTC()),
	})
}

func findDraftsFolderForAccount(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string) (sqlcgen.MailFolder, bool, error) {
	folders, err := q.ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
	})
	if err != nil {
		return sqlcgen.MailFolder{}, false, err
	}
	for _, f := range folders {
		if f.Role == RoleDrafts && f.Selectable {
			return f, true, nil
		}
	}
	return sqlcgen.MailFolder{}, false, nil
}

func draftSyncErrorIsPermanent(err error) bool {
	return errors.Is(err, ErrMailAuthFailed) ||
		errors.Is(err, ErrMailDestinationBlocked) ||
		errors.Is(err, ErrAccountNotFound) ||
		errors.Is(err, ErrInvalidAccount)
}

// runSyncDraftJob appends a draft's latest version to its account's provider
// Drafts folder and deletes the previous remote copy.
func (s *Service) runSyncDraftJob(ctx context.Context, rc jobs.RunContext) error {
	var payload syncDraftPayload
	if err := json.Unmarshal(rc.Job.Payload, &payload); err != nil || payload.DraftID == "" {
		return jobs.Permanent(errors.New("invalid mail sync_draft job payload"))
	}
	workspaceID := rc.Job.WorkspaceID

	attemptCtx, cancel := context.WithTimeout(ctx, draftSyncTimeout)
	defer cancel()

	var (
		client          *imapclient.Client
		closeClient     func()
		connectedAcctID string
	)
	resetConn := func() {
		if closeClient != nil {
			closeClient()
			closeClient = nil
			client = nil
			connectedAcctID = ""
		}
	}
	defer resetConn()

	// finishIfSettled ends the job in the same transaction that confirms the
	// draft needs nothing more. A save committed before it is seen here and the
	// loop goes round again; a save committed after it finds no active job and
	// queues a new one. Ending the job any other way could swallow a save made
	// while this job was running, because that save's enqueue is deduped onto it.
	finishIfSettled := func(settled func(sqlcgen.MailDraft) bool) (bool, error) {
		done := false
		err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			cur, err := q.GetMailDraft(ctx, sqlcgen.GetMailDraftParams{WorkspaceID: workspaceID, ID: payload.DraftID})
			switch {
			case errors.Is(err, sql.ErrNoRows):
				done = true // discarded or sent
			case err != nil:
				return err
			default:
				done = settled(cur)
			}
			if !done || rc.CompleteTx == nil {
				return nil
			}
			return rc.CompleteTx(ctx, q, nil)
		})
		return done, err
	}

	for iter := 0; iter < maxDraftSyncIterations; iter++ {
		draft, err := s.store.Queries().GetMailDraft(ctx, sqlcgen.GetMailDraftParams{
			WorkspaceID: workspaceID,
			ID:          payload.DraftID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			if done, err := finishIfSettled(func(sqlcgen.MailDraft) bool { return false }); err != nil || done {
				return err
			}
			continue // restored by Undo Send in the meantime
		}
		if err != nil {
			return err
		}

		acct, err := s.store.Queries().GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
			WorkspaceID: workspaceID,
			ID:          draft.MailAccountID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if acct.UserStatus != "active" {
			return jobs.Permanent(errors.New("mail draft sync: owner not active"))
		}

		// POP3 accounts and accounts without a synced Drafts folder keep drafts
		// locally only; if the draft moved here from an account that had a
		// remote copy, clean up the old account's copy.
		draftsFolder, hasDraftsFolder, err := findDraftsFolderForAccount(ctx, s.store.Queries(), workspaceID, acct.ID)
		if err != nil {
			return err
		}
		if acct.Protocol != protocolIMAP || !hasDraftsFolder {
			if draft.RemoteAccountID != "" && (draft.RemoteUid > 0 || draft.RemoteMessageID != "") {
				oldAcct := draft.RemoteAccountID
				if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
					if err := s.enqueueRemoteDeleteTx(ctx, q, workspaceID, draft.RemoteAccountID, draft.RemoteFolderName, draft.RemoteUidvalidity, draft.RemoteUid, draft.RemoteMessageID); err != nil {
						return err
					}
					if err := q.ClearMailDraftRemote(ctx, sqlcgen.ClearMailDraftRemoteParams{
						SyncedVersion: draft.Version, WorkspaceID: workspaceID, ID: draft.ID,
					}); err != nil {
						return err
					}
					return s.enqueueDraftCleanupTx(ctx, q, workspaceID, oldAcct)
				}); err != nil {
					return err
				}
			}
			// Local only: settled while the draft stays on this account with no
			// remote copy.
			if done, err := finishIfSettled(func(cur sqlcgen.MailDraft) bool {
				return cur.MailAccountID == acct.ID && cur.RemoteAccountID == ""
			}); err != nil || done {
				return err
			}
			continue
		}

		// Already up to date on this account and folder.
		upToDate := func(cur sqlcgen.MailDraft) bool {
			return cur.SyncedVersion >= cur.Version &&
				cur.MailAccountID == acct.ID &&
				cur.RemoteAccountID == acct.ID &&
				cur.RemoteFolderName == draftsFolder.ImapName
		}
		if upToDate(draft) {
			if done, err := finishIfSettled(upToDate); err != nil || done {
				return err
			}
			continue
		}

		// Persist a stable Message-ID for this draft version BEFORE touching
		// IMAP, so a retry after a dropped link finds the already-appended copy
		// instead of creating a duplicate.
		targetVersion := draft.Version
		msgID := draft.PendingSyncMessageID
		reusedPending := draft.PendingSyncVersion == targetVersion && msgID != ""
		if !reusedPending {
			msgID = newMessageID(acct.Email)
			var updatedRows int64
			if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				// A Message-ID left from an earlier version means that append
				// may have landed without being recorded (link dropped, job
				// stopped, or Undo Send brought the draft back). Queue that copy
				// for deletion so the new version does not leave it behind as a
				// second draft. Only one sync job runs per draft, so no append
				// under that ID is still in flight.
				cur, gerr := q.GetMailDraft(ctx, sqlcgen.GetMailDraftParams{WorkspaceID: workspaceID, ID: draft.ID})
				if errors.Is(gerr, sql.ErrNoRows) {
					return nil
				}
				if gerr != nil {
					return gerr
				}
				if cur.Version != targetVersion {
					return nil
				}
				if stale := cur.PendingSyncMessageID; stale != "" && stale != cur.RemoteMessageID {
					if err := s.enqueueRemoteDeleteTx(ctx, q, workspaceID, acct.ID, draftsFolder.ImapName, 0, 0, stale); err != nil {
						return err
					}
				}
				var perr error
				updatedRows, perr = q.SetMailDraftPendingSync(ctx, sqlcgen.SetMailDraftPendingSyncParams{
					PendingSyncVersion:   targetVersion,
					PendingSyncMessageID: msgID,
					WorkspaceID:          workspaceID,
					ID:                   draft.ID,
					Version:              targetVersion,
				})
				return perr
			}); err != nil {
				return err
			}
			if updatedRows == 0 {
				continue // version changed or draft disappeared; reload
			}
		}

		user, err := s.store.Queries().GetUserWithWorkspaceByID(ctx, acct.UserID)
		if err != nil {
			return err
		}
		draftRes := draftFromRow(draft)
		var refs []string
		_ = json.Unmarshal([]byte(draft.ReferencesJson), &refs)
		updatedAt, err := time.Parse(db.TimestampFormat, draft.UpdatedAt)
		if err != nil {
			updatedAt = s.clock.Now().UTC()
		}
		files, inline, err := outgoingPartsTx(ctx, s.store.Queries(), workspaceID, draft.ID)
		if err != nil {
			return err
		}
		// The files are read after the draft. Files change only with a save,
		// which bumps the version, so an unchanged version means they belong to
		// the draft read above and to its account. Otherwise start over, so a
		// file never goes to the account the draft just moved away from.
		if cur, err := s.store.Queries().GetMailDraft(ctx, sqlcgen.GetMailDraftParams{WorkspaceID: workspaceID, ID: draft.ID}); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			return err
		} else if cur.Version != targetVersion {
			continue
		}
		identity, err := sendingIdentityTx(ctx, s.store.Queries(), workspaceID, acct.ID, draft.IdentityID)
		if err != nil {
			return err
		}
		from, replyTo := senderFor(identity, user.DisplayName)
		built, err := BuildDraftMessage(OutgoingMessage{
			From:        from,
			ReplyTo:     replyTo,
			To:          draftRes.To,
			Cc:          draftRes.Cc,
			Bcc:         draftRes.Bcc,
			Subject:     draft.Subject,
			HTML:        draft.BodyHtml + draft.QuoteHtml,
			PlainText:   draft.PlainText,
			Text:        draftSendText(draft),
			Attachments: files,
			Inline:      inline,
			Date:        updatedAt,
			MessageID:   msgID,
			InReplyTo:   draft.InReplyTo,
			References:  refs,
		})
		if err != nil {
			return jobs.Permanent(err)
		}

		if client == nil || connectedAcctID != acct.ID {
			resetConn()
			client, closeClient, err = s.dialDraftIMAP(attemptCtx, acct)
			if err != nil {
				if draftSyncErrorIsPermanent(err) {
					return jobs.Permanent(err)
				}
				return err
			}
			connectedAcctID = acct.ID
		}

		newUV, newUID, err := appendDraftIdempotent(client, draftsFolder.ImapName, built.Raw, built.MessageID, updatedAt, reusedPending)
		if err != nil {
			resetConn()
			// The append may have landed even though its reply was lost. If the
			// draft was discarded or sent meanwhile, the retry will find nothing
			// to do and never look for that copy, so queue its removal now.
			if qerr := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				_, gerr := q.GetMailDraft(ctx, sqlcgen.GetMailDraftParams{WorkspaceID: workspaceID, ID: draft.ID})
				if !errors.Is(gerr, sql.ErrNoRows) {
					return gerr
				}
				if err := s.enqueueRemoteDeleteTx(ctx, q, workspaceID, acct.ID, draftsFolder.ImapName, 0, 0, built.MessageID); err != nil {
					return err
				}
				return s.enqueueDraftCleanupTx(ctx, q, workspaceID, acct.ID)
			}); qerr != nil {
				return errors.Join(err, qerr)
			}
			if draftSyncErrorIsPermanent(err) {
				return jobs.Permanent(err)
			}
			return err
		}

		// Record the new remote coordinates atomically and move any old remote
		// copy (or the just-appended one if the draft was discarded/sent while
		// APPEND was in flight) to mail_draft_remote_deletes.
		var cleanupOtherAcct string
		if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			cur, gerr := q.GetMailDraft(ctx, sqlcgen.GetMailDraftParams{WorkspaceID: workspaceID, ID: draft.ID})
			if errors.Is(gerr, sql.ErrNoRows) {
				// Draft was sent or discarded while APPEND was in flight.
				// If an unsent Outbox entry holds it (Undo Send / failed send),
				// attach this remote copy so Undo keeps it and Send cleans it up.
				if outbox, oerr := q.AttachRemoteDraftToUnsentOutbox(ctx, sqlcgen.AttachRemoteDraftToUnsentOutboxParams{
					RemoteDraftAccountID:   acct.ID,
					RemoteDraftFolder:      draftsFolder.ImapName,
					RemoteDraftUidvalidity: newUV,
					RemoteDraftUid:         newUID,
					RemoteDraftMessageID:   built.MessageID,
					WorkspaceID:            workspaceID,
					DraftID:                draft.ID,
				}); oerr == nil {
					_ = outbox
					// Queue old remote copy for deletion if different from new.
					if draft.RemoteAccountID != "" && (draft.RemoteAccountID != acct.ID || draft.RemoteFolderName != draftsFolder.ImapName || draft.RemoteUidvalidity != newUV || draft.RemoteUid != newUID) {
						if err := s.enqueueRemoteDeleteTx(ctx, q, workspaceID, draft.RemoteAccountID, draft.RemoteFolderName, draft.RemoteUidvalidity, draft.RemoteUid, draft.RemoteMessageID); err != nil {
							return err
						}
						if draft.RemoteAccountID != acct.ID {
							cleanupOtherAcct = draft.RemoteAccountID
						}
					}
					return nil
				} else if !errors.Is(oerr, sql.ErrNoRows) {
					return oerr
				}
				// Discarded or already sent: delete the copy we just appended.
				return s.enqueueRemoteDeleteTx(ctx, q, workspaceID, acct.ID, draftsFolder.ImapName, newUV, newUID, built.MessageID)
			}
			if gerr != nil {
				return gerr
			}

			// Queue the previous remote copy for deletion if it is distinct.
			if cur.RemoteAccountID != "" && (cur.RemoteUid > 0 || cur.RemoteMessageID != "") &&
				(cur.RemoteAccountID != acct.ID || cur.RemoteFolderName != draftsFolder.ImapName || cur.RemoteUidvalidity != newUV || cur.RemoteUid != newUID) {
				if err := s.enqueueRemoteDeleteTx(ctx, q, workspaceID, cur.RemoteAccountID, cur.RemoteFolderName, cur.RemoteUidvalidity, cur.RemoteUid, cur.RemoteMessageID); err != nil {
					return err
				}
				if cur.RemoteAccountID != acct.ID {
					cleanupOtherAcct = cur.RemoteAccountID
				}
			}

			_, uerr := q.RecordMailDraftSynced(ctx, sqlcgen.RecordMailDraftSyncedParams{
				SyncedVersion:     targetVersion,
				RemoteAccountID:   acct.ID,
				RemoteFolderName:  draftsFolder.ImapName,
				RemoteUidvalidity: newUV,
				RemoteUid:         newUID,
				RemoteMessageID:   built.MessageID,
				WorkspaceID:       workspaceID,
				ID:                cur.ID,
			})
			if uerr != nil {
				return uerr
			}
			if err := syncThreadDraftBumpTx(ctx, q, workspaceID, cur.ThreadID); err != nil {
				return err
			}
			if cleanupOtherAcct != "" {
				if err := s.enqueueDraftCleanupTx(ctx, q, workspaceID, cleanupOtherAcct); err != nil {
					return err
				}
			}
			return nil
		}); err != nil {
			return err
		}

		// Delete queued old copies on THIS account right away on the open IMAP
		// connection; if that fails transiently, queue KindCleanupDraft so the
		// old copy still gets cleaned up without re-appending.
		if err := s.processRemoteDeletesOnConn(ctx, client, workspaceID, acct.ID); err != nil {
			resetConn()
			_ = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				return s.enqueueDraftCleanupTx(ctx, q, workspaceID, acct.ID)
			})
		}

		// Go round again: the next pass either finds the draft settled and ends
		// the job, or appends the version saved while this one was in flight.
	}

	// The draft kept changing faster than it could be appended. Hand off to a
	// fresh debounced job: end this one first so the new enqueue is not deduped
	// onto it.
	if rc.CompleteTx == nil {
		return nil
	}
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := rc.CompleteTx(ctx, q, nil); err != nil {
			return err
		}
		return s.enqueueDraftSyncTx(ctx, q, workspaceID, payload.DraftID)
	})
}

// appendDraftIdempotent appends raw to mailbox with (\Draft \Seen) and returns
// its (uidvalidity, uid). When checkExisting is true (a retry), it searches for
// messageID first so a retried append never creates a duplicate draft. When the
// server lacks UIDPLUS (AppendData.UID == 0), it falls back to UID SEARCH +
// ENVELOPE verification to discover the assigned UID.
func appendDraftIdempotent(
	client *imapclient.Client,
	mailbox string,
	raw []byte,
	messageID string,
	when time.Time,
	checkExisting bool,
) (uidValidity, uid int64, err error) {
	if checkExisting && messageID != "" {
		uv, foundUIDs, serr := findRemoteUIDsByMessageID(client, mailbox, messageID)
		if serr != nil {
			// Appending without knowing whether the earlier try landed could
			// leave two copies; retry the job instead.
			return 0, 0, serr
		}
		if len(foundUIDs) > 0 {
			return uv, int64(foundUIDs[len(foundUIDs)-1]), nil
		}
	}

	cmd := client.Append(mailbox, int64(len(raw)), &imap.AppendOptions{
		Flags: []imap.Flag{imap.FlagDraft, imap.FlagSeen},
		Time:  when,
	})
	if _, err := bytes.NewReader(raw).WriteTo(cmd); err != nil {
		_ = cmd.Close()
		return 0, 0, fmt.Errorf("write draft append %s: %w", mailbox, err)
	}
	if err := cmd.Close(); err != nil {
		return 0, 0, fmt.Errorf("close draft append %s: %w", mailbox, err)
	}
	data, err := cmd.Wait()
	if err != nil {
		return 0, 0, fmt.Errorf("append draft to %s: %w", mailbox, err)
	}
	if data != nil && data.UID > 0 {
		uv := int64(data.UIDValidity)
		if uv == 0 {
			if sel, serr := client.Select(mailbox, &imap.SelectOptions{ReadOnly: true}).Wait(); serr == nil {
				uv = int64(sel.UIDValidity)
			}
		}
		return uv, int64(data.UID), nil
	}

	// Server lacks UIDPLUS (no APPENDUID): SELECT the Drafts folder and find
	// our message by exact Message-ID verification.
	uv, foundUIDs, err := findRemoteUIDsByMessageID(client, mailbox, messageID)
	if err != nil {
		return 0, 0, err
	}
	if len(foundUIDs) == 0 {
		return uv, 0, nil
	}
	return uv, int64(foundUIDs[len(foundUIDs)-1]), nil
}

// findRemoteUIDsByMessageID selects mailbox, searches by Header Message-ID, and
// fetches ENVELOPE to confirm exact Message-ID equality so substring matches
// never touch another message.
func findRemoteUIDsByMessageID(client *imapclient.Client, mailbox, messageID string) (int64, []imap.UID, error) {
	sel, err := client.Select(mailbox, nil).Wait()
	if err != nil {
		return 0, nil, fmt.Errorf("select %s: %w", mailbox, err)
	}
	uv := int64(sel.UIDValidity)
	if messageID == "" || sel.NumMessages == 0 {
		return uv, nil, nil
	}
	searchData, err := client.UIDSearch(&imap.SearchCriteria{
		Header: []imap.SearchCriteriaHeaderField{{Key: "Message-ID", Value: "<" + messageID + ">"}},
	}, nil).Wait()
	if err != nil {
		return uv, nil, fmt.Errorf("search %s: %w", mailbox, err)
	}
	candidates := searchData.AllUIDs()
	if len(candidates) == 0 {
		return uv, nil, nil
	}
	var set imap.UIDSet
	for _, u := range candidates {
		set.AddNum(u)
	}
	msgs, err := collectFetchSafe(client, client.Fetch(set, &imap.FetchOptions{UID: true, Envelope: true}))
	if err != nil {
		return uv, nil, fmt.Errorf("fetch envelope %s: %w", mailbox, err)
	}
	var exact []imap.UID
	for _, m := range msgs {
		if m.Envelope != nil && trimAngleBrackets(m.Envelope.MessageID) == messageID {
			exact = append(exact, m.UID)
		}
	}
	return uv, exact, nil
}

// runCleanupDraftJob removes queued remote-draft deletes for one account.
func (s *Service) runCleanupDraftJob(ctx context.Context, rc jobs.RunContext) error {
	var payload cleanupDraftPayload
	if err := json.Unmarshal(rc.Job.Payload, &payload); err != nil || payload.AccountID == "" {
		return jobs.Permanent(errors.New("invalid mail cleanup_draft job payload"))
	}
	attemptCtx, cancel := context.WithTimeout(ctx, draftSyncTimeout)
	defer cancel()

	var complete func(context.Context, *sqlcgen.Queries) error
	if rc.CompleteTx != nil {
		complete = func(ctx context.Context, q *sqlcgen.Queries) error { return rc.CompleteTx(ctx, q, nil) }
	}
	if err := s.cleanupRemoteDraftsForAccount(attemptCtx, rc.Job.WorkspaceID, payload.AccountID, complete); err != nil {
		if draftSyncErrorIsPermanent(err) {
			return jobs.Permanent(err)
		}
		return err
	}
	return nil
}

// cleanupRemoteDraftsForAccount connects to accountID once and removes all
// queued mail_draft_remote_deletes entries for it. It keeps going until the
// queue is empty, and complete (when set) ends the job in the same transaction
// that sees it empty: a delete queued while this runs has its cleanup enqueue
// deduped onto this job, so ending any earlier could strand it.
func (s *Service) cleanupRemoteDraftsForAccount(ctx context.Context, workspaceID, accountID string, complete func(context.Context, *sqlcgen.Queries) error) error {
	var (
		client  *imapclient.Client
		closeFn func()
		acct    sqlcgen.GetMailAccountForSyncRow
		loaded  bool
	)
	defer func() {
		if closeFn != nil {
			closeFn()
		}
	}()
	for iter := 0; iter < maxDraftSyncIterations; iter++ {
		var pending []sqlcgen.MailDraftRemoteDelete
		if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			pending, err = q.ListMailDraftRemoteDeletesForAccount(ctx, sqlcgen.ListMailDraftRemoteDeletesForAccountParams{
				WorkspaceID:   workspaceID,
				MailAccountID: accountID,
			})
			if err != nil || len(pending) > 0 || complete == nil {
				return err
			}
			return complete(ctx, q)
		}); err != nil {
			return err
		}
		if len(pending) == 0 {
			return nil
		}
		if !loaded {
			var err error
			acct, err = s.store.Queries().GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
				WorkspaceID: workspaceID,
				ID:          accountID,
			})
			if errors.Is(err, sql.ErrNoRows) {
				return nil // account removed; its queue went with it
			}
			if err != nil {
				return err
			}
			if acct.UserStatus != "active" {
				return ErrUnauthenticated
			}
			loaded = true
		}
		if acct.Protocol != protocolIMAP {
			if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				for _, item := range pending {
					if err := q.DeleteMailDraftRemoteDelete(ctx, sqlcgen.DeleteMailDraftRemoteDeleteParams{WorkspaceID: workspaceID, ID: item.ID}); err != nil {
						return err
					}
				}
				return nil
			}); err != nil {
				return err
			}
			continue
		}
		if client == nil {
			var err error
			client, closeFn, err = s.dialDraftIMAP(ctx, acct)
			if err != nil {
				return err
			}
		}
		if err := s.processRemoteDeletesOnConn(ctx, client, workspaceID, accountID); err != nil {
			return err
		}
	}
	return errors.New("mail draft cleanup: deletes kept arriving; retrying")
}

// processRemoteDeletesOnConn executes every pending remote delete for accountID
// on an already-authenticated IMAP connection.
func (s *Service) processRemoteDeletesOnConn(ctx context.Context, client *imapclient.Client, workspaceID, accountID string) error {
	pending, err := s.store.Queries().ListMailDraftRemoteDeletesForAccount(ctx, sqlcgen.ListMailDraftRemoteDeletesForAccountParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
	})
	if err != nil || len(pending) == 0 {
		return err
	}
	hasUIDPlus := client.Caps().Has(imap.CapUIDPlus) || client.Caps().Has(imap.CapIMAP4rev2)
	for _, item := range pending {
		if err := deleteRemoteDraftOnConn(client, item, hasUIDPlus); err != nil {
			return err
		}
		if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := q.DeleteMailDraftRemoteDelete(ctx, sqlcgen.DeleteMailDraftRemoteDeleteParams{
				WorkspaceID: workspaceID,
				ID:          item.ID,
			}); err != nil {
				return err
			}
			return q.DeleteCachedDraftMessage(ctx, sqlcgen.DeleteCachedDraftMessageParams{
				WorkspaceID:     workspaceID,
				MailAccountID:   accountID,
				FolderName:      item.FolderName,
				Uidvalidity:     item.Uidvalidity,
				Uid:             item.Uid,
				MessageIDHeader: item.MessageIDHeader,
			})
		}); err != nil {
			return err
		}
	}
	return nil
}

// deleteRemoteDraftOnConn safely deletes one remote draft on IMAP:
//   - If UIDVALIDITY matches and UID > 0, it deletes that exact UID (RFC 3501
//     guarantees UIDs are unique within a UIDVALIDITY).
//   - If UID == 0 or UIDVALIDITY changed, it NEVER deletes by UID; instead it
//     searches by Message-ID and verifies ENVELOPE equality before deleting.
//   - Uses UID EXPUNGE when UIDPLUS is supported. Otherwise it runs plain
//     EXPUNGE only when no other message in the folder is flagged \Deleted.
func deleteRemoteDraftOnConn(client *imapclient.Client, item sqlcgen.MailDraftRemoteDelete, hasUIDPlus bool) error {
	sel, err := client.Select(item.FolderName, nil).Wait()
	if err != nil {
		var imapErr *imap.Error
		if errors.As(err, &imapErr) && imapErr.Type == imap.StatusResponseTypeNo {
			// Mailbox no longer exists on server: draft is already gone.
			return nil
		}
		return fmt.Errorf("select %s for draft delete: %w", item.FolderName, err)
	}
	if sel.NumMessages == 0 {
		return nil
	}

	var targetUIDs []imap.UID
	if item.Uid > 0 && item.Uidvalidity > 0 && int64(sel.UIDValidity) == item.Uidvalidity {
		targetUIDs = []imap.UID{imap.UID(item.Uid)}
	} else if item.MessageIDHeader != "" {
		_, exact, err := findRemoteUIDsByMessageID(client, item.FolderName, item.MessageIDHeader)
		if err != nil {
			return err
		}
		targetUIDs = exact
	}
	if len(targetUIDs) == 0 {
		return nil
	}

	var uidSet imap.UIDSet
	for _, u := range targetUIDs {
		uidSet.AddNum(u)
	}
	if err := client.Store(uidSet, &imap.StoreFlags{
		Op:     imap.StoreFlagsAdd,
		Silent: true,
		Flags:  []imap.Flag{imap.FlagDeleted},
	}, nil).Close(); err != nil {
		return fmt.Errorf("mark draft deleted in %s: %w", item.FolderName, err)
	}
	if hasUIDPlus {
		if err := client.UIDExpunge(uidSet).Close(); err != nil {
			return fmt.Errorf("uid expunge draft in %s: %w", item.FolderName, err)
		}
		return nil
	}
	// Without UIDPLUS, EXPUNGE removes every \Deleted message in the folder,
	// including ones another mail app flagged and still means to keep or undo.
	// Expunge only when every flagged message is ours; otherwise leave ours
	// flagged \Deleted for whichever mail app expunges the folder next.
	flagged, err := client.UIDSearch(&imap.SearchCriteria{Flag: []imap.Flag{imap.FlagDeleted}}, nil).Wait()
	if err != nil {
		return fmt.Errorf("search deleted in %s: %w", item.FolderName, err)
	}
	for _, u := range flagged.AllUIDs() {
		if !uidSet.Contains(u) {
			return nil
		}
	}
	if err := client.Expunge().Close(); err != nil {
		return fmt.Errorf("expunge draft in %s: %w", item.FolderName, err)
	}
	return nil
}

// OpenRemoteDraft promotes a synced remote draft (msg_...) into an Outpost
// draft (drf_...) linked to its IMAP coordinates so it can be edited, synced,
// or sent in the composer. Calling it twice for the same remote draft is
// idempotent and never creates a second draft.
func (s *Service) OpenRemoteDraft(ctx context.Context, workspaceID, userID, messageID string) (MailDraftResource, error) {
	if !id.IsValid(id.PrefixMessage, messageID) {
		return MailDraftResource{}, ErrMessageNotFound
	}
	// Load the message and ensure its raw MIME body is present (even if older
	// than the local-copy window).
	msg, raw, err := s.messageRow(ctx, workspaceID, messageID)
	if err != nil {
		return MailDraftResource{}, err
	}
	folder, err := s.store.Queries().GetMailFolder(ctx, sqlcgen.GetMailFolderParams{
		WorkspaceID: workspaceID,
		ID:          msg.FolderID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return MailDraftResource{}, ErrMessageNotFound
	}
	if err != nil {
		return MailDraftResource{}, err
	}
	if folder.Role != RoleDrafts && msg.IsDraft == 0 {
		return MailDraftResource{}, fmt.Errorf("%w: only drafts can be opened in the composer", ErrInvalidDraft)
	}

	parsed, _ := ParseMIME(raw)
	toList := pickAddresses(parsed.To, decodeAddressList(msg.ToJson))
	ccList := pickAddresses(parsed.Cc, decodeAddressList(msg.CcJson))
	bccList := pickAddresses(parsed.Bcc, decodeAddressList(msg.BccJson))
	subject := firstNonEmpty(parsed.Subject, msg.Subject)
	inReplyTo := firstNonEmpty(parsed.InReplyTo, msg.InReplyTo)
	refs := parsed.References
	if len(refs) == 0 {
		_ = json.Unmarshal([]byte(msg.ReferencesJson), &refs)
	}
	if refs == nil {
		refs = []string{}
	}
	refsJSON, err := json.Marshal(refs)
	if err != nil {
		return MailDraftResource{}, err
	}

	draftID, err := id.New(id.PrefixMailDraft)
	if err != nil {
		return MailDraftResource{}, err
	}
	rawHTML, hasHTML := findHTMLBody(raw)
	importedParts, cidToURL, err := importRemoteDraftParts(raw, rawHTML, draftID, s.MaxSimpleUploadBytes())
	if err != nil {
		return MailDraftResource{}, err
	}

	var bodyHTML string
	if hasHTML {
		bodyHTML = composeEditorHTMLWithImages(rawHTML, func(src string) (string, bool) {
			cidKey, ok := parseCIDRef(src)
			if !ok {
				return "", false
			}
			u, found := cidToURL[cidKey]
			return u, found
		})
	}
	if bodyHTML == "" {
		bodyHTML = plainTextToComposeHTML(firstNonEmpty(parsed.TextBody, msg.TextBody))
	}
	bodyText, snippet := draftTextAndSnippet(bodyHTML)

	var (
		out     MailDraftResource
		changes []wsync.Change
	)
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		// Idempotent: if another tab already opened this remote draft, return it.
		if msg.Uid > 0 {
			if existing, ferr := q.FindMailDraftByRemoteUID(ctx, sqlcgen.FindMailDraftByRemoteUIDParams{
				WorkspaceID:       workspaceID,
				RemoteAccountID:   msg.MailAccountID,
				RemoteFolderName:  folder.ImapName,
				RemoteUidvalidity: msg.Uidvalidity,
				RemoteUid:         msg.Uid,
			}); ferr == nil {
				out, err = withAttachmentsTx(ctx, q, workspaceID, draftFromRow(existing))
				return err
			} else if !errors.Is(ferr, sql.ErrNoRows) {
				return ferr
			}
		}

		parentMsgID, threadID := "", ""
		sourceKind := ""
		if inReplyTo != "" || len(refs) > 0 {
			if parentMsgID, threadID, err = resolveDraftThreadByHeadersTx(ctx, q, workspaceID, msg.MailAccountID, msg.ID, inReplyTo, refs); err != nil {
				return err
			}
			if threadID == "" && msg.ThreadID != "" {
				if threadID, err = resolveThreadAliasTx(ctx, q, workspaceID, msg.ThreadID); err != nil {
					return err
				}
			}
			if parentMsgID != "" {
				sourceKind = ReplyKindReply
			}
		}

		nowStr := db.FormatTime(s.clock.Now().UTC())
		createdAt := msg.ReceivedAt
		if createdAt == "" {
			createdAt = nowStr
		}
		row, err := q.CreateMailDraftFromRemote(ctx, sqlcgen.CreateMailDraftFromRemoteParams{
			ID:                draftID,
			WorkspaceID:       workspaceID,
			MailAccountID:     msg.MailAccountID,
			ToJson:            encodeAddressList(toList),
			CcJson:            encodeAddressList(ccList),
			BccJson:           encodeAddressList(bccList),
			Subject:           subject,
			BodyHtml:          bodyHTML,
			BodyText:          bodyText,
			Snippet:           snippet,
			InReplyTo:         inReplyTo,
			ReferencesJson:    string(refsJSON),
			SourceMessageID:   parentMsgID,
			SourceKind:        sourceKind,
			ThreadID:          threadID,
			RemoteAccountID:   msg.MailAccountID,
			RemoteFolderName:  folder.ImapName,
			RemoteUidvalidity: msg.Uidvalidity,
			RemoteUid:         msg.Uid,
			RemoteMessageID:   firstNonEmpty(parsed.MessageID, msg.MessageIDHeader),
			CreatedAt:         createdAt,
			// Preserve the remote draft's original timestamp on adoption so merely
			// opening a remote draft without editing does not bump its thread.
			UpdatedAt:         createdAt,
		})
		if err != nil {
			return err
		}
		for i, part := range importedParts {
			if _, err := q.CreateMailDraftAttachment(ctx, sqlcgen.CreateMailDraftAttachmentParams{
				ID:          part.id,
				WorkspaceID: workspaceID,
				DraftID:     row.ID,
				Position:    int64(i),
				Attached:    true,
				Inline:      part.inline,
				Filename:    part.filename,
				ContentType: part.contentType,
				SizeBytes:   int64(len(part.data)),
				Width:       int64(part.meta.Width),
				Height:      int64(part.meta.Height),
				Animated:    part.meta.Animated,
				Data:        part.data,
				CreatedAt:   nowStr,
			}); err != nil {
				return err
			}
		}
		// Remove the cached mail_messages row so the draft now lives solely in
		// mail_drafts and never shows twice in Drafts or search.
		if err := q.DeleteMailMessageByID(ctx, sqlcgen.DeleteMailMessageByIDParams{
			WorkspaceID: workspaceID,
			ID:          msg.ID,
		}); err != nil {
			return err
		}
		if err := q.RefreshMailFolderCounts(ctx, sqlcgen.RefreshMailFolderCountsParams{
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          folder.ID,
		}); err != nil {
			return err
		}
		if err := syncThreadsDraftBumpTx(ctx, q, workspaceID, []string{row.ThreadID, msg.ThreadID}); err != nil {
			return err
		}
		if out, err = withAttachmentsTx(ctx, q, workspaceID, draftFromRow(row)); err != nil {
			return err
		}
		draftCh, err := s.appendDraftChangeTx(ctx, q, workspaceID, row.ID, row.ThreadID, out.ETag, wsync.OpUpsert)
		if err != nil {
			return err
		}
		msgCh, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  workspaceID,
			Pillar:       "mail",
			ResourceType: "mail_message",
			ResourceID:   msg.ID,
			ParentID:     folder.ID,
			Op:           wsync.OpDelete,
		})
		if err != nil {
			return err
		}
		changes = []wsync.Change{draftCh, msgCh}
		return nil
	})
	if err != nil {
		return MailDraftResource{}, err
	}
	s.notifyChanges(changes)
	return out, nil
}

// unownedRemoteDraftWhere filters mail_messages rows (aliased as m, joined with
// mail_folders aliased as f) to exclude remote copies owned by mail_drafts,
// unsent mail_outbox entries, or pending mail_draft_remote_deletes. Shared by
// ListDraftsView, GetConversation.drafts, and listThreadDraftSummariesTx so an
// Outpost draft never shows twice or lingers during Undo Send.
// Keep in sync with GetMailThreadLatestDraftAt in internal/db/queries/mail_threads.sql
// and the backfill CTE in internal/db/migrations/00098_mail_thread_drafts_bump.sql.
const unownedRemoteDraftWhere = `
      AND NOT EXISTS (
          SELECT 1 FROM mail_drafts d
          WHERE d.workspace_id = m.workspace_id
            AND (
                (d.remote_account_id = m.mail_account_id AND d.remote_folder_name = f.imap_name AND d.remote_uid > 0 AND d.remote_uidvalidity = m.uidvalidity AND d.remote_uid = m.uid)
                OR (m.message_id_header <> '' AND d.remote_account_id = m.mail_account_id AND d.remote_message_id = m.message_id_header AND (d.remote_uid = 0 OR d.remote_uidvalidity <> m.uidvalidity))
                OR (m.message_id_header <> '' AND d.mail_account_id = m.mail_account_id AND d.pending_sync_message_id = m.message_id_header)
            )
      )
      AND NOT EXISTS (
          SELECT 1 FROM mail_outbox o
          WHERE o.workspace_id = m.workspace_id
            AND o.status NOT IN ('sent', 'pending_approval')
            AND (
                (o.remote_draft_account_id = m.mail_account_id AND o.remote_draft_folder = f.imap_name AND o.remote_draft_uid > 0 AND o.remote_draft_uidvalidity = m.uidvalidity AND o.remote_draft_uid = m.uid)
                OR (m.message_id_header <> '' AND o.remote_draft_account_id = m.mail_account_id AND o.remote_draft_message_id = m.message_id_header AND (o.remote_draft_uid = 0 OR o.remote_draft_uidvalidity <> m.uidvalidity))
                OR (m.message_id_header <> '' AND o.mail_account_id = m.mail_account_id AND o.remote_draft_pending_message_id = m.message_id_header)
            )
      )
      AND NOT EXISTS (
          SELECT 1 FROM mail_draft_remote_deletes rd
          WHERE rd.workspace_id = m.workspace_id
            AND rd.mail_account_id = m.mail_account_id
            AND rd.folder_name = f.imap_name
            AND (
                (rd.uid > 0 AND rd.uidvalidity = m.uidvalidity AND rd.uid = m.uid)
                OR (m.message_id_header <> '' AND rd.message_id_header = m.message_id_header)
            )
      )`

// ListDraftsView returns Outpost's drafts merged with remote drafts synced into
// each account's Drafts folder (without duplicates), newest first, with a total
// count and per-account counts.
func (s *Service) ListDraftsView(ctx context.Context, workspaceID string, params DraftsViewParams) (MailDraftsViewPage, error) {
	normLimit, err := pagination.NormalizeLimit(params.Limit)
	if err != nil {
		return MailDraftsViewPage{}, fmt.Errorf("%w: %v", ErrInvalidMessage, err)
	}
	accountID := strings.TrimSpace(params.AccountID)
	if accountID != "" {
		if _, err := s.GetAccount(ctx, workspaceID, accountID); err != nil {
			return MailDraftsViewPage{}, err
		}
	}
	beforeAt, beforeID := firstPageReceivedAt, firstPageID
	if cur := strings.TrimSpace(params.Cursor); cur != "" {
		c, err := pagination.DecodeCursor(cur)
		if err != nil || (!id.IsValid(id.PrefixMailDraft, c.ID) && !id.IsValid(id.PrefixMessage, c.ID)) {
			return MailDraftsViewPage{}, fmt.Errorf("%w: invalid pagination cursor", ErrInvalidMessage)
		}
		beforeAt, beforeID = c.Timestamp, c.ID
	}

	// CTE unifying local drafts and unowned remote messages in Drafts folders.
	const draftsUnionCTE = `
WITH all_drafts (kind, id, account_id, to_json, subject, snippet, sort_at) AS (
    SELECT 'draft', d.id, d.mail_account_id, d.to_json, d.subject, d.snippet, d.updated_at
    FROM mail_drafts d
    WHERE d.workspace_id = ?
    UNION ALL
    SELECT 'message', m.id, m.mail_account_id, m.to_json, m.subject, m.snippet, m.received_at
    FROM mail_messages m
    JOIN mail_folders f ON f.id = m.folder_id AND f.workspace_id = m.workspace_id
    WHERE m.workspace_id = ?
      AND f.role = 'drafts'` + unownedRemoteDraftWhere + `
)`

	out := MailDraftsViewPage{
		Page:          pagination.Page[MailDraftsViewItem]{Items: []MailDraftsViewItem{}},
		AccountCounts: map[string]int{},
	}
	err = s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		countRows, err := tx.QueryContext(ctx, draftsUnionCTE+`
SELECT account_id, count(*) FROM all_drafts GROUP BY account_id`, workspaceID, workspaceID)
		if err != nil {
			return fmt.Errorf("count drafts view: %w", err)
		}
		for countRows.Next() {
			var acctID string
			var cnt int
			if err := countRows.Scan(&acctID, &cnt); err != nil {
				countRows.Close()
				return err
			}
			out.AccountCounts[acctID] = cnt
			if accountID == "" || accountID == acctID {
				out.TotalCount += cnt
			}
		}
		if err := countRows.Close(); err != nil {
			return err
		}
		if err := countRows.Err(); err != nil {
			return err
		}

		pageSQL := draftsUnionCTE + `
SELECT kind, id, account_id, to_json, subject, snippet, sort_at
FROM all_drafts
WHERE (? = '' OR account_id = ?)
  AND (sort_at, id) < (?, ?)
ORDER BY sort_at DESC, id DESC
LIMIT ?`
		rows, err := tx.QueryContext(ctx, pageSQL, workspaceID, workspaceID, accountID, accountID, beforeAt, beforeID, normLimit+1)
		if err != nil {
			return fmt.Errorf("list drafts view: %w", err)
		}
		var items []MailDraftsViewItem
		for rows.Next() {
			var (
				item   MailDraftsViewItem
				toJSON string
			)
			if err := rows.Scan(&item.Kind, &item.ID, &item.AccountID, &toJSON, &item.Subject, &item.Snippet, &item.Date); err != nil {
				rows.Close()
				return err
			}
			item.To = decodeAddressList(toJSON)
			items = append(items, item)
		}
		if err := rows.Close(); err != nil {
			return err
		}
		if err := rows.Err(); err != nil {
			return err
		}
		page, err := pagination.BuildPage(items, normLimit, func(it MailDraftsViewItem) pagination.Cursor {
			return pagination.Cursor{Timestamp: it.Date, ID: it.ID}
		})
		if err != nil {
			return err
		}
		out.Page = page
		return nil
	})
	return out, err
}
