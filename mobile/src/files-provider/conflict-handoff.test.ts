import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { sha256Hex } from '../core/sha256';
import {
  DRIVE_PENDING_ACTIONS,
  DRIVE_QUEUE_ERROR_CODES,
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerDriveReplayRules,
  resolveDriveConflictKeepBoth,
  resolveDriveConflictKeepMine,
} from '../queue';
import {
  createDurableDriveStagingStore,
  openDurableDatabase,
  wipeAllMobileStorage,
  type StorageRootPaths,
} from '../storage';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
  createNodeTextFileStore,
} from '../storage/node-sqlite-adapter';
import {
  FILES_PROVIDER_CONFLICT_SCHEMA_VERSION,
  createFilesProviderConflictHandoffStore,
  createFilesProviderConflictIngestor,
  parseFilesProviderConflictEnvelope,
  resolveFilesProviderConflictHandoffRoot,
  resolveFilesProviderConflictStagedFilePath,
  type FilesProviderConflictEnvelope,
} from './index';

function makeEnvelope(
  overrides: Partial<FilesProviderConflictEnvelope> = {},
): FilesProviderConflictEnvelope {
  return {
    schemaVersion: FILES_PROVIDER_CONFLICT_SCHEMA_VERSION,
    conflictId: 'fp_cnf_001',
    instanceUrl: 'https://outpost.example.test',
    userId: 'usr_maya',
    source: 'ios_file_provider',
    conflictKind: 'version_conflict',
    mutationKind: 'file_edit',
    itemId: 'itm_notes_1',
    itemKind: 'file',
    itemName: 'Spec.md',
    itemPath: 'Projects/Spec.md',
    parentId: 'fld_projects',
    mimeType: 'text/markdown',
    idempotencyKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    createdAt: '2026-12-23T10:00:00.000Z',
    localVersion: {
      relativePath: 'files/fp_cnf_001/local-Spec.md',
      contentText: 'Edited in Apple Files offline',
      contentSha256: sha256Hex('Edited in Apple Files offline'),
      byteSize: 29,
      modifiedAt: '2026-12-23T09:58:00.000Z',
      deviceName: 'iPhone 16 Pro',
      baseWriteEtag: '"w-base-1"',
    },
    serverVersion: {
      relativePath: 'files/fp_cnf_001/server-Spec.md',
      contentText: 'Edited on Linux desktop',
      contentSha256: sha256Hex('Edited on Linux desktop'),
      byteSize: 23,
      writeEtag: '"w-server-2"',
      modifiedAt: '2026-12-23T09:59:00.000Z',
      lastModifiedDeviceName: 'ThinkPad X1',
      lastModifiedSource: 'drive',
    },
    ...overrides,
  };
}

describe('Files-provider shared conflict hand-off contract (#1287 / #1289 / #1290)', () => {
  it('validates envelopes strictly, normalizes instanceUrl, and blocks path traversal in relativePath', () => {
    const ok = parseFilesProviderConflictEnvelope(
      makeEnvelope({ instanceUrl: 'https://OUTPOST.EXAMPLE.TEST/drive/files' }),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.envelope.instanceUrl).toBe('https://outpost.example.test');
      expect(ok.envelope.serverVersion?.lastModifiedDeviceName).toBe('ThinkPad X1');
      expect(ok.envelope.serverVersion?.lastModifiedSource).toBe('drive');
    }

    // Rejects HTTP (non-HTTPS) instanceUrl.
    const badScheme = parseFilesProviderConflictEnvelope(
      makeEnvelope({ instanceUrl: 'http://outpost.example.test' }),
    );
    expect(badScheme.ok).toBe(false);

    // Rejects path traversal escaping files/ sandbox.
    const badPath = parseFilesProviderConflictEnvelope(
      makeEnvelope({
        localVersion: {
          ...makeEnvelope().localVersion,
          relativePath: 'files/../../etc/passwd',
        },
      }),
    );
    expect(badPath.ok).toBe(false);
    expect(resolveFilesProviderConflictStagedFilePath('/root', '../secret')).toBeNull();
    expect(resolveFilesProviderConflictStagedFilePath('/root', '/abs/path')).toBeNull();
    expect(
      resolveFilesProviderConflictStagedFilePath('/root', 'files/fp_cnf_001/local-Spec.md'),
    ).toBe('/root/files/fp_cnf_001/local-Spec.md');
  });

  it('ingests iOS File Provider and Android DocumentsProvider conflicts into durable.db, deduplicates, discards cross-account & malformed files, and resolves end-to-end', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-fp-conflicts-'));
    const roots: StorageRootPaths = {
      persistentBaseDir: path.join(dir, 'persistent'),
      cacheBaseDir: path.join(dir, 'cache'),
      handoffBaseDir: path.join(dir, 'app-group'),
    };
    const filesystem = createNodeStorageFilesystem();
    const textFiles = createNodeTextFileStore();
    const binaryFiles = createNodeBinaryFileStore();
    const handoffRootDir = resolveFilesProviderConflictHandoffRoot(roots);
    const store = createFilesProviderConflictHandoffStore({
      handoffRootDir,
      filesystem,
      textFiles,
      binaryFiles,
    });
    const durableStore = await openDurableDatabase({
      dbPath: path.join(dir, 'durable.db'),
      driver: createNodeSqliteDriver(),
    });
    const driveStagingStore = createDurableDriveStagingStore({ durableStore });
    const pendingUploadsDir = path.join(dir, 'pending-uploads');

    const registry = createPendingChangesRegistry();
    registerDriveReplayRules(registry, {
      durableStore,
      driveStagingStore,
      binaryFiles,
      filesystem,
      pendingUploadsDir,
    });

    const uploadedRequests: { name: string | null; collision: string | null; ifMatch: string | null; text: string }[] = [];
    const engine = createPendingChangesEngine({
      instanceUrl: 'https://outpost.example.test',
      durableStore,
      registry,
      authSession: {
        state: {
          status: 'signed_in',
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_fp',
          userId: 'usr_maya',
          protocolStatus: 'compatible',
          capabilities: ['drive_mutation_preconditions'],
        },
        getAccessToken: async () => 'tok_fp',
        refreshSession: async () => ({
          status: 'ok',
          accessToken: 'tok_fp_2',
          accessExpiresAt: '2026-12-23T12:00:00.000Z',
        }),
        signOut: async () => undefined,
      },
      fetchImpl: async (input, init) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        const url = new URL(req.url);
        if (url.pathname === '/api/v1/drive/items/itm_notes_1' && req.method === 'GET') {
          return new Response(
            JSON.stringify({
              id: 'itm_notes_1',
              kind: 'file',
              name: 'Spec.md',
              parent_id: 'fld_projects',
              write_etag: '"w-server-2"',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          const buf =
            init?.body instanceof Uint8Array
              ? init.body
              : new TextEncoder().encode(typeof init?.body === 'string' ? init.body : '');
          uploadedRequests.push({
            name: url.searchParams.get('name'),
            collision: url.searchParams.get('collision'),
            ifMatch: req.headers.get('if-match'),
            text: new TextDecoder().decode(buf),
          });
          return new Response(
            JSON.stringify({
              id: 'itm_saved',
              kind: 'file',
              name: url.searchParams.get('name'),
              write_etag: '"w-final"',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(null, { status: 404 });
      },
    });
    await engine.start();

    try {
      // 1. iOS File Provider conflict with staged local & server bytes.
      const iosEnvelope = makeEnvelope();
      await store.writeConflict(iosEnvelope, {
        localBytes: new TextEncoder().encode('Edited in Apple Files offline'),
        serverBytes: new TextEncoder().encode('Edited on Linux desktop'),
      });

      // 2. Android DocumentsProvider conflict.
      const androidEnvelope = makeEnvelope({
        conflictId: 'fp_cnf_android_002',
        source: 'android_documents_provider',
        itemId: 'itm_budget_2',
        itemName: 'Budget.csv',
        mimeType: 'text/csv',
        idempotencyKey: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        localVersion: {
          relativePath: 'files/fp_cnf_android_002/local-Budget.csv',
          contentText: 'a,1\nb,2',
          contentSha256: sha256Hex('a,1\nb,2'),
          byteSize: 7,
          modifiedAt: '2026-12-23T10:01:00.000Z',
          deviceName: 'Pixel 9',
          baseWriteEtag: '"w-and-1"',
        },
        serverVersion: {
          contentText: 'a,1\nb,9',
          contentSha256: sha256Hex('a,1\nb,9'),
          byteSize: 7,
          writeEtag: '"w-and-2"',
          modifiedAt: '2026-12-23T10:02:00.000Z',
          lastModifiedDeviceName: 'Safari on macOS',
          lastModifiedSource: 'web',
        },
      });
      await store.writeConflict(androidEnvelope, {
        localBytes: new TextEncoder().encode('a,1\nb,2'),
      });

      // 3. Cross-account conflict (must be discarded immediately without touching durable.db).
      await store.writeConflict(
        makeEnvelope({
          conflictId: 'fp_cnf_other_user',
          userId: 'usr_someone_else',
          idempotencyKey: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
          localVersion: {
            ...makeEnvelope().localVersion,
            relativePath: null,
          },
          serverVersion: null,
        }),
      );

      // 4. Malformed JSON & in-progress .tmp file (malformed deleted, .tmp ignored).
      await writeFile(path.join(store.conflictsDir, 'corrupt.json'), '{not-valid-json', 'utf8');
      await writeFile(path.join(store.conflictsDir, 'inflight.json.tmp'), '{"partial":', 'utf8');

      const ingestor = createFilesProviderConflictIngestor({
        store,
        durableStore,
        driveStagingStore,
        queueEngine: engine,
        binaryFiles,
        filesystem,
        pendingUploadsDir,
      });

      const firstRun = await ingestor.ingestForAccount({
        instanceUrl: 'https://outpost.example.test',
        userId: 'usr_maya',
      });
      expect(firstRun).toEqual({
        ingested: 2,
        deduplicated: 0,
        mismatchedDiscarded: 1,
        invalidDiscarded: 1,
        deferredNewerSchema: 0,
        failed: 0,
      });

      // Corrupt JSON was quarantined rather than silently deleted.
      expect(await filesystem.exists(path.join(store.quarantineDir, 'corrupt.json'))).toBe(true);

      // Only the .tmp file remains in the shared hand-off container.
      expect(await store.listConflictFiles()).toHaveLength(0);

      // Both conflicts are now in durable.db Pending Changes + drive_conflicts with full attribution.
      const pending = await durableStore.listPendingChanges({ status: 'conflict' });
      expect(pending.map((p) => p.id).sort()).toEqual([
        'chg_fp_fp_cnf_001',
        'chg_fp_fp_cnf_android_002',
      ]);
      expect(pending[0]!.action).toBe(DRIVE_PENDING_ACTIONS.FILE_EDIT);
      expect(pending[0]!.lastErrorCode).toBe(DRIVE_QUEUE_ERROR_CODES.VERSION_CONFLICT);

      const iosConflict = await driveStagingStore.getConflictByConflictId('fp_cnf_001');
      expect(iosConflict).toMatchObject({
        source: 'ios_file_provider',
        itemName: 'Spec.md',
        serverModifiedDeviceName: 'ThinkPad X1',
        serverModifiedSource: 'drive',
        localDeviceName: 'iPhone 16 Pro',
        serverWriteEtag: '"w-server-2"',
      });
      expect(iosConflict?.localRelPath).toBe('drive-conflicts/fp_cnf_001/local-Spec.md');
      expect(iosConflict?.serverRelPath).toBe('drive-conflicts/fp_cnf_001/server-Spec.md');

      // Re-writing the exact same conflictId deduplicates cleanly without creating a second row.
      await store.writeConflict(iosEnvelope, {
        localBytes: new TextEncoder().encode('Edited in Apple Files offline'),
      });
      const secondRun = await ingestor.ingestForAccount({
        instanceUrl: 'https://outpost.example.test',
        userId: 'usr_maya',
      });
      expect(secondRun.deduplicated).toBe(1);
      expect(secondRun.ingested).toBe(0);

      // Resolving the iOS conflict with Keep mine uploads the staged bytes with serverWriteEtag!
      await resolveDriveConflictKeepMine(engine, driveStagingStore, 'chg_fp_fp_cnf_001');
      await engine.flush();
      expect(
        uploadedRequests.some(
          (r) =>
            r.name === 'Spec.md' &&
            r.collision === 'replace' &&
            r.ifMatch === '"w-server-2"' &&
            r.text === 'Edited in Apple Files offline',
        ),
      ).toBe(true);

      // Resolving the Android conflict with Keep both uploads the canonical conflict copy!
      const keepBoth = await resolveDriveConflictKeepBoth(
        engine,
        driveStagingStore,
        'chg_fp_fp_cnf_android_002',
        {
          durableStore,
          localDeviceName: 'Pixel 9',
          nowIso: '2026-12-23T11:00:00.000Z',
          binaryFiles,
          filesystem,
          pendingUploadsDir,
        },
      );
      expect(keepBoth?.conflictCopyName).toBe('Budget (Conflict from Pixel 9 2026-12-23).csv');
      await engine.flush();
      expect(
        uploadedRequests.some(
          (r) =>
            r.name === 'Budget (Conflict from Pixel 9 2026-12-23).csv' &&
            r.text === 'a,1\nb,2',
        ),
      ).toBe(true);

      // Terminal wipe removes the conflict hand-off namespace completely (ADR-0036).
      await store.writeConflict(
        makeEnvelope({
          conflictId: 'fp_cnf_wipe_test',
          idempotencyKey: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          localVersion: { ...makeEnvelope().localVersion, relativePath: null },
          serverVersion: null,
        }),
      );
      expect(await filesystem.exists(handoffRootDir)).toBe(true);
      await wipeAllMobileStorage(roots, filesystem);
      expect(await filesystem.exists(handoffRootDir)).toBe(false);
    } finally {
      await engine.stop();
      await durableStore.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('preserves hand-off entries when staged local bytes are missing or corrupt, defers newer schemaVersion, rejects cross-conflict file paths, and repairs half-ingested crash state', async () => {
    const crossFolder = parseFilesProviderConflictEnvelope(
      makeEnvelope({
        conflictId: 'fp_cnf_own',
        localVersion: {
          ...makeEnvelope().localVersion,
          relativePath: 'files/fp_cnf_other/local.md',
        },
      }),
    );
    expect(crossFolder.ok).toBe(false);

    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-fp-hardening-'));
    const filesystem = createNodeStorageFilesystem();
    const textFiles = createNodeTextFileStore();
    const binaryFiles = createNodeBinaryFileStore();
    const durableStore = await openDurableDatabase({
      dbPath: path.join(tempDir, 'durable.db'),
      driver: createNodeSqliteDriver(),
    });
    const driveStagingStore = createDurableDriveStagingStore({ durableStore });

    try {
      const store = createFilesProviderConflictHandoffStore({
        handoffRootDir: path.join(tempDir, 'outpost-files-provider-conflicts'),
        filesystem,
        textFiles,
        binaryFiles,
      });
      const pendingUploadsDir = path.join(tempDir, 'pending-uploads');
      const ingestor = createFilesProviderConflictIngestor({
        store,
        durableStore,
        driveStagingStore,
        binaryFiles,
        filesystem,
        pendingUploadsDir,
      });

      // 1. Entry referencing missing local bytes must fail and stay on disk (never lose user's file).
      const missingBytesEnv = makeEnvelope({
        conflictId: 'fp_cnf_missing_bytes',
        localVersion: {
          relativePath: 'files/fp_cnf_missing_bytes/local.bin',
          contentText: null,
          contentSha256: sha256Hex('missing'),
          byteSize: 7,
          modifiedAt: '2026-12-23T12:00:00.000Z',
          deviceName: 'iPhone 16 Pro',
          baseWriteEtag: '"w-1"',
        },
        serverVersion: null,
      });
      await store.writeConflict(missingBytesEnv);

      // 2. Entry with newer schemaVersion must stay untouched on disk.
      await filesystem.ensureDir(store.conflictsDir);
      const newerPath = path.join(store.conflictsDir, 'fp_cnf_future.json');
      await writeFile(
        newerPath,
        JSON.stringify({ ...makeEnvelope({ conflictId: 'fp_cnf_future' }), schemaVersion: 99 }),
        'utf8',
      );

      // 3. Simulated mid-ingestion crash: pending_changes row exists WITHOUT drive_conflicts row.
      const crashEnv = makeEnvelope({
        conflictId: 'fp_cnf_crash',
        localVersion: {
          relativePath: 'files/fp_cnf_crash/local.md',
          contentText: 'Recovered after crash',
          contentSha256: sha256Hex('Recovered after crash'),
          byteSize: 21,
          modifiedAt: '2026-12-23T12:01:00.000Z',
          deviceName: 'iPhone 16 Pro',
          baseWriteEtag: '"w-1"',
        },
        serverVersion: {
          relativePath: null,
          contentText: 'Server version',
          contentSha256: sha256Hex('Server version'),
          byteSize: 14,
          writeEtag: '"w-server-9"',
          modifiedAt: '2026-12-23T11:59:00.000Z',
          lastModifiedDeviceName: 'MacBook Pro',
          lastModifiedSource: 'drive',
        },
      });
      await store.writeConflict(crashEnv, {
        localBytes: new TextEncoder().encode('Recovered after crash'),
      });
      await durableStore.enqueuePendingChange({
        id: 'chg_fp_fp_cnf_crash',
        itemKey: 'drive:itm_doc_1',
        entityType: 'drive',
        entityId: 'itm_doc_1',
        action: DRIVE_PENDING_ACTIONS.FILE_EDIT,
        payload: { itemId: 'itm_doc_1', name: 'Spec.md' },
        idempotencyKey: crashEnv.idempotencyKey,
        status: 'conflict',
      });

      const res = await ingestor.ingestForAccount({
        instanceUrl: 'https://outpost.example.test',
        userId: 'usr_maya',
      });
      expect(res).toEqual({
        ingested: 1,
        deduplicated: 0,
        mismatchedDiscarded: 0,
        invalidDiscarded: 0,
        deferredNewerSchema: 1,
        failed: 1,
      });

      expect(await driveStagingStore.getConflictByConflictId('fp_cnf_missing_bytes')).toBeNull();
      expect(await filesystem.exists(path.join(store.conflictsDir, 'fp_cnf_missing_bytes.json'))).toBe(true);
      expect(await filesystem.exists(newerPath)).toBe(true);

      const repaired = await driveStagingStore.getConflictByConflictId('fp_cnf_crash');
      expect(repaired?.serverWriteEtag).toBe('"w-server-9"');
      expect(repaired?.serverModifiedDeviceName).toBe('MacBook Pro');
    } finally {
      await durableStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
