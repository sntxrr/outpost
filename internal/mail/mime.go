package mail

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"mime"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/emersion/go-message"
	_ "github.com/emersion/go-message/charset"
	gomail "github.com/emersion/go-message/mail"
	msgtextproto "github.com/emersion/go-message/textproto"

	"github.com/tumbleweedlabs/outpost/internal/id"
)

const (
	maxMIMEPartBytes    = 8 << 20 // 8 MiB read cap per extracted text part
	maxAttachmentBytes  = 32 << 20
	maxSnippetRunes     = 200
	maxSourceHeaderRows = 256
	maxListHeaderRunes  = 2048
)

var (
	whitespaceRunRe = regexp.MustCompile(`\s+`)
)

// MailAddress represents a parsed email participant.
type MailAddress struct {
	Name    string `json:"name,omitempty"`
	Address string `json:"address"`
}

// MailAttachmentMeta summarizes a MIME attachment or inline cid: part.
type MailAttachmentMeta struct {
	ID          string `json:"id"`
	PartID      string `json:"part_id"`
	Filename    string `json:"filename"`
	ContentType string `json:"content_type"`
	SizeBytes   int64  `json:"size_bytes"`
	ContentID   string `json:"content_id,omitempty"`
	Inline      bool   `json:"inline"`
}

// MailHeader is one ordered RFC 5322 header field for the source/headers viewer.
type MailHeader struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// ListHeaders holds normalized RFC 2919 List-Id, RFC 2369 single-instance
// List-Unsubscribe, RFC 8058 single-instance List-Unsubscribe-Post, and
// RFC 3834 / Precedence auto_submitted_kind values extracted from an RFC 5322
// header block or message blob.
type ListHeaders struct {
	ListID              string
	ListUnsubscribe     string
	ListUnsubscribePost string
	AutoSubmittedKind   string
}

// ParsedMIME holds the structured metadata, threading headers, plain-text body,
// attachment inventory, and header list extracted from a raw RFC 5322 message.
type ParsedMIME struct {
	Subject             string
	From                []MailAddress
	To                  []MailAddress
	Cc                  []MailAddress
	Bcc                 []MailAddress
	ReplyTo             []MailAddress
	Date                time.Time
	MessageID           string
	InReplyTo           string
	References          []string
	ListID              string
	ListUnsubscribe     string
	ListUnsubscribePost string
	AutoSubmittedKind   string
	TextBody            string
	HasHTML             bool
	HasCalendarInvite   bool
	PurchaseSchema      PurchaseSchemaSignals
	Snippet             string
	Attachments         []MailAttachmentMeta
	Headers             []MailHeader
}

// ParseMIME parses an RFC 5322 / MIME message using emersion/go-message.
// Partial or slightly malformed MIME parts are tolerated so a single unusual
// message never breaks mailbox sync.
//
// When a message has no non-empty text/plain part and has a text/html part,
// TextBody is populated with normalized, paragraph-aware plain text extracted
// from the HTML part (capped at maxSearchTextBodyBytes). This makes HTML-only
// messages searchable by full body text in FTS5 and semantic search, and
// intentionally lets Mail Rules ("body" conditions) match HTML-only messages
// via TextBody as well.
func ParseMIME(raw []byte) (ParsedMIME, error) {
	out := ParsedMIME{AutoSubmittedKind: AutoSubmittedNone}
	if len(raw) == 0 {
		return out, nil
	}

	mr, err := gomail.CreateReader(bytes.NewReader(raw))
	if err != nil && !message.IsUnknownCharset(err) {
		// Fall back to reading top-level headers directly so malformed MIME still yields headers/snippet.
		ent, entErr := message.Read(bytes.NewReader(raw))
		if entErr != nil && !message.IsUnknownCharset(entErr) {
			lh := ExtractListHeaders(raw)
			out.ListID = lh.ListID
			out.ListUnsubscribe = lh.ListUnsubscribe
			out.ListUnsubscribePost = lh.ListUnsubscribePost
			out.AutoSubmittedKind = lh.AutoSubmittedKind
			return out, fmt.Errorf("mail: parse mime: %w", err)
		}
		mh := gomail.Header{Header: ent.Header}
		populateMIMEHeaders(&out, mh)
		bodyBytes, _ := io.ReadAll(io.LimitReader(ent.Body, maxMIMEPartBytes))
		ct, params, _ := ent.Header.ContentType()
		ct = strings.ToLower(strings.TrimSpace(ct))
		_, dispParams, _ := ent.Header.ContentDisposition()
		filename := dispParams["filename"]
		if filename == "" {
			filename = params["name"]
		}
		if calendarPartType(ct, filename) {
			out.HasCalendarInvite = true
		}
		if ct == "text/html" {
			out.HasHTML = true
			rawHTML := string(bodyBytes)
			out.PurchaseSchema = ExtractPurchaseSchemaSignals(rawHTML)
			out.TextBody = extractHTMLTextBody(rawHTML)
		} else {
			out.TextBody = normalizeTextBody(string(bodyBytes))
		}
		out.Snippet = makeSnippet(out.TextBody)
		return out, nil
	}
	defer func() { _ = mr.Close() }()

	populateMIMEHeaders(&out, mr.Header)

	var (
		htmlFallback string
		partIndex    int
	)
	for {
		part, nextErr := mr.NextPart()
		if errors.Is(nextErr, io.EOF) {
			break
		}
		if nextErr != nil {
			if message.IsUnknownCharset(nextErr) && part != nil {
				// Continue reading raw bytes even if charset is unknown.
			} else {
				break
			}
		}
		partIndex++
		partID := fmt.Sprintf("%d", partIndex)

		switch h := part.Header.(type) {
		case *gomail.InlineHeader:
			ct, params, _ := h.ContentType()
			ct = strings.ToLower(strings.TrimSpace(ct))
			if ct == "" {
				ct = "text/plain"
			}
			cid := trimAngleBrackets(h.Get("Content-ID"))
			disp, dispParams, _ := h.ContentDisposition()
			filename := dispParams["filename"]
			if filename == "" {
				filename = params["name"]
			}
			if calendarPartType(ct, filename) {
				out.HasCalendarInvite = true
			}
			isInlineMedia := !strings.HasPrefix(ct, "text/") || strings.EqualFold(disp, "attachment")
			if isInlineMedia {
				n, _ := io.Copy(io.Discard, io.LimitReader(part.Body, maxAttachmentBytes))
				attID, _ := id.New(id.PrefixMailAttachment)
				out.Attachments = append(out.Attachments, MailAttachmentMeta{
					ID:          attID,
					PartID:      partID,
					Filename:    filename,
					ContentType: ct,
					SizeBytes:   n,
					ContentID:   cid,
					Inline:      !strings.EqualFold(disp, "attachment"),
				})
				continue
			}

			bodyBytes, _ := io.ReadAll(io.LimitReader(part.Body, maxMIMEPartBytes))
			text := string(bodyBytes)
			switch ct {
			case "text/plain":
				if strings.TrimSpace(out.TextBody) == "" {
					out.TextBody = normalizeTextBody(text)
				}
			case "text/html":
				out.HasHTML = true
				if htmlFallback == "" {
					htmlFallback = text
				}
			default:
				if strings.TrimSpace(out.TextBody) == "" {
					out.TextBody = normalizeTextBody(text)
				}
			}

		case *gomail.AttachmentHeader:
			filename, _ := h.Filename()
			ct, params, _ := h.ContentType()
			ct = strings.ToLower(strings.TrimSpace(ct))
			if ct == "" {
				ct = "application/octet-stream"
			}
			if filename == "" {
				filename = params["name"]
			}
			if calendarPartType(ct, filename) {
				out.HasCalendarInvite = true
			}
			n, _ := io.Copy(io.Discard, io.LimitReader(part.Body, maxAttachmentBytes))
			attID, _ := id.New(id.PrefixMailAttachment)
			out.Attachments = append(out.Attachments, MailAttachmentMeta{
				ID:          attID,
				PartID:      partID,
				Filename:    filename,
				ContentType: ct,
				SizeBytes:   n,
				ContentID:   trimAngleBrackets(h.Get("Content-ID")),
				Inline:      false,
			})
		}
	}

	if htmlFallback != "" {
		out.PurchaseSchema = ExtractPurchaseSchemaSignals(htmlFallback)
	}
	if strings.TrimSpace(out.TextBody) == "" && htmlFallback != "" {
		out.TextBody = extractHTMLTextBody(htmlFallback)
	}
	if out.TextBody != "" {
		out.Snippet = makeSnippet(out.TextBody)
	}

	return out, nil
}

func populateMIMEHeaders(out *ParsedMIME, h gomail.Header) {
	if subj, err := h.Subject(); err == nil {
		out.Subject = strings.TrimSpace(subj)
	} else if rawSubj := strings.TrimSpace(h.Get("Subject")); rawSubj != "" {
		out.Subject = decodeRFC2047(rawSubj)
	}

	out.From = parseAddressHeader(h, "From")
	out.To = parseAddressHeader(h, "To")
	out.Cc = parseAddressHeader(h, "Cc")
	out.Bcc = parseAddressHeader(h, "Bcc")
	out.ReplyTo = parseAddressHeader(h, "Reply-To")

	if dt, err := h.Date(); err == nil && !dt.IsZero() {
		out.Date = dt.UTC()
	}

	if msgID, err := h.MessageID(); err == nil && msgID != "" {
		out.MessageID = trimAngleBrackets(msgID)
	} else if raw := strings.TrimSpace(h.Get("Message-ID")); raw != "" {
		out.MessageID = trimAngleBrackets(raw)
	}

	if irt, err := h.MsgIDList("In-Reply-To"); err == nil && len(irt) > 0 {
		out.InReplyTo = trimAngleBrackets(irt[0])
	} else if raw := strings.TrimSpace(h.Get("In-Reply-To")); raw != "" {
		out.InReplyTo = trimAngleBrackets(raw)
	}

	if refs, err := h.MsgIDList("References"); err == nil && len(refs) > 0 {
		out.References = make([]string, 0, len(refs))
		for _, r := range refs {
			if cleaned := trimAngleBrackets(r); cleaned != "" {
				out.References = append(out.References, cleaned)
			}
		}
	} else if raw := strings.TrimSpace(h.Get("References")); raw != "" {
		for _, tok := range strings.Fields(raw) {
			if cleaned := trimAngleBrackets(tok); cleaned != "" {
				out.References = append(out.References, cleaned)
			}
		}
	}

	listHeaders := extractListHeadersFromHeader(h)
	out.ListID = listHeaders.ListID
	out.ListUnsubscribe = listHeaders.ListUnsubscribe
	out.ListUnsubscribePost = listHeaders.ListUnsubscribePost
	out.AutoSubmittedKind = listHeaders.AutoSubmittedKind

	fields := h.Fields()
	for fields.Next() && len(out.Headers) < maxSourceHeaderRows {
		val, err := fields.Text()
		if err != nil {
			val = fields.Value()
		}
		out.Headers = append(out.Headers, MailHeader{
			Name:  fields.Key(),
			Value: strings.TrimSpace(val),
		})
	}
}

// ExtractListHeaders parses List-Id, single-instance List-Unsubscribe,
// single-instance List-Unsubscribe-Post, and auto_submitted_kind from a raw
// RFC 5322 header block or full message blob without parsing the message body.
func ExtractListHeaders(raw []byte) ListHeaders {
	if len(raw) == 0 {
		return ListHeaders{AutoSubmittedKind: AutoSubmittedNone}
	}
	// Ensure a terminating blank line so header-only blocks (such as IMAP
	// BODY.PEEK[HEADER] without a trailing CRLF) terminate cleanly.
	reader := bufio.NewReader(io.MultiReader(bytes.NewReader(raw), strings.NewReader("\r\n\r\n")))
	tpHeader, err := msgtextproto.ReadHeader(reader)
	if err == nil {
		mh := gomail.Header{Header: message.Header{Header: tpHeader}}
		return extractListHeadersFromHeader(mh)
	}
	// If any header line was malformed, scan the raw header block tolerantly so
	// cardinality of List-Unsubscribe / List-Unsubscribe-Post and auto-submitted
	// headers are still evaluated across the full header section.
	return scanListHeadersFallback(raw)
}

func extractListHeadersFromHeader(h gomail.Header) ListHeaders {
	out := ListHeaders{
		ListID:            readDecodedHeader(h, "List-Id"),
		AutoSubmittedKind: AutoSubmittedNone,
	}

	var (
		unsubCount int
		unsubRaw   string
	)
	for f := h.FieldsByKey("List-Unsubscribe"); f.Next(); {
		unsubCount++
		if unsubCount == 1 {
			unsubRaw = f.Value()
		}
	}

	var (
		postCount int
		postRaw   string
	)
	for f := h.FieldsByKey("List-Unsubscribe-Post"); f.Next(); {
		postCount++
		if postCount == 1 {
			postRaw = f.Value()
		}
	}

	// Enforce cardinality <= 1 on List-Unsubscribe and List-Unsubscribe-Post
	// to close RFC 6376 §5.4.2 header-prepending attacks.
	if unsubCount == 1 {
		parsed := ParseListUnsubscribeValue(unsubRaw)
		out.ListUnsubscribe = parsed.CanonicalHeader()
		if postCount == 1 {
			out.ListUnsubscribePost = ParseListUnsubscribePostValue(postRaw)
		}
	} else if unsubCount == 0 && postCount == 1 {
		out.ListUnsubscribePost = ParseListUnsubscribePostValue(postRaw)
	}

	var autoHeaders []rawHeader
	for _, key := range []string{"Auto-Submitted", "X-Autoreply", "Precedence"} {
		for f := h.FieldsByKey(key); f.Next(); {
			autoHeaders = append(autoHeaders, rawHeader{
				name:  key,
				value: f.Value(),
			})
		}
	}
	out.AutoSubmittedKind = extractAutoSubmittedKindFromHeaders(autoHeaders)
	return out
}

func readDecodedHeader(h gomail.Header, key string) string {
	val, err := h.Text(key)
	if err != nil {
		raw := h.Get(key)
		if raw == "" {
			return ""
		}
		val = decodeRFC2047(raw)
	}
	return normalizeListHeaderValue(val)
}

func normalizeListHeaderValue(val string) string {
	cleaned := strings.TrimSpace(whitespaceRunRe.ReplaceAllString(val, " "))
	if cleaned == "" {
		return ""
	}
	if !utf8.ValidString(cleaned) {
		cleaned = strings.ToValidUTF8(cleaned, "")
	}
	if utf8.RuneCountInString(cleaned) > maxListHeaderRunes {
		runes := []rune(cleaned)
		cleaned = strings.TrimSpace(string(runes[:maxListHeaderRunes]))
	}
	return cleaned
}

func scanListHeadersFallback(raw []byte) ListHeaders {
	out := ListHeaders{AutoSubmittedKind: AutoSubmittedNone}
	headerBlock := raw
	if idx := bytes.Index(raw, []byte("\r\n\r\n")); idx >= 0 {
		headerBlock = raw[:idx]
	} else if idx := bytes.Index(raw, []byte("\n\n")); idx >= 0 {
		headerBlock = raw[:idx]
	}
	lines := strings.Split(strings.ReplaceAll(string(headerBlock), "\r\n", "\n"), "\n")
	var (
		currentKey  string
		currentVal  strings.Builder
		unsubCount  int
		unsubRaw    string
		postCount   int
		postRaw     string
		autoHeaders []rawHeader
	)
	flush := func() {
		if currentKey == "" {
			return
		}
		val := currentVal.String()
		switch {
		case strings.EqualFold(currentKey, "List-Id") && out.ListID == "":
			out.ListID = normalizeListHeaderValue(decodeRFC2047(val))
		case strings.EqualFold(currentKey, "List-Unsubscribe"):
			unsubCount++
			if unsubCount == 1 {
				unsubRaw = val
			}
		case strings.EqualFold(currentKey, "List-Unsubscribe-Post"):
			postCount++
			if postCount == 1 {
				postRaw = val
			}
		case strings.EqualFold(currentKey, "Auto-Submitted"),
			strings.EqualFold(currentKey, "X-Autoreply"),
			strings.EqualFold(currentKey, "Precedence"):
			autoHeaders = append(autoHeaders, rawHeader{name: currentKey, value: val})
		}
		currentKey = ""
		currentVal.Reset()
	}
	for _, line := range lines {
		if line == "" {
			break
		}
		if line[0] == ' ' || line[0] == '\t' {
			if currentKey != "" {
				currentVal.WriteByte(' ')
				currentVal.WriteString(strings.TrimSpace(line))
			}
			continue
		}
		flush()
		k, v, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		currentKey = strings.TrimSpace(k)
		currentVal.WriteString(strings.TrimSpace(v))
	}
	flush()
	if unsubCount == 1 {
		out.ListUnsubscribe = ParseListUnsubscribeValue(unsubRaw).CanonicalHeader()
		if postCount == 1 {
			out.ListUnsubscribePost = ParseListUnsubscribePostValue(postRaw)
		}
	} else if unsubCount == 0 && postCount == 1 {
		out.ListUnsubscribePost = ParseListUnsubscribePostValue(postRaw)
	}
	out.AutoSubmittedKind = extractAutoSubmittedKindFromHeaders(autoHeaders)
	return out
}

func parseAddressHeader(h gomail.Header, key string) []MailAddress {
	addrs, err := h.AddressList(key)
	if err != nil || len(addrs) == 0 {
		return nil
	}
	out := make([]MailAddress, 0, len(addrs))
	for _, a := range addrs {
		if a == nil {
			continue
		}
		addr := strings.TrimSpace(a.Address)
		name := strings.TrimSpace(a.Name)
		if addr == "" && name == "" {
			continue
		}
		out = append(out, MailAddress{Name: name, Address: addr})
	}
	return out
}

func decodeRFC2047(raw string) string {
	dec := new(mime.WordDecoder)
	s, err := dec.DecodeHeader(raw)
	if err != nil {
		return raw
	}
	return s
}

func trimAngleBrackets(s string) string {
	s = strings.TrimSpace(s)
	s = strings.TrimPrefix(s, "<")
	s = strings.TrimSuffix(s, ">")
	return strings.TrimSpace(s)
}

func normalizeTextBody(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	return strings.TrimRight(s, "\n")
}

func makeSnippet(text string) string {
	collapsed := strings.TrimSpace(whitespaceRunRe.ReplaceAllString(text, " "))
	if collapsed == "" {
		return ""
	}
	if utf8.RuneCountInString(collapsed) <= maxSnippetRunes {
		return collapsed
	}
	runes := []rune(collapsed)
	return strings.TrimSpace(string(runes[:maxSnippetRunes])) + "…"
}
