package calendar

import (
	"context"
	"errors"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// ErrInvalidOrigin is returned when a Calendar event write receives a zero or
// otherwise invalid Origin. Every event write must supply an explicit Origin
// constructed by one of the Origin* functions.
var ErrInvalidOrigin = errors.New("calendar: missing or invalid write origin")

// ErrMCPAttendeesForbidden is returned when an OriginKindMCP write attempts to
// create, edit, move, delete, duplicate, or answer an event that has attendees
// (either in the stored event or in the resulting event).
var ErrMCPAttendeesForbidden = errors.New("calendar: MCP cannot create, modify, move, or delete events with attendees")

// OriginKind identifies which subsystem is performing a Calendar event write.
// The zero value is invalid and rejected by every write method.
type OriginKind uint8

const (
	originInvalid OriginKind = iota

	// OriginKindUser is a User's direct create, edit, or delete through the
	// Calendar API. It versions events the User organizes, optionally queues
	// organizer iMIP emails, pushes synced Calendars to their provider, and
	// rejects read-only Calendars.
	OriginKindUser

	// OriginKindDAV is an embedded CalDAV client PUT or DELETE. It pushes
	// synced Calendars to their provider, rejects read-only Calendars, and
	// never runs organizer versioning or organizer emails.
	OriginKindDAV

	// OriginKindImport is an iCalendar import, event duplication, or conflict
	// copy. It pushes synced Calendars to their provider, rejects read-only
	// Calendars, and never runs organizer versioning or organizer emails.
	OriginKindImport

	// OriginKindInvitation is an email invitation response or application
	// (iMIP). It pushes synced Calendars to their provider, rejects read-only
	// Calendars, and never runs organizer versioning or organizer emails.
	OriginKindInvitation

	// OriginKindProviderMirror is a provider sync pull, remote conflict
	// reconciliation, explicit-push conflict resolution, or disconnect cleanup.
	// It never echoes pushes back to the provider, allows read-only Calendars,
	// and never runs organizer versioning or organizer emails.
	OriginKindProviderMirror

	// OriginKindSubscription is a read-only iCalendar feed subscription sync.
	// It writes to the subscription's read-only Calendar without pushing to a
	// provider or running organizer versioning/emails.
	OriginKindSubscription

	// OriginKindRestore restores a trashed event back into its Calendar. It
	// pushes synced Calendars to their provider, rejects read-only Calendars,
	// and stays quiet without emailing attendees.
	OriginKindRestore

	// OriginKindMCP is an MCP client's create, edit, move, or delete on a
	// personal attendee-free event. It pushes synced Calendars to their
	// provider, rejects read-only Calendars, moves deleted events to restorable
	// Calendar Trash, never runs organizer versioning or organizer emails, and
	// rejects any write whenever either the stored event or the resulting event
	// has attendees (uniformly across local and synced Calendars).
	OriginKindMCP
)

// InvitationOptions configures optional organizer iMIP emailing for a User API
// create, edit, or delete.
type InvitationOptions struct {
	// SendFrom is the Sending Identity ID (sid_...) to email attendees from.
	// Empty saves without emailing anyone.
	SendFrom string
	// SendTo restricts emails to these attendee addresses. Nil emails every
	// affected attendee; a non-nil empty slice emails nobody.
	SendTo []string
}

// Origin describes why a Calendar event write is happening and governs write
// side effects (organizer versioning/emailing, provider outbox queueing, and
// read-only Calendar enforcement). Its zero value is invalid and rejected.
type Origin struct {
	kind        OriginKind
	userID      string
	invitations InvitationOptions
}

// OriginUser builds the write Origin for a User's direct Calendar API create,
// edit, or delete. userID must be non-empty.
func OriginUser(userID string, invitations InvitationOptions) Origin {
	var sendTo []string
	if invitations.SendTo != nil {
		sendTo = append([]string{}, invitations.SendTo...)
	}
	return Origin{
		kind:   OriginKindUser,
		userID: userID,
		invitations: InvitationOptions{
			SendFrom: invitations.SendFrom,
			SendTo:   sendTo,
		},
	}
}

// OriginDAV builds the write Origin for an embedded CalDAV PUT or DELETE.
func OriginDAV() Origin {
	return Origin{kind: OriginKindDAV}
}

// OriginImport builds the write Origin for an iCalendar import, event
// duplication, or conflict-copy creation.
func OriginImport() Origin {
	return Origin{kind: OriginKindImport}
}

// OriginInvitation builds the write Origin for answering or applying an email
// invitation (iMIP) or synced Calendar invitation response.
func OriginInvitation() Origin {
	return Origin{kind: OriginKindInvitation}
}

// OriginProviderMirror builds the write Origin for provider sync pulls,
// conflict resolution that mirrors remote or explicit-push state, and
// disconnect cleanup.
func OriginProviderMirror() Origin {
	return Origin{kind: OriginKindProviderMirror}
}

// OriginSubscription builds the write Origin for read-only iCalendar feed
// subscription refreshes.
func OriginSubscription() Origin {
	return Origin{kind: OriginKindSubscription}
}

// OriginRestore builds the write Origin for restoring a trashed event back
// into its Calendar.
func OriginRestore() Origin {
	return Origin{kind: OriginKindRestore}
}

// OriginMCP builds the write Origin for an MCP client's Calendar create, edit,
// move, or delete. userID must be non-empty.
func OriginMCP(userID string) Origin {
	return Origin{
		kind:   OriginKindMCP,
		userID: userID,
	}
}

// Kind returns the Origin's kind (or 0 for an invalid zero Origin).
func (o Origin) Kind() OriginKind {
	return o.kind
}

// UserID returns the acting User ID for OriginKindUser and OriginKindMCP writes.
func (o Origin) UserID() string {
	return o.userID
}

// Validate rejects a zero or malformed Origin.
func (o Origin) Validate() error {
	switch o.kind {
	case OriginKindUser, OriginKindMCP:
		if strings.TrimSpace(o.userID) == "" {
			return ErrInvalidOrigin
		}
		return nil
	case OriginKindDAV, OriginKindImport, OriginKindInvitation, OriginKindProviderMirror, OriginKindSubscription, OriginKindRestore:
		return nil
	default:
		return ErrInvalidOrigin
	}
}

// Organizes reports whether writes with this Origin run organizer versioning
// and optional organizer iMIP emailing.
func (o Origin) Organizes() bool {
	return o.kind == OriginKindUser
}

// PushesToProvider reports whether writes on synced Calendars with this Origin
// enqueue outbound provider sync pushes.
func (o Origin) PushesToProvider() bool {
	switch o.kind {
	case OriginKindUser, OriginKindDAV, OriginKindImport, OriginKindInvitation, OriginKindRestore, OriginKindMCP:
		return true
	default:
		return false
	}
}

// AllowsReadOnlyCalendar reports whether this Origin may write to a Calendar
// marked read_only (provider mirrors and feed subscriptions).
func (o Origin) AllowsReadOnlyCalendar() bool {
	return o.kind == OriginKindProviderMirror || o.kind == OriginKindSubscription
}

// TrashesOnDelete reports whether deleting an event with this Origin moves it
// into restorable Calendar Trash instead of erasing it immediately.
func (o Origin) TrashesOnDelete() bool {
	return o.kind == OriginKindUser || o.kind == OriginKindDAV || o.kind == OriginKindMCP
}

// checkMCPAttendeesAllowed enforces the MCP attendee safety wall across stored
// and resulting iCalendar payloads, honoring external-guest status so MCP is
// not blocked on solo Google/CalDAV-synced events that only list the User as
// attendee. Any payload with an external guest, an external organizer (received
// invitation), or unparseable iCalendar fails closed with ErrMCPAttendeesForbidden
// or FieldsError.
func checkMCPAttendeesAllowed(origin Origin, selfAddrs map[string]bool, receivedInvitation bool, payloads ...string) error {
	if origin.Kind() != OriginKindMCP {
		return nil
	}
	for _, raw := range payloads {
		has, err := CalendarHasExternalParticipants(raw, selfAddrs, receivedInvitation)
		if err != nil {
			return FieldsError(err)
		}
		if has {
			return ErrMCPAttendeesForbidden
		}
	}
	return nil
}

// checkMCPAttendeesAllowedTx resolves the Workspace's self addresses (and
// optional local received-invitation status for eventID) before enforcing
// checkMCPAttendeesAllowed. Non-MCP origins short-circuit with zero DB queries.
func (s *Service) checkMCPAttendeesAllowedTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, workspaceID, eventID string, payloads ...string) error {
	if origin.Kind() != OriginKindMCP {
		return nil
	}
	selfAddrs, opts, err := s.eventSelfContextTx(ctx, q, workspaceID, "", eventID)
	if err != nil {
		return err
	}
	return checkMCPAttendeesAllowed(origin, selfAddrs, opts.ReceivedInvitation, payloads...)
}
