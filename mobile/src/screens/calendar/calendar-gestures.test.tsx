import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { components, OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as Haptics from 'expo-haptics';
import React from 'react';
import { Dimensions, StyleSheet } from 'react-native';
import * as RNGH from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { CalendarResource } from '@/calendar-primitives';
import {
  CALENDAR_PENDING_ACTIONS,
  CALENDAR_QUEUE_ERROR_CODES,
  TASK_PENDING_ACTIONS,
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerCalendarReplayRules,
  registerTaskReplayRules,
  type PendingChangesEngine,
  type QueueAuthSession,
} from '@/queue';
import {
  createDurableWave2StagingStore,
  openDurableDatabase,
  type DurableStore,
  type DurableWave2StagingStore,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { ToastHost, resetToastStore } from '@/surfaces';
import { ThemeProvider, getPaletteTokens } from '@/theme';

import { CalendarScreen } from './CalendarScreen';
import {
  CALENDAR_LONG_PRESS_MAX_DISTANCE_PT,
  CALENDAR_LONG_PRESS_MIN_DURATION_MS,
  CALENDAR_RESIZE_PROXIMITY_PT,
  MIN_EVENT_DURATION_MINUTES,
  buildTaskSnoozeUndoTarget,
  calendarDragReducer,
  canDragScheduleItem,
  canEditRecurringSeriesOnDrag,
  canResizeScheduleItem,
  computeDayToDayEventMove,
  computeEmptySlotDragRange,
  computeEventGesturePatch,
  computeTaskSnoozeTarget,
  computeTimedEventDragTarget,
  computeTimedEventResizeTarget,
  createInitialCalendarDragState,
  evaluateLongPressHold,
  formatMinutesHHMM,
  formatWallClockAtMinutes,
  isCalendarScrollDisabled,
  isNearExistingEventResizeEdge,
  normalizeMonthCreateRange,
  resolveAllDayTaskDropMinutes,
  resolveLongPressCreateSlot,
  resolveMonthCreateDragRange,
  resolveMonthGridDropDate,
  resolveStackedWeekDropDay,
  snapMinutesToIncrement,
} from './CalendarTouchGestures';
import {
  buildMonthGridWeeks,
  projectScheduleItems,
  type CalendarEventResource,
  type CalendarTaskResource,
  type ProjectedBirthdayItem,
  type ProjectedEventItem,
  type ProjectedTaskItem,
} from './calendar-projection';
import {
  CALENDAR_QUERY_KEYS,
  resetCalendarViewPreferences,
} from './calendar-queries';

type CalendarEventDocument = components['schemas']['CalendarEventDocument'];

interface MockGesture {
  readonly type: string;
  readonly config: Record<string, unknown>;
  readonly handlers: Record<string, (...args: unknown[]) => unknown>;
}

const getMockGesture = (testId: string): MockGesture | undefined =>
  (RNGH as unknown as { __getMockGestureByTestId: (id: string) => MockGesture | undefined }).__getMockGestureByTestId(
    testId,
  );

const clearMockGestures = (): void => {
  (RNGH as unknown as { __clearMockGestures: () => void }).__clearMockGestures();
};

async function firePan2D(
  testId: string,
  steps: {
    readonly updates?: readonly { readonly translationX?: number; readonly translationY?: number }[];
    readonly end: { readonly translationX?: number; readonly translationY?: number };
    readonly success?: boolean;
    readonly onDuringDrag?: () => void;
  },
): Promise<void> {
  const gesture = getMockGesture(testId);
  if (!gesture) {
    throw new Error(`Expected registered RNGH gesture "${testId}"`);
  }
  const success = steps.success ?? true;
  await act(async () => {
    gesture.handlers.onBegin?.({ x: 100, y: 100, absoluteX: 100, absoluteY: 100 });
    gesture.handlers.onStart?.({
      x: 100,
      y: 100,
      absoluteX: 100,
      absoluteY: 100,
      translationX: 0,
      translationY: 0,
      velocityX: 0,
      velocityY: 0,
    });
  });
  for (const update of steps.updates ?? []) {
    const tx = update.translationX ?? 0;
    const ty = update.translationY ?? 0;
    await act(async () => {
      gesture.handlers.onUpdate?.({
        x: 100 + tx,
        y: 100 + ty,
        absoluteX: 100 + tx,
        absoluteY: 100 + ty,
        translationX: tx,
        translationY: ty,
        velocityX: 0,
        velocityY: 0,
      });
    });
  }
  steps.onDuringDrag?.();
  const endTx = steps.end.translationX ?? 0;
  const endTy = steps.end.translationY ?? 0;
  const endEvt = {
    x: 100 + endTx,
    y: 100 + endTy,
    absoluteX: 100 + endTx,
    absoluteY: 100 + endTy,
    translationX: endTx,
    translationY: endTy,
    velocityX: 0,
    velocityY: 0,
  };
  await act(async () => {
    gesture.handlers.onEnd?.(endEvt, success);
    gesture.handlers.onFinalize?.(endEvt, success);
  });
}

const WORK_CAL: CalendarResource = {
  id: 'cal_work',
  name: 'Work',
  slug: 'work',
  color: '#3b82f6',
  order: 0,
  hidden: false,
  read_only: false,
  dav_exposed: true,
  etag: '"cal-work-1"',
};

const READONLY_CAL: CalendarResource = {
  id: 'cal_holidays',
  name: 'Holidays',
  slug: 'holidays',
  color: '#16a34a',
  order: 1,
  hidden: false,
  read_only: true,
  dav_exposed: false,
  etag: '"cal-hol-1"',
};

function makeProjectedEvent(
  overrides: Partial<CalendarEventResource> = {},
  calendar: CalendarResource = WORK_CAL,
): ProjectedEventItem {
  const resource: CalendarEventResource = {
    id: 'evt_1',
    calendar_id: calendar.id,
    summary: 'Design Review',
    start: '2026-12-09T10:00:00',
    end: '2026-12-09T11:00:00',
    editable_start: true,
    recurring: false,
    etag: '"evt-1"',
    ...overrides,
  };
  const [item] = projectScheduleItems({
    events: [resource],
    calendars: [calendar],
    today: '2026-12-09',
    displayTimeZone: 'UTC',
  });
  return item as ProjectedEventItem;
}

function makeProjectedTask(overrides: Partial<CalendarTaskResource> = {}): ProjectedTaskItem {
  const task: CalendarTaskResource = {
    id: 'tsk_1',
    ref: 'T-12',
    task_number: 12,
    version: 1,
    column_id: 'col_todo',
    title: 'Prepare release notes',
    description: '',
    priority: 'medium',
    position: 'a0',
    due_date: '2026-12-09',
    due_time: undefined,
    has_recurrence: false,
    etag: '"tsk-1"',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
  const [item] = projectScheduleItems({
    events: [],
    calendars: [WORK_CAL],
    tasks: [task],
    today: '2026-12-09',
    displayTimeZone: 'UTC',
    showTasks: true,
  });
  return item as ProjectedTaskItem;
}

function makeProjectedBirthday(): ProjectedBirthdayItem {
  const [item] = projectScheduleItems({
    events: [],
    calendars: [WORK_CAL],
    birthdays: [
      {
        contact_id: 'cnt_1',
        date: '2026-12-09',
        summary: "Kenji's Birthday",
      },
    ],
    today: '2026-12-09',
    displayTimeZone: 'UTC',
    showBirthdays: true,
  });
  return item as ProjectedBirthdayItem;
}

describe('Slice 1: CalendarTouchGestures pure math & scroll-vs-drag state machine', () => {
  it('snaps long-press empty grid slots to 15-min and 30-min boundaries and clamps near midnight', () => {
    expect(snapMinutesToIncrement(614, 15)).toBe(615);
    expect(snapMinutesToIncrement(607, 15)).toBe(600);
    expect(snapMinutesToIncrement(616, 30)).toBe(630);
    expect(snapMinutesToIncrement(-20, 15)).toBe(0);
    expect(snapMinutesToIncrement(1500, 15)).toBe(1440);

    // 10:28 at 60pt/hour -> snaps to 10:30 with 30-min increment and 60-min default duration
    expect(
      resolveLongPressCreateSlot({
        date: '2026-12-09',
        y: 10 * 60 + 28,
        hourHeight: 60,
        snapMinutes: 30,
        defaultDurationMinutes: 60,
      }),
    ).toEqual({
      date: '2026-12-09',
      startMinutes: 10 * 60 + 30,
      endMinutes: 11 * 60 + 30,
    });

    // 14:17 at 60pt/hour with 15-min snap -> 14:15 to 14:45
    expect(
      resolveLongPressCreateSlot({
        date: '2026-12-09',
        y: 14 * 60 + 17,
        hourHeight: 60,
        snapMinutes: 15,
        defaultDurationMinutes: 30,
      }),
    ).toEqual({
      date: '2026-12-09',
      startMinutes: 14 * 60 + 15,
      endMinutes: 14 * 60 + 45,
    });

    // Near 23:55 -> clamps start to 23:45 and end to 24:00 (1440)
    expect(
      resolveLongPressCreateSlot({
        date: '2026-12-09',
        y: 23 * 60 + 55,
        hourHeight: 60,
        snapMinutes: 15,
        defaultDurationMinutes: 60,
      }),
    ).toEqual({
      date: '2026-12-09',
      startMinutes: 23 * 60 + 45,
      endMinutes: 24 * 60,
    });

    expect(formatMinutesHHMM(9 * 60 + 15)).toBe('09:15');
    expect(formatWallClockAtMinutes('2026-12-09', 9 * 60 + 15)).toBe('2026-12-09T09:15:00');
    // Midnight (1440) rolls cleanly onto the next civil day at 00:00:00 (never T24:00:00)
    expect(formatWallClockAtMinutes('2026-12-09', 24 * 60)).toBe('2026-12-10T00:00:00');
  });

  it('disambiguates scroll vs drag so normal scrolling cancels pending holds and only armed drag disables scroll', () => {
    expect(CALENDAR_LONG_PRESS_MIN_DURATION_MS).toBeGreaterThanOrEqual(300);
    expect(CALENDAR_LONG_PRESS_MAX_DISTANCE_PT).toBeLessThanOrEqual(12);

    // Finger still within tolerance before minDuration -> holding
    expect(
      evaluateLongPressHold({
        dx: 3,
        dy: 4,
        elapsedMs: 180,
      }),
    ).toBe('holding');

    // Vertical scroll movement exceeds tolerance before minDuration -> cancelled_by_move
    expect(
      evaluateLongPressHold({
        dx: 1,
        dy: CALENDAR_LONG_PRESS_MAX_DISTANCE_PT + 4,
        elapsedMs: 120,
      }),
    ).toBe('cancelled_by_move');

    // Horizontal swipe movement exceeds tolerance even after minDuration if pre-arm move -> cancelled
    expect(
      evaluateLongPressHold({
        dx: CALENDAR_LONG_PRESS_MAX_DISTANCE_PT + 2,
        dy: 0,
        elapsedMs: CALENDAR_LONG_PRESS_MIN_DURATION_MS + 50,
      }),
    ).toBe('cancelled_by_move');

    // Clean hold inside tolerance for >= minDuration -> armed
    expect(
      evaluateLongPressHold({
        dx: 2,
        dy: -3,
        elapsedMs: CALENDAR_LONG_PRESS_MIN_DURATION_MS,
      }),
    ).toBe('armed');

    const eventItem = makeProjectedEvent();
    let state = createInitialCalendarDragState();
    expect(isCalendarScrollDisabled(state)).toBe(false);

    // Begin hold -> scroll remains enabled while holding
    state = calendarDragReducer(state, {
      type: 'begin_hold',
      target: { kind: 'event', item: eventItem },
      startX: 100,
      startY: 200,
      nowMs: 1000,
    });
    expect(state.kind).toBe('holding');
    expect(isCalendarScrollDisabled(state)).toBe(false);

    // Moving finger during hold (normal scroll) cancels back to idle, never disabling scroll
    const afterScrollMove = calendarDragReducer(state, {
      type: 'move_hold',
      x: 100,
      y: 200 + CALENDAR_LONG_PRESS_MAX_DISTANCE_PT + 6,
      nowMs: 1120,
    });
    expect(afterScrollMove.kind).toBe('idle');
    expect(isCalendarScrollDisabled(afterScrollMove)).toBe(false);

    // Arming after clean hold disables scroll
    const armed = calendarDragReducer(state, {
      type: 'arm_drag',
      originDay: '2026-12-09',
      originStartMinutes: 600,
      durationMinutes: 60,
      preview: {
        date: '2026-12-09',
        startMinutes: 600,
        endMinutes: 660,
        title: 'Design Review',
        color: '#3b82f6',
      },
    });
    expect(armed.kind).toBe('dragging');
    expect(isCalendarScrollDisabled(armed)).toBe(true);

    // Finishing drag re-enables scroll
    const settled = calendarDragReducer(armed, { type: 'end' });
    expect(settled.kind).toBe('idle');
    expect(isCalendarScrollDisabled(settled)).toBe(false);
  });

  it('snaps timed event drag across columns and 15-min increments while preserving duration', () => {
    const days = ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'];
    const result = computeTimedEventDragTarget({
      days,
      originDayIndex: 2, // 2026-12-09
      originStartMinutes: 10 * 60,
      durationMinutes: 75,
      translationX: 105, // +1 column at 100pt width
      translationY: 46, // +46 min at 60pt/hr -> snaps to +45 min (10:45)
      columnWidth: 100,
      hourHeight: 60,
    });

    expect(result).toEqual({
      date: '2026-12-10',
      startMinutes: 10 * 60 + 45,
      endMinutes: 12 * 60,
      startWall: '2026-12-10T10:45:00',
      endWall: '2026-12-10T12:00:00',
      changed: true,
    });

    // Dragging past bottom clamps start so 75-min duration fits inside 24:00
    const clampedBottom = computeTimedEventDragTarget({
      days,
      originDayIndex: 2,
      originStartMinutes: 22 * 60,
      durationMinutes: 75,
      translationX: 0,
      translationY: 300,
      columnWidth: 100,
      hourHeight: 60,
    });
    expect(clampedBottom.startMinutes).toBe(24 * 60 - 75);
    expect(clampedBottom.endMinutes).toBe(24 * 60);
    expect(clampedBottom.endWall).toBe('2026-12-10T00:00:00');
  });

  it('snaps bottom-edge resize to 15-min increments with >= 15 min floor and day-end clamp', () => {
    // Extend 10:00-11:00 by +32pt -> snaps to 11:30
    const extended = computeTimedEventResizeTarget({
      date: '2026-12-09',
      startMinutes: 10 * 60,
      originalEndMinutes: 11 * 60,
      translationY: 32,
      hourHeight: 60,
    });
    expect(extended).toEqual({
      date: '2026-12-09',
      startMinutes: 10 * 60,
      endMinutes: 11 * 60 + 30,
      endWall: '2026-12-09T11:30:00',
      changed: true,
    });

    // Shrink past start -> clamps to minimum 15-min duration
    const shrunk = computeTimedEventResizeTarget({
      date: '2026-12-09',
      startMinutes: 10 * 60,
      originalEndMinutes: 11 * 60,
      translationY: -120,
      hourHeight: 60,
    });
    expect(shrunk.endMinutes).toBe(10 * 60 + MIN_EVENT_DURATION_MINUTES);
    expect(shrunk.endWall).toBe('2026-12-09T10:15:00');

    // Extend past midnight -> clamps to 24:00 (next day 00:00:00)
    const pastMidnight = computeTimedEventResizeTarget({
      date: '2026-12-09',
      startMinutes: 23 * 60,
      originalEndMinutes: 23 * 60 + 30,
      translationY: 180,
      hourHeight: 60,
    });
    expect(pastMidnight.endMinutes).toBe(24 * 60);
    expect(pastMidnight.endWall).toBe('2026-12-10T00:00:00');
  });

  it('preserves original wall-clock time-of-day, overnight duration, all-day span, foreign timezone, and floating semantics', () => {
    // Zoned event preserves its own timezone on day-to-day move
    const zonedTimed = makeProjectedEvent({
      start: '2026-12-09T19:30:00Z',
      end: '2026-12-09T20:45:00Z',
      start_zone: 'America/New_York',
    });
    const movedZoned = computeDayToDayEventMove({
      item: zonedTimed,
      targetDate: '2026-12-12',
      timezone: 'America/Los_Angeles',
      document: makeDocFromResource(zonedTimed.event, {
        wall_start: '2026-12-09T14:30:00',
        wall_end: '2026-12-09T15:45:00',
        timezone: 'America/New_York',
      }),
    });
    expect(movedZoned).toEqual({
      changed: true,
      dayDelta: 3,
      start: '2026-12-12T14:30:00',
      end: '2026-12-12T15:45:00',
      timezone: 'America/New_York',
      previousStart: '2026-12-09T14:30:00',
      previousEnd: '2026-12-09T15:45:00',
      previousTimezone: 'America/New_York',
    });

    // S4: Floating event (no timezone, no Z suffix) omits timezone on day-to-day move, grid move, resize, and Undo
    const floatingTimed = makeProjectedEvent({
      start: '2026-12-09T14:30:00',
      end: '2026-12-09T15:45:00',
    });
    const floatingDoc = makeDocFromResource(floatingTimed.event, { timezone: undefined });
    const movedFloating = computeEventGesturePatch({
      kind: 'move',
      item: floatingTimed,
      targetDate: '2026-12-09',
      startMinutes: 16 * 60,
      endMinutes: 17 * 60 + 15,
      displayTimeZone: 'America/Los_Angeles',
      document: floatingDoc,
    });
    expect(movedFloating).toEqual({
      changed: true,
      patch: { start: '2026-12-09T16:00:00', end: '2026-12-09T17:15:00' },
      previousPatch: { start: '2026-12-09T14:30:00', end: '2026-12-09T15:45:00' },
    });
    expect(movedFloating.patch).not.toHaveProperty('timezone');
    expect(movedFloating.previousPatch).not.toHaveProperty('timezone');

    // S4: Foreign-TZ event (America/New_York) dragged in America/Los_Angeles grid converts back into America/New_York
    const nyDoc = makeDocFromResource(zonedTimed.event, {
      start: '2026-12-09T15:00:00Z',
      end: '2026-12-09T16:00:00Z',
      wall_start: '2026-12-09T10:00:00',
      wall_end: '2026-12-09T11:00:00',
      timezone: 'America/New_York',
    });
    // Viewing in LA (PST = UTC-8): dragging to 08:00..09:00 PST => 11:00..12:00 EST (America/New_York)
    const movedForeign = computeEventGesturePatch({
      kind: 'move',
      item: zonedTimed,
      targetDate: '2026-12-09',
      startMinutes: 8 * 60,
      endMinutes: 9 * 60,
      displayTimeZone: 'America/Los_Angeles',
      document: nyDoc,
    });
    expect(movedForeign).toEqual({
      changed: true,
      patch: {
        start: '2026-12-09T11:00:00',
        end: '2026-12-09T12:00:00',
        timezone: 'America/New_York',
      },
      previousPatch: {
        start: '2026-12-09T10:00:00',
        end: '2026-12-09T11:00:00',
        timezone: 'America/New_York',
      },
    });

    // Multi-day all-day event (Dec 9..Dec 11 exclusive -> 2-day span) dragged to Dec 14
    const allDay = makeProjectedEvent({
      start: '2026-12-09',
      end: '2026-12-11',
    });
    const movedAllDay = computeDayToDayEventMove({
      item: allDay,
      targetDate: '2026-12-14',
      timezone: 'America/New_York',
    });
    expect(movedAllDay).toEqual({
      changed: true,
      dayDelta: 5,
      start: '2026-12-14',
      end: '2026-12-16',
      timezone: undefined,
      previousStart: '2026-12-09',
      previousEnd: '2026-12-11',
      previousTimezone: undefined,
    });

    // B2: Stacked Week drop resolution uses cumulative heights even when FlatList cells all report y: 0!
    const weekDays = [
      '2026-12-06',
      '2026-12-07',
      '2026-12-08',
      '2026-12-09',
      '2026-12-10',
      '2026-12-11',
      '2026-12-12',
    ];
    expect(
      resolveStackedWeekDropDay({
        days: weekDays,
        originDay: '2026-12-10', // Thursday
        translationY: 95, // Down 1 row across variable heights
        dayLayouts: {
          '2026-12-06': { y: 0, height: 60 },
          '2026-12-07': { y: 0, height: 120 },
          '2026-12-08': { y: 0, height: 70 },
          '2026-12-09': { y: 0, height: 150 },
          '2026-12-10': { y: 0, height: 90 },
          '2026-12-11': { y: 0, height: 100 },
          '2026-12-12': { y: 0, height: 60 },
        },
      }),
    ).toBe('2026-12-11'); // Friday!

    // S5: All-day task dragged into scrolled hour grid accounts for scrollOffsetY + strip height
    expect(
      resolveAllDayTaskDropMinutes({
        translationY: 140, // 20pt strip offset + 120pt into grid (2 hours)
        scrollOffsetY: 7 * 60, // scrolled to 7:00 AM
        allDayStripOffset: 20,
        hourHeight: 60,
      }),
    ).toEqual({
      droppedInGrid: true,
      startMinutes: 9 * 60, // 9:00 AM (NOT 00:30!)
    });

    // S7: Recurring series rule guard
    const fixedWeekdaysDoc = makeDocFromResource(zonedTimed.event, {
      recurring: true,
      recurrence: { frequency: 'weekly', interval: 1, weekdays: ['TU', 'TH'] },
    });
    expect(
      canEditRecurringSeriesOnDrag({ kind: 'move', dayChanged: true, document: fixedWeekdaysDoc }),
    ).toBe(false);
    expect(
      canEditRecurringSeriesOnDrag({ kind: 'move', dayChanged: false, document: fixedWeekdaysDoc }),
    ).toBe(true);
    expect(
      canEditRecurringSeriesOnDrag({
        kind: 'move',
        dayChanged: false,
        document: makeDocFromResource(zonedTimed.event, { recurring: true, recurrence: undefined }),
      }),
    ).toBe(false);

    const monthWeeks = buildMonthGridWeeks({
      anchorDate: '2026-12-09',
      weekStart: 'sunday',
      today: '2026-12-09',
      items: [],
    });
    // Move right 2 cols (+2 days) and down 1 row (+7 days) = +9 days -> 2026-12-18
    expect(
      resolveMonthGridDropDate({
        weeks: monthWeeks,
        originDate: '2026-12-09',
        translationX: 110,
        translationY: 85,
        cellWidth: 55,
        cellHeight: 85,
      }),
    ).toBe('2026-12-18');
  });

  it('resolves Month press-hold-drag creation ranges including single-day, backward drags, and week-row wraps', () => {
    const monthWeeks = buildMonthGridWeeks({
      anchorDate: '2026-12-09',
      weekStart: 'sunday',
      today: '2026-12-09',
      items: [],
    });

    // Single-day release on anchor date
    expect(
      resolveMonthCreateDragRange({
        weeks: monthWeeks,
        anchorDate: '2026-12-09',
        translationX: 0,
        translationY: 0,
        cellWidth: 50,
        cellHeight: 80,
      }),
    ).toEqual({
      anchorDate: '2026-12-09',
      currentDate: '2026-12-09',
      startDate: '2026-12-09',
      endDate: '2026-12-09',
      dayCount: 1,
      isMultiDay: false,
    });

    // Forward same-week drag (Dec 9 -> Dec 12)
    expect(
      resolveMonthCreateDragRange({
        weeks: monthWeeks,
        anchorDate: '2026-12-09',
        translationX: 150,
        translationY: 0,
        cellWidth: 50,
        cellHeight: 80,
      }),
    ).toEqual({
      anchorDate: '2026-12-09',
      currentDate: '2026-12-12',
      startDate: '2026-12-09',
      endDate: '2026-12-12',
      dayCount: 4,
      isMultiDay: true,
    });

    // Backward same-week drag (Dec 9 -> Dec 7 normalizes to Dec 7..Dec 9)
    expect(
      resolveMonthCreateDragRange({
        weeks: monthWeeks,
        anchorDate: '2026-12-09',
        translationX: -100,
        translationY: 0,
        cellWidth: 50,
        cellHeight: 80,
      }),
    ).toEqual({
      anchorDate: '2026-12-09',
      currentDate: '2026-12-07',
      startDate: '2026-12-07',
      endDate: '2026-12-09',
      dayCount: 3,
      isMultiDay: true,
    });

    // Forward week-row wrap (Fri Dec 11 col 5 -> Tue Dec 15 col 2 next row)
    expect(
      resolveMonthCreateDragRange({
        weeks: monthWeeks,
        anchorDate: '2026-12-11',
        translationX: -150,
        translationY: 80,
        cellWidth: 50,
        cellHeight: 80,
      }),
    ).toEqual({
      anchorDate: '2026-12-11',
      currentDate: '2026-12-15',
      startDate: '2026-12-11',
      endDate: '2026-12-15',
      dayCount: 5,
      isMultiDay: true,
    });

    // Backward week-row wrap (Tue Dec 15 col 2 -> Fri Dec 11 col 5 previous row)
    expect(
      resolveMonthCreateDragRange({
        weeks: monthWeeks,
        anchorDate: '2026-12-15',
        translationX: 150,
        translationY: -80,
        cellWidth: 50,
        cellHeight: 80,
      }),
    ).toEqual({
      anchorDate: '2026-12-15',
      currentDate: '2026-12-11',
      startDate: '2026-12-11',
      endDate: '2026-12-15',
      dayCount: 5,
      isMultiDay: true,
    });

    // Direct helper normalization
    expect(normalizeMonthCreateRange('2026-12-20', '2026-12-18')).toEqual({
      anchorDate: '2026-12-20',
      currentDate: '2026-12-18',
      startDate: '2026-12-18',
      endDate: '2026-12-20',
      dayCount: 3,
      isMultiDay: true,
    });
  });

  it('enforces read-only, unresolved-zone, Birthday, and Task guards for drag and resize', () => {
    const writableEvent = makeProjectedEvent();
    const timedServerEvent = makeProjectedEvent({ editable_start: false });
    const recurringOccurrence = makeProjectedEvent({
      editable_start: false,
      recurring: true,
      recurrence_id: '2026-12-09T17:00:00Z',
    });
    const recurringWithoutId = makeProjectedEvent({
      editable_start: false,
      recurring: true,
      recurrence_id: undefined,
    });
    const unresolvedZoneEvent = makeProjectedEvent({ start_zone: 'Custom/Mars' });
    const allDayEvent = makeProjectedEvent({ start: '2026-12-09', end: '2026-12-10' });
    const readOnlyEvent = makeProjectedEvent({}, READONLY_CAL);
    const birthday = makeProjectedBirthday();
    const openTask = makeProjectedTask();
    const doneTask = makeProjectedTask({ completed_at: '2026-12-09T09:00:00Z' });

    expect(canDragScheduleItem(writableEvent)).toBe(true);
    expect(canResizeScheduleItem(writableEvent)).toBe(true);

    // Backend sets editable_start=false on normal events with DTEND/TZID/RRULE;
    // drag & resize must still be allowed (matching web schedule.tsx).
    expect(canDragScheduleItem(timedServerEvent)).toBe(true);
    expect(canResizeScheduleItem(timedServerEvent)).toBe(true);

    expect(canDragScheduleItem(recurringOccurrence)).toBe(true);
    expect(canResizeScheduleItem(recurringOccurrence)).toBe(true);

    expect(canDragScheduleItem(recurringWithoutId)).toBe(false);
    expect(canResizeScheduleItem(recurringWithoutId)).toBe(false);

    expect(canDragScheduleItem(unresolvedZoneEvent)).toBe(false);
    expect(canResizeScheduleItem(unresolvedZoneEvent)).toBe(false);

    expect(canDragScheduleItem(allDayEvent)).toBe(true);
    expect(canResizeScheduleItem(allDayEvent)).toBe(false);

    expect(canDragScheduleItem(readOnlyEvent)).toBe(false);
    expect(canResizeScheduleItem(readOnlyEvent)).toBe(false);

    expect(canDragScheduleItem(birthday)).toBe(false);
    expect(canResizeScheduleItem(birthday)).toBe(false);

    expect(canDragScheduleItem(openTask)).toBe(true);
    expect(canResizeScheduleItem(openTask)).toBe(false);

    expect(canDragScheduleItem(doneTask)).toBe(false);
  });

  it('computes Task drag-to-Snooze targets and exact Undo targets without altering recurrence', () => {
    const dateOnlyTask = makeProjectedTask({
      due_date: '2026-12-09',
      due_time: undefined,
      has_recurrence: true,
    });

    // Day-to-day drag omits dueTime so server preserves date-only
    const daySnooze = computeTaskSnoozeTarget({
      item: dateOnlyTask,
      targetDate: '2026-12-11',
    });
    expect(daySnooze).toEqual({
      changed: true,
      dueDate: '2026-12-11',
      dueTime: undefined,
    });

    // Dropping a date-only task into a timed slot sets dueTime, and Undo clears dueTime via ''
    const timedSnooze = computeTaskSnoozeTarget({
      item: dateOnlyTask,
      targetDate: '2026-12-10',
      targetStartMinutes: 14 * 60 + 30,
    });
    expect(timedSnooze).toEqual({
      changed: true,
      dueDate: '2026-12-10',
      dueTime: '14:30',
    });
    expect(buildTaskSnoozeUndoTarget(dateOnlyTask)).toEqual({
      dueDate: '2026-12-09',
      dueTime: '',
    });

    // Dropping a timed task onto the All-day strip clears dueTime via '' and Undo restores '09:00'
    const timedTask = makeProjectedTask({
      due_date: '2026-12-09',
      due_time: '09:00',
    });
    expect(
      computeTaskSnoozeTarget({
        item: timedTask,
        targetDate: '2026-12-09',
        clearDueTime: true,
      }),
    ).toEqual({
      changed: true,
      dueDate: '2026-12-09',
      dueTime: '',
    });
    expect(buildTaskSnoozeUndoTarget(timedTask)).toEqual({
      dueDate: '2026-12-09',
      dueTime: '09:00',
    });
  });
});

interface MockCalendarApiOptions {
  readonly calendars?: readonly CalendarResource[];
  readonly events?: readonly CalendarEventResource[];
  readonly eventDocs?: Readonly<Record<string, CalendarEventDocument>>;
  readonly tasks?: readonly CalendarTaskResource[];
  readonly birthdays?: readonly { readonly contact_id: string; readonly date: string; readonly summary: string }[];
  readonly sendingIdentities?: readonly {
    readonly id: string;
    readonly account_id: string;
    readonly email: string;
    readonly display_name?: string;
    readonly is_primary: boolean;
  }[];
}

function createMockCalendarApi(options: MockCalendarApiOptions = {}) {
  const calendars = options.calendars ?? [WORK_CAL, READONLY_CAL];
  const events = [...(options.events ?? [])];
  const eventDocs: Record<string, CalendarEventDocument> = { ...(options.eventDocs ?? {}) };
  const tasks = [...(options.tasks ?? [])];
  const birthdays = [...(options.birthdays ?? [])];
  const identities = options.sendingIdentities ?? [
    {
      id: 'sid_maya',
      account_id: 'acc_1',
      email: 'maya@outpost.example',
      display_name: 'Maya Lin',
      is_primary: true,
    },
  ];

  const patchCalls: {
    readonly id: string;
    readonly body: Record<string, unknown>;
    readonly query?: Record<string, unknown>;
    readonly header?: Record<string, unknown>;
  }[] = [];
  const detailCalls: { readonly id: string; readonly recurrenceId?: string }[] = [];
  const snoozeCalls: {
    readonly id: string;
    readonly body: Record<string, unknown>;
    readonly header?: Record<string, unknown>;
  }[] = [];
  const completeCalls: { readonly id: string; readonly done: boolean }[] = [];

  let etagCounter = 10;

  const client = {
    GET: jest.fn(async (url: string, init?: { params?: { path?: Record<string, string>; query?: Record<string, string> } }) => {
      if (url === '/api/v1/me/preferences') {
        return {
          data: {
            calendar_timezone: 'UTC',
            calendar_week_start: 'sunday',
            calendar_time_format: '24h',
            calendar_date_format: 'mdy',
            calendar_default_id: calendars[0]?.id ?? 'cal_work',
            calendar_birthdays_enabled: true,
            calendar_birthdays_visible: true,
            calendar_tasks_enabled: true,
            calendar_tasks_visible: true,
            etag: '"prefs-1"',
          },
          response: { ok: true, status: 200 },
        };
      }
      if (url === '/api/v1/calendars') {
        return { data: { items: calendars, has_more: false, next_cursor: null }, response: { ok: true, status: 200 } };
      }
      if (url === '/api/v1/sync/connections') {
        return { data: { items: [], has_more: false, next_cursor: null }, response: { ok: true, status: 200 } };
      }
      if (url === '/api/v1/calendar/occurrences') {
        return {
          data: { items: events, incomplete: false, next_cursor: null },
          response: { ok: true, status: 200 },
        };
      }
      if (url === '/api/v1/calendar/birthdays') {
        return { data: { items: birthdays, next_cursor: null }, response: { ok: true, status: 200 } };
      }
      if (url === '/api/v1/tasks') {
        return { data: { items: tasks, has_more: false, next_cursor: null }, response: { ok: true, status: 200 } };
      }
      if (url === '/api/v1/calendar/events/{id}') {
        const id = init?.params?.path?.id ?? '';
        const recurrenceId = init?.params?.query?.recurrence_id;
        detailCalls.push({ id, recurrenceId });
        const doc = eventDocs[id];
        if (!doc) {
          return { error: { title: 'Not found', status: 404 }, response: { ok: false, status: 404 } };
        }
        return { data: doc, response: { ok: true, status: 200 } };
      }
      if (url === '/api/v1/mail/accounts') {
        return {
          data: { items: [{ id: 'acc_1', has_smtp: true, state: 'ready' }] },
          response: { ok: true, status: 200 },
        };
      }
      if (url === '/api/v1/mail/identities') {
        return { data: { items: identities }, response: { ok: true, status: 200 } };
      }
      return { data: { items: [] }, response: { ok: true, status: 200 } };
    }),
    PATCH: jest.fn(async (url: string, init?: { params?: { path?: Record<string, string>; query?: Record<string, unknown>; header?: Record<string, unknown> }; body?: Record<string, unknown> }) => {
      if (url === '/api/v1/calendar/events/{id}') {
        const id = init?.params?.path?.id ?? '';
        const body = init?.body ?? {};
        patchCalls.push({
          id,
          body,
          query: init?.params?.query,
          header: init?.params?.header,
        });
        etagCounter += 1;
        const nextEtag = `"evt-etag-${etagCounter}"`;
        const prev = eventDocs[id];
        const updated: CalendarEventDocument = {
          ...(prev ?? {
            id,
            calendar_id: 'cal_work',
            summary: 'Event',
            start: '2026-12-09T10:00:00',
            end: '2026-12-09T11:00:00',
            wall_start: '2026-12-09T10:00:00',
            wall_end: '2026-12-09T11:00:00',
            editable_start: true,
            recurring: false,
            etag: nextEtag,
            icalendar: '',
            other_alarms: 0,
            alarm_offsets: [],
            attendees: [],
            availability: 'busy',
            can_counter: false,
          }),
          ...(typeof body.start === 'string' ? { start: body.start, wall_start: body.start } : {}),
          ...(typeof body.end === 'string' ? { end: body.end, wall_end: body.end } : {}),
          ...(typeof body.timezone === 'string' ? { timezone: body.timezone } : {}),
          etag: nextEtag,
        };
        eventDocs[id] = updated;
        return { data: updated, response: { ok: true, status: 200 } };
      }
      return { data: {}, response: { ok: true, status: 200 } };
    }),
    POST: jest.fn(async (url: string, init?: { params?: { path?: Record<string, string>; header?: Record<string, unknown> }; body?: Record<string, unknown> }) => {
      if (url === '/api/v1/tasks/{id}/snooze') {
        const id = init?.params?.path?.id ?? '';
        const body = init?.body ?? {};
        snoozeCalls.push({ id, body, header: init?.params?.header });
        etagCounter += 1;
        const idx = tasks.findIndex((t) => t.id === id);
        const existing = idx >= 0 ? tasks[idx]! : tasks[0]!;
        const nextDueTime =
          body.due_time === ''
            ? undefined
            : typeof body.due_time === 'string'
              ? body.due_time
              : existing.due_time;
        const updated: CalendarTaskResource = {
          ...existing,
          due_date: typeof body.due_date === 'string' ? body.due_date : existing.due_date,
          due_time: nextDueTime,
          etag: `"tsk-etag-${etagCounter}"`,
        };
        if (idx >= 0) {
          tasks[idx] = updated;
        }
        return { data: updated, response: { ok: true, status: 200 } };
      }
      if (url === '/api/v1/tasks/{id}/complete') {
        const id = init?.params?.path?.id ?? '';
        completeCalls.push({ id, done: true });
        return { data: { id, completed_at: '2026-12-09T12:00:00Z' }, response: { ok: true, status: 200 } };
      }
      if (url === '/api/v1/tasks/{id}/uncomplete') {
        const id = init?.params?.path?.id ?? '';
        completeCalls.push({ id, done: false });
        return { data: { id, completed_at: undefined }, response: { ok: true, status: 200 } };
      }
      return { data: {}, response: { ok: true, status: 200 } };
    }),
  } as unknown as OutpostApiClient;

  return { client, patchCalls, detailCalls, snoozeCalls, completeCalls, eventDocs };
}

function makeDocFromResource(
  event: CalendarEventResource,
  overrides: Partial<CalendarEventDocument> = {},
): CalendarEventDocument {
  return {
    id: event.id,
    calendar_id: event.calendar_id,
    summary: event.summary,
    start: event.start,
    end: event.end,
    wall_start: event.start.length > 10 ? event.start.slice(0, 19) : event.start,
    wall_end: event.end.length > 10 ? event.end.slice(0, 19) : event.end,
    timezone: 'UTC',
    editable_start: event.editable_start,
    recurring: event.recurring,
    recurrence_id: event.recurrence_id,
    etag: event.etag,
    icalendar: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n',
    other_alarms: 0,
    alarm_offsets: [],
    attendees: [],
    availability: 'busy',
    can_counter: false,
    ...overrides,
  };
}

const TEST_SAFE_AREA_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, right: 0, bottom: 34, left: 0 },
};

const activeQueryClients: QueryClient[] = [];

async function renderCalendarScreen(
  ui: React.ReactElement,
  options: { readonly width?: number; readonly height?: number; readonly queryClient?: QueryClient } = {},
) {
  const width = options.width ?? 390;
  const height = options.height ?? 844;
  jest.spyOn(Dimensions, 'get').mockReturnValue({ width, height, scale: 2, fontScale: 1 });
  const queryClient =
    options.queryClient ??
    new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  activeQueryClients.push(queryClient);
  const result = await render(
    <SafeAreaProvider
      initialMetrics={{ ...TEST_SAFE_AREA_METRICS, frame: { x: 0, y: 0, width, height } }}
    >
      <ThemeProvider initialMode="light">
        <QueryClientProvider client={queryClient}>
          {ui}
          <ToastHost />
        </QueryClientProvider>
      </ThemeProvider>
    </SafeAreaProvider>,
  );
  return { ...result, queryClient };
}

function clearActiveQueryClients(): void {
  resetToastStore();
  while (activeQueryClients.length > 0) {
    activeQueryClients.pop()?.clear();
  }
}

interface RealDurableQueueHarness {
  readonly durable: DurableStore;
  readonly stagingStore: DurableWave2StagingStore;
  readonly engine: PendingChangesEngine;
  readonly cleanup: () => Promise<void>;
}

async function createRealDurableQueueHarness(): Promise<RealDurableQueueHarness> {
  const dir = await mkdtemp(path.join(tmpdir(), 'outpost-cal-gestures-'));
  const durable = await openDurableDatabase({
    driver: createNodeSqliteDriver(),
    dbPath: path.join(dir, 'durable.db'),
  });
  const stagingStore = createDurableWave2StagingStore({ durableStore: durable });
  const registry = createPendingChangesRegistry();
  registerCalendarReplayRules(registry, {
    stagingStore,
    getCapabilities: () => ['calendar_response_idempotency'],
    getAppState: () => 'foreground',
  });
  registerTaskReplayRules(registry, {
    stagingStore,
  });
  const authSession: QueueAuthSession = {
    state: {
      status: 'signed_in',
      instanceUrl: 'https://outpost.example',
      familyId: 'oaf_test',
      userId: 'usr_1',
      protocolStatus: 'compatible',
      capabilities: ['calendar_response_idempotency'],
    },
    getAccessToken: async () => 'test-token',
    refreshSession: async () => ({
      status: 'ok',
      accessToken: 'test-token',
      accessExpiresAt: '2026-12-20T09:00:00Z',
    }),
    signOut: async () => undefined,
  };
  const engine = createPendingChangesEngine({
    instanceUrl: 'https://outpost.example',
    durableStore: durable,
    registry,
    authSession,
    fetchImpl: async () => new Response(null, { status: 503 }),
  });
  await engine.refreshSnapshot();
  return {
    durable,
    stagingStore,
    engine,
    cleanup: async () => {
      engine.stop();
      await durable.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe('Slice 2: TimeGrid long-press create, event drag & resize with Undo toast, scroll-vs-drag, and read-only guard', () => {
  afterEach(async () => {
    await cleanup();
    clearActiveQueryClients();
    clearMockGestures();
    resetCalendarViewPreferences();
    jest.restoreAllMocks();
  });

  it('opens CalendarQuickCreateSheet pre-filled at the snapped day & 30-min slot on empty grid long-press', async () => {
    const api = createMockCalendarApi();
    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="day"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
    );

    const slot = await screen.findByTestId('calendar-grid-slot-2026-12-09-14');
    await fireEvent(slot, 'longPress', { nativeEvent: { locationY: 32 } });

    const quickCreate = await screen.findByTestId('calendar-quick-create-sheet');
    expect(quickCreate).toBeTruthy();
    expect(screen.getByTestId('calendar-quick-create-start-time')).toHaveTextContent('14:30');
    expect(screen.getByTestId('calendar-quick-create-end-time')).toHaveTextContent('15:30');
  });

  it('drags a timed event with activateAfterLongPress scroll lock, commits PATCH after fetching detail, and reverts on Undo toast', async () => {
    const evt: CalendarEventResource = {
      id: 'evt_standup',
      calendar_id: WORK_CAL.id,
      summary: 'Team Standup',
      start: '2026-12-09T09:00:00',
      end: '2026-12-09T10:00:00',
      editable_start: true,
      recurring: false,
      etag: '"standup-1"',
    };
    const api = createMockCalendarApi({
      events: [evt],
      eventDocs: { [evt.id]: makeDocFromResource(evt) },
    });

    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="day"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
    );

    await screen.findByTestId('calendar-grid-event-evt_standup');
    const dragGesture = getMockGesture('calendar-grid-event-drag-evt_standup');
    expect(dragGesture).toBeDefined();
    expect(dragGesture?.config.activateAfterLongPress).toBe(CALENDAR_LONG_PRESS_MIN_DURATION_MS);

    // Scroll starts enabled before drag
    expect(screen.getByTestId('calendar-time-grid').props.scrollEnabled).toBe(true);

    // Drag down +75pt (1h 15m -> 10:15..11:15)
    await firePan2D('calendar-grid-event-drag-evt_standup', {
      updates: [{ translationX: 0, translationY: 75 }],
      end: { translationX: 0, translationY: 75 },
      onDuringDrag: () => {
        expect(screen.getByTestId('calendar-time-grid').props.scrollEnabled).toBe(false);
        expect(screen.getByTestId('calendar-grid-drag-preview')).toBeTruthy();
      },
    });

    // Scroll is re-enabled immediately on drop
    expect(screen.getByTestId('calendar-time-grid').props.scrollEnabled).toBe(true);

    await waitFor(() => {
      expect(api.detailCalls).toEqual([{ id: 'evt_standup', recurrenceId: undefined }]);
      expect(api.patchCalls).toHaveLength(1);
    });
    expect(api.patchCalls[0]?.body).toEqual({
      start: '2026-12-09T10:15:00',
      end: '2026-12-09T11:15:00',
      timezone: 'UTC',
    });

    // Undo toast appears and reverts the event back to 09:00..10:00
    const undoBtn = await screen.findByTestId('toast-action');
    await fireEvent.press(undoBtn);

    await waitFor(() => {
      expect(api.patchCalls).toHaveLength(2);
    });
    expect(api.patchCalls[1]?.body).toEqual({
      start: '2026-12-09T09:00:00',
      end: '2026-12-09T10:00:00',
      timezone: 'UTC',
    });
  });

  it('resizes a timed event from its bottom edge (snapped & clamped) and reverts on Undo', async () => {
    const evt: CalendarEventResource = {
      id: 'evt_resize',
      calendar_id: WORK_CAL.id,
      summary: 'Deep Work',
      start: '2026-12-09T10:00:00',
      end: '2026-12-09T11:00:00',
      editable_start: true,
      recurring: false,
      etag: '"resize-1"',
    };
    const api = createMockCalendarApi({
      events: [evt],
      eventDocs: { [evt.id]: makeDocFromResource(evt) },
    });

    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="day"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
    );

    await screen.findByTestId('calendar-grid-resize-evt_resize');

    // Drag bottom edge up by -120pt -> clamps to minimum 15-min duration (10:15)
    await firePan2D('calendar-grid-resize-drag-evt_resize', {
      updates: [{ translationY: -120 }],
      end: { translationY: -120 },
    });

    await waitFor(() => {
      expect(api.patchCalls).toHaveLength(1);
    });
    expect(api.patchCalls[0]?.body).toEqual({
      end: '2026-12-09T10:15:00',
      timezone: 'UTC',
    });

    const undoBtn = await screen.findByTestId('toast-action');
    await fireEvent.press(undoBtn);

    await waitFor(() => {
      expect(api.patchCalls).toHaveLength(2);
    });
    expect(api.patchCalls[1]?.body).toEqual({
      end: '2026-12-09T11:00:00',
      timezone: 'UTC',
    });
  });

  it('never registers drag or resize gestures on read-only calendar events or Birthdays', async () => {
    const readonlyEvt: CalendarEventResource = {
      id: 'evt_ro',
      calendar_id: READONLY_CAL.id,
      summary: 'Company Holiday',
      start: '2026-12-09T10:00:00',
      end: '2026-12-09T11:00:00',
      editable_start: true,
      recurring: false,
      etag: '"ro-1"',
    };
    const api = createMockCalendarApi({
      events: [readonlyEvt],
      birthdays: [{ contact_id: 'cnt_bday', date: '2026-12-09', summary: "Ada's Birthday" }],
    });

    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="day"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
    );

    await screen.findByTestId('calendar-grid-event-evt_ro');
    await screen.findByTestId('calendar-grid-birthday-cnt_bday');

    expect(getMockGesture('calendar-grid-event-drag-evt_ro')).toBeUndefined();
    expect(getMockGesture('calendar-grid-resize-drag-evt_ro')).toBeUndefined();
    expect(screen.queryByTestId('calendar-grid-resize-evt_ro')).toBeNull();
    expect(getMockGesture('calendar-grid-birthday-drag-cnt_bday')).toBeUndefined();
  });
});

const SYNCED_CAL: CalendarResource = {
  id: 'cal_synced',
  name: 'iCloud Work',
  slug: 'icloud-work',
  color: '#0d9488',
  order: 2,
  hidden: false,
  read_only: false,
  dav_exposed: false,
  sync_connection_id: 'sync_icloud_1',
  etag: '"cal-sync-1"',
};

describe('Slice 3: Guest-email confirmation, offline attendee hold (#1113), and online-only repeating event prompt', () => {
  let queueHarness: RealDurableQueueHarness | null = null;

  afterEach(async () => {
    await cleanup();
    clearActiveQueryClients();
    clearMockGestures();
    resetCalendarViewPreferences();
    jest.restoreAllMocks();
    if (queueHarness) {
      await queueHarness.cleanup();
      queueHarness = null;
    }
  });

  it('fetches full event document and prompts organizer-matched guest-email confirmation on local calendar drag', async () => {
    const evt: CalendarEventResource = {
      id: 'evt_guests',
      calendar_id: WORK_CAL.id,
      summary: 'Partner Sync',
      start: '2026-12-09T10:00:00',
      end: '2026-12-09T11:00:00',
      editable_start: true,
      recurring: false,
      etag: '"guests-1"',
    };
    const api = createMockCalendarApi({
      events: [evt],
      eventDocs: {
        [evt.id]: makeDocFromResource(evt, {
          organizer: 'maya@outpost.example',
          attendees: ['kenji@partner.example'],
        }),
      },
      sendingIdentities: [
        {
          id: 'sid_other',
          account_id: 'acc_1',
          email: 'other@outpost.example',
          display_name: 'Other',
          is_primary: true,
        },
        {
          id: 'sid_maya',
          account_id: 'acc_1',
          email: 'maya@outpost.example',
          display_name: 'Maya Lin',
          is_primary: false,
        },
      ],
    });

    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="day"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
    );

    await screen.findByTestId('calendar-grid-event-evt_guests');

    // Drag down +60pt (11:00..12:00)
    await firePan2D('calendar-grid-event-drag-evt_guests', {
      updates: [{ translationY: 60 }],
      end: { translationY: 60 },
    });

    // Must fetch full document and open guest-email confirmation modal (no silent PATCH!)
    await screen.findByTestId('calendar-gesture-guest-confirm-modal');
    expect(api.detailCalls).toEqual([{ id: 'evt_guests', recurrenceId: undefined }]);
    expect(api.patchCalls).toHaveLength(0);
    expect(screen.getByTestId('calendar-gesture-guest-confirm-no-email')).toBeTruthy();

    // Confirm sending emails -> must use organizer-matched identity `sid_maya`, NOT primary `sid_other`
    await fireEvent.press(screen.getByTestId('calendar-gesture-guest-confirm-send'));

    await waitFor(() => {
      expect(api.patchCalls).toHaveLength(1);
    });
    expect(api.patchCalls[0]?.query).toEqual({
      send_invitations_from: 'sid_maya',
      send_invitations_to: ['kenji@partner.example'],
    });
  });

  it('enforces synced-calendar guest safety (hides Save without emailing) and holds offline attendee drags in #1113 waiting_user', async () => {
    const syncedEvt: CalendarEventResource = {
      id: 'evt_sync_guests',
      calendar_id: SYNCED_CAL.id,
      summary: 'Synced Board Call',
      start: '2026-12-09T13:00:00',
      end: '2026-12-09T14:00:00',
      editable_start: true,
      recurring: false,
      etag: '"sync-g-1"',
    };
    const syncedDoc = makeDocFromResource(syncedEvt, {
      attendees: ['exec@partner.example'],
    });
    const api = createMockCalendarApi({
      calendars: [WORK_CAL, SYNCED_CAL],
      events: [syncedEvt],
      eventDocs: { [syncedEvt.id]: syncedDoc },
    });

    // 1) Online synced calendar omits "Save without emailing"
    const first = await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="day"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
    );
    await screen.findByTestId('calendar-grid-event-evt_sync_guests');
    await firePan2D('calendar-grid-event-drag-evt_sync_guests', {
      updates: [{ translationY: 60 }],
      end: { translationY: 60 },
    });
    await screen.findByTestId('calendar-gesture-guest-confirm-modal');
    expect(screen.queryByTestId('calendar-gesture-guest-confirm-no-email')).toBeNull();
    await fireEvent.press(screen.getByTestId('calendar-gesture-guest-confirm-cancel'));
    await cleanup();
    first.queryClient.clear();
    clearMockGestures();

    // 2) Offline drag with attendees queues into #1113 fail-closed foreground waiting_user hold
    queueHarness = await createRealDurableQueueHarness();
    const offlineQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    offlineQueryClient.setQueryData(CALENDAR_QUERY_KEYS.eventDetail(syncedEvt.id, null), syncedDoc);

    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        queryClient={offlineQueryClient}
        queueEngine={queueHarness.engine}
        wave2StagingStore={queueHarness.stagingStore}
        isOffline
        initialView="day"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
      { queryClient: offlineQueryClient },
    );

    await screen.findByTestId('calendar-grid-event-evt_sync_guests');
    await firePan2D('calendar-grid-event-drag-evt_sync_guests', {
      updates: [{ translationY: 60 }],
      end: { translationY: 60 },
    });

    await screen.findByTestId('calendar-gesture-guest-confirm-modal');
    expect(screen.queryByTestId('calendar-gesture-guest-confirm-no-email')).toBeNull();
    await fireEvent.press(screen.getByTestId('calendar-gesture-guest-confirm-send'));

    await waitFor(async () => {
      const pending = await queueHarness!.durable.listPendingChanges();
      expect(pending).toHaveLength(1);
    });
    const [queued] = await queueHarness.durable.listPendingChanges();
    expect(queued?.action).toBe(CALENDAR_PENDING_ACTIONS.EVENT_PATCH);
    const payload = queued?.payload as Record<string, unknown>;
    expect(payload.isSyncedCalendar).toBe(true);
    expect(payload.hasExternalAttendees).toBe(true);
    expect(payload.notifyAttendees).toBe(true);

    // Flushing when back online MUST hold in waiting_user until explicit foreground confirmation
    await queueHarness.engine.start();
    const snap = await queueHarness.engine.flush();
    expect(snap.items[0]?.status).toBe('waiting_user');
    expect(snap.items[0]?.lastErrorCode).toBe(
      CALENDAR_QUEUE_ERROR_CODES.ATTENDEE_NOTIFY_REQUIRES_FOREGROUND_CONFIRMATION,
    );
  });

  it('never prompts to notify guests when dragging a solo synced Event (has_guests=false, participation="accepted", organizer=self)', async () => {
    const soloSyncedEvt: CalendarEventResource = {
      id: 'evt_synced_solo_drag',
      calendar_id: SYNCED_CAL.id,
      summary: 'Solo Focus',
      start: '2026-12-09T09:00:00',
      end: '2026-12-09T10:00:00',
      editable_start: true,
      recurring: false,
      etag: '"solo-drag-1"',
      has_guests: false,
      participation: 'accepted',
    };
    const api = createMockCalendarApi({
      calendars: [WORK_CAL, SYNCED_CAL],
      events: [soloSyncedEvt],
      eventDocs: {
        [soloSyncedEvt.id]: makeDocFromResource(soloSyncedEvt, {
          organizer: 'Alice.Sync@Gmail.COM',
          has_guests: false,
          participation: 'accepted',
          attendees: ['Alice.Sync@Gmail.COM'],
          attendee_statuses: [
            { email: 'Alice.Sync@Gmail.COM', is_self: true, status: 'accepted' },
          ],
        }),
      },
    });

    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="day"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
    );

    await screen.findByTestId('calendar-grid-event-evt_synced_solo_drag');
    await firePan2D('calendar-grid-event-drag-evt_synced_solo_drag', {
      updates: [{ translationY: 60 }],
      end: { translationY: 60 },
    });

    await waitFor(() => {
      expect(api.patchCalls).toHaveLength(1);
    });
    expect(screen.queryByTestId('calendar-gesture-guest-confirm-modal')).toBeNull();
  });

  it('never prompts to notify guests when offline-dragging an uncached synced solo Event (has_guests=false, participation="accepted") and cancels the queued patch on Undo', async () => {
    queueHarness = await createRealDurableQueueHarness();
    const uncachedSoloEvt: CalendarEventResource = {
      id: 'evt_synced_solo_offline',
      calendar_id: SYNCED_CAL.id,
      summary: 'Offline Solo Sync',
      start: '2026-12-09T09:00:00',
      end: '2026-12-09T10:00:00',
      editable_start: true,
      recurring: false,
      etag: '"solo-off-1"',
      has_guests: false,
      participation: 'accepted',
    };
    const api = createMockCalendarApi({
      calendars: [WORK_CAL, SYNCED_CAL],
      events: [uncachedSoloEvt],
      eventDocs: {},
    });

    const offlineQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 60_000 } },
    });
    activeQueryClients.push(offlineQueryClient);
    offlineQueryClient.setQueryData(CALENDAR_QUERY_KEYS.calendars, [WORK_CAL, SYNCED_CAL]);
    offlineQueryClient.setQueryData(
      CALENDAR_QUERY_KEYS.occurrences('2026-12-09', '2026-12-10', 'UTC'),
      { items: [uncachedSoloEvt], incomplete: false },
    );

    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        queueEngine={queueHarness.engine}
        wave2StagingStore={queueHarness.stagingStore}
        isOffline
        initialView="day"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
      { queryClient: offlineQueryClient },
    );

    await screen.findByTestId('calendar-grid-event-evt_synced_solo_offline');
    await firePan2D('calendar-grid-event-drag-evt_synced_solo_offline', {
      updates: [{ translationY: 60 }],
      end: { translationY: 60 },
    });

    await waitFor(async () => {
      const pending = await queueHarness!.durable.listPendingChanges();
      expect(pending).toHaveLength(1);
    });
    expect(screen.queryByTestId('calendar-gesture-guest-confirm-modal')).toBeNull();
    const [queued] = await queueHarness.durable.listPendingChanges();
    expect((queued?.payload as Record<string, unknown>).hasExternalAttendees).toBe(false);

    // Tapping Undo cancels the queued offline drag patch by mutation ID cleanly (0 pending items)
    await fireEvent.press(await screen.findByTestId('toast-action'));
    await waitFor(async () => {
      const pending = await queueHarness!.durable.listPendingChanges();
      expect(pending).toHaveLength(0);
    });
  });

  it('prompts to notify guests when offline-dragging an uncached 1-on-1 Received Invitation on a synced Calendar (has_guests=false, participation="needs_action")', async () => {
    queueHarness = await createRealDurableQueueHarness();
    const uncachedInviteEvt: CalendarEventResource = {
      id: 'evt_synced_invite_offline',
      calendar_id: SYNCED_CAL.id,
      summary: '1-on-1 Sync Invite',
      start: '2026-12-09T09:00:00',
      end: '2026-12-09T10:00:00',
      editable_start: true,
      recurring: false,
      etag: '"invite-off-1"',
      has_guests: false,
      participation: 'needs_action',
    };
    const api = createMockCalendarApi({
      calendars: [WORK_CAL, SYNCED_CAL],
      events: [uncachedInviteEvt],
      eventDocs: {},
    });

    const offlineQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 60_000 } },
    });
    activeQueryClients.push(offlineQueryClient);
    offlineQueryClient.setQueryData(CALENDAR_QUERY_KEYS.calendars, [WORK_CAL, SYNCED_CAL]);
    offlineQueryClient.setQueryData(
      CALENDAR_QUERY_KEYS.occurrences('2026-12-09', '2026-12-10', 'UTC'),
      { items: [uncachedInviteEvt], incomplete: false },
    );

    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        queueEngine={queueHarness.engine}
        wave2StagingStore={queueHarness.stagingStore}
        isOffline
        initialView="day"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
      { queryClient: offlineQueryClient },
    );

    await screen.findByTestId('calendar-grid-event-evt_synced_invite_offline');
    await firePan2D('calendar-grid-event-drag-evt_synced_invite_offline', {
      updates: [{ translationY: 60 }],
      end: { translationY: 60 },
    });

    // Uncached 1-on-1 Received Invitation prompts to notify guests just like the cached-doc path.
    expect(await screen.findByTestId('calendar-gesture-guest-confirm-modal')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('calendar-gesture-guest-confirm-send'));

    await waitFor(async () => {
      const pending = await queueHarness!.durable.listPendingChanges();
      expect(pending).toHaveLength(1);
    });
    const [queued] = await queueHarness.durable.listPendingChanges();
    expect((queued?.payload as Record<string, unknown>).hasExternalAttendees).toBe(true);
  });

  it('shows "This event / All events" prompt online for repeating events (shifting master date on All events, locking fixed-weekday cross-day moves) and refuses offline recurring drags', async () => {
    const recurringEvt: CalendarEventResource = {
      id: 'evt_rec',
      calendar_id: WORK_CAL.id,
      summary: 'Weekly Sync',
      start: '2026-12-09T10:00:00Z',
      end: '2026-12-09T11:00:00Z',
      editable_start: true,
      recurring: true,
      recurrence_id: '2026-12-09T10:00:00Z',
      etag: '"rec-1"',
    };
    // B1: Series master started months earlier (2026-06-03) while user drags Dec 9 occurrence!
    const masterDoc = makeDocFromResource(recurringEvt, {
      start: '2026-06-03T10:00:00Z',
      end: '2026-06-03T11:00:00Z',
      wall_start: '2026-06-03T10:00:00',
      wall_end: '2026-06-03T11:00:00',
      timezone: 'UTC',
      recurrence: { frequency: 'weekly', interval: 1 },
    });
    const occDoc = makeDocFromResource(recurringEvt, {
      start: '2026-12-09T10:00:00Z',
      end: '2026-12-09T11:00:00Z',
      wall_start: '2026-12-09T10:00:00',
      wall_end: '2026-12-09T11:00:00',
      timezone: 'UTC',
      recurrence: { frequency: 'weekly', interval: 1 },
    });
    const api = createMockCalendarApi({
      events: [recurringEvt],
      eventDocs: { [recurringEvt.id]: masterDoc },
    });
    // Return occurrence doc when recurrence_id is passed, master doc when omitted
    const origGet = api.client.GET;
    api.client.GET = jest.fn(async (url: string, init?: { params?: { path?: Record<string, string>; query?: Record<string, string> } }) => {
      if (url === '/api/v1/calendar/events/{id}' && init?.params?.path?.id === 'evt_rec') {
        const recId = init?.params?.query?.recurrence_id;
        return { data: recId ? occDoc : masterDoc, response: { ok: true, status: 200 } };
      }
      return (origGet as (...args: unknown[]) => unknown)(url, init);
    }) as unknown as OutpostApiClient['GET'];

    // 1) Online: prompts "This event" vs "All events"
    const onlineRender = await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="day"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
    );
    await screen.findByTestId('calendar-grid-event-evt_rec');
    await firePan2D('calendar-grid-event-drag-evt_rec', {
      updates: [{ translationY: 60 }],
      end: { translationY: 60 },
    });

    await screen.findByTestId('calendar-recurring-scope-modal');
    expect(screen.getByTestId('calendar-recurring-scope-occurrence')).toHaveTextContent('This event');
    expect(screen.getByTestId('calendar-recurring-scope-series')).toHaveTextContent('All events');

    // Choose "This event" -> passes scope=occurrence & recurrence_id, NEVER sends `recurrence`
    await fireEvent.press(screen.getByTestId('calendar-recurring-scope-occurrence'));
    await waitFor(() => {
      expect(api.patchCalls).toHaveLength(1);
    });
    expect(api.patchCalls[0]?.query).toEqual({
      scope: 'occurrence',
      recurrence_id: '2026-12-09T10:00:00Z',
    });
    expect(api.patchCalls[0]?.body).toEqual({
      start: '2026-12-09T11:00:00',
      end: '2026-12-09T12:00:00',
      timezone: 'UTC',
    });
    expect(api.patchCalls[0]?.body).not.toHaveProperty('recurrence');

    // B1: Drag Dec 9 occurrence +2h and choose "All events" -> MUST shift series master's June 3 date (NOT overwrite with Dec 9!)
    await firePan2D('calendar-grid-event-drag-evt_rec', {
      updates: [{ translationY: 120 }],
      end: { translationY: 120 },
    });
    await screen.findByTestId('calendar-recurring-scope-modal');
    await fireEvent.press(screen.getByTestId('calendar-recurring-scope-series'));
    await waitFor(() => {
      expect(api.patchCalls).toHaveLength(2);
    });
    expect(api.patchCalls[1]?.query).toEqual({ scope: 'series' });
    expect(api.patchCalls[1]?.body).toEqual({
      start: '2026-06-03T12:00:00',
      end: '2026-06-03T13:00:00',
      timezone: 'UTC',
    });
    expect(api.patchCalls[1]?.body).not.toHaveProperty('recurrence');

    await cleanup();
    onlineRender.queryClient.clear();
    clearMockGestures();

    // S7: Cross-day drag on a weekly Tue/Thu series offers ONLY "This event" (hides "All events")
    const fixedDaysEvt: CalendarEventResource = {
      id: 'evt_rec_tuth',
      calendar_id: WORK_CAL.id,
      summary: 'Tue/Thu Standup',
      start: '2026-12-08T10:00:00Z',
      end: '2026-12-08T10:30:00Z',
      editable_start: true,
      recurring: true,
      recurrence_id: '2026-12-08T10:00:00Z',
      etag: '"tuth-1"',
    };
    const fixedDaysApi = createMockCalendarApi({
      events: [fixedDaysEvt],
      eventDocs: {
        [fixedDaysEvt.id]: makeDocFromResource(fixedDaysEvt, {
          recurrence: { frequency: 'weekly', interval: 1, weekdays: ['TU', 'TH'] },
        }),
      },
    });
    const fixedDaysRender = await renderCalendarScreen(
      <CalendarScreen
        apiClient={fixedDaysApi.client}
        initialView="week"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
      { width: 390, height: 844 },
    );
    await screen.findByTestId('calendar-week-event-evt_rec_tuth');
    await firePan2D('calendar-week-event-drag-evt_rec_tuth', {
      updates: [{ translationY: 84 }],
      end: { translationY: 84 },
    });
    await screen.findByTestId('calendar-recurring-scope-modal');
    expect(screen.getByTestId('calendar-recurring-scope-occurrence')).toBeTruthy();
    expect(screen.queryByTestId('calendar-recurring-scope-series')).toBeNull();
    await fireEvent.press(screen.getByTestId('calendar-recurring-scope-cancel'));
    await cleanup();
    fixedDaysRender.queryClient.clear();
    resetToastStore();
    clearMockGestures();

    // 2) Offline: refuses recurring drag with calm notice and enqueues ZERO pending changes
    queueHarness = await createRealDurableQueueHarness();
    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        queueEngine={queueHarness.engine}
        wave2StagingStore={queueHarness.stagingStore}
        isOffline
        initialView="day"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
    );
    await screen.findByTestId('calendar-grid-event-evt_rec');
    await firePan2D('calendar-grid-event-drag-evt_rec', {
      updates: [{ translationY: 60 }],
      end: { translationY: 60 },
    });

    const notice = await screen.findByTestId('toast-item');
    expect(notice).toHaveTextContent('Connect to move or resize repeating events.');
    expect(screen.queryByTestId('calendar-recurring-scope-modal')).toBeNull();
    expect(await queueHarness.durable.listPendingChanges()).toHaveLength(0);
  });

  it('S6: honors organizer check offline and passes cached organizer-matched sender when queueing local attendee edits', async () => {
    const invitedEvt: CalendarEventResource = {
      id: 'evt_off_non_org',
      calendar_id: WORK_CAL.id,
      summary: 'Someone Else Meeting',
      start: '2026-12-09T10:00:00Z',
      end: '2026-12-09T11:00:00Z',
      editable_start: true,
      recurring: false,
      etag: '"non-org-1"',
    };
    const organizedEvt: CalendarEventResource = {
      id: 'evt_off_org',
      calendar_id: WORK_CAL.id,
      summary: 'Maya Meeting',
      start: '2026-12-09T13:00:00Z',
      end: '2026-12-09T14:00:00Z',
      editable_start: true,
      recurring: false,
      etag: '"org-1"',
    };
    const nonOrgDoc = makeDocFromResource(invitedEvt, {
      organizer: 'alice@external.example',
      attendees: ['maya@outpost.example'],
    });
    const orgDoc = makeDocFromResource(organizedEvt, {
      organizer: 'maya@outpost.example',
      attendees: ['kenji@partner.example'],
    });
    const api = createMockCalendarApi({
      events: [invitedEvt, organizedEvt],
      eventDocs: { [invitedEvt.id]: nonOrgDoc, [organizedEvt.id]: orgDoc },
    });

    queueHarness = await createRealDurableQueueHarness();
    const offlineQc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 60_000 } },
    });
    offlineQc.setQueryData(CALENDAR_QUERY_KEYS.eventDetail(invitedEvt.id, null), nonOrgDoc);
    offlineQc.setQueryData(CALENDAR_QUERY_KEYS.eventDetail(organizedEvt.id, null), orgDoc);
    offlineQc.setQueryData(CALENDAR_QUERY_KEYS.sendingIdentities, [
      {
        id: 'sid_maya',
        accountId: 'acc_1',
        email: 'maya@outpost.example',
        displayName: 'Maya Lin',
        isPrimary: true,
      },
    ]);

    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        queryClient={offlineQc}
        queueEngine={queueHarness.engine}
        wave2StagingStore={queueHarness.stagingStore}
        isOffline
        initialView="day"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
      { queryClient: offlineQc },
    );

    // 1) Event organized by someone else -> skips guest prompt offline and queues with notifyAttendees: false
    await screen.findByTestId('calendar-grid-event-evt_off_non_org');
    await firePan2D('calendar-grid-event-drag-evt_off_non_org', {
      updates: [{ translationY: 60 }],
      end: { translationY: 60 },
    });
    expect(screen.queryByTestId('calendar-gesture-guest-confirm-modal')).toBeNull();
    await waitFor(async () => {
      expect(await queueHarness!.durable.listPendingChanges()).toHaveLength(1);
    });
    const [firstRec] = await queueHarness.durable.listPendingChanges();
    expect((firstRec?.payload as Record<string, unknown>).notifyAttendees).toBe(false);

    // 2) Event organized by Maya -> prompts offline and passes cached `sendInvitationsFrom: 'sid_maya'`!
    await firePan2D('calendar-grid-event-drag-evt_off_org', {
      updates: [{ translationY: 60 }],
      end: { translationY: 60 },
    });
    await screen.findByTestId('calendar-gesture-guest-confirm-modal');
    await fireEvent.press(screen.getByTestId('calendar-gesture-guest-confirm-send'));
    await waitFor(async () => {
      expect(await queueHarness!.durable.listPendingChanges()).toHaveLength(2);
    });
    const records = await queueHarness.durable.listPendingChanges();
    const orgPayload = records[1]?.payload as Record<string, unknown>;
    expect(orgPayload.notifyAttendees).toBe(true);
    expect(orgPayload.sendInvitationsFrom).toBe('sid_maya');
  });
});

describe('Slice 4: Day-to-day drag in portrait Week Stacked and Month views preserving wall-clock time-of-day', () => {
  afterEach(async () => {
    await cleanup();
    clearActiveQueryClients();
    clearMockGestures();
    resetCalendarViewPreferences();
    jest.restoreAllMocks();
  });

  it('drags a timed event day-to-day in portrait CalendarWeekStackedView preserving exact wall-clock time and duration with Undo', async () => {
    const evt: CalendarEventResource = {
      id: 'evt_wk_drag',
      calendar_id: WORK_CAL.id,
      summary: 'Product Demo',
      start: '2026-12-09T14:30:00',
      end: '2026-12-09T15:45:00',
      editable_start: true,
      recurring: false,
      etag: '"wk-drag-1"',
    };
    const roEvt: CalendarEventResource = {
      id: 'evt_wk_ro',
      calendar_id: READONLY_CAL.id,
      summary: 'Holiday',
      start: '2026-12-09',
      end: '2026-12-10',
      editable_start: true,
      recurring: false,
      etag: '"wk-ro-1"',
    };
    const api = createMockCalendarApi({
      events: [evt, roEvt],
      eventDocs: {
        [evt.id]: makeDocFromResource(evt, { timezone: 'America/New_York' }),
      },
      birthdays: [{ contact_id: 'cnt_wk_bday', date: '2026-12-09', summary: "Sam's Birthday" }],
    });

    // Portrait phone (390 x 844) renders CalendarWeekStackedView for 'week'
    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="week"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="America/New_York"
      />,
      { width: 390, height: 844 },
    );

    await screen.findByTestId('calendar-week-stacked-view');
    await screen.findByTestId('calendar-week-event-evt_wk_drag');

    // Read-only event and Birthday NEVER register drag gestures
    expect(getMockGesture('calendar-week-event-drag-evt_wk_ro')).toBeUndefined();
    expect(getMockGesture('calendar-week-birthday-drag-cnt_wk_bday')).toBeUndefined();

    // Drag down +168pt (+2 days at default 84pt/day: Dec 9 -> Dec 11)
    expect(screen.getByTestId('calendar-week-stacked-view').props.scrollEnabled).toBe(true);
    await firePan2D('calendar-week-event-drag-evt_wk_drag', {
      updates: [{ translationY: 168 }],
      end: { translationY: 168 },
      onDuringDrag: () => {
        expect(screen.getByTestId('calendar-week-stacked-view').props.scrollEnabled).toBe(false);
        const banner = screen.getByTestId('calendar-week-drag-banner');
        expect(banner).toBeTruthy();
        // S8: Drag banner is an overlay so it never shifts list layout mid-drag
        expect(banner.props.pointerEvents).toBe('none');
      },
    });
    expect(screen.getByTestId('calendar-week-stacked-view').props.scrollEnabled).toBe(true);

    await waitFor(() => {
      expect(api.patchCalls).toHaveLength(1);
    });
    expect(api.patchCalls[0]?.body).toEqual({
      start: '2026-12-11T14:30:00',
      end: '2026-12-11T15:45:00',
      timezone: 'America/New_York',
    });

    // Undo reverts back to Dec 9 14:30..15:45
    await fireEvent.press(await screen.findByTestId('toast-action'));
    await waitFor(() => {
      expect(api.patchCalls).toHaveLength(2);
    });
    expect(api.patchCalls[1]?.body).toEqual({
      start: '2026-12-09T14:30:00',
      end: '2026-12-09T15:45:00',
      timezone: 'America/New_York',
    });
  });

  it('drags a timed event day-to-day across CalendarMonthView cells preserving original wall-clock time-of-day', async () => {
    const evt: CalendarEventResource = {
      id: 'evt_mo_drag',
      calendar_id: WORK_CAL.id,
      summary: 'Quarterly Review',
      start: '2026-12-09T16:15:00',
      end: '2026-12-09T17:00:00',
      editable_start: true,
      recurring: false,
      etag: '"mo-drag-1"',
    };
    const roEvt: CalendarEventResource = {
      id: 'evt_mo_ro',
      calendar_id: READONLY_CAL.id,
      summary: 'Bank Holiday',
      start: '2026-12-09',
      end: '2026-12-10',
      editable_start: true,
      recurring: false,
      etag: '"mo-ro-1"',
    };
    const api = createMockCalendarApi({
      events: [evt, roEvt],
      eventDocs: {
        [evt.id]: makeDocFromResource(evt, { timezone: 'UTC' }),
      },
    });

    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="month"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
      { width: 390, height: 844 },
    );

    await screen.findByTestId('calendar-month-view');
    await screen.findByTestId('calendar-month-event-chip-evt_mo_drag');
    expect(getMockGesture('calendar-month-event-drag-evt_mo_ro')).toBeUndefined();

    // Simulate grid layout (350px wide => 50px/col; 5 rows * 80px = 400px => 80px/row)
    await fireEvent(screen.getByTestId('calendar-month-grid-body'), 'layout', {
      nativeEvent: { layout: { width: 350, height: 400 } },
    });

    // Drag right +100px (+2 days) and down +80px (+7 days) = +9 days -> 2026-12-18
    await firePan2D('calendar-month-event-drag-evt_mo_drag', {
      updates: [{ translationX: 100, translationY: 80 }],
      end: { translationX: 100, translationY: 80 },
      onDuringDrag: () => {
        const banner = screen.getByTestId('calendar-month-drag-banner');
        expect(banner).toBeTruthy();
        // S8: Drag banner is an overlay so Month cellHeight never shifts mid-drag
        expect(banner.props.pointerEvents).toBe('none');
      },
    });

    await waitFor(() => {
      expect(api.patchCalls).toHaveLength(1);
    });
    expect(api.patchCalls[0]?.body).toEqual({
      start: '2026-12-18T16:15:00',
      end: '2026-12-18T17:00:00',
      timezone: 'UTC',
    });
  });

  it('B2: CalendarWeekStackedView FlatList cells reporting y: 0 on onLayout still drop Thursday + 1 row onto Friday', async () => {
    const thuEvt: CalendarEventResource = {
      id: 'evt_thu',
      calendar_id: WORK_CAL.id,
      summary: 'Thursday Sync',
      start: '2026-12-10T11:00:00Z',
      end: '2026-12-10T12:00:00Z',
      editable_start: true,
      recurring: false,
      etag: '"thu-1"',
    };
    const api = createMockCalendarApi({
      events: [thuEvt],
      eventDocs: { [thuEvt.id]: makeDocFromResource(thuEvt) },
    });

    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="week"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
      { width: 390, height: 844 },
    );

    await screen.findByTestId('calendar-week-event-evt_thu');
    const heights: Record<string, number> = {
      '2026-12-06': 60,
      '2026-12-07': 110,
      '2026-12-08': 70,
      '2026-12-09': 140,
      '2026-12-10': 90,
      '2026-12-11': 100,
      '2026-12-12': 60,
    };
    // Fire onLayout with y: 0 on EVERY cell (exact FlatList CellRenderer behavior)
    for (const [day, height] of Object.entries(heights)) {
      await fireEvent(screen.getByTestId(`calendar-week-day-section-${day}`), 'layout', {
        nativeEvent: { layout: { x: 0, y: 0, width: 390, height } },
      });
    }

    // Drag Thursday down by +95pt (1 row) -> MUST land on Friday 2026-12-11 (not Sunday/Monday!)
    await firePan2D('calendar-week-event-drag-evt_thu', {
      updates: [{ translationY: 95 }],
      end: { translationY: 95 },
    });

    await waitFor(() => {
      expect(api.patchCalls).toHaveLength(1);
    });
    expect(api.patchCalls[0]?.body).toEqual({
      start: '2026-12-11T11:00:00',
      end: '2026-12-11T12:00:00',
      timezone: 'UTC',
    });
  });

  it('B3: dragging the 3rd day chip of a multi-day All-day event in Week TimeGrid shifts by +1 day (not +3)', async () => {
    // Mon Dec 7 through Wed Dec 9 (exclusive end Thu Dec 10)
    const multiDayEvt: CalendarEventResource = {
      id: 'evt_multiday',
      calendar_id: WORK_CAL.id,
      summary: 'Offsite Retreat',
      start: '2026-12-07',
      end: '2026-12-10',
      editable_start: true,
      recurring: false,
      etag: '"multi-1"',
    };
    const api = createMockCalendarApi({
      events: [multiDayEvt],
      eventDocs: { [multiDayEvt.id]: makeDocFromResource(multiDayEvt) },
    });

    // Tablet width renders CalendarTimeGrid for 'week' (Sun Dec 6 .. Sat Dec 12)
    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="week"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
      { width: 1024, height: 768 },
    );

    await screen.findAllByTestId('calendar-grid-event-evt_multiday');
    // The last registered gesture for evt_multiday is its Wednesday (Dec 9) chip;
    // drag 1 column right (at ~139pt/col -> +140pt) from Wed Dec 9 to Thu Dec 10 (+1 day)
    await firePan2D('calendar-grid-event-drag-evt_multiday', {
      updates: [{ translationX: 140, translationY: 0 }],
      end: { translationX: 140, translationY: 0 },
    });

    await waitFor(() => {
      expect(api.patchCalls).toHaveLength(1);
    });
    expect(api.patchCalls[0]?.body).toEqual({
      start: '2026-12-08',
      end: '2026-12-11',
    });
  });

  it('N9: fires onLongPressEvent strictly once per drag gesture (no duplicate Pressable.onLongPress)', async () => {
    const evt: CalendarEventResource = {
      id: 'evt_once',
      calendar_id: WORK_CAL.id,
      summary: 'One-shot Drag',
      start: '2026-12-09T09:00:00Z',
      end: '2026-12-09T10:00:00Z',
      editable_start: true,
      recurring: false,
      etag: '"once-1"',
    };
    const api = createMockCalendarApi({
      events: [evt],
      eventDocs: { [evt.id]: makeDocFromResource(evt) },
    });
    const onLongPressEvent = jest.fn();

    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="day"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
        onLongPressEvent={onLongPressEvent}
      />,
    );

    const block = await screen.findByTestId('calendar-grid-event-evt_once');
    // Pressable itself does not duplicate onLongPress when RNGH Pan gesture is attached
    await fireEvent(block, 'longPress');
    expect(onLongPressEvent).toHaveBeenCalledTimes(0);

    await firePan2D('calendar-grid-event-drag-evt_once', {
      updates: [{ translationY: 60 }],
      end: { translationY: 60 },
    });
    expect(onLongPressEvent).toHaveBeenCalledTimes(1);
  });
});

describe('Slice 5: Interactive Tasks calendar chips — tick in Agenda/Day (online + #1117 offline) & drag-to-Snooze with Undo', () => {
  let queueHarness: RealDurableQueueHarness | null = null;

  afterEach(async () => {
    await cleanup();
    clearActiveQueryClients();
    clearMockGestures();
    resetCalendarViewPreferences();
    jest.restoreAllMocks();
    if (queueHarness) {
      await queueHarness.cleanup();
      queueHarness = null;
    }
  });

  it('ticks Tasks calendar chips in place in Agenda and Day views online and queues offline via #1117 with recurring post-24h baseline fields', async () => {
    const recurringTask: CalendarTaskResource = {
      id: 'tsk_rec_1',
      ref: 'T-42',
      task_number: 42,
      version: 1,
      column_id: 'col_todo',
      title: 'Pay monthly invoice',
      description: '',
      priority: 'high',
      position: 'a0',
      due_date: '2026-12-09',
      scheduled_due_date: '2026-12-09',
      due_time: undefined,
      has_recurrence: true,
      completion_count: 3,
      last_completed_at: '2026-11-09T10:00:00Z',
      etag: '"tsk-rec-1"',
      created_at: '2026-10-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
    };
    const doneTodayTask: CalendarTaskResource = {
      id: 'tsk_done_1',
      ref: 'T-43',
      task_number: 43,
      version: 1,
      column_id: 'col_done',
      title: 'Send status update',
      description: '',
      priority: 'low',
      position: 'a1',
      due_date: '2026-12-09',
      completed_at: '2026-12-09T09:00:00Z',
      completion_count: 1,
      has_recurrence: false,
      etag: '"tsk-done-1"',
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-09T09:00:00Z',
    };

    const api = createMockCalendarApi({
      tasks: [recurringTask, doneTodayTask],
    });

    // 1) Online in Agenda view: complete & uncomplete hit real API endpoints
    const onlineAgenda = await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="agenda"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T10:00:00Z')}
        deviceTimeZone="UTC"
      />,
    );

    await fireEvent.press(await screen.findByTestId('calendar-agenda-task-check-T-42'));
    await waitFor(() => {
      expect(api.completeCalls).toContainEqual({ id: 'tsk_rec_1', done: true });
    });

    await fireEvent.press(await screen.findByTestId('calendar-agenda-task-check-T-43'));
    await waitFor(() => {
      expect(api.completeCalls).toContainEqual({ id: 'tsk_done_1', done: false });
    });

    await cleanup();
    onlineAgenda.queryClient.clear();
    clearMockGestures();

    // 2) Offline in Day view: enqueues via #1117 with full recurring post-24h baseline!
    queueHarness = await createRealDurableQueueHarness();
    const offlineQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        queryClient={offlineQueryClient}
        queueEngine={queueHarness.engine}
        wave2StagingStore={queueHarness.stagingStore}
        isOffline
        initialView="day"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T10:00:00Z')}
        deviceTimeZone="UTC"
      />,
      { queryClient: offlineQueryClient },
    );

    const dayCheckComplete = await screen.findByTestId('calendar-grid-task-check-T-42');
    await fireEvent.press(dayCheckComplete);

    const dayCheckUncomplete = await screen.findByTestId('calendar-grid-task-check-T-43');
    await fireEvent.press(dayCheckUncomplete);

    await waitFor(async () => {
      const pending = await queueHarness!.durable.listPendingChanges();
      expect(pending).toHaveLength(2);
    });

    const pending = await queueHarness.durable.listPendingChanges();
    const completeRec = pending.find((r) => r.action === TASK_PENDING_ACTIONS.TASK_COMPLETE);
    const uncompleteRec = pending.find((r) => r.action === TASK_PENDING_ACTIONS.TASK_UNCOMPLETE);

    expect(completeRec).toBeDefined();
    expect(completeRec?.ifMatch).toBe('"tsk-rec-1"');
    expect(completeRec?.payload).toMatchObject({
      serverTaskId: 'tsk_rec_1',
      isRecurring: true,
      expectedDueDate: '2026-12-09',
      expectedScheduledDueDate: '2026-12-09',
      expectedCompletionCount: 3,
      expectedLastCompletedAt: '2026-11-09T10:00:00Z',
      timezone: 'UTC',
    });

    expect(uncompleteRec).toBeDefined();
    expect(uncompleteRec?.ifMatch).toBe('"tsk-done-1"');
    expect(uncompleteRec?.payload).toMatchObject({
      serverTaskId: 'tsk_done_1',
      expectedCompletionCount: 1,
      timezone: 'UTC',
    });
  });

  it('drags a recurring Tasks calendar chip to another day/time to Snooze without altering recurrence, with Undo toast (online + offline #1117)', async () => {
    const recurringTask: CalendarTaskResource = {
      id: 'tsk_snooze_1',
      ref: 'T-77',
      task_number: 77,
      version: 1,
      column_id: 'col_todo',
      title: 'Water plants',
      description: '',
      priority: 'medium',
      position: 'a0',
      due_date: '2026-12-09',
      scheduled_due_date: '2026-12-09',
      due_time: '09:00',
      has_recurrence: true,
      recurrence: { frequency: 'weekly', interval: 1 },
      etag: '"tsk-snz-1"',
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
    };
    const dateOnlyTask: CalendarTaskResource = {
      id: 'tsk_snooze_2',
      ref: 'T-78',
      task_number: 78,
      version: 1,
      column_id: 'col_todo',
      title: 'File quarterly taxes',
      description: '',
      priority: 'high',
      position: 'a1',
      due_date: '2026-12-09',
      due_time: undefined,
      has_recurrence: true,
      etag: '"tsk-snz-2"',
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
    };

    const api = createMockCalendarApi({
      tasks: [recurringTask, dateOnlyTask],
    });

    // 1) Online drag in Day TimeGrid: move timed task T-77 from 09:00 down +90pt to 10:30 -> Snooze + Undo
    const dayRender = await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="day"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
    );
    await screen.findByTestId('calendar-grid-task-chip-T-77');
    await firePan2D('calendar-grid-task-drag-T-77', {
      updates: [{ translationY: 90 }],
      end: { translationY: 90 },
    });

    await waitFor(() => {
      expect(api.snoozeCalls).toHaveLength(1);
    });
    expect(api.snoozeCalls[0]?.id).toBe('tsk_snooze_1');
    expect(api.snoozeCalls[0]?.body).toEqual({
      due_date: '2026-12-09',
      due_time: '10:30',
    });
    expect(api.snoozeCalls[0]?.body).not.toHaveProperty('recurrence');
    expect(api.patchCalls).toHaveLength(0);

    // Undo toast reverts T-77 back to 2026-12-09 09:00
    await fireEvent.press(await screen.findByTestId('toast-action'));
    await waitFor(() => {
      expect(api.snoozeCalls).toHaveLength(2);
    });
    expect(api.snoozeCalls[1]?.body).toEqual({
      due_date: '2026-12-09',
      due_time: '09:00',
    });

    // 1b) S5: Drag All-day strip task T-78 into scrolled hour grid (scrolled to 07:00 = 420pt, +140pt down -> 09:00, not 00:30!)
    await fireEvent(screen.getByTestId('calendar-time-grid-allday-strip'), 'layout', {
      nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 40 } },
    });
    await fireEvent.scroll(screen.getByTestId('calendar-time-grid'), {
      nativeEvent: {
        contentOffset: { x: 0, y: 7 * 60 },
        contentSize: { width: 390, height: 24 * 60 },
        layoutMeasurement: { width: 390, height: 600 },
      },
    });
    await firePan2D('calendar-grid-task-drag-T-78', {
      updates: [{ translationX: 0, translationY: 140 }],
      end: { translationX: 0, translationY: 140 },
    });
    await waitFor(() => {
      expect(api.snoozeCalls).toHaveLength(3);
    });
    expect(api.snoozeCalls[2]?.id).toBe('tsk_snooze_2');
    expect(api.snoozeCalls[2]?.body).toEqual({
      due_date: '2026-12-09',
      due_time: '09:00',
    });

    await cleanup();
    dayRender.queryClient.clear();
    clearMockGestures();

    // 2) Online drag in Month view: move date-only task T-78 to Dec 11 -> Snooze without changing recurrence
    const monthRender = await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="month"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
    );
    await screen.findByTestId('calendar-month-task-chip-T-78');
    await fireEvent(screen.getByTestId('calendar-month-grid-body'), 'layout', {
      nativeEvent: { layout: { width: 350, height: 400 } },
    });
    await firePan2D('calendar-month-task-drag-T-78', {
      updates: [{ translationX: 100, translationY: 0 }],
      end: { translationX: 100, translationY: 0 },
    });
    await waitFor(() => {
      expect(api.snoozeCalls).toHaveLength(4);
    });
    expect(api.snoozeCalls[3]?.id).toBe('tsk_snooze_2');
    expect(api.snoozeCalls[3]?.body).toEqual({ due_date: '2026-12-11' });

    await cleanup();
    monthRender.queryClient.clear();
    clearMockGestures();
    resetToastStore();

    // 3) Offline drag in portrait Stacked Week -> enqueues via #1117 enqueueTaskSnooze + Undo toast!
    queueHarness = await createRealDurableQueueHarness();
    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        queueEngine={queueHarness.engine}
        wave2StagingStore={queueHarness.stagingStore}
        isOffline
        initialView="week"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
      { width: 390, height: 844 },
    );

    await screen.findByTestId('calendar-week-task-chip-T-77');
    await firePan2D('calendar-week-task-drag-T-77', {
      updates: [{ translationY: 168 }],
      end: { translationY: 168 },
    });

    await waitFor(async () => {
      const pending = await queueHarness!.durable.listPendingChanges();
      expect(pending).toHaveLength(1);
    });
    const [snoozeQueued] = await queueHarness.durable.listPendingChanges();
    expect(snoozeQueued?.action).toBe(TASK_PENDING_ACTIONS.TASK_SNOOZE);
    expect(snoozeQueued?.payload).toMatchObject({
      serverTaskId: 'tsk_snooze_1',
      dueDate: '2026-12-11',
      timezone: 'UTC',
    });
    expect(await screen.findByTestId('toast-action')).toBeTruthy();
  });
});

describe('Slice 7 (#1148): Day grid opaque elevated drag, resize proximity, day-to-day drag with Undo, and empty-slot dashed drag', () => {
  afterEach(async () => {
    await cleanup();
    clearActiveQueryClients();
    clearMockGestures();
    jest.restoreAllMocks();
  });

  it('computes single-day horizontal cross-day drag targets and empty-slot dashed drag ranges', () => {
    // Day view (days.length === 1): small horizontal jitter stays on the same day
    const sameDay = computeTimedEventDragTarget({
      days: ['2026-12-09'],
      originDayIndex: 0,
      originStartMinutes: 10 * 60,
      durationMinutes: 60,
      translationX: 40,
      translationY: 60,
      columnWidth: 320,
      hourHeight: 60,
    });
    expect(sameDay.date).toBe('2026-12-09');
    expect(sameDay.startMinutes).toBe(11 * 60);

    // Dragging past right edge in Day view moves to next day; left edge moves to previous day
    const nextDay = computeTimedEventDragTarget({
      days: ['2026-12-09'],
      originDayIndex: 0,
      originStartMinutes: 10 * 60,
      durationMinutes: 60,
      translationX: 160,
      translationY: 0,
      columnWidth: 320,
      hourHeight: 60,
    });
    expect(nextDay.date).toBe('2026-12-10');
    expect(nextDay.startWall).toBe('2026-12-10T10:00:00');
    expect(nextDay.changed).toBe(true);

    const prevDay = computeTimedEventDragTarget({
      days: ['2026-12-09'],
      originDayIndex: 0,
      originStartMinutes: 10 * 60,
      durationMinutes: 60,
      translationX: -160,
      translationY: 30,
      columnWidth: 320,
      hourHeight: 60,
    });
    expect(prevDay.date).toBe('2026-12-08');
    expect(prevDay.startWall).toBe('2026-12-08T10:30:00');

    // Empty-slot drag down: 14:00 + 105pt -> 14:00..15:45
    const dragDown = computeEmptySlotDragRange({
      date: '2026-12-09',
      anchorY: 14 * 60,
      translationY: 105,
      hourHeight: 60,
    });
    expect(dragDown).toEqual({
      date: '2026-12-09',
      startMinutes: 14 * 60,
      endMinutes: 15 * 60 + 45,
    });

    // Empty-slot drag up: 14:00 - 90pt -> 12:30..14:00
    const dragUp = computeEmptySlotDragRange({
      date: '2026-12-09',
      anchorY: 14 * 60,
      translationY: -90,
      hourHeight: 60,
    });
    expect(dragUp).toEqual({
      date: '2026-12-09',
      startMinutes: 12 * 60 + 30,
      endMinutes: 14 * 60,
    });

    // Zero-distance long-press falls back to 60-min slot
    const tapHold = computeEmptySlotDragRange({
      date: '2026-12-09',
      anchorY: 14 * 60 + 15,
      translationY: 0,
      hourHeight: 60,
    });
    expect(tapHold).toEqual({
      date: '2026-12-09',
      startMinutes: 14 * 60 + 15,
      endMinutes: 15 * 60 + 15,
    });
  });

  it('detects proximity to existing resizable event bottom edge so empty-slot creation never collides with resize', () => {
    const blocks = [{ startMinutes: 9 * 60, endMinutes: 10 * 60, resizable: true }];
    // Bottom edge is at 600pt (10:00). Touch at 606pt (within proximity) collides!
    expect(
      isNearExistingEventResizeEdge({
        y: 10 * 60 + 6,
        blocks,
        hourHeight: 60,
      }),
    ).toBe(true);
    // Inside the existing event (9:30 = 570pt) also collides
    expect(
      isNearExistingEventResizeEdge({
        y: 9 * 60 + 30,
        blocks,
        hourHeight: 60,
      }),
    ).toBe(true);
    // Far below (11:00 = 660pt) is free for empty-slot creation
    expect(
      isNearExistingEventResizeEdge({
        y: 11 * 60,
        blocks,
        hourHeight: 60,
      }),
    ).toBe(false);
    // Just beyond the 6pt overhanging resize grip (10:15 = 615pt, back-to-back slot) is free!
    expect(
      isNearExistingEventResizeEdge({
        y: 10 * 60 + 15,
        blocks,
        hourHeight: 60,
      }),
    ).toBe(false);
    // Just beyond proximity band (bottom + CALENDAR_RESIZE_PROXIMITY_PT + 4) is free
    expect(
      isNearExistingEventResizeEdge({
        y: 10 * 60 + CALENDAR_RESIZE_PROXIMITY_PT + 4,
        blocks,
        hourHeight: 60,
      }),
    ).toBe(false);
  });

  it('renders opaque elevated drag preview (not transparent bgHover), coordinates RNGH scroll/resize, and supports Day-view day-to-day drag with Undo', async () => {
    const ev: CalendarEventResource = {
      id: 'evt_day_drag',
      calendar_id: WORK_CAL.id,
      summary: 'Design Crit',
      start: '2026-12-09T09:00:00Z',
      end: '2026-12-09T10:00:00Z',
      editable_start: true,
      recurring: false,
      etag: '"evt-day-drag-1"',
    };
    const doc: CalendarEventDocument = {
      id: 'evt_day_drag',
      calendar_id: WORK_CAL.id,
      summary: 'Design Crit',
      start: '2026-12-09T09:00:00Z',
      end: '2026-12-09T10:00:00Z',
      wall_start: '2026-12-09T09:00:00',
      wall_end: '2026-12-09T10:00:00',
      timezone: 'UTC',
      availability: 'busy',
      editable_start: true,
      recurring: false,
      etag: '"evt-day-drag-1"',
      icalendar: '',
      alarm_offsets: null,
      other_alarms: 0,
      attendees: [],
      can_counter: false,
    };
    const api = createMockCalendarApi({
      events: [ev],
      eventDocs: { evt_day_drag: doc },
    });

    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="day"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
    );

    await screen.findByTestId('calendar-grid-event-evt_day_drag');
    const lightTokens = getPaletteTokens('graphite', 'light');
    // Resize gesture blocks scroll native gesture; move drag requires resize gesture to fail
    const scrollNative = getMockGesture('calendar-time-grid-scroll-native');
    const resizeGesture = getMockGesture('calendar-grid-resize-drag-evt_day_drag');
    const dragGesture = getMockGesture('calendar-grid-event-drag-evt_day_drag');
    expect(scrollNative).toBeDefined();
    expect(resizeGesture?.config.blocksHandlers).toContain(scrollNative);
    expect(dragGesture?.config.blocksHandlers).toContain(scrollNative);
    expect(dragGesture?.config.requireToFail).toContain(resizeGesture);

    // Drag horizontally in Day view to next day (2026-12-10) + down 60pt (10:00..11:00)
    await firePan2D('calendar-grid-event-drag-evt_day_drag', {
      updates: [{ translationX: 180, translationY: 60 }],
      end: { translationX: 180, translationY: 60 },
      onDuringDrag: () => {
        const activeBlockStyle = StyleSheet.flatten(
          screen.getByTestId('calendar-grid-event-evt_day_drag').props.style,
        );
        expect(activeBlockStyle.backgroundColor).toBe(lightTokens.colors.bgElevated);
        expect(activeBlockStyle.backgroundColor).not.toBe(lightTokens.colors.bgHover);

        const preview = screen.getByTestId('calendar-grid-drag-preview');
        const previewStyle = StyleSheet.flatten(preview.props.style);
        expect(previewStyle.backgroundColor).toBe(lightTokens.colors.bgElevated);
        expect(previewStyle.opacity).toBe(1);
        expect(previewStyle.borderStyle).not.toBe('dashed');
      },
    });

    await waitFor(() => {
      expect(api.patchCalls).toHaveLength(1);
    });
    expect(api.patchCalls[0]?.body).toMatchObject({
      start: '2026-12-10T10:00:00',
      end: '2026-12-10T11:00:00',
    });

    // Undo toast reverts day-to-day move
    const undoBtn = await screen.findByTestId('toast-action');
    await fireEvent.press(undoBtn);
    await waitFor(() => {
      expect(api.patchCalls).toHaveLength(2);
    });
    expect(api.patchCalls[1]?.body).toMatchObject({
      start: '2026-12-09T09:00:00',
      end: '2026-12-09T10:00:00',
    });
  });

  it('shows dashed time-range preview on empty-slot long-press-and-drag and opens Quick Create with dragged times (ignoring touches near resize edge)', async () => {
    const ev: CalendarEventResource = {
      id: 'evt_near_edge',
      calendar_id: WORK_CAL.id,
      summary: 'Morning Sync',
      start: '2026-12-09T09:00:00Z',
      end: '2026-12-09T10:00:00Z',
      editable_start: true,
      recurring: false,
      etag: '"evt-near-edge-1"',
    };
    const doc: CalendarEventDocument = {
      id: 'evt_near_edge',
      calendar_id: WORK_CAL.id,
      summary: 'Morning Sync',
      start: '2026-12-09T09:00:00Z',
      end: '2026-12-09T10:00:00Z',
      wall_start: '2026-12-09T09:00:00',
      wall_end: '2026-12-09T10:00:00',
      timezone: 'UTC',
      availability: 'busy',
      editable_start: true,
      recurring: false,
      etag: '"evt-near-edge-1"',
      icalendar: '',
      alarm_offsets: null,
      other_alarms: 0,
      attendees: [],
      can_counter: false,
    };
    const api = createMockCalendarApi({
      events: [ev],
      eventDocs: { evt_near_edge: doc },
    });

    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="day"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
    );

    await screen.findByTestId('calendar-grid-event-evt_near_edge');
    const emptySlotGesture = getMockGesture('calendar-grid-empty-slot-drag-2026-12-09');
    expect(emptySlotGesture).toBeDefined();
    expect(emptySlotGesture?.config.activateAfterLongPress).toBe(
      CALENDAR_LONG_PRESS_MIN_DURATION_MS,
    );

    // 1) Long-press near bottom edge of 09:00..10:00 event (y = 605pt) must NOT start empty-slot create
    await act(async () => {
      emptySlotGesture?.handlers.onBegin?.({ x: 80, y: 605, absoluteX: 120, absoluteY: 605 });
      emptySlotGesture?.handlers.onStart?.({
        x: 80,
        y: 605,
        translationX: 0,
        translationY: 0,
      });
      emptySlotGesture?.handlers.onUpdate?.({
        x: 80,
        y: 665,
        translationX: 0,
        translationY: 60,
      });
    });
    expect(screen.queryByTestId('calendar-grid-create-preview')).toBeNull();
    await act(async () => {
      emptySlotGesture?.handlers.onEnd?.({ x: 80, y: 665, translationX: 0, translationY: 60 }, true);
      emptySlotGesture?.handlers.onFinalize?.({ x: 80, y: 665, translationX: 0, translationY: 60 }, true);
    });
    expect(screen.queryByTestId('calendar-quick-create-sheet')).toBeNull();

    // 2) Long-press on empty 13:00 slot (y = 780pt) and drag +105pt -> dashed preview 13:00..14:45 -> Quick Create!
    await act(async () => {
      emptySlotGesture?.handlers.onBegin?.({ x: 80, y: 13 * 60, absoluteX: 120, absoluteY: 13 * 60 });
      emptySlotGesture?.handlers.onStart?.({
        x: 80,
        y: 13 * 60,
        translationX: 0,
        translationY: 0,
      });
      emptySlotGesture?.handlers.onUpdate?.({
        x: 80,
        y: 13 * 60 + 105,
        translationX: 0,
        translationY: 105,
      });
    });

    const createPreview = screen.getByTestId('calendar-grid-create-preview');
    expect(StyleSheet.flatten(createPreview.props.style).borderStyle).toBe('dashed');

    await act(async () => {
      emptySlotGesture?.handlers.onEnd?.(
        { x: 80, y: 13 * 60 + 105, translationX: 0, translationY: 105 },
        true,
      );
      emptySlotGesture?.handlers.onFinalize?.(
        { x: 80, y: 13 * 60 + 105, translationX: 0, translationY: 105 },
        true,
      );
    });

    expect(await screen.findByTestId('calendar-quick-create-sheet')).toBeTruthy();
    expect(screen.getByTestId('calendar-quick-create-start-time')).toHaveTextContent('13:00');
    expect(screen.getByTestId('calendar-quick-create-end-time')).toHaveTextContent('14:45');
  });
});

describe('Slice 8 (#1217): Month press-hold-drag multi-day creation, chip priority & Week Stacked day header creation', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    cleanup();
    clearMockGestures();
    resetCalendarViewPreferences();
    resetToastStore();
  });

  it('arms 350ms long-press + haptic creation on Month date cells, subordinates to writable chip/span drags via blocksExternalGesture, locks period swipe, and opens single-day or multi-day Quick Create (including backward & week-row wrap)', async () => {
    const hapticSpy = jest.spyOn(Haptics, 'impactAsync').mockResolvedValue();
    const lightTokens = getPaletteTokens('graphite', 'light');
    const singleEvt: CalendarEventResource = {
      id: 'evt_busy_1',
      calendar_id: WORK_CAL.id,
      summary: 'Standup',
      start: '2026-12-09T09:00:00Z',
      end: '2026-12-09T09:30:00Z',
      editable_start: true,
      recurring: false,
      etag: '"busy-1"',
    };
    const multiEvt: CalendarEventResource = {
      id: 'evt_span_1',
      calendar_id: WORK_CAL.id,
      summary: 'Summit',
      start: '2026-12-08',
      end: '2026-12-11',
      editable_start: true,
      recurring: false,
      etag: '"span-1"',
    };
    const roEvt: CalendarEventResource = {
      id: 'evt_ro_1',
      calendar_id: READONLY_CAL.id,
      summary: 'Read Only Notice',
      start: '2026-12-09T11:00:00Z',
      end: '2026-12-09T12:00:00Z',
      editable_start: true,
      recurring: false,
      etag: '"ro-1"',
    };
    const dueTask: CalendarTaskResource = {
      id: 'tsk_month_1',
      task_number: 11,
      ref: 'T-11',
      column_id: 'col_inbox',
      title: 'Send recap',
      description: '',
      priority: 'medium',
      position: 'a0',
      due_date: '2026-12-10',
      has_recurrence: false,
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
      version: 1,
      etag: '"t-11"',
    };
    const api = createMockCalendarApi({
      events: [singleEvt, multiEvt, roEvt],
      tasks: [dueTask],
      eventDocs: {
        [singleEvt.id]: makeDocFromResource(singleEvt, { timezone: 'UTC' }),
        [multiEvt.id]: makeDocFromResource(multiEvt),
      },
    });

    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="month"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
      { width: 390, height: 844 },
    );

    await screen.findByTestId('calendar-month-view');
    await screen.findByTestId('calendar-month-event-chip-evt_busy_1');
    await screen.findByTestId('calendar-month-span-evt_span_1-2026-12-06');
    await screen.findByTestId('calendar-month-task-chip-T-11');

    // Measure grid: 350px wide => 50px/col; 5 rows * 80px = 400px => 80px/row
    await fireEvent(screen.getByTestId('calendar-month-grid-body'), 'layout', {
      nativeEvent: { layout: { width: 350, height: 400 } },
    });

    // 1) Create gesture is armed at 350ms on every date cell (covering date number header + empty area)
    const dec9Create = getMockGesture('calendar-month-cell-create-drag-2026-12-09');
    const dec10Create = getMockGesture('calendar-month-cell-create-drag-2026-12-10');
    const dec15Create = getMockGesture('calendar-month-cell-create-drag-2026-12-15');
    expect(dec9Create).toBeDefined();
    expect(dec9Create?.config.activateAfterLongPress).toBe(CALENDAR_LONG_PRESS_MIN_DURATION_MS);
    expect(dec15Create).toBeDefined();

    // 2) Writable event chip, writable task chip, and writable spanning bar ALL subordinate cell creation via blocksExternalGesture
    const singleChipDrag = getMockGesture('calendar-month-event-drag-evt_busy_1');
    const taskChipDrag = getMockGesture('calendar-month-task-drag-T-11');
    const spanDrag = getMockGesture('calendar-month-event-drag-evt_span_1');
    expect(singleChipDrag?.config.blocksHandlers).toContain(dec9Create);
    expect(taskChipDrag?.config.blocksHandlers).toContain(dec10Create);
    expect(spanDrag?.config.blocksHandlers).toContain(dec9Create);
    expect(spanDrag?.config.blocksHandlers).toContain(dec10Create);
    // Read-only event never registers a blocking drag gesture
    expect(getMockGesture('calendar-month-event-drag-evt_ro_1')).toBeUndefined();

    // 3) Single-day long-press on Dec 9 (busy day with multiple items!) -> haptic + single-day Quick Create (allDay OFF)
    await firePan2D('calendar-month-cell-create-drag-2026-12-09', {
      end: { translationX: 0, translationY: 0 },
      onDuringDrag: () => {
        expect(hapticSpy).toHaveBeenCalledWith(Haptics.ImpactFeedbackStyle.Medium);
        const banner = screen.getByTestId('calendar-month-create-banner');
        expect(banner.props.pointerEvents).toBe('none');
        const cellStyle = StyleSheet.flatten(
          screen.getByTestId('calendar-month-cell-2026-12-09').props.style,
        );
        expect(cellStyle.backgroundColor).toBe(lightTokens.colors.selectionBg);
      },
    });

    expect(await screen.findByTestId('calendar-quick-create-sheet')).toBeTruthy();
    expect(screen.getByTestId('calendar-quick-create-all-day').props.value).toBe(false);
    expect(screen.getByTestId('calendar-quick-create-date')).toHaveTextContent('Dec 9, 2026');
    await fireEvent.press(screen.getByTestId('calendar-quick-create-cancel'));
    await waitFor(() => {
      expect(screen.queryByTestId('calendar-quick-create-sheet')).toBeNull();
    });

    // 4) Backward + week-row wrap drag: Tue Dec 15 (row 2, col 2) up-right to Fri Dec 11 (row 1, col 5)
    // translationX = +150 (+3 cols), translationY = -80 (-1 row) => range Dec 11..Dec 15!
    const swipeViewport = screen.getByTestId('calendar-swipe-viewport');
    expect(screen.getByText('December 2026')).toBeTruthy();

    await firePan2D('calendar-month-cell-create-drag-2026-12-15', {
      updates: [{ translationX: 150, translationY: -80 }],
      end: { translationX: 150, translationY: -80 },
      onDuringDrag: () => {
        // Floating top range banner is zero-reflow overlay naming normalized range
        const banner = screen.getByTestId('calendar-month-create-banner');
        expect(banner.props.pointerEvents).toBe('none');
        expect(banner).toHaveTextContent(/Dec 11/);
        expect(banner).toHaveTextContent(/Dec 15/);

        // Zero-reflow cell highlight covers Dec 11, 12, 13, 14, 15 across both week rows (and NOT Dec 10 / Dec 16)
        for (const day of ['2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15']) {
          const style = StyleSheet.flatten(screen.getByTestId(`calendar-month-cell-${day}`).props.style);
          expect(style.backgroundColor).toBe(lightTokens.colors.selectionBg);
        }
        const outsideStyle = StyleSheet.flatten(
          screen.getByTestId('calendar-month-cell-2026-12-10').props.style,
        );
        expect(outsideStyle.backgroundColor).not.toBe(lightTokens.colors.selectionBg);

        // Period swipe is locked while create drag is active!
        const shouldCapture = swipeViewport.props.onMoveShouldSetResponder?.({
          nativeEvent: { pageX: 220, pageY: 300, timestamp: 100 },
        });
        expect(shouldCapture).toBe(false);
      },
    });

    // Opens Quick Create pre-filled as All-day spanning Dec 11 – Dec 15!
    expect(await screen.findByTestId('calendar-quick-create-sheet')).toBeTruthy();
    expect(screen.getByTestId('calendar-quick-create-all-day').props.value).toBe(true);
    expect(screen.getByTestId('calendar-quick-create-date')).toHaveTextContent(/Dec 11, 2026/);
    expect(screen.getByTestId('calendar-quick-create-date')).toHaveTextContent(/Dec 15, 2026/);
    expect(screen.getByText('December 2026')).toBeTruthy();
  });

  it('drags a continuous multi-day spanning bar in Month view to shift the entire multi-day event with Undo', async () => {
    const multiEvt: CalendarEventResource = {
      id: 'evt_span_move',
      calendar_id: WORK_CAL.id,
      summary: 'Offsite Week',
      start: '2026-12-08',
      end: '2026-12-11',
      editable_start: true,
      recurring: false,
      etag: '"span-move-1"',
    };
    const api = createMockCalendarApi({
      events: [multiEvt],
      eventDocs: {
        [multiEvt.id]: makeDocFromResource(multiEvt),
      },
    });

    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="month"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
      { width: 390, height: 844 },
    );

    await screen.findByTestId('calendar-month-span-evt_span_move-2026-12-06');
    await fireEvent(screen.getByTestId('calendar-month-grid-body'), 'layout', {
      nativeEvent: { layout: { width: 350, height: 400 } },
    });

    // Drag spanning bar right +100px (+2 cols: Tue Dec 8 -> Thu Dec 10)
    await firePan2D('calendar-month-event-drag-evt_span_move', {
      updates: [{ translationX: 100, translationY: 0 }],
      end: { translationX: 100, translationY: 0 },
    });

    await waitFor(() => {
      expect(api.patchCalls).toHaveLength(1);
    });
    expect(api.patchCalls[0]?.body).toEqual({
      start: '2026-12-10',
      end: '2026-12-13',
    });
  });

  it('supports 350ms long-press + haptic event creation on portrait CalendarWeekStackedView day headers without breaking tap-to-open-Day', async () => {
    const hapticSpy = jest.spyOn(Haptics, 'impactAsync').mockResolvedValue();
    const api = createMockCalendarApi({ events: [] });

    await renderCalendarScreen(
      <CalendarScreen
        apiClient={api.client}
        initialView="week"
        initialDate="2026-12-09"
        now={new Date('2026-12-09T08:00:00Z')}
        deviceTimeZone="UTC"
      />,
      { width: 390, height: 844 },
    );

    await screen.findByTestId('calendar-week-stacked-view');
    const thuHeader = await screen.findByTestId('calendar-week-day-2026-12-10');

    // Long-press fires medium haptic and opens Quick Create pre-filled for Dec 10, 2026 (staying in Week view)
    await fireEvent(thuHeader, 'longPress');
    expect(hapticSpy).toHaveBeenCalledWith(Haptics.ImpactFeedbackStyle.Medium);
    expect(await screen.findByTestId('calendar-quick-create-sheet')).toBeTruthy();
    expect(screen.getByTestId('calendar-quick-create-date')).toHaveTextContent('Dec 10, 2026');
    expect(screen.getByTestId('calendar-quick-create-all-day').props.value).toBe(false);
    expect(screen.getByTestId('calendar-week-stacked-view')).toBeTruthy();

    // Dismiss Quick Create, then normal tap on day header still opens Day view
    await fireEvent.press(screen.getByTestId('calendar-quick-create-cancel'));
    await waitFor(() => {
      expect(screen.queryByTestId('calendar-quick-create-sheet')).toBeNull();
    });

    await fireEvent.press(screen.getByTestId('calendar-week-day-2026-12-10'));
    expect(await screen.findByTestId('calendar-time-grid')).toBeTruthy();
  });
});
