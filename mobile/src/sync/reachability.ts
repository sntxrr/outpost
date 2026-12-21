import { DEFAULT_MOBILE_PROTOCOL_REVISION } from '../../modules/outpost-auth-store/src/types';
import { isUntrustedCertificateError } from '../auth/discovery';
import type {
  InstanceReachabilityReason,
  InstanceReachabilityState,
  InstanceReachabilityStatus,
} from '../core/contracts';
import {
  MOBILE_PROTOCOL_HEADER,
  MOBILE_REQUEST_PRIORITY_HEADER,
  isAbortError,
  normalizeInstanceUrl,
  type HostHttpScheduler,
} from '../core/http';
import {
  createSystemSyncClock,
  type SyncClock,
  type SyncTimerHandle,
} from './types';

export const DEFAULT_OFFLINE_DEBOUNCE_MS = 3_000;
export const DEFAULT_HEALTH_PROBE_TIMEOUT_MS = 5_000;

export type InstanceReachabilityListener = (state: InstanceReachabilityState) => void;

export interface InstanceReachabilityTrackerOptions {
  readonly clock?: SyncClock;
  /**
   * Delay before a transient `reconnecting` state promotes to `offline`.
   * Repeated failures while already debouncing do not reset this deadline.
   */
  readonly offlineDebounceMs?: number;
  /**
   * Optional hook fired when the OS network flag transitions to connected while
   * the Instance is currently `offline` or `reconnecting`, so the sync engine
   * can immediately probe / reconnect without clearing `offline` prematurely.
   */
  readonly onNetworkHintOnline?: () => void;
}

export interface RecordReachabilityFailureOptions {
  /** Skip debounce and transition immediately to `offline`. */
  readonly immediate?: boolean;
}

export interface InstanceReachabilityTracker {
  getState(): InstanceReachabilityState;
  subscribe(listener: InstanceReachabilityListener): () => void;
  /**
   * Subscribes to OS network-online hint transitions (fired when OS network
   * moves from disconnected to connected while the Instance is `offline` or
   * `reconnecting`), enabling shared trackers to trigger immediate probes.
   */
  subscribeNetworkHintOnline(listener: () => void): () => void;
  /** Marks the Instance reachable immediately, clearing any offline state or debounce timer. */
  recordSuccess(atIso?: string): void;
  /** Records a failed Instance request or SSE drop and debounces transition to `offline`. */
  recordFailure(
    reason?: Exclude<InstanceReachabilityReason, null>,
    options?: RecordReachabilityFailureOptions,
  ): void;
  /**
   * Feeds the OS network connectivity hint (e.g. from `expo-network`).
   * A connected OS hint NEVER clears an Instance-unreachable `offline` state by itself;
   * only a real Instance response (`recordSuccess`) marks the Instance online.
   */
  setOsNetworkConnected(connected: boolean): void;
  getOsNetworkConnected(): boolean | null;
  reset(): void;
  dispose(): void;
}

export interface ClassifyReachabilityFailureInput {
  readonly status?: number;
  readonly error?: unknown;
  readonly osNetworkConnected?: boolean | null;
}

/**
 * Classifies an HTTP status or transport error into an `InstanceReachabilityReason`.
 * Returns `null` when the Instance responded over TLS with a non-5xx HTTP status
 * (including 2xx/3xx/401/410/426), because that proves the Instance is reachable.
 */
export function classifyReachabilityFailure(
  input: ClassifyReachabilityFailureInput,
): Exclude<InstanceReachabilityReason, null> | null {
  if (typeof input.status === 'number') {
    if (input.status >= 500) {
      return 'server_error';
    }
    return null;
  }

  if (input.error !== undefined) {
    if (isAbortError(input.error)) {
      return null;
    }
    if (isUntrustedCertificateError(input.error)) {
      return 'tls_error';
    }
    if (input.osNetworkConnected === false) {
      return 'network_offline';
    }
    return 'instance_unreachable';
  }

  return null;
}

function statesEqual(a: InstanceReachabilityState, b: InstanceReachabilityState): boolean {
  return (
    a.status === b.status &&
    a.lastReachableAt === b.lastReachableAt &&
    a.reason === b.reason
  );
}

/**
 * Tracks actual Outpost Instance reachability (HTTP/SSE/catch-up responses plus
 * optional OS network hints) with debounced `reconnecting` -> `offline` transitions.
 */
export function createInstanceReachabilityTracker(
  options: InstanceReachabilityTrackerOptions = {},
): InstanceReachabilityTracker {
  const clock = options.clock ?? createSystemSyncClock();
  const offlineDebounceMs = Math.max(0, options.offlineDebounceMs ?? DEFAULT_OFFLINE_DEBOUNCE_MS);
  const onNetworkHintOnline = options.onNetworkHintOnline;

  let state: InstanceReachabilityState = {
    status: 'unknown',
    lastReachableAt: null,
    reason: null,
  };
  let osNetworkConnected: boolean | null = null;
  let debounceTimer: SyncTimerHandle | null = null;
  let disposed = false;
  const listeners = new Set<InstanceReachabilityListener>();
  const networkHintOnlineListeners = new Set<() => void>();

  function emit(next: InstanceReachabilityState): void {
    if (statesEqual(state, next)) {
      return;
    }
    state = next;
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) {
        listener(next);
      }
    }
  }

  function clearDebounceTimer(): void {
    if (debounceTimer !== null) {
      clock.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  function recordSuccess(atIso?: string): void {
    if (disposed) {
      return;
    }
    clearDebounceTimer();
    emit({
      status: 'online',
      lastReachableAt: atIso ?? clock.nowIso(),
      reason: null,
    });
  }

  function recordFailure(
    reason?: Exclude<InstanceReachabilityReason, null>,
    failureOptions?: RecordReachabilityFailureOptions,
  ): void {
    if (disposed) {
      return;
    }
    const resolvedReason: Exclude<InstanceReachabilityReason, null> =
      reason ?? (osNetworkConnected === false ? 'network_offline' : 'instance_unreachable');

    const immediate = failureOptions?.immediate === true || offlineDebounceMs === 0;

    if (immediate || state.status === 'offline') {
      clearDebounceTimer();
      emit({
        status: 'offline',
        lastReachableAt: state.lastReachableAt,
        reason: resolvedReason,
      });
      return;
    }

    const nextStatus: InstanceReachabilityStatus = 'reconnecting';
    emit({
      status: nextStatus,
      lastReachableAt: state.lastReachableAt,
      reason: resolvedReason,
    });

    // Keep an already-armed debounce timer running so repeated rapid failures
    // cannot postpone the offline transition indefinitely.
    if (debounceTimer === null) {
      debounceTimer = clock.setTimeout(() => {
        debounceTimer = null;
        if (disposed) {
          return;
        }
        emit({
          status: 'offline',
          lastReachableAt: state.lastReachableAt,
          reason: state.reason ?? resolvedReason,
        });
      }, offlineDebounceMs);
    }
  }

  function setOsNetworkConnected(connected: boolean): void {
    if (disposed) {
      return;
    }
    const previous = osNetworkConnected;
    osNetworkConnected = connected;

    if (!connected) {
      recordFailure('network_offline');
      return;
    }

    // OS Wi-Fi/cellular coming back up NEVER marks the Instance online on its own;
    // it only notifies listeners so the sync engine can probe/reconnect immediately.
    if (previous === false && (state.status === 'offline' || state.status === 'reconnecting')) {
      onNetworkHintOnline?.();
      for (const listener of [...networkHintOnlineListeners]) {
        if (networkHintOnlineListeners.has(listener)) {
          listener();
        }
      }
    }
  }

  function reset(): void {
    clearDebounceTimer();
    osNetworkConnected = null;
    emit({
      status: 'unknown',
      lastReachableAt: null,
      reason: null,
    });
  }

  function dispose(): void {
    disposed = true;
    clearDebounceTimer();
    listeners.clear();
    networkHintOnlineListeners.clear();
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeNetworkHintOnline(listener) {
      networkHintOnlineListeners.add(listener);
      return () => {
        networkHintOnlineListeners.delete(listener);
      };
    },
    recordSuccess,
    recordFailure,
    setOsNetworkConnected,
    getOsNetworkConnected: () => osNetworkConnected,
    reset,
    dispose,
  };
}

export type InstanceHealthProbeOutcome = 'reachable' | 'unreachable' | 'aborted';

export interface CreateInstanceHealthProbeOptions {
  readonly instanceUrl: string;
  readonly reachability: InstanceReachabilityTracker;
  readonly fetchImpl?: typeof fetch;
  /**
   * Optional shared per-host HTTP scheduler. When provided, the health probe
   * acquires a `critical` slot BEFORE arming `timeoutMs` so timeouts never tick
   * while waiting in a JS queue.
   */
  readonly scheduler?: HostHttpScheduler;
  readonly protocolRevision?: number;
  readonly timeoutMs?: number;
  readonly clock?: SyncClock;
}

export interface InstanceHealthProbe {
  probe(options?: { readonly signal?: AbortSignal }): Promise<InstanceHealthProbeOutcome>;
}

/**
 * Coalesced, lightweight, unauthenticated `GET /api/v1/meta` health probe
 * dispatched at `critical` priority directly over `fetchImpl` (never through
 * TanStack Query) so reachability verification continues even while
 * `onlineManager` has paused queries and jumps ahead of saturated pools.
 */
export function createInstanceHealthProbe(
  options: CreateInstanceHealthProbeOptions,
): InstanceHealthProbe {
  const baseUrl = normalizeInstanceUrl(options.instanceUrl);
  const { reachability, scheduler } = options;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const protocolRevision = options.protocolRevision ?? DEFAULT_MOBILE_PROTOCOL_REVISION;
  const timeoutMs = Math.max(0, Math.floor(options.timeoutMs ?? DEFAULT_HEALTH_PROBE_TIMEOUT_MS));
  const clock = options.clock ?? createSystemSyncClock();

  let inFlight: {
    readonly promise: Promise<InstanceHealthProbeOutcome>;
    readonly controller: AbortController;
    waiters: number;
  } | null = null;

  function startSharedProbe(): {
    readonly promise: Promise<InstanceHealthProbeOutcome>;
    readonly controller: AbortController;
    waiters: number;
  } {
    const controller = new AbortController();
    const probeUrl = `${baseUrl}/api/v1/meta`;

    const executeAttempt = async (): Promise<InstanceHealthProbeOutcome> => {
      let timedOut = false;
      const timerHandle =
        timeoutMs > 0 && !controller.signal.aborted
          ? clock.setTimeout(() => {
              timedOut = true;
              controller.abort();
            }, timeoutMs)
          : null;

      try {
        const headers: Record<string, string> = {
          Accept: 'application/json',
          [MOBILE_PROTOCOL_HEADER]: String(protocolRevision),
        };
        if (!scheduler) {
          headers[MOBILE_REQUEST_PRIORITY_HEADER] = 'critical';
        }
        const response = await fetchImpl(probeUrl, {
          method: 'GET',
          headers,
          cache: 'no-store',
          credentials: 'omit',
          signal: controller.signal,
        });
        // Cancel the unread body immediately so Android OkHttp closes the socket cleanly.
        void response.body?.cancel().catch(() => undefined);

        const failureReason = classifyReachabilityFailure({ status: response.status });
        if (failureReason) {
          reachability.recordFailure(failureReason);
          return 'unreachable';
        }
        reachability.recordSuccess(clock.nowIso());
        return 'reachable';
      } catch (error) {
        if (!timedOut && (controller.signal.aborted || isAbortError(error))) {
          return 'aborted';
        }
        const effectiveError = timedOut ? new Error('Health probe timed out') : error;
        const reason =
          classifyReachabilityFailure({
            error: effectiveError,
            osNetworkConnected: reachability.getOsNetworkConnected(),
          }) ??
          (reachability.getOsNetworkConnected() === false
            ? 'network_offline'
            : 'instance_unreachable');
        reachability.recordFailure(reason);
        return 'unreachable';
      } finally {
        if (timerHandle !== null) {
          clock.clearTimeout(timerHandle);
        }
      }
    };

    const promise = (async (): Promise<InstanceHealthProbeOutcome> => {
      try {
        if (scheduler) {
          return await scheduler.schedule(probeUrl, () => executeAttempt(), {
            priority: 'critical',
            signal: controller.signal,
          });
        }
        return await executeAttempt();
      } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) {
          return 'aborted';
        }
        const reason =
          classifyReachabilityFailure({
            error,
            osNetworkConnected: reachability.getOsNetworkConnected(),
          }) ??
          (reachability.getOsNetworkConnected() === false
            ? 'network_offline'
            : 'instance_unreachable');
        reachability.recordFailure(reason);
        return 'unreachable';
      } finally {
        if (inFlight?.controller === controller) {
          inFlight = null;
        }
      }
    })();

    const shared = { promise, controller, waiters: 0 };
    inFlight = shared;
    return shared;
  }

  return {
    probe(probeOptions?: { readonly signal?: AbortSignal }): Promise<InstanceHealthProbeOutcome> {
      const callerSignal = probeOptions?.signal;
      if (callerSignal?.aborted) {
        return Promise.resolve('aborted');
      }

      const shared = inFlight ?? startSharedProbe();
      shared.waiters += 1;

      if (!callerSignal) {
        return shared.promise.finally(() => {
          shared.waiters = Math.max(0, shared.waiters - 1);
        });
      }

      return new Promise<InstanceHealthProbeOutcome>((resolve) => {
        let settled = false;
        const onAbort = () => {
          if (settled) {
            return;
          }
          settled = true;
          shared.waiters = Math.max(0, shared.waiters - 1);
          if (shared.waiters === 0) {
            shared.controller.abort();
          }
          resolve('aborted');
        };
        callerSignal.addEventListener('abort', onAbort, { once: true });

        void shared.promise.then((outcome) => {
          callerSignal.removeEventListener('abort', onAbort);
          if (settled) {
            return;
          }
          settled = true;
          shared.waiters = Math.max(0, shared.waiters - 1);
          resolve(outcome);
        });
      });
    },
  };
}
