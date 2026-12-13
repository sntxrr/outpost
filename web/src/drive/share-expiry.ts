import { isValidCivilDate } from '../lib/civil-date';
import { normalizeClockTimeValue } from '../lib/clock-time';
import { resolveDateTimePrefs, todayKey, toStrictWallClock, toWallClock } from '../lib/date-time';

export type ExpiryPreset = 'never' | '1h' | '24h' | '7d' | '30d' | 'custom';

export interface CustomExpiryValue {
  /** Civil YYYY-MM-DD date, or empty string when unset. */
  date: string;
  /** Canonical HH:MM (or HH:MM:SS when non-zero seconds) wall-clock time, or empty string when unset. */
  time: string;
}

export const EMPTY_CUSTOM_EXPIRY: Readonly<CustomExpiryValue> = Object.freeze({ date: '', time: '' });

export type CustomExpiryInvalidField = 'date' | 'time' | 'both';

export interface ResolvedExpiry {
  iso?: string;
  error?: string;
  invalidField?: CustomExpiryInvalidField;
}

/** Projects an ISO instant into civil `{ date, time }` in the configured or explicit timezone. */
export function splitExpiryValue(iso?: string, timezone?: string): CustomExpiryValue {
  if (!iso) return { ...EMPTY_CUSTOM_EXPIRY };
  const wall = toWallClock(iso, timezone ? { timezone } : undefined);
  if (!wall || wall.length < 19) return { ...EMPTY_CUSTOM_EXPIRY };
  const date = wall.slice(0, 10);
  const time = normalizeClockTimeValue(wall.slice(11, 19));
  if (!isValidCivilDate(date) || !time) return { ...EMPTY_CUSTOM_EXPIRY };
  return { date, time };
}

function parseWallDateTimeInZone(date: string, time: string, timezone: string): number {
  const timeWithSeconds = time.length === 5 ? `${time}:00` : time;
  const normalized = `${date}T${timeWithSeconds}`;
  const guess = Date.parse(normalized + 'Z');
  if (Number.isNaN(guess)) return Number.NaN;
  try {
    const offset = (at: number) => Date.parse(toStrictWallClock(at, timezone) + 'Z') - at;
    const first = guess - offset(guess);
    const second = guess - offset(first);
    if (toStrictWallClock(second, timezone) === normalized) return second;
    if (toStrictWallClock(first, timezone) === normalized) return first;
    // Nonexistent wall time in a spring-forward DST gap: move forward past the transition.
    return Math.max(first, second);
  } catch {
    return Number.NaN;
  }
}

/** Resolves a preset or custom civil date + wall-clock time into a UTC ISO expiration timestamp. */
export function resolveExpiryISO(
  preset: ExpiryPreset,
  customValue: CustomExpiryValue,
  timezone?: string,
  now: number = Date.now(),
): ResolvedExpiry {
  switch (preset) {
    case 'never':
      return {};
    case '1h':
      return { iso: new Date(now + 60 * 60 * 1000).toISOString() };
    case '24h':
      return { iso: new Date(now + 24 * 60 * 60 * 1000).toISOString() };
    case '7d':
      return { iso: new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString() };
    case '30d':
      return { iso: new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString() };
    case 'custom': {
      const date = customValue.date.trim();
      const time = customValue.time.trim();
      if (!date && !time) {
        return { error: 'Choose an expiration date and time.', invalidField: 'both' };
      }
      if (!date) {
        return { error: 'Choose an expiration date.', invalidField: 'date' };
      }
      if (!time) {
        return { error: 'Choose an expiration time.', invalidField: 'time' };
      }
      if (!isValidCivilDate(date)) {
        return { error: 'Choose a valid expiration date.', invalidField: 'date' };
      }
      const normalizedTime = normalizeClockTimeValue(time);
      if (!normalizedTime) {
        return { error: 'Choose a valid expiration time.', invalidField: 'time' };
      }
      const zone = resolveDateTimePrefs(timezone ? { timezone } : undefined).timezone;
      const parsedMs = parseWallDateTimeInZone(date, normalizedTime, zone);
      if (Number.isNaN(parsedMs) || parsedMs <= now) {
        const today = todayKey({ timezone: zone }, new Date(now));
        return {
          error: 'Choose an expiration date and time in the future.',
          invalidField: today && date < today ? 'date' : 'both',
        };
      }
      return { iso: new Date(parsedMs).toISOString() };
    }
  }
}
