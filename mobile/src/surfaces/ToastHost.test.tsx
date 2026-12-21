import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { act, fireEvent, render, screen } from '@testing-library/react-native';
import React, { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import * as Reanimated from 'react-native-reanimated';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { AuthSessionState } from '@/core/contracts';
import {
  BottomChromeInsetProvider,
  useRegisterBottomChromeInset,
} from '@/layout';
import {
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerTestOnlyAction,
} from '@/queue';
import { openMobileStorage, type StorageRootPaths } from '@/storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '@/storage/node-sqlite-adapter';
import type { SyncAuthSession } from '@/sync';
import { ThemeProvider } from '@/theme';

import {
  TOAST_ACTION_DURATION_MS,
  TOAST_BOTTOM_GAP,
  TOAST_DEFAULT_DURATION_MS,
  ToastHost,
  closeToast,
  formatBulkTrashToast,
  formatSingleTrashToast,
  resetToastStore,
  showOfflineDeleteToast,
  showToast,
  showTrashToast,
} from './index';

const PHONE_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, right: 0, bottom: 34, left: 0 },
};

function renderWithProviders(
  ui: React.ReactElement,
  metrics = PHONE_METRICS,
) {
  return render(
    <SafeAreaProvider initialMetrics={metrics}>
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        {ui}
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('ToastHost and showToast / closeToast', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    resetToastStore();
    (Reanimated.withSpring as jest.Mock).mockClear();
  });

  afterEach(async () => {
    await act(async () => {
      resetToastStore();
    });
    jest.useRealTimers();
  });

  it('auto-dismisses informational toasts at 5s, action toasts at 8s, and keeps duration=0 persistent', async () => {
    await renderWithProviders(<ToastHost />);

    const infoClosed = jest.fn();
    await act(async () => {
      showToast({ message: 'Link copied', onClose: infoClosed });
    });
    expect(screen.getByText('Link copied')).toBeTruthy();

    await act(async () => {
      jest.advanceTimersByTime(TOAST_DEFAULT_DURATION_MS - 1);
    });
    expect(screen.getByText('Link copied')).toBeTruthy();
    expect(infoClosed).not.toHaveBeenCalled();

    await act(async () => {
      jest.advanceTimersByTime(1);
    });
    expect(screen.queryByText('Link copied')).toBeNull();
    expect(infoClosed).toHaveBeenCalledTimes(1);
    expect(infoClosed).toHaveBeenCalledWith({ acted: false });

    // Action toast stays for 8s.
    const undoFn = jest.fn();
    const actionClosed = jest.fn();
    await act(async () => {
      showToast({
        message: 'Archived 2 messages',
        action: { label: 'Undo', run: undoFn },
        onClose: actionClosed,
      });
    });
    expect(screen.getByText('Archived 2 messages')).toBeTruthy();

    await act(async () => {
      jest.advanceTimersByTime(TOAST_ACTION_DURATION_MS - 1);
    });
    expect(screen.getByText('Archived 2 messages')).toBeTruthy();

    await act(async () => {
      jest.advanceTimersByTime(1);
    });
    expect(screen.queryByText('Archived 2 messages')).toBeNull();
    expect(undoFn).not.toHaveBeenCalled();
    expect(actionClosed).toHaveBeenCalledWith({ acted: false });

    // Persistent toast (duration: 0) never auto-dismisses until closed explicitly.
    let persistentId = '';
    await act(async () => {
      persistentId = showToast({ message: 'Uploading 3 files…', duration: 0 });
    });
    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    expect(screen.getByText('Uploading 3 files…')).toBeTruthy();

    await act(async () => {
      closeToast(persistentId);
    });
    expect(screen.queryByText('Uploading 3 files…')).toBeNull();
  });

  it('replaces an existing toast in place by id and resets its auto-dismiss timer', async () => {
    await renderWithProviders(<ToastHost />);

    await act(async () => {
      showToast({ id: 'upload-1', message: 'Uploading 1 of 2…', duration: 5_000 });
    });
    expect(screen.getAllByTestId('toast-item')).toHaveLength(1);
    expect(screen.getByText('Uploading 1 of 2…')).toBeTruthy();

    // Advance 4s then replace in place with same id: timer resets to full 5s.
    await act(async () => {
      jest.advanceTimersByTime(4_000);
    });
    await act(async () => {
      showToast({ id: 'upload-1', message: 'Uploaded 2 files', duration: 5_000 });
    });

    expect(screen.getAllByTestId('toast-item')).toHaveLength(1);
    expect(screen.queryByText('Uploading 1 of 2…')).toBeNull();
    expect(screen.getByText('Uploaded 2 files')).toBeTruthy();

    // 2s after replacement (6s since original): must STILL be visible.
    await act(async () => {
      jest.advanceTimersByTime(2_000);
    });
    expect(screen.getByText('Uploaded 2 files')).toBeTruthy();

    // 3s more (5s since replacement): now dismisses.
    await act(async () => {
      jest.advanceTimersByTime(3_000);
    });
    expect(screen.queryByText('Uploaded 2 files')).toBeNull();
  });

  it('runs action once on tap, closes the toast, notifies onClose({ acted: true }), and honors Reduced Motion', async () => {
    await renderWithProviders(<ToastHost reduceMotion />);

    const run = jest.fn();
    const onClose = jest.fn();
    await act(async () => {
      showToast({
        message: 'Moved "Roadmap" to Trash',
        action: { label: 'Undo', run },
        onClose,
      });
    });

    // Verify Reanimated spring received ReduceMotion.Always when reduceMotion is set.
    const springCalls = (Reanimated.withSpring as jest.Mock).mock.calls;
    expect(springCalls.length).toBeGreaterThan(0);
    expect(
      springCalls.every(
        ([, config]: [unknown, { reduceMotion?: unknown } | undefined]) =>
          config?.reduceMotion === Reanimated.ReduceMotion.Always,
      ),
    ).toBe(true);

    const actionButton = screen.getByTestId('toast-action');
    await act(async () => {
      fireEvent.press(actionButton);
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith({ acted: true });
    expect(screen.queryByTestId('toast-item')).toBeNull();
  });

  it('automatically clears BottomTabBar and BulkActionBar heights registered through BottomChromeInsetProvider', async () => {
    function MockBottomTabBar() {
      useRegisterBottomChromeInset('tab-bar', 88, { consumesBottomSafeArea: true });
      return <View testID="mock-tab-bar" />;
    }

    function MockBulkActionBar() {
      useRegisterBottomChromeInset('bulk-action-bar', 56);
      return <View testID="mock-bulk-bar" />;
    }

    let setBulkOpen!: (open: boolean) => void;
    function Harness() {
      const [bulkOpen, setOpen] = useState(false);
      setBulkOpen = setOpen;
      return (
        <BottomChromeInsetProvider>
          <MockBottomTabBar />
          {bulkOpen ? <MockBulkActionBar /> : null}
          <ToastHost />
        </BottomChromeInsetProvider>
      );
    }

    await renderWithProviders(<Harness />);

    await act(async () => {
      showToast({ message: 'Saved', duration: 0 });
    });

    const hostStyleBefore = StyleSheet.flatten(screen.getByTestId('toast-host').props.style);
    // Clears BottomTabBar (88) + gap without double-adding insets.bottom (34).
    expect(hostStyleBefore.bottom).toBe(88 + TOAST_BOTTOM_GAP);

    await act(async () => {
      setBulkOpen(true);
    });
    const hostStyleWithBulk = StyleSheet.flatten(screen.getByTestId('toast-host').props.style);
    expect(hostStyleWithBulk.bottom).toBe(88 + 56 + TOAST_BOTTOM_GAP);

    await act(async () => {
      setBulkOpen(false);
    });
    const hostStyleAfter = StyleSheet.flatten(screen.getByTestId('toast-host').props.style);
    expect(hostStyleAfter.bottom).toBe(88 + TOAST_BOTTOM_GAP);
  });

  it('enforces the 4-toast stack limit, renders error tone assertively, and closes all toasts via closeToast()', async () => {
    await renderWithProviders(<ToastHost />);

    const firstClosed = jest.fn();
    await act(async () => {
      showToast({ id: 't1', message: 'One', onClose: firstClosed });
      showToast({ id: 't2', message: 'Two' });
      showToast({ id: 't3', message: 'Three' });
      showToast({ id: 't4', message: 'Four' });
      showToast({ id: 't5', message: 'Could not save', tone: 'error', detail: 'Try again later.' });
    });

    // Oldest toast ('One') was evicted to honor TOAST_MAX_VISIBLE = 4.
    expect(firstClosed).toHaveBeenCalledWith({ acted: false });
    expect(screen.queryByText('One')).toBeNull();
    expect(screen.getAllByTestId('toast-item')).toHaveLength(4);
    expect(screen.getByTestId('toast-error-icon', { includeHiddenElements: true })).toBeTruthy();
    expect(screen.getByText('Try again later.')).toBeTruthy();
    const errorToast = screen
      .getAllByTestId('toast-item')
      .find((node) => node.props.accessibilityLiveRegion === 'assertive');
    expect(errorToast).toBeTruthy();

    await act(async () => {
      closeToast();
    });
    expect(screen.queryByTestId('toast-item')).toBeNull();
  });
});

describe('Unified Trash toast copy helpers', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    resetToastStore();
  });

  afterEach(async () => {
    await act(async () => {
      resetToastStore();
    });
    jest.useRealTimers();
  });

  it('formats single, bulk, Calendar series, and offline Trash copy consistently', () => {
    expect(formatSingleTrashToast({ title: 'Quarterly Budget' })).toEqual({
      message: 'Moved "Quarterly Budget" to Trash',
      titleParts: {
        prefix: 'Moved "',
        truncate: 'Quarterly Budget',
        suffix: '" to Trash',
      },
    });

    expect(formatSingleTrashToast({ title: 'Quarterly Budget', offline: true })).toEqual({
      message: 'Moved "Quarterly Budget" to Trash · Offline',
      titleParts: {
        prefix: 'Moved "',
        truncate: 'Quarterly Budget',
        suffix: '" to Trash · Offline',
      },
    });

    expect(formatSingleTrashToast({ title: 'Weekly Standup', series: true })).toEqual({
      message: 'Moved "Weekly Standup" series to Trash',
      titleParts: {
        prefix: 'Moved "',
        truncate: 'Weekly Standup',
        suffix: '" series to Trash',
      },
    });

    expect(
      formatSingleTrashToast({ title: 'Weekly Standup', series: true, offline: true }),
    ).toEqual({
      message: 'Moved "Weekly Standup" series to Trash · Offline',
      titleParts: {
        prefix: 'Moved "',
        truncate: 'Weekly Standup',
        suffix: '" series to Trash · Offline',
      },
    });

    expect(formatSingleTrashToast({ title: '   ', singularLabel: 'note' })).toEqual({
      message: 'Moved 1 note to Trash',
    });

    expect(formatBulkTrashToast({ count: 3, singularLabel: 'note' })).toEqual({
      message: 'Moved 3 notes to Trash',
    });

    expect(formatBulkTrashToast({ count: 3, singularLabel: 'note', offline: true })).toEqual({
      message: 'Moved 3 notes to Trash · Offline',
    });

    expect(
      formatBulkTrashToast({
        count: 1,
        singularLabel: 'note',
        singleTitle: 'Meeting Notes',
      }),
    ).toEqual({
      message: 'Moved "Meeting Notes" to Trash',
      titleParts: {
        prefix: 'Moved "',
        truncate: 'Meeting Notes',
        suffix: '" to Trash',
      },
    });
  });

  it('shows Trash toast with inline Undo and 8s auto-dismiss via showTrashToast()', async () => {
    await renderWithProviders(<ToastHost />);

    const onUndo = jest.fn();
    await act(async () => {
      showTrashToast({
        title: 'Trip Packing List',
        onUndo,
      });
    });

    expect(screen.getByLabelText('Moved "Trip Packing List" to Trash')).toBeTruthy();
    expect(screen.getByTestId('toast-action')).toBeTruthy();

    await act(async () => {
      jest.advanceTimersByTime(TOAST_DEFAULT_DURATION_MS);
    });
    // Still visible after 5s because Undo action extends auto-dismiss to 8s.
    expect(screen.getByTestId('toast-item')).toBeTruthy();

    await act(async () => {
      fireEvent.press(screen.getByTestId('toast-action'));
    });
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('toast-item')).toBeNull();
  });
});

describe('Offline delete Undo toast wired to PendingChangesEngine.cancelItem', () => {
  let tempDir: string;
  let roots: StorageRootPaths;
  const driver = createNodeSqliteDriver();
  const filesystem = createNodeStorageFilesystem();
  const scope = { instanceUrl: 'https://outpost.example.test', userId: 'usr_maya' };

  function createAuth(): SyncAuthSession {
    const state: AuthSessionState = {
      status: 'signed_in',
      instanceUrl: scope.instanceUrl,
      familyId: 'fam_toast_undo',
      userId: scope.userId,
      protocolStatus: 'compatible',
      capabilities: [],
    };
    return {
      state,
      getAccessToken: async () => 'tok-test',
      refreshSession: async () => ({
        status: 'ok',
        accessToken: 'tok-test',
        accessExpiresAt: '2026-12-22T00:00:00.000Z',
      }),
      signOut: async () => undefined,
    };
  }

  beforeEach(async () => {
    resetToastStore();
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-toast-offline-undo-'));
    roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
  });

  afterEach(async () => {
    await act(async () => {
      resetToastStore();
    });
    await rm(tempDir, { recursive: true, force: true });
  });

  it('tapping Undo on an offline delete toast cancels the queued delete so reconnect never sends it', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();
    const sentDeletes: string[] = [];
    let isOnline = false;

    registerTestOnlyAction<{ noteId: string }>(registry, {
      action: 'test.offline.note_delete',
      description: 'Offline note delete',
      lateReplayPolicy: 'Idempotent delete',
      conflictPolicy: 'Surface error',
      execute: async (ctx) => {
        if (!isOnline) {
          return { kind: 'retryable', code: 'offline', message: 'Offline' };
        }
        sentDeletes.push(ctx.record.payload.noteId);
        return { kind: 'succeeded' };
      },
    });

    const engine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createAuth(),
    });

    try {
      await renderWithProviders(<ToastHost />);

      const queued = await engine.enqueue({
        id: 'chg_offline_del_note_1',
        itemKey: 'note:n_1',
        entityType: 'note',
        entityId: 'n_1',
        action: 'test.offline.note_delete',
        payload: { noteId: 'n_1' },
      });

      const onCancelled = jest.fn();
      const onAlreadyCompleted = jest.fn();

      await act(async () => {
        showOfflineDeleteToast({
          title: 'Field Notes',
          queueEngine: engine,
          mutationIds: queued.id,
          onCancelled,
          onAlreadyCompleted,
        });
      });

      expect(screen.getByLabelText('Moved "Field Notes" to Trash · Offline')).toBeTruthy();

      await act(async () => {
        fireEvent.press(screen.getByTestId('toast-action'));
      });

      // Wait for async cancelItem inside Undo handler to settle.
      await act(async () => {
        await Promise.resolve();
      });

      expect(onCancelled).toHaveBeenCalledTimes(1);
      expect(onCancelled.mock.calls[0]?.[0]?.[0]?.status).toBe('cancelled');
      expect(onAlreadyCompleted).not.toHaveBeenCalled();

      // Reconnect and drain: the undone delete MUST NOT be sent.
      isOnline = true;
      await engine.start();
      const snap = await engine.flush({ ignoreBackoff: true });
      expect(snap.counts.total).toBe(0);
      expect(sentDeletes).toEqual([]);
    } finally {
      await engine.stop();
      await storage.close();
    }
  });

  it('routes Undo to onAlreadyCompleted when the queued delete already finished syncing before tap', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();

    registerTestOnlyAction<{ noteId: string }>(registry, {
      action: 'test.offline.note_delete_done',
      description: 'Offline note delete that completes before Undo',
      lateReplayPolicy: 'Idempotent delete',
      conflictPolicy: 'Surface error',
      execute: async () => ({ kind: 'succeeded' }),
    });

    const engine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createAuth(),
    });

    try {
      await renderWithProviders(<ToastHost />);
      await engine.start();

      const queued = await engine.enqueue({
        id: 'chg_already_sent_1',
        itemKey: 'note:n_done',
        entityType: 'note',
        entityId: 'n_done',
        action: 'test.offline.note_delete_done',
        payload: { noteId: 'n_done' },
      });
      await engine.flush();

      const onCancelled = jest.fn();
      const onAlreadyCompleted = jest.fn();

      await act(async () => {
        showOfflineDeleteToast({
          title: 'Synced Note',
          queueEngine: engine,
          mutationIds: queued.id,
          onCancelled,
          onAlreadyCompleted,
        });
      });

      await act(async () => {
        fireEvent.press(screen.getByTestId('toast-action'));
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(onCancelled).not.toHaveBeenCalled();
      expect(onAlreadyCompleted).toHaveBeenCalledTimes(1);
      expect(onAlreadyCompleted.mock.calls[0]?.[0]?.[0]?.status).toBe('already_completed');
    } finally {
      await engine.stop();
      await storage.close();
    }
  });
});
