import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { QueryClient } from '@tanstack/react-query';

import {
  createDurableWave2StagingStore,
  openDurableDatabase,
} from '../storage';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import { executeTaskListOps } from '../screens/tasks/tasks-queries';
import { TASKS_QUERY_KEYS } from '../screens/tasks/query-keys';
import type { TaskResource } from '../screens/tasks/types';
import { createPendingChangesEngine } from './engine';
import { createPendingChangesRegistry } from './registry';
import {
  enqueueTaskListOps,
  registerTaskReplayRules,
} from './tasks-replay-rules';
import type { QueueAuthSession, QueueClock } from './types';
import {
  LOCAL_TASK_ID_PREFIX,
  isLocalTaskId,
  waitingOnKey,
} from './waiting-on-key';

function createClock(): QueueClock {
  let now = Date.parse('2026-12-20T12:00:00.000Z');
  let nextId = 1;
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  return {
    now: () => now,
    nowIso: () => new Date(now).toISOString(),
    setTimeout: (fn, delayMs) => {
      const id = nextId++;
      now += Math.max(0, delayMs);
      const timer = setTimeout(fn, 0);
      timers.set(id, timer);
      return id as unknown as ReturnType<QueueClock['setTimeout']>;
    },
    clearTimeout: (handle) => {
      const id = handle as unknown as number;
      const timer = timers.get(id);
      if (timer) {
        clearTimeout(timer);
        timers.delete(id);
      }
    },
  };
}

function createAuthSession(): QueueAuthSession {
  return {
    state: {
      status: 'signed_in',
      instanceUrl: 'https://outpost.example.test',
      familyId: 'oaf_test',
      userId: 'usr_1',
      protocolStatus: 'compatible',
      capabilities: [],
    },
    getAccessToken: async () => 'test-token',
    refreshSession: async () => ({
      status: 'ok',
      accessToken: 'test-token',
      accessExpiresAt: '2026-12-20T13:00:00.000Z',
    }),
    signOut: async () => undefined,
  };
}

describe('waitingOnKey canonical helper (J2)', () => {
  it('normalizes #Design and design to identical keys for tag Waiting On items', () => {
    expect(waitingOnKey({ kind: 'tag', target_id: '#Design' })).toBe('tag:design');
    expect(waitingOnKey({ kind: 'tag', target_id: 'design' })).toBe('tag:design');
    expect(waitingOnKey({ kind: 'tag', target_id: '  #Work/Design  ' })).toBe(
      'tag:work/design',
    );
    expect(waitingOnKey({ kind: 'text', label: '  Legal Review ' })).toBe(
      'text:legal review',
    );
    expect(waitingOnKey({ kind: 'text', target_id: 'legal review' })).toBe(
      'text:legal review',
    );
    expect(waitingOnKey({ kind: 'contact', target_id: 'cnt_1' })).toBe('contact:cnt_1');
    expect(isLocalTaskId(`${LOCAL_TASK_ID_PREFIX}abc`)).toBe(true);
    expect(isLocalTaskId('tsk_123')).toBe(false);
  });

  it('produces identical tag merge results in optimistic UI updates and offline replay for #Design vs design', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-waiting-on-key-'));
    const clock = createClock();
    const durableStore = await openDurableDatabase({
      dbPath: path.join(tempDir, 'durable.db'),
      driver: createNodeSqliteDriver(),
      now: () => clock.nowIso(),
    });
    const stagingStore = createDurableWave2StagingStore({
      durableStore,
      now: () => clock.nowIso(),
    });
    const registry = createPendingChangesRegistry();
    registerTaskReplayRules(registry, { durableStore, stagingStore });

    let replayedWaitingOn: unknown[] | null = null;
    const engine = createPendingChangesEngine({
      instanceUrl: 'https://outpost.example.test',
      durableStore,
      registry,
      authSession: createAuthSession(),
      clock,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'GET' && url.includes('/api/v1/tasks/tsk_w1')) {
          return new Response(
            JSON.stringify({
              id: 'tsk_w1',
              ref: 'T-51',
              title: 'Ship design',
              etag: '"etag-1"',
              tags: [],
              links: [],
              waiting_on: [
                { kind: 'tag', target_id: 'design', label: 'design', status: 'live' },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json', ETag: '"etag-1"' } },
          );
        }
        if (method === 'PATCH' && url.includes('/api/v1/tasks/tsk_w1')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            waiting_on?: unknown[];
          };
          replayedWaitingOn = body.waiting_on ?? [];
          return new Response(
            JSON.stringify({
              id: 'tsk_w1',
              ref: 'T-51',
              title: 'Ship design',
              etag: '"etag-2"',
              waiting_on: replayedWaitingOn,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json', ETag: '"etag-2"' } },
          );
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }) as typeof fetch,
    });
    await engine.start();

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    try {
      const baseTask: TaskResource = {
        id: 'tsk_w1',
        ref: 'T-51',
        column_id: 'col_inbox',
        title: 'Ship design',
        description: '',
        priority: 'none',
        position: '1000',
        has_recurrence: false,
        task_number: 51,
        version: 1,
        completion_count: 0,
        etag: '"etag-1"',
        created_at: '2026-12-20T00:00:00Z',
        updated_at: '2026-12-20T00:00:00Z',
        tags: [],
        links: [],
        waiting_on: [
          { kind: 'tag', target_id: 'design', label: 'design', status: 'live' },
        ],
      };

      queryClient.setQueryData(TASKS_QUERY_KEYS.detail('tsk_w1'), baseTask);

      // 1. Optimistic UI remove using `#Design` matches existing `design` cleanly
      const optimisticOutcome = await executeTaskListOps({
        apiClient: null,
        queueEngine: engine,
        stagingStore,
        isOffline: true,
        task: baseTask,
        waitingOn: {
          remove: [{ kind: 'tag', target_id: '#Design' }],
        },
        timezone: 'UTC',
        queryClient,
      });
      expect(optimisticOutcome.status).toBe('queued');
      const optimisticDetail = queryClient.getQueryData<TaskResource>(
        TASKS_QUERY_KEYS.detail('tsk_w1'),
      );
      expect(optimisticDetail?.waiting_on).toEqual([]);

      // 2. Offline replay of the exact same `#Design` removal matches server `design` identically
      await engine.flush();
      expect(replayedWaitingOn).toEqual([]);

      // 3. Adding `#Design` when `design` already exists deduplicates on replay too
      replayedWaitingOn = null;
      await enqueueTaskListOps(engine, stagingStore, {
        serverTaskId: 'tsk_w1',
        waitingOn: {
          add: [{ kind: 'tag', target_id: '#Design' }],
        },
        timezone: 'UTC',
        displayLabel: 'Add duplicate waiting tag',
      });
      await engine.flush();
      expect(replayedWaitingOn).toEqual([{ kind: 'tag', target_id: 'design' }]);
    } finally {
      queryClient.clear();
      await engine.stop();
      await durableStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
