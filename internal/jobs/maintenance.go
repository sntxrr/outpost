package jobs

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/virtualdav"
)

const (
	// KindPruneWorkspaceChanges prunes workspace_changes past the configured
	// retention window (default 30d) while advancing pruned_before_seq atomically.
	KindPruneWorkspaceChanges = "maintenance.prune_workspace_changes"
	// KindPruneIdempotencyKeys prunes expired 24h idempotency_keys records.
	KindPruneIdempotencyKeys = "maintenance.prune_idempotency_keys"
	// KindPruneAuditLogs prunes audit_logs past the configured retention window (default 90d).
	KindPruneAuditLogs = "maintenance.prune_audit_logs"
	// KindPruneJobs prunes succeeded jobs 30 days after they finished and cleared
	// failed jobs 30 days after they were cleared, skipping jobs still referenced
	// by other records.
	KindPruneJobs = "maintenance.prune_jobs"
	// KindAutoArchiveTasks archives non-recurring tasks completed in Done longer
	// than each User's tasks_auto_archive preference (1w, 2w default, 1m, never).
	KindAutoArchiveTasks = "maintenance.auto_archive_tasks"
	// KindPurgeTrashedTasks permanently deletes trashed tasks at or past the
	// 30-day retention cutoff (deleted_at <= cutoff), cleaning tasks_fts via
	// ON DELETE CASCADE triggers.
	KindPurgeTrashedTasks = "maintenance.purge_trashed_tasks"
	// KindPurgeTrashedCalendarEvents permanently deletes trashed Calendar events
	// older than 30 days, cleaning calendar_trash_fts via AFTER DELETE triggers.
	KindPurgeTrashedCalendarEvents = "maintenance.purge_trashed_calendar_events"
	// KindPurgeTrashedContacts permanently deletes trashed Contacts older than
	// 30 days, cleaning contact_trash_fts via AFTER DELETE triggers.
	KindPurgeTrashedContacts = "maintenance.purge_trashed_contacts"
	// KindPruneNotificationDismissals prunes notification_dismissals older than 90 days.
	KindPruneNotificationDismissals = "maintenance.prune_notification_dismissals"
	// KindPruneMailRuleRuns prunes mail_rule_runs older than 30 days.
	KindPruneMailRuleRuns = "maintenance.prune_mail_rule_runs"
	// KindPrunePushNotificationRefs prunes both resolved push_notification_refs
	// older than 30 days post-resolution and unresolved rows older than 30 days
	// from creation.
	KindPrunePushNotificationRefs = "maintenance.prune_push_notification_refs"

	DailyPruningInterval               = 24 * time.Hour
	JobRetentionDays                   = 30
	JobRetentionWindow                 = JobRetentionDays * 24 * time.Hour
	TaskTrashRetentionDays             = 30
	TaskTrashRetentionWindow           = TaskTrashRetentionDays * 24 * time.Hour
	CalendarTrashRetentionDays         = 30
	CalendarTrashRetentionWindow       = CalendarTrashRetentionDays * 24 * time.Hour
	ContactTrashRetentionDays          = 30
	ContactTrashRetentionWindow        = ContactTrashRetentionDays * 24 * time.Hour
	NotificationDismissalRetentionDays = 90
	NotificationDismissalRetention     = NotificationDismissalRetentionDays * 24 * time.Hour
	MailRuleRunRetentionDays           = 30
	MailRuleRunRetention               = MailRuleRunRetentionDays * 24 * time.Hour
	PushNotificationRefRetentionDays   = 30
	PushNotificationRefRetention       = PushNotificationRefRetentionDays * 24 * time.Hour
)

// SetTaskDAVSyncHook registers a transactional callback used by maintenance
// jobs (such as trash purge detaching non-expired subtasks) to reconcile
// individual task IDs in virtual_dav_changes without resetting sync tokens.
func (m *Manager) SetTaskDAVSyncHook(fn func(ctx context.Context, q *sqlcgen.Queries, workspaceID string, taskIDs ...string) error) {
	m.mu.Lock()
	m.onTasksDAVSyncTx = fn
	m.mu.Unlock()
}

func (m *Manager) taskDAVSyncHook() func(ctx context.Context, q *sqlcgen.Queries, workspaceID string, taskIDs ...string) error {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.onTasksDAVSyncTx
}

// RegisterMaintenanceJobs registers and schedules the real daily pruning jobs
// for workspace_changes, idempotency_keys, audit_logs, and jobs on PoolMaintenance.
func RegisterMaintenanceJobs(
	mgr *Manager,
	store *db.Store,
	syncSvc *wsync.Service,
	clk clock.Clock,
	cfgFn func() *config.Config,
	logger *slog.Logger,
) error {
	if logger == nil {
		logger = slog.Default()
	}

	if err := mgr.Register(KindPruneWorkspaceChanges, PoolMaintenance, func(ctx context.Context, _ RunContext) error {
		retentionDays := 30
		if cfgFn != nil {
			if cfg := cfgFn(); cfg != nil && cfg.SyncChangeLogRetentionDays > 0 {
				retentionDays = cfg.SyncChangeLogRetentionDays
			}
		}
		cutoff := clk.Now().UTC().Add(-time.Duration(retentionDays) * 24 * time.Hour)
		pruned, err := syncSvc.PruneBefore(ctx, cutoff)
		if err != nil {
			return fmt.Errorf("prune workspace_changes: %w", err)
		}
		if pruned > 0 {
			logger.InfoContext(ctx, "pruned expired workspace_changes", "deleted", pruned, "retention_days", retentionDays)
		}
		return nil
	}); err != nil {
		return err
	}

	if err := mgr.Register(KindPruneIdempotencyKeys, PoolMaintenance, func(ctx context.Context, _ RunContext) error {
		nowStr := clk.Now().UTC().Format(TimestampFormat)
		pruned, err := store.WriteQueries().DeleteExpiredIdempotencyKeys(ctx, nowStr)
		if err != nil {
			return fmt.Errorf("prune idempotency_keys: %w", err)
		}
		if pruned > 0 {
			logger.InfoContext(ctx, "pruned expired idempotency_keys", "deleted", pruned)
		}
		return nil
	}); err != nil {
		return err
	}

	if err := mgr.Register(KindPruneAuditLogs, PoolMaintenance, func(ctx context.Context, _ RunContext) error {
		retentionDays := 90
		if cfgFn != nil {
			if cfg := cfgFn(); cfg != nil && cfg.AuditRetentionDays > 0 {
				retentionDays = cfg.AuditRetentionDays
			}
		}
		cutoffStr := clk.Now().UTC().Add(-time.Duration(retentionDays) * 24 * time.Hour).Format(TimestampFormat)
		pruned, err := store.WriteQueries().DeleteAuditLogsBefore(ctx, cutoffStr)
		if err != nil {
			return fmt.Errorf("prune audit_logs: %w", err)
		}
		if pruned > 0 {
			logger.InfoContext(ctx, "pruned expired audit_logs", "deleted", pruned, "retention_days", retentionDays)
		}
		return nil
	}); err != nil {
		return err
	}

	if err := mgr.Register(KindPruneJobs, PoolMaintenance, func(ctx context.Context, _ RunContext) error {
		cutoffStr := clk.Now().UTC().Add(-JobRetentionWindow).Format(TimestampFormat)
		pruned, err := store.WriteQueries().PruneExpiredJobs(ctx, cutoffStr)
		if err != nil {
			return fmt.Errorf("prune jobs: %w", err)
		}
		if pruned > 0 {
			logger.InfoContext(ctx, "pruned expired jobs", "deleted", pruned, "retention_days", JobRetentionDays)
		}
		return nil
	}); err != nil {
		return err
	}

	if err := mgr.Register(KindAutoArchiveTasks, PoolMaintenance, func(ctx context.Context, _ RunContext) error {
		archived, err := runAutoArchiveTasks(ctx, store, syncSvc, clk, logger)
		if err != nil {
			return fmt.Errorf("auto-archive tasks: %w", err)
		}
		if archived > 0 {
			logger.InfoContext(ctx, "auto-archived completed tasks", "archived", archived)
		}
		return nil
	}); err != nil {
		return err
	}

	if err := mgr.Register(KindPurgeTrashedTasks, PoolMaintenance, func(ctx context.Context, _ RunContext) error {
		purged, err := runPurgeTrashedTasks(ctx, store, syncSvc, clk, mgr.taskDAVSyncHook())
		if err != nil {
			return fmt.Errorf("purge trashed tasks: %w", err)
		}
		if purged > 0 {
			logger.InfoContext(ctx, "purged expired trashed tasks", "deleted", purged, "retention_days", TaskTrashRetentionDays)
		}
		return nil
	}); err != nil {
		return err
	}

	if err := mgr.Register(KindPurgeTrashedCalendarEvents, PoolMaintenance, func(ctx context.Context, _ RunContext) error {
		purged, err := runPurgeTrashedCalendarEvents(ctx, store, syncSvc, clk)
		if err != nil {
			return fmt.Errorf("purge trashed calendar events: %w", err)
		}
		if purged > 0 {
			logger.InfoContext(ctx, "purged expired trashed calendar events", "deleted", purged, "retention_days", CalendarTrashRetentionDays)
		}
		return nil
	}); err != nil {
		return err
	}

	if err := mgr.Register(KindPurgeTrashedContacts, PoolMaintenance, func(ctx context.Context, _ RunContext) error {
		purged, err := runPurgeTrashedContacts(ctx, store, syncSvc, clk)
		if err != nil {
			return fmt.Errorf("purge trashed contacts: %w", err)
		}
		if purged > 0 {
			logger.InfoContext(ctx, "purged expired trashed contacts", "deleted", purged, "retention_days", ContactTrashRetentionDays)
		}
		return nil
	}); err != nil {
		return err
	}

	if err := mgr.Register(KindPruneNotificationDismissals, PoolMaintenance, func(ctx context.Context, _ RunContext) error {
		cutoffStr := clk.Now().UTC().Add(-NotificationDismissalRetention).Format(TimestampFormat)
		pruned, err := store.WriteQueries().DeleteNotificationDismissalsBefore(ctx, cutoffStr)
		if err != nil {
			return fmt.Errorf("prune notification_dismissals: %w", err)
		}
		if pruned > 0 {
			logger.InfoContext(ctx, "pruned expired notification_dismissals", "deleted", pruned, "retention_days", NotificationDismissalRetentionDays)
		}
		return nil
	}); err != nil {
		return err
	}

	if err := mgr.Register(KindPruneMailRuleRuns, PoolMaintenance, func(ctx context.Context, _ RunContext) error {
		cutoffStr := clk.Now().UTC().Add(-MailRuleRunRetention).Format(TimestampFormat)
		pruned, err := store.WriteQueries().DeleteMailRuleRunsBefore(ctx, sql.NullString{String: cutoffStr, Valid: true})
		if err != nil {
			return fmt.Errorf("prune mail_rule_runs: %w", err)
		}
		if pruned > 0 {
			logger.InfoContext(ctx, "pruned expired mail_rule_runs", "deleted", pruned, "retention_days", MailRuleRunRetentionDays)
		}
		return nil
	}); err != nil {
		return err
	}

	if err := mgr.Register(KindPrunePushNotificationRefs, PoolMaintenance, func(ctx context.Context, _ RunContext) error {
		cutoffStr := clk.Now().UTC().Add(-PushNotificationRefRetention).Format(TimestampFormat)
		prunedResolved, err := store.WriteQueries().PruneResolvedPushNotificationRefs(ctx, sql.NullString{String: cutoffStr, Valid: true})
		if err != nil {
			return fmt.Errorf("prune resolved push_notification_refs: %w", err)
		}
		prunedUnresolved, err := store.WriteQueries().PruneUnresolvedPushNotificationRefs(ctx, cutoffStr)
		if err != nil {
			return fmt.Errorf("prune unresolved push_notification_refs: %w", err)
		}
		if pruned := prunedResolved + prunedUnresolved; pruned > 0 {
			logger.InfoContext(ctx, "pruned expired push_notification_refs",
				"deleted", pruned,
				"deleted_resolved", prunedResolved,
				"deleted_unresolved", prunedUnresolved,
				"retention_days", PushNotificationRefRetentionDays,
			)
		}
		return nil
	}); err != nil {
		return err
	}

	for _, kind := range []string{
		KindPruneWorkspaceChanges,
		KindPruneIdempotencyKeys,
		KindPruneAuditLogs,
		KindPruneJobs,
		KindAutoArchiveTasks,
		KindPurgeTrashedTasks,
		KindPurgeTrashedCalendarEvents,
		KindPurgeTrashedContacts,
		KindPruneNotificationDismissals,
		KindPruneMailRuleRuns,
		KindPrunePushNotificationRefs,
	} {
		if err := mgr.SchedulePeriodic(PeriodicSpec{
			Kind:        kind,
			Pool:        PoolMaintenance,
			Interval:    DailyPruningInterval,
			DedupeKey:   "daily:" + kind,
			MaxAttempts: 3,
		}); err != nil {
			return err
		}
	}

	return nil
}

func taskAutoArchiveWindow(pref string) (time.Duration, bool) {
	switch strings.ToLower(strings.TrimSpace(pref)) {
	case "never":
		return 0, false
	case "1w":
		return 7 * 24 * time.Hour, true
	case "1m":
		return 30 * 24 * time.Hour, true
	default:
		// Default preference is "2w" (ADR-0028).
		return 14 * 24 * time.Hour, true
	}
}

func taskMaintenanceETag(taskID string, version int64) string {
	return fmt.Sprintf("%q", fmt.Sprintf("%s-%d", taskID, version))
}

func appendTaskMaintenanceChangeTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	clk clock.Clock,
	syncSvc *wsync.Service,
	workspaceID, taskID, parentID, etag string,
	op wsync.Op,
) error {
	ch, err := wsync.AppendChangeTx(ctx, q, clk, wsync.AppendInput{
		WorkspaceID:  workspaceID,
		Pillar:       "tasks",
		ResourceType: "task",
		ResourceID:   taskID,
		ParentID:     parentID,
		Op:           op,
		ETag:         etag,
	})
	if err != nil {
		return err
	}
	if syncSvc != nil {
		db.AfterCommit(ctx, func() { syncSvc.NotifyChange(ch) })
	}
	return nil
}

func runAutoArchiveTasks(
	ctx context.Context,
	store *db.Store,
	syncSvc *wsync.Service,
	clk clock.Clock,
	logger *slog.Logger,
) (int64, error) {
	wsIDs, err := store.Queries().ListWorkspacesWithAutoArchiveCandidates(ctx)
	if err != nil {
		return 0, err
	}
	if len(wsIDs) == 0 {
		return 0, nil
	}

	now := clk.Now().UTC()
	nowStr := db.FormatTime(now)
	var totalArchived int64

	for _, wsID := range wsIDs {
		prefVal := ""
		prefRow, err := store.Queries().GetPreferences(ctx, wsID)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return totalArchived, err
		}
		if err == nil && strings.TrimSpace(prefRow.Document) != "" {
			var doc struct {
				TasksAutoArchive string `json:"tasks_auto_archive"`
			}
			if jErr := json.Unmarshal([]byte(prefRow.Document), &doc); jErr != nil {
				logger.WarnContext(ctx, "invalid user_preferences JSON; using default tasks_auto_archive", "workspace_id", wsID)
			} else {
				prefVal = doc.TasksAutoArchive
			}
		}

		window, enabled := taskAutoArchiveWindow(prefVal)
		if !enabled {
			continue
		}
		cutoffStr := db.FormatTime(now.Add(-window))

		var wsArchived int64
		if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			parents, err := q.AutoArchiveDoneTasksBefore(ctx, sqlcgen.AutoArchiveDoneTasksBeforeParams{
				ArchivedAt:  sql.NullString{String: nowStr, Valid: true},
				UpdatedAt:   nowStr,
				WorkspaceID: wsID,
				Cutoff:      sql.NullString{String: cutoffStr, Valid: true},
			})
			if err != nil {
				return err
			}
			for _, p := range parents {
				wsArchived++
				if _, err := virtualdav.MarkDeletedTx(ctx, q, wsID, virtualdav.KindTasks, virtualdav.MemberName(p.ID), nowStr); err != nil {
					return err
				}
				if err := appendTaskMaintenanceChangeTx(ctx, q, clk, syncSvc, wsID, p.ID, p.ParentID.String, taskMaintenanceETag(p.ID, p.Version), wsync.OpUpsert); err != nil {
					return err
				}
				subs, err := q.ArchiveSubtasksByParent(ctx, sqlcgen.ArchiveSubtasksByParentParams{
					ArchivedAt:  sql.NullString{String: nowStr, Valid: true},
					UpdatedAt:   nowStr,
					WorkspaceID: wsID,
					ParentID:    sql.NullString{String: p.ID, Valid: true},
				})
				if err != nil {
					return err
				}
				for _, sub := range subs {
					wsArchived++
					if _, err := virtualdav.MarkDeletedTx(ctx, q, wsID, virtualdav.KindTasks, virtualdav.MemberName(sub.ID), nowStr); err != nil {
						return err
					}
					if err := appendTaskMaintenanceChangeTx(ctx, q, clk, syncSvc, wsID, sub.ID, sub.ParentID.String, taskMaintenanceETag(sub.ID, sub.Version), wsync.OpUpsert); err != nil {
						return err
					}
				}
			}
			return nil
		}); err != nil {
			return totalArchived, err
		}
		totalArchived += wsArchived
	}

	return totalArchived, nil
}

func runPurgeTrashedTasks(
	ctx context.Context,
	store *db.Store,
	syncSvc *wsync.Service,
	clk clock.Clock,
	syncTasksDAVTx func(ctx context.Context, q *sqlcgen.Queries, workspaceID string, taskIDs ...string) error,
) (int64, error) {
	now := clk.Now().UTC()
	nowStr := db.FormatTime(now)
	cutoff := sql.NullString{String: db.FormatTime(now.Add(-TaskTrashRetentionWindow)), Valid: true}

	var purged int64
	err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		expired, err := q.ListExpiredTrashedTasks(ctx, cutoff)
		if err != nil {
			return err
		}
		if len(expired) == 0 {
			return nil
		}
		detached, err := q.DetachNonExpiredChildrenOfExpiredParents(ctx, sqlcgen.DetachNonExpiredChildrenOfExpiredParentsParams{
			UpdatedAt: nowStr,
			Cutoff:    cutoff,
		})
		if err != nil {
			return err
		}
		detachedByWorkspace := make(map[string][]string)
		for _, d := range detached {
			detachedByWorkspace[d.WorkspaceID] = append(detachedByWorkspace[d.WorkspaceID], d.ID)
			if err := appendTaskMaintenanceChangeTx(ctx, q, clk, syncSvc, d.WorkspaceID, d.ID, "", taskMaintenanceETag(d.ID, d.Version), wsync.OpUpsert); err != nil {
				return err
			}
		}
		for wsID, ids := range detachedByWorkspace {
			if syncTasksDAVTx != nil {
				if err := syncTasksDAVTx(ctx, q, wsID, ids...); err != nil {
					return err
				}
			} else {
				if _, err := virtualdav.RotateEpochTx(ctx, q, wsID, virtualdav.KindTasks, nowStr); err != nil {
					return err
				}
			}
		}
		if _, err := q.DeleteExpiredTrashedTasks(ctx, cutoff); err != nil {
			return err
		}
		var hasWaitingTable string
		waitingEnabled := q.DB().QueryRowContext(ctx,
			`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_waiting_on'`,
		).Scan(&hasWaitingTable) == nil
		type wsTask struct {
			wsID   string
			taskID string
		}
		affectedWaiters := make(map[wsTask]struct{})
		for _, item := range expired {
			if waitingEnabled {
				waiters, wErr := q.ListTaskIDsWaitingOnTask(ctx, sqlcgen.ListTaskIDsWaitingOnTaskParams{
					WorkspaceID: item.WorkspaceID,
					TargetID:    item.ID,
				})
				if wErr != nil {
					return wErr
				}
				if len(waiters) > 0 {
					if _, wErr := q.DeleteTaskWaitingOnByTarget(ctx, sqlcgen.DeleteTaskWaitingOnByTargetParams{
						WorkspaceID: item.WorkspaceID,
						Kind:        "task",
						TargetID:    item.ID,
					}); wErr != nil {
						return wErr
					}
					for _, wid := range waiters {
						affectedWaiters[wsTask{wsID: item.WorkspaceID, taskID: wid}] = struct{}{}
					}
				}
			}
			if _, err := virtualdav.MarkDeletedTx(ctx, q, item.WorkspaceID, virtualdav.KindTasks, virtualdav.MemberName(item.ID), nowStr); err != nil {
				return err
			}
			if err := appendTaskMaintenanceChangeTx(ctx, q, clk, syncSvc, item.WorkspaceID, item.ID, item.ParentID.String, taskMaintenanceETag(item.ID, item.Version+1), wsync.OpDelete); err != nil {
				return err
			}
		}
		for wt := range affectedWaiters {
			touched, tErr := q.TouchTaskVersion(ctx, sqlcgen.TouchTaskVersionParams{
				UpdatedAt:   nowStr,
				WorkspaceID: wt.wsID,
				ID:          wt.taskID,
			})
			if errors.Is(tErr, sql.ErrNoRows) {
				continue
			}
			if tErr != nil {
				return tErr
			}
			if err := appendTaskMaintenanceChangeTx(ctx, q, clk, syncSvc, wt.wsID, touched.ID, touched.ParentID.String, taskMaintenanceETag(touched.ID, touched.Version), wsync.OpUpsert); err != nil {
				return err
			}
		}
		purged = int64(len(expired))
		return nil
	})
	return purged, err
}

func runPurgeTrashedCalendarEvents(
	ctx context.Context,
	store *db.Store,
	syncSvc *wsync.Service,
	clk clock.Clock,
) (int64, error) {
	cutoff := db.FormatTime(clk.Now().UTC().Add(-CalendarTrashRetentionWindow))
	var purged int64
	err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		expiredEvents, err := q.ListExpiredCalendarEventTrash(ctx, cutoff)
		if err != nil {
			return err
		}
		expiredCalendars, err := q.ListExpiredCalendarTrash(ctx, cutoff)
		if err != nil {
			return err
		}
		if len(expiredEvents) == 0 && len(expiredCalendars) == 0 {
			return nil
		}
		if len(expiredCalendars) > 0 {
			if _, err := q.DeleteExpiredCalendarTrash(ctx, cutoff); err != nil {
				return err
			}
		}
		if _, err := q.DeleteExpiredCalendarEventTrash(ctx, cutoff); err != nil {
			return err
		}
		for _, item := range expiredEvents {
			ch, err := wsync.AppendChangeTx(ctx, q, clk, wsync.AppendInput{
				WorkspaceID:  item.WorkspaceID,
				Pillar:       "calendar",
				ResourceType: "calendar_trash",
				ResourceID:   item.ID,
				Op:           wsync.OpDelete,
			})
			if err != nil {
				return err
			}
			if syncSvc != nil {
				db.AfterCommit(ctx, func() { syncSvc.NotifyChange(ch) })
			}
		}
		for _, item := range expiredCalendars {
			ch, err := wsync.AppendChangeTx(ctx, q, clk, wsync.AppendInput{
				WorkspaceID:  item.WorkspaceID,
				Pillar:       "calendar",
				ResourceType: "calendar_collection_trash",
				ResourceID:   item.ID,
				Op:           wsync.OpDelete,
			})
			if err != nil {
				return err
			}
			if syncSvc != nil {
				db.AfterCommit(ctx, func() { syncSvc.NotifyChange(ch) })
			}
		}
		purged = int64(len(expiredEvents) + len(expiredCalendars))
		return nil
	})
	return purged, err
}

func runPurgeTrashedContacts(
	ctx context.Context,
	store *db.Store,
	syncSvc *wsync.Service,
	clk clock.Clock,
) (int64, error) {
	cutoff := db.FormatTime(clk.Now().UTC().Add(-ContactTrashRetentionWindow))
	var purged int64
	err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		expiredContacts, err := q.ListExpiredContactTrash(ctx, cutoff)
		if err != nil {
			return err
		}
		expiredBooks, err := q.ListExpiredAddressBookTrash(ctx, cutoff)
		if err != nil {
			return err
		}
		if len(expiredContacts) == 0 && len(expiredBooks) == 0 {
			return nil
		}
		if len(expiredBooks) > 0 {
			if _, err := q.DeleteExpiredAddressBookTrash(ctx, cutoff); err != nil {
				return err
			}
		}
		if _, err := q.DeleteExpiredContactTrash(ctx, cutoff); err != nil {
			return err
		}
		for _, item := range expiredContacts {
			ch, err := wsync.AppendChangeTx(ctx, q, clk, wsync.AppendInput{
				WorkspaceID:  item.WorkspaceID,
				Pillar:       "contacts",
				ResourceType: "contact_trash",
				ResourceID:   item.ID,
				Op:           wsync.OpDelete,
			})
			if err != nil {
				return err
			}
			if syncSvc != nil {
				db.AfterCommit(ctx, func() { syncSvc.NotifyChange(ch) })
			}
		}
		for _, item := range expiredBooks {
			ch, err := wsync.AppendChangeTx(ctx, q, clk, wsync.AppendInput{
				WorkspaceID:  item.WorkspaceID,
				Pillar:       "contacts",
				ResourceType: "address_book_trash",
				ResourceID:   item.ID,
				Op:           wsync.OpDelete,
			})
			if err != nil {
				return err
			}
			if syncSvc != nil {
				db.AfterCommit(ctx, func() { syncSvc.NotifyChange(ch) })
			}
		}
		purged = int64(len(expiredContacts) + len(expiredBooks))
		return nil
	})
	return purged, err
}
