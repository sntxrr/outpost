package tasks

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// TrashRetentionDays is the number of days a trashed Task or Subtask is kept
// before automatic permanent deletion.
const TrashRetentionDays = 30

// TrashRetentionWindow is the duration corresponding to TrashRetentionDays.
const TrashRetentionWindow = TrashRetentionDays * 24 * time.Hour

func trashCutoffAt(now time.Time) string {
	return db.FormatTime(now.UTC().Add(-TrashRetentionWindow))
}

func (s *Service) trashCutoff() string {
	return trashCutoffAt(s.clock.Now())
}

func isTrashExpired(deletedAt sql.NullString, cutoff string) bool {
	return deletedAt.Valid && deletedAt.String <= cutoff
}

// ArchiveDoneResult is the response payload of POST /api/v1/tasks/columns/{id}/archive-done.
type ArchiveDoneResult struct {
	ArchivedCount   int      `json:"archived_count" doc:"Number of completed top-level Tasks archived from the Done Column."`
	ArchivedTaskIDs []string `json:"archived_task_ids" doc:"IDs of archived top-level Tasks, for Undo."`
}

// EmptyTrashResult is the response payload of POST /api/v1/tasks/trash/empty.
type EmptyTrashResult struct {
	DeletedCount int64 `json:"deleted_count" doc:"Number of trashed Tasks and Subtasks permanently deleted."`
}

// ArchiveTaskTx permanently archives a Task (and cascades to its active
// Subtasks) inside the caller's write transaction, keeping tasks_fts intact
// for in:archive search and recording workspace_changes + SSE fan-out.
func (s *Service) ArchiveTaskTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, idOrRef, ifMatch string) (TaskResource, error) {
	row, err := resolveTaskTx(ctx, q, workspaceID, idOrRef)
	if err != nil {
		return TaskResource{}, err
	}
	if row.DeletedAt.Valid {
		return TaskResource{}, ErrNotFound
	}
	if err := checkETag(ifMatch, TaskETag(row.ID, row.Version), false); err != nil {
		return TaskResource{}, err
	}
	if row.ArchivedAt.Valid {
		res, err := taskResourceFromRow(row)
		if err != nil {
			return TaskResource{}, err
		}
		if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &res); err != nil {
			return TaskResource{}, err
		}
		return res, nil
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	updated, err := q.ArchiveTask(ctx, sqlcgen.ArchiveTaskParams{
		ArchivedAt:  sql.NullString{String: nowStr, Valid: true},
		UpdatedAt:   nowStr,
		WorkspaceID: workspaceID,
		ID:          row.ID,
	})
	if err != nil {
		return TaskResource{}, fmt.Errorf("tasks: archive task: %w", err)
	}
	if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, row.ID); err != nil {
		return TaskResource{}, err
	}
	if err := s.markTaskIDsDeletedDAVTx(ctx, q, workspaceID, updated.ID); err != nil {
		return TaskResource{}, err
	}
	if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, TaskETag(updated.ID, updated.Version), wsync.OpUpsert); err != nil {
		return TaskResource{}, err
	}
	archivedIDs := []string{row.ID}
	if !row.ParentID.Valid {
		cascadedSubs, err := s.cascadeArchiveSubtasksTx(ctx, q, workspaceID, row.ID, nowStr)
		if err != nil {
			return TaskResource{}, err
		}
		archivedIDs = append(archivedIDs, cascadedSubs...)
	}
	// Completed blockers already cleared their dependencies on completion; for
	// manually archived open blockers, preserve the row so waiting tasks show
	// "Blocker deleted" and heal back if unarchived.
	touched, err := s.notifyWaitingTasksForBlockersTx(ctx, q, workspaceID, nowStr, archivedIDs...)
	if err != nil {
		return TaskResource{}, err
	}
	if tRow, ok := touched[updated.ID]; ok {
		updated = tRow
	}
	out, err := taskResourceFromRow(updated)
	if err != nil {
		return TaskResource{}, err
	}
	if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &out); err != nil {
		return TaskResource{}, err
	}
	return out, nil
}

// UnarchiveTaskTx brings an archived Task back onto the Board inside the
// caller's write transaction. Unarchiving a parent restores Subtasks archived
// alongside it; unarchiving a Subtask whose parent is archived or trashed
// promotes it to a top-level Task in Inbox so it is never orphaned.
func (s *Service) UnarchiveTaskTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, idOrRef, ifMatch string) (TaskResource, error) {
	row, err := resolveTaskTx(ctx, q, workspaceID, idOrRef)
	if err != nil {
		return TaskResource{}, err
	}
	if row.DeletedAt.Valid {
		return TaskResource{}, ErrNotFound
	}
	if err := checkETag(ifMatch, TaskETag(row.ID, row.Version), false); err != nil {
		return TaskResource{}, err
	}
	if !row.ArchivedAt.Valid {
		res, err := taskResourceFromRow(row)
		if err != nil {
			return TaskResource{}, err
		}
		if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &res); err != nil {
			return TaskResource{}, err
		}
		return res, nil
	}

	parentID := row.ParentID
	columnID := row.ColumnID
	previousColumnID := row.PreviousColumnID
	position := row.Position
	completedAt := row.CompletedAt

	if row.ParentID.Valid {
		parent, pErr := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
			WorkspaceID: workspaceID,
			ID:          row.ParentID.String,
		})
		if pErr != nil && !errors.Is(pErr, sql.ErrNoRows) {
			return TaskResource{}, pErr
		}
		if errors.Is(pErr, sql.ErrNoRows) || parent.DeletedAt.Valid || parent.ArchivedAt.Valid {
			// Promote orphaned Subtask to a top-level Task in Inbox.
			inboxCol, cErr := q.GetTaskColumnByRole(ctx, sqlcgen.GetTaskColumnByRoleParams{
				WorkspaceID: workspaceID,
				Role:        ColumnRoleInbox,
			})
			if errors.Is(cErr, sql.ErrNoRows) {
				return TaskResource{}, ErrNotFound
			}
			if cErr != nil {
				return TaskResource{}, cErr
			}
			parentID = sql.NullString{}
			columnID = inboxCol.ID
			previousColumnID = sql.NullString{}
			completedAt = sql.NullString{}
			position, err = s.computePositionTx(ctx, q, workspaceID, inboxCol.ID, "", row.ID, "", "", "top")
			if err != nil {
				return TaskResource{}, err
			}
		} else {
			columnID = parent.ColumnID
			position, err = s.computePositionTx(ctx, q, workspaceID, columnID, parent.ID, row.ID, "", "", "bottom")
			if err != nil {
				return TaskResource{}, err
			}
		}
	} else {
		if !IsValidOrderKey(position) {
			position, err = s.computePositionTx(ctx, q, workspaceID, columnID, "", row.ID, "", "", "top")
			if err != nil {
				return TaskResource{}, err
			}
		}
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	updated, err := q.UnarchiveTask(ctx, sqlcgen.UnarchiveTaskParams{
		ParentID:         parentID,
		ColumnID:         columnID,
		PreviousColumnID: previousColumnID,
		Position:         position,
		CompletedAt:      completedAt,
		UpdatedAt:        nowStr,
		WorkspaceID:      workspaceID,
		ID:               row.ID,
	})
	if err != nil {
		return TaskResource{}, fmt.Errorf("tasks: unarchive task: %w", err)
	}
	updated, err = s.reconcileBirthdayFollowOnReactivateTx(ctx, q, workspaceID, updated, nowStr)
	if err != nil {
		return TaskResource{}, err
	}
	if err := s.syncTaskDAVTx(ctx, q, updated, false); err != nil {
		return TaskResource{}, err
	}
	if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, TaskETag(updated.ID, updated.Version), wsync.OpUpsert); err != nil {
		return TaskResource{}, err
	}
	unarchivedIDs := []string{updated.ID}
	if !row.ParentID.Valid {
		subs, err := q.UnarchiveSubtasksByParentArchivedAt(ctx, sqlcgen.UnarchiveSubtasksByParentArchivedAtParams{
			ColumnID:    updated.ColumnID,
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ParentID:    sql.NullString{String: row.ID, Valid: true},
			ArchivedAt:  row.ArchivedAt,
		})
		if err != nil {
			return TaskResource{}, fmt.Errorf("tasks: unarchive subtasks: %w", err)
		}
		subIDs := make([]string, 0, len(subs))
		for _, sub := range subs {
			unarchivedIDs = append(unarchivedIDs, sub.ID)
			subIDs = append(subIDs, sub.ID)
			if err := s.recordTaskChangeTx(ctx, q, workspaceID, sub.ID, sub.ParentID.String, TaskETag(sub.ID, sub.Version), wsync.OpUpsert); err != nil {
				return TaskResource{}, err
			}
		}
		if err := s.syncTaskIDsDAVTx(ctx, q, workspaceID, subIDs...); err != nil {
			return TaskResource{}, err
		}
	}
	touched, err := s.notifyWaitingTasksForBlockersTx(ctx, q, workspaceID, nowStr, unarchivedIDs...)
	if err != nil {
		return TaskResource{}, err
	}
	if tRow, ok := touched[updated.ID]; ok {
		updated = tRow
	}
	out, err := taskResourceFromRow(updated)
	if err != nil {
		return TaskResource{}, err
	}
	if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &out); err != nil {
		return TaskResource{}, err
	}
	return out, nil
}

// ArchiveDoneColumnTx archives all non-recurring completed top-level Tasks (and
// their active Subtasks) in the Workspace's Done Column inside the caller's
// write transaction, returning the archived top-level task IDs for Undo.
func (s *Service) ArchiveDoneColumnTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, columnID string) (ArchiveDoneResult, error) {
	col, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
		WorkspaceID: workspaceID,
		ID:          strings.TrimSpace(columnID),
	})
	if errors.Is(err, sql.ErrNoRows) {
		return ArchiveDoneResult{}, ErrNotFound
	}
	if err != nil {
		return ArchiveDoneResult{}, err
	}
	if col.Role != ColumnRoleDone {
		return ArchiveDoneResult{}, fmt.Errorf("%w: archive-done is only available on the Done Column", ErrValidation)
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	archived, err := q.ArchiveDoneColumnTasks(ctx, sqlcgen.ArchiveDoneColumnTasksParams{
		ArchivedAt:  sql.NullString{String: nowStr, Valid: true},
		UpdatedAt:   nowStr,
		WorkspaceID: workspaceID,
		ColumnID:    col.ID,
	})
	if err != nil {
		return ArchiveDoneResult{}, fmt.Errorf("tasks: archive done column: %w", err)
	}

	ids := make([]string, 0, len(archived))
	allArchivedIDs := make([]string, 0, len(archived))
	for _, item := range archived {
		ids = append(ids, item.ID)
		allArchivedIDs = append(allArchivedIDs, item.ID)
		if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, item.ID); err != nil {
			return ArchiveDoneResult{}, err
		}
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, item.ID, item.ParentID.String, TaskETag(item.ID, item.Version), wsync.OpUpsert); err != nil {
			return ArchiveDoneResult{}, err
		}
		cascadedSubs, err := s.cascadeArchiveSubtasksTx(ctx, q, workspaceID, item.ID, nowStr)
		if err != nil {
			return ArchiveDoneResult{}, err
		}
		allArchivedIDs = append(allArchivedIDs, cascadedSubs...)
	}
	if err := s.markTaskIDsDeletedDAVTx(ctx, q, workspaceID, ids...); err != nil {
		return ArchiveDoneResult{}, err
	}
	if _, err := s.clearWaitingOnBlockedByTasksTx(ctx, q, workspaceID, nowStr, allArchivedIDs...); err != nil {
		return ArchiveDoneResult{}, err
	}
	return ArchiveDoneResult{
		ArchivedCount:   len(ids),
		ArchivedTaskIDs: ids,
	}, nil
}

func (s *Service) cascadeArchiveSubtasksTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, parentID, nowStr string) ([]string, error) {
	subs, err := q.ArchiveSubtasksByParent(ctx, sqlcgen.ArchiveSubtasksByParentParams{
		ArchivedAt:  sql.NullString{String: nowStr, Valid: true},
		UpdatedAt:   nowStr,
		WorkspaceID: workspaceID,
		ParentID:    sql.NullString{String: parentID, Valid: true},
	})
	if err != nil {
		return nil, fmt.Errorf("tasks: cascade archive subtasks: %w", err)
	}
	ids := make([]string, 0, len(subs))
	for _, sub := range subs {
		ids = append(ids, sub.ID)
		if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, sub.ID); err != nil {
			return nil, err
		}
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, sub.ID, sub.ParentID.String, TaskETag(sub.ID, sub.Version), wsync.OpUpsert); err != nil {
			return nil, err
		}
	}
	if err := s.markTaskIDsDeletedDAVTx(ctx, q, workspaceID, ids...); err != nil {
		return nil, err
	}
	return ids, nil
}

// DeleteTask soft-deletes a task and its Subtasks (moves to Trash).
func (s *Service) DeleteTask(ctx context.Context, principal *authctx.Principal, idOrRef, ifMatch string) error {
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutationTx(ctx, q, principal); err != nil {
			return err
		}
		row, err := resolveTaskTx(ctx, q, principal.WorkspaceID, idOrRef)
		if err != nil {
			return err
		}
		if row.DeletedAt.Valid {
			return ErrNotFound
		}
		if err := checkETag(ifMatch, TaskETag(row.ID, row.Version), false); err != nil {
			return err
		}
		nowStr := db.FormatTime(s.clock.Now().UTC())
		deleted, err := q.SoftDeleteTaskTree(ctx, sqlcgen.SoftDeleteTaskTreeParams{
			DeletedAt:   sql.NullString{String: nowStr, Valid: true},
			UpdatedAt:   nowStr,
			WorkspaceID: principal.WorkspaceID,
			ID:          row.ID,
			ParentID:    sql.NullString{String: row.ID, Valid: true},
		})
		if err != nil {
			return fmt.Errorf("tasks: soft delete: %w", err)
		}
		deletedIDs := make([]string, 0, len(deleted))
		for _, item := range deleted {
			deletedIDs = append(deletedIDs, item.ID)
			if err := s.clearTaskReminderPushesTx(ctx, q, principal.WorkspaceID, item.ID); err != nil {
				return err
			}
			if err := s.recordTaskChangeTx(ctx, q, principal.WorkspaceID, item.ID, item.ParentID.String, TaskETag(item.ID, item.Version), wsync.OpDelete); err != nil {
				return err
			}
		}
		if err := s.markTaskIDsDeletedDAVTx(ctx, q, principal.WorkspaceID, deletedIDs...); err != nil {
			return err
		}
		if _, err := s.notifyWaitingTasksForBlockersTx(ctx, q, principal.WorkspaceID, nowStr, deletedIDs...); err != nil {
			return err
		}
		return nil
	})
}

// RestoreTaskTx restores a soft-deleted Task or Subtask from Trash inside the
// caller's write transaction.
//
//   - Top-level Task: clears deleted_at and restores Subtasks trashed alongside
//     it (matching deleted_at), keeping earlier separately-deleted Subtasks in Trash.
//   - Subtask whose parent is live (not trashed, not archived unless the Subtask
//     itself is archived): restores under its parent in its parent's current Column.
//   - Subtask whose parent is trashed, archived (while the Subtask is active), or
//     permanently gone: promotes to a top-level Task at the top of Inbox so it is
//     never orphaned (Story 35).
func (s *Service) RestoreTaskTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, idOrRef, ifMatch string) (TaskResource, error) {
	row, err := resolveTaskTx(ctx, q, workspaceID, idOrRef)
	if err != nil {
		return TaskResource{}, err
	}
	cutoff := s.trashCutoff()
	if isTrashExpired(row.DeletedAt, cutoff) {
		return TaskResource{}, ErrNotFound
	}
	if err := checkETag(ifMatch, TaskETag(row.ID, row.Version), false); err != nil {
		return TaskResource{}, err
	}
	if !row.DeletedAt.Valid {
		res, err := taskResourceFromRow(row)
		if err != nil {
			return TaskResource{}, err
		}
		if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &res); err != nil {
			return TaskResource{}, err
		}
		return res, nil
	}

	parentID := row.ParentID
	columnID := row.ColumnID
	previousColumnID := row.PreviousColumnID
	position := row.Position
	completedAt := row.CompletedAt

	if row.ParentID.Valid {
		parent, pErr := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
			WorkspaceID: workspaceID,
			ID:          row.ParentID.String,
		})
		if pErr != nil && !errors.Is(pErr, sql.ErrNoRows) {
			return TaskResource{}, pErr
		}
		parentUnavailable := errors.Is(pErr, sql.ErrNoRows) ||
			parent.DeletedAt.Valid ||
			(parent.ArchivedAt.Valid && !row.ArchivedAt.Valid)
		if parentUnavailable {
			inboxCol, cErr := q.GetTaskColumnByRole(ctx, sqlcgen.GetTaskColumnByRoleParams{
				WorkspaceID: workspaceID,
				Role:        ColumnRoleInbox,
			})
			if errors.Is(cErr, sql.ErrNoRows) {
				return TaskResource{}, ErrNotFound
			}
			if cErr != nil {
				return TaskResource{}, cErr
			}
			parentID = sql.NullString{}
			columnID = inboxCol.ID
			previousColumnID = sql.NullString{}
			completedAt = sql.NullString{}
			position, err = s.computePositionTx(ctx, q, workspaceID, inboxCol.ID, "", row.ID, "", "", "top")
			if err != nil {
				return TaskResource{}, err
			}
		} else {
			columnID = parent.ColumnID
			position, err = s.computePositionTx(ctx, q, workspaceID, columnID, parent.ID, row.ID, "", "", "bottom")
			if err != nil {
				return TaskResource{}, err
			}
		}
	} else {
		// Defensive invariant check: an open top-level Task must not restore into Done.
		if !completedAt.Valid {
			col, cErr := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
				WorkspaceID: workspaceID,
				ID:          columnID,
			})
			if cErr != nil {
				return TaskResource{}, cErr
			}
			if col.Role == ColumnRoleDone {
				inboxCol, iErr := q.GetTaskColumnByRole(ctx, sqlcgen.GetTaskColumnByRoleParams{
					WorkspaceID: workspaceID,
					Role:        ColumnRoleInbox,
				})
				if errors.Is(iErr, sql.ErrNoRows) {
					return TaskResource{}, ErrNotFound
				}
				if iErr != nil {
					return TaskResource{}, iErr
				}
				columnID = inboxCol.ID
				previousColumnID = sql.NullString{}
			}
		}
		if !IsValidOrderKey(position) {
			position, err = s.computePositionTx(ctx, q, workspaceID, columnID, "", row.ID, "", "", "top")
			if err != nil {
				return TaskResource{}, err
			}
		}
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	updated, err := q.RestoreTask(ctx, sqlcgen.RestoreTaskParams{
		ParentID:         parentID,
		ColumnID:         columnID,
		PreviousColumnID: previousColumnID,
		Position:         position,
		CompletedAt:      completedAt,
		UpdatedAt:        nowStr,
		WorkspaceID:      workspaceID,
		ID:               row.ID,
		Cutoff:           sql.NullString{String: cutoff, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return TaskResource{}, ErrNotFound
	}
	if err != nil {
		return TaskResource{}, fmt.Errorf("tasks: restore task: %w", err)
	}
	updated, err = s.reconcileBirthdayFollowOnReactivateTx(ctx, q, workspaceID, updated, nowStr)
	if err != nil {
		return TaskResource{}, err
	}
	if err := s.syncTaskDAVTx(ctx, q, updated, false); err != nil {
		return TaskResource{}, err
	}
	if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, TaskETag(updated.ID, updated.Version), wsync.OpUpsert); err != nil {
		return TaskResource{}, err
	}
	restoredIDs := []string{updated.ID}
	if !row.ParentID.Valid {
		subs, err := q.RestoreSubtasksByParentDeletedAt(ctx, sqlcgen.RestoreSubtasksByParentDeletedAtParams{
			ColumnID:    updated.ColumnID,
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ParentID:    sql.NullString{String: row.ID, Valid: true},
			DeletedAt:   row.DeletedAt,
		})
		if err != nil {
			return TaskResource{}, fmt.Errorf("tasks: restore subtasks: %w", err)
		}
		subIDs := make([]string, 0, len(subs))
		for _, sub := range subs {
			restoredIDs = append(restoredIDs, sub.ID)
			subIDs = append(subIDs, sub.ID)
			if err := s.recordTaskChangeTx(ctx, q, workspaceID, sub.ID, sub.ParentID.String, TaskETag(sub.ID, sub.Version), wsync.OpUpsert); err != nil {
				return TaskResource{}, err
			}
		}
		if err := s.syncTaskIDsDAVTx(ctx, q, workspaceID, subIDs...); err != nil {
			return TaskResource{}, err
		}
	}
	touched, err := s.notifyWaitingTasksForBlockersTx(ctx, q, workspaceID, nowStr, restoredIDs...)
	if err != nil {
		return TaskResource{}, err
	}
	if tRow, ok := touched[updated.ID]; ok {
		updated = tRow
	}
	out, err := taskResourceFromRow(updated)
	if err != nil {
		return TaskResource{}, err
	}
	if err := s.enrichTaskResourcesTx(ctx, q, workspaceID, &out); err != nil {
		return TaskResource{}, err
	}
	return out, nil
}

// PermanentDeleteTask hard-deletes a trashed Task (and any Subtasks trashed
// alongside it). Subtasks trashed separately earlier are detached to Inbox in
// Trash so they remain recoverable as top-level Tasks. SQLite ON DELETE CASCADE
// + the delete_tasks_fts_entry trigger clean tasks_fts_entries and tasks_fts.
func (s *Service) PermanentDeleteTask(ctx context.Context, principal *authctx.Principal, idOrRef, ifMatch string) error {
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutationTx(ctx, q, principal); err != nil {
			return err
		}
		row, err := resolveTaskTx(ctx, q, principal.WorkspaceID, idOrRef)
		if err != nil {
			return err
		}
		if !row.DeletedAt.Valid {
			return ErrNotFound
		}
		if err := checkETag(ifMatch, TaskETag(row.ID, row.Version), false); err != nil {
			return err
		}

		nowStr := db.FormatTime(s.clock.Now().UTC())
		var cascadedChildren []sqlcgen.Task

		if !row.ParentID.Valid {
			children, err := q.ListAllTasksByParent(ctx, sqlcgen.ListAllTasksByParentParams{
				WorkspaceID: principal.WorkspaceID,
				ParentID:    sql.NullString{String: row.ID, Valid: true},
			})
			if err != nil {
				return err
			}
			var inboxColID string
			for _, child := range children {
				if !child.DeletedAt.Valid || child.DeletedAt.String != row.DeletedAt.String {
					// Child was not trashed alongside its parent; detach it to Inbox
					// so ON DELETE CASCADE never removes a live or separately-trashed Subtask.
					if inboxColID == "" {
						inboxCol, iErr := q.GetTaskColumnByRole(ctx, sqlcgen.GetTaskColumnByRoleParams{
							WorkspaceID: principal.WorkspaceID,
							Role:        ColumnRoleInbox,
						})
						if errors.Is(iErr, sql.ErrNoRows) {
							return ErrNotFound
						}
						if iErr != nil {
							return iErr
						}
						inboxColID = inboxCol.ID
					}
					detached, err := q.DetachTrashedSubtaskToInbox(ctx, sqlcgen.DetachTrashedSubtaskToInboxParams{
						ColumnID:    inboxColID,
						UpdatedAt:   nowStr,
						WorkspaceID: principal.WorkspaceID,
						ID:          child.ID,
					})
					if err != nil {
						return fmt.Errorf("tasks: detach separately trashed subtask %s: %w", child.ID, err)
					}
					if err := s.syncTaskIDsDAVTx(ctx, q, principal.WorkspaceID, detached.ID); err != nil {
						return err
					}
					if err := s.recordTaskChangeTx(ctx, q, principal.WorkspaceID, detached.ID, "", TaskETag(detached.ID, detached.Version), wsync.OpUpsert); err != nil {
						return err
					}
					continue
				}
				cascadedChildren = append(cascadedChildren, child)
			}
		}

		if _, err := q.PermanentDeleteTask(ctx, sqlcgen.PermanentDeleteTaskParams{
			WorkspaceID: principal.WorkspaceID,
			ID:          row.ID,
		}); err != nil {
			return fmt.Errorf("tasks: permanent delete task: %w", err)
		}

		if err := s.recordTaskChangeTx(ctx, q, principal.WorkspaceID, row.ID, row.ParentID.String, TaskETag(row.ID, row.Version+1), wsync.OpDelete); err != nil {
			return err
		}
		purgedIDs := make([]string, 0, 1+len(cascadedChildren))
		purgedIDs = append(purgedIDs, row.ID)
		for _, child := range cascadedChildren {
			purgedIDs = append(purgedIDs, child.ID)
			if err := s.recordTaskChangeTx(ctx, q, principal.WorkspaceID, child.ID, child.ParentID.String, TaskETag(child.ID, child.Version+1), wsync.OpDelete); err != nil {
				return err
			}
		}
		if err := s.markTaskIDsDeletedDAVTx(ctx, q, principal.WorkspaceID, purgedIDs...); err != nil {
			return err
		}
		if _, err := s.clearWaitingOnBlockedByTasksTx(ctx, q, principal.WorkspaceID, nowStr, purgedIDs...); err != nil {
			return err
		}
		return nil
	})
}

// EmptyTrashTx permanently deletes every trashed Task and Subtask in
// workspaceID inside the caller's write transaction, cleaning tasks_fts via
// cascade triggers and emitting delete change events.
func (s *Service) EmptyTrashTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (EmptyTrashResult, error) {
	trashed, err := q.ListTrashedTaskIDsForEmpty(ctx, workspaceID)
	if err != nil {
		return EmptyTrashResult{}, err
	}
	if len(trashed) == 0 {
		return EmptyTrashResult{DeletedCount: 0}, nil
	}
	cutoff := s.trashCutoff()
	var visibleCount int64
	for _, item := range trashed {
		if !isTrashExpired(item.DeletedAt, cutoff) {
			visibleCount++
		}
	}
	if _, err := q.DeleteAllTrashedTasksInWorkspace(ctx, workspaceID); err != nil {
		return EmptyTrashResult{}, fmt.Errorf("tasks: empty trash: %w", err)
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	purgedIDs := make([]string, 0, len(trashed))
	for _, item := range trashed {
		purgedIDs = append(purgedIDs, item.ID)
		if err := s.recordTaskChangeTx(ctx, q, workspaceID, item.ID, item.ParentID.String, TaskETag(item.ID, item.Version+1), wsync.OpDelete); err != nil {
			return EmptyTrashResult{}, err
		}
	}
	if err := s.markTaskIDsDeletedDAVTx(ctx, q, workspaceID, purgedIDs...); err != nil {
		return EmptyTrashResult{}, err
	}
	if _, err := s.clearWaitingOnBlockedByTasksTx(ctx, q, workspaceID, nowStr, purgedIDs...); err != nil {
		return EmptyTrashResult{}, err
	}
	return EmptyTrashResult{DeletedCount: visibleCount}, nil
}
