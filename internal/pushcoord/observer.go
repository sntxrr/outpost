package pushcoord

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

// ResolvedRef describes one push_notification_refs row that just transitioned
// from unresolved to resolved.
type ResolvedRef struct {
	Reference   string
	WorkspaceID string
	UserID      string
	EventType   string
	ResourceID  string
	Occurrence  string
	Tag         string
	CollapseID  string
	ResolvedAt  time.Time
}

// DismissalEvent is dispatched to registered DismissalListeners when one or
// more unresolved push_notification_refs in a Workspace become resolved.
type DismissalEvent struct {
	WorkspaceID string
	UserID      string
	Refs        []ResolvedRef
	// CollapseIDs holds the deduplicated op_... collapse IDs across Refs in
	// stable discovery order.
	CollapseIDs []string
	ResolvedAt  time.Time
}

// DismissalListener handles newly resolved push references for a Workspace
// (for example, Mobile Push enqueueing Android NORMAL dismiss/sweep jobs and
// rate-limited iOS sweep jobs).
//
// Listeners run INSIDE the same SQLite WriteTx that stamps resolved_at on
// push_notification_refs so downstream dismissal jobs commit atomically with
// resolution. Listeners MUST respect ctx and MUST only enqueue durable jobs or
// perform fast DB writes through q — never perform network I/O, or Instance
// shutdown (Coordinator.Close) and the SQLite writer connection will stall.
type DismissalListener func(ctx context.Context, q *sqlcgen.Queries, ev DismissalEvent) error

type eventTypeMask uint8

const (
	maskMail eventTypeMask = 1 << iota
	maskMailFollowUp
	maskCalendarReminder
	maskTaskReminder

	maskAll eventTypeMask = maskMail | maskMailFollowUp | maskCalendarReminder | maskTaskReminder
)

func (m eventTypeMask) matches(eventType string) bool {
	switch eventType {
	case webpush.EventTypeMail:
		return m&maskMail != 0
	case webpush.EventTypeMailFollowUp:
		return m&maskMailFollowUp != 0
	case webpush.EventTypeCalendarReminder:
		return m&maskCalendarReminder != 0
	case webpush.EventTypeTaskReminder:
		return m&maskTaskReminder != 0
	default:
		return m == maskAll
	}
}

func maskForPillar(pillar string) (eventTypeMask, bool) {
	switch pillar {
	case "mail":
		return maskMail | maskMailFollowUp, true
	case "calendar":
		return maskCalendarReminder, true
	case "tasks":
		return maskTaskReminder, true
	case "notifications":
		return maskAll, true
	default:
		return 0, false
	}
}

type wsDebounceState struct {
	timer          clock.Timer
	rescheduleCh   chan struct{}
	firstPendingAt time.Time
	deadline       time.Time
	pendingMask    eventTypeMask
	rerunMask      eventTypeMask
	evaluating     bool
	rerun          bool
}

// OnSyncChange is subscribed to syncSvc.Subscribe(...) and schedules a
// debounced per-Workspace dismissal check for mail, calendar, tasks, and
// notifications changes whenever unresolved push_notification_refs exist.
func (c *Coordinator) OnSyncChange(ch wsync.Change) {
	mask, ok := maskForPillar(ch.Pillar)
	if !ok {
		return
	}
	c.notifyWorkspaceChangedMask(ch.WorkspaceID, mask)
}

// NotifyWorkspaceChanged is the direct hook for mutations (such as snooze or
// notification dismissal mutations that skip sync_changes) to schedule a
// debounced re-evaluation of workspaceID's unresolved push_notification_refs.
// No timer or goroutine is started when workspaceID has no unresolved refs.
func (c *Coordinator) NotifyWorkspaceChanged(workspaceID string) {
	c.notifyWorkspaceChangedMask(workspaceID, maskAll)
}

func (c *Coordinator) notifyWorkspaceChangedMask(workspaceID string, mask eventTypeMask) {
	if workspaceID == "" || mask == 0 {
		return
	}

	c.obsMu.Lock()
	if c.closed {
		c.obsMu.Unlock()
		return
	}
	if st, ok := c.wsStates[workspaceID]; ok {
		c.rescheduleLocked(st, mask)
		c.obsMu.Unlock()
		return
	}
	c.obsMu.Unlock()

	hasUnresolved, err := c.hasUnresolvedRefs(c.obsCtx, workspaceID)
	if err != nil {
		if c.obsCtx.Err() == nil {
			c.logger.WarnContext(c.obsCtx, "pushcoord: check unresolved refs failed",
				"workspace_id", workspaceID, "error", err)
		}
		return
	}
	if !hasUnresolved {
		return
	}

	c.obsMu.Lock()
	if c.closed {
		c.obsMu.Unlock()
		return
	}
	if st, ok := c.wsStates[workspaceID]; ok {
		c.rescheduleLocked(st, mask)
		c.obsMu.Unlock()
		return
	}

	now := c.clock.Now()
	st := &wsDebounceState{
		timer:          c.clock.NewTimer(c.debounceDelay),
		rescheduleCh:   make(chan struct{}, 1),
		firstPendingAt: now,
		deadline:       now.Add(c.debounceDelay),
		pendingMask:    mask,
	}
	c.wsStates[workspaceID] = st
	c.obsWG.Add(1)
	go c.runWorkspaceDebounce(workspaceID, st)
	c.obsMu.Unlock()
}

func (c *Coordinator) rescheduleLocked(st *wsDebounceState, mask eventTypeMask) {
	if st.evaluating {
		st.rerun = true
		st.rerunMask |= mask
		return
	}
	st.pendingMask |= mask
	now := c.clock.Now()
	nextDeadline := now.Add(c.debounceDelay)
	capAt := st.firstPendingAt.Add(c.maxWaitDelay)
	if nextDeadline.After(capAt) {
		nextDeadline = capAt
	}
	if !nextDeadline.After(st.deadline) {
		// Already scheduled at or before the max-wait ceiling; let the
		// existing timer fire without pushing it back.
		return
	}
	delay := nextDeadline.Sub(now)
	if delay < 0 {
		delay = 0
	}
	st.timer.Stop()
	st.timer = c.clock.NewTimer(delay)
	st.deadline = nextDeadline
	select {
	case st.rescheduleCh <- struct{}{}:
	default:
	}
}

func (c *Coordinator) runWorkspaceDebounce(workspaceID string, st *wsDebounceState) {
	defer c.obsWG.Done()
	for {
		c.obsMu.Lock()
		timer := st.timer
		c.obsMu.Unlock()

		select {
		case <-c.obsCtx.Done():
			c.obsMu.Lock()
			st.timer.Stop()
			if c.wsStates[workspaceID] == st {
				delete(c.wsStates, workspaceID)
			}
			c.obsMu.Unlock()
			return
		case <-st.rescheduleCh:
			continue
		case <-timer.C():
		}

		c.obsMu.Lock()
		if c.closed {
			st.timer.Stop()
			if c.wsStates[workspaceID] == st {
				delete(c.wsStates, workspaceID)
			}
			c.obsMu.Unlock()
			return
		}
		if st.timer != timer {
			// notifyWorkspaceChangedMask replaced st.timer concurrently with
			// the previous tick; wait for the replacement timer instead.
			c.obsMu.Unlock()
			continue
		}
		evalMask := st.pendingMask
		st.pendingMask = 0
		st.evaluating = true
		st.rerun = false
		st.rerunMask = 0
		c.obsMu.Unlock()

		resolved, err := c.evaluateWorkspaceMask(c.obsCtx, workspaceID, evalMask)
		if err != nil && c.obsCtx.Err() == nil {
			c.logger.WarnContext(c.obsCtx, "pushcoord: evaluate workspace dismissals failed",
				"workspace_id", workspaceID, "error", err)
		}

		c.obsMu.Lock()
		st.evaluating = false
		done := c.closed || !st.rerun
		if done {
			st.timer.Stop()
			if c.wsStates[workspaceID] == st {
				delete(c.wsStates, workspaceID)
			}
		} else {
			now := c.clock.Now()
			st.rerun = false
			st.pendingMask = st.rerunMask
			st.rerunMask = 0
			st.firstPendingAt = now
			st.deadline = now.Add(c.debounceDelay)
			st.timer.Stop()
			st.timer = c.clock.NewTimer(c.debounceDelay)
		}
		c.obsMu.Unlock()

		// Signal completion strictly AFTER state cleanup or rerun-timer
		// registration so tests waiting on OnEvaluationDone observe a settled
		// observer state with zero race.
		if c.onEvaluationDone != nil {
			c.onEvaluationDone(workspaceID, len(resolved), err)
		}
		if done {
			return
		}
	}
}

func (c *Coordinator) hasUnresolvedRefs(ctx context.Context, workspaceID string) (bool, error) {
	if c.store == nil || c.store.Reader() == nil {
		return false, nil
	}
	var exists bool
	err := c.store.Reader().QueryRowContext(ctx,
		`SELECT EXISTS (SELECT 1 FROM push_notification_refs WHERE workspace_id = ? AND resolved_at IS NULL)`,
		workspaceID,
	).Scan(&exists)
	if err != nil {
		return false, err
	}
	return exists, nil
}

// EvaluateWorkspace re-evaluates all unresolved push_notification_refs for
// workspaceID using the shared live resolver (webpush.IsRefResolved), stamps
// resolved_at on newly resolved rows, and dispatches one DismissalEvent to all
// registered DismissalListeners atomically inside the same WriteTx.
func (c *Coordinator) EvaluateWorkspace(ctx context.Context, workspaceID string) ([]ResolvedRef, error) {
	return c.evaluateWorkspaceMask(ctx, workspaceID, maskAll)
}

func (c *Coordinator) evaluateWorkspaceMask(ctx context.Context, workspaceID string, mask eventTypeMask) ([]ResolvedRef, error) {
	if workspaceID == "" || mask == 0 {
		return nil, nil
	}
	rows, err := c.store.Queries().ListUnresolvedPushNotificationRefsByWorkspace(ctx, workspaceID)
	if err != nil {
		return nil, fmt.Errorf("pushcoord: list unresolved refs: %w", err)
	}
	if len(rows) == 0 {
		return nil, nil
	}

	candidates := make([]sqlcgen.PushNotificationRef, 0, len(rows))
	for _, row := range rows {
		if mask.matches(row.EventType) {
			candidates = append(candidates, row)
		}
	}
	if len(candidates) == 0 {
		return nil, nil
	}

	today := c.workspaceToday(ctx, workspaceID)

	// Fast read-only check first so changes that resolve nothing avoid taking
	// SQLite's writer lock altogether.
	var hasResolvedCandidate bool
	if err := c.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for _, row := range candidates {
			resolved, rerr := webpush.IsRefResolved(ctx, q, row, today)
			if rerr != nil {
				return rerr
			}
			if resolved {
				hasResolvedCandidate = true
				return nil
			}
		}
		return nil
	}); err != nil {
		return nil, fmt.Errorf("pushcoord: evaluate unresolved refs: %w", err)
	}
	if !hasResolvedCandidate {
		return nil, nil
	}

	// Re-evaluate live resolution, stamp resolved_at, and invoke dismissal
	// listeners inside one atomic WriteTx so there is no check-then-write gap
	// and downstream dismiss/sweep jobs commit atomically with resolved_at.
	var marked []ResolvedRef
	if err := c.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		freshRows, lerr := q.ListUnresolvedPushNotificationRefsByWorkspace(ctx, workspaceID)
		if lerr != nil {
			return fmt.Errorf("pushcoord: reload unresolved refs: %w", lerr)
		}
		if len(freshRows) == 0 {
			return nil
		}

		nowUTC := c.clock.Now().UTC()
		nowStr := db.FormatTime(nowUTC)
		txMarked := make([]ResolvedRef, 0, len(freshRows))
		for _, row := range freshRows {
			if !mask.matches(row.EventType) {
				continue
			}
			resolved, rerr := webpush.IsRefResolved(ctx, q, row, today)
			if rerr != nil {
				return fmt.Errorf("pushcoord: re-evaluate ref resolution: %w", rerr)
			}
			if !resolved {
				continue
			}
			affected, uerr := q.MarkPushNotificationRefResolved(ctx, sqlcgen.MarkPushNotificationRefResolvedParams{
				ResolvedAt:  sql.NullString{String: nowStr, Valid: true},
				WorkspaceID: workspaceID,
				Reference:   row.Reference,
			})
			if uerr != nil {
				return fmt.Errorf("pushcoord: mark ref resolved: %w", uerr)
			}
			if affected == 0 {
				continue
			}
			txMarked = append(txMarked, ResolvedRef{
				Reference:   row.Reference,
				WorkspaceID: row.WorkspaceID,
				UserID:      row.UserID,
				EventType:   row.EventType,
				ResourceID:  row.ResourceID,
				Occurrence:  row.Occurrence,
				Tag:         row.Tag,
				CollapseID:  row.CollapseID,
				ResolvedAt:  nowUTC,
			})
		}
		if len(txMarked) == 0 {
			return nil
		}
		if err := c.dispatchResolvedRefsTx(ctx, q, workspaceID, nowUTC, txMarked); err != nil {
			return err
		}
		marked = txMarked
		return nil
	}); err != nil {
		return nil, err
	}
	return marked, nil
}

func (c *Coordinator) dispatchResolvedRefsTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	resolvedAt time.Time,
	refs []ResolvedRef,
) error {
	if len(refs) == 0 {
		return nil
	}
	listeners := c.snapshotListeners()
	if len(listeners) == 0 {
		return nil
	}
	collapseIDs := make([]string, 0, len(refs))
	seenCollapse := make(map[string]struct{}, len(refs))
	userID := ""
	for _, r := range refs {
		if userID == "" && r.UserID != "" {
			userID = r.UserID
		}
		if r.CollapseID != "" {
			if _, dup := seenCollapse[r.CollapseID]; !dup {
				seenCollapse[r.CollapseID] = struct{}{}
				collapseIDs = append(collapseIDs, r.CollapseID)
			}
		}
	}
	ev := DismissalEvent{
		WorkspaceID: workspaceID,
		UserID:      userID,
		Refs:        refs,
		CollapseIDs: collapseIDs,
		ResolvedAt:  resolvedAt.UTC(),
	}
	for _, listener := range listeners {
		if err := listener(ctx, q, ev); err != nil {
			return err
		}
	}
	return nil
}

func resolvedFromWebPush(refs []webpush.NotificationRef, resolvedAt time.Time) []ResolvedRef {
	out := make([]ResolvedRef, 0, len(refs))
	for _, r := range refs {
		out = append(out, ResolvedRef{
			Reference:   r.Reference,
			WorkspaceID: r.WorkspaceID,
			UserID:      r.UserID,
			EventType:   r.EventType,
			ResourceID:  r.ResourceID,
			Occurrence:  r.Occurrence,
			Tag:         r.Tag,
			CollapseID:  r.CollapseID,
			ResolvedAt:  resolvedAt.UTC(),
		})
	}
	return out
}

func (c *Coordinator) workspaceToday(ctx context.Context, workspaceID string) string {
	tz := ""
	if c.prefsFn != nil {
		if prefs, err := c.prefsFn(ctx, workspaceID); err == nil {
			tz = strings.TrimSpace(prefs.Timezone)
		}
	}
	if tz == "" {
		tz = c.WorkspaceFallbackTimezone(ctx, workspaceID)
	}
	loc := calendar.ResolveReminderZone(tz)
	return c.clock.Now().UTC().In(loc).Format("2006-01-02")
}
