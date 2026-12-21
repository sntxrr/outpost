import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  visibleDays,
  type CalendarEvent, type CalendarResource, type CalendarTask,
} from './dates';
import { MonthGrid } from './schedule';
import { scheduleEvents } from './span-layout';

const calendar: CalendarResource = {
  id: 'personal',
  name: 'Personal',
  slug: 'personal',
  color: '#3b82f6',
  hidden: false,
  dav_exposed: true,
  read_only: false,
  order: 0,
  etag: '1',
};

function makeEvent(id: string, summary: string, start: string, end: string): CalendarEvent {
  return {
    id,
    calendar_id: calendar.id,
    summary,
    start,
    end,
    editable_start: true,
    recurring: false,
    etag: '1',
  };
}

function makeTask(id: string, ref: string, title: string, dueDate: string, dueTime?: string): CalendarTask {
  return {
    id,
    ref,
    task_number: 1,
    column_id: 'col_inbox',
    position: 'a0',
    title,
    description: '',
    priority: 'none',
    due_date: dueDate,
    due_time: dueTime,
    has_recurrence: false,
    version: 1,
    etag: 'W/"1"',
    created_at: '2027-03-01T00:00:00Z',
    updated_at: '2027-03-01T00:00:00Z',
  };
}

describe('MonthGrid week-row layout and spanning bars', () => {
  const days = visibleDays('2027-03-15', 'month', 'monday');

  it('renders week rows with continuous multi-day spanning bars, continuation edges, per-day spacers, and +N overflow', () => {
    const scheduled = scheduleEvents(
      [
        // Crosses week boundary: Sat Mar 13 .. Mon Mar 15
        makeEvent('ev-trip', 'Spring trip', '2027-03-13', '2027-03-16'),
        // Within one week: Mon Mar 15 .. Wed Mar 17
        makeEvent('ev-sprint', 'Design sprint', '2027-03-15', '2027-03-18'),
        // Single-day events on Fri Mar 19 (5 items -> 4 visible + "+1 more")
        makeEvent('ev-f1', 'Standup 1', '2027-03-19T08:00:00', '2027-03-19T08:30:00'),
        makeEvent('ev-f2', 'Standup 2', '2027-03-19T09:00:00', '2027-03-19T09:30:00'),
        makeEvent('ev-f3', 'Standup 3', '2027-03-19T10:00:00', '2027-03-19T10:30:00'),
        makeEvent('ev-f4', 'Standup 4', '2027-03-19T11:00:00', '2027-03-19T11:30:00'),
        makeEvent('ev-f5', 'Standup 5', '2027-03-19T12:00:00', '2027-03-19T12:30:00'),
      ],
      [calendar],
      (v) => v,
      [],
      [makeTask('tsk-1', 'T-12', 'Ship build', '2027-03-16', '10:00')],
      '2027-03-15',
    );

    const html = renderToStaticMarkup(
      <MonthGrid
        days={days}
        events={scheduled}
        today="2027-03-15"
        format="12h"
        busy={false}
        date="2027-03-15"
        onDay={() => {}}
        onEvent={() => {}}
      />,
    );

    // Week rows and weekday header exist, and every day cell keeps data-calendar-day.
    expect(html).toContain('class="calendar-month-weekdays"');
    expect(html.match(/class="calendar-month-week"/g)?.length).toBe(days.length / 7);
    expect(html).toContain('data-calendar-day="2027-03-15"');
    expect(html).toContain('data-calendar-day="2027-03-16"');

    // Spring trip renders as two continuous spanning segments (Sat-Sun in week 2, Mon in week 3),
    // NOT duplicated three times across individual day cells.
    expect(html.match(/aria-label="Spring trip"/g)?.length).toBe(2);
    expect(html).toContain('data-continues-end="true"');
    expect(html).toContain('data-continues-start="true"');
    // Design sprint spans Mon-Wed (3 days) as ONE bar in week 3.
    expect(html.match(/aria-label="Design sprint"/g)?.length).toBe(1);
    expect(html).toContain('grid-column:1 / 4;grid-row:2');

    // Spanning overlay and per-day spacer exist; single-day task stays inside its day cell.
    expect(html).toContain('class="calendar-month-spans"');
    expect(html).toContain('class="calendar-month-span-spacer"');
    expect(html).toContain('data-testid="calendar-task-T-12"');

    // Fri Mar 19 has 5 single-day items -> shows 4 and "+1 more" button; Standup 5 is in overflow.
    expect(html).toContain('data-testid="calendar-month-more-2027-03-19"');
    expect(html).toContain('+1 more');
    expect(html).not.toContain('aria-label="Standup 5"');
  });

  it('preserves compact phone bar marks with zero spanning overlays or event buttons when picked is set', () => {
    const scheduled = scheduleEvents(
      [
        makeEvent('ev-trip', 'Spring trip', '2027-03-13', '2027-03-16'),
        makeEvent('ev-1', 'One', '2027-03-15T09:00:00', '2027-03-15T10:00:00'),
        makeEvent('ev-2', 'Two', '2027-03-15T11:00:00', '2027-03-15T12:00:00'),
        makeEvent('ev-3', 'Three', '2027-03-15T13:00:00', '2027-03-15T14:00:00'),
      ],
      [calendar],
      (v) => v,
    );

    const html = renderToStaticMarkup(
      <MonthGrid
        days={days}
        events={scheduled}
        today="2027-03-15"
        format="12h"
        busy={false}
        date="2027-03-15"
        picked="2027-03-15"
        onDay={() => {}}
        onEvent={() => {}}
      />,
    );

    expect(html).not.toContain('class="calendar-month-spans"');
    expect(html).not.toContain('class="calendar-event"');
    expect(html).toContain('class="calendar-month-marks"');
    expect(html).toContain('class="calendar-month-mark"');
    // 4 items on 2027-03-15 -> 2 bars + "+2" compact overflow.
    expect(html).toContain('class="calendar-month-more">+2</span>');
  });
});
