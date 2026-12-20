import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { requireData, type components } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import type { ForegroundAppState, ForegroundLifecycleSource } from '../../src/core/contracts';
import {
  listRecentOpenedItems,
  listRecentSearches,
  openMobileStorage,
  recordRecentOpenedItem,
  recordRecentSearch,
  searchCalendarOffline,
  searchContactsOffline,
  searchMailOffline,
  searchOfflineUnified,
  searchTasksOffline,
  upsertCalendarEventsFromDocuments,
  upsertCalendarSearchItems,
  upsertContactFromDetail,
  upsertContactSearchItems,
  upsertContactsFromSummaries,
  upsertMailMessagesFromSummaries,
  upsertMailSearchItems,
  upsertTaskSearchItems,
  upsertTasksFromResources,
} from '../../src/storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../../src/storage/node-sqlite-adapter';
import {
  connectMobileSseStream,
  createMobileSyncEngine,
  createSearchIndexInvalidationRegistry,
  runDeltaCatchUp,
  type MobileSyncEngine,
  type SyncAuthSession,
  type SyncEngineSnapshot,
} from '../../src/sync';
import {
  connectFakeMailAccount,
  createTempMobileStorageRoots,
  startTestOutpostServer,
  type TestMobileSession,
  type TestOutpostServer,
} from './harness';

function createSignedInAuthSession(
  instanceUrl: string,
  session: TestMobileSession,
): SyncAuthSession {
  return {
    state: {
      status: 'signed_in',
      instanceUrl,
      familyId: session.familyId,
      userId: session.userId,
      protocolStatus: 'compatible',
      capabilities: [],
    },
    getAccessToken: async () => session.accessToken,
    refreshSession: async () => ({
      status: 'ok',
      accessToken: session.accessToken,
      accessExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
    signOut: async () => undefined,
  };
}

function createFakeForegroundSource(initial: ForegroundAppState = 'foreground'): {
  readonly source: ForegroundLifecycleSource;
  emit(next: ForegroundAppState): void;
} {
  let state: ForegroundAppState = initial;
  const listeners = new Set<(next: ForegroundAppState) => void>();
  return {
    source: {
      getState: () => state,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    emit(next: ForegroundAppState) {
      state = next;
      for (const listener of [...listeners]) {
        listener(next);
      }
    },
  };
}

function waitForSnapshot(
  engine: MobileSyncEngine,
  predicate: (snapshot: SyncEngineSnapshot) => boolean,
  timeoutMs = 15_000,
): Promise<SyncEngineSnapshot> {
  const current = engine.getSnapshot();
  if (predicate(current)) {
    return Promise.resolve(current);
  }
  return new Promise<SyncEngineSnapshot>((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(
        new Error(
          `Timed out waiting for sync snapshot after ${timeoutMs}ms; last=${JSON.stringify(engine.getSnapshot())}`,
        ),
      );
    }, timeoutMs);

    const unsubscribe = engine.subscribe((next) => {
      if (predicate(next)) {
        clearTimeout(timer);
        unsubscribe();
        resolve(next);
      }
    });
  });
}

/**
 * Triggers IMAP sync on `accountId` and waits event-driven over the live Mail
 * SSE stream until at least `expectedCount` messages exist across the account's
 * Inbox and Trash folders (zero sleeps or polling timers).
 */
async function syncAndWaitForMessages(
  server: TestOutpostServer,
  session: TestMobileSession,
  accountId: string,
  expectedCount: number,
  options: { readonly signal?: AbortSignal } = {},
): Promise<components['schemas']['MailMessageSummary'][]> {
  const streamAbort = new AbortController();
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, streamAbort.signal])
    : streamAbort.signal;

  let settled = false;
  let checking = false;
  let recheckQueued = false;
  let resolveMessages!: (messages: components['schemas']['MailMessageSummary'][]) => void;
  let rejectMessages!: (error: unknown) => void;
  const donePromise = new Promise<components['schemas']['MailMessageSummary'][]>(
    (resolve, reject) => {
      resolveMessages = resolve;
      rejectMessages = reject;
    },
  );

  const finish = (messages: components['schemas']['MailMessageSummary'][]) => {
    if (settled) {
      return;
    }
    settled = true;
    streamAbort.abort();
    resolveMessages(messages);
  };

  const fail = (error: unknown) => {
    if (settled) {
      return;
    }
    settled = true;
    streamAbort.abort();
    rejectMessages(error);
  };

  const checkMessages = () => {
    if (settled) {
      return;
    }
    if (checking) {
      recheckQueued = true;
      return;
    }
    checking = true;
    void (async () => {
      try {
        for (;;) {
          recheckQueued = false;
          if (settled) {
            return;
          }
          const foldersRes = await session.apiClient.GET('/api/v1/mail/folders', {
            params: { query: { account_id: accountId } },
          });
          if (foldersRes.response.status !== 200 || !foldersRes.data) {
            fail(
              new Error(
                `GET /api/v1/mail/folders failed (${foldersRes.response.status}): ${JSON.stringify(foldersRes.error)}`,
              ),
            );
            return;
          }
          const folders = foldersRes.data.items ?? [];
          const collected: components['schemas']['MailMessageSummary'][] = [];
          for (const folder of folders) {
            const res = await session.apiClient.GET('/api/v1/mail/messages', {
              params: {
                query: {
                  account_id: accountId,
                  folder_id: folder.id,
                  limit: 50,
                },
              },
            });
            if (res.response.status !== 200 || !res.data) {
              fail(
                new Error(
                  `GET /api/v1/mail/messages failed (${res.response.status}): ${JSON.stringify(res.error)}`,
                ),
              );
              return;
            }
            collected.push(...(res.data.items ?? []));
          }
          if (collected.length >= expectedCount) {
            finish(collected);
            return;
          }
          if (!recheckQueued) {
            return;
          }
        }
      } catch (error) {
        fail(error);
      } finally {
        checking = false;
      }
    })();
  };

  const streamPromise = connectMobileSseStream({
    instanceUrl: server.baseUrl,
    accessToken: session.accessToken,
    signal: combinedSignal,
    pillars: ['mail'],
    onOpen() {
      void session.apiClient
        .POST('/api/v1/mail/accounts/{id}/sync', {
          params: { path: { id: accountId } },
        })
        .then(() => {
          checkMessages();
        }, fail);
    },
    onEvent() {
      checkMessages();
    },
  }).then(
    (outcome) => {
      if (!settled) {
        fail(
          new Error(
            `Mail SSE ended before ${expectedCount} messages synced (${outcome.kind}):\n${server.logs()}`,
          ),
        );
      }
    },
    (error) => {
      fail(error);
    },
  );

  try {
    return await donePromise;
  } finally {
    streamAbort.abort();
    await streamPromise;
  }
}

describe('Wave 1 offline FTS5 search index & recent activity against live TLS Outpost', () => {
  it('matches diacritic-folded Email & Contacts queries and evicts stale rows cleanly on live SSE & delta catch-up deletes and moves', async (t) => {
    const server = await startTestOutpostServer({
      fakeMail: true,
      signal: t.signal,
    });
    const device = await createTempMobileStorageRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const queryClient = new QueryClient();

    t.after(async () => {
      queryClient.clear();
      await server.stop();
      await device.cleanup();
    });

    assert.ok(server.fakeMail, 'expected fakeMail server to be started');
    const fakeMail = server.fakeMail;

    const session = await server.bootstrapMobileSession({
      email: 'search@example.test',
      username: 'searchuser',
    });
    const authStore = createSignedInAuthSession(server.baseUrl, session);
    const scope = { instanceUrl: server.baseUrl, userId: session.userId };

    // 1. Deliver three messages into outpost-fakemail and sync them into live Outpost.
    await fakeMail.deliverMessage({
      from: '=?UTF-8?B?UmVuw6llIE3DvGxsZXI=?= <renee@studio-nord.example>',
      subject: '=?UTF-8?B?Q2Fmw6kgcsOpc3Vtw6kgcmV2aWV3?=',
      body: 'Quarterly design review notes.',
      date: '2026-12-19T09:00:00Z',
    });
    await fakeMail.deliverMessage({
      from: 'Finance Desk <finance@studio-nord.example>',
      subject: '=?UTF-8?B?Q2Fmw6kgYnVkZ2V0IG1vdmUgdGVzdA==?=',
      body: 'This message will be moved to Trash.',
      date: '2026-12-19T10:00:00Z',
    });
    await fakeMail.deliverMessage({
      mailbox: 'Trash',
      from: 'Legal Desk <legal@studio-nord.example>',
      subject: '=?UTF-8?B?Q2Fmw6kgZGVsZXRlIHRvbWJzdG9uZQ==?=',
      body: 'This message sits in Trash and will be permanently deleted.',
      date: '2026-12-19T11:00:00Z',
    });

    const account = await connectFakeMailAccount(session, fakeMail, { name: 'Studio Mail' });
    const syncedMessages = await syncAndWaitForMessages(server, session, account.id, 3, {
      signal: t.signal,
    });
    assert.equal(syncedMessages.length, 3);

    const msgStay = syncedMessages.find((m) => m.subject.includes('review'));
    const msgMove = syncedMessages.find((m) => m.subject.includes('move'));
    const msgDelete = syncedMessages.find((m) => m.subject.includes('tombstone'));
    assert.ok(msgStay, `Expected stay message in ${JSON.stringify(syncedMessages.map((m) => m.subject))}`);
    assert.ok(msgMove, 'Expected move message');
    assert.ok(msgDelete, 'Expected delete message');

    // 2. Create two real Address Books and three Contacts with diacritics, orgs, emails, phones.
    const workBook = requireData(
      await session.apiClient.POST('/api/v1/address-books', {
        params: { header: { 'Idempotency-Key': randomUUID() } },
        body: { name: 'Work Directory' },
      }),
    );
    const archiveBook = requireData(
      await session.apiClient.POST('/api/v1/address-books', {
        params: { header: { 'Idempotency-Key': randomUUID() } },
        body: { name: 'Archive Directory' },
      }),
    );

    const contactStay = requireData(
      await session.apiClient.POST('/api/v1/address-books/{id}/contacts', {
        params: { path: { id: workBook.id }, header: { 'Idempotency-Key': randomUUID() } },
        body: {
          first_name: 'José',
          last_name: 'Álvarez',
          organization: 'Fjord & Co.',
          details: [
            { kind: 'EMAIL', label: 'WORK', line: -1, value: 'jose@fjord.example' },
            { kind: 'EMAIL', label: 'HOME', line: -1, value: 'jalvarez@alt-nord.example' },
            { kind: 'TEL', label: 'CELL', line: -1, value: '+1 (415) 555-0192' },
          ],
        },
      }),
    );
    const contactMove = requireData(
      await session.apiClient.POST('/api/v1/address-books/{id}/contacts', {
        params: { path: { id: workBook.id }, header: { 'Idempotency-Key': randomUUID() } },
        body: {
          first_name: 'Chloé',
          last_name: 'Bernard',
          organization: 'Fjord Studio',
          details: [
            { kind: 'EMAIL', label: 'WORK', line: -1, value: 'chloe@fjord.example' },
            { kind: 'TEL', label: 'WORK', line: -1, value: '+33 1 42 68 53 00' },
          ],
        },
      }),
    );
    const contactDelete = requireData(
      await session.apiClient.POST('/api/v1/address-books/{id}/contacts', {
        params: { path: { id: workBook.id }, header: { 'Idempotency-Key': randomUUID() } },
        body: {
          first_name: 'Søren',
          last_name: 'Lindqvist',
          organization: 'Fjord Labs',
          details: [{ kind: 'EMAIL', label: 'WORK', line: -1, value: 'soren@fjord.example' }],
        },
      }),
    );

    // Fetch list summaries from the real cross-book /api/v1/contacts endpoint and detail for contactStay.
    const contactsPage = requireData(
      await session.apiClient.GET('/api/v1/contacts', {
        params: { query: { limit: 50 } },
      }),
    );
    const contactStayDetail = requireData(
      await session.apiClient.GET('/api/v1/contacts/{id}', {
        params: { path: { id: contactStay.id } },
      }),
    );

    const storage = await openMobileStorage({ roots: device.roots, scope, driver, filesystem });
    const lifecycle = createFakeForegroundSource('foreground');
    const engine = createMobileSyncEngine({
      instanceUrl: server.baseUrl,
      cacheStore: storage.cache,
      onRebuildCache: () => storage.rebuildCache(),
      queryClient,
      authSession: authStore,
      foregroundLifecycle: lifecycle.source,
    });

    try {
      // 3. Hydrate cache.db FTS5 tables from real server responses.
      await upsertMailMessagesFromSummaries(storage.cache, syncedMessages);
      await upsertContactsFromSummaries(storage.cache, contactsPage.items ?? []);
      await upsertContactFromDetail(storage.cache, contactStayDetail);

      await recordRecentOpenedItem(storage.cache, {
        pillar: 'mail',
        itemId: msgDelete.id,
        title: msgDelete.subject,
      });
      await recordRecentOpenedItem(storage.cache, {
        pillar: 'contacts',
        itemId: contactDelete.id,
        title: 'Søren Lindqvist',
      });
      await recordRecentOpenedItem(storage.cache, {
        pillar: 'mail',
        itemId: msgStay.id,
        title: msgStay.subject,
      });

      // 4. Verify diacritic-folded offline FTS5 search matches cached Email and Contacts.
      const cafeMailHits = await searchMailOffline(storage.cache, 'cafe resume');
      assert.deepEqual(
        cafeMailHits.map((h) => h.messageId),
        [msgStay.id],
      );
      const senderMailHits = await searchMailOffline(storage.cache, 'renee muller');
      assert.deepEqual(
        senderMailHits.map((h) => h.messageId),
        [msgStay.id],
      );
      assert.equal((await searchMailOffline(storage.cache, 'cafe')).length, 3);

      assert.deepEqual(
        (await searchContactsOffline(storage.cache, 'jose alvarez')).map((c) => c.contactId),
        [contactStay.id],
      );
      assert.deepEqual(
        (await searchContactsOffline(storage.cache, 'alt-nord')).map((c) => c.contactId),
        [contactStay.id],
      );
      assert.deepEqual(
        (await searchContactsOffline(storage.cache, '4155550192')).map((c) => c.contactId),
        [contactStay.id],
      );
      assert.deepEqual(
        (await searchContactsOffline(storage.cache, 'chloe')).map((c) => c.contactId),
        [contactMove.id],
      );
      const unifiedBefore = await searchOfflineUnified(storage.cache, 'fjord');
      assert.equal(unifiedBefore.contacts.length, 3);

      // 5. Start live sync engine (catch-up -> SSE connected).
      engine.start();
      await waitForSnapshot(engine, (s) => s.sseState === 'connected');

      // 6. Execute live moves and permanent deletes on the real server:
      //    - Move msgMove from Inbox to Trash (parent_id changes)
      //    - Permanently delete msgDelete from Trash (delete tombstone)
      //    - Move contactMove to archiveBook (parent_id changes)
      //    - Delete contactDelete (delete tombstone)
      requireData(
        await session.apiClient.POST('/api/v1/mail/messages/actions', {
          body: {
            action: 'trash',
            message_ids: [msgMove.id],
          },
        }),
      );
      requireData(
        await session.apiClient.POST('/api/v1/mail/messages/actions', {
          body: {
            action: 'delete',
            message_ids: [msgDelete.id],
          },
        }),
      );
      requireData(
        await session.apiClient.POST('/api/v1/address-books/{id}/contacts/bulk', {
          params: { path: { id: workBook.id } },
          body: {
            action: 'move',
            destination_book_id: archiveBook.id,
            contacts: [{ id: contactMove.id, if_match: contactMove.etag }],
          },
        }),
      );
      const deleteContactRes = await session.apiClient.DELETE('/api/v1/contacts/{id}', {
        params: {
          path: { id: contactDelete.id },
          header: { 'If-Match': contactDelete.etag },
        },
      });
      assert.equal(deleteContactRes.response.status, 204);

      const syncSnapshot = requireData(
        await session.apiClient.GET('/api/v1/sync/changes', {
          params: { query: { since: 0 } },
        }),
      );
      const targetSeq = BigInt(syncSnapshot.latest_seq);

      await waitForSnapshot(
        engine,
        (s) => s.cursor !== null && BigInt(s.cursor) >= targetSeq,
      );

      // 7. Offline search must NEVER return deleted or moved items.
      const mailAfterLive = await searchMailOffline(storage.cache, 'cafe');
      assert.deepEqual(
        mailAfterLive.map((h) => h.messageId),
        [msgStay.id],
      );

      const contactsAfterLive = await searchContactsOffline(storage.cache, 'fjord');
      assert.deepEqual(
        contactsAfterLive.map((c) => c.contactId),
        [contactStay.id],
      );
      assert.deepEqual(await searchContactsOffline(storage.cache, 'chloe'), []);
      assert.deepEqual(await searchContactsOffline(storage.cache, 'soren'), []);

      // Deleted items were also removed from recently opened items.
      const remainingRecents = await listRecentOpenedItems(storage.cache);
      assert.deepEqual(
        remainingRecents.map((r) => r.itemId),
        [msgStay.id],
      );

      // 8. Also verify /api/v1/sync/changes delta catch-up evicts stale rows when SSE is stopped.
      engine.stop();
      const movedContactFresh = requireData(
        await session.apiClient.GET('/api/v1/contacts/{id}', {
          params: { path: { id: contactMove.id } },
        }),
      );
      await upsertContactFromDetail(storage.cache, movedContactFresh);
      assert.deepEqual(
        (await searchContactsOffline(storage.cache, 'chloe')).map((c) => c.contactId),
        [contactMove.id],
      );

      const deleteMovedRes = await session.apiClient.DELETE('/api/v1/contacts/{id}', {
        params: {
          path: { id: movedContactFresh.id },
          header: { 'If-Match': movedContactFresh.etag },
        },
      });
      assert.equal(deleteMovedRes.response.status, 204);

      const catchUp = await runDeltaCatchUp({
        instanceUrl: server.baseUrl,
        cacheStore: storage.cache,
        queryClient,
        authSession: authStore,
      });
      assert.equal(catchUp.status, 'caught_up');
      assert.deepEqual(await searchContactsOffline(storage.cache, 'chloe'), []);
    } finally {
      engine.stop();
      await storage.close();
    }
  });

  it('recreates FTS5 tables on live 410 cache-only rebuild without touching durable.db and wipes recent activity on Clear cache and sign-out', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const queryClient = new QueryClient();

    t.after(async () => {
      queryClient.clear();
      await server.stop();
      await device.cleanup();
    });

    const session = await server.bootstrapMobileSession({
      email: 'rebuild410@example.test',
      username: 'rebuild410',
    });
    const authStore = createSignedInAuthSession(server.baseUrl, session);
    const scope = { instanceUrl: server.baseUrl, userId: session.userId };

    // Produce a real workspace change so the server has a non-zero sync horizon.
    requireData(
      await session.apiClient.PATCH('/api/v1/me/preferences', {
        body: { badge_mode: 'dot' },
      }),
    );
    const baseline = requireData(
      await session.apiClient.GET('/api/v1/sync/changes', {
        params: { query: { since: 0 } },
      }),
    );
    const prunedHorizon = baseline.latest_seq + 10;

    const storage = await openMobileStorage({ roots: device.roots, scope, driver, filesystem });
    try {
      // Seed durable.db (must survive 410 rebuild & clearCache) and cache.db FTS5 + recent activity.
      await storage.durable.enqueuePendingChange({
        id: 'chg_410_fts_durable_keep',
        itemKey: 'mail:draft_410',
        entityType: 'mail_draft',
        entityId: 'draft_410',
        action: 'mail.send',
        payload: { subject: 'Queued offline mail' },
        idempotencyKey: 'idem-410-fts',
      });

      await storage.cache.setSyncCursor('1');
      await upsertMailSearchItems(storage.cache, [
        {
          messageId: 'msg_before_410',
          threadId: 'thr_before_410',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Pre-rebuild café subject',
          senderName: 'Renée',
          senderAddress: 'renee@example.test',
          date: '2026-12-19T08:00:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
      ]);
      await upsertContactSearchItems(storage.cache, [
        {
          contactId: 'cnt_before_410',
          addressBookId: 'ab_1',
          displayName: 'José Before Rebuild',
          emails: ['jose@example.test'],
        },
      ]);
      await upsertCalendarSearchItems(storage.cache, [
        {
          eventId: 'evt_before_410',
          calendarId: 'cal_1',
          calendarName: 'Work',
          summary: 'Pre-rebuild café standup',
          start: '2026-12-20T14:00:00Z',
          end: '2026-12-20T14:30:00Z',
        },
      ]);
      await upsertTaskSearchItems(storage.cache, [
        {
          taskId: 'tsk_before_410',
          taskNumber: 1,
          ref: 'T-01',
          columnId: 'col_inbox',
          title: 'Pre-rebuild résumé checklist',
          priority: 'high',
        },
      ]);
      await recordRecentSearch(storage.cache, { query: 'pre-rebuild cafe' });
      await recordRecentOpenedItem(storage.cache, {
        pillar: 'mail',
        itemId: 'msg_before_410',
        title: 'Pre-rebuild café subject',
      });

      // Advance pruned_before_seq on the real server DB so /api/v1/sync/changes returns HTTP 410.
      const serverDb = new DatabaseSync(path.join(server.dataDir, 'outpost.db'));
      try {
        const wsRow = serverDb.prepare('SELECT id FROM workspaces LIMIT 1').get() as {
          id: string;
        };
        assert.ok(wsRow?.id);
        serverDb
          .prepare(
            `INSERT INTO workspace_sync_state (workspace_id, pruned_before_seq)
             VALUES (?, ?)
             ON CONFLICT(workspace_id) DO UPDATE SET pruned_before_seq = excluded.pruned_before_seq`,
          )
          .run(wsRow.id, prunedHorizon);
      } finally {
        serverDb.close();
      }

      const catchUpResult = await runDeltaCatchUp({
        instanceUrl: server.baseUrl,
        cacheStore: storage.cache,
        onRebuildCache: () => storage.rebuildCache(),
        queryClient,
        authSession: authStore,
      });
      assert.equal(catchUpResult.status, 'rebuilt');
      assert.equal(catchUpResult.reason, 'cursor_expired');

      // Durable DB survived completely untouched; old cache rows and recent activity were cleared.
      assert.equal(
        (await storage.durable.getPendingChangeById('chg_410_fts_durable_keep'))?.id,
        'chg_410_fts_durable_keep',
      );
      assert.deepEqual(await searchMailOffline(storage.cache, 'cafe'), []);
      assert.deepEqual(await searchContactsOffline(storage.cache, 'jose'), []);
      assert.deepEqual(await searchCalendarOffline(storage.cache, 'cafe'), []);
      assert.deepEqual(await searchTasksOffline(storage.cache, 'resume', { today: '2026-12-20' }), []);
      assert.deepEqual(await listRecentSearches(storage.cache), []);
      assert.deepEqual(await listRecentOpenedItems(storage.cache), []);

      // Recreated FTS5 tables work immediately for fresh indexing and diacritic-folded queries.
      await upsertMailSearchItems(storage.cache, [
        {
          messageId: 'msg_after_410',
          threadId: 'thr_after_410',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Post-rebuild résumé ready',
          senderName: 'Élodie',
          senderAddress: 'elodie@example.test',
          date: '2026-12-19T12:00:00.000Z',
          isRead: false,
          isStarred: true,
          hasAttachments: false,
        },
      ]);
      await upsertCalendarSearchItems(storage.cache, [
        {
          eventId: 'evt_after_410',
          calendarId: 'cal_1',
          calendarName: 'Work',
          summary: 'Post-rebuild Zürich review',
          start: '2026-12-21T10:00:00Z',
          end: '2026-12-21T11:00:00Z',
        },
      ]);
      await upsertTaskSearchItems(storage.cache, [
        {
          taskId: 'tsk_after_410',
          taskNumber: 2,
          ref: 'T-02',
          columnId: 'col_inbox',
          title: 'Post-rebuild café inventory',
          priority: 'high',
        },
      ]);
      assert.deepEqual(
        (await searchMailOffline(storage.cache, 'resume elodie')).map((h) => h.messageId),
        ['msg_after_410'],
      );
      assert.deepEqual(
        (await searchCalendarOffline(storage.cache, 'zurich')).map((h) => h.eventId),
        ['evt_after_410'],
      );
      assert.deepEqual(
        (await searchTasksOffline(storage.cache, 'cafe', { today: '2026-12-20' })).map(
          (h) => h.taskId,
        ),
        ['tsk_after_410'],
      );

      // Clear cache wipes recent searches & items while preserving durable.db.
      await recordRecentSearch(storage.cache, { query: 'clear cache check' });
      await recordRecentOpenedItem(storage.cache, {
        pillar: 'mail',
        itemId: 'msg_after_410',
        title: 'Post-rebuild résumé ready',
      });
      await storage.clearCache();
      assert.deepEqual(await listRecentSearches(storage.cache), []);
      assert.deepEqual(await listRecentOpenedItems(storage.cache), []);
      assert.deepEqual(await searchMailOffline(storage.cache, 'resume'), []);
      assert.equal(
        (await storage.durable.getPendingChangeById('chg_410_fts_durable_keep'))?.id,
        'chg_410_fts_durable_keep',
      );

      // Sign-out wipe (`wipeScope()`) wipes recent searches, recent items, FTS5, and durable.db.
      await recordRecentSearch(storage.cache, { query: 'signout wipe check' });
      await recordRecentOpenedItem(storage.cache, {
        pillar: 'contacts',
        itemId: 'cnt_signout',
        title: 'Signout Contact',
      });
      await storage.wipeScope();
    } finally {
      await storage.close();
    }

    const reopened = await openMobileStorage({ roots: device.roots, scope, driver, filesystem });
    try {
      assert.deepEqual(await listRecentSearches(reopened.cache), []);
      assert.deepEqual(await listRecentOpenedItems(reopened.cache), []);
      assert.equal(await reopened.durable.getPendingChangeById('chg_410_fts_durable_keep'), null);
    } finally {
      await reopened.close();
    }
  });

  it('indexes real Calendar events (with repeating expansion) and Tasks in cache.db v3 and reconciles tombstones, moves, and archives over live TLS', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const queryClient = new QueryClient();

    t.after(async () => {
      queryClient.clear();
      await server.stop();
      await device.cleanup();
    });

    const session = await server.bootstrapMobileSession({
      email: 'caltasks@example.test',
      username: 'caltasks',
    });
    const authStore = createSignedInAuthSession(server.baseUrl, session);
    const scope = { instanceUrl: server.baseUrl, userId: session.userId };

    // 1. Create two real Calendars and three real Calendar events (repeating stay, move, delete).
    const workCal = requireData(
      await session.apiClient.POST('/api/v1/calendars', {
        params: { header: { 'Idempotency-Key': randomUUID() } },
        body: { name: 'Studio Work' },
      }),
    );
    const archiveCal = requireData(
      await session.apiClient.POST('/api/v1/calendars', {
        params: { header: { 'Idempotency-Key': randomUUID() } },
        body: { name: 'Studio Archive' },
      }),
    );

    const evtRepeatStay = requireData(
      await session.apiClient.POST('/api/v1/calendar/events', {
        params: { header: { 'Idempotency-Key': randomUUID() } },
        body: {
          calendar_id: workCal.id,
          summary: 'Café Architecture Standup',
          location: 'Zürich HQ',
          description: 'Bi-weekly architecture sync.',
          start: '2026-12-07T09:00:00',
          end: '2026-12-07T09:30:00',
          timezone: 'America/New_York',
          recurrence: {
            frequency: 'weekly',
            interval: 2,
            weekdays: ['MO'],
          },
        },
      }),
    );
    const evtMove = requireData(
      await session.apiClient.POST('/api/v1/calendar/events', {
        params: { header: { 'Idempotency-Key': randomUUID() } },
        body: {
          calendar_id: workCal.id,
          summary: 'Café Quarterly Offsite',
          location: 'Geneva',
          start: '2026-12-22',
          end: '2026-12-23',
        },
      }),
    );
    const evtDelete = requireData(
      await session.apiClient.POST('/api/v1/calendar/events', {
        params: { header: { 'Idempotency-Key': randomUUID() } },
        body: {
          calendar_id: workCal.id,
          summary: 'Café Cancelled Demo',
          start: '2026-12-23T14:00:00',
          end: '2026-12-23T15:00:00',
          timezone: 'UTC',
        },
      }),
    );

    // 2. Discover Tasks Stages (Columns) and create real Tasks exercising filters & lifecycle.
    const columnsPage = requireData(await session.apiClient.GET('/api/v1/tasks/columns'));
    const columns = columnsPage.items ?? [];
    const inboxCol = columns.find((c) => c.role === 'inbox') ?? columns[0];
    const doneCol = columns.find((c) => c.role === 'done');
    assert.ok(inboxCol, 'Expected Inbox column');
    assert.ok(doneCol, 'Expected Done column');

    const taskStay = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        params: { header: { 'Idempotency-Key': randomUUID() } },
        body: {
          column_id: inboxCol.id,
          title: 'Finalize résumé for café launch',
          description: 'Needs sign-off from leadership.',
          priority: 'high',
          due_date: '2026-12-20',
          tags: ['work/launch'],
          waiting_on: [{ kind: 'text', label: 'Renée approval' }],
          recurrence: { frequency: 'weekly', interval: 1 },
        },
      }),
    );
    const taskArchive = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        params: { header: { 'Idempotency-Key': randomUUID() } },
        body: {
          column_id: inboxCol.id,
          title: 'Archive café signage invoice',
          priority: 'low',
          due_date: '2026-12-18',
          tags: ['finance'],
        },
      }),
    );
    const taskTrash = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        params: { header: { 'Idempotency-Key': randomUUID() } },
        body: {
          column_id: inboxCol.id,
          title: 'Discard café placeholder notes',
          priority: 'none',
        },
      }),
    );

    const storage = await openMobileStorage({ roots: device.roots, scope, driver, filesystem });
    const lifecycle = createFakeForegroundSource('foreground');
    const engine = createMobileSyncEngine({
      instanceUrl: server.baseUrl,
      cacheStore: storage.cache,
      onRebuildCache: () => storage.rebuildCache(),
      queryClient,
      authSession: authStore,
      foregroundLifecycle: lifecycle.source,
      invalidationRegistry: createSearchIndexInvalidationRegistry(storage.cache),
    });

    try {
      // 3. Hydrate Calendar & Tasks FTS5 tables from real server responses.
      await upsertCalendarEventsFromDocuments(
        storage.cache,
        [evtRepeatStay, evtMove, evtDelete],
        {
          calendarNameById: {
            [workCal.id]: workCal.name,
            [archiveCal.id]: archiveCal.name,
          },
        },
      );
      await upsertTasksFromResources(
        storage.cache,
        [taskStay, taskArchive, taskTrash],
        {
          columnMetaById: Object.fromEntries(
            columns.map((col) => [col.id, { name: col.name, role: col.role }]),
          ),
        },
      );
      await recordRecentOpenedItem(storage.cache, {
        pillar: 'calendar',
        itemId: evtDelete.id,
        title: evtDelete.summary,
      });
      await recordRecentOpenedItem(storage.cache, {
        pillar: 'tasks',
        itemId: taskTrash.id,
        title: taskTrash.title,
      });
      await recordRecentOpenedItem(storage.cache, {
        pillar: 'tasks',
        itemId: taskStay.id,
        title: taskStay.title,
      });

      // 4. Verify diacritic-folded offline search, repeating-event expansion, and Task predicates.
      assert.equal((await searchCalendarOffline(storage.cache, 'cafe')).length, 3);
      assert.deepEqual(
        (await searchCalendarOffline(storage.cache, 'zurich')).map((h) => h.eventId),
        [evtRepeatStay.id],
      );
      // Bi-weekly Monday standup starting Dec 7 hits Dec 21, skips Dec 14.
      assert.deepEqual(
        await searchCalendarOffline(storage.cache, 'architecture', {
          start: '2026-12-14',
          end: '2026-12-15',
          timezone: 'America/New_York',
        }),
        [],
      );
      const expandedDec21 = await searchCalendarOffline(storage.cache, 'architecture', {
        start: '2026-12-21',
        end: '2026-12-22',
        timezone: 'America/New_York',
      });
      assert.equal(expandedDec21.length, 1);
      assert.equal(expandedDec21[0]?.eventId, evtRepeatStay.id);
      assert.equal(expandedDec21[0]?.start, '2026-12-21T14:00:00Z');
      assert.equal(expandedDec21[0]?.recurrenceId, '2026-12-21T14:00:00Z');

      const today = '2026-12-20';
      assert.equal((await searchTasksOffline(storage.cache, 'cafe', { today })).length, 3);
      assert.deepEqual(
        (
          await searchTasksOffline(storage.cache, 'renee', {
            today,
            dueToday: true,
            highPriority: true,
            blockedOnly: true,
            recurringOnly: true,
            openOnly: true,
          })
        ).map((h) => h.taskId),
        [taskStay.id],
      );
      assert.deepEqual(
        (await searchTasksOffline(storage.cache, '', { today, overdue: true })).map((h) => h.taskId),
        [taskArchive.id],
      );

      const unifiedBefore = await searchOfflineUnified(storage.cache, 'cafe');
      assert.equal(unifiedBefore.calendar.length, 3);
      assert.equal(unifiedBefore.tasks.length, 3);

      // Seed sender-photos query to confirm Contact change invalidation works end-to-end.
      queryClient.setQueryData(['mail', 'sender-photos', 'maya@example.test'], { cached: true });

      // 5. Start live sync engine (catches up initial creates -> SSE connected).
      engine.start();
      await waitForSnapshot(engine, (s) => s.sseState === 'connected');

      // Initial create upserts carry the same ETags already hydrated, so all items remain indexed.
      assert.equal((await searchCalendarOffline(storage.cache, 'cafe')).length, 3);
      assert.equal((await searchTasksOffline(storage.cache, 'cafe', { today })).length, 3);

      // 6. Execute real server mutations:
      //    - Move evtMove to archiveCal (calendar move)
      //    - Delete evtDelete (Calendar Trash tombstone)
      //    - Archive taskArchive (Task upsert with new ETag)
      //    - Soft-delete taskTrash (Task Trash tombstone)
      //    - Create a Contact to prove Contacts change invalidates ['mail', 'sender-photos']
      requireData(
        await session.apiClient.PATCH('/api/v1/calendar/events/{id}', {
          params: {
            path: { id: evtMove.id },
            header: { 'If-Match': evtMove.etag },
          },
          body: { calendar_id: archiveCal.id },
        }),
      );
      const delEvtRes = await session.apiClient.DELETE('/api/v1/calendar/events/{id}', {
        params: {
          path: { id: evtDelete.id },
          header: { 'If-Match': evtDelete.etag },
        },
      });
      assert.equal(delEvtRes.response.status, 204);

      const archivedTask = requireData(
        await session.apiClient.POST('/api/v1/tasks/{id}/archive', {
          params: {
            path: { id: taskArchive.id },
            header: {
              'If-Match': taskArchive.etag,
              'Idempotency-Key': randomUUID(),
            },
          },
        }),
      );
      const delTaskRes = await session.apiClient.DELETE('/api/v1/tasks/{id}', {
        params: {
          path: { id: taskTrash.id },
          header: { 'If-Match': taskTrash.etag },
        },
      });
      assert.equal(delTaskRes.response.status, 204);

      const book = requireData(
        await session.apiClient.POST('/api/v1/address-books', {
          params: { header: { 'Idempotency-Key': randomUUID() } },
          body: { name: 'Photos Check' },
        }),
      );
      requireData(
        await session.apiClient.POST('/api/v1/address-books/{id}/contacts', {
          params: { path: { id: book.id }, header: { 'Idempotency-Key': randomUUID() } },
          body: { first_name: 'Maya', last_name: 'Lin' },
        }),
      );

      const syncSnapshot = requireData(
        await session.apiClient.GET('/api/v1/sync/changes', {
          params: { query: { since: 0 } },
        }),
      );
      const targetSeq = BigInt(syncSnapshot.latest_seq);
      await waitForSnapshot(engine, (s) => s.cursor !== null && BigInt(s.cursor) >= targetSeq);

      // 7. Moved/deleted Calendar events and archived/trashed Tasks are evicted from stale active index.
      assert.deepEqual(
        (await searchCalendarOffline(storage.cache, 'cafe')).map((h) => h.eventId),
        [evtRepeatStay.id],
      );
      assert.deepEqual(
        (await searchTasksOffline(storage.cache, 'cafe', { today })).map((h) => h.taskId),
        [taskStay.id],
      );
      assert.deepEqual(
        (await listRecentOpenedItems(storage.cache)).map((r) => r.itemId),
        [taskStay.id],
      );
      assert.equal(
        queryClient.getQueryState(['mail', 'sender-photos', 'maya@example.test'])?.isInvalidated,
        true,
      );

      // 8. Re-hydrating the archived Task places it ONLY in Archive offline search, and delta catch-up
      //    evicts a newly deleted Task when SSE is stopped.
      engine.stop();
      await upsertTasksFromResources(storage.cache, [archivedTask]);
      assert.deepEqual(
        (await searchTasksOffline(storage.cache, 'cafe', { today })).map((h) => h.taskId),
        [taskStay.id],
      );
      assert.deepEqual(
        (await searchTasksOffline(storage.cache, 'cafe', { today, inArchive: true })).map(
          (h) => h.taskId,
        ),
        [archivedTask.id],
      );

      const delStayRes = await session.apiClient.DELETE('/api/v1/tasks/{id}', {
        params: {
          path: { id: taskStay.id },
          header: { 'If-Match': taskStay.etag },
        },
      });
      assert.equal(delStayRes.response.status, 204);

      const catchUp = await runDeltaCatchUp({
        instanceUrl: server.baseUrl,
        cacheStore: storage.cache,
        queryClient,
        authSession: authStore,
        invalidationRegistry: createSearchIndexInvalidationRegistry(storage.cache),
      });
      assert.equal(catchUp.status, 'caught_up');
      assert.deepEqual(await searchTasksOffline(storage.cache, 'cafe', { today }), []);
    } finally {
      engine.stop();
      await storage.close();
    }
  });
});
