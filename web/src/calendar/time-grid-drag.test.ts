import { expect, it } from 'vitest';
import { tasksCalendar, type ScheduledTask } from './dates';
import { findMonthDropDay, proposedTaskSnooze } from './time-grid-drag';

function makeScheduledTask(overrides: {
  dueDate: string;
  dueTime?: string;
  overdue?: boolean;
}): ScheduledTask {
  const allDay = !overrides.dueTime;
  const start = allDay ? overrides.dueDate : `${overrides.dueDate}T${overrides.dueTime}:00`;
  return {
    kind: 'task',
    task: {
      id: 'tsk_1',
      ref: 'T-01',
      task_number: 1,
      column_id: 'col_inbox',
      position: 'a0',
      title: 'Pay rent',
      description: '',
      priority: 'none',
      due_date: overrides.dueDate,
      due_time: overrides.dueTime,
      has_recurrence: false,
      version: 1,
      etag: 'W/"1"',
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
    },
    event: { id: 'tsk_1', summary: 'Pay rent', start },
    calendar: tasksCalendar,
    start,
    end: start,
    firstDay: overrides.dueDate,
    lastDay: overrides.dueDate,
    allDay,
    done: false,
    overdue: Boolean(overrides.overdue),
  };
}

it('snaps a timed task dragged to another day and time in 15-minute increments', () => {
  const item = makeScheduledTask({ dueDate: '2026-12-06', dueTime: '10:00' });
  // Pointer grabbed 5 minutes into the 10:00 chip and moved +92 minutes onto the next day -> 11:30.
  const result = proposedTaskSnooze(
    item,
    { kind: 'timed', day: '2026-12-06', minute: 605 },
    { kind: 'timed', day: '2026-12-07', minute: 697 },
  );
  expect(result.changed).toBe(true);
  expect(result.dueDate).toBe('2026-12-07');
  expect(result.dueTime).toBe('11:30');
  expect(result.preview).toEqual({
    kind: 'timed',
    day: '2026-12-07',
    start: 11 * 60 + 30,
    end: 11 * 60 + 45,
    color: tasksCalendar.color,
    isTask: true,
  });
});

it('treats a tiny unsnapped nudge on the same day as unchanged', () => {
  const item = makeScheduledTask({ dueDate: '2026-12-06', dueTime: '10:00' });
  const result = proposedTaskSnooze(
    item,
    { kind: 'timed', day: '2026-12-06', minute: 605 },
    { kind: 'timed', day: '2026-12-06', minute: 610 },
  );
  expect(result.changed).toBe(false);
  expect(result.dueDate).toBe('2026-12-06');
  expect(result.dueTime).toBe('10:00');
});

it('clears due_time when a timed task is dragged into the all-day strip', () => {
  const item = makeScheduledTask({ dueDate: '2026-12-06', dueTime: '14:00', overdue: true });
  const result = proposedTaskSnooze(
    item,
    { kind: 'timed', day: '2026-12-06', minute: 840 },
    { kind: 'allDay', day: '2026-12-08', minute: 0 },
  );
  expect(result.changed).toBe(true);
  expect(result.dueDate).toBe('2026-12-08');
  expect(result.dueTime).toBe('');
  expect(result.preview).toEqual({
    kind: 'allDay',
    day: '2026-12-08',
    color: 'var(--status-err)',
    isTask: true,
  });
});

it('snoozes a date-only task across days in the all-day strip and onto a timed slot', () => {
  const item = makeScheduledTask({ dueDate: '2026-12-06' });

  const sameDay = proposedTaskSnooze(
    item,
    { kind: 'allDay', day: '2026-12-06', minute: 0 },
    { kind: 'allDay', day: '2026-12-06', minute: 0 },
  );
  expect(sameDay.changed).toBe(false);

  const nextDay = proposedTaskSnooze(
    item,
    { kind: 'allDay', day: '2026-12-06', minute: 0 },
    { kind: 'allDay', day: '2026-12-09', minute: 0 },
  );
  expect(nextDay.changed).toBe(true);
  expect(nextDay.dueDate).toBe('2026-12-09');
  expect(nextDay.dueTime).toBeUndefined();

  const ontoTimed = proposedTaskSnooze(
    item,
    { kind: 'allDay', day: '2026-12-06', minute: 0 },
    { kind: 'timed', day: '2026-12-07', minute: 15 * 60 + 22 },
  );
  expect(ontoTimed.changed).toBe(true);
  expect(ontoTimed.dueDate).toBe('2026-12-07');
  expect(ontoTimed.dueTime).toBe('15:15');
  expect(ontoTimed.preview).toEqual({
    kind: 'timed',
    day: '2026-12-07',
    start: 15 * 60 + 15,
    end: 15 * 60 + 30,
    color: tasksCalendar.color,
    isTask: true,
  });
});

it('resolves the underlying .calendar-month-day[data-calendar-day] even when a spanning bar overlay sits above it', () => {
  const dayCell = {
    dataset: { calendarDay: '2027-03-17' },
    closest(selector: string) {
      return selector === '.calendar-month-day[data-calendar-day]' ? dayCell : null;
    },
  } as unknown as HTMLElement;
  const spanButton = {
    closest() {
      return null;
    },
  } as unknown as Element;
  const outsideCell = {
    dataset: { calendarDay: '2027-03-18' },
    closest(selector: string) {
      return selector === '.calendar-month-day[data-calendar-day]' ? outsideCell : null;
    },
  } as unknown as HTMLElement;
  const container = {
    contains(node: Node | null) {
      return node === spanButton || node === (dayCell as unknown as Node);
    },
  } as unknown as Element;

  // Pointer hits the spanning overlay button first, then the day cell underneath.
  expect(findMonthDropDay(container, [spanButton, dayCell])).toBe('2027-03-17');
  // Elements outside the grid container are ignored.
  expect(findMonthDropDay(container, [outsideCell])).toBeUndefined();
});
