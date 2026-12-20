import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { MOBILE_CAPABILITIES } from '../auth/capabilities';
import type { AuthSessionState, ForegroundAppState } from '../core/contracts';
import {
  buildStagedInlinePlaceholder,
  buildStorageLayout,
  createDurableMailStagingStore,
  openDurableDatabase,
  type DurableMailStagingStore,
  type DurableStore,
} from '../storage';
import { createNodeBinaryFileStore, createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import type { SyncClock, SyncTimerHandle } from '../sync/types';
import { createPendingChangesEngine } from './engine';
import {
  MAIL_PENDING_ACTIONS,
  MAIL_QUEUE_ERROR_CODES,
  MAIL_SEND_AUTO_REPLAY_WINDOW_MS,
  ONLINE_ONLY_MAIL_ACTIONS,
  OnlineOnlyMailActionError,
  assertMailActionQueueable,
  confirmExpiredQueuedSend,
  confirmForegroundCalendarInviteSend,
  confirmManualCreateWithoutIdempotency,
  deriveStepIdempotencyKey,
  enqueueMailSnooze,
  enqueueMailTriageAction,
  enqueueOfflineDraftChain,
  enqueueSingleEventInvitationReply,
  isValidUuid,
  registerMailReplayRules,
  resolveScheduledSendNow,
  resolveScheduledSendReschedule,
  rewriteStagedInlinePlaceholders,
} from './mail-replay-rules';
import { createPendingChangesRegistry, UnregisteredPendingActionError } from './registry';
import type { QueueAuthSession } from './types';

function createFakeClock(initialIso = '2026-12-19T12:00:00.000Z') {
  let currentMs = Date.parse(initialIso);
  let nextId = 1;
  const timers = new Map<number, { runAt: number; callback: () => void }>();

  const clock: SyncClock = {
    now: () => currentMs,
    nowIso: () => new Date(currentMs).toISOString(),
    setTimeout: (callback, delayMs) => {
      const id = nextId++;
      timers.set(id, { runAt: currentMs + Math.max(0, delayMs), callback });
      return id as unknown as SyncTimerHandle;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as unknown as number);
    },
  };

  return {
    clock,
    advanceMs(ms: number) {
      currentMs += ms;
    },
  };
}

function createFakeAuthSession(instanceUrl = 'https://mail.example.test'): QueueAuthSession {
  const state: AuthSessionState = {
    status: 'signed_in',
    instanceUrl,
    familyId: 'fam_1',
    userId: 'usr_1',
    protocolStatus: 'compatible',
    capabilities: [
      MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY,
      MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY,
    ],
  };

  return {
    state,
    getAccessToken: async () => 'tok_valid',
    refreshSession: async () => ({
      status: 'ok',
      accessToken: 'tok_refreshed',
      accessExpiresAt: '2026-12-20T00:00:00.000Z',
    }),
    signOut: async () => undefined,
  };
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': status >= 400 ? 'application/problem+json' : 'application/json',
      ...headers,
    },
  });
}

describe('Wave 1 Mail Pending Changes replay rules (ADR-0036 / #1088)', () => {
  let tempDir: string;
  let durableStore: DurableStore;
  let stagingStore: DurableMailStagingStore;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mail-rules-'));
    const layout = buildStorageLayout(
      {
        persistentBaseDir: path.join(tempDir, 'persistent'),
        cacheBaseDir: path.join(tempDir, 'cache'),
      },
      { instanceUrl: 'https://mail.example.test', userId: 'usr_1' },
    );
    durableStore = await openDurableDatabase({
      dbPath: layout.durableDbPath,
      driver: createNodeSqliteDriver(),
    });
    stagingStore = createDurableMailStagingStore({
      durableStore,
      binaryFiles: createNodeBinaryFileStore(),
      pendingUploadsDir: layout.pendingUploadsDir,
      durableFilesDir: layout.durableFilesDir,
      automaticCacheDir: layout.automaticCacheDir,
    });
  });

  afterEach(async () => {
    await durableStore.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('registers written replay rules for all Wave 1 queueable Mail actions and refuses online-only actions', () => {
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => [
        MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY,
        MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY,
      ],
    });

    const expectedActions = Object.values(MAIL_PENDING_ACTIONS);
    for (const action of expectedActions) {
      const rule = registry.get(action);
      expect(rule).toBeDefined();
      expect(rule!.description.trim().length).toBeGreaterThan(10);
      expect(rule!.lateReplayPolicy.trim().length).toBeGreaterThan(10);
      expect(rule!.conflictPolicy.trim().length).toBeGreaterThan(10);
    }

    for (const onlineOnly of ONLINE_ONLY_MAIL_ACTIONS) {
      expect(registry.has(onlineOnly)).toBe(false);
      expect(() => registry.require(onlineOnly)).toThrow(UnregisteredPendingActionError);
      expect(() => assertMailActionQueueable(onlineOnly)).toThrow(OnlineOnlyMailActionError);
    }
  });

  it('derives distinct, deterministic, valid RFC 4122 UUID Idempotency-Key values per step', () => {
    const seed = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const createKey = deriveStepIdempotencyKey(seed, 'create');
    const sendKey = deriveStepIdempotencyKey(seed, 'send');
    const createKeyAgain = deriveStepIdempotencyKey(seed, 'create');

    expect(isValidUuid(createKey)).toBe(true);
    expect(isValidUuid(sendKey)).toBe(true);
    expect(createKey).toBe(createKeyAgain);
    expect(createKey).not.toBe(sendKey);
    expect(createKey).not.toBe(seed);
    expect(sendKey).not.toBe(seed);
  });

  it('queues mail triage actions with explicit snapshotted message_ids (never conversation_ids) and maps absolute states', async () => {
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => [],
    });

    const sentRequests: { url: string; body: Record<string, unknown> }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      sentRequests.push({ url, body });
      return jsonResponse({ message_ids: body.message_ids ?? [], moved: [] }, 200);
    };

    const engine = createPendingChangesEngine({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      registry,
      authSession: createFakeAuthSession(),
      fetchImpl,
    });

    await enqueueMailTriageAction(engine, {
      action: MAIL_PENDING_ACTIONS.MARK_READ,
      messageIds: ['msg_1', 'msg_2'],
    });
    await enqueueMailTriageAction(engine, {
      action: MAIL_PENDING_ACTIONS.STAR,
      messageIds: ['msg_1'],
    });
    await enqueueMailTriageAction(engine, {
      action: MAIL_PENDING_ACTIONS.MOVE,
      messageIds: ['msg_3'],
      destinationFolderId: 'mfl_work',
    });
    await enqueueMailTriageAction(engine, {
      action: MAIL_PENDING_ACTIONS.MARK_SPAM,
      messageIds: ['msg_4'],
    });
    await enqueueMailSnooze(engine, {
      messageIds: ['msg_5'],
      wakeAt: '2026-12-20T09:00:00.000Z',
    });

    // Rejects empty message_ids snapshot.
    await expect(
      enqueueMailTriageAction(engine, {
        action: MAIL_PENDING_ACTIONS.ARCHIVE,
        messageIds: [],
      }),
    ).rejects.toThrow(/message_ids/i);

    // Rejects any payload carrying conversation_ids.
    await expect(
      engine.enqueue({
        itemKey: 'mail_msg:msg_bad',
        entityType: 'mail_message',
        entityId: 'msg_bad',
        action: MAIL_PENDING_ACTIONS.ARCHIVE,
        payload: { messageIds: ['msg_bad'], conversationIds: ['thr_bad'] },
      }),
    ).resolves.toBeDefined();

    await engine.start();
    const snap = await engine.flush();
    await engine.stop();

    // The bad conversationIds item failed permanently while valid triage items all succeeded.
    expect(snap.counts.failed).toBe(1);
    expect(snap.items[0]?.lastErrorCode).toBe(MAIL_QUEUE_ERROR_CODES.CONVERSATION_IDS_FORBIDDEN);

    expect(sentRequests).toHaveLength(5);
    expect(sentRequests).toEqual(
      expect.arrayContaining([
        {
          url: 'https://mail.example.test/api/v1/mail/messages/actions',
          body: { action: 'mark_read', message_ids: ['msg_1', 'msg_2'] },
        },
        {
          url: 'https://mail.example.test/api/v1/mail/messages/actions',
          body: { action: 'flag', message_ids: ['msg_1'] },
        },
        {
          url: 'https://mail.example.test/api/v1/mail/messages/actions',
          body: {
            action: 'move',
            message_ids: ['msg_3'],
            destination_folder_id: 'mfl_work',
          },
        },
        {
          url: 'https://mail.example.test/api/v1/mail/messages/actions',
          body: { action: 'spam', message_ids: ['msg_4'] },
        },
        {
          url: 'https://mail.example.test/api/v1/mail/snoozes',
          body: { message_ids: ['msg_5'], wake_at: '2026-12-20T09:00:00.000Z' },
        },
      ]),
    );
    // Strict FIFO on shared itemKey mail_msg:msg_1: mark_read runs before flag.
    const markReadIndex = sentRequests.findIndex((r) => r.body.action === 'mark_read');
    const flagIndex = sentRequests.findIndex((r) => r.body.action === 'flag');
    expect(markReadIndex).toBeGreaterThanOrEqual(0);
    expect(flagIndex).toBeGreaterThan(markReadIndex);
    for (const req of sentRequests) {
      expect(req.body).not.toHaveProperty('conversation_ids');
    }
  });

  it('never auto-replays unconfirmed draft create when server lacks mail_draft_idempotency and surfaces capability notice', async () => {
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => [], // Older server without mail_draft_idempotency
    });

    let postCount = 0;
    const seenHeaders: Headers[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      postCount += 1;
      seenHeaders.push(new Headers(init?.headers));
      return jsonResponse({ id: 'drf_legacy_1', etag: '"e1"' }, 201, { ETag: '"e1"' });
    };

    const engine = createPendingChangesEngine({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      registry,
      authSession: createFakeAuthSession(),
      fetchImpl,
    });

    const chain = await enqueueOfflineDraftChain(engine, stagingStore, {
      localDraftId: 'local_legacy_1',
      draft: { account_id: 'mac_1', subject: 'Offline draft' },
      send: false,
    });

    await engine.start();
    const firstSnap = await engine.flush();
    expect(postCount).toBe(0);
    expect(firstSnap.counts.waitingUser).toBe(1);
    expect(firstSnap.items[0]?.lastErrorCode).toBe(
      MAIL_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_DRAFT_IDEMPOTENCY,
    );
    expect(firstSnap.items[0]?.lastError).toMatch(/Needs Outpost server .* or later/);

    // Explicit manual confirmation sends once without relying on Idempotency-Key.
    await confirmManualCreateWithoutIdempotency(engine, chain.createRecord.id);
    const secondSnap = await engine.flush();
    await engine.stop();

    expect(postCount).toBe(1);
    expect(seenHeaders[0]?.get('Idempotency-Key')).toBeNull();
    expect(secondSnap.counts.total).toBe(0);
    expect((await stagingStore.getDraftLink('local_legacy_1'))?.serverDraftId).toBe('drf_legacy_1');
  });

  it('refuses automatic retry of an interrupted draft create on a server lacking mail_draft_idempotency', async () => {
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => [],
    });

    const fakeClock = createFakeClock();
    let postCount = 0;
    const fetchImpl: typeof fetch = async () => {
      postCount += 1;
      throw new Error('simulated mid-flight disconnect');
    };

    const engine = createPendingChangesEngine({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      registry,
      authSession: createFakeAuthSession(),
      fetchImpl,
      clock: fakeClock.clock,
    });

    const chain = await enqueueOfflineDraftChain(engine, stagingStore, {
      localDraftId: 'local_legacy_interrupted',
      draft: { account_id: 'mac_1', subject: 'Do not duplicate' },
      send: false,
    });

    await engine.start();
    await engine.flush();
    expect(postCount).toBe(0);

    // User manually confirms once, and that request drops mid-flight.
    await confirmManualCreateWithoutIdempotency(engine, chain.createRecord.id);
    await engine.flush();
    expect(postCount).toBe(1);

    // Next automatic retry MUST NOT re-POST; it transitions to waiting_user.
    const nextSnap = await engine.flush({ ignoreBackoff: true });
    await engine.stop();

    expect(postCount).toBe(1);
    expect(nextSnap.counts.waitingUser).toBe(1);
    expect(nextSnap.items[0]?.lastErrorCode).toBe(
      MAIL_QUEUE_ERROR_CODES.UNCONFIRMED_CREATE_WITHOUT_IDEMPOTENCY,
    );
  });

  it('handles 404 on GET-before-PUT and 412 conflict on PUT cleanly without blocking other items', async () => {
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
    });

    await stagingStore.upsertDraftLink({
      localDraftId: 'local_deleted_404',
      serverDraftId: 'drf_gone',
      etag: null,
      etagTrusted: false,
    });

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.pathname === '/api/v1/mail/drafts/drf_gone') {
        return jsonResponse({ status: 404, code: 'not_found', detail: 'Draft not found.' }, 404);
      }
      if (method === 'PUT' && url.pathname === '/api/v1/mail/drafts/drf_conflict') {
        return jsonResponse(
          {
            status: 412,
            code: 'version_conflict',
            detail: 'Draft changed on another device',
            current_etag: '"v9"',
          },
          412,
        );
      }
      if (method === 'POST' && url.pathname === '/api/v1/mail/messages/actions') {
        return jsonResponse({ message_ids: ['msg_ok'], moved: [] }, 200);
      }
      return jsonResponse({ detail: 'unexpected' }, 500);
    };

    const engine = createPendingChangesEngine({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      registry,
      authSession: createFakeAuthSession(),
      fetchImpl,
    });

    await engine.enqueue({
      itemKey: 'mail_draft:local_deleted_404',
      entityType: 'mail_draft',
      entityId: 'local_deleted_404',
      action: MAIL_PENDING_ACTIONS.DRAFT_UPDATE,
      payload: {
        localDraftId: 'local_deleted_404',
        draft: { account_id: 'mac_1', subject: 'Gone' },
      },
    });
    await engine.enqueue({
      itemKey: 'mail_draft:drf_conflict',
      entityType: 'mail_draft',
      entityId: 'drf_conflict',
      action: MAIL_PENDING_ACTIONS.DRAFT_UPDATE,
      ifMatch: '"v1-stale"',
      payload: {
        serverDraftId: 'drf_conflict',
        draft: { account_id: 'mac_1', subject: 'Stale' },
      },
    });
    await enqueueMailTriageAction(engine, {
      action: MAIL_PENDING_ACTIONS.PIN,
      messageIds: ['msg_ok'],
    });

    await engine.start();
    const snap = await engine.flush();
    await engine.stop();

    expect(snap.counts.failed).toBe(1);
    expect(snap.counts.conflict).toBe(1);
    expect(snap.counts.total).toBe(2);
    expect(snap.items.find((i) => i.entityId === 'local_deleted_404')?.lastErrorCode).toBe(
      'not_found',
    );
    expect(snap.items.find((i) => i.entityId === 'drf_conflict')?.lastErrorCode).toBe(
      'version_conflict',
    );
  });

  it('treats replayed draft create as draft-ID-known/ETag-unknown and GETs fresh ETag before PUT', async () => {
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
    });

    const fakeClock = createFakeClock();
    const calls: string[] = [];
    let createAttempt = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      calls.push(`${method} ${new URL(url).pathname} if-match=${headers.get('If-Match') ?? '-'}`);

      if (method === 'POST' && url.endsWith('/api/v1/mail/drafts')) {
        createAttempt += 1;
        if (createAttempt === 1) {
          // Simulate mid-flight disconnect after server already committed.
          throw new Error('simulated mid-flight network drop');
        }
        // Replayed POST returns creation-time copy with stale ETag `"v1"`.
        return jsonResponse({ id: 'drf_42', etag: '"v1"' }, 201, { ETag: '"v1"' });
      }
      if (method === 'GET' && url.endsWith('/api/v1/mail/drafts/drf_42')) {
        return jsonResponse({ id: 'drf_42', etag: '"v3-fresh"' }, 200, { ETag: '"v3-fresh"' });
      }
      if (method === 'PUT' && url.endsWith('/api/v1/mail/drafts/drf_42')) {
        expect(headers.get('If-Match')).toBe('"v3-fresh"');
        return jsonResponse({ id: 'drf_42', etag: '"v4"' }, 200, { ETag: '"v4"' });
      }
      return jsonResponse({ detail: 'unexpected' }, 500);
    };

    const engine = createPendingChangesEngine({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      registry,
      authSession: createFakeAuthSession(),
      fetchImpl,
      clock: fakeClock.clock,
    });

    const chain = await enqueueOfflineDraftChain(engine, stagingStore, {
      localDraftId: 'local_replay_etag',
      draft: { account_id: 'mac_1', subject: 'Initial' },
      send: false,
    });
    await engine.enqueue({
      itemKey: chain.itemKey,
      entityType: 'mail_draft',
      entityId: 'local_replay_etag',
      action: MAIL_PENDING_ACTIONS.DRAFT_UPDATE,
      payload: {
        localDraftId: 'local_replay_etag',
        draft: { account_id: 'mac_1', subject: 'Updated offline' },
      },
    });

    await engine.start();
    // First attempt fails transiently; flush with ignoreBackoff replays create, then GETs ETag before PUT.
    await engine.flush();
    const finalSnap = await engine.flush({ ignoreBackoff: true });
    await engine.stop();

    expect(finalSnap.counts.total).toBe(0);
    expect(calls).toEqual([
      'POST /api/v1/mail/drafts if-match=-',
      'POST /api/v1/mail/drafts if-match=-',
      'GET /api/v1/mail/drafts/drf_42 if-match=-',
      'PUT /api/v1/mail/drafts/drf_42 if-match="v3-fresh"',
    ]);
  });

  it('flushes staged inline images, rewrites body_html placeholders, PUTs draft, and sends with distinct step UUIDs', async () => {
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
    });

    const localDraftId = 'local_inline_1';
    const staged = await stagingStore.stageAttachment({
      id: 'stg_photo_1',
      draftLocalKey: localDraftId,
      filename: 'sunset.jpg',
      contentType: 'image/jpeg',
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      isInline: true,
    });
    const placeholder = buildStagedInlinePlaceholder('stg_photo_1');
    expect(staged.placeholderId).toBe(placeholder);

    const seenKeys: { step: string; key: string | null }[] = [];
    let putBodyHtml = '';

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);

      if (method === 'POST' && url.pathname === '/api/v1/mail/drafts') {
        seenKeys.push({ step: 'create', key: headers.get('Idempotency-Key') });
        return jsonResponse({ id: 'drf_img_1', etag: '"e1"' }, 201, { ETag: '"e1"' });
      }
      if (method === 'POST' && url.pathname === '/api/v1/mail/drafts/drf_img_1/attachments') {
        expect(url.searchParams.get('inline')).toBe('true');
        expect(url.searchParams.get('name')).toBe('sunset.jpg');
        expect(headers.get('Content-Type')).toBe('image/jpeg');
        return jsonResponse(
          {
            id: 'att_img_1',
            filename: 'sunset.jpg',
            content_type: 'image/jpeg',
            size_bytes: 4,
            inline: true,
            content_url: '/api/v1/mail/drafts/drf_img_1/attachments/att_img_1',
          },
          201,
        );
      }
      if (method === 'PUT' && url.pathname === '/api/v1/mail/drafts/drf_img_1') {
        const parsed = JSON.parse(String(init?.body)) as { body_html: string };
        putBodyHtml = parsed.body_html;
        return jsonResponse({ id: 'drf_img_1', etag: '"e2"' }, 200, { ETag: '"e2"' });
      }
      if (method === 'POST' && url.pathname === '/api/v1/mail/drafts/drf_img_1/send') {
        seenKeys.push({ step: 'send', key: headers.get('Idempotency-Key') });
        return jsonResponse({ id: 'obx_1', status: 'queued' }, 202);
      }
      return jsonResponse({ detail: `unexpected ${method} ${url.pathname}` }, 500);
    };

    const engine = createPendingChangesEngine({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      registry,
      authSession: createFakeAuthSession(),
      fetchImpl,
    });

    await enqueueOfflineDraftChain(engine, stagingStore, {
      localDraftId,
      draft: {
        account_id: 'mac_1',
        to: [{ address: 'bob@example.test' }],
        subject: 'Inline photo',
        body_html: `<p>See photo: <img src="${placeholder}"></p>`,
      },
      send: true,
    });

    await engine.start();
    const snap = await engine.flush();
    await engine.stop();

    expect(snap.counts.total).toBe(0);
    expect(putBodyHtml).toBe(
      '<p>See photo: <img src="/api/v1/mail/drafts/drf_img_1/attachments/att_img_1"></p>',
    );
    expect(seenKeys).toHaveLength(2);
    expect(isValidUuid(seenKeys[0]!.key!)).toBe(true);
    expect(isValidUuid(seenKeys[1]!.key!)).toBe(true);
    expect(seenKeys[0]!.key).not.toBe(seenKeys[1]!.key);
    expect(await stagingStore.listStagedAttachmentsForDraft(localDraftId)).toEqual([]);
  });

  it('transitions queued sends >=24h old to waiting_user and reuses recorded serverDraftId on manual re-confirm', async () => {
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
    });

    const fakeClock = createFakeClock('2026-12-19T10:00:00.000Z');
    const calls: string[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url.pathname}`);
      if (method === 'POST' && url.pathname === '/api/v1/mail/drafts/drf_existing_99/send') {
        return jsonResponse({ id: 'obx_99', status: 'queued' }, 202);
      }
      return jsonResponse({ detail: 'unexpected' }, 500);
    };

    const engine = createPendingChangesEngine({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      registry,
      authSession: createFakeAuthSession(),
      fetchImpl,
      clock: fakeClock.clock,
    });

    await stagingStore.upsertDraftLink({
      localDraftId: 'local_old_send',
      serverDraftId: 'drf_existing_99',
      etag: '"v2"',
      etagTrusted: true,
    });

    const sendRecord = await engine.enqueue({
      itemKey: 'mail_draft:local_old_send',
      entityType: 'mail_draft',
      entityId: 'local_old_send',
      action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
      payload: { localDraftId: 'local_old_send' },
    });

    // Advance past the 24-hour auto-replay window before starting the engine.
    fakeClock.advanceMs(MAIL_SEND_AUTO_REPLAY_WINDOW_MS + 60_000);

    await engine.start();
    const expiredSnap = await engine.flush();
    expect(calls).toEqual([]);
    expect(expiredSnap.counts.waitingUser).toBe(1);
    expect(expiredSnap.items[0]?.lastErrorCode).toBe(MAIL_QUEUE_ERROR_CODES.SEND_EXPIRED_24H);

    // User manually re-confirms: reuses recorded serverDraftId with zero duplicate draft creation.
    await confirmExpiredQueuedSend(engine, sendRecord.id, fakeClock.clock.nowIso());
    const finalSnap = await engine.flush();
    await engine.stop();

    expect(finalSnap.counts.total).toBe(0);
    expect(calls).toEqual(['POST /api/v1/mail/drafts/drf_existing_99/send']);
  });

  it('transitions late scheduled send ErrScheduleTimePassed to waiting_user and supports Send now or Reschedule', async () => {
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
    });

    const sentBodies: unknown[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      const parsed = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      sentBodies.push(parsed);
      if (parsed?.deliver_at === '2026-12-19T08:00:00.000Z') {
        return jsonResponse(
          {
            status: 422,
            code: 'mail_schedule_time_passed',
            detail: 'Pick a time in the future.',
          },
          422,
        );
      }
      return jsonResponse({ id: 'obx_sched', status: 'queued' }, 202);
    };

    const engine = createPendingChangesEngine({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      registry,
      authSession: createFakeAuthSession(),
      fetchImpl,
    });

    const rec1 = await engine.enqueue({
      itemKey: 'mail_draft:drf_sched_1',
      entityType: 'mail_draft',
      entityId: 'drf_sched_1',
      action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
      payload: {
        serverDraftId: 'drf_sched_1',
        deliverAt: '2026-12-19T08:00:00.000Z',
      },
    });
    const rec2 = await engine.enqueue({
      itemKey: 'mail_draft:drf_sched_2',
      entityType: 'mail_draft',
      entityId: 'drf_sched_2',
      action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
      payload: {
        serverDraftId: 'drf_sched_2',
        deliverAt: '2026-12-19T08:00:00.000Z',
      },
    });

    await engine.start();
    const waitingSnap = await engine.flush();
    expect(waitingSnap.counts.waitingUser).toBe(2);
    expect(waitingSnap.items.every((i) => i.lastErrorCode === 'mail_schedule_time_passed')).toBe(
      true,
    );

    await resolveScheduledSendNow(engine, rec1.id);
    await resolveScheduledSendReschedule(engine, rec2.id, '2026-12-20T15:00:00.000Z');
    const doneSnap = await engine.flush();
    await engine.stop();

    expect(doneSnap.counts.total).toBe(0);
    expect(sentBodies).toContainEqual(null);
    expect(sentBodies).toContainEqual({ deliver_at: '2026-12-20T15:00:00.000Z' });
  });

  it('refuses automatic replay for drafts carrying calendar_invite and requires explicit foreground confirmation (ADR-0036)', async () => {
    let appState: ForegroundAppState = 'background';
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
      getAppState: () => appState,
    });

    let sendCalls = 0;
    const fetchImpl: typeof fetch = async () => {
      sendCalls += 1;
      return jsonResponse({ id: 'obx_cal', status: 'queued' }, 202);
    };

    const engine = createPendingChangesEngine({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      registry,
      authSession: createFakeAuthSession(),
      fetchImpl,
    });

    const record = await engine.enqueue({
      itemKey: 'mail_draft:drf_cal_1',
      entityType: 'mail_draft',
      entityId: 'drf_cal_1',
      action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
      payload: {
        serverDraftId: 'drf_cal_1',
        hasCalendarInvite: true,
      },
    });

    await engine.start();
    const bgSnap = await engine.flush();
    expect(sendCalls).toBe(0);
    expect(bgSnap.counts.waitingUser).toBe(1);
    expect(bgSnap.items[0]?.lastErrorCode).toBe(
      MAIL_QUEUE_ERROR_CODES.CALENDAR_INVITE_REQUIRES_FOREGROUND_CONFIRMATION,
    );

    // Attempting foreground confirm while still in background throws and refuses to send.
    await expect(
      confirmForegroundCalendarInviteSend(engine, record.id, () => appState),
    ).rejects.toThrow(/foreground/i);
    expect(sendCalls).toBe(0);

    // Even switching to foreground without explicit user confirmation still does not auto-send.
    appState = 'foreground';
    await engine.flush();
    expect(sendCalls).toBe(0);

    // Explicit foreground confirmation unlocks sending.
    await confirmForegroundCalendarInviteSend(engine, record.id, () => appState);
    const doneSnap = await engine.flush();
    await engine.stop();

    expect(sendCalls).toBe(1);
    expect(doneSnap.counts.total).toBe(0);
  });

  it('gates single-event invitation replies on mail_invitation_idempotency and rejects recurring invites', async () => {
    let capabilities: string[] = [];
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => capabilities,
    });

    const requests: { url: string; key: string | null; body: unknown }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      requests.push({
        url: typeof input === 'string' ? input : input.toString(),
        key: headers.get('Idempotency-Key'),
        body: JSON.parse(String(init?.body ?? '{}')),
      });
      return jsonResponse({ invitation: { status: 'accepted' } }, 200);
    };

    const engine = createPendingChangesEngine({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      registry,
      authSession: createFakeAuthSession(),
      fetchImpl,
    });

    await expect(
      enqueueSingleEventInvitationReply(engine, {
        messageId: 'msg_rec',
        status: 'accepted',
        isRecurring: true as unknown as false,
      }),
    ).rejects.toThrow(/recurring/i);

    const record = await enqueueSingleEventInvitationReply(engine, {
      messageId: 'msg_inv_1',
      status: 'accepted',
      calendarId: 'cal_1',
    });

    await engine.start();
    const gatedSnap = await engine.flush();
    expect(requests).toEqual([]);
    expect(gatedSnap.counts.waitingUser).toBe(1);
    expect(gatedSnap.items[0]?.lastErrorCode).toBe(
      MAIL_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_INVITATION_IDEMPOTENCY,
    );
    expect(gatedSnap.items[0]?.lastError).toMatch(/Needs Outpost server .* or later/);

    // Once capability is advertised, retry sends with valid UUID Idempotency-Key.
    capabilities = [MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY];
    await engine.retryItem(record.id);
    const doneSnap = await engine.flush();
    await engine.stop();

    expect(doneSnap.counts.total).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(
      'https://mail.example.test/api/v1/mail/messages/msg_inv_1/invitation/response',
    );
    expect(isValidUuid(requests[0]!.key!)).toBe(true);
    expect(requests[0]?.body).toEqual({ status: 'accepted', calendar_id: 'cal_1' });
  });

  it('rewrites multiple staged inline placeholders cleanly without regex mangling', () => {
    const html = '<p><img src="outpost-staged://stg_a"><img src="outpost-staged://stg_b"></p>';
    const rewritten = rewriteStagedInlinePlaceholders(html, [
      {
        id: 'stg_a',
        draftLocalKey: 'd1',
        pendingChangeId: null,
        placeholderId: 'outpost-staged://stg_a',
        localRelPath: 'mail-attachments/d1/stg_a.jpg',
        absolutePath: '/tmp/stg_a.jpg',
        filename: 'a.jpg',
        contentType: 'image/jpeg',
        byteSize: 10,
        isInline: true,
        width: null,
        height: null,
        serverDraftId: 'drf_1',
        serverAttachmentId: 'att_1',
        serverContentUrl: '/api/v1/mail/drafts/drf_1/attachments/att_1',
        status: 'uploaded',
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
      },
      {
        id: 'stg_b',
        draftLocalKey: 'd1',
        pendingChangeId: null,
        placeholderId: 'outpost-staged://stg_b',
        localRelPath: 'mail-attachments/d1/stg_b.png',
        absolutePath: '/tmp/stg_b.png',
        filename: 'b.png',
        contentType: 'image/png',
        byteSize: 20,
        isInline: true,
        width: null,
        height: null,
        serverDraftId: 'drf_1',
        serverAttachmentId: 'att_2',
        serverContentUrl: '/api/v1/mail/drafts/drf_1/attachments/att_2',
        status: 'uploaded',
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
      },
    ]);
    expect(rewritten).toBe(
      '<p><img src="/api/v1/mail/drafts/drf_1/attachments/att_1"><img src="/api/v1/mail/drafts/drf_1/attachments/att_2"></p>',
    );
  });

  it('retries PUT on DRAFT_SEND after a 503 failure without skipping PUT or re-uploading staged attachments (Spec #8)', async () => {
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
    });

    const localDraftId = 'local_drf_retry_put_503';
    const stagedInline = await stagingStore.stageAttachment({
      id: 'stg_retry_img',
      draftLocalKey: localDraftId,
      filename: 'photo.jpg',
      contentType: 'image/jpeg',
      bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
      isInline: true,
    });
    const stagedDoc = await stagingStore.stageAttachment({
      id: 'stg_retry_pdf',
      draftLocalKey: localDraftId,
      filename: 'notes.pdf',
      contentType: 'application/pdf',
      bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      isInline: false,
    });

    const uploadCalls: string[] = [];
    const putBodies: unknown[] = [];
    let putAttempts = 0;
    let sendCalls = 0;

    const engine = createPendingChangesEngine({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      registry,
      authSession: createFakeAuthSession(),
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'POST' && url.endsWith('/api/v1/mail/drafts')) {
          return jsonResponse({ id: 'drf_503', etag: '"drf-v1"' }, 201, { ETag: '"drf-v1"' });
        }
        if (method === 'POST' && url.includes('/api/v1/mail/drafts/drf_503/attachments')) {
          uploadCalls.push(url);
          const idx = uploadCalls.length;
          return jsonResponse(
            {
              id: `att_${idx}`,
              content_url: `/api/v1/mail/drafts/drf_503/attachments/att_${idx}`,
            },
            201,
          );
        }
        if (method === 'PUT' && url.endsWith('/api/v1/mail/drafts/drf_503')) {
          putAttempts += 1;
          putBodies.push(JSON.parse(String(init?.body ?? '{}')));
          if (putAttempts === 1) {
            return jsonResponse({ code: 'unavailable', detail: 'Temporary outage' }, 503);
          }
          return jsonResponse({ id: 'drf_503', etag: '"drf-v2"' }, 200, { ETag: '"drf-v2"' });
        }
        if (method === 'POST' && url.endsWith('/api/v1/mail/drafts/drf_503/send')) {
          sendCalls += 1;
          return jsonResponse({ id: 'obx_503', status: 'queued' }, 200);
        }
        throw new Error(`Unexpected request: ${method} ${url}`);
      },
    });

    await engine.start();
    await enqueueOfflineDraftChain(engine, stagingStore, {
      localDraftId,
      draft: {
        account_id: 'acc_1',
        to: [{ address: 'bob@example.test' }],
        subject: 'Retry PUT check',
        body_html: `<p><img src="${stagedInline.placeholderId}"></p>`,
      },
      send: true,
    });

    // Attempt 1: create succeeds, both attachments upload, PUT fails with 503.
    const afterFirstFlush = await engine.flush();
    expect(uploadCalls).toHaveLength(2);
    expect(putAttempts).toBe(1);
    expect(sendCalls).toBe(0);
    expect(afterFirstFlush.counts.total).toBe(1);
    // Staged bytes must remain intact until PUT succeeds.
    expect(await stagingStore.readStagedAttachmentBytes(stagedInline.id)).not.toBeNull();
    expect(await stagingStore.readStagedAttachmentBytes(stagedDoc.id)).not.toBeNull();

    // Attempt 2: MUST NOT re-upload, MUST retry PUT with rewritten URLs & attachments,
    // delete staged bytes after PUT succeeds, and only then call POST /send.
    const afterSecondFlush = await engine.flush({ ignoreBackoff: true });
    await engine.stop();

    expect(afterSecondFlush.counts.total).toBe(0);
    expect(uploadCalls).toHaveLength(2);
    expect(putAttempts).toBe(2);
    expect(sendCalls).toBe(1);

    const lastPut = putBodies[1] as { body_html: string; attachments: { id: string }[] };
    expect(lastPut.body_html).not.toContain('outpost-staged://');
    expect(lastPut.body_html).toContain('/api/v1/mail/drafts/drf_503/attachments/att_1');
    expect(lastPut.attachments).toEqual([{ id: 'att_2' }]);
    expect(await stagingStore.listStagedAttachmentsForDraft(localDraftId)).toEqual([]);
  });
});
