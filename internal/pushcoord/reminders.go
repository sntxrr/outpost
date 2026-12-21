package pushcoord

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

type targetKey struct {
	transportName string
	targetID      string
}

type transportTarget struct {
	transportName string
	target        Target
}

type timezoneTargetGroup struct {
	zone    *time.Location
	targets []transportTarget
}

type calendarReminderKey struct {
	eventID      string
	recurrenceID string
	dueAt        string
}

type pendingCalendarReminder struct {
	key     calendarReminderKey
	target  webpush.NotificationTarget
	targets map[targetKey]struct{}
}

type taskReminderKey struct {
	taskID string
	dueAt  string
}

type pendingTaskReminder struct {
	key         taskReminderKey
	taskVersion int64
	target      webpush.NotificationTarget
	targets     map[targetKey]struct{}
}

func (c *Coordinator) runPollCalendarRemindersJob(ctx context.Context, _ jobs.RunContext) error {
	_, err := c.PollCalendarReminders(ctx)
	return err
}

func (c *Coordinator) runPollTaskRemindersJob(ctx context.Context, _ jobs.RunContext) error {
	_, err := c.PollTaskReminders(ctx)
	return err
}

// PollCalendarReminders scans Workspaces with active targets on ANY enabled
// transport (Web Push or Mobile Push) and Calendar notifications enabled,
// groups browser and mobile device timezones together, records each newly due
// reminder once in SQLite, allocates one shared random reference & collapse_id,
// and enqueues zero-content delivery jobs atomically across all eligible
// transports.
func (c *Coordinator) PollCalendarReminders(ctx context.Context) (int, error) {
	if !c.Enabled() || c.prefsFn == nil {
		return 0, nil
	}
	return c.pollWorkspaces(
		ctx,
		"calendar",
		CalendarReminderLookback,
		c.pollWorkspaceCalendarReminders,
		c.pruneExpiredCalendarReminderPushes,
	)
}

// PollTaskReminders scans Workspaces with active targets on ANY enabled
// transport (Web Push or Mobile Push) and Task notifications enabled, groups
// browser and mobile device timezones together, records each newly due
// reminder once in SQLite, allocates one shared random reference & collapse_id,
// and enqueues zero-content delivery jobs atomically across all eligible
// transports.
func (c *Coordinator) PollTaskReminders(ctx context.Context) (int, error) {
	if !c.Enabled() || c.prefsFn == nil || !c.taskReminderPushesEnabled {
		return 0, nil
	}
	return c.pollWorkspaces(
		ctx,
		"task",
		TaskReminderLookback,
		c.pollWorkspaceTaskReminders,
		c.pruneExpiredTaskReminderPushes,
	)
}

func (c *Coordinator) pollWorkspaces(
	ctx context.Context,
	label string,
	lookback time.Duration,
	pollFn func(ctx context.Context, workspaceID string, from, now time.Time) (int, error),
	pruneFn func(ctx context.Context, now time.Time) error,
) (int, error) {
	now := c.clock.Now().UTC()
	from := now.Add(-lookback)

	workspaces, err := c.listTargetWorkspaces(ctx)
	if err != nil {
		return 0, err
	}

	totalEnqueued := 0
	for _, wsID := range workspaces {
		if ctx.Err() != nil {
			return totalEnqueued, ctx.Err()
		}
		n, err := pollFn(ctx, wsID, from, now)
		if err != nil {
			if ctx.Err() != nil {
				return totalEnqueued, ctx.Err()
			}
			c.logger.WarnContext(ctx, "pushcoord: "+label+" reminder poll failed for workspace",
				"workspace_id", wsID, "error", err)
			continue
		}
		totalEnqueued += n
	}

	if pruneFn != nil {
		if err := pruneFn(ctx, now); err != nil && ctx.Err() == nil {
			c.logger.WarnContext(ctx, "pushcoord: prune expired "+label+" reminder pushes failed", "error", err)
		}
	}
	return totalEnqueued, nil
}

func (c *Coordinator) listTargetWorkspaces(ctx context.Context) ([]string, error) {
	enabled := c.enabledTransports()
	if len(enabled) == 0 {
		return nil, nil
	}
	seen := make(map[string]struct{})
	workspaces := make([]string, 0)
	for _, t := range enabled {
		list, err := t.ListWorkspacesWithTargets(ctx)
		if err != nil {
			return nil, fmt.Errorf("pushcoord: list workspaces with %s targets: %w", t.Name(), err)
		}
		for _, wsID := range list {
			if wsID == "" {
				continue
			}
			if _, ok := seen[wsID]; ok {
				continue
			}
			seen[wsID] = struct{}{}
			workspaces = append(workspaces, wsID)
		}
	}
	slices.Sort(workspaces)
	return workspaces, nil
}

func (c *Coordinator) listWorkspaceEnabledTargets(ctx context.Context, q *sqlcgen.Queries, workspaceID string) ([]transportTarget, error) {
	enabled := c.enabledTransports()
	if len(enabled) == 0 {
		return nil, nil
	}
	var all []transportTarget
	for _, t := range enabled {
		targets, err := t.ListTargetsTx(ctx, q, workspaceID)
		if err != nil {
			return nil, fmt.Errorf("list active %s targets: %w", t.Name(), err)
		}
		for _, tgt := range targets {
			all = append(all, transportTarget{
				transportName: t.Name(),
				target:        tgt,
			})
		}
	}
	sortTransportTargetsNewestFirst(all)
	return all, nil
}

func (c *Coordinator) pollWorkspaceCalendarReminders(ctx context.Context, workspaceID string, from, now time.Time) (int, error) {
	prefs, err := c.prefsFn(ctx, workspaceID)
	if err != nil {
		return 0, fmt.Errorf("load preferences: %w", err)
	}
	if !prefs.CalendarNotifications {
		return 0, nil
	}

	targets, err := c.listWorkspaceEnabledTargets(ctx, c.store.Queries(), workspaceID)
	if err != nil {
		return 0, err
	}
	if len(targets) == 0 {
		return 0, nil
	}

	groups := groupTargetsByZone(prefs.Timezone, targets)
	fromStr := db.FormatTime(from)
	nowStr := db.FormatTime(now)
	sentRows, err := c.store.Queries().ListCalendarReminderPushesInWindow(ctx, sqlcgen.ListCalendarReminderPushesInWindowParams{
		WorkspaceID:  workspaceID,
		FromDueAt:    fromStr,
		ThroughDueAt: nowStr,
	})
	if err != nil {
		return 0, fmt.Errorf("list sent calendar reminders: %w", err)
	}
	sent := make(map[calendarReminderKey]struct{}, len(sentRows))
	for _, row := range sentRows {
		sent[calendarReminderKey{
			eventID:      row.EventID,
			recurrenceID: row.RecurrenceID,
			dueAt:        row.DueAt,
		}] = struct{}{}
	}

	byKey := make(map[calendarReminderKey]*pendingCalendarReminder)
	for _, group := range groups {
		window := calendar.ReminderWindow{
			From:    from,
			Through: now,
			Zone:    group.zone,
		}
		dueList, err := calendar.ListWorkspaceDueReminders(ctx, c.store.Queries(), workspaceID, window)
		if err != nil {
			return 0, fmt.Errorf("list due reminders: %w", err)
		}
		if len(dueList) == 0 {
			continue
		}
		for _, item := range dueList {
			for _, at := range item.DueAt {
				dueAtStr := db.FormatTime(at)
				key := calendarReminderKey{
					eventID:      item.EventID,
					recurrenceID: item.RecurrenceID,
					dueAt:        dueAtStr,
				}
				if _, alreadySent := sent[key]; alreadySent {
					continue
				}
				target := webpush.NotificationTarget{
					EventType:  webpush.EventTypeCalendarReminder,
					ResourceID: item.EventID,
					Occurrence: item.RecurrenceID,
				}
				if err := target.Validate(); err != nil {
					continue
				}
				var groupEligible []targetKey
				for _, tt := range group.targets {
					if dueAtStr >= tt.target.CreatedAt {
						groupEligible = append(groupEligible, targetKey{
							transportName: tt.transportName,
							targetID:      tt.target.ID,
						})
					}
				}
				if len(groupEligible) == 0 {
					continue
				}
				entry, ok := byKey[key]
				if !ok {
					entry = &pendingCalendarReminder{
						key:     key,
						target:  target,
						targets: make(map[targetKey]struct{}, len(groupEligible)),
					}
					byKey[key] = entry
				}
				for _, tk := range groupEligible {
					entry.targets[tk] = struct{}{}
				}
			}
		}
	}
	if len(byKey) == 0 {
		return 0, nil
	}

	pending := make([]pendingCalendarReminder, 0, len(byKey))
	for _, entry := range byKey {
		pending = append(pending, *entry)
	}
	slices.SortFunc(pending, func(a, b pendingCalendarReminder) int {
		if c := strings.Compare(a.key.dueAt, b.key.dueAt); c != 0 {
			return c
		}
		if c := strings.Compare(a.key.eventID, b.key.eventID); c != 0 {
			return c
		}
		return strings.Compare(a.key.recurrenceID, b.key.recurrenceID)
	})

	enqueued := 0
	err = c.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		enabled := c.enabledTransports()
		if len(enabled) == 0 {
			return nil
		}
		freshByTransport := make(map[string][]Target, len(enabled))
		totalFresh := 0
		for _, t := range enabled {
			list, err := t.ListTargetsTx(ctx, q, workspaceID)
			if err != nil {
				return fmt.Errorf("list active %s targets: %w", t.Name(), err)
			}
			freshByTransport[t.Name()] = list
			totalFresh += len(list)
		}
		if totalFresh == 0 {
			return nil
		}

		for _, item := range pending {
			batches := make([]pendingTransportBatch, 0, len(enabled))
			userID := ""
			for _, t := range enabled {
				var ids []string
				for _, tgt := range freshByTransport[t.Name()] {
					if _, ok := item.targets[targetKey{t.Name(), tgt.ID}]; ok && item.key.dueAt >= tgt.CreatedAt {
						ids = append(ids, tgt.ID)
						if userID == "" && tgt.UserID != "" {
							userID = tgt.UserID
						}
					}
				}
				if len(ids) > 0 {
					batches = append(batches, pendingTransportBatch{
						transport: t,
						targetIDs: ids,
					})
				}
			}
			if len(batches) == 0 {
				continue
			}
			inserted, err := q.RecordCalendarReminderPush(ctx, sqlcgen.RecordCalendarReminderPushParams{
				WorkspaceID:  workspaceID,
				EventID:      item.key.eventID,
				RecurrenceID: item.key.recurrenceID,
				DueAt:        item.key.dueAt,
				SentAt:       nowStr,
			})
			if err != nil {
				return fmt.Errorf("record calendar reminder push: %w", err)
			}
			if inserted == 0 {
				continue
			}
			sent[item.key] = struct{}{}
			ref, priorResolved, err := webpush.AllocateNotificationRefWithResolvedTx(ctx, q, now, workspaceID, userID, item.target)
			if err != nil {
				return fmt.Errorf("allocate calendar reminder push ref: %w", err)
			}
			if len(priorResolved) > 0 {
				if err := c.dispatchResolvedRefsTx(ctx, q, workspaceID, now, resolvedFromWebPush(priorResolved, now)); err != nil {
					return fmt.Errorf("dispatch rotated calendar dismissal: %w", err)
				}
			}
			dedupeKey := fmt.Sprintf("cal:%s:%s:%s", item.key.eventID, item.key.recurrenceID, item.key.dueAt)
			for _, b := range batches {
				n, err := b.transport.EnqueueTx(ctx, q, EnqueueInput{
					WorkspaceID: workspaceID,
					Ref:         ref,
					TargetIDs:   b.targetIDs,
					DedupeKey:   dedupeKey,
				})
				if err != nil {
					return fmt.Errorf("enqueue %s calendar reminder push: %w", b.transport.Name(), err)
				}
				enqueued += n
			}
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return enqueued, nil
}

func (c *Coordinator) pollWorkspaceTaskReminders(ctx context.Context, workspaceID string, from, now time.Time) (int, error) {
	prefs, err := c.prefsFn(ctx, workspaceID)
	if err != nil {
		return 0, fmt.Errorf("load preferences: %w", err)
	}
	if !prefs.TasksNotifications {
		return 0, nil
	}

	targets, err := c.listWorkspaceEnabledTargets(ctx, c.store.Queries(), workspaceID)
	if err != nil {
		return 0, err
	}
	if len(targets) == 0 {
		return 0, nil
	}

	groups := groupTargetsByZone(prefs.Timezone, targets)
	fromStr := db.FormatTime(from)
	nowStr := db.FormatTime(now)
	sentRows, err := c.store.Queries().ListTaskReminderPushesInWindow(ctx, sqlcgen.ListTaskReminderPushesInWindowParams{
		WorkspaceID:  workspaceID,
		FromDueAt:    fromStr,
		ThroughDueAt: nowStr,
	})
	if err != nil {
		return 0, fmt.Errorf("list sent task reminders: %w", err)
	}
	sent := make(map[taskReminderKey]struct{}, len(sentRows))
	for _, row := range sentRows {
		sent[taskReminderKey{
			taskID: row.TaskID,
			dueAt:  row.DueAt,
		}] = struct{}{}
	}

	byKey := make(map[taskReminderKey]*pendingTaskReminder)
	for _, group := range groups {
		window := tasks.ReminderWindow{
			From:             from,
			Through:          now,
			Zone:             group.zone,
			DateReminderTime: prefs.TasksDateReminderTime,
		}
		dueList, err := tasks.ListWorkspaceDueReminders(ctx, c.store.Queries(), workspaceID, window)
		if err != nil {
			return 0, fmt.Errorf("list due task reminders: %w", err)
		}
		if len(dueList) == 0 {
			continue
		}
		for _, item := range dueList {
			dueAtStr := db.FormatTime(item.DueAt)
			key := taskReminderKey{
				taskID: item.TaskID,
				dueAt:  dueAtStr,
			}
			if _, alreadySent := sent[key]; alreadySent {
				continue
			}
			target := webpush.NotificationTarget{
				EventType:  webpush.EventTypeTaskReminder,
				ResourceID: item.TaskID,
			}
			if err := target.Validate(); err != nil {
				continue
			}
			var groupEligible []targetKey
			for _, tt := range group.targets {
				if dueAtStr >= tt.target.CreatedAt {
					groupEligible = append(groupEligible, targetKey{
						transportName: tt.transportName,
						targetID:      tt.target.ID,
					})
				}
			}
			if len(groupEligible) == 0 {
				continue
			}
			entry, ok := byKey[key]
			if !ok {
				entry = &pendingTaskReminder{
					key:         key,
					taskVersion: item.TaskVersion,
					target:      target,
					targets:     make(map[targetKey]struct{}, len(groupEligible)),
				}
				byKey[key] = entry
			}
			for _, tk := range groupEligible {
				entry.targets[tk] = struct{}{}
			}
		}
	}
	if len(byKey) == 0 {
		return 0, nil
	}

	pending := make([]pendingTaskReminder, 0, len(byKey))
	for _, entry := range byKey {
		pending = append(pending, *entry)
	}
	slices.SortFunc(pending, func(a, b pendingTaskReminder) int {
		if c := strings.Compare(a.key.dueAt, b.key.dueAt); c != 0 {
			return c
		}
		return strings.Compare(a.key.taskID, b.key.taskID)
	})

	enqueued := 0
	err = c.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		enabled := c.enabledTransports()
		if len(enabled) == 0 {
			return nil
		}
		freshByTransport := make(map[string][]Target, len(enabled))
		totalFresh := 0
		for _, t := range enabled {
			list, err := t.ListTargetsTx(ctx, q, workspaceID)
			if err != nil {
				return fmt.Errorf("list active %s targets: %w", t.Name(), err)
			}
			freshByTransport[t.Name()] = list
			totalFresh += len(list)
		}
		if totalFresh == 0 {
			return nil
		}

		for _, item := range pending {
			batches := make([]pendingTransportBatch, 0, len(enabled))
			userID := ""
			for _, t := range enabled {
				var ids []string
				for _, tgt := range freshByTransport[t.Name()] {
					if _, ok := item.targets[targetKey{t.Name(), tgt.ID}]; ok && item.key.dueAt >= tgt.CreatedAt {
						ids = append(ids, tgt.ID)
						if userID == "" && tgt.UserID != "" {
							userID = tgt.UserID
						}
					}
				}
				if len(ids) > 0 {
					batches = append(batches, pendingTransportBatch{
						transport: t,
						targetIDs: ids,
					})
				}
			}
			if len(batches) == 0 {
				continue
			}
			inserted, err := q.RecordTaskReminderPush(ctx, sqlcgen.RecordTaskReminderPushParams{
				WorkspaceID: workspaceID,
				TaskID:      item.key.taskID,
				DueAt:       item.key.dueAt,
				SentAt:      nowStr,
				TaskVersion: item.taskVersion,
			})
			if err != nil {
				return fmt.Errorf("record task reminder push: %w", err)
			}
			if inserted == 0 {
				continue
			}
			sent[item.key] = struct{}{}
			ref, priorResolved, err := webpush.AllocateNotificationRefWithResolvedTx(ctx, q, now, workspaceID, userID, item.target)
			if err != nil {
				return fmt.Errorf("allocate task reminder push ref: %w", err)
			}
			if len(priorResolved) > 0 {
				if err := c.dispatchResolvedRefsTx(ctx, q, workspaceID, now, resolvedFromWebPush(priorResolved, now)); err != nil {
					return fmt.Errorf("dispatch rotated task dismissal: %w", err)
				}
			}
			dedupeKey := fmt.Sprintf("tsk:%s:%s", item.key.taskID, item.key.dueAt)
			for _, b := range batches {
				n, err := b.transport.EnqueueTx(ctx, q, EnqueueInput{
					WorkspaceID: workspaceID,
					Ref:         ref,
					TargetIDs:   b.targetIDs,
					DedupeKey:   dedupeKey,
				})
				if err != nil {
					return fmt.Errorf("enqueue %s task reminder push: %w", b.transport.Name(), err)
				}
				enqueued += n
			}
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return enqueued, nil
}

// groupTargetsByZone maps every active target (browser or mobile device) to
// its effective IANA time zone: an explicit Workspace calendar_timezone
// preference always wins; when left on the default empty value, each device
// uses its own recorded IANA time zone (falling back to the newest device's
// zone across all transports, or UTC if none has been recorded yet).
func groupTargetsByZone(prefTimezone string, targets []transportTarget) []timezoneTargetGroup {
	trimmedPref := strings.TrimSpace(prefTimezone)
	if trimmedPref != "" {
		return []timezoneTargetGroup{{
			zone:    calendar.ResolveReminderZone(trimmedPref),
			targets: targets,
		}}
	}

	fallbackZone := ""
	for _, tt := range targets {
		if tz := NormalizeTimezone(tt.target.Timezone); tz != "" {
			fallbackZone = tz
			break
		}
	}

	byZone := make(map[string]*timezoneTargetGroup, 1)
	order := make([]string, 0, 1)
	for _, tt := range targets {
		tzName := NormalizeTimezone(tt.target.Timezone)
		if tzName == "" {
			tzName = fallbackZone
		}
		loc := calendar.ResolveReminderZone(tzName)
		key := loc.String()
		g, ok := byZone[key]
		if !ok {
			g = &timezoneTargetGroup{zone: loc}
			byZone[key] = g
			order = append(order, key)
		}
		g.targets = append(g.targets, tt)
	}
	out := make([]timezoneTargetGroup, 0, len(order))
	for _, key := range order {
		out = append(out, *byZone[key])
	}
	return out
}

// NormalizeTimezone validates an IANA timezone name (rejecting empty, "Local",
// overly long, or unknown timezone strings).
func NormalizeTimezone(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "Local" || len(trimmed) > 128 {
		return ""
	}
	if _, err := time.LoadLocation(trimmed); err != nil {
		return ""
	}
	return trimmed
}

func (c *Coordinator) pruneExpiredCalendarReminderPushes(ctx context.Context, now time.Time) error {
	cutoffStr := db.FormatTime(now.Add(-CalendarReminderPushRetention))
	hasExpired, err := c.store.Queries().HasExpiredCalendarReminderPushes(ctx, cutoffStr)
	if err != nil || !hasExpired {
		return err
	}
	return c.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.PruneExpiredCalendarReminderPushes(ctx, cutoffStr)
		return err
	})
}

func (c *Coordinator) pruneExpiredTaskReminderPushes(ctx context.Context, now time.Time) error {
	cutoffStr := db.FormatTime(now.Add(-TaskReminderPushRetention))
	hasExpired, err := c.store.Queries().HasExpiredTaskReminderPushes(ctx, cutoffStr)
	if err != nil || !hasExpired {
		return err
	}
	return c.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.PruneExpiredTaskReminderPushes(ctx, cutoffStr)
		return err
	})
}

func detectTableExists(ctx context.Context, store *db.Store, logger *slog.Logger, name string) bool {
	if store == nil || store.Reader() == nil {
		return false
	}
	var found string
	err := store.Reader().QueryRowContext(ctx,
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
		name,
	).Scan(&found)
	if err != nil {
		if logger != nil {
			if errors.Is(err, sql.ErrNoRows) {
				logger.InfoContext(ctx, "pushcoord: task reminder table not present; task reminder poller disabled until migrated", "table", name)
			} else {
				logger.WarnContext(ctx, "pushcoord: failed to check task reminder table; task reminder poller disabled", "table", name, "error", err)
			}
		}
		return false
	}
	return found == name
}
