import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { MOBILE_CAPABILITIES } from '../auth/capabilities';
import type { AuthSessionState, ForegroundAppState } from '../core/contracts';
import { openDurableDatabase, type DurableStore } from '../storage/durable-db';
import {
  createDurableWave2StagingStore,
  type DurableWave2StagingStore,
} from '../storage/durable-wave2-staging';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import type { SyncClock, SyncTimerHandle } from '../sync/types';
import {
  CALENDAR_PENDING_ACTIONS,
  CALENDAR_QUEUE_ERROR_CODES,
  CalendarResponseCapabilityRequiredError,
  ONLINE_ONLY_CALENDAR_ACTIONS,
  OnlineOnlyCalendarActionError,
  assertCalendarActionQueueable,
  canQueueCalendarEventResponse,
  confirmForegroundAttendeeNotification,
  confirmSaveWithoutNotifyingAttendees,
  enqueueCalendarEventCreate,
  enqueueCalendarEventDelete,
  enqueueCalendarEventPatch,
  enqueueCalendarEventResponse,
  getCalendarResponseCapabilityNotice,
  isOnlineOnlyCalendarAction,
  registerCalendarReplayRules,
  type CalendarEventDeletePayload,
  type CalendarEventPatchPayload,
  type CalendarEventRespondPayload,
} from './calendar-replay-rules';
import { createPendingChangesEngine, type PendingChangesEngine } from './engine';
import { isValidUuid } from './mail-replay-rules';
import { createPendingChangesRegistry } from './registry';
import type { QueueAuthSession } from './types';

function createManualClock(initialMs = Date.parse('2026-12-20T08:00:00.000Z')) {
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

function createAuthSession(): QueueAuthSession {
  const state: AuthSessionState = {
    status: 'signed_in',
    instanceUrl: 'https://cal.example.test',
    familyId: 'oaf_cal_test',
    userId: 'usr_cal_1',
    protocolStatus: 'compatible',
    capabilities: [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY],
  };

  return {
    get state() {
      return state;
    },
    getAccessToken: async () => 'at_cal_valid',
    refreshSession: async () => ({
      status: 'ok',
      accessToken: 'at_cal_valid',
      accessExpiresAt: '2026-12-20T09:00:00.000Z',
    }),
    signOut: async () => undefined,
  };
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': status >= 400 ? 'application/problem+json' : 'application/json',
      ...extraHeaders,
    },
  });
}

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  readonly body: unknown;
}

describe('Wave 2 Calendar Pending Changes replay rules (#1113)', () => {
  let tempDir: string;
  let durableStore: DurableStore;
  let stagingStore: DurableWave2StagingStore;
  let engine: PendingChangesEngine;
  let clock: ReturnType<typeof createManualClock>;
  let capabilities: string[];
  let appState: ForegroundAppState;
  let requests: RecordedRequest[];
  let responder: (req: RecordedRequest) => Promise<Response> | Response;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-cal-rules-'));
    clock = createManualClock();
    capabilities = [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY];
    appState = 'foreground';
    requests = [];
    responder = () => jsonResponse({ ok: true }, 200);

    durableStore = await openDurableDatabase({
      dbPath: path.join(tempDir, 'durable.db'),
      driver: createNodeSqliteDriver(),
      now: () => clock.clock.nowIso(),
    });
    stagingStore = createDurableWave2StagingStore({
      durableStore,
      now: () => clock.clock.nowIso(),
    });

    const registry = createPendingChangesRegistry();
    registerCalendarReplayRules(registry, {
      stagingStore,
      getCapabilities: () => capabilities,
      getAppState: () => appState,
    });

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      let body: unknown = undefined;
      if (typeof init?.body === 'string' && init.body.length > 0) {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = init.body;
        }
      }
      const recorded: RecordedRequest = { method, url, headers, body };
      requests.push(recorded);
      return responder(recorded);
    };

    engine = createPendingChangesEngine({
      instanceUrl: 'https://cal.example.test',
      durableStore,
      registry,
      authSession: createAuthSession(),
      fetchImpl,
      clock: clock.clock,
    });
  });

  afterEach(async () => {
    await engine.stop();
    await durableStore.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('enforces online-only guard for recurring edits, recurring RSVPs, omitted isRecurring, and counter-proposals', async () => {
    for (const action of ONLINE_ONLY_CALENDAR_ACTIONS) {
      expect(isOnlineOnlyCalendarAction(action)).toBe(true);
      expect(() => assertCalendarActionQueueable(action)).toThrow(OnlineOnlyCalendarActionError);
    }
    expect(isOnlineOnlyCalendarAction(CALENDAR_PENDING_ACTIONS.EVENT_CREATE)).toBe(false);
    expect(() => assertCalendarActionQueueable(CALENDAR_PENDING_ACTIONS.EVENT_PATCH)).not.toThrow();

    await expect(
      enqueueCalendarEventCreate(engine, stagingStore, {
        event: {
          calendar_id: 'cal_1',
          summary: 'Weekly standup',
          start: '2026-12-21T09:00:00',
          end: '2026-12-21T09:30:00',
          // @ts-expect-error runtime guard rejects recurring creates
          recurrence: { frequency: 'weekly' },
        },
      }),
    ).rejects.toThrow(OnlineOnlyCalendarActionError);

    await expect(
      enqueueCalendarEventCreate(engine, stagingStore, {
        event: {
          calendar_id: 'cal_1',
          icalendar: 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nRRULE:FREQ=WEEKLY\r\nEND:VEVENT\r\nEND:VCALENDAR',
        },
      }),
    ).rejects.toThrow(OnlineOnlyCalendarActionError);

    await expect(
      enqueueCalendarEventPatch(engine, stagingStore, {
        serverEventId: 'evt_rec_1',
        isRecurring: true,
        patch: { summary: 'Moved' },
      }),
    ).rejects.toThrow(OnlineOnlyCalendarActionError);

    // Omitting isRecurring at runtime MUST also be rejected on PATCH, DELETE, and RSVP.
    await expect(
      enqueueCalendarEventPatch(engine, stagingStore, {
        serverEventId: 'evt_rec_unknown',
        patch: { summary: 'Moved' },
      } as unknown as Parameters<typeof enqueueCalendarEventPatch>[2]),
    ).rejects.toThrow(OnlineOnlyCalendarActionError);

    await expect(
      enqueueCalendarEventDelete(engine, stagingStore, {
        serverEventId: 'evt_rec_1',
        isRecurring: true,
      }),
    ).rejects.toThrow(OnlineOnlyCalendarActionError);

    await expect(
      enqueueCalendarEventDelete(engine, stagingStore, {
        serverEventId: 'evt_rec_unknown',
      } as unknown as Parameters<typeof enqueueCalendarEventDelete>[2]),
    ).rejects.toThrow(OnlineOnlyCalendarActionError);

    await expect(
      enqueueCalendarEventResponse(engine, stagingStore, {
        serverEventId: 'evt_rec_1',
        status: 'accepted',
        isRecurring: true,
      }),
    ).rejects.toThrow(OnlineOnlyCalendarActionError);

    await expect(
      enqueueCalendarEventResponse(engine, stagingStore, {
        serverEventId: 'evt_rec_unknown',
        status: 'accepted',
      } as unknown as Parameters<typeof enqueueCalendarEventResponse>[2]),
    ).rejects.toThrow(OnlineOnlyCalendarActionError);

    // Replay-time guard:
    // 1) Explicit isRecurring: true fails with zero HTTP requests.
    // 2) Persisted row with ETag present but isRecurring omitted verifies via GET before
    //    mutating so a recurring series can never be accidentally RSVP'd or edited!
    responder = (req) => {
      if (req.method === 'GET' && req.url.endsWith('/api/v1/calendar/events/evt_rec_unverified')) {
        return jsonResponse(
          { id: 'evt_rec_unverified', etag: '"rec-etag-1"', recurring: true },
          200,
          { ETag: '"rec-etag-1"' },
        );
      }
      throw new Error(`Unexpected mutation on recurring event: ${req.method} ${req.url}`);
    };

    await engine.enqueue({
      itemKey: 'calendar_event:evt_rec_persisted',
      entityType: 'calendar_event',
      entityId: 'evt_rec_persisted',
      action: CALENDAR_PENDING_ACTIONS.EVENT_RESPOND,
      ifMatch: '"rec-etag-0"',
      payload: {
        serverEventId: 'evt_rec_persisted',
        status: 'accepted',
        isRecurring: true,
      } as unknown as CalendarEventRespondPayload,
    });
    await engine.enqueue({
      itemKey: 'calendar_event:evt_rec_unverified',
      entityType: 'calendar_event',
      entityId: 'evt_rec_unverified',
      action: CALENDAR_PENDING_ACTIONS.EVENT_RESPOND,
      ifMatch: '"rec-etag-1"',
      payload: {
        serverEventId: 'evt_rec_unverified',
        status: 'accepted',
      } as CalendarEventRespondPayload,
    });

    await engine.start();
    const snap = await engine.flush();
    expect(snap.counts.failed).toBe(2);
    expect(snap.items.every((i) => i.lastErrorCode === CALENDAR_QUEUE_ERROR_CODES.RECURRING_ONLINE_ONLY)).toBe(true);
    // Only the verification GET ran; ZERO POST /response requests ever fired!
    expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      'GET /api/v1/calendar/events/evt_rec_unverified',
    ]);
  });

  it('creates a single event with Idempotency-Key, maps local->server ID durably, chains field-delta PATCH with fresh GET ETag, and unifies post-create serverEventId edits onto the canonical local lane', async () => {
    let createCalls = 0;
    responder = (req) => {
      if (req.method === 'POST' && req.url.endsWith('/api/v1/calendar/events')) {
        createCalls += 1;
        if (createCalls === 1) {
          // Simulate dropped response after server committed the create.
          throw new Error('simulated TCP reset after create');
        }
        return jsonResponse(
          { id: 'evt_srv_42', etag: '"evt_srv_42-v1"', recurring: false },
          201,
          { ETag: '"evt_srv_42-v1"' },
        );
      }
      if (req.method === 'GET' && req.url.endsWith('/api/v1/calendar/events/evt_srv_42')) {
        return jsonResponse(
          { id: 'evt_srv_42', etag: '"evt_srv_42-v2"', recurring: false },
          200,
          { ETag: '"evt_srv_42-v2"' },
        );
      }
      if (req.method === 'PATCH' && req.url.endsWith('/api/v1/calendar/events/evt_srv_42')) {
        return jsonResponse(
          { id: 'evt_srv_42', etag: '"evt_srv_42-v3"', recurring: false },
          200,
          { ETag: '"evt_srv_42-v3"' },
        );
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const created = await enqueueCalendarEventCreate(engine, stagingStore, {
      localEventId: 'local_evt_chain_1',
      event: {
        calendar_id: 'cal_local_1',
        summary: 'Dentist',
        start: '2026-12-22T10:00:00',
        end: '2026-12-22T11:00:00',
        timezone: 'America/Los_Angeles',
      },
    });
    expect(isValidUuid(created.record.idempotencyKey)).toBe(true);

    // Pre-create chained offline field-delta PATCH against localEventId.
    const preCreatePatch = await enqueueCalendarEventPatch(engine, stagingStore, {
      localEventId: 'local_evt_chain_1',
      isRecurring: false,
      patch: { location: 'Suite 400' },
    });
    expect(preCreatePatch.itemKey).toBe('calendar_event:local_evt_chain_1');

    await engine.start();
    const afterDrop = await engine.flush();
    expect(afterDrop.counts.waitingRetry).toBe(1);
    expect(afterDrop.counts.total).toBe(2);

    const linkAfterDrop = await stagingStore.getEntityLink('calendar_event', 'local_evt_chain_1');
    expect(linkAfterDrop?.createDispatched).toBe(true);
    expect(linkAfterDrop?.serverId).toBeNull();

    const afterRetry = await engine.flush({ ignoreBackoff: true });
    expect(afterRetry.counts.total).toBe(0);

    expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      'POST /api/v1/calendar/events',
      'POST /api/v1/calendar/events',
      'GET /api/v1/calendar/events/evt_srv_42',
      'PATCH /api/v1/calendar/events/evt_srv_42',
    ]);
    // Both POST attempts used the exact same UUID Idempotency-Key.
    expect(requests[0]?.headers.get('Idempotency-Key')).toBe(created.record.idempotencyKey);
    expect(requests[1]?.headers.get('Idempotency-Key')).toBe(created.record.idempotencyKey);
    expect(requests[3]?.headers.get('If-Match')).toBe('"evt_srv_42-v2"');
    // PATCH sent ONLY the changed field (field-delta).
    expect(requests[3]?.body).toEqual({ location: 'Suite 400' });

    const finalLink = await stagingStore.getEntityLink('calendar_event', 'local_evt_chain_1');
    expect(finalLink).toMatchObject({
      localId: 'local_evt_chain_1',
      serverId: 'evt_srv_42',
      etag: '"evt_srv_42-v3"',
      etagTrusted: true,
    });

    // Post-create PATCH keyed ONLY by serverEventId MUST serialize onto the exact same
    // canonical `calendar_event:local_evt_chain_1` lane (zero dual-lane races!).
    await engine.stop();
    const postCreatePatch = await enqueueCalendarEventPatch(engine, stagingStore, {
      serverEventId: 'evt_srv_42',
      isRecurring: false,
      patch: { summary: 'Dentist updated by serverId' },
    });
    expect(postCreatePatch.itemKey).toBe(preCreatePatch.itemKey);
    expect(postCreatePatch.entityId).toBe('local_evt_chain_1');
    expect(postCreatePatch.payload).toMatchObject({
      localEventId: 'local_evt_chain_1',
      serverEventId: 'evt_srv_42',
    });
  });

  it('replays field-delta PATCH with LWW on 412 (re-reads latest ETag and sends only offline changed fields) and routes 404 to Sync issues without blocking other items', async () => {
    let patchCount = 0;
    responder = (req) => {
      if (req.method === 'PATCH' && req.url.endsWith('/api/v1/calendar/events/evt_lww')) {
        patchCount += 1;
        if (patchCount === 1) {
          expect(req.headers.get('If-Match')).toBe('"etag-v1"');
          return jsonResponse(
            {
              status: 412,
              code: 'precondition_failed',
              detail: 'This item changed. Reload it and try again.',
            },
            412,
          );
        }
        expect(req.headers.get('If-Match')).toBe('"etag-v2"');
        return jsonResponse(
          { id: 'evt_lww', etag: '"etag-v3"', summary: 'Offline title', location: 'Server room' },
          200,
          { ETag: '"etag-v3"' },
        );
      }
      if (req.method === 'GET' && req.url.endsWith('/api/v1/calendar/events/evt_lww')) {
        return jsonResponse(
          {
            id: 'evt_lww',
            etag: '"etag-v2"',
            recurring: false,
            summary: 'Original title',
            location: 'Server room',
          },
          200,
          { ETag: '"etag-v2"' },
        );
      }
      if (req.method === 'PATCH' && req.url.endsWith('/api/v1/calendar/events/evt_deleted')) {
        return jsonResponse(
          { status: 404, code: 'not_found', detail: 'Event not found' },
          404,
        );
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    await enqueueCalendarEventPatch(engine, stagingStore, {
      serverEventId: 'evt_deleted',
      ifMatch: '"etag-del-1"',
      isRecurring: false,
      patch: { summary: 'Edit on deleted event' },
    });
    await enqueueCalendarEventPatch(engine, stagingStore, {
      serverEventId: 'evt_lww',
      ifMatch: '"etag-v1"',
      isRecurring: false,
      patch: { summary: 'Offline title' },
    });

    await engine.start();
    const snap = await engine.flush();

    // evt_lww succeeded via LWW 412 re-read; evt_deleted failed (Sync issue) without blocking evt_lww.
    expect(snap.counts.total).toBe(1);
    expect(snap.counts.failed).toBe(1);
    expect(snap.items[0]?.entityId).toBe('evt_deleted');
    expect(snap.items[0]?.lastErrorCode).toBe('not_found');

    const lwwPatches = requests.filter(
      (r) => r.method === 'PATCH' && r.url.endsWith('/api/v1/calendar/events/evt_lww'),
    );
    expect(lwwPatches).toHaveLength(2);
    expect(lwwPatches[0]?.body).toEqual({ summary: 'Offline title' });
    expect(lwwPatches[1]?.body).toEqual({ summary: 'Offline title' });
  });

  it('treats 404 and 410 on DELETE as clean success (not a Sync issue) and passes following_tasks_action', async () => {
    responder = (req) => {
      if (req.method === 'DELETE' && req.url.includes('/api/v1/calendar/events/evt_gone_404')) {
        expect(req.headers.get('If-Match')).toBe('"etag-404"');
        expect(new URL(req.url).searchParams.get('following_tasks_action')).toBe('delete');
        return jsonResponse({ status: 404, code: 'not_found', detail: 'Already deleted' }, 404);
      }
      if (req.method === 'DELETE' && req.url.includes('/api/v1/calendar/events/evt_gone_410')) {
        expect(req.headers.get('If-Match')).toBe('"etag-410"');
        return jsonResponse({ status: 410, code: 'gone', detail: 'Gone' }, 410);
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    await enqueueCalendarEventDelete(engine, stagingStore, {
      serverEventId: 'evt_gone_404',
      ifMatch: '"etag-404"',
      isRecurring: false,
      followingTasksAction: 'delete',
    });
    await enqueueCalendarEventDelete(engine, stagingStore, {
      serverEventId: 'evt_gone_410',
      ifMatch: '"etag-410"',
      isRecurring: false,
    });

    await engine.start();
    const snap = await engine.flush();
    expect(snap.counts.total).toBe(0);
    expect(snap.counts.failed).toBe(0);
    expect(snap.counts.stuck).toBe(0);
  });

  it('short-circuits deleting an offline-created event that was never dispatched (pending, waiting_user, or failed) without sending any HTTP requests or invite emails', async () => {
    // Case A: Offline create + chained patch (pending, never dispatched) -> deleted offline.
    const pendingCreate = await enqueueCalendarEventCreate(engine, stagingStore, {
      localEventId: 'local_cancel_pending',
      event: {
        calendar_id: 'cal_1',
        summary: 'Draft meeting',
        start: '2026-12-26T10:00:00',
        end: '2026-12-26T11:00:00',
      },
    });
    await enqueueCalendarEventPatch(engine, stagingStore, {
      localEventId: pendingCreate.localEventId,
      isRecurring: false,
      patch: { location: 'Room 2' },
    });

    const delPending = await enqueueCalendarEventDelete(engine, stagingStore, {
      localEventId: pendingCreate.localEventId,
      isRecurring: false,
    });
    expect(delPending).toBeNull();
    expect(await durableStore.listPendingChangesForItem(pendingCreate.itemKey)).toEqual([]);
    expect(await stagingStore.getEntityLink('calendar_event', pendingCreate.localEventId)).toBeNull();

    // Case B: Offline attendee-notifying create held in `waiting_user` -> deleted offline.
    const heldCreate = await enqueueCalendarEventCreate(engine, stagingStore, {
      localEventId: 'local_cancel_waiting',
      event: {
        calendar_id: 'cal_1',
        summary: 'Cancelled invite dinner',
        start: '2026-12-27T19:00:00',
        end: '2026-12-27T21:00:00',
        attendees: ['guest@example.org'],
      },
      notifyAttendees: true,
      sendInvitationsFrom: 'sid_alice_1',
    });

    await engine.start();
    const heldSnap = await engine.flush();
    expect(heldSnap.counts.waitingUser).toBe(1);
    expect(requests).toHaveLength(0);

    const delWaiting = await enqueueCalendarEventDelete(engine, stagingStore, {
      localEventId: heldCreate.localEventId,
      isRecurring: false,
    });
    expect(delWaiting).toBeNull();
    expect(await durableStore.listPendingChangesForItem(heldCreate.itemKey)).toEqual([]);
    expect(await stagingStore.getEntityLink('calendar_event', heldCreate.localEventId)).toBeNull();

    // Case C: Offline create that failed before dispatch (`createDispatched === false`) -> deleted offline.
    await engine.stop();
    const failedCreate = await enqueueCalendarEventCreate(engine, stagingStore, {
      localEventId: 'local_cancel_failed',
      event: {
        calendar_id: 'cal_1',
        summary: 'Pre-dispatch failed event',
        start: '2026-12-28T10:00:00',
        end: '2026-12-28T11:00:00',
      },
    });
    await durableStore.updatePendingChange(failedCreate.record.id, {
      status: 'failed',
      lastError: 'local pre-dispatch failure',
      lastErrorCode: 'validation_failed',
    });
    await engine.start();

    const delFailed = await enqueueCalendarEventDelete(engine, stagingStore, {
      localEventId: failedCreate.localEventId,
      isRecurring: false,
    });
    expect(delFailed).toBeNull();
    expect(await durableStore.listPendingChangesForItem(failedCreate.itemKey)).toEqual([]);
    expect(await stagingStore.getEntityLink('calendar_event', failedCreate.localEventId)).toBeNull();

    const finalSnap = await engine.flush();
    expect(finalSnap.counts.total).toBe(0);
    expect(requests).toHaveLength(0);
  });

  it('gates single-event RSVP on calendar_response_idempotency with "Needs Outpost server 1.0.4 or later" and retries 412 after re-reading with new ETag and the SAME Idempotency-Key', async () => {
    // 1. Capability absent: helper reports notice and enqueue throws when capabilities are checked.
    capabilities = [MOBILE_CAPABILITIES.MOBILE_OAUTH];
    expect(canQueueCalendarEventResponse(capabilities)).toBe(false);
    expect(getCalendarResponseCapabilityNotice(capabilities)).toBe(
      'Needs Outpost server 1.0.4 or later',
    );
    await expect(
      enqueueCalendarEventResponse(engine, stagingStore, {
        serverEventId: 'evt_inv_1',
        status: 'accepted',
        ifMatch: '"inv-v1"',
        isRecurring: false,
        capabilities,
      }),
    ).rejects.toThrow(CalendarResponseCapabilityRequiredError);

    // If an RSVP was already queued and capabilities later lack calendar_response_idempotency,
    // replay holds in waiting_user with the exact version notice and sends ZERO requests.
    const rsvpRecord = await enqueueCalendarEventResponse(engine, stagingStore, {
      serverEventId: 'evt_inv_1',
      status: 'accepted',
      ifMatch: '"inv-v1"',
      isRecurring: false,
    });
    expect(isValidUuid(rsvpRecord.idempotencyKey)).toBe(true);

    await engine.start();
    const gatedSnap = await engine.flush();
    expect(requests).toHaveLength(0);
    expect(gatedSnap.counts.waitingUser).toBe(1);
    expect(gatedSnap.items[0]?.lastErrorCode).toBe(
      CALENDAR_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_RESPONSE_IDEMPOTENCY,
    );
    expect(gatedSnap.items[0]?.lastError).toContain('Needs Outpost server 1.0.4 or later');

    // 2. Enable capability; server returns 412 on stale ETag -> rule re-reads GET and retries
    // POST /response with the NEW ETag and the EXACT SAME Idempotency-Key!
    capabilities = [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY];
    expect(canQueueCalendarEventResponse(capabilities)).toBe(true);
    expect(getCalendarResponseCapabilityNotice(capabilities)).toBeNull();

    let postCount = 0;
    responder = (req) => {
      if (req.method === 'POST' && req.url.endsWith('/api/v1/calendar/events/evt_inv_1/response')) {
        postCount += 1;
        if (postCount === 1) {
          expect(req.headers.get('If-Match')).toBe('"inv-v1"');
          return jsonResponse(
            { status: 412, code: 'precondition_failed', detail: 'Stale ETag' },
            412,
          );
        }
        expect(req.headers.get('If-Match')).toBe('"inv-v2"');
        return jsonResponse(
          { id: 'evt_inv_1', etag: '"inv-v3"', participation: 'accepted', recurring: false },
          200,
          { ETag: '"inv-v3"' },
        );
      }
      if (req.method === 'GET' && req.url.endsWith('/api/v1/calendar/events/evt_inv_1')) {
        return jsonResponse(
          { id: 'evt_inv_1', etag: '"inv-v2"', participation: 'needs_action', recurring: false },
          200,
          { ETag: '"inv-v2"' },
        );
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    await engine.retryItem(rsvpRecord.id);
    const doneSnap = await engine.flush();
    expect(doneSnap.counts.total).toBe(0);

    expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      'POST /api/v1/calendar/events/evt_inv_1/response',
      'GET /api/v1/calendar/events/evt_inv_1',
      'POST /api/v1/calendar/events/evt_inv_1/response',
    ]);
    // Both POST /response attempts MUST carry the exact same Idempotency-Key!
    expect(requests[0]?.headers.get('Idempotency-Key')).toBe(rsvpRecord.idempotencyKey);
    expect(requests[2]?.headers.get('Idempotency-Key')).toBe(rsvpRecord.idempotencyKey);
    expect(requests[0]?.body).toEqual({ status: 'accepted' });
    expect(requests[2]?.body).toEqual({ status: 'accepted' });
  });

  it('holds offline edits with notify_attendees strictly in waiting_user until confirmed in foreground (never silently emails attendees on background reconnect)', async () => {
    responder = (req) => {
      if (req.method === 'PATCH' && req.url.includes('/api/v1/calendar/events/evt_guests')) {
        return jsonResponse(
          { id: 'evt_guests', etag: '"g-v2"', summary: 'Updated with guests' },
          200,
          { ETag: '"g-v2"' },
        );
      }
      if (req.method === 'PATCH' && req.url.includes('/api/v1/calendar/events/evt_private')) {
        return jsonResponse(
          { id: 'evt_private', etag: '"p-v2"', summary: 'Private edit' },
          200,
          { ETag: '"p-v2"' },
        );
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const guestEdit = await enqueueCalendarEventPatch(engine, stagingStore, {
      serverEventId: 'evt_guests',
      ifMatch: '"g-v1"',
      isRecurring: false,
      patch: { summary: 'Updated with guests', location: 'Room 9' },
      notifyAttendees: true,
      sendInvitationsFrom: 'sid_alice_1',
      sendInvitationsTo: ['bob@example.org', 'cy@example.org'],
    });
    await enqueueCalendarEventPatch(engine, stagingStore, {
      serverEventId: 'evt_private',
      ifMatch: '"p-v1"',
      isRecurring: false,
      patch: { summary: 'Private edit' },
    });

    // Reconnect in background: private edit drains immediately, guest edit holds in waiting_user!
    appState = 'background';
    await engine.start();
    const bgSnap = await engine.flush();

    expect(bgSnap.counts.total).toBe(1);
    expect(bgSnap.counts.waitingUser).toBe(1);
    expect(bgSnap.items[0]?.id).toBe(guestEdit.id);
    expect(bgSnap.items[0]?.lastErrorCode).toBe(
      CALENDAR_QUEUE_ERROR_CODES.ATTENDEE_NOTIFY_REQUIRES_FOREGROUND_CONFIRMATION,
    );
    // ZERO requests sent for evt_guests; evt_private drained cleanly!
    expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
      '/api/v1/calendar/events/evt_private',
    ]);

    // Refuses foreground confirmation while app is still in background.
    await expect(
      confirmForegroundAttendeeNotification(engine, guestEdit.id, () => appState),
    ).rejects.toThrow(/foreground/i);

    // Foreground reconnect WITHOUT explicit user confirmation STILL holds in waiting_user.
    appState = 'foreground';
    await engine.retryItem(guestEdit.id);
    const unconfirmedFgSnap = await engine.flush();
    expect(unconfirmedFgSnap.counts.waitingUser).toBe(1);
    expect(requests).toHaveLength(1);

    // User confirms in foreground while offline (engine stopped), then app backgrounds
    // before reconnect flush actually runs -> STILL held in waiting_user with zero HTTP calls!
    await engine.stop();
    await confirmForegroundAttendeeNotification(engine, guestEdit.id, () => 'foreground');
    appState = 'background';
    await engine.start();
    const backgroundedAfterConfirm = await engine.flush();
    expect(backgroundedAfterConfirm.counts.waitingUser).toBe(1);
    expect(requests).toHaveLength(1);

    // Back in foreground and confirmed -> sends PATCH with send_invitations_from & send_invitations_to.
    appState = 'foreground';
    await engine.retryItem(guestEdit.id);
    const finalSnap = await engine.flush();
    expect(finalSnap.counts.total).toBe(0);
    expect(requests).toHaveLength(2);

    const sentUrl = new URL(requests[1]!.url);
    expect(sentUrl.pathname).toBe('/api/v1/calendar/events/evt_guests');
    expect(sentUrl.searchParams.get('send_invitations_from')).toBe('sid_alice_1');
    expect(sentUrl.searchParams.getAll('send_invitations_to')).toEqual([
      'bob@example.org',
      'cy@example.org',
    ]);
  });

  it('fails closed when attendees are present without notifyAttendees, forbids pre-confirmation at enqueue, and refuses confirmSaveWithoutNotifyingAttendees on synced calendars', async () => {
    // Disallow setting foregroundNotifyConfirmed: true directly at enqueue time (Nit 7).
    await expect(
      enqueueCalendarEventPatch(engine, stagingStore, {
        serverEventId: 'evt_preconfirm',
        ifMatch: '"e1"',
        isRecurring: false,
        patch: { location: 'Room 5' },
        notifyAttendees: true,
        foregroundNotifyConfirmed: true,
      } as unknown as Parameters<typeof enqueueCalendarEventPatch>[2]),
    ).rejects.toThrow(/foregroundNotifyConfirmed/i);

    // 1. Create with non-empty attendees and OMITTED notifyAttendees -> MUST fail-closed into waiting_user!
    const implicitAttendeeCreate = await enqueueCalendarEventCreate(engine, stagingStore, {
      localEventId: 'local_fail_closed_create',
      event: {
        calendar_id: 'cal_local_1',
        summary: 'Team lunch',
        start: '2026-12-29T12:00:00',
        end: '2026-12-29T13:00:00',
        attendees: ['bob@example.org'],
      },
    });

    // 2. Patch modifying attendees with OMITTED notifyAttendees -> MUST fail-closed into waiting_user!
    const implicitAttendeePatch = await enqueueCalendarEventPatch(engine, stagingStore, {
      serverEventId: 'evt_implicit_patch',
      ifMatch: '"ip-v1"',
      isRecurring: false,
      patch: { attendees: ['carol@example.org'] },
    });

    // 3. Delete with hasExternalAttendees: true and OMITTED notifyAttendees -> MUST fail-closed!
    const implicitAttendeeDelete = await enqueueCalendarEventDelete(engine, stagingStore, {
      serverEventId: 'evt_implicit_delete',
      ifMatch: '"id-v1"',
      isRecurring: false,
      hasExternalAttendees: true,
    });

    // 4. Synced calendar event with attendees even when notifyAttendees: false -> MUST still hold!
    const syncedPatch = await enqueueCalendarEventPatch(engine, stagingStore, {
      serverEventId: 'evt_synced_guests',
      ifMatch: '"sg-v1"',
      isRecurring: false,
      patch: { location: 'New synced room' },
      hasExternalAttendees: true,
      isSyncedCalendar: true,
      notifyAttendees: false,
    });

    // 5. Local calendar event with attendees and EXPLICIT notifyAttendees: false -> allowed without hold!
    responder = (req) => {
      if (req.method === 'POST' && req.url.endsWith('/api/v1/calendar/events')) {
        return jsonResponse(
          { id: 'evt_local_silent', etag: '"ls-v1"', recurring: false },
          201,
          { ETag: '"ls-v1"' },
        );
      }
      if (req.method === 'PATCH' && req.url.endsWith('/api/v1/calendar/events/evt_synced_guests')) {
        return jsonResponse({ id: 'evt_synced_guests', etag: '"sg-v2"' }, 200, { ETag: '"sg-v2"' });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    await enqueueCalendarEventCreate(engine, stagingStore, {
      localEventId: 'local_explicit_silent_create',
      event: {
        calendar_id: 'cal_local_1',
        summary: 'Local note with guest list (no email)',
        start: '2026-12-29T15:00:00',
        end: '2026-12-29T16:00:00',
        attendees: ['bob@example.org'],
      },
      notifyAttendees: false,
    });

    await engine.start();
    const snap = await engine.flush();

    // Only the explicit-silent local create drained; all 4 fail-closed items held in waiting_user!
    expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      'POST /api/v1/calendar/events',
    ]);
    expect(snap.counts.waitingUser).toBe(4);
    const heldIds = new Set(snap.items.map((i) => i.id));
    expect(heldIds.has(implicitAttendeeCreate.record.id)).toBe(true);
    expect(heldIds.has(implicitAttendeePatch.id)).toBe(true);
    expect(heldIds.has(implicitAttendeeDelete!.id)).toBe(true);
    expect(heldIds.has(syncedPatch.id)).toBe(true);

    // Synced calendar event MUST reject confirmSaveWithoutNotifyingAttendees!
    await expect(
      confirmSaveWithoutNotifyingAttendees(engine, syncedPatch.id),
    ).rejects.toThrow(/synced/i);

    // Explicit foreground confirmation DOES allow the synced-calendar edit to flush.
    await confirmForegroundAttendeeNotification(engine, syncedPatch.id, () => 'foreground');
    const afterSyncedConfirm = await engine.flush();
    expect(afterSyncedConfirm.counts.waitingUser).toBe(3);
    expect(requests).toHaveLength(2);
    expect(new URL(requests[1]!.url).pathname).toBe('/api/v1/calendar/events/evt_synced_guests');
  });

  it('allows resolving a local notify_attendees waiting_user hold by saving without notifying attendees', async () => {
    responder = (req) => {
      if (req.method === 'PATCH' && req.url.includes('/api/v1/calendar/events/evt_quiet')) {
        return jsonResponse({ id: 'evt_quiet', etag: '"q-v2"' }, 200, { ETag: '"q-v2"' });
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    const record = await enqueueCalendarEventPatch(engine, stagingStore, {
      serverEventId: 'evt_quiet',
      ifMatch: '"q-v1"',
      isRecurring: false,
      patch: { location: 'Quiet room' },
      hasExternalAttendees: true,
      notifyAttendees: true,
      sendInvitationsFrom: 'sid_alice_1',
    });

    await engine.start();
    const held = await engine.flush();
    expect(held.counts.waitingUser).toBe(1);
    expect(requests).toHaveLength(0);

    await confirmSaveWithoutNotifyingAttendees(engine, record.id);
    const saved = await engine.flush();
    expect(saved.counts.total).toBe(0);
    expect(requests).toHaveLength(1);

    const sentUrl = new URL(requests[0]!.url);
    expect(sentUrl.searchParams.get('send_invitations_from')).toBeNull();
    expect(sentUrl.searchParams.getAll('send_invitations_to')).toEqual([]);

    // Verify typed payload narrowing compiles cleanly for delete and patch shapes.
    const _deleteSample: CalendarEventDeletePayload = {
      serverEventId: 'evt_x',
      followingTasksAction: 'keep',
    };
    const _patchSample: CalendarEventPatchPayload = {
      serverEventId: 'evt_x',
      patch: { summary: 'x' },
    };
    expect(_deleteSample.followingTasksAction).toBe('keep');
    expect(_patchSample.patch.summary).toBe('x');
  });

  it('re-reads on DELETE 412, handles dispatched-link local delete without serverId, and avoids duplicate POST when create link already has serverId', async () => {
    let deleteCount = 0;
    responder = (req) => {
      if (req.method === 'DELETE' && req.url.endsWith('/api/v1/calendar/events/evt_del_lww')) {
        deleteCount += 1;
        if (deleteCount === 1) {
          expect(req.headers.get('If-Match')).toBe('"del-v1"');
          return jsonResponse({ status: 412, code: 'precondition_failed' }, 412);
        }
        expect(req.headers.get('If-Match')).toBe('"del-v2"');
        return new Response(null, { status: 204 });
      }
      if (req.method === 'GET' && req.url.endsWith('/api/v1/calendar/events/evt_del_lww')) {
        return jsonResponse(
          { id: 'evt_del_lww', etag: '"del-v2"', recurring: false },
          200,
          { ETag: '"del-v2"' },
        );
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    // 1. Delete hitting 412 re-reads and succeeds cleanly.
    await enqueueCalendarEventDelete(engine, stagingStore, {
      serverEventId: 'evt_del_lww',
      ifMatch: '"del-v1"',
      isRecurring: false,
    });

    // 2. Local link that had createDispatched: true but no serverId (uncertain dispatch)
    // queues delete rather than silently discarding at enqueue, and if still uncreated at
    // replay resolves cleanly.
    await stagingStore.upsertEntityLink({
      entityType: 'calendar_event',
      localId: 'local_dispatched_no_server',
      createDispatched: true,
    });
    const queuedDel = await enqueueCalendarEventDelete(engine, stagingStore, {
      localEventId: 'local_dispatched_no_server',
      isRecurring: false,
    });
    expect(queuedDel).not.toBeNull();

    // 3. Create whose durable link already has serverId (crash between link write and row delete)
    // short-circuits cleanly without sending a duplicate POST.
    const crashCreate = await enqueueCalendarEventCreate(engine, stagingStore, {
      localEventId: 'local_already_created',
      event: {
        calendar_id: 'cal_1',
        summary: 'Already created before crash',
        start: '2026-12-23T10:00:00',
        end: '2026-12-23T11:00:00',
      },
    });
    await stagingStore.upsertEntityLink({
      entityType: 'calendar_event',
      localId: crashCreate.localEventId,
      serverId: 'evt_srv_recovered',
      etag: '"rec-v1"',
      etagTrusted: true,
    });

    await engine.start();
    const snap = await engine.flush();
    expect(snap.counts.total).toBe(0);
    expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      'DELETE /api/v1/calendar/events/evt_del_lww',
      'GET /api/v1/calendar/events/evt_del_lww',
      'DELETE /api/v1/calendar/events/evt_del_lww',
    ]);
    expect(
      await stagingStore.getEntityLink('calendar_event', 'local_dispatched_no_server'),
    ).toBeNull();
  });

  it('refuses PATCH 412 retry if server event became recurring and enforces foreground hold on attendee-notifying create and delete', async () => {
    responder = (req) => {
      if (req.method === 'PATCH' && req.url.endsWith('/api/v1/calendar/events/evt_became_rec')) {
        return jsonResponse({ status: 412, code: 'precondition_failed' }, 412);
      }
      if (req.method === 'GET' && req.url.endsWith('/api/v1/calendar/events/evt_became_rec')) {
        return jsonResponse(
          { id: 'evt_became_rec', etag: '"rec-v2"', recurring: true },
          200,
          { ETag: '"rec-v2"' },
        );
      }
      throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    };

    await enqueueCalendarEventPatch(engine, stagingStore, {
      serverEventId: 'evt_became_rec',
      ifMatch: '"rec-v1"',
      isRecurring: false,
      patch: { summary: 'Offline edit' },
    });
    const notifyCreate = await enqueueCalendarEventCreate(engine, stagingStore, {
      event: {
        calendar_id: 'cal_1',
        summary: 'Invite dinner',
        start: '2026-12-24T19:00:00',
        end: '2026-12-24T21:00:00',
        attendees: ['guest@example.org'],
      },
      notifyAttendees: true,
      sendInvitationsFrom: 'sid_alice_1',
    });
    const notifyDelete = await enqueueCalendarEventDelete(engine, stagingStore, {
      serverEventId: 'evt_cancel_guests',
      ifMatch: '"cg-v1"',
      isRecurring: false,
      notifyAttendees: true,
      sendInvitationsFrom: 'sid_alice_1',
    });

    await engine.start();
    const snap = await engine.flush();
    expect(snap.counts.failed).toBe(1);
    expect(snap.counts.waitingUser).toBe(2);

    const byId = new Map(snap.items.map((item) => [item.id, item]));
    const recItem = snap.items.find((i) => i.entityId === 'evt_became_rec');
    expect(recItem?.lastErrorCode).toBe(CALENDAR_QUEUE_ERROR_CODES.RECURRING_ONLINE_ONLY);
    expect(byId.get(notifyCreate.record.id)?.lastErrorCode).toBe(
      CALENDAR_QUEUE_ERROR_CODES.ATTENDEE_NOTIFY_REQUIRES_FOREGROUND_CONFIRMATION,
    );
    expect(byId.get(notifyDelete!.id)?.lastErrorCode).toBe(
      CALENDAR_QUEUE_ERROR_CODES.ATTENDEE_NOTIFY_REQUIRES_FOREGROUND_CONFIRMATION,
    );
  });
});
