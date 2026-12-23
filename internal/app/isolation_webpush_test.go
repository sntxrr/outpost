package app_test

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"io"
	"net/http"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

const (
	pushVAPIDKeyPath           = "/api/v1/push/vapid-key"
	pushSubscriptionsPath      = "/api/v1/push/subscriptions"
	pushNotificationsPath      = "/api/v1/push/notifications"
	pushNotificationStatusPath = "/api/v1/push/notifications/status"
)

// Cross-Workspace isolation cases for Web Push subscriptions and notification detail fetches.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodDelete, pushSubscriptionsPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				sub, _, _ := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/isolation-"+t.Name(), "Alice Chrome")
				return isolationTarget{
					id: sub.ID,
					assertUnchanged: func(t *testing.T) {
						items := listPushSubscriptionsHTTP(t, f.ti, f.aliceCookie)
						found := false
						for _, item := range items {
							if item.ID == sub.ID {
								found = true
								break
							}
						}
						if !found {
							t.Fatalf("cross-Workspace delete removed Alice's subscription %q", sub.ID)
						}
					},
				}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodGet, pushNotificationsPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				evTarget := calendarEventIsolationTarget(t, f)
				ref, err := f.ti.Instance.WebPush().AllocateNotificationRef(context.Background(), f.alice.WorkspaceID, webpush.NotificationTarget{
					EventType:  webpush.EventTypeCalendarReminder,
					ResourceID: evTarget.id,
				})
				if err != nil {
					t.Fatalf("AllocateNotificationRef: %v", err)
				}
				return isolationTarget{id: ref.Reference}
			},
			allowed: http.StatusOK,
		},
	})
}

func TestPushNotificationStatusIsolation(t *testing.T) {
	t.Parallel()

	// 2027-06-15T02:00:00Z -> 2027-06-15 in UTC, 2027-06-14 in America/Los_Angeles.
	startTime := time.Date(2027, 6, 15, 2, 0, 0, 0, time.UTC)
	f := newIsolationFixture(t, testutil.WithStartTime(startTime))

	// Seed Alice's unread Inbox email, Calendar event with alarm, and open Tasks.
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name": "Work", "email": "alice@example.test", "color": "#3b82f6",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "alice@example.test", "imap_password": "mail-pass",
	})
	excludedAcct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name": "Side", "email": "alice-side@example.test", "color": "#10b981",
		"imap_host": "imap.example.test", "imap_port": 993, "imap_security": "tls",
		"imap_username": "alice-side@example.test", "imap_password": "mail-pass",
	})
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+excludedAcct.ID, map[string]any{
		"include_in_all_inboxes": false,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	inboxID := id.MustNew(id.PrefixMailFolder)
	msgID := id.MustNew(id.PrefixMessage)
	threadID := id.MustNew(id.PrefixThread)
	nowStr := f.ti.Clock.Now().UTC().Format("2006-01-02T15:04:05.000000Z")
	if err := f.ti.Instance.DB().WriteTx(context.Background(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID: inboxID, WorkspaceID: f.alice.WorkspaceID, MailAccountID: acct.ID,
			ImapName: "INBOX", DisplayName: "Inbox", Delimiter: "/", Role: "inbox",
			Uidvalidity: 1, LastSyncedUid: 1, UnreadCount: 2, TotalCount: 2,
			LastSyncedAt: nowStr, CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID: id.MustNew(id.PrefixMailFolder), WorkspaceID: f.alice.WorkspaceID, MailAccountID: excludedAcct.ID,
			ImapName: "INBOX", DisplayName: "Inbox", Delimiter: "/", Role: "inbox",
			Uidvalidity: 1, LastSyncedUid: 1, UnreadCount: 5, TotalCount: 5,
			LastSyncedAt: nowStr, CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		_, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
			ID: msgID, WorkspaceID: f.alice.WorkspaceID, MailAccountID: acct.ID, FolderID: inboxID,
			Uidvalidity: 1, Uid: 1, ThreadID: threadID, MessageIDHeader: "<iso-status-1@example.test>",
			Subject: "Unread inbox mail", FromName: "Ada", FromAddress: "ada@example.test",
			FromJson: `[{"name":"Ada","address":"ada@example.test"}]`,
			ToJson:   `[{"address":"alice@example.test"}]`,
			CcJson:   "[]", BccJson: "[]", ReplyToJson: "[]", ReferencesJson: "[]",
			FlagsJson: "[]", BodyStructureJson: "{}", AttachmentsJson: "[]",
			SentAt: nowStr, ReceivedAt: nowStr, CreatedAt: nowStr, UpdatedAt: nowStr,
		})
		return err
	}); err != nil {
		t.Fatalf("seed alice mail: %v", err)
	}

	cal := createCalendarHTTP(t, f)
	ev := createCalendarEventHTTP(t, f, map[string]any{
		"calendar_id":   cal.ID,
		"summary":       "Alice Alarmed Event",
		"start":         "2027-06-15T10:00:00",
		"timezone":      "UTC",
		"alarm_offsets": []map[string]int{{"minutes_before": 15}},
	}, "")

	overdueTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Alice Overdue Task",
		"due_date": "2027-06-13",
		"due_time": "09:00",
		"reminder": map[string]any{"kind": "at_time"},
	})
	utcTodayTask := createTaskHTTP(t, f, f.aliceCookie, map[string]any{
		"title":    "Alice June 15 Task",
		"due_date": "2027-06-15",
		"due_time": "09:00",
		"reminder": map[string]any{"kind": "at_time"},
	})

	mailRef, err := f.ti.Instance.WebPush().AllocateNotificationRef(t.Context(), f.alice.WorkspaceID, webpush.NotificationTarget{
		EventType:  webpush.EventTypeMail,
		ResourceID: msgID,
	})
	if err != nil {
		t.Fatalf("allocate mail ref: %v", err)
	}
	calRef, err := f.ti.Instance.WebPush().AllocateNotificationRef(t.Context(), f.alice.WorkspaceID, webpush.NotificationTarget{
		EventType:  webpush.EventTypeCalendarReminder,
		ResourceID: ev.ID,
	})
	if err != nil {
		t.Fatalf("allocate calendar ref: %v", err)
	}
	taskRef, err := f.ti.Instance.WebPush().AllocateNotificationRef(t.Context(), f.alice.WorkspaceID, webpush.NotificationTarget{
		EventType:  webpush.EventTypeTaskReminder,
		ResourceID: overdueTask.ID,
	})
	if err != nil {
		t.Fatalf("allocate task ref: %v", err)
	}
	unknownRef := wire.MustNewReference()

	// 1. Unauthenticated request is rejected with 401.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, pushNotificationStatusPath, map[string]any{
		"references": []string{mailRef.Reference},
	}, nil, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")

	// 2. Request bounds: 0 references and 201 references return 422.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, pushNotificationStatusPath, map[string]any{
		"references": []string{},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "")

	tooMany := make([]string, 201)
	for i := range tooMany {
		tooMany[i] = wire.MustNewReference()
	}
	resp, body = doJSONReq(t, f.ti, http.MethodPost, pushNotificationStatusPath, map[string]any{
		"references": tooMany,
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "")

	// 3. Cross-Workspace zero oracle: Bob and Admin querying Alice's active refs
	//    get resolved=true identically to unknown/pruned references.
	for name, cookie := range map[string]*http.Cookie{"bob": f.bobCookie, "admin": f.adminCookie} {
		resp, body = doJSONReq(t, f.ti, http.MethodPost, pushNotificationStatusPath, map[string]any{
			"references": []string{mailRef.Reference, calRef.Reference, taskRef.Reference, unknownRef},
		}, cookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		got := decodeIsolation[httpapi.PushNotificationStatusResponse](t, body)
		for _, r := range []string{mailRef.Reference, calRef.Reference, taskRef.Reference, unknownRef} {
			st, ok := got.Statuses[r]
			if !ok || !st.Resolved {
				t.Fatalf("%s cross-Workspace status for %q = (%+v, ok=%v), want resolved=true (zero oracle)", name, r, st, ok)
			}
		}
		if got.Badge == nil || *got.Badge != 0 {
			t.Fatalf("%s badge = %v, want 0", name, got.Badge)
		}
	}

	// 4. Alice sees her active refs unresolved, unknown ref resolved, and badge honoring badge_mode & timezone.
	patchAlicePrefs := func(patch map[string]any) {
		t.Helper()
		r, b := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/me/preferences", nil, f.aliceCookie, nil)
		assertAccountStatus(t, r, b, http.StatusOK, "")
		etag := decodeIsolation[struct {
			ETag string `json:"etag"`
		}](t, b).ETag
		h := sameOriginHeaders(f.ti)
		h["If-Match"] = etag
		r, b = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/me/preferences", patch, f.aliceCookie, h)
		assertAccountStatus(t, r, b, http.StatusOK, "")
	}

	// Default badge_mode="dot" -> badge=0.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, pushNotificationStatusPath, map[string]any{
		"references": []string{mailRef.Reference, calRef.Reference, taskRef.Reference, unknownRef},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceDot := decodeIsolation[httpapi.PushNotificationStatusResponse](t, body)
	if aliceDot.Statuses[mailRef.Reference].Resolved ||
		aliceDot.Statuses[calRef.Reference].Resolved ||
		aliceDot.Statuses[taskRef.Reference].Resolved ||
		!aliceDot.Statuses[unknownRef].Resolved {
		t.Fatalf("unexpected Alice initial statuses: %+v", aliceDot.Statuses)
	}
	if aliceDot.Badge == nil || *aliceDot.Badge != 0 {
		t.Fatalf("dot mode badge = %v, want 0", aliceDot.Badge)
	}

	// badge_mode="count" + UTC -> 2 unread Inbox mail + 2 open due/overdue tasks (overdueTask + utcTodayTask) = 4.
	patchAlicePrefs(map[string]any{"badge_mode": "count", "calendar_timezone": "UTC"})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, pushNotificationStatusPath, map[string]any{
		"references": []string{mailRef.Reference},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceUTC := decodeIsolation[httpapi.PushNotificationStatusResponse](t, body)
	if aliceUTC.Badge == nil || *aliceUTC.Badge != 4 {
		t.Fatalf("count/UTC badge = %v, want 4", aliceUTC.Badge)
	}

	// badge_mode="count" + America/Los_Angeles (2027-06-14 local) -> 2 unread mail + 1 overdue task = 3
	// (utcTodayTask due 2027-06-15 is still tomorrow in LA!).
	patchAlicePrefs(map[string]any{"badge_mode": "count", "calendar_timezone": "America/Los_Angeles"})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, pushNotificationStatusPath, map[string]any{
		"references": []string{mailRef.Reference},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceLA := decodeIsolation[httpapi.PushNotificationStatusResponse](t, body)
	if aliceLA.Badge == nil || *aliceLA.Badge != 3 {
		t.Fatalf("count/LA badge = %v, want 3 (2 mail + 1 overdue, excluding %s)", aliceLA.Badge, utcTodayTask.ID)
	}

	// badge_mode="off" -> badge=0.
	patchAlicePrefs(map[string]any{"badge_mode": "off"})
	resp, body = doJSONReq(t, f.ti, http.MethodPost, pushNotificationStatusPath, map[string]any{
		"references": []string{mailRef.Reference},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	aliceOff := decodeIsolation[httpapi.PushNotificationStatusResponse](t, body)
	if aliceOff.Badge == nil || *aliceOff.Badge != 0 {
		t.Fatalf("off mode badge = %v, want 0", aliceOff.Badge)
	}

	// 5. Completing task (live resolution) and stamping resolved_at on calRef (stored resolution)
	//    both flip statuses to resolved=true while unread mailRef stays resolved=false.
	resp, body = doJSONReq(t, f.ti, http.MethodPost, tasksAPIPath+"/"+overdueTask.ID+"/complete", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	if _, err := f.ti.Instance.WebPush().MarkNotificationRefResolved(t.Context(), f.alice.WorkspaceID, calRef.Reference); err != nil {
		t.Fatalf("MarkNotificationRefResolved: %v", err)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPost, pushNotificationStatusPath, map[string]any{
		"references": []string{mailRef.Reference, calRef.Reference, taskRef.Reference},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	afterResolve := decodeIsolation[httpapi.PushNotificationStatusResponse](t, body)
	if afterResolve.Statuses[mailRef.Reference].Resolved ||
		!afterResolve.Statuses[calRef.Reference].Resolved ||
		!afterResolve.Statuses[taskRef.Reference].Resolved {
		t.Fatalf("unexpected statuses after resolution: %+v", afterResolve.Statuses)
	}

	// 6. Legacy msg_ and evt_ detail sunset routes still enforce strict cross-Workspace 404
	//    for both Bob and Admin (complementing prf_ in TestOpenAPIWorkspaceIDIsolation).
	for _, legacyURL := range []string{
		pushNotificationsPath + "/" + msgID + "?type=mail",
		pushNotificationsPath + "/" + ev.ID + "?type=calendar_reminder",
	} {
		for _, foreign := range []*http.Cookie{f.bobCookie, f.adminCookie} {
			resp, body = doJSONReq(t, f.ti, http.MethodGet, legacyURL, nil, foreign, nil)
			assertAccountStatus(t, resp, body, http.StatusNotFound, "not_found")
		}
		resp, body = doJSONReq(t, f.ti, http.MethodGet, legacyURL, nil, f.aliceCookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
	}
}

func generateTestPushKeys(t *testing.T) (*ecdh.PrivateKey, []byte, string, string) {
	t.Helper()
	uaPriv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate P-256 subscriber key: %v", err)
	}
	authSecret := make([]byte, 16)
	if _, err := io.ReadFull(rand.Reader, authSecret); err != nil {
		t.Fatalf("generate auth secret: %v", err)
	}
	p256dh := base64.RawURLEncoding.EncodeToString(uaPriv.PublicKey().Bytes())
	auth := base64.RawURLEncoding.EncodeToString(authSecret)
	return uaPriv, authSecret, p256dh, auth
}

func createTestPushSubscriptionHTTP(t *testing.T, ti *testutilInstance, cookie *http.Cookie, endpoint, label string) (webpush.Subscription, *ecdh.PrivateKey, []byte) {
	t.Helper()
	uaPriv, authSecret, p256dh, auth := generateTestPushKeys(t)
	resp, body := doJSONReq(t, ti, http.MethodPost, pushSubscriptionsPath, map[string]any{
		"endpoint":     endpoint,
		"p256dh":       p256dh,
		"auth":         auth,
		"device_label": label,
	}, cookie, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	return decodeIsolation[webpush.Subscription](t, body), uaPriv, authSecret
}

func listPushSubscriptionsHTTP(t *testing.T, ti *testutilInstance, cookie *http.Cookie) []webpush.Subscription {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodGet, pushSubscriptionsPath, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var payload struct {
		Items []webpush.Subscription `json:"items"`
	}
	payload = decodeIsolation[struct {
		Items []webpush.Subscription `json:"items"`
	}](t, body)
	return payload.Items
}

func TestWebPushSubscriptionSSEWorkspaceIsolation(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	sseCtx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	aliceResp, aliceReader := openSSEWithCookie(t, f.ti, sseCtx, "/api/v1/events?pillars=settings", f.aliceCookie)
	defer aliceResp.Body.Close()
	bobResp, bobReader := openSSEWithCookie(t, f.ti, sseCtx, "/api/v1/events?pillars=settings", f.bobCookie)
	defer bobResp.Body.Close()

	// 1. Alice subscribes -> Alice receives push_device upsert.
	aliceSub, _, _ := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/sse-iso-alice-1", "Alice Chrome")
	evA := readNextPushDeviceSSEEvent(t, aliceReader)
	if evA.ResourceID != aliceSub.ID || evA.Op != "upsert" {
		t.Fatalf("alice subscribe SSE = %+v, want id=%s op=upsert", evA, aliceSub.ID)
	}

	// 2. Alice unsubscribes -> Alice receives push_device delete.
	resp, body := doJSONReq(t, f.ti, http.MethodDelete, pushSubscriptionsPath+"/"+aliceSub.ID, nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	evA = readNextPushDeviceSSEEvent(t, aliceReader)
	if evA.ResourceID != aliceSub.ID || evA.Op != "delete" {
		t.Fatalf("alice delete sub SSE = %+v, want id=%s op=delete", evA, aliceSub.ID)
	}

	// 3. Bob subscribes -> FIRST event on Bob's stream must be Bob's own subscription (proving zero Alice leakage).
	bobSub, _, _ := createTestPushSubscriptionHTTP(t, f.ti, f.bobCookie, "https://fcm.googleapis.com/fcm/send/sse-iso-bob-1", "Bob Firefox")
	evB := readNextPushDeviceSSEEvent(t, bobReader)
	if evB.ResourceID != bobSub.ID || evB.Op != "upsert" {
		t.Fatalf("bob first SSE = %+v, want strictly bob's id=%s op=upsert", evB, bobSub.ID)
	}

	// 4. Bob signs out from a second browser session -> Bob's first open browser SSE receives delete for that session's subscription.
	bobSess2Cookie := loginAccount(t, f.ti, "bob@example.test", isolationPassword)
	bobSub2, _, _ := createTestPushSubscriptionHTTP(t, f.ti, bobSess2Cookie, "https://fcm.googleapis.com/fcm/send/sse-iso-bob-2", "Bob Safari")
	evB = readNextPushDeviceSSEEvent(t, bobReader)
	if evB.ResourceID != bobSub2.ID || evB.Op != "upsert" {
		t.Fatalf("bob second subscribe SSE = %+v, want id=%s op=upsert", evB, bobSub2.ID)
	}

	resp, body = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/auth/logout", nil, bobSess2Cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	evB = readNextPushDeviceSSEEvent(t, bobReader)
	if evB.ResourceID != bobSub2.ID || evB.Op != "delete" {
		t.Fatalf("bob session logout cleanup SSE = %+v, want id=%s op=delete", evB, bobSub2.ID)
	}
}
