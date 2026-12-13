import { addDays, isValidCivilDate } from '../lib/civil-date';
import {
  clockTimeToMinutes,
  minutesToClockTime,
  normalizeClockTimeValue,
} from '../lib/clock-time';

export interface WallDateTimeParts {
  /** Civil YYYY-MM-DD date, or `''` when unset/invalid. */
  date: string;
  /** Canonical `'HH:MM'` (zero seconds omitted) or `'HH:MM:SS'` (non-zero seconds preserved), or `''`. */
  time: string;
}

/**
 * Splits a Calendar wall-clock string (`YYYY-MM-DD`, `YYYY-MM-DDTHH:MM`, or
 * `YYYY-MM-DDTHH:MM:SS`) into separate `DatePicker` and `TimeCombobox` values.
 * Empty values produce `{ date: '', time: '' }` so empty End fields never show
 * seconds, zero seconds strip to `HH:MM`, and non-zero seconds stay `HH:MM:SS`.
 */
export function splitWallDateTime(value: string): WallDateTimeParts {
  const trimmed = value.trim();
  if (!trimmed) return { date: '', time: '' };
  const datePart = trimmed.slice(0, 10);
  if (!isValidCivilDate(datePart)) return { date: '', time: '' };
  if (trimmed.length === 10) return { date: datePart, time: '' };
  if (trimmed[10] !== 'T') return { date: '', time: '' };
  return {
    date: datePart,
    time: normalizeClockTimeValue(trimmed.slice(11)),
  };
}

/**
 * Combines a civil date (`YYYY-MM-DD`) and a `TimeCombobox` value (`HH:MM`,
 * `HH:MM:SS`, or `'24:00'` when `allowMidnightEnd` is true) into an API
 * wall-clock string (`YYYY-MM-DDTHH:MM:SS`).
 */
export function combineWallDateTime(
  date: string,
  time: string,
  options?: { allowMidnightEnd?: boolean },
): string {
  if (!isValidCivilDate(date)) return '';
  const normalized = normalizeClockTimeValue(time, options);
  if (!normalized) return '';
  if (normalized === '24:00') {
    return `${addDays(date, 1)}T00:00:00`;
  }
  return normalized.length === 5 ? `${date}T${normalized}:00` : `${date}T${normalized}`;
}

/** Updates the date portion of a timed wall-clock Start value, preserving non-zero seconds. */
export function updateTimedStartDate(nextDate: string, currentStart: string): string {
  if (!nextDate || !isValidCivilDate(nextDate)) return '';
  const startParts = splitWallDateTime(currentStart);
  return combineWallDateTime(nextDate, startParts.time || '09:00');
}

/** Updates the time portion of a timed wall-clock Start value, preserving non-zero seconds if entered. */
export function updateTimedStartTime(nextTime: string, currentStart: string, fallbackDate: string): string {
  if (!nextTime) return '';
  const startParts = splitWallDateTime(currentStart);
  return combineWallDateTime(startParts.date || fallbackDate, nextTime);
}

/**
 * Updates the date portion of a timed wall-clock End value.
 * Clearing clears End to `''`; an existing End preserves its non-zero seconds;
 * populating a previously empty End defaults to a clean zero-second clock time.
 */
export function updateTimedEndDate(nextDate: string, currentEnd: string, currentStart: string): string {
  if (!nextDate || !isValidCivilDate(nextDate)) return '';
  const endParts = splitWallDateTime(currentEnd);
  if (endParts.time) {
    return combineWallDateTime(nextDate, endParts.time);
  }
  const startParts = splitWallDateTime(currentStart);
  if (startParts.time) {
    if (startParts.date === nextDate) {
      const startMinutes = clockTimeToMinutes(startParts.time);
      if (startMinutes !== undefined) {
        return combineWallDateTime(
          nextDate,
          startMinutes + 60 >= 1440 ? '23:59' : minutesToClockTime(startMinutes + 60),
        );
      }
    }
    return combineWallDateTime(nextDate, startParts.time.slice(0, 5));
  }
  return combineWallDateTime(nextDate, '10:00');
}

/**
 * Updates the time portion of a timed wall-clock End value.
 * Clearing clears End to `''`; picking a time while End date is empty adopts
 * Start's date (or `fallbackDate`); `'24:00'` advances to `00:00:00` the next day.
 */
export function updateTimedEndTime(
  nextTime: string,
  currentEnd: string,
  currentStart: string,
  fallbackDate: string,
): string {
  if (!nextTime) return '';
  const endParts = splitWallDateTime(currentEnd);
  const startParts = splitWallDateTime(currentStart);
  const baseDate = endParts.date || startParts.date || fallbackDate;
  return combineWallDateTime(baseDate, nextTime, { allowMidnightEnd: true });
}
