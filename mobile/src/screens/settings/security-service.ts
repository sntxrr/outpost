import type { OutpostApiClient, components } from '@outpost/api-client';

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

function parseBrowserUserAgent(userAgent: string | undefined): string {
  const agent = userAgent?.trim() ?? '';
  if (!agent) {
    return 'Unknown device';
  }
  const browser = BROWSERS.find(([pattern]) => pattern.test(agent))?.[1];
  const system = SYSTEMS.find(([pattern]) => pattern.test(agent))?.[1];
  const app = agent.startsWith('Mozilla/') ? undefined : agent.split(/[\s/]/u)[0];
  if (app) {
    return system ? `${app} on ${system}` : app;
  }
  if (browser && system) {
    return `${browser} on ${system}`;
  }
  return browser ?? system ?? 'Unknown device';
}

function isPrivateAddress(address: string): boolean {
  const v4 = address.replace(/^::ffff:/u, '');
  if (/^(10\.|192\.168\.|169\.254\.)/u.test(v4)) {
    return true;
  }
  const second = /^172\.(\d+)\./u.exec(v4)?.[1];
  if (second && Number(second) >= 16 && Number(second) <= 31) {
    return true;
  }
  return /^f[cd][0-9a-f]{2}:/iu.test(address) || /^fe80:/iu.test(address);
}

/**
 * Plain human-readable location label: "Local network" for private IPs, empty
 * for loopback addresses, otherwise the public IP.
 */
export function formatDeviceLocation(address: string | undefined): string {
  const trimmed = address?.trim() ?? '';
  if (!trimmed || LOOPBACK_HOSTS.has(trimmed) || trimmed.startsWith('127.')) {
    return '';
  }
  return isPrivateAddress(trimmed) ? 'Local network' : trimmed;
}

export function formatDevicePlatform(platform: string | undefined): string {
  const trimmed = platform?.trim() ?? '';
  if (!trimmed) {
    return '';
  }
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

export function formatDeviceKind(kind: SignedInDevice['kind']): string {
  return kind === 'mobile' ? 'Mobile app' : 'Browser';
}

export function formatDeviceName(
  device: Pick<SignedInDevice, 'kind' | 'name' | 'platform'>,
): string {
  if (device.kind === 'browser') {
    return parseBrowserUserAgent(device.name);
  }
  const cleanName = device.name.trim();
  if (cleanName) {
    return cleanName;
  }
  const platform = formatDevicePlatform(device.platform);
  return platform ? `Outpost for ${platform}` : 'Outpost Mobile';
}

/**
 * Determines whether a device entry represents this mobile device by matching
 * the signed-in token family's `family_id` (or server-flagged `is_current`).
 */
export function isCurrentDevice(
  device: Pick<SignedInDevice, 'id' | 'is_current'>,
  currentFamilyId: string | null | undefined,
): boolean {
  const normalizedFamilyId = currentFamilyId?.trim();
  if (normalizedFamilyId && device.id === normalizedFamilyId) {
    return true;
  }
  return device.is_current === true;
}

/**
 * Places this device first while preserving server ordering for all other devices.
 */
export function sortDevicesWithCurrentFirst<T extends Pick<SignedInDevice, 'id' | 'is_current'>>(
  devices: readonly T[],
  currentFamilyId: string | null | undefined,
): T[] {
  return [...devices].sort(
    (a, b) =>
      Number(isCurrentDevice(b, currentFamilyId)) - Number(isCurrentDevice(a, currentFamilyId)),
  );
}

/**
 * Builds the canonical HTTPS URL for the Instance's web Security settings page
 * where Step-up Re-authentication actions (password, TOTP, OIDC, App Passwords,
 * MCP, Mobile Pairing QR) live (ADR-0002). Returns `null` for non-HTTPS URLs.
 */
export function buildWebSecuritySettingsUrl(instanceUrl: string | null | undefined): string | null {
  const trimmed = instanceUrl?.trim();
  if (!trimmed) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    return null;
  }
  return `${parsed.origin}/settings/security`;
}

export interface FetchSignedInDevicesResult {
  readonly status: 'ok' | 'error';
  readonly items: readonly SignedInDevice[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
  readonly statusCode?: number;
  readonly message?: string;
}

export async function fetchSignedInDevices(
  apiClient: OutpostApiClient,
  options?: {
    readonly cursor?: string;
    readonly limit?: number;
    readonly signal?: AbortSignal;
  },
): Promise<FetchSignedInDevicesResult> {
  try {
    const query: { cursor?: string; limit?: number } = {};
    if (options?.cursor) {
      query.cursor = options.cursor;
    }
    if (options?.limit !== undefined) {
      query.limit = options.limit;
    }
    const result = await apiClient.GET('/api/v1/me/devices', {
      params: { query },
      signal: options?.signal,
    });
    if (!result.response.ok || !result.data) {
      return {
        status: 'error',
        items: [],
        hasMore: false,
        nextCursor: null,
        statusCode: result.response.status,
        message: `Could not load signed-in devices (${result.response.status}).`,
      };
    }
    return {
      status: 'ok',
      items: result.data.items ?? [],
      hasMore: Boolean(result.data.has_more),
      nextCursor: result.data.next_cursor ?? null,
    };
  } catch (error) {
    return {
      status: 'error',
      items: [],
      hasMore: false,
      nextCursor: null,
      message: error instanceof Error ? error.message : 'Could not reach Instance.',
    };
  }
}

export interface RevokeSignedInDeviceResult {
  readonly status: 'ok' | 'error';
  readonly statusCode?: number;
  readonly message?: string;
}

export async function revokeSignedInDevice(
  apiClient: OutpostApiClient,
  deviceId: string,
): Promise<RevokeSignedInDeviceResult> {
  const trimmedId = deviceId.trim();
  if (!trimmedId) {
    return { status: 'error', message: 'Device ID is required.' };
  }
  try {
    const result = await apiClient.DELETE('/api/v1/me/devices/{id}', {
      params: { path: { id: trimmedId } },
    });
    if (result.response.status === 204 || result.response.ok) {
      return { status: 'ok', statusCode: result.response.status };
    }
    return {
      status: 'error',
      statusCode: result.response.status,
      message: `Could not sign out device (${result.response.status}).`,
    };
  } catch (error) {
    return {
      status: 'error',
      message: error instanceof Error ? error.message : 'Could not reach Instance.',
    };
  }
}
