// Preset and custom future times worked out in the User's time zone
// preference, shared by Snooze and Scheduled Send.
//
// Later today is three hours from now, rounded up to the next full hour. It is
// offered until 6 PM, so it never lands after 9 PM; later in the evening the
// menu says so and the User picks Tomorrow or a custom time. Tomorrow is 9 AM
// on the next day and Next week is 9 AM on the next Monday. When a
// daylight-saving change repeats an hour the earlier one is used, and a time
// the change skips moves forward by the length of the gap.

import { isValidCivilDate } from '../lib/civil-date';
import {
  formatTime,
  formatWeekdayDate,
  resolveTimeZone,
  toStrictWallClock,
  type DateTimePrefsInput,
} from '../lib/date-time';

export type TimePresetID = 'later_today' | 'tomorrow' | 'next_week';

export interface TimePreset {
  id: TimePresetID;
  label: string;
  /** The resolved instant, or null when the choice is not offered now. */
  at: Date | null;
  /** Why the choice is not offered, when it is not. */
  note?: string;
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const LATER_TODAY_LAST_HOUR = 21;
const MORNING_HOUR = 9;

interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 for Sunday through 6 for Saturday. */
  weekday: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      weekday: 'short',
    });
    formatters.set(zone, f);
  }
  return f;
}

const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** The wall-clock time an instant shows in zone. */
function wallTime(instant: number, zone: string): WallTime {
  const parts: Record<string, string> = {};
  for (const p of formatter(zone).formatToParts(new Date(instant))) parts[p.type] = p.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: weekdays.indexOf(parts.weekday ?? ''),
  };
}

/** How far zone's wall clock is ahead of UTC at instant, in milliseconds. */
function offsetAt(instant: number, zone: string): number {
  const w = wallTime(instant, zone);
  const asUTC = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return asUTC - (instant - (instant % 1000));
}

/**
 * The instant a wall-clock time in zone names. A repeated time gives the
 * earlier instant and a skipped time moves forward by the gap, as
 * Temporal's "compatible" disambiguation does. The offsets are read 36
 * hours either side, so zones up to 14 hours from UTC see both sides of a
 * clock change.
 */
export function zonedInstant(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  zone: string,
  second = 0,
): Date {
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  const before = offsetAt(wall - 36 * HOUR, zone);
  const after = offsetAt(wall + 36 * HOUR, zone);
  const fits = [before, after]
    .map((offset) => wall - offset)
    .filter((t) => wall - offsetAt(t, zone) === t)
    .sort((a, b) => a - b);
  return new Date(fits[0] ?? wall - before);
}

/** The calendar day offset by days from w, as wall-clock parts. */
function addDays(w: WallTime, days: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(w.year, w.month - 1, w.day) + days * DAY);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

export function timePresets(now: Date, zone: string): TimePreset[] {
  const today = wallTime(now.getTime(), zone);

  // Later today: three hours on, rounded up to the hour on the zone's clock.
  const later = wallTime(now.getTime() + 3 * HOUR, zone);
  const roundUp = later.minute > 0 || later.second > 0 ? 1 : 0;
  const laterDay = addDays(later, 0);
  let laterToday: Date | null = null;
  if (later.day === today.day && later.hour + roundUp <= LATER_TODAY_LAST_HOUR) {
    laterToday = zonedInstant(laterDay.year, laterDay.month, laterDay.day, later.hour + roundUp, 0, zone);
  }

  const tomorrow = addDays(today, 1);
  // Days until the next Monday: 1 to 7, so on a Monday it is the Monday after.
  const toMonday = ((8 - today.weekday) % 7) || 7;
  const monday = addDays(today, toMonday);

  return [
    {
      id: 'later_today',
      label: 'Later today',
      at: laterToday,
      note: laterToday ? undefined : 'Not offered after 6 PM',
    },
    {
      id: 'tomorrow',
      label: 'Tomorrow',
      at: zonedInstant(tomorrow.year, tomorrow.month, tomorrow.day, MORNING_HOUR, 0, zone),
    },
    {
      id: 'next_week',
      label: 'Next week',
      at: zonedInstant(monday.year, monday.month, monday.day, MORNING_HOUR, 0, zone),
    },
  ];
}

const wallValuePattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

/** The instant a wall-clock value ("2026-12-24T08:15" or "2026-12-24T08:15:30") names in zone, or null. */
export function customZonedTime(value: string, zone: string): Date | null {
  const m = wallValuePattern.exec(value.trim());
  if (!m) return null;
  const datePart = `${m[1]}-${m[2]}-${m[3]}`;
  if (!isValidCivilDate(datePart)) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = m[6] ? Number(m[6]) : 0;
  if (hour > 23 || minute > 59 || second > 59) return null;
  return zonedInstant(year, month, day, hour, minute, zone, second);
}

/** Combines civil date ("YYYY-MM-DD") and canonical clock time ("HH:MM" or "HH:MM:SS") in zone, or null. */
export function customZonedDateTime(date: string, time: string, zone: string): Date | null {
  const trimmedDate = date.trim();
  const trimmedTime = time.trim();
  if (!trimmedDate || !trimmedTime) return null;
  return customZonedTime(`${trimmedDate}T${trimmedTime}`, zone);
}

/** An instant as a wall-clock value ("YYYY-MM-DDTHH:MM") on zone's wall clock. */
export function wallClockValue(instant: Date, zone: string): string {
  return toStrictWallClock(instant, zone).slice(0, 16);
}

/** Splits an instant into civil date ("YYYY-MM-DD") and wall-clock time ("HH:MM") in zone. */
export function wallClockParts(instant: Date, zone: string): { date: string; time: string } {
  const wall = wallClockValue(instant, zone);
  return {
    date: wall.slice(0, 10),
    time: wall.slice(11, 16),
  };
}

/** The zone mail scheduling and snooze times use: the User's preference, else the browser's. */
export function userTimeZone(preference: string | undefined): string {
  return resolveTimeZone(preference);
}

/** A future time for display, such as "Mon, Dec 7, 9:00 AM", in zone. */
export function formatScheduledTime(instant: Date, zone?: string, prefs?: DateTimePrefsInput): string {
  const effectivePrefs: DateTimePrefsInput = zone ? { ...prefs, timezone: zone } : (prefs ?? {});
  const datePart = formatWeekdayDate(instant, effectivePrefs, { weekday: 'short', month: 'short' });
  const timePart = formatTime(instant, effectivePrefs);
  if (!datePart) return timePart;
  return timePart ? `${datePart}, ${timePart}` : datePart;
}
