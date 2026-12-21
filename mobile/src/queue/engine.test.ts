import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type {
  AuthSessionState,
  RefreshTokenResult,
  TerminalWipeEvent,
} from '../core/contracts';
import {
  CacheProjectionError,
  openMobileStorage,
  type StorageRootPaths,
} from '../storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../storage/node-sqlite-adapter';
import {
  createInstanceReachabilityTracker,
  type AppTooOldDetails,
  type SyncAuthSession,
  type SyncClock,
  type SyncTimerHandle,
} from '../sync';
import { createPendingChangesEngine } from './engine';
import {
  classifyHttpReplayResponse,
  createPendingChangesRegistry,
  registerTestOnlyAction,
  UnregisteredPendingActionError,
} from './registry';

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

  return {
    clock,
    advanceBy,
    pendingTimerCount: () => timers.size,
  };
}

function createFakeAuthSession(options?: {
  readonly initialToken?: string;
  readonly onRefresh?: () => Promise<RefreshTokenResult>;
}): SyncAuthSession & { setToken(token: string | null): void } {
  let token: string | null = options?.initialToken ?? 'token-v1';
  const state: AuthSessionState = {
    status: 'signed_in',
    instanceUrl: 'https://outpost.example.test',
    familyId: 'fam_queue_test',
    userId: 'usr_maya',
    protocolStatus: 'compatible',
    capabilities: [],
  };

  return {
    get state() {
      return state;
    },
    getAccessToken: async () => token,
    refreshSession: async () => {
      if (options?.onRefresh) {
        const res = await options.onRefresh();
        if (res.status === 'ok') {
          token = res.accessToken;
        }
        return res;
      }
      token = 'token-v2';
      return {
        status: 'ok',
        accessToken: token,
        accessExpiresAt: '2026-12-19T01:00:00.000Z',
      };
    },
    signOut: async () => {
      token = null;
    },
    setToken(next: string | null) {
      token = next;
    },
  };
}

describe('PendingChangesEngine', () => {
  let tempDir: string;
  let roots: StorageRootPaths;
  const driver = createNodeSqliteDriver();
  const filesystem = createNodeStorageFilesystem();
  const scope = { instanceUrl: 'https://outpost.example.test', userId: 'usr_maya' };

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-queue-'));
    roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('rejects enqueueing unregistered actions without writing to durable or cache DBs', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();
    const engine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createFakeAuthSession(),
    });

    try {
      await expect(
        engine.enqueue({
          itemKey: 'note:itm_1',
          entityType: 'note',
          entityId: 'itm_1',
          action: 'note.update',
          payload: { title: 'Blocked in Wave 0' },
        }),
      ).rejects.toThrow(UnregisteredPendingActionError);

      expect(await storage.durable.countPendingChanges()).toBe(0);
    } finally {
      await engine.stop();
      await storage.close();
    }
  });

  it('commits durable.db strictly before cache.db and recovers cleanly after a crash between them', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();
    const events: string[] = [];
    const replayedPayloads: unknown[] = [];

    registerTestOnlyAction<{ title: string }>(registry, {
      action: 'test.note.save',
      description: 'Saves note title',
      lateReplayPolicy: 'Last write wins when If-Match matches',
      conflictPolicy: 'Keep local text on 412',
      applyOptimisticCache: async (cache, record) => {
        events.push(`cache:${record.id}`);
        await cache.setValue(`optimistic:${record.entityId}`, record.payload.title);
      },
      execute: async (ctx) => {
        replayedPayloads.push(ctx.record.payload);
        return { kind: 'succeeded' };
      },
    });

    const engine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createFakeAuthSession(),
    });

    try {
      // Simulate crash strictly after durable commit and before optimistic cache projection.
      let caught: unknown;
      try {
        await engine.enqueue({
          id: 'chg_crash_midwrite',
          itemKey: 'note:itm_crash',
          entityType: 'note',
          entityId: 'itm_crash',
          action: 'test.note.save',
          payload: { title: 'Typed on train' },
          onAfterDurableCommit: (record) => {
            events.push(`durable:${record.id}`);
            throw new Error('simulated process kill');
          },
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(CacheProjectionError);
      expect(events).toEqual(['durable:chg_crash_midwrite']);
      expect(await storage.cache.getValue('optimistic:itm_crash')).toBeNull();
    } finally {
      await engine.stop();
      await storage.close();
    }

    // Reopen storage from disk and start a fresh engine -> durable row replays cleanly!
    const reopened = await openMobileStorage({ roots, scope, driver, filesystem });
    const recoveredEngine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: reopened.durable,
      cacheStore: reopened.cache,
      registry,
      authSession: createFakeAuthSession(),
    });
    try {
      await recoveredEngine.start();
      const snapshot = await recoveredEngine.flush();
      expect(replayedPayloads).toEqual([{ title: 'Typed on train' }]);
      expect(snapshot.counts.total).toBe(0);
      expect(await reopened.durable.countPendingChanges()).toBe(0);
    } finally {
      await recoveredEngine.stop();
      await reopened.close();
    }
  });

  it('enforces strict FIFO ordering per itemKey while draining other itemKeys without blocking', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();
    const executionOrder: string[] = [];

    let releaseA1!: () => void;
    const a1Started = new Promise<void>((resolve) => {
      registerTestOnlyAction<{ step: string }>(registry, {
        action: 'test.step',
        description: 'Records ordered execution steps',
        lateReplayPolicy: 'Idempotent replay',
        conflictPolicy: 'Block only this item',
        execute: async (ctx) => {
          executionOrder.push(`start:${ctx.record.payload.step}`);
          if (ctx.record.payload.step === 'A1') {
            resolve();
            await new Promise<void>((done) => {
              releaseA1 = done;
            });
          }
          executionOrder.push(`done:${ctx.record.payload.step}`);
          return { kind: 'succeeded' };
        },
      });
    });

    const engine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createFakeAuthSession(),
      maxConcurrency: 4,
    });

    try {
      await engine.enqueue({
        itemKey: 'item:A',
        entityType: 'task',
        entityId: 'A',
        action: 'test.step',
        payload: { step: 'A1' },
      });
      await engine.enqueue({
        itemKey: 'item:A',
        entityType: 'task',
        entityId: 'A',
        action: 'test.step',
        payload: { step: 'A2' },
      });
      await engine.enqueue({
        itemKey: 'item:B',
        entityType: 'task',
        entityId: 'B',
        action: 'test.step',
        payload: { step: 'B1' },
      });

      const startPromise = engine.start();
      await a1Started;

      // Wait for B1 to finish while A1 is still in flight (A2 must NOT start yet!).
      await new Promise<void>((resolve) => {
        const unsub = engine.subscribe((snap) => {
          if (!snap.items.some((i) => i.itemKey === 'item:B')) {
            unsub();
            resolve();
          }
        });
        if (!engine.getSnapshot().items.some((i) => i.itemKey === 'item:B')) {
          resolve();
        }
      });

      expect(executionOrder).toContain('start:A1');
      expect(executionOrder).toContain('done:B1');
      expect(executionOrder).not.toContain('start:A2');

      releaseA1();
      await startPromise;
      const finalSnap = await engine.flush();
      expect(finalSnap.counts.total).toBe(0);

      // Verify strict FIFO for item A: done:A1 strictly precedes start:A2.
      expect(executionOrder.indexOf('done:A1')).toBeLessThan(executionOrder.indexOf('start:A2'));
    } finally {
      await engine.stop();
      await storage.close();
    }
  });

  it('never lets a conflicting, failed, or backoff-waiting item block another itemKey', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();
    const { clock } = createManualClock();
    const completedIds: string[] = [];

    registerTestOnlyAction<{ outcome: 'conflict' | 'failed' | 'retryable' | 'ok' }>(registry, {
      action: 'test.outcome',
      description: 'Simulates conflict, failed, retryable, and ok outcomes',
      lateReplayPolicy: 'Idempotent replay',
      conflictPolicy: 'Block only the failing item key',
      execute: async (ctx) => {
        switch (ctx.record.payload.outcome) {
          case 'conflict':
            return {
              kind: 'conflict',
              statusCode: 412,
              code: 'version_conflict',
              message: 'Stale ETag',
              currentEtag: '"v9"',
            };
          case 'failed':
            return {
              kind: 'permanent_failed',
              statusCode: 422,
              code: 'validation_failed',
              message: 'Invalid payload',
            };
          case 'retryable':
            return {
              kind: 'retryable',
              statusCode: 503,
              code: 'service_unavailable',
              message: 'Temporarily unavailable',
            };
          case 'ok':
            completedIds.push(ctx.record.id);
            return { kind: 'succeeded' };
        }
      },
    });

    const engine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createFakeAuthSession(),
      clock,
    });

    try {
      // Queue conflict on A (with A2 behind it), failed on C, retryable on D, and ok on B.
      await engine.enqueue({
        id: 'chg_a1',
        itemKey: 'item:A',
        entityType: 'task',
        entityId: 'A',
        action: 'test.outcome',
        payload: { outcome: 'conflict' },
      });
      await engine.enqueue({
        id: 'chg_a2',
        itemKey: 'item:A',
        entityType: 'task',
        entityId: 'A',
        action: 'test.outcome',
        payload: { outcome: 'ok' },
      });
      await engine.enqueue({
        id: 'chg_c1',
        itemKey: 'item:C',
        entityType: 'task',
        entityId: 'C',
        action: 'test.outcome',
        payload: { outcome: 'failed' },
      });
      await engine.enqueue({
        id: 'chg_d1',
        itemKey: 'item:D',
        entityType: 'task',
        entityId: 'D',
        action: 'test.outcome',
        payload: { outcome: 'retryable' },
      });
      await engine.enqueue({
        id: 'chg_b1',
        itemKey: 'item:B',
        entityType: 'task',
        entityId: 'B',
        action: 'test.outcome',
        payload: { outcome: 'ok' },
      });

      await engine.start();
      const snap = await engine.flush();

      // B1 completed immediately despite A1 (conflict), C1 (failed), and D1 (waiting backoff).
      expect(completedIds).toEqual(['chg_b1']);
      expect(snap.counts).toMatchObject({
        total: 4,
        conflict: 1,
        failed: 1,
        waitingRetry: 1,
        stuck: 2,
      });

      // A2 stayed strictly pending behind stuck A1 (no FIFO leapfrogging!).
      const byId = new Map(snap.items.map((item) => [item.id, item]));
      expect(byId.get('chg_a1')?.status).toBe('conflict');
      expect(byId.get('chg_a2')?.status).toBe('pending');
      expect(byId.get('chg_c1')?.status).toBe('failed');
      expect(byId.get('chg_d1')?.status).toBe('pending');
      expect(byId.get('chg_d1')?.nextRetryAt).not.toBeNull();

      // Discarding stuck A1 unblocks A2 immediately!
      const discarded = await engine.discardItem('chg_a1');
      expect(discarded).toBe(true);
      const afterDiscard = await engine.flush();
      expect(completedIds).toEqual(['chg_b1', 'chg_a2']);
      expect(afterDiscard.items.some((i) => i.itemKey === 'item:A')).toBe(false);
    } finally {
      await engine.stop();
      await storage.close();
    }
  });

  it('persists a stable Idempotency-Key across retries and in-flight crash recovery and attaches If-Match', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();
    const { clock, advanceBy } = createManualClock();
    const observedHeaders: { idempotencyKey: string | null; ifMatch: string | null }[] = [];
    let attempt = 0;

    registerTestOnlyAction<{ done: boolean }>(registry, {
      action: 'test.task.complete',
      description: 'Completes task with Idempotency-Key and If-Match',
      lateReplayPolicy: 'Server deduplicates via Idempotency-Key',
      conflictPolicy: '412 marks conflict',
      execute: async (ctx) => {
        attempt += 1;
        const headers = ctx.buildHeaders();
        observedHeaders.push({
          idempotencyKey: headers.get('Idempotency-Key'),
          ifMatch: headers.get('If-Match'),
        });
        if (attempt === 1) {
          return {
            kind: 'retryable',
            statusCode: 503,
            message: 'Temporary outage',
          };
        }
        return { kind: 'succeeded' };
      },
    });

    const engine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createFakeAuthSession(),
      clock,
      backoff: { initialDelayMs: 1_000, maxDelayMs: 10_000 },
    });

    try {
      const record = await engine.enqueue({
        id: 'chg_idem_1',
        itemKey: 'task:tsk_42',
        entityType: 'task',
        entityId: 'tsk_42',
        action: 'test.task.complete',
        payload: { done: true },
        ifMatch: '"etag-v1"',
      });
      expect(record.idempotencyKey).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );

      await engine.start();
      const afterFirst = await engine.flush();
      expect(afterFirst.counts.waitingRetry).toBe(1);
      expect(observedHeaders).toHaveLength(1);
      expect(observedHeaders[0]).toEqual({
        idempotencyKey: record.idempotencyKey,
        ifMatch: '"etag-v1"',
      });

      // Advance fake clock past backoff -> retries with the EXACT SAME Idempotency-Key!
      advanceBy(1_000);
      const afterSecond = await engine.flush();
      expect(afterSecond.counts.total).toBe(0);
      expect(observedHeaders).toHaveLength(2);
      expect(observedHeaders[1]).toEqual({
        idempotencyKey: record.idempotencyKey,
        ifMatch: '"etag-v1"',
      });
    } finally {
      await engine.stop();
    }

    // Also verify startup crash recovery of a row stuck in `in_flight` preserves its exact Idempotency-Key.
    const crashedRow = await storage.durable.enqueuePendingChange({
      id: 'chg_crashed_inflight',
      itemKey: 'task:tsk_99',
      entityType: 'task',
      entityId: 'tsk_99',
      action: 'test.task.complete',
      payload: { done: true },
      idempotencyKey: '11111111-2222-4333-8444-555555555555',
      ifMatch: '"etag-v7"',
      status: 'in_flight',
    });
    expect(crashedRow.status).toBe('in_flight');

    const recoveredEngine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createFakeAuthSession(),
      clock,
    });
    try {
      await recoveredEngine.start();
      const snap = await recoveredEngine.flush();
      expect(snap.counts.total).toBe(0);
      expect(observedHeaders[2]).toEqual({
        idempotencyKey: '11111111-2222-4333-8444-555555555555',
        ifMatch: '"etag-v7"',
      });
    } finally {
      await recoveredEngine.stop();
      await storage.close();
    }
  });

  it('refreshes on 401 without wiping, pauses without dropping on 426 app_too_old, updates reachability on network errors, and delegates terminal revocation', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();
    const { clock } = createManualClock();
    const reachability = createInstanceReachabilityTracker({ clock, offlineDebounceMs: 1_000 });

    const seenAuthHeaders: string[] = [];
    const seenIdemKeys: string[] = [];
    let mode: '401_then_ok' | 'network_error' | '426' | 'revoked' = '401_then_ok';
    let calls = 0;

    const fakeFetch: typeof fetch = async (_input, init) => {
      calls += 1;
      const headers = new Headers(init?.headers);
      seenAuthHeaders.push(headers.get('Authorization') ?? '');
      seenIdemKeys.push(headers.get('Idempotency-Key') ?? '');

      if (mode === '401_then_ok') {
        if (calls === 1) {
          return new Response(JSON.stringify({ code: 'unauthenticated', detail: 'Expired' }), {
            status: 401,
            headers: { 'Content-Type': 'application/problem+json' },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (mode === 'network_error') {
        throw new TypeError('connect ECONNREFUSED');
      }
      if (mode === '426') {
        return new Response(
          JSON.stringify({
            code: 'app_too_old',
            min_mobile_protocol_revision: 4,
          }),
          { status: 426, headers: { 'Content-Type': 'application/problem+json' } },
        );
      }
      return new Response(JSON.stringify({ code: 'auth.revoked', detail: 'Revoked' }), {
        status: 401,
        headers: { 'Content-Type': 'application/problem+json' },
      });
    };

    registerTestOnlyAction<{ v: number }>(registry, {
      action: 'test.http',
      description: 'Calls test endpoint',
      lateReplayPolicy: 'Idempotent replay',
      conflictPolicy: 'Surface conflict',
      execute: async (ctx) => {
        const resp = await ctx.sendRequest('/api/v1/test', {
          method: 'POST',
          jsonBody: ctx.record.payload,
        });
        return classifyHttpReplayResponse(resp, { nowMs: clock.now() });
      },
    });

    const appTooOldEvents: AppTooOldDetails[] = [];
    const wipeEvents: TerminalWipeEvent[] = [];
    const authSession = createFakeAuthSession({ initialToken: 'tok-expired' });

    const engine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession,
      reachability,
      clock,
      fetchImpl: fakeFetch,
      onAppTooOld: (details) => appTooOldEvents.push(details),
      onTerminalAuthRejection: (event) => {
        wipeEvents.push(event);
      },
    });

    try {
      await engine.start();

      // 1. 401 refreshes token and retries immediately with the exact same Idempotency-Key.
      await engine.enqueue({
        id: 'chg_401',
        itemKey: 'item:401',
        entityType: 'task',
        entityId: '401',
        action: 'test.http',
        payload: { v: 1 },
      });
      const after401 = await engine.flush();
      expect(after401.counts.total).toBe(0);
      expect(seenAuthHeaders).toEqual(['Bearer tok-expired', 'Bearer token-v2']);
      expect(seenIdemKeys[0]).toBe(seenIdemKeys[1]);
      expect(wipeEvents).toEqual([]);
      expect(reachability.getState().status).toBe('online');

      // 2. Network error marks retryable and notifies InstanceReachabilityTracker.
      mode = 'network_error';
      await engine.enqueue({
        id: 'chg_net',
        itemKey: 'item:net',
        entityType: 'task',
        entityId: 'net',
        action: 'test.http',
        payload: { v: 2 },
      });
      const afterNet = await engine.flush();
      expect(afterNet.counts.waitingRetry).toBe(1);
      expect(reachability.getState().status).toBe('reconnecting');

      // 3. When reachability recovers to online, backoff-waiting item retries automatically;
      //    426 app_too_old pauses the queue WITHOUT wiping or dropping queued changes!
      mode = '426';
      reachability.recordSuccess(clock.nowIso());
      const after426 = await engine.flush();
      expect(after426.engineState).toBe('paused_app_too_old');
      expect(after426.counts.total).toBe(1);
      expect(after426.items[0]?.id).toBe('chg_net');
      expect(after426.items[0]?.status).toBe('pending');
      expect(appTooOldEvents).toEqual([
        { minMobileProtocolRevision: 4 },
      ]);
      expect(wipeEvents).toEqual([]);
    } finally {
      await engine.stop();
    }

    // 4. Fresh engine hitting auth.revoked halts with `revoked` and delegates terminal wipe.
    mode = 'revoked';
    const engine2 = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession,
      reachability,
      clock,
      fetchImpl: fakeFetch,
      onTerminalAuthRejection: (event) => {
        wipeEvents.push(event);
      },
    });
    try {
      await engine2.start();
      const afterRevoked = await engine2.flush();
      expect(afterRevoked.engineState).toBe('revoked');
      expect(wipeEvents).toHaveLength(1);
      expect(wipeEvents[0]).toMatchObject({
        reason: 'auth_revoked',
        instanceUrl: scope.instanceUrl,
        familyId: 'fam_queue_test',
      });
    } finally {
      await engine2.stop();
      reachability.dispose();
      await storage.close();
    }
  });

  it('supports manual retryItem with If-Match override to resolve a 412 conflict', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();
    let serverEtag = '"v2"';

    registerTestOnlyAction<{ title: string }>(registry, {
      action: 'test.patch',
      description: 'Patches title with If-Match',
      lateReplayPolicy: 'Overwrites when ETag matches',
      conflictPolicy: '412 conflict allows retry with latest ETag',
      execute: async (ctx) => {
        if (ctx.record.ifMatch !== serverEtag) {
          return {
            kind: 'conflict',
            statusCode: 412,
            code: 'version_conflict',
            message: 'ETag mismatch',
            currentEtag: serverEtag,
          };
        }
        return { kind: 'succeeded', etag: '"v3"' };
      },
    });

    const engine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createFakeAuthSession(),
    });

    try {
      await engine.start();
      const queued = await engine.enqueue({
        itemKey: 'task:tsk_1',
        entityType: 'task',
        entityId: 'tsk_1',
        action: 'test.patch',
        payload: { title: 'Updated' },
        ifMatch: '"v1"',
      });
      const conflicted = await engine.flush();
      expect(conflicted.items[0]?.status).toBe('conflict');

      await engine.retryItem(queued.id, { ifMatch: '"v2"' });
      const resolved = await engine.flush();
      expect(resolved.counts.total).toBe(0);
    } finally {
      await engine.stop();
      await storage.close();
    }
  });

  it('applies exponential backoff with fake clock, honors Retry-After, and marks failed after maxRetryAttempts', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();
    const { clock, advanceBy } = createManualClock();
    const attemptTimes: number[] = [];

    registerTestOnlyAction<{ mode: 'exp' | 'retry_after' }>(registry, {
      action: 'test.backoff',
      description: 'Tests retry backoff timing',
      lateReplayPolicy: 'Idempotent replay',
      conflictPolicy: 'Marks failed after maxRetryAttempts',
      maxRetryAttempts: 3,
      execute: async (ctx) => {
        attemptTimes.push(clock.now());
        if (ctx.record.payload.mode === 'retry_after' && attemptTimes.length === 1) {
          return {
            kind: 'retryable',
            statusCode: 429,
            code: 'rate_limited',
            message: 'Rate limited',
            retryAfterMs: 5_000,
          };
        }
        return {
          kind: 'retryable',
          statusCode: 503,
          code: 'service_unavailable',
          message: 'Server busy',
        };
      },
    });

    const engine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createFakeAuthSession(),
      clock,
      backoff: { initialDelayMs: 1_000, maxDelayMs: 4_000 },
    });

    try {
      await engine.start();
      const base = clock.now();
      await engine.enqueue({
        id: 'chg_backoff',
        itemKey: 'item:backoff',
        entityType: 'task',
        entityId: 'b',
        action: 'test.backoff',
        payload: { mode: 'retry_after' },
      });

      // Attempt 1 fails with Retry-After: 5000ms.
      const s1 = await engine.flush();
      expect(s1.counts.waitingRetry).toBe(1);
      expect(s1.items[0]?.attemptCount).toBe(1);
      expect(s1.nextRetryAt).toBe(new Date(base + 5_000).toISOString());

      // Advancing 4999ms does NOT retry yet.
      advanceBy(4_999);
      await engine.flush();
      expect(attemptTimes).toHaveLength(1);

      // Advancing 1ms triggers attempt 2 -> exponential backoff = 2000ms (attempt 2).
      advanceBy(1);
      const s2 = await engine.flush();
      expect(attemptTimes).toHaveLength(2);
      expect(s2.items[0]?.attemptCount).toBe(2);
      expect(s2.nextRetryAt).toBe(new Date(base + 5_000 + 2_000).toISOString());

      // Advancing 2000ms triggers attempt 3 -> hits maxRetryAttempts (3) -> status = 'failed'.
      advanceBy(2_000);
      const s3 = await engine.flush();
      expect(attemptTimes).toHaveLength(3);
      expect(s3.items[0]?.status).toBe('failed');
      expect(s3.items[0]?.lastErrorCode).toBe('service_unavailable');
    } finally {
      await engine.stop();
      await storage.close();
    }
  });

  it('discards an in-flight item cleanly, runs onDiscardCache, and immediately unblocks the next FIFO item', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();
    const discardedCacheKeys: string[] = [];
    const completedSteps: string[] = [];

    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });

    registerTestOnlyAction<{ step: string }>(registry, {
      action: 'test.inflight_discard',
      description: 'Allows aborting while in flight',
      lateReplayPolicy: 'Idempotent replay',
      conflictPolicy: 'Discard unblocks next FIFO item',
      onDiscardCache: async (cache, record) => {
        discardedCacheKeys.push(record.id);
        await cache.deleteValue(`opt:${record.id}`);
      },
      execute: async (ctx) => {
        if (ctx.record.payload.step === 'first') {
          markFirstStarted();
          return new Promise((_, reject) => {
            ctx.signal.addEventListener('abort', () => {
              const err = new Error('Aborted');
              err.name = 'AbortError';
              reject(err);
            });
          });
        }
        completedSteps.push(ctx.record.payload.step);
        return { kind: 'succeeded' };
      },
    });

    const engine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createFakeAuthSession(),
    });

    try {
      await engine.start();
      const first = await engine.enqueue({
        id: 'chg_first',
        itemKey: 'item:same',
        entityType: 'task',
        entityId: 'same',
        action: 'test.inflight_discard',
        payload: { step: 'first' },
      });
      await engine.enqueue({
        id: 'chg_second',
        itemKey: 'item:same',
        entityType: 'task',
        entityId: 'same',
        action: 'test.inflight_discard',
        payload: { step: 'second' },
      });

      await firstStarted;
      expect(await engine.discardItem(first.id)).toBe(true);
      const finalSnap = await engine.flush();

      expect(discardedCacheKeys).toEqual(['chg_first']);
      expect(completedSteps).toEqual(['second']);
      expect(finalSnap.counts.total).toBe(0);
    } finally {
      await engine.stop();
      await storage.close();
    }
  });

  it('pauses on app_too_old returned during 401 token refresh without dropping queued items', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();
    const appTooOldEvents: AppTooOldDetails[] = [];
    const wipeEvents: TerminalWipeEvent[] = [];

    registerTestOnlyAction<{ x: number }>(registry, {
      action: 'test.refresh_426',
      description: 'Triggers 401 followed by refresh app_too_old',
      lateReplayPolicy: 'Preserved until app update',
      conflictPolicy: 'Never wiped on app_too_old',
      execute: async () => ({ kind: 'unauthorized', statusCode: 401 }),
    });

    const authSession = createFakeAuthSession({
      onRefresh: async () => ({
        status: 'app_too_old',
        minMobileProtocolRevision: 5,
        serverVersion: '2.1.0',
      }),
    });

    const engine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession,
      onAppTooOld: (details) => appTooOldEvents.push(details),
      onTerminalAuthRejection: (event) => {
        wipeEvents.push(event);
      },
    });

    try {
      await engine.start();
      await engine.enqueue({
        id: 'chg_preserve_on_refresh_426',
        itemKey: 'item:keep',
        entityType: 'note',
        entityId: 'keep',
        action: 'test.refresh_426',
        payload: { x: 1 },
      });
      const snap = await engine.flush();

      expect(snap.engineState).toBe('paused_app_too_old');
      expect(snap.counts.total).toBe(1);
      expect(snap.items[0]?.status).toBe('pending');
      expect(appTooOldEvents).toEqual([
        { minMobileProtocolRevision: 5, serverVersion: '2.1.0' },
      ]);
      expect(wipeEvents).toEqual([]);
    } finally {
      await engine.stop();
      await storage.close();
    }
  });

  it('resets all stuck and waiting items via retryAll() and drains them cleanly', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();
    const { clock } = createManualClock();
    let shouldSucceed = false;

    registerTestOnlyAction<{ kind: 'conflict' | 'failed' | 'retryable' }>(registry, {
      action: 'test.retry_all',
      description: 'Tests retryAll across stuck and waiting statuses',
      lateReplayPolicy: 'Idempotent replay',
      conflictPolicy: 'Retryable via retryAll',
      execute: async (ctx) => {
        if (shouldSucceed) {
          return { kind: 'succeeded' };
        }
        if (ctx.record.payload.kind === 'conflict') {
          return { kind: 'conflict', statusCode: 412, code: 'version_conflict', message: 'Conflict' };
        }
        if (ctx.record.payload.kind === 'failed') {
          return { kind: 'permanent_failed', statusCode: 400, code: 'bad_request', message: 'Bad' };
        }
        return { kind: 'retryable', statusCode: 503, message: 'Busy' };
      },
    });

    const engine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createFakeAuthSession(),
      clock,
    });

    try {
      await engine.start();
      await engine.enqueue({
        itemKey: 'item:1',
        entityType: 'task',
        entityId: '1',
        action: 'test.retry_all',
        payload: { kind: 'conflict' },
      });
      await engine.enqueue({
        itemKey: 'item:2',
        entityType: 'task',
        entityId: '2',
        action: 'test.retry_all',
        payload: { kind: 'failed' },
      });
      await engine.enqueue({
        itemKey: 'item:3',
        entityType: 'task',
        entityId: '3',
        action: 'test.retry_all',
        payload: { kind: 'retryable' },
      });

      const stuck = await engine.flush();
      expect(stuck.counts).toMatchObject({ total: 3, conflict: 1, failed: 1, waitingRetry: 1 });

      shouldSucceed = true;
      // Default retryAll() resets failed + backoff-waiting items, leaving conflicts for explicit resolution.
      const resetDefault = await engine.retryAll();
      expect(resetDefault).toBe(2);

      const afterDefault = await engine.flush();
      expect(afterDefault.counts).toMatchObject({ total: 1, conflict: 1 });

      // Opt-in includeConflicts resets remaining conflicts too.
      const resetConflicts = await engine.retryAll({ includeConflicts: true });
      expect(resetConflicts).toBe(1);

      const drained = await engine.flush();
      expect(drained.counts.total).toBe(0);
    } finally {
      await engine.stop();
      await storage.close();
    }
  });

  it('stops cleanly without spinning when signed out, avoids false offline on missing token, and marks reconnecting on refresh network error', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();
    const { clock } = createManualClock();
    const reachability = createInstanceReachabilityTracker({ clock, offlineDebounceMs: 1_000 });
    reachability.recordSuccess(clock.nowIso());

    let executeCalls = 0;
    registerTestOnlyAction<{ mode: '401' | 'ok' }>(registry, {
      action: 'test.auth_edge',
      description: 'Exercises missing token, refresh transient error, and signed_out',
      lateReplayPolicy: 'Idempotent replay',
      conflictPolicy: 'Surface error',
      execute: async (ctx) => {
        executeCalls += 1;
        if (ctx.record.payload.mode === '401') {
          return { kind: 'unauthorized', statusCode: 401 };
        }
        return { kind: 'succeeded' };
      },
    });

    // 1. Missing token while signed_in (e.g. device locked before first unlock):
    //    schedules backoff WITHOUT marking InstanceReachabilityTracker offline/reconnecting.
    const lockedAuth = createFakeAuthSession({ initialToken: '' });
    lockedAuth.setToken(null);
    const lockedEngine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: lockedAuth,
      reachability,
      clock,
    });
    try {
      await lockedEngine.start();
      await lockedEngine.enqueue({
        id: 'chg_locked',
        itemKey: 'item:locked',
        entityType: 'task',
        entityId: 'locked',
        action: 'test.auth_edge',
        payload: { mode: 'ok' },
      });
      const snap = await lockedEngine.flush();
      expect(snap.counts.waitingRetry).toBe(1);
      expect(reachability.getState().status).toBe('online');
      expect(executeCalls).toBe(0);
    } finally {
      await lockedEngine.stop();
    }

    // 2. Refresh failing with a transient network error marks reachability reconnecting (NOT online).
    const failingRefreshAuth = createFakeAuthSession({
      initialToken: 'tok-expired',
      onRefresh: async () => ({
        status: 'transient_error',
        error: new TypeError('connect ECONNREFUSED'),
      }),
    });
    const refreshEngine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: failingRefreshAuth,
      reachability,
      clock,
    });
    try {
      await storage.durable.removePendingChange('chg_locked');
      await refreshEngine.start();
      await refreshEngine.enqueue({
        id: 'chg_refresh_net',
        itemKey: 'item:refresh_net',
        entityType: 'task',
        entityId: 'refresh_net',
        action: 'test.auth_edge',
        payload: { mode: '401' },
      });
      const snap = await refreshEngine.flush();
      expect(snap.counts.waitingRetry).toBe(1);
      expect(reachability.getState().status).toBe('reconnecting');
    } finally {
      await refreshEngine.stop();
    }

    // 3. Signed out auth state halts draining immediately (zero spin loop) and flush() settles.
    const signedOutAuth: SyncAuthSession = {
      state: { status: 'signed_out', reason: 'user_sign_out' },
      getAccessToken: async () => null,
      refreshSession: async () => ({ status: 'transient_error', error: new Error('signed out') }),
      signOut: async () => undefined,
    };
    const signedOutEngine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: signedOutAuth,
      clock,
    });
    try {
      await storage.durable.updatePendingChange('chg_refresh_net', {
        status: 'pending',
        nextRetryAt: null,
      });
      await signedOutEngine.start();
      const snap = await signedOutEngine.flush();
      expect(snap.engineState).toBe('stopped');
      expect(snap.items[0]?.status).toBe('pending');
    } finally {
      await signedOutEngine.stop();
      reachability.dispose();
      await storage.close();
    }
  });

  it('never sends a change discarded while getAccessToken() is awaiting, and still drains on CacheProjectionError when started', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();
    const sentIds: string[] = [];

    let releaseToken!: () => void;
    let markTokenRequested!: () => void;
    const tokenRequested = new Promise<void>((resolve) => {
      markTokenRequested = resolve;
    });
    const tokenGate = new Promise<void>((resolve) => {
      releaseToken = resolve;
    });
    let blockToken = true;

    const slowTokenAuth: SyncAuthSession = {
      state: {
        status: 'signed_in',
        instanceUrl: scope.instanceUrl,
        familyId: 'fam_slow',
        userId: 'usr_maya',
        protocolStatus: 'compatible',
        capabilities: [],
      },
      getAccessToken: async () => {
        if (blockToken) {
          blockToken = false;
          markTokenRequested();
          await tokenGate;
        }
        return 'tok-valid';
      },
      refreshSession: async () => ({
        status: 'ok',
        accessToken: 'tok-valid',
        accessExpiresAt: '2026-12-19T01:00:00.000Z',
      }),
      signOut: async () => undefined,
    };

    registerTestOnlyAction<{ failCache?: boolean }>(registry, {
      action: 'test.race_and_cache',
      description: 'Tests discard race during token read and CacheProjectionError draining',
      lateReplayPolicy: 'Idempotent replay',
      conflictPolicy: 'Surface error',
      applyOptimisticCache: async (_cache, record) => {
        if (record.payload.failCache) {
          throw new Error('cache disk full');
        }
      },
      execute: async (ctx) => {
        sentIds.push(ctx.record.id);
        return { kind: 'succeeded' };
      },
    });

    const engine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: slowTokenAuth,
    });

    try {
      await engine.start();

      // 1. Discard while getAccessToken() is awaiting -> rule.execute MUST NEVER be called.
      await engine.enqueue({
        id: 'chg_discard_race',
        itemKey: 'item:race',
        entityType: 'task',
        entityId: 'race',
        action: 'test.race_and_cache',
        payload: {},
      });
      await tokenRequested;
      const discardPromise = engine.discardItem('chg_discard_race');
      releaseToken();
      expect(await discardPromise).toBe(true);
      await engine.flush();
      expect(sentIds).toEqual([]);

      // 2. Optimistic cache projection throws on a started engine -> still throws CacheProjectionError,
      //    refreshes snapshot, and automatically drains the durably committed change!
      await expect(
        engine.enqueue({
          id: 'chg_cache_fail_drains',
          itemKey: 'item:cache_fail',
          entityType: 'task',
          entityId: 'cache_fail',
          action: 'test.race_and_cache',
          payload: { failCache: true },
        }),
      ).rejects.toThrow(CacheProjectionError);

      const afterDrain = await engine.flush();
      expect(sentIds).toEqual(['chg_cache_fail_drains']);
      expect(afterDrain.counts.total).toBe(0);
    } finally {
      await engine.stop();
      await storage.close();
    }
  });

  it('cancels a pending offline delete by mutation ID so reconnect and restart never send it', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();
    const { clock } = createManualClock();
    const sentDeletes: string[] = [];
    const restoredCacheIds: string[] = [];
    let isOnline = false;

    registerTestOnlyAction<{ noteId: string }>(registry, {
      action: 'test.note.delete',
      description: 'Deletes a note',
      lateReplayPolicy: 'Idempotent delete',
      conflictPolicy: 'Surface error',
      applyOptimisticCache: async (cache, record) => {
        await cache.setValue(`deleted:${record.payload.noteId}`, '1');
      },
      onDiscardCache: async (cache, record) => {
        restoredCacheIds.push(record.payload.noteId);
        await cache.deleteValue(`deleted:${record.payload.noteId}`);
      },
      execute: async (ctx) => {
        if (!isOnline) {
          return { kind: 'retryable', code: 'offline', message: 'Offline' };
        }
        sentDeletes.push(ctx.record.payload.noteId);
        return { kind: 'succeeded' };
      },
    });

    const engine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createFakeAuthSession(),
      clock,
    });

    try {
      // Enqueue before start (purely pending) AND after a failed offline attempt (waitingRetry).
      const pendingDelete = await engine.enqueue({
        id: 'chg_del_pending',
        itemKey: 'note:n1',
        entityType: 'note',
        entityId: 'n1',
        action: 'test.note.delete',
        payload: { noteId: 'n1' },
      });

      const cancelPending = await engine.cancelItem(pendingDelete.id);
      expect(cancelPending.status).toBe('cancelled');
      if (cancelPending.status === 'cancelled') {
        expect(cancelPending.record.id).toBe('chg_del_pending');
      }
      expect(await storage.cache.getValue('deleted:n1')).toBeNull();
      expect(await storage.durable.getPendingChangeById('chg_del_pending')).toBeNull();

      // Cancelling the same ID again (or an unknown ID) reports not_found with its id.
      expect(await engine.cancelItem('chg_del_pending')).toEqual({
        id: 'chg_del_pending',
        status: 'not_found',
      });
      expect(await engine.cancelItem('chg_unknown')).toEqual({
        id: 'chg_unknown',
        status: 'not_found',
      });

      // Enqueue a second delete while started & offline -> enters retry backoff.
      await engine.start();
      const retryingDelete = await engine.enqueue({
        id: 'chg_del_backoff',
        itemKey: 'note:n2',
        entityType: 'note',
        entityId: 'n2',
        action: 'test.note.delete',
        payload: { noteId: 'n2' },
      });
      const afterOfflineFlush = await engine.flush();
      expect(afterOfflineFlush.counts.waitingRetry).toBe(1);

      const cancelBackoff = await engine.cancelItem(retryingDelete.id);
      expect(cancelBackoff.status).toBe('cancelled');
      expect(restoredCacheIds).toEqual(['n1', 'n2']);
      expect(await storage.cache.getValue('deleted:n2')).toBeNull();

      // Reconnect and flush: neither cancelled delete is ever sent.
      isOnline = true;
      const afterReconnect = await engine.flush({ ignoreBackoff: true });
      expect(afterReconnect.counts.total).toBe(0);
      expect(sentDeletes).toEqual([]);
    } finally {
      await engine.stop();
      await storage.close();
    }

    // Reopen durable storage in a fresh engine after restart: still never sent.
    const reopened = await openMobileStorage({ roots, scope, driver, filesystem });
    const restartedEngine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: reopened.durable,
      cacheStore: reopened.cache,
      registry,
      authSession: createFakeAuthSession(),
    });
    try {
      await restartedEngine.start();
      await restartedEngine.flush();
      expect(sentDeletes).toEqual([]);
    } finally {
      await restartedEngine.stop();
      await reopened.close();
    }
  });

  it('distinguishes cancelled_in_flight from already_completed and supports bulk cancelItems', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();
    const discardedIds: string[] = [];
    const sentIds: string[] = [];

    let markInFlightStarted!: () => void;
    const inFlightStarted = new Promise<void>((resolve) => {
      markInFlightStarted = resolve;
    });

    let markRacingStarted!: () => void;
    let racingAborted = false;
    const racingStarted = new Promise<void>((resolve) => {
      markRacingStarted = resolve;
    });

    registerTestOnlyAction<{ mode: 'abortable' | 'instant_ok' | 'race_ok' }>(registry, {
      action: 'test.cancel_edge',
      description: 'Exercises in-flight abort vs already-completed cancel semantics',
      lateReplayPolicy: 'Idempotent delete',
      conflictPolicy: 'Surface error',
      onDiscardCache: async (_cache, record) => {
        discardedIds.push(record.id);
      },
      execute: async (ctx) => {
        if (ctx.record.payload.mode === 'abortable') {
          markInFlightStarted();
          return new Promise((_, reject) => {
            ctx.signal.addEventListener('abort', () => {
              const err = new Error('Aborted');
              err.name = 'AbortError';
              reject(err);
            });
          });
        }
        if (ctx.record.payload.mode === 'race_ok') {
          markRacingStarted();
          // Hold the server reply until abort ACTUALLY fires, then return succeeded
          // to exercise the post-abort server-committed branch in executeWorker.
          await new Promise<void>((resolve) => {
            if (ctx.signal.aborted) {
              racingAborted = true;
              resolve();
              return;
            }
            ctx.signal.addEventListener(
              'abort',
              () => {
                racingAborted = true;
                resolve();
              },
              { once: true },
            );
          });
          sentIds.push(ctx.record.id);
          return { kind: 'succeeded' };
        }
        sentIds.push(ctx.record.id);
        return { kind: 'succeeded' };
      },
    });

    const engine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession: createFakeAuthSession(),
    });

    try {
      await engine.start();

      // 1. In-flight abortable delete -> cancelled_in_flight, removed, never retried.
      const inFlightRec = await engine.enqueue({
        id: 'chg_inflight_del',
        itemKey: 'item:inflight',
        entityType: 'note',
        entityId: 'inflight',
        action: 'test.cancel_edge',
        payload: { mode: 'abortable' },
      });
      await inFlightStarted;
      const inFlightRes = await engine.cancelItem(inFlightRec.id);
      expect(inFlightRes.status).toBe('cancelled_in_flight');
      expect(discardedIds).toEqual(['chg_inflight_del']);
      expect(await storage.durable.getPendingChangeById(inFlightRec.id)).toBeNull();

      // 2. Already completed delete -> already_completed (so Undo falls back to server restore).
      const doneRec = await engine.enqueue({
        id: 'chg_done_del',
        itemKey: 'item:done',
        entityType: 'note',
        entityId: 'done',
        action: 'test.cancel_edge',
        payload: { mode: 'instant_ok' },
      });
      await engine.flush();
      expect(sentIds).toContain('chg_done_del');
      const afterDoneRes = await engine.cancelItem(doneRec.id);
      expect(afterDoneRes).toEqual({ id: 'chg_done_del', status: 'already_completed' });

      // 3. Post-abort success race: server reply arrives AFTER abort fires -> already_completed, NOT onDiscardCache.
      const raceRec = await engine.enqueue({
        id: 'chg_race_del',
        itemKey: 'item:race_ok',
        entityType: 'note',
        entityId: 'race_ok',
        action: 'test.cancel_edge',
        payload: { mode: 'race_ok' },
      });
      await racingStarted;
      const raceRes = await engine.cancelItem(raceRec.id);
      expect(racingAborted).toBe(true);
      expect(raceRes.id).toBe('chg_race_del');
      expect(raceRes.status).toBe('already_completed');
      expect(discardedIds).not.toContain('chg_race_del');
      expect(await storage.durable.getPendingChangeById(raceRec.id)).toBeNull();

      // 4. Bulk cancelItems() cancels multiple pending deletes, attaches id to every result,
      //    and isolates per-item errors so remaining items still cancel cleanly.
      await engine.stop();
      const b1 = await engine.enqueue({
        id: 'chg_bulk_1',
        itemKey: 'item:b1',
        entityType: 'note',
        entityId: 'b1',
        action: 'test.cancel_edge',
        payload: { mode: 'instant_ok' },
      });
      const b2 = await engine.enqueue({
        id: 'chg_bulk_2',
        itemKey: 'item:b2',
        entityType: 'note',
        entityId: 'b2',
        action: 'test.cancel_edge',
        payload: { mode: 'instant_ok' },
      });
      const b3 = await engine.enqueue({
        id: 'chg_bulk_3',
        itemKey: 'item:b3',
        entityType: 'note',
        entityId: 'b3',
        action: 'test.cancel_edge',
        payload: { mode: 'instant_ok' },
      });

      const removeSpy = jest
        .spyOn(storage.durable, 'removePendingChange')
        .mockImplementationOnce(async () => {
          throw new Error('simulated sqlite busy');
        });
      const bulkResults = await engine.cancelItems([
        b1.id,
        b2.id,
        b3.id,
        'chg_done_del',
        'chg_missing',
      ]);
      removeSpy.mockRestore();

      expect(bulkResults.map((r) => ({ id: r.id, status: r.status }))).toEqual([
        { id: 'chg_bulk_1', status: 'error' },
        { id: 'chg_bulk_2', status: 'cancelled' },
        { id: 'chg_bulk_3', status: 'cancelled' },
        { id: 'chg_done_del', status: 'already_completed' },
        { id: 'chg_missing', status: 'not_found' },
      ]);
      // Clean up the item whose remove threw before starting drain check.
      await engine.cancelItem(b1.id);

      await engine.start();
      await engine.flush();
      expect(sentIds).not.toContain('chg_bulk_2');
      expect(sentIds).not.toContain('chg_bulk_3');
    } finally {
      await engine.stop();
      await storage.close();
    }
  });

  it('reports clean cancelled (not cancelled_in_flight) when cancelling a worker parked in 401 token refresh', async () => {
    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    const registry = createPendingChangesRegistry();
    let executeAttempts = 0;

    let markRefreshEntered!: () => void;
    let releaseRefresh!: () => void;
    const refreshEntered = new Promise<void>((resolve) => {
      markRefreshEntered = resolve;
    });
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    const authSession = createFakeAuthSession({
      onRefresh: async () => {
        markRefreshEntered();
        await refreshGate;
        return {
          status: 'ok',
          accessToken: 'token-v2',
          accessExpiresAt: '2026-12-22T00:00:00.000Z',
        };
      },
    });

    registerTestOnlyAction<Record<string, never>>(registry, {
      action: 'test.401_cancel',
      description: 'Returns 401 on first attempt to park worker in refreshSession',
      lateReplayPolicy: 'Idempotent delete',
      conflictPolicy: 'Surface error',
      execute: async () => {
        executeAttempts += 1;
        if (executeAttempts === 1) {
          return { kind: 'unauthorized', statusCode: 401 };
        }
        return { kind: 'succeeded' };
      },
    });

    const engine = createPendingChangesEngine({
      instanceUrl: scope.instanceUrl,
      durableStore: storage.durable,
      cacheStore: storage.cache,
      registry,
      authSession,
    });

    try {
      await engine.start();
      const rec = await engine.enqueue({
        id: 'chg_401_cancel',
        itemKey: 'item:401',
        entityType: 'note',
        entityId: '401',
        action: 'test.401_cancel',
        payload: {},
      });

      await refreshEntered;
      const cancelPromise = engine.cancelItem(rec.id);
      releaseRefresh();
      const result = await cancelPromise;

      expect(result.id).toBe('chg_401_cancel');
      expect(result.status).toBe('cancelled');
      expect(executeAttempts).toBe(1);
      expect(await storage.durable.getPendingChangeById(rec.id)).toBeNull();
    } finally {
      await engine.stop();
      await storage.close();
    }
  });
});
