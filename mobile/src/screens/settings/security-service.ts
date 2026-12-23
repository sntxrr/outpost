import type { OutpostApiClient, SignedInDevice } from '@outpost/api-client';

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
  sortDevicesWithCurrentFirst,
  type SignedInDevice,
  type SignedInDevicesPage,
} from '@outpost/api-client';

const TABLET_DEVICE_NAME_RE = /\b(?:ipad|tablet|tab(?:\s+[a-z0-9]+)?)\b/i;

/**
 * Returns `true` when a signed-in mobile device's label identifies a tablet
 * (e.g. `iPad`, `Android Tablet`, `Pixel Tablet`, `Galaxy Tab S9`).
 */
export function isTabletDeviceName(name: string | null | undefined): boolean {
  const trimmed = name?.trim();
  if (!trimmed) {
    return false;
  }
  return TABLET_DEVICE_NAME_RE.test(trimmed);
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

export async function wipeLockedDriveDevice(
  apiClient: OutpostApiClient,
  deviceId: string,
): Promise<RevokeSignedInDeviceResult> {
  const trimmedId = deviceId.trim();
  if (!trimmedId) {
    return { status: 'error', message: 'Device ID is required.' };
  }
  try {
    const result = await apiClient.POST('/api/v1/me/devices/{id}/wipe', {
      params: { path: { id: trimmedId } },
    });
    if (result.response.status === 204 || result.response.ok) {
      return { status: 'ok', statusCode: result.response.status };
    }
    return {
      status: 'error',
      statusCode: result.response.status,
      message: `Could not queue remote wipe (${result.response.status}).`,
    };
  } catch (error) {
    return {
      status: 'error',
      message: error instanceof Error ? error.message : 'Could not reach Instance.',
    };
  }
}

export async function signOutOtherDevices(
  apiClient: OutpostApiClient,
): Promise<RevokeSignedInDeviceResult> {
  try {
    const result = await apiClient.POST('/api/v1/me/devices/sign-out-others');
    if (result.response.status === 204 || result.response.ok) {
      return { status: 'ok', statusCode: result.response.status };
    }
    return {
      status: 'error',
      statusCode: result.response.status,
      message: `Could not sign out of other devices (${result.response.status}).`,
    };
  } catch (error) {
    return {
      status: 'error',
      message: error instanceof Error ? error.message : 'Could not reach Instance.',
    };
  }
}
