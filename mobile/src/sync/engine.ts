import { parseLatestSeq } from '@outpost/api-client';
import type { QueryClient } from '@tanstack/react-query';
import type { EventSourceMessage } from 'eventsource-parser';

import type {
  ForegroundLifecycleSource,
  TerminalWipeEvent,
  TerminalWipeReason,
} from '../core/contracts';
import { normalizeInstanceUrl, type HostHttpScheduler } from '../core/http';
import type { CacheStore } from '../storage/cache-db';
import { runDeltaCatchUp } from './catch-up';
import {
  invalidateAllSyncQueries,
  invalidateQueriesForChanges,
  invalidateQueriesForOperationalEvent,
  type SyncPillarInvalidationRegistry,
} from './invalidation';
import {
  classifyReachabilityFailure,
  createInstanceReachabilityTracker,
  type InstanceReachabilityTracker,
} from './reachability';
import { connectMobileSseStream } from './sse';
import {
  createSystemSyncClock,
  type AppTooOldDetails,
  type SyncAuthSession,
  type SyncChangeItem,
  type SyncClock,
  type SyncEngineListener,
  type SyncEngineSnapshot,
  type SyncSseState,
  type SyncTimerHandle,
} from './types';

export const DEFAULT_SSE_INITIAL_BACKOFF_MS = 1_000;
export const DEFAULT_SSE_MAX_BACKOFF_MS = 30_000;
export const DEFAULT_SSE_HEALTHY_CONNECTION_MS = 30_000;
export const DEFAULT_HEALTH_PROBE_INTERVAL_MS = 5_000;

export interface SyncBackoffConfig {
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly healthyDurationMs?: number;
}

export interface SyncHealthProbeConfig {
  /** Interval (ms) between foreground health probes while `offline` or `reconnecting` (default 5000ms). */
  readonly intervalMs?: number;
  /** Lightweight health probe invoked directly (bypassing TanStack Query / `onlineManager`). */
  readonly probe: (signal: AbortSignal) => void | Promise<unknown>;
}

export interface MobileSyncEngineOptions {
  readonly instanceUrl: string;
  readonly cacheStore: CacheStore;
  readonly queryClient: QueryClient;
  readonly authSession: SyncAuthSession;
  readonly foregroundLifecycle: ForegroundLifecycleSource;
  /**
   * Optional shared reachability tracker. If omitted, the engine creates and
   * owns one (accessible via `engine.reachability` and `engine.getSnapshot().reachability`).
   */
  readonly reachability?: InstanceReachabilityTracker;
  readonly clock?: SyncClock;
  readonly fetchImpl?: typeof fetch;
  /** Optional shared per-host HTTP scheduler forwarded to delta catch-up requests. */
  readonly scheduler?: HostHttpScheduler;
  readonly protocolRevision?: number;
  readonly pillars?: readonly string[];
  readonly pageLimit?: number;
  readonly maxPages?: number;
  readonly backoff?: SyncBackoffConfig;
  readonly invalidationRegistry?: SyncPillarInvalidationRegistry;
  /** Optional foreground health probe run while reachability is `offline`/`reconnecting` even when queries are paused. */
  readonly healthProbe?: SyncHealthProbeConfig;
  /** Optional reachability probe invoked when catch-up times out instead of blindly latching offline. */
  readonly onCatchUpTimeoutProbe?: () => void | Promise<unknown>;
  /** Rebuilds ONLY `cache.db` (defaults to `cacheStore.rebuild()`), preserving `durable.db`. */
  readonly onRebuildCache?: () => Promise<void>;
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
  readonly onTerminalAuthRejection?: (event: TerminalWipeEvent) => void | Promise<void>;
  readonly onEvent?: (event: EventSourceMessage) => void;
}

export interface MobileSyncEngine {
  readonly reachability: InstanceReachabilityTracker;
  start(): void;
  stop(): void;
  /** Immediately runs catch-up -> SSE when started, in foreground, and not halted. */
  triggerSyncNow(): void;
  getSnapshot(): SyncEngineSnapshot;
  subscribe(listener: SyncEngineListener): () => void;
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function parseItemChangedEvent(event: EventSourceMessage): SyncChangeItem | null {
  const payload = parseJsonObjectSafe(event.data);
  if (!payload) {
    return null;
  }
  const seqNum = typeof payload.seq === 'number' ? payload.seq : Number(event.id);
  const pillar = typeof payload.pillar === 'string' ? payload.pillar : '';
  const resourceType = typeof payload.resource_type === 'string' ? payload.resource_type : '';
  const resourceId = typeof payload.resource_id === 'string' ? payload.resource_id : '';
  const op = typeof payload.op === 'string' ? payload.op : 'upsert';

  if (!Number.isSafeInteger(seqNum) || seqNum < 0 || !pillar) {
    return null;
  }
  return {
    seq: seqNum,
    pillar,
    resource_type: resourceType,
    resource_id: resourceId,
    parent_id: typeof payload.parent_id === 'string' ? payload.parent_id : null,
    etag: typeof payload.etag === 'string' ? payload.etag : null,
    op,
  };
}

function formatError(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === 'string' && error) {
    return error;
  }
  return 'Sync connection interrupted';
}

/**
 * Coordinates mobile delta catch-up (`GET /api/v1/sync/changes`), foreground-only
 * SSE streaming (`GET /api/v1/events`), Instance reachability tracking, token
 * refresh on `auth.expired` / `401` (never wiping), and terminal auth rejection
 * delegation on `auth.revoked` / `refresh_rejected`.
 */
export function createMobileSyncEngine(options: MobileSyncEngineOptions): MobileSyncEngine {
  const baseUrl = normalizeInstanceUrl(options.instanceUrl);
  const {
    cacheStore,
    queryClient,
    authSession,
    foregroundLifecycle,
    fetchImpl,
    scheduler,
    protocolRevision,
    pillars,
    pageLimit,
    maxPages,
    invalidationRegistry,
    healthProbe,
    onCatchUpTimeoutProbe,
    onAppTooOld,
    onTerminalAuthRejection,
    onEvent,
  } = options;

  const clock: SyncClock = options.clock ?? createSystemSyncClock();
  const healthProbeIntervalMs = Math.max(
    1,
    Math.floor(healthProbe?.intervalMs ?? DEFAULT_HEALTH_PROBE_INTERVAL_MS),
  );
  const rebuildCache = options.onRebuildCache ?? (() => cacheStore.rebuild());
  const initialDelayMs = Math.max(
    1,
    Math.floor(options.backoff?.initialDelayMs ?? DEFAULT_SSE_INITIAL_BACKOFF_MS),
  );
  const maxDelayMs = Math.max(
    initialDelayMs,
    Math.floor(options.backoff?.maxDelayMs ?? DEFAULT_SSE_MAX_BACKOFF_MS),
  );
  const healthyDurationMs = Math.max(
    0,
    Math.floor(options.backoff?.healthyDurationMs ?? DEFAULT_SSE_HEALTHY_CONNECTION_MS),
  );

  const ownsReachability = options.reachability === undefined;
  const reachability =
    options.reachability ?? createInstanceReachabilityTracker({ clock });

  let started = false;
  let permanentlyHalted = false;
  let generation = 0;
  let activeController: AbortController | null = null;
  let retryTimer: SyncTimerHandle | null = null;
  let healthProbeTimer: SyncTimerHandle | null = null;
  let healthProbeController: AbortController | null = null;
  let healthProbeRunning = false;
  let healthProbeSeq = 0;
  let lastReachabilityStatus = reachability.getState().status;
  let unsubscribeLifecycle: (() => void) | null = null;
  let unsubscribeReachability: (() => void) | null = null;
  let unsubscribeNetworkHint: (() => void) | null = null;

  let currentCursor: bigint | null = null;
  let sseState: SyncSseState = 'idle';
  let lastSyncAt: string | null = null;
  let retryAttempt = 0;
  let nextBackoffMs = initialDelayMs;
  let consecutiveAuthRetries = 0;
  let lastError: string | null = null;
  let eventWorkTail: Promise<void> = Promise.resolve();

  const listeners = new Set<SyncEngineListener>();
  let snapshot: SyncEngineSnapshot = buildSnapshot();

  function buildSnapshot(): SyncEngineSnapshot {
    return {
      cursor: currentCursor !== null ? currentCursor.toString() : null,
      sseState,
      lastSyncAt,
      reachability: reachability.getState(),
      retryAttempt,
      lastError,
    };
  }

  function emitSnapshot(): void {
    const next = buildSnapshot();
    if (
      next.cursor === snapshot.cursor &&
      next.sseState === snapshot.sseState &&
      next.lastSyncAt === snapshot.lastSyncAt &&
      next.retryAttempt === snapshot.retryAttempt &&
      next.lastError === snapshot.lastError &&
      next.reachability === snapshot.reachability
    ) {
      return;
    }
    snapshot = next;
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) {
        listener(next);
      }
    }
  }

  function clearRetryTimer(): void {
    if (retryTimer !== null) {
      clock.clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function stopHealthProbe(): void {
    healthProbeSeq += 1;
    if (healthProbeTimer !== null) {
      clock.clearTimeout(healthProbeTimer);
      healthProbeTimer = null;
    }
    if (healthProbeController) {
      healthProbeController.abort();
      healthProbeController = null;
    }
    healthProbeRunning = false;
  }

  function needsForegroundHealthProbe(): boolean {
    if (!healthProbe || !started || permanentlyHalted) {
      return false;
    }
    if (foregroundLifecycle.getState() !== 'foreground') {
      return false;
    }
    const status = reachability.getState().status;
    return status === 'offline' || status === 'reconnecting';
  }

  function scheduleHealthProbeIfNeeded(): void {
    if (!needsForegroundHealthProbe()) {
      stopHealthProbe();
      return;
    }
    if (healthProbeTimer !== null || healthProbeRunning) {
      return;
    }
    healthProbeTimer = clock.setTimeout(() => {
      healthProbeTimer = null;
      if (!needsForegroundHealthProbe() || !healthProbe) {
        return;
      }
      const runSeq = ++healthProbeSeq;
      const controller = new AbortController();
      healthProbeController = controller;
      healthProbeRunning = true;
      void Promise.resolve(healthProbe.probe(controller.signal))
        .catch(() => undefined)
        .finally(() => {
          if (runSeq !== healthProbeSeq) {
            return;
          }
          if (healthProbeController === controller) {
            healthProbeController = null;
          }
          healthProbeRunning = false;
          scheduleHealthProbeIfNeeded();
        });
    }, healthProbeIntervalMs);
  }

  function resetBackoff(): void {
    retryAttempt = 0;
    nextBackoffMs = initialDelayMs;
    consecutiveAuthRetries = 0;
  }

  function abortActiveWork(): void {
    clearRetryTimer();
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
  }

  function beginNewGeneration(): { readonly gen: number; readonly signal: AbortSignal } {
    generation += 1;
    abortActiveWork();
    const controller = new AbortController();
    activeController = controller;
    return { gen: generation, signal: controller.signal };
  }

  function isCurrent(gen: number): boolean {
    return (
      gen === generation &&
      started &&
      !permanentlyHalted &&
      foregroundLifecycle.getState() === 'foreground'
    );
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

  function haltAppTooOld(details: AppTooOldDetails): void {
    permanentlyHalted = true;
    generation += 1;
    abortActiveWork();
    stopHealthProbe();
    sseState = 'blocked_app_too_old';
    lastError = null;
    emitSnapshot();
    onAppTooOld?.(details);
  }

  async function haltRevoked(reason: TerminalWipeReason): Promise<void> {
    if (permanentlyHalted && sseState === 'revoked') {
      return;
    }
    permanentlyHalted = true;
    generation += 1;
    abortActiveWork();
    stopHealthProbe();
    sseState = 'revoked';
    lastError = null;
    emitSnapshot();
    await onTerminalAuthRejection?.(buildWipeEvent(reason));
  }

  function scheduleReconnect(gen: number, errorMessage: string): void {
    if (!isCurrent(gen)) {
      return;
    }
    clearRetryTimer();
    const delayMs = nextBackoffMs;
    retryAttempt += 1;
    nextBackoffMs = Math.min(maxDelayMs, nextBackoffMs * 2);
    sseState = 'reconnecting';
    lastError = errorMessage;
    emitSnapshot();

    retryTimer = clock.setTimeout(() => {
      retryTimer = null;
      if (!isCurrent(gen)) {
        return;
      }
      void runSyncCycle(beginNewGeneration());
    }, delayMs);
  }

  function enqueueEventWork(gen: number, task: () => Promise<void>): void {
    const next = eventWorkTail.then(async () => {
      if (!isCurrent(gen)) {
        return;
      }
      try {
        await task();
      } catch (error) {
        if (isCurrent(gen)) {
          lastError = formatError(error);
          emitSnapshot();
        }
      }
    });
    eventWorkTail = next;
  }

  async function handleSseMessage(
    gen: number,
    signal: AbortSignal,
    msg: EventSourceMessage,
  ): Promise<void> {
    if (!isCurrent(gen)) {
      return;
    }

    if (msg.event === 'item.changed') {
      const change = parseItemChangedEvent(msg);
      if (change) {
        const seq = BigInt(change.seq);
        const nowIso = clock.nowIso();
        const hasSequenceGap = currentCursor !== null && seq > currentCursor + 1n;

        if (hasSequenceGap) {
          // Multi-row server transactions (e.g. Mail triage appending `mail_message`
          // delete/move + `mail_folder` count rows) may notify only the final seq over
          // SSE. Catch up `/api/v1/sync/changes` before advancing past the gap so
          // intermediate tombstones and folder/book moves are never skipped.
          const gapCatchUp = await runDeltaCatchUp({
            instanceUrl: baseUrl,
            cacheStore,
            queryClient,
            authSession,
            fetchImpl,
            scheduler,
            protocolRevision,
            pillars,
            pageLimit,
            maxPages,
            signal,
            reachability,
            clock,
            invalidationRegistry,
            onTimeoutProbe: onCatchUpTimeoutProbe,
            onRebuildCache: rebuildCache,
            nowIso: () => clock.nowIso(),
          });
          if (!isCurrent(gen)) {
            return;
          }
          if (gapCatchUp.status === 'caught_up') {
            const caughtCursor = parseLatestSeq(gapCatchUp.cursor);
            if (caughtCursor !== undefined) {
              currentCursor = caughtCursor;
            }
            lastSyncAt = clock.nowIso();
            emitSnapshot();
          } else if (gapCatchUp.status === 'rebuilt') {
            currentCursor =
              gapCatchUp.cursor !== null ? (parseLatestSeq(gapCatchUp.cursor) ?? null) : null;
            lastSyncAt = clock.nowIso();
            emitSnapshot();
          } else if (gapCatchUp.status === 'app_too_old') {
            haltAppTooOld({
              minMobileProtocolRevision: gapCatchUp.minMobileProtocolRevision,
              serverVersion: gapCatchUp.serverVersion,
            });
            return;
          } else if (gapCatchUp.status === 'terminal_rejected') {
            await haltRevoked(gapCatchUp.reason);
            return;
          } else if (gapCatchUp.status === 'signed_out') {
            abortActiveWork();
            sseState = 'stopped';
            emitSnapshot();
            return;
          } else if (gapCatchUp.status === 'error') {
            // Never advance `currentCursor` over an un-replayed gap; still invalidate
            // the received change so active screens refresh while reconnect catches up.
            await invalidateQueriesForChanges(queryClient, [change], invalidationRegistry, {
              cacheStore,
            });
            if (!isCurrent(gen)) {
              return;
            }
            lastError = formatError(gapCatchUp.error);
            emitSnapshot();
          }
        } else {
          await invalidateQueriesForChanges(queryClient, [change], invalidationRegistry, {
            cacheStore,
          });
          if (!isCurrent(gen)) {
            return;
          }
          if (currentCursor === null || seq > currentCursor) {
            await cacheStore.setSyncCursor(seq, nowIso);
            if (!isCurrent(gen)) {
              return;
            }
            currentCursor = seq;
          }
          lastSyncAt = nowIso;
          emitSnapshot();
        }
      }
    } else if (msg.event) {
      const payload = parseJsonObjectSafe(msg.data);
      invalidateQueriesForOperationalEvent(queryClient, msg.event, payload);
    }

    if (isCurrent(gen)) {
      onEvent?.(msg);
    }
  }

  async function runSyncCycle(cycle: {
    readonly gen: number;
    readonly signal: AbortSignal;
  }): Promise<void> {
    const { gen, signal } = cycle;
    if (!isCurrent(gen)) {
      return;
    }

    try {
      await runSyncCycleInner(gen, signal);
    } catch (error) {
      if (isCurrent(gen)) {
        scheduleReconnect(gen, formatError(error));
      }
    }
  }

  async function runSyncCycleInner(gen: number, signal: AbortSignal): Promise<void> {
    // Step 1: Delta catch-up ALWAYS completes BEFORE opening the foreground SSE stream.
    sseState = 'catching_up';
    lastError = null;
    emitSnapshot();

    const catchUpResult = await runDeltaCatchUp({
      instanceUrl: baseUrl,
      cacheStore,
      queryClient,
      authSession,
      fetchImpl,
      scheduler,
      protocolRevision,
      pillars,
      pageLimit,
      maxPages,
      signal,
      reachability,
      clock,
      invalidationRegistry,
      onTimeoutProbe: onCatchUpTimeoutProbe,
      onRebuildCache: rebuildCache,
      nowIso: () => clock.nowIso(),
    });

    if (!isCurrent(gen)) {
      return;
    }

    switch (catchUpResult.status) {
      case 'caught_up':
        currentCursor = parseLatestSeq(catchUpResult.cursor) ?? currentCursor;
        lastSyncAt = clock.nowIso();
        emitSnapshot();
        break;
      case 'rebuilt':
        currentCursor =
          catchUpResult.cursor !== null ? (parseLatestSeq(catchUpResult.cursor) ?? null) : null;
        lastSyncAt = clock.nowIso();
        emitSnapshot();
        break;
      case 'app_too_old':
        haltAppTooOld({
          minMobileProtocolRevision: catchUpResult.minMobileProtocolRevision,
          serverVersion: catchUpResult.serverVersion,
        });
        return;
      case 'terminal_rejected':
        await haltRevoked(catchUpResult.reason);
        return;
      case 'signed_out':
        sseState = 'stopped';
        emitSnapshot();
        return;
      case 'aborted':
        return;
      case 'error':
        scheduleReconnect(gen, formatError(catchUpResult.error));
        return;
    }

    // Step 2: Open foreground-only SSE stream strictly after catch-up succeeded.
    const rawToken = await authSession.getAccessToken();
    if (!isCurrent(gen)) {
      return;
    }
    const accessToken = rawToken?.trim() || null;
    if (!accessToken) {
      if (authSession.state.status === 'signed_out') {
        sseState = 'stopped';
        emitSnapshot();
        return;
      }
      if (authSession.state.status === 'app_too_old') {
        haltAppTooOld({
          minMobileProtocolRevision: authSession.state.minMobileProtocolRevision,
          serverVersion: authSession.state.serverVersion,
        });
        return;
      }
      reachability.recordFailure(
        reachability.getOsNetworkConnected() === false
          ? 'network_offline'
          : 'instance_unreachable',
      );
      scheduleReconnect(gen, 'No access token available for event stream');
      return;
    }

    sseState = 'connecting';
    emitSnapshot();

    let connectedAt: number | null = null;
    let lastActivityAt: number | null = null;

    const outcome = await connectMobileSseStream({
      instanceUrl: baseUrl,
      accessToken,
      signal,
      lastEventId: currentCursor !== null ? currentCursor.toString() : null,
      pillars,
      protocolRevision,
      fetchImpl,
      clock,
      onOpen(info) {
        if (!isCurrent(gen)) {
          return;
        }
        connectedAt = clock.now();
        lastError = null;
        reachability.recordSuccess(clock.nowIso());
        if (info.latestSeq !== undefined && currentCursor === null) {
          const seedSeq = info.latestSeq;
          enqueueEventWork(gen, async () => {
            if (currentCursor === null) {
              await cacheStore.setSyncCursor(seedSeq, clock.nowIso());
              if (isCurrent(gen)) {
                currentCursor = seedSeq;
                emitSnapshot();
              }
            }
          });
        }
        sseState = 'connected';
        emitSnapshot();
      },
      onComment() {
        if (!isCurrent(gen)) {
          return;
        }
        lastActivityAt = clock.now();
        reachability.recordSuccess(clock.nowIso());
      },
      onEvent(msg) {
        if (!isCurrent(gen)) {
          return;
        }
        lastActivityAt = clock.now();
        reachability.recordSuccess(clock.nowIso());
        enqueueEventWork(gen, () => handleSseMessage(gen, signal, msg));
      },
    });

    // Wait for any already-parsed events from this stream to finish persisting
    // before acting on disconnect / auth_expired / resync_required.
    await eventWorkTail;

    if (!isCurrent(gen)) {
      return;
    }

    const wasHeartbeatTimeout =
      outcome.kind === 'disconnected' && outcome.reason === 'heartbeat_timeout';
    const healthyElapsed =
      connectedAt !== null
        ? (wasHeartbeatTimeout
            ? lastActivityAt !== null
              ? lastActivityAt - connectedAt
              : 0
            : clock.now() - connectedAt)
        : 0;
    if (connectedAt !== null && healthyElapsed >= healthyDurationMs) {
      resetBackoff();
    }

    switch (outcome.kind) {
      case 'aborted':
        return;

      case 'auth_revoked':
        await haltRevoked('auth_revoked');
        return;

      case 'app_too_old':
        haltAppTooOld({
          minMobileProtocolRevision: outcome.minMobileProtocolRevision,
          serverVersion: outcome.serverVersion,
        });
        return;

      case 'auth_expired':
      case 'unauthorized': {
        // Routine 15-minute access token expiry: refresh + catch-up + reconnect, NEVER wipe.
        // Guard against tight loops if a proxy or server keeps rejecting valid fresh tokens.
        reachability.recordSuccess(clock.nowIso());
        sseState = 'reconnecting';
        emitSnapshot();
        const refreshed = await authSession.refreshSession({
          force: true,
          staleAccessToken: accessToken,
        });
        if (!isCurrent(gen)) {
          return;
        }
        switch (refreshed.status) {
          case 'ok':
            consecutiveAuthRetries += 1;
            if (consecutiveAuthRetries === 1) {
              nextBackoffMs = initialDelayMs;
              retryAttempt = 0;
              void runSyncCycle(beginNewGeneration());
            } else {
              scheduleReconnect(gen, 'Event stream rejected refreshed access token');
            }
            return;
          case 'app_too_old':
            haltAppTooOld({
              minMobileProtocolRevision: refreshed.minMobileProtocolRevision,
              serverVersion: refreshed.serverVersion,
            });
            return;
          case 'terminal_rejected':
            await haltRevoked(refreshed.reason);
            return;
          case 'transient_error':
            scheduleReconnect(gen, formatError(refreshed.error));
            return;
        }
        return;
      }

      case 'resync_required': {
        reachability.recordSuccess(clock.nowIso());
        sseState = 'catching_up';
        emitSnapshot();
        if (outcome.reason === 'cursor_expired') {
          await rebuildCache();
          invalidateAllSyncQueries(queryClient);
          if (!isCurrent(gen)) {
            return;
          }
          if (outcome.latestSeq !== undefined) {
            await cacheStore.setSyncCursor(outcome.latestSeq, clock.nowIso());
            if (!isCurrent(gen)) {
              return;
            }
            currentCursor = outcome.latestSeq;
          } else {
            currentCursor = null;
          }
          lastSyncAt = clock.nowIso();
          emitSnapshot();
        }
        resetBackoff();
        void runSyncCycle(beginNewGeneration());
        return;
      }

      case 'disconnected':
        reachability.recordFailure(
          reachability.getOsNetworkConnected() === false
            ? 'network_offline'
            : 'instance_unreachable',
        );
        scheduleReconnect(gen, outcome.reason ?? 'Event stream disconnected');
        return;

      case 'error': {
        if (typeof outcome.statusCode === 'number' && outcome.statusCode < 500) {
          // A non-5xx HTTP response proves the Instance answered over TLS.
          reachability.recordSuccess(clock.nowIso());
        } else {
          // Engine-initiated aborts return `kind: 'aborted'` above; any `error`
          // outcome here (even if the transport surfaced an AbortError on drop)
          // is an unsolicited disconnect while the stream should stay connected.
          const failureReason =
            classifyReachabilityFailure({
              status: outcome.statusCode,
              error: outcome.error,
              osNetworkConnected: reachability.getOsNetworkConnected(),
            }) ??
            (reachability.getOsNetworkConnected() === false
              ? 'network_offline'
              : 'instance_unreachable');
          reachability.recordFailure(failureReason);
        }
        scheduleReconnect(gen, formatError(outcome.error));
        return;
      }
    }
  }

  function handleForegroundChange(nextState: 'foreground' | 'background'): void {
    if (!started || permanentlyHalted) {
      return;
    }
    if (nextState === 'background') {
      // Intentional background pause: abort active catch-up / SSE without marking offline.
      generation += 1;
      abortActiveWork();
      stopHealthProbe();
      sseState = 'background_paused';
      emitSnapshot();
      return;
    }

    // Returning to foreground: reset backoff and run catch-up strictly BEFORE SSE.
    resetBackoff();
    scheduleHealthProbeIfNeeded();
    void runSyncCycle(beginNewGeneration());
  }

  function start(): void {
    if (started || permanentlyHalted) {
      return;
    }
    started = true;
    lastReachabilityStatus = reachability.getState().status;

    unsubscribeReachability = reachability.subscribe((nextReachability) => {
      const prevStatus = lastReachabilityStatus;
      lastReachabilityStatus = nextReachability.status;
      emitSnapshot();
      scheduleHealthProbeIfNeeded();
      if (
        healthProbe &&
        started &&
        !permanentlyHalted &&
        foregroundLifecycle.getState() === 'foreground' &&
        (prevStatus === 'offline' || prevStatus === 'reconnecting') &&
        nextReachability.status === 'online' &&
        sseState === 'reconnecting'
      ) {
        resetBackoff();
        void runSyncCycle(beginNewGeneration());
      }
    });
    unsubscribeNetworkHint = reachability.subscribeNetworkHintOnline(() => {
      // The hint only fires while the Instance is `offline` / `reconnecting`, so whatever
      // is in flight was started on the dead network path: an event stream that went
      // silent instead of erroring (still `connected`), or a catch-up request stuck on a
      // stale socket (`catching_up` / `connecting`). Abandon it and probe again at once,
      // whatever the current SSE state, so a second airplane-mode cycle recovers as fast
      // as the first.
      if (started && !permanentlyHalted && foregroundLifecycle.getState() === 'foreground') {
        resetBackoff();
        void runSyncCycle(beginNewGeneration());
      }
    });
    unsubscribeLifecycle = foregroundLifecycle.subscribe(handleForegroundChange);

    if (foregroundLifecycle.getState() === 'foreground') {
      scheduleHealthProbeIfNeeded();
      void runSyncCycle(beginNewGeneration());
    } else {
      sseState = 'background_paused';
      emitSnapshot();
      const bootGen = generation;
      void cacheStore
        .getSyncCursor()
        .then((stored) => {
          if (started && bootGen === generation && currentCursor === null && stored) {
            currentCursor = parseLatestSeq(stored.lastSeq) ?? null;
            emitSnapshot();
          }
        })
        .catch(() => undefined);
    }
  }

  function stop(): void {
    if (!started && sseState === 'stopped') {
      return;
    }
    started = false;
    generation += 1;
    abortActiveWork();
    stopHealthProbe();
    unsubscribeLifecycle?.();
    unsubscribeLifecycle = null;
    unsubscribeReachability?.();
    unsubscribeReachability = null;
    unsubscribeNetworkHint?.();
    unsubscribeNetworkHint = null;
    if (ownsReachability) {
      reachability.reset();
    }
    if (!permanentlyHalted) {
      sseState = 'stopped';
      emitSnapshot();
    }
  }

  function triggerSyncNow(): void {
    if (!started || permanentlyHalted) {
      return;
    }
    if (foregroundLifecycle.getState() !== 'foreground') {
      return;
    }
    resetBackoff();
    void runSyncCycle(beginNewGeneration());
  }

  return {
    reachability,
    start,
    stop,
    triggerSyncNow,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
