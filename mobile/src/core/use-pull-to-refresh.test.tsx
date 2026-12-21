import { act, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';

import type { PendingChangesEngine } from '../queue';
import type { MobileSyncEngine, SyncEngineListener, SyncEngineSnapshot } from '../sync';
import { ThemeProvider } from '../theme';
import {
  MobileRuntimeProvider,
  type MobileRuntimeContextValue,
} from './mobile-runtime-context';
import {
  usePullToRefresh,
  type PullToRefreshResult,
  type UsePullToRefreshOptions,
} from './use-pull-to-refresh';

function createMockSyncEngine(initialState: SyncEngineSnapshot['sseState'] = 'connected') {
  const listeners = new Set<SyncEngineListener>();
  let snapshot: SyncEngineSnapshot = {
    cursor: '10',
    sseState: initialState,
    lastSyncAt: null,
    reachability: { status: 'online', lastReachableAt: null, reason: null },
    retryAttempt: 0,
    lastError: null,
  };

  const emit = (patch: Partial<SyncEngineSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) {
        listener(snapshot);
      }
    }
  };

  const triggerSyncNow = jest.fn(() => {
    emit({ sseState: 'catching_up' });
  });

  const engine: MobileSyncEngine = {
    reachability: {} as MobileSyncEngine['reachability'],
    start: jest.fn(),
    stop: jest.fn(),
    triggerSyncNow,
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    engine,
    emit,
    triggerSyncNow,
    listenerCount: () => listeners.size,
  };
}

function createRuntimeValue(overrides: Partial<MobileRuntimeContextValue>): MobileRuntimeContextValue {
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

  it('triggers sync, queue flush, and custom refresh and settles once catch-up finishes (without hanging on slow SSE open)', async () => {
    const sync = createMockSyncEngine('connected');
    const flush = jest.fn(async () => undefined);
    const queueEngine = { flush } as unknown as PendingChangesEngine;

    let resolveCustom!: () => void;
    const customRefresh = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCustom = resolve;
        }),
    );

    let captured!: PullToRefreshResult;
    await render(
      <ThemeProvider>
        <MobileRuntimeProvider value={createRuntimeValue({ syncEngine: sync.engine, queueEngine })}>
          <Harness
            options={{ onRefresh: customRefresh, testID: 'test-refresh' }}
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
    expect(sync.triggerSyncNow).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledWith({ ignoreBackoff: true });
    expect(customRefresh).toHaveBeenCalledTimes(1);

    // Concurrent pull while in flight is ignored.
    await act(async () => {
      void captured.onRefresh();
    });
    expect(sync.triggerSyncNow).toHaveBeenCalledTimes(1);
    expect(customRefresh).toHaveBeenCalledTimes(1);

    // Catch-up finishes and transitions to `connecting` (SSE still opening slowly).
    // Custom refresh resolves too -> pull-to-refresh must finish promptly without waiting for SSE!
    await act(async () => {
      sync.emit({ sseState: 'connecting' });
      resolveCustom();
      await refreshPromise;
    });

    expect(screen.getByTestId('refresh-state').props.children).toBe('idle');
    expect(sync.listenerCount()).toBe(0);
  });

  it('never hangs refreshing=true when custom onRefresh throws synchronously or hangs past timeout', async () => {
    const sync = createMockSyncEngine('connected');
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

    // 1. Synchronous throw in custom onRefresh must still invoke sync and reset refreshing=false.
    let firstRefresh!: Promise<void>;
    await act(async () => {
      firstRefresh = captured.onRefresh();
    });
    expect(sync.triggerSyncNow).toHaveBeenCalledTimes(1);
    await act(async () => {
      sync.emit({ sseState: 'connected' });
      await firstRefresh;
    });
    expect(screen.getByTestId('refresh-state').props.children).toBe('idle');

    // 2. Hanging custom onRefresh + hanging queue flush must recover cleanly at safetyTimeoutMs.
    mode = 'hang';
    let secondRefresh!: Promise<void>;
    await act(async () => {
      secondRefresh = captured.onRefresh();
    });
    expect(screen.getByTestId('refresh-state').props.children).toBe('refreshing');

    await act(async () => {
      sync.emit({ sseState: 'connected' });
      jest.advanceTimersByTime(3_000);
      await secondRefresh;
    });
    expect(screen.getByTestId('refresh-state').props.children).toBe('idle');

    // 3. Subsequent pull-to-refresh still works cleanly after timeout recovery.
    mode = 'ok';
    let thirdRefresh!: Promise<void>;
    await act(async () => {
      thirdRefresh = captured.onRefresh();
    });
    await act(async () => {
      sync.emit({ sseState: 'connected' });
      await thirdRefresh;
    });
    expect(screen.getByTestId('refresh-state').props.children).toBe('idle');
    expect(sync.triggerSyncNow).toHaveBeenCalledTimes(3);
  });

  it('cleans up sync subscriptions and timers cleanly if unmounted mid-refresh', async () => {
    const sync = createMockSyncEngine('connected');
    let captured!: PullToRefreshResult;
    const { unmount } = await render(
      <ThemeProvider>
        <MobileRuntimeProvider value={createRuntimeValue({ syncEngine: sync.engine })}>
          <Harness
            options={{
              onRefresh: () => new Promise<void>(() => undefined),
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
    expect(sync.listenerCount()).toBe(1);

    await act(async () => {
      unmount();
    });
    expect(sync.listenerCount()).toBe(0);

    await act(async () => {
      jest.advanceTimersByTime(5_000);
      await refreshPromise;
    });
  });
});
