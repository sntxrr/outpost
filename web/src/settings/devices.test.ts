import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computePairingDeadlineMs,
  deviceName,
  encodeMobilePairingPayload,
  formatDeviceAppVersion,
  formatDeviceKind,
  formatDeviceName,
  formatDevicePlatform,
  formatPairingCountdown,
  isCurrentDevice,
  isLockedDevice,
  placeName,
  remainingPairingMs,
  sortDevices,
  startPairingCountdown,
} from './devices';
import { buildMobilePairingQR } from './mobile-pairing-qr';

afterEach(() => vi.useRealTimers());

describe('deviceName', () => {
  it.each([
    ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', 'Chrome on Linux'],
    ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36', 'Chrome on Linux'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0', 'Edge on Windows'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15', 'Safari on Mac'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1', 'Safari on iPhone'],
    ['Mozilla/5.0 (Android 14; Mobile; rv:125.0) Gecko/125.0 Firefox/125.0', 'Firefox on Android'],
    ['DAVx5/4.4 (2024/05/01; dav4jvm; okhttp/4.12) Android/14', 'DAVx5 on Android'],
    ['curl/8.7.1', 'curl'],
    ['', 'Unknown device'],
  ])('%s', (agent, name) => expect(deviceName(agent)).toBe(name));
});

describe('placeName', () => {
  it('names private networks and leaves out the server itself', () => {
    expect(placeName('::1')).toBe('');
    expect(placeName('127.0.0.1')).toBe('');
    expect(placeName('192.168.1.20')).toBe('Local network');
    expect(placeName('::ffff:10.0.0.4')).toBe('Local network');
    expect(placeName('172.20.1.1')).toBe('Local network');
    expect(placeName('172.32.1.1')).toBe('172.32.1.1');
    expect(placeName('fd12:3456::1')).toBe('Local network');
    expect(placeName('203.0.113.7')).toBe('203.0.113.7');
    expect(placeName(undefined)).toBe('');
  });
});

describe('unified device formatting', () => {
  it('formats browser and mobile device names, platforms, kinds, and current-first ordering', () => {
    expect(formatDeviceName({
      kind: 'browser',
      name: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
      platform: '',
    })).toBe('Safari on Mac');

    expect(formatDeviceName({
      kind: 'mobile',
      name: "  Maya's iPhone 16  ",
      platform: 'ios',
    })).toBe("Maya's iPhone 16");

    expect(formatDeviceName({ kind: 'mobile', name: '', platform: 'ios' })).toBe('Outpost for iOS');
    expect(formatDeviceName({ kind: 'mobile', name: '   ', platform: 'android' })).toBe('Outpost for Android');
    expect(formatDeviceName({ kind: 'mobile', name: '', platform: '' })).toBe('Outpost Mobile');
    expect(formatDeviceName({ kind: 'drive', name: '  Arch ThinkPad  ', platform: 'linux' })).toBe('Arch ThinkPad');
    expect(formatDeviceName({ kind: 'drive', name: '', platform: 'linux' })).toBe('Outpost Drive on Linux');
    expect(formatDeviceName({ kind: 'drive', name: '   ', platform: 'macos' })).toBe('Outpost Drive on macOS');
    expect(formatDeviceName({ kind: 'drive', name: '', platform: 'windows' })).toBe('Outpost Drive on Windows');
    expect(formatDeviceName({ kind: 'drive', name: '', platform: '' })).toBe('Outpost Drive');

    expect(formatDevicePlatform('ios')).toBe('iOS');
    expect(formatDevicePlatform('IOS')).toBe('iOS');
    expect(formatDevicePlatform('ipados')).toBe('iPadOS');
    expect(formatDevicePlatform('android')).toBe('Android');
    expect(formatDevicePlatform('linux')).toBe('Linux');
    expect(formatDevicePlatform('Linux')).toBe('Linux');
    expect(formatDevicePlatform('macos')).toBe('macOS');
    expect(formatDevicePlatform('MACOS')).toBe('macOS');
    expect(formatDevicePlatform('windows')).toBe('Windows');
    expect(formatDevicePlatform('   ')).toBe('');
    expect(formatDevicePlatform(undefined)).toBe('');

    expect(formatDeviceAppVersion('0.1.0')).toBe('v0.1.0');
    expect(formatDeviceAppVersion('v0.2.3')).toBe('v0.2.3');
    expect(formatDeviceAppVersion('V1.0.0')).toBe('v1.0.0');
    expect(formatDeviceAppVersion('   ')).toBe('');
    expect(formatDeviceAppVersion(undefined)).toBe('');

    expect(formatDeviceKind('browser')).toBe('Browser');
    expect(formatDeviceKind('mobile')).toBe('Mobile app');
    expect(formatDeviceKind('drive')).toBe('Outpost Drive');

    expect(isLockedDevice({ status: 'locked' })).toBe(true);
    expect(isLockedDevice({ status: 'active' })).toBe(false);
    expect(isLockedDevice({})).toBe(false);
    expect(isCurrentDevice({ id: 'oaf_1', is_current: true, status: 'locked' }, 'oaf_1')).toBe(false);
    expect(isCurrentDevice({ id: 'oaf_1', is_current: false, status: 'active' }, 'oaf_1')).toBe(true);

    const sorted = sortDevices([
      { id: 'oaf_newest', is_current: false },
      { id: 'ses_other', is_current: false },
      { id: 'ses_current', is_current: true },
      { id: 'oaf_older', is_current: false },
    ]);
    expect(sorted.map((d) => d.id)).toEqual(['ses_current', 'oaf_newest', 'ses_other', 'oaf_older']);
  });
});

describe('mobile pairing QR payload and countdown', () => {
  it('encodes the versioned JSON payload without OS-routed link schemes and builds distinct QR SVG geometry', () => {
    const first = {
      version: 1,
      instance_url: 'https://outpost.example.test',
      code: 'pair-code-alpha-12345',
      expires_at: '2026-12-18T12:02:00Z',
    };
    const payload = encodeMobilePairingPayload(first);
    expect(JSON.parse(payload)).toEqual(first);
    expect(payload.startsWith('{')).toBe(true);

    const qr1 = buildMobilePairingQR(first);
    expect(qr1.payload).toBe(payload);
    expect(qr1.size).toBeGreaterThanOrEqual(29); // version >= 1 (21) + 2*4 quiet zone
    expect(qr1.path).toMatch(/^M\d+ \d+h\d+v1h-\d+z/);

    const qr2 = buildMobilePairingQR({ ...first, code: 'pair-code-beta-67890' });
    expect(qr2.path).not.toBe(qr1.path);
  });

  it('computes remaining time and formats MM:SS countdowns cleanly', () => {
    const expiresAt = '2026-12-18T12:02:00.000Z';
    const expMs = Date.parse(expiresAt);
    expect(remainingPairingMs(expiresAt, expMs - 120_000)).toBe(120_000);
    expect(remainingPairingMs(expiresAt, expMs - 1)).toBe(1);
    expect(remainingPairingMs(expiresAt, expMs)).toBe(0);
    expect(remainingPairingMs(expiresAt, expMs + 5_000)).toBe(0);
    expect(remainingPairingMs('not-a-timestamp', expMs)).toBe(0);

    expect(formatPairingCountdown(120_000)).toBe('2:00');
    expect(formatPairingCountdown(119_001)).toBe('2:00');
    expect(formatPairingCountdown(119_000)).toBe('1:59');
    expect(formatPairingCountdown(65_000)).toBe('1:05');
    expect(formatPairingCountdown(9_000)).toBe('0:09');
    expect(formatPairingCountdown(1)).toBe('0:01');
    expect(formatPairingCountdown(0)).toBe('0:00');
    expect(formatPairingCountdown(-500)).toBe('0:00');
  });

  it('anchors pairing deadline to the local clock using HTTP Date header even when browser clock is skewed', () => {
    const serverDate = 'Fri, 18 Dec 2026 12:00:00 GMT';
    const expiresAt = '2026-12-18T12:02:00.000Z';

    // Browser clock is 10 minutes fast: without Date anchoring this would look expired,
    // but anchored to server Date it still yields a full 2:00 countdown.
    const fastLocalNow = Date.UTC(2026, 11, 18, 12, 10, 0);
    const fastDeadline = computePairingDeadlineMs(expiresAt, serverDate, fastLocalNow);
    expect(remainingPairingMs(fastDeadline, fastLocalNow)).toBe(120_000);
    expect(formatPairingCountdown(remainingPairingMs(fastDeadline, fastLocalNow))).toBe('2:00');

    // Browser clock is 10 minutes slow: still expires after 2:00, not 12:00.
    const slowLocalNow = Date.UTC(2026, 11, 18, 11, 50, 0);
    const slowDeadline = computePairingDeadlineMs(expiresAt, serverDate, slowLocalNow);
    expect(remainingPairingMs(slowDeadline, slowLocalNow)).toBe(120_000);
    expect(remainingPairingMs(slowDeadline, slowLocalNow + 120_000)).toBe(0);

    // Already-expired server payload yields 0 remaining even with Date header.
    const pastDeadline = computePairingDeadlineMs('2020-01-01T00:00:00Z', serverDate, fastLocalNow);
    expect(remainingPairingMs(pastDeadline, fastLocalNow)).toBe(0);

    // Missing or invalid Date header falls back to Date.parse(expires_at).
    const fallbackDeadline = computePairingDeadlineMs(expiresAt, null, Date.UTC(2026, 11, 18, 12, 1, 0));
    expect(remainingPairingMs(fallbackDeadline, Date.UTC(2026, 11, 18, 12, 1, 0))).toBe(60_000);
  });

  it('ticks down second by second with an injected clock and stops scheduling once expired or cleaned up', () => {
    vi.useFakeTimers();
    const baseMs = Date.UTC(2026, 11, 18, 12, 0, 0);
    vi.setSystemTime(baseMs);
    const expiresAt = new Date(baseMs + 3_000).toISOString();

    const seen: string[] = [];
    const stop = startPairingCountdown(
      expiresAt,
      (remainingMs) => seen.push(formatPairingCountdown(remainingMs)),
      () => Date.now(),
    );

    expect(seen).toEqual(['0:03']);

    vi.advanceTimersByTime(999);
    expect(seen).toEqual(['0:03']);

    vi.advanceTimersByTime(1);
    expect(seen).toEqual(['0:03', '0:02']);

    vi.advanceTimersByTime(1_000);
    expect(seen).toEqual(['0:03', '0:02', '0:01']);

    vi.advanceTimersByTime(1_000);
    expect(seen).toEqual(['0:03', '0:02', '0:01', '0:00']);

    // Once expired, no further ticks are scheduled.
    vi.advanceTimersByTime(10_000);
    expect(seen).toEqual(['0:03', '0:02', '0:01', '0:00']);
    stop();

    // Cleanup before expiry stops future ticks.
    const expiresLater = new Date(Date.now() + 10_000).toISOString();
    const seen2: string[] = [];
    const stop2 = startPairingCountdown(expiresLater, (rem) => seen2.push(formatPairingCountdown(rem)), () => Date.now());
    expect(seen2).toEqual(['0:10']);
    stop2();
    vi.advanceTimersByTime(5_000);
    expect(seen2).toEqual(['0:10']);
  });
});
