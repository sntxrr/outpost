import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient } from '@outpost/api-client';

import { MOBILE_CAPABILITIES } from '@/auth/capabilities';
import {
  createDurableAvailableOfflineStore,
  createDurableUploadJobsStore,
  openMobileStorage,
  type MobileStorage,
} from '@/storage';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '@/storage/node-sqlite-adapter';

import {
  createDriveTransferManager,
  createHttpDriveTransferTransport,
  type DriveTransferTransport,
  type GlobalTransportEventHandlers,
  type TransportTransferSnapshot,
} from './drive-transfer-manager';
import { getDriveExtensions, registerDriveExtensions, resetDriveExtensions } from './drive-extensions';
import { registerBackgroundAvailableOffline } from './drive-offline-handlers';
import type { DriveItem } from './drive-logic';
import { createDriveAvailableOfflineController } from './drive-offline';
import type { NetworkKind } from './drive-transfer-policy';

const INSTANCE_URL = 'https://outpost.example.test';
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

function makeItem(id: string, name: string, overrides: Partial<DriveItem> = {}): DriveItem {
  return {
    id,
    kind: 'file',
    name,
    path: name,
    hidden: false,
    starred: false,
    size_bytes: 12,
    ...overrides,
  };
}

describe('DriveTransferManager', () => {
  let dir: string;
  let storage: MobileStorage;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'outpost-transfer-mgr-'));
    storage = await openMobileStorage({
      roots: {
        persistentBaseDir: path.join(dir, 'persistent'),
        cacheBaseDir: path.join(dir, 'cache'),
      },
      scope: { instanceUrl: INSTANCE_URL, userId: 'usr_1' },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
  });

  afterEach(async () => {
    await storage.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('checks folder summary against 1 GiB threshold and degrades gracefully when drive_folder_summary capability is absent', async () => {
    let summaryCalls = 0;
    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/api/v1/drive/items/fld_big/summary') {
        summaryCalls += 1;
        return new Response(
          JSON.stringify({ file_count: 14, folder_count: 3, total_bytes: GiB + 500 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ title: 'Not found' }), { status: 404 });
    };

    const apiClient = createOutpostClient({ baseUrl: INSTANCE_URL, fetch: fakeFetch });
    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();
    let capabilities: string[] = [];

    const manager = createDriveTransferManager({
      instanceUrl: INSTANCE_URL,
      apiClient,
      durableStore: storage.durable,
      availableOfflineStore: createDurableAvailableOfflineStore({ durableStore: storage.durable }),
      uploadJobsStore: createDurableUploadJobsStore({ durableStore: storage.durable }),
      availableOfflineDir: storage.layout.availableOfflineDir,
      tusStagingDir: storage.layout.tusStagingDir,
      filesystem,
      binaryFiles,
      getAccessToken: async () => 'tok_1',
      getCapabilities: () => capabilities,
      transport: createHttpDriveTransferTransport({
        fetchImpl: fakeFetch,
        availableOfflineDir: storage.layout.availableOfflineDir,
        binaryFiles,
        filesystem,
        getAccessToken: async () => 'tok_1',
      }),
      fetchImpl: fakeFetch,
    });

    // Without drive_folder_summary capability: never calls summary endpoint, reports canonical notice.
    const missing = await manager.checkFolderOfflineSummary('fld_big');
    expect(missing.kind).toBe('capability_missing');
    if (missing.kind === 'capability_missing') {
      expect(missing.message).toMatch(/Needs Outpost server .+ or later/);
    }
    expect(summaryCalls).toBe(0);

    // With capability: calls summary endpoint and flags >= 1 GiB.
    capabilities = [MOBILE_CAPABILITIES.DRIVE_FOLDER_SUMMARY];
    const big = await manager.checkFolderOfflineSummary('fld_big');
    expect(big).toEqual({
      kind: 'summary',
      summary: { file_count: 14, folder_count: 3, total_bytes: GiB + 500 },
      requiresConfirmation: true,
    });
    expect(summaryCalls).toBe(1);
    await manager.dispose();
  });

  it('handles overlapping marks, delta ETag refresh, move-out cleanup, and 100 MiB cellular pause + Download now override', async () => {
    const contents = new Map<string, { bytes: Uint8Array; etag: string; parentId: string | null; name: string }>([
      ['itm_shared', { bytes: new TextEncoder().encode('v1-shared'), etag: '"e-shared-1"', parentId: 'fld_a', name: 'Shared.txt' }],
      ['itm_only_a', { bytes: new TextEncoder().encode('v1-only-a'), etag: '"e-only-a-1"', parentId: 'fld_a', name: 'OnlyA.txt' }],
    ]);

    let network: NetworkKind = 'wifi';
    const downloadCalls: string[] = [];

    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      if (url.pathname === '/api/v1/drive/items' && req.method === 'GET') {
        const parentId = url.searchParams.get('parent_id');
        const items: DriveItem[] = [];
        for (const [id, entry] of contents.entries()) {
          if (entry.parentId === parentId) {
            items.push(makeItem(id, entry.name, { parent_id: parentId ?? undefined, size_bytes: entry.bytes.byteLength }));
          }
        }
        return new Response(
          JSON.stringify({ items, has_more: false, next_cursor: null, breadcrumbs: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      const itemMatch = url.pathname.match(/^\/api\/v1\/drive\/items\/([^/]+)$/);
      if (itemMatch && req.method === 'GET') {
        const id = itemMatch[1]!;
        if (id === 'fld_a') {
          return new Response(
            JSON.stringify(makeItem('fld_a', 'Folder A', { kind: 'folder', size_bytes: 0 })),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        const entry = contents.get(id);
        if (!entry) return new Response(JSON.stringify({ title: 'Not found' }), { status: 404 });
        return new Response(
          JSON.stringify(makeItem(id, entry.name, { parent_id: entry.parentId ?? undefined, size_bytes: entry.bytes.byteLength })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      const dlMatch = url.pathname.match(/^\/api\/v1\/drive\/items\/([^/]+)\/download$/);
      if (dlMatch) {
        const id = dlMatch[1]!;
        const entry = contents.get(id);
        if (!entry) return new Response(null, { status: 404 });
        if (req.method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: { ETag: entry.etag, 'Content-Length': String(entry.bytes.byteLength) },
          });
        }
        if (req.headers.get('if-none-match') === entry.etag) {
          return new Response(null, { status: 304, headers: { ETag: entry.etag } });
        }
        downloadCalls.push(id);
        return new Response(Buffer.from(entry.bytes), {
          status: 200,
          headers: { ETag: entry.etag, 'Content-Length': String(entry.bytes.byteLength) },
        });
      }
      return new Response(JSON.stringify({ title: 'Not found' }), { status: 404 });
    };

    const apiClient = createOutpostClient({ baseUrl: INSTANCE_URL, fetch: fakeFetch });
    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();
    const offlineStore = createDurableAvailableOfflineStore({ durableStore: storage.durable });

    const manager = createDriveTransferManager({
      instanceUrl: INSTANCE_URL,
      apiClient,
      durableStore: storage.durable,
      availableOfflineStore: offlineStore,
      uploadJobsStore: createDurableUploadJobsStore({ durableStore: storage.durable }),
      availableOfflineDir: storage.layout.availableOfflineDir,
      tusStagingDir: storage.layout.tusStagingDir,
      filesystem,
      binaryFiles,
      getAccessToken: async () => 'tok_1',
      getNetworkKind: () => network,
      getCapabilities: () => [MOBILE_CAPABILITIES.DRIVE_FOLDER_SUMMARY],
      transport: createHttpDriveTransferTransport({
        fetchImpl: fakeFetch,
        availableOfflineDir: storage.layout.availableOfflineDir,
        binaryFiles,
        filesystem,
        getAccessToken: async () => 'tok_1',
      }),
      fetchImpl: fakeFetch,
    });

    // Mark both Folder A and the file Shared.txt directly (overlapping marks).
    await manager.markAvailableOffline(makeItem('fld_a', 'Folder A', { kind: 'folder', size_bytes: 0 }));
    await manager.markAvailableOffline(makeItem('itm_shared', 'Shared.txt', { parent_id: 'fld_a', size_bytes: 9 }));

    const sharedPath = path.join(storage.layout.availableOfflineDir, 'itm_shared', 'Shared.txt');
    const onlyAPath = path.join(storage.layout.availableOfflineDir, 'itm_only_a', 'OnlyA.txt');
    expect(await readFile(sharedPath, 'utf8')).toBe('v1-shared');
    expect(await readFile(onlyAPath, 'utf8')).toBe('v1-only-a');

    // Delta sync when Shared.txt updates on server (v2) AND OnlyA.txt moves out of Folder A.
    contents.set('itm_shared', {
      bytes: new TextEncoder().encode('v2-shared'),
      etag: '"e-shared-2"',
      parentId: 'fld_a',
      name: 'Shared.txt',
    });
    contents.set('itm_only_a', {
      bytes: new TextEncoder().encode('v1-only-a'),
      etag: '"e-only-a-1"',
      parentId: 'fld_other',
      name: 'OnlyA.txt',
    });

    await manager.syncFromDriveChanges([
      { seq: 10, pillar: 'drive', resource_type: 'item', resource_id: 'itm_shared', parent_id: 'fld_a', op: 'upsert', etag: '"e-shared-2"' },
      { seq: 11, pillar: 'drive', resource_type: 'item', resource_id: 'itm_only_a', parent_id: 'fld_other', op: 'upsert', etag: '"e-only-a-1"' },
    ]);

    expect(await readFile(sharedPath, 'utf8')).toBe('v2-shared');
    expect(await filesystem.exists(onlyAPath)).toBe(false);

    // A Note edited elsewhere arrives as a Notes change (`note_metadata`), not a Drive one:
    // its offline copy still refreshes. A Scratchpad save never touches offline copies.
    contents.set('itm_shared', {
      bytes: new TextEncoder().encode('v2b-note-edit'),
      etag: '"e-shared-2b"',
      parentId: 'fld_a',
      name: 'Shared.txt',
    });
    const downloadsBeforeScratchpad = downloadCalls.length;
    await manager.syncFromDriveChanges([
      { seq: 12, pillar: 'notes', resource_type: 'scratchpad', resource_id: 'scratchpad', op: 'upsert' },
    ]);
    expect(downloadCalls.length).toBe(downloadsBeforeScratchpad);
    expect(await readFile(sharedPath, 'utf8')).toBe('v2-shared');
    await manager.syncFromDriveChanges([
      { seq: 13, pillar: 'notes', resource_type: 'note_metadata', resource_id: 'itm_shared', op: 'upsert' },
    ]);
    expect(await readFile(sharedPath, 'utf8')).toBe('v2b-note-edit');

    // Unmarking Folder A keeps Shared.txt on disk because its own file mark still covers it.
    await manager.unmarkAvailableOffline('fld_a');
    expect(await filesystem.exists(sharedPath)).toBe(true);

    // On cellular, an automatic refresh >100 MiB pauses in waiting_wifi until Download now overrides it.
    network = 'cellular';
    contents.set('itm_shared', {
      bytes: new TextEncoder().encode('v3-big'),
      etag: '"e-shared-3"',
      parentId: 'fld_a',
      name: 'Shared.txt',
    });
    // Report >100 MiB size on metadata/HEAD for the cellular threshold test.
    const origGet = fakeFetch;
    const bigHeadFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      if (url.pathname === '/api/v1/drive/items/itm_shared' && req.method === 'GET') {
        return new Response(
          JSON.stringify(makeItem('itm_shared', 'Shared.txt', { size_bytes: 120 * MiB })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/v1/drive/items/itm_shared/download' && req.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { ETag: '"e-shared-3"', 'Content-Length': String(120 * MiB) },
        });
      }
      return origGet(input, init);
    };

    const managerCellular = createDriveTransferManager({
      instanceUrl: INSTANCE_URL,
      apiClient: createOutpostClient({ baseUrl: INSTANCE_URL, fetch: bigHeadFetch }),
      durableStore: storage.durable,
      availableOfflineStore: offlineStore,
      uploadJobsStore: createDurableUploadJobsStore({ durableStore: storage.durable }),
      availableOfflineDir: storage.layout.availableOfflineDir,
      tusStagingDir: storage.layout.tusStagingDir,
      filesystem,
      binaryFiles,
      getAccessToken: async () => 'tok_1',
      getNetworkKind: () => 'cellular',
      transport: createHttpDriveTransferTransport({
        fetchImpl: bigHeadFetch,
        availableOfflineDir: storage.layout.availableOfflineDir,
        binaryFiles,
        filesystem,
        getAccessToken: async () => 'tok_1',
      }),
      fetchImpl: bigHeadFetch,
    });

    await managerCellular.syncFromDriveChanges([
      { seq: 12, pillar: 'drive', resource_type: 'item', resource_id: 'itm_shared', op: 'upsert', etag: '"e-shared-3"' },
    ]);

    const heldJob = managerCellular.getSnapshot().downloads.find((j) => j.itemId === 'itm_shared');
    expect(heldJob?.status).toBe('waiting_wifi');
    expect(await readFile(sharedPath, 'utf8')).toBe('v2b-note-edit');

    // Manual override: Download now runs immediately on cellular.
    await managerCellular.downloadNow(heldJob!.id);
    expect(await readFile(sharedPath, 'utf8')).toBe('v3-big');

    // Unmarking the last mark removes the file from disk.
    await managerCellular.unmarkAvailableOffline('itm_shared');
    expect(await filesystem.exists(sharedPath)).toBe(false);

    await manager.dispose();
    await managerCellular.dispose();
  });

  it('handles simple upload 409 WriteETag Replace & Keep both, plus tus 24h 404/410 recreate and cancel DELETE', async () => {
    const sourceSmall = path.join(dir, 'small.txt');
    const sourceLarge = path.join(dir, 'large.bin');
    await writeFile(sourceSmall, 'small-v2');
    await writeFile(sourceLarge, Buffer.alloc(6 * MiB, 0x41));

    const requests: { method: string; path: string; headers: Headers; query: URLSearchParams }[] = [];
    let tusSessionCounter = 0;
    let expiredFirstSession = false;

    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      requests.push({ method: req.method, path: url.pathname, headers: req.headers, query: url.searchParams });

      if (url.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
        const collision = url.searchParams.get('collision');
        if (!collision) {
          return new Response(
            JSON.stringify({
              type: 'about:blank',
              title: 'Conflict',
              status: 409,
              code: 'name_conflict',
              etag: '"write-etag-1"',
              existing_name: 'small.txt',
            }),
            { status: 409, headers: { 'content-type': 'application/problem+json', ETag: '"write-etag-1"' } },
          );
        }
        if (collision === 'replace') {
          expect(req.headers.get('if-match')).toBe('"write-etag-1"');
          return new Response(
            JSON.stringify({ ...makeItem('itm_small', 'small.txt'), etag: '"write-etag-2"' }),
            { status: 200, headers: { 'content-type': 'application/json', ETag: '"write-etag-2"' } },
          );
        }
        return new Response(
          JSON.stringify({ ...makeItem('itm_small_copy', 'small (1).txt'), etag: '"write-etag-3"' }),
          { status: 201, headers: { 'content-type': 'application/json', ETag: '"write-etag-3"' } },
        );
      }

      if (url.pathname === '/api/v1/uploads' && req.method === 'POST') {
        tusSessionCounter += 1;
        return new Response(null, {
          status: 201,
          headers: {
            Location: `/api/v1/uploads/tus_${tusSessionCounter}`,
            'Upload-Offset': '0',
            'Tus-Resumable': '1.0.0',
          },
        });
      }

      if (url.pathname === '/api/v1/uploads/tus_1' && req.method === 'PATCH') {
        if (!expiredFirstSession) {
          expiredFirstSession = true;
          return new Response(JSON.stringify({ code: 'upload_expired' }), {
            status: 410,
            headers: { 'content-type': 'application/problem+json', 'Tus-Resumable': '1.0.0' },
          });
        }
      }

      if (url.pathname === '/api/v1/uploads/tus_2' && req.method === 'PATCH') {
        const body = await req.arrayBuffer();
        const offset = Number(req.headers.get('upload-offset') ?? '0') + body.byteLength;
        const done = offset >= 6 * MiB;
        return new Response(null, {
          status: 204,
          headers: {
            'Tus-Resumable': '1.0.0',
            'Upload-Offset': String(offset),
            ...(done ? { 'X-Outpost-Item-Id': 'itm_large_1', ETag: '"etag-large-1"' } : {}),
          },
        });
      }

      if (url.pathname === '/api/v1/uploads/tus_3' && req.method === 'DELETE') {
        return new Response(null, { status: 204, headers: { 'Tus-Resumable': '1.0.0' } });
      }

      return new Response(null, { status: 404 });
    };

    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();
    const uploadStore = createDurableUploadJobsStore({ durableStore: storage.durable });

    const manager = createDriveTransferManager({
      instanceUrl: INSTANCE_URL,
      apiClient: createOutpostClient({ baseUrl: INSTANCE_URL, fetch: fakeFetch }),
      durableStore: storage.durable,
      availableOfflineStore: createDurableAvailableOfflineStore({ durableStore: storage.durable }),
      uploadJobsStore: uploadStore,
      availableOfflineDir: storage.layout.availableOfflineDir,
      tusStagingDir: storage.layout.tusStagingDir,
      filesystem,
      binaryFiles,
      getAccessToken: async () => 'tok_1',
      getNetworkKind: () => 'cellular', // 4 MiB chunks -> 2 PATCHes for 6 MiB file
      transport: createHttpDriveTransferTransport({
        fetchImpl: fakeFetch,
        availableOfflineDir: storage.layout.availableOfflineDir,
        binaryFiles,
        filesystem,
        getAccessToken: async () => 'tok_1',
      }),
      fetchImpl: fakeFetch,
    });

    // 1. Simple upload hits 409 -> interactive collision -> Replace uses WriteETag.
    const smallJob = await manager.enqueueUpload({
      sourceUri: `file://${sourceSmall}`,
      fileName: 'small.txt',
      byteSize: 8,
      parentId: null,
      interactive: true,
    });
    expect(smallJob.status).toBe('collision');
    expect(smallJob.ifMatch).toBe('"write-etag-1"');

    const replaced = await manager.resolveUploadCollision(smallJob.id, 'replace');
    expect(replaced?.status).toBe('completed');
    expect(replaced?.targetItemId).toBe('itm_small');

    // 2. Simple upload -> Keep both.
    const smallJob2 = await manager.enqueueUpload({
      sourceUri: `file://${sourceSmall}`,
      fileName: 'small.txt',
      byteSize: 8,
      parentId: null,
      interactive: true,
    });
    expect(smallJob2.status).toBe('collision');
    const kept = await manager.resolveUploadCollision(smallJob2.id, 'keep_both');
    expect(kept?.status).toBe('completed');
    expect(kept?.targetItemId).toBe('itm_small_copy');

    // 3. Large >5 MiB tus upload hits 410 on session 1 -> recreates session 2 with fresh Idempotency-Key -> completes!
    const largeJob = await manager.enqueueUpload({
      sourceUri: `file://${sourceLarge}`,
      fileName: 'large.bin',
      byteSize: 6 * MiB,
      parentId: null,
      interactive: false,
    });
    expect(largeJob.status).toBe('completed');
    expect(largeJob.targetItemId).toBe('itm_large_1');
    const tusCreates = requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/uploads');
    expect(tusCreates).toHaveLength(2);
    expect(tusCreates[0]!.headers.get('idempotency-key')).not.toBe(tusCreates[1]!.headers.get('idempotency-key'));

    // 4. Cancel an active/paused tus upload sends DELETE /api/v1/uploads/{id}.
    const stagedCancel = await uploadStore.enqueueUploadJob({
      id: 'upl_cancel_1',
      localRelPath: 'upl_cancel_1',
      filename: 'cancel.bin',
      byteSize: 6 * MiB,
      idempotencyKey: '44444444-4444-4444-8444-444444444444',
      tier: 'tus',
      status: 'paused',
    });
    await uploadStore.updateUploadJob(stagedCancel.id, {
      tusUploadUrl: `${INSTANCE_URL}/api/v1/uploads/tus_3`,
    });
    await writeFile(path.join(storage.layout.tusStagingDir, 'upl_cancel_1'), 'partial');
    await manager.refreshSnapshot();
    await manager.cancelUpload(stagedCancel.id);
    expect(requests.some((r) => r.method === 'DELETE' && r.path === '/api/v1/uploads/tus_3')).toBe(true);
    expect(await filesystem.exists(path.join(storage.layout.tusStagingDir, 'upl_cancel_1'))).toBe(false);

    await manager.dispose();
  });

  it('downloads and cleans up Available Offline marks made outside the Drive tab (e.g. a Drive overlay) through the app-wide handler', async () => {
    resetDriveExtensions();
    const nativeOfflineRoot = path.join(dir, 'native-outpost-offline-bg');
    const filesystem = createNodeStorageFilesystem();
    const offlineStore = createDurableAvailableOfflineStore({ durableStore: storage.durable });
    const startedDownloads: string[] = [];
    const fakeNativeTransport: DriveTransferTransport = {
      isAsyncNative: true,
      async listTransfers() {
        return [];
      },
      async startTusUpload() {},
      async startDownload(req, cb) {
        startedDownloads.push(req.transferId);
        const nativeFile = path.join(nativeOfflineRoot, req.relativePath);
        await filesystem.ensureDir(path.dirname(nativeFile));
        await writeFile(nativeFile, 'overlay-offline-bytes');
        await cb?.onTerminal?.({ status: 'completed', fileUri: `file://${nativeFile}`, etag: '"e1"', byteSize: 21 });
      },
      async pauseTransfer() {
        return true;
      },
      async resumeTransfer() {
        return true;
      },
      async cancelTransfer() {
        return true;
      },
      async cancelAllTransfers() {
        return [];
      },
    };
    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      if (new URL(req.url).pathname.endsWith('/download') && req.method === 'HEAD') {
        return new Response(null, { status: 200, headers: { ETag: '"e1"', 'Content-Length': '21' } });
      }
      return new Response(JSON.stringify({ title: 'Not found' }), { status: 404 });
    };
    const realManager = createDriveTransferManager({
      instanceUrl: INSTANCE_URL,
      apiClient: createOutpostClient({ baseUrl: INSTANCE_URL, fetch: fakeFetch }),
      durableStore: storage.durable,
      availableOfflineStore: offlineStore,
      uploadJobsStore: createDurableUploadJobsStore({ durableStore: storage.durable }),
      availableOfflineDir: storage.layout.availableOfflineDir,
      tusStagingDir: storage.layout.tusStagingDir,
      filesystem,
      binaryFiles: createNodeBinaryFileStore(),
      getAccessToken: async () => 'tok_1',
      getNetworkKind: () => 'wifi',
      transport: fakeNativeTransport,
      fetchImpl: fakeFetch,
    });
    // Capture the work the handler starts so the test waits on it, not on a clock.
    let markWork: Promise<void> | null = null;
    let cleanupWork: Promise<void> | null = null;
    const manager = {
      ...realManager,
      markAvailableOffline: (...args: Parameters<typeof realManager.markAvailableOffline>) =>
        (markWork = realManager.markAvailableOffline(...args)),
      cleanupUnmarkedOfflineItem: (...args: Parameters<typeof realManager.cleanupUnmarkedOfflineItem>) =>
        (cleanupWork = realManager.cleanupUnmarkedOfflineItem(...args)),
    };

    // What RootProviders registers once the transfer manager exists; the Drive tab never mounts.
    const unregister = registerBackgroundAvailableOffline(manager);
    // The controller DriveOverlayPreview uses for its Details "Available Offline" toggle.
    const controller = createDriveAvailableOfflineController(offlineStore);
    const offlinePath = path.join(storage.layout.availableOfflineDir, 'itm_doc', 'Spec.pdf');

    expect(await controller.mark(makeItem('itm_doc', 'Spec.pdf', { size_bytes: 21 }))).toBe(true);
    expect(markWork).not.toBeNull();
    await markWork;
    expect(startedDownloads).toHaveLength(1);
    expect(await readFile(offlinePath, 'utf8')).toBe('overlay-offline-bytes');

    await controller.unmark('itm_doc');
    expect(cleanupWork).not.toBeNull();
    await cleanupWork;
    expect(await filesystem.exists(offlinePath)).toBe(false);

    // Drive's own screen handler (its in-app sheet) wins over the app-wide one whatever
    // order they registered in, and the app-wide one comes back when Drive unmounts.
    const screenConfirm = jest.fn(async () => false);
    const unregisterScreen = registerDriveExtensions({ confirmAvailableOffline: screenConfirm });
    const lateFallback = registerBackgroundAvailableOffline(manager, { confirmFolder: async () => true });
    expect(getDriveExtensions().confirmAvailableOffline).toBe(screenConfirm);
    unregisterScreen();
    expect(getDriveExtensions().confirmAvailableOffline).toBeDefined();
    expect(getDriveExtensions().confirmAvailableOffline).not.toBe(screenConfirm);
    lateFallback();
    unregister();
    expect(getDriveExtensions().onAvailableOfflineMarked).toBeUndefined();
    await realManager.dispose();
  });

  it('stages >5 MiB native tus sources so Keep both, Replace and Retry run after the picker file is gone', async () => {
    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();
    const offlineStore = createDurableAvailableOfflineStore({ durableStore: storage.durable });
    const uploadStore = createDurableUploadJobsStore({ durableStore: storage.durable });

    const nativeStarts: { id: string; collision: string | null; sourceUri: string }[] = [];
    let failNextStartTransiently = false;
    const fakeNativeTransport: DriveTransferTransport = {
      isAsyncNative: true,
      async listTransfers() {
        return [];
      },
      async startTusUpload(req, cb) {
        nativeStarts.push({ id: req.transferId, collision: req.collision, sourceUri: req.sourceUri });
        // Real native outpost-tus refuses a source it cannot open with `invalid_source`.
        const sourcePath = req.sourceUri.replace(/^file:\/\//, '');
        if (!(await filesystem.exists(sourcePath)) || (await filesystem.sizeBytes(sourcePath)) !== req.byteSize) {
          await cb?.onTerminal?.({ status: 'failed', errorMessage: 'invalid_source' });
          return;
        }
        if (failNextStartTransiently) {
          failNextStartTransiently = false;
          await cb?.onTerminal?.({ status: 'failed', errorMessage: 'network_lost' });
          return;
        }
        if (!req.collision && req.fileName.startsWith('clash')) {
          await cb?.onTerminal?.({ status: 'collision', errorMessage: 'Name conflict', etag: '"write-etag-1"' });
          return;
        }
        await cb?.onTerminal?.({ status: 'completed', itemId: `itm_${req.transferId}`, etag: '"e1"' });
      },
      async startDownload() {},
      async pauseTransfer() {
        return true;
      },
      async resumeTransfer() {
        return false;
      },
      async cancelTransfer() {
        return true;
      },
      async cancelAllTransfers() {
        return [];
      },
    };
    const fakeFetch: typeof fetch = async () => new Response(JSON.stringify({ title: 'Not found' }), { status: 404 });

    const manager = createDriveTransferManager({
      instanceUrl: INSTANCE_URL,
      apiClient: createOutpostClient({ baseUrl: INSTANCE_URL, fetch: fakeFetch }),
      durableStore: storage.durable,
      availableOfflineStore: offlineStore,
      uploadJobsStore: uploadStore,
      availableOfflineDir: storage.layout.availableOfflineDir,
      tusStagingDir: storage.layout.tusStagingDir,
      filesystem,
      binaryFiles,
      getAccessToken: async () => 'tok_1',
      getNetworkKind: () => 'wifi',
      transport: fakeNativeTransport,
      fetchImpl: fakeFetch,
    });

    async function pickVideo(name: string): Promise<string> {
      const pickerPath = path.join(dir, 'picker-cache', name);
      await filesystem.ensureDir(path.dirname(pickerPath));
      await writeFile(pickerPath, Buffer.alloc(6 * MiB, 0x41));
      return pickerPath;
    }

    // Keep both: the first attempt collides, then the picker's temp file is cleared before the user answers.
    const keepPath = await pickVideo('clash-keep.mov');
    const keepJob = await manager.enqueueUpload({ sourceUri: `file://${keepPath}`, fileName: 'clash-keep.mov' });
    expect(keepJob.status).toBe('collision');
    await rm(keepPath);
    const kept = await manager.resolveUploadCollision(keepJob.id, 'keep_both');
    expect(kept?.status).toBe('completed');
    expect(nativeStarts.filter((s) => s.id === keepJob.id).map((s) => s.collision)).toEqual([null, 'keep_both']);
    // Staged copy is removed once the upload lands.
    expect(await filesystem.exists(path.join(storage.layout.tusStagingDir, keepJob.localRelPath))).toBe(false);

    // Replace: same, answered with Replace.
    const replacePath = await pickVideo('clash-replace.mov');
    const replaceJob = await manager.enqueueUpload({ sourceUri: `file://${replacePath}`, fileName: 'clash-replace.mov' });
    expect(replaceJob.status).toBe('collision');
    await rm(replacePath);
    const replaced = await manager.resolveUploadCollision(replaceJob.id, 'replace');
    expect(replaced?.status).toBe('completed');
    expect(replaced?.lastError).toBeNull();

    // Retry: a transient failure keeps the staged copy so Retry can run it again.
    const retryPath = await pickVideo('retry.mov');
    failNextStartTransiently = true;
    const retryJob = await manager.enqueueUpload({ sourceUri: `file://${retryPath}`, fileName: 'retry.mov' });
    expect(retryJob.status).toBe('failed');
    expect(retryJob.lastError).toBe('network_lost');
    await rm(retryPath);
    expect(await filesystem.exists(path.join(storage.layout.tusStagingDir, retryJob.localRelPath))).toBe(true);
    await manager.retryUpload(retryJob.id);
    const retried = await uploadStore.getUploadJob(retryJob.id);
    expect(retried?.status).toBe('completed');
    expect(retried?.lastError).toBeNull();

    // Native never ran from the picker path, only from app-owned staging.
    for (const start of nativeStarts) {
      expect(start.sourceUri).toContain(storage.layout.tusStagingDir);
    }

    await manager.dispose();
  });

  it('handles native outpost-tus contract: offline file relocation, UI unmark cleanup, relaunch reconcile, Wi-Fi auto-release, native 409 WriteETag probe, start error handling, and small-cap HTTP fallback', async () => {
    const nativeOfflineRoot = path.join(dir, 'native-outpost-offline');
    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();
    const offlineStore = createDurableAvailableOfflineStore({ durableStore: storage.durable });
    const uploadStore = createDurableUploadJobsStore({ durableStore: storage.durable });
    await filesystem.ensureDir(nativeOfflineRoot);

    let globalHandlers: GlobalTransportEventHandlers | null = null;
    const cancelledNativeIds: string[] = [];
    const startedNativeUploads: { id: string; sourceUri: string; byteSize: number; collision: string | null; ifMatch: string | null }[] = [];
    const startedNativeDownloads: string[] = [];
    let throwOnNextNativeStart = false;
    let nativeSnapshots: TransportTransferSnapshot[] = [];

    const fakeNativeTransport: DriveTransferTransport = {
      isAsyncNative: true,
      setGlobalEventHandlers(handlers) {
        globalHandlers = handlers;
      },
      async listTransfers() {
        return nativeSnapshots;
      },
      async startTusUpload(req, cb) {
        if (throwOnNextNativeStart) {
          throwOnNextNativeStart = false;
          throw new Error('duplicate_transfer');
        }
        startedNativeUploads.push({
          id: req.transferId,
          sourceUri: req.sourceUri,
          byteSize: req.byteSize,
          collision: req.collision,
          ifMatch: req.ifMatch,
        });
        if (!req.collision) {
          // Mimics real native outpost-tus 409 error (httpStatus 409, NO etag field).
          await cb?.onTerminal?.({
            status: 'collision',
            errorMessage: 'Name conflict',
          });
          return;
        }
        await cb?.onTerminal?.({
          status: 'completed',
          itemId: 'itm_native_replaced',
          etag: '"etag-replaced-2"',
        });
      },
      async startDownload(req, cb) {
        startedNativeDownloads.push(req.transferId);
        // Native writes to its own separate outpost-offline folder and returns fileUri.
        const nativeFile = path.join(nativeOfflineRoot, req.relativePath);
        await filesystem.ensureDir(path.dirname(nativeFile));
        await writeFile(nativeFile, 'native-offline-bytes');
        await cb?.onTerminal?.({
          status: 'completed',
          fileUri: `file://${nativeFile}`,
          etag: '"native-etag-1"',
          byteSize: 20,
        });
      },
      async pauseTransfer() {
        return true;
      },
      async resumeTransfer() {
        return true;
      },
      async cancelTransfer(id) {
        cancelledNativeIds.push(id);
        return true;
      },
      async cancelAllTransfers() {
        return [];
      },
    };

    let network: NetworkKind = 'cellular';
    let httpTusCreates = 0;
    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      if (url.pathname === '/api/v1/uploads' && req.method === 'POST') {
        httpTusCreates += 1;
        const length = Number(req.headers.get('upload-length') ?? '0');
        // Probe for native 409 WriteETag (large >5 MiB file).
        if (length > 5 * MiB) {
          return new Response(
            JSON.stringify({ code: 'name_conflict', etag: '"probed-write-etag-1"', existing_name: 'video.mov' }),
            { status: 409, headers: { 'content-type': 'application/problem+json', ETag: '"probed-write-etag-1"' } },
          );
        }
        // Small-cap HTTP tus fallback (3 MiB when max_simple_upload_bytes = 2 MiB).
        return new Response(null, {
          status: 201,
          headers: { Location: '/api/v1/uploads/http_fb_1', 'Tus-Resumable': '1.0.0' },
        });
      }
      if (url.pathname === '/api/v1/uploads/http_fb_1' && req.method === 'PATCH') {
        const body = await req.arrayBuffer();
        return new Response(null, {
          status: 204,
          headers: {
            'Tus-Resumable': '1.0.0',
            'Upload-Offset': String(body.byteLength),
            'X-Outpost-Item-Id': 'itm_fb_3m',
          },
        });
      }
      if (url.pathname.endsWith('/download') && req.method === 'HEAD') {
        return new Response(null, { status: 200, headers: { ETag: '"native-etag-1"', 'Content-Length': '20' } });
      }
      return new Response(JSON.stringify({ title: 'Not found' }), { status: 404 });
    };

    const manager = createDriveTransferManager({
      instanceUrl: INSTANCE_URL,
      apiClient: createOutpostClient({ baseUrl: INSTANCE_URL, fetch: fakeFetch }),
      durableStore: storage.durable,
      availableOfflineStore: offlineStore,
      uploadJobsStore: uploadStore,
      availableOfflineDir: storage.layout.availableOfflineDir,
      tusStagingDir: storage.layout.tusStagingDir,
      filesystem,
      binaryFiles,
      getAccessToken: async () => 'tok_1',
      getNetworkKind: () => network,
      getDriveLimits: () => ({ maxSimpleUploadBytes: 2 * MiB, tusChunkBytes: 16 * MiB }),
      transport: fakeNativeTransport,
      fetchImpl: fakeFetch,
    });

    // 1. Native download relocates file from native outpost-offline into user-scoped availableOfflineDir.
    await manager.markAvailableOffline(makeItem('itm_nat_1', 'Doc.pdf', { size_bytes: 20 }));
    const scopedOfflinePath = path.join(storage.layout.availableOfflineDir, 'itm_nat_1', 'Doc.pdf');
    expect(await readFile(scopedOfflinePath, 'utf8')).toBe('native-offline-bytes');
    expect(await filesystem.exists(path.join(nativeOfflineRoot, 'itm_nat_1', 'Doc.pdf'))).toBe(false);

    // 2. Drive UI unmark path (`createDriveAvailableOfflineController.unmark` -> `cleanupUnmarkedOfflineItem`)
    //    deletes orphaned bytes AND cancels any active transfer cleanly.
    const unregisterExt = registerDriveExtensions({
      onAvailableOfflineUnmarked: ({ itemId, orphanedLocalRelPaths }) => {
        void manager.cleanupUnmarkedOfflineItem(itemId, orphanedLocalRelPaths);
      },
    });
    const controller = createDriveAvailableOfflineController(offlineStore);
    await controller.unmark('itm_nat_1');
    await manager.cleanupUnmarkedOfflineItem('itm_nat_1', ['itm_nat_1/Doc.pdf']);
    expect(await filesystem.exists(scopedOfflinePath)).toBe(false);
    unregisterExt();
    resetDriveExtensions();

    // 3. Native 409 without etag probes server for WriteETag so Replace works on >5 MiB device uploads,
    //    AND missing picker byteSize measures real disk size!
    const videoPath = path.join(dir, 'video.mov');
    await writeFile(videoPath, Buffer.alloc(6 * MiB, 0x55));
    const colJob = await manager.enqueueUpload({
      sourceUri: `file://${videoPath}`,
      fileName: 'video.mov',
      // Intentionally omit byteSize (missing picker metadata) to prove disk size is measured!
      interactive: true,
    });
    expect(colJob.byteSize).toBe(6 * MiB);
    expect(colJob.tier).toBe('tus');
    expect(colJob.status).toBe('collision');
    expect(colJob.ifMatch).toBe('"probed-write-etag-1"');

    // Resolve with Replace -> native receives strong WriteETag in ifMatch!
    const replaced = await manager.resolveUploadCollision(colJob.id, 'replace');
    expect(replaced?.status).toBe('completed');
    expect(replaced?.targetItemId).toBe('itm_native_replaced');
    expect(startedNativeUploads.at(-1)?.ifMatch).toBe('"probed-write-etag-1"');

    // 4. Server max_simple_upload_bytes (2 MiB) < 5 MiB: a 3 MiB file routes via HTTP tus fallback
    //    so native never rejects with `use_simple_upload`.
    const midPath = path.join(dir, 'mid.bin');
    await writeFile(midPath, Buffer.alloc(3 * MiB, 0x22));
    const nativeCountBeforeMid = startedNativeUploads.length;
    const midJob = await manager.enqueueUpload({
      sourceUri: `file://${midPath}`,
      fileName: 'mid.bin',
      interactive: true,
    });
    expect(midJob.tier).toBe('tus');
    expect(midJob.status).toBe('completed');
    expect(midJob.targetItemId).toBe('itm_fb_3m');
    expect(startedNativeUploads.length).toBe(nativeCountBeforeMid);
    expect(httpTusCreates).toBeGreaterThanOrEqual(2);

    // 5. Failed native start transitions job to `failed` instead of sticking in `uploading`.
    throwOnNextNativeStart = true;
    const failStartJob = await manager.enqueueUpload({
      sourceUri: `file://${videoPath}`,
      fileName: 'fail-start.mov',
      interactive: true,
    });
    expect(failStartJob.status).toBe('failed');
    expect(failStartJob.lastError).toMatch(/duplicate_transfer/);

    // 6. 100 MiB cellular hold auto-releases when network switches to Wi-Fi!
    const waitingJob = await uploadStore.enqueueUploadJob({
      id: 'upl_wifi_wait_1',
      localRelPath: 'upl_wifi_wait_1.upload',
      filename: 'huge.mov',
      byteSize: 120 * MiB,
      idempotencyKey: '55555555-5555-4555-8555-555555555555',
      tier: 'tus',
      status: 'waiting_wifi',
      collisionPolicy: 'keep_both',
      interactive: false,
    });
    await writeFile(path.join(storage.layout.tusStagingDir, 'upl_wifi_wait_1.upload'), 'x');
    network = 'wifi';
    await manager.onNetworkKindChange('wifi');
    expect((await uploadStore.getUploadJob(waitingJob.id))?.status).toBe('completed');

    // 6b. On cellular, turning on "Allow large transfers over cellular" releases held jobs at once.
    network = 'cellular';
    const cellularHeld = await uploadStore.enqueueUploadJob({
      id: 'upl_cell_wait_1',
      localRelPath: 'upl_cell_wait_1.upload',
      filename: 'huge-cell.mov',
      byteSize: 120 * MiB,
      idempotencyKey: '57575757-5757-4575-8575-575757575757',
      tier: 'tus',
      status: 'waiting_wifi',
      collisionPolicy: 'keep_both',
      interactive: false,
    });
    await writeFile(path.join(storage.layout.tusStagingDir, 'upl_cell_wait_1.upload'), 'x');
    await manager.onNetworkKindChange('cellular');
    expect((await uploadStore.getUploadJob(cellularHeld.id))?.status).toBe('waiting_wifi');
    // The switch returns at once; the released upload then runs on its own.
    const cellularDone = new Promise<void>((resolve) => {
      const unsubscribe = manager.subscribe(() => {
        void uploadStore.getUploadJob(cellularHeld.id).then((job) => {
          if (job?.status === 'completed') {
            unsubscribe();
            resolve();
          }
        });
      });
    });
    await manager.setAllowCellularLargeTransfers(true);
    expect(manager.getAllowCellularLargeTransfers()).toBe(true);
    await cellularDone;
    expect((await uploadStore.getUploadJob(cellularHeld.id))?.status).toBe('completed');
    await manager.setAllowCellularLargeTransfers(false);
    network = 'wifi';

    // 7. Relaunch reconciliation (`reconcileNativeTransfers`) records background completions from native `listTransfers()`.
    const bgJobId = 'upl_bg_relaunch_1';
    await uploadStore.enqueueUploadJob({
      id: bgJobId,
      localRelPath: `${bgJobId}.upload`,
      filename: 'bg.mov',
      byteSize: 8 * MiB,
      idempotencyKey: '66666666-6666-4666-8666-666666666666',
      tier: 'tus',
      status: 'uploading',
      collisionPolicy: 'keep_both',
      interactive: false,
    });
    nativeSnapshots = [
      {
        transferId: bgJobId,
        kind: 'upload',
        state: 'completed',
        bytesTransferred: 8 * MiB,
        totalBytes: 8 * MiB,
        result: { itemId: 'itm_bg_committed', etag: '"bg-e1"' },
      },
    ];
    await manager.reconcileNativeTransfers();
    const reconciled = await uploadStore.getUploadJob(bgJobId);
    expect(reconciled?.status).toBe('completed');
    expect(reconciled?.targetItemId).toBe('itm_bg_committed');
    expect(globalHandlers).not.toBeNull();
    expect(startedNativeDownloads.length).toBeGreaterThanOrEqual(1);
    expect(cancelledNativeIds).toEqual([]);

    await manager.dispose();
  });

  it('keeps download progress monotonic across stale SQLite snapshots and resets cleanly on retry', async () => {
    const offlineStore = createDurableAvailableOfflineStore({ durableStore: storage.durable });
    const uploadStore = createDurableUploadJobsStore({ durableStore: storage.durable });
    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();

    let activeCallbacks: {
      onProgress?: (bytesTransferred: number, totalBytes: number) => void;
      onTerminal?: (outcome: {
        status: 'completed' | 'needs_retry' | 'failed' | 'cancelled' | 'paused';
        errorMessage?: string;
      }) => Promise<void> | void;
    } | null = null;

    const fakeTransport: DriveTransferTransport = {
      isAsyncNative: true,
      async startTusUpload() {
        return undefined;
      },
      async startDownload(_req, callbacks) {
        activeCallbacks = callbacks ?? null;
        return undefined;
      },
      async pauseTransfer() {
        return true;
      },
      async resumeTransfer() {
        return false;
      },
      async cancelTransfer() {
        return true;
      },
      async cancelAllTransfers() {
        return [];
      },
    };

    const fakeFetch: typeof fetch = async () =>
      new Response(null, {
        status: 200,
        headers: { 'content-length': '1000', etag: '"e1"' },
      });

    const manager = createDriveTransferManager({
      instanceUrl: INSTANCE_URL,
      apiClient: createOutpostClient({ baseUrl: INSTANCE_URL, fetch: fakeFetch }),
      durableStore: storage.durable,
      availableOfflineStore: offlineStore,
      uploadJobsStore: uploadStore,
      availableOfflineDir: storage.layout.availableOfflineDir,
      tusStagingDir: storage.layout.tusStagingDir,
      filesystem,
      binaryFiles,
      getAccessToken: async () => 'tok_1',
      transport: fakeTransport,
      fetchImpl: fakeFetch,
      // Long persist interval so intermediate ticks stay in memory while SQLite still holds an older value.
      progressPersistIntervalMs: 60_000,
    });

    await manager.markAvailableOffline(makeItem('itm_mono', 'Video.mp4', { size_bytes: 1000 }));
    const jobId = manager.getSnapshot().downloads[0]!.id;
    expect(activeCallbacks).not.toBeNull();

    // First progress tick persists 100 bytes to SQLite.
    activeCallbacks!.onProgress?.(100, 1000);
    // Subsequent throttled ticks advance in-memory snapshot to 700 bytes while SQLite still has 100.
    activeCallbacks!.onProgress?.(400, 1000);
    activeCallbacks!.onProgress?.(700, 1000);
    expect(manager.getSnapshot().downloads[0]!.bytesDownloaded).toBe(700);
    expect(manager.getSnapshot().transferredBytes).toBe(700);

    // Out-of-order lower tick cannot step progress backward.
    activeCallbacks!.onProgress?.(350, 1000);
    expect(manager.getSnapshot().downloads[0]!.bytesDownloaded).toBe(700);

    // Stale SQLite refreshSnapshot() must never regress in-memory progress back to 100.
    await manager.refreshSnapshot();
    expect(manager.getSnapshot().downloads[0]!.bytesDownloaded).toBe(700);
    expect(manager.getSnapshot().transferredBytes).toBe(700);

    // Failing and retrying starts a fresh attempt (attemptCount increments) and resets cleanly.
    await activeCallbacks!.onTerminal?.({ status: 'needs_retry', errorMessage: 'Connection reset' });
    await manager.retryDownload(jobId);
    expect(manager.getSnapshot().downloads[0]!.attemptCount).toBe(2);
    expect(manager.getSnapshot().downloads[0]!.bytesDownloaded).toBe(0);

    activeCallbacks!.onProgress?.(50, 1000);
    expect(manager.getSnapshot().downloads[0]!.bytesDownloaded).toBe(50);

    await manager.dispose();
  });

  it('keeps multi-file folder batch totals monotonic across sequential completions and resets upload progress on simple retry and tus session reset', async () => {
    const offlineStore = createDurableAvailableOfflineStore({ durableStore: storage.durable });
    const uploadStore = createDurableUploadJobsStore({ durableStore: storage.durable });
    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();

    const downloadCallbacks = new Map<
      string,
      {
        onProgress?: (bytes: number, total: number) => void;
        onTerminal?: (outcome: {
          status: 'completed' | 'needs_retry' | 'failed';
          byteSize?: number;
          etag?: string;
        }) => Promise<void> | void;
      }
    >();
    let tusCallbacks: {
      onProgress?: (bytes: number, total: number) => void;
      onTusSessionUrl?: (uploadUrl: string | null, idempotencyKey?: string) => Promise<void> | void;
      onTerminal?: (outcome: { status: 'completed' | 'needs_retry'; itemId?: string }) => Promise<void> | void;
    } | null = null;

    const fakeTransport: DriveTransferTransport = {
      isAsyncNative: true,
      async startTusUpload(_req, callbacks) {
        tusCallbacks = callbacks ?? null;
        return undefined;
      },
      async startDownload(req, callbacks) {
        downloadCallbacks.set(req.transferId, callbacks ?? {});
        return undefined;
      },
      async pauseTransfer() {
        return true;
      },
      async resumeTransfer() {
        return false;
      },
      async cancelTransfer() {
        return true;
      },
      async cancelAllTransfers() {
        return [];
      },
    };

    let simpleUploadAttempt = 0;
    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/api/v1/drive/items') {
        return new Response(
          JSON.stringify({
            items: [
              makeItem('itm_f1', 'One.bin', { parent_id: 'fld_batch', size_bytes: 100 }),
              makeItem('itm_f2', 'Two.bin', { parent_id: 'fld_batch', size_bytes: 100 }),
              makeItem('itm_f3', 'Three.bin', { parent_id: 'fld_batch', size_bytes: 100 }),
            ],
            has_more: false,
            next_cursor: null,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/v1/drive/items/upload') {
        simpleUploadAttempt += 1;
        if (simpleUploadAttempt === 1) {
          return new Response(JSON.stringify({ title: 'Server error' }), { status: 503 });
        }
        return new Response(JSON.stringify({ id: 'itm_uploaded_simple' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(null, { status: 200, headers: { 'content-length': '100', etag: '"e"' } });
    };

    const manager = createDriveTransferManager({
      instanceUrl: INSTANCE_URL,
      apiClient: createOutpostClient({ baseUrl: INSTANCE_URL, fetch: fakeFetch }),
      durableStore: storage.durable,
      availableOfflineStore: offlineStore,
      uploadJobsStore: uploadStore,
      availableOfflineDir: storage.layout.availableOfflineDir,
      tusStagingDir: storage.layout.tusStagingDir,
      filesystem,
      binaryFiles,
      getAccessToken: async () => 'tok_1',
      transport: fakeTransport,
      fetchImpl: fakeFetch,
      progressPersistIntervalMs: 60_000,
    });

    // 1. Multi-file folder download: completing file 1 & file 2 keeps batch totalBytes=300 and advances monotonically.
    await manager.markAvailableOffline(makeItem('fld_batch', 'Trip', { kind: 'folder', size_bytes: 0 }));
    const downloads = manager.getSnapshot().downloads;
    expect(downloads).toHaveLength(3);
    const [dl1, dl2, dl3] = downloads as [typeof downloads[0], typeof downloads[0], typeof downloads[0]];
    const batch1 = manager.getSnapshot().batchId;
    expect(manager.getSnapshot().totalBytes).toBe(300);

    downloadCallbacks.get(dl1.id)!.onProgress?.(60, 100);
    expect(manager.getSnapshot().transferredBytes).toBe(60);
    await downloadCallbacks.get(dl1.id)!.onTerminal?.({ status: 'completed', byteSize: 100, etag: '"e1"' });
    expect(manager.getSnapshot().batchId).toBe(batch1);
    expect(manager.getSnapshot().totalBytes).toBe(300);
    expect(manager.getSnapshot().transferredBytes).toBe(100);

    downloadCallbacks.get(dl2.id)!.onProgress?.(50, 100);
    expect(manager.getSnapshot().transferredBytes).toBe(150);
    await downloadCallbacks.get(dl2.id)!.onTerminal?.({ status: 'completed', byteSize: 100, etag: '"e2"' });
    expect(manager.getSnapshot().totalBytes).toBe(300);
    expect(manager.getSnapshot().transferredBytes).toBe(200);

    downloadCallbacks.get(dl3.id)!.onProgress?.(80, 100);
    expect(manager.getSnapshot().transferredBytes).toBe(280);
    await downloadCallbacks.get(dl3.id)!.onTerminal?.({ status: 'completed', byteSize: 100, etag: '"e3"' });
    expect(manager.getSnapshot().activeCount).toBe(0);

    // 2. Simple upload retry resets bytesUploaded to 0 before starting attempt 2.
    const simpleJob = await manager.enqueueUpload({
      bytes: new Uint8Array([1, 2, 3, 4]),
      fileName: 'Small.txt',
      interactive: false,
    });
    expect(simpleJob.status).toBe('needs_retry');
    await uploadStore.updateUploadJob(simpleJob.id, { bytesUploaded: 3 });
    await manager.retryUpload(simpleJob.id);
    expect((await uploadStore.getUploadJob(simpleJob.id))?.status).toBe('completed');
    expect((await uploadStore.getUploadJob(simpleJob.id))?.attemptCount).toBe(2);

    // 3. Tus upload whose session expires mid-upload resets bytesUploaded to 0 and bumps attemptCount so progress isn't frozen.
    const bigBytes = new Uint8Array(6 * MiB);
    const tusJob = await manager.enqueueUpload({
      bytes: bigBytes,
      fileName: 'Big.mov',
      interactive: false,
    });
    expect(tusCallbacks).not.toBeNull();
    const attemptBeforeReset = manager.getSnapshot().uploads.find((u) => u.id === tusJob.id)!.attemptCount;
    tusCallbacks!.onProgress?.(4 * MiB, 6 * MiB);
    expect(manager.getSnapshot().uploads.find((u) => u.id === tusJob.id)!.bytesUploaded).toBe(4 * MiB);

    // Server returns 404/410 on tus session -> transport resets session URL to null and restarts from byte 0.
    await tusCallbacks!.onTusSessionUrl?.(null, '22222222-2222-4222-8222-222222222222');
    const afterReset = manager.getSnapshot().uploads.find((u) => u.id === tusJob.id)!;
    expect(afterReset.attemptCount).toBe(attemptBeforeReset + 1);
    expect(afterReset.bytesUploaded).toBe(0);

    tusCallbacks!.onProgress?.(1 * MiB, 6 * MiB);
    expect(manager.getSnapshot().uploads.find((u) => u.id === tusJob.id)!.bytesUploaded).toBe(1 * MiB);

    await manager.dispose();
  });

  it('surfaces extension-initiated background tus uploads in Transfers and ignores foreign instances (#1236)', async () => {
    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();
    const offlineStore = createDurableAvailableOfflineStore({ durableStore: storage.durable });
    const uploadStore = createDurableUploadJobsStore({ durableStore: storage.durable });
    let driveMutatedCount = 0;

    const fakeNativeTransport: DriveTransferTransport = {
      isAsyncNative: true,
      async listTransfers() {
        return [
          {
            transferId: 'ext-share-running-1',
            kind: 'upload',
            state: 'running',
            ownerProcess: 'share-extension',
            instanceUrl: INSTANCE_URL,
            fileName: 'shared-photo.jpg',
            parentId: 'fld_photos',
            bytesTransferred: 512,
            totalBytes: 2048,
          },
          {
            transferId: 'ext-fp-done-1',
            kind: 'upload',
            state: 'completed',
            ownerProcess: 'file-provider',
            instanceUrl: `${INSTANCE_URL}/`,
            fileName: 'edited.md',
            parentId: null,
            bytesTransferred: 128,
            totalBytes: 128,
            result: {
              itemId: 'itm_fp_1',
              etag: '"fp-etag-1"',
              uploadUrl: `${INSTANCE_URL}/api/v1/uploads/fp_1`,
            },
          },
          {
            transferId: 'ext-other-instance-1',
            kind: 'upload',
            state: 'running',
            ownerProcess: 'share-extension',
            instanceUrl: 'https://other.example.test',
            fileName: 'leaked.pdf',
            bytesTransferred: 10,
            totalBytes: 100,
          },
        ];
      },
      async startTusUpload() {},
      async startDownload() {},
      async pauseTransfer() {
        return true;
      },
      async resumeTransfer() {
        return true;
      },
      async cancelTransfer() {
        return true;
      },
      async cancelAllTransfers() {
        return [];
      },
    };

    const manager = createDriveTransferManager({
      instanceUrl: INSTANCE_URL,
      apiClient: createOutpostClient({ baseUrl: INSTANCE_URL, fetch: jest.fn() as unknown as typeof fetch }),
      durableStore: storage.durable,
      availableOfflineStore: offlineStore,
      uploadJobsStore: uploadStore,
      availableOfflineDir: storage.layout.availableOfflineDir,
      tusStagingDir: storage.layout.tusStagingDir,
      filesystem,
      binaryFiles,
      getAccessToken: async () => 'tok_1',
      transport: fakeNativeTransport,
      onDriveMutated: () => {
        driveMutatedCount += 1;
      },
    });

    await manager.reconcileNativeTransfers();

    const uploads = manager.getSnapshot().uploads;
    expect(uploads.map((u) => u.id).sort()).toEqual(['ext-fp-done-1', 'ext-share-running-1']);
    const shareJob = uploads.find((u) => u.id === 'ext-share-running-1')!;
    expect(shareJob).toMatchObject({
      filename: 'shared-photo.jpg',
      targetParentId: 'fld_photos',
      byteSize: 2048,
      bytesUploaded: 512,
      status: 'uploading',
      tier: 'tus',
      collisionPolicy: 'keep_both',
    });
    const fpJob = uploads.find((u) => u.id === 'ext-fp-done-1')!;
    expect(fpJob).toMatchObject({
      filename: 'edited.md',
      status: 'completed',
      targetItemId: 'itm_fp_1',
    });
    expect(driveMutatedCount).toBe(1);

    await manager.dispose();
  });
});
