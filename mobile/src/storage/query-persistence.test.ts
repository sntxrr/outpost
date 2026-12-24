import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { QueryClient, hashKey } from '@tanstack/react-query';

import { openCacheDatabase } from './cache-db';
import { createNodeSqliteDriver } from './node-sqlite-adapter';
import {
  attachQueryCachePersistence,
  hydrateQueryClientFromCache,
  isCompactLaunchSnapshotQueryKey,
  persistQueryToCache,
  trimSnapshotDataForLaunch,
} from './query-persistence';

const FIXED_NOW_ISO = '2026-12-23T12:00:00.000Z';
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);

describe('Compact first-frame launch snapshots (query-persistence.ts, #1313)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-query-persistence-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('allows strictly the compact first-frame launch query set and rejects bulk/on-demand queries', () => {
    // Allowed compact first-frame launch queries
    const allowed: readonly (readonly unknown[])[] = [
      // Preferences & identity
      ['me', 'preferences'],
      ['me', 'profile'],
      ['me', 'capabilities'],
      ['notifications', 'dismissals'],
      ['push', 'devices'],
      // Mail: Inbox + small metadata
      ['mail', 'accounts'],
      ['mail', 'folders'],
      ['mail', 'views'],
      ['mail', 'vips'],
      ['mail', 'follow-ups', 'counts'],
      ['mail', 'snoozes', 'counts'],
      ['mail', 'sender-photos', 'maya@example.test|msg_1'],
      ['mail', 'list', 'unified:all_inboxes', 'grouped', 'default'],
      ['mail', 'list', 'unified:all_inboxes', 'flat', 'newest'],
      // Calendar: calendars + active window (<= 62d overlapping now ± 45d)
      ['calendar', 'calendars'],
      ['calendar', 'attendee-photos', 'maya@example.test'],
      ['calendar', 'occurrences', '2026-12-01T00:00:00Z', '2027-01-10T00:00:00Z', 'UTC'],
      ['calendar-birthdays', '2026-12-01', '2027-01-10'],
      ['tasks', 'calendar', '2026-12-01', '2027-01-10', 'UTC'],
      // Drive: root / Recent / Starred
      ['drive', 'listing', 'folder', 'root', 'name', 'asc', false],
      ['drive', 'listing', 'recent', 'root', 'modified', 'desc', false],
      ['drive', 'listing', 'starred', 'root', 'name', 'asc', false],
      ['drive', 'folders', 'root', false],
      ['drive', 'tags'],
      // Notes: list + folders + tags + summaries
      ['notes', 'folders'],
      ['notes', 'tags'],
      ['notes', 'offline-summaries'],
      ['notes', 'list', 'all', 'modified', [], false],
      ['notes', 'list', 'recent', 'modified', [], true],
      // Tasks: board (all) / Today / Upcoming / stages / counts / archive page 1
      ['tasks', 'stages', 'UTC'],
      ['tasks', 'counts', 'UTC'],
      ['tasks', 'tags'],
      ['tasks', 'list', 'all', 'UTC'],
      ['tasks', 'list', 'today', 'UTC'],
      ['tasks', 'list', 'upcoming', 'UTC'],
      ['tasks', 'paged', 'archive', 'UTC', 50],
      // Contacts: books / groups / unfiltered index / unfiltered list
      ['contacts', 'address-books'],
      ['contacts', 'groups', 'ab_1,ab_2'],
      ['contacts', 'index', 'all', 'first', ''],
      ['contacts', 'list', 'all', 'first', '', ''],
    ];

    for (const key of allowed) {
      expect({ key, allowed: isCompactLaunchSnapshotQueryKey(key, FIXED_NOW_MS) }).toEqual({
        key,
        allowed: true,
      });
    }

    // Rejected bulk / non-launch queries (stored in indexed bulk SQLite tables instead)
    const rejected: readonly (readonly unknown[])[] = [
      // Mail bulk / ADR-0034 blocked HTML / non-Inbox folders
      ['mail', 'message-html', 'msg_1', 'remote'],
      ['mail', 'message-html', 'msg_1', 'blocked'],
      ['mail', 'conversation', 'thr_1'],
      ['mail', 'message', 'msg_1'],
      ['mail', 'list', 'unified:all_mail', 'grouped', 'default'],
      ['mail', 'list', 'folder:fld_archive', 'flat', 'newest'],
      ['mail', 'invitation', 'msg_1'],
      // Calendar bulk / multi-year / distant ranges / event detail documents
      ['calendar', 'event', 'evt_1', ''],
      ['calendar', 'occurrences', '2026-01-01T00:00:00Z', '2027-12-31T00:00:00Z', 'UTC'],
      ['calendar', 'occurrences', '2025-05-01T00:00:00Z', '2025-06-01T00:00:00Z', 'UTC'],
      ['calendar', 'occurrences', '2027-06-01T00:00:00Z', '2027-07-01T00:00:00Z', 'UTC'],
      ['calendar-birthdays', '2025-01-01', '2025-02-01'],
      ['calendar', 'trash'],
      // Drive subfolders, item details, previews, trash
      ['drive', 'listing', 'folder', 'fld_projects_42', 'name', 'asc', false],
      ['drive', 'folders', 'fld_projects_42', false],
      ['drive', 'item', 'itm_1'],
      ['drive', 'preview', 'metadata', 'itm_1'],
      ['drive', 'tagged', 'taxes', false, 'name'],
      ['drive', 'trash'],
      // Notes trash & tag-filtered lists
      ['notes', 'deleted', 'Notes'],
      ['notes', 'list', 'all', 'modified', ['project-x'], false],
      // Tasks details, search, linked, trash, tag-filtered lists
      ['tasks', 'detail', 'tsk_1'],
      ['tasks', 'linked', 'note', 'nte_1'],
      ['tasks', 'search', 'ferry', 'UTC'],
      ['tasks', 'paged', 'trash', 'UTC', 50],
      ['tasks', 'list', 'all', 'UTC', 'urgent'],
      ['tasks', 'calendar', '2025-01-01', '2025-02-01', 'UTC'],
      // Contacts detail cards, memberships, trash, group/anchor-scrolled lists
      ['contacts', 'detail', 'cnt_1'],
      ['contacts', 'memberships', 'cnt_1'],
      ['contacts', 'recent-mail', 'maya@example.test'],
      ['contacts', 'trash'],
      ['contacts', 'list', 'all', 'first', 'grp_family', ''],
      ['contacts', 'list', 'all', 'first', '', 'cursor_M'],
      ['contacts', 'index', 'all', 'first', 'grp_family'],
      // Unified search & share links
      ['search', 'unified', 'invoice'],
      ['share-links', 'list', 'itm_1', 'current'],
    ];

    for (const key of rejected) {
      expect({ key, allowed: isCompactLaunchSnapshotQueryKey(key, FIXED_NOW_MS) }).toEqual({
        key,
        allowed: false,
      });
    }
  });

  it('trims multi-page infinite launch queries to page 1 in query_snapshots without mutating QueryClient RAM', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'trim-cache.db'),
      driver,
    });

    const writer = new QueryClient();
    const reader = new QueryClient();
    const persistence = attachQueryCachePersistence(writer, store, {
      now: () => FIXED_NOW_ISO,
      nowMs: () => FIXED_NOW_MS,
    });

    try {
      const inboxKey = ['mail', 'list', 'unified:all_inboxes', 'grouped', 'default'] as const;
      const inboxData = {
        pages: [
          { items: [{ id: 'thr_page1' }], nextCursor: 'c2' },
          { items: [{ id: 'thr_page2' }], nextCursor: 'c3' },
          { items: [{ id: 'thr_page3' }], nextCursor: null },
        ],
        pageParams: [null, 'c2', 'c3'],
      };
      writer.setQueryData(inboxKey, inboxData);

      // Non-launch queries must never be written to query_snapshots.
      writer.setQueryData(['mail', 'conversation', 'thr_page1'], { id: 'thr_page1', messages: [] });
      writer.setQueryData(['contacts', 'detail', 'cnt_1'], { id: 'cnt_1', display_name: 'Maya' });
      writer.setQueryData(
        ['drive', 'listing', 'folder', 'fld_sub_99', 'name', 'asc', false],
        { pages: [{ items: [{ id: 'itm_nested' }] }], pageParams: [null] },
      );

      await persistence.flush();

      // In-memory writer QueryClient retains all 3 pages untouched.
      expect((writer.getQueryData(inboxKey) as typeof inboxData).pages).toHaveLength(3);

      // Persisted query_snapshots holds ONLY Inbox page 1.
      const rows = await store.listQuerySnapshots();
      expect(rows.map((r) => r.queryKey)).toEqual([[...inboxKey]]);
      expect(rows[0]!.data).toEqual({
        pages: [{ items: [{ id: 'thr_page1' }], nextCursor: 'c2' }],
        pageParams: [null],
      });

      // Cold-start hydration loads only page 1 into the fresh QueryClient.
      const hydrated = await hydrateQueryClientFromCache(reader, store, {
        nowMs: () => FIXED_NOW_MS,
      });
      expect(hydrated).toEqual({ hydratedCount: 1, skippedCount: 0 });
      expect(reader.getQueryData(inboxKey)).toEqual({
        pages: [{ items: [{ id: 'thr_page1' }], nextCursor: 'c2' }],
        pageParams: [null],
      });
      expect(reader.getQueryData(['mail', 'conversation', 'thr_page1'])).toBeUndefined();
      expect(reader.getQueryData(['contacts', 'detail', 'cnt_1'])).toBeUndefined();

      // persistQueryToCache also rejects non-launch keys.
      expect(
        await persistQueryToCache(writer, store, ['contacts', 'detail', 'cnt_1'], {
          nowMs: FIXED_NOW_MS,
        }),
      ).toBe(false);
    } finally {
      await persistence.dispose();
      writer.clear();
      reader.clear();
      await store.close();
    }
  });

  it('prunes drifted/expired Calendar windows and non-launch rows on hydrate instead of loading them into RAM', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'prune-cache.db'),
      driver,
    });

    const reader = new QueryClient();
    try {
      const activeCalKey = [
        'calendar',
        'occurrences',
        '2026-12-15T00:00:00Z',
        '2027-01-05T00:00:00Z',
        'UTC',
      ] as const;
      const expiredCalKey = [
        'calendar',
        'occurrences',
        '2026-06-01T00:00:00Z',
        '2026-07-01T00:00:00Z',
        'UTC',
      ] as const;
      const bulkMailKey = ['mail', 'conversation', 'thr_old'] as const;

      await store.saveQuerySnapshots([
        {
          queryHash: hashKey(activeCalKey),
          queryKey: activeCalKey,
          data: { items: [{ id: 'evt_dec' }], incomplete: false },
          dataUpdatedAt: FIXED_NOW_MS,
          etag: null,
          latestSeq: null,
          persistedAt: FIXED_NOW_ISO,
        },
        {
          queryHash: hashKey(expiredCalKey),
          queryKey: expiredCalKey,
          data: { items: [{ id: 'evt_june' }], incomplete: false },
          dataUpdatedAt: FIXED_NOW_MS - 180 * 86_400_000,
          etag: null,
          latestSeq: null,
          persistedAt: '2026-06-15T00:00:00.000Z',
        },
        {
          queryHash: hashKey(bulkMailKey),
          queryKey: bulkMailKey,
          data: { id: 'thr_old', messages: [] },
          dataUpdatedAt: FIXED_NOW_MS,
          etag: null,
          latestSeq: null,
          persistedAt: FIXED_NOW_ISO,
        },
      ]);

      const hydrated = await hydrateQueryClientFromCache(reader, store, {
        nowMs: () => FIXED_NOW_MS,
      });
      expect(hydrated).toEqual({ hydratedCount: 1, skippedCount: 2 });
      expect(reader.getQueryData(activeCalKey)).toEqual({
        items: [{ id: 'evt_dec' }],
        incomplete: false,
      });
      expect(reader.getQueryData(expiredCalKey)).toBeUndefined();
      expect(reader.getQueryData(bulkMailKey)).toBeUndefined();

      // Expired and non-launch rows were pruned from query_snapshots.
      expect((await store.listQuerySnapshots()).map((r) => r.queryKey)).toEqual([[...activeCalKey]]);
    } finally {
      reader.clear();
      await store.close();
    }
  });

  it('leaves non-infinite or single-page snapshot payloads untouched in trimSnapshotDataForLaunch', () => {
    const plain = { palette: 'forest' };
    expect(trimSnapshotDataForLaunch(['me', 'preferences'], plain)).toBe(plain);

    const singlePage = { pages: [{ items: [1] }], pageParams: [null] };
    expect(trimSnapshotDataForLaunch(['drive', 'listing', 'recent'], singlePage)).toBe(singlePage);
  });

  it('never overwrites fresher live QueryClient data during late hydration (M1)', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'late-hydrate-cache.db'),
      driver,
    });

    const liveClient = new QueryClient();
    try {
      const inboxKey = ['mail', 'list', 'unified:all_inboxes', 'grouped', 'default'] as const;
      const prefsKey = ['me', 'preferences'] as const;

      // Older page-1 snapshot persisted on disk.
      await store.saveQuerySnapshots([
        {
          queryHash: hashKey(inboxKey),
          queryKey: inboxKey,
          data: {
            pages: [{ items: [{ id: 'thr_stale' }], nextCursor: 'c2' }],
            pageParams: [null],
          },
          dataUpdatedAt: FIXED_NOW_MS - 60_000,
          etag: null,
          latestSeq: null,
          persistedAt: FIXED_NOW_ISO,
        },
        {
          queryHash: hashKey(prefsKey),
          queryKey: prefsKey,
          data: { palette: 'ocean' },
          dataUpdatedAt: FIXED_NOW_MS - 60_000,
          etag: null,
          latestSeq: null,
          persistedAt: FIXED_NOW_ISO,
        },
      ]);

      // Live client already fetched fresher 2-page Inbox before late hydration finished.
      liveClient.setQueryData(
        inboxKey,
        {
          pages: [
            { items: [{ id: 'thr_fresh_1' }], nextCursor: 'c2' },
            { items: [{ id: 'thr_fresh_2' }], nextCursor: null },
          ],
          pageParams: [null, 'c2'],
        },
        { updatedAt: FIXED_NOW_MS },
      );

      const hydrated = await hydrateQueryClientFromCache(liveClient, store, {
        nowMs: () => FIXED_NOW_MS,
      });
      // Inbox skipped because live data is newer; preferences still hydrated.
      expect(hydrated).toEqual({ hydratedCount: 1, skippedCount: 1 });
      expect(liveClient.getQueryData(inboxKey)).toEqual({
        pages: [
          { items: [{ id: 'thr_fresh_1' }], nextCursor: 'c2' },
          { items: [{ id: 'thr_fresh_2' }], nextCursor: null },
        ],
        pageParams: [null, 'c2'],
      });
      expect(liveClient.getQueryData(prefsKey)).toEqual({ palette: 'ocean' });
    } finally {
      liveClient.clear();
      await store.close();
    }
  });

  it('hard-blocks mail message-html snapshots even when bypassLaunchFilter or custom filters are supplied (ADR-0034 / L5)', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'adr34-hard-guard.db'),
      driver,
    });

    const writer = new QueryClient();
    const reader = new QueryClient();
    const persistence = attachQueryCachePersistence(writer, store, {
      shouldPersistQuery: () => true,
    });
    try {
      const htmlKey = ['mail', 'message-html', 'msg_1', 'remote'] as const;
      writer.setQueryData(htmlKey, { html: '<img src="/proxy?sig=secret" />' });
      await persistence.flush();
      expect(
        await persistQueryToCache(writer, store, htmlKey, { bypassLaunchFilter: true }),
      ).toBe(false);
      expect(await store.listQuerySnapshots()).toEqual([]);

      // Even if a legacy row somehow existed on disk, hydrateQueryClientFromCache refuses and prunes it.
      await store.saveQuerySnapshot({
        queryHash: hashKey(htmlKey),
        queryKey: htmlKey,
        data: { html: '<img src="/proxy?sig=secret" />' },
        dataUpdatedAt: FIXED_NOW_MS,
        etag: null,
        latestSeq: null,
        persistedAt: FIXED_NOW_ISO,
      });
      const hydrated = await hydrateQueryClientFromCache(reader, store, {
        shouldHydrateQueryKey: () => true,
      });
      expect(hydrated).toEqual({ hydratedCount: 0, skippedCount: 1 });
      expect(reader.getQueryData(htmlKey)).toBeUndefined();
      expect(await store.listQuerySnapshots()).toEqual([]);
    } finally {
      await persistence.dispose();
      writer.clear();
      reader.clear();
      await store.close();
    }
  });
});
