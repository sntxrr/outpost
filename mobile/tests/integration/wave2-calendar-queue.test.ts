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
  CALENDAR_QUEUE_ERROR_CODES,
  CalendarResponseCapabilityRequiredError,
  OnlineOnlyCalendarActionError,
  canQueueCalendarEventResponse,
  confirmForegroundAttendeeNotification,
  createPendingChangesEngine,
  createPendingChangesRegistry,
  enqueueCalendarEventCreate,
  enqueueCalendarEventDelete,
  enqueueCalendarEventPatch,
  enqueueCalendarEventResponse,
  getCalendarResponseCapabilityNotice,
  isValidUuid,
  registerCalendarReplayRules,
} from '../../src/queue';
import {
  CacheProjectionError,
  createDurableWave2StagingStore,
  openMobileStorage,
} from '../../src/storage';
import {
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
  connectFakeMailAccount,
  createTempMobileStorageRoots,
  startTestOutpostServer,
  type FakeMailSmtpMessage,
  type TestMobileSession,
  type TestOutpostServer,
} from './harness';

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
  capabilities: readonly string[] = [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY],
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
 * until `predicate` returns a non-null result, with zero sleeps or fixed deadlines.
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
 * reaches at least `expectedCount` AND no pending Mail Outbox rows remain.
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
    'PRODID:-//Outpost Wave2 Integration Test//EN',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    `UID:${params.uid}`,
    'DTSTAMP:20261220T060000Z',
    'SEQUENCE:0',
    'DTSTART:20270715T150000Z',
    'DTEND:20270715T160000Z',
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
    'Date: Sun, 20 Dec 2026 06:00:00 +0000',
    `Message-ID: <${params.messageId}>`,
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="cal-rsvp-alt"',
    '',
    '--cal-rsvp-alt',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Please respond to this calendar invitation.',
    '--cal-rsvp-alt',
    'Content-Type: text/calendar; charset=utf-8; method=REQUEST',
    '',
    ics,
    '--cal-rsvp-alt--',
    '',
  ].join('\r\n');
}

describe('Wave 2 Calendar Pending Changes integration against live outpost + outpost-fakemail (#1113)', () => {
  it('replays single non-recurring create (Idempotency-Key), chained field-delta PATCH (412 LWW preserving server edits), delete (404 clean success), and non-blocking 404 PATCH Sync issue', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'cal-crud-replay@example.test',
      username: 'calcrudreplay',
    });
    const cal = requireData(
      await session.apiClient.POST('/api/v1/calendars', {
        body: { name: 'Personal', color: '#2563eb' },
      }),
    );

    const storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(() => storage.close());

    const stagingStore = createDurableWave2StagingStore({
      durableStore: storage.durable,
    });
    const registry = createPendingChangesRegistry();
    registerCalendarReplayRules(registry, {
      stagingStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY],
    });

    let createAttempts = 0;
    const seenCreateKeys: string[] = [];
    let saw412Patch = false;
    const flakyFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.pathname === '/api/v1/calendar/events') {
        createAttempts += 1;
        const key = new Headers(init?.headers).get('Idempotency-Key');
        assert.ok(key && isValidUuid(key), 'Expected valid UUID Idempotency-Key on event create');
        seenCreateKeys.push(key);
        const resp = await fetch(input, init);
        if (createAttempts === 1) {
          assert.equal(resp.status, 201);
          // Simulate dropped TCP connection AFTER server committed the create!
          throw new Error('simulated mid-flight drop after calendar event create');
        }
        return resp;
      }
      const resp = await fetch(input, init);
      if (method === 'PATCH' && resp.status === 412) {
        saw412Patch = true;
      }
      return resp;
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

    // Verify recurring create is rejected before touching durable.db.
    await assert.rejects(
      () =>
        enqueueCalendarEventCreate(engine, stagingStore, {
          event: {
            calendar_id: cal.id,
            summary: 'Weekly sync',
            start: '2027-07-10T09:00:00',
            end: '2027-07-10T09:30:00',
            // @ts-expect-error verifying online-only recurring guard at runtime
            recurrence: { frequency: 'weekly' },
          },
        }),
      (err: unknown) => err instanceof OnlineOnlyCalendarActionError,
    );

    // 1. Offline create + chained field-delta PATCH on same localEventId.
    const createdQueue = await enqueueCalendarEventCreate(engine, stagingStore, {
      localEventId: 'local_evt_int_1',
      event: {
        calendar_id: cal.id,
        summary: 'Dentist appointment',
        start: '2027-07-20T10:00:00',
        end: '2027-07-20T11:00:00',
        timezone: 'UTC',
        description: 'Initial notes',
      },
    });
    await enqueueCalendarEventPatch(engine, stagingStore, {
      localEventId: createdQueue.localEventId,
      isRecurring: false,
      patch: { location: 'Suite 400' },
    });

    await engine.start();
    const afterDrop = await engine.flush();
    assert.equal(createAttempts, 1);
    assert.equal(afterDrop.counts.waitingRetry, 1);

    const afterRetry = await engine.flush({ ignoreBackoff: true });
    assert.equal(afterRetry.counts.total, 0);
    assert.equal(createAttempts, 2);
    assert.equal(seenCreateKeys[0], seenCreateKeys[1]);

    // Verify ZERO duplicate events on the server and both create + chained PATCH applied.
    const allEvents = requireData(await session.apiClient.GET('/api/v1/calendar/events')).items ?? [];
    assert.equal(allEvents.length, 1, 'Idempotent retry must not create duplicate events');
    const serverEventId = await stagingStore.resolveServerId('calendar_event', 'local_evt_int_1');
    assert.equal(serverEventId, allEvents[0]!.id);

    const docAfterCreate = requireData(
      await session.apiClient.GET('/api/v1/calendar/events/{id}', {
        params: { path: { id: serverEventId! } },
      }),
    );
    assert.equal(docAfterCreate.summary, 'Dentist appointment');
    assert.equal(docAfterCreate.location, 'Suite 400');
    assert.equal(docAfterCreate.description, 'Initial notes');
    const staleEtag = docAfterCreate.etag;

    // 2. Concurrent edit on another device bumps ETag and updates `description`;
    // mobile queues field-delta PATCH updating ONLY `summary` with stale If-Match -> real 412 -> LWW!
    const desktopPatch = await session.apiClient.PATCH('/api/v1/calendar/events/{id}', {
      params: {
        path: { id: serverEventId! },
        header: { 'If-Match': staleEtag },
      },
      body: { description: 'Bring insurance card (edited on desktop)' },
    });
    assert.equal(desktopPatch.response.status, 200);
    const etagAfterDesktop = requireData(desktopPatch).etag;
    assert.notEqual(etagAfterDesktop, staleEtag);

    await enqueueCalendarEventPatch(engine, stagingStore, {
      serverEventId: serverEventId!,
      ifMatch: staleEtag,
      isRecurring: false,
      patch: { summary: 'Dentist (moved title offline)' },
    });
    const afterLww = await engine.flush();
    assert.equal(afterLww.counts.total, 0);
    assert.equal(saw412Patch, true, 'Expected real 412 Precondition Failed before LWW re-read retry');

    const docAfterLww = requireData(
      await session.apiClient.GET('/api/v1/calendar/events/{id}', {
        params: { path: { id: serverEventId! } },
      }),
    );
    assert.equal(docAfterLww.summary, 'Dentist (moved title offline)');
    assert.equal(
      docAfterLww.description,
      'Bring insurance card (edited on desktop)',
      'Field-delta PATCH LWW must preserve untouched fields edited on another device',
    );
    assert.equal(docAfterLww.location, 'Suite 400');

    // 3. Delete event on server from another device, then queue offline DELETE with stale ETag
    // -> real 404 treated as clean success (zero Sync issues)!
    const delRes = await session.apiClient.DELETE('/api/v1/calendar/events/{id}', {
      params: {
        path: { id: serverEventId! },
        header: { 'If-Match': docAfterLww.etag },
      },
    });
    assert.equal(delRes.response.status, 204);

    await enqueueCalendarEventDelete(engine, stagingStore, {
      localEventId: 'local_evt_int_1',
      serverEventId: serverEventId!,
      ifMatch: docAfterLww.etag,
      isRecurring: false,
    });
    const afterDelete404 = await engine.flush();
    assert.equal(afterDelete404.counts.total, 0);
    assert.equal(afterDelete404.counts.failed, 0);
    assert.equal(
      await stagingStore.getEntityLink('calendar_event', 'local_evt_int_1'),
      null,
    );

    // 4. PATCH on a deleted event routes to Sync issues (failed) WITHOUT blocking a second event create.
    await enqueueCalendarEventPatch(engine, stagingStore, {
      serverEventId: serverEventId!,
      ifMatch: docAfterLww.etag,
      isRecurring: false,
      patch: { summary: 'Edit on already-deleted event' },
    });
    await enqueueCalendarEventCreate(engine, stagingStore, {
      localEventId: 'local_evt_int_2',
      event: {
        calendar_id: cal.id,
        summary: 'Unblocked sibling event',
        start: '2027-07-21T14:00:00',
        end: '2027-07-21T15:00:00',
        timezone: 'UTC',
      },
    });
    const afterMixed = await engine.flush();
    assert.equal(afterMixed.counts.failed, 1);
    assert.equal(afterMixed.items[0]?.entityId, serverEventId);
    assert.equal(afterMixed.items[0]?.lastErrorCode, 'not_found');

    const siblingId = await stagingStore.resolveServerId('calendar_event', 'local_evt_int_2');
    assert.ok(siblingId, 'Unrelated event create must drain cleanly despite stuck 404 PATCH');
  });

  it('proves single-event RSVP capability-missing fallback, 412 re-read retry with new ETag and SAME Idempotency-Key, and exact-once organizer email', async (t) => {
    const server = await startTestOutpostServer({ fakeMail: true, signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const fakeMail = server.fakeMail!;
    const session = await server.bootstrapMobileSession({
      email: 'cal-rsvp-replay@example.test',
      username: 'calrsvpreplay',
    });

    // Verify the live server advertises calendar_response_idempotency identically on both endpoints.
    const metaRes = requireData(await session.apiClient.GET('/api/v1/meta'));
    const capsRes = requireData(await session.apiClient.GET('/api/v1/me/capabilities'));
    assert.ok(
      metaRes.capabilities?.includes(MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY),
      'GET /api/v1/meta must advertise calendar_response_idempotency',
    );
    assert.ok(
      capsRes.capabilities?.includes(MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY),
      'GET /api/v1/me/capabilities must advertise calendar_response_idempotency',
    );

    const account = await connectFakeMailAccount(session, fakeMail);
    const cal = requireData(
      await session.apiClient.POST('/api/v1/calendars', {
        body: { name: 'Invites', color: '#16a34a' },
      }),
    );

    // Deliver a real single-event invitation and save it onto the local Calendar via tentative reply.
    await fakeMail.deliverMessage({
      subject: 'Architecture Review',
      body: '',
      raw: buildSingleEventInviteRawEmail({
        from: 'organizer@partner.example',
        to: fakeMail.username,
        subject: 'Architecture Review',
        messageId: 'cal-rsvp-1113@partner.example',
        uid: 'uid-arch-review-1113@partner.example',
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
        return res.data?.items?.find((m) => m.subject === 'Architecture Review') ?? null;
      },
      t.signal,
    );

    const savedInvite = requireData(
      await session.apiClient.POST('/api/v1/mail/messages/{id}/invitation/response', {
        params: { path: { id: inviteMsg.id } },
        body: { status: 'tentative', calendar_id: cal.id },
      }),
    );
    const eventId = savedInvite.invitation?.saved?.event_id;
    assert.ok(eventId, 'Expected saved calendar event_id from initial tentative invitation response');

    // Wait event-driven for the initial tentative organizer reply SMTP message to settle.
    const smtpAfterTentative = await waitForSmtpCountSettled(server, session, 1, t.signal);
    assert.equal(smtpAfterTentative.length, 1);

    const initialDoc = requireData(
      await session.apiClient.GET('/api/v1/calendar/events/{id}', {
        params: { path: { id: eventId } },
      }),
    );
    const staleEtag = initialDoc.etag;

    const storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(() => storage.close());

    const stagingStore = createDurableWave2StagingStore({
      durableStore: storage.durable,
    });

    let activeCapabilities: string[] = [MOBILE_CAPABILITIES.MOBILE_OAUTH];
    const registry = createPendingChangesRegistry();
    registerCalendarReplayRules(registry, {
      stagingStore,
      getCapabilities: () => activeCapabilities,
    });

    const responseTrace: {
      readonly method: string;
      readonly path: string;
      readonly ifMatch: string | null;
      readonly idempotencyKey: string | null;
      readonly status: number;
    }[] = [];
    let droppedOnceAfterSuccess = false;

    const tracingFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      const resp = await fetch(input, init);
      if (url.pathname.startsWith(`/api/v1/calendar/events/${eventId}`)) {
        responseTrace.push({
          method,
          path: url.pathname,
          ifMatch: headers.get('If-Match'),
          idempotencyKey: headers.get('Idempotency-Key'),
          status: resp.status,
        });
      }
      if (
        method === 'POST' &&
        url.pathname === `/api/v1/calendar/events/${eventId}/response` &&
        resp.status === 200 &&
        !droppedOnceAfterSuccess
      ) {
        droppedOnceAfterSuccess = true;
        // Simulate mid-flight disconnect AFTER server persisted RSVP + queued organizer email!
        throw new Error('simulated mid-flight drop after idempotent RSVP 200');
      }
      return resp;
    };

    const clock = createManualClock();
    const engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createSignedInAuthSession(server.baseUrl, session),
      fetchImpl: tracingFetch,
      clock: clock.clock,
    });
    t.after(() => engine.stop());

    // Part A: Capability-missing fallback when calendar_response_idempotency is absent.
    assert.equal(canQueueCalendarEventResponse(activeCapabilities), false);
    assert.equal(
      getCalendarResponseCapabilityNotice(activeCapabilities),
      'Needs Outpost server 1.1.0 or later',
    );
    await assert.rejects(
      () =>
        enqueueCalendarEventResponse(engine, stagingStore, {
          serverEventId: eventId,
          status: 'accepted',
          ifMatch: staleEtag,
          isRecurring: false,
          capabilities: activeCapabilities,
        }),
      (err: unknown) =>
        err instanceof CalendarResponseCapabilityRequiredError &&
        err.notice === 'Needs Outpost server 1.1.0 or later',
    );

    const rsvpRecord = await enqueueCalendarEventResponse(engine, stagingStore, {
      serverEventId: eventId,
      status: 'accepted',
      ifMatch: staleEtag,
      isRecurring: false,
    });

    await engine.start();
    const gatedSnap = await engine.flush();
    assert.equal(gatedSnap.counts.waitingUser, 1);
    assert.equal(
      gatedSnap.items[0]?.lastErrorCode,
      CALENDAR_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_RESPONSE_IDEMPOTENCY,
    );
    assert.match(gatedSnap.items[0]?.lastError ?? '', /Needs Outpost server 1\.1\.0 or later/);
    assert.equal(responseTrace.length, 0, 'Must send ZERO HTTP requests when capability is missing');

    // Part B: Another device edits the event (bumping ETag), capability is enabled,
    // and RSVP replays: 412 -> GET new ETag -> POST with new ETag & SAME Idempotency-Key
    // -> simulated drop -> retry with SAME Idempotency-Key -> exact-once organizer email!
    const bumpedDoc = requireData(
      await session.apiClient.PATCH('/api/v1/calendar/events/{id}', {
        params: { path: { id: eventId }, header: { 'If-Match': staleEtag } },
        body: { description: 'Updated agenda before mobile RSVP replayed' },
      }),
    );
    assert.notEqual(bumpedDoc.etag, staleEtag);

    activeCapabilities = [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY];
    await engine.retryItem(rsvpRecord.id);
    const afterDropSnap = await engine.flush();
    assert.equal(afterDropSnap.counts.waitingRetry, 1);

    const finalSnap = await engine.flush({ ignoreBackoff: true });
    assert.equal(finalSnap.counts.total, 0);

    // Verify exact wire sequence:
    // 1. POST /response with staleEtag + key -> 412
    // 2. GET /events/{id} -> 200 (fetches bumpedDoc.etag)
    // 3. POST /response with bumpedDoc.etag + SAME key -> 200 (dropped in transit)
    // 4. Retry POST /response with staleEtag + SAME key -> 200 (server idempotency replay!)
    assert.equal(responseTrace.length, 4);
    assert.deepEqual(
      responseTrace.map((r) => ({ method: r.method, status: r.status })),
      [
        { method: 'POST', status: 412 },
        { method: 'GET', status: 200 },
        { method: 'POST', status: 200 },
        { method: 'POST', status: 200 },
      ],
    );
    assert.equal(responseTrace[0]!.ifMatch, staleEtag);
    assert.equal(responseTrace[2]!.ifMatch, bumpedDoc.etag);
    assert.equal(responseTrace[0]!.idempotencyKey, rsvpRecord.idempotencyKey);
    assert.equal(responseTrace[2]!.idempotencyKey, rsvpRecord.idempotencyKey);
    assert.equal(responseTrace[3]!.idempotencyKey, rsvpRecord.idempotencyKey);

    const liveDoc = requireData(
      await session.apiClient.GET('/api/v1/calendar/events/{id}', {
        params: { path: { id: eventId } },
      }),
    );
    assert.equal(liveDoc.participation, 'accepted');

    const smtpAll = await waitForSmtpCountSettled(server, session, 2, t.signal);
    assert.equal(
      smtpAll.length,
      2,
      'Expected exactly 1 new organizer email (total 2 with initial tentative) across 412 + idempotent retry',
    );
    assert.deepEqual([...smtpAll[1]!.to], ['organizer@partner.example']);
    assert.match(smtpAll[1]!.data, /METHOD:REPLY/);
    assert.match(smtpAll[1]!.data, /PARTSTAT=(?:3D)?ACCEPTED/);
  });

  it('holds notify_attendees edits strictly in waiting_user until foreground confirmation and preserves durable-before-cache crash safety', async (t) => {
    const server = await startTestOutpostServer({ fakeMail: true, signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const fakeMail = server.fakeMail!;
    const session = await server.bootstrapMobileSession({
      email: 'cal-notify-hold@example.test',
      username: 'calnotifyhold',
    });
    const account = await connectFakeMailAccount(session, fakeMail);
    const identities = requireData(
      await session.apiClient.GET('/api/v1/mail/identities'),
    ).items ?? [];
    const identity = identities.find((id) => id.account_id === account.id);
    assert.ok(identity, 'Expected default Sending Identity for connected Mail account');
    const cal = requireData(
      await session.apiClient.POST('/api/v1/calendars', {
        body: { name: 'Team', color: '#7c3aed' },
      }),
    );

    // Seed an existing local event with an external guest (created without emailing yet).
    const seededEvent = requireData(
      await session.apiClient.POST('/api/v1/calendar/events', {
        body: {
          calendar_id: cal.id,
          summary: 'Launch Planning',
          start: '2027-08-01T14:00:00',
          end: '2027-08-01T15:00:00',
          timezone: 'UTC',
          location: 'Room 1',
          attendees: ['bob@external.example'],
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

    const stagingStore = createDurableWave2StagingStore({
      durableStore: storage.durable,
    });
    let appState: ForegroundAppState = 'background';
    const registry = createPendingChangesRegistry();
    registerCalendarReplayRules(registry, {
      stagingStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY],
      getAppState: () => appState,
    });

    const engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createSignedInAuthSession(server.baseUrl, session),
    });
    t.after(() => engine.stop());

    // 1. Offline edit with notify_attendees (external guest).
    const guestEdit = await enqueueCalendarEventPatch(engine, stagingStore, {
      serverEventId: seededEvent.id,
      ifMatch: seededEvent.etag,
      isRecurring: false,
      patch: { location: 'Room 9' },
      hasExternalAttendees: true,
      notifyAttendees: true,
      sendInvitationsFrom: identity.id,
      sendInvitationsTo: ['bob@external.example'],
    });

    // 2. Durable-before-cache crash safety proof on a separate private event create.
    let durableCommittedId: string | null = null;
    await assert.rejects(
      () =>
        enqueueCalendarEventCreate(engine, stagingStore, {
          localEventId: 'local_evt_crash_proof',
          event: {
            calendar_id: cal.id,
            summary: 'Crash-safe solo focus block',
            start: '2027-08-02T09:00:00',
            end: '2027-08-02T10:00:00',
            timezone: 'UTC',
          },
          onAfterDurableCommit: (record) => {
            durableCommittedId = record.id;
            throw new Error('simulated crash after durable commit before cache update');
          },
        }),
      (err: unknown) => err instanceof CacheProjectionError,
    );
    assert.ok(durableCommittedId, 'Expected durable commit to complete before crash seam threw');
    assert.ok(
      await storage.durable.getPendingChangeById(durableCommittedId),
      'Durable row must survive cache-projection crash',
    );

    // Reconnect in background: solo event drains cleanly, guest edit stays strictly in waiting_user!
    await engine.start();
    const bgSnap = await engine.flush();
    assert.equal(bgSnap.counts.total, 1);
    assert.equal(bgSnap.counts.waitingUser, 1);
    assert.equal(bgSnap.items[0]?.id, guestEdit.id);
    assert.equal(
      bgSnap.items[0]?.lastErrorCode,
      CALENDAR_QUEUE_ERROR_CODES.ATTENDEE_NOTIFY_REQUIRES_FOREGROUND_CONFIRMATION,
    );
    assert.equal((await fakeMail.smtpMessages()).length, 0, 'Background reconnect must NEVER email attendees');

    // Verify the crash-safe solo event drained onto the real server!
    const crashSafeServerId = await stagingStore.resolveServerId(
      'calendar_event',
      'local_evt_crash_proof',
    );
    assert.ok(crashSafeServerId, 'Crash-safe event create must drain cleanly on reconnect');
    const crashSafeDoc = requireData(
      await session.apiClient.GET('/api/v1/calendar/events/{id}', {
        params: { path: { id: crashSafeServerId } },
      }),
    );
    assert.equal(crashSafeDoc.summary, 'Crash-safe solo focus block');

    // Refuses confirmation while still in background.
    await assert.rejects(
      () => confirmForegroundAttendeeNotification(engine, guestEdit.id, () => appState),
      /foreground/i,
    );

    // Moving to foreground without explicit user confirmation STILL holds!
    appState = 'foreground';
    await engine.flush();
    assert.equal((await fakeMail.smtpMessages()).length, 0);

    // Explicit foreground confirmation saves the edit and emails bob@external.example once!
    await confirmForegroundAttendeeNotification(engine, guestEdit.id, () => appState);
    const doneSnap = await engine.flush();
    assert.equal(doneSnap.counts.total, 0);

    const updatedEvent = requireData(
      await session.apiClient.GET('/api/v1/calendar/events/{id}', {
        params: { path: { id: seededEvent.id } },
      }),
    );
    assert.equal(updatedEvent.location, 'Room 9');

    const sent = await waitForSmtpCountSettled(server, session, 1, t.signal);
    assert.equal(sent.length, 1);
    assert.deepEqual([...sent[0]!.to], ['bob@external.example']);
    assert.match(sent[0]!.data, /METHOD:REQUEST/);
    assert.match(sent[0]!.data, /LOCATION:Room 9/);
  });
});
