import type { TimeZoneOption } from './types';

/** Curated common IANA time zones surfaced near the top of the timezone picker. */
export const COMMON_TIMEZONES: readonly string[] = [
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Anchorage',
  'Pacific/Honolulu',
  'America/Toronto',
  'America/Sao_Paulo',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'Europe/Zurich',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Australia/Sydney',
  'Pacific/Auckland',
] as const;

const UTC_ALIASES = new Set(['UTC', 'Etc/UTC', 'Etc/UCT', 'Etc/GMT', 'Etc/GMT+0', 'Etc/GMT-0', 'Etc/GMT0', 'GMT', 'GMT0', 'UCT', 'Universal', 'Zulu']);
const PREFERRED_IANA_ALIASES: Readonly<Record<string, string>> = {
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Europe/Kiev': 'Europe/Kyiv',
  'US/Alaska': 'America/Anchorage',
  'US/Central': 'America/Chicago',
  'US/Eastern': 'America/New_York',
  'US/Hawaii': 'Pacific/Honolulu',
  'US/Mountain': 'America/Denver',
  'US/Pacific': 'America/Los_Angeles',
};
const WALL_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?/;
const ZONED_SUFFIX_RE = /(Z|[+-]\d{2}:?\d{2})$/i;
const MAX_CACHE_ENTRIES = 256;

const validZoneCache = new Map<string, boolean>();
const canonicalZoneCache = new Map<string, string | null>();
const optionCache = new Map<string, TimeZoneOption>();
const numericPartsFormatterCache = new Map<string, Intl.DateTimeFormat>();

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.size >= MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

function getNumericPartsFormatter(timeZone: string): Intl.DateTimeFormat {
  let cached = numericPartsFormatterCache.get(timeZone);
  if (!cached) {
    cached = new Intl.DateTimeFormat('en-US', {
      timeZone,
      calendar: 'iso8601',
      numberingSystem: 'latn',
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    setBounded(numericPartsFormatterCache, timeZone, cached);
  }
  return cached;
}

function canonicalizeCandidate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'Local') {
    return null;
  }
  if (UTC_ALIASES.has(trimmed)) {
    return 'UTC';
  }
  const cached = canonicalZoneCache.get(trimmed);
  if (cached !== undefined) {
    return cached;
  }
  let canonical: string | null = null;
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).resolvedOptions().timeZone;
    if (resolved) {
      const normalized = UTC_ALIASES.has(resolved) ? 'UTC' : resolved;
      const preferred = PREFERRED_IANA_ALIASES[trimmed] ?? PREFERRED_IANA_ALIASES[normalized];
      if (preferred) {
        try {
          new Intl.DateTimeFormat('en-US', { timeZone: preferred });
          canonical = preferred;
        } catch {
          canonical = normalized;
        }
      } else {
        canonical = normalized;
      }
    }
  } catch {
    canonical = null;
  }
  setBounded(canonicalZoneCache, trimmed, canonical);
  return canonical;
}

/** Returns true when `zone` is a recognized IANA time zone (excluding `"Local"`). */
export function isValidTimeZone(zone: string | null | undefined): boolean {
  if (typeof zone !== 'string') {
    return false;
  }
  const trimmed = zone.trim();
  if (!trimmed || trimmed === 'Local') {
    return false;
  }
  const cached = validZoneCache.get(trimmed);
  if (cached !== undefined) {
    return cached;
  }
  const valid = canonicalizeCandidate(trimmed) !== null;
  setBounded(validZoneCache, trimmed, valid);
  return valid;
}

/** Returns the device's canonical IANA timezone, falling back safely to `"UTC"`. */
export function getDeviceTimeZone(): string {
  try {
    const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const canonical = detected ? canonicalizeCandidate(detected) : null;
    return canonical ?? 'UTC';
  } catch {
    return 'UTC';
  }
}

/**
 * Normalizes and canonicalizes an IANA timezone string (e.g. trims whitespace,
 * maps `Etc/UTC` / `GMT` -> `UTC` and `US/Eastern` -> `America/New_York`).
 * Falls back to `fallback` (if valid) or the device timezone.
 */
export function normalizeTimeZone(
  zone: string | null | undefined,
  fallback?: string | null,
): string {
  if (typeof zone === 'string') {
    const canonical = canonicalizeCandidate(zone);
    if (canonical) {
      return canonical;
    }
  }
  if (typeof fallback === 'string') {
    const canonicalFallback = canonicalizeCandidate(fallback);
    if (canonicalFallback) {
      return canonicalFallback;
    }
  }
  return getDeviceTimeZone();
}

/** Resolves preferred IANA timezone -> fallback -> device timezone. */
export function resolveTimeZone(
  preferred?: string | null,
  fallback?: string | null,
): string {
  return normalizeTimeZone(preferred, fallback);
}

/**
 * Returns the full sorted, deduplicated list of IANA time zones supported by the
 * runtime, always including `UTC`, `deviceZone`, common zones, and any valid extra zones.
 */
export function listIanaTimeZones(
  deviceZone = getDeviceTimeZone(),
  ...extra: (string | null | undefined)[]
): string[] {
  let supported: string[] = [];
  try {
    if (typeof Intl.supportedValuesOf === 'function') {
      supported = Intl.supportedValuesOf('timeZone');
    }
  } catch {
    supported = [];
  }

  const set = new Set<string>();
  const addValid = (candidate: string | null | undefined) => {
    if (!candidate) return;
    const canonical = canonicalizeCandidate(candidate);
    if (canonical) {
      set.add(canonical);
    }
  };

  addValid('UTC');
  addValid(deviceZone);
  for (const zone of extra) {
    addValid(zone);
  }
  for (const zone of COMMON_TIMEZONES) {
    addValid(zone);
  }
  for (const zone of supported) {
    if (zone && zone !== 'Local') {
      set.add(UTC_ALIASES.has(zone) ? 'UTC' : zone);
    }
  }

  return [...set].sort();
}

/** Extracts the city/place segment of an IANA zone ID (`America/Argentina/Buenos_Aires` -> `Buenos Aires`). */
export function zoneCity(zone: string): string {
  return (zone.split('/').pop() ?? zone).replace(/_/g, ' ');
}

function genericZoneName(zone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      timeZoneName: 'longGeneric',
    }).formatToParts(new Date(Date.UTC(2026, 0, 15, 12, 0, 0)));
    return parts.find(({ type }) => type === 'timeZoneName')?.value ?? '';
  } catch {
    return '';
  }
}

/** Formats a human-readable label for an IANA time zone (e.g. `"Pacific Time — Los Angeles"`). */
export function zoneLabel(zone: string): string {
  if (zone === 'UTC' || zone === 'Etc/UTC') {
    return 'Coordinated Universal Time — UTC';
  }
  const name = genericZoneName(zone);
  const city = zoneCity(zone);
  if (name && !/^GMT[+-]/.test(name) && name !== city) {
    return `${name} — ${city}`;
  }
  return `${city} (${name || zone})`;
}

/** Formats the current/reference UTC offset label for an IANA zone (e.g. `"UTC-05:00"` or `"UTC"`). */
export function zoneOffsetLabel(zone: string, at: Date = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      timeZoneName: 'shortOffset',
    }).formatToParts(at);
    const raw = parts.find(({ type }) => type === 'timeZoneName')?.value ?? '';
    if (!raw || raw === 'GMT') {
      return 'UTC';
    }
    return raw.replace(/^GMT/, 'UTC');
  } catch {
    return zone;
  }
}

/** Returns a cached searchable `TimeZoneOption` for an IANA timezone ID. */
export function getTimeZoneOption(zone: string): TimeZoneOption {
  let cached = optionCache.get(zone);
  if (!cached) {
    const label = zoneLabel(zone);
    const city = zoneCity(zone);
    cached = {
      zone,
      label,
      city,
      search: `${label} ${zone} ${zone.replace(/_/g, ' ')}`.toLowerCase(),
    };
    setBounded(optionCache, zone, cached);
  }
  return cached;
}

export interface TimeZonePickerSections {
  readonly deviceZone: string;
  readonly deviceOption: TimeZoneOption;
  readonly common: readonly TimeZoneOption[];
  readonly all: readonly TimeZoneOption[];
}

/**
 * Organizes IANA time zones into picker sections: Device default, Common zones,
 * and the full sorted IANA list.
 */
export function buildTimeZonePickerSections(
  zones: readonly string[],
  options?: {
    readonly deviceZone?: string;
    readonly selectedZone?: string;
    readonly commonZones?: readonly string[];
  },
): TimeZonePickerSections {
  const deviceZone = normalizeTimeZone(options?.deviceZone, getDeviceTimeZone());
  const available = new Set(zones);
  const commonSource = options?.commonZones ?? COMMON_TIMEZONES;

  const common: TimeZoneOption[] = [];
  const seenCommon = new Set<string>();
  const pushCommon = (zone: string | undefined) => {
    if (!zone) return;
    const canonical = canonicalizeCandidate(zone);
    if (!canonical || seenCommon.has(canonical)) return;
    if (available.size > 0 && !available.has(canonical) && canonical !== options?.selectedZone) {
      return;
    }
    seenCommon.add(canonical);
    common.push(getTimeZoneOption(canonical));
  };

  if (options?.selectedZone && normalizeTimeZone(options.selectedZone) !== deviceZone) {
    pushCommon(options.selectedZone);
  }
  for (const zone of commonSource) {
    if (zone !== deviceZone) {
      pushCommon(zone);
    }
  }

  return {
    deviceZone,
    deviceOption: getTimeZoneOption(deviceZone),
    common,
    all: zones.map((zone) => getTimeZoneOption(zone)),
  };
}

/**
 * Searches IANA time zones by city, display name, or zone identifier.
 * Prefix word matches are ranked ahead of substring matches.
 */
export function searchTimeZones(
  zones: readonly string[],
  query: string,
  limit = 60,
): TimeZoneOption[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    return [];
  }

  const starts: TimeZoneOption[] = [];
  const contains: TimeZoneOption[] = [];
  for (const zone of zones) {
    const option = getTimeZoneOption(zone);
    if (!option.search.includes(normalized)) {
      continue;
    }
    const words = option.search.split(/[\s/—()-]+/);
    if (words.some((word) => word.startsWith(normalized)) || option.city.toLowerCase().startsWith(normalized)) {
      starts.push(option);
    } else {
      contains.push(option);
    }
  }

  return [...starts, ...contains].slice(0, limit);
}

/**
 * Strictly projects a UTC instant into a wall-clock string `"YYYY-MM-DDTHH:MM:SS"`
 * in the exact IANA time zone given. Throws `RangeError` on invalid zones.
 */
export function instantToWallClock(instant: Date | number, zone: string): string {
  if (!isValidTimeZone(zone)) {
    throw new RangeError(`Invalid time zone: ${zone}`);
  }
  const date = instant instanceof Date ? instant : new Date(instant);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const formatter = getNumericPartsFormatter(zone);
  let year = '';
  let month = '';
  let day = '';
  let hour = '00';
  let minute = '00';
  let second = '00';
  for (const part of formatter.formatToParts(date)) {
    switch (part.type) {
      case 'year':
        year = part.value.padStart(4, '0');
        break;
      case 'month':
        month = part.value;
        break;
      case 'day':
        day = part.value;
        break;
      case 'hour':
        hour = part.value === '24' ? '00' : part.value;
        break;
      case 'minute':
        minute = part.value;
        break;
      case 'second':
        second = part.value;
        break;
    }
  }
  return `${year}-${month}-${day}T${hour}:${minute}:${second}`;
}

/**
 * Converts a local wall-clock string (`YYYY-MM-DDTHH:MM` or `YYYY-MM-DDTHH:MM:SS`)
 * in `zone` into UTC epoch milliseconds.
 *
 * - Nonexistent spring-forward wall times move forward across the DST gap.
 * - Repeated fall-back wall times resolve deterministically to a real matching instant.
 */
export function wallClockToInstant(wall: string, zone: string): number {
  if (!isValidTimeZone(zone)) {
    throw new RangeError(`Invalid time zone: ${zone}`);
  }
  const match = WALL_PREFIX_RE.exec(wall.trim());
  if (!match) {
    return Number.NaN;
  }
  const normalizedWall = `${match[1]}T${match[2]}:${match[3] ?? '00'}`;
  const guess = Date.parse(`${normalizedWall}Z`);
  if (Number.isNaN(guess)) {
    return Number.NaN;
  }
  const offsetAt = (at: number): number => Date.parse(`${instantToWallClock(at, zone)}Z`) - at;
  const first = guess - offsetAt(guess);
  if (instantToWallClock(first, zone) === normalizedWall) {
    return first;
  }
  const second = guess - offsetAt(first);
  if (instantToWallClock(second, zone) === normalizedWall) {
    return second;
  }
  // Wall time fell inside a DST spring-forward gap: move forward across the gap.
  return Math.max(first, second);
}

/**
 * Converts a wall-clock string from `fromZone` to `toZone`.
 * Date-only civil strings (`YYYY-MM-DD`) and floating/identical zones stay unchanged.
 */
export function convertWallClock(wall: string, fromZone: string, toZone: string): string {
  const trimmed = wall.trim();
  if (!trimmed || trimmed.length === 10 || !fromZone || !toZone) {
    return trimmed;
  }
  const normFrom = normalizeTimeZone(fromZone);
  const normTo = normalizeTimeZone(toZone);
  if (normFrom === normTo) {
    return trimmed.length === 16 ? `${trimmed}:00` : trimmed.slice(0, 19);
  }
  const instant = wallClockToInstant(trimmed, normFrom);
  if (Number.isNaN(instant)) {
    return trimmed;
  }
  return instantToWallClock(instant, normTo);
}

/**
 * Projects an API timestamp into the viewer's IANA time zone as wall-clock text.
 * Civil dates (`YYYY-MM-DD`) and floating wall-clock timestamps (without `Z` or offset)
 * are preserved unshifted.
 */
export function projectToViewerWallClock(value: string, zone: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length === 10) {
    return trimmed;
  }
  if (ZONED_SUFFIX_RE.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    if (Number.isNaN(parsed)) {
      return trimmed;
    }
    return instantToWallClock(parsed, normalizeTimeZone(zone));
  }
  return trimmed.length === 16 ? `${trimmed}:00` : trimmed.slice(0, 19);
}
