import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import React from 'react';
import { Alert, Dimensions, StyleSheet } from 'react-native';
import * as GestureHandler from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '@/auth/capabilities';
import { MobileRuntimeProvider, type MobileRuntimeContextValue } from '@/core';
import { AppShell, buildDriveFolderHref } from '@/navigation';
import { createNotesQueueHarness, type NotesQueueHarness } from '@/queue/notes-queue-test-harness';
import { shareLinksQueryKeys } from '@/shares/share-links';
import {
  getOfflineNoteText,
  openCacheDatabase,
  upsertNotesOfflineText,
  type CacheStore,
  type NoteSearchItemInput,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { ToastHost, resetToastStore } from '@/surfaces';
import { ThemeProvider, type SurfaceStyle } from '@/theme';

import { NotesScreen, type NotesScreenProps } from './NotesScreen';
import type { NoteShareActions } from './note-share';
import { requestNotesCreate, requestNotesNewFromTemplate, resetNotesCreateRequests } from './notes-create-actions';
import {
  NOTES_FOLDERS_SNAPSHOT_KEY,
  NOTES_LAST_NOTE_KEY,
  NOTES_LAST_SCOPE_KEY,
  type ListedNote,
  type NoteFolder,
} from './notes-queries';

// The Expo "use dom" editor is a WebView on device; here it is a plain view whose
// document changes the tests drive through `mockNoteDom.type`.
const mockNoteDom = { type: (_doc: string) => undefined as void };

jest.mock('@/markdown-editor/MarkdownEditorDom', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ReactMod = require('react') as typeof import('react');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { View } = require('react-native') as typeof import('react-native');
  const MockDom = ReactMod.forwardRef(function MockDom(
    props: {
      readonly onDomReady: () => void;
      readonly onDocChange: (doc: string, localRevision: number) => void;
      readonly onSnapshot: (requestId: string, doc: string) => void;
    },
    ref: React.Ref<unknown>,
  ) {
    const docRef = ReactMod.useRef('');
    const revRef = ReactMod.useRef(0);
    mockNoteDom.type = (doc: string) => {
      docRef.current = doc;
      revRef.current += 1;
      props.onDocChange(doc, revRef.current);
    };
    const readyRef = ReactMod.useRef(false);
    ReactMod.useEffect(() => {
      if (!readyRef.current) {
        readyRef.current = true;
        props.onDomReady();
      }
    }, [props]);
    ReactMod.useImperativeHandle(ref, () => ({
      loadDocument: (payloadJson: unknown) => {
        if (typeof payloadJson !== 'string') return;
        const parsed = JSON.parse(payloadJson) as { doc?: string };
        if (typeof parsed.doc === 'string') docRef.current = parsed.doc;
      },
      requestSnapshot: (requestId: unknown) => {
        if (typeof requestId === 'string') props.onSnapshot(requestId, docRef.current);
      },
    }));
    return ReactMod.createElement(View, { testID: 'mock-markdown-editor-dom' });
  });
  return { __esModule: true, default: MockDom };
});

// -----------------------------------------------------------------------------
// Fake Outpost server
// -----------------------------------------------------------------------------

interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: unknown;
  readonly ifMatch: string | null;
}

interface ServerNote extends ListedNote {
  readonly tags: readonly string[];
  readonly content: string;
}

const FOLDERS: NoteFolder[] = [
  { id: 'itm_root', name: 'Notes', path: 'Notes' },
  { id: 'itm_work', name: 'Work', path: 'Notes/Work' },
  { id: 'itm_ideas', name: 'Ideas', path: 'Notes/Ideas' },
  { id: 'itm_q4', name: 'Q4', path: 'Notes/Work/Q4' },
];

function makeNote(overrides: Partial<ServerNote> & { id: string; title: string }): ServerNote {
  return {
    name: `${overrides.title}.md`,
    path: `Notes/${overrides.title}.md`,
    rel_path: `${overrides.title}.md`,
    parent_id: 'itm_root',
    note_folder_id: 'itm_root',
    pinned: false,
    size_bytes: 20,
    modified_at: '2026-12-10T10:00:00Z',
    preview_markdown: `${overrides.title} body`,
    tags: [],
    content: `# ${overrides.title}\n\n${overrides.title} body`,
    ...overrides,
  };
}

function seedNotes(): ServerNote[] {
  return [
    makeNote({
      id: 'nte_roadmap',
      title: 'Roadmap',
      parent_id: 'itm_work',
      path: 'Notes/Work/Roadmap.md',
      rel_path: 'Work/Roadmap.md',
      pinned: true,
      modified_at: '2026-12-08T10:00:00Z',
      preview_markdown: 'Ship the **live** Notes list',
      tags: ['work'],
    }),
    makeNote({
      id: 'nte_groceries',
      title: 'Groceries',
      modified_at: '2026-12-19T10:00:00Z',
      preview_markdown: 'Milk, eggs',
      tags: ['home'],
    }),
    makeNote({
      id: 'nte_pitch',
      title: 'Pitch ideas',
      parent_id: 'itm_ideas',
      path: 'Notes/Ideas/Pitch ideas.md',
      rel_path: 'Ideas/Pitch ideas.md',
      modified_at: '2026-12-15T10:00:00Z',
      preview_markdown: 'A calmer inbox',
      tags: ['work/q4'],
    }),
  ];
}

interface FakeServerOptions {
  readonly preferences?: {
    readonly notes_sort?: string;
    readonly notes_layout?: string;
    readonly notes_templates_folder_id?: string;
  };
  readonly capabilities?: readonly string[] | null;
  readonly activeShareCount?: number;
  /** Optional page size for testing infinite scroll pagination on `/api/v1/notes`. */
  readonly pageSize?: number;
  /** Fail `POST /api/v1/drive/trash` with 500 when true. */
  readonly failTrash?: boolean;
  /** Return `202 Accepted` S3 background job from `POST /api/v1/drive/trash` when true. */
  readonly trashAsJob?: boolean;
  /** Adjusts the seeded notes for one test. */
  readonly seed?: (notes: ServerNote[]) => ServerNote[];
}

function createFakeNotesServer(options: FakeServerOptions = {}) {
  const requests: RecordedRequest[] = [];
  let notes = options.seed ? options.seed(seedNotes()) : seedNotes();
  let trash: { id: string; kind: 'file' | 'folder'; original_path: string; expires_at: string; size_bytes: number }[] = [
    {
      id: 'nte_old',
      kind: 'file',
      original_path: 'Notes/Work/Old plan.md',
      expires_at: '2027-01-10T00:00:00Z',
      size_bytes: 5,
    },
    {
      id: 'itm_photo',
      kind: 'file',
      original_path: 'Notes/Work/photo.png',
      expires_at: '2027-01-11T00:00:00Z',
      size_bytes: 5,
    },
  ];
  const trashed = new Map<string, ServerNote>();
  // Like the real server: /notes/folders lists only the registered Note Folder;
  // the folders inside it come from the Drive folder listing.
  let folders = FOLDERS.slice(1).map((folder) => ({
    ...folder,
    parent: folder.path.slice(0, folder.path.lastIndexOf('/')),
  }));
  const folderPathById = (id: string) =>
    id === FOLDERS[0]!.id ? FOLDERS[0]!.path : folders.find((f) => f.id === id)?.path;

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': status >= 400 ? 'application/problem+json' : 'application/json', ...headers },
    });

  const listed = (note: ServerNote): ListedNote => {
    const { tags: _tags, content: _content, ...rest } = note;
    return rest;
  };

  const fakeFetch: typeof fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const text = await request.clone().text();
    const body = text ? (JSON.parse(text) as unknown) : undefined;
    requests.push({ method, path: url.pathname, query: url.searchParams, body, ifMatch: request.headers.get('If-Match') });
    const p = url.pathname;

    if (method === 'GET' && p === '/api/v1/me/preferences') {
      return json({ notes_sort: 'modified', notes_layout: 'comfortable', ...options.preferences });
    }
    if (method === 'GET' && p === '/api/v1/me/capabilities') {
      if (options.capabilities === null) {
        return json({ title: 'Not found', status: 404 }, 404);
      }
      return json({
        capabilities: options.capabilities ?? [MOBILE_CAPABILITIES.NOTES_RECENT_VIEW],
        features: { share_links: true, mail: true },
        limits: {},
      });
    }
    if (method === 'GET' && p === '/api/v1/tags') {
      return json({
        items: [
          { path: 'work', count: 2, note_count: 2, drive_count: 0, task_count: 0 },
          { path: 'home', count: 1, note_count: 1, drive_count: 0, task_count: 0 },
          { path: 'work/q4', count: 1, note_count: 1, drive_count: 0, task_count: 0 },
        ],
      });
    }
    if (method === 'GET' && p === '/api/v1/notes/folders') {
      const counts = new Map<string, number>();
      for (const note of notes) {
        counts.set(note.parent_id!, (counts.get(note.parent_id!) ?? 0) + 1);
      }
      return json({
        items: [FOLDERS[0]],
        note_counts: [...counts.entries()].map(([folder_id, count]) => ({ folder_id, count })),
        pinned_count: notes.filter((note) => note.pinned).length,
      });
    }
    if (method === 'GET' && p === '/api/v1/notes/tags') {
      return json({
        items: [
          { path: 'work', count: 2 },
          { path: 'home', count: 1 },
          { path: 'work/q4', count: 1 },
        ],
        has_more: false,
        next_cursor: null,
      });
    }
    if (method === 'GET' && p === '/api/v1/notes') {
      const view = url.searchParams.get('view');
      const parent = url.searchParams.get('parent_id');
      const pinnedOnly = url.searchParams.get('pinned') === 'true';
      const tags = url.searchParams.getAll('tag').map((tag) => tag.toLowerCase());
      const sort = url.searchParams.get('sort') ?? 'modified';
      const cursor = url.searchParams.get('cursor');
      if (view === 'recent') {
        if (parent || pinnedOnly || tags.length > 0 || url.searchParams.has('sort')) {
          return json({ code: 'invalid_note_view', title: 'Invalid recent query' }, 422);
        }
        const sortedRecent = [...notes].sort(
          (a, b) =>
            Date.parse(b.modified_at) - Date.parse(a.modified_at) ||
            a.title.toLowerCase().localeCompare(b.title.toLowerCase()) ||
            a.id.localeCompare(b.id),
        );
        const start = cursor ? Number(cursor.replace(/^page_/, '')) || 0 : 0;
        const size = options.pageSize ?? sortedRecent.length;
        const slice = sortedRecent.slice(start, start + size);
        const nextOffset = start + slice.length;
        const hasMore = nextOffset < sortedRecent.length;
        return json({
          items: slice.map(listed),
          has_more: hasMore,
          next_cursor: hasMore ? `page_${nextOffset}` : null,
        });
      }
      let items = notes.filter(
        (note) =>
          (!parent || note.parent_id === parent) &&
          (!pinnedOnly || note.pinned) &&
          (tags.length === 0 ||
            note.tags.some((tag) => tags.some((want) => tag === want || tag.startsWith(`${want}/`)))),
      );
      items = [...items].sort((a, b) => {
        if (a.pinned !== b.pinned) {
          return a.pinned ? -1 : 1;
        }
        return sort === 'name' ? a.title.localeCompare(b.title) : b.modified_at.localeCompare(a.modified_at);
      });
      const start = cursor ? Number(cursor.replace(/^page_/, '')) || 0 : 0;
      const size = options.pageSize ?? items.length;
      const slice = items.slice(start, start + size);
      const nextOffset = start + slice.length;
      const hasMore = nextOffset < items.length;
      return json({
        items: slice.map(listed),
        has_more: hasMore,
        next_cursor: hasMore ? `page_${nextOffset}` : null,
      });
    }
    if (method === 'POST' && p === '/api/v1/notes') {
      const created = body as { parent_id?: string; name?: string; content?: string };
      const title = (created.name ?? 'Untitled.md').replace(/\.md$/, '');
      const note = makeNote({
        id: `nte_created_${notes.length}`,
        title,
        parent_id: created.parent_id ?? 'itm_root',
        content: created.content ?? '',
      });
      notes = [...notes, note];
      return json(
        {
          id: note.id,
          title: note.title,
          name: note.name,
          path: note.path,
          rel_path: note.rel_path,
          parent_id: note.parent_id,
          note_folder_id: 'itm_root',
          in_note_folder: true,
          content: note.content,
          etag: `"${note.id}-v1"`,
          modified_at: note.modified_at,
          size_bytes: note.size_bytes,
        },
        201,
        { ETag: `"${note.id}-v1"` },
      );
    }
    const noteMatch = /^\/api\/v1\/notes\/([^/]+)$/.exec(p);
    if (method === 'GET' && noteMatch) {
      const note = notes.find((n) => n.id === noteMatch[1]);
      if (!note) {
        return json({ title: 'Not found', status: 404 }, 404);
      }
      return json(
        {
          id: note.id,
          title: note.title,
          name: note.name,
          path: note.path,
          rel_path: note.rel_path,
          parent_id: note.parent_id,
          note_folder_id: 'itm_root',
          in_note_folder: true,
          content: note.content,
          etag: `"${note.id}-v1"`,
          modified_at: note.modified_at,
          size_bytes: note.size_bytes,
        },
        200,
        { ETag: `"${note.id}-v1"` },
      );
    }
    if (method === 'PATCH' && noteMatch) {
      const name = (body as { name: string }).name;
      notes = notes.map((n) => (n.id === noteMatch[1] ? { ...n, name, title: name.replace(/\.md$/, '') } : n));
      const note = notes.find((n) => n.id === noteMatch[1])!;
      return json({
        id: note.id,
        title: note.title,
        name: note.name,
        path: note.path,
        rel_path: note.rel_path,
        parent_id: note.parent_id,
        note_folder_id: 'itm_root',
        in_note_folder: true,
        content: note.content,
        etag: `"${note.id}-v2"`,
        modified_at: note.modified_at,
        size_bytes: note.size_bytes,
        link_updates: { updated: 0, skipped: 0 },
      });
    }
    if (method === 'PUT' && noteMatch) {
      const content = (body as { content: string }).content;
      notes = notes.map((n) => (n.id === noteMatch[1] ? { ...n, content } : n));
      return json({ id: noteMatch[1], etag: `"${noteMatch[1]}-v2"` });
    }
    const pinMatch = /^\/api\/v1\/notes\/([^/]+)\/pin$/.exec(p);
    if (method === 'PUT' && pinMatch) {
      const pinned = (body as { pinned: boolean }).pinned;
      notes = notes.map((n) => (n.id === pinMatch[1] ? { ...n, pinned } : n));
      return new Response(null, { status: 204 });
    }
    if (method === 'POST' && p === '/api/v1/drive/trash/impact') {
      return json({ active_share_count: options.activeShareCount ?? 0, affected_item_count: 1 });
    }
    if (method === 'POST' && p === '/api/v1/drive/trash') {
      if (options.failTrash) {
        return json({ title: 'Trash failed', detail: 'Trash failed', status: 500 }, 500);
      }
      if (options.trashAsJob) {
        return json({ job_id: 'job_trash_1' }, 202);
      }
      const ids = (body as { item_ids: string[] }).item_ids;
      for (const id of ids) {
        const note = notes.find((n) => n.id === id);
        if (note) {
          trashed.set(id, note);
        }
      }
      notes = notes.filter((n) => !ids.includes(n.id));
      return new Response(null, { status: 204 });
    }
    const restoreMatch = /^\/api\/v1\/drive\/trash\/([^/]+)\/restore$/.exec(p);
    if (method === 'POST' && restoreMatch) {
      const id = restoreMatch[1]!;
      const note = trashed.get(id);
      if (note) {
        notes = [...notes, note];
        trashed.delete(id);
      }
      trash = trash.filter((item) => item.id !== id);
      return json({ item: { id, name: `${id}.md`, path: `Notes/${id}.md` }, path: 'Notes' });
    }
    const trashItemMatch = /^\/api\/v1\/drive\/trash\/([^/]+)$/.exec(p);
    if (method === 'DELETE' && trashItemMatch) {
      trash = trash.filter((item) => item.id !== trashItemMatch[1]);
      return new Response(null, { status: 204 });
    }
    if (method === 'GET' && p === '/api/v1/drive/trash') {
      return json({ items: trash, has_more: false, next_cursor: null, retention_days: 30 });
    }
    if (method === 'POST' && p === '/api/v1/drive/items/transfer') {
      const { item_ids, destination_id } = body as { item_ids: string[]; destination_id: string };
      notes = notes.map((n) => (item_ids.includes(n.id) ? { ...n, parent_id: destination_id } : n));
      return json({ items: [], skipped: 0 });
    }
    if (method === 'GET' && p === '/api/v1/drive/items' && url.searchParams.get('folders_only') === 'true') {
      const parentPath = folderPathById(url.searchParams.get('parent_id') ?? '');
      if (parentPath === undefined) {
        return json({ title: 'Not found', status: 404 }, 404);
      }
      const items = folders
        .filter((f) => f.parent === parentPath)
        .map((f) => ({
          id: f.id,
          name: f.name,
          path: f.path,
          kind: 'folder',
          hidden: false,
          starred: false,
          size_bytes: 0,
          has_subfolders: folders.some((child) => child.parent === f.path),
        }));
      return json({ items, has_more: false, next_cursor: null, breadcrumbs: [] });
    }
    if (method === 'POST' && p === '/api/v1/drive/items/folders') {
      const { name, parent_id } = body as { name: string; parent_id: string };
      const parentPath = folderPathById(parent_id) ?? 'Notes';
      const created = { id: 'itm_new', name, path: `${parentPath}/${name}`, parent: parentPath };
      folders = [...folders, created];
      return json({ id: created.id, name, path: created.path }, 201);
    }
    return json({ title: `Unhandled ${method} ${p}`, status: 404 }, 404);
  };

  const apiClient = createOutpostClient({
    baseUrl: 'https://outpost.example.test',
    fetch: fakeFetch,
    auth: { mode: 'bearer', getAccessToken: async () => 'test-token' },
  });

  return {
    apiClient,
    requests,
    get notes() {
      return notes;
    },
    count: (method: string, pathname: string) =>
      requests.filter((r) => r.method === method && r.path === pathname).length,
  };
}

// -----------------------------------------------------------------------------
// Render helpers
// -----------------------------------------------------------------------------

interface ViewportConfig {
  readonly width: number;
  readonly height: number;
  readonly surface?: SurfaceStyle;
  readonly mode?: 'light' | 'dark';
}

function mockViewport(width: number, height: number) {
  jest.spyOn(Dimensions, 'get').mockReturnValue({ width, height, scale: 2, fontScale: 1 });
  return {
    frame: { x: 0, y: 0, width, height },
    insets: { top: 20, right: 0, bottom: 20, left: 0 },
  };
}

function renderInShell(
  ui: React.ReactElement,
  viewport: ViewportConfig,
  queryClient: QueryClient,
  mobileRuntime?: MobileRuntimeContextValue,
) {
  const metrics = mockViewport(viewport.width, viewport.height);
  const content = (
    <AppShell activeRoute="notes" onNavigate={jest.fn()}>
      {ui}
    </AppShell>
  );
  return render(
    <SafeAreaProvider initialMetrics={metrics}>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider
          initialPaletteId="graphite"
          initialMode={viewport.mode ?? 'light'}
        >
          {mobileRuntime ? (
            <MobileRuntimeProvider value={mobileRuntime}>
              {content}
              <ToastHost />
            </MobileRuntimeProvider>
          ) : (
            <>
              {content}
              <ToastHost />
            </>
          )}
        </ThemeProvider>
      </QueryClientProvider>
    </SafeAreaProvider>,
  );
}

function newQueryClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
}

async function simulatePan(
  testId: string,
  steps: {
    readonly beginX?: number;
    readonly updates?: readonly { readonly translationX: number; readonly velocityX?: number }[];
    readonly end: { readonly translationX: number; readonly velocityX?: number };
  },
) {
  const mod = GestureHandler as unknown as {
    readonly __fireMockPanGesture: (id: string, opts: typeof steps) => void;
  };
  await act(async () => {
    mod.__fireMockPanGesture(testId, steps);
  });
}

const FULL_SWIPE_RIGHT = {
  beginX: 120,
  updates: [{ translationX: 300, velocityX: 400 }],
  end: { translationX: 300, velocityX: 400 },
};
const OPEN_LEFT_TRAY = {
  beginX: 300,
  updates: [{ translationX: -90, velocityX: -200 }],
  end: { translationX: -90, velocityX: -200 },
};

function offlineInput(note: ServerNote): NoteSearchItemInput {
  return {
    noteId: note.id,
    title: note.title,
    name: note.name,
    path: note.path,
    relPath: note.rel_path ?? '',
    parentId: note.parent_id ?? null,
    noteFolderId: 'itm_root',
    inNoteFolder: true,
    pinned: note.pinned,
    tags: note.tags,
    headings: [],
    content: note.content,
    etag: `"${note.id}-v1"`,
    modifiedAt: note.modified_at,
  };
}

function rowOrder(): string[] {
  return screen
    .getAllByTestId(/^note-row-nte_/)
    .map((node) => String(node.props.testID).replace('note-row-', ''));
}

// -----------------------------------------------------------------------------
// Live Notes screen
// -----------------------------------------------------------------------------

describe('NotesScreen (live Notes App)', () => {
  let tempDir: string;
  let cacheStore: CacheStore;

  beforeEach(async () => {
    resetToastStore();
    resetNotesCreateRequests();
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-notes-screen-'));
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    cacheStore = store;
  });

  afterEach(async () => {
    await act(async () => {
      resetToastStore();
    });
    jest.restoreAllMocks();
    onlineManager.setOnline(true);
    await cacheStore.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  function renderNotes(
    viewport: ViewportConfig,
    props: NotesScreenProps,
    queryClient: QueryClient = newQueryClient(),
    mobileRuntime?: MobileRuntimeContextValue,
  ) {
    return renderInShell(
      <NotesScreen cacheStore={cacheStore} {...props} />,
      viewport,
      queryClient,
      mobileRuntime,
    );
  }

  it('lists live notes with pins first, never auto-opens one on a phone, and drives the App Drawer', async () => {
    const server = createFakeNotesServer();
    await cacheStore.setValue(NOTES_LAST_NOTE_KEY, 'nte_groceries');
    const view = await renderNotes({ width: 390, height: 844 }, { apiClient: server.apiClient, isOffline: false });

    await waitFor(() => expect(screen.getByTestId('note-row-nte_groceries')).toBeTruthy());
    expect(rowOrder()).toEqual(['nte_roadmap', 'nte_groceries', 'nte_pitch']);
    expect(screen.getByTestId('note-pin-indicator-nte_roadmap')).toBeTruthy();
    expect(screen.getByTestId('note-preview-nte_roadmap').props.children).toBe('Ship the live Notes list');
    // Phones never auto-open a note, even with a remembered one.
    expect(screen.queryByTestId('note-editor-pane')).toBeNull();
    const firstList = server.requests.find((r) => r.method === 'GET' && r.path === '/api/v1/notes')!;
    expect(firstList.query.get('sort')).toBe('modified');
    expect(firstList.query.get('preview')).toBe('true');

    // App Drawer via the header title caret.
    const picker = within(screen.getByTestId('shell-header-title-slot')).getByTestId('notes-folder-picker');
    await fireEvent.press(picker);
    expect(screen.getByTestId('notes-view-all')).toBeTruthy();
    expect(screen.getByTestId('notes-view-scratchpad')).toBeTruthy();
    expect(screen.getByTestId('notes-view-deleted')).toBeTruthy();
    expect(within(screen.getByTestId('notes-view-deleted')).getByText('Trash')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('notes-view-pinned-count')).toBeTruthy());
    expect(screen.queryByTestId('notes-view-pinned-badge')).toBeNull();
    expect(screen.getByTestId('notes-view-pinned-count').props.children).toBe(1);
    expect(StyleSheet.flatten(screen.getByTestId('notes-view-pinned-count').props.style)).toEqual(
      StyleSheet.flatten(screen.getByTestId('notes-folder-itm_work-count').props.style),
    );
    expect(screen.getByTestId('notes-view-all-count').props.children).toBe(3);
    // Folders inside the Notes folder (not the Notes folder itself) with counts.
    expect(screen.queryByTestId('notes-folder-itm_root')).toBeNull();
    expect(screen.getByTestId('notes-folder-itm_work-count').props.children).toBe(1);
    expect(screen.getByTestId('notes-folder-itm_ideas')).toBeTruthy();
    // Nested folders load level by level from the Drive folder listing.
    expect(screen.getByTestId('notes-folder-itm_q4')).toBeTruthy();
    const subfolderListings = server.requests.filter(
      (r) => r.path === '/api/v1/drive/items' && r.query.get('folders_only') === 'true',
    );
    expect(subfolderListings.map((r) => r.query.get('parent_id')).sort()).toEqual(['itm_root', 'itm_work']);

    // A folder lists only its direct notes, through parent_id + direct.
    await fireEvent.press(screen.getByTestId('notes-folder-itm_work'));
    await waitFor(() => expect(rowOrder()).toEqual(['nte_roadmap']));
    const folderList = server.requests.filter((r) => r.path === '/api/v1/notes').at(-1)!;
    expect(folderList.query.get('parent_id')).toBe('itm_work');
    expect(folderList.query.get('direct')).toBe('true');
    await waitFor(async () => expect(await cacheStore.getValue(NOTES_LAST_SCOPE_KEY)).toBe('itm_work'));

    // #tag multi-select is an OR filter sent as repeated tag params.
    await fireEvent.press(screen.getByTestId('notes-folder-picker'));
    await fireEvent.press(screen.getByTestId('notes-view-all'));
    await fireEvent.press(screen.getByTestId('notes-folder-picker'));
    await waitFor(() => expect(screen.getByTestId('notes-drawer-tag-home')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('notes-drawer-tag-home'));
    await fireEvent.press(screen.getByTestId('notes-drawer-tag-work/q4'));
    await waitFor(() => expect(rowOrder()).toEqual(['nte_groceries', 'nte_pitch']));
    const tagList = server.requests.filter((r) => r.path === '/api/v1/notes').at(-1)!;
    expect(tagList.query.getAll('tag')).toEqual(['home', 'work/q4']);

    // Tapping a note opens it on the phone; Back returns to the list.
    await fireEvent.press(screen.getByTestId('notes-drawer-tags-clear'));
    await waitFor(() => expect(rowOrder()).toEqual(['nte_roadmap', 'nte_groceries', 'nte_pitch']));
    await fireEvent.press(screen.getByTestId('note-row-nte_groceries'));
    await waitFor(() => expect(screen.getByTestId('note-markdown-editor')).toBeTruthy());
    expect(screen.getByTestId('note-title-input').props.value).toBe('Groceries');
    await fireEvent.press(screen.getByTestId('notes-screen-back-button'));
    expect(screen.getByTestId('notes-list-pane')).toBeTruthy();
    await view.unmount();
  });

  it('reopens the last list visited on this device', async () => {
    const server = createFakeNotesServer();
    await cacheStore.setValue(NOTES_LAST_SCOPE_KEY, 'pinned');
    await renderNotes({ width: 390, height: 844 }, { apiClient: server.apiClient, isOffline: false });
    await waitFor(() =>
      expect(within(screen.getByTestId('notes-folder-picker')).getByText('Pinned')).toBeTruthy(),
    );
    await waitFor(() => expect(rowOrder()).toEqual(['nte_roadmap']));
    expect(
      server.requests.some((r) => r.path === '/api/v1/notes' && r.query.get('pinned') === 'true'),
    ).toBe(true);
  });

  it('honors synced notes_sort and compact notes_layout', async () => {
    // Pitch ideas is the newest unpinned note, so name order differs from modified order.
    const server = createFakeNotesServer({
      preferences: { notes_sort: 'name', notes_layout: 'compact' },
      seed: (notes) =>
        notes.map((n) => (n.id === 'nte_pitch' ? { ...n, modified_at: '2026-12-20T10:00:00Z' } : n)),
    });
    await renderNotes({ width: 390, height: 844 }, { apiClient: server.apiClient, isOffline: false });
    await waitFor(() =>
      expect(server.requests.some((r) => r.path === '/api/v1/notes' && r.query.get('sort') === 'name')).toBe(
        true,
      ),
    );
    await waitFor(() => expect(rowOrder()).toEqual(['nte_roadmap', 'nte_groceries', 'nte_pitch']));
    // Compact density drops the preview line.
    expect(screen.queryByTestId('note-preview-nte_groceries')).toBeNull();
  });

  it('swipes right to pin and left to delete with Undo, warning first about live Share Links', async () => {
    const server = createFakeNotesServer({ activeShareCount: 2 });
    const confirmTrashWarning = jest.fn<Promise<boolean>, [{ message: string }]>();
    confirmTrashWarning.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await renderNotes(
      { width: 390, height: 844 },
      { apiClient: server.apiClient, isOffline: false, confirmTrashWarning },
    );
    await waitFor(() => expect(screen.getByTestId('note-row-nte_groceries')).toBeTruthy());

    // Full swipe right pins.
    await simulatePan('note-row-pan-nte_groceries', FULL_SWIPE_RIGHT);
    await waitFor(() =>
      expect(server.requests.some((r) => r.method === 'PUT' && r.path === '/api/v1/notes/nte_groceries/pin')).toBe(
        true,
      ),
    );
    const pinRequest = server.requests.find((r) => r.path === '/api/v1/notes/nte_groceries/pin')!;
    expect(pinRequest.body).toEqual({ pinned: true });
    await waitFor(() => expect(screen.getByTestId('note-pin-indicator-nte_groceries')).toBeTruthy());

    // Swipe left reveals Delete; the Share Link warning can cancel it.
    await simulatePan('note-row-pan-nte_pitch', OPEN_LEFT_TRAY);
    await fireEvent.press(screen.getByTestId('note-swipe-delete-nte_pitch'));
    await waitFor(() => expect(confirmTrashWarning).toHaveBeenCalledTimes(1));
    expect(confirmTrashWarning.mock.calls[0]![0].message).toContain('2 active Share Links');
    expect(server.count('POST', '/api/v1/drive/trash')).toBe(0);

    // Accepting the warning moves it to Trash, with unified Undo toast.
    await simulatePan('note-row-pan-nte_pitch', OPEN_LEFT_TRAY);
    await fireEvent.press(screen.getByTestId('note-swipe-delete-nte_pitch'));
    await waitFor(() =>
      expect(screen.getByTestId('toast-message').props.accessibilityLabel).toBe(
        'Moved "Pitch ideas" to Trash',
      ),
    );
    expect(server.count('POST', '/api/v1/drive/trash')).toBe(1);
    await waitFor(() => expect(screen.queryByTestId('note-row-nte_pitch')).toBeNull());

    await fireEvent.press(screen.getByTestId('toast-action'));
    await waitFor(() => expect(screen.getByTestId('note-row-nte_pitch')).toBeTruthy());
    expect(server.count('POST', '/api/v1/drive/trash/nte_pitch/restore')).toBe(1);
  });

  it('long-press multi-select runs bulk Pin, Move, Tag and Delete via shared BulkActionBar', async () => {
    const server = createFakeNotesServer();
    await renderNotes({ width: 390, height: 844 }, { apiClient: server.apiClient, isOffline: false });
    await waitFor(() => expect(screen.getByTestId('note-row-nte_groceries')).toBeTruthy());

    await fireEvent(screen.getByTestId('note-row-nte_groceries'), 'longPress');
    await fireEvent.press(screen.getByTestId('note-row-nte_pitch'));
    const bar = screen.getByTestId('notes-bulk-bar');
    expect(within(bar).getByText('2 selected')).toBeTruthy();
    expect(screen.getByTestId('notes-bulk-bar-select-all')).toBeTruthy();
    expect(screen.getByTestId('note-select-nte_roadmap')).toBeTruthy();

    // Pin both.
    await fireEvent.press(screen.getByTestId('notes-bulk-pin'));
    await waitFor(() => expect(server.notes.filter((n) => n.pinned).length).toBe(3));
    await waitFor(() => expect(screen.queryByTestId('notes-bulk-bar')).toBeNull());

    // Move one to Ideas.
    await fireEvent(screen.getByTestId('note-row-nte_groceries'), 'longPress');
    await fireEvent.press(screen.getByTestId('notes-bulk-move'));
    await fireEvent.press(screen.getByTestId('notes-bulk-move-folder-itm_ideas'));
    await waitFor(() => expect(server.count('POST', '/api/v1/drive/items/transfer')).toBe(1));
    const transfer = server.requests.find((r) => r.path === '/api/v1/drive/items/transfer')!;
    expect(transfer.body).toEqual({ operation: 'move', destination_id: 'itm_ideas', item_ids: ['nte_groceries'] });

    // Tag adds an inline #tag through an If-Match guarded save.
    await waitFor(() => expect(screen.queryByTestId('notes-bulk-bar')).toBeNull());
    await fireEvent(screen.getByTestId('note-row-nte_groceries'), 'longPress');
    await fireEvent.press(screen.getByTestId('notes-bulk-bar-overflow-trigger'));
    expect(screen.getByTestId('notes-bulk-bar-overflow-sheet-grab-handle')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('notes-bulk-action-tag'));
    await fireEvent.press(await screen.findByTestId('notes-bulk-tag-picker-option-work'));
    await waitFor(() => expect(server.count('PUT', '/api/v1/notes/nte_groceries')).toBe(1));
    const save = server.requests.find((r) => r.method === 'PUT' && r.path === '/api/v1/notes/nte_groceries')!;
    expect(save.ifMatch).toBe('"nte_groceries-v1"');
    expect(save.body).toEqual({ content: '# Groceries\n\nGroceries body\n\n#work\n' });

    // Delete the selection (no Share Links).
    await fireEvent.press(screen.getByTestId('notes-bulk-tag-picker-backdrop'));
    await fireEvent.press(screen.getByTestId('notes-bulk-delete'));
    await waitFor(() => expect(server.count('POST', '/api/v1/drive/trash')).toBe(1));
    expect(server.requests.find((r) => r.path === '/api/v1/drive/trash')!.body).toEqual({
      item_ids: ['nte_groceries'],
    });
    await waitFor(() =>
      expect(screen.getByLabelText('Moved "Groceries" to Trash')).toBeTruthy(),
    );
  });

  it('shows Trash online with Restore and a shared ConfirmSheet for Delete permanently', async () => {
    const server = createFakeNotesServer();
    await renderNotes({ width: 390, height: 844 }, { apiClient: server.apiClient, isOffline: false });
    await waitFor(() => expect(screen.getByTestId('note-row-nte_groceries')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('notes-folder-picker'));
    await fireEvent.press(screen.getByTestId('notes-view-deleted'));

    await waitFor(() => expect(screen.getByTestId('notes-trash-row-nte_old')).toBeTruthy());
    // Attachments deleted alongside notes are left out, like web.
    expect(screen.queryByTestId('notes-trash-row-itm_photo')).toBeNull();
    expect(server.requests.find((r) => r.path === '/api/v1/drive/trash')!.query.get('under')).toBe('Notes');

    await fireEvent.press(screen.getByTestId('notes-trash-delete-nte_old'));
    expect(server.count('DELETE', '/api/v1/drive/trash/nte_old')).toBe(0);
    await waitFor(() => expect(screen.getByTestId('notes-trash-delete-confirm-sheet')).toBeTruthy());
    expect(
      within(screen.getByTestId('notes-trash-delete-confirm-sheet-confirm')).getByText('Delete permanently'),
    ).toBeTruthy();
    await fireEvent.press(screen.getByTestId('notes-trash-delete-confirm-sheet-confirm'));
    await waitFor(() => expect(screen.queryByTestId('notes-trash-row-nte_old')).toBeNull());
    expect(server.count('DELETE', '/api/v1/drive/trash/nte_old')).toBe(1);
  });

  describe('offline', () => {
    let harness: NotesQueueHarness;

    beforeEach(async () => {
      harness = await createNotesQueueHarness();
    });

    afterEach(async () => {
      await harness.cleanup();
    });

    it('reads notes from the offline text store while onlineManager is offline, and queues pin + delete', async () => {
      onlineManager.setOnline(false);
      const notes = seedNotes();
      await upsertNotesOfflineText(cacheStore, notes.map(offlineInput));
      const server = createFakeNotesServer();

      await renderNotes(
        { width: 390, height: 844 },
        {
          apiClient: server.apiClient,
          isOffline: true,
          queueEngine: harness.engine,
          notesStagingStore: harness.notesStagingStore,
          confirmTrashWarning: jest.fn(async () => true),
        },
      );

      await waitFor(() => expect(rowOrder()).toEqual(['nte_roadmap', 'nte_groceries', 'nte_pitch']));
      expect(screen.getByTestId('notes-offline-source')).toBeTruthy();
      expect(screen.getByTestId('note-preview-nte_groceries').props.children).toBe('Groceries body');
      // Nothing went to the network.
      expect(server.requests).toEqual([]);

      // Offline counts and tags come from the store too.
      await fireEvent.press(screen.getByTestId('notes-folder-picker'));
      expect(screen.queryByTestId('notes-view-pinned-badge')).toBeNull();
      expect(screen.getByTestId('notes-view-pinned-count').props.children).toBe(1);
      await fireEvent.press(screen.getByTestId('notes-drawer-tag-work'));
      await waitFor(() => expect(rowOrder()).toEqual(['nte_roadmap', 'nte_pitch']));
      // Folder management needs a connection.
      expect(screen.getByTestId('notes-folder-create-offline').props.children).toBe('Needs connection');
      await fireEvent.press(screen.getByTestId('notes-drawer-tags-clear'));
      await fireEvent.press(screen.getByTestId('notes-folder-picker'));
      await waitFor(() => expect(rowOrder()).toEqual(['nte_roadmap', 'nte_groceries', 'nte_pitch']));

      // Swipe right queues a pin and shows it at once.
      await simulatePan('note-row-pan-nte_groceries', FULL_SWIPE_RIGHT);
      await waitFor(() => expect(screen.getByTestId('note-pin-indicator-nte_groceries')).toBeTruthy());
      const afterPin = await harness.engine.refreshSnapshot();
      expect(afterPin.items.map((item) => item.action)).toContain('notes.note.pin');
      expect((await getOfflineNoteText(cacheStore, 'nte_groceries'))!.pinned).toBe(true);

      // Swipe left queues a delete with `· Offline` toast; Undo cancels it by ID and brings the note back.
      await simulatePan('note-row-pan-nte_pitch', OPEN_LEFT_TRAY);
      await fireEvent.press(screen.getByTestId('note-swipe-delete-nte_pitch'));
      await waitFor(() => expect(screen.queryByTestId('note-row-nte_pitch')).toBeNull());
      await waitFor(() =>
        expect(screen.getByLabelText('Moved "Pitch ideas" to Trash · Offline')).toBeTruthy(),
      );
      const afterDelete = await harness.engine.refreshSnapshot();
      expect(afterDelete.items.map((item) => item.action)).toContain('notes.note.delete');
      await fireEvent.press(screen.getByTestId('toast-action'));
      await waitFor(() => expect(screen.getByTestId('note-row-nte_pitch')).toBeTruthy());
      const afterUndo = await harness.engine.refreshSnapshot();
      expect(afterUndo.items.map((item) => item.action)).not.toContain('notes.note.delete');

      // Bulk Move is online-only.
      await fireEvent(screen.getByTestId('note-row-nte_pitch'), 'longPress');
      expect(screen.getByTestId('notes-bulk-move').props.accessibilityState).toEqual(
        expect.objectContaining({ disabled: true }),
      );
      expect(screen.getByTestId('notes-bulk-bar-subtitle').props.children).toBe('Move: Needs connection');
      await fireEvent.press(screen.getByTestId('notes-bulk-bar-clear'));

      // Recently deleted needs a connection.
      await fireEvent.press(screen.getByTestId('notes-folder-picker'));
      await fireEvent.press(screen.getByTestId('notes-view-deleted'));
      expect(screen.getByTestId('notes-trash-offline').props.children).toBe('Needs connection');
      expect(server.requests).toEqual([]);
    });

    it('builds each offline Tag edit on the last one and stamps queued deletes with their own Share Link count', async () => {
      onlineManager.setOnline(false);
      await upsertNotesOfflineText(cacheStore, seedNotes().map(offlineInput));
      const server = createFakeNotesServer();
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      // Roadmap has two cached active Share Links; Groceries has none cached.
      queryClient.setQueryData(shareLinksQueryKeys.list('nte_roadmap', 'current'), {
        pages: [
          {
            items: [
              { id: 'shr_1', item_id: 'nte_roadmap', status: 'active', revoked_at: null },
              { id: 'shr_2', item_id: 'nte_roadmap', status: 'active', revoked_at: null },
            ],
            has_more: false,
            next_cursor: null,
          },
        ],
        pageParams: [undefined],
      });
      const confirmTrashWarning = jest.fn(async () => true);

      await renderNotes(
        { width: 390, height: 844 },
        {
          apiClient: server.apiClient,
          isOffline: true,
          queueEngine: harness.engine,
          notesStagingStore: harness.notesStagingStore,
          confirmTrashWarning,
        },
        queryClient,
      );
      await waitFor(() => expect(rowOrder()).toEqual(['nte_roadmap', 'nte_groceries', 'nte_pitch']));

      // Two quick tag taps offline: the second builds on the first.
      await fireEvent(screen.getByTestId('note-row-nte_groceries'), 'longPress');
      await fireEvent.press(screen.getByTestId('notes-bulk-bar-overflow-trigger'));
      await fireEvent.press(screen.getByTestId('notes-bulk-action-tag'));
      await fireEvent.press(await screen.findByTestId('notes-bulk-tag-picker-option-work'));
      await fireEvent.press(screen.getByTestId('notes-bulk-tag-picker-option-work/q4'));
      await waitFor(async () =>
        expect((await getOfflineNoteText(cacheStore, 'nte_groceries'))!.tags).toEqual(['home', 'work', 'work/q4']),
      );
      const record = (await getOfflineNoteText(cacheStore, 'nte_groceries'))!;
      expect(record.content).toContain('#work');
      expect(record.content).toContain('#work/q4');
      const saves = (await harness.engine.refreshSnapshot()).items.filter(
        (item) => item.action === 'notes.note.save',
      );
      const lastSave = saves.at(-1)!.payload as { content: string };
      expect(lastSave.content).toBe(record.content);
      await fireEvent.press(screen.getByTestId('notes-bulk-tag-picker-backdrop'));

      // Bulk delete warns once, then each queued delete carries only its own count.
      await fireEvent.press(screen.getByTestId('note-row-nte_roadmap'));
      await fireEvent.press(screen.getByTestId('notes-bulk-delete'));
      await waitFor(() =>
        expect(screen.getByText('Moved 2 notes to Trash · Offline')).toBeTruthy(),
      );
      expect(confirmTrashWarning).toHaveBeenCalledTimes(1);
      const deletes = (await harness.engine.refreshSnapshot()).items
        .filter((item) => item.action === 'notes.note.delete')
        .map((item) => item.payload as { serverNoteId: string; confirmedActiveShareCount: number });
      expect(
        Object.fromEntries(deletes.map((d) => [d.serverNoteId, d.confirmedActiveShareCount])),
      ).toEqual({ nte_groceries: 0, nte_roadmap: 2 });
      expect(server.requests).toEqual([]);

      // Tapping Undo on bulk offline delete cancels BOTH queued delete mutations via cancelItems
      // and restores both notes from cacheStore back into the list.
      await fireEvent.press(screen.getByTestId('toast-action'));
      await waitFor(() => expect(screen.getByTestId('note-row-nte_groceries')).toBeTruthy());
      await waitFor(() => expect(screen.getByTestId('note-row-nte_roadmap')).toBeTruthy());
      const afterBulkUndo = await harness.engine.refreshSnapshot();
      expect(afterBulkUndo.items.filter((item) => item.action === 'notes.note.delete')).toHaveLength(0);
    });

    it('restores via server Trash (onNeedsServerRestore) when an offline delete already landed after reconnect', async () => {
      onlineManager.setOnline(false);
      await upsertNotesOfflineText(cacheStore, seedNotes().map(offlineInput));
      const server = createFakeNotesServer();
      const queryClient = newQueryClient();

      // Custom queueEngine wrapper that simulates the queued delete having already completed
      // on the server by the time the user taps Undo after reconnecting.
      const cancelItemSpy = jest.fn(async (id: string) => ({
        status: 'already_completed' as const,
        id,
      }));
      const proxyQueueEngine = {
        ...harness.engine,
        cancelItem: cancelItemSpy,
      } as typeof harness.engine;

      const view = await renderNotes(
        { width: 390, height: 844 },
        {
          apiClient: server.apiClient,
          isOffline: true,
          queueEngine: proxyQueueEngine,
          notesStagingStore: harness.notesStagingStore,
          confirmTrashWarning: jest.fn(async () => true),
        },
        queryClient,
      );
      await waitFor(() => expect(screen.getByTestId('note-row-nte_pitch')).toBeTruthy());

      // Delete offline -> queued + shows `· Offline` toast with Undo.
      await simulatePan('note-row-pan-nte_pitch', OPEN_LEFT_TRAY);
      await fireEvent.press(screen.getByTestId('note-swipe-delete-nte_pitch'));
      await waitFor(() =>
        expect(screen.getByLabelText('Moved "Pitch ideas" to Trash · Offline')).toBeTruthy(),
      );

      // Reconnect: NotesScreen transitions to online (live ctx has isOffline=false).
      onlineManager.setOnline(true);
      await view.rerender(
        <SafeAreaProvider initialMetrics={mockViewport(390, 844)}>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <AppShell activeRoute="notes" onNavigate={jest.fn()}>
                <NotesScreen
                  cacheStore={cacheStore}
                  apiClient={server.apiClient}
                  isOffline={false}
                  queueEngine={proxyQueueEngine}
                  notesStagingStore={harness.notesStagingStore}
                  confirmTrashWarning={jest.fn(async () => true)}
                />
              </AppShell>
              <ToastHost />
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>,
      );

      // Tap Undo -> cancelItem returns already_completed -> onNeedsServerRestore uses live
      // online ctx and calls POST /api/v1/drive/trash/nte_pitch/restore!
      await fireEvent.press(screen.getByTestId('toast-action'));
      await waitFor(() => expect(cancelItemSpy).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(server.count('POST', '/api/v1/drive/trash/nte_pitch/restore')).toBe(1));
      await waitFor(() => expect(screen.getByTestId('note-row-nte_pitch')).toBeTruthy());
    });
  });

  it.each<[SurfaceStyle, 'light' | 'dark']>([
    ['inset', 'light'],
    ['hybrid', 'dark'],
    ['flat', 'light'],
  ])('shows the list beside the last note on a tablet in %s (%s)', async (surface, mode) => {
    const server = createFakeNotesServer();
    await cacheStore.setValue(NOTES_LAST_NOTE_KEY, 'nte_pitch');
    await renderNotes({ width: 1024, height: 768, surface, mode }, { apiClient: server.apiClient, isOffline: false });

    await waitFor(() => expect(screen.getByTestId('note-row-nte_pitch')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('note-markdown-editor')).toBeTruthy());
    expect(screen.getByTestId('note-title-input').props.value).toBe('Pitch ideas');
    expect(screen.getByTestId('notes-list-pane')).toBeTruthy();
    expect(screen.getByTestId('notes-screen-list-pane')).toBeTruthy();
    expect(screen.getByTestId('notes-screen-detail-pane')).toBeTruthy();
    expect(server.count('GET', '/api/v1/notes/nte_pitch')).toBe(1);

    // The open note is highlighted in the list.
    expect(screen.getByTestId('note-row-nte_pitch').props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true }),
    );
  });

  it('passes the detail target to a custom editor seam', async () => {
    const server = createFakeNotesServer();
    const renderDetailPane = jest.fn(() => null);
    await renderNotes(
      { width: 390, height: 844 },
      { apiClient: server.apiClient, isOffline: false, renderDetailPane },
    );
    await waitFor(() => expect(screen.getByTestId('note-row-nte_roadmap')).toBeTruthy());

    await fireEvent.press(screen.getByTestId('notes-folder-picker'));
    await fireEvent.press(screen.getByTestId('notes-folder-itm_work'));
    await fireEvent.press(screen.getByTestId('notes-new-button'));
    const calls = renderDetailPane.mock.calls as unknown as [{ target: unknown }][];
    expect(calls.at(-1)![0].target).toEqual({ kind: 'new', parent: FOLDERS[1] });

    await fireEvent.press(screen.getByTestId('notes-screen-back-button'));
    await fireEvent.press(screen.getByTestId('notes-folder-picker'));
    await fireEvent.press(screen.getByTestId('notes-view-scratchpad'));
    expect(calls.at(-1)![0].target).toEqual({ kind: 'scratchpad' });
  });

  it('creates a folder inside the Notes folder and keeps it in the drawer after the refetch', async () => {
    const server = createFakeNotesServer();
    await renderNotes({ width: 390, height: 844 }, { apiClient: server.apiClient, isOffline: false });
    await waitFor(() => expect(screen.getByTestId('note-row-nte_roadmap')).toBeTruthy());

    await fireEvent.press(screen.getByTestId('notes-folder-picker'));
    await waitFor(() => expect(screen.getByTestId('notes-folder-itm_work')).toBeTruthy());
    await fireEvent.press(screen.getByTestId('notes-folder-create'));
    await fireEvent.changeText(screen.getByTestId('notes-folder-create-input'), 'Travel');
    await fireEvent(screen.getByTestId('notes-folder-create-input'), 'submitEditing');

    await waitFor(() => expect(server.count('POST', '/api/v1/drive/items/folders')).toBe(1));
    expect(server.requests.find((r) => r.path === '/api/v1/drive/items/folders')!.body).toEqual({
      name: 'Travel',
      parent_id: 'itm_root',
    });
    // The Notes endpoint still lists only the Notes folder; the new folder comes
    // back through the Drive folder listing and stays in the drawer.
    await waitFor(() => expect(screen.getByTestId('notes-folder-itm_new')).toBeTruthy());
    expect(within(screen.getByTestId('notes-folder-itm_new')).getByText('Travel')).toBeTruthy();
  });

  it('+ New shows "Untitled Note", creates nothing until the first character, and lands in the open folder', async () => {
    const server = createFakeNotesServer();
    await renderNotes({ width: 390, height: 844 }, { apiClient: server.apiClient, isOffline: false });
    await waitFor(() => expect(screen.getByTestId('note-row-nte_roadmap')).toBeTruthy());

    await fireEvent.press(screen.getByTestId('notes-folder-picker'));
    await fireEvent.press(screen.getByTestId('notes-folder-itm_work'));
    await fireEvent.press(screen.getByTestId('notes-new-button'));

    const title = await screen.findByTestId('note-title-input');
    expect(title.props.placeholder).toBe('Untitled Note');
    expect(title.props.value).toBe('');
    expect(title.props.autoFocus).toBe(true);
    // Nothing exists on the server until the first character.
    expect(server.count('POST', '/api/v1/notes')).toBe(0);
    // Templates are hidden without a synced Templates folder.
    expect(screen.queryByTestId('note-editor-new-from-template')).toBeNull();

    await fireEvent.changeText(title, 'L');
    await waitFor(() => expect(server.count('POST', '/api/v1/notes')).toBe(1));
    expect(server.requests.find((r) => r.method === 'POST' && r.path === '/api/v1/notes')!.body).toEqual(
      expect.objectContaining({ parent_id: 'itm_work', auto_number: true }),
    );
    // The same editor keeps going; Return renames the new `.md` file to the title.
    await fireEvent.changeText(screen.getByTestId('note-title-input'), 'Launch');
    expect(screen.getByTestId('note-title-input').props.value).toBe('Launch');
    await fireEvent(screen.getByTestId('note-title-input'), 'submitEditing');
    await waitFor(() => expect(server.requests.some((r) => r.method === 'PATCH')).toBe(true));
    expect(server.requests.find((r) => r.method === 'PATCH')!.body).toEqual({ name: 'Launch.md' });
    expect(server.count('POST', '/api/v1/notes')).toBe(1);
    expect(screen.getByTestId('note-title-input').props.value).toBe('Launch');
  });

  it('"New from template" requests open the template sheet only when a Templates folder is set', async () => {
    const withTemplates = createFakeNotesServer({ preferences: { notes_templates_folder_id: 'itm_templates' } });
    const first = await renderNotes({ width: 390, height: 844 }, { apiClient: withTemplates.apiClient, isOffline: false });
    await waitFor(() => expect(screen.getByTestId('note-row-nte_roadmap')).toBeTruthy());
    await waitFor(() => expect(withTemplates.count('GET', '/api/v1/me/preferences')).toBeGreaterThan(0));
    await act(async () => requestNotesNewFromTemplate());
    expect(await screen.findByTestId('note-template-sheet')).toBeTruthy();
    expect(screen.getByText('New from template')).toBeTruthy();
    await first.unmount();

    resetNotesCreateRequests();
    const without = createFakeNotesServer();
    await renderNotes({ width: 390, height: 844 }, { apiClient: without.apiClient, isOffline: false });
    await waitFor(() => expect(screen.getByTestId('note-row-nte_roadmap')).toBeTruthy());
    await act(async () => requestNotesNewFromTemplate());
    // No Templates folder: a plain `+ New` instead.
    expect((await screen.findByTestId('note-title-input')).props.placeholder).toBe('Untitled Note');
    expect(screen.queryByTestId('note-template-sheet')).toBeNull();
  });

  it('an "open Scratchpad" request from Universal Create opens the Scratchpad', async () => {
    resetNotesCreateRequests();
    const server = createFakeNotesServer();
    await renderNotes({ width: 390, height: 844 }, { apiClient: server.apiClient, isOffline: false });
    await waitFor(() => expect(screen.getByTestId('note-row-nte_roadmap')).toBeTruthy());
    expect(screen.queryByTestId('scratchpad-view')).toBeNull();

    await act(async () => requestNotesCreate({ kind: 'open-scratchpad' }));
    expect(await screen.findByTestId('scratchpad-view')).toBeTruthy();
    expect(server.count('POST', '/api/v1/notes')).toBe(0);
  });

  it('a "New from template" request sent before Notes opens waits for synced preferences', async () => {
    resetNotesCreateRequests();
    // Universal Create sends the request first; Notes mounts with preferences not yet read.
    requestNotesNewFromTemplate();
    const server = createFakeNotesServer({ preferences: { notes_templates_folder_id: 'itm_templates' } });
    await renderNotes({ width: 390, height: 844 }, { apiClient: server.apiClient, isOffline: false });
    expect(await screen.findByTestId('note-template-sheet')).toBeTruthy();
    expect(server.count('POST', '/api/v1/notes')).toBe(0);
  });

  // ---------------------------------------------------------------------------
  // #1212: Recent view, BulkActionBar parity, removing swipes, ConfirmSheet & pull-to-refresh
  // ---------------------------------------------------------------------------

  it('places Recent right under All notes, paginates GET /api/v1/notes?view=recent strictly by modified_at DESC without pin boost, and falls back gracefully on older servers', async () => {
    const server = createFakeNotesServer({
      capabilities: [MOBILE_CAPABILITIES.NOTES_RECENT_VIEW],
      pageSize: 2,
    });
    const first = await renderNotes({ width: 390, height: 844 }, { apiClient: server.apiClient, isOffline: false });
    await waitFor(() => expect(rowOrder()).toEqual(['nte_roadmap', 'nte_groceries']));

    // Drawer order: All notes -> Recent -> Pinned -> Scratchpad.
    await fireEvent.press(screen.getByTestId('notes-folder-picker'));
    const navOrder = screen
      .getAllByTestId(/^notes-view-(all|recent|pinned|scratchpad)$/)
      .map((node) => String(node.props.testID));
    expect(navOrder).toEqual([
      'notes-view-all',
      'notes-view-recent',
      'notes-view-pinned',
      'notes-view-scratchpad',
    ]);

    // Selecting Recent calls view=recent without sort/pinned/parent_id and sorts strictly by modified_at DESC.
    await fireEvent.press(screen.getByTestId('notes-view-recent'));
    await waitFor(() =>
      expect(within(screen.getByTestId('notes-folder-picker')).getByText('Recent')).toBeTruthy(),
    );
    await waitFor(() => expect(rowOrder()).toEqual(['nte_groceries', 'nte_pitch']));
    const page1 = server.requests.filter((r) => r.path === '/api/v1/notes' && r.query.get('view') === 'recent')[0]!;
    expect(page1.query.get('sort')).toBeNull();
    expect(page1.query.get('pinned')).toBeNull();
    expect(page1.query.get('parent_id')).toBeNull();

    // Infinite scroll loads page 2 (the older pinned note appears last, never boosted!).
    await fireEvent(screen.getByTestId('notes-flatlist'), 'endReached');
    await waitFor(() => expect(rowOrder()).toEqual(['nte_groceries', 'nte_pitch', 'nte_roadmap']));
    const recentRequests = server.requests.filter(
      (r) => r.path === '/api/v1/notes' && r.query.get('view') === 'recent',
    );
    expect(recentRequests).toHaveLength(2);
    expect(recentRequests[1]!.query.get('cursor')).toBe('page_2');
    await first.unmount();

    // Older server lacking `notes_recent_view`: never sends view=recent, falls back to sort=modified
    // and sorts strictly by modified_at DESC client-side without pin boost.
    const oldServer = createFakeNotesServer({ capabilities: [] });
    await cacheStore.setValue(NOTES_LAST_SCOPE_KEY, 'recent');
    await renderNotes({ width: 390, height: 844 }, { apiClient: oldServer.apiClient, isOffline: false });
    await waitFor(() => expect(rowOrder()).toEqual(['nte_groceries', 'nte_pitch', 'nte_roadmap']));
    expect(
      oldServer.requests.some((r) => r.path === '/api/v1/notes' && r.query.get('view') === 'recent'),
    ).toBe(false);
    expect(
      oldServer.requests.some((r) => r.path === '/api/v1/notes' && r.query.get('sort') === 'modified'),
    ).toBe(true);
  });

  it('migrates NotesBulkBar onto shared BulkActionBar with Select all, no double bottom safe-area inset, single full ⋯ parity, and batch subset', async () => {
    const server = createFakeNotesServer();
    const shareCalls: string[] = [];
    const shareActions: NoteShareActions = {
      shareText: async (title, markdown) => {
        shareCalls.push(`text:${title}:${markdown.length}`);
      },
      shareMarkdownFile: async (fileName, markdown) => {
        shareCalls.push(`md:${fileName}:${markdown.length}`);
      },
      copyText: async (text) => {
        shareCalls.push(`copy:${text}`);
      },
    };
    const navigateToHref = jest.fn();

    await renderNotes(
      { width: 390, height: 844 },
      { apiClient: server.apiClient, isOffline: false, shareActions, navigateToHref },
    );
    await waitFor(() => expect(screen.getByTestId('note-row-nte_groceries')).toBeTruthy());

    // Single selection (1 note): verify bottom chrome inset (no double insets.bottom=20 above BottomTabBar).
    await fireEvent(screen.getByTestId('note-row-nte_groceries'), 'longPress');
    const bar = screen.getByTestId('notes-bulk-bar');
    const barStyle = StyleSheet.flatten(bar.props.style);
    // Inside AppShell on phone (BottomTabBar consumes bottom safe area), BulkActionBar uses standard 8pt padding, not 20pt.
    expect(barStyle.paddingBottom).toBeLessThan(20);

    // Single selection exposes full ⋯ parity: Pin, Move, Delete on bar + Share, Add to Tasks, Tag…, Show in Drive, Rename, Duplicate in ⋯.
    expect(screen.getByTestId('notes-bulk-pin')).toBeTruthy();
    expect(screen.getByTestId('notes-bulk-move')).toBeTruthy();
    expect(screen.getByTestId('notes-bulk-delete')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('notes-bulk-bar-overflow-trigger'));
    expect(screen.getByTestId('notes-bulk-action-share')).toBeTruthy();
    expect(screen.getByTestId('notes-bulk-action-add-to-tasks')).toBeTruthy();
    expect(screen.getByTestId('notes-bulk-action-tag')).toBeTruthy();
    expect(screen.getByTestId('notes-bulk-action-show-in-drive')).toBeTruthy();
    expect(screen.getByTestId('notes-bulk-action-rename')).toBeTruthy();
    expect(screen.getByTestId('notes-bulk-action-duplicate')).toBeTruthy();

    // Share -> Share Link / Share as text / Share .md file.
    await fireEvent.press(screen.getByTestId('notes-bulk-action-share'));
    expect(screen.getByTestId('notes-bulk-share-link')).toBeTruthy();
    expect(screen.getByTestId('notes-bulk-share-text')).toBeTruthy();
    expect(screen.getByTestId('notes-bulk-share-md')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('notes-bulk-share-text'));
    await waitFor(() => expect(shareCalls).toEqual([`text:Groceries:${'# Groceries\n\nGroceries body'.length}`]));

    // Rename single note via SwipeDismissSheet.
    await fireEvent.press(screen.getByTestId('notes-bulk-bar-overflow-trigger'));
    await fireEvent.press(screen.getByTestId('notes-bulk-action-rename'));
    await fireEvent.changeText(await screen.findByTestId('notes-bulk-rename-input'), 'Weekly Groceries');
    await fireEvent.press(screen.getByTestId('notes-bulk-rename-save'));
    await waitFor(() =>
      expect(server.requests.some((r) => r.method === 'PATCH' && r.path === '/api/v1/notes/nte_groceries')).toBe(
        true,
      ),
    );
    expect(server.requests.find((r) => r.method === 'PATCH')!.body).toEqual({ name: 'Weekly Groceries.md' });

    // Select all & batch subset (2+ notes): narrows cleanly to Pin, Move, Tag…, Delete (no single-only items).
    await fireEvent(screen.getByTestId('note-row-nte_groceries'), 'longPress');
    await fireEvent.press(screen.getByTestId('notes-bulk-bar-select-all'));
    expect(within(screen.getByTestId('notes-bulk-bar')).getByText('3 selected')).toBeTruthy();
    expect(screen.queryByTestId('notes-bulk-bar-select-all')).toBeNull();
    await fireEvent.press(screen.getByTestId('notes-bulk-bar-overflow-trigger'));
    expect(screen.getByTestId('notes-bulk-action-tag')).toBeTruthy();
    expect(screen.queryByTestId('notes-bulk-action-share')).toBeNull();
    expect(screen.queryByTestId('notes-bulk-action-add-to-tasks')).toBeNull();
    expect(screen.queryByTestId('notes-bulk-action-show-in-drive')).toBeNull();
    expect(screen.queryByTestId('notes-bulk-action-rename')).toBeNull();
    expect(screen.queryByTestId('notes-bulk-action-duplicate')).toBeNull();
    await fireEvent.press(screen.getByTestId('notes-bulk-bar-overflow-close'));
    await fireEvent.press(screen.getByTestId('notes-bulk-bar-clear'));

    // Single selection Show in Drive and Duplicate.
    await fireEvent(screen.getByTestId('note-row-nte_pitch'), 'longPress');
    await fireEvent.press(screen.getByTestId('notes-bulk-bar-overflow-trigger'));
    await fireEvent.press(screen.getByTestId('notes-bulk-action-show-in-drive'));
    expect(navigateToHref).toHaveBeenCalledWith(
      buildDriveFolderHref({ folderId: 'itm_ideas', selectItemId: 'nte_pitch' }),
    );

    await fireEvent(screen.getByTestId('note-row-nte_pitch'), 'longPress');
    await fireEvent.press(screen.getByTestId('notes-bulk-bar-overflow-trigger'));
    await fireEvent.press(screen.getByTestId('notes-bulk-action-duplicate'));
    await waitFor(() => expect(server.count('POST', '/api/v1/notes')).toBe(1));
    expect(server.requests.find((r) => r.method === 'POST' && r.path === '/api/v1/notes')!.body).toEqual(
      expect.objectContaining({ parent_id: 'itm_ideas', name: 'Pitch ideas copy.md', auto_number: true }),
    );
  });

  it('uses shared ConfirmSheet (never Alert.alert) and removing-swipe collapse that restores on cancel or server failure', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert');
    const serverWithShares = createFakeNotesServer({ activeShareCount: 2 });
    const first = await renderNotes(
      { width: 390, height: 844 },
      { apiClient: serverWithShares.apiClient, isOffline: false },
    );
    await waitFor(() => expect(screen.getByTestId('note-row-nte_pitch')).toBeTruthy());

    // Measure row height so removing-swipe runs both exit and height-collapse phases.
    await fireEvent(screen.getByTestId('note-swipe-row-nte_pitch'), 'layout', {
      nativeEvent: { layout: { width: 390, height: 64 } },
    });
    // Full swipe left triggers removing-swipe Delete -> opens ConfirmSheet (never Alert.alert).
    await simulatePan('note-row-pan-nte_pitch', {
      beginX: 300,
      updates: [{ translationX: -280, velocityX: -500 }],
      end: { translationX: -280, velocityX: -500 },
    });
    await waitFor(() => expect(screen.getByTestId('notes-trash-confirm')).toBeTruthy());
    expect(alertSpy).not.toHaveBeenCalled();

    // Cancelling returns false -> SwipeableRow restores the row cleanly (height not collapsed to 0).
    await fireEvent.press(screen.getByTestId('notes-trash-confirm-cancel'));
    await waitFor(() => expect(screen.queryByTestId('notes-trash-confirm')).toBeNull());
    expect(screen.getByTestId('note-row-nte_pitch')).toBeTruthy();
    const restoredStyle = StyleSheet.flatten(screen.getByTestId('note-swipe-row-nte_pitch').props.style);
    expect(restoredStyle.height).not.toBe(0);
    await first.unmount();

    // Server 500 on Delete -> returns false -> restores row and shows error toast.
    const failingServer = createFakeNotesServer({ failTrash: true });
    await renderNotes({ width: 390, height: 844 }, { apiClient: failingServer.apiClient, isOffline: false });
    await waitFor(() => expect(screen.getByTestId('note-row-nte_pitch')).toBeTruthy());
    await fireEvent(screen.getByTestId('note-swipe-row-nte_pitch'), 'layout', {
      nativeEvent: { layout: { width: 390, height: 64 } },
    });
    await simulatePan('note-row-pan-nte_pitch', {
      beginX: 300,
      updates: [{ translationX: -280, velocityX: -500 }],
      end: { translationX: -280, velocityX: -500 },
    });
    await waitFor(() => expect(screen.getByText('Trash failed')).toBeTruthy());
    expect(screen.getByTestId('note-row-nte_pitch')).toBeTruthy();
    const afterFailStyle = StyleSheet.flatten(screen.getByTestId('note-swipe-row-nte_pitch').props.style);
    expect(afterFailStyle.height).not.toBe(0);
  });

  it('restores a swipe-deleted row on 202 S3 job and omits Undo on 202 folder deletes', async () => {
    const jobServer = createFakeNotesServer({ trashAsJob: true });
    await renderNotes({ width: 390, height: 844 }, { apiClient: jobServer.apiClient, isOffline: false });
    await waitFor(() => expect(screen.getByTestId('note-row-nte_pitch')).toBeTruthy());

    await fireEvent(screen.getByTestId('note-swipe-row-nte_pitch'), 'layout', {
      nativeEvent: { layout: { width: 390, height: 64 } },
    });
    await simulatePan('note-row-pan-nte_pitch', {
      beginX: 300,
      updates: [{ translationX: -280, velocityX: -500 }],
      end: { translationX: -280, velocityX: -500 },
    });

    await waitFor(() =>
      expect(screen.getByText('Moving "Pitch ideas" to Trash…')).toBeTruthy(),
    );
    expect(screen.queryByTestId('toast-action')).toBeNull();
    // Row is restored (not left collapsed at height 0 while the S3 job runs).
    const afterJobStyle = StyleSheet.flatten(screen.getByTestId('note-swipe-row-nte_pitch').props.style);
    expect(afterJobStyle.height).not.toBe(0);

    // Folder delete returning 202 also shows ADR-0038 moving-to-Trash notice with NO Undo.
    await act(async () => resetToastStore());
    await fireEvent.press(screen.getByTestId('notes-folder-picker'));
    await fireEvent(screen.getByTestId('notes-folder-itm_ideas'), 'longPress');
    await fireEvent.press(screen.getByTestId('notes-folder-delete-itm_ideas'));
    await waitFor(() =>
      expect(screen.getByText('Moving "Ideas" to Trash…')).toBeTruthy(),
    );
    expect(screen.queryByTestId('toast-action')).toBeNull();
  });

  it('wires Notes pull-to-refresh through shared usePullToRefresh to trigger live syncEngine catch-up and queue flush', async () => {
    const server = createFakeNotesServer();
    const syncEngine = {
      getSnapshot: jest.fn(() => ({ sseState: 'connected' })),
      subscribe: jest.fn(() => () => undefined),
      subscribeEvents: jest.fn(() => () => undefined),
      triggerSyncNow: jest.fn(),
      catchUpNow: jest.fn(async () => ({
        status: 'caught_up' as const,
        previousCursor: '1',
        cursor: '2',
        changesApplied: 0,
        pagesFetched: 1,
        changes: [],
      })),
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

    await renderNotes(
      { width: 390, height: 844 },
      { apiClient: server.apiClient, isOffline: false },
      newQueryClient(),
      mobileRuntime,
    );
    await waitFor(() => expect(screen.getByTestId('note-row-nte_groceries')).toBeTruthy());
    const listFetchesBefore = server.count('GET', '/api/v1/notes');

    const flatList = screen.getByTestId('notes-flatlist');
    const refreshControl = flatList.props.refreshControl as React.ReactElement<{ onRefresh: () => void }>;
    await act(async () => {
      refreshControl.props.onRefresh();
    });

    await waitFor(() => expect(syncEngine.catchUpNow).toHaveBeenCalledTimes(1));
    expect(syncEngine.triggerSyncNow).not.toHaveBeenCalled();
    expect(queueEngine.flush).toHaveBeenCalledWith({ ignoreBackoff: true });
    await waitFor(() => expect(server.count('GET', '/api/v1/notes')).toBeGreaterThan(listFetchesBefore));
  });

  it('opens Notes list and folders instantaneously from cache.db even when online, then reconciles quietly once the server responds (#1331)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-notes-instant-list-'));
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(dir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    let releaseLiveRequests: (() => void) | undefined;
    try {
      await cacheStore.setValue(NOTES_FOLDERS_SNAPSHOT_KEY, {
        items: [
          { id: 'itm_notes', name: 'Notes', path: 'Notes' },
          { id: 'itm_ideas', name: 'Ideas', path: 'Notes/Ideas' },
        ],
        note_counts: [
          { folder_id: 'itm_notes', count: 1 },
          { folder_id: 'itm_ideas', count: 1 },
        ],
        pinned_count: 1,
      });
      await upsertNotesOfflineText(cacheStore, [
        {
          noteId: 'nte_cached_1',
          title: 'Cached Draft',
          name: 'Cached Draft.md',
          path: 'Notes/Cached Draft.md',
          relPath: 'Cached Draft.md',
          parentId: 'itm_notes',
          noteFolderId: 'itm_notes',
          inNoteFolder: true,
          pinned: true,
          tags: ['cached'],
          content: 'Cached preview line',
          etag: '"e1"',
          modifiedAt: '2026-12-20T09:00:00Z',
        },
        {
          noteId: 'nte_cached_2',
          title: 'Cached Idea',
          name: 'Cached Idea.md',
          path: 'Notes/Ideas/Cached Idea.md',
          relPath: 'Ideas/Cached Idea.md',
          parentId: 'itm_ideas',
          noteFolderId: 'itm_notes',
          inNoteFolder: true,
          pinned: false,
          tags: ['idea'],
          content: 'Idea preview',
          etag: '"e2"',
          modifiedAt: '2026-12-19T09:00:00Z',
        },
      ]);

      const server = createFakeNotesServer();
      const gate = new Promise<void>((resolve) => {
        releaseLiveRequests = resolve;
      });
      const gatedApiClient = {
        ...server.apiClient,
        GET: jest.fn(async (route: string, init?: unknown) => {
          if (route === '/api/v1/notes' || route === '/api/v1/notes/folders') {
            await gate;
          }
          return (server.apiClient.GET as (r: string, i?: unknown) => Promise<unknown>)(route, init);
        }),
      } as unknown as NotesScreenProps['apiClient'];

      await renderNotes(
        { width: 390, height: 844 },
        { apiClient: gatedApiClient, cacheStore, isOffline: false },
      );

      // Cached rows appear immediately even though online GET /api/v1/notes & /notes/folders are still pending!
      await waitFor(() => expect(screen.getByTestId('note-row-nte_cached_1')).toBeTruthy());
      expect(screen.getByTestId('note-row-nte_cached_2')).toBeTruthy();

      // Release network requests -> live server rows quietly replace cached list!
      releaseLiveRequests?.();
      await waitFor(() => expect(screen.getByTestId('note-row-nte_groceries')).toBeTruthy());
      expect(screen.getByTestId('note-row-nte_pitch')).toBeTruthy();
    } finally {
      releaseLiveRequests?.();
      await cacheStore.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not flash a false empty state for an undownloaded folder while online list fetch is still pending (L4)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-notes-undownloaded-folder-'));
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(dir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    let releaseFolderList: (() => void) | undefined;
    try {
      await cacheStore.setValue(NOTES_FOLDERS_SNAPSHOT_KEY, {
        items: [
          { id: 'itm_notes', name: 'Notes', path: 'Notes' },
          { id: 'itm_ideas', name: 'Ideas', path: 'Notes/Ideas' },
        ],
        note_counts: [
          { folder_id: 'itm_notes', count: 1 },
          { folder_id: 'itm_ideas', count: 1 },
        ],
        pinned_count: 0,
      });
      // Only root note is cached; `itm_ideas` has no downloaded notes in `cache.db` yet.
      await upsertNotesOfflineText(cacheStore, [
        {
          noteId: 'nte_cached_root',
          title: 'Root Note',
          name: 'Root Note.md',
          path: 'Notes/Root Note.md',
          relPath: 'Root Note.md',
          parentId: 'itm_notes',
          noteFolderId: 'itm_notes',
          inNoteFolder: true,
          pinned: false,
          tags: [],
          content: 'Root body',
          etag: '"e1"',
          modifiedAt: '2026-12-20T09:00:00Z',
        },
      ]);

      const server = createFakeNotesServer();
      const folderGate = new Promise<void>((resolve) => {
        releaseFolderList = resolve;
      });
      const gatedApiClient = {
        ...server.apiClient,
        GET: jest.fn(async (route: string, init?: { params?: { query?: { parent_id?: string } } }) => {
          if (route === '/api/v1/notes' && init?.params?.query?.parent_id === 'itm_ideas') {
            await folderGate;
          }
          return (server.apiClient.GET as (r: string, i?: unknown) => Promise<unknown>)(route, init);
        }),
      } as unknown as NotesScreenProps['apiClient'];

      await renderNotes(
        { width: 390, height: 844 },
        { apiClient: gatedApiClient, cacheStore, isOffline: false },
      );
      await waitFor(() => expect(screen.getByTestId('note-row-nte_groceries')).toBeTruthy());

      // Switch to `Ideas` folder whose notes aren't in cache.db yet: should stay loading (no false empty state).
      await fireEvent.press(screen.getByTestId('notes-folder-picker'));
      await fireEvent.press(screen.getByTestId('notes-folder-itm_ideas'));
      await waitFor(() => expect(screen.queryByTestId('notes-empty-state')).toBeNull());

      releaseFolderList?.();
      await waitFor(() => expect(screen.getByTestId('note-row-nte_pitch')).toBeTruthy());
    } finally {
      releaseFolderList?.();
      await cacheStore.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
