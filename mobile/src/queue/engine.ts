import { IDEMPOTENCY_KEY_HEADER, newIdempotencyKey } from '@outpost/api-client';

import { DEFAULT_MOBILE_PROTOCOL_REVISION } from '../../modules/outpost-auth-store/src/types';
import type {
  AppTooOldDetails,
  InstanceReachabilityStatus,
  TerminalWipeEvent,
  TerminalWipeReason,
} from '../core/contracts';
import { MOBILE_PROTOCOL_HEADER, isAbortError, normalizeInstanceUrl } from '../core/http';
import type { CacheStore } from '../storage/cache-db';
import type { DurableStore, PendingChangeRecord } from '../storage/durable-db';
import { CacheProjectionError, writeDurableThenCache } from '../storage/storage';
import {
  classifyReachabilityFailure,
  type InstanceReachabilityTracker,
} from '../sync/reachability';
import {
  createSystemSyncClock,
  type SyncTimerHandle,
} from '../sync/types';
import type {
  CancelPendingChangeResult,
  EnqueuePendingActionInput,
  PendingActionReplayRule,
  PendingChangesBackoffConfig,
  PendingChangesCounts,
  PendingChangesEngineState,
  PendingChangesListener,
  PendingChangesRegistry,
  PendingChangesSnapshot,
  PendingReplayContext,
  PendingReplayOutcome,
  QueueAuthSession,
  QueueClock,
  RetryPendingItemOverrides,
} from './types';

export const DEFAULT_QUEUE_INITIAL_BACKOFF_MS = 1_000;
export const DEFAULT_QUEUE_MAX_BACKOFF_MS = 60_000;
export const DEFAULT_QUEUE_MAX_CONCURRENCY = 4;
const MAX_TRACKED_COMPLETED_IDS = 500;

export interface PendingChangesEngineOptions {
  readonly instanceUrl: string;
  readonly durableStore: DurableStore;
  readonly cacheStore?: CacheStore;
  readonly registry: PendingChangesRegistry;
  readonly authSession: QueueAuthSession;
  readonly reachability?: InstanceReachabilityTracker;
  readonly clock?: QueueClock;
  readonly fetchImpl?: typeof fetch;
  readonly protocolRevision?: number;
  readonly maxConcurrency?: number;
  readonly backoff?: PendingChangesBackoffConfig;
  /** Optional global cap on transient retry attempts before marking an item `failed`. */
  readonly maxRetryAttempts?: number;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
  readonly onTerminalAuthRejection?: (event: TerminalWipeEvent) => void | Promise<void>;
  /**
   * Replays only rows this returns `true` for. Rows it rejects stay `pending`,
   * untouched, and block later rows for the same item (strict per-item order).
   * Background refresh uses it to replay only safe, non-sending changes.
   */
  readonly replayFilter?: (record: PendingChangeRecord) => boolean;
}

export interface FlushPendingChangesOptions {
  /**
   * When `true`, clears `nextRetryAt` on backoff-waiting `pending` items so they
   * attempt replay immediately (never touching `conflict`, `failed`, or `waiting_user`).
   */
  readonly ignoreBackoff?: boolean;
}

export interface RetryAllPendingChangesOptions {
  /**
   * Whether to also reset `conflict` items (default `false`, since conflicts
   * typically require an updated `If-Match` precondition via `retryItem`).
   */
  readonly includeConflicts?: boolean;
}

export interface PendingChangesEngine {
  /**
   * Starts the engine: recovers any `in_flight` rows left behind by a prior crash
   * back to `pending` (preserving their `idempotencyKey`), loads the snapshot,
   * attaches reachability listeners, and kicks off initial draining.
   */
  start(): Promise<void>;
  /**
   * Stops scheduling, aborts in-flight HTTP requests, resets aborted `in_flight`
   * rows cleanly back to `pending`, and waits for active workers to unwind so
   * storage can be closed without races.
   */
  stop(): Promise<void>;
  /**
   * Enqueues a mutation using strict durable-before-cache write ordering:
   * commits to `durable.db` FIRST, then runs optional optimistic `cache.db` projection.
   *
   * If optimistic cache projection throws after durable commit succeeds, this method
   * still refreshes the snapshot and schedules draining (when started) before
   * rethrowing `CacheProjectionError` carrying the committed `durableResult`.
   */
  enqueue<TPayload = unknown>(
    input: EnqueuePendingActionInput<TPayload>,
  ): Promise<PendingChangeRecord>;
  /**
   * Triggers a drain pass and resolves once all currently-ready items (and any
   * newly unlocked FIFO successors on the same `itemKey`) have settled.
   */
  flush(options?: FlushPendingChangesOptions): Promise<PendingChangesSnapshot>;
  /**
   * Resets a single queued item (`failed`, `conflict`, `waiting_user`, or waiting
   * retry) back to `pending` with optional `ifMatch`/`payload` overrides and triggers drain.
   */
  retryItem(
    id: string,
    overrides?: RetryPendingItemOverrides,
  ): Promise<PendingChangeRecord | null>;
  /**
   * Resets stuck (`failed`, `waiting_user`, and optionally `conflict`) and
   * backoff-waiting items back to `pending` and triggers drain.
   */
  retryAll(options?: RetryAllPendingChangesOptions): Promise<number>;
  /**
   * Removes a queued item from `durable.db` (aborting if currently `in_flight`),
   * invokes any `onDiscardCache` cleanup, and unblocks subsequent items for that `itemKey`.
   *
   * Returns `false` if the row does not exist or if an in-flight attempt already
   * succeeded on the server before abort took effect (in which case `onSuccessCache`
   * runs rather than `onDiscardCache`).
   */
  discardItem(id: string): Promise<boolean>;
  /**
   * Cancels a queued mutation by durable mutation ID (e.g. tapping `Undo` on an
   * offline delete toast), distinguishing clean pre-dispatch cancellation from
   * in-flight aborts and already-completed mutations.
   */
  cancelItem(id: string): Promise<CancelPendingChangeResult>;
  /**
   * Cancels a batch of queued mutations by ID, synchronously shielding every ID
   * from dispatch before awaiting individual cancellations.
   */
  cancelItems(ids: readonly string[]): Promise<readonly CancelPendingChangeResult[]>;
  /** Reloads the in-memory snapshot from `durable.db` and notifies subscribers. */
  refreshSnapshot(): Promise<PendingChangesSnapshot>;
  getSnapshot(): PendingChangesSnapshot;
  subscribe(listener: PendingChangesListener): () => void;
}

interface InFlightWorker {
  readonly recordId: string;
  readonly controller: AbortController;
  promise: Promise<void>;
  dispatched: boolean;
  settledOutcome: PendingReplayOutcome['kind'] | null;
}

function formatError(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === 'string' && error) {
    return error;
  }
  return 'Network request failed';
}

function computeCountsAndNextRetry(
  items: readonly PendingChangeRecord[],
  nowMs: number,
): { readonly counts: PendingChangesCounts; readonly nextRetryAt: string | null } {
  let pending = 0;
  let inFlight = 0;
  let waitingRetry = 0;
  let failed = 0;
  let conflict = 0;
  let waitingUser = 0;
  let earliestRetryMs = Infinity;

  for (const item of items) {
    switch (item.status) {
      case 'in_flight':
        inFlight += 1;
        break;
      case 'failed':
        failed += 1;
        break;
      case 'conflict':
        conflict += 1;
        break;
      case 'waiting_user':
        waitingUser += 1;
        break;
      case 'pending': {
        if (item.nextRetryAt !== null) {
          const retryMs = Date.parse(item.nextRetryAt);
          if (Number.isFinite(retryMs) && retryMs > nowMs) {
            waitingRetry += 1;
            if (retryMs < earliestRetryMs) {
              earliestRetryMs = retryMs;
            }
            break;
          }
        }
        pending += 1;
        break;
      }
    }
  }

  return {
    counts: {
      total: items.length,
      pending,
      inFlight,
      waitingRetry,
      failed,
      conflict,
      waitingUser,
      stuck: failed + conflict + waitingUser,
    },
    nextRetryAt: earliestRetryMs < Infinity ? new Date(earliestRetryMs).toISOString() : null,
  };
}

/**
 * Durable-before-cache `Pending Changes` replay engine (ADR-0036 / #1046):
 * - Enforces strict FIFO ordering per `itemKey`.
 * - Never allows a conflicting, failed, waiting-user, or backoff-waiting item on
 *   `itemKey` A to block draining items on `itemKey` B.
 * - Persists a stable `Idempotency-Key` per mutation and attaches `If-Match` when present.
 * - Integrates with OAuth refresh (`401`), `app_too_old` (`426`, pause without dropping/wiping),
 *   `InstanceReachabilityTracker`, and terminal auth revocation callbacks.
 */
export function createPendingChangesEngine(
  options: PendingChangesEngineOptions,
): PendingChangesEngine {
  const baseUrl = normalizeInstanceUrl(options.instanceUrl);
  const {
    durableStore,
    cacheStore,
    registry,
    authSession,
    reachability,
    onAppTooOld,
    onTerminalAuthRejection,
  } = options;

  const clock: QueueClock = options.clock ?? createSystemSyncClock();
  const fetchImpl: typeof fetch = options.fetchImpl ?? globalThis.fetch;
  const protocolRevision = options.protocolRevision ?? DEFAULT_MOBILE_PROTOCOL_REVISION;
  const maxConcurrency = Math.max(
    1,
    Math.floor(options.maxConcurrency ?? DEFAULT_QUEUE_MAX_CONCURRENCY),
  );
  const initialDelayMs = Math.max(
    1,
    Math.floor(options.backoff?.initialDelayMs ?? DEFAULT_QUEUE_INITIAL_BACKOFF_MS),
  );
  const maxDelayMs = Math.max(
    initialDelayMs,
    Math.floor(options.backoff?.maxDelayMs ?? DEFAULT_QUEUE_MAX_BACKOFF_MS),
  );

  let started = false;
  let haltedState: 'paused_app_too_old' | 'revoked' | null = null;
  let appTooOldDetails: AppTooOldDetails | null = null;
  let lastDrainAt: string | null = null;
  let itemsCache: readonly PendingChangeRecord[] = [];
  let retryTimer: SyncTimerHandle | null = null;

  let pumpRunning = false;
  let pumpNeeded = false;
  let pendingIgnoreBackoff = false;
  let lastReachabilityStatus: InstanceReachabilityStatus | null =
    reachability?.getState().status ?? null;

  let unsubscribeReachability: (() => void) | null = null;
  let unsubscribeNetworkHint: (() => void) | null = null;

  const inFlightByItemKey = new Map<string, InFlightWorker>();
  const discardingCounts = new Map<string, number>();
  const completedIds = new Set<string>();
  const listeners = new Set<PendingChangesListener>();
  const idleWaiters = new Set<() => void>();

  function beginDiscarding(id: string): void {
    discardingCounts.set(id, (discardingCounts.get(id) ?? 0) + 1);
  }

  function endDiscarding(id: string): void {
    const next = (discardingCounts.get(id) ?? 0) - 1;
    if (next <= 0) {
      discardingCounts.delete(id);
    } else {
      discardingCounts.set(id, next);
    }
  }

  function isDiscarding(id: string): boolean {
    return (discardingCounts.get(id) ?? 0) > 0;
  }

  function recordCompletedId(id: string): void {
    if (completedIds.has(id)) {
      completedIds.delete(id);
    } else if (completedIds.size >= MAX_TRACKED_COMPLETED_IDS) {
      const oldest = completedIds.values().next().value;
      if (oldest !== undefined) {
        completedIds.delete(oldest);
      }
    }
    completedIds.add(id);
  }

  let snapshot: PendingChangesSnapshot = buildSnapshot([]);

  function resolveEngineState(): PendingChangesEngineState {
    if (haltedState === 'revoked') {
      return 'revoked';
    }
    if (haltedState === 'paused_app_too_old') {
      return 'paused_app_too_old';
    }
    if (!started) {
      return 'stopped';
    }
    if (inFlightByItemKey.size > 0 || pumpRunning) {
      return 'draining';
    }
    return 'idle';
  }

  function buildSnapshot(items: readonly PendingChangeRecord[]): PendingChangesSnapshot {
    const { counts, nextRetryAt } = computeCountsAndNextRetry(items, clock.now());
    return {
      engineState: resolveEngineState(),
      items,
      counts,
      inFlightCount: inFlightByItemKey.size,
      nextRetryAt,
      lastDrainAt,
      appTooOldDetails,
    };
  }

  function emitSnapshot(items: readonly PendingChangeRecord[] = itemsCache): PendingChangesSnapshot {
    itemsCache = items;
    const next = buildSnapshot(items);
    snapshot = next;
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) {
        listener(next);
      }
    }
    return next;
  }

  async function refreshSnapshot(): Promise<PendingChangesSnapshot> {
    const items = await durableStore.listPendingChanges();
    return emitSnapshot(items);
  }

  function clearRetryTimer(): void {
    if (retryTimer !== null) {
      clock.clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function notifyIdleWaitersIfSettled(): void {
    if (pumpRunning || pumpNeeded || inFlightByItemKey.size > 0) {
      return;
    }
    for (const resolve of [...idleWaiters]) {
      idleWaiters.delete(resolve);
      resolve();
    }
  }

  function buildWipeEvent(reason: TerminalWipeReason): TerminalWipeEvent {
    const familyId =
      authSession.state.status === 'signed_in' ? authSession.state.familyId : undefined;
    return {
      reason,
      instanceUrl: baseUrl,
      ...(familyId ? { familyId } : {}),
    };
  }

  function abortAllInFlight(): void {
    for (const worker of inFlightByItemKey.values()) {
      worker.controller.abort();
    }
  }

  async function haltAppTooOld(details: AppTooOldDetails): Promise<void> {
    if (haltedState === 'paused_app_too_old') {
      return;
    }
    haltedState = 'paused_app_too_old';
    appTooOldDetails = details;
    clearRetryTimer();
    abortAllInFlight();
    await refreshSnapshot();
    onAppTooOld?.(details);
  }

  async function haltRevoked(reason: TerminalWipeReason): Promise<void> {
    if (haltedState === 'revoked') {
      return;
    }
    haltedState = 'revoked';
    clearRetryTimer();
    abortAllInFlight();
    emitSnapshot();
    await onTerminalAuthRejection?.(buildWipeEvent(reason));
  }

  function buildReplayContext<TPayload>(
    record: PendingChangeRecord,
    accessToken: string,
    signal: AbortSignal,
  ): PendingReplayContext<TPayload> {
    const buildHeaders = (
      extra?: HeadersInit,
      headerOpts?: {
        readonly includeIdempotencyKey?: boolean;
        readonly includeIfMatch?: boolean;
      },
    ): Headers => {
      const headers = new Headers(extra);
      headers.set('Authorization', `Bearer ${accessToken}`);
      headers.set(MOBILE_PROTOCOL_HEADER, String(protocolRevision));
      if (headerOpts?.includeIdempotencyKey !== false) {
        headers.set(IDEMPOTENCY_KEY_HEADER, record.idempotencyKey);
      }
      if (
        headerOpts?.includeIfMatch !== false &&
        record.ifMatch !== null &&
        record.ifMatch.trim().length > 0
      ) {
        headers.set('If-Match', record.ifMatch);
      }
      return headers;
    };

    const sendRequest: PendingReplayContext<TPayload>['sendRequest'] = async (
      requestPath,
      init = {},
    ) => {
      const {
        jsonBody,
        includeIdempotencyKey = true,
        includeIfMatch = true,
        headers: extraHeaders,
        body: rawBody,
        ...restInit
      } = init;
      const url = /^https?:\/\//i.test(requestPath)
        ? requestPath
        : `${baseUrl}${requestPath.startsWith('/') ? requestPath : `/${requestPath}`}`;
      const headers = buildHeaders(extraHeaders, {
        includeIdempotencyKey,
        includeIfMatch,
      });
      if (!headers.has('Accept')) {
        headers.set('Accept', 'application/json');
      }
      let body = rawBody;
      if (jsonBody !== undefined) {
        if (!headers.has('Content-Type')) {
          headers.set('Content-Type', 'application/json');
        }
        body = JSON.stringify(jsonBody);
      }
      return fetchImpl(url, {
        ...restInit,
        headers,
        body,
        signal,
        cache: 'no-store',
      });
    };

    return {
      instanceUrl: baseUrl,
      record: record as PendingChangeRecord & { readonly payload: TPayload },
      accessToken,
      protocolRevision,
      signal,
      fetchImpl,
      nowMs: () => clock.now(),
      buildHeaders: (extra) => buildHeaders(extra),
      sendRequest,
    };
  }

  async function resetRowToPendingSafe(recordId: string): Promise<void> {
    if (isDiscarding(recordId) || haltedState === 'revoked') {
      return;
    }
    try {
      await durableStore.updatePendingChange(recordId, {
        status: 'pending',
        nextRetryAt: null,
        updatedAt: clock.nowIso(),
      });
    } catch {
      // Best-effort reset if database is already closing during shutdown.
    }
  }

  async function applyRetryableOutcome(
    record: PendingChangeRecord,
    rule: PendingActionReplayRule<unknown>,
    outcome: Extract<PendingReplayOutcome, { readonly kind: 'retryable' }>,
  ): Promise<void> {
    if (outcome.affectsReachability !== false) {
      if (typeof outcome.statusCode === 'number' && outcome.statusCode < 500) {
        reachability?.recordSuccess(clock.nowIso());
      } else {
        const reason =
          classifyReachabilityFailure({
            status: outcome.statusCode,
            error: outcome.error,
            osNetworkConnected: reachability?.getOsNetworkConnected(),
          }) ?? 'instance_unreachable';
        reachability?.recordFailure(reason);
      }
    }

    if (isDiscarding(record.id) || haltedState === 'revoked') {
      return;
    }

    const nextAttemptCount = record.attemptCount + 1;
    const maxAttempts = rule.maxRetryAttempts ?? options.maxRetryAttempts;
    const nowIso = clock.nowIso();

    if (maxAttempts !== undefined && nextAttemptCount >= maxAttempts) {
      await durableStore.updatePendingChange(record.id, {
        status: 'failed',
        attemptCount: nextAttemptCount,
        lastAttemptAt: nowIso,
        nextRetryAt: null,
        lastError: outcome.message,
        lastErrorCode: outcome.code ?? 'max_retries_exceeded',
        updatedAt: nowIso,
      });
      return;
    }

    const expDelay = Math.min(
      maxDelayMs,
      initialDelayMs * Math.pow(2, Math.max(0, nextAttemptCount - 1)),
    );
    const delayMs =
      outcome.retryAfterMs !== undefined ? Math.max(0, outcome.retryAfterMs) : expDelay;
    const nextRetryAt = new Date(clock.now() + delayMs).toISOString();

    await durableStore.updatePendingChange(record.id, {
      status: 'pending',
      attemptCount: nextAttemptCount,
      lastAttemptAt: nowIso,
      nextRetryAt,
      lastError: outcome.message,
      lastErrorCode: outcome.code ?? 'retryable_error',
      updatedAt: nowIso,
    });
  }

  async function executeWorker(
    record: PendingChangeRecord,
    rule: PendingActionReplayRule<unknown>,
    worker: InFlightWorker,
  ): Promise<void> {
    const { signal } = worker.controller;
    try {
      let activeToken = (await authSession.getAccessToken())?.trim() || null;

      if (signal.aborted || !started || haltedState !== null || isDiscarding(record.id)) {
        await resetRowToPendingSafe(record.id);
        return;
      }

      if (!activeToken) {
        if (authSession.state.status === 'app_too_old') {
          await resetRowToPendingSafe(record.id);
          await haltAppTooOld({
            minMobileProtocolRevision: authSession.state.minMobileProtocolRevision,
            serverVersion: authSession.state.serverVersion,
          });
          return;
        }
        if (authSession.state.status === 'signed_out') {
          // Stop scheduling further passes immediately so we do not spin or hammer
          // durable.db while a sign-out wipe is tearing down storage.
          started = false;
          pumpNeeded = false;
          clearRetryTimer();
          unsubscribeReachability?.();
          unsubscribeReachability = null;
          unsubscribeNetworkHint?.();
          unsubscribeNetworkHint = null;
          abortAllInFlight();
          await resetRowToPendingSafe(record.id);
          emitSnapshot();
          return;
        }
        await applyRetryableOutcome(record, rule, {
          kind: 'retryable',
          code: 'no_access_token',
          message: 'No access token available for pending change replay',
          affectsReachability: false,
        });
        return;
      }

      let refreshedOnce = false;
      let outcome: PendingReplayOutcome;

      for (;;) {
        if (signal.aborted || !started || haltedState !== null || isDiscarding(record.id)) {
          await resetRowToPendingSafe(record.id);
          return;
        }

        // Re-verify the row still exists in durable.db after async token lookup so a
        // concurrent discardItem()/cancelItem() that completed before this worker
        // launched can never send a cancelled mutation over the network.
        const stillPresent = await durableStore.getPendingChangeById(record.id);
        if (!stillPresent || signal.aborted || !started || haltedState !== null || isDiscarding(record.id)) {
          if (stillPresent && !isDiscarding(record.id)) {
            await resetRowToPendingSafe(record.id);
          }
          return;
        }

        const ctx = buildReplayContext(record, activeToken, signal);
        worker.dispatched = true;
        try {
          outcome = await rule.execute(ctx);
        } catch (error) {
          if (signal.aborted || isAbortError(error) || !started || haltedState !== null) {
            await resetRowToPendingSafe(record.id);
            return;
          }
          outcome = {
            kind: 'retryable',
            code: 'network_error',
            message: formatError(error),
            error,
          };
        }

        worker.settledOutcome = outcome.kind;

        // If the server already accepted this mutation before an abort/cancel landed,
        // fall through to the `'succeeded'` commit handler so the durable row is
        // removed, `completedIds` records it, and `cancelItem` reports `already_completed`.
        if (outcome.kind === 'succeeded') {
          break;
        }

        if (signal.aborted || isDiscarding(record.id)) {
          await resetRowToPendingSafe(record.id);
          return;
        }

        if (outcome.kind === 'unauthorized') {
          reachability?.recordSuccess(clock.nowIso());
          // The server explicitly rejected the attempt with 401 without applying the
          // mutation. Reset `dispatched` before token refresh so a cancel arriving
          // while parked in `refreshSession` knows no active mutation request is out.
          worker.dispatched = false;
          if (refreshedOnce) {
            outcome = {
              kind: 'retryable',
              statusCode: 401,
              code: 'unauthenticated',
              message: outcome.message ?? 'Request remained unauthorized after token refresh',
            };
            break;
          }
          refreshedOnce = true;
          const refreshed = await authSession.refreshSession({
            force: true,
            staleAccessToken: activeToken,
          });
          if (signal.aborted || !started || isDiscarding(record.id)) {
            await resetRowToPendingSafe(record.id);
            return;
          }
          switch (refreshed.status) {
            case 'ok':
              activeToken = refreshed.accessToken;
              continue;
            case 'app_too_old':
              await resetRowToPendingSafe(record.id);
              await haltAppTooOld({
                minMobileProtocolRevision: refreshed.minMobileProtocolRevision,
                serverVersion: refreshed.serverVersion,
              });
              return;
            case 'terminal_rejected':
              await haltRevoked(refreshed.reason);
              return;
            case 'transient_error':
              outcome = {
                kind: 'retryable',
                code: 'refresh_transient_error',
                message: formatError(refreshed.error),
                error: refreshed.error,
              };
              break;
          }
          break;
        }

        break;
      }

      if (haltedState === 'revoked') {
        return;
      }

      if (outcome.kind !== 'succeeded' && isDiscarding(record.id)) {
        return;
      }

      if (outcome.kind !== 'succeeded' && haltedState === 'paused_app_too_old') {
        await resetRowToPendingSafe(record.id);
        return;
      }

      const nowIso = clock.nowIso();

      switch (outcome.kind) {
        case 'app_too_old':
          reachability?.recordSuccess(nowIso);
          await resetRowToPendingSafe(record.id);
          await haltAppTooOld({
            minMobileProtocolRevision: outcome.minMobileProtocolRevision,
            serverVersion: outcome.serverVersion,
          });
          return;

        case 'terminal_revoked':
          reachability?.recordSuccess(nowIso);
          await haltRevoked(outcome.reason);
          return;

        case 'succeeded': {
          reachability?.recordSuccess(nowIso);
          recordCompletedId(record.id);
          const removed = await durableStore.removePendingChange(record.id);
          lastDrainAt = nowIso;
          if (removed && cacheStore && rule.onSuccessCache) {
            try {
              await rule.onSuccessCache(
                cacheStore,
                record,
                outcome.data,
                outcome.etag ?? null,
              );
            } catch {
              // Cache is disposable/rebuildable (ADR-0036); never fail or re-queue a
              // server-committed mutation because a cache projection threw.
            }
          }
          return;
        }

        case 'conflict':
          reachability?.recordSuccess(nowIso);
          await durableStore.updatePendingChange(record.id, {
            status: 'conflict',
            attemptCount: record.attemptCount + 1,
            lastAttemptAt: nowIso,
            nextRetryAt: null,
            lastError: outcome.message,
            lastErrorCode: outcome.code,
            updatedAt: nowIso,
          });
          return;

        case 'permanent_failed':
          if (typeof outcome.statusCode === 'number' && outcome.statusCode < 500) {
            reachability?.recordSuccess(nowIso);
          }
          await durableStore.updatePendingChange(record.id, {
            status: 'failed',
            attemptCount: record.attemptCount + 1,
            lastAttemptAt: nowIso,
            nextRetryAt: null,
            lastError: outcome.message,
            lastErrorCode: outcome.code,
            updatedAt: nowIso,
          });
          return;

        case 'waiting_user':
          await durableStore.updatePendingChange(record.id, {
            status: 'waiting_user',
            attemptCount: record.attemptCount + 1,
            lastAttemptAt: nowIso,
            nextRetryAt: null,
            lastError: outcome.message,
            lastErrorCode: outcome.code,
            updatedAt: nowIso,
          });
          return;

        case 'retryable':
          await applyRetryableOutcome(record, rule, outcome);
          return;
      }
    } finally {
      const current = inFlightByItemKey.get(record.itemKey);
      if (current?.recordId === record.id) {
        inFlightByItemKey.delete(record.itemKey);
      }
      if (started && haltedState === null) {
        scheduleDrain();
      } else {
        notifyIdleWaitersIfSettled();
      }
    }
  }

  async function runPumpOnce(): Promise<void> {
    if (!started || haltedState !== null) {
      clearRetryTimer();
      if (haltedState !== 'revoked') {
        await refreshSnapshot();
      }
      return;
    }

    if (pendingIgnoreBackoff) {
      pendingIgnoreBackoff = false;
      const existing = await durableStore.listPendingChanges({ status: 'pending' });
      const nowIso = clock.nowIso();
      for (const row of existing) {
        if (row.nextRetryAt !== null && !inFlightByItemKey.has(row.itemKey)) {
          await durableStore.updatePendingChange(row.id, {
            nextRetryAt: null,
            updatedAt: nowIso,
          });
        }
      }
    }

    const items = await durableStore.listPendingChanges();
    const nowMs = clock.now();
    const activeRowIds = new Set(items.map((row) => row.id));
    const seenItemKeys = new Set<string>();
    const readyHeads: PendingChangeRecord[] = [];
    let earliestNextRetryMs = Infinity;

    // Strict per-item FIFO + causal dependency ordering + zero head-of-line blocking
    // across independent subtrees:
    // Only the lowest-seq row per itemKey is inspected. If that head is stuck
    // (`conflict`, `failed`, `waiting_user`), in-flight, waiting for backoff, or
    // waiting on an unsatisfied causal dependency (`dependsOnIds` still in the queue),
    // later rows for the SAME itemKey (and dependents) wait while ALL OTHER independent
    // itemKeys continue draining immediately.
    for (const row of items) {
      if (seenItemKeys.has(row.itemKey)) {
        continue;
      }
      seenItemKeys.add(row.itemKey);

      if (inFlightByItemKey.has(row.itemKey)) {
        continue;
      }
      if (row.status !== 'pending') {
        continue;
      }
      if (
        row.dependsOnIds.length > 0 &&
        row.dependsOnIds.some((depId) => depId !== row.id && activeRowIds.has(depId))
      ) {
        continue;
      }
      if (row.nextRetryAt !== null) {
        const retryMs = Date.parse(row.nextRetryAt);
        if (Number.isFinite(retryMs) && retryMs > nowMs) {
          if (retryMs < earliestNextRetryMs) {
            earliestNextRetryMs = retryMs;
          }
          continue;
        }
      }
      if (options.replayFilter && !options.replayFilter(row)) {
        continue;
      }
      readyHeads.push(row);
    }

    let mutatedRows = false;
    while (inFlightByItemKey.size < maxConcurrency && readyHeads.length > 0) {
      if (!started || haltedState !== null) {
        break;
      }
      const head = readyHeads.shift()!;
      if (isDiscarding(head.id)) {
        continue;
      }
      const rule = registry.get(head.action);
      if (!rule) {
        const nowIso = clock.nowIso();
        await durableStore.updatePendingChange(head.id, {
          status: 'failed',
          lastError: `No replay rule registered for action "${head.action}"`,
          lastErrorCode: 'unregistered_action',
          nextRetryAt: null,
          updatedAt: nowIso,
        });
        mutatedRows = true;
        continue;
      }

      const marked = await durableStore.updatePendingChange(head.id, {
        status: 'in_flight',
        nextRetryAt: null,
        updatedAt: clock.nowIso(),
      });
      if (!marked) {
        continue;
      }
      if (isDiscarding(marked.id) || !started || haltedState !== null) {
        if (!isDiscarding(marked.id) && haltedState !== 'revoked') {
          await resetRowToPendingSafe(marked.id);
        }
        continue;
      }
      mutatedRows = true;

      const controller = new AbortController();
      const worker: InFlightWorker = {
        recordId: marked.id,
        controller,
        promise: Promise.resolve(),
        dispatched: false,
        settledOutcome: null,
      };
      inFlightByItemKey.set(marked.itemKey, worker);
      worker.promise = executeWorker(marked, rule, worker);
    }

    clearRetryTimer();
    if (started && haltedState === null && earliestNextRetryMs < Infinity) {
      const delayMs = Math.max(0, earliestNextRetryMs - clock.now());
      retryTimer = clock.setTimeout(() => {
        retryTimer = null;
        if (started && haltedState === null) {
          scheduleDrain();
        }
      }, delayMs);
    }

    if (mutatedRows) {
      await refreshSnapshot();
    } else {
      emitSnapshot(items);
    }
  }

  function scheduleDrain(options?: { readonly ignoreBackoff?: boolean }): void {
    if (!started || haltedState !== null) {
      notifyIdleWaitersIfSettled();
      return;
    }
    if (options?.ignoreBackoff) {
      pendingIgnoreBackoff = true;
    }
    pumpNeeded = true;
    if (pumpRunning) {
      return;
    }
    pumpRunning = true;
    void (async () => {
      try {
        while (pumpNeeded) {
          pumpNeeded = false;
          await runPumpOnce();
        }
      } finally {
        pumpRunning = false;
        if (pumpNeeded && started && haltedState === null) {
          scheduleDrain();
        } else {
          emitSnapshot();
          notifyIdleWaitersIfSettled();
        }
      }
    })();
  }

  async function waitForIdle(): Promise<void> {
    if (!pumpRunning && !pumpNeeded && inFlightByItemKey.size === 0) {
      return;
    }
    await new Promise<void>((resolve) => {
      idleWaiters.add(resolve);
    });
  }

  async function start(): Promise<void> {
    if (started || haltedState !== null) {
      return;
    }
    started = true;

    // Crash recovery: any row left in `in_flight` by a prior process kill resets
    // cleanly to `pending` while keeping its exact `idempotencyKey`, `ifMatch`,
    // `attemptCount`, and `seq` intact.
    const staleInFlight = await durableStore.listPendingChanges({ status: 'in_flight' });
    const nowIso = clock.nowIso();
    for (const row of staleInFlight) {
      await durableStore.updatePendingChange(row.id, {
        status: 'pending',
        nextRetryAt: null,
        updatedAt: nowIso,
      });
    }

    await refreshSnapshot();

    if (reachability) {
      lastReachabilityStatus = reachability.getState().status;
      unsubscribeReachability = reachability.subscribe((next) => {
        const previous = lastReachabilityStatus;
        lastReachabilityStatus = next.status;
        if (
          started &&
          haltedState === null &&
          next.status === 'online' &&
          previous !== 'online'
        ) {
          scheduleDrain({ ignoreBackoff: true });
        }
      });
      unsubscribeNetworkHint = reachability.subscribeNetworkHintOnline(() => {
        if (started && haltedState === null) {
          scheduleDrain({ ignoreBackoff: true });
        }
      });
    }

    scheduleDrain();
  }

  async function stop(): Promise<void> {
    started = false;
    pumpNeeded = false;
    clearRetryTimer();
    unsubscribeReachability?.();
    unsubscribeReachability = null;
    unsubscribeNetworkHint?.();
    unsubscribeNetworkHint = null;

    abortAllInFlight();
    const workers = [...inFlightByItemKey.values()].map((w) => w.promise);
    if (workers.length > 0) {
      await Promise.allSettled(workers);
    }
    await waitForIdle();
    if (haltedState !== 'revoked') {
      try {
        await refreshSnapshot();
      } catch {
        emitSnapshot();
      }
    } else {
      emitSnapshot();
    }
  }

  async function enqueue<TPayload = unknown>(
    input: EnqueuePendingActionInput<TPayload>,
  ): Promise<PendingChangeRecord> {
    const rule = registry.require(input.action) as PendingActionReplayRule<TPayload>;
    const id = input.id?.trim() || `chg_${newIdempotencyKey()}`;
    const idempotencyKey = input.idempotencyKey?.trim() || newIdempotencyKey();
    const createdAt = clock.nowIso();

    let committedRecord: PendingChangeRecord;
    try {
      if (cacheStore) {
        const { durableResult } = await writeDurableThenCache(durableStore, cacheStore, {
          writeDurable: (durable) =>
            durable.enqueuePendingChange({
              id,
              itemKey: input.itemKey,
              entityType: input.entityType,
              entityId: input.entityId,
              action: rule.action,
              payload: input.payload,
              idempotencyKey,
              ifMatch: input.ifMatch ?? null,
              dependsOnIds: input.dependsOnIds,
              status: 'pending',
              displayLabel: input.displayLabel ?? null,
              createdAt,
            }),
          onAfterDurableCommit: input.onAfterDurableCommit,
          writeCache: async (cache, durableRow) => {
            if (rule.applyOptimisticCache) {
              await rule.applyOptimisticCache(
                cache,
                durableRow as PendingChangeRecord & { readonly payload: TPayload },
              );
            }
          },
        });
        committedRecord = durableResult;
      } else {
        committedRecord = await durableStore.enqueuePendingChange({
          id,
          itemKey: input.itemKey,
          entityType: input.entityType,
          entityId: input.entityId,
          action: rule.action,
          payload: input.payload,
          idempotencyKey,
          ifMatch: input.ifMatch ?? null,
          dependsOnIds: input.dependsOnIds,
          status: 'pending',
          displayLabel: input.displayLabel ?? null,
          createdAt,
        });
        if (input.onAfterDurableCommit) {
          await input.onAfterDurableCommit(committedRecord);
        }
      }
    } catch (error) {
      if (error instanceof CacheProjectionError) {
        // Durable row ALREADY committed cleanly; refresh snapshot and schedule drain
        // (when started) so the saved change is visible and replays instead of looking lost.
        await refreshSnapshot().catch(() => undefined);
        if (started && haltedState === null) {
          scheduleDrain();
        }
      }
      throw error;
    }

    await refreshSnapshot();
    if (started && haltedState === null) {
      scheduleDrain();
    }
    return committedRecord;
  }

  async function flush(
    flushOptions: FlushPendingChangesOptions = {},
  ): Promise<PendingChangesSnapshot> {
    if (!started || haltedState !== null) {
      if (haltedState === 'revoked') {
        return snapshot;
      }
      return refreshSnapshot();
    }
    scheduleDrain({ ignoreBackoff: flushOptions.ignoreBackoff });
    await waitForIdle();
    if (haltedState === 'revoked') {
      return snapshot;
    }
    return refreshSnapshot();
  }

  async function retryItem(
    id: string,
    overrides?: RetryPendingItemOverrides,
  ): Promise<PendingChangeRecord | null> {
    const existing = await durableStore.getPendingChangeById(id);
    if (!existing) {
      return null;
    }
    if (inFlightByItemKey.get(existing.itemKey)?.recordId === id) {
      return existing;
    }
    const updated = await durableStore.updatePendingChange(id, {
      status: 'pending',
      nextRetryAt: null,
      lastError: null,
      lastErrorCode: null,
      ...(overrides?.idempotencyKey !== undefined
        ? { idempotencyKey: overrides.idempotencyKey }
        : {}),
      ...(overrides?.ifMatch !== undefined ? { ifMatch: overrides.ifMatch } : {}),
      ...(overrides?.payload !== undefined ? { payload: overrides.payload } : {}),
      updatedAt: clock.nowIso(),
    });
    await refreshSnapshot();
    if (updated && started && haltedState === null) {
      scheduleDrain();
    }
    return updated;
  }

  async function retryAll(
    retryOptions: RetryAllPendingChangesOptions = {},
  ): Promise<number> {
    const includeConflicts = retryOptions.includeConflicts === true;
    const items = await durableStore.listPendingChanges();
    const nowIso = clock.nowIso();
    let count = 0;

    for (const item of items) {
      if (inFlightByItemKey.get(item.itemKey)?.recordId === item.id) {
        continue;
      }
      const needsReset =
        item.status === 'failed' ||
        item.status === 'waiting_user' ||
        (includeConflicts && item.status === 'conflict') ||
        (item.status === 'pending' && item.nextRetryAt !== null);
      if (!needsReset) {
        continue;
      }
      const updated = await durableStore.updatePendingChange(item.id, {
        status: 'pending',
        nextRetryAt: null,
        lastError: null,
        lastErrorCode: null,
        updatedAt: nowIso,
      });
      if (updated) {
        count += 1;
      }
    }

    await refreshSnapshot();
    if (count > 0 && started && haltedState === null) {
      scheduleDrain();
    }
    return count;
  }

  async function cancelItemInternal(
    rawId: string,
    options: { readonly refreshAndSchedule: boolean },
  ): Promise<CancelPendingChangeResult> {
    const id = rawId.trim();
    if (!id) {
      return { id: rawId, status: 'not_found' };
    }

    // Shield the mutation ID synchronously before any await so runPumpOnce()
    // cannot dispatch a new worker while we inspect durable.db.
    beginDiscarding(id);
    try {
      const existing = await durableStore.getPendingChangeById(id);
      if (!existing) {
        if (completedIds.has(id)) {
          return { id, status: 'already_completed' };
        }
        return { id, status: 'not_found' };
      }

      let wasDispatched = false;
      let workerSucceeded = false;

      const worker = inFlightByItemKey.get(existing.itemKey);
      if (worker && worker.recordId === id) {
        worker.controller.abort();
        await worker.promise.catch(() => undefined);
        wasDispatched = worker.dispatched;
        workerSucceeded = worker.settledOutcome === 'succeeded';
      }

      if (workerSucceeded || completedIds.has(id)) {
        await durableStore.removePendingChange(id).catch(() => false);
        if (options.refreshAndSchedule) {
          await refreshSnapshot();
          if (started && haltedState === null) {
            scheduleDrain();
          }
        }
        return { id, status: 'already_completed', record: existing };
      }

      const removed = await durableStore.removePendingChange(id);
      if (!removed) {
        if (completedIds.has(id)) {
          if (options.refreshAndSchedule) {
            await refreshSnapshot();
            if (started && haltedState === null) {
              scheduleDrain();
            }
          }
          return { id, status: 'already_completed', record: existing };
        }
        return { id, status: 'not_found' };
      }

      if (cacheStore) {
        const rule = registry.get(existing.action);
        if (rule?.onDiscardCache) {
          try {
            await rule.onDiscardCache(cacheStore, existing);
          } catch {
            // Cache is disposable/rebuildable; never fail cancel on cache cleanup error.
          }
        }
      }

      if (options.refreshAndSchedule) {
        await refreshSnapshot();
        if (started && haltedState === null) {
          scheduleDrain();
        }
      }

      return wasDispatched
        ? { id, status: 'cancelled_in_flight', record: existing }
        : { id, status: 'cancelled', record: existing };
    } finally {
      endDiscarding(id);
    }
  }

  async function cancelItem(id: string): Promise<CancelPendingChangeResult> {
    return cancelItemInternal(id, { refreshAndSchedule: true });
  }

  async function cancelItems(
    ids: readonly string[],
  ): Promise<readonly CancelPendingChangeResult[]> {
    if (ids.length === 0) {
      return [];
    }
    const normalized = ids.map((id) => id.trim());
    for (const id of normalized) {
      if (id) {
        beginDiscarding(id);
      }
    }
    try {
      const results: CancelPendingChangeResult[] = [];
      for (const id of normalized) {
        try {
          results.push(await cancelItemInternal(id, { refreshAndSchedule: false }));
        } catch (error) {
          results.push({ id, status: 'error', error });
        }
      }
      await refreshSnapshot().catch(() => undefined);
      if (started && haltedState === null) {
        scheduleDrain();
      }
      return results;
    } finally {
      for (const id of normalized) {
        if (id) {
          endDiscarding(id);
        }
      }
    }
  }

  async function discardItem(id: string): Promise<boolean> {
    const result = await cancelItem(id);
    return result.status === 'cancelled' || result.status === 'cancelled_in_flight';
  }

  return {
    start,
    stop,
    enqueue,
    flush,
    retryItem,
    retryAll,
    discardItem,
    cancelItem,
    cancelItems,
    refreshSnapshot,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
