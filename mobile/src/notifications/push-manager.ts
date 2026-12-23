import { isAPIError, type components, type OutpostApiClient } from '@outpost/api-client';
import Constants from 'expo-constants';
import { Platform } from 'react-native';

import {
  createNativeOutpostPushBridge,
  OutpostPushUnavailableError,
  type OutpostPushBridge,
  type PushEventSubscription,
  type PushTokenError,
  type PushTokenStatus,
  type SweepDeliveredResult,
} from '../../modules/outpost-push/src';
import { MOBILE_CAPABILITIES } from '../auth/capabilities';
import { getDefaultDeviceMetadata } from '../auth/oauth';
import { getDeviceTimeZone } from '../calendar-primitives/timezone';
import type { OutpostRuntimeIdentity } from '../core/contracts';
import { sha256Hex } from '../core/sha256';
import type {
  NotificationPermissionSnapshot,
  WaitingReminderNotificationsAdapter,
} from '../queue/waiting-reminder';
import { isMobilePushEnabled, type MeCapabilities } from '../settings/me-capabilities';
import type { DurableStore } from '../storage/durable-db';
import {
  createSystemSyncClock,
  type SyncChangeItem,
  type SyncClock,
  type SyncTimerHandle,
} from '../sync/types';

const IOS_AUTHORIZATION_STATUS_AUTHORIZED = 2;
const IOS_AUTHORIZATION_STATUS_PROVISIONAL = 3;

export const PUSH_MANAGER_PERSISTENCE_KEY = 'notifications.push_manager_state';

/**
 * Threshold well below the server's 90-day inactivity prune window used to
 * distinguish an explicit User Remove (from Web or another device) from an
 * automatic 90-day inactivity prune.
 */
export const EXPLICIT_REMOVE_WINDOW_MS = 85 * 24 * 60 * 60 * 1_000;

/**
 * Duration after which a `pending` push check-in surfaces an actionable
 * troubleshooting hint and Retry check-in button in Notifications Settings (#1328).
 */
export const PENDING_TROUBLESHOOTING_HINT_DELAY_MS = 20_000;

/**
 * Bounded fallback `GET /api/v1/push/devices` poll delays while
 * `registrationState === 'pending'` (total ~30s, never re-POSTing challenges).
 */
export const PENDING_FALLBACK_POLL_DELAYS_MS: readonly number[] = [
  2_000,
  3_000,
  5_000,
  5_000,
  5_000,
  10_000,
];

export type PushOsPermissionState = 'granted' | 'undetermined' | 'denied' | 'unknown';

export type PushRegistrationStatus =
  | 'unregistered'
  | 'pending'
  | 'active'
  | 'needs_reregister';

export type PushInstanceStatus =
  | 'unknown'
  | 'enabled'
  | 'disabled'
  | 'revoked'
  | 'server_unsupported';

/**
 * Tri-state remote push coverage signal for local-reminder handoff (#1183):
 * - `'unknown'`: coverage has not settled yet (e.g. cold launch before first check-in,
 *   transient network/5xx error without persisted state, or registration still `pending`).
 *   Local reminders MUST NOT schedule while `'unknown'` to avoid duplicate alerts.
 * - `'active'`: remote mobile push is confirmed active on this device. Local reminders
 *   MUST cancel all `outpost-local-reminder:` alerts immediately.
 * - `'inactive'`: confirmed that remote mobile push is NOT available for this Instance
 *   (`disabled`, `revoked`, or `server_unsupported`) or cannot register on this build
 *   (unavailable native push bridge/token or unregistrable `device_unregistered`).
 *   Local reminders may schedule when `deviceEnabled && osNotificationsEnabled`.
 */
export type RemotePushCoverage = 'unknown' | 'active' | 'inactive';

export type PushCheckInTrigger =
  | 'launch'
  | 'foreground'
  | 'reconnect'
  | 'manual'
  | 'token_arrived'
  | 'status_confirm';

export interface PersistedPushManagerRecord {
  readonly deviceId?: string | null;
  readonly relayInstanceIdHash?: string | null;
  readonly lastRegisteredTokenHash?: string | null;
  readonly lastKnownCoverage?: 'active' | 'inactive' | null;
  readonly lastConfirmedActiveAt?: number | null;
  readonly removedByUser?: boolean;
  readonly postSignInPermissionPrompted?: boolean;
}

export interface PushManagerPersistence {
  read(): Promise<PersistedPushManagerRecord | null>;
  write(record: PersistedPushManagerRecord): Promise<void>;
}

/**
 * Persists minimal non-secret push lifecycle metadata (device ID, relay instance hash,
 * SHA-256 of last registered push token, and last confirmed remote-push coverage) in
 * `durable.db`'s `device_settings` table so cold starts detect token rotation, preserve
 * coverage across offline boots, and clear automatically on sign-out wipe.
 */
export function createDurablePushManagerPersistence(
  durableStore: DurableStore,
  now: () => string = () => new Date().toISOString(),
): PushManagerPersistence {
  return {
    async read(): Promise<PersistedPushManagerRecord | null> {
      try {
        const row = await durableStore.db.getFirst<{ value_json: string }>(
          `SELECT value_json FROM device_settings WHERE key = ?`,
          [PUSH_MANAGER_PERSISTENCE_KEY],
        );
        if (!row) {
          return null;
        }
        const parsed: unknown = JSON.parse(row.value_json);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return null;
        }
        const obj = parsed as Record<string, unknown>;
        const lastKnownCoverage =
          obj.lastKnownCoverage === 'active' || obj.lastKnownCoverage === 'inactive'
            ? obj.lastKnownCoverage
            : null;
        const lastConfirmedActiveAt =
          typeof obj.lastConfirmedActiveAt === 'number' &&
          Number.isFinite(obj.lastConfirmedActiveAt) &&
          obj.lastConfirmedActiveAt > 0
            ? obj.lastConfirmedActiveAt
            : null;
        return {
          deviceId: typeof obj.deviceId === 'string' && obj.deviceId.trim() ? obj.deviceId.trim() : null,
          relayInstanceIdHash:
            typeof obj.relayInstanceIdHash === 'string' && obj.relayInstanceIdHash.trim()
              ? obj.relayInstanceIdHash.trim()
              : null,
          lastRegisteredTokenHash:
            typeof obj.lastRegisteredTokenHash === 'string' && obj.lastRegisteredTokenHash.trim()
              ? obj.lastRegisteredTokenHash.trim()
              : null,
          lastKnownCoverage,
          lastConfirmedActiveAt,
          removedByUser: obj.removedByUser === true,
          postSignInPermissionPrompted: obj.postSignInPermissionPrompted === true,
        };
      } catch {
        return null;
      }
    },

    async write(record: PersistedPushManagerRecord): Promise<void> {
      try {
        await durableStore.db.run(
          `INSERT INTO device_settings (key, value_json, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
          [PUSH_MANAGER_PERSISTENCE_KEY, JSON.stringify(record), now()],
        );
      } catch {
        // Persistence is best-effort; never fail push registration or check-in.
      }
    },
  };
}

export interface PushManagerState {
  readonly initialized: boolean;
  readonly busy: boolean;
  readonly osPermission: PushOsPermissionState;
  readonly osNotificationsEnabled: boolean;
  readonly instancePushStatus: PushInstanceStatus;
  readonly registrationState: PushRegistrationStatus;
  /**
   * Tri-state coverage signal (`'unknown' | 'active' | 'inactive'`) used by `#1183`
   * so local reminders never schedule during cold-launch startup, transient offline
   * errors, or in-flight challenge verification.
   */
  readonly remotePushCoverage: RemotePushCoverage;
  /**
   * Convenience boolean (`remotePushCoverage === 'active'`), true strictly when
   * Instance push is enabled, this device is registered & active, this device's
   * push toggle is enabled, and OS notifications are allowed.
   */
  readonly remotePushActive: boolean;
  readonly deviceId: string | null;
  readonly deviceEnabled: boolean;
  readonly relayInstanceIdHash: string | null;
  readonly lastPushAt: string | null;
  readonly lastSeenAt: string | null;
  readonly lastCheckInAt: string | null;
  readonly lastSweepAt: string | null;
  readonly lastError: string | null;
  /** Structured native push token unavailability reason (permanent vs. transient). */
  readonly tokenError: PushTokenError | null;
  /** Clock epoch ms when `registrationState` entered `'pending'` (cleared once settled). */
  readonly pendingSinceMs: number | null;
  /** True once a manual `registerOrRetry()` completed while still `'pending'`. */
  readonly pendingManualRetry: boolean;
}

export type PushManagerListener = (state: PushManagerState) => void;

export type PushPermissionsAdapter = Pick<
  WaitingReminderNotificationsAdapter,
  'getPermissionsAsync' | 'requestPermissionsAsync'
>;

export interface CreatePushManagerOptions {
  readonly getApiClient: () => OutpostApiClient | null | undefined;
  readonly pushBridge?: OutpostPushBridge;
  readonly permissionsAdapter?: PushPermissionsAdapter;
  readonly persistence?: PushManagerPersistence | null;
  readonly getCapabilities?: () => MeCapabilities | null | undefined;
  readonly getAppId?: () => string;
  readonly getDeviceLabel?: () => string;
  readonly getTimeZone?: () => string;
  readonly clock?: SyncClock;
  readonly onSweepBadge?: (badge: number) => void;
}

export interface PushManager {
  getSnapshot(): PushManagerState;
  subscribe(listener: PushManagerListener): () => void;
  /** Runs initial launch sweep + check-in/registration (prompting OS permission once when features.mobile_push === true and never prompted yet). */
  start(): Promise<PushManagerState>;
  /** Sweeps delivered notifications and runs foreground check-in (permission/timezone PATCH, pending challenge retry, re-register on prune/needs_reregister). */
  onForegroundResume(): Promise<PushManagerState>;
  /** Sweeps delivered notifications and retries check-in/registration after reconnect. */
  onReconnect(): Promise<PushManagerState>;
  /** Explicit user-initiated retry/registration from Notifications Settings (#1184). */
  registerOrRetry(): Promise<PushManagerState>;
  /** Refreshes OS permission and server push device status without re-POSTing redundant challenges. */
  refreshStatus(): Promise<PushManagerState>;
  /** Handles SSE / delta `pillar: "settings"`, `resource_type: "push_device"` updates via read-only GET. */
  onPushDeviceSyncChange(change?: SyncChangeItem): Promise<PushManagerState>;
  /** Explicit contextual OS permission prompt triggered from Settings (#1184). Registers immediately if granted and Instance push is on. */
  requestOsPermission(): Promise<PushOsPermissionState>;
  /** Toggles per-device mobile push delivery via PATCH /api/v1/push/mobile/devices/{id}. */
  setDeviceEnabled(enabled: boolean): Promise<PushManagerState>;
  /** Runs native outpost-push.sweepDelivered() (coalesced when called concurrently). */
  sweepDelivered(): Promise<SweepDeliveredResult>;
  /** Records a freshly arrived push timestamp (e.g. from foreground alert banner). */
  recordPushArrived(receivedAt?: string): void;
  dispose(): void;
}

type ServerPushDevice = components['schemas']['PushDevice'];
type ServerMobileDevice = components['schemas']['Device'];

const INITIAL_PUSH_MANAGER_STATE: PushManagerState = {
  initialized: false,
  busy: false,
  osPermission: 'unknown',
  osNotificationsEnabled: false,
  instancePushStatus: 'unknown',
  registrationState: 'unregistered',
  remotePushCoverage: 'unknown',
  remotePushActive: false,
  deviceId: null,
  deviceEnabled: true,
  relayInstanceIdHash: null,
  lastPushAt: null,
  lastSeenAt: null,
  lastCheckInAt: null,
  lastSweepAt: null,
  lastError: null,
  tokenError: null,
  pendingSinceMs: null,
  pendingManualRetry: false,
};

function computeRemotePushCoverage(fields: {
  readonly initialized: boolean;
  readonly instancePushStatus: PushInstanceStatus;
  readonly registrationState: PushRegistrationStatus;
  readonly deviceEnabled: boolean;
  readonly osNotificationsEnabled: boolean;
  readonly nativePushUnavailable: boolean;
  readonly lastKnownCoverage: 'active' | 'inactive' | null;
}): RemotePushCoverage {
  if (
    fields.instancePushStatus === 'enabled' &&
    fields.registrationState === 'active' &&
    fields.deviceEnabled &&
    fields.osNotificationsEnabled
  ) {
    return 'active';
  }
  if (
    fields.instancePushStatus === 'disabled' ||
    fields.instancePushStatus === 'revoked' ||
    fields.instancePushStatus === 'server_unsupported'
  ) {
    return 'inactive';
  }
  if (
    fields.initialized &&
    fields.instancePushStatus === 'enabled' &&
    fields.nativePushUnavailable &&
    fields.registrationState !== 'active' &&
    fields.registrationState !== 'pending'
  ) {
    return 'inactive';
  }
  if (fields.instancePushStatus === 'unknown' && fields.lastKnownCoverage) {
    // Offline/cold-launch before first check-in settled: preserve last confirmed
    // coverage so an unreachable Instance never causes duplicate local alerts.
    if (fields.lastKnownCoverage === 'active' && fields.deviceEnabled && fields.osNotificationsEnabled) {
      return 'active';
    }
    if (fields.lastKnownCoverage === 'inactive') {
      return 'inactive';
    }
  }
  return 'unknown';
}

export function classifyPermissionSnapshot(
  snapshot: NotificationPermissionSnapshot | null | undefined,
): PushOsPermissionState {
  if (!snapshot) {
    return 'unknown';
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
    return 'unknown';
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

function defaultGetAppId(): string {
  const identity = Constants.expoConfig?.extra?.outpostIdentity as
    | OutpostRuntimeIdentity
    | undefined;
  if (Platform.OS === 'android') {
    return identity?.android?.applicationId?.trim() || 'com.tumbleweedlabs.outpost';
  }
  return identity?.ios?.bundleIdentifier?.trim() || 'com.tumbleweedlabs.outpost';
}

function defaultGetDeviceLabel(): string {
  return getDefaultDeviceMetadata().deviceName;
}

function createDefaultPushPermissionsAdapter(): PushPermissionsAdapter {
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

function extractProblemCode(error: unknown): string | null {
  if (isAPIError(error)) {
    return error.code?.trim().toLowerCase() || null;
  }
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    if (typeof rec.code === 'string' && rec.code.trim()) {
      return rec.code.trim().toLowerCase();
    }
    if (typeof rec.error === 'string' && rec.error.trim()) {
      return rec.error.trim().toLowerCase();
    }
    if (typeof rec.title === 'string' && rec.title.trim()) {
      return rec.title.trim().toLowerCase();
    }
  }
  return null;
}

function isPushUnavailableError(error: unknown): boolean {
  return (
    error instanceof OutpostPushUnavailableError ||
    extractProblemCode(error) === 'native_module_unavailable'
  );
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === 'string' && error.trim()) {
    return error.trim();
  }
  return 'Push registration check-in failed';
}

function isServerSupportingMobilePush(caps: MeCapabilities | null | undefined): boolean | null {
  if (!caps) {
    return null;
  }
  const hasCap = Array.isArray(caps.capabilities)
    ? caps.capabilities.includes(MOBILE_CAPABILITIES.MOBILE_PUSH)
    : false;
  const hasFeatureField = typeof caps.features?.mobile_push === 'boolean';
  return hasCap || hasFeatureField;
}

function findCurrentMobileDevice(
  items: readonly ServerPushDevice[] | null | undefined,
): ServerPushDevice | null {
  if (!Array.isArray(items)) {
    return null;
  }
  return (
    items.find(
      (item) => item.current && (item.kind === 'ios' || item.kind === 'android'),
    ) ?? null
  );
}

function normalizeRegistrationState(
  raw: string | null | undefined,
): PushRegistrationStatus {
  if (raw === 'active' || raw === 'pending' || raw === 'needs_reregister') {
    return raw;
  }
  return 'unregistered';
}

function tokenErrorsEqual(a: PushTokenError | null, b: PushTokenError | null): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return a.reason === b.reason && a.permanent === b.permanent && (a.message ?? null) === (b.message ?? null);
}

function statesEqual(a: PushManagerState, b: PushManagerState): boolean {
  return (
    a.initialized === b.initialized &&
    a.busy === b.busy &&
    a.osPermission === b.osPermission &&
    a.osNotificationsEnabled === b.osNotificationsEnabled &&
    a.instancePushStatus === b.instancePushStatus &&
    a.registrationState === b.registrationState &&
    a.remotePushCoverage === b.remotePushCoverage &&
    a.remotePushActive === b.remotePushActive &&
    a.deviceId === b.deviceId &&
    a.deviceEnabled === b.deviceEnabled &&
    a.relayInstanceIdHash === b.relayInstanceIdHash &&
    a.lastPushAt === b.lastPushAt &&
    a.lastSeenAt === b.lastSeenAt &&
    a.lastCheckInAt === b.lastCheckInAt &&
    a.lastSweepAt === b.lastSweepAt &&
    a.lastError === b.lastError &&
    tokenErrorsEqual(a.tokenError, b.tokenError) &&
    a.pendingSinceMs === b.pendingSinceMs &&
    a.pendingManualRetry === b.pendingManualRetry
  );
}

const TRIGGER_PRIORITY: Readonly<Record<PushCheckInTrigger, number>> = {
  status_confirm: 0,
  launch: 1,
  token_arrived: 2,
  reconnect: 3,
  foreground: 4,
  manual: 5,
};

/**
 * Creates the mobile JS push lifecycle manager (#1182):
 * - Automatically registers this device after sign-in (`POST /api/v1/push/mobile/devices`)
 *   with an ECDSA P-256 signature & monotonic counter when `features.mobile_push` is on
 *   and OS notification permission is granted (prompting OS permission once after sign-in
 *   when `features.mobile_push === true` and never prompted yet on this session).
 * - Persists `PendingChallengeContext` before re-registrations and immediately on
 *   registration response (both iOS and Android buffer early silent challenges
 *   natively for 5 minutes and replay them automatically when context is stored).
 * - Retries pending challenges on foreground resume and reconnect without blocking sign-in.
 * - Reports `os_notifications_enabled` and device timezone on foreground check-in (`PATCH`).
 * - Automatically re-registers on `needs_reregister`, cold-start token rotation, or 90-day prune,
 *   while honoring explicit User Remove (from Web or another device) until re-enabled in Settings.
 * - Resolves `remotePushCoverage` to `'inactive'` when native push cannot register on this build
 *   so local reminders (`#1183`) can cover Calendar, Task, and Follow-up alerts.
 * - Invokes native `outpost-push.sweepDelivered()` on launch, foreground resume, and reconnect.
 * - Exposes reactive `getSnapshot()` + `subscribe()` state (including tri-state
 *   `remotePushCoverage`) for `#1183` (local-reminders handoff) and `#1184` (`NotificationsSettingsScreen`).
 */
export function createPushManager(options: CreatePushManagerOptions): PushManager {
  const {
    getApiClient,
    pushBridge = createNativeOutpostPushBridge(),
    permissionsAdapter = createDefaultPushPermissionsAdapter(),
    persistence = null,
    getCapabilities,
    getAppId = defaultGetAppId,
    getDeviceLabel = defaultGetDeviceLabel,
    getTimeZone = getDeviceTimeZone,
    clock = createSystemSyncClock(),
    onSweepBadge,
  } = options;

  let disposed = false;
  let state: PushManagerState = INITIAL_PUSH_MANAGER_STATE;
  let persistenceLoaded = false;
  let lastRegisteredTokenHash: string | null = null;
  let lastKnownDeviceId: string | null = null;
  let lastKnownRelayInstanceIdHash: string | null = null;
  let lastKnownCoverage: 'active' | 'inactive' | null = null;
  let lastConfirmedActiveAt: number | null = null;
  let removedByUser = false;
  let postSignInPermissionPrompted = false;
  let nativePushUnavailable = false;
  let operationTail: Promise<unknown> = Promise.resolve();
  let inFlightCheckIn: Promise<PushManagerState> | null = null;
  let pendingFollowUpTrigger: PushCheckInTrigger | null = null;
  let followUpCheckInPromise: Promise<PushManagerState> | null = null;
  let inFlightSweep: Promise<SweepDeliveredResult> | null = null;
  let activeAbortController: AbortController | null = null;
  let pendingPollTimer: SyncTimerHandle | null = null;
  let pendingPollIndex = 0;
  const listeners = new Set<PushManagerListener>();

  function clearPendingPollTimer(): void {
    if (pendingPollTimer !== null) {
      clock.clearTimeout(pendingPollTimer);
      pendingPollTimer = null;
    }
  }

  function ensurePendingPollScheduled(): void {
    if (
      disposed ||
      state.registrationState !== 'pending' ||
      state.instancePushStatus !== 'enabled'
    ) {
      clearPendingPollTimer();
      if (state.registrationState !== 'pending') {
        pendingPollIndex = 0;
      }
      return;
    }
    if (pendingPollTimer !== null) {
      return;
    }
    const delayMs = PENDING_FALLBACK_POLL_DELAYS_MS[pendingPollIndex];
    if (delayMs === undefined) {
      return;
    }
    pendingPollTimer = clock.setTimeout(() => {
      pendingPollTimer = null;
      if (
        disposed ||
        state.registrationState !== 'pending' ||
        state.instancePushStatus !== 'enabled'
      ) {
        return;
      }
      pendingPollIndex += 1;
      void scheduleCheckIn('status_confirm').catch(() => undefined);
    }, delayMs);
  }

  function buildPersistedRecord(): PersistedPushManagerRecord {
    return {
      deviceId: lastKnownDeviceId,
      relayInstanceIdHash: lastKnownRelayInstanceIdHash,
      lastRegisteredTokenHash,
      lastKnownCoverage,
      lastConfirmedActiveAt,
      removedByUser,
      postSignInPermissionPrompted,
    };
  }

  function persistMetadataQuietly(): void {
    if (!persistence || !persistenceLoaded || disposed) {
      return;
    }
    void persistence.write(buildPersistedRecord()).catch(() => undefined);
  }

  async function persistMetadataNow(): Promise<void> {
    if (!persistence || !persistenceLoaded || disposed) {
      return;
    }
    await persistence.write(buildPersistedRecord()).catch(() => undefined);
  }

  async function ensurePersistenceLoaded(): Promise<void> {
    if (persistenceLoaded || !persistence || disposed) {
      persistenceLoaded = true;
      return;
    }
    persistenceLoaded = true;
    const saved = await persistence.read().catch(() => null);
    if (!saved || disposed) {
      return;
    }
    if (!lastKnownDeviceId && saved.deviceId) {
      lastKnownDeviceId = saved.deviceId;
    }
    if (!lastKnownRelayInstanceIdHash && saved.relayInstanceIdHash) {
      lastKnownRelayInstanceIdHash = saved.relayInstanceIdHash;
    }
    if (!lastRegisteredTokenHash && saved.lastRegisteredTokenHash) {
      lastRegisteredTokenHash = saved.lastRegisteredTokenHash;
    }
    if (lastKnownCoverage === null && saved.lastKnownCoverage) {
      lastKnownCoverage = saved.lastKnownCoverage;
    }
    if (
      lastConfirmedActiveAt === null &&
      typeof saved.lastConfirmedActiveAt === 'number' &&
      Number.isFinite(saved.lastConfirmedActiveAt) &&
      saved.lastConfirmedActiveAt > 0
    ) {
      lastConfirmedActiveAt = saved.lastConfirmedActiveAt;
    }
    if (!removedByUser && saved.removedByUser === true) {
      removedByUser = true;
      updateState({ deviceEnabled: false });
    }
    if (!postSignInPermissionPrompted && saved.postSignInPermissionPrompted === true) {
      postSignInPermissionPrompted = true;
    }
  }

  function updateState(
    patch: Partial<Omit<PushManagerState, 'remotePushActive' | 'remotePushCoverage'>>,
  ): PushManagerState {
    if (disposed) {
      return state;
    }
    const merged = {
      ...state,
      ...patch,
    };
    const isWaitingForPending =
      merged.registrationState === 'pending' ||
      merged.tokenError?.reason === 'apns_token_pending';
    const nextPendingSinceMs = isWaitingForPending
      ? (merged.pendingSinceMs ?? clock.now())
      : null;
    const nextPendingManualRetry = isWaitingForPending ? merged.pendingManualRetry : false;
    const nextCoverage = computeRemotePushCoverage({
      initialized: merged.initialized,
      instancePushStatus: merged.instancePushStatus,
      registrationState: merged.registrationState,
      deviceEnabled: merged.deviceEnabled,
      osNotificationsEnabled: merged.osNotificationsEnabled,
      nativePushUnavailable,
      lastKnownCoverage,
    });
    if (
      merged.instancePushStatus === 'enabled' &&
      merged.registrationState === 'active'
    ) {
      lastKnownCoverage = 'active';
    } else if (
      merged.instancePushStatus === 'disabled' ||
      merged.instancePushStatus === 'revoked' ||
      merged.instancePushStatus === 'server_unsupported' ||
      nextCoverage === 'inactive'
    ) {
      lastKnownCoverage = 'inactive';
    }
    const next: PushManagerState = {
      ...merged,
      pendingSinceMs: nextPendingSinceMs,
      pendingManualRetry: nextPendingManualRetry,
      remotePushCoverage: nextCoverage,
      remotePushActive: nextCoverage === 'active',
    };
    if (statesEqual(state, next)) {
      ensurePendingPollScheduled();
      return state;
    }
    state = next;
    ensurePendingPollScheduled();
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) {
        listener(state);
      }
    }
    return state;
  }

  function applyMobileDeviceRecord(
    device: ServerMobileDevice,
    extra: {
      readonly relayInstanceIdHash?: string | null;
      readonly osPermission?: PushOsPermissionState;
      readonly osNotificationsEnabled?: boolean;
      readonly instancePushStatus?: PushInstanceStatus;
    } = {},
  ): void {
    lastKnownDeviceId = device.id;
    lastConfirmedActiveAt = clock.now();
    removedByUser = false;
    nativePushUnavailable = false;
    if (extra.relayInstanceIdHash) {
      lastKnownRelayInstanceIdHash = extra.relayInstanceIdHash;
    }
    updateState({
      initialized: true,
      ...(extra.instancePushStatus ? { instancePushStatus: extra.instancePushStatus } : {}),
      ...(extra.osPermission ? { osPermission: extra.osPermission } : {}),
      osNotificationsEnabled:
        extra.osNotificationsEnabled ?? Boolean(device.os_notifications_enabled),
      registrationState: normalizeRegistrationState(device.registration_state),
      deviceId: device.id,
      deviceEnabled: Boolean(device.enabled),
      relayInstanceIdHash:
        extra.relayInstanceIdHash !== undefined
          ? extra.relayInstanceIdHash
          : state.relayInstanceIdHash,
      lastPushAt: device.last_push_at ?? state.lastPushAt,
      lastSeenAt: device.last_seen_at ?? state.lastSeenAt,
      lastCheckInAt: clock.nowIso(),
      lastError: null,
      tokenError: null,
    });
    persistMetadataQuietly();
  }

  async function readOsPermission(): Promise<PushOsPermissionState> {
    try {
      const snapshot = await permissionsAdapter.getPermissionsAsync();
      return classifyPermissionSnapshot(snapshot);
    } catch {
      return 'unknown';
    }
  }

  async function resolveCapabilities(
    apiClient: OutpostApiClient,
    signal: AbortSignal,
  ): Promise<MeCapabilities | null> {
    const provided = getCapabilities?.();
    if (provided) {
      return provided;
    }
    try {
      const res = await apiClient.GET('/api/v1/me/capabilities', { signal });
      if (res.response.ok && res.data) {
        return res.data as MeCapabilities;
      }
      return null;
    } catch {
      return null;
    }
  }

  async function clearPendingChallengeQuietly(): Promise<void> {
    if (!pushBridge.isAvailable()) {
      return;
    }
    await pushBridge.setPendingChallengeContext(null).catch(() => undefined);
  }

  async function resolvePushTokenStatus(refresh: boolean): Promise<PushTokenStatus> {
    if (!pushBridge.isAvailable()) {
      return {
        status: 'unavailable',
        reason: 'native_module_unavailable',
        permanent: true,
        message: 'The outpost-push native module is not linked in this build.',
      };
    }
    try {
      if (typeof pushBridge.getPushTokenStatus === 'function') {
        return await pushBridge.getPushTokenStatus({ refresh });
      }
      const info = await pushBridge.getPushTokenInfo();
      if (info) {
        return { status: 'ok', info };
      }
      return {
        status: 'unavailable',
        reason: 'firebase_not_configured',
        permanent: true,
        message: 'Push notifications are not configured in this build.',
      };
    } catch (error) {
      if (isPushUnavailableError(error)) {
        return {
          status: 'unavailable',
          reason: 'native_module_unavailable',
          permanent: true,
          message: formatErrorMessage(error),
        };
      }
      throw error;
    }
  }

  function applyTokenUnavailable(error: PushTokenError): void {
    nativePushUnavailable = error.reason !== 'apns_token_pending';
    updateState({
      initialized: true,
      tokenError: error,
      lastCheckInAt: clock.nowIso(),
      lastError: null,
    });
    if (nativePushUnavailable) {
      persistMetadataQuietly();
    }
  }

  async function registerDevice(params: {
    readonly apiClient: OutpostApiClient;
    readonly osPermission: PushOsPermissionState;
    readonly signal: AbortSignal;
    readonly existingDeviceId?: string | null;
    readonly refreshToken?: boolean;
    readonly resolvedTokenStatus?: PushTokenStatus;
  }): Promise<void> {
    const {
      apiClient,
      osPermission,
      signal,
      existingDeviceId,
      refreshToken = false,
      resolvedTokenStatus,
    } = params;
    const osNotificationsEnabled = osPermission === 'granted';
    if (!osNotificationsEnabled || disposed || signal.aborted) {
      return;
    }

    const tokenStatus = resolvedTokenStatus ?? (await resolvePushTokenStatus(refreshToken));
    if (disposed || signal.aborted) {
      return;
    }
    if (tokenStatus.status !== 'ok') {
      applyTokenUnavailable({
        reason: tokenStatus.reason,
        permanent: tokenStatus.permanent,
        ...(tokenStatus.message ? { message: tokenStatus.message } : {}),
      });
      return;
    }
    const tokenInfo = tokenStatus.info;

    const appId = getAppId().trim() || 'com.tumbleweedlabs.outpost';
    const deviceLabel = getDeviceLabel().trim() || undefined;
    const timeZone = getTimeZone().trim() || undefined;

    let signed;
    try {
      signed = await pushBridge.signRegistration({
        platform: tokenInfo.platform,
        deviceToken: tokenInfo.token,
        appId,
      });
    } catch (error) {
      if (isPushUnavailableError(error)) {
        applyTokenUnavailable({
          reason: 'native_module_unavailable',
          permanent: true,
          message: formatErrorMessage(error),
        });
        return;
      }
      throw error;
    }
    if (disposed || signal.aborted) {
      return;
    }
    nativePushUnavailable = false;

    // When re-registering or retrying an existing device whose relay instance hash
    // is already known, persist PendingChallengeContext BEFORE issuing POST so a
    // fast silent challenge push can verify immediately even if it beats the HTTP response.
    const preDeviceId = existingDeviceId ?? lastKnownDeviceId;
    if (preDeviceId && lastKnownRelayInstanceIdHash) {
      await pushBridge
        .setPendingChallengeContext({
          deviceId: preDeviceId,
          instanceIdHash: lastKnownRelayInstanceIdHash,
          deviceToken: tokenInfo.token,
        })
        .catch(() => undefined);
      if (disposed || signal.aborted) {
        return;
      }
    }

    const res = await apiClient.POST('/api/v1/push/mobile/devices', {
      signal,
      body: {
        platform: tokenInfo.platform,
        device_token: tokenInfo.token,
        app_id: appId,
        ...(tokenInfo.platform === 'ios' && tokenInfo.apnsEnvironment
          ? { apns_environment: tokenInfo.apnsEnvironment }
          : {}),
        ...(deviceLabel ? { device_label: deviceLabel } : {}),
        device_public_key_alg: signed.devicePublicKeyAlg,
        device_public_key: signed.devicePublicKey,
        key_counter: signed.keyCounter,
        device_signature: signed.deviceSignature,
        os_notifications_enabled: osNotificationsEnabled,
        ...(timeZone ? { timezone: timeZone } : {}),
      },
    });

    if (disposed || signal.aborted) {
      return;
    }

    if (res.response.ok && res.data) {
      const { device, challenge_pending, relay_instance_id_hash } = res.data;
      lastRegisteredTokenHash = sha256Hex(tokenInfo.token);
      lastKnownDeviceId = device.id;
      lastKnownRelayInstanceIdHash = relay_instance_id_hash;

      if (challenge_pending && relay_instance_id_hash) {
        // Both iOS (`PushChallengeHandler`) and Android (`OutpostPushChallengeBuffer`)
        // buffer early silent challenges for 5 minutes and replay them automatically
        // once `setPendingChallengeContext` stores the matching `instanceIdHash`,
        // so a single POST suffices without emitting redundant registration challenges.
        // Reset fallback poll budget for every freshly issued challenge.
        pendingPollIndex = 0;
        clearPendingPollTimer();
        await pushBridge
          .setPendingChallengeContext({
            deviceId: device.id,
            instanceIdHash: relay_instance_id_hash,
            deviceToken: tokenInfo.token,
          })
          .catch(() => undefined);
      } else {
        await clearPendingChallengeQuietly();
      }

      if (disposed) {
        return;
      }

      applyMobileDeviceRecord(device, {
        instancePushStatus: 'enabled',
        osPermission,
        osNotificationsEnabled,
        relayInstanceIdHash: relay_instance_id_hash || null,
      });
      return;
    }

    const status = res.response.status;
    const problemCode = extractProblemCode(res.error);

    if (problemCode === 'instance_revoked' || (status === 409 && problemCode === null)) {
      await clearPendingChallengeQuietly();
      updateState({
        initialized: true,
        instancePushStatus: 'revoked',
        lastCheckInAt: clock.nowIso(),
        lastError: null,
      });
      persistMetadataQuietly();
      return;
    }
    if (problemCode === 'mobile_push_disabled' || (status === 403 && problemCode === null)) {
      await clearPendingChallengeQuietly();
      updateState({
        initialized: true,
        instancePushStatus: 'disabled',
        lastCheckInAt: clock.nowIso(),
        lastError: null,
      });
      persistMetadataQuietly();
      return;
    }
    if (problemCode === 'needs_reregister') {
      updateState({
        initialized: true,
        registrationState: 'needs_reregister',
        lastCheckInAt: clock.nowIso(),
        lastError: 'Device needs re-registration',
      });
      return;
    }
    if (problemCode === 'stale_key_counter') {
      updateState({
        initialized: true,
        lastCheckInAt: clock.nowIso(),
        lastError: 'Device registration counter out of date; will retry',
      });
      return;
    }
    if (problemCode === 'mobile_oauth_required' || problemCode === 'challenge_invalid') {
      updateState({
        initialized: true,
        lastCheckInAt: clock.nowIso(),
        lastError: `Push registration rejected (${problemCode})`,
      });
      return;
    }
    if (status === 410 || problemCode === 'device_unregistered') {
      lastKnownDeviceId = null;
      lastConfirmedActiveAt = null;
      lastRegisteredTokenHash = null;
      nativePushUnavailable = true;
      await clearPendingChallengeQuietly();
      updateState({
        initialized: true,
        registrationState: 'unregistered',
        deviceId: null,
        lastCheckInAt: clock.nowIso(),
        lastError: 'Push token was rejected as unregistered',
      });
      persistMetadataQuietly();
      return;
    }
    if (status === 429 || problemCode === 'rate_limited') {
      updateState({
        initialized: true,
        lastCheckInAt: clock.nowIso(),
        lastError: 'Push registration rate limited; will retry later',
      });
      return;
    }
    if (status === 404) {
      updateState({
        initialized: true,
        instancePushStatus: 'server_unsupported',
        lastCheckInAt: clock.nowIso(),
        lastError: null,
      });
      persistMetadataQuietly();
      return;
    }

    updateState({
      initialized: true,
      lastCheckInAt: clock.nowIso(),
      lastError: `Push registration failed (${status})`,
    });
  }

  async function patchActiveDeviceCheckIn(params: {
    readonly apiClient: OutpostApiClient;
    readonly deviceId: string;
    readonly osPermission: PushOsPermissionState;
    readonly signal: AbortSignal;
    readonly enabled?: boolean;
  }): Promise<'updated' | 'needs_reregister' | 'missing' | 'error'> {
    const { apiClient, deviceId, osPermission, signal, enabled } = params;
    const osNotificationsEnabled = osPermission === 'granted';
    const timeZone = getTimeZone().trim() || undefined;

    // Deliberately omit `device_label` on routine foreground check-ins so any
    // user-customized label edited via API/Settings is preserved untouched.
    const res = await apiClient.PATCH('/api/v1/push/mobile/devices/{id}', {
      signal,
      params: { path: { id: deviceId } },
      body: {
        ...(enabled !== undefined ? { enabled } : {}),
        os_notifications_enabled: osNotificationsEnabled,
        ...(timeZone ? { timezone: timeZone } : {}),
      },
    });

    if (disposed || signal.aborted) {
      return 'updated';
    }

    if (res.response.ok && res.data) {
      applyMobileDeviceRecord(res.data, {
        instancePushStatus: 'enabled',
        osPermission,
        osNotificationsEnabled,
      });
      if (res.data.registration_state === 'needs_reregister') {
        return 'needs_reregister';
      }
      return 'updated';
    }

    if (res.response.status === 404) {
      lastKnownDeviceId = null;
      persistMetadataQuietly();
      return 'missing';
    }

    updateState({
      initialized: true,
      lastCheckInAt: clock.nowIso(),
      lastError: `Device check-in failed (${res.response.status})`,
    });
    return 'error';
  }

  async function executeCheckIn(trigger: PushCheckInTrigger): Promise<PushManagerState> {
    if (disposed) {
      return state;
    }

    const isSilentStatusConfirm = trigger === 'status_confirm';
    const isManualRetry = trigger === 'manual';
    const controller = new AbortController();
    activeAbortController = controller;
    if (!isSilentStatusConfirm) {
      updateState({ busy: true });
    }

    try {
      await ensurePersistenceLoaded();
      if (disposed || controller.signal.aborted) {
        return state;
      }

      const osPermission = await readOsPermission();
      const osNotificationsEnabled = osPermission === 'granted';
      if (disposed || controller.signal.aborted) {
        return state;
      }

      updateState({ osPermission, osNotificationsEnabled });

      const apiClient = getApiClient() ?? null;
      if (!apiClient) {
        return updateState({ initialized: true, busy: false });
      }

      const capabilities = await resolveCapabilities(apiClient, controller.signal);
      if (disposed || controller.signal.aborted) {
        return state;
      }

      const supported = isServerSupportingMobilePush(capabilities);
      if (supported === false) {
        await clearPendingChallengeQuietly();
        const next = updateState({
          initialized: true,
          busy: false,
          instancePushStatus: 'server_unsupported',
          registrationState: 'unregistered',
          deviceId: null,
          lastCheckInAt: clock.nowIso(),
          lastError: null,
        });
        persistMetadataQuietly();
        return next;
      }

      const devicesRes = await apiClient.GET('/api/v1/push/devices', {
        signal: controller.signal,
      });
      if (disposed || controller.signal.aborted) {
        return state;
      }

      if (devicesRes.response.status === 404) {
        const subsRes = await apiClient
          .GET('/api/v1/push/subscriptions', { signal: controller.signal })
          .catch(() => null);
        if (disposed || controller.signal.aborted) {
          return state;
        }
        if (subsRes?.response?.ok) {
          await clearPendingChallengeQuietly();
          const next = updateState({
            initialized: true,
            busy: false,
            instancePushStatus: 'server_unsupported',
            registrationState: 'unregistered',
            deviceId: null,
            lastCheckInAt: clock.nowIso(),
            lastError: null,
          });
          persistMetadataQuietly();
          return next;
        }
        return updateState({
          initialized: true,
          busy: false,
          lastCheckInAt: clock.nowIso(),
          lastError: 'Could not check push devices (404)',
        });
      }

      if (!devicesRes.response.ok || !devicesRes.data) {
        const capEnabled = isMobilePushEnabled(capabilities);
        return updateState({
          initialized: true,
          busy: false,
          ...(capabilities && !capEnabled
            ? { instancePushStatus: 'disabled' }
            : {}),
          lastCheckInAt: clock.nowIso(),
          lastError: `Could not check push devices (${devicesRes.response.status})`,
        });
      }

      const { items, mobile_push_enabled, mobile_push_revoked } = devicesRes.data;
      const currentDevice = findCurrentMobileDevice(items);
      const instancePushStatus: PushInstanceStatus = mobile_push_revoked
        ? 'revoked'
        : mobile_push_enabled
          ? 'enabled'
          : 'disabled';

      const currentRegState = currentDevice
        ? normalizeRegistrationState(currentDevice.registration_state)
        : 'unregistered';

      const previousDeviceId = lastKnownDeviceId;

      if (currentDevice) {
        lastKnownDeviceId = currentDevice.id;
        lastConfirmedActiveAt = clock.now();
        removedByUser = false;
        if (currentRegState === 'active' || currentRegState === 'pending') {
          nativePushUnavailable = false;
        }
      } else {
        lastKnownDeviceId = null;
      }

      if (instancePushStatus !== 'enabled') {
        updateState({
          initialized: true,
          instancePushStatus,
          registrationState: currentRegState,
          deviceId: currentDevice?.id ?? null,
          deviceEnabled: currentDevice
            ? Boolean(currentDevice.enabled)
            : removedByUser
              ? false
              : state.deviceEnabled,
          lastPushAt: currentDevice?.last_push_at ?? state.lastPushAt,
          lastSeenAt: currentDevice?.last_seen_at ?? state.lastSeenAt,
          lastCheckInAt: clock.nowIso(),
          lastError: null,
        });
        persistMetadataQuietly();
        await clearPendingChallengeQuietly();
        return updateState({ busy: false });
      }

      // Instance mobile push is enabled and not revoked.
      if (!currentDevice) {
        if (isSilentStatusConfirm) {
          // Never infer explicit user removal from a silent background confirm
          // (the server also deletes a device row and emits `push_device` when
          // the relay invalidates a rotated token). Restore `lastKnownDeviceId`
          // so the next full check-in compares tokens before deciding.
          lastKnownDeviceId = previousDeviceId;
          return updateState({
            initialized: true,
            busy: false,
            instancePushStatus,
            registrationState: 'unregistered',
            deviceId: null,
            lastCheckInAt: clock.nowIso(),
            lastError: null,
          });
        }

        let tokenRotated = false;
        let resolvedTokenStatus: PushTokenStatus | undefined;
        let tokenUnavailableError: PushTokenError | null = null;
        try {
          const tokenStatus = await resolvePushTokenStatus(isManualRetry);
          if (disposed || controller.signal.aborted) {
            return state;
          }
          resolvedTokenStatus = tokenStatus;
          if (tokenStatus.status !== 'ok') {
            tokenUnavailableError = {
              reason: tokenStatus.reason,
              permanent: tokenStatus.permanent,
              ...(tokenStatus.message ? { message: tokenStatus.message } : {}),
            };
          } else if (lastRegisteredTokenHash) {
            tokenRotated = sha256Hex(tokenStatus.info.token) !== lastRegisteredTokenHash;
          }
        } catch {
          // Let registerDevice surface unexpected errors if registration runs.
        }

        const withinExplicitRemoveWindow =
          lastConfirmedActiveAt !== null &&
          clock.now() - lastConfirmedActiveAt < EXPLICIT_REMOVE_WINDOW_MS;

        if (previousDeviceId !== null && !tokenRotated && withinExplicitRemoveWindow) {
          // Device was confirmed active on this session recently (< 85d), its push
          // token did not rotate, and its row is now absent -> explicit User Remove
          // from Web or another device. Persist opt-out and do NOT auto-re-register.
          removedByUser = true;
          lastKnownDeviceId = null;
          lastConfirmedActiveAt = null;
          await clearPendingChallengeQuietly();
          const next = updateState({
            initialized: true,
            busy: false,
            instancePushStatus,
            registrationState: 'unregistered',
            deviceId: null,
            deviceEnabled: false,
            lastCheckInAt: clock.nowIso(),
            lastError: null,
          });
          persistMetadataQuietly();
          return next;
        }

        if (removedByUser) {
          lastKnownDeviceId = null;
          await clearPendingChallengeQuietly();
          const next = updateState({
            initialized: true,
            busy: false,
            instancePushStatus,
            registrationState: 'unregistered',
            deviceId: null,
            deviceEnabled: false,
            lastCheckInAt: clock.nowIso(),
            lastError: null,
          });
          persistMetadataQuietly();
          return next;
        }

        updateState({
          initialized: true,
          instancePushStatus,
          registrationState: 'unregistered',
          deviceId: null,
          deviceEnabled: state.deviceEnabled,
          lastCheckInAt: clock.nowIso(),
          lastError: null,
        });
        persistMetadataQuietly();

        if (isSilentStatusConfirm) {
          return updateState({ busy: false });
        }

        // One-time post-sign-in OS permission prompt when features.mobile_push === true
        // and the user has never been prompted yet on this session.
        let effectiveOsPermission = osPermission;
        let effectiveOsEnabled = osNotificationsEnabled;
        const featureMobilePushEnabled = capabilities
          ? isMobilePushEnabled(capabilities)
          : true;
        if (
          effectiveOsPermission === 'undetermined' &&
          !postSignInPermissionPrompted &&
          featureMobilePushEnabled
        ) {
          effectiveOsPermission = await promptOsPermissionInternal();
          effectiveOsEnabled = effectiveOsPermission === 'granted';
          if (disposed || controller.signal.aborted) {
            return state;
          }
        }

        // Fresh sign-in, 90-day pruned device, or push token rotation:
        // auto-register whenever OS permission is granted.
        if (effectiveOsEnabled) {
          if (tokenUnavailableError) {
            applyTokenUnavailable(tokenUnavailableError);
          } else {
            await registerDevice({
              apiClient,
              osPermission: effectiveOsPermission,
              signal: controller.signal,
              existingDeviceId: null,
              refreshToken: isManualRetry,
              resolvedTokenStatus,
            });
          }
        } else if (tokenUnavailableError) {
          applyTokenUnavailable(tokenUnavailableError);
        }
        return updateState({ busy: false });
      }

      updateState({
        initialized: true,
        instancePushStatus,
        registrationState: currentRegState,
        deviceId: currentDevice.id,
        deviceEnabled: Boolean(currentDevice.enabled),
        lastPushAt: currentDevice.last_push_at ?? state.lastPushAt,
        lastSeenAt: currentDevice.last_seen_at ?? state.lastSeenAt,
        lastCheckInAt: clock.nowIso(),
        lastError: null,
        ...(currentRegState === 'active' || currentRegState === 'pending'
          ? { tokenError: null }
          : {}),
      });
      persistMetadataQuietly();

      if (currentRegState === 'needs_reregister') {
        if (isSilentStatusConfirm) {
          return updateState({ busy: false });
        }
        if (osNotificationsEnabled) {
          await registerDevice({
            apiClient,
            osPermission,
            signal: controller.signal,
            existingDeviceId: currentDevice.id,
            refreshToken: isManualRetry,
          });
        } else if (currentDevice.os_notifications_enabled !== false) {
          await patchActiveDeviceCheckIn({
            apiClient,
            deviceId: currentDevice.id,
            osPermission,
            signal: controller.signal,
          });
        }
        return updateState({ busy: false });
      }

      if (currentRegState === 'pending') {
        if (isSilentStatusConfirm) {
          // Read-only live confirmation (SSE `push_device`, native `onChallengeVerified`,
          // or bounded fallback poll) must NEVER re-POST redundant registration challenges.
          ensurePendingPollScheduled();
          return updateState({ busy: false });
        }
        if (trigger === 'token_arrived' && lastRegisteredTokenHash) {
          // Avoid sending a second challenge when `onPushToken` fired during an
          // in-flight registration for the exact same push token.
          const currentTokenStatus = await resolvePushTokenStatus(false).catch(() => null);
          if (
            currentTokenStatus?.status === 'ok' &&
            sha256Hex(currentTokenStatus.info.token) === lastRegisteredTokenHash
          ) {
            ensurePendingPollScheduled();
            return updateState({ busy: false });
          }
        }
        if (osNotificationsEnabled) {
          // Retry pending challenge registration without blocking sign-in.
          await registerDevice({
            apiClient,
            osPermission,
            signal: controller.signal,
            existingDeviceId: currentDevice.id,
            refreshToken: isManualRetry,
          });
          if (!disposed && isManualRetry && state.registrationState === 'pending') {
            pendingPollIndex = 0;
            clearPendingPollTimer();
            updateState({ pendingManualRetry: true });
          }
        } else if (currentDevice.os_notifications_enabled !== false) {
          await patchActiveDeviceCheckIn({
            apiClient,
            deviceId: currentDevice.id,
            osPermission,
            signal: controller.signal,
          });
        }
        return updateState({ busy: false });
      }

      // Active registration on server: clear any stale pending challenge context.
      await clearPendingChallengeQuietly();
      if (disposed || controller.signal.aborted) {
        return state;
      }

      if (isSilentStatusConfirm) {
        return updateState({ busy: false });
      }

      // Detect APNs/FCM token rotation even across cold restarts using persisted token hash.
      if (osNotificationsEnabled && pushBridge.isAvailable()) {
        const tokenInfo = await pushBridge.getPushTokenInfo().catch(() => null);
        if (tokenInfo && !disposed && !controller.signal.aborted) {
          const currentTokenHash = sha256Hex(tokenInfo.token);
          if (lastRegisteredTokenHash && currentTokenHash !== lastRegisteredTokenHash) {
            await registerDevice({
              apiClient,
              osPermission,
              signal: controller.signal,
              existingDeviceId: currentDevice.id,
              refreshToken: false,
            });
            return updateState({ busy: false });
          }
          if (!lastRegisteredTokenHash) {
            lastRegisteredTokenHash = currentTokenHash;
            persistMetadataQuietly();
          }
        }
      }

      const currentTimeZone = getTimeZone().trim();
      const osStateChanged =
        Boolean(currentDevice.os_notifications_enabled) !== osNotificationsEnabled;
      const timezoneChanged =
        Boolean(currentTimeZone) && (currentDevice.timezone ?? '') !== currentTimeZone;
      const shouldPatch =
        trigger === 'foreground' ||
        trigger === 'manual' ||
        osStateChanged ||
        timezoneChanged;

      if (shouldPatch) {
        const patchOutcome = await patchActiveDeviceCheckIn({
          apiClient,
          deviceId: currentDevice.id,
          osPermission,
          signal: controller.signal,
        });
        if (
          (patchOutcome === 'missing' || patchOutcome === 'needs_reregister') &&
          osNotificationsEnabled &&
          !disposed &&
          !controller.signal.aborted
        ) {
          await registerDevice({
            apiClient,
            osPermission,
            signal: controller.signal,
            existingDeviceId: patchOutcome === 'needs_reregister' ? currentDevice.id : null,
          });
        }
      }

      return updateState({ busy: false });
    } catch (error) {
      if (disposed || controller.signal.aborted) {
        return state;
      }
      return updateState({
        initialized: true,
        busy: false,
        lastCheckInAt: clock.nowIso(),
        lastError: formatErrorMessage(error),
      });
    } finally {
      if (activeAbortController === controller) {
        activeAbortController = null;
      }
      if (!disposed && state.busy) {
        updateState({ busy: false });
      }
    }
  }

  /**
   * Serializes all state-mutating operations (check-ins, registrations, per-device
   * toggle PATCHes) so two registrations can never race out-of-order `key_counter`s
   * or overwrite newer toggle state.
   */
  function enqueueOperation<T>(task: () => Promise<T>): Promise<T> {
    const next = operationTail.then(task, task);
    operationTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function scheduleCheckIn(trigger: PushCheckInTrigger): Promise<PushManagerState> {
    if (disposed) {
      return Promise.resolve(state);
    }
    if (inFlightCheckIn) {
      if (
        pendingFollowUpTrigger === null ||
        TRIGGER_PRIORITY[trigger] >= TRIGGER_PRIORITY[pendingFollowUpTrigger]
      ) {
        pendingFollowUpTrigger = trigger;
      }
      if (!followUpCheckInPromise) {
        const current = inFlightCheckIn;
        followUpCheckInPromise = current.then(() => {
          followUpCheckInPromise = null;
          if (disposed || pendingFollowUpTrigger === null) {
            return state;
          }
          const nextTrigger = pendingFollowUpTrigger;
          pendingFollowUpTrigger = null;
          return scheduleCheckIn(nextTrigger);
        });
      }
      return followUpCheckInPromise;
    }

    const run = enqueueOperation(() => executeCheckIn(trigger)).finally(() => {
      if (inFlightCheckIn === run) {
        inFlightCheckIn = null;
      }
    });
    inFlightCheckIn = run;
    return run;
  }

  async function sweepDelivered(): Promise<SweepDeliveredResult> {
    if (disposed || !pushBridge.isAvailable()) {
      return {
        status: 'unavailable',
        checkedCount: 0,
        removedCount: 0,
        badge: null,
      };
    }
    if (inFlightSweep) {
      return inFlightSweep;
    }

    const run = (async (): Promise<SweepDeliveredResult> => {
      try {
        const result = await pushBridge.sweepDelivered();
        if (!disposed && result.status === 'ok') {
          updateState({ lastSweepAt: clock.nowIso() });
          if (typeof result.badge === 'number' && Number.isFinite(result.badge)) {
            onSweepBadge?.(Math.max(0, Math.floor(result.badge)));
          }
        }
        return result;
      } catch (error) {
        return {
          status: 'error',
          checkedCount: 0,
          removedCount: 0,
          badge: null,
          message: formatErrorMessage(error),
        };
      }
    })().finally(() => {
      if (inFlightSweep === run) {
        inFlightSweep = null;
      }
    });

    inFlightSweep = run;
    return run;
  }

  async function runSweepAndCheckIn(trigger: PushCheckInTrigger): Promise<PushManagerState> {
    if (disposed) {
      return state;
    }
    const [checkInState] = await Promise.all([
      scheduleCheckIn(trigger),
      sweepDelivered(),
    ]);
    return checkInState;
  }

  async function promptOsPermissionInternal(): Promise<PushOsPermissionState> {
    postSignInPermissionPrompted = true;
    await persistMetadataNow();
    if (disposed) {
      return state.osPermission;
    }
    let nextPermission: PushOsPermissionState;
    try {
      const snapshot = await permissionsAdapter.requestPermissionsAsync();
      nextPermission = classifyPermissionSnapshot(snapshot);
    } catch {
      nextPermission = await readOsPermission();
    }
    if (disposed) {
      return nextPermission;
    }
    updateState({
      osPermission: nextPermission,
      osNotificationsEnabled: nextPermission === 'granted',
    });
    return nextPermission;
  }

  async function requestOsPermission(): Promise<PushOsPermissionState> {
    if (disposed) {
      return state.osPermission;
    }
    await ensurePersistenceLoaded();
    const nextPermission = await promptOsPermissionInternal();
    if (disposed) {
      return nextPermission;
    }
    await scheduleCheckIn('manual');
    return nextPermission;
  }

  async function executeSetDeviceEnabled(enabled: boolean): Promise<PushManagerState> {
    if (disposed) {
      return state;
    }
    await ensurePersistenceLoaded();
    if (disposed) {
      return state;
    }

    if (enabled && removedByUser) {
      removedByUser = false;
      await persistMetadataNow();
    }

    const apiClient = getApiClient() ?? null;
    if (!apiClient) {
      return updateState({ deviceEnabled: enabled });
    }

    const osPermission = await readOsPermission();
    const osNotificationsEnabled = osPermission === 'granted';
    if (disposed) {
      return state;
    }
    updateState({ osPermission, osNotificationsEnabled });

    const deviceId = state.deviceId ?? lastKnownDeviceId;
    if (!deviceId) {
      updateState({ deviceEnabled: enabled });
      if (enabled) {
        return executeCheckIn('manual');
      }
      return state;
    }

    const controller = new AbortController();
    activeAbortController = controller;
    updateState({ busy: true });
    try {
      const outcome = await patchActiveDeviceCheckIn({
        apiClient,
        deviceId,
        osPermission,
        signal: controller.signal,
        enabled,
      });
      if (
        (outcome === 'missing' || outcome === 'needs_reregister') &&
        enabled &&
        osNotificationsEnabled &&
        !disposed &&
        !controller.signal.aborted
      ) {
        await registerDevice({
          apiClient,
          osPermission,
          signal: controller.signal,
          existingDeviceId: outcome === 'needs_reregister' ? deviceId : null,
        });
      }
      return updateState({ busy: false });
    } catch (error) {
      if (disposed || controller.signal.aborted) {
        return state;
      }
      return updateState({
        busy: false,
        lastError: formatErrorMessage(error),
      });
    } finally {
      if (activeAbortController === controller) {
        activeAbortController = null;
      }
      if (!disposed && state.busy) {
        updateState({ busy: false });
      }
    }
  }

  function setDeviceEnabled(enabled: boolean): Promise<PushManagerState> {
    if (disposed) {
      return Promise.resolve(state);
    }
    return enqueueOperation(() => executeSetDeviceEnabled(enabled));
  }

  function recordPushArrived(receivedAt?: string): void {
    if (disposed) {
      return;
    }
    updateState({
      lastPushAt: receivedAt?.trim() || clock.nowIso(),
    });
  }

  const unsubChallengeVerified: PushEventSubscription | null =
    typeof pushBridge.addChallengeVerifiedListener === 'function'
      ? pushBridge.addChallengeVerifiedListener(() => {
          if (disposed) {
            return;
          }
          void scheduleCheckIn('status_confirm').catch(() => undefined);
        })
      : null;

  const unsubPushToken: PushEventSubscription | null =
    typeof pushBridge.addPushTokenListener === 'function'
      ? pushBridge.addPushTokenListener((event) => {
          if (disposed) {
            return;
          }
          nativePushUnavailable = false;
          updateState({ tokenError: null });
          const nextHash = sha256Hex(event.token);
          const tokenRotated =
            lastRegisteredTokenHash !== null && nextHash !== lastRegisteredTokenHash;
          const needsRegistration = state.registrationState !== 'active' || tokenRotated;
          if (needsRegistration && (state.initialized || inFlightCheckIn !== null)) {
            void scheduleCheckIn('token_arrived').catch(() => undefined);
          }
        })
      : null;

  const unsubPushTokenError: PushEventSubscription | null =
    typeof pushBridge.addPushTokenErrorListener === 'function'
      ? pushBridge.addPushTokenErrorListener((err) => {
          if (disposed || !state.initialized || state.registrationState === 'active') {
            return;
          }
          applyTokenUnavailable(err);
        })
      : null;

  function dispose(): void {
    disposed = true;
    clearPendingPollTimer();
    unsubChallengeVerified?.remove();
    unsubPushToken?.remove();
    unsubPushTokenError?.remove();
    pendingFollowUpTrigger = null;
    followUpCheckInPromise = null;
    activeAbortController?.abort();
    activeAbortController = null;
    listeners.clear();
  }

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start: () => runSweepAndCheckIn('launch'),
    onForegroundResume: () => runSweepAndCheckIn('foreground'),
    onReconnect: () => runSweepAndCheckIn('reconnect'),
    registerOrRetry: () => scheduleCheckIn('manual'),
    refreshStatus: () => scheduleCheckIn('status_confirm'),
    onPushDeviceSyncChange: () => scheduleCheckIn('status_confirm'),
    requestOsPermission,
    setDeviceEnabled,
    sweepDelivered,
    recordPushArrived,
    dispose,
  };
}
