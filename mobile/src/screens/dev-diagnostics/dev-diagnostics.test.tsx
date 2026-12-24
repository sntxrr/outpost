import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { createPendingChangesRegistry, type PendingChangesSnapshot } from '../../queue';
import type { PendingChangeRecord } from '../../storage/durable-db';
import type { SyncEngineSnapshot } from '../../sync/types';
import { ThemeProvider } from '../../theme';
import {
  DevSyncDiagnosticsScreen,
  formatIdempotencyKeyPrefix,
  isDevDiagnosticsEnabled,
} from './index';

const initialMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

function renderWithTheme(node: React.ReactElement) {
  return render(
    <SafeAreaProvider initialMetrics={initialMetrics}>
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        {node}
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

function makeSyncSnapshot(overrides?: Partial<SyncEngineSnapshot>): SyncEngineSnapshot {
  return {
    cursor: '142',
    sseState: 'connected',
    lastSyncAt: '2026-12-19T01:00:00.000Z',
    reachability: {
      status: 'online',
      lastReachableAt: '2026-12-19T01:00:00.000Z',
      reason: null,
    },
    retryAttempt: 0,
    lastError: null,
    ...overrides,
  };
}

function makePendingItem(overrides?: Partial<PendingChangeRecord>): PendingChangeRecord {
  return {
    seq: 1,
    id: 'chg_1',
    itemKey: 'task:tsk_101',
    entityType: 'task',
    entityId: 'tsk_101',
    action: 'dev.test.task_complete',
    payload: { done: true },
    idempotencyKey: 'a1b2c3d4-e5f6-4789-8012-3456789abcde',
    ifMatch: '"etag-v3"',
    dependsOnIds: [],
    status: 'conflict',
    attemptCount: 2,
    lastError: 'Server version changed',
    lastErrorCode: 'version_conflict',
    lastAttemptAt: '2026-12-19T01:01:00.000Z',
    nextRetryAt: null,
    displayLabel: 'Complete test task',
    createdAt: '2026-12-19T00:59:00.000Z',
    updatedAt: '2026-12-19T01:01:00.000Z',
    ...overrides,
  };
}

function makeQueueSnapshot(items: readonly PendingChangeRecord[]): PendingChangesSnapshot {
  const conflict = items.filter((i) => i.status === 'conflict').length;
  const failed = items.filter((i) => i.status === 'failed').length;
  const pending = items.filter((i) => i.status === 'pending').length;
  return {
    engineState: 'idle',
    items,
    counts: {
      total: items.length,
      pending,
      inFlight: 0,
      waitingRetry: 0,
      failed,
      conflict,
      waitingUser: 0,
      stuck: conflict + failed,
    },
    inFlightCount: 0,
    nextRetryAt: null,
    lastDrainAt: '2026-12-19T01:00:00.000Z',
    appTooOldDetails: null,
  };
}

describe('dev-diagnostics helpers', () => {
  it('gates dev diagnostics strictly to dev builds (false for production non-dev builds)', () => {
    expect(isDevDiagnosticsEnabled({ isDev: false, variant: 'production' })).toBe(false);
    expect(isDevDiagnosticsEnabled({ isDev: false, variant: null })).toBe(false);
    expect(isDevDiagnosticsEnabled({ isDev: true, variant: 'production' })).toBe(true);
    expect(isDevDiagnosticsEnabled({ isDev: false, variant: 'development' })).toBe(true);
  });

  it('formats idempotency keys as a compact 8-character prefix', () => {
    expect(formatIdempotencyKeyPrefix('a1b2c3d4-e5f6-4789-8012-3456789abcde')).toBe('a1b2c3d4…');
    expect(formatIdempotencyKeyPrefix('short')).toBe('short');
  });
});

describe('DevSyncDiagnosticsScreen', () => {
  it('renders nothing when disabled (production build gate)', async () => {
    await renderWithTheme(
      <DevSyncDiagnosticsScreen
        enabled={false}
        syncSnapshot={makeSyncSnapshot()}
        queueSnapshot={makeQueueSnapshot([makePendingItem()])}
        onEnqueueTestChange={jest.fn()}
      />,
    );

    expect(screen.queryByTestId('dev-sync-diagnostics-screen')).toBeNull();
    expect(screen.queryByTestId('diag-enqueue-test-change')).toBeNull();
  });

  it('displays SyncEngineSnapshot fields, Pending Changes row metadata, and triggers manual Retry / Discard / Flush / Test actions', async () => {
    const item = makePendingItem();
    const onRetryItem = jest.fn();
    const onDiscardItem = jest.fn();
    const onFlushQueue = jest.fn();
    const onTriggerSyncNow = jest.fn();
    const onEnqueueTestChange = jest.fn();

    await renderWithTheme(
      <DevSyncDiagnosticsScreen
        enabled
        syncSnapshot={makeSyncSnapshot({
          cursor: '409',
          sseState: 'reconnecting',
          lastSyncAt: '2026-12-19T01:12:00.000Z',
          reachability: {
            status: 'offline',
            lastReachableAt: '2026-12-19T01:10:00.000Z',
            reason: 'instance_unreachable',
          },
          lastError: 'connect ECONNREFUSED',
        })}
        queueSnapshot={makeQueueSnapshot([item])}
        onRetryItem={onRetryItem}
        onDiscardItem={onDiscardItem}
        onFlushQueue={onFlushQueue}
        onTriggerSyncNow={onTriggerSyncNow}
        onEnqueueTestChange={onEnqueueTestChange}
      />,
    );

    expect(screen.getByTestId('dev-sync-diagnostics-screen')).toBeTruthy();
    expect(screen.getByTestId('diag-sync-cursor')).toHaveTextContent('409');
    expect(screen.getByTestId('diag-sync-sse-state')).toHaveTextContent('reconnecting');
    expect(screen.getByTestId('diag-sync-reachability')).toHaveTextContent(
      /offline.*instance_unreachable/i,
    );
    expect(screen.getByTestId('diag-sync-last-sync')).toHaveTextContent(
      '2026-12-19T01:12:00.000Z',
    );
    expect(screen.getByTestId('diag-sync-last-error')).toHaveTextContent('connect ECONNREFUSED');

    // Queued item details
    expect(screen.getByTestId('diag-queue-item-chg_1')).toBeTruthy();
    expect(screen.getByText('dev.test.task_complete')).toBeTruthy();
    expect(screen.getByText('task:tsk_101')).toBeTruthy();
    expect(screen.getByText('a1b2c3d4…')).toBeTruthy();
    expect(screen.getByText(/Server version changed/)).toBeTruthy();
    expect(screen.getByText(/Attempts: 2/)).toBeTruthy();

    await fireEvent.press(screen.getByTestId('diag-retry-chg_1'));
    expect(onRetryItem).toHaveBeenCalledWith('chg_1');

    await fireEvent.press(screen.getByTestId('diag-discard-chg_1'));
    expect(onDiscardItem).toHaveBeenCalledWith('chg_1');

    await fireEvent.press(screen.getByTestId('diag-flush-queue'));
    expect(onFlushQueue).toHaveBeenCalledTimes(1);

    await fireEvent.press(screen.getByTestId('diag-trigger-sync'));
    expect(onTriggerSyncNow).toHaveBeenCalledTimes(1);

    await fireEvent.press(screen.getByTestId('diag-enqueue-test-change'));
    expect(onEnqueueTestChange).toHaveBeenCalledTimes(1);
  });

  it('renders calm empty state when no Pending Changes are queued', async () => {
    await renderWithTheme(
      <DevSyncDiagnosticsScreen
        enabled
        syncSnapshot={makeSyncSnapshot()}
        queueSnapshot={makeQueueSnapshot([])}
      />,
    );

    expect(screen.getByTestId('diag-queue-empty')).toBeTruthy();
    expect(screen.getByText(/no pending changes queued/i)).toBeTruthy();
  });

  it('wires built-in dev test change trigger when queueEngine and queueRegistry are provided', async () => {
    const registry = createPendingChangesRegistry();
    const stableQueueSnapshot = makeQueueSnapshot([]);
    const enqueue = jest.fn().mockResolvedValue(makePendingItem());
    const flush = jest.fn().mockResolvedValue(stableQueueSnapshot);
    const fakeQueueEngine = {
      start: jest.fn(),
      stop: jest.fn(),
      enqueue,
      flush,
      retryItem: jest.fn(),
      retryAll: jest.fn(),
      discardItem: jest.fn(),
      cancelItem: jest.fn(),
      cancelItems: jest.fn(),
      refreshSnapshot: jest.fn(),
      getSnapshot: () => stableQueueSnapshot,
      subscribe: () => () => undefined,
    };

    await renderWithTheme(
      <DevSyncDiagnosticsScreen
        enabled
        syncSnapshot={makeSyncSnapshot()}
        queueEngine={fakeQueueEngine}
        queueRegistry={registry}
      />,
    );

    const testBtn = screen.getByTestId('diag-enqueue-test-change');
    await fireEvent.press(testBtn);

    expect(registry.has('dev.diagnostics.test_ping')).toBe(true);
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'dev.diagnostics.test_ping',
        itemKey: 'dev:diagnostics_ping',
      }),
    );
    expect(flush).toHaveBeenCalledWith({ ignoreBackoff: true });
  });

  it('displays startup and storage error diagnostics and triggers retry callback (#1308)', async () => {
    const onRetryStartupStorage = jest.fn();
    const activeError = {
      message: 'InvalidPermissionException(WRITE) on /no_backup/outpost-handoff',
      code: 'ERR_NO_BACKUP_WRITE',
      stage: 'open_storage' as const,
      occurredAt: '2026-12-22T12:00:00.000Z',
      attemptCount: 2,
    };

    await renderWithTheme(
      <DevSyncDiagnosticsScreen
        enabled
        syncSnapshot={makeSyncSnapshot()}
        queueSnapshot={makeQueueSnapshot([])}
        startupStorageError={activeError}
        startupStorageErrors={[activeError]}
        onRetryStartupStorage={onRetryStartupStorage}
      />,
    );

    expect(screen.getByTestId('diag-storage-status')).toHaveTextContent(/open_storage/i);
    expect(screen.getByTestId('diag-startup-error-0')).toBeTruthy();
    expect(screen.getByText(/ERR_NO_BACKUP_WRITE/)).toBeTruthy();
    expect(screen.getByText(/InvalidPermissionException\(WRITE\)/)).toBeTruthy();
    expect(screen.getByText(/Attempts: 2/)).toBeTruthy();

    await fireEvent.press(screen.getByTestId('diag-retry-startup-storage'));
    expect(onRetryStartupStorage).toHaveBeenCalledTimes(1);
  });
});
