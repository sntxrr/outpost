import { onlineManager } from '@tanstack/react-query';

import type { AuthSignOutController } from '../auth';
import {
  DEFAULT_OFFLINE_DEBOUNCE_MS,
  createInstanceHealthProbe,
  createInstanceReachabilityTracker,
  type SyncClock,
  type SyncTimerHandle,
} from '../sync';
import {
  MOBILE_REQUEST_PRIORITY_HEADER,
  createHostHttpScheduler,
} from './http';
import { createRuntimeApiFetch } from './root-providers';

function createManualClock(initialMs = Date.parse('2026-12-20T00:00:00.000Z')) {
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

  return { clock, advanceBy };
}

function createNoopSignOutController(): AuthSignOutController {
  return {
    signOut: async () => undefined,
    handleApiAuthFailure: async () => ({ action: 'retry_later', wiped: false }),
  } as unknown as AuthSignOutController;
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('createRuntimeApiFetch failure attribution & pool-timeout resilience', () => {
  afterEach(() => {
    onlineManager.setOnline(true);
  });

  it('does not falsely latch onlineManager offline when a foreground request times out while /api/v1/meta is healthy', async () => {
    const { clock, advanceBy } = createManualClock();
    const reachability = createInstanceReachabilityTracker({
      clock,
      offlineDebounceMs: DEFAULT_OFFLINE_DEBOUNCE_MS,
    });
    const unsubOnline = reachability.subscribe((state) => {
      onlineManager.setOnline(state.status !== 'offline');
    });
    reachability.recordSuccess();

    const scheduler = createHostHttpScheduler({ maxConcurrentPerHost: 2 });
    let healthChecks = 0;

    const baseFetch: typeof fetch = jest.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/meta')) {
        healthChecks += 1;
        return new Response(JSON.stringify({ server_version: '1.0.4' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      // Simulate a slow/stalled notes endpoint that hangs until aborted by timeout.
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true },
        );
      });
    });

    const healthProbe = createInstanceHealthProbe({
      instanceUrl: 'https://outpost.example.test',
      reachability,
      fetchImpl: baseFetch,
      scheduler,
      clock,
      timeoutMs: 3_000,
    });

    const apiFetch = createRuntimeApiFetch({
      baseFetch,
      protocolRevision: 1,
      reachability,
      signOutController: createNoopSignOutController(),
      scheduler,
      probeHealth: () => healthProbe.probe(),
      requestTimeoutMs: 4_000,
      clock,
    });

    try {
      const reqPromise = apiFetch('https://outpost.example.test/api/v1/notes');
      await flushMicrotasks();

      // Trigger the 4s per-request timeout.
      advanceBy(4_000);
      await expect(reqPromise).rejects.toThrow(/timed out/i);
      await flushMicrotasks();

      // Health probe ran and confirmed the Instance IS reachable -> stays online!
      expect(healthChecks).toBe(1);
      expect(reachability.getState().status).toBe('online');
      expect(onlineManager.isOnline()).toBe(true);

      // Even after waiting past the 3s debounce window, onlineManager never latches offline.
      advanceBy(DEFAULT_OFFLINE_DEBOUNCE_MS + 1_000);
      expect(reachability.getState().status).toBe('online');
      expect(onlineManager.isOnline()).toBe(true);
    } finally {
      unsubOnline();
      reachability.dispose();
    }
  });

  it('starts the per-request timeout only after acquiring a host slot, and transitions offline after 3s debounce when the health probe fails', async () => {
    const { clock, advanceBy } = createManualClock();
    const reachability = createInstanceReachabilityTracker({
      clock,
      offlineDebounceMs: DEFAULT_OFFLINE_DEBOUNCE_MS,
    });
    const unsubOnline = reachability.subscribe((state) => {
      onlineManager.setOnline(state.status !== 'offline');
    });
    reachability.recordSuccess();

    const scheduler = createHostHttpScheduler({ maxConcurrentPerHost: 1 });
    let releaseFirst!: (res: Response) => void;
    let instanceDown = false;

    const baseFetch: typeof fetch = jest.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/slow-1')) {
        return new Promise<Response>((resolve) => {
          releaseFirst = resolve;
        });
      }
      if (url.endsWith('/api/v1/queued-2')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (instanceDown) {
        throw new TypeError('Network request failed');
      }
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true },
        );
      });
    });

    const healthProbe = createInstanceHealthProbe({
      instanceUrl: 'https://outpost.example.test',
      reachability,
      fetchImpl: baseFetch,
      scheduler,
      clock,
      timeoutMs: 2_000,
    });

    const apiFetch = createRuntimeApiFetch({
      baseFetch,
      protocolRevision: 1,
      reachability,
      signOutController: createNoopSignOutController(),
      scheduler,
      probeHealth: () => healthProbe.probe(),
      requestTimeoutMs: 5_000,
      clock,
    });

    try {
      // Request 1 occupies the single slot; Request 2 waits in the JS queue.
      const p1 = apiFetch('https://outpost.example.test/api/v1/slow-1');
      const p2 = apiFetch('https://outpost.example.test/api/v1/queued-2');
      await flushMicrotasks();

      // Advance 4.5s while Request 2 is queued (its 5s timeout must NOT have started yet).
      advanceBy(4_500);
      releaseFirst(new Response(JSON.stringify({ first: true }), { status: 200 }));
      const r1 = await p1;
      expect(r1.status).toBe(200);
      await r1.json();
      const r2 = await p2;
      expect(r2.status).toBe(200);
      await r2.json();

      // Background request failures/timeouts must NOT latch reachability offline.
      instanceDown = true;
      await expect(
        apiFetch('https://outpost.example.test/api/v1/bg-hydrate', {
          headers: { [MOBILE_REQUEST_PRIORITY_HEADER]: 'background' },
        }),
      ).rejects.toThrow(/Network request failed/);
      expect(reachability.getState().status).toBe('online');

      // Now a foreground request hits a genuinely down Instance -> 3s debounce -> offline.
      await expect(
        apiFetch('https://outpost.example.test/api/v1/fg-screen'),
      ).rejects.toThrow(/Network request failed/);
      expect(reachability.getState().status).toBe('reconnecting');
      expect(onlineManager.isOnline()).toBe(true);

      advanceBy(DEFAULT_OFFLINE_DEBOUNCE_MS);
      expect(reachability.getState().status).toBe('offline');
      expect(onlineManager.isOnline()).toBe(false);
    } finally {
      unsubOnline();
      reachability.dispose();
    }
  });

  it('runs a critical health probe immediately on its reserved slot while all foreground slots are saturated by hung endpoints', async () => {
    const { clock, advanceBy } = createManualClock();
    const reachability = createInstanceReachabilityTracker({
      clock,
      offlineDebounceMs: DEFAULT_OFFLINE_DEBOUNCE_MS,
    });
    const unsubOnline = reachability.subscribe((state) => {
      onlineManager.setOnline(state.status !== 'offline');
    });
    reachability.recordSuccess();

    // Default scheduler: 4 per-host slots = 3 foreground/background + 1 reserved critical.
    const scheduler = createHostHttpScheduler();
    let probeHits = 0;

    const baseFetch: typeof fetch = jest.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/meta')) {
        probeHits += 1;
        return new Response(JSON.stringify({ server_version: '1.0.4' }), { status: 200 });
      }
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true },
        );
      });
    });

    const healthProbe = createInstanceHealthProbe({
      instanceUrl: 'https://outpost.example.test',
      reachability,
      fetchImpl: baseFetch,
      scheduler,
      clock,
      timeoutMs: 3_000,
    });

    const apiFetch = createRuntimeApiFetch({
      baseFetch,
      protocolRevision: 1,
      reachability,
      signOutController: createNoopSignOutController(),
      scheduler,
      probeHealth: () => healthProbe.probe(),
      requestTimeoutMs: 8_000,
      clock,
    });

    try {
      // Saturate all 3 non-critical foreground slots with hung requests (plus a 4th queued fg request).
      const hung = [1, 2, 3, 4].map((n) =>
        apiFetch(`https://outpost.example.test/api/v1/slow/${n}`).catch(() => 'timed_out'),
      );
      await flushMicrotasks();
      expect(scheduler.getHostStats('https://outpost.example.test')).toEqual({
        active: 3,
        activeBackground: 0,
        queued: 1,
      });

      // Health probe acquires the 4th reserved `critical` slot immediately without waiting!
      await expect(healthProbe.probe()).resolves.toBe('reachable');
      expect(probeHits).toBe(1);
      expect(reachability.getState().status).toBe('online');
      expect(onlineManager.isOnline()).toBe(true);

      // Clean up hung requests via timeout.
      advanceBy(8_000);
      await flushMicrotasks();
      advanceBy(8_000);
      await Promise.all(hung);
      expect(onlineManager.isOnline()).toBe(true);
    } finally {
      unsubOnline();
      reachability.dispose();
    }
  });
});
