import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { act, renderHook, waitFor } from '@testing-library/react-native';

import {
  createNotesQueueHarness,
  json,
  problem,
  type NotesQueueHarness,
} from '../queue/notes-queue-test-harness';
import type { SyncEngineEvent, SyncEngineEventListener, SyncEngineListener, SyncEngineSnapshot } from '../sync';
import { openCacheDatabase } from '../storage/cache-db';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import {
  createCacheScratchpadOfflineCache,
  createScratchpadSession,
  deriveScratchpadNoteTitle,
  type ScratchpadSession,
  type ScratchpadSnapshot,
  type ScratchpadTimers,
  type ScratchpadTransport,
  useScratchpadSession,
} from './scratchpad-session';

/** A scripted Outpost server holding one Scratchpad and recording created Notes. */
interface FakeScratchpadServer {
  content: string;
  etag: string;
  online: boolean;
  /** Refuse Scratchpad saves outright (a permanent failure, not a conflict). */
  rejectSaves: boolean;
  /** `GET` reads made through the session's transport. */
  loads: number;
  readonly createdNotes: { name?: string; content: string }[];
  readonly transport: ScratchpadTransport;
}

function bumpEtag(etag: string): string {
  return `"s${Number(etag.slice(2, -1)) + 1}"`;
}

function installServer(harness: NotesQueueHarness, initial = 'Loaded text'): FakeScratchpadServer {
  const server: FakeScratchpadServer = {
    content: initial,
    etag: '"s1"',
    online: true,
    rejectSaves: false,
    loads: 0,
    createdNotes: [],
    transport: {
      load: async () => {
        server.loads += 1;
        if (!server.online) throw new TypeError('Network request failed');
        return { content: server.content, etag: server.etag };
      },
    },
  };
  harness.setFetchHandler((pathname, method) => {
    if (!server.online) {
      throw new TypeError('Network request failed');
    }
    if (pathname === '/api/v1/notes/scratchpad') {
      if (method === 'GET') {
        return json({ content: server.content, etag: server.etag }, 200, { ETag: server.etag });
      }
      const sent = harness.requests.at(-1)!;
      if (server.rejectSaves) {
        return problem(422, 'validation_failed');
      }
      if (sent.ifMatch !== server.etag) {
        return problem(412, 'precondition_failed');
      }
      server.content = (sent.body as { content: string }).content;
      server.etag = bumpEtag(server.etag);
      return json({ content: server.content, etag: server.etag }, 200, { ETag: server.etag });
    }
    if (pathname === '/api/v1/notes' && method === 'POST') {
      const body = harness.requests.at(-1)!.body as { name?: string; content: string };
      server.createdNotes.push(body);
      return json({ id: `itm_note_${server.createdNotes.length}`, etag: '"n1"', title: body.name }, 201);
    }
    return problem(500, 'unexpected_request');
  });
  return server;
}

/** Manual autosave timer: tests fire it instead of waiting on the clock. */
function manualTimers(): ScratchpadTimers & { fire: () => void; pending: () => boolean } {
  let callback: (() => void) | null = null;
  return {
    setTimeout: (cb) => {
      callback = cb;
      return 1;
    },
    clearTimeout: () => {
      callback = null;
    },
    fire: () => {
      const cb = callback;
      callback = null;
      cb?.();
    },
    pending: () => callback !== null,
  };
}

/** Resolves once the session's snapshot matches, driven by its own change events. */
function until(session: ScratchpadSession, predicate: (s: ScratchpadSnapshot) => boolean): Promise<ScratchpadSnapshot> {
  return new Promise((resolve) => {
    const check = () => {
      const snap = session.getSnapshot();
      if (predicate(snap)) {
        unsubscribe();
        resolve(snap);
      }
    };
    const unsubscribe = session.subscribe(check);
    check();
  });
}

async function setup(initial?: string) {
  const harness = await createNotesQueueHarness();
  const server = installServer(harness, initial);
  const timers = manualTimers();
  const session = createScratchpadSession({
    engine: harness.engine,
    stagingStore: harness.notesStagingStore,
    transport: server.transport,
    timers,
  });
  return { harness, server, timers, session };
}

describe('deriveScratchpadNoteTitle', () => {
  it('titles from the first usable line, skipping frontmatter and Markdown', () => {
    expect(deriveScratchpadNoteTitle('---\ntags: [a]\n---\n\n## **Trip** to [[Lisbon]]\nmore')).toBe('Trip to Lisbon');
    expect(deriveScratchpadNoteTitle('- [ ] call: mom / dad')).toBe('call mom dad');
    expect(deriveScratchpadNoteTitle('---\n\n')).toBe('Scratchpad note');
    expect(deriveScratchpadNoteTitle('   ')).toBe('');
  });
});

describe('ScratchpadSession', () => {
  it('autosaves edits through the durable queue with the loaded ETag, then chains the next save safely', async () => {
    const { harness, server, timers, session } = await setup();
    try {
      await session.load();
      expect(session.getSnapshot()).toMatchObject({ loadState: 'ready', content: 'Loaded text', status: 'saved' });

      session.setContent('First edit');
      expect(session.getSnapshot().status).toBe('dirty');
      expect(timers.pending()).toBe(true);
      timers.fire();
      await until(session, (s) => s.status === 'syncing' || s.status === 'saved');
      await harness.engine.flush();
      await until(session, (s) => s.status === 'saved');
      expect(server.content).toBe('First edit');
      const firstPut = harness.requests.find((r) => r.method === 'PUT');
      expect(firstPut?.ifMatch).toBe('"s1"');

      // The next save no longer trusts the old ETag: the rule re-reads, sees the
      // server still holds "First edit", and retries with the fresh ETag.
      session.setContent('Second edit');
      await session.flush();
      await harness.engine.flush();
      await until(session, (s) => s.status === 'saved');
      expect(server.content).toBe('Second edit');
      expect(harness.engine.getSnapshot().counts.total).toBe(0);
    } finally {
      session.dispose();
      await harness.cleanup();
    }
  });

  it('queues edits offline, and a fresh session after a restart shows the queued text', async () => {
    const { harness, server, session } = await setup();
    try {
      await session.load();
      server.online = false;
      session.setContent('Written on the train');
      await session.flush();
      await harness.engine.flush();
      expect(session.getSnapshot().status).toBe('syncing');
      expect(harness.engine.getSnapshot().counts.total).toBe(1);
      session.dispose();

      // App relaunched while still offline: the draft comes back from durable.db.
      const relaunched = createScratchpadSession({
        engine: harness.engine,
        stagingStore: harness.notesStagingStore,
        transport: server.transport,
      });
      await relaunched.load();
      expect(relaunched.getSnapshot()).toMatchObject({
        loadState: 'ready',
        content: 'Written on the train',
        status: 'syncing',
      });

      server.online = true;
      await harness.engine.flush({ ignoreBackoff: true });
      await until(relaunched, (s) => s.status === 'saved');
      expect(server.content).toBe('Written on the train');
      relaunched.dispose();
    } finally {
      await harness.cleanup();
    }
  });

  it('opens offline after a restart from the cache.db copy the last online read saved', async () => {
    const { harness, server, session } = await setup('Ferry at 7:40');
    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-scratchpad-cache-'));
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(dir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    try {
      session.dispose();
      // A background refresh (or any online open) reads the server copy into cache.db.
      const online = createScratchpadSession({
        engine: harness.engine,
        stagingStore: harness.notesStagingStore,
        transport: server.transport,
        cache: createCacheScratchpadOfflineCache(cacheStore),
      });
      await online.load();
      online.dispose();

      // Relaunched with no connection: the text still opens.
      server.online = false;
      const offline = createScratchpadSession({
        engine: harness.engine,
        stagingStore: harness.notesStagingStore,
        transport: server.transport,
        cache: createCacheScratchpadOfflineCache(cacheStore),
      });
      await offline.load();
      expect(offline.getSnapshot()).toMatchObject({ loadState: 'ready', content: 'Ferry at 7:40' });
      offline.dispose();
    } finally {
      await cacheStore.close();
      await rm(dir, { recursive: true, force: true });
      await harness.cleanup();
    }
  });

  it('shows both versions on a 412 and Overwrite saves the draft over the version the User reviewed', async () => {
    const { harness, server, session } = await setup();
    try {
      await session.load();
      // Another device edits the Scratchpad after this one loaded it.
      server.content = 'Edited on laptop';
      server.etag = '"s7"';

      session.setContent('Edited on phone');
      await session.flush();
      await harness.engine.flush();
      const conflicted = await until(session, (s) => s.conflict !== null);
      expect(conflicted.status).toBe('conflict');
      expect(conflicted.conflict).toMatchObject({
        serverContent: 'Edited on laptop',
        localContent: 'Edited on phone',
        serverEtag: '"s7"',
      });
      expect(server.content).toBe('Edited on laptop');

      await session.overwrite();
      await harness.engine.flush();
      await until(session, (s) => s.status === 'saved');
      expect(server.content).toBe('Edited on phone');
      expect(session.getSnapshot().conflict).toBeNull();
    } finally {
      session.dispose();
      await harness.cleanup();
    }
  });

  it('Reload latest drops the draft, and Save local copy as Note keeps it as a new Note', async () => {
    const { harness, server, session } = await setup();
    try {
      await session.load();
      server.content = 'Laptop version';
      server.etag = '"s9"';
      session.setContent('# Phone ideas\nlist');
      await session.flush();
      await harness.engine.flush();
      await until(session, (s) => s.conflict !== null);

      await session.saveLocalCopyAsNote();
      expect(session.getSnapshot()).toMatchObject({ content: 'Laptop version', conflict: null, status: 'saved' });
      await harness.engine.flush();
      expect(server.createdNotes).toEqual([
        expect.objectContaining({ name: 'Phone ideas.md', content: '# Phone ideas\nlist' }),
      ]);
      expect(server.content).toBe('Laptop version');

      // A second conflict, resolved with Reload latest this time.
      server.content = 'Laptop again';
      server.etag = '"s12"';
      session.setContent('Phone again');
      await session.flush();
      await harness.engine.flush();
      await until(session, (s) => s.conflict !== null);
      await session.reloadLatest();
      expect(session.getSnapshot()).toMatchObject({ content: 'Laptop again', status: 'saved', conflict: null });
      expect(harness.engine.getSnapshot().counts.total).toBe(0);
      expect(await session.copyUnsavedText()).toBe('Laptop again');
    } finally {
      session.dispose();
      await harness.cleanup();
    }
  });

  it('Save as Note creates a Note titled from the first line and clears the Scratchpad', async () => {
    const { harness, server, session } = await setup('');
    try {
      await session.load();
      session.setContent('## Groceries\n- milk');
      const result = await session.saveAsNote();
      expect(result).toMatchObject({ kind: 'saved', title: 'Groceries', newerEditsKept: false });
      expect(session.getSnapshot().content).toBe('');

      await harness.engine.flush();
      await until(session, (s) => s.status === 'saved');
      expect(server.createdNotes).toEqual([
        expect.objectContaining({ name: 'Groceries.md', content: '## Groceries\n- milk' }),
      ]);
      expect(server.content).toBe('');
    } finally {
      session.dispose();
      await harness.cleanup();
    }
  });

  it('Save as Note keeps the Scratchpad when newer edits arrive during the save', async () => {
    const { harness, server, session } = await setup('');
    try {
      await session.load();
      session.setContent('Idea one');
      const saving = session.saveAsNote();
      session.setContent('Idea one\nIdea two');
      const result = await saving;
      expect(result).toMatchObject({ kind: 'saved', title: 'Idea one', newerEditsKept: true });
      expect(session.getSnapshot().content).toBe('Idea one\nIdea two');

      await harness.engine.flush();
      await until(session, (s) => s.status === 'saved');
      expect(server.createdNotes.map((note) => note.content)).toEqual(['Idea one']);
      expect(server.content).toBe('Idea one\nIdea two');
    } finally {
      session.dispose();
      await harness.cleanup();
    }
  });

  /** Queues two saves while offline, then reconnects so the first hits a 412. */
  async function conflictWithTrailingSave(harness: NotesQueueHarness, server: FakeScratchpadServer, session: ScratchpadSession) {
    await session.load();
    server.online = false;
    session.setContent('Phone draft one');
    await session.flush();
    session.setContent('Phone draft two');
    await session.flush();
    await harness.engine.flush();
    expect(harness.engine.getSnapshot().counts.total).toBe(2);
    // Meanwhile another device changed it.
    server.content = 'Laptop version';
    server.etag = '"s5"';
    server.online = true;
    await harness.engine.flush({ ignoreBackoff: true });
    await until(session, (s) => s.conflict !== null);
  }

  it('Reload latest also drops saves queued behind the conflict, without a surprise reload', async () => {
    const { harness, server, session } = await setup();
    try {
      await conflictWithTrailingSave(harness, server, session);
      const loadsBefore = server.loads;

      await session.reloadLatest();
      expect(session.getSnapshot()).toMatchObject({ content: 'Laptop version', status: 'saved', conflict: null });
      expect(harness.engine.getSnapshot().counts.total).toBe(0);
      // Our own resolution is not mistaken for one made from Sync issues.
      expect(server.loads).toBe(loadsBefore);

      // Typing afterwards saves cleanly over the reloaded version.
      session.setContent('Laptop version + phone');
      await session.flush();
      await harness.engine.flush();
      await until(session, (s) => s.status === 'saved');
      expect(server.content).toBe('Laptop version + phone');
    } finally {
      session.dispose();
      await harness.cleanup();
    }
  });

  it('Save local copy as Note keeps the newest draft, including edits queued after the conflicted save', async () => {
    const { harness, server, session } = await setup();
    try {
      await conflictWithTrailingSave(harness, server, session);

      await session.saveLocalCopyAsNote();
      expect(session.getSnapshot()).toMatchObject({ content: 'Laptop version', conflict: null, status: 'saved' });
      await harness.engine.flush();
      expect(server.createdNotes.map((note) => note.content)).toEqual(['Phone draft two']);
      expect(server.content).toBe('Laptop version');
      expect(harness.engine.getSnapshot().counts.total).toBe(0);
    } finally {
      session.dispose();
      await harness.cleanup();
    }
  });

  it('keeps a refused save visible as failed while the User keeps typing, and blocks Save as Note', async () => {
    const { harness, server, session } = await setup();
    try {
      await session.load();
      server.rejectSaves = true;
      session.setContent('Too much');
      await session.flush();
      await harness.engine.flush();
      const failed = await until(session, (s) => s.status === 'failed');
      expect(failed.error).toBeTruthy();

      session.setContent('Too much, and more');
      expect(session.getSnapshot()).toMatchObject({ status: 'failed', error: failed.error });
      await expect(session.saveAsNote()).resolves.toEqual({ kind: 'skipped', reason: 'failed' });
      expect(server.createdNotes).toEqual([]);
    } finally {
      session.dispose();
      await harness.cleanup();
    }
  });

  it('shows the queued text when it lands while the first load is still reading the server', async () => {
    const { harness, server, session } = await setup();
    try {
      await session.load();
      server.online = false;
      session.setContent('Written offline');
      await session.flush();
      await harness.engine.flush();
      session.dispose();

      // Relaunch: the read returns the old text, but the queued save lands meanwhile.
      server.online = true;
      const staleRead = { content: server.content, etag: server.etag };
      const relaunched = createScratchpadSession({
        engine: harness.engine,
        stagingStore: harness.notesStagingStore,
        transport: {
          load: async () => {
            await harness.engine.flush({ ignoreBackoff: true });
            return staleRead;
          },
        },
      });
      try {
        await relaunched.load();
        expect(server.content).toBe('Written offline');
        expect(relaunched.getSnapshot()).toMatchObject({ content: 'Written offline', status: 'saved' });
      } finally {
        relaunched.dispose();
      }
    } finally {
      await harness.cleanup();
    }
  });

  it('skips Save as Note for an empty Scratchpad', async () => {
    const { harness, session } = await setup('');
    try {
      await session.load();
      await expect(session.saveAsNote()).resolves.toEqual({ kind: 'skipped', reason: 'empty' });
      expect(harness.engine.getSnapshot().counts.total).toBe(0);
    } finally {
      session.dispose();
      await harness.cleanup();
    }
  });

  it('opens instantaneously from cache.db even when online, 3-way merges non-overlapping early edits, and writes live saves straight through to cache.db (#1331)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-scratchpad-instant-'));
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(dir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const harness = await createNotesQueueHarness({ cacheStore });
    const server = installServer(harness, 'Top\nMiddle\nBottom (laptop)');
    server.etag = '"s2"';
    const timers = manualTimers();
    const cache = createCacheScratchpadOfflineCache(cacheStore);
    await cache.write({ content: 'Top\nMiddle\nBottom', etag: '"s1"' });

    let releaseLoad: (() => void) | undefined;
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    const session = createScratchpadSession({
      engine: harness.engine,
      stagingStore: harness.notesStagingStore,
      cache,
      timers,
      transport: {
        load: async () => {
          await loadGate;
          return server.transport.load();
        },
      },
    });
    try {
      // Opens immediately from cache.db without waiting on the gated server read.
      await session.load();
      expect(session.getSnapshot()).toMatchObject({
        loadState: 'ready',
        content: 'Top\nMiddle\nBottom',
        status: 'saved',
      });

      // User edits Top line BEFORE background reconciliation returns.
      session.setContent('Top (phone)\nMiddle\nBottom');
      expect(session.getSnapshot().status).toBe('dirty');

      // Release server read -> silently 3-way merges without conflict and saves merged content.
      releaseLoad?.();
      await until(session, (s) => s.content === 'Top (phone)\nMiddle\nBottom (laptop)');
      expect(session.getSnapshot().conflict).toBeNull();

      timers.fire();
      await until(session, (s) => s.status === 'syncing' || s.status === 'saved');
      await harness.engine.flush();
      await until(session, (s) => s.status === 'saved');
      expect(server.content).toBe('Top (phone)\nMiddle\nBottom (laptop)');

      // Confirmed save wrote straight through to cache.db.
      const cachedAfter = await cache.read();
      expect(cachedAfter).toMatchObject({
        content: 'Top (phone)\nMiddle\nBottom (laptop)',
        etag: '"s3"',
      });
    } finally {
      releaseLoad?.();
      session.dispose();
      await harness.cleanup();
      await cacheStore.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('opens the conflict compare view on online cache-open reconciliation when both sides edited the same line (#1331)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-scratchpad-conflict-'));
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(dir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const harness = await createNotesQueueHarness({ cacheStore });
    const server = installServer(harness, 'Top (laptop)\nBottom');
    server.etag = '"s2"';
    const timers = manualTimers();
    const cache = createCacheScratchpadOfflineCache(cacheStore);
    await cache.write({ content: 'Top\nBottom', etag: '"s1"' });

    let releaseLoad: (() => void) | undefined;
    const loadGate = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    const session = createScratchpadSession({
      engine: harness.engine,
      stagingStore: harness.notesStagingStore,
      cache,
      timers,
      transport: {
        load: async () => {
          await loadGate;
          return server.transport.load();
        },
      },
    });
    try {
      await session.load();
      expect(session.getSnapshot().content).toBe('Top\nBottom');

      session.setContent('Top (phone)\nBottom');
      releaseLoad?.();

      const conflicted = await until(session, (s) => s.conflict !== null);
      expect(conflicted.status).toBe('conflict');
      expect(conflicted.conflict).toMatchObject({
        serverContent: 'Top (laptop)\nBottom',
        localContent: 'Top (phone)\nBottom',
        serverEtag: '"s2"',
      });
    } finally {
      releaseLoad?.();
      session.dispose();
      await harness.cleanup();
      await cacheStore.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('updates open Scratchpad text immediately when a queued offline save 3-way merges on replay (#1331)', async () => {
    const { harness, server, session } = await setup('Top\nMiddle\nBottom');
    try {
      await session.load();
      server.online = false;
      session.setContent('Top (phone)\nMiddle\nBottom');
      await session.flush();
      await harness.engine.flush();
      expect(session.getSnapshot().status).toBe('syncing');

      // Another device edited Bottom while phone was offline.
      server.content = 'Top\nMiddle\nBottom (laptop)';
      server.etag = '"s2"';
      server.online = true;

      await harness.engine.flush({ ignoreBackoff: true });
      await until(session, (s) => s.status === 'saved');
      expect(server.content).toBe('Top (phone)\nMiddle\nBottom (laptop)');
      expect(session.getSnapshot().content).toBe('Top (phone)\nMiddle\nBottom (laptop)');
      expect(session.getSnapshot().conflict).toBeNull();
    } finally {
      session.dispose();
      await harness.cleanup();
    }
  });

  it('3-way merges a late pre-adopt debounced keystroke in Scratchpad and runs queued follow-up refresh + throwOnError (H2, L1, L2)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-scratchpad-pre-adopt-'));
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(dir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const harness = await createNotesQueueHarness({ cacheStore });
    const server = installServer(harness, 'Top\nMiddle\nBottom (laptop)');
    server.etag = '"s2"';
    const timers = manualTimers();
    const cache = createCacheScratchpadOfflineCache(cacheStore);
    await cache.write({ content: 'Top\nMiddle\nBottom', etag: '"s1"' });

    let releaseFirstLoad: (() => void) | undefined;
    let loadCalls = 0;
    const firstLoadGate = new Promise<void>((resolve) => {
      releaseFirstLoad = resolve;
    });
    const session = createScratchpadSession({
      engine: harness.engine,
      stagingStore: harness.notesStagingStore,
      cache,
      timers,
      transport: {
        load: async () => {
          loadCalls += 1;
          if (loadCalls === 1) await firstLoadGate;
          return server.transport.load();
        },
      },
    });
    try {
      await session.load();
      const preAdoptRev = session.getSnapshot().revision;
      expect(session.getSnapshot().content).toBe('Top\nMiddle\nBottom');

      // A second refresh arrives mid-read (L2): it must queue a follow-up read.
      const secondRefresh = session.refresh();
      releaseFirstLoad?.();
      await secondRefresh;
      expect(loadCalls).toBe(2);
      expect(session.getSnapshot().content).toBe('Top\nMiddle\nBottom (laptop)');
      expect(session.getSnapshot().revision).toBeGreaterThan(preAdoptRev);

      // Now a late debounced keystroke arrives tagged with `preAdoptRev` (H2):
      // it must 3-way merge with the adopted remote lines instead of overwriting them!
      session.setContent('Top (phone)\nMiddle\nBottom', preAdoptRev);
      expect(session.getSnapshot().content).toBe('Top (phone)\nMiddle\nBottom (laptop)');
      timers.fire();
      await harness.engine.flush();
      await until(session, (s) => s.status === 'saved');
      expect(server.content).toBe('Top (phone)\nMiddle\nBottom (laptop)');

      // `refresh({ throwOnError: true })` propagates network failure (L1).
      server.online = false;
      await expect(session.refresh({ throwOnError: true })).rejects.toThrow(/Network/);
    } finally {
      releaseFirstLoad?.();
      session.dispose();
      await harness.cleanup();
      await cacheStore.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('useScratchpadSession', () => {
  it('gives Notes and Workbench the same live Scratchpad and refreshes on SSE scratchpad changes', async () => {
    const harness = await createNotesQueueHarness();
    const server = installServer(harness, 'Shared text');
    const stateListeners = new Set<SyncEngineListener>();
    const eventListeners = new Set<SyncEngineEventListener>();
    const syncEngine = {
      getSnapshot: (): SyncEngineSnapshot => ({
        cursor: '1',
        sseState: 'connected',
        lastSyncAt: null,
        reachability: { status: 'online', lastReachableAt: null, reason: null },
        retryAttempt: 0,
        lastError: null,
      }),
      subscribe: (listener: SyncEngineListener) => {
        stateListeners.add(listener);
        return () => stateListeners.delete(listener);
      },
      subscribeEvents: (listener: SyncEngineEventListener) => {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
    };
    const apiClient = {
      GET: async () => ({
        response: new Response(null, { status: 200 }),
        data: { content: server.content, etag: server.etag },
      }),
    } as unknown as OutpostApiClient;
    const options = {
      apiClient,
      engine: harness.engine,
      stagingStore: harness.notesStagingStore,
      syncEngine,
    };
    try {
      const notes = await renderHook(() => useScratchpadSession(options));
      const workbench = await renderHook(() => useScratchpadSession(options));
      await waitFor(() => expect(notes.result.current.snapshot.loadState).toBe('ready'));
      expect(workbench.result.current.session).toBe(notes.result.current.session);

      // Remote device updates Scratchpad and emits SSE item.changed -> refreshes live!
      server.content = 'Updated on laptop';
      server.etag = '"s2"';
      await act(async () => {
        const ev: SyncEngineEvent = {
          event: 'item.changed',
          data: JSON.stringify({ pillar: 'notes', resource_type: 'scratchpad', resource_id: 'scratchpad', op: 'upsert' }),
          payload: { pillar: 'notes', resource_type: 'scratchpad', resource_id: 'scratchpad', op: 'upsert' },
        };
        for (const listener of eventListeners) listener(ev);
      });
      await waitFor(() => expect(notes.result.current.snapshot.content).toBe('Updated on laptop'));
      expect(workbench.result.current.snapshot.content).toBe('Updated on laptop');

      await act(async () => {
        notes.result.current.session!.setContent('Typed in Notes');
      });
      expect(workbench.result.current.snapshot.content).toBe('Typed in Notes');

      // Closing the last editor queues the unsaved text right away.
      await notes.unmount();
      await workbench.unmount();
      await waitFor(() => expect(server.content).toBe('Typed in Notes'));
      notes.result.current.session!.dispose();
    } finally {
      await harness.cleanup();
    }
  });
});
