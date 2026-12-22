import type { AuthCredentialRecord } from '../../../src/core/contracts';
import {
  DEFAULT_ACCESS_TOKEN_LEEWAY_SECONDS,
  DEFAULT_MOBILE_PROTOCOL_REVISION,
  type NativeAuthStoreBridge,
  type NativeCredentialReadResult,
  type NativeRefreshOptions,
  type NativeRefreshResult,
  type NativeSignInMarker,
  type SharedAppLockMetadata,
  type SharedCapabilitiesMetadata,
  type SharedDriveFolderSnapshot,
} from './types';

export interface MemoryAuthStoreBridgeOptions {
  readonly initialRecord?: AuthCredentialRecord | null;
  readonly initialSignInMarker?: NativeSignInMarker;
  readonly initialInstallMarker?: boolean;
  /** Optional simulated unreadable-credential error returned until credentials are cleared or overwritten. */
  readonly initialUnreadableError?: { readonly message: string; readonly code?: string } | null;
  /** Optional simulated temporary unavailability (e.g., locked device before first unlock). */
  readonly initialTemporarilyUnavailableError?: {
    readonly message: string;
    readonly code?: string;
  } | null;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly generateAttemptId?: () => string;
  /**
   * Optional test hook invoked immediately AFTER persisting `pending_attempt_id`
   * and BEFORE sending `POST /api/v1/oauth/token` (e.g. to simulate a mid-refresh kill).
   */
  readonly onBeforeRefreshRequest?: (record: AuthCredentialRecord) => void | Promise<void>;
}

const DEFINITIVE_OAUTH_ERRORS = new Set([
  'invalid_grant',
  'invalid_client',
  'invalid_scope',
  'unauthorized_client',
]);

function defaultGenerateAttemptId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID().toLowerCase();
  }
  const random = Math.random().toString(16).slice(2);
  return `att_${Date.now().toString(16)}_${random}`;
}

function normalizeAllowedBaseUrl(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol === 'https:') {
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  }
  if (protocol === 'http:') {
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '127.0.0.1' ||
      host === '[::1]' ||
      host === '::1'
    ) {
      return parsed.origin + parsed.pathname.replace(/\/+$/, '');
    }
  }
  return null;
}

function isTokenStillValid(
  accessExpiresAt: string,
  nowMs: number,
  leewaySeconds: number,
): boolean {
  const expiresMs = Date.parse(accessExpiresAt);
  if (!Number.isFinite(expiresMs)) {
    return false;
  }
  return expiresMs - nowMs > leewaySeconds * 1000;
}

function parseJsonSafely(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export interface MemoryAuthStoreBridge extends NativeAuthStoreBridge {
  /** Test helper to simulate Keychain/Keystore corruption or key invalidation. */
  simulateUnreadable(message?: string, code?: string): void;
  /** Test helper to simulate transient locked-device/Keychain unavailability (e.g. -25308). */
  simulateTemporarilyUnavailable(message?: string, code?: string): void;
  /** Clears a simulated temporary unavailability without modifying stored credentials. */
  clearTemporarilyUnavailable(): void;
  /** Test helper to inspect the raw persisted record without going through refresh. */
  peekRecord(): AuthCredentialRecord | null;
}

/**
 * Pure TypeScript reference implementation of `NativeAuthStoreBridge`.
 * Mirrors the exact serialization, `pending_attempt_id` persistence, `app_too_old`
 * preservation, definitive-vs-transient classification, and marker semantics of the
 * Swift (iOS) and Kotlin (Android) native modules for Jest and Node integration tests.
 */
export function createMemoryAuthStoreBridge(
  options: MemoryAuthStoreBridgeOptions = {},
): MemoryAuthStoreBridge {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now());
  const generateAttemptId = options.generateAttemptId ?? defaultGenerateAttemptId;

  let storedRecord: AuthCredentialRecord | null = options.initialRecord
    ? { ...options.initialRecord }
    : null;
  let unreadableError: { readonly message: string; readonly code?: string } | null =
    options.initialUnreadableError ?? null;
  let temporarilyUnavailableError: { readonly message: string; readonly code?: string } | null =
    options.initialTemporarilyUnavailableError ?? null;
  let signInMarker: NativeSignInMarker =
    options.initialSignInMarker ??
    (storedRecord
      ? {
          signedIn: true,
          instanceUrl: storedRecord.instanceUrl,
          familyId: storedRecord.familyId,
          updatedAt: new Date(now()).toISOString(),
        }
      : { signedIn: false });
  let installMarker = options.initialInstallMarker ?? false;
  let sharedCapabilities: SharedCapabilitiesMetadata | null = null;
  let sharedAppLock: SharedAppLockMetadata = { appLockEnabled: false };
  let sharedDriveFolders: SharedDriveFolderSnapshot | null = null;

  // Strict FIFO async lock mirroring iOS flock + NSLock / Android ReentrantLock.
  let lockChain: Promise<void> = Promise.resolve();
  async function withLock<T>(
    fn: () => Promise<T>,
    timeout?: { readonly ms: number; readonly onTimeout: () => T },
  ): Promise<T> {
    const previous = lockChain;
    let release!: () => void;
    lockChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    if (timeout) {
      // Mirrors the native bounded wait (`flock` LOCK_NB polling / `tryLock`).
      let timer: ReturnType<typeof setTimeout> | undefined;
      const acquired = await Promise.race([
        previous.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), Math.max(0, timeout.ms));
        }),
      ]);
      clearTimeout(timer);
      if (!acquired) {
        // Keep FIFO order for later waiters: hand our slot on once the holder lets go.
        void previous.then(release);
        return timeout.onTimeout();
      }
    } else {
      await previous;
    }
    try {
      return await fn();
    } finally {
      release();
    }
  }

  return {
    simulateUnreadable(message = 'Stored credentials could not be decrypted', code = 'decrypt_failed') {
      unreadableError = { message, code };
    },

    simulateTemporarilyUnavailable(
      message = 'Keychain interaction not allowed while device is locked',
      code = 'keychain_-25308',
    ) {
      temporarilyUnavailableError = { message, code };
    },

    clearTemporarilyUnavailable() {
      temporarilyUnavailableError = null;
    },

    peekRecord() {
      return storedRecord ? { ...storedRecord } : null;
    },

    async readCredentials(): Promise<NativeCredentialReadResult> {
      return withLock(async () => {
        if (temporarilyUnavailableError) {
          return {
            status: 'temporarily_unavailable',
            message: temporarilyUnavailableError.message,
            code: temporarilyUnavailableError.code,
          };
        }
        if (unreadableError) {
          return {
            status: 'unreadable',
            message: unreadableError.message,
            code: unreadableError.code,
          };
        }
        if (!storedRecord) {
          return { status: 'empty' };
        }
        return { status: 'ok', record: { ...storedRecord } };
      });
    },

    async saveCredentials(record: AuthCredentialRecord): Promise<void> {
      return withLock(async () => {
        unreadableError = null;
        temporarilyUnavailableError = null;
        const preservedUserId =
          signInMarker.signedIn &&
          signInMarker.instanceUrl === record.instanceUrl &&
          signInMarker.familyId === record.familyId
            ? signInMarker.userId
            : undefined;
        storedRecord = { ...record };
        signInMarker = {
          signedIn: true,
          instanceUrl: record.instanceUrl,
          familyId: record.familyId,
          ...(preservedUserId ? { userId: preservedUserId } : {}),
          updatedAt: new Date(now()).toISOString(),
        };
      });
    },

    async clearCredentials(): Promise<void> {
      return withLock(async () => {
        unreadableError = null;
        storedRecord = null;
        signInMarker = { signedIn: false };
        sharedCapabilities = null;
        sharedAppLock = { appLockEnabled: false };
        sharedDriveFolders = null;
      });
    },

    async getSignInMarker(): Promise<NativeSignInMarker> {
      return withLock(async () => ({ ...signInMarker }));
    },

    async updateSignInMarkerUserId(userId: string | null): Promise<void> {
      return withLock(async () => {
        if (!storedRecord) {
          return;
        }
        const trimmed = userId?.trim();
        signInMarker = {
          signedIn: true,
          instanceUrl: storedRecord.instanceUrl,
          familyId: storedRecord.familyId,
          ...(trimmed ? { userId: trimmed } : {}),
          updatedAt: new Date(now()).toISOString(),
        };
      });
    },

    async hasInstallMarker(): Promise<boolean> {
      return installMarker;
    },

    async writeInstallMarker(): Promise<void> {
      installMarker = true;
    },

    async getSharedCapabilities(): Promise<SharedCapabilitiesMetadata | null> {
      return sharedCapabilities
        ? { ...sharedCapabilities, capabilities: [...sharedCapabilities.capabilities] }
        : null;
    },

    async setSharedCapabilities(metadata: SharedCapabilitiesMetadata): Promise<void> {
      sharedCapabilities = {
        ...metadata,
        capabilities: [...new Set(metadata.capabilities)].sort(),
      };
    },

    async getSharedAppLock(): Promise<SharedAppLockMetadata> {
      return { ...sharedAppLock };
    },

    async setSharedAppLock(metadata: SharedAppLockMetadata): Promise<void> {
      sharedAppLock = { ...metadata };
    },

    async getSharedDriveFolders(): Promise<SharedDriveFolderSnapshot | null> {
      return sharedDriveFolders
        ? { ...sharedDriveFolders, folders: sharedDriveFolders.folders.map((f) => ({ ...f })) }
        : null;
    },

    async setSharedDriveFolders(snapshot: SharedDriveFolderSnapshot): Promise<void> {
      sharedDriveFolders = {
        ...snapshot,
        folders: snapshot.folders.map((f) => ({ ...f })),
      };
    },

    async clearSharedMetadata(): Promise<void> {
      sharedCapabilities = null;
      sharedAppLock = { appLockEnabled: false };
      sharedDriveFolders = null;
    },

    async refresh(refreshOptions: NativeRefreshOptions = {}): Promise<NativeRefreshResult> {
      return withLock<NativeRefreshResult>(async () => {
        if (temporarilyUnavailableError) {
          return {
            status: 'transient_error',
            message: temporarilyUnavailableError.message,
            errorCode: temporarilyUnavailableError.code,
          };
        }
        if (unreadableError) {
          return {
            status: 'terminal_rejected',
            reason: 'unreadable_credentials',
            message: unreadableError.message,
            errorCode: unreadableError.code,
          };
        }
        if (!storedRecord) {
          return { status: 'no_credentials' };
        }

        const leewaySeconds =
          refreshOptions.leewaySeconds ?? DEFAULT_ACCESS_TOKEN_LEEWAY_SECONDS;
        const staleAccessToken = refreshOptions.staleAccessToken ?? null;
        const force = Boolean(refreshOptions.force);
        const nowMs = now();

        const hasPendingAttempt =
          typeof storedRecord.pendingAttemptId === 'string' &&
          storedRecord.pendingAttemptId.trim().length > 0;

        const tokenChangedSinceCallerFailed =
          staleAccessToken !== null &&
          staleAccessToken.length > 0 &&
          storedRecord.accessToken !== staleAccessToken;

        const currentAccessValid =
          storedRecord.accessToken.length > 0 &&
          isTokenStillValid(storedRecord.accessExpiresAt, nowMs, leewaySeconds);

        // If no previous refresh is pending AND either another caller already rotated away
        // from the stale access token or the current access token is still fresh (and not forced),
        // return the stored access token without hitting /api/v1/oauth/token.
        if (!hasPendingAttempt && currentAccessValid && (tokenChangedSinceCallerFailed || !force)) {
          return {
            status: 'ok',
            accessToken: storedRecord.accessToken,
            accessExpiresAt: storedRecord.accessExpiresAt,
            familyId: storedRecord.familyId,
          };
        }

        const baseUrl = normalizeAllowedBaseUrl(storedRecord.instanceUrl);
        if (!baseUrl) {
          return {
            status: 'transient_error',
            message: 'Stored instance URL is not a valid HTTPS origin',
          };
        }

        // Persist pending_attempt_id BEFORE sending the HTTP refresh request so a crash
        // or lost reply can be safely retried within the server's 72-hour retry window.
        const attemptId = hasPendingAttempt
          ? storedRecord.pendingAttemptId!.trim()
          : generateAttemptId();

        if (!hasPendingAttempt) {
          storedRecord = {
            ...storedRecord,
            pendingAttemptId: attemptId,
          };
        }

        if (options.onBeforeRefreshRequest) {
          await options.onBeforeRefreshRequest({ ...storedRecord });
        }

        const protocolRevision =
          refreshOptions.protocolRevision ?? DEFAULT_MOBILE_PROTOCOL_REVISION;

        const form = new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: storedRecord.clientId,
          refresh_token: storedRecord.refreshToken,
          attempt_id: attemptId,
        });
        if (refreshOptions.deviceName) {
          form.set('device_name', refreshOptions.deviceName);
        }
        if (refreshOptions.devicePlatform) {
          form.set('device_platform', refreshOptions.devicePlatform);
        }
        if (refreshOptions.appVersion) {
          form.set('app_version', refreshOptions.appVersion);
        }

        const requestStartedMs = now();
        let response: Response;
        try {
          response = await fetchImpl(`${baseUrl}/api/v1/oauth/token`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Accept: 'application/json',
              'X-Outpost-Mobile-Protocol': String(protocolRevision),
            },
            body: form.toString(),
          });
        } catch (error) {
          return {
            status: 'transient_error',
            message: error instanceof Error ? error.message : 'Network error during token refresh',
          };
        }

        const bodyText = await response.text().catch(() => '');
        const parsed = parseJsonSafely(bodyText);

        // 1. app_too_old: refused BEFORE token validation; preserve credentials & pending_attempt_id.
        const errorField =
          typeof parsed?.error === 'string'
            ? parsed.error
            : typeof parsed?.code === 'string'
              ? parsed.code
              : undefined;

        if (response.status === 426 || errorField === 'app_too_old') {
          const minRev =
            typeof parsed?.min_mobile_protocol_revision === 'number'
              ? parsed.min_mobile_protocol_revision
              : undefined;
          return {
            status: 'app_too_old',
            minMobileProtocolRevision: minRev,
          };
        }

        // 2. Success: atomically store new tokens & clear pending_attempt_id.
        if (response.ok) {
          const accessToken =
            typeof parsed?.access_token === 'string' ? parsed.access_token.trim() : '';
          const refreshToken =
            typeof parsed?.refresh_token === 'string' ? parsed.refresh_token.trim() : '';
          const expiresIn =
            typeof parsed?.expires_in === 'number' &&
            Number.isFinite(parsed.expires_in) &&
            parsed.expires_in > 0
              ? parsed.expires_in
              : null;

          if (!accessToken || !refreshToken || expiresIn === null) {
            return {
              status: 'transient_error',
              message: 'Malformed token response from Instance',
              httpStatus: response.status,
            };
          }

          const familyId =
            typeof parsed?.family_id === 'string' && parsed.family_id.trim().length > 0
              ? parsed.family_id.trim()
              : storedRecord.familyId;
          const accessExpiresAt = new Date(requestStartedMs + expiresIn * 1000).toISOString();

          const preservedUserId =
            signInMarker.signedIn &&
            signInMarker.instanceUrl === storedRecord.instanceUrl &&
            signInMarker.familyId === familyId
              ? signInMarker.userId
              : undefined;
          storedRecord = {
            ...storedRecord,
            familyId,
            refreshToken,
            accessToken,
            accessExpiresAt,
            pendingAttemptId: null,
          };
          signInMarker = {
            signedIn: true,
            instanceUrl: storedRecord.instanceUrl,
            familyId,
            ...(preservedUserId ? { userId: preservedUserId } : {}),
            updatedAt: new Date(now()).toISOString(),
          };

          return {
            status: 'ok',
            accessToken,
            accessExpiresAt,
            familyId,
          };
        }

        // 3. Definitive OAuth rejection (400 invalid_grant / invalid_client / invalid_scope / unauthorized_client).
        if (response.status === 400 && errorField && DEFINITIVE_OAUTH_ERRORS.has(errorField)) {
          storedRecord = null;
          signInMarker = { signedIn: false };
          sharedCapabilities = null;
          sharedAppLock = { appLockEnabled: false };
          sharedDriveFolders = null;
          return {
            status: 'terminal_rejected',
            reason: 'refresh_rejected',
            errorCode: errorField,
            message:
              typeof parsed?.error_description === 'string'
                ? parsed.error_description
                : `Refresh token rejected (${errorField})`,
          };
        }

        // 4. Everything else (5xx, 429, 403 HTTPS required, proxy HTML) is transient;
        // keep stored credentials and pending_attempt_id intact for safe retry.
        return {
          status: 'transient_error',
          httpStatus: response.status,
          errorCode: errorField,
          message:
            typeof parsed?.error_description === 'string'
              ? parsed.error_description
              : `Token refresh failed with HTTP ${response.status}`,
        };
      }, refreshOptions.lockTimeoutMs !== undefined
        ? {
            ms: refreshOptions.lockTimeoutMs,
            onTimeout: (): NativeRefreshResult => ({
              status: 'transient_error',
              message: 'Another refresh is in progress; skipped this refresh.',
              errorCode: 'lock_timeout',
            }),
          }
        : undefined);
    },
  };
}
