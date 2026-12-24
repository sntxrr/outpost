import { QueryClient, type InfiniteData } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import {
  getHiddenRowIDsForScope,
  getMailActionQueue,
  isEntryHiddenInScope,
  isRowHiddenBySet,
  MailActionQueue,
  type HiddenMoveEntry,
  type MailScopeSnapshot,
} from './action-queue';
import { mailFoldersKey, mailMessagesKey, type MailFolder } from './api';
import type { ListRow, UndoPoint } from './mail-list-rows';
import type { MailActionRequest, MailActionResult } from './triage-api';
import type { MovedMessage } from './undo';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRow(id: string, subject = `Subject ${id}`, overrides: Partial<ListRow> = {}): ListRow {
  return {
    id,
    messageID: id.startsWith('thr_') ? `msg_${id.slice(4)}` : id,
    accountID: 'acct_1',
    folderRole: 'inbox',
    senders: 'Rowan Park',
    senderAddresses: 'rowan@grove.example',
    senderEmails: ['rowan@grove.example'],
    primarySender: { name: 'Rowan Park', address: 'rowan@grove.example' },
    subject,
    snippet: 'Hello',
    receivedAt: '2026-12-17T00:00:00Z',
    sortAt: '2026-12-17T00:00:00Z',
    isRead: false,
    isFlagged: false,
    isPinned: false,
    hasAttachments: false,
    count: 1,
    ...overrides,
  };
}

function makeUndoPoint(id: string, scopeKey = 'folder:mfl_inbox:false'): UndoPoint {
  return {
    scopeKey,
    open: id,
    selected: [id],
    touchMode: false,
  };
}

const inboxScope: MailScopeSnapshot = {
  selection: { kind: 'folder', id: 'mfl_inbox' },
  selectedFolderRole: 'inbox',
  searchActive: false,
  scopeKey: 'folder:mfl_inbox:false',
};

const trashScope: MailScopeSnapshot = {
  selection: { kind: 'folder', id: 'mfl_trash' },
  selectedFolderRole: 'trash',
  searchActive: false,
  scopeKey: 'folder:mfl_trash:false',
};

function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('MailActionQueue', () => {
  it('drains rapid enqueues strictly in FIFO order with max concurrency 1 and keeps rows hidden until post-drain settles', async () => {
    const started: string[] = [];
    const deferreds = new Map<string, Deferred<MailActionResult>>();
    let inFlight = 0;
    let maxInFlight = 0;
    const drainDeferred = deferred<void>();
    let drainSettlingCount = 0;

    let tokenSeq = 0;
    const queue = new MailActionQueue({
      execute: (req: MailActionRequest) => {
        const id = req.rowIDs[0]!;
        started.push(id);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const d = deferred<MailActionResult>();
        deferreds.set(id, d);
        return d.promise.finally(() => {
          inFlight -= 1;
        });
      },
      undoMoves: vi.fn().mockResolvedValue(undefined),
      claimMoves: () => ++tokenSeq,
      stillUndoable: (_token, moved) => moved,
      onDrain: async (settling) => {
        drainSettlingCount = settling.length;
        await drainDeferred.promise;
      },
    });

    const ids = Array.from({ length: 10 }, (_, i) => `msg_${i + 1}`);
    for (const id of ids) {
      queue.enqueue({
        action: 'trash',
        rows: [makeRow(id)],
        request: { action: 'trash', rowIDs: [id], folderID: 'mfl_inbox' },
        keepInActiveList: false,
        removesFromViews: true,
        sourceScopeKey: inboxScope.scopeKey,
        before: makeUndoPoint(id),
        toastID: `toast-${id}`,
      });
    }

    // All 10 rows are synchronously hidden right away, while only msg_1 has started.
    const hiddenNow = getHiddenRowIDsForScope(queue.getHiddenEntries(), inboxScope);
    expect([...hiddenNow]).toEqual(ids);
    expect(started).toEqual(['msg_1']);
    expect(maxInFlight).toBe(1);

    // Resolve each request one by one; the next item starts only after the previous finishes.
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      expect(started).toEqual(ids.slice(0, i + 1));
      deferreds.get(id)!.resolve({
        message_ids: [id],
        moved: [{ message_id: id, from_folder_id: 'mfl_inbox', was_unread: true }],
      });
      await flushMicrotasks();
    }

    expect(started).toEqual(ids);
    expect(maxInFlight).toBe(1);
    expect(drainSettlingCount).toBe(10);

    // Rows remain hidden in 'settling' until onDrain completes so earlier refetches cannot resurrect them.
    expect([...getHiddenRowIDsForScope(queue.getHiddenEntries(), inboxScope)]).toEqual(ids);

    drainDeferred.resolve();
    await flushMicrotasks();

    expect(queue.getHiddenEntries()).toEqual([]);
    expect(queue.pendingCount).toBe(0);
  });

  it('cancels a queued move locally on Undo without hitting the server while draining remaining items', async () => {
    const started: string[] = [];
    const deferreds = new Map<string, Deferred<MailActionResult>>();
    const undoMovesSpy = vi.fn().mockResolvedValue(undefined);
    let tokenSeq = 0;

    const queue = new MailActionQueue({
      execute: (req) => {
        const id = req.rowIDs[0]!;
        started.push(id);
        const d = deferred<MailActionResult>();
        deferreds.set(id, d);
        return d.promise;
      },
      undoMoves: undoMovesSpy,
      claimMoves: () => ++tokenSeq,
      stillUndoable: (_token, moved) => moved,
    });

    const e1 = queue.enqueue({
      action: 'trash',
      rows: [makeRow('msg_1')],
      request: { action: 'trash', rowIDs: ['msg_1'], folderID: 'mfl_inbox' },
      keepInActiveList: false,
      removesFromViews: true,
      sourceScopeKey: inboxScope.scopeKey,
      before: makeUndoPoint('msg_1'),
      toastID: 'toast-1',
    });
    const e2 = queue.enqueue({
      action: 'trash',
      rows: [makeRow('msg_2')],
      request: { action: 'trash', rowIDs: ['msg_2'], folderID: 'mfl_inbox' },
      keepInActiveList: false,
      removesFromViews: true,
      sourceScopeKey: inboxScope.scopeKey,
      before: makeUndoPoint('msg_2'),
      toastID: 'toast-2',
    });
    const e3 = queue.enqueue({
      action: 'trash',
      rows: [makeRow('msg_3')],
      request: { action: 'trash', rowIDs: ['msg_3'], folderID: 'mfl_inbox' },
      keepInActiveList: false,
      removesFromViews: true,
      sourceScopeKey: inboxScope.scopeKey,
      before: makeUndoPoint('msg_3'),
      toastID: 'toast-3',
    });

    expect(e1.state).toBe('running');
    expect(e2.state).toBe('queued');
    expect(e3.state).toBe('queued');

    const onRestored = vi.fn();
    const onError = vi.fn();
    const onAlreadySuperseded = vi.fn();

    // Undo msg_2 while it is still queued.
    await queue.undo(e2.id, { onRestored, onError, onAlreadySuperseded });

    expect(e2.state).toBe('cancelled');
    expect(undoMovesSpy).not.toHaveBeenCalled();
    expect(onRestored).toHaveBeenCalledWith(makeUndoPoint('msg_2'));
    expect(queue.isRowHiddenInScope('msg_2', inboxScope)).toBe(false);
    expect(queue.isRowHiddenInScope('msg_1', inboxScope)).toBe(true);
    expect(queue.isRowHiddenInScope('msg_3', inboxScope)).toBe(true);

    // Finish msg_1; queue skips cancelled msg_2 and executes msg_3.
    deferreds.get('msg_1')!.resolve({
      message_ids: ['msg_1'],
      moved: [{ message_id: 'msg_1', from_folder_id: 'mfl_inbox', was_unread: true }],
    });
    await flushMicrotasks();

    expect(started).toEqual(['msg_1', 'msg_3']);
    deferreds.get('msg_3')!.resolve({
      message_ids: ['msg_3'],
      moved: [{ message_id: 'msg_3', from_folder_id: 'mfl_inbox', was_unread: true }],
    });
    await flushMicrotasks();

    expect(started).toEqual(['msg_1', 'msg_3']);
    expect(queue.getHiddenEntries()).toEqual([]);
  });

  it('waits for an in-flight move on Undo and then calls undoMoves when it succeeds', async () => {
    const reqDeferred = deferred<MailActionResult>();
    const undoDeferred = deferred<void>();
    const undoMovesSpy = vi.fn().mockImplementation(() => undoDeferred.promise);
    const onSucceeded = vi.fn();

    const queue = new MailActionQueue({
      execute: () => reqDeferred.promise,
      undoMoves: undoMovesSpy,
      claimMoves: () => 42,
      stillUndoable: (_token, moved) => moved,
    });

    const entry = queue.enqueue({
      action: 'trash',
      rows: [makeRow('msg_1')],
      request: { action: 'trash', rowIDs: ['msg_1'], folderID: 'mfl_inbox' },
      keepInActiveList: false,
      removesFromViews: true,
      sourceScopeKey: inboxScope.scopeKey,
      before: makeUndoPoint('msg_1'),
      toastID: 'toast-1',
      onSucceeded,
    });

    const onRestored = vi.fn();
    const undoPromise = queue.undo(entry.id, {
      onRestored,
      onError: vi.fn(),
      onAlreadySuperseded: vi.fn(),
    });

    expect(undoMovesSpy).not.toHaveBeenCalled();

    const moved: MovedMessage[] = [{ message_id: 'msg_1', from_folder_id: 'mfl_inbox', was_unread: true }];
    reqDeferred.resolve({ message_ids: ['msg_1'], moved });
    await flushMicrotasks();

    expect(onSucceeded).not.toHaveBeenCalled();
    expect(undoMovesSpy).toHaveBeenCalledWith(moved);
    expect(onRestored).not.toHaveBeenCalled();

    undoDeferred.resolve();
    await undoPromise;

    expect(onRestored).toHaveBeenCalledWith(makeUndoPoint('msg_1'));
    expect(queue.isRowHiddenInScope('msg_1', inboxScope)).toBe(false);
  });

  it('suppresses failure toast and restores cleanly when Undo is clicked on a running move that then fails', async () => {
    const reqDeferred = deferred<MailActionResult>();
    const undoMovesSpy = vi.fn().mockResolvedValue(undefined);
    const onFailed = vi.fn();
    const onRestored = vi.fn();

    const queue = new MailActionQueue({
      execute: () => reqDeferred.promise,
      undoMoves: undoMovesSpy,
      claimMoves: () => 1,
      stillUndoable: (_token, moved) => moved,
    });

    const entry = queue.enqueue({
      action: 'trash',
      rows: [makeRow('msg_1')],
      request: { action: 'trash', rowIDs: ['msg_1'], folderID: 'mfl_inbox' },
      keepInActiveList: false,
      removesFromViews: true,
      sourceScopeKey: inboxScope.scopeKey,
      before: makeUndoPoint('msg_1'),
      toastID: 'toast-1',
      onFailed,
    });

    const undoPromise = queue.undo(entry.id, {
      onRestored,
      onError: vi.fn(),
      onAlreadySuperseded: vi.fn(),
    });

    reqDeferred.reject(new Error('network down'));
    await undoPromise;

    expect(onFailed).not.toHaveBeenCalled();
    expect(undoMovesSpy).not.toHaveBeenCalled();
    expect(onRestored).toHaveBeenCalledWith(makeUndoPoint('msg_1'));
    expect(queue.isRowHiddenInScope('msg_1', inboxScope)).toBe(false);
  });

  it('restores a failed entry in place, fires onFailed, and continues draining later queued moves', async () => {
    const started: string[] = [];
    const deferreds = new Map<string, Deferred<MailActionResult>>();
    const onFailed = vi.fn();
    const onSucceeded = vi.fn();

    const queue = new MailActionQueue({
      execute: (req) => {
        const id = req.rowIDs[0]!;
        started.push(id);
        const d = deferred<MailActionResult>();
        deferreds.set(id, d);
        return d.promise;
      },
      undoMoves: vi.fn().mockResolvedValue(undefined),
      claimMoves: () => 1,
      stillUndoable: (_token, moved) => moved,
    });

    const e1 = queue.enqueue({
      action: 'trash',
      rows: [makeRow('msg_1')],
      request: { action: 'trash', rowIDs: ['msg_1'], folderID: 'mfl_inbox' },
      keepInActiveList: false,
      removesFromViews: true,
      sourceScopeKey: inboxScope.scopeKey,
      before: makeUndoPoint('msg_1'),
      toastID: 'toast-1',
      onFailed,
      onSucceeded,
    });
    const e2 = queue.enqueue({
      action: 'trash',
      rows: [makeRow('msg_2')],
      request: { action: 'trash', rowIDs: ['msg_2'], folderID: 'mfl_inbox' },
      keepInActiveList: false,
      removesFromViews: true,
      sourceScopeKey: inboxScope.scopeKey,
      before: makeUndoPoint('msg_2'),
      toastID: 'toast-2',
      onFailed,
      onSucceeded,
    });

    const err = new Error('500 internal error');
    deferreds.get('msg_1')!.reject(err);
    await flushMicrotasks();

    // msg_1 failed: immediately un-hidden and onFailed fired, while msg_2 started running!
    expect(e1.state).toBe('failed');
    expect(queue.isRowHiddenInScope('msg_1', inboxScope)).toBe(false);
    expect(onFailed).toHaveBeenCalledWith(e1, err);
    expect(started).toEqual(['msg_1', 'msg_2']);
    expect(e2.state).toBe('running');
    expect(queue.isRowHiddenInScope('msg_2', inboxScope)).toBe(true);

    deferreds.get('msg_2')!.resolve({
      message_ids: ['msg_2'],
      moved: [{ message_id: 'msg_2', from_folder_id: 'mfl_inbox', was_unread: false }],
    });
    await flushMicrotasks();

    expect(e2.state).toBe('succeeded');
    expect(onSucceeded).toHaveBeenCalledTimes(1);
    expect(queue.getHiddenEntries()).toEqual([]);
  });

  it('supports Undo on a completed entry and reports superseded moves', async () => {
    let latestToken = 0;
    const undoMovesSpy = vi.fn().mockResolvedValue(undefined);
    const queue = new MailActionQueue({
      execute: async (req) => ({
        message_ids: req.rowIDs,
        moved: req.rowIDs.map((id) => ({ message_id: id, from_folder_id: 'mfl_inbox', was_unread: true })),
      }),
      undoMoves: undoMovesSpy,
      claimMoves: () => ++latestToken,
      stillUndoable: (token, moved) => (token === latestToken ? moved : []),
    });

    const e1 = queue.enqueue({
      action: 'archive',
      rows: [makeRow('msg_1')],
      request: { action: 'archive', rowIDs: ['msg_1'], folderID: 'mfl_inbox' },
      keepInActiveList: false,
      removesFromViews: false,
      sourceScopeKey: inboxScope.scopeKey,
      before: makeUndoPoint('msg_1'),
      toastID: 'toast-1',
    });
    await flushMicrotasks();
    expect(e1.state).toBe('succeeded');

    // Undo after completion succeeds and is idempotent if called twice.
    const onRestored = vi.fn();
    await queue.undo(e1.id, {
      onRestored,
      onError: vi.fn(),
      onAlreadySuperseded: vi.fn(),
    });
    await queue.undo(e1.id, {
      onRestored,
      onError: vi.fn(),
      onAlreadySuperseded: vi.fn(),
    });
    expect(undoMovesSpy).toHaveBeenCalledTimes(1);
    expect(onRestored).toHaveBeenCalledTimes(1);

    // Enqueue a second entry then supersede its token before Undo.
    const e2 = queue.enqueue({
      action: 'trash',
      rows: [makeRow('msg_2')],
      request: { action: 'trash', rowIDs: ['msg_2'], folderID: 'mfl_inbox' },
      keepInActiveList: false,
      removesFromViews: true,
      sourceScopeKey: inboxScope.scopeKey,
      before: makeUndoPoint('msg_2'),
      toastID: 'toast-2',
    });
    await flushMicrotasks();
    latestToken += 1;

    const onAlreadySuperseded = vi.fn();
    await queue.undo(e2.id, {
      onRestored: vi.fn(),
      onError: vi.fn(),
      onAlreadySuperseded,
    });
    expect(onAlreadySuperseded).toHaveBeenCalledTimes(1);
    expect(undoMovesSpy).toHaveBeenCalledTimes(1);
  });

  it('unhides a running/settling row and settles the entry when Undo fails or is superseded', async () => {
    const firstExec = deferred<MailActionResult>();
    const secondExec = deferred<MailActionResult>();
    let latestToken = 0;
    const undoError = new Error('Server rejected undo');
    const undoMovesSpy = vi.fn(async () => {
      throw undoError;
    });

    const queue = new MailActionQueue({
      execute: () => firstExec.promise,
      undoMoves: undoMovesSpy,
      claimMoves: () => ++latestToken,
      stillUndoable: (token, moved) => (token === latestToken ? moved : []),
    });

    // Case 1: Undo requested while move is still running, then server Undo fails.
    const e1 = queue.enqueue({
      action: 'trash',
      rows: [makeRow('msg_1')],
      request: { action: 'trash', rowIDs: ['msg_1'], folderID: 'mfl_inbox' },
      keepInActiveList: false,
      removesFromViews: true,
      sourceScopeKey: inboxScope.scopeKey,
      before: makeUndoPoint('msg_1'),
      toastID: 'toast-1',
    });
    expect(e1.state).toBe('running');
    expect(queue.isRowHiddenInScope('msg_1', inboxScope)).toBe(true);

    const onError = vi.fn();
    const onRestored = vi.fn();
    const undo1 = queue.undo(e1.id, {
      onRestored,
      onError,
      onAlreadySuperseded: vi.fn(),
    });

    firstExec.resolve({
      message_ids: ['msg_1'],
      moved: [{ message_id: 'msg_1', from_folder_id: 'mfl_inbox', was_unread: true }],
    });
    await undo1;
    await flushMicrotasks();

    expect(onError).toHaveBeenCalledWith(undoError);
    expect(onRestored).not.toHaveBeenCalled();
    expect(e1.state).toBe('succeeded');
    expect(queue.isRowHiddenInScope('msg_1', inboxScope)).toBe(false);
    expect(queue.getHiddenEntries()).toHaveLength(0);

    // Case 2: Undo requested while move is settling, then superseded before server Undo runs.
    const drainHold = deferred<void>();
    const settlingQueue = new MailActionQueue({
      execute: () => secondExec.promise,
      undoMoves: undoMovesSpy,
      claimMoves: () => ++latestToken,
      stillUndoable: (token, moved) => (token === latestToken ? moved : []),
      onDrain: () => drainHold.promise,
    });
    const e2 = settlingQueue.enqueue({
      action: 'trash',
      rows: [makeRow('msg_2')],
      request: { action: 'trash', rowIDs: ['msg_2'], folderID: 'mfl_inbox' },
      keepInActiveList: false,
      removesFromViews: true,
      sourceScopeKey: inboxScope.scopeKey,
      before: makeUndoPoint('msg_2'),
      toastID: 'toast-2',
    });

    secondExec.resolve({
      message_ids: ['msg_2'],
      moved: [{ message_id: 'msg_2', from_folder_id: 'mfl_inbox', was_unread: true }],
    });
    await e2.donePromise;
    expect(e2.state).toBe('settling');
    expect(settlingQueue.isRowHiddenInScope('msg_2', inboxScope)).toBe(true);

    // Supersede the move's claim token while the entry is still settling.
    latestToken += 1;

    const onAlreadySuperseded = vi.fn();
    await settlingQueue.undo(e2.id, {
      onRestored: vi.fn(),
      onError: vi.fn(),
      onAlreadySuperseded,
    });

    // Assert before drainHold resolves so drain()'s finally block cannot mask
    // a missing settleHiddenEntry() call in the superseded Undo branch.
    expect(onAlreadySuperseded).toHaveBeenCalledTimes(1);
    expect(e2.state).toBe('succeeded');
    expect(settlingQueue.isRowHiddenInScope('msg_2', inboxScope)).toBe(false);
    expect(settlingQueue.getHiddenEntries()).toHaveLength(0);

    drainHold.resolve();
    await flushMicrotasks();
  });
});

describe('isEntryHiddenInScope & isRowHiddenBySet', () => {
  const baseEntry = (overrides: Partial<HiddenMoveEntry>): HiddenMoveEntry => ({
    id: 1,
    action: 'trash',
    rowIDs: new Set(['msg_1']),
    keepInActiveList: false,
    sourceScopeKey: inboxScope.scopeKey,
    ...overrides,
  });

  it('hides trashed rows everywhere except the Trash folder', () => {
    const entry = baseEntry({ action: 'trash' });
    expect(isEntryHiddenInScope(entry, inboxScope)).toBe(true);
    expect(isEntryHiddenInScope(entry, { ...inboxScope, searchActive: true })).toBe(true);
    expect(
      isEntryHiddenInScope(entry, {
        selection: { kind: 'unified', id: 'all_mail' },
        selectedFolderRole: undefined,
        searchActive: false,
        scopeKey: 'unified:all_mail:false',
      }),
    ).toBe(true);
    expect(isEntryHiddenInScope(entry, trashScope)).toBe(false);
  });

  it('keeps archived rows visible in Archive, All Mail, and Starred', () => {
    const entry = baseEntry({ action: 'archive' });
    expect(isEntryHiddenInScope(entry, inboxScope)).toBe(true);
    expect(
      isEntryHiddenInScope(entry, {
        selection: { kind: 'folder', id: 'mfl_archive' },
        selectedFolderRole: 'archive',
        searchActive: false,
        scopeKey: 'folder:mfl_archive:false',
      }),
    ).toBe(false);
    expect(
      isEntryHiddenInScope(entry, {
        selection: { kind: 'unified', id: 'all_mail' },
        selectedFolderRole: undefined,
        searchActive: false,
        scopeKey: 'unified:all_mail:false',
      }),
    ).toBe(false);
    expect(
      isEntryHiddenInScope(entry, {
        selection: { kind: 'unified', id: 'flagged' },
        selectedFolderRole: undefined,
        searchActive: false,
        scopeKey: 'unified:flagged:false',
      }),
    ).toBe(false);
  });

  it('keeps moved rows visible in their destination folder and respects keepInActiveList', () => {
    const moveEntry = baseEntry({
      action: 'move',
      destinationFolderID: 'mfl_work',
      destinationFolderRole: '',
    });
    expect(isEntryHiddenInScope(moveEntry, inboxScope)).toBe(true);
    expect(
      isEntryHiddenInScope(moveEntry, {
        selection: { kind: 'folder', id: 'mfl_work' },
        selectedFolderRole: '',
        searchActive: false,
        scopeKey: 'folder:mfl_work:false',
      }),
    ).toBe(false);

    const keptEntry = baseEntry({
      action: 'move',
      destinationFolderID: 'mfl_work',
      keepInActiveList: true,
      sourceScopeKey: 'mail_view:mrl_1:false',
    });
    expect(
      isEntryHiddenInScope(keptEntry, {
        selection: { kind: 'mail_view', id: 'mrl_1' },
        selectedFolderRole: undefined,
        searchActive: false,
        scopeKey: 'mail_view:mrl_1:false',
      }),
    ).toBe(false);
  });

  it('matches single-message rows by messageID without hiding multi-message conversations', () => {
    const hidden = new Set(['msg_1']);
    expect(isRowHiddenBySet({ id: 'msg_1', messageID: 'msg_1', count: 1 }, hidden)).toBe(true);
    expect(isRowHiddenBySet({ id: 'thr_1', messageID: 'msg_1', count: 1 }, hidden)).toBe(true);
    expect(isRowHiddenBySet({ id: 'thr_1', messageID: 'msg_1', count: 3 }, hidden)).toBe(false);
    expect(isRowHiddenBySet({ id: 'thr_1', messageID: 'msg_1', count: 3 }, new Set(['thr_1']))).toBe(true);
  });
});

describe('getMailActionQueue cache integration', () => {
  it('returns an isolated queue per QueryClient + userID and does not strip committed Trash rows from the Trash folder cache', async () => {
    const postSpy = vi.spyOn(apiClient, 'POST').mockResolvedValue({
      data: {
        message_ids: ['msg_1'],
        moved: [{ message_id: 'msg_1', from_folder_id: 'mfl_inbox', was_unread: true }],
      },
      error: undefined,
      response: new Response(null, { status: 200 }),
    } as never);

    try {
      const queryClient = new QueryClient();
      const folders: MailFolder[] = [
        {
          id: 'mfl_inbox',
          account_id: 'acct_1',
          display_name: 'Inbox',
          imap_name: 'INBOX',
          delimiter: '/',
          role: 'inbox',
          selectable: true,
          unread_count: 1,
          total_count: 1,
        },
        {
          id: 'mfl_trash',
          account_id: 'acct_1',
          display_name: 'Trash',
          imap_name: 'Trash',
          delimiter: '/',
          role: 'trash',
          selectable: true,
          unread_count: 0,
          total_count: 0,
        },
      ];
      queryClient.setQueryData(mailFoldersKey('usr_1'), folders);

      type Page = { items: { id: string }[] };
      const inboxKey = mailMessagesKey('usr_1', { folderID: 'mfl_inbox' });
      const trashKey = mailMessagesKey('usr_1', { folderID: 'mfl_trash' });
      queryClient.setQueryData<InfiniteData<Page>>(inboxKey, {
        pageParams: [undefined],
        pages: [{ items: [{ id: 'msg_1' }, { id: 'msg_2' }] }],
      });
      queryClient.setQueryData<InfiniteData<Page>>(trashKey, {
        pageParams: [undefined],
        pages: [{ items: [{ id: 'msg_1' }] }],
      });

      const q1 = getMailActionQueue(queryClient, 'usr_1');
      const q1Again = getMailActionQueue(queryClient, 'usr_1');
      const q2 = getMailActionQueue(queryClient, 'usr_2');
      expect(q1).toBe(q1Again);
      expect(q1).not.toBe(q2);

      const entry = q1.enqueue({
        action: 'trash',
        rows: [makeRow('msg_1')],
        request: { action: 'trash', rowIDs: ['msg_1'], folderID: 'mfl_inbox' },
        keepInActiveList: false,
        removesFromViews: true,
        sourceScopeKey: inboxScope.scopeKey,
        before: makeUndoPoint('msg_1'),
        toastID: 'toast-1',
      });
      await entry.donePromise;
      await flushMicrotasks();

      const inboxData = queryClient.getQueryData<InfiniteData<Page>>(inboxKey);
      const trashData = queryClient.getQueryData<InfiniteData<Page>>(trashKey);
      expect(inboxData?.pages[0]?.items.map((it) => it.id)).toEqual(['msg_2']);
      expect(trashData?.pages[0]?.items.map((it) => it.id)).toEqual(['msg_1']);
    } finally {
      postSpy.mockRestore();
    }
  });

  it('strips flat palette/contact mail search caches alongside paginated search caches without throwing (#1336)', async () => {
    const postSpy = vi.spyOn(apiClient, 'POST').mockResolvedValue({
      data: {
        message_ids: ['msg_1'],
        moved: [{ message_id: 'msg_1', from_folder_id: 'mfl_inbox', was_unread: true }],
      },
      error: undefined,
      response: new Response(null, { status: 200 }),
    } as never);

    try {
      const queryClient = new QueryClient();
      const paletteSearchKey = ['mail', 'usr_1', 'search', 'palette', 'a', 5, false, 'UTC'] as const;
      const contactSearchKey = ['mail', 'usr_1', 'search', 'contact', 'with:"rowan@grove.example"', 'UTC'] as const;
      const infiniteSearchKey = ['mail', 'usr_1', 'search', 'alder', 'UTC'] as const;

      type FlatPage = { items: { id: string }[] };
      queryClient.setQueryData<FlatPage>(paletteSearchKey, {
        items: [{ id: 'msg_1' }, { id: 'msg_2' }],
      });
      queryClient.setQueryData<FlatPage>(contactSearchKey, {
        items: [{ id: 'msg_1' }, { id: 'msg_2' }],
      });
      queryClient.setQueryData<InfiniteData<FlatPage>>(infiniteSearchKey, {
        pageParams: [undefined],
        pages: [{ items: [{ id: 'msg_1' }, { id: 'msg_2' }] }],
      });

      const onSucceeded = vi.fn();
      const onFailed = vi.fn();
      const queue = getMailActionQueue(queryClient, 'usr_1');
      const entry = queue.enqueue({
        action: 'trash',
        rows: [makeRow('msg_1')],
        request: { action: 'trash', rowIDs: ['msg_1'], folderID: 'mfl_inbox' },
        keepInActiveList: false,
        removesFromViews: true,
        sourceScopeKey: inboxScope.scopeKey,
        before: makeUndoPoint('msg_1'),
        toastID: 'toast-1',
        onSucceeded,
        onFailed,
      });

      const outcome = await entry.donePromise;
      await flushMicrotasks();

      expect(outcome.ok).toBe(true);
      expect(onSucceeded).toHaveBeenCalledTimes(1);
      expect(onFailed).not.toHaveBeenCalled();
      expect(queryClient.getQueryData<FlatPage>(paletteSearchKey)?.items.map((it) => it.id)).toEqual(['msg_2']);
      expect(queryClient.getQueryData<FlatPage>(contactSearchKey)?.items.map((it) => it.id)).toEqual(['msg_2']);
      expect(queryClient.getQueryData<InfiniteData<FlatPage>>(infiniteSearchKey)?.pages[0]?.items.map((it) => it.id)).toEqual(['msg_2']);
    } finally {
      postSpy.mockRestore();
    }
  });
});
