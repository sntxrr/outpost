import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { MOBILE_CAPABILITIES } from '../auth/capabilities';
import { sha256Hex } from '../core/sha256';
import {
  createDurableDriveStagingStore,
  openCacheDatabase,
  openDurableDatabase,
} from '../storage';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../storage/node-sqlite-adapter';
import {
  DRIVE_PENDING_ACTIONS,
  DRIVE_QUEUE_ERROR_CODES,
  DriveCapabilityRequiredError,
  DriveTrashShareWarningRequiredError,
  OnlineOnlyDriveActionError,
  assertDriveActionQueueable,
  confirmDriveTrashRevokesShares,
  enqueueDriveFileCreate,
  enqueueDriveFileEdit,
  enqueueDriveFolderCreate,
  enqueueDriveItemMove,
  enqueueDriveItemRename,
  enqueueDriveItemTrash,
  formatDriveAttributionLabel,
  formatDriveConflictCopyName,
  isHeldDriveTrashShareItem,
  registerDriveReplayRules,
  resolveDriveConflictKeepBoth,
  resolveDriveConflictKeepMine,
  resolveDriveConflictKeepServer,
} from './drive-replay-rules';
import { createPendingChangesEngine } from './engine';
import { createPendingChangesRegistry } from './registry';

function json(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...(extraHeaders ?? {}) },
  });
}

interface RecordedReq {
  readonly method: string;
  readonly pathname: string;
  readonly searchParams: URLSearchParams;
  readonly headers: Headers;
  readonly body: unknown;
  readonly rawBody: Uint8Array;
}

async function createDriveQueueHarness(options?: {
  readonly capabilities?: readonly string[];
  readonly maxSimpleUploadBytes?: number;
  readonly tusChunkBytes?: number;
}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'outpost-drive-queue-'));
  const driver = createNodeSqliteDriver();
  const binaryFiles = createNodeBinaryFileStore();
  const filesystem = createNodeStorageFilesystem();
  const pendingUploadsDir = path.join(dir, 'pending-uploads');
  const durableStore = await openDurableDatabase({
    dbPath: path.join(dir, 'durable.db'),
    driver,
  });
  const cacheStore = (
    await openCacheDatabase({
      dbPath: path.join(dir, 'cache.db'),
      driver,
    })
  ).store;
  const driveStagingStore = createDurableDriveStagingStore({ durableStore });

  let capabilities: readonly string[] | undefined = options?.capabilities;

  const registry = createPendingChangesRegistry();
  registerDriveReplayRules(registry, {
    durableStore,
    driveStagingStore,
    binaryFiles,
    filesystem,
    pendingUploadsDir,
    maxSimpleUploadBytes: options?.maxSimpleUploadBytes,
    tusChunkBytes: options?.tusChunkBytes,
    getLocalDeviceName: () => 'Pixel 9',
    ...(capabilities !== undefined ? { getCapabilities: () => capabilities } : {}),
  });

  const requests: RecordedReq[] = [];
  let handler: (req: RecordedReq) => Response | Promise<Response> = () =>
    new Response(null, { status: 404 });

  let now = Date.parse('2026-12-23T10:00:00.000Z');
  const engine = createPendingChangesEngine({
    instanceUrl: 'https://outpost.example.test',
    durableStore,
    cacheStore,
    registry,
    authSession: {
      state: {
        status: 'signed_in',
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_drive_test',
        userId: 'usr_1',
        protocolStatus: 'compatible',
        capabilities: capabilities ?? [MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS],
      },
      getAccessToken: async () => 'token-drive',
      refreshSession: async () => ({
        status: 'ok',
        accessToken: 'token-drive-2',
        accessExpiresAt: '2026-12-23T11:00:00.000Z',
      }),
      signOut: async () => undefined,
    },
    clock: {
      now: () => now,
      nowIso: () => new Date(now).toISOString(),
      setTimeout: () => ({ id: 1 }) as unknown as ReturnType<typeof setTimeout>,
      clearTimeout: () => undefined,
    },
    fetchImpl: async (input, init) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(request.url);
      const method = request.method.toUpperCase();
      let rawBuf = new Uint8Array(0);
      if (method !== 'GET' && method !== 'HEAD' && method !== 'DELETE') {
        if (init?.body instanceof Uint8Array) {
          rawBuf = new Uint8Array(init.body);
        } else if (typeof init?.body === 'string') {
          rawBuf = new TextEncoder().encode(init.body);
        } else if (typeof request.arrayBuffer === 'function') {
          rawBuf = new Uint8Array(await request.arrayBuffer());
        } else {
          rawBuf = new TextEncoder().encode(await request.text());
        }
      }
      let parsedBody: unknown;
      const contentType = request.headers.get('content-type') ?? '';
      if (rawBuf.byteLength > 0 && contentType.includes('json')) {
        parsedBody = JSON.parse(new TextDecoder().decode(rawBuf)) as unknown;
      }
      const recorded: RecordedReq = {
        method,
        pathname: url.pathname,
        searchParams: url.searchParams,
        headers: request.headers,
        body: parsedBody,
        rawBody: rawBuf,
      };
      requests.push(recorded);
      return handler(recorded);
    },
  });

  await engine.start();

  return {
    engine,
    durableStore,
    driveStagingStore,
    binaryFiles,
    filesystem,
    pendingUploadsDir,
    requests,
    setCapabilities(next: readonly string[]) {
      capabilities = next;
    },
    advanceClock(ms: number) {
      now += ms;
    },
    setFetchHandler(next: (req: RecordedReq) => Response | Promise<Response>) {
      handler = next;
    },
    async cleanup() {
      await engine.stop();
      await cacheStore.close();
      await durableStore.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe('Drive unified offline replay rules (#1287)', () => {
  it('enqueues drive.item.trash and cancels cleanly by ID before dispatch with zero network calls', async () => {
    const harness = await createDriveQueueHarness();
    try {
      const record = await enqueueDriveItemTrash(harness.engine, {
        itemId: 'itm_report',
        name: 'Report.pdf',
        kind: 'file',
      });
      expect(record.action).toBe(DRIVE_PENDING_ACTIONS.ITEM_TRASH);
      expect(record.entityType).toBe('drive');
      expect(record.entityId).toBe('itm_report');

      const cancelled = await harness.engine.cancelItem(record.id);
      expect(cancelled).toMatchObject({ id: record.id, status: 'cancelled' });

      const after = await harness.engine.flush();
      expect(after.counts.total).toBe(0);
      expect(harness.requests).toHaveLength(0);
    } finally {
      await harness.cleanup();
    }
  });

  it('rejects permanent delete actions as online-only and enforces active Share Link confirmation on offline Trash', async () => {
    expect(() => assertDriveActionQueueable('drive.trash.delete_forever')).toThrow(
      OnlineOnlyDriveActionError,
    );
    expect(() => assertDriveActionQueueable('drive.trash.empty')).toThrow(
      OnlineOnlyDriveActionError,
    );

    const harness = await createDriveQueueHarness();
    try {
      await expect(
        enqueueDriveItemTrash(harness.engine, {
          itemId: 'itm_shared',
          name: 'Deck.pdf',
          kind: 'file',
          knownActiveShareCount: 2,
        }),
      ).rejects.toThrow(DriveTrashShareWarningRequiredError);
    } finally {
      await harness.cleanup();
    }
  });

  it('replays impact check + POST /api/v1/drive/trash with expected_write_etag and Idempotency-Key and handles 404 quietly', async () => {
    const harness = await createDriveQueueHarness();
    try {
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/trash/impact' && req.method === 'POST') {
          return json({ active_share_count: 0, affected_item_count: 0 });
        }
        if (req.pathname === '/api/v1/drive/trash' && req.method === 'POST') {
          return new Response(null, { status: 204 });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      const rec = await enqueueDriveItemTrash(harness.engine, {
        itemId: 'itm_report',
        name: 'Report.pdf',
        kind: 'file',
        expectedWriteEtag: '"w-trash-1"',
      });
      const snapshot = await harness.engine.flush();
      expect(snapshot.counts.total).toBe(0);
      expect(harness.requests.map((r) => [r.method, r.pathname, r.body])).toEqual([
        ['POST', '/api/v1/drive/trash/impact', { item_ids: ['itm_report'] }],
        [
          'POST',
          '/api/v1/drive/trash',
          { item_ids: ['itm_report'], expected_write_etag: { itm_report: '"w-trash-1"' } },
        ],
      ]);
      expect(harness.requests[1]!.headers.get('idempotency-key')).toBe(rec.idempotencyKey);

      // 404 on impact completes quietly without error.
      harness.setFetchHandler(() => json({ title: 'Not found' }, 404));
      await enqueueDriveItemTrash(harness.engine, {
        itemId: 'itm_gone',
        name: 'Gone.pdf',
        kind: 'file',
      });
      expect((await harness.engine.flush()).counts.total).toBe(0);
    } finally {
      await harness.cleanup();
    }
  });

  it('holds delete in waiting_user if new Share Links appeared before reconnect, then completes after confirm', async () => {
    const harness = await createDriveQueueHarness();
    try {
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/trash/impact' && req.method === 'POST') {
          return json({ active_share_count: 2, affected_item_count: 1 });
        }
        if (req.pathname === '/api/v1/drive/trash' && req.method === 'POST') {
          return new Response(null, { status: 204 });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      const record = await enqueueDriveItemTrash(harness.engine, {
        itemId: 'itm_report',
        name: 'Report.pdf',
        kind: 'file',
      });
      const heldSnapshot = await harness.engine.flush();
      expect(heldSnapshot.counts.waitingUser).toBe(1);
      const held = heldSnapshot.items[0]!;
      expect(held.id).toBe(record.id);
      expect(held.lastErrorCode).toBe(DRIVE_QUEUE_ERROR_CODES.DELETE_ACTIVE_SHARE_HOLD);
      expect(isHeldDriveTrashShareItem(held)).toBe(true);
      expect(harness.requests.some((r) => r.pathname === '/api/v1/drive/trash')).toBe(false);

      await confirmDriveTrashRevokesShares(harness.engine, held.id);
      const done = await harness.engine.flush();
      expect(done.counts.total).toBe(0);
      expect(harness.requests.some((r) => r.pathname === '/api/v1/drive/trash')).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  it('replays causal folder -> subfolder -> file create -> edit -> rename -> move -> trash in order with server ID substitution and write_etag chaining', async () => {
    const harness = await createDriveQueueHarness();
    try {
      // Stop draining while building the full offline chain so every mutation queues first.
      await harness.engine.stop();

      const folderA = await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        { name: 'Projects' },
        harness.driveStagingStore,
      );
      const folderB = await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        { name: 'Q4', parentId: folderA.localFolderId },
        harness.driveStagingStore,
      );
      const folderDest = await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        { name: 'Archive' },
        harness.driveStagingStore,
      );
      const createdFile = await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'plan.md',
          parentId: folderB.localFolderId,
          textContent: 'v1 content',
          mimeType: 'text/markdown',
        },
        harness.driveStagingStore,
      );
      await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: createdFile.localItemId,
          name: 'plan.md',
          parentId: folderB.localFolderId,
          textContent: 'v2 edited offline',
          mimeType: 'text/markdown',
        },
        harness.driveStagingStore,
      );
      await enqueueDriveItemRename(
        harness.engine,
        {
          itemId: createdFile.localItemId,
          kind: 'file',
          name: 'plan-final.md',
          previousName: 'plan.md',
          parentId: folderB.localFolderId,
        },
        harness.durableStore,
      );
      await enqueueDriveItemMove(
        harness.engine,
        harness.durableStore,
        {
          itemId: createdFile.localItemId,
          kind: 'file',
          name: 'plan-final.md',
          sourceParentId: folderB.localFolderId,
          destinationId: folderDest.localFolderId,
        },
      );
      await enqueueDriveItemTrash(harness.engine, {
        itemId: createdFile.localItemId,
        name: 'plan-final.md',
        kind: 'file',
      });

      const order: string[] = [];
      let currentFileEtag = '"w1"';
      let currentFileName = 'plan.md';
      let currentFileParent = 'fld_q4';

      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/folders' && req.method === 'POST') {
          const body = req.body as { name: string; parent_id?: string };
          order.push(`folder:${body.name}@${body.parent_id ?? 'root'}`);
          if (body.name === 'Projects') {
            return json({ id: 'fld_projects', kind: 'folder', name: 'Projects', path: 'Projects' }, 201);
          }
          if (body.name === 'Q4') {
            expect(body.parent_id).toBe('fld_projects');
            return json({ id: 'fld_q4', kind: 'folder', name: 'Q4', parent_id: 'fld_projects', path: 'Projects/Q4' }, 201);
          }
          if (body.name === 'Archive') {
            return json({ id: 'fld_archive', kind: 'folder', name: 'Archive', path: 'Archive' }, 201);
          }
        }
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          const name = req.searchParams.get('name');
          const parentId = req.searchParams.get('parent_id');
          const collision = req.searchParams.get('collision');
          const ifMatch = req.headers.get('if-match');
          if (!collision) {
            expect(parentId).toBe('fld_q4');
            expect(name).toBe('plan.md');
            order.push(`create:${name}@${parentId}`);
            currentFileEtag = '"w1"';
            return json({
              id: 'itm_plan',
              kind: 'file',
              name: 'plan.md',
              parent_id: 'fld_q4',
              path: 'Projects/Q4/plan.md',
              write_etag: '"w1"',
              content_sha256: sha256Hex('v1 content'),
            }, 201);
          }
          if (collision === 'replace') {
            expect(ifMatch).toBe('"w1"');
            order.push(`edit:${name}@${parentId}:ifMatch=${ifMatch}`);
            currentFileEtag = '"w2"';
            return json({
              id: 'itm_plan',
              kind: 'file',
              name: 'plan.md',
              parent_id: 'fld_q4',
              path: 'Projects/Q4/plan.md',
              write_etag: '"w2"',
              content_sha256: sha256Hex('v2 edited offline'),
            }, 200);
          }
        }
        if (req.pathname === '/api/v1/drive/items/itm_plan' && req.method === 'GET') {
          return json({
            id: 'itm_plan',
            kind: 'file',
            name: currentFileName,
            parent_id: currentFileParent,
            write_etag: currentFileEtag,
          });
        }
        if (req.pathname === '/api/v1/drive/items/itm_plan' && req.method === 'PATCH') {
          const ifMatch = req.headers.get('if-match');
          expect(ifMatch).toBe('"w2"');
          const body = req.body as { name: string };
          currentFileName = body.name;
          currentFileEtag = '"w3"';
          order.push(`rename:${body.name}:ifMatch=${ifMatch}`);
          return json({
            id: 'itm_plan',
            kind: 'file',
            name: body.name,
            parent_id: currentFileParent,
            write_etag: '"w3"',
          });
        }
        if (req.pathname === '/api/v1/drive/items/transfer' && req.method === 'POST') {
          const body = req.body as {
            operation: string;
            item_ids: string[];
            destination_id?: string;
            expected_write_etag?: Record<string, string>;
          };
          expect(body.operation).toBe('move');
          expect(body.item_ids).toEqual(['itm_plan']);
          expect(body.destination_id).toBe('fld_archive');
          expect(body.expected_write_etag).toEqual({ itm_plan: '"w3"' });
          currentFileParent = 'fld_archive';
          currentFileEtag = '"w4"';
          order.push(`move:itm_plan->${body.destination_id}:etag="w3"`);
          return json({
            items: [
              {
                id: 'itm_plan',
                kind: 'file',
                name: currentFileName,
                parent_id: 'fld_archive',
                write_etag: '"w4"',
              },
            ],
          });
        }
        if (req.pathname === '/api/v1/drive/trash/impact' && req.method === 'POST') {
          return json({ active_share_count: 0, affected_item_count: 0 });
        }
        if (req.pathname === '/api/v1/drive/trash' && req.method === 'POST') {
          const body = req.body as {
            item_ids: string[];
            expected_write_etag?: Record<string, string>;
          };
          expect(body.item_ids).toEqual(['itm_plan']);
          expect(body.expected_write_etag).toEqual({ itm_plan: '"w4"' });
          order.push('trash:itm_plan:etag="w4"');
          return new Response(null, { status: 204 });
        }
        return json({ title: `Unexpected ${req.method} ${req.pathname}` }, 500);
      });

      await harness.engine.start();
      const settled = await harness.engine.flush();
      expect(settled.counts.total).toBe(0);

      // Causal ordering assertions: Projects -> Q4 -> create plan.md -> edit -> rename -> move -> trash.
      expect(order.indexOf('folder:Projects@root')).toBeLessThan(order.indexOf('folder:Q4@fld_projects'));
      expect(order.indexOf('folder:Q4@fld_projects')).toBeLessThan(order.indexOf('create:plan.md@fld_q4'));
      expect(order.indexOf('create:plan.md@fld_q4')).toBeLessThan(order.indexOf('edit:plan.md@fld_q4:ifMatch="w1"'));
      expect(order.indexOf('edit:plan.md@fld_q4:ifMatch="w1"')).toBeLessThan(order.indexOf('rename:plan-final.md:ifMatch="w2"'));
      expect(order.indexOf('folder:Archive@root')).toBeLessThan(order.indexOf('move:itm_plan->fld_archive:etag="w3"'));
      expect(order.indexOf('rename:plan-final.md:ifMatch="w2"')).toBeLessThan(order.indexOf('move:itm_plan->fld_archive:etag="w3"'));
      expect(order.indexOf('move:itm_plan->fld_archive:etag="w3"')).toBeLessThan(order.indexOf('trash:itm_plan:etag="w4"'));
    } finally {
      await harness.cleanup();
    }
  });

  it('waits on S3 202 move job completion and chains the refreshed write_etag into the dependent rename', async () => {
    const harness = await createDriveQueueHarness();
    try {
      await harness.engine.stop();

      await enqueueDriveItemMove(harness.engine, harness.durableStore, {
        itemId: 'itm_s3',
        kind: 'file',
        name: 'deck.pptx',
        destinationId: 'fld_dest',
        expectedWriteEtag: '"w-s3-1"',
      });
      await enqueueDriveItemRename(harness.engine, {
        itemId: 'itm_s3',
        kind: 'file',
        name: 'deck-v2.pptx',
        previousName: 'deck.pptx',
        expectedWriteEtag: '"w-s3-1"',
      });

      let pollCount = 0;
      let renameIfMatchSeen: string | null = null;
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/transfer' && req.method === 'POST') {
          return json({ job_id: 'job_s3_move_1' }, 202);
        }
        if (req.pathname === '/api/v1/jobs/job_s3_move_1' && req.method === 'GET') {
          pollCount += 1;
          return json({
            id: 'job_s3_move_1',
            status: pollCount >= 2 ? 'succeeded' : 'running',
          });
        }
        if (req.pathname === '/api/v1/drive/items/itm_s3' && req.method === 'GET') {
          return json({
            id: 'itm_s3',
            kind: 'file',
            name: 'deck.pptx',
            parent_id: 'fld_dest',
            write_etag: '"w-s3-2"',
          });
        }
        if (req.pathname === '/api/v1/drive/items/itm_s3' && req.method === 'PATCH') {
          renameIfMatchSeen = req.headers.get('if-match');
          return json({
            id: 'itm_s3',
            kind: 'file',
            name: 'deck-v2.pptx',
            parent_id: 'fld_dest',
            write_etag: '"w-s3-3"',
          });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      await harness.engine.start();
      const first = await harness.engine.flush();
      // Move job still running -> rename MUST NOT have fired yet.
      expect(first.counts.total).toBe(2);
      expect(renameIfMatchSeen).toBeNull();
      expect(harness.requests.filter((r) => r.pathname === '/api/v1/drive/items/transfer')).toHaveLength(1);

      harness.advanceClock(2_000);
      const second = await harness.engine.flush();
      expect(second.counts.total).toBe(0);
      expect(pollCount).toBe(2);
      expect(renameIfMatchSeen).toBe('"w-s3-2"');
      // Never double-POSTed /transfer.
      expect(harness.requests.filter((r) => r.pathname === '/api/v1/drive/items/transfer')).toHaveLength(1);
    } finally {
      await harness.cleanup();
    }
  });

  it('self-heals identical 412 edits via content_sha256 AND via remote byte comparison when content_sha256 is absent', async () => {
    const harness = await createDriveQueueHarness();
    try {
      const sameText = 'Identical content from two devices';
      const sameSha = sha256Hex(sameText);

      // Case A: server returns content_sha256 matching local SHA-256 -> self-heals without downloading bytes!
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/itm_same_sha' && req.method === 'GET') {
          return json({
            id: 'itm_same_sha',
            kind: 'file',
            name: 'notes.md',
            write_etag: '"w-remote-2"',
            content_sha256: sameSha,
          });
        }
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          return json({ code: 'version_conflict', detail: 'Changed remotely' }, 412);
        }
        return json({ title: 'Unexpected' }, 500);
      });

      await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_same_sha',
          name: 'notes.md',
          textContent: sameText,
          baseWriteEtag: '"w-stale-1"',
        },
        harness.driveStagingStore,
      );
      const snapA = await harness.engine.flush();
      expect(snapA.counts.total).toBe(0);
      expect(await harness.driveStagingStore.listConflicts()).toHaveLength(0);
      expect(harness.requests.some((r) => r.pathname.endsWith('/download'))).toBe(false);
      expect((await harness.driveStagingStore.getLink('itm_same_sha'))?.writeEtag).toBe('"w-remote-2"');

      // Case B: server omits content_sha256 (e.g. S3 ETag-only) -> downloads remote bytes, hashes, self-heals!
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/itm_same_bytes' && req.method === 'GET') {
          return json({
            id: 'itm_same_bytes',
            kind: 'file',
            name: 's3doc.txt',
            write_etag: '"w-s3-etag"',
          });
        }
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          return json({ code: 'version_conflict', detail: 'Changed remotely' }, 412);
        }
        if (req.pathname === '/api/v1/drive/items/itm_same_bytes/download' && req.method === 'GET') {
          return new Response(sameText, { status: 200 });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_same_bytes',
          name: 's3doc.txt',
          textContent: sameText,
          baseWriteEtag: '"w-stale-s3"',
        },
        harness.driveStagingStore,
      );
      const snapB = await harness.engine.flush();
      expect(snapB.counts.total).toBe(0);
      expect(await harness.driveStagingStore.listConflicts()).toHaveLength(0);
      expect(harness.requests.some((r) => r.pathname === '/api/v1/drive/items/itm_same_bytes/download')).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  it('stages genuine 412 conflicts with attribution without blocking independent subtrees, and resolves Keep mine / Keep server / Keep both', async () => {
    const harness = await createDriveQueueHarness();
    try {
      await harness.engine.stop();

      const conflictEdit = await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_budget',
          name: 'budget.md',
          parentId: 'fld_fin',
          textContent: 'local mobile edits',
          mimeType: 'text/markdown',
          baseWriteEtag: '"w-old"',
          localModifiedAt: '2026-12-23T09:15:00.000Z',
          localDeviceName: 'Pixel 9',
        },
        harness.driveStagingStore,
      );
      // Independent folder + file must NOT be blocked by itm_budget's conflict!
      const independentFolder = await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        { name: 'Photos' },
        harness.driveStagingStore,
      );
      await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'trip.txt',
          parentId: independentFolder.localFolderId,
          textContent: 'independent subtree content',
        },
        harness.driveStagingStore,
      );

      let uploadCalls: { name: string | null; collision: string | null; ifMatch: string | null; text: string }[] = [];
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/folders' && req.method === 'POST') {
          return json({ id: 'fld_photos', kind: 'folder', name: 'Photos' }, 201);
        }
        if (req.pathname === '/api/v1/drive/items/itm_budget' && req.method === 'GET') {
          return json({
            id: 'itm_budget',
            kind: 'file',
            name: 'budget.md',
            parent_id: 'fld_fin',
            path: 'Finance/budget.md',
            mime_type: 'text/markdown',
            size_bytes: 20,
            write_etag: '"w-server-9"',
            content_sha256: sha256Hex('desktop server edits'),
            modified_at: '2026-12-23T09:10:00.000Z',
            last_modified_device_name: 'MacBook Pro',
            last_modified_source: 'drive',
          });
        }
        if (req.pathname === '/api/v1/drive/items/itm_budget/download' && req.method === 'GET') {
          return new Response('desktop server edits', { status: 200 });
        }
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          const name = req.searchParams.get('name');
          const collision = req.searchParams.get('collision');
          const ifMatch = req.headers.get('if-match');
          const text = new TextDecoder().decode(req.rawBody);
          uploadCalls.push({ name, collision, ifMatch, text });
          if (name === 'budget.md' && ifMatch === '"w-old"') {
            return json({ code: 'version_conflict', detail: 'File modified remotely' }, 412);
          }
          return json({
            id: name === 'trip.txt' ? 'itm_trip' : 'itm_created_copy',
            kind: 'file',
            name,
            parent_id: req.searchParams.get('parent_id') ?? undefined,
            write_etag: '"w-next"',
          }, 201);
        }
        return json({ title: 'Unexpected' }, 500);
      });

      await harness.engine.start();
      const snap = await harness.engine.flush();

      // Independent Photos/trip.txt succeeded while only budget.md is conflicted!
      expect(snap.counts.conflict).toBe(1);
      expect(snap.counts.total).toBe(1);
      expect(snap.items[0]!.id).toBe(conflictEdit.id);
      expect(uploadCalls.some((c) => c.name === 'trip.txt')).toBe(true);

      const staged = await harness.driveStagingStore.getConflictByPendingChangeId(conflictEdit.id);
      expect(staged).toMatchObject({
        conflictKind: 'version_conflict',
        source: 'in_app',
        itemId: 'itm_budget',
        itemName: 'budget.md',
        localContentText: 'local mobile edits',
        serverContentText: 'desktop server edits',
        localModifiedAt: '2026-12-23T09:15:00.000Z',
        serverModifiedAt: '2026-12-23T09:10:00.000Z',
        serverWriteEtag: '"w-server-9"',
        serverModifiedDeviceName: 'MacBook Pro',
        serverModifiedSource: 'drive',
      });
      expect(
        formatDriveAttributionLabel(staged?.serverModifiedDeviceName, staged?.serverModifiedSource),
      ).toBe('MacBook Pro (Outpost Drive)');

      // Resolution 1: Keep both leaves server file untouched & uploads canonical conflict copy!
      const keepBoth = await resolveDriveConflictKeepBoth(
        harness.engine,
        harness.driveStagingStore,
        conflictEdit.id,
        {
          durableStore: harness.durableStore,
          localDeviceName: 'Pixel 9',
          nowIso: '2026-12-23T10:00:00.000Z',
        },
      );
      expect(keepBoth?.conflictCopyName).toBe('budget (Conflict from Pixel 9 2026-12-23).md');
      const afterKeepBoth = await harness.engine.flush();
      expect(afterKeepBoth.counts.total).toBe(0);
      expect(await harness.driveStagingStore.listConflicts()).toHaveLength(0);
      expect(
        uploadCalls.some(
          (c) =>
            c.name === 'budget (Conflict from Pixel 9 2026-12-23).md' &&
            c.text === 'local mobile edits',
        ),
      ).toBe(true);

      // Resolution 2: Keep mine replays with latest serverWriteEtag '"w-server-9"'.
      const edit2 = await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_budget',
          name: 'budget.md',
          parentId: 'fld_fin',
          textContent: 'second mobile edit',
          baseWriteEtag: '"w-old"',
        },
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.conflict).toBe(1);
      await resolveDriveConflictKeepMine(harness.engine, harness.driveStagingStore, edit2.id);
      const afterKeepMine = await harness.engine.flush();
      expect(afterKeepMine.counts.total).toBe(0);
      expect(
        uploadCalls.some(
          (c) =>
            c.name === 'budget.md' &&
            c.collision === 'replace' &&
            c.ifMatch === '"w-server-9"' &&
            c.text === 'second mobile edit',
        ),
      ).toBe(true);

      // Resolution 3: Keep the server's discards the local edit and keeps server's write_etag.
      const edit3 = await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_budget',
          name: 'budget.md',
          parentId: 'fld_fin',
          textContent: 'discarded edit',
          baseWriteEtag: '"w-old"',
        },
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.conflict).toBe(1);
      const kept = await resolveDriveConflictKeepServer(
        harness.engine,
        harness.driveStagingStore,
        edit3.id,
      );
      expect(kept?.serverWriteEtag).toBe('"w-server-9"');
      expect((await harness.engine.flush()).counts.total).toBe(0);
    } finally {
      await harness.cleanup();
    }
  });

  it('stages edit-vs-remote-delete on 404 and recreates cleanly on Keep mine', async () => {
    const harness = await createDriveQueueHarness();
    try {
      let recreated = false;
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/itm_deleted' && req.method === 'GET') {
          return json({ title: 'Not found' }, 404);
        }
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          recreated = true;
          return json({
            id: 'itm_recreated',
            kind: 'file',
            name: req.searchParams.get('name'),
            write_etag: '"w-new"',
          }, 201);
        }
        return json({ title: 'Unexpected' }, 500);
      });

      const edit = await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_deleted',
          name: 'draft.txt',
          parentId: 'fld_1',
          textContent: 'saved on airplane',
          baseWriteEtag: '"w-1"',
        },
        harness.driveStagingStore,
      );
      const conflicted = await harness.engine.flush();
      expect(conflicted.counts.conflict).toBe(1);
      const snap = await harness.driveStagingStore.getConflictByPendingChangeId(edit.id);
      expect(snap?.conflictKind).toBe('edit_vs_remote_delete');
      expect(recreated).toBe(false);

      await resolveDriveConflictKeepMine(harness.engine, harness.driveStagingStore, edit.id);
      const done = await harness.engine.flush();
      expect(done.counts.total).toBe(0);
      expect(recreated).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  it('holds structural mutations on older servers lacking drive_mutation_preconditions with "Needs Outpost server 1.1.0 or later"', async () => {
    const harness = await createDriveQueueHarness({
      capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH],
    });
    try {
      await expect(
        enqueueDriveItemRename(harness.engine, {
          itemId: 'itm_1',
          kind: 'file',
          name: 'new.txt',
          previousName: 'old.txt',
          capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH],
        }),
      ).rejects.toThrow(DriveCapabilityRequiredError);

      // Even if a structural mutation was already queued without enqueue-time check,
      // replay holds in waiting_user with the canonical ADR-0037 notice.
      const queuedMove = await enqueueDriveItemMove(harness.engine, harness.durableStore, {
        itemId: 'itm_1',
        kind: 'file',
        name: 'old.txt',
        destinationId: 'fld_2',
      });
      const held = await harness.engine.flush();
      expect(held.counts.waitingUser).toBe(1);
      expect(held.items[0]!.id).toBe(queuedMove.id);
      expect(held.items[0]!.lastErrorCode).toBe(
        DRIVE_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_MUTATION_PRECONDITIONS,
      );
      expect(held.items[0]!.lastError).toBe('Needs Outpost server 1.1.0 or later');
      expect(harness.requests).toHaveLength(0);
    } finally {
      await harness.cleanup();
    }
  });

  it('uses tus v1.0 for offline file creates exceeding maxSimpleUploadBytes', async () => {
    const harness = await createDriveQueueHarness({
      maxSimpleUploadBytes: 16,
      tusChunkBytes: 256 * 1024,
    });
    try {
      const payloadBytes = new Uint8Array(64).fill(65);
      let tusCreated = false;
      let tusPatched = false;
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/uploads' && req.method === 'POST') {
          tusCreated = true;
          expect(req.headers.get('tus-resumable')).toBe('1.0.0');
          expect(req.headers.get('upload-length')).toBe('64');
          return new Response(null, {
            status: 201,
            headers: {
              Location: '/api/v1/uploads/upl_tus_1',
              'Tus-Resumable': '1.0.0',
            },
          });
        }
        if (req.pathname === '/api/v1/uploads/upl_tus_1' && req.method === 'PATCH') {
          tusPatched = true;
          expect(req.rawBody.byteLength).toBe(64);
          return new Response(null, {
            status: 204,
            headers: {
              'Upload-Offset': '64',
              'Tus-Resumable': '1.0.0',
              'X-Outpost-Item-Id': 'itm_big_1',
              ETag: '"w-tus-1"',
            },
          });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      const created = await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'video.bin',
          bytes: payloadBytes,
          binaryFiles: harness.binaryFiles,
          filesystem: harness.filesystem,
          pendingUploadsDir: harness.pendingUploadsDir,
        },
        harness.driveStagingStore,
      );
      const snap = await harness.engine.flush();
      expect(snap.counts.total).toBe(0);
      expect(tusCreated).toBe(true);
      expect(tusPatched).toBe(true);
      expect(await harness.driveStagingStore.resolveServerId(created.localItemId)).toBe('itm_big_1');
      expect((await harness.driveStagingStore.getLink(created.localItemId))?.writeEtag).toBe(
        '"w-tus-1"',
      );
    } finally {
      await harness.cleanup();
    }
  });

  it('formats conflict copy names cleanly for files with extensions, extensionless files, and sanitized device names', () => {
    expect(
      formatDriveConflictCopyName('Report.pdf', 'MacBook Pro', '2026-12-23T14:00:00.000Z'),
    ).toBe('Report (Conflict from MacBook Pro 2026-12-23).pdf');
    expect(
      formatDriveConflictCopyName('README', 'iPhone/Work', '2026-12-23T14:00:00.000Z'),
    ).toBe('README (Conflict from iPhone Work 2026-12-23)');
  });

  it('recovers tus HEAD completion headers, resyncs PATCH 409 offset mismatch, and rejects cross-origin Location', async () => {
    const harness = await createDriveQueueHarness({
      maxSimpleUploadBytes: 8,
      tusChunkBytes: 256 * 1024,
    });
    try {
      const payloadBytes = new Uint8Array(32).fill(66);
      let patchAttempts = 0;
      let headCalls = 0;

      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/uploads' && req.method === 'POST') {
          return new Response(null, {
            status: 201,
            headers: { Location: '/api/v1/uploads/upl_resync', 'Tus-Resumable': '1.0.0' },
          });
        }
        if (req.pathname === '/api/v1/uploads/upl_resync' && req.method === 'PATCH') {
          patchAttempts += 1;
          if (patchAttempts === 1) {
            return json({ code: 'offset_mismatch', title: 'Offset mismatch' }, 409);
          }
          expect(req.headers.get('upload-offset')).toBe('16');
          return new Response(null, {
            status: 204,
            headers: {
              'Upload-Offset': '32',
              'Tus-Resumable': '1.0.0',
              'X-Outpost-Item-Id': 'itm_resynced',
              ETag: '"w-resync-1"',
            },
          });
        }
        if (req.pathname === '/api/v1/uploads/upl_resync' && req.method === 'HEAD') {
          headCalls += 1;
          return new Response(null, {
            status: 200,
            headers: {
              'Upload-Offset': '16',
              'Upload-Length': '32',
              'Tus-Resumable': '1.0.0',
            },
          });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      const created = await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'offset.bin',
          bytes: payloadBytes,
          binaryFiles: harness.binaryFiles,
          filesystem: harness.filesystem,
          pendingUploadsDir: harness.pendingUploadsDir,
        },
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.total).toBe(0);
      expect(patchAttempts).toBe(2);
      expect(headCalls).toBe(1);
      expect(await harness.driveStagingStore.resolveServerId(created.localItemId)).toBe(
        'itm_resynced',
      );
      expect((await harness.driveStagingStore.getLink(created.localItemId))?.writeEtag).toBe(
        '"w-resync-1"',
      );

      // Cross-origin Location must fail loudly without leaking auth token.
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/uploads' && req.method === 'POST') {
          return new Response(null, {
            status: 201,
            headers: {
              Location: 'https://evil.example.net/steal',
              'Tus-Resumable': '1.0.0',
            },
          });
        }
        return json({ title: 'Should never be called' }, 500);
      });
      await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        {
          name: 'evil.bin',
          bytes: payloadBytes,
          binaryFiles: harness.binaryFiles,
          filesystem: harness.filesystem,
          pendingUploadsDir: harness.pendingUploadsDir,
        },
        harness.driveStagingStore,
      );
      const badSnap = await harness.engine.flush();
      expect(badSnap.counts.failed).toBe(1);
      expect(badSnap.items[0]?.lastErrorCode).toBe(DRIVE_QUEUE_ERROR_CODES.INVALID_DRIVE_RESPONSE);
    } finally {
      await harness.cleanup();
    }
  });

  it('handles offline file & folder create collisions with queued follow-ups across Keep both, Keep the server’s, and Keep mine without touching someone else’s file', async () => {
    const harness = await createDriveQueueHarness();
    try {
      const serverTrashCalls: string[] = [];
      const uploadedCopies: { name: string; collision: string | null; ifMatch: string | null; key: string | null }[] = [];

      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          const name = req.searchParams.get('name') ?? '';
          const collision = req.searchParams.get('collision');
          const ifMatch = req.headers.get('if-match');
          const key = req.headers.get('idempotency-key');
          uploadedCopies.push({ name, collision, ifMatch, key });
          if (name === 'a.txt' && !collision) {
            return json({ code: 'name_conflict', existing_name: 'a.txt' }, 409);
          }
          if (name === 'a.txt' && collision === 'replace') {
            return json({ id: 'itm_theirs', kind: 'file', name: 'a.txt', write_etag: '"w-replaced"' }, 200);
          }
          return json({ id: 'itm_my_copy', kind: 'file', name, write_etag: '"w-copy-1"' }, 201);
        }
        if (req.pathname === '/api/v1/drive/items' && req.method === 'GET') {
          return json({
            items: [
              {
                id: 'itm_theirs',
                kind: 'file',
                name: 'a.txt',
                parent_id: null,
                write_etag: '"w-theirs-1"',
                content_sha256: '0000000000000000000000000000000000000000000000000000000000000000',
              },
              {
                id: 'fld_existing',
                kind: 'folder',
                name: 'SharedFolder',
                parent_id: null,
              },
            ],
            has_more: false,
          });
        }
        if (req.pathname === '/api/v1/drive/items/itm_theirs/download' && req.method === 'GET') {
          return new Response('theirs content', { status: 200 });
        }
        if (req.pathname === '/api/v1/drive/trash/impact' && req.method === 'POST') {
          return json({ active_share_count: 0 });
        }
        if (req.pathname === '/api/v1/drive/trash' && req.method === 'POST') {
          const ids = (req.body as { item_ids: string[] }).item_ids;
          serverTrashCalls.push(...ids);
          return json({ trashed: ids.length });
        }
        if (req.pathname === '/api/v1/drive/items/folders' && req.method === 'POST') {
          return json({ code: 'name_conflict', existing_name: 'SharedFolder' }, 409);
        }
        return json({ title: 'Unexpected' }, 500);
      });

      // Case 1: Create a.txt offline, then trash it -> 409 collision with itm_theirs.
      // Choosing Keep both must NEVER trash itm_theirs; it creates the conflict copy and trashes that copy.
      const create1 = await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        { name: 'a.txt', textContent: 'mine 1' },
        harness.driveStagingStore,
      );
      await enqueueDriveItemTrash(
        harness.engine,
        { itemId: create1.localItemId, name: 'a.txt', kind: 'file' },
        harness.durableStore,
        harness.driveStagingStore,
      );
      const conflict1 = await harness.engine.flush();
      expect(conflict1.counts.conflict).toBe(1);
      // Local ID must NOT be linked to itm_theirs on collision!
      expect(await harness.driveStagingStore.resolveServerId(create1.localItemId)).toBeNull();

      await resolveDriveConflictKeepBoth(
        harness.engine,
        harness.driveStagingStore,
        create1.record.id,
        {
          durableStore: harness.durableStore,
          localDeviceName: 'Pixel 9',
          nowIso: '2026-12-23T12:00:00.000Z',
        },
      );
      const afterKeepBoth = await harness.engine.flush();
      expect(afterKeepBoth.counts.total).toBe(0);
      expect(serverTrashCalls).toEqual(['itm_my_copy']);
      expect(serverTrashCalls).not.toContain('itm_theirs');

      // Case 2: Create a.txt offline, then trash it -> 409 collision -> Keep the server's
      // must discard the queued trash follow-up cleanly without touching itm_theirs or throwing UNIQUE error.
      const create2 = await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        { name: 'a.txt', textContent: 'mine 2' },
        harness.driveStagingStore,
      );
      await enqueueDriveItemTrash(
        harness.engine,
        { itemId: create2.localItemId, name: 'a.txt', kind: 'file' },
        harness.durableStore,
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.conflict).toBe(1);
      await resolveDriveConflictKeepServer(
        harness.engine,
        harness.driveStagingStore,
        create2.record.id,
      );
      const afterKeepServer = await harness.engine.flush();
      expect(afterKeepServer.counts.total).toBe(0);
      expect(serverTrashCalls).toEqual(['itm_my_copy']);

      // Case 3: Create a.txt offline -> 409 collision -> Keep mine rotates Idempotency-Key and replaces itm_theirs.
      const create3 = await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        { name: 'a.txt', textContent: 'mine 3' },
        harness.driveStagingStore,
      );
      const origKey = create3.record.idempotencyKey;
      expect((await harness.engine.flush()).counts.conflict).toBe(1);
      await resolveDriveConflictKeepMine(
        harness.engine,
        harness.driveStagingStore,
        create3.record.id,
      );
      expect((await harness.engine.flush()).counts.total).toBe(0);
      const replaceCall = uploadedCopies.find((c) => c.collision === 'replace');
      expect(replaceCall?.ifMatch).toBe('"w-theirs-1"');
      expect(replaceCall?.key).not.toBe(origKey);

      // Case 4: Folder create collision -> Keep the server's links localFolderId -> fld_existing
      // so queued child file uploads land inside fld_existing!
      const folderCreate = await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        { name: 'SharedFolder' },
        harness.driveStagingStore,
      );
      await enqueueDriveFileCreate(
        harness.engine,
        harness.durableStore,
        { name: 'child.txt', parentId: folderCreate.localFolderId, textContent: 'hello child' },
        harness.driveStagingStore,
      );
      expect((await harness.engine.flush()).counts.conflict).toBe(1);
      await resolveDriveConflictKeepServer(
        harness.engine,
        harness.driveStagingStore,
        folderCreate.record.id,
      );
      const afterFolderKeepServer = await harness.engine.flush();
      expect(afterFolderKeepServer.counts.total).toBe(0);
      expect(await harness.driveStagingStore.resolveServerId(folderCreate.localFolderId)).toBe(
        'fld_existing',
      );
    } finally {
      await harness.cleanup();
    }
  });

  it('orders cross-item dependencies (move out of folder before trashing folder, rename before creating same name) and recovers Local Disk path-ETag shifts', async () => {
    const harness = await createDriveQueueHarness();
    try {
      const order: string[] = [];
      let editAttempts = 0;

      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/transfer' && req.method === 'POST') {
          order.push('move');
          return json({ items: [{ id: 'itm_f', kind: 'file', name: 'f.txt', parent_id: 'fld_b' }] });
        }
        if (req.pathname === '/api/v1/drive/trash/impact' && req.method === 'POST') {
          return json({ active_share_count: 0 });
        }
        if (req.pathname === '/api/v1/drive/trash' && req.method === 'POST') {
          order.push('trash_a');
          return json({ trashed: 1 });
        }
        if (req.pathname === '/api/v1/drive/items/itm_shifted' && req.method === 'GET') {
          return json({
            id: 'itm_shifted',
            kind: 'file',
            name: 'doc.md',
            parent_id: 'fld_renamed',
            write_etag: '"w-new-path"',
            content_sha256: sha256Hex('original content'),
          });
        }
        if (req.pathname === '/api/v1/drive/items/upload' && req.method === 'POST') {
          editAttempts += 1;
          if (req.headers.get('if-match') === '"w-old-path"') {
            return json({ code: 'version_conflict' }, 412);
          }
          if (req.headers.get('if-match') === '"w-new-path"') {
            return json({ id: 'itm_shifted', kind: 'file', name: 'doc.md', write_etag: '"w-after-edit"' });
          }
          return json({ title: 'Unexpected ETag' }, 412);
        }
        return json({ title: 'Unexpected' }, 500);
      });

      const moveRec = await enqueueDriveItemMove(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_f',
          kind: 'file',
          name: 'f.txt',
          sourceParentId: 'fld_a',
          destinationId: 'fld_b',
        },
        harness.driveStagingStore,
      );
      const trashRec = await enqueueDriveItemTrash(
        harness.engine,
        { itemId: 'fld_a', name: 'Folder A', kind: 'folder' },
        harness.durableStore,
        harness.driveStagingStore,
      );
      expect(trashRec.dependsOnIds).toContain(moveRec.id);

      // Edit with baseContentSha256 whose path ETag shifted on Local Disk after parent folder rename.
      await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_shifted',
          name: 'doc.md',
          parentId: 'fld_renamed',
          textContent: 'updated content',
          baseWriteEtag: '"w-old-path"',
          baseContentSha256: sha256Hex('original content'),
        },
        harness.driveStagingStore,
      );

      const finalSnap = await harness.engine.flush();
      expect(finalSnap.counts.total).toBe(0);
      expect(order).toEqual(['move', 'trash_a']);
      expect(editAttempts).toBe(2);
    } finally {
      await harness.cleanup();
    }
  });

  it('stages conflict when an S3 202 job fails with source changed and rotates Idempotency-Key on retry', async () => {
    const harness = await createDriveQueueHarness();
    try {
      const seenKeys: string[] = [];
      let jobCalls = 0;

      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/itm_s3' && req.method === 'PATCH') {
          seenKeys.push(req.headers.get('idempotency-key') ?? '');
          if (seenKeys.length === 1) {
            return json({ job_id: 'job_fail_1' }, 202);
          }
          return json({ id: 'itm_s3', kind: 'file', name: 'after.txt', write_etag: '"w-ok"' }, 200);
        }
        if (req.pathname === '/api/v1/jobs/job_fail_1' && req.method === 'GET') {
          jobCalls += 1;
          return json({
            id: 'job_fail_1',
            status: 'failed',
            last_error: 'A source item changed during the operation',
          });
        }
        if (req.pathname === '/api/v1/drive/items/itm_s3' && req.method === 'GET') {
          return json({
            id: 'itm_s3',
            kind: 'file',
            name: 'before.txt',
            write_etag: '"w-server-latest"',
            last_modified_device_name: 'MacBook Pro',
            last_modified_source: 'drive',
          });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      const rename = await enqueueDriveItemRename(
        harness.engine,
        {
          itemId: 'itm_s3',
          kind: 'file',
          name: 'after.txt',
          previousName: 'before.txt',
          expectedWriteEtag: '"w-stale"',
        },
        harness.durableStore,
        harness.driveStagingStore,
      );
      const conflicted = await harness.engine.flush();
      expect(jobCalls).toBe(1);
      expect(conflicted.counts.conflict).toBe(1);

      await resolveDriveConflictKeepMine(
        harness.engine,
        harness.driveStagingStore,
        rename.id,
      );
      const done = await harness.engine.flush();
      expect(done.counts.total).toBe(0);
      expect(seenKeys).toHaveLength(2);
      expect(seenKeys[0]).not.toBe(seenKeys[1]);
    } finally {
      await harness.cleanup();
    }
  });

  it('replays retried folder create with an identical body hash for the same Idempotency-Key and adopts an existing folder on 409', async () => {
    const harness = await createDriveQueueHarness();
    try {
      const seenBodyHashByKey = new Map<string, string>();
      const sentBodies: string[] = [];
      let attempts = 0;

      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/drive/items/folders' && req.method === 'POST') {
          const key = req.headers.get('idempotency-key') ?? '';
          const bodyText = new TextDecoder().decode(req.rawBody);
          const bodyHash = sha256Hex(bodyText);
          sentBodies.push(bodyText);

          // Mirror internal/httpx/idempotency.go: reject body drift on the same Idempotency-Key.
          const prevHash = seenBodyHashByKey.get(key);
          if (prevHash !== undefined && prevHash !== bodyHash) {
            return json(
              {
                code: 'idempotency_key_reused',
                title: 'Idempotency-Key was already used with a different request body.',
              },
              422,
            );
          }
          seenBodyHashByKey.set(key, bodyHash);
          attempts += 1;

          if (attempts === 1) {
            // Simulate a dropped response / 503 after the request reached the server.
            return json({ title: 'Service unavailable' }, 503);
          }
          // Simulate idempotency cache expiry on retry: folder already exists -> 409.
          return json({ code: 'name_taken', existing_name: 'Offline Vault' }, 409);
        }
        if (req.pathname === '/api/v1/drive/items' && req.method === 'GET') {
          return json({
            items: [
              {
                id: 'fld_adopted_1',
                kind: 'folder',
                name: 'Offline Vault',
                parent_id: 'fld_parent',
                path: 'Parent/Offline Vault',
              },
            ],
            has_more: false,
          });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      const created = await enqueueDriveFolderCreate(
        harness.engine,
        harness.durableStore,
        {
          parentId: 'fld_parent',
          name: 'Offline Vault',
        },
        harness.driveStagingStore,
      );

      // First attempt hits 503 and marks createDispatched=true.
      const afterFirst = await harness.engine.flush();
      expect(afterFirst.counts.total).toBe(1);
      expect(attempts).toBe(1);

      // Advance past retry backoff and flush again: retry must send the exact same JSON body
      // (without injecting reuse_existing: true) so Idempotency-Key body-hash validation passes,
      // and the 409 branch adopts the existing folder cleanly.
      harness.advanceClock(10_000);
      const afterRetry = await harness.engine.flush();
      expect(afterRetry.counts.total).toBe(0);
      expect(attempts).toBe(2);
      expect(sentBodies).toHaveLength(2);
      expect(sentBodies[0]).toBe(sentBodies[1]);
      expect(JSON.parse(sentBodies[1] ?? '{}')).not.toHaveProperty('reuse_existing');
      expect(await harness.driveStagingStore.resolveServerId(created.localFolderId)).toBe(
        'fld_adopted_1',
      );
    } finally {
      await harness.cleanup();
    }
  });
});
