import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient, type components } from '@outpost/api-client';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import * as GestureHandler from 'react-native-gesture-handler';
import React from 'react';
import { Alert, Dimensions, Platform, StyleSheet, Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '@/auth/capabilities';
import {
  MobileRuntimeProvider,
  type MobileRuntimeContextValue,
} from '@/core';

import {
  DRIVE_PENDING_ACTIONS,
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerDriveReplayRules,
  type PendingChangesEngine,
} from '@/queue';
import {
  createDurableAvailableOfflineStore,
  openCacheDatabase,
  openDurableDatabase,
  searchDriveOffline,
  type CacheStore,
  type DurableStore,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { ToastHost, resetToastStore } from '@/surfaces';
import { ThemeProvider, type SurfaceStyle } from '@/theme';

import { DriveJobsBanner } from './DriveJobsBanner';
import {
  DRIVE_IOS_MODAL_DISMISS_HANDOFF_MS,
  DriveScreen,
  type DriveScreenProps,
} from './DriveScreen';
import { registerDriveExtensions, resetDriveExtensions } from './drive-extensions';
import { formatDriveDate } from './drive-logic';
import { createDriveAvailableOfflineController } from './drive-offline';
import { registerDrivePreviewRenderer, resetDrivePreviewRenderers } from './preview-host';
import { DrivePreviewEnvProvider } from './previews/preview-env';
import { createFakeEnv } from './previews/preview-test-utils';

const mockSharing = {
  isAvailableAsync: jest.fn(async () => true),
  shareAsync: jest.fn(async () => undefined),
};
jest.mock('expo-sharing', () => ({
  isAvailableAsync: (...args: unknown[]) => (mockSharing.isAvailableAsync as (...a: unknown[]) => unknown)(...args),
  shareAsync: (...args: unknown[]) => (mockSharing.shareAsync as (...a: unknown[]) => unknown)(...args),
}));

type Item = components['schemas']['Item'];
type S3Job = components['schemas']['S3JobActivity'];

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: unknown;
}

const NOW = '2026-12-18T10:00:00Z';

function file(id: string, name: string, extra: Partial<Item> = {}): Item {
  return { id, kind: 'file', name, path: name, hidden: false, starred: false, size_bytes: 2048, modified_at: NOW, ...extra };
}

function folder(id: string, name: string, extra: Partial<Item> = {}): Item {
  return { id, kind: 'folder', name, path: name, hidden: false, starred: false, size_bytes: 0, item_count: 2, has_subfolders: false, ...extra };
}

interface FakeDriveOptions {
  readonly rootLayout?: 'default' | 'list' | 'grid';
  readonly trashImpactShares?: number;
  /** `POST /drive/trash` answers `202` with this job instead of `204`. */
  readonly trashJobId?: string;
}

function createFakeDriveServer(options: FakeDriveOptions = {}) {
  const requests: RecordedRequest[] = [];
  const root: Item[] = [
    folder('fld_projects', 'Projects', { has_subfolders: true }),
    file('itm_report', 'Report.pdf', { size_bytes: 1_200_000, tags: ['work'], explicit_tags: ['work'] }),
    file('itm_notes', 'notes.md', { starred: true }),
  ];
  const projects: Item[] = [
    folder('fld_archive', 'Archive', { parent_id: 'fld_projects', path: 'Projects/Archive' }),
    file('itm_plan', 'Plan.docx', { parent_id: 'fld_projects', path: 'Projects/Plan.docx', tags: ['work'] }),
  ];
  const state = {
    prefs: {
      etag: '"prefs-1"',
      drive_layout: 'list',
      drive_root_layout: options.rootLayout ?? 'default',
      show_hidden_files: false,
    } as Record<string, unknown>,
    folderLayouts: new Map<string, 'list' | 'grid'>(),
    trashed: new Set<string>(),
    jobs: [] as S3Job[],
    trashItems: [
      { id: 'itm_old', kind: 'file' as const, original_path: 'Old draft.txt', size_bytes: 10, expires_at: '2027-01-17T00:00:00Z' },
    ],
  };

  const json = (payload: unknown, status = 200): Response =>
    ({
      ok: status >= 200 && status < 300,
      status,
      statusText: String(status),
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => payload,
      text: async () => (payload === undefined ? '' : JSON.stringify(payload)),
    }) as unknown as Response;
  const empty = (status = 204) => json(undefined, status);

  const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const raw = method === 'GET' || method === 'DELETE' ? '' : await request.text();
    const body = raw ? JSON.parse(raw) : undefined;
    const p = url.pathname;
    requests.push({ method, path: p, query: url.searchParams, body });

    if (p === '/api/v1/me/preferences' && method === 'GET') return json(state.prefs);
    if (p === '/api/v1/me/preferences' && method === 'PATCH') {
      state.prefs = { ...state.prefs, ...(body as object), etag: '"prefs-2"' };
      return json(state.prefs);
    }
    if (p === '/api/v1/drive/items' && method === 'GET') {
      const parent = url.searchParams.get('parent_id');
      const view = url.searchParams.get('view');
      const foldersOnly = url.searchParams.get('folders_only') === 'true';
      let items = parent === 'fld_projects' ? projects : parent ? [] : root;
      if (view === 'starred') items = [...root, ...projects].filter((entry) => entry.starred);
      if (view === 'recent') items = [...root, ...projects].filter((entry) => entry.kind === 'file');
      items = items.filter((entry) => !state.trashed.has(entry.id));
      if (foldersOnly) items = items.filter((entry) => entry.kind === 'folder');
      if (url.searchParams.get('sort') === 'size' && url.searchParams.get('order') === 'desc') {
        items = [...items].sort((a, b) => b.size_bytes - a.size_bytes);
      }
      return json({
        items,
        has_more: false,
        next_cursor: null,
        breadcrumbs: parent === 'fld_projects' ? [{ id: 'fld_projects', name: 'Projects', hidden: false }] : [],
        ...(parent && state.folderLayouts.has(parent) ? { folder_layout: state.folderLayouts.get(parent) } : {}),
      });
    }
    const itemMatch = p.match(/^\/api\/v1\/drive\/items\/([^/]+)$/);
    if (itemMatch && method === 'GET') {
      const found = [...root, ...projects].find((entry) => entry.id === itemMatch[1]);
      return found ? json(found) : json({ title: 'Not found' }, 404);
    }
    if (itemMatch && method === 'PATCH') {
      const found = [...root, ...projects].find((entry) => entry.id === itemMatch[1])!;
      found.name = (body as { name: string }).name;
      return json(found);
    }
    const layoutMatch = p.match(/^\/api\/v1\/drive\/items\/([^/]+)\/layout$/);
    if (layoutMatch && method === 'PUT') {
      state.folderLayouts.set(layoutMatch[1]!, (body as { layout: 'list' | 'grid' }).layout);
      return empty();
    }
    if (p === '/api/v1/drive/items/stars' && method === 'PUT') {
      const { item_ids, starred } = body as { item_ids: string[]; starred: boolean };
      for (const entry of [...root, ...projects]) if (item_ids.includes(entry.id)) entry.starred = starred;
      return empty();
    }
    if (p === '/api/v1/drive/items/transfer' && method === 'POST') return json({ items: [] });
    if (p === '/api/v1/drive/items/folders' && method === 'POST') {
      const { name, parent_id } = body as { name: string; parent_id?: string };
      const created = folder(`fld_${name.toLowerCase()}`, name, parent_id ? { parent_id, path: `Projects/${name}` } : {});
      (parent_id === 'fld_projects' ? projects : root).push(created);
      return json(created, 201);
    }
    if (p === '/api/v1/drive/search' && method === 'GET') {
      // Search sorts by name or size here; the screen finishes the exact order.
      const tag = url.searchParams.get('tag');
      let hits = [...root, ...projects].filter((entry) => !tag || (entry.tags ?? []).includes(tag));
      hits = [...hits].sort((a, b) =>
        url.searchParams.get('sort') === 'size' ? b.size_bytes - a.size_bytes : a.name.localeCompare(b.name),
      );
      return json({ items: hits.map((entry) => ({ ...entry, score: 1 })), has_more: false, next_cursor: null });
    }
    if (p === '/api/v1/drive/items/tags' && method === 'POST') return json({ updated: 1 });
    if (p === '/api/v1/drive/tags') return json({ items: [{ path: 'work', count: 1 }], has_more: false, next_cursor: null });
    if (p === '/api/v1/drive/trash/impact' && method === 'POST') {
      const shares = options.trashImpactShares ?? 0;
      return json({ active_share_count: shares, affected_item_count: shares > 0 ? 1 : 0 });
    }
    if (p === '/api/v1/drive/trash' && method === 'POST') {
      if (options.trashJobId) {
        state.jobs = [{ id: options.trashJobId, operation: 'trash', status: 'running', attempts: 1, name: 'Report.pdf', progress: { completed: 0, total: 1 } }];
        return json({ job_id: options.trashJobId }, 202);
      }
      for (const id of (body as { item_ids: string[] }).item_ids) state.trashed.add(id);
      return empty();
    }
    if (p === '/api/v1/drive/trash' && method === 'GET') {
      return json({ items: state.trashItems, has_more: false, next_cursor: null, retention_days: 30 });
    }
    if (p === '/api/v1/drive/trash' && method === 'DELETE') {
      state.trashItems = [];
      return empty();
    }
    const restoreMatch = p.match(/^\/api\/v1\/drive\/trash\/([^/]+)\/restore$/);
    if (restoreMatch && method === 'POST') {
      state.trashed.delete(restoreMatch[1]!);
      state.trashItems = state.trashItems.filter((entry) => entry.id !== restoreMatch[1]);
      return json({ item: root[1], path: 'Report.pdf' });
    }
    if (p === '/api/v1/drive/jobs' && method === 'GET') return json({ jobs: state.jobs });
    const retryMatch = p.match(/^\/api\/v1\/drive\/jobs\/([^/]+)\/retry$/);
    if (retryMatch && method === 'POST') {
      state.jobs = state.jobs.map((job) => (job.id === retryMatch[1] ? { ...job, status: 'succeeded', progress: { completed: 1, total: 1 } } : job));
      return json({ job_id: retryMatch[1] }, 202);
    }
    if (p === '/api/v1/shares' && method === 'GET') {
      const itemId = url.searchParams.get('item_id');
      const links = [
        {
          id: 'shr_1',
          item_id: 'itm_report',
          item_kind: 'file',
          item_name: 'Report.pdf',
          item_path: 'Report.pdf',
          label: 'Client review',
          status: 'active',
          permission: 'read',
          password_protected: false,
          can_copy: true,
          created_at: NOW,
          updated_at: NOW,
          view_count: 4,
          download_count: 0,
        },
      ].filter((link) => !itemId || link.item_id === itemId);
      return json({ items: links, has_more: false, next_cursor: null });
    }
    return json({ title: `Not found: ${method} ${p}` }, 404);
  };

    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      fetch: fakeFetch,
      auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
    });
    return { apiClient, fakeFetch, requests, state };
}

function mockViewport(width: number, height: number) {
  jest.spyOn(Dimensions, 'get').mockReturnValue({ width, height, scale: 2, fontScale: 1 });
  return { frame: { x: 0, y: 0, width, height }, insets: { top: 20, right: 0, bottom: 20, left: 0 } };
}

interface MockPanGesture {
  readonly handlers: {
    readonly onBegin?: (event: Record<string, unknown>) => void;
    readonly onStart?: (event: Record<string, unknown>) => void;
    readonly onUpdate?: (event: Record<string, unknown>) => void;
    readonly onEnd?: (event: Record<string, unknown>, success: boolean) => void;
    readonly onFinalize?: (event: Record<string, unknown>, success: boolean) => void;
  };
}

async function fullSwipe(panTestId: string, translationX: number) {
  const mod = GestureHandler as unknown as { __getMockGestureByTestId: (id: string) => MockPanGesture | undefined };
  const gesture = mod.__getMockGestureByTestId(panTestId);
  if (!gesture) throw new Error(`No pan gesture ${panTestId}`);
  await act(async () => {
    const start = { x: 160, y: 20, absoluteX: 160, absoluteY: 200, translationX: 0, translationY: 0, velocityX: 0, velocityY: 0 };
    gesture.handlers.onBegin?.(start);
    gesture.handlers.onStart?.(start);
    const end = { ...start, x: 160 + translationX, absoluteX: 160 + translationX, translationX, velocityX: translationX > 0 ? 900 : -900 };
    gesture.handlers.onUpdate?.(end);
    gesture.handlers.onEnd?.(end, true);
    gesture.handlers.onFinalize?.(end, true);
  });
}

describe('DriveScreen (live Drive browser)', () => {
  let tempDir: string;
  let cacheStore: CacheStore;
  let durableStore: DurableStore;
  let queryClient: QueryClient;

  beforeEach(async () => {
    jest.clearAllMocks();
    resetToastStore();
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-drive-screen-'));
    const driver = createNodeSqliteDriver();
    cacheStore = (await openCacheDatabase({ dbPath: path.join(tempDir, 'cache.db'), driver })).store;
    durableStore = await openDurableDatabase({ dbPath: path.join(tempDir, 'durable.db'), driver });
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    resetToastStore();
    queryClient.clear();
    onlineManager.setOnline(true);
    resetDriveExtensions();
    resetDrivePreviewRenderers();
    await cacheStore.close();
    await durableStore.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  async function createTestQueueEngine(
    fetchOverride?: typeof fetch,
  ): Promise<PendingChangesEngine> {
    const registry = createPendingChangesRegistry();
    registerDriveReplayRules(registry, { durableStore });
    let now = 1_700_000_000_000;
    const engine = createPendingChangesEngine({
      instanceUrl: 'https://outpost.example.test',
      durableStore,
      cacheStore,
      registry,
      authSession: {
        state: {
          status: 'signed_in',
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_drive_screen',
          userId: 'usr_1',
          protocolStatus: 'compatible',
          capabilities: [],
        },
        getAccessToken: async () => 'test-token',
        refreshSession: async () => ({
          status: 'ok',
          accessToken: 'test-token',
          accessExpiresAt: '2026-12-20T10:00:00.000Z',
        }),
        signOut: async () => undefined,
      },
      clock: {
        now: () => {
          now += 1;
          return now;
        },
        nowIso: () => new Date(now).toISOString(),
        setTimeout: () => ({ id: 1 }) as unknown as ReturnType<typeof setTimeout>,
        clearTimeout: () => undefined,
      },
      fetchImpl: fetchOverride ?? (async () => new Response(null, { status: 503 })),
    });
    await engine.start();
    return engine;
  }

  async function renderDrive(
    props: DriveScreenProps,
    viewport: { width: number; height: number; surface?: SurfaceStyle } = { width: 390, height: 844 },
    previewEnv = createFakeEnv().env,
    mobileRuntime: MobileRuntimeContextValue | null = null,
  ) {
    const metrics = mockViewport(viewport.width, viewport.height);
    const controller = createDriveAvailableOfflineController(createDurableAvailableOfflineStore({ durableStore }));
    const inner = (
      <DrivePreviewEnvProvider value={previewEnv}>
        <DriveScreen cacheStore={cacheStore} availableOffline={controller} jobPollIntervalMs={10} {...props} />
        <ToastHost />
      </DrivePreviewEnvProvider>
    );
    const view = await render(
      <SafeAreaProvider initialMetrics={metrics}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialMode="light">
            {mobileRuntime ? (
              <MobileRuntimeProvider value={mobileRuntime}>{inner}</MobileRuntimeProvider>
            ) : (
              inner
            )}
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );
    return { view, controller };
  }

  it('opens at All files, indexes rows for offline search, browses into a folder with back arrow and path sheet', async () => {
    const server = createFakeDriveServer();
    const { view } = await renderDrive({ apiClient: server.apiClient });

    expect(await screen.findByText('Report.pdf')).toBeTruthy();
    expect(screen.getByTestId('drive-view-title')).toHaveTextContent('All files');
    const firstListing = server.requests.find((r) => r.path === '/api/v1/drive/items' && !r.query.get('folders_only'));
    expect(firstListing?.query.get('parent_id')).toBeNull();
    expect(firstListing?.query.get('sort')).toBe('name');

    // Fetched rows land in cache.db's Drive index, so offline search finds them.
    await waitFor(async () => {
      const hits = await searchDriveOffline(cacheStore, 'report');
      expect(hits.map((hit) => hit.itemId)).toContain('itm_report');
    });

    await fireEvent.press(screen.getByTestId('drive-row-fld_projects-press'));
    expect(await screen.findByText('Plan.docx')).toBeTruthy();
    expect(screen.getByTestId('drive-path-button')).toHaveTextContent('Projects');
    expect(server.requests.some((r) => r.query.get('parent_id') === 'fld_projects')).toBe(true);

    await fireEvent.press(screen.getByTestId('drive-path-button'));
    const sheet = await screen.findByTestId('drive-path-sheet-root');
    expect(screen.getByTestId('drive-path-sheet-fld_projects')).toBeTruthy();
    await fireEvent.press(sheet);
    expect(await screen.findByText('Report.pdf')).toBeTruthy();
    expect(screen.getByTestId('drive-view-title')).toHaveTextContent('All files');

    await view.unmount();
  });

  it('honors the synced All files layout, saves per-folder layouts, sorts, and toggles hidden files', async () => {
    const server = createFakeDriveServer({ rootLayout: 'grid' });
    const { view } = await renderDrive({ apiClient: server.apiClient });

    expect(await screen.findByTestId('drive-grid')).toBeTruthy();
    expect(await screen.findByTestId('drive-cell-itm_report')).toBeTruthy();

    // Root: switching to List saves drive_root_layout.
    await fireEvent.press(screen.getByTestId('drive-folder-menu-button'));
    await fireEvent.press(await screen.findByTestId('drive-folder-menu-layout-list'));
    expect(await screen.findByTestId('drive-list')).toBeTruthy();
    await waitFor(() =>
      expect(server.requests.find((r) => r.method === 'PATCH' && r.path === '/api/v1/me/preferences')?.body).toEqual({
        drive_root_layout: 'list',
      }),
    );

    // Sort by Size picks largest first.
    await fireEvent.press(screen.getByTestId('drive-folder-menu-sort-size'));
    await waitFor(() =>
      expect(server.requests.some((r) => r.query.get('sort') === 'size' && r.query.get('order') === 'desc')).toBe(true),
    );

    // Show hidden files is the synced preference.
    await fireEvent(screen.getByTestId('drive-folder-menu-hidden'), 'valueChange', true);
    await waitFor(() =>
      expect(server.requests.filter((r) => r.method === 'PATCH').map((r) => r.body)).toContainEqual({ show_hidden_files: true }),
    );
    await waitFor(() => expect(server.requests.some((r) => r.query.get('show_hidden') === 'true')).toBe(true));
    await act(async () => {
      queryClient.setQueryData(['me', 'preferences'], { ...server.state.prefs, show_hidden_files: false });
    });
    await fireEvent.press(screen.getByTestId('drive-folder-menu-backdrop'));

    // Inside a folder the layout is saved on that folder and comes back from the listing.
    await fireEvent.press(await screen.findByTestId('drive-row-fld_projects-press'));
    expect(await screen.findByText('Plan.docx')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('drive-folder-menu-button'));
    await fireEvent.press(await screen.findByTestId('drive-folder-menu-layout-grid'));
    await waitFor(() => {
      const put = server.requests.find((r) => r.method === 'PUT' && r.path === '/api/v1/drive/items/fld_projects/layout');
      expect(put?.body).toEqual({ layout: 'grid' });
    });
    expect(await screen.findByTestId('drive-grid')).toBeTruthy();
    expect(server.state.folderLayouts.get('fld_projects')).toBe('grid');

    await view.unmount();
  });

  it('swipes right to mark Available Offline in durable.db and lists it in Offline even with TanStack offline', async () => {
    const server = createFakeDriveServer();
    const onMarked = jest.fn();
    registerDriveExtensions({ onAvailableOfflineMarked: onMarked });
    const { view } = await renderDrive({ apiClient: server.apiClient });

    await screen.findByText('Report.pdf');
    await fireEvent(screen.getByTestId('drive-row-itm_report'), 'layout', { nativeEvent: { layout: { width: 390, height: 60 } } });
    await fullSwipe('drive-row-itm_report-pan', 340);

    await waitFor(() => expect(screen.getByTestId('drive-item-itm_report-offline')).toBeTruthy());
    const marks = await createDurableAvailableOfflineStore({ durableStore }).listMarks();
    expect(marks.map((mark) => [mark.itemId, mark.itemKind])).toEqual([['itm_report', 'file']]);
    expect(onMarked).toHaveBeenCalledWith(expect.objectContaining({ item: expect.objectContaining({ id: 'itm_report' }) }));
    await view.unmount();

    // Airplane mode: TanStack pauses network queries, but Offline reads durable.db + cache.db.
    queryClient.clear();
    onlineManager.setOnline(false);
    const offlineServer = createFakeDriveServer();
    const { view: offlineView } = await renderDrive({ apiClient: offlineServer.apiClient, isOffline: true });
    await fireEvent.press(screen.getByTestId('drive-drawer-toggle'));
    await fireEvent.press(await screen.findByTestId('drive-drawer-view-offline'));
    expect(await screen.findByText('Report.pdf')).toBeTruthy();
    expect(screen.getByTestId('drive-item-itm_report-offline')).toBeTruthy();
    expect(offlineServer.requests.filter((r) => r.path.startsWith('/api/v1/drive/items/'))).toHaveLength(0);
    await offlineView.unmount();
  });

  it('warns before revoking active Share Links on swipe-to-Trash, then Undo restores', async () => {
    const server = createFakeDriveServer({ trashImpactShares: 2 });
    const confirmTrashImpact = jest.fn().mockResolvedValue(true);
    const { view } = await renderDrive({ apiClient: server.apiClient, confirmTrashImpact });

    await screen.findByText('Report.pdf');
    await fullSwipe('drive-row-itm_report-pan', -340);

    await waitFor(() => expect(confirmTrashImpact).toHaveBeenCalledTimes(1));
    expect(confirmTrashImpact.mock.calls[0][0].message).toContain('2 active Share Links');
    expect(server.requests.find((r) => r.path === '/api/v1/drive/trash/impact')?.body).toEqual({ item_ids: ['itm_report'] });
    await waitFor(() =>
      expect(screen.getByTestId('toast-host')).toHaveTextContent(/Moved "Report\.pdf" to Trash/),
    );
    await waitFor(() => expect(screen.queryByTestId('drive-row-itm_report')).toBeNull());

    await fireEvent.press(screen.getByLabelText('Undo'));
    await waitFor(() => expect(server.requests.some((r) => r.path === '/api/v1/drive/trash/itm_report/restore')).toBe(true));
    expect(await screen.findByTestId('drive-row-itm_report')).toBeTruthy();

    // Declining the warning leaves the file alone and restores the removing-swipe row.
    confirmTrashImpact.mockResolvedValueOnce(false);
    const trashCalls = server.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/drive/trash').length;
    await fullSwipe('drive-row-itm_report-pan', -340);
    await waitFor(() => expect(confirmTrashImpact).toHaveBeenCalledTimes(2));
    expect(server.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/drive/trash')).toHaveLength(trashCalls);
    expect(screen.getByText('Report.pdf')).toBeTruthy();

    await view.unmount();
  });

  it('follows S3 202 jobs with progress, and Retry finishes a failed one', async () => {
    const server = createFakeDriveServer({ trashJobId: 'job_trash_1' });
    const { view } = await renderDrive({ apiClient: server.apiClient });

    await screen.findByText('Report.pdf');
    await fullSwipe('drive-row-itm_report-pan', -340);
    expect(await screen.findByTestId('drive-job-job_trash_1')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('drive-job-job_trash_1-label')).toHaveTextContent('Moving to Trash “Report.pdf”… · 0 of 1'));
    // Queued S3 work offers no Undo: it hasn't happened yet.
    expect(screen.queryByLabelText('Undo')).toBeNull();

    await act(async () => {
      server.state.jobs = server.state.jobs.map((job) => ({ ...job, status: 'failed', error: 'Storage timed out' }));
    });
    const retry = await screen.findByTestId('drive-job-job_trash_1-retry');
    expect(screen.getByText('Storage timed out')).toBeTruthy();
    await fireEvent.press(retry);

    await waitFor(() => expect(screen.queryByTestId('drive-job-job_trash_1')).toBeNull());
    expect(server.requests.some((r) => r.method === 'POST' && r.path === '/api/v1/drive/jobs/job_trash_1/retry')).toBe(true);
    await view.unmount();
  });

  it('offers Add to Tasks for files only, renames, moves through the folder picker, and bulk-stars', async () => {
    const server = createFakeDriveServer();
    const { view } = await renderDrive({ apiClient: server.apiClient });
    await screen.findByText('Report.pdf');

    await fireEvent.press(screen.getByTestId('drive-row-fld_projects-menu'));
    expect(await screen.findByTestId('drive-item-menu-details')).toBeTruthy();
    expect(screen.queryByTestId('drive-item-menu-add-to-tasks')).toBeNull();
    await fireEvent.press(screen.getByTestId('drive-item-menu-backdrop'));

    await fireEvent.press(screen.getByTestId('drive-row-itm_report-menu'));
    expect(await screen.findByTestId('drive-item-menu-add-to-tasks')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('drive-item-menu-rename'));
    await fireEvent.changeText(await screen.findByTestId('drive-name-sheet-input'), 'Q4 Report.pdf');
    await fireEvent.press(screen.getByTestId('drive-name-sheet-submit'));
    await waitFor(() =>
      expect(server.requests.find((r) => r.method === 'PATCH' && r.path === '/api/v1/drive/items/itm_report')?.body).toEqual({
        name: 'Q4 Report.pdf',
      }),
    );
    expect(await screen.findByText('Q4 Report.pdf')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('drive-row-itm_notes-menu'));
    await fireEvent.press(await screen.findByTestId('drive-item-menu-move'));
    await fireEvent.press(await screen.findByTestId('drive-folder-picker-folder-fld_projects'));
    await waitFor(() => expect(screen.getByTestId('drive-folder-picker-current')).toHaveTextContent('Projects'));
    await fireEvent.press(screen.getByTestId('drive-folder-picker-confirm'));
    await waitFor(() =>
      expect(server.requests.find((r) => r.path === '/api/v1/drive/items/transfer')?.body).toEqual({
        operation: 'move',
        item_ids: ['itm_notes'],
        destination_id: 'fld_projects',
      }),
    );

    // Long-press starts selection; the bulk bar stars both.
    await fireEvent(screen.getByTestId('drive-row-itm_report-press'), 'longPress');
    await fireEvent.press(screen.getByTestId('drive-row-fld_projects-press'));
    expect(screen.getByTestId('drive-bulk-bar-count')).toHaveTextContent('2 selected');
    await fireEvent.press(screen.getByTestId('drive-bulk-star'));
    await waitFor(() => {
      const put = server.requests.find((r) => r.method === 'PUT' && r.path === '/api/v1/drive/items/stars');
      expect(put?.body).toEqual({ item_ids: ['fld_projects', 'itm_report'], starred: true });
    });
    await waitFor(() => expect(screen.queryByTestId('drive-bulk-bar')).toBeNull());

    await view.unmount();
  });

  it('runs Trash Restore / Delete forever / Empty Trash online and shows "Needs connection" offline', async () => {
    const server = createFakeDriveServer();
    const confirmDestructive = jest.fn().mockResolvedValue(true);
    const { view } = await renderDrive({ apiClient: server.apiClient, confirmDestructive });
    await fireEvent.press(screen.getByTestId('drive-drawer-toggle'));
    await fireEvent.press(await screen.findByTestId('drive-drawer-view-trash'));

    expect(await screen.findByText('Old draft.txt')).toBeTruthy();
    expect(screen.getByText('Items in Trash are deleted permanently after 30 days.')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('drive-trash-empty'));
    await waitFor(() => expect(confirmDestructive).toHaveBeenCalledWith(expect.objectContaining({ title: 'Empty Trash?' })));
    await waitFor(() => expect(server.requests.some((r) => r.method === 'DELETE' && r.path === '/api/v1/drive/trash')).toBe(true));
    expect(await screen.findByTestId('drive-trash-empty-state')).toBeTruthy();
    await view.unmount();

    queryClient.clear();
    const offline = createFakeDriveServer();
    await act(async () => {
      queryClient.setQueryData(['drive', 'trash'], {
        pages: [{ items: offline.state.trashItems, has_more: false, next_cursor: null, retention_days: 30 }],
        pageParams: [null],
      });
    });
    const { view: offlineView } = await renderDrive({ apiClient: offline.apiClient, isOffline: true, confirmDestructive });
    await fireEvent.press(screen.getByTestId('drive-drawer-toggle'));
    await fireEvent.press(await screen.findByTestId('drive-drawer-view-trash'));
    expect(await screen.findByTestId('drive-trash-offline-hint')).toHaveTextContent(/Needs connection/);
    expect(await screen.findByTestId('drive-trash-row-itm_old-restore')).toBeDisabled();
    expect(screen.getByTestId('drive-trash-empty')).toBeDisabled();
    await offlineView.unmount();
  });

  it.each<SurfaceStyle>(['inset', 'hybrid', 'flat'])(
    'shows full breadcrumbs and a right-hand Details panel with tags, Share Links and Linked Tasks on wide tablets (%s)',
    async (surface) => {
      const server = createFakeDriveServer();
      const { view } = await renderDrive({ apiClient: server.apiClient }, { width: 1180, height: 820, surface });

      expect(await screen.findByTestId('drive-wide-frame')).toBeTruthy();
      expect(screen.getByTestId('drive-breadcrumbs')).toBeTruthy();
      await fireEvent.press(await screen.findByTestId('drive-row-itm_report-menu'));
      await fireEvent.press(await screen.findByTestId('drive-item-menu-details'));

      const panel = await screen.findByTestId('drive-details-panel');
      expect(within(panel).getByTestId('drive-details-name')).toHaveTextContent('Report.pdf');
      expect(await within(panel).findByText('Client review')).toBeTruthy();
      expect(within(panel).getByTestId('drive-details-tag-work')).toBeTruthy();
      expect(within(panel).getByTestId('drive-details-linked-tasks')).toBeTruthy();
      expect(within(panel).getByTestId('drive-details-add-to-tasks')).toBeTruthy();

      await fireEvent.press(screen.getByTestId('drive-row-fld_projects-press'));
      expect(await screen.findByTestId('drive-crumb-fld_projects')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('drive-crumb-root'));
      expect(await screen.findByText('Report.pdf')).toBeTruthy();

      await fireEvent.press(screen.getByTestId('drive-details-toggle'));
      expect(screen.queryByTestId('drive-details-panel')).toBeNull();
      await view.unmount();
    },
  );

  it('opens a route folder with the selected item highlighted and hands files to registered previews', async () => {
    const server = createFakeDriveServer();
    const seen: string[] = [];
    registerDrivePreviewRenderer(({ request, onClose }) => {
      if (!request.item.name.endsWith('.docx')) return null;
      seen.push(`${request.item.id}:${request.siblings.map((sibling) => sibling.id).join(',')}`);
      return <Text testID="fake-docx-preview" onPress={onClose}>Docx preview</Text>;
    });
    const { view } = await renderDrive({ apiClient: server.apiClient, routeFolderId: 'fld_projects', routeSelectItemId: 'itm_plan' });

    expect(await screen.findByText('Plan.docx')).toBeTruthy();
    const background = (testID: string) => StyleSheet.flatten(screen.getByTestId(testID).props.style).backgroundColor;
    // The `select` target is highlighted; its neighbor is not.
    expect(background('drive-row-itm_plan-press')).not.toBe(background('drive-row-fld_archive-press'));
    await fireEvent.press(screen.getByTestId('drive-row-itm_plan-press'));
    expect(await screen.findByTestId('fake-docx-preview')).toBeTruthy();
    expect(seen.at(-1)).toBe('itm_plan:itm_plan');
    await fireEvent.press(screen.getByTestId('fake-docx-preview'));
    await waitFor(() => expect(screen.queryByTestId('fake-docx-preview')).toBeNull());
    await view.unmount();
  });

  it('shows extension + New entries before New folder and creates a folder in the open folder', async () => {
    const server = createFakeDriveServer();
    const onUpload = jest.fn();
    registerDriveExtensions({
      newMenuEntries: () => [{ key: 'upload', label: 'Browse files', icon: () => null, onPress: onUpload }],
    });
    const { view } = await renderDrive({ apiClient: server.apiClient });
    await screen.findByText('Report.pdf');

    await fireEvent.press(screen.getByTestId('drive-new-button'));
    await fireEvent.press(await screen.findByTestId('drive-new-menu-upload'));
    expect(onUpload).toHaveBeenCalledWith({ folderId: null, isOffline: false });

    await fireEvent.press(screen.getByTestId('drive-row-fld_projects-press'));
    await screen.findByText('Plan.docx');
    await fireEvent.press(screen.getByTestId('drive-new-button'));
    await fireEvent.press(await screen.findByTestId('drive-new-menu-new-folder'));
    await fireEvent.changeText(await screen.findByTestId('drive-name-sheet-input'), 'Invoices');
    await fireEvent.press(screen.getByTestId('drive-name-sheet-submit'));

    expect(await screen.findByText('Invoices')).toBeTruthy();
    expect(server.requests.find((r) => r.method === 'POST' && r.path === '/api/v1/drive/items/folders')?.body).toEqual({
      name: 'Invoices',
      parent_id: 'fld_projects',
    });
    await view.unmount();
  });

  it('offers Retry only for failed S3 jobs; a cancelled one can only be dismissed', async () => {
    const onRetry = jest.fn();
    const onDismiss = jest.fn();
    const job = (id: string, status: S3Job['status']): S3Job => ({ id, operation: 'trash', status, attempts: 1, name: 'Report.pdf' });
    await render(
      <ThemeProvider initialMode="light">
        <DriveJobsBanner
          jobs={[
            { id: 'job_failed', job: job('job_failed', 'failed') },
            { id: 'job_cancelled', job: job('job_cancelled', 'cancelled') },
          ]}
          retryingId={null}
          retryError={null}
          isOffline={false}
          onRetry={onRetry}
          onDismiss={onDismiss}
        />
      </ThemeProvider>,
    );
    expect(screen.getByTestId('drive-job-job_failed-retry')).toBeTruthy();
    expect(screen.queryByTestId('drive-job-job_cancelled-retry')).toBeNull();
    await fireEvent.press(screen.getByTestId('drive-job-job_cancelled-dismiss'));
    expect(onDismiss).toHaveBeenCalledWith('job_cancelled');
  });

  it('sorts #tag views from the ⋯ menu and fills Shared rows from the real items', async () => {
    const server = createFakeDriveServer();
    const { view } = await renderDrive({ apiClient: server.apiClient });
    await screen.findByText('Report.pdf');
    const rowOrder = () => screen.getAllByTestId(/^drive-row-itm_[a-z]+-press$/).map((node) => node.props.testID as string);

    await fireEvent.press(screen.getByTestId('drive-drawer-toggle'));
    await fireEvent.press(await screen.findByTestId('drive-drawer-tag-work'));
    expect(await screen.findByText('Plan.docx')).toBeTruthy();
    expect(rowOrder()).toEqual(['drive-row-itm_plan-press', 'drive-row-itm_report-press']);

    await fireEvent.press(screen.getByTestId('drive-folder-menu-button'));
    await fireEvent.press(await screen.findByTestId('drive-folder-menu-sort-size'));
    await waitFor(() => expect(rowOrder()).toEqual(['drive-row-itm_report-press', 'drive-row-itm_plan-press']));
    expect(server.requests.some((r) => r.path === '/api/v1/drive/search' && r.query.get('sort') === 'size')).toBe(true);
    // Ascending flips it on the client: search has no direction parameter.
    await fireEvent.press(screen.getByTestId('drive-folder-menu-order-asc'));
    await waitFor(() => expect(rowOrder()).toEqual(['drive-row-itm_plan-press', 'drive-row-itm_report-press']));
    await fireEvent.press(screen.getByTestId('drive-folder-menu-backdrop'));

    // Share Links carry only a name: Shared looks the item up, so its real size shows.
    await fireEvent.press(screen.getByTestId('drive-drawer-toggle'));
    await fireEvent.press(await screen.findByTestId('drive-drawer-view-shared'));
    await waitFor(() =>
      expect(screen.getByTestId('drive-row-itm_report-press').props.accessibilityLabel).toBe(
        'Report.pdf, file, 1.1 MB · ' + formatDriveDate(NOW),
      ),
    );
    await view.unmount();
  });

  it('offers both Share file… (files only) and Share Link in row ⋯, Details, and 1-selected bulk tray, with bidirectional offline and Select all', async () => {
    const server = createFakeDriveServer();
    const { view } = await renderDrive({ apiClient: server.apiClient });
    await screen.findByText('Report.pdf');

    // Folder row ⋯ has Share Link, NOT Share file…
    await fireEvent.press(screen.getByTestId('drive-row-fld_projects-menu'));
    expect(await screen.findByTestId('drive-item-menu-share')).toBeTruthy();
    expect(screen.queryByTestId('drive-item-menu-share-file')).toBeNull();
    await fireEvent.press(screen.getByTestId('drive-item-menu-backdrop'));

    // File row ⋯ has BOTH Share file… and Share Link; tapping Share file… opens expo-sharing.
    await fireEvent.press(screen.getByTestId('drive-row-itm_report-menu'));
    expect(await screen.findByTestId('drive-item-menu-share-file')).toBeTruthy();
    expect(screen.getByTestId('drive-item-menu-share')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('drive-item-menu-share-file'));
    await waitFor(() =>
      expect(mockSharing.shareAsync).toHaveBeenCalledWith(
        'file:///cache/auto/drive-files/itm_report/Report.pdf',
        expect.objectContaining({ dialogTitle: 'Report.pdf', mimeType: 'application/pdf' }),
      ),
    );

    // Details sheet exposes BOTH Share file… and Share Link for files.
    await fireEvent.press(screen.getByTestId('drive-row-itm_report-menu'));
    await fireEvent.press(await screen.findByTestId('drive-item-menu-details'));
    expect(await screen.findByTestId('drive-details-share-file')).toBeTruthy();
    expect(screen.getByTestId('drive-details-share')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('drive-details-sheet-backdrop'));

    // 1-selected file bulk bar exposes Rename, Share file…, Share Link, Details, Add to Tasks, Copy, Tag, Offline.
    await fireEvent(screen.getByTestId('drive-row-itm_report-press'), 'longPress');
    expect(await screen.findByTestId('drive-bulk-bar')).toBeTruthy();
    expect(screen.getByTestId('drive-bulk-bar-select-all')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('drive-bulk-bar-overflow-trigger'));
    expect(await screen.findByTestId('drive-bulk-rename')).toBeTruthy();
    expect(screen.getByTestId('drive-bulk-share-file')).toBeTruthy();
    expect(screen.getByTestId('drive-bulk-share-link')).toBeTruthy();
    expect(screen.getByTestId('drive-bulk-details')).toBeTruthy();
    expect(screen.getByTestId('drive-bulk-add-to-tasks')).toBeTruthy();
    expect(screen.getByTestId('drive-bulk-offline')).toHaveTextContent('Make available offline');

    // Select all marks all 3 items; batch mode hides single-only actions and toggles Available Offline bidirectionally.
    await fireEvent.press(screen.getByTestId('drive-bulk-bar-overflow-close'));
    await fireEvent.press(screen.getByTestId('drive-bulk-bar-select-all'));
    expect(screen.getByTestId('drive-bulk-bar-count')).toHaveTextContent('3 selected');
    await fireEvent.press(screen.getByTestId('drive-bulk-bar-overflow-trigger'));
    expect(screen.queryByTestId('drive-bulk-rename')).toBeNull();
    expect(screen.queryByTestId('drive-bulk-share-file')).toBeNull();
    expect(screen.queryByTestId('drive-bulk-share-link')).toBeNull();
    expect(screen.getByTestId('drive-bulk-offline')).toHaveTextContent('Make available offline');

    await fireEvent.press(screen.getByTestId('drive-bulk-offline'));
    await waitFor(() => expect(screen.queryByTestId('drive-bulk-bar')).toBeNull());
    await waitFor(() => expect(screen.getByTestId('drive-item-itm_report-offline')).toBeTruthy());

    // Selecting already-offline items flips the label to Remove from Offline and unmarks them.
    await fireEvent(screen.getByTestId('drive-row-itm_report-press'), 'longPress');
    await fireEvent.press(screen.getByTestId('drive-row-itm_notes-press'));
    await fireEvent.press(screen.getByTestId('drive-bulk-bar-overflow-trigger'));
    expect(await screen.findByTestId('drive-bulk-offline')).toHaveTextContent('Remove from Offline');
    await fireEvent.press(screen.getByTestId('drive-bulk-offline'));
    await waitFor(() => expect(screen.queryByTestId('drive-item-itm_report-offline')).toBeNull());

    await view.unmount();
  });

  it('queues offline Trash with "· Offline" toast and cancels queued mutations by ID on Undo (single swipe and bulk)', async () => {
    const server = createFakeDriveServer();
    const queueEngine = await createTestQueueEngine();
    try {
      // Seed the folder listing into React Query cache so offline view has items to act on.
      queryClient.setQueryData(['drive', 'listing', 'folder', 'root', 'name', 'asc', false], {
        pages: [
          {
            items: [
              file('itm_report', 'Report.pdf', { size_bytes: 1_200_000 }),
              file('itm_notes', 'notes.md'),
            ],
            has_more: false,
            next_cursor: null,
            breadcrumbs: [],
          },
        ],
        pageParams: [null],
      });

      const { view } = await renderDrive({
        apiClient: server.apiClient,
        isOffline: true,
        queueEngine,
      });

      expect(await screen.findByText('Report.pdf')).toBeTruthy();

      // Single swipe-to-Trash offline queues drive.item.trash, hides the row, and shows "· Offline" Undo.
      await fullSwipe('drive-row-itm_report-pan', -340);
      await waitFor(() =>
        expect(screen.getByTestId('toast-host')).toHaveTextContent(/Moved "Report\.pdf" to Trash · Offline/),
      );
      await waitFor(() => expect(screen.queryByTestId('drive-row-itm_report')).toBeNull());
      expect(queueEngine.getSnapshot().items).toHaveLength(1);
      expect(server.requests.filter((r) => r.path === '/api/v1/drive/trash')).toHaveLength(0);

      // Tapping Undo cancels the queued mutation by ID and immediately restores the row.
      await fireEvent.press(screen.getByLabelText('Undo'));
      await waitFor(() => expect(queueEngine.getSnapshot().items).toHaveLength(0));
      expect(await screen.findByTestId('drive-row-itm_report')).toBeTruthy();

      // Bulk Trash offline queues both items and Undo cancels both by ID.
      await fireEvent(screen.getByTestId('drive-row-itm_report-press'), 'longPress');
      await fireEvent.press(screen.getByTestId('drive-row-itm_notes-press'));
      await fireEvent.press(screen.getByTestId('drive-bulk-trash'));
      await waitFor(() =>
        expect(screen.getByTestId('toast-host')).toHaveTextContent(/Moved 2 items to Trash · Offline/),
      );
      await waitFor(() => expect(screen.queryByTestId('drive-row-itm_report')).toBeNull());
      expect(queueEngine.getSnapshot().items).toHaveLength(2);

      await fireEvent.press(screen.getByLabelText('Undo'));
      await waitFor(() => expect(queueEngine.getSnapshot().items).toHaveLength(0));
      expect(await screen.findByTestId('drive-row-itm_report')).toBeTruthy();
      expect(screen.getByTestId('drive-row-itm_notes')).toBeTruthy();

      await view.unmount();
    } finally {
      queueEngine.stop();
    }
  });

  it('wires PreviewFrame itemActions from DriveScreen and closes preview immediately on Move to Trash', async () => {
    const server = createFakeDriveServer();
    let capturedItemActions: Parameters<Parameters<typeof registerDrivePreviewRenderer>[0]>[0]['itemActions'];
    registerDrivePreviewRenderer(({ request, itemActions }) => {
      capturedItemActions = itemActions;
      return (
        <Text
          testID="mock-drive-preview"
          onPress={() => void itemActions?.onTrash?.(request.item)}
        >
          {request.item.name}
        </Text>
      );
    });

    const { view } = await renderDrive({ apiClient: server.apiClient });
    await screen.findByText('Report.pdf');

    await fireEvent.press(screen.getByTestId('drive-row-itm_report-press'));
    expect(await screen.findByTestId('mock-drive-preview')).toBeTruthy();
    expect(typeof capturedItemActions?.onRename).toBe('function');
    expect(typeof capturedItemActions?.onMove).toBe('function');
    expect(typeof capturedItemActions?.onCopy).toBe('function');
    expect(typeof capturedItemActions?.onToggleStar).toBe('function');
    expect(typeof capturedItemActions?.onToggleAvailableOffline).toBe('function');
    expect(typeof capturedItemActions?.onShareLink).toBe('function');
    expect(typeof capturedItemActions?.onAddToTasks).toBe('function');
    expect(typeof capturedItemActions?.onTrash).toBe('function');

    await fireEvent.press(screen.getByTestId('mock-drive-preview'));
    await waitFor(() => expect(screen.queryByTestId('mock-drive-preview')).toBeNull());
    await waitFor(() =>
      expect(screen.getByTestId('toast-host')).toHaveTextContent(/Moved "Report\.pdf" to Trash/),
    );
    await view.unmount();
  });

  it('refreshes Drive without flashing deleted items after offline Trash replays, and restores on server via live connection ref when Undo runs after reconnect', async () => {
    const server = createFakeDriveServer();
    let networkUp = false;
    const queueEngine = await createTestQueueEngine(async (input, init) => {
      if (!networkUp) {
        throw new Error('Network offline');
      }
      return server.fakeFetch(input, init);
    });
    const previewEnv = createFakeEnv().env;
    const metrics = mockViewport(390, 844);
    const controller = createDriveAvailableOfflineController(
      createDurableAvailableOfflineStore({ durableStore }),
    );
    try {
      queryClient.setQueryData(['drive', 'listing', 'folder', 'root', 'name', 'asc', false], {
        pages: [
          {
            items: [
              file('itm_report', 'Report.pdf', { size_bytes: 1_200_000 }),
              file('itm_notes', 'notes.md'),
            ],
            has_more: false,
            next_cursor: null,
            breadcrumbs: [],
          },
        ],
        pageParams: [null],
      });

      const renderTree = (offline: boolean) => (
        <SafeAreaProvider initialMetrics={metrics}>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider initialMode="light">
              <DrivePreviewEnvProvider value={previewEnv}>
                <DriveScreen
                  apiClient={server.apiClient}
                  cacheStore={cacheStore}
                  availableOffline={controller}
                  queueEngine={queueEngine}
                  isOffline={offline}
                  jobPollIntervalMs={10}
                />
                <ToastHost />
              </DrivePreviewEnvProvider>
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>
      );

      const view = await render(renderTree(true));
      expect(await screen.findByTestId('drive-row-itm_report')).toBeTruthy();

      // Swipe to Trash while offline: stays queued until network returns.
      await fullSwipe('drive-row-itm_report-pan', -340);
      await waitFor(() =>
        expect(screen.getByTestId('toast-host')).toHaveTextContent(/Moved "Report\.pdf" to Trash · Offline/),
      );
      await waitFor(() => expect(screen.queryByTestId('drive-row-itm_report')).toBeNull());
      expect(queueEngine.getSnapshot().items).toHaveLength(1);
      expect(server.state.trashed.has('itm_report')).toBe(false);

      // Reconnect and flush the queue so the server trashes itm_report.
      networkUp = true;
      const listingCallsBefore = server.requests.filter((r) => r.path === '/api/v1/drive/items').length;
      await view.rerender(renderTree(false));
      await act(async () => {
        await queueEngine.flush({ ignoreBackoff: true });
      });

      // Listing refetches and Report.pdf stays gone (never flashes back from stale cache).
      await waitFor(() =>
        expect(server.requests.filter((r) => r.path === '/api/v1/drive/items').length).toBeGreaterThan(
          listingCallsBefore,
        ),
      );
      expect(screen.queryByTestId('drive-row-itm_report')).toBeNull();
      expect(server.state.trashed.has('itm_report')).toBe(true);

      // Tapping Undo now that the mutation already ran on the server calls /restore using live online state.
      await fireEvent.press(screen.getByLabelText('Undo'));
      await waitFor(() =>
        expect(
          server.requests.some((r) => r.path === '/api/v1/drive/trash/itm_report/restore'),
        ).toBe(true),
      );
      expect(await screen.findByTestId('drive-row-itm_report')).toBeTruthy();

      await view.unmount();
    } finally {
      queueEngine.stop();
    }
  });

  it('rolls back earlier enqueued mutations if bulk offline Trash fails mid-batch', async () => {
    const server = createFakeDriveServer();
    const queueEngine = await createTestQueueEngine();
    try {
      queryClient.setQueryData(['drive', 'listing', 'folder', 'root', 'name', 'asc', false], {
        pages: [
          {
            items: [
              file('itm_report', 'Report.pdf', { size_bytes: 1_200_000 }),
              file('itm_notes', 'notes.md'),
            ],
            has_more: false,
            next_cursor: null,
            breadcrumbs: [],
          },
        ],
        pageParams: [null],
      });

      const originalEnqueue = queueEngine.enqueue.bind(queueEngine);
      let callCount = 0;
      jest.spyOn(queueEngine, 'enqueue').mockImplementation((input) => {
        callCount += 1;
        if (callCount === 2) {
          return Promise.reject(new Error('Disk full'));
        }
        return originalEnqueue(input);
      });

      const { view } = await renderDrive({
        apiClient: server.apiClient,
        isOffline: true,
        queueEngine,
      });

      await screen.findByTestId('drive-row-itm_report');
      await fireEvent(screen.getByTestId('drive-row-itm_report-press'), 'longPress');
      await fireEvent.press(screen.getByTestId('drive-row-itm_notes-press'));
      await fireEvent.press(screen.getByTestId('drive-bulk-trash'));

      await waitFor(() =>
        expect(screen.getByTestId('toast-host')).toHaveTextContent(/Disk full/),
      );
      // The first item's mutation was rolled back so nothing is stranded hidden without Undo.
      expect(queueEngine.getSnapshot().items).toHaveLength(0);
      expect(screen.getByTestId('drive-row-itm_report')).toBeTruthy();
      expect(screen.getByTestId('drive-row-itm_notes')).toBeTruthy();

      await view.unmount();
    } finally {
      queueEngine.stop();
    }
  });

  it('wires Drive pull-to-refresh through usePullToRefresh: reflects live refreshing state, sequences queue flush -> syncEngine.catchUpNow() -> Drive query refetch', async () => {
    const server = createFakeDriveServer();
    let resolveCatchUp!: () => void;
    const catchUpPending = new Promise<{
      status: 'caught_up';
      previousCursor: string | null;
      cursor: string;
      changesApplied: number;
      pagesFetched: number;
      changes: readonly [];
    }>((resolve) => {
      resolveCatchUp = () =>
        resolve({
          status: 'caught_up',
          previousCursor: '1',
          cursor: '2',
          changesApplied: 0,
          pagesFetched: 1,
          changes: [],
        });
    });
    const syncEngine = {
      getSnapshot: jest.fn(() => ({ sseState: 'connected' })),
      subscribe: jest.fn(() => () => undefined),
      subscribeEvents: jest.fn(() => () => undefined),
      triggerSyncNow: jest.fn(),
      catchUpNow: jest.fn(() => catchUpPending),
    };
    const emptyQueueSnapshot = {
      items: [],
      counts: { total: 0, pending: 0, inFlight: 0, conflict: 0, failed: 0, waitingUser: 0, stuck: 0 },
    };
    const queueEngine = {
      getSnapshot: jest.fn(() => emptyQueueSnapshot),
      subscribe: jest.fn(() => () => undefined),
      flush: jest.fn(async () => emptyQueueSnapshot),
    };
    const mobileRuntime = {
      ready: true,
      credentialsTemporarilyUnavailable: false,
      authStore: null,
      signOutController: null,
      storage: null,
      syncEngine: syncEngine as unknown as MobileRuntimeContextValue['syncEngine'],
      queueEngine: queueEngine as unknown as MobileRuntimeContextValue['queueEngine'],
      queueRegistry: null,
      appearanceCache: null,
      userProfile: null,
      refreshUserProfile: jest.fn(async () => true),
      retryCredentialUnlock: jest.fn(async () => undefined),
    } satisfies MobileRuntimeContextValue;

    const { view } = await renderDrive(
      { apiClient: server.apiClient },
      { width: 390, height: 844 },
      createFakeEnv().env,
      mobileRuntime,
    );
    await screen.findByText('Report.pdf');
    const listingFetchesBefore = server.requests.filter((r) => r.path === '/api/v1/drive/items').length;

    const list = screen.getByTestId('drive-list');
    const refreshControl = list.props.refreshControl as React.ReactElement<{
      refreshing: boolean;
      onRefresh: () => void;
    }>;
    expect(refreshControl.props.refreshing).toBe(false);

    // Pull-to-refresh enters refreshing=true while sequential flush -> catchUpNow is in flight.
    await act(async () => {
      refreshControl.props.onRefresh();
    });
    await waitFor(() => expect(syncEngine.catchUpNow).toHaveBeenCalledTimes(1));
    expect(syncEngine.triggerSyncNow).not.toHaveBeenCalled();
    expect(queueEngine.flush).toHaveBeenCalledWith({ ignoreBackoff: true });
    expect(
      (screen.getByTestId('drive-list').props.refreshControl as React.ReactElement<{ refreshing: boolean }>).props
        .refreshing,
    ).toBe(true);

    // Completing catchUpNow proceeds to Drive query refetch and settles refreshing=false.
    await act(async () => {
      resolveCatchUp();
    });
    await waitFor(() =>
      expect(
        (screen.getByTestId('drive-list').props.refreshControl as React.ReactElement<{ refreshing: boolean }>).props
          .refreshing,
      ).toBe(false),
    );
    await waitFor(() =>
      expect(server.requests.filter((r) => r.path === '/api/v1/drive/items').length).toBeGreaterThan(
        listingFetchesBefore,
      ),
    );

    // Trash view also uses the shared RefreshControl.
    await fireEvent.press(screen.getByTestId('drive-drawer-toggle'));
    await fireEvent.press(await screen.findByTestId('drive-drawer-view-trash'));
    await screen.findByText('Old draft.txt');
    const trashList = screen.getByTestId('drive-trash-list');
    expect(trashList.props.refreshControl).toBeTruthy();

    await view.unmount();
  });

  it('uses shared ConfirmSheet (never Alert.alert) for Delete permanently, Empty Trash, and active Share Link warnings', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    try {
      const server = createFakeDriveServer({ trashImpactShares: 2 });
      const { view } = await renderDrive({ apiClient: server.apiClient });
      await screen.findByText('Report.pdf');

      // 1. Trashing Report.pdf (which has active Share Links) opens ConfirmSheet, never Alert.alert.
      await fireEvent.press(screen.getByTestId('drive-row-itm_report-menu'));
      await fireEvent.press(await screen.findByTestId('drive-item-menu-trash'));
      expect(await screen.findByTestId('drive-confirm-sheet')).toBeTruthy();
      expect(alertSpy).not.toHaveBeenCalled();

      // Cancelling leaves the item untouched.
      await fireEvent.press(screen.getByTestId('drive-confirm-sheet-cancel'));
      await waitFor(() => expect(screen.queryByTestId('drive-confirm-sheet')).toBeNull());
      expect(server.state.trashed.has('itm_report')).toBe(false);

      // 2. Navigate to Trash: Delete forever opens ConfirmSheet, cancelling keeps item.
      await fireEvent.press(screen.getByTestId('drive-drawer-toggle'));
      await fireEvent.press(await screen.findByTestId('drive-drawer-view-trash'));
      await screen.findByText('Old draft.txt');

      await fireEvent.press(screen.getByTestId('drive-trash-row-itm_old-delete'));
      expect(await screen.findByTestId('drive-confirm-sheet')).toBeTruthy();
      expect(screen.getByText('Delete “Old draft.txt” permanently?')).toBeTruthy();
      expect(alertSpy).not.toHaveBeenCalled();
      await fireEvent.press(screen.getByTestId('drive-confirm-sheet-cancel'));
      await waitFor(() => expect(screen.queryByTestId('drive-confirm-sheet')).toBeNull());
      expect(server.requests.some((r) => r.method === 'DELETE')).toBe(false);

      // 3. Empty Trash opens ConfirmSheet and executes on confirm, never calling Alert.alert.
      await fireEvent.press(screen.getByTestId('drive-trash-empty'));
      expect(await screen.findByTestId('drive-confirm-sheet')).toBeTruthy();
      expect(screen.getByText('Empty Trash?')).toBeTruthy();
      expect(alertSpy).not.toHaveBeenCalled();

      await fireEvent.press(screen.getByTestId('drive-confirm-sheet-confirm'));
      await waitFor(() =>
        expect(server.requests.some((r) => r.method === 'DELETE' && r.path === '/api/v1/drive/trash')).toBe(true),
      );
      expect(await screen.findByTestId('drive-trash-empty-state')).toBeTruthy();
      expect(alertSpy).not.toHaveBeenCalled();

      await view.unmount();
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('presents Share Link Trash ConfirmSheet inside full-screen PreviewFrame Modal (never a conflicting sibling Modal on iOS)', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    try {
      const server = createFakeDriveServer({ trashImpactShares: 1 });
      const { view } = await renderDrive({ apiClient: server.apiClient });
      await screen.findByText('Report.pdf');

      // Open Report.pdf into full-screen PreviewFrame Modal.
      await fireEvent.press(screen.getByTestId('drive-row-itm_report-press'));
      const previewModal = await screen.findByTestId('drive-document-preview-modal');
      expect(previewModal).toBeTruthy();

      // Open preview ⋯ menu -> Move to Trash.
      await fireEvent.press(screen.getByTestId('drive-document-preview-more'));
      await fireEvent.press(await screen.findByTestId('drive-document-preview-more-sheet-action-trash'));

      // ConfirmSheet renders INSIDE PreviewFrame's Modal (no sibling Modal on iOS, never Alert.alert).
      const confirmInsidePreview = await within(previewModal).findByTestId('drive-confirm-sheet');
      expect(confirmInsidePreview).toBeTruthy();
      expect(screen.getAllByTestId('drive-confirm-sheet')).toHaveLength(1);
      expect(alertSpy).not.toHaveBeenCalled();

      // Cancelling closes ConfirmSheet and keeps PreviewFrame open.
      await fireEvent.press(screen.getByTestId('drive-confirm-sheet-cancel'));
      await waitFor(() => expect(screen.queryByTestId('drive-confirm-sheet')).toBeNull());
      expect(screen.getByTestId('drive-document-preview-modal')).toBeTruthy();
      expect(server.state.trashed.has('itm_report')).toBe(false);

      // Confirming trashes the file and closes the preview.
      await fireEvent.press(screen.getByTestId('drive-document-preview-more'));
      await fireEvent.press(await screen.findByTestId('drive-document-preview-more-sheet-action-trash'));
      await fireEvent.press(await within(previewModal).findByTestId('drive-confirm-sheet-confirm'));
      await waitFor(() => expect(server.state.trashed.has('itm_report')).toBe(true));
      await waitFor(() => expect(screen.queryByTestId('drive-document-preview-modal')).toBeNull());
      expect(alertSpy).not.toHaveBeenCalled();

      await view.unmount();
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('defers follow-up Rename/Details sheets after dismissing PreviewFrame on iOS and cleans up timer on unmount', async () => {
    const originalOs = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    const server = createFakeDriveServer();
    let capturedItem: Parameters<Parameters<typeof registerDrivePreviewRenderer>[0]>[0]['request']['item'] | undefined;
    let capturedItemActions: Parameters<Parameters<typeof registerDrivePreviewRenderer>[0]>[0]['itemActions'];
    let capturedOpenDetails: Parameters<Parameters<typeof registerDrivePreviewRenderer>[0]>[0]['onOpenDetails'];

    registerDrivePreviewRenderer(({ request, itemActions, onOpenDetails }) => {
      capturedItem = request.item;
      capturedItemActions = itemActions;
      capturedOpenDetails = onOpenDetails;
      return (
        <Text testID="ios-handoff-preview">
          {request.item.name}
        </Text>
      );
    });

    try {
      const { view } = await renderDrive({ apiClient: server.apiClient });
      await screen.findByText('Report.pdf');

      jest.useFakeTimers();

      // Open preview and trigger Rename from PreviewFrame.
      await fireEvent.press(screen.getByTestId('drive-row-itm_report-press'));
      expect(screen.getByTestId('ios-handoff-preview')).toBeTruthy();

      await act(async () => {
        capturedItemActions?.onRename?.(capturedItem!);
      });

      // Preview dismisses immediately, but the sibling Rename Modal sheet waits for the iOS modal handoff delay.
      expect(screen.queryByTestId('ios-handoff-preview')).toBeNull();
      expect(screen.queryByTestId('drive-name-sheet-input')).toBeNull();

      await act(async () => {
        jest.advanceTimersByTime(DRIVE_IOS_MODAL_DISMISS_HANDOFF_MS - 1);
      });
      expect(screen.queryByTestId('drive-name-sheet-input')).toBeNull();

      await act(async () => {
        jest.advanceTimersByTime(1);
      });
      expect(screen.getByTestId('drive-name-sheet-input')).toBeTruthy();

      // Dismiss Rename sheet, reopen preview, trigger Details, then unmount before handoff fires:
      // timer must be cleared cleanly with zero post-unmount state updates.
      await fireEvent.press(screen.getByTestId('drive-name-sheet-backdrop'));
      expect(screen.queryByTestId('drive-name-sheet-input')).toBeNull();

      await fireEvent.press(screen.getByTestId('drive-row-itm_report-press'));
      expect(screen.getByTestId('ios-handoff-preview')).toBeTruthy();

      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        await act(async () => {
          capturedOpenDetails?.(capturedItem!);
        });
        expect(screen.queryByTestId('drive-details-sheet')).toBeNull();

        await view.unmount();

        await act(async () => {
          jest.advanceTimersByTime(DRIVE_IOS_MODAL_DISMISS_HANDOFF_MS + 100);
        });
        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    } finally {
      jest.useRealTimers();
      Object.defineProperty(Platform, 'OS', { value: originalOs, configurable: true });
    }
  });

  it('queues offline folder create, rename, and move with optimistic UI projection and replays on reconnect (#1287)', async () => {
    const server = createFakeDriveServer();
    let networkUp = false;
    const queueEngine = await createTestQueueEngine(async (input, init) => {
      if (!networkUp) {
        throw new Error('Network offline');
      }
      return server.fakeFetch(input, init);
    });
    const controller = createDriveAvailableOfflineController(
      createDurableAvailableOfflineStore({ durableStore }),
    );
    try {
      queryClient.setQueryData(['drive', 'listing', 'folder', 'root', 'name', 'asc', false], {
        pages: [
          {
            items: [
              folder('fld_projects', 'Projects', { has_subfolders: true }),
              file('itm_report', 'Report.pdf', { size_bytes: 1_200_000, write_etag: '"w-rep-1"' }),
            ],
            has_more: false,
            next_cursor: null,
            breadcrumbs: [],
          },
        ],
        pageParams: [null],
      });

      const { view } = await renderDrive({
        apiClient: server.apiClient,
        isOffline: true,
        queueEngine,
        durableStore,
        availableOffline: controller,
        capabilities: [MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS],
      });

      expect(await screen.findByText('Report.pdf')).toBeTruthy();

      // 1. Offline New folder queues drive.folder.create and appears optimistically in the list.
      await fireEvent.press(screen.getByTestId('drive-new-button'));
      await fireEvent.press(await screen.findByTestId('drive-new-menu-new-folder'));
      await fireEvent.changeText(await screen.findByTestId('drive-name-sheet-input'), 'Offline Docs');
      await fireEvent.press(screen.getByTestId('drive-name-sheet-submit'));

      await waitFor(() =>
        expect(screen.getByTestId('toast-host')).toHaveTextContent(/Created folder “Offline Docs” · Offline/),
      );
      expect(await screen.findByText('Offline Docs')).toBeTruthy();

      // 2. Offline Rename queues drive.item.rename and updates the visible row name optimistically.
      await fireEvent.press(screen.getByTestId('drive-row-itm_report-menu'));
      await fireEvent.press(await screen.findByTestId('drive-item-menu-rename'));
      await fireEvent.changeText(await screen.findByTestId('drive-name-sheet-input'), 'Q4 Report.pdf');
      await fireEvent.press(screen.getByTestId('drive-name-sheet-submit'));

      await waitFor(() =>
        expect(screen.getByTestId('toast-host')).toHaveTextContent(/Renamed to “Q4 Report\.pdf” · Offline/),
      );
      expect(await screen.findByText('Q4 Report.pdf')).toBeTruthy();

      // 3. Offline Move can target the newly created offline folder in DriveFolderPickerSheet!
      await fireEvent.press(screen.getByTestId('drive-row-itm_report-menu'));
      await fireEvent.press(await screen.findByTestId('drive-item-menu-move'));
      const picker = await screen.findByTestId('drive-folder-picker');
      const offlineFolderInPicker = await within(picker).findByText('Offline Docs');
      await fireEvent.press(offlineFolderInPicker);
      await fireEvent.press(screen.getByTestId('drive-folder-picker-confirm'));

      await waitFor(() =>
        expect(screen.getByTestId('toast-host')).toHaveTextContent(/Moved Q4 Report\.pdf · Offline/),
      );
      expect(queueEngine.getSnapshot().items.map((row) => row.action)).toEqual([
        DRIVE_PENDING_ACTIONS.FOLDER_CREATE,
        DRIVE_PENDING_ACTIONS.ITEM_RENAME,
        DRIVE_PENDING_ACTIONS.ITEM_MOVE,
      ]);

      // 4. Reconnect and flush: folder create + rename + move replay cleanly against server.
      networkUp = true;
      await act(async () => {
        await queueEngine.flush({ ignoreBackoff: true });
      });
      expect(queueEngine.getSnapshot().counts.total).toBe(0);
      expect(
        server.requests.some(
          (r) =>
            r.method === 'POST' &&
            r.path === '/api/v1/drive/items/folders' &&
            (r.body as { name?: string })?.name === 'Offline Docs',
        ),
      ).toBe(true);
      expect(
        server.requests.some(
          (r) =>
            r.method === 'PATCH' &&
            r.path === '/api/v1/drive/items/itm_report' &&
            (r.body as { name?: string })?.name === 'Q4 Report.pdf',
        ),
      ).toBe(true);
      expect(
        server.requests.some(
          (r) =>
            r.method === 'POST' &&
            r.path === '/api/v1/drive/items/transfer' &&
            (r.body as { operation?: string })?.operation === 'move',
        ),
      ).toBe(true);

      await view.unmount();
    } finally {
      await queueEngine.stop();
    }
  });

  it('keeps structural offline Drive mutations online-only with "Needs Outpost server 1.1.0 or later" when drive_mutation_preconditions is absent (#1287)', async () => {
    const server = createFakeDriveServer();
    const queueEngine = await createTestQueueEngine();
    try {
      queryClient.setQueryData(['drive', 'listing', 'folder', 'root', 'name', 'asc', false], {
        pages: [
          {
            items: [file('itm_report', 'Report.pdf', { size_bytes: 1_200_000 })],
            has_more: false,
            next_cursor: null,
            breadcrumbs: [],
          },
        ],
        pageParams: [null],
      });

      const { view } = await renderDrive({
        apiClient: server.apiClient,
        isOffline: true,
        queueEngine,
        durableStore,
        capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH],
      });

      await screen.findByText('Report.pdf');
      await fireEvent.press(screen.getByTestId('drive-row-itm_report-menu'));

      const renameAction = await screen.findByTestId('drive-item-menu-rename');
      const moveAction = screen.getByTestId('drive-item-menu-move');
      const trashAction = screen.getByTestId('drive-item-menu-trash');

      expect(renameAction.props.accessibilityState?.disabled).toBe(true);
      expect(moveAction.props.accessibilityState?.disabled).toBe(true);
      expect(trashAction.props.accessibilityState?.disabled).toBe(true);
      expect(renameAction).toHaveTextContent(/Needs Outpost server 1\.1\.0 or later/);
      expect(moveAction).toHaveTextContent(/Needs Outpost server 1\.1\.0 or later/);
      expect(trashAction).toHaveTextContent(/Needs Outpost server 1\.1\.0 or later/);

      await view.unmount();
    } finally {
      await queueEngine.stop();
    }
  });
});
