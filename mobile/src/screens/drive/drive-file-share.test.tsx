import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Pressable, Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ToastHost, resetToastStore } from '@/surfaces';
import { ThemeProvider } from '@/theme';

import { DriveShareProgressSheet, useDriveFileShare } from './drive-file-share';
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
  isOffline = false,
}: {
  readonly item: ReturnType<typeof driveFile>;
  readonly isOffline?: boolean;
}) {
  const fileShare = useDriveFileShare({ isOffline });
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
});
