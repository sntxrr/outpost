import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  openCacheDatabase,
  openDurableDatabase,
  searchContactsOffline,
  upsertContactsFromSummaries,
} from '../storage';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import { isSafeBackgroundReplay } from './background-refresh';
import {
  CONTACTS_PENDING_ACTIONS,
  contactQueueKey,
  enqueueContactDelete,
  registerContactsReplayRules,
} from './contacts-replay-rules';
import { createPendingChangesEngine } from './engine';
import { createPendingChangesRegistry } from './registry';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface RecordedQueueRequest {
  readonly method: string;
  readonly pathname: string;
  readonly search: string;
  readonly ifMatch: string | null;
}

async function createContactsQueueHarness(options?: { readonly startEngine?: boolean }) {
  const dir = await mkdtemp(path.join(tmpdir(), 'outpost-contacts-queue-'));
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

  const requests: RecordedQueueRequest[] = [];
  let handler: (req: RecordedQueueRequest) => Response | Promise<Response> = () =>
    new Response(null, { status: 404 });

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
        familyId: 'oaf_contacts_test',
        userId: 'usr_1',
        protocolStatus: 'compatible',
        capabilities: [],
      },
      getAccessToken: async () => 'token-contacts',
      refreshSession: async () => ({
        status: 'ok',
        accessToken: 'token-contacts-2',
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
      const recorded: RecordedQueueRequest = {
        method: request.method.toUpperCase(),
        pathname: url.pathname,
        search: url.search,
        ifMatch: request.headers.get('if-match'),
      };
      requests.push(recorded);
      return handler(recorded);
    },
  });

  if (options?.startEngine !== false) {
    await engine.start();
  }

  return {
    engine,
    durableStore,
    cacheStore,
    requests,
    setFetchHandler(next: (req: RecordedQueueRequest) => Response | Promise<Response>) {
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

describe('Contacts replay rules (offline delete + cancel-by-ID)', () => {
  it('enqueues contacts.contact.delete and cancels cleanly by ID before dispatch with zero network calls', async () => {
    const harness = await createContactsQueueHarness({ startEngine: false });
    try {
      const record = await enqueueContactDelete(harness.engine, {
        contactId: 'cnt_ada',
        addressBookId: 'ab_personal',
        displayName: 'Ada Lovelace',
        ifMatch: '"etag-ada-1"',
      });

      expect(record.action).toBe(CONTACTS_PENDING_ACTIONS.CONTACT_DELETE);
      expect(record.entityType).toBe('contact');
      expect(record.entityId).toBe('cnt_ada');
      expect(record.itemKey).toBe(contactQueueKey('cnt_ada'));
      expect(record.ifMatch).toBe('"etag-ada-1"');
      expect(isSafeBackgroundReplay(record)).toBe(true);

      const cancelled = await harness.engine.cancelItem(record.id);
      expect(cancelled).toMatchObject({ status: 'cancelled', id: record.id });
      expect(harness.requests).toHaveLength(0);
      expect(harness.engine.getSnapshot().items).toHaveLength(0);
    } finally {
      await harness.cleanup();
    }
  });

  it('replays DELETE /api/v1/contacts/{id} with If-Match and following_tasks_action, and evicts search cache on success', async () => {
    const harness = await createContactsQueueHarness({ startEngine: false });
    try {
      await upsertContactsFromSummaries(harness.cacheStore, [
        {
          id: 'cnt_ada',
          address_book_id: 'ab_personal',
          display_name: 'Ada Lovelace',
          first_name: 'Ada',
          last_name: 'Lovelace',
          organization: 'Analytical Engine',
          email: 'ada@example.com',
          phone: '+1-555-0101',
          etag: '"etag-ada-1"',
        },
      ]);
      const before = await searchContactsOffline(harness.cacheStore, 'Ada');
      expect(before.some((hit) => hit.contactId === 'cnt_ada')).toBe(true);

      harness.setFetchHandler((req) => {
        if (req.method === 'DELETE' && req.pathname === '/api/v1/contacts/cnt_ada') {
          return new Response(null, { status: 204 });
        }
        return json({ title: 'Unexpected' }, 500);
      });

      await enqueueContactDelete(harness.engine, {
        contactId: 'cnt_ada',
        addressBookId: 'ab_personal',
        displayName: 'Ada Lovelace',
        ifMatch: '"etag-ada-1"',
        followingTasksAction: 'keep',
      });

      await harness.engine.start();
      const snap = await harness.engine.flush();
      expect(snap.items).toHaveLength(0);
      expect(harness.requests).toEqual([
        {
          method: 'DELETE',
          pathname: '/api/v1/contacts/cnt_ada',
          search: '?following_tasks_action=keep',
          ifMatch: '"etag-ada-1"',
        },
      ]);

      const after = await searchContactsOffline(harness.cacheStore, 'Ada');
      expect(after.some((hit) => hit.contactId === 'cnt_ada')).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  it('completes quietly on 404/410 and marks conflict on 412/428 precondition mismatch', async () => {
    const harness = await createContactsQueueHarness({ startEngine: false });
    try {
      harness.setFetchHandler((req) => {
        if (req.pathname === '/api/v1/contacts/cnt_gone') {
          return json({ title: 'Not found' }, 404);
        }
        if (req.pathname === '/api/v1/contacts/cnt_stale') {
          return json(
            {
              title: 'Precondition Failed',
              detail: 'Contact changed elsewhere.',
              current_etag: '"etag-v2"',
            },
            412,
          );
        }
        if (req.pathname === '/api/v1/contacts/cnt_missing_etag') {
          return json({ title: 'Precondition Required' }, 428);
        }
        return json({ title: 'Unexpected' }, 500);
      });

      await enqueueContactDelete(harness.engine, {
        contactId: 'cnt_gone',
        addressBookId: 'ab_personal',
        displayName: 'Gone Contact',
        ifMatch: '"etag-gone"',
      });
      await enqueueContactDelete(harness.engine, {
        contactId: 'cnt_stale',
        addressBookId: 'ab_personal',
        displayName: 'Stale Contact',
        ifMatch: '"etag-v1"',
      });
      await enqueueContactDelete(harness.engine, {
        contactId: 'cnt_missing_etag',
        addressBookId: 'ab_personal',
        displayName: 'Missing ETag Contact',
        ifMatch: '"etag-old"',
      });

      await harness.engine.start();
      const snap = await harness.engine.flush();
      expect(snap.items.map((item) => ({ id: item.entityId, status: item.status }))).toEqual([
        { id: 'cnt_stale', status: 'conflict' },
        { id: 'cnt_missing_etag', status: 'conflict' },
      ]);
    } finally {
      await harness.cleanup();
    }
  });
});
