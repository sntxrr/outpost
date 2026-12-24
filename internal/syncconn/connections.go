package syncconn

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"slices"
	"sort"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/provideroauth"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// ListConnections returns one merged, cursor-paginated page of iCalendar
// subscription and provider account Sync Connections for workspaceID.
func (s *Service) ListConnections(ctx context.Context, workspaceID, after string, limit int) (pagination.Page[ConnectionResource], error) {
	cursor, err := calendar.ReadCursor(after, id.PrefixSyncConnection)
	if err != nil {
		return pagination.Page[ConnectionResource]{}, err
	}
	var items []ConnectionResource
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		rows, err := q.ListSyncConnections(ctx, sqlcgen.ListSyncConnectionsParams{
			WorkspaceID: workspaceID, AfterID: cursor.ID, PageSize: int64(limit + 1),
		})
		if err != nil {
			return err
		}
		for _, row := range rows {
			items = append(items, ConnectionResource{
				ID: row.ID, Kind: row.Kind, CalendarID: row.CalendarID, Name: row.Name, Origin: row.Origin,
				State: row.State, Detail: row.Detail, LastSuccessAt: row.LastSuccessAt,
				JobID: row.JobID.String, JobStatus: row.JobStatus.String, Refreshable: row.Refreshable,
			})
		}
		settings, err := q.GetSyncProviderSettings(ctx)
		if err != nil {
			return err
		}
		_, webhooks := s.googleWebhooksOn(settings)
		accounts, err := s.listDAVConnectionResourcesTx(ctx, q, workspaceID, cursor.ID, limit+1, webhooks, s.Now())
		items = append(items, accounts...)
		return err
	})
	if err != nil {
		return pagination.Page[ConnectionResource]{}, calendar.MapError(err)
	}
	// Both kinds share the UUIDv7 key order, so one merged page is exact.
	slices.SortFunc(items, func(a, b ConnectionResource) int { return strings.Compare(a.ID, b.ID) })
	page, err := pagination.BuildPage(items, limit, func(row ConnectionResource) pagination.Cursor {
		return pagination.Cursor{ID: row.ID, Timestamp: row.ID}
	})
	return page, calendar.MapError(err)
}

func (s *Service) listDAVConnectionResourcesTx(ctx context.Context, q *sqlcgen.Queries, workspace, after string, limit int,
	webhooks bool, now string) ([]ConnectionResource, error) {
	rows, err := q.ListDAVConnections(ctx, sqlcgen.ListDAVConnectionsParams{WorkspaceID: workspace, AfterID: after, PageSize: int64(limit)})
	if err != nil {
		return nil, err
	}
	items := make([]ConnectionResource, 0, len(rows))
	for _, row := range rows {
		collections, err := q.ListDAVCollections(ctx, sqlcgen.ListDAVCollectionsParams{WorkspaceID: workspace, ConnectionID: row.ID})
		if err != nil {
			return nil, err
		}
		resource := ConnectionResource{
			ID: row.ID, Kind: row.Kind, Name: davConnectionName(row.Provider, row.Origin, row.AccountLabel), Origin: row.Origin,
			Provider: row.Provider, AuthKind: row.AuthKind, AccountLabel: row.AccountLabel,
			State: row.State, Detail: row.Detail, LastSuccessAt: row.LastSuccessAt,
			JobID: row.JobID.String, JobStatus: row.JobStatus.String, Refreshable: row.Refreshable,
			Collections: make([]CollectionResource, 0, len(collections)),
			ReadOnly:    davAccountReadOnly(row.ReadOnly, row.GrantReadOnly), NeedsWriteAccess: row.GrantReadOnly,
			PendingChanges: row.PendingChanges, FailedChanges: row.FailedChanges, Conflicts: row.Conflicts,
			ContactsAccess: GoogleConnectionContactsAccess(row.Kind, row.OauthScopes, row.ContactsScopeMissing),
			ConflictPolicy: row.ConflictPolicy,
		}
		exposed, err := q.ListDAVExposedCollectionIDs(ctx, sqlcgen.ListDAVExposedCollectionIDsParams{WorkspaceID: workspace, ConnectionID: row.ID})
		if err != nil {
			return nil, err
		}
		for _, collection := range collections {
			item := CollectionResourceFromRow(collection, davAccountReadOnly(row.ReadOnly, row.GrantReadOnly))
			item.DAVExposed = slices.Contains(exposed, collection.ID)
			resource.Collections = append(resource.Collections, item)
		}
		if row.Kind == KindGoogle {
			resource.Webhooks, resource.WebhooksDetail, err = googleWebhookStateTx(ctx, q, workspace, row.ID, webhooks, collections, now)
			if err != nil {
				return nil, err
			}
		}
		items = append(items, resource)
	}
	return items, nil
}

// CollectionResourceFromRow projects a DavCollection row onto a CollectionResource.
func CollectionResourceFromRow(row sqlcgen.DavCollection, connectionReadOnly bool) CollectionResource {
	return CollectionResource{
		ID: row.ID, Pillar: row.Pillar, Name: row.RemoteName, Color: row.RemoteColor, RemoteWritable: row.RemoteWritable,
		ReadOnly: row.ReadOnly, Writable: !davReadOnly(row, connectionReadOnly),
		Available: row.Available, Followed: davFollowed(row), CalendarID: row.CalendarID.String,
		AddressBookID: row.AddressBookID.String, State: row.State, Detail: row.Detail,
	}
}

func davConnectionName(provider, origin, label string) string {
	name := strings.TrimPrefix(strings.TrimPrefix(origin, "https://"), "http://")
	if preset, ok := providersync.Presets[provider]; ok {
		name = preset.Name
	}
	if provider == providersync.ProviderGoogle {
		name = "Google"
	}
	return name + " · " + label
}

func davCollectionNoun(row sqlcgen.DavCollection) string {
	if davContacts(row) {
		return "Address Book"
	}
	return "Calendar"
}

// TestCalendarSubscription fetches rawURL once and returns the number of
// distinct events found.
func (s *Service) TestCalendarSubscription(ctx context.Context, p *authctx.Principal, rawURL string) (int64, error) {
	if p == nil {
		return 0, authctx.ErrUnauthenticated
	}
	source, err := outbound.FeedURL(rawURL)
	if err != nil {
		return 0, httpx.NewProblem(422, "invalid_feed_url", err.Error())
	}
	var settings sqlcgen.SyncProviderSetting
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorize(ctx, q, p, false, false); err != nil {
			return err
		}
		settings, err = q.GetSyncProviderSettings(ctx)
		return err
	})
	if err != nil {
		return 0, calendar.MapError(err)
	}
	policy, err := calendar.ProviderPolicy(settings, s.providerNetwork)
	if err != nil {
		return 0, calendar.MapError(err)
	}
	release, ok := s.BeginUserTest(p.UserID)
	if !ok {
		return 0, httpx.NewProblem(429, "feed_test_busy", "Another feed test is still running. Try again when it finishes.")
	}
	defer release()
	feed, err := providersync.FetchFeed(ctx, policy, source, providersync.Validators{})
	if err != nil {
		return 0, httpx.NewProblem(422, "feed_test_failed", err.Error())
	}
	return int64(len(feed.Events)), nil
}

// CreateCalendarSubscriptionTx creates a new read-only iCalendar feed
// subscription inside the caller's transactional-creation write transaction
// and returns the queued initial-sync job ID.
func (s *Service) CreateCalendarSubscriptionTx(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, rawURL, rawName string) (string, error) {
	if p == nil {
		return "", authctx.ErrUnauthenticated
	}
	source, err := outbound.FeedURL(rawURL)
	if err != nil {
		return "", httpx.NewProblem(422, "invalid_feed_url", err.Error())
	}
	name := strings.TrimSpace(rawName)
	if name == "" {
		return "", httpx.NewProblem(422, "invalid_calendar_name", "Enter a Calendar name.")
	}
	connectionID, err := id.New(id.PrefixSyncConnection)
	if err != nil {
		return "", calendar.MapError(err)
	}
	calendarID, err := id.New(id.PrefixCalendar)
	if err != nil {
		return "", calendar.MapError(err)
	}
	cipher, err := s.crypto.EncryptWithExistingUserDEK(ctx, p.UserID, connectionID, calendar.FeedURLPurpose, []byte(source.String()))
	if err != nil {
		return "", calendar.MapError(err)
	}
	if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{ID: connectionID, WorkspaceID: p.WorkspaceID, Kind: calendar.FeedKind}); err != nil {
		return "", calendar.MapError(err)
	}
	if err := q.CreateCalendarSubscription(ctx, sqlcgen.CreateCalendarSubscriptionParams{ConnectionID: connectionID, Origin: outbound.Origin(source), SourceCipher: cipher}); err != nil {
		return "", calendar.MapError(err)
	}
	if _, err := calendar.CreateCalendarRowTx(ctx, q, p.WorkspaceID, calendarID, name, ""); err != nil {
		return "", calendar.MapError(err)
	}
	row, err := q.LinkSubscriptionCalendar(ctx, sqlcgen.LinkSubscriptionCalendarParams{
		ID: calendarID, WorkspaceID: p.WorkspaceID, ConnectionID: sql.NullString{String: connectionID, Valid: true},
	})
	if err != nil {
		return "", calendar.MapError(err)
	}
	job, err := calendar.EnqueueFeedTx(ctx, q, s.jobs, p.WorkspaceID, connectionID)
	if err != nil {
		return "", calendar.MapError(err)
	}
	if err := s.recordChangeTx(ctx, q, p.WorkspaceID, "calendar", row.ID, "", calendar.CollectionETag(row.ID, row.Version), wsync.OpUpsert); err != nil {
		return "", calendar.MapError(err)
	}
	if err := s.recordChangeTx(ctx, q, p.WorkspaceID, "sync_connection", connectionID, "", "", wsync.OpUpsert); err != nil {
		return "", calendar.MapError(err)
	}
	return job.ID, nil
}

// RefreshConnection queues an immediate sync job for connectionID and returns
// its job ID.
func (s *Service) RefreshConnection(ctx context.Context, p *authctx.Principal, connectionID string) (string, error) {
	var jobID string
	err := s.writeTx(ctx, p, false, false, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		kind, err := q.GetSyncConnectionKind(ctx, sqlcgen.GetSyncConnectionKindParams{WorkspaceID: workspace, ID: connectionID})
		if err != nil {
			return err
		}
		if kind == KindDAV || kind == KindGoogle {
			row, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: workspace, ID: connectionID})
			if err != nil {
				return err
			}
			if row.CredentialCipher == "" || row.State == StateReauthorize {
				return httpx.NewProblem(409, "reauthorization_required", "Reauthorize the connection before syncing.")
			}
			// Sync now also retries changes waiting out a backoff.
			if err := q.RetryDAVPushes(ctx, sqlcgen.RetryDAVPushesParams{Now: s.Now(), ConnectionID: connectionID}); err != nil {
				return err
			}
			job, err := s.EnqueueSyncTx(ctx, q, workspace, connectionID)
			if err != nil {
				return err
			}
			jobID = job.ID
			return nil
		}
		row, err := q.GetCalendarSubscription(ctx, sqlcgen.GetCalendarSubscriptionParams{WorkspaceID: workspace, ID: connectionID})
		if err != nil {
			return err
		}
		if row.SourceCipher == "" {
			return httpx.NewProblem(409, "feed_url_unavailable", "The feed URL could not be recovered. Disconnect and add the subscription again.")
		}
		job, err := calendar.EnqueueFeedTx(ctx, q, s.jobs, workspace, connectionID)
		if err != nil {
			return err
		}
		jobID = job.ID
		return nil
	})
	return jobID, err
}

// PreviewDisconnect counts the local events and Contacts owned by connectionID.
func (s *Service) PreviewDisconnect(ctx context.Context, workspaceID, connectionID string) (DisconnectCounts, error) {
	var counts DisconnectCounts
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.GetSyncConnectionKind(ctx, sqlcgen.GetSyncConnectionKindParams{WorkspaceID: workspaceID, ID: connectionID}); err != nil {
			return err
		}
		linked := sql.NullString{String: connectionID, Valid: true}
		var err error
		counts.Events, err = q.CountSyncConnectionEvents(ctx, sqlcgen.CountSyncConnectionEventsParams{WorkspaceID: workspaceID, SyncConnectionID: linked})
		if err != nil {
			return err
		}
		counts.Contacts, err = q.CountSyncConnectionContacts(ctx, sqlcgen.CountSyncConnectionContactsParams{WorkspaceID: workspaceID, SyncConnectionID: linked})
		return err
	})
	return counts, calendar.MapError(err)
}

// DisconnectConnection removes or detaches a Sync Connection's mirrored
// Calendars and Address Books and deletes the connection row.
func (s *Service) DisconnectConnection(ctx context.Context, p *authctx.Principal, connectionID string, expectedEvents, expectedContacts int64, keepCopies bool) error {
	if p == nil {
		return authctx.ErrUnauthenticated
	}
	// Serialize the credential snapshot and row deletion against any in-flight
	// OAuth token refresh for this connection, so post-delete webhook cleanup
	// sees any freshly persisted credentials instead of racing with a
	// concurrent refresh and issuing a second upstream token exchange.
	var cleanup *googleDisconnectCleanup
	err := s.oauth.WithRefreshLock(ctx, refreshLockKey(connectionID), func() error {
		return s.writeTx(ctx, p, false, false, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
			kind, err := q.GetSyncConnectionKind(ctx, sqlcgen.GetSyncConnectionKindParams{WorkspaceID: workspace, ID: connectionID})
			if err != nil {
				return err
			}
			linked := sql.NullString{String: connectionID, Valid: true}
			count, err := q.CountSyncConnectionEvents(ctx, sqlcgen.CountSyncConnectionEventsParams{WorkspaceID: workspace, SyncConnectionID: linked})
			if err != nil {
				return err
			}
			if count != expectedEvents {
				return httpx.NewProblem(409, "disconnect_count_changed", "The number of events changed. Review the updated count.")
			}
			people, err := q.CountSyncConnectionContacts(ctx, sqlcgen.CountSyncConnectionContactsParams{WorkspaceID: workspace, SyncConnectionID: linked})
			if err != nil {
				return err
			}
			if people != expectedContacts {
				return httpx.NewProblem(409, "disconnect_count_changed", "The number of contacts changed. Review the updated count.")
			}
			books, err := q.ListSyncConnectionAddressBooks(ctx, sqlcgen.ListSyncConnectionAddressBooksParams{WorkspaceID: workspace, SyncConnectionID: linked})
			if err != nil {
				return err
			}
			for _, book := range books {
				if err := s.disconnectSyncedAddressBookTx(ctx, q, workspace, book.ID, keepCopies); err != nil {
					return err
				}
			}
			calendars, err := q.ListSyncConnectionCalendars(ctx, sqlcgen.ListSyncConnectionCalendarsParams{WorkspaceID: workspace, SyncConnectionID: linked})
			if err != nil {
				return err
			}
			// Deleting the connection row below also ends any queued or running
			// sync: a job re-reads it before every write.
			for _, cal := range calendars {
				if err := s.disconnectSubscriptionCalendarTx(ctx, q, workspace, cal.ID, keepCopies); err != nil {
					return err
				}
			}
			if kind == KindGoogle {
				cleanup, err = s.prepareGoogleChannelCleanupTx(ctx, q, workspace, connectionID)
				if err != nil {
					return err
				}
			}
			if err := q.DeleteSyncConnection(ctx, sqlcgen.DeleteSyncConnectionParams{WorkspaceID: workspace, ID: connectionID}); err != nil {
				return err
			}
			return s.recordChangeTx(ctx, q, workspace, "sync_connection", connectionID, "", "", wsync.OpDelete)
		})
	})
	if err != nil {
		return err
	}
	s.stopGoogleChannels(ctx, cleanup)
	return nil
}

func (s *Service) disconnectSubscriptionCalendarTx(ctx context.Context, q *sqlcgen.Queries, workspace, calendarID string, keep bool) error {
	rows, err := q.ListSubscriptionEvents(ctx, sqlcgen.ListSubscriptionEventsParams{WorkspaceID: workspace, CalendarID: calendarID})
	if err != nil {
		return err
	}
	if keep {
		cal, err := q.DetachSubscriptionCalendar(ctx, sqlcgen.DetachSubscriptionCalendarParams{WorkspaceID: workspace, ID: calendarID})
		if err != nil {
			return err
		}
		for _, event := range rows {
			if err := s.calendar.RecordEventUpsertTx(ctx, q, event); err != nil {
				return err
			}
		}
		return s.recordChangeTx(ctx, q, workspace, "calendar", cal.ID, "", calendar.CollectionETag(cal.ID, cal.Version), wsync.OpUpsert)
	}
	// Removing local copies must never remove the provider's events.
	for _, event := range rows {
		if err := s.calendar.DeleteEventTx(ctx, q, calendar.OriginProviderMirror(), event); err != nil {
			return err
		}
	}
	// Explicitly purge this Calendar's calendar_event_trash rows so "Remove synced
	// data" leaves zero orphaned Trash or calendar_trash_fts rows now that
	// calendar_event_trash.calendar_id is ON DELETE SET NULL.
	calIDNull := sql.NullString{String: calendarID, Valid: true}
	purgedTrashIDs, err := q.ListCalendarEventTrashIDsByCalendar(ctx, sqlcgen.ListCalendarEventTrashIDsByCalendarParams{
		WorkspaceID: workspace,
		CalendarID:  calIDNull,
	})
	if err != nil {
		return err
	}
	if len(purgedTrashIDs) > 0 {
		if _, err := q.DeleteCalendarEventTrashByCalendar(ctx, sqlcgen.DeleteCalendarEventTrashByCalendarParams{
			WorkspaceID: workspace,
			CalendarID:  calIDNull,
		}); err != nil {
			return err
		}
		for _, trashID := range purgedTrashIDs {
			if err := s.recordChangeTx(ctx, q, workspace, "calendar_trash", trashID, "", "", wsync.OpDelete); err != nil {
				return err
			}
		}
	}
	if err := q.DeleteSubscriptionCalendar(ctx, sqlcgen.DeleteSubscriptionCalendarParams{WorkspaceID: workspace, ID: calendarID}); err != nil {
		return err
	}
	return s.recordChangeTx(ctx, q, workspace, "calendar", calendarID, "", "", wsync.OpDelete)
}

// GetProviderSettings reads Instance-level sync provider settings.
func (s *Service) GetProviderSettings(ctx context.Context) (ProviderSettingsResult, error) {
	row, err := s.store.Queries().GetSyncProviderSettings(ctx)
	if err != nil {
		return ProviderSettingsResult{}, calendar.MapError(err)
	}
	res, err := s.providerSettingsResult(row)
	return res, calendar.MapError(err)
}

// UpdateProviderSettings updates Instance-level sync provider settings under
// Admin + Step-up authorization and If-Match concurrency checking.
func (s *Service) UpdateProviderSettings(ctx context.Context, p *authctx.Principal, ifMatch string, in ProviderSettingsInput) (ProviderSettingsResult, error) {
	origins := make([]string, 0, len(in.PrivateOrigins))
	seen := make(map[string]bool)
	for _, raw := range in.PrivateOrigins {
		origin, err := outbound.PrivateOrigin(strings.TrimSpace(raw))
		if err != nil {
			return ProviderSettingsResult{}, httpx.NewProblem(422, "invalid_private_origin", err.Error())
		}
		if !seen[origin] {
			origins = append(origins, origin)
			seen[origin] = true
		}
	}
	sort.Strings(origins)
	encoded, err := json.Marshal(origins)
	if err != nil {
		return ProviderSettingsResult{}, calendar.MapError(err)
	}
	var out ProviderSettingsResult
	err = s.writeTx(ctx, p, true, true, func(ctx context.Context, q *sqlcgen.Queries, _ string) error {
		current, err := q.GetSyncProviderSettings(ctx)
		if err != nil {
			return err
		}
		if err := calendar.CheckETag(ifMatch, calendar.CollectionETag("sync-settings", current.Revision)); err != nil {
			return err
		}
		active, idle := current.ActivePollMinutes, current.IdlePollMinutes
		if in.ActivePollMinutes != nil {
			active = *in.ActivePollMinutes
		}
		if in.IdlePollMinutes != nil {
			idle = *in.IdlePollMinutes
		}
		if idle < active {
			return httpx.NewProblem(422, "invalid_poll_interval", "The idle polling interval cannot be shorter than the active one.")
		}
		webhooks := current.GoogleWebhooks
		if in.GoogleWebhooks != nil {
			webhooks = *in.GoogleWebhooks
		}
		if webhooks && !current.GoogleWebhooks {
			if _, reason := s.googleWebhookAddress(); reason != "" {
				return httpx.NewProblem(422, "google_webhooks_unavailable", "Google Calendar webhooks cannot be turned on. "+reason)
			}
		}
		row, err := q.UpdateSyncProviderSettings(ctx, sqlcgen.UpdateSyncProviderSettingsParams{
			FeedPollMinutes: in.FeedPollMinutes, PrivateOriginsJson: string(encoded),
			ActivePollMinutes: active, IdlePollMinutes: idle, GoogleWebhooks: webhooks,
		})
		if err != nil {
			return err
		}
		if webhooks != current.GoogleWebhooks {
			// Open or close every account's channels now, not at its next poll.
			accounts, err := q.ListSyncableGoogleConnections(ctx)
			if err != nil {
				return err
			}
			for _, account := range accounts {
				if _, err := s.EnqueueSyncTx(ctx, q, account.WorkspaceID, account.ID); err != nil {
					return err
				}
			}
		}
		out, err = s.providerSettingsResult(row)
		return err
	})
	return out, err
}

func (s *Service) providerSettingsResult(row sqlcgen.SyncProviderSetting) (ProviderSettingsResult, error) {
	policy, err := calendar.ProviderPolicy(row, outbound.Network{})
	if err != nil {
		return ProviderSettingsResult{}, err
	}
	tag := calendar.CollectionETag("sync-settings", row.Revision)
	settings := ProviderSettings{
		FeedPollMinutes:   row.FeedPollMinutes,
		ActivePollMinutes: row.ActivePollMinutes,
		IdlePollMinutes:   row.IdlePollMinutes,
		PrivateOrigins:    policy.PrivateOrigins,
		GoogleWebhooks:    row.GoogleWebhooks,
	}
	settings.GoogleWebhookURL, settings.GoogleWebhooksReason = s.googleWebhookAddress()
	settings.GoogleWebhooksAvailable = settings.GoogleWebhookURL != ""
	return ProviderSettingsResult{Settings: settings, ETag: tag}, nil
}

// ReadAccountTx validates an account request. Password accounts need no
// database state; OAuth accounts claim their completed grant.
func (s *Service) ReadAccountTx(ctx context.Context, q *sqlcgen.Queries, workspace, userID string, in AccountInput) (PreparedAccount, error) {
	account := PreparedAccount{Provider: in.Provider, AuthKind: AuthBasic}
	if in.OAuthGrantID == "" && in.Provider == providersync.ProviderGoogle {
		return account, httpx.NewProblem(422, "invalid_oauth_grant", "Sign in with Google to connect a Google account.")
	}
	if in.OAuthGrantID == "" {
		server, err := DAVServer(in.Provider, in.ServerURL)
		if err != nil {
			return account, err
		}
		username := strings.TrimSpace(in.Username)
		if username == "" || in.Password == "" {
			return account, httpx.NewProblem(422, "invalid_credentials", "Enter the account username and app password.")
		}
		account.Server, account.Label = server, username
		account.Credential = Credential{Username: username, Password: in.Password}
		return account, nil
	}
	claimed, err := s.oauth.ClaimGrant(ctx, q, provideroauth.ClaimRequest{
		Purpose:     provideroauth.PurposeSync,
		WorkspaceID: workspace,
		UserID:      userID,
		GrantID:     in.OAuthGrantID,
		Provider:    in.Provider,
	})
	if err != nil {
		switch {
		case errors.Is(err, provideroauth.ErrGrantExpired):
			return account, httpx.NewProblem(422, "invalid_oauth_grant", "The provider sign-in expired. Sign in again.")
		case errors.Is(err, provideroauth.ErrProviderMismatch):
			return account, httpx.NewProblem(422, "invalid_oauth_grant", "The provider sign-in belongs to another provider.")
		case errors.Is(err, provideroauth.ErrGrantUnreadable):
			return account, httpx.NewProblem(422, "invalid_oauth_grant", "The provider sign-in could not be read. Sign in again.")
		default:
			return account, err
		}
	}
	app := claimed.Application
	server, err := OAuthServer(app)
	if err != nil {
		return account, err
	}
	account.Server, account.AuthKind, account.Label, account.Credential = server, AuthOAuth, app.Name, CredentialFromToken(claimed.Token)
	account.App, account.GrantID = &app, claimed.Grant.ID
	return account, nil
}

// PrepareAccountForDiscovery authorizes p, validates in, and loads the Instance
// outbound policy inside a read transaction.
func (s *Service) PrepareAccountForDiscovery(ctx context.Context, p *authctx.Principal, in AccountInput) (PreparedAccount, outbound.Policy, error) {
	if p == nil {
		return PreparedAccount{}, outbound.Policy{}, authctx.ErrUnauthenticated
	}
	var account PreparedAccount
	var settings sqlcgen.SyncProviderSetting
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorize(ctx, q, p, false, false); err != nil {
			return err
		}
		var err error
		account, err = s.ReadAccountTx(ctx, q, p.WorkspaceID, p.UserID, in)
		if err != nil {
			return err
		}
		settings, err = q.GetSyncProviderSettings(ctx)
		return err
	})
	if err != nil {
		return PreparedAccount{}, outbound.Policy{}, calendar.MapError(err)
	}
	policy, err := calendar.ProviderPolicy(settings, s.providerNetwork)
	if err != nil {
		return PreparedAccount{}, outbound.Policy{}, calendar.MapError(err)
	}
	return account, policy, nil
}

// DiscoverCalDAV tests a CalDAV/CardDAV account and lists its Calendars and
// Address Books.
func (s *Service) DiscoverCalDAV(ctx context.Context, p *authctx.Principal, in AccountInput) (DiscoverResult, error) {
	account, policy, err := s.PrepareAccountForDiscovery(ctx, p, in)
	if err != nil {
		return DiscoverResult{}, err
	}
	release, ok := s.BeginUserTest(p.UserID)
	if !ok {
		return DiscoverResult{}, httpx.NewProblem(429, "feed_test_busy", "Another connection test is still running. Try again when it finishes.")
	}
	defer release()
	client := providersync.NewDAVClient(policy, account.Scope(), Authorizer(account.AuthKind, account.Credential))
	found, err := client.Discover(ctx, account.Server)
	books, bookErr := client.DiscoverAddressBooks(ctx, providersync.ContactsStart(account.Provider, account.Server))
	// An account, or an app password, may reach only one pillar. The test
	// fails only when neither pillar can be listed.
	if err != nil && bookErr != nil {
		return DiscoverResult{}, httpx.NewProblem(422, "caldav_discovery_failed", err.Error())
	}
	out := DiscoverResult{
		Calendars:    make([]DiscoveredCalendar, 0, len(found.Calendars)),
		AddressBooks: make([]DiscoveredAddressBook, 0, len(books.Calendars)),
	}
	for _, c := range found.Calendars {
		out.Calendars = append(out.Calendars, DiscoveredCalendar{Href: c.Href, Name: c.Name, Color: c.Color, Writable: c.Writable})
	}
	for _, c := range books.Calendars {
		out.AddressBooks = append(out.AddressBooks, DiscoveredAddressBook{Href: c.Href, Name: c.Name})
	}
	return out, nil
}

// ConnectAccountTx stores a new provider account inside the caller's
// transactional-creation write transaction, follows the chosen Calendars and
// Address Books, and queues the first sync job, returning its job ID.
func (s *Service) ConnectAccountTx(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, kind string,
	account PreparedAccount, calendars []DiscoveredCalendar, addressBooks []DiscoveredAddressBook) (string, error) {
	if p == nil {
		return "", authctx.ErrUnauthenticated
	}
	scope := account.Scope()
	for _, selected := range calendars {
		href, err := url.Parse(selected.Href)
		if err != nil || !href.IsAbs() || !scope.Allows(href) || strings.TrimSpace(selected.Name) == "" {
			return "", httpx.NewProblem(422, "invalid_calendar_selection", "Choose Calendars from the connection test.")
		}
	}
	for _, selected := range addressBooks {
		href, err := url.Parse(selected.Href)
		if err != nil || !href.IsAbs() || !scope.Allows(href) || strings.TrimSpace(selected.Name) == "" {
			return "", httpx.NewProblem(422, "invalid_address_book_selection", "Choose Address Books from the connection test.")
		}
	}
	connectionID, err := id.New(id.PrefixSyncConnection)
	if err != nil {
		return "", calendar.MapError(err)
	}
	cipher, err := s.SealCredential(ctx, p.UserID, connectionID, CredentialPurpose, account.Credential)
	if err != nil {
		return "", calendar.MapError(err)
	}
	if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{ID: connectionID, WorkspaceID: p.WorkspaceID, Kind: kind}); err != nil {
		return "", calendar.MapError(err)
	}
	var appID sql.NullString
	if account.App != nil {
		appID = sql.NullString{String: account.App.ID, Valid: true}
	}
	err = q.CreateDAVConnection(ctx, sqlcgen.CreateDAVConnectionParams{
		ConnectionID: connectionID, Provider: account.Provider, AccountLabel: account.Label,
		ServerUrl: account.Server.String(), Origin: outbound.Origin(account.Server), AuthKind: account.AuthKind,
		OauthApplicationID: appID, CredentialCipher: cipher, GrantReadOnly: GoogleGrantReadOnly(kind, account.Credential),
	})
	if err != nil {
		return "", calendar.MapError(err)
	}
	if kind == KindGoogle && (account.App == nil || !GoogleAppAsksForContacts(account.App.Scopes)) {
		// The sign-in never asked for Contacts. The first sync confirms the
		// grant once it does.
		if err := q.SetDAVContactsScopeMissing(ctx, sqlcgen.SetDAVContactsScopeMissingParams{ContactsScopeMissing: true, ConnectionID: connectionID}); err != nil {
			return "", calendar.MapError(err)
		}
	}
	if account.GrantID != "" {
		if _, err := s.oauth.ConsumeGrantTx(ctx, q, provideroauth.PurposeSync, p.WorkspaceID, account.GrantID); err != nil {
			if errors.Is(err, provideroauth.ErrGrantExpired) {
				return "", httpx.NewProblem(422, "invalid_oauth_grant", "The provider sign-in expired. Sign in again.")
			}
			return "", calendar.MapError(err)
		}
	}
	for _, selected := range calendars {
		collection, err := upsertDAVCollection(ctx, q, p.WorkspaceID, connectionID, providersync.Collection{
			// Writability waits for the first server-side discovery.
			Href: selected.Href, Name: strings.TrimSpace(selected.Name), Color: providersync.NormalizeColor(selected.Color),
		})
		if err != nil {
			return "", calendar.MapError(err)
		}
		if davFollowed(collection) {
			continue // Listed twice.
		}
		if err := s.followDAVCollectionTx(ctx, q, collection); err != nil {
			return "", calendar.MapError(err)
		}
	}
	for _, selected := range addressBooks {
		collection, err := upsertDAVCollection(ctx, q, p.WorkspaceID, connectionID, providersync.Collection{
			Pillar: providersync.PillarContacts, Href: selected.Href, Name: strings.TrimSpace(selected.Name),
		})
		if err != nil {
			return "", calendar.MapError(err)
		}
		if davFollowed(collection) || !davContacts(collection) {
			continue // Listed twice.
		}
		if err := s.followDAVAddressBookTx(ctx, q, collection); err != nil {
			return "", calendar.MapError(err)
		}
	}
	job, err := s.EnqueueSyncTx(ctx, q, p.WorkspaceID, connectionID)
	if err != nil {
		return "", calendar.MapError(err)
	}
	if err := s.recordChangeTx(ctx, q, p.WorkspaceID, "sync_connection", connectionID, "", "", wsync.OpUpsert); err != nil {
		return "", calendar.MapError(err)
	}
	return job.ID, nil
}

// ReauthorizePassword replaces the saved basic-auth credentials on connectionID
// and queues a sync job, returning its job ID.
func (s *Service) ReauthorizePassword(ctx context.Context, p *authctx.Principal, connectionID, rawUsername, password string) (string, error) {
	var jobID string
	err := s.writeTx(ctx, p, false, false, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		row, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: workspace, ID: connectionID})
		if err != nil {
			return err
		}
		if row.AuthKind != AuthBasic {
			return httpx.NewProblem(409, "reauthorize_with_oauth", "This connection signs in with the provider. Sign in again instead.")
		}
		username := strings.TrimSpace(rawUsername)
		if username == "" {
			return httpx.NewProblem(422, "invalid_credentials", "Enter the account username and app password.")
		}
		cipher, err := s.SealCredential(ctx, row.UserID, row.ID, CredentialPurpose, Credential{Username: username, Password: password})
		if err != nil {
			return err
		}
		jobID, err = s.reauthorizedDAVTx(ctx, q, row, cipher, sql.NullString{}, username, false)
		return err
	})
	return jobID, err
}

// reauthorizedDAVTx stores new credentials and starts a sync with them.
// grantReadOnly records that the provider only granted reading.
func (s *Service) reauthorizedDAVTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.GetDAVConnectionRow, cipher string, app sql.NullString,
	label string, grantReadOnly bool) (string, error) {
	if err := q.UpdateDAVCredentials(ctx, sqlcgen.UpdateDAVCredentialsParams{
		ConnectionID: row.ID, WorkspaceID: row.WorkspaceID, CredentialCipher: cipher,
		OauthApplicationID: app, AccountLabel: label, GrantReadOnly: grantReadOnly,
	}); err != nil {
		return "", err
	}
	if grantReadOnly != row.GrantReadOnly {
		// Signing in again with more or less access changes at once whether
		// the account's Calendars can be edited.
		collections, err := q.ListDAVCollections(ctx, sqlcgen.ListDAVCollectionsParams{WorkspaceID: row.WorkspaceID, ConnectionID: row.ID})
		if err != nil {
			return "", err
		}
		for _, collection := range collections {
			if err := s.applyDAVAccessTx(ctx, q, collection, davAccountReadOnly(row.ReadOnly, grantReadOnly)); err != nil {
				return "", err
			}
		}
	}
	if err := q.SetSyncConnectionState(ctx, sqlcgen.SetSyncConnectionStateParams{
		WorkspaceID: row.WorkspaceID, ID: row.ID, State: "pending", Detail: "",
	}); err != nil {
		return "", err
	}
	job, err := s.EnqueueSyncTx(ctx, q, row.WorkspaceID, row.ID)
	if err != nil {
		return "", err
	}
	if err := s.recordChangeTx(ctx, q, row.WorkspaceID, "sync_connection", row.ID, "", "", wsync.OpUpsert); err != nil {
		return "", err
	}
	return job.ID, nil
}

// FollowCreatedCalendar registers and follows a freshly created remote
// Calendar on connectionID (used by Google Calendar creation) and queues sync.
func (s *Service) FollowCreatedCalendar(ctx context.Context, p *authctx.Principal, connectionID string, created providersync.Collection) (CollectionResource, error) {
	var out CollectionResource
	err := s.writeTx(ctx, p, false, false, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		collection, err := upsertDAVCollection(ctx, q, workspace, connectionID, created)
		if err != nil {
			return err
		}
		if !davFollowed(collection) {
			if err := s.followDAVCollectionTx(ctx, q, collection); err != nil {
				return err
			}
		}
		if collection, err = q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: workspace, ID: collection.ID}); err != nil {
			return err
		}
		if _, err := s.EnqueueSyncTx(ctx, q, workspace, connectionID); err != nil {
			return err
		}
		if err := s.recordChangeTx(ctx, q, workspace, "sync_connection", connectionID, "", "", wsync.OpUpsert); err != nil {
			return err
		}
		readOnly, err := q.GetDAVConnectionReadOnly(ctx, connectionID)
		if err != nil {
			return err
		}
		out = CollectionResourceFromRow(collection, readOnly)
		return nil
	})
	return out, err
}

func upsertDAVCollection(ctx context.Context, q *sqlcgen.Queries, workspace, connectionID string, c providersync.Collection) (sqlcgen.DavCollection, error) {
	pillar := c.Pillar
	if pillar == "" {
		pillar = providersync.PillarCalendar
	}
	collectionID, err := id.New(id.PrefixSyncCollection)
	if err != nil {
		return sqlcgen.DavCollection{}, err
	}
	return q.UpsertDAVCollection(ctx, sqlcgen.UpsertDAVCollectionParams{
		ID: collectionID, ConnectionID: connectionID, WorkspaceID: workspace, Pillar: string(pillar), Href: c.Href,
		RemoteName: c.Name, RemoteColor: c.Color, RemoteWritable: c.Writable,
	})
}

// followDAVCollectionTx creates the local mirror of a collection. It is
// two-way when the provider grants write access and the User has not turned
// writing off.
func (s *Service) followDAVCollectionTx(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection) error {
	connectionReadOnly, err := q.GetDAVConnectionReadOnly(ctx, collection.ConnectionID)
	if err != nil {
		return err
	}
	calendarID, err := id.New(id.PrefixCalendar)
	if err != nil {
		return err
	}
	created, err := calendar.CreateCalendarRowTx(ctx, q, collection.WorkspaceID, calendarID, collection.RemoteName, collection.RemoteColor)
	if err != nil {
		return err
	}
	cal, err := q.LinkDAVCalendar(ctx, sqlcgen.LinkDAVCalendarParams{
		WorkspaceID: collection.WorkspaceID, ID: calendarID, Color: created.Color, ReadOnly: davReadOnly(collection, connectionReadOnly),
		ConnectionID: sql.NullString{String: collection.ConnectionID, Valid: true},
	})
	if err != nil {
		return err
	}
	if _, err := q.FollowDAVCollection(ctx, sqlcgen.FollowDAVCollectionParams{
		WorkspaceID: collection.WorkspaceID, ID: collection.ID, CalendarID: sql.NullString{String: calendarID, Valid: true},
	}); err != nil {
		return err
	}
	return s.recordChangeTx(ctx, q, collection.WorkspaceID, "calendar", cal.ID, "", calendar.CollectionETag(cal.ID, cal.Version), wsync.OpUpsert)
}

// requireGoogleContactsAccessTx refuses to follow a Google account's Contacts
// while Google does not let Outpost read them. Other accounts pass.
func (s *Service) requireGoogleContactsAccessTx(ctx context.Context, q *sqlcgen.Queries, workspace, connectionID string) error {
	row, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: workspace, ID: connectionID})
	if err != nil || row.Kind != KindGoogle {
		return err
	}
	scopes := ""
	if row.OauthApplicationID.Valid {
		app, err := s.oauth.GetApplicationTx(ctx, q, row.OauthApplicationID.String)
		if err != nil && !errors.Is(err, provideroauth.ErrApplicationNotFound) {
			return err
		}
		scopes = app.Scopes
	}
	switch GoogleConnectionContactsAccess(row.Kind, scopes, row.ContactsScopeMissing) {
	case ContactsAdminRequired:
		return httpx.NewProblem(409, "contacts_access_required", "Outpost's Google sign-in option does not ask for contacts. Ask an Admin to add the Contacts scope, then choose Reauthorize.")
	case ContactsSignInAgain:
		return httpx.NewProblem(409, "contacts_access_required", "Google is not letting Outpost see this account's contacts. Choose Reauthorize, sign in, and allow Outpost to see your contacts.")
	}
	return nil
}

// FollowCollection mirrors an available remote Calendar or Address Book and
// queues a sync job, returning its job ID.
func (s *Service) FollowCollection(ctx context.Context, p *authctx.Principal, collectionID string) (string, error) {
	var jobID string
	err := s.writeTx(ctx, p, false, false, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		collection, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: workspace, ID: collectionID})
		if err != nil {
			return err
		}
		if !collection.Available {
			return httpx.NewProblem(409, "collection_unavailable", "The provider no longer lists this "+davCollectionNoun(collection)+".")
		}
		switch {
		case davFollowed(collection):
		case davContacts(collection):
			if err := s.requireGoogleContactsAccessTx(ctx, q, workspace, collection.ConnectionID); err != nil {
				return err
			}
			if err := s.followDAVAddressBookTx(ctx, q, collection); err != nil {
				return err
			}
		default:
			if err := s.followDAVCollectionTx(ctx, q, collection); err != nil {
				return err
			}
		}
		job, err := s.EnqueueSyncTx(ctx, q, workspace, collection.ConnectionID)
		if err != nil {
			return err
		}
		if err := s.recordChangeTx(ctx, q, workspace, "sync_connection", collection.ConnectionID, "", "", wsync.OpUpsert); err != nil {
			return err
		}
		jobID = job.ID
		return nil
	})
	return jobID, err
}

// PreviewCollectionUnfollow counts the local events or Contacts owned by
// collectionID.
func (s *Service) PreviewCollectionUnfollow(ctx context.Context, workspaceID, collectionID string) (DisconnectCounts, error) {
	var counts DisconnectCounts
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		collection, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: workspaceID, ID: collectionID})
		if err != nil {
			return err
		}
		if collection.CalendarID.Valid {
			counts.Events, err = q.CountSubscriptionEvents(ctx, sqlcgen.CountSubscriptionEventsParams{WorkspaceID: workspaceID, CalendarID: collection.CalendarID.String})
		}
		if err == nil && collection.AddressBookID.Valid {
			counts.Contacts, err = q.CountAddressBookContacts(ctx, sqlcgen.CountAddressBookContactsParams{WorkspaceID: workspaceID, AddressBookID: collection.AddressBookID.String})
		}
		return err
	})
	return counts, calendar.MapError(err)
}

// UnfollowCollection stops mirroring collectionID and removes or detaches its
// local copy.
func (s *Service) UnfollowCollection(ctx context.Context, p *authctx.Principal, collectionID string, expectedEvents, expectedContacts int64, keepCopies bool) error {
	return s.writeTx(ctx, p, false, false, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		collection, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: workspace, ID: collectionID})
		if err != nil {
			return err
		}
		if collection.CalendarID.Valid {
			count, err := q.CountSubscriptionEvents(ctx, sqlcgen.CountSubscriptionEventsParams{WorkspaceID: workspace, CalendarID: collection.CalendarID.String})
			if err != nil {
				return err
			}
			if count != expectedEvents {
				return httpx.NewProblem(409, "disconnect_count_changed", "The number of events changed. Review the updated count.")
			}
			// Unsent changes and saved conflicts belong to the mirror.
			if err := q.DeleteCollectionPushes(ctx, collection.ID); err != nil {
				return err
			}
			if err := q.DeleteCollectionConflicts(ctx, collection.ID); err != nil {
				return err
			}
			if err := q.DeleteDAVObjects(ctx, collection.ID); err != nil {
				return err
			}
			if err := q.DeleteGoogleItems(ctx, collection.ID); err != nil {
				return err
			}
			if err := s.disconnectSubscriptionCalendarTx(ctx, q, workspace, collection.CalendarID.String, keepCopies); err != nil {
				return err
			}
		}
		if collection.AddressBookID.Valid {
			count, err := q.CountAddressBookContacts(ctx, sqlcgen.CountAddressBookContactsParams{WorkspaceID: workspace, AddressBookID: collection.AddressBookID.String})
			if err != nil {
				return err
			}
			if count != expectedContacts {
				return httpx.NewProblem(409, "disconnect_count_changed", "The number of contacts changed. Review the updated count.")
			}
			if err := q.DeleteCollectionPushes(ctx, collection.ID); err != nil {
				return err
			}
			if err := q.DeleteCollectionConflicts(ctx, collection.ID); err != nil {
				return err
			}
			if err := q.DeleteDAVCards(ctx, collection.ID); err != nil {
				return err
			}
			if err := q.DeleteGoogleContacts(ctx, collection.ID); err != nil {
				return err
			}
			if err := s.disconnectSyncedAddressBookTx(ctx, q, workspace, collection.AddressBookID.String, keepCopies); err != nil {
				return err
			}
		}
		if collection.Available {
			err = q.UnfollowDAVCollection(ctx, sqlcgen.UnfollowDAVCollectionParams{WorkspaceID: workspace, ID: collection.ID})
		} else {
			err = q.DeleteDAVCollection(ctx, sqlcgen.DeleteDAVCollectionParams{WorkspaceID: workspace, ID: collection.ID})
		}
		if err != nil {
			return err
		}
		return s.recordChangeTx(ctx, q, workspace, "sync_connection", collection.ConnectionID, "", "", wsync.OpUpsert)
	})
}

// AllowCollectionEmpty clears the empty-collection guard on collectionID and
// queues a sync job, returning its job ID.
func (s *Service) AllowCollectionEmpty(ctx context.Context, p *authctx.Principal, collectionID string) (string, error) {
	var jobID string
	err := s.writeTx(ctx, p, false, false, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		collection, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: workspace, ID: collectionID})
		if err != nil {
			return err
		}
		if collection.State != StateEmptyGuard {
			return httpx.NewProblem(409, "not_guarded", "This "+davCollectionNoun(collection)+" is not waiting for an empty-collection review.")
		}
		if err := q.AllowDAVCollectionEmpty(ctx, sqlcgen.AllowDAVCollectionEmptyParams{WorkspaceID: workspace, ID: collection.ID}); err != nil {
			return err
		}
		job, err := s.EnqueueSyncTx(ctx, q, workspace, collection.ConnectionID)
		if err != nil {
			return err
		}
		jobID = job.ID
		return nil
	})
	return jobID, err
}

// SetConnectionReadOnly toggles write access across every collection of a
// provider account.
func (s *Service) SetConnectionReadOnly(ctx context.Context, p *authctx.Principal, connectionID string, readOnly bool) error {
	return s.writeTx(ctx, p, false, false, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		row, err := q.GetDAVConnection(ctx, sqlcgen.GetDAVConnectionParams{WorkspaceID: workspace, ID: connectionID})
		if err != nil {
			return err
		}
		if row.GrantReadOnly && !readOnly {
			return httpx.NewProblem(409, "read_only_provider", "Outpost can only read this Google account. Reauthorize it to edit its events.")
		}
		if err := q.SetDAVConnectionReadOnly(ctx, sqlcgen.SetDAVConnectionReadOnlyParams{
			ReadOnly: readOnly, ConnectionID: row.ID, WorkspaceID: workspace,
		}); err != nil {
			return err
		}
		collections, err := q.ListDAVCollections(ctx, sqlcgen.ListDAVCollectionsParams{WorkspaceID: workspace, ConnectionID: row.ID})
		if err != nil {
			return err
		}
		for _, collection := range collections {
			if err := s.applyDAVAccessTx(ctx, q, collection, readOnly); err != nil {
				return err
			}
		}
		return s.recordChangeTx(ctx, q, workspace, "sync_connection", row.ID, "", "", wsync.OpUpsert)
	})
}

// SetCollectionReadOnly toggles write access for one provider collection.
func (s *Service) SetCollectionReadOnly(ctx context.Context, p *authctx.Principal, collectionID string, readOnly bool) error {
	return s.writeTx(ctx, p, false, false, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		collection, err := q.SetDAVCollectionReadOnly(ctx, sqlcgen.SetDAVCollectionReadOnlyParams{
			ReadOnly: readOnly, WorkspaceID: workspace, ID: collectionID,
		})
		if err != nil {
			return err
		}
		connectionReadOnly, err := q.GetDAVConnectionReadOnly(ctx, collection.ConnectionID)
		if err != nil {
			return err
		}
		if err := s.applyDAVAccessTx(ctx, q, collection, connectionReadOnly); err != nil {
			return err
		}
		return s.recordChangeTx(ctx, q, workspace, "sync_connection", collection.ConnectionID, "", "", wsync.OpUpsert)
	})
}

// SetCollectionDAVExposure shows or hides a followed provider Calendar or
// Address Book to native CalDAV/CardDAV clients.
func (s *Service) SetCollectionDAVExposure(ctx context.Context, p *authctx.Principal, collectionID string, exposed bool) error {
	return s.writeTx(ctx, p, false, false, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		row, err := q.GetDAVCollection(ctx, sqlcgen.GetDAVCollectionParams{WorkspaceID: workspace, ID: collectionID})
		if err != nil {
			return err
		}
		if !davFollowed(row) {
			return httpx.NewProblem(409, "collection_not_followed", "Follow this "+davCollectionNoun(row)+" before showing it to DAV clients.")
		}
		if row.AddressBookID.Valid {
			_, err = s.contacts.SetAddressBookDAVExposedTx(ctx, q, contacts.OriginUser(p.UserID), workspace, row.AddressBookID.String, exposed)
		} else {
			err = s.setCalendarDAVExposedTx(ctx, q, workspace, row.CalendarID.String, exposed)
		}
		if err != nil {
			return err
		}
		return s.recordChangeTx(ctx, q, workspace, "sync_connection", row.ConnectionID, "", "", wsync.OpUpsert)
	})
}

// SetAddressBookDAVExposure shows or hides an Address Book to native CardDAV
// clients and records the Sync Connection change when the Address Book is
// mirrored.
func (s *Service) SetAddressBookDAVExposure(ctx context.Context, p *authctx.Principal, bookID string, exposed bool) (contacts.AddressBookView, error) {
	var view contacts.AddressBookView
	err := s.writeTx(ctx, p, false, false, func(ctx context.Context, q *sqlcgen.Queries, workspace string) error {
		row, err := s.contacts.SetAddressBookDAVExposedTx(ctx, q, contacts.OriginUser(p.UserID), workspace, bookID, exposed)
		if err != nil {
			return err
		}
		if row.SyncConnectionID.Valid {
			// Settings lists the switch with the provider account too.
			if err := s.recordChangeTx(ctx, q, workspace, "sync_connection", row.SyncConnectionID.String, "", "", wsync.OpUpsert); err != nil {
				return err
			}
		}
		view, err = contacts.AddressBookViewTx(ctx, q, row)
		return err
	})
	return view, err
}

func (s *Service) setCalendarDAVExposedTx(ctx context.Context, q *sqlcgen.Queries, workspace, calendarID string, exposed bool) error {
	cal, err := q.SetCalendarDAVExposed(ctx, sqlcgen.SetCalendarDAVExposedParams{WorkspaceID: workspace, ID: calendarID, DavExposed: exposed})
	if errors.Is(err, sql.ErrNoRows) {
		return nil // Unchanged.
	}
	if err != nil {
		return err
	}
	return s.recordChangeTx(ctx, q, cal.WorkspaceID, "calendar", cal.ID, "", calendar.CollectionETag(cal.ID, cal.Version), wsync.OpUpsert)
}

// EnqueueSyncTx enqueues a sync.caldav or sync.google job for connectionID
// inside the caller's write transaction and records the active job ID on the
// connection row.
func (s *Service) EnqueueSyncTx(ctx context.Context, q *sqlcgen.Queries, workspace, connectionID string) (jobs.Job, error) {
	return enqueueDAVTx(ctx, q, s.jobs, workspace, connectionID)
}

func enqueueDAVTx(ctx context.Context, q *sqlcgen.Queries, manager *jobs.Manager, workspace, connectionID string) (jobs.Job, error) {
	payload, err := json.Marshal(connectionID)
	if err != nil {
		return jobs.Job{}, err
	}
	connectionKind, err := q.GetSyncConnectionKind(ctx, sqlcgen.GetSyncConnectionKindParams{WorkspaceID: workspace, ID: connectionID})
	if err != nil {
		return jobs.Job{}, err
	}
	kind := DAVJobKind
	if connectionKind == KindGoogle {
		kind = GoogleJobKind
	}
	job, err := manager.EnqueueTx(ctx, q, jobs.EnqueueInput{
		Kind: kind, WorkspaceID: workspace, Payload: payload, DedupeKey: kind + ":" + connectionID, MaxAttempts: 1,
	})
	if err != nil {
		return jobs.Job{}, err
	}
	return job, q.SetSyncConnectionJob(ctx, sqlcgen.SetSyncConnectionJobParams{
		ID: connectionID, WorkspaceID: workspace, JobID: sql.NullString{String: job.ID, Valid: true},
	})
}
