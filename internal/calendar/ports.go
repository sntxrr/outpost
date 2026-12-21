package calendar

import (
	"context"
	"errors"
	"net/url"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

var (
	// ErrSenderNotFound reports that a requested Sending Identity does not exist
	// in the Workspace.
	ErrSenderNotFound = errors.New("calendar: sending identity not found")
	// ErrSMTPNotConfigured reports that a Mail Account has no SMTP host set up
	// to send invitations or replies.
	ErrSMTPNotConfigured = errors.New("calendar: smtp not configured")
	// ErrMailUnavailable reports that the Mail service is unavailable to queue
	// calendar invitation messages.
	ErrMailUnavailable = errors.New("calendar: mail unavailable")
	// ErrAccountNotFound reports that the Mail Account behind an invitation does
	// not exist.
	ErrAccountNotFound = errors.New("calendar: mail account not found")
)

// InvalidRecipientError carries a compose validation detail from the Mail
// Outbox when an attendee or organizer address cannot be emailed.
type InvalidRecipientError struct {
	Detail string
}

func (e InvalidRecipientError) Error() string {
	return e.Detail
}

// ProviderOutbox records outbound provider sync pushes inside the same SQLite
// write transaction as a Calendar event mutation and reports upload state on
// event reads.
type ProviderOutbox interface {
	OnEventUpsertTx(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent) error
	OnEventDeleteTx(ctx context.Context, q *sqlcgen.Queries, event sqlcgen.CalendarEvent) error
	EventSyncStateTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, eventID string) (state, detail string, err error)
	HasPendingEventDeleteTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID, eventID string) (bool, error)
}

// NopProviderOutbox is an explicit no-op ProviderOutbox for callers and tests
// with no outbound provider sync configured.
type NopProviderOutbox struct{}

func (NopProviderOutbox) OnEventUpsertTx(context.Context, *sqlcgen.Queries, sqlcgen.CalendarEvent) error {
	return nil
}

func (NopProviderOutbox) OnEventDeleteTx(context.Context, *sqlcgen.Queries, sqlcgen.CalendarEvent) error {
	return nil
}

func (NopProviderOutbox) EventSyncStateTx(context.Context, *sqlcgen.Queries, string, string) (string, string, error) {
	return "", "", nil
}

func (NopProviderOutbox) HasPendingEventDeleteTx(context.Context, *sqlcgen.Queries, string, string, string) (bool, error) {
	return false, nil
}

// InvitationSender identifies a validated Sending Identity for organizer iMIP
// emails.
type InvitationSender struct {
	IdentityID string
	AccountID  string
	From       Party
	ReplyTo    []Party
}

// OrganizerMessage is a Calendar iMIP REQUEST, CANCEL, COUNTER or
// DECLINECOUNTER to queue in the Mail Outbox inside the event write
// transaction.
type OrganizerMessage struct {
	WorkspaceID    string
	Sender         InvitationSender
	To             []string
	Subject        string
	Intro          string
	Calendar       []byte
	Method         string
	InReplyTo      string
	References     []string
	IdempotencyKey string
}

// InvitationReplyMessage is an attendee's iMIP REPLY to queue in the Mail
// Outbox inside the event response transaction.
type InvitationReplyMessage struct {
	WorkspaceID    string
	UserID         string
	AccountID      string
	To             Party
	Status         string
	Summary        string
	Calendar       []byte
	InReplyTo      string
	References     []string
	IdempotencyKey string
}

// InvitationMailer is the narrow Mail seam Calendar uses to validate Sending
// Identities and queue organizer iMIP messages and attendee replies inside the
// same SQLite transaction as the Calendar event mutation.
type InvitationMailer interface {
	SenderTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, userID, identityID string) (InvitationSender, error)
	QueueOrganizerMessageTx(ctx context.Context, q *sqlcgen.Queries, msg OrganizerMessage) error
	QueueInvitationReplyTx(ctx context.Context, q *sqlcgen.Queries, msg InvitationReplyMessage) error
}

// NopInvitationMailer reports Mail as unavailable when no Mail service is wired.
type NopInvitationMailer struct{}

func (NopInvitationMailer) SenderTx(context.Context, *sqlcgen.Queries, string, string, string) (InvitationSender, error) {
	return InvitationSender{}, ErrMailUnavailable
}

func (NopInvitationMailer) QueueOrganizerMessageTx(context.Context, *sqlcgen.Queries, OrganizerMessage) error {
	return ErrMailUnavailable
}

func (NopInvitationMailer) QueueInvitationReplyTx(context.Context, *sqlcgen.Queries, InvitationReplyMessage) error {
	return ErrMailUnavailable
}

// FeedValidators carries conditional HTTP validators for a subscribed iCalendar
// feed.
type FeedValidators struct {
	URLHash      string
	ETag         string
	LastModified string
}

// Feed is the parsed result of fetching one iCalendar subscription URL.
type Feed struct {
	Events     []Payload
	Validators FeedValidators
	Unchanged  bool
}

// FeedFetcher fetches and parses a remote iCalendar feed under the Instance's
// SSRF outbound policy.
type FeedFetcher interface {
	FetchFeed(ctx context.Context, policy outbound.Policy, source *url.URL, previous FeedValidators) (Feed, error)
}

// SelfAddressResolver returns the Workspace's known self email addresses
// (Workspace Sending Identities and synced Calendar account emails) inside the
// caller's database transaction so internal/calendar never imports
// internal/mail or internal/syncconn.
type SelfAddressResolver interface {
	SelfAddressesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) ([]string, error)
}

// SelfAddressResolverFunc adapts a function to SelfAddressResolver.
type SelfAddressResolverFunc func(ctx context.Context, q *sqlcgen.Queries, workspaceID string) ([]string, error)

func (f SelfAddressResolverFunc) SelfAddressesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) ([]string, error) {
	return f(ctx, q, workspaceID)
}

// EventFollowAction controls how Tasks following a User-deleted event are handled.
type EventFollowAction string

const (
	// EventFollowActionKeep detaches following Tasks cleanly while preserving
	// their last due date ("Delete event only").
	EventFollowActionKeep EventFollowAction = "keep"
	// EventFollowActionDelete moves following Tasks (and their Subtasks) to
	// Trash ("Delete event and task(s)").
	EventFollowActionDelete EventFollowAction = "delete"
)

// EventFollowHook receives transactional notifications whenever a Calendar
// event is inserted, replaced, split ("this and following"), or deleted through
// Service's canonical write boundary (InsertEventTx, ReplaceEventTx, DeleteEventTx),
// covering all six Calendar Origins and whole-calendar disconnect cascades.
type EventFollowHook interface {
	OnCalendarEventUpsertTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, row sqlcgen.CalendarEvent) error
	OnCalendarEventSplitTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, pastRow, futureRow sqlcgen.CalendarEvent) error
	OnCalendarEventDeleteTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, row sqlcgen.CalendarEvent, action EventFollowAction) error
	CountFollowingTasksTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, row sqlcgen.CalendarEvent) (int64, error)
}
