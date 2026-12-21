// Package pushcoord owns unified zero-content push notification triggering
// (new mail, follow-up reminders, Calendar reminders, Task reminders) and
// debounced cross-device dismissal observation across pluggable push
// transports (Web Push and Mobile Push).
package pushcoord

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

const (
	// MaxMailPushesPerBatch caps separate new-mail push notifications queued
	// from one sync run across all transports (Web Push + Mobile Push) so an
	// overnight backlog never floods browsers or phones.
	MaxMailPushesPerBatch = webpush.MaxMailPushesPerBatch

	// JobKindPollCalendarReminders keeps the existing periodic job kind so
	// upgraded databases and Admin job displays remain seamless.
	JobKindPollCalendarReminders  = webpush.JobKindPollCalendarReminders
	CalendarReminderPollInterval  = webpush.CalendarReminderPollInterval
	CalendarReminderLookback      = webpush.CalendarReminderLookback
	CalendarReminderPushRetention = webpush.CalendarReminderPushRetention

	// JobKindPollTaskReminders keeps the existing periodic job kind so
	// upgraded databases and Admin job displays remain seamless.
	JobKindPollTaskReminders  = webpush.JobKindPollTaskReminders
	TaskReminderPollInterval  = webpush.TaskReminderPollInterval
	TaskReminderLookback      = webpush.TaskReminderLookback
	TaskReminderPushRetention = webpush.TaskReminderPushRetention

	// DefaultDismissalDebounce is the per-Workspace debounce window used when
	// coalescing sync changes before re-evaluating unresolved push references.
	DefaultDismissalDebounce = 250 * time.Millisecond

	// DefaultDismissalMaxWait bounds how long a continuous burst of changes
	// (such as an IMAP backfill or CalDAV sync) may defer a pending
	// Workspace dismissal evaluation.
	DefaultDismissalMaxWait = 2 * time.Second

	followUpStatusDue = "due"
)

// Target describes one active notification recipient (a browser Web Push
// subscription or an active mobile device) owned by a Transport.
//
// CreatedAt must be formatted with db.FormatTime (db.TimestampFormat, UTC
// microsecond RFC 3339) so lexicographical comparisons against due_at
// timestamps match chronological order.
type Target struct {
	ID        string
	UserID    string
	Timezone  string
	CreatedAt string
}

// EnqueueInput carries one shared zero-content notification reference to
// enqueue for the eligible targets of a Transport inside an active WriteTx.
type EnqueueInput struct {
	WorkspaceID string
	Ref         webpush.NotificationRef
	TargetIDs   []string
	DedupeKey   string
}

// Transport plugs a push delivery channel (Web Push or Mobile Push) into the
// unified Coordinator.
type Transport interface {
	// Name returns a stable identifier for this transport (e.g. "webpush", "mobilepush").
	Name() string
	// Enabled reports whether this transport is currently enabled and ready to enqueue deliveries.
	Enabled() bool
	// ListWorkspacesWithTargets returns Workspace IDs that have at least one active target.
	ListWorkspacesWithTargets(ctx context.Context) ([]string, error)
	// ListTargetsTx returns all active targets for workspaceID inside an existing
	// read or write transaction (or non-tx Queries), ordered newest-first by CreatedAt.
	ListTargetsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) ([]Target, error)
	// FilterNewTargetsTx returns the subset of targets that do not already have an
	// active queued/running delivery job for dedupeKey. When dedupeKey is empty,
	// all targets are returned.
	FilterNewTargetsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, targets []Target, dedupeKey string) ([]Target, error)
	// EnqueueTx enqueues zero-content delivery jobs for input.TargetIDs inside q's
	// WriteTx using the shared Ref (carrying reference and collapse_id).
	EnqueueTx(ctx context.Context, q *sqlcgen.Queries, input EnqueueInput) (int, error)
}

// WorkspacePreferences supplies the Workspace notification and timezone
// preferences needed across all four push triggers and dismissal evaluation.
type WorkspacePreferences struct {
	MailNotifications         bool
	MailFollowUpNotifications bool
	CalendarNotifications     bool
	TasksNotifications        bool
	Timezone                  string
	TasksDateReminderTime     string
}

// NewMailArrival describes one newly arrived, unread message saved to an
// account's Inbox included in All Inboxes during incremental IMAP or POP3 sync.
type NewMailArrival struct {
	WorkspaceID string
	AccountID   string
	FolderID    string
	MessageID   string
}

// FollowUpDueEvent describes a Follow-up Reminder that just transitioned from
// pending to due.
type FollowUpDueEvent struct {
	WorkspaceID   string
	UserID        string
	AccountID     string
	FollowUpID    string
	ThreadID      string
	SentMessageID string
	RemindAt      string
}

// Options configures a unified push Coordinator.
type Options struct {
	Store              *db.Store
	Sync               *wsync.Service
	Clock              clock.Clock
	Logger             *slog.Logger
	Preferences        func(ctx context.Context, workspaceID string) (WorkspacePreferences, error)
	Transports         []Transport
	DismissalListeners []DismissalListener
	// DismissalDebounce overrides DefaultDismissalDebounce when > 0.
	DismissalDebounce time.Duration
	// DismissalMaxWait overrides DefaultDismissalMaxWait when > 0. When set
	// below DismissalDebounce, it is clamped up to DismissalDebounce.
	DismissalMaxWait time.Duration
	// OnEvaluationDone is an optional observability/test hook invoked after
	// each debounced EvaluateWorkspace run finishes and the observer has
	// transitioned back to idle (or armed its rerun timer).
	OnEvaluationDone func(workspaceID string, resolvedCount int, err error)
}

// Coordinator orchestrates push notification triggers and cross-device
// dismissal evaluation across all registered transports.
type Coordinator struct {
	store                     *db.Store
	clock                     clock.Clock
	logger                    *slog.Logger
	prefsFn                   func(ctx context.Context, workspaceID string) (WorkspacePreferences, error)
	taskReminderPushesEnabled bool
	debounceDelay             time.Duration
	maxWaitDelay              time.Duration
	onEvaluationDone          func(workspaceID string, resolvedCount int, err error)

	mu         sync.RWMutex
	transports []Transport
	listeners  []DismissalListener

	obsCtx    context.Context
	obsCancel context.CancelFunc
	obsWG     sync.WaitGroup
	obsMu     sync.Mutex
	closed    bool
	wsStates  map[string]*wsDebounceState
	unsubSync func()
}

// NewCoordinator constructs a unified push Coordinator and, when opts.Sync is
// non-nil, subscribes to delta-sync changes for debounced dismissal observation.
func NewCoordinator(opts Options) (*Coordinator, error) {
	if opts.Store == nil {
		return nil, errors.New("pushcoord: db store is required")
	}
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	debounce := opts.DismissalDebounce
	if debounce <= 0 {
		debounce = DefaultDismissalDebounce
	}
	maxWait := opts.DismissalMaxWait
	if maxWait <= 0 {
		maxWait = DefaultDismissalMaxWait
	}
	if maxWait < debounce {
		maxWait = debounce
	}
	obsCtx, obsCancel := context.WithCancel(context.Background())
	c := &Coordinator{
		store:                     opts.Store,
		clock:                     clk,
		logger:                    logger,
		prefsFn:                   opts.Preferences,
		taskReminderPushesEnabled: detectTableExists(context.Background(), opts.Store, logger, "task_reminder_pushes"),
		debounceDelay:             debounce,
		maxWaitDelay:              maxWait,
		onEvaluationDone:          opts.OnEvaluationDone,
		obsCtx:                    obsCtx,
		obsCancel:                 obsCancel,
		wsStates:                  make(map[string]*wsDebounceState),
	}
	for _, t := range opts.Transports {
		c.RegisterTransport(t)
	}
	for _, fn := range opts.DismissalListeners {
		c.RegisterDismissalListener(fn)
	}
	if opts.Sync != nil {
		c.unsubSync = opts.Sync.Subscribe(c.OnSyncChange)
	}
	return c, nil
}

// Close unsubscribes from delta-sync events, cancels pending per-Workspace
// debounce timers, and waits for any in-flight dismissal evaluations to exit.
// Safe to call more than once.
func (c *Coordinator) Close() {
	c.obsMu.Lock()
	if c.closed {
		c.obsMu.Unlock()
		return
	}
	c.closed = true
	unsub := c.unsubSync
	c.unsubSync = nil
	for _, st := range c.wsStates {
		st.timer.Stop()
	}
	c.obsMu.Unlock()

	if unsub != nil {
		unsub()
	}
	c.obsCancel()
	c.obsWG.Wait()
}

// RegisterTransport adds or replaces a push Transport by its Name.
func (c *Coordinator) RegisterTransport(t Transport) {
	if t == nil || strings.TrimSpace(t.Name()) == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for i, existing := range c.transports {
		if existing.Name() == t.Name() {
			c.transports[i] = t
			return
		}
	}
	c.transports = append(c.transports, t)
}

// RegisterDismissalListener registers a listener invoked whenever unresolved
// push_notification_refs transition to resolved during Workspace evaluation.
func (c *Coordinator) RegisterDismissalListener(fn DismissalListener) {
	if fn == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.listeners = append(c.listeners, fn)
}

// SetOnEvaluationDone registers or replaces the post-commit observability/test
// hook invoked after each debounced Workspace evaluation finishes and commits.
func (c *Coordinator) SetOnEvaluationDone(fn func(workspaceID string, resolvedCount int, err error)) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.onEvaluationDone = fn
}

func (c *Coordinator) evaluationDoneHook() func(workspaceID string, resolvedCount int, err error) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.onEvaluationDone
}

// Enabled reports whether at least one registered transport is enabled.
func (c *Coordinator) Enabled() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	for _, t := range c.transports {
		if t.Enabled() {
			return true
		}
	}
	return false
}

func (c *Coordinator) allTransports() []Transport {
	c.mu.RLock()
	defer c.mu.RUnlock()
	out := make([]Transport, len(c.transports))
	copy(out, c.transports)
	return out
}

func (c *Coordinator) enabledTransports() []Transport {
	c.mu.RLock()
	defer c.mu.RUnlock()
	out := make([]Transport, 0, len(c.transports))
	for _, t := range c.transports {
		if t.Enabled() {
			out = append(out, t)
		}
	}
	return out
}

func (c *Coordinator) snapshotListeners() []DismissalListener {
	c.mu.RLock()
	defer c.mu.RUnlock()
	out := make([]DismissalListener, len(c.listeners))
	copy(out, c.listeners)
	return out
}

// RegisterJobs registers and schedules the shared periodic Calendar and Task
// reminder pollers on mgr.
func (c *Coordinator) RegisterJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return errors.New("pushcoord: jobs manager is required")
	}
	if err := mgr.Register(JobKindPollCalendarReminders, jobs.PoolMaintenance, c.runPollCalendarRemindersJob); err != nil {
		return err
	}
	if c.prefsFn != nil {
		if err := mgr.SchedulePeriodic(jobs.PeriodicSpec{
			Kind:        JobKindPollCalendarReminders,
			Pool:        jobs.PoolMaintenance,
			Interval:    CalendarReminderPollInterval,
			DedupeKey:   "periodic:" + JobKindPollCalendarReminders,
			MaxAttempts: 1,
		}); err != nil {
			return err
		}
	}
	if err := mgr.Register(JobKindPollTaskReminders, jobs.PoolMaintenance, c.runPollTaskRemindersJob); err != nil {
		return err
	}
	if c.prefsFn != nil {
		if err := mgr.SchedulePeriodic(jobs.PeriodicSpec{
			Kind:        JobKindPollTaskReminders,
			Pool:        jobs.PoolMaintenance,
			Interval:    TaskReminderPollInterval,
			DedupeKey:   "periodic:" + JobKindPollTaskReminders,
			MaxAttempts: 1,
		}); err != nil {
			return err
		}
	}
	return nil
}

// OnNewMail handles post-commit new-mail arrivals by checking each Workspace's
// mail notification preference and dispatching zero-content notifications
// across all enabled transports while enforcing MaxMailPushesPerBatch.
func (c *Coordinator) OnNewMail(ctx context.Context, arrivals []NewMailArrival) {
	if len(arrivals) == 0 || !c.Enabled() || c.prefsFn == nil {
		return
	}
	byWorkspace := make(map[string][]string, 1)
	wsOrder := make([]string, 0, 1)
	for _, a := range arrivals {
		if a.WorkspaceID == "" || a.MessageID == "" {
			continue
		}
		if _, seen := byWorkspace[a.WorkspaceID]; !seen {
			wsOrder = append(wsOrder, a.WorkspaceID)
		}
		byWorkspace[a.WorkspaceID] = append(byWorkspace[a.WorkspaceID], a.MessageID)
	}
	for _, wsID := range wsOrder {
		prefs, err := c.prefsFn(ctx, wsID)
		if err != nil {
			c.logger.WarnContext(ctx, "pushcoord: load preferences for new mail", "workspace_id", wsID, "error", err)
			continue
		}
		if !prefs.MailNotifications {
			continue
		}
		if _, err := c.NotifyNewMail(ctx, wsID, byWorkspace[wsID]); err != nil {
			c.logger.WarnContext(ctx, "pushcoord: enqueue new mail notifications", "workspace_id", wsID, "count", len(byWorkspace[wsID]), "error", err)
		}
	}
}

// NotifyNewMail deduplicates messageIDs, enforces MaxMailPushesPerBatch = 3
// across all transports, allocates one shared random reference & collapse_id
// per message, and enqueues delivery jobs on every enabled transport that has
// active targets in workspaceID.
func (c *Coordinator) NotifyNewMail(ctx context.Context, workspaceID string, messageIDs []string) (int, error) {
	if !c.Enabled() || len(messageIDs) == 0 {
		return 0, nil
	}
	unique := make([]string, 0, len(messageIDs))
	seen := make(map[string]struct{}, len(messageIDs))
	for _, msgID := range messageIDs {
		if _, dup := seen[msgID]; dup {
			continue
		}
		if err := (webpush.NotificationTarget{EventType: webpush.EventTypeMail, ResourceID: msgID}).Validate(); err != nil {
			return 0, err
		}
		seen[msgID] = struct{}{}
		unique = append(unique, msgID)
	}
	if len(unique) > MaxMailPushesPerBatch {
		unique = unique[len(unique)-MaxMailPushesPerBatch:]
	}

	hasTargets, err := c.workspaceHasAnyEnabledTargets(ctx, workspaceID)
	if err != nil || !hasTargets {
		return 0, err
	}

	total := 0
	for _, msgID := range unique {
		n, err := c.enqueueTarget(ctx, workspaceID, webpush.NotificationTarget{
			EventType:  webpush.EventTypeMail,
			ResourceID: msgID,
		}, "mail:"+msgID, nil)
		total += n
		if err != nil {
			return total, err
		}
	}
	return total, nil
}

// OnFollowUpDue handles a due Follow-up Reminder by checking the Workspace's
// follow-up notification preference, queueing zero-content notifications across
// all enabled transports, and stamping mail_follow_ups.notified_at when at
// least one delivery job was enqueued.
func (c *Coordinator) OnFollowUpDue(ctx context.Context, ev FollowUpDueEvent) {
	if ev.WorkspaceID == "" || ev.FollowUpID == "" || !c.Enabled() || c.prefsFn == nil {
		return
	}
	prefs, err := c.prefsFn(ctx, ev.WorkspaceID)
	if err != nil {
		c.logger.WarnContext(ctx, "pushcoord: load preferences for follow-up reminder", "workspace_id", ev.WorkspaceID, "error", err)
		return
	}
	if !prefs.MailFollowUpNotifications {
		return
	}
	if _, err := c.NotifyMailFollowUp(ctx, ev.WorkspaceID, ev.FollowUpID, ev.RemindAt); err != nil {
		c.logger.WarnContext(ctx, "pushcoord: enqueue follow-up notification",
			"workspace_id", ev.WorkspaceID, "follow_up_id", ev.FollowUpID, "error", err)
	}
}

// NotifyMailFollowUp allocates one shared random reference & collapse_id for a
// due Follow-up Reminder (mfu_...), enqueues delivery jobs across all enabled
// transports, and atomically stamps mail_follow_ups.notified_at when at least
// one delivery job is queued.
func (c *Coordinator) NotifyMailFollowUp(ctx context.Context, workspaceID, followUpID, remindAt string) (int, error) {
	if !c.Enabled() {
		return 0, nil
	}
	target := webpush.NotificationTarget{
		EventType:  webpush.EventTypeMailFollowUp,
		ResourceID: followUpID,
	}
	if err := target.Validate(); err != nil {
		return 0, err
	}
	hasTargets, err := c.workspaceHasAnyEnabledTargets(ctx, workspaceID)
	if err != nil || !hasTargets {
		return 0, err
	}

	dedupeKey := "mail_followup:" + followUpID
	if trimmed := strings.TrimSpace(remindAt); trimmed != "" {
		dedupeKey += ":" + trimmed
	}

	wantRemindAt := strings.TrimSpace(remindAt)
	if parsed, terr := time.Parse(time.RFC3339Nano, wantRemindAt); terr == nil {
		wantRemindAt = db.FormatTime(parsed.UTC())
	}

	return c.enqueueTarget(ctx, workspaceID, target, dedupeKey, func(txCtx context.Context, q *sqlcgen.Queries, now time.Time, enqueued int) error {
		if enqueued <= 0 {
			return nil
		}
		current, gerr := q.GetMailFollowUp(txCtx, sqlcgen.GetMailFollowUpParams{
			WorkspaceID: workspaceID,
			ID:          followUpID,
		})
		if errors.Is(gerr, sql.ErrNoRows) {
			return nil
		}
		if gerr != nil {
			return gerr
		}
		if current.Status != followUpStatusDue || (wantRemindAt != "" && current.RemindAt != wantRemindAt) {
			return nil
		}
		return q.SetMailFollowUpNotifiedAt(txCtx, sqlcgen.SetMailFollowUpNotifiedAtParams{
			NotifiedAt:  db.FormatTime(now.UTC()),
			UpdatedAt:   current.UpdatedAt,
			WorkspaceID: workspaceID,
			ID:          followUpID,
		})
	})
}

type pendingTransportBatch struct {
	transport Transport
	targetIDs []string
}

func (c *Coordinator) workspaceHasAnyEnabledTargets(ctx context.Context, workspaceID string) (bool, error) {
	enabled := c.enabledTransports()
	if len(enabled) == 0 {
		return false, nil
	}
	q := c.store.Queries()
	for _, t := range enabled {
		targets, err := t.ListTargetsTx(ctx, q, workspaceID)
		if err != nil {
			return false, fmt.Errorf("pushcoord: list %s targets: %w", t.Name(), err)
		}
		if len(targets) > 0 {
			return true, nil
		}
	}
	return false, nil
}

func (c *Coordinator) enqueueTarget(
	ctx context.Context,
	workspaceID string,
	target webpush.NotificationTarget,
	dedupeKey string,
	afterEnqueueTx func(ctx context.Context, q *sqlcgen.Queries, now time.Time, enqueued int) error,
) (int, error) {
	enqueued := 0
	err := c.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		enabled := c.enabledTransports()
		if len(enabled) == 0 {
			return nil
		}
		batches := make([]pendingTransportBatch, 0, len(enabled))
		userID := ""
		for _, t := range enabled {
			targets, err := t.ListTargetsTx(ctx, q, workspaceID)
			if err != nil {
				return fmt.Errorf("pushcoord: list %s targets: %w", t.Name(), err)
			}
			if len(targets) == 0 {
				continue
			}
			eligible, err := t.FilterNewTargetsTx(ctx, q, workspaceID, targets, dedupeKey)
			if err != nil {
				return fmt.Errorf("pushcoord: filter %s targets: %w", t.Name(), err)
			}
			if len(eligible) == 0 {
				continue
			}
			ids := make([]string, 0, len(eligible))
			for _, tgt := range eligible {
				ids = append(ids, tgt.ID)
				if userID == "" && tgt.UserID != "" {
					userID = tgt.UserID
				}
			}
			batches = append(batches, pendingTransportBatch{
				transport: t,
				targetIDs: ids,
			})
		}
		if len(batches) == 0 {
			return nil
		}

		now := c.clock.Now().UTC()
		ref, priorResolved, err := webpush.AllocateNotificationRefWithResolvedTx(ctx, q, now, workspaceID, userID, target)
		if err != nil {
			return err
		}
		if len(priorResolved) > 0 {
			if err := c.dispatchResolvedRefsTx(ctx, q, workspaceID, now, resolvedFromWebPush(priorResolved, now)); err != nil {
				return err
			}
		}
		batchTotal := 0
		for _, b := range batches {
			n, err := b.transport.EnqueueTx(ctx, q, EnqueueInput{
				WorkspaceID: workspaceID,
				Ref:         ref,
				TargetIDs:   b.targetIDs,
				DedupeKey:   dedupeKey,
			})
			if err != nil {
				return fmt.Errorf("pushcoord: enqueue %s delivery: %w", b.transport.Name(), err)
			}
			batchTotal += n
		}
		if afterEnqueueTx != nil {
			if err := afterEnqueueTx(ctx, q, now, batchTotal); err != nil {
				return err
			}
		}
		enqueued = batchTotal
		return nil
	})
	if err != nil {
		return 0, err
	}
	return enqueued, nil
}

// WorkspaceFallbackTimezone returns the most recently created active target's
// valid IANA timezone across all registered transports (browsers and mobile
// devices) for workspaceID, or "" when none is recorded.
func (c *Coordinator) WorkspaceFallbackTimezone(ctx context.Context, workspaceID string) string {
	transports := c.allTransports()
	if len(transports) == 0 || workspaceID == "" {
		return ""
	}
	var all []transportTarget
	q := c.store.Queries()
	for _, t := range transports {
		targets, err := t.ListTargetsTx(ctx, q, workspaceID)
		if err != nil {
			continue
		}
		for _, tgt := range targets {
			if tz := NormalizeTimezone(tgt.Timezone); tz != "" {
				tgt.Timezone = tz
				all = append(all, transportTarget{
					transportName: t.Name(),
					target:        tgt,
				})
			}
		}
	}
	if len(all) == 0 {
		return ""
	}
	sortTransportTargetsNewestFirst(all)
	return all[0].target.Timezone
}

func sortTransportTargetsNewestFirst(targets []transportTarget) {
	slices.SortFunc(targets, func(a, b transportTarget) int {
		if c := strings.Compare(b.target.CreatedAt, a.target.CreatedAt); c != 0 {
			return c
		}
		if c := strings.Compare(a.transportName, b.transportName); c != 0 {
			return c
		}
		return strings.Compare(b.target.ID, a.target.ID)
	})
}
