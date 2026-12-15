package tasks_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/tasks"
)

func strPtr(s string) *string { return &s }

func TestUpdateTaskAtomicFieldsMoveAndSnoozeSingleETag(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 9, 10, 0, 0, 0, time.UTC)
	h := newTaskDAVHarness(t, now)
	ctx := t.Context()
	ws := h.principal.WorkspaceID

	// Create a second active column ("Doing") and seed two cards in it so we
	// can assert exact between-sibling positioning during the atomic update.
	var doingCol tasks.ColumnResource
	var cardB, cardC, target, sub tasks.TaskResource
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		doingCol, err = h.svc.CreateColumnTx(ctx, q, ws, tasks.CreateColumnParams{Name: "Doing"})
		if err != nil {
			return err
		}
		cardB, err = h.svc.CreateTaskTx(ctx, q, ws, tasks.CreateTaskParams{
			Title:     "Card B",
			ColumnID:  doingCol.ID,
			Placement: "bottom",
		})
		if err != nil {
			return err
		}
		cardC, err = h.svc.CreateTaskTx(ctx, q, ws, tasks.CreateTaskParams{
			Title:     "Card C",
			ColumnID:  doingCol.ID,
			Placement: "bottom",
		})
		if err != nil {
			return err
		}
		target, err = h.svc.CreateTaskTx(ctx, q, ws, tasks.CreateTaskParams{
			Title:       "Draft launch notes",
			Description: "Initial draft",
			Priority:    "low",
			ColumnID:    h.inboxID,
			DueDate:     strPtr("2026-12-15"),
			DueTime:     strPtr("09:00"),
			Tags:        []string{"launch"},
		})
		if err != nil {
			return err
		}
		sub, err = h.svc.CreateTaskTx(ctx, q, ws, tasks.CreateTaskParams{
			Title:    "Proofread section 1",
			ParentID: target.ID,
		})
		return err
	}); err != nil {
		t.Fatalf("seed tasks: %v", err)
	}

	origVersion := target.Version
	origETag := target.ETag

	// Single atomic UpdateTask: update fields + tags, move to Doing between B and C,
	// and snooze due_date/due_time under one required IfMatch check.
	snoozeTime := "14:30"
	tags := []string{"launch", "urgent"}
	updated, err := h.svc.UpdateTask(ctx, h.principal, target.Ref, tasks.UpdateTaskParams{
		Title:       strPtr("Finalize launch notes"),
		Description: strPtr("Ready for review"),
		Priority:    strPtr("high"),
		Tags:        &tags,
		ColumnID:    strPtr(doingCol.ID),
		AfterID:     strPtr(cardB.ID),
		BeforeID:    strPtr(cardC.ID),
		Snooze: &tasks.UpdateTaskSnoozeParams{
			DueDate: "2026-12-20",
			DueTime: &snoozeTime,
		},
		IfMatch: origETag,
	})
	if err != nil {
		t.Fatalf("atomic UpdateTask (edit+move+snooze): %v", err)
	}

	if updated.Version != origVersion+1 {
		t.Fatalf("version = %d, want %d (single atomic bump)", updated.Version, origVersion+1)
	}
	if updated.ETag == origETag {
		t.Fatalf("expected ETag to advance from %q", origETag)
	}
	if updated.Title != "Finalize launch notes" || updated.Description != "Ready for review" || updated.Priority != "high" {
		t.Fatalf("unexpected fields after atomic update: %+v", updated)
	}
	if len(updated.Tags) != 2 || updated.Tags[0] != "launch" || updated.Tags[1] != "urgent" {
		t.Fatalf("unexpected tags after atomic update: %+v", updated.Tags)
	}
	if updated.ColumnID != doingCol.ID {
		t.Fatalf("column_id = %q, want %q", updated.ColumnID, doingCol.ID)
	}
	if !(cardB.Position < updated.Position && updated.Position < cardC.Position) {
		t.Fatalf("expected position strictly between B (%q) and C (%q), got %q", cardB.Position, cardC.Position, updated.Position)
	}
	if updated.DueDate == nil || *updated.DueDate != "2026-12-20" || updated.DueTime == nil || *updated.DueTime != "14:30" {
		t.Fatalf("unexpected snoozed due date/time: date=%v time=%v", updated.DueDate, updated.DueTime)
	}
	if updated.ScheduledDueDate == nil || *updated.ScheduledDueDate != "2026-12-15" || updated.ScheduledDueTime == nil || *updated.ScheduledDueTime != "09:00" {
		t.Fatalf("expected scheduled due preserved across snooze: date=%v time=%v", updated.ScheduledDueDate, updated.ScheduledDueTime)
	}

	// Subtask followed parent into Doing.
	subAfter, err := h.svc.GetTask(ctx, ws, sub.ID)
	if err != nil {
		t.Fatalf("GetTask subtask: %v", err)
	}
	if subAfter.ColumnID != doingCol.ID {
		t.Fatalf("subtask column_id = %q, want %q", subAfter.ColumnID, doingCol.ID)
	}

	// Second atomic UpdateTask: same-column reorder before B + unsnooze + priority change under the new ETag.
	unsnoozed, err := h.svc.UpdateTask(ctx, h.principal, target.ID, tasks.UpdateTaskParams{
		Priority: strPtr("medium"),
		BeforeID: strPtr(cardB.ID),
		Unsnooze: true,
		IfMatch:  updated.ETag,
	})
	if err != nil {
		t.Fatalf("atomic UpdateTask (reorder+unsnooze): %v", err)
	}
	if unsnoozed.Version != updated.Version+1 {
		t.Fatalf("version = %d, want %d", unsnoozed.Version, updated.Version+1)
	}
	if unsnoozed.Priority != "medium" {
		t.Fatalf("priority = %q, want medium", unsnoozed.Priority)
	}
	if !(unsnoozed.Position < cardB.Position) {
		t.Fatalf("expected position strictly before B (%q), got %q", cardB.Position, unsnoozed.Position)
	}
	if unsnoozed.DueDate == nil || *unsnoozed.DueDate != "2026-12-15" || unsnoozed.DueTime == nil || *unsnoozed.DueTime != "09:00" {
		t.Fatalf("expected unsnooze to restore scheduled due 2026-12-15 09:00, got date=%v time=%v", unsnoozed.DueDate, unsnoozed.DueTime)
	}
}

func TestUpdateTaskAtomicUnsnoozeUndatedTaskAndSubtaskReorder(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 9, 10, 0, 0, 0, time.UTC)
	h := newTaskDAVHarness(t, now)
	ctx := t.Context()
	ws := h.principal.WorkspaceID

	var undated, sub1, sub2 tasks.TaskResource
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		undated, err = h.svc.CreateTaskTx(ctx, q, ws, tasks.CreateTaskParams{
			Title:    "Someday task",
			ColumnID: h.inboxID,
		})
		if err != nil {
			return err
		}
		sub1, err = h.svc.CreateTaskTx(ctx, q, ws, tasks.CreateTaskParams{
			Title:    "First subtask",
			ParentID: undated.ID,
		})
		if err != nil {
			return err
		}
		sub2, err = h.svc.CreateTaskTx(ctx, q, ws, tasks.CreateTaskParams{
			Title:    "Second subtask",
			ParentID: undated.ID,
		})
		return err
	}); err != nil {
		t.Fatalf("seed tasks: %v", err)
	}

	// Snooze undated task -> gets due_date without setting scheduled_due_date.
	snoozed, err := h.svc.UpdateTask(ctx, h.principal, undated.ID, tasks.UpdateTaskParams{
		Snooze:  &tasks.UpdateTaskSnoozeParams{DueDate: "2026-12-22"},
		IfMatch: undated.ETag,
	})
	if err != nil {
		t.Fatalf("snooze undated task: %v", err)
	}
	if snoozed.DueDate == nil || *snoozed.DueDate != "2026-12-22" || snoozed.ScheduledDueDate != nil {
		t.Fatalf("unexpected snoozed undated state: due=%v sched=%v", snoozed.DueDate, snoozed.ScheduledDueDate)
	}

	// Unsnooze restores it to undated (due_date cleared).
	restored, err := h.svc.UpdateTask(ctx, h.principal, undated.ID, tasks.UpdateTaskParams{
		Unsnooze: true,
		IfMatch:  snoozed.ETag,
	})
	if err != nil {
		t.Fatalf("unsnooze undated task: %v", err)
	}
	if restored.DueDate != nil || restored.DueTime != nil || restored.ScheduledDueDate != nil {
		t.Fatalf("expected undated after unsnooze, got due=%v time=%v sched=%v", restored.DueDate, restored.DueTime, restored.ScheduledDueDate)
	}

	// Subtask atomic rename + reorder before sub1 in one single-ETag write.
	reordered, err := h.svc.UpdateTask(ctx, h.principal, sub2.ID, tasks.UpdateTaskParams{
		Title:    strPtr("Promoted first subtask"),
		BeforeID: strPtr(sub1.ID),
		IfMatch:  sub2.ETag,
	})
	if err != nil {
		t.Fatalf("reorder subtask: %v", err)
	}
	if reordered.Title != "Promoted first subtask" || !(reordered.Position < sub1.Position) {
		t.Fatalf("expected sub2 before sub1 (%q), got pos=%q title=%q", sub1.Position, reordered.Position, reordered.Title)
	}
}

func TestUpdateTaskAtomicConflictValidationAndRollback(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 9, 10, 0, 0, 0, time.UTC)
	h := newTaskDAVHarness(t, now)
	ctx := t.Context()
	ws := h.principal.WorkspaceID

	var doingCol tasks.ColumnResource
	var taskA, otherColTask, archivedTask tasks.TaskResource
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		doingCol, err = h.svc.CreateColumnTx(ctx, q, ws, tasks.CreateColumnParams{Name: "Doing"})
		if err != nil {
			return err
		}
		taskA, err = h.svc.CreateTaskTx(ctx, q, ws, tasks.CreateTaskParams{
			Title:    "Original title",
			ColumnID: h.inboxID,
			DueDate:  strPtr("2026-12-15"),
		})
		if err != nil {
			return err
		}
		otherColTask, err = h.svc.CreateTaskTx(ctx, q, ws, tasks.CreateTaskParams{
			Title:    "In Doing",
			ColumnID: doingCol.ID,
		})
		if err != nil {
			return err
		}
		archivedTask, err = h.svc.CreateTaskTx(ctx, q, ws, tasks.CreateTaskParams{
			Title:    "Already archived",
			ColumnID: h.inboxID,
		})
		if err != nil {
			return err
		}
		archivedTask, err = h.svc.ArchiveTaskTx(ctx, q, ws, archivedTask.ID, archivedTask.ETag)
		return err
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}

	// 1. Missing If-Match -> ErrPreconditionRequired.
	if _, err := h.svc.UpdateTask(ctx, h.principal, taskA.ID, tasks.UpdateTaskParams{
		Title: strPtr("Should fail"),
	}); !errors.Is(err, tasks.ErrPreconditionRequired) {
		t.Fatalf("missing IfMatch: got %v, want ErrPreconditionRequired", err)
	}

	// 2. Stale If-Match -> VersionConflictError with CurrentETag.
	staleETag := tasks.TaskETag(taskA.ID, taskA.Version+99)
	_, err := h.svc.UpdateTask(ctx, h.principal, taskA.ID, tasks.UpdateTaskParams{
		Title:   strPtr("Should conflict"),
		Snooze:  &tasks.UpdateTaskSnoozeParams{DueDate: "2026-12-20"},
		IfMatch: staleETag,
	})
	var conflictErr *tasks.VersionConflictError
	if !errors.As(err, &conflictErr) || conflictErr.CurrentETag != taskA.ETag {
		t.Fatalf("stale IfMatch: got %v, want VersionConflictError(CurrentETag=%q)", err, taskA.ETag)
	}

	// 3. Conflicting parameter combinations fail with ErrValidation.
	validationCases := []struct {
		name   string
		params tasks.UpdateTaskParams
	}{
		{
			name: "snooze_and_unsnooze",
			params: tasks.UpdateTaskParams{
				Snooze:   &tasks.UpdateTaskSnoozeParams{DueDate: "2026-12-20"},
				Unsnooze: true,
				IfMatch:  taskA.ETag,
			},
		},
		{
			name: "snooze_and_due_date",
			params: tasks.UpdateTaskParams{
				DueDate: strPtr("2026-12-18"),
				Snooze:  &tasks.UpdateTaskSnoozeParams{DueDate: "2026-12-20"},
				IfMatch: taskA.ETag,
			},
		},
		{
			name: "unsnooze_and_due_time",
			params: tasks.UpdateTaskParams{
				DueTime:  strPtr("10:00"),
				Unsnooze: true,
				IfMatch:  taskA.ETag,
			},
		},
		{
			name: "invalid_snooze_date",
			params: tasks.UpdateTaskParams{
				Snooze:  &tasks.UpdateTaskSnoozeParams{DueDate: "not-a-date"},
				IfMatch: taskA.ETag,
			},
		},
		{
			name: "invalid_placement",
			params: tasks.UpdateTaskParams{
				Placement: "middle",
				IfMatch:   taskA.ETag,
			},
		},
		{
			name: "before_id_in_wrong_column_rolls_back_fields_and_snooze",
			params: tasks.UpdateTaskParams{
				Title:    strPtr("Mutated title that must roll back"),
				BeforeID: strPtr(otherColTask.ID), // otherColTask is in Doing, taskA stays in Inbox
				Snooze:   &tasks.UpdateTaskSnoozeParams{DueDate: "2026-12-25"},
				IfMatch:  taskA.ETag,
			},
		},
		{
			name: "move_into_done_with_snooze",
			params: tasks.UpdateTaskParams{
				ColumnID: strPtr(h.doneID),
				Snooze:   &tasks.UpdateTaskSnoozeParams{DueDate: "2026-12-25"},
				IfMatch:  taskA.ETag,
			},
		},
		{
			name: "move_into_done_with_unsnooze",
			params: tasks.UpdateTaskParams{
				ColumnID: strPtr(h.doneID),
				Unsnooze: true,
				IfMatch:  taskA.ETag,
			},
		},
	}
	for _, tc := range validationCases {
		if _, err := h.svc.UpdateTask(ctx, h.principal, taskA.ID, tc.params); !errors.Is(err, tasks.ErrValidation) {
			t.Fatalf("%s: got %v, want ErrValidation", tc.name, err)
		}
	}

	// 3b. Real SQL write rollback: moving taskA into Doing triggers a sibling rebalance write
	// because a fresh-arrival task is in Doing, and an invalid link then fails later in the
	// same WriteTx — verify BOTH taskA and the rebalanced sibling are rolled back cleanly.
	var freshArrival tasks.TaskResource
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		freshArrival, err = h.svc.CreateTaskTx(ctx, q, ws, tasks.CreateTaskParams{
			Title:     "Fresh arrival card",
			ColumnID:  doingCol.ID,
			StartDate: strPtr("2026-12-10"),
		})
		return err
	}); err != nil {
		t.Fatalf("seed fresh arrival: %v", err)
	}
	// Advance clock to StartDate so freshArrival triggers sibling rebalance inside computePositionTx.
	h.clk.Set(time.Date(2026, 12, 10, 12, 0, 0, 0, time.UTC))
	badLinks := []tasks.TaskLinkInput{{Kind: tasks.LinkKindTask, TargetID: "tsk_nonexistent"}}
	if _, err := h.svc.UpdateTask(ctx, h.principal, taskA.ID, tasks.UpdateTaskParams{
		Title:    strPtr("Must roll back after rebalance"),
		ColumnID: strPtr(doingCol.ID),
		BeforeID: strPtr(otherColTask.ID),
		Snooze:   &tasks.UpdateTaskSnoozeParams{DueDate: "2026-12-25"},
		Links:    &badLinks,
		IfMatch:  taskA.ETag,
	}); err == nil {
		t.Fatal("expected error when link target does not exist")
	}
	freshAfter, err := h.svc.GetTask(ctx, ws, freshArrival.ID)
	if err != nil {
		t.Fatalf("GetTask freshArrival: %v", err)
	}
	if freshAfter.Version != freshArrival.Version || freshAfter.Position != freshArrival.Position {
		t.Fatalf("sibling rebalance was not rolled back: before=(v%d, %q) after=(v%d, %q)",
			freshArrival.Version, freshArrival.Position, freshAfter.Version, freshAfter.Position)
	}

	// 4. Snoozing or unsnoozing an archived task returns ErrNotFound.
	if _, err := h.svc.UpdateTask(ctx, h.principal, archivedTask.ID, tasks.UpdateTaskParams{
		Snooze:  &tasks.UpdateTaskSnoozeParams{DueDate: "2026-12-25"},
		IfMatch: archivedTask.ETag,
	}); !errors.Is(err, tasks.ErrNotFound) {
		t.Fatalf("snooze archived task: got %v, want ErrNotFound", err)
	}
	if _, err := h.svc.UpdateTask(ctx, h.principal, archivedTask.ID, tasks.UpdateTaskParams{
		Unsnooze: true,
		IfMatch:  archivedTask.ETag,
	}); !errors.Is(err, tasks.ErrNotFound) {
		t.Fatalf("unsnooze archived task: got %v, want ErrNotFound", err)
	}

	// Verify taskA is completely untouched after all failed attempts (atomic rollback).
	after, err := h.svc.GetTask(ctx, ws, taskA.ID)
	if err != nil {
		t.Fatalf("GetTask after failures: %v", err)
	}
	if after.Version != taskA.Version || after.ETag != taskA.ETag || after.Title != "Original title" ||
		after.ColumnID != h.inboxID || after.DueDate == nil || *after.DueDate != "2026-12-15" {
		t.Fatalf("taskA mutated despite failed updates: %+v", after)
	}
}
