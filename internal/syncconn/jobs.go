package syncconn

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// RegisterJobs registers the CalDAV/Google sync jobs and adaptive periodic
// poller with manager.
func (s *Service) RegisterJobs(manager *jobs.Manager) error {
	for _, kind := range []string{DAVJobKind, GoogleJobKind} {
		if err := manager.Register(kind, jobs.PoolIO, func(ctx context.Context, rc jobs.RunContext) error {
			return s.runDAVJob(ctx, rc)
		}); err != nil {
			return err
		}
	}
	if err := manager.Register(PollDAVJobKind, jobs.PoolMaintenance, func(ctx context.Context, _ jobs.RunContext) error {
		return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := s.oauth.PruneExpiredGrantsTx(ctx, q); err != nil {
				return err
			}
			settings, err := q.GetSyncProviderSettings(ctx)
			if err != nil {
				return err
			}
			rows, err := q.ListDueDAVConnections(ctx, sqlcgen.ListDueDAVConnectionsParams{
				DueBefore:        s.Due(settings.ActivePollMinutes),
				Now:              s.Now(),
				WebhookDueBefore: s.clock.Now().Add(-GoogleWebhookSpacing).UTC().Format(db.TimestampFormat),
			})
			if err != nil {
				return err
			}
			idleDue := s.Due(settings.IdlePollMinutes)
			for _, row := range rows {
				// A User with Outpost open polls at the active interval. A
				// Google notification makes the account due at once.
				active := s.workspaceConnected(row.WorkspaceID)
				if !active && !row.PushDue && !row.WebhookDue && row.LastAttemptAt > idleDue {
					continue
				}
				if _, err := enqueueDAVTx(ctx, q, manager, row.WorkspaceID, row.ID); err != nil {
					return err
				}
			}
			return nil
		})
	}); err != nil {
		return err
	}
	return manager.SchedulePeriodic(jobs.PeriodicSpec{
		Kind: PollDAVJobKind, Pool: jobs.PoolMaintenance, Interval: time.Minute, DedupeKey: "periodic:" + PollDAVJobKind, MaxAttempts: 1,
	})
}

func (s *Service) runDAVJob(ctx context.Context, rc jobs.RunContext) error {
	job := rc.Job
	var connectionID string
	if err := json.Unmarshal(job.Payload, &connectionID); err != nil {
		return jobs.Permanent(errors.New("Invalid CalDAV sync job."))
	}
	key := sqlcgen.GetDAVConnectionParams{WorkspaceID: job.WorkspaceID, ID: connectionID}
	current, err := s.store.Queries().GetDAVConnection(ctx, key)
	if errors.Is(err, sql.ErrNoRows) {
		return nil // Disconnected after enqueue.
	}
	if err != nil {
		return err
	}
	if current.UserStatus != "active" || current.CredentialCipher == "" || current.JobID.String != job.ID {
		return nil
	}
	settings, err := s.store.Queries().GetSyncProviderSettings(ctx)
	if err != nil {
		return err
	}
	// The webhook notifications this run answers: any that arrive later leave
	// the account due again.
	var webhookSeq int64
	if current.Kind == KindGoogle {
		if webhookSeq, err = s.store.Queries().GetGoogleWebhookSeq(ctx, connectionID); err != nil {
			return err
		}
	}
	// Local changes go out first, so the fetch below sees the provider
	// versions they produced and any remaining collision is a real one.
	var fetched FetchResult
	session, fetchErr := s.OpenSession(ctx, settings, current)
	if fetchErr == nil {
		fetchErr = s.pushDAV(ctx, job, session)
	}
	if fetchErr == nil {
		snapshot, known, err := davSnapshot(ctx, s.store.Queries(), job.WorkspaceID, connectionID)
		if err != nil {
			return err
		}
		if current.Kind == KindGoogle {
			fetched, fetchErr = s.fetchGoogleAndSyncChannels(ctx, session, settings, current, snapshot, known)
		} else {
			fetchErr = session.Do(ctx, func(client *providersync.DAVClient) error {
				var err error
				fetched, err = fetchDAVCollections(ctx, client, current, session.Server, snapshot, known)
				return err
			})
		}
	}
	if errors.Is(fetchErr, jobs.ErrLeaseLost) {
		return fetchErr
	}
	expectedCipher := current.CredentialCipher
	if session != nil {
		expectedCipher = session.Cipher
	}

	var resultErr error
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		// The connection, credentials, job lease, account and outbound policy
		// must still authorize this write after the network round trips.
		if ok, err := s.davJobCurrent(ctx, q, job, connectionID, expectedCipher); !ok || err != nil {
			return err
		}
		fresh, err := q.GetDAVConnection(ctx, key)
		if err != nil {
			return err
		}
		now := s.Now()
		latest, err := q.GetSyncProviderSettings(ctx)
		if err != nil {
			return err
		}
		if settings.Revision != latest.Revision && settings.PrivateOriginsJson != latest.PrivateOriginsJson {
			fetchErr = errors.New("The Instance outbound policy changed during refresh. Try Sync now again.")
		}
		attempt := sqlcgen.FinishSyncConnectionAttemptParams{
			ID: connectionID, WorkspaceID: job.WorkspaceID, State: "ready", LastAttemptAt: now, LastSuccessAt: fresh.LastSuccessAt,
		}
		var syncCounts davSyncCounts
		switch {
		case errors.Is(fetchErr, providersync.ErrUnauthorized):
			attempt.State, attempt.Detail = StateReauthorize, fetchErr.Error()
			resultErr = fetchErr
		case fetchErr != nil:
			attempt.State, attempt.Detail = "error", fetchErr.Error()
			resultErr = fetchErr
			// Changes the job could not reach wait out a backoff too, so the
			// poller does not retry a failing connection on every tick.
			if err := s.delayDuePushesTx(ctx, q, connectionID, now, fetchErr); err != nil {
				return err
			}
		default:
			calendars, books, counts, err := s.applyDAVFetchTx(ctx, q, fresh, fetched)
			if err != nil {
				return err
			}
			syncCounts = counts
			attempt.LastSuccessAt = now
			// Count again: the fetch may have settled a change whose reply was
			// lost.
			failed, err := q.CountFailedDAVPushes(ctx, connectionID)
			if err != nil {
				return err
			}
			var details []string
			if problems := davProblemsDetail(calendars, books); problems != "" {
				details = append(details, problems)
			}
			if failed > 0 {
				details = append(details, pushSummary(int(failed)))
			}
			attempt.Detail = strings.Join(details, " ")
		}
		if err := q.FinishSyncConnectionAttempt(ctx, attempt); err != nil {
			return err
		}
		// A failed run answers its notifications too: polling retries it.
		if current.Kind == KindGoogle {
			if err := q.SetGoogleWebhookSynced(ctx, sqlcgen.SetGoogleWebhookSyncedParams{
				WebhookSyncedSeq: webhookSeq, ConnectionID: connectionID,
			}); err != nil {
				return err
			}
		}
		db.AfterCommit(ctx, func() {
			if resultErr != nil {
				s.onSyncActivity(0, 0, 1)
			} else {
				s.onSyncActivity(syncCounts.calendarItems, syncCounts.contactItems, syncCounts.errors)
			}
			s.onSyncStatus(job.WorkspaceID, connectionID, attempt.State, attempt.Detail)
		})
		if err := s.recordChangeTx(ctx, q, job.WorkspaceID, "sync_connection", connectionID, "", "", wsync.OpUpsert); err != nil {
			return err
		}
		if resultErr != nil {
			return nil
		}
		// Finish in this commit, so a local change saved from now on queues a
		// new run instead of joining this one. A change saved while this job
		// ran found it already running: queue the next run for it here.
		if err := rc.CompleteTx(ctx, q, nil); err != nil {
			return err
		}
		if _, err := q.NextDuePush(ctx, sqlcgen.NextDuePushParams{ConnectionID: connectionID, NextAttemptAt: now}); errors.Is(err, sql.ErrNoRows) {
			return nil
		} else if err != nil {
			return err
		}
		_, err = s.EnqueueSyncTx(ctx, q, job.WorkspaceID, connectionID)
		return err
	})
	if err != nil {
		return err
	}
	if resultErr != nil {
		return jobs.Permanent(resultErr)
	}
	return nil
}

// davSnapshot lists a connection's collections and the provider versions
// Outpost holds for each followed one.
func davSnapshot(ctx context.Context, q *sqlcgen.Queries, workspace, connectionID string) ([]sqlcgen.DavCollection, map[string]map[string]string, error) {
	snapshot, err := q.ListDAVCollections(ctx, sqlcgen.ListDAVCollectionsParams{WorkspaceID: workspace, ConnectionID: connectionID})
	if err != nil {
		return nil, nil, err
	}
	known := make(map[string]map[string]string)
	for _, collection := range snapshot {
		switch {
		case collection.CalendarID.Valid:
			objects, err := q.ListDAVObjects(ctx, collection.ID)
			if err != nil {
				return nil, nil, err
			}
			known[collection.ID] = make(map[string]string, len(objects))
			for _, object := range objects {
				known[collection.ID][object.Href] = object.Etag
			}
		case collection.AddressBookID.Valid:
			cards, err := q.ListDAVCards(ctx, collection.ID)
			if err != nil {
				return nil, nil, err
			}
			known[collection.ID] = make(map[string]string, len(cards))
			for _, card := range cards {
				known[collection.ID][card.Href] = card.Etag
			}
		}
	}
	return snapshot, known, nil
}

// davProblemsDetail summarizes the collections that need the User's attention.
func davProblemsDetail(calendars, books int) string {
	switch {
	case calendars > 0 && books > 0:
		return fmt.Sprintf("%d %s and %d %s need attention.", calendars, plural(calendars, "Calendar", "Calendars"),
			books, plural(books, "Address Book", "Address Books"))
	case calendars > 0:
		return fmt.Sprintf("%d %s need attention.", calendars, plural(calendars, "Calendar", "Calendars"))
	case books > 0:
		return fmt.Sprintf("%d %s need attention.", books, plural(books, "Address Book", "Address Books"))
	}
	return ""
}

func plural(n int, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}

// listDAVPillar lists one pillar's collections from the saved home, and
// discovers the home again when it moved or was never found.
func listDAVPillar(homeURL string, list func(*url.URL) ([]providersync.Collection, error),
	discover func() (providersync.Discovery, error)) ([]providersync.Collection, string, error) {
	var discovered []providersync.Collection
	var err error
	if home, parseErr := url.Parse(homeURL); homeURL != "" && parseErr == nil {
		discovered, err = list(home)
	}
	if homeURL == "" || (err != nil && !errors.Is(err, providersync.ErrUnauthorized)) {
		found, discoverErr := discover()
		if discoverErr != nil {
			return nil, homeURL, discoverErr
		}
		return found.Calendars, found.Home, nil
	}
	return discovered, homeURL, err
}

func fetchDAVCollections(ctx context.Context, client *providersync.DAVClient, row sqlcgen.GetDAVConnectionRow, server *url.URL,
	snapshot []sqlcgen.DavCollection, known map[string]map[string]string) (FetchResult, error) {
	result := FetchResult{Listed: map[providersync.Pillar]bool{}}
	followed := map[providersync.Pillar]bool{}
	for _, collection := range snapshot {
		if davFollowed(collection) {
			followed[providersync.Pillar(collection.Pillar)] = true
		}
	}
	calendars, home, calendarErr := listDAVPillar(row.CalendarHomeUrl, func(home *url.URL) ([]providersync.Collection, error) {
		return client.Calendars(ctx, home)
	}, func() (providersync.Discovery, error) { return client.Discover(ctx, server) })
	books, bookHome, bookErr := listDAVPillar(row.AddressbookHomeUrl, func(home *url.URL) ([]providersync.Collection, error) {
		return client.AddressBooks(ctx, home)
	}, func() (providersync.Discovery, error) {
		return client.DiscoverAddressBooks(ctx, providersync.ContactsStart(row.Provider, server))
	})
	// A pillar the account does not offer, or that the credential cannot read
	// (an app password scoped to CalDAV), is skipped unless the User follows
	// one of its collections or neither pillar could be listed.
	switch {
	case calendarErr != nil && (followed[providersync.PillarCalendar] || bookErr != nil):
		return result, calendarErr
	case bookErr != nil && followed[providersync.PillarContacts]:
		return result, bookErr
	}
	if calendarErr == nil {
		result.Listed[providersync.PillarCalendar], result.Home = true, home
		result.Discovered = append(result.Discovered, calendars...)
	}
	if bookErr == nil {
		result.Listed[providersync.PillarContacts], result.BookHome = true, bookHome
		result.Discovered = append(result.Discovered, books...)
	}
	listed := make(map[string]providersync.Collection, len(result.Discovered))
	for _, c := range result.Discovered {
		listed[c.Href] = c
	}
	for _, collection := range snapshot {
		remote, available := listed[collection.Href]
		if !davFollowed(collection) || !available || string(remote.Pillar) != collection.Pillar {
			continue
		}
		item := fetchCollection(ctx, client, collection, remote, known[collection.ID])
		if errors.Is(item.Err, providersync.ErrUnauthorized) {
			return result, item.Err
		}
		result.Collections = append(result.Collections, item)
	}
	return result, nil
}

func fetchCollection(ctx context.Context, client *providersync.DAVClient, collection sqlcgen.DavCollection,
	remote providersync.Collection, known map[string]string) FetchedCollection {
	item := FetchedCollection{Collection: collection, CTag: remote.CTag}
	var want []string
	if remote.SupportsSync {
		changes, err := client.Sync(ctx, collection.Href, collection.SyncToken)
		switch {
		case errors.Is(err, providersync.ErrInvalidSyncToken):
			// Cursor expiry: list the whole collection and reconcile by UID.
			changes, err = client.Sync(ctx, collection.Href, "")
			item.Full = true
		case err == nil && collection.SyncToken == "":
			item.Full = true
		}
		if err != nil {
			item.Err = err
			return item
		}
		item.Token = changes.Token
		if item.Full {
			item.Members = changes.Changed
		} else {
			item.Removed = changes.Removed
		}
		for _, member := range changes.Changed {
			if etag, ok := known[member.Href]; !ok || etag != member.ETag || member.ETag == "" {
				want = append(want, member.Href)
			}
		}
	} else {
		if collection.Ctag != "" && remote.CTag != "" && collection.Ctag == remote.CTag && collection.State != StateEmptyGuard {
			item.Unchanged = true
			return item
		}
		members, err := client.Members(ctx, collection.Href)
		if err != nil {
			item.Err = err
			return item
		}
		item.Full, item.Members = true, members
		for _, member := range members {
			if etag, ok := known[member.Href]; !ok || etag != member.ETag || member.ETag == "" {
				want = append(want, member.Href)
			}
		}
	}
	if len(want) > 0 {
		objects, err := client.Multiget(ctx, providersync.Pillar(collection.Pillar), collection.Href, want)
		if err != nil {
			item.Err = err
			return item
		}
		item.Objects = objects
	}
	return item
}

type davSyncCounts struct {
	calendarItems int64
	contactItems  int64
	errors        int64
}

// applyDAVFetchTx commits one sync. It returns how many Calendars and Address
// Books need the User's attention, plus aggregate counts of applied items and
// collection errors for Instance monitoring.
func (s *Service) applyDAVFetchTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.GetDAVConnectionRow, fetched FetchResult) (int, int, davSyncCounts, error) {
	if fetched.Label != "" && fetched.Label != row.AccountLabel {
		if err := q.SetDAVAccountLabel(ctx, sqlcgen.SetDAVAccountLabelParams{AccountLabel: fetched.Label, ConnectionID: row.ID}); err != nil {
			return 0, 0, davSyncCounts{}, err
		}
		if err := s.applyLinkedAddressBookColorsTx(ctx, q, row.WorkspaceID, row.ID); err != nil {
			return 0, 0, davSyncCounts{}, err
		}
	}
	if fetched.Home != "" && fetched.Home != row.CalendarHomeUrl {
		if err := q.SetDAVCalendarHome(ctx, sqlcgen.SetDAVCalendarHomeParams{CalendarHomeUrl: fetched.Home, ConnectionID: row.ID}); err != nil {
			return 0, 0, davSyncCounts{}, err
		}
	}
	if fetched.BookHome != "" && fetched.BookHome != row.AddressbookHomeUrl {
		if err := q.SetDAVAddressBookHome(ctx, sqlcgen.SetDAVAddressBookHomeParams{AddressbookHomeUrl: fetched.BookHome, ConnectionID: row.ID}); err != nil {
			return 0, 0, davSyncCounts{}, err
		}
	}
	if missing := fetched.ContactsScopeMissing; missing != nil && *missing != row.ContactsScopeMissing {
		if err := q.SetDAVContactsScopeMissing(ctx, sqlcgen.SetDAVContactsScopeMissingParams{ContactsScopeMissing: *missing, ConnectionID: row.ID}); err != nil {
			return 0, 0, davSyncCounts{}, err
		}
	}
	listed := make(map[string]bool, len(fetched.Discovered))
	for _, remote := range fetched.Discovered {
		listed[remote.Href] = true
		collection, err := upsertDAVCollection(ctx, q, row.WorkspaceID, row.ID, remote)
		if err != nil {
			return 0, 0, davSyncCounts{}, err
		}
		if collection.Pillar != string(remote.Pillar) {
			continue // One URL cannot serve both pillars; keep the first.
		}
		if err := s.applyRemoteDisplayTx(ctx, q, collection); err != nil {
			return 0, 0, davSyncCounts{}, err
		}
		if err := s.applyRemoteAddressBookNameTx(ctx, q, collection); err != nil {
			return 0, 0, davSyncCounts{}, err
		}
		if err := s.applyDAVAccessTx(ctx, q, collection, davAccountReadOnly(row.ReadOnly, row.GrantReadOnly)); err != nil {
			return 0, 0, davSyncCounts{}, err
		}
	}
	collections, err := q.ListDAVCollections(ctx, sqlcgen.ListDAVCollectionsParams{WorkspaceID: row.WorkspaceID, ConnectionID: row.ID})
	if err != nil {
		return 0, 0, davSyncCounts{}, err
	}
	current := make(map[string]sqlcgen.DavCollection, len(collections))
	for _, collection := range collections {
		current[collection.ID] = collection
		switch {
		case listed[collection.Href] || !fetched.Listed[providersync.Pillar(collection.Pillar)]:
		case !davFollowed(collection):
			// Nothing local depends on a collection nobody followed.
			if err := q.DeleteDAVCollection(ctx, sqlcgen.DeleteDAVCollectionParams{WorkspaceID: row.WorkspaceID, ID: collection.ID}); err != nil {
				return 0, 0, davSyncCounts{}, err
			}
		case collection.Available:
			// Keep the cached copy until the User removes it.
			if err := q.MarkDAVCollectionUnavailable(ctx, sqlcgen.MarkDAVCollectionUnavailableParams{WorkspaceID: row.WorkspaceID, ID: collection.ID}); err != nil {
				return 0, 0, davSyncCounts{}, err
			}
		}
	}
	calendars, books := 0, 0
	var counts davSyncCounts
	for _, item := range fetched.Collections {
		collection, ok := current[item.Collection.ID]
		if !ok || collection.CalendarID != item.Collection.CalendarID || collection.AddressBookID != item.Collection.AddressBookID {
			continue // Unfollowed or followed again during the fetch.
		}
		if davContacts(collection) {
			state, err := s.applyFetchedAddressBookTx(ctx, q, collection, item)
			if err != nil {
				return 0, 0, davSyncCounts{}, err
			}
			if state != "" {
				books++
			}
			switch {
			case item.Err != nil:
				counts.errors++
			case !item.Unchanged && state != StateEmptyGuard:
				counts.contactItems += int64(len(item.Objects) + len(item.Removed))
			}
			continue
		}
		state, err := s.applyFetchedCollectionTx(ctx, q, collection, item)
		if err != nil {
			return 0, 0, davSyncCounts{}, err
		}
		if state != "" {
			calendars++
		}
		switch {
		case item.Err != nil:
			counts.errors++
		case !item.Unchanged && state != StateEmptyGuard:
			counts.calendarItems += int64(len(item.Objects) + len(item.Removed))
		}
	}
	return calendars, books, counts, nil
}

// applyRemoteDisplayTx follows the provider's name and color unless the User
// set their own in Outpost.
func (s *Service) applyRemoteDisplayTx(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection) error {
	if !collection.CalendarID.Valid {
		return nil
	}
	cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: collection.WorkspaceID, ID: collection.CalendarID.String})
	if err != nil {
		return err
	}
	name, color := cal.Name, cal.Color
	if !collection.NamePreference && collection.RemoteName != "" {
		name = collection.RemoteName
	}
	if !collection.ColorPreference && collection.RemoteColor != "" {
		color = collection.RemoteColor
	}
	if name == cal.Name && color == cal.Color {
		return nil
	}
	cal, err = q.SetSyncedCalendarDisplay(ctx, sqlcgen.SetSyncedCalendarDisplayParams{WorkspaceID: cal.WorkspaceID, ID: cal.ID, Name: name, Color: color})
	if err != nil {
		return err
	}
	return s.recordChangeTx(ctx, q, cal.WorkspaceID, "calendar", cal.ID, "", calendar.CollectionETag(cal.ID, cal.Version), wsync.OpUpsert)
}

func (s *Service) applyFetchedCollectionTx(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, item FetchedCollection) (string, error) {
	key := sqlcgen.SetDAVCollectionStateParams{WorkspaceID: collection.WorkspaceID, ID: collection.ID}
	if item.Err != nil {
		key.State, key.Detail = "error", item.Err.Error()
		return key.State, q.SetDAVCollectionState(ctx, key)
	}
	if item.Unchanged {
		return collection.State, nil
	}
	calendarID := collection.CalendarID.String
	objects, err := q.ListDAVObjects(ctx, collection.ID)
	if err != nil {
		return "", err
	}
	stored := make(map[string]sqlcgen.DavObject, len(objects))
	liveEvents := 0
	for _, object := range objects {
		stored[object.Href] = object
		if object.Kind == "event" && object.EventID.Valid {
			liveEvents++
		}
	}
	pending, err := pendingPushes(ctx, q, collection.ID)
	if err != nil {
		return "", err
	}
	var removed []string
	if item.Full {
		present := make(map[string]bool, len(item.Members))
		for _, member := range item.Members {
			present[member.Href] = true
		}
		for href := range stored {
			if !present[href] {
				removed = append(removed, href)
			}
		}
	} else {
		for _, href := range item.Removed {
			if _, ok := stored[href]; ok {
				removed = append(removed, href)
			}
		}
	}
	// A previously populated collection that suddenly reports no events keeps
	// its local copies until the User confirms.
	removedEvents := 0
	for _, href := range removed {
		if object := stored[href]; object.Kind == "event" && object.EventID.Valid {
			removedEvents++
		}
	}
	if liveEvents > 0 && removedEvents == liveEvents && len(item.Objects) == 0 && !collection.AllowEmpty {
		key.State, key.Detail = StateEmptyGuard, "The provider unexpectedly reported this Calendar as empty. Local events were kept."
		return key.State, q.SetDAVCollectionState(ctx, key)
	}

	skipped := 0
	attached := make(map[string]bool)
	for _, object := range item.Objects {
		// A provider change to a member with an unsent local change is a
		// collision: the provider copy stays live and the local edit is kept.
		if settled, err := s.settleIncomingTx(ctx, q, collection, pending, object.Href, &object); settled || err != nil {
			if err != nil {
				return "", err
			}
			if kept, err := q.GetDAVObject(ctx, sqlcgen.GetDAVObjectParams{CollectionID: collection.ID, Href: object.Href}); err == nil && kept.EventID.Valid {
				attached[kept.EventID.String] = true
			}
			continue
		}
		ok, err := s.applyRemoteObjectTx(ctx, q, collection, calendarID, stored, object, attached)
		if err != nil {
			return "", err
		}
		if !ok {
			skipped++
		}
		if err := refreshFetchedConflicts(ctx, q, collection.ID, object); err != nil {
			return "", err
		}
	}
	for _, href := range removed {
		object := stored[href]
		if settled, err := s.settleIncomingTx(ctx, q, collection, pending, href, nil); settled || err != nil {
			if err != nil {
				return "", err
			}
			continue
		}
		if err := q.DeleteDAVObject(ctx, sqlcgen.DeleteDAVObjectParams{CollectionID: collection.ID, Href: href}); err != nil {
			return "", err
		}
		if err := refreshConflicts(ctx, q, collection.ID, href, "", "", ""); err != nil {
			return "", err
		}
		if object.Kind != "event" || !object.EventID.Valid || attached[object.EventID.String] {
			continue // A renamed member kept its event.
		}
		event, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: collection.WorkspaceID, ID: object.EventID.String})
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return "", err
		}
		if err := s.calendar.DeleteEventTx(ctx, q, calendar.OriginProviderMirror(), event); err != nil {
			return "", err
		}
	}
	state, detail := "", ""
	if skipped > 0 {
		state, detail = "error", fmt.Sprintf("%d %s could not be read and %s skipped.", skipped, plural(skipped, "event", "events"), plural(skipped, "was", "were"))
	}
	if item.AfterApplyTx != nil {
		if err := item.AfterApplyTx(ctx, q); err != nil {
			return "", err
		}
	}
	return state, q.SaveDAVCollectionCursor(ctx, sqlcgen.SaveDAVCollectionCursorParams{
		WorkspaceID: collection.WorkspaceID, ID: collection.ID, SyncToken: item.Token, Ctag: item.CTag, State: state, Detail: detail,
	})
}

// refreshFetchedConflicts shows a fetched provider copy in the open conflicts
// of its member, linked to the event that now mirrors it.
func refreshFetchedConflicts(ctx context.Context, q *sqlcgen.Queries, collectionID string, object providersync.Object) error {
	mirror, err := q.GetDAVObject(ctx, sqlcgen.GetDAVObjectParams{CollectionID: collectionID, Href: object.Href})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	return refreshConflicts(ctx, q, collectionID, object.Href, calendar.NormalizeRemote(object.Data), object.ETag, mirror.EventID.String)
}

// applyRemoteObjectTx mirrors one fetched member. It returns false when the
// member could not be used.
func (s *Service) applyRemoteObjectTx(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, calendarID string,
	stored map[string]sqlcgen.DavObject, object providersync.Object, attached map[string]bool) (bool, error) {
	raw := calendar.NormalizeRemote(object.Data)
	payload, isEvent, err := calendar.InspectRemote(raw)
	record := sqlcgen.UpsertDAVObjectParams{CollectionID: collection.ID, Href: object.Href, Etag: object.ETag, Kind: "ignored"}
	if !isEvent {
		// Tasks and journals are remembered so they are never fetched or changed.
		return true, q.UpsertDAVObject(ctx, record)
	}
	if err != nil {
		return false, q.UpsertDAVObject(ctx, record)
	}
	previous, known := stored[object.Href]
	var event sqlcgen.CalendarEvent
	if known && previous.Kind == "event" && previous.EventID.Valid {
		event, err = q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{WorkspaceID: collection.WorkspaceID, ID: previous.EventID.String})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return false, err
		}
	}
	if event.ID != "" && attached[event.ID] {
		return false, q.UpsertDAVObject(ctx, record) // Another member already claimed this event.
	}
	if event.ID == "" || event.Uid != payload.UID {
		// Match by UID so a refreshed or renamed member keeps its identity.
		match, err := q.GetCalendarEventByUID(ctx, sqlcgen.GetCalendarEventByUIDParams{WorkspaceID: collection.WorkspaceID, CalendarID: calendarID, Uid: payload.UID})
		switch {
		case err == nil:
			if attached[match.ID] {
				return false, q.UpsertDAVObject(ctx, record) // Two members share a UID.
			}
			if event.ID != "" && event.ID != match.ID {
				if err := s.calendar.DeleteEventTx(ctx, q, calendar.OriginProviderMirror(), event); err != nil {
					return false, err
				}
			}
			event = match
		case errors.Is(err, sql.ErrNoRows):
			if event.ID != "" {
				if err := s.calendar.DeleteEventTx(ctx, q, calendar.OriginProviderMirror(), event); err != nil {
					return false, err
				}
				event = sqlcgen.CalendarEvent{}
			}
		default:
			return false, err
		}
	}
	if event.ID == "" {
		eventID, err := id.New(id.PrefixEvent)
		if err != nil {
			return false, err
		}
		if event, err = s.calendar.InsertEventTx(ctx, q, calendar.OriginProviderMirror(), collection.WorkspaceID, calendarID, eventID, "", payload); err != nil {
			return false, err
		}
	} else if event.Ical != payload.Raw {
		if event, err = s.calendar.ReplaceEventTx(ctx, q, calendar.OriginProviderMirror(), event, calendarID, payload); err != nil {
			return false, err
		}
	}
	attached[event.ID] = true
	record.Kind, record.EventID = "event", sql.NullString{String: event.ID, Valid: true}
	return true, q.UpsertDAVObject(ctx, record)
}
