import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { getQuerySeq, recordQuerySeqValue } from '@outpost/api-client';
import { QueryClient, hashKey } from '@tanstack/react-query';

import { CACHE_SCHEMA_VERSION, openCacheDatabase } from './cache-db';
import { createNodeSqliteDriver } from './node-sqlite-adapter';
import {
  attachQueryCachePersistence,
  hydrateQueryClientFromCache,
  persistQueryToCache,
} from './query-persistence';

describe('Cache SQLite database and TanStack Query persistence (ADR-0036)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-cache-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('persists query snapshots, sync cursor, and cached values across restarts', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');

    const first = await openCacheDatabase({ dbPath: cachePath, driver });
    expect(first.rebuilt).toBe(false);
    expect(first.store.schemaVersion).toBe(CACHE_SCHEMA_VERSION);

    try {
      await first.store.setSyncCursor(42n, '2026-12-18T10:00:00.000Z');
      await first.store.setValue('appearance', { palette: 'forest', mode: 'dark' });
      await first.store.saveQuerySnapshot({
        queryHash: hashKey(['me', 'profile']),
        queryKey: ['me', 'profile'],
        data: { id: 'usr_1', email: 'maya@example.test' },
        dataUpdatedAt: 1_766_050_000_000,
        etag: '"v1"',
        latestSeq: '42',
        persistedAt: '2026-12-18T10:00:00.000Z',
      });
    } finally {
      await first.store.close();
    }

    const reopened = await openCacheDatabase({ dbPath: cachePath, driver });
    expect(reopened.rebuilt).toBe(false);
    try {
      expect(await reopened.store.getSyncCursor()).toEqual({
        lastSeq: '42',
        updatedAt: '2026-12-18T10:00:00.000Z',
      });
      expect(await reopened.store.getValue('appearance')).toEqual({
        palette: 'forest',
        mode: 'dark',
      });
      const snapshot = await reopened.store.getQuerySnapshot(hashKey(['me', 'profile']));
      expect(snapshot).toEqual({
        queryHash: hashKey(['me', 'profile']),
        queryKey: ['me', 'profile'],
        data: { id: 'usr_1', email: 'maya@example.test' },
        dataUpdatedAt: 1_766_050_000_000,
        etag: '"v1"',
        latestSeq: '42',
        persistedAt: '2026-12-18T10:00:00.000Z',
      });
    } finally {
      await reopened.store.close();
    }
  });

  it('rebuilds ONLY the cache DB when cache schema version changes and leaves sibling durable DB untouched', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');
    const durablePath = path.join(tempDir, 'durable.db');

    // Create a sibling durable DB with sentinel data to prove it is never touched.
    const durableRaw = await driver.open(durablePath);
    try {
      await durableRaw.exec(
        'PRAGMA journal_mode = WAL; CREATE TABLE sentinel (id TEXT PRIMARY KEY);',
      );
      await durableRaw.run('INSERT INTO sentinel (id) VALUES (?)', ['must-survive']);
    } finally {
      await durableRaw.close();
    }

    const v1 = await openCacheDatabase({
      dbPath: cachePath,
      driver,
      schemaVersion: 1,
    });
    try {
      await v1.store.setSyncCursor('101');
      await v1.store.saveQuerySnapshot({
        queryHash: hashKey(['me', 'preferences']),
        queryKey: ['me', 'preferences'],
        data: { palette: 'ocean' },
        dataUpdatedAt: 1_766_050_000_000,
        etag: null,
        latestSeq: '101',
        persistedAt: '2026-12-18T10:00:00.000Z',
      });
    } finally {
      await v1.store.close();
    }

    const v2 = await openCacheDatabase({
      dbPath: cachePath,
      driver,
      schemaVersion: 2,
    });
    expect(v2.rebuilt).toBe(true);
    expect(v2.previousSchemaVersion).toBe(1);
    expect(v2.store.schemaVersion).toBe(2);
    try {
      expect(await v2.store.getSyncCursor()).toBeNull();
      expect(await v2.store.listQuerySnapshots()).toEqual([]);

      // Fresh writes succeed on the rebuilt v2 cache DB.
      await v2.store.setSyncCursor('205');
      expect((await v2.store.getSyncCursor())?.lastSeq).toBe('205');
    } finally {
      await v2.store.close();
    }

    // Rebuilding from v2 -> v3 (CACHE_SCHEMA_VERSION) clears cache again while preserving durable DB.
    const v3 = await openCacheDatabase({
      dbPath: cachePath,
      driver,
    });
    expect(v3.rebuilt).toBe(true);
    expect(v3.previousSchemaVersion).toBe(2);
    expect(v3.store.schemaVersion).toBe(3);
    try {
      expect(await v3.store.getSyncCursor()).toBeNull();
      expect(await v3.store.listQuerySnapshots()).toEqual([]);
      await v3.store.setSyncCursor('305');
      expect((await v3.store.getSyncCursor())?.lastSeq).toBe('305');
    } finally {
      await v3.store.close();
    }

    // Sibling durable DB is completely intact.
    const durableCheck = await driver.open(durablePath);
    try {
      const row = await durableCheck.getFirst<{ id: string }>('SELECT id FROM sentinel');
      expect(row).toEqual({ id: 'must-survive' });
    } finally {
      await durableCheck.close();
    }
  });

  it('rebuilds cleanly on explicit rebuild() and on corrupt cache file bytes', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');

    const opened = await openCacheDatabase({ dbPath: cachePath, driver });
    try {
      await opened.store.setSyncCursor('88');
      await opened.store.rebuild();
      expect(await opened.store.getSyncCursor()).toBeNull();

      await opened.store.setSyncCursor('89');
      expect((await opened.store.getSyncCursor())?.lastSeq).toBe('89');
    } finally {
      await opened.store.close();
    }

    // Overwrite cache.db with non-SQLite garbage and verify self-healing rebuild.
    await writeFile(cachePath, 'this is not a valid sqlite database file');
    const recovered = await openCacheDatabase({ dbPath: cachePath, driver });
    expect(recovered.rebuilt).toBe(true);
    try {
      expect(await recovered.store.getSyncCursor()).toBeNull();
      await recovered.store.setSyncCursor('90');
      expect((await recovered.store.getSyncCursor())?.lastSeq).toBe('90');
    } finally {
      await recovered.store.close();
    }
  });

  it('persists TanStack Query cache snapshots and hydrates a fresh QueryClient immediately before network fetch', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');

    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });
    try {
      const client1 = new QueryClient();
      const persistence = attachQueryCachePersistence(client1, store);

      const profileKey = ['me', 'profile'] as const;
      const prefsKey = ['me', 'preferences'] as const;

      recordQuerySeqValue(client1, profileKey, 17n);
      client1.setQueryData(
        profileKey,
        { id: 'usr_maya', display_name: 'Maya Lin' },
        { updatedAt: 1_766_060_000_000 },
      );
      await persistQueryToCache(client1, store, profileKey, { etag: '"etag-profile"' });

      recordQuerySeqValue(client1, prefsKey, 18n);
      client1.setQueryData(
        prefsKey,
        { palette: 'terracotta', mode: 'system' },
        { updatedAt: 1_766_060_001_000 },
      );

      await persistence.flush();
      await persistence.dispose();
      client1.clear();

      // Simulate cold startup with a brand-new QueryClient and no network calls.
      const client2 = new QueryClient();
      const hydrated = await hydrateQueryClientFromCache(client2, store);
      expect(hydrated).toEqual({ hydratedCount: 2, skippedCount: 0 });

      expect(client2.getQueryData(profileKey)).toEqual({
        id: 'usr_maya',
        display_name: 'Maya Lin',
      });
      expect(client2.getQueryState(profileKey)?.dataUpdatedAt).toBe(1_766_060_000_000);
      expect(getQuerySeq(client2, hashKey(profileKey))).toBe(17n);

      expect(client2.getQueryData(prefsKey)).toEqual({
        palette: 'terracotta',
        mode: 'system',
      });
      expect(getQuerySeq(client2, hashKey(prefsKey))).toBe(18n);
      client2.clear();
    } finally {
      await store.close();
    }
  });

  it('round-trips Map and Set query snapshots across cold restart and skips legacy corrupted {} photo snapshots', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'map-set-cache.db');

    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });
    try {
      const client1 = new QueryClient();
      const persistence = attachQueryCachePersistence(client1, store);

      const photosKey = ['mail', 'sender-photos', 'addr:ada@example.com'] as const;
      const tagsKey = ['custom', 'tag-set'] as const;
      const photoMap = new Map([
        [
          'email:ada@example.com',
          {
            source: 'contact',
            address: 'ada@example.com',
            photo_url: '/api/v1/contacts/cnt_1/photo?v=2',
            contact_id: 'cnt_1',
          },
        ],
      ]);
      const tagSet = new Set(['work', 'urgent']);

      client1.setQueryData(photosKey, photoMap, { updatedAt: 1_766_060_002_000 });
      client1.setQueryData(tagsKey, tagSet, { updatedAt: 1_766_060_003_000 });

      await persistence.flush();
      await persistence.dispose();
      client1.clear();

      // Also simulate a legacy pre-fix persisted row where JSON.stringify(new Map()) wrote "{}".
      const legacyPhotosKey = ['mail', 'sender-photos', 'addr:legacy@example.com'] as const;
      const legacyAttendeeKey = ['calendar', 'attendee-photos', 'legacy@example.com'] as const;
      const legacySearchKey = ['unified-search', 'sender-photos', 'addr:legacy@example.com'] as const;
      await store.saveQuerySnapshots([
        {
          queryHash: hashKey(legacyPhotosKey),
          queryKey: legacyPhotosKey,
          data: {},
          dataUpdatedAt: 1_766_060_000_000,
          etag: null,
          latestSeq: null,
          persistedAt: '2026-12-20T00:00:00Z',
        },
        {
          queryHash: hashKey(legacyAttendeeKey),
          queryKey: legacyAttendeeKey,
          data: {},
          dataUpdatedAt: 1_766_060_000_000,
          etag: null,
          latestSeq: null,
          persistedAt: '2026-12-20T00:00:00Z',
        },
        {
          queryHash: hashKey(legacySearchKey),
          queryKey: legacySearchKey,
          data: {},
          dataUpdatedAt: 1_766_060_000_000,
          etag: null,
          latestSeq: null,
          persistedAt: '2026-12-20T00:00:00Z',
        },
      ]);

      // Cold restart hydration into a brand-new QueryClient
      const client2 = new QueryClient();
      const hydrated = await hydrateQueryClientFromCache(client2, store);
      expect(hydrated).toEqual({ hydratedCount: 2, skippedCount: 3 });

      const restoredPhotos = client2.getQueryData<Map<string, unknown>>(photosKey);
      expect(restoredPhotos).toBeInstanceOf(Map);
      expect(restoredPhotos?.get('email:ada@example.com')).toEqual({
        source: 'contact',
        address: 'ada@example.com',
        photo_url: '/api/v1/contacts/cnt_1/photo?v=2',
        contact_id: 'cnt_1',
      });

      const restoredSet = client2.getQueryData<Set<string>>(tagsKey);
      expect(restoredSet).toBeInstanceOf(Set);
      expect(Array.from(restoredSet ?? [])).toEqual(['work', 'urgent']);

      // Legacy corrupted {} photo snapshots must not hydrate into QueryClient
      expect(client2.getQueryData(legacyPhotosKey)).toBeUndefined();
      expect(client2.getQueryData(legacyAttendeeKey)).toBeUndefined();
      expect(client2.getQueryData(legacySearchKey)).toBeUndefined();
      client2.clear();
    } finally {
      await store.close();
    }
  });

  it('propagates non-corruption errors (e.g. SQLITE_BUSY) on open without deleting cache.db', async () => {
    const cachePath = path.join(tempDir, 'busy-cache.db');
    let deleted = false;
    const busyDriver = {
      open: jest.fn(async () => {
        throw Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });
      }),
      deleteFile: jest.fn(async () => {
        deleted = true;
      }),
      fileSizeBytes: jest.fn(async () => 0),
    };

    await expect(
      openCacheDatabase({ dbPath: cachePath, driver: busyDriver }),
    ).rejects.toThrow('SQLITE_BUSY');
    expect(deleted).toBe(false);
  });

  it('deduplicates redundant TanStack Query cache events so unchanged snapshots are written once', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'dedup-cache.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });

    try {
      const saveSpy = jest.spyOn(store, 'saveQuerySnapshot');
      const client = new QueryClient();
      const persistence = attachQueryCachePersistence(client, store);
      const key = ['me', 'dedup'] as const;

      client.setQueryData(key, { name: 'Maya' }, { updatedAt: 1_766_080_000_000 });
      // Setting identical updatedAt again and invalidating/updating observer state
      // should not trigger redundant disk writes.
      client.setQueryData(key, { name: 'Maya' }, { updatedAt: 1_766_080_000_000 });
      await client.invalidateQueries({ queryKey: key, refetchType: 'none' });

      await persistence.flush();
      expect(saveSpy).toHaveBeenCalledTimes(1);

      // A newer updatedAt DOES write the updated snapshot.
      client.setQueryData(key, { name: 'Maya Lin' }, { updatedAt: 1_766_080_001_000 });
      await persistence.flush();
      expect(saveSpy).toHaveBeenCalledTimes(2);

      await persistence.dispose();
      client.clear();
    } finally {
      await store.close();
    }
  });
});
