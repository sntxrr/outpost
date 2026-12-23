import { requireOptionalNativeModule, type EventSubscription } from 'expo-modules-core';

import type {
  ApnsEnvironment,
  ForegroundPushAlertEvent,
  OutpostPushBridge,
  PendingChallengeContext,
  PushChallengeVerifiedEvent,
  PushEventSubscription,
  PushEventType,
  PushLaunchMode,
  PushNotificationPayload,
  PushNotificationTapEvent,
  PushPlatform,
  PushTargetKind,
  PushTokenErrorEvent,
  PushTokenEvent,
  PushTokenInfo,
  PushTokenStatus,
  PushTokenUnavailableReason,
  SignPushChallengeInput,
  SignPushChallengeResult,
  SignPushRegistrationInput,
  SignPushRegistrationResult,
  SweepDeliveredResult,
} from './types';

export { createMemoryOutpostPushBridge } from './memory-bridge';
export type {
  MemoryOutpostPushBridge,
  MemoryOutpostPushBridgeOptions,
} from './memory-bridge';
export type * from './types';

const VALID_PLATFORMS = new Set<PushPlatform>(['ios', 'android']);
const VALID_APNS_ENVIRONMENTS = new Set<ApnsEnvironment>(['development', 'production']);
const VALID_EVENT_TYPES = new Set<PushEventType>([
  'mail',
  'mail_followup',
  'calendar_reminder',
  'task_reminder',
]);
const VALID_TARGET_KINDS = new Set<PushTargetKind>(['mail', 'mail_followup', 'calendar', 'task']);
const VALID_TOKEN_UNAVAILABLE_REASONS = new Set<PushTokenUnavailableReason>([
  'native_module_unavailable',
  'firebase_not_configured',
  'token_fetch_failed',
  'apns_environment_unsupported',
  'apns_registration_failed',
  'apns_token_pending',
]);

const FOREGROUND_PUSH_ALERT_EVENT = 'onForegroundPushAlert';
const NOTIFICATION_TAP_EVENT = 'onNotificationTap';
const CHALLENGE_VERIFIED_EVENT = 'onChallengeVerified';
const PUSH_TOKEN_EVENT = 'onPushToken';
const PUSH_TOKEN_ERROR_EVENT = 'onPushTokenError';

type OutpostPushNativeEventName =
  | typeof FOREGROUND_PUSH_ALERT_EVENT
  | typeof NOTIFICATION_TAP_EVENT
  | typeof CHALLENGE_VERIFIED_EVENT
  | typeof PUSH_TOKEN_EVENT
  | typeof PUSH_TOKEN_ERROR_EVENT;

interface RawOutpostPushNativeModule {
  signRegistration(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  signChallenge(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  setPendingChallengeContext?(context: Record<string, unknown> | null): Promise<void>;
  getPushTokenInfo(): Promise<Record<string, unknown> | null>;
  getPushTokenStatus?(forceRefresh?: boolean): Promise<Record<string, unknown> | null>;
  getApnsEnvironment?(): Promise<string | null>;
  sweepDelivered(): Promise<Record<string, unknown>>;
  setBadgeCount(count: number): Promise<boolean>;
  clearAllNotificationsAndBadge(): Promise<void>;
  wipeDevicePushKey(): Promise<void>;
  getInitialNotificationTap(): Promise<Record<string, unknown> | null>;
  openNotificationSettings?(): Promise<boolean>;
  addListener(
    eventName: OutpostPushNativeEventName,
    listener: (event: Record<string, unknown>) => void,
  ): EventSubscription;
}

export class OutpostPushUnavailableError extends Error {
  readonly code = 'native_module_unavailable';

  constructor(methodName?: string) {
    super(
      methodName
        ? `The outpost-push native module is not linked in this build (cannot call ${methodName}).`
        : 'The outpost-push native module is not linked in this build.',
    );
    this.name = 'OutpostPushUnavailableError';
  }
}

export class OutpostPushValidationError extends Error {
  readonly code = 'invalid_argument';

  constructor(message: string) {
    super(message);
    this.name = 'OutpostPushValidationError';
  }
}

export class OutpostPushNativeContractError extends Error {
  readonly code = 'native_contract_violation';

  constructor(message: string) {
    super(message);
    this.name = 'OutpostPushNativeContractError';
  }
}

const NOOP_SUBSCRIPTION: PushEventSubscription = {
  remove(): void {
    // No-op fallback when the native module is not linked.
  },
};

function getNativeModule(): RawOutpostPushNativeModule | null {
  return requireOptionalNativeModule<RawOutpostPushNativeModule>('OutpostPush');
}

function requireNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OutpostPushValidationError(`${fieldName} must be a non-empty string.`);
  }
  return value.trim();
}

function validateSignRegistrationInput(
  input: SignPushRegistrationInput,
): SignPushRegistrationInput {
  if (!VALID_PLATFORMS.has(input.platform)) {
    throw new OutpostPushValidationError(
      `platform must be "ios" or "android", got "${String(input.platform)}".`,
    );
  }
  return {
    platform: input.platform,
    deviceToken: requireNonEmptyString(input.deviceToken, 'deviceToken'),
    appId: requireNonEmptyString(input.appId, 'appId'),
  };
}

function validateSignChallengeInput(input: SignPushChallengeInput): SignPushChallengeInput {
  return {
    challengeNonce: requireNonEmptyString(input.challengeNonce, 'challengeNonce'),
    deviceToken: requireNonEmptyString(input.deviceToken, 'deviceToken'),
    instanceIdHash: requireNonEmptyString(input.instanceIdHash, 'instanceIdHash'),
  };
}

function validatePendingChallengeContext(
  context: PendingChallengeContext,
): PendingChallengeContext {
  return {
    deviceId: requireNonEmptyString(context.deviceId, 'deviceId'),
    instanceIdHash: requireNonEmptyString(context.instanceIdHash, 'instanceIdHash'),
    deviceToken: requireNonEmptyString(context.deviceToken, 'deviceToken'),
  };
}

function validateBadgeCount(count: number): number {
  if (typeof count !== 'number' || !Number.isFinite(count) || !Number.isInteger(count) || count < 0) {
    throw new OutpostPushValidationError(
      `Badge count must be a non-negative integer, got ${String(count)}.`,
    );
  }
  return count;
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseEventType(value: unknown): PushEventType | null {
  return typeof value === 'string' && VALID_EVENT_TYPES.has(value as PushEventType)
    ? (value as PushEventType)
    : null;
}

function parseTargetKind(value: unknown): PushTargetKind | null {
  return typeof value === 'string' && VALID_TARGET_KINDS.has(value as PushTargetKind)
    ? (value as PushTargetKind)
    : null;
}

function parseApnsEnvironment(value: unknown): ApnsEnvironment | null {
  return typeof value === 'string' && VALID_APNS_ENVIRONMENTS.has(value as ApnsEnvironment)
    ? (value as ApnsEnvironment)
    : null;
}

function parseNotificationPayload(raw: Record<string, unknown>): PushNotificationPayload {
  return {
    reference: optionalString(raw.reference),
    collapseId: optionalString(raw.collapseId ?? raw.collapse_id),
    eventType: parseEventType(raw.eventType ?? raw.event_type),
    title: optionalString(raw.title),
    body: optionalString(raw.body),
    url: optionalString(raw.url),
    targetKind: parseTargetKind(raw.targetKind ?? raw.target_kind),
    targetId: optionalString(raw.targetId ?? raw.target_id),
    occurrence: optionalString(raw.occurrence),
    outpostTag: optionalString(raw.outpostTag ?? raw.outpost_tag),
    ...(typeof raw.isFallback === 'boolean' ? { isFallback: raw.isFallback } : {}),
  };
}

function requireNativeNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OutpostPushNativeContractError(
      `Native module returned an invalid ${fieldName} (expected non-empty string).`,
    );
  }
  return value.trim();
}

function parseSignRegistrationResult(raw: Record<string, unknown>): SignPushRegistrationResult {
  const devicePublicKey = requireNativeNonEmptyString(
    raw.devicePublicKey ?? raw.device_public_key,
    'devicePublicKey',
  );
  const deviceSignature = requireNativeNonEmptyString(
    raw.deviceSignature ?? raw.device_signature,
    'deviceSignature',
  );
  const rawCounter = raw.keyCounter ?? raw.key_counter;
  if (typeof rawCounter !== 'number' || !Number.isInteger(rawCounter) || rawCounter < 1) {
    throw new OutpostPushNativeContractError(
      'Native signRegistration returned an invalid keyCounter.',
    );
  }
  const rawAlg = raw.devicePublicKeyAlg ?? raw.device_public_key_alg ?? 'ES256';
  if (rawAlg !== 'ES256') {
    throw new OutpostPushNativeContractError(
      `Unsupported devicePublicKeyAlg returned by native module: ${String(rawAlg)}.`,
    );
  }
  return {
    devicePublicKeyAlg: 'ES256',
    devicePublicKey,
    keyCounter: rawCounter,
    deviceSignature,
  };
}

function parseSignChallengeResult(raw: Record<string, unknown>): SignPushChallengeResult {
  const devicePublicKey = requireNativeNonEmptyString(
    raw.devicePublicKey ?? raw.device_public_key,
    'devicePublicKey',
  );
  const deviceSignature = requireNativeNonEmptyString(
    raw.deviceSignature ?? raw.device_signature,
    'deviceSignature',
  );
  const rawAlg = raw.devicePublicKeyAlg ?? raw.device_public_key_alg ?? 'ES256';
  if (rawAlg !== 'ES256') {
    throw new OutpostPushNativeContractError(
      `Unsupported devicePublicKeyAlg returned by native module: ${String(rawAlg)}.`,
    );
  }
  return {
    devicePublicKeyAlg: 'ES256',
    devicePublicKey,
    deviceSignature,
  };
}

function parsePushTokenInfo(raw: Record<string, unknown> | null): PushTokenInfo | null {
  if (!raw) {
    return null;
  }
  const platform = raw.platform;
  const token = optionalString(raw.token);
  if (typeof platform !== 'string' || !VALID_PLATFORMS.has(platform as PushPlatform) || !token) {
    return null;
  }
  return {
    platform: platform as PushPlatform,
    token,
    apnsEnvironment: parseApnsEnvironment(raw.apnsEnvironment ?? raw.apns_environment),
  };
}

function parseTokenUnavailableReason(value: unknown): PushTokenUnavailableReason {
  if (
    typeof value === 'string' &&
    VALID_TOKEN_UNAVAILABLE_REASONS.has(value as PushTokenUnavailableReason)
  ) {
    return value as PushTokenUnavailableReason;
  }
  return 'token_fetch_failed';
}

function isReasonPermanentlyUnavailable(reason: PushTokenUnavailableReason): boolean {
  return (
    reason === 'native_module_unavailable' ||
    reason === 'firebase_not_configured' ||
    reason === 'apns_environment_unsupported'
  );
}

function parsePushTokenError(raw: Record<string, unknown>): PushTokenErrorEvent {
  const reason = parseTokenUnavailableReason(raw.reason);
  const permanent =
    typeof raw.permanent === 'boolean' ? raw.permanent : isReasonPermanentlyUnavailable(reason);
  const message = optionalString(raw.message);
  return {
    reason,
    permanent,
    ...(message ? { message } : {}),
  };
}

function parsePushTokenStatus(raw: Record<string, unknown> | null): PushTokenStatus {
  if (!raw) {
    return {
      status: 'unavailable',
      reason: 'token_fetch_failed',
      permanent: false,
    };
  }
  if (raw.status === 'ok') {
    const info = parsePushTokenInfo(raw);
    if (info) {
      return { status: 'ok', info };
    }
  }
  if (raw.status === 'unavailable') {
    return {
      status: 'unavailable',
      ...parsePushTokenError(raw),
    };
  }
  const fallbackInfo = parsePushTokenInfo(raw);
  if (fallbackInfo) {
    return { status: 'ok', info: fallbackInfo };
  }
  return {
    status: 'unavailable',
    ...parsePushTokenError(raw),
  };
}

function parseChallengeVerifiedEvent(
  raw: Record<string, unknown>,
): PushChallengeVerifiedEvent | null {
  const deviceId = optionalString(raw.deviceId ?? raw.device_id);
  if (!deviceId) {
    return null;
  }
  return {
    deviceId,
    verifiedAt: optionalString(raw.verifiedAt ?? raw.verified_at) ?? new Date().toISOString(),
  };
}

function parseSweepDeliveredResult(raw: Record<string, unknown>): SweepDeliveredResult {
  const status =
    raw.status === 'ok' ||
    raw.status === 'unavailable' ||
    raw.status === 'unauthenticated' ||
    raw.status === 'error'
      ? raw.status
      : 'error';
  const checkedCount =
    typeof raw.checkedCount === 'number' && Number.isFinite(raw.checkedCount)
      ? Math.max(0, Math.floor(raw.checkedCount))
      : 0;
  const removedCount =
    typeof raw.removedCount === 'number' && Number.isFinite(raw.removedCount)
      ? Math.max(0, Math.floor(raw.removedCount))
      : 0;
  const badge =
    typeof raw.badge === 'number' && Number.isFinite(raw.badge)
      ? Math.max(0, Math.floor(raw.badge))
      : raw.badge === null
        ? null
        : undefined;
  return {
    status,
    checkedCount,
    removedCount,
    ...(badge !== undefined ? { badge } : {}),
    ...(typeof raw.message === 'string' ? { message: raw.message } : {}),
  };
}

function parseForegroundPushAlertEvent(raw: Record<string, unknown>): ForegroundPushAlertEvent {
  return {
    ...parseNotificationPayload(raw),
    receivedAt: optionalString(raw.receivedAt ?? raw.received_at) ?? new Date().toISOString(),
  };
}

function parseNotificationTapEvent(
  raw: Record<string, unknown> | null,
  fallbackLaunchMode: PushLaunchMode,
): PushNotificationTapEvent | null {
  if (!raw) {
    return null;
  }
  const rawLaunchMode = raw.launchMode ?? raw.launch_mode;
  const launchMode: PushLaunchMode =
    rawLaunchMode === 'cold_launch' || rawLaunchMode === 'warm_tap'
      ? rawLaunchMode
      : fallbackLaunchMode;
  return {
    ...parseNotificationPayload(raw),
    notificationId: optionalString(raw.notificationId ?? raw.notification_id),
    launchMode,
    tappedAt: optionalString(raw.tappedAt ?? raw.tapped_at) ?? new Date().toISOString(),
  };
}

/**
 * Returns `true` when the native `OutpostPush` module is linked into this runtime.
 */
export function isOutpostPushAvailable(): boolean {
  return getNativeModule() !== null;
}

/**
 * Creates a bridge over the native `OutpostPush` module with safe JS fallback
 * stubs when the native module is absent (Expo Go, Node, Jest, or builds without
 * native push linking).
 */
export function createNativeOutpostPushBridge(): OutpostPushBridge {
  return {
    isAvailable(): boolean {
      return isOutpostPushAvailable();
    },

    async signRegistration(input: SignPushRegistrationInput): Promise<SignPushRegistrationResult> {
      const valid = validateSignRegistrationInput(input);
      const native = getNativeModule();
      if (!native) {
        throw new OutpostPushUnavailableError('signRegistration');
      }
      const raw = await native.signRegistration({
        platform: valid.platform,
        deviceToken: valid.deviceToken,
        appId: valid.appId,
      });
      return parseSignRegistrationResult(raw);
    },

    async signChallenge(input: SignPushChallengeInput): Promise<SignPushChallengeResult> {
      const valid = validateSignChallengeInput(input);
      const native = getNativeModule();
      if (!native) {
        throw new OutpostPushUnavailableError('signChallenge');
      }
      const raw = await native.signChallenge({
        challengeNonce: valid.challengeNonce,
        deviceToken: valid.deviceToken,
        instanceIdHash: valid.instanceIdHash,
      });
      return parseSignChallengeResult(raw);
    },

    async setPendingChallengeContext(context: PendingChallengeContext | null): Promise<void> {
      const valid = context === null ? null : validatePendingChallengeContext(context);
      const native = getNativeModule();
      if (!native || typeof native.setPendingChallengeContext !== 'function') {
        return;
      }
      await native.setPendingChallengeContext(
        valid
          ? {
              deviceId: valid.deviceId,
              instanceIdHash: valid.instanceIdHash,
              deviceToken: valid.deviceToken,
            }
          : null,
      );
    },

    async getPushTokenInfo(): Promise<PushTokenInfo | null> {
      const native = getNativeModule();
      if (!native) {
        return null;
      }
      const raw = await native.getPushTokenInfo();
      return parsePushTokenInfo(raw);
    },

    async getPushTokenStatus(options?: { readonly refresh?: boolean }): Promise<PushTokenStatus> {
      const native = getNativeModule();
      if (!native) {
        return {
          status: 'unavailable',
          reason: 'native_module_unavailable',
          permanent: true,
          message: 'The outpost-push native module is not linked in this build.',
        };
      }
      if (typeof native.getPushTokenStatus === 'function') {
        const raw = await native.getPushTokenStatus(Boolean(options?.refresh));
        return parsePushTokenStatus(raw);
      }
      const info = parsePushTokenInfo(await native.getPushTokenInfo());
      if (info) {
        return { status: 'ok', info };
      }
      return {
        status: 'unavailable',
        reason: 'token_fetch_failed',
        permanent: false,
      };
    },

    async getApnsEnvironment(): Promise<ApnsEnvironment | null> {
      const native = getNativeModule();
      if (!native) {
        return null;
      }
      if (typeof native.getApnsEnvironment === 'function') {
        return parseApnsEnvironment(await native.getApnsEnvironment());
      }
      const info = await native.getPushTokenInfo();
      return parsePushTokenInfo(info)?.apnsEnvironment ?? null;
    },

    async sweepDelivered(): Promise<SweepDeliveredResult> {
      const native = getNativeModule();
      if (!native) {
        return {
          status: 'unavailable',
          checkedCount: 0,
          removedCount: 0,
          badge: null,
        };
      }
      const raw = await native.sweepDelivered();
      return parseSweepDeliveredResult(raw);
    },

    async setBadgeCount(count: number): Promise<boolean> {
      const validCount = validateBadgeCount(count);
      const native = getNativeModule();
      if (!native) {
        return false;
      }
      return Boolean(await native.setBadgeCount(validCount));
    },

    async clearAllNotificationsAndBadge(): Promise<void> {
      const native = getNativeModule();
      if (!native) {
        return;
      }
      await native.clearAllNotificationsAndBadge();
    },

    async wipeDevicePushKey(): Promise<void> {
      const native = getNativeModule();
      if (!native) {
        return;
      }
      await native.wipeDevicePushKey();
    },

    async getInitialNotificationTap(): Promise<PushNotificationTapEvent | null> {
      const native = getNativeModule();
      if (!native) {
        return null;
      }
      const raw = await native.getInitialNotificationTap();
      return parseNotificationTapEvent(raw, 'cold_launch');
    },

    async openNotificationSettings(): Promise<boolean> {
      const native = getNativeModule();
      if (!native || typeof native.openNotificationSettings !== 'function') {
        return false;
      }
      return Boolean(await native.openNotificationSettings());
    },

    addForegroundPushAlertListener(
      listener: (event: ForegroundPushAlertEvent) => void,
    ): PushEventSubscription {
      const native = getNativeModule();
      if (!native) {
        return NOOP_SUBSCRIPTION;
      }
      return native.addListener(FOREGROUND_PUSH_ALERT_EVENT, (raw) => {
        listener(parseForegroundPushAlertEvent(raw));
      });
    },

    addNotificationTapListener(
      listener: (event: PushNotificationTapEvent) => void,
    ): PushEventSubscription {
      const native = getNativeModule();
      if (!native) {
        return NOOP_SUBSCRIPTION;
      }
      return native.addListener(NOTIFICATION_TAP_EVENT, (raw) => {
        const parsed = parseNotificationTapEvent(raw, 'warm_tap');
        if (parsed) {
          listener(parsed);
        }
      });
    },

    addChallengeVerifiedListener(
      listener: (event: PushChallengeVerifiedEvent) => void,
    ): PushEventSubscription {
      const native = getNativeModule();
      if (!native) {
        return NOOP_SUBSCRIPTION;
      }
      return native.addListener(CHALLENGE_VERIFIED_EVENT, (raw) => {
        const parsed = parseChallengeVerifiedEvent(raw);
        if (parsed) {
          listener(parsed);
        }
      });
    },

    addPushTokenListener(listener: (event: PushTokenEvent) => void): PushEventSubscription {
      const native = getNativeModule();
      if (!native) {
        return NOOP_SUBSCRIPTION;
      }
      return native.addListener(PUSH_TOKEN_EVENT, (raw) => {
        const parsed = parsePushTokenInfo(raw);
        if (parsed) {
          listener(parsed);
        }
      });
    },

    addPushTokenErrorListener(
      listener: (event: PushTokenErrorEvent) => void,
    ): PushEventSubscription {
      const native = getNativeModule();
      if (!native) {
        return NOOP_SUBSCRIPTION;
      }
      return native.addListener(PUSH_TOKEN_ERROR_EVENT, (raw) => {
        listener(parsePushTokenError(raw));
      });
    },
  };
}

const defaultBridge = createNativeOutpostPushBridge();

export function signRegistration(
  input: SignPushRegistrationInput,
): Promise<SignPushRegistrationResult> {
  return defaultBridge.signRegistration(input);
}

export function signChallenge(
  input: SignPushChallengeInput,
): Promise<SignPushChallengeResult> {
  return defaultBridge.signChallenge(input);
}

export function setPendingChallengeContext(
  context: PendingChallengeContext | null,
): Promise<void> {
  return defaultBridge.setPendingChallengeContext(context);
}

export function getPushTokenInfo(): Promise<PushTokenInfo | null> {
  return defaultBridge.getPushTokenInfo();
}

export function getPushTokenStatus(options?: {
  readonly refresh?: boolean;
}): Promise<PushTokenStatus> {
  return defaultBridge.getPushTokenStatus(options);
}

export function getApnsEnvironment(): Promise<ApnsEnvironment | null> {
  return defaultBridge.getApnsEnvironment();
}

export function sweepDelivered(): Promise<SweepDeliveredResult> {
  return defaultBridge.sweepDelivered();
}

export function setBadgeCount(count: number): Promise<boolean> {
  return defaultBridge.setBadgeCount(count);
}

export function clearAllNotificationsAndBadge(): Promise<void> {
  return defaultBridge.clearAllNotificationsAndBadge();
}

export function wipeDevicePushKey(): Promise<void> {
  return defaultBridge.wipeDevicePushKey();
}

export function getInitialNotificationTap(): Promise<PushNotificationTapEvent | null> {
  return defaultBridge.getInitialNotificationTap();
}

export function openNotificationSettings(): Promise<boolean> {
  return defaultBridge.openNotificationSettings();
}

export function addForegroundPushAlertListener(
  listener: (event: ForegroundPushAlertEvent) => void,
): PushEventSubscription {
  return defaultBridge.addForegroundPushAlertListener(listener);
}

export function addNotificationTapListener(
  listener: (event: PushNotificationTapEvent) => void,
): PushEventSubscription {
  return defaultBridge.addNotificationTapListener(listener);
}

export function addChallengeVerifiedListener(
  listener: (event: PushChallengeVerifiedEvent) => void,
): PushEventSubscription {
  return defaultBridge.addChallengeVerifiedListener(listener);
}

export function addPushTokenListener(
  listener: (event: PushTokenEvent) => void,
): PushEventSubscription {
  return defaultBridge.addPushTokenListener(listener);
}

export function addPushTokenErrorListener(
  listener: (event: PushTokenErrorEvent) => void,
): PushEventSubscription {
  return defaultBridge.addPushTokenErrorListener(listener);
}
