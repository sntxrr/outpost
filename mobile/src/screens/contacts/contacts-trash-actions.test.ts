import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import {
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerContactsReplayRules,
} from '@/queue';
import { openCacheDatabase, openDurableDatabase } from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { resetToastStore, showToast } from '@/surfaces';
import { getToastStoreSnapshot } from '@/surfaces/toast-store';

import { exportContactsVCard } from './contacts-queries';
import {
  executeContactsDelete,
  type ContactDeleteTarget,
  type LiveContactsConnection,
} from './contacts-trash-actions';

function json(body: unknown, status = 200): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
  });
}

async function createOfflineTestQueue(options?: { readonly startEngine?: boolean }) {
  const dir = await mkdtemp(path.join(tmpdir(), 'outpost-contacts-trash-'));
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
  registerContactsReplayRules(registry);

  const queueRequests: { method: string; pathname: string }[] = [];
  let queueHandler: (method: string, pathname: string) => Response = () =>
    new Response(null, { status: 204 });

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
        familyId: 'oaf_test',
        userId: 'usr_1',
        protocolStatus: 'compatible',
        capabilities: [],
      },
      getAccessToken: async () => 'token-1',
      refreshSession: async () => ({
        status: 'ok',
        accessToken: 'token-2',
        accessExpiresAt: '2026-12-21T00:00:00Z',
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
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      queueRequests.push({ method: req.method.toUpperCase(), pathname: url.pathname });
      return queueHandler(req.method.toUpperCase(), url.pathname);
    },
  });

  if (options?.startEngine) {
    await engine.start();
  }

  return {
    engine,
    cacheStore,
    queueRequests,
    setQueueHandler(next: (method: string, pathname: string) => Response) {
      queueHandler = next;
    },
    async cleanup() {
      await engine.stop();
      await cacheStore.close();
      await durableStore.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe('contacts-trash-actions & batch vCard export', () => {
  beforeEach(() => {
    resetToastStore();
  });

  afterEach(() => {
    resetToastStore();
  });

  it('exports multiple contacts as one vCard bundle via POST /api/v1/contacts/export', async () => {
    const calls: { method: string; path: string; body: unknown }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      const text = await req.text();
      calls.push({
        method: req.method.toUpperCase(),
        path: url.pathname,
        body: text ? JSON.parse(text) : undefined,
      });
      return new Response(
        'BEGIN:VCARD\r\nFN:Ada Lovelace\r\nEND:VCARD\r\nBEGIN:VCARD\r\nFN:Alan Turing\r\nEND:VCARD\r\n',
        { status: 200, headers: { 'Content-Type': 'text/vcard' } },
      );
    };
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      auth: { mode: 'bearer', getAccessToken: async () => 'tok' },
      fetch: fakeFetch,
    });

    const vcf = await exportContactsVCard(apiClient, ['cnt_ada', 'cnt_alan']);
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/api/v1/contacts/export',
        body: { contact_ids: ['cnt_ada', 'cnt_alan'] },
      },
    ]);
    expect(vcf).toContain('FN:Ada Lovelace');
    expect(vcf).toContain('FN:Alan Turing');
  });

  it('runs online bulk delete with unified Trash toast and live Undo restore', async () => {
    const requests: { method: string; path: string; body: unknown }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      const raw = req.method === 'GET' ? '' : await req.text();
      requests.push({
        method: req.method.toUpperCase(),
        path: url.pathname,
        body: raw ? JSON.parse(raw) : undefined,
      });
      if (req.method === 'POST' && url.pathname.endsWith('/contacts/bulk')) {
        return json({ count: 2 }, 200);
      }
      if (req.method === 'POST' && url.pathname.endsWith('/restore')) {
        return json({ id: url.pathname.split('/')[4], display_name: 'Restored' }, 200);
      }
      return json({ title: 'Not found' }, 404);
    };
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      auth: { mode: 'bearer', getAccessToken: async () => 'tok' },
      fetch: fakeFetch,
    });

    const queryClient = new QueryClient();
    const committed: string[][] = [];
    const targets: ContactDeleteTarget[] = [
      { id: 'cnt_1', addressBookId: 'ab_1', displayName: 'Ada Lovelace', etag: '"e1"' },
      { id: 'cnt_2', addressBookId: 'ab_1', displayName: 'Alan Turing', etag: '"e2"' },
    ];

    const ok = await executeContactsDelete(targets, {
      getLiveConnection: () => ({ apiClient, isOffline: false }),
      queryClient,
      queueEngine: null,
      toastIdPrefix: 'contacts-test',
      onCommitted: (ids) => committed.push([...ids]),
    });

    expect(ok).toBe(true);
    expect(committed).toEqual([['cnt_1', 'cnt_2']]);

    const toast = getToastStoreSnapshot().toasts[0];
    expect(toast?.message).toBe('Moved 2 contacts to Trash');
    expect(toast?.action?.label).toBe('Undo');

    await toast?.action?.run();
    expect(
      requests.filter((r) => r.method === 'POST' && r.path.endsWith('/restore')).map((r) => r.path),
    ).toEqual(['/api/v1/contacts/trash/cnt_1/restore', '/api/v1/contacts/trash/cnt_2/restore']);
    queryClient.clear();
  });

  it('queues offline delete with · Offline toast, cancels pre-dispatch by ID, and uses live reconnected client when already dispatched', async () => {
    const queue = await createOfflineTestQueue({ startEngine: false });
    const queryClient = new QueryClient();
    try {
      let liveConn: LiveContactsConnection = { apiClient: null, isOffline: true };
      const restoredLocal: string[][] = [];

      // 1) Pre-dispatch cancel-by-ID Undo restores locally with zero network requests.
      const ok1 = await executeContactsDelete(
        [
          {
            id: 'cnt_ada',
            addressBookId: 'ab_personal',
            displayName: 'Ada Lovelace',
            etag: '"etag-ada"',
          },
        ],
        {
          getLiveConnection: () => liveConn,
          queryClient,
          queueEngine: queue.engine,
          toastIdPrefix: 'contacts-offline-1',
          onOfflineUndoCancelled: (ids) => restoredLocal.push([...ids]),
        },
      );
      expect(ok1).toBe(true);
      const toast1 = getToastStoreSnapshot().toasts[0];
      expect(toast1?.message).toBe('Moved "Ada Lovelace" to Trash · Offline');
      expect(queue.engine.getSnapshot().items).toHaveLength(1);

      await toast1?.action?.run();
      expect(queue.engine.getSnapshot().items).toHaveLength(0);
      expect(restoredLocal).toEqual([['cnt_ada']]);
      expect(queue.queueRequests).toHaveLength(0);

      // 2) Delete while offline, then reconnect and drain, then tap Undo -> reads LIVE client & restores on server!
      resetToastStore();
      const ok2 = await executeContactsDelete(
        [
          {
            id: 'cnt_alan',
            addressBookId: 'ab_personal',
            displayName: 'Alan Turing',
            etag: '"etag-alan"',
          },
        ],
        {
          getLiveConnection: () => liveConn,
          queryClient,
          queueEngine: queue.engine,
          toastIdPrefix: 'contacts-offline-2',
        },
      );
      expect(ok2).toBe(true);
      const toast2 = getToastStoreSnapshot().toasts[0];
      expect(toast2?.message).toBe('Moved "Alan Turing" to Trash · Offline');

      // Reconnect: update liveConn and flush queue so the delete completes on server.
      const restorePaths: string[] = [];
      const restoreFetch: typeof fetch = async (input, init) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        const url = new URL(req.url);
        restorePaths.push(`${req.method.toUpperCase()} ${url.pathname}`);
        return json({ id: 'cnt_alan', display_name: 'Alan Turing' }, 200);
      };
      const reconnectedClient = createOutpostClient({
        baseUrl: 'https://outpost.example.test',
        auth: { mode: 'bearer', getAccessToken: async () => 'tok-live' },
        fetch: restoreFetch,
      });
      liveConn = { apiClient: reconnectedClient, isOffline: false };

      await queue.engine.start();
      await queue.engine.flush();
      expect(queue.queueRequests).toEqual([
        { method: 'DELETE', pathname: '/api/v1/contacts/cnt_alan' },
      ]);

      // Tap Undo after delete already completed -> onNeedsServerRestore uses LIVE reconnectedClient!
      await toast2?.action?.run();
      expect(restorePaths).toEqual(['POST /api/v1/contacts/trash/cnt_alan/restore']);
    } finally {
      await queue.cleanup();
      queryClient.clear();
    }
  });

  it('rolls back earlier queued deletes atomically if a mid-batch offline enqueue fails', async () => {
    const queue = await createOfflineTestQueue({ startEngine: false });
    const queryClient = new QueryClient();
    const rolledBack: string[][] = [];
    try {
      const ok = await executeContactsDelete(
        [
          { id: 'cnt_ok', addressBookId: 'ab_1', displayName: 'Good', etag: '"e1"' },
          { id: 'cnt_bad', addressBookId: 'ab_1', displayName: 'Missing ETag', etag: '' },
        ],
        {
          getLiveConnection: () => ({ apiClient: null, isOffline: true }),
          queryClient,
          queueEngine: queue.engine,
          toastIdPrefix: 'contacts-rollback',
          onOfflineUndoCancelled: (ids) => rolledBack.push([...ids]),
        },
      );
      expect(ok).toBe(false);
      expect(queue.engine.getSnapshot().items).toHaveLength(0);
      expect(rolledBack).toEqual([['cnt_ok']]);
      const errorToast = getToastStoreSnapshot().toasts[0];
      expect(errorToast?.tone).toBe('error');
      expect(errorToast?.message).toBe(
        'Could not queue delete offline. Sync contacts and try again.',
      );
      expect(showToast).toBeDefined();
    } finally {
      await queue.cleanup();
      queryClient.clear();
    }
  });

  it('provides Undo for succeeded books when a multi-book bulk delete partially fails', async () => {
    const restorePaths: string[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      if (req.method === 'POST' && url.pathname === '/api/v1/address-books/ab_1/contacts/bulk') {
        return json({ count: 1 }, 200);
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/address-books/ab_2/contacts/bulk') {
        return json({ title: 'Server Error', detail: 'Upstream book unavailable' }, 500);
      }
      if (req.method === 'POST' && url.pathname.endsWith('/restore')) {
        restorePaths.push(url.pathname);
        return json({ id: 'cnt_1', display_name: 'Ada Lovelace' }, 200);
      }
      return json({ title: 'Not found' }, 404);
    };
    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      auth: { mode: 'bearer', getAccessToken: async () => 'tok' },
      fetch: fakeFetch,
    });

    const queryClient = new QueryClient();
    const committed: string[][] = [];
    const ok = await executeContactsDelete(
      [
        { id: 'cnt_1', addressBookId: 'ab_1', displayName: 'Ada Lovelace', etag: '"e1"' },
        { id: 'cnt_2', addressBookId: 'ab_2', displayName: 'Alan Turing', etag: '"e2"' },
      ],
      {
        getLiveConnection: () => ({ apiClient, isOffline: false }),
        queryClient,
        queueEngine: null,
        toastIdPrefix: 'contacts-partial',
        onCommitted: (ids) => committed.push([...ids]),
      },
    );

    expect(ok).toBe(false);
    expect(committed).toEqual([['cnt_1']]);

    const toasts = getToastStoreSnapshot().toasts;
    const undoToast = toasts.find((t) => t.action?.label === 'Undo');
    const errorToast = toasts.find((t) => t.tone === 'error');
    expect(undoToast?.message).toBe('Moved "Ada Lovelace" to Trash');
    expect(undoToast?.detail).toContain('Could not delete 1 other contact');
    expect(errorToast).toBeDefined();

    await undoToast?.action?.run();
    expect(restorePaths).toEqual(['/api/v1/contacts/trash/cnt_1/restore']);
    queryClient.clear();
  });
});
