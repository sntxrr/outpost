import type {
  ApnsEnvironment,
  ForegroundPushAlertEvent,
  OutpostPushBridge,
  PendingChallengeContext,
  PushEventSubscription,
  PushNotificationTapEvent,
  PushTokenInfo,
  SignPushChallengeInput,
  SignPushChallengeResult,
  SignPushRegistrationInput,
  SignPushRegistrationResult,
  SweepDeliveredResult,
} from './types';

export interface MemoryOutpostPushBridgeOptions {
  readonly available?: boolean;
  readonly initialTokenInfo?: PushTokenInfo | null;
  readonly initialColdLaunchTap?: PushNotificationTapEvent | null;
  readonly initialBadgeCount?: number;
  readonly onSweepDelivered?: () => SweepDeliveredResult | Promise<SweepDeliveredResult>;
  readonly onOpenNotificationSettings?: () => boolean | Promise<boolean>;
}

export interface MemoryOutpostPushBridge extends OutpostPushBridge {
  setTokenInfo(tokenInfo: PushTokenInfo | null): void;
  getBadgeCountSnapshot(): number;
  getPendingChallengeContextSnapshot(): PendingChallengeContext | null;
  emitForegroundPushAlert(event: ForegroundPushAlertEvent): void;
  emitNotificationTap(event: PushNotificationTapEvent): void;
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
  let tokenInfo: PushTokenInfo | null = options.initialTokenInfo ?? null;
  let coldLaunchTap: PushNotificationTapEvent | null = options.initialColdLaunchTap ?? null;
  let badgeCount = options.initialBadgeCount ?? 0;
  let pendingChallengeContext: PendingChallengeContext | null = null;

  const foregroundListeners = new Set<(event: ForegroundPushAlertEvent) => void>();
  const tapListeners = new Set<(event: PushNotificationTapEvent) => void>();

  const currentPublicKey = () => encodeBase64Url(`outpost-memory-es256-pub-v${keyGeneration}`);

  return {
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

    setTokenInfo(next: PushTokenInfo | null): void {
      tokenInfo = next ? { ...next } : null;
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

    setColdLaunchTap(event: PushNotificationTapEvent | null): void {
      coldLaunchTap = event ? { ...event } : null;
    },
  };
}
