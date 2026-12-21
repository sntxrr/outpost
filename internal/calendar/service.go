package calendar

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"strconv"
	"sync"

	sqlite "modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// OutboxKeyPrefix starts the idempotency key of every Mail Outbox entry
// queued by Calendar (invitations, updates, cancellations, and replies).
const OutboxKeyPrefix = "imip:"

// Options configures the stateful Calendar Service. All collaborators and
// event callbacks (except Clock and Logger, which default to RealClock and
// slog.Default) are required so callers cannot pass partial dependency structs
// with nil function fields.
type Options struct {
	Store               *db.Store
	Crypto              *crypto.Service
	Jobs                *jobs.Manager
	Clock               clock.Clock
	Logger              *slog.Logger
	AuthorizeMutation   httpx.AuthorizeMutationFunc
	ProviderOutbox      ProviderOutbox
	InvitationMailer    InvitationMailer
	FeedFetcher         FeedFetcher
	SelfAddressResolver SelfAddressResolver
	ProviderNetwork     outbound.Network
	OnWorkspaceChange   func(wsync.Change)
	OnSyncStatus        func(workspaceID, connectionID, state, detail string)
	OnSyncActivity      func(items, errs int64)
}

// Service owns stateful Calendar persistence, recurrence mutation, FTS5 search,
// workspace change recording, import/export, and Calendar background jobs.
type Service struct {
	store             *db.Store
	crypto            *crypto.Service
	jobs              *jobs.Manager
	clock             clock.Clock
	logger            *slog.Logger
	authorize         httpx.AuthorizeMutationFunc
	outbox            ProviderOutbox
	mailer            InvitationMailer
	feedFetcher       FeedFetcher
	selfResolver      SelfAddressResolver
	providerNetwork   outbound.Network
	onWorkspaceChange func(wsync.Change)
	onSyncStatus      func(workspaceID, connectionID, state, detail string)
	onSyncActivity    func(items, errs int64)
	hookMu            sync.RWMutex
	eventFollowHook   EventFollowHook
}

// NewService constructs a Calendar Service with explicit typed dependencies.
func NewService(opts Options) (*Service, error) {
	if opts.Store == nil {
		return nil, errors.New("calendar: db store is required")
	}
	if opts.Crypto == nil {
		return nil, errors.New("calendar: crypto service is required")
	}
	if opts.Jobs == nil {
		return nil, errors.New("calendar: jobs manager is required")
	}
	if opts.AuthorizeMutation == nil {
		return nil, errors.New("calendar: authorize mutation callback is required")
	}
	if opts.ProviderOutbox == nil {
		return nil, errors.New("calendar: provider outbox is required")
	}
	if opts.InvitationMailer == nil {
		return nil, errors.New("calendar: invitation mailer is required")
	}
	if opts.FeedFetcher == nil {
		return nil, errors.New("calendar: feed fetcher is required")
	}
	if opts.OnWorkspaceChange == nil {
		return nil, errors.New("calendar: onWorkspaceChange callback is required")
	}
	if opts.OnSyncStatus == nil {
		return nil, errors.New("calendar: onSyncStatus callback is required")
	}
	if opts.OnSyncActivity == nil {
		return nil, errors.New("calendar: onSyncActivity callback is required")
	}
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		store:             opts.Store,
		crypto:            opts.Crypto,
		jobs:              opts.Jobs,
		clock:             clk,
		logger:            logger,
		authorize:         opts.AuthorizeMutation,
		outbox:            opts.ProviderOutbox,
		mailer:            opts.InvitationMailer,
		feedFetcher:       opts.FeedFetcher,
		selfResolver:      opts.SelfAddressResolver,
		providerNetwork:   opts.ProviderNetwork,
		onWorkspaceChange: opts.OnWorkspaceChange,
		onSyncStatus:      opts.OnSyncStatus,
		onSyncActivity:    opts.OnSyncActivity,
	}, nil
}

// Store returns the Service's underlying database Store.
func (s *Service) Store() *db.Store {
	return s.store
}

// Clock returns the Service's Clock.
func (s *Service) Clock() clock.Clock {
	return s.clock
}

// SetEventFollowHook registers a transactional hook notified on every canonical
// Calendar event insert, replace, or delete (and consulted for following-task
// counts on event reads).
func (s *Service) SetEventFollowHook(hook EventFollowHook) {
	s.hookMu.Lock()
	s.eventFollowHook = hook
	s.hookMu.Unlock()
}

func (s *Service) getEventFollowHook() EventFollowHook {
	s.hookMu.RLock()
	h := s.eventFollowHook
	s.hookMu.RUnlock()
	return h
}

// writeTx authorizes p inside a SQLite write transaction and executes work.
func (s *Service) writeTx(ctx context.Context, p *authctx.Principal, work func(context.Context, *sqlcgen.Queries, string) error) error {
	if p == nil {
		return authctx.ErrUnauthenticated
	}
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorize(ctx, q, p, false, false); err != nil {
			return err
		}
		return work(ctx, q, p.WorkspaceID)
	})
	return MapError(err)
}

// RecordChangeTx appends a Calendar-pillar change to workspace_changes inside
// the caller's write transaction and schedules post-commit notification.
func (s *Service) RecordChangeTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, kind, resourceID, parent, etag string, op wsync.Op) error {
	change, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID:  workspaceID,
		Pillar:       "calendar",
		ResourceType: kind,
		ResourceID:   resourceID,
		ParentID:     parent,
		ETag:         etag,
		Op:           op,
	})
	if err != nil {
		return err
	}
	cb := s.onWorkspaceChange
	db.AfterCommit(ctx, func() {
		cb(change)
	})
	return nil
}

// RecordEventUpsertTx appends a Calendar event upsert change in the caller's
// transaction.
func (s *Service) RecordEventUpsertTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.CalendarEvent) error {
	return s.RecordChangeTx(ctx, q, row.WorkspaceID, "event", row.ID, row.CalendarID, CollectionETag(row.ID, row.Version), wsync.OpUpsert)
}

// MapError maps SQLite and Calendar domain errors to leaf httpx.Problem values
// while leaving authentication and unexpected errors untouched for callers.
func MapError(err error) error {
	if err == nil {
		return nil
	}
	var p *httpx.Problem
	if errors.As(err, &p) {
		return p
	}
	if errors.Is(err, sql.ErrNoRows) {
		return httpx.NewProblem(404, "not_found", "Calendar item not found.")
	}
	var sqlErr *sqlite.Error
	if errors.As(err, &sqlErr) && sqlErr.Code() == sqlite3.SQLITE_CONSTRAINT_UNIQUE {
		return httpx.NewProblem(409, "duplicate_event_uid", "The Calendar already contains an event with this UID.")
	}
	return err
}

// FieldsError maps iCalendar field validation errors to leaf httpx.Problem
// responses.
func FieldsError(err error) error {
	if errors.Is(err, ErrRecurring) {
		return httpx.NewProblem(409, "recurring_event", err.Error())
	}
	return httpx.NewProblem(422, "invalid_calendar_event", err.Error())
}

// OccurrenceError maps recurrence occurrence mutation errors to leaf
// httpx.Problem responses.
func OccurrenceError(err error) error {
	switch {
	case errors.Is(err, ErrOccurrenceNotFound):
		return httpx.NewProblem(404, "occurrence_not_found", err.Error())
	case errors.Is(err, ErrSeriesSplit):
		return httpx.NewProblem(409, "unsupported_recurrence_change", err.Error())
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return err
	default:
		return FieldsError(err)
	}
}

// CheckETag enforces If-Match precondition matching on Calendar resources.
func CheckETag(match, current string) error {
	if match == "" {
		return httpx.NewProblem(428, "precondition_required", "Supply the current ETag in If-Match.")
	}
	if match != current {
		return httpx.NewProblem(412, "precondition_failed", "This item changed. Reload it and try again.")
	}
	return nil
}

// ReadCursor decodes and validates a Calendar pagination cursor.
func ReadCursor(after string, prefix id.Prefix) (pagination.Cursor, error) {
	if after == "" {
		return pagination.Cursor{}, nil
	}
	cursor, err := pagination.DecodeCursor(after)
	if err == nil {
		_, err = id.Parse(prefix, cursor.ID)
	}
	if err != nil {
		return pagination.Cursor{}, httpx.NewProblem(422, "invalid_cursor", "Invalid Calendar cursor.")
	}
	return cursor, nil
}

// RequireWritableCalendarTx verifies calendarID is a valid Calendar ID in
// workspaceID and is not read-only.
func RequireWritableCalendarTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID string) error {
	if _, err := id.Parse(id.PrefixCalendar, calendarID); err != nil {
		return httpx.NewProblem(422, "invalid_calendar_event", "Supply a valid Calendar ID.")
	}
	row, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: workspaceID, ID: calendarID})
	if err == nil && row.ReadOnly {
		return httpx.NewProblem(403, "read_only_calendar", "This Calendar is read-only.")
	}
	return err
}

// NextColorTx returns the first palette colour no Calendar in workspace uses.
func NextColorTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (string, error) {
	colors, err := q.ListCalendarColors(ctx, workspaceID)
	if err != nil {
		return "", err
	}
	return NextColor(colors), nil
}

// DAVEventName returns the DAV member filename for an event.
func DAVEventName(eventID string, name sql.NullString) string {
	if name.Valid {
		return name.String
	}
	return eventID + ".ics"
}

// EventVersionKey formats an event's monotonic version for idempotency keys.
func EventVersionKey(row sqlcgen.CalendarEvent) string {
	return strconv.FormatInt(row.Version, 10)
}
