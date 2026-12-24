import type {
  ApnsEnvironment,
  ForegroundPushAlertEvent,
  OutpostPushBridge,
  PendingChallengeContext,
  PushChallengeVerifiedEvent,
  PushEventSubscription,
  PushNotificationTapEvent,
  PushTokenErrorEvent,
  PushTokenEvent,
  PushTokenInfo,
  PushTokenStatus,
  SignPushChallengeInput,
  SignPushChallengeResult,
  SignPushRegistrationInput,
  SignPushRegistrationResult,
  SweepDeliveredResult,
} from './types';

export interface MemoryOutpostPushBridgeOptions {
  readonly available?: boolean;
  readonly initialTokenInfo?: PushTokenInfo | null;
  readonly initialTokenStatus?: PushTokenStatus | null;
  readonly initialColdLaunchTap?: PushNotificationTapEvent | null;
  readonly initialBadgeCount?: number;
  readonly onRefreshPushToken?: () => PushTokenStatus | Promise<PushTokenStatus>;
  readonly onSweepDelivered?: () => SweepDeliveredResult | Promise<SweepDeliveredResult>;
  readonly onOpenNotificationSettings?: () => boolean | Promise<boolean>;
}

export interface MemoryOutpostPushBridge extends OutpostPushBridge {
  setTokenInfo(tokenInfo: PushTokenInfo | null): void;
  setTokenStatus(status: PushTokenStatus | null): void;
  getBadgeCountSnapshot(): number;
  getPendingChallengeContextSnapshot(): PendingChallengeContext | null;
  emitForegroundPushAlert(event: ForegroundPushAlertEvent): void;
  emitNotificationTap(event: PushNotificationTapEvent): void;
  emitChallengeVerified(event: PushChallengeVerifiedEvent): void;
  emitPushToken(event: PushTokenEvent): void;
  emitPushTokenError(event: PushTokenErrorEvent): void;
  setColdLaunchTap(event: PushNotificationTapEvent | null): void;
}

function encodeBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  const base64 =
    typeof btoa === 'function'
      ? btoa(binary)
      : Buffer.from(bytes).toString('base64');
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Pure-JS in-memory reference bridge for `outpost-push` used in unit and RNTL
 * tests without linking native iOS/Android modules.
 */
export function createMemoryOutpostPushBridge(
  options: MemoryOutpostPushBridgeOptions = {},
): MemoryOutpostPushBridge {
  const available = options.available ?? true;
  let keyGeneration = 1;
  let keyCounter = 0;
  let tokenInfo: PushTokenInfo | null =
    options.initialTokenStatus?.status === 'ok'
      ? options.initialTokenStatus.info
      : (options.initialTokenInfo ?? null);
  let customTokenStatus: PushTokenStatus | null = options.initialTokenStatus ?? null;
  let coldLaunchTap: PushNotificationTapEvent | null = options.initialColdLaunchTap ?? null;
  let badgeCount = options.initialBadgeCount ?? 0;
  let pendingChallengeContext: PendingChallengeContext | null = null;

  const foregroundListeners = new Set<(event: ForegroundPushAlertEvent) => void>();
  const tapListeners = new Set<(event: PushNotificationTapEvent) => void>();
  const challengeVerifiedListeners = new Set<(event: PushChallengeVerifiedEvent) => void>();
  const pushTokenListeners = new Set<(event: PushTokenEvent) => void>();
  const pushTokenErrorListeners = new Set<(event: PushTokenErrorEvent) => void>();

  const currentPublicKey = () => encodeBase64Url(`outpost-memory-es256-pub-v${keyGeneration}`);

  const bridge: MemoryOutpostPushBridge = {
    isAvailable(): boolean {
      return available;
    },

    async signRegistration(input: SignPushRegistrationInput): Promise<SignPushRegistrationResult> {
      keyCounter += 1;
      const counter = keyCounter;
      return {
        devicePublicKeyAlg: 'ES256',
        devicePublicKey: currentPublicKey(),
        keyCounter: counter,
        deviceSignature: encodeBase64Url(
          `reg:v${keyGeneration}:${input.platform}:${input.deviceToken}:${input.appId}:${counter}`,
        ),
      };
    },

    async signChallenge(input: SignPushChallengeInput): Promise<SignPushChallengeResult> {
      return {
        devicePublicKeyAlg: 'ES256',
        devicePublicKey: currentPublicKey(),
        deviceSignature: encodeBase64Url(
          `chal:v${keyGeneration}:${input.challengeNonce}:${input.deviceToken}:${input.instanceIdHash}`,
        ),
      };
    },

    async setPendingChallengeContext(context: PendingChallengeContext | null): Promise<void> {
      pendingChallengeContext = context ? { ...context } : null;
    },

    async getPushTokenInfo(): Promise<PushTokenInfo | null> {
      return tokenInfo ? { ...tokenInfo } : null;
    },

    async getPushTokenStatus(reqOptions?: { readonly refresh?: boolean }): Promise<PushTokenStatus> {
      if (!available) {
        return {
          status: 'unavailable',
          reason: 'native_module_unavailable',
          permanent: true,
          message: 'The outpost-push native module is not linked in this build.',
        };
      }
      if (reqOptions?.refresh && options.onRefreshPushToken) {
        const refreshed = await options.onRefreshPushToken();
        if (refreshed.status === 'ok') {
          tokenInfo = { ...refreshed.info };
          customTokenStatus = null;
          return { status: 'ok', info: { ...refreshed.info } };
        }
        tokenInfo = null;
        customTokenStatus = { ...refreshed };
        return { ...refreshed };
      }
      if (customTokenStatus) {
        return customTokenStatus.status === 'ok'
          ? { status: 'ok', info: { ...customTokenStatus.info } }
          : { ...customTokenStatus };
      }
      const info = await bridge.getPushTokenInfo();
      if (info) {
        return { status: 'ok', info };
      }
      return {
        status: 'unavailable',
        reason: 'firebase_not_configured',
        permanent: true,
        message: 'Push notifications are not configured in this build.',
      };
    },

    async getApnsEnvironment(): Promise<ApnsEnvironment | null> {
      return tokenInfo?.apnsEnvironment ?? null;
    },

    async sweepDelivered(): Promise<SweepDeliveredResult> {
      if (options.onSweepDelivered) {
        return options.onSweepDelivered();
      }
      return {
        status: 'ok',
        checkedCount: 0,
        removedCount: 0,
        badge: badgeCount,
      };
    },

    async setBadgeCount(count: number): Promise<boolean> {
      badgeCount = count;
      return true;
    },

    async clearAllNotificationsAndBadge(): Promise<void> {
      badgeCount = 0;
    },

    async wipeDevicePushKey(): Promise<void> {
      keyGeneration += 1;
      keyCounter = 0;
      pendingChallengeContext = null;
    },

    async getInitialNotificationTap(): Promise<PushNotificationTapEvent | null> {
      const next = coldLaunchTap;
      coldLaunchTap = null;
      return next ? { ...next } : null;
    },

    async openNotificationSettings(): Promise<boolean> {
      if (options.onOpenNotificationSettings) {
        return Boolean(await options.onOpenNotificationSettings());
      }
      return available;
    },

    addForegroundPushAlertListener(
      listener: (event: ForegroundPushAlertEvent) => void,
    ): PushEventSubscription {
      foregroundListeners.add(listener);
      return {
        remove() {
          foregroundListeners.delete(listener);
        },
      };
    },

    addNotificationTapListener(
      listener: (event: PushNotificationTapEvent) => void,
    ): PushEventSubscription {
      tapListeners.add(listener);
      return {
        remove() {
          tapListeners.delete(listener);
        },
      };
    },

    addChallengeVerifiedListener(
      listener: (event: PushChallengeVerifiedEvent) => void,
    ): PushEventSubscription {
      challengeVerifiedListeners.add(listener);
      return {
        remove() {
          challengeVerifiedListeners.delete(listener);
        },
      };
    },

    addPushTokenListener(listener: (event: PushTokenEvent) => void): PushEventSubscription {
      pushTokenListeners.add(listener);
      return {
        remove() {
          pushTokenListeners.delete(listener);
        },
      };
    },

    addPushTokenErrorListener(
      listener: (event: PushTokenErrorEvent) => void,
    ): PushEventSubscription {
      pushTokenErrorListeners.add(listener);
      return {
        remove() {
          pushTokenErrorListeners.delete(listener);
        },
      };
    },

    setTokenInfo(next: PushTokenInfo | null): void {
      tokenInfo = next ? { ...next } : null;
      customTokenStatus = null;
    },

    setTokenStatus(next: PushTokenStatus | null): void {
      if (!next) {
        customTokenStatus = null;
        return;
      }
      if (next.status === 'ok') {
        tokenInfo = { ...next.info };
        customTokenStatus = null;
      } else {
        tokenInfo = null;
        customTokenStatus = { ...next };
      }
    },

    getBadgeCountSnapshot(): number {
      return badgeCount;
    },

    getPendingChallengeContextSnapshot(): PendingChallengeContext | null {
      return pendingChallengeContext ? { ...pendingChallengeContext } : null;
    },

    emitForegroundPushAlert(event: ForegroundPushAlertEvent): void {
      for (const listener of [...foregroundListeners]) {
        listener(event);
      }
    },

    emitNotificationTap(event: PushNotificationTapEvent): void {
      for (const listener of [...tapListeners]) {
        listener(event);
      }
    },

    emitChallengeVerified(event: PushChallengeVerifiedEvent): void {
      for (const listener of [...challengeVerifiedListeners]) {
        listener(event);
      }
    },

    emitPushToken(event: PushTokenEvent): void {
      tokenInfo = { ...event };
      customTokenStatus = null;
      for (const listener of [...pushTokenListeners]) {
        listener(event);
      }
    },

    emitPushTokenError(event: PushTokenErrorEvent): void {
      tokenInfo = null;
      customTokenStatus = { status: 'unavailable', ...event };
      for (const listener of [...pushTokenErrorListeners]) {
        listener(event);
      }
    },

    setColdLaunchTap(event: PushNotificationTapEvent | null): void {
      coldLaunchTap = event ? { ...event } : null;
    },
  };

  return bridge;
}
