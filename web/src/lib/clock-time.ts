import { addDays } from './civil-date';
import { formatClockTime, formatMinutesOfDay, type TimeFormat } from './date-time';

export const DAY_MINUTES = 1440;
export const MAX_CLOCK_MINUTES = 1439;

export interface ClockTimeParts {
  /** 0..23, or 24 only for next-day midnight (`24:00`). */
  hours: number;
  /** 0..59 */
  minutes: number;
  /** 0..59 */
  seconds: number;
}

export interface ParseClockTimeOptions {
  /** Clock format preference used to disambiguate 1..12 shorthand when `referenceMinutes` is given. */
  timeFormat?: TimeFormat;
  /** Reference time in minutes after midnight (e.g. Start time) for context-aware 12h shorthand. */
  referenceMinutes?: number;
  /**
   * Whether `24:00` / next-day midnight (`12:00 AM (+1 day)` / `00:00 (+1 day)`) is allowed.
   * Defaults to `true` for compatibility with `parseClockTime`; pass `false` for Start times and standard 00:00–23:59 fields.
   */
  allowMidnightEnd?: boolean;
}

export interface ClockTimeSuggestion {
  /** Canonical `'HH:MM'` value, or `'24:00'` for next-day midnight end. */
  value: string;
  /** Minutes after midnight (`0..1439`, or `1440` for next-day midnight end). */
  minutes: number;
  /** Display time formatted for the active clock format (e.g. `"2:30 PM"`, `"14:30"`, `"12:00 AM (+1 day)"`). */
  display: string;
  /** Optional duration suffix for end-time options (e.g. `"15 min"`, `"1 hr"`). */
  duration?: string;
  /** True when this option represents next-day midnight (`24:00` / `1440`). */
  nextDay?: boolean;
}

export interface BuildClockTimeOptionsParams {
  format: TimeFormat;
  /** Interval between options in minutes. Defaults to `30`, or `15` when `showDuration` is true. */
  stepMinutes?: 15 | 30;
  /** Inclusive minimum option time in minutes (`0..1439`). */
  minMinutes?: number;
  /** Inclusive maximum option time in minutes (`0..1440`). */
  maxMinutes?: number;
  /** Reference Start time in minutes. When `showDuration` is true, options start after this time with duration labels. */
  referenceMinutes?: number;
  /** Show duration labels (`15 min`, `1 hr`, ...) relative to `referenceMinutes`. */
  showDuration?: boolean;
  /** Include `24:00` labeled as `12:00 AM (+1 day)` / `00:00 (+1 day)` as the final option. */
  allowMidnightEnd?: boolean;
  /** Optional BCP-47 locale override (primarily for deterministic tests). */
  locale?: string;
}

const CANONICAL_TIME_RE = /^(\d{2}):(\d{2})(?::(\d{2}))?$/;
const WALL_SECONDS_RE = /(?:^|T)(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/;
const NEXT_DAY_SUFFIX_RE = /\s*\(\s*\+1\s*day\s*\)\s*$/i;
const SEPARATED_TIME_RE = /^(\d{1,2})[:h.](\d{2})(?::(\d{2}))?\s*(am|pm|a|p)?$/;
const COMPACT_TIME_RE = /^(\d{1,2})(\d{2})?\s*(am|pm|a|p)?$/;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Converts parsed clock-time parts into canonical `'HH:MM'` (or `'HH:MM:SS'` only when seconds > 0, or `'24:00'`). */
export function partsToClockTimeValue(parts: ClockTimeParts): string {
  if (parts.hours === 24 && parts.minutes === 0 && parts.seconds === 0) return '24:00';
  const base = `${pad2(parts.hours)}:${pad2(parts.minutes)}`;
  return parts.seconds > 0 ? `${base}:${pad2(parts.seconds)}` : base;
}

/**
 * Normalizes a canonical `'HH:MM'` / `'HH:MM:SS'` value so zero seconds are omitted
 * (`'09:30:00'` -> `'09:30'`) and non-zero seconds are preserved (`'09:30:15'` -> `'09:30:15'`).
 * Returns `''` when invalid or when `'24:00'` is given without `allowMidnightEnd: true`.
 */
export function normalizeClockTimeValue(
  value: string,
  options?: { allowMidnightEnd?: boolean },
): string {
  const match = CANONICAL_TIME_RE.exec(value.trim());
  if (!match) return '';
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = match[3] ? Number(match[3]) : 0;
  if (minutes > 59 || seconds > 59) return '';
  if (hours === 24) {
    if (minutes === 0 && seconds === 0 && options?.allowMidnightEnd) return '24:00';
    return '';
  }
  if (hours > 23) return '';
  return partsToClockTimeValue({ hours, minutes, seconds });
}

/** True when `value` (canonical `HH:MM[:SS]` or wall-clock `YYYY-MM-DDTHH:MM:SS`) carries non-zero seconds. */
export function hasNonZeroSeconds(value: string): boolean {
  const match = WALL_SECONDS_RE.exec(value.trim());
  if (!match) return false;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (hours > 23 || minutes > 59 || seconds > 59) return false;
  return seconds > 0;
}

/** Converts minutes after midnight (`0..1439`, or `1440` when `allowMidnightEnd` is true) to canonical `'HH:MM'`. */
export function minutesToClockTime(
  minutes: number,
  options?: { allowMidnightEnd?: boolean },
): string {
  if (!Number.isFinite(minutes)) return '';
  const total = Math.trunc(minutes);
  if (total === DAY_MINUTES) return options?.allowMidnightEnd ? '24:00' : '';
  if (total < 0 || total > MAX_CLOCK_MINUTES) return '';
  return `${pad2(Math.floor(total / 60))}:${pad2(total % 60)}`;
}

/** Parses canonical `'HH:MM[:SS]'` (or `'24:00'` when `allowMidnightEnd` is true) into minutes after midnight. */
export function clockTimeToMinutes(
  value: string,
  options?: { allowMidnightEnd?: boolean },
): number | undefined {
  const normalized = normalizeClockTimeValue(value, options);
  if (!normalized) return undefined;
  const hours = Number(normalized.slice(0, 2));
  const minutes = Number(normalized.slice(3, 5));
  return hours * 60 + minutes;
}

/** Parses canonical `'HH:MM[:SS]'` (or `'24:00'` when `allowMidnightEnd` is true) into exact seconds after midnight. */
export function clockTimeToSeconds(
  value: string,
  options?: { allowMidnightEnd?: boolean },
): number | undefined {
  const normalized = normalizeClockTimeValue(value, options);
  if (!normalized) return undefined;
  const hours = Number(normalized.slice(0, 2));
  const minutes = Number(normalized.slice(3, 5));
  const seconds = normalized.length === 8 ? Number(normalized.slice(6, 8)) : 0;
  return hours * 3600 + minutes * 60 + seconds;
}

/**
 * Parses a typed clock time such as `"13:00"`, `"1pm"`, `"1:30 PM"`, `"12:15 a.m."`,
 * `"0930"`, `"9"`, `"14:30:15"`, `"24:00"`, or `"12:00 AM (+1 day)"` into `{ hours, minutes, seconds }`.
 */
export function parseClockTimeParts(
  text: string,
  options?: ParseClockTimeOptions,
): ClockTimeParts | undefined {
  const allowMidnightEnd = options?.allowMidnightEnd ?? true;
  let cleaned = text.trim().toLowerCase().replace(/[\u2009\u202f\u00a0]+/g, ' ');
  if (!cleaned) return undefined;

  let hasNextDayMarker = false;
  if (NEXT_DAY_SUFFIX_RE.test(cleaned)) {
    hasNextDayMarker = true;
    cleaned = cleaned.replace(NEXT_DAY_SUFFIX_RE, '').trim();
    if (!cleaned) return undefined;
  }

  // Normalize dotted meridiems ("a.m." / "p.m.") without stripping decimal points from invalid numbers like "1.5".
  cleaned = cleaned.replace(/([ap])\.m\.?$/i, '$1m');

  const sepMatch = SEPARATED_TIME_RE.exec(cleaned);
  const match = sepMatch ?? COMPACT_TIME_RE.exec(cleaned);
  if (!match) return undefined;

  const rawHours = match[1]!;
  let hours = Number(rawHours);
  const minutes = Number(match[2] ?? 0);
  const seconds = sepMatch && sepMatch[3] !== undefined ? Number(sepMatch[3]) : 0;
  const meridiem = (sepMatch ? sepMatch[4] : match[3])?.[0];

  if (minutes > 59 || seconds > 59) return undefined;

  if (meridiem) {
    if (hours < 1 || hours > 12) return undefined;
    hours = (hours % 12) + (meridiem === 'p' ? 12 : 0);
    if (hasNextDayMarker) {
      if (!allowMidnightEnd || hours !== 0 || minutes !== 0 || seconds !== 0) return undefined;
      return { hours: 24, minutes: 0, seconds: 0 };
    }
    return { hours, minutes, seconds };
  }

  if (hasNextDayMarker) {
    if (!allowMidnightEnd || (hours !== 0 && hours !== 24) || minutes !== 0 || seconds !== 0) {
      return undefined;
    }
    return { hours: 24, minutes: 0, seconds: 0 };
  }

  if (hours === 24) {
    if (!allowMidnightEnd || minutes !== 0 || seconds !== 0) return undefined;
    return { hours: 24, minutes: 0, seconds: 0 };
  }
  if (hours > 24) return undefined;

  // Context-aware 12h shorthand when no meridiem and no leading zero were typed
  // (e.g. "4:30" after Start 2:00 PM -> 4:30 PM).
  const ref = options?.referenceMinutes;
  if (
    ref !== undefined
    && Number.isFinite(ref)
    && options?.timeFormat !== '24h'
    && hours >= 1
    && hours <= 12
    && !rawHours.startsWith('0')
  ) {
    if (hours === 12) {
      const amTotal = minutes; // 00:mm (12:mm AM)
      const pmTotal = 12 * 60 + minutes; // 12:mm (12:mm PM)
      if (ref < 60 && amTotal > ref) {
        hours = 0;
      } else if (ref >= 720 && minutes === 0 && seconds === 0 && allowMidnightEnd && pmTotal <= ref) {
        return { hours: 24, minutes: 0, seconds: 0 };
      } else {
        hours = 12;
      }
    } else {
      const amTotal = hours * 60 + minutes;
      const pmTotal = (hours + 12) * 60 + minutes;
      if (ref >= 720 || (amTotal <= ref && pmTotal > ref)) {
        hours += 12;
      }
    }
  }

  return { hours, minutes, seconds };
}

/**
 * Reads a typed clock time as minutes after midnight (`0..1439`, or `1440` when `allowMidnightEnd !== false`),
 * or `undefined` when it is not a valid clock time.
 */
export function parseClockTime(text: string, options?: ParseClockTimeOptions): number | undefined {
  const parts = parseClockTimeParts(text, options);
  if (!parts) return undefined;
  return parts.hours * 60 + parts.minutes;
}

/**
 * Parses a typed clock time into canonical `'HH:MM'` (or `'HH:MM:SS'` when non-zero seconds were entered,
 * or `'24:00'` when `allowMidnightEnd` is true). Returns `undefined` when invalid.
 */
export function parseClockTimeValue(text: string, options?: ParseClockTimeOptions): string | undefined {
  const parts = parseClockTimeParts(text, options);
  if (!parts) return undefined;
  return partsToClockTimeValue(parts);
}

/** Formats next-day midnight as `"12:00 AM (+1 day)"` (12h) or `"00:00 (+1 day)"` (24h). */
export function formatNextDayMidnight(format: TimeFormat, locale?: string): string {
  return `${formatMinutesOfDay(0, { timeFormat: format, locale })} (+1 day)`;
}

/**
 * Formats a canonical `'HH:MM'`, `'HH:MM:SS'`, or `'24:00'` value for display in `12h` or `24h` mode.
 * Displays seconds only when non-zero, and labels `'24:00'` as `(+1 day)` when `allowMidnightEnd` is enabled.
 */
export function formatClockTimeValue(
  value: string,
  format: TimeFormat,
  options?: { allowMidnightEnd?: boolean; locale?: string },
): string {
  const allowMidnightEnd = options?.allowMidnightEnd ?? false;
  const normalized = normalizeClockTimeValue(value, { allowMidnightEnd });
  if (!normalized) return '';
  if (normalized === '24:00') {
    return formatNextDayMidnight(format, options?.locale);
  }
  const showSeconds = normalized.length === 8;
  return formatClockTime(normalized, { timeFormat: format, locale: options?.locale }, { seconds: showSeconds });
}

/** Formats a positive duration in minutes (e.g. `"15 min"`, `"1 hr"`, `"1 hr 30 min"`). */
export function durationLabel(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} hr ${rest} min` : `${hours} hr`;
}

/** Builds 15- or 30-minute interval options for `TimeCombobox` with optional duration and next-day midnight labels. */
export function buildClockTimeOptions(params: BuildClockTimeOptionsParams): ClockTimeSuggestion[] {
  const {
    format,
    referenceMinutes,
    showDuration = false,
    allowMidnightEnd = false,
    locale,
  } = params;
  const step: 15 | 30 = params.stepMinutes ?? (showDuration ? 15 : 30);
  const maxLimit = Math.min(
    allowMidnightEnd ? DAY_MINUTES : MAX_CLOCK_MINUTES,
    params.maxMinutes ?? (allowMidnightEnd ? DAY_MINUTES : MAX_CLOCK_MINUTES),
  );
  const minLimit = Math.max(0, params.minMinutes ?? 0);

  const options: ClockTimeSuggestion[] = [];
  const hasRef = referenceMinutes !== undefined && Number.isFinite(referenceMinutes);

  if (showDuration && hasRef) {
    const start = Math.trunc(referenceMinutes);
    const floorMin = Math.max(minLimit, start + step);
    let lastAdded = -1;
    for (let m = floorMin; m <= maxLimit; m += step) {
      if (m === DAY_MINUTES) {
        if (!allowMidnightEnd) break;
        options.push({
          value: '24:00',
          minutes: DAY_MINUTES,
          display: formatNextDayMidnight(format, locale),
          duration: durationLabel(DAY_MINUTES - start),
          nextDay: true,
        });
        lastAdded = DAY_MINUTES;
        break;
      }
      options.push({
        value: minutesToClockTime(m),
        minutes: m,
        display: formatMinutesOfDay(m, { timeFormat: format, locale }),
        duration: durationLabel(m - start),
      });
      lastAdded = m;
    }
    // If start was unaligned (e.g. 23:40 with 15m steps), still offer next-day midnight when allowed.
    if (allowMidnightEnd && maxLimit >= DAY_MINUTES && lastAdded < DAY_MINUTES && start < DAY_MINUTES) {
      options.push({
        value: '24:00',
        minutes: DAY_MINUTES,
        display: formatNextDayMidnight(format, locale),
        duration: durationLabel(DAY_MINUTES - start),
        nextDay: true,
      });
    }
    return options;
  }

  const startMin = minLimit === 0 ? 0 : Math.ceil(minLimit / step) * step;
  for (let m = startMin; m <= maxLimit; m += step) {
    if (m === DAY_MINUTES) {
      if (!allowMidnightEnd) break;
      options.push({
        value: '24:00',
        minutes: DAY_MINUTES,
        display: formatNextDayMidnight(format, locale),
        ...(hasRef && DAY_MINUTES > referenceMinutes ? { duration: durationLabel(DAY_MINUTES - Math.trunc(referenceMinutes)) } : {}),
        nextDay: true,
      });
      break;
    }
    options.push({
      value: minutesToClockTime(m),
      minutes: m,
      display: formatMinutesOfDay(m, { timeFormat: format, locale }),
    });
  }
  return options;
}

/** Finds the index of the exact or nearest option to `value` for auto-scrolling the combobox list. */
export function findNearestOptionIndex(
  options: readonly ClockTimeSuggestion[],
  value: string,
  allowMidnightEnd = false,
): number {
  if (options.length === 0 || !value) return -1;
  const targetMinutes = clockTimeToMinutes(value, { allowMidnightEnd });
  if (targetMinutes === undefined) return -1;
  let bestIndex = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let i = 0; i < options.length; i += 1) {
    const opt = options[i]!;
    const dist = Math.abs(opt.minutes - targetMinutes);
    if (dist === 0) return i;
    if (dist < bestDistance) {
      bestDistance = dist;
      bestIndex = i;
    }
  }
  return bestIndex;
}

/** Legacy datalist helper: every half hour of the day. Kept for existing callers until rollout tickets migrate them. */
export function startSuggestions(format: TimeFormat): { value: string; label: string }[] {
  return Array.from({ length: 48 }, (_, index) => ({
    value: formatMinutesOfDay(index * 30, { timeFormat: format }),
    label: '',
  }));
}

/** Legacy datalist helper: every 15 minutes for four hours after `start`, each with its duration label. */
export function endSuggestions(start: number, format: TimeFormat): { value: string; label: string }[] {
  const options: { value: string; label: string }[] = [];
  for (let length = 15; length <= 240 && start + length <= DAY_MINUTES; length += 15) {
    options.push({
      value: formatMinutesOfDay((start + length) % DAY_MINUTES, { timeFormat: format }),
      label: durationLabel(length),
    });
  }
  return options;
}

/** API wall-clock value for a time on a civil day. The end of the day (`1440`) is midnight on the next day. */
export function wallTime(day: string, minutes: number): string {
  if (minutes >= DAY_MINUTES) return `${addDays(day, 1)}T00:00:00`;
  const hh = pad2(Math.floor(minutes / 60));
  const mm = pad2(minutes % 60);
  return `${day}T${hh}:${mm}:00`;
}

/**
 * Returns the next whole hour after `instant` in the user's preferred calendar clock
 * with a 1-hour real duration, skipping nonexistent wall times across spring-forward
 * DST transitions and crossing midnight cleanly.
 */
export function nextWholeHourRange(
  instant: Date,
  wallClock: (at: Date) => string,
): { start: string; end: string } {
  const nowWall = wallClock(instant);
  const minutes = Number(nowWall.slice(14, 16));
  const seconds = Number(nowWall.slice(17, 19));
  const msToNextHour = (60 - minutes) * 60_000 - seconds * 1_000 - instant.getUTCMilliseconds();
  let startMs = instant.getTime() + (msToNextHour > 0 ? msToNextHour : 3_600_000);
  let startWall = wallClock(new Date(startMs));
  // Zones with sub-hour DST transitions (e.g. Australia/Lord_Howe) can land on :30;
  // advance to the next whole hour so the seeded slot always starts on :00.
  const startMinutes = Number(startWall.slice(14, 16));
  if (startMinutes !== 0) {
    startMs += (60 - startMinutes) * 60_000;
    startWall = wallClock(new Date(startMs));
  }
  return {
    start: startWall,
    end: wallClock(new Date(startMs + 3_600_000)),
  };
}
