import type { NativeAuthStoreBridge } from '../../modules/outpost-auth-store/src/types';

export const DEFAULT_REVOKE_TIMEOUT_MS = 5_000;

export type BestEffortRevokeOutcome = 'revoked' | 'failed' | 'skipped' | 'skipped_invalid_url';

export interface FreshInstallCheckOptions {
  readonly bridge: NativeAuthStoreBridge;
  readonly fetchImpl?: typeof fetch;
  /** Upper bound for the best-effort revoke call so first launch never hangs offline. */
  readonly revokeTimeoutMs?: number;
}

export interface FreshInstallCheckResult {
  readonly wasFreshInstall: boolean;
  readonly cleanedUpLeftoverCredentials: boolean;
  readonly revokeOutcome: BestEffortRevokeOutcome;
  /** True when storage was temporarily locked (e.g. before first unlock) and check was deferred. */
  readonly deferred?: boolean;
  readonly leftoverInstanceUrl?: string;
  readonly leftoverFamilyId?: string;
}

export interface RevokeRefreshTokenParams {
  readonly instanceUrl: string;
  readonly clientId: string;
  readonly refreshToken: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

function isAllowedAuthTransportUrl(rawUrl: string): string | null {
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
  // ADR-0002 permanent same-machine loopback exception (for local integration tests only).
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

/**
 * Issues a best-effort `POST /api/v1/oauth/revoke` with the refresh token (ADR-0002).
 * Never throws; works when the access token has expired and returns `'failed'` offline.
 */
export async function revokeRefreshTokenBestEffort({
  instanceUrl,
  clientId,
  refreshToken,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_REVOKE_TIMEOUT_MS,
}: RevokeRefreshTokenParams): Promise<BestEffortRevokeOutcome> {
  if (!refreshToken.trim() || !clientId.trim()) {
    return 'skipped';
  }
  const baseUrl = isAllowedAuthTransportUrl(instanceUrl);
  if (!baseUrl) {
    return 'skipped_invalid_url';
  }
  if (typeof fetchImpl !== 'function') {
    return 'failed';
  }

  const controller = new AbortController();
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          controller.abort();
        }, timeoutMs)
      : null;

  try {
    const body = new URLSearchParams({
      client_id: clientId,
      token: refreshToken,
    }).toString();

    const response = await fetchImpl(`${baseUrl}/api/v1/oauth/revoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
      signal: controller.signal,
    });
    return response.ok ? 'revoked' : 'failed';
  } catch {
    return 'failed';
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

/**
 * ADR-0035 / #1042: A fresh install starts signed out.
 *
 * Checks the app-private backup-excluded install marker. When absent, reads any
 * leftover credentials (e.g. surviving iOS Keychain items from an earlier install),
 * immediately clears local credentials and the shared sign-in marker before network
 * I/O, issues a best-effort `POST /api/v1/oauth/revoke` if reachable, and writes
 * the install marker so subsequent launches skip cleanup.
 */
export async function runFreshInstallCheck({
  bridge,
  fetchImpl = globalThis.fetch,
  revokeTimeoutMs = DEFAULT_REVOKE_TIMEOUT_MS,
}: FreshInstallCheckOptions): Promise<FreshInstallCheckResult> {
  const hasMarker = await bridge.hasInstallMarker();
  if (hasMarker) {
    return {
      wasFreshInstall: false,
      cleanedUpLeftoverCredentials: false,
      revokeOutcome: 'skipped',
    };
  }

  const existing = await bridge.readCredentials();
  if (existing.status === 'temporarily_unavailable') {
    // Device storage is temporarily locked (e.g. iOS before first unlock). Leave the
    // install marker unwritten so the next unlocked launch performs the real check.
    return {
      wasFreshInstall: true,
      cleanedUpLeftoverCredentials: false,
      revokeOutcome: 'skipped',
      deferred: true,
    };
  }

  const leftoverRecord = existing.status === 'ok' ? existing.record : null;
  const cleanedUpLeftoverCredentials = existing.status !== 'empty';

  if (cleanedUpLeftoverCredentials) {
    // Delete local credentials & shared sign-in marker BEFORE network revoke so a
    // crash or offline hang can never leave stale credentials active.
    await bridge.clearCredentials();
  }

  let revokeOutcome: BestEffortRevokeOutcome = 'skipped';
  if (leftoverRecord) {
    revokeOutcome = await revokeRefreshTokenBestEffort({
      instanceUrl: leftoverRecord.instanceUrl,
      clientId: leftoverRecord.clientId,
      refreshToken: leftoverRecord.refreshToken,
      fetchImpl,
      timeoutMs: revokeTimeoutMs,
    });
  }

  await bridge.writeInstallMarker();

  return {
    wasFreshInstall: true,
    cleanedUpLeftoverCredentials,
    revokeOutcome,
    ...(leftoverRecord
      ? {
          leftoverInstanceUrl: leftoverRecord.instanceUrl,
          leftoverFamilyId: leftoverRecord.familyId,
        }
      : {}),
  };
}
