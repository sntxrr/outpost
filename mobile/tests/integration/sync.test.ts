import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { requireData } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import { createMemoryAuthStoreBridge } from '../../modules/outpost-auth-store/src/memory-bridge';
import type {
  AuthSessionState,
  ForegroundAppState,
  ForegroundLifecycleListener,
  ForegroundLifecycleSource,
  RefreshTokenResult,
  TerminalWipeEvent,
} from '../../src/core/contracts';
import { openMobileStorage } from '../../src/storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../../src/storage/node-sqlite-adapter';
import {
  createMobileSyncEngine,
  type SyncAuthSession,
  type SyncClock,
  type SyncEngineSnapshot,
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
            error: new Error(result.status === 'transient_error' ? result.message : 'No credentials'),
          };
      }
    },
    async signOut() {
      await bridge.clearCredentials();
      state = { status: 'signed_out', reason: 'user_sign_out' };
    },
  };
}

describe('Mobile delta catch-up, foreground SSE, and Instance reachability against live TLS Outpost server', () => {
  it('runs delta catch-up before opening foreground SSE, applies live item.changed, and pauses/resumes across background transitions', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const queryClient = new QueryClient();

    try {
      const session = await server.bootstrapMobileSession({
        email: 'sync@example.test',
        username: 'syncuser',
      });
      const authStore = createSignedInAuthSession(server.baseUrl, session);

      const storage = await openMobileStorage({
        roots: device.roots,
        scope: { instanceUrl: server.baseUrl, userId: session.userId },
        driver,
        filesystem,
      });

      const lifecycle = createFakeForegroundSource('foreground');
      const requestOrder: string[] = [];
      const observedFetch: typeof fetch = (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/v1/sync/changes')) {
          requestOrder.push('catch-up');
        } else if (url.includes('/api/v1/events')) {
          requestOrder.push('sse');
        }
        return fetch(input, init);
      };

      const engine = createMobileSyncEngine({
        instanceUrl: server.baseUrl,
        cacheStore: storage.cache,
        onRebuildCache: () => storage.rebuildCache(),
        queryClient,
        authSession: authStore,
        foregroundLifecycle: lifecycle.source,
        fetchImpl: observedFetch,
      });

      try {
        // Seed QueryClient with initial preferences before starting sync.
        const initialPrefs = requireData(await session.apiClient.GET('/api/v1/me/preferences'));
        queryClient.setQueryData(['me', 'preferences'], initialPrefs);
        queryClient.setQueryData(['settings', 'preferences'], initialPrefs);

        // Mutate preferences on the live server BEFORE starting engine so catch-up sees a delta.
        requireData(
          await session.apiClient.PATCH('/api/v1/me/preferences', {
            body: { badge_mode: 'dot' },
          }),
        );

        engine.start();
        const connected = await waitForSnapshot(engine, (s) => s.sseState === 'connected');
        assert.deepEqual(requestOrder.slice(0, 2), ['catch-up', 'sse']);
        assert.equal(connected.reachability.status, 'online');
        assert.ok(connected.cursor !== null && BigInt(connected.cursor) > 0n);
        assert.equal(queryClient.getQueryState(['me', 'preferences'])?.isInvalidated, true);
        assert.equal(queryClient.getQueryState(['settings', 'preferences'])?.isInvalidated, true);

        const cursorAfterCatchUp = BigInt(connected.cursor);
        assert.equal((await storage.cache.getSyncCursor())?.lastSeq, connected.cursor);

        // Refresh query data so isInvalidated resets, then trigger a live SSE item.changed.
        const prefsAfterDot = requireData(await session.apiClient.GET('/api/v1/me/preferences'));
        queryClient.setQueryData(['me', 'preferences'], prefsAfterDot);
        assert.equal(queryClient.getQueryState(['me', 'preferences'])?.isInvalidated, false);

        requireData(
          await session.apiClient.PATCH('/api/v1/me/preferences', {
            body: { badge_mode: 'off' },
          }),
        );

        const afterLiveEvent = await waitForSnapshot(
          engine,
          (s) => s.cursor !== null && BigInt(s.cursor) > cursorAfterCatchUp,
        );
        const cursorAfterLive = BigInt(afterLiveEvent.cursor!);
        assert.equal(queryClient.getQueryState(['me', 'preferences'])?.isInvalidated, true);
        assert.equal((await storage.cache.getSyncCursor())?.lastSeq, afterLiveEvent.cursor);

        // Backgrounding closes SSE cleanly without marking Instance offline.
        lifecycle.emit('background');
        const paused = await waitForSnapshot(engine, (s) => s.sseState === 'background_paused');
        assert.equal(paused.reachability.status, 'online');

        // Mutate while backgrounded, then foreground -> catch-up runs BEFORE SSE opens.
        const prefsWhileBg = requireData(await session.apiClient.GET('/api/v1/me/preferences'));
        queryClient.setQueryData(['me', 'preferences'], prefsWhileBg);
        requireData(
          await session.apiClient.PATCH('/api/v1/me/preferences', {
            body: { badge_mode: 'count' },
          }),
        );

        lifecycle.emit('foreground');
        const resumed = await waitForSnapshot(
          engine,
          (s) => s.sseState === 'connected' && s.cursor !== null && BigInt(s.cursor) > cursorAfterLive,
        );
        assert.deepEqual(requestOrder.slice(0, 4), ['catch-up', 'sse', 'catch-up', 'sse']);
        assert.equal(queryClient.getQueryState(['me', 'preferences'])?.isInvalidated, true);
        assert.equal((await storage.cache.getSyncCursor())?.lastSeq, resumed.cursor);
      } finally {
        engine.stop();
        await storage.close();
      }
    } finally {
      queryClient.clear();
      await server.stop();
      await device.cleanup();
    }
  });

  it('rebuilds ONLY cache.db on live 410 sync_cursor_expired while durable.db pending changes survive', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const queryClient = new QueryClient();

    try {
      const session = await server.bootstrapMobileSession({
        email: 'gone410@example.test',
        username: 'gone410',
      });
      const authStore = createSignedInAuthSession(server.baseUrl, session);

      const storage = await openMobileStorage({
        roots: device.roots,
        scope: { instanceUrl: server.baseUrl, userId: session.userId },
        driver,
        filesystem,
      });

      // Generate real server changes so workspace_changes has a non-zero horizon.
      requireData(
        await session.apiClient.PATCH('/api/v1/me/preferences', {
          body: { badge_mode: 'dot' },
        }),
      );
      const syncBaseline = requireData(
        await session.apiClient.GET('/api/v1/sync/changes', {
          params: { query: { since: 0 } },
        }),
      );
      const prunedHorizon = syncBaseline.latest_seq + 10;

      // Seed both durable.db (must survive) and cache.db (must be rebuilt).
      await storage.durable.enqueuePendingChange({
        id: 'chg_live_410_survives',
        itemKey: 'note:itm_offline_1',
        entityType: 'note',
        entityId: 'itm_offline_1',
        action: 'note.update',
        payload: { title: 'Unsent train note' },
        idempotencyKey: 'idem-live-410',
      });
      await storage.cache.setSyncCursor('1');
      await storage.cache.saveQuerySnapshot({
        queryHash: '["me","preferences"]',
        queryKey: ['me', 'preferences'],
        data: { stale: true },
        dataUpdatedAt: Date.now(),
        etag: null,
        latestSeq: '1',
        persistedAt: new Date().toISOString(),
      });
      queryClient.setQueryData(['me', 'preferences'], { stale: true });

      // Advance the real server's workspace_sync_state.pruned_before_seq via node:sqlite
      // so the live outpost binary returns a real HTTP 410 Gone (sync_cursor_expired).
      const serverDb = new DatabaseSync(path.join(server.dataDir, 'outpost.db'));
      try {
        const wsRow = serverDb.prepare('SELECT id FROM workspaces LIMIT 1').get() as {
          id: string;
        };
        assert.ok(wsRow?.id, 'Expected seeded workspace row in outpost.db');
        serverDb
          .prepare(
            `INSERT INTO workspace_sync_state (workspace_id, pruned_before_seq)
             VALUES (?, ?)
             ON CONFLICT(workspace_id) DO UPDATE SET pruned_before_seq = excluded.pruned_before_seq`,
          )
          .run(wsRow.id, prunedHorizon);
      } finally {
        serverDb.close();
      }

      const observedStatuses: number[] = [];
      const observedFetch: typeof fetch = async (input, init) => {
        const response = await fetch(input, init);
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/v1/sync/changes')) {
          observedStatuses.push(response.status);
        }
        return response;
      };

      const lifecycle = createFakeForegroundSource('foreground');
      const engine = createMobileSyncEngine({
        instanceUrl: server.baseUrl,
        cacheStore: storage.cache,
        onRebuildCache: () => storage.rebuildCache(),
        queryClient,
        authSession: authStore,
        foregroundLifecycle: lifecycle.source,
        fetchImpl: observedFetch,
      });

      try {
        engine.start();
        const connected = await waitForSnapshot(engine, (s) => s.sseState === 'connected');

        assert.deepEqual(observedStatuses, [410]);
        assert.equal(connected.cursor, String(prunedHorizon));
        assert.equal((await storage.cache.getSyncCursor())?.lastSeq, String(prunedHorizon));
        assert.deepEqual(await storage.cache.listQuerySnapshots(), []);
        assert.equal(queryClient.getQueryState(['me', 'preferences'])?.isInvalidated, true);

        // Durable pending change MUST remain completely untouched after cache-only rebuild.
        const durableRows = await storage.durable.listPendingChanges();
        assert.deepEqual(
          durableRows.map((row) => row.id),
          ['chg_live_410_survives'],
        );

        // Subsequent foreground catch-up starts from the reset horizon and gets 200 OK (no 410 loop).
        lifecycle.emit('background');
        await waitForSnapshot(engine, (s) => s.sseState === 'background_paused');
        lifecycle.emit('foreground');
        await waitForSnapshot(engine, (s) => s.sseState === 'connected');
        assert.deepEqual(observedStatuses, [410, 200]);
      } finally {
        engine.stop();
        await storage.close();
      }
    } finally {
      queryClient.clear();
      await server.stop();
      await device.cleanup();
    }
  });

  it('refreshes tokens via real OAuth refresh on 401 and SSE auth.expired without wiping durable data', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const queryClient = new QueryClient();

    try {
      const session = await server.bootstrapMobileSession({
        email: 'refresh@example.test',
        username: 'refreshuser',
      });
      const wipeEvents: TerminalWipeEvent[] = [];
      const authStore = createSignedInAuthSession(server.baseUrl, session, (event) => {
        wipeEvents.push(event);
      });

      const storage = await openMobileStorage({
        roots: device.roots,
        scope: { instanceUrl: server.baseUrl, userId: session.userId },
        driver,
        filesystem,
      });

      await storage.durable.enqueuePendingChange({
        id: 'chg_survives_refresh',
        itemKey: 'task:tsk_1',
        entityType: 'task',
        entityId: 'tsk_1',
        action: 'task.complete',
        payload: { done: true },
        idempotencyKey: 'idem-refresh-keep',
      });

      // Part A: Backdate the live server's access token expiry so GET /api/v1/sync/changes
      // returns a real 401 Unauthorized, triggering a real POST /api/v1/oauth/token refresh.
      const serverDb = new DatabaseSync(path.join(server.dataDir, 'outpost.db'));
      try {
        serverDb
          .prepare("UPDATE oauth_tokens SET expires_at = '2000-01-01T00:00:00.000000Z' WHERE kind = 'access'")
          .run();
      } finally {
        serverDb.close();
      }

      const catchUpStatuses: number[] = [];
      const sseAuthHeaders: string[] = [];
      let injectAuthExpiredOnFirstSse = true;
      let emitAuthExpired!: () => void;
      const authExpiredGate = new Promise<void>((resolve) => {
        emitAuthExpired = resolve;
      });

      const observedFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        const auth = new Headers(init?.headers).get('Authorization') ?? '';

        if (url.includes('/api/v1/events') && injectAuthExpiredOnFirstSse) {
          injectAuthExpiredOnFirstSse = false;
          sseAuthHeaders.push(auth);
          // Connect to the real live TLS SSE endpoint first, verify 200 OK, then emit
          // the server's exact auth.expired wire frame when triggered (zero sleeps!).
          const liveResp = await fetch(input, init);
          assert.equal(liveResp.status, 200);
          await liveResp.body?.cancel();
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              await authExpiredGate;
              controller.enqueue(
                encoder.encode('event: auth.expired\ndata: {"reason":"token_expired"}\n\n'),
              );
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: liveResp.headers,
          });
        }

        if (url.includes('/api/v1/events')) {
          sseAuthHeaders.push(auth);
        }
        const response = await fetch(input, init);
        if (url.includes('/api/v1/sync/changes')) {
          catchUpStatuses.push(response.status);
        }
        return response;
      };

      const lifecycle = createFakeForegroundSource('foreground');
      const engine = createMobileSyncEngine({
        instanceUrl: server.baseUrl,
        cacheStore: storage.cache,
        queryClient,
        authSession: authStore,
        foregroundLifecycle: lifecycle.source,
        fetchImpl: observedFetch,
        onTerminalAuthRejection: (event) => {
          wipeEvents.push(event);
        },
      });

      try {
        engine.start();
        await waitForSnapshot(engine, (s) => s.sseState === 'connected');

        // Catch-up saw real 401 -> real OAuth refresh -> 200 OK -> SSE connected with new token.
        assert.deepEqual(catchUpStatuses, [401, 200]);
        const tokenAfter401 = sseAuthHeaders[0]!;
        assert.notEqual(tokenAfter401, `Bearer ${session.accessToken}`);

        // Part B: Emit auth.expired on the connected SSE stream -> triggers another real
        // OAuth refresh + catch-up + live SSE reconnect with a brand-new access token.
        const secondSseConnected = new Promise<void>((resolve) => {
          let sawReconnecting = false;
          const unsub = engine.subscribe((s) => {
            if (s.sseState === 'reconnecting' || s.sseState === 'catching_up') {
              sawReconnecting = true;
            }
            if (sawReconnecting && s.sseState === 'connected' && sseAuthHeaders.length >= 2) {
              unsub();
              resolve();
            }
          });
        });

        emitAuthExpired();
        await secondSseConnected;

        assert.equal(sseAuthHeaders.length, 2);
        assert.notEqual(sseAuthHeaders[1], tokenAfter401);
        assert.deepEqual(wipeEvents, []);
        assert.equal(await storage.durable.countPendingChanges(), 1);
      } finally {
        engine.stop();
        await storage.close();
      }
    } finally {
      queryClient.clear();
      await server.stop();
      await device.cleanup();
    }
  });

  it('triggers terminal auth rejection immediately when real server device revocation emits SSE auth.revoked', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const queryClient = new QueryClient();

    try {
      const session = await server.bootstrapMobileSession({
        email: 'revoke@example.test',
        username: 'revokeuser',
      });
      const authStore = createSignedInAuthSession(server.baseUrl, session);

      const storage = await openMobileStorage({
        roots: device.roots,
        scope: { instanceUrl: server.baseUrl, userId: session.userId },
        driver,
        filesystem,
      });

      let resolveRevoked!: (event: TerminalWipeEvent) => void;
      const revokedPromise = new Promise<TerminalWipeEvent>((resolve) => {
        resolveRevoked = resolve;
      });

      const lifecycle = createFakeForegroundSource('foreground');
      const engine = createMobileSyncEngine({
        instanceUrl: server.baseUrl,
        cacheStore: storage.cache,
        queryClient,
        authSession: authStore,
        foregroundLifecycle: lifecycle.source,
        onTerminalAuthRejection: (event) => {
          resolveRevoked(event);
        },
      });

      try {
        engine.start();
        await waitForSnapshot(engine, (s) => s.sseState === 'connected');

        // Revoke this mobile device family via the real server endpoint -> server hub
        // calls DisconnectToken(familyId) and emits `event: auth.revoked` over live TLS SSE.
        const revokeResp = await fetch(
          `${server.baseUrl}/api/v1/me/devices/${encodeURIComponent(session.familyId)}`,
          {
            method: 'DELETE',
            headers: {
              Cookie: session.sessionCookie,
              Origin: server.baseUrl,
            },
          },
        );
        assert.equal(revokeResp.status, 204);

        const terminalEvent = await revokedPromise;
        assert.equal(terminalEvent.reason, 'auth_revoked');
        assert.equal(terminalEvent.familyId, session.familyId);
        assert.equal(terminalEvent.instanceUrl, server.baseUrl);
        assert.equal(engine.getSnapshot().sseState, 'revoked');
      } finally {
        engine.stop();
        await storage.close();
      }
    } finally {
      queryClient.clear();
      await server.stop();
      await device.cleanup();
    }
  });

  it('transitions Instance reachability offline while Wi-Fi is up, then reconnects and catches up when Instance recovers', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    const device = await createTempMobileStorageRoots();
    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const queryClient = new QueryClient();

    try {
      const session = await server.bootstrapMobileSession({
        email: 'offline@example.test',
        username: 'offlineuser',
      });
      const authStore = createSignedInAuthSession(server.baseUrl, session);

      const storage = await openMobileStorage({
        roots: device.roots,
        scope: { instanceUrl: server.baseUrl, userId: session.userId },
        driver,
        filesystem,
      });

      const { clock, advanceBy } = createManualClock();
      const lifecycle = createFakeForegroundSource('foreground');

      let instanceBlocked = false;
      const sseControl: { interrupt: (() => void) | null } = { interrupt: null };

      const gatedFetch: typeof fetch = async (input, init) => {
        if (instanceBlocked) {
          throw new TypeError('connect ECONNREFUSED Instance unreachable');
        }
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/v1/events')) {
          const upstreamAbort = new AbortController();
          init?.signal?.addEventListener('abort', () => upstreamAbort.abort(), { once: true });
          sseControl.interrupt = () => upstreamAbort.abort();
          const resp = await fetch(input, { ...init, signal: upstreamAbort.signal });
          return resp;
        }
        return fetch(input, init);
      };

      const engine = createMobileSyncEngine({
        instanceUrl: server.baseUrl,
        cacheStore: storage.cache,
        queryClient,
        authSession: authStore,
        foregroundLifecycle: lifecycle.source,
        clock,
        fetchImpl: gatedFetch,
        backoff: {
          initialDelayMs: 1_000,
          maxDelayMs: 8_000,
          healthyDurationMs: 30_000,
        },
      });

      try {
        const initialPrefs = requireData(await session.apiClient.GET('/api/v1/me/preferences'));
        queryClient.setQueryData(['me', 'preferences'], initialPrefs);

        engine.start();
        const connected = await waitForSnapshot(engine, (s) => s.sseState === 'connected');
        assert.equal(connected.reachability.status, 'online');
        const cursorBeforeOutage = BigInt(connected.cursor ?? '0');

        // Wi-Fi is connected, yet the Instance drops the stream and becomes unreachable.
        engine.reachability.setOsNetworkConnected(true);
        instanceBlocked = true;
        sseControl.interrupt?.();

        const reconnecting = await waitForSnapshot(engine, (s) => s.sseState === 'reconnecting');
        assert.equal(reconnecting.reachability.status, 'reconnecting');

        // Advance manual clock past reachability debounce (3000ms) -> transitions to offline.
        // Backoff retry at 1000ms while blocked must NOT clear offline.
        advanceBy(3_000);
        const offline = await waitForSnapshot(
          engine,
          (s) => s.reachability.status === 'offline' && s.sseState === 'reconnecting',
        );
        assert.equal(offline.reachability.reason, 'instance_unreachable');

        // OS Wi-Fi toggling back to connected while Instance is still unreachable MUST stay offline.
        // It triggers an immediate probe (`catching_up` -> fails -> `reconnecting`) without clearing offline.
        const probeFailedWhileOffline = new Promise<SyncEngineSnapshot>((resolve) => {
          let sawProbe = false;
          const unsub = engine.subscribe((s) => {
            if (s.sseState === 'catching_up') {
              sawProbe = true;
            }
            if (sawProbe && s.sseState === 'reconnecting') {
              unsub();
              resolve(s);
            }
          });
        });
        engine.reachability.setOsNetworkConnected(false);
        engine.reachability.setOsNetworkConnected(true);
        const afterWifiToggle = await probeFailedWhileOffline;
        assert.equal(afterWifiToggle.reachability.status, 'offline');

        // A server mutation happens while the mobile client is offline.
        requireData(
          await session.apiClient.PATCH('/api/v1/me/preferences', {
            body: { badge_mode: 'dot' },
          }),
        );

        // Restore Instance reachability and advance clock past scheduled backoff -> catches up
        // missed mutation, clears offline immediately, and reconnects SSE.
        instanceBlocked = false;
        advanceBy(8_000);

        const recovered = await waitForSnapshot(
          engine,
          (s) => s.sseState === 'connected' && s.reachability.status === 'online',
        );
        assert.ok(recovered.cursor !== null && BigInt(recovered.cursor) > cursorBeforeOutage);
        assert.equal(queryClient.getQueryState(['me', 'preferences'])?.isInvalidated, true);
      } finally {
        engine.stop();
        await storage.close();
      }
    } finally {
      queryClient.clear();
      await server.stop();
      await device.cleanup();
    }
  });
});
