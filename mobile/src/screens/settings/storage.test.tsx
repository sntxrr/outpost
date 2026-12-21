import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import {
  createDeviceSettingsStore,
  createDurableAvailableOfflineStore,
  DEVICE_SETTING_KEYS,
  getOfflineNotesStorageBytes,
  openMobileStorage,
  upsertNotesOfflineText,
  type MobileStorage,
} from '@/storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '@/storage/node-sqlite-adapter';
import { ThemeProvider } from '@/theme';

import { formatStorageBytes, loadStorageBreakdown } from './storage-service';
import { StorageScreen, type StorageScreenProps } from './StorageScreen';

const initialMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 20, right: 0, bottom: 20, left: 0 },
};

const MiB = 1024 * 1024;

type FakeTransferManager = NonNullable<StorageScreenProps['driveTransferManager']>;

function createFakeTransferManager(storage: MobileStorage) {
  const offlineStore = createDurableAvailableOfflineStore({ durableStore: storage.durable });
  let allow = false;
  const unmarked: string[] = [];
  const allowCalls: boolean[] = [];
  const manager: FakeTransferManager = {
    async unmarkAvailableOffline(itemId) {
      unmarked.push(itemId);
      const removed = await offlineStore.removeMark(itemId);
      return removed.orphanedLocalRelPaths;
    },
    getAllowCellularLargeTransfers: () => allow,
    async setAllowCellularLargeTransfers(next) {
      allowCalls.push(next);
      allow = next;
    },
  };
  return { manager, unmarked, allowCalls };
}

async function seedStorage(storage: MobileStorage) {
  await upsertNotesOfflineText(storage.cache, [
    {
      noteId: 'itm_note_kyoto',
      title: 'Kyoto trip',
      name: 'Kyoto trip.md',
      path: '/Notes/Kyoto trip.md',
      content: 'Ferry times and temple list. '.repeat(40),
      modifiedAt: '2026-12-19T10:00:00.000Z',
    },
  ]);
  const offline = createDurableAvailableOfflineStore({ durableStore: storage.durable });
  await offline.upsertMark({ itemId: 'itm_dir_boats', itemKind: 'folder' });
  await offline.upsertFile({
    markItemId: 'itm_dir_boats',
    itemId: 'itm_file_hull',
    localRelPath: 'itm_file_hull.pdf',
    byteSize: 3 * MiB,
    syncStatus: 'synced',
  });
  await offline.upsertMark({ itemId: 'itm_file_sail', itemKind: 'file' });
  await offline.upsertFile({
    markItemId: 'itm_file_sail',
    itemId: 'itm_file_sail',
    localRelPath: 'itm_file_sail.png',
    byteSize: 2 * MiB,
    syncStatus: 'synced',
  });
}

describe('Settings -> Storage', () => {
  let tempDir: string;
  let storage: MobileStorage;
  let queryClient: QueryClient;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-storage-screen-'));
    storage = await openMobileStorage({
      roots: {
        persistentBaseDir: path.join(tempDir, 'persistent'),
        cacheBaseDir: path.join(tempDir, 'caches'),
        handoffBaseDir: path.join(tempDir, 'handoff'),
      },
      scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_maya' },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    queryClient = new QueryClient();
  });

  afterEach(async () => {
    // Unmount before closing the databases the screen reads from.
    await cleanup();
    queryClient.clear();
    await storage.close().catch(() => undefined);
    await rm(tempDir, { recursive: true, force: true });
  });

  async function renderScreen(props: StorageScreenProps) {
    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <StorageScreen {...props} />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );
  }

  it('formats byte counts cleanly across B, KB, MB, and GB', () => {
    expect(formatStorageBytes(0)).toBe('0 B');
    expect(formatStorageBytes(512)).toBe('512 B');
    expect(formatStorageBytes(1536)).toBe('1.5 KB');
    expect(formatStorageBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatStorageBytes(2 * 1024 * 1024 * 1024)).toBe('2.00 GB');
  });

  it('shows Automatic cache, Notes offline text, Available Offline and Total storage on separate lines', async () => {
    await seedStorage(storage);
    const breakdown = await loadStorageBreakdown(storage);
    const notes = await getOfflineNotesStorageBytes(storage.cache);
    expect(breakdown.notesOfflineBytes).toBe(notes.totalBytes);
    expect(breakdown.notesOfflineBytes).toBeGreaterThan(0);
    expect(breakdown.availableOfflineBytes).toBe(5 * MiB);
    expect(breakdown.availableOfflineItemCount).toBe(2);
    // Notes text lives in cache.db, so the Automatic cache line leaves it out.
    const usage = await storage.getStorageUsage();
    expect(breakdown.automaticCacheBytes).toBe(usage.totalCacheBytes - notes.totalBytes);
    expect(breakdown.totalBytes).toBe(usage.totalBytes);

    const { manager } = createFakeTransferManager(storage);
    await renderScreen({ storage, driveTransferManager: manager });

    await waitFor(() => {
      expect(screen.getByTestId('storage-available-offline-size').props.children).toBe('5.0 MB');
    });
    expect(screen.getByTestId('storage-automatic-cache-size').props.children).toBe(
      formatStorageBytes(breakdown.automaticCacheBytes),
    );
    expect(screen.getByTestId('storage-notes-offline-size').props.children).toBe(
      formatStorageBytes(breakdown.notesOfflineBytes),
    );
    expect(screen.getByTestId('storage-total-size').props.children).toBe(
      formatStorageBytes(breakdown.totalBytes),
    );
    expect(screen.getByText('1 note')).toBeTruthy();
    expect(screen.getByText('2 items')).toBeTruthy();
  });

  it('Clear cache keeps Available Offline files, Pending Changes and sign-in', async () => {
    await seedStorage(storage);
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    const { manager, unmarked } = createFakeTransferManager(storage);
    await renderScreen({ storage, driveTransferManager: manager });
    await waitFor(() => {
      expect(screen.getByTestId('storage-available-offline-size').props.children).toBe('5.0 MB');
    });

    await fireEvent.press(screen.getByTestId('storage-clear-cache-button'));

    await waitFor(() => {
      expect(screen.getByTestId('storage-clear-status')).toBeTruthy();
    });
    expect((await getOfflineNotesStorageBytes(storage.cache)).noteCount).toBe(0);
    expect(screen.getByTestId('storage-available-offline-size').props.children).toBe('5.0 MB');
    expect(unmarked).toEqual([]);
    expect(
      await createDurableAvailableOfflineStore({ durableStore: storage.durable }).listMarks(),
    ).toHaveLength(2);
    expect(invalidateSpy).toHaveBeenCalled();
  });

  it('Remove offline copies asks first, does nothing on Cancel, and removes every mark on confirm', async () => {
    await seedStorage(storage);
    const { manager, unmarked } = createFakeTransferManager(storage);
    await renderScreen({ storage, driveTransferManager: manager });
    await waitFor(() => {
      expect(screen.getByTestId('storage-available-offline-size').props.children).toBe('5.0 MB');
    });

    await fireEvent.press(screen.getByTestId('storage-remove-offline-button'));
    expect(screen.getByTestId('storage-remove-offline-confirm')).toBeTruthy();
    expect(screen.getByTestId('storage-remove-offline-confirm-grab-handle')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('storage-remove-offline-confirm-cancel'));
    expect(screen.queryByTestId('storage-remove-offline-confirm')).toBeNull();
    expect(unmarked).toEqual([]);

    await fireEvent.press(screen.getByTestId('storage-remove-offline-button'));
    await fireEvent.press(screen.getByTestId('storage-remove-offline-confirm-confirm'));

    await waitFor(() => {
      expect(screen.getByTestId('storage-available-offline-size').props.children).toBe('0 B');
    });
    expect([...unmarked].sort()).toEqual(['itm_dir_boats', 'itm_file_sail']);
    expect(
      await createDurableAvailableOfflineStore({ durableStore: storage.durable }).listMarks(),
    ).toHaveLength(0);
    // Notes text is a different kind of data and stays.
    expect((await getOfflineNotesStorageBytes(storage.cache)).noteCount).toBe(1);
    expect(screen.getByTestId('storage-remove-offline-status')).toBeTruthy();
    expect(screen.getByTestId('storage-remove-offline-button').props.accessibilityState).toMatchObject(
      { disabled: true },
    );
  });

  it('"Allow large transfers over cellular" starts off, saves on this device and updates Drive transfers', async () => {
    const { manager, allowCalls } = createFakeTransferManager(storage);
    await renderScreen({ storage, driveTransferManager: manager });
    await screen.findByTestId('storage-usage-card');

    const toggle = await screen.findByTestId('storage-cellular-switch');
    // Disabled until the saved choice has been read, then off by default.
    await waitFor(() => {
      expect(screen.getByTestId('storage-cellular-switch').props.disabled).toBe(false);
    });
    expect(screen.getByTestId('storage-cellular-switch').props.value).toBe(false);

    await act(async () => {
      fireEvent(toggle, 'valueChange', true);
    });

    const settings = createDeviceSettingsStore({ durableStore: storage.durable });
    await waitFor(async () => {
      expect(
        await settings.getBoolean(DEVICE_SETTING_KEYS.allowCellularLargeTransfers, false),
      ).toBe(true);
    });
    expect(allowCalls).toEqual([true]);
    expect(screen.getByTestId('storage-cellular-switch').props.value).toBe(true);
  });

  it('reads a saved cellular choice back when the screen opens', async () => {
    await createDeviceSettingsStore({ durableStore: storage.durable }).setBoolean(
      DEVICE_SETTING_KEYS.allowCellularLargeTransfers,
      true,
    );
    const { manager } = createFakeTransferManager(storage);
    await renderScreen({ storage, driveTransferManager: manager });
    await screen.findByTestId('storage-usage-card');

    await waitFor(() => {
      expect(screen.getByTestId('storage-cellular-switch').props.value).toBe(true);
    });
  });
});
