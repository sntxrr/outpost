import {
  DEFAULT_ACCESS_TOKEN_LEEWAY_SECONDS,
  DEFAULT_MOBILE_PROTOCOL_REVISION,
  type NativeAuthStoreBridge,
  type NativeCredentialReadResult,
  type NativeRefreshOptions,
  type NativeSignInMarker,
  type SharedAppLockMetadata,
  type SharedCapabilitiesMetadata,
  type SharedDriveFolderSnapshot,
} from '../../modules/outpost-auth-store/src/types';
import { normalizeCapabilities } from './capabilities';
import type {
  AppTooOldDetails,
  AuthCredentialRecord,
  AuthSessionProvider,
  AuthSessionState,
  ProtocolCompatibilityStatus,
  RefreshTokenResult,
  TerminalWipeCallback,
  TerminalWipeEvent,
  TerminalWipeReason,
} from '../core/contracts';
import {
  DEFAULT_REVOKE_TIMEOUT_MS,
  revokeRefreshTokenBestEffort,
  runFreshInstallCheck,
  type FreshInstallCheckResult,
} from './fresh-install';

export const UNREADABLE_CREDENTIALS_MESSAGE =
  'Your saved sign-in could not be read on this device. Please sign in again.';

export type AuthSessionListener = (state: AuthSessionState) => void;

export type SignedInProtocolStatus = Exclude<
  ProtocolCompatibilityStatus,
  'server_too_old' | 'app_too_old'
>;

export interface SignedInSessionMetadata {
  readonly userId?: string;
  readonly isAdmin?: boolean;
  readonly protocolStatus?: SignedInProtocolStatus;
  readonly capabilities?: readonly string[];
  readonly serverVersion?: string;
}

export interface RefreshSessionOptions {
  readonly force?: boolean;
  readonly staleAccessToken?: string | null;
  /** See `NativeRefreshOptions.lockTimeoutMs`; omitted waits for the lock. */
  readonly lockTimeoutMs?: number;
}

/** `transient_error.errorCode` when another process held the refresh lock past `lockTimeoutMs`. */
export const AUTH_LOCK_TIMEOUT_ERROR_CODE = 'lock_timeout';

/**
 * Default TTL (ms) for the short-lived in-memory `{ accessToken, accessExpiresAt }`
 * cache in `createAuthStore`. Bounded further by `accessExpiresAt - leewaySeconds`
 * and cleared immediately on sign-out, wipe, refresh, expiry, unreadable recovery,
 * and app foreground resume.
 */
export const DEFAULT_ACCESS_TOKEN_CACHE_TTL_MS = 30_000;

export interface OutpostAuthStoreOptions {
  /** Native module bridge (defaults to the Expo `OutpostAuthStore` native module). */
  readonly bridge?: NativeAuthStoreBridge;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly protocolRevision?: number;
  readonly accessTokenLeewaySeconds?: number;
  /** Short-lived TTL (ms) for the in-memory access-token cache (default 30s; `0` disables). */
  readonly accessTokenCacheTtlMs?: number;
  readonly revokeTimeoutMs?: number;
  readonly deviceMetadata?: () => {
    readonly deviceName?: string | null;
    readonly devicePlatform?: string | null;
    readonly appVersion?: string | null;
  };
  /**
   * Optional wipe callback (typically wired to `TerminalWipeCoordinator.triggerWipe`
   * in `#1047`). Invoked on `user_sign_out`, `refresh_rejected`, `auth_revoked`,
   * and `unreadable_credentials`. Never invoked on `app_too_old` or transient errors.
   */
  readonly onTerminalWipe?: TerminalWipeCallback;
  /**
   * Optional hook invoked strictly BEFORE `bridge.clearCredentials()` on terminal
   * sign-out/revocation/unreadable paths so the durable wipe-in-progress marker is
   * always written before credentials are deleted (ADR-0036).
   */
  readonly onBeforeClearCredentials?: (event: TerminalWipeEvent) => void | Promise<void>;
  /**
   * Optional hook invoked strictly BEFORE `bridge.saveCredentials()` during a new
   * sign-in so any unfinished prior wipe marker is completed and cleared first.
   */
  readonly onBeforeSaveCredentials?: () => void | Promise<void>;
  /** Whether `initialize()` runs the first-launch fresh-install marker check (default `true`). */
  readonly enableFreshInstallCheck?: boolean;
}

export interface OutpostAuthStore extends AuthSessionProvider {
  getState(): AuthSessionState;
  subscribe(listener: AuthSessionListener): () => void;
  initialize(): Promise<AuthSessionState>;
  isCredentialsTemporarilyUnavailable(): boolean;
  getLastFreshInstallResult(): FreshInstallCheckResult | null;
  readStoredCredentials(): Promise<NativeCredentialReadResult>;
  getSignInMarker(): Promise<NativeSignInMarker>;
  getSharedCapabilities?(): Promise<SharedCapabilitiesMetadata | null>;
  setSharedCapabilities?(metadata: SharedCapabilitiesMetadata): Promise<void>;
  getSharedAppLock?(): Promise<SharedAppLockMetadata>;
  setSharedAppLock?(metadata: SharedAppLockMetadata): Promise<void>;
  getSharedDriveFolders?(): Promise<SharedDriveFolderSnapshot | null>;
  setSharedDriveFolders?(snapshot: SharedDriveFolderSnapshot): Promise<void>;
  setSignedInCredentials(
    record: AuthCredentialRecord,
    metadata?: SignedInSessionMetadata,
  ): Promise<void>;
  updateSessionMetadata(patch: SignedInSessionMetadata): void;
  markAppTooOld(details?: AppTooOldDetails): void;
  refreshSession(options?: RefreshSessionOptions): Promise<RefreshTokenResult>;
  /**
   * Sets a lock limit for every refresh that does not pass its own, including the
   * ones `getAccessToken` and 401 retries start. A background wakeup sets it so no
   * request it makes can wait on the foreground app's refresh past the limit.
   * Pass `null` to go back to waiting as long as needed.
   */
  setDefaultLockTimeout?(provider: (() => number | undefined) | null): void;
  handleExternalRevocation(reason: Extract<TerminalWipeReason, 'auth_revoked' | 'refresh_rejected'>): Promise<void>;
  clearLocalCredentials(): Promise<void>;
  /**
   * Immediately clears the short-lived in-memory `{ accessToken, accessExpiresAt }` cache
   * so the next `getAccessToken()` re-reads native storage (e.g. on foreground resume).
   */
  clearAccessTokenCache(): void;
}

export function isUnreadableCredentialsState(state: AuthSessionState): boolean {
  return state.status === 'signed_out' && state.reason === 'unreadable_credentials';
}

function isAccessTokenFresh(
  accessToken: string,
  accessExpiresAt: string,
  nowMs: number,
  leewaySeconds: number,
): boolean {
  if (!accessToken.trim()) {
    return false;
  }
  const expiresMs = Date.parse(accessExpiresAt);
  if (!Number.isFinite(expiresMs)) {
    return false;
  }
  return expiresMs - nowMs > leewaySeconds * 1000;
}

function createLazyNativeAuthStoreBridge(): NativeAuthStoreBridge {
  let cached: Promise<NativeAuthStoreBridge> | null = null;
  const load = () => {
    if (!cached) {
      cached = import('../../modules/outpost-auth-store/src').then((m) =>
        m.createNativeAuthStoreBridge(),
      );
    }
    return cached;
  };
  return {
    readCredentials: async () => (await load()).readCredentials(),
    saveCredentials: async (record) => (await load()).saveCredentials(record),
    clearCredentials: async () => (await load()).clearCredentials(),
    refresh: async (opts) => (await load()).refresh(opts),
    getSignInMarker: async () => (await load()).getSignInMarker(),
    updateSignInMarkerUserId: async (userId) => (await load()).updateSignInMarkerUserId?.(userId),
    hasInstallMarker: async () => (await load()).hasInstallMarker(),
    writeInstallMarker: async () => (await load()).writeInstallMarker(),
    getSharedCapabilities: async () => (await load()).getSharedCapabilities?.() ?? null,
    setSharedCapabilities: async (meta) => (await load()).setSharedCapabilities?.(meta),
    getSharedAppLock: async () => (await load()).getSharedAppLock?.() ?? { appLockEnabled: false },
    setSharedAppLock: async (meta) => (await load()).setSharedAppLock?.(meta),
    getSharedDriveFolders: async () => (await load()).getSharedDriveFolders?.() ?? null,
    setSharedDriveFolders: async (snap) => (await load()).setSharedDriveFolders?.(snap),
    clearSharedMetadata: async () => (await load()).clearSharedMetadata?.(),
  };
}

/**
 * TypeScript auth store adapter implementing `AuthSessionProvider` on top of the
 * `outpost-auth-store` native module (or an injectable `NativeAuthStoreBridge` in tests).
 */
export function createAuthStore(options: OutpostAuthStoreOptions = {}): OutpostAuthStore {
  const bridge = options.bridge ?? createLazyNativeAuthStoreBridge();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now());
  const protocolRevision = options.protocolRevision ?? DEFAULT_MOBILE_PROTOCOL_REVISION;
  const leewaySeconds = options.accessTokenLeewaySeconds ?? DEFAULT_ACCESS_TOKEN_LEEWAY_SECONDS;
  const accessTokenCacheTtlMs = Math.max(
    0,
    options.accessTokenCacheTtlMs ?? DEFAULT_ACCESS_TOKEN_CACHE_TTL_MS,
  );
  const revokeTimeoutMs = options.revokeTimeoutMs ?? DEFAULT_REVOKE_TIMEOUT_MS;
  const enableFreshInstallCheck = options.enableFreshInstallCheck ?? true;

  let currentState: AuthSessionState = { status: 'loading' };
  let lastFreshInstallResult: FreshInstallCheckResult | null = null;
  let credentialsTemporarilyUnavailable = false;
  const listeners = new Set<AuthSessionListener>();

  // Short-lived in-memory cache of `{ accessToken, accessExpiresAt }` only — never caches
  // `refreshToken` and never populates or reads while `pendingAttemptId` is non-empty.
  let cachedAccessToken: {
    readonly accessToken: string;
    readonly accessExpiresAt: string;
    readonly cachedAtMs: number;
  } | null = null;
  let accessTokenCacheEpoch = 0;
  // Counts active credential mutations (sign-out, revocation, save, wipe, refresh, boot).
  // While > 0, `getAccessToken()` neither reads from nor populates `cachedAccessToken`.
  let cacheMutationsInFlight = 0;

  function setState(next: AuthSessionState): void {
    currentState = next;
    for (const listener of [...listeners]) {
      listener(next);
    }
  }

  function currentInstanceContext(): {
    readonly instanceUrl?: string;
    readonly familyId?: string;
  } {
    if (currentState.status === 'signed_in') {
      return {
        instanceUrl: currentState.instanceUrl,
        familyId: currentState.familyId,
      };
    }
    if (currentState.status === 'app_too_old') {
      return { instanceUrl: currentState.instanceUrl };
    }
    return {};
  }

  async function notifyTerminalWipe(event: TerminalWipeEvent): Promise<void> {
    if (!options.onTerminalWipe) {
      return;
    }
    await options.onTerminalWipe(event);
  }

  async function notifyBeforeClearCredentials(event: TerminalWipeEvent): Promise<void> {
    if (!options.onBeforeClearCredentials) {
      return;
    }
    await options.onBeforeClearCredentials(event);
  }

  async function handleUnreadableCredentials(): Promise<void> {
    beginCacheMutation();
    try {
      const context = currentInstanceContext();
      credentialsTemporarilyUnavailable = false;
      const event: TerminalWipeEvent = {
        reason: 'unreadable_credentials',
        ...(context.instanceUrl ? { instanceUrl: context.instanceUrl } : {}),
        ...(context.familyId ? { familyId: context.familyId } : {}),
      };
      try {
        await notifyBeforeClearCredentials(event);
      } catch {
        // Best-effort marker write; still clear unreadable credentials and notify wipe.
      }
      try {
        await bridge.clearCredentials();
      } catch {
        // Best-effort cleanup; never hang or crash on unreadable credential recovery.
      }
      setState({ status: 'signed_out', reason: 'unreadable_credentials' });
      await notifyTerminalWipe(event);
    } finally {
      endCacheMutation();
    }
  }

  let defaultLockTimeout: (() => number | undefined) | null = null;
  let inFlightGetAccessToken: Promise<string | null> | null = null;

  function clearAccessTokenCache(options: { readonly invalidateInFlight?: boolean } = {}): void {
    cachedAccessToken = null;
    accessTokenCacheEpoch += 1;
    if (options.invalidateInFlight !== false) {
      inFlightGetAccessToken = null;
    }
  }

  function beginCacheMutation(options: { readonly invalidateInFlight?: boolean } = {}): void {
    cacheMutationsInFlight += 1;
    clearAccessTokenCache(options);
  }

  function endCacheMutation(options: { readonly invalidateInFlight?: boolean } = {}): void {
    cacheMutationsInFlight = Math.max(0, cacheMutationsInFlight - 1);
    clearAccessTokenCache(options);
  }

  function buildRefreshOptions(refreshOptions?: RefreshSessionOptions): NativeRefreshOptions {
    const deviceMeta = options.deviceMetadata?.();
    const lockTimeoutMs = refreshOptions?.lockTimeoutMs ?? defaultLockTimeout?.();
    return {
      force: refreshOptions?.force ?? false,
      staleAccessToken: refreshOptions?.staleAccessToken ?? null,
      leewaySeconds,
      protocolRevision,
      deviceName: deviceMeta?.deviceName ?? null,
      devicePlatform: deviceMeta?.devicePlatform ?? null,
      appVersion: deviceMeta?.appVersion ?? null,
      ...(lockTimeoutMs !== undefined ? { lockTimeoutMs: Math.max(0, Math.floor(lockTimeoutMs)) } : {}),
    };
  }

  async function performRefreshSession(
    refreshOptions: RefreshSessionOptions | undefined,
    invalidateInFlight: boolean,
  ): Promise<RefreshTokenResult> {
    beginCacheMutation({ invalidateInFlight });
    try {
      const contextBefore = currentInstanceContext();
      let nativeResult;
      try {
        nativeResult = await bridge.refresh(buildRefreshOptions(refreshOptions));
      } catch (error) {
        return { status: 'transient_error', error };
      }

      switch (nativeResult.status) {
        case 'ok': {
          if (currentState.status === 'signed_in') {
            if (currentState.familyId !== nativeResult.familyId) {
              setState({
                ...currentState,
                familyId: nativeResult.familyId,
              });
            }
          } else {
            const read = await bridge.readCredentials();
            if (read.status === 'ok') {
              setState({
                status: 'signed_in',
                instanceUrl: read.record.instanceUrl,
                familyId: nativeResult.familyId,
                protocolStatus: 'compatible',
                capabilities: [],
              });
            }
          }
          return {
            status: 'ok',
            accessToken: nativeResult.accessToken,
            accessExpiresAt: nativeResult.accessExpiresAt,
          };
        }

        case 'app_too_old': {
          // ADR-0037 / ADR-0036: preserve local credentials, pending_attempt_id,
          // shared sign-in marker, and databases untouched on app_too_old.
          let instanceUrl = contextBefore.instanceUrl ?? '';
          if (!instanceUrl) {
            const read = await bridge.readCredentials();
            if (read.status === 'ok') {
              instanceUrl = read.record.instanceUrl;
            }
          }
          setState({
            status: 'app_too_old',
            instanceUrl,
            minMobileProtocolRevision: nativeResult.minMobileProtocolRevision,
            serverVersion: nativeResult.serverVersion,
          });
          return {
            status: 'app_too_old',
            minMobileProtocolRevision: nativeResult.minMobileProtocolRevision,
            serverVersion: nativeResult.serverVersion,
          };
        }

        case 'terminal_rejected': {
          const reason: TerminalWipeReason = nativeResult.reason;
          const event: TerminalWipeEvent = {
            reason,
            ...(contextBefore.instanceUrl ? { instanceUrl: contextBefore.instanceUrl } : {}),
            ...(contextBefore.familyId ? { familyId: contextBefore.familyId } : {}),
          };
          try {
            await notifyBeforeClearCredentials(event);
          } catch {
            // Best-effort marker write before clearing credentials.
          }
          try {
            await bridge.clearCredentials();
          } catch {
            // Best-effort clear; native layer also clears on definitive rejection.
          }
          setState({ status: 'signed_out', reason });
          await notifyTerminalWipe(event);
          return {
            status: 'terminal_rejected',
            reason,
            error: nativeResult.message ? new Error(nativeResult.message) : undefined,
          };
        }

        case 'no_credentials': {
          // Finding #4: If this process was previously signed in (or app_too_old) and
          // credentials disappeared because another process (e.g. an extension or helper)
          // hit invalid_grant and cleared the Keychain, treat it as a terminal revocation
          // so local SQLite databases and file tiers are wiped immediately.
          if (currentState.status === 'signed_in' || currentState.status === 'app_too_old') {
            setState({ status: 'signed_out', reason: 'auth_revoked' });
            await notifyTerminalWipe({
              reason: 'auth_revoked',
              ...(contextBefore.instanceUrl ? { instanceUrl: contextBefore.instanceUrl } : {}),
              ...(contextBefore.familyId ? { familyId: contextBefore.familyId } : {}),
            });
            return {
              status: 'terminal_rejected',
              reason: 'auth_revoked',
              error: new Error('Stored credentials were revoked or cleared by another process'),
            };
          }
          if (currentState.status !== 'signed_out') {
            setState({ status: 'signed_out', reason: 'initial' });
          }
          // Returning transient_error rather than terminal_rejected avoids asking
          // callers to run a destructive wipe when the device is already signed out.
          return {
            status: 'transient_error',
            error: new Error('No stored credentials available to refresh'),
          };
        }

        case 'transient_error': {
          return {
            status: 'transient_error',
            error: new Error(nativeResult.message),
            errorCode: nativeResult.errorCode ?? null,
          };
        }
      }
    } finally {
      endCacheMutation({ invalidateInFlight });
    }
  }

  function refreshSession(
    refreshOptions?: RefreshSessionOptions,
  ): Promise<RefreshTokenResult> {
    return performRefreshSession(refreshOptions, true);
  }

  async function readFreshAccessToken(): Promise<string | null> {
    const readEpoch = accessTokenCacheEpoch;
    let read: NativeCredentialReadResult;
    try {
      read = await bridge.readCredentials();
    } catch {
      // Finding #2: Unexpected native bridge exceptions are transient — never wipe
      // user data on a temporary OS or IPC failure.
      return null;
    }

    if (read.status === 'temporarily_unavailable') {
      // Device locked before first unlock or temporary KeyStore/lock failure — do not wipe.
      return null;
    }

    if (read.status === 'empty') {
      clearAccessTokenCache();
      if (currentState.status === 'signed_in' || currentState.status === 'app_too_old') {
        const context = currentInstanceContext();
        setState({ status: 'signed_out', reason: 'auth_revoked' });
        await notifyTerminalWipe({
          reason: 'auth_revoked',
          ...(context.instanceUrl ? { instanceUrl: context.instanceUrl } : {}),
          ...(context.familyId ? { familyId: context.familyId } : {}),
        });
      }
      return null;
    }

    if (read.status === 'unreadable') {
      await handleUnreadableCredentials();
      return null;
    }

    const { record } = read;
    const hasPendingAttempt =
      typeof record.pendingAttemptId === 'string' && record.pendingAttemptId.trim().length > 0;
    const nowMs = now();

    if (
      !hasPendingAttempt &&
      isAccessTokenFresh(record.accessToken, record.accessExpiresAt, nowMs, leewaySeconds)
    ) {
      if (
        cacheMutationsInFlight === 0 &&
        accessTokenCacheTtlMs > 0 &&
        accessTokenCacheEpoch === readEpoch
      ) {
        cachedAccessToken = {
          accessToken: record.accessToken,
          accessExpiresAt: record.accessExpiresAt,
          cachedAtMs: nowMs,
        };
      }
      return record.accessToken;
    }

    cachedAccessToken = null;
    const refreshed = await performRefreshSession({ force: false }, false);
    if (refreshed.status === 'ok') {
      return refreshed.accessToken;
    }
    return null;
  }

  function getAccessToken(): Promise<string | null> {
    if (cacheMutationsInFlight === 0 && cachedAccessToken) {
      const nowMs = now();
      const withinTtl =
        accessTokenCacheTtlMs > 0 &&
        nowMs >= cachedAccessToken.cachedAtMs &&
        nowMs - cachedAccessToken.cachedAtMs < accessTokenCacheTtlMs;
      if (
        withinTtl &&
        isAccessTokenFresh(
          cachedAccessToken.accessToken,
          cachedAccessToken.accessExpiresAt,
          nowMs,
          leewaySeconds,
        )
      ) {
        return Promise.resolve(cachedAccessToken.accessToken);
      }
      cachedAccessToken = null;
    }
    if (inFlightGetAccessToken) {
      return inFlightGetAccessToken;
    }
    const run = readFreshAccessToken().finally(() => {
      if (inFlightGetAccessToken === run) {
        inFlightGetAccessToken = null;
      }
    });
    inFlightGetAccessToken = run;
    return run;
  }

  async function initialize(): Promise<AuthSessionState> {
    beginCacheMutation();
    try {
      if (enableFreshInstallCheck) {
        try {
          const freshResult = await runFreshInstallCheck({
            bridge,
            fetchImpl,
            revokeTimeoutMs,
          });
          lastFreshInstallResult = freshResult;
          if (freshResult.deferred) {
            // Storage is temporarily unavailable (e.g. locked before first unlock).
            // Leave loading cleanly without wiping so the app never hangs.
            credentialsTemporarilyUnavailable = true;
            setState({ status: 'signed_out', reason: 'initial' });
            return currentState;
          }
          if (freshResult.cleanedUpLeftoverCredentials) {
            credentialsTemporarilyUnavailable = false;
            setState({ status: 'signed_out', reason: 'fresh_install' });
            await notifyTerminalWipe({
              reason: 'fresh_install',
              ...(freshResult.leftoverInstanceUrl
                ? { instanceUrl: freshResult.leftoverInstanceUrl }
                : {}),
              ...(freshResult.leftoverFamilyId ? { familyId: freshResult.leftoverFamilyId } : {}),
            });
            return currentState;
          }
        } catch {
          // Finding #3: Never leave initialize() stuck in `{ status: 'loading' }` if
          // fresh-install marker storage throws; move to a safe non-destructive state.
          setState({ status: 'signed_out', reason: 'initial' });
          return currentState;
        }
      }

      let read: NativeCredentialReadResult;
      try {
        read = await bridge.readCredentials();
      } catch {
        // Finding #2 & #3: Bridge exception during boot is transient; do not wipe and
        // do not leave state stuck in `loading`.
        setState({ status: 'signed_out', reason: 'initial' });
        return currentState;
      }

      if (read.status === 'temporarily_unavailable') {
        // Device locked before first unlock or temporary lock failure — do not wipe
        // credentials and do not hang in `loading`.
        credentialsTemporarilyUnavailable = true;
        setState({ status: 'signed_out', reason: 'initial' });
        return currentState;
      }

      credentialsTemporarilyUnavailable = false;

      if (read.status === 'empty') {
        setState({ status: 'signed_out', reason: 'initial' });
        return currentState;
      }

      if (read.status === 'unreadable') {
        await handleUnreadableCredentials();
        return currentState;
      }

      let cachedCapabilities: readonly string[] = [];
      try {
        const sharedCaps = await bridge.getSharedCapabilities?.();
        if (
          sharedCaps &&
          sharedCaps.instanceUrl.replace(/\/+$/, '') ===
            read.record.instanceUrl.replace(/\/+$/, '')
        ) {
          cachedCapabilities = normalizeCapabilities(sharedCaps.capabilities);
        }
      } catch {
        cachedCapabilities = [];
      }

      setState({
        status: 'signed_in',
        instanceUrl: read.record.instanceUrl,
        familyId: read.record.familyId,
        protocolStatus: 'compatible',
        capabilities: cachedCapabilities,
      });
      return currentState;
    } finally {
      endCacheMutation();
    }
  }

  async function signOut(): Promise<void> {
    beginCacheMutation();
    try {
      const context = currentInstanceContext();
      credentialsTemporarilyUnavailable = false;
      let record: AuthCredentialRecord | null = null;
      try {
        const read = await bridge.readCredentials();
        if (read.status === 'ok') {
          record = read.record;
        }
      } catch {
        record = null;
      }

      const event: TerminalWipeEvent = {
        reason: 'user_sign_out',
        instanceUrl: record?.instanceUrl ?? context.instanceUrl ?? null,
        familyId: record?.familyId ?? context.familyId ?? null,
      };

      try {
        await notifyBeforeClearCredentials(event);
      } catch {
        // Best-effort marker write before deleting credentials.
      }

      // Always clear stored credentials & shared sign-in marker before network revoke
      // so local sign-out succeeds immediately even when offline.
      try {
        await bridge.clearCredentials();
      } catch {
        // Continue teardown even if native clear throws.
      }

      if (record) {
        await revokeRefreshTokenBestEffort({
          instanceUrl: record.instanceUrl,
          clientId: record.clientId,
          refreshToken: record.refreshToken,
          fetchImpl,
          timeoutMs: revokeTimeoutMs,
        });
      }

      setState({ status: 'signed_out', reason: 'user_sign_out' });
      await notifyTerminalWipe(event);
    } finally {
      endCacheMutation();
    }
  }

  async function setSignedInCredentials(
    record: AuthCredentialRecord,
    metadata: SignedInSessionMetadata = {},
  ): Promise<void> {
    beginCacheMutation();
    try {
      if (options.onBeforeSaveCredentials) {
        await options.onBeforeSaveCredentials();
      }
      credentialsTemporarilyUnavailable = false;
      await bridge.saveCredentials(record);
      if (metadata.userId !== undefined) {
        await bridge.updateSignInMarkerUserId?.(metadata.userId).catch(() => undefined);
      }
      const normalizedCapabilities =
        metadata.capabilities !== undefined ? normalizeCapabilities(metadata.capabilities) : [];
      if (metadata.capabilities !== undefined) {
        await bridge
          .setSharedCapabilities?.({
            instanceUrl: record.instanceUrl,
            capabilities: normalizedCapabilities,
            ...(metadata.serverVersion ? { serverVersion: metadata.serverVersion } : {}),
            updatedAt: new Date(now()).toISOString(),
          })
          .catch(() => undefined);
      }
      setState({
        status: 'signed_in',
        instanceUrl: record.instanceUrl,
        familyId: record.familyId,
        ...(metadata.userId !== undefined ? { userId: metadata.userId } : {}),
        ...(metadata.isAdmin !== undefined ? { isAdmin: metadata.isAdmin } : {}),
        protocolStatus: metadata.protocolStatus ?? 'compatible',
        capabilities: normalizedCapabilities,
      });
    } finally {
      endCacheMutation();
    }
  }

  function updateSessionMetadata(patch: SignedInSessionMetadata): void {
    if (currentState.status !== 'signed_in') {
      return;
    }
    if (patch.userId !== undefined && patch.userId !== currentState.userId) {
      void bridge.updateSignInMarkerUserId?.(patch.userId).catch(() => undefined);
    }
    const normalizedCapabilities =
      patch.capabilities !== undefined ? normalizeCapabilities(patch.capabilities) : undefined;
    if (normalizedCapabilities !== undefined) {
      void bridge
        .setSharedCapabilities?.({
          instanceUrl: currentState.instanceUrl,
          capabilities: normalizedCapabilities,
          ...(patch.serverVersion ? { serverVersion: patch.serverVersion } : {}),
          updatedAt: new Date(now()).toISOString(),
        })
        .catch(() => undefined);
    }
    setState({
      ...currentState,
      ...(patch.userId !== undefined ? { userId: patch.userId } : {}),
      ...(patch.isAdmin !== undefined ? { isAdmin: patch.isAdmin } : {}),
      ...(patch.protocolStatus !== undefined ? { protocolStatus: patch.protocolStatus } : {}),
      ...(normalizedCapabilities !== undefined ? { capabilities: normalizedCapabilities } : {}),
    });
  }

  function markAppTooOld(details?: AppTooOldDetails): void {
    clearAccessTokenCache();
    const context = currentInstanceContext();
    setState({
      status: 'app_too_old',
      instanceUrl: context.instanceUrl ?? '',
      minMobileProtocolRevision: details?.minMobileProtocolRevision,
      serverVersion: details?.serverVersion,
    });
  }

  async function handleExternalRevocation(
    reason: Extract<TerminalWipeReason, 'auth_revoked' | 'refresh_rejected'>,
  ): Promise<void> {
    beginCacheMutation();
    try {
      const context = currentInstanceContext();
      credentialsTemporarilyUnavailable = false;
      const event: TerminalWipeEvent = {
        reason,
        ...(context.instanceUrl ? { instanceUrl: context.instanceUrl } : {}),
        ...(context.familyId ? { familyId: context.familyId } : {}),
      };
      try {
        await notifyBeforeClearCredentials(event);
      } catch {
        // Best-effort marker write before clearing credentials.
      }
      try {
        await bridge.clearCredentials();
      } catch {
        // Best-effort clear.
      }
      setState({ status: 'signed_out', reason });
      await notifyTerminalWipe(event);
    } finally {
      endCacheMutation();
    }
  }

  async function clearLocalCredentials(): Promise<void> {
    beginCacheMutation();
    try {
      await bridge.clearCredentials();
    } finally {
      endCacheMutation();
    }
  }

  async function readStoredCredentials(): Promise<NativeCredentialReadResult> {
    const result = await bridge.readCredentials();
    if (
      result.status !== 'ok' ||
      (typeof result.record.pendingAttemptId === 'string' &&
        result.record.pendingAttemptId.trim().length > 0)
    ) {
      clearAccessTokenCache();
    }
    return result;
  }

  const store: OutpostAuthStore = {
    get state() {
      return currentState;
    },
    getState: () => currentState,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    initialize,
    isCredentialsTemporarilyUnavailable: () => credentialsTemporarilyUnavailable,
    getLastFreshInstallResult: () => lastFreshInstallResult,
    readStoredCredentials,
    getSignInMarker: () => bridge.getSignInMarker(),
    getSharedCapabilities: async () => (await bridge.getSharedCapabilities?.()) ?? null,
    setSharedCapabilities: async (metadata) => {
      await bridge.setSharedCapabilities?.(metadata);
    },
    getSharedAppLock: async () =>
      (await bridge.getSharedAppLock?.()) ?? { appLockEnabled: false },
    setSharedAppLock: async (metadata) => {
      await bridge.setSharedAppLock?.(metadata);
    },
    getSharedDriveFolders: async () => (await bridge.getSharedDriveFolders?.()) ?? null,
    setSharedDriveFolders: async (snapshot) => {
      await bridge.setSharedDriveFolders?.(snapshot);
    },
    setSignedInCredentials,
    updateSessionMetadata,
    markAppTooOld,
    getAccessToken,
    refreshSession,
    setDefaultLockTimeout: (provider) => {
      defaultLockTimeout = provider;
    },
    signOut,
    handleExternalRevocation,
    clearLocalCredentials,
    clearAccessTokenCache,
  };

  return store;
}
