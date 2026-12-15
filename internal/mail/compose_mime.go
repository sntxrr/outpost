package mail

import (
	"crypto/rand"
	"encoding/base32"
	"errors"
	"fmt"
	netmail "net/mail"
	"strings"
	"time"
	"unicode"

	gomail "github.com/emersion/go-message/mail"
)

// ErrInvalidCompose indicates an outgoing message that cannot be built: a bad address,
// no recipients, or a header that would not be safe to write.
var ErrInvalidCompose = errors.New("This message can't be sent as it is")

const (
	maxComposeRecipients = 500
	maxComposeSubject    = 998
	maxAddressLength     = 320
)

// OutgoingMessage is what BuildMessage turns into RFC 5322 bytes.
type OutgoingMessage struct {
	From MailAddress
	// ReplyTo, when set, is written as the Reply-To header.
	ReplyTo []MailAddress
	To      []MailAddress
	Cc      []MailAddress
	Bcc     []MailAddress
	Subject string
	// HTML is the composer's HTML. It is cleaned before it is used.
	HTML string
	Date time.Time
	// MessageID is the Message-ID without angle brackets. BuildMessage makes
	// one from the From domain when it is empty.
	MessageID string
	// InReplyTo and References thread a reply or forward (later tickets).
	InReplyTo  string
	References []string
	// Calendar is an iCalendar object sent as a text/calendar part after
	// the text and HTML, with CalendarMethod (such as REPLY) as its method
	// parameter, so the recipient's calendar reads it (iMIP, RFC 6047).
	Calendar       []byte
	CalendarMethod string
	// PlainText sends Text as the only body: text/plain, no HTML part, and
	// no inline images. HTML is ignored.
	PlainText bool
	Text      string
	// Attachments are the files sent with the message. Inline are images
	// the HTML shows, matched by their Source; any it does not show are left
	// out.
	Attachments []OutgoingPart
	Inline      []OutgoingPart
}

// BuiltMessage is a message ready to hand to SMTP and to append to Sent.
type BuiltMessage struct {
	// Raw is the exact message: CRLF line endings, 7-bit headers (RFC 2047
	// for anything else), quoted-printable bodies, and no Bcc header.
	Raw       []byte
	MessageID string
	// Recipients is the SMTP envelope: every To, Cc and Bcc address once.
	Recipients []string
	// Text is the derived text/plain body.
	Text string
}

// ParseRecipient parses one address as a user typed it: a bare address,
// Name <address>, or "Last, First" <address>.
func ParseRecipient(entry string) (MailAddress, error) {
	entry = strings.TrimSpace(entry)
	if entry == "" || len(entry) > 2*maxAddressLength || strings.ContainsFunc(entry, unicode.IsControl) {
		return MailAddress{}, fmt.Errorf("%w: %q is not an email address", ErrInvalidCompose, entry)
	}
	parsed, err := netmail.ParseAddress(entry)
	if err != nil {
		return MailAddress{}, fmt.Errorf("%w: %q is not an email address", ErrInvalidCompose, entry)
	}
	return checkAddress(MailAddress{Name: parsed.Name, Address: parsed.Address})
}

// ParseRecipients parses each entry with ParseRecipient.
func ParseRecipients(entries []string) ([]MailAddress, error) {
	out := make([]MailAddress, 0, len(entries))
	for _, e := range entries {
		a, err := ParseRecipient(e)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, nil
}

func checkAddress(a MailAddress) (MailAddress, error) {
	a.Name = cleanHeaderText(a.Name)
	a.Address = strings.TrimSpace(a.Address)
	at := strings.LastIndexByte(a.Address, '@')
	if at <= 0 || at == len(a.Address)-1 || len(a.Address) > maxAddressLength ||
		strings.ContainsFunc(a.Address, func(r rune) bool {
			return unicode.IsSpace(r) || unicode.IsControl(r) || strings.ContainsRune("<>,;\"", r)
		}) {
		return MailAddress{}, fmt.Errorf("%w: %q is not an email address", ErrInvalidCompose, a.Address)
	}
	// The full RFC 5322 check catches what the quick one above lets through,
	// such as a doubled or trailing dot before the @.
	if _, err := netmail.ParseAddress("<" + a.Address + ">"); err != nil {
		return MailAddress{}, fmt.Errorf("%w: %q is not an email address", ErrInvalidCompose, a.Address)
	}
	return a, nil
}

// cleanHeaderText turns every control character (CR and LF included) into a
// space, so text from the user can never start a new header line.
func cleanHeaderText(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, s)
	return strings.TrimSpace(s)
}

type validatedOutgoing struct {
	from       MailAddress
	replyTo    []MailAddress
	to         []MailAddress
	cc         []MailAddress
	bcc        []MailAddress
	subject    string
	messageID  string
	inReplyTo  string
	references []string
	recipients []string
}

func validateOutgoingMessage(m OutgoingMessage) (validatedOutgoing, error) {
	from, err := checkAddress(m.From)
	if err != nil {
		return validatedOutgoing{}, err
	}
	// Copy the lists so cleaning the names never changes the caller's slices.
	to := append([]MailAddress(nil), m.To...)
	cc := append([]MailAddress(nil), m.Cc...)
	bcc := append([]MailAddress(nil), m.Bcc...)
	lists := [][]MailAddress{to, cc, bcc}
	var recipients []string
	seen := map[string]bool{}
	for i, list := range lists {
		for j, a := range list {
			a, err := checkAddress(a)
			if err != nil {
				return validatedOutgoing{}, err
			}
			lists[i][j] = a
			key := strings.ToLower(a.Address)
			if !seen[key] {
				seen[key] = true
				recipients = append(recipients, a.Address)
			}
		}
	}
	if len(recipients) == 0 {
		return validatedOutgoing{}, fmt.Errorf("%w: add at least one recipient", ErrInvalidCompose)
	}
	if len(recipients) > maxComposeRecipients {
		return validatedOutgoing{}, fmt.Errorf("%w: a message can have at most %d recipients", ErrInvalidCompose, maxComposeRecipients)
	}
	subject := cleanHeaderText(m.Subject)
	if len(subject) > maxComposeSubject {
		return validatedOutgoing{}, fmt.Errorf("%w: the subject is too long", ErrInvalidCompose)
	}
	messageID := strings.Trim(strings.TrimSpace(m.MessageID), "<>")
	if messageID == "" {
		messageID = newMessageID(from.Address)
	}
	if err := checkMsgID(messageID); err != nil {
		return validatedOutgoing{}, err
	}
	replyTo, err := checkReplyTo(m.ReplyTo)
	if err != nil {
		return validatedOutgoing{}, err
	}
	inReplyTo := strings.Trim(strings.TrimSpace(m.InReplyTo), "<>")
	if inReplyTo != "" {
		if err := checkMsgID(inReplyTo); err != nil {
			return validatedOutgoing{}, err
		}
	}
	var refs []string
	if len(m.References) > 0 {
		refs = make([]string, 0, len(m.References))
		for _, r := range m.References {
			r = strings.Trim(strings.TrimSpace(r), "<>")
			if err := checkMsgID(r); err != nil {
				return validatedOutgoing{}, err
			}
			refs = append(refs, r)
		}
	}
	if len(m.Calendar) > 0 {
		if _, err := calendarNode(m.Calendar, m.CalendarMethod); err != nil {
			return validatedOutgoing{}, err
		}
	}
	return validatedOutgoing{
		from:       from,
		replyTo:    replyTo,
		to:         to,
		cc:         cc,
		bcc:        bcc,
		subject:    subject,
		messageID:  messageID,
		inReplyTo:  inReplyTo,
		references: refs,
		recipients: recipients,
	}, nil
}

// BuildMessage cleans the HTML, derives the text/plain alternative, and writes
// the message: multipart/alternative, with inline images in
// multipart/related and files in multipart/mixed (composeMIMEBody).
func BuildMessage(m OutgoingMessage) (BuiltMessage, error) {
	v, err := validateOutgoingMessage(m)
	if err != nil {
		return BuiltMessage{}, err
	}

	var h gomail.Header
	h.SetDate(m.Date)
	h.SetAddressList("From", toGoAddresses([]MailAddress{v.from}))
	if len(v.replyTo) > 0 {
		h.SetAddressList("Reply-To", toGoAddresses(v.replyTo))
	}
	if len(v.to) > 0 {
		h.SetAddressList("To", toGoAddresses(v.to))
	}
	if len(v.cc) > 0 {
		h.SetAddressList("Cc", toGoAddresses(v.cc))
	}
	// Bcc is never written: Bcc recipients get the message through the SMTP
	// envelope only, and the copy in Sent does not reveal them either.
	h.SetSubject(v.subject)
	h.SetMessageID(v.messageID)
	if v.inReplyTo != "" {
		h.SetMsgIDList("In-Reply-To", []string{v.inReplyTo})
	}
	if len(v.references) > 0 {
		h.SetMsgIDList("References", v.references)
	}
	h.Set("MIME-Version", "1.0")

	body, text, err := composeMIMEBody(m, v.from.Address)
	if err != nil {
		return BuiltMessage{}, err
	}
	raw, err := writeComposedMessage(h, body)
	if err != nil {
		return BuiltMessage{}, err
	}
	return BuiltMessage{Raw: raw, MessageID: v.messageID, Recipients: v.recipients, Text: text}, nil
}

// checkReplyTo checks each Reply-To address like a recipient's.
func checkReplyTo(in []MailAddress) ([]MailAddress, error) {
	out := make([]MailAddress, 0, len(in))
	for _, a := range in {
		checked, err := checkAddress(a)
		if err != nil {
			return nil, err
		}
		out = append(out, checked)
	}
	return out, nil
}

func toGoAddresses(in []MailAddress) []*gomail.Address {
	out := make([]*gomail.Address, len(in))
	for i, a := range in {
		out[i] = &gomail.Address{Name: a.Name, Address: a.Address}
	}
	return out
}

func checkMsgID(v string) error {
	at := strings.IndexByte(v, '@')
	if at <= 0 || at == len(v)-1 || len(v) > 250 {
		return fmt.Errorf("%w: bad message ID %q", ErrInvalidCompose, v)
	}
	left, right := v[:at], v[at+1:]
	// RFC 5322 §3.6.4 allows a bracketed domain literal (no-fold-literal),
	// e.g. <message@[192.0.2.1]> or <id@[IPv6:2001:db8::1]>.
	if strings.HasPrefix(right, "[") && strings.HasSuffix(right, "]") {
		inner := right[1 : len(right)-1]
		if len(inner) == 0 || strings.ContainsFunc(inner, func(r rune) bool {
			return r <= ' ' || r >= 0x7f || strings.ContainsRune("<>[]\\@", r)
		}) {
			return fmt.Errorf("%w: bad message ID %q", ErrInvalidCompose, v)
		}
		right = ""
	}
	invalid := func(r rune) bool { return r <= ' ' || r >= 0x7f || strings.ContainsRune("<>()[]\\,;:\"@", r) }
	if strings.ContainsFunc(left, invalid) || strings.ContainsFunc(right, invalid) {
		return fmt.Errorf("%w: bad message ID %q", ErrInvalidCompose, v)
	}
	return nil
}

var messageIDEncoding = base32.StdEncoding.WithPadding(base32.NoPadding)

// newMessageID returns a random Message-ID on the sender's domain, so replies
// and the Sent copy can be matched to this send.
func newMessageID(from string) string {
	domain := "outpost.invalid"
	if at := strings.LastIndexByte(from, '@'); at >= 0 {
		if d := strings.ToLower(from[at+1:]); checkMsgID("x@"+d) == nil {
			domain = d
		}
	}
	var b [20]byte
	_, _ = rand.Read(b[:])
	return strings.ToLower(messageIDEncoding.EncodeToString(b[:])) + "@" + domain
}
