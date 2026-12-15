package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"html"
	"io"
	"mime"
	"strings"

	"github.com/emersion/go-message"
	gomail "github.com/emersion/go-message/mail"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// ErrNoInvitation means the message carries no calendar part.
var ErrNoInvitation = errors.New("This message has no calendar invitation.")

// MessageInvitation is the calendar part of a message with what answering it
// needs: the account that received it and the message it would reply to.
type MessageInvitation struct {
	MessageID       string
	AccountID       string
	AccountEmail    string
	AccountCanSend  bool
	From            string // the sender's address
	Subject         string
	MessageIDHeader string
	References      []string
	Calendar        []byte // at most calendar.MaxInvitationBytes+1 bytes
}

// MessageInvitation reads the first calendar part of a message (text/calendar,
// application/ics or an .ics file), downloading the body first when it is not
// stored. It returns ErrNoInvitation when the message has none.
func (s *Service) MessageInvitation(ctx context.Context, workspaceID, messageID string) (MessageInvitation, error) {
	if !id.IsValid(id.PrefixMessage, messageID) {
		return MessageInvitation{}, ErrMessageNotFound
	}
	row, err := s.store.Queries().GetMailMessage(ctx, sqlcgen.GetMailMessageParams{WorkspaceID: workspaceID, ID: messageID})
	if err != nil {
		return MessageInvitation{}, mapMessageRowError(err)
	}
	if !mayHaveCalendarPart(row) {
		return MessageInvitation{}, ErrNoInvitation
	}
	slots := s.partSlots()
	select {
	case slots <- struct{}{}:
	case <-ctx.Done():
		return MessageInvitation{}, ctx.Err()
	}
	defer func() { <-slots }()
	row, release, err := s.ensureMessageBodyHeld(ctx, workspaceID, messageID)
	if err != nil {
		return MessageInvitation{}, err
	}
	defer release()
	bs, err := s.BlobStore()
	if err != nil {
		return MessageInvitation{}, err
	}
	src, err := bs.Open(workspaceID, row.RawBlobSha256)
	if err != nil {
		return MessageInvitation{}, err
	}
	defer func() { _ = src.Close() }()
	data, found, err := readCalendarPart(src)
	if err != nil {
		return MessageInvitation{}, err
	}
	if !found {
		return MessageInvitation{}, ErrNoInvitation
	}
	acct, err := requireAccountTx(ctx, s.store.Queries(), workspaceID, row.MailAccountID)
	if err != nil {
		return MessageInvitation{}, err
	}
	var refs []string
	_ = json.Unmarshal([]byte(row.ReferencesJson), &refs)
	return MessageInvitation{
		MessageID: row.ID, AccountID: acct.ID, AccountEmail: acct.Email,
		AccountCanSend:  strings.TrimSpace(acct.SmtpHost) != "",
		From:            row.FromAddress,
		Subject:         row.Subject,
		MessageIDHeader: row.MessageIDHeader,
		References:      refs,
		Calendar:        data,
	}, nil
}

func mapMessageRowError(err error) error {
	if errors.Is(err, sql.ErrNoRows) {
		return ErrMessageNotFound
	}
	return err
}

// mayHaveCalendarPart rules out messages whose stored structure shows no
// calendar part, so most messages are answered without reading their body.
func mayHaveCalendarPart(row sqlcgen.MailMessage) bool {
	var atts []MailAttachmentMeta
	_ = json.Unmarshal([]byte(row.AttachmentsJson), &atts)
	return mayHaveCalendarPartFields(atts, row.BodyStructureJson)
}

func mayHaveCalendarPartFields(atts []MailAttachmentMeta, bodyStructureJSON string) bool {
	for _, att := range atts {
		if calendarPartType(strings.ToLower(att.ContentType), att.Filename) {
			return true
		}
	}
	var root bodyStructureNode
	if err := json.Unmarshal([]byte(bodyStructureJSON), &root); err != nil || root.Type == "" {
		return true // structure unknown: look at the body
	}
	var walk func(n bodyStructureNode) bool
	walk = func(n bodyStructureNode) bool {
		if len(n.Children) == 0 {
			name := n.Filename
			if name == "" {
				name = n.Params["name"]
			}
			return calendarPartType(strings.ToLower(n.Type+"/"+n.Subtype), name)
		}
		for _, child := range n.Children {
			if walk(child) {
				return true
			}
		}
		return false
	}
	return walk(root)
}

// attachmentsOrBodyStructureHasCalendarPart reports whether a stored message's
// known attachment inventory or serialized IMAP BODYSTRUCTURE explicitly
// contains a calendar part (text/calendar, application/ics, or .ics). Unlike
// mayHaveCalendarPartFields, an empty/unknown structure returns false so
// classification never produces false-positive Invites.
func attachmentsOrBodyStructureHasCalendarPart(attachmentsJSON, bodyStructureJSON string) bool {
	var atts []MailAttachmentMeta
	if json.Unmarshal([]byte(attachmentsJSON), &atts) == nil {
		for _, att := range atts {
			if calendarPartType(strings.ToLower(att.ContentType), att.Filename) {
				return true
			}
		}
	}
	var root bodyStructureNode
	if err := json.Unmarshal([]byte(bodyStructureJSON), &root); err != nil || root.Type == "" {
		return false
	}
	var walk func(n bodyStructureNode) bool
	walk = func(n bodyStructureNode) bool {
		if len(n.Children) == 0 {
			name := n.Filename
			if name == "" {
				name = n.Params["name"]
			}
			return calendarPartType(strings.ToLower(n.Type+"/"+n.Subtype), name)
		}
		for _, child := range n.Children {
			if walk(child) {
				return true
			}
		}
		return false
	}
	return walk(root)
}

func calendarPartType(contentType, filename string) bool {
	return contentType == "text/calendar" || contentType == "application/ics" ||
		strings.HasSuffix(strings.ToLower(filename), ".ics")
}

// readCalendarPart returns the first calendar part, preferring a
// text/calendar part with a method parameter as iMIP sends it. At most
// calendar.MaxInvitationBytes+1 bytes are read, so the parser can reject a
// larger part.
func readCalendarPart(src io.Reader) ([]byte, bool, error) {
	mr, err := gomail.CreateReader(src)
	if err != nil && !message.IsUnknownCharset(err) {
		return nil, false, nil
	}
	defer func() { _ = mr.Close() }()
	var fallback []byte
	for {
		p, nextErr := mr.NextPart()
		if errors.Is(nextErr, io.EOF) {
			break
		}
		if nextErr != nil && !(message.IsUnknownCharset(nextErr) && p != nil) {
			break
		}
		header, ok := p.Header.(interface {
			ContentType() (string, map[string]string, error)
		})
		if !ok {
			continue
		}
		contentType, params, _ := header.ContentType()
		filename := params["name"]
		if disposition := p.Header.Get("Content-Disposition"); disposition != "" {
			if _, dparams, err := mime.ParseMediaType(disposition); err == nil && dparams["filename"] != "" {
				filename = dparams["filename"]
			}
		}
		if !calendarPartType(strings.ToLower(contentType), filename) {
			continue
		}
		data, err := io.ReadAll(io.LimitReader(p.Body, calendar.MaxInvitationBytes+1))
		if err != nil {
			if errors.Is(err, ErrBlobCorrupt) {
				return nil, false, err
			}
			continue
		}
		if strings.EqualFold(contentType, "text/calendar") && params["method"] != "" {
			return data, true, nil
		}
		if fallback == nil {
			fallback = data
		}
	}
	return fallback, fallback != nil, nil
}

// InvitationReply is an iMIP answer to queue in the Outbox.
type InvitationReply struct {
	WorkspaceID string
	UserID      string
	AccountID   string
	To          MailAddress
	// Status is accepted, tentative or declined.
	Status   string
	Summary  string
	Calendar []byte // METHOD:REPLY iCalendar from calendar.BuildReply
	// InReplyTo and References thread the answer under the invitation.
	InReplyTo  string
	References []string
	// IdempotencyKey stops a second entry for the same answer.
	IdempotencyKey string
}

var replyVerbs = map[string]string{
	calendar.ParticipationAccepted:  "Accepted",
	calendar.ParticipationTentative: "Tentatively accepted",
	calendar.ParticipationDeclined:  "Declined",
}

// QueueInvitationReplyTx puts an iMIP REPLY in the Outbox inside the
// caller's transaction, to be sent at once: it has no Undo delay. A second
// call with the same IdempotencyKey returns the first entry and queues
// nothing. The Outbox change is published after the transaction commits.
func (s *Service) QueueInvitationReplyTx(ctx context.Context, q *sqlcgen.Queries, in InvitationReply) (sqlcgen.MailOutbox, error) {
	verb, ok := replyVerbs[in.Status]
	if !ok || len(in.Calendar) == 0 {
		return sqlcgen.MailOutbox{}, ErrInvalidCompose
	}
	if existing, found, err := outboxByKeyTx(ctx, q, in.WorkspaceID, in.IdempotencyKey); err != nil || found {
		return existing, err
	}
	user, err := q.GetUserWithWorkspaceByID(ctx, in.UserID)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && (user.Status != "active" || user.WorkspaceID != in.WorkspaceID)) {
		return sqlcgen.MailOutbox{}, ErrUnauthenticated
	}
	if err != nil {
		return sqlcgen.MailOutbox{}, err
	}
	acct, err := requireAccountTx(ctx, q, in.WorkspaceID, in.AccountID)
	if err != nil {
		return sqlcgen.MailOutbox{}, err
	}
	if strings.TrimSpace(acct.SmtpHost) == "" {
		return sqlcgen.MailOutbox{}, ErrSMTPNotConfigured
	}
	name := user.DisplayName
	if name == "" {
		name = acct.Email
	}
	summary := strings.TrimSpace(in.Summary)
	if summary == "" {
		summary = "(No title)"
	}
	now := s.clock.Now().UTC()
	subject := verb + ": " + summary
	built, err := BuildMessage(OutgoingMessage{
		From:           MailAddress{Name: user.DisplayName, Address: acct.Email},
		To:             []MailAddress{in.To},
		Subject:        subject,
		HTML:           "<p>" + html.EscapeString(name+" "+strings.ToLower(verb[:1])+verb[1:]+" this invitation: "+summary) + "</p>",
		Date:           now,
		InReplyTo:      in.InReplyTo,
		References:     in.References,
		Calendar:       in.Calendar,
		CalendarMethod: "REPLY",
	})
	if err != nil {
		return sqlcgen.MailOutbox{}, err
	}
	return s.queueAtOnceTx(ctx, q, in.WorkspaceID, acct.ID, acct.Email, in.IdempotencyKey, subject, built)
}
