import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '@/auth/capabilities';
import { openCacheDatabase } from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { runDriveBackgroundPrefetch } from '@/sync/drive-background-prefetch';
import { ThemeProvider } from '@/theme';

import { DriveScreen } from './DriveScreen';
import type { DriveItem } from './drive-logic';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

describe('Unvisited Drive folders offline instant-open & quiet refresh (#1327)', () => {
  let tempDir: string;

  beforeEach(async () => {
    onlineManager.setOnline(true);
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-drive-offline-open-'));
  });

  afterEach(async () => {
    onlineManager.setOnline(true);
    await rm(tempDir, { recursive: true, force: true });
  });

  it('opens an unvisited nested Drive folder, Recent, and Starred from cache.db while offline with zero network calls', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const treeItems: DriveItem[] = [
        {
          id: 'fld_projects',
          kind: 'folder',
          name: 'Projects',
          path: 'Projects',
          hidden: false,
          starred: false,
          size_bytes: 0,
        },
        {
          id: 'fld_2026',
          parent_id: 'fld_projects',
          kind: 'folder',
          name: '2026',
          path: 'Projects/2026',
          hidden: false,
          starred: false,
          size_bytes: 0,
        },
        {
          id: 'fil_roadmap',
          parent_id: 'fld_2026',
          kind: 'file',
          name: 'Q4-Roadmap.pdf',
          path: 'Projects/2026/Q4-Roadmap.pdf',
          hidden: false,
          starred: true,
          size_bytes: 2048,
          modified_at: '2026-12-20T09:00:00Z',
        },
        {
          id: 'fil_notes',
          parent_id: 'fld_2026',
          kind: 'file',
          name: 'DesignNotes.md',
          path: 'Projects/2026/DesignNotes.md',
          hidden: false,
          starred: false,
          size_bytes: 1024,
          modified_at: '2026-12-19T09:00:00Z',
        },
      ];

      const bgApiClient = {
        GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
          const q = opts?.params?.query ?? {};
          if (url === '/api/v1/drive/items' && q.recursive === true) {
            return {
              response: new Response(null, {
                status: 200,
                headers: { 'X-Outpost-Latest-Seq': '10' },
              }),
              data: { items: treeItems, breadcrumbs: [], has_more: false, next_cursor: null },
            };
          }
          if (url === '/api/v1/sync/changes') {
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], latest_seq: 10, has_more: false },
            };
          }
          if (url === '/api/v1/drive/items' && q.view === 'recent') {
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [treeItems[2]!], breadcrumbs: [], has_more: false, next_cursor: null },
            };
          }
          if (url === '/api/v1/drive/items' && q.view === 'starred') {
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [treeItems[2]!], breadcrumbs: [], has_more: false, next_cursor: null },
            };
          }
          if (url === '/api/v1/drive/tags') {
            return { response: new Response(null, { status: 200 }), data: { items: [] } };
          }
          throw new Error(`Unexpected background GET ${url}`);
        }),
      } as unknown as OutpostApiClient;

      // 1. Background refresh warms cache.db headlessly (DriveScreen never mounted).
      const prefetchRes = await runDriveBackgroundPrefetch({
        apiClient: bgApiClient,
        cacheStore,
        capabilities: [MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST],
        budget: 'full',
      });
      expect(prefetchRes.treeComplete).toBe(true);
      expect(prefetchRes.failedSteps).toEqual([]);

      // 2. Open DriveScreen offline on root with a fresh empty QueryClient — zero network calls.
      const offlineApiClient = {
        GET: jest.fn(async (url: string) => {
          throw new Error(`Network must not be called while offline: ${url}`);
        }),
      } as unknown as OutpostApiClient;

      const rootQC = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      const rootView = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={rootQC}>
              <DriveScreen
                apiClient={offlineApiClient}
                cacheStore={cacheStore}
                isOffline
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      try {
        await waitFor(() => {
          expect(screen.getByText('Projects')).toBeTruthy();
          expect(screen.getByText('1 item')).toBeTruthy();
        });

        // Navigate into unvisited Projects -> 2026 while offline!
        await fireEvent.press(screen.getByText('Projects'));
        await waitFor(() => {
          expect(screen.getByText('2026')).toBeTruthy();
          expect(screen.getByText('2 items')).toBeTruthy();
        });

        await fireEvent.press(screen.getByText('2026'));
        await waitFor(() => {
          expect(screen.getByText('DesignNotes.md')).toBeTruthy();
          expect(screen.getByText('Q4-Roadmap.pdf')).toBeTruthy();
        });

        // Open Recent and Starred from drawer while offline!
        await fireEvent.press(screen.getByTestId('drive-drawer-toggle'));
        await fireEvent.press(screen.getByTestId('drive-drawer-view-recent'));
        await waitFor(() => {
          expect(screen.getByText('Q4-Roadmap.pdf')).toBeTruthy();
        });

        await fireEvent.press(screen.getByTestId('drive-drawer-toggle'));
        await fireEvent.press(screen.getByTestId('drive-drawer-view-starred'));
        await waitFor(() => {
          expect(screen.getByText('Q4-Roadmap.pdf')).toBeTruthy();
        });

        expect(offlineApiClient.GET).not.toHaveBeenCalled();
      } finally {
        await rootView.unmount();
        rootQC.clear();
      }

      // 3. Direct deep-link into unvisited nested folder `fld_2026` offline renders items + folder title.
      const nestedQC = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      const nestedView = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={nestedQC}>
              <DriveScreen
                apiClient={offlineApiClient}
                cacheStore={cacheStore}
                isOffline
                routeFolderId="fld_2026"
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );
      try {
        await waitFor(() => {
          expect(screen.getByText('Q4-Roadmap.pdf')).toBeTruthy();
          expect(screen.getByText('DesignNotes.md')).toBeTruthy();
        });
        expect(screen.getByTestId('drive-path-button')).toBeTruthy();
        expect(offlineApiClient.GET).not.toHaveBeenCalled();
      } finally {
        await nestedView.unmount();
        nestedQC.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });

  it('renders cached directory listings immediately on online open while refreshing quietly behind the screen, and refreshes on reconnect after a network error', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      const cachedItem: DriveItem = {
        id: 'fil_cached_v1',
        parent_id: 'fld_docs',
        kind: 'file',
        name: 'CachedDraft.md',
        path: 'Docs/CachedDraft.md',
        hidden: false,
        starred: false,
        size_bytes: 512,
        modified_at: '2026-12-19T09:00:00Z',
      };
      const docsFolder: DriveItem = {
        id: 'fld_docs',
        kind: 'folder',
        name: 'Docs',
        path: 'Docs',
        hidden: false,
        starred: false,
        size_bytes: 0,
      };
      const bgApi = {
        GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
          const q = opts?.params?.query ?? {};
          if (url === '/api/v1/drive/items' && q.recursive === true) {
            return {
              response: new Response(null, { status: 200, headers: { 'X-Outpost-Latest-Seq': '5' } }),
              data: { items: [docsFolder, cachedItem], breadcrumbs: [], has_more: false, next_cursor: null },
            };
          }
          if (url === '/api/v1/sync/changes') {
            return { response: new Response(null, { status: 200 }), data: { items: [], latest_seq: 5, has_more: false } };
          }
          return { response: new Response(null, { status: 200 }), data: { items: [], breadcrumbs: [], has_more: false, next_cursor: null } };
        }),
      } as unknown as OutpostApiClient;

      await runDriveBackgroundPrefetch({
        apiClient: bgApi,
        cacheStore,
        capabilities: [MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST],
      });

      // 1. Online open with a held live request: cached item renders IMMEDIATELY while live fetch is pending.
      let releaseLiveListing!: () => void;
      const liveGate = new Promise<void>((resolve) => {
        releaseLiveListing = resolve;
      });
      const freshItem: DriveItem = {
        id: 'fil_fresh_v2',
        parent_id: 'fld_docs',
        kind: 'file',
        name: 'FreshFromServer.md',
        path: 'Docs/FreshFromServer.md',
        hidden: false,
        starred: false,
        size_bytes: 1024,
        modified_at: '2026-12-20T12:00:00Z',
      };

      const onlineApi = {
        GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
          const q = opts?.params?.query ?? {};
          if (url === '/api/v1/drive/items' && q.parent_id === 'fld_docs') {
            await liveGate;
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [cachedItem, freshItem],
                breadcrumbs: [{ id: 'fld_docs', name: 'Docs', path: 'Docs' }],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (url === '/api/v1/me/preferences') {
            return {
              response: new Response(null, { status: 200 }),
              data: { etag: '"p1"', drive_layout: 'list', drive_root_layout: 'default', show_hidden_files: false },
            };
          }
          if (url === '/api/v1/me/capabilities') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                capabilities: [MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST],
                features: { share_links: true },
                limits: { share_max_lifetime_hours: 720 },
              },
            };
          }
          return { response: new Response(null, { status: 200 }), data: { items: [], breadcrumbs: [], has_more: false, next_cursor: null } };
        }),
      } as unknown as OutpostApiClient;

      const onlineQC = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      const onlineView = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={onlineQC}>
              <DriveScreen
                apiClient={onlineApi}
                cacheStore={cacheStore}
                isOffline={false}
                routeFolderId="fld_docs"
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      try {
        // Cached item is visible BEFORE the live listing request resolves!
        await waitFor(() => {
          expect(screen.getByText('CachedDraft.md')).toBeTruthy();
        });
        expect(screen.queryByText('FreshFromServer.md')).toBeNull();
        expect(screen.queryByTestId('drive-loading')).toBeNull();

        // Release live fetch: fresh server item swaps in quietly behind the screen.
        releaseLiveListing();
        await waitFor(() => {
          expect(screen.getByText('FreshFromServer.md')).toBeTruthy();
        });
      } finally {
        await onlineView.unmount();
        onlineQC.clear();
      }

      // 2. Network error falls back cleanly to cache.db and auto-refreshes when reconnected.
      let networkOnline = false;
      const flakyApi = {
        GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
          if (!networkOnline) {
            throw new TypeError('Network request failed');
          }
          const q = opts?.params?.query ?? {};
          if (url === '/api/v1/drive/items' && q.parent_id === 'fld_docs') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    ...freshItem,
                    id: 'fil_reconnected',
                    name: 'ReconnectedFile.md',
                    path: 'Docs/ReconnectedFile.md',
                  },
                ],
                breadcrumbs: [{ id: 'fld_docs', name: 'Docs', path: 'Docs' }],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (url === '/api/v1/me/capabilities') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                capabilities: [MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST],
                features: { share_links: true },
                limits: { share_max_lifetime_hours: 720 },
              },
            };
          }
          return { response: new Response(null, { status: 200 }), data: { items: [], breadcrumbs: [], has_more: false, next_cursor: null } };
        }),
      } as unknown as OutpostApiClient;

      const reconnectQC = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      const reconnectView = await render(
        <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
          <ThemeProvider initialMode="light">
            <QueryClientProvider client={reconnectQC}>
              <DriveScreen
                apiClient={flakyApi}
                cacheStore={cacheStore}
                isOffline={false}
                routeFolderId="fld_docs"
              />
            </QueryClientProvider>
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      try {
        await waitFor(() => {
          expect(screen.getByText('CachedDraft.md')).toBeTruthy();
        });
        expect(screen.queryByTestId('drive-error')).toBeNull();

        networkOnline = true;
        await act(async () => {
          onlineManager.setOnline(false);
          onlineManager.setOnline(true);
        });

        await waitFor(() => {
          expect(screen.getByText('ReconnectedFile.md')).toBeTruthy();
        });
      } finally {
        await reconnectView.unmount();
        reconnectQC.clear();
      }
    } finally {
      await cacheStore.close();
    }
  });
});
