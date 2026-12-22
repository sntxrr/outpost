import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient, type components } from '@outpost/api-client';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { CoreRuntimeContextValue } from '@/core';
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

let mockCoreRuntimeOverride: CoreRuntimeContextValue | null = null;
jest.mock('@/core/root-providers', () => {
  const actual = jest.requireActual<typeof import('@/core/root-providers')>('@/core/root-providers');
  return new Proxy(actual, {
    get(target, prop, receiver) {
      if (prop === 'useOptionalCoreRuntime') {
        return () => mockCoreRuntimeOverride ?? target.useOptionalCoreRuntime();
      }
      return Reflect.get(target, prop, receiver);
    },
  });
});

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

function createFakeDriveClient(options?: {
  readonly failCreateFolderMessage?: string;
  readonly holdCreateFolder?: () => Promise<void>;
}) {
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
  const foldersByParent = new Map<string, Item[]>([
    ['root', root],
    ['fld_projects', projects],
    ['fld_invoices', invoices],
  ]);
  const createdRequests: { name: string; parent_id?: string }[] = [];
  let createdSeq = 0;

  const fakeFetch: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : null;
    const url = new URL(req ? req.url : String(input));
    const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && url.pathname === '/api/v1/drive/items') {
      const parentId = url.searchParams.get('parent_id');
      const foldersOnly = url.searchParams.get('folders_only') === 'true';
      let items = [...(foldersByParent.get(parentId ?? 'root') ?? [])];
      if (foldersOnly) {
        items = items.filter((item) => item.kind === 'folder');
      }
      return new Response(
        JSON.stringify({ items, has_more: false, next_cursor: null, breadcrumbs: [] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (method === 'POST' && url.pathname === '/api/v1/drive/items/folders') {
      const rawBody = req ? await req.text() : typeof init?.body === 'string' ? init.body : '{}';
      const body = JSON.parse(rawBody || '{}') as { name: string; parent_id?: string };
      createdRequests.push(body);
      if (options?.holdCreateFolder) {
        await options.holdCreateFolder();
      }
      if (options?.failCreateFolderMessage) {
        return new Response(
          JSON.stringify({ detail: options.failCreateFolderMessage }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        );
      }
      createdSeq += 1;
      const id = `fld_created_${createdSeq}`;
      const created = makeFolder(id, body.name, body.parent_id);
      const bucketKey = body.parent_id ?? 'root';
      const bucket = foldersByParent.get(bucketKey) ?? [];
      bucket.push(created);
      foldersByParent.set(bucketKey, bucket);
      foldersByParent.set(id, []);
      return new Response(JSON.stringify(created), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ title: 'Not found' }), { status: 404 });
  };

  return {
    apiClient: createOutpostClient({ baseUrl: 'https://outpost.example.test', fetch: fakeFetch }),
    createdRequests,
  };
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
    const { apiClient } = createFakeDriveClient();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onConfirm = jest.fn();

    const first = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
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
        <ThemeProvider initialMode="light">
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
    const { apiClient } = createFakeDriveClient();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onConfirm = jest.fn();

    const view = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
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
        <ThemeProvider initialMode="light">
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

  it('creates a new folder inline inside DriveFolderPickerSheet, validates name, auto-navigates into it, and invalidates folder queries', async () => {
    const { apiClient, createdRequests } = createFakeDriveClient();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onConfirm = jest.fn();

    const view = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <QueryClientProvider client={queryClient}>
            <DriveFolderPickerSheet
              visible
              title="Save receipt.pdf to Drive"
              confirmLabel="Save"
              apiClient={apiClient}
              cacheStore={cacheStore}
              rememberLastDestination
              memoryKey="mail-save-to-drive"
              onConfirm={onConfirm}
              onDismiss={() => undefined}
              testID="mail-save-to-drive-picker"
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    // Navigate into Projects, then open inline New folder.
    await fireEvent.press(await screen.findByTestId('mail-save-to-drive-picker-folder-fld_projects'));
    expect(screen.getByTestId('mail-save-to-drive-picker-current').props.children).toBe('Projects');

    await fireEvent.press(screen.getByTestId('mail-save-to-drive-picker-new-folder-button'));
    expect(screen.getByTestId('mail-save-to-drive-picker-new-folder-form')).toBeTruthy();

    // Invalid name shows validation error and never posts.
    await fireEvent.changeText(screen.getByTestId('mail-save-to-drive-picker-new-folder-input'), 'Bad/Name');
    await fireEvent.press(screen.getByTestId('mail-save-to-drive-picker-new-folder-submit'));
    expect(screen.getByTestId('mail-save-to-drive-picker-new-folder-error')).toHaveTextContent('Names can’t contain / or \\.');
    expect(createdRequests).toHaveLength(0);

    // Valid name creates the folder under Projects, closes the form, and navigates into it.
    await fireEvent.changeText(screen.getByTestId('mail-save-to-drive-picker-new-folder-input'), '  Q1 Receipts  ');
    await fireEvent.press(screen.getByTestId('mail-save-to-drive-picker-new-folder-submit'));

    await waitFor(() =>
      expect(screen.getByTestId('mail-save-to-drive-picker-current').props.children).toBe('Q1 Receipts'),
    );
    expect(createdRequests).toEqual([{ name: 'Q1 Receipts', parent_id: 'fld_projects' }]);
    expect(screen.queryByTestId('mail-save-to-drive-picker-new-folder-form')).toBeNull();

    // Navigating back up shows the newly created folder in Projects because folder queries were invalidated.
    await fireEvent.press(screen.getByTestId('mail-save-to-drive-picker-up'));
    expect(await screen.findByTestId('mail-save-to-drive-picker-folder-fld_created_1')).toBeTruthy();

    // Re-entering and confirming returns the new folder ID.
    await fireEvent.press(screen.getByTestId('mail-save-to-drive-picker-folder-fld_created_1'));
    await fireEvent.press(screen.getByTestId('mail-save-to-drive-picker-confirm'));
    expect(onConfirm).toHaveBeenCalledWith('fld_created_1');

    await view.unmount();
    queryClient.clear();
  });

  it('handles offline state and server errors cleanly for inline New folder in DriveFolderPickerSheet', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // Offline / null client disables New folder cleanly.
    const offlineView = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <QueryClientProvider client={queryClient}>
            <DriveFolderPickerSheet
              visible
              title="Move item"
              confirmLabel="Move"
              apiClient={null}
              onConfirm={() => undefined}
              onDismiss={() => undefined}
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.getByTestId('drive-folder-picker-new-folder-button').props.accessibilityState?.disabled).toBe(true);
    await offlineView.unmount();

    // Server error surfaces inline and keeps the user in the current folder.
    const { apiClient } = createFakeDriveClient({
      failCreateFolderMessage: 'A folder with this name already exists.',
    });
    const errorView = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <QueryClientProvider client={queryClient}>
            <DriveFolderPickerSheet
              visible
              title="Move item"
              confirmLabel="Move"
              apiClient={apiClient}
              onConfirm={() => undefined}
              onDismiss={() => undefined}
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await fireEvent.press(screen.getByTestId('drive-folder-picker-new-folder-button'));
    await fireEvent.changeText(screen.getByTestId('drive-folder-picker-new-folder-input'), 'Projects');
    await fireEvent.press(screen.getByTestId('drive-folder-picker-new-folder-submit'));

    expect(await screen.findByTestId('drive-folder-picker-new-folder-error')).toHaveTextContent(
      'A folder with this name already exists.',
    );
    expect(screen.getByTestId('drive-folder-picker-current').props.children).toBe('All files');

    await errorView.unmount();
    queryClient.clear();
  });

  it('disables Up and folder navigation while creating a folder and disables New folder when reachability is offline', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // 1. Live apiClient + reachability 'offline' disables New folder cleanly.
    const { apiClient: liveClient } = createFakeDriveClient();
    mockCoreRuntimeOverride = {
      reachability: { status: 'offline' },
    } as unknown as CoreRuntimeContextValue;
    try {
      const offlineReachView = await render(
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={queryClient}>
              <DriveFolderPickerSheet
                visible
                title="Save to Drive"
                confirmLabel="Save"
                apiClient={liveClient}
                onConfirm={() => undefined}
                onDismiss={() => undefined}
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );
      expect(
        screen.getByTestId('drive-folder-picker-new-folder-button').props.accessibilityState?.disabled,
      ).toBe(true);
      await offlineReachView.unmount();
    } finally {
      mockCoreRuntimeOverride = null;
    }

    // 2. While folder creation is in flight, Up button and folder rows are disabled so trail cannot drift.
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const { apiClient: heldClient } = createFakeDriveClient({
      holdCreateFolder: () => createGate,
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <QueryClientProvider client={queryClient}>
            <DriveFolderPickerSheet
              visible
              title="Move item"
              confirmLabel="Move"
              apiClient={heldClient}
              onConfirm={() => undefined}
              onDismiss={() => undefined}
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await fireEvent.press(await screen.findByTestId('drive-folder-picker-folder-fld_projects'));
    expect(await screen.findByTestId('drive-folder-picker-folder-fld_invoices')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('drive-folder-picker-new-folder-button'));
    await fireEvent.changeText(screen.getByTestId('drive-folder-picker-new-folder-input'), 'Archive');
    fireEvent.press(screen.getByTestId('drive-folder-picker-new-folder-submit'));

    await waitFor(() =>
      expect(screen.getByTestId('drive-folder-picker-up').props.accessibilityState?.disabled).toBe(true),
    );
    expect(
      screen.getByTestId('drive-folder-picker-folder-fld_invoices').props.accessibilityState?.disabled,
    ).toBe(true);

    // Tapping Up while creating must not navigate away from Projects.
    await fireEvent.press(screen.getByTestId('drive-folder-picker-up'));
    expect(screen.getByTestId('drive-folder-picker-current').props.children).toBe('Projects');

    releaseCreate();
    await waitFor(() =>
      expect(screen.getByTestId('drive-folder-picker-current').props.children).toBe('Archive'),
    );

    await view.unmount();
    queryClient.clear();
  });

  it('filters files via SingleLineSearchInput in DriveFilePickerSheet without lineHeight/vertical-padding drift', async () => {
    const { apiClient } = createFakeDriveClient();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const view = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <QueryClientProvider client={queryClient}>
            <DriveFilePickerSheet
              visible
              apiClient={apiClient}
              cacheStore={cacheStore}
              onConfirm={() => undefined}
              onDismiss={() => undefined}
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(await screen.findByText('Receipt.pdf')).toBeTruthy();
    const searchInput = screen.getByTestId('drive-file-picker-search');
    expect(searchInput.props.multiline).toBe(false);
    // SingleLineSearchInput strips lineHeight and vertical padding so placeholder & text stay vertically aligned.
    const flattened = Object.assign(
      {},
      ...(Array.isArray(searchInput.props.style) ? searchInput.props.style.flat().filter(Boolean) : [searchInput.props.style]),
    ) as Record<string, unknown>;
    expect(flattened.lineHeight).toBeUndefined();
    expect(flattened.paddingTop).toBe(0);
    expect(flattened.paddingBottom).toBe(0);

    await fireEvent.changeText(searchInput, 'Receipt');
    expect(screen.getByText('Receipt.pdf')).toBeTruthy();
    expect(screen.queryByText('Projects')).toBeNull();

    await fireEvent.press(screen.getByTestId('drive-file-picker-clear-search'));
    expect(screen.getByText('Projects')).toBeTruthy();

    await view.unmount();
    queryClient.clear();
  });
});
