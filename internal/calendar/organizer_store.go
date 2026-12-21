package calendar

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

// organizerSession caches per-transaction organizer identity lookups across
// multi-event writes (such as splitting a recurring series for "following").
type organizerSession struct {
	svc                 *Service
	workspaceID, userID string
	identityID          string
	// allowed restricts which attendees are emailed, or nil for all of them.
	allowed          map[string]bool
	sender           *InvitationSender
	identityEmails   map[string]bool
	identitiesLoaded bool
	selfAddrs        map[string]bool
	selfLoaded       bool
}

func (s *Service) newOrganizerSession(workspaceID string, origin Origin) *organizerSession {
	if !origin.Organizes() {
		return nil
	}
	o := &organizerSession{
		svc:         s,
		workspaceID: workspaceID,
		userID:      origin.userID,
		identityID:  origin.invitations.SendFrom,
	}
	if origin.invitations.SendTo != nil {
		o.allowed = map[string]bool{}
		for _, address := range origin.invitations.SendTo {
			o.allowed[AttendeeKey(address)] = true
		}
	}
	return o
}

// organizerMessages holds the iMIP messages computed for one write, queued
// once the event row has been persisted and has its new Version.
type organizerMessages struct {
	o      *organizerSession
	update OrganizerUpdate
}

// organizeWriteTx versions an event the User organizes before it is stored.
// eventID, fromCalendarID, and before are empty for a new event; an edit that
// moves the event names the Calendar it leaves.
func (o *organizerSession) writeTx(ctx context.Context, q *sqlcgen.Queries, calendarID, fromCalendarID, eventID, before string, payload Payload) (organizerMessages, Payload, error) {
	if o == nil {
		return organizerMessages{}, payload, nil
	}
	calendars := []string{calendarID}
	if fromCalendarID != "" && fromCalendarID != calendarID {
		calendars = append(calendars, fromCalendarID)
	}
	party, organizes, err := o.organizerTx(ctx, q, calendars, eventID, before, payload.Raw)
	if err != nil || !organizes {
		return organizerMessages{}, payload, err
	}
	selfAddrs, err := o.selfAddressesTx(ctx, q)
	if err != nil {
		return organizerMessages{}, payload, err
	}
	update, err := OrganizeWithSelf(before, payload.Raw, party, selfAddrs, o.svc.clock.Now())
	if err != nil {
		return organizerMessages{}, payload, FieldsError(err)
	}
	if update.Raw != payload.Raw {
		if payload, err = Create(update.Raw, "", Fields{}, o.svc.clock.Now()); err != nil {
			return organizerMessages{}, payload, FieldsError(err)
		}
	}
	return organizerMessages{o: o, update: update}, payload, nil
}

// deleteTx emails a cancellation to everyone invited to an event the User
// organizes, before the row is deleted.
func (o *organizerSession) deleteTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.CalendarEvent) error {
	if o == nil {
		return nil
	}
	party, organizes, err := o.organizerTx(ctx, q, []string{row.CalendarID}, row.ID, row.Ical, "")
	if err != nil || !organizes {
		return err
	}
	selfAddrs, err := o.selfAddressesTx(ctx, q)
	if err != nil {
		return err
	}
	update, err := OrganizeWithSelf(row.Ical, "", party, selfAddrs, o.svc.clock.Now())
	if err != nil {
		return FieldsError(err)
	}
	return organizerMessages{o: o, update: update}.queueTx(ctx, q, row.ID, "deleted", row.Summary)
}

// organizerTx reports whether the User organizes the event: it is and was on
// local Calendars, it is not a copy of someone else's invitation, and its
// ORGANIZER is none or one of the Workspace's own addresses. party is the
// identity to email from, or nil when nobody is emailed.
func (o *organizerSession) organizerTx(ctx context.Context, q *sqlcgen.Queries, calendarIDs []string, eventID, before, after string) (*Party, bool, error) {
	for _, calendarID := range calendarIDs {
		cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: o.workspaceID, ID: calendarID})
		if err != nil {
			return nil, false, err
		}
		if cal.SyncConnectionID.Valid || cal.ReadOnly {
			return nil, false, o.refuse("This Calendar's provider emails its attendees, so Outpost doesn't.")
		}
	}
	if eventID != "" {
		_, err := q.GetCalendarEventInvitation(ctx, sqlcgen.GetCalendarEventInvitationParams{WorkspaceID: o.workspaceID, EventID: eventID})
		if err == nil {
			return nil, false, o.refuse("You were invited to this event, so only its organizer can email the attendees.")
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return nil, false, err
		}
	}
	raw := before
	if raw == "" {
		raw = after
	}
	organizer := OrganizerAddress(raw)
	if organizer != "" {
		own, err := o.ownAddressTx(ctx, q, organizer)
		if err != nil {
			return nil, false, err
		}
		if !own {
			return nil, false, o.refuse("Someone else organizes this event, so only they can email the attendees.")
		}
	}
	if o.identityID == "" {
		return nil, true, nil
	}
	if o.sender == nil {
		sender, err := o.svc.mailer.SenderTx(ctx, q, o.workspaceID, o.userID, o.identityID)
		if err != nil {
			return nil, false, organizerSenderError(err)
		}
		o.sender = &sender
	}
	// Attendees know the event by the address that invited them: their
	// calendars turn away updates from any other organizer.
	if organizer != "" && selfAddressKey(organizer) != selfAddressKey(o.sender.From.Address) {
		return nil, false, httpx.NewProblem(422, "organizer_mismatch", "Send from "+organizer+", the address that invited the attendees.")
	}
	return &Party{Name: o.sender.From.Name, Address: o.sender.From.Address}, true, nil
}

// refuse turns down a save that asked to email attendees Outpost can't email.
// Without that ask the save goes ahead untouched.
func (o *organizerSession) refuse(detail string) error {
	if o.identityID == "" {
		return nil
	}
	return httpx.NewProblem(409, "cannot_send_invitations", detail)
}

func (o *organizerSession) selfAddressesTx(ctx context.Context, q *sqlcgen.Queries) (map[string]bool, error) {
	if !o.selfLoaded {
		addrs, err := o.svc.workspaceSelfAddressesTx(ctx, q, o.workspaceID)
		if err != nil {
			return nil, err
		}
		o.selfAddrs = addrs
		o.selfLoaded = true
	}
	return o.selfAddrs, nil
}

func (o *organizerSession) ownAddressTx(ctx context.Context, q *sqlcgen.Queries, address string) (bool, error) {
	if !o.identitiesLoaded {
		identities, err := q.ListMailIdentities(ctx, o.workspaceID)
		if err != nil {
			return false, err
		}
		o.identityEmails = make(map[string]bool, len(identities))
		for _, identity := range identities {
			o.identityEmails[selfAddressKey(identity.Email)] = true
		}
		o.identitiesLoaded = true
	}
	return o.identityEmails[selfAddressKey(address)], nil
}

// IdentityAddressKeys maps a list of Sending Identities to the AttendeeKey set
// used to match event organizer addresses.
func IdentityAddressKeys(identities []sqlcgen.MailIdentity) map[string]bool {
	keys := make(map[string]bool, len(identities))
	for _, identity := range identities {
		keys[AttendeeKey(identity.Email)] = true
	}
	return keys
}

// LostIdentityAddressKeys returns the AttendeeKey set of From addresses that
// belong to accountID and are not also provided by another Mail Account in the
// same Workspace.
func LostIdentityAddressKeys(identities []sqlcgen.MailIdentity, accountID string) map[string]bool {
	var onAccount, onOthers []sqlcgen.MailIdentity
	for _, identity := range identities {
		if identity.MailAccountID == accountID {
			onAccount = append(onAccount, identity)
		} else {
			onOthers = append(onOthers, identity)
		}
	}
	lost := IdentityAddressKeys(onAccount)
	for key := range IdentityAddressKeys(onOthers) {
		delete(lost, key)
	}
	return lost
}

// OrganizerAddressKey returns the normalized organizer address key for raw, or
// empty when the event names no valid ORGANIZER.
func OrganizerAddressKey(raw string) string {
	organizer := OrganizerAddress(raw)
	if organizer == "" {
		return ""
	}
	return AttendeeKey(organizer)
}

func organizerSenderError(err error) error {
	switch {
	case errors.Is(err, ErrMailUnavailable):
		return httpx.NewProblem(503, "service_unavailable", "Mail is unavailable.")
	case errors.Is(err, ErrSenderNotFound):
		return httpx.NewProblem(422, "invalid_sender", "That sending address isn't one of this Workspace's. Choose another.")
	case errors.Is(err, ErrSMTPNotConfigured):
		return httpx.NewProblem(422, "smtp_not_configured", "That address's Mail Account can't send mail. Choose another, or save without emailing.")
	}
	return err
}

// queueTx puts the write's invitation, update, and cancellation in the Mail
// Outbox inside the caller's transaction.
func (m organizerMessages) queueTx(ctx context.Context, q *sqlcgen.Queries, eventID, version, summary string) error {
	if m.o == nil || m.o.sender == nil {
		return nil
	}
	title := subjectTitle(summary)
	name := m.o.sender.From.Name
	if name == "" {
		name = m.o.sender.From.Address
	}
	type message struct {
		kind, method, subject, intro string
		to                           []string
	}
	messages := []message{
		{"invite", "REQUEST", "Invitation: " + title, name + " invited you to " + title + ".", m.update.Invite},
		{"update", "REQUEST", "Updated invitation: " + title, name + " changed " + title + ".", m.update.Update},
		{"cancel", "CANCEL", "Canceled: " + title, name + " canceled " + title + ".", m.update.Cancel},
	}
	for _, msg := range messages {
		msg.to = m.o.allowedOnly(msg.to)
		if len(msg.to) == 0 {
			continue
		}
		var data []byte
		var err error
		if msg.method == "CANCEL" {
			data, err = BuildCancel(m.update.Raw, msg.to, version == "deleted")
		} else {
			data, err = BuildRequest(m.update.Raw)
		}
		if err != nil {
			return FieldsError(err)
		}
		err = m.o.svc.mailer.QueueOrganizerMessageTx(ctx, q, OrganizerMessage{
			WorkspaceID:    m.o.workspaceID,
			Sender:         *m.o.sender,
			To:             msg.to,
			Subject:        msg.subject,
			Intro:          msg.intro,
			Calendar:       data,
			Method:         msg.method,
			IdempotencyKey: OutboxKeyPrefix + "org:" + eventID + ":" + version + ":" + msg.kind,
		})
		if err != nil {
			if errors.Is(err, ErrMailUnavailable) {
				return httpx.NewProblem(503, "service_unavailable", "Mail is unavailable.")
			}
			var invErr InvalidRecipientError
			if errors.As(err, &invErr) {
				return httpx.NewProblem(422, "invalid_calendar_event", "An attendee's address can't be emailed: "+invErr.Detail)
			}
			return err
		}
	}
	return nil
}

// allowedOnly keeps the attendees the User was shown.
func (o *organizerSession) allowedOnly(addresses []string) []string {
	if o.allowed == nil {
		return addresses
	}
	var out []string
	for _, address := range addresses {
		if o.allowed[AttendeeKey(address)] {
			out = append(out, address)
		}
	}
	return out
}

// subjectTitle is the event title as a mail subject shows it: one line, and
// short enough for any title an imported event carries.
func subjectTitle(summary string) string {
	title := strings.Join(strings.Fields(summary), " ")
	if title == "" {
		return "(No title)"
	}
	const most = 200
	if runes := []rune(title); len(runes) > most {
		title = strings.TrimSpace(string(runes[:most])) + "…"
	}
	return title
}
