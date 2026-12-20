import { getDeviceTimeZone, wallClockToInstant } from '@/calendar-primitives/timezone';
import { combineWallDateTime, formatWallDateTimeLabel } from '@/calendar-primitives/wall-clock';

/**
 * Share Link expiry choices, honoring the Instance's `share_max_lifetime_hours`.
 *
 * - `longest`: no expiry when the Instance is uncapped; otherwise the longest the
 *   Admin allows (the server applies the cap when no expiry is sent).
 * - fixed presets: only those within the cap are offered.
 * - `custom`: a date and time, rejected when past or beyond the cap.
 */
export type ShareExpiryChoice = 'longest' | '1h' | '24h' | '7d' | '30d' | 'custom';

const PRESET_HOURS: Readonly<Record<Exclude<ShareExpiryChoice, 'longest' | 'custom'>, number>> = {
  '1h': 1,
  '24h': 24,
  '7d': 7 * 24,
  '30d': 30 * 24,
};

const HOUR_MS = 60 * 60 * 1000;

/** "1 hour", "36 hours", "7 days". */
export function formatShareLifetime(hours: number): string {
  if (hours >= 48 && hours % 24 === 0) {
    const days = hours / 24;
    return `${days} days`;
  }
  return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
}

export function shareExpiryChoiceLabel(choice: ShareExpiryChoice, maxHours: number): string {
  switch (choice) {
    case 'longest':
      return maxHours > 0 ? `Longest allowed (${formatShareLifetime(maxHours)})` : 'Never expires';
    case '1h':
      return '1 hour';
    case '24h':
      return '24 hours';
    case '7d':
      return '7 days';
    case '30d':
      return '30 days';
    case 'custom':
      return 'Pick date and time';
  }
}

/** Choices to offer: fixed presets longer than the Admin cap are left out. */
export function availableShareExpiryChoices(maxHours: number): ShareExpiryChoice[] {
  const presets = (Object.keys(PRESET_HOURS) as (keyof typeof PRESET_HOURS)[]).filter(
    (preset) => maxHours <= 0 || PRESET_HOURS[preset] <= maxHours,
  );
  return ['longest', ...presets, 'custom'];
}

export interface ShareCustomExpiry {
  /** Civil `YYYY-MM-DD`. */
  readonly date: string;
  /** Wall-clock `HH:MM`. */
  readonly time: string;
}

export type ResolvedShareExpiry =
  | { readonly ok: true; readonly expiresAt: string | null }
  | { readonly ok: false; readonly error: string };

/**
 * Turns a choice into the `expires_at` to send (`null` = send none, so the server
 * uses no expiry or its cap). Custom times are read in `timeZone` (the device zone
 * by default).
 */
export function resolveShareExpiry(
  choice: ShareExpiryChoice,
  options: {
    readonly maxHours: number;
    readonly custom?: ShareCustomExpiry | null;
    readonly timeZone?: string;
    readonly nowMs?: number;
  },
): ResolvedShareExpiry {
  const now = options.nowMs ?? Date.now();
  if (choice === 'longest') {
    return { ok: true, expiresAt: null };
  }
  if (choice !== 'custom') {
    return { ok: true, expiresAt: new Date(now + PRESET_HOURS[choice] * HOUR_MS).toISOString() };
  }
  const custom = options.custom;
  if (!custom?.date || !custom.time) {
    return { ok: false, error: 'Choose an expiration date and time.' };
  }
  const zone = options.timeZone ?? getDeviceTimeZone();
  const instant = wallClockToInstant(combineWallDateTime(custom.date, custom.time), zone);
  if (!Number.isFinite(instant) || instant <= now) {
    return { ok: false, error: 'Choose an expiration date and time in the future.' };
  }
  if (options.maxHours > 0 && instant > now + options.maxHours * HOUR_MS) {
    return {
      ok: false,
      error: `Links on this server expire within ${formatShareLifetime(options.maxHours)}. Choose an earlier time.`,
    };
  }
  return { ok: true, expiresAt: new Date(instant).toISOString() };
}

/** "Expires Dec 21, 2026, 3:00 PM", "Expired …", or "Never expires". */
export function describeShareExpiry(
  link: { readonly expires_at?: string; readonly status: string },
  timeZone?: string,
): string {
  if (!link.expires_at) {
    return 'Never expires';
  }
  const label = formatWallDateTimeLabel(new Date(link.expires_at), {
    timezone: timeZone ?? getDeviceTimeZone(),
  });
  return `${link.status === 'expired' ? 'Expired' : 'Expires'} ${label}`;
}

/**
 * A strong random password for a Share Link (32 hex characters, like web's
 * "Generate password"). Shown once: mobile never reveals a saved password later.
 */
export function generateSharePassword(): string {
  const bytes = new Uint8Array(16);
  const cryptoApi = (globalThis as { crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array } })
    .crypto;
  if (typeof cryptoApi?.getRandomValues !== 'function') {
    throw new Error('No secure random generator is available.');
  }
  cryptoApi.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** `null` when valid, else a plain-language reason. */
export function validateSharePassword(password: string): string | null {
  if (password.length < 8) {
    return 'Use at least 8 characters.';
  }
  if (new TextEncoder().encode(password).length > 1024) {
    return 'That password is too long.';
  }
  return null;
}
