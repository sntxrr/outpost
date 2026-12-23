import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { AuthSessionState } from '../core/contracts';
import type { CacheStore } from '../storage/cache-db';
import { openDurableDatabase, type DurableStore } from '../storage/durable-db';
import {
  createDurableNotesStagingStore,
  type DurableNotesStagingStore,
} from '../storage/durable-notes-staging';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import type { SyncClock, SyncTimerHandle } from '../sync/types';
import { createPendingChangesEngine, type PendingChangesEngine } from './engine';
import { registerNoteReplayRules } from './notes-replay-rules';
import { createPendingChangesRegistry } from './registry';
import type { QueueAuthSession } from './types';

/**
 * Test-only harness: a real `durable.db` in a temp folder, the Notes replay rules, and
 * a scripted fake server that records every request (method, path, If-Match, body).
 */
export interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly ifMatch: string | null;
  readonly idempotencyKey: string | null;
  readonly body: unknown;
}

export type FetchHandler = (url: string, method: string) => Response | Promise<Response>;

export interface NotesQueueHarnessOptions {
  readonly capabilities?: readonly string[];
  readonly cacheStore?: CacheStore | null;
}

export interface NotesQueueHarness {
  readonly durableStore: DurableStore;
  readonly notesStagingStore: DurableNotesStagingStore;
  readonly engine: PendingChangesEngine;
  readonly requests: RecordedRequest[];
  advanceMs: (ms: number) => void;
  nowIso: () => string;
  setFetchHandler: (handler: FetchHandler) => void;
  cleanup: () => Promise<void>;
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': status >= 400 ? 'application/problem+json' : 'application/json',
      ...headers,
    },
  });
}

export function problem(status: number, code: string): Response {
  return json({ type: 'about:blank', title: code, status, code }, status);
}

export async function createNotesQueueHarness(
  options: NotesQueueHarnessOptions = {},
): Promise<NotesQueueHarness> {
  let nowMs = Date.parse('2026-12-20T09:00:00.000Z');
  let nextTimer = 1;
  const clock: SyncClock = {
    now: () => nowMs,
    nowIso: () => new Date(nowMs).toISOString(),
    setTimeout: () => nextTimer++ as unknown as SyncTimerHandle,
    clearTimeout: () => undefined,
  };
  const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-notes-sync-issues-'));
  const durableStore = await openDurableDatabase({
    dbPath: path.join(tempDir, 'durable.db'),
    driver: createNodeSqliteDriver(),
    now: () => clock.nowIso(),
  });
  const notesStagingStore = createDurableNotesStagingStore({
    durableStore,
    now: () => clock.nowIso(),
  });
  const registry = createPendingChangesRegistry();
  registerNoteReplayRules(registry, {
    stagingStore: notesStagingStore,
    durableStore,
    ...(options.cacheStore !== undefined ? { cacheStore: options.cacheStore } : {}),
    ...(options.capabilities !== undefined ? { getCapabilities: () => options.capabilities } : {}),
  });

  const state: AuthSessionState = {
    status: 'signed_in',
    instanceUrl: 'https://outpost.example.test',
    familyId: 'oaf_notes_ui',
    userId: 'usr_1',
    protocolStatus: 'compatible',
    capabilities: [],
  };
  const authSession: QueueAuthSession = {
    get state() {
      return state;
    },
    getAccessToken: async () => 'at_valid',
    refreshSession: async () => ({
      status: 'ok',
      accessToken: 'at_valid',
      accessExpiresAt: '2026-12-20T10:00:00.000Z',
    }),
    signOut: async () => undefined,
  };

  const requests: RecordedRequest[] = [];
  let handler: FetchHandler = () => problem(500, 'unexpected_request');
  const engine = createPendingChangesEngine({
    instanceUrl: 'https://outpost.example.test',
    durableStore,
    registry,
    authSession,
    clock,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      let body: unknown;
      if (typeof init?.body === 'string' && init.body.length > 0) {
        body = JSON.parse(init.body);
      }
      requests.push({
        url,
        method,
        ifMatch: headers.get('If-Match'),
        idempotencyKey: headers.get('Idempotency-Key'),
        body,
      });
      return handler(new URL(url).pathname, method);
    }) as typeof fetch,
  });
  await engine.start();
  nowMs += 1;

  return {
    durableStore,
    notesStagingStore,
    engine,
    requests,
    advanceMs: (ms: number) => {
      nowMs += ms;
    },
    nowIso: () => clock.nowIso(),
    setFetchHandler: (next) => {
      handler = next;
    },
    cleanup: async () => {
      await engine.stop();
      await durableStore.close();
      await rm(tempDir, { recursive: true, force: true });
    },
  };
}
