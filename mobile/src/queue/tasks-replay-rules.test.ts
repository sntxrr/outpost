import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { MOBILE_CAPABILITIES } from '../auth/capabilities';
import type { AuthSessionState } from '../core/contracts';
import { openDurableDatabase, type DurableStore } from '../storage/durable-db';
import {
  createDurableWave2StagingStore,
  type DurableWave2StagingStore,
} from '../storage/durable-wave2-staging';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import type { SyncClock, SyncTimerHandle } from '../sync/types';
import { createPendingChangesEngine, type PendingChangesEngine } from './engine';
import { isValidUuid } from './mail-replay-rules';
import { createPendingChangesRegistry } from './registry';
import {
  ONLINE_ONLY_TASK_ACTIONS,
  OnlineOnlyTaskActionError,
  TASK_PENDING_ACTIONS,
  TASK_QUEUE_ERROR_CODES,
  assertTaskActionQueueable,
  canUseTaskWaitingOnEmail,
  copyTaskDescriptionConflictText,
  enqueueAddToTaskLink,
  enqueueTaskArchive,
  enqueueTaskComplete,
  enqueueTaskCreate,
  enqueueTaskDelete,
  enqueueTaskDescriptionUpdate,
  enqueueTaskListOps,
  enqueueTaskMove,
  enqueueTaskScalarPatch,
  enqueueTaskSnooze,
  enqueueTaskUnarchive,
  enqueueTaskUncomplete,
  getTaskWaitingOnEmailCapabilityNotice,
  isOnlineOnlyTaskAction,
  isTaskSyncIssueNotFound,
  registerTaskReplayRules,
  resolveTaskDescriptionConflictOverwrite,
  resolveTaskDescriptionConflictReloadLatest,
  resolveTaskRecurringCompletionForceComplete,
  resolveTaskSyncIssueDiscard,
  resolveTaskSyncIssueSaveAsNew,
} from './tasks-replay-rules';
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
    instanceUrl: 'https://tasks.example.test',
    familyId: 'oaf_tasks_test',
    userId: 'usr_tasks_1',
    protocolStatus: 'compatible',
    capabilities: [],
  };

  return {
    get state() {
      return state;
    },
    getAccessToken: async () => 'at_tasks_valid',
    refreshSession: async () => ({
      status: 'ok',
      accessToken: 'at_tasks_valid',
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

describe('Wave 2 Tasks Pending Changes replay rules (#1117)', () => {
  let tempDir: string;
  let durableStore: DurableStore;
  let stagingStore: DurableWave2StagingStore;
  let engine: PendingChangesEngine;
  let clock: ReturnType<typeof createManualClock>;
  let capabilities: string[];
  let requests: RecordedRequest[];
  let responder: (req: RecordedRequest) => Promise<Response> | Response;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-task-rules-'));
    clock = createManualClock();
    capabilities = [MOBILE_CAPABILITIES.TASK_WAITING_ON_EMAIL];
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
    registerTaskReplayRules(registry, {
      stagingStore,
      durableStore,
      getCapabilities: () => capabilities,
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
      instanceUrl: 'https://tasks.example.test',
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

  it('rejects online-only Stage (column) management actions cleanly', () => {
    for (const action of ONLINE_ONLY_TASK_ACTIONS) {
      expect(isOnlineOnlyTaskAction(action)).toBe(true);
      expect(() => assertTaskActionQueueable(action)).toThrow(OnlineOnlyTaskActionError);
    }
    expect(isOnlineOnlyTaskAction(TASK_PENDING_ACTIONS.TASK_CREATE)).toBe(false);
    expect(() => assertTaskActionQueueable(TASK_PENDING_ACTIONS.TASK_CREATE)).not.toThrow();
  });

  it('creates a task with Idempotency-Key, resolves local subtask parent_id, and shares one canonical lane across pre- and post-create edits', async () => {
    let parentCreateAttempts = 0;
    responder = (req) => {
      if (req.method === 'POST' && req.url.endsWith('/api/v1/tasks')) {
        const body = req.body as Record<string, unknown>;
        if (body.title === 'Launch checklist') {
          parentCreateAttempts += 1;
          if (parentCreateAttempts === 1) {
            return jsonResponse({ detail: 'temporary error' }, 503);
          }
          return jsonResponse(
            { id: 'tsk_parent_1', title: 'Launch checklist', etag: '"tsk_v1"' },
            201,
            { ETag: '"tsk_v1"' },
          );
        }
        expect(body.parent_id).toBe('tsk_parent_1');
        return jsonResponse(
          { id: 'tsk_sub_1', parent_id: 'tsk_parent_1', title: 'Verify backups', etag: '"sub_v1"' },
          201,
          { ETag: '"sub_v1"' },
        );
      }
      if (req.method === 'GET' && req.url.endsWith('/api/v1/tasks/tsk_parent_1')) {
        return jsonResponse(
          { id: 'tsk_parent_1', title: 'Launch checklist', etag: '"tsk_v1_fresh"' },
          200,
          { ETag: '"tsk_v1_fresh"' },
        );
      }
      if (req.method === 'PATCH' && req.url.endsWith('/api/v1/tasks/tsk_parent_1')) {
        const body = req.body as Record<string, unknown>;
        if (body.priority === 'high') {
          expect(req.headers.get('If-Match')).toBe('"tsk_v1_fresh"');
          return jsonResponse(
            { id: 'tsk_parent_1', title: 'Launch checklist', priority: 'high', etag: '"tsk_v2"' },
            200,
            { ETag: '"tsk_v2"' },
          );
        }
        expect(req.headers.get('If-Match')).toBe('"tsk_v2"');
        return jsonResponse(
          { id: 'tsk_parent_1', title: 'Launch checklist (final)', priority: 'high', etag: '"tsk_v3"' },
          200,
          { ETag: '"tsk_v3"' },
        );
      }
      return jsonResponse({ detail: 'unexpected' }, 500);
    };

    const parent = await enqueueTaskCreate(engine, stagingStore, {
      localTaskId: 'local_tsk_parent',
      task: { title: 'Launch checklist' },
    });
    expect(isValidUuid(parent.idempotencyKey)).toBe(true);
    expect(parent.itemKey).toBe('task:local_tsk_parent');

    // Subtask referencing the offline-created parent's localTaskId.
    const subtask = await enqueueTaskCreate(engine, stagingStore, {
      localTaskId: 'local_tsk_sub',
      localParentTaskId: parent.localTaskId,
      task: { title: 'Verify backups' },
    });
    expect(subtask.itemKey).toBe('task:local_tsk_sub');

    // Chained scalar PATCH queued offline before parent create completes.
    const chainedPatch = await enqueueTaskScalarPatch(engine, stagingStore, {
      localTaskId: parent.localTaskId,
      patch: { priority: 'high' },
    });
    expect(chainedPatch.itemKey).toBe('task:local_tsk_parent');

    await engine.start();
    const firstPass = await engine.flush();
    expect(firstPass.counts.waitingRetry).toBeGreaterThanOrEqual(1);

    const secondPass = await engine.flush({ ignoreBackoff: true });
    expect(secondPass.counts.total).toBe(0);

    // Same Idempotency-Key reused across parent create retry.
    const parentPosts = requests.filter(
      (r) => r.method === 'POST' && (r.body as Record<string, unknown>)?.title === 'Launch checklist',
    );
    expect(parentPosts).toHaveLength(2);
    expect(parentPosts[0]!.headers.get('Idempotency-Key')).toBe(parent.idempotencyKey);
    expect(parentPosts[1]!.headers.get('Idempotency-Key')).toBe(parent.idempotencyKey);

    expect(await stagingStore.resolveServerId('task', 'local_tsk_parent')).toBe('tsk_parent_1');
    expect(await stagingStore.resolveServerId('task', 'local_tsk_sub')).toBe('tsk_sub_1');

    // Subsequent edit keyed ONLY by serverTaskId MUST resolve to the canonical local lane.
    const postCreatePatch = await enqueueTaskScalarPatch(engine, stagingStore, {
      serverTaskId: 'tsk_parent_1',
      patch: { title: 'Launch checklist (final)' },
    });
    expect(postCreatePatch.itemKey).toBe('task:local_tsk_parent');
    const afterPostCreate = await engine.flush();
    expect(afterPostCreate.counts.total).toBe(0);
  });

  it('replays scalar field-delta PATCH with LWW on 412, rejects non-scalar smuggling, and routes 404 to Sync issues (Save as new / Discard) without blocking siblings', async () => {
    await expect(
      enqueueTaskScalarPatch(engine, stagingStore, {
        serverTaskId: 'tsk_1',
        // @ts-expect-error description must use conflict-aware description update
        patch: { description: 'Cannot LWW prose' },
      }),
    ).rejects.toThrow(/description/);

    await expect(
      enqueueTaskScalarPatch(engine, stagingStore, {
        serverTaskId: 'tsk_1',
        // @ts-expect-error tags must use op-based list replay
        patch: { tags: ['urgent'] },
      }),
    ).rejects.toThrow(/tags/);

    let patchCalls = 0;
    responder = (req) => {
      if (req.method === 'PATCH' && req.url.endsWith('/api/v1/tasks/tsk_lww')) {
        patchCalls += 1;
        if (patchCalls === 1) {
          expect(req.headers.get('If-Match')).toBe('"v1"');
          expect(req.body).toEqual({ priority: 'high' });
          return jsonResponse(
            { code: 'version_conflict', detail: 'etag mismatch', current_etag: '"v2"' },
            412,
          );
        }
        expect(req.headers.get('If-Match')).toBe('"v2"');
        expect(req.body).toEqual({ priority: 'high' });
        return jsonResponse(
          { id: 'tsk_lww', title: 'Edited on web', priority: 'high', etag: '"v3"' },
          200,
          { ETag: '"v3"' },
        );
      }
      if (req.method === 'GET' && req.url.endsWith('/api/v1/tasks/tsk_lww')) {
        return jsonResponse(
          { id: 'tsk_lww', title: 'Edited on web', priority: 'low', etag: '"v2"' },
          200,
          { ETag: '"v2"' },
        );
      }
      if (req.url.endsWith('/api/v1/tasks/tsk_gone')) {
        return jsonResponse({ code: 'not_found', detail: 'task not found' }, 404);
      }
      if (req.method === 'POST' && req.url.endsWith('/api/v1/tasks')) {
        const body = req.body as Record<string, unknown>;
        return jsonResponse(
          { id: body.title === 'Recovered task' ? 'tsk_saved_new' : 'tsk_sibling', title: body.title, etag: '"sib_v1"' },
          201,
          { ETag: '"sib_v1"' },
        );
      }
      return jsonResponse({ detail: 'unexpected' }, 500);
    };

    await enqueueTaskScalarPatch(engine, stagingStore, {
      serverTaskId: 'tsk_lww',
      ifMatch: '"v1"',
      patch: { priority: 'high' },
    });
    const goneRecord = await enqueueTaskScalarPatch(engine, stagingStore, {
      serverTaskId: 'tsk_gone',
      ifMatch: '"gone_v1"',
      patch: { title: 'Edited deleted task' },
    });
    const siblingCreate = await enqueueTaskCreate(engine, stagingStore, {
      localTaskId: 'local_tsk_sib',
      task: { title: 'Unblocked sibling' },
    });

    await engine.start();
    const snap = await engine.flush();
    expect(patchCalls).toBe(2);
    expect(snap.counts.failed).toBe(1);
    expect(snap.counts.total).toBe(1);
    expect(snap.items[0]?.id).toBe(goneRecord.id);
    expect(isTaskSyncIssueNotFound(snap.items[0]!)).toBe(true);
    expect(await stagingStore.resolveServerId('task', siblingCreate.localTaskId)).toBe('tsk_sibling');

    // Save as new replaces the stuck 404 record with a fresh create.
    const savedNew = await resolveTaskSyncIssueSaveAsNew(engine, stagingStore, goneRecord.id, {
      localTaskId: 'local_tsk_recovered',
      task: { title: 'Recovered task' },
    });
    const afterSaveNew = await engine.flush();
    expect(afterSaveNew.counts.total).toBe(0);
    expect(await stagingStore.resolveServerId('task', savedNew.localTaskId)).toBe('tsk_saved_new');

    // Discard clears another stuck 404 record cleanly.
    const goneRecord2 = await enqueueTaskScalarPatch(engine, stagingStore, {
      serverTaskId: 'tsk_gone',
      ifMatch: '"gone_v1"',
      patch: { title: 'Discard me' },
    });
    const afterFail2 = await engine.flush();
    expect(afterFail2.counts.failed).toBe(1);
    expect(await resolveTaskSyncIssueDiscard(engine, stagingStore, goneRecord2.id)).toBe(true);
    expect(engine.getSnapshot().counts.total).toBe(0);
  });

  it('replays op-based add/remove for tags, links, and waiting_on against the latest server lists on 412 (preserving concurrent additions) and supports Add to Tasks link ops', async () => {
    // Stage an offline-created calendar event that already synced to evt_server_9.
    await stagingStore.upsertEntityLink({
      entityType: 'calendar_event',
      localId: 'local_evt_9',
      serverId: 'evt_server_9',
      etag: '"evt_v1"',
      etagTrusted: true,
    });

    let patchCalls = 0;
    const serverState: {
      etag: string;
      tags: string[];
      links: { kind: string; target_id: string; status: string; title: string }[];
      waiting_on: { kind: string; target_id: string; status: string; label: string }[];
    } = {
      etag: '"v2"',
      // Another device concurrently added 'from-web', 'msg_web', and 'Vendor quote'!
      tags: ['keep', 'drop-me', 'from-web'],
      links: [
        { kind: 'email', target_id: 'msg_drop', status: 'live', title: 'Old thread' },
        { kind: 'email', target_id: 'msg_web', status: 'live', title: 'Added on web' },
      ],
      waiting_on: [
        { kind: 'text', target_id: 'Old blocker', status: 'live', label: 'Old blocker' },
        { kind: 'text', target_id: 'Vendor quote', status: 'live', label: 'Vendor quote' },
        { kind: 'tag', target_id: 'legal', status: 'live', label: 'legal' },
      ],
    };

    responder = (req) => {
      if (req.method === 'GET' && req.url.endsWith('/api/v1/tasks/tsk_lists')) {
        return jsonResponse(
          {
            id: 'tsk_lists',
            title: 'Ship release',
            etag: serverState.etag,
            tags: serverState.tags,
            links: serverState.links,
            waiting_on: serverState.waiting_on,
          },
          200,
          { ETag: serverState.etag },
        );
      }
      if (req.method === 'PATCH' && req.url.endsWith('/api/v1/tasks/tsk_lists')) {
        patchCalls += 1;
        const ifMatch = req.headers.get('If-Match');
        if (ifMatch !== serverState.etag) {
          return jsonResponse(
            { code: 'version_conflict', detail: 'stale etag', current_etag: serverState.etag },
            412,
          );
        }
        const body = req.body as Record<string, unknown>;
        if (Array.isArray(body.tags)) {
          serverState.tags = body.tags as string[];
        }
        if (Array.isArray(body.links)) {
          serverState.links = (body.links as { kind: string; target_id: string }[]).map((l) => ({
            ...l,
            status: 'live',
            title: l.target_id,
          }));
        }
        if (Array.isArray(body.waiting_on)) {
          serverState.waiting_on = (
            body.waiting_on as { kind: string; target_id?: string; label?: string }[]
          ).map((w) => ({
            kind: w.kind,
            target_id: w.target_id ?? w.label ?? '',
            status: 'live',
            label: w.label ?? w.target_id ?? '',
          }));
        }
        serverState.etag = `"v${patchCalls + 2}"`;
        return jsonResponse(
          {
            id: 'tsk_lists',
            title: 'Ship release',
            etag: serverState.etag,
            tags: serverState.tags,
            links: serverState.links,
            waiting_on: serverState.waiting_on,
          },
          200,
          { ETag: serverState.etag },
        );
      }
      return jsonResponse({ detail: 'unexpected' }, 500);
    };

    // Mobile started from stale ETag "v1" before web added 'from-web', 'msg_web', and 'Vendor quote'.
    await enqueueTaskListOps(engine, stagingStore, {
      serverTaskId: 'tsk_lists',
      ifMatch: '"v1"',
      baseTags: ['keep', 'drop-me'],
      baseLinks: [{ kind: 'email', target_id: 'msg_drop' }],
      baseWaitingOn: [{ kind: 'text', target_id: 'Old blocker', label: 'Old blocker' }],
      tags: { add: ['#Mobile', 'keep'], remove: ['#DROP-ME'] },
      links: {
        add: [{ kind: 'event', target_id: 'local_evt_9' }],
        remove: [{ kind: 'email', target_id: 'msg_drop' }],
      },
      waitingOn: {
        add: [{ kind: 'contact', target_id: 'cnt_maya' }, { kind: 'tag', target_id: '#Finance' }],
        remove: [{ kind: 'text', label: 'Old blocker' }],
      },
    });

    await engine.start();
    const afterOps = await engine.flush();
    expect(afterOps.counts.total).toBe(0);
    // Attempt 1 sent stale "v1" -> 412; GET fetched "v2"; attempt 2 succeeded with merged lists!
    expect(patchCalls).toBe(2);
    expect(serverState.tags).toEqual(['keep', 'from-web', 'mobile']);
    expect(serverState.links.map((l) => `${l.kind}:${l.target_id}`)).toEqual([
      'email:msg_web',
      'event:evt_server_9',
    ]);
    expect(serverState.waiting_on.map((w) => `${w.kind}:${w.target_id}`)).toEqual([
      'text:Vendor quote',
      'tag:legal',
      'contact:cnt_maya',
      'tag:finance',
    ]);

    // Add to Tasks link op (attaching an email + optional waitingOn contact without touching tags!).
    const addLinkRec = await enqueueAddToTaskLink(engine, stagingStore, {
      serverTaskId: 'tsk_lists',
      link: { kind: 'email', target_id: 'msg_followup_42' },
    });
    expect(addLinkRec.action).toBe(TASK_PENDING_ACTIONS.TASK_LIST_OPS);
    const afterAddLink = await engine.flush();
    expect(afterAddLink.counts.total).toBe(0);
    expect(serverState.links.map((l) => `${l.kind}:${l.target_id}`)).toEqual([
      'email:msg_web',
      'event:evt_server_9',
      'email:msg_followup_42',
    ]);
    // Last PATCH must NOT have touched tags or waiting_on.
    const lastPatch = [...requests].reverse().find((r) => r.method === 'PATCH');
    expect(lastPatch?.body).toEqual({
      links: [
        { kind: 'email', target_id: 'msg_web' },
        { kind: 'event', target_id: 'evt_server_9' },
        { kind: 'email', target_id: 'msg_followup_42' },
      ],
    });
  });

  it('persists two-version task_description_conflicts snapshot on 412 and supports Copy unsaved text, Reload latest, and Overwrite with full cleanup', async () => {
    let serverDesc = '## Server rewrite\nEdited on desktop while mobile was offline.';
    let serverEtag = '"desc_v2"';

    responder = (req) => {
      if (req.method === 'GET' && req.url.endsWith('/api/v1/tasks/tsk_prose')) {
        return jsonResponse(
          { id: 'tsk_prose', title: 'Design doc', description: serverDesc, etag: serverEtag },
          200,
          { ETag: serverEtag },
        );
      }
      if (req.method === 'PATCH' && req.url.endsWith('/api/v1/tasks/tsk_prose')) {
        if (req.headers.get('If-Match') !== serverEtag) {
          return jsonResponse(
            { code: 'version_conflict', detail: 'etag mismatch', current_etag: serverEtag },
            412,
          );
        }
        const body = req.body as { description: string };
        serverDesc = body.description;
        serverEtag = '"desc_v3"';
        return jsonResponse(
          { id: 'tsk_prose', title: 'Design doc', description: serverDesc, etag: serverEtag },
          200,
          { ETag: serverEtag },
        );
      }
      if (req.method === 'GET' && req.url.endsWith('/api/v1/tasks/tsk_scalar_only')) {
        return jsonResponse(
          {
            id: 'tsk_scalar_only',
            title: 'Renamed on desktop',
            description: 'Original prose',
            etag: '"so_v2"',
          },
          200,
          { ETag: '"so_v2"' },
        );
      }
      if (req.method === 'PATCH' && req.url.endsWith('/api/v1/tasks/tsk_scalar_only')) {
        if (req.headers.get('If-Match') !== '"so_v2"') {
          return jsonResponse(
            { code: 'version_conflict', detail: 'etag mismatch', current_etag: '"so_v2"' },
            412,
          );
        }
        return jsonResponse(
          {
            id: 'tsk_scalar_only',
            title: 'Renamed on desktop',
            description: (req.body as { description: string }).description,
            etag: '"so_v3"',
          },
          200,
          { ETag: '"so_v3"' },
        );
      }
      return jsonResponse({ detail: 'unexpected' }, 500);
    };

    // 1. Conflicting description edit + non-conflicting sibling where only scalar title bumped ETag.
    const conflictRec = await enqueueTaskDescriptionUpdate(engine, stagingStore, {
      serverTaskId: 'tsk_prose',
      ifMatch: '"desc_v1"',
      baseDescription: '## Initial draft',
      description: '## Mobile train notes\nNever lose this typed prose!',
    });
    await enqueueTaskDescriptionUpdate(engine, stagingStore, {
      serverTaskId: 'tsk_scalar_only',
      ifMatch: '"so_v1"',
      baseDescription: 'Original prose',
      description: 'Updated prose without server description divergence',
    });

    await engine.start();
    const snap = await engine.flush();
    // Sibling drained cleanly; conflicting task paused in status = 'conflict' without overwriting!
    expect(snap.counts.total).toBe(1);
    expect(snap.counts.conflict).toBe(1);
    expect(snap.items[0]?.id).toBe(conflictRec.id);
    expect(snap.items[0]?.lastErrorCode).toBe(TASK_QUEUE_ERROR_CODES.DESCRIPTION_CONFLICT);
    expect(serverDesc).toBe('## Server rewrite\nEdited on desktop while mobile was offline.');

    const persisted = await stagingStore.getTaskDescriptionConflictByPendingChangeId(conflictRec.id);
    expect(persisted).not.toBeNull();
    expect(persisted?.taskId).toBe('tsk_prose');
    expect(persisted?.baseEtag).toBe('"desc_v1"');
    expect(persisted?.serverEtag).toBe('"desc_v2"');
    expect(persisted?.localDescription).toBe('## Mobile train notes\nNever lose this typed prose!');
    expect(persisted?.serverDescription).toBe(
      '## Server rewrite\nEdited on desktop while mobile was offline.',
    );
    expect(persisted?.baseDescription).toBe('## Initial draft');

    // 2. Copy unsaved text copies local prose WITHOUT removing the conflict or pending change.
    let copiedText = '';
    const copied = await copyTaskDescriptionConflictText(stagingStore, conflictRec.id, (text) => {
      copiedText = text;
    });
    expect(copied.text).toBe('## Mobile train notes\nNever lose this typed prose!');
    expect(copiedText).toBe('## Mobile train notes\nNever lose this typed prose!');
    expect(await stagingStore.getTaskDescriptionConflictByPendingChangeId(conflictRec.id)).not.toBeNull();

    // 3. Overwrite sends fresh If-Match, overwrites on server, and cleans up task_description_conflicts!
    await resolveTaskDescriptionConflictOverwrite(engine, stagingStore, conflictRec.id);
    expect(await stagingStore.getTaskDescriptionConflictByPendingChangeId(conflictRec.id)).toBeNull();
    const afterOverwrite = await engine.flush();
    expect(afterOverwrite.counts.total).toBe(0);
    expect(serverDesc).toBe('## Mobile train notes\nNever lose this typed prose!');

    // 4. Trigger a second conflict (omitting baseDescription -> fails closed!) and resolve via Reload latest.
    serverDesc = '## Desktop v4';
    serverEtag = '"desc_v4"';
    const conflictRec2 = await enqueueTaskDescriptionUpdate(engine, stagingStore, {
      serverTaskId: 'tsk_prose',
      ifMatch: '"desc_v3"',
      description: '## Discarded mobile edit',
    });
    const snap2 = await engine.flush();
    expect(snap2.counts.conflict).toBe(1);
    expect(await stagingStore.getTaskDescriptionConflictByPendingChangeId(conflictRec2.id)).not.toBeNull();

    const reloaded = await resolveTaskDescriptionConflictReloadLatest(
      engine,
      stagingStore,
      conflictRec2.id,
    );
    expect(reloaded.taskId).toBe('tsk_prose');
    expect(reloaded.serverDescription).toBe('## Desktop v4');
    expect(reloaded.serverEtag).toBe('"desc_v4"');
    expect(reloaded.discardedLocalDescription).toBe('## Discarded mobile edit');
    expect(engine.getSnapshot().counts.total).toBe(0);
    expect(await stagingStore.getTaskDescriptionConflictByPendingChangeId(conflictRec2.id)).toBeNull();
    expect(await stagingStore.getTaskDescriptionConflict('tsk_prose')).toBeNull();
  });

  it('guards recurring task complete on 412 past 24h so an already-completed occurrence never advances twice while still retrying non-completion ETag bumps', async () => {
    const postCompleteCalls: { taskId: string; ifMatch: string | null; key: string | null }[] = [];
    const postUncompleteCalls: { taskId: string; body: unknown }[] = [];

    responder = (req) => {
      // Case A: Recurring task whose occurrence ALREADY completed (returned to Board for next week!).
      if (req.url.includes('/api/v1/tasks/tsk_rec_done')) {
        if (req.method === 'POST' && req.url.endsWith('/complete')) {
          postCompleteCalls.push({
            taskId: 'tsk_rec_done',
            ifMatch: req.headers.get('If-Match'),
            key: req.headers.get('Idempotency-Key'),
          });
          return jsonResponse(
            { code: 'version_conflict', detail: 'etag mismatch', current_etag: '"rec_v2"' },
            412,
          );
        }
        if (req.method === 'GET') {
          return jsonResponse(
            {
              id: 'tsk_rec_done',
              title: 'Pay rent',
              has_recurrence: true,
              recurrence: { frequency: 'weekly', interval: 1 },
              due_date: '2026-12-27',
              scheduled_due_date: '2026-12-27',
              completed_at: null, // Returned to Board for next occurrence!
              completion_count: 3,
              last_completed_at: '2026-12-20T09:00:00Z',
              etag: '"rec_v2"',
            },
            200,
            { ETag: '"rec_v2"' },
          );
        }
      }

      // Case B: Recurring task whose ETag bumped ONLY because title changed (occurrence still due 2026-12-20!).
      if (req.url.includes('/api/v1/tasks/tsk_rec_title_only')) {
        if (req.method === 'POST' && req.url.endsWith('/complete')) {
          postCompleteCalls.push({
            taskId: 'tsk_rec_title_only',
            ifMatch: req.headers.get('If-Match'),
            key: req.headers.get('Idempotency-Key'),
          });
          if (req.headers.get('If-Match') === '"rt_v1"') {
            return jsonResponse(
              { code: 'version_conflict', detail: 'etag mismatch', current_etag: '"rt_v2"' },
              412,
            );
          }
          expect(req.headers.get('If-Match')).toBe('"rt_v2"');
          return jsonResponse(
            {
              id: 'tsk_rec_title_only',
              title: 'Pay rent (renamed)',
              has_recurrence: true,
              due_date: '2026-12-27',
              completion_count: 3,
              completed_at: '2026-12-21T09:00:00Z',
              etag: '"rt_v3"',
            },
            200,
            { ETag: '"rt_v3"' },
          );
        }
        if (req.method === 'GET') {
          return jsonResponse(
            {
              id: 'tsk_rec_title_only',
              title: 'Pay rent (renamed)',
              has_recurrence: true,
              recurrence: { frequency: 'weekly', interval: 1 },
              due_date: '2026-12-20',
              scheduled_due_date: '2026-12-20',
              completed_at: null,
              completion_count: 2,
              last_completed_at: '2026-12-13T09:00:00Z',
              etag: '"rt_v2"',
            },
            200,
            { ETag: '"rt_v2"' },
          );
        }
      }

      // Case C: Ambiguous recurring task past 24h with NO baseline snapshot -> fails closed to conflict!
      if (req.url.includes('/api/v1/tasks/tsk_rec_ambig')) {
        if (req.method === 'POST' && req.url.endsWith('/complete')) {
          postCompleteCalls.push({
            taskId: 'tsk_rec_ambig',
            ifMatch: req.headers.get('If-Match'),
            key: req.headers.get('Idempotency-Key'),
          });
          return jsonResponse(
            { code: 'version_conflict', detail: 'etag mismatch', current_etag: '"amb_v2"' },
            412,
          );
        }
        if (req.method === 'GET') {
          return jsonResponse(
            {
              id: 'tsk_rec_ambig',
              title: 'Weekly review',
              has_recurrence: true,
              recurrence: { frequency: 'weekly', interval: 1 },
              due_date: '2026-12-27',
              completed_at: null,
              completion_count: 1,
              etag: '"amb_v2"',
            },
            200,
            { ETag: '"amb_v2"' },
          );
        }
      }

      // Case D: Uncomplete with restoreSubtaskIds + 412 already-open short-circuit.
      if (req.url.includes('/api/v1/tasks/tsk_uncomp')) {
        if (req.method === 'POST' && req.url.endsWith('/uncomplete')) {
          postUncompleteCalls.push({ taskId: 'tsk_uncomp', body: req.body });
          if (req.headers.get('If-Match') === '"uc_stale"') {
            return jsonResponse(
              { code: 'version_conflict', detail: 'etag mismatch', current_etag: '"uc_v2"' },
              412,
            );
          }
          return jsonResponse(
            { id: 'tsk_uncomp', title: 'Reopened', completed_at: null, etag: '"uc_v3"' },
            200,
            { ETag: '"uc_v3"' },
          );
        }
        if (req.method === 'GET') {
          return jsonResponse(
            { id: 'tsk_uncomp', title: 'Already open', completed_at: null, etag: '"uc_v2"' },
            200,
            { ETag: '"uc_v2"' },
          );
        }
      }

      return jsonResponse({ detail: 'unexpected' }, 500);
    };

    const doneRec = await enqueueTaskComplete(engine, stagingStore, {
      serverTaskId: 'tsk_rec_done',
      ifMatch: '"rec_v1"',
      isRecurring: true,
      expectedDueDate: '2026-12-20',
      expectedCompletionCount: 2,
      expectedLastCompletedAt: '2026-12-13T09:00:00Z',
    });
    const titleOnlyRec = await enqueueTaskComplete(engine, stagingStore, {
      serverTaskId: 'tsk_rec_title_only',
      ifMatch: '"rt_v1"',
      isRecurring: true,
      expectedDueDate: '2026-12-20',
      expectedCompletionCount: 2,
      expectedLastCompletedAt: '2026-12-13T09:00:00Z',
    });
    const ambigRec = await enqueueTaskComplete(engine, stagingStore, {
      serverTaskId: 'tsk_rec_ambig',
      ifMatch: '"amb_v1"',
    });
    await enqueueTaskUncomplete(engine, stagingStore, {
      serverTaskId: 'tsk_uncomp',
      ifMatch: '"uc_stale"',
      restoreSubtaskIds: ['tsk_sub_a'],
    });

    // Advance clock past the 24-hour Idempotency-Key retention window before replaying!
    clock.advanceMs(25 * 60 * 60 * 1000);

    await engine.start();
    const snap = await engine.flush();

    // Case A: ONLY 1 POST /complete (the 412); NEVER retried POST /complete after GET saw occurrence already advanced!
    const doneCalls = postCompleteCalls.filter((c) => c.taskId === 'tsk_rec_done');
    expect(doneCalls).toHaveLength(1);
    expect(isValidUuid(doneRec.idempotencyKey)).toBe(true);

    // Case B: Retried POST /complete with fresh ETag and exact SAME Idempotency-Key!
    const titleOnlyCalls = postCompleteCalls.filter((c) => c.taskId === 'tsk_rec_title_only');
    expect(titleOnlyCalls).toHaveLength(2);
    expect(titleOnlyCalls[0]!.key).toBe(titleOnlyRec.idempotencyKey);
    expect(titleOnlyCalls[1]!.key).toBe(titleOnlyRec.idempotencyKey);

    // Case C: Failed closed to conflict instead of double-advancing!
    expect(snap.counts.total).toBe(1);
    expect(snap.counts.conflict).toBe(1);
    expect(snap.items[0]?.id).toBe(ambigRec.id);
    expect(snap.items[0]?.lastErrorCode).toBe(
      TASK_QUEUE_ERROR_CODES.RECURRING_COMPLETION_AMBIGUOUS,
    );

    // Case D: Uncomplete saw already-open task on 412 GET and did not retry!
    expect(postUncompleteCalls).toHaveLength(1);
    expect(postUncompleteCalls[0]?.body).toEqual({ restore_subtask_ids: ['tsk_sub_a'] });
  });

  it('replays move, snooze, archive/unarchive across 412 and treats delete 404/410 as clean success while short-circuiting undispatched local deletes', async () => {
    // 1. Undispatched local create + edit + delete short-circuits locally with ZERO network calls!
    const draftTask = await enqueueTaskCreate(engine, stagingStore, {
      localTaskId: 'local_tsk_never_sent',
      task: { title: 'Created then deleted offline' },
    });
    const draftEdit = await enqueueTaskDescriptionUpdate(engine, stagingStore, {
      localTaskId: draftTask.localTaskId,
      baseDescription: '',
      description: 'Never hits server',
    });
    await stagingStore.saveTaskDescriptionConflict({
      taskId: draftTask.localTaskId,
      pendingChangeId: draftEdit.id,
      localDescription: 'Never hits server',
      serverDescription: '',
    });

    const deletedNull = await enqueueTaskDelete(engine, stagingStore, {
      localTaskId: draftTask.localTaskId,
    });
    expect(deletedNull).toBeNull();
    expect(engine.getSnapshot().counts.total).toBe(0);
    expect(await stagingStore.getEntityLink('task', draftTask.localTaskId)).toBeNull();
    expect(await stagingStore.getTaskDescriptionConflictByPendingChangeId(draftEdit.id)).toBeNull();

    // 2. Move (412 retry), Snooze (412 retry), Archive (412 already-archived), Unarchive (200), Delete (404 & 410 clean success).
    let moveCalls = 0;
    let snoozeCalls = 0;
    let archiveCalls = 0;
    let unarchiveCalls = 0;

    responder = (req) => {
      if (req.url.includes('/api/v1/tasks/tsk_ops')) {
        if (req.method === 'POST' && req.url.endsWith('/move')) {
          moveCalls += 1;
          if (req.headers.get('If-Match') === '"m_v1"') {
            return jsonResponse({ code: 'version_conflict', current_etag: '"m_v2"' }, 412);
          }
          expect(req.headers.get('If-Match')).toBe('"m_v2"');
          expect(req.body).toEqual({ column_id: 'col_progress', after_id: 'tsk_anchor' });
          return jsonResponse(
            { id: 'tsk_ops', column_id: 'col_progress', etag: '"m_v3"' },
            200,
            { ETag: '"m_v3"' },
          );
        }
        if (req.method === 'POST' && req.url.endsWith('/snooze')) {
          snoozeCalls += 1;
          if (req.headers.get('If-Match') === '"m_v3"') {
            return jsonResponse({ code: 'version_conflict', current_etag: '"m_v4"' }, 412);
          }
          expect(req.headers.get('If-Match')).toBe('"m_v4"');
          expect(req.body).toEqual({ due_date: '2026-12-25', due_time: '09:30' });
          return jsonResponse(
            { id: 'tsk_ops', due_date: '2026-12-25', due_time: '09:30', etag: '"m_v5"' },
            200,
            { ETag: '"m_v5"' },
          );
        }
        if (req.method === 'POST' && req.url.endsWith('/archive')) {
          archiveCalls += 1;
          return jsonResponse({ code: 'version_conflict', current_etag: '"m_v6"' }, 412);
        }
        if (req.method === 'POST' && req.url.endsWith('/unarchive')) {
          unarchiveCalls += 1;
          return jsonResponse(
            { id: 'tsk_ops', archived_at: null, etag: '"m_v7"' },
            200,
            { ETag: '"m_v7"' },
          );
        }
        if (req.method === 'GET') {
          if (archiveCalls > 0) {
            return jsonResponse(
              { id: 'tsk_ops', archived_at: '2026-12-20T08:05:00Z', etag: '"m_v6"' },
              200,
              { ETag: '"m_v6"' },
            );
          }
          if (snoozeCalls > 0) {
            return jsonResponse({ id: 'tsk_ops', etag: '"m_v4"' }, 200, { ETag: '"m_v4"' });
          }
          return jsonResponse({ id: 'tsk_ops', etag: '"m_v2"' }, 200, { ETag: '"m_v2"' });
        }
      }
      if (req.method === 'DELETE' && req.url.endsWith('/api/v1/tasks/tsk_del_404')) {
        return jsonResponse({ code: 'not_found', detail: 'already deleted' }, 404);
      }
      if (req.method === 'DELETE' && req.url.endsWith('/api/v1/tasks/tsk_del_410')) {
        return jsonResponse({ code: 'gone', detail: 'purged' }, 410);
      }
      return jsonResponse({ detail: 'unexpected' }, 500);
    };

    await enqueueTaskMove(engine, stagingStore, {
      serverTaskId: 'tsk_ops',
      ifMatch: '"m_v1"',
      columnId: 'col_progress',
      afterId: 'tsk_anchor',
    });
    await enqueueTaskSnooze(engine, stagingStore, {
      serverTaskId: 'tsk_ops',
      ifMatch: '"m_v3"',
      dueDate: '2026-12-25',
      dueTime: '09:30',
    });
    await enqueueTaskArchive(engine, stagingStore, {
      serverTaskId: 'tsk_ops',
      ifMatch: '"m_v5"',
    });
    await enqueueTaskUnarchive(engine, stagingStore, {
      serverTaskId: 'tsk_ops',
      ifMatch: '"m_v6"',
    });

    await stagingStore.upsertEntityLink({
      entityType: 'task',
      localId: 'local_del_404',
      serverId: 'tsk_del_404',
      etag: '"d1"',
      etagTrusted: true,
      createDispatched: true,
    });
    await stagingStore.saveTaskDescriptionConflict({
      taskId: 'tsk_del_404',
      pendingChangeId: 'chg_stale_conflict',
      localDescription: 'Stale prose',
      serverDescription: 'Server prose',
    });
    await enqueueTaskDelete(engine, stagingStore, {
      localTaskId: 'local_del_404',
      serverTaskId: 'tsk_del_404',
      ifMatch: '"d1"',
    });
    await enqueueTaskDelete(engine, stagingStore, {
      serverTaskId: 'tsk_del_410',
      ifMatch: '"d2"',
    });

    await engine.start();
    const snap = await engine.flush();
    expect(snap.counts.total).toBe(0);
    expect(snap.counts.failed).toBe(0);
    expect(moveCalls).toBe(2);
    expect(snoozeCalls).toBe(2);
    expect(archiveCalls).toBe(1); // Saw archived_at already set on 412 GET!
    expect(unarchiveCalls).toBe(1);
    expect(await stagingStore.getEntityLink('task', 'local_del_404')).toBeNull();
    expect(await stagingStore.getTaskDescriptionConflict('tsk_del_404')).toBeNull();
  });

  it('protects unreviewed v3 prose on Overwrite, guards recurring move-to-Done on 412, retries DELETE 412, and fails subtasks cleanly when local parent create fails', async () => {
    let serverDesc = 'Version 2 from desktop';
    let serverEtag = '"p_v2"';
    let moveDoneCalls = 0;
    let delete412Calls = 0;

    responder = (req) => {
      // Unreviewed v3 on Overwrite
      if (req.url.endsWith('/api/v1/tasks/tsk_v3')) {
        if (req.method === 'GET') {
          return jsonResponse(
            { id: 'tsk_v3', title: 'Spec', description: serverDesc, etag: serverEtag },
            200,
            { ETag: serverEtag },
          );
        }
        if (req.method === 'PATCH') {
          if (req.headers.get('If-Match') !== serverEtag) {
            return jsonResponse({ code: 'version_conflict', current_etag: serverEtag }, 412);
          }
          serverDesc = (req.body as { description: string }).description;
          serverEtag = '"p_v4"';
          return jsonResponse(
            { id: 'tsk_v3', title: 'Spec', description: serverDesc, etag: serverEtag },
            200,
            { ETag: serverEtag },
          );
        }
      }

      // Recurring move into Done hitting 412 when already completed
      if (req.url.includes('/api/v1/tasks/tsk_rec_move')) {
        if (req.method === 'POST' && req.url.endsWith('/move')) {
          moveDoneCalls += 1;
          return jsonResponse({ code: 'version_conflict', current_etag: '"rm_v2"' }, 412);
        }
        if (req.method === 'GET') {
          return jsonResponse(
            {
              id: 'tsk_rec_move',
              has_recurrence: true,
              due_date: '2026-12-27',
              completed_at: null,
              completion_count: 4,
              etag: '"rm_v2"',
            },
            200,
            { ETag: '"rm_v2"' },
          );
        }
      }

      // DELETE 412 -> GET fresh ETag -> DELETE 204
      if (req.url.endsWith('/api/v1/tasks/tsk_del_retry')) {
        if (req.method === 'DELETE') {
          delete412Calls += 1;
          if (req.headers.get('If-Match') === '"dr_v1"') {
            return jsonResponse({ code: 'version_conflict', current_etag: '"dr_v2"' }, 412);
          }
          expect(req.headers.get('If-Match')).toBe('"dr_v2"');
          return new Response(null, { status: 204 });
        }
        if (req.method === 'GET') {
          return jsonResponse({ id: 'tsk_del_retry', etag: '"dr_v2"' }, 200, { ETag: '"dr_v2"' });
        }
      }

      // Failed parent create -> subtask fails cleanly with tasks_parent_not_created
      if (req.method === 'POST' && req.url.endsWith('/api/v1/tasks')) {
        return jsonResponse({ code: 'validation_failed', detail: 'bad column' }, 422);
      }

      return jsonResponse({ detail: 'unexpected' }, 500);
    };

    const descRec = await enqueueTaskDescriptionUpdate(engine, stagingStore, {
      serverTaskId: 'tsk_v3',
      ifMatch: '"p_v1"',
      baseDescription: 'Version 1',
      description: 'Mobile prose',
    });
    await enqueueTaskMove(engine, stagingStore, {
      serverTaskId: 'tsk_rec_move',
      ifMatch: '"rm_v1"',
      columnId: 'col_done',
      movesIntoDone: true,
      isRecurring: true,
      expectedDueDate: '2026-12-20',
      expectedCompletionCount: 3,
    });
    await enqueueTaskDelete(engine, stagingStore, {
      serverTaskId: 'tsk_del_retry',
      ifMatch: '"dr_v1"',
    });

    await engine.start();
    const snap1 = await engine.flush();
    expect(moveDoneCalls).toBe(1); // Did NOT retry move-to-Done after seeing occurrence already completed!
    expect(delete412Calls).toBe(2);
    expect(snap1.counts.conflict).toBe(1);

    // Before Overwrite flushes, a third device writes Version 3 on the server!
    serverDesc = 'Version 3 from tablet (unreviewed!)';
    serverEtag = '"p_v3"';
    await resolveTaskDescriptionConflictOverwrite(engine, stagingStore, descRec.id);
    const snap2 = await engine.flush();
    expect(snap2.counts.conflict).toBe(1);
    expect(serverDesc).toBe('Version 3 from tablet (unreviewed!)');
    const updatedConflict = await stagingStore.getTaskDescriptionConflictByPendingChangeId(descRec.id);
    expect(updatedConflict?.serverDescription).toBe('Version 3 from tablet (unreviewed!)');
    expect(updatedConflict?.serverEtag).toBe('"p_v3"');

    // Clean up conflict, then verify failed parent create fails child subtask cleanly.
    await resolveTaskDescriptionConflictReloadLatest(engine, stagingStore, descRec.id);
    const badParent = await enqueueTaskCreate(engine, stagingStore, {
      localTaskId: 'local_bad_parent',
      task: { title: 'Bad parent', column_id: 'col_missing' },
    });
    const childSub = await enqueueTaskCreate(engine, stagingStore, {
      localTaskId: 'local_bad_child',
      localParentTaskId: badParent.localTaskId,
      task: { title: 'Child of bad parent' },
    });
    const snap3 = await engine.flush();
    expect(snap3.counts.failed).toBe(2);
    const childRow = snap3.items.find((i) => i.id === childSub.record.id);
    expect(childRow?.lastErrorCode).toBe(TASK_QUEUE_ERROR_CODES.PARENT_NOT_CREATED);
  });

  it('guards recurring complete and move-to-Done without ifMatch past 24h, preserves rescheduled recurring completions via completion_count/last_completed_at, and resolves ambiguous conflicts with resolveTaskRecurringCompletionForceComplete', async () => {
    const postCalls: { path: string; ifMatch: string | null }[] = [];

    responder = (req) => {
      // 1. Recurring task with NO ifMatch past 24h that ALREADY completed on server -> must GET first and NEVER POST /complete!
      if (req.url.includes('/api/v1/tasks/tsk_no_etag_done')) {
        if (req.method === 'GET') {
          return jsonResponse(
            {
              id: 'tsk_no_etag_done',
              has_recurrence: true,
              due_date: '2026-12-27',
              completed_at: null,
              completion_count: 3,
              last_completed_at: '2026-12-20T09:00:00Z',
              etag: '"ned_v2"',
            },
            200,
            { ETag: '"ned_v2"' },
          );
        }
        postCalls.push({ path: req.url, ifMatch: req.headers.get('If-Match') });
        return jsonResponse({ detail: 'must not post blind!' }, 500);
      }

      // 2. Rescheduled recurring task: due_date moved Dec 20 -> Dec 22 on web, but completion_count & last_completed_at unchanged -> MUST retry and complete!
      if (req.url.includes('/api/v1/tasks/tsk_rescheduled')) {
        if (req.method === 'GET') {
          return jsonResponse(
            {
              id: 'tsk_rescheduled',
              has_recurrence: true,
              due_date: '2026-12-22',
              scheduled_due_date: '2026-12-22',
              completed_at: null,
              completion_count: 2,
              last_completed_at: '2026-12-13T09:00:00Z',
              etag: '"rs_v2"',
            },
            200,
            { ETag: '"rs_v2"' },
          );
        }
        if (req.method === 'POST' && req.url.endsWith('/complete')) {
          postCalls.push({ path: req.url, ifMatch: req.headers.get('If-Match') });
          if (req.headers.get('If-Match') === '"rs_v1"') {
            return jsonResponse({ code: 'version_conflict', current_etag: '"rs_v2"' }, 412);
          }
          expect(req.headers.get('If-Match')).toBe('"rs_v2"');
          return jsonResponse(
            { id: 'tsk_rescheduled', due_date: '2026-12-29', completion_count: 3, etag: '"rs_v3"' },
            200,
            { ETag: '"rs_v3"' },
          );
        }
      }

      // 3. No-ifMatch recurring move-to-Done past 24h without history baseline -> fails closed to conflict, then resolves cleanly via resolveTaskRecurringCompletionForceComplete!
      if (req.url.includes('/api/v1/tasks/tsk_move_no_etag')) {
        if (req.method === 'GET') {
          return jsonResponse(
            {
              id: 'tsk_move_no_etag',
              has_recurrence: true,
              due_date: '2026-12-27',
              completed_at: null,
              completion_count: 1,
              etag: '"mne_v2"',
            },
            200,
            { ETag: '"mne_v2"' },
          );
        }
        if (req.method === 'POST' && req.url.endsWith('/move')) {
          postCalls.push({ path: req.url, ifMatch: req.headers.get('If-Match') });
          expect(req.headers.get('If-Match')).toBe('"mne_v2"');
          return jsonResponse(
            { id: 'tsk_move_no_etag', due_date: '2027-01-03', completion_count: 2, etag: '"mne_v3"' },
            200,
            { ETag: '"mne_v3"' },
          );
        }
      }

      return jsonResponse({ detail: 'unexpected' }, 500);
    };

    await enqueueTaskComplete(engine, stagingStore, {
      serverTaskId: 'tsk_no_etag_done',
      // Intentionally NO ifMatch!
      isRecurring: true,
      expectedDueDate: '2026-12-20',
      expectedCompletionCount: 2,
      expectedLastCompletedAt: '2026-12-13T09:00:00Z',
    });
    await enqueueTaskComplete(engine, stagingStore, {
      serverTaskId: 'tsk_rescheduled',
      ifMatch: '"rs_v1"',
      isRecurring: true,
      expectedDueDate: '2026-12-20',
      expectedCompletionCount: 2,
      expectedLastCompletedAt: '2026-12-13T09:00:00Z',
    });
    const moveConflictRec = await enqueueTaskMove(engine, stagingStore, {
      serverTaskId: 'tsk_move_no_etag',
      // Intentionally NO ifMatch and NO history baseline (only expectedDueDate moved)!
      columnId: 'col_done',
      movesIntoDone: true,
      isRecurring: true,
      expectedDueDate: '2026-12-20',
    });

    clock.advanceMs(25 * 60 * 60 * 1000);
    await engine.start();
    const snap1 = await engine.flush();

    // tsk_no_etag_done NEVER posted /complete!
    expect(postCalls.filter((c) => c.path.includes('tsk_no_etag_done'))).toHaveLength(0);
    // tsk_rescheduled saw 412 then retried with "rs_v2" and completed!
    expect(postCalls.filter((c) => c.path.includes('tsk_rescheduled'))).toHaveLength(2);
    // tsk_move_no_etag did NOT post blind — failed closed into conflict!
    expect(postCalls.filter((c) => c.path.includes('tsk_move_no_etag'))).toHaveLength(0);
    expect(snap1.counts.conflict).toBe(1);
    expect(snap1.items[0]?.id).toBe(moveConflictRec.id);
    expect(snap1.items[0]?.lastErrorCode).toBe(
      TASK_QUEUE_ERROR_CODES.RECURRING_COMPLETION_AMBIGUOUS,
    );

    // User explicitly confirms force-complete -> posts with fresh ETag "mne_v2" and succeeds!
    await resolveTaskRecurringCompletionForceComplete(engine, moveConflictRec.id);
    const snap2 = await engine.flush();
    expect(snap2.counts.total).toBe(0);
    expect(postCalls.filter((c) => c.path.includes('tsk_move_no_etag'))).toHaveLength(1);
  });

  it('prevents earlier queue ETag bumps from masking concurrent description edits or list additions, enforces description enqueue/overwrite guards, and waits on cross-task local dependencies', async () => {
    // 1. Enqueue rejects description update missing BOTH ifMatch and baseDescription.
    await expect(
      enqueueTaskDescriptionUpdate(engine, stagingStore, {
        serverTaskId: 'tsk_guard',
        description: 'Unsafe blind write',
      }),
    ).rejects.toThrow(/ifMatch or baseDescription/);

    // 2. Earlier scalar PATCH bumping link.etag MUST NOT mask concurrent server description edit OR concurrent server tag addition!
    await stagingStore.upsertEntityLink({
      entityType: 'task',
      localId: 'local_tsk_combo',
      serverId: 'tsk_combo',
      etag: '"c_v1"',
      etagTrusted: true,
      createDispatched: true,
    });
    const serverCombo = {
      etag: '"c_v2"', // Another device already edited description AND added tag 'web-tag'!
      priority: 'low',
      description: 'Concurrent server prose (v2)',
      tags: ['init', 'web-tag'],
    };

    // 3. Cross-task local dependency: Task B links to & waits on offline-created Task A (which retries once before creating).
    let targetCreateAttempts = 0;
    const seenTaskBLinks: unknown[] = [];

    responder = (req) => {
      if (req.url.endsWith('/api/v1/tasks/tsk_combo')) {
        if (req.method === 'GET') {
          return jsonResponse(
            {
              id: 'tsk_combo',
              title: 'Combo',
              priority: serverCombo.priority,
              description: serverCombo.description,
              tags: serverCombo.tags,
              etag: serverCombo.etag,
            },
            200,
            { ETag: serverCombo.etag },
          );
        }
        if (req.method === 'PATCH') {
          if (req.headers.get('If-Match') !== serverCombo.etag) {
            return jsonResponse(
              { code: 'version_conflict', current_etag: serverCombo.etag },
              412,
            );
          }
          const body = req.body as Record<string, unknown>;
          if (typeof body.priority === 'string') {
            serverCombo.priority = body.priority;
            serverCombo.etag = '"c_v3"';
          }
          if (Array.isArray(body.tags)) {
            serverCombo.tags = body.tags as string[];
            serverCombo.etag = '"c_v4"';
          }
          if (typeof body.description === 'string') {
            serverCombo.description = body.description;
            serverCombo.etag = '"c_v5"';
          }
          return jsonResponse(
            {
              id: 'tsk_combo',
              priority: serverCombo.priority,
              description: serverCombo.description,
              tags: serverCombo.tags,
              etag: serverCombo.etag,
            },
            200,
            { ETag: serverCombo.etag },
          );
        }
      }

      if (req.method === 'POST' && req.url.endsWith('/api/v1/tasks')) {
        const body = req.body as Record<string, unknown>;
        if (body.title === 'Target Task A') {
          targetCreateAttempts += 1;
          if (targetCreateAttempts === 1) {
            return jsonResponse({ detail: 'transient' }, 503);
          }
          return jsonResponse(
            { id: 'tsk_target_a', title: 'Target Task A', etag: '"ta_v1"' },
            201,
            { ETag: '"ta_v1"' },
          );
        }
        if (body.title === 'Dependent Task B') {
          seenTaskBLinks.push({ links: body.links, waiting_on: body.waiting_on });
          // MUST NEVER receive raw 'local_tsk_target_a'!
          expect(body.links).toEqual([{ kind: 'task', target_id: 'tsk_target_a' }]);
          expect(body.waiting_on).toEqual([{ kind: 'task', target_id: 'tsk_target_a' }]);
          return jsonResponse(
            { id: 'tsk_dep_b', title: 'Dependent Task B', etag: '"db_v1"' },
            201,
            { ETag: '"db_v1"' },
          );
        }
      }

      return jsonResponse({ detail: 'unexpected' }, 500);
    };

    // Queue scalar PATCH (bumps link.etag to "c_v3"), then list_ops (no ifMatch, stale baseTags), then description_update (no ifMatch, baseDescription 'Initial v1')!
    await enqueueTaskScalarPatch(engine, stagingStore, {
      localTaskId: 'local_tsk_combo',
      ifMatch: '"c_v1"',
      patch: { priority: 'high' },
    });
    await enqueueTaskListOps(engine, stagingStore, {
      localTaskId: 'local_tsk_combo',
      baseTags: ['init'], // Stale baseline — does NOT contain 'web-tag'!
      tags: { add: ['mobile-tag'] },
    });
    const descRec = await enqueueTaskDescriptionUpdate(engine, stagingStore, {
      localTaskId: 'local_tsk_combo',
      baseDescription: 'Initial v1',
      description: 'Mobile prose',
    });

    // Queue offline Task A (fails once with 503) and Task B referencing Task A's localTaskId!
    const targetA = await enqueueTaskCreate(engine, stagingStore, {
      localTaskId: 'local_tsk_target_a',
      task: { title: 'Target Task A' },
    });
    await enqueueTaskCreate(engine, stagingStore, {
      localTaskId: 'local_tsk_dep_b',
      task: {
        title: 'Dependent Task B',
        links: [{ kind: 'task', target_id: targetA.localTaskId }],
        waiting_on: [{ kind: 'task', target_id: targetA.localTaskId }],
      },
    });

    await engine.start();
    const pass1 = await engine.flush();

    // Scalar PATCH succeeded, list_ops fetched fresh server lists and PRESERVED 'web-tag',
    // and description_update detected the concurrent server prose conflict instead of using link.etag!
    expect(serverCombo.priority).toBe('high');
    expect(serverCombo.tags).toEqual(['init', 'web-tag', 'mobile-tag']);
    expect(serverCombo.description).toBe('Concurrent server prose (v2)');
    expect(pass1.counts.conflict).toBe(1);
    expect(pass1.items.find((i) => i.id === descRec.id)?.status).toBe('conflict');

    // Task B waited (did NOT send raw local_tsk_target_a to server)!
    expect(seenTaskBLinks).toHaveLength(0);
    const depRow = pass1.items.find((i) => i.entityId === 'local_tsk_dep_b');
    expect(depRow?.lastErrorCode).toBe(TASK_QUEUE_ERROR_CODES.DEPENDENCY_NOT_CREATED);

    // Retry pass: Task A succeeds -> Task B resolves tsk_target_a and succeeds!
    await engine.flush({ ignoreBackoff: true });
    expect(seenTaskBLinks).toHaveLength(1);
    expect(await stagingStore.resolveServerId('task', 'local_tsk_dep_b')).toBe('tsk_dep_b');

    // Overwrite rejects empty/null serverEtag!
    await expect(
      resolveTaskDescriptionConflictOverwrite(engine, stagingStore, descRec.id, {
        // @ts-expect-error runtime guard rejects null serverEtag
        serverEtag: null,
      }),
    ).rejects.toThrow(/serverEtag/);
    await resolveTaskDescriptionConflictReloadLatest(engine, stagingStore, descRec.id);
  });

  it('does not take the local delete shortcut while create is currently in_flight', async () => {
    let releaseCreate!: () => void;
    let createStarted!: () => void;
    const createStartedPromise = new Promise<void>((resolve) => {
      createStarted = resolve;
    });
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    let deleteSent = false;

    responder = async (req) => {
      if (req.method === 'POST' && req.url.endsWith('/api/v1/tasks')) {
        createStarted();
        await createGate;
        return jsonResponse(
          { id: 'tsk_inflight_1', title: 'In-flight task', etag: '"if_v1"' },
          201,
          { ETag: '"if_v1"' },
        );
      }
      if (req.method === 'DELETE' && req.url.endsWith('/api/v1/tasks/tsk_inflight_1')) {
        deleteSent = true;
        return new Response(null, { status: 204 });
      }
      return jsonResponse({ detail: 'unexpected' }, 500);
    };

    const created = await enqueueTaskCreate(engine, stagingStore, {
      localTaskId: 'local_tsk_inflight',
      task: { title: 'In-flight task' },
    });
    await engine.start();
    await createStartedPromise;

    // Delete while create is in_flight MUST queue a real DELETE instead of returning null!
    const deleteRecord = await enqueueTaskDelete(engine, stagingStore, {
      localTaskId: created.localTaskId,
    });
    expect(deleteRecord).not.toBeNull();
    expect(deleteRecord?.action).toBe(TASK_PENDING_ACTIONS.TASK_DELETE);

    releaseCreate();
    const afterDrain = await engine.flush();
    expect(afterDrain.counts.total).toBe(0);
    expect(deleteSent).toBe(true);
  });

  it('replays Waiting On email blockers on create and list_ops (including 412 merge) when task_waiting_on_email is advertised, and gates replay when absent', async () => {
    // 1. Capability absent: helpers and replay gate block without sending network requests.
    capabilities = [MOBILE_CAPABILITIES.MOBILE_OAUTH];
    expect(canUseTaskWaitingOnEmail(capabilities)).toBe(false);
    expect(getTaskWaitingOnEmailCapabilityNotice(capabilities)).toBe(
      'Needs Outpost server 1.0.4 or later',
    );

    const gatedListRec = await enqueueTaskListOps(engine, stagingStore, {
      serverTaskId: 'tsk_wait_email_1',
      ifMatch: '"e1"',
      waitingOn: { add: [{ kind: 'email', target_id: 'msg_reply_1' }] },
      baseWaitingOn: [],
    });

    await engine.start();
    const gatedSnap = await engine.flush();
    expect(requests).toHaveLength(0);
    const gatedItem = gatedSnap.items.find((i) => i.id === gatedListRec.id);
    expect(gatedItem?.status).toBe('waiting_user');
    expect(gatedItem?.lastErrorCode).toBe(
      TASK_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_WAITING_ON_EMAIL,
    );
    expect(gatedItem?.lastError).toContain('Needs Outpost server 1.0.4 or later');

    await engine.discardItem(gatedListRec.id);

    // 2. Capability advertised: list_ops replays email blocker and merges across 412.
    capabilities = [MOBILE_CAPABILITIES.TASK_WAITING_ON_EMAIL];
    expect(canUseTaskWaitingOnEmail(capabilities)).toBe(true);
    expect(getTaskWaitingOnEmailCapabilityNotice(capabilities)).toBeNull();

    let patchAttempts = 0;
    const sentWaitingOns: unknown[] = [];
    responder = (req) => {
      if (req.method === 'PATCH' && req.url.endsWith('/api/v1/tasks/tsk_wait_email_2')) {
        patchAttempts += 1;
        if (patchAttempts === 1) {
          return jsonResponse({ detail: 'stale' }, 412);
        }
        sentWaitingOns.push((req.body as { waiting_on?: unknown })?.waiting_on);
        return jsonResponse(
          {
            id: 'tsk_wait_email_2',
            etag: '"e3"',
            waiting_on: (req.body as { waiting_on?: unknown })?.waiting_on,
          },
          200,
          { ETag: '"e3"' },
        );
      }
      if (req.method === 'GET' && req.url.endsWith('/api/v1/tasks/tsk_wait_email_2')) {
        return jsonResponse(
          {
            id: 'tsk_wait_email_2',
            etag: '"e2"',
            waiting_on: [{ kind: 'email', target_id: 'msg_other_device', label: 'Other' }],
          },
          200,
          { ETag: '"e2"' },
        );
      }
      if (req.method === 'POST' && req.url.endsWith('/api/v1/tasks')) {
        sentWaitingOns.push((req.body as { waiting_on?: unknown })?.waiting_on);
        return jsonResponse(
          {
            id: 'tsk_wait_email_created',
            etag: '"c1"',
            waiting_on: (req.body as { waiting_on?: unknown })?.waiting_on,
          },
          201,
          { ETag: '"c1"' },
        );
      }
      return jsonResponse({ detail: 'unexpected' }, 500);
    };

    await enqueueTaskListOps(engine, stagingStore, {
      serverTaskId: 'tsk_wait_email_2',
      ifMatch: '"e1"',
      waitingOn: { add: [{ kind: 'email', target_id: 'msg_local_1' }] },
      baseWaitingOn: [],
    });
    await enqueueTaskCreate(engine, stagingStore, {
      localTaskId: 'local_tsk_wait_email_create',
      task: {
        title: 'Wait on invoice email',
        waiting_on: [{ kind: 'email', target_id: 'msg_invoice_9' }],
      },
    });

    const drained = await engine.flush();
    expect(drained.counts.total).toBe(0);
    expect(sentWaitingOns).toEqual([
      [
        { kind: 'email', target_id: 'msg_other_device' },
        { kind: 'email', target_id: 'msg_local_1' },
      ],
      [{ kind: 'email', target_id: 'msg_invoice_9' }],
    ]);
  });
});
