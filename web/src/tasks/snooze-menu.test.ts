import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { resetDateTimePreferencesForTests, setDateTimePreferences } from '../lib/date-time';
import type { Task } from './api/types';
import { buildTaskSnoozePresets, TaskSnoozeDialog } from './snooze-menu';

afterEach(() => {
  resetDateTimePreferencesForTests();
});

describe('buildTaskSnoozePresets', () => {
  it('omits Later today for date-only and undated tasks and computes exact date presets', () => {
    // 2026-12-06 is a Sunday.
    const presets = buildTaskSnoozePresets({
      today: '2026-12-06',
      now: new Date('2026-12-06T18:00:00Z'),
      timezone: 'America/Los_Angeles',
      timeFormat: '12h',
      taskDueDate: '2026-12-06',
    });

    expect(presets.map((p) => p.id)).toEqual([
      'tomorrow',
      'in_3_days',
      'next_week',
      'in_2_weeks',
      'next_month',
    ]);
    expect(presets.map((p) => p.dueDate)).toEqual([
      '2026-12-07',
      '2026-12-09',
      '2026-12-07', // Sunday -> Monday
      '2026-12-20',
      '2027-01-06',
    ]);
    expect(presets.every((p) => p.dueTime === undefined)).toBe(true);
  });

  it('computes Next week as the following Monday when today is Monday', () => {
    // 2026-12-07 is a Monday -> Next week must be 2026-12-14.
    const presets = buildTaskSnoozePresets({
      today: '2026-12-07',
      now: new Date('2026-12-07T18:00:00Z'),
      timezone: 'UTC',
      timeFormat: '24h',
    });
    const nextWeek = presets.find((p) => p.id === 'next_week');
    expect(nextWeek?.dueDate).toBe('2026-12-14');
  });

  it('includes Later today for timed tasks before 6 PM and disables it after 6 PM', () => {
    // 2026-12-06 10:15 in America/Los_Angeles (18:15 UTC) -> +3h = 13:15 -> rounded up to 14:00.
    const morning = buildTaskSnoozePresets({
      today: '2026-12-06',
      now: new Date('2026-12-06T18:15:00Z'),
      timezone: 'America/Los_Angeles',
      timeFormat: '24h',
      taskDueDate: '2026-12-06',
      taskDueTime: '09:00',
    });
    expect(morning[0]).toMatchObject({
      id: 'later_today',
      dueDate: '2026-12-06',
      dueTime: '14:00',
      hint: '14:00',
    });
    expect(morning[0]?.disabled).toBeUndefined();

    // 2026-12-06 19:00 in America/Los_Angeles (2026-12-07 03:00 UTC) -> past 6 PM, disabled with formatted cutoff.
    const evening12h = buildTaskSnoozePresets({
      today: '2026-12-06',
      now: new Date('2026-12-07T03:00:00Z'),
      timezone: 'America/Los_Angeles',
      timeFormat: '12h',
      taskDueDate: '2026-12-06',
      taskDueTime: '17:00',
    });
    expect(evening12h[0]).toMatchObject({
      id: 'later_today',
      dueDate: null,
      disabled: true,
      hint: 'Not offered after 6:00 PM',
    });

    const evening24h = buildTaskSnoozePresets({
      today: '2026-12-06',
      now: new Date('2026-12-07T03:00:00Z'),
      timezone: 'America/Los_Angeles',
      timeFormat: '24h',
      taskDueDate: '2026-12-06',
      taskDueTime: '17:00',
    });
    expect(evening24h[0]).toMatchObject({
      id: 'later_today',
      dueDate: null,
      disabled: true,
      hint: 'Not offered after 18:00',
    });

    // Before 6 PM, but the task itself is already due at 21:00 today -> explains why it is disabled.
    const lateDue = buildTaskSnoozePresets({
      today: '2026-12-06',
      now: new Date('2026-12-06T18:15:00Z'),
      timezone: 'America/Los_Angeles',
      timeFormat: '24h',
      taskDueDate: '2026-12-06',
      taskDueTime: '21:00',
    });
    expect(lateDue[0]).toMatchObject({
      id: 'later_today',
      dueDate: null,
      disabled: true,
      hint: 'Due late today',
    });
  });

  it('clamps Next month cleanly at month ends (Jan 31 -> Feb 28)', () => {
    const presets = buildTaskSnoozePresets({
      today: '2026-01-31',
      now: new Date('2026-01-31T12:00:00Z'),
      timezone: 'UTC',
    });
    const nextMonth = presets.find((p) => p.id === 'next_month');
    expect(nextMonth?.dueDate).toBe('2026-02-28');
  });

  it('formats preset hints using dateFormat and timeFormat preferences', () => {
    const dmy = buildTaskSnoozePresets({
      today: '2026-12-06',
      now: new Date('2026-12-06T12:00:00Z'),
      timezone: 'UTC',
      timeFormat: '24h',
      dateFormat: 'dmy',
      taskDueTime: '14:30',
    });
    expect(dmy.find((p) => p.id === 'tomorrow')?.hint).toBe('Mon, 7 Dec, 14:30');

    setDateTimePreferences({ dateFormat: 'ymd', timeFormat: '12h' });
    const ymd = buildTaskSnoozePresets({
      today: '2026-12-06',
      now: new Date('2026-12-06T12:00:00Z'),
      timezone: 'UTC',
      timeFormat: '12h',
      taskDueTime: '14:30',
    });
    expect(ymd.find((p) => p.id === 'tomorrow')?.hint).toBe('Mon, 2026-12-07, 2:30 PM');
  });
});

describe('TaskSnoozeDialog custom mode', () => {
  const sampleTask: Task = {
    id: 't1',
    ref: 'T-01',
    title: 'Review contract',
    description: '',
    column_id: 'c1',
    position: 'a',
    priority: 'none',
    due_date: '2026-12-09',
    due_time: '14:30',
    task_number: 1,
    version: 1,
    etag: '"t1:1"',
    has_recurrence: false,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  };

  it('uses shared TimeCombobox instead of a native datalist and honors 12h and 24h formats', () => {
    const html12 = renderToStaticMarkup(
      createElement(TaskSnoozeDialog, {
        task: sampleTask,
        initialMode: 'custom',
        today: '2026-12-09',
        timezone: 'UTC',
        weekStart: 'sunday',
        timeFormat: '12h',
        onSnooze: () => {},
        onClose: () => {},
      }),
    );
    expect(html12).toContain('time-combobox-input');
    expect(html12).toContain('data-testid="task-snooze-custom-time"');
    expect(html12).toContain('data-value="14:30"');
    expect(html12).toContain('data-time-format="12h"');
    expect(html12).toContain('value="2:30 PM"');
    expect(html12).not.toContain('<datalist');

    const html24 = renderToStaticMarkup(
      createElement(TaskSnoozeDialog, {
        task: sampleTask,
        initialMode: 'custom',
        today: '2026-12-09',
        timezone: 'UTC',
        weekStart: 'monday',
        timeFormat: '24h',
        onSnooze: () => {},
        onClose: () => {},
      }),
    );
    expect(html24).toContain('data-time-format="24h"');
    expect(html24).toContain('value="14:30"');
    expect(html24).not.toContain('<datalist');
  });
});
