import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient, type components } from '@outpost/api-client';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import {
  openCacheDatabase,
  upsertDriveItemsFromListing,
  type CacheStore,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { ThemeProvider } from '@/theme';

import { DriveFilePickerSheet } from './DriveFilePickerSheet';
import { DriveFolderPickerSheet } from './DriveSheets';
import { clearDrivePickerMemory } from './drive-picker-memory';

type Item = components['schemas']['Item'];

const NOW = '2026-12-20T12:00:00Z';

function makeFolder(id: string, name: string, parentId?: string): Item {
  return {
    id,
    kind: 'folder',
    name,
    path: parentId ? `Projects/${name}` : name,
    hidden: false,
    starred: false,
    size_bytes: 0,
    ...(parentId ? { parent_id: parentId } : {}),
  };
}

function makeFile(id: string, name: string, sizeBytes: number, parentId?: string): Item {
  return {
    id,
    kind: 'file',
    name,
    path: parentId ? `Projects/${name}` : name,
    hidden: false,
    starred: false,
    size_bytes: sizeBytes,
    modified_at: NOW,
    ...(parentId ? { parent_id: parentId } : {}),
  };
}

function createFakeDriveClient() {
  const root: Item[] = [
    makeFolder('fld_projects', 'Projects'),
    makeFile('itm_root_pdf', 'Receipt.pdf', 120_000),
    makeFile('itm_huge_zip', 'Archive.zip', 50 * 1024 * 1024),
  ];
  const projects: Item[] = [
    makeFolder('fld_invoices', 'Invoices', 'fld_projects'),
    makeFile('itm_q4', 'Q4-Plan.md', 4096, 'fld_projects'),
  ];
  const invoices: Item[] = [
    makeFile('itm_inv1', 'Invoice-01.pdf', 32_000, 'fld_invoices'),
  ];

  const fakeFetch: typeof fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === '/api/v1/drive/items') {
      const parentId = url.searchParams.get('parent_id');
      const foldersOnly = url.searchParams.get('folders_only') === 'true';
      let items =
        parentId === 'fld_projects'
          ? projects
          : parentId === 'fld_invoices'
            ? invoices
            : root;
      if (foldersOnly) {
        items = items.filter((item) => item.kind === 'folder');
      }
      return new Response(
        JSON.stringify({ items, has_more: false, next_cursor: null, breadcrumbs: [] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ title: 'Not found' }), { status: 404 });
  };

  return createOutpostClient({ baseUrl: 'https://outpost.example.test', fetch: fakeFetch });
}

const SAFE_AREA_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, bottom: 34, left: 0, right: 0 },
};

describe('DriveFolderPickerSheet and DriveFilePickerSheet', () => {
  let dir: string;
  let cacheStore: CacheStore;

  beforeEach(async () => {
    clearDrivePickerMemory();
    onlineManager.setOnline(true);
    dir = await mkdtemp(path.join(tmpdir(), 'outpost-drive-pickers-'));
    const opened = await openCacheDatabase({
      dbPath: path.join(dir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    cacheStore = opened.store;
  });

  afterEach(async () => {
    onlineManager.setOnline(true);
    clearDrivePickerMemory();
    await cacheStore.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('remembers the last destination folder per device in DriveFolderPickerSheet', async () => {
    const apiClient = createFakeDriveClient();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onConfirm = jest.fn();

    const first = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light" initialSurface="inset">
          <QueryClientProvider client={queryClient}>
            <DriveFolderPickerSheet
              visible
              title="Save to Drive"
              confirmLabel="Save"
              apiClient={apiClient}
              cacheStore={cacheStore}
              showHidden={false}
              rememberLastDestination
              memoryKey="mail-save-to-drive"
              onConfirm={onConfirm}
              onDismiss={() => undefined}
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await fireEvent.press(await screen.findByTestId('drive-folder-picker-folder-fld_projects'));
    await fireEvent.press(await screen.findByTestId('drive-folder-picker-folder-fld_invoices'));
    expect(screen.getByTestId('drive-folder-picker-current').props.children).toBe('Invoices');
    await fireEvent.press(screen.getByTestId('drive-folder-picker-confirm'));
    expect(onConfirm).toHaveBeenCalledWith('fld_invoices');
    await first.unmount();

    // Even after clearing in-memory state (simulating app restart), cacheStore restores Invoices!
    clearDrivePickerMemory();
    const onConfirm2 = jest.fn();
    const second = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light" initialSurface="inset">
          <QueryClientProvider client={queryClient}>
            <DriveFolderPickerSheet
              visible
              title="Save to Drive"
              confirmLabel="Save"
              apiClient={apiClient}
              cacheStore={cacheStore}
              showHidden={false}
              rememberLastDestination
              memoryKey="mail-save-to-drive"
              onConfirm={onConfirm2}
              onDismiss={() => undefined}
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId('drive-folder-picker-current').props.children).toBe('Invoices'),
    );
    await fireEvent.press(screen.getByTestId('drive-folder-picker-confirm'));
    expect(onConfirm2).toHaveBeenCalledWith('fld_invoices');
    await second.unmount();
    queryClient.clear();
  });

  it('browses folders, enforces maxFileBytes, and selects files in DriveFilePickerSheet', async () => {
    const apiClient = createFakeDriveClient();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onConfirm = jest.fn();

    const view = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light" initialSurface="inset">
          <QueryClientProvider client={queryClient}>
            <DriveFilePickerSheet
              visible
              apiClient={apiClient}
              cacheStore={cacheStore}
              maxFileBytes={25 * 1024 * 1024}
              onConfirm={onConfirm}
              onDismiss={() => undefined}
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(await screen.findByText('Receipt.pdf')).toBeTruthy();
    // Archive.zip exceeds 25 MiB cap and stays disabled.
    expect(screen.getByTestId('drive-file-picker-item-itm_huge_zip').props.accessibilityState?.disabled).toBe(true);

    await fireEvent.press(screen.getByTestId('drive-file-picker-item-itm_root_pdf'));
    await fireEvent.press(screen.getByTestId('drive-file-picker-item-fld_projects'));
    await fireEvent.press(await screen.findByTestId('drive-file-picker-item-itm_q4'));

    await fireEvent.press(screen.getByTestId('drive-file-picker-confirm'));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm.mock.calls[0]![0].map((item: Item) => item.id)).toEqual([
      'itm_root_pdf',
      'itm_q4',
    ]);
    await view.unmount();
    queryClient.clear();
  });

  it('reads offline Drive items from cacheStore even when TanStack Query is offline (networkMode: always)', async () => {
    await upsertDriveItemsFromListing(cacheStore, [
      makeFile('itm_offline_1', 'BoardingPass.pdf', 88_000),
    ]);
    onlineManager.setOnline(false);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onConfirm = jest.fn();

    const view = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light" initialSurface="inset">
          <QueryClientProvider client={queryClient}>
            <DriveFilePickerSheet
              visible
              apiClient={null}
              cacheStore={cacheStore}
              isOffline
              onConfirm={onConfirm}
              onDismiss={() => undefined}
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(await screen.findByText('BoardingPass.pdf')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('drive-file-picker-item-itm_offline_1'));
    await fireEvent.press(screen.getByTestId('drive-file-picker-confirm'));
    expect(onConfirm.mock.calls[0]![0].map((item: Item) => item.id)).toEqual(['itm_offline_1']);
    await view.unmount();
    queryClient.clear();
  });
});
