import { parseLatestSeq, parseProblemDetails } from '@outpost/api-client';
import type { QueryClient } from '@tanstack/react-query';

import { DEFAULT_MOBILE_PROTOCOL_REVISION } from '../../modules/outpost-auth-store/src/types';
import type { AppTooOldDetails, TerminalWipeEvent, TerminalWipeReason } from '../core/contracts';
import {
  MOBILE_PROTOCOL_HEADER,
  isAbortError,
  normalizeInstanceUrl,
  parseAppTooOld,
  type HostHttpScheduler,
  type HostSlotLease,
} from '../core/http';
import type { CacheStore } from '../storage/cache-db';
import {
  invalidateAllSyncQueries,
  invalidateQueriesForChanges,
  type SyncPillarInvalidationRegistry,
} from './invalidation';
import {
  classifyReachabilityFailure,
  type InstanceReachabilityTracker,
} from './reachability';
import {
  createSystemSyncClock,
  type SyncAuthSession,
  type SyncChangeItem,
  type SyncClock,
} from './types';

export const DEFAULT_CATCH_UP_PAGE_LIMIT = 200;
export const DEFAULT_CATCH_UP_MAX_PAGES = 50;
export const DEFAULT_CATCH_UP_REQUEST_TIMEOUT_MS = 8_000;

export interface RunDeltaCatchUpOptions {
  readonly instanceUrl: string;
  readonly cacheStore: CacheStore;
  readonly queryClient: QueryClient;
  readonly authSession: SyncAuthSession;
  readonly fetchImpl?: typeof fetch;
  /**
   * Optional shared per-host HTTP scheduler. When provided, catch-up acquires a
   * `critical` slot BEFORE arming `requestTimeoutMs` and holds it until the
   * JSON page body finishes reading.
   */
  readonly scheduler?: HostHttpScheduler;
  readonly protocolRevision?: number;
  readonly pillars?: readonly string[];
  readonly pageLimit?: number;
  readonly maxPages?: number;
  readonly signal?: AbortSignal;
  readonly reachability?: InstanceReachabilityTracker;
  readonly invalidationRegistry?: SyncPillarInvalidationRegistry;
  /**
   * Per-request timeout (ms) for `GET /api/v1/sync/changes` so blackholed VPN/Tailscale
   * sockets fail fast instead of hanging for 60s on OS defaults. Set `0` to disable.
   */
  readonly requestTimeoutMs?: number;
  /**
   * Optional lightweight high-priority health probe invoked when a catch-up
   * request times out (while OS network is not explicitly disconnected) so a
   * pool-starved or slow catch-up timeout verifies Instance reachability rather
   * than blindly latching `onlineManager` offline.
   */
  readonly onTimeoutProbe?: () => void | Promise<unknown>;
  readonly clock?: SyncClock;
  /**
   * Rebuilds ONLY the disposable `cache.db` (e.g. `storage.rebuildCache()`).
   * Defaults to `cacheStore.rebuild()`, always leaving `durable.db` untouched.
   */
  readonly onRebuildCache?: () => Promise<void>;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
  readonly onTerminalAuthRejection?: (event: TerminalWipeEvent) => void | Promise<void>;
  readonly nowIso?: () => string;
}

export type DeltaCatchUpResult =
  | {
      readonly status: 'caught_up';
      readonly previousCursor: string | null;
      readonly cursor: string;
      readonly changesApplied: number;
      readonly pagesFetched: number;
      readonly changes: readonly SyncChangeItem[];
    }
  | {
      readonly status: 'rebuilt';
      readonly reason: 'cursor_expired' | 'backlog_too_large' | 'non_advancing_page';
      readonly previousCursor: string | null;
      readonly cursor: string | null;
      readonly prunedBeforeSeq?: string;
      readonly latestSeq?: string;
    }
  | ({
      readonly status: 'app_too_old';
    } & AppTooOldDetails)
  | {
      readonly status: 'terminal_rejected';
      readonly reason: TerminalWipeReason;
      readonly error?: unknown;
    }
  | { readonly status: 'signed_out' }
  | { readonly status: 'aborted' }
  | {
      readonly status: 'error';
      readonly retryable: boolean;
      readonly statusCode?: number;
      readonly error?: unknown;
    };

interface RawSyncChangesPayload {
  readonly items?: SyncChangeItem[] | null;
  readonly latest_seq?: number | string;
  readonly has_more?: boolean;
}

function clampPageLimit(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_CATCH_UP_PAGE_LIMIT;
  }
  const floored = Math.floor(raw);
  return Math.max(1, Math.min(200, floored));
}

function parseNonNegativeSeq(value: unknown): bigint | undefined {
  if (typeof value === 'bigint') {
    return value >= 0n ? value : undefined;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      return undefined;
    }
    return BigInt(value);
  }
  if (typeof value === 'string') {
    return parseLatestSeq(value);
  }
  return undefined;
}

async function readJsonSafe(response: Response, signal?: AbortSignal): Promise<unknown> {
  if (signal?.aborted) {
    void response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!signal) {
    try {
      return await response.json();
    } catch {
      return undefined;
    }
  }
  let onAbort: (() => void) | null = null;
  try {
    const abortRace = new Promise<undefined>((resolve) => {
      onAbort = () => {
        void response.body?.cancel().catch(() => undefined);
        resolve(undefined);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    const jsonPromise = response.json().catch(() => undefined);
    return await Promise.race([jsonPromise, abortRace]);
  } catch {
    return undefined;
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

function buildTerminalWipeEvent(
  reason: TerminalWipeReason,
  instanceUrl: string,
  authSession: SyncAuthSession,
): TerminalWipeEvent {
  const familyId =
    authSession.state.status === 'signed_in' ? authSession.state.familyId : undefined;
  return {
    reason,
    instanceUrl,
    ...(familyId ? { familyId } : {}),
  };
}

export async function persistSyncCursorMonotonic(
  cacheStore: CacheStore,
  candidateSeq: bigint,
  timestamp: string,
): Promise<bigint> {
  if (typeof cacheStore.withDatabase === 'function') {
    return cacheStore.withDatabase(async (db) => {
      const row = await db.getFirst<{ last_seq: string }>(
        'SELECT last_seq FROM sync_cursor WHERE id = 1',
      );
      const existingSeq = row ? parseLatestSeq(row.last_seq) : undefined;
      if (existingSeq !== undefined && existingSeq > candidateSeq) {
        return existingSeq;
      }
      await db.run(
        `INSERT INTO sync_cursor (id, last_seq, updated_at)
         VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           last_seq = excluded.last_seq,
           updated_at = excluded.updated_at`,
        [candidateSeq.toString(), timestamp],
      );
      return candidateSeq;
    });
  }
  const existing = await cacheStore.getSyncCursor();
  const existingSeq = existing ? parseLatestSeq(existing.lastSeq) : undefined;
  if (existingSeq !== undefined && existingSeq > candidateSeq) {
    return existingSeq;
  }
  await cacheStore.setSyncCursor(candidateSeq, timestamp);
  return candidateSeq;
}

function buildSyncChangesUrl(
  baseUrl: string,
  since: bigint,
  pageLimit: number,
  pillars?: readonly string[],
): string {
  const params = new URLSearchParams({
    since: since.toString(),
    limit: String(pageLimit),
  });
  if (pillars && pillars.length > 0) {
    const cleaned = pillars.map((p) => p.trim().toLowerCase()).filter(Boolean);
    if (cleaned.length > 0) {
      params.set('pillars', cleaned.join(','));
    }
  }
  return `${baseUrl}/api/v1/sync/changes?${params.toString()}`;
}

/**
 * Executes unified per-Workspace delta catch-up (`GET /api/v1/sync/changes`)
 * from the stored cursor in `cache.db`, paginating cleanly until caught up,
 * advancing `sync_cursor`, and invalidating affected TanStack Query keys.
 *
 * - `410 Gone` (`sync_cursor_expired`): rebuilds ONLY `cache.db` (never `durable.db`),
 *   invalidates in-memory queries, and seeds `sync_cursor` from the server's `latest_seq`.
 * - `401`: triggers serialized token refresh (never wiping!) and retries catch-up.
 * - `426` (`app_too_old`): surfaces `app_too_old` without wiping local data.
 */
export async function runDeltaCatchUp(
  options: RunDeltaCatchUpOptions,
): Promise<DeltaCatchUpResult> {
  const {
    cacheStore,
    queryClient,
    authSession,
    signal,
    reachability,
    invalidationRegistry,
    onAppTooOld,
    onTerminalAuthRejection,
  } = options;

  const baseUrl = normalizeInstanceUrl(options.instanceUrl);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const scheduler = options.scheduler;
  const protocolRevision = options.protocolRevision ?? DEFAULT_MOBILE_PROTOCOL_REVISION;
  const pageLimit = clampPageLimit(options.pageLimit);
  const maxPages = Math.max(1, Math.floor(options.maxPages ?? DEFAULT_CATCH_UP_MAX_PAGES));
  const rebuildCache = options.onRebuildCache ?? (() => cacheStore.rebuild());
  const clock = options.clock ?? createSystemSyncClock();
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_CATCH_UP_REQUEST_TIMEOUT_MS;
  const nowIso = options.nowIso ?? (() => clock.nowIso());

  if (signal?.aborted) {
    return { status: 'aborted' };
  }

  const storedCursor = await cacheStore.getSyncCursor();
  if (signal?.aborted) {
    return { status: 'aborted' };
  }

  const previousCursor = storedCursor?.lastSeq ?? null;
  let currentCursor = storedCursor ? (parseLatestSeq(storedCursor.lastSeq) ?? 0n) : 0n;
  let pagesFetched = 0;
  const allChanges: SyncChangeItem[] = [];

  let activeToken = (await authSession.getAccessToken())?.trim() || null;
  if (signal?.aborted) {
    return { status: 'aborted' };
  }
  if (!activeToken) {
    if (authSession.state.status === 'signed_out') {
      return { status: 'signed_out' };
    }
    if (authSession.state.status === 'app_too_old') {
      return {
        status: 'app_too_old',
        minMobileProtocolRevision: authSession.state.minMobileProtocolRevision,
        serverVersion: authSession.state.serverVersion,
      };
    }
    // Access token refresh failed transiently while still signed in (e.g. Tailscale/VPN off
    // after cold restart). Record reachability failure so the offline banner surfaces promptly.
    reachability?.recordFailure(
      reachability.getOsNetworkConnected() === false
        ? 'network_offline'
        : 'instance_unreachable',
    );
    return {
      status: 'error',
      retryable: true,
      error: new Error('No access token available for delta catch-up'),
    };
  }

  async function rebuildCacheOnly(
    reason: 'cursor_expired' | 'backlog_too_large' | 'non_advancing_page',
    horizon: { readonly prunedBeforeSeq?: bigint; readonly latestSeq?: bigint },
  ): Promise<DeltaCatchUpResult> {
    await rebuildCache();
    invalidateAllSyncQueries(queryClient);

    const nextSeq = horizon.latestSeq ?? horizon.prunedBeforeSeq;
    let cursorStr: string | null = null;
    if (nextSeq !== undefined) {
      cursorStr = nextSeq.toString();
      await cacheStore.setSyncCursor(nextSeq, nowIso());
    }

    return {
      status: 'rebuilt',
      reason,
      previousCursor,
      cursor: cursorStr,
      ...(horizon.prunedBeforeSeq !== undefined
        ? { prunedBeforeSeq: horizon.prunedBeforeSeq.toString() }
        : {}),
      ...(horizon.latestSeq !== undefined ? { latestSeq: horizon.latestSeq.toString() } : {}),
    };
  }

  for (;;) {
    if (signal?.aborted) {
      return { status: 'aborted' };
    }

    let refreshedThisPage = false;
    let response: Response;
    let activeLease: HostSlotLease | null = null;
    let activeReqController: AbortController | null = null;
    let activeTimedOut = false;
    let clearRequestGuard: (() => void) | null = null;

    const releaseActiveLease = () => {
      activeLease?.release();
      activeLease = null;
    };

    const cleanupRequestGuard = () => {
      clearRequestGuard?.();
      clearRequestGuard = null;
    };

    const handleRequestTimeout = (): DeltaCatchUpResult => {
      const effectiveError = new Error('Sync catch-up request timed out');
      if (reachability?.getOsNetworkConnected() === false) {
        reachability.recordFailure('network_offline');
      } else if (options.onTimeoutProbe) {
        void Promise.resolve(options.onTimeoutProbe()).catch(() => undefined);
      } else {
        const reason = classifyReachabilityFailure({
          error: effectiveError,
          osNetworkConnected: reachability?.getOsNetworkConnected(),
        });
        if (reason) {
          reachability?.recordFailure(reason);
        }
      }
      return {
        status: 'error',
        retryable: true,
        error: effectiveError,
      };
    };

    try {
      for (;;) {
        const url = buildSyncChangesUrl(baseUrl, currentCursor, pageLimit, options.pillars);
        cleanupRequestGuard();
        releaseActiveLease();
        if (scheduler) {
          try {
            activeLease = await scheduler.acquire(url, { priority: 'critical', signal });
          } catch (error) {
            if (signal?.aborted || isAbortError(error)) {
              return { status: 'aborted' };
            }
            throw error;
          }
        }

        const reqController = new AbortController();
        activeReqController = reqController;
        activeTimedOut = false;
        const onOuterAbort = () => reqController.abort();
        if (signal?.aborted) {
          reqController.abort();
        } else {
          signal?.addEventListener('abort', onOuterAbort, { once: true });
        }
        const timeoutHandle =
          requestTimeoutMs > 0 && !reqController.signal.aborted
            ? clock.setTimeout(() => {
                activeTimedOut = true;
                reqController.abort();
              }, requestTimeoutMs)
            : null;
        clearRequestGuard = () => {
          if (timeoutHandle !== null) {
            clock.clearTimeout(timeoutHandle);
          }
          signal?.removeEventListener('abort', onOuterAbort);
        };

        try {
          response = await fetchImpl(url, {
            method: 'GET',
            headers: {
              Accept: 'application/json',
              Authorization: `Bearer ${activeToken}`,
              [MOBILE_PROTOCOL_HEADER]: String(protocolRevision),
            },
            signal: reqController.signal,
            cache: 'no-store',
          });
        } catch (error) {
          cleanupRequestGuard();
          releaseActiveLease();
          if (signal?.aborted || (!activeTimedOut && isAbortError(error))) {
            return { status: 'aborted' };
          }
          if (activeTimedOut) {
            return handleRequestTimeout();
          }
          const reason = classifyReachabilityFailure({
            error,
            osNetworkConnected: reachability?.getOsNetworkConnected(),
          });
          if (reason) {
            reachability?.recordFailure(reason);
          }
          return {
            status: 'error',
            retryable: true,
            error,
          };
        }

        if (signal?.aborted) {
          cleanupRequestGuard();
          void response.body?.cancel().catch(() => undefined);
          return { status: 'aborted' };
        }

        // Any non-5xx HTTP response proves the Instance answered over TLS.
        const httpFailureReason = classifyReachabilityFailure({ status: response.status });
        if (httpFailureReason) {
          cleanupRequestGuard();
          void response.body?.cancel().catch(() => undefined);
          reachability?.recordFailure(httpFailureReason);
          return {
            status: 'error',
            retryable: true,
            statusCode: response.status,
            error: new Error(`Sync catch-up failed with HTTP ${response.status}`),
          };
        }
        reachability?.recordSuccess(nowIso());

        if (response.status === 426) {
          const body = await readJsonSafe(response, reqController.signal);
          cleanupRequestGuard();
          if (signal?.aborted) {
            return { status: 'aborted' };
          }
          if (activeTimedOut) {
            return handleRequestTimeout();
          }
          const problem = parseProblemDetails(body);
          const details = parseAppTooOld(problem);
          onAppTooOld?.(details);
          return {
            status: 'app_too_old',
            ...details,
          };
        }

        if (response.status === 401) {
          cleanupRequestGuard();
          void response.body?.cancel().catch(() => undefined);
          releaseActiveLease();
          if (refreshedThisPage) {
            return {
              status: 'error',
              retryable: true,
              statusCode: 401,
              error: new Error('Sync catch-up remained unauthorized after access token refresh'),
            };
          }
          refreshedThisPage = true;
          const staleToken = activeToken;
          const refreshed = await authSession.refreshSession({
            force: true,
            staleAccessToken: staleToken,
          });
          if (signal?.aborted) {
            return { status: 'aborted' };
          }
          switch (refreshed.status) {
            case 'ok':
              activeToken = refreshed.accessToken;
              continue;
            case 'app_too_old': {
              const details: AppTooOldDetails = {
                ...(refreshed.minMobileProtocolRevision !== undefined
                  ? { minMobileProtocolRevision: refreshed.minMobileProtocolRevision }
                  : {}),
                ...(refreshed.serverVersion !== undefined
                  ? { serverVersion: refreshed.serverVersion }
                  : {}),
              };
              onAppTooOld?.(details);
              return {
                status: 'app_too_old',
                ...details,
              };
            }
            case 'terminal_rejected': {
              const event = buildTerminalWipeEvent(refreshed.reason, baseUrl, authSession);
              await onTerminalAuthRejection?.(event);
              return {
                status: 'terminal_rejected',
                reason: refreshed.reason,
                error: refreshed.error,
              };
            }
            case 'transient_error':
              return {
                status: 'error',
                retryable: true,
                statusCode: 401,
                error: refreshed.error,
              };
          }
        }

        break;
      }

      if (response.status === 410) {
        const body = await readJsonSafe(response, activeReqController?.signal);
        cleanupRequestGuard();
        releaseActiveLease();
        if (signal?.aborted) {
          return { status: 'aborted' };
        }
        if (activeTimedOut) {
          return handleRequestTimeout();
        }
        const problem = parseProblemDetails(body);
        const prunedBeforeSeq = parseNonNegativeSeq(problem?.pruned_before_seq);
        const latestSeq = parseNonNegativeSeq(problem?.latest_seq);
        return rebuildCacheOnly('cursor_expired', { prunedBeforeSeq, latestSeq });
      }

      if (!response.ok) {
        const body = await readJsonSafe(response, activeReqController?.signal);
        cleanupRequestGuard();
        releaseActiveLease();
        if (signal?.aborted) {
          return { status: 'aborted' };
        }
        if (activeTimedOut) {
          return handleRequestTimeout();
        }
        const problem = parseProblemDetails(body);
        if (problem?.code === 'app_too_old') {
          const details = parseAppTooOld(problem);
          onAppTooOld?.(details);
          return {
            status: 'app_too_old',
            ...details,
          };
        }
        return {
          status: 'error',
          retryable: response.status === 408 || response.status === 429,
          statusCode: response.status,
          error: new Error(problem?.detail ?? `Sync catch-up failed with HTTP ${response.status}`),
        };
      }

      const rawBody = (await readJsonSafe(response, activeReqController?.signal)) as
        | RawSyncChangesPayload
        | undefined;
      cleanupRequestGuard();
      releaseActiveLease();
      if (signal?.aborted) {
        return { status: 'aborted' };
      }
      if (activeTimedOut) {
        return handleRequestTimeout();
      }
      if (!rawBody || typeof rawBody !== 'object') {
        return {
          status: 'error',
          retryable: true,
          error: new Error('Sync catch-up returned malformed JSON payload'),
        };
      }

      const items = Array.isArray(rawBody.items) ? rawBody.items : [];
      const latestSeq = parseNonNegativeSeq(rawBody.latest_seq);
      const hasMore = Boolean(rawBody.has_more);
      pagesFetched += 1;

      let maxItemSeq = currentCursor;
      for (const item of items) {
        const itemSeq = parseNonNegativeSeq(item.seq);
        if (itemSeq !== undefined && itemSeq > maxItemSeq) {
          maxItemSeq = itemSeq;
        }
        allChanges.push(item);
      }

      if (items.length > 0) {
        await invalidateQueriesForChanges(queryClient, items, invalidationRegistry, { cacheStore });
        if (signal?.aborted) {
          return { status: 'aborted' };
        }
      }

      if (hasMore) {
        if (pagesFetched >= maxPages) {
          return rebuildCacheOnly('backlog_too_large', { latestSeq: latestSeq ?? maxItemSeq });
        }
        if (maxItemSeq <= currentCursor) {
          // A page reporting `has_more: true` without advancing the cursor cannot be
          // paginated safely without dropping intermediate changes; rebuild only cache.db.
          return rebuildCacheOnly('non_advancing_page', { latestSeq: latestSeq ?? currentCursor });
        }
        currentCursor = maxItemSeq;
        await persistSyncCursorMonotonic(cacheStore, currentCursor, nowIso());
        continue;
      }

      const finalSeq =
        latestSeq !== undefined && latestSeq > maxItemSeq ? latestSeq : maxItemSeq;
      const persistedSeq = await persistSyncCursorMonotonic(cacheStore, finalSeq, nowIso());
      currentCursor = persistedSeq;

      return {
        status: 'caught_up',
        previousCursor,
        cursor: persistedSeq.toString(),
        changesApplied: allChanges.length,
        pagesFetched,
        changes: allChanges,
      };
    } finally {
      cleanupRequestGuard();
      releaseActiveLease();
    }
  }
}
