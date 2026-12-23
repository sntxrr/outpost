export type PushPlatform = 'ios' | 'android';

export type ApnsEnvironment = 'development' | 'production';

/**
 * Hardware-backed ECDSA P-256 algorithm required by Push Relay `/v1/devices/register`
 * and `/v1/devices/verify` (supported natively on iOS 16+ Keychain/Secure Enclave and
 * Android 11+ Keystore).
 */
export type DevicePublicKeyAlgorithm = 'ES256';

export type PushEventType = 'mail' | 'mail_followup' | 'calendar_reminder' | 'task_reminder';

export type PushTargetKind = 'mail' | 'mail_followup' | 'calendar' | 'task';

export type PushLaunchMode = 'cold_launch' | 'warm_tap';

export interface SignPushRegistrationInput {
  readonly platform: PushPlatform;
  /** Raw APNs hex token (iOS) or FCM registration token (Android). */
  readonly deviceToken: string;
  /** iOS bundle identifier or Android application ID. */
  readonly appId: string;
}

export interface SignPushRegistrationResult {
  readonly devicePublicKeyAlg: DevicePublicKeyAlgorithm;
  /** Base64url-encoded ECDSA P-256 public key bytes. */
  readonly devicePublicKey: string;
  /** Strictly increasing monotonic counter persisted alongside the device keypair. */
  readonly keyCounter: number;
  /** Base64url-encoded signature over canonical `(platform, SHA-256(deviceToken), appId, keyCounter)`. */
  readonly deviceSignature: string;
}

export interface SignPushChallengeInput {
  readonly challengeNonce: string;
  readonly deviceToken: string;
  /** Hex SHA-256 of `relay_instance_id` returned by `POST /api/v1/push/mobile/devices`. */
  readonly instanceIdHash: string;
}

export interface SignPushChallengeResult {
  readonly devicePublicKeyAlg: DevicePublicKeyAlgorithm;
  /** Base64url-encoded ECDSA P-256 public key bytes. */
  readonly devicePublicKey: string;
  /** Base64url-encoded signature over canonical `(challengeNonce, SHA-256(deviceToken), instanceIdHash)`. */
  readonly deviceSignature: string;
}

/**
 * Pending registration context persisted for native silent `op: "challenge"` handling
 * so the AppDelegate subscriber / FirebaseMessagingService can verify `instance_id_hash`
 * before signing and calling `POST /api/v1/push/mobile/devices/{id}/verify`.
 */
export interface PendingChallengeContext {
  readonly deviceId: string;
  readonly instanceIdHash: string;
  readonly deviceToken: string;
}

export interface PushTokenInfo {
  readonly platform: PushPlatform;
  /** Raw APNs hex token (iOS) or FCM registration token (Android). */
  readonly token: string;
  /** APNs environment on iOS; `null` on Android. */
  readonly apnsEnvironment: ApnsEnvironment | null;
}

export type PushTokenUnavailableReason =
  | 'native_module_unavailable'
  | 'firebase_not_configured'
  | 'token_fetch_failed'
  | 'apns_environment_unsupported'
  | 'apns_registration_failed'
  | 'apns_token_pending';

export interface PushTokenError {
  readonly reason: PushTokenUnavailableReason;
  /**
   * True when this build or runtime environment cannot obtain a remote push
   * token (e.g. Android without `google-services.json`, iOS Simulator, missing
   * `aps-environment` entitlement, or unlinked native module).
   */
  readonly permanent: boolean;
  /** Optional platform error detail for transient failures. */
  readonly message?: string;
}

export type PushTokenStatus =
  | {
      readonly status: 'ok';
      readonly info: PushTokenInfo;
    }
  | ({
      readonly status: 'unavailable';
    } & PushTokenError);

export interface PushChallengeVerifiedEvent {
  readonly deviceId: string;
  readonly verifiedAt: string;
}

export type PushTokenEvent = PushTokenInfo;

export type PushTokenErrorEvent = PushTokenError;

export type SweepDeliveredStatus = 'ok' | 'unavailable' | 'unauthenticated' | 'error';

export interface SweepDeliveredResult {
  readonly status: SweepDeliveredStatus;
  readonly checkedCount: number;
  readonly removedCount: number;
  readonly badge?: number | null;
  readonly message?: string;
}

export interface PushNotificationPayload {
  readonly reference?: string | null;
  readonly collapseId?: string | null;
  readonly eventType?: PushEventType | null;
  readonly title?: string | null;
  readonly body?: string | null;
  readonly url?: string | null;
  readonly targetKind?: PushTargetKind | null;
  readonly targetId?: string | null;
  readonly occurrence?: string | null;
  readonly outpostTag?: string | null;
  readonly isFallback?: boolean;
}

export interface ForegroundPushAlertEvent extends PushNotificationPayload {
  readonly receivedAt: string;
}

export interface PushNotificationTapEvent extends PushNotificationPayload {
  /** OS notification identifier or tag when available. */
  readonly notificationId?: string | null;
  readonly launchMode: PushLaunchMode;
  readonly tappedAt: string;
}

export interface PushEventSubscription {
  remove(): void;
}

/**
 * Narrow native seam exposed by `outpost-push` (Swift on iOS, Kotlin on Android)
 * and mirrored by an in-memory bridge for deterministic Jest / Node tests.
 */
export interface OutpostPushBridge {
  isAvailable(): boolean;
  signRegistration(input: SignPushRegistrationInput): Promise<SignPushRegistrationResult>;
  signChallenge(input: SignPushChallengeInput): Promise<SignPushChallengeResult>;
  setPendingChallengeContext(context: PendingChallengeContext | null): Promise<void>;
  getPushTokenInfo(): Promise<PushTokenInfo | null>;
  getPushTokenStatus(options?: { readonly refresh?: boolean }): Promise<PushTokenStatus>;
  getApnsEnvironment(): Promise<ApnsEnvironment | null>;
  sweepDelivered(): Promise<SweepDeliveredResult>;
  setBadgeCount(count: number): Promise<boolean>;
  clearAllNotificationsAndBadge(): Promise<void>;
  wipeDevicePushKey(): Promise<void>;
  getInitialNotificationTap(): Promise<PushNotificationTapEvent | null>;
  openNotificationSettings(): Promise<boolean>;
  addForegroundPushAlertListener(
    listener: (event: ForegroundPushAlertEvent) => void,
  ): PushEventSubscription;
  addNotificationTapListener(
    listener: (event: PushNotificationTapEvent) => void,
  ): PushEventSubscription;
  addChallengeVerifiedListener(
    listener: (event: PushChallengeVerifiedEvent) => void,
  ): PushEventSubscription;
  addPushTokenListener(listener: (event: PushTokenEvent) => void): PushEventSubscription;
  addPushTokenErrorListener(
    listener: (event: PushTokenErrorEvent) => void,
  ): PushEventSubscription;
}
