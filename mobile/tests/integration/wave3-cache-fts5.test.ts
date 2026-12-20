import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { newIdempotencyKey, requireData, type components } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import {
  CACHE_SCHEMA_VERSION,
  createAutomaticFileCache,
  createOfflineNotesHydrator,
  getOfflineNoteText,
  listOfflineNotes,
  listRecentOpenedItems,
  openMobileStorage,
  recordRecentOpenedItem,
  searchDriveOffline,
  searchMailOffline,
  searchNotesOffline,
  searchOfflineUnified,
  upsertDriveItemsFromListing,
  upsertMailMessagesFromSummaries,
} from '../../src/storage';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../../src/storage/node-sqlite-adapter';
import {
  composeInvalidationRegistries,
  connectMobileSseStream,
  createNotesHydratorInvalidationRegistry,
  createSearchIndexInvalidationRegistry,
  runDeltaCatchUp,
  type SyncAuthSession,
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

async function uploadDriveFile(
  server: TestOutpostServer,
  session: TestMobileSession,
  options: {
    readonly name: string;
    readonly bytes: Uint8Array;
    readonly parentId?: string;
    readonly collision?: 'replace' | 'keep_both';
    readonly ifMatch?: string;
  },
): Promise<{ readonly item: components['schemas']['Item']; readonly etag: string }> {
  const params = new URLSearchParams({ name: options.name });
  if (options.parentId) {
    params.set('parent_id', options.parentId);
  }
  if (options.collision) {
    params.set('collision', options.collision);
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${session.accessToken}`,
    'Content-Type': 'application/octet-stream',
    'Idempotency-Key': newIdempotencyKey(),
  };
  if (options.ifMatch) {
    headers['If-Match'] = options.ifMatch;
  }
  const res = await fetch(`${server.baseUrl}/api/v1/drive/items/upload?${params.toString()}`, {
    method: 'POST',
    headers,
    body: Buffer.from(options.bytes),
  });
  if (res.status !== 200 && res.status !== 201) {
    assert.fail(`uploadDriveFile(${options.name}) failed (${res.status}): ${await res.text()}`);
  }
  const etag = res.headers.get('etag') ?? '';
  const item = (await res.json()) as components['schemas']['Item'];
  return { item, etag };
}

async function createNote(
  session: TestMobileSession,
  name: string,
  content: string,
): Promise<components['schemas']['NoteDocument']> {
  return requireData(
    await session.apiClient.POST('/api/v1/notes', {
      params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
      body: { name, content },
    }),
  );
}

/**
 * Triggers IMAP sync on `accountId` and waits event-driven over the live Mail
 * SSE stream until at least `expectedCount` messages exist (zero sleeps).
 */
async function syncAndWaitForMessages(
  server: TestOutpostServer,
  session: TestMobileSession,
  accountId: string,
  expectedCount: number,
): Promise<components['schemas']['MailMessageSummary'][]> {
  const streamAbort = new AbortController();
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
    if (settled) return;
    settled = true;
    streamAbort.abort();
    resolveMessages(messages);
  };

  const fail = (error: unknown) => {
    if (settled) return;
    settled = true;
    streamAbort.abort();
    rejectMessages(error);
  };

  const collectMessages = async (): Promise<components['schemas']['MailMessageSummary'][]> => {
    const foldersBody = requireData(
      await session.apiClient.GET('/api/v1/mail/folders', {
        params: { query: { account_id: accountId } },
      }),
    );
    const out: components['schemas']['MailMessageSummary'][] = [];
    for (const folder of foldersBody.items ?? []) {
      const msgBody = requireData(
        await session.apiClient.GET('/api/v1/mail/messages', {
          params: { query: { account_id: accountId, folder_id: folder.id, limit: 100 } },
        }),
      );
      out.push(...(msgBody.items ?? []));
    }
    return out;
  };

  const checkNow = async () => {
    if (settled) return;
    if (checking) {
      recheckQueued = true;
      return;
    }
    checking = true;
    try {
      const msgs = await collectMessages();
      if (msgs.length >= expectedCount) {
        finish(msgs);
        return;
      }
    } catch (error) {
      fail(error);
      return;
    } finally {
      checking = false;
    }
    if (recheckQueued && !settled) {
      recheckQueued = false;
      void checkNow();
    }
  };

  const streamDone = connectMobileSseStream({
    instanceUrl: server.baseUrl,
    accessToken: session.accessToken,
    pillars: ['mail'],
    signal: streamAbort.signal,
    onOpen() {
      void session.apiClient
        .POST('/api/v1/mail/accounts/{id}/sync', {
          params: { path: { id: accountId } },
        })
        .then(() => checkNow())
        .catch(fail);
    },
    onEvent() {
      void checkNow();
    },
  }).catch((error) => {
    if (!settled) {
      fail(error);
    }
  });

  const messages = await donePromise;
  await streamDone;
  return messages;
}

describe('Wave 3 cache.db v4, orphan-free 2 GiB LRU cache, 500 MiB Notes hydrator, and FTS5 over real TLS', () => {
  it('enforces LRU eviction + real If-None-Match 304 + orphan-free 410 rebuild (re-hydrating notes while preserving durable.db and available-offline/)', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    t.after(async () => {
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'lru410@example.test',
      username: 'lru410',
    });

    // Seed 3 real Drive files (~100 bytes each) and 1 Note on the live server.
    const alphaBytes = new Uint8Array(100).fill(0x41);
    const betaBytes = new Uint8Array(100).fill(0x42);
    const gammaBytes = new Uint8Array(100).fill(0x43);

    const alpha = await uploadDriveFile(server, session, { name: 'alpha.bin', bytes: alphaBytes });
    const beta = await uploadDriveFile(server, session, { name: 'beta.bin', bytes: betaBytes });
    const gamma = await uploadDriveFile(server, session, { name: 'gamma.bin', bytes: gammaBytes });
    assert.ok(alpha.etag.length > 0, 'real server must return strong ETag on Drive upload');

    const seededNote = await createNote(
      session,
      'Resync Note.md',
      '# Resync Note\nHarbor recovery checklist survives 410 rebuild.',
    );

    const storageRoots = await createTempMobileStorageRoots();
    t.after(async () => {
      await storageRoots.cleanup();
    });

    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();

    const storage = await openMobileStorage({
      roots: storageRoots.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver,
      filesystem,
    });
    t.after(async () => {
      await storage.close();
    });

    assert.equal(storage.cache.schemaVersion, CACHE_SCHEMA_VERSION);
    assert.equal(CACHE_SCHEMA_VERSION, 4);

    // 1. Prove 2 GiB LRU cache (configured with 240-byte ceiling for test) + real If-None-Match 304!
    let clockMs = 1_766_000_000_000;
    const lru = createAutomaticFileCache({
      cacheStore: storage.cache,
      automaticCacheDir: storage.layout.automaticCacheDir,
      filesystem,
      binaryFiles,
      maxBytes: 240,
      nowMs: () => clockMs,
    });

    const authHeaders = { Authorization: `Bearer ${session.accessToken}` };
    const dlAlpha1 = await lru.fetchOrRevalidate({
      cacheKey: `drive:file:${alpha.item.id}`,
      url: `${server.baseUrl}/api/v1/drive/items/${alpha.item.id}/download`,
      category: 'drive-files',
      extension: '.bin',
      headers: authHeaders,
    });
    assert.equal(dlAlpha1.status, 'downloaded');
    assert.equal(dlAlpha1.httpStatus, 200);
    assert.ok(dlAlpha1.entry.contentEtag.length > 0);

    const dlBeta1 = await lru.fetchOrRevalidate({
      cacheKey: `drive:file:${beta.item.id}`,
      url: `${server.baseUrl}/api/v1/drive/items/${beta.item.id}/download`,
      category: 'drive-files',
      extension: '.bin',
      headers: authHeaders,
    });
    assert.equal(dlBeta1.status, 'downloaded');

    // Revalidate alpha against real outpost server -> MUST receive real HTTP 304 Not Modified
    // and touch alpha's LRU recency so beta becomes least-recently-accessed!
    clockMs += 10;
    const dlAlpha304 = await lru.fetchOrRevalidate({
      cacheKey: `drive:file:${alpha.item.id}`,
      url: `${server.baseUrl}/api/v1/drive/items/${alpha.item.id}/download`,
      category: 'drive-files',
      extension: '.bin',
      headers: authHeaders,
    });
    assert.equal(dlAlpha304.status, 'revalidated');
    assert.equal(dlAlpha304.httpStatus, 304);

    // Downloading gamma (100B) pushes total to 300B > 240B -> evicts beta (oldest-accessed), keeps alpha + gamma!
    clockMs += 10;
    const dlGamma1 = await lru.fetchOrRevalidate({
      cacheKey: `drive:file:${gamma.item.id}`,
      url: `${server.baseUrl}/api/v1/drive/items/${gamma.item.id}/download`,
      category: 'drive-files',
      extension: '.bin',
      headers: authHeaders,
    });
    assert.equal(dlGamma1.status, 'downloaded');
    assert.deepEqual(dlGamma1.evictedKeys, [`drive:file:${beta.item.id}`]);
    assert.equal(await filesystem.exists(dlBeta1.entry.absolutePath), false);
    assert.equal(await filesystem.exists(dlAlpha1.entry.absolutePath), true);
    assert.equal(await filesystem.exists(dlGamma1.entry.absolutePath), true);

    // Replace alpha on the server with new bytes -> If-None-Match misses -> downloads updated content + ETag.
    const alphaV2Bytes = new Uint8Array(110).fill(0x5a);
    await uploadDriveFile(server, session, {
      name: 'alpha.bin',
      bytes: alphaV2Bytes,
      collision: 'replace',
      ifMatch: alpha.etag,
    });
    clockMs += 10;
    const dlAlpha2 = await lru.fetchOrRevalidate({
      cacheKey: `drive:file:${alpha.item.id}`,
      url: `${server.baseUrl}/api/v1/drive/items/${alpha.item.id}/download`,
      category: 'drive-files',
      extension: '.bin',
      headers: authHeaders,
    });
    assert.equal(dlAlpha2.status, 'downloaded');
    assert.equal(dlAlpha2.httpStatus, 200);
    assert.notEqual(dlAlpha2.entry.contentEtag, dlAlpha1.entry.contentEtag);
    assert.equal((await lru.readBytes(`drive:file:${alpha.item.id}`))?.byteLength, 110);

    // 2. Seed durable.db pending change + available-offline/ file + untracked orphan in automatic-cache/
    //    + attach OfflineNotesHydrator, then trigger a REAL HTTP 410 sync_cursor_expired rebuild!
    await storage.durable.enqueuePendingChange({
      id: 'chg_wave3_410_keep',
      itemKey: `note:${seededNote.id}`,
      entityType: 'note',
      entityId: seededNote.id,
      action: 'note.save',
      payload: { content: 'unsent local edit survives 410' },
      idempotencyKey: newIdempotencyKey(),
    });
    const offlineFilePath = path.join(storage.layout.availableOfflineDir, 'offline-keep.pdf');
    await binaryFiles.writeBytes(offlineFilePath, new Uint8Array([9, 8, 7, 6]));

    const orphanAutoPath = path.join(storage.layout.automaticCacheDir, 'untracked-orphan.bin');
    await binaryFiles.writeBytes(orphanAutoPath, new Uint8Array(64).fill(3));

    const hydrator = createOfflineNotesHydrator({
      cacheStore: storage.cache,
      apiClient: session.apiClient,
      getCapabilities: () => ['notes_batch_content'],
    });
    const detachRebuild = hydrator.attachToCacheRebuilds();
    t.after(() => detachRebuild());

    await hydrator.hydrateAll();
    assert.ok(await getOfflineNoteText(storage.cache, seededNote.id));

    // Seed sync cursor at current seq, then advance server's pruned_before_seq so server returns real HTTP 410!
    const syncBaseline = requireData(
      await session.apiClient.GET('/api/v1/sync/changes', {
        params: { query: { since: 0, limit: 200 } },
      }),
    );
    await storage.cache.setSyncCursor(String(syncBaseline.latest_seq));
    const prunedHorizon = syncBaseline.latest_seq + 10;

    const serverDb = new DatabaseSync(path.join(server.dataDir, 'outpost.db'));
    try {
      const wsRow = serverDb
        .prepare('SELECT id FROM workspaces ORDER BY created_at ASC LIMIT 1')
        .get() as { id: string };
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

    const queryClient = new QueryClient();
    t.after(() => queryClient.clear());

    const catchUpRes = await runDeltaCatchUp({
      instanceUrl: server.baseUrl,
      cacheStore: storage.cache,
      queryClient,
      authSession: createSignedInAuthSession(server.baseUrl, session),
      onRebuildCache: () => storage.rebuildCache(),
    });
    assert.equal(catchUpRes.status, 'rebuilt');
    assert.equal(catchUpRes.reason, 'cursor_expired');

    // Orphan-free rebuild: automatic-cache/ is completely empty (tracked + orphan files wiped),
    // while durable.db and available-offline/ are 100% untouched!
    assert.equal(await filesystem.exists(dlAlpha2.entry.absolutePath), false);
    assert.equal(await filesystem.exists(orphanAutoPath), false);
    assert.equal(await filesystem.sizeBytes(storage.layout.automaticCacheDir), 0);
    assert.equal(await filesystem.exists(offlineFilePath), true);
    assert.equal(
      (await storage.durable.getPendingChangeById('chg_wave3_410_keep'))?.id,
      'chg_wave3_410_keep',
    );

    // Attached hydrator automatically re-hydrated notes_offline_text after the 410 rebuild!
    await hydrator.waitForIdle();
    const rehydratedNote = await getOfflineNoteText(storage.cache, seededNote.id);
    assert.ok(rehydratedNote, 'notes_offline_text must be re-hydrated automatically after 410 rebuild');
    assert.ok(rehydratedNote.content.includes('Harbor recovery checklist'));
  });

  it('hydrates 500 MiB note store via POST /api/v1/notes/batch with oldest-modified eviction, delta refresh, and single-note capability fallback', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    t.after(async () => {
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'notes-hydrate@example.test',
      username: 'notes_hydrate',
    });

    // Verify real server advertises `notes_batch_content` on both /meta and /me/capabilities.
    const meta = requireData(await session.apiClient.GET('/api/v1/meta'));
    const caps = requireData(await session.apiClient.GET('/api/v1/me/capabilities'));
    assert.ok(meta.capabilities?.includes('notes_batch_content'));
    assert.ok(caps.capabilities?.includes('notes_batch_content'));

    // Create 3 notes and derive expected newest->oldest order from the server's
    // live `modified_at` timestamps (matching SQLite tie-breaking: `modified DESC, id ASC`).
    const n1 = await createNote(session, 'Alpha.md', 'A'.repeat(120) + ' compass');
    const n2 = await createNote(session, 'Beta.md', 'B'.repeat(120) + ' anchor');
    const n3 = await createNote(session, 'Gamma.md', 'C'.repeat(120) + ' rudder');

    const listedBefore = requireData(
      await session.apiClient.GET('/api/v1/notes', {
        params: { query: { sort: 'modified', limit: 50 } },
      }),
    ).items ?? [];
    assert.equal(listedBefore.length, 3);
    const orderedIdsDesc = [...listedBefore]
      .sort((a, b) => {
        const diff = Date.parse(b.modified_at) - Date.parse(a.modified_at);
        return diff !== 0 ? diff : a.id.localeCompare(b.id);
      })
      .map((n) => n.id);
    const oldestId = orderedIdsDesc[2]!;
    const keptTwoIds = orderedIdsDesc.slice(0, 2).sort();

    const storageRoots = await createTempMobileStorageRoots();
    t.after(async () => {
      await storageRoots.cleanup();
    });

    const storage = await openMobileStorage({
      roots: storageRoots.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(async () => {
      await storage.close();
    });

    // 1. Batch hydration with configurable 280-byte ceiling: 2 notes (~256B) fit, 3rd (~384B) evicts oldest!
    const hydrator = createOfflineNotesHydrator({
      cacheStore: storage.cache,
      apiClient: session.apiClient,
      getCapabilities: () => caps.capabilities ?? [],
      maxBytes: 280,
    });
    const batchRes = await hydrator.hydrateAll();
    assert.equal(batchRes.mode, 'batch');
    assert.ok(batchRes.totalBytes <= 280);
    assert.equal(batchRes.noteCount, 2);
    assert.deepEqual(
      (await listOfflineNotes(storage.cache)).map((n) => n.noteId).sort(),
      keptTwoIds,
    );
    assert.equal(await getOfflineNoteText(storage.cache, oldestId), null);

    // 2. Edit the previously-evicted oldest note on the server and catch up via real `/api/v1/sync/changes`!
    const baseline = requireData(
      await session.apiClient.GET('/api/v1/sync/changes', {
        params: { query: { since: 0, limit: 200 } },
      }),
    );
    await storage.cache.setSyncCursor(String(baseline.latest_seq));

    const oldestLive = requireData(
      await session.apiClient.GET('/api/v1/notes/{id}', { params: { path: { id: oldestId } } }),
    );
    await session.apiClient.PUT('/api/v1/notes/{id}', {
      params: { path: { id: oldestId }, header: { 'If-Match': oldestLive.etag } },
      body: { content: 'Z'.repeat(120) + ' spinnaker refreshed' },
    });

    const queryClient = new QueryClient();
    t.after(() => queryClient.clear());

    const deltaRes = await runDeltaCatchUp({
      instanceUrl: server.baseUrl,
      cacheStore: storage.cache,
      queryClient,
      authSession: createSignedInAuthSession(server.baseUrl, session),
      invalidationRegistry: composeInvalidationRegistries(
        createSearchIndexInvalidationRegistry(storage.cache),
        createNotesHydratorInvalidationRegistry(hydrator),
      ),
    });
    assert.equal(deltaRes.status, 'caught_up');
    await hydrator.waitForIdle();

    const refreshedHits = await searchNotesOffline(storage.cache, 'spinnaker');
    assert.deepEqual(
      refreshedHits.map((h) => h.noteId),
      [oldestId],
    );
    assert.ok((await hydrator.getUsage()).totalBytes <= 280);

    // 3. Capability fallback when `notes_batch_content` is absent: uses bounded single-note GET /api/v1/notes/{id}.
    const fallbackRoots = await createTempMobileStorageRoots();
    t.after(async () => {
      await fallbackRoots.cleanup();
    });
    const fallbackStorage = await openMobileStorage({
      roots: fallbackRoots.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(async () => {
      await fallbackStorage.close();
    });

    const fallbackHydrator = createOfflineNotesHydrator({
      cacheStore: fallbackStorage.cache,
      apiClient: session.apiClient,
      getCapabilities: () => ['mobile_pairing'], // notes_batch_content absent
      maxBytes: 1024 * 1024,
      fallbackConcurrency: 2,
    });
    const fallbackRes = await fallbackHydrator.hydrateAll();
    assert.equal(fallbackRes.mode, 'single_fallback');
    assert.equal(fallbackRes.noteCount, 3);
    const expectedKeywordById = new Map<string, string>([
      [n1.id, oldestId === n1.id ? 'spinnaker' : 'compass'],
      [n2.id, oldestId === n2.id ? 'spinnaker' : 'anchor'],
      [n3.id, oldestId === n3.id ? 'spinnaker' : 'rudder'],
    ]);
    for (const [noteId, keyword] of expectedKeywordById.entries()) {
      const hits = await searchNotesOffline(fallbackStorage.cache, keyword);
      assert.ok(
        hits.some((h) => h.noteId === noteId),
        `expected fallback hydrator to index note ${noteId} with keyword "${keyword}"`,
      );
    }
  });

  it('indexes Mail snippet ("boat") + Notes full text + Drive names/paths/tags in FTS5 and evicts tombstones/moves from real /api/v1/sync/changes', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal, fakeMail: true });
    t.after(async () => {
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'fts5-wave3@example.test',
      username: 'fts5_wave3',
    });

    // 1. Seed a real email whose subject does NOT contain "boat", while the body/snippet DOES contain "boat"!
    const fakeMail = server.fakeMail!;
    await fakeMail.deliverMessage({
      mailbox: 'INBOX',
      from: 'Capt. Elena <elena@harbor.test>',
      subject: 'Saturday morning checklist',
      body: 'Please pack the dry bags and mooring lines for the boat before sunrise.',
      date: '2026-12-20T09:00:00Z',
    });

    const mailAccount = await connectFakeMailAccount(session, fakeMail, {
      name: 'Harbor Mail',
    });
    const syncedMessages = await syncAndWaitForMessages(server, session, mailAccount.id, 1);
    assert.equal(syncedMessages.length, 1);
    assert.ok(
      syncedMessages[0]!.snippet.toLowerCase().includes('boat'),
      `expected server snippet to contain "boat", got: ${syncedMessages[0]!.snippet}`,
    );

    // 2. Seed real Notes (1 pinned note to unpin later, 1 note to trash later) + real Drive folder & files with tags.
    const keepNote = await createNote(
      session,
      'Docking Plan.md',
      '# Docking Plan\n#marina\nInspect cleats and fender lines on slip twelve.',
    );
    await session.apiClient.PUT('/api/v1/notes/{id}/pin', {
      params: { path: { id: keepNote.id } },
      body: { pinned: true },
    });
    const trashNote = await createNote(
      session,
      'Old Charter.md',
      '# Old Charter\nCharter itinerary with zeppelin keyword to be trashed.',
    );

    const projectsFolder = requireData(
      await session.apiClient.POST('/api/v1/drive/items/folders', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: { name: 'Maritime' },
      }),
    );
    const archiveFolder = requireData(
      await session.apiClient.POST('/api/v1/drive/items/folders', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: { name: 'Archive' },
      }),
    );
    const chartFile = await uploadDriveFile(server, session, {
      name: 'Puget-Sound-Chart.pdf',
      bytes: new TextEncoder().encode('%PDF-1.4 chart'),
      parentId: projectsFolder.id,
    });
    await session.apiClient.PUT('/api/v1/drive/items/{id}/tags', {
      params: { path: { id: chartFile.item.id } },
      body: { tags: ['navigation/charts'] },
    });
    const moveFile = await uploadDriveFile(server, session, {
      name: 'Relocated-Logbook.csv',
      bytes: new TextEncoder().encode('date,miles\n2026-12-20,14\n'),
      parentId: projectsFolder.id,
    });

    const storageRoots = await createTempMobileStorageRoots();
    t.after(async () => {
      await storageRoots.cleanup();
    });
    const storage = await openMobileStorage({
      roots: storageRoots.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(async () => {
      await storage.close();
    });

    // Hydrate Mail, Notes, and Drive into cache.db v4 FTS5!
    await upsertMailMessagesFromSummaries(storage.cache, syncedMessages);

    const hydrator = createOfflineNotesHydrator({
      cacheStore: storage.cache,
      apiClient: session.apiClient,
      getCapabilities: () => ['notes_batch_content'],
    });
    await hydrator.hydrateAll();

    const rootListing = requireData(
      await session.apiClient.GET('/api/v1/drive/items', { params: { query: { limit: 100 } } }),
    );
    const maritimeListing = requireData(
      await session.apiClient.GET('/api/v1/drive/items', {
        params: { query: { parent_id: projectsFolder.id, limit: 100 } },
      }),
    );
    await upsertDriveItemsFromListing(storage.cache, [
      ...(rootListing.items ?? []),
      ...(maritimeListing.items ?? []),
    ]);

    // Verify Mail snippet ("boat"), Notes full text + tags, and Drive names/paths/tags all match offline!
    const boatMailHits = await searchMailOffline(storage.cache, 'boat');
    assert.deepEqual(
      boatMailHits.map((h) => h.messageId),
      [syncedMessages[0]!.id],
    );

    const noteHits = await searchNotesOffline(storage.cache, 'fender lines');
    assert.deepEqual(
      noteHits.map((h) => h.noteId),
      [keepNote.id],
    );
    assert.equal(noteHits[0]!.pinned, true);

    const driveTagHits = await searchDriveOffline(storage.cache, '', { tag: 'navigation' });
    assert.deepEqual(
      driveTagHits.map((h) => h.itemId),
      [chartFile.item.id],
    );
    const drivePathHits = await searchDriveOffline(storage.cache, 'Maritime Puget');
    assert.deepEqual(
      drivePathHits.map((h) => h.itemId),
      [chartFile.item.id],
    );

    const unifiedBefore = await searchOfflineUnified(storage.cache, 'zeppelin');
    assert.deepEqual(
      unifiedBefore.notes.map((n) => n.noteId),
      [trashNote.id],
    );

    // Record recently opened items for the note we are about to trash.
    await recordRecentOpenedItem(storage.cache, {
      pillar: 'notes',
      itemId: trashNote.id,
      title: 'Old Charter',
    });

    // Save current sync cursor before performing live server mutations.
    const beforeMutations = requireData(
      await session.apiClient.GET('/api/v1/sync/changes', {
        params: { query: { since: 0, limit: 200 } },
      }),
    );
    await storage.cache.setSyncCursor(String(beforeMutations.latest_seq));

    // Perform real mutations on the server:
    // (a) Unpin keepNote -> must toggle pinned=false in place WITHOUT deleting keepNote!
    await session.apiClient.PUT('/api/v1/notes/{id}/pin', {
      params: { path: { id: keepNote.id } },
      body: { pinned: false },
    });
    // (b) Move trashNote to Trash -> must evict from notes_offline_text + notes_search_fts + recent_opened_items!
    const trashRes = await fetch(`${server.baseUrl}/api/v1/drive/trash`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ item_ids: [trashNote.id] }),
    });
    assert.equal(trashRes.status, 204, await trashRes.text());
    // (c) Move moveFile to Archive folder -> must evict stale path row from drive_search_items + drive_search_fts!
    const moveRes = await session.apiClient.POST('/api/v1/drive/items/transfer', {
      body: {
        operation: 'move',
        destination_id: archiveFolder.id,
        item_ids: [moveFile.item.id],
      },
    });
    assert.equal(moveRes.response.status, 200);

    // Catch up real `/api/v1/sync/changes` and reconcile offline FTS5 index!
    const queryClient = new QueryClient();
    t.after(() => queryClient.clear());
    const delta = await runDeltaCatchUp({
      instanceUrl: server.baseUrl,
      cacheStore: storage.cache,
      queryClient,
      authSession: createSignedInAuthSession(server.baseUrl, session),
      invalidationRegistry: createSearchIndexInvalidationRegistry(storage.cache),
    });
    assert.equal(delta.status, 'caught_up');
    assert.ok(delta.changesApplied > 0);

    // Verify all 3 delta reconciliation outcomes:
    assert.equal((await getOfflineNoteText(storage.cache, keepNote.id))?.pinned, false);
    assert.equal(await getOfflineNoteText(storage.cache, trashNote.id), null);
    assert.deepEqual(await searchNotesOffline(storage.cache, 'zeppelin'), []);
    assert.deepEqual(await searchDriveOffline(storage.cache, 'Relocated Logbook'), []);
    assert.deepEqual(await listRecentOpenedItems(storage.cache), []);
    // Untouched items stay searchable offline.
    assert.deepEqual(
      (await searchDriveOffline(storage.cache, 'Puget')).map((h) => h.itemId),
      [chartFile.item.id],
    );
  });
});
