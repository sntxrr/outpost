import { QueryClient, onlineManager } from '@tanstack/react-query';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type {
  ForegroundAppState,
  ForegroundLifecycleListener,
  ForegroundLifecycleSource,
  TerminalWipeEvent,
} from '../core/contracts';
import { openMobileStorage, type MobileStorage } from '../storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../storage/node-sqlite-adapter';
import { createMobileSyncEngine } from './engine';
import { createInstanceReachabilityTracker } from './reachability';
import type { SyncAuthSession, SyncClock, SyncEngineSnapshot, SyncTimerHandle } from './types';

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
    pendingDelays: () => [...timers.values()].map((t) => t.delayMs),
  };
}

function createFakeForegroundSource(initial: ForegroundAppState = 'foreground') {
  let state = initial;
  const listeners = new Set<ForegroundLifecycleListener>();
  const source: ForegroundLifecycleSource = {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    source,
    emit: (next: ForegroundAppState) => {
      state = next;
      for (const listener of [...listeners]) {
        listener(next);
      }
    },
  };
}

interface ControllableSseStream {
  readonly response: Response;
  push(chunk: string): void;
  close(): void;
  readonly isClosed: () => boolean;
  readonly closed: Promise<void>;
}

function createControllableSseStream(
  headers: Record<string, string> = {},
  signal?: AbortSignal | null,
): ControllableSseStream {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const markClosed = () => {
    if (!closed) {
      closed = true;
      resolveClosed();
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
    },
    cancel() {
      markClosed();
    },
  });

  if (signal) {
    const onAbort = () => {
      if (!closed) {
        markClosed();
        try {
          controller.error(new DOMException('Aborted', 'AbortError'));
        } catch {
          // Ignore if controller is already closed/errored.
        }
      }
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  const response = new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      ...headers,
    },
  });

  return {
    response,
    push(chunk: string) {
      if (!closed) {
        controller.enqueue(encoder.encode(chunk));
      }
    },
    close() {
      if (!closed) {
        markClosed();
        controller.close();
      }
    },
    isClosed: () => closed,
    closed: closedPromise,
  };
}

function waitForSnapshot(
  engine: {
    getSnapshot(): SyncEngineSnapshot;
    subscribe(listener: (snapshot: SyncEngineSnapshot) => void): () => void;
  },
  predicate: (snapshot: SyncEngineSnapshot) => boolean,
): Promise<SyncEngineSnapshot> {
  const current = engine.getSnapshot();
  if (predicate(current)) {
    return Promise.resolve(current);
  }
  return new Promise<SyncEngineSnapshot>((resolve) => {
    const unsubscribe = engine.subscribe((snapshot) => {
      if (predicate(snapshot)) {
        unsubscribe();
        resolve(snapshot);
      }
    });
  });
}

function createTempStorage() {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'outpost-sync-engine-'));
  const driver = createNodeSqliteDriver();
  const filesystem = createNodeStorageFilesystem();
  const roots = {
    persistentBaseDir: path.join(rootDir, 'persistent'),
    cacheBaseDir: path.join(rootDir, 'caches'),
    handoffBaseDir: path.join(rootDir, 'handoff'),
  };

  return {
    open: (): Promise<MobileStorage> =>
      openMobileStorage({
        roots,
        scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_1' },
        driver,
        filesystem,
      }),
    cleanup: () => {
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

function createAuthSession(overrides: Partial<SyncAuthSession> = {}): SyncAuthSession {
  return {
    state: {
      status: 'signed_in',
      instanceUrl: 'https://outpost.example.test',
      familyId: 'oaf_engine_1',
      protocolStatus: 'compatible',
      capabilities: [],
    },
    getAccessToken: async () => 'tok_1',
    refreshSession: async () => ({
      status: 'ok',
      accessToken: 'tok_2',
      accessExpiresAt: '2026-12-19T01:00:00.000Z',
    }),
    signOut: async () => undefined,
    ...overrides,
  };
}

describe('MobileSyncEngine', () => {
  it('runs delta catch-up strictly BEFORE opening foreground SSE, handles item.changed, and closes SSE on background', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const lifecycle = createFakeForegroundSource('foreground');
    const { clock } = createManualClock();
    const callOrder: string[] = [];
    const streams: ControllableSseStream[] = [];
    const sseLastEventIds: (string | null)[] = [];

    queryClient.setQueryData(['notes'], { list: ['v1'] });
    queryClient.setQueryData(['tasks'], { list: ['t1'] });

    let catchUpStartedResolve!: () => void;
    const catchUpStarted = new Promise<void>((resolve) => {
      catchUpStartedResolve = resolve;
    });
    let catchUpResolve!: (resp: Response) => void;
    const catchUpGate = new Promise<Response>((resolve) => {
      catchUpResolve = resolve;
    });

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      if (url.includes('/api/v1/sync/changes')) {
        callOrder.push('catch-up');
        if (callOrder.length === 1) {
          catchUpStartedResolve();
          return catchUpGate;
        }
        return new Response(
          JSON.stringify({ items: [], latest_seq: 11, has_more: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/v1/events')) {
        callOrder.push('sse');
        sseLastEventIds.push(headers.get('Last-Event-ID'));
        const stream = createControllableSseStream(
          { 'X-Outpost-Latest-Seq': '10' },
          init?.signal,
        );
        streams.push(stream);
        return stream.response;
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const engine = createMobileSyncEngine({
      instanceUrl: 'https://outpost.example.test',
      cacheStore: storage.cache,
      queryClient,
      authSession: createAuthSession(),
      foregroundLifecycle: lifecycle.source,
      clock,
      fetchImpl,
    });

    try {
      engine.start();

      // Wait until the catch-up HTTP request is actually in flight; SSE MUST NOT have opened yet.
      await catchUpStarted;
      expect(engine.getSnapshot().sseState).toBe('catching_up');
      expect(callOrder).toEqual(['catch-up']);
      expect(streams).toHaveLength(0);

      // Complete catch-up -> engine opens SSE with Last-Event-ID from cursor.
      catchUpResolve(
        new Response(
          JSON.stringify({
            items: [
              {
                seq: 10,
                pillar: 'notes',
                resource_type: 'item',
                resource_id: 'itm_10',
                op: 'upsert',
              },
            ],
            latest_seq: 10,
            has_more: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const connected = await waitForSnapshot(engine, (s) => s.sseState === 'connected');
      expect(callOrder).toEqual(['catch-up', 'sse']);
      expect(sseLastEventIds).toEqual(['10']);
      expect(connected.cursor).toBe('10');
      expect(connected.reachability.status).toBe('online');
      expect(queryClient.getQueryState(['notes'])?.isInvalidated).toBe(true);

      // Push live SSE item.changed -> advances cursor and invalidates tasks query.
      streams[0]!.push(
        'id: 11\nevent: item.changed\ndata: {"seq":11,"pillar":"tasks","resource_type":"task","resource_id":"tsk_11","op":"upsert"}\n\n',
      );

      const afterItem = await waitForSnapshot(engine, (s) => s.cursor === '11');
      expect(afterItem.lastSyncAt).toBe('2026-12-19T00:00:00.000Z');
      expect(queryClient.getQueryState(['tasks'])?.isInvalidated).toBe(true);
      expect((await storage.cache.getSyncCursor())?.lastSeq).toBe('11');

      // Background app -> closes SSE cleanly without marking Instance offline.
      lifecycle.emit('background');
      const paused = await waitForSnapshot(engine, (s) => s.sseState === 'background_paused');
      await streams[0]!.closed;
      expect(paused.reachability.status).toBe('online');
      expect(streams[0]!.isClosed()).toBe(true);

      // Foreground resume -> runs catch-up BEFORE re-opening SSE.
      lifecycle.emit('foreground');
      await waitForSnapshot(engine, (s) => s.sseState === 'connected');
      expect(callOrder).toEqual(['catch-up', 'sse', 'catch-up', 'sse']);
      expect(sseLastEventIds).toEqual(['10', '11']);
    } finally {
      engine.stop();
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });

  it('does not open SSE if app backgrounds while catch-up is still in flight', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const lifecycle = createFakeForegroundSource('foreground');
    const { clock } = createManualClock();
    let sseOpened = false;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/v1/sync/changes')) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      sseOpened = true;
      return createControllableSseStream().response;
    };

    const engine = createMobileSyncEngine({
      instanceUrl: 'https://outpost.example.test',
      cacheStore: storage.cache,
      queryClient,
      authSession: createAuthSession(),
      foregroundLifecycle: lifecycle.source,
      clock,
      fetchImpl,
    });

    try {
      engine.start();
      await waitForSnapshot(engine, (s) => s.sseState === 'catching_up');
      lifecycle.emit('background');
      const paused = await waitForSnapshot(engine, (s) => s.sseState === 'background_paused');
      expect(paused.reachability.status).toBe('unknown');
      expect(sseOpened).toBe(false);
    } finally {
      engine.stop();
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });

  it('handles SSE auth.expired by refreshing token, running catch-up, and reconnecting WITHOUT wiping', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const lifecycle = createFakeForegroundSource('foreground');
    const { clock } = createManualClock();
    const onTerminalAuthRejection = jest.fn();

    let currentToken = 'tok_expiring';
    const refreshSession = jest.fn(async () => {
      currentToken = 'tok_refreshed';
      return {
        status: 'ok' as const,
        accessToken: currentToken,
        accessExpiresAt: '2026-12-19T01:00:00.000Z',
      };
    });

    const streams: ControllableSseStream[] = [];
    const sseTokens: (string | null)[] = [];
    let catchUpCount = 0;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const auth = new Headers(init?.headers).get('Authorization');
      if (url.includes('/api/v1/sync/changes')) {
        catchUpCount += 1;
        return new Response(
          JSON.stringify({ items: [], latest_seq: catchUpCount, has_more: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/v1/events')) {
        sseTokens.push(auth);
        const stream = createControllableSseStream(
          { 'X-Outpost-Latest-Seq': String(catchUpCount) },
          init?.signal,
        );
        streams.push(stream);
        return stream.response;
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const engine = createMobileSyncEngine({
      instanceUrl: 'https://outpost.example.test',
      cacheStore: storage.cache,
      queryClient,
      authSession: createAuthSession({
        getAccessToken: async () => currentToken,
        refreshSession,
      }),
      foregroundLifecycle: lifecycle.source,
      clock,
      fetchImpl,
      onTerminalAuthRejection,
    });

    try {
      engine.start();
      await waitForSnapshot(engine, (s) => s.sseState === 'connected' && s.cursor === '1');
      expect(sseTokens).toEqual(['Bearer tok_expiring']);

      // Server emits auth.expired before closing stream.
      streams[0]!.push('event: auth.expired\ndata: {"reason":"token_expired"}\n\n');

      await waitForSnapshot(engine, (s) => s.sseState === 'connected' && s.cursor === '2');
      expect(refreshSession).toHaveBeenCalledTimes(1);
      expect(refreshSession).toHaveBeenCalledWith({
        force: true,
        staleAccessToken: 'tok_expiring',
      });
      expect(catchUpCount).toBe(2);
      expect(sseTokens).toEqual(['Bearer tok_expiring', 'Bearer tok_refreshed']);
      expect(onTerminalAuthRejection).not.toHaveBeenCalled();
    } finally {
      engine.stop();
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });

  it('handles SSE auth.revoked by stopping permanently and delegating immediately to terminal auth rejection', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const lifecycle = createFakeForegroundSource('foreground');
    const { clock, advanceBy, pendingDelays } = createManualClock();
    const rejections: TerminalWipeEvent[] = [];
    const streams: ControllableSseStream[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/v1/sync/changes')) {
        return new Response(
          JSON.stringify({ items: [], latest_seq: 1, has_more: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      const stream = createControllableSseStream({}, init?.signal);
      streams.push(stream);
      return stream.response;
    };

    const engine = createMobileSyncEngine({
      instanceUrl: 'https://outpost.example.test',
      cacheStore: storage.cache,
      queryClient,
      authSession: createAuthSession(),
      foregroundLifecycle: lifecycle.source,
      clock,
      fetchImpl,
      onTerminalAuthRejection: (event) => {
        rejections.push(event);
      },
    });

    try {
      engine.start();
      await waitForSnapshot(engine, (s) => s.sseState === 'connected');

      streams[0]!.push('event: auth.revoked\ndata: {"reason":"token_revoked"}\n\n');

      const revoked = await waitForSnapshot(engine, (s) => s.sseState === 'revoked');
      expect(revoked.sseState).toBe('revoked');
      expect(rejections).toEqual([
        {
          reason: 'auth_revoked',
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_engine_1',
        },
      ]);

      // No reconnect timer scheduled, and foreground toggle does not revive revoked engine.
      expect(pendingDelays()).toEqual([]);
      advanceBy(60_000);
      lifecycle.emit('background');
      lifecycle.emit('foreground');
      expect(engine.getSnapshot().sseState).toBe('revoked');
      expect(streams).toHaveLength(1);
    } finally {
      engine.stop();
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });

  it('reconnects with exponential backoff on disconnect using injectable clock and resets after healthy connection', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const lifecycle = createFakeForegroundSource('foreground');
    const { clock, advanceBy, pendingDelays } = createManualClock();
    let attempt = 0;
    const streams: ControllableSseStream[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/v1/sync/changes')) {
        attempt += 1;
        if (attempt <= 2) {
          throw new TypeError('Instance unreachable');
        }
        return new Response(
          JSON.stringify({ items: [], latest_seq: attempt, has_more: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      const stream = createControllableSseStream({}, init?.signal);
      streams.push(stream);
      return stream.response;
    };

    const engine = createMobileSyncEngine({
      instanceUrl: 'https://outpost.example.test',
      cacheStore: storage.cache,
      queryClient,
      authSession: createAuthSession(),
      foregroundLifecycle: lifecycle.source,
      clock,
      fetchImpl,
      backoff: {
        initialDelayMs: 1_000,
        maxDelayMs: 8_000,
        healthyDurationMs: 30_000,
      },
    });

    try {
      engine.start();

      // Attempt 1 fails -> schedules 1000ms backoff.
      await waitForSnapshot(engine, (s) => s.sseState === 'reconnecting' && s.retryAttempt === 1);
      expect(pendingDelays()).toContain(1_000);

      // Advance 1000ms -> Attempt 2 fails -> schedules 2000ms backoff.
      advanceBy(1_000);
      await waitForSnapshot(engine, (s) => s.sseState === 'reconnecting' && s.retryAttempt === 2);
      expect(pendingDelays()).toContain(2_000);

      // Advance 2000ms -> Attempt 3 succeeds and opens SSE.
      advanceBy(2_000);
      await waitForSnapshot(engine, (s) => s.sseState === 'connected');
      expect(engine.getSnapshot().reachability.status).toBe('online');

      // Stay connected past healthyDurationMs, then drop stream -> backoff resets to 1000ms.
      advanceBy(30_000);
      streams[0]!.close();
      await waitForSnapshot(engine, (s) => s.sseState === 'reconnecting');
      expect(pendingDelays()).toContain(1_000);
    } finally {
      engine.stop();
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });

  it('rebuilds ONLY cache.db on SSE resync.required (cursor_expired) while preserving durable.db rows', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const lifecycle = createFakeForegroundSource('foreground');
    const { clock } = createManualClock();
    const streams: ControllableSseStream[] = [];
    const seenSinceParams: string[] = [];

    await storage.durable.enqueuePendingChange({
      id: 'chg_survives_resync',
      itemKey: 'note:itm_keep',
      entityType: 'note',
      entityId: 'itm_keep',
      action: 'note.update',
      payload: { body: 'keep me' },
      idempotencyKey: 'idem-resync-keep',
    });
    await storage.cache.saveQuerySnapshot({
      queryHash: '["notes"]',
      queryKey: ['notes'],
      data: { stale: true },
      dataUpdatedAt: 1000,
      etag: null,
      latestSeq: '2',
      persistedAt: '2026-12-19T00:00:00.000Z',
    });
    queryClient.setQueryData(['notes'], { stale: true });

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/v1/sync/changes')) {
        const parsed = new URL(url);
        seenSinceParams.push(parsed.searchParams.get('since') ?? '');
        const latestSeq = parsed.searchParams.get('since') === '50' ? 50 : 2;
        return new Response(
          JSON.stringify({ items: [], latest_seq: latestSeq, has_more: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      const stream = createControllableSseStream({}, init?.signal);
      streams.push(stream);
      return stream.response;
    };

    const engine = createMobileSyncEngine({
      instanceUrl: 'https://outpost.example.test',
      cacheStore: storage.cache,
      onRebuildCache: () => storage.rebuildCache(),
      queryClient,
      authSession: createAuthSession(),
      foregroundLifecycle: lifecycle.source,
      clock,
      fetchImpl,
    });

    try {
      engine.start();
      await waitForSnapshot(engine, (s) => s.sseState === 'connected' && s.cursor === '2');

      streams[0]!.push(
        'event: resync.required\ndata: {"reason":"cursor_expired","latest_seq":50}\n\n',
      );

      await waitForSnapshot(engine, (s) => s.sseState === 'connected' && s.cursor === '50');
      expect(seenSinceParams).toEqual(['0', '50']);
      expect(await storage.cache.listQuerySnapshots()).toEqual([]);
      expect((await storage.cache.getSyncCursor())?.lastSeq).toBe('50');
      expect(queryClient.getQueryState(['notes'])?.isInvalidated).toBe(true);
      expect(await storage.durable.countPendingChanges()).toBe(1);
      expect((await storage.durable.getPendingChangeById('chg_survives_resync'))?.id).toBe(
        'chg_survives_resync',
      );
    } finally {
      engine.stop();
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });

  it('handles HTTP 426 app_too_old on SSE connect without wiping or reconnecting', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const lifecycle = createFakeForegroundSource('foreground');
    const { clock, pendingDelays } = createManualClock();
    const onAppTooOld = jest.fn();
    const onTerminalAuthRejection = jest.fn();

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/v1/sync/changes')) {
        return new Response(
          JSON.stringify({ items: [], latest_seq: 1, has_more: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          code: 'app_too_old',
          min_mobile_protocol_revision: 4,
        }),
        { status: 426, headers: { 'Content-Type': 'application/problem+json' } },
      );
    };

    const engine = createMobileSyncEngine({
      instanceUrl: 'https://outpost.example.test',
      cacheStore: storage.cache,
      queryClient,
      authSession: createAuthSession(),
      foregroundLifecycle: lifecycle.source,
      clock,
      fetchImpl,
      onAppTooOld,
      onTerminalAuthRejection,
    });

    try {
      engine.start();
      await waitForSnapshot(engine, (s) => s.sseState === 'blocked_app_too_old');
      expect(onAppTooOld).toHaveBeenCalledWith({
        minMobileProtocolRevision: 4,
      });
      expect(onTerminalAuthRejection).not.toHaveBeenCalled();
      expect(pendingDelays()).toEqual([]);
    } finally {
      engine.stop();
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });

  it('recovers via backoff when storage or auth throws unexpectedly during a sync cycle', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const lifecycle = createFakeForegroundSource('foreground');
    const { clock, advanceBy } = createManualClock();
    const getCursorSpy = jest
      .spyOn(storage.cache, 'getSyncCursor')
      .mockRejectedValueOnce(new Error('transient SQLITE_BUSY'));

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/v1/sync/changes')) {
        return new Response(
          JSON.stringify({ items: [], latest_seq: 1, has_more: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return createControllableSseStream({}, init?.signal).response;
    };

    const engine = createMobileSyncEngine({
      instanceUrl: 'https://outpost.example.test',
      cacheStore: storage.cache,
      queryClient,
      authSession: createAuthSession(),
      foregroundLifecycle: lifecycle.source,
      clock,
      fetchImpl,
      backoff: { initialDelayMs: 500, maxDelayMs: 4_000 },
    });

    try {
      engine.start();
      await waitForSnapshot(engine, (s) => s.sseState === 'reconnecting' && s.retryAttempt === 1);
      advanceBy(500);
      await waitForSnapshot(engine, (s) => s.sseState === 'connected');
      expect(getCursorSpy).toHaveBeenCalledTimes(2);
    } finally {
      getCursorSpy.mockRestore();
      engine.stop();
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });

  it('backs off instead of spinning if /api/v1/events repeatedly returns 401 after refresh', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const lifecycle = createFakeForegroundSource('foreground');
    const { clock, pendingDelays } = createManualClock();
    const refreshSession = jest.fn(async () => ({
      status: 'ok' as const,
      accessToken: 'tok_still_rejected',
      accessExpiresAt: '2026-12-19T01:00:00.000Z',
    }));

    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/v1/sync/changes')) {
        return new Response(
          JSON.stringify({ items: [], latest_seq: 1, has_more: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ code: 'unauthenticated' }), {
        status: 401,
        headers: { 'Content-Type': 'application/problem+json' },
      });
    };

    const engine = createMobileSyncEngine({
      instanceUrl: 'https://outpost.example.test',
      cacheStore: storage.cache,
      queryClient,
      authSession: createAuthSession({ refreshSession }),
      foregroundLifecycle: lifecycle.source,
      clock,
      fetchImpl,
      backoff: { initialDelayMs: 1_000, maxDelayMs: 8_000 },
    });

    try {
      engine.start();
      // First 401 refreshes immediately; second consecutive 401 schedules backoff instead of looping.
      await waitForSnapshot(engine, (s) => s.sseState === 'reconnecting' && s.retryAttempt === 1);
      expect(refreshSession).toHaveBeenCalledTimes(2);
      expect(pendingDelays()).toContain(1_000);
    } finally {
      engine.stop();
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });

  it('does not mark Instance offline on 403 SSE error and supports restart after stop() and shared reachability hints', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const lifecycle = createFakeForegroundSource('foreground');
    const { clock } = createManualClock();
    let sseStatus = 403;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/v1/sync/changes')) {
        return new Response(
          JSON.stringify({ items: [], latest_seq: 1, has_more: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (sseStatus !== 200) {
        return new Response(JSON.stringify({ code: 'forbidden' }), {
          status: sseStatus,
          headers: { 'Content-Type': 'application/problem+json' },
        });
      }
      return createControllableSseStream({}, init?.signal).response;
    };

    const engine = createMobileSyncEngine({
      instanceUrl: 'https://outpost.example.test',
      cacheStore: storage.cache,
      queryClient,
      authSession: createAuthSession(),
      foregroundLifecycle: lifecycle.source,
      clock,
      fetchImpl,
      backoff: { initialDelayMs: 10_000, maxDelayMs: 30_000 },
    });

    try {
      engine.start();
      await waitForSnapshot(engine, (s) => s.sseState === 'reconnecting' && s.retryAttempt === 1);
      // 403 proves the Instance answered over TLS -> stays online!
      expect(engine.getSnapshot().reachability.status).toBe('online');

      // Stop and restart the same engine -> reachability stays alive (not permanently disposed).
      engine.stop();
      sseStatus = 200;
      engine.start();
      const restarted = await waitForSnapshot(engine, (s) => s.sseState === 'connected');
      expect(restarted.reachability.status).toBe('online');
    } finally {
      engine.stop();
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });

  it('triggers immediate reconnect probe when a shared reachability tracker receives an OS network-online hint', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const lifecycle = createFakeForegroundSource('foreground');
    const { clock } = createManualClock();
    const sharedReachability = createInstanceReachabilityTracker({
      clock,
      offlineDebounceMs: 0,
    });
    let blocked = true;

    const fetchImpl: typeof fetch = async (input, init) => {
      if (blocked) {
        throw new TypeError('Network request failed');
      }
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/v1/sync/changes')) {
        return new Response(
          JSON.stringify({ items: [], latest_seq: 2, has_more: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return createControllableSseStream({}, init?.signal).response;
    };

    const engine = createMobileSyncEngine({
      instanceUrl: 'https://outpost.example.test',
      cacheStore: storage.cache,
      queryClient,
      authSession: createAuthSession(),
      foregroundLifecycle: lifecycle.source,
      reachability: sharedReachability,
      clock,
      fetchImpl,
      backoff: { initialDelayMs: 30_000, maxDelayMs: 30_000 },
    });

    try {
      sharedReachability.setOsNetworkConnected(false);
      engine.start();
      await waitForSnapshot(engine, (s) => s.sseState === 'reconnecting');
      expect(sharedReachability.getState().status).toBe('offline');

      // OS network comes back -> shared tracker notifies engine to probe immediately
      // without waiting for the 30s backoff timer.
      blocked = false;
      sharedReachability.setOsNetworkConnected(true);
      const connected = await waitForSnapshot(engine, (s) => s.sseState === 'connected');
      expect(connected.reachability.status).toBe('online');
    } finally {
      engine.stop();
      sharedReachability.dispose();
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });

  it('recovers across two consecutive airplane-mode cycles (zombie stream, hung catch-up) and a manual Retry, without waiting on backoff', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const lifecycle = createFakeForegroundSource('foreground');
    const { clock } = createManualClock();
    const sharedReachability = createInstanceReachabilityTracker({
      clock,
      offlineDebounceMs: 0,
    });

    // 'ok' answers normally, 'fail' throws like airplane mode, 'hang' never answers
    // until the request is aborted (a socket left on a dead network path).
    let mode: 'ok' | 'fail' | 'hang' = 'ok';
    const streams: ControllableSseStream[] = [];
    let catchUpRequests = 0;
    let hungCatchUps = 0;
    let onCatchUpHung: (() => void) | null = null;

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const isCatchUp = url.includes('/api/v1/sync/changes');
      if (isCatchUp) {
        catchUpRequests += 1;
      }
      if (mode === 'fail') {
        throw new TypeError('Network request failed');
      }
      if (mode === 'hang' && isCatchUp) {
        hungCatchUps += 1;
        onCatchUpHung?.();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          );
        });
      }
      if (isCatchUp) {
        return new Response(JSON.stringify({ items: [], latest_seq: 2, has_more: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const stream = createControllableSseStream({}, init?.signal);
      streams.push(stream);
      return stream.response;
    };

    const engine = createMobileSyncEngine({
      instanceUrl: 'https://outpost.example.test',
      cacheStore: storage.cache,
      queryClient,
      authSession: createAuthSession(),
      foregroundLifecycle: lifecycle.source,
      reachability: sharedReachability,
      clock,
      fetchImpl,
      backoff: { initialDelayMs: 30_000, maxDelayMs: 30_000 },
    });

    try {
      sharedReachability.setOsNetworkConnected(true);
      engine.start();
      await waitForSnapshot(engine, (s) => s.sseState === 'connected');
      expect(sharedReachability.getState().status).toBe('online');
      expect(streams).toHaveLength(1);

      // Cycle 1: airplane mode on. The open event stream goes silent instead of erroring,
      // so the engine still believes it is connected while the Instance is offline.
      mode = 'fail';
      sharedReachability.setOsNetworkConnected(false);
      expect(sharedReachability.getState().status).toBe('offline');
      expect(engine.getSnapshot().sseState).toBe('connected');

      // Airplane mode off: the network-online hint must replace the zombie stream at once.
      mode = 'ok';
      sharedReachability.setOsNetworkConnected(true);
      await waitForSnapshot(
        engine,
        (s) => s.sseState === 'connected' && s.reachability.status === 'online',
      );
      expect(streams).toHaveLength(2);
      expect(streams[0]!.isClosed()).toBe(true);

      // Cycle 2: airplane mode on again; this time the reconnect catch-up request hangs.
      mode = 'hang';
      const catchUpHung = new Promise<void>((resolve) => {
        onCatchUpHung = resolve;
      });
      sharedReachability.setOsNetworkConnected(false);
      engine.triggerSyncNow();
      await catchUpHung;
      expect(engine.getSnapshot().sseState).toBe('catching_up');
      expect(hungCatchUps).toBe(1);

      // Airplane mode off while that request is still stuck: the hint must abandon it
      // and probe again immediately instead of waiting for the request to time out.
      mode = 'ok';
      sharedReachability.setOsNetworkConnected(true);
      await waitForSnapshot(
        engine,
        (s) => s.sseState === 'connected' && s.reachability.status === 'online',
      );
      expect(streams).toHaveLength(3);

      // The Instance then drops while Wi-Fi stays up, and the next probe fails too, so the
      // engine waits out a 30s backoff. Tapping Retry once the Instance answers again
      // must reconnect right away, with no clock advance.
      mode = 'fail';
      streams[2]!.close();
      await waitForSnapshot(
        engine,
        (s) => s.sseState === 'reconnecting' && s.reachability.status === 'offline',
      );
      const catchUpsBeforeRetry = catchUpRequests;
      mode = 'ok';
      engine.triggerSyncNow();
      await waitForSnapshot(
        engine,
        (s) => s.sseState === 'connected' && s.reachability.status === 'online',
      );
      expect(catchUpRequests).toBe(catchUpsBeforeRetry + 1);
      expect(streams).toHaveLength(4);
    } finally {
      engine.stop();
      sharedReachability.dispose();
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });

  it('continues running foreground health probes while onlineManager is paused offline and triggers immediate recovery once reachable', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const lifecycle = createFakeForegroundSource('foreground');
    const { clock, advanceBy } = createManualClock();
    const sharedReachability = createInstanceReachabilityTracker({
      clock,
      offlineDebounceMs: 0,
    });

    const unsubOnlineBridge = sharedReachability.subscribe((state) => {
      onlineManager.setOnline(state.status !== 'offline');
    });

    let serverHealthy = false;
    let probeCount = 0;
    const streams: ControllableSseStream[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (!serverHealthy) {
        throw new TypeError('Instance unreachable');
      }
      if (url.includes('/api/v1/sync/changes')) {
        return new Response(JSON.stringify({ items: [], latest_seq: 7, has_more: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const stream = createControllableSseStream({}, init?.signal);
      streams.push(stream);
      return stream.response;
    };

    const engine = createMobileSyncEngine({
      instanceUrl: 'https://outpost.example.test',
      cacheStore: storage.cache,
      queryClient,
      authSession: createAuthSession(),
      foregroundLifecycle: lifecycle.source,
      reachability: sharedReachability,
      clock,
      fetchImpl,
      backoff: { initialDelayMs: 30_000, maxDelayMs: 30_000 },
      healthProbe: {
        intervalMs: 5_000,
        probe: async () => {
          probeCount += 1;
          if (serverHealthy) {
            sharedReachability.recordSuccess(clock.nowIso());
          }
        },
      },
    });

    try {
      engine.start();
      await waitForSnapshot(
        engine,
        (s) => s.sseState === 'reconnecting' && s.reachability.status === 'offline',
      );
      expect(onlineManager.isOnline()).toBe(false);

      // Queries are paused (onlineManager offline) and SSE backoff is 30s,
      // yet the 5s health probe MUST still fire while in foreground.
      advanceBy(5_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(probeCount).toBe(1);
      expect(onlineManager.isOnline()).toBe(false);

      // Server recovers; next 5s probe restores reachability + onlineManager and
      // immediately reconnects sync without waiting for the 30s backoff!
      serverHealthy = true;
      advanceBy(5_000);
      await waitForSnapshot(
        engine,
        (s) => s.sseState === 'connected' && s.reachability.status === 'online',
      );
      expect(probeCount).toBe(2);
      expect(onlineManager.isOnline()).toBe(true);
      expect(streams).toHaveLength(1);

      // Going offline while SSE still looks connected also arms health probes,
      // and backgrounding pauses them cleanly.
      serverHealthy = false;
      sharedReachability.recordFailure('instance_unreachable', { immediate: true });
      expect(onlineManager.isOnline()).toBe(false);
      lifecycle.emit('background');
      advanceBy(15_000);
      await Promise.resolve();
      expect(probeCount).toBe(2);
    } finally {
      unsubOnlineBridge();
      onlineManager.setOnline(true);
      engine.stop();
      sharedReachability.dispose();
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });

  it('exposes subscribeEvents for operational SSE job.updated events without interfering with query invalidation', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const lifecycle = createFakeForegroundSource('foreground');
    const { clock } = createManualClock();
    const streams: ControllableSseStream[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/v1/sync/changes')) {
        return new Response(JSON.stringify({ items: [], latest_seq: 3, has_more: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const stream = createControllableSseStream({}, init?.signal);
      streams.push(stream);
      return stream.response;
    };

    const engine = createMobileSyncEngine({
      instanceUrl: 'https://outpost.example.test',
      cacheStore: storage.cache,
      queryClient,
      authSession: createAuthSession(),
      foregroundLifecycle: lifecycle.source,
      clock,
      fetchImpl,
    });

    try {
      queryClient.setQueryData(['jobs'], [{ id: 'job_1', status: 'queued' }]);
      const received: { event: string; jobId?: unknown; status?: unknown }[] = [];
      let resolveJobDone!: () => void;
      const jobDone = new Promise<void>((resolve) => {
        resolveJobDone = resolve;
      });

      const unsubThrowing = engine.subscribeEvents(() => {
        throw new Error('subscriber failure must be isolated');
      });
      const unsubHealthy = engine.subscribeEvents((ev) => {
        received.push({
          event: ev.event,
          jobId: ev.payload?.job_id,
          status: ev.payload?.status,
        });
        if (ev.event === 'job.updated' && ev.payload?.status === 'succeeded') {
          resolveJobDone();
        }
      });

      engine.start();
      await waitForSnapshot(engine, (s) => s.sseState === 'connected');
      expect(streams).toHaveLength(1);

      streams[0]!.push(
        'event: job.updated\n' +
          'data: {"job_id":"job_mail_1","kind":"mail.sync","status":"running"}\n\n' +
          'event: job.updated\n' +
          'data: {"job_id":"job_mail_1","kind":"mail.sync","status":"succeeded"}\n\n',
      );

      await jobDone;
      expect(received).toEqual([
        { event: 'job.updated', jobId: 'job_mail_1', status: 'running' },
        { event: 'job.updated', jobId: 'job_mail_1', status: 'succeeded' },
      ]);
      // Query invalidation for operational `job.updated` still ran normally.
      expect(queryClient.getQueryState(['jobs'])?.isInvalidated).toBe(true);

      // Unsubscribing stops future event delivery cleanly.
      unsubThrowing();
      unsubHealthy();
      let resolveNext!: () => void;
      const nextObserved = new Promise<void>((resolve) => {
        resolveNext = resolve;
      });
      const unsubProbe = engine.subscribeEvents(() => resolveNext());
      streams[0]!.push(
        'event: job.updated\ndata: {"job_id":"job_mail_2","kind":"mail.sync","status":"succeeded"}\n\n',
      );
      await nextObserved;
      unsubProbe();
      expect(received).toHaveLength(2);
    } finally {
      engine.stop();
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });

  it('catchUpNow runs awaitable delta catch-up without tearing down a healthy foreground SSE stream and honors abort without closing SSE', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const lifecycle = createFakeForegroundSource('foreground');
    const { clock } = createManualClock();
    const streams: ControllableSseStream[] = [];

    let catchUpCall = 0;
    let resolveHangingCatchUpStarted!: () => void;
    const hangingCatchUpStarted = new Promise<void>((resolve) => {
      resolveHangingCatchUpStarted = resolve;
    });

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/v1/sync/changes')) {
        catchUpCall += 1;
        if (catchUpCall === 1) {
          return new Response(JSON.stringify({ items: [], latest_seq: 10, has_more: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (catchUpCall === 2) {
          expect(url).toContain('since=10');
          return new Response(
            JSON.stringify({
              items: [
                {
                  seq: 11,
                  pillar: 'mail',
                  resource_type: 'mail_message',
                  resource_id: 'msg_11',
                  op: 'upsert',
                },
              ],
              latest_seq: 11,
              has_more: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        // Third catch-up hangs until caller aborts its signal.
        resolveHangingCatchUpStarted();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('Aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        });
      }
      const stream = createControllableSseStream({}, init?.signal);
      streams.push(stream);
      return stream.response;
    };

    const engine = createMobileSyncEngine({
      instanceUrl: 'https://outpost.example.test',
      cacheStore: storage.cache,
      queryClient,
      authSession: createAuthSession(),
      foregroundLifecycle: lifecycle.source,
      clock,
      fetchImpl,
    });

    try {
      queryClient.setQueryData(['mail', 'list'], { items: [] });

      engine.start();
      await waitForSnapshot(engine, (s) => s.sseState === 'connected');
      expect(streams).toHaveLength(1);
      expect(engine.getSnapshot().cursor).toBe('10');

      // Healthy foreground SSE: catchUpNow must fetch deltas and advance cursor
      // WITHOUT closing or reopening the active SSE stream.
      const result = await engine.catchUpNow();
      expect(result.status).toBe('caught_up');
      if (result.status === 'caught_up') {
        expect(result.cursor).toBe('11');
        expect(result.changesApplied).toBe(1);
      }
      expect(streams).toHaveLength(1);
      expect(streams[0]!.isClosed()).toBe(false);
      expect(engine.getSnapshot().sseState).toBe('connected');
      expect(engine.getSnapshot().cursor).toBe('11');
      expect(queryClient.getQueryState(['mail', 'list'])?.isInvalidated).toBe(true);

      // Aborting a hung catchUpNow request returns 'aborted' without tearing down SSE.
      const callerAbort = new AbortController();
      const abortedPromise = engine.catchUpNow({ signal: callerAbort.signal });
      await hangingCatchUpStarted;
      callerAbort.abort();
      const abortedResult = await abortedPromise;
      expect(abortedResult).toEqual({ status: 'aborted' });
      expect(streams).toHaveLength(1);
      expect(streams[0]!.isClosed()).toBe(false);
      expect(engine.getSnapshot().sseState).toBe('connected');
    } finally {
      engine.stop();
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });

  it('catchUpNow performs full reconnect recovery when SSE is disconnected or stale and resolves as soon as catch-up completes', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const lifecycle = createFakeForegroundSource('foreground');
    const { clock } = createManualClock();
    const sharedReachability = createInstanceReachabilityTracker({
      clock,
      offlineDebounceMs: 0,
    });

    let serverHealthy = false;
    let latestSeq = 4;
    const streams: ControllableSseStream[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (!serverHealthy) {
        throw new TypeError('Network unavailable');
      }
      if (url.includes('/api/v1/sync/changes')) {
        return new Response(
          JSON.stringify({ items: [], latest_seq: latestSeq, has_more: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      const stream = createControllableSseStream({}, init?.signal);
      streams.push(stream);
      return stream.response;
    };

    const engine = createMobileSyncEngine({
      instanceUrl: 'https://outpost.example.test',
      cacheStore: storage.cache,
      queryClient,
      authSession: createAuthSession(),
      foregroundLifecycle: lifecycle.source,
      reachability: sharedReachability,
      clock,
      fetchImpl,
      backoff: { initialDelayMs: 30_000, maxDelayMs: 30_000 },
    });

    try {
      engine.start();
      await waitForSnapshot(
        engine,
        (s) => s.sseState === 'reconnecting' && s.reachability.status === 'offline',
      );
      expect(streams).toHaveLength(0);

      // Case 1: disconnected / waiting on 30s backoff. Server recovers; catchUpNow
      // immediately reconnects without waiting on backoff and resolves on catch-up.
      serverHealthy = true;
      latestSeq = 8;
      const recovered = await engine.catchUpNow();
      expect(recovered.status).toBe('caught_up');
      if (recovered.status === 'caught_up') {
        expect(recovered.cursor).toBe('8');
      }
      await waitForSnapshot(engine, (s) => s.sseState === 'connected');
      expect(streams).toHaveLength(1);

      // Case 2: stale SSE stream (still 'connected' locally while reachability is offline).
      sharedReachability.recordFailure('instance_unreachable', { immediate: true });
      expect(engine.getSnapshot().sseState).toBe('connected');
      expect(engine.getSnapshot().reachability.status).toBe('offline');

      latestSeq = 12;
      const staleRecovery = await engine.catchUpNow();
      expect(staleRecovery.status).toBe('caught_up');
      if (staleRecovery.status === 'caught_up') {
        expect(staleRecovery.cursor).toBe('12');
      }
      await waitForSnapshot(
        engine,
        (s) => s.sseState === 'connected' && s.reachability.status === 'online',
      );
      expect(streams).toHaveLength(2);
      expect(streams[0]!.isClosed()).toBe(true);

      // Case 3: reconnect recovery does NOT inherit a tiny pull-to-refresh requestTimeoutMs
      // (a short caller signal aborts only the caller wait while background recovery uses
      // the engine's standard timeout).
      const { clock: recoveryClock, pendingDelays } = createManualClock();
      const recoveryStorage = await temp.open();
      try {
        let resolveSlowCatchUp!: (res: Response) => void;
        let resolveSlowFetchStarted!: () => void;
        const slowFetchStarted = new Promise<void>((resolve) => {
          resolveSlowFetchStarted = resolve;
        });
        let catchUpAttempt = 0;
        const slowEngine = createMobileSyncEngine({
          instanceUrl: 'https://outpost.example.test',
          cacheStore: recoveryStorage.cache,
          queryClient,
          authSession: createAuthSession(),
          foregroundLifecycle: lifecycle.source,
          clock: recoveryClock,
          backoff: { initialDelayMs: 30_000, maxDelayMs: 30_000 },
          fetchImpl: async (input, init) => {
            const url = typeof input === 'string' ? input : input.toString();
            if (url.includes('/api/v1/sync/changes')) {
              catchUpAttempt += 1;
              if (catchUpAttempt === 1) {
                throw new TypeError('offline');
              }
              resolveSlowFetchStarted();
              return new Promise<Response>((resolve) => {
                resolveSlowCatchUp = resolve;
              });
            }
            return createControllableSseStream({}, init?.signal).response;
          },
        });
        slowEngine.start();
        await waitForSnapshot(slowEngine, (s) => s.sseState === 'reconnecting');

        const callerAbort = new AbortController();
        const pending = slowEngine.catchUpNow({
          signal: callerAbort.signal,
          requestTimeoutMs: 50,
        });
        // Reconnect catch-up must arm the standard 8000ms timeout, NOT 50ms!
        await slowFetchStarted;
        expect(pendingDelays()).toContain(8_000);
        expect(pendingDelays()).not.toContain(50);

        callerAbort.abort();
        expect(await pending).toEqual({ status: 'aborted' });

        resolveSlowCatchUp(
          new Response(JSON.stringify({ items: [], latest_seq: 1, has_more: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
        await waitForSnapshot(slowEngine, (s) => s.sseState === 'connected');
        slowEngine.stop();
      } finally {
        await recoveryStorage.close();
      }
    } finally {
      engine.stop();
      sharedReachability.dispose();
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });
});
