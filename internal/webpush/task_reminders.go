package webpush

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

const (
	JobKindPollTaskReminders = "webpush.poll_task_reminders"

	// TaskReminderPollInterval controls how often the Instance scans for due
	// Task reminders to push to signed-up browsers.
	TaskReminderPollInterval = 30 * time.Second

	// TaskReminderLookback is the rolling window scanned on each tick so
	// brief restarts or delayed ticks still deliver reminders due moments ago,
	// while task_reminder_pushes guarantees each due reminder fires once.
	TaskReminderLookback = 15 * time.Minute

	// TaskReminderPushRetention keeps sent reminder records well beyond
	// TaskReminderLookback before pruning them so table growth stays bounded.
	TaskReminderPushRetention = 24 * time.Hour
)

// TaskReminderPreferences supplies the Workspace settings needed to evaluate
// and gate Task reminder Web Push notifications.
type TaskReminderPreferences struct {
	DesktopNotifications bool
	Timezone             string
	DateReminderTime     string
}

type taskReminderPushKey struct {
	taskID string
	dueAt  string
}

type pendingTaskReminder struct {
	key         taskReminderPushKey
	taskVersion int64
	target      NotificationTarget
	subIDs      map[string]struct{}
}

func (s *Service) runPollTaskRemindersJob(ctx context.Context, _ jobs.RunContext) error {
	_, err := s.PollTaskReminders(ctx)
	return err
}

// PollTaskReminders scans Workspaces with active Web Push subscriptions and
// Task desktop notifications enabled, records each newly due reminder once in
// SQLite, and enqueues zero-content Web Push delivery jobs atomically. It also
// prunes expired reminder send records older than TaskReminderPushRetention.
func (s *Service) PollTaskReminders(ctx context.Context) (int, error) {
	if !s.Enabled() || s.jobs == nil || s.tasksPrefsFn == nil || !s.taskReminderPushesEnabled {
		return 0, nil
	}
	return s.pollWorkspaces(
		ctx,
		"task",
		TaskReminderLookback,
		s.pollWorkspaceTaskReminders,
		s.pruneExpiredTaskReminderPushes,
	)
}

func (s *Service) pollWorkspaceTaskReminders(ctx context.Context, workspaceID string, from, now time.Time) (int, error) {
	prefs, err := s.tasksPrefsFn(ctx, workspaceID)
	if err != nil {
		return 0, fmt.Errorf("load preferences: %w", err)
	}
	if !prefs.DesktopNotifications {
		return 0, nil
	}

	subs, err := s.store.Queries().ListActivePushSubscriptionsByWorkspace(ctx, workspaceID)
	if err != nil {
		return 0, fmt.Errorf("list active subscriptions: %w", err)
	}
	if len(subs) == 0 {
		return 0, nil
	}

	groups := groupSubscriptionsByZone(prefs.Timezone, subs)
	fromStr := db.FormatTime(from)
	nowStr := db.FormatTime(now)
	sentRows, err := s.store.Queries().ListTaskReminderPushesInWindow(ctx, sqlcgen.ListTaskReminderPushesInWindowParams{
		WorkspaceID:  workspaceID,
		FromDueAt:    fromStr,
		ThroughDueAt: nowStr,
	})
	if err != nil {
		return 0, fmt.Errorf("list sent task reminders: %w", err)
	}
	sent := make(map[taskReminderPushKey]struct{}, len(sentRows))
	for _, row := range sentRows {
		sent[taskReminderPushKey{
			taskID: row.TaskID,
			dueAt:  row.DueAt,
		}] = struct{}{}
	}

	byKey := make(map[taskReminderPushKey]*pendingTaskReminder)
	for _, group := range groups {
		window := tasks.ReminderWindow{
			From:             from,
			Through:          now,
			Zone:             group.zone,
			DateReminderTime: prefs.DateReminderTime,
		}
		dueList, err := tasks.ListWorkspaceDueReminders(ctx, s.store.Queries(), workspaceID, window)
		if err != nil {
			return 0, fmt.Errorf("list due task reminders: %w", err)
		}
		if len(dueList) == 0 {
			continue
		}
		for _, item := range dueList {
			dueAtStr := db.FormatTime(item.DueAt)
			key := taskReminderPushKey{
				taskID: item.TaskID,
				dueAt:  dueAtStr,
			}
			if _, alreadySent := sent[key]; alreadySent {
				continue
			}
			target := NotificationTarget{
				EventType:  EventTypeTaskReminder,
				ResourceID: item.TaskID,
			}
			if err := target.Validate(); err != nil {
				continue
			}
			// Only consider subscriptions in this group that existed when the
			// reminder became due, so signing up a fresh browser never replays
			// reminders missed in the preceding 15-minute lookback window.
			var groupEligible []string
			for _, sub := range group.subs {
				if dueAtStr >= sub.CreatedAt {
					groupEligible = append(groupEligible, sub.ID)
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
					subIDs:      make(map[string]struct{}, len(groupEligible)),
				}
				byKey[key] = entry
			}
			for _, subID := range groupEligible {
				entry.subIDs[subID] = struct{}{}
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
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if !s.Enabled() {
			return nil
		}
		freshSubs, err := q.ListActivePushSubscriptionsByWorkspace(ctx, workspaceID)
		if err != nil {
			return fmt.Errorf("list active subscriptions: %w", err)
		}
		if len(freshSubs) == 0 {
			return nil
		}
		for _, item := range pending {
			eligible := make([]sqlcgen.PushSubscription, 0, len(item.subIDs))
			for _, sub := range freshSubs {
				if _, ok := item.subIDs[sub.ID]; ok && item.key.dueAt >= sub.CreatedAt {
					eligible = append(eligible, sub)
				}
			}
			if len(eligible) == 0 {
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
			ref, err := AllocateNotificationRefTx(ctx, q, now, workspaceID, eligible[0].UserID, item.target)
			if err != nil {
				return fmt.Errorf("allocate task reminder push ref: %w", err)
			}
			payload := ref.Payload()
			for _, sub := range eligible {
				raw, err := json.Marshal(deliverJobPayload{
					SubscriptionID: sub.ID,
					Payload:        payload,
				})
				if err != nil {
					return fmt.Errorf("marshal deliver job payload: %w", err)
				}
				jobDedupe := fmt.Sprintf("webpush:%s:tsk:%s:%s", sub.ID, item.key.taskID, item.key.dueAt)
				if _, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
					WorkspaceID: workspaceID,
					Pool:        jobs.PoolIO,
					Kind:        JobKindDeliverPush,
					DedupeKey:   jobDedupe,
					Payload:     raw,
					MaxAttempts: defaultMaxAttempts,
				}); err != nil {
					return fmt.Errorf("enqueue task reminder push: %w", err)
				}
				enqueued++
			}
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return enqueued, nil
}

func (s *Service) pruneExpiredTaskReminderPushes(ctx context.Context, now time.Time) error {
	cutoffStr := db.FormatTime(now.Add(-TaskReminderPushRetention))
	hasExpired, err := s.store.Queries().HasExpiredTaskReminderPushes(ctx, cutoffStr)
	if err != nil || !hasExpired {
		return err
	}
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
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
				logger.InfoContext(ctx, "webpush: task reminder table not present; task reminder poller disabled until migrated", "table", name)
			} else {
				logger.WarnContext(ctx, "webpush: failed to check task reminder table; task reminder poller disabled", "table", name, "error", err)
			}
		}
		return false
	}
	return found == name
}
