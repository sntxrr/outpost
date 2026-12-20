import {
  addCivilDays,
  diffCivilDays,
  isValidCivilDate,
  isValidTimeZone,
  splitWallDateTime,
  wallClockToInstant,
  instantToWallClock,
} from '@/calendar-primitives';

import type {
  MonthDayCell,
  ProjectedEventItem,
  ProjectedScheduleItem,
  ProjectedTaskItem,
} from './calendar-projection';
import type { CalendarEventDocument } from './calendar-queries';

/** Long-press hold duration (ms) before a Calendar drag arms (protects normal scroll). */
export const CALENDAR_LONG_PRESS_MIN_DURATION_MS = 350;

/** Maximum pointer drift (pt) tolerated during a long-press hold before cancelling into scroll. */
export const CALENDAR_LONG_PRESS_MAX_DISTANCE_PT = 10;

/** Default snap increment (minutes) for timed event drag & bottom-edge resize. */
export const CALENDAR_DRAG_SNAP_MINUTES = 15;

/** Default snap increment (minutes) for long-press empty-slot creation. */
export const CALENDAR_CREATE_SNAP_MINUTES = 30;

/** Minimum allowed duration (minutes) when resizing or creating a timed event. */
export const MIN_EVENT_DURATION_MINUTES = 15;

/** Total minutes in one civil day (24:00). */
export const DAY_END_MINUTES = 24 * 60;

export interface CalendarSlotTarget {
  readonly date: string;
  readonly startMinutes: number;
  readonly endMinutes: number;
}

export interface CalendarDragPreview {
  readonly date: string;
  readonly startMinutes: number;
  readonly endMinutes: number;
  readonly title: string;
  readonly color: string;
}

export type CalendarDragTarget =
  | { readonly kind: 'event'; readonly item: ProjectedEventItem }
  | { readonly kind: 'task'; readonly item: ProjectedTaskItem };

export type CalendarDragState =
  | { readonly kind: 'idle' }
  | {
      readonly kind: 'holding';
      readonly target: CalendarDragTarget;
      readonly startX: number;
      readonly startY: number;
      readonly startedAtMs: number;
    }
  | {
      readonly kind: 'dragging';
      readonly target: CalendarDragTarget;
      readonly originDay: string;
      readonly originStartMinutes: number;
      readonly durationMinutes: number;
      readonly preview: CalendarDragPreview;
    }
  | {
      readonly kind: 'resizing';
      readonly item: ProjectedEventItem;
      readonly day: string;
      readonly originalStartMinutes: number;
      readonly originalEndMinutes: number;
      readonly currentEndMinutes: number;
      readonly preview: CalendarDragPreview;
    };

export type CalendarDragAction =
  | {
      readonly type: 'begin_hold';
      readonly target: CalendarDragTarget;
      readonly startX: number;
      readonly startY: number;
      readonly nowMs: number;
    }
  | {
      readonly type: 'move_hold';
      readonly x: number;
      readonly y: number;
      readonly nowMs: number;
      readonly maxDistancePt?: number;
    }
  | {
      readonly type: 'arm_drag';
      readonly originDay: string;
      readonly originStartMinutes: number;
      readonly durationMinutes: number;
      readonly preview: CalendarDragPreview;
    }
  | {
      readonly type: 'update_drag';
      readonly preview: CalendarDragPreview;
    }
  | {
      readonly type: 'start_resize';
      readonly item: ProjectedEventItem;
      readonly day: string;
      readonly originalStartMinutes: number;
      readonly originalEndMinutes: number;
    }
  | {
      readonly type: 'update_resize';
      readonly currentEndMinutes: number;
    }
  | { readonly type: 'end' }
  | { readonly type: 'cancel' };

export type LongPressHoldEvaluation = 'holding' | 'armed' | 'cancelled_by_move';

export interface EvaluateLongPressHoldInput {
  readonly dx: number;
  readonly dy: number;
  readonly elapsedMs: number;
  readonly minDurationMs?: number;
  readonly maxDistancePt?: number;
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/** Snaps raw minutes within a day to the nearest 15-min or 30-min increment, clamped to `[0, 1440]`. */
export function snapMinutesToIncrement(
  rawMinutes: number,
  increment: 15 | 30 = CALENDAR_DRAG_SNAP_MINUTES,
): number {
  if (!Number.isFinite(rawMinutes)) {
    return 0;
  }
  const snapped = Math.round(rawMinutes / increment) * increment;
  return clamp(snapped, 0, DAY_END_MINUTES);
}

/** Formats minutes from midnight (`0..1439`) as `HH:MM`. */
export function formatMinutesHHMM(totalMinutes: number): string {
  const safe = clamp(Math.round(totalMinutes), 0, DAY_END_MINUTES - 1);
  const hour = Math.floor(safe / 60);
  const minute = safe % 60;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/**
 * Formats a civil date + minutes offset as a floating wall-clock `YYYY-MM-DDTHH:MM:00`.
 * Handles `totalMinutes >= 1440` (e.g., midnight end-of-day `24:00`) by rolling cleanly
 * onto the next civil day (`T00:00:00`), never emitting invalid `T24:00:00`.
 */
export function formatWallClockAtMinutes(date: string, totalMinutes: number): string {
  if (!isValidCivilDate(date) || !Number.isFinite(totalMinutes)) {
    return `${date}T00:00:00`;
  }
  const rounded = Math.max(0, Math.round(totalMinutes));
  const extraDays = Math.floor(rounded / DAY_END_MINUTES);
  const rem = rounded % DAY_END_MINUTES;
  const targetDate = extraDays > 0 ? addCivilDays(date, extraDays) : date;
  const hh = String(Math.floor(rem / 60)).padStart(2, '0');
  const mm = String(rem % 60).padStart(2, '0');
  return `${targetDate}T${hh}:${mm}:00`;
}

export interface ResolveLongPressCreateSlotInput {
  readonly date: string;
  /** Vertical pixel offset from the top of the 24-hour grid (00:00). */
  readonly y: number;
  readonly hourHeight: number;
  readonly snapMinutes?: 15 | 30;
  readonly defaultDurationMinutes?: number;
}

/**
 * Converts a long-press Y offset inside a day column into a snapped `[startMinutes, endMinutes]`
 * slot for pre-filling `CalendarQuickCreateSheet`.
 */
export function resolveLongPressCreateSlot({
  date,
  y,
  hourHeight,
  snapMinutes = CALENDAR_CREATE_SNAP_MINUTES,
  defaultDurationMinutes = 60,
}: ResolveLongPressCreateSlotInput): CalendarSlotTarget {
  const safeHourHeight = hourHeight > 0 ? hourHeight : 60;
  const rawMinutes = (Math.max(0, y) / safeHourHeight) * 60;
  const snappedStart = snapMinutesToIncrement(rawMinutes, snapMinutes);
  const maxStart = DAY_END_MINUTES - MIN_EVENT_DURATION_MINUTES;
  const startMinutes = clamp(snappedStart, 0, maxStart);
  const duration = Math.max(MIN_EVENT_DURATION_MINUTES, defaultDurationMinutes);
  const endMinutes = Math.min(DAY_END_MINUTES, startMinutes + duration);
  return {
    date,
    startMinutes,
    endMinutes,
  };
}

/**
 * Pure scroll-vs-drag hold evaluator:
 * - Movement exceeding `maxDistancePt` immediately cancels the hold so vertical or horizontal
 *   scrolling NEVER arms an accidental drag.
 * - Holding still within `maxDistancePt` for at least `minDurationMs` arms the drag.
 */
export function evaluateLongPressHold({
  dx,
  dy,
  elapsedMs,
  minDurationMs = CALENDAR_LONG_PRESS_MIN_DURATION_MS,
  maxDistancePt = CALENDAR_LONG_PRESS_MAX_DISTANCE_PT,
}: EvaluateLongPressHoldInput): LongPressHoldEvaluation {
  const distance = Math.hypot(dx, dy);
  if (distance > maxDistancePt) {
    return 'cancelled_by_move';
  }
  if (elapsedMs >= minDurationMs) {
    return 'armed';
  }
  return 'holding';
}

export function createInitialCalendarDragState(): CalendarDragState {
  return { kind: 'idle' };
}

/** Scroll containers MUST stay enabled during `idle` and `holding`, and lock ONLY once armed. */
export function isCalendarScrollDisabled(state: CalendarDragState): boolean {
  return state.kind === 'dragging' || state.kind === 'resizing';
}

export function calendarDragReducer(
  state: CalendarDragState,
  action: CalendarDragAction,
): CalendarDragState {
  switch (action.type) {
    case 'begin_hold':
      return {
        kind: 'holding',
        target: action.target,
        startX: action.startX,
        startY: action.startY,
        startedAtMs: action.nowMs,
      };
    case 'move_hold': {
      if (state.kind !== 'holding') {
        return state;
      }
      const evaluation = evaluateLongPressHold({
        dx: action.x - state.startX,
        dy: action.y - state.startY,
        elapsedMs: Math.max(0, action.nowMs - state.startedAtMs),
        maxDistancePt: action.maxDistancePt,
      });
      return evaluation === 'cancelled_by_move' ? { kind: 'idle' } : state;
    }
    case 'arm_drag': {
      if (state.kind !== 'holding') {
        return state;
      }
      return {
        kind: 'dragging',
        target: state.target,
        originDay: action.originDay,
        originStartMinutes: action.originStartMinutes,
        durationMinutes: action.durationMinutes,
        preview: action.preview,
      };
    }
    case 'update_drag': {
      if (state.kind !== 'dragging') {
        return state;
      }
      return {
        ...state,
        preview: action.preview,
      };
    }
    case 'start_resize': {
      if (!canResizeScheduleItem(action.item)) {
        return state;
      }
      return {
        kind: 'resizing',
        item: action.item,
        day: action.day,
        originalStartMinutes: action.originalStartMinutes,
        originalEndMinutes: action.originalEndMinutes,
        currentEndMinutes: action.originalEndMinutes,
        preview: {
          date: action.day,
          startMinutes: action.originalStartMinutes,
          endMinutes: action.originalEndMinutes,
          title: action.item.title,
          color: action.item.color,
        },
      };
    }
    case 'update_resize': {
      if (state.kind !== 'resizing') {
        return state;
      }
      return {
        ...state,
        currentEndMinutes: action.currentEndMinutes,
        preview: {
          ...state.preview,
          endMinutes: action.currentEndMinutes,
        },
      };
    }
    case 'end':
    case 'cancel':
      return { kind: 'idle' };
  }
}

/**
 * Returns true if the schedule item is eligible for touch drag:
 * - Birthdays are strictly read-only (never draggable).
 * - Events on read-only calendars or with `editable_start === false` are never draggable.
 * - Open `Tasks calendar` items are draggable to Snooze; completed-today tasks are not.
 */
export function canDragScheduleItem(item: ProjectedScheduleItem): boolean {
  if (item.kind === 'birthday') {
    return false;
  }
  if (item.kind === 'event') {
    return !item.readOnly && !item.calendar.read_only && item.event.editable_start !== false;
  }
  return !item.isCompletedToday;
}

/**
 * Returns true if the schedule item is eligible for bottom-edge resize:
 * strictly timed, writable Calendar events (never all-day, read-only, Birthdays, or Tasks).
 */
export function canResizeScheduleItem(item: ProjectedScheduleItem): boolean {
  if (item.kind !== 'event' || item.allDay) {
    return false;
  }
  return canDragScheduleItem(item);
}

export interface ComputeTimedEventDragTargetInput {
  readonly days: readonly string[];
  readonly originDayIndex: number;
  readonly originStartMinutes: number;
  readonly durationMinutes: number;
  readonly translationX: number;
  readonly translationY: number;
  readonly columnWidth: number;
  readonly hourHeight: number;
  readonly snapMinutes?: 15 | 30;
}

export interface TimedEventDragTarget {
  readonly date: string;
  readonly startMinutes: number;
  readonly endMinutes: number;
  readonly startWall: string;
  readonly endWall: string;
  readonly changed: boolean;
}

/**
 * Computes the snapped target day, start, and end for a timed event dragged across
 * `CalendarTimeGrid`, preserving duration and clamping cleanly to `[00:00, 24:00]`.
 */
export function computeTimedEventDragTarget({
  days,
  originDayIndex,
  originStartMinutes,
  durationMinutes,
  translationX,
  translationY,
  columnWidth,
  hourHeight,
  snapMinutes = CALENDAR_DRAG_SNAP_MINUTES,
}: ComputeTimedEventDragTargetInput): TimedEventDragTarget {
  const safeDuration = Math.max(MIN_EVENT_DURATION_MINUTES, Math.round(durationMinutes));
  const safeDayIndex = clamp(originDayIndex, 0, Math.max(0, days.length - 1));
  const originDate = days[safeDayIndex] ?? '';
  const dayOffset =
    days.length > 1 && columnWidth > 0 ? Math.round(translationX / columnWidth) : 0;
  const targetDayIndex = clamp(safeDayIndex + dayOffset, 0, Math.max(0, days.length - 1));
  const targetDate = days[targetDayIndex] ?? originDate;

  const safeHourHeight = hourHeight > 0 ? hourHeight : 60;
  const deltaMinutes = (translationY / safeHourHeight) * 60;
  const snappedStart = snapMinutesToIncrement(originStartMinutes + deltaMinutes, snapMinutes);
  const clampedDurationForDay = Math.min(safeDuration, DAY_END_MINUTES);
  const maxStart = Math.max(0, DAY_END_MINUTES - clampedDurationForDay);
  const startMinutes = clamp(snappedStart, 0, maxStart);
  const endMinutes = Math.min(DAY_END_MINUTES, startMinutes + safeDuration);

  return {
    date: targetDate,
    startMinutes,
    endMinutes,
    startWall: formatWallClockAtMinutes(targetDate, startMinutes),
    endWall: formatWallClockAtMinutes(targetDate, endMinutes),
    changed: targetDate !== originDate || startMinutes !== Math.round(originStartMinutes),
  };
}

export interface ComputeTimedEventResizeTargetInput {
  readonly date: string;
  readonly startMinutes: number;
  readonly originalEndMinutes: number;
  readonly translationY: number;
  readonly hourHeight: number;
  readonly snapMinutes?: 15 | 30;
}

export interface TimedEventResizeTarget {
  readonly date: string;
  readonly startMinutes: number;
  readonly endMinutes: number;
  readonly endWall: string;
  readonly changed: boolean;
}

/**
 * Computes the snapped new end time for a bottom-edge resize drag, enforcing
 * `>= 15 min` minimum duration and clamping to end-of-day (`24:00`).
 */
export function computeTimedEventResizeTarget({
  date,
  startMinutes,
  originalEndMinutes,
  translationY,
  hourHeight,
  snapMinutes = CALENDAR_DRAG_SNAP_MINUTES,
}: ComputeTimedEventResizeTargetInput): TimedEventResizeTarget {
  const safeHourHeight = hourHeight > 0 ? hourHeight : 60;
  const deltaMinutes = (translationY / safeHourHeight) * 60;
  const snappedEnd = snapMinutesToIncrement(originalEndMinutes + deltaMinutes, snapMinutes);
  const minEnd = Math.min(DAY_END_MINUTES, Math.round(startMinutes) + MIN_EVENT_DURATION_MINUTES);
  const endMinutes = clamp(snappedEnd, minEnd, DAY_END_MINUTES);

  return {
    date,
    startMinutes: Math.round(startMinutes),
    endMinutes,
    endWall: formatWallClockAtMinutes(date, endMinutes),
    changed: endMinutes !== Math.round(originalEndMinutes),
  };
}

export interface ComputeDayToDayEventMoveInput {
  readonly item: ProjectedEventItem;
  readonly targetDate: string;
  /** Optional civil date of the specific day chip dragged (for multi-day spans). Defaults to `item.firstDay`. */
  readonly originDate?: string;
  /** Viewer display timezone fallback when event document has no explicit timezone. */
  readonly timezone: string;
  /** Optional full event document so original wall-clock time-of-day & timezone are preserved. */
  readonly document?: CalendarEventDocument | null;
}

export interface DayToDayEventMoveResult {
  readonly changed: boolean;
  readonly dayDelta: number;
  readonly start: string;
  readonly end: string;
  readonly timezone?: string;
  readonly previousStart: string;
  readonly previousEnd: string;
  readonly previousTimezone?: string;
}

function normalizeWallWithSeconds(wall: string): string {
  const trimmed = wall.trim();
  if (trimmed.length === 16) {
    return `${trimmed}:00`;
  }
  return trimmed.slice(0, 19);
}

function resolveDocumentWallBounds(
  item: ProjectedEventItem,
  fallbackZone: string,
  doc?: CalendarEventDocument | null,
): {
  readonly allDay: boolean;
  readonly start: string;
  readonly end: string;
  readonly timezone?: string;
} {
  if (item.allDay || (doc && doc.start.trim().length === 10)) {
    const startDay = doc?.start?.slice(0, 10) || item.firstDay;
    const spanDays = Math.max(1, (diffCivilDays(item.firstDay, item.lastDay) ?? 0) + 1);
    const endDay =
      doc?.end && doc.end.trim().length === 10 && doc.end.slice(0, 10) > startDay
        ? doc.end.slice(0, 10)
        : addCivilDays(startDay, spanDays);
    return {
      allDay: true,
      start: startDay,
      end: endDay,
      timezone: undefined,
    };
  }

  const resolvedZone =
    doc?.timezone && isValidTimeZone(doc.timezone)
      ? doc.timezone
      : doc?.start_zone && isValidTimeZone(doc.start_zone)
        ? doc.start_zone
        : item.sourceZone && isValidTimeZone(item.sourceZone)
          ? item.sourceZone
          : fallbackZone;

  const extractWall = (wallCandidate?: string, rawCandidate?: string, fallbackWall?: string) => {
    if (wallCandidate && wallCandidate.trim().length >= 16) {
      return normalizeWallWithSeconds(wallCandidate);
    }
    if (rawCandidate && /(Z|[+-]\d{2}:?\d{2})$/i.test(rawCandidate)) {
      const ms = Date.parse(rawCandidate);
      if (!Number.isNaN(ms)) {
        return normalizeWallWithSeconds(instantToWallClock(ms, resolvedZone));
      }
    }
    if (rawCandidate && rawCandidate.trim().length >= 16) {
      return normalizeWallWithSeconds(rawCandidate);
    }
    return normalizeWallWithSeconds(fallbackWall || item.start);
  };

  const start = extractWall(doc?.wall_start, doc?.start, item.start);
  const end = extractWall(doc?.wall_end, doc?.end, item.end);
  return {
    allDay: false,
    start,
    end,
    timezone: resolvedZone,
  };
}

/**
 * Computes a day-to-day move for portrait `CalendarWeekStackedView`, `CalendarMonthView`,
 * or the All-day strip: shifts start & end by `dayDelta` civil days while preserving the
 * event's exact original wall-clock time-of-day, overnight duration, or multi-day all-day span.
 */
export function computeDayToDayEventMove({
  item,
  targetDate,
  originDate,
  timezone,
  document,
}: ComputeDayToDayEventMoveInput): DayToDayEventMoveResult {
  const anchorOrigin = originDate && isValidCivilDate(originDate) ? originDate : item.firstDay;
  if (!isValidCivilDate(targetDate) || !isValidCivilDate(anchorOrigin)) {
    return {
      changed: false,
      dayDelta: 0,
      start: item.start,
      end: item.end,
      timezone: item.allDay ? undefined : timezone,
      previousStart: item.start,
      previousEnd: item.end,
      previousTimezone: item.allDay ? undefined : timezone,
    };
  }

  const rawDayDelta = diffCivilDays(anchorOrigin, targetDate);
  const dayDelta = rawDayDelta ?? 0;
  const bounds = resolveDocumentWallBounds(item, timezone, document);

  if (dayDelta === 0) {
    return {
      changed: false,
      dayDelta: 0,
      start: bounds.start,
      end: bounds.end,
      timezone: bounds.timezone,
      previousStart: bounds.start,
      previousEnd: bounds.end,
      previousTimezone: bounds.timezone,
    };
  }

  if (bounds.allDay) {
    const nextStart = addCivilDays(bounds.start, dayDelta);
    const nextEnd = addCivilDays(bounds.end, dayDelta);
    return {
      changed: true,
      dayDelta,
      start: nextStart,
      end: nextEnd,
      timezone: undefined,
      previousStart: bounds.start,
      previousEnd: bounds.end,
      previousTimezone: undefined,
    };
  }

  const startParts = splitWallDateTime(bounds.start);
  const endParts = splitWallDateTime(bounds.end);
  const startTimeSec =
    startParts.time.length === 5 ? `${startParts.time}:00` : startParts.time || '09:00:00';
  const endTimeSec =
    endParts.time.length === 5 ? `${endParts.time}:00` : endParts.time || '10:00:00';
  const nextStart = `${addCivilDays(startParts.date, dayDelta)}T${startTimeSec}`;
  const nextEnd = `${addCivilDays(endParts.date || startParts.date, dayDelta)}T${endTimeSec}`;

  return {
    changed: true,
    dayDelta,
    start: nextStart,
    end: nextEnd,
    timezone: bounds.timezone,
    previousStart: bounds.start,
    previousEnd: bounds.end,
    previousTimezone: bounds.timezone,
  };
}

/** Computes a timed event's exact duration in minutes (minimum `MIN_EVENT_DURATION_MINUTES`). */
export function resolveTimedEventDurationMinutes(
  item: ProjectedEventItem,
  displayTimeZone: string,
): number {
  const startMs = wallClockToInstant(item.start, displayTimeZone);
  const endMs = wallClockToInstant(item.end, displayTimeZone);
  if (!Number.isNaN(startMs) && !Number.isNaN(endMs) && endMs > startMs) {
    return Math.max(MIN_EVENT_DURATION_MINUTES, Math.round((endMs - startMs) / 60_000));
  }
  const startH = Number(item.start.slice(11, 13)) || 0;
  const startM = Number(item.start.slice(14, 16)) || 0;
  const endH = Number(item.end.slice(11, 13)) || 0;
  const endM = Number(item.end.slice(14, 16)) || 0;
  const diff = endH * 60 + endM - (startH * 60 + startM);
  return Math.max(MIN_EVENT_DURATION_MINUTES, diff > 0 ? diff : 60);
}

export interface DayVerticalLayout {
  readonly y: number;
  readonly height: number;
}

export interface ResolveStackedWeekDropDayInput {
  readonly days: readonly string[];
  readonly originDay: string;
  readonly translationY: number;
  readonly dayLayouts?: Readonly<Record<string, DayVerticalLayout>>;
  readonly defaultDayHeight?: number;
}

/**
 * Resolves the target civil date during a vertical day-to-day drag in portrait
 * `CalendarWeekStackedView`, using measured section bounds when available and a clean
 * fallback height estimate otherwise.
 */
export function resolveStackedWeekDropDay({
  days,
  originDay,
  translationY,
  dayLayouts,
  defaultDayHeight = 84,
}: ResolveStackedWeekDropDayInput): string {
  if (days.length === 0) {
    return originDay;
  }
  const originIdx = days.indexOf(originDay);
  const safeOriginIdx = originIdx >= 0 ? originIdx : 0;

  if (dayLayouts && dayLayouts[originDay]) {
    const originLayout = dayLayouts[originDay];
    const targetY = originLayout.y + originLayout.height / 2 + translationY;
    for (const day of days) {
      const layout = dayLayouts[day];
      if (layout && targetY >= layout.y && targetY <= layout.y + layout.height) {
        return day;
      }
    }
    const firstDay = days[0]!;
    const firstLayout = dayLayouts[firstDay];
    if (firstLayout && targetY < firstLayout.y) {
      return firstDay;
    }
    return days[days.length - 1] ?? originDay;
  }

  const stepHeight = defaultDayHeight > 0 ? defaultDayHeight : 84;
  const deltaDays = Math.round(translationY / stepHeight);
  const targetIdx = clamp(safeOriginIdx + deltaDays, 0, days.length - 1);
  return days[targetIdx] ?? originDay;
}

export interface ResolveMonthGridDropDateInput {
  readonly weeks: readonly (readonly MonthDayCell[])[];
  readonly originDate: string;
  readonly translationX: number;
  readonly translationY: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
}

/**
 * Resolves the target civil date during a 2D day-to-day drag across `CalendarMonthView`.
 */
export function resolveMonthGridDropDate({
  weeks,
  originDate,
  translationX,
  translationY,
  cellWidth,
  cellHeight,
}: ResolveMonthGridDropDateInput): string {
  if (weeks.length === 0) {
    return originDate;
  }
  let originRow = -1;
  let originCol = -1;
  for (let r = 0; r < weeks.length; r += 1) {
    const row = weeks[r]!;
    for (let c = 0; c < row.length; c += 1) {
      if (row[c]?.date === originDate) {
        originRow = r;
        originCol = c;
        break;
      }
    }
    if (originRow >= 0) break;
  }
  if (originRow < 0 || originCol < 0) {
    return originDate;
  }

  const safeW = cellWidth > 0 ? cellWidth : 52;
  const safeH = cellHeight > 0 ? cellHeight : 84;
  const colDelta = Math.round(translationX / safeW);
  const rowDelta = Math.round(translationY / safeH);
  const targetRow = clamp(originRow + rowDelta, 0, weeks.length - 1);
  const rowCells = weeks[targetRow] ?? [];
  const targetCol = clamp(originCol + colDelta, 0, Math.max(0, rowCells.length - 1));
  return rowCells[targetCol]?.date ?? originDate;
}

export interface ComputeTaskSnoozeTargetInput {
  readonly item: ProjectedTaskItem;
  readonly targetDate: string;
  /** Minutes from midnight when dropped into a timed slot; omit for day-to-day drags. */
  readonly targetStartMinutes?: number | null;
  /** True when explicitly dropped into the All-day strip to clear `due_time`. */
  readonly clearDueTime?: boolean;
}

export interface TaskSnoozeTarget {
  readonly changed: boolean;
  readonly dueDate: string;
  /** `HH:MM` to set time, `""` to clear existing time, or `undefined` to preserve existing time. */
  readonly dueTime?: string;
}

/**
 * Computes the `POST /api/v1/tasks/{id}/snooze` target for dragging a `Tasks calendar` chip
 * to another day or time slot (without touching recurrence or `scheduled_due_date`).
 */
export function computeTaskSnoozeTarget({
  item,
  targetDate,
  targetStartMinutes,
  clearDueTime = false,
}: ComputeTaskSnoozeTargetInput): TaskSnoozeTarget {
  const prevDate = item.task.due_date ?? item.firstDay;
  const prevTime = item.task.due_time?.trim() ?? '';

  if (!isValidCivilDate(targetDate)) {
    return { changed: false, dueDate: prevDate, dueTime: undefined };
  }

  if (clearDueTime) {
    const changed = targetDate !== prevDate || prevTime !== '';
    return {
      changed,
      dueDate: targetDate,
      dueTime: prevTime !== '' ? '' : undefined,
    };
  }

  if (targetStartMinutes !== undefined && targetStartMinutes !== null) {
    const nextTime = formatMinutesHHMM(
      clamp(snapMinutesToIncrement(targetStartMinutes, CALENDAR_DRAG_SNAP_MINUTES), 0, DAY_END_MINUTES - 15),
    );
    const changed = targetDate !== prevDate || nextTime !== prevTime;
    return {
      changed,
      dueDate: targetDate,
      dueTime: nextTime,
    };
  }

  return {
    changed: targetDate !== prevDate,
    dueDate: targetDate,
    dueTime: undefined,
  };
}

/**
 * Computes the exact Undo payload for reverting a snoozed `Tasks calendar` chip back to
 * its original `due_date` and `due_time` (passing `""` to clear time if it was date-only).
 */
export function buildTaskSnoozeUndoTarget(item: ProjectedTaskItem): {
  readonly dueDate: string;
  readonly dueTime: string;
} {
  return {
    dueDate: item.task.due_date ?? item.firstDay,
    dueTime: item.task.due_time?.trim() ?? '',
  };
}
