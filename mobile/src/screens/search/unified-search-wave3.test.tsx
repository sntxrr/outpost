import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import {
  getOverlayDetailStack,
  OverlayDetailHost,
  registerOverlayDetailRenderer,
  resetLinkRouter,
} from '@/navigation';
import {
  listRecentOpenedItems,
  openCacheDatabase,
  upsertCalendarSearchItems,
  upsertDriveSearchItems,
  upsertMailSearchItems,
  upsertNotesOfflineText,
  type CacheStore,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { ThemeProvider } from '@/theme';

import { resetUnifiedSearchBus } from './search-bus';
import { UnifiedSearchScreen } from './UnifiedSearchScreen';

jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(async () => true) }));
jest.mock('expo-sharing', () => ({
  isAvailableAsync: jest.fn(async () => true),
  shareAsync: jest.fn(async () => undefined),
}));
jest.mock('expo-print', () => ({ printAsync: jest.fn(async () => undefined) }));

function createTestQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false, gcTime: 0 },
    },
  });
}

function setViewport(width: number, height: number) {
  jest.spyOn(Dimensions, 'get').mockReturnValue({ width, height, scale: 2, fontScale: 1 });
  return {
    frame: { x: 0, y: 0, width, height },
    insets: { top: 20, right: 0, bottom: 20, left: 0 },
  };
}

const NOTE_HITS = [
  {
    id: 'itm_note_kyoto',
    note_folder_id: 'itm_notes',
    title: 'Kyoto trip',
    path: 'Notes/Travel/Kyoto trip.md',
    title_highlight: { text: 'Kyoto trip', spans: [] },
    path_highlight: { text: 'Notes/Travel/Kyoto trip.md', spans: [] },
    snippet: { text: 'Book the river boat on day two', spans: [{ start: 15, end: 19 }] },
    tags: ['travel', 'japan'],
    modified_at: '2026-12-10T09:00:00Z',
  },
  {
    id: 'itm_note_dock',
    note_folder_id: 'itm_notes',
    title: 'Dock repairs',
    path: 'Notes/Home/Dock repairs.md',
    title_highlight: { text: 'Dock repairs', spans: [] },
    path_highlight: { text: 'Notes/Home/Dock repairs.md', spans: [] },
    snippet: { text: 'Boat ramp quote from Sam', spans: [{ start: 0, end: 4 }] },
    tags: ['home'],
    modified_at: '2026-12-12T09:00:00Z',
  },
];

const DRIVE_HITS = [
  {
    id: 'itm_file_manifest',
    parent_id: 'itm_dir_travel',
    name: 'boat-manifest.pdf',
    kind: 'file',
    size_bytes: 48_000,
    path: 'Travel/boat-manifest.pdf',
    media_category: 'pdf',
    media_type: 'application/pdf',
    extension: 'pdf',
    starred: true,
    hidden: false,
    in_trash: false,
    name_highlight: { text: 'boat-manifest.pdf', spans: [{ start: 0, end: 4 }] },
    path_highlight: { text: 'Travel/boat-manifest.pdf', spans: [] },
    tags: ['travel'],
    modified_at: '2026-12-11T09:00:00Z',
  },
  {
    id: 'itm_dir_boats',
    parent_id: 'itm_root',
    name: 'Boats',
    kind: 'folder',
    size_bytes: 0,
    path: 'Boats',
    media_category: 'folder',
    media_type: '',
    extension: '',
    starred: false,
    hidden: false,
    in_trash: false,
    name_highlight: { text: 'Boats', spans: [{ start: 0, end: 4 }] },
    path_highlight: { text: 'Boats', spans: [] },
    tags: [],
    modified_at: '2026-12-09T09:00:00Z',
  },
];

function createWave3ApiClient() {
  const getCalls: { url: string; query: Record<string, unknown> }[] = [];
  const client = {
    GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
      const query = opts?.params?.query ?? {};
      getCalls.push({ url, query });
      if (url === '/api/v1/notes/search') {
        const tag = Array.isArray(query.tag) ? String(query.tag[0]) : null;
        const items = tag ? NOTE_HITS.filter((n) => n.tags.includes(tag)) : NOTE_HITS;
        return {
          data: { items, has_more: false, next_cursor: null, total_count: items.length },
          response: new Response(null, { status: 200 }),
        };
      }
      if (url === '/api/v1/notes/tags') {
        return {
          data: {
            items: [
              { path: 'travel', count: 4 },
              { path: 'home', count: 2 },
            ],
            has_more: false,
            next_cursor: null,
          },
          response: new Response(null, { status: 200 }),
        };
      }
      if (url === '/api/v1/drive/search') {
        let items = DRIVE_HITS;
        if (String(query.q ?? '').includes('is:starred')) {
          items = items.filter((d) => d.starred);
        }
        if (query.type) {
          items = items.filter((d) => d.media_category === query.type);
        }
        return {
          data: { items, has_more: false, next_cursor: null, total_count: items.length },
          response: new Response(null, { status: 200 }),
        };
      }
      if (url === '/api/v1/mail/accounts') {
        return { data: { accounts: [] }, response: new Response(null, { status: 200 }) };
      }
      if (url === '/api/v1/address-books') {
        return { data: { address_books: [] }, response: new Response(null, { status: 200 }) };
      }
      if (url === '/api/v1/tasks/columns') {
        return { data: { items: [] }, response: new Response(null, { status: 200 }) };
      }
      return {
        data: { items: [], has_more: false, next_cursor: null, total_count: 0 },
        response: new Response(null, { status: 200 }),
      };
    }),
    POST: jest.fn(async () => ({
      data: { items: [] },
      response: new Response(null, { status: 200 }),
    })),
  } as unknown as OutpostApiClient;
  return { client, getCalls };
}

async function renderSearch(
  props: Partial<React.ComponentProps<typeof UnifiedSearchScreen>> & {
    readonly cacheStore: CacheStore | null;
  },
  viewport: { width: number; height: number } = { width: 390, height: 844 },
) {
  const initialMetrics = setViewport(viewport.width, viewport.height);
  const qc = createTestQueryClient();
  await render(
    <QueryClientProvider client={qc}>
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <View style={{ flex: 1 }}>
            <UnifiedSearchScreen
              initialScope="all"
              accounts={[]}
              addressBooks={[]}
              groupsByBook={{}}
              calendars={[]}
              taskStages={[]}
              today="2026-12-17"
              timezone="UTC"
              debounceMs={0}
              onClose={jest.fn()}
              {...props}
            />
            <OverlayDetailHost />
          </View>
        </ThemeProvider>
      </SafeAreaProvider>
    </QueryClientProvider>,
  );
  return qc;
}

describe('Wave 3 Unified Search: Notes & Drive (#1158)', () => {
  let tempDir: string;
  let cacheStore: CacheStore;

  beforeEach(async () => {
    resetLinkRouter();
    resetUnifiedSearchBus();
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-unified-search-w3-'));
    const opened = await openCacheDatabase({
      driver: createNodeSqliteDriver(),
      dbPath: path.join(tempDir, 'cache.db'),
    });
    cacheStore = opened.store;
  });

  afterEach(async () => {
    await cleanup();
    await act(async () => {
      onlineManager.setOnline(true);
    });
    resetLinkRouter();
    resetUnifiedSearchBus();
    jest.restoreAllMocks();
    await cacheStore.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('searches Notes with tag and sort chips and Drive with file type and Starred chips, online', async () => {
    const { client, getCalls } = createWave3ApiClient();
    await renderSearch({ apiClient: client, cacheStore });

    // All six App scopes are offered.
    for (const scopeId of ['all', 'email', 'contacts', 'calendar', 'tasks', 'notes', 'drive']) {
      expect(screen.getByTestId(`unified-search-scope-${scopeId}`)).toBeTruthy();
    }

    await fireEvent.changeText(screen.getByTestId('unified-search-input'), 'boat');

    // All scope fans out to Notes and Drive alongside the other Apps.
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-section-notes')).toBeTruthy();
      expect(screen.getByTestId('unified-search-section-drive')).toBeTruthy();
      expect(screen.getByTestId('unified-search-note-hit-itm_note_kyoto')).toBeTruthy();
      expect(screen.getByTestId('unified-search-drive-hit-itm_file_manifest')).toBeTruthy();
    });
    expect(screen.getByText('Book the river boat on day two')).toBeTruthy();

    // Notes scope: tag chips come from the results, sort chips map to the server sort.
    await fireEvent.press(screen.getByTestId('unified-search-see-all-notes'));
    expect(screen.getByTestId('unified-search-scope-notes').props.accessibilityState?.selected).toBe(true);
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-filter-note-tag-travel')).toBeTruthy();
      expect(screen.getByTestId('unified-search-filter-note-tag-home')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('unified-search-filter-note-tag-travel'));
    await waitFor(() => {
      expect(screen.queryByTestId('unified-search-note-hit-itm_note_dock')).toBeNull();
      expect(screen.getByTestId('unified-search-note-hit-itm_note_kyoto')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('unified-search-filter-note-sort-newest'));
    await waitFor(() => {
      expect(
        getCalls.some(
          (c) =>
            c.url === '/api/v1/notes/search' &&
            c.query.sort === 'newest' &&
            Array.isArray(c.query.tag) &&
            c.query.tag[0] === 'travel',
        ),
      ).toBe(true);
    });

    // Drive scope: file type + Starred chips, and a chip alone (no text) still searches.
    await fireEvent.press(screen.getByTestId('unified-search-scope-drive'));
    await fireEvent.changeText(screen.getByTestId('unified-search-input'), '');
    await fireEvent.press(screen.getByTestId('unified-search-filter-drive-starred'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-drive-hit-itm_file_manifest')).toBeTruthy();
      expect(screen.queryByTestId('unified-search-drive-hit-itm_dir_boats')).toBeNull();
    });
    await fireEvent.press(screen.getByTestId('unified-search-filter-drive-starred'));
    await fireEvent.press(screen.getByTestId('unified-search-filter-drive-type-folder'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-drive-hit-itm_dir_boats')).toBeTruthy();
      expect(screen.queryByTestId('unified-search-drive-hit-itm_file_manifest')).toBeNull();
    });
    expect(
      getCalls.some(
        (c) => c.url === '/api/v1/drive/search' && c.query.type === 'folder' && c.query.q === undefined,
      ),
    ).toBe(true);
  });

  it('offers the Workspace tags in the Notes scope before anything is typed, and a tag alone searches', async () => {
    const { client, getCalls } = createWave3ApiClient();
    await renderSearch({ apiClient: client, cacheStore });

    await fireEvent.press(screen.getByTestId('unified-search-scope-notes'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-filter-note-tag-travel')).toBeTruthy();
      expect(screen.getByTestId('unified-search-filter-note-tag-home')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('unified-search-filter-note-tag-travel'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-note-hit-itm_note_kyoto')).toBeTruthy();
    });
    expect(
      getCalls.some(
        (c) =>
          c.url === '/api/v1/notes/search' &&
          c.query.q === undefined &&
          Array.isArray(c.query.tag) &&
          c.query.tag[0] === 'travel',
      ),
    ).toBe(true);
  });

  it('opens Note and Drive results through the in-app overlay stack and records them as recently opened', async () => {
    const { client } = createWave3ApiClient();
    const onClose = jest.fn();
    registerOverlayDetailRenderer('note', ({ target }) => (
      <Text testID={`note-overlay-${target.id}`}>{target.id}</Text>
    ));
    registerOverlayDetailRenderer('drive-file', ({ target }) => (
      <Text testID={`drive-overlay-${target.id}`}>{`${target.id}|${target.isFolder ? 'folder' : 'file'}`}</Text>
    ));

    // Tablet: the overlay opens above search, so search stays open underneath.
    await renderSearch({ apiClient: client, cacheStore, onClose }, { width: 1180, height: 820 });
    await fireEvent.changeText(screen.getByTestId('unified-search-input'), 'boat');
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-note-hit-itm_note_kyoto')).toBeTruthy();
    });

    await fireEvent.press(screen.getByTestId('unified-search-note-hit-itm_note_kyoto'));
    await waitFor(() => {
      expect(screen.getByTestId('note-overlay-itm_note_kyoto')).toBeTruthy();
    });
    expect(getOverlayDetailStack().at(-1)?.target).toMatchObject({ kind: 'note', id: 'itm_note_kyoto' });
    expect(onClose).not.toHaveBeenCalled();

    // Tablet overlays are a centered sheet closed with its X button.
    await fireEvent.press(screen.getByTestId('overlay-detail-close-button'));
    await fireEvent.press(screen.getByTestId('unified-search-drive-hit-itm_dir_boats'));
    await waitFor(() => {
      expect(screen.getByTestId('drive-overlay-itm_dir_boats')).toBeTruthy();
    });
    expect(screen.getByText('itm_dir_boats|folder')).toBeTruthy();

    await waitFor(async () => {
      const opened = await listRecentOpenedItems(cacheStore, { limit: 10 });
      expect(opened.map((o) => `${o.pillar}:${o.itemId}`)).toEqual([
        'drive:itm_dir_boats',
        'notes:itm_note_kyoto',
      ]);
    });
  });

  it('searches this device while TanStack Query is offline: Mail snippets, Note text and Drive names all match', async () => {
    const { client, getCalls } = createWave3ApiClient();
    await upsertMailSearchItems(cacheStore, [
      {
        messageId: 'msg_ferry',
        threadId: 'thr_ferry',
        accountId: 'acc_work',
        folderId: 'mfl_inbox',
        subject: 'Saturday plans',
        senderName: 'Jun Park',
        senderAddress: 'jun@example.test',
        snippet: 'Bring your luggage to the boat by nine',
        date: '2026-12-15T09:00:00Z',
        isRead: true,
        isStarred: false,
        hasAttachments: false,
      },
    ]);
    await upsertNotesOfflineText(cacheStore, [
      {
        noteId: 'itm_note_offline',
        title: 'Harbor checklist',
        name: 'Harbor checklist.md',
        path: 'Notes/Harbor checklist.md',
        tags: ['travel'],
        content: '# Harbor checklist\n\n- Life jackets for the boat\n- Spare rope',
        modifiedAt: '2026-12-14T09:00:00Z',
      },
    ]);
    await upsertDriveSearchItems(cacheStore, [
      {
        itemId: 'itm_drive_offline',
        parentId: 'itm_dir_travel',
        kind: 'file',
        name: 'boat-tickets.pdf',
        path: 'Travel/boat-tickets.pdf',
        extension: 'pdf',
        mediaType: 'application/pdf',
        sizeBytes: 9_000,
        starred: true,
      },
    ]);

    // The app marks TanStack Query offline whenever the Instance is unreachable. Local
    // SQLite searches must never be paused by that.
    await act(async () => {
      onlineManager.setOnline(false);
    });
    await renderSearch({ apiClient: client, cacheStore, isOffline: true });

    expect(screen.getByText('Offline: results from this device')).toBeTruthy();
    await fireEvent.changeText(screen.getByTestId('unified-search-input'), 'boat');
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-mail-hit-msg_ferry')).toBeTruthy();
      expect(screen.getByTestId('unified-search-note-hit-itm_note_offline')).toBeTruthy();
      expect(screen.getByTestId('unified-search-drive-hit-itm_drive_offline')).toBeTruthy();
    });

    await fireEvent.changeText(screen.getByTestId('unified-search-input'), 'luggage');
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-mail-hit-msg_ferry')).toBeTruthy();
      expect(screen.queryByTestId('unified-search-note-hit-itm_note_offline')).toBeNull();
    });

    // Typed operators work offline too: `#travel` filters Notes by tag, `is:starred` Drive by star.
    await fireEvent.changeText(screen.getByTestId('unified-search-input'), '#travel');
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-note-hit-itm_note_offline')).toBeTruthy();
    });
    // The note's text matches "rope", but it is not tagged #home.
    await fireEvent.changeText(screen.getByTestId('unified-search-input'), 'rope #home');
    await screen.findByText('No matching results');
    expect(screen.queryByTestId('unified-search-note-hit-itm_note_offline')).toBeNull();
    await fireEvent.changeText(screen.getByTestId('unified-search-input'), 'tickets is:starred');
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-drive-hit-itm_drive_offline')).toBeTruthy();
    });

    // Offline Drive chips filter cached items the same way.
    await fireEvent.press(screen.getByTestId('unified-search-scope-drive'));
    await fireEvent.changeText(screen.getByTestId('unified-search-input'), '');
    await fireEvent.press(screen.getByTestId('unified-search-filter-drive-type-pdf'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-drive-hit-itm_drive_offline')).toBeTruthy();
    });

    // Nothing went to the network while offline.
    expect(
      getCalls.some((c) => c.url.endsWith('/search')),
    ).toBe(false);
  });

  it('lists Calendars from this device in the Calendar picker while TanStack Query is offline', async () => {
    const { client } = createWave3ApiClient();
    await upsertCalendarSearchItems(cacheStore, [
      {
        eventId: 'evt_ferry',
        calendarId: 'cal_travel',
        calendarName: 'Travel',
        summary: 'Ferry to the island',
        start: '2026-12-19T09:00:00Z',
        end: '2026-12-19T10:00:00Z',
      },
    ]);

    // The Calendar list comes from a local SQLite read, so TanStack's offline pause
    // must not hold it back.
    await act(async () => {
      onlineManager.setOnline(false);
    });
    await renderSearch({ apiClient: client, cacheStore, isOffline: true, calendars: undefined });

    await fireEvent.press(screen.getByTestId('unified-search-scope-calendar'));
    await fireEvent.press(screen.getByTestId('unified-search-filter-calendar'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-calendar-option-cal_travel')).toBeTruthy();
    });
    expect(screen.getByText('Travel')).toBeTruthy();
  });

  it('shows an error instead of "No matching results" when the offline search itself fails', async () => {
    const brokenStore = {
      ...cacheStore,
      dbPath: cacheStore.dbPath,
      withDatabase: async () => {
        throw new Error('database disk image is malformed');
      },
      withTransaction: async () => {
        throw new Error('database disk image is malformed');
      },
    } as unknown as CacheStore;
    await act(async () => {
      onlineManager.setOnline(false);
    });
    await renderSearch({ apiClient: null, cacheStore: brokenStore, isOffline: true });
    await fireEvent.changeText(screen.getByTestId('unified-search-input'), 'boat');
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-offline-error')).toBeTruthy();
    });
    expect(screen.getByText('Could not search this device. Try again.')).toBeTruthy();
    expect(screen.queryByTestId('unified-search-no-results')).toBeNull();
  });
});
