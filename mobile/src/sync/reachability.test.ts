import type { InstanceReachabilityState } from '../core/contracts';
import { MOBILE_REQUEST_PRIORITY_HEADER } from '../core/http';
import {
  DEFAULT_OFFLINE_DEBOUNCE_MS,
  classifyReachabilityFailure,
  createInstanceHealthProbe,
  createInstanceReachabilityTracker,
} from './reachability';
import type { SyncClock, SyncTimerHandle } from './types';

function createManualClock(initialMs = Date.parse('2026-12-19T00:00:00.000Z')) {
  let currentMs = initialMs;
  let nextId = 1;
  const timers = new Map<number, { runAt: number; callback: () => void }>();

  const clock: SyncClock = {
    now: () => currentMs,
    nowIso: () => new Date(currentMs).toISOString(),
    setTimeout: (callback, delayMs) => {
      const id = nextId++;
      timers.set(id, { runAt: currentMs + Math.max(0, delayMs), callback });
      return id as unknown as SyncTimerHandle;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as unknown as number);
    },
  };

  function advanceBy(ms: number): void {
    const targetMs = currentMs + ms;
    for (;;) {
      let earliestId: number | null = null;
      let earliestRunAt = Infinity;
      for (const [id, timer] of timers) {
        if (timer.runAt <= targetMs && timer.runAt < earliestRunAt) {
          earliestRunAt = timer.runAt;
          earliestId = id;
        }
      }
      if (earliestId === null) {
        break;
      }
      const timer = timers.get(earliestId)!;
      timers.delete(earliestId);
      currentMs = timer.runAt;
      timer.callback();
    }
    currentMs = targetMs;
  }

  return {
    clock,
    advanceBy,
    pendingTimerCount: () => timers.size,
  };
}

describe('InstanceReachabilityTracker', () => {
  it('starts unknown and transitions immediately to online on Instance success', () => {
    const { clock } = createManualClock();
    const tracker = createInstanceReachabilityTracker({ clock });
    const observed: InstanceReachabilityState[] = [];
    const unsubscribe = tracker.subscribe((state) => observed.push(state));

    expect(tracker.getState()).toEqual({
      status: 'unknown',
      lastReachableAt: null,
      reason: null,
    });

    tracker.recordSuccess();

    expect(tracker.getState()).toEqual({
      status: 'online',
      lastReachableAt: '2026-12-19T00:00:00.000Z',
      reason: null,
    });
    expect(observed).toHaveLength(1);
    unsubscribe();
    tracker.dispose();
  });

  it('debounces failure transitions through reconnecting to offline without resetting on repeated failures', () => {
    const { clock, advanceBy, pendingTimerCount } = createManualClock();
    const tracker = createInstanceReachabilityTracker({
      clock,
      offlineDebounceMs: DEFAULT_OFFLINE_DEBOUNCE_MS,
    });
    const statuses: string[] = [];
    tracker.subscribe((state) => statuses.push(`${state.status}:${state.reason ?? 'none'}`));

    tracker.recordSuccess();
    advanceBy(1_000);

    // First failure moves to reconnecting and arms a single debounce timer.
    tracker.recordFailure('instance_unreachable');
    expect(tracker.getState()).toEqual({
      status: 'reconnecting',
      lastReachableAt: '2026-12-19T00:00:00.000Z',
      reason: 'instance_unreachable',
    });
    expect(pendingTimerCount()).toBe(1);

    // Repeated failure mid-debounce must NOT reset the deadline.
    advanceBy(DEFAULT_OFFLINE_DEBOUNCE_MS - 500);
    tracker.recordFailure('server_error');
    expect(tracker.getState().status).toBe('reconnecting');
    expect(tracker.getState().reason).toBe('server_error');
    expect(pendingTimerCount()).toBe(1);

    advanceBy(500);
    expect(tracker.getState()).toEqual({
      status: 'offline',
      lastReachableAt: '2026-12-19T00:00:00.000Z',
      reason: 'server_error',
    });
    expect(statuses).toEqual([
      'online:none',
      'reconnecting:instance_unreachable',
      'reconnecting:server_error',
      'offline:server_error',
    ]);
    tracker.dispose();
  });

  it('clears offline and cancels pending debounce immediately on a successful Instance response', () => {
    const { clock, advanceBy, pendingTimerCount } = createManualClock();
    const tracker = createInstanceReachabilityTracker({ clock, offlineDebounceMs: 2_000 });

    tracker.recordFailure('instance_unreachable');
    expect(tracker.getState().status).toBe('reconnecting');
    advanceBy(1_000);

    // Success mid-debounce cancels timer and restores online immediately.
    tracker.recordSuccess();
    expect(tracker.getState()).toEqual({
      status: 'online',
      lastReachableAt: '2026-12-19T00:00:01.000Z',
      reason: null,
    });
    expect(pendingTimerCount()).toBe(0);

    // Even after reaching offline, a single Instance success clears it immediately.
    tracker.recordFailure('instance_unreachable');
    advanceBy(2_000);
    expect(tracker.getState().status).toBe('offline');

    advanceBy(5_000);
    tracker.recordSuccess();
    expect(tracker.getState()).toEqual({
      status: 'online',
      lastReachableAt: '2026-12-19T00:00:08.000Z',
      reason: null,
    });
    tracker.dispose();
  });

  it('stays offline when OS Wi-Fi reports connected while the Instance remains unreachable', () => {
    const { clock, advanceBy } = createManualClock();
    const onNetworkHintOnline = jest.fn();
    const tracker = createInstanceReachabilityTracker({
      clock,
      offlineDebounceMs: 1_500,
      onNetworkHintOnline,
    });

    // OS says Wi-Fi is up, yet the Instance itself fails to respond.
    tracker.setOsNetworkConnected(true);
    tracker.recordFailure('instance_unreachable');
    advanceBy(1_500);
    expect(tracker.getState().status).toBe('offline');
    expect(tracker.getState().reason).toBe('instance_unreachable');

    // OS re-reporting connected (e.g. Wi-Fi reconnect) must NOT clear offline by itself;
    // it only hints that a probe/reconnect can run.
    tracker.setOsNetworkConnected(false);
    tracker.setOsNetworkConnected(true);
    expect(tracker.getState().status).toBe('offline');
    expect(onNetworkHintOnline).toHaveBeenCalledTimes(1);

    // Only an actual Instance response clears offline.
    tracker.recordSuccess();
    expect(tracker.getState().status).toBe('online');
    tracker.dispose();
  });

  it('transitions to offline with network_offline when OS disconnects, yet clears if Instance succeeds', () => {
    const { clock, advanceBy } = createManualClock();
    const tracker = createInstanceReachabilityTracker({ clock, offlineDebounceMs: 1_000 });

    tracker.recordSuccess();
    tracker.setOsNetworkConnected(false);
    expect(tracker.getState().status).toBe('reconnecting');
    expect(tracker.getState().reason).toBe('network_offline');

    advanceBy(1_000);
    expect(tracker.getState().status).toBe('offline');
    expect(tracker.getState().reason).toBe('network_offline');

    // If a request succeeds despite stale OS flag, Instance reachability wins immediately.
    tracker.recordSuccess();
    expect(tracker.getState().status).toBe('online');
    expect(tracker.getState().reason).toBeNull();
    tracker.dispose();
  });

  it('debounces tls_error by default (captive-portal safe), supports immediate override, and stops timers on dispose', () => {
    const { clock, advanceBy, pendingTimerCount } = createManualClock();
    const tracker = createInstanceReachabilityTracker({ clock, offlineDebounceMs: 3_000 });
    const hinted = jest.fn();
    const unsubHint = tracker.subscribeNetworkHintOnline(hinted);

    tracker.recordFailure('tls_error');
    expect(tracker.getState().status).toBe('reconnecting');
    expect(tracker.getState().reason).toBe('tls_error');
    expect(pendingTimerCount()).toBe(1);

    advanceBy(3_000);
    expect(tracker.getState().status).toBe('offline');
    expect(tracker.getState().reason).toBe('tls_error');

    // Shared subscribers receive OS network-online hint without clearing offline.
    tracker.setOsNetworkConnected(false);
    tracker.setOsNetworkConnected(true);
    expect(hinted).toHaveBeenCalledTimes(1);
    expect(tracker.getState().status).toBe('offline');
    unsubHint();

    tracker.recordSuccess();
    tracker.recordFailure('tls_error', { immediate: true });
    expect(tracker.getState().status).toBe('offline');
    expect(pendingTimerCount()).toBe(0);

    tracker.recordSuccess();
    tracker.recordFailure('instance_unreachable');
    expect(pendingTimerCount()).toBe(1);
    tracker.dispose();
    expect(pendingTimerCount()).toBe(0);

    advanceBy(10_000);
    expect(tracker.getState().status).toBe('reconnecting');
  });

  it('classifies HTTP status codes and transport errors accurately', () => {
    expect(classifyReachabilityFailure({ status: 200 })).toBeNull();
    expect(classifyReachabilityFailure({ status: 401 })).toBeNull();
    expect(classifyReachabilityFailure({ status: 410 })).toBeNull();
    expect(classifyReachabilityFailure({ status: 426 })).toBeNull();
    expect(classifyReachabilityFailure({ status: 502 })).toBe('server_error');
    expect(classifyReachabilityFailure({ status: 503 })).toBe('server_error');

    expect(
      classifyReachabilityFailure({
        error: new Error('SELF_SIGNED_CERT_IN_CHAIN'),
      }),
    ).toBe('tls_error');
    expect(
      classifyReachabilityFailure({
        error: new TypeError('Network request failed'),
        osNetworkConnected: true,
      }),
    ).toBe('instance_unreachable');
    expect(
      classifyReachabilityFailure({
        error: new TypeError('Network request failed'),
        osNetworkConnected: false,
      }),
    ).toBe('network_offline');

    // Cancelled/aborted requests must never be misattributed as unreachable.
    const abortErr = new Error('The operation was aborted.');
    abortErr.name = 'AbortError';
    expect(
      classifyReachabilityFailure({
        error: abortErr,
        osNetworkConnected: true,
      }),
    ).toBeNull();
  });

  it('runs coalesced critical health probes against /api/v1/meta and attributes outcomes accurately', async () => {
    const { clock, advanceBy } = createManualClock();
    const tracker = createInstanceReachabilityTracker({
      clock,
      offlineDebounceMs: DEFAULT_OFFLINE_DEBOUNCE_MS,
    });
    const seenRequests: { url: string; priority: string | null }[] = [];
    let nextResolver: ((res: Response) => void) | null = null;
    let mode: 'deferred' | 'fail' | 'hang' = 'deferred';

    const fetchImpl: typeof fetch = jest.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      seenRequests.push({
        url,
        priority: headers.get(MOBILE_REQUEST_PRIORITY_HEADER),
      });
      if (mode === 'fail') {
        throw new TypeError('Network request failed');
      }
      if (mode === 'hang') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('Aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        });
      }
      return new Promise<Response>((resolve) => {
        nextResolver = resolve;
      });
    });

    const healthProbe = createInstanceHealthProbe({
      instanceUrl: 'https://outpost.example.test/',
      reachability: tracker,
      fetchImpl,
      clock,
      timeoutMs: 2_000,
    });

    // Move tracker offline first.
    tracker.recordFailure('instance_unreachable', { immediate: true });
    expect(tracker.getState().status).toBe('offline');

    // Two concurrent probes coalesce into a single critical GET /api/v1/meta.
    const p1 = healthProbe.probe();
    const p2 = healthProbe.probe();
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]).toEqual({
      url: 'https://outpost.example.test/api/v1/meta',
      priority: 'critical',
    });

    nextResolver!(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await expect(Promise.all([p1, p2])).resolves.toEqual(['reachable', 'reachable']);
    expect(tracker.getState().status).toBe('online');

    // A probe timeout records failure and respects the 3s debounce.
    mode = 'hang';
    const timedOutProbe = healthProbe.probe();
    advanceBy(2_000);
    await expect(timedOutProbe).resolves.toBe('unreachable');
    expect(tracker.getState().status).toBe('reconnecting');
    advanceBy(DEFAULT_OFFLINE_DEBOUNCE_MS);
    expect(tracker.getState().status).toBe('offline');

    // A transport error also reports unreachable.
    tracker.recordSuccess();
    mode = 'fail';
    await expect(healthProbe.probe()).resolves.toBe('unreachable');
    expect(tracker.getState().status).toBe('reconnecting');

    tracker.dispose();
  });
});
