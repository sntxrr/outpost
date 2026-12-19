package syncconn_test

import (
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

const (
	googleWebhookPath    = "/api/v1/sync/google/notifications"
	googleWebhookAddress = "https://outpost.example.com" + googleWebhookPath
)

// newGoogleWebhookFixture runs an Instance whose public URL Google could
// reach, with the fake Google dating channels by the Instance clock.
func newGoogleWebhookFixture(t *testing.T) googleFixture {
	t.Helper()
	f := newGoogleFixture(t, testutil.WithEnv(map[string]string{"OUTPOST_PUBLIC_URL": "https://outpost.example.com"}))
	f.google.setNow(f.TI.Clock.Now)
	return f
}

type syncSettings struct {
	httpapi.SyncProviderSettings
	ETag string
}

func (f googleFixture) syncSettings(t *testing.T) syncSettings {
	t.Helper()
	apiclient.StepUp(t, f.TI, f.AdminCookie, isolationPassword)
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodGet, "/api/v1/admin/settings/sync", nil, f.AdminCookie, nil)
	apiclient.AssertStatus(t, resp, body, 200, "")
	return apiclient.Decode[syncSettings](t, body)
}

// setWebhooks turns Google webhooks on or off, keeping the other settings.
func (f googleFixture) setWebhooks(t *testing.T, on bool) (*http.Response, []byte) {
	t.Helper()
	settings := f.syncSettings(t)
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = settings.ETag
	origins := settings.PrivateOrigins
	if origins == nil {
		origins = []string{}
	}
	return apiclient.DoJSON(t, f.TI, http.MethodPut, "/api/v1/admin/settings/sync", map[string]any{
		"feed_poll_minutes": settings.FeedPollMinutes, "private_origins": origins, "google_webhooks": on,
	}, f.AdminCookie, headers)
}

// notify sends a notification as Google would: headers only, no cookie.
func (f googleFixture) notify(t *testing.T, header http.Header, query string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, f.TI.URL+googleWebhookPath+query, strings.NewReader(`{"workspace_id":"elsewhere"}`))
	if err != nil {
		t.Fatal(err)
	}
	for key, values := range header {
		req.Header[key] = values
	}
	resp, err := f.TI.Client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	return resp
}

func (f googleFixture) assertNotified(t *testing.T, header http.Header, status int) {
	t.Helper()
	if resp := f.notify(t, header, ""); resp.StatusCode != status {
		t.Fatalf("notification answered %d, want %d", resp.StatusCode, status)
	}
}

// watchReplies records what Outpost answered to notifications the fake sent
// while events.watch was still replying.
type watchReplies struct {
	mu    sync.Mutex
	codes []int
}

func (r *watchReplies) all() []int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.codes)
}

// notifyOnWatch makes the fake send states for every channel it opens before
// it replies to events.watch, as Google does with its first message.
func (f googleFixture) notifyOnWatch(states ...string) *watchReplies {
	replies := &watchReplies{}
	f.google.setOnWatch(func(channel googleFakeChannel) {
		for number, state := range states {
			code := -1 // The request failed; the test reports it.
			if req, err := http.NewRequest(http.MethodPost, f.TI.URL+googleWebhookPath, nil); err == nil {
				for key, values := range googleNotification(channel, state, number) {
					req.Header[key] = values
				}
				if resp, err := f.TI.Client.Do(req); err == nil {
					_ = resp.Body.Close()
					code = resp.StatusCode
				}
			}
			replies.mu.Lock()
			replies.codes = append(replies.codes, code)
			replies.mu.Unlock()
		}
	})
	return replies
}

func (f googleFixture) storedChannels(t *testing.T) int {
	t.Helper()
	var n int
	if err := f.TI.DB.Reader().QueryRowContext(t.Context(), `SELECT count(*) FROM google_calendar_channels`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func channelIDs(channels []googleFakeChannel) []string {
	ids := make([]string, 0, len(channels))
	for _, channel := range channels {
		ids = append(ids, channel.ID)
	}
	slices.Sort(ids)
	return ids
}

func (f googleFixture) channel(t *testing.T, id string) googleFakeChannel {
	t.Helper()
	for _, channel := range f.google.allChannels() {
		if channel.ID == id {
			return channel
		}
	}
	t.Fatalf("channel %s was never opened", id)
	return googleFakeChannel{}
}

// assertIncremental checks every events request since before used the saved
// sync token: a notification only ever starts the normal incremental pull.
func (f googleFixture) assertIncremental(t *testing.T, calendarID string, before int) {
	t.Helper()
	requests := f.eventsRequests(calendarID)
	if len(requests) <= before {
		t.Fatalf("no events request for %s", calendarID)
	}
	for _, req := range requests[before:] {
		if query, _ := url.ParseQuery(req.Query); query.Get("syncToken") == "" {
			t.Fatalf("a notification started a full listing: %+v", req)
		}
	}
}

// TestGoogleCalendarWebhooksUnavailableHTTP checks webhooks stay off, and
// say why, on an Instance Google cannot reach.
func TestGoogleCalendarWebhooksUnavailableHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleFixture(t, testutil.WithPlainHTTP())
	f.seed()
	f.connectGoogle(t, nil)

	settings := f.syncSettings(t)
	if settings.GoogleWebhooks || settings.GoogleWebhooksAvailable || settings.GoogleWebhookURL != "" ||
		!strings.Contains(settings.GoogleWebhooksReason, "HTTPS") {
		t.Fatalf("webhooks should be unavailable over plain HTTP: %+v", settings.SyncProviderSettings)
	}
	resp, body := f.setWebhooks(t, true)
	apiclient.AssertStatus(t, resp, body, 422, "google_webhooks_unavailable")
	if !strings.Contains(string(body), "HTTPS") {
		t.Fatalf("the refusal should say why: %s", body)
	}
	f.syncNow(t, "succeeded")
	if connection := f.connection(t); connection.Webhooks != "off" || len(f.google.allChannels()) != 0 {
		t.Fatalf("webhooks opened channels while unavailable: %+v %+v", connection, f.google.allChannels())
	}
	f.assertNotified(t, googleNotification(googleFakeChannel{ID: "made-up", Token: "t", ResourceID: "r"}, "exists", 1), http.StatusNotFound)
	f.assertReadOnlyGoogle(t)
}

// TestGoogleCalendarWebhooksHTTP walks one account through opt-in,
// notifications, forged requests, renewal, refusal, expiry, polling fallback
// and opt-out.
func TestGoogleCalendarWebhooksHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleWebhookFixture(t)
	// Google may close a channel sooner than asked; a short life keeps the
	// renewal and expiry steps to a few hours of clock.
	f.google.setLifetime(30 * time.Hour)
	f.seed()
	f.connectGoogle(t, nil)
	connection := f.connection(t)

	// Off by default, even when Google could reach the Instance.
	settings := f.syncSettings(t)
	if settings.GoogleWebhooks || !settings.GoogleWebhooksAvailable || settings.GoogleWebhookURL != googleWebhookAddress || settings.GoogleWebhooksReason != "" {
		t.Fatalf("webhooks should be available but off: %+v", settings.SyncProviderSettings)
	}
	if connection.Webhooks != "off" || len(f.google.allChannels()) != 0 {
		t.Fatalf("channels opened before an Admin turned webhooks on: %+v", connection)
	}

	// Turning them on resyncs the account, which opens one channel per
	// followed Calendar at the public address. Google confirms each channel
	// before it replies, and Outpost already knows the channel by then.
	handshakes := f.notifyOnWatch("sync")
	job := f.connectionJob(t, connection.ID)
	resp, body := f.setWebhooks(t, true)
	apiclient.AssertStatus(t, resp, body, 200, "")
	job = f.waitJobChange(t, connection.ID, job)
	awaitSyncJob(t, f.syncFixture, job, "succeeded")
	if got := handshakes.all(); !slices.Equal(got, []int{http.StatusOK, http.StatusOK}) {
		t.Fatalf("Google's first messages answered %v, want two 200s", got)
	}
	open := f.google.openChannels("")
	if len(open) != 2 || len(f.google.openChannels(googlePrimary)) != 1 || len(f.google.openChannels(googleTeam)) != 1 {
		t.Fatalf("expected a channel for each followed Calendar: %+v", open)
	}
	for _, channel := range open {
		if channel.Address != googleWebhookAddress || len(channel.Token) < 40 {
			t.Fatalf("unexpected channel: %+v", channel)
		}
	}
	if got := f.connection(t); got.Webhooks != "active" || got.WebhooksDetail != "" {
		t.Fatalf("webhooks should be active: %+v", got)
	}
	primary := f.google.openChannels(googlePrimary)[0]

	// Google's first message confirms the channel and starts nothing.
	f.assertNotified(t, googleNotification(primary, "sync", 0), http.StatusOK)
	if f.connectionJob(t, connection.ID) != job {
		t.Fatal("a sync message started a sync")
	}

	// A change notification starts the normal incremental pull at once.
	f.TI.Clock.Advance(31 * time.Second)
	f.google.put(googlePrimary, googleEvent("lunch", "Team lunch", "2027-03-02T12:00:00-05:00"))
	before := len(f.eventsRequests(googlePrimary))
	f.assertNotified(t, googleNotification(primary, "exists", 1), http.StatusOK)
	if f.connectionJob(t, connection.ID) == job {
		t.Fatal("a change notification did not start a sync")
	}
	job = f.waitJobChange(t, connection.ID, job)
	awaitSyncJob(t, f.syncFixture, job, "succeeded")
	if subscriptionEvents(t, f.syncFixture)["Team lunch"].ID == "" {
		t.Fatal("the notified change was not imported")
	}
	f.assertIncremental(t, googlePrimary, before)

	// A burst right after a sync waits out the spacing, then the poller
	// runs it once instead of the idle interval.
	f.google.put(googleTeam, googleEvent("demo", "Demo day", "2027-03-03T15:00:00-05:00"))
	team := f.google.openChannels(googleTeam)[0]
	f.assertNotified(t, googleNotification(team, "exists", 1), http.StatusOK)
	f.assertNotified(t, googleNotification(team, "exists", 2), http.StatusOK)
	if f.connectionJob(t, connection.ID) != job {
		t.Fatal("a notification right after a sync started another at once")
	}
	before = len(f.eventsRequests(googleTeam))
	f.pollAfter(t, time.Minute)
	job = f.waitJobChange(t, connection.ID, job)
	awaitSyncJob(t, f.syncFixture, job, "succeeded")
	if subscriptionEvents(t, f.syncFixture)["Demo day"].ID == "" {
		t.Fatal("the poller did not run the waiting notification")
	}
	f.assertIncremental(t, googleTeam, before)

	// Requests that do not match a channel Outpost opened change nothing,
	// whatever the body or query claim.
	f.TI.Clock.Advance(31 * time.Second)
	forged := []googleFakeChannel{
		{ID: "made-up", Token: primary.Token, ResourceID: primary.ResourceID},
		{ID: primary.ID, Token: "guessed", ResourceID: primary.ResourceID},
		{ID: primary.ID, Token: primary.Token, ResourceID: team.ResourceID},
		{ID: primary.ID, Token: team.Token, ResourceID: primary.ResourceID},
	}
	for _, channel := range forged {
		f.assertNotified(t, googleNotification(channel, "exists", 9), http.StatusNotFound)
	}
	missing := googleNotification(primary, "exists", 9)
	missing.Del("X-Goog-Channel-Token")
	f.assertNotified(t, missing, http.StatusNotFound)
	if resp := f.notify(t, googleNotification(googleFakeChannel{ID: "made-up", Token: "t", ResourceID: "r"}, "exists", 9), "?connection_id="+connection.ID); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("a query naming the account was trusted: %d", resp.StatusCode)
	}
	if f.connectionJob(t, connection.ID) != job {
		t.Fatal("a forged notification started a sync")
	}

	// A sync within a day of expiry opens replacement channels before it
	// stops the old ones, and only the new ones are accepted afterwards. A
	// change Google reports on a new channel before the sync stores its reply
	// still counts: the account stays due and the poller syncs it again.
	old := f.google.openChannels("")
	early := f.notifyOnWatch("sync", "exists")
	f.pollAfter(t, 6*time.Hour+time.Minute)
	job = f.waitJobChange(t, connection.ID, job)
	awaitSyncJob(t, f.syncFixture, job, "succeeded")
	f.google.setOnWatch(nil)
	if got := early.all(); !slices.Equal(got, []int{http.StatusOK, http.StatusOK, http.StatusOK, http.StatusOK}) {
		t.Fatalf("notifications during renewal answered %v, want four 200s", got)
	}
	renewed := f.google.openChannels("")
	if len(renewed) != 2 || slices.ContainsFunc(renewed, func(c googleFakeChannel) bool { return slices.Contains(channelIDs(old), c.ID) }) {
		t.Fatalf("channels were not renewed: %+v -> %+v", old, renewed)
	}
	for _, channel := range old {
		if !f.channel(t, channel.ID).Stopped {
			t.Fatalf("the replaced channel %s was not stopped", channel.ID)
		}
	}
	if f.storedChannels(t) != 2 {
		t.Fatalf("stored %d channels after renewal, want 2", f.storedChannels(t))
	}
	before = len(f.eventsRequests(googlePrimary))
	f.pollAfter(t, time.Minute)
	job = f.waitJobChange(t, connection.ID, job)
	awaitSyncJob(t, f.syncFixture, job, "succeeded")
	f.assertIncremental(t, googlePrimary, before)
	f.TI.Clock.Advance(31 * time.Second)
	f.assertNotified(t, googleNotification(old[0], "exists", 10), http.StatusNotFound)
	f.assertNotified(t, googleNotification(f.google.openChannels(googlePrimary)[0], "exists", 1), http.StatusOK)
	job = f.waitJobChange(t, connection.ID, job)
	awaitSyncJob(t, f.syncFixture, job, "succeeded")

	// When Google refuses a renewal, the open channels keep working until
	// they expire, and then the account shows why and keeps polling.
	refusal := "Unauthorized WebHook callback channel: " + googleWebhookAddress
	f.google.setRefuseWatch(refusal)
	f.pollAfter(t, 7*time.Hour)
	job = f.waitJobChange(t, connection.ID, job)
	awaitSyncJob(t, f.syncFixture, job, "succeeded")
	if got := f.google.openChannels(""); !slices.Equal(channelIDs(got), channelIDs(renewed)) {
		t.Fatalf("a refused renewal closed the open channels: %+v", got)
	}
	if got := f.connection(t); got.Webhooks != "active" {
		t.Fatalf("open channels should still count as active: %+v", got)
	}
	f.TI.Clock.Advance(31 * time.Second)
	f.assertNotified(t, googleNotification(renewed[0], "exists", 2), http.StatusOK)
	job = f.waitJobChange(t, connection.ID, job)
	awaitSyncJob(t, f.syncFixture, job, "succeeded")

	f.pollAfter(t, 24*time.Hour)
	job = f.waitJobChange(t, connection.ID, job)
	awaitSyncJob(t, f.syncFixture, job, "succeeded")
	if got := f.connection(t); got.Webhooks != "failed" || !strings.Contains(got.WebhooksDetail, refusal) || got.State != "ready" {
		t.Fatalf("an expired, refused account should show Google's reason: %+v", got)
	}
	if len(f.google.openChannels("")) != 0 {
		t.Fatal("the fake still has open channels after expiry")
	}
	f.assertNotified(t, googleNotification(renewed[0], "exists", 3), http.StatusNotFound)
	f.google.put(googlePrimary, googleEvent("walk", "Morning walk", "2027-03-04T07:00:00-05:00"))
	f.pollAfter(t, 21*time.Minute)
	job = f.waitJobChange(t, connection.ID, job)
	awaitSyncJob(t, f.syncFixture, job, "succeeded")
	if subscriptionEvents(t, f.syncFixture)["Morning walk"].ID == "" {
		t.Fatal("polling stopped while webhooks failed")
	}

	// Once Google accepts the address again, the next sync after the retry
	// delay opens fresh channels.
	f.google.setRefuseWatch("")
	f.pollAfter(t, time.Hour+time.Minute)
	job = f.waitJobChange(t, connection.ID, job)
	awaitSyncJob(t, f.syncFixture, job, "succeeded")
	if got := f.connection(t); got.Webhooks != "active" || len(f.google.openChannels("")) != 2 || f.storedChannels(t) != 2 {
		t.Fatalf("webhooks did not recover: %+v %+v", got, f.google.openChannels(""))
	}

	// Turning webhooks off stops every channel at the next sync.
	reopened := f.google.openChannels("")
	resp, body = f.setWebhooks(t, false)
	apiclient.AssertStatus(t, resp, body, 200, "")
	job = f.waitJobChange(t, connection.ID, job)
	awaitSyncJob(t, f.syncFixture, job, "succeeded")
	for _, channel := range reopened {
		if !f.channel(t, channel.ID).Stopped {
			t.Fatalf("turning webhooks off left channel %s open", channel.ID)
		}
	}
	if got := f.connection(t); got.Webhooks != "off" || f.storedChannels(t) != 0 {
		t.Fatalf("webhooks should be off: %+v", got)
	}
	f.TI.Clock.Advance(31 * time.Second)
	f.assertNotified(t, googleNotification(reopened[0], "exists", 5), http.StatusNotFound)
	if f.connectionJob(t, connection.ID) != job {
		t.Fatal("a notification after opt-out started a sync")
	}
	f.assertReadOnlyGoogle(t)
}

// TestGoogleCalendarWebhookDisconnectHTTP checks disconnecting an account
// stops its channels at Google and forgets them.
func TestGoogleCalendarWebhookDisconnectHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleWebhookFixture(t)
	f.seed()
	f.connectGoogle(t, nil)
	connection := f.connection(t)
	job := f.connectionJob(t, connection.ID)
	resp, body := f.setWebhooks(t, true)
	apiclient.AssertStatus(t, resp, body, 200, "")
	awaitSyncJob(t, f.syncFixture, f.waitJobChange(t, connection.ID, job), "succeeded")
	channel := f.google.openChannels(googlePrimary)[0]
	if len(f.google.openChannels("")) != 2 {
		t.Fatalf("expected two open channels: %+v", f.google.openChannels(""))
	}

	f.disconnect(t, connection.ID, 5)
	if f.storedChannels(t) != 0 {
		t.Fatal("disconnecting kept the account's channels")
	}
	if open := f.google.openChannels(""); len(open) != 0 {
		t.Fatalf("disconnecting left channels open at Google: %+v", open)
	}
	f.TI.Clock.Advance(31 * time.Second)
	f.assertNotified(t, googleNotification(channel, "exists", 1), http.StatusNotFound)
}

// TestGoogleCalendarWebhookDisconnectAfterTokenExpiryHTTP checks that
// disconnecting a Google account after its access token has expired still
// refreshes the token from the pre-delete snapshot and stops open channels at
// Google.
func TestGoogleCalendarWebhookDisconnectAfterTokenExpiryHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleWebhookFixture(t)
	f.seed()
	f.connectGoogle(t, nil)
	connection := f.connection(t)
	job := f.connectionJob(t, connection.ID)
	// Keep the idle polling interval longer than the 2-hour clock jump below so
	// the background periodic poller does not race ahead of disconnect and
	// refresh the token before the connection is deleted.
	settings := f.syncSettings(t)
	headers := apiclient.SameOriginHeaders(f.TI)
	headers["If-Match"] = settings.ETag
	origins := settings.PrivateOrigins
	if origins == nil {
		origins = []string{}
	}
	resp, body := apiclient.DoJSON(t, f.TI, http.MethodPut, "/api/v1/admin/settings/sync", map[string]any{
		"feed_poll_minutes": settings.FeedPollMinutes, "private_origins": origins, "idle_poll_minutes": 240, "google_webhooks": true,
	}, f.AdminCookie, headers)
	apiclient.AssertStatus(t, resp, body, 200, "")
	awaitSyncJob(t, f.syncFixture, f.waitJobChange(t, connection.ID, job), "succeeded")
	if len(f.google.openChannels("")) != 2 {
		t.Fatalf("expected two open channels: %+v", f.google.openChannels(""))
	}
	refreshesBefore := f.refreshes(t)

	// Expire the stored access token before disconnecting.
	f.TI.Clock.Advance(2 * time.Hour)
	f.disconnect(t, connection.ID, 5)
	if f.storedChannels(t) != 0 {
		t.Fatal("disconnecting kept the account's channels")
	}
	if open := f.google.openChannels(""); len(open) != 0 {
		t.Fatalf("disconnecting after token expiry left channels open at Google: %+v", open)
	}
	if got := f.refreshes(t); got != refreshesBefore+1 {
		t.Fatalf("refreshes during expired disconnect = %d, want %d", got, refreshesBefore+1)
	}
}

// TestGoogleCalendarWebhookRateLimitHTTP checks a sender of unmatched
// notifications is refused for a while, while its notifications for open
// channels still arrive: Google sends both from the same addresses.
func TestGoogleCalendarWebhookRateLimitHTTP(t *testing.T) {
	t.Parallel()
	f := newGoogleWebhookFixture(t)
	f.seed()
	f.connectGoogle(t, nil)
	connection := f.connection(t)
	job := f.connectionJob(t, connection.ID)
	resp, body := f.setWebhooks(t, true)
	apiclient.AssertStatus(t, resp, body, 200, "")
	awaitSyncJob(t, f.syncFixture, f.waitJobChange(t, connection.ID, job), "succeeded")
	live := f.google.openChannels(googlePrimary)[0]

	forged := googleNotification(googleFakeChannel{ID: "made-up", Token: "t", ResourceID: "r"}, "exists", 1)
	for range 30 {
		f.assertNotified(t, forged, http.StatusNotFound)
	}
	resp = f.notify(t, forged, "")
	if resp.StatusCode != http.StatusTooManyRequests || resp.Header.Get("Retry-After") == "" {
		t.Fatalf("the 31st unmatched notification answered %d", resp.StatusCode)
	}
	f.assertNotified(t, googleNotification(live, "sync", 1), http.StatusOK)
	f.TI.Clock.Advance(10*time.Minute + time.Second)
	f.assertNotified(t, forged, http.StatusNotFound)
}
