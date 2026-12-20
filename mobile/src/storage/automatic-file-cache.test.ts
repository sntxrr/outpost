import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  DEFAULT_AUTOMATIC_CACHE_MAX_BYTES,
  createAutomaticFileCache,
} from './automatic-file-cache';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from './node-sqlite-adapter';
import type { StorageRootPaths } from './paths';
import {
  downloadScopedCacheFile,
  registerScopedCacheFile,
  removeScopedCacheFile,
  writeScopedCacheFile,
} from './scoped-cache-file';
import { openMobileStorage } from './storage';

describe('Automatic 2 GiB LRU file cache and scoped-cache-file integration (Ticket #1141)', () => {
  let tempDir: string;
  let roots: StorageRootPaths;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-lru-'));
    roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('defaults to a 2 GiB ceiling and evicts oldest-accessed entries strictly under configurable maxBytes', async () => {
    expect(DEFAULT_AUTOMATIC_CACHE_MAX_BYTES).toBe(2 * 1024 * 1024 * 1024);

    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();
    const storage = await openMobileStorage({
      roots,
      scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_lru' },
      driver,
      filesystem,
    });

    try {
      let nowMs = 1_766_000_000_000;
      const lru = createAutomaticFileCache({
        cacheStore: storage.cache,
        automaticCacheDir: storage.layout.automaticCacheDir,
        filesystem,
        binaryFiles,
        maxBytes: 250,
        nowMs: () => nowMs,
      });

      const a = await lru.put({
        cacheKey: 'drive:thumb:itm_a',
        contentEtag: '"etag-a"',
        category: 'drive-thumbs',
        bytes: new Uint8Array(100).fill(1),
        mimeType: 'image/webp',
        extension: '.webp',
      });
      const b = await lru.put({
        cacheKey: 'drive:thumb:itm_b',
        contentEtag: '"etag-b"',
        category: 'drive-thumbs',
        bytes: new Uint8Array(100).fill(2),
        mimeType: 'image/webp',
        extension: '.webp',
      });

      // Touch A so B becomes the least-recently-accessed entry (even at the same wall-clock ms).
      const hitA = await lru.get('drive:thumb:itm_a');
      expect(hitA?.contentEtag).toBe('"etag-a"');

      // Inserting C (100 bytes) pushes total to 300 > 250 -> B MUST be evicted while A and C survive.
      nowMs += 1;
      const c = await lru.put({
        cacheKey: 'drive:thumb:itm_c',
        contentEtag: '"etag-c"',
        category: 'drive-thumbs',
        bytes: new Uint8Array(100).fill(3),
        mimeType: 'image/webp',
        extension: '.webp',
      });

      expect(c.evictedKeys).toEqual(['drive:thumb:itm_b']);
      expect(await filesystem.exists(a.entry.absolutePath)).toBe(true);
      expect(await filesystem.exists(b.entry.absolutePath)).toBe(false);
      expect(await filesystem.exists(c.entry.absolutePath)).toBe(true);

      const usage = await lru.getUsage();
      expect(usage.totalBytes).toBe(200);
      expect(usage.entryCount).toBe(2);
      expect(usage.maxBytes).toBe(250);
    } finally {
      await storage.close();
    }
  });

  it('revalidates cached files with If-None-Match 304 and updates bytes on new ETag', async () => {
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();
    const storage = await openMobileStorage({
      roots,
      scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_304' },
      driver,
      filesystem,
    });

    try {
      const lru = createAutomaticFileCache({
        cacheStore: storage.cache,
        automaticCacheDir: storage.layout.automaticCacheDir,
        filesystem,
        binaryFiles,
        maxBytes: 1024,
      });

      const v1Bytes = new TextEncoder().encode('version-1-bytes');
      const v2Bytes = new TextEncoder().encode('version-2-updated-bytes');
      let serverVersion: 1 | 2 = 1;
      const receivedIfNoneMatch: (string | null)[] = [];

      const mockFetch = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        const inm = headers.get('if-none-match');
        receivedIfNoneMatch.push(inm);
        const currentEtag = serverVersion === 1 ? '"v1-etag"' : '"v2-etag"';
        const currentBytes = serverVersion === 1 ? v1Bytes : v2Bytes;
        if (inm === currentEtag) {
          return new Response(null, {
            status: 304,
            headers: { ETag: currentEtag },
          });
        }
        return new Response(currentBytes, {
          status: 200,
          headers: {
            ETag: currentEtag,
            'Content-Type': 'text/plain',
          },
        });
      }) as unknown as typeof fetch;

      // 1. Initial miss downloads v1.
      const first = await lru.fetchOrRevalidate({
        cacheKey: 'drive:preview:itm_1',
        url: 'https://outpost.example.test/api/v1/drive/items/itm_1/content',
        category: 'drive-previews',
        extension: '.txt',
        fetchImpl: mockFetch,
      });
      expect(first.status).toBe('downloaded');
      if (first.status !== 'downloaded') throw new Error('expected downloaded');
      expect(first.entry.contentEtag).toBe('"v1-etag"');
      expect(receivedIfNoneMatch).toEqual([null]);

      // 2. Revalidation with matching ETag sends If-None-Match and receives 304 without re-downloading.
      const second = await lru.fetchOrRevalidate({
        cacheKey: 'drive:preview:itm_1',
        url: 'https://outpost.example.test/api/v1/drive/items/itm_1/content',
        category: 'drive-previews',
        extension: '.txt',
        fetchImpl: mockFetch,
      });
      expect(second.status).toBe('revalidated');
      if (second.status !== 'revalidated') throw new Error('expected revalidated');
      expect(second.httpStatus).toBe(304);
      expect(receivedIfNoneMatch).toEqual([null, '"v1-etag"']);

      // 3. Expected ContentETag match returns immediate local hit with zero network call.
      const third = await lru.fetchOrRevalidate({
        cacheKey: 'drive:preview:itm_1',
        url: 'https://outpost.example.test/api/v1/drive/items/itm_1/content',
        category: 'drive-previews',
        expectedContentEtag: '"v1-etag"',
        fetchImpl: mockFetch,
      });
      expect(third.status).toBe('hit');
      expect(mockFetch).toHaveBeenCalledTimes(2);

      // 4. Server updates content -> If-None-Match misses -> downloads v2 and updates cache.
      serverVersion = 2;
      const fourth = await lru.fetchOrRevalidate({
        cacheKey: 'drive:preview:itm_1',
        url: 'https://outpost.example.test/api/v1/drive/items/itm_1/content',
        category: 'drive-previews',
        extension: '.txt',
        fetchImpl: mockFetch,
      });
      expect(fourth.status).toBe('downloaded');
      if (fourth.status !== 'downloaded') throw new Error('expected downloaded');
      expect(fourth.entry.contentEtag).toBe('"v2-etag"');
      expect(new TextDecoder().decode((await lru.readBytes('drive:preview:itm_1'))!)).toBe(
        'version-2-updated-bytes',
      );
    } finally {
      await storage.close();
    }
  });

  it('routes scoped-cache-file callers (images, attachments, previews) through the shared LRU cache', async () => {
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();
    const storage = await openMobileStorage({
      roots,
      scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_scoped' },
      driver,
      filesystem,
    });

    try {
      const lru = createAutomaticFileCache({
        cacheStore: storage.cache,
        automaticCacheDir: storage.layout.automaticCacheDir,
        filesystem,
        binaryFiles,
        maxBytes: 220,
      });

      // 1. AuthorizedImage writes an image through scoped-cache-file.
      const img = await writeScopedCacheFile({
        automaticCache: lru,
        automaticCacheDir: storage.layout.automaticCacheDir,
        subDir: 'auth-images',
        filename: 'avatar-1.jpg',
        bytes: new Uint8Array(100).fill(7),
        contentEtag: '"img-etag-1"',
        mimeType: 'image/jpeg',
      });
      expect(img.uri).toContain('auth-images/avatar-1.jpg');

      // 2. Mail attachment downloads through scoped-cache-file with If-None-Match support.
      const attBytes = new Uint8Array(100).fill(8);
      const mockFetch = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const inm = new Headers(init?.headers).get('if-none-match');
        if (inm === '"att-etag-1"') {
          return new Response(null, { status: 304, headers: { ETag: '"att-etag-1"' } });
        }
        return new Response(attBytes, {
          status: 200,
          headers: { ETag: '"att-etag-1"', 'Content-Type': 'application/pdf' },
        });
      }) as unknown as typeof fetch;

      const dl1 = await downloadScopedCacheFile({
        automaticCache: lru,
        automaticCacheDir: storage.layout.automaticCacheDir,
        subDir: 'mail-attachments',
        filename: 'invoice.pdf',
        url: 'https://outpost.example.test/api/v1/mail/messages/m1/parts/1',
        fetchImpl: mockFetch,
      });
      expect(dl1.status).toBe('downloaded');

      // Re-downloading hits 304 revalidation and touches mail-attachments/invoice.pdf.
      const dl2 = await downloadScopedCacheFile({
        automaticCache: lru,
        automaticCacheDir: storage.layout.automaticCacheDir,
        subDir: 'mail-attachments',
        filename: 'invoice.pdf',
        url: 'https://outpost.example.test/api/v1/mail/messages/m1/parts/1',
        fetchImpl: mockFetch,
      });
      expect(dl2.status).toBe('revalidated');

      // 3. Registering a third file (100 bytes) in the same shared cache evicts the oldest (avatar-1.jpg).
      const previewAbsPath = path.join(
        storage.layout.automaticCacheDir,
        'drive-previews',
        'deck.pdf',
      );
      await binaryFiles.writeBytes(previewAbsPath, new Uint8Array(100).fill(9));
      const reg = await registerScopedCacheFile({
        automaticCache: lru,
        subDir: 'drive-previews',
        filename: 'deck.pdf',
        sizeBytes: 100,
        contentEtag: '"deck-etag-1"',
        mimeType: 'application/pdf',
      });
      expect(reg?.evictedKeys).toEqual(['scoped:auth-images/avatar-1.jpg']);
      expect(await filesystem.exists(path.join(storage.layout.automaticCacheDir, 'auth-images', 'avatar-1.jpg'))).toBe(false);
      expect(await filesystem.exists(previewAbsPath)).toBe(true);

      // 4. Removing a scoped file removes both DB entry and disk file.
      await removeScopedCacheFile({
        automaticCache: lru,
        subDir: 'drive-previews',
        filename: 'deck.pdf',
      });
      expect(await filesystem.exists(previewAbsPath)).toBe(false);
      expect((await lru.getUsage()).entryCount).toBe(1);
    } finally {
      await storage.close();
    }
  });

  it('reconciles orphan files on disk and wipes automatic-cache/ on every cache.db rebuild (schema bump or rebuildCache) while preserving durable.db and available-offline/', async () => {
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();
    const scope = { instanceUrl: 'https://outpost.example.test', userId: 'usr_orphan' };

    // 1. Open at v3, seed durable.db + available-offline/ + automatic-cache/ file, close.
    const v3 = await openMobileStorage({
      roots,
      scope,
      driver,
      filesystem,
      cacheSchemaVersion: 3,
    });
    const offlineFile = path.join(v3.layout.availableOfflineDir, 'keep-me.pdf');
    const staleAutoFile = path.join(v3.layout.automaticCacheDir, 'auth-images', 'stale-v3.jpg');
    await v3.durable.enqueuePendingChange({
      id: 'chg_durable_keep',
      itemKey: 'note:n1',
      entityType: 'note',
      entityId: 'n1',
      action: 'note.save',
      payload: { content: 'must survive' },
      idempotencyKey: 'idem-keep-v4',
    });
    await binaryFiles.writeBytes(offlineFile, new Uint8Array([1, 2, 3, 4]));
    await binaryFiles.writeBytes(staleAutoFile, new Uint8Array(64).fill(5));
    await v3.close();

    // 2. Reopen at v4 (schema bump 3 -> 4): MUST clear automatic-cache/ while preserving durable.db + available-offline/.
    const v4 = await openMobileStorage({
      roots,
      scope,
      driver,
      filesystem,
    });
    try {
      expect(v4.cacheRebuiltOnOpen).toBe(true);
      expect(v4.previousCacheSchemaVersion).toBe(3);
      expect(await filesystem.exists(staleAutoFile)).toBe(false);
      expect(await filesystem.sizeBytes(v4.layout.automaticCacheDir)).toBe(0);
      expect(await filesystem.exists(offlineFile)).toBe(true);
      expect((await v4.durable.getPendingChangeById('chg_durable_keep'))?.id).toBe(
        'chg_durable_keep',
      );

      // 3. Reconcile catches an untracked orphan file and prunes a missing-on-disk DB row.
      const lru = createAutomaticFileCache({
        cacheStore: v4.cache,
        automaticCacheDir: v4.layout.automaticCacheDir,
        filesystem,
        binaryFiles,
        maxBytes: 1024,
      });
      const tracked = await lru.put({
        cacheKey: 'drive:thumb:kept',
        contentEtag: '"kept"',
        bytes: new Uint8Array(32).fill(1),
      });
      const osPurged = await lru.put({
        cacheKey: 'drive:thumb:os-purged',
        contentEtag: '"purged"',
        bytes: new Uint8Array(32).fill(2),
      });
      await binaryFiles.deleteFile(osPurged.entry.absolutePath);

      const orphanPath = path.join(v4.layout.automaticCacheDir, 'orphan-untracked.bin');
      await writeFile(orphanPath, Buffer.alloc(48, 9));

      const rec = await lru.reconcile();
      expect(rec.removedOrphanFiles).toBe(1);
      expect(rec.prunedMissingRows).toBe(1);
      expect(await filesystem.exists(orphanPath)).toBe(false);
      expect(await filesystem.exists(tracked.entry.absolutePath)).toBe(true);

      // 4. Explicit rebuildCache() (410 resync) ALSO clears automatic-cache/ while preserving durable.db + available-offline/.
      await v4.rebuildCache();
      expect(await filesystem.exists(tracked.entry.absolutePath)).toBe(false);
      expect(await filesystem.sizeBytes(v4.layout.automaticCacheDir)).toBe(0);
      expect(await filesystem.exists(offlineFile)).toBe(true);
      expect((await v4.durable.getPendingChangeById('chg_durable_keep'))?.id).toBe(
        'chg_durable_keep',
      );
    } finally {
      await v4.close();
    }
  });
});
