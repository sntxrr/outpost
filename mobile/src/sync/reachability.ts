import { isUntrustedCertificateError } from '../auth/discovery';
import type {
  InstanceReachabilityReason,
  InstanceReachabilityState,
  InstanceReachabilityStatus,
} from '../core/contracts';
import {
  createSystemSyncClock,
  type SyncClock,
  type SyncTimerHandle,
} from './types';

export const DEFAULT_OFFLINE_DEBOUNCE_MS = 3_000;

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
