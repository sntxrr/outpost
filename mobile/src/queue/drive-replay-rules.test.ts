import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { openCacheDatabase, openDurableDatabase } from '../storage';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import {
  DRIVE_PENDING_ACTIONS,
  DRIVE_QUEUE_ERROR_CODES,
  DriveTrashShareWarningRequiredError,
  confirmDriveTrashRevokesShares,
  enqueueDriveItemTrash,
  isHeldDriveTrashShareItem,
  registerDriveReplayRules,
} from './drive-replay-rules';
import { createPendingChangesEngine } from './engine';
import { createPendingChangesRegistry } from './registry';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function createDriveQueueHarness() {
  const dir = await mkdtemp(path.join(tmpdir(), 'outpost-drive-queue-'));
  const driver = createNodeSqliteDriver();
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

  const registry = createPendingChangesRegistry();
  registerDriveReplayRules(registry, { durableStore });

  const requests: { method: string; pathname: string; body: unknown }[] = [];
  let handler: (pathname: string, method: string, body: unknown) => Response | Promise<Response> =
    () => new Response(null, { status: 404 });

  let now = 1_700_000_000_000;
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
        capabilities: [],
      },
      getAccessToken: async () => 'token-drive',
      refreshSession: async () => ({
        status: 'ok',
        accessToken: 'token-drive-2',
        accessExpiresAt: '2026-12-20T10:00:00.000Z',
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
      const raw = request.method === 'GET' ? '' : await request.text();
      const body = raw ? (JSON.parse(raw) as unknown) : undefined;
      requests.push({ method: request.method.toUpperCase(), pathname: url.pathname, body });
      return handler(url.pathname, request.method.toUpperCase(), body);
    },
  });

  await engine.start();

  return {
    engine,
    durableStore,
    requests,
    advanceClock(ms: number) {
      now += ms;
    },
    setFetchHandler(
      next: (pathname: string, method: string, body: unknown) => Response | Promise<Response>,
    ) {
      handler = next;
    },
    async cleanup() {
      engine.stop();
      await cacheStore.close();
      await durableStore.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe('Drive replay rules (offline Trash + cancel-by-ID)', () => {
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

  it('requires explicit confirmation when knownActiveShareCount > 0', async () => {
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

  it('replays impact check + POST /api/v1/drive/trash (204) and handles 404 as already trashed', async () => {
    const harness = await createDriveQueueHarness();
    try {
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/drive/trash/impact' && method === 'POST') {
          return json({ active_share_count: 0, affected_item_count: 0 });
        }
        if (pathname === '/api/v1/drive/trash' && method === 'POST') {
          return new Response(null, { status: 204 });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      await enqueueDriveItemTrash(harness.engine, {
        itemId: 'itm_report',
        name: 'Report.pdf',
        kind: 'file',
      });
      const snapshot = await harness.engine.flush();
      expect(snapshot.counts.total).toBe(0);
      expect(harness.requests).toEqual([
        { method: 'POST', pathname: '/api/v1/drive/trash/impact', body: { item_ids: ['itm_report'] } },
        { method: 'POST', pathname: '/api/v1/drive/trash', body: { item_ids: ['itm_report'] } },
      ]);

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
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/drive/trash/impact' && method === 'POST') {
          return json({ active_share_count: 2, affected_item_count: 1 });
        }
        if (pathname === '/api/v1/drive/trash' && method === 'POST') {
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

  it('persists S3 202 trashJobId and polls /api/v1/jobs/{id} without double-POSTing /drive/trash', async () => {
    const harness = await createDriveQueueHarness();
    try {
      let pollCount = 0;
      harness.setFetchHandler((pathname, method) => {
        if (pathname === '/api/v1/drive/trash/impact' && method === 'POST') {
          return json({ active_share_count: 0, affected_item_count: 0 });
        }
        if (pathname === '/api/v1/drive/trash' && method === 'POST') {
          return json({ job_id: 'job_s3_99' }, 202);
        }
        if (pathname === '/api/v1/jobs/job_s3_99' && method === 'GET') {
          pollCount += 1;
          return json({
            id: 'job_s3_99',
            status: pollCount >= 2 ? 'succeeded' : 'running',
          });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      await enqueueDriveItemTrash(harness.engine, {
        itemId: 'fld_big',
        name: 'Photos',
        kind: 'folder',
      });
      const firstFlush = await harness.engine.flush();
      expect(firstFlush.counts.total).toBe(1);
      harness.advanceClock(2_000);
      const secondFlush = await harness.engine.flush();
      expect(secondFlush.counts.total).toBe(0);
      expect(harness.requests.filter((r) => r.pathname === '/api/v1/drive/trash')).toHaveLength(1);
      expect(pollCount).toBe(2);
    } finally {
      await harness.cleanup();
    }
  });
});
