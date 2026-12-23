import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { newIdempotencyKey, requireData } from '@outpost/api-client';

import { hasCapability, MOBILE_CAPABILITIES } from '../../src/auth/capabilities';
import { sha256Hex } from '../../src/core/sha256';
import {
  FILES_PROVIDER_CONFLICT_SCHEMA_VERSION,
  FILES_PROVIDER_CONFLICT_FILES_SUBDIR,
  FILES_PROVIDER_CONFLICTS_SUBDIR,
  resolveFilesProviderConflictHandoffRoot,
  type FilesProviderConflictEnvelope,
} from '../../src/files-provider/conflict-handoff-schema';
import { createFilesProviderConflictHandoffStore } from '../../src/files-provider/conflict-handoff-storage';
import { createFilesProviderConflictIngestor } from '../../src/files-provider/conflict-handoff-ingestion';
import {
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerDriveReplayRules,
  resolveDriveConflictKeepBoth,
  resolveDriveConflictKeepMine,
} from '../../src/queue';
import {
  createDurableDriveStagingStore,
  openMobileStorage,
  wipeAllMobileStorage,
} from '../../src/storage';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
  createNodeTextFileStore,
} from '../../src/storage/node-sqlite-adapter';
import { resolveAndroidNoBackupBaseDir, type StorageRootPaths } from '../../src/storage/paths';
import { connectMobileSseStream } from '../../src/sync/sse';
import {
  attachWorkspaceS3,
  startTestFakeS3Server,
  startTestOutpostServer,
  type TestFakeS3Server,
  type TestMobileSession,
  type TestOutpostServer,
} from './harness';

const TERMINAL_JOB_STATUSES = new Set(['succeeded', 'failed', 'cancelled']);

interface DriveItemPayload {
  readonly id: string;
  readonly parent_id?: string | null;
  readonly name: string;
  readonly kind: string;
  readonly path?: string;
  readonly mime_type?: string;
  readonly size_bytes?: number;
  readonly modified_at?: string;
  readonly write_etag?: string;
  readonly content_sha256?: string;
  readonly last_modified_device_name?: string;
  readonly last_modified_source?: string;
}

interface TrashImpactPayload {
  readonly active_share_count: number;
  readonly affected_item_count: number;
}

interface JobPayload {
  readonly id: string;
  readonly status: string;
  readonly last_error?: string;
}

async function waitForServerState(
  server: TestOutpostServer,
  session: TestMobileSession,
  signal: AbortSignal,
  check: () => Promise<boolean>,
): Promise<void> {
  if (await check()) {
    return;
  }
  const streamAbort = new AbortController();
  const onAbort = () => streamAbort.abort();
  signal.addEventListener('abort', onAbort, { once: true });

  let settled = false;
  let resolveDone!: () => void;
  let rejectDone!: (error: unknown) => void;
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  const finishSuccess = () => {
    if (settled) return;
    settled = true;
    streamAbort.abort();
    resolveDone();
  };
  const finishError = (error: unknown) => {
    if (settled) return;
    settled = true;
    streamAbort.abort();
    rejectDone(error);
  };

  let checking = Promise.resolve();
  const recheck = () => {
    if (settled) return;
    checking = checking.then(async () => {
      if (settled) return;
      try {
        if (await check()) {
          finishSuccess();
        }
      } catch (error) {
        finishError(error);
      }
    });
  };

  const stream = connectMobileSseStream({
    instanceUrl: server.baseUrl,
    accessToken: session.accessToken,
    signal: streamAbort.signal,
    onOpen: recheck,
    onEvent: recheck,
  }).then(
    (outcome) => {
      if (!settled) {
        finishError(
          new Error(
            `SSE stream ended before awaited server state (${outcome.kind}):\n${server.logs()}`,
          ),
        );
      }
    },
    (error) => {
      finishError(error);
    },
  );

  try {
    await done;
  } finally {
    signal.removeEventListener('abort', onAbort);
    streamAbort.abort();
    await stream;
  }
}

async function waitForDriveJobSucceeded(
  server: TestOutpostServer,
  session: TestMobileSession,
  jobId: string,
  signal: AbortSignal,
): Promise<JobPayload> {
  let latest: JobPayload | null = null;
  await waitForServerState(server, session, signal, async () => {
    const res = await fetch(`${server.baseUrl}/api/v1/jobs/${encodeURIComponent(jobId)}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        Accept: 'application/json',
        'X-Outpost-Mobile-Protocol': '1',
      },
      signal,
    });
    assert.equal(res.status, 200, `GET /api/v1/jobs/${jobId} returned ${res.status}`);
    latest = (await res.json()) as JobPayload;
    return TERMINAL_JOB_STATUSES.has(latest.status);
  });
  assert.ok(latest, `Expected terminal job snapshot for ${jobId}`);
  const finalJob = latest as JobPayload;
  assert.equal(
    finalJob.status,
    'succeeded',
    `Job ${jobId} did not succeed: ${JSON.stringify(finalJob)}`,
  );
  return finalJob;
}

async function downloadDriveItemText(
  server: TestOutpostServer,
  session: TestMobileSession,
  itemId: string,
): Promise<{ readonly text: string; readonly writeEtag: string | null }> {
  const res = await fetch(
    `${server.baseUrl}/api/v1/drive/items/${encodeURIComponent(itemId)}/download`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        'X-Outpost-Mobile-Protocol': '1',
      },
    },
  );
  assert.equal(res.status, 200, `download ${itemId} failed (${res.status})`);
  return {
    text: await res.text(),
    writeEtag: res.headers.get('x-outpost-write-etag'),
  };
}

/**
 * Simulates the exact atomic file write contract of Android's
 * `DocumentsConflictHandoffStore.writeConflict` into `<no_backup>/outpost-files-provider-conflicts/`:
 * 1. Stage `files/<conflictId>/local-...` and optional `server-...` via `.tmp` + rename.
 * 2. Stage `conflicts/<conflictId>.json.tmp` and atomically rename to `conflicts/<conflictId>.json`.
 */
async function writeAndroidProviderConflictAtomically(
  handoffRootDir: string,
  envelope: FilesProviderConflictEnvelope,
  files: { readonly localBytes?: Uint8Array; readonly serverBytes?: Uint8Array },
): Promise<string> {
  const conflictsDir = path.join(handoffRootDir, FILES_PROVIDER_CONFLICTS_SUBDIR);
  const itemFilesDir = path.join(
    handoffRootDir,
    FILES_PROVIDER_CONFLICT_FILES_SUBDIR,
    envelope.conflictId,
  );
  await mkdir(conflictsDir, { recursive: true });
  if (files.localBytes || files.serverBytes) {
    await mkdir(itemFilesDir, { recursive: true });
  }
  if (files.localBytes && envelope.localVersion.relativePath) {
    const dest = path.join(handoffRootDir, envelope.localVersion.relativePath);
    const tmp = `${dest}.tmp`;
    await writeFile(tmp, files.localBytes);
    await rename(tmp, dest);
  }
  if (files.serverBytes && envelope.serverVersion?.relativePath) {
    const dest = path.join(handoffRootDir, envelope.serverVersion.relativePath);
    const tmp = `${dest}.tmp`;
    await writeFile(tmp, files.serverBytes);
    await rename(tmp, dest);
  }
  const envelopePath = path.join(conflictsDir, `${envelope.conflictId}.json`);
  const tmpEnvelopePath = `${envelopePath}.tmp`;
  await writeFile(tmpEnvelopePath, JSON.stringify(envelope), 'utf8');
  await rename(tmpEnvelopePath, envelopePath);
  return envelopePath;
}

describe('Android DocumentsProvider unified offline Drive contract & conflict hand-off (#1290)', () => {
  it('exercises causal offline Drive mutations, write_etag chaining, active-Share-Link Trash hold, 412 self-heal, and Android no_backup conflict hand-off ingestion/resolution against live TLS outpost', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const appDataDir = await mkdtemp(path.join(tmpdir(), 'outpost-android-docs-offline-'));
    t.after(async () => {
      await rm(appDataDir, { recursive: true, force: true });
      await server.stop();
    });

    // Mirror exact Android filesystem layout: <appDataDir>/files + <appDataDir>/no_backup
    const persistentBaseDir = path.join(appDataDir, 'files');
    const cacheBaseDir = path.join(appDataDir, 'cache');
    const noBackupBaseDir = resolveAndroidNoBackupBaseDir(persistentBaseDir);
    assert.equal(noBackupBaseDir, path.join(appDataDir, 'no_backup'));
    const roots: StorageRootPaths = {
      persistentBaseDir,
      cacheBaseDir,
      handoffBaseDir: noBackupBaseDir,
    };

    const session = await server.bootstrapMobileSession({
      email: 'android-docs-offline@example.test',
      username: 'androiddocsoffline',
    });

    // 1. Capabilities parity check (drive_write_etag + drive_mutation_preconditions + content_sha256 + device_attribution)
    const meta = requireData(await session.apiClient.GET('/api/v1/meta'));
    const caps = requireData(await session.apiClient.GET('/api/v1/me/capabilities'));
    for (const cap of [
      MOBILE_CAPABILITIES.DRIVE_WRITE_ETAG,
      MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS,
      MOBILE_CAPABILITIES.DRIVE_CONTENT_SHA256,
      MOBILE_CAPABILITIES.DRIVE_DEVICE_ATTRIBUTION,
    ]) {
      assert.ok(hasCapability(meta.capabilities, cap), `/api/v1/meta missing ${cap}`);
      assert.ok(hasCapability(caps.capabilities, cap), `/api/v1/me/capabilities missing ${cap}`);
    }

    const authHeaders = {
      Authorization: `Bearer ${session.accessToken}`,
      'X-Outpost-Mobile-Protocol': '1',
    };

    // 2. Causal replay sequence matching OutpostDocumentsProvider:
    //    folder create -> create-only file upload -> file edit -> rename -> move -> Trash with impact hold
    const folderIdem = newIdempotencyKey();
    const createFolderRes = await fetch(`${server.baseUrl}/api/v1/drive/items/folders`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        'Idempotency-Key': folderIdem,
      },
      body: JSON.stringify({ name: 'AndroidOfflineTrip' }),
    });
    assert.equal(createFolderRes.status, 201);
    const createdFolder = (await createFolderRes.json()) as DriveItemPayload;
    assert.ok(createdFolder.id);

    // Idempotent retry with the exact same body and Idempotency-Key replays the same folder ID (H2).
    const retryFolderRes = await fetch(`${server.baseUrl}/api/v1/drive/items/folders`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        'Idempotency-Key': folderIdem,
      },
      body: JSON.stringify({ name: 'AndroidOfflineTrip' }),
    });
    assert.ok(retryFolderRes.status === 200 || retryFolderRes.status === 201);
    assert.equal(((await retryFolderRes.json()) as DriveItemPayload).id, createdFolder.id);

    // Mutating the body (e.g. adding reuse_existing: true) with the same Idempotency-Key fails with 422 idempotency_key_reused.
    const mismatchedRetryRes = await fetch(`${server.baseUrl}/api/v1/drive/items/folders`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        'Idempotency-Key': folderIdem,
      },
      body: JSON.stringify({ name: 'AndroidOfflineTrip', reuse_existing: true }),
    });
    assert.equal(mismatchedRetryRes.status, 422);

    const destFolderRes = await fetch(`${server.baseUrl}/api/v1/drive/items/folders`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        'Idempotency-Key': newIdempotencyKey(),
      },
      body: JSON.stringify({ name: 'AndroidArchive' }),
    });
    assert.equal(destFolderRes.status, 201);
    const destFolder = (await destFolderRes.json()) as DriveItemPayload;

    // 2a. Offline FILE_CREATE replay: create-only (NO collision=keep_both!)
    const v1Text = 'offline trip draft v1';
    const createFileRes = await fetch(
      `${server.baseUrl}/api/v1/drive/items/upload?name=${encodeURIComponent('plan.md')}&parent_id=${encodeURIComponent(createdFolder.id)}`,
      {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/octet-stream',
          'Idempotency-Key': newIdempotencyKey(),
        },
        body: new TextEncoder().encode(v1Text),
      },
    );
    assert.equal(createFileRes.status, 201);
    const fileV1 = (await createFileRes.json()) as DriveItemPayload;
    const etag1 = fileV1.write_etag ?? createFileRes.headers.get('etag');
    assert.ok(etag1, 'Expected strong write_etag from FILE_CREATE');
    assert.equal(fileV1.content_sha256, sha256Hex(v1Text));

    // Reconnect create-only collision on identical filename returns 409 already_exists (never silent numbered copy)
    const collisionRes = await fetch(
      `${server.baseUrl}/api/v1/drive/items/upload?name=${encodeURIComponent('plan.md')}&parent_id=${encodeURIComponent(createdFolder.id)}`,
      {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/octet-stream',
          'Idempotency-Key': newIdempotencyKey(),
        },
        body: new TextEncoder().encode('conflicting offline file'),
      },
    );
    assert.equal(collisionRes.status, 409);

    // 2b. Chained FILE_EDIT with If-Match: etag1 -> returns etag2
    const v2Text = 'offline trip draft v2 edited';
    const editRes = await fetch(
      `${server.baseUrl}/api/v1/drive/items/upload?name=${encodeURIComponent('plan.md')}&parent_id=${encodeURIComponent(createdFolder.id)}&collision=replace`,
      {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/octet-stream',
          'If-Match': etag1,
          'Idempotency-Key': newIdempotencyKey(),
        },
        body: new TextEncoder().encode(v2Text),
      },
    );
    assert.equal(editRes.status, 200);
    const fileV2 = (await editRes.json()) as DriveItemPayload;
    const etag2 = fileV2.write_etag ?? editRes.headers.get('etag');
    assert.ok(etag2 && etag2 !== etag1, 'Expected updated write_etag after FILE_EDIT');

    // 2c. Chained ITEM_RENAME: stale etag1 -> 412; chained etag2 -> 200 + etag3
    const staleRename = await fetch(
      `${server.baseUrl}/api/v1/drive/items/${encodeURIComponent(fileV1.id)}`,
      {
        method: 'PATCH',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          'If-Match': etag1,
          'Idempotency-Key': newIdempotencyKey(),
        },
        body: JSON.stringify({ name: 'should-fail.md' }),
      },
    );
    assert.equal(staleRename.status, 412);

    const renameRes = await fetch(
      `${server.baseUrl}/api/v1/drive/items/${encodeURIComponent(fileV1.id)}`,
      {
        method: 'PATCH',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          'If-Match': etag2,
          'Idempotency-Key': newIdempotencyKey(),
        },
        body: JSON.stringify({ name: 'plan-renamed.md' }),
      },
    );
    assert.equal(renameRes.status, 200);
    const renamed = (await renameRes.json()) as DriveItemPayload;
    const etag3 = renamed.write_etag ?? renameRes.headers.get('etag');
    assert.ok(etag3, 'Expected write_etag after ITEM_RENAME');
    assert.equal(renamed.name, 'plan-renamed.md');

    // 2d. Chained ITEM_MOVE with expected_write_etag: { [id]: etag3 } -> 200 + etag4
    const moveRes = await fetch(`${server.baseUrl}/api/v1/drive/items/transfer`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        'Idempotency-Key': newIdempotencyKey(),
      },
      body: JSON.stringify({
        operation: 'move',
        item_ids: [fileV1.id],
        destination_id: destFolder.id,
        expected_write_etag: { [fileV1.id]: etag3 },
      }),
    });
    assert.equal(moveRes.status, 200);
    const moveBody = (await moveRes.json()) as { items: DriveItemPayload[] };
    const moved = moveBody.items[0]!;
    const etag4 = moved.write_etag;
    assert.ok(etag4, 'Expected updated write_etag after ITEM_MOVE');
    assert.equal(moved.parent_id, destFolder.id);

    // 2e. Active Share Link Trash-impact hold + Trash-only delete with expected_write_etag
    const shareRes = await session.apiClient.POST('/api/v1/shares', {
      params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
      body: { item_id: fileV1.id },
    });
    assert.equal(shareRes.response.status, 201);

    const impactRes = await fetch(`${server.baseUrl}/api/v1/drive/trash/impact`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ item_ids: [fileV1.id] }),
    });
    assert.equal(impactRes.status, 200);
    const impact = (await impactRes.json()) as TrashImpactPayload;
    assert.equal(impact.active_share_count, 1);

    // Stale expected_write_etag rejects Trash with 412 so newer remote edits are never trashed
    const staleTrashRes = await fetch(`${server.baseUrl}/api/v1/drive/trash`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        'Idempotency-Key': newIdempotencyKey(),
      },
      body: JSON.stringify({
        item_ids: [fileV1.id],
        expected_write_etag: { [fileV1.id]: etag1 },
      }),
    });
    assert.equal(staleTrashRes.status, 412);

    // After user confirms revoking the Share Link, chained etag4 moves item strictly to Trash (204)
    const trashRes = await fetch(`${server.baseUrl}/api/v1/drive/trash`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        'Idempotency-Key': newIdempotencyKey(),
      },
      body: JSON.stringify({
        item_ids: [fileV1.id],
        expected_write_etag: { [fileV1.id]: etag4 },
      }),
    });
    assert.equal(trashRes.status, 204);

    // Verify item landed in server Trash (recoverable, never permanently purged)
    const trashList = requireData(await session.apiClient.GET('/api/v1/drive/trash'));
    assert.ok(
      (trashList.items ?? []).some((entry) => entry.id === fileV1.id),
      'Deleted item must appear in server Trash',
    );

    // 3. Real 412 conflict -> Android DocumentsProvider writes atomic conflict hand-off into
    //    <no_backup>/outpost-files-provider-conflicts/ -> main app ingests & resolves Keep both & Keep mine!
    const sharedUpload1 = await fetch(
      `${server.baseUrl}/api/v1/drive/items/upload?name=${encodeURIComponent('field-notes.md')}&parent_id=${encodeURIComponent(destFolder.id)}`,
      {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/octet-stream',
          'Idempotency-Key': newIdempotencyKey(),
        },
        body: new TextEncoder().encode('base server notes'),
      },
    );
    assert.equal(sharedUpload1.status, 201);
    const docBase = (await sharedUpload1.json()) as DriveItemPayload;
    assert.ok(docBase.write_etag);

    // Remote edit advances server version and stamps device attribution
    const serverBodyText = 'remote update from another device';
    const sharedUpload2 = await fetch(
      `${server.baseUrl}/api/v1/drive/items/upload?name=${encodeURIComponent('field-notes.md')}&parent_id=${encodeURIComponent(destFolder.id)}&collision=replace`,
      {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/octet-stream',
          'If-Match': docBase.write_etag,
          'Idempotency-Key': newIdempotencyKey(),
        },
        body: new TextEncoder().encode(serverBodyText),
      },
    );
    assert.equal(sharedUpload2.status, 200);
    const docRemote = (await sharedUpload2.json()) as DriveItemPayload;
    assert.ok(docRemote.write_etag && docRemote.write_etag !== docBase.write_etag);
    assert.equal(docRemote.content_sha256, sha256Hex(serverBodyText));
    assert.equal(docRemote.last_modified_source, 'mobile');

    // Stale Android provider edit hits 412 -> checks content_sha256:
    //  - identical edit matches docRemote.content_sha256 (self-heal, zero conflict)
    //  - diverged edit writes atomic conflict hand-off envelope under no_backup/outpost-files-provider-conflicts/
    const localDivergedText = 'edited offline in Android Files app';
    const staleEditRes = await fetch(
      `${server.baseUrl}/api/v1/drive/items/upload?name=${encodeURIComponent('field-notes.md')}&parent_id=${encodeURIComponent(destFolder.id)}&collision=replace`,
      {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/octet-stream',
          'If-Match': docBase.write_etag,
          'Idempotency-Key': newIdempotencyKey(),
        },
        body: new TextEncoder().encode(localDivergedText),
      },
    );
    assert.equal(staleEditRes.status, 412);

    const handoffRootDir = resolveFilesProviderConflictHandoffRoot(roots);
    assert.equal(
      handoffRootDir,
      path.join(appDataDir, 'no_backup', 'outpost-files-provider-conflicts'),
    );

    const conflictIdKeepBoth = 'android_cnf_live_keep_both';
    await writeAndroidProviderConflictAtomically(
      handoffRootDir,
      {
        schemaVersion: FILES_PROVIDER_CONFLICT_SCHEMA_VERSION,
        conflictId: conflictIdKeepBoth,
        instanceUrl: server.baseUrl,
        userId: session.userId,
        source: 'android_documents_provider',
        conflictKind: 'version_conflict',
        mutationKind: 'file_edit',
        itemId: docBase.id,
        itemKind: 'file',
        itemName: 'field-notes.md',
        itemPath: docRemote.path ?? 'AndroidArchive/field-notes.md',
        parentId: destFolder.id,
        mimeType: 'text/markdown',
        idempotencyKey: newIdempotencyKey(),
        createdAt: '2026-12-23T11:00:00.000Z',
        localVersion: {
          relativePath: `files/${conflictIdKeepBoth}/local-field-notes.md`,
          contentText: localDivergedText,
          contentSha256: sha256Hex(localDivergedText),
          byteSize: Buffer.byteLength(localDivergedText, 'utf8'),
          modifiedAt: '2026-12-23T10:55:00.000Z',
          deviceName: 'Pixel 9',
          baseWriteEtag: docBase.write_etag,
        },
        serverVersion: {
          relativePath: `files/${conflictIdKeepBoth}/server-field-notes.md`,
          contentText: serverBodyText,
          contentSha256: docRemote.content_sha256 ?? sha256Hex(serverBodyText),
          byteSize: Buffer.byteLength(serverBodyText, 'utf8'),
          writeEtag: docRemote.write_etag,
          modifiedAt: docRemote.modified_at ?? '2026-12-23T10:50:00.000Z',
          lastModifiedDeviceName: docRemote.last_modified_device_name ?? null,
          lastModifiedSource:
            (docRemote.last_modified_source as 'mobile' | undefined) ?? 'mobile',
        },
      },
      {
        localBytes: new TextEncoder().encode(localDivergedText),
        serverBytes: new TextEncoder().encode(serverBodyText),
      },
    );

    // Main app opens durable storage, ingests Android conflict hand-off, and resolves Keep both!
    const storage = await openMobileStorage({
      roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(() => storage.close());

    const filesystem = createNodeStorageFilesystem();
    const textFiles = createNodeTextFileStore();
    const binaryFiles = createNodeBinaryFileStore();
    const driveStagingStore = createDurableDriveStagingStore({ durableStore: storage.durable });
    const handoffStore = createFilesProviderConflictHandoffStore({
      handoffRootDir,
      filesystem,
      textFiles,
      binaryFiles,
    });

    const registry = createPendingChangesRegistry();
    registerDriveReplayRules(registry, {
      durableStore: storage.durable,
      driveStagingStore,
      binaryFiles,
      filesystem,
      pendingUploadsDir: storage.layout.pendingUploadsDir,
      getCapabilities: () => caps.capabilities,
      getLocalDeviceName: () => 'Pixel 9',
    });

    const engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: {
        state: {
          status: 'signed_in',
          instanceUrl: server.baseUrl,
          familyId: session.familyId,
          userId: session.userId,
          protocolStatus: 'compatible',
          capabilities: caps.capabilities,
        },
        getAccessToken: async () => session.accessToken,
        refreshSession: async () => ({
          status: 'ok',
          accessToken: session.accessToken,
          accessExpiresAt: new Date(Date.now() + 600_000).toISOString(),
        }),
        signOut: async () => undefined,
      },
      fetchImpl: fetch,
    });
    t.after(() => engine.stop());
    await engine.start();

    const ingestor = createFilesProviderConflictIngestor({
      store: handoffStore,
      durableStore: storage.durable,
      driveStagingStore,
      queueEngine: engine,
      binaryFiles,
      filesystem,
      pendingUploadsDir: storage.layout.pendingUploadsDir,
    });

    const ingest1 = await ingestor.ingestForAccount({
      instanceUrl: server.baseUrl,
      userId: session.userId,
    });
    assert.equal(ingest1.ingested, 1);
    assert.equal(ingest1.failed, 0);

    const stagedConflict = await driveStagingStore.getConflictByConflictId(conflictIdKeepBoth);
    assert.ok(stagedConflict);
    assert.equal(stagedConflict!.source, 'android_documents_provider');
    assert.equal(stagedConflict!.conflictKind, 'version_conflict');
    assert.equal(stagedConflict!.serverWriteEtag, docRemote.write_etag);
    assert.equal(stagedConflict!.localContentText, localDivergedText);
    assert.equal(stagedConflict!.serverContentText, serverBodyText);

    // Resolve Keep both -> preserves server bytes at field-notes.md AND uploads canonical conflict copy
    const keepBoth = await resolveDriveConflictKeepBoth(
      engine,
      driveStagingStore,
      `chg_fp_${conflictIdKeepBoth}`,
      {
        durableStore: storage.durable,
        localDeviceName: 'Pixel 9',
        nowIso: '2026-12-23T11:05:00.000Z',
      },
    );
    assert.equal(
      keepBoth?.conflictCopyName,
      'field-notes (Conflict from Pixel 9 2026-12-23).md',
    );
    const afterKeepBoth = await engine.flush();
    assert.equal(afterKeepBoth.counts.total, 0);

    const originalAfterKeepBoth = await downloadDriveItemText(server, session, docBase.id);
    assert.equal(originalAfterKeepBoth.text, serverBodyText);

    const archiveListing = requireData(
      await session.apiClient.GET('/api/v1/drive/items', {
        params: { query: { parent_id: destFolder.id, view: 'folder' } },
      }),
    );
    const conflictCopy = (archiveListing.items ?? []).find(
      (item) => item.name === 'field-notes (Conflict from Pixel 9 2026-12-23).md',
    );
    assert.ok(conflictCopy, 'Expected Keep both conflict copy in destination folder');
    assert.equal(
      (await downloadDriveItemText(server, session, conflictCopy!.id)).text,
      localDivergedText,
    );

    // Second Android conflict hand-off -> Keep mine overwrites server using latest write_etag!
    const keepMineText = 'keep mine from Android Files';
    const conflictIdKeepMine = 'android_cnf_live_keep_mine';
    await writeAndroidProviderConflictAtomically(
      handoffRootDir,
      {
        schemaVersion: FILES_PROVIDER_CONFLICT_SCHEMA_VERSION,
        conflictId: conflictIdKeepMine,
        instanceUrl: server.baseUrl,
        userId: session.userId,
        source: 'android_documents_provider',
        conflictKind: 'version_conflict',
        mutationKind: 'file_edit',
        itemId: docBase.id,
        itemKind: 'file',
        itemName: 'field-notes.md',
        parentId: destFolder.id,
        mimeType: 'text/markdown',
        idempotencyKey: newIdempotencyKey(),
        createdAt: '2026-12-23T11:10:00.000Z',
        localVersion: {
          relativePath: `files/${conflictIdKeepMine}/local-field-notes.md`,
          contentText: keepMineText,
          contentSha256: sha256Hex(keepMineText),
          byteSize: Buffer.byteLength(keepMineText, 'utf8'),
          modifiedAt: '2026-12-23T11:09:00.000Z',
          deviceName: 'Pixel 9',
          baseWriteEtag: docBase.write_etag,
        },
        serverVersion: {
          writeEtag: docRemote.write_etag,
          modifiedAt: docRemote.modified_at ?? '2026-12-23T10:50:00.000Z',
          lastModifiedSource: 'mobile',
        },
      },
      { localBytes: new TextEncoder().encode(keepMineText) },
    );

    const ingest2 = await ingestor.ingestForAccount({
      instanceUrl: server.baseUrl,
      userId: session.userId,
    });
    assert.equal(ingest2.ingested, 1);

    await resolveDriveConflictKeepMine(engine, driveStagingStore, `chg_fp_${conflictIdKeepMine}`);
    const afterKeepMine = await engine.flush();
    assert.equal(afterKeepMine.counts.total, 0);
    assert.equal(
      (await downloadDriveItemText(server, session, docBase.id)).text,
      keepMineText,
    );

    // 4. Sign-out wipe clears <no_backup>/outpost-files-provider-conflicts completely!
    await writeAndroidProviderConflictAtomically(
      handoffRootDir,
      {
        schemaVersion: FILES_PROVIDER_CONFLICT_SCHEMA_VERSION,
        conflictId: 'android_cnf_wipe_check',
        instanceUrl: server.baseUrl,
        userId: session.userId,
        source: 'android_documents_provider',
        conflictKind: 'edit_vs_remote_delete',
        mutationKind: 'file_edit',
        itemId: 'itm_gone',
        itemKind: 'file',
        itemName: 'gone.md',
        idempotencyKey: newIdempotencyKey(),
        createdAt: '2026-12-23T11:12:00.000Z',
        localVersion: {
          modifiedAt: '2026-12-23T11:11:00.000Z',
          contentText: 'unsaved',
          contentSha256: sha256Hex('unsaved'),
        },
        serverVersion: null,
      },
      {},
    );
    assert.equal(await filesystem.exists(handoffRootDir), true);
    await wipeAllMobileStorage(roots, filesystem);
    assert.equal(await filesystem.exists(handoffRootDir), false);
  });

  it('exercises S3 202 Accepted async job waits, write_etag chaining, and 412 precondition checks against live compiled outpost + outpost-fakes3', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    let fakeS3: TestFakeS3Server | null = null;
    t.after(async () => {
      await server.stop();
      await fakeS3?.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'android-docs-s3@example.test',
      username: 'androiddocss3',
    });

    fakeS3 = await startTestFakeS3Server({ buckets: ['outpost-android-docs-s3'] });
    await attachWorkspaceS3(server, session, fakeS3, {
      bucket: 'outpost-android-docs-s3',
    });
    await waitForServerState(server, session, t.signal, async () => {
      const res = await session.apiClient.GET('/api/v1/drive/items');
      return res.response.status === 200;
    });

    const authHeaders = {
      Authorization: `Bearer ${session.accessToken}`,
      'X-Outpost-Mobile-Protocol': '1',
    };

    const destFolder = requireData(
      await session.apiClient.POST('/api/v1/drive/items/folders', {
        body: { name: 'S3Dest' },
      }),
    );

    // 1. Upload file to S3 backend -> capture strong write_etag
    const uploadRes = await fetch(
      `${server.baseUrl}/api/v1/drive/items/upload?name=${encodeURIComponent('s3-doc.txt')}`,
      {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/octet-stream',
          'Idempotency-Key': newIdempotencyKey(),
        },
        body: new TextEncoder().encode('s3 initial body'),
      },
    );
    assert.equal(uploadRes.status, 201);
    const uploaded = (await uploadRes.json()) as DriveItemPayload;
    const etag1 = uploaded.write_etag ?? uploadRes.headers.get('etag');
    assert.ok(etag1, 'Expected strong write_etag on S3 upload');

    // 2. Stale If-Match on S3 rename fails with 412 BEFORE enqueuing any 202 job!
    const staleS3Rename = await fetch(
      `${server.baseUrl}/api/v1/drive/items/${encodeURIComponent(uploaded.id)}`,
      {
        method: 'PATCH',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          'If-Match': '"stale-s3-etag"',
          'Idempotency-Key': newIdempotencyKey(),
        },
        body: JSON.stringify({ name: 'nope.txt' }),
      },
    );
    assert.equal(staleS3Rename.status, 412);

    // 3. Valid S3 rename -> 202 Accepted + job_id -> wait via SSE -> fetch refreshed write_etag!
    const renameKey = newIdempotencyKey();
    const renameRes = await fetch(
      `${server.baseUrl}/api/v1/drive/items/${encodeURIComponent(uploaded.id)}`,
      {
        method: 'PATCH',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          'If-Match': etag1,
          'Idempotency-Key': renameKey,
        },
        body: JSON.stringify({ name: 's3-doc-renamed.txt' }),
      },
    );
    assert.equal(renameRes.status, 202);
    const renameJob = (await renameRes.json()) as { job_id?: string };
    assert.ok(renameJob.job_id, 'Expected job_id from S3 202 rename');

    // Replaying the same Idempotency-Key returns the same 202 job_id without enqueuing a duplicate job
    const renameReplay = await fetch(
      `${server.baseUrl}/api/v1/drive/items/${encodeURIComponent(uploaded.id)}`,
      {
        method: 'PATCH',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          'If-Match': etag1,
          'Idempotency-Key': renameKey,
        },
        body: JSON.stringify({ name: 's3-doc-renamed.txt' }),
      },
    );
    assert.equal(renameReplay.status, 202);
    assert.equal(((await renameReplay.json()) as { job_id?: string }).job_id, renameJob.job_id);

    await waitForDriveJobSucceeded(server, session, renameJob.job_id!, t.signal);
    const afterRename = requireData(
      await session.apiClient.GET('/api/v1/drive/items/{id}', {
        params: { path: { id: uploaded.id } },
      }),
    );
    assert.equal(afterRename.name, 's3-doc-renamed.txt');
    const etag2 = afterRename.write_etag;
    assert.ok(etag2, 'Expected refreshed write_etag after S3 rename job');

    // 4. Dependent S3 move with chained etag2 -> 202 Accepted + job_id -> wait via SSE!
    const moveRes = await fetch(`${server.baseUrl}/api/v1/drive/items/transfer`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        'Idempotency-Key': newIdempotencyKey(),
      },
      body: JSON.stringify({
        operation: 'move',
        item_ids: [uploaded.id],
        destination_id: destFolder.id,
        expected_write_etag: { [uploaded.id]: etag2 },
      }),
    });
    assert.equal(moveRes.status, 202);
    const moveJob = (await moveRes.json()) as { job_id?: string };
    assert.ok(moveJob.job_id, 'Expected job_id from S3 202 move');
    await waitForDriveJobSucceeded(server, session, moveJob.job_id!, t.signal);

    const afterMove = requireData(
      await session.apiClient.GET('/api/v1/drive/items/{id}', {
        params: { path: { id: uploaded.id } },
      }),
    );
    assert.equal(afterMove.parent_id, destFolder.id);
    const etag3 = afterMove.write_etag;
    assert.ok(etag3, 'Expected refreshed write_etag after S3 move job');

    // 5. Dependent S3 Trash with impact check + chained etag3 -> 202 Accepted + job_id -> wait via SSE!
    const impactRes = await fetch(`${server.baseUrl}/api/v1/drive/trash/impact`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ item_ids: [uploaded.id] }),
    });
    assert.equal(impactRes.status, 200);
    assert.equal(((await impactRes.json()) as TrashImpactPayload).active_share_count, 0);

    const trashRes = await fetch(`${server.baseUrl}/api/v1/drive/trash`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        'Idempotency-Key': newIdempotencyKey(),
      },
      body: JSON.stringify({
        item_ids: [uploaded.id],
        expected_write_etag: { [uploaded.id]: etag3 },
      }),
    });
    assert.equal(trashRes.status, 202);
    const trashJob = (await trashRes.json()) as { job_id?: string };
    assert.ok(trashJob.job_id, 'Expected job_id from S3 202 Trash');
    await waitForDriveJobSucceeded(server, session, trashJob.job_id!, t.signal);

    const s3Trash = requireData(await session.apiClient.GET('/api/v1/drive/trash'));
    assert.ok(
      (s3Trash.items ?? []).some((entry) => entry.id === uploaded.id),
      'S3-deleted item must land in server Trash',
    );
  });
});
