import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';

import { newIdempotencyKey, requireData } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import { createMemoryAuthStoreBridge } from '../../modules/outpost-auth-store/src/memory-bridge';
import { MOBILE_CAPABILITIES } from '../../src/auth/capabilities';
import { createAuthSignOutController } from '../../src/auth/signout';
import { createAuthStore } from '../../src/auth/store';
import {
  createFileWipeInProgressMarkerStore,
  registerDeviceWipeParticipants,
} from '../../src/auth/wipe';
import { sha256Hex } from '../../src/core/sha256';
import type {
  RegisterTerminalWipeOptions,
  TerminalWipeCallback,
  TerminalWipeCoordinator,
  TerminalWipeEvent,
  TerminalWipeStage,
} from '../../src/core/contracts';
import {
  FILES_PROVIDER_CONFLICT_SCHEMA_VERSION,
  resolveFilesProviderConflictHandoffRoot,
} from '../../src/files-provider/conflict-handoff-schema';
import { createFilesProviderConflictHandoffStore } from '../../src/files-provider/conflict-handoff-storage';
import { createFilesProviderConflictIngestor } from '../../src/files-provider/conflict-handoff-ingestion';
import {
  DRIVE_QUEUE_ERROR_CODES,
  confirmDriveTrashRevokesShares,
  createPendingChangesEngine,
  createPendingChangesRegistry,
  enqueueDriveFileCreate,
  enqueueDriveFileEdit,
  enqueueDriveFolderCreate,
  enqueueDriveItemMove,
  enqueueDriveItemRename,
  enqueueDriveItemTrash,
  isHeldDriveTrashShareItem,
  registerDriveReplayRules,
  resolveDriveConflictKeepBoth,
  resolveDriveConflictKeepMine,
} from '../../src/queue';
import {
  createDriveTransferManager,
  createHttpDriveTransferTransport,
  type DriveTransferManager,
} from '../../src/screens/drive/drive-transfer-manager';
import {
  AVAILABLE_OFFLINE_CONFIRM_BYTES,
  CELLULAR_HOLD_BYTES,
  planDriveUpload,
  planOfflineDownload,
  shouldConfirmFolderOffline,
  type NetworkKind,
} from '../../src/screens/drive/drive-transfer-policy';
import {
  createDurableAvailableOfflineStore,
  createDurableDriveStagingStore,
  createDurableUploadJobsStore,
  openMobileStorage,
  type MobileStorage,
} from '../../src/storage';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
  createNodeTextFileStore,
} from '../../src/storage/node-sqlite-adapter';
import type { SyncChangeItem } from '../../src/sync/types';
import {
  createTempMobileStorageRoots,
  startTestOutpostServer,
  type TestMobileSession,
  type TestOutpostServer,
} from './harness';

const MiB = 1024 * 1024;
const LARGE_UPLOAD_BYTES = 5 * MiB + 512 * 1024; // 5.5 MiB (> 5 MiB simple cap, 2 x 4 MiB cellular tus chunks)

function createDeterministicBytes(size: number, seedByte: number): Uint8Array {
  const buf = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) {
    buf[i] = (seedByte + (i % 251)) & 0xff;
  }
  return buf;
}

async function fetchSyncChanges(
  server: TestOutpostServer,
  session: TestMobileSession,
  since?: string,
): Promise<{ readonly changes: SyncChangeItem[]; readonly nextCursor: string }> {
  const query = since ? `?since=${encodeURIComponent(since)}` : '';
  const res = await fetch(`${server.baseUrl}/api/v1/sync/changes${query}`, {
    headers: {
      Authorization: `Bearer ${session.accessToken}`,
      'X-Outpost-Mobile-Protocol': '1',
    },
  });
  if (res.status !== 200) {
    assert.fail(`GET /api/v1/sync/changes failed (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as {
    items?: SyncChangeItem[];
    next_cursor?: string;
    latest_seq?: number | string;
  };
  return {
    changes: data.items ?? [],
    nextCursor: String(data.next_cursor ?? data.latest_seq ?? '0'),
  };
}

async function downloadItemBytes(
  server: TestOutpostServer,
  session: TestMobileSession,
  itemId: string,
): Promise<Uint8Array> {
  const res = await fetch(`${server.baseUrl}/api/v1/drive/items/${encodeURIComponent(itemId)}/download`, {
    headers: {
      Authorization: `Bearer ${session.accessToken}`,
      'X-Outpost-Mobile-Protocol': '1',
    },
  });
  if (res.status !== 200) {
    assert.fail(`GET download failed (${res.status}): ${await res.text()}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

const STAGE_ORDER: Readonly<Record<TerminalWipeStage, number>> = {
  credentials: 0,
  storage: 1,
  cache: 2,
  cleanup: 3,
};

function createTestWipeCoordinator(): TerminalWipeCoordinator {
  const participants = new Map<
    string,
    { callback: TerminalWipeCallback; stage: TerminalWipeStage; order: number }
  >();
  let seq = 0;
  return {
    registerParticipant(
      id: string,
      callback: TerminalWipeCallback,
      options?: RegisterTerminalWipeOptions,
    ) {
      const stage: TerminalWipeStage = options?.stage ?? 'storage';
      participants.set(id, { callback, stage, order: seq++ });
      return () => {
        if (participants.get(id)?.callback === callback) {
          participants.delete(id);
        }
      };
    },
    async triggerWipe(event: TerminalWipeEvent): Promise<void> {
      const ordered = [...participants.values()].sort(
        (a, b) => STAGE_ORDER[a.stage] - STAGE_ORDER[b.stage] || a.order - b.order,
      );
      const errors: unknown[] = [];
      for (const participant of ordered) {
        try {
          await participant.callback(event);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, 'Multiple wipe errors');
    },
  };
}

describe('Wave 3 Drive Available Offline, simple vs tus uploads, and sign-out wipe against live TLS outpost (#1154)', () => {
  it('proves 1 GiB folder summary, capability fallback, Available Offline delta sync/cleanup/overlapping marks, cellular hold, and Clear cache preservation', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'drive-offline@example.test',
      username: 'driveoffline',
    });

    // 1. Verify /api/v1/meta and /api/v1/me/capabilities advertise drive_folder_summary identically.
    const meta = requireData(await session.apiClient.GET('/api/v1/meta'));
    const caps = requireData(await session.apiClient.GET('/api/v1/me/capabilities'));
    assert.ok(meta.capabilities.includes(MOBILE_CAPABILITIES.DRIVE_FOLDER_SUMMARY));
    assert.ok(caps.capabilities.includes(MOBILE_CAPABILITIES.DRIVE_FOLDER_SUMMARY));
    assert.deepEqual([...meta.capabilities].sort(), [...caps.capabilities].sort());

    // 2. Build a real nested Drive folder tree with visible and hidden files.
    const projectFolder = requireData(
      await session.apiClient.POST('/api/v1/drive/items/folders', {
        body: { name: 'Project' },
      }),
    );
    const subFolder = requireData(
      await session.apiClient.POST('/api/v1/drive/items/folders', {
        body: { name: 'Nested', parent_id: projectFolder.id },
      }),
    );

    const storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(() => storage.close());

    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();
    const offlineStore = createDurableAvailableOfflineStore({ durableStore: storage.durable });
    const uploadStore = createDurableUploadJobsStore({ durableStore: storage.durable });

    let advertisedCaps: readonly string[] = caps.capabilities;
    let networkKind: NetworkKind = 'wifi';
    let summaryRequests = 0;
    const countingFetch: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith('/summary')) {
        summaryRequests += 1;
      }
      return fetch(input, init);
    };

    const manager = createDriveTransferManager({
      instanceUrl: server.baseUrl,
      apiClient: session.apiClient,
      durableStore: storage.durable,
      availableOfflineStore: offlineStore,
      uploadJobsStore: uploadStore,
      availableOfflineDir: storage.layout.availableOfflineDir,
      tusStagingDir: storage.layout.tusStagingDir,
      filesystem,
      binaryFiles,
      getAccessToken: async () => session.accessToken,
      getCapabilities: () => advertisedCaps,
      getDriveLimits: () => ({
        maxSimpleUploadBytes: caps.limits.max_simple_upload_bytes,
        tusChunkBytes: caps.limits.tus_chunk_bytes,
      }),
      getNetworkKind: () => networkKind,
      fetchImpl: countingFetch,
      transport: createHttpDriveTransferTransport({
        fetchImpl: countingFetch,
        availableOfflineDir: storage.layout.availableOfflineDir,
        binaryFiles,
        filesystem,
        getAccessToken: async () => session.accessToken,
      }),
    });
    t.after(() => manager.dispose());

    const sharedUpload = await manager.enqueueUpload({
      bytes: new TextEncoder().encode('shared-v1'),
      fileName: 'shared.txt',
      byteSize: 9,
      parentId: projectFolder.id,
      interactive: true,
    });
    const movableUpload = await manager.enqueueUpload({
      bytes: new TextEncoder().encode('movable-v1'),
      fileName: 'movable.txt',
      byteSize: 10,
      parentId: projectFolder.id,
      interactive: true,
    });
    const deletableUpload = await manager.enqueueUpload({
      bytes: new TextEncoder().encode('deletable-v1'),
      fileName: 'deletable.txt',
      byteSize: 12,
      parentId: subFolder.id,
      interactive: true,
    });
    await manager.enqueueUpload({
      bytes: new TextEncoder().encode('hidden-dotfile'),
      fileName: '.env.local',
      byteSize: 14,
      parentId: projectFolder.id,
      interactive: true,
    });

    assert.equal(sharedUpload.status, 'completed');
    assert.ok(sharedUpload.targetItemId);
    assert.ok(movableUpload.targetItemId);
    assert.ok(deletableUpload.targetItemId);

    // 3. Real GET /api/v1/drive/items/{id}/summary honors show_hidden + 1 GiB threshold rule.
    const visibleSummary = await manager.checkFolderOfflineSummary(projectFolder.id, {
      showHidden: false,
    });
    assert.equal(visibleSummary.kind, 'summary');
    assert.equal(visibleSummary.summary.file_count, 3);
    assert.equal(visibleSummary.summary.folder_count, 1);
    assert.equal(visibleSummary.summary.total_bytes, 9 + 10 + 12);
    assert.equal(visibleSummary.requiresConfirmation, false);

    const hiddenSummary = await manager.checkFolderOfflineSummary(projectFolder.id, {
      showHidden: true,
    });
    assert.equal(hiddenSummary.kind, 'summary');
    assert.equal(hiddenSummary.summary.file_count, 4);
    assert.equal(hiddenSummary.summary.total_bytes, 9 + 10 + 12 + 14);

    assert.equal(
      shouldConfirmFolderOffline({ file_count: 1, folder_count: 0, total_bytes: AVAILABLE_OFFLINE_CONFIRM_BYTES - 1 }),
      false,
    );
    assert.equal(
      shouldConfirmFolderOffline({ file_count: 1, folder_count: 0, total_bytes: AVAILABLE_OFFLINE_CONFIRM_BYTES }),
      true,
    );

    // 4. Capability fallback: when drive_folder_summary is absent, never call summary endpoint.
    const requestsBeforeFallback = summaryRequests;
    advertisedCaps = caps.capabilities.filter((c) => c !== MOBILE_CAPABILITIES.DRIVE_FOLDER_SUMMARY);
    const fallback = await manager.checkFolderOfflineSummary(projectFolder.id);
    assert.equal(fallback.kind, 'capability_missing');
    assert.match(fallback.message, /Needs Outpost server .+ or later/);
    assert.equal(summaryRequests, requestsBeforeFallback);
    advertisedCaps = caps.capabilities;

    // 5. Mark BOTH Project (recursive folder) AND shared.txt (overlapping file mark) Available Offline.
    await manager.markAvailableOffline({
      id: projectFolder.id,
      kind: 'folder',
      name: projectFolder.name,
      path: projectFolder.path,
      size_bytes: 0,
    });
    await manager.markAvailableOffline({
      id: sharedUpload.targetItemId!,
      kind: 'file',
      name: 'shared.txt',
      path: 'Project/shared.txt',
      size_bytes: 9,
    });

    const sharedDiskPath = path.join(
      storage.layout.availableOfflineDir,
      sharedUpload.targetItemId!,
      'shared.txt',
    );
    const movableDiskPath = path.join(
      storage.layout.availableOfflineDir,
      movableUpload.targetItemId!,
      'movable.txt',
    );
    const deletableDiskPath = path.join(
      storage.layout.availableOfflineDir,
      deletableUpload.targetItemId!,
      'deletable.txt',
    );
    assert.equal(await readFile(sharedDiskPath, 'utf8'), 'shared-v1');
    assert.equal(await readFile(movableDiskPath, 'utf8'), 'movable-v1');
    assert.equal(await readFile(deletableDiskPath, 'utf8'), 'deletable-v1');

    // Capture current sync cursor before mutating the server.
    const initialSync = await fetchSyncChanges(server, session);

    // 6. Mutate live server: update shared.txt (v2), move movable.txt out of Project,
    //    trash deletable.txt, and add a new descendant added.txt inside Project.
    const sharedUpdateCollision = await manager.enqueueUpload({
      bytes: new TextEncoder().encode('shared-v2-updated'),
      fileName: 'shared.txt',
      byteSize: 17,
      parentId: projectFolder.id,
      interactive: true,
    });
    assert.equal(sharedUpdateCollision.status, 'collision');
    const sharedReplaced = await manager.resolveUploadCollision(sharedUpdateCollision.id, 'replace');
    assert.equal(sharedReplaced?.status, 'completed');

    requireData(
      await session.apiClient.POST('/api/v1/drive/items/transfer', {
        body: { operation: 'move', item_ids: [movableUpload.targetItemId!] },
      }),
    );
    const trashRes = await session.apiClient.POST('/api/v1/drive/trash', {
      body: { item_ids: [deletableUpload.targetItemId!] },
    });
    assert.equal(trashRes.response.status, 204);

    const addedUpload = await manager.enqueueUpload({
      bytes: new TextEncoder().encode('brand-new-descendant'),
      fileName: 'added.txt',
      byteSize: 20,
      parentId: subFolder.id,
      interactive: true,
    });
    assert.equal(addedUpload.status, 'completed');
    const addedDiskPath = path.join(
      storage.layout.availableOfflineDir,
      addedUpload.targetItemId!,
      'added.txt',
    );

    // Pull real /api/v1/sync/changes delta and reconcile Available Offline marks.
    const delta = await fetchSyncChanges(server, session, initialSync.nextCursor);
    assert.ok(delta.changes.some((c) => c.pillar === 'drive'));
    await manager.syncFromDriveChanges(delta.changes);

    assert.equal(await readFile(sharedDiskPath, 'utf8'), 'shared-v2-updated');
    assert.equal(await readFile(addedDiskPath, 'utf8'), 'brand-new-descendant');
    assert.equal(await filesystem.exists(movableDiskPath), false);
    assert.equal(await filesystem.exists(deletableDiskPath), false);

    // 7. Unmarking Project deletes added.txt (orphaned) but KEEPS shared.txt (overlapping mark!).
    await manager.unmarkAvailableOffline(projectFolder.id);
    assert.equal(await filesystem.exists(addedDiskPath), false);
    assert.equal(await filesystem.exists(sharedDiskPath), true);

    // 8. Cellular >100 MiB pause rule + manual Download now override.
    assert.equal(
      planOfflineDownload({
        byteSize: CELLULAR_HOLD_BYTES + 1,
        network: 'cellular',
        isAutomaticRefresh: true,
      }).initialStatus,
      'waiting_wifi',
    );
    networkKind = 'cellular';
    const heldJob = await offlineStore.enqueueDownloadJob({
      id: newIdempotencyKey(),
      markItemId: sharedUpload.targetItemId!,
      itemId: sharedUpload.targetItemId!,
      localRelPath: `${sharedUpload.targetItemId!}/shared.txt`,
      byteSize: CELLULAR_HOLD_BYTES + 1,
      status: 'waiting_wifi',
    });
    assert.equal(heldJob.status, 'waiting_wifi');
    await manager.downloadNow(heldJob.id);
    assert.equal((await offlineStore.getDownloadJob(heldJob.id))?.status, 'completed');
    assert.equal(await readFile(sharedDiskPath, 'utf8'), 'shared-v2-updated');

    // 9. Clear cache rebuilds cache.db & automatic-cache/ while preserving Available Offline + durable.db.
    await writeFile(path.join(storage.layout.automaticCacheDir, 'thumb.webp'), 'cache-bytes');
    await storage.clearCache();
    assert.equal(await filesystem.exists(path.join(storage.layout.automaticCacheDir, 'thumb.webp')), false);
    assert.equal(await filesystem.exists(sharedDiskPath), true);
    assert.equal(await offlineStore.isAvailableOffline(sharedUpload.targetItemId!), true);

    // 10. Unmarking the final overlapping mark deletes shared.txt from disk.
    await manager.unmarkAvailableOffline(sharedUpload.targetItemId!);
    assert.equal(await filesystem.exists(sharedDiskPath), false);
  });

  it('proves simple vs tus planner, 409 WriteETag Replace & Keep both, 24h tus session recreate, cancel DELETE, and sign-out full wipe against live TLS outpost', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'drive-uploads@example.test',
      username: 'driveuploads',
    });

    const caps = requireData(await session.apiClient.GET('/api/v1/me/capabilities'));
    const limits = {
      maxSimpleUploadBytes: caps.limits.max_simple_upload_bytes,
      tusChunkBytes: caps.limits.tus_chunk_bytes,
    };

    // 1. Planner honors real server limits (<=5 MiB simple, >5 MiB tus, 4 MiB cellular / 16 MiB Wi-Fi, 100 MiB Wi-Fi hold).
    assert.equal(planDriveUpload({ byteSize: 5 * MiB, network: 'wifi', limits }).tier, 'simple');
    assert.equal(planDriveUpload({ byteSize: LARGE_UPLOAD_BYTES, network: 'cellular', limits }).tier, 'tus');
    assert.equal(planDriveUpload({ byteSize: LARGE_UPLOAD_BYTES, network: 'cellular', limits }).chunkSizeBytes, 4 * MiB);
    assert.equal(planDriveUpload({ byteSize: LARGE_UPLOAD_BYTES, network: 'wifi', limits }).chunkSizeBytes, Math.min(16 * MiB, caps.limits.tus_chunk_bytes));
    assert.equal(
      planDriveUpload({ byteSize: CELLULAR_HOLD_BYTES + 1, network: 'cellular', limits }).initialStatus,
      'waiting_wifi',
    );

    const storage: MobileStorage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });

    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();
    const textFiles = createNodeTextFileStore();
    const offlineStore = createDurableAvailableOfflineStore({ durableStore: storage.durable });
    const uploadStore = createDurableUploadJobsStore({ durableStore: storage.durable });

    const observedTusPatches: number[] = [];
    const observedFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      if (url.pathname.startsWith('/api/v1/uploads/') && req.method === 'PATCH') {
        observedTusPatches.push(Number(req.headers.get('upload-offset') ?? '-1'));
      }
      return fetch(input, init);
    };

    const manager: DriveTransferManager = createDriveTransferManager({
      instanceUrl: server.baseUrl,
      apiClient: session.apiClient,
      durableStore: storage.durable,
      availableOfflineStore: offlineStore,
      uploadJobsStore: uploadStore,
      availableOfflineDir: storage.layout.availableOfflineDir,
      tusStagingDir: storage.layout.tusStagingDir,
      filesystem,
      binaryFiles,
      getAccessToken: async () => session.accessToken,
      getCapabilities: () => caps.capabilities,
      getDriveLimits: () => limits,
      getNetworkKind: () => 'cellular', // Force 4 MiB chunks so 5.5 MiB takes 2 real PATCHes!
      fetchImpl: observedFetch,
      transport: createHttpDriveTransferTransport({
        fetchImpl: observedFetch,
        availableOfflineDir: storage.layout.availableOfflineDir,
        binaryFiles,
        filesystem,
        getAccessToken: async () => session.accessToken,
      }),
    });

    // 2. Simple upload (<=5 MiB): create -> 409 WriteETag Replace -> 409 Keep both.
    const simpleV1 = await manager.enqueueUpload({
      bytes: new TextEncoder().encode('simple-body-v1'),
      fileName: 'memo.txt',
      byteSize: 14,
      interactive: true,
    });
    assert.equal(simpleV1.tier, 'simple');
    assert.equal(simpleV1.status, 'completed');
    assert.ok(simpleV1.targetItemId);

    const simpleCollision1 = await manager.enqueueUpload({
      bytes: new TextEncoder().encode('simple-body-v2'),
      fileName: 'memo.txt',
      byteSize: 14,
      interactive: true,
    });
    assert.equal(simpleCollision1.status, 'collision');
    assert.ok(simpleCollision1.ifMatch && simpleCollision1.ifMatch.startsWith('"'));

    const simpleReplaced = await manager.resolveUploadCollision(simpleCollision1.id, 'replace');
    assert.equal(simpleReplaced?.status, 'completed');
    assert.equal(
      new TextDecoder().decode(await downloadItemBytes(server, session, simpleV1.targetItemId!)),
      'simple-body-v2',
    );

    const simpleCollision2 = await manager.enqueueUpload({
      bytes: new TextEncoder().encode('simple-body-v3-copy'),
      fileName: 'memo.txt',
      byteSize: 19,
      interactive: true,
    });
    assert.equal(simpleCollision2.status, 'collision');
    const simpleKept = await manager.resolveUploadCollision(simpleCollision2.id, 'keep_both');
    assert.equal(simpleKept?.status, 'completed');
    assert.notEqual(simpleKept?.targetItemId, simpleV1.targetItemId);
    assert.equal(
      new TextDecoder().decode(await downloadItemBytes(server, session, simpleKept!.targetItemId!)),
      'simple-body-v3-copy',
    );

    // 3. Large >5 MiB tus upload in multiple 4 MiB chunks + real 409 WriteETag Replace & Keep both.
    const largeBytesV1 = createDeterministicBytes(LARGE_UPLOAD_BYTES, 17);
    const tusV1 = await manager.enqueueUpload({
      bytes: largeBytesV1,
      fileName: 'clip.bin',
      byteSize: largeBytesV1.byteLength,
      interactive: true,
    });
    assert.equal(tusV1.tier, 'tus');
    assert.equal(tusV1.status, 'completed');
    assert.ok(tusV1.targetItemId);
    assert.deepEqual(observedTusPatches.slice(-2), [0, 4 * MiB]);
    assert.deepEqual(await downloadItemBytes(server, session, tusV1.targetItemId!), largeBytesV1);

    const largeBytesV2 = createDeterministicBytes(LARGE_UPLOAD_BYTES, 99);
    const tusCollision = await manager.enqueueUpload({
      bytes: largeBytesV2,
      fileName: 'clip.bin',
      byteSize: largeBytesV2.byteLength,
      interactive: true,
    });
    assert.equal(tusCollision.status, 'collision');
    assert.ok(tusCollision.ifMatch && tusCollision.ifMatch.startsWith('"'));
    const tusReplaced = await manager.resolveUploadCollision(tusCollision.id, 'replace');
    assert.equal(tusReplaced?.status, 'completed');
    assert.deepEqual(await downloadItemBytes(server, session, tusV1.targetItemId!), largeBytesV2);

    // Unattended tus collision defaults to keep_both automatically.
    const largeBytesV3 = createDeterministicBytes(LARGE_UPLOAD_BYTES, 42);
    const tusUnattended = await manager.enqueueUpload({
      bytes: largeBytesV3,
      fileName: 'clip.bin',
      byteSize: largeBytesV3.byteLength,
      interactive: false,
    });
    assert.equal(tusUnattended.status, 'completed');
    assert.notEqual(tusUnattended.targetItemId, tusV1.targetItemId);

    // 4. 24-hour tus session expiry recreate (real server 404 on expired/deleted session -> fresh session & commit).
    const recreateBytes = createDeterministicBytes(LARGE_UPLOAD_BYTES, 73);
    const oldIdemKey = newIdempotencyKey();
    const expiredCreate = await fetch(`${server.baseUrl}/api/v1/uploads`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        'Tus-Resumable': '1.0.0',
        'Upload-Length': String(recreateBytes.byteLength),
        'Upload-Metadata': `filename ${Buffer.from('recovered.bin').toString('base64')}`,
        'Idempotency-Key': oldIdemKey,
        'X-Outpost-Mobile-Protocol': '1',
      },
    });
    assert.equal(expiredCreate.status, 201);
    const expiredUploadUrl = new URL(expiredCreate.headers.get('location')!, server.baseUrl).toString();

    // Remove the session on the server so HEAD returns real 404 (same recovery path as 24h expiry).
    const deleteExpired = await fetch(expiredUploadUrl, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        'Tus-Resumable': '1.0.0',
        'X-Outpost-Mobile-Protocol': '1',
      },
    });
    assert.equal(deleteExpired.status, 204);

    const recreateJobId = newIdempotencyKey();
    await binaryFiles.writeBytes(
      path.join(storage.layout.tusStagingDir, `${recreateJobId}.upload`),
      recreateBytes,
    );
    await uploadStore.enqueueUploadJob({
      id: recreateJobId,
      localRelPath: `${recreateJobId}.upload`,
      filename: 'recovered.bin',
      byteSize: recreateBytes.byteLength,
      idempotencyKey: oldIdemKey,
      tier: 'tus',
      status: 'paused',
      collisionPolicy: 'create_only',
      interactive: true,
    });
    await uploadStore.updateUploadJob(recreateJobId, { tusUploadUrl: expiredUploadUrl });

    await manager.resumeUpload(recreateJobId);
    const recreatedJob = await uploadStore.getUploadJob(recreateJobId);
    assert.equal(recreatedJob?.status, 'completed');
    assert.ok(recreatedJob?.targetItemId);
    assert.notEqual(recreatedJob?.idempotencyKey, oldIdemKey);
    assert.notEqual(recreatedJob?.tusUploadUrl, expiredUploadUrl);
    assert.deepEqual(
      await downloadItemBytes(server, session, recreatedJob!.targetItemId!),
      recreateBytes,
    );

    // 5. Cancel DELETE /api/v1/uploads/{id} deletes remote session and staged bytes.
    const cancelCreate = await fetch(`${server.baseUrl}/api/v1/uploads`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        'Tus-Resumable': '1.0.0',
        'Upload-Length': String(LARGE_UPLOAD_BYTES),
        'Upload-Metadata': `filename ${Buffer.from('aborted.bin').toString('base64')}`,
        'Idempotency-Key': newIdempotencyKey(),
        'X-Outpost-Mobile-Protocol': '1',
      },
    });
    assert.equal(cancelCreate.status, 201);
    const cancelUploadUrl = new URL(cancelCreate.headers.get('location')!, server.baseUrl).toString();
    const cancelJobId = newIdempotencyKey();
    const cancelStagedPath = path.join(storage.layout.tusStagingDir, `${cancelJobId}.upload`);
    await binaryFiles.writeBytes(cancelStagedPath, new Uint8Array(64));
    await uploadStore.enqueueUploadJob({
      id: cancelJobId,
      localRelPath: `${cancelJobId}.upload`,
      filename: 'aborted.bin',
      byteSize: LARGE_UPLOAD_BYTES,
      idempotencyKey: newIdempotencyKey(),
      tier: 'tus',
      status: 'paused',
    });
    await uploadStore.updateUploadJob(cancelJobId, { tusUploadUrl: cancelUploadUrl });

    await manager.cancelUpload(cancelJobId);
    assert.equal((await uploadStore.getUploadJob(cancelJobId))?.status, 'cancelled');
    assert.equal(await filesystem.exists(cancelStagedPath), false);
    const headAfterCancel = await fetch(cancelUploadUrl, {
      method: 'HEAD',
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        'Tus-Resumable': '1.0.0',
        'X-Outpost-Mobile-Protocol': '1',
      },
    });
    assert.equal(headAfterCancel.status, 404);

    // 6. Sign-out full wipe cancels native/JS transfers, revokes real OAuth session, and erases all storage.
    await writeFile(path.join(storage.layout.availableOfflineDir, 'secret.pdf'), 'offline-secret');
    await writeFile(path.join(storage.layout.tusStagingDir, 'staged.part'), 'upload-secret');

    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: {
        instanceUrl: server.baseUrl,
        clientId: 'outpost-mobile',
        familyId: session.familyId,
        refreshToken: session.refreshToken,
        accessToken: session.accessToken,
        accessExpiresAt: new Date(Date.now() + session.expiresIn * 1000).toISOString(),
        pendingAttemptId: null,
      },
    });
    const authStore = createAuthStore({ bridge, fetchImpl: fetch });
    await authStore.initialize();

    const coordinator = createTestWipeCoordinator();
    const markerStore = createFileWipeInProgressMarkerStore(device.roots, textFiles);
    const queryClient = new QueryClient();
    let nativeCancelled = false;

    const unregisterWipe = registerDeviceWipeParticipants({
      wipeCoordinator: coordinator,
      roots: device.roots,
      filesystem,
      getAuthStore: () => authStore,
      getActiveStorage: () => storage,
      getQueryClient: () => queryClient,
      stopEngines: async () => {
        await manager.dispose();
      },
      cancelNativeTransfers: async () => {
        nativeCancelled = true;
      },
    });

    const signOutController = createAuthSignOutController({
      store: authStore,
      wipeCoordinator: coordinator,
      markerStore,
    });
    const wipeOutcome = await signOutController.signOut();
    assert.deepEqual(wipeOutcome, { action: 'wiped', reason: 'user_sign_out', wiped: true });
    assert.equal(nativeCancelled, true);
    assert.equal(await filesystem.exists(storage.layout.durableDbPath), false);
    assert.equal(await filesystem.exists(storage.layout.cacheDbPath), false);
    assert.equal(await filesystem.exists(storage.layout.availableOfflineDir), false);
    assert.equal(await filesystem.exists(storage.layout.tusStagingDir), false);
    assert.equal(await markerStore.read(), null);

    // Real server rejected the revoked refresh token after sign-out.
    const refreshAfterSignOut = await fetch(`${server.baseUrl}/api/v1/oauth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Outpost-Mobile-Protocol': '1',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: 'outpost-mobile',
        refresh_token: session.refreshToken,
      }),
    });
    assert.equal(refreshAfterSignOut.status, 400);

    unregisterWipe();
    queryClient.clear();
  });

  it('proves unified offline Drive causal chain, write_etag chaining, 412 self-heal vs attribution conflict resolution, Share-Link Trash hold, and Files-provider conflict hand-off against live TLS outpost (#1287)', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'drive-unified-offline@example.test',
      username: 'driveunified',
    });

    // 1. Verify server advertises Outpost Drive Wave 1 capabilities identically on /meta and /me/capabilities.
    const meta = requireData(await session.apiClient.GET('/api/v1/meta'));
    const caps = requireData(await session.apiClient.GET('/api/v1/me/capabilities'));
    for (const cap of [
      MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS,
      MOBILE_CAPABILITIES.DRIVE_CONTENT_SHA256,
      MOBILE_CAPABILITIES.DRIVE_DEVICE_ATTRIBUTION,
      MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST,
    ]) {
      assert.ok(meta.capabilities.includes(cap), `/meta missing ${cap}`);
      assert.ok(caps.capabilities.includes(cap), `/me/capabilities missing ${cap}`);
    }

    const storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(() => storage.close());

    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();
    const textFiles = createNodeTextFileStore();
    const driveStagingStore = createDurableDriveStagingStore({ durableStore: storage.durable });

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

    // 2. Queue a full causal offline chain while stopped:
    //    folder OfflineRoot -> subfolder Sub -> file plan.md -> edit -> rename -> move to OfflineRoot.
    const rootFolder = await enqueueDriveFolderCreate(
      engine,
      storage.durable,
      { name: 'OfflineRoot' },
      driveStagingStore,
    );
    const subFolder = await enqueueDriveFolderCreate(
      engine,
      storage.durable,
      { name: 'Sub', parentId: rootFolder.localFolderId },
      driveStagingStore,
    );
    const planFile = await enqueueDriveFileCreate(
      engine,
      storage.durable,
      {
        name: 'plan.md',
        parentId: subFolder.localFolderId,
        textContent: 'initial offline body',
        mimeType: 'text/markdown',
      },
      driveStagingStore,
    );
    await enqueueDriveFileEdit(
      engine,
      storage.durable,
      {
        itemId: planFile.localItemId,
        name: 'plan.md',
        parentId: subFolder.localFolderId,
        textContent: 'edited offline body',
        mimeType: 'text/markdown',
      },
      driveStagingStore,
    );
    await enqueueDriveItemRename(
      engine,
      {
        itemId: planFile.localItemId,
        kind: 'file',
        name: 'plan-final.md',
        previousName: 'plan.md',
        parentId: subFolder.localFolderId,
      },
      storage.durable,
    );
    await enqueueDriveItemMove(engine, storage.durable, {
      itemId: planFile.localItemId,
      kind: 'file',
      name: 'plan-final.md',
      sourceParentId: subFolder.localFolderId,
      destinationId: rootFolder.localFolderId,
    });

    await engine.start();
    const afterChain = await engine.flush();
    assert.equal(afterChain.counts.total, 0, JSON.stringify(afterChain.items));

    const realRootId = await driveStagingStore.resolveServerId(rootFolder.localFolderId);
    const realPlanId = await driveStagingStore.resolveServerId(planFile.localItemId);
    assert.ok(realRootId);
    assert.ok(realPlanId);

    const livePlan = requireData(
      await session.apiClient.GET('/api/v1/drive/items/{id}', {
        params: { path: { id: realPlanId! } },
      }),
    );
    assert.equal(livePlan.name, 'plan-final.md');
    assert.equal(livePlan.parent_id, realRootId);
    assert.equal(livePlan.content_sha256, sha256Hex('edited offline body'));
    assert.equal(livePlan.last_modified_source, 'mobile');
    assert.equal(
      new TextDecoder().decode(await downloadItemBytes(server, session, realPlanId!)),
      'edited offline body',
    );

    // 3. Active Share Link Trash-impact hold + confirmation against real server.
    const shareRes = await session.apiClient.POST('/api/v1/shares', {
      params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
      body: { item_id: realPlanId! },
    });
    assert.equal(shareRes.response.status, 201);

    const queuedTrash = await enqueueDriveItemTrash(engine, {
      itemId: realPlanId!,
      name: 'plan-final.md',
      kind: 'file',
      expectedWriteEtag: livePlan.write_etag ?? null,
    });
    const heldSnap = await engine.flush();
    assert.equal(heldSnap.counts.waitingUser, 1);
    assert.equal(heldSnap.items[0]!.id, queuedTrash.id);
    assert.equal(heldSnap.items[0]!.lastErrorCode, DRIVE_QUEUE_ERROR_CODES.DELETE_ACTIVE_SHARE_HOLD);
    assert.equal(isHeldDriveTrashShareItem(heldSnap.items[0]!), true);

    await confirmDriveTrashRevokesShares(engine, queuedTrash.id);
    const afterTrash = await engine.flush();
    assert.equal(afterTrash.counts.total, 0);
    const trashedCheck = await session.apiClient.GET('/api/v1/drive/items/{id}', {
      params: { path: { id: realPlanId! } },
    });
    assert.equal(trashedCheck.response.status, 404);

    // 4. Real 412 version_conflict: self-heal identical edits, then stage genuine conflict with
    //    real server attribution and resolve via Keep both & Keep mine.
    const uploadV1 = await fetch(
      `${server.baseUrl}/api/v1/drive/items/upload?name=${encodeURIComponent('collab.md')}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.accessToken}`,
          'Content-Type': 'application/octet-stream',
          'X-Outpost-Mobile-Protocol': '1',
        },
        body: new TextEncoder().encode('v1 base'),
      },
    );
    assert.equal(uploadV1.status, 201);
    const collabV1 = (await uploadV1.json()) as { id: string; write_etag: string };
    assert.ok(collabV1.write_etag);

    // Another client updates collab.md remotely -> bumps write_etag on server.
    const uploadV2 = await fetch(
      `${server.baseUrl}/api/v1/drive/items/upload?name=${encodeURIComponent('collab.md')}&collision=replace`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.accessToken}`,
          'Content-Type': 'application/octet-stream',
          'If-Match': collabV1.write_etag,
          'X-Outpost-Mobile-Protocol': '1',
        },
        body: new TextEncoder().encode('v2 from server'),
      },
    );
    assert.equal(uploadV2.status, 200);
    const collabV2 = (await uploadV2.json()) as { id: string; write_etag: string };
    assert.notEqual(collabV2.write_etag, collabV1.write_etag);

    // 4a. Identical bytes with stale ETag -> 412 self-heals cleanly via content_sha256!
    await enqueueDriveFileEdit(
      engine,
      storage.durable,
      {
        itemId: collabV1.id,
        name: 'collab.md',
        mimeType: 'text/markdown',
        textContent: 'v2 from server',
        baseWriteEtag: collabV1.write_etag,
      },
      driveStagingStore,
    );
    const afterSelfHeal = await engine.flush();
    assert.equal(afterSelfHeal.counts.total, 0);
    assert.equal((await driveStagingStore.listConflicts()).length, 0);

    // Reset cached link so the next test uses stale write_etag from before server edit.
    await driveStagingStore.deleteLink(collabV1.id);

    // 4b. Diverged bytes with stale ETag -> real 412 stages conflict with server attribution!
    const divergedEdit = await enqueueDriveFileEdit(
      engine,
      storage.durable,
      {
        itemId: collabV1.id,
        name: 'collab.md',
        mimeType: 'text/markdown',
        textContent: 'v2 from phone offline',
        baseWriteEtag: collabV1.write_etag,
        localModifiedAt: '2026-12-23T10:05:00.000Z',
        localDeviceName: 'Pixel 9',
      },
      driveStagingStore,
    );
    const conflictSnap = await engine.flush();
    assert.equal(conflictSnap.counts.conflict, 1);
    const stagedConflict = await driveStagingStore.getConflictByPendingChangeId(divergedEdit.id);
    assert.ok(stagedConflict);
    assert.equal(stagedConflict!.conflictKind, 'version_conflict');
    assert.equal(stagedConflict!.serverContentText, 'v2 from server');
    assert.equal(stagedConflict!.localContentText, 'v2 from phone offline');
    assert.equal(stagedConflict!.serverWriteEtag, collabV2.write_etag);
    assert.equal(stagedConflict!.serverModifiedSource, 'mobile');

    // Keep both preserves original server file AND uploads canonical conflict copy!
    const keepBoth = await resolveDriveConflictKeepBoth(
      engine,
      driveStagingStore,
      divergedEdit.id,
      {
        durableStore: storage.durable,
        localDeviceName: 'Pixel 9',
        nowIso: '2026-12-23T10:10:00.000Z',
      },
    );
    assert.equal(keepBoth?.conflictCopyName, 'collab (Conflict from Pixel 9 2026-12-23).md');
    const afterKeepBoth = await engine.flush();
    assert.equal(afterKeepBoth.counts.total, 0);
    assert.equal(
      new TextDecoder().decode(await downloadItemBytes(server, session, collabV1.id)),
      'v2 from server',
    );
    const rootListing = requireData(
      await session.apiClient.GET('/api/v1/drive/items', { params: { query: { view: 'folder' } } }),
    );
    const conflictCopyItem = (rootListing.items ?? []).find(
      (i) => i.name === 'collab (Conflict from Pixel 9 2026-12-23).md',
    );
    assert.ok(conflictCopyItem, 'Expected Keep both conflict copy on server');
    assert.equal(
      new TextDecoder().decode(await downloadItemBytes(server, session, conflictCopyItem!.id)),
      'v2 from phone offline',
    );

    // 5. Shared Files-provider conflict hand-off ingests and resolves via Keep mine against real server!
    const handoffRootDir = resolveFilesProviderConflictHandoffRoot(device.roots);
    const handoffStore = createFilesProviderConflictHandoffStore({
      handoffRootDir,
      filesystem,
      textFiles,
      binaryFiles,
    });
    const fpText = 'edited in iOS Files app';
    await handoffStore.writeConflict(
      {
        schemaVersion: FILES_PROVIDER_CONFLICT_SCHEMA_VERSION,
        conflictId: 'live_fp_cnf_1',
        instanceUrl: server.baseUrl,
        userId: session.userId,
        source: 'ios_file_provider',
        conflictKind: 'version_conflict',
        mutationKind: 'file_edit',
        itemId: collabV1.id,
        itemKind: 'file',
        itemName: 'collab.md',
        mimeType: 'text/markdown',
        idempotencyKey: newIdempotencyKey(),
        createdAt: '2026-12-23T10:12:00.000Z',
        localVersion: {
          relativePath: 'files/live_fp_cnf_1/local-collab.md',
          contentText: fpText,
          contentSha256: sha256Hex(fpText),
          byteSize: fpText.length,
          modifiedAt: '2026-12-23T10:11:00.000Z',
          deviceName: 'iPhone 16 Pro',
          baseWriteEtag: collabV1.write_etag,
        },
        serverVersion: {
          contentText: 'v2 from server',
          contentSha256: sha256Hex('v2 from server'),
          byteSize: 14,
          writeEtag: collabV2.write_etag,
          modifiedAt: '2026-12-23T10:00:00.000Z',
          lastModifiedDeviceName: 'MacBook Pro',
          lastModifiedSource: 'drive',
        },
      },
      { localBytes: new TextEncoder().encode(fpText) },
    );

    const ingestor = createFilesProviderConflictIngestor({
      store: handoffStore,
      durableStore: storage.durable,
      driveStagingStore,
      queueEngine: engine,
      binaryFiles,
      filesystem,
      pendingUploadsDir: storage.layout.pendingUploadsDir,
    });
    const ingested = await ingestor.ingestForAccount({
      instanceUrl: server.baseUrl,
      userId: session.userId,
    });
    assert.equal(ingested.ingested, 1);

    await resolveDriveConflictKeepMine(engine, driveStagingStore, 'chg_fp_live_fp_cnf_1');
    const afterKeepMine = await engine.flush();
    assert.equal(afterKeepMine.counts.total, 0);
    assert.equal(
      new TextDecoder().decode(await downloadItemBytes(server, session, collabV1.id)),
      fpText,
    );
  });
});
