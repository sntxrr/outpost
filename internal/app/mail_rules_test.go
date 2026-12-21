package app_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

// waitMailJobsSucceeded waits on SSE job.updated events (checking SQLite first
// so jobs that completed before this call are never missed) until every kind in
// want has at least want[kind] succeeded rows and zero failed/cancelled rows.
func waitMailJobsSucceeded(t *testing.T, f isolationFixture, stream *mailSSEStream, want map[string]int) {
	t.Helper()
	done := func() bool {
		for kind, wantCount := range want {
			var succeeded, failed int
			if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
				`SELECT
					COALESCE(SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END), 0),
					COALESCE(SUM(CASE WHEN status IN ('failed', 'cancelled') THEN 1 ELSE 0 END), 0)
				 FROM jobs WHERE workspace_id = ? AND kind = ?`,
				f.alice.WorkspaceID, kind).Scan(&succeeded, &failed); err != nil {
				t.Fatalf("query jobs %s: %v", kind, err)
			}
			if failed > 0 {
				t.Fatalf("job kind %s had %d failed/cancelled rows", kind, failed)
			}
			if succeeded < wantCount {
				return false
			}
		}
		return true
	}
	for !done() {
		select {
		case <-t.Context().Done():
			t.Fatalf("context ended waiting for jobs %v: %v", want, t.Context().Err())
		case err := <-stream.errCh:
			t.Fatalf("SSE error waiting for jobs %v: %v", want, err)
		case frame, ok := <-stream.events:
			if !ok {
				t.Fatalf("SSE stream closed waiting for jobs %v", want)
			}
			if frame.Event != sse.EventJobUpdated {
				continue
			}
			var ev sse.JobUpdatedEvent
			if err := json.Unmarshal([]byte(frame.Data), &ev); err == nil {
				if ev.Status == "failed" || ev.Status == "cancelled" {
					t.Fatalf("job %s (%s) finished with status %q (err=%s)", ev.JobID, ev.Kind, ev.Status, jobError(ev.LastError))
				}
			}
		}
	}
}

func runMailRuleHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, ruleID string, dryRun bool) mail.RunMailRuleResult {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailRulesPath+"/"+ruleID+"/run", map[string]any{
		"dry_run": dryRun,
	}, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	var out mail.RunMailRuleResult
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("decode RunMailRuleResult: %v (raw=%s)", err, string(raw))
	}
	return out
}

func getMailMessageHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, messageID string) mail.MailMessageDetail {
	t.Helper()
	resp, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/mail/messages/"+messageID, nil, cookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	var out mail.MailMessageDetail
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("decode MailMessageDetail: %v (raw=%s)", err, string(raw))
	}
	return out
}

// TestMailRulesRunNowHTTP verifies POST /api/v1/mail/rules/{id}/run end-to-end:
// dry-run preview without mutation, apply with skip-and-report on a mid-move
// message, IMAP move write-back, match_count/last_matched_at updates, and SSE
// folder count refresh.
func TestMailRulesRunNowHTTP(t *testing.T) {
	t.Parallel()

	a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
		for _, spec := range []fakemail.SeedMessage{
			{
				From:    "Billing <billing@vendor.test>",
				To:      []string{"alice@example.test"},
				Subject: "Receipt #101",
				Body:    "Paid $10",
				Date:    time.Date(2026, 12, 8, 10, 0, 0, 0, time.UTC),
			},
			{
				From:    "Billing <billing@vendor.test>",
				To:      []string{"alice@example.test"},
				Subject: "Receipt #102",
				Body:    "Paid $20",
				Date:    time.Date(2026, 12, 8, 11, 0, 0, 0, time.UTC),
			},
			{
				From:    "Friend <friend@example.test>",
				To:      []string{"alice@example.test"},
				Subject: "Lunch tomorrow?",
				Body:    "Let's grab coffee",
				Date:    time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC),
			},
		} {
			if _, err := s.DeliverMessage("INBOX", spec); err != nil {
				t.Fatalf("deliver %s: %v", spec.Subject, err)
			}
		}
	})

	inboxMsgs := a.local(t, "INBOX")
	receipt102 := inboxMsgs["Receipt #102"]
	if receipt102.ID == "" {
		t.Fatalf("missing Receipt #102 in INBOX: %+v", inboxMsgs)
	}

	// Mark Receipt #102 as mid-move (uidvalidity = 0, placeholder uid = -1) to
	// verify Run Now skips it without aborting Receipt #101.
	if _, err := a.f.ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE mail_messages SET uidvalidity = 0, uid = -1 WHERE workspace_id = ? AND id = ?`,
		a.f.alice.WorkspaceID, receipt102.ID); err != nil {
		t.Fatalf("mark mid-move: %v", err)
	}

	rule := createMailRuleHTTP(t, a.f, a.f.aliceCookie, map[string]any{
		"name":            "Archive vendor receipts",
		"mail_account_id": a.acct.ID,
		"enabled":         false, // Run Now must work even when the rule is disabled.
		"match_mode":      "all",
		"conditions": []map[string]any{
			{"field": "from", "operator": "contains", "value": "billing@vendor.test"},
		},
		"actions": []map[string]any{
			{"type": "archive"},
			{"type": "mark_read"},
		},
	}, http.StatusCreated, "")

	// 1. Dry-run preview counts both matching messages without mutating anything.
	dry := runMailRuleHTTP(t, a.f, a.f.aliceCookie, rule.ID, true)
	if dry.MatchedCount != 2 || dry.AppliedCount != 0 || dry.SkippedCount != 0 || dry.Truncated {
		t.Fatalf("dry run = %+v, want matched=2 applied=0 skipped=0 truncated=false", dry)
	}
	if _, ok := a.local(t, "INBOX")["Receipt #101"]; !ok {
		t.Fatal("dry_run moved Receipt #101 out of INBOX")
	}

	// 2. Apply runs per-message: archives+marks-read Receipt #101, skips mid-move Receipt #102.
	applied := runMailRuleHTTP(t, a.f, a.f.aliceCookie, rule.ID, false)
	if applied.MatchedCount != 2 || applied.AppliedCount != 1 || applied.SkippedCount != 1 || applied.Truncated {
		t.Fatalf("apply run = %+v, want matched=2 applied=1 skipped=1 truncated=false", applied)
	}

	// Local state updates immediately before IMAP settles.
	localInbox := a.local(t, "INBOX")
	if _, ok := localInbox["Receipt #101"]; ok {
		t.Fatal("Receipt #101 should have left INBOX")
	}
	if _, ok := localInbox["Receipt #102"]; !ok {
		t.Fatal("mid-move Receipt #102 should have been skipped and remain in INBOX")
	}
	if _, ok := localInbox["Lunch tomorrow?"]; !ok {
		t.Fatal("non-matching Lunch tomorrow? should remain in INBOX")
	}
	archived101, ok := a.local(t, "Archive")["Receipt #101"]
	if !ok || !archived101.IsRead {
		t.Fatalf("archived Receipt #101 = %+v (ok=%v), want present and read", archived101, ok)
	}

	// Wait for durable IMAP move job to settle and verify server mailbox state.
	a.stream.waitJob(t, "", mail.KindMoveMessages, "succeeded")
	if got := serverSubjects(t, a.server, "Archive"); !slices.Equal(got, []string{"Receipt #101"}) {
		t.Fatalf("server Archive = %v, want [Receipt #101]", got)
	}

	// Rule match_count & last_matched_at reflect the 1 applied message.
	rules := listMailRulesHTTP(t, a.f, a.f.aliceCookie)
	if len(rules) != 1 || rules[0].MatchCount != 1 || rules[0].LastMatchedAt == nil {
		t.Fatalf("rule stats after Run Now = %+v", rules)
	}
}

// TestMailRulesMessageDetailListIDHTTP verifies GET /api/v1/mail/messages/{id}
// exposes list_id both for newly synced messages and via on-demand extraction
// from the cached raw blob when an older message has an empty DB list_id.
func TestMailRulesMessageDetailListIDHTTP(t *testing.T) {
	t.Parallel()

	wantListID := "Product Updates <product-updates.lists.example.test>"
	a := newTriageAccount(t, fakemail.Options{}, func(s *fakemail.Account) {
		if _, err := s.DeliverMessage("INBOX", fakemail.SeedMessage{
			From:    "Updates <updates@lists.example.test>",
			To:      []string{"alice@example.test"},
			Subject: "Monthly release notes",
			Body:    "What shipped this month",
			Date:    time.Date(2026, 12, 8, 9, 0, 0, 0, time.UTC),
			Headers: map[string]string{
				"List-Id":          wantListID,
				"List-Unsubscribe": "<https://lists.example.test/unsub>",
			},
		}); err != nil {
			t.Fatalf("deliver list msg: %v", err)
		}
	})

	msg := a.local(t, "INBOX")["Monthly release notes"]
	if msg.ID == "" {
		t.Fatal("missing synced list message")
	}

	// 1. Newly synced message returns list_id directly.
	detail := getMailMessageHTTP(t, a.f, a.f.aliceCookie, msg.ID)
	if detail.ListID != wantListID {
		t.Fatalf("detail.ListID = %q, want %q", detail.ListID, wantListID)
	}

	// 2. Simulate an older pre-migration message by clearing list_id/list_unsubscribe in DB
	// while keeping raw_blob_sha256 intact; GET must extract List-Id on demand from the blob.
	if _, err := a.f.ti.DB.Writer().ExecContext(t.Context(),
		`UPDATE mail_messages SET list_id = '', list_unsubscribe = '' WHERE workspace_id = ? AND id = ?`,
		a.f.alice.WorkspaceID, msg.ID); err != nil {
		t.Fatalf("clear list columns: %v", err)
	}
	onDemand := getMailMessageHTTP(t, a.f, a.f.aliceCookie, msg.ID)
	if onDemand.ListID != wantListID {
		t.Fatalf("on-demand detail.ListID = %q, want %q", onDemand.ListID, wantListID)
	}
}

// TestMailRulesAutoExecAndPushSuppressionIMAPHTTP verifies automatic rule
// execution on IMAP incremental arrivals (including IncludeInAllInboxes=false,
// already-seen messages, body-matching rules, and own-address echo exclusion)
// plus Web Push suppression for mark_read / archive / trash vs delivery for
// star / pin / move_to_folder (custom folder) and unmatched arrivals.
func TestMailRulesAutoExecAndPushSuppressionIMAPHTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{
		DisableIdle: true,
		Hostnames:   []string{"imap.example.test"},
	})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	aliceFake, err := fake.AddAccount("alice@example.test", "alice-pw")
	if err != nil {
		t.Fatal(err)
	}
	for _, mbox := range []string{"Archive", "Trash", "Receipts"} {
		if err := aliceFake.CreateMailbox(mbox); err != nil {
			t.Fatal(err)
		}
	}
	exclFake, err := fake.AddAccount("alice-work@example.test", "work-pw")
	if err != nil {
		t.Fatal(err)
	}
	if err := exclFake.CreateMailbox("Archive"); err != nil {
		t.Fatal(err)
	}

	// Seed an initial Inbox message that matches an upcoming rule: initial sync must NOT trigger it.
	if _, err := aliceFake.DeliverMessage("INBOX", fakemail.SeedMessage{
		From:    "Newsletter <news@vendor.test>",
		To:      []string{"alice@example.test"},
		Subject: "Seeded vendor newsletter",
		Body:    "Already present before initial sync.",
		Headers: map[string]string{"Message-ID": "<rules-imap-init@vendor.test>"},
	}); err != nil {
		t.Fatal(err)
	}

	pushHosts := []string{"fcm.googleapis.com"}
	fakePush := newFakePushService(t, pushHosts, nil)
	mergedNet := fakePush.mergeNetwork(fake.ProviderNetwork(true, "imap.example.test"), pushHosts)

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(mergedNet))
	setMailDesktopNotificationsHTTP(t, f.ti, f.aliceCookie, true)
	_, alicePriv, aliceAuth := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/alice-rules-imap", "Alice Rules Chrome")

	stream := openMailSSE(t, f, f.aliceCookie)

	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Personal",
		"email":         "alice@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "alice-pw",
	})
	exclAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Excluded Work",
		"email":         "alice-work@example.test",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice-work@example.test",
		"imap_password": "work-pw",
	})
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+exclAcct.ID, map[string]any{
		"include_in_all_inboxes": false,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	// Create Archive rule before initial sync to confirm initial sync is excluded.
	archiveRule := createMailRuleHTTP(t, f, f.aliceCookie, map[string]any{
		"name":       "Archive newsletters",
		"match_mode": "all",
		"conditions": []map[string]any{
			{"field": "from", "operator": "contains", "value": "news@vendor.test"},
		},
		"actions": []map[string]any{
			{"type": "archive"},
			{"type": "mark_read"},
		},
	}, http.StatusCreated, "")

	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, exclAcct.ID, "succeeded")

	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	exclFolders := listMailFoldersHTTP(t, f, f.aliceCookie, exclAcct.ID)
	if _, ok := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)["Seeded vendor newsletter"]; !ok {
		t.Fatal("initial sync message should remain in INBOX untouched by rule")
	}

	// Add rules covering trash (body), star+pin, and move_to_folder (Receipts).
	trashRule := createMailRuleHTTP(t, f, f.aliceCookie, map[string]any{
		"name":       "Trash secret promo body",
		"match_mode": "all",
		"conditions": []map[string]any{
			{"field": "body", "operator": "contains", "value": "secret-body-token"},
		},
		"actions": []map[string]any{
			{"type": "trash"},
		},
	}, http.StatusCreated, "")
	vipRule := createMailRuleHTTP(t, f, f.aliceCookie, map[string]any{
		"name":       "Star and pin VIP",
		"match_mode": "all",
		"conditions": []map[string]any{
			{"field": "subject", "operator": "contains", "value": "VIP"},
		},
		"actions": []map[string]any{
			{"type": "star"},
			{"type": "pin"},
		},
	}, http.StatusCreated, "")
	receiptsRule := createMailRuleHTTP(t, f, f.aliceCookie, map[string]any{
		"name":            "Move receipts",
		"mail_account_id": acct.ID,
		"match_mode":      "all",
		"conditions": []map[string]any{
			{"field": "subject", "operator": "contains", "value": "Receipt"},
		},
		"actions": []map[string]any{
			{"type": "move_to_folder", "folder_id": folders["Receipts"].ID},
		},
	}, http.StatusCreated, "")

	// Deliver incremental arrivals:
	// - Suppressed: newsletter (archive+mark_read), promo (body->trash)
	// - Non-suppressed: VIP (star+pin), Receipt (move_to_folder), plain unmatched
	// - Excluded from push but included in rules: already-seen VIP, excluded-account newsletter
	// - Excluded from both: self-sent VIP
	for _, m := range []struct {
		box *fakemail.Account
		msg fakemail.SeedMessage
	}{
		{aliceFake, fakemail.SeedMessage{
			From: "Newsletter <news@vendor.test>", To: []string{"alice@example.test"},
			Subject: "Weekly vendor issue", Body: "News content.",
			Headers: map[string]string{"Message-ID": "<r-imap-news@vendor.test>"},
		}},
		{aliceFake, fakemail.SeedMessage{
			From: "Ads <ads@shop.test>", To: []string{"alice@example.test"},
			Subject: "Big offer", Body: "Hidden secret-body-token inside.",
			Headers: map[string]string{"Message-ID": "<r-imap-trash@shop.test>"},
		}},
		{aliceFake, fakemail.SeedMessage{
			From: "Alice <alice@example.test>", To: []string{"alice@example.test"},
			Subject: "Self VIP echo", Body: "Sent by self.",
			Headers: map[string]string{"Message-ID": "<r-imap-self@example.test>"},
		}},
		{aliceFake, fakemail.SeedMessage{
			From: "Boss <boss@company.test>", To: []string{"alice@example.test"},
			Subject: "Already-read VIP note", Body: "Read on phone.",
			Flags:   []imap.Flag{imap.FlagSeen},
			Headers: map[string]string{"Message-ID": "<r-imap-seen-vip@company.test>"},
		}},
		{aliceFake, fakemail.SeedMessage{
			From: "Boss <boss@company.test>", To: []string{"alice@example.test"},
			Subject: "VIP Q4 roadmap", Body: "Important update.",
			Headers: map[string]string{"Message-ID": "<r-imap-vip@company.test>"},
		}},
		{aliceFake, fakemail.SeedMessage{
			From: "Coffee <shop@coffee.test>", To: []string{"alice@example.test"},
			Subject: "Receipt #88", Body: "Paid $5.",
			Headers: map[string]string{"Message-ID": "<r-imap-receipt@coffee.test>"},
		}},
		{aliceFake, fakemail.SeedMessage{
			From: "Friend <friend@example.test>", To: []string{"alice@example.test"},
			Subject: "Dinner tonight?", Body: "See you at 7.",
			Headers: map[string]string{"Message-ID": "<r-imap-plain@example.test>"},
		}},
		{exclFake, fakemail.SeedMessage{
			From: "Newsletter <news@vendor.test>", To: []string{"alice-work@example.test"},
			Subject: "Excluded work newsletter", Body: "Should auto-archive without push.",
			Headers: map[string]string{"Message-ID": "<r-imap-excl@vendor.test>"},
		}},
	} {
		if _, err := m.box.DeliverMessage("INBOX", m.msg); err != nil {
			t.Fatalf("deliver %s: %v", m.msg.Subject, err)
		}
	}

	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, exclAcct.ID, "succeeded")

	// Wait for durable IMAP move jobs (Archive on acct, Trash on acct, Receipts on acct, Archive on exclAcct)
	// and store_flags job (star on VIPs) in any completion order.
	waitMailJobsSucceeded(t, f, stream, map[string]int{
		mail.KindMoveMessages: 4,
		mail.KindStoreFlags:   1,
	})

	// Wait for the exact 3 expected Web Push deliveries (VIP Q4 roadmap, Receipt #88, Dinner tonight?).
	reqs := fakePush.waitForPath(t, "/fcm/send/alice-rules-imap", 3)
	if len(reqs) != 3 || fakePush.count() != 3 {
		t.Fatalf("expected 3 pushes, got path=%d total=%d", len(reqs), fakePush.count())
	}
	var pushJobCount int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM jobs WHERE kind = ?`, webpush.JobKindDeliverPush).Scan(&pushJobCount); err != nil {
		t.Fatalf("count webpush jobs: %v", err)
	}
	if pushJobCount != 3 {
		t.Fatalf("webpush.deliver jobs = %d, want 3", pushJobCount)
	}
	pushedSubjects := make([]string, 0, len(reqs))
	for _, req := range reqs {
		p := decodeMailPushPayload(t, alicePriv, aliceAuth, req, "Weekly vendor issue", "Big offer")
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+p.Reference+"?type=mail", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		detail := decodeIsolation[httpapi.PushNotificationDetail](t, raw)
		pushedSubjects = append(pushedSubjects, detail.Body)
	}
	slices.Sort(pushedSubjects)
	wantPushed := []string{"Dinner tonight?", "Receipt #88", "VIP Q4 roadmap"}
	if !slices.Equal(pushedSubjects, wantPushed) {
		t.Fatalf("pushed subjects = %v, want %v", pushedSubjects, wantPushed)
	}

	// Verify local & IMAP server mailbox state.
	if got := serverSubjects(t, aliceFake, "Archive"); !slices.Equal(got, []string{"Weekly vendor issue"}) {
		t.Fatalf("server Archive = %v, want [Weekly vendor issue]", got)
	}
	if got := serverSubjects(t, aliceFake, "Trash"); !slices.Equal(got, []string{"Big offer"}) {
		t.Fatalf("server Trash = %v, want [Big offer]", got)
	}
	if got := serverSubjects(t, aliceFake, "Receipts"); !slices.Equal(got, []string{"Receipt #88"}) {
		t.Fatalf("server Receipts = %v, want [Receipt #88]", got)
	}
	if got := serverSubjects(t, exclFake, "Archive"); !slices.Equal(got, []string{"Excluded work newsletter"}) {
		t.Fatalf("excluded account server Archive = %v, want [Excluded work newsletter]", got)
	}
	if _, ok := subjectsInFolder(t, f, f.aliceCookie, exclFolders["Archive"].ID)["Excluded work newsletter"]; !ok {
		t.Fatal("excluded account message not archived locally")
	}
	inboxMsgs := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)
	if !inboxMsgs["VIP Q4 roadmap"].IsFlagged || inboxMsgs["VIP Q4 roadmap"].PinnedAt == "" {
		t.Fatalf("VIP Q4 roadmap = %+v, want starred and pinned", inboxMsgs["VIP Q4 roadmap"])
	}
	if !inboxMsgs["Already-read VIP note"].IsFlagged || inboxMsgs["Already-read VIP note"].PinnedAt == "" {
		t.Fatalf("Already-read VIP note = %+v, want starred and pinned", inboxMsgs["Already-read VIP note"])
	}
	if inboxMsgs["Self VIP echo"].IsFlagged || inboxMsgs["Self VIP echo"].PinnedAt != "" {
		t.Fatalf("Self VIP echo should not be touched by rule: %+v", inboxMsgs["Self VIP echo"])
	}

	// Verify rule match counts.
	rulesByID := map[string]mail.MailRuleResource{}
	for _, r := range listMailRulesHTTP(t, f, f.aliceCookie) {
		rulesByID[r.ID] = r
	}
	if rulesByID[archiveRule.ID].MatchCount != 2 || rulesByID[archiveRule.ID].LastMatchedAt == nil {
		t.Fatalf("archiveRule stats = %+v, want match_count=2", rulesByID[archiveRule.ID])
	}
	if rulesByID[trashRule.ID].MatchCount != 1 {
		t.Fatalf("trashRule stats = %+v, want match_count=1", rulesByID[trashRule.ID])
	}
	if rulesByID[vipRule.ID].MatchCount != 2 {
		t.Fatalf("vipRule stats = %+v, want match_count=2", rulesByID[vipRule.ID])
	}
	if rulesByID[receiptsRule.ID].MatchCount != 1 {
		t.Fatalf("receiptsRule stats = %+v, want match_count=1", rulesByID[receiptsRule.ID])
	}
}

// TestMailRulesAutoExecAndPushSuppressionPOP3HTTP verifies automatic rule
// execution and Web Push suppression for incremental POP3 arrivals.
func TestMailRulesAutoExecAndPushSuppressionPOP3HTTP(t *testing.T) {
	t.Parallel()

	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"pop.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })

	box, err := fake.AddAccount("alice@example.test", "pop3-pw")
	if err != nil {
		t.Fatal(err)
	}
	box.DeliverPOP3Message(fakemail.SeedMessage{
		From:    "Newsletter <news@vendor.test>",
		To:      []string{"alice@example.test"},
		Subject: "POP3 initial newsletter",
		Body:    "Initial backfill.",
		Headers: map[string]string{"Message-ID": "<pop3-rules-init@vendor.test>"},
	})

	pushHosts := []string{"fcm.googleapis.com"}
	fakePush := newFakePushService(t, pushHosts, nil)
	mergedNet := fakePush.mergeNetwork(fake.ProviderNetwork(true, "pop.example.test"), pushHosts)

	f := newSingleUserFixture(t, testutil.WithProviderNetwork(mergedNet))
	setMailDesktopNotificationsHTTP(t, f.ti, f.aliceCookie, true)
	_, alicePriv, aliceAuth := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/alice-rules-pop3", "Alice POP3 Rules Chrome")
	stream := openMailSSE(t, f, f.aliceCookie)

	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Alice POP3",
		"email":         "alice@example.test",
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "pop3-pw",
	})

	// Create archive rule before initial POP3 sync: initial backfill must NOT trigger it.
	archiveRule := createMailRuleHTTP(t, f, f.aliceCookie, map[string]any{
		"name":       "POP3 archive news",
		"match_mode": "all",
		"conditions": []map[string]any{
			{"field": "from", "operator": "contains", "value": "news@vendor.test"},
		},
		"actions": []map[string]any{
			{"type": "archive"},
			{"type": "mark_read"},
		},
	}, http.StatusCreated, "")

	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	if _, ok := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)["POP3 initial newsletter"]; !ok {
		t.Fatal("initial POP3 message should remain in INBOX")
	}

	// Create a custom folder for move_to_folder rule.
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailFoldersPath, map[string]any{
		"account_id": acct.ID,
		"name":       "Receipts",
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	receiptsFolder := decodeIsolation[mail.MailFolderResource](t, raw)

	createMailRuleHTTP(t, f, f.aliceCookie, map[string]any{
		"name":       "POP3 trash promos",
		"match_mode": "all",
		"conditions": []map[string]any{
			{"field": "body", "operator": "contains", "value": "pop3-promo-secret"},
		},
		"actions": []map[string]any{
			{"type": "trash"},
		},
	}, http.StatusCreated, "")
	createMailRuleHTTP(t, f, f.aliceCookie, map[string]any{
		"name":            "POP3 file receipts",
		"mail_account_id": acct.ID,
		"match_mode":      "all",
		"conditions": []map[string]any{
			{"field": "subject", "operator": "contains", "value": "Receipt"},
		},
		"actions": []map[string]any{
			{"type": "move_to_folder", "folder_id": receiptsFolder.ID},
		},
	}, http.StatusCreated, "")
	createMailRuleHTTP(t, f, f.aliceCookie, map[string]any{
		"name":       "POP3 star VIP",
		"match_mode": "all",
		"conditions": []map[string]any{
			{"field": "subject", "operator": "contains", "value": "VIP"},
		},
		"actions": []map[string]any{
			{"type": "star"},
		},
	}, http.StatusCreated, "")

	// Deliver incremental POP3 arrivals.
	for _, spec := range []fakemail.SeedMessage{
		{
			From: "Newsletter <news@vendor.test>", To: []string{"alice@example.test"},
			Subject: "POP3 weekly digest", Body: "Auto-archived and read.",
			Headers: map[string]string{"Message-ID": "<pop3-r-news@vendor.test>"},
		},
		{
			From: "Ads <ads@shop.test>", To: []string{"alice@example.test"},
			Subject: "POP3 deal", Body: "Contains pop3-promo-secret.",
			Headers: map[string]string{"Message-ID": "<pop3-r-trash@shop.test>"},
		},
		{
			From: "Alice <alice@example.test>", To: []string{"alice@example.test"},
			Subject: "POP3 self VIP", Body: "Self echo.",
			Headers: map[string]string{"Message-ID": "<pop3-r-self@example.test>"},
		},
		{
			From: "Store <store@coffee.test>", To: []string{"alice@example.test"},
			Subject: "POP3 Receipt #9", Body: "Filed to Receipts and still pushes.",
			Headers: map[string]string{"Message-ID": "<pop3-r-receipt@coffee.test>"},
		},
		{
			From: "Boss <boss@company.test>", To: []string{"alice@example.test"},
			Subject: "POP3 VIP note", Body: "Starred and still pushes.",
			Headers: map[string]string{"Message-ID": "<pop3-r-vip@company.test>"},
		},
		{
			From: "Friend <friend@example.test>", To: []string{"alice@example.test"},
			Subject: "POP3 plain mail", Body: "Unmatched.",
			Headers: map[string]string{"Message-ID": "<pop3-r-plain@example.test>"},
		},
	} {
		box.DeliverPOP3Message(spec)
	}

	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")

	// Wait for exact 3 Web Push deliveries (Receipt, VIP, plain).
	reqs := fakePush.waitForPath(t, "/fcm/send/alice-rules-pop3", 3)
	if len(reqs) != 3 || fakePush.count() != 3 {
		t.Fatalf("expected 3 POP3 pushes, got path=%d total=%d", len(reqs), fakePush.count())
	}
	var pushJobCount int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM jobs WHERE kind = ?`, webpush.JobKindDeliverPush).Scan(&pushJobCount); err != nil {
		t.Fatalf("count POP3 webpush jobs: %v", err)
	}
	if pushJobCount != 3 {
		t.Fatalf("POP3 webpush.deliver jobs = %d, want 3", pushJobCount)
	}
	pushedSubjects := make([]string, 0, len(reqs))
	for _, req := range reqs {
		p := decodeMailPushPayload(t, alicePriv, aliceAuth, req, "POP3 weekly digest", "POP3 deal")
		resp, raw := doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+p.Reference+"?type=mail", nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		detail := decodeIsolation[httpapi.PushNotificationDetail](t, raw)
		pushedSubjects = append(pushedSubjects, detail.Body)
	}
	slices.Sort(pushedSubjects)
	wantPushed := []string{"POP3 Receipt #9", "POP3 VIP note", "POP3 plain mail"}
	if !slices.Equal(pushedSubjects, wantPushed) {
		t.Fatalf("POP3 pushed subjects = %v, want %v", pushedSubjects, wantPushed)
	}

	// Verify local folders & flags.
	archMsg := subjectsInFolder(t, f, f.aliceCookie, folders["Archive"].ID)["POP3 weekly digest"]
	if archMsg.ID == "" || !archMsg.IsRead {
		t.Fatalf("POP3 archived msg = %+v, want present and read", archMsg)
	}
	if _, ok := subjectsInFolder(t, f, f.aliceCookie, folders["Trash"].ID)["POP3 deal"]; !ok {
		t.Fatal("POP3 deal missing from Trash")
	}
	receiptMsg := subjectsInFolder(t, f, f.aliceCookie, receiptsFolder.ID)["POP3 Receipt #9"]
	if receiptMsg.ID == "" || receiptMsg.IsRead {
		t.Fatalf("POP3 Receipt #9 = %+v, want in Receipts and unread", receiptMsg)
	}
	inboxMsgs := subjectsInFolder(t, f, f.aliceCookie, folders["INBOX"].ID)
	if !inboxMsgs["POP3 VIP note"].IsFlagged || inboxMsgs["POP3 self VIP"].IsFlagged {
		t.Fatalf("POP3 VIP flags: vip=%+v self=%+v", inboxMsgs["POP3 VIP note"], inboxMsgs["POP3 self VIP"])
	}

	rules := listMailRulesHTTP(t, f, f.aliceCookie)
	for _, r := range rules {
		if r.ID == archiveRule.ID && r.MatchCount != 1 {
			t.Fatalf("POP3 archiveRule match_count = %d, want 1", r.MatchCount)
		}
	}
}

// TestMailRuleRunBackgroundHTTPAndAdminRetryBlocked verifies the full HTTP/SSE
// lifecycle for >2,000 Inbox background execution:
//   - dry_run: true returns truncated=true, background=false, matched_count=2000
//   - dry_run: false returns background=true, run_id (mrr_...), enqueues mail.run_rule
//   - SSE emits item.changed (pillar: "mail", resource_type: "mail_rule_run") with zero Workspace content
//   - GET /api/v1/mail/rules/runs returns the completed run with dest_folder_id/name
//   - mail_accounts.version is never bumped
//   - raw Admin job retry (POST /api/v1/admin/jobs/{id}/retry) is blocked with 409
func TestMailRuleRunBackgroundHTTPAndAdminRetryBlocked(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	// POP3 account avoids dialing an external IMAP server during local move write-back.
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider":      "pop3",
		"name":          "Alice Bulk POP3",
		"email":         "alice-bulk@example.test",
		"imap_host":     "pop.example.test",
		"imap_port":     995,
		"imap_security": "tls",
		"imap_username": "alice-bulk@example.test",
		"imap_password": "secret",
	})
	folders := listMailFoldersHTTP(t, f, f.aliceCookie, acct.ID)
	inboxID := folders["INBOX"].ID
	if inboxID == "" {
		t.Fatalf("missing auto-created POP3 INBOX folder: %+v", folders)
	}
	receiptsID := seedMailFolderForIsolation(t, f, f.alice.WorkspaceID, acct.ID, "Receipts", "")

	const totalMessages = mail.MaxRuleRunScanLimit + 5
	base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	tx, err := f.ti.DB.Writer().BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	stmt, err := tx.PrepareContext(t.Context(),
		`INSERT INTO mail_messages (
			id, workspace_id, mail_account_id, folder_id, uidvalidity, uid, thread_id,
			subject, from_name, from_address, from_json, received_at, sort_at,
			is_read, is_flagged, body_fetched, created_at, updated_at
		) VALUES (?, ?, ?, ?, 1, ?, ?, ?, 'Billing', 'billing@vendor.test', '[{"name":"Billing","address":"billing@vendor.test"}]', ?, ?, 0, 0, 1, ?, ?)`)
	if err != nil {
		_ = tx.Rollback()
		t.Fatal(err)
	}
	for i := 1; i <= totalMessages; i++ {
		msgID := id.MustNew(id.PrefixMessage)
		thrID := id.MustNew(id.PrefixThread)
		ts := db.FormatTime(base.Add(time.Duration(i) * time.Second))
		if _, err := stmt.ExecContext(t.Context(),
			msgID, f.alice.WorkspaceID, acct.ID, inboxID, int64(i), thrID,
			fmt.Sprintf("SECRET_MARKER_RECEIPT_%04d", i), ts, ts, ts, ts,
		); err != nil {
			_ = stmt.Close()
			_ = tx.Rollback()
			t.Fatal(err)
		}
	}
	_ = stmt.Close()
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}

	rule := createMailRuleHTTP(t, f, f.aliceCookie, map[string]any{
		"name":            "SECRET_RULE_NAME_RECEIPTS",
		"mail_account_id": acct.ID,
		"match_mode":      "all",
		"conditions":      []map[string]any{{"field": "from", "operator": "contains", "value": "billing@vendor.test"}},
		"actions":         []map[string]any{{"type": "move_to_folder", "folder_id": receiptsID}},
	}, http.StatusCreated, "")

	var acctVersionBefore int64
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT version FROM mail_accounts WHERE id = ?`, acct.ID).Scan(&acctVersionBefore); err != nil {
		t.Fatal(err)
	}

	// 1. dry_run: true returns truncated=true, background=false, matched_count=2000.
	dry := runMailRuleHTTP(t, f, f.aliceCookie, rule.ID, true)
	if !dry.Truncated || dry.Background || dry.RunID != "" || dry.MatchedCount != mail.MaxRuleRunScanLimit {
		t.Fatalf("dry run >2000 = %+v", dry)
	}

	// 2. Open Alice's SSE stream and trigger dry_run: false -> background execution.
	stream := openMailSSE(t, f, f.aliceCookie)
	bg := runMailRuleHTTP(t, f, f.aliceCookie, rule.ID, false)
	if !bg.Truncated || !bg.Background || !id.IsValid(id.PrefixMailRuleRun, bg.RunID) {
		t.Fatalf("background run response = %+v", bg)
	}

	// 3. Wait for SSE item.changed (pillar: "mail", resource_type: "mail_rule_run", resource_id: bg.RunID).
	for {
		select {
		case <-t.Context().Done():
			t.Fatalf("timed out waiting for mail_rule_run SSE event: %v", t.Context().Err())
		case err := <-stream.errCh:
			t.Fatalf("SSE error: %v", err)
		case frame, ok := <-stream.events:
			if !ok {
				t.Fatal("SSE stream closed before mail_rule_run event")
			}
			if frame.Event != sse.EventItemChanged {
				continue
			}
			var ev sse.ItemChangedEvent
			if err := json.Unmarshal([]byte(frame.Data), &ev); err != nil {
				continue
			}
			if ev.Pillar == "mail" && ev.ResourceType == "mail_rule_run" && ev.ResourceID == bg.RunID {
				if strings.Contains(frame.Data, "SECRET_RULE_NAME_RECEIPTS") || strings.Contains(frame.Data, "SECRET_MARKER_RECEIPT") {
					t.Fatalf("SSE mail_rule_run frame leaked Workspace content: %s", frame.Data)
				}
				goto gotSSE
			}
		}
	}
gotSSE:

	// 4. GET /api/v1/mail/rules/runs returns the completed run with full count & destination folder.
	runs := listMailRuleRunsHTTP(t, f, f.aliceCookie)
	if len(runs) != 1 || runs[0].ID != bg.RunID || runs[0].Status != "completed" ||
		runs[0].AppliedCount != totalMessages || runs[0].SkippedCount != 0 ||
		runs[0].DestFolderID != receiptsID || runs[0].DestFolderName != "Receipts" {
		t.Fatalf("GET /api/v1/mail/rules/runs = %+v", runs)
	}

	// 5. mail_accounts.version was never bumped.
	var acctVersionAfter int64
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT version FROM mail_accounts WHERE id = ?`, acct.ID).Scan(&acctVersionAfter); err != nil {
		t.Fatal(err)
	}
	if acctVersionAfter != acctVersionBefore {
		t.Fatalf("mail_accounts.version changed from %d to %d", acctVersionBefore, acctVersionAfter)
	}

	// 6. Seed a failed mail.run_rule job (with a non-existent run_id) and confirm
	//    POST /api/v1/admin/jobs/{id}/retry refuses raw Admin retry with 409,
	//    and GET /api/v1/admin/jobs leaks zero Workspace marker strings.
	failedJobID := id.MustNew(id.PrefixJob)
	nowStr := db.FormatTime(f.ti.Clock.Now().UTC())
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(),
		`INSERT INTO jobs (id, workspace_id, pool, kind, dedupe_key, payload_json, status, attempts, max_attempts, run_at, last_error, created_at, updated_at)
		 VALUES (?, ?, 'io', ?, ?, '{"run_id":"mrr_00000000-0000-7000-8000-000000000001"}', 'failed', 5, 5, ?, 'simulated failure', ?, ?)`,
		failedJobID, f.alice.WorkspaceID, mail.KindRunRule, mail.KindRunRule+":failed-test", nowStr, nowStr, nowStr); err != nil {
		t.Fatalf("insert failed mail.run_rule job: %v", err)
	}

	retryResp, retryRaw := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/admin/jobs/"+failedJobID+"/retry", nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, retryResp, retryRaw, http.StatusConflict, "job_not_retryable")

	// Confirm the job remained failed and Admin Jobs response leaks zero Workspace markers.
	var statusAfter string
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(),
		`SELECT status FROM jobs WHERE id = ?`, failedJobID).Scan(&statusAfter); err != nil {
		t.Fatal(err)
	}
	if statusAfter != string(jobs.StatusFailed) {
		t.Fatalf("failed job status after blocked retry = %q, want failed", statusAfter)
	}
	jobsResp, jobsRaw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/admin/jobs", nil, f.adminCookie, nil)
	assertAccountStatus(t, jobsResp, jobsRaw, http.StatusOK, "")
	if strings.Contains(string(jobsRaw), "SECRET_RULE_NAME_RECEIPTS") || strings.Contains(string(jobsRaw), "SECRET_MARKER_RECEIPT") {
		t.Fatalf("Admin Jobs API leaked Workspace content: %s", string(jobsRaw))
	}
}
