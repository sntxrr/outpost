import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { newIdempotencyKey, requireData } from '@outpost/api-client';

import { createMemoryAuthStoreBridge } from '../../modules/outpost-auth-store/src/memory-bridge';
import type { AuthSessionState, RefreshTokenResult } from '../../src/core/contracts';
import {
  ONLINE_ONLY_TASK_ACTIONS,
  OnlineOnlyTaskActionError,
  TASK_QUEUE_ERROR_CODES,
  assertTaskActionQueueable,
  copyTaskDescriptionConflictText,
  createPendingChangesEngine,
  createPendingChangesRegistry,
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
  isTaskSyncIssueNotFound,
  isValidUuid,
  registerTaskReplayRules,
  resolveTaskDescriptionConflictOverwrite,
  resolveTaskDescriptionConflictReloadLatest,
  resolveTaskSyncIssueDiscard,
  resolveTaskSyncIssueSaveAsNew,
} from '../../src/queue';
import { createDurableWave2StagingStore, openMobileStorage } from '../../src/storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../../src/storage/node-sqlite-adapter';
import type { SyncAuthSession, SyncClock, SyncTimerHandle } from '../../src/sync';
import {
  createTempMobileStorageRoots,
  startTestOutpostServer,
  type TestMobileSession,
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

describe('Wave 2 Tasks Pending Changes integration against live outpost (#1117)', () => {
  it('proves create (Idempotency-Key + subtask local parent), scalar field-delta 412 LWW, op-based tags/links/waiting_on 412 merge, and Add to Tasks link ops end-to-end', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'tasks-replay-core@example.test',
      username: 'tasksreplaycore',
    });

    // Verify online-only Stage management guard rejects all Stage/column mutations.
    for (const action of ONLINE_ONLY_TASK_ACTIONS) {
      assert.throws(() => assertTaskActionQueueable(action), OnlineOnlyTaskActionError);
    }

    // Create real Contacts and Calendar events so links & waiting_on validate on the real server!
    const cal = requireData(
      await session.apiClient.POST('/api/v1/calendars', {
        body: { name: 'Work', color: '#2563eb' },
      }),
    );
    const eventWeb = requireData(
      await session.apiClient.POST('/api/v1/calendar/events', {
        body: {
          calendar_id: cal.id,
          summary: 'Release Review',
          start: '2027-08-10T10:00:00',
          end: '2027-08-10T11:00:00',
          timezone: 'UTC',
        },
      }),
    );
    const eventMobile = requireData(
      await session.apiClient.POST('/api/v1/calendar/events', {
        body: {
          calendar_id: cal.id,
          summary: 'Launch Retrospective',
          start: '2027-08-12T15:00:00',
          end: '2027-08-12T16:00:00',
          timezone: 'UTC',
        },
      }),
    );
    const eventAddToTasks = requireData(
      await session.apiClient.POST('/api/v1/calendar/events', {
        body: {
          calendar_id: cal.id,
          summary: 'Follow-up Sync',
          start: '2027-08-15T12:00:00',
          end: '2027-08-15T12:30:00',
          timezone: 'UTC',
        },
      }),
    );
    const addressBook = requireData(
      await session.apiClient.POST('/api/v1/address-books', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: { name: 'Team Directory' },
      }),
    );
    const contactAlice = requireData(
      await session.apiClient.POST('/api/v1/address-books/{id}/contacts', {
        params: {
          path: { id: addressBook.id },
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
        body: {
          first_name: 'Maya',
          last_name: 'Lin',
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

    const stagingStore = createDurableWave2StagingStore({ durableStore: storage.durable });
    const registry = createPendingChangesRegistry();
    registerTaskReplayRules(registry, {
      stagingStore,
      durableStore: storage.durable,
    });

    let parentCreateAttempts = 0;
    const seenParentKeys: string[] = [];
    let sawScalar412 = false;
    let sawListOps412 = false;

    const flakyFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST' && url.pathname === '/api/v1/tasks') {
        const parsed =
          typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        if (parsed.title === 'Prepare v2 launch') {
          parentCreateAttempts += 1;
          const key = new Headers(init?.headers).get('Idempotency-Key');
          assert.ok(key && isValidUuid(key), 'Expected valid UUID Idempotency-Key on task create');
          seenParentKeys.push(key);
          const resp = await fetch(input, init);
          if (parentCreateAttempts === 1) {
            assert.equal(resp.status, 201);
            // Simulate mid-flight drop AFTER server committed task creation!
            throw new Error('simulated mid-flight TCP drop after task create');
          }
          return resp;
        }
      }
      const resp = await fetch(input, init);
      if (method === 'PATCH' && resp.status === 412) {
        const parsed =
          typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        if ('priority' in parsed) {
          sawScalar412 = true;
        }
        if ('tags' in parsed || 'links' in parsed || 'waiting_on' in parsed) {
          sawListOps412 = true;
        }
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

    // 1. Offline parent create + subtask referencing localParentTaskId + chained scalar PATCH.
    const parentCreate = await enqueueTaskCreate(engine, stagingStore, {
      localTaskId: 'local_tsk_launch',
      task: {
        title: 'Prepare v2 launch',
        description: 'Initial launch checklist',
        tags: ['initial', 'drop-tag'],
        links: [{ kind: 'event', target_id: eventWeb.id }],
        waiting_on: [{ kind: 'text', label: 'Remove me' }],
      },
    });
    const subtaskCreate = await enqueueTaskCreate(engine, stagingStore, {
      localTaskId: 'local_tsk_launch_sub',
      localParentTaskId: parentCreate.localTaskId,
      task: { title: 'Cut release tag' },
    });
    await enqueueTaskScalarPatch(engine, stagingStore, {
      localTaskId: parentCreate.localTaskId,
      patch: { due_date: '2027-08-20' },
    });

    await engine.start();
    const afterDrop = await engine.flush();
    assert.equal(parentCreateAttempts, 1);
    assert.ok(afterDrop.counts.waitingRetry >= 1);

    const afterRetry = await engine.flush({ ignoreBackoff: true });
    assert.equal(afterRetry.counts.total, 0);
    assert.equal(parentCreateAttempts, 2);
    assert.equal(seenParentKeys[0], seenParentKeys[1]);

    // Verify ZERO duplicate tasks on live server and subtask attached to real parent!
    const allTasks = requireData(await session.apiClient.GET('/api/v1/tasks')).items ?? [];
    const topLevelTasks = allTasks.filter((task) => !task.parent_id);
    const subtasks = allTasks.filter((task) => Boolean(task.parent_id));
    assert.equal(topLevelTasks.length, 1, 'Expected exactly 1 top-level Task (no duplicates)');
    assert.equal(subtasks.length, 1, 'Expected exactly 1 Subtask (no duplicates)');
    const serverParentId = await stagingStore.resolveServerId('task', parentCreate.localTaskId);
    const serverSubtaskId = await stagingStore.resolveServerId('task', subtaskCreate.localTaskId);
    assert.equal(serverParentId, topLevelTasks[0]!.id);
    assert.equal(serverSubtaskId, subtasks[0]!.id);
    assert.equal(subtasks[0]!.parent_id, serverParentId);

    const parentAfterCreate = requireData(
      await session.apiClient.GET('/api/v1/tasks/{id}', {
        params: { path: { id: serverParentId! } },
      }),
    );
    assert.equal(parentAfterCreate.due_date, '2027-08-20');
    assert.equal(parentAfterCreate.subtasks?.length, 1);
    assert.equal(parentAfterCreate.subtasks?.[0]?.id, serverSubtaskId);

    // 2. Scalar field-delta PATCH across real 412 LWW preserving concurrent server edits!
    const staleEtagForScalar = parentAfterCreate.etag;
    const desktopScalarPatch = requireData(
      await session.apiClient.PATCH('/api/v1/tasks/{id}', {
        params: {
          path: { id: serverParentId! },
          header: { 'If-Match': staleEtagForScalar },
        },
        body: { title: 'Prepare v2 launch (edited on web)' },
      }),
    );
    assert.notEqual(desktopScalarPatch.etag, staleEtagForScalar);

    const postCreateScalar = await enqueueTaskScalarPatch(engine, stagingStore, {
      serverTaskId: serverParentId!,
      ifMatch: staleEtagForScalar,
      patch: { priority: 'high' },
    });
    // Canonical queue lane MUST unify with localTaskId!
    assert.equal(postCreateScalar.itemKey, `task:${parentCreate.localTaskId}`);
    const afterScalar = await engine.flush();
    assert.equal(afterScalar.counts.total, 0);
    assert.equal(sawScalar412, true, 'Expected real 412 before scalar LWW replay');

    const parentAfterScalar = requireData(
      await session.apiClient.GET('/api/v1/tasks/{id}', {
        params: { path: { id: serverParentId! } },
      }),
    );
    assert.equal(parentAfterScalar.priority, 'high');
    assert.equal(
      parentAfterScalar.title,
      'Prepare v2 launch (edited on web)',
      'Scalar field-delta LWW must preserve concurrent edits to untouched scalar fields',
    );

    // 3. Op-based tags, links, and waiting_on merge across real 412!
    const staleEtagForLists = parentAfterScalar.etag;
    // Another device concurrently adds tag 'web-added', link eventAddToTasks? (use eventWeb + text blocker 'Web blocker' + contact), etc.
    // Let's have web add tag 'web-added', keep eventWeb & add no-conflict link, and add text blocker 'Web legal review'.
    const eventWebExtra = requireData(
      await session.apiClient.POST('/api/v1/calendar/events', {
        body: {
          calendar_id: cal.id,
          summary: 'Web Extra Meeting',
          start: '2027-08-11T09:00:00',
          end: '2027-08-11T09:30:00',
          timezone: 'UTC',
        },
      }),
    );
    const desktopListPatch = requireData(
      await session.apiClient.PATCH('/api/v1/tasks/{id}', {
        params: {
          path: { id: serverParentId! },
          header: { 'If-Match': staleEtagForLists },
        },
        body: {
          tags: ['initial', 'drop-tag', 'web-added'],
          links: [
            { kind: 'event', target_id: eventWeb.id },
            { kind: 'event', target_id: eventWebExtra.id },
          ],
          waiting_on: [
            { kind: 'text', label: 'Remove me' },
            { kind: 'text', label: 'Web legal review' },
          ],
        },
      }),
    );
    assert.notEqual(desktopListPatch.etag, staleEtagForLists);

    await enqueueTaskListOps(engine, stagingStore, {
      serverTaskId: serverParentId!,
      ifMatch: staleEtagForLists,
      baseTags: ['initial', 'drop-tag'],
      baseLinks: [{ kind: 'event', target_id: eventWeb.id }],
      baseWaitingOn: [{ kind: 'text', label: 'Remove me' }],
      tags: { add: ['#Mobile-Added'], remove: ['drop-tag'] },
      links: { add: [{ kind: 'event', target_id: eventMobile.id }] },
      waitingOn: {
        add: [{ kind: 'contact', target_id: contactAlice.id }],
        remove: [{ kind: 'text', label: 'Remove me' }],
      },
    });
    const afterListOps = await engine.flush();
    assert.equal(afterListOps.counts.total, 0);
    assert.equal(sawListOps412, true, 'Expected real 412 before op-based list merge');

    const parentAfterLists = requireData(
      await session.apiClient.GET('/api/v1/tasks/{id}', {
        params: { path: { id: serverParentId! } },
      }),
    );
    assert.deepEqual([...(parentAfterLists.tags ?? [])].sort(), [
      'initial',
      'mobile-added',
      'web-added',
    ]);
    assert.deepEqual(
      (parentAfterLists.links ?? []).map((l) => `${l.kind}:${l.target_id}`).sort(),
      [
        `event:${eventMobile.id}`,
        `event:${eventWeb.id}`,
        `event:${eventWebExtra.id}`,
      ].sort(),
    );
    assert.deepEqual(
      (parentAfterLists.waiting_on ?? []).map((w) => `${w.kind}:${w.target_id}`).sort(),
      [`contact:${contactAlice.id}`, 'text:Web legal review'].sort(),
    );

    // 4. Add to Tasks link op attaching a Calendar event (plus tag waitingOn) via op-based replay!
    await enqueueAddToTaskLink(engine, stagingStore, {
      serverTaskId: serverParentId!,
      link: { kind: 'event', target_id: eventAddToTasks.id },
      waitingOnAdd: { kind: 'tag', target_id: '#Ops' },
    });
    const afterAddToTasks = await engine.flush();
    assert.equal(afterAddToTasks.counts.total, 0);

    const parentAfterAddToTasks = requireData(
      await session.apiClient.GET('/api/v1/tasks/{id}', {
        params: { path: { id: serverParentId! } },
      }),
    );
    assert.ok(
      parentAfterAddToTasks.links?.some(
        (l) => l.kind === 'event' && l.target_id === eventAddToTasks.id,
      ),
      'Expected Add to Tasks link attached on live server',
    );
    assert.ok(
      parentAfterAddToTasks.waiting_on?.some((w) => w.kind === 'tag' && w.target_id === 'ops'),
      'Expected Add to Tasks waiting_on blocker attached on live server',
    );
    assert.equal(parentAfterAddToTasks.links?.length, 4);
  });

  it('proves Markdown description 412 conflict snapshot survival across restart plus Copy unsaved text, Reload latest, and Overwrite end-to-end', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'tasks-desc-conflict@example.test',
      username: 'tasksdescconflict',
    });

    const created = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        body: {
          title: 'Architecture Notes',
          description: '## Base draft\nLine 1',
        },
      }),
    );
    const staleEtag = created.etag;

    // Concurrent edit on another device rewrites the Markdown description.
    const webUpdated = requireData(
      await session.apiClient.PATCH('/api/v1/tasks/{id}', {
        params: {
          path: { id: created.id },
          header: { 'If-Match': staleEtag },
        },
        body: {
          description: '## Desktop revision\nAdded benchmark table.',
        },
      }),
    );

    const openRuntime = async () => {
      const storage = await openMobileStorage({
        roots: device.roots,
        scope: { instanceUrl: server.baseUrl, userId: session.userId },
        driver: createNodeSqliteDriver(),
        filesystem: createNodeStorageFilesystem(),
      });
      const stagingStore = createDurableWave2StagingStore({ durableStore: storage.durable });
      const registry = createPendingChangesRegistry();
      registerTaskReplayRules(registry, {
        stagingStore,
        durableStore: storage.durable,
      });
      const engine = createPendingChangesEngine({
        instanceUrl: server.baseUrl,
        durableStore: storage.durable,
        cacheStore: storage.cache,
        registry,
        authSession: createSignedInAuthSession(server.baseUrl, session),
      });
      return { storage, stagingStore, engine };
    };

    // Pass 1: hit real 412, persist two-version conflict snapshot, and close storage (simulate cold kill).
    const rt1 = await openRuntime();
    const conflictRec = await enqueueTaskDescriptionUpdate(rt1.engine, rt1.stagingStore, {
      serverTaskId: created.id,
      ifMatch: staleEtag,
      baseDescription: '## Base draft\nLine 1',
      description: '## Train prose\nImportant mobile edits that must never be lost.',
    });
    await rt1.engine.start();
    const snap1 = await rt1.engine.flush();
    assert.equal(snap1.counts.conflict, 1);
    assert.equal(snap1.items[0]?.lastErrorCode, TASK_QUEUE_ERROR_CODES.DESCRIPTION_CONFLICT);
    await rt1.engine.stop();
    await rt1.storage.close();

    // Pass 2: cold restart -> verify durable conflict snapshot survived, test Copy unsaved text + Overwrite!
    const rt2 = await openRuntime();
    t.after(async () => {
      await rt2.engine.stop();
      await rt2.storage.close();
    });

    const copied = await copyTaskDescriptionConflictText(rt2.stagingStore, conflictRec.id);
    assert.equal(copied.text, '## Train prose\nImportant mobile edits that must never be lost.');
    assert.equal(copied.snapshot.serverDescription, '## Desktop revision\nAdded benchmark table.');
    assert.equal(copied.snapshot.serverEtag, webUpdated.etag);

    await rt2.engine.start();
    await resolveTaskDescriptionConflictOverwrite(rt2.engine, rt2.stagingStore, conflictRec.id);
    assert.equal(
      await rt2.stagingStore.getTaskDescriptionConflictByPendingChangeId(conflictRec.id),
      null,
    );
    const afterOverwrite = await rt2.engine.flush();
    assert.equal(afterOverwrite.counts.total, 0);

    const serverAfterOverwrite = requireData(
      await session.apiClient.GET('/api/v1/tasks/{id}', {
        params: { path: { id: created.id } },
      }),
    );
    assert.equal(
      serverAfterOverwrite.description,
      '## Train prose\nImportant mobile edits that must never be lost.',
    );

    // Pass 3: trigger a second real 412 conflict and resolve via Reload latest!
    const webUpdated2 = requireData(
      await session.apiClient.PATCH('/api/v1/tasks/{id}', {
        params: {
          path: { id: created.id },
          header: { 'If-Match': serverAfterOverwrite.etag },
        },
        body: { description: '## Final desktop text' },
      }),
    );
    const conflictRec2 = await enqueueTaskDescriptionUpdate(rt2.engine, rt2.stagingStore, {
      serverTaskId: created.id,
      ifMatch: serverAfterOverwrite.etag,
      description: '## Stale local draft to discard',
    });
    const snap2 = await rt2.engine.flush();
    assert.equal(snap2.counts.conflict, 1);

    const reloaded = await resolveTaskDescriptionConflictReloadLatest(
      rt2.engine,
      rt2.stagingStore,
      conflictRec2.id,
    );
    assert.equal(reloaded.serverDescription, '## Final desktop text');
    assert.equal(reloaded.serverEtag, webUpdated2.etag);
    assert.equal(reloaded.discardedLocalDescription, '## Stale local draft to discard');
    assert.equal(rt2.engine.getSnapshot().counts.total, 0);
    assert.equal(await rt2.stagingStore.getTaskDescriptionConflict(created.id), null);
  });

  it('proves recurring complete post-24h 412 no-double-advance, uncomplete, move, snooze, archive/unarchive, delete (404 clean success + local short-circuit), and 404 Sync issues end-to-end', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    t.after(async () => {
      await device.cleanup();
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'tasks-lifecycle@example.test',
      username: 'taskslifecycle',
    });

    const customStage = requireData(
      await session.apiClient.POST('/api/v1/tasks/columns', {
        body: { name: 'In Progress' },
      }),
    );

    const storage = await openMobileStorage({
      roots: device.roots,
      scope: { instanceUrl: server.baseUrl, userId: session.userId },
      driver: createNodeSqliteDriver(),
      filesystem: createNodeStorageFilesystem(),
    });
    t.after(() => storage.close());

    const stagingStore = createDurableWave2StagingStore({ durableStore: storage.durable });
    const registry = createPendingChangesRegistry();
    registerTaskReplayRules(registry, {
      stagingStore,
      durableStore: storage.durable,
    });

    const clock = createManualClock();
    const engine = createPendingChangesEngine({
      instanceUrl: server.baseUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createSignedInAuthSession(server.baseUrl, session),
      clock: clock.clock,
    });
    t.after(() => engine.stop());

    // 1. Recurring Task complete:
    // (a) Non-completion 412 (another device rescheduled due_date from Sep 6 -> Sep 8 without
    //     completing!) still retries and completes once because completion_count/last_completed_at
    //     still match the baseline.
    // (b) Post-24h 412 WITH stale ifMatch AND post-24h replay WITHOUT ifMatch when occurrence
    //     was ALREADY completed NEVER advance a second time!
    const recurring = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        body: {
          title: 'Weekly backup check',
          due_date: '2027-09-06',
          recurrence: { frequency: 'weekly', interval: 1 },
        },
      }),
    );
    const staleRecEtag = recurring.etag;
    await session.apiClient.PATCH('/api/v1/tasks/{id}', {
      params: {
        path: { id: recurring.id },
        header: { 'If-Match': staleRecEtag },
      },
      body: {
        title: 'Weekly backup check (rescheduled on web)',
        due_date: '2027-09-08',
      },
    });

    await enqueueTaskComplete(engine, stagingStore, {
      serverTaskId: recurring.id,
      ifMatch: staleRecEtag,
      isRecurring: true,
      expectedDueDate: '2027-09-06',
      expectedCompletionCount: 0,
      expectedLastCompletedAt: null,
    });

    await engine.start();
    const afterRecComplete1 = await engine.flush();
    assert.equal(afterRecComplete1.counts.total, 0);

    const recAfterFirst = requireData(
      await session.apiClient.GET('/api/v1/tasks/{id}', {
        params: { path: { id: recurring.id } },
      }),
    );
    assert.equal(recAfterFirst.completion_count, 1);
    assert.ok(recAfterFirst.last_completed_at, 'Expected last_completed_at recorded');
    assert.equal(recAfterFirst.due_date, '2027-09-15');

    // Simulate post-24h expired Idempotency-Key replay WITH stale ETag AND WITHOUT ifMatch!
    clock.advanceMs(25 * 60 * 60 * 1000);
    await enqueueTaskComplete(engine, stagingStore, {
      serverTaskId: recurring.id,
      idempotencyKey: newIdempotencyKey(),
      ifMatch: staleRecEtag,
      isRecurring: true,
      expectedDueDate: '2027-09-06',
      expectedCompletionCount: 0,
      expectedLastCompletedAt: null,
    });
    await enqueueTaskComplete(engine, stagingStore, {
      serverTaskId: recurring.id,
      idempotencyKey: newIdempotencyKey(),
      // Intentionally NO ifMatch: must pre-flight GET and NEVER post blind!
      isRecurring: true,
      expectedDueDate: '2027-09-06',
      expectedCompletionCount: 0,
      expectedLastCompletedAt: null,
    });
    const afterPost24hReplay = await engine.flush();
    assert.equal(afterPost24hReplay.counts.total, 0);

    const recAfterPost24h = requireData(
      await session.apiClient.GET('/api/v1/tasks/{id}', {
        params: { path: { id: recurring.id } },
      }),
    );
    assert.equal(
      recAfterPost24h.completion_count,
      1,
      'Post-24h replay (with or without If-Match) must NEVER advance a recurring Task a second time',
    );
    assert.equal(recAfterPost24h.due_date, '2027-09-15');

    // Uncomplete reopens the recurring task cleanly back to its rescheduled occurrence!
    await enqueueTaskUncomplete(engine, stagingStore, {
      serverTaskId: recurring.id,
      ifMatch: recAfterPost24h.etag,
      expectedCompletionCount: 1,
    });
    const afterUncomplete = await engine.flush();
    assert.equal(afterUncomplete.counts.total, 0);
    const recAfterUncomplete = requireData(
      await session.apiClient.GET('/api/v1/tasks/{id}', {
        params: { path: { id: recurring.id } },
      }),
    );
    assert.equal(recAfterUncomplete.completed_at ?? null, null);
    assert.equal(recAfterUncomplete.due_date, '2027-09-08');

    // 2. Move, Snooze, Archive, Unarchive, and Delete (real 404 clean success!).
    const lifecycleTask = requireData(
      await session.apiClient.POST('/api/v1/tasks', {
        body: { title: 'Lifecycle check', due_date: '2027-09-10' },
      }),
    );
    await enqueueTaskMove(engine, stagingStore, {
      serverTaskId: lifecycleTask.id,
      ifMatch: lifecycleTask.etag,
      columnId: customStage.id,
    });
    await enqueueTaskSnooze(engine, stagingStore, {
      serverTaskId: lifecycleTask.id,
      dueDate: '2027-09-18',
      dueTime: '14:00',
    });
    await enqueueTaskArchive(engine, stagingStore, {
      serverTaskId: lifecycleTask.id,
    });
    const afterArchive = await engine.flush();
    assert.equal(afterArchive.counts.total, 0);

    const archivedDoc = requireData(
      await session.apiClient.GET('/api/v1/tasks/{id}', {
        params: { path: { id: lifecycleTask.id } },
      }),
    );
    assert.equal(archivedDoc.column_id, customStage.id);
    assert.equal(archivedDoc.due_date, '2027-09-18');
    assert.equal(archivedDoc.due_time, '14:00');
    assert.equal(archivedDoc.scheduled_due_date, '2027-09-10');
    assert.ok(archivedDoc.archived_at, 'Expected task archived on live server');

    await enqueueTaskUnarchive(engine, stagingStore, {
      serverTaskId: lifecycleTask.id,
      ifMatch: archivedDoc.etag,
    });
    const afterUnarchive = await engine.flush();
    assert.equal(afterUnarchive.counts.total, 0);
    const unarchivedDoc = requireData(
      await session.apiClient.GET('/api/v1/tasks/{id}', {
        params: { path: { id: lifecycleTask.id } },
      }),
    );
    assert.equal(unarchivedDoc.archived_at ?? null, null);

    // Delete on server from another device, then replay offline DELETE -> real 404 clean success!
    const serverDel = await session.apiClient.DELETE('/api/v1/tasks/{id}', {
      params: {
        path: { id: lifecycleTask.id },
        header: { 'If-Match': unarchivedDoc.etag },
      },
    });
    assert.equal(serverDel.response.status, 204);

    await enqueueTaskDelete(engine, stagingStore, {
      serverTaskId: lifecycleTask.id,
      ifMatch: unarchivedDoc.etag,
    });
    const afterDelete404 = await engine.flush();
    assert.equal(afterDelete404.counts.total, 0);
    assert.equal(afterDelete404.counts.failed, 0);

    // 3. Undispatched local create + delete short-circuits locally without hitting server!
    await engine.stop();
    const localDraft = await enqueueTaskCreate(engine, stagingStore, {
      localTaskId: 'local_tsk_short_circuit',
      task: { title: 'Never sent to server' },
    });
    const shortCircuited = await enqueueTaskDelete(engine, stagingStore, {
      localTaskId: localDraft.localTaskId,
    });
    assert.equal(shortCircuited, null);
    assert.equal(engine.getSnapshot().counts.total, 0);
    assert.equal(await stagingStore.getEntityLink('task', localDraft.localTaskId), null);

    // 4. 404 content edit routes to Sync issues (Save as new / Discard) WITHOUT blocking siblings!
    await engine.start();
    const stuck404 = await enqueueTaskScalarPatch(engine, stagingStore, {
      serverTaskId: lifecycleTask.id, // Already trashed -> server returns 404!
      ifMatch: unarchivedDoc.etag,
      patch: { title: 'Edited after deletion' },
    });
    const unblockedSibling = await enqueueTaskCreate(engine, stagingStore, {
      localTaskId: 'local_tsk_unblocked',
      task: { title: 'Sibling drains cleanly' },
    });
    const afterMixed = await engine.flush();
    assert.equal(afterMixed.counts.failed, 1);
    assert.equal(afterMixed.items[0]?.id, stuck404.id);
    assert.equal(isTaskSyncIssueNotFound(afterMixed.items[0]!), true);
    assert.ok(
      await stagingStore.resolveServerId('task', unblockedSibling.localTaskId),
      'Unrelated Task must drain cleanly despite stuck 404 Sync issue',
    );

    // Resolve via Save as new against live server!
    const savedNew = await resolveTaskSyncIssueSaveAsNew(engine, stagingStore, stuck404.id, {
      localTaskId: 'local_tsk_saved_new',
      task: { title: 'Edited after deletion' },
    });
    const afterSaveNew = await engine.flush();
    assert.equal(afterSaveNew.counts.total, 0);
    const savedNewServerId = await stagingStore.resolveServerId('task', savedNew.localTaskId);
    assert.ok(savedNewServerId);

    // And prove Discard clears a second 404 Sync issue cleanly!
    const stuck404Second = await enqueueTaskScalarPatch(engine, stagingStore, {
      serverTaskId: lifecycleTask.id,
      ifMatch: unarchivedDoc.etag,
      patch: { priority: 'low' },
    });
    const afterFail2 = await engine.flush();
    assert.equal(afterFail2.counts.failed, 1);
    assert.equal(await resolveTaskSyncIssueDiscard(engine, stagingStore, stuck404Second.id), true);
    assert.equal(engine.getSnapshot().counts.total, 0);
  });
});
