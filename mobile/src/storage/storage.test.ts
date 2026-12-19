import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { hashKey } from '@tanstack/react-query';

import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from './node-sqlite-adapter';
import type { StorageRootPaths } from './paths';
import {
  CacheProjectionError,
  openMobileStorage,
  wipeAllMobileStorage,
} from './storage';

describe('MobileStorage facade, durable-before-cache discipline, cache clear, and wipe (ADR-0036)', () => {
  let tempDir: string;
  let roots: StorageRootPaths;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-storage-'));
    roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('enforces durable-before-cache write ordering and survives a crash between durable commit and cache update', async () => {
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const scope = { instanceUrl: 'https://outpost.example.test', userId: 'usr_maya' };

    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const events: string[] = [];

    try {
      // 1. Happy path executes durable commit strictly before cache update.
      const okResult = await storage.writeDurableThenCache({
        writeDurable: async (durable) => {
          events.push('durable:start');
          const row = await durable.enqueuePendingChange({
            id: 'chg_ok_1',
            itemKey: 'note:nt_1',
            entityType: 'note',
            entityId: 'nt_1',
            action: 'note.update',
            payload: { title: 'Saved cleanly' },
            idempotencyKey: 'idem-ok-1',
          });
          events.push('durable:done');
          return row;
        },
        writeCache: async (cache, durableRow) => {
          events.push('cache:start');
          await cache.saveQuerySnapshot({
            queryHash: hashKey(['note', durableRow.entityId]),
            queryKey: ['note', durableRow.entityId],
            data: { id: durableRow.entityId, title: 'Saved cleanly' },
            dataUpdatedAt: 1_766_070_000_000,
            etag: null,
            latestSeq: null,
            persistedAt: '2026-12-18T15:00:00.000Z',
          });
          events.push('cache:done');
          return 'projected';
        },
      });
      expect(events).toEqual(['durable:start', 'durable:done', 'cache:start', 'cache:done']);
      expect(okResult.durableResult.id).toBe('chg_ok_1');
      expect(okResult.cacheResult).toBe('projected');

      // 2. If durable write fails, cache projection is NEVER invoked.
      let cacheCalledOnDurableFailure = false;
      await expect(
        storage.writeDurableThenCache({
          writeDurable: async () => {
            throw new Error('durable disk full');
          },
          writeCache: async () => {
            cacheCalledOnDurableFailure = true;
          },
        }),
      ).rejects.toThrow('durable disk full');
      expect(cacheCalledOnDurableFailure).toBe(false);

      // 3. Simulated crash between durable commit and cache update leaves the
      //    pending change durably committed and never leaves cache ahead of durable.
      let caughtError: unknown;
      try {
        await storage.writeDurableThenCache({
          writeDurable: async (durable) =>
            durable.enqueuePendingChange({
              id: 'chg_crash_1',
              itemKey: 'note:nt_2',
              entityType: 'note',
              entityId: 'nt_2',
              action: 'note.update',
              payload: { title: 'Must survive crash' },
              idempotencyKey: 'idem-crash-1',
            }),
          onAfterDurableCommit: () => {
            throw new Error('simulated process kill mid-write');
          },
          writeCache: async (cache) => {
            await cache.saveQuerySnapshot({
              queryHash: hashKey(['note', 'nt_2']),
              queryKey: ['note', 'nt_2'],
              data: { id: 'nt_2', title: 'Should not be written' },
              dataUpdatedAt: 1_766_070_001_000,
              etag: null,
              latestSeq: null,
              persistedAt: '2026-12-18T15:01:00.000Z',
            });
          },
        });
      } catch (error) {
        caughtError = error;
      }

      expect(caughtError).toBeInstanceOf(CacheProjectionError);
      expect((caughtError as CacheProjectionError<{ id: string }>).durableResult.id).toBe(
        'chg_crash_1',
      );
    } finally {
      await storage.close();
    }

    // Reopen fresh from disk: durable row survived, cache snapshot for nt_2 was never written.
    const reopened = await openMobileStorage({ roots, scope, driver, filesystem });
    try {
      const surviving = await reopened.durable.getPendingChangeById('chg_crash_1');
      expect(surviving?.payload).toEqual({ title: 'Must survive crash' });
      const missingCache = await reopened.cache.getQuerySnapshot(hashKey(['note', 'nt_2']));
      expect(missingCache).toBeNull();
    } finally {
      await reopened.close();
    }
  });

  it('clearCache() empties cache DB and automatic file tier while preserving durable DB, durable files, and handoff', async () => {
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const scope = { instanceUrl: 'https://outpost.example.test', userId: 'usr_maya' };

    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    try {
      await storage.durable.enqueuePendingChange({
        id: 'chg_durable_keep',
        itemKey: 'task:t1',
        entityType: 'task',
        entityId: 't1',
        action: 'task.update',
        payload: { title: 'Keep me' },
        idempotencyKey: 'idem-keep',
      });
      await storage.cache.setSyncCursor('77');
      await storage.cache.saveQuerySnapshot({
        queryHash: hashKey(['tasks']),
        queryKey: ['tasks'],
        data: [{ id: 't1' }],
        dataUpdatedAt: 1_766_070_000_000,
        etag: null,
        latestSeq: '77',
        persistedAt: '2026-12-18T15:00:00.000Z',
      });

      const autoFile = path.join(storage.layout.automaticCacheDir, 'thumb.jpg');
      const offlineFile = path.join(storage.layout.availableOfflineDir, 'manual.pdf');
      const uploadFile = path.join(storage.layout.pendingUploadsDir, 'photo.heic');
      const handoffFile = path.join(storage.layout.handoffDir, 'share-capture.json');

      await writeFile(autoFile, Buffer.alloc(2048, 1));
      await writeFile(offlineFile, Buffer.alloc(1024, 2));
      await writeFile(uploadFile, Buffer.alloc(512, 3));
      await writeFile(handoffFile, '{"capture":true}');

      const beforeUsage = await storage.getStorageUsage();
      expect(beforeUsage.automaticCacheBytes).toBe(2048);
      expect(beforeUsage.cacheDbBytes).toBeGreaterThan(0);
      expect(beforeUsage.totalCacheBytes).toBe(
        beforeUsage.cacheDbBytes + beforeUsage.automaticCacheBytes,
      );
      expect(beforeUsage.durableFilesBytes).toBe(1536);
      expect(beforeUsage.handoffBytes).toBeGreaterThan(0);

      await storage.clearCache();

      expect(await storage.cache.getSyncCursor()).toBeNull();
      expect(await storage.cache.listQuerySnapshots()).toEqual([]);
      expect(await filesystem.exists(autoFile)).toBe(false);

      // Durable DB, Available Offline, Pending Uploads, and hand-off folder remain intact.
      expect((await storage.durable.getPendingChangeById('chg_durable_keep'))?.id).toBe(
        'chg_durable_keep',
      );
      expect(await filesystem.exists(offlineFile)).toBe(true);
      expect(await filesystem.exists(uploadFile)).toBe(true);
      expect(await filesystem.exists(handoffFile)).toBe(true);

      const afterUsage = await storage.getStorageUsage();
      expect(afterUsage.automaticCacheBytes).toBe(0);
      expect(afterUsage.durableFilesBytes).toBe(1536);
    } finally {
      await storage.close();
    }
  });

  it('wipeScope() erases only the target scope and wipeAllMobileStorage() erases every scope', async () => {
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const aliceScope = { instanceUrl: 'https://outpost.example.test', userId: 'usr_alice' };
    const bobScope = { instanceUrl: 'https://outpost.example.test', userId: 'usr_bob' };

    const alice = await openMobileStorage({ roots, scope: aliceScope, driver, filesystem });
    const bob = await openMobileStorage({ roots, scope: bobScope, driver, filesystem });

    await alice.durable.enqueuePendingChange({
      id: 'chg_alice',
      itemKey: 'note:a1',
      entityType: 'note',
      entityId: 'a1',
      action: 'note.update',
      payload: { body: 'alice secret' },
      idempotencyKey: 'idem-alice',
    });
    await writeFile(path.join(alice.layout.automaticCacheDir, 'a.bin'), Buffer.alloc(64));
    await writeFile(path.join(alice.layout.handoffDir, 'a.json'), '{}');

    await bob.durable.enqueuePendingChange({
      id: 'chg_bob',
      itemKey: 'note:b1',
      entityType: 'note',
      entityId: 'b1',
      action: 'note.update',
      payload: { body: 'bob secret' },
      idempotencyKey: 'idem-bob',
    });
    await writeFile(path.join(bob.layout.automaticCacheDir, 'b.bin'), Buffer.alloc(64));
    await writeFile(path.join(bob.layout.handoffDir, 'b.json'), '{}');

    // Wiping Alice leaves Bob completely untouched (including shared inst_<hash> parent).
    await alice.wipeScope();
    expect(await filesystem.exists(alice.layout.persistentScopeDir)).toBe(false);
    expect(await filesystem.exists(alice.layout.cacheScopeDir)).toBe(false);
    expect(await filesystem.exists(alice.layout.handoffDir)).toBe(false);
    expect(await filesystem.exists(alice.layout.persistentInstanceDir)).toBe(true);

    expect((await bob.durable.getPendingChangeById('chg_bob'))?.id).toBe('chg_bob');
    expect(await filesystem.exists(bob.layout.automaticCacheDir)).toBe(true);

    // Wiping the last User on the Instance also removes the empty inst_<hash> parent folder.
    await bob.wipeScope();
    expect(await filesystem.exists(bob.layout.persistentScopeDir)).toBe(false);
    expect(await filesystem.exists(bob.layout.persistentInstanceDir)).toBe(false);
    expect(await filesystem.exists(bob.layout.cacheInstanceDir)).toBe(false);
    expect(await filesystem.exists(bob.layout.handoffInstanceDir!)).toBe(false);

    // Full device wipe removes all remaining scopes and handoff roots cleanly.
    const carol = await openMobileStorage({
      roots,
      scope: { instanceUrl: 'https://other.example.test', userId: 'usr_carol' },
      driver,
      filesystem,
    });
    await carol.close();
    await wipeAllMobileStorage(roots, filesystem);
    expect(await filesystem.exists(carol.layout.persistentScopeDir)).toBe(false);
    expect(await filesystem.exists(carol.layout.cacheScopeDir)).toBe(false);
    expect(await filesystem.exists(carol.layout.handoffDir)).toBe(false);
  });

  it('wipeScope() still deletes all user files even if closing a database handle fails', async () => {
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const scope = { instanceUrl: 'https://outpost.example.test', userId: 'usr_stuck' };

    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    await writeFile(path.join(storage.layout.automaticCacheDir, 'secret.jpg'), 'secret');
    await writeFile(path.join(storage.layout.handoffDir, 'capture.json'), 'secret');

    jest.spyOn(storage.cache, 'close').mockRejectedValueOnce(new Error('stuck cache handle'));

    await expect(storage.wipeScope()).rejects.toThrow('stuck cache handle');

    // Despite close() throwing, all user files and directories were wiped.
    expect(await filesystem.exists(storage.layout.persistentScopeDir)).toBe(false);
    expect(await filesystem.exists(storage.layout.cacheScopeDir)).toBe(false);
    expect(await filesystem.exists(storage.layout.handoffDir)).toBe(false);
    expect(await filesystem.exists(storage.layout.persistentInstanceDir)).toBe(false);
  });
});
