import {
  recordQuerySeq,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { Linking } from 'react-native';

import {
  hasCapability,
  MOBILE_CAPABILITIES,
  type CapabilitySource,
} from '@/auth/capabilities';
import type { PushInstanceStatus, PushPermissionsAdapter } from '@/notifications';
import type { NotificationPermissionSnapshot } from '@/queue/waiting-reminder';
import {
  fetchMeCapabilities,
  ME_CAPABILITIES_QUERY_KEY,
  type MeCapabilities,
} from '@/settings/me-capabilities';

import {
  createNativeOutpostPushBridge,
  type OutpostPushBridge,
} from '../../../modules/outpost-push/src';
import {
  APPEARANCE_PREFERENCES_QUERY_KEY,
  type ServerPreferencePatch,
  type ServerPreferences,
} from './appearance-sync';

export type OsNotificationPermission = 'granted' | 'undetermined' | 'denied';

export type MobilePushRegistrationState =
  | 'active'
  | 'pending'
  | 'needs_reregister'
  | 'unregistered';

export type InstanceMobilePushStatus =
  | 'enabled'
  | 'disabled'
  | 'revoked'
  | 'server_unsupported'
  | 'unavailable';

export type NotificationBadgeMode = 'dot' | 'count' | 'off';

export type NotificationCategoryKey = 'mail' | 'mailFollowup' | 'calendar' | 'tasks';

export interface NotificationCategoryPreferences {
  readonly mail: boolean;
  readonly mailFollowup: boolean;
  readonly calendar: boolean;
  readonly tasks: boolean;
}

export type NotificationDeviceKind = 'browser' | 'ios' | 'android';

export interface NotificationDeviceItem {
  readonly id: string;
  readonly kind: NotificationDeviceKind;
  readonly label: string;
  readonly current: boolean;
  readonly enabled: boolean;
  readonly registrationState?: MobilePushRegistrationState;
  readonly osNotificationsEnabled?: boolean;
  readonly createdAt: string;
  readonly lastSeenAt?: string | null;
  readonly lastPushAt?: string | null;
}

export interface SyncedNotificationPreferences {
  readonly badgeMode: NotificationBadgeMode;
  readonly categories: NotificationCategoryPreferences;
  readonly etag: string | null;
}

export interface NotificationPreferencePatch {
  readonly badgeMode?: NotificationBadgeMode;
  readonly mail?: boolean;
  readonly mailFollowup?: boolean;
  readonly calendar?: boolean;
  readonly tasks?: boolean;
}

export const PUSH_DEVICES_QUERY_KEY = ['push', 'devices'] as const;

export const DEFAULT_SYNCED_NOTIFICATION_PREFERENCES: SyncedNotificationPreferences = {
  badgeMode: 'dot',
  categories: {
    mail: false,
    mailFollowup: false,
    calendar: false,
    tasks: false,
  },
  etag: null,
};

export const ALL_CATEGORIES_ENABLED_PATCH: NotificationPreferencePatch = {
  mail: true,
  mailFollowup: true,
  calendar: true,
  tasks: true,
};

export type FetchNotificationPreferencesResult =
  | {
      readonly status: 'ok';
      readonly notifications: SyncedNotificationPreferences;
      readonly preferences: ServerPreferences;
      readonly etag: string | null;
    }
  | {
      readonly status: 'error';
      readonly statusCode?: number;
      readonly message: string;
    };

export interface PatchNotificationPreferencesOptions {
  readonly patch: NotificationPreferencePatch;
  readonly ifMatch?: string | null;
  readonly queryClient?: QueryClient;
  readonly queryKey?: QueryKey;
  readonly retryOnConflict?: boolean;
}

export type PatchNotificationPreferencesResult =
  | {
      readonly status: 'ok';
      readonly notifications: SyncedNotificationPreferences;
      readonly preferences: ServerPreferences;
      readonly etag: string | null;
    }
  | {
      readonly status: 'conflict';
      readonly latest: SyncedNotificationPreferences | null;
      readonly latestPreferences: ServerPreferences | null;
      readonly etag: string | null;
      readonly message: string;
    }
  | {
      readonly status: 'error';
      readonly statusCode?: number;
      readonly message: string;
    };

export type FetchPushDevicesResult =
  | {
      readonly status: 'ok';
      readonly devices: readonly NotificationDeviceItem[];
      readonly mobilePushEnabled: boolean;
      readonly mobilePushRevoked: boolean;
      readonly webPushEnabled: boolean;
    }
  | {
      readonly status: 'unsupported';
      readonly statusCode: number;
      readonly message: string;
    }
  | {
      readonly status: 'error';
      readonly statusCode?: number;
      readonly message: string;
    };

export type UpdateMobilePushDeviceResult =
  | {
      readonly status: 'ok';
      readonly device: NotificationDeviceItem;
    }
  | {
      readonly status: 'not_found';
      readonly statusCode: 404;
      readonly message: string;
    }
  | {
      readonly status: 'error';
      readonly statusCode?: number;
      readonly message: string;
    };

export type RemovePushDeviceResult =
  | {
      readonly status: 'ok';
      readonly statusCode?: number;
    }
  | {
      readonly status: 'error';
      readonly statusCode?: number;
      readonly message: string;
    };

const VALID_BADGE_MODES = new Set<string>(['dot', 'count', 'off']);
const IOS_AUTHORIZATION_STATUS_AUTHORIZED = 2;
const IOS_AUTHORIZATION_STATUS_PROVISIONAL = 3;

function parseBadgeMode(value: unknown): NotificationBadgeMode | null {
  return typeof value === 'string' && VALID_BADGE_MODES.has(value)
    ? (value as NotificationBadgeMode)
    : null;
}

function extractProblemMessage(error: unknown, fallback: string): string {
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    if (typeof record.detail === 'string' && record.detail.trim()) {
      return record.detail.trim();
    }
    if (typeof record.title === 'string' && record.title.trim()) {
      return record.title.trim();
    }
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return fallback;
}

function normalizeMobileRegistrationState(
  raw: string | null | undefined,
): MobilePushRegistrationState {
  if (raw === 'active' || raw === 'pending' || raw === 'needs_reregister') {
    return raw;
  }
  return 'unregistered';
}

function fallbackDeviceLabel(kind: NotificationDeviceKind): string {
  switch (kind) {
    case 'ios':
      return 'iOS device';
    case 'android':
      return 'Android device';
    case 'browser':
    default:
      return 'Web browser';
  }
}

/**
 * Normalizes notification-related fields (`badge_mode` and the four shared
 * Workspace `*_desktop_notifications` booleans) from `/api/v1/me/preferences`.
 */
export function normalizeServerNotificationPreferences(
  prefs: Partial<ServerPreferences>,
  responseEtag?: string | null,
): SyncedNotificationPreferences {
  const badgeMode =
    parseBadgeMode(prefs.badge_mode) ??
    parseBadgeMode(prefs.mail_badge_mode) ??
    parseBadgeMode(prefs.tasks_badge_mode) ??
    DEFAULT_SYNCED_NOTIFICATION_PREFERENCES.badgeMode;

  const rawEtag = prefs.etag?.trim() || responseEtag?.trim() || null;

  return {
    badgeMode,
    categories: {
      mail: prefs.mail_desktop_notifications === true,
      mailFollowup: prefs.mail_followup_desktop_notifications === true,
      calendar: prefs.calendar_desktop_notifications === true,
      tasks: prefs.tasks_desktop_notifications === true,
    },
    etag: rawEtag,
  };
}

type NotificationServerPatchKeys =
  | 'badge_mode'
  | 'mail_desktop_notifications'
  | 'mail_followup_desktop_notifications'
  | 'calendar_desktop_notifications'
  | 'tasks_desktop_notifications';

/**
 * Builds an isolated `PreferencePatch` containing ONLY validated notification
 * preference fields (`badge_mode` and the four shared category switches).
 * Never sends Appearance, Mail, Calendar, or Tasks non-notification fields.
 */
export function buildNotificationPreferencePatchBody(
  patch: NotificationPreferencePatch,
): Pick<ServerPreferencePatch, NotificationServerPatchKeys> {
  const body: Pick<ServerPreferencePatch, NotificationServerPatchKeys> = {};
  if (patch.badgeMode !== undefined && VALID_BADGE_MODES.has(patch.badgeMode)) {
    body.badge_mode = patch.badgeMode;
  }
  if (patch.mail !== undefined) {
    body.mail_desktop_notifications = patch.mail;
  }
  if (patch.mailFollowup !== undefined) {
    body.mail_followup_desktop_notifications = patch.mailFollowup;
  }
  if (patch.calendar !== undefined) {
    body.calendar_desktop_notifications = patch.calendar;
  }
  if (patch.tasks !== undefined) {
    body.tasks_desktop_notifications = patch.tasks;
  }
  return body;
}

export async function fetchNotificationPreferences(
  apiClient: OutpostApiClient,
  options?: {
    readonly signal?: AbortSignal;
    readonly queryClient?: QueryClient;
    readonly queryKey?: QueryKey;
  },
): Promise<FetchNotificationPreferencesResult> {
  try {
    const result = await apiClient.GET('/api/v1/me/preferences', {
      signal: options?.signal,
    });
    if (!result.response.ok || !result.data) {
      return {
        status: 'error',
        statusCode: result.response.status,
        message: extractProblemMessage(
          result.error,
          `Could not load notification preferences (${result.response.status}).`,
        ),
      };
    }

    const notifications = normalizeServerNotificationPreferences(
      result.data,
      result.response.headers.get('ETag'),
    );

    if (options?.queryClient) {
      const key = options.queryKey ?? APPEARANCE_PREFERENCES_QUERY_KEY;
      options.queryClient.setQueryData(key, result.data);
      recordQuerySeq(result.response, { client: options.queryClient, queryKey: key });
    }

    return {
      status: 'ok',
      notifications,
      preferences: result.data,
      etag: notifications.etag,
    };
  } catch (error) {
    return {
      status: 'error',
      message: extractProblemMessage(
        error,
        'Could not reach Instance to load notification preferences.',
      ),
    };
  }
}

export async function patchNotificationPreferences(
  apiClient: OutpostApiClient,
  options: PatchNotificationPreferencesOptions,
): Promise<PatchNotificationPreferencesResult> {
  const body = buildNotificationPreferencePatchBody(options.patch);
  if (Object.keys(body).length === 0) {
    return {
      status: 'error',
      message: 'No notification preference fields specified to update.',
    };
  }

  const sendPatch = async (ifMatch?: string | null) => {
    const trimmedIfMatch = ifMatch?.trim();
    return apiClient.PATCH('/api/v1/me/preferences', {
      ...(trimmedIfMatch ? { params: { header: { 'If-Match': trimmedIfMatch } } } : {}),
      body,
    });
  };

  const loadConflictResult = async () => {
    const refreshed = await fetchNotificationPreferences(apiClient, {
      queryClient: options.queryClient,
      queryKey: options.queryKey,
    });
    return {
      status: 'conflict' as const,
      latest: refreshed.status === 'ok' ? refreshed.notifications : null,
      latestPreferences: refreshed.status === 'ok' ? refreshed.preferences : null,
      etag: refreshed.status === 'ok' ? refreshed.etag : null,
      message: 'Notification preferences changed in another session. Reloaded latest settings — try again.',
    };
  };

  try {
    let result = await sendPatch(options.ifMatch);

    if (result.response.status === 412) {
      const conflict = await loadConflictResult();
      if (options.retryOnConflict && conflict.etag) {
        result = await sendPatch(conflict.etag);
      } else {
        return conflict;
      }
    }

    if (result.response.status === 412) {
      return await loadConflictResult();
    }

    if (!result.response.ok || !result.data) {
      return {
        status: 'error',
        statusCode: result.response.status,
        message: extractProblemMessage(
          result.error,
          `Could not save notification preferences (${result.response.status}).`,
        ),
      };
    }

    const notifications = normalizeServerNotificationPreferences(
      result.data,
      result.response.headers.get('ETag'),
    );

    if (options.queryClient) {
      const key = options.queryKey ?? APPEARANCE_PREFERENCES_QUERY_KEY;
      options.queryClient.setQueryData(key, result.data);
      recordQuerySeq(result.response, { client: options.queryClient, queryKey: key });
    }

    return {
      status: 'ok',
      notifications,
      preferences: result.data,
      etag: notifications.etag,
    };
  } catch (error) {
    return {
      status: 'error',
      message: extractProblemMessage(
        error,
        'Could not reach Instance to save notification preferences.',
      ),
    };
  }
}

export function mapServerPushDevice(
  raw: components['schemas']['PushDevice'],
): NotificationDeviceItem {
  const kind: NotificationDeviceKind =
    raw.kind === 'ios' || raw.kind === 'android' ? raw.kind : 'browser';
  const label = raw.device_label?.trim() || fallbackDeviceLabel(kind);

  return {
    id: raw.id,
    kind,
    label,
    current: Boolean(raw.current),
    enabled: Boolean(raw.enabled),
    ...(kind !== 'browser'
      ? {
          registrationState: normalizeMobileRegistrationState(raw.registration_state),
          osNotificationsEnabled:
            typeof raw.os_notifications_enabled === 'boolean'
              ? raw.os_notifications_enabled
              : undefined,
        }
      : {}),
    createdAt: raw.created_at,
    lastSeenAt: raw.last_seen_at ?? null,
    lastPushAt: raw.last_push_at ?? null,
  };
}

export function mapServerMobileDevice(
  raw: components['schemas']['Device'],
): NotificationDeviceItem {
  const kind: NotificationDeviceKind = raw.platform === 'android' ? 'android' : 'ios';
  const label = raw.device_label?.trim() || fallbackDeviceLabel(kind);

  return {
    id: raw.id,
    kind,
    label,
    current: Boolean(raw.current),
    enabled: Boolean(raw.enabled),
    registrationState: normalizeMobileRegistrationState(raw.registration_state),
    osNotificationsEnabled: Boolean(raw.os_notifications_enabled),
    createdAt: raw.created_at,
    lastSeenAt: raw.last_seen_at ?? null,
    lastPushAt: raw.last_push_at ?? null,
  };
}

export async function fetchPushDevices(
  apiClient: OutpostApiClient,
  options?: {
    readonly signal?: AbortSignal;
  },
): Promise<FetchPushDevicesResult> {
  try {
    const result = await apiClient.GET('/api/v1/push/devices', {
      signal: options?.signal,
    });
    if (result.response.status === 404) {
      return {
        status: 'unsupported',
        statusCode: 404,
        message: 'Unified push devices endpoint is not available on this Outpost server.',
      };
    }
    if (!result.response.ok || !result.data) {
      return {
        status: 'error',
        statusCode: result.response.status,
        message: extractProblemMessage(
          result.error,
          `Could not load notification devices (${result.response.status}).`,
        ),
      };
    }

    const items = Array.isArray(result.data.items)
      ? result.data.items.map(mapServerPushDevice)
      : [];

    return {
      status: 'ok',
      devices: items,
      mobilePushEnabled: Boolean(result.data.mobile_push_enabled),
      mobilePushRevoked: Boolean(result.data.mobile_push_revoked),
      webPushEnabled: Boolean(result.data.web_push_enabled),
    };
  } catch (error) {
    return {
      status: 'error',
      message: extractProblemMessage(
        error,
        'Could not reach Instance to load notification devices.',
      ),
    };
  }
}

export interface BrowserPushSubscriptionsFallbackResult {
  readonly ok: boolean;
  readonly devices: readonly NotificationDeviceItem[];
}

/**
 * Best-effort fallback for older Outpost servers without `GET /api/v1/push/devices`
 * (`mobile_push` capability missing): lists existing browser Web Push sign-ups from
 * `GET /api/v1/push/subscriptions` and reports whether the server actually responded
 * cleanly (used to distinguish a real pre-Wave-4 server from a proxy/upstream 404).
 */
export async function fetchBrowserPushSubscriptionsFallbackWithStatus(
  apiClient: OutpostApiClient,
  options?: {
    readonly signal?: AbortSignal;
  },
): Promise<BrowserPushSubscriptionsFallbackResult> {
  try {
    const result = await apiClient.GET('/api/v1/push/subscriptions', {
      signal: options?.signal,
    });
    if (!result.response.ok || !result.data || !Array.isArray(result.data.items)) {
      return { ok: false, devices: [] };
    }
    return {
      ok: true,
      devices: result.data.items.map((sub) => ({
        id: sub.id,
        kind: 'browser' as const,
        label: sub.device_label?.trim() || 'Web browser',
        current: false,
        enabled: true,
        createdAt: sub.created_at,
        lastSeenAt: sub.last_used_at ?? null,
        lastPushAt: sub.last_used_at ?? null,
      })),
    };
  } catch {
    return { ok: false, devices: [] };
  }
}

/**
 * Best-effort fallback for older Outpost servers without `GET /api/v1/push/devices`
 * (`mobile_push` capability missing): lists existing browser Web Push sign-ups from
 * `GET /api/v1/push/subscriptions` without failing if unavailable.
 */
export async function fetchBrowserPushSubscriptionsFallback(
  apiClient: OutpostApiClient,
  options?: {
    readonly signal?: AbortSignal;
  },
): Promise<readonly NotificationDeviceItem[]> {
  const result = await fetchBrowserPushSubscriptionsFallbackWithStatus(apiClient, options);
  return result.devices;
}

export async function updateMobilePushDeviceEnabled(
  apiClient: OutpostApiClient,
  deviceId: string,
  enabled: boolean,
  options?: {
    readonly signal?: AbortSignal;
  },
): Promise<UpdateMobilePushDeviceResult> {
  const trimmedId = deviceId.trim();
  if (!trimmedId) {
    return { status: 'error', message: 'Device ID is required.' };
  }
  try {
    const result = await apiClient.PATCH('/api/v1/push/mobile/devices/{id}', {
      signal: options?.signal,
      params: { path: { id: trimmedId } },
      body: { enabled },
    });
    if (result.response.status === 404) {
      return {
        status: 'not_found',
        statusCode: 404,
        message: 'That device is no longer registered.',
      };
    }
    if (!result.response.ok || !result.data) {
      return {
        status: 'error',
        statusCode: result.response.status,
        message: extractProblemMessage(
          result.error,
          `Could not update device notifications (${result.response.status}).`,
        ),
      };
    }
    return {
      status: 'ok',
      device: mapServerMobileDevice(result.data),
    };
  } catch (error) {
    return {
      status: 'error',
      message: extractProblemMessage(
        error,
        'Could not reach Instance to update device notifications.',
      ),
    };
  }
}

export async function removePushDevice(
  apiClient: OutpostApiClient,
  device: Pick<NotificationDeviceItem, 'id' | 'kind'>,
): Promise<RemovePushDeviceResult> {
  const trimmedId = device.id.trim();
  if (!trimmedId) {
    return { status: 'error', message: 'Device ID is required.' };
  }
  try {
    const result =
      device.kind === 'browser'
        ? await apiClient.DELETE('/api/v1/push/subscriptions/{id}', {
            params: { path: { id: trimmedId } },
          })
        : await apiClient.DELETE('/api/v1/push/mobile/devices/{id}', {
            params: { path: { id: trimmedId } },
          });

    if (result.response.ok || result.response.status === 204 || result.response.status === 404) {
      return { status: 'ok', statusCode: result.response.status };
    }
    return {
      status: 'error',
      statusCode: result.response.status,
      message: extractProblemMessage(
        result.error,
        `Could not remove notification device (${result.response.status}).`,
      ),
    };
  } catch (error) {
    return {
      status: 'error',
      message: extractProblemMessage(
        error,
        'Could not reach Instance to remove notification device.',
      ),
    };
  }
}

export async function fetchNotificationCapabilities(
  apiClient: OutpostApiClient,
  options?: {
    readonly signal?: AbortSignal;
    readonly queryClient?: QueryClient;
  },
): Promise<MeCapabilities | null> {
  try {
    const data = await fetchMeCapabilities(apiClient, options?.signal);
    if (options?.queryClient) {
      options.queryClient.setQueryData(ME_CAPABILITIES_QUERY_KEY, data);
    }
    return data;
  } catch {
    return null;
  }
}

/**
 * Evaluates ADR-0037 named-capability support for Wave 4 mobile push strictly
 * via the `mobile_push` capability (or the additive `features.mobile_push`
 * boolean), never by comparing server version strings.
 *
 * Returns `null` when no capability metadata is available yet.
 */
export function isServerSupportingMobilePushCapability(
  capabilities: CapabilitySource,
  meCapabilities?: MeCapabilities | null,
): boolean | null {
  if (meCapabilities) {
    const hasNamed = hasCapability(meCapabilities.capabilities, MOBILE_CAPABILITIES.MOBILE_PUSH);
    const hasFeature = typeof meCapabilities.features?.mobile_push === 'boolean';
    return hasNamed || hasFeature;
  }
  if (capabilities) {
    const list = capabilities instanceof Set ? [...capabilities] : [...capabilities];
    if (list.length > 0) {
      return hasCapability(list, MOBILE_CAPABILITIES.MOBILE_PUSH);
    }
  }
  return null;
}

export interface DeriveInstancePushStatusInput {
  readonly capabilities?: CapabilitySource;
  readonly meCapabilities?: MeCapabilities | null;
  readonly devicesStatus?: 'idle' | 'loading' | 'ok' | 'unsupported' | 'error';
  readonly mobilePushEnabled?: boolean;
  readonly mobilePushRevoked?: boolean;
  readonly pushManagerStatus?: PushInstanceStatus;
}

export function deriveInstancePushStatus(
  input: DeriveInstancePushStatusInput,
): InstanceMobilePushStatus {
  if (
    input.devicesStatus === 'unsupported' ||
    input.pushManagerStatus === 'server_unsupported'
  ) {
    return 'server_unsupported';
  }

  const supported = isServerSupportingMobilePushCapability(
    input.capabilities,
    input.meCapabilities,
  );
  if (supported === false && input.devicesStatus !== 'ok') {
    return 'server_unsupported';
  }

  if (input.devicesStatus === 'ok') {
    if (input.mobilePushRevoked) {
      return 'revoked';
    }
    return input.mobilePushEnabled ? 'enabled' : 'disabled';
  }

  if (
    input.pushManagerStatus === 'enabled' ||
    input.pushManagerStatus === 'disabled' ||
    input.pushManagerStatus === 'revoked'
  ) {
    return input.pushManagerStatus;
  }

  if (input.meCapabilities && typeof input.meCapabilities.features?.mobile_push === 'boolean') {
    return input.meCapabilities.features.mobile_push ? 'enabled' : 'disabled';
  }

  if (input.devicesStatus === 'error') {
    return 'unavailable';
  }

  return 'disabled';
}

export function classifyNotificationPermissionSnapshot(
  snapshot: NotificationPermissionSnapshot | null | undefined,
): OsNotificationPermission | null {
  if (!snapshot) {
    return null;
  }
  if (
    snapshot.granted ||
    snapshot.iosStatus === IOS_AUTHORIZATION_STATUS_AUTHORIZED ||
    snapshot.iosStatus === IOS_AUTHORIZATION_STATUS_PROVISIONAL
  ) {
    return 'granted';
  }
  const normalized = snapshot.status?.trim().toLowerCase();
  if (normalized === 'unavailable') {
    return null;
  }
  if (snapshot.canAskAgain === false) {
    return 'denied';
  }
  if (normalized === 'denied') {
    if (snapshot.canAskAgain === true) {
      return 'undetermined';
    }
    return 'denied';
  }
  return 'undetermined';
}

type OutpostPushNotificationSettingsCapable = Partial<OutpostPushBridge> & {
  readonly openNotificationSettings?: () => Promise<boolean>;
};

export interface OpenOsNotificationSettingsOptions {
  readonly pushBridge?: OutpostPushNotificationSettingsCapable | null;
  readonly openFallbackSettings?: () => Promise<void>;
}

/**
 * Opens the OS app notification settings screen directly when supported by the
 * native `outpost-push` bridge (Android notification settings intent), falling
 * back to `Linking.openSettings()` when unavailable or unsuccessful.
 */
export async function openOsNotificationSettings(
  options?: OpenOsNotificationSettingsOptions,
): Promise<void> {
  const bridge: OutpostPushNotificationSettingsCapable | null =
    options?.pushBridge !== undefined
      ? options.pushBridge
      : (createNativeOutpostPushBridge() as OutpostPushNotificationSettingsCapable);

  if (bridge && typeof bridge.openNotificationSettings === 'function') {
    try {
      const opened = await bridge.openNotificationSettings();
      if (opened) {
        return;
      }
    } catch {
      // Fall back to Linking.openSettings() below.
    }
  }

  if (options?.openFallbackSettings) {
    await options.openFallbackSettings();
    return;
  }
  await Linking.openSettings();
}

export function createDefaultNotificationsPermissionsAdapter(): PushPermissionsAdapter {
  let modPromise: Promise<typeof import('expo-notifications') | null> | null = null;
  const load = () => {
    if (!modPromise) {
      modPromise = import('expo-notifications').catch(() => null);
    }
    return modPromise;
  };
  const toSnapshot = (
    raw: {
      readonly granted?: boolean;
      readonly canAskAgain?: boolean;
      readonly status?: string;
      readonly ios?: { readonly status?: number };
    } | null,
  ): NotificationPermissionSnapshot => ({
    granted: Boolean(raw?.granted),
    canAskAgain: raw?.canAskAgain,
    status: raw?.status,
    iosStatus: raw?.ios?.status,
  });

  return {
    async getPermissionsAsync(): Promise<NotificationPermissionSnapshot> {
      const Notifications = await load();
      if (!Notifications || typeof Notifications.getPermissionsAsync !== 'function') {
        return { granted: false, canAskAgain: false, status: 'unavailable' };
      }
      return toSnapshot(await Notifications.getPermissionsAsync());
    },
    async requestPermissionsAsync(): Promise<NotificationPermissionSnapshot> {
      const Notifications = await load();
      if (!Notifications || typeof Notifications.requestPermissionsAsync !== 'function') {
        return { granted: false, canAskAgain: false, status: 'unavailable' };
      }
      return toSnapshot(
        await Notifications.requestPermissionsAsync({
          ios: {
            allowAlert: true,
            allowBadge: true,
            allowSound: true,
          },
        }),
      );
    },
  };
}
