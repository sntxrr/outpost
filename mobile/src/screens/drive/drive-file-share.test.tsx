import { createOutpostClient, type OutpostApiClient } from '@outpost/api-client';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Pressable, Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { buildScopedCacheKey } from '@/storage/scoped-cache-file';
import { ToastHost, resetToastStore } from '@/surfaces';
import { ThemeProvider } from '@/theme';

import { DriveShareProgressSheet, useDriveFileShare } from './drive-file-share';
import { driveFileCacheLocation } from './previews/drive-file-source';
import { DrivePreviewEnvProvider } from './previews/preview-env';
import { createFakeEnv, driveFile, offlineFile } from './previews/preview-test-utils';

const mockSharing = {
  isAvailableAsync: jest.fn(async () => true),
  shareAsync: jest.fn(async () => undefined),
};
jest.mock('expo-sharing', () => ({
  isAvailableAsync: (...args: unknown[]) => (mockSharing.isAvailableAsync as (...a: unknown[]) => unknown)(...args),
  shareAsync: (...args: unknown[]) => (mockSharing.shareAsync as (...a: unknown[]) => unknown)(...args),
}));

const SAFE_AREA = { frame: { x: 0, y: 0, width: 390, height: 844 }, insets: { top: 20, right: 0, bottom: 20, left: 0 } };

function ShareHarness({
  item,
  apiClient = null,
  isOffline = false,
}: {
  readonly item: ReturnType<typeof driveFile>;
  readonly apiClient?: OutpostApiClient | null;
  readonly isOffline?: boolean;
}) {
  const fileShare = useDriveFileShare({ apiClient, isOffline });
  return (
    <>
      <Pressable testID="trigger-share" onPress={() => void fileShare.shareFile(item)}>
        <Text>Share file</Text>
      </Pressable>
      <DriveShareProgressSheet state={fileShare.progressState} onCancel={fileShare.cancel} />
    </>
  );
}

describe('useDriveFileShare + DriveShareProgressSheet', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetToastStore();
  });

  afterEach(() => {
    resetToastStore();
  });

  it('downloads uncached files with live progress, opens expo-sharing, and cleans up temp file when uncached', async () => {
    const fileItem = driveFile('itm_doc', 'Contract.pdf', { size_bytes: 2048 });
    const deleteSpy = jest.fn();
    let emitProgress: ((p: { bytesWritten: number; totalBytes: number }) => void) | undefined;
    let resolveDownload!: () => void;

    const downloadToCache = jest.fn(
      (input: {
        subDir: string;
        filename: string;
        onProgress?: (p: { bytesWritten: number; totalBytes: number }) => void;
      }) => {
        emitProgress = input.onProgress;
        return new Promise((resolve) => {
          resolveDownload = () =>
            resolve({
              status: 'downloaded' as const,
              uri: `file:///tmp/${input.subDir}/${input.filename}`,
              file: { uri: `file:///tmp/${input.subDir}/${input.filename}`, delete: deleteSpy },
              evictedKeys: [],
            });
        });
      },
    );

    const { env } = createFakeEnv({ downloadToCache });
    const noLruEnv = { ...env, automaticFileCache: null };

    await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA}>
        <ThemeProvider initialMode="light">
          <DrivePreviewEnvProvider value={noLruEnv}>
            <ShareHarness item={fileItem} />
            <ToastHost />
          </DrivePreviewEnvProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('trigger-share'));
    expect(await screen.findByTestId('drive-share-progress-sheet')).toBeTruthy();

    await act(async () => {
      emitProgress?.({ bytesWritten: 1024, totalBytes: 2048 });
    });
    expect(screen.getByTestId('drive-share-progress-label')).toHaveTextContent('1 KB of 2 KB · 50%');
    expect(screen.getByTestId('drive-share-progress-bar').props.accessibilityRole).toBe('progressbar');
    expect(screen.getByTestId('drive-share-progress-bar').props.accessibilityValue).toEqual({
      min: 0,
      max: 100,
      now: 50,
    });

    // Out-of-order lower progress tick never regresses the monotonic bar backward.
    await act(async () => {
      emitProgress?.({ bytesWritten: 512, totalBytes: 2048 });
    });
    expect(screen.getByTestId('drive-share-progress-bar').props.accessibilityValue.now).toBe(50);

    await act(async () => {
      resolveDownload();
    });

    await waitFor(() =>
      expect(mockSharing.shareAsync).toHaveBeenCalledWith(
        'file:///tmp/drive-files/itm_doc/Contract.pdf',
        expect.objectContaining({ dialogTitle: 'Contract.pdf', mimeType: 'application/pdf' }),
      ),
    );
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('drive-share-progress-sheet')).toBeNull();

    // Starting a second share of the same file begins cleanly at 0% (no stale 100% collision).
    await fireEvent.press(screen.getByTestId('trigger-share'));
    expect(await screen.findByTestId('drive-share-progress-sheet')).toBeTruthy();
    expect(screen.getByTestId('drive-share-progress-bar').props.accessibilityValue.now).toBe(0);
    await act(async () => {
      resolveDownload();
    });
    await waitFor(() => expect(screen.queryByTestId('drive-share-progress-sheet')).toBeNull());
  });

  it('cancels an in-flight download without opening expo-sharing or showing an error toast', async () => {
    const fileItem = driveFile('itm_big', 'Movie.mp4', { size_bytes: 5_000_000 });
    let capturedSignal: AbortSignal | undefined;

    const downloadToCache = jest.fn(
      (input: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          capturedSignal = input.signal;
          input.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );

    const { env } = createFakeEnv({ downloadToCache });

    await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA}>
        <ThemeProvider initialMode="light">
          <DrivePreviewEnvProvider value={env}>
            <ShareHarness item={fileItem} />
            <ToastHost />
          </DrivePreviewEnvProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('trigger-share'));
    expect(await screen.findByTestId('drive-share-progress-sheet')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('drive-share-progress-cancel'));
    await waitFor(() => expect(screen.queryByTestId('drive-share-progress-sheet')).toBeNull());
    expect(capturedSignal?.aborted).toBe(true);
    expect(mockSharing.shareAsync).not.toHaveBeenCalled();
    expect(screen.queryByTestId('toast-host')).toBeNull();
  });

  it('shares an Available Offline file immediately offline without downloading', async () => {
    const fileItem = driveFile('itm_off', 'Guide.pdf', { size_bytes: 512 });
    const disk = new Map([['file:///durable/available-offline/Guide.pdf', new Uint8Array([1, 2, 3])]]);
    const { env, downloadToCache } = createFakeEnv({
      disk,
      offlineFiles: [offlineFile('itm_off', 'Guide.pdf')],
    });

    await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA}>
        <ThemeProvider initialMode="light">
          <DrivePreviewEnvProvider value={env}>
            <ShareHarness item={fileItem} isOffline />
            <ToastHost />
          </DrivePreviewEnvProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('trigger-share'));
    await waitFor(() =>
      expect(mockSharing.shareAsync).toHaveBeenCalledWith(
        'file:///durable/available-offline/Guide.pdf',
        expect.objectContaining({ dialogTitle: 'Guide.pdf', mimeType: 'application/pdf' }),
      ),
    );
    expect(downloadToCache).not.toHaveBeenCalled();
  });

  it('revalidates ETag via /metadata when online so stale LRU cached copies are refreshed before sharing', async () => {
    const fileItem = driveFile('itm_doc', 'Spec.pdf', { size_bytes: 1024 });
    const { env, cache, downloadToCache } = createFakeEnv();
    const { subDir, filename } = driveFileCacheLocation(fileItem);
    cache.seed(buildScopedCacheKey(subDir, filename), `${subDir}/${filename}`, new Uint8Array([1, 2]), '"v1"');

    let serverEtag = '"v2"';
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      auth: { mode: 'bearer', getAccessToken: async () => 'token-123' },
      fetch: async () =>
        new Response(
          JSON.stringify({
            item_id: fileItem.id,
            path: fileItem.path,
            name: fileItem.name,
            size_bytes: 1024,
            modified_at: '2026-12-01T10:00:00Z',
            etag: serverEtag,
            media_type: 'application/pdf',
            category: 'pdf',
            handler: 'pdf',
            truncated: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });

    await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA}>
        <ThemeProvider initialMode="light">
          <DrivePreviewEnvProvider value={env}>
            <ShareHarness item={fileItem} apiClient={apiClient} />
            <ToastHost />
          </DrivePreviewEnvProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    // Server reports a newer ETag ("v2"): stale "v1" cache copy is bypassed and fresh bytes are downloaded.
    await fireEvent.press(screen.getByTestId('trigger-share'));
    await waitFor(() => expect(mockSharing.shareAsync).toHaveBeenCalledTimes(1));
    expect(downloadToCache).toHaveBeenCalledWith(
      expect.objectContaining({ expectedContentEtag: '"v2"' }),
    );

    // When the server ETag matches the cached entry ("v1"), downloadToCache still gets '"v1"' so LRU serves hit.
    downloadToCache.mockClear();
    serverEtag = '"v1"';
    await fireEvent.press(screen.getByTestId('trigger-share'));
    await waitFor(() => expect(mockSharing.shareAsync).toHaveBeenCalledTimes(2));
    expect(downloadToCache).toHaveBeenCalledWith(
      expect.objectContaining({ expectedContentEtag: '"v1"' }),
    );
  });
});
