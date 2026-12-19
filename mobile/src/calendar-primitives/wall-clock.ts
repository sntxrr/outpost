import { instantToWallClock, isValidTimeZone, normalizeTimeZone, wallClockToInstant } from './timezone';
import type {
  CalendarDateFormat,
  CalendarDateTimePreferences,
  CalendarPreferencesLike,
  CalendarTimeFormat,
  CalendarWeekStart,
  CivilDateParts,
  ClockTimeParts,
  WallDateTimeParts,
  WeekdayMeta,
} from './types';

export const DEFAULT_CALENDAR_DATE_TIME_PREFS: Readonly<CalendarDateTimePreferences> = Object.freeze({
  timezone: '',
  timeFormat: '12h',
  weekStart: 'sunday',
  dateFormat: 'auto',
});

export const ALL_WEEKDAYS: readonly WeekdayMeta[] = Object.freeze([
  { code: 'SU', index: 0, long: 'Sunday', short: 'Sun', narrow: 'S' },
  { code: 'MO', index: 1, long: 'Monday', short: 'Mon', narrow: 'M' },
  { code: 'TU', index: 2, long: 'Tuesday', short: 'Tue', narrow: 'T' },
  { code: 'WE', index: 3, long: 'Wednesday', short: 'Wed', narrow: 'W' },
  { code: 'TH', index: 4, long: 'Thursday', short: 'Thu', narrow: 'T' },
  { code: 'FR', index: 5, long: 'Friday', short: 'Fri', narrow: 'F' },
  { code: 'SA', index: 6, long: 'Saturday', short: 'Sat', narrow: 'S' },
]);

const CIVIL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const FLOATING_WALL_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
const CLOCK_24_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;
const CLOCK_12_RE = /^(\d{1,2})(?::(\d{2})(?::(\d{2}))?)?\s*(am|pm)$/i;
const SLASH_DATE_RE = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_FORMATTER_CACHE = 128;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = `${locale ?? ''}|${JSON.stringify(options)}`;
  let cached = formatterCache.get(key);
  if (!cached) {
    if (formatterCache.size >= MAX_FORMATTER_CACHE) {
      const oldest = formatterCache.keys().next().value;
      if (oldest !== undefined) formatterCache.delete(oldest);
    }
    cached = new Intl.DateTimeFormat(locale, options);
    formatterCache.set(key, cached);
  }
  return cached;
}

function normalizeSpaces(text: string): string {
  return text.replace(/[\u2009\u202f\u00a0]/g, ' ');
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad4(n: number): string {
  return String(n).padStart(4, '0');
}

export function parseTimeFormat(value: unknown): CalendarTimeFormat {
  return value === '24h' ? '24h' : '12h';
}

export function parseWeekStart(value: unknown): CalendarWeekStart {
  return value === 'monday' ? 'monday' : 'sunday';
}

export function parseDateFormat(value: unknown): CalendarDateFormat {
  return value === 'mdy' || value === 'dmy' || value === 'ymd' || value === 'auto'
    ? value
    : 'auto';
}

/** Extracts normalized `CalendarDateTimePreferences` from server `/api/v1/me/preferences`. */
export function calendarDateTimePrefsFromServer(
  prefs?: CalendarPreferencesLike | null,
): CalendarDateTimePreferences {
  if (!prefs) {
    return { ...DEFAULT_CALENDAR_DATE_TIME_PREFS };
  }
  return {
    timezone: typeof prefs.calendar_timezone === 'string' ? prefs.calendar_timezone : '',
    timeFormat: parseTimeFormat(prefs.calendar_time_format),
    weekStart: parseWeekStart(prefs.calendar_week_start),
    dateFormat: parseDateFormat(prefs.date_format),
  };
}

function resolvePrefs(
  prefs?: Partial<CalendarDateTimePreferences>,
): CalendarDateTimePreferences & { readonly effectiveTimezone: string } {
  const timeFormat =
    prefs?.timeFormat !== undefined
      ? parseTimeFormat(prefs.timeFormat)
      : DEFAULT_CALENDAR_DATE_TIME_PREFS.timeFormat;
  const weekStart =
    prefs?.weekStart !== undefined
      ? parseWeekStart(prefs.weekStart)
      : DEFAULT_CALENDAR_DATE_TIME_PREFS.weekStart;
  const dateFormat =
    prefs?.dateFormat !== undefined
      ? parseDateFormat(prefs.dateFormat)
      : DEFAULT_CALENDAR_DATE_TIME_PREFS.dateFormat;
  const timezone = prefs?.timezone ?? '';
  return {
    timezone,
    effectiveTimezone: normalizeTimeZone(timezone),
    timeFormat,
    weekStart,
    dateFormat,
    locale: prefs?.locale,
  };
}

/** Parses a strict civil date string (`YYYY-MM-DD`) and verifies calendar validity (e.g. leap years). */
export function parseCivilDate(value: string): CivilDateParts | null {
  const match = CIVIL_DATE_RE.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

/** Formats civil date parts as `YYYY-MM-DD`. */
export function formatCivilDateKey(year: number, month: number, day: number): string {
  return `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
}

/** Type guard returning true when `value` is a valid civil date (`YYYY-MM-DD`). */
export function isValidCivilDate(value: unknown): value is string {
  return typeof value === 'string' && parseCivilDate(value) !== null;
}

function civilDateToUtc(value: string): Date | null {
  const parts = parseCivilDate(value);
  if (!parts) return null;
  const date = new Date(0);
  date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
  return date;
}

function utcDateToCivilKey(date: Date): string {
  const year = date.getUTCFullYear();
  if (year < 1) return '0001-01-01';
  if (year > 9999) return '9999-12-31';
  return formatCivilDateKey(year, date.getUTCMonth() + 1, date.getUTCDate());
}

/** Adds `days` civil days to a `YYYY-MM-DD` date (DST-safe). */
export function addCivilDays(date: string, days: number): string {
  const utc = civilDateToUtc(date);
  if (!utc) return '';
  utc.setUTCDate(utc.getUTCDate() + Math.trunc(days));
  return utcDateToCivilKey(utc);
}

/** Adds `months` civil months to a `YYYY-MM-DD` date, clamping to target month's last day. */
export function addCivilMonths(date: string, months: number): string {
  const utc = civilDateToUtc(date);
  if (!utc) return '';
  const day = utc.getUTCDate();
  utc.setUTCDate(1);
  utc.setUTCMonth(utc.getUTCMonth() + Math.trunc(months));
  const lastOfMonth = new Date(utc);
  lastOfMonth.setUTCMonth(lastOfMonth.getUTCMonth() + 1, 0);
  utc.setUTCDate(Math.min(day, lastOfMonth.getUTCDate()));
  return utcDateToCivilKey(utc);
}

/** Returns signed civil-day difference `end - start`, or `null` if either date is invalid. */
export function diffCivilDays(start: string, end: string): number | null {
  const startUtc = civilDateToUtc(start);
  const endUtc = civilDateToUtc(end);
  if (!startUtc || !endUtc) return null;
  return Math.round((endUtc.getTime() - startUtc.getTime()) / DAY_MS);
}

/** Returns `0` (Sunday) .. `6` (Saturday) for a civil date, or `-1` if invalid. */
export function weekdayOfCivilDate(date: string): number {
  const utc = civilDateToUtc(date);
  return utc ? utc.getUTCDay() : -1;
}

/** Returns the first civil day of the week containing `date` under `weekStart`. */
export function firstOfWeek(date: string, weekStart: CalendarWeekStart): string {
  const dow = weekdayOfCivilDate(date);
  if (dow < 0) return '';
  const offset = (dow + (weekStart === 'monday' ? 6 : 0)) % 7;
  return addCivilDays(date, -offset);
}

/** Returns the 7 weekdays ordered according to `calendar_week_start` (`sunday` or `monday`). */
export function getOrderedWeekdays(weekStart: CalendarWeekStart): readonly WeekdayMeta[] {
  if (weekStart === 'monday') {
    return [...ALL_WEEKDAYS.slice(1), ALL_WEEKDAYS[0]!];
  }
  return ALL_WEEKDAYS;
}

/** Returns the full 7-day grid rows covering the month of `date` under `weekStart`. */
export function monthGridDays(date: string, weekStart: CalendarWeekStart): string[] {
  const parts = parseCivilDate(date);
  if (!parts) return [];
  const firstOfMonth = formatCivilDateKey(parts.year, parts.month, 1);
  const lastOfMonthUtc = new Date(0);
  lastOfMonthUtc.setUTCFullYear(parts.year, parts.month, 0);
  const lastOfMonth = utcDateToCivilKey(lastOfMonthUtc);

  const gridStart = firstOfWeek(firstOfMonth, weekStart);
  const gridEnd = addCivilDays(firstOfWeek(lastOfMonth, weekStart), 6);
  const days: string[] = [];
  for (let current = gridStart; current && current <= gridEnd; ) {
    days.push(current);
    if (current === gridEnd) break;
    current = addCivilDays(current, 1);
  }
  return days;
}

/** Parses a floating wall-clock date-time string (`YYYY-MM-DDTHH:MM[:SS]`). */
export function parseWallDateTime(value: string): WallDateTimeParts | null {
  const match = FLOATING_WALL_RE.exec(value.trim());
  if (!match) return null;
  const dateParts = parseCivilDate(`${match[1]}-${match[2]}-${match[3]}`);
  if (!dateParts) return null;
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  if (hour > 23 || minute > 59 || second > 59) return null;
  return { ...dateParts, hour, minute, second };
}

/** Formats wall-clock parts as canonical `YYYY-MM-DDTHH:MM:SS`. */
export function formatWallDateTime(parts: WallDateTimeParts): string {
  return `${formatCivilDateKey(parts.year, parts.month, parts.day)}T${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)}`;
}

/** Splits an all-day or timed wall-clock string into `{ date, time }`. */
export function splitWallDateTime(value: string): { readonly date: string; readonly time: string } {
  const trimmed = value.trim();
  const datePart = trimmed.slice(0, 10);
  const date = isValidCivilDate(datePart) ? datePart : '';
  if (trimmed.length <= 10 || (trimmed[10] !== 'T' && trimmed[10] !== ' ')) {
    return { date, time: '' };
  }
  const clock = parseClockTime(trimmed.slice(11));
  if (!clock) {
    return { date, time: '' };
  }
  const time =
    clock.second > 0
      ? `${pad2(clock.hour)}:${pad2(clock.minute)}:${pad2(clock.second)}`
      : `${pad2(clock.hour)}:${pad2(clock.minute)}`;
  return { date, time };
}

/** Parses a 24h (`14:30`, `09:05:15`) or 12h (`2:30 PM`, `12:00 AM`, `9am`) clock string. */
export function parseClockTime(value: string): ClockTimeParts | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  const match12 = CLOCK_12_RE.exec(trimmed);
  if (match12) {
    const rawHour = Number(match12[1]);
    const minute = match12[2] ? Number(match12[2]) : 0;
    const second = match12[3] ? Number(match12[3]) : 0;
    const period = match12[4]!.toLowerCase();
    if (rawHour < 1 || rawHour > 12 || minute > 59 || second > 59) {
      return null;
    }
    let hour = rawHour % 12;
    if (period === 'pm') {
      hour += 12;
    }
    return { hour, minute, second };
  }

  const match24 = CLOCK_24_RE.exec(trimmed);
  if (match24) {
    const hour = Number(match24[1]);
    const minute = Number(match24[2]);
    const second = match24[3] ? Number(match24[3]) : 0;
    if (hour > 23 || minute > 59 || second > 59) {
      return null;
    }
    return { hour, minute, second };
  }

  return null;
}

/**
 * Combines a civil date (`YYYY-MM-DD`) and clock time (`HH:MM`, `HH:MM:SS`, `24:00`, or 12h text)
 * into a canonical wall-clock string (`YYYY-MM-DDTHH:MM:SS`). `24:00` rolls to next day `00:00:00`.
 */
export function combineWallDateTime(
  date: string,
  time: string,
  fallbackTime = '09:00',
): string {
  if (!isValidCivilDate(date)) return '';
  const trimmedTime = time.trim();
  if (trimmedTime === '24:00' || trimmedTime === '24:00:00') {
    const nextDay = addCivilDays(date, 1);
    return nextDay ? `${nextDay}T00:00:00` : '';
  }
  const parsed = parseClockTime(trimmedTime) ?? parseClockTime(fallbackTime);
  if (!parsed) return '';
  return `${date}T${pad2(parsed.hour)}:${pad2(parsed.minute)}:${pad2(parsed.second)}`;
}

/**
 * Parses a user-entered date string according to `date_format` (`mdy`, `dmy`, `ymd`, `auto`).
 * Always accepts canonical ISO `YYYY-MM-DD`.
 */
export function parseUserDateInput(
  raw: string,
  dateFormat: CalendarDateFormat = 'auto',
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (isValidCivilDate(trimmed)) {
    return trimmed;
  }
  const slash = SLASH_DATE_RE.exec(trimmed);
  if (!slash) return null;
  const a = Number(slash[1]);
  const b = Number(slash[2]);
  const year = Number(slash[3]);
  const month = dateFormat === 'dmy' ? b : a;
  const day = dateFormat === 'dmy' ? a : b;
  const candidate = formatCivilDateKey(year, month, day);
  return isValidCivilDate(candidate) ? candidate : null;
}

type ResolvedInput = {
  readonly date: Date;
  readonly timeZone: string;
  readonly year: string;
  readonly month: string;
  readonly day: string;
  readonly dayNumeric: string;
  readonly hour: string;
  readonly minute: string;
  readonly second: string;
};

function resolveDateInput(
  input: Date | string,
  effectiveTimezone: string,
): ResolvedInput | null {
  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) return null;
    const wall = instantToWallClock(input, effectiveTimezone);
    const parts = parseWallDateTime(wall);
    if (!parts) return null;
    return {
      date: input,
      timeZone: effectiveTimezone,
      year: pad4(parts.year),
      month: pad2(parts.month),
      day: pad2(parts.day),
      dayNumeric: String(parts.day),
      hour: pad2(parts.hour),
      minute: pad2(parts.minute),
      second: pad2(parts.second),
    };
  }

  const trimmed = input.trim();
  if (!trimmed) return null;

  const civil = parseCivilDate(trimmed);
  if (civil) {
    const utc = new Date(0);
    utc.setUTCFullYear(civil.year, civil.month - 1, civil.day);
    return {
      date: utc,
      timeZone: 'UTC',
      year: pad4(civil.year),
      month: pad2(civil.month),
      day: pad2(civil.day),
      dayNumeric: String(civil.day),
      hour: '00',
      minute: '00',
      second: '00',
    };
  }

  const wall = parseWallDateTime(trimmed);
  if (wall) {
    const utc = new Date(0);
    utc.setUTCFullYear(wall.year, wall.month - 1, wall.day);
    utc.setUTCHours(wall.hour, wall.minute, wall.second, 0);
    return {
      date: utc,
      timeZone: 'UTC',
      year: pad4(wall.year),
      month: pad2(wall.month),
      day: pad2(wall.day),
      dayNumeric: String(wall.day),
      hour: pad2(wall.hour),
      minute: pad2(wall.minute),
      second: pad2(wall.second),
    };
  }

  const instant = new Date(trimmed);
  if (Number.isNaN(instant.getTime())) return null;
  return resolveDateInput(instant, effectiveTimezone);
}

export type WallDateStyle = 'numeric' | 'short' | 'medium' | 'long' | 'full' | 'weekday';

/**
 * Formats a civil date, floating wall-clock string, or UTC instant respecting
 * `date_format` (`auto`, `mdy`, `dmy`, `ymd`) and timezone.
 */
export function formatWallDate(
  input: Date | string,
  prefs?: Partial<CalendarDateTimePreferences>,
  style: WallDateStyle = 'medium',
): string {
  const resolved = resolvePrefs(prefs);
  const parsed = resolveDateInput(input, resolved.effectiveTimezone);
  if (!parsed) return '';

  const monthName = (monthStyle: 'short' | 'long') =>
    getFormatter(resolved.locale, { month: monthStyle, timeZone: parsed.timeZone }).format(
      parsed.date,
    );
  const weekdayName = (weekdayStyle: 'long' | 'short') =>
    getFormatter(resolved.locale, { weekday: weekdayStyle, timeZone: parsed.timeZone }).format(
      parsed.date,
    );

  if (style === 'numeric') {
    if (resolved.dateFormat === 'auto') {
      return normalizeSpaces(
        getFormatter(resolved.locale, {
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          timeZone: parsed.timeZone,
        }).format(parsed.date),
      );
    }
    if (resolved.dateFormat === 'mdy') return `${parsed.month}/${parsed.day}/${parsed.year}`;
    if (resolved.dateFormat === 'dmy') return `${parsed.day}/${parsed.month}/${parsed.year}`;
    return `${parsed.year}-${parsed.month}-${parsed.day}`;
  }

  if (style === 'short' || style === 'medium') {
    const includeYear = style === 'medium';
    if (resolved.dateFormat === 'auto') {
      return normalizeSpaces(
        getFormatter(resolved.locale, {
          month: 'short',
          day: 'numeric',
          ...(includeYear ? { year: 'numeric' } : {}),
          timeZone: parsed.timeZone,
        }).format(parsed.date),
      );
    }
    if (resolved.dateFormat === 'ymd') {
      return `${parsed.year}-${parsed.month}-${parsed.day}`;
    }
    const month = monthName('short');
    if (resolved.dateFormat === 'dmy') {
      return includeYear
        ? `${parsed.dayNumeric} ${month} ${parsed.year}`
        : `${parsed.dayNumeric} ${month}`;
    }
    return includeYear
      ? `${month} ${parsed.dayNumeric}, ${parsed.year}`
      : `${month} ${parsed.dayNumeric}`;
  }

  if (style === 'long') {
    if (resolved.dateFormat === 'auto') {
      return normalizeSpaces(
        getFormatter(resolved.locale, {
          month: 'long',
          day: 'numeric',
          year: 'numeric',
          timeZone: parsed.timeZone,
        }).format(parsed.date),
      );
    }
    if (resolved.dateFormat === 'ymd') {
      return `${parsed.year}-${parsed.month}-${parsed.day}`;
    }
    const month = monthName('long');
    if (resolved.dateFormat === 'dmy') {
      return `${parsed.dayNumeric} ${month} ${parsed.year}`;
    }
    return `${month} ${parsed.dayNumeric}, ${parsed.year}`;
  }

  if (style === 'weekday') {
    if (resolved.dateFormat === 'auto') {
      return normalizeSpaces(
        getFormatter(resolved.locale, {
          weekday: 'long',
          month: 'long',
          day: 'numeric',
          timeZone: parsed.timeZone,
        }).format(parsed.date),
      );
    }
    const wd = weekdayName('long');
    if (resolved.dateFormat === 'ymd') {
      return `${wd}, ${parsed.year}-${parsed.month}-${parsed.day}`;
    }
    const month = monthName('long');
    if (resolved.dateFormat === 'dmy') {
      return `${wd}, ${parsed.dayNumeric} ${month}`;
    }
    return `${wd}, ${month} ${parsed.dayNumeric}`;
  }

  // 'full'
  if (resolved.dateFormat === 'auto') {
    return normalizeSpaces(
      getFormatter(resolved.locale, {
        dateStyle: 'full',
        timeZone: parsed.timeZone,
      }).format(parsed.date),
    );
  }
  const wd = weekdayName('long');
  return `${wd}, ${formatWallDate(input, resolved, 'long')}`;
}

/**
 * Formats a floating wall-clock time or UTC instant in `12h` (`"2:30 PM"`) or
 * `24h` (`"14:30"`) format respecting `calendar_time_format` and timezone.
 */
export function formatWallTime(
  input: Date | string,
  prefs?: Partial<CalendarDateTimePreferences>,
  options?: { readonly seconds?: boolean },
): string {
  const resolved = resolvePrefs(prefs);
  const parsed = resolveDateInput(input, resolved.effectiveTimezone);
  if (!parsed) return '';
  const is24h = resolved.timeFormat === '24h';
  return normalizeSpaces(
    getFormatter(resolved.locale, {
      hour: is24h ? '2-digit' : 'numeric',
      minute: '2-digit',
      ...(options?.seconds ? { second: '2-digit' } : {}),
      hourCycle: is24h ? 'h23' : 'h12',
      timeZone: parsed.timeZone,
    }).format(parsed.date),
  );
}

/** Formats combined date + time respecting `date_format`, `calendar_time_format`, and timezone. */
export function formatWallDateTimeLabel(
  input: Date | string,
  prefs?: Partial<CalendarDateTimePreferences>,
  options?: { readonly dateStyle?: 'numeric' | 'short' | 'medium' | 'long'; readonly seconds?: boolean },
): string {
  const datePart = formatWallDate(input, prefs, options?.dateStyle ?? 'medium');
  if (!datePart) return '';
  const timePart = formatWallTime(input, prefs, { seconds: options?.seconds });
  return timePart ? `${datePart}, ${timePart}` : datePart;
}

export interface FormattedEventRange {
  readonly dateLabel: string;
  readonly timeLabel: string;
  readonly summary: string;
}

/**
 * Formats an event or invitation time range, properly converting exclusive
 * all-day end dates to inclusive display bounds and honoring `date_format` and
 * `calendar_time_format`.
 */
export function formatEventRange(
  start: string,
  end: string,
  options: {
    readonly allDay: boolean;
    readonly timezone?: string;
    readonly prefs?: Partial<CalendarDateTimePreferences>;
  },
): FormattedEventRange {
  const effectivePrefs: Partial<CalendarDateTimePreferences> = {
    ...options.prefs,
    ...(options.timezone ? { timezone: options.timezone } : {}),
  };

  if (options.allDay) {
    const startDay = start.slice(0, 10);
    const endDay = end ? end.slice(0, 10) : '';
    const inclusiveLast = endDay && isValidCivilDate(endDay) ? allDayExclusiveEndToInclusive(endDay) : startDay;
    const startLabel = formatWallDate(startDay, effectivePrefs, 'medium');
    const dateLabel =
      inclusiveLast && inclusiveLast > startDay
        ? `${startLabel} – ${formatWallDate(inclusiveLast, effectivePrefs, 'medium')}`
        : startLabel;
    return {
      dateLabel,
      timeLabel: 'All day',
      summary: dateLabel ? `${dateLabel} · All day` : 'All day',
    };
  }

  const resolved = resolvePrefs(effectivePrefs);
  const startResolved = resolveDateInput(start, resolved.effectiveTimezone);
  if (!startResolved) {
    return { dateLabel: '', timeLabel: '', summary: '' };
  }
  const startDayKey = `${startResolved.year}-${startResolved.month}-${startResolved.day}`;
  const startDate = formatWallDate(start, resolved, 'medium');
  const startTime = formatWallTime(start, resolved);
  if (!end) {
    return {
      dateLabel: startDate,
      timeLabel: startTime,
      summary: `${startDate} · ${startTime}`,
    };
  }

  const endResolved = resolveDateInput(end, resolved.effectiveTimezone);
  if (!endResolved) {
    return {
      dateLabel: startDate,
      timeLabel: startTime,
      summary: `${startDate} · ${startTime}`,
    };
  }

  const endDayKey = `${endResolved.year}-${endResolved.month}-${endResolved.day}`;
  const endDate = formatWallDate(end, resolved, 'medium');
  const endTime = formatWallTime(end, resolved);

  if (startDayKey === endDayKey) {
    const timeLabel = `${startTime} – ${endTime}`;
    return {
      dateLabel: startDate,
      timeLabel,
      summary: `${startDate} · ${timeLabel}`,
    };
  }

  return {
    dateLabel: `${startDate} – ${endDate}`,
    timeLabel: `${startTime} – ${endTime}`,
    summary: `${startDate} ${startTime} – ${endDate} ${endTime}`,
  };
}

/** Converts an exclusive API all-day end date (`2026-06-11`) to the inclusive UI end date (`2026-06-10`). */
export function allDayExclusiveEndToInclusive(exclusiveEnd: string): string {
  if (!isValidCivilDate(exclusiveEnd)) return '';
  return addCivilDays(exclusiveEnd, -1);
}

/** Converts an inclusive UI all-day end date (`2026-06-10`) to the exclusive API end date (`2026-06-11`). */
export function allDayInclusiveEndToExclusive(inclusiveEnd: string): string {
  if (!isValidCivilDate(inclusiveEnd)) return '';
  return addCivilDays(inclusiveEnd, 1);
}

export type AllDayRangeValidationResult =
  | {
      readonly valid: true;
      readonly days: number;
      readonly start: string;
      readonly exclusiveEnd: string;
      readonly inclusiveEnd: string;
    }
  | {
      readonly valid: false;
      readonly error: string;
    };

/**
 * Validates an all-day date range. By default `end` is treated as the exclusive
 * API end date (`end > start`). Pass `{ endInclusive: true }` when validating a
 * user-facing inclusive end date (`end >= start`).
 */
export function validateAllDayRange(
  start: string,
  end: string,
  options?: { readonly endInclusive?: boolean },
): AllDayRangeValidationResult {
  const startTrimmed = start.trim();
  const endTrimmed = end.trim();
  if (!isValidCivilDate(startTrimmed)) {
    return { valid: false, error: 'Choose a valid start date.' };
  }
  if (!isValidCivilDate(endTrimmed)) {
    return { valid: false, error: 'Choose a valid end date.' };
  }

  const exclusiveEnd = options?.endInclusive
    ? allDayInclusiveEndToExclusive(endTrimmed)
    : endTrimmed;
  const inclusiveEnd = options?.endInclusive
    ? endTrimmed
    : allDayExclusiveEndToInclusive(endTrimmed);
  const days = diffCivilDays(startTrimmed, exclusiveEnd);

  if (days === null || days <= 0) {
    return {
      valid: false,
      error: options?.endInclusive
        ? 'The end date must be on or after the start date.'
        : 'The end date must be after the start date.',
    };
  }

  return {
    valid: true,
    days,
    start: startTrimmed,
    exclusiveEnd,
    inclusiveEnd,
  };
}

export type TimedRangeValidationResult =
  | {
      readonly valid: true;
      readonly durationMs: number;
    }
  | {
      readonly valid: false;
      readonly error: string;
    };

/**
 * Validates a timed wall-clock range (`YYYY-MM-DDTHH:MM[:SS]`). When a valid IANA
 * `timezone` is provided, checks actual instant ordering so DST transitions are
 * respected; otherwise checks wall-clock ordering.
 */
export function validateTimedRange(
  start: string,
  end: string,
  timezone?: string,
): TimedRangeValidationResult {
  const parsedStart = parseWallDateTime(start);
  if (!parsedStart) {
    return { valid: false, error: 'Choose a valid start date and time.' };
  }
  const parsedEnd = parseWallDateTime(end);
  if (!parsedEnd) {
    return { valid: false, error: 'Choose a valid end date and time.' };
  }

  if (timezone && isValidTimeZone(timezone)) {
    const startMs = wallClockToInstant(formatWallDateTime(parsedStart), timezone);
    const endMs = wallClockToInstant(formatWallDateTime(parsedEnd), timezone);
    const durationMs = endMs - startMs;
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      return { valid: false, error: 'The end time must be after the start time.' };
    }
    return { valid: true, durationMs };
  }

  const startMs = Date.UTC(
    parsedStart.year,
    parsedStart.month - 1,
    parsedStart.day,
    parsedStart.hour,
    parsedStart.minute,
    parsedStart.second,
  );
  const endMs = Date.UTC(
    parsedEnd.year,
    parsedEnd.month - 1,
    parsedEnd.day,
    parsedEnd.hour,
    parsedEnd.minute,
    parsedEnd.second,
  );
  const durationMs = endMs - startMs;
  if (durationMs <= 0) {
    return { valid: false, error: 'The end time must be after the start time.' };
  }
  return { valid: true, durationMs };
}

function wallMsUTC(value: string): number | null {
  const parts = parseWallDateTime(value);
  if (!parts) return null;
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

function formatWallMsUTC(ms: number): string | null {
  const date = new Date(ms);
  const year = date.getUTCFullYear();
  if (!Number.isFinite(year) || year < 1 || year > 9999) return null;
  return `${pad4(year)}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}T${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}:${pad2(date.getUTCSeconds())}`;
}

/**
 * Shifts `prevEnd` by the prior event duration when `Start` changes, keeping
 * all-day day counts (DST-safe) or timed wall-clock durations intact.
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
    if (!isValidCivilDate(nextStart)) return prevEnd;
    const prevDiff = diffCivilDays(prevStart, prevEnd);
    const days =
      prevDiff !== null && prevDiff > 0
        ? prevDiff
        : preservedDuration !== undefined && preservedDuration > 0
          ? Math.round(preservedDuration)
          : 1;
    return addCivilDays(nextStart, days) || prevEnd;
  }

  const nextStartMs = wallMsUTC(nextStart);
  if (nextStartMs === null) return prevEnd;
  const prevStartMs = wallMsUTC(prevStart);
  const prevEndMs = wallMsUTC(prevEnd);
  const durationMs =
    prevStartMs !== null && prevEndMs !== null && prevEndMs > prevStartMs
      ? prevEndMs - prevStartMs
      : preservedDuration !== undefined && preservedDuration > 0
        ? preservedDuration
        : HOUR_MS;
  return formatWallMsUTC(nextStartMs + durationMs) ?? prevEnd;
}

export interface RememberedTimedWindow {
  readonly startTime: string;
  readonly endTime: string;
  readonly timezone: string;
  readonly endsAtNextMidnight?: boolean;
}

/**
 * Toggles an event/invite timing window between timed wall-clock mode and
 * all-day (exclusive end) mode, remembering prior clock hours across round-trips.
 */
export function toggleAllDayWindow(
  current: {
    readonly start: string;
    readonly end: string;
    readonly allDay: boolean;
    readonly timezone?: string;
  },
  nextAllDay: boolean,
  defaultTimezone: string,
  remembered?: RememberedTimedWindow | null,
): {
  readonly start: string;
  readonly end: string;
  readonly allDay: boolean;
  readonly timezone: string;
  readonly remembered?: RememberedTimedWindow;
} {
  const zone = normalizeTimeZone(current.timezone || remembered?.timezone, defaultTimezone);
  const startDay = current.start.slice(0, 10);
  const endDay = current.end.slice(0, 10);
  const validStartDay = isValidCivilDate(startDay) ? startDay : '';
  const validEndDay = isValidCivilDate(endDay) ? endDay : '';

  if (nextAllDay) {
    const startParts = !current.allDay ? parseWallDateTime(current.start) : null;
    const endParts = !current.allDay ? parseWallDateTime(current.end) : null;
    const startClock = startParts
      ? `${pad2(startParts.hour)}:${pad2(startParts.minute)}:${pad2(startParts.second)}`
      : remembered?.startTime || '09:00:00';
    const endClock = endParts
      ? `${pad2(endParts.hour)}:${pad2(endParts.minute)}:${pad2(endParts.second)}`
      : remembered?.endTime || '10:00:00';
    const endsAtNextMidnight = Boolean(
      !current.allDay &&
        validStartDay &&
        validEndDay &&
        validEndDay > validStartDay &&
        endClock === '00:00:00',
    );
    const nextRemembered: RememberedTimedWindow = {
      startTime: startClock,
      endTime: endClock,
      timezone: zone,
      endsAtNextMidnight,
    };

    const nextEnd = !validStartDay
      ? ''
      : !validEndDay
        ? addCivilDays(validStartDay, 1)
        : endsAtNextMidnight
          ? validEndDay
          : validEndDay < validStartDay
            ? addCivilDays(validStartDay, 1)
            : addCivilDays(validEndDay, 1);

    return {
      start: validStartDay,
      end: nextEnd,
      allDay: true,
      timezone: '',
      remembered: nextRemembered,
    };
  }

  if (!validStartDay) {
    return {
      start: '',
      end: '',
      allDay: false,
      timezone: zone,
      remembered: remembered ?? undefined,
    };
  }

  const startClock = remembered?.startTime || '09:00:00';
  const nextStart = `${validStartDay}T${startClock}`;
  const inclusiveEndDay =
    validEndDay && validEndDay > validStartDay ? addCivilDays(validEndDay, -1) : validStartDay;

  let nextEnd: string;
  if (remembered?.endsAtNextMidnight && remembered.endTime === '00:00:00') {
    nextEnd = `${addCivilDays(inclusiveEndDay, 1)}T00:00:00`;
  } else {
    const endClock = remembered?.endTime || '10:00:00';
    const candidate = `${inclusiveEndDay}T${endClock}`;
    nextEnd = validateTimedRange(nextStart, candidate).valid
      ? candidate
      : shiftEndForStartChange('', '2000-01-01T01:00:00', nextStart, false, HOUR_MS);
  }

  return {
    start: nextStart,
    end: nextEnd,
    allDay: false,
    timezone: zone,
    remembered: remembered ?? undefined,
  };
}

/** Builds a default 1-hour timed range starting at the next whole hour in `timezone`. */
export function nextWholeHourWallRange(
  now: Date,
  timezone: string,
): { readonly start: string; readonly end: string; readonly timezone: string } {
  const zone = normalizeTimeZone(timezone);
  const currentWall = instantToWallClock(now, zone);
  const parts = parseWallDateTime(currentWall);
  if (!parts) {
    return { start: '', end: '', timezone: zone };
  }
  const baseMs = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, 0, 0) + HOUR_MS;
  const start = formatWallMsUTC(baseMs) ?? currentWall;
  const end = formatWallMsUTC(baseMs + HOUR_MS) ?? start;
  return { start, end, timezone: zone };
}
