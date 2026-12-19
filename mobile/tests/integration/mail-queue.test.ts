import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { requireData, type components } from '@outpost/api-client';

import { createMemoryAuthStoreBridge } from '../../modules/outpost-auth-store/src/memory-bridge';
import { MOBILE_CAPABILITIES } from '../../src/auth/capabilities';
import type {
  AuthSessionState,
  ForegroundAppState,
  RefreshTokenResult,
} from '../../src/core/contracts';
import {
  MAIL_PENDING_ACTIONS,
  MAIL_QUEUE_ERROR_CODES,
  MAIL_SEND_AUTO_REPLAY_WINDOW_MS,
  confirmExpiredQueuedSend,
  confirmForegroundCalendarInviteSend,
  createPendingChangesEngine,
  createPendingChangesRegistry,
  enqueueMailTriageAction,
  enqueueOfflineDraftChain,
  enqueueSingleEventInvitationReply,
  isValidUuid,
  registerMailReplayRules,
  resolveScheduledSendNow,
} from '../../src/queue';
import {
  CacheProjectionError,
  buildStagedInlinePlaceholder,
  createDurableMailStagingStore,
  openMobileStorage,
} from '../../src/storage';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../../src/storage/node-sqlite-adapter';
import {
  connectMobileSseStream,
  type SyncAuthSession,
  type SyncClock,
  type SyncTimerHandle,
} from '../../src/sync';
import {
  assertSingleSmtpDelivery,
  connectFakeMailAccount,
  createTempMobileStorageRoots,
  startTestOutpostServer,
  waitForMailOutboxTerminal,
  type FakeMailSmtpMessage,
  type TestMobileSession,
  type TestOutpostServer,
} from './harness';

// Valid 1x1 pixel PNG (67 bytes) so Go's http.DetectContentType and png.DecodeConfig accept it.
const TINY_VALID_PNG_BYTES = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  ),
);

function createManualClock(initialMs = Date.now()) {
  let currentMs = initialMs;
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

function createSignedInAuthSession(
  baseUrl: string,
  session: TestMobileSession,
  capabilities: readonly string[] = [
    MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY,
    MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY,
  ],
): SyncAuthSession {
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

  let state: AuthSessionState = {
    status: 'signed_in',
    instanceUrl: baseUrl,
    familyId: session.familyId,
    userId: session.userId,
    protocolStatus: 'compatible',
    capabilities,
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
      if (result.status === 'ok') {
        return {
          status: 'ok',
          accessToken: result.accessToken,
          accessExpiresAt: result.accessExpiresAt,
        };
      }
      return {
        status: 'transient_error',
        error: new Error(result.status),
      };
    },
    async signOut() {
      await bridge.clearCredentials();
      state = { status: 'signed_out', reason: 'user_sign_out' };
    },
  };
}

/**
 * Triggers a Mail Account sync and waits event-driven over the live Mail SSE stream
 * until `predicate` returns a truthy result, with zero sleeps or polling timers.
 */
async function syncAccountAndWaitFor<T>(
  server: TestOutpostServer,
  session: TestMobileSession,
  accountId: string,
  predicate: () => Promise<T | null>,
  signal?: AbortSignal,
): Promise<T> {
  const streamAbort = new AbortController();
  const combinedSignal = signal
    ? AbortSignal.any([signal, streamAbort.signal])
    : streamAbort.signal;

  let settled = false;
  let checking = false;
  let recheckQueued = false;
  let resolveFound!: (value: T) => void;
  let rejectFound!: (error: unknown) => void;
  const foundPromise = new Promise<T>((resolve, reject) => {
    resolveFound = resolve;
    rejectFound = reject;
  });

  const finishSuccess = (value: T) => {
    if (settled) {
      return;
    }
    settled = true;
    streamAbort.abort();
    resolveFound(value);
  };

  const finishError = (error: unknown) => {
    if (settled) {
      return;
    }
    settled = true;
    streamAbort.abort();
    rejectFound(error);
  };

  const check = () => {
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
          const result = await predicate();
          if (result !== null) {
            finishSuccess(result);
            return;
          }
          if (!recheckQueued) {
            return;
          }
        }
      } catch (error) {
        finishError(error);
      } finally {
        checking = false;
      }
    })();
  };

  let syncTriggered = false;
  const streamPromise = connectMobileSseStream({
    instanceUrl: server.baseUrl,
    accessToken: session.accessToken,
    signal: combinedSignal,
    pillars: ['mail'],
    onOpen() {
      if (!syncTriggered) {
        syncTriggered = true;
        void session.apiClient
          .POST('/api/v1/mail/accounts/{id}/sync', {
            params: { path: { id: accountId } },
          })
          .then((res) => {
            if (res.response.status !== 202) {
              finishError(
                new Error(
                  `POST /api/v1/mail/accounts/${accountId}/sync failed (${res.response.status})`,
                ),
              );
              return;
            }
            check();
          })
          .catch(finishError);
      } else {
        check();
      }
    },
    onEvent() {
      check();
    },
  }).then(
    (outcome) => {
      if (!settled) {
        finishError(
          new Error(`Mail SSE stream ended before condition met (${outcome.kind}):\n${server.logs()}`),
        );
      }
    },
    (error) => {
      finishError(error);
    },
  );

  try {
    return await foundPromise;
  } finally {
    streamAbort.abort();
    await streamPromise;
  }
}

/**
 * Waits event-driven over the live Mail SSE stream until `fakeMail.smtpMessages()`
 * contains at least `expectedCount` messages AND no pending Mail Outbox rows remain.
 */
async function waitForSmtpCountSettled(
  server: TestOutpostServer,
  session: TestMobileSession,
  expectedCount: number,
  signal?: AbortSignal,
): Promise<FakeMailSmtpMessage[]> {
  assert.ok(server.fakeMail, 'expected fakeMail server');
  const fakeMail = server.fakeMail;
  const streamAbort = new AbortController();
  const combinedSignal = signal
    ? AbortSignal.any([signal, streamAbort.signal])
    : streamAbort.signal;

  let settled = false;
  let checking = false;
  let recheckQueued = false;
  let resolveMessages!: (messages: FakeMailSmtpMessage[]) => void;
  let rejectMessages!: (error: unknown) => void;
  const promise = new Promise<FakeMailSmtpMessage[]>((resolve, reject) => {
    resolveMessages = resolve;
    rejectMessages = reject;
  });

  const finishSuccess = (messages: FakeMailSmtpMessage[]) => {
    if (settled) {
      return;
    }
    settled = true;
    streamAbort.abort();
    resolveMessages(messages);
  };

  const finishError = (error: unknown) => {
    if (settled) {
      return;
    }
    settled = true;
    streamAbort.abort();
    rejectMessages(error);
  };

  const check = () => {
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
          const [messages, outboxRes] = await Promise.all([
            fakeMail.smtpMessages(),
            session.apiClient.GET('/api/v1/mail/outbox'),
          ]);
          const pendingOutbox = outboxRes.data?.items ?? [];
          if (messages.length >= expectedCount && pendingOutbox.length === 0) {
            finishSuccess(messages);
            return;
          }
          if (!recheckQueued) {
            return;
          }
        }
      } catch (error) {
        finishError(error);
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
      check();
    },
    onEvent() {
      check();
    },
  }).then(
    (outcome) => {
      if (!settled) {
        finishError(
          new Error(`Mail SSE stream ended waiting for SMTP count ${expectedCount} (${outcome.kind})`),
        );
      }
    },
    (error) => {
      finishError(error);
    },
  );

  try {
    return await promise;
  } finally {
    streamAbort.abort();
    await streamPromise;
  }
}

function buildSingleEventInviteRawEmail(params: {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly messageId: string;
  readonly uid: string;
}): string {
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Outpost Integration Test//EN',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    `UID:${params.uid}`,
    'DTSTAMP:20261219T120000Z',
    'SEQUENCE:0',
    'DTSTART:20270515T150000Z',
    'DTEND:20270515T160000Z',
    `SUMMARY:${params.subject}`,
    `ORGANIZER;CN=Organizer:mailto:${params.from}`,
    `ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${params.to}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  return [
    `From: Organizer <${params.from}>`,
    `To: Alice <${params.to}>`,
    `Subject: ${params.subject}`,
    'Date: Sat, 19 Dec 2026 12:00:00 +0000',
    `Message-ID: <${params.messageId}>`,
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="inv-alt"',
    '',
    '--inv-alt',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Please join this meeting.',
    '--inv-alt',
    'Content-Type: text/calendar; charset=utf-8; method=REQUEST',
    '',
    ics,
    '--inv-alt--',
    '',
  ].join('\r\n');
}

describe('Wave 1 Mail Pending Changes integration against live outpost + outpost-fakemail (#1088)', () => {
  it('delivers exact-once SMTP message across simulated retries and mid-flight disconnects', async (t) => {
    const server = await startTestOutpostServer({ fakeMail: true, signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const fakeMail = server.fakeMail!;
    const session = await server.bootstrapMobileSession({
      email: 'send-exact-once@example.test',
      username: 'sendexactonce',
    });
    const account = await connectFakeMailAccount(session, fakeMail);
    const storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(() => storage.close());

    const stagingStore = createDurableMailStagingStore({
      durableStore: storage.durable,
      binaryFiles: createNodeBinaryFileStore(),
      pendingUploadsDir: storage.layout.pendingUploadsDir,
      durableFilesDir: storage.layout.durableFilesDir,
      automaticCacheDir: storage.layout.automaticCacheDir,
    });

    const draft = requireData(
      await session.apiClient.POST('/api/v1/mail/drafts', {
        body: {
          account_id: account.id,
          to: [{ address: 'bob@recipient.example', name: 'Bob' }],
          subject: 'Exact-once disconnect proof',
          body_html: '<p>Delivered once across retries.</p>',
          body_text: 'Delivered once across retries.',
        },
      }),
    );

    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore: storage.durable,
      stagingStore,
      getCapabilities: () => [
        MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY,
        MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY,
      ],
    });

    let sendAttempts = 0;
    const seenSendKeys: string[] = [];
    let recordedOutboxId: string | null = null;
    const flakyFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (init?.method === 'POST' && url.endsWith(`/api/v1/mail/drafts/${draft.id}/send`)) {
        sendAttempts += 1;
        const key = new Headers(init.headers).get('Idempotency-Key');
        assert.ok(key && isValidUuid(key), 'Expected valid UUID Idempotency-Key on /send');
        seenSendKeys.push(key);
        const realResp = await fetch(input, init);
        const cloned = realResp.clone();
        const body = (await cloned.json()) as { id?: string };
        if (body.id) {
          recordedOutboxId = body.id;
        }
        if (sendAttempts === 1) {
          // Server ALREADY committed the Outbox entry; simulate mid-flight drop before response arrives!
          throw new Error('simulated mid-flight TCP reset after server commit');
        }
        return realResp;
      }
      return fetch(input, init);
    };

    const clock = createManualClock();
    const engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createSignedInAuthSession(server.baseUrl, session),
      fetchImpl: flakyFetch,
      clock: clock.clock,
    });
    t.after(() => engine.stop());

    await engine.enqueue({
      itemKey: `mail_draft:${draft.id}`,
      entityType: 'mail_draft',
      entityId: draft.id,
      action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
      ifMatch: draft.etag,
      payload: { serverDraftId: draft.id },
    });

    await engine.start();
    const afterDrop = await engine.flush();
    assert.equal(sendAttempts, 1);
    assert.equal(afterDrop.counts.waitingRetry, 1);

    // Retry replays the exact same Idempotency-Key UUID and succeeds cleanly.
    const afterRetry = await engine.flush({ ignoreBackoff: true });
    assert.equal(sendAttempts, 2);
    assert.equal(seenSendKeys[0], seenSendKeys[1]);
    assert.equal(afterRetry.counts.total, 0);
    assert.ok(recordedOutboxId, 'Expected recorded Outbox ID from /send');

    const terminal = await waitForMailOutboxTerminal(server, session, recordedOutboxId, {
      signal: t.signal,
    });
    assert.equal(terminal.status, 'sent');

    await assertSingleSmtpDelivery(fakeMail, {
      from: fakeMail.username,
      to: ['bob@recipient.example'],
      subject: 'Exact-once disconnect proof',
      bodyContains: 'Delivered once across retries.',
    });
  });

  it('queued archive on a thread with a newly arrived reply archives ONLY snapshotted message_ids', async (t) => {
    const server = await startTestOutpostServer({ fakeMail: true, signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const fakeMail = server.fakeMail!;
    const session = await server.bootstrapMobileSession({
      email: 'archive-snapshot@example.test',
      username: 'archivesnap',
    });
    const account = await connectFakeMailAccount(session, fakeMail);

    // Deliver initial message to INBOX and sync it into Outpost.
    await fakeMail.deliverMessage({
      from: 'carol@partner.example',
      to: [fakeMail.username],
      subject: 'Quarterly review thread',
      body: 'Initial thread message.',
      headers: {
        'Message-ID': '<thread-root-1088@partner.example>',
      },
      date: '2026-12-19T10:00:00Z',
    });

    // Sync into Outpost and wait event-driven for Inbox + Archive folders and the initial message.
    const { inboxFolder, archiveFolder, rootMsg } = await syncAccountAndWaitFor<{
      readonly inboxFolder: components['schemas']['MailFolderResource'];
      readonly archiveFolder: components['schemas']['MailFolderResource'];
      readonly rootMsg: components['schemas']['MailMessageSummary'];
    }>(
      server,
      session,
      account.id,
      async () => {
        const foldersRes = await session.apiClient.GET('/api/v1/mail/folders', {
          params: { query: { account_id: account.id } },
        });
        const inbox = foldersRes.data?.items?.find((f) => f.role === 'inbox');
        const archive = foldersRes.data?.items?.find((f) => f.role === 'archive');
        if (!inbox || !archive) {
          return null;
        }
        const res = await session.apiClient.GET('/api/v1/mail/messages', {
          params: { query: { folder_id: inbox.id } },
        });
        const msg = res.data?.items?.find((m) => m.subject === 'Quarterly review thread');
        return msg ? { inboxFolder: inbox, archiveFolder: archive, rootMsg: msg } : null;
      },
      t.signal,
    );

    const storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(() => storage.close());

    const stagingStore = createDurableMailStagingStore({
      durableStore: storage.durable,
      binaryFiles: createNodeBinaryFileStore(),
      pendingUploadsDir: storage.layout.pendingUploadsDir,
      durableFilesDir: storage.layout.durableFilesDir,
      automaticCacheDir: storage.layout.automaticCacheDir,
    });
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore: storage.durable,
      stagingStore,
      getCapabilities: () => [],
    });

    const engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createSignedInAuthSession(server.baseUrl, session),
    });
    t.after(() => engine.stop());

    // Queue offline archive snapshotting ONLY rootMsg.id (engine not started yet).
    await enqueueMailTriageAction(engine, {
      action: MAIL_PENDING_ACTIONS.ARCHIVE,
      messageIds: [rootMsg.id],
    });

    // While mobile is offline, a new reply arrives in the SAME conversation!
    await fakeMail.deliverMessage({
      from: 'carol@partner.example',
      to: [fakeMail.username],
      subject: 'Re: Quarterly review thread',
      body: 'Urgent newly arrived reply that must stay in Inbox!',
      headers: {
        'Message-ID': '<thread-reply-1088@partner.example>',
        'In-Reply-To': '<thread-root-1088@partner.example>',
        References: '<thread-root-1088@partner.example>',
      },
      date: '2026-12-19T11:00:00Z',
    });

    const replyMsg = await syncAccountAndWaitFor<components['schemas']['MailMessageSummary']>(
      server,
      session,
      account.id,
      async () => {
        const res = await session.apiClient.GET('/api/v1/mail/messages', {
          params: { query: { folder_id: inboxFolder.id } },
        });
        return (
          res.data?.items?.find((m) => m.subject === 'Re: Quarterly review thread') ?? null
        );
      },
      t.signal,
    );
    assert.ok(rootMsg.thread_id, 'Expected non-empty thread_id on rootMsg');
    assert.equal(
      replyMsg.thread_id,
      rootMsg.thread_id,
      'Expected reply to belong to the exact same conversation as rootMsg',
    );

    // Reconnect and replay queued archive.
    await engine.start();
    const snap = await engine.flush();
    assert.equal(snap.counts.total, 0);

    // Verify rootMsg moved to Archive while newly arrived replyMsg stayed in Inbox!
    const rootAfter = requireData(
      await session.apiClient.GET('/api/v1/mail/messages/{id}', {
        params: { path: { id: rootMsg.id } },
      }),
    );
    const replyAfter = requireData(
      await session.apiClient.GET('/api/v1/mail/messages/{id}', {
        params: { path: { id: replyMsg.id } },
      }),
    );
    assert.equal(rootAfter.folder_id, archiveFolder.id);
    assert.equal(replyAfter.folder_id, inboxFolder.id);
  });

  it('runs chained offline draft create + inline-image upload + send, fetches fresh ETag after replayed create, and reuses draft ID on >=24h manual re-confirm', async (t) => {
    const server = await startTestOutpostServer({ fakeMail: true, signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const fakeMail = server.fakeMail!;
    const session = await server.bootstrapMobileSession({
      email: 'chained-drafts@example.test',
      username: 'chaineddrafts',
    });
    const account = await connectFakeMailAccount(session, fakeMail);
    const storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(() => storage.close());

    const binaryFiles = createNodeBinaryFileStore();
    const stagingStore = createDurableMailStagingStore({
      durableStore: storage.durable,
      binaryFiles,
      pendingUploadsDir: storage.layout.pendingUploadsDir,
      durableFilesDir: storage.layout.durableFilesDir,
      automaticCacheDir: storage.layout.automaticCacheDir,
    });

    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore: storage.durable,
      stagingStore,
      getCapabilities: () => [
        MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY,
        MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY,
      ],
    });

    // --- Part A: Chained offline create + inline-image staging/upload/rewrite + send ---
    const localInlineDraftId = 'local_inline_chain_1';
    const stagedImg = await stagingStore.stageAttachment({
      id: 'stg_inline_png_1',
      draftLocalKey: localInlineDraftId,
      filename: 'dot.png',
      contentType: 'image/png',
      bytes: TINY_VALID_PNG_BYTES,
      isInline: true,
      width: 1,
      height: 1,
    });
    const placeholder = buildStagedInlinePlaceholder('stg_inline_png_1');
    assert.equal(stagedImg.placeholderId, placeholder);
    assert.equal(await binaryFiles.exists(stagedImg.absolutePath), true);

    const clock = createManualClock(Date.parse('2026-12-19T12:00:00.000Z'));
    let inlineOutboxId: string | null = null;
    const observingFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const resp = await fetch(input, init);
      if (init?.method === 'POST' && /\/api\/v1\/mail\/drafts\/[^/]+\/send$/.test(url)) {
        const cloned = resp.clone();
        const data = (await cloned.json()) as { id?: string };
        if (data.id) {
          inlineOutboxId = data.id;
        }
      }
      return resp;
    };

    const engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createSignedInAuthSession(server.baseUrl, session),
      fetchImpl: observingFetch,
      clock: clock.clock,
    });
    t.after(() => engine.stop());

    const chainA = await enqueueOfflineDraftChain(engine, stagingStore, {
      localDraftId: localInlineDraftId,
      draft: {
        account_id: account.id,
        to: [{ address: 'dana@recipient.example' }],
        subject: 'Inline image offline chain',
        body_html: `<p>Attached inline: <img src="${placeholder}" alt="dot"></p>`,
        body_text: 'Attached inline',
      },
      send: true,
    });
    assert.notEqual(chainA.createIdempotencyKey, chainA.sendIdempotencyKey);
    assert.equal(isValidUuid(chainA.createIdempotencyKey), true);
    assert.equal(isValidUuid(chainA.sendIdempotencyKey), true);

    await engine.start();
    const snapA = await engine.flush();
    assert.equal(snapA.counts.total, 0);
    assert.ok(inlineOutboxId, 'Expected Outbox ID from chained inline send');

    const termA = await waitForMailOutboxTerminal(server, session, inlineOutboxId, {
      signal: t.signal,
    });
    assert.equal(termA.status, 'sent');
    assert.equal(await binaryFiles.exists(stagedImg.absolutePath), false);
    assert.deepEqual(await stagingStore.listStagedAttachmentsForDraft(localInlineDraftId), []);

    const deliveredA = await assertSingleSmtpDelivery(fakeMail, {
      from: fakeMail.username,
      to: ['dana@recipient.example'],
      subject: 'Inline image offline chain',
      bodyContains: 'cid:',
    });
    assert.match(deliveredA.data, /Content-Type:\s*image\/png/i);
    assert.match(deliveredA.data, /Content-Disposition:\s*inline/i);
    await engine.stop();

    // --- Part B: Replayed create returns creation-time copy; rule GETs fresh ETag before PUT ---
    let createCalls = 0;
    let sawGetBeforePut = false;
    let putSawFreshEtag = false;
    let advancedEtag: string | null = null;
    let createdReplayDraftId: string | null = null;

    const replayFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = init?.method ?? 'GET';

      if (method === 'POST' && url.pathname === '/api/v1/mail/drafts') {
        createCalls += 1;
        const resp = await fetch(input, init);
        if (createCalls === 1) {
          const created = (await resp.clone().json()) as { id: string; etag: string };
          createdReplayDraftId = created.id;
          // Another device edits the draft while our client missed the 201 response,
          // advancing the real server ETag beyond the creation-time copy's ETag!
          const externalPut = await session.apiClient.PUT('/api/v1/mail/drafts/{id}', {
            params: {
              path: { id: created.id },
              header: { 'If-Match': created.etag },
            },
            body: {
              account_id: account.id,
              subject: 'Edited on another device',
              body_html: '<p>Other device edit</p>',
            },
          });
          assert.equal(externalPut.response.status, 200);
          advancedEtag = requireData(externalPut).etag;
          assert.notEqual(advancedEtag, created.etag);
          throw new Error('simulated mid-flight disconnect after draft create committed');
        }
        return resp;
      }

      if (method === 'GET' && createdReplayDraftId && url.pathname === `/api/v1/mail/drafts/${createdReplayDraftId}`) {
        sawGetBeforePut = true;
      }
      if (method === 'PUT' && createdReplayDraftId && url.pathname === `/api/v1/mail/drafts/${createdReplayDraftId}`) {
        const ifMatch = new Headers(init?.headers).get('If-Match');
        if (advancedEtag && ifMatch === advancedEtag) {
          putSawFreshEtag = true;
        }
      }
      return fetch(input, init);
    };

    const replayEngine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createSignedInAuthSession(server.baseUrl, session),
      fetchImpl: replayFetch,
      clock: clock.clock,
    });
    t.after(() => replayEngine.stop());

    const chainB = await enqueueOfflineDraftChain(replayEngine, stagingStore, {
      localDraftId: 'local_replay_etag_chain',
      draft: {
        account_id: account.id,
        to: [{ address: 'erin@recipient.example' }],
        subject: 'Initial offline subject',
        body_html: '<p>Initial</p>',
      },
      send: false,
    });
    await replayEngine.enqueue({
      itemKey: chainB.itemKey,
      entityType: 'mail_draft',
      entityId: 'local_replay_etag_chain',
      action: MAIL_PENDING_ACTIONS.DRAFT_UPDATE,
      payload: {
        localDraftId: 'local_replay_etag_chain',
        draft: {
          account_id: account.id,
          to: [{ address: 'erin@recipient.example' }],
          subject: 'Offline edit after replayed create',
          body_html: '<p>Final mobile draft text</p>',
        },
      },
    });

    await replayEngine.start();
    await replayEngine.flush();
    assert.equal(createCalls, 1);

    const snapB = await replayEngine.flush({ ignoreBackoff: true });
    assert.equal(snapB.counts.total, 0);
    assert.equal(createCalls, 2);
    assert.equal(sawGetBeforePut, true);
    assert.equal(putSawFreshEtag, true);
    assert.ok(createdReplayDraftId);

    const fetchedDraft = requireData(
      await session.apiClient.GET('/api/v1/mail/drafts/{id}', {
        params: { path: { id: createdReplayDraftId } },
      }),
    );
    assert.equal(fetchedDraft.subject, 'Offline edit after replayed create');

    // --- Part C: >=24h manual re-confirm reuses the recorded serverDraftId without duplicating ---
    const draftsBeforeSend = requireData(await session.apiClient.GET('/api/v1/mail/drafts')).items ?? [];
    assert.equal(draftsBeforeSend.length, 1);
    assert.equal(draftsBeforeSend[0]?.id, createdReplayDraftId);

    const oldSendRec = await replayEngine.enqueue({
      itemKey: chainB.itemKey,
      entityType: 'mail_draft',
      entityId: 'local_replay_etag_chain',
      action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
      payload: { localDraftId: 'local_replay_etag_chain' },
    });

    await replayEngine.stop();
    clock.advanceMs(MAIL_SEND_AUTO_REPLAY_WINDOW_MS + 60_000);

    let reconfirmedOutboxId: string | null = null;
    const reconfirmEngine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createSignedInAuthSession(server.baseUrl, session),
      fetchImpl: async (input, init) => {
        const resp = await fetch(input, init);
        const url = typeof input === 'string' ? input : input.toString();
        if (init?.method === 'POST' && url.endsWith(`/api/v1/mail/drafts/${createdReplayDraftId}/send`)) {
          const data = (await resp.clone().json()) as { id?: string };
          if (data.id) {
            reconfirmedOutboxId = data.id;
          }
        }
        return resp;
      },
      clock: clock.clock,
    });
    t.after(() => reconfirmEngine.stop());

    await reconfirmEngine.start();
    const expiredSnap = await reconfirmEngine.flush();
    assert.equal(expiredSnap.counts.waitingUser, 1);
    assert.equal(expiredSnap.items[0]?.lastErrorCode, MAIL_QUEUE_ERROR_CODES.SEND_EXPIRED_24H);

    // Confirm past 24h -> reuses recorded serverDraftId, zero duplicate drafts created!
    await confirmExpiredQueuedSend(reconfirmEngine, oldSendRec.id, clock.clock.nowIso());
    const finalSnap = await reconfirmEngine.flush();
    assert.equal(finalSnap.counts.total, 0);
    assert.ok(reconfirmedOutboxId);

    const termC = await waitForMailOutboxTerminal(server, session, reconfirmedOutboxId, {
      signal: t.signal,
    });
    assert.equal(termC.status, 'sent');
    const draftsAfterSend = requireData(await session.apiClient.GET('/api/v1/mail/drafts')).items ?? [];
    assert.equal(draftsAfterSend.length, 0, 'Expected zero duplicate drafts after >=24h re-confirm');

    const allSmtp = await fakeMail.smtpMessages();
    assert.equal(allSmtp.length, 2);
    assert.deepEqual([...allSmtp[1]!.to], ['erin@recipient.example']);
  });

  it('refuses automatic replay for drafts carrying calendar_invite and sends only after explicit foreground confirmation', async (t) => {
    const server = await startTestOutpostServer({ fakeMail: true, signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const fakeMail = server.fakeMail!;
    const session = await server.bootstrapMobileSession({
      email: 'cal-invite-hold@example.test',
      username: 'calinvitehold',
    });
    const account = await connectFakeMailAccount(session, fakeMail);

    const cal = requireData(
      await session.apiClient.POST('/api/v1/calendars', {
        body: { name: 'Work', color: '#2563eb' },
      }),
    );

    const storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(() => storage.close());

    const stagingStore = createDurableMailStagingStore({
      durableStore: storage.durable,
      binaryFiles: createNodeBinaryFileStore(),
      pendingUploadsDir: storage.layout.pendingUploadsDir,
      durableFilesDir: storage.layout.durableFilesDir,
      automaticCacheDir: storage.layout.automaticCacheDir,
    });

    let appState: ForegroundAppState = 'background';
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore: storage.durable,
      stagingStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
      getAppState: () => appState,
    });

    let inviteOutboxId: string | null = null;
    const engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createSignedInAuthSession(server.baseUrl, session),
      fetchImpl: async (input, init) => {
        const resp = await fetch(input, init);
        const url = typeof input === 'string' ? input : input.toString();
        if (init?.method === 'POST' && /\/api\/v1\/mail\/drafts\/[^/]+\/send$/.test(url)) {
          const data = (await resp.clone().json()) as { id?: string };
          if (data.id) {
            inviteOutboxId = data.id;
          }
        }
        return resp;
      },
    });
    t.after(() => engine.stop());

    const chain = await enqueueOfflineDraftChain(engine, stagingStore, {
      localDraftId: 'local_cal_invite_1',
      draft: {
        account_id: account.id,
        to: [{ address: 'guest@partner.example' }],
        subject: 'Roadmap Sync Invite',
        body_html: '<p>Let us meet.</p>',
        calendar_invite: {
          calendar_id: cal.id,
          start: '2027-06-01T14:00:00',
          end: '2027-06-01T15:00:00',
          timezone: 'UTC',
          location: 'Room 4',
        },
      },
      send: true,
    });

    await engine.start();
    const bgSnap = await engine.flush();
    // Create succeeded, but send MUST refuse automatic replay in background.
    assert.equal(bgSnap.counts.waitingUser, 1);
    assert.equal(bgSnap.items[0]?.id, chain.sendRecord!.id);
    assert.equal(
      bgSnap.items[0]?.lastErrorCode,
      MAIL_QUEUE_ERROR_CODES.CALENDAR_INVITE_REQUIRES_FOREGROUND_CONFIRMATION,
    );
    assert.equal((await fakeMail.smtpMessages()).length, 0);

    // Returning to foreground still waits for explicit user confirmation.
    appState = 'foreground';
    await engine.flush();
    assert.equal((await fakeMail.smtpMessages()).length, 0);

    // Explicit foreground confirmation sends exact-once.
    await confirmForegroundCalendarInviteSend(engine, chain.sendRecord!.id, () => appState);
    const doneSnap = await engine.flush();
    assert.equal(doneSnap.counts.total, 0);
    assert.ok(inviteOutboxId);

    const terminal = await waitForMailOutboxTerminal(server, session, inviteOutboxId, {
      signal: t.signal,
    });
    assert.equal(terminal.status, 'sent');

    const delivered = await assertSingleSmtpDelivery(fakeMail, {
      from: fakeMail.username,
      to: ['guest@partner.example'],
      subject: 'Roadmap Sync Invite',
      bodyContains: 'METHOD:REQUEST',
    });
    assert.match(delivered.data, /SUMMARY:Roadmap Sync Invite/);
  });

  it('replays single-event invitation reply with Idempotency-Key cleanly with zero duplicate organizer emails', async (t) => {
    const server = await startTestOutpostServer({ fakeMail: true, signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const fakeMail = server.fakeMail!;
    const session = await server.bootstrapMobileSession({
      email: 'invite-reply-idem@example.test',
      username: 'invitereplyidem',
    });
    const account = await connectFakeMailAccount(session, fakeMail);
    const cal = requireData(
      await session.apiClient.POST('/api/v1/calendars', {
        body: { name: 'Personal', color: '#16a34a' },
      }),
    );

    await fakeMail.deliverMessage({
      subject: 'Design Crit',
      body: '',
      raw: buildSingleEventInviteRawEmail({
        from: 'organizer@partner.example',
        to: fakeMail.username,
        subject: 'Design Crit',
        messageId: 'inv-1088@partner.example',
        uid: 'uid-design-crit-1088@partner.example',
      }),
    });

    const inviteMsg = await syncAccountAndWaitFor<components['schemas']['MailMessageSummary']>(
      server,
      session,
      account.id,
      async () => {
        const folders = await session.apiClient.GET('/api/v1/mail/folders', {
          params: { query: { account_id: account.id } },
        });
        const inbox = folders.data?.items?.find((f) => f.role === 'inbox');
        if (!inbox) {
          return null;
        }
        const res = await session.apiClient.GET('/api/v1/mail/messages', {
          params: { query: { folder_id: inbox.id } },
        });
        return res.data?.items?.find((m) => m.subject === 'Design Crit') ?? null;
      },
      t.signal,
    );

    const storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(() => storage.close());

    const stagingStore = createDurableMailStagingStore({
      durableStore: storage.durable,
      binaryFiles: createNodeBinaryFileStore(),
      pendingUploadsDir: storage.layout.pendingUploadsDir,
      durableFilesDir: storage.layout.durableFilesDir,
      automaticCacheDir: storage.layout.automaticCacheDir,
    });
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore: storage.durable,
      stagingStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY],
    });

    let replyAttempts = 0;
    const seenKeys: string[] = [];
    const flakyFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (init?.method === 'POST' && url.endsWith(`/api/v1/mail/messages/${inviteMsg.id}/invitation/response`)) {
        replyAttempts += 1;
        const key = new Headers(init.headers).get('Idempotency-Key');
        assert.ok(key && isValidUuid(key));
        seenKeys.push(key);
        const resp = await fetch(input, init);
        if (replyAttempts === 1) {
          assert.equal(resp.status, 200);
          // Simulate mid-flight drop AFTER server persisted the reply and queued organizer email!
          throw new Error('simulated mid-flight drop on invitation response');
        }
        return resp;
      }
      return fetch(input, init);
    };

    const clock = createManualClock();
    const engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createSignedInAuthSession(server.baseUrl, session),
      fetchImpl: flakyFetch,
      clock: clock.clock,
    });
    t.after(() => engine.stop());

    await enqueueSingleEventInvitationReply(engine, {
      messageId: inviteMsg.id,
      status: 'accepted',
      calendarId: cal.id,
    });

    await engine.start();
    const afterDrop = await engine.flush();
    assert.equal(replyAttempts, 1);
    assert.equal(afterDrop.counts.waitingRetry, 1);

    const afterReplay = await engine.flush({ ignoreBackoff: true });
    assert.equal(replyAttempts, 2);
    assert.equal(seenKeys[0], seenKeys[1]);
    assert.equal(afterReplay.counts.total, 0);

    const delivered = await waitForSmtpCountSettled(server, session, 1, t.signal);
    assert.equal(delivered.length, 1, 'Expected zero duplicate organizer emails on idempotent replay');
    assert.deepEqual([...delivered[0]!.to], ['organizer@partner.example']);
    assert.match(delivered[0]!.data, /METHOD:REPLY/);
    assert.match(delivered[0]!.data, /PARTSTAT=(?:3D)?ACCEPTED/);
  });

  it('keeps stuck 412 / 409 / 404 items non-blocking, resolves late scheduled sends, and preserves durable-before-cache ordering', async (t) => {
    const server = await startTestOutpostServer({ fakeMail: true, signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const fakeMail = server.fakeMail!;
    const session = await server.bootstrapMobileSession({
      email: 'non-blocking@example.test',
      username: 'nonblocking',
    });
    const account = await connectFakeMailAccount(session, fakeMail);

    // Seed a real plain message (for 409 not_an_invitation AND valid pin triage).
    await fakeMail.deliverMessage({
      from: 'friend@partner.example',
      to: [fakeMail.username],
      subject: 'Plain note for triage',
      body: 'No invite here.',
      date: '2026-12-19T10:00:00Z',
    });
    const plainMsg = await syncAccountAndWaitFor<components['schemas']['MailMessageSummary']>(
      server,
      session,
      account.id,
      async () => {
        const folders = await session.apiClient.GET('/api/v1/mail/folders', {
          params: { query: { account_id: account.id } },
        });
        const inbox = folders.data?.items?.find((f) => f.role === 'inbox');
        if (!inbox) {
          return null;
        }
        const res = await session.apiClient.GET('/api/v1/mail/messages', {
          params: { query: { folder_id: inbox.id } },
        });
        return res.data?.items?.find((m) => m.subject === 'Plain note for triage') ?? null;
      },
      t.signal,
    );

    // Create a real draft and advance its ETag so stale If-Match triggers real 412.
    const conflictDraft = requireData(
      await session.apiClient.POST('/api/v1/mail/drafts', {
        body: { account_id: account.id, subject: 'V1' },
      }),
    );
    const staleEtag = conflictDraft.etag;
    const putV2 = await session.apiClient.PUT('/api/v1/mail/drafts/{id}', {
      params: { path: { id: conflictDraft.id }, header: { 'If-Match': staleEtag } },
      body: { account_id: account.id, subject: 'V2 on server' },
    });
    assert.equal(putV2.response.status, 200);

    // Create a second draft for testing late scheduled send ErrScheduleTimePassed.
    const schedDraft = requireData(
      await session.apiClient.POST('/api/v1/mail/drafts', {
        body: {
          account_id: account.id,
          to: [{ address: 'sched@recipient.example' }],
          subject: 'Late scheduled send',
          body_html: '<p>Send now after late schedule</p>',
        },
      }),
    );

    const storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(() => storage.close());

    const stagingStore = createDurableMailStagingStore({
      durableStore: storage.durable,
      binaryFiles: createNodeBinaryFileStore(),
      pendingUploadsDir: storage.layout.pendingUploadsDir,
      durableFilesDir: storage.layout.durableFilesDir,
      automaticCacheDir: storage.layout.automaticCacheDir,
    });
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore: storage.durable,
      stagingStore,
      getCapabilities: () => [
        MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY,
        MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY,
      ],
    });

    let schedOutboxId: string | null = null;
    const engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createSignedInAuthSession(server.baseUrl, session),
      fetchImpl: async (input, init) => {
        const resp = await fetch(input, init);
        const url = typeof input === 'string' ? input : input.toString();
        if (init?.method === 'POST' && url.endsWith(`/api/v1/mail/drafts/${schedDraft.id}/send`)) {
          if (resp.status === 202 || resp.status === 200) {
            const data = (await resp.clone().json()) as { id?: string };
            if (data.id) {
              schedOutboxId = data.id;
            }
          }
        }
        return resp;
      },
    });
    t.after(() => engine.stop());

    // 1. Stuck 412 (stale If-Match)
    await engine.enqueue({
      itemKey: `mail_draft:${conflictDraft.id}`,
      entityType: 'mail_draft',
      entityId: conflictDraft.id,
      action: MAIL_PENDING_ACTIONS.DRAFT_UPDATE,
      ifMatch: staleEtag,
      payload: {
        serverDraftId: conflictDraft.id,
        draft: { account_id: account.id, subject: 'Stale write' },
      },
    });
    // 2. Stuck 409 (plain message has no invitation -> 409 not_an_invitation)
    await enqueueSingleEventInvitationReply(engine, {
      messageId: plainMsg.id,
      status: 'accepted',
    });
    // 3. Stuck 404 (non-existent draft)
    await engine.enqueue({
      itemKey: 'mail_draft:drf_01j00000000000000000000000',
      entityType: 'mail_draft',
      entityId: 'drf_01j00000000000000000000000',
      action: MAIL_PENDING_ACTIONS.DRAFT_UPDATE,
      ifMatch: '"nonexistent"',
      payload: {
        serverDraftId: 'drf_01j00000000000000000000000',
        draft: { account_id: account.id, subject: 'Missing' },
      },
    });
    // 4. Late scheduled send (past deliver_at -> 422 mail_schedule_time_passed -> waiting_user)
    const schedRecord = await engine.enqueue({
      itemKey: `mail_draft:${schedDraft.id}`,
      entityType: 'mail_draft',
      entityId: schedDraft.id,
      action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
      ifMatch: schedDraft.etag,
      payload: {
        serverDraftId: schedDraft.id,
        deliverAt: '2020-01-01T00:00:00Z',
      },
    });

    // 5. Durable-before-cache crash proof on valid triage item queued AFTER stuck items!
    let crashedDurableRecordId: string | null = null;
    await assert.rejects(
      () =>
        enqueueMailTriageAction(engine, {
          action: MAIL_PENDING_ACTIONS.PIN,
          messageIds: [plainMsg.id],
          onAfterDurableCommit: (record) => {
            crashedDurableRecordId = record.id;
            throw new Error('simulated crash before cache projection');
          },
        }),
      (err: unknown) => err instanceof CacheProjectionError,
    );
    assert.ok(crashedDurableRecordId, 'Expected durable commit to succeed before simulated crash');
    assert.ok(
      await storage.durable.getPendingChangeById(crashedDurableRecordId),
      'Durable row must remain persisted on disk after cache-projection crash',
    );

    await engine.start();
    const snap = await engine.flush();

    // Stuck 412 (conflict), 409 (conflict), 404 (failed), and past schedule (waiting_user)
    // remain stuck, while the durably committed PIN item drained cleanly!
    assert.equal(snap.counts.conflict, 2);
    assert.equal(snap.counts.failed, 1);
    assert.equal(snap.counts.waitingUser, 1);
    assert.equal(snap.items.find((i) => i.id === schedRecord.id)?.lastErrorCode, 'mail_schedule_time_passed');

    const pinnedMsg = requireData(
      await session.apiClient.GET('/api/v1/mail/messages/{id}', {
        params: { path: { id: plainMsg.id } },
      }),
    );
    assert.equal(pinnedMsg.is_pinned, true);

    // Resolve the late scheduled send with "Send now" and confirm delivery.
    await resolveScheduledSendNow(engine, schedRecord.id);
    const afterResolve = await engine.flush();
    assert.equal(afterResolve.counts.waitingUser, 0);
    assert.ok(schedOutboxId);
    const termSched = await waitForMailOutboxTerminal(server, session, schedOutboxId, {
      signal: t.signal,
    });
    assert.equal(termSched.status, 'sent');
    await assertSingleSmtpDelivery(fakeMail, {
      from: fakeMail.username,
      to: ['sched@recipient.example'],
      subject: 'Late scheduled send',
    });
  });
});
