import type { components } from '../api/schema';
import { addDays, createCalendarClock, type CalendarEvent } from './dates';
import { nextWholeHourRange } from './quick-time';

type EventDocument = components['schemas']['CalendarEventDocument'];
type EventTimes = Pick<CalendarEvent, 'start' | 'end'> & Pick<EventDocument, 'wall_start' | 'wall_end' | 'timezone' | 'end_timezone'>;
export type GridTimeChange = { kind: 'move'; start: string; newDay?: boolean } | { kind: 'resize'; end: string };
export type GridCreateTime = { start: string; end?: string };
export type EventTimingValidationError = { field: 'start' | 'end'; message: string };
export type RememberedTimedClock = {
  /** Clock portion (`HH:MM:SS`) of Start remembered before toggling All day on. */
  startTime: string;
  /** Clock portion (`HH:MM:SS`) of End remembered before toggling All day on, or `''` if End was empty. */
  endTime: string;
  /** True when timed End was midnight (`00:00:00`) on a day after Start (so exclusive all-day End matched End's date). */
  endsAtNextMidnight?: boolean;
};

const hours = 3_600_000;
const dayMs = 24 * hours;
const dateRe = /^(\d{4})-(\d{2})-(\d{2})$/;
const wallRe = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;
const timeError = 'That time is skipped or repeats because of a clock change. Choose another time or use the event editor.';

function parseCivilDateUTC(value: string): number | undefined {
  const match = dateRe.exec(value);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return undefined;
  }
  return date.getTime();
}

function parseWallDateTimeUTC(value: string): number | undefined {
  const match = wallRe.exec(value);
  if (!match) return undefined;
  const dayStart = parseCivilDateUTC(`${match[1]}-${match[2]}-${match[3]}`);
  if (dayStart === undefined) return undefined;
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  return dayStart + ((hour * 60 + minute) * 60 + second) * 1000;
}

function formatWallDateTimeUTC(ms: number): string | undefined {
  const date = new Date(ms);
  const year = date.getUTCFullYear();
  if (!Number.isFinite(year) || year < 1 || year > 9999) return undefined;
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${pad(year, 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

/**
 * Returns the positive duration of a valid Start/End pair (in civil days for
 * all-day events, or milliseconds for timed events), or `undefined` when either
 * endpoint is missing, invalid, or End is at/before Start.
 */
export function validEventDuration(start: string, end: string, allDay: boolean): number | undefined {
  if (!start || !end) return undefined;
  if (allDay) {
    const startMs = parseCivilDateUTC(start);
    const endMs = parseCivilDateUTC(end);
    if (startMs === undefined || endMs === undefined) return undefined;
    const days = Math.round((endMs - startMs) / dayMs);
    return days > 0 ? days : undefined;
  }
  const startMs = parseWallDateTimeUTC(start);
  const endMs = parseWallDateTimeUTC(end);
  if (startMs === undefined || endMs === undefined) return undefined;
  const diff = endMs - startMs;
  return diff > 0 ? diff : undefined;
}

/**
 * Shifts `prevEnd` by the event's current duration when `Start` changes so
 * `End` moves with `Start` and never ends up before `Start`.
 *
 * - Keeps empty `prevEnd` empty (no explicit end).
 * - Leaves `prevEnd` unchanged when `nextStart` is empty or partial/invalid.
 * - Uses civil-day arithmetic for all-day events (DST-safe).
 * - Uses wall-clock arithmetic for timed events.
 * - Falls back to `preservedDuration` when `prevStart` was temporarily cleared
 *   while typing, or to 1 day / 1 hour when `prevEnd` was manually placed at or
 *   before `prevStart`.
 */
export function shiftEndForStartChange(
  prevStart: string,
  prevEnd: string,
  nextStart: string,
  allDay: boolean,
  preservedDuration?: number,
): string {
  if (!prevEnd) return '';
  if (allDay) {
    if (parseCivilDateUTC(nextStart) === undefined) return prevEnd;
    const prevStartMs = parseCivilDateUTC(prevStart);
    const prevEndMs = parseCivilDateUTC(prevEnd);
    let days: number;
    if (prevStartMs !== undefined && prevEndMs !== undefined) {
      const diff = Math.round((prevEndMs - prevStartMs) / dayMs);
      days = diff > 0 ? diff : 1;
    } else if (preservedDuration !== undefined && preservedDuration > 0) {
      days = Math.round(preservedDuration);
    } else {
      days = 1;
    }
    return addDays(nextStart, days);
  }
  const nextStartMs = parseWallDateTimeUTC(nextStart);
  if (nextStartMs === undefined) return prevEnd;
  const prevStartMs = parseWallDateTimeUTC(prevStart);
  const prevEndMs = parseWallDateTimeUTC(prevEnd);
  let durationMs: number;
  if (prevStartMs !== undefined && prevEndMs !== undefined) {
    const diff = prevEndMs - prevStartMs;
    durationMs = diff > 0 ? diff : hours;
  } else if (preservedDuration !== undefined && preservedDuration > 0) {
    durationMs = preservedDuration;
  } else {
    durationMs = hours;
  }
  return formatWallDateTimeUTC(nextStartMs + durationMs) ?? prevEnd;
}

/** Converts an exclusive API all-day end date (`2027-03-17`) to the inclusive UI end date (`2027-03-16`). */
export function allDayEndToInclusive(exclusiveEnd: string): string {
  if (!exclusiveEnd || parseCivilDateUTC(exclusiveEnd) === undefined) return '';
  return addDays(exclusiveEnd, -1);
}

/** Converts an inclusive UI all-day end date (`2027-03-16`) to the exclusive API end date (`2027-03-17`). */
export function allDayEndToExclusive(inclusiveEnd: string): string {
  if (!inclusiveEnd || parseCivilDateUTC(inclusiveEnd) === undefined) return '';
  return addDays(inclusiveEnd, 1);
}

function extractWallClockTime(wall: string): string {
  const match = wallRe.exec(wall);
  if (!match) return '';
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  if (hour > 23 || minute > 59 || second > 59) return '';
  return `${match[4]}:${match[5]}:${match[6] ?? '00'}`;
}

/**
 * Switches an EventDialog draft between timed and all-day modes (with exclusive
 * API all-day End dates). Remembers prior timed Start/End clock times across an
 * All day round-trip and guarantees unchecking All day never produces `End < Start`.
 */
export function toggleEventAllDay(
  current: { start: string; end: string; allDay: boolean },
  nextAllDay: boolean,
  remembered?: RememberedTimedClock,
): { start: string; end: string; allDay: boolean; remembered?: RememberedTimedClock } {
  const startDay = current.start.slice(0, 10);
  const endDay = current.end.slice(0, 10);
  const validStartDay = parseCivilDateUTC(startDay) !== undefined ? startDay : '';
  const validEndDay = parseCivilDateUTC(endDay) !== undefined ? endDay : '';

  if (nextAllDay) {
    const startClock = !current.allDay ? extractWallClockTime(current.start) : '';
    const endClock = !current.allDay ? extractWallClockTime(current.end) : '';
    const endsAtNextMidnight = Boolean(
      !current.allDay && validStartDay && validEndDay && validEndDay > validStartDay && endClock === '00:00:00',
    );
    const nextRemembered: RememberedTimedClock | undefined = !current.allDay
      ? {
          startTime: startClock || remembered?.startTime || '09:00:00',
          endTime: validEndDay ? (endClock || remembered?.endTime || '10:00:00') : '',
          endsAtNextMidnight,
        }
      : remembered;
    let nextEnd = '';
    if (validEndDay) {
      if (endsAtNextMidnight) {
        nextEnd = validEndDay;
      } else if (validStartDay && validEndDay < validStartDay) {
        nextEnd = addDays(validStartDay, 1);
      } else {
        nextEnd = addDays(validEndDay, 1);
      }
    }
    return {
      start: validStartDay,
      end: nextEnd,
      allDay: true,
      remembered: nextRemembered,
    };
  }

  if (!validStartDay) {
    return { start: '', end: '', allDay: false, remembered };
  }

  const startTime = remembered?.startTime || '09:00:00';
  const nextStart = `${validStartDay}T${startTime}`;

  if (!validEndDay) {
    return { start: nextStart, end: '', allDay: false, remembered };
  }

  // Exclusive all-day End -> inclusive last day, clamped to >= startDay so End never precedes Start.
  const inclusiveEndDay = validEndDay > validStartDay ? addDays(validEndDay, -1) : validStartDay;

  let nextEnd: string;
  if (remembered?.endsAtNextMidnight && remembered.endTime === '00:00:00') {
    nextEnd = `${addDays(inclusiveEndDay, 1)}T00:00:00`;
  } else {
    const endTime = remembered?.endTime || '10:00:00';
    const candidate = `${inclusiveEndDay}T${endTime}`;
    nextEnd = validEventDuration(nextStart, candidate, false) !== undefined
      ? candidate
      : shiftEndForStartChange('', '2000-01-01T01:00:00', nextStart, false, hours);
  }

  return {
    start: nextStart,
    end: nextEnd,
    allDay: false,
    remembered,
  };
}

/** Validates EventDialog Start/End ordering client-side before submission. */
export function validateEventDraftTiming(draft: {
  start: string;
  end: string;
  allDay: boolean;
}): EventTimingValidationError | undefined {
  const start = draft.start.trim();
  const end = draft.end.trim();
  if (!start || (draft.allDay ? parseCivilDateUTC(start) === undefined : parseWallDateTimeUTC(start) === undefined)) {
    return {
      field: 'start',
      message: draft.allDay ? 'Choose a start date.' : 'Choose a start date and time.',
    };
  }
  if (!end) return undefined;
  if (validEventDuration(start, end, draft.allDay) === undefined) {
    return {
      field: 'end',
      message: draft.allDay
        ? 'End date must be on or after the start date.'
        : 'End must be after start.',
    };
  }
  return undefined;
}

/**
 * Seeds Start and End for desktop `+ New event` and `c` using `nextWholeHourRange`:
 * uses today when today is in the visible period, or anchors the next whole hour
 * and 1-hour duration to `viewedDate` when browsing another period.
 */
export function desktopNewEventRange(
  instant: Date,
  wallClock: (at: Date) => string,
  viewedDate: string,
  visibleDays: readonly string[],
  today: string,
): GridCreateTime {
  const range = nextWholeHourRange(instant, wallClock);
  if (visibleDays.includes(today) || parseCivilDateUTC(viewedDate) === undefined) {
    return range;
  }
  const start = `${viewedDate}${range.start.slice(10)}`;
  return {
    start,
    end: shiftEndForStartChange(range.start, range.end, start, false),
  };
}

function wallValue(value: string) {
  return new Date(value + 'Z').getTime();
}

function toWall(value: number) {
  return new Date(value).toISOString().slice(0, 19);
}

// A drag selects a wall time in the grid's zone. The editor API accepts wall
// times in the event's own zone, so check both mappings before writing.
function wallInstant(wall: string, clock: ReturnType<typeof createCalendarClock>) {
  const value = wallValue(wall);
  const offsets = new Set([-36, 0, 36].map((hour) => {
    const nearby = value + hour * hours;
    return wallValue(clock.wallClock(new Date(nearby))) - nearby;
  }));
  const instants = [...offsets].map((offset) => value - offset)
    .filter((instant) => clock.wallClock(new Date(instant)) === wall);
  if (instants.length !== 1) throw new Error(timeError);
  return instants[0]!;
}

function timeInSourceZone(instant: number, zone: string | undefined, previous: string, previousWall: string) {
  if (!zone) throw new Error('Use the event editor to change this event’s time.');
  let clock;
  try {
    clock = createCalendarClock(zone);
  } catch {
    throw new Error('Use the event editor to change this event’s time.');
  }
  if (clock.wallClock(new Date(previous)) !== previousWall) {
    throw new Error('The event uses a different time zone definition. Use the event editor to change its time.');
  }
  const wall = clock.wallClock(new Date(instant));
  wallInstant(wall, clock);
  return wall;
}

export function gridTimingPatch(event: EventTimes, change: GridTimeChange, viewZone: string, series?: EventTimes) {
  const zoned = event.start.endsWith('Z');
  const gridInstant = (wall: string) => zoned ? wallInstant(wall, createCalendarClock(viewZone)) : wallValue(wall);
  const startAt = zoned ? Date.parse(event.start) : wallValue(event.start);
  const endAt = zoned ? Date.parse(event.end) : wallValue(event.end);
  const sourceStart = (at: number) => zoned ? timeInSourceZone(at, event.timezone, event.start, event.wall_start) : toWall(at);
  const sourceEnd = (at: number) => !zoned ? toWall(at) : event.wall_end
    ? timeInSourceZone(at, event.end_timezone, event.end, event.wall_end) : sourceStart(at);

  if (change.kind === 'resize') {
    const at = gridInstant(change.end);
    if (at <= startAt) throw new Error('The end must be after the start.');
    if (!series) return { end: sourceEnd(at) };
    // Apply the selected duration at the master start, keeping its own zone.
    const masterStart = Date.parse(series.start.endsWith('Z') ? series.start : series.start + 'Z');
    const masterEnd = masterStart + at - startAt;
    return { end: series.start.endsWith('Z')
      ? series.wall_end ? timeInSourceZone(masterEnd, series.end_timezone, series.end, series.wall_end)
        : timeInSourceZone(masterEnd, series.timezone, series.start, series.wall_start)
      : toWall(masterEnd) };
  }

  const at = gridInstant(change.start);
  const start = sourceStart(at);
  const end = event.wall_end ? sourceEnd(at + endAt - startAt) : undefined;
  if (!series) return { start, end };
  // This API scope addresses the master, whose date is usually different
  // from the selected occurrence. Apply the change to its wall time.
  const shift = wallValue(start) - wallValue(event.wall_start);
  const newStart = toWall(wallValue(series.wall_start) + shift);
  const newEnd = series.wall_end ? toWall(wallValue(series.wall_end) + shift) : undefined;
  if (series.timezone) wallInstant(newStart, createCalendarClock(series.timezone));
  if (newEnd && series.end_timezone) wallInstant(newEnd, createCalendarClock(series.end_timezone));
  return { start: newStart, end: newEnd };
}
