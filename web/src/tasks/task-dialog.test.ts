import { afterEach, describe, expect, it } from 'vitest';
import { resetDateTimePreferencesForTests, setDateTimePreferences } from '../lib/date-time';
import { msUntilNextMidnight, todayDateString } from './api/counts';
import { formatDueDate, formatTaskTime } from './api/format';
import type { Task, TaskColumn } from './api/types';
import {
  dialogSiblings,
  formatFooterDate,
  isOverlayPopupTarget,
  orderedBoardTasks,
  resolveTitleForSave,
  shouldDropNewTaskDraft,
} from './task-dialog';

afterEach(() => {
  resetDateTimePreferencesForTests();
});

function col(id: string, name: string, role?: 'inbox' | 'done'): TaskColumn {
  return {
    id,
    name,
    role,
    position: id,
    task_count: 0,
    etag: `"${id}"`,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  };
}

function task(overrides: Partial<Task> & Pick<Task, 'id' | 'ref' | 'title' | 'column_id'>): Task {
  return {
    description: '',
    etag: `"${overrides.id}:1"`,
    has_recurrence: false,
    position: overrides.id,
    priority: 'none',
    task_number: Number(overrides.ref.replace(/\D/g, '')),
    version: 1,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

describe('orderedBoardTasks and dialogSiblings', () => {
  const cols = [col('c1', 'Inbox', 'inbox'), col('c2', 'To Do'), col('c3', 'Done', 'done')];
  const s1 = task({ id: 's1', ref: 'T-04', title: 'Sub one', column_id: 'c1', parent_id: 't1', parent_title: 'First' });
  const s2 = task({ id: 's2', ref: 'T-05', title: 'Sub two', column_id: 'c1', parent_id: 't1', parent_title: 'First' });
  const sDeleted = task({ id: 's3', ref: 'T-06', title: 'Sub gone', column_id: 'c1', parent_id: 't1', deleted_at: '2026-12-02T00:00:00Z' });
  const t1 = task({ id: 't1', ref: 'T-01', title: 'First', column_id: 'c1', subtasks: [s1, s2, sDeleted] });
  const t2 = task({ id: 't2', ref: 'T-02', title: 'Second', column_id: 'c2' });
  const t3 = task({ id: 't3', ref: 'T-03', title: 'Third', column_id: 'c1' });
  const tDone = task({ id: 't4', ref: 'T-07', title: 'Finished', column_id: 'c3', completed_at: '2026-12-02T00:00:00Z' });

  it('orders top-level board tasks column-by-column across the board', () => {
    const ordered = orderedBoardTasks([t2, tDone, t1, t3], cols);
    expect(ordered.map((t) => t.ref)).toEqual(['T-01', 'T-03', 'T-02', 'T-07']);
  });

  it('steps top-level tasks in board order and subtasks within their parent', () => {
    const topSiblings = dialogSiblings(t1, [t2, t1, t3, tDone], cols, 'board', '2026-12-06');
    expect(topSiblings.map((t) => t.ref)).toEqual(['T-01', 'T-03', 'T-02', 'T-07']);

    const subSiblings = dialogSiblings(s1, [t2, t1, t3], cols, 'board', '2026-12-06', t1);
    expect(subSiblings.map((t) => t.ref)).toEqual(['T-04', 'T-05']);
  });

  it('steps Today view tasks in Overdue-then-Today order and skips collapsed Done in List view', () => {
    const overdue = task({ id: 'o1', ref: 'T-10', title: 'Late', column_id: 'c1', due_date: '2026-12-05' });
    const dueToday = task({ id: 'd1', ref: 'T-11', title: 'Now', column_id: 'c1', due_date: '2026-12-06' });
    const siblings = dialogSiblings(dueToday, [dueToday, overdue], cols, 'today', '2026-12-06');
    expect(siblings.map((t) => t.ref)).toEqual(['T-10', 'T-11']);

    const listCollapsed = dialogSiblings(t1, [t2, t1, t3, tDone], cols, 'list', '2026-12-06', null, false);
    expect(listCollapsed.map((t) => t.ref)).toEqual(['T-01', 'T-03', 'T-02']);

    const listExpanded = dialogSiblings(t1, [t2, t1, t3, tDone], cols, 'list', '2026-12-06', null, true);
    expect(listExpanded.map((t) => t.ref)).toEqual(['T-01', 'T-03', 'T-02', 'T-07']);
  });
});

describe('autosave title restoration and empty new-task dropping', () => {
  it('restores the previous title when the user clears it', () => {
    expect(resolveTitleForSave('   ', 'Original title')).toEqual({
      action: 'restore',
      title: 'Original title',
    });
    expect(resolveTitleForSave('Original title', 'Original title')).toEqual({
      action: 'noop',
      title: 'Original title',
    });
    expect(resolveTitleForSave('  Updated title  ', 'Original title')).toEqual({
      action: 'save',
      title: 'Updated title',
    });
  });

  it('drops a brand-new task only when both title and description have no text', () => {
    expect(shouldDropNewTaskDraft('', '')).toBe(true);
    expect(shouldDropNewTaskDraft('   ', '\n  ')).toBe(true);
    expect(shouldDropNewTaskDraft('Buy milk', '')).toBe(false);
    expect(shouldDropNewTaskDraft('', 'Some notes')).toBe(false);
  });

  it('detects open menu and popover targets so dialog shortcuts do not fire while formatting popups are active', () => {
    const fakeEl = (matched: string | null) => ({
      closest: (selector: string) => (matched && selector.includes(matched) ? {} : null),
    }) as unknown as HTMLElement;

    expect(isOverlayPopupTarget(null)).toBe(false);
    expect(isOverlayPopupTarget(fakeEl(null))).toBe(false);
    expect(isOverlayPopupTarget(fakeEl('[role="menu"]'))).toBe(true);
    expect(isOverlayPopupTarget(fakeEl('.menu-popup'))).toBe(true);
    expect(isOverlayPopupTarget(fakeEl('.popover'))).toBe(true);
  });
});

describe('tasks date/time formatting and timezone day boundaries', () => {
  it('formats due dates and times according to dateFormat and timeFormat preferences', () => {
    expect(formatDueDate('2026-12-09', '2026-12-09')).toBe('Today');
    expect(formatDueDate('2026-12-10', '2026-12-09')).toBe('Tomorrow');
    expect(formatDueDate('2026-12-08', '2026-12-09')).toBe('Yesterday');

    expect(formatDueDate('2026-12-18', '2026-12-09', { dateFormat: 'mdy', locale: 'en-US' })).toBe('Dec 18');
    expect(formatDueDate('2026-12-18', '2026-12-09', { dateFormat: 'dmy', locale: 'en-US' })).toBe('18 Dec');
    expect(formatDueDate('2026-12-18', '2026-12-09', { dateFormat: 'ymd', locale: 'en-US' })).toBe('2026-12-18');
    expect(formatDueDate('2027-01-05', '2026-12-09', { dateFormat: 'dmy', locale: 'en-US' })).toBe('5 Jan 2027');

    setDateTimePreferences({ dateFormat: 'dmy', timeFormat: '24h' });
    expect(formatDueDate('2026-12-18', '2026-12-09')).toBe('18 Dec');
    expect(formatTaskTime('14:30')).toBe('14:30');
    expect(formatTaskTime('14:30', '12h')).toBe('2:30 PM');
  });

  it('formats dialog footer dates in the given timezone and respects dateFormat and year rollover', () => {
    const now = new Date('2026-12-09T12:00:00Z');
    // 2026-12-10T02:00:00Z is Dec 9 in NY, Dec 10 in Tokyo.
    expect(formatFooterDate('2026-12-10T02:00:00Z', 'America/New_York', { dateFormat: 'dmy', locale: 'en-US' }, now)).toBe('9 Dec');
    expect(formatFooterDate('2026-12-10T02:00:00Z', 'Asia/Tokyo', { dateFormat: 'dmy', locale: 'en-US' }, now)).toBe('10 Dec');
    expect(formatFooterDate('2025-12-31T23:30:00Z', 'UTC', { dateFormat: 'ymd', locale: 'en-US' }, now)).toBe('2025-12-31');
    expect(formatFooterDate('2025-12-31T23:30:00Z', 'Asia/Tokyo', { dateFormat: 'dmy', locale: 'en-US' }, now)).toBe('1 Jan');
  });

  it('computes todayDateString and msUntilNextMidnight accurately across normal and DST transition days', () => {
    expect(todayDateString('America/Los_Angeles', new Date('2026-12-10T02:00:00Z'))).toBe('2026-12-09');
    expect(todayDateString('Asia/Tokyo', new Date('2026-12-09T16:00:00Z'))).toBe('2026-12-10');

    // Fall-back 25-hour day in America/New_York (2026-11-01): 00:30 EDT -> next midnight is 24h30m01s later.
    const fallBackNow = new Date('2026-11-01T04:30:00Z');
    const fallBackMs = msUntilNextMidnight('America/New_York', fallBackNow);
    const fallBackTarget = new Date(fallBackNow.getTime() + fallBackMs);
    expect(todayDateString('America/New_York', fallBackTarget)).toBe('2026-11-02');
    expect(fallBackMs).toBe((24 * 3600 + 30 * 60 + 1) * 1000);

    // Spring-forward 23-hour day in America/New_York (2026-03-08): 00:30 EST -> next midnight is 22h30m01s later.
    const springNow = new Date('2026-03-08T05:30:00Z');
    const springMs = msUntilNextMidnight('America/New_York', springNow);
    const springTarget = new Date(springNow.getTime() + springMs);
    expect(todayDateString('America/New_York', springTarget)).toBe('2026-03-09');
    expect(springMs).toBe((22 * 3600 + 30 * 60 + 1) * 1000);

    // Midnight spring-forward in America/Havana (2026-03-08 skips 00:00..00:59 -> starts at 01:00:00 CDT).
    const havanaNow = new Date('2026-03-08T04:00:00Z'); // 2026-03-07 23:00:00 CST
    const havanaMs = msUntilNextMidnight('America/Havana', havanaNow);
    const havanaTarget = new Date(havanaNow.getTime() + havanaMs);
    expect(todayDateString('America/Havana', havanaTarget)).toBe('2026-03-08');
    expect(havanaMs).toBe((3600 + 1) * 1000);
  });
});
