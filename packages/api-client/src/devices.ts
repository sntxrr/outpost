/*
 * Shared signed-in device formatting, User-Agent parsing, IP/location labeling,
 * and current-device-first sorting used across web and mobile Security settings.
 */

import type { components } from './schema';

export type SignedInDevice = components['schemas']['DeviceResponse'];
export type SignedInDevicesPage = components['schemas']['PageDeviceResponse'];

const BROWSERS: readonly (readonly [RegExp, string])[] = [
  [/\bEdg(e|A|iOS)?\//u, 'Edge'],
  [/\b(OPR|Opera)\//u, 'Opera'],
  [/\bVivaldi\//u, 'Vivaldi'],
  [/\bSamsungBrowser\//u, 'Samsung Internet'],
  [/\b(Firefox|FxiOS)\//u, 'Firefox'],
  [/\b(HeadlessChrome|Chrome|Chromium|CriOS)\//u, 'Chrome'],
  [/\bVersion\/[\d.]+.*Safari\//u, 'Safari'],
];

const SYSTEMS: readonly (readonly [RegExp, string])[] = [
  [/\biPhone\b/u, 'iPhone'],
  [/\biPad\b/u, 'iPad'],
  [/\bAndroid\b/u, 'Android'],
  [/\bCrOS\b/u, 'ChromeOS'],
  [/\bWindows\b/u, 'Windows'],
  [/\bMac OS X\b|\bMacintosh\b/u, 'Mac'],
  [/\bLinux\b/u, 'Linux'],
];

const LOOPBACK_HOSTS = new Set(['::1', '127.0.0.1', '::ffff:127.0.0.1', 'localhost']);

/** "Chrome on Linux", "Safari on iPhone", or the client's own name when it is not a browser. */
export function deviceName(userAgent: string | undefined): string {
  const agent = userAgent?.trim() ?? '';
  if (!agent) return 'Unknown device';
  const browser = BROWSERS.find(([pattern]) => pattern.test(agent))?.[1];
  const system = SYSTEMS.find(([pattern]) => pattern.test(agent))?.[1];
  // An app such as DAVx⁵ or curl names itself first.
  const app = agent.startsWith('Mozilla/') ? undefined : agent.split(/[\s/]/u)[0];
  if (app) return system ? `${app} on ${system}` : app;
  if (browser && system) return `${browser} on ${system}`;
  return browser ?? system ?? 'Unknown device';
}

/** Addresses that only exist inside a home or office network. */
function isPrivateAddress(address: string): boolean {
  const v4 = address.replace(/^::ffff:/u, '');
  if (/^(10\.|192\.168\.|169\.254\.)/u.test(v4)) return true;
  const second = /^172\.(\d+)\./u.exec(v4)?.[1];
  if (second && Number(second) >= 16 && Number(second) <= 31) return true;
  return /^f[cd][0-9a-f]{2}:/iu.test(address) || /^fe80:/iu.test(address);
}

/**
 * Roughly where a session signs in from: "Local network" for a private
 * address, otherwise the trimmed public address. Empty for the loopback host
 * Outpost runs on, because behind a reverse proxy every device arrives from
 * there so it says nothing about the device.
 */
export function formatDeviceLocation(address: string | undefined): string {
  const trimmed = address?.trim() ?? '';
  if (!trimmed || LOOPBACK_HOSTS.has(trimmed) || trimmed.startsWith('127.')) {
    return '';
  }
  return isPrivateAddress(trimmed) ? 'Local network' : trimmed;
}

/** Alias for `formatDeviceLocation` retained for web Security settings ergonomics. */
export const placeName = formatDeviceLocation;

/** Formats a mobile or Outpost Drive platform identifier into a human-readable label. */
export function formatDevicePlatform(platform: string | undefined): string {
  const trimmed = platform?.trim() ?? '';
  if (!trimmed) return '';
  switch (trimmed.toLowerCase()) {
    case 'ios':
      return 'iOS';
    case 'ipados':
      return 'iPadOS';
    case 'android':
      return 'Android';
    case 'linux':
      return 'Linux';
    case 'macos':
      return 'macOS';
    case 'windows':
      return 'Windows';
    default:
      return trimmed;
  }
}

/** Formats an optional mobile or Outpost Drive app version with a single leading `v`. */
export function formatDeviceAppVersion(appVersion: string | undefined): string {
  const trimmed = appVersion?.trim() ?? '';
  if (!trimmed) return '';
  return /^v/iu.test(trimmed) ? `v${trimmed.slice(1)}` : `v${trimmed}`;
}

/** Plain label for a signed-in device's credential kind. */
export function formatDeviceKind(kind: SignedInDevice['kind']): string {
  switch (kind) {
    case 'mobile':
      return 'Mobile app';
    case 'drive':
      return 'Outpost Drive';
    default:
      return 'Browser';
  }
}

/** Reports whether a device entry is a recently locked Outpost Drive computer. */
export function isLockedDevice(device: { readonly status?: SignedInDevice['status'] }): boolean {
  return device.status === 'locked';
}

/**
 * Display title for an entry from `GET /api/v1/me/devices`: parses User-Agent
 * strings for browsers and preserves sanitized device names for mobile and
 * Outpost Drive apps.
 */
export function formatDeviceName(
  device: Pick<SignedInDevice, 'kind' | 'name' | 'platform'>,
): string {
  if (device.kind === 'browser') {
    return deviceName(device.name);
  }
  const cleanName = device.name.trim();
  if (cleanName) return cleanName;
  const platform = formatDevicePlatform(device.platform);
  if (device.kind === 'drive') {
    return platform ? `Outpost Drive on ${platform}` : 'Outpost Drive';
  }
  return platform ? `Outpost for ${platform}` : 'Outpost Mobile';
}

/**
 * Determines whether a device entry represents the active device, matching
 * either an explicit `currentFamilyId` (mobile OAuth token family) or the
 * server-flagged `is_current` boolean. Locked devices are never current.
 */
export function isCurrentDevice(
  device: {
    readonly id?: string;
    readonly is_current: boolean;
    readonly status?: SignedInDevice['status'];
  },
  currentFamilyId?: string | null,
): boolean {
  if (isLockedDevice(device)) {
    return false;
  }
  const normalizedFamilyId = currentFamilyId?.trim();
  if (normalizedFamilyId && device.id === normalizedFamilyId) {
    return true;
  }
  return device.is_current === true;
}

/** Moves the current device to the top while preserving server order for others. */
export function sortDevices<
  T extends {
    readonly id?: string;
    readonly is_current: boolean;
    readonly status?: SignedInDevice['status'];
  },
>(devices: readonly T[], currentFamilyId?: string | null): T[] {
  return [...devices].sort(
    (a, b) =>
      Number(isCurrentDevice(b, currentFamilyId)) -
      Number(isCurrentDevice(a, currentFamilyId)),
  );
}

/** Alias for `sortDevices` retained for mobile Security settings ergonomics. */
export const sortDevicesWithCurrentFirst = sortDevices;
