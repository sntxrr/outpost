/*
 * Plain names for where a session signs in from: "Chrome on Linux" instead of
 * a user-agent string, and "Local network" instead of 192.168.1.20.
 */

import type { components } from '../api/schema';

export type SignedInDevice = components['schemas']['DeviceResponse'];
export type MobilePairingPayload = components['schemas']['MobilePairingResponse'];

const browsers: [RegExp, string][] = [
  [/\bEdg(e|A|iOS)?\//u, 'Edge'],
  [/\b(OPR|Opera)\//u, 'Opera'],
  [/\bVivaldi\//u, 'Vivaldi'],
  [/\bSamsungBrowser\//u, 'Samsung Internet'],
  [/\b(Firefox|FxiOS)\//u, 'Firefox'],
  [/\b(HeadlessChrome|Chrome|Chromium|CriOS)\//u, 'Chrome'],
  [/\bVersion\/[\d.]+.*Safari\//u, 'Safari'],
];

const systems: [RegExp, string][] = [
  [/\biPhone\b/u, 'iPhone'],
  [/\biPad\b/u, 'iPad'],
  [/\bAndroid\b/u, 'Android'],
  [/\bCrOS\b/u, 'ChromeOS'],
  [/\bWindows\b/u, 'Windows'],
  [/\bMac OS X\b|\bMacintosh\b/u, 'Mac'],
  [/\bLinux\b/u, 'Linux'],
];

/** "Chrome on Linux", "Safari on iPhone", or the client's own name when it is not a browser. */
export function deviceName(userAgent: string | undefined) {
  const agent = userAgent?.trim() ?? '';
  if (!agent) return 'Unknown device';
  const browser = browsers.find(([pattern]) => pattern.test(agent))?.[1];
  const system = systems.find(([pattern]) => pattern.test(agent))?.[1];
  // An app such as DAVx⁵ or curl names itself first.
  const app = agent.startsWith('Mozilla/') ? undefined : agent.split(/[\s/]/u)[0];
  if (app) return system ? `${app} on ${system}` : app;
  if (browser && system) return `${browser} on ${system}`;
  return browser ?? system ?? 'Unknown device';
}

const loopback = new Set(['::1', '127.0.0.1', '::ffff:127.0.0.1', 'localhost']);

/** Addresses that only exist inside a home or office network. */
function isPrivate(address: string) {
  const v4 = address.replace(/^::ffff:/u, '');
  if (/^(10\.|192\.168\.|169\.254\.)/u.test(v4)) return true;
  const second = /^172\.(\d+)\./u.exec(v4)?.[1];
  if (second && Number(second) >= 16 && Number(second) <= 31) return true;
  return /^f[cd][0-9a-f]{2}:/iu.test(address) || /^fe80:/iu.test(address);
}

/**
 * Roughly where a session signs in from: "Local network" for a private
 * address, otherwise the public address. Nothing for the machine Outpost runs
 * on, because behind a reverse proxy every device arrives from there, so it
 * says nothing about the device.
 */
export function placeName(address: string | undefined) {
  if (!address || loopback.has(address) || address.startsWith('127.')) return '';
  return isPrivate(address) ? 'Local network' : address;
}

/** Formats a mobile platform identifier into a human-readable label. */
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
    default:
      return trimmed;
  }
}

/** Plain label for a signed-in device's credential kind. */
export function formatDeviceKind(kind: SignedInDevice['kind']): string {
  return kind === 'mobile' ? 'Mobile app' : 'Browser';
}

/**
 * Display title for an entry from GET /api/v1/me/devices: parses User-Agent
 * strings for browsers and preserves sanitized device names for mobile apps.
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
  return platform ? `Outpost for ${platform}` : 'Outpost Mobile';
}

/** Moves the current device to the top while preserving server order for others. */
export function sortDevices<T extends { is_current: boolean }>(devices: readonly T[]): T[] {
  return [...devices].sort((a, b) => Number(b.is_current) - Number(a.is_current));
}

/**
 * Serializes the versioned Mobile Pairing QR payload as canonical JSON.
 * Uses plain JSON (never a URL/custom scheme) so OS cameras do not route the
 * single-use pairing code through system links.
 */
export function encodeMobilePairingPayload(pairing: MobilePairingPayload): string {
  return JSON.stringify({
    version: pairing.version,
    instance_url: pairing.instance_url,
    code: pairing.code,
    expires_at: pairing.expires_at,
  });
}

/**
 * Computes a local-clock deadline (epoch ms) for a Mobile Pairing payload.
 * Anchors the server's TTL (`expires_at - Date`) to the local clock so browser
 * clock skew never causes a fresh QR code to appear immediately expired or stay
 * visible past server expiration. Falls back to `Date.parse(expiresAt)` when
 * the HTTP `Date` header is absent or unparseable.
 */
export function computePairingDeadlineMs(
  expiresAt: string,
  serverDateHeader: string | null | undefined,
  nowMs: number,
): number {
  const expiresMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresMs)) return nowMs;
  const serverNowMs = serverDateHeader ? Date.parse(serverDateHeader) : Number.NaN;
  if (Number.isFinite(serverNowMs)) {
    return nowMs + (expiresMs - serverNowMs);
  }
  return expiresMs;
}

/** Milliseconds remaining until a pairing deadline (epoch ms or ISO string), clamped to >= 0. */
export function remainingPairingMs(deadline: number | string, nowMs: number): number {
  const target = typeof deadline === 'number' ? deadline : Date.parse(deadline);
  if (!Number.isFinite(target)) return 0;
  return Math.max(0, target - nowMs);
}

/** Formats remaining pairing milliseconds as M:SS (e.g. "2:00", "0:09", "0:00"). */
export function formatPairingCountdown(remainingMs: number): string {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return '0:00';
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/**
 * Drives a second-aligned pairing countdown using an injectable clock so unit
 * tests can verify exact ticks with fake timers and zero sleeps.
 */
export function startPairingCountdown(
  deadline: number | string,
  onTick: (remainingMs: number) => void,
  now: () => number = () => Date.now(),
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const update = () => {
    if (stopped) return;
    const rem = remainingPairingMs(deadline, now());
    onTick(rem);
    if (rem <= 0) return;
    // Align to the exact millisecond where Math.ceil(rem / 1000) decrements.
    const delay = ((rem - 1) % 1000) + 1;
    timer = setTimeout(update, delay);
  };

  update();

  return () => {
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
}
