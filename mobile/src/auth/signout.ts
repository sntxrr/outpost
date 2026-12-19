import type {
  RefreshTokenResult,
  TerminalWipeCallback,
  TerminalWipeCoordinator,
  TerminalWipeEvent,
  TerminalWipeReason,
} from '../core/contracts';
import type { OutpostAuthStore } from './store';

export type AuthResponseOrigin = 'api' | 'refresh' | 'sse';

export interface AuthResponseSignal {
  /**
   * Where this response originated. OAuth token-endpoint errors such as
   * `invalid_grant` / `invalid_client` / `invalid_scope` / `unauthorized_client`
   * are treated as definitive family revocations ONLY when `origin === 'refresh'`,
   * never for arbitrary API or auth-code exchange responses.
   */
  readonly origin?: AuthResponseOrigin;
  readonly status?: number;
  readonly errorCode?: string;
  readonly minMobileProtocolRevision?: number;
  readonly serverVersion?: string;
  readonly isNetworkError?: boolean;
  readonly isTemporarilyUnavailable?: boolean;
  readonly isUnreadableCredentials?: boolean;
}

export type AuthErrorClassification =
  | 'ok'
  | 'app_too_old'
  | 'access_token_expired'
  | 'transient'
  | 'definitive_revocation'
  | 'unreadable_credentials';

export type SseAuthEventClassification =
  | 'definitive_revocation'
  | 'access_token_expired'
  | 'ignore';

/**
 * Durable marker seam for crash-resilient terminal wipes (ADR-0036 / `contracts.ts`).
 * Concrete persistence (app-private file / SQLite-free marker) is wired in `#1047`.
 */
export interface WipeInProgressMarkerStore {
  read(): Promise<TerminalWipeEvent | null>;
  write(event: TerminalWipeEvent): Promise<void>;
  clear(): Promise<void>;
}

export type AuthFailureHandlingOutcome =
  | {
      readonly action: 'none';
      readonly wiped: false;
    }
  | {
      readonly action: 'retry_with_token';
      readonly accessToken: string;
      readonly accessExpiresAt: string;
      readonly wiped: false;
    }
  | {
      readonly action: 'retry_later';
      readonly error?: unknown;
      readonly wiped: false;
    }
  | {
      readonly action: 'app_too_old';
      readonly minMobileProtocolRevision?: number;
      readonly serverVersion?: string;
      readonly wiped: false;
    }
  | {
      readonly action: 'wiped';
      readonly reason: TerminalWipeReason;
      readonly wiped: true;
    };

export type SseAuthHandlingOutcome =
  | {
      readonly action: 'ignored';
      readonly wiped: false;
    }
  | AuthFailureHandlingOutcome;

const DEFINITIVE_REFRESH_OAUTH_CODES = new Set([
  'invalid_grant',
  'invalid_client',
  'invalid_scope',
  'unauthorized_client',
]);

const TRANSIENT_ERROR_CODES = new Set([
  'temporarily_unavailable',
  'server_error',
  'service_unavailable',
  'rate_limited',
]);

/**
 * Classifies an API, SSE, or refresh-token auth response strictly separating:
 * - `app_too_old` (update screen, preserve local data)
 * - `access_token_expired` (HTTP 401 -> refresh without wiping)
 * - `transient` (network/5xx/429/temporarily_unavailable -> retry without wiping)
 * - `definitive_revocation` (`auth.revoked`, or definitive OAuth error with `origin: 'refresh'` -> wipe)
 * - `unreadable_credentials` (corrupt/invalidated Keychain/Keystore -> wipe + re-sign-in)
 */
export function classifyAuthResponseSignal(signal: AuthResponseSignal): AuthErrorClassification {
  const origin: AuthResponseOrigin = signal.origin ?? 'api';
  const code = signal.errorCode?.trim().toLowerCase() ?? '';

  if (signal.status === 426 || code === 'app_too_old') {
    return 'app_too_old';
  }

  if (signal.isUnreadableCredentials) {
    return 'unreadable_credentials';
  }

  if (signal.isTemporarilyUnavailable || signal.isNetworkError) {
    return 'transient';
  }

  if (code === 'auth.revoked') {
    return 'definitive_revocation';
  }

  if (origin === 'refresh' && code && DEFINITIVE_REFRESH_OAUTH_CODES.has(code)) {
    return 'definitive_revocation';
  }

  if (code && TRANSIENT_ERROR_CODES.has(code)) {
    return 'transient';
  }

  if (signal.status === 401) {
    return 'access_token_expired';
  }

  if (
    signal.status === 408 ||
    signal.status === 429 ||
    signal.status === 403 ||
    (typeof signal.status === 'number' && signal.status >= 500)
  ) {
    return 'transient';
  }

  if (typeof signal.status === 'number' && signal.status >= 200 && signal.status < 300) {
    return 'ok';
  }

  if (typeof signal.status === 'number' && signal.status >= 400 && signal.status < 500) {
    return 'ok';
  }

  return 'transient';
}

/**
 * Classifies thin-signal SSE auth events from `GET /api/v1/events`.
 * - `auth.revoked` -> definitive revocation (wipe immediately)
 * - `auth.expired` -> routine 15-minute access token expiry (refresh without wiping)
 */
export function classifySseAuthEvent(eventName: string): SseAuthEventClassification {
  switch (eventName.trim()) {
    case 'auth.revoked':
      return 'definitive_revocation';
    case 'auth.expired':
      return 'access_token_expired';
    default:
      return 'ignore';
  }
}

export interface ExecuteTerminalWipeOptions {
  readonly wipeCoordinator: TerminalWipeCoordinator;
  readonly event: TerminalWipeEvent;
  readonly markerStore?: WipeInProgressMarkerStore;
  /** Internal flag when caller already persisted the durable marker before clearing credentials. */
  readonly markerAlreadyPersisted?: boolean;
}

/**
 * Executes a crash-resilient terminal wipe: persists the wipe-in-progress marker
 * BEFORE invoking `TerminalWipeCoordinator.triggerWipe` (unless already persisted
 * before credential deletion) and clears it ONLY after `triggerWipe` resolves cleanly.
 */
export async function executeTerminalWipe({
  wipeCoordinator,
  event,
  markerStore,
  markerAlreadyPersisted = false,
}: ExecuteTerminalWipeOptions): Promise<void> {
  if (markerStore && !markerAlreadyPersisted) {
    await markerStore.write(event);
  }
  await wipeCoordinator.triggerWipe(event);
  if (markerStore) {
    await markerStore.clear();
  }
}

export interface ResumePendingWipeOptions {
  readonly wipeCoordinator: TerminalWipeCoordinator;
  readonly markerStore: WipeInProgressMarkerStore;
}

/**
 * Checks for an unfinished wipe-in-progress marker left by a crash/kill during a
 * prior terminal wipe and re-runs `triggerWipe` before clearing the marker.
 * Returns `true` if a pending wipe was resumed and completed.
 */
export async function resumePendingWipeIfNeeded({
  wipeCoordinator,
  markerStore,
}: ResumePendingWipeOptions): Promise<boolean> {
  const pending = await markerStore.read();
  if (!pending) {
    return false;
  }
  await wipeCoordinator.triggerWipe(pending);
  await markerStore.clear();
  return true;
}

/**
 * Creates a `TerminalWipeCallback` suitable for passing into
 * `createAuthStore({ onTerminalWipe })` in `#1047`.
 */
export function createManagedTerminalWipeCallback(options: {
  readonly wipeCoordinator: TerminalWipeCoordinator;
  readonly markerStore?: WipeInProgressMarkerStore;
}): TerminalWipeCallback {
  return async (event) => {
    await executeTerminalWipe({
      wipeCoordinator: options.wipeCoordinator,
      event,
      markerStore: options.markerStore,
    });
  };
}

export interface AuthSignOutControllerOptions {
  readonly store: OutpostAuthStore;
  readonly wipeCoordinator: TerminalWipeCoordinator;
  readonly markerStore?: WipeInProgressMarkerStore;
  /**
   * Set to `true` when `store` was already constructed with `onTerminalWipe`
   * wired to `wipeCoordinator`, preventing duplicate wipe invocations.
   */
  readonly storeTriggersWipe?: boolean;
}

export interface AuthSignOutController {
  handleApiAuthFailure(
    signal: AuthResponseSignal,
    options?: { readonly staleAccessToken?: string | null },
  ): Promise<AuthFailureHandlingOutcome>;
  handleSseEvent(eventName: string): Promise<SseAuthHandlingOutcome>;
  signOut(): Promise<{ readonly action: 'wiped'; readonly reason: 'user_sign_out'; readonly wiped: true }>;
}

function extractSessionContext(store: OutpostAuthStore): {
  readonly instanceUrl?: string;
  readonly familyId?: string;
} {
  const state = store.getState();
  if (state.status === 'signed_in') {
    return {
      instanceUrl: state.instanceUrl,
      familyId: state.familyId,
    };
  }
  if (state.status === 'app_too_old') {
    return { instanceUrl: state.instanceUrl };
  }
  return {};
}

function buildWipeEvent(
  reason: TerminalWipeReason,
  context: { readonly instanceUrl?: string; readonly familyId?: string },
): TerminalWipeEvent {
  return {
    reason,
    ...(context.instanceUrl ? { instanceUrl: context.instanceUrl } : {}),
    ...(context.familyId ? { familyId: context.familyId } : {}),
  };
}

/**
 * Coordinates strict token-error classification and terminal wipe triggers across
 * API 401/426/network responses, SSE `auth.revoked`/`auth.expired` events, and
 * local sign-out (including offline / expired-access-token sign-out).
 */
export function createAuthSignOutController({
  store,
  wipeCoordinator,
  markerStore,
  storeTriggersWipe = false,
}: AuthSignOutControllerOptions): AuthSignOutController {
  async function persistMarkerBeforeCredentialDeletion(event: TerminalWipeEvent): Promise<void> {
    if (markerStore) {
      await markerStore.write(event);
    }
  }

  async function finishWipe(
    event: TerminalWipeEvent,
    markerAlreadyPersisted: boolean,
  ): Promise<void> {
    if (storeTriggersWipe) {
      return;
    }
    await executeTerminalWipe({
      wipeCoordinator,
      event,
      markerStore,
      markerAlreadyPersisted,
    });
  }

  async function routeRefreshResult(
    result: RefreshTokenResult,
    contextBefore: { readonly instanceUrl?: string; readonly familyId?: string },
  ): Promise<AuthFailureHandlingOutcome> {
    switch (result.status) {
      case 'ok':
        return {
          action: 'retry_with_token',
          accessToken: result.accessToken,
          accessExpiresAt: result.accessExpiresAt,
          wiped: false,
        };
      case 'transient_error':
        return {
          action: 'retry_later',
          error: result.error,
          wiped: false,
        };
      case 'app_too_old':
        return {
          action: 'app_too_old',
          ...(result.minMobileProtocolRevision !== undefined
            ? { minMobileProtocolRevision: result.minMobileProtocolRevision }
            : {}),
          ...(result.serverVersion ? { serverVersion: result.serverVersion } : {}),
          wiped: false,
        };
      case 'terminal_rejected': {
        const event = buildWipeEvent(result.reason, contextBefore);
        await finishWipe(event, false);
        return {
          action: 'wiped',
          reason: result.reason,
          wiped: true,
        };
      }
    }
  }

  async function handleApiAuthFailure(
    signal: AuthResponseSignal,
    options?: { readonly staleAccessToken?: string | null },
  ): Promise<AuthFailureHandlingOutcome> {
    const contextBefore = extractSessionContext(store);
    const classification = classifyAuthResponseSignal(signal);

    switch (classification) {
      case 'ok':
        return { action: 'none', wiped: false };

      case 'app_too_old':
        // ADR-0037 / ADR-0036: transition to app_too_old update screen WITHOUT
        // revoking tokens or wiping local databases/files.
        store.markAppTooOld({
          minMobileProtocolRevision: signal.minMobileProtocolRevision,
          serverVersion: signal.serverVersion,
        });
        return {
          action: 'app_too_old',
          ...(signal.minMobileProtocolRevision !== undefined
            ? { minMobileProtocolRevision: signal.minMobileProtocolRevision }
            : {}),
          ...(signal.serverVersion ? { serverVersion: signal.serverVersion } : {}),
          wiped: false,
        };

      case 'transient':
        return { action: 'retry_later', wiped: false };

      case 'unreadable_credentials': {
        const event = buildWipeEvent('unreadable_credentials', contextBefore);
        // Persist durable marker BEFORE clearing credentials so a crash mid-wipe
        // always resumes cleanup on next launch (ADR-0036).
        await persistMarkerBeforeCredentialDeletion(event);
        await store.clearLocalCredentials().catch(() => undefined);
        await finishWipe(event, true);
        return {
          action: 'wiped',
          reason: 'unreadable_credentials',
          wiped: true,
        };
      }

      case 'definitive_revocation': {
        const reason: Extract<TerminalWipeReason, 'auth_revoked' | 'refresh_rejected'> =
          signal.origin === 'refresh' ? 'refresh_rejected' : 'auth_revoked';
        const event = buildWipeEvent(reason, contextBefore);
        await persistMarkerBeforeCredentialDeletion(event);
        await store.handleExternalRevocation(reason);
        await finishWipe(event, true);
        return {
          action: 'wiped',
          reason,
          wiped: true,
        };
      }

      case 'access_token_expired': {
        const refreshed = await store.refreshSession({
          force: true,
          staleAccessToken: options?.staleAccessToken ?? null,
        });
        return routeRefreshResult(refreshed, contextBefore);
      }
    }
  }

  async function handleSseEvent(eventName: string): Promise<SseAuthHandlingOutcome> {
    const classification = classifySseAuthEvent(eventName);
    if (classification === 'ignore') {
      return { action: 'ignored', wiped: false };
    }
    if (classification === 'definitive_revocation') {
      return handleApiAuthFailure({ origin: 'sse', errorCode: 'auth.revoked' });
    }
    return handleApiAuthFailure({ origin: 'sse', status: 401 });
  }

  async function signOut(): Promise<{
    readonly action: 'wiped';
    readonly reason: 'user_sign_out';
    readonly wiped: true;
  }> {
    const contextBefore = extractSessionContext(store);
    const event = buildWipeEvent('user_sign_out', contextBefore);
    // Persist the wipe-in-progress marker BEFORE clearing stored credentials or
    // waiting on network revoke so a kill mid-revoke always finishes wiping local
    // databases and files on next launch (ADR-0036).
    await persistMarkerBeforeCredentialDeletion(event);
    await store.signOut();
    await finishWipe(event, true);
    return {
      action: 'wiped',
      reason: 'user_sign_out',
      wiped: true,
    };
  }

  return {
    handleApiAuthFailure,
    handleSseEvent,
    signOut,
  };
}
