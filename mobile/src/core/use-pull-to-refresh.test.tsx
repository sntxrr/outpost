import { act, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';

import type { PendingChangesEngine } from '../queue';
import type {
  CatchUpNowOptions,
  DeltaCatchUpResult,
  MobileSyncEngine,
  SyncEngineEventListener,
  SyncEngineListener,
  SyncEngineSnapshot,
} from '../sync';
import { ThemeProvider } from '../theme';
import {
  MobileRuntimeProvider,
  type MobileRuntimeContextValue,
} from './mobile-runtime-context';
import {
  DEFAULT_PULL_TO_REFRESH_TAIL_RESERVE_MS,
  DEFAULT_PULL_TO_REFRESH_TIMEOUT_MS,
  DEFAULT_QUEUE_FLUSH_WAIT_MS,
  DEFAULT_UPSTREAM_SYNC_WAIT_MS,
  usePullToRefresh,
  type PullToRefreshResult,
  type PullToRefreshUpstreamSyncContext,
  type UsePullToRefreshOptions,
} from './use-pull-to-refresh';

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockSyncEngine(
  catchUpImpl?: (options?: CatchUpNowOptions) => Promise<DeltaCatchUpResult>,
) {
  const listeners = new Set<SyncEngineListener>();
  const eventListeners = new Set<SyncEngineEventListener>();
  const snapshot: SyncEngineSnapshot = {
    cursor: '10',
    sseState: 'connected',
    lastSyncAt: null,
    reachability: { status: 'online', lastReachableAt: null, reason: null },
    retryAttempt: 0,
    lastError: null,
  };

  const defaultResult: DeltaCatchUpResult = {
    status: 'caught_up',
    previousCursor: '10',
    cursor: '11',
    changesApplied: 1,
    pagesFetched: 1,
    changes: [],
  };

  const triggerSyncNow = jest.fn();
  const catchUpNow = jest.fn((options?: CatchUpNowOptions) =>
    catchUpImpl ? catchUpImpl(options) : Promise.resolve(defaultResult),
  );

  const engine: MobileSyncEngine = {
    reachability: {} as MobileSyncEngine['reachability'],
    start: jest.fn(),
    stop: jest.fn(),
    triggerSyncNow,
    catchUpNow,
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeEvents: (listener) => {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    },
  };

  return {
    engine,
    triggerSyncNow,
    catchUpNow,
    listenerCount: () => listeners.size + eventListeners.size,
  };
}

function createRuntimeValue(
  overrides: Partial<MobileRuntimeContextValue>,
): MobileRuntimeContextValue {
  return {
    ready: true,
    credentialsTemporarilyUnavailable: false,
    authStore: null,
    signOutController: null,
    storage: null,
    automaticFileCache: null,
    notesHydrator: null,
    driveTransferManager: null,
    mailStagingStore: null,
    wave2StagingStore: null,
    notesStagingStore: null,
    syncEngine: null,
    queueEngine: null,
    queueRegistry: null,
    waitingMailReminder: null,
    pushManager: null,
    tapRouter: null,
    localReminders: null,
    appearanceCache: null,
    userProfile: null,
    refreshUserProfile: async () => true,
    retryCredentialUnlock: async () => undefined,
    ...overrides,
  };
}

function Harness({
  options,
  onCapture,
}: {
  readonly options?: UsePullToRefreshOptions;
  readonly onCapture: (result: PullToRefreshResult) => void;
}) {
  const result = usePullToRefresh(options);
  onCapture(result);
  return <Text testID="refresh-state">{result.refreshing ? 'refreshing' : 'idle'}</Text>;
}

describe('usePullToRefresh', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('uses explicit default budgets (~12s overall, ~6-8s upstream wait)', () => {
    expect(DEFAULT_PULL_TO_REFRESH_TIMEOUT_MS).toBe(12_000);
    expect(DEFAULT_UPSTREAM_SYNC_WAIT_MS).toBeGreaterThanOrEqual(6_000);
    expect(DEFAULT_UPSTREAM_SYNC_WAIT_MS).toBeLessThanOrEqual(8_000);
  });

  it('strictly sequences (1) Pending Changes flush -> (2) upstream sync -> (3) awaitable catchUpNow -> (4) query refetch before dismissing spinner', async () => {
    const order: string[] = [];
    const flushDeferred = createDeferred();
    const upstreamDeferred = createDeferred();
    const catchUpDeferred = createDeferred<DeltaCatchUpResult>();
    const refetchDeferred = createDeferred();

    const flush = jest.fn(async () => {
      order.push('1:flush:start');
      await flushDeferred.promise;
      order.push('1:flush:end');
    });
    const queueEngine = { flush } as unknown as PendingChangesEngine;

    const upstreamSync = jest.fn(async (ctx: PullToRefreshUpstreamSyncContext) => {
      order.push(`2:upstream:start:${ctx.maxWaitMs}`);
      expect(ctx.syncEngine).toBe(sync.engine);
      expect(ctx.signal.aborted).toBe(false);
      await upstreamDeferred.promise;
      order.push('2:upstream:end');
    });

    const sync = createMockSyncEngine(async (opts) => {
      order.push('3:catchUp:start');
      expect(opts?.signal?.aborted).toBe(false);
      const res = await catchUpDeferred.promise;
      order.push('3:catchUp:end');
      return res;
    });

    const customRefresh = jest.fn(async () => {
      order.push('4:refetch:start');
      await refetchDeferred.promise;
      order.push('4:refetch:end');
    });

    let captured!: PullToRefreshResult;
    await render(
      <ThemeProvider>
        <MobileRuntimeProvider value={createRuntimeValue({ syncEngine: sync.engine, queueEngine })}>
          <Harness
            options={{
              onUpstreamSync: upstreamSync,
              onRefresh: customRefresh,
              testID: 'test-refresh',
            }}
            onCapture={(r) => {
              captured = r;
            }}
          />
        </MobileRuntimeProvider>
      </ThemeProvider>,
    );

    expect(screen.getByTestId('refresh-state').props.children).toBe('idle');

    let refreshPromise!: Promise<void>;
    await act(async () => {
      refreshPromise = captured.onRefresh();
    });

    expect(screen.getByTestId('refresh-state').props.children).toBe('refreshing');
    expect(flush).toHaveBeenCalledWith({ ignoreBackoff: true });
    expect(order).toEqual(['1:flush:start']);
    expect(upstreamSync).not.toHaveBeenCalled();
    expect(sync.catchUpNow).not.toHaveBeenCalled();
    expect(sync.triggerSyncNow).not.toHaveBeenCalled();
    expect(customRefresh).not.toHaveBeenCalled();

    // Concurrent pull while in flight is ignored.
    await act(async () => {
      void captured.onRefresh();
    });
    expect(flush).toHaveBeenCalledTimes(1);

    // Finish step 1 -> step 2 begins, steps 3 & 4 still waiting.
    await act(async () => {
      flushDeferred.resolve();
      await Promise.resolve();
    });
    expect(order).toEqual([
      '1:flush:start',
      '1:flush:end',
      `2:upstream:start:${DEFAULT_UPSTREAM_SYNC_WAIT_MS}`,
    ]);
    expect(sync.catchUpNow).not.toHaveBeenCalled();
    expect(customRefresh).not.toHaveBeenCalled();

    // Finish step 2 -> step 3 begins, step 4 still waiting.
    await act(async () => {
      upstreamDeferred.resolve();
      await Promise.resolve();
    });
    expect(order).toEqual([
      '1:flush:start',
      '1:flush:end',
      `2:upstream:start:${DEFAULT_UPSTREAM_SYNC_WAIT_MS}`,
      '2:upstream:end',
      '3:catchUp:start',
    ]);
    expect(customRefresh).not.toHaveBeenCalled();
    expect(sync.triggerSyncNow).not.toHaveBeenCalled();

    // Finish step 3 -> step 4 begins, spinner still active until refetch resolves.
    await act(async () => {
      catchUpDeferred.resolve({
        status: 'caught_up',
        previousCursor: '10',
        cursor: '12',
        changesApplied: 2,
        pagesFetched: 1,
        changes: [],
      });
      await Promise.resolve();
    });
    expect(order).toEqual([
      '1:flush:start',
      '1:flush:end',
      `2:upstream:start:${DEFAULT_UPSTREAM_SYNC_WAIT_MS}`,
      '2:upstream:end',
      '3:catchUp:start',
      '3:catchUp:end',
      '4:refetch:start',
    ]);
    expect(screen.getByTestId('refresh-state').props.children).toBe('refreshing');

    // Finish step 4 -> spinner dismisses cleanly.
    await act(async () => {
      refetchDeferred.resolve();
      await refreshPromise;
    });
    expect(order).toEqual([
      '1:flush:start',
      '1:flush:end',
      `2:upstream:start:${DEFAULT_UPSTREAM_SYNC_WAIT_MS}`,
      '2:upstream:end',
      '3:catchUp:start',
      '3:catchUp:end',
      '4:refetch:start',
      '4:refetch:end',
    ]);
    expect(screen.getByTestId('refresh-state').props.children).toBe('idle');
    expect(sync.listenerCount()).toBe(0);
  });

  it('keeps backward-compatible signature for non-Email/Calendar screens (sequences flush -> catchUpNow -> onRefresh)', async () => {
    const order: string[] = [];
    const flush = jest.fn(async () => {
      order.push('flush');
    });
    const queueEngine = { flush } as unknown as PendingChangesEngine;
    const sync = createMockSyncEngine(async () => {
      order.push('catchUp');
      return {
        status: 'caught_up',
        previousCursor: '1',
        cursor: '2',
        changesApplied: 1,
        pagesFetched: 1,
        changes: [],
      };
    });
    const onRefresh = jest.fn(async () => {
      order.push('refetch');
    });

    let captured!: PullToRefreshResult;
    await render(
      <ThemeProvider>
        <MobileRuntimeProvider value={createRuntimeValue({ syncEngine: sync.engine, queueEngine })}>
          <Harness
            options={{ testID: 'drive-refresh', onRefresh }}
            onCapture={(r) => {
              captured = r;
            }}
          />
        </MobileRuntimeProvider>
      </ThemeProvider>,
    );

    await act(async () => {
      await captured.onRefresh();
    });

    expect(order).toEqual(['flush', 'catchUp', 'refetch']);
    expect(sync.triggerSyncNow).not.toHaveBeenCalled();
    expect(screen.getByTestId('refresh-state').props.children).toBe('idle');
  });

  it('bounds slow upstream sync to upstreamTimeoutMs, aborts its signal, and still runs catchUpNow and query refetch within overall budget', async () => {
    let capturedUpstreamSignal: AbortSignal | null = null;
    let catchUpSignalAbortedAtCall: boolean | undefined;
    const sync = createMockSyncEngine(async (opts) => {
      catchUpSignalAbortedAtCall = opts?.signal?.aborted;
      return {
        status: 'caught_up',
        previousCursor: '10',
        cursor: '11',
        changesApplied: 0,
        pagesFetched: 1,
        changes: [],
      };
    });
    const customRefresh = jest.fn(async () => undefined);

    let captured!: PullToRefreshResult;
    await render(
      <ThemeProvider>
        <MobileRuntimeProvider value={createRuntimeValue({ syncEngine: sync.engine })}>
          <Harness
            options={{
              onUpstreamSync: ({ signal }) => {
                capturedUpstreamSignal = signal;
                return new Promise<void>(() => undefined);
              },
              onRefresh: customRefresh,
              upstreamTimeoutMs: 7_000,
              safetyTimeoutMs: 12_000,
            }}
            onCapture={(r) => {
              captured = r;
            }}
          />
        </MobileRuntimeProvider>
      </ThemeProvider>,
    );

    let refreshPromise!: Promise<void>;
    await act(async () => {
      refreshPromise = captured.onRefresh();
    });

    expect(capturedUpstreamSignal).not.toBeNull();
    expect(capturedUpstreamSignal!.aborted).toBe(false);
    expect(sync.catchUpNow).not.toHaveBeenCalled();
    expect(customRefresh).not.toHaveBeenCalled();

    // Advance past the 7s upstream cap -> upstream aborts, catchUpNow & refetch run and finish!
    await act(async () => {
      jest.advanceTimersByTime(7_000);
      await refreshPromise;
    });

    expect(capturedUpstreamSignal!.aborted).toBe(true);
    expect(sync.catchUpNow).toHaveBeenCalledTimes(1);
    expect(catchUpSignalAbortedAtCall).toBe(false);
    expect(sync.catchUpNow.mock.calls[0]?.[0]?.requestTimeoutMs).toBeUndefined();
    expect(customRefresh).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('refresh-state').props.children).toBe('idle');
  });

  it('caps a slow Pending Changes flush at DEFAULT_QUEUE_FLUSH_WAIT_MS, reserves tail budget, and still runs upstream sync, catchUpNow, and onRefresh', async () => {
    const flush = jest.fn(() => new Promise<void>(() => undefined));
    const queueEngine = { flush } as unknown as PendingChangesEngine;
    let upstreamBudgetObserved = 0;
    const upstreamSync = jest.fn(async (ctx: PullToRefreshUpstreamSyncContext) => {
      upstreamBudgetObserved = ctx.maxWaitMs;
    });
    const sync = createMockSyncEngine();
    const customRefresh = jest.fn(async () => undefined);

    let captured!: PullToRefreshResult;
    await render(
      <ThemeProvider>
        <MobileRuntimeProvider value={createRuntimeValue({ syncEngine: sync.engine, queueEngine })}>
          <Harness
            options={{
              onUpstreamSync: upstreamSync,
              onRefresh: customRefresh,
            }}
            onCapture={(r) => {
              captured = r;
            }}
          />
        </MobileRuntimeProvider>
      </ThemeProvider>,
    );

    let refreshPromise!: Promise<void>;
    await act(async () => {
      refreshPromise = captured.onRefresh();
    });
    expect(flush).toHaveBeenCalledWith({ ignoreBackoff: true });
    expect(upstreamSync).not.toHaveBeenCalled();
    expect(sync.catchUpNow).not.toHaveBeenCalled();
    expect(customRefresh).not.toHaveBeenCalled();

    // Advance past the 3s flush cap: pull-to-refresh moves on with 6s for upstream
    // (12s total - 3s flush - 3s reserved for steps 3 & 4) and completes steps 2–4!
    await act(async () => {
      jest.advanceTimersByTime(DEFAULT_QUEUE_FLUSH_WAIT_MS);
      await refreshPromise;
    });

    expect(upstreamSync).toHaveBeenCalledTimes(1);
    expect(upstreamBudgetObserved).toBe(
      DEFAULT_PULL_TO_REFRESH_TIMEOUT_MS -
        DEFAULT_QUEUE_FLUSH_WAIT_MS -
        DEFAULT_PULL_TO_REFRESH_TAIL_RESERVE_MS,
    );
    expect(sync.catchUpNow).toHaveBeenCalledTimes(1);
    expect(customRefresh).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('refresh-state').props.children).toBe('idle');
  });

  it('kicks off onRefresh non-blocking when overall budget expires during catchUpNow while still mounted', async () => {
    const sync = createMockSyncEngine(
      () => new Promise<DeltaCatchUpResult>(() => undefined),
    );
    const customRefresh = jest.fn(() => new Promise<void>(() => undefined));

    let captured!: PullToRefreshResult;
    await render(
      <ThemeProvider>
        <MobileRuntimeProvider value={createRuntimeValue({ syncEngine: sync.engine })}>
          <Harness
            options={{
              onRefresh: customRefresh,
              safetyTimeoutMs: 4_000,
            }}
            onCapture={(r) => {
              captured = r;
            }}
          />
        </MobileRuntimeProvider>
      </ThemeProvider>,
    );

    let refreshPromise!: Promise<void>;
    await act(async () => {
      refreshPromise = captured.onRefresh();
    });
    expect(customRefresh).not.toHaveBeenCalled();

    await act(async () => {
      jest.advanceTimersByTime(4_000);
      await refreshPromise;
    });

    expect(customRefresh).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('refresh-state').props.children).toBe('idle');
  });

  it('never hangs refreshing=true when a step throws synchronously or hangs past safetyTimeoutMs', async () => {
    const sync = createMockSyncEngine();
    let mode: 'sync_throw' | 'hang' | 'ok' = 'sync_throw';
    const customRefresh = jest.fn(() => {
      if (mode === 'sync_throw') {
        throw new Error('sync screen failure');
      }
      if (mode === 'hang') {
        return new Promise<void>(() => undefined);
      }
      return Promise.resolve();
    });

    let captured!: PullToRefreshResult;
    await render(
      <ThemeProvider>
        <MobileRuntimeProvider value={createRuntimeValue({ syncEngine: sync.engine })}>
          <Harness
            options={{ onRefresh: customRefresh, safetyTimeoutMs: 3_000 }}
            onCapture={(r) => {
              captured = r;
            }}
          />
        </MobileRuntimeProvider>
      </ThemeProvider>,
    );

    // 1. Synchronous throw in custom onRefresh still runs catchUpNow and resets refreshing=false.
    await act(async () => {
      await captured.onRefresh();
    });
    expect(sync.catchUpNow).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('refresh-state').props.children).toBe('idle');

    // 2. Hanging custom onRefresh recovers cleanly at safetyTimeoutMs.
    mode = 'hang';
    let secondRefresh!: Promise<void>;
    await act(async () => {
      secondRefresh = captured.onRefresh();
    });
    expect(screen.getByTestId('refresh-state').props.children).toBe('refreshing');

    await act(async () => {
      jest.advanceTimersByTime(3_000);
      await secondRefresh;
    });
    expect(screen.getByTestId('refresh-state').props.children).toBe('idle');

    // 3. Subsequent pull-to-refresh still works cleanly after timeout recovery.
    mode = 'ok';
    await act(async () => {
      await captured.onRefresh();
    });
    expect(screen.getByTestId('refresh-state').props.children).toBe('idle');
    expect(sync.catchUpNow).toHaveBeenCalledTimes(3);
  });

  it('aborts active signals and cleans up timers cleanly if unmounted mid-refresh', async () => {
    let catchUpSignal: AbortSignal | undefined;
    const sync = createMockSyncEngine((options) => {
      catchUpSignal = options?.signal;
      return new Promise<DeltaCatchUpResult>(() => undefined);
    });

    const unmountedCustomRefresh = jest.fn(() => new Promise<void>(() => undefined));
    let captured!: PullToRefreshResult;
    const { unmount } = await render(
      <ThemeProvider>
        <MobileRuntimeProvider value={createRuntimeValue({ syncEngine: sync.engine })}>
          <Harness
            options={{
              onRefresh: unmountedCustomRefresh,
              safetyTimeoutMs: 5_000,
            }}
            onCapture={(r) => {
              captured = r;
            }}
          />
        </MobileRuntimeProvider>
      </ThemeProvider>,
    );

    let refreshPromise!: Promise<void>;
    await act(async () => {
      refreshPromise = captured.onRefresh();
    });
    expect(catchUpSignal).toBeDefined();
    expect(catchUpSignal?.aborted).toBe(false);

    await act(async () => {
      unmount();
    });
    expect(catchUpSignal?.aborted).toBe(true);

    await act(async () => {
      jest.advanceTimersByTime(5_000);
      await refreshPromise;
    });
    expect(unmountedCustomRefresh).not.toHaveBeenCalled();
  });
});
