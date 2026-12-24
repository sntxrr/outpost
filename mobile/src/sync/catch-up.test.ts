import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { TerminalWipeEvent } from '../core/contracts';
import { openMobileStorage, type MobileStorage } from '../storage';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../storage/node-sqlite-adapter';
import { runDeltaCatchUp } from './catch-up';
import { createInstanceReachabilityTracker } from './reachability';
import type { SyncAuthSession } from './types';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': status >= 400 ? 'application/problem+json' : 'application/json',
      ...headers,
    },
  });
}

function createTempStorage() {
  const rootDir = mkdtempSync(path.join(tmpdir(), 'outpost-sync-catchup-'));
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
      familyId: 'oaf_test_1',
      protocolStatus: 'compatible',
      capabilities: [],
    },
    getAccessToken: async () => 'tok_initial',
    refreshSession: async () => ({
      status: 'ok',
      accessToken: 'tok_refreshed',
      accessExpiresAt: '2026-12-19T01:00:00.000Z',
    }),
    signOut: async () => undefined,
    ...overrides,
  };
}

describe('runDeltaCatchUp', () => {
  it('paginates /api/v1/sync/changes from stored cursor, advances cursor, and invalidates affected queries', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const reachability = createInstanceReachabilityTracker();

    try {
      await storage.cache.setSyncCursor('5');
      queryClient.setQueryData(['notes', 'list'], { items: ['old'] });
      queryClient.setQueryData(['settings', 'preferences'], { theme: 'light' });
      queryClient.setQueryData(['contacts', 'list'], { items: ['untouched'] });

      const requests: { url: string; auth: string | null; proto: string | null }[] = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        const headers = new Headers(init?.headers);
        requests.push({
          url,
          auth: headers.get('Authorization'),
          proto: headers.get('X-Outpost-Mobile-Protocol'),
        });

        if (url.includes('since=5')) {
          return jsonResponse({
            items: [
              {
                seq: 6,
                pillar: 'notes',
                resource_type: 'item',
                resource_id: 'itm_1',
                op: 'upsert',
                changed_at: '2026-12-19T00:00:01Z',
              },
              {
                seq: 7,
                pillar: 'notes',
                resource_type: 'item',
                resource_id: 'itm_2',
                op: 'upsert',
                changed_at: '2026-12-19T00:00:02Z',
              },
            ],
            latest_seq: 9,
            has_more: true,
          });
        }

        if (url.includes('since=7')) {
          return jsonResponse({
            items: [
              {
                seq: 8,
                pillar: 'settings',
                resource_type: 'preferences',
                resource_id: 'usr_1',
                op: 'upsert',
                changed_at: '2026-12-19T00:00:03Z',
              },
            ],
            latest_seq: 9,
            has_more: false,
          });
        }

        throw new Error(`Unexpected URL: ${url}`);
      };

      const result = await runDeltaCatchUp({
        instanceUrl: 'https://outpost.example.test',
        cacheStore: storage.cache,
        queryClient,
        authSession: createAuthSession(),
        fetchImpl,
        pageLimit: 2,
        reachability,
      });

      expect(result.status).toBe('caught_up');
      if (result.status !== 'caught_up') {
        throw new Error('Expected caught_up');
      }
      expect(result.previousCursor).toBe('5');
      expect(result.cursor).toBe('9');
      expect(result.pagesFetched).toBe(2);
      expect(result.changesApplied).toBe(3);

      expect(requests).toHaveLength(2);
      expect(requests[0]?.auth).toBe('Bearer tok_initial');
      expect(requests[0]?.proto).toBe('1');
      expect(requests[0]?.url).toContain('/api/v1/sync/changes?since=5&limit=2');
      expect(requests[1]?.url).toContain('/api/v1/sync/changes?since=7&limit=2');

      const storedCursor = await storage.cache.getSyncCursor();
      expect(storedCursor?.lastSeq).toBe('9');
      expect(reachability.getState().status).toBe('online');

      expect(queryClient.getQueryState(['notes', 'list'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['settings', 'preferences'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['contacts', 'list'])?.isInvalidated).toBe(false);
    } finally {
      queryClient.clear();
      reachability.dispose();
      await storage.close();
      temp.cleanup();
    }
  });

  it('handles 410 Gone cursor expiry by rebuilding ONLY cache.db while preserving durable.db pending changes', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const reachability = createInstanceReachabilityTracker();

    try {
      await storage.durable.enqueuePendingChange({
        id: 'chg_keep_me',
        itemKey: 'note:itm_local',
        entityType: 'note',
        entityId: 'itm_local',
        action: 'note.update',
        payload: { title: 'Unsent offline draft' },
        idempotencyKey: 'idem-410-keep',
      });
      await storage.cache.setSyncCursor('1');
      await storage.cache.saveQuerySnapshot({
        queryHash: '["notes"]',
        queryKey: ['notes'],
        data: { stale: true },
        dataUpdatedAt: 1000,
        etag: null,
        latestSeq: '1',
        persistedAt: '2026-12-19T00:00:00.000Z',
      });
      queryClient.setQueryData(['notes'], { stale: true });

      const fetchImpl: typeof fetch = async () =>
        jsonResponse(
          {
            code: 'sync_cursor_expired',
            detail: 'sync cursor predates the retained change-log horizon',
            pruned_before_seq: 40,
            latest_seq: 45,
          },
          410,
        );

      const result = await runDeltaCatchUp({
        instanceUrl: 'https://outpost.example.test',
        cacheStore: storage.cache,
        onRebuildCache: () => storage.rebuildCache(),
        queryClient,
        authSession: createAuthSession(),
        fetchImpl,
        reachability,
      });

      expect(result).toEqual({
        status: 'rebuilt',
        reason: 'cursor_expired',
        previousCursor: '1',
        cursor: '45',
        prunedBeforeSeq: '40',
        latestSeq: '45',
      });

      // Cache snapshots were wiped by cache.db rebuild; cursor reset to server's latest_seq.
      expect(await storage.cache.listQuerySnapshots()).toEqual([]);
      expect((await storage.cache.getSyncCursor())?.lastSeq).toBe('45');
      expect(queryClient.getQueryState(['notes'])?.isInvalidated).toBe(true);

      // Durable DB rows MUST be completely untouched.
      const durableRows = await storage.durable.listPendingChanges();
      expect(durableRows).toHaveLength(1);
      expect(durableRows[0]?.id).toBe('chg_keep_me');

      // 410 proves the Instance responded over TLS.
      expect(reachability.getState().status).toBe('online');
    } finally {
      queryClient.clear();
      reachability.dispose();
      await storage.close();
      temp.cleanup();
    }
  });

  it('refreshes access token on 401 and retries catch-up without wiping', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const onTerminalAuthRejection = jest.fn();

    try {
      const seenAuthHeaders: (string | null)[] = [];
      const refreshSession = jest.fn(async () => ({
        status: 'ok' as const,
        accessToken: 'tok_fresh_2',
        accessExpiresAt: '2026-12-19T01:00:00.000Z',
      }));

      const fetchImpl: typeof fetch = async (_input, init) => {
        const auth = new Headers(init?.headers).get('Authorization');
        seenAuthHeaders.push(auth);
        if (auth === 'Bearer tok_expired_1') {
          return jsonResponse({ code: 'unauthenticated' }, 401);
        }
        return jsonResponse({
          items: [
            {
              seq: 3,
              pillar: 'tasks',
              resource_type: 'task',
              resource_id: 'tsk_1',
              op: 'upsert',
            },
          ],
          latest_seq: 3,
          has_more: false,
        });
      };

      const result = await runDeltaCatchUp({
        instanceUrl: 'https://outpost.example.test',
        cacheStore: storage.cache,
        queryClient,
        authSession: createAuthSession({
          getAccessToken: async () => 'tok_expired_1',
          refreshSession,
        }),
        fetchImpl,
        onTerminalAuthRejection,
      });

      expect(result.status).toBe('caught_up');
      expect(seenAuthHeaders).toEqual(['Bearer tok_expired_1', 'Bearer tok_fresh_2']);
      expect(refreshSession).toHaveBeenCalledWith({
        force: true,
        staleAccessToken: 'tok_expired_1',
      });
      expect(onTerminalAuthRejection).not.toHaveBeenCalled();
      expect((await storage.cache.getSyncCursor())?.lastSeq).toBe('3');
    } finally {
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });

  it('delegates to terminal auth rejection when refresh after 401 returns terminal_rejected', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const rejections: TerminalWipeEvent[] = [];

    try {
      const result = await runDeltaCatchUp({
        instanceUrl: 'https://outpost.example.test',
        cacheStore: storage.cache,
        queryClient,
        authSession: createAuthSession({
          getAccessToken: async () => 'tok_dead',
          refreshSession: async () => ({
            status: 'terminal_rejected',
            reason: 'refresh_rejected',
          }),
        }),
        fetchImpl: async () => jsonResponse({ code: 'unauthenticated' }, 401),
        onTerminalAuthRejection: (event) => {
          rejections.push(event);
        },
      });

      expect(result).toEqual({
        status: 'terminal_rejected',
        reason: 'refresh_rejected',
        error: undefined,
      });
      expect(rejections).toEqual([
        {
          reason: 'refresh_rejected',
          instanceUrl: 'https://outpost.example.test',
          familyId: 'oaf_test_1',
        },
      ]);
    } finally {
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });

  it('handles 426 app_too_old without wiping or marking offline', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const reachability = createInstanceReachabilityTracker();
    const onAppTooOld = jest.fn();
    const onTerminalAuthRejection = jest.fn();

    try {
      await storage.durable.enqueuePendingChange({
        id: 'chg_keep_426',
        itemKey: 'task:tsk_1',
        entityType: 'task',
        entityId: 'tsk_1',
        action: 'task.update',
        payload: { done: true },
        idempotencyKey: 'idem-426',
      });

      const result = await runDeltaCatchUp({
        instanceUrl: 'https://outpost.example.test',
        cacheStore: storage.cache,
        queryClient,
        authSession: createAuthSession(),
        fetchImpl: async () =>
          jsonResponse(
            {
              code: 'app_too_old',
              min_mobile_protocol_revision: 3,
            },
            426,
          ),
        reachability,
        onAppTooOld,
        onTerminalAuthRejection,
      });

      expect(result).toEqual({
        status: 'app_too_old',
        minMobileProtocolRevision: 3,
      });
      expect(onAppTooOld).toHaveBeenCalledWith({
        minMobileProtocolRevision: 3,
      });
      expect(onTerminalAuthRejection).not.toHaveBeenCalled();
      expect(reachability.getState().status).toBe('online');
      expect(await storage.durable.countPendingChanges()).toBe(1);
    } finally {
      queryClient.clear();
      reachability.dispose();
      await storage.close();
      temp.cleanup();
    }
  });

  it('records reachability failure on network/5xx errors and ignores intentional AbortSignal cancellation', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const reachability = createInstanceReachabilityTracker({ offlineDebounceMs: 0 });

    try {
      const netResult = await runDeltaCatchUp({
        instanceUrl: 'https://outpost.example.test',
        cacheStore: storage.cache,
        queryClient,
        authSession: createAuthSession(),
        fetchImpl: async () => {
          throw new TypeError('Network request failed');
        },
        reachability,
      });

      expect(netResult.status).toBe('error');
      expect(reachability.getState().status).toBe('offline');
      expect(reachability.getState().reason).toBe('instance_unreachable');

      // Reset to online and verify AbortSignal cancellation does not mark offline.
      reachability.recordSuccess();
      const controller = new AbortController();
      controller.abort();

      const abortResult = await runDeltaCatchUp({
        instanceUrl: 'https://outpost.example.test',
        cacheStore: storage.cache,
        queryClient,
        authSession: createAuthSession(),
        fetchImpl: async () => {
          throw new Error('should not be called when already aborted');
        },
        signal: controller.signal,
        reachability,
      });

      expect(abortResult).toEqual({ status: 'aborted' });
      expect(reachability.getState().status).toBe('online');
    } finally {
      queryClient.clear();
      reachability.dispose();
      await storage.close();
      temp.cleanup();
    }
  });

  it('does not block catch-up completion on slow active query refetches', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let resolveRefetch!: (value: unknown) => void;
    const neverEndingRefetch = new Promise((resolve) => {
      resolveRefetch = resolve;
    });

    // Mount an active observer whose queryFn hangs until resolved.
    const observer = new QueryObserver(queryClient, {
      queryKey: ['notes', 'active'],
      queryFn: () => neverEndingRefetch,
      initialData: { items: ['cached'] },
      staleTime: Infinity,
    });
    const unsub = observer.subscribe(() => undefined);

    try {
      const result = await runDeltaCatchUp({
        instanceUrl: 'https://outpost.example.test',
        cacheStore: storage.cache,
        queryClient,
        authSession: createAuthSession(),
        fetchImpl: async () =>
          jsonResponse({
            items: [
              {
                seq: 4,
                pillar: 'notes',
                resource_type: 'item',
                resource_id: 'itm_4',
                op: 'upsert',
              },
            ],
            latest_seq: 4,
            has_more: false,
          }),
      });

      expect(result.status).toBe('caught_up');
      expect((await storage.cache.getSyncCursor())?.lastSeq).toBe('4');
      expect(queryClient.getQueryState(['notes', 'active'])?.isInvalidated).toBe(true);
    } finally {
      resolveRefetch({ items: ['fresh'] });
      unsub();
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });

  it('rebuilds only cache.db if a has_more page fails to advance the cursor', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();

    try {
      await storage.durable.enqueuePendingChange({
        id: 'chg_non_advancing',
        itemKey: 'note:itm_keep',
        entityType: 'note',
        entityId: 'itm_keep',
        action: 'note.update',
        payload: { title: 'Keep' },
        idempotencyKey: 'idem-non-adv',
      });
      await storage.cache.setSyncCursor('5');

      const result = await runDeltaCatchUp({
        instanceUrl: 'https://outpost.example.test',
        cacheStore: storage.cache,
        onRebuildCache: () => storage.rebuildCache(),
        queryClient,
        authSession: createAuthSession(),
        fetchImpl: async () =>
          jsonResponse({
            items: [],
            latest_seq: 20,
            has_more: true,
          }),
      });

      expect(result).toEqual({
        status: 'rebuilt',
        reason: 'non_advancing_page',
        previousCursor: '5',
        cursor: '20',
        latestSeq: '20',
      });
      expect(await storage.durable.countPendingChanges()).toBe(1);
    } finally {
      queryClient.clear();
      await storage.close();
      temp.cleanup();
    }
  });

  it('ignores non-timeout AbortError rejections and delegates catch-up timeouts to onTimeoutProbe without blindly latching offline', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const reachability = createInstanceReachabilityTracker({ offlineDebounceMs: 0 });

    try {
      reachability.recordSuccess();

      // 1. A stray AbortError when !timedOut must NOT flip reachability offline.
      const abortResult = await runDeltaCatchUp({
        instanceUrl: 'https://outpost.example.test',
        cacheStore: storage.cache,
        queryClient,
        authSession: createAuthSession(),
        fetchImpl: async () => {
          const err = new Error('The operation was aborted.');
          err.name = 'AbortError';
          throw err;
        },
        reachability,
      });
      expect(abortResult).toEqual({ status: 'aborted' });
      expect(reachability.getState().status).toBe('online');

      // 2. When catch-up times out and onTimeoutProbe confirms the Instance is reachable,
      //    reachability stays online instead of falsely latching offline.
      let timeoutCallback: (() => void) | null = null;
      const manualClock = {
        now: () => Date.parse('2026-12-19T00:00:00.000Z'),
        nowIso: () => '2026-12-19T00:00:00.000Z',
        setTimeout: (cb: () => void) => {
          timeoutCallback = cb;
          return 1 as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: () => {
          timeoutCallback = null;
        },
      };

      const onTimeoutProbe = jest.fn(async () => {
        reachability.recordSuccess();
      });
      let resolveFetchStarted!: () => void;
      const fetchStarted = new Promise<void>((resolve) => {
        resolveFetchStarted = resolve;
      });

      const catchUpPromise = runDeltaCatchUp({
        instanceUrl: 'https://outpost.example.test',
        cacheStore: storage.cache,
        queryClient,
        authSession: createAuthSession(),
        clock: manualClock as never,
        requestTimeoutMs: 5_000,
        onTimeoutProbe,
        fetchImpl: async (_input, init) => {
          resolveFetchStarted();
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
        },
        reachability,
      });

      await fetchStarted;
      expect(timeoutCallback).not.toBeNull();
      timeoutCallback!();

      const timedOutResult = await catchUpPromise;
      expect(timedOutResult.status).toBe('error');
      expect(onTimeoutProbe).toHaveBeenCalledTimes(1);
      expect(reachability.getState().status).toBe('online');
    } finally {
      queryClient.clear();
      reachability.dispose();
      await storage.close();
      temp.cleanup();
    }
  });

  it('never regresses sync_cursor backwards when a concurrent live SSE event advances it during catch-up', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const reachability = createInstanceReachabilityTracker();

    try {
      await storage.cache.setSyncCursor('10');

      let resolvePage1!: (response: Response) => void;
      const page1Pending = new Promise<Response>((resolve) => {
        resolvePage1 = resolve;
      });
      let resolvePage1Started!: () => void;
      const page1Started = new Promise<void>((resolve) => {
        resolvePage1Started = resolve;
      });
      let fetchCalls = 0;

      const catchUpPromise = runDeltaCatchUp({
        instanceUrl: 'https://outpost.example.test',
        cacheStore: storage.cache,
        queryClient,
        authSession: createAuthSession(),
        reachability,
        fetchImpl: async (input) => {
          fetchCalls += 1;
          const url = typeof input === 'string' ? input : input.toString();
          if (fetchCalls === 1) {
            expect(url).toContain('since=10');
            resolvePage1Started();
            return page1Pending;
          }
          expect(url).toContain('since=11');
          return jsonResponse({
            items: [],
            latest_seq: 11,
            has_more: false,
          });
        },
      });

      await page1Started;

      // A concurrent live foreground SSE event advances the persisted cursor to 15.
      await storage.cache.setSyncCursor('15');

      // Page 1 returns an older snapshot (seq 11 with has_more=true), followed by
      // page 2 returning latest_seq=11. Neither page may overwrite cursor 15.
      resolvePage1(
        jsonResponse({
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
          has_more: true,
        }),
      );

      const result = await catchUpPromise;
      expect(result.status).toBe('caught_up');
      if (result.status === 'caught_up') {
        expect(result.cursor).toBe('15');
        expect(result.changesApplied).toBe(1);
      }
      expect((await storage.cache.getSyncCursor())?.lastSeq).toBe('15');
    } finally {
      queryClient.clear();
      reachability.dispose();
      await storage.close();
      temp.cleanup();
    }
  });

  it('aborts or times out cleanly when response headers arrive but the JSON body stalls', async () => {
    const temp = createTempStorage();
    const storage = await temp.open();
    const queryClient = new QueryClient();
    const reachability = createInstanceReachabilityTracker();

    try {
      const makeStalledResponse = () => {
        const cancel = jest.fn(async () => undefined);
        return {
          status: 200,
          ok: true,
          headers: new Headers({ 'Content-Type': 'application/json' }),
          body: { cancel },
          json: () => new Promise<unknown>(() => undefined),
        } as unknown as Response;
      };

      // 1. Caller AbortSignal aborts a stalled response body read cleanly.
      const abortController = new AbortController();
      let resolveBodyReadStarted!: () => void;
      const bodyReadStarted = new Promise<void>((resolve) => {
        resolveBodyReadStarted = resolve;
      });
      const abortPromise = runDeltaCatchUp({
        instanceUrl: 'https://outpost.example.test',
        cacheStore: storage.cache,
        queryClient,
        authSession: createAuthSession(),
        reachability,
        signal: abortController.signal,
        fetchImpl: async () => {
          resolveBodyReadStarted();
          return makeStalledResponse();
        },
      });
      await bodyReadStarted;
      abortController.abort();
      expect(await abortPromise).toEqual({ status: 'aborted' });

      // 2. Per-request timeout fires even after response headers already returned.
      let timeoutCb: (() => void) | null = null;
      const manualClock = {
        now: () => Date.parse('2026-12-19T00:00:00.000Z'),
        nowIso: () => '2026-12-19T00:00:00.000Z',
        setTimeout: (cb: () => void) => {
          timeoutCb = cb;
          return 1 as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: () => {
          timeoutCb = null;
        },
      };
      let resolveTimeoutFetchStarted!: () => void;
      const timeoutFetchStarted = new Promise<void>((resolve) => {
        resolveTimeoutFetchStarted = resolve;
      });
      const onTimeoutProbe = jest.fn();
      const timeoutPromise = runDeltaCatchUp({
        instanceUrl: 'https://outpost.example.test',
        cacheStore: storage.cache,
        queryClient,
        authSession: createAuthSession(),
        reachability,
        clock: manualClock as never,
        requestTimeoutMs: 5_000,
        onTimeoutProbe,
        fetchImpl: async () => {
          resolveTimeoutFetchStarted();
          return makeStalledResponse();
        },
      });
      await timeoutFetchStarted;
      expect(timeoutCb).not.toBeNull();
      timeoutCb!();
      const timedOutResult = await timeoutPromise;
      expect(timedOutResult.status).toBe('error');
      expect(onTimeoutProbe).toHaveBeenCalledTimes(1);
    } finally {
      queryClient.clear();
      reachability.dispose();
      await storage.close();
      temp.cleanup();
    }
  });
});
