import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';

import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from './node-sqlite-adapter';
import {
  DEFAULT_OFFLINE_NOTES_MAX_BYTES,
  createOfflineNotesHydrator,
} from './notes-offline-hydrator';
import type { StorageRootPaths } from './paths';
import {
  getOfflineNoteText,
  listOfflineNotes,
  searchNotesOffline,
  touchOfflineNoteOpened,
  upsertDriveItemsFromListing,
  upsertNotesOfflineText,
} from './search-index';
import { openMobileStorage } from './storage';

interface MockNoteRecord {
  readonly id: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly rel_path: string;
  readonly parent_id: string;
  readonly note_folder_id: string;
  readonly in_note_folder: boolean;
  readonly pinned: boolean;
  readonly tags: string[];
  readonly headings: { readonly level: number; readonly text: string }[];
  readonly content: string;
  readonly etag: string;
  readonly modified_at: string;
}

function createMockNotesApiClient(options: {
  readonly notes: Map<string, MockNoteRecord>;
  readonly batchMaxContentBytes?: number;
  readonly batchHttpErrorStatus?: number;
}) {
  const batchCalls: string[][] = [];
  const singleCalls: string[] = [];
  let listCalls = 0;

  const client = {
    GET: jest.fn(async (route: string, init?: { params?: { path?: { id?: string }; query?: Record<string, unknown> } }) => {
      if (route === '/api/v1/notes') {
        listCalls += 1;
        const items = [...options.notes.values()]
          .sort((a, b) => Date.parse(b.modified_at) - Date.parse(a.modified_at))
          .map((n) => ({
            id: n.id,
            title: n.title,
            name: n.name,
            path: n.path,
            rel_path: n.rel_path,
            parent_id: n.parent_id,
            note_folder_id: n.note_folder_id,
            pinned: n.pinned,
            size_bytes: Buffer.byteLength(n.content, 'utf8'),
            modified_at: n.modified_at,
          }));
        return {
          data: { items, has_more: false, next_cursor: null },
          response: new Response(null, { status: 200 }),
        };
      }
      if (route === '/api/v1/notes/{id}') {
        const id = init?.params?.path?.id ?? '';
        singleCalls.push(id);
        const found = options.notes.get(id);
        if (!found) {
          return {
            data: undefined,
            error: { status: 404, title: 'Not Found' },
            response: new Response(null, { status: 404 }),
          };
        }
        return {
          data: {
            id: found.id,
            title: found.title,
            name: found.name,
            path: found.path,
            rel_path: found.rel_path,
            parent_id: found.parent_id,
            note_folder_id: found.note_folder_id,
            in_note_folder: found.in_note_folder,
            content: found.content,
            etag: found.etag,
            modified_at: found.modified_at,
            size_bytes: Buffer.byteLength(found.content, 'utf8'),
          },
          response: new Response(null, { status: 200 }),
        };
      }
      throw new Error(`Unexpected GET ${route}`);
    }),
    POST: jest.fn(async (route: string, init?: { body?: { item_ids?: string[] } }) => {
      if (route === '/api/v1/notes/batch') {
        const requested = init?.body?.item_ids ?? [];
        batchCalls.push([...requested]);
        if (options.batchHttpErrorStatus) {
          return {
            data: undefined,
            error: { status: options.batchHttpErrorStatus },
            response: new Response(null, { status: options.batchHttpErrorStatus }),
          };
        }
        const items: (MockNoteRecord & { readonly size_bytes: number })[] = [];
        const missing_ids: string[] = [];
        const truncated_ids: string[] = [];
        let used = 0;
        const cap = options.batchMaxContentBytes ?? Number.POSITIVE_INFINITY;

        for (let i = 0; i < requested.length; i += 1) {
          const id = requested[i]!;
          const found = options.notes.get(id);
          if (!found) {
            missing_ids.push(id);
            continue;
          }
          const byteLen = Buffer.byteLength(found.content, 'utf8');
          if (items.length > 0 && used + byteLen > cap) {
            truncated_ids.push(...requested.slice(i));
            break;
          }
          used += byteLen;
          items.push({ ...found, size_bytes: byteLen });
        }
        return {
          data: { items, missing_ids, truncated_ids },
          response: new Response(null, { status: 200 }),
        };
      }
      throw new Error(`Unexpected POST ${route}`);
    }),
  } as unknown as OutpostApiClient;

  return { client, batchCalls, singleCalls, getListCalls: () => listCalls };
}

function makeNote(
  id: string,
  title: string,
  content: string,
  modifiedAt: string,
  extra: Partial<MockNoteRecord> = {},
): MockNoteRecord {
  return {
    id,
    title,
    name: `${title}.md`,
    path: `Notes/${title}.md`,
    rel_path: `${title}.md`,
    parent_id: 'fld_notes',
    note_folder_id: 'fld_notes',
    in_note_folder: true,
    pinned: false,
    tags: [],
    headings: [],
    content,
    etag: `"etag-${id}-1"`,
    modified_at: modifiedAt,
    ...extra,
  };
}

describe('Offline 500 MiB Note Text Hydrator (Ticket #1141)', () => {
  let tempDir: string;
  let roots: StorageRootPaths;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-notes-hydrator-'));
    roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('hydrates in modified DESC order via POST /api/v1/notes/batch, handles truncated_ids, and evicts oldest-modified bodies past maxBytes', async () => {
    expect(DEFAULT_OFFLINE_NOTES_MAX_BYTES).toBe(500 * 1024 * 1024);

    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const storage = await openMobileStorage({
      roots,
      scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_notes' },
      driver,
      filesystem,
    });

    try {
      const notes = new Map<string, MockNoteRecord>([
        ['nt_oldest', makeNote('nt_oldest', 'Oldest', 'A'.repeat(100), '2026-12-01T10:00:00Z')],
        ['nt_mid', makeNote('nt_mid', 'Middle', 'B'.repeat(100), '2026-12-10T10:00:00Z', { tags: ['alpha'] })],
        ['nt_newest', makeNote('nt_newest', 'Newest', 'C'.repeat(100) + ' sailboat', '2026-12-20T10:00:00Z', { pinned: true, tags: ['sailing'] })],
      ]);
      // Force batch truncation after 1 note so we also verify truncated_ids continuation.
      const mockApi = createMockNotesApiClient({ notes, batchMaxContentBytes: 120 });

      const hydrator = createOfflineNotesHydrator({
        cacheStore: storage.cache,
        apiClient: mockApi.client,
        getCapabilities: () => ['notes_batch_content'],
        maxBytes: 240,
      });

      const res = await hydrator.hydrateAll();
      expect(res.mode).toBe('batch');
      expect(mockApi.singleCalls).toEqual([]);
      // First batch request must be ordered modified DESC (newest -> mid -> oldest).
      expect(mockApi.batchCalls[0]).toEqual(['nt_newest', 'nt_mid', 'nt_oldest']);

      // Budget is 240 bytes -> newest (109B) + mid (100B) = 209B survive; oldest (100B) is evicted!
      const cached = await listOfflineNotes(storage.cache);
      expect(cached.map((n) => n.noteId).sort()).toEqual(['nt_mid', 'nt_newest']);
      expect(await getOfflineNoteText(storage.cache, 'nt_oldest')).toBeNull();
      expect((await searchNotesOffline(storage.cache, 'sailboat')).map((h) => h.noteId)).toEqual([
        'nt_newest',
      ]);

      // Updating Oldest to become the NEWEST modified note and refreshing via delta sync evicts Middle!
      notes.set(
        'nt_oldest',
        makeNote('nt_oldest', 'Oldest Revived', 'D'.repeat(100) + ' kayak', '2026-12-21T10:00:00Z', {
          etag: '"etag-nt_oldest-2"',
        }),
      );
      const deltaRes = await hydrator.handleSyncChanges([
        { pillar: 'drive', resource_type: 'item', resource_id: 'nt_oldest', op: 'upsert' },
      ]);
      expect(deltaRes.hydratedIds).toEqual(['nt_oldest']);
      expect(deltaRes.evictedIds).toEqual(['nt_mid']);

      const afterDelta = await listOfflineNotes(storage.cache);
      expect(afterDelta.map((n) => n.noteId).sort()).toEqual(['nt_newest', 'nt_oldest']);
      expect((await searchNotesOffline(storage.cache, 'kayak')).map((h) => h.noteId)).toEqual([
        'nt_oldest',
      ]);
    } finally {
      await storage.close();
    }
  });

  it('falls back cleanly to bounded single-note fetches when notes_batch_content capability is absent', async () => {
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const storage = await openMobileStorage({
      roots,
      scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_fallback' },
      driver,
      filesystem,
    });

    try {
      const notes = new Map<string, MockNoteRecord>([
        ['nt_1', makeNote('nt_1', 'Journal', 'Harbor breeze and lighthouse notes.', '2026-12-19T10:00:00Z', { pinned: true })],
        ['nt_2', makeNote('nt_2', 'Recipe', 'Sourdough fermentation schedule.', '2026-12-18T10:00:00Z')],
      ]);
      const mockApi = createMockNotesApiClient({ notes });

      const hydrator = createOfflineNotesHydrator({
        cacheStore: storage.cache,
        apiClient: mockApi.client,
        getCapabilities: () => ['mobile_pairing'], // notes_batch_content intentionally absent
        maxBytes: 1024 * 1024,
        fallbackConcurrency: 2,
      });

      const res = await hydrator.hydrateAll();
      expect(res.mode).toBe('single_fallback');
      expect(mockApi.batchCalls).toEqual([]);
      expect(mockApi.singleCalls).toEqual(['nt_1', 'nt_2']);

      const stored = await getOfflineNoteText(storage.cache, 'nt_1');
      expect(stored?.content).toBe('Harbor breeze and lighthouse notes.');
      expect(stored?.pinned).toBe(true);
      expect((await searchNotesOffline(storage.cache, 'lighthouse')).map((h) => h.noteId)).toEqual([
        'nt_1',
      ]);
    } finally {
      await storage.close();
    }
  });

  it('re-hydrates notes_offline_text automatically after a cache.db rebuild (410 resync)', async () => {
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const storage = await openMobileStorage({
      roots,
      scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_rehydrate' },
      driver,
      filesystem,
    });

    try {
      const notes = new Map<string, MockNoteRecord>([
        ['nt_1', makeNote('nt_1', 'Runbook', 'Resync recovery checklist for harbor.', '2026-12-20T10:00:00Z')],
      ]);
      const mockApi = createMockNotesApiClient({ notes });

      const hydrator = createOfflineNotesHydrator({
        cacheStore: storage.cache,
        apiClient: mockApi.client,
        getCapabilities: () => ['notes_batch_content'],
      });
      const detach = hydrator.attachToCacheRebuilds();
      try {
        await hydrator.hydrateAll();
        expect(await getOfflineNoteText(storage.cache, 'nt_1')).not.toBeNull();

        // Trigger cache rebuild (simulating 410 resync) and await re-hydration completion.
        await storage.rebuildCache();
        await hydrator.waitForIdle();

        const rehydrated = await getOfflineNoteText(storage.cache, 'nt_1');
        expect(rehydrated?.content).toContain('Resync recovery checklist');
        expect(mockApi.getListCalls()).toBe(2);
      } finally {
        detach();
      }
    } finally {
      await storage.close();
    }
  });

  it('does not prune cached notes when hydrateAll is aborted partway through listing pagination', async () => {
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const storage = await openMobileStorage({
      roots,
      scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_abort' },
      driver,
      filesystem,
    });

    try {
      await upsertNotesOfflineText(storage.cache, [
        {
          noteId: 'nt_page2_existing',
          title: 'Page 2 Note',
          name: 'Page 2 Note.md',
          path: 'Notes/Page 2 Note.md',
          content: 'Must not be pruned when listing aborts after page 1.',
          etag: '"e1"',
          modifiedAt: '2026-12-10T10:00:00Z',
        },
      ]);

      const controller = new AbortController();
      const paginatedApi = {
        GET: jest.fn(async (route: string) => {
          if (route === '/api/v1/notes') {
            controller.abort();
            return {
              data: {
                items: [
                  {
                    id: 'nt_page1',
                    title: 'Page 1',
                    name: 'Page 1.md',
                    path: 'Notes/Page 1.md',
                    pinned: false,
                    size_bytes: 10,
                    modified_at: '2026-12-20T10:00:00Z',
                  },
                ],
                has_more: true,
                next_cursor: 'cur_2',
              },
              response: new Response(null, { status: 200 }),
            };
          }
          throw new Error(`Unexpected GET ${route}`);
        }),
        POST: jest.fn(),
      } as unknown as OutpostApiClient;

      const hydrator = createOfflineNotesHydrator({
        cacheStore: storage.cache,
        apiClient: paginatedApi,
        getCapabilities: () => ['notes_batch_content'],
      });

      const res = await hydrator.hydrateAll({ signal: controller.signal });
      expect(res.aborted).toBe(true);
      expect(await getOfflineNoteText(storage.cache, 'nt_page2_existing')).not.toBeNull();
    } finally {
      await storage.close();
    }
  });

  it('coalesces queued delta sync changes into one batch request and skips known non-Markdown Drive items', async () => {
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const storage = await openMobileStorage({
      roots,
      scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_coalesce' },
      driver,
      filesystem,
    });

    try {
      await upsertDriveItemsFromListing(storage.cache, [
        {
          id: 'drv_photo_1',
          kind: 'file',
          name: 'sunset.jpg',
          path: 'Photos/sunset.jpg',
          size_bytes: 1000,
          starred: false,
          hidden: false,
        },
        {
          id: 'drv_folder_1',
          kind: 'folder',
          name: 'Photos',
          path: 'Photos',
          size_bytes: 0,
          starred: false,
          hidden: false,
        },
      ]);

      const notes = new Map<string, MockNoteRecord>([
        ['nt_a', makeNote('nt_a', 'Note A', 'Alpha body', '2026-12-20T10:00:00Z')],
        ['nt_b', makeNote('nt_b', 'Note B', 'Beta body', '2026-12-20T10:01:00Z')],
      ]);
      const mockApi = createMockNotesApiClient({ notes });

      const hydrator = createOfflineNotesHydrator({
        cacheStore: storage.cache,
        apiClient: mockApi.client,
        getCapabilities: () => ['notes_batch_content'],
      });

      hydrator.queueSyncChanges([
        { pillar: 'drive', resource_type: 'item', resource_id: 'drv_photo_1', op: 'upsert' },
      ]);
      hydrator.queueSyncChanges([
        { pillar: 'drive', resource_type: 'item', resource_id: 'drv_folder_1', op: 'upsert' },
      ]);
      hydrator.queueSyncChanges([
        { pillar: 'drive', resource_type: 'item', resource_id: 'nt_a', op: 'upsert' },
      ]);
      hydrator.queueSyncChanges([
        { pillar: 'notes', resource_type: 'note_metadata', resource_id: 'nt_b', op: 'upsert' },
      ]);

      await hydrator.waitForIdle();

      expect(mockApi.batchCalls).toEqual([['nt_a', 'nt_b']]);
      expect((await getOfflineNoteText(storage.cache, 'nt_a'))?.content).toBe('Alpha body');
      expect((await getOfflineNoteText(storage.cache, 'nt_b'))?.content).toBe('Beta body');
    } finally {
      await storage.close();
    }
  });

  it('evicts never-opened notes oldest-modified first, then least-recently-opened first, and protects recently-opened notes during full hydration (#1331)', async () => {
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const storage = await openMobileStorage({
      roots,
      scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_lru' },
      driver,
      filesystem,
    });

    try {
      // Seed an old-modified note that the user opened recently (last_opened_ms = 5_000),
      // and a slightly newer-modified note opened earlier (last_opened_ms = 2_000).
      await upsertNotesOfflineText(storage.cache, [
        {
          noteId: 'nt_old_opened_recent',
          title: 'Old Opened Recent',
          name: 'Old Opened Recent.md',
          path: 'Notes/Old Opened Recent.md',
          relPath: 'Old Opened Recent.md',
          parentId: 'fld_notes',
          noteFolderId: 'fld_notes',
          inNoteFolder: true,
          content: 'A'.repeat(100),
          etag: '"e1"',
          modifiedAt: '2026-01-01T00:00:00Z',
        },
        {
          noteId: 'nt_mid_opened_earlier',
          title: 'Mid Opened Earlier',
          name: 'Mid Opened Earlier.md',
          path: 'Notes/Mid Opened Earlier.md',
          relPath: 'Mid Opened Earlier.md',
          parentId: 'fld_notes',
          noteFolderId: 'fld_notes',
          inNoteFolder: true,
          content: 'B'.repeat(100),
          etag: '"e2"',
          modifiedAt: '2026-06-01T00:00:00Z',
        },
      ]);
      expect(await touchOfflineNoteOpened(storage.cache, 'nt_old_opened_recent', 5_000)).toBe(true);
      expect(await touchOfflineNoteOpened(storage.cache, 'nt_mid_opened_earlier', 2_000)).toBe(true);

      // Server has:
      // - nt_old_opened_recent updated on server (still oldest modified, 100B)
      // - nt_mid_opened_earlier unchanged (100B)
      // - nt_new_unopened_1 (newest modified, 100B, never opened)
      // - nt_new_unopened_2 (2nd newest modified, 100B, never opened)
      const notes = new Map<string, MockNoteRecord>([
        [
          'nt_old_opened_recent',
          makeNote('nt_old_opened_recent', 'Old Opened Recent', 'X'.repeat(100), '2026-01-02T00:00:00Z', {
            etag: '"e1-v2"',
          }),
        ],
        [
          'nt_mid_opened_earlier',
          makeNote('nt_mid_opened_earlier', 'Mid Opened Earlier', 'B'.repeat(100), '2026-06-01T00:00:00Z', {
            etag: '"e2"',
          }),
        ],
        [
          'nt_new_unopened_1',
          makeNote('nt_new_unopened_1', 'Newest Unopened 1', 'C'.repeat(100), '2026-12-20T00:00:00Z'),
        ],
        [
          'nt_new_unopened_2',
          makeNote('nt_new_unopened_2', 'Newest Unopened 2', 'D'.repeat(100), '2026-12-19T00:00:00Z'),
        ],
      ]);
      const mockApi = createMockNotesApiClient({ notes });

      // Budget fits 3 notes (300B): both opened notes MUST survive + newest unopened note;
      // the older never-opened note (`nt_new_unopened_2`) is evicted first!
      const hydrator = createOfflineNotesHydrator({
        cacheStore: storage.cache,
        apiClient: mockApi.client,
        getCapabilities: () => ['notes_batch_content'],
        maxBytes: 300,
      });

      await hydrator.hydrateAll();

      // Recently-opened note must be fetched FIRST (prioritized ahead of never-opened notes)
      // so its server edit is refreshed even when budget is tight.
      expect(mockApi.batchCalls[0]?.[0]).toBe('nt_old_opened_recent');

      const survivors = (await listOfflineNotes(storage.cache)).map((n) => n.noteId).sort();
      expect(survivors).toEqual([
        'nt_mid_opened_earlier',
        'nt_new_unopened_1',
        'nt_old_opened_recent',
      ]);
      const refreshedOpened = await getOfflineNoteText(storage.cache, 'nt_old_opened_recent');
      expect(refreshedOpened?.content).toBe('X'.repeat(100));
      expect(refreshedOpened?.lastOpenedMs).toBe(5_000);
      expect(await getOfflineNoteText(storage.cache, 'nt_new_unopened_2')).toBeNull();

      // Now tighten the cap to 100B: never-opened (`nt_new_unopened_1`) evicts first,
      // then least-recently-opened (`nt_mid_opened_earlier`, 2_000) evicts next,
      // leaving only the most-recently-opened note (`nt_old_opened_recent`, 5_000).
      const tightHydrator = createOfflineNotesHydrator({
        cacheStore: storage.cache,
        apiClient: mockApi.client,
        getCapabilities: () => ['notes_batch_content'],
        maxBytes: 100,
      });
      const tightRes = await tightHydrator.hydrateAll();
      expect(tightRes.evictedIds).toEqual(['nt_new_unopened_1', 'nt_mid_opened_earlier']);
      expect((await listOfflineNotes(storage.cache)).map((n) => n.noteId)).toEqual([
        'nt_old_opened_recent',
      ]);
    } finally {
      await storage.close();
    }
  });
});
