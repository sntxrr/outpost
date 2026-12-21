import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';
import type { CalendarResource } from '@/calendar-primitives';
import {
  openCacheDatabase,
  upsertCalendarOccurrences,
  type CacheStore,
  type TextFileStore,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';

import { computeAgendaItemLayouts } from './CalendarAgendaView';
import {
  jumpCalendarToDate,
  requestCalendarNavigation,
  resetCalendarNavigationBus,
  subscribeCalendarNavigationRequests,
  takePendingCalendarNavigationRequest,
} from './calendar-nav-bus';
import {
  CALENDAR_QUERY_KEYS,
  collectOverlappingCachedOccurrences,
  createCalendarViewPreferencesStore,
  fetchBirthdayOccurrencesRange,
  fetchCalendarOccurrencesRange,
  fetchCalendarTasksRange,
  flushCalendarViewPreferencesWrites,
  getCalendarViewPreferences,
  hydrateCalendarViewPreferences,
  readCachedCalendarsFromDb,
  readCachedOccurrencesFromDb,
  resetCalendarViewPreferences,
  setRememberedCalendarView,
} from './calendar-queries';
import {
  BIRTHDAYS_CALENDAR_COLOR,
  MONTH_ACCESSIBILITY_BAR_FONT_SCALE,
  PHONE_CALENDAR_VIEWS,
  TABLET_CALENDAR_VIEWS,
  TASK_CHIP_FIXED_HEIGHT,
  TASKS_CALENDAR_COLOR,
  buildAgendaSections,
  buildMonthGridWeeks,
  buildMonthWeekRows,
  calendarEventOverlapsRange,
  filterOccurrencesForRange,
  formatCalendarPeriodTitle,
  formatDualEventTime,
  formatDualHourRow,
  layoutMonthSpanningLanes,
  projectScheduleItems,
  resolveCalendarViewForLayout,
  resolveDualTimeZoneContext,
  resolveOfflineFallbackCalendars,
  shouldUseMonthBarFallback,
  stepCalendarDate,
  todayForCalendarView,
  visibleDaysForView,
  type CalendarEventResource,
  type CalendarTaskResource,
} from './calendar-projection';

describe('calendar-projection: view resolution & date stepping', () => {
  it('exposes phone and tablet view lists without 3-Day view and resolves defaults per layout', () => {
    expect(PHONE_CALENDAR_VIEWS).toEqual(['agenda', 'day', 'week', 'month']);
    expect(TABLET_CALENDAR_VIEWS).toEqual(['day', 'work-week', 'week', 'month', 'agenda']);
    expect(PHONE_CALENDAR_VIEWS as readonly string[]).not.toContain('3day');
    expect(TABLET_CALENDAR_VIEWS as readonly string[]).not.toContain('3day');

    // First-run defaults: phone -> Agenda, tablet -> Week
    expect(resolveCalendarViewForLayout(null, false)).toBe('agenda');
    expect(resolveCalendarViewForLayout(undefined, true)).toBe('week');

    // Narrowing from tablet Work week to phone switches cleanly to Week
    expect(resolveCalendarViewForLayout('work-week', false)).toBe('week');
    expect(resolveCalendarViewForLayout('work-week', true)).toBe('work-week');

    // Remembered valid view persists
    expect(resolveCalendarViewForLayout('month', false)).toBe('month');
    expect(resolveCalendarViewForLayout('day', true)).toBe('day');
  });

  it('steps dates across views and computes visible days and Work Week Today jump', () => {
    expect(stepCalendarDate('2026-12-09', 'day', 1)).toBe('2026-12-10');
    expect(stepCalendarDate('2026-12-09', 'day', -1)).toBe('2026-12-08');
    expect(stepCalendarDate('2026-12-09', 'week', 1)).toBe('2026-12-16');
    expect(stepCalendarDate('2026-12-09', 'work-week', -1)).toBe('2026-12-02');
    expect(stepCalendarDate('2026-12-09', 'agenda', 1)).toBe('2026-12-16');
    expect(stepCalendarDate('2026-01-31', 'month', 1)).toBe('2026-02-28');

    // Saturday Dec 12, 2026 -> Work week jumps to upcoming Monday Dec 14
    expect(todayForCalendarView('2026-12-12', 'work-week')).toBe('2026-12-14');
    expect(todayForCalendarView('2026-12-13', 'work-week')).toBe('2026-12-14');
    expect(todayForCalendarView('2026-12-12', 'week')).toBe('2026-12-12');

    expect(visibleDaysForView('2026-12-12', 'work-week', 'sunday')).toEqual([
      '2026-12-14',
      '2026-12-15',
      '2026-12-16',
      '2026-12-17',
      '2026-12-18',
    ]);
    expect(visibleDaysForView('2026-12-09', 'week', 'monday')).toEqual([
      '2026-12-07',
      '2026-12-08',
      '2026-12-09',
      '2026-12-10',
      '2026-12-11',
      '2026-12-12',
      '2026-12-13',
    ]);

    const periodTitle = formatCalendarPeriodTitle('2026-12-09', 'month', 'sunday', {
      timeFormat: '12h',
      weekStart: 'sunday',
      dateFormat: 'auto',
      locale: 'en-US',
    });
    expect(periodTitle).toBe('December 2026');
  });
});

describe('calendar-projection: dual time-zone formatting', () => {
  it('stays single-zone when settings zone is unset or canonically identical to device zone', () => {
    const unset = resolveDualTimeZoneContext({
      deviceTimeZone: 'America/New_York',
      settingsTimeZone: '',
      at: new Date('2026-12-09T15:00:00Z'),
    });
    expect(unset.isDual).toBe(false);
    expect(unset.deviceZone).toBe('America/New_York');
    expect(unset.settingsZone).toBe('America/New_York');
    expect(unset.headerLabel).toBeNull();

    // Alias canonicalization: US/Eastern === America/New_York
    const alias = resolveDualTimeZoneContext({
      deviceTimeZone: 'America/New_York',
      settingsTimeZone: 'US/Eastern',
      at: new Date('2026-12-09T15:00:00Z'),
    });
    expect(alias.isDual).toBe(false);
    expect(alias.headerLabel).toBeNull();
  });

  it('activates dual mode when device zone differs from calendar_timezone and formats primary + secondary times including cross-day shifts', () => {
    // Traveling in Tokyo (UTC+9) while calendar_timezone is New York (UTC-5 in December) -> 14 hour diff
    const dual = resolveDualTimeZoneContext({
      deviceTimeZone: 'Asia/Tokyo',
      settingsTimeZone: 'America/New_York',
      at: new Date('2026-12-09T01:00:00Z'),
    });
    expect(dual.isDual).toBe(true);
    expect(dual.deviceZone).toBe('Asia/Tokyo');
    expect(dual.settingsZone).toBe('America/New_York');
    expect(dual.headerLabel).toContain('Tokyo');
    expect(dual.headerLabel).toContain('New York');

    // Event: 2026-12-09T01:00:00Z to 2026-12-09T02:30:00Z
    // In Tokyo (device): Dec 9, 10:00 AM - 11:30 AM
    // In New York (settings): Dec 8, 8:00 PM - 9:30 PM (previous day!)
    const formatted12 = formatDualEventTime(
      {
        allDay: false,
        start: '2026-12-09T10:00:00',
        end: '2026-12-09T11:30:00',
        rawStart: '2026-12-09T01:00:00Z',
        rawEnd: '2026-12-09T02:30:00Z',
        firstDay: '2026-12-09',
        lastDay: '2026-12-09',
        sourceZone: 'Europe/London',
      },
      dual,
      { timeFormat: '12h', dateFormat: 'mdy', locale: 'en-US' },
    );
    expect(formatted12.primary).toBe('10:00 AM – 11:30 AM');
    expect(formatted12.secondary).toContain('8:00 PM – 9:30 PM');
    expect(formatted12.secondary).toContain('Dec 8');
    expect(formatted12.sourceZoneNote).toContain('London');

    // 24h formatting
    const formatted24 = formatDualEventTime(
      {
        allDay: false,
        start: '2026-12-09T10:00:00',
        end: '2026-12-09T11:30:00',
        rawStart: '2026-12-09T01:00:00Z',
        rawEnd: '2026-12-09T02:30:00Z',
        firstDay: '2026-12-09',
        lastDay: '2026-12-09',
        sourceZone: null,
      },
      dual,
      { timeFormat: '24h', dateFormat: 'ymd', locale: 'en-US' },
    );
    expect(formatted24.primary).toBe('10:00 – 11:30');
    expect(formatted24.secondary).toContain('20:00 – 21:30');
    expect(formatted24.sourceZoneNote).toBeNull();

    // All-day events have no secondary zone shift
    const allDay = formatDualEventTime(
      {
        allDay: true,
        start: '2026-12-09',
        end: '2026-12-10',
        rawStart: '2026-12-09',
        rawEnd: '2026-12-10',
        firstDay: '2026-12-09',
        lastDay: '2026-12-09',
        sourceZone: null,
      },
      dual,
      { timeFormat: '12h', locale: 'en-US' },
    );
    expect(allDay.primary).toBe('All day');
    expect(allDay.secondary).toBeNull();

    // Dual hour-label row for grids
    const hourRow = formatDualHourRow('2026-12-09', 10, dual, {
      timeFormat: '12h',
      locale: 'en-US',
    });
    expect(hourRow.primaryLabel).toBe('10 AM');
    expect(hourRow.secondaryLabel).toBe('8 PM');

    // Fractional-offset secondary zones preserve non-zero minutes (Asia/Kolkata UTC+5:30, Asia/Kathmandu UTC+5:45)
    const kolkataDual = resolveDualTimeZoneContext({
      deviceTimeZone: 'UTC',
      settingsTimeZone: 'Asia/Kolkata',
      at: new Date('2026-12-09T12:00:00Z'),
    });
    expect(
      formatDualHourRow('2026-12-09', 9, kolkataDual, { timeFormat: '12h', locale: 'en-US' }),
    ).toEqual({
      primaryLabel: '9 AM',
      secondaryLabel: '2:30 PM',
    });
    expect(
      formatDualHourRow('2026-12-09', 9, kolkataDual, { timeFormat: '24h', locale: 'en-US' }),
    ).toEqual({
      primaryLabel: '09:00',
      secondaryLabel: '14:30',
    });

    const kathmanduDual = resolveDualTimeZoneContext({
      deviceTimeZone: 'UTC',
      settingsTimeZone: 'Asia/Kathmandu',
      at: new Date('2026-12-09T12:00:00Z'),
    });
    expect(
      formatDualHourRow('2026-12-09', 9, kathmanduDual, { timeFormat: '12h', locale: 'en-US' }),
    ).toEqual({
      primaryLabel: '9 AM',
      secondaryLabel: '2:45 PM',
    });

    // Guards against Hermes/iOS ICU returning bare 'GMT' for non-zero offset zones like Asia/Tokyo
    const origDateTimeFormat = Intl.DateTimeFormat;
    const formatSpy = jest.spyOn(Intl, 'DateTimeFormat').mockImplementation((locales, options) => {
      const real = new origDateTimeFormat(locales, options);
      if (options?.timeZoneName === 'short' && options.timeZone === 'Asia/Tokyo') {
        return {
          ...real,
          formatToParts: () => [{ type: 'timeZoneName', value: 'GMT' }],
        } as unknown as Intl.DateTimeFormat;
      }
      return real;
    });
    try {
      const hermesDual = resolveDualTimeZoneContext({
        deviceTimeZone: 'America/Los_Angeles',
        settingsTimeZone: 'Asia/Tokyo',
        at: new Date('2026-12-20T22:00:00Z'),
      });
      expect(hermesDual.settingsAbbreviation).toBe('GMT+9');
      expect(hermesDual.headerLabel).toContain('Tokyo (GMT+9)');
    } finally {
      formatSpy.mockRestore();
    }
  });
});

describe('calendar-projection: Tasks calendar chips, Birthdays, Agenda & Month', () => {
  const workCalendar: CalendarResource = {
    id: 'cal_work',
    name: 'Work',
    slug: 'work',
    color: '#3b82f6',
    order: 0,
    hidden: false,
    read_only: false,
    dav_exposed: true,
    etag: '"c1"',
  };

  const hiddenCalendar: CalendarResource = {
    id: 'cal_hidden',
    name: 'Hidden',
    slug: 'hidden',
    color: '#64748b',
    order: 1,
    hidden: true,
    read_only: false,
    dav_exposed: false,
    etag: '"c2"',
  };

  function makeTask(overrides: Partial<CalendarTaskResource>): CalendarTaskResource {
    return {
      id: 'tsk_1',
      task_number: 1,
      ref: 'T-01',
      column_id: 'col_inbox',
      title: 'Sample task',
      description: '',
      priority: 'none',
      position: 'a0',
      has_recurrence: false,
      created_at: '2026-12-01T10:00:00Z',
      updated_at: '2026-12-01T10:00:00Z',
      version: 1,
      etag: '"t1"',
      ...overrides,
    };
  }

  function makeEvent(overrides: Partial<CalendarEventResource>): CalendarEventResource {
    return {
      id: 'evt_1',
      calendar_id: 'cal_work',
      summary: 'Standup',
      start: '2026-12-09T15:00:00Z',
      end: '2026-12-09T15:30:00Z',
      editable_start: true,
      recurring: false,
      etag: '"e1"',
      ...overrides,
    };
  }

  it('projects open due Tasks & Subtasks, overdue tasks in red on due day, completed-today crossed out, and fixed chip height', () => {
    const dualTz = resolveDualTimeZoneContext({
      deviceTimeZone: 'UTC',
      settingsTimeZone: 'UTC',
      at: new Date('2026-12-09T12:00:00Z'),
    });

    const overdueTask = makeTask({
      id: 'tsk_overdue',
      ref: 'T-01',
      title: 'File quarterly taxes',
      due_date: '2026-12-07',
    });
    const dueTodayTimed = makeTask({
      id: 'tsk_today',
      ref: 'T-02',
      title: 'Send invoice',
      due_date: '2026-12-09',
      due_time: '14:30',
      subtasks: [
        makeTask({
          id: 'tsk_sub',
          ref: 'T-03',
          parent_id: 'tsk_today',
          parent_title: 'Send invoice',
          title: 'Attach PDF receipt',
          due_date: '2026-12-09',
        }),
      ],
    });
    const completedToday = makeTask({
      id: 'tsk_done_today',
      ref: 'T-04',
      title: 'Pay hosting bill',
      due_date: '2026-12-09',
      completed_at: '2026-12-09T09:15:00Z',
    });
    const completedYesterday = makeTask({
      id: 'tsk_done_old',
      ref: 'T-05',
      title: 'Old finished task',
      due_date: '2026-12-08',
      completed_at: '2026-12-08T16:00:00Z',
    });
    const recurringWaitingReturn = makeTask({
      id: 'tsk_recurring_wait',
      ref: 'T-06',
      title: 'Weekly backup',
      due_date: '2026-12-16',
      has_recurrence: true,
      completed_at: '2026-12-09T08:00:00Z',
      return_date: '2026-12-14',
    });
    const archivedTask = makeTask({
      id: 'tsk_archived',
      ref: 'T-07',
      title: 'Archived item',
      due_date: '2026-12-09',
      archived_at: '2026-12-09T08:00:00Z',
    });

    const items = projectScheduleItems({
      events: [
        makeEvent({ id: 'evt_visible', summary: 'Team sync' }),
        makeEvent({ id: 'evt_hidden', calendar_id: 'cal_hidden', summary: 'Hidden sync' }),
      ],
      calendars: [workCalendar, hiddenCalendar],
      birthdays: [{ contact_id: 'cnt_maya', summary: "Maya Lin's birthday", date: '2026-12-09' }],
      tasks: [
        overdueTask,
        dueTodayTimed,
        completedToday,
        completedYesterday,
        recurringWaitingReturn,
        archivedTask,
      ],
      today: '2026-12-09',
      displayTimeZone: dualTz.deviceZone,
      showBirthdays: true,
      showTasks: true,
    });

    // Hidden calendar events, completed-yesterday, waiting-return recurring, and archived tasks are excluded
    expect(items.some((i) => i.title === 'Hidden sync')).toBe(false);
    expect(items.some((i) => i.title === 'Old finished task')).toBe(false);
    expect(items.some((i) => i.title === 'Weekly backup')).toBe(false);
    expect(items.some((i) => i.title === 'Archived item')).toBe(false);

    const projectedOverdue = items.find((i) => i.kind === 'task' && i.task.id === 'tsk_overdue');
    expect(projectedOverdue).toBeDefined();
    if (projectedOverdue?.kind === 'task') {
      expect(projectedOverdue.firstDay).toBe('2026-12-07');
      expect(projectedOverdue.isOverdue).toBe(true);
      expect(projectedOverdue.isCompletedToday).toBe(false);
      expect(projectedOverdue.fixedChipHeight).toBe(TASK_CHIP_FIXED_HEIGHT);
      expect(projectedOverdue.color).toBe(TASKS_CALENDAR_COLOR);
    }

    const projectedDoneToday = items.find(
      (i) => i.kind === 'task' && i.task.id === 'tsk_done_today',
    );
    expect(projectedDoneToday).toBeDefined();
    if (projectedDoneToday?.kind === 'task') {
      expect(projectedDoneToday.isOverdue).toBe(false);
      expect(projectedDoneToday.isCompletedToday).toBe(true);
      expect(projectedDoneToday.fixedChipHeight).toBe(TASK_CHIP_FIXED_HEIGHT);
    }

    const projectedSubtask = items.find((i) => i.kind === 'task' && i.task.id === 'tsk_sub');
    expect(projectedSubtask).toBeDefined();
    if (projectedSubtask?.kind === 'task') {
      expect(projectedSubtask.isSubtask).toBe(true);
      expect(projectedSubtask.parentTitle).toBe('Send invoice');
      expect(projectedSubtask.fixedChipHeight).toBe(TASK_CHIP_FIXED_HEIGHT);
    }

    const projectedBirthday = items.find((i) => i.kind === 'birthday');
    expect(projectedBirthday).toBeDefined();
    if (projectedBirthday?.kind === 'birthday') {
      expect(projectedBirthday.readOnly).toBe(true);
      expect(projectedBirthday.allDay).toBe(true);
      expect(projectedBirthday.color).toBe(BIRTHDAYS_CALENDAR_COLOR);
    }
  });

  it('builds Agenda sections skipping empty days except today and pinning all-day, Birthdays, and Tasks calendar rows at the top of each day', () => {
    const items = projectScheduleItems({
      events: [
        makeEvent({
          id: 'evt_timed',
          summary: 'Morning design review',
          start: '2026-12-11T09:00:00Z',
          end: '2026-12-11T10:00:00Z',
        }),
        makeEvent({
          id: 'evt_allday',
          summary: 'Company retreat',
          start: '2026-12-11',
          end: '2026-12-12',
        }),
      ],
      calendars: [workCalendar],
      birthdays: [{ contact_id: 'cnt_sam', summary: "Sam's birthday", date: '2026-12-11' }],
      tasks: [
        makeTask({
          id: 'tsk_timed',
          ref: 'T-08',
          title: 'Submit expense report',
          due_date: '2026-12-11',
          due_time: '17:00',
        }),
      ],
      today: '2026-12-09',
      displayTimeZone: 'UTC',
      showBirthdays: true,
      showTasks: true,
    });

    const sections = buildAgendaSections({
      startDate: '2026-12-08',
      endDate: '2026-12-12',
      today: '2026-12-09',
      items,
    });

    // Empty days 2026-12-08, 2026-12-10, 2026-12-12 are skipped; today 2026-12-09 is kept!
    expect(sections.map((s) => s.day)).toEqual(['2026-12-09', '2026-12-11']);
    expect(sections[0]!.isToday).toBe(true);
    expect(sections[0]!.data).toHaveLength(1);
    expect(sections[0]!.data[0]!.kind).toBe('empty-today');

    // On 2026-12-11, all-day event, Birthday, and Tasks calendar row precede timed event
    const dec11Kinds = sections[1]!.data.map((row) =>
      row.kind === 'item'
        ? row.item.kind === 'event'
          ? row.item.allDay
            ? 'all-day-event'
            : 'timed-event'
          : row.item.kind
        : row.kind,
    );
    expect(dec11Kinds).toEqual(['all-day-event', 'birthday', 'task', 'timed-event']);
  });

  it('builds Month grid weeks with +N more overflow counts and accessibility bar fallback threshold', () => {
    expect(shouldUseMonthBarFallback(1.0)).toBe(false);
    expect(shouldUseMonthBarFallback(1.3)).toBe(false);
    expect(shouldUseMonthBarFallback(MONTH_ACCESSIBILITY_BAR_FONT_SCALE)).toBe(true);
    expect(shouldUseMonthBarFallback(2.0)).toBe(true);

    const items = projectScheduleItems({
      events: [
        makeEvent({ id: 'e1', summary: 'One', start: '2026-12-09T09:00:00Z', end: '2026-12-09T10:00:00Z' }),
        makeEvent({ id: 'e2', summary: 'Two', start: '2026-12-09T11:00:00Z', end: '2026-12-09T12:00:00Z' }),
        makeEvent({ id: 'e3', summary: 'Three', start: '2026-12-09T13:00:00Z', end: '2026-12-09T14:00:00Z' }),
        makeEvent({ id: 'e4', summary: 'Four', start: '2026-12-09T15:00:00Z', end: '2026-12-09T16:00:00Z' }),
      ],
      calendars: [workCalendar],
      birthdays: [],
      tasks: [],
      today: '2026-12-09',
      displayTimeZone: 'UTC',
      showBirthdays: true,
      showTasks: true,
    });

    const weeks = buildMonthGridWeeks({
      anchorDate: '2026-12-09',
      weekStart: 'sunday',
      today: '2026-12-09',
      items,
      maxSlots: 3,
    });
    expect(weeks.length).toBeGreaterThanOrEqual(4);
    expect(weeks.every((w) => w.length === 7)).toBe(true);

    const dec9Cell = weeks.flat().find((cell) => cell.date === '2026-12-09');
    expect(dec9Cell).toBeDefined();
    expect(dec9Cell?.isToday).toBe(true);
    expect(dec9Cell?.items).toHaveLength(4);
    expect(dec9Cell?.visibleItems).toHaveLength(2);
    expect(dec9Cell?.overflowCount).toBe(2);
  });

  it('computes week-row multi-day segments with stable cross-week lane order, reserved lanes, and accurate +N overflow', () => {
    // December 2026 (Sunday start):
    // Week 0: Nov 29..Dec 5
    // Week 1: Dec 6..Dec 12
    // Week 2: Dec 13..Dec 19
    const items = projectScheduleItems({
      events: [
        // Spans Week 1 (Dec 6..Dec 12) into Week 2 (Dec 13..Dec 14) -> lane 0 in both weeks
        makeEvent({ id: 'sprint', summary: 'Full Sprint', start: '2026-12-06', end: '2026-12-15' }),
        // Short multi-day at start of Week 1 (Dec 6..Dec 7) -> lane 1
        makeEvent({ id: 'kickoff', summary: 'Kickoff', start: '2026-12-06', end: '2026-12-08' }),
        // Conference starts Dec 8 (Tue, col 2) and wraps into Week 2 (Dec 16) -> packs into lane 1 in Week 1, stays lane 1 in Week 2 below Full Sprint!
        makeEvent({ id: 'conf', summary: 'Conference', start: '2026-12-08', end: '2026-12-17' }),
        // Newly starting multi-day at start of Week 2 (Dec 13..Dec 15) -> must sit BELOW continuing Sprint & Conference!
        makeEvent({ id: 'deploy', summary: 'Deploy Window', start: '2026-12-13', end: '2026-12-16' }),
        // Single-day events on Dec 10 (Thu, col 4 in Week 1, where Sprint lane 0 + Conf lane 1 occupy 2 lanes)
        makeEvent({ id: 'single1', summary: 'Standup', start: '2026-12-10T09:00:00Z', end: '2026-12-10T09:30:00Z' }),
        makeEvent({ id: 'single2', summary: 'Design Crit', start: '2026-12-10T11:00:00Z', end: '2026-12-10T12:00:00Z' }),
        // Single-day event on Dec 14 (Mon, col 1 in Week 2, where Sprint + Conf + Deploy occupy 3 lanes)
        makeEvent({ id: 'single3', summary: 'Demo', start: '2026-12-14T15:00:00Z', end: '2026-12-14T16:00:00Z' }),
      ],
      calendars: [workCalendar],
      birthdays: [],
      tasks: [],
      today: '2026-12-09',
      displayTimeZone: 'UTC',
      showBirthdays: true,
      showTasks: true,
    });

    // Phone layout (maxSlots = 3)
    const phoneWeeks = buildMonthWeekRows({
      anchorDate: '2026-12-09',
      weekStart: 'sunday',
      today: '2026-12-09',
      items,
      maxSlots: 3,
    });
    expect(phoneWeeks.length).toBeGreaterThanOrEqual(4);

    // Week 1 (Dec 6..Dec 12): Full Sprint (lane 0), Kickoff (lane 1, cols 0..1), Conference (lane 1, cols 2..6)
    const week1 = phoneWeeks[1]!;
    expect(week1.days[0]?.date).toBe('2026-12-06');
    expect(
      week1.visibleSegments.map((s) => ({
        id: s.item.kind === 'event' ? s.item.event.id : s.item.key,
        startCol: s.startCol,
        endCol: s.endCol,
        lane: s.lane,
        continuesStart: s.continuesStart,
        continuesEnd: s.continuesEnd,
      })),
    ).toEqual([
      { id: 'sprint', startCol: 0, endCol: 6, lane: 0, continuesStart: false, continuesEnd: true },
      { id: 'kickoff', startCol: 0, endCol: 1, lane: 1, continuesStart: false, continuesEnd: false },
      { id: 'conf', startCol: 2, endCol: 6, lane: 1, continuesStart: false, continuesEnd: true },
    ]);

    // Dec 10 (col 4 in Week 1): reservedLanes = 2 (Sprint + Conf), plus 2 single-day items -> exceeds 3 slots!
    // Must leave 1 slot for "+2 more": 0 visible single-day chips, overflowCount = 2.
    const dec10 = week1.days[4]!;
    expect(dec10.date).toBe('2026-12-10');
    expect(dec10.reservedLanes).toBe(2);
    expect(dec10.visibleSingleDayItems).toHaveLength(0);
    expect(dec10.overflowCount).toBe(2);
    expect(dec10.items).toHaveLength(4);

    // Week 2 (Dec 13..Dec 19): Sprint (lane 0, continuesStart), Conf (lane 1, continuesStart),
    // Deploy (lane 2, newly starting on Dec 13). On phone (maxSlots = 3), Dec 14 also has Demo (single-day),
    // so lane 2 overlaps an overflowing day -> max visible spanning lanes drops to 2 so "+N more" fits!
    const week2 = phoneWeeks[2]!;
    expect(week2.days[0]?.date).toBe('2026-12-13');
    expect(
      week2.visibleSegments.map((s) => ({
        id: s.item.kind === 'event' ? s.item.event.id : s.item.key,
        startCol: s.startCol,
        endCol: s.endCol,
        lane: s.lane,
        continuesStart: s.continuesStart,
        continuesEnd: s.continuesEnd,
      })),
    ).toEqual([
      { id: 'sprint', startCol: 0, endCol: 1, lane: 0, continuesStart: true, continuesEnd: false },
      { id: 'conf', startCol: 0, endCol: 3, lane: 1, continuesStart: true, continuesEnd: false },
    ]);
    // Dec 13 (col 0): Sprint + Conf visible, Deploy hidden -> overflowCount = 1
    expect(week2.days[0]?.overflowCount).toBe(1);
    // Dec 14 (col 1): Sprint + Conf visible, Deploy + Demo hidden -> overflowCount = 2
    expect(week2.days[1]?.overflowCount).toBe(2);
    expect(week2.days[1]?.visibleSingleDayItems).toHaveLength(0);

    // Tablet layout (maxSlots = 4): Week 2 fits Sprint (lane 0), Conf (lane 1), Deploy (lane 2), AND Demo on Dec 14!
    const tabletWeeks = buildMonthWeekRows({
      anchorDate: '2026-12-09',
      weekStart: 'sunday',
      today: '2026-12-09',
      items,
      maxSlots: 4,
    });
    const tabletWeek2 = tabletWeeks[2]!;
    expect(
      tabletWeek2.visibleSegments.map((s) => ({
        id: s.item.kind === 'event' ? s.item.event.id : s.item.key,
        lane: s.lane,
      })),
    ).toEqual([
      { id: 'sprint', lane: 0 },
      { id: 'conf', lane: 1 },
      { id: 'deploy', lane: 2 },
    ]);
    expect(tabletWeek2.days[1]?.reservedLanes).toBe(3);
    expect(tabletWeek2.days[1]?.visibleSingleDayItems).toHaveLength(1);
    expect(tabletWeek2.days[1]?.overflowCount).toBe(0);

    // Direct layoutMonthSpanningLanes honors preferredLanes when continuing across weeks
    const directSegments = layoutMonthSpanningLanes(
      items.filter((i) => i.firstDay !== i.lastDay),
      ['2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19'],
      {
        preferredLanes: new Map([
          [items.find((i) => i.kind === 'event' && i.event.id === 'conf')!.key, 0],
          [items.find((i) => i.kind === 'event' && i.event.id === 'sprint')!.key, 1],
        ]),
      },
    );
    expect(directSegments.slice(0, 2).map((s) => (s.item.kind === 'event' ? s.item.event.id : s.item.key))).toEqual([
      'conf',
      'sprint',
    ]);
  });
});

describe('calendar-nav-bus', () => {
  afterEach(() => {
    resetCalendarNavigationBus();
  });

  it('queues pre-mount Mini Calendar date jumps, rejects invalid dates, and delivers live jumps directly', () => {
    expect(jumpCalendarToDate('not-a-date')).toBeNull();
    expect(takePendingCalendarNavigationRequest()).toBeNull();

    const queued = jumpCalendarToDate('2026-12-24', { view: 'day', source: 'workbench-mini-calendar' });
    expect(queued).not.toBeNull();
    expect(queued?.date).toBe('2026-12-24');
    expect(queued?.view).toBe('day');

    const drained = takePendingCalendarNavigationRequest();
    expect(drained?.date).toBe('2026-12-24');
    expect(takePendingCalendarNavigationRequest()).toBeNull();

    const received: string[] = [];
    const unsubscribe = subscribeCalendarNavigationRequests((req) => {
      received.push(`${req.date}:${req.view ?? ''}`);
    });
    requestCalendarNavigation({ date: '2026-12-31', view: 'month', source: 'workbench-mini-calendar' });
    expect(received).toEqual(['2026-12-31:month']);
    expect(takePendingCalendarNavigationRequest()).toBeNull();
    unsubscribe();
  });
});

describe('calendar-queries: keys, chunked pagination, FTS5 hydration & view prefs', () => {
  afterEach(() => {
    resetCalendarViewPreferences();
  });

  it('roots query keys under calendar, calendar-birthdays, and tasks for sync invalidation', () => {
    expect(CALENDAR_QUERY_KEYS.calendars[0]).toBe('calendar');
    expect(CALENDAR_QUERY_KEYS.occurrences('2026-12-01', '2027-01-01', 'UTC')[0]).toBe('calendar');
    expect(CALENDAR_QUERY_KEYS.birthdays('2026-12-01', '2026-12-31')[0]).toBe('calendar-birthdays');
    expect(CALENDAR_QUERY_KEYS.tasks('2026-12-01', '2026-12-31', 'UTC')[0]).toBe('tasks');
  });

  it('chunks occurrence requests <= 90 days, birthday requests <= 60 days, paginates empty birthday pages, and hydrates cache.db FTS5', async () => {
    const occurrenceCalls: { start: string; end: string; after?: string }[] = [];
    const birthdayCalls: { from: string; to: string; after?: string }[] = [];
    const taskCalls: { due_from: string; due_to: string; after?: string }[] = [];

    const mockClient = {
      GET: jest.fn(async (path: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
        const q = opts?.params?.query ?? {};
        if (path === '/api/v1/calendar/occurrences') {
          occurrenceCalls.push({
            start: String(q.start),
            end: String(q.end),
            after: q.after ? String(q.after) : undefined,
          });
          if (!q.after && q.start === '2026-01-01') {
            return {
              data: {
                items: [
                  {
                    id: 'evt_a',
                    calendar_id: 'cal_work',
                    summary: 'Kickoff',
                    start: '2026-01-10T10:00:00Z',
                    end: '2026-01-10T11:00:00Z',
                    editable_start: true,
                    recurring: false,
                    etag: '"e1"',
                  },
                ],
                incomplete: false,
                next_cursor: 'cur_2',
              },
              response: new Response(null, { status: 200 }),
            };
          }
          return {
            data: {
              items: [
                {
                  id: 'evt_a',
                  calendar_id: 'cal_work',
                  summary: 'Kickoff',
                  start: '2026-01-10T10:00:00Z',
                  end: '2026-01-10T11:00:00Z',
                  editable_start: true,
                  recurring: false,
                  etag: '"e1"',
                },
                {
                  id: 'evt_b',
                  calendar_id: 'cal_work',
                  summary: 'Spring review',
                  start: '2026-04-15T14:00:00Z',
                  end: '2026-04-15T15:00:00Z',
                  editable_start: true,
                  recurring: false,
                  etag: '"e2"',
                },
              ],
              incomplete: false,
              next_cursor: null,
            },
            response: new Response(null, { status: 200 }),
          };
        }

        if (path === '/api/v1/calendar/birthdays') {
          birthdayCalls.push({
            from: String(q.from),
            to: String(q.to),
            after: q.after ? String(q.after) : undefined,
          });
          if (!q.after && q.from === '2026-01-01') {
            // Empty page with next_cursor must still continue paginating!
            return {
              data: { items: [], next_cursor: 'b_page_2' },
              response: new Response(null, { status: 200 }),
            };
          }
          return {
            data: {
              items: [{ contact_id: 'cnt_1', summary: "Ava's birthday", date: '2026-01-20' }],
              next_cursor: null,
            },
            response: new Response(null, { status: 200 }),
          };
        }

        if (path === '/api/v1/tasks') {
          taskCalls.push({
            due_from: String(q.due_from),
            due_to: String(q.due_to),
            after: q.after ? String(q.after) : undefined,
          });
          return {
            data: {
              items: [
                {
                  id: 'tsk_1',
                  task_number: 1,
                  ref: 'T-01',
                  column_id: 'col_inbox',
                  title: 'Prepare deck',
                  description: '',
                  priority: 'high',
                  due_date: '2026-01-12',
                  position: 'a0',
                  has_recurrence: false,
                  created_at: '2026-01-01T00:00:00Z',
                  updated_at: '2026-01-01T00:00:00Z',
                  version: 1,
                  etag: '"t1"',
                },
              ],
              has_more: false,
              next_cursor: null,
            },
            response: new Response(null, { status: 200 }),
          };
        }

        throw new Error(`Unexpected path: ${path}`);
      }),
    } as unknown as OutpostApiClient;

    const txSql: string[] = [];
    const fakeCacheStore = {
      withTransaction: jest.fn(async (fn: (tx: unknown) => Promise<void>) => {
        await fn({
          run: jest.fn(async (sql: string) => {
            txSql.push(sql);
            return { changes: 1, lastInsertRowId: 1 };
          }),
          getFirst: jest.fn(async () => null),
          getAll: jest.fn(async () => []),
        });
      }),
    } as unknown as CacheStore;

    // 120-day occurrence window -> splits into 2 chunks (<= 90 days each)
    const occ = await fetchCalendarOccurrencesRange(mockClient, {
      start: '2026-01-01',
      end: '2026-05-01',
      timezone: 'UTC',
      cacheStore: fakeCacheStore,
      calendarNameById: { cal_work: 'Work' },
    });
    expect(occurrenceCalls.length).toBeGreaterThanOrEqual(3); // 2 pages in chunk 1 + chunk 2
    expect(occ.items.map((e) => e.id)).toEqual(['evt_a', 'evt_b']);
    expect(txSql.some((s) => s.includes('calendar_search_items'))).toBe(true);

    // 90-day birthday window -> splits into 2 chunks (<= 60 days each) and follows empty-item cursor
    const bdays = await fetchBirthdayOccurrencesRange(mockClient, {
      from: '2026-01-01',
      to: '2026-04-01',
    });
    expect(birthdayCalls.length).toBeGreaterThanOrEqual(3);
    expect(bdays).toHaveLength(1);
    expect(bdays[0]?.contact_id).toBe('cnt_1');

    // Tasks range hydrates tasks_search_items
    const tasks = await fetchCalendarTasksRange(mockClient, {
      from: '2026-01-01',
      to: '2026-01-31',
      timezone: 'UTC',
      cacheStore: fakeCacheStore,
    });
    expect(taskCalls).toHaveLength(1);
    expect(tasks).toHaveLength(1);
    expect(txSql.some((s) => s.includes('tasks_search_items'))).toBe(true);
  });

  it('persists and hydrates remembered phone and tablet Calendar views per device scope', async () => {
    const files = new Map<string, string>();
    const textFiles: TextFileStore = {
      async readText(path: string) {
        return files.get(path) ?? null;
      },
      async writeText(path: string, content: string) {
        files.set(path, content);
      },
      async deleteFile(path: string) {
        files.delete(path);
      },
    };
    const store = createCalendarViewPreferencesStore(
      {
        persistentScopeDir: '/mem/scope-a',
        scope: {
          instanceUrl: 'https://inst-a.example',
          instanceKey: 'inst-a',
          userId: 'usr-a',
          userKey: 'usr-a',
        },
      },
      textFiles,
    );

    await hydrateCalendarViewPreferences(store);
    expect(getCalendarViewPreferences()).toEqual({ phoneView: 'agenda', tabletView: 'week' });

    setRememberedCalendarView(false, 'month');
    setRememberedCalendarView(true, 'work-week');
    await flushCalendarViewPreferencesWrites();

    resetCalendarViewPreferences();
    expect(getCalendarViewPreferences()).toEqual({ phoneView: 'agenda', tabletView: 'week' });

    await hydrateCalendarViewPreferences(store);
    expect(getCalendarViewPreferences()).toEqual({ phoneView: 'month', tabletView: 'work-week' });
  });

  it('filters overlapping cached occurrences and falls back to cache.db calendars & occurrences offline', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 60_000 } },
    });
    const workCal: CalendarResource = {
      id: 'cal_work',
      name: 'Work',
      slug: 'work',
      color: '#3b82f6',
      order: 0,
      hidden: false,
      read_only: false,
      dav_exposed: true,
      etag: '"c1"',
    };
    const decEvent: CalendarEventResource = {
      id: 'evt_dec',
      calendar_id: 'cal_work',
      summary: 'December Launch',
      start: '2026-12-09T15:00:00Z',
      end: '2026-12-09T16:00:00Z',
      editable_start: true,
      recurring: false,
      etag: '"e-dec"',
    };
    const janEvent: CalendarEventResource = {
      id: 'evt_jan',
      calendar_id: 'cal_work',
      summary: 'January Kickoff',
      start: '2027-01-10T15:00:00Z',
      end: '2027-01-10T16:00:00Z',
      editable_start: true,
      recurring: false,
      etag: '"e-jan"',
    };

    expect(calendarEventOverlapsRange(decEvent, '2026-12-09', '2026-12-10', 'UTC')).toBe(true);
    expect(calendarEventOverlapsRange(janEvent, '2026-12-09', '2026-12-10', 'UTC')).toBe(false);
    expect(
      filterOccurrencesForRange([decEvent, janEvent], '2026-12-09', '2026-12-10', 'UTC').map(
        (e) => e.id,
      ),
    ).toEqual(['evt_dec']);

    // Seed a wide Agenda query range and query a narrower Day range from overlapping cache
    queryClient.setQueryData(
      CALENDAR_QUERY_KEYS.occurrences('2026-11-25', '2027-01-24', 'UTC'),
      { items: [decEvent, janEvent], incomplete: false },
    );

    const overlapping = collectOverlappingCachedOccurrences(queryClient, {
      start: '2026-12-09',
      end: '2026-12-10',
      timezone: 'UTC',
    });
    expect(overlapping?.items.map((e) => e.id)).toEqual(['evt_dec']);

    // Fallback calendars synthesize visible entries only when live calendars are empty
    const synthesized = resolveOfflineFallbackCalendars([], [decEvent]);
    expect(synthesized).toHaveLength(1);
    expect(synthesized[0]?.id).toBe('cal_work');
    expect(synthesized[0]?.hidden).toBe(false);

    // Hidden live calendar is strictly respected (never unhidden by fallback)
    const hiddenWork: CalendarResource = { ...workCal, hidden: true };
    expect(resolveOfflineFallbackCalendars([hiddenWork], [decEvent])).toEqual([hiddenWork]);

    // cache.db fallback reads persisted occurrences and calendars cleanly
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: ':memory:',
      driver: createNodeSqliteDriver(),
    });
    try {
      await upsertCalendarOccurrences(cacheStore, [decEvent, janEvent], {
        calendarNameById: { cal_work: 'Work' },
      });
      const dbCalendars = await readCachedCalendarsFromDb(cacheStore);
      expect(dbCalendars.map((c) => ({ id: c.id, name: c.name }))).toEqual([
        { id: 'cal_work', name: 'Work' },
      ]);

      const dbDec = await readCachedOccurrencesFromDb(cacheStore, {
        start: '2026-12-09',
        end: '2026-12-10',
        timezone: 'UTC',
      });
      expect(dbDec.items.map((e) => e.id)).toEqual(['evt_dec']);
      expect(dbDec.items[0]?.start_zone).toBeUndefined();

      // Deduplicates recurring series master row when concrete occurrence instance exists,
      // and preserves multi-day spans starting before the requested window
      await upsertCalendarOccurrences(
        cacheStore,
        [
          {
            id: 'evt_rec',
            calendar_id: 'cal_work',
            summary: 'Weekly Sync',
            start: '2026-12-09T15:00:00Z',
            end: '2026-12-09T16:00:00Z',
            recurring: true,
            etag: '"r1"',
          },
          {
            id: 'evt_rec',
            recurrence_id: '2026-12-09T15:00:00Z',
            calendar_id: 'cal_work',
            summary: 'Weekly Sync',
            start: '2026-12-09T15:00:00Z',
            end: '2026-12-09T16:00:00Z',
            recurring: true,
            etag: '"r1"',
          },
          {
            id: 'evt_multiday',
            calendar_id: 'cal_work',
            summary: 'Weeklong Conference',
            start: '2026-12-04',
            end: '2026-12-12',
            recurring: false,
            etag: '"m1"',
          },
        ],
        { calendarNameById: { cal_work: 'Work Renamed' } },
      );

      // Renamed calendar still groups to a single calendar_id (no duplicate keys)
      const groupedCalendars = await readCachedCalendarsFromDb(cacheStore);
      expect(groupedCalendars).toHaveLength(1);

      const dbWithRecurring = await readCachedOccurrencesFromDb(cacheStore, {
        start: '2026-12-09',
        end: '2026-12-10',
        timezone: 'UTC',
      });
      expect(dbWithRecurring.items.filter((e) => e.id === 'evt_rec')).toHaveLength(1);
      expect(dbWithRecurring.items.some((e) => e.id === 'evt_multiday')).toBe(true);
    } finally {
      queryClient.clear();
      await cacheStore.close();
    }
  });

  it('computes deterministic Agenda SectionList item layouts across headers, items, and zero-height footers', () => {
    const workCal: CalendarResource = {
      id: 'cal_work',
      name: 'Work',
      slug: 'work',
      color: '#3b82f6',
      order: 0,
      hidden: false,
      read_only: false,
      dav_exposed: true,
      etag: '"c1"',
    };
    const items = projectScheduleItems({
      events: [
        {
          id: 'e1',
          calendar_id: 'cal_work',
          summary: 'Standup',
          start: '2026-12-09T10:00:00Z',
          end: '2026-12-09T11:00:00Z',
          editable_start: true,
          recurring: false,
          etag: '"e1"',
        },
      ],
      calendars: [workCal],
      birthdays: [],
      tasks: [
        {
          id: 't1',
          task_number: 1,
          ref: 'T-01',
          column_id: 'col_inbox',
          title: 'Ship polish',
          description: '',
          priority: 'none',
          due_date: '2026-12-09',
          position: 'a0',
          has_recurrence: false,
          created_at: '2026-12-01T10:00:00Z',
          updated_at: '2026-12-01T10:00:00Z',
          version: 1,
          etag: '"t1"',
        },
      ],
      today: '2026-12-09',
      displayTimeZone: 'UTC',
      showBirthdays: true,
      showTasks: true,
    });
    const sections = buildAgendaSections({
      startDate: '2026-12-09',
      endDate: '2026-12-10',
      today: '2026-12-09',
      items,
    });

    const layouts = computeAgendaItemLayouts(sections, {
      isCard: false,
      isDualTimeZone: false,
      listHeaderHeight: 44,
      cardTopMargin: 8,
      cardBottomMargin: 8,
      cardGap: 8,
    });

    // 1 section with 2 rows -> header + row0 (task) + row1 (event) + footer (0) = 4 indices
    expect(layouts).toHaveLength(4);
    expect(layouts[0]?.offset).toBe(44);
    expect(layouts[1]?.offset).toBe((layouts[0]?.offset ?? 0) + (layouts[0]?.length ?? 0));
    expect(layouts[2]?.offset).toBe((layouts[1]?.offset ?? 0) + (layouts[1]?.length ?? 0));
    expect(layouts[3]?.length).toBe(0);

    // At fontScale 1.5, header and row heights scale proportionally so Large Text never clips
    const scaledLayouts = computeAgendaItemLayouts(sections, {
      isCard: false,
      isDualTimeZone: false,
      listHeaderHeight: 66,
      cardTopMargin: 8,
      cardBottomMargin: 8,
      cardGap: 8,
      fontScale: 1.5,
    });
    expect(scaledLayouts[0]?.length).toBeGreaterThan(layouts[0]!.length);
    expect(scaledLayouts[2]?.length).toBeGreaterThan(layouts[2]!.length);
    expect(scaledLayouts[1]?.offset).toBe((scaledLayouts[0]?.offset ?? 0) + (scaledLayouts[0]?.length ?? 0));
  });
});
