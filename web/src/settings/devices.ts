/*
 * Plain names for where a session signs in from: "Chrome on Linux" instead of
 * a user-agent string, and "Local network" instead of 192.168.1.20.
 * Shared device formatting and sorting live in @outpost/api-client so web and
 * mobile render signed-in devices identically.
 */

import type { components } from '../api/schema';

export {
  deviceName,
  formatDeviceAppVersion,
  formatDeviceKind,
  formatDeviceLocation,
  formatDeviceName,
  formatDevicePlatform,
  isCurrentDevice,
  isLockedDevice,
  placeName,
  sortDevices,
  type SignedInDevice,
} from '@outpost/api-client';

export type MobilePairingPayload = components['schemas']['MobilePairingResponse'];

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
