package tasks

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func applyUpdateCoreFields(st *taskUpdateState, params UpdateTaskParams) error {
	if params.Title != nil {
		trimmed := strings.TrimSpace(*params.Title)
		if trimmed == "" {
			return fmt.Errorf("%w: title cannot be empty", ErrValidation)
		}
		if len(trimmed) > 500 {
			return fmt.Errorf("%w: title exceeds 500 characters", ErrValidation)
		}
		st.title = trimmed
	}
	if params.Description != nil {
		st.description = *params.Description
	}
	if params.Priority != nil {
		priority, err := validatePriority(*params.Priority)
		if err != nil {
			return err
		}
		st.priority = priority
	}
	return nil
}

func applyUpdateScheduleFields(st *taskUpdateState, params UpdateTaskParams) error {
	if params.DueDate != nil {
		raw := strings.TrimSpace(*params.DueDate)
		if raw == "" {
			st.dueDate = sql.NullString{}
			st.dueTime = sql.NullString{}
			st.schedDueDate = sql.NullString{}
			st.schedDueTime = sql.NullString{}
		} else {
			d, err := validateDate(raw)
			if err != nil {
				return err
			}
			st.dueDate = sql.NullString{String: d, Valid: true}
			st.schedDueDate = st.dueDate
		}
	}
	if params.DueTime != nil {
		raw := strings.TrimSpace(*params.DueTime)
		if raw == "" {
			st.dueTime = sql.NullString{}
			st.schedDueTime = sql.NullString{}
		} else {
			if !st.dueDate.Valid {
				return fmt.Errorf("%w: due_time requires due_date", ErrValidation)
			}
			tm, err := validateTime(raw)
			if err != nil {
				return err
			}
			st.dueTime = sql.NullString{String: tm, Valid: true}
			st.schedDueTime = st.dueTime
		}
	}
	if params.StartDate != nil {
		raw := strings.TrimSpace(*params.StartDate)
		if raw == "" {
			st.startDate = sql.NullString{}
		} else {
			sd, err := validateDate(raw)
			if err != nil {
				return err
			}
			st.startDate = sql.NullString{String: sd, Valid: true}
		}
	}
	return nil
}

func applyUpdateRecurrenceFields(st *taskUpdateState, params UpdateTaskParams) error {
	if params.Recurrence != nil {
		rule, rErr := NormalizeRecurrence(*params.Recurrence)
		if rErr != nil {
			return rErr
		}
		if rule != nil && st.row.ParentID.Valid {
			return fmt.Errorf("%w: subtasks cannot repeat", ErrValidation)
		}
		st.recFreq, st.recInterval, st.recWeekdays, st.showDays = recurrenceToRowColumns(rule)
		if rule == nil {
			st.returnDate = sql.NullString{}
			st.recAnchor = sql.NullString{}
		} else {
			st.recAnchor = st.schedDueDate
			// Enabling recurrence switches "Show on Board from" to the repeat return schedule;
			// clear any previously stored one-off start_date unless caller explicitly passed one.
			if params.StartDate == nil {
				st.startDate = sql.NullString{}
			}
		}
	} else if params.DueDate != nil && st.hasRecurrence() {
		st.recAnchor = st.schedDueDate
	}
	if st.hasRecurrence() {
		if !st.dueDate.Valid {
			return fmt.Errorf("%w: recurring tasks require a due_date", ErrValidation)
		}
		if st.startDate.Valid {
			return fmt.Errorf("%w: recurring tasks cannot set start_date", ErrValidation)
		}
	}
	return nil
}

func (s *Service) applyUpdateFollowFieldsTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, st *taskUpdateState, params UpdateTaskParams) error {
	if params.Follow == nil {
		if st.row.FollowKind == FollowKindEvent || st.row.FollowKind == FollowKindBirthday || st.row.FollowEventDeleted != 0 {
			if params.DueDate != nil || params.DueTime != nil || (params.Recurrence != nil && st.hasRecurrence()) {
				// Story 70 & heal-safety: editing a following or event-deleted task's due date
				// or setting a manual repeat permanently clears follow state and prevents future
				// UID re-attaches from overriding the user's own schedule.
				st.clearFollowFields()
			}
		}
		return nil
	}

	kind := strings.ToLower(strings.TrimSpace(params.Follow.Kind))
	if kind == "" || kind == FollowKindNone {
		st.clearFollowFields()
		return nil
	}
	if st.row.ParentID.Valid {
		return fmt.Errorf("%w: subtasks cannot follow events or birthdays", ErrValidation)
	}
	if params.Recurrence != nil && st.hasRecurrence() {
		return fmt.Errorf("%w: following tasks cannot set manual recurrence", ErrValidation)
	}

	switch kind {
	case FollowKindEvent:
		resolved, fErr := s.resolveEventFollowInputTx(ctx, q, workspaceID, *params.Follow, st.today, st.loc)
		if fErr != nil || resolved == nil {
			return fErr
		}
		sameTarget := st.row.FollowKind == FollowKindEvent &&
			st.row.FollowEventID.Valid && st.row.FollowEventID.String == resolved.Event.ID &&
			st.row.DueDate.Valid &&
			params.DueDate == nil && params.DueTime == nil
		// Switching to event-following replaces any manual recurrence.
		st.clearManualRecurrence()
		st.followKind = FollowKindEvent
		st.followEventID = sql.NullString{String: resolved.Event.ID, Valid: true}
		st.followEventUID = nullStrIfNonEmpty(resolved.Event.Uid)
		st.followContactID = sql.NullString{}
		st.followShowDaysBefore = resolved.ShowDaysBefore
		st.followEventDeleted = 0
		st.followTimezone = st.resolvedFollowTZ
		if sameTarget {
			// Only lead-time changed on the same followed event: preserve snooze & cycle.
			applySameFollowTargetStartDate(st)
		} else {
			st.dueDate = resolved.DueDate
			st.dueTime = resolved.DueTime
			st.schedDueDate = resolved.DueDate
			st.schedDueTime = resolved.DueTime
			st.startDate = resolved.StartDate
			st.autoLinkEventID = resolved.Event.ID
		}
	case FollowKindBirthday:
		resolved, fErr := s.resolveBirthdayFollowInputTx(ctx, q, workspaceID, *params.Follow, st.today, st.loc)
		if fErr != nil || resolved == nil {
			return fErr
		}
		sameTarget := st.row.FollowKind == FollowKindBirthday &&
			st.row.FollowContactID.Valid && st.row.FollowContactID.String == resolved.Contact.ID &&
			st.row.DueDate.Valid &&
			params.DueDate == nil && params.DueTime == nil
		// Switching to birthday-following replaces any manual recurrence.
		st.clearManualRecurrence()
		st.followKind = FollowKindBirthday
		st.followEventID = sql.NullString{}
		st.followEventUID = sql.NullString{}
		st.followContactID = sql.NullString{String: resolved.Contact.ID, Valid: true}
		st.followShowDaysBefore = resolved.ShowDaysBefore
		st.followEventDeleted = 0
		st.followTimezone = st.resolvedFollowTZ
		if sameTarget {
			applySameFollowTargetStartDate(st)
		} else {
			st.dueDate = resolved.DueDate
			st.dueTime = sql.NullString{}
			st.schedDueDate = resolved.DueDate
			st.schedDueTime = sql.NullString{}
			st.startDate = resolved.StartDate
			st.autoLinkContactID = resolved.Contact.ID
		}
	default:
		return fmt.Errorf("%w: unsupported follow kind %q", ErrValidation, params.Follow.Kind)
	}
	return nil
}

func applySameFollowTargetStartDate(st *taskUpdateState) {
	baseDue := st.schedDueDate
	if !baseDue.Valid || strings.TrimSpace(baseDue.String) == "" {
		baseDue = st.dueDate
	}
	if !st.row.CompletedAt.Valid || st.wasReturned {
		st.startDate = computeFollowStartDate(baseDue.String, st.followShowDaysBefore)
	}
}

type validatedSnoozeInput struct {
	dueDate         string
	dueTime         string
	hasExplicitTime bool
}

func validateUpdateMoveAndSnoozeParams(params UpdateTaskParams) (validatedSnoozeInput, error) {
	if params.Snooze != nil && params.Unsnooze {
		return validatedSnoozeInput{}, fmt.Errorf("%w: cannot combine snooze and unsnooze", ErrValidation)
	}
	if (params.Snooze != nil || params.Unsnooze) && (params.DueDate != nil || params.DueTime != nil) {
		return validatedSnoozeInput{}, fmt.Errorf("%w: cannot combine snooze or unsnooze with due_date or due_time", ErrValidation)
	}
	if placement := strings.ToLower(strings.TrimSpace(params.Placement)); placement != "" && placement != "top" && placement != "bottom" {
		return validatedSnoozeInput{}, fmt.Errorf("%w: placement must be top or bottom", ErrValidation)
	}
	var out validatedSnoozeInput
	if params.Snooze != nil {
		d, err := validateDate(params.Snooze.DueDate)
		if err != nil {
			return validatedSnoozeInput{}, err
		}
		out.dueDate = d
		if params.Snooze.DueTime != nil {
			out.hasExplicitTime = true
			if trimmed := strings.TrimSpace(*params.Snooze.DueTime); trimmed != "" {
				tm, err := validateTime(trimmed)
				if err != nil {
					return validatedSnoozeInput{}, err
				}
				out.dueTime = tm
			}
		}
	}
	return out, nil
}

func applyUpdateSnoozeFields(st *taskUpdateState, params UpdateTaskParams, snooze validatedSnoozeInput) error {
	if st.movedIntoDone && (params.Snooze != nil || params.Unsnooze) {
		return fmt.Errorf("%w: cannot snooze or unsnooze a task while moving it into Done", ErrValidation)
	}
	if params.Snooze != nil {
		if !st.schedDueDate.Valid && st.dueDate.Valid {
			st.schedDueDate = st.dueDate
			st.schedDueTime = st.dueTime
		}
		st.dueDate = sql.NullString{String: snooze.dueDate, Valid: true}
		if snooze.hasExplicitTime {
			if snooze.dueTime == "" {
				st.dueTime = sql.NullString{}
			} else {
				st.dueTime = sql.NullString{String: snooze.dueTime, Valid: true}
			}
		}
		return nil
	}
	if params.Unsnooze {
		st.dueDate = st.schedDueDate
		st.dueTime = st.schedDueTime
		if st.hasRecurrence() && !st.dueDate.Valid {
			return fmt.Errorf("%w: recurring tasks require a due_date", ErrValidation)
		}
	}
	return nil
}

func (s *Service) applyUpdateColumnAndCompletionTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, st *taskUpdateState, params UpdateTaskParams) error {
	var err error
	beforeID := ""
	if params.BeforeID != nil {
		beforeID = strings.TrimSpace(*params.BeforeID)
	}
	afterID := ""
	if params.AfterID != nil {
		afterID = strings.TrimSpace(*params.AfterID)
	}
	placement := strings.ToLower(strings.TrimSpace(params.Placement))
	targetColID := ""
	if params.ColumnID != nil {
		targetColID = strings.TrimSpace(*params.ColumnID)
	}

	if st.wasReturned {
		st.completedAt = sql.NullString{}
		st.returnDate = sql.NullString{}
		st.previousColumnID = sql.NullString{}
		if !st.row.ParentID.Valid {
			st.columnID, err = resolveRestoredColumnIDTx(ctx, q, workspaceID, st.row.PreviousColumnID)
			if err != nil {
				return err
			}
		}
	}

	repositioning := beforeID != "" || afterID != "" || placement != ""
	if st.row.ParentID.Valid {
		if targetColID != "" && targetColID != st.columnID {
			return fmt.Errorf("%w: subtasks inherit their parent's Column", ErrValidation)
		}
		if repositioning {
			p := placement
			if p == "" {
				p = "bottom"
			}
			st.position, err = s.computePositionTx(ctx, q, workspaceID, st.columnID, st.row.ParentID.String, st.row.ID, beforeID, afterID, p)
			if err != nil {
				return err
			}
		}
		return nil
	}

	if targetColID != "" && targetColID != st.columnID {
		destCol, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
			WorkspaceID: workspaceID,
			ID:          targetColID,
		})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		oldCol, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
			WorkspaceID: workspaceID,
			ID:          st.columnID,
		})
		if err != nil {
			return err
		}
		p := placement
		if p == "" {
			p = "top"
		}
		st.position, err = s.computePositionTx(ctx, q, workspaceID, destCol.ID, "", st.row.ID, beforeID, afterID, p)
		if err != nil {
			return err
		}
		st.columnID = destCol.ID
		if destCol.Role == ColumnRoleDone && oldCol.Role != ColumnRoleDone {
			st.movedIntoDone = true
			st.previousColumnID = sql.NullString{String: oldCol.ID, Valid: true}
			if !st.completedAt.Valid {
				st.completedAt = sql.NullString{String: st.nowStr, Valid: true}
			}
			cand := st.candidateRow()
			if st.hasRecurrence() {
				st.dueDate, st.dueTime, st.schedDueDate, st.schedDueTime, st.returnDate, err = s.applyRecurringCompletionTx(ctx, q, workspaceID, cand, st.today, st.nowStr)
				if err != nil {
					return err
				}
			} else if st.followKind == FollowKindEvent {
				st.dueDate, st.dueTime, st.schedDueDate, st.schedDueTime, st.startDate, st.returnDate, err = s.applyEventFollowCompletionTx(ctx, q, workspaceID, cand, st.today, st.loc, st.nowStr)
				if err != nil {
					return err
				}
			} else if st.followKind == FollowKindBirthday {
				st.dueDate, st.dueTime, st.schedDueDate, st.schedDueTime, st.startDate, st.returnDate, err = s.applyBirthdayFollowCompletionTx(ctx, q, workspaceID, cand, st.today, st.nowStr)
				if err != nil {
					return err
				}
			}
		} else if destCol.Role != ColumnRoleDone && oldCol.Role == ColumnRoleDone && !st.wasReturned {
			wasRepeating := recurrenceFromRow(st.row) != nil || st.row.FollowKind == FollowKindEvent || st.row.FollowKind == FollowKindBirthday
			if st.row.CompletedAt.Valid && wasRepeating && params.DueDate == nil && params.Follow == nil {
				st.dueDate, st.dueTime, st.schedDueDate, st.schedDueTime, err = revertRecurringCompletionTx(ctx, q, workspaceID, st.row)
				if err != nil {
					return err
				}
				if (st.row.FollowKind == FollowKindEvent || st.row.FollowKind == FollowKindBirthday) && params.StartDate == nil {
					baseDue := st.schedDueDate
					if !baseDue.Valid {
						baseDue = st.dueDate
					}
					st.startDate = computeFollowStartDate(baseDue.String, st.followShowDaysBefore)
				}
			} else if st.row.CompletedAt.Valid && wasRepeating {
				_, _, _, _, err = revertRecurringCompletionTx(ctx, q, workspaceID, st.row)
				if err != nil {
					return err
				}
			}
			st.previousColumnID = sql.NullString{}
			st.completedAt = sql.NullString{}
			st.returnDate = sql.NullString{}
		}
		return nil
	}

	if repositioning {
		p := placement
		if p == "" {
			if st.wasReturned {
				p = "top"
			} else {
				p = "bottom"
			}
		}
		st.position, err = s.computePositionTx(ctx, q, workspaceID, st.columnID, "", st.row.ID, beforeID, afterID, p)
		if err != nil {
			return err
		}
	} else if st.wasReturned {
		st.position, err = s.computePositionTx(ctx, q, workspaceID, st.columnID, "", st.row.ID, "", "", "top")
		if err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) recomputeRestingReturnDateTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, st *taskUpdateState, params UpdateTaskParams) {
	if !st.completedAt.Valid || !st.returnDate.Valid || !st.dueDate.Valid {
		return
	}
	if st.recFreq.Valid && (params.Recurrence != nil || params.DueDate != nil) {
		// Task is resting in Done waiting to return, and user adjusted its
		// recurrence rule or next due date: recompute return_date to stay consistent.
		if rule := recurrenceFromRow(st.candidateRow()); rule != nil {
			completedDay := completedDayInLoc(st.completedAt.String, st.today, st.loc)
			weekStart := s.resolveWeekStart(ctx, workspaceID)
			if newRet, cErr := ComputeReturnDate(st.dueDate.String, completedDay, *rule, weekStart); cErr == nil {
				st.returnDate = sql.NullString{String: newRet, Valid: true}
			}
		}
	} else if (st.followKind == FollowKindEvent || st.followKind == FollowKindBirthday) && params.Follow != nil {
		completedDay := completedDayInLoc(st.completedAt.String, st.today, st.loc)
		weekStart := s.resolveWeekStart(ctx, workspaceID)
		if newRet, cErr := computeFollowReturnDate(st.dueDate.String, completedDay, st.followShowDaysBefore, weekStart); cErr == nil {
			st.returnDate = sql.NullString{String: newRet, Valid: true}
		}
	}
}

func completedDayInLoc(completedAt, fallbackToday string, loc *time.Location) string {
	if ts, err := time.Parse(time.RFC3339Nano, completedAt); err == nil {
		return ts.In(loc).Format("2006-01-02")
	}
	return fallbackToday
}

func prepareUpdateLinksTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, taskID string,
	linksParam *[]TaskLinkInput,
	autoLinkEventID, autoLinkContactID string,
	followEventUID sql.NullString,
) ([]preparedTaskLink, bool, error) {
	if linksParam == nil && autoLinkEventID == "" && autoLinkContactID == "" {
		return nil, false, nil
	}
	existingLinks, lErr := q.ListTaskLinksByTask(ctx, sqlcgen.ListTaskLinksByTaskParams{
		WorkspaceID: workspaceID,
		TaskID:      taskID,
	})
	if lErr != nil {
		return nil, false, fmt.Errorf("tasks: list existing links: %w", lErr)
	}
	if linksParam != nil {
		incoming := mergeAutoFollowLinks(*linksParam, autoLinkEventID, autoLinkContactID)
		prepared, err := prepareTaskLinksTx(ctx, q, workspaceID, taskID, incoming, existingLinks)
		return prepared, true, err
	}

	var missing []TaskLinkInput
	if autoLinkEventID != "" {
		hasLink := false
		for _, el := range existingLinks {
			if el.TargetKind == LinkKindEvent && (el.TargetID == autoLinkEventID || (followEventUID.Valid && el.CalendarEventUid == followEventUID.String)) {
				hasLink = true
				break
			}
		}
		if !hasLink {
			missing = append(missing, TaskLinkInput{Kind: LinkKindEvent, TargetID: autoLinkEventID})
		}
	}
	if autoLinkContactID != "" {
		hasLink := false
		for _, el := range existingLinks {
			if el.TargetKind == LinkKindContact && el.TargetID == autoLinkContactID {
				hasLink = true
				break
			}
		}
		if !hasLink {
			missing = append(missing, TaskLinkInput{Kind: LinkKindContact, TargetID: autoLinkContactID})
		}
	}
	if len(missing) == 0 {
		return nil, false, nil
	}
	incoming := make([]TaskLinkInput, 0, len(existingLinks)+len(missing))
	for _, el := range existingLinks {
		incoming = append(incoming, TaskLinkInput{Kind: el.TargetKind, TargetID: el.TargetID})
	}
	incoming = append(incoming, missing...)
	prepared, err := prepareTaskLinksTx(ctx, q, workspaceID, taskID, incoming, existingLinks)
	return prepared, true, err
}

func (s *Service) prepareUpdateWaitingOnTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, taskID string,
	waitingParam *[]TaskWaitingOnInput,
) ([]preparedTaskWaitingOn, bool, error) {
	if waitingParam == nil || !s.taskWaitingEnabled {
		return nil, false, nil
	}
	existingWaiting, wErr := q.ListTaskWaitingOnByTask(ctx, sqlcgen.ListTaskWaitingOnByTaskParams{
		WorkspaceID: workspaceID,
		TaskID:      taskID,
	})
	if wErr != nil {
		return nil, false, fmt.Errorf("tasks: list existing waiting_on: %w", wErr)
	}
	prepared, err := prepareTaskWaitingOnTx(ctx, q, workspaceID, taskID, *waitingParam, existingWaiting)
	return prepared, true, err
}

func (s *Service) resolveUpdateReminder(ctx context.Context, workspaceID string, st *taskUpdateState, input *TaskReminderInput) (reminderUpdate, error) {
	kind, offset, tm, err := resolveReminderOnScheduleChange(
		s.resolveReminderDefaults(ctx, workspaceID),
		st.row.DueDate, st.row.DueTime,
		st.row.ReminderKind, st.row.ReminderOffsetMinutes, st.row.ReminderTime,
		st.dueDate, st.dueTime,
		input,
	)
	if err != nil {
		return reminderUpdate{}, err
	}
	return reminderUpdate{
		kind:   kind,
		offset: offset,
		time:   tm,
		changed: kind != st.row.ReminderKind ||
			offset != st.row.ReminderOffsetMinutes ||
			tm != st.row.ReminderTime,
		scheduleChanged: st.dueDate != st.row.DueDate ||
			st.dueTime != st.row.DueTime ||
			st.movedIntoDone ||
			(!st.wasReturned && (st.completedAt != st.row.CompletedAt || st.returnDate != st.row.ReturnDate)),
	}, nil
}
