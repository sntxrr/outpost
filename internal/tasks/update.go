package tasks

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type taskUpdateState struct {
	row                  sqlcgen.Task
	title                string
	description          string
	priority             string
	dueDate              sql.NullString
	dueTime              sql.NullString
	schedDueDate         sql.NullString
	schedDueTime         sql.NullString
	startDate            sql.NullString
	recFreq              sql.NullString
	recInterval          int64
	recWeekdays          string
	showDays             sql.NullInt64
	returnDate           sql.NullString
	recAnchor            sql.NullString
	followKind           string
	followEventID        sql.NullString
	followEventUID       sql.NullString
	followContactID      sql.NullString
	followShowDaysBefore sql.NullInt64
	followEventDeleted   int64
	followTimezone       string
	autoLinkEventID      string
	autoLinkContactID    string
	columnID             string
	previousColumnID     sql.NullString
	position             string
	completedAt          sql.NullString
	movedIntoDone        bool
	wasReturned          bool
	today                string
	loc                  *time.Location
	resolvedFollowTZ     string
	nowStr               string
}

type reminderUpdate struct {
	kind            string
	offset          sql.NullInt64
	time            sql.NullString
	changed         bool
	scheduleChanged bool
}

func newTaskUpdateState(row sqlcgen.Task) taskUpdateState {
	return taskUpdateState{
		row:                  row,
		title:                row.Title,
		description:          row.Description,
		priority:             row.Priority,
		dueDate:              row.DueDate,
		dueTime:              row.DueTime,
		schedDueDate:         row.ScheduledDueDate,
		schedDueTime:         row.ScheduledDueTime,
		startDate:            row.StartDate,
		recFreq:              row.RecurrenceFreq,
		recInterval:          row.RecurrenceInterval,
		recWeekdays:          row.RecurrenceWeekdays,
		showDays:             row.ShowDaysBeforeDue,
		returnDate:           row.ReturnDate,
		recAnchor:            row.RecurrenceAnchorDate,
		followKind:           row.FollowKind,
		followEventID:        row.FollowEventID,
		followEventUID:       row.FollowEventUid,
		followContactID:      row.FollowContactID,
		followShowDaysBefore: row.FollowShowDaysBefore,
		followEventDeleted:   row.FollowEventDeleted,
		followTimezone:       row.FollowTimezone,
		columnID:             row.ColumnID,
		previousColumnID:     row.PreviousColumnID,
		position:             row.Position,
		completedAt:          row.CompletedAt,
	}
}

func (st *taskUpdateState) hasRecurrence() bool {
	return st.recFreq.Valid && strings.TrimSpace(st.recFreq.String) != ""
}

func (st *taskUpdateState) clearManualRecurrence() {
	st.recFreq = sql.NullString{}
	st.recInterval = 1
	st.recWeekdays = ""
	st.showDays = sql.NullInt64{}
	st.recAnchor = sql.NullString{}
}

func (st *taskUpdateState) clearFollowFields() {
	st.followKind = ""
	st.followEventID = sql.NullString{}
	st.followEventUID = sql.NullString{}
	st.followContactID = sql.NullString{}
	st.followShowDaysBefore = sql.NullInt64{}
	st.followEventDeleted = 0
	st.followTimezone = ""
	if !st.hasRecurrence() {
		st.returnDate = sql.NullString{}
	}
}

func (st *taskUpdateState) followChanged() bool {
	return st.followKind != st.row.FollowKind ||
		st.followEventID != st.row.FollowEventID ||
		st.followEventUID != st.row.FollowEventUid ||
		st.followContactID != st.row.FollowContactID ||
		st.followShowDaysBefore != st.row.FollowShowDaysBefore ||
		st.followEventDeleted != st.row.FollowEventDeleted ||
		st.followTimezone != st.row.FollowTimezone
}

// candidateRow returns a copy of st.row overlaid with the edited schedule,
// recurrence, and follow fields (not the pre-edit stored row).
func (st *taskUpdateState) candidateRow() sqlcgen.Task {
	cand := st.row
	cand.DueDate = st.dueDate
	cand.DueTime = st.dueTime
	cand.ScheduledDueDate = st.schedDueDate
	cand.ScheduledDueTime = st.schedDueTime
	cand.StartDate = st.startDate
	cand.RecurrenceFreq = st.recFreq
	cand.RecurrenceInterval = st.recInterval
	cand.RecurrenceWeekdays = st.recWeekdays
	cand.ShowDaysBeforeDue = st.showDays
	cand.RecurrenceAnchorDate = st.recAnchor
	cand.FollowKind = st.followKind
	cand.FollowEventID = st.followEventID
	cand.FollowEventUid = st.followEventUID
	cand.FollowContactID = st.followContactID
	cand.FollowShowDaysBefore = st.followShowDaysBefore
	return cand
}

// UpdateTask applies partial field updates, column/position moves, and
// snooze/unsnooze atomically inside one WriteTx under one required If-Match check.
func (s *Service) UpdateTask(ctx context.Context, principal *authctx.Principal, idOrRef string, params UpdateTaskParams) (TaskResource, error) {
	var out TaskResource
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutationTx(ctx, q, principal); err != nil {
			return err
		}
		var txErr error
		out, txErr = s.UpdateTaskTx(ctx, q, principal.WorkspaceID, idOrRef, params)
		return txErr
	})
	return out, err
}

// UpdateTaskTx applies partial field updates, column/position moves, and
// snooze/unsnooze atomically inside the caller's WriteTx under one required
// If-Match check.
func (s *Service) UpdateTaskTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, idOrRef string, params UpdateTaskParams) (TaskResource, error) {
	row, err := resolveTaskTx(ctx, q, workspaceID, idOrRef)
	if err != nil {
		return TaskResource{}, err
	}
	if row.DeletedAt.Valid {
		return TaskResource{}, ErrNotFound
	}
	if (params.Snooze != nil || params.Unsnooze) && row.ArchivedAt.Valid {
		return TaskResource{}, ErrNotFound
	}
	// Check Workspace ownership above before If-Match to avoid existence oracles.
	if err := checkETag(params.IfMatch, TaskETag(row.ID, row.Version), true); err != nil {
		return TaskResource{}, err
	}
	validatedSnooze, err := validateUpdateMoveAndSnoozeParams(params)
	if err != nil {
		return TaskResource{}, err
	}

	st := newTaskUpdateState(row)
	if err := applyUpdateCoreFields(&st, params); err != nil {
		return TaskResource{}, err
	}
	if err := applyUpdateScheduleFields(&st, params); err != nil {
		return TaskResource{}, err
	}

	st.today, st.loc, st.resolvedFollowTZ = s.resolveFollowTodayAndLoc(ctx, workspaceID, row.FollowTimezone, params.Timezone)
	st.wasReturned = IsReturnedRecurring(row, st.today)

	if err := applyUpdateRecurrenceFields(&st, params); err != nil {
		return TaskResource{}, err
	}
	if err := s.applyUpdateFollowFieldsTx(ctx, q, workspaceID, &st, params); err != nil {
		return TaskResource{}, err
	}
	followChanged := st.followChanged()

	st.nowStr = db.FormatTime(s.clock.Now().UTC())
	if err := s.applyUpdateColumnAndCompletionTx(ctx, q, workspaceID, &st, params); err != nil {
		return TaskResource{}, err
	}
	if err := applyUpdateSnoozeFields(&st, params, validatedSnooze); err != nil {
		return TaskResource{}, err
	}
	s.recomputeRestingReturnDateTx(ctx, q, workspaceID, &st, params)

	var normalizedTags []string
	if params.Tags != nil {
		normalizedTags, err = normalizeTaskTags(*params.Tags)
		if err != nil {
			return TaskResource{}, err
		}
	}

	preparedLinks, replaceLinks, err := prepareUpdateLinksTx(ctx, q, workspaceID, row.ID, params.Links, st.autoLinkEventID, st.autoLinkContactID, st.followEventUID)
	if err != nil {
		return TaskResource{}, err
	}

	preparedWaiting, replaceWaiting, err := s.prepareUpdateWaitingOnTx(ctx, q, workspaceID, row.ID, params.WaitingOn)
	if err != nil {
		return TaskResource{}, err
	}

	rem, err := s.resolveUpdateReminder(ctx, workspaceID, &st, params.Reminder)
	if err != nil {
		return TaskResource{}, err
	}

	updated, err := q.UpdateTask(ctx, sqlcgen.UpdateTaskParams{
		ColumnID:             st.columnID,
		PreviousColumnID:     st.previousColumnID,
		Position:             st.position,
		Title:                st.title,
		Description:          st.description,
		Priority:             st.priority,
		DueDate:              st.dueDate,
		DueTime:              st.dueTime,
		ScheduledDueDate:     st.schedDueDate,
		ScheduledDueTime:     st.schedDueTime,
		StartDate:            st.startDate,
		RecurrenceFreq:       st.recFreq,
		RecurrenceInterval:   st.recInterval,
		RecurrenceWeekdays:   st.recWeekdays,
		ShowDaysBeforeDue:    st.showDays,
		ReturnDate:           st.returnDate,
		RecurrenceAnchorDate: st.recAnchor,
		CompletedAt:          st.completedAt,
		UpdatedAt:            st.nowStr,
		WorkspaceID:          workspaceID,
		ID:                   row.ID,
	})
	if err != nil {
		return TaskResource{}, fmt.Errorf("tasks: update task: %w", err)
	}
	if rem.changed {
		updated, err = q.UpdateTaskReminder(ctx, sqlcgen.UpdateTaskReminderParams{
			ReminderKind:          rem.kind,
			ReminderOffsetMinutes: rem.offset,
			ReminderTime:          rem.time,
			WorkspaceID:           workspaceID,
			ID:                    row.ID,
		})
		if err != nil {
			return TaskResource{}, fmt.Errorf("tasks: update task reminder: %w", err)
		}
	}
	if followChanged {
		updated, err = q.UpdateTaskFollowFields(ctx, sqlcgen.UpdateTaskFollowFieldsParams{
			FollowKind:           st.followKind,
			FollowEventID:        st.followEventID,
			FollowEventUid:       st.followEventUID,
			FollowContactID:      st.followContactID,
			FollowShowDaysBefore: st.followShowDaysBefore,
			FollowEventDeleted:   st.followEventDeleted,
			FollowTimezone:       st.followTimezone,
			WorkspaceID:          workspaceID,
			ID:                   row.ID,
		})
		if err != nil {
			return TaskResource{}, fmt.Errorf("tasks: update task follow fields: %w", err)
		}
	}
	if rem.changed || rem.scheduleChanged {
		if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, row.ID); err != nil {
			return TaskResource{}, err
		}
	}
	if params.Tags != nil {
		if _, err := s.replaceTaskTagsTx(ctx, q, workspaceID, updated.ID, normalizedTags, st.nowStr); err != nil {
			return TaskResource{}, err
		}
	}
	if replaceLinks {
		if err := replaceTaskLinksTx(ctx, q, workspaceID, updated.ID, preparedLinks, st.nowStr); err != nil {
			return TaskResource{}, err
		}
	}
	if replaceWaiting {
		if err := replaceTaskWaitingOnTx(ctx, q, workspaceID, updated.ID, preparedWaiting, st.nowStr); err != nil {
			return TaskResource{}, err
		}
	}
	if err := s.indexTaskTx(ctx, q, updated); err != nil {
		return TaskResource{}, err
	}
	if err := s.syncTaskDAVTx(ctx, q, updated, false); err != nil {
		return TaskResource{}, err
	}
	if err := s.recordTaskChangeTx(ctx, q, workspaceID, updated.ID, updated.ParentID.String, TaskETag(updated.ID, updated.Version), wsync.OpUpsert); err != nil {
		return TaskResource{}, err
	}
	if !row.ParentID.Valid && st.wasReturned {
		if err := s.resetSubtasksOnReturnTx(ctx, q, workspaceID, row.ID, st.columnID, st.nowStr); err != nil {
			return TaskResource{}, err
		}
	}
	if !row.ParentID.Valid && st.movedIntoDone {
		cascaded, err := s.cascadeCompleteSubtasksTx(ctx, q, workspaceID, row.ID, st.columnID, st.nowStr)
		if err != nil {
			return TaskResource{}, err
		}
		if err := s.clearTaskReminderPushesTx(ctx, q, workspaceID, cascaded...); err != nil {
			return TaskResource{}, err
		}
		completedIDs := append([]string{row.ID}, cascaded...)
		touched, err := s.clearWaitingOnBlockedByTasksTx(ctx, q, workspaceID, st.nowStr, completedIDs...)
		if err != nil {
			return TaskResource{}, err
		}
		if tRow, ok := touched[updated.ID]; ok {
			updated = tRow
		}
	}
	if !row.ParentID.Valid && st.columnID != row.ColumnID {
		if err := s.syncSubtaskColumnsTx(ctx, q, workspaceID, row.ID, st.columnID, st.nowStr); err != nil {
			return TaskResource{}, err
		}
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
