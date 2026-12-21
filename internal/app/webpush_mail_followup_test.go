package app_test

import (
	"crypto/ecdh"
	"encoding/json"
	"net/http"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

func setMailFollowUpDesktopNotificationsHTTP(t *testing.T, ti *testutil.TestInstance, cookie *http.Cookie, newMailEnabled, followUpEnabled bool) {
	t.Helper()
	resp, raw := doJSONReq(t, ti, http.MethodGet, "/api/v1/me/preferences", nil, cookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	prefs := decodeIsolation[struct {
		ETag string `json:"etag"`
	}](t, raw)
	h := sameOriginHeaders(ti)
	h["If-Match"] = prefs.ETag
	resp, raw = doJSONReq(t, ti, http.MethodPatch, "/api/v1/me/preferences", map[string]any{
		"mail_desktop_notifications":          newMailEnabled,
		"mail_followup_desktop_notifications": followUpEnabled,
	}, cookie, h)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
}

func decodeFollowUpPushPayload(t *testing.T, priv *ecdh.PrivateKey, auth []byte, req capturedPushRequest, forbiddenContent ...string) webpush.Payload {
	t.Helper()
	plain := decryptPushCiphertext(t, priv, auth, req.Body)
	for _, secret := range forbiddenContent {
		if secret == "" {
			continue
		}
		if strings.Contains(string(plain), secret) || strings.Contains(string(req.Body), secret) {
			t.Fatalf("push payload leaked follow-up content %q: plain=%q", secret, plain)
		}
	}
	var got webpush.Payload
	if err := json.Unmarshal(plain, &got); err != nil {
		t.Fatalf("decode decrypted push payload %q: %v", plain, err)
	}
	if got.Type != webpush.EventTypeMailFollowUp ||
		wire.ValidateReference(got.Reference) != nil ||
		wire.ValidateCollapseID(got.CollapseID) != nil {
		t.Fatalf("unexpected mail_followup push payload: %+v", got)
	}
	if strings.Contains(string(plain), "mfu_") {
		t.Fatalf("mail_followup push payload leaked legacy follow-up ID: %q", plain)
	}
	return got
}

func waitWakeFollowUpJobsSucceeded(t *testing.T, ti *testutil.TestInstance, wantFinished int) {
	t.Helper()
	for {
		var doneCount, pendingCount int
		if err := ti.DB.Reader().QueryRowContext(
			t.Context(),
			`SELECT
				COALESCE(SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END), 0),
				COALESCE(SUM(CASE WHEN status IN ('queued', 'running') THEN 1 ELSE 0 END), 0)
			FROM jobs
			WHERE kind = ?`,
			mail.KindWakeFollowUp,
		).Scan(&doneCount, &pendingCount); err != nil {
			t.Fatalf("query wake follow-up jobs: %v", err)
		}
		if doneCount >= wantFinished && pendingCount == 0 {
			return
		}
		if err := t.Context().Err(); err != nil {
			t.Fatalf("timed out waiting for %d wake jobs (done=%d pending=%d): %v", wantFinished, doneCount, pendingCount, err)
		}
		runtime.Gosched()
	}
}

func TestWebPushMailFollowUpHTTP(t *testing.T) {
	t.Parallel()

	pushHosts := []string{"fcm.googleapis.com"}
	fakePush := newFakePushService(t, pushHosts, nil)
	dataDir := t.TempDir()
	f := newIsolationFixture(t,
		testutil.WithDataDir(dataDir),
		testutil.WithProviderNetwork(fakePush.network(pushHosts)),
	)

	// Register push subscriptions for both Alice and Bob.
	_, alicePriv, aliceAuth := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/alice-fu", "Alice Chrome")
	_, _, _ = createTestPushSubscriptionHTTP(t, f.ti, f.bobCookie, "https://fcm.googleapis.com/fcm/send/bob-fu", "Bob Chrome")

	// Prove preference independence without mutating a single Workspace mid-callback:
	// - Bob has mail_desktop_notifications=true, mail_followup_desktop_notifications=false -> MUST NEVER push.
	// - Alice has mail_desktop_notifications=false, mail_followup_desktop_notifications=true -> MUST push.
	setMailFollowUpDesktopNotificationsHTTP(t, f.ti, f.bobCookie, true, false)
	setMailFollowUpDesktopNotificationsHTTP(t, f.ti, f.aliceCookie, false, true)

	_, bobMsgID := seedSentMessageForFollowUpIsolation(t, f, f.bob.WorkspaceID, f.bobCookie, "Bob FU Push", "bob-fu-push@example.test", "Off-by-default subject")
	_, aliceMsgID := seedSentMessageForFollowUpIsolation(t, f, f.alice.WorkspaceID, f.aliceCookie, "Alice FU Push", "alice-fu-push@example.test", "Secret Board Memo")

	// 1. Bob's follow-up wakes first while mail_followup_desktop_notifications=false -> 0 pushes.
	remindBob := f.ti.Clock.Now().UTC().Add(10 * time.Minute)
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, mailFollowUpsPath, map[string]any{
		"message_id": bobMsgID,
		"remind_at":  remindBob.Format(time.RFC3339),
	}, f.bobCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	bobFU := decodeIsolation[mail.MailFollowUpResource](t, raw)

	f.ti.Clock.Advance(11 * time.Minute)
	f.ti.Jobs.Wake()
	waitWakeFollowUpJobsSucceeded(t, f.ti, 1)

	resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailFollowUpsPath+"/"+bobFU.ID, nil, f.bobCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	bobFUAfter := decodeIsolation[mail.MailFollowUpResource](t, raw)
	if bobFUAfter.Status != mail.FollowUpStatusDue || bobFUAfter.NotifiedAt != "" {
		t.Fatalf("bobFU after wake = %+v, want due with empty notified_at", bobFUAfter)
	}

	// 2. Alice's follow-up wakes while mail_followup_desktop_notifications=true (and mail_desktop_notifications=false).
	remindAlice := f.ti.Clock.Now().UTC().Add(10 * time.Minute)
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailFollowUpsPath, map[string]any{
		"message_id": aliceMsgID,
		"remind_at":  remindAlice.Format(time.RFC3339),
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusCreated, "")
	aliceFU := decodeIsolation[mail.MailFollowUpResource](t, raw)

	f.ti.Clock.Advance(11 * time.Minute)
	f.ti.Jobs.Wake()
	waitWakeFollowUpJobsSucceeded(t, f.ti, 2)

	var req1 capturedPushRequest
	select {
	case req1 = <-fakePush.notify:
	case <-t.Context().Done():
		t.Fatalf("timed out waiting for mail_followup push: %v", t.Context().Err())
	}
	if !strings.HasSuffix(req1.Path, "/alice-fu") {
		t.Fatalf("push went to unexpected subscription %q", req1.Path)
	}
	payload := decodeFollowUpPushPayload(t, alicePriv, aliceAuth, req1, "Secret Board Memo", "recipient@external.test", "alice-fu-push@example.test", aliceFU.ID)

	// Verify notified_at was recorded on Alice's follow-up (and still empty on Bob's).
	for {
		resp, raw = doJSONReq(t, f.ti, http.MethodGet, mailFollowUpsPath+"/"+aliceFU.ID, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, raw, http.StatusOK, "")
		if decodeIsolation[mail.MailFollowUpResource](t, raw).NotifiedAt != "" {
			break
		}
		if err := t.Context().Err(); err != nil {
			t.Fatalf("timed out waiting for Alice notified_at: %v", err)
		}
		runtime.Gosched()
	}

	// Hydrate notification detail purely from SQLite using the random prf_... reference.
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+payload.Reference+"?type=mail_followup", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	detail := decodeIsolation[httpapi.PushNotificationDetail](t, raw)
	if detail.Type != webpush.EventTypeMail ||
		detail.EventType != webpush.EventTypeMailFollowUp ||
		detail.ID != aliceFU.ID ||
		detail.Reference != payload.Reference ||
		detail.CollapseID != payload.CollapseID ||
		detail.TargetKind != "mail_thread" ||
		detail.Title != "Follow up: Secret Board Memo" ||
		detail.URL != "/mail?view=follow_ups&message="+aliceFU.ThreadID ||
		detail.Tag != "outpost-mail-followup-"+aliceFU.ID ||
		detail.UserID != f.alice.ID ||
		detail.Resolved {
		t.Fatalf("hydrated follow-up push detail = %+v", detail)
	}

	// 3. Rescheduling Alice's due follow-up and waking at its new remind_at sends a fresh push.
	remindAlice2 := f.ti.Clock.Now().UTC().Add(20 * time.Minute)
	resp, raw = doJSONReq(t, f.ti, http.MethodPatch, mailFollowUpsPath+"/"+aliceFU.ID, map[string]any{
		"remind_at": remindAlice2.Format(time.RFC3339),
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	f.ti.Clock.Advance(21 * time.Minute)
	f.ti.Jobs.Wake()
	waitWakeFollowUpJobsSucceeded(t, f.ti, 3)

	var req2 capturedPushRequest
	select {
	case req2 = <-fakePush.notify:
	case <-t.Context().Done():
		t.Fatalf("timed out waiting for rescheduled mail_followup push: %v", t.Context().Err())
	}
	payload2 := decodeFollowUpPushPayload(t, alicePriv, aliceAuth, req2, "Secret Board Memo", aliceFU.ID)
	if payload2.Reference == payload.Reference {
		t.Fatalf("rescheduled push reused reference %q", payload2.Reference)
	}
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+payload2.Reference+"?type=mail_followup", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	if gotID := decodeIsolation[httpapi.PushNotificationDetail](t, raw).ID; gotID != aliceFU.ID {
		t.Fatalf("rescheduled push hydrated ID = %q, want %q", gotID, aliceFU.ID)
	}

	// Confirm Bob never received any push and exactly 2 push jobs total were enqueued (0 for Bob, 2 for Alice).
	var totalDeliverJobs int
	if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT COUNT(*) FROM jobs WHERE kind = ?`, webpush.JobKindDeliverPush).Scan(&totalDeliverJobs); err != nil {
		t.Fatalf("count total webpush.deliver jobs: %v", err)
	}
	if totalDeliverJobs != 2 {
		t.Fatalf("total webpush.deliver jobs = %d, want 2 (0 for Bob while pref off, 2 for Alice)", totalDeliverJobs)
	}
	fakePush.mu.Lock()
	allReqs := append([]capturedPushRequest(nil), fakePush.requests...)
	fakePush.mu.Unlock()
	if len(allReqs) != 2 {
		t.Fatalf("total push requests = %d, want 2", len(allReqs))
	}
	for i, req := range allReqs {
		if !strings.HasSuffix(req.Path, "/alice-fu") {
			t.Fatalf("push[%d] targeted %q, want only Alice's subscription (never Bob's)", i, req.Path)
		}
	}

	// 4. Marking done flips resolved=true on the detail endpoint for cross-device OS closing.
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailFollowUpsPath+"/"+aliceFU.ID+"/done", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	resp, raw = doJSONReq(t, f.ti, http.MethodGet, pushNotificationsPath+"/"+aliceFU.ID+"?type=mail_followup", nil, f.aliceCookie, nil)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")
	resolvedDetail := decodeIsolation[httpapi.PushNotificationDetail](t, raw)
	if !resolvedDetail.Resolved {
		t.Fatalf("completed follow-up detail resolved=false, want true: %+v", resolvedDetail)
	}
}
