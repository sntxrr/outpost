package calendar_test

import (
	"context"
	"database/sql"
	"errors"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type outboxCall struct {
	op         string
	calendarID string
	eventID    string
	summary    string
}

type recordingOutbox struct {
	mu           sync.Mutex
	calls        []outboxCall
	upsertErr    error
	deleteErr    error
	syncState    map[string][2]string
	failOnUpsert func(sqlcgen.CalendarEvent) error
}

func (o *recordingOutbox) OnEventUpsertTx(_ context.Context, _ *sqlcgen.Queries, event sqlcgen.CalendarEvent) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.calls = append(o.calls, outboxCall{op: "upsert", calendarID: event.CalendarID, eventID: event.ID, summary: event.Summary})
	if o.failOnUpsert != nil {
		return o.failOnUpsert(event)
	}
	return o.upsertErr
}

func (o *recordingOutbox) OnEventDeleteTx(_ context.Context, _ *sqlcgen.Queries, event sqlcgen.CalendarEvent) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.calls = append(o.calls, outboxCall{op: "delete", calendarID: event.CalendarID, eventID: event.ID, summary: event.Summary})
	return o.deleteErr
}

func (o *recordingOutbox) EventSyncStateTx(_ context.Context, _ *sqlcgen.Queries, _, eventID string) (string, string, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if pair, ok := o.syncState[eventID]; ok {
		return pair[0], pair[1], nil
	}
	return "", "", nil
}

func (o *recordingOutbox) HasPendingEventDeleteTx(_ context.Context, _ *sqlcgen.Queries, _, _, _ string) (bool, error) {
	return false, nil
}

func (o *recordingOutbox) reset() {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.calls = nil
	o.upsertErr = nil
	o.deleteErr = nil
	o.failOnUpsert = nil
}

func (o *recordingOutbox) snapshot() []outboxCall {
	o.mu.Lock()
	defer o.mu.Unlock()
	return append([]outboxCall(nil), o.calls...)
}

type recordingMailer struct {
	mu        sync.Mutex
	sender    calendar.InvitationSender
	senderErr error
	orgMsgs   []calendar.OrganizerMessage
	orgErr    error
	replies   []calendar.InvitationReplyMessage
	replyErr  error
}

func (m *recordingMailer) SenderTx(_ context.Context, _ *sqlcgen.Queries, _, _, identityID string) (calendar.InvitationSender, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.senderErr != nil {
		return calendar.InvitationSender{}, m.senderErr
	}
	if m.sender.IdentityID != "" && m.sender.IdentityID != identityID {
		return calendar.InvitationSender{}, calendar.ErrSenderNotFound
	}
	return m.sender, nil
}

func (m *recordingMailer) QueueOrganizerMessageTx(_ context.Context, _ *sqlcgen.Queries, msg calendar.OrganizerMessage) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.orgMsgs = append(m.orgMsgs, msg)
	return m.orgErr
}

func (m *recordingMailer) QueueInvitationReplyTx(_ context.Context, _ *sqlcgen.Queries, msg calendar.InvitationReplyMessage) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.replies = append(m.replies, msg)
	return m.replyErr
}

func (m *recordingMailer) reset() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.orgMsgs = nil
	m.orgErr = nil
	m.replies = nil
	m.replyErr = nil
	m.senderErr = nil
}

func (m *recordingMailer) organizerMessages() []calendar.OrganizerMessage {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]calendar.OrganizerMessage(nil), m.orgMsgs...)
}

type fakeFeedFetcher struct {
	mu   sync.Mutex
	feed calendar.Feed
	err  error
}

func (f *fakeFeedFetcher) FetchFeed(_ context.Context, _ outbound.Policy, _ *url.URL, _ calendar.FeedValidators) (calendar.Feed, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.feed, f.err
}

type testHarness struct {
	store     *db.Store
	clk       *clock.FakeClock
	cryptoSvc *crypto.Service
	jobsMgr   *jobs.Manager
	outbox    *recordingOutbox
	mailer    *recordingMailer
	fetcher   *fakeFeedFetcher
	svc       *calendar.Service
	principal *authctx.Principal

	mu      sync.Mutex
	changes []wsync.Change
}

func newTestHarness(t *testing.T) *testHarness {
	t.Helper()
	ctx := t.Context()
	clk := clock.NewFake(time.Date(2027, 4, 10, 9, 0, 0, 0, time.UTC))
	dir := t.TempDir()
	store := dbtest.Open(t, db.OpenOptions{DataDir: dir, Clock: clk})

	ring, err := crypto.LoadKeyRingWithAutoGenerate("", "", dir, true)
	if err != nil {
		t.Fatalf("load keyring: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, clk)
	if err != nil {
		t.Fatalf("new crypto service: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)
	if err := cryptoSvc.EnsureInstanceDEK(ctx); err != nil {
		t.Fatalf("ensure instance DEK: %v", err)
	}

	userID, err := id.New(id.PrefixUser)
	if err != nil {
		t.Fatalf("new user id: %v", err)
	}
	wsID := "ws_" + strings.TrimPrefix(userID, "usr_")
	nowStr := db.FormatTime(clk.Now())
	acctID := id.MustNew(id.PrefixMailAccount)
	identID := id.MustNew(id.PrefixSendingIdentity)
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID:           userID,
			Email:        "alice@example.com",
			Username:     "alice",
			DisplayName:  "Alice",
			PasswordHash: sql.NullString{String: "hash", Valid: true},
			IsAdmin:      1,
			Status:       "active",
			StorageSlug:  "alice",
			CreatedAt:    nowStr,
			UpdatedAt:    nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID:        wsID,
			UserID:    userID,
			CreatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.CreateMailAccount(ctx, sqlcgen.CreateMailAccountParams{
			ID: acctID, WorkspaceID: wsID, Name: "Alice", Email: "alice@example.com",
			Color: "#3b82f6", Provider: "custom", Protocol: "imap", AuthKind: "password",
			ImapHost: "imap.example.com", ImapPort: 993, ImapSecurity: "tls", ImapUsername: "alice",
			SmtpHost: "smtp.example.com", SmtpPort: 587, SmtpSecurity: "starttls", SmtpUsername: "alice",
			CredentialCipher: "sealed", State: "ready", CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		identities, err := q.ListMailIdentities(ctx, wsID)
		if err != nil {
			return err
		}
		if len(identities) > 0 {
			identID = identities[0].ID
			return nil
		}
		_, err = q.CreateMailIdentity(ctx, sqlcgen.CreateMailIdentityParams{
			ID: identID, WorkspaceID: wsID, MailAccountID: acctID,
			Email: "alice@example.com", DisplayName: "Alice", CreatedAt: nowStr, UpdatedAt: nowStr,
		})
		return err
	}); err != nil {
		t.Fatalf("seed user/workspace/identity: %v", err)
	}
	if err := cryptoSvc.EnsureMissingUserDEKs(ctx); err != nil {
		t.Fatalf("ensure user DEK: %v", err)
	}

	jobsMgr, err := jobs.NewManager(jobs.Options{Store: store, Clock: clk})
	if err != nil {
		t.Fatalf("new jobs manager: %v", err)
	}

	outbox := &recordingOutbox{syncState: map[string][2]string{}}
	mailer := &recordingMailer{
		sender: calendar.InvitationSender{
			IdentityID: identID,
			AccountID:  acctID,
			From:       calendar.Party{Name: "Alice", Address: "alice@example.com"},
		},
	}
	fetcher := &fakeFeedFetcher{}
	h := &testHarness{
		store:     store,
		clk:       clk,
		cryptoSvc: cryptoSvc,
		jobsMgr:   jobsMgr,
		outbox:    outbox,
		mailer:    mailer,
		fetcher:   fetcher,
		principal: &authctx.Principal{UserID: userID, WorkspaceID: wsID, AuthKind: authctx.AuthKindSession},
	}

	svc, err := calendar.NewService(calendar.Options{
		Store:  store,
		Crypto: cryptoSvc,
		Jobs:   jobsMgr,
		Clock:  clk,
		AuthorizeMutation: func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error {
			return nil
		},
		ProviderOutbox:   outbox,
		InvitationMailer: mailer,
		FeedFetcher:      fetcher,
		SelfAddressResolver: calendar.SelfAddressResolverFunc(func(ctx context.Context, q *sqlcgen.Queries, workspaceID string) ([]string, error) {
			identities, err := q.ListMailIdentities(ctx, workspaceID)
			if err != nil {
				return nil, err
			}
			syncedLabels, err := q.ListSyncedCalendarAccountAddresses(ctx, workspaceID)
			if err != nil {
				return nil, err
			}
			addrs := make([]string, 0, len(identities)+len(syncedLabels))
			for _, ident := range identities {
				if trimmed := strings.TrimSpace(ident.Email); trimmed != "" {
					addrs = append(addrs, trimmed)
				}
			}
			for _, label := range syncedLabels {
				if trimmed := strings.TrimSpace(label); trimmed != "" && calendar.ValidAttendee(trimmed) {
					addrs = append(addrs, trimmed)
				}
			}
			return addrs, nil
		}),
		OnWorkspaceChange: func(ch wsync.Change) {
			h.mu.Lock()
			defer h.mu.Unlock()
			h.changes = append(h.changes, ch)
		},
		OnSyncStatus:   func(string, string, string, string) {},
		OnSyncActivity: func(int64, int64) {},
	})
	if err != nil {
		t.Fatalf("new calendar service: %v", err)
	}
	h.svc = svc
	return h
}

func (h *testHarness) createCalendar(t *testing.T, name string, synced, readOnly bool) sqlcgen.Calendar {
	t.Helper()
	ctx := t.Context()
	var row sqlcgen.Calendar
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		row, err = h.svc.CreateCalendarTx(ctx, q, h.principal.WorkspaceID, name, "")
		if err != nil {
			return err
		}
		if synced {
			connID, err := id.New(id.PrefixSyncConnection)
			if err != nil {
				return err
			}
			if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{
				ID:          connID,
				WorkspaceID: h.principal.WorkspaceID,
				Kind:        "caldav",
			}); err != nil {
				return err
			}
			row, err = q.LinkDAVCalendar(ctx, sqlcgen.LinkDAVCalendarParams{
				WorkspaceID:  h.principal.WorkspaceID,
				ID:           row.ID,
				Color:        row.Color,
				ReadOnly:     readOnly,
				ConnectionID: sql.NullString{String: connID, Valid: true},
			})
			return err
		}
		if readOnly {
			connID, err := id.New(id.PrefixSyncConnection)
			if err != nil {
				return err
			}
			if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{
				ID:          connID,
				WorkspaceID: h.principal.WorkspaceID,
				Kind:        calendar.FeedKind,
			}); err != nil {
				return err
			}
			row, err = q.LinkSubscriptionCalendar(ctx, sqlcgen.LinkSubscriptionCalendarParams{
				ID:           row.ID,
				WorkspaceID:  h.principal.WorkspaceID,
				ConnectionID: sql.NullString{String: connID, Valid: true},
			})
			return err
		}
		return nil
	})
	if err != nil {
		t.Fatalf("create calendar %q: %v", name, err)
	}
	return row
}

func (h *testHarness) makePayload(t *testing.T, summary string, attendees []string) calendar.Payload {
	t.Helper()
	uid := id.MustNew(id.PrefixEvent)
	start := "2027-04-12T10:00:00"
	end := "2027-04-12T11:00:00"
	tz := "UTC"
	payload, err := calendar.Create("", uid, calendar.Fields{
		Summary:   &summary,
		Start:     &start,
		End:       &end,
		Timezone:  &tz,
		Attendees: attendees,
	}, h.clk.Now())
	if err != nil {
		t.Fatalf("build payload: %v", err)
	}
	return payload
}

func (h *testHarness) countFTS(t *testing.T, eventID string) int {
	t.Helper()
	var n int
	if err := h.store.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM calendar_fts WHERE event_id = ?`, eventID).Scan(&n); err != nil {
		t.Fatalf("count calendar_fts: %v", err)
	}
	return n
}

func (h *testHarness) countChanges(t *testing.T, resourceID string) int {
	t.Helper()
	var n int
	if err := h.store.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM workspace_changes WHERE workspace_id = ? AND pillar = 'calendar' AND resource_id = ?`, h.principal.WorkspaceID, resourceID).Scan(&n); err != nil {
		t.Fatalf("count workspace_changes: %v", err)
	}
	return n
}

func TestZeroOriginRejected(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()
	localCal := h.createCalendar(t, "Local", false, false)
	payload := h.makePayload(t, "Standup", nil)

	// Seed one valid event to test replace/delete/edit/duplicate/respond rejections.
	var existing sqlcgen.CalendarEvent
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		existing, err = h.svc.InsertEventTx(ctx, q, calendar.OriginImport(), h.principal.WorkspaceID, localCal.ID, id.MustNew(id.PrefixEvent), "", payload)
		return err
	}); err != nil {
		t.Fatalf("seed event: %v", err)
	}
	h.outbox.reset()
	h.mailer.reset()

	invalidOrigins := []struct {
		name   string
		origin calendar.Origin
	}{
		{"zero value", calendar.Origin{}},
		{"OriginUser empty userID", calendar.OriginUser("", calendar.InvitationOptions{})},
		{"OriginUser whitespace userID", calendar.OriginUser("   ", calendar.InvitationOptions{})},
	}
	for _, tc := range invalidOrigins {
		t.Run(tc.name, func(t *testing.T) {
			if err := tc.origin.Validate(); !errors.Is(err, calendar.ErrInvalidOrigin) {
				t.Fatalf("Validate() = %v, want ErrInvalidOrigin", err)
			}
			err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				_, err := h.svc.InsertEventTx(ctx, q, tc.origin, h.principal.WorkspaceID, localCal.ID, id.MustNew(id.PrefixEvent), "", h.makePayload(t, "Blocked", nil))
				return err
			})
			if !errors.Is(err, calendar.ErrInvalidOrigin) {
				t.Fatalf("InsertEventTx = %v, want ErrInvalidOrigin", err)
			}
			err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				_, err := h.svc.CreateEventTx(ctx, q, tc.origin, h.principal.WorkspaceID, localCal.ID, "", calendar.Fields{})
				return err
			})
			if !errors.Is(err, calendar.ErrInvalidOrigin) {
				t.Fatalf("CreateEventTx = %v, want ErrInvalidOrigin", err)
			}
			err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				_, err := h.svc.ReplaceEventTx(ctx, q, tc.origin, existing, localCal.ID, payload)
				return err
			})
			if !errors.Is(err, calendar.ErrInvalidOrigin) {
				t.Fatalf("ReplaceEventTx = %v, want ErrInvalidOrigin", err)
			}
			err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				return h.svc.DeleteEventTx(ctx, q, tc.origin, existing)
			})
			if !errors.Is(err, calendar.ErrInvalidOrigin) {
				t.Fatalf("DeleteEventTx = %v, want ErrInvalidOrigin", err)
			}
			if _, err := h.svc.EditEvent(ctx, h.principal, tc.origin, existing.ID, calendar.CollectionETag(existing.ID, existing.Version), calendar.EventScope{}, calendar.Fields{}, nil); !errors.Is(err, calendar.ErrInvalidOrigin) {
				t.Fatalf("EditEvent = %v, want ErrInvalidOrigin", err)
			}
			if err := h.svc.DeleteEvent(ctx, h.principal, tc.origin, existing.ID, calendar.CollectionETag(existing.ID, existing.Version), calendar.EventScope{}); !errors.Is(err, calendar.ErrInvalidOrigin) {
				t.Fatalf("DeleteEvent = %v, want ErrInvalidOrigin", err)
			}
			err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				_, err := h.svc.DuplicateEventTx(ctx, q, tc.origin, h.principal.WorkspaceID, existing.ID, calendar.CollectionETag(existing.ID, existing.Version), localCal.ID)
				return err
			})
			if !errors.Is(err, calendar.ErrInvalidOrigin) {
				t.Fatalf("DuplicateEventTx = %v, want ErrInvalidOrigin", err)
			}
			if _, err := h.svc.RespondToEvent(ctx, h.principal, tc.origin, existing.ID, calendar.CollectionETag(existing.ID, existing.Version), "accepted", calendar.EventScope{}); !errors.Is(err, calendar.ErrInvalidOrigin) {
				t.Fatalf("RespondToEvent = %v, want ErrInvalidOrigin", err)
			}
			if calls := h.outbox.snapshot(); len(calls) != 0 {
				t.Fatalf("unexpected outbox calls on rejected origin: %+v", calls)
			}
			if msgs := h.mailer.organizerMessages(); len(msgs) != 0 {
				t.Fatalf("unexpected mailer calls on rejected origin: %+v", msgs)
			}
		})
	}
}

func TestWriteOriginsAcrossCalendarTypes(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()

	localCal := h.createCalendar(t, "Local", false, false)
	syncedCal := h.createCalendar(t, "Synced", true, false)
	readOnlyCal := h.createCalendar(t, "ReadOnly", true, true)
	subCal := h.createCalendar(t, "Subscription", false, true)

	type calTarget struct {
		name     string
		cal      sqlcgen.Calendar
		synced   bool
		readOnly bool
	}
	targets := []calTarget{
		{"local", localCal, false, false},
		{"synced", syncedCal, true, false},
		{"read_only_synced", readOnlyCal, true, true},
		{"read_only_subscription", subCal, false, true},
	}

	origins := []struct {
		name         string
		origin       calendar.Origin
		wantPush     bool
		wantOrganize bool
		wantEmail    bool
		allowRO      bool
	}{
		{
			name:         "user_no_email",
			origin:       calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}),
			wantPush:     true,
			wantOrganize: true,
			wantEmail:    false,
			allowRO:      false,
		},
		{
			name:         "user_with_email",
			origin:       calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{SendFrom: h.mailer.sender.IdentityID}),
			wantPush:     true,
			wantOrganize: true,
			wantEmail:    true,
			allowRO:      false,
		},
		{
			name:         "dav",
			origin:       calendar.OriginDAV(),
			wantPush:     true,
			wantOrganize: false,
			wantEmail:    false,
			allowRO:      false,
		},
		{
			name:         "import",
			origin:       calendar.OriginImport(),
			wantPush:     true,
			wantOrganize: false,
			wantEmail:    false,
			allowRO:      false,
		},
		{
			name:         "invitation",
			origin:       calendar.OriginInvitation(),
			wantPush:     true,
			wantOrganize: false,
			wantEmail:    false,
			allowRO:      false,
		},
		{
			name:         "provider_mirror",
			origin:       calendar.OriginProviderMirror(),
			wantPush:     false,
			wantOrganize: false,
			wantEmail:    false,
			allowRO:      true,
		},
		{
			name:         "subscription",
			origin:       calendar.OriginSubscription(),
			wantPush:     false,
			wantOrganize: false,
			wantEmail:    false,
			allowRO:      true,
		},
	}

	for _, orig := range origins {
		for _, target := range targets {
			t.Run(orig.name+"/"+target.name, func(t *testing.T) {
				h.outbox.reset()
				h.mailer.reset()

				eventID := id.MustNew(id.PrefixEvent)
				payload := h.makePayload(t, "Meeting "+orig.name+" "+target.name, []string{"bob@example.com"})

				var inserted sqlcgen.CalendarEvent
				err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
					var err error
					inserted, err = h.svc.InsertEventTx(ctx, q, orig.origin, h.principal.WorkspaceID, target.cal.ID, eventID, "", payload)
					return err
				})

				if target.readOnly && !orig.allowRO {
					var prob *httpx.Problem
					if !errors.As(err, &prob) || prob.Status != 403 || prob.Code != "read_only_calendar" {
						t.Fatalf("read-only insert err = %v, want 403 read_only_calendar", err)
					}
					if len(h.outbox.snapshot()) != 0 {
						t.Fatalf("read-only rejection should not call outbox")
					}
					if h.countFTS(t, eventID) != 0 {
						t.Fatalf("read-only rejection should not index FTS")
					}
					return
				}

				if target.synced && orig.wantEmail {
					// Synced calendars refuse organizer emailing (the provider emails attendees).
					var prob *httpx.Problem
					if !errors.As(err, &prob) || prob.Status != 409 || prob.Code != "cannot_send_invitations" {
						t.Fatalf("synced calendar email insert err = %v, want 409 cannot_send_invitations", err)
					}
					if len(h.outbox.snapshot()) != 0 || len(h.mailer.organizerMessages()) != 0 {
						t.Fatalf("refused insert should have no side effects")
					}
					return
				}

				if err != nil {
					t.Fatalf("InsertEventTx failed: %v", err)
				}

				// Verify FTS5 and workspace_changes committed in same tx.
				if got := h.countFTS(t, inserted.ID); got != 1 {
					t.Fatalf("FTS rows after insert = %d, want 1", got)
				}
				if got := h.countChanges(t, inserted.ID); got != 1 {
					t.Fatalf("workspace_changes after insert = %d, want 1", got)
				}

				// Verify ProviderOutbox behavior.
				calls := h.outbox.snapshot()
				if orig.wantPush {
					if len(calls) != 1 || calls[0].op != "upsert" || calls[0].eventID != inserted.ID {
						t.Fatalf("outbox calls after insert = %+v, want 1 upsert", calls)
					}
				} else if len(calls) != 0 {
					t.Fatalf("outbox calls after insert = %+v, want 0", calls)
				}

				// Verify organizer email behavior.
				msgs := h.mailer.organizerMessages()
				if orig.wantEmail && !target.synced {
					if len(msgs) != 1 || msgs[0].Method != "REQUEST" {
						t.Fatalf("organizer messages after insert = %+v, want 1 REQUEST", msgs)
					}
					if !strings.Contains(inserted.Ical, "ORGANIZER") {
						t.Fatalf("expected ORGANIZER stamped on event:\n%s", inserted.Ical)
					}
				} else if len(msgs) != 0 {
					t.Fatalf("unexpected organizer messages: %+v", msgs)
				}

				// Update the event with the same Origin.
				h.outbox.reset()
				h.mailer.reset()
				updatedSummary := "Updated " + orig.name + " " + target.name
				updatedPayload, err := calendar.Patch(inserted.Ical, calendar.Fields{Summary: &updatedSummary}, false)
				if err != nil {
					t.Fatalf("patch payload: %v", err)
				}
				var replaced sqlcgen.CalendarEvent
				err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
					var err error
					replaced, err = h.svc.ReplaceEventTx(ctx, q, orig.origin, inserted, target.cal.ID, updatedPayload)
					return err
				})
				if err != nil {
					t.Fatalf("ReplaceEventTx failed: %v", err)
				}
				calls = h.outbox.snapshot()
				if orig.wantPush {
					if len(calls) != 1 || calls[0].op != "upsert" {
						t.Fatalf("outbox calls after replace = %+v, want 1 upsert", calls)
					}
				} else if len(calls) != 0 {
					t.Fatalf("outbox calls after replace = %+v, want 0", calls)
				}
				if orig.wantEmail && !target.synced {
					msgs = h.mailer.organizerMessages()
					if len(msgs) != 1 || msgs[0].Method != "REQUEST" {
						t.Fatalf("organizer messages after replace = %+v, want 1 update REQUEST", msgs)
					}
				}

				// Delete the event with the same Origin.
				h.outbox.reset()
				h.mailer.reset()
				err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
					return h.svc.DeleteEventTx(ctx, q, orig.origin, replaced)
				})
				if err != nil {
					t.Fatalf("DeleteEventTx failed: %v", err)
				}
				if got := h.countFTS(t, replaced.ID); got != 0 {
					t.Fatalf("FTS rows after delete = %d, want 0", got)
				}
				calls = h.outbox.snapshot()
				if orig.wantPush {
					if len(calls) != 1 || calls[0].op != "delete" {
						t.Fatalf("outbox calls after delete = %+v, want 1 delete", calls)
					}
				} else if len(calls) != 0 {
					t.Fatalf("outbox calls after delete = %+v, want 0", calls)
				}
				if orig.wantEmail && !target.synced {
					msgs = h.mailer.organizerMessages()
					if len(msgs) != 1 || msgs[0].Method != "CANCEL" {
						t.Fatalf("organizer messages after delete = %+v, want 1 CANCEL", msgs)
					}
				}
			})
		}
	}
}

func TestSingleTransactionAtomicity(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()

	localCal := h.createCalendar(t, "Local", false, false)
	syncedA := h.createCalendar(t, "Synced A", true, false)
	syncedB := h.createCalendar(t, "Synced B", true, false)

	t.Run("outbox error rolls back event, FTS, and workspace change", func(t *testing.T) {
		h.outbox.reset()
		h.outbox.upsertErr = errors.New("boom outbox")
		eventID := id.MustNew(id.PrefixEvent)
		err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := h.svc.InsertEventTx(ctx, q, calendar.OriginDAV(), h.principal.WorkspaceID, syncedA.ID, eventID, "", h.makePayload(t, "Rollback Outbox", nil))
			return err
		})
		if err == nil || !strings.Contains(err.Error(), "boom outbox") {
			t.Fatalf("got err = %v, want boom outbox", err)
		}
		if _, err := h.svc.GetEvent(ctx, h.principal.WorkspaceID, eventID, ""); err == nil {
			t.Fatalf("event should not exist after rollback")
		}
		if h.countFTS(t, eventID) != 0 {
			t.Fatalf("FTS row should have rolled back")
		}
		if h.countChanges(t, eventID) != 0 {
			t.Fatalf("workspace_changes row should have rolled back")
		}
	})

	t.Run("mailer error rolls back event, FTS, and workspace change", func(t *testing.T) {
		h.outbox.reset()
		h.mailer.reset()
		h.mailer.orgErr = errors.New("boom mailer")
		eventID := id.MustNew(id.PrefixEvent)
		origin := calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{SendFrom: h.mailer.sender.IdentityID})
		err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := h.svc.InsertEventTx(ctx, q, origin, h.principal.WorkspaceID, localCal.ID, eventID, "", h.makePayload(t, "Rollback Mailer", []string{"guest@example.com"}))
			return err
		})
		if err == nil || !strings.Contains(err.Error(), "boom mailer") {
			t.Fatalf("got err = %v, want boom mailer", err)
		}
		if _, err := h.svc.GetEvent(ctx, h.principal.WorkspaceID, eventID, ""); err == nil {
			t.Fatalf("event should not exist after mailer rollback")
		}
		if h.countFTS(t, eventID) != 0 {
			t.Fatalf("FTS row should have rolled back")
		}
		if h.countChanges(t, eventID) != 0 {
			t.Fatalf("workspace_changes row should have rolled back")
		}
	})

	t.Run("move across synced calendars deletes source and upserts destination in one tx", func(t *testing.T) {
		h.outbox.reset()
		h.mailer.reset()
		eventID := id.MustNew(id.PrefixEvent)
		var row sqlcgen.CalendarEvent
		err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			row, err = h.svc.InsertEventTx(ctx, q, calendar.OriginDAV(), h.principal.WorkspaceID, syncedA.ID, eventID, "", h.makePayload(t, "Movable", nil))
			return err
		})
		if err != nil {
			t.Fatalf("insert: %v", err)
		}
		h.outbox.reset()
		payload, err := calendar.Inspect(row.Ical)
		if err != nil {
			t.Fatalf("inspect: %v", err)
		}
		err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := h.svc.ReplaceEventTx(ctx, q, calendar.OriginDAV(), row, syncedB.ID, payload)
			return err
		})
		if err != nil {
			t.Fatalf("move: %v", err)
		}
		calls := h.outbox.snapshot()
		if len(calls) != 2 || calls[0].op != "delete" || calls[0].calendarID != syncedA.ID || calls[1].op != "upsert" || calls[1].calendarID != syncedB.ID {
			t.Fatalf("move outbox calls = %+v, want delete(%s) then upsert(%s)", calls, syncedA.ID, syncedB.ID)
		}
	})

	t.Run("mirror move validates destination calendar and allows read-only target without pushing", func(t *testing.T) {
		readOnlyDest := h.createCalendar(t, "ReadOnly Mirror Dest", true, true)
		h.outbox.reset()
		eventID := id.MustNew(id.PrefixEvent)
		var row sqlcgen.CalendarEvent
		err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			row, err = h.svc.InsertEventTx(ctx, q, calendar.OriginProviderMirror(), h.principal.WorkspaceID, syncedA.ID, eventID, "", h.makePayload(t, "Mirror Move", nil))
			return err
		})
		if err != nil {
			t.Fatalf("insert: %v", err)
		}
		payload, err := calendar.Inspect(row.Ical)
		if err != nil {
			t.Fatalf("inspect: %v", err)
		}
		err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := h.svc.ReplaceEventTx(ctx, q, calendar.OriginProviderMirror(), row, "not-a-calendar-id", payload)
			return err
		})
		var prob *httpx.Problem
		if !errors.As(err, &prob) || prob.Status != 422 {
			t.Fatalf("invalid dest calendar err = %v, want 422 problem", err)
		}
		err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := h.svc.ReplaceEventTx(ctx, q, calendar.OriginProviderMirror(), row, id.MustNew(id.PrefixCalendar), payload)
			return err
		})
		if !errors.Is(err, sql.ErrNoRows) {
			t.Fatalf("unknown dest calendar err = %v, want sql.ErrNoRows", err)
		}
		err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := h.svc.ReplaceEventTx(ctx, q, calendar.OriginProviderMirror(), row, readOnlyDest.ID, payload)
			return err
		})
		if err != nil {
			t.Fatalf("mirror move to read-only calendar: %v", err)
		}
		if calls := h.outbox.snapshot(); len(calls) != 0 {
			t.Fatalf("mirror move must not push to outbox: %+v", calls)
		}
	})
}

func TestCalendarServiceSearchOccurrencesRemindersTransferAndFeed(t *testing.T) {
	t.Parallel()
	h := newTestHarness(t)
	ctx := t.Context()

	cal := h.createCalendar(t, "Work", false, false)

	// Create a recurring event with a reminder via CreateEventTx + OriginUser.
	summary := "Quarterly Planning"
	location := "Boardroom Alpha"
	start := "2027-04-12T10:00:00"
	end := "2027-04-12T11:00:00"
	tz := "UTC"
	alarms := []calendar.AlarmOffset{{MinutesBefore: 15}}
	rule := &calendar.RecurrenceRule{Frequency: "weekly", Interval: 1, Count: 3}
	var created sqlcgen.CalendarEvent
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		created, err = h.svc.CreateEventTx(ctx, q, calendar.OriginUser(h.principal.UserID, calendar.InvitationOptions{}), h.principal.WorkspaceID, cal.ID, "", calendar.Fields{
			Summary:      &summary,
			Location:     &location,
			Start:        &start,
			End:          &end,
			Timezone:     &tz,
			AlarmOffsets: alarms,
			Recurrence:   rule,
		})
		return err
	})
	if err != nil {
		t.Fatalf("CreateEventTx: %v", err)
	}

	// Verify GetEvent surfaces sync state from ProviderOutbox.
	h.outbox.syncState[created.ID] = [2]string{"pending", ""}
	detail, err := h.svc.GetEvent(ctx, h.principal.WorkspaceID, created.ID, "")
	if err != nil {
		t.Fatalf("GetEvent: %v", err)
	}
	if detail.SyncState != "pending" {
		t.Fatalf("GetEvent SyncState = %q, want pending", detail.SyncState)
	}

	// Verify FTS5 Search finds the event.
	searchRes, err := h.svc.Search(ctx, h.principal.WorkspaceID, calendar.SearchParams{
		Query: "Boardroom",
		Limit: 10,
	})
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if len(searchRes.Items) != 1 || searchRes.Items[0].ID != created.ID {
		t.Fatalf("Search items = %+v, want 1 hit for %s", searchRes.Items, created.ID)
	}

	// Verify ListOccurrences expands all 3 weekly instances.
	occPage, err := h.svc.ListOccurrences(ctx, h.principal.WorkspaceID, "2027-04-01", "2027-05-01", "UTC", "", 20)
	if err != nil {
		t.Fatalf("ListOccurrences: %v", err)
	}
	if len(occPage.Items) != 3 {
		t.Fatalf("ListOccurrences count = %d, want 3", len(occPage.Items))
	}

	// Verify ListReminders finds the 15-minute reminder at 09:45Z.
	remPage, err := h.svc.ListReminders(ctx, h.principal.WorkspaceID,
		time.Date(2027, 4, 12, 9, 30, 0, 0, time.UTC),
		time.Date(2027, 4, 12, 10, 0, 0, 0, time.UTC),
		"UTC", "", 20)
	if err != nil {
		t.Fatalf("ListReminders: %v", err)
	}
	if len(remPage.Items) != 1 || remPage.Items[0].EventID != created.ID {
		t.Fatalf("ListReminders = %+v, want 1 reminder for %s", remPage.Items, created.ID)
	}

	// Verify ExportCalendar and PreviewImport detect the collision.
	exported, err := h.svc.ExportCalendar(ctx, h.principal.WorkspaceID, cal.ID)
	if err != nil {
		t.Fatalf("ExportCalendar: %v", err)
	}
	preview, err := h.svc.PreviewImport(ctx, h.principal.WorkspaceID, calendar.ImportFile{
		CalendarID: cal.ID,
		ICalendar:  exported,
	})
	if err != nil {
		t.Fatalf("PreviewImport: %v", err)
	}
	if preview.Events != 1 || len(preview.Collisions) != 1 {
		t.Fatalf("PreviewImport = %+v, want 1 event and 1 collision", preview)
	}

	// Verify ApplySubscriptionFeedTx writes to a read-only subscription Calendar
	// without invoking ProviderOutbox, and guards against unexpected empty feeds.
	subCal := h.createCalendar(t, "Holidays", false, true)
	h.outbox.reset()
	feedPayload := h.makePayload(t, "Spring Holiday", nil)
	err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		guarded, count, err := h.svc.ApplySubscriptionFeedTx(ctx, q, h.principal.WorkspaceID, subCal.ID, calendar.Feed{
			Events: []calendar.Payload{feedPayload},
		})
		if err != nil {
			return err
		}
		if guarded || count != 1 {
			t.Fatalf("first feed apply: guarded=%v count=%d, want false, 1", guarded, count)
		}
		guarded, count, err = h.svc.ApplySubscriptionFeedTx(ctx, q, h.principal.WorkspaceID, subCal.ID, calendar.Feed{
			Events: nil,
		})
		if err != nil {
			return err
		}
		if !guarded || count != 0 {
			t.Fatalf("empty feed guard: guarded=%v count=%d, want true, 0", guarded, count)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("ApplySubscriptionFeedTx: %v", err)
	}
	if calls := h.outbox.snapshot(); len(calls) != 0 {
		t.Fatalf("subscription feed must never push to ProviderOutbox: %+v", calls)
	}
	if err := h.svc.RegisterJobs(h.jobsMgr); err != nil {
		t.Fatalf("RegisterJobs: %v", err)
	}
}
