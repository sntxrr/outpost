import {
  formatFullDate,
  formatLongDate,
  formatMediumDate,
  formatNumericDate,
  formatShortDate,
  formatWeekdayDate,
  getDateTimePreferences,
  type DateFormat,
  type WeekStart,
} from './date-time';

const CIVIL_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Converts a civil YYYY-MM-DD date string to a UTC midnight Date.
 * UTC is used purely as a calendar arithmetic and formatting reference;
 * it does not assign a civil date to a real-world time zone.
 */
export function civilDate(date: string): Date {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const result = new Date(0);
  result.setUTCFullYear(year, month - 1, day);
  return result;
}

/** Formats a UTC Date as a civil YYYY-MM-DD key, clamped to years 0001..9999. */
export function civilKey(date: Date): string {
  const year = date.getUTCFullYear();
  if (year < 1) return '0001-01-01';
  if (year > 9999) return '9999-12-31';
  return date.toISOString().slice(0, 10);
}

/** True when `value` is a real calendar date formatted as YYYY-MM-DD (years 0001..9999). */
export function isValidCivilDate(value: unknown): value is string {
  return typeof value === 'string' && CIVIL_DATE_PATTERN.test(value) && civilKey(civilDate(value)) === value;
}

/** Adds `days` civil days to a YYYY-MM-DD date. */
export function addDays(date: string, days: number): string {
  const result = civilDate(date);
  result.setUTCDate(result.getUTCDate() + days);
  return civilKey(result);
}

/** Adds `months` civil months to a YYYY-MM-DD date, clamping to the target month's last day. */
export function addMonths(date: string, months: number): string {
  const result = civilDate(date);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const last = new Date(result);
  last.setUTCMonth(last.getUTCMonth() + 1, 0);
  result.setUTCDate(Math.min(day, last.getUTCDate()));
  return civilKey(result);
}

/** Returns the first civil day of the week containing `date` under the given week start. */
export function firstOfWeek(date: string, weekStart: WeekStart): string {
  const weekDay = civilDate(date).getUTCDay();
  return addDays(date, -((weekDay + (weekStart === 'monday' ? 6 : 0)) % 7));
}

/** Returns the complete 7-day rows covering the month of `date` under `weekStart`. */
export function monthDays(date: string, weekStart: WeekStart): string[] {
  const first = date.slice(0, 8) + '01';
  const last = civilDate(first);
  last.setUTCMonth(last.getUTCMonth() + 1, 0);
  const end = addDays(firstOfWeek(civilKey(last), weekStart), 6);
  const days: string[] = [];
  for (let day = firstOfWeek(first, weekStart); day <= end;) {
    days.push(day);
    if (day === end) break;
    day = addDays(day, 1);
  }
  return days;
}

/** ISO-8601 week number (1..53) for a civil YYYY-MM-DD date. */
export function isoWeekNumber(date: string): number {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const target = new Date(Date.UTC(year, month - 1, day));
  const isoDay = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - isoDay);
  const yearStart = Date.UTC(target.getUTCFullYear(), 0, 1);
  return Math.ceil(((target.getTime() - yearStart) / 86_400_000 + 1) / 7);
}

/** Returns the upcoming Monday (always 1..7 days ahead of `date`). */
export function nextMonday(date: string): string {
  if (!isValidCivilDate(date)) return addDays(date, 7);
  const weekday = civilDate(date).getUTCDay();
  const toMonday = ((8 - weekday) % 7) || 7;
  return addDays(date, toMonday);
}

/** True when `date` is a valid civil date within the optional inclusive `[min, max]` bounds. */
export function isDateInRange(date: string, min?: string, max?: string): boolean {
  if (!isValidCivilDate(date)) return false;
  if (min && isValidCivilDate(min) && date < min) return false;
  if (max && isValidCivilDate(max) && date > max) return false;
  return true;
}

/** Formats a civil YYYY-MM-DD date respecting `dateFormat` (or the user's saved `date_format`). */
export function formatDate(date: string, options: Intl.DateTimeFormatOptions, dateFormat?: DateFormat): string {
  const resolvedFormat = dateFormat ?? getDateTimePreferences().dateFormat;
  if (resolvedFormat === 'auto') {
    return new Intl.DateTimeFormat(undefined, { ...options, timeZone: 'UTC' }).format(civilDate(date));
  }
  const prefs = { dateFormat: resolvedFormat };
  if (options.dateStyle === 'full') return formatFullDate(date, prefs);
  if (options.dateStyle === 'long') return formatLongDate(date, prefs);
  if (options.dateStyle === 'medium') return formatMediumDate(date, prefs);
  if (options.dateStyle === 'short') return formatNumericDate(date, prefs);
  if (options.day && options.month) {
    if (options.weekday && options.year) {
      return formatFullDate(date, prefs, { weekday: options.weekday === 'short' ? 'short' : 'long' });
    }
    if (options.weekday) {
      return formatWeekdayDate(date, prefs, {
        weekday: options.weekday === 'short' ? 'short' : 'long',
        month: options.month === 'short' ? 'short' : 'long',
      });
    }
    if (options.year) {
      if (options.month === 'long') return formatLongDate(date, prefs);
      if (options.month === 'short') return formatShortDate(date, prefs, { includeYear: true });
      return formatNumericDate(date, prefs);
    }
    return formatShortDate(date, prefs, { includeYear: false });
  }
  return new Intl.DateTimeFormat(undefined, { ...options, timeZone: 'UTC' }).format(civilDate(date));
}
