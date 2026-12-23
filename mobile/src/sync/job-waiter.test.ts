import type {
  SyncEngineEvent,
  SyncEngineEventListener,
  SyncEngineListener,
  SyncEngineSnapshot,
} from './types';
import { runUpstreamSyncAndWaitForJobs } from './job-waiter';

function createFakeJobSyncEngine(initialState: SyncEngineSnapshot['sseState'] = 'connected') {
  const stateListeners = new Set<SyncEngineListener>();
  const eventListeners = new Set<SyncEngineEventListener>();
  let snapshot: SyncEngineSnapshot = {
    cursor: '1',
    sseState: initialState,
    lastSyncAt: null,
    reachability: { status: 'online', lastReachableAt: null, reason: null },
    retryAttempt: 0,
    lastError: null,
  };

  let resolveStateSubscribed: (() => void) | null = null;
  const waitForStateSubscribed = () =>
    stateListeners.size > 0
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          resolveStateSubscribed = resolve;
        });

  return {
    engine: {
      getSnapshot: () => snapshot,
      subscribe: (listener: SyncEngineListener) => {
        stateListeners.add(listener);
        resolveStateSubscribed?.();
        resolveStateSubscribed = null;
        return () => {
          stateListeners.delete(listener);
        };
      },
      subscribeEvents: (listener: SyncEngineEventListener) => {
        eventListeners.add(listener);
        return () => {
          eventListeners.delete(listener);
        };
      },
    },
    waitForStateSubscribed,
    emitState: (next: SyncEngineSnapshot['sseState']) => {
      snapshot = { ...snapshot, sseState: next };
      for (const listener of [...stateListeners]) {
        if (stateListeners.has(listener)) {
          listener(snapshot);
        }
      }
    },
    emitJobUpdated: (jobId: string, status: string) => {
      const payload = { job_id: jobId, kind: 'mail.sync', status };
      const event: SyncEngineEvent = {
        event: 'job.updated',
        data: JSON.stringify(payload),
        payload,
      };
      for (const listener of [...eventListeners]) {
        if (eventListeners.has(listener)) {
          listener(event);
        }
      }
    },
    eventListenerCount: () => eventListeners.size,
    stateListenerCount: () => stateListeners.size,
  };
}

describe('runUpstreamSyncAndWaitForJobs', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('subscribes to SSE job.updated BEFORE enqueue runs so fast jobs finishing before POST resolves are captured immediately', async () => {
    const sync = createFakeJobSyncEngine('connected');
    let listenerCountDuringEnqueue = 0;

    const result = await runUpstreamSyncAndWaitForJobs({
      syncEngine: sync.engine,
      maxWaitMs: 7_000,
      enqueue: async () => {
        listenerCountDuringEnqueue = sync.eventListenerCount();
        // Fast server completes job_fast BEFORE the 202 POST response even resolves!
        sync.emitJobUpdated('job_fast', 'succeeded');
        return ['job_fast'];
      },
    });

    expect(listenerCountDuringEnqueue).toBe(1);
    expect(result).toEqual({
      enqueuedJobIds: ['job_fast'],
      completedJobIds: ['job_fast'],
      timedOut: false,
    });
    expect(sync.eventListenerCount()).toBe(0);
    expect(sync.stateListenerCount()).toBe(0);
  });

  it('waits until all enqueued jobs reach terminal status (ignoring queued/running) and handles failed/cancelled terminally', async () => {
    const sync = createFakeJobSyncEngine('connected');

    let settled = false;
    const promise = runUpstreamSyncAndWaitForJobs({
      syncEngine: sync.engine,
      maxWaitMs: 7_000,
      enqueue: async () => ['job_1', 'job_2', 'job_3'],
    }).then((res) => {
      settled = true;
      return res;
    });

    await sync.waitForStateSubscribed();
    expect(settled).toBe(false);

    // Non-terminal updates and unrelated job IDs must not resolve the wait.
    sync.emitJobUpdated('job_1', 'queued');
    sync.emitJobUpdated('job_1', 'running');
    sync.emitJobUpdated('job_other', 'succeeded');
    await Promise.resolve();
    expect(settled).toBe(false);

    sync.emitJobUpdated('job_1', 'succeeded');
    sync.emitJobUpdated('job_2', 'failed');
    await Promise.resolve();
    expect(settled).toBe(false);

    sync.emitJobUpdated('job_3', 'cancelled');
    const result = await promise;
    expect(result).toEqual({
      enqueuedJobIds: ['job_1', 'job_2', 'job_3'],
      completedJobIds: ['job_1', 'job_2', 'job_3'],
      timedOut: false,
    });
    expect(sync.eventListenerCount()).toBe(0);
    expect(sync.stateListenerCount()).toBe(0);
  });

  it('bounds waiting to maxWaitMs so slow upstream jobs never hang and cleans up subscriptions', async () => {
    const sync = createFakeJobSyncEngine('connected');

    const promise = runUpstreamSyncAndWaitForJobs({
      syncEngine: sync.engine,
      maxWaitMs: 6_500,
      enqueue: async () => ['job_fast', 'job_slow'],
    });

    await sync.waitForStateSubscribed();
    sync.emitJobUpdated('job_fast', 'succeeded');

    jest.advanceTimersByTime(6_500);
    const result = await promise;
    expect(result).toEqual({
      enqueuedJobIds: ['job_fast', 'job_slow'],
      completedJobIds: ['job_fast'],
      timedOut: true,
    });
    expect(sync.eventListenerCount()).toBe(0);
    expect(sync.stateListenerCount()).toBe(0);
  });

  it('degrades non-fatally when SSE is disconnected, drops mid-wait, or enqueue throws', async () => {
    // 1. Disconnected SSE: does not burn the 7s timer waiting for events that cannot arrive.
    const disconnected = createFakeJobSyncEngine('reconnecting');
    const res1 = await runUpstreamSyncAndWaitForJobs({
      syncEngine: disconnected.engine,
      maxWaitMs: 7_000,
      enqueue: async () => ['job_offline'],
    });
    expect(res1).toEqual({
      enqueuedJobIds: ['job_offline'],
      completedJobIds: [],
      timedOut: false,
    });
    expect(disconnected.eventListenerCount()).toBe(0);

    // 2. SSE drops mid-wait: settles promptly instead of hanging until maxWaitMs.
    const dropping = createFakeJobSyncEngine('connected');
    const pendingDrop = runUpstreamSyncAndWaitForJobs({
      syncEngine: dropping.engine,
      maxWaitMs: 7_000,
      enqueue: async () => ['job_mid_drop'],
    });
    await dropping.waitForStateSubscribed();
    dropping.emitState('reconnecting');
    const res2 = await pendingDrop;
    expect(res2).toEqual({
      enqueuedJobIds: ['job_mid_drop'],
      completedJobIds: [],
      timedOut: false,
    });
    expect(dropping.eventListenerCount()).toBe(0);
    expect(dropping.stateListenerCount()).toBe(0);

    // 3. Enqueue throws: degrades non-fatally and cleans up listener.
    const throwing = createFakeJobSyncEngine('connected');
    const res3 = await runUpstreamSyncAndWaitForJobs({
      syncEngine: throwing.engine,
      maxWaitMs: 7_000,
      enqueue: async () => {
        throw new Error('network error');
      },
    });
    expect(res3).toEqual({
      enqueuedJobIds: [],
      completedJobIds: [],
      timedOut: false,
    });
    expect(throwing.eventListenerCount()).toBe(0);
  });

  it('waits briefly for a starting SSE stream (catching_up or connecting) to reach connected BEFORE enqueueing so unreplayable job.updated events are not missed', async () => {
    for (const initialState of ['catching_up', 'connecting'] as const) {
      const sync = createFakeJobSyncEngine(initialState);
      const enqueue = jest.fn(async () => {
        expect(sync.engine.getSnapshot().sseState).toBe('connected');
        return ['job_after_open'];
      });

      const promise = runUpstreamSyncAndWaitForJobs({
        syncEngine: sync.engine,
        maxWaitMs: 7_000,
        enqueue,
      });

      await sync.waitForStateSubscribed();
      // Enqueue must NOT have fired yet while SSE is still starting!
      expect(enqueue).not.toHaveBeenCalled();

      // SSE finishes opening -> enqueue runs -> wait captures job.updated cleanly.
      sync.emitState('connected');
      await sync.waitForStateSubscribed();
      expect(enqueue).toHaveBeenCalledTimes(1);

      sync.emitJobUpdated('job_after_open', 'succeeded');
      const result = await promise;
      expect(result).toEqual({
        enqueuedJobIds: ['job_after_open'],
        completedJobIds: ['job_after_open'],
        timedOut: false,
      });
      expect(sync.eventListenerCount()).toBe(0);
      expect(sync.stateListenerCount()).toBe(0);
    }

    // If a starting stream transitions into `reconnecting`, ready-wait ends promptly,
    // enqueue still fires non-fatally, and we do not hang waiting for SSE events.
    const failing = createFakeJobSyncEngine('connecting');
    const enqueueOnFail = jest.fn(async () => ['job_no_sse']);
    const failPromise = runUpstreamSyncAndWaitForJobs({
      syncEngine: failing.engine,
      maxWaitMs: 7_000,
      enqueue: enqueueOnFail,
    });
    await failing.waitForStateSubscribed();
    failing.emitState('reconnecting');
    const failResult = await failPromise;
    expect(enqueueOnFail).toHaveBeenCalledTimes(1);
    expect(failResult).toEqual({
      enqueuedJobIds: ['job_no_sse'],
      completedJobIds: [],
      timedOut: false,
    });
    expect(failing.eventListenerCount()).toBe(0);
    expect(failing.stateListenerCount()).toBe(0);
  });
});
