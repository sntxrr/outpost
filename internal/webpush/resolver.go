package webpush

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

const followUpStatusDue = "due"

// ResolveOptions supplies optional context for evaluating live notification
// resolution across mail, follow-up, calendar reminder, and task reminder
// targets.
type ResolveOptions struct {
	// Today is the YYYY-MM-DD civil date in the Workspace's effective timezone,
	// used so lazily-returned recurring tasks (return_date <= Today) evaluate as
	// open rather than resolved before a write materializes their return.
	Today string
	// RefCreatedAt is the canonical UTC timestamp (db.TimestampFormat) when the
	// notification reference was created. When non-empty, a persisted
	// notification_dismissals row for the item's tag with
	// dismissed_at >= RefCreatedAt also resolves the notification.
	RefCreatedAt string
}

// IsRefResolved evaluates whether a persisted push_notification_refs row is
// resolved, returning true immediately when resolved_at is already stamped and
// otherwise evaluating live item state via IsTargetResolved.
func IsRefResolved(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.PushNotificationRef, today string) (bool, error) {
	if row.ResolvedAt.Valid && row.ResolvedAt.String != "" {
		return true, nil
	}
	return IsTargetResolved(ctx, q, row.WorkspaceID, NotificationTarget{
		EventType:  row.EventType,
		ResourceID: row.ResourceID,
		Occurrence: row.Occurrence,
	}, ResolveOptions{
		Today:        today,
		RefCreatedAt: row.CreatedAt,
	})
}

// IsTargetResolved evaluates live "is it resolved?" state for any of the four
// push notification event types (mail, mail_followup, calendar_reminder,
// task_reminder). Missing or deleted items evaluate as resolved.
func IsTargetResolved(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID string,
	target NotificationTarget,
	opts ResolveOptions,
) (bool, error) {
	switch target.EventType {
	case EventTypeMail:
		msg, err := q.GetMailMessage(ctx, sqlcgen.GetMailMessageParams{
			WorkspaceID: workspaceID,
			ID:          target.ResourceID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return true, nil
		}
		if err != nil {
			return false, fmt.Errorf("webpush: resolve mail message: %w", err)
		}
		return IsMailMessageResolved(ctx, q, workspaceID, msg)

	case EventTypeMailFollowUp:
		row, err := q.GetMailFollowUp(ctx, sqlcgen.GetMailFollowUpParams{
			WorkspaceID: workspaceID,
			ID:          target.ResourceID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return true, nil
		}
		if err != nil {
			return false, fmt.Errorf("webpush: resolve mail follow-up: %w", err)
		}
		return IsMailFollowUpResolved(ctx, q, workspaceID, row.Status, target.Tag(), opts.RefCreatedAt)

	case EventTypeCalendarReminder:
		ev, err := q.GetCalendarEvent(ctx, sqlcgen.GetCalendarEventParams{
			WorkspaceID: workspaceID,
			ID:          target.ResourceID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return true, nil
		}
		if err != nil {
			return false, fmt.Errorf("webpush: resolve calendar event: %w", err)
		}
		return IsCalendarEventReminderResolved(ctx, q, workspaceID, ev, target.Tag(), opts.RefCreatedAt)

	case EventTypeTaskReminder:
		task, err := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
			WorkspaceID: workspaceID,
			ID:          target.ResourceID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return true, nil
		}
		if err != nil {
			return false, fmt.Errorf("webpush: resolve task reminder: %w", err)
		}
		return IsTaskReminderResolved(ctx, q, workspaceID, task, target.Tag(), opts)

	default:
		return true, nil
	}
}

// IsMailMessageResolved evaluates live resolution for an already-loaded mail
// message row: read, draft, moved out of Inbox, or in a snoozed thread.
func IsMailMessageResolved(ctx context.Context, q *sqlcgen.Queries, workspaceID string, msg sqlcgen.MailMessage) (bool, error) {
	if msg.IsRead != 0 || msg.IsDraft != 0 {
		return true, nil
	}
	if msg.FolderID != "" {
		folder, err := q.GetMailFolder(ctx, sqlcgen.GetMailFolderParams{
			WorkspaceID: workspaceID,
			ID:          msg.FolderID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return true, nil
		}
		if err != nil {
			return false, fmt.Errorf("webpush: resolve mail folder: %w", err)
		}
		if folder.Role != "inbox" {
			return true, nil
		}
	}
	if msg.ThreadID != "" {
		_, err := q.GetMailSnoozeByThread(ctx, sqlcgen.GetMailSnoozeByThreadParams{
			WorkspaceID: workspaceID,
			ThreadID:    msg.ThreadID,
		})
		if err == nil {
			return true, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return false, fmt.Errorf("webpush: resolve mail snooze: %w", err)
		}
	}
	return false, nil
}

// IsMailFollowUpResolved evaluates live resolution for a follow-up reminder:
// any status other than "due", or a dismissal recorded at or after refCreatedAt.
func IsMailFollowUpResolved(ctx context.Context, q *sqlcgen.Queries, workspaceID, status, tag, refCreatedAt string) (bool, error) {
	if status != followUpStatusDue {
		return true, nil
	}
	return isDismissedSince(ctx, q, workspaceID, tag, refCreatedAt)
}

// IsCalendarEventReminderResolved evaluates live resolution for an already-loaded
// calendar event row: alarms removed from iCal, or a dismissal recorded at or
// after refCreatedAt.
func IsCalendarEventReminderResolved(ctx context.Context, q *sqlcgen.Queries, workspaceID string, ev sqlcgen.CalendarEvent, tag, refCreatedAt string) (bool, error) {
	if !strings.Contains(ev.Ical, "BEGIN:VALARM") {
		return true, nil
	}
	return isDismissedSince(ctx, q, workspaceID, tag, refCreatedAt)
}

// IsTaskReminderResolved evaluates live resolution for an already-loaded task
// row: completed (excluding lazily-returned recurring tasks when Today is set),
// archived, trashed, cleared due date/reminder, or dismissed at or after
// RefCreatedAt.
func IsTaskReminderResolved(ctx context.Context, q *sqlcgen.Queries, workspaceID string, task sqlcgen.Task, tag string, opts ResolveOptions) (bool, error) {
	if task.ArchivedAt.Valid || task.DeletedAt.Valid ||
		!task.DueDate.Valid || task.ReminderKind == "" || task.ReminderKind == "none" {
		return true, nil
	}
	if task.CompletedAt.Valid {
		returned := false
		if opts.Today != "" {
			if tasks.IsTaskEffectivelyOpen(task, opts.Today) {
				returned = true
			} else if task.ParentID.Valid {
				parent, err := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
					WorkspaceID: workspaceID,
					ID:          task.ParentID.String,
				})
				if err != nil && !errors.Is(err, sql.ErrNoRows) {
					return false, fmt.Errorf("webpush: resolve task parent: %w", err)
				}
				if err == nil && !parent.DeletedAt.Valid && !parent.ArchivedAt.Valid && tasks.IsReturnedRecurring(parent, opts.Today) {
					returned = true
				}
			}
		}
		if !returned {
			return true, nil
		}
	}
	return isDismissedSince(ctx, q, workspaceID, tag, opts.RefCreatedAt)
}

func isDismissedSince(ctx context.Context, q *sqlcgen.Queries, workspaceID, tag, refCreatedAt string) (bool, error) {
	if tag == "" || refCreatedAt == "" {
		return false, nil
	}
	dismissed, err := q.HasNotificationDismissalForTagSince(ctx, sqlcgen.HasNotificationDismissalForTagSinceParams{
		WorkspaceID:     workspaceID,
		NotificationTag: tag,
		Since:           refCreatedAt,
	})
	if err != nil {
		return false, fmt.Errorf("webpush: check notification dismissal: %w", err)
	}
	return dismissed, nil
}

// ComputeWorkspaceBadgeCount computes the OS app icon badge count for
// workspaceID according to badgeMode and today's YYYY-MM-DD civil date in the
// Workspace's effective timezone:
//   - "count": unread Inbox mail (across All Inboxes accounts) + open due/overdue Tasks
//   - "dot" or "off": 0 (hides/clears numeric OS home screen badge)
func ComputeWorkspaceBadgeCount(ctx context.Context, q *sqlcgen.Queries, workspaceID, badgeMode, today string) (int, error) {
	if badgeMode != "count" {
		return 0, nil
	}
	unreadMail, err := q.CountWorkspaceUnreadInboxMail(ctx, workspaceID)
	if err != nil {
		return 0, fmt.Errorf("webpush: count unread inbox mail: %w", err)
	}
	taskRow, err := q.CountTasksToday(ctx, sqlcgen.CountTasksTodayParams{
		Today:       sql.NullString{String: today, Valid: true},
		WorkspaceID: workspaceID,
	})
	if err != nil {
		return 0, fmt.Errorf("webpush: count due tasks: %w", err)
	}
	total := int(unreadMail + taskRow.OverdueCount + taskRow.DueTodayCount)
	if total < 0 {
		total = 0
	}
	return total, nil
}
