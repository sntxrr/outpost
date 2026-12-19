import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { MobileStorage, StorageUsageBytes } from '@/storage';
import { ThemeProvider } from '@/theme';

import { formatStorageBytes } from './storage-service';
import { StorageScreen } from './StorageScreen';

const initialMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 20, right: 0, bottom: 20, left: 0 },
};

describe('Settings -> StorageScreen & storage-service', () => {
  it('formats byte counts cleanly across B, KB, MB, and GB', () => {
    expect(formatStorageBytes(0)).toBe('0 B');
    expect(formatStorageBytes(512)).toBe('512 B');
    expect(formatStorageBytes(1536)).toBe('1.5 KB');
    expect(formatStorageBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatStorageBytes(2 * 1024 * 1024 * 1024)).toBe('2.00 GB');
  });

  it('displays live rebuildable cache size and clears cache without signing out or touching durable storage', async () => {
    let usage: StorageUsageBytes = {
      cacheDbBytes: 256 * 1024,
      automaticCacheBytes: 1024 * 1024,
      totalCacheBytes: 1280 * 1024,
      durableDbBytes: 64 * 1024,
      durableFilesBytes: 512 * 1024,
      handoffBytes: 0,
      totalBytes: 1856 * 1024,
    };

    const clearCacheMock = jest.fn(async () => {
      usage = {
        ...usage,
        cacheDbBytes: 16 * 1024,
        automaticCacheBytes: 0,
        totalCacheBytes: 16 * 1024,
        totalBytes: 16 * 1024 + usage.durableDbBytes + usage.durableFilesBytes,
      };
    });

    const mockStorage = {
      getStorageUsage: jest.fn(async () => usage),
      clearCache: clearCacheMock,
    } as unknown as MobileStorage;

    const queryClient = new QueryClient();
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');

    try {
      await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
              <StorageScreen storage={mockStorage} />
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>,
      );

      await waitFor(
        () => {
          expect(screen.getByTestId('storage-total-cache-size').props.children).toBe('1.3 MB');
        },
        { timeout: 5000 },
      );
      expect(screen.getByTestId('storage-cache-db-size').props.children).toBe('256.0 KB');
      expect(screen.getByTestId('storage-automatic-files-size').props.children).toBe('1.0 MB');
      expect(screen.getByTestId('storage-durable-size').props.children).toBe('576.0 KB');

      await fireEvent.press(screen.getByTestId('storage-clear-cache-button'));

      await waitFor(
        () => {
          expect(clearCacheMock).toHaveBeenCalledTimes(1);
          expect(screen.getByTestId('storage-total-cache-size').props.children).toBe('16.0 KB');
          expect(screen.getByTestId('storage-clear-status')).toBeTruthy();
        },
        { timeout: 5000 },
      );
      // Durable data size remains completely untouched.
      expect(screen.getByTestId('storage-durable-size').props.children).toBe('576.0 KB');
      expect(invalidateSpy).toHaveBeenCalled();
    } finally {
      queryClient.clear();
    }
  });
});
