import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Alert, StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { DownloadJob, UploadJob } from '@/storage';
import {
  clearMonotonicProgressStore,
  getMonotonicProgress,
} from '@/surfaces';
import { ThemeProvider } from '@/theme';

import {
  DriveCollisionPromptSheet,
  DriveOfflineConfirmHost,
  DriveOfflineConfirmSheet,
  DriveTransfersIndicator,
  DriveTransfersSheet,
} from './DriveTransfersSheet';
import { getDriveExtensions, resetDriveExtensions } from './drive-extensions';
import {
  DRIVE_TRANSFERS_INDICATOR_PROGRESS_KEY,
  availableOfflineHandlers,
  driveDownloadProgressKey,
  registerBackgroundAvailableOffline,
} from './drive-offline-handlers';
import type { DriveTransferManager, DriveTransfersSnapshot } from './drive-transfer-manager';
import { DriveTransfersHost } from './drive-transfers-extension';

const SAFE_AREA_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, bottom: 34, left: 0, right: 0 },
};

const NOW = '2026-12-20T12:00:00Z';

function makeUpload(id: string, overrides: Partial<UploadJob> = {}): UploadJob {
  return {
    id,
    localRelPath: `${id}.upload`,
    targetParentId: null,
    filename: 'Clip.mov',
    mimeType: 'video/quicktime',
    byteSize: 20 * 1024 * 1024,
    bytesUploaded: 10 * 1024 * 1024,
    tusUploadUrl: null,
    idempotencyKey: '11111111-1111-4111-8111-111111111111',
    status: 'uploading',
    tier: 'tus',
    collisionPolicy: 'create_only',
    ifMatch: null,
    interactive: true,
    targetItemId: null,
    attemptCount: 1,
    lastError: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeDownload(id: string, overrides: Partial<DownloadJob> = {}): DownloadJob {
  return {
    id,
    markItemId: 'fld_trip',
    itemId: 'itm_photo_1',
    localRelPath: 'itm_photo_1/Panorama.jpg',
    contentEtag: '"e1"',
    byteSize: 150 * 1024 * 1024,
    bytesDownloaded: 0,
    status: 'waiting_wifi',
    nativeTaskId: null,
    attemptCount: 0,
    lastError: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function createFakeTransferManager(initial: Partial<DriveTransfersSnapshot> = {}) {
  let snapshot: DriveTransfersSnapshot = {
    uploads: initial.uploads ?? [],
    downloads: initial.downloads ?? [],
    activeCount: (initial.uploads?.length ?? 0) + (initial.downloads?.length ?? 0),
    activeUploadCount: initial.uploads?.length ?? 0,
    activeDownloadCount: initial.downloads?.length ?? 0,
    attentionCount: 0,
    waitingWifiCount: 0,
    totalBytes: 20 * 1024 * 1024,
    transferredBytes: 10 * 1024 * 1024,
    ...initial,
  };
  const listeners = new Set<() => void>();

  const manager = {
    getSnapshot: jest.fn(() => snapshot),
    subscribe: jest.fn((listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
    refreshSnapshot: jest.fn(async () => snapshot),
    reconcileNativeTransfers: jest.fn(async () => undefined),
    onNetworkKindChange: jest.fn(async () => undefined),
    getAllowCellularLargeTransfers: jest.fn(() => false),
    setAllowCellularLargeTransfers: jest.fn(),
    checkFolderOfflineSummary: jest.fn(async () => ({
      kind: 'summary' as const,
      summary: { file_count: 42, folder_count: 4, total_bytes: 2 * 1024 * 1024 * 1024 },
      requiresConfirmation: true,
    })),
    markAvailableOffline: jest.fn(async () => undefined),
    unmarkAvailableOffline: jest.fn(async () => [] as readonly string[]),
    cleanupUnmarkedOfflineItem: jest.fn(async () => undefined),
    syncFromDriveChanges: jest.fn(async () => undefined),
    refreshAllOfflineMarks: jest.fn(async () => undefined),
    enqueueUpload: jest.fn(async (input: { fileName: string; byteSize?: number }) =>
      makeUpload('upl_new', { filename: input.fileName, byteSize: input.byteSize ?? 0 }),
    ),
    resolveUploadCollision: jest.fn(async () => null),
    pauseUpload: jest.fn(async () => undefined),
    resumeUpload: jest.fn(async () => undefined),
    retryUpload: jest.fn(async () => undefined),
    uploadNow: jest.fn(async () => undefined),
    cancelUpload: jest.fn(async () => undefined),
    pauseDownload: jest.fn(async () => undefined),
    resumeDownload: jest.fn(async () => undefined),
    retryDownload: jest.fn(async () => undefined),
    downloadNow: jest.fn(async () => undefined),
    cancelDownload: jest.fn(async () => undefined),
    clearCompleted: jest.fn(async () => undefined),
    cancelAll: jest.fn(async () => undefined),
    dispose: jest.fn(async () => undefined),
  } satisfies DriveTransferManager;

  const setSnapshot = (next: DriveTransfersSnapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };

  return { manager, setSnapshot };
}

describe('Drive Transfers UI and extensions', () => {
  beforeEach(() => {
    clearMonotonicProgressStore();
  });

  afterEach(() => {
    clearMonotonicProgressStore();
    resetDriveExtensions();
  });

  it('controls active, paused, waiting_wifi, failed, and collision uploads and downloads in DriveTransfersSheet', async () => {
    const { manager } = createFakeTransferManager({
      uploads: [
        makeUpload('upl_run', { filename: 'Demo.mp4', status: 'uploading' }),
        makeUpload('upl_wifi', { filename: 'Big.mov', status: 'waiting_wifi', byteSize: 150 * 1024 * 1024 }),
        makeUpload('upl_fail', { filename: 'Notes.pdf', status: 'failed', lastError: 'Network lost' }),
        makeUpload('upl_col', { filename: 'Report.pdf', status: 'collision', ifMatch: '"e-1"' }),
      ],
      downloads: [
        makeDownload('dl_wifi', { localRelPath: 'itm_1/Album.zip', status: 'waiting_wifi' }),
        makeDownload('dl_paused', { localRelPath: 'itm_2/Manual.pdf', status: 'paused', byteSize: 5 * 1024 * 1024 }),
      ],
      activeCount: 6,
      attentionCount: 2,
      waitingWifiCount: 2,
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <DriveTransfersSheet visible manager={manager} onDismiss={() => undefined} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('transfer-upload-upl_run-pause'));
    expect(manager.pauseUpload).toHaveBeenCalledWith('upl_run');

    await fireEvent.press(screen.getByTestId('transfer-upload-upl_wifi-now'));
    expect(manager.uploadNow).toHaveBeenCalledWith('upl_wifi');

    await fireEvent.press(screen.getByTestId('transfer-upload-upl_fail-retry'));
    expect(manager.retryUpload).toHaveBeenCalledWith('upl_fail');

    await fireEvent.press(screen.getByTestId('transfer-upload-upl_col-replace'));
    expect(manager.resolveUploadCollision).toHaveBeenCalledWith('upl_col', 'replace');

    await fireEvent.press(screen.getByTestId('transfer-download-dl_wifi-now'));
    expect(manager.downloadNow).toHaveBeenCalledWith('dl_wifi');

    await fireEvent.press(screen.getByTestId('transfer-download-dl_paused-resume'));
    expect(manager.resumeDownload).toHaveBeenCalledWith('dl_paused');

    await fireEvent.press(screen.getByTestId('transfer-download-dl_paused-cancel'));
    expect(manager.cancelDownload).toHaveBeenCalledWith('dl_paused');

    await view.unmount();
  });

  it('shows inline progress indicator in Drive and opens the Transfers sheet on press', async () => {
    const { manager } = createFakeTransferManager({
      uploads: [makeUpload('upl_1', { status: 'uploading' })],
      activeCount: 1,
      totalBytes: 20 * 1024 * 1024,
      transferredBytes: 10 * 1024 * 1024,
    });
    const onOpen = jest.fn();

    const view = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <DriveTransfersIndicator manager={manager} onPress={onOpen} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('drive-transfers-indicator'));
    expect(onOpen).toHaveBeenCalledTimes(1);
    await view.unmount();
  });

  it('shows 1 GiB folder summary prompt and capability-missing fallback in DriveOfflineConfirmSheet', async () => {
    const onConfirm = jest.fn();
    const onCancel = jest.fn();
    const view = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <DriveOfflineConfirmSheet
            request={{
              folderName: 'Photos 2026',
              check: {
                kind: 'summary',
                summary: { file_count: 120, folder_count: 5, total_bytes: 1_610_612_736 },
                requiresConfirmation: true,
              },
            }}
            onConfirm={onConfirm}
            onCancel={onCancel}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByText(/120 files/)).toBeTruthy();
    expect(screen.getByText(/1\.5 GB/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId('drive-offline-confirm-sheet-confirm'));
    expect(onConfirm).toHaveBeenCalledTimes(1);

    await view.rerender(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <DriveOfflineConfirmSheet
            request={{
              folderName: 'Legacy Folder',
              check: {
                kind: 'capability_missing',
                message: 'Needs Outpost server 1.1.0 or later',
              },
            }}
            onConfirm={onConfirm}
            onCancel={onCancel}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByText(/Needs Outpost server 1\.1\.0 or later/)).toBeTruthy();
    await view.unmount();
  });

  it('registers + New upload entries and 1 GiB confirm hook via DriveTransfersHost', async () => {
    const { manager } = createFakeTransferManager();
    const pickDocument = jest.fn(async () => [
      { uri: 'file:///tmp/notes.txt', name: 'notes.txt', size: 1024, mimeType: 'text/plain' },
    ]);

    const view = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <DriveTransfersHost
            manager={manager}
            showHidden={false}
            pickers={{ pickDocuments: pickDocument }}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    const ext = getDriveExtensions();
    const entries = ext.newMenuEntries?.({ folderId: 'fld_docs', isOffline: false }) ?? [];
    expect(entries.map((e) => e.label)).toEqual([
      'Take photo or video',
      'Photo library',
      'Browse files',
    ]);

    // Tapping Browse files triggers picker and enqueues upload into target folder.
    entries[2]!.onPress({ folderId: 'fld_docs', isOffline: false });
    await waitFor(() =>
      expect(manager.enqueueUpload).toHaveBeenCalledWith(
        expect.objectContaining({
          fileName: 'notes.txt',
          parentId: 'fld_docs',
          byteSize: 1024,
          interactive: true,
        }),
      ),
    );

    // confirmAvailableOffline prompts on >= 1 GiB folder summary and resolves true when user taps Download.
    let resolved: boolean | null = null;
    await act(async () => {
      const promise = ext.confirmAvailableOffline!({
        item: { id: 'fld_big', kind: 'folder', name: 'Raw Footage', path: 'Raw Footage', size_bytes: 0 },
      });
      void promise.then((value) => {
        resolved = value;
      });
    });

    await fireEvent.press(await screen.findByTestId('drive-offline-confirm-sheet-confirm'));
    await waitFor(() => expect(resolved).toBe(true));

    await view.unmount();
  });

  it('resolves interactive collision prompts with Keep both or Replace and hides on swipe without cancelling', async () => {
    const onKeepBoth = jest.fn();
    const onReplace = jest.fn();
    const onDismiss = jest.fn();
    const onCancel = jest.fn();

    const view = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <DriveCollisionPromptSheet
            job={makeUpload('upl_c1', { filename: 'Budget.xlsx', status: 'collision', ifMatch: '"e-2"' })}
            onKeepBoth={onKeepBoth}
            onReplace={onReplace}
            onDismiss={onDismiss}
            onCancel={onCancel}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('drive-collision-sheet-backdrop'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId('drive-collision-keep-both'));
    expect(onKeepBoth).toHaveBeenCalledTimes(1);
    await fireEvent.press(screen.getByTestId('drive-collision-replace'));
    expect(onReplace).toHaveBeenCalledTimes(1);
    await view.unmount();
  });

  it('renders monotonic AnimatedProgressBar for download and upload rows that never regresses on stale SQLite snapshots and resets on retry', async () => {
    const { manager, setSnapshot } = createFakeTransferManager({
      uploads: [
        makeUpload('upl_1', {
          status: 'uploading',
          byteSize: 100,
          bytesUploaded: 50,
          attemptCount: 1,
        }),
      ],
      downloads: [
        makeDownload('dl_1', {
          status: 'downloading',
          byteSize: 100,
          bytesDownloaded: 40,
          attemptCount: 1,
        }),
      ],
      activeCount: 2,
      activeUploadCount: 1,
      activeDownloadCount: 1,
      totalBytes: 200,
      transferredBytes: 90,
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <DriveTransfersSheet visible manager={manager} onDismiss={() => undefined} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('transfer-download-dl_1-progress').props.accessibilityRole).toBe(
      'progressbar',
    );
    expect(screen.getByTestId('transfer-download-dl_1-progress').props.accessibilityValue).toEqual({
      min: 0,
      max: 100,
      now: 40,
    });
    expect(screen.getByTestId('transfer-upload-upl_1-progress').props.accessibilityValue).toEqual({
      min: 0,
      max: 100,
      now: 50,
    });

    // Advance download to 75%.
    await act(async () => {
      setSnapshot({
        ...manager.getSnapshot(),
        downloads: [
          makeDownload('dl_1', {
            status: 'downloading',
            byteSize: 100,
            bytesDownloaded: 75,
            attemptCount: 1,
          }),
        ],
      });
    });
    expect(screen.getByTestId('transfer-download-dl_1-progress').props.accessibilityValue.now).toBe(75);

    // Stale SQLite snapshot regresses download (75 -> 55) and upload (50 -> 30): bars hold high-water marks.
    await act(async () => {
      setSnapshot({
        ...manager.getSnapshot(),
        uploads: [
          makeUpload('upl_1', {
            status: 'uploading',
            byteSize: 100,
            bytesUploaded: 30,
            attemptCount: 1,
          }),
        ],
        downloads: [
          makeDownload('dl_1', {
            status: 'downloading',
            byteSize: 100,
            bytesDownloaded: 55,
            attemptCount: 1,
          }),
        ],
      });
    });
    expect(screen.getByTestId('transfer-download-dl_1-progress').props.accessibilityValue.now).toBe(75);
    expect(StyleSheet.flatten(screen.getByTestId('transfer-download-dl_1-progress-fill').props.style).width).toBe(
      '75%',
    );
    expect(screen.getByTestId('transfer-upload-upl_1-progress').props.accessibilityValue.now).toBe(50);

    // Closing and reopening the sheet with the stale 55% snapshot still preserves 75%.
    await view.unmount();
    const reopened = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <DriveTransfersSheet visible manager={manager} onDismiss={() => undefined} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.getByTestId('transfer-download-dl_1-progress').props.accessibilityValue.now).toBe(75);

    // Retrying increments attemptCount (1 -> 2): progress resets cleanly to 10%.
    await act(async () => {
      setSnapshot({
        ...manager.getSnapshot(),
        downloads: [
          makeDownload('dl_1', {
            status: 'downloading',
            byteSize: 100,
            bytesDownloaded: 10,
            attemptCount: 2,
          }),
        ],
      });
    });
    expect(screen.getByTestId('transfer-download-dl_1-progress').props.accessibilityValue.now).toBe(10);
    await reopened.unmount();
  });

  it('keeps DriveTransfersIndicator progress bar and percentage monotonic across stale snapshots and resets for new transfers', async () => {
    const { manager, setSnapshot } = createFakeTransferManager({
      downloads: [
        makeDownload('dl_1', {
          status: 'downloading',
          byteSize: 100,
          bytesDownloaded: 60,
          attemptCount: 1,
        }),
      ],
      activeCount: 1,
      activeUploadCount: 0,
      activeDownloadCount: 1,
      totalBytes: 100,
      transferredBytes: 60,
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <DriveTransfersIndicator manager={manager} onPress={() => undefined} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('drive-transfers-indicator-progress').props.accessibilityRole).toBe(
      'progressbar',
    );
    expect(
      screen.getByTestId('drive-transfers-indicator-progress').props.accessibilityValue.now,
    ).toBe(60);
    expect(screen.getByText('1 transfer · 60%')).toBeTruthy();

    // Stale SQLite snapshot regresses to 40%: indicator holds 60% without jitter.
    await act(async () => {
      setSnapshot({
        ...manager.getSnapshot(),
        downloads: [
          makeDownload('dl_1', {
            status: 'downloading',
            byteSize: 100,
            bytesDownloaded: 40,
            attemptCount: 1,
          }),
        ],
        totalBytes: 100,
        transferredBytes: 40,
      });
    });
    expect(
      screen.getByTestId('drive-transfers-indicator-progress').props.accessibilityValue.now,
    ).toBe(60);
    expect(screen.getByText('1 transfer · 60%')).toBeTruthy();

    // New transfer dl_2 replaces dl_1: indicator resets cleanly to 15%.
    await act(async () => {
      setSnapshot({
        ...manager.getSnapshot(),
        downloads: [
          makeDownload('dl_2', {
            status: 'downloading',
            byteSize: 100,
            bytesDownloaded: 15,
            attemptCount: 1,
          }),
        ],
        totalBytes: 100,
        transferredBytes: 15,
      });
    });
    expect(
      screen.getByTestId('drive-transfers-indicator-progress').props.accessibilityValue.now,
    ).toBe(15);
    expect(screen.getByText('1 transfer · 15%')).toBeTruthy();
    await view.unmount();
  });

  it('advances DriveTransfersIndicator smoothly from 0% to 100% across a multi-file folder download without snapping back as files complete', async () => {
    const { manager, setSnapshot } = createFakeTransferManager({
      downloads: [
        makeDownload('dl_f1', {
          markItemId: 'fld_album',
          status: 'downloading',
          byteSize: 100,
          bytesDownloaded: 50,
          attemptCount: 1,
        }),
        makeDownload('dl_f2', {
          markItemId: 'fld_album',
          status: 'queued',
          byteSize: 100,
          bytesDownloaded: 0,
          attemptCount: 0,
        }),
        makeDownload('dl_f3', {
          markItemId: 'fld_album',
          status: 'queued',
          byteSize: 100,
          bytesDownloaded: 0,
          attemptCount: 0,
        }),
      ],
      activeCount: 3,
      activeUploadCount: 0,
      activeDownloadCount: 3,
      totalBytes: 300,
      transferredBytes: 50,
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <DriveTransfersIndicator manager={manager} onPress={() => undefined} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(
      screen.getByTestId('drive-transfers-indicator-progress').props.accessibilityValue.now,
    ).toBe(17);

    // File 1 finishes and File 2 starts downloading: progress rises smoothly (17% -> 40%), never snapping back to 10%.
    await act(async () => {
      setSnapshot({
        ...manager.getSnapshot(),
        downloads: [
          makeDownload('dl_f1', {
            markItemId: 'fld_album',
            status: 'completed',
            byteSize: 100,
            bytesDownloaded: 100,
            attemptCount: 1,
          }),
          makeDownload('dl_f2', {
            markItemId: 'fld_album',
            status: 'downloading',
            byteSize: 100,
            bytesDownloaded: 20,
            attemptCount: 1,
          }),
          makeDownload('dl_f3', {
            markItemId: 'fld_album',
            status: 'queued',
            byteSize: 100,
            bytesDownloaded: 0,
            attemptCount: 0,
          }),
        ],
        activeCount: 2,
        activeDownloadCount: 2,
        totalBytes: 200,
        transferredBytes: 20,
      });
    });
    expect(
      screen.getByTestId('drive-transfers-indicator-progress').props.accessibilityValue.now,
    ).toBe(40);
    expect(screen.getByText('2 transfers · 40%')).toBeTruthy();

    // File 2 finishes and File 3 reaches 80%: rises smoothly to 93% (280/300).
    await act(async () => {
      setSnapshot({
        ...manager.getSnapshot(),
        downloads: [
          makeDownload('dl_f1', {
            markItemId: 'fld_album',
            status: 'completed',
            byteSize: 100,
            bytesDownloaded: 100,
            attemptCount: 1,
          }),
          makeDownload('dl_f2', {
            markItemId: 'fld_album',
            status: 'completed',
            byteSize: 100,
            bytesDownloaded: 100,
            attemptCount: 1,
          }),
          makeDownload('dl_f3', {
            markItemId: 'fld_album',
            status: 'downloading',
            byteSize: 100,
            bytesDownloaded: 80,
            attemptCount: 1,
          }),
        ],
        activeCount: 1,
        activeDownloadCount: 1,
        totalBytes: 100,
        transferredBytes: 80,
      });
    });
    expect(
      screen.getByTestId('drive-transfers-indicator-progress').props.accessibilityValue.now,
    ).toBe(93);

    // Queue drains completely to 0 active transfers, then a new batch starts cleanly at 10%.
    await act(async () => {
      setSnapshot({
        ...manager.getSnapshot(),
        downloads: [
          makeDownload('dl_f1', { markItemId: 'fld_album', status: 'completed', byteSize: 100, bytesDownloaded: 100 }),
          makeDownload('dl_f2', { markItemId: 'fld_album', status: 'completed', byteSize: 100, bytesDownloaded: 100 }),
          makeDownload('dl_f3', { markItemId: 'fld_album', status: 'completed', byteSize: 100, bytesDownloaded: 100 }),
        ],
        activeCount: 0,
        activeDownloadCount: 0,
        totalBytes: 0,
        transferredBytes: 0,
      });
    });
    expect(screen.queryByTestId('drive-transfers-indicator')).toBeNull();

    await act(async () => {
      setSnapshot({
        ...manager.getSnapshot(),
        downloads: [
          makeDownload('dl_next', {
            markItemId: 'fld_other',
            status: 'downloading',
            byteSize: 100,
            bytesDownloaded: 10,
            attemptCount: 1,
          }),
        ],
        activeCount: 1,
        activeDownloadCount: 1,
        totalBytes: 100,
        transferredBytes: 10,
      });
    });
    expect(
      screen.getByTestId('drive-transfers-indicator-progress').props.accessibilityValue.now,
    ).toBe(10);
    await view.unmount();
  });

  it('clears stored monotonic progress keys when an offline item or folder is unmarked so re-marking starts cleanly from 0%', async () => {
    const { manager } = createFakeTransferManager({
      downloads: [
        makeDownload('dl_folder_child', {
          markItemId: 'fld_trip',
          itemId: 'itm_photo_1',
          status: 'downloading',
          byteSize: 100,
          bytesDownloaded: 80,
          attemptCount: 1,
        }),
      ],
      activeCount: 1,
      activeUploadCount: 0,
      activeDownloadCount: 1,
      totalBytes: 100,
      transferredBytes: 80,
    });

    // Mount real UI components so AnimatedProgressBar populates the monotonic store for both row and indicator.
    const view = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <DriveTransfersIndicator manager={manager} onPress={() => undefined} />
          <DriveTransfersSheet visible manager={manager} onDismiss={() => undefined} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(getMonotonicProgress(driveDownloadProgressKey('dl_folder_child'))).toBe(0.8);
    expect(getMonotonicProgress(DRIVE_TRANSFERS_INDICATOR_PROGRESS_KEY)).toBe(0.8);

    const handlers = availableOfflineHandlers(manager, {
      getShowHidden: () => false,
      confirmFolder: async () => true,
    });

    handlers.onAvailableOfflineUnmarked?.({
      itemId: 'fld_trip',
      orphanedLocalRelPaths: [],
    });

    expect(getMonotonicProgress(driveDownloadProgressKey('dl_folder_child'))).toBeUndefined();
    expect(getMonotonicProgress(DRIVE_TRANSFERS_INDICATOR_PROGRESS_KEY)).toBeUndefined();
    await view.unmount();
  });

  it('prompts for background large-folder Available Offline via ConfirmSheet (never Alert.alert) and fails closed headless', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const { manager } = createFakeTransferManager();
    const unregister = registerBackgroundAvailableOffline(manager);
    try {
      const ext = getDriveExtensions();
      // Without a mounted ConfirmSheet host, fails closed cleanly without calling Alert.alert.
      const headlessResult = await ext.confirmAvailableOffline!({
        item: { id: 'fld_big', kind: 'folder', name: 'Raw Footage', path: 'Raw Footage', size_bytes: 0 },
      });
      expect(headlessResult).toBe(false);
      expect(alertSpy).not.toHaveBeenCalled();

      // With DriveOfflineConfirmHost mounted, presents shared ConfirmSheet and resolves user's choice.
      const view = await render(
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
          <ThemeProvider initialMode="light">
            <DriveOfflineConfirmHost />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      let confirmed: boolean | null = null;
      await act(async () => {
        void ext
          .confirmAvailableOffline!({
            item: { id: 'fld_big', kind: 'folder', name: 'Raw Footage', path: 'Raw Footage', size_bytes: 0 },
          })
          .then((result) => {
            confirmed = result;
          });
      });

      expect(await screen.findByTestId('drive-offline-confirm-sheet')).toBeTruthy();
      expect(alertSpy).not.toHaveBeenCalled();
      await fireEvent.press(screen.getByTestId('drive-offline-confirm-sheet-confirm'));
      await waitFor(() => expect(confirmed).toBe(true));

      let cancelled: boolean | null = null;
      await act(async () => {
        void ext
          .confirmAvailableOffline!({
            item: { id: 'fld_big', kind: 'folder', name: 'Raw Footage', path: 'Raw Footage', size_bytes: 0 },
          })
          .then((result) => {
            cancelled = result;
          });
      });
      await fireEvent.press(await screen.findByTestId('drive-offline-confirm-sheet-cancel'));
      await waitFor(() => expect(cancelled).toBe(false));
      expect(alertSpy).not.toHaveBeenCalled();

      await view.unmount();
    } finally {
      unregister();
      alertSpy.mockRestore();
    }
  });

  it('renders only a single ConfirmSheet when multiple DriveOfflineConfirmHost overlays are stacked', async () => {
    const { manager } = createFakeTransferManager();
    const unregister = registerBackgroundAvailableOffline(manager);
    try {
      const ext = getDriveExtensions();
      const view = await render(
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
          <ThemeProvider initialMode="light">
            <DriveOfflineConfirmHost />
            <DriveOfflineConfirmHost />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      let result: boolean | null = null;
      await act(async () => {
        void ext
          .confirmAvailableOffline!({
            item: { id: 'fld_stacked', kind: 'folder', name: 'Stacked Archive', path: 'Stacked Archive', size_bytes: 0 },
          })
          .then((value) => {
            result = value;
          });
      });

      expect(await screen.findAllByTestId('drive-offline-confirm-sheet')).toHaveLength(1);
      await fireEvent.press(screen.getByTestId('drive-offline-confirm-sheet-confirm'));
      await waitFor(() => expect(result).toBe(true));

      await view.unmount();
    } finally {
      unregister();
    }
  });
});
