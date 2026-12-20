import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

import {
  getQuerySeq,
  recordQuerySeq,
  requireData,
} from '@outpost/api-client';
import { QueryClient, hashKey } from '@tanstack/react-query';

import {
  CACHE_SCHEMA_VERSION,
  CacheProjectionError,
  attachQueryCachePersistence,
  hydrateQueryClientFromCache,
  openMobileStorage,
} from '../../src/storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../../src/storage/node-sqlite-adapter';
import { createTempMobileStorageRoots, startTestOutpostServer } from './harness';

const execFileAsync = promisify(execFile);

describe('Mobile two-file SQLite storage against live TLS Outpost server', () => {
  it('fetches live HTTPS API data, persists query snapshots and sync cursor, and hydrates a fresh QueryClient with zero network', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();

    try {
      // Prove strict TLS verification succeeds via NODE_EXTRA_CA_CERTS in a fresh
      // Node process and rejects with a certificate verification error when the
      // local CA is omitted.
      const caCheckScript = `
        fetch(${JSON.stringify(`${server.baseUrl}/api/v1/meta`)})
          .then(async (res) => {
            if (!res.ok) process.exit(2);
            const body = await res.json();
            process.stdout.write(String(body.mobile_protocol_revision));
          })
          .catch((err) => {
            const detail = err?.cause?.code ?? err?.code ?? err?.message ?? String(err);
            process.stderr.write(String(detail));
            process.exit(3);
          });
      `;
      const trustedChild = await execFileAsync(process.execPath, ['-e', caCheckScript], {
        env: {
          ...process.env,
          NODE_EXTRA_CA_CERTS: server.tls.caCertPath,
        },
      });
      assert.equal(trustedChild.stdout.trim(), '1');

      const untrustedEnv: NodeJS.ProcessEnv = { ...process.env };
      delete untrustedEnv.NODE_EXTRA_CA_CERTS;
      await assert.rejects(
        execFileAsync(process.execPath, ['-e', caCheckScript], {
          env: untrustedEnv,
        }),
        (err: unknown) => {
          const execErr = err as { code?: number; stderr?: string };
          assert.equal(execErr.code, 3);
          assert.match(
            execErr.stderr ?? '',
            /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|CERT/i,
          );
          return true;
        },
      );

      // Pair a real outpost-mobile token family over HTTPS and confirm
      // OUTPOST_PUBLIC_URL matches the exact bound loopback HTTPS port.
      const session = await server.bootstrapMobileSession({
        email: 'maya@example.test',
        username: 'maya',
      });
      assert.match(session.familyId, /^oaf_/);
      assert.equal(session.pairingInstanceUrl, server.baseUrl);

      const scope = {
        instanceUrl: server.baseUrl,
        userId: session.userId,
      };

      const meKey = ['me', 'profile'] as const;
      const prefsKey = ['me', 'preferences'] as const;
      let expectedProfile: unknown;
      let expectedPreferences: unknown;
      let expectedLatestSeq: string;
      let expectedPrefsSeq: bigint | undefined;

      const storage1 = await openMobileStorage({
        roots: device.roots,
        scope,
        driver,
        filesystem,
      });

      try {
        const queryClient1 = new QueryClient();
        const persistence = attachQueryCachePersistence(queryClient1, storage1.cache);

        try {
          const meResult = await session.apiClient.GET('/api/v1/me');
          const meData = requireData(meResult);
          expectedProfile = meData;
          queryClient1.setQueryData(meKey, meData);

          const prefsResult = await session.apiClient.GET('/api/v1/me/preferences');
          const prefsData = requireData(prefsResult);
          expectedPreferences = prefsData;
          recordQuerySeq(prefsResult.response, { client: queryClient1, queryKey: prefsKey });
          expectedPrefsSeq = getQuerySeq(queryClient1, hashKey(prefsKey));
          assert.notEqual(
            expectedPrefsSeq,
            undefined,
            'GET /api/v1/me/preferences must return X-Outpost-Latest-Seq',
          );
          queryClient1.setQueryData(prefsKey, prefsData);

          const syncResult = await session.apiClient.GET('/api/v1/sync/changes', {
            params: { query: { since: 0 } },
          });
          const syncData = requireData(syncResult);
          expectedLatestSeq = String(syncData.latest_seq);
          await storage1.cache.setSyncCursor(expectedLatestSeq);

          await persistence.flush();
        } finally {
          await persistence.dispose();
          queryClient1.clear();
        }
      } finally {
        await storage1.close();
      }

      // Tear down the live server BEFORE cold-starting the second QueryClient
      // to prove instant cached startup works completely offline.
      await server.stop();
      assert.equal(await filesystem.exists(server.tempDir), false);

      const storage2 = await openMobileStorage({
        roots: device.roots,
        scope,
        driver,
        filesystem,
      });

      try {
        assert.equal(storage2.cacheRebuiltOnOpen, false);
        const coldQueryClient = new QueryClient();
        try {
          const hydrated = await hydrateQueryClientFromCache(coldQueryClient, storage2.cache);
          assert.equal(hydrated.hydratedCount, 2);
          assert.equal(hydrated.skippedCount, 0);

          assert.deepEqual(coldQueryClient.getQueryData(meKey), expectedProfile);
          assert.deepEqual(coldQueryClient.getQueryData(prefsKey), expectedPreferences);
          assert.equal(getQuerySeq(coldQueryClient, hashKey(prefsKey)), expectedPrefsSeq);

          const cursor = await storage2.cache.getSyncCursor();
          assert.equal(cursor?.lastSeq, expectedLatestSeq);
        } finally {
          coldQueryClient.clear();
        }
      } finally {
        await storage2.close();
      }
    } finally {
      await server.stop();
      await device.cleanup();
    }
  });

  it('rebuilds cache on schema change or clearCache() while preserving durable DB rows, durable files, and mid-write crash safety', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();

    try {
      const session = await server.bootstrapMobileSession({
        email: 'storage@example.test',
        username: 'storageuser',
      });
      const scope = {
        instanceUrl: server.baseUrl,
        userId: session.userId,
      };

      const meData = requireData(await session.apiClient.GET('/api/v1/me'));

      const storage1 = await openMobileStorage({
        roots: device.roots,
        scope,
        driver,
        filesystem,
        cacheSchemaVersion: CACHE_SCHEMA_VERSION,
      });

      const autoFile = path.join(storage1.layout.automaticCacheDir, 'preview.png');
      const offlineFile = path.join(storage1.layout.availableOfflineDir, 'handbook.pdf');
      const handoffFile = path.join(storage1.layout.handoffDir, 'capture.json');

      try {
        await storage1.writeDurableThenCache({
          writeDurable: async (durable) =>
            durable.enqueuePendingChange({
              id: 'chg_live_1',
              itemKey: 'note:nt_live_1',
              entityType: 'note',
              entityId: 'nt_live_1',
              action: 'note.update',
              payload: { title: 'Offline edit 1', userId: meData.id },
              idempotencyKey: 'idem-live-1',
              ifMatch: '"etag-1"',
            }),
          writeCache: async (cache, row) => {
            await cache.saveQuerySnapshot({
              queryHash: hashKey(['note', row.entityId]),
              queryKey: ['note', row.entityId],
              data: { id: row.entityId, title: 'Offline edit 1' },
              dataUpdatedAt: Date.now(),
              etag: '"etag-1"',
              latestSeq: '1',
              persistedAt: new Date().toISOString(),
            });
            await cache.setSyncCursor('1');
          },
        });

        // Simulate a crash strictly between durable commit and cache update.
        await assert.rejects(
          storage1.writeDurableThenCache({
            writeDurable: async (durable) =>
              durable.enqueuePendingChange({
                id: 'chg_live_crash',
                itemKey: 'note:nt_live_2',
                entityType: 'note',
                entityId: 'nt_live_2',
                action: 'note.update',
                payload: { title: 'Committed before crash' },
                idempotencyKey: 'idem-live-crash',
              }),
            onAfterDurableCommit: () => {
              throw new Error('simulated crash between durable and cache');
            },
            writeCache: async () => {
              assert.fail('writeCache must not run after onAfterDurableCommit throws');
            },
          }),
          (error: unknown) =>
            error instanceof CacheProjectionError &&
            (error.durableResult as { id: string }).id === 'chg_live_crash',
        );

        await writeFile(autoFile, Buffer.alloc(1024, 5));
        await writeFile(offlineFile, Buffer.alloc(512, 6));
        await writeFile(handoffFile, '{"id":"cap_1"}');
      } finally {
        await storage1.close();
      }

      // Bump cache schema version -> rebuilds cache.db AND clears automatic-cache/ so no orphans
      // escape the 2 GiB LRU cap, while durable.db, available-offline/, and handoff/ stay untouched.
      const storage2 = await openMobileStorage({
        roots: device.roots,
        scope,
        driver,
        filesystem,
        cacheSchemaVersion: CACHE_SCHEMA_VERSION + 1,
      });

      try {
        assert.equal(storage2.cacheRebuiltOnOpen, true);
        assert.equal(storage2.previousCacheSchemaVersion, CACHE_SCHEMA_VERSION);
        assert.equal(await storage2.cache.getSyncCursor(), null);
        assert.deepEqual(await storage2.cache.listQuerySnapshots(), []);
        assert.equal(await filesystem.exists(autoFile), false);
        assert.equal(await filesystem.exists(offlineFile), true);
        assert.equal(await filesystem.exists(handoffFile), true);

        const pendingRows = await storage2.durable.listPendingChanges();
        assert.deepEqual(
          pendingRows.map((row) => row.id),
          ['chg_live_1', 'chg_live_crash'],
        );

        // Populate cache and automatic-cache/ again from live TLS response, then run clearCache().
        const prefsData = requireData(await session.apiClient.GET('/api/v1/me/preferences'));
        await storage2.cache.saveQuerySnapshot({
          queryHash: hashKey(['me', 'preferences']),
          queryKey: ['me', 'preferences'],
          data: prefsData,
          dataUpdatedAt: Date.now(),
          etag: null,
          latestSeq: null,
          persistedAt: new Date().toISOString(),
        });
        await writeFile(autoFile, Buffer.alloc(1024, 7));

        const usageBefore = await storage2.getStorageUsage();
        assert.equal(usageBefore.automaticCacheBytes, 1024);
        assert.equal(usageBefore.durableFilesBytes, 512);

        await storage2.clearCache();

        assert.deepEqual(await storage2.cache.listQuerySnapshots(), []);
        assert.equal(await filesystem.exists(autoFile), false);
        assert.equal(await filesystem.exists(offlineFile), true);
        assert.equal(await filesystem.exists(handoffFile), true);
        assert.equal(await storage2.durable.countPendingChanges(), 2);

        // Full wipe removes both SQLite DBs, file tiers, and handoff folder.
        await storage2.wipeScope();
        assert.equal(await filesystem.exists(storage2.layout.persistentScopeDir), false);
        assert.equal(await filesystem.exists(storage2.layout.cacheScopeDir), false);
        assert.equal(await filesystem.exists(storage2.layout.handoffDir), false);
      } finally {
        await storage2.close();
      }
    } finally {
      await server.stop();
      await device.cleanup();
    }
  });
});
