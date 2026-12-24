import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APIError } from '../api/result';
import type { WorkspaceEventDispatcher } from '../realtime/dispatcher';
import type { NoteDocument, NoteRenameResult, NoteSaveResult } from './api';
import type { NoteDraft } from './note-recovery';
import {
  createNoteSession,
  type CreateNoteParams,
  type NoteSession,
  type NoteSessionConnectivity,
  type NoteSessionConnectivityCallbacks,
  type NoteSessionRecoveryStorage,
  type NoteSessionTimers,
  type NoteSessionTransport,
} from './note-session';
import { createNoteSessionRegistry } from './note-session-registry';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDoc(overrides: Partial<NoteDocument> = {}): NoteDocument {
  const content = overrides.content ?? '# Project Plan\n\nInitial text';
  return {
    id: 'note-1',
    parent_id: 'folder-1',
    name: 'Project Plan.md',
    title: 'Project Plan',
    path: '/Notes/Project Plan.md',
    content,
    etag: '"etag-1"',
    modified_at: '2026-12-05T10:00:00Z',
    size_bytes: new TextEncoder().encode(content).length,
    in_note_folder: true,
    ...overrides,
  };
}

function makeSaveResult(doc: NoteDocument, overrides: Partial<NoteSaveResult> = {}): NoteSaveResult {
  const { content: _content, ...rest } = doc;
  return { ...rest, ...overrides };
}

function makeRenameResult(doc: NoteDocument, overrides: Partial<NoteRenameResult> = {}): NoteRenameResult {
  const { content: _content, ...rest } = doc;
  return { ...rest, ...overrides };
}

function conflictError(detail = 'This note changed in storage.'): APIError {
  return new APIError(412, 'version_conflict', detail);
}

function createTestHarness(options: {
  itemID?: string;
  initialDoc?: NoteDocument | null;
  initialDraft?: NoteDraft;
  now?: () => Date;
  transport?: Partial<NoteSessionTransport>;
  recovery?: Partial<NoteSessionRecoveryStorage>;
} = {}) {
  const itemID = options.itemID ?? 'note-1';
  let storedDraft: NoteDraft | undefined = options.initialDraft;
  const draftWrites: Array<NoteDraft | undefined> = [];

  const getNote = vi.fn<NoteSessionTransport['getNote']>(async () => makeDoc());
  const saveNote = vi.fn<NoteSessionTransport['saveNote']>(async (_id, _content, etag) =>
    makeSaveResult(makeDoc({ etag: `${etag}-next` })),
  );
  const renameNote = vi.fn<NoteSessionTransport['renameNote']>(async (_id, name) =>
    makeRenameResult(makeDoc({
      name,
      title: name.replace(/\.md$/i, ''),
      path: `/Notes/${name}`,
      etag: '"etag-renamed"',
    })),
  );
  const createNote = vi.fn<NoteSessionTransport['createNote']>(async (params: CreateNoteParams) =>
    makeDoc({
      id: 'note-created',
      parent_id: params.parentID ?? '',
      name: params.name ?? 'Recovered.md',
      title: (params.name ?? 'Recovered.md').replace(/\.md$/i, ''),
      path: params.parentID ? `/Notes/${params.name ?? 'Recovered.md'}` : `/${params.name ?? 'Recovered.md'}`,
      content: params.content ?? '',
      etag: '"etag-created"',
    }),
  );

  const transport: NoteSessionTransport = {
    getNote: options.transport?.getNote ?? getNote,
    saveNote: options.transport?.saveNote ?? saveNote,
    renameNote: options.transport?.renameNote ?? renameNote,
    createNote: options.transport?.createNote ?? createNote,
  };

  const readDraft = vi.fn<NoteSessionRecoveryStorage['readDraft']>(async () => storedDraft);
  const writeDraft = vi.fn<NoteSessionRecoveryStorage['writeDraft']>(async (entry) => {
    storedDraft = entry;
    draftWrites.push(entry);
  });
  const recovery: NoteSessionRecoveryStorage = {
    readDraft: options.recovery?.readDraft ?? readDraft,
    writeDraft: options.recovery?.writeDraft ?? writeDraft,
  };

  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const timers: NoteSessionTimers = {
    setTimeout(callback, delayMs) {
      const handle = setTimeout(() => {
        activeTimers.delete(handle);
        callback();
      }, delayMs);
      activeTimers.add(handle);
      return handle;
    },
    clearTimeout(handle) {
      const timerHandle = handle as ReturnType<typeof setTimeout>;
      activeTimers.delete(timerHandle);
      clearTimeout(timerHandle);
    },
    now: options.now ?? (() => new Date(2026, 11, 5, 9, 7)),
  };

  const connectivitySubscribers = new Set<NoteSessionConnectivityCallbacks>();
  let connectivitySubscribeCount = 0;
  const connectivity: NoteSessionConnectivity = {
    subscribe(callbacks) {
      connectivitySubscribeCount += 1;
      connectivitySubscribers.add(callbacks);
      return () => {
        connectivitySubscribers.delete(callbacks);
      };
    },
  };

  const refreshSubscribers = new Set<{ itemID: string; onRefresh: (reconnect: boolean) => void }>();
  let refreshSubscribeCount = 0;
  const subscribeRefresh = (targetItemID: string, onRefresh: (reconnect: boolean) => void) => {
    refreshSubscribeCount += 1;
    const entry = { itemID: targetItemID, onRefresh };
    refreshSubscribers.add(entry);
    return () => {
      refreshSubscribers.delete(entry);
    };
  };

  let idempotencyCounter = 0;
  const newIdempotencyKey = vi.fn(() => `idem-${++idempotencyCounter}`);
  const onListsChanged = vi.fn();

  const session: NoteSession = createNoteSession({
    itemID,
    initialDoc: options.initialDoc,
    transport,
    recovery,
    timers,
    connectivity,
    subscribeRefresh,
    onListsChanged,
    newIdempotencyKey,
  });
  cleanups.push(() => session.dispose());

  async function open(doc?: NoteDocument) {
    if (doc) getNote.mockResolvedValueOnce(doc);
    session.start();
    await vi.advanceTimersByTimeAsync(50);
  }

  return {
    session,
    open,
    getNote,
    saveNote,
    renameNote,
    createNote,
    readDraft,
    writeDraft,
    draftWrites,
    getStoredDraft: () => storedDraft,
    setStoredDraft: (entry: NoteDraft | undefined) => { storedDraft = entry; },
    activeTimerCount: () => activeTimers.size,
    connectivitySubscribers,
    getConnectivitySubscribeCount: () => connectivitySubscribeCount,
    refreshSubscribers,
    getRefreshSubscribeCount: () => refreshSubscribeCount,
    emitOnline: () => { for (const sub of [...connectivitySubscribers]) sub.onOnline(); },
    emitOffline: () => { for (const sub of [...connectivitySubscribers]) sub.onOffline(); },
    emitHidden: () => { for (const sub of [...connectivitySubscribers]) sub.onHidden(); },
    emitRefresh: (reconnect: boolean, targetItemID = itemID) => {
      for (const sub of [...refreshSubscribers]) {
        if (sub.itemID === targetItemID) sub.onRefresh(reconnect);
      }
    },
    newIdempotencyKey,
    onListsChanged,
  };
}

const cleanups: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
  vi.useRealTimers();
});

describe('NoteSession — loading and debounced autosave', () => {
  it('loads on start, debounces recovery and autosave, and resets saved status', async () => {
    const doc = makeDoc();
    const harness = createTestHarness();
    const listener = vi.fn();
    harness.session.subscribe(listener);

    const initialSnapshot = harness.session.getSnapshot();
    expect(initialSnapshot.loading).toBe('opening');
    expect(harness.session.getSnapshot()).toBe(initialSnapshot);

    await harness.open(doc);

    expect(harness.getNote).toHaveBeenCalledTimes(1);
    expect(harness.session.getSnapshot().loading).toBe('ready');
    expect(harness.session.getSnapshot().doc).toEqual(doc);
    expect(harness.session.getSnapshot().source).toEqual({ content: doc.content, revision: 1 });
    expect(harness.session.dirty()).toBe(false);
    expect(harness.session.getSnapshot().isDirty).toBe(false);

    // Rapid edits debounce both local recovery (150ms) and autosave (450ms).
    harness.session.onChange('First draft');
    await vi.advanceTimersByTimeAsync(100);
    harness.session.onChange('Second draft');

    expect(harness.writeDraft).not.toHaveBeenCalled();
    expect(harness.saveNote).not.toHaveBeenCalled();
    expect(harness.session.dirty()).toBe(true);
    expect(harness.session.getSnapshot().isDirty).toBe(true);
    expect(harness.session.getSnapshot().status).toBe('dirty');
    expect(harness.session.getSnapshot().local).toBe('pending');

    await vi.advanceTimersByTimeAsync(150);
    expect(harness.writeDraft).toHaveBeenCalledTimes(1);
    expect(harness.getStoredDraft()?.content).toBe('Second draft');
    expect(harness.session.getSnapshot().local).toBe('stored');
    expect(harness.saveNote).not.toHaveBeenCalled();

    harness.saveNote.mockResolvedValueOnce(makeSaveResult(makeDoc({ etag: '"etag-2"' })));
    await vi.advanceTimersByTimeAsync(300);

    expect(harness.saveNote).toHaveBeenCalledTimes(1);
    expect(harness.saveNote).toHaveBeenCalledWith('note-1', 'Second draft', '"etag-1"');
    expect(harness.session.dirty()).toBe(false);
    expect(harness.session.getSnapshot().doc?.etag).toBe('"etag-2"');
    expect(harness.session.getSnapshot().doc?.content).toBe('Second draft');
    expect(harness.session.getSnapshot().status).toBe('saved');
    expect(harness.getStoredDraft()).toBeUndefined();
    expect(harness.onListsChanged).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2000);
    expect(harness.session.getSnapshot().status).toBe('idle');
    expect(listener).toHaveBeenCalled();
  });

  it('saves follow-up edits with the new ETag when edits arrive mid-save', async () => {
    const harness = createTestHarness();
    await harness.open(makeDoc());

    const firstSave = createDeferred<NoteSaveResult>();
    const secondSave = createDeferred<NoteSaveResult>();
    harness.saveNote
      .mockReturnValueOnce(firstSave.promise)
      .mockReturnValueOnce(secondSave.promise);

    harness.session.onChange('Edit 1');
    await vi.advanceTimersByTimeAsync(450);
    expect(harness.saveNote).toHaveBeenCalledWith('note-1', 'Edit 1', '"etag-1"');
    expect(harness.session.getSnapshot().status).toBe('saving');

    // Type again before Save #1 completes: flushSave loops immediately with the new ETag.
    harness.session.onChange('Edit 1 + Edit 2');
    firstSave.resolve(makeSaveResult(makeDoc({ etag: '"etag-2"' })));
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.session.dirty()).toBe(true);
    expect(harness.saveNote).toHaveBeenCalledTimes(2);
    expect(harness.saveNote).toHaveBeenNthCalledWith(2, 'note-1', 'Edit 1 + Edit 2', '"etag-2"');
    expect(harness.session.getSnapshot().status).toBe('saving');

    secondSave.resolve(makeSaveResult(makeDoc({ etag: '"etag-3"' })));
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.session.dirty()).toBe(false);
    expect(harness.session.getSnapshot().doc?.etag).toBe('"etag-3"');
    expect(harness.session.getSnapshot().status).toBe('saved');
  });

  it('debounces a follow-up save with the new ETag when edits arrive mid-overwrite', async () => {
    const harness = createTestHarness();
    await harness.open(makeDoc());

    const serverLatest = makeDoc({ content: 'Remote version', etag: '"etag-remote"' });
    harness.saveNote.mockRejectedValueOnce(conflictError());
    harness.getNote.mockResolvedValueOnce(serverLatest);
    harness.session.onChange('Override v1');
    await vi.advanceTimersByTimeAsync(500);

    const overwriteSave = createDeferred<NoteSaveResult>();
    harness.saveNote
      .mockReturnValueOnce(overwriteSave.promise)
      .mockResolvedValueOnce(makeSaveResult(makeDoc({ etag: '"etag-final"' })));

    const overwritePromise = harness.session.overwrite(serverLatest.etag);
    harness.session.onChange('Override v2');
    overwriteSave.resolve(makeSaveResult(makeDoc({ etag: '"etag-after-overwrite"' })));
    await overwritePromise;

    expect(harness.session.dirty()).toBe(true);
    expect(harness.session.getSnapshot().status).toBe('dirty');

    await vi.advanceTimersByTimeAsync(450);
    expect(harness.saveNote).toHaveBeenNthCalledWith(3, 'note-1', 'Override v2', '"etag-after-overwrite"');
    expect(harness.session.dirty()).toBe(false);
    expect(harness.session.getSnapshot().doc?.etag).toBe('"etag-final"');
  });

  it('cancels autosave if user reverts back to base content and flushes pending recovery on hide', async () => {
    const doc = makeDoc();
    const harness = createTestHarness();
    await harness.open(doc);

    harness.session.onChange('Temporary change');
    // Hide before 150ms recovery timer fires: flushes recovery immediately.
    harness.emitHidden();
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.getStoredDraft()?.content).toBe('Temporary change');

    // Revert back to original base content before autosave fires.
    harness.session.onChange(doc.content);
    await vi.advanceTimersByTimeAsync(500);

    expect(harness.saveNote).not.toHaveBeenCalled();
    expect(harness.session.dirty()).toBe(false);
    expect(harness.getStoredDraft()).toBeUndefined();
  });

  it('handles drive_indexing and transient open errors, retrying until ready', async () => {
    const harness = createTestHarness();
    harness.getNote
      .mockRejectedValueOnce(new APIError(503, 'drive_indexing', 'Indexing files…'))
      .mockResolvedValueOnce(makeDoc());

    harness.session.start();
    await vi.advanceTimersByTimeAsync(50);

    expect(harness.session.getSnapshot().loading).toBe('indexing');
    expect(harness.session.getSnapshot().offline).toBe(true);

    await vi.advanceTimersByTimeAsync(2000);
    expect(harness.session.getSnapshot().loading).toBe('ready');
    expect(harness.session.getSnapshot().offline).toBe(false);
    expect(harness.session.getSnapshot().doc?.id).toBe('note-1');
  });

  it('reports local draft write failures and ignores stale storage revisions', async () => {
    const firstWrite = createDeferred<void>();
    const harness = createTestHarness();
    await harness.open(makeDoc());

    harness.writeDraft.mockReturnValueOnce(firstWrite.promise);
    harness.session.onChange('First');
    await vi.advanceTimersByTimeAsync(150);

    // Second edit bumps storageRevision before firstWrite rejects.
    harness.writeDraft.mockResolvedValueOnce(undefined);
    harness.session.onChange('Second');
    firstWrite.reject(new Error('Quota exceeded'));
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.session.getSnapshot().local).toBe('pending');

    await vi.advanceTimersByTimeAsync(150);
    expect(harness.session.getSnapshot().local).toBe('stored');

    // A non-stale write failure sets local to 'failed'.
    harness.writeDraft.mockRejectedValueOnce(new Error('Blocked'));
    harness.session.onChange('Third');
    await vi.advanceTimersByTimeAsync(150);
    expect(harness.session.getSnapshot().local).toBe('failed');
  });
});

describe('NoteSession — operation mutex, abortable reads, serialized flushSave, and rename', () => {
  it('aborts an in-flight refresh read when a write operation starts and re-queues refresh after', async () => {
    const harness = createTestHarness();
    await harness.open(makeDoc());

    let capturedSignal: AbortSignal | undefined;
    const inflightRead = createDeferred<NoteDocument>();
    harness.getNote.mockImplementationOnce((_id, signal) => {
      capturedSignal = signal;
      return inflightRead.promise;
    });

    harness.emitRefresh(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    // Start save while read is in flight: read must abort synchronously.
    harness.saveNote.mockResolvedValueOnce(makeSaveResult(makeDoc({ etag: '"etag-2"' })));
    harness.getNote.mockResolvedValueOnce(makeDoc({ content: 'Updated text', etag: '"etag-2"' }));

    harness.session.onChange('Updated text');
    await harness.session.flushSave();

    expect(capturedSignal?.aborted).toBe(true);
    expect(harness.saveNote).toHaveBeenCalledTimes(1);

    // Late resolution of aborted read must be ignored; queued refresh runs after 50ms.
    inflightRead.resolve(makeDoc({ content: 'Stale read', etag: '"etag-old"' }));
    await vi.advanceTimersByTimeAsync(50);

    expect(harness.getNote).toHaveBeenCalledTimes(3);
    expect(harness.session.draft()).toBe('Updated text');
  });

  it('serializes concurrent flushSave calls for navigation blocking without duplicate retries on failure', async () => {
    const harness = createTestHarness();
    await harness.open(makeDoc());

    const firstSave = createDeferred<NoteSaveResult>();
    const secondSave = createDeferred<NoteSaveResult>();
    harness.saveNote
      .mockReturnValueOnce(firstSave.promise)
      .mockReturnValueOnce(secondSave.promise);

    harness.session.onChange('Draft A');
    const flush1 = harness.session.flushSave();
    // Second caller (e.g. router nav blocker) calls flushSave while Save #1 is active.
    const flush2 = harness.session.flushSave();

    let flush2Settled = false;
    void flush2.then(() => { flush2Settled = true; });

    // Edit again while Save #1 is in flight.
    harness.session.onChange('Draft B');
    firstSave.resolve(makeSaveResult(makeDoc({ etag: '"etag-2"' })));
    await vi.advanceTimersByTimeAsync(0);

    // Neither flush should resolve until Draft B finishes saving too.
    expect(flush2Settled).toBe(false);
    expect(harness.saveNote).toHaveBeenCalledTimes(2);
    expect(harness.saveNote).toHaveBeenNthCalledWith(2, 'note-1', 'Draft B', '"etag-2"');

    secondSave.resolve(makeSaveResult(makeDoc({ etag: '"etag-3"' })));
    await Promise.all([flush1, flush2]);

    expect(flush2Settled).toBe(true);
    expect(harness.session.dirty()).toBe(false);
    expect(harness.session.pending()).toBe(false);

    // On a 500 failure, concurrent flushSave callers both settle with dirty=true and NO duplicate retry.
    const failedSave = createDeferred<NoteSaveResult>();
    harness.saveNote.mockReturnValueOnce(failedSave.promise);
    harness.session.onChange('Draft C');

    const failFlush1 = harness.session.flushSave();
    const failFlush2 = harness.session.flushSave();
    failedSave.reject(new APIError(500, 'internal', 'Server error'));
    await Promise.all([failFlush1, failFlush2]);

    expect(harness.saveNote).toHaveBeenCalledTimes(3);
    expect(harness.session.dirty()).toBe(true);
    expect(harness.session.getSnapshot().error).toBe('Server error');

    // A subsequent explicit retry succeeds.
    harness.saveNote.mockResolvedValueOnce(makeSaveResult(makeDoc({ etag: '"etag-4"' })));
    await harness.session.flushSave();
    expect(harness.saveNote).toHaveBeenCalledTimes(4);
    expect(harness.session.dirty()).toBe(false);
    expect(harness.session.getSnapshot().error).toBe('');
  });

  it('waits for an in-flight save before renaming, updates link notices, and handles rewritten content', async () => {
    const harness = createTestHarness();
    await harness.open(makeDoc());

    const saveDeferred = createDeferred<NoteSaveResult>();
    harness.saveNote.mockReturnValueOnce(saveDeferred.promise);
    harness.renameNote.mockResolvedValueOnce(makeRenameResult(
      makeDoc({ name: 'Roadmap.md', title: 'Roadmap', path: '/Notes/Roadmap.md', etag: '"etag-3"' }),
      {
        content: '# Roadmap\n\nSelf-link updated',
        link_updates: { updated: 2, skipped: 1 },
      },
    ));

    harness.session.onChange('Before rename');
    const savePromise = harness.session.flushSave();
    const renamePromise = harness.session.rename('Roadmap.md');

    expect(harness.renameNote).not.toHaveBeenCalled();

    saveDeferred.resolve(makeSaveResult(makeDoc({ etag: '"etag-2"' })));
    const renamed = await renamePromise;
    await savePromise;

    expect(renamed).toBe(true);
    expect(harness.renameNote).toHaveBeenCalledWith('note-1', 'Roadmap.md', '"etag-2"');
    expect(harness.session.getSnapshot().doc?.name).toBe('Roadmap.md');
    expect(harness.session.draft()).toBe('# Roadmap\n\nSelf-link updated');
    expect(harness.session.getSnapshot().source.revision).toBe(2);
    expect(harness.session.getSnapshot().notice).toBe('Updated 2 links. Skipped 1 link.');

    await vi.advanceTimersByTimeAsync(4000);
    expect(harness.session.getSnapshot().notice).toBe('');
  });

  it('rethrows validation errors from rename without entering conflict or offline state', async () => {
    const harness = createTestHarness();
    await harness.open(makeDoc());

    harness.renameNote.mockRejectedValueOnce(new APIError(409, 'already_exists', 'A note with that name exists.'));

    await expect(harness.session.rename('Existing.md')).rejects.toThrow('A note with that name exists.');
    expect(harness.session.getSnapshot().problem).toBeNull();
    expect(harness.session.getSnapshot().offline).toBe(false);
  });

  it('routes rename 412, 404, and disconnect failures into conflict, missing, and offline states', async () => {
    const harness = createTestHarness();
    await harness.open(makeDoc());

    // 412 conflict on rename with overlapping edits -> immediately surfaces populated conflict.
    const latestDoc = makeDoc({ content: 'Remote change', etag: '"etag-remote"' });
    harness.session.onChange('Local draft before rename');
    harness.renameNote.mockRejectedValueOnce(conflictError());
    harness.getNote.mockResolvedValueOnce(latestDoc);

    await expect(harness.session.rename('Renamed.md')).resolves.toBe(false);
    expect(harness.session.getSnapshot().problem).toEqual({ kind: 'conflict', latest: latestDoc });

    // Clear conflict via reloadLatest, then test 404 missing on rename.
    harness.getNote.mockResolvedValueOnce(latestDoc);
    await harness.session.reloadLatest();
    harness.renameNote.mockRejectedValueOnce(new APIError(404, 'not_found', 'Not found'));
    harness.getNote.mockRejectedValueOnce(new APIError(404, 'not_found', 'Not found'));

    await expect(harness.session.rename('Missing.md')).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(harness.session.getSnapshot().problem).toEqual({ kind: 'missing' });

    // Note reappears, then rename hits network disconnect -> enters offline and retries.
    harness.getNote.mockResolvedValueOnce(latestDoc);
    harness.emitRefresh(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(harness.session.getSnapshot().problem).toBeNull();

    harness.renameNote.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(harness.session.rename('Offline.md')).resolves.toBe(false);
    expect(harness.session.getSnapshot().offline).toBe(true);
  });
});

describe('NoteSession — 412 conflict paths and recovery actions', () => {
  it('handles 412 conflict and resolves via reloadLatest', async () => {
    const harness = createTestHarness();
    await harness.open(makeDoc());

    const serverLatest = makeDoc({ content: 'Remote version', etag: '"etag-remote"' });
    harness.saveNote.mockRejectedValueOnce(conflictError());
    harness.getNote.mockResolvedValueOnce(serverLatest);

    harness.session.onChange('Local edits');
    await vi.advanceTimersByTimeAsync(450);

    // 412 immediately fetches latest and runs 3-way merge before surfacing conflict.
    expect(harness.session.getSnapshot().problem).toEqual({ kind: 'conflict', latest: serverLatest });
    expect(harness.getStoredDraft()?.conflicted).toBe(true);
    expect(harness.session.getSnapshot().comparisonDraft).toBe('Local edits');

    // Editing while conflicted updates comparisonDraft and does NOT autosave.
    harness.session.onChange('Local edits + more');
    expect(harness.session.getSnapshot().comparisonDraft).toBe('Local edits + more');
    await vi.advanceTimersByTimeAsync(1000);
    expect(harness.saveNote).toHaveBeenCalledTimes(1);

    // Reload latest discards local edits and clears recovery storage.
    harness.getNote.mockResolvedValueOnce(serverLatest);
    const ok = await harness.session.reloadLatest();
    expect(ok).toBe(true);
    expect(harness.session.getSnapshot().problem).toBeNull();
    expect(harness.session.draft()).toBe('Remote version');
    expect(harness.session.getSnapshot().source).toEqual({ content: 'Remote version', revision: 2 });
    expect(harness.session.dirty()).toBe(false);
    expect(harness.getStoredDraft()).toBeUndefined();
  });

  it('handles 412 conflict and resolves via overwrite with latest ETag', async () => {
    const harness = createTestHarness();
    await harness.open(makeDoc());

    const serverLatest = makeDoc({ content: 'Remote version', etag: '"etag-remote"' });
    harness.saveNote.mockRejectedValueOnce(conflictError());
    harness.getNote.mockResolvedValueOnce(serverLatest);

    harness.session.onChange('My authoritative draft');
    await vi.advanceTimersByTimeAsync(500);
    expect(harness.session.getSnapshot().problem).toEqual({ kind: 'conflict', latest: serverLatest });

    harness.saveNote.mockResolvedValueOnce(makeSaveResult(makeDoc({ etag: '"etag-overwritten"' })));
    await harness.session.overwrite(serverLatest.etag);

    expect(harness.saveNote).toHaveBeenLastCalledWith('note-1', 'My authoritative draft', '"etag-remote"');
    expect(harness.session.getSnapshot().problem).toBeNull();
    expect(harness.session.dirty()).toBe(false);
    expect(harness.session.getSnapshot().doc?.etag).toBe('"etag-overwritten"');
    expect(harness.session.getSnapshot().status).toBe('saved');
    expect(harness.getStoredDraft()).toBeUndefined();
  });

  it('creates a conflict copy with sanitized timestamped name, reuses idempotency key on retry, and falls back to root on missing parent', async () => {
    const doc = makeDoc({
      parent_id: 'folder-deleted',
      title: 'Q4: Plan/Review?',
      name: 'Q4 Plan.md',
    });
    const harness = createTestHarness({ now: () => new Date(2026, 11, 5, 9, 7) });
    await harness.open(doc);

    const serverLatest = makeDoc({ ...doc, content: 'Remote version', etag: '"etag-remote"' });
    harness.saveNote.mockRejectedValueOnce(conflictError());
    harness.getNote.mockResolvedValueOnce(serverLatest);

    harness.session.onChange('Conflicting local draft');
    await vi.advanceTimersByTimeAsync(500);

    // First attempt fails with a transient 500: draft stays open with attempt persisted.
    harness.createNote.mockRejectedValueOnce(new APIError(500, 'internal', 'Temporary error'));
    const failed = await harness.session.createRecovery('copy');
    expect(failed).toBeUndefined();
    expect(harness.session.getSnapshot().error).toBe('Temporary error');
    expect(harness.createNote).toHaveBeenCalledWith({
      parentID: 'folder-deleted',
      name: 'Q4_ Plan_Review_ (conflict 2026-12-05 09-07).md',
      driveDestination: true,
      autoNumber: true,
      idempotencyKey: 'idem-1',
      content: 'Conflicting local draft',
    });

    // Retry reuses idem-1; parent folder now returns 404 -> falls back to root with fresh idem-2.
    const createdDoc = makeDoc({
      id: 'note-copy',
      parent_id: '',
      name: 'Q4_ Plan_Review_ (conflict 2026-12-05 09-07).md',
      path: '/Q4_ Plan_Review_ (conflict 2026-12-05 09-07).md',
      content: 'Conflicting local draft',
    });
    harness.createNote
      .mockRejectedValueOnce(new APIError(404, 'not_found', 'Folder gone'))
      .mockResolvedValueOnce(createdDoc);

    const created = await harness.session.createRecovery('copy');
    expect(created).toEqual(createdDoc);
    expect(harness.createNote).toHaveBeenNthCalledWith(2, expect.objectContaining({
      parentID: 'folder-deleted',
      idempotencyKey: 'idem-1',
    }));
    expect(harness.createNote).toHaveBeenNthCalledWith(3, expect.objectContaining({
      parentID: undefined,
      idempotencyKey: 'idem-2',
      autoNumber: true,
    }));
    expect(harness.session.dirty()).toBe(false);
    expect(harness.session.getSnapshot().problem).toBeNull();
    expect(harness.getStoredDraft()).toBeUndefined();
  });

  it('does not fall back to root for recreate when original parent is missing, and keeps newer edits open if user types during copy', async () => {
    const doc = makeDoc({ parent_id: 'folder-gone', name: 'Original.md', title: 'Original' });
    const harness = createTestHarness();
    await harness.open(doc);

    // Note disappears from storage while dirty.
    harness.session.onChange('Unsaved work');
    harness.saveNote.mockRejectedValueOnce(new APIError(404, 'not_found', 'Not found'));
    harness.getNote.mockRejectedValueOnce(new APIError(404, 'not_found', 'Not found'));
    await vi.advanceTimersByTimeAsync(500);
    expect(harness.session.getSnapshot().problem).toEqual({ kind: 'missing' });

    // Recreate must NOT fall back to root when parent is missing.
    harness.createNote.mockRejectedValueOnce(new APIError(404, 'not_found', 'Parent folder missing'));
    const recreated = await harness.session.createRecovery('recreate');
    expect(recreated).toBeUndefined();
    expect(harness.createNote).toHaveBeenCalledTimes(1);
    expect(harness.session.getSnapshot().error).toBe('Parent folder missing');

    // Copy succeeds while user types additional edits mid-flight -> keeps newer edits open.
    const copyDeferred = createDeferred<NoteDocument>();
    harness.createNote.mockReturnValueOnce(copyDeferred.promise);
    const copyPromise = harness.session.createRecovery('copy');
    await vi.advanceTimersByTimeAsync(0);
    harness.session.onChange('Unsaved work + extra paragraph');
    copyDeferred.resolve(makeDoc({ id: 'note-copy', path: '/Notes/Original (recovered).md', content: 'Unsaved work' }));

    const result = await copyPromise;
    expect(result).toBeUndefined();
    expect(harness.session.draft()).toBe('Unsaved work + extra paragraph');
    expect(harness.session.getSnapshot().notice).toBe('Saved /Notes/Original (recovered).md. Newer edits are still open.');
  });
});

describe('NoteSession — dropped-response commit detection', () => {
  it('acknowledges a committed save whose response dropped without announcing external update or false conflict', async () => {
    const harness = createTestHarness();
    await harness.open(makeDoc());

    // Network drops after server committed 'Committed content'.
    harness.saveNote.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    harness.session.onChange('Committed content');
    await vi.advanceTimersByTimeAsync(450);

    expect(harness.session.getSnapshot().offline).toBe(true);
    expect(harness.getStoredDraft()?.attemptedSave).toBe('Committed content');

    // Storage returns the committed version on retry.
    const committedDoc = makeDoc({ content: 'Committed content', etag: '"etag-committed"' });
    harness.getNote.mockResolvedValueOnce(committedDoc);
    await vi.advanceTimersByTimeAsync(2000);

    expect(harness.session.getSnapshot().offline).toBe(false);
    expect(harness.session.getSnapshot().problem).toBeNull();
    expect(harness.session.dirty()).toBe(false);
    expect(harness.session.getSnapshot().doc?.etag).toBe('"etag-committed"');
    expect(harness.session.getSnapshot().notice).toBe('');
    expect(harness.getStoredDraft()).toBeUndefined();
  });

  it('keeps newer offline edits on top of a dropped-response commit and saves them on reconnect', async () => {
    const harness = createTestHarness();
    await harness.open(makeDoc());

    harness.saveNote.mockRejectedValueOnce(new APIError(502, 'bad_gateway', 'Bad gateway'));
    harness.session.onChange('Committed part 1');
    await vi.advanceTimersByTimeAsync(450);
    expect(harness.session.getSnapshot().offline).toBe(true);

    // User keeps typing while offline.
    harness.session.onChange('Committed part 1 + part 2');

    const committedDoc = makeDoc({ content: 'Committed part 1', etag: '"etag-2"' });
    harness.getNote.mockResolvedValueOnce(committedDoc);
    harness.saveNote.mockResolvedValueOnce(makeSaveResult(makeDoc({ etag: '"etag-3"' })));

    await vi.advanceTimersByTimeAsync(2000);
    expect(harness.session.getSnapshot().problem).toBeNull();
    expect(harness.session.getSnapshot().offline).toBe(false);

    // Resumed autosave writes part 2 against the newly acknowledged ETag.
    await vi.advanceTimersByTimeAsync(450);
    expect(harness.saveNote).toHaveBeenNthCalledWith(2, 'note-1', 'Committed part 1 + part 2', '"etag-2"');
    expect(harness.session.dirty()).toBe(false);
  });

  it('stays dirty when user reverts back to old base after a dropped save response', async () => {
    const doc = makeDoc();
    const harness = createTestHarness();
    await harness.open(doc);

    harness.saveNote.mockRejectedValueOnce(new TypeError('Network lost'));
    harness.session.onChange('Possibly committed');
    await vi.advanceTimersByTimeAsync(450);

    // Reverting back to old base.content must remain dirty because server may have committed 'Possibly committed'.
    harness.session.onChange(doc.content);
    expect(harness.session.dirty()).toBe(true);

    // On reconnect, server did commit 'Possibly committed' -> user's reverted text saves on top of it.
    harness.getNote.mockResolvedValueOnce(makeDoc({ content: 'Possibly committed', etag: '"etag-2"' }));
    harness.saveNote.mockResolvedValueOnce(makeSaveResult(makeDoc({ etag: '"etag-3"' })));
    await vi.advanceTimersByTimeAsync(2000);
    await vi.advanceTimersByTimeAsync(450);

    expect(harness.saveNote).toHaveBeenNthCalledWith(2, 'note-1', doc.content, '"etag-2"');
    expect(harness.session.dirty()).toBe(false);
  });
});

describe('NoteSession — external SSE move, edit, and delete signals', () => {
  it('follows external moves and renames for both clean and dirty notes without dropping local edits', async () => {
    const harness = createTestHarness();
    const initial = makeDoc();
    await harness.open(initial);

    // Move while clean.
    const movedClean = makeDoc({
      parent_id: 'folder-2',
      path: '/Notes/Archive/Project Plan.md',
      etag: '"etag-moved-1"',
    });
    harness.getNote.mockResolvedValueOnce(movedClean);
    harness.emitRefresh(false);
    await vi.advanceTimersByTimeAsync(50);

    expect(harness.session.getSnapshot().doc?.path).toBe('/Notes/Archive/Project Plan.md');
    expect(harness.session.getSnapshot().notice).toBe('Moved to /Notes/Archive/Project Plan.md');

    // External server rename (name, title, and path all change) while dirty -> preserves draft and saves against new ETag.
    harness.session.onChange('Local edit during rename');
    const renamedExternally = makeDoc({
      parent_id: 'folder-3',
      name: 'Q4 Roadmap.md',
      title: 'Q4 Roadmap',
      path: '/Notes/Projects/Q4 Roadmap.md',
      etag: '"etag-renamed-2"',
    });
    harness.getNote.mockResolvedValueOnce(renamedExternally);
    harness.saveNote.mockResolvedValueOnce(makeSaveResult(makeDoc({ ...renamedExternally, etag: '"etag-saved"' })));

    harness.emitRefresh(false);
    await vi.advanceTimersByTimeAsync(50);

    expect(harness.session.getSnapshot().doc?.name).toBe('Q4 Roadmap.md');
    expect(harness.session.getSnapshot().doc?.title).toBe('Q4 Roadmap');
    expect(harness.session.getSnapshot().doc?.path).toBe('/Notes/Projects/Q4 Roadmap.md');
    expect(harness.session.getSnapshot().problem).toBeNull();
    expect(harness.session.getSnapshot().notice).toBe('Moved to /Notes/Projects/Q4 Roadmap.md');
    expect(harness.session.draft()).toBe('Local edit during rename');

    await vi.advanceTimersByTimeAsync(450);
    expect(harness.saveNote).toHaveBeenCalledWith('note-1', 'Local edit during rename', '"etag-renamed-2"');
  });

  it('adopts external content edits when clean and surfaces conflict on validated reconnect when dirty', async () => {
    const harness = createTestHarness();
    await harness.open(makeDoc());

    // External content edit while clean.
    const updated = makeDoc({ content: 'Edited elsewhere', etag: '"etag-2"' });
    harness.getNote.mockResolvedValueOnce(updated);
    harness.emitRefresh(false);
    await vi.advanceTimersByTimeAsync(50);

    expect(harness.session.draft()).toBe('Edited elsewhere');
    expect(harness.session.getSnapshot().source).toEqual({ content: 'Edited elsewhere', revision: 2 });
    expect(harness.session.getSnapshot().notice).toBe('Updated from storage');

    // Dirty note + reconnect refresh with different remote content -> immediate conflict.
    harness.session.onChange('My local edits');
    const remoteDiverged = makeDoc({ content: 'Remote diverged', etag: '"etag-3"' });
    harness.getNote.mockResolvedValueOnce(remoteDiverged);
    harness.emitRefresh(true);
    await vi.advanceTimersByTimeAsync(50);

    expect(harness.session.getSnapshot().problem).toEqual({ kind: 'conflict', latest: remoteDiverged });
    expect(harness.session.getSnapshot().comparisonDraft).toBe('My local edits');
  });

  it('reconciles external delete for both clean and dirty notes', async () => {
    const harness = createTestHarness();
    await harness.open(makeDoc());

    // Delete while clean.
    harness.getNote.mockRejectedValueOnce(new APIError(404, 'not_found', 'Deleted'));
    harness.emitRefresh(false);
    await vi.advanceTimersByTimeAsync(50);

    expect(harness.session.getSnapshot().problem).toEqual({ kind: 'missing' });
    expect(harness.session.dirty()).toBe(false);
    expect(harness.session.getSnapshot().source.revision).toBe(2);

    // Note reappears, user edits, then note is deleted again while dirty.
    harness.getNote.mockResolvedValueOnce(makeDoc({ etag: '"etag-restored"' }));
    harness.emitRefresh(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(harness.session.getSnapshot().problem).toBeNull();

    harness.session.onChange('Important unsaved notes');
    harness.getNote.mockRejectedValueOnce(new APIError(404, 'not_found', 'Deleted again'));
    harness.emitRefresh(false);
    await vi.advanceTimersByTimeAsync(50);

    expect(harness.session.getSnapshot().problem).toEqual({ kind: 'missing' });
    expect(harness.session.dirty()).toBe(true);
    expect(harness.session.draft()).toBe('Important unsaved notes');
  });
});

describe('NoteSession — offline recovery and connectivity transitions', () => {
  it('restores an unsaved local draft while offline and autosaves it once connectivity returns', async () => {
    const baseDoc = makeDoc();
    const harness = createTestHarness({
      initialDraft: {
        base: baseDoc,
        content: 'Recovered offline text',
        conflicted: false,
      },
    });

    harness.getNote.mockRejectedValueOnce(new TypeError('Offline'));
    harness.session.start();
    await vi.advanceTimersByTimeAsync(50);

    expect(harness.session.getSnapshot().loading).toBe('ready');
    expect(harness.session.getSnapshot().offline).toBe(true);
    expect(harness.session.getSnapshot().local).toBe('stored');
    expect(harness.session.draft()).toBe('Recovered offline text');
    expect(harness.session.getSnapshot().source).toEqual({ content: 'Recovered offline text', revision: 1 });
    expect(harness.session.dirty()).toBe(true);

    // Browser online event triggers reconnect refresh; storage still has baseDoc -> saves recovered draft.
    harness.getNote.mockResolvedValueOnce(baseDoc);
    harness.saveNote.mockResolvedValueOnce(makeSaveResult(makeDoc({ etag: '"etag-2"' })));

    harness.emitOnline();
    await vi.advanceTimersByTimeAsync(50);
    expect(harness.session.getSnapshot().offline).toBe(false);

    await vi.advanceTimersByTimeAsync(450);
    expect(harness.saveNote).toHaveBeenCalledWith('note-1', 'Recovered offline text', '"etag-1"');
    expect(harness.session.dirty()).toBe(false);
    expect(harness.getStoredDraft()).toBeUndefined();
  });

  it('detects conflict when restoring a local draft against a note that changed remotely', async () => {
    const baseDoc = makeDoc();
    const remoteDoc = makeDoc({ content: 'Changed on another device', etag: '"etag-2"' });
    const harness = createTestHarness({
      initialDraft: {
        base: baseDoc,
        content: 'Recovered local edits',
        conflicted: false,
      },
    });

    await harness.open(remoteDoc);

    expect(harness.session.getSnapshot().problem).toEqual({ kind: 'conflict', latest: remoteDoc });
    expect(harness.session.draft()).toBe('Recovered local edits');
    expect(harness.session.getSnapshot().comparisonDraft).toBe('Recovered local edits');
    expect(harness.getStoredDraft()?.conflicted).toBe(true);
  });

  it('pauses autosave on browser offline event and validates on online event', async () => {
    const harness = createTestHarness();
    await harness.open(makeDoc());

    harness.session.onChange('Offline edit');
    harness.emitOffline();

    expect(harness.session.getSnapshot().offline).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(harness.saveNote).not.toHaveBeenCalled();

    harness.getNote.mockResolvedValueOnce(makeDoc());
    harness.saveNote.mockResolvedValueOnce(makeSaveResult(makeDoc({ etag: '"etag-2"' })));
    harness.emitOnline();
    await vi.advanceTimersByTimeAsync(50 + 450);

    expect(harness.session.getSnapshot().offline).toBe(false);
    expect(harness.saveNote).toHaveBeenCalledWith('note-1', 'Offline edit', '"etag-1"');
  });
});

describe('NoteSession — StrictMode lifecycle and dispose cancellation races', () => {
  it('makes start and dispose idempotent and survives StrictMode double-mount cleanly', async () => {
    const harness = createTestHarness();

    // Calling dispose before start is a no-op.
    harness.session.dispose();
    expect(harness.getConnectivitySubscribeCount()).toBe(0);

    // Calling start twice subscribes once.
    harness.session.start();
    harness.session.start();
    expect(harness.getConnectivitySubscribeCount()).toBe(1);
    expect(harness.getRefreshSubscribeCount()).toBe(1);
    expect(harness.connectivitySubscribers.size).toBe(1);
    expect(harness.refreshSubscribers.size).toBe(1);

    // StrictMode unmount: cleans up subscriptions and timers.
    harness.session.dispose();
    harness.session.dispose();
    expect(harness.connectivitySubscribers.size).toBe(0);
    expect(harness.refreshSubscribers.size).toBe(0);
    expect(harness.activeTimerCount()).toBe(0);

    // StrictMode remount on the same NoteSession instance works normally.
    harness.getNote.mockResolvedValueOnce(makeDoc());
    harness.session.start();
    expect(harness.connectivitySubscribers.size).toBe(1);
    expect(harness.refreshSubscribers.size).toBe(1);

    await vi.advanceTimersByTimeAsync(50);
    expect(harness.session.getSnapshot().loading).toBe('ready');
    expect(harness.session.getSnapshot().doc?.id).toBe('note-1');
  });

  it('aborts in-flight reads on dispose and ignores late-resolving promises even after restart', async () => {
    const harness = createTestHarness();

    let firstSignal: AbortSignal | undefined;
    const firstRead = createDeferred<NoteDocument>();
    harness.getNote.mockImplementationOnce((_id, signal) => {
      firstSignal = signal;
      return firstRead.promise;
    });

    harness.session.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(firstSignal?.aborted).toBe(false);

    // Dispose aborts the first read synchronously.
    harness.session.dispose();
    expect(firstSignal?.aborted).toBe(true);
    expect(harness.activeTimerCount()).toBe(0);

    // Restart session (StrictMode remount), then resolve the stale first read late.
    const secondRead = createDeferred<NoteDocument>();
    harness.getNote.mockReturnValueOnce(secondRead.promise);
    harness.session.start();
    await vi.advanceTimersByTimeAsync(50);

    firstRead.resolve(makeDoc({ content: 'Stale from disposed run', etag: '"etag-stale"' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.session.getSnapshot().doc).toBeNull();
    expect(harness.session.getSnapshot().loading).toBe('opening');

    const freshDoc = makeDoc({ content: 'Fresh from active run', etag: '"etag-fresh"' });
    secondRead.resolve(freshDoc);
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.session.getSnapshot().doc).toEqual(freshDoc);
    expect(harness.session.draft()).toBe('Fresh from active run');
  });

  it('clears all timers, flushes pending recovery draft, and ignores late save resolutions after dispose', async () => {
    const harness = createTestHarness();
    await harness.open(makeDoc());

    const inflightSave = createDeferred<NoteSaveResult>();
    harness.saveNote.mockReturnValueOnce(inflightSave.promise);

    harness.session.onChange('Saving edit');
    await vi.advanceTimersByTimeAsync(450);
    expect(harness.session.pending()).toBe(true);

    // Queue another edit so recoveryTimer is active when dispose runs.
    harness.session.onChange('Last keystroke before unmount');

    const listener = vi.fn();
    harness.session.subscribe(listener);
    const snapshotBeforeDispose = harness.session.getSnapshot();

    harness.session.dispose();

    // Pending recovery draft is flushed to storage, all timers are cleared.
    expect(harness.getStoredDraft()?.content).toBe('Last keystroke before unmount');
    expect(harness.activeTimerCount()).toBe(0);
    expect(harness.session.pending()).toBe(false);

    // Late resolution of in-flight save must not mutate snapshot, notify listeners, or schedule timers.
    inflightSave.resolve(makeSaveResult(makeDoc({ etag: '"etag-late"' })));
    await vi.advanceTimersByTimeAsync(5000);

    expect(harness.session.getSnapshot()).toBe(snapshotBeforeDispose);
    expect(listener).not.toHaveBeenCalled();
    expect(harness.onListsChanged).not.toHaveBeenCalled();
    expect(harness.activeTimerCount()).toBe(0);
  });

  it('resets working and saving state cleanly if restarted after disposal mid-save', async () => {
    const harness = createTestHarness();
    await harness.open(makeDoc());

    const inflightSave = createDeferred<NoteSaveResult>();
    harness.saveNote.mockReturnValueOnce(inflightSave.promise);

    harness.session.onChange('Mid-save edit');
    await vi.advanceTimersByTimeAsync(450);
    expect(harness.session.getSnapshot().working).toBe(true);
    expect(harness.session.getSnapshot().status).toBe('saving');

    harness.session.dispose();
    harness.getNote.mockResolvedValueOnce(makeDoc());
    harness.session.start();

    expect(harness.session.getSnapshot().working).toBe(false);
    expect(harness.session.getSnapshot().status).toBe('idle');

    // Late rejection from the disposed run must not affect the restarted run.
    inflightSave.reject(new APIError(500, 'internal', 'Late failure'));
    await vi.advanceTimersByTimeAsync(50);

    expect(harness.session.getSnapshot().error).toBe('');
    expect(harness.session.getSnapshot().working).toBe(false);
  });

  it('clears transient saved status and notices when restarted after dispose cleared their timers', async () => {
    const harness = createTestHarness();
    await harness.open(makeDoc());

    // Trigger both a saved status (2000ms timer) and an external move notice (4000ms timer).
    const movedDoc = makeDoc({ path: '/Notes/Moved/Project Plan.md', etag: '"etag-2"' });
    harness.saveNote.mockResolvedValueOnce(makeSaveResult(makeDoc({ etag: '"etag-save"' })));
    harness.session.onChange('Saved content');
    await vi.advanceTimersByTimeAsync(450);
    expect(harness.session.getSnapshot().status).toBe('saved');

    harness.getNote.mockResolvedValueOnce({ ...movedDoc, content: 'Saved content' });
    harness.emitRefresh(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(harness.session.getSnapshot().notice).toBe('Moved to /Notes/Moved/Project Plan.md');

    // Dispose clears both timers; restarting resets sticky transient status and notice.
    harness.session.dispose();
    harness.getNote.mockResolvedValueOnce({ ...movedDoc, content: 'Saved content' });
    harness.session.start();

    expect(harness.session.getSnapshot().status).toBe('idle');
    expect(harness.session.getSnapshot().notice).toBe('');
  });

  it('tracks live draftContent and draftOrigin across onChange, adopt, and discard', async () => {
    const harness = createTestHarness();
    await harness.open(makeDoc({ content: 'Initial' }));

    expect(harness.session.getSnapshot().draftContent).toBe('Initial');
    expect(harness.session.getSnapshot().draftOrigin).toBeNull();

    harness.session.onChange('Edited from workbench', 'workbench-editor');
    expect(harness.session.getSnapshot().draftContent).toBe('Edited from workbench');
    expect(harness.session.getSnapshot().draftOrigin).toBe('workbench-editor');

    harness.session.onChange('Edited from notes', 'notes-editor');
    expect(harness.session.getSnapshot().draftContent).toBe('Edited from notes');
    expect(harness.session.getSnapshot().draftOrigin).toBe('notes-editor');

    await harness.session.discard();
    expect(harness.session.getSnapshot().draftContent).toBe('Initial');
    expect(harness.session.getSnapshot().draftOrigin).toBeNull();
    expect(harness.session.dirty()).toBe(false);
  });

  it('validates immediately inside flushSave when a reconnect validation timer is pending', async () => {
    const harness = createTestHarness();
    const initial = makeDoc({ content: 'Initial', etag: '"etag-1"' });
    await harness.open(initial);

    harness.session.onChange('Edited before reconnect', 'workbench');
    // Reconnect triggers requestRefresh(true) with 50ms delay (validate=true, validating=false).
    harness.emitRefresh(true);

    harness.getNote.mockResolvedValueOnce(initial);
    harness.saveNote.mockResolvedValueOnce(makeSaveResult(makeDoc({ content: 'Edited before reconnect', etag: '"etag-2"' })));

    await harness.session.flushSave();
    expect(harness.getNote).toHaveBeenCalledTimes(2);
    expect(harness.saveNote).toHaveBeenCalledWith('note-1', 'Edited before reconnect', '"etag-1"');
    expect(harness.session.dirty()).toBe(false);
  });

  it('preserves required note metadata on partial saves while clearing omitted optional folder fields', async () => {
    const harness = createTestHarness();
    const initial = makeDoc({
      title: 'Launch plan',
      name: 'Launch plan.md',
      path: 'Notes/Work/Launch plan.md',
      parent_id: 'itm_work',
      note_folder_id: 'itm_root',
      rel_path: 'Work/Launch plan.md',
      in_note_folder: true,
      content: 'Initial body',
      etag: '"etag-1"',
    });
    await harness.open(initial);

    harness.session.onChange('Updated body', 'editor');
    harness.saveNote.mockResolvedValueOnce({
      id: 'note-1',
      etag: '"etag-2"',
      in_note_folder: false,
    } as unknown as NoteSaveResult);

    await harness.session.flushSave();
    const doc = harness.session.getSnapshot().doc;
    expect(doc).toEqual(
      expect.objectContaining({
        id: 'note-1',
        title: 'Launch plan',
        name: 'Launch plan.md',
        path: 'Notes/Work/Launch plan.md',
        in_note_folder: false,
        content: 'Updated body',
        etag: '"etag-2"',
      }),
    );
    expect(doc?.parent_id).toBeUndefined();
    expect(doc?.note_folder_id).toBeUndefined();
    expect(doc?.rel_path).toBeUndefined();
  });

  it('suppresses autosave and flushSave while readOnly is enabled', async () => {
    const harness = createTestHarness({
      initialDraft: {
        base: makeDoc({ content: 'Server copy', etag: '"etag-1"' }),
        content: 'Stale local draft',
        conflicted: false,
      },
    });
    harness.session.setReadOnly(true);
    await harness.open(makeDoc({ content: 'Server copy', etag: '"etag-1"' }));

    await vi.advanceTimersByTimeAsync(1000);
    await harness.session.flushSave();
    expect(harness.saveNote).not.toHaveBeenCalled();
  });
});

describe('createNoteSessionRegistry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createRegistryHarness() {
    let createdCount = 0;
    const harnesses = new Map<string, {
      session: NoteSession;
      getNote: ReturnType<typeof vi.fn<NoteSessionTransport['getNote']>>;
      saveNote: ReturnType<typeof vi.fn<NoteSessionTransport['saveNote']>>;
    }>();

    const registry = createNoteSessionRegistry((userID, itemID, hooks) => {
      createdCount += 1;
      const key = `${userID}\0${itemID}`;
      let currentEtag = '"etag-1"';
      let currentContent = 'Initial scratchpad';
      let saveSeq = 1;
      let storedDraft: NoteDraft | undefined;

      const getNote = vi.fn<NoteSessionTransport['getNote']>(async () =>
        makeDoc({ id: itemID, content: currentContent, etag: currentEtag }),
      );
      const saveNote = vi.fn<NoteSessionTransport['saveNote']>(async (_id, content, etag) => {
        if (etag !== currentEtag) {
          throw conflictError('Stale ETag');
        }
        saveSeq += 1;
        currentEtag = `"etag-${saveSeq}"`;
        currentContent = content;
        return makeSaveResult(makeDoc({ id: itemID, content, etag: currentEtag }));
      });
      const renameNote = vi.fn<NoteSessionTransport['renameNote']>(async (_id, name) =>
        makeRenameResult(makeDoc({ id: itemID, name, title: name.replace(/\.md$/i, '') })),
      );
      const createNote = vi.fn<NoteSessionTransport['createNote']>(async (params) =>
        makeDoc({ id: 'created', name: params.name ?? 'Created.md', content: params.content ?? '' }),
      );

      const session = createNoteSession({
        itemID,
        transport: { getNote, saveNote, renameNote, createNote },
        recovery: {
          readDraft: async () => storedDraft,
          writeDraft: async (entry) => {
            storedDraft = entry;
          },
        },
        timers: {
          setTimeout: (cb, ms) => setTimeout(cb, ms),
          clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        },
        subscribeRefresh: hooks.subscribeRefresh,
        onListsChanged: hooks.onListsChanged,
        newIdempotencyKey: () => `key-${saveSeq}`,
      });

      harnesses.set(key, { session, getNote, saveNote });
      return session;
    });

    return {
      registry,
      getCreatedCount: () => createdCount,
      harnessFor: (userID: string, itemID: string) => harnesses.get(`${userID}\0${itemID}`)!,
    };
  }

  function makeFakeDispatcher(userID: string) {
    const subscribers = new Map<string, Set<(reconnect: boolean) => void>>();
    const dispatcher = {
      userID,
      subscribeNoteRefresh: vi.fn((itemID: string, onRefresh: (reconnect: boolean) => void) => {
        let set = subscribers.get(itemID);
        if (!set) {
          set = new Set();
          subscribers.set(itemID, set);
        }
        set.add(onRefresh);
        return () => {
          set?.delete(onRefresh);
        };
      }),
    } as unknown as WorkspaceEventDispatcher;
    return {
      dispatcher,
      subscriberCount: (itemID: string) => subscribers.get(itemID)?.size ?? 0,
      emit: (itemID: string, reconnect = false) => {
        for (const cb of subscribers.get(itemID) ?? []) cb(reconnect);
      },
    };
  }

  it('shares a single NoteSession keyed by (userID, itemID) with live sync and zero 412 conflicts', async () => {
    const env = createRegistryHarness();
    const notesListsChanged = vi.fn();
    const workbenchListsChanged = vi.fn();

    const notesLease = env.registry.acquire('user-a', 'scratch-1', { onListsChanged: notesListsChanged });
    const workbenchLease = env.registry.acquire('user-a', 'scratch-1', { onListsChanged: workbenchListsChanged });
    const otherUserLease = env.registry.acquire('user-b', 'scratch-1');
    const otherNoteLease = env.registry.acquire('user-a', 'note-2');

    expect(workbenchLease.entry.session).toBe(notesLease.entry.session);
    expect(otherUserLease.entry.session).not.toBe(notesLease.entry.session);
    expect(otherNoteLease.entry.session).not.toBe(notesLease.entry.session);
    expect(env.getCreatedCount()).toBe(3);
    expect(env.registry.refCount('user-a', 'scratch-1')).toBe(2);

    await vi.advanceTimersByTimeAsync(50);
    const shared = notesLease.entry.session;
    const h = env.harnessFor('user-a', 'scratch-1');
    expect(h.getNote).toHaveBeenCalledTimes(1);

    // Alternating edits from Workbench and Notes share one ETag and one IndexedDB recovery writer.
    shared.onChange('From workbench', 'workbench');
    expect(shared.getSnapshot().draftContent).toBe('From workbench');
    expect(shared.getSnapshot().draftOrigin).toBe('workbench');

    await vi.advanceTimersByTimeAsync(450);
    expect(shared.getSnapshot().problem).toBeNull();
    expect(shared.getSnapshot().doc?.etag).toBe('"etag-2"');
    expect(notesListsChanged).toHaveBeenCalledTimes(1);
    expect(workbenchListsChanged).toHaveBeenCalledTimes(1);

    shared.onChange('From workbench + notes', 'notes');
    expect(shared.getSnapshot().draftContent).toBe('From workbench + notes');
    expect(shared.getSnapshot().draftOrigin).toBe('notes');

    await vi.advanceTimersByTimeAsync(450);
    expect(shared.getSnapshot().problem).toBeNull();
    expect(shared.getSnapshot().doc?.etag).toBe('"etag-3"');
    expect(h.saveNote).toHaveBeenCalledTimes(2);
    expect(h.saveNote).toHaveBeenNthCalledWith(1, 'scratch-1', 'From workbench', '"etag-1"');
    expect(h.saveNote).toHaveBeenNthCalledWith(2, 'scratch-1', 'From workbench + notes', '"etag-2"');

    notesLease.release();
    workbenchLease.release();
    otherUserLease.release();
    otherNoteLease.release();
  });

  it('flushes pending debounced edits on Workbench close without disposing while Notes remains mounted, and hands over SSE dispatcher', async () => {
    const env = createRegistryHarness();
    const wbDisp = makeFakeDispatcher('user-a');
    const notesDisp = makeFakeDispatcher('user-a');
    const notesListsChanged = vi.fn();

    const wbLease = env.registry.acquire('user-a', 'scratch-1', { dispatcher: wbDisp.dispatcher });
    const notesLease = env.registry.acquire('user-a', 'scratch-1', {
      dispatcher: notesDisp.dispatcher,
      onListsChanged: notesListsChanged,
    });
    await vi.advanceTimersByTimeAsync(50);

    const shared = wbLease.entry.session;
    const h = env.harnessFor('user-a', 'scratch-1');
    expect(wbDisp.subscriberCount('scratch-1')).toBe(1);
    expect(notesDisp.subscriberCount('scratch-1')).toBe(0);

    // Edit in Workbench and close immediately BEFORE the 450ms autosave debounce fires.
    shared.onChange('Typed right before closing workbench', 'workbench');
    expect(h.saveNote).not.toHaveBeenCalled();

    wbLease.release({ flush: true });

    // Session stays alive for Notes, hands SSE subscription over to Notes' dispatcher, and flushes immediately.
    expect(env.registry.refCount('user-a', 'scratch-1')).toBe(1);
    expect(wbDisp.subscriberCount('scratch-1')).toBe(0);
    expect(notesDisp.subscriberCount('scratch-1')).toBe(1);

    await vi.advanceTimersByTimeAsync(0);
    expect(h.saveNote).toHaveBeenCalledTimes(1);
    expect(h.saveNote).toHaveBeenCalledWith('scratch-1', 'Typed right before closing workbench', '"etag-1"');
    expect(shared.getSnapshot().doc?.etag).toBe('"etag-2"');
    expect(notesListsChanged).toHaveBeenCalledTimes(1);

    notesLease.release();
    expect(env.registry.has('user-a', 'scratch-1')).toBe(false);
  });

  it('drains pending debounced edits on final unmount before disposing and allows reattaching mid-drain', async () => {
    const env = createRegistryHarness();
    const listsChanged = vi.fn();
    const lease1 = env.registry.acquire('user-a', 'scratch-1', { onListsChanged: listsChanged });
    await vi.advanceTimersByTimeAsync(50);

    const shared = lease1.entry.session;
    const h = env.harnessFor('user-a', 'scratch-1');
    const deferredSave = createDeferred<NoteSaveResult>();
    vi.mocked(h.saveNote).mockReturnValueOnce(deferredSave.promise);

    // Edit and immediately unmount the last consumer before debounce fires.
    shared.onChange('Last second note', 'workbench');
    lease1.release({ flush: true });

    // Still registered while draining so an in-flight save finishes and notifies query invalidation.
    expect(env.registry.refCount('user-a', 'scratch-1')).toBe(0);
    expect(env.registry.has('user-a', 'scratch-1')).toBe(true);
    expect(h.saveNote).toHaveBeenCalledTimes(1);

    // Reopen before the drain save resolves: reattaches to the SAME session and cancels disposal.
    const lease2 = env.registry.acquire('user-a', 'scratch-1', { onListsChanged: listsChanged });
    expect(lease2.entry.session).toBe(shared);
    expect(env.registry.refCount('user-a', 'scratch-1')).toBe(1);

    deferredSave.resolve(makeSaveResult(makeDoc({ id: 'scratch-1', content: 'Last second note', etag: '"etag-2"' })));
    await vi.advanceTimersByTimeAsync(0);

    expect(env.registry.has('user-a', 'scratch-1')).toBe(true);
    expect(shared.getSnapshot().doc?.etag).toBe('"etag-2"');
    expect(listsChanged).toHaveBeenCalledTimes(1);

    // Now make one more edit and unmount with nobody reattaching: flushes, invalidates, then disposes & removes.
    const deferredFinal = createDeferred<NoteSaveResult>();
    vi.mocked(h.saveNote).mockReturnValueOnce(deferredFinal.promise);
    shared.onChange('Final unmount flush', 'workbench');
    lease2.release({ flush: true });

    expect(env.registry.has('user-a', 'scratch-1')).toBe(true);
    deferredFinal.resolve(makeSaveResult(makeDoc({ id: 'scratch-1', content: 'Final unmount flush', etag: '"etag-3"' })));
    await vi.advanceTimersByTimeAsync(0);

    expect(listsChanged).toHaveBeenCalledTimes(2);
    expect(env.registry.has('user-a', 'scratch-1')).toBe(false);
  });

  it('handles React StrictMode double-mount cleanly on the same registry entry', async () => {
    const env = createRegistryHarness();
    const entry = env.registry.getOrCreate('user-a', 'scratch-1');
    const lease1 = env.registry.retain(entry);
    expect(env.registry.refCount('user-a', 'scratch-1')).toBe(1);

    // StrictMode unmount while clean disposes immediately.
    lease1.release({ flush: true });
    expect(env.registry.has('user-a', 'scratch-1')).toBe(false);

    // StrictMode remount re-retains the same entry cleanly and loads the note.
    const lease2 = env.registry.retain(entry);
    expect(env.registry.refCount('user-a', 'scratch-1')).toBe(1);
    expect(env.registry.has('user-a', 'scratch-1')).toBe(true);

    await vi.advanceTimersByTimeAsync(50);
    expect(entry.session.getSnapshot().loading).toBe('ready');
    expect(entry.session.getSnapshot().doc?.id).toBe('scratch-1');

    lease2.release();
    expect(env.registry.has('user-a', 'scratch-1')).toBe(false);
  });

  it('does not expose unretained getOrCreate entries in has() and bounds staging entries', () => {
    const env = createRegistryHarness();
    const staged = env.registry.getOrCreate('user-a', 'aborted-render');
    expect(env.registry.has('user-a', 'aborted-render')).toBe(false);
    expect(env.registry.refCount('user-a', 'aborted-render')).toBe(0);

    // Retaining promotes the staged entry to active.
    const lease = env.registry.retain(staged);
    expect(env.registry.has('user-a', 'aborted-render')).toBe(true);
    expect(env.registry.refCount('user-a', 'aborted-render')).toBe(1);

    lease.release();
    expect(env.registry.has('user-a', 'aborted-render')).toBe(false);
  });

  it('keeps cleanly loaded sessions warm in memory across unmount/remount and supports eviction', async () => {
    const env = createRegistryHarness();
    const lease1 = env.registry.acquire('user-a', 'note-warm');
    await vi.advanceTimersByTimeAsync(50);

    const session = lease1.entry.session;
    expect(session.getSnapshot().loading).toBe('ready');
    expect(session.getSnapshot().doc?.id).toBe('note-warm');

    lease1.release();
    expect(env.registry.has('user-a', 'note-warm')).toBe(false);
    expect(env.registry.refCount('user-a', 'note-warm')).toBe(0);
    expect(env.registry.peek('user-a', 'note-warm')?.session).toBe(session);

    // Reopening reuses the warm session synchronously with doc already ready (no Opening flash).
    const reusedEntry = env.registry.getOrCreate('user-a', 'note-warm');
    expect(reusedEntry.session).toBe(session);
    expect(reusedEntry.session.getSnapshot().loading).toBe('ready');
    expect(reusedEntry.session.getSnapshot().doc?.id).toBe('note-warm');

    const lease2 = env.registry.retain(reusedEntry);
    expect(env.registry.has('user-a', 'note-warm')).toBe(true);
    lease2.release();
    expect(env.registry.peek('user-a', 'note-warm')?.session).toBe(session);

    env.registry.evict('user-a', 'note-warm');
    expect(env.registry.peek('user-a', 'note-warm')).toBeUndefined();
    const freshEntry = env.registry.getOrCreate('user-a', 'note-warm');
    expect(freshEntry.session).not.toBe(session);
    expect(freshEntry.session.getSnapshot().loading).toBe('opening');
  });

  it('does not re-park an evicted session when another consumer releases later, and supports evictMatching', async () => {
    const env = createRegistryHarness();
    const leaseA = env.registry.acquire('user-a', 'note-shared');
    const leaseB = env.registry.acquire('user-a', 'note-shared');
    await vi.advanceTimersByTimeAsync(50);

    // Evict while leaseB is still active (e.g. Scratchpad holds it while Notes deletes it).
    env.registry.evict('user-a', 'note-shared');
    expect(env.registry.peek('user-a', 'note-shared')).toBeUndefined();
    leaseA.release();
    leaseB.release();
    expect(env.registry.peek('user-a', 'note-shared')).toBeUndefined();

    // evictMatching removes parked entries matching a folder predicate without touching others.
    const lease1 = env.registry.acquire('user-a', 'note-in-folder');
    const lease2 = env.registry.acquire('user-a', 'note-other');
    await vi.advanceTimersByTimeAsync(50);
    lease1.release();
    lease2.release();
    expect(env.registry.peek('user-a', 'note-in-folder')).toBeDefined();
    expect(env.registry.peek('user-a', 'note-other')).toBeDefined();

    env.registry.evictMatching('user-a', (entry) => entry.itemID === 'note-in-folder');
    expect(env.registry.peek('user-a', 'note-in-folder')).toBeUndefined();
    expect(env.registry.peek('user-a', 'note-other')).toBeDefined();
  });
});

describe('NoteSession — initialDoc cache-seed seam', () => {
  it('renders immediately as ready without an opening spinner and validates quietly in the background', async () => {
    const cached = makeDoc({ content: 'Line 1\nLine 2\nLine 3\n', etag: '"etag-1"' });
    const harness = createTestHarness({ initialDoc: cached });

    // Before start() or any network call, snapshot is already ready with cached content.
    const initial = harness.session.getSnapshot();
    expect(initial.loading).toBe('ready');
    expect(initial.doc).toEqual(cached);
    expect(initial.draftContent).toBe(cached.content);
    expect(initial.source).toEqual({ content: cached.content, revision: 1 });
    expect(initial.isDirty).toBe(false);

    // Server confirms identical bytes with refreshed metadata -> no editor reset (revision stays 1).
    const confirmed = makeDoc({ content: cached.content, etag: '"etag-1b"', modified_at: '2026-12-05T10:05:00Z' });
    await harness.open(confirmed);

    expect(harness.getNote).toHaveBeenCalledTimes(1);
    expect(harness.session.getSnapshot().doc).toEqual(confirmed);
    expect(harness.session.getSnapshot().source).toEqual({ content: cached.content, revision: 1 });
    expect(harness.session.getSnapshot().notice).toBe('');
  });

  it('quietly adopts newer server content on initial hydration without flashing Updated from storage', async () => {
    const cached = makeDoc({ content: 'Cached body\n', etag: '"etag-1"' });
    const latest = makeDoc({ content: 'Fresh server body\n', etag: '"etag-2"' });
    const harness = createTestHarness({ initialDoc: cached });

    await harness.open(latest);

    expect(harness.session.draft()).toBe('Fresh server body\n');
    expect(harness.session.getSnapshot().doc).toEqual(latest);
    expect(harness.session.getSnapshot().source).toEqual({ content: 'Fresh server body\n', revision: 2 });
    expect(harness.session.getSnapshot().notice).toBe('');

    // Subsequent external edits AFTER initial hydration still announce normally.
    const later = makeDoc({ content: 'Later SSE edit\n', etag: '"etag-3"' });
    harness.getNote.mockResolvedValueOnce(later);
    harness.emitRefresh(false);
    await vi.advanceTimersByTimeAsync(50);

    expect(harness.session.draft()).toBe('Later SSE edit\n');
    expect(harness.session.getSnapshot().notice).toBe('Updated from storage');
  });

  it('waits for initial validation when user types immediately on initialDoc, then auto-merges non-overlapping edits', async () => {
    const cached = makeDoc({ content: 'Section A\n\nSection B\n', etag: '"etag-1"' });
    const remote = makeDoc({ content: 'Section A\n\nSection B (remote)\n', etag: '"etag-2"' });
    const harness = createTestHarness({ initialDoc: cached });

    const initialRead = createDeferred<NoteDocument>();
    harness.getNote.mockReturnValueOnce(initialRead.promise);
    harness.saveNote.mockResolvedValueOnce(makeSaveResult(makeDoc({ etag: '"etag-3"' })));

    harness.session.start();
    // User edits line 1 immediately before the initial getNote even resolves.
    harness.session.onChange('Section A (local)\n\nSection B\n');
    await vi.advanceTimersByTimeAsync(500);

    // Must not PUT with stale cached ETag before initial validation completes.
    expect(harness.saveNote).not.toHaveBeenCalled();

    // Server responds with non-overlapping edit on Section B -> silent auto-merge + autosave.
    initialRead.resolve(remote);
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.session.getSnapshot().problem).toBeNull();
    expect(harness.session.draft()).toBe('Section A (local)\n\nSection B (remote)\n');
    expect(harness.session.getSnapshot().source).toEqual({
      content: 'Section A (local)\n\nSection B (remote)\n',
      revision: 2,
    });
    expect(harness.session.getSnapshot().doc?.etag).toBe('"etag-2"');

    await vi.advanceTimersByTimeAsync(450);
    expect(harness.saveNote).toHaveBeenCalledTimes(1);
    expect(harness.saveNote).toHaveBeenCalledWith(
      'note-1',
      'Section A (local)\n\nSection B (remote)\n',
      '"etag-2"',
    );
    expect(harness.session.dirty()).toBe(false);
  });

  it('stays ready offline when initialDoc is provided and restores persisted recovery drafts when user has not edited', async () => {
    const cached = makeDoc({ content: 'Cached offline\n\nTail\n', etag: '"etag-1"' });
    const harness = createTestHarness({
      initialDoc: cached,
      initialDraft: {
        base: cached,
        content: 'Recovered crash edit\n\nTail\n',
        conflicted: false,
      },
    });

    harness.getNote.mockRejectedValueOnce(new TypeError('Offline'));
    harness.session.start();
    await vi.advanceTimersByTimeAsync(50);

    expect(harness.session.getSnapshot().loading).toBe('ready');
    expect(harness.session.getSnapshot().offline).toBe(true);
    expect(harness.session.draft()).toBe('Recovered crash edit\n\nTail\n');
    expect(harness.session.dirty()).toBe(true);

    // On reconnect, remote edited Tail -> auto-merges cleanly with recovered draft.
    const remote = makeDoc({ content: 'Cached offline\n\nTail remote\n', etag: '"etag-2"' });
    harness.getNote.mockResolvedValueOnce(remote);
    harness.saveNote.mockResolvedValueOnce(makeSaveResult(makeDoc({ etag: '"etag-3"' })));

    harness.emitOnline();
    await vi.advanceTimersByTimeAsync(50);
    expect(harness.session.getSnapshot().problem).toBeNull();
    expect(harness.session.draft()).toBe('Recovered crash edit\n\nTail remote\n');

    await vi.advanceTimersByTimeAsync(450);
    expect(harness.saveNote).toHaveBeenCalledWith('note-1', 'Recovered crash edit\n\nTail remote\n', '"etag-2"');
    expect(harness.session.dirty()).toBe(false);
  });
});

describe('NoteSession — silent 3-way auto-merge vs overlapping conflicts', () => {
  it('silently auto-merges non-overlapping edits on 412 without ever flashing conflict state', async () => {
    const base = makeDoc({ content: 'Line 1\nLine 2\nLine 3\n', etag: '"etag-1"' });
    const remote = makeDoc({ content: 'Line 1\nLine 2\nLine 3 remote\n', etag: '"etag-2"' });
    const harness = createTestHarness();
    await harness.open(base);

    const seenProblems: Array<unknown> = [];
    harness.session.subscribe(() => {
      seenProblems.push(harness.session.getSnapshot().problem);
    });

    harness.saveNote
      .mockRejectedValueOnce(conflictError())
      .mockResolvedValueOnce(makeSaveResult(makeDoc({ etag: '"etag-3"' })));
    harness.getNote.mockResolvedValueOnce(remote);

    harness.session.onChange('Line 1 local\nLine 2\nLine 3\n');
    await vi.advanceTimersByTimeAsync(450);

    expect(seenProblems.every((p) => p === null)).toBe(true);
    expect(harness.session.getSnapshot().problem).toBeNull();
    expect(harness.session.draft()).toBe('Line 1 local\nLine 2\nLine 3 remote\n');
    expect(harness.session.getSnapshot().source).toEqual({
      content: 'Line 1 local\nLine 2\nLine 3 remote\n',
      revision: 2,
    });
    // resetRevision stays unchanged on silent 3-way auto-merge so editors patch in place.
    expect(harness.session.getSnapshot().resetRevision).toBe(1);
    expect(harness.saveNote).toHaveBeenCalledTimes(2);
    expect(harness.saveNote).toHaveBeenNthCalledWith(1, 'note-1', 'Line 1 local\nLine 2\nLine 3\n', '"etag-1"');
    expect(harness.saveNote).toHaveBeenNthCalledWith(2, 'note-1', 'Line 1 local\nLine 2\nLine 3 remote\n', '"etag-2"');
    expect(harness.session.getSnapshot().doc?.etag).toBe('"etag-3"');
    expect(harness.session.getSnapshot().status).toBe('saved');
    expect(harness.session.dirty()).toBe(false);
    expect(harness.getStoredDraft()).toBeUndefined();
  });

  it('auto-merges identical edits on 412 cleanly with no redundant PUT', async () => {
    const base = makeDoc({ content: 'Line 1\nLine 2\n', etag: '"etag-1"' });
    const remote = makeDoc({ content: 'Line 1 shared\nLine 2\n', etag: '"etag-2"' });
    const harness = createTestHarness();
    await harness.open(base);

    harness.saveNote.mockRejectedValueOnce(conflictError());
    harness.getNote.mockResolvedValueOnce(remote);

    harness.session.onChange('Line 1 shared\nLine 2\n');
    await vi.advanceTimersByTimeAsync(450);

    expect(harness.session.getSnapshot().problem).toBeNull();
    expect(harness.saveNote).toHaveBeenCalledTimes(1);
    expect(harness.session.getSnapshot().doc).toEqual(remote);
    expect(harness.session.dirty()).toBe(false);
    expect(harness.getStoredDraft()).toBeUndefined();
  });

  it('auto-merges non-overlapping edits on live SSE refresh before autosave fires', async () => {
    const base = makeDoc({ content: 'Top\nMiddle\nBottom\n', etag: '"etag-1"' });
    const remote = makeDoc({ content: 'Top\nMiddle\nBottom remote\n', etag: '"etag-2"' });
    const harness = createTestHarness();
    await harness.open(base);

    harness.session.onChange('Top local\nMiddle\nBottom\n');
    harness.getNote.mockResolvedValueOnce(remote);
    harness.saveNote.mockResolvedValueOnce(makeSaveResult(makeDoc({ etag: '"etag-3"' })));

    // SSE refresh arrives 100ms after edit, before 450ms autosave timer.
    await vi.advanceTimersByTimeAsync(100);
    harness.emitRefresh(false);
    await vi.advanceTimersByTimeAsync(50);

    expect(harness.session.getSnapshot().problem).toBeNull();
    expect(harness.session.draft()).toBe('Top local\nMiddle\nBottom remote\n');
    expect(harness.session.getSnapshot().doc?.etag).toBe('"etag-2"');
    expect(harness.saveNote).not.toHaveBeenCalled();

    // Autosave writes merged content against fresh ETag on the very first PUT.
    await vi.advanceTimersByTimeAsync(450);
    expect(harness.saveNote).toHaveBeenCalledTimes(1);
    expect(harness.saveNote).toHaveBeenCalledWith('note-1', 'Top local\nMiddle\nBottom remote\n', '"etag-2"');
    expect(harness.session.dirty()).toBe(false);
  });

  it('bounds repeated 412 auto-merge retries and falls back to conflict banner', async () => {
    const base = makeDoc({ content: 'Top\nMiddle\nBottom\n', etag: '"etag-1"' });
    const harness = createTestHarness();
    await harness.open(base);

    let remoteCounter = 1;
    harness.saveNote.mockRejectedValue(conflictError());
    harness.getNote.mockImplementation(async () => {
      remoteCounter += 1;
      return makeDoc({
        content: `Top\nMiddle\nBottom v${remoteCounter}\n`,
        etag: `"etag-${remoteCounter}"`,
      });
    });

    harness.session.onChange('Top local\nMiddle\nBottom\n');
    await vi.advanceTimersByTimeAsync(450);

    // Must stop retrying after bounded attempts and surface conflict with latest.
    expect(harness.saveNote.mock.calls.length).toBeLessThanOrEqual(4);
    expect(harness.session.getSnapshot().problem?.kind).toBe('conflict');
    expect(harness.session.getSnapshot().problem).toEqual(
      expect.objectContaining({ kind: 'conflict', latest: expect.objectContaining({ etag: `"etag-${remoteCounter}"` }) }),
    );
  });

  it('falls back safely to conflict state if GET fails with 500 while reconciling a 412, then recovers via 3-way merge on retry', async () => {
    const base = makeDoc({ content: 'Top\nMiddle\nBottom\n', etag: '"etag-1"' });
    const remote = makeDoc({ content: 'Top\nMiddle\nBottom remote\n', etag: '"etag-2"' });
    const harness = createTestHarness();
    await harness.open(base);

    harness.saveNote
      .mockRejectedValueOnce(conflictError())
      .mockResolvedValueOnce(makeSaveResult(makeDoc({ etag: '"etag-3"' })));
    harness.getNote
      .mockRejectedValueOnce(new APIError(500, 'internal', 'Storage error'))
      .mockResolvedValueOnce(remote);

    harness.session.onChange('Top local\nMiddle\nBottom\n');
    await vi.advanceTimersByTimeAsync(450);

    expect(harness.session.getSnapshot().problem).toEqual({ kind: 'conflict' });
    expect(harness.session.getSnapshot().error).toBe('Storage error');
    expect(harness.getStoredDraft()?.conflicted).toBe(true);

    // Retry refresh recovers from transient 500 and silently auto-merges.
    await vi.advanceTimersByTimeAsync(2000);
    expect(harness.session.getSnapshot().problem).toBeNull();
    expect(harness.session.getSnapshot().error).toBe('');
    expect(harness.session.draft()).toBe('Top local\nMiddle\nBottom remote\n');

    await vi.advanceTimersByTimeAsync(450);
    expect(harness.saveNote).toHaveBeenLastCalledWith('note-1', 'Top local\nMiddle\nBottom remote\n', '"etag-2"');
    expect(harness.session.dirty()).toBe(false);
  });

  it('re-merges stale pre-merge debounced onChange edits without erasing merged remote lines', async () => {
    const base = makeDoc({ content: 'Top\nMiddle\nBottom\n', etag: '"etag-1"' });
    const remote = makeDoc({ content: 'Top\nMiddle\nBottom remote\n', etag: '"etag-2"' });
    const harness = createTestHarness();
    await harness.open(base);

    const preMergeRev = harness.session.getSnapshot().source.revision;
    harness.session.onChange('Top local\nMiddle\nBottom\n', null, preMergeRev);

    // Remote edit merges while a debounced pre-merge keystroke is still buffered.
    harness.getNote.mockResolvedValueOnce(remote);
    harness.emitRefresh(false);
    await vi.advanceTimersByTimeAsync(50);

    expect(harness.session.draft()).toBe('Top local\nMiddle\nBottom remote\n');
    expect(harness.session.getSnapshot().source.revision).toBe(preMergeRev + 1);

    // Delayed pre-merge onChange arrives carrying the older sourceRevision + one more keystroke.
    harness.saveNote.mockResolvedValueOnce(makeSaveResult(makeDoc({ etag: '"etag-3"' })));
    harness.session.onChange('Top local!\nMiddle\nBottom\n', null, preMergeRev);

    // Both the late keystroke AND the merged remote line must survive.
    expect(harness.session.draft()).toBe('Top local!\nMiddle\nBottom remote\n');
    expect(harness.session.getSnapshot().problem).toBeNull();

    await vi.advanceTimersByTimeAsync(450);
    expect(harness.saveNote).toHaveBeenCalledWith('note-1', 'Top local!\nMiddle\nBottom remote\n', '"etag-2"');

    // A stale pre-merge edit that collides with the merged remote line opens conflict instead of overwriting.
    const remote2 = makeDoc({ content: 'Top local!\nMiddle\nBottom remote 2\n', etag: '"etag-4"' });
    const revBefore2 = harness.session.getSnapshot().source.revision;
    harness.session.onChange('Top local!!\nMiddle\nBottom remote\n', null, revBefore2);
    harness.getNote.mockResolvedValueOnce(remote2);
    harness.emitRefresh(false);
    await vi.advanceTimersByTimeAsync(50);

    // Late pre-merge edit modified Bottom (same line as remote2) -> must conflict, not overwrite remote2.
    harness.session.onChange('Top local!!\nMiddle\nBottom local collision\n', null, revBefore2);
    expect(harness.session.getSnapshot().problem?.kind).toBe('conflict');
    expect(harness.session.getSnapshot().doc?.etag).toBe('"etag-3"');
  });

  it('preserves unread crash-recovery drafts when user types immediately onto initialDoc', async () => {
    const cached = makeDoc({ content: 'Line 1\n\nLine 3\n', etag: '"etag-1"' });
    const readDeferred = createDeferred<NoteDraft | undefined>();
    const harness = createTestHarness({
      initialDoc: cached,
      recovery: {
        readDraft: () => readDeferred.promise,
      },
    });
    const serverRead = createDeferred<NoteDocument>();
    harness.getNote.mockReturnValueOnce(serverRead.promise);

    harness.session.start();
    // User types immediately on Line 1 before recovery.readDraft() finishes.
    harness.session.onChange('Line 1 typed early\n\nLine 3\n');
    await vi.advanceTimersByTimeAsync(200);
    // Must not overwrite unread crash-recovery draft before readDraft settles.
    expect(harness.writeDraft).not.toHaveBeenCalled();

    // Crash-recovery draft edited Line 3 -> merges cleanly with early Line 1 typing.
    readDeferred.resolve({
      base: cached,
      content: 'Line 1\n\nLine 3 crash recovery\n',
      conflicted: false,
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.session.draft()).toBe('Line 1 typed early\n\nLine 3 crash recovery\n');
    expect(harness.session.getSnapshot().problem).toBeNull();

    // Also verify overlapping early typing surfaces conflict without clobbering stored draft.
    const overlapRead = createDeferred<NoteDraft | undefined>();
    const overlapHarness = createTestHarness({
      initialDoc: cached,
      recovery: { readDraft: () => overlapRead.promise },
    });
    overlapHarness.getNote.mockReturnValueOnce(createDeferred<NoteDocument>().promise);
    overlapHarness.session.start();
    overlapHarness.session.onChange('Line 1 typed early\n\nLine 3\n');
    overlapRead.resolve({
      base: cached,
      content: 'Line 1 crash draft\n\nLine 3\n',
      conflicted: false,
    });
    await vi.advanceTimersByTimeAsync(200);

    expect(overlapHarness.session.getSnapshot().problem).toEqual({
      kind: 'conflict',
      latest: expect.objectContaining({ content: 'Line 1 crash draft\n\nLine 3\n' }),
    });
    expect(overlapHarness.writeDraft).not.toHaveBeenCalled();
  });

  it('auto-merges non-overlapping body edits on rename 412 and retries rename cleanly', async () => {
    const base = makeDoc({ content: 'Line 1\n\nLine 3\n', etag: '"etag-1"' });
    const remote = makeDoc({ content: 'Line 1\n\nLine 3 remote\n', etag: '"etag-2"' });
    const harness = createTestHarness();
    await harness.open(base);

    harness.session.onChange('Line 1 local\n\nLine 3\n');
    harness.renameNote
      .mockRejectedValueOnce(conflictError())
      .mockResolvedValueOnce(makeRenameResult(
        makeDoc({ name: 'Renamed.md', title: 'Renamed', path: '/Notes/Renamed.md', etag: '"etag-3"' }),
      ));
    harness.getNote.mockResolvedValueOnce(remote);
    harness.saveNote.mockResolvedValueOnce(makeSaveResult(makeDoc({ etag: '"etag-4"' })));

    await expect(harness.session.rename('Renamed.md')).resolves.toBe(true);
    expect(harness.renameNote).toHaveBeenCalledTimes(2);
    expect(harness.renameNote).toHaveBeenNthCalledWith(2, 'note-1', 'Renamed.md', '"etag-2"');
    expect(harness.session.getSnapshot().doc?.name).toBe('Renamed.md');
    expect(harness.session.draft()).toBe('Line 1 local\n\nLine 3 remote\n');
    expect(harness.session.getSnapshot().problem).toBeNull();

    await vi.advanceTimersByTimeAsync(450);
    expect(harness.saveNote).toHaveBeenCalledWith('note-1', 'Line 1 local\n\nLine 3 remote\n', '"etag-3"');
  });

  it('clears stored recovery draft when rename rewritten content converges with local edits', async () => {
    const base = makeDoc({ content: '[[Project Plan]]\n\nBody\n', etag: '"etag-1"' });
    const harness = createTestHarness();
    await harness.open(base);

    harness.session.onChange('[[Roadmap]]\n\nBody\n');
    await vi.advanceTimersByTimeAsync(150);
    expect(harness.getStoredDraft()?.content).toBe('[[Roadmap]]\n\nBody\n');

    harness.renameNote.mockResolvedValueOnce(makeRenameResult(
      makeDoc({ name: 'Roadmap.md', title: 'Roadmap', path: '/Notes/Roadmap.md', etag: '"etag-2"' }),
      { content: '[[Roadmap]]\n\nBody\n' },
    ));
    await expect(harness.session.rename('Roadmap.md')).resolves.toBe(true);
    expect(harness.session.dirty()).toBe(false);
    expect(harness.getStoredDraft()).toBeUndefined();
  });

  it('auto-merges non-overlapping edits when rename returns rewritten content', async () => {
    const base = makeDoc({ content: '[[Project Plan]]\n\nBody paragraph\n', etag: '"etag-1"' });
    const harness = createTestHarness();
    await harness.open(base);

    const renameDeferred = createDeferred<NoteRenameResult>();
    harness.renameNote.mockReturnValueOnce(renameDeferred.promise);
    harness.saveNote.mockResolvedValueOnce(makeSaveResult(makeDoc({ etag: '"etag-3"' })));

    const renamePromise = harness.session.rename('Roadmap.md');
    // User edits line 3 while rename is in flight; server rewrites line 1 self-link.
    harness.session.onChange('[[Project Plan]]\n\nBody paragraph local\n');
    renameDeferred.resolve(makeRenameResult(
      makeDoc({ name: 'Roadmap.md', title: 'Roadmap', path: '/Notes/Roadmap.md', etag: '"etag-2"' }),
      { content: '[[Roadmap]]\n\nBody paragraph\n' },
    ));

    await expect(renamePromise).resolves.toBe(true);
    expect(harness.session.getSnapshot().problem).toBeNull();
    expect(harness.session.draft()).toBe('[[Roadmap]]\n\nBody paragraph local\n');

    await vi.advanceTimersByTimeAsync(450);
    expect(harness.saveNote).toHaveBeenCalledWith('note-1', '[[Roadmap]]\n\nBody paragraph local\n', '"etag-2"');
  });

  it('auto-merges non-overlapping edits on Scratchpad sessions and surfaces conflict on same-line edits', async () => {
    const base = makeDoc({
      id: 'scratchpad',
      name: 'Scratchpad.md',
      title: 'Scratchpad',
      path: 'Scratchpad.md',
      in_note_folder: false,
      content: 'Todo 1\n\nTodo 2\n',
      etag: '"sp-1"',
    });
    const harness = createTestHarness({ itemID: 'scratchpad' });
    await harness.open(base);

    // Non-overlapping concurrent edit on Scratchpad -> silent auto-merge via flushSave.
    const remoteClean = makeDoc({ ...base, content: 'Todo 1\n\nTodo 2 (phone)\n', etag: '"sp-2"' });
    harness.saveNote
      .mockRejectedValueOnce(conflictError('Scratchpad changed in storage.'))
      .mockResolvedValueOnce(makeSaveResult(makeDoc({ ...base, etag: '"sp-3"' })));
    harness.getNote.mockResolvedValueOnce(remoteClean);

    harness.session.onChange('Todo 1 (web)\n\nTodo 2\n');
    await harness.session.flushSave();

    expect(harness.session.getSnapshot().problem).toBeNull();
    expect(harness.session.draft()).toBe('Todo 1 (web)\n\nTodo 2 (phone)\n');
    expect(harness.session.dirty()).toBe(false);
    expect(harness.session.getSnapshot().doc?.etag).toBe('"sp-3"');

    // Overlapping same-line edit on Scratchpad -> opens conflict compare state.
    const remoteOverlap = makeDoc({ ...base, content: 'Todo 1 (phone)\n\nTodo 2 (phone)\n', etag: '"sp-4"' });
    harness.saveNote.mockRejectedValueOnce(conflictError('Scratchpad changed in storage.'));
    harness.getNote.mockResolvedValueOnce(remoteOverlap);

    harness.session.onChange('Todo 1 (web again)\n\nTodo 2 (phone)\n');
    await harness.session.flushSave();

    expect(harness.session.getSnapshot().problem).toEqual({ kind: 'conflict', latest: remoteOverlap });
    expect(harness.session.getSnapshot().comparisonDraft).toBe('Todo 1 (web again)\n\nTodo 2 (phone)\n');
  });
});
