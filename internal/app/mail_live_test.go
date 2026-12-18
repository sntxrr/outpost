package app_test

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// closeableSSEStream is like openMailSSE but can be closed mid-test so tests
// can exercise the 30-minute active-session IDLE tail and offline polling.
type closeableSSEStream struct {
	*mailSSEStream
	closeFn func()
}

func openCloseableMailSSE(t *testing.T, f isolationFixture, cookie *http.Cookie) *closeableSSEStream {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.ti.URL+"/api/v1/events", nil)
	if err != nil {
		cancel()
		t.Fatalf("new SSE request: %v", err)
	}
	req.AddCookie(cookie)
	client := f.ti.NewHTTPClient()
	resp, err := client.Do(req)
	if err != nil {
		cancel()
		t.Fatalf("open SSE stream: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		cancel()
		t.Fatalf("SSE stream status = %d, want 200", resp.StatusCode)
	}

	events := make(chan sseFrame, 256)
	errCh := make(chan error, 1)
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer close(events)
		defer func() { _ = resp.Body.Close() }()
		scanner := bufio.NewScanner(resp.Body)
		scanner.Buffer(make([]byte, 0, 64<<10), 1<<20)
		var evName string
		var dataLines []string
		for scanner.Scan() {
			line := scanner.Text()
			if line == "" {
				if evName != "" || len(dataLines) > 0 {
					select {
					case events <- sseFrame{Event: evName, Data: strings.Join(dataLines, "\n")}:
					case <-ctx.Done():
						return
					}
					evName = ""
					dataLines = nil
				}
				continue
			}
			if strings.HasPrefix(line, ":") {
				continue
			}
			if v, ok := strings.CutPrefix(line, "event: "); ok {
				evName = strings.TrimSpace(v)
			} else if v, ok := strings.CutPrefix(line, "data: "); ok {
				dataLines = append(dataLines, v)
			}
		}
		if err := scanner.Err(); err != nil && ctx.Err() == nil {
			errCh <- err
		}
	}()

	var once sync.Once
	closeFn := func() {
		once.Do(func() {
			cancel()
			_ = resp.Body.Close()
			client.CloseIdleConnections()
			<-done
		})
	}
	t.Cleanup(closeFn)
	return &closeableSSEStream{
		mailSSEStream: &mailSSEStream{events: events, errCh: errCh},
		closeFn:       closeFn,
	}
}

func (s *mailSSEStream) waitMailCounts(t *testing.T, match func(sse.MailCountsUpdatedEvent) bool) sse.MailCountsUpdatedEvent {
	t.Helper()
	for {
		select {
		case <-t.Context().Done():
			t.Fatalf("test context ended waiting for mail.counts_updated: %v", t.Context().Err())
		case err := <-s.errCh:
			t.Fatalf("SSE stream error waiting for mail.counts_updated: %v", err)
		case frame, ok := <-s.events:
			if !ok {
				t.Fatal("SSE stream closed before matching mail.counts_updated")
			}
			if frame.Event != sse.EventMailCountsUpdated {
				continue
			}
			var ev sse.MailCountsUpdatedEvent
			if err := json.Unmarshal([]byte(frame.Data), &ev); err != nil {
				continue
			}
			if match(ev) {
				return ev
			}
		}
	}
}

func TestMailLiveIdleDeliveryRefreshAndReconnectHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	fakeAcct, err := fake.AddAccount("alice@example.test", "idle-live-pw")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}
	uidInitial, err := fakeAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		Subject: "Initial message",
		Body:    "Already in INBOX before IDLE starts.",
		Date:    time.Date(2026, 11, 25, 10, 0, 0, 0, time.UTC),
	})
	if err != nil {
		t.Fatalf("DeliverMessage initial: %v", err)
	}

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)

	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Personal",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "idle-live-pw",
	})
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	// Wait for IDLE to be active on INBOX.
	stats, err := fakeAcct.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool {
		return s.Idling == 1 && s.IdleStarts >= 1
	})
	if err != nil {
		t.Fatalf("wait for IDLE: %v (stats=%+v)", err, stats)
	}
	firstStarts := stats.IdleStarts

	// 1. Live delivery via IDLE without advancing the test clock.
	uidLive, err := fakeAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Login Codes <codes@example.test>",
		Subject: "Your sign-in code is 482910",
		Body:    "Use 482910 within 5 minutes.",
		Date:    time.Date(2026, 11, 26, 9, 1, 0, 0, time.UTC),
	})
	if err != nil {
		t.Fatalf("DeliverMessage live: %v", err)
	}
	countsEv := stream.waitMailCounts(t, func(ev sse.MailCountsUpdatedEvent) bool {
		if ev.AccountID != acct.ID {
			return false
		}
		for _, fc := range ev.Folders {
			if fc.UnreadCount == 2 && fc.TotalCount == 2 {
				return true
			}
		}
		return false
	})
	if len(countsEv.Folders) == 0 {
		t.Fatal("expected folder counts in mail.counts_updated")
	}
	page := listMailMessagesHTTP(t, f, f.aliceCookie, "")
	var foundLive bool
	for _, m := range page.Items {
		if m.UID == int64(uidLive) && m.Subject == "Your sign-in code is 482910" {
			foundLive = true
		}
	}
	if !foundLive {
		t.Fatalf("live-delivered message UID %d not in message list: %+v", uidLive, page.Items)
	}

	// 2. Server-side flag change (\Seen on another device) and expunge arrive live via IDLE.
	if err := fakeAcct.SetFlags("INBOX", []imap.UID{uidInitial}, imap.StoreFlagsAdd, imap.FlagSeen); err != nil {
		t.Fatalf("SetFlags: %v", err)
	}
	stream.waitMailCounts(t, func(ev sse.MailCountsUpdatedEvent) bool {
		if ev.AccountID != acct.ID {
			return false
		}
		for _, fc := range ev.Folders {
			if fc.UnreadCount == 1 && fc.TotalCount == 2 {
				return true
			}
		}
		return false
	})

	// 3. IDLE refreshes inside the 29-minute RFC 2177 limit on the test clock.
	f.ti.Clock.Advance(25 * time.Minute)
	stats, err = fakeAcct.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool {
		return s.IdleStarts >= firstStarts+1 && s.Idling == 1
	})
	if err != nil {
		t.Fatalf("wait for IDLE refresh: %v (stats=%+v)", err, stats)
	}
	if stats.MaxOpen > 2 {
		t.Fatalf("MaxOpen after IDLE refresh = %d, want <= 2", stats.MaxOpen)
	}

	// Mail delivered after the refresh still arrives live without moving the clock.
	if _, err := fakeAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		Subject: "After IDLE refresh",
		Body:    "Delivered right after 25-minute refresh.",
		Date:    time.Date(2026, 11, 26, 9, 26, 0, 0, time.UTC),
	}); err != nil {
		t.Fatalf("DeliverMessage after refresh: %v", err)
	}
	stream.waitMailCounts(t, func(ev sse.MailCountsUpdatedEvent) bool {
		if ev.AccountID != acct.ID {
			return false
		}
		for _, fc := range ev.Folders {
			if fc.UnreadCount == 2 && fc.TotalCount == 3 {
				return true
			}
		}
		return false
	})

	// 4. Dropped IDLE reconnects and inboxBehind catches mail delivered while down.
	// The connection has already idled >= 30s (25m on test clock), so it reconnects immediately.
	beforeDropStarts := fakeAcct.Connections().IdleStarts
	if n := fakeAcct.DropIdle(); n != 1 {
		t.Fatalf("DropIdle = %d, want 1", n)
	}
	if _, err := fakeAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Alerts <alerts@example.test>",
		Subject: "Arrived during drop",
		Body:    "Delivered while the IDLE connection was dropped.",
		Date:    time.Date(2026, 11, 26, 9, 27, 0, 0, time.UTC),
	}); err != nil {
		t.Fatalf("DeliverMessage during drop: %v", err)
	}
	stats, err = fakeAcct.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool {
		return s.Idling == 1 && s.IdleStarts > beforeDropStarts
	})
	if err != nil {
		t.Fatalf("wait for IDLE reconnect: %v (stats=%+v)", err, stats)
	}
	stream.waitMailCounts(t, func(ev sse.MailCountsUpdatedEvent) bool {
		if ev.AccountID != acct.ID {
			return false
		}
		for _, fc := range ev.Folders {
			if fc.UnreadCount == 3 && fc.TotalCount == 4 {
				return true
			}
		}
		return false
	})
	if got := fakeAcct.Connections().MaxOpen; got > 2 {
		t.Fatalf("MaxOpen = %d, want <= 2", got)
	}
}

func TestMailLiveIdleTailAndConfigurablePollHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	fakeAcct, err := fake.AddAccount("alice@example.test", "tail-poll-pw")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openCloseableMailSSE(t, f, f.aliceCookie)

	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Personal",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "tail-poll-pw",
	})
	triggerMailSyncAndWaitSSE(t, f, stream.mailSSEStream, f.aliceCookie, acct.ID, "succeeded")

	if _, err := fakeAcct.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Idling == 1 }); err != nil {
		t.Fatalf("wait for IDLE: %v", err)
	}

	// Close the User's last SSE stream. IDLE must stay up for the 30-minute tail.
	stream.closeFn()
	waitUntilNoSSE(t, f, f.alice.WorkspaceID)

	// 20 minutes into the tail: IDLE is still running and delivers new mail live.
	pollsBefore20m := countSucceededPollJobs(t, f)
	advanceAfterPollQueued(t, f, 20*time.Minute)
	waitForPollJobCount(t, f, pollsBefore20m+1)
	if _, err := fakeAcct.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Idling == 1 }); err != nil {
		t.Fatalf("IDLE should stay up during 30m tail: %v", err)
	}
	if _, err := fakeAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Samira <samira@studio.example>",
		Subject: "During 30-minute tail",
		Body:    "Delivered 20 minutes after tab closed.",
		Date:    time.Date(2026, 11, 26, 9, 20, 0, 0, time.UTC),
	}); err != nil {
		t.Fatalf("DeliverMessage in tail: %v", err)
	}
	waitForMailSubject(t, f, f.aliceCookie, "During 30-minute tail")

	// Cross the 30-minute tail boundary: IDLE stops immediately on the test clock.
	pollsBeforeTailEnd := countSucceededPollJobs(t, f)
	advanceAfterPollQueued(t, f, 11*time.Minute)
	if _, err := fakeAcct.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Open == 0 && s.Idling == 0 }); err != nil {
		t.Fatalf("IDLE did not stop after 30-minute tail: %v", err)
	}
	// Let the periodic poll tick fired by the 11-minute advance settle so its
	// ticker channel is empty before testing the configured offline interval.
	waitForPollJobCount(t, f, pollsBeforeTailEnd+1)
	waitForNoPendingMailJobs(t, f, acct.ID)

	// Configure a 10-minute poll interval for offline polling and reset last_attempt_at
	// to the current test clock so the 10-minute window starts cleanly from now.
	nowStr := f.ti.Clock.Now().UTC().Format("2006-01-02T15:04:05.000000000Z")
	if _, err := f.ti.DB.Writer().ExecContext(
		t.Context(),
		`UPDATE mail_account_sync_state SET poll_interval_minutes = 10, last_attempt_at = ? WHERE mail_account_id = ?`,
		nowStr, acct.ID,
	); err != nil {
		t.Fatalf("set poll_interval_minutes: %v", err)
	}

	// Deliver new mail while offline (no SSE, no IDLE).
	if _, err := fakeAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Digest <digest@example.test>",
		Subject: "Offline polled mail",
		Body:    "Must wait for the configured 10-minute poll interval.",
		Date:    time.Date(2026, 11, 26, 9, 32, 0, 0, time.UTC),
	}); err != nil {
		t.Fatalf("DeliverMessage offline: %v", err)
	}

	prevPolls := countSucceededPollJobs(t, f)
	syncsBeforePoll := countJobsOfKind(t, f, mail.KindSyncAccount)

	// 5 minutes later (< 10-minute configured interval): poll runs, enqueues nothing.
	advanceAfterPollQueued(t, f, 5*time.Minute)
	waitForPollJobCount(t, f, prevPolls+1)
	if got := countJobsOfKind(t, f, mail.KindSyncAccount); got != syncsBeforePoll {
		t.Fatalf("poll enqueued sync after 5m (configured 10m): got %d, want %d", got, syncsBeforePoll)
	}
	if got := fakeAcct.Connections().Idling; got != 0 {
		t.Fatalf("Idling = %d while offline, want 0", got)
	}

	// Another 6 minutes crosses the 10-minute configured poll interval.
	advanceAfterPollQueued(t, f, 6*time.Minute)
	waitForMailSubject(t, f, f.aliceCookie, "Offline polled mail")
}

func TestMailLiveConnectionCapUnderLoadHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	fakeAcct, err := fake.AddAccount("alice@example.test", "cap-load-pw")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}

	// Seed 4 old messages outside the 90-day local-copy window (headers only until opened),
	// one with an attachment, plus 2 recent messages for flag write-back.
	deliverRaw(t, fakeAcct, "INBOX", localCopyRawWithAttachment(t, "Old attachment one", localCopyOld), localCopyOld)
	deliverRaw(t, fakeAcct, "INBOX", localCopyRawWithAttachment(t, "Old attachment two", localCopyOld.Add(time.Hour)), localCopyOld.Add(time.Hour))
	deliverRaw(t, fakeAcct, "INBOX", localCopyRawWithAttachment(t, "Old attachment three", localCopyOld.Add(2*time.Hour)), localCopyOld.Add(2*time.Hour))
	deliverRaw(t, fakeAcct, "INBOX", localCopyRawWithAttachment(t, "Old attachment four", localCopyOld.Add(3*time.Hour)), localCopyOld.Add(3*time.Hour))
	for _, subj := range []string{"Recent flag one", "Recent flag two"} {
		if _, err := fakeAcct.DeliverMessage("INBOX", fakemail.SeedMessage{
			From:    "Samira <samira@studio.example>",
			Subject: subj,
			Body:    "Recent message for flag write-back.",
			Date:    localCopyRecent,
		}); err != nil {
			t.Fatalf("DeliverMessage %s: %v", subj, err)
		}
	}

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))
	stream := openMailSSE(t, f, f.aliceCookie)

	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Personal",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "cap-load-pw",
	})
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	// Wait for IDLE to be active, then reset MaxOpen to measure concurrent peak.
	if _, err := fakeAcct.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Idling == 1 }); err != nil {
		t.Fatalf("wait for IDLE: %v", err)
	}
	fakeAcct.ResetMaxConnections()

	page := listMailMessagesHTTP(t, f, f.aliceCookie, "limit=20")
	var oldIDs []string
	var recentIDs []string
	for _, m := range page.Items {
		if strings.HasPrefix(m.Subject, "Old attachment") {
			oldIDs = append(oldIDs, m.ID)
		} else if strings.HasPrefix(m.Subject, "Recent flag") {
			recentIDs = append(recentIDs, m.ID)
		}
	}
	if len(oldIDs) != 4 || len(recentIDs) != 2 {
		t.Fatalf("got %d old and %d recent messages, want 4 and 2", len(oldIDs), len(recentIDs))
	}

	// Launch concurrent on-demand body downloads, attachment part download,
	// flag write-backs, sync, and saved-account connection test all at once.
	var wg sync.WaitGroup
	errs := make(chan string, 16)

	for i, msgID := range oldIDs {
		wg.Add(1)
		go func(idx int, id string) {
			defer wg.Done()
			if idx == 0 {
				// Open attachment part directly (exercises OpenMessagePart -> ensureMessageBodyHeld).
				resp, body := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+id+"/parts/2", nil, f.aliceCookie, nil)
				if resp.StatusCode != http.StatusOK || len(body) == 0 {
					errs <- "part download failed: " + resp.Status + " " + string(body)
				}
				return
			}
			resp, body := doJSONReq(t, f.ti, http.MethodGet, mailMessagesPath+"/"+id, nil, f.aliceCookie, nil)
			if resp.StatusCode != http.StatusOK {
				errs <- "body download failed: " + resp.Status + " " + string(body)
			}
		}(i, msgID)
	}

	for _, msgID := range recentIDs {
		wg.Add(1)
		go func(id string) {
			defer wg.Done()
			resp, body := doJSONReq(t, f.ti, http.MethodPatch, mailMessagesPath+"/"+id, map[string]any{
				"is_read": true,
			}, f.aliceCookie, sameOriginHeaders(f.ti))
			if resp.StatusCode != http.StatusOK {
				errs <- "flag update failed: " + resp.Status + " " + string(body)
			}
		}(msgID)
	}

	wg.Add(1)
	go func() {
		defer wg.Done()
		resp, body := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+acct.ID+"/sync", nil, f.aliceCookie, sameOriginHeaders(f.ti))
		if resp.StatusCode != http.StatusAccepted {
			errs <- "sync failed: " + resp.Status + " " + string(body)
		}
	}()

	wg.Add(1)
	go func() {
		defer wg.Done()
		resp, body := doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+acct.ID+"/test", nil, f.aliceCookie, sameOriginHeaders(f.ti))
		if resp.StatusCode != http.StatusOK {
			errs <- "saved test failed: " + resp.Status + " " + string(body)
		}
	}()

	wg.Wait()
	close(errs)
	for msg := range errs {
		t.Error(msg)
	}

	// Wait for the enqueued sync and flag jobs to settle so their connections
	// are included in MaxOpen.
	waitForNoPendingMailJobs(t, f, acct.ID)

	stats := fakeAcct.Connections()
	if stats.MaxOpen > 2 {
		t.Fatalf("MaxOpen under concurrent load = %d, want <= 2 (stats=%+v)", stats.MaxOpen, stats)
	}
	if stats.Idling != 1 {
		t.Fatalf("Idling after load = %d, want 1", stats.Idling)
	}
}

func TestMailLiveBadgeCountsIsolationAndLifecycleHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	alicePersonalFake, err := fake.AddAccount("alice@example.test", "alice-pw")
	if err != nil {
		t.Fatal(err)
	}
	aliceWorkFake, err := fake.AddAccount("alice-work@example.test", "alice-work-pw")
	if err != nil {
		t.Fatal(err)
	}
	bobFake, err := fake.AddAccount("bob@example.test", "bob-pw")
	if err != nil {
		t.Fatal(err)
	}

	f := newIsolationFixture(t, testutil.WithProviderNetwork(fake.ProviderNetwork(true, "imap.example.test")))

	// 1. Verify default live-mail notification/badge preferences: badge dot,
	// tab title off, desktop notifications off by default.
	resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/preferences", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var prefs struct {
		BadgeMode                string `json:"badge_mode"`
		MailBadgeMode            string `json:"mail_badge_mode"`
		MailTabTitleCount        bool   `json:"mail_tab_title_count"`
		MailDesktopNotifications bool   `json:"mail_desktop_notifications"`
	}
	if err := json.Unmarshal(body, &prefs); err != nil {
		t.Fatalf("decode prefs: %v", err)
	}
	if prefs.BadgeMode != "dot" || prefs.MailBadgeMode != "dot" || prefs.MailTabTitleCount || prefs.MailDesktopNotifications {
		t.Fatalf("unexpected default prefs: %+v", prefs)
	}

	aliceStream := openCloseableMailSSE(t, f, f.aliceCookie)
	bobStream := openCloseableMailSSE(t, f, f.bobCookie)

	alicePersonal := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Personal",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "alice-pw",
	})
	aliceWork := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Work",
		"email":         "alice-work@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice-work@example.test",
		"imap_password": "alice-work-pw",
	})
	// Exclude Alice's Work account from All Inboxes.
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+aliceWork.ID, map[string]any{
		"include_in_all_inboxes": false,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	bobAcct := createMailAccountHTTP(t, f, f.bobCookie, map[string]any{
		"name":          "Bob Mail",
		"email":         "bob@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "bob@example.test",
		"imap_password": "bob-pw",
	})

	triggerMailSyncAndWaitSSE(t, f, aliceStream.mailSSEStream, f.aliceCookie, alicePersonal.ID, "succeeded")
	triggerMailSyncAndWaitSSE(t, f, aliceStream.mailSSEStream, f.aliceCookie, aliceWork.ID, "succeeded")
	triggerMailSyncAndWaitSSE(t, f, bobStream.mailSSEStream, f.bobCookie, bobAcct.ID, "succeeded")

	for name, fa := range map[string]*fakemail.Account{
		"alice-personal": alicePersonalFake,
		"alice-work":     aliceWorkFake,
		"bob":            bobFake,
	} {
		if _, err := fa.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Idling == 1 }); err != nil {
			t.Fatalf("wait for IDLE on %s: %v", name, err)
		}
	}

	// 2. Deliver mail to Bob and Alice's two accounts. Verify Workspace isolation
	// on SSE mail.counts_updated and All Inboxes unread calculation.
	if _, err := bobFake.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Secret <secret@bob.example>",
		Subject: "Bob confidential",
		Body:    "Only Bob should see this count.",
	}); err != nil {
		t.Fatal(err)
	}
	bobStream.waitMailCounts(t, func(ev sse.MailCountsUpdatedEvent) bool {
		return ev.AccountID == bobAcct.ID && len(ev.Folders) > 0 && ev.Folders[0].UnreadCount == 1
	})

	if _, err := alicePersonalFake.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Friend <friend@example.test>",
		Subject: "Personal note",
		Body:    "Counts toward All Inboxes badge.",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := aliceWorkFake.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Boss <boss@example.test>",
		Subject: "Work update",
		Body:    "Excluded from All Inboxes badge.",
	}); err != nil {
		t.Fatal(err)
	}

	var sawPersonal, sawWork bool
	for !sawPersonal || !sawWork {
		ev := aliceStream.waitMailCounts(t, func(ev sse.MailCountsUpdatedEvent) bool {
			if ev.AccountID == bobAcct.ID {
				t.Fatalf("Alice received Bob's mail.counts_updated: %+v", ev)
			}
			return len(ev.Folders) > 0 && ev.Folders[0].UnreadCount == 1
		})
		if ev.AccountID == alicePersonal.ID {
			sawPersonal = true
		}
		if ev.AccountID == aliceWork.ID {
			sawWork = true
		}
	}

	// Verify Alice's folders and accounts compute All Inboxes unread = 1 (Personal only),
	// while Work Inbox itself has unread = 1.
	resp, body = doJSONReq(t, f.ti, http.MethodGet, mailFoldersPath, nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var foldersResp struct {
		Items []mail.MailFolderResource `json:"items"`
	}
	if err := json.Unmarshal(body, &foldersResp); err != nil {
		t.Fatal(err)
	}
	allInboxesUnread := int64(0)
	workInboxUnread := int64(0)
	for _, folder := range foldersResp.Items {
		if folder.Role != "inbox" {
			continue
		}
		if folder.AccountID == bobAcct.ID {
			t.Fatalf("Alice's folder list leaked Bob's folder: %+v", folder)
		}
		if folder.AccountID == alicePersonal.ID {
			allInboxesUnread += folder.UnreadCount
		}
		if folder.AccountID == aliceWork.ID {
			workInboxUnread += folder.UnreadCount
		}
	}
	if allInboxesUnread != 1 || workInboxUnread != 1 {
		t.Fatalf("allInboxesUnread=%d workInboxUnread=%d, want 1 and 1", allInboxesUnread, workInboxUnread)
	}

	// 3. Suspending Alice while she is in her 30-minute IDLE tail immediately
	// closes both of Alice's IDLE connections without touching Bob's.
	aliceStream.closeFn()
	waitUntilNoSSE(t, f, f.alice.WorkspaceID)
	resp, body = doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+f.alice.ID, map[string]string{"status": "suspended"}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	for name, fa := range map[string]*fakemail.Account{"alice-personal": alicePersonalFake, "alice-work": aliceWorkFake} {
		if _, err := fa.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Open == 0 && s.Idling == 0 }); err != nil {
			t.Fatalf("suspended Alice's %s IDLE did not close: %v", name, err)
		}
	}
	if got := bobFake.Connections().Idling; got != 1 {
		t.Fatalf("Bob's Idling = %d after suspending Alice, want 1", got)
	}

	// 4. Closing the Instance closes Bob's IDLE connection cleanly with no leaks.
	bobStream.closeFn()
	if err := f.ti.Instance.Close(); err != nil {
		t.Fatalf("Instance.Close: %v", err)
	}
	if _, err := bobFake.WaitConnections(t.Context(), func(s fakemail.ConnStats) bool { return s.Open == 0 && s.Idling == 0 }); err != nil {
		t.Fatalf("Bob's IDLE did not close on shutdown: %v", err)
	}
}

func waitUntilNoSSE(t *testing.T, f isolationFixture, workspaceID string) {
	t.Helper()
	for f.ti.Instance.SSE().WorkspaceConnected(workspaceID) {
		if err := t.Context().Err(); err != nil {
			t.Fatalf("timed out waiting for SSE disconnect for %s: %v", workspaceID, err)
		}
		runtime.Gosched()
	}
}

func waitForMailSubject(t *testing.T, f isolationFixture, cookie *http.Cookie, subject string) {
	t.Helper()
	for {
		page := listMailMessagesHTTP(t, f, cookie, "")
		for _, m := range page.Items {
			if m.Subject == subject {
				return
			}
		}
		if err := t.Context().Err(); err != nil {
			t.Fatalf("timed out waiting for message %q: %v", subject, err)
		}
		runtime.Gosched()
	}
}

func waitForNoPendingMailJobs(t *testing.T, f isolationFixture, accountID string) {
	t.Helper()
	for {
		var n int
		if err := f.ti.DB.Reader().QueryRowContext(
			t.Context(),
			`SELECT count(*) FROM jobs WHERE kind IN (?, ?) AND status IN ('queued', 'running')`,
			mail.KindSyncAccount, mail.KindStoreFlags,
		).Scan(&n); err != nil {
			t.Fatalf("count pending mail jobs for %s: %v", accountID, err)
		}
		if n == 0 {
			return
		}
		if err := t.Context().Err(); err != nil {
			t.Fatalf("timed out waiting for mail jobs to settle (remaining=%d): %v", n, err)
		}
		runtime.Gosched()
	}
}

// advanceWhenSyncsSettled moves the clock on once no account sync is queued
// or running and the next poll is waiting for its time. Moving the clock
// under a running sync leaves the poll that follows to join that sync, which
// may have read the mailbox before the change the test is waiting on.
func (f isolationFixture) advanceWhenSyncsSettled(t *testing.T, d time.Duration) {
	t.Helper()
	f.waitSyncsSettled(t)
	f.ti.Clock.Advance(d)
}

// waitSyncsSettled waits until no account sync is queued or running and the
// next poll is waiting for its time.
func (f isolationFixture) waitSyncsSettled(t *testing.T) {
	t.Helper()
	for {
		var syncs, polls int
		now := db.FormatTime(f.ti.Clock.Now())
		if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT
			(SELECT count(*) FROM jobs WHERE kind = ? AND status IN ('queued', 'running')),
			(SELECT count(*) FROM jobs WHERE kind = ? AND status = 'queued' AND run_at > ?)`,
			mail.KindSyncAccount, mail.KindPollAccounts, now,
		).Scan(&syncs, &polls); err != nil {
			t.Fatalf("count sync and poll jobs: %v", err)
		}
		if syncs == 0 && polls > 0 {
			return
		}
		if err := t.Context().Err(); err != nil {
			t.Fatalf("timed out waiting for syncs to settle (%d syncs queued or running, %d polls waiting): %v", syncs, polls, err)
		}
		runtime.Gosched()
	}
}

// advanceAfterPollQueued moves the test clock once the next periodic poll is
// queued. The job manager queues the next poll only after the last one is
// marked succeeded, at "now + interval"; moving the clock in that gap would
// schedule it after the jump and the poll would never run.
func advanceAfterPollQueued(t *testing.T, f isolationFixture, d time.Duration) {
	t.Helper()
	for {
		var n int
		if err := f.ti.DB.Reader().QueryRowContext(
			t.Context(),
			`SELECT count(*) FROM jobs WHERE kind = ? AND status = 'queued'`,
			mail.KindPollAccounts,
		).Scan(&n); err != nil {
			t.Fatalf("count queued poll jobs: %v", err)
		}
		if n > 0 {
			break
		}
		if err := t.Context().Err(); err != nil {
			t.Fatalf("timed out waiting for the next %s: %v", mail.KindPollAccounts, err)
		}
		runtime.Gosched()
	}
	f.ti.Clock.Advance(d)
}
