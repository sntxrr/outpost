package app_test

import (
	"context"
	"net/http"
	"slices"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/settings"
)

const notificationDismissalsPath = "/api/v1/me/notifications/dismissals"

func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodDelete, notificationDismissalsPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				itemID := "storage:workspace"
				upsertNotificationDismissalsHTTP(t, f.ti, f.aliceCookie, []settings.NotificationDismissalInput{
					{ItemID: itemID, Revision: "warning"},
				})
				return isolationTarget{
					id: itemID,
					payload: map[string]any{
						"item_ids": []string{itemID},
					},
					assertUnchanged: func(t *testing.T) {
						items := listNotificationDismissalsHTTP(t, f.ti, f.aliceCookie)
						found := false
						for _, item := range items {
							if item.ItemID == itemID && item.Revision == "warning" {
								found = true
								break
							}
						}
						if !found {
							t.Fatalf("cross-Workspace DELETE removed Alice's dismissal %q; remaining=%+v", itemID, items)
						}
					},
				}
			},
			allowed: http.StatusNoContent,
			assertDenied: func(t *testing.T, resp *http.Response, body []byte) {
				t.Helper()
				assertAccountStatus(t, resp, body, http.StatusNoContent, "")
				if len(body) != 0 {
					t.Fatalf("cross-Workspace DELETE returned unexpected body: %q", body)
				}
			},
		},
	})
}

func listNotificationDismissalsHTTP(t *testing.T, ti *testutilInstance, cookie *http.Cookie) []settings.NotificationDismissal {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodGet, notificationDismissalsPath, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	payload := decodeIsolation[struct {
		Items []settings.NotificationDismissal `json:"items"`
	}](t, body)
	return payload.Items
}

func upsertNotificationDismissalsHTTP(
	t *testing.T,
	ti *testutilInstance,
	cookie *http.Cookie,
	inputs []settings.NotificationDismissalInput,
) []settings.NotificationDismissal {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodPut, notificationDismissalsPath, map[string]any{
		"items": inputs,
	}, cookie, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	payload := decodeIsolation[struct {
		Items []settings.NotificationDismissal `json:"items"`
	}](t, body)
	return payload.Items
}

func deleteNotificationDismissalsHTTP(t *testing.T, ti *testutilInstance, cookie *http.Cookie, itemIDs []string) {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodDelete, notificationDismissalsPath, map[string]any{
		"item_ids": itemIDs,
	}, cookie, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
}

func TestNotificationDismissalsWorkspaceIsolationAndLifecycle(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)

	// Unauthenticated access is rejected on all three methods.
	for _, method := range []string{http.MethodGet, http.MethodPut, http.MethodDelete} {
		resp, body := doJSONReq(t, f.ti, method, notificationDismissalsPath, nil, nil, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusUnauthorized, "unauthenticated")
	}

	// Open live SSE streams for Alice and Bob from their current latest_seq so
	// setup-time workspace_changes do not precede our notification events.
	latestSeq := func(cookie *http.Cookie) int64 {
		resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/sync/changes?since=0&limit=1", nil, cookie, nil)
		assertAccountStatus(t, resp, body, http.StatusOK, "")
		return decodeIsolation[httpapi.SyncChangesResponseBody](t, body).LatestSeq
	}
	streamCtx, cancelStreams := context.WithCancel(t.Context())
	defer cancelStreams()
	aliceStream := openWorkspaceStream(t, streamCtx, f.ti, f.aliceCookie, nil, latestSeq(f.aliceCookie))
	bobStream := openWorkspaceStream(t, streamCtx, f.ti, f.bobCookie, nil, latestSeq(f.bobCookie))

	// PUT rejects non-dismissible admin:insecure-http (both solo and inside a mixed batch) atomically.
	for _, payload := range []any{
		map[string]any{"items": []map[string]any{
			{"item_id": "admin:insecure-http", "revision": "insecure-http"},
		}},
		map[string]any{"items": []map[string]any{
			{"item_id": "storage:workspace", "revision": "warning"},
			{"item_id": "admin:insecure-http", "revision": "insecure-http"},
		}},
	} {
		resp, body := doJSONReq(t, f.ti, http.MethodPut, notificationDismissalsPath, payload, f.adminCookie, sameOriginHeaders(f.ti))
		assertAccountStatus(t, resp, body, http.StatusUnprocessableEntity, "validation_failed")
	}
	if got := listNotificationDismissalsHTTP(t, f.ti, f.adminCookie); len(got) != 0 {
		t.Fatalf("rejected batch leaked rows into admin dismissals: %+v", got)
	}

	// Alice dismisses a Bell notice and a Task reminder (with OS notification tag).
	calTag := "outpost-calendar-evt_0195a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b-2027-03-10T10:00:00Z"
	taskTag := "outpost-task-tsk_0195a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c"
	upserted := upsertNotificationDismissalsHTTP(t, f.ti, f.aliceCookie, []settings.NotificationDismissalInput{
		{ItemID: "storage:workspace", Revision: "warning"},
		{ItemID: `calendar:["evt_1","2027-03-10T10:00:00Z","2027-03-10T09:45:00Z"]`, Revision: "1804671900000", NotificationTag: calTag},
		{ItemID: `task-reminder:["tsk_1","2027-03-10T10:00:00Z"]`, Revision: "1804672800000", NotificationTag: taskTag},
	})
	if len(upserted) != 3 {
		t.Fatalf("expected 3 upserted dismissals, got %d: %+v", len(upserted), upserted)
	}

	// Alice receives 3 thin item.changed SSE frames for pillar="notifications".
	gotAliceIDs := make([]string, 0, 3)
	for range 3 {
		ev := readWorkspaceEvent(t, aliceStream)
		if ev.Pillar != "notifications" || ev.ResourceType != "notification_dismissal" || ev.Op != "upsert" {
			t.Fatalf("unexpected Alice SSE event: %+v", ev)
		}
		if ev.ETag != nil {
			t.Fatalf("expected thin notification dismissal SSE frame with no ETag/revision content, got %q", *ev.ETag)
		}
		gotAliceIDs = append(gotAliceIDs, ev.ResourceID)
	}
	wantAliceIDs := []string{
		"storage:workspace",
		`calendar:["evt_1","2027-03-10T10:00:00Z","2027-03-10T09:45:00Z"]`,
		`task-reminder:["tsk_1","2027-03-10T10:00:00Z"]`,
	}
	if !slices.Equal(gotAliceIDs, wantAliceIDs) {
		t.Fatalf("Alice SSE resource_ids = %v, want %v", gotAliceIDs, wantAliceIDs)
	}

	// Bob and Admin see zero of Alice's dismissals.
	if got := listNotificationDismissalsHTTP(t, f.ti, f.bobCookie); len(got) != 0 {
		t.Fatalf("Bob saw Alice's dismissals: %+v", got)
	}
	if got := listNotificationDismissalsHTTP(t, f.ti, f.adminCookie); len(got) != 0 {
		t.Fatalf("Admin saw Alice's dismissals: %+v", got)
	}

	// Bob dismissing and deleting the same item_id affects only Bob's Workspace, never Alice's.
	upsertNotificationDismissalsHTTP(t, f.ti, f.bobCookie, []settings.NotificationDismissalInput{
		{ItemID: "storage:workspace", Revision: "exceeded"},
	})
	bobEv := readWorkspaceEvent(t, bobStream)
	if bobEv.Pillar != "notifications" || bobEv.ResourceType != "notification_dismissal" || bobEv.ResourceID != "storage:workspace" || bobEv.Op != "upsert" {
		t.Fatalf("unexpected Bob SSE event: %+v", bobEv)
	}
	deleteNotificationDismissalsHTTP(t, f.ti, f.bobCookie, []string{"storage:workspace", `task-reminder:["tsk_1","2027-03-10T10:00:00Z"]`})
	bobDelEv := readWorkspaceEvent(t, bobStream)
	if bobDelEv.Pillar != "notifications" || bobDelEv.ResourceID != "storage:workspace" || bobDelEv.Op != "delete" {
		t.Fatalf("unexpected Bob delete SSE event: %+v", bobDelEv)
	}

	// Alice's rows are completely untouched: storage:workspace still has revision "warning" (so escalating to "exceeded" resurfaces it).
	aliceAfterBob := listNotificationDismissalsHTTP(t, f.ti, f.aliceCookie)
	if len(aliceAfterBob) != 3 {
		t.Fatalf("Bob's mutations changed Alice's dismissal count: %+v", aliceAfterBob)
	}
	byID := make(map[string]settings.NotificationDismissal, len(aliceAfterBob))
	for _, d := range aliceAfterBob {
		byID[d.ItemID] = d
	}
	if byID["storage:workspace"].Revision != "warning" {
		t.Fatalf("Alice storage:workspace revision = %q, want warning", byID["storage:workspace"].Revision)
	}
	if byID[`task-reminder:["tsk_1","2027-03-10T10:00:00Z"]`].NotificationTag != taskTag {
		t.Fatalf("Alice task reminder notification_tag = %q, want %q", byID[`task-reminder:["tsk_1","2027-03-10T10:00:00Z"]`].NotificationTag, taskTag)
	}

	// Revision update replaces the stored revision in place (still one row for storage:workspace)
	// and emits an upsert SSE signal.
	updated := upsertNotificationDismissalsHTTP(t, f.ti, f.aliceCookie, []settings.NotificationDismissalInput{
		{ItemID: "storage:workspace", Revision: "exceeded"},
	})
	if len(updated) != 1 || updated[0].Revision != "exceeded" {
		t.Fatalf("expected updated storage:workspace revision=exceeded, got %+v", updated)
	}
	revEv := readWorkspaceEvent(t, aliceStream)
	if revEv.Pillar != "notifications" || revEv.ResourceID != "storage:workspace" || revEv.Op != "upsert" {
		t.Fatalf("expected Alice upsert SSE event on revision update, got %+v", revEv)
	}

	// Re-upserting the exact same revision and tag is a true idempotent no-op:
	// dismissed_at is preserved and no redundant item.changed SSE event is emitted.
	reupserted := upsertNotificationDismissalsHTTP(t, f.ti, f.aliceCookie, []settings.NotificationDismissalInput{
		{ItemID: "storage:workspace", Revision: "exceeded"},
	})
	if len(reupserted) != 1 || !reupserted[0].DismissedAt.Equal(updated[0].DismissedAt) {
		t.Fatalf("expected idempotent re-PUT to preserve dismissed_at (%v), got %+v", updated[0].DismissedAt, reupserted)
	}
	if afterReupsert := listNotificationDismissalsHTTP(t, f.ti, f.aliceCookie); len(afterReupsert) != 3 {
		t.Fatalf("expected 3 total dismissal rows after idempotent re-PUT, got %+v", afterReupsert)
	}

	// DELETE accepts item_ids[] so Restore dismissed restores Bell notices without touching reminders.
	// The next SSE event on Alice's stream must be this delete (proving the no-op re-PUT emitted nothing).
	deleteNotificationDismissalsHTTP(t, f.ti, f.aliceCookie, []string{"storage:workspace"})
	delEv := readWorkspaceEvent(t, aliceStream)
	if delEv.Pillar != "notifications" || delEv.ResourceType != "notification_dismissal" || delEv.ResourceID != "storage:workspace" || delEv.Op != "delete" {
		t.Fatalf("unexpected Alice delete SSE event: %+v", delEv)
	}
	remaining := listNotificationDismissalsHTTP(t, f.ti, f.aliceCookie)
	if len(remaining) != 2 {
		t.Fatalf("expected 2 reminder dismissals to remain after restoring storage:workspace, got %+v", remaining)
	}
	for _, item := range remaining {
		if item.ItemID == "storage:workspace" {
			t.Fatalf("storage:workspace was not deleted: %+v", remaining)
		}
	}

	// Deleting a User cascades their notification_dismissals rows cleanly.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	delUserResp, delUserBody := doJSONReq(t, f.ti, http.MethodDelete, adminUserPath+"/"+f.alice.ID, nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, delUserResp, delUserBody, http.StatusNoContent, "")
	var remainingAliceRows int
	if err := f.ti.DB.Reader().QueryRowContext(
		t.Context(),
		`SELECT COUNT(*) FROM notification_dismissals WHERE user_id = ?`,
		f.alice.ID,
	).Scan(&remainingAliceRows); err != nil {
		t.Fatalf("count remaining notification_dismissals after user delete: %v", err)
	}
	if remainingAliceRows != 0 {
		t.Fatalf("expected ON DELETE CASCADE to remove Alice's dismissals, got %d rows", remainingAliceRows)
	}

	// Deleting a Workspace directly also cascades its notification_dismissals rows.
	upsertNotificationDismissalsHTTP(t, f.ti, f.bobCookie, []settings.NotificationDismissalInput{
		{ItemID: "storage:workspace", Revision: "warning"},
	})
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `DELETE FROM workspaces WHERE id = ?`, f.bob.WorkspaceID); err != nil {
		t.Fatalf("delete bob workspace: %v", err)
	}
	var remainingBobRows int
	if err := f.ti.DB.Reader().QueryRowContext(
		t.Context(),
		`SELECT COUNT(*) FROM notification_dismissals WHERE workspace_id = ?`,
		f.bob.WorkspaceID,
	).Scan(&remainingBobRows); err != nil {
		t.Fatalf("count remaining notification_dismissals after workspace delete: %v", err)
	}
	if remainingBobRows != 0 {
		t.Fatalf("expected ON DELETE CASCADE on workspaces(id) to remove Bob's dismissals, got %d rows", remainingBobRows)
	}
}
