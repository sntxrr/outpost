package sync_test

import (
	"context"
	"errors"
	"slices"
	stdsync "sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/dbtest"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func newTestSyncService(t *testing.T) (*wsync.Service, *db.Store, *clock.FakeClock) {
	t.Helper()
	fc := clock.NewFake(time.Date(2026, 11, 26, 12, 0, 0, 0, time.UTC))
	store := dbtest.Open(t, db.OpenOptions{
		DataDir: t.TempDir(),
		Clock:   fc,
	})
	return wsync.NewService(store, fc), store, fc
}

func TestDeltaSyncOrderingFilteringPaginationAndIsolation(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	svc, store, fc := newTestSyncService(t)

	// Append inside a caller-managed WriteTx via AppendChangeTx.
	var c1 wsync.Change
	err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		c1, err = wsync.AppendChangeTx(ctx, q, fc, wsync.AppendInput{
			WorkspaceID:  "ws_a",
			Pillar:       "notes",
			ResourceType: "note",
			ResourceID:   "itm_1",
			ParentID:     "itm_folder",
			Op:           wsync.OpUpsert,
			ETag:         "etag-1",
		})
		return err
	})
	if err != nil {
		t.Fatalf("AppendChangeTx: %v", err)
	}

	// Interleave a second workspace change to verify strict workspace isolation.
	if _, err := svc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID:  "ws_b",
		Pillar:       "notes",
		ResourceType: "note",
		ResourceID:   "itm_other",
		Op:           wsync.OpUpsert,
	}); err != nil {
		t.Fatalf("AppendChange(ws_b): %v", err)
	}

	c2, err := svc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID:  "ws_a",
		Pillar:       "mail",
		ResourceType: "message",
		ResourceID:   "msg_1",
		Op:           wsync.OpUpsert,
		ETag:         "etag-2",
	})
	if err != nil {
		t.Fatalf("AppendChange(c2): %v", err)
	}

	c3, err := svc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID:  "ws_a",
		Pillar:       "notes",
		ResourceType: "note",
		ResourceID:   "itm_1",
		Op:           wsync.OpDelete,
	})
	if err != nil {
		t.Fatalf("AppendChange(c3): %v", err)
	}

	// Paginate ws_a with limit=2.
	page1, err := svc.ListChanges(ctx, wsync.ListParams{
		WorkspaceID: "ws_a",
		Since:       0,
		Limit:       2,
	})
	if err != nil {
		t.Fatalf("ListChanges(page1): %v", err)
	}
	if len(page1.Items) != 2 || !page1.HasMore || page1.LatestSeq != c3.Seq {
		t.Fatalf("unexpected page1: %+v", page1)
	}
	if page1.Items[0].Seq != c1.Seq || page1.Items[1].Seq != c2.Seq {
		t.Fatalf("unexpected ordering on page1: %+v", page1.Items)
	}

	page2, err := svc.ListChanges(ctx, wsync.ListParams{
		WorkspaceID: "ws_a",
		Since:       page1.Items[1].Seq,
		Limit:       2,
	})
	if err != nil {
		t.Fatalf("ListChanges(page2): %v", err)
	}
	if len(page2.Items) != 1 || page2.HasMore || page2.Items[0].Seq != c3.Seq || page2.Items[0].Op != wsync.OpDelete {
		t.Fatalf("unexpected page2: %+v", page2)
	}

	// Filter by pillar=notes.
	notesOnly, err := svc.ListChanges(ctx, wsync.ListParams{
		WorkspaceID: "ws_a",
		Since:       0,
		Pillars:     []string{"notes"},
	})
	if err != nil {
		t.Fatalf("ListChanges(notes): %v", err)
	}
	if len(notesOnly.Items) != 2 || notesOnly.Items[0].Seq != c1.Seq || notesOnly.Items[1].Seq != c3.Seq {
		t.Fatalf("unexpected pillar-filtered result: %+v", notesOnly.Items)
	}
}

func TestPruneAdvancesHorizonAtomicallyAndTriggersCursorExpired(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	svc, _, fc := newTestSyncService(t)

	// Day 0: two changes for ws_a.
	c1, err := svc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID:  "ws_a",
		Pillar:       "drive",
		ResourceType: "item",
		ResourceID:   "itm_1",
		Op:           wsync.OpUpsert,
	})
	if err != nil {
		t.Fatalf("AppendChange(1): %v", err)
	}
	c2, err := svc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID:  "ws_a",
		Pillar:       "drive",
		ResourceType: "item",
		ResourceID:   "itm_2",
		Op:           wsync.OpUpsert,
	})
	if err != nil {
		t.Fatalf("AppendChange(2): %v", err)
	}

	// Advance 31 days and append a fresh change c3.
	fc.Advance(31 * 24 * time.Hour)
	c3, err := svc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID:  "ws_a",
		Pillar:       "drive",
		ResourceType: "item",
		ResourceID:   "itm_3",
		Op:           wsync.OpUpsert,
	})
	if err != nil {
		t.Fatalf("AppendChange(3): %v", err)
	}

	// Prune changes older than 30 days.
	deleted, err := svc.PruneBefore(ctx, fc.Now().Add(-30*24*time.Hour))
	if err != nil {
		t.Fatalf("PruneBefore: %v", err)
	}
	if deleted != 2 {
		t.Fatalf("deleted = %d, want 2", deleted)
	}

	// Cursors before c2.Seq (0 and c1.Seq) must fail with ErrCursorExpired.
	for _, stale := range []int64{0, c1.Seq} {
		_, err := svc.ListChanges(ctx, wsync.ListParams{
			WorkspaceID: "ws_a",
			Since:       stale,
		})
		var expErr *wsync.CursorExpiredError
		if !errors.As(err, &expErr) || !errors.Is(err, wsync.ErrCursorExpired) {
			t.Fatalf("ListChanges(since=%d) err = %v, want ErrCursorExpired", stale, err)
		}
		if expErr.PrunedBeforeSeq != c2.Seq {
			t.Fatalf("PrunedBeforeSeq = %d, want %d", expErr.PrunedBeforeSeq, c2.Seq)
		}
	}

	// Cursor at exact pruned boundary c2.Seq did NOT miss any pruned rows and receives c3.
	res, err := svc.ListChanges(ctx, wsync.ListParams{
		WorkspaceID: "ws_a",
		Since:       c2.Seq,
	})
	if err != nil {
		t.Fatalf("ListChanges(since=c2.Seq) error = %v", err)
	}
	if len(res.Items) != 1 || res.Items[0].Seq != c3.Seq {
		t.Fatalf("expected only c3 after c2.Seq, got %+v", res.Items)
	}

	// ReplayChanges reports ResyncRequired for expired cursor and for gaps > maxReplay.
	repExpired, err := svc.ReplayChanges(ctx, "ws_a", c1.Seq, nil, 200)
	if err != nil {
		t.Fatalf("ReplayChanges(expired): %v", err)
	}
	if !repExpired.ResyncRequired || repExpired.ResyncReason != "cursor_expired" {
		t.Fatalf("expected cursor_expired resync, got %+v", repExpired)
	}

	if _, err := svc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID:  "ws_a",
		Pillar:       "drive",
		ResourceType: "item",
		ResourceID:   "itm_4",
		Op:           wsync.OpUpsert,
	}); err != nil {
		t.Fatalf("AppendChange(4): %v", err)
	}
	repTooLarge, err := svc.ReplayChanges(ctx, "ws_a", c2.Seq, nil, 1)
	if err != nil {
		t.Fatalf("ReplayChanges(too large): %v", err)
	}
	if !repTooLarge.ResyncRequired || repTooLarge.ResyncReason != "gap_too_large" {
		t.Fatalf("expected gap_too_large resync, got %+v", repTooLarge)
	}
}

func TestSubscribeOrderedDeliveryUnsubscribeAndConcurrency(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	svc, _, _ := newTestSyncService(t)

	// Nil subscriber is safely ignored.
	unsubNil := svc.Subscribe(nil)
	unsubNil()

	var order []string
	unsubFirst := svc.Subscribe(func(ch wsync.Change) {
		order = append(order, "sse:"+ch.ResourceID)
	})
	unsubSecond := svc.Subscribe(func(ch wsync.Change) {
		order = append(order, "warnings:"+ch.ResourceID)
	})
	unsubThird := svc.Subscribe(func(ch wsync.Change) {
		order = append(order, "third:"+ch.ResourceID)
	})

	ch1, err := svc.AppendChange(ctx, wsync.AppendInput{
		WorkspaceID:  "ws_a",
		Pillar:       "drive",
		ResourceType: "item",
		ResourceID:   "itm_1",
		Op:           wsync.OpUpsert,
	})
	if err != nil {
		t.Fatalf("AppendChange: %v", err)
	}
	want := []string{"sse:itm_1", "warnings:itm_1", "third:itm_1"}
	if !slices.Equal(order, want) {
		t.Fatalf("order after AppendChange = %v, want %v", order, want)
	}

	// Unsubscribing middle listener preserves remaining order and is idempotent.
	unsubSecond()
	unsubSecond()
	order = nil
	svc.NotifyChange(ch1)
	want = []string{"sse:itm_1", "third:itm_1"}
	if !slices.Equal(order, want) {
		t.Fatalf("order after unsubscribing middle = %v, want %v", order, want)
	}

	// Re-entrant unsubscribe inside a callback must not deadlock or disturb active dispatch.
	var unsubSelf func()
	unsubSelf = svc.Subscribe(func(ch wsync.Change) {
		order = append(order, "self:"+ch.ResourceID)
		unsubSelf()
	})
	order = nil
	svc.NotifyChange(ch1)
	want = []string{"sse:itm_1", "third:itm_1", "self:itm_1"}
	if !slices.Equal(order, want) {
		t.Fatalf("order with re-entrant unsubscribe = %v, want %v", order, want)
	}
	order = nil
	svc.NotifyChange(ch1)
	want = []string{"sse:itm_1", "third:itm_1"}
	if !slices.Equal(order, want) {
		t.Fatalf("order after re-entrant unsubscribe = %v, want %v", order, want)
	}

	unsubFirst()
	unsubThird()

	// Concurrent Subscribe, NotifyChange, and unsubscribe must be race-free.
	var seen atomic.Int64
	unsubPersistent := svc.Subscribe(func(wsync.Change) {
		seen.Add(1)
	})
	defer unsubPersistent()

	const workers = 8
	const iterations = 25
	var wg stdsync.WaitGroup
	wg.Add(workers * 2)
	for range workers {
		go func() {
			defer wg.Done()
			for range iterations {
				unsub := svc.Subscribe(func(wsync.Change) {})
				unsub()
			}
		}()
		go func() {
			defer wg.Done()
			for range iterations {
				svc.NotifyChange(ch1)
			}
		}()
	}
	wg.Wait()
	if got := seen.Load(); got != workers*iterations {
		t.Fatalf("persistent subscriber received %d notifications, want %d", got, workers*iterations)
	}
}

func TestEnforceDrivePillarsAndDriveScopedListChanges(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	svc, _, _ := newTestSyncService(t)

	if got := wsync.EnforceDrivePillars(nil, true); !slices.Equal(got, []string{wsync.PillarDrive}) {
		t.Fatalf("EnforceDrivePillars(nil, true) = %v, want [drive]", got)
	}
	if got := wsync.EnforceDrivePillars([]string{"mail", "calendar"}, true); !slices.Equal(got, []string{wsync.PillarDrive}) {
		t.Fatalf("EnforceDrivePillars([mail,calendar], true) = %v, want [drive]", got)
	}
	if got := wsync.EnforceDrivePillars([]string{"mail"}, false); !slices.Equal(got, []string{"mail"}) {
		t.Fatalf("EnforceDrivePillars([mail], false) = %v, want [mail]", got)
	}

	if _, err := svc.AppendChange(ctx, wsync.AppendInput{WorkspaceID: "ws_1", Pillar: "mail", ResourceType: "message", ResourceID: "msg_1", Op: wsync.OpUpsert}); err != nil {
		t.Fatalf("AppendChange(mail): %v", err)
	}
	d1, err := svc.AppendChange(ctx, wsync.AppendInput{WorkspaceID: "ws_1", Pillar: wsync.PillarDrive, ResourceType: "item", ResourceID: "itm_1", Op: wsync.OpUpsert})
	if err != nil {
		t.Fatalf("AppendChange(drive): %v", err)
	}
	if _, err := svc.AppendChange(ctx, wsync.AppendInput{WorkspaceID: "ws_1", Pillar: "notes", ResourceType: "note", ResourceID: "itm_note", Op: wsync.OpUpsert}); err != nil {
		t.Fatalf("AppendChange(notes): %v", err)
	}

	for _, requested := range [][]string{nil, {"mail"}, {"mail", "notes", "drive"}} {
		res, err := svc.ListChanges(ctx, wsync.ListParams{
			WorkspaceID: "ws_1",
			Since:       0,
			Pillars:     requested,
			DriveScoped: true,
		})
		if err != nil {
			t.Fatalf("ListChanges(requested=%v): %v", requested, err)
		}
		if len(res.Items) != 1 || res.Items[0].Seq != d1.Seq || res.Items[0].Pillar != wsync.PillarDrive {
			t.Fatalf("ListChanges(requested=%v) items = %+v, want only drive seq=%d", requested, res.Items, d1.Seq)
		}
	}
}
