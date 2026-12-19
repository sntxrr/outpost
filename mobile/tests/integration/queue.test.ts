import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { requireData } from '@outpost/api-client';

import { createMemoryAuthStoreBridge } from '../../modules/outpost-auth-store/src/memory-bridge';
import type {
  AuthSessionState,
  RefreshTokenResult,
  TerminalWipeEvent,
} from '../../src/core/contracts';
import {
  classifyHttpReplayResponse,
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerTestOnlyAction,
  type PendingChangesRegistry,
} from '../../src/queue';
import { CacheProjectionError, openMobileStorage } from '../../src/storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../../src/storage/node-sqlite-adapter';
import {
  createInstanceReachabilityTracker,
  type SyncAuthSession,
  type SyncClock,
  type SyncTimerHandle,
} from '../../src/sync';
import { createTempMobileStorageRoots, startTestOutpostServer } from './harness';

function createManualClock(initialMs = Date.parse('2026-12-19T00:00:00.000Z')) {
  let currentMs = initialMs;
  let nextId = 1;
  const timers = new Map<number, { runAt: number; delayMs: number; callback: () => void }>();

  const clock: SyncClock = {
    now: () => currentMs,
    nowIso: () => new Date(currentMs).toISOString(),
    setTimeout: (callback, delayMs) => {
      const id = nextId++;
      timers.set(id, { runAt: currentMs + Math.max(0, delayMs), delayMs, callback });
      return id as unknown as SyncTimerHandle;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as unknown as number);
    },
  };

  function advanceBy(ms: number): void {
    const targetMs = currentMs + ms;
    for (;;) {
      let earliestId: number | null = null;
      let earliestRunAt = Infinity;
      for (const [id, timer] of timers) {
        if (timer.runAt <= targetMs && timer.runAt < earliestRunAt) {
          earliestRunAt = timer.runAt;
          earliestId = id;
        }
      }
      if (earliestId === null) {
        break;
      }
      const timer = timers.get(earliestId)!;
      timers.delete(earliestId);
      currentMs = timer.runAt;
      timer.callback();
    }
    currentMs = targetMs;
  }

  return { clock, advanceBy };
}

function createSignedInAuthSession(
  baseUrl: string,
  session: {
    readonly userId: string;
    readonly familyId: string;
    readonly accessToken: string;
    readonly refreshToken: string;
    readonly expiresIn: number;
  },
  onTerminalWipe?: (event: TerminalWipeEvent) => void | Promise<void>,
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
      switch (result.status) {
        case 'ok':
          return {
            status: 'ok',
            accessToken: result.accessToken,
            accessExpiresAt: result.accessExpiresAt,
          };
        case 'app_too_old':
          state = {
            status: 'app_too_old',
            instanceUrl: baseUrl,
            minMobileProtocolRevision: result.minMobileProtocolRevision,
            serverVersion: result.serverVersion,
          };
          return {
            status: 'app_too_old',
            minMobileProtocolRevision: result.minMobileProtocolRevision,
            serverVersion: result.serverVersion,
          };
        case 'terminal_rejected':
          state = { status: 'signed_out', reason: result.reason };
          await onTerminalWipe?.({
            reason: result.reason,
            instanceUrl: baseUrl,
            familyId: session.familyId,
          });
          return {
            status: 'terminal_rejected',
            reason: result.reason,
            error: result.message ? new Error(result.message) : undefined,
          };
        default:
          return {
            status: 'transient_error',
            error: new Error(
              result.status === 'transient_error' ? result.message : 'No credentials',
            ),
          };
      }
    },
    async signOut() {
      await bridge.clearCredentials();
      state = { status: 'signed_out', reason: 'user_sign_out' };
    },
  };
}

function registerTaskTestActions(
  registry: PendingChangesRegistry,
  options?: {
    readonly clock?: SyncClock;
    readonly getCachedEtag?: (taskId: string) => Promise<string | null>;
    readonly setCachedEtag?: (taskId: string, etag: string) => Promise<void>;
  },
): void {
  const clock = options?.clock;

  registerTestOnlyAction<{ readonly title: string }>(registry, {
    action: 'test.task.create',
    description: 'Creates a task via POST /api/v1/tasks with Idempotency-Key.',
    lateReplayPolicy: 'Server replays the cached 201 task without creating duplicates.',
    conflictPolicy: 'Marks failed on validation error without blocking other items.',
    applyOptimisticCache: async (cache, record) => {
      await cache.setValue(`optimistic:task:${record.entityId}`, {
        title: record.payload.title,
        pending: true,
      });
    },
    execute: async (ctx) => {
      const response = await ctx.sendRequest('/api/v1/tasks', {
        method: 'POST',
        jsonBody: { title: ctx.record.payload.title },
      });
      return classifyHttpReplayResponse(response, { nowMs: clock?.now() });
    },
  });

  registerTestOnlyAction<{ readonly taskId: string; readonly title: string }>(registry, {
    action: 'test.task.patch',
    description: 'Updates a task title via PATCH /api/v1/tasks/{id} with If-Match.',
    lateReplayPolicy: 'Applies latest title when ETag matches.',
    conflictPolicy: '412 marks conflict and blocks only this task itemKey.',
    execute: async (ctx) => {
      const fallbackEtag =
        ctx.record.ifMatch ?? (await options?.getCachedEtag?.(ctx.record.payload.taskId)) ?? null;
      const response = await ctx.sendRequest(
        `/api/v1/tasks/${encodeURIComponent(ctx.record.payload.taskId)}`,
        {
          method: 'PATCH',
          headers: fallbackEtag ? { 'If-Match': fallbackEtag } : undefined,
          jsonBody: { title: ctx.record.payload.title },
        },
      );
      return classifyHttpReplayResponse(response, { nowMs: clock?.now() });
    },
    onSuccessCache: async (_cache, record, _data, etag) => {
      if (etag) {
        await options?.setCachedEtag?.(record.payload.taskId, etag);
      }
    },
  });

  registerTestOnlyAction<{ readonly taskId: string }>(registry, {
    action: 'test.task.complete',
    description:
      'Completes a task via POST /api/v1/tasks/{id}/complete with Idempotency-Key & If-Match.',
    lateReplayPolicy: 'Idempotent replay succeeds or returns 412 when If-Match is stale.',
    conflictPolicy: '412 marks conflict and blocks only this task itemKey.',
    execute: async (ctx) => {
      const fallbackEtag =
        ctx.record.ifMatch ?? (await options?.getCachedEtag?.(ctx.record.payload.taskId)) ?? null;
      const response = await ctx.sendRequest(
        `/api/v1/tasks/${encodeURIComponent(ctx.record.payload.taskId)}/complete`,
        {
          method: 'POST',
          headers: fallbackEtag ? { 'If-Match': fallbackEtag } : undefined,
        },
      );
      return classifyHttpReplayResponse(response, { nowMs: clock?.now() });
    },
    onSuccessCache: async (_cache, record, _data, etag) => {
      if (etag) {
        await options?.setCachedEtag?.(record.payload.taskId, etag);
      }
    },
  });
}

describe('Mobile Pending Changes engine against live TLS Outpost server', () => {
  it('executes mutations sharing an item_key strictly FIFO against the live server', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();

    try {
      const session = await server.bootstrapMobileSession({
        email: 'queue-fifo@example.test',
        username: 'queuefifo',
      });
      const authSession = createSignedInAuthSession(server.baseUrl, session);
      const storage = await openMobileStorage({
        roots: device.roots,
        scope: { instanceUrl: server.baseUrl, userId: session.userId },
        driver,
        filesystem,
      });

      const created = requireData(
        await session.apiClient.POST('/api/v1/tasks', {
          body: { title: 'Initial title' },
        }),
      );

      const registry = createPendingChangesRegistry();
      await storage.cache.setValue(`etag:${created.id}`, created.etag);
      registerTaskTestActions(registry, {
        getCachedEtag: (taskId) => storage.cache.getValue<string>(`etag:${taskId}`),
        setCachedEtag: (taskId, etag) => storage.cache.setValue(`etag:${taskId}`, etag),
      });

      const events: string[] = [];
      let releaseFirstRequest!: () => void;
      let markFirstStarted!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        markFirstStarted = resolve;
      });
      const firstGate = new Promise<void>((resolve) => {
        releaseFirstRequest = resolve;
      });

      const gatedFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        const method = init?.method ?? 'GET';
        const bodyText = typeof init?.body === 'string' ? init.body : '';
        const label =
          method === 'PATCH'
            ? `PATCH:${(JSON.parse(bodyText) as { title: string }).title}`
            : `${method}:${url.endsWith('/complete') ? 'complete' : url}`;

        events.push(`start:${label}`);
        if (label === 'PATCH:Step 1') {
          markFirstStarted();
          await firstGate;
        }
        const resp = await fetch(input, init);
        events.push(`done:${label}:${resp.status}`);
        return resp;
      };

      const engine = createPendingChangesEngine({
        instanceUrl: server.baseUrl,
        durableStore: storage.durable,
        cacheStore: storage.cache,
        registry,
        authSession,
        fetchImpl: gatedFetch,
        maxConcurrency: 4,
      });

      try {
        const itemKey = `task:${created.id}`;
        await engine.enqueue({
          itemKey,
          entityType: 'task',
          entityId: created.id,
          action: 'test.task.patch',
          payload: { taskId: created.id, title: 'Step 1' },
        });
        await engine.enqueue({
          itemKey,
          entityType: 'task',
          entityId: created.id,
          action: 'test.task.patch',
          payload: { taskId: created.id, title: 'Step 2' },
        });
        await engine.enqueue({
          itemKey,
          entityType: 'task',
          entityId: created.id,
          action: 'test.task.complete',
          payload: { taskId: created.id },
        });

        await engine.start();
        await firstStarted;

        // While Step 1 is held in flight, Step 2 and complete MUST NOT start!
        assert.deepEqual(events, ['start:PATCH:Step 1']);

        releaseFirstRequest();
        const settled = await engine.flush();
        assert.equal(settled.counts.total, 0);

        assert.deepEqual(events, [
          'start:PATCH:Step 1',
          'done:PATCH:Step 1:200',
          'start:PATCH:Step 2',
          'done:PATCH:Step 2:200',
          'start:POST:complete',
          'done:POST:complete:200',
        ]);

        const liveTask = requireData(
          await session.apiClient.GET('/api/v1/tasks/{id}', {
            params: { path: { id: created.id } },
          }),
        );
        assert.equal(liveTask.title, 'Step 2');
        assert.ok(liveTask.completed_at, 'Expected task to be completed after FIFO replay');
      } finally {
        await engine.stop();
        await storage.close();
      }
    } finally {
      await server.stop();
      await device.cleanup();
    }
  });

  it('never blocks item B when item A hits a real HTTP 412 If-Match conflict, then drains A after retry with latest ETag', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();

    try {
      const session = await server.bootstrapMobileSession({
        email: 'queue-conflict@example.test',
        username: 'queueconflict',
      });
      const authSession = createSignedInAuthSession(server.baseUrl, session);
      const storage = await openMobileStorage({
        roots: device.roots,
        scope: { instanceUrl: server.baseUrl, userId: session.userId },
        driver,
        filesystem,
      });

      const taskA = requireData(
        await session.apiClient.POST('/api/v1/tasks', {
          body: { title: 'Task A original' },
        }),
      );
      const taskB = requireData(
        await session.apiClient.POST('/api/v1/tasks', {
          body: { title: 'Task B original' },
        }),
      );

      // Advance Task A on the live server so taskA.etag becomes genuinely stale.
      const taskAUpdated = requireData(
        await session.apiClient.PATCH('/api/v1/tasks/{id}', {
          params: { path: { id: taskA.id }, header: { 'If-Match': taskA.etag } },
          body: { title: 'Task A edited elsewhere' },
        }),
      );
      assert.notEqual(taskAUpdated.etag, taskA.etag);

      const registry = createPendingChangesRegistry();
      registerTaskTestActions(registry, {
        getCachedEtag: (taskId) => storage.cache.getValue<string>(`etag:${taskId}`),
        setCachedEtag: (taskId, etag) => storage.cache.setValue(`etag:${taskId}`, etag),
      });

      const engine = createPendingChangesEngine({
        instanceUrl: server.baseUrl,
        durableStore: storage.durable,
        cacheStore: storage.cache,
        registry,
        authSession,
      });

      try {
        const a1 = await engine.enqueue({
          id: 'chg_a1_stale',
          itemKey: `task:${taskA.id}`,
          entityType: 'task',
          entityId: taskA.id,
          action: 'test.task.complete',
          payload: { taskId: taskA.id },
          ifMatch: taskA.etag,
        });
        const a2 = await engine.enqueue({
          id: 'chg_a2_behind_a1',
          itemKey: `task:${taskA.id}`,
          entityType: 'task',
          entityId: taskA.id,
          action: 'test.task.patch',
          payload: { taskId: taskA.id, title: 'Task A after conflict resolved' },
        });
        await engine.enqueue({
          id: 'chg_b1_independent',
          itemKey: `task:${taskB.id}`,
          entityType: 'task',
          entityId: taskB.id,
          action: 'test.task.complete',
          payload: { taskId: taskB.id },
          ifMatch: taskB.etag,
        });

        await engine.start();
        const snap = await engine.flush();

        // Task B completed immediately despite Task A failing with real 412 Precondition Failed!
        const liveB = requireData(
          await session.apiClient.GET('/api/v1/tasks/{id}', {
            params: { path: { id: taskB.id } },
          }),
        );
        assert.ok(liveB.completed_at, 'Task B must complete without being blocked by Task A');

        // Task A1 is marked conflict; Task A2 stayed strictly pending behind A1.
        assert.equal(snap.counts.total, 2);
        assert.equal(snap.counts.conflict, 1);
        assert.equal(snap.counts.pending, 1);
        const byId = new Map(snap.items.map((item) => [item.id, item]));
        assert.equal(byId.get(a1.id)?.status, 'conflict');
        assert.equal(byId.get(a1.id)?.lastErrorCode, 'version_conflict');
        assert.equal(byId.get(a2.id)?.status, 'pending');

        const liveAWhileConflicted = requireData(
          await session.apiClient.GET('/api/v1/tasks/{id}', {
            params: { path: { id: taskA.id } },
          }),
        );
        assert.equal(liveAWhileConflicted.title, 'Task A edited elsewhere');
        assert.equal(liveAWhileConflicted.completed_at ?? null, null);

        // Resolve conflict by retrying A1 with the fresh server ETag -> A1 then A2 drain in order.
        await engine.retryItem(a1.id, { ifMatch: taskAUpdated.etag });
        const resolved = await engine.flush();
        assert.equal(resolved.counts.total, 0);

        const liveAFinal = requireData(
          await session.apiClient.GET('/api/v1/tasks/{id}', {
            params: { path: { id: taskA.id } },
          }),
        );
        assert.equal(liveAFinal.title, 'Task A after conflict resolved');
        assert.ok(liveAFinal.completed_at, 'Task A should now be completed');
      } finally {
        await engine.stop();
        await storage.close();
      }
    } finally {
      await server.stop();
      await device.cleanup();
    }
  });

  it('recovers a durable pending change after a simulated crash between durable commit and cache update and replays it to the live server', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();

    try {
      const session = await server.bootstrapMobileSession({
        email: 'queue-crash@example.test',
        username: 'queuecrash',
      });
      const authSession = createSignedInAuthSession(server.baseUrl, session);
      const scope = { instanceUrl: server.baseUrl, userId: session.userId };

      const registry = createPendingChangesRegistry();
      registerTaskTestActions(registry);

      // Process 1: crash strictly after durable commit and before optimistic cache projection.
      const storage1 = await openMobileStorage({ roots: device.roots, scope, driver, filesystem });
      const engine1 = createPendingChangesEngine({
        instanceUrl: server.baseUrl,
        durableStore: storage1.durable,
        cacheStore: storage1.cache,
        registry,
        authSession,
      });

      let durableIdempotencyKey = '';
      try {
        let caught: unknown;
        try {
          await engine1.enqueue({
            id: 'chg_crash_durable_first',
            itemKey: 'task:local_crash_1',
            entityType: 'task',
            entityId: 'local_crash_1',
            action: 'test.task.create',
            payload: { title: 'Survived crash before cache write' },
            onAfterDurableCommit: (record) => {
              durableIdempotencyKey = record.idempotencyKey;
              throw new Error('simulated kill between durable commit and cache write');
            },
          });
        } catch (error) {
          caught = error;
        }
        assert.ok(caught instanceof CacheProjectionError);
        assert.equal(await storage1.cache.getValue('optimistic:task:local_crash_1'), null);
      } finally {
        await engine1.stop();
        await storage1.close();
      }

      // Process 2: reopen from disk -> durable row survived and replays cleanly to the live server!
      const storage2 = await openMobileStorage({ roots: device.roots, scope, driver, filesystem });
      const observedIdemKeys: string[] = [];
      const observedFetch: typeof fetch = (input, init) => {
        const key = new Headers(init?.headers).get('Idempotency-Key');
        if (key) {
          observedIdemKeys.push(key);
        }
        return fetch(input, init);
      };

      const engine2 = createPendingChangesEngine({
        instanceUrl: server.baseUrl,
        durableStore: storage2.durable,
        cacheStore: storage2.cache,
        registry,
        authSession,
        fetchImpl: observedFetch,
      });

      try {
        await engine2.start();
        const drained = await engine2.flush();
        assert.equal(drained.counts.total, 0);
        assert.deepEqual(observedIdemKeys, [durableIdempotencyKey]);

        const listed = requireData(await session.apiClient.GET('/api/v1/tasks'));
        const matching = (listed.items ?? []).filter(
          (item) => item.title === 'Survived crash before cache write',
        );
        assert.equal(matching.length, 1);
      } finally {
        await engine2.stop();
        await storage2.close();
      }
    } finally {
      await server.stop();
      await device.cleanup();
    }
  });

  it('reuses the exact persisted Idempotency-Key across dropped-response retry and 401 refresh without duplicating tasks', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();

    try {
      const session = await server.bootstrapMobileSession({
        email: 'queue-idem@example.test',
        username: 'queueidem',
      });
      const wipeEvents: TerminalWipeEvent[] = [];
      const authSession = createSignedInAuthSession(server.baseUrl, session, (event) => {
        wipeEvents.push(event);
      });
      const storage = await openMobileStorage({
        roots: device.roots,
        scope: { instanceUrl: server.baseUrl, userId: session.userId },
        driver,
        filesystem,
      });

      const { clock, advanceBy } = createManualClock();
      const reachability = createInstanceReachabilityTracker({ clock, offlineDebounceMs: 1_000 });
      const registry = createPendingChangesRegistry();
      registerTaskTestActions(registry, { clock });

      const sentIdempotencyKeys: string[] = [];
      const completeAttempts: { idempotencyKey: string | null; authHeader: string | null }[] = [];
      const createdTaskIdsFromResponses: string[] = [];
      let dropFirstCreateResponse = true;

      const interceptFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        const headers = new Headers(init?.headers);
        const idemKey = headers.get('Idempotency-Key');
        if (url.endsWith('/api/v1/tasks') && init?.method === 'POST' && idemKey) {
          sentIdempotencyKeys.push(idemKey);
        }
        if (url.endsWith('/complete') && init?.method === 'POST') {
          completeAttempts.push({
            idempotencyKey: idemKey,
            authHeader: headers.get('Authorization'),
          });
        }

        const resp = await fetch(input, init);

        if (url.endsWith('/api/v1/tasks') && init?.method === 'POST') {
          const clone = resp.clone();
          const body = (await clone.json()) as { id?: string };
          if (body.id) {
            createdTaskIdsFromResponses.push(body.id);
          }
          if (dropFirstCreateResponse) {
            // Live server already committed 201 Created, but radio dropped before client read it!
            dropFirstCreateResponse = false;
            assert.equal(resp.status, 201);
            throw new TypeError('socket hang up after server commit');
          }
        }
        return resp;
      };

      const engine = createPendingChangesEngine({
        instanceUrl: server.baseUrl,
        durableStore: storage.durable,
        cacheStore: storage.cache,
        registry,
        authSession,
        reachability,
        clock,
        fetchImpl: interceptFetch,
        backoff: { initialDelayMs: 2_000, maxDelayMs: 10_000 },
        onTerminalAuthRejection: (event) => {
          wipeEvents.push(event);
        },
      });

      try {
        await engine.start();

        // Part A: Dropped response after server 201 -> retry sends EXACT same Idempotency-Key -> zero duplicates!
        const queuedCreate = await engine.enqueue({
          id: 'chg_idem_create',
          itemKey: 'task:local_idem_1',
          entityType: 'task',
          entityId: 'local_idem_1',
          action: 'test.task.create',
          payload: { title: 'Idempotent once only' },
        });

        const afterDrop = await engine.flush();
        assert.equal(afterDrop.counts.waitingRetry, 1);
        assert.equal(reachability.getState().status, 'reconnecting');

        advanceBy(2_000);
        const afterReplay = await engine.flush();
        assert.equal(afterReplay.counts.total, 0);
        assert.equal(reachability.getState().status, 'online');

        // Both attempts sent the exact same persisted Idempotency-Key and received the exact same task ID.
        assert.deepEqual(sentIdempotencyKeys, [
          queuedCreate.idempotencyKey,
          queuedCreate.idempotencyKey,
        ]);
        assert.equal(createdTaskIdsFromResponses.length, 2);
        assert.equal(createdTaskIdsFromResponses[0], createdTaskIdsFromResponses[1]);

        const listed = requireData(await session.apiClient.GET('/api/v1/tasks'));
        const matches = (listed.items ?? []).filter(
          (item) => item.title === 'Idempotent once only',
        );
        assert.equal(matches.length, 1);

        // Part B: Backdate server access token expiry -> real 401 -> real OAuth refresh -> succeeds without wipe!
        const serverDb = new DatabaseSync(path.join(server.dataDir, 'outpost.db'));
        try {
          serverDb
            .prepare(
              "UPDATE oauth_tokens SET expires_at = '2000-01-01T00:00:00.000000Z' WHERE kind = 'access'",
            )
            .run();
        } finally {
          serverDb.close();
        }

        const taskToComplete = matches[0]!;
        const queuedComplete = await engine.enqueue({
          id: 'chg_after_401',
          itemKey: `task:${taskToComplete.id}`,
          entityType: 'task',
          entityId: taskToComplete.id,
          action: 'test.task.complete',
          payload: { taskId: taskToComplete.id },
          ifMatch: taskToComplete.etag,
        });

        const after401 = await engine.flush();
        assert.equal(after401.counts.total, 0);
        assert.deepEqual(wipeEvents, []);

        // Both the 401 attempt and the post-refresh retry sent the exact same Idempotency-Key
        // with two distinct Bearer access tokens.
        assert.equal(completeAttempts.length, 2);
        assert.equal(completeAttempts[0]?.idempotencyKey, queuedComplete.idempotencyKey);
        assert.equal(completeAttempts[1]?.idempotencyKey, queuedComplete.idempotencyKey);
        assert.notEqual(completeAttempts[0]?.authHeader, completeAttempts[1]?.authHeader);

        // Verify completion succeeded using fresh access token from real refresh.
        const freshToken = await authSession.getAccessToken();
        assert.ok(freshToken && freshToken !== session.accessToken);
        const refreshedClient = server.createApiClient(freshToken);
        const completedTask = requireData(
          await refreshedClient.GET('/api/v1/tasks/{id}', {
            params: { path: { id: taskToComplete.id } },
          }),
        );
        assert.ok(completedTask.completed_at, 'Expected task completion after 401 refresh replay');
      } finally {
        await engine.stop();
        reachability.dispose();
        await storage.close();
      }
    } finally {
      await server.stop();
      await device.cleanup();
    }
  });
});
