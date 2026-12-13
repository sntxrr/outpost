package mail

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// Reply, Reply all and Forward. The server builds what a reply starts with
// (recipients, subject and the quoted original) from the stored message, and
// sets the threading headers itself when the draft is created, so the client
// never handles Message-IDs.

// Reply kinds, as stored on a draft's source_kind.
const (
	ReplyKindReply    = "reply"
	ReplyKindReplyAll = "reply_all"
	ReplyKindForward  = "forward"
)

const (
	// maxReplyReferences caps the References header of a reply. The root and
	// the newest links are kept, which is what threading needs.
	maxReplyReferences = 20
	// maxQuoteBytes caps the quoted original, leaving room in the draft for
	// what the User writes. A bigger original is quoted as plain text.
	maxQuoteBytes     = 1 << 20
	maxQuoteTextBytes = 256 << 10
	ownAccountsLimit  = 1000
)

// MailReplySeed is what a reply or forward starts with.
type MailReplySeed struct {
	AccountID       string        `json:"account_id" doc:"The Mail Account the reply starts from (mac_...): the one whose address the message was sent to, else the one that received it."`
	IdentityID      string        `json:"identity_id" doc:"The Sending Identity the reply starts from (sid_...): the address the message was sent to, else the account's own."`
	To              []MailAddress `json:"to"`
	Cc              []MailAddress `json:"cc"`
	Subject         string        `json:"subject"`
	QuoteHTML       string        `json:"quote_html" doc:"The original message, cleaned down to plain formatting, to quote below the reply. It has no images, styles or scripts."`
	SourceMessageID string        `json:"source_message_id" doc:"The message being answered (msg_...). Pass it with source_kind when creating the draft."`
	SourceKind      string        `json:"source_kind" enum:"reply,reply_all,forward"`
	// Attachments are the files a forward sends on, unless the User removes them.
	Attachments []MailAttachmentMeta `json:"attachments" nullable:"false" doc:"Forward: the original's files, to list by part_id as source_part_id in the draft's attachments. Empty for a reply."`
	// ReplySignatureID, BodyHTML and BodyText start the reply with the identity's
	// default signature for replies and forwards, above the quote, when set.
	ReplySignatureID string `json:"reply_signature_id" doc:"The default signature seeded for this reply or forward (sig_...), or empty."`
	BodyHTML         string `json:"body_html" doc:"What the reply's body starts with in HTML: the identity's reply signature in a div marked data-signature, or empty."`
	BodyText         string `json:"body_text" doc:"What the reply's body starts with in plain text: the reply signature after a \"-- \" line, or empty."`
}

func validReplyKind(kind string) bool {
	return kind == ReplyKindReply || kind == ReplyKindReplyAll || kind == ReplyKindForward
}

// replyOriginal is the part of a message a reply is built from.
type replyOriginal struct {
	From    []MailAddress
	ReplyTo []MailAddress
	To      []MailAddress
	Cc      []MailAddress
	Subject string
	Date    string
}

const (
	defaultCalendarTimezone   = ""
	defaultCalendarTimeFormat = "12h"
	defaultDateFormat         = "auto"
)

// replyDateTimePrefs holds the subset of user_preferences used to format reply
// and forward quote headers. Defaults match internal/settings/preferences.go.
type replyDateTimePrefs struct {
	CalendarTimezone   string `json:"calendar_timezone"`
	CalendarTimeFormat string `json:"calendar_time_format"`
	DateFormat         string `json:"date_format"`
}

func defaultReplyDateTimePrefs() replyDateTimePrefs {
	return replyDateTimePrefs{
		CalendarTimezone:   defaultCalendarTimezone,
		CalendarTimeFormat: defaultCalendarTimeFormat,
		DateFormat:         defaultDateFormat,
	}
}

// replyDateTimePrefsTx reads calendar_timezone, calendar_time_format and
// date_format from the Workspace's user_preferences document.
func replyDateTimePrefsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (replyDateTimePrefs, error) {
	prefs := defaultReplyDateTimePrefs()
	row, err := q.GetPreferences(ctx, workspaceID)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		return prefs, nil
	case err != nil:
		return prefs, err
	default:
		var doc struct {
			CalendarTimezone   string `json:"calendar_timezone"`
			CalendarTimeFormat string `json:"calendar_time_format"`
			DateFormat         string `json:"date_format"`
		}
		if json.Unmarshal([]byte(row.Document), &doc) == nil {
			prefs.CalendarTimezone = strings.TrimSpace(doc.CalendarTimezone)
			switch doc.CalendarTimeFormat {
			case "12h", "24h":
				prefs.CalendarTimeFormat = doc.CalendarTimeFormat
			}
			switch doc.DateFormat {
			case "auto", "mdy", "dmy", "ymd":
				prefs.DateFormat = doc.DateFormat
			}
		}
		return prefs, nil
	}
}

// resolveReplyLocation picks the IANA time zone for a reply quote header:
// first the caller-supplied timezone when valid, then the saved
// calendar_timezone preference, and finally UTC.
func resolveReplyLocation(requested, saved string) *time.Location {
	for _, candidate := range []string{strings.TrimSpace(requested), strings.TrimSpace(saved)} {
		if candidate == "" || strings.EqualFold(candidate, "local") {
			continue
		}
		if loc, err := time.LoadLocation(candidate); err == nil {
			return loc
		}
	}
	return time.UTC
}

// formatReplyDate formats t in loc using the User's date_format and
// calendar_time_format preferences. Because the server does not receive a
// browser locale, "auto" uses the unambiguous international day-first layout
// ("Mon, 2 Jan 2006"), while explicit "mdy", "dmy", and "ymd" preferences
// select their respective date orders.
func formatReplyDate(t time.Time, loc *time.Location, prefs replyDateTimePrefs) string {
	if loc == nil {
		loc = time.UTC
	}
	local := t.In(loc)
	dateLayout := "Mon, 2 Jan 2006"
	switch prefs.DateFormat {
	case "mdy":
		dateLayout = "Mon, Jan 2, 2006"
	case "ymd":
		dateLayout = "Mon, 2006-01-02"
	case "dmy", "auto":
		dateLayout = "Mon, 2 Jan 2006"
	}
	timeLayout := "3:04 PM MST"
	if prefs.CalendarTimeFormat == "24h" {
		timeLayout = "15:04 MST"
	}
	return local.Format(dateLayout) + " at " + local.Format(timeLayout)
}

func originalFromRow(r sqlcgen.MailMessage, loc *time.Location, prefs replyDateTimePrefs) replyOriginal {
	from := decodeAddressSlice(r.FromJson)
	if len(from) == 0 && r.FromAddress != "" {
		from = []MailAddress{{Name: r.FromName, Address: r.FromAddress}}
	}
	when := r.SentAt
	if when == "" {
		when = r.ReceivedAt
	}
	date := ""
	if t, err := time.Parse(time.RFC3339, when); err == nil { // sent_at is RFC 3339; received_at parses too
		date = formatReplyDate(t, loc, prefs)
	}
	return replyOriginal{
		From:    from,
		ReplyTo: decodeAddressSlice(r.ReplyToJson),
		To:      decodeAddressSlice(r.ToJson),
		Cc:      decodeAddressSlice(r.CcJson),
		Subject: r.Subject,
		Date:    date,
	}
}

// addressSet collects addresses once each, compared without case.
type addressSet struct {
	seen map[string]bool
	list []MailAddress
}

func (s *addressSet) add(a MailAddress, skip func(string) bool) {
	a.Name = cleanHeaderText(a.Name)
	a.Address = cleanHeaderText(a.Address)
	key := strings.ToLower(a.Address)
	if key == "" || s.seen[key] || (skip != nil && skip(a.Address)) {
		return
	}
	if s.seen == nil {
		s.seen = map[string]bool{}
	}
	s.seen[key] = true
	s.list = append(s.list, a)
}

// replyAddressees picks who a reply goes to. A reply goes to Reply-To when
// the message has one, else to its sender. Replying to a message the
// replying account sent (isSender) goes to that message's recipients
// instead. Reply all copies everyone else on the message once, leaving out
// the User's own addresses (isOwn). Bcc is never carried over, and a forward
// starts with nobody.
func replyAddressees(kind string, orig replyOriginal, isSender, isOwn func(string) bool) (to, cc []MailAddress) {
	if kind == ReplyKindForward {
		return []MailAddress{}, []MailAddress{}
	}
	fromSelf := len(orig.From) > 0
	for _, a := range orig.From {
		if !isSender(a.Address) {
			fromSelf = false
		}
	}

	var toSet, ccSet addressSet
	switch {
	case fromSelf:
		for _, a := range orig.To {
			toSet.add(a, isOwn)
		}
		if len(toSet.list) == 0 && kind == ReplyKindReplyAll {
			for _, a := range orig.Cc {
				toSet.add(a, isOwn)
			}
		}
		if len(toSet.list) == 0 {
			// A note to yourself: the reply goes back to you.
			for _, a := range orig.To {
				toSet.add(a, nil)
			}
		}
		if len(toSet.list) == 0 {
			for _, a := range orig.From {
				toSet.add(a, nil)
			}
		}
	default:
		// Reply-To never sends the reply back to the User.
		for _, a := range orig.ReplyTo {
			toSet.add(a, isOwn)
		}
		if len(toSet.list) == 0 {
			if kind == ReplyKindReplyAll {
				for _, a := range orig.From {
					toSet.add(a, isOwn)
				}
				if len(toSet.list) == 0 {
					for _, a := range orig.To {
						toSet.add(a, isOwn)
					}
				}
				if len(toSet.list) == 0 {
					for _, a := range orig.Cc {
						toSet.add(a, isOwn)
					}
				}
			}
			if len(toSet.list) == 0 {
				for _, a := range orig.From {
					toSet.add(a, nil)
				}
			}
		}
	}
	if kind == ReplyKindReplyAll {
		inTo := func(addr string) bool { return toSet.seen[strings.ToLower(addr)] || isOwn(addr) }
		// Per RFC 5322, Reply-To supersedes From as the reply destination;
		// without Reply-To, From is already in To (or is an own address).
		others := orig.Cc
		if !fromSelf {
			others = append(append([]MailAddress{}, orig.To...), orig.Cc...)
		}
		for _, a := range others {
			ccSet.add(a, inTo)
		}
	}
	if toSet.list == nil {
		toSet.list = []MailAddress{}
	}
	if ccSet.list == nil {
		ccSet.list = []MailAddress{}
	}
	return toSet.list, ccSet.list
}

var (
	replyPrefix   = regexp.MustCompile(`(?i)^re\s*:`)
	forwardPrefix = regexp.MustCompile(`(?i)^(fwd?|fw)\s*:`)
)

// replySubject adds "Re: " or "Fwd: " unless the subject already starts with
// it. Control characters become spaces, so a subject can never add a header.
func replySubject(kind, subject string) string {
	subject = cleanHeaderText(subject)
	if kind == ReplyKindForward {
		if forwardPrefix.MatchString(subject) {
			return subject
		}
		return strings.TrimSpace("Fwd: " + subject)
	}
	if replyPrefix.MatchString(subject) {
		return subject
	}
	return strings.TrimSpace("Re: " + subject)
}

// replyThreading returns the In-Reply-To and References of a reply to the
// message with Message-ID messageID: its References (or, without them, its
// In-Reply-To) followed by its own ID. IDs that could not go in a header are
// dropped, and a long chain keeps its root and its newest links.
func replyThreading(messageID, inReplyTo string, references []string) (string, []string) {
	clean := func(v string) string {
		v = strings.Trim(strings.TrimSpace(v), "<>")
		if checkMsgID(v) != nil {
			return ""
		}
		return v
	}
	var refs []string
	seen := map[string]bool{}
	push := func(v string) {
		if v = clean(v); v != "" && !seen[v] {
			seen[v] = true
			refs = append(refs, v)
		}
	}
	for _, r := range references {
		push(r)
	}
	if len(refs) == 0 {
		push(inReplyTo)
	}
	parent := clean(messageID)
	if parent != "" {
		delete(seen, parent)
		refs = removeString(refs, parent)
		push(parent)
	}
	if len(refs) > maxReplyReferences {
		refs = append([]string{refs[0]}, refs[len(refs)-maxReplyReferences+1:]...)
	}
	if refs == nil {
		refs = []string{}
	}
	return parent, refs
}

func removeString(list []string, v string) []string {
	out := list[:0]
	for _, s := range list {
		if s != v {
			out = append(out, s)
		}
	}
	return out
}

// replyQuote builds the quoted original: a reply quotes it under an
// "On ..., ... wrote:" line, a forward puts the original's headers above it.
// The original's HTML is cleaned against the composer's allowlist, so no
// image, style, script or remote content reaches the editor or the message.
// Without HTML, or when the HTML is too big, its text is quoted instead.
func replyQuote(kind string, orig replyOriginal, htmlBody, textBody string) string {
	content := &html.Node{Type: html.ElementNode, Data: "div", DataAtom: atom.Div}
	if strings.TrimSpace(htmlBody) != "" {
		cleanComposeFragment(htmlBody, content)
		if renderChildren(content).Len() > maxQuoteBytes {
			content = &html.Node{Type: html.ElementNode, Data: "div", DataAtom: atom.Div}
			if strings.TrimSpace(textBody) == "" {
				textBody = extractHTMLTextBody(htmlBody)
			}
		}
	}
	if content.FirstChild == nil {
		textParagraphs(truncateText(textBody, maxQuoteTextBytes), content)
	}

	out := &html.Node{Type: html.ElementNode, Data: "div", DataAtom: atom.Div}
	header := element(atom.P)
	out.AppendChild(header)
	if kind == ReplyKindForward {
		lines := []string{"---------- Forwarded message ---------", "From: " + addressLine(orig.From)}
		if orig.Date != "" {
			lines = append(lines, "Date: "+orig.Date)
		}
		lines = append(lines, "Subject: "+cleanHeaderText(orig.Subject))
		if len(orig.To) > 0 {
			lines = append(lines, "To: "+addressLine(orig.To))
		}
		if len(orig.Cc) > 0 {
			lines = append(lines, "Cc: "+addressLine(orig.Cc))
		}
		appendLines(header, lines)
		moveChildren(content, out)
	} else {
		who := addressLine(orig.From)
		if who == "" {
			who = "Someone"
		}
		line := who + " wrote:"
		if orig.Date != "" {
			line = "On " + orig.Date + ", " + line
		}
		appendLines(header, []string{line})
		quote := element(atom.Blockquote)
		moveChildren(content, quote)
		out.AppendChild(quote)
	}
	return renderChildren(out).String()
}

// cleanComposeFragment copies raw's allowed elements into dst without the
// inlined styles; the message is styled once, when it is sent.
func cleanComposeFragment(raw string, dst *html.Node) {
	ctx := &html.Node{Type: html.ElementNode, Data: "body", DataAtom: atom.Body}
	nodes, err := html.ParseFragment(strings.NewReader(raw), ctx)
	if err != nil {
		return
	}
	for _, n := range nodes {
		copyComposeNodeStyled(n, dst, 0, false, nil)
	}
}

// cleanQuoteHTML cleans a draft's quoted original against the composer's
// allowlist.
func cleanQuoteHTML(raw string) string {
	if strings.TrimSpace(raw) == "" {
		return ""
	}
	return renderChildren(cleanedFragment(raw)).String()
}

func cleanedFragment(raw string) *html.Node {
	root := &html.Node{Type: html.ElementNode, Data: "div", DataAtom: atom.Div}
	cleanComposeFragment(raw, root)
	return root
}

func element(a atom.Atom) *html.Node {
	return &html.Node{Type: html.ElementNode, Data: a.String(), DataAtom: a}
}

func appendLines(dst *html.Node, lines []string) {
	for i, line := range lines {
		if i > 0 {
			dst.AppendChild(element(atom.Br))
		}
		dst.AppendChild(&html.Node{Type: html.TextNode, Data: line})
	}
}

// textParagraphs writes plain text as paragraphs, one per blank-line-separated
// block, keeping its line breaks.
func textParagraphs(text string, dst *html.Node) {
	text = strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\r", "\n")
	for _, block := range strings.Split(text, "\n\n") {
		block = strings.Trim(block, "\n")
		if strings.TrimSpace(block) == "" {
			continue
		}
		p := element(atom.P)
		appendLines(p, strings.Split(block, "\n"))
		dst.AppendChild(p)
	}
}

func truncateText(s string, limit int) string {
	if len(s) <= limit {
		return s
	}
	s = s[:limit]
	for !utf8.ValidString(s) {
		s = s[:len(s)-1]
	}
	return s + "…"
}

func moveChildren(src, dst *html.Node) {
	for c := src.FirstChild; c != nil; {
		next := c.NextSibling
		src.RemoveChild(c)
		dst.AppendChild(c)
		c = next
	}
}

func renderChildren(n *html.Node) *bytes.Buffer {
	var buf bytes.Buffer
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		_ = html.Render(&buf, c)
	}
	return &buf
}

func addressLine(list []MailAddress) string {
	parts := make([]string, 0, len(list))
	for _, a := range list {
		name, addr := cleanHeaderText(a.Name), cleanHeaderText(a.Address)
		switch {
		case name != "" && addr != "":
			parts = append(parts, name+" <"+addr+">")
		case addr != "":
			parts = append(parts, addr)
		case name != "":
			parts = append(parts, name)
		}
	}
	return strings.Join(parts, ", ")
}

// replyIdentity picks the identity a reply or forward starts from. A message
// the User sent from this account (its From is one of the account's
// addresses) starts from that address, so a reply to it goes on to its
// recipients even when they are the User's other addresses. Otherwise it is
// the address the message was sent to (To, then Cc), on the account that
// received it first and else on another account that can send; then a From
// address on another account; and else the receiving account's own address.
func replyIdentity(identities []sqlcgen.ListMailIdentitiesWithSignaturesRow, canSend func(accountID string) bool, receivingAccountID string, orig replyOriginal) (sqlcgen.ListMailIdentitiesWithSignaturesRow, bool) {
	key := func(addr string) string { return strings.ToLower(strings.TrimSpace(addr)) }
	find := func(list []MailAddress, ok func(sqlcgen.ListMailIdentitiesWithSignaturesRow) bool) (sqlcgen.ListMailIdentitiesWithSignaturesRow, bool) {
		for _, a := range list {
			for _, i := range identities {
				if key(i.Email) == key(a.Address) && ok(i) {
					return i, true
				}
			}
		}
		return sqlcgen.ListMailIdentitiesWithSignaturesRow{}, false
	}
	onReceiving := func(i sqlcgen.ListMailIdentitiesWithSignaturesRow) bool { return i.MailAccountID == receivingAccountID }
	elsewhere := func(i sqlcgen.ListMailIdentitiesWithSignaturesRow) bool {
		return i.MailAccountID != receivingAccountID && canSend(i.MailAccountID)
	}
	if i, found := find(orig.From, onReceiving); found {
		return i, true
	}
	recipients := append(append([]MailAddress{}, orig.To...), orig.Cc...)
	for _, ok := range []func(sqlcgen.ListMailIdentitiesWithSignaturesRow) bool{onReceiving, elsewhere} {
		if i, found := find(recipients, ok); found {
			return i, true
		}
	}
	if i, found := find(orig.From, elsewhere); found {
		return i, true
	}
	for _, i := range identities {
		if i.MailAccountID == receivingAccountID && i.IsPrimary {
			return i, true
		}
	}
	return sqlcgen.ListMailIdentitiesWithSignaturesRow{}, false
}

// replyStartTx picks the account and identity a reply starts from, and
// returns checks for that account's addresses (isSender) and for every
// address the Workspace sends as (isOwn), so Reply all never copies the User.
func replyStartTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, receivingAccountID string, orig replyOriginal) (identity sqlcgen.ListMailIdentitiesWithSignaturesRow, found bool, isSender, isOwn func(string) bool, err error) {
	accounts, err := q.ListMailAccounts(ctx, sqlcgen.ListMailAccountsParams{WorkspaceID: workspaceID, AfterID: "", PageSize: ownAccountsLimit})
	if err != nil {
		return identity, false, nil, nil, err
	}
	identities, err := q.ListMailIdentitiesWithSignatures(ctx, workspaceID)
	if err != nil {
		return identity, false, nil, nil, err
	}
	sending := make(map[string]bool, len(accounts))
	for _, a := range accounts {
		sending[a.ID] = strings.TrimSpace(a.SmtpHost) != "" && a.State != accountStatePaused
	}
	identity, found = replyIdentity(identities, func(id string) bool { return sending[id] }, receivingAccountID, orig)
	accountID := receivingAccountID
	if found {
		accountID = identity.MailAccountID
	}
	key := func(addr string) string { return strings.ToLower(strings.TrimSpace(addr)) }
	own := map[string]bool{}
	sender := map[string]bool{}
	for _, a := range accounts {
		own[key(a.Email)] = true
		if a.ID == accountID {
			sender[key(a.Email)] = true
		}
	}
	for _, i := range identities {
		own[key(i.Email)] = true
		if i.MailAccountID == accountID {
			sender[key(i.Email)] = true
		}
	}
	isSender = func(addr string) bool { return sender[key(addr)] }
	isOwn = func(addr string) bool { return own[key(addr)] }
	return identity, found, isSender, isOwn, nil
}

// replySignature is what a reply's body starts with: the identity's
// default signature for replies and forwards, marked so the composer can find
// and swap it, above the quote. It is empty when the identity has no reply
// default signature or that signature has no body.
func replySignature(identity sqlcgen.ListMailIdentitiesWithSignaturesRow) (signatureID, bodyHTML, bodyText string) {
	if identity.ReplySignatureID == "" || identity.ReplySignatureHtml == "" {
		return "", "", ""
	}
	return identity.ReplySignatureID,
		"<p></p><div data-signature=\"\">" + identity.ReplySignatureHtml + "</div>",
		"\n\n-- \n" + identity.ReplySignatureText
}

// ReplySeed builds what a reply, reply all or forward of messageID starts
// with. The message must be in the Workspace.
func (s *Service) ReplySeed(ctx context.Context, workspaceID, messageID, kind, timezone string) (MailReplySeed, error) {
	if !validReplyKind(kind) {
		return MailReplySeed{}, fmt.Errorf("%w: kind must be reply, reply_all or forward", ErrInvalidCompose)
	}
	if !id.IsValid(id.PrefixMessage, messageID) {
		return MailReplySeed{}, ErrMessageNotFound
	}
	row, raw, err := s.messageRow(ctx, workspaceID, messageID)
	if err != nil {
		return MailReplySeed{}, err
	}
	prefs, err := replyDateTimePrefsTx(ctx, s.store.Queries(), workspaceID)
	if err != nil {
		return MailReplySeed{}, err
	}
	loc := resolveReplyLocation(timezone, prefs.CalendarTimezone)
	orig := originalFromRow(row, loc, prefs)
	identity, found, isSender, isOwn, err := replyStartTx(ctx, s.store.Queries(), workspaceID, row.MailAccountID, orig)
	if err != nil {
		return MailReplySeed{}, err
	}
	accountID := row.MailAccountID
	if found {
		accountID = identity.MailAccountID
	}
	replySignatureID, bodyHTML, bodyText := replySignature(identity)
	htmlBody, _ := findHTMLBody(raw)
	to, cc := replyAddressees(kind, orig, isSender, isOwn)
	return MailReplySeed{
		AccountID:        accountID,
		IdentityID:       identity.ID,
		ReplySignatureID: replySignatureID,
		BodyHTML:         bodyHTML,
		BodyText:         bodyText,
		To:               to,
		Cc:               cc,
		Subject:          replySubject(kind, orig.Subject),
		QuoteHTML:        replyQuote(kind, orig, htmlBody, row.TextBody),
		SourceMessageID:  row.ID,
		SourceKind:       kind,
		Attachments:      forwardedFiles(kind, row.AttachmentsJson),
	}, nil
}

// replySourceTx reads the message a new draft answers and returns the
// threading headers the draft takes from it. A forward is not threaded.
func replySourceTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, messageID, kind string) (inReplyTo string, references []string, err error) {
	if !validReplyKind(kind) || !id.IsValid(id.PrefixMessage, messageID) {
		return "", nil, fmt.Errorf("%w: the message this answers is not in this Workspace", ErrInvalidDraft)
	}
	row, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: workspaceID, ID: messageID})
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return "", nil, fmt.Errorf("%w: the message this answers is not in this Workspace", ErrInvalidDraft)
		}
		return "", nil, err
	}
	if kind == ReplyKindForward {
		return "", []string{}, nil
	}
	inReplyTo, references = replyThreading(row.MessageIDHeader, row.InReplyTo, decodeStringSlice(row.ReferencesJson))
	return inReplyTo, references, nil
}
