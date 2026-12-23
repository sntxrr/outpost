import { describe, expect, it } from 'vitest';
import type { Task } from './api/types';
import { resolveQuickAddCreateExtras } from './quick-add';
import {
  buildBirthdayFollowQuickAddExtra,
  buildEventDeletedTaskNotices,
  buildEventFollowQuickAddExtra,
  deleteContactWithFollowingTasksLabel,
  deleteEventWithFollowingTasksLabel,
  eventDeletedBannerText,
  followDetachPrompt,
  formatFollowLead,
  formatFollowSummary,
} from './follow';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'tsk_1',
    ref: 'T-01',
    task_number: 1,
    column_id: 'col_inbox',
    position: 'a',
    title: 'Sample task',
    description: '',
    priority: 'none',
    has_recurrence: false,
    version: 1,
    etag: 'etag-1',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

describe('event & birthday following helpers', () => {
  it('formats lead-time labels and dialog follow summaries', () => {
    expect(formatFollowLead(undefined)).toBe('On the day');
    expect(formatFollowLead(0)).toBe('On the day');
    expect(formatFollowLead(1)).toBe('1 day before');
    expect(formatFollowLead(3)).toBe('3 days before');
    expect(formatFollowLead(7)).toBe('1 week before');
    expect(formatFollowLead(14)).toBe('2 weeks before');
    expect(formatFollowLead(5)).toBe('5 days before');

    expect(
      formatFollowSummary({
        kind: 'birthday',
        contact_id: 'cnt_1',
        target_title: "Daughter's birthday",
        show_days_before: 7,
        repeating: true,
      }),
    ).toBe("With Daughter's birthday · 1 week before");

    expect(
      formatFollowSummary({
        kind: 'event',
        event_id: 'evt_1',
        target_title: 'Quarterly Review',
        show_days_before: 1,
      }),
    ).toBe('With Quarterly Review · 1 day before');

    expect(
      formatFollowSummary({
        kind: 'event',
        event_id: 'evt_2',
        show_days_before: 0,
      }),
    ).toBe('With event · On the day');
  });

  it('returns the right detach confirmation prompt for events and birthdays', () => {
    expect(followDetachPrompt({ kind: 'event', event_id: 'evt_1' })).toBe(
      'Stop following the event and set your own date?',
    );
    expect(followDetachPrompt({ kind: 'birthday', contact_id: 'cnt_1' })).toBe(
      'Stop following the birthday and set your own date?',
    );
  });

  it('builds selectable Shows lead-time quick-add extras that resolve selected lead time and strip follow when dismissed', () => {
    const eventExtra = buildEventFollowQuickAddExtra({
      eventID: 'evt_123',
      dueDate: '2026-12-20',
      dueTime: '14:30',
    });
    expect(eventExtra.dueDate).toBe('2026-12-20');
    expect(eventExtra.dueTime).toBe('14:30');
    expect(eventExtra.extraChips).toHaveLength(1);
    expect(eventExtra.extraChips![0]!.options?.map((o) => o.value)).toEqual(['1', '3', '7', '14']);

    expect(resolveQuickAddCreateExtras(eventExtra, [])).toEqual({
      follow: { kind: 'event', event_id: 'evt_123', show_days_before: 1 },
    });
    expect(resolveQuickAddCreateExtras(eventExtra, [], { shows: '14' })).toEqual({
      follow: { kind: 'event', event_id: 'evt_123', show_days_before: 14 },
    });
    expect(resolveQuickAddCreateExtras(eventExtra, ['shows'], { shows: '14' })).toBeUndefined();

    const birthdayExtra = buildBirthdayFollowQuickAddExtra({
      contactID: 'cnt_456',
      dueDate: '2026-12-25',
    });
    expect(birthdayExtra.dueDate).toBe('2026-12-25');
    expect(birthdayExtra.dueTime).toBeUndefined();
    expect(resolveQuickAddCreateExtras(birthdayExtra, [])).toEqual({
      follow: { kind: 'birthday', contact_id: 'cnt_456', show_days_before: 7 },
    });
    expect(resolveQuickAddCreateExtras(birthdayExtra, [], { shows: '3' })).toEqual({
      follow: { kind: 'birthday', contact_id: 'cnt_456', show_days_before: 3 },
    });
    expect(resolveQuickAddCreateExtras(birthdayExtra, ['shows'])).toBeUndefined();
  });

  it('formats singular and plural local delete labels for events and contacts', () => {
    expect(deleteEventWithFollowingTasksLabel(1)).toBe('Move event and task to Trash');
    expect(deleteEventWithFollowingTasksLabel(3)).toBe('Move event and 3 tasks to Trash');
    expect(deleteContactWithFollowingTasksLabel(1)).toBe('Move contact and task to Trash');
    expect(deleteContactWithFollowingTasksLabel(2)).toBe('Move contact and 2 tasks to Trash');
  });

  it('derives deleted-event banner text and Notification Bell entries for active flagged tasks only', () => {
    const eventTask = makeTask({
      id: 'tsk_ev',
      ref: 'T-10',
      title: 'Prepare slides',
      follow_event_deleted: true,
      links: [{ kind: 'event', target_id: 'evt_1', title: 'Board meeting', status: 'deleted' }],
    });
    const birthdayTask = makeTask({
      id: 'tsk_bd',
      ref: 'T-11',
      title: 'Buy gift',
      follow_event_deleted: true,
      links: [{ kind: 'contact', target_id: 'cnt_1', title: 'Dana', status: 'deleted' }],
    });
    const archivedTask = makeTask({
      id: 'tsk_arch',
      ref: 'T-12',
      title: 'Archived one',
      follow_event_deleted: true,
      archived_at: '2026-12-02T00:00:00Z',
    });
    const trashedTask = makeTask({
      id: 'tsk_del',
      ref: 'T-13',
      title: 'Trashed one',
      follow_event_deleted: true,
      deleted_at: '2026-12-02T00:00:00Z',
    });
    const normalTask = makeTask({ id: 'tsk_ok', ref: 'T-14', title: 'Normal' });

    expect(eventDeletedBannerText(eventTask)).toBe('Its event was deleted');
    expect(eventDeletedBannerText(birthdayTask)).toBe('Its birthday was deleted');
    expect(eventDeletedBannerText(makeTask())).toBe('Its event was deleted');

    expect(
      buildEventDeletedTaskNotices([eventTask, birthdayTask, archivedTask, trashedTask, normalTask]),
    ).toEqual([
      {
        id: 'tsk_ev',
        revision: 'event-deleted',
        taskID: 'tsk_ev',
        taskRef: 'T-10',
        title: 'Prepare slides',
        detail: 'Its event was deleted',
        tone: 'warn',
        actionLabel: 'Open task',
        testID: 'notification-task-event-deleted-T-10',
      },
      {
        id: 'tsk_bd',
        revision: 'event-deleted',
        taskID: 'tsk_bd',
        taskRef: 'T-11',
        title: 'Buy gift',
        detail: 'Its birthday was deleted',
        tone: 'warn',
        actionLabel: 'Open task',
        testID: 'notification-task-event-deleted-T-11',
      },
    ]);
  });
});
