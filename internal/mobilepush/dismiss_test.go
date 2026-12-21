package mobilepush_test

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/mobilepush"
	"github.com/tumbleweedlabs/outpost/internal/pushrelay/wire"
)

func TestDismissAndroidIndividualAndBurstCoalescing(t *testing.T) {
	t.Parallel()

	h := newDeliverHarness(t)
	aliceID, aliceWS := h.seedUser(t, "alice@example.test", "alice", true)
	h.enroll(t, &authctx.Principal{UserID: aliceID, WorkspaceID: aliceWS, IsAdmin: true})

	activeAnd := h.registerActiveDevice(t, aliceID, aliceWS, wire.PlatformAndroid, "fcm-dismiss-active", "Active Pixel", "UTC")
	disabledAnd := h.registerActiveDevice(t, aliceID, aliceWS, wire.PlatformAndroid, "fcm-dismiss-disabled", "Disabled Pixel", "UTC")
	osOffAnd := h.registerActiveDevice(t, aliceID, aliceWS, wire.PlatformAndroid, "fcm-dismiss-osoff", "Muted Pixel", "UTC")

	off := false
	if _, err := h.svc.PatchDevice(t.Context(), &authctx.Principal{UserID: aliceID, WorkspaceID: aliceWS}, disabledAnd.ID, mobilepush.PatchDeviceInput{
		Enabled: &off,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.PatchDevice(t.Context(), &authctx.Principal{UserID: aliceID, WorkspaceID: aliceWS}, osOffAnd.ID, mobilepush.PatchDeviceInput{
		OSNotificationsEnabled: &off,
	}); err != nil {
		t.Fatal(err)
	}
	_ = activeAnd

	// 1. Resolve 3 collapse IDs -> 3 individual Android NORMAL op="dismiss" pushes (only active device).
	cids3 := []string{wire.MustNewCollapseID(), wire.MustNewCollapseID(), wire.MustNewCollapseID()}
	var enqueued int
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		enqueued, err = h.svc.EnqueueDismissalsTx(ctx, q, aliceWS, cids3, h.clock.Now())
		return err
	}); err != nil {
		t.Fatalf("EnqueueDismissalsTx(3): %v", err)
	}
	if enqueued != 3 {
		t.Fatalf("enqueued(3) = %d, want 3", enqueued)
	}
	for range 3 {
		h.waitDeliverJob(t, jobs.StatusSucceeded)
	}

	msgs := h.upstream.snapshotNonChallenge()
	if len(msgs) != 3 {
		t.Fatalf("upstream messages = %d, want 3", len(msgs))
	}
	gotCIDs := make([]string, 0, 3)
	for _, m := range msgs {
		if m.Platform != wire.PlatformAndroid || m.Op != wire.OpDismiss || m.DeviceToken != "fcm-dismiss-active" {
			t.Fatalf("unexpected dismiss msg: %+v", m)
		}
		if m.Reference != "" || m.EventType != "" || m.Badge != nil || m.TTLSeconds != nil {
			t.Fatalf("dismiss msg leaked forbidden fields: %+v", m)
		}
		gotCIDs = append(gotCIDs, m.CollapseID)
	}
	slices.Sort(gotCIDs)
	wantCIDs := slices.Clone(cids3)
	slices.Sort(wantCIDs)
	if !slices.Equal(gotCIDs, wantCIDs) {
		t.Fatalf("dismiss collapse_ids = %v, want %v", gotCIDs, wantCIDs)
	}

	// 2. Boundary: exactly 10 collapse IDs still sends 10 individual dismisses (<= 10).
	cids10 := make([]string, 10)
	for i := range cids10 {
		cids10[i] = wire.MustNewCollapseID()
	}
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		enqueued, err = h.svc.EnqueueDismissalsTx(ctx, q, aliceWS, cids10, h.clock.Now())
		return err
	}); err != nil {
		t.Fatalf("EnqueueDismissalsTx(10): %v", err)
	}
	if enqueued != 10 {
		t.Fatalf("enqueued(10) = %d, want 10", enqueued)
	}
	for range 10 {
		h.waitDeliverJob(t, jobs.StatusSucceeded)
	}

	// 3. Burst of 11 (> 10) coalesces into ONE single Android NORMAL op="sweep".
	cids11 := make([]string, 11)
	for i := range cids11 {
		cids11[i] = wire.MustNewCollapseID()
	}
	beforeBurst := len(h.upstream.snapshotNonChallenge())
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		enqueued, err = h.svc.EnqueueDismissalsTx(ctx, q, aliceWS, cids11, h.clock.Now())
		return err
	}); err != nil {
		t.Fatalf("EnqueueDismissalsTx(11): %v", err)
	}
	if enqueued != 1 {
		t.Fatalf("enqueued(11 burst) = %d, want 1 coalesced sweep", enqueued)
	}
	h.waitDeliverJob(t, jobs.StatusSucceeded)

	afterBurst := h.upstream.snapshotNonChallenge()[beforeBurst:]
	if len(afterBurst) != 1 {
		t.Fatalf("burst upstream messages = %d, want 1: %+v", len(afterBurst), afterBurst)
	}
	sweep := afterBurst[0]
	if sweep.Platform != wire.PlatformAndroid || sweep.Op != wire.OpSweep || sweep.CollapseID != "" || sweep.Reference != "" || sweep.EventType != "" || sweep.Badge != nil || sweep.TTLSeconds != nil {
		t.Fatalf("unexpected Android burst sweep msg: %+v", sweep)
	}
}

func TestDismissIOSSweepCooldownAndTrailingEdgeFlush(t *testing.T) {
	t.Parallel()

	h := newDeliverHarness(t)
	aliceID, aliceWS := h.seedUser(t, "alice@example.test", "alice", true)
	h.enroll(t, &authctx.Principal{UserID: aliceID, WorkspaceID: aliceWS, IsAdmin: true})

	iosDev := h.registerActiveDevice(t, aliceID, aliceWS, wire.PlatformIOS, "apns-sweep-1", "Alice iPhone", "UTC")
	t0 := h.clock.Now().UTC()

	// 1. First dismissal sends an immediate ID-free iOS op="sweep" and stamps last_sweep_push_at.
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		n, err := h.svc.EnqueueDismissalsTx(ctx, q, aliceWS, []string{wire.MustNewCollapseID()}, h.clock.Now())
		if err != nil {
			return err
		}
		if n != 1 {
			t.Fatalf("first iOS sweep enqueued = %d, want 1", n)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	h.waitDeliverJob(t, jobs.StatusSucceeded)

	msgs := h.upstream.snapshotNonChallenge()
	if len(msgs) != 1 {
		t.Fatalf("upstream messages after first sweep = %d, want 1", len(msgs))
	}
	if msgs[0].Platform != wire.PlatformIOS || msgs[0].Op != wire.OpSweep || msgs[0].CollapseID != "" || msgs[0].Reference != "" || msgs[0].EventType != "" || msgs[0].Badge != nil || msgs[0].TTLSeconds != nil {
		t.Fatalf("unexpected iOS sweep msg: %+v", msgs[0])
	}

	row, err := h.store.Queries().GetMobilePushDevice(t.Context(), sqlcgen.GetMobilePushDeviceParams{
		WorkspaceID: aliceWS,
		ID:          iosDev.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !row.LastSweepPushAt.Valid {
		t.Fatal("last_sweep_push_at was not stamped after iOS sweep 2xx")
	}

	// 2. Multiple resolutions inside the 20m cooldown coalesce into ONE deduped trailing-edge sweep at t0 + 20m.
	for _, offset := range []time.Duration{5 * time.Minute, 10 * time.Minute, 15 * time.Minute} {
		h.clock.Advance(offset - h.clock.Now().UTC().Sub(t0))
		if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
			_, err := h.svc.EnqueueDismissalsTx(ctx, q, aliceWS, []string{wire.MustNewCollapseID()}, h.clock.Now())
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}

	// Verify exactly 1 queued trailing-edge job exists with run_at == t0 + 20m, and zero extra sends yet.
	var queuedCount int
	var runAtStr string
	if err := h.store.Reader().QueryRowContext(t.Context(),
		`SELECT COUNT(*), COALESCE(MIN(run_at), '') FROM jobs WHERE workspace_id = ? AND kind = ? AND status = 'queued'`,
		aliceWS, mobilepush.JobKindDeliver,
	).Scan(&queuedCount, &runAtStr); err != nil {
		t.Fatal(err)
	}
	if queuedCount != 1 {
		t.Fatalf("queued trailing-edge sweep jobs = %d, want 1", queuedCount)
	}
	runAt, err := time.Parse(time.RFC3339Nano, runAtStr)
	if err != nil {
		t.Fatalf("parse run_at %q: %v", runAtStr, err)
	}
	wantFlushAt := t0.Add(mobilepush.IOSSweepCooldown)
	if !runAt.Equal(wantFlushAt) {
		t.Fatalf("trailing-edge run_at = %v, want %v", runAt, wantFlushAt)
	}
	if got := len(h.upstream.snapshotNonChallenge()); got != 1 {
		t.Fatalf("upstream sends during cooldown = %d, want 1", got)
	}

	// 3. Advance to t0 + 20m -> trailing-edge sweep fires once and advances last_sweep_push_at!
	h.clock.Advance(wantFlushAt.Sub(h.clock.Now().UTC()))
	h.waitDeliverJob(t, jobs.StatusSucceeded)

	msgs = h.upstream.snapshotNonChallenge()
	if len(msgs) != 2 || msgs[1].Op != wire.OpSweep {
		t.Fatalf("upstream messages after trailing-edge flush = %+v, want 2 sweeps", msgs)
	}

	// 4. Advance 21m past trailing-edge sweep (outside cooldown) -> next resolution fires immediately!
	h.clock.Advance(21 * time.Minute)
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		n, err := h.svc.EnqueueDismissalsTx(ctx, q, aliceWS, []string{wire.MustNewCollapseID()}, h.clock.Now())
		if err != nil {
			return err
		}
		if n != 1 {
			t.Fatalf("post-cooldown iOS sweep enqueued = %d, want 1", n)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	h.waitDeliverJob(t, jobs.StatusSucceeded)

	msgs = h.upstream.snapshotNonChallenge()
	if len(msgs) != 3 || msgs[2].Op != wire.OpSweep {
		t.Fatalf("upstream messages after post-cooldown sweep = %+v, want 3 sweeps", msgs)
	}
}
