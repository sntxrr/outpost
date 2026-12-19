import type {
  CalendarDateFormat,
  RecurrenceFrequency,
  RecurrenceMonthlyBy,
  RecurrenceRule,
  RecurrenceWeekday,
} from './types';
import {
  ALL_WEEKDAYS,
  formatWallDate,
  isValidCivilDate,
  parseCivilDate,
  weekdayOfCivilDate,
} from './wall-clock';

export const RECURRENCE_FREQUENCIES: readonly RecurrenceRule['frequency'][] = Object.freeze([
  'none',
  'daily',
  'weekly',
  'monthly',
  'yearly',
]);

export const RECURRENCE_WORKWEEK: readonly RecurrenceWeekday[] = Object.freeze([
  'MO',
  'TU',
  'WE',
  'TH',
  'FR',
]);

const VALID_FREQUENCIES = new Set<string>(RECURRENCE_FREQUENCIES);
const VALID_WEEKDAYS = new Set<string>(ALL_WEEKDAYS.map((day) => day.code));
const WEEKDAY_SHORT_BY_CODE: Readonly<Record<string, string>> = Object.fromEntries(
  ALL_WEEKDAYS.map((day) => [day.code, day.short]),
);
const WEEKDAY_BY_INDEX: readonly RecurrenceWeekday[] = ALL_WEEKDAYS.map((day) => day.code);
const UNIT_SINGULAR: Readonly<Record<RecurrenceFrequency, string>> = {
  daily: 'day',
  weekly: 'week',
  monthly: 'month',
  yearly: 'year',
};
const UNIT_PLURAL: Readonly<Record<RecurrenceFrequency, string>> = {
  daily: 'days',
  weekly: 'weeks',
  monthly: 'months',
  yearly: 'years',
};
const ORDINAL_BYDAY_RE = /^(-?[1-5])(SU|MO|TU|WE|TH|FR|SA)$/;
const COMPACT_DATE_RE = /^(\d{4})(\d{2})(\d{2})(?:T\d{6}Z?)?$/;
const MAX_INTERVAL = 999;
const MAX_COUNT = 10000;

/** Returns the RFC 5545 two-letter weekday code (`SU..SA`) for a civil date or wall-clock start string. */
export function weekdayCodeForDate(start: string): RecurrenceWeekday | null {
  const datePart = start.trim().slice(0, 10);
  const dow = weekdayOfCivilDate(datePart);
  if (dow < 0) return null;
  return WEEKDAY_BY_INDEX[dow] ?? null;
}

function weekdayOrdinal(dateStr: string): number {
  const parts = parseCivilDate(dateStr);
  if (!parts) return 1;
  return Math.floor((parts.day - 1) / 7) + 1;
}

/**
 * Normalizes a `RecurrenceRule` to Outpost's canonical `/api/v1` shape:
 * - `'none'` strips all extra fields.
 * - `interval === 1` is omitted.
 * - `weekdays` are kept only for `daily`/`weekly`, deduplicated and uppercased.
 * - `monthly_by` is kept only for `monthly`.
 * - `count` takes precedence over `until` if both were inadvertently supplied.
 */
export function normalizeRecurrenceRule(rule?: RecurrenceRule | null): RecurrenceRule {
  if (!rule || rule.frequency === 'none' || !VALID_FREQUENCIES.has(rule.frequency)) {
    return { frequency: 'none' };
  }
  const frequency = rule.frequency as RecurrenceFrequency;
  const normalized: RecurrenceRule = { frequency };

  if (typeof rule.interval === 'number' && Number.isInteger(rule.interval) && rule.interval > 1) {
    normalized.interval = Math.min(MAX_INTERVAL, rule.interval);
  }

  if ((frequency === 'daily' || frequency === 'weekly') && Array.isArray(rule.weekdays)) {
    const seen = new Set<string>();
    const cleanDays: RecurrenceWeekday[] = [];
    for (const rawDay of rule.weekdays) {
      const upper = typeof rawDay === 'string' ? rawDay.trim().toUpperCase() : '';
      if (VALID_WEEKDAYS.has(upper) && !seen.has(upper)) {
        seen.add(upper);
        cleanDays.push(upper as RecurrenceWeekday);
      }
    }
    if (cleanDays.length > 0) {
      normalized.weekdays = cleanDays;
    }
  }

  if (frequency === 'monthly' && (rule.monthly_by === 'date' || rule.monthly_by === 'weekday')) {
    normalized.monthly_by = rule.monthly_by;
  }

  if (typeof rule.count === 'number' && Number.isInteger(rule.count) && rule.count > 0) {
    normalized.count = Math.min(MAX_COUNT, rule.count);
  } else if (typeof rule.until === 'string' && isValidCivilDate(rule.until.trim())) {
    normalized.until = rule.until.trim();
  }

  return normalized;
}

export type RecurrenceValidationResult =
  | { readonly valid: true }
  | { readonly valid: false; readonly error: string };

/**
 * Validates a `RecurrenceRule` against Outpost's `/api/v1` server constraints
 * (`internal/calendar/recurrence_rule.go`).
 */
export function validateRecurrenceRule(
  rule: RecurrenceRule | null | undefined,
  start?: string,
): RecurrenceValidationResult {
  if (!rule) {
    return { valid: true };
  }
  if (typeof rule.frequency !== 'string' || !VALID_FREQUENCIES.has(rule.frequency)) {
    return { valid: false, error: 'Choose a valid repeat frequency.' };
  }
  if (rule.frequency === 'none') {
    const hasExtras =
      (rule.interval !== undefined && rule.interval !== 0) ||
      (rule.weekdays !== undefined && rule.weekdays !== null && rule.weekdays.length > 0) ||
      Boolean(rule.monthly_by) ||
      (rule.count !== undefined && rule.count !== 0) ||
      Boolean(rule.until);
    return hasExtras
      ? { valid: false, error: 'Non-repeating rules cannot include repeat options.' }
      : { valid: true };
  }

  if (rule.interval !== undefined) {
    if (!Number.isInteger(rule.interval) || rule.interval < 1 || rule.interval > MAX_INTERVAL) {
      return { valid: false, error: 'Repeat interval must be between 1 and 999.' };
    }
  }

  const hasCount = rule.count !== undefined && rule.count !== 0;
  const hasUntil = Boolean(rule.until && rule.until.trim() !== '');
  if (rule.count !== undefined) {
    if (!Number.isInteger(rule.count) || rule.count < 1 || rule.count > MAX_COUNT) {
      return { valid: false, error: 'Occurrence count must be between 1 and 10,000.' };
    }
  }
  if (hasCount && hasUntil) {
    return { valid: false, error: 'Choose either an end date or an occurrence count, not both.' };
  }

  if (rule.weekdays && rule.weekdays.length > 0) {
    if (rule.frequency !== 'daily' && rule.frequency !== 'weekly') {
      return { valid: false, error: 'Weekdays can only be set for daily or weekly repeats.' };
    }
    const seen = new Set<string>();
    for (const day of rule.weekdays) {
      if (!VALID_WEEKDAYS.has(day) || seen.has(day)) {
        return { valid: false, error: 'Enter valid, unique weekday codes.' };
      }
      seen.add(day);
    }
    if (start) {
      const startWeekday = weekdayCodeForDate(start);
      if (startWeekday && !seen.has(startWeekday)) {
        return {
          valid: false,
          error: 'Choose a start on a selected repeat weekday or include the start weekday.',
        };
      }
    }
  }

  if (rule.monthly_by !== undefined) {
    if (
      rule.frequency !== 'monthly' ||
      (rule.monthly_by !== 'date' && rule.monthly_by !== 'weekday')
    ) {
      return { valid: false, error: 'Monthly repeat mode is only valid for monthly rules.' };
    }
  }

  if (hasUntil) {
    const until = rule.until!.trim();
    if (!isValidCivilDate(until)) {
      return { valid: false, error: 'Enter a valid repeat end date (YYYY-MM-DD).' };
    }
    const startDate = start ? start.trim().slice(0, 10) : '';
    if (startDate && isValidCivilDate(startDate) && until < startDate) {
      return { valid: false, error: 'Last repeat date must be on or after the start date.' };
    }
  }

  return { valid: true };
}

/**
 * Serializes a `RecurrenceRule` to Outpost's `/api/v1` API payload.
 * Returns `undefined` for `{ frequency: 'none' }` unless `{ includeNone: true }` is passed.
 */
export function serializeRecurrenceRuleToApi(
  rule?: RecurrenceRule | null,
  options?: { readonly includeNone?: boolean },
): RecurrenceRule | undefined {
  const normalized = normalizeRecurrenceRule(rule);
  if (normalized.frequency === 'none') {
    return options?.includeNone ? { frequency: 'none' } : undefined;
  }
  return normalized;
}

/**
 * Defensively parses and validates an unknown `/api/v1` JSON value into a typed `RecurrenceRule`.
 * Returns `null` when invalid or malformed.
 */
export function parseApiRecurrenceRule(raw: unknown): RecurrenceRule | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.frequency !== 'string' || !VALID_FREQUENCIES.has(candidate.frequency)) {
    return null;
  }

  const rule: RecurrenceRule = {
    frequency: candidate.frequency as RecurrenceRule['frequency'],
  };
  if (candidate.interval !== undefined) {
    if (typeof candidate.interval !== 'number') return null;
    rule.interval = candidate.interval;
  }
  if (candidate.weekdays !== undefined && candidate.weekdays !== null) {
    if (
      !Array.isArray(candidate.weekdays) ||
      !candidate.weekdays.every((day) => typeof day === 'string')
    ) {
      return null;
    }
    rule.weekdays = candidate.weekdays as string[];
  }
  if (candidate.monthly_by !== undefined) {
    if (candidate.monthly_by !== 'date' && candidate.monthly_by !== 'weekday') return null;
    rule.monthly_by = candidate.monthly_by as RecurrenceMonthlyBy;
  }
  if (candidate.count !== undefined) {
    if (typeof candidate.count !== 'number') return null;
    rule.count = candidate.count;
  }
  if (candidate.until !== undefined) {
    if (typeof candidate.until !== 'string') return null;
    rule.until = candidate.until;
  }

  const validation = validateRecurrenceRule(rule);
  if (!validation.valid) {
    return null;
  }
  return normalizeRecurrenceRule(rule);
}

/**
 * Serializes a `RecurrenceRule` to an RFC 5545 `RRULE` value string
 * (without the leading `RRULE:` property name). Returns `""` for `'none'`.
 */
export function serializeRecurrenceRuleToRRule(
  rule: RecurrenceRule | null | undefined,
  start?: string,
): string {
  const normalized = normalizeRecurrenceRule(rule);
  if (normalized.frequency === 'none') {
    return '';
  }

  const parts: string[] = [`FREQ=${normalized.frequency.toUpperCase()}`];
  if (normalized.interval && normalized.interval > 1) {
    parts.push(`INTERVAL=${normalized.interval}`);
  }
  if (normalized.weekdays && normalized.weekdays.length > 0) {
    parts.push(`BYDAY=${normalized.weekdays.join(',')}`);
  }
  if (normalized.frequency === 'monthly' && normalized.monthly_by === 'weekday') {
    const startDate = start ? start.trim().slice(0, 10) : '';
    const code = start ? weekdayCodeForDate(start) : null;
    if (startDate && isValidCivilDate(startDate) && code) {
      parts.push(`BYDAY=${weekdayOrdinal(startDate)}${code}`);
    } else {
      parts.push('BYDAY=1MO');
    }
  }
  if (normalized.count && normalized.count > 0) {
    parts.push(`COUNT=${normalized.count}`);
  } else if (normalized.until) {
    parts.push(`UNTIL=${normalized.until.replace(/-/g, '')}`);
  }

  return parts.join(';');
}

/**
 * Parses an RFC 5545 `RRULE` string (with or without leading `RRULE:`) into an
 * Outpost `/api/v1` `RecurrenceRule`. Returns `null` for unsupported advanced
 * RRULE directives (e.g. `BYSETPOS`, `HOURLY`, malformed syntax).
 */
export function parseRRuleToRecurrenceRule(raw: string): RecurrenceRule | null {
  const stripped = raw.trim().replace(/^RRULE:/i, '').replace(/;+$/, '');
  if (!stripped) {
    return { frequency: 'none' };
  }

  const parts = new Map<string, string>();
  for (const segment of stripped.split(';')) {
    const eqIndex = segment.indexOf('=');
    if (eqIndex <= 0) return null;
    const key = segment.slice(0, eqIndex).trim().toUpperCase();
    const val = segment.slice(eqIndex + 1).trim().toUpperCase();
    if (!key || !val || parts.has(key)) {
      return null;
    }
    parts.set(key, val);
  }

  const allowedKeys = new Set(['FREQ', 'INTERVAL', 'BYDAY', 'COUNT', 'UNTIL']);
  for (const key of parts.keys()) {
    if (!allowedKeys.has(key)) {
      return null;
    }
  }

  const rawFreq = parts.get('FREQ')?.toLowerCase();
  if (
    rawFreq !== 'daily' &&
    rawFreq !== 'weekly' &&
    rawFreq !== 'monthly' &&
    rawFreq !== 'yearly'
  ) {
    return null;
  }

  const rule: RecurrenceRule = { frequency: rawFreq };

  const rawInterval = parts.get('INTERVAL');
  if (rawInterval !== undefined) {
    if (!/^\d+$/.test(rawInterval)) return null;
    const interval = Number(rawInterval);
    if (interval < 1 || interval > MAX_INTERVAL) return null;
    if (interval > 1) rule.interval = interval;
  }

  const rawByDay = parts.get('BYDAY');
  if (rawByDay !== undefined) {
    if (rawFreq === 'monthly') {
      if (!ORDINAL_BYDAY_RE.test(rawByDay)) return null;
      rule.monthly_by = 'weekday';
    } else if (rawFreq === 'daily' || rawFreq === 'weekly') {
      const days = rawByDay.split(',');
      const seen = new Set<string>();
      for (const day of days) {
        if (!VALID_WEEKDAYS.has(day) || seen.has(day)) return null;
        seen.add(day);
      }
      rule.weekdays = days;
    } else {
      return null;
    }
  }

  const rawCount = parts.get('COUNT');
  const rawUntil = parts.get('UNTIL');
  if (rawCount !== undefined && rawUntil !== undefined) {
    return null;
  }

  if (rawCount !== undefined) {
    if (!/^\d+$/.test(rawCount)) return null;
    const count = Number(rawCount);
    if (count < 1 || count > MAX_COUNT) return null;
    rule.count = count;
  }

  if (rawUntil !== undefined) {
    const match = COMPACT_DATE_RE.exec(rawUntil);
    if (!match) return null;
    const iso = `${match[1]}-${match[2]}-${match[3]}`;
    if (!isValidCivilDate(iso)) return null;
    rule.until = iso;
  }

  return normalizeRecurrenceRule(rule);
}

/**
 * Formats a human-readable recurrence summary matching Outpost's `/api/v1`
 * recurrence contract (`internal/calendar/recurrence_rule.go`).
 */
export function formatRecurrenceSummary(
  rule: RecurrenceRule | null | undefined,
  options?: {
    readonly dateFormat?: CalendarDateFormat;
    readonly locale?: string;
  },
): string {
  const normalized = normalizeRecurrenceRule(rule);
  if (normalized.frequency === 'none') {
    return 'Does not repeat';
  }
  const freq = normalized.frequency as RecurrenceFrequency;
  const interval = normalized.interval ?? 1;
  let label =
    interval > 1 ? `Every ${interval} ${UNIT_PLURAL[freq]}` : `Every ${UNIT_SINGULAR[freq]}`;

  if (normalized.weekdays && normalized.weekdays.length > 0) {
    const names = normalized.weekdays.map((code) => WEEKDAY_SHORT_BY_CODE[code] ?? code);
    label += ` on ${names.join(', ')}`;
  }

  if (freq === 'monthly') {
    label +=
      normalized.monthly_by === 'weekday'
        ? ' on the same ordinal weekday'
        : ' on the same date';
  }

  if (normalized.count && normalized.count > 0) {
    label +=
      normalized.count === 1
        ? ' · 1 occurrence'
        : ` · ${normalized.count} occurrences`;
  } else if (normalized.until) {
    const untilLabel =
      options?.dateFormat && options.dateFormat !== 'ymd'
        ? formatWallDate(
            normalized.until,
            { dateFormat: options.dateFormat, locale: options.locale },
            'medium',
          )
        : normalized.until;
    label += ` · through ${untilLabel}`;
  }

  return label;
}
