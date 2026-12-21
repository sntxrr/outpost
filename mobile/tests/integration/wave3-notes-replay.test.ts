import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { newIdempotencyKey, requireData } from '@outpost/api-client';

import { createMemoryAuthStoreBridge } from '../../modules/outpost-auth-store/src/memory-bridge';
import type { AuthSessionState, RefreshTokenResult } from '../../src/core/contracts';
import {
  NOTE_PENDING_ACTIONS,
  NOTE_QUEUE_ERROR_CODES,
  NoteDeleteShareWarningRequiredError,
  confirmNoteDeleteRevokesShares,
  createPendingChangesEngine,
  createPendingChangesRegistry,
  enqueueNoteCreate,
  enqueueNoteDelete,
  enqueueNotePin,
  enqueueNoteRetitle,
  enqueueNoteSave,
  enqueueScratchpadSave,
  isHeldNoteDeleteShareItem,
  isNoteSyncIssueNotFound,
  registerNoteReplayRules,
  resolveNoteConflictOverwrite,
  resolveNoteConflictSaveAsCopy,
  resolveNoteRetitleRenameAnyway,
  resolveNoteRetitleWithTitle,
  resolveNoteSyncIssueSaveAsNew,
  suggestAlternateNoteTitle,
  type PendingChangesEngine,
} from '../../src/queue';
import {
  CURRENT_DURABLE_SCHEMA_VERSION,
  DURABLE_MIGRATIONS,
  createDurableNotesStagingStore,
  openMobileStorage,
  type MobileStorage,
} from '../../src/storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../../src/storage/node-sqlite-adapter';
import type { SyncAuthSession, SyncClock, SyncTimerHandle } from '../../src/sync';
import { connectMobileSseStream } from '../../src/sync/sse';
import {
  attachWorkspaceS3,
  createTempMobileStorageRoots,
  startTestFakeS3Server,
  startTestOutpostServer,
  type TestMobileSession,
  type TestOutpostServer,
  type TempMobileStorageRoots,
} from './harness';

// The engine's retry timers never fire on their own here: every replay is driven by an
// explicit `flush`, and `flush({ ignoreBackoff: true })` stands in for "time passed".
function createManualClock(): SyncClock {
  let nextId = 1;
  return {
    now: () => Date.now(),
    nowIso: () => new Date().toISOString(),
    setTimeout: () => nextId++ as unknown as SyncTimerHandle,
    clearTimeout: () => undefined,
  };
}

function createSignedInAuthSession(baseUrl: string, session: TestMobileSession): SyncAuthSession {
  const bridge = createMemoryAuthStoreBridge({
    initialInstallMarker: true,
    initialRecord: {
      instanceUrl: baseUrl,
      clientId: 'outpost-mobile',
      familyId: session.familyId,
      refreshToken: session.refreshToken,
      accessToken: session.accessToken,
      accessExpiresAt: new Date(Date.now() + session.expiresIn * 1000).toISOString(),
      pendingAttemptId: null,
    },
  });
  const state: AuthSessionState = {
    status: 'signed_in',
    instanceUrl: baseUrl,
    familyId: session.familyId,
    userId: session.userId,
    protocolStatus: 'compatible',
    capabilities: [],
  };
  return {
    get state() {
      return state;
    },
    async getAccessToken() {
      const read = await bridge.readCredentials();
      return read.status === 'ok' ? read.record.accessToken : null;
    },
    async refreshSession(options): Promise<RefreshTokenResult> {
      const result = await bridge.refresh({
        force: options?.force ?? true,
        staleAccessToken: options?.staleAccessToken ?? null,
        protocolRevision: 1,
      });
      return result.status === 'ok'
        ? {
            status: 'ok',
            accessToken: result.accessToken,
            accessExpiresAt: result.accessExpiresAt,
          }
        : { status: 'transient_error', error: new Error(result.status) };
    },
    async signOut() {
      await bridge.clearCredentials();
    },
  };
}

interface ServerNote {
  readonly id: string;
  readonly etag: string;
  readonly title: string;
  readonly content: string;
}

async function createServerNote(
  session: TestMobileSession,
  title: string,
  content: string,
): Promise<ServerNote> {
  const note = requireData(
    await session.apiClient.POST('/api/v1/notes', {
      params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
      body: { name: `${title}.md`, content },
    }),
  );
  return {
    id: note.id,
    etag: note.etag,
    title: note.title,
    content: note.content,
  };
}

async function getServerNote(session: TestMobileSession, id: string): Promise<ServerNote | null> {
  const result = await session.apiClient.GET('/api/v1/notes/{id}', {
    params: { path: { id } },
  });
  if (result.response.status === 404) {
    return null;
  }
  const note = requireData(result);
  return {
    id: note.id,
    etag: note.etag,
    title: note.title,
    content: note.content,
  };
}

async function saveServerNote(session: TestMobileSession, note: ServerNote, content: string) {
  return requireData(
    await session.apiClient.PUT('/api/v1/notes/{id}', {
      params: { path: { id: note.id }, header: { 'If-Match': note.etag } },
      body: { content },
    }),
  );
}

async function listServerNotesByTitle(session: TestMobileSession, title: string) {
  const items =
    requireData(
      await session.apiClient.GET('/api/v1/notes', {
        params: { query: { limit: 200 } },
      }),
    ).items ?? [];
  return items.filter((item) => item.title === title);
}

async function trashOnServer(server: TestOutpostServer, session: TestMobileSession, id: string) {
  const response = await fetch(`${server.baseUrl}/api/v1/drive/trash`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ item_ids: [id] }),
  });
  assert.equal(response.status, 204, await response.text());
}

async function openDevice(
  server: TestOutpostServer,
  session: TestMobileSession,
  device: TempMobileStorageRoots,
  durableMigrations = DURABLE_MIGRATIONS,
): Promise<MobileStorage> {
  return openMobileStorage({
    roots: device.roots,
    scope: { instanceUrl: server.baseUrl, userId: session.userId },
    driver: createNodeSqliteDriver(),
    filesystem: createNodeStorageFilesystem(),
    durableMigrations,
  });
}

function createNotesEngine(
  server: TestOutpostServer,
  session: TestMobileSession,
  storage: MobileStorage,
  fetchImpl: typeof fetch = fetch,
) {
  const stagingStore = createDurableNotesStagingStore({
    durableStore: storage.durable,
  });
  const registry = createPendingChangesRegistry();
  registerNoteReplayRules(registry, {
    stagingStore,
    durableStore: storage.durable,
  });
  const engine = createPendingChangesEngine({
    instanceUrl: server.baseUrl,
    durableStore: storage.durable,
    cacheStore: storage.cache,
    registry,
    authSession: createSignedInAuthSession(server.baseUrl, session),
    fetchImpl,
    clock: createManualClock(),
  });
  return { engine, stagingStore };
}

function findItem(engine: PendingChangesEngine, id: string) {
  return engine.getSnapshot().items.find((item) => item.id === id) ?? null;
}

describe('Wave 3 Notes Pending Changes against a live outpost (#1140)', () => {
  it('upgrades a v4 device durable.db to v5 and replays offline Note create, save, retitle, pin and Scratchpad edits', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });
    const session = await server.bootstrapMobileSession({
      email: 'notes-replay@example.test',
      username: 'notesreplay',
    });

    const plan = await createServerNote(session, 'Plan', 'Original');
    const linker = await createServerNote(
      session,
      'Linker',
      'See [the plan](Plan.md) for details.',
    );
    const goneForPin = await createServerNote(session, 'Old pin', 'Soon deleted');
    const scratchpad = requireData(await session.apiClient.GET('/api/v1/notes/scratchpad'));
    // Precondition: the server already knows Linker links to Plan, so a rename rewrites it.
    const related = requireData(
      await session.apiClient.GET('/api/v1/notes/{id}/related', {
        params: { path: { id: plan.id } },
      }),
    );
    assert.ok((related.backlinks ?? []).some((link) => link.note.id === linker.id));

    // 1. A Wave 2 build (durable.db v4) queued an offline Note edit, then the app updated.
    const v4Storage = await openDevice(server, session, device, DURABLE_MIGRATIONS.slice(0, 4));
    assert.equal((await v4Storage.durable.getAppliedMigrations()).length, 4);
    await v4Storage.durable.enqueuePendingChange({
      id: 'chg_v4_plan_save',
      itemKey: `note:${plan.id}`,
      entityType: 'note',
      entityId: plan.id,
      action: NOTE_PENDING_ACTIONS.NOTE_SAVE,
      payload: {
        serverNoteId: plan.id,
        content: 'Edited offline before the update',
        baseContent: 'Original',
        title: 'Plan',
      },
      idempotencyKey: newIdempotencyKey(),
      ifMatch: plan.etag,
      displayLabel: 'Edit “Plan”',
    });
    await v4Storage.close();

    const storage = await openDevice(server, session, device);
    t.after(() => storage.close());
    const applied = await storage.durable.getAppliedMigrations();
    assert.equal(applied.at(-1)?.version, CURRENT_DURABLE_SCHEMA_VERSION);
    assert.ok(
      applied.some((m) => m.name === '0005_wave3_notes_drive_offline'),
      'expected 0005_wave3_notes_drive_offline migration to be applied',
    );
    assert.equal(
      (await storage.durable.getPendingChangeById('chg_v4_plan_save'))?.ifMatch,
      plan.etag,
    );

    // The first create response is lost after the server committed it.
    let createAttempts = 0;
    const createKeys: string[] = [];
    const flakyFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      const response = await fetch(input, init);
      if (method === 'POST' && url.pathname === '/api/v1/notes') {
        createAttempts += 1;
        createKeys.push(new Headers(init?.headers).get('Idempotency-Key') ?? '');
        if (createAttempts === 1) {
          assert.equal(response.status, 201);
          throw new Error('simulated dropped response after Note create');
        }
      }
      return response;
    };
    const { engine, stagingStore } = createNotesEngine(server, session, storage, flakyFetch);
    t.after(() => engine.stop());

    // 2. Offline: new Note + an edit to it, rename Plan (links follow), pin, Scratchpad.
    let durableBeforeHook: boolean | null = null;
    const created = await enqueueNoteCreate(engine, stagingStore, {
      title: 'Offline idea',
      content: 'First draft',
      onAfterDurableCommit: async (record) => {
        durableBeforeHook = (await storage.durable.getPendingChangeById(record.id)) !== null;
      },
    });
    assert.equal(durableBeforeHook, true, 'the queue row is durable before any cache write runs');
    await enqueueNoteSave(engine, stagingStore, {
      localNoteId: created.localNoteId,
      content: 'First draft, expanded offline',
      baseContent: 'First draft',
      title: 'Offline idea',
    });
    await enqueueNoteRetitle(engine, stagingStore, {
      serverNoteId: plan.id,
      ifMatch: plan.etag,
      title: 'Plan v2',
      baseTitle: 'Plan',
      updatesIncomingLinks: true,
    });
    await enqueueNotePin(engine, stagingStore, {
      serverNoteId: plan.id,
      pinned: true,
      title: 'Plan v2',
    });
    await trashOnServer(server, session, goneForPin.id);
    await enqueueNotePin(engine, stagingStore, {
      serverNoteId: goneForPin.id,
      pinned: false,
    });
    await enqueueScratchpadSave(engine, {
      ifMatch: scratchpad.etag,
      content: 'Scratchpad typed offline',
      baseContent: scratchpad.content,
    });

    await engine.start();
    const afterDrop = await engine.flush();
    assert.equal(createAttempts, 1);
    assert.ok(afterDrop.counts.waitingRetry >= 1);
    const drained = await engine.flush({ ignoreBackoff: true });
    assert.equal(drained.counts.total, 0, JSON.stringify(drained.items));

    // Create replayed with the same Idempotency-Key: exactly one Note, local ID remapped.
    assert.equal(createAttempts, 2);
    assert.equal(createKeys[0], createKeys[1]);
    const ideas = await listServerNotesByTitle(session, 'Offline idea');
    assert.equal(ideas.length, 1, 'no duplicate Note after the dropped create response');
    assert.equal(await stagingStore.resolveServerId(created.localNoteId), ideas[0]!.id);
    assert.equal(
      (await getServerNote(session, ideas[0]!.id))?.content,
      'First draft, expanded offline',
    );

    // The v4-era save landed, then the rename (with incoming links rewritten), then the pin.
    const planAfter = await getServerNote(session, plan.id);
    assert.equal(planAfter?.content, 'Edited offline before the update');
    assert.equal(planAfter?.title, 'Plan v2');
    assert.match((await getServerNote(session, linker.id))?.content ?? '', /\(Plan%20v2\.md\)/);
    const pinned =
      requireData(
        await session.apiClient.GET('/api/v1/notes', {
          params: { query: { pinned: true } },
        }),
      ).items ?? [];
    assert.deepEqual(
      pinned.map((item) => item.id),
      [plan.id],
    );

    const scratchAfter = requireData(await session.apiClient.GET('/api/v1/notes/scratchpad'));
    assert.equal(scratchAfter.content, 'Scratchpad typed offline');
  });

  it('parks 412/404/409 Note and Scratchpad conflicts in Sync issues and resolves them, and holds deletes that would break an active Share Link', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });
    const session = await server.bootstrapMobileSession({
      email: 'notes-conflicts@example.test',
      username: 'notesconflicts',
    });
    const storage = await openDevice(server, session, device);
    t.after(() => storage.close());
    const { engine, stagingStore } = createNotesEngine(server, session, storage);
    t.after(() => engine.stop());
    await engine.start();

    // --- Note save 412 → two-version snapshot → Save as Conflict Copy.
    const shared = await createServerNote(session, 'Shared doc', 'Base');
    await saveServerNote(session, shared, 'Desktop edit');
    const staleSave = await enqueueNoteSave(engine, stagingStore, {
      serverNoteId: shared.id,
      ifMatch: shared.etag,
      content: 'Mobile edit',
      baseContent: 'Base',
      title: 'Shared doc',
    });
    await engine.flush();
    assert.equal(findItem(engine, staleSave.id)?.status, 'conflict');
    assert.equal(
      findItem(engine, staleSave.id)?.lastErrorCode,
      NOTE_QUEUE_ERROR_CODES.CONTENT_CONFLICT,
    );
    const snapshot = await stagingStore.getConflictByPendingChangeId(staleSave.id);
    assert.equal(snapshot?.serverContent, 'Desktop edit');
    assert.equal(snapshot?.localContent, 'Mobile edit');
    await resolveNoteConflictSaveAsCopy(engine, stagingStore, staleSave.id);
    assert.equal((await engine.flush()).counts.total, 0);
    assert.equal((await getServerNote(session, shared.id))?.content, 'Desktop edit');
    const copies = await listServerNotesByTitle(session, 'Shared doc (Conflict copy)');
    assert.equal(copies.length, 1);
    assert.equal((await getServerNote(session, copies[0]!.id))?.content, 'Mobile edit');

    // --- Note save 412 → Overwrite with the reviewed server ETag.
    const current = (await getServerNote(session, shared.id))!;
    await saveServerNote(session, current, 'Desktop again');
    const overwriteSave = await enqueueNoteSave(engine, stagingStore, {
      serverNoteId: shared.id,
      ifMatch: current.etag,
      content: 'Mobile wins',
      baseContent: 'Desktop edit',
    });
    await engine.flush();
    assert.equal(findItem(engine, overwriteSave.id)?.status, 'conflict');
    await resolveNoteConflictOverwrite(engine, stagingStore, overwriteSave.id);
    assert.equal((await engine.flush({ ignoreBackoff: true })).counts.total, 0);
    assert.equal((await getServerNote(session, shared.id))?.content, 'Mobile wins');

    // --- Note save 404 → Sync issues → Save as new.
    const doomed = await createServerNote(session, 'Doomed', 'Before delete');
    await trashOnServer(server, session, doomed.id);
    const orphanSave = await enqueueNoteSave(engine, stagingStore, {
      serverNoteId: doomed.id,
      ifMatch: doomed.etag,
      content: 'Keep my words',
      title: 'Doomed',
    });
    await engine.flush();
    const orphan = findItem(engine, orphanSave.id)!;
    assert.equal(orphan.status, 'failed');
    assert.ok(isNoteSyncIssueNotFound(orphan));
    await resolveNoteSyncIssueSaveAsNew(engine, stagingStore, orphanSave.id);
    assert.equal((await engine.flush()).counts.total, 0);
    const reborn = await listServerNotesByTitle(session, 'Doomed');
    assert.equal(reborn.length, 1);
    assert.notEqual(reborn[0]!.id, doomed.id);
    assert.equal((await getServerNote(session, reborn[0]!.id))?.content, 'Keep my words');

    // --- Retitle 412 (renamed elsewhere) → Rename anyway.
    const draft = await createServerNote(session, 'Draft', 'x');
    requireData(
      await session.apiClient.PATCH('/api/v1/notes/{id}', {
        params: { path: { id: draft.id }, header: { 'If-Match': draft.etag } },
        body: { name: 'Draft from desktop.md' },
      }),
    );
    const staleRename = await enqueueNoteRetitle(engine, stagingStore, {
      serverNoteId: draft.id,
      ifMatch: draft.etag,
      title: 'Draft from phone',
      baseTitle: 'Draft',
    });
    await engine.flush();
    assert.equal(
      findItem(engine, staleRename.id)?.lastErrorCode,
      NOTE_QUEUE_ERROR_CODES.RETITLE_CONFLICT,
    );
    assert.equal((await getServerNote(session, draft.id))?.title, 'Draft from desktop');
    await resolveNoteRetitleRenameAnyway(engine, staleRename.id);
    assert.equal((await engine.flush({ ignoreBackoff: true })).counts.total, 0);
    assert.equal((await getServerNote(session, draft.id))?.title, 'Draft from phone');

    // --- Retitle 409 (title taken) → use the suggested title.
    const alpha = await createServerNote(session, 'Alpha', 'a');
    await createServerNote(session, 'Beta', 'b');
    const collide = await enqueueNoteRetitle(engine, stagingStore, {
      serverNoteId: alpha.id,
      ifMatch: alpha.etag,
      title: 'Beta',
      baseTitle: 'Alpha',
    });
    await engine.flush();
    assert.equal(
      findItem(engine, collide.id)?.lastErrorCode,
      NOTE_QUEUE_ERROR_CODES.NAME_COLLISION,
    );
    await resolveNoteRetitleWithTitle(engine, collide.id, suggestAlternateNoteTitle('Beta'));
    assert.equal((await engine.flush({ ignoreBackoff: true })).counts.total, 0);
    assert.equal((await getServerNote(session, alpha.id))?.title, 'Beta 2');

    // --- Scratchpad 412 → Save local copy as Note.
    const pad = requireData(await session.apiClient.GET('/api/v1/notes/scratchpad'));
    requireData(
      await session.apiClient.PUT('/api/v1/notes/scratchpad', {
        params: { header: { 'If-Match': pad.etag } },
        body: { content: 'Laptop scratch' },
      }),
    );
    const padSave = await enqueueScratchpadSave(engine, {
      ifMatch: pad.etag,
      content: '# Phone list\nmilk',
      baseContent: pad.content,
    });
    await engine.flush();
    assert.equal(
      findItem(engine, padSave.id)?.lastErrorCode,
      NOTE_QUEUE_ERROR_CODES.SCRATCHPAD_CONFLICT,
    );
    assert.equal(
      (await stagingStore.getConflictByPendingChangeId(padSave.id))?.serverContent,
      'Laptop scratch',
    );
    await resolveNoteConflictSaveAsCopy(engine, stagingStore, padSave.id);
    assert.equal((await engine.flush()).counts.total, 0);
    assert.equal(
      requireData(await session.apiClient.GET('/api/v1/notes/scratchpad')).content,
      'Laptop scratch',
    );
    const padNotes = await listServerNotesByTitle(session, 'Phone list');
    assert.equal(padNotes.length, 1);
    assert.equal((await getServerNote(session, padNotes[0]!.id))?.content, '# Phone list\nmilk');

    // --- Delete: a cached active Share Link needs the warning before it is even queued.
    const sharedNote = await createServerNote(session, 'Public plan', 'shared');
    await assert.rejects(
      enqueueNoteDelete(engine, stagingStore, {
        serverNoteId: sharedNote.id,
        knownActiveShareCount: 1,
      }),
      NoteDeleteShareWarningRequiredError,
    );
    assert.equal(engine.getSnapshot().counts.total, 0);

    // --- Another device shared the Note while this one deleted it offline (the device's
    // cached Share list says 0), so reconnect's impact check holds the delete.
    requireData(
      await session.apiClient.POST('/api/v1/shares', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: { item_id: sharedNote.id },
      }),
    );
    const heldDelete = (await enqueueNoteDelete(engine, stagingStore, {
      serverNoteId: sharedNote.id,
      title: 'Public plan',
      knownActiveShareCount: 0,
    }))!;
    await engine.flush();
    const held = findItem(engine, heldDelete.id)!;
    assert.ok(isHeldNoteDeleteShareItem(held));
    assert.equal(
      (held.payload as { observedActiveShareCount?: number }).observedActiveShareCount,
      1,
    );
    assert.ok(await getServerNote(session, sharedNote.id), 'held delete never reached the server');
    await confirmNoteDeleteRevokesShares(engine, heldDelete.id);
    assert.equal((await engine.flush({ ignoreBackoff: true })).counts.total, 0);
    assert.equal(await getServerNote(session, sharedNote.id), null);

    // --- Delete of a Note already gone on the server completes quietly (404 no-op).
    const alreadyGone = await createServerNote(session, 'Already gone', 'bye');
    await trashOnServer(server, session, alreadyGone.id);
    await enqueueNoteDelete(engine, stagingStore, {
      serverNoteId: alreadyGone.id,
      title: 'Already gone',
    });
    assert.equal((await engine.flush()).counts.total, 0);
  });

  it('follows an S3 Trash job (202) to completion before dropping the queued Note delete', async (t) => {
    const fakeS3 = await startTestFakeS3Server();
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
      await fakeS3.stop();
    });
    const session = await server.bootstrapMobileSession({
      email: 'notes-s3@example.test',
      username: 'notess3',
    });
    await attachWorkspaceS3(server, session, fakeS3);
    // Attaching S3 starts an indexing sweep; Notes answer 503 drive_indexing until it ends.
    await waitForServerState(server, session, t.signal, async () => {
      const result = await session.apiClient.GET('/api/v1/notes');
      return result.response.status === 200;
    });
    const note = await createServerNote(session, 'On S3', 'bytes in a bucket');

    const storage = await openDevice(server, session, device);
    t.after(() => storage.close());
    // The fake S3 job can finish before the device's first poll. To prove the job ID
    // is stored before polling, the first poll gets a transient 503 (as if the server
    // blipped), which leaves the delete queued with its job ID.
    let trashPosts = 0;
    let jobPolls = 0;
    let jobIdStoredBeforeFirstPoll: boolean | null = null;
    let queuedId = '';
    const s3Fetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.pathname === '/api/v1/drive/trash') {
        trashPosts += 1;
      }
      if (method === 'GET' && url.pathname.startsWith('/api/v1/jobs/')) {
        jobPolls += 1;
        if (jobPolls === 1) {
          const row = await storage.durable.getPendingChangeById(queuedId);
          const stored = (row?.payload as { trashJobId?: string } | null)?.trashJobId;
          jobIdStoredBeforeFirstPoll = stored === decodeURIComponent(url.pathname.split('/').pop()!);
          return new Response(
            JSON.stringify({ type: 'about:blank', title: 'Unavailable', status: 503, code: 'unavailable' }),
            { status: 503, headers: { 'Content-Type': 'application/problem+json' } },
          );
        }
      }
      return fetch(input, init);
    };
    const { engine, stagingStore } = createNotesEngine(server, session, storage, s3Fetch);
    t.after(() => engine.stop());

    const queued = (await enqueueNoteDelete(engine, stagingStore, {
      serverNoteId: note.id,
      title: 'On S3',
    }))!;
    queuedId = queued.id;
    await engine.start();
    await engine.flush();
    assert.equal(trashPosts, 1);
    assert.equal(jobIdStoredBeforeFirstPoll, true);
    const durable = await storage.durable.getPendingChangeById(queued.id);
    const jobId = (durable?.payload as { trashJobId?: string } | null)?.trashJobId;
    assert.ok(jobId, `expected the delete to stay queued with its job ID: ${JSON.stringify(durable)}`);

    let jobStatus = '';
    await waitForServerState(server, session, t.signal, async () => {
      const response = await fetch(`${server.baseUrl}/api/v1/jobs/${encodeURIComponent(jobId)}`, {
        headers: { Authorization: `Bearer ${session.accessToken}` },
      });
      jobStatus = ((await response.json()) as { status?: string }).status ?? '';
      return ['succeeded', 'failed', 'cancelled'].includes(jobStatus);
    });
    assert.equal(jobStatus, 'succeeded');
    assert.equal((await engine.flush({ ignoreBackoff: true })).counts.total, 0);
    assert.equal(trashPosts, 1, 'resuming polls the stored job instead of trashing again');
    assert.equal(await getServerNote(session, note.id), null);
  });
});

/**
 * Resolves once `check` returns true, re-running it when the SSE stream opens and on
 * every server event (job, sync and pillar changes), so the test waits on what it
 * checks instead of a fixed delay. The test's own timeout bounds the wait.
 */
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
  let settle!: () => void;
  let fail!: (error: unknown) => void;
  const done = new Promise<void>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  let checking = Promise.resolve();
  const recheck = () => {
    checking = checking.then(async () => {
      try {
        if (await check()) {
          settle();
        }
      } catch (error) {
        fail(error);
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
    (outcome) =>
      fail(new Error(`SSE stream ended before the awaited server state (${outcome.kind})`)),
    fail,
  );
  try {
    await done;
  } finally {
    signal.removeEventListener('abort', onAbort);
    streamAbort.abort();
    await stream;
  }
}
