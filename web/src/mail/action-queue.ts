import type { QueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { mailFoldersKey, type MailFolder } from './api';
import type { ListRow, UndoPoint } from './mail-list-rows';
import {
  cancelMailListQueries,
  executeMailAction,
  invalidateMailTriageQueries,
  recordSuccessfulMoveSuggestions,
  removeRowsFromMailCaches,
  type MailActionRequest,
  type MailActionResult,
  type QueuedMoveAction,
} from './triage-api';
import { claimMoves, stillUndoable, undoMoves, type MovedMessage } from './undo';
import type { MailSelection } from './unified-nav';

export type QueueEntryState =
  | 'queued'
  | 'running'
  | 'settling'
  | 'succeeded'
  | 'cancelled'
  | 'failed';

export interface MailScopeSnapshot {
  selection: MailSelection;
  selectedFolderRole: string | undefined;
  searchActive: boolean;
  scopeKey: string;
}

export interface HiddenMoveEntry {
  readonly id: number;
  readonly action: QueuedMoveAction;
  readonly rowIDs: ReadonlySet<string>;
  readonly keepInActiveList: boolean;
  readonly destinationFolderID?: string;
  readonly destinationFolderRole?: string;
  readonly sourceScopeKey: string;
}

type EntryDoneOutcome =
  | { ok: true; result: MailActionResult }
  | { ok: false; error?: unknown; cancelled?: boolean };

export interface QueuedMailActionEntry {
  readonly id: number;
  readonly action: QueuedMoveAction;
  readonly rows: readonly ListRow[];
  readonly rowIDs: readonly string[];
  readonly rowIDSet: ReadonlySet<string>;
  readonly request: MailActionRequest;
  readonly keepInActiveList: boolean;
  readonly removesFromViews: boolean;
  readonly destinationFolderID?: string;
  readonly destinationFolderRole?: string;
  readonly destinationLabel?: string;
  readonly sourceScopeKey: string;
  readonly before: UndoPoint;
  readonly toastID: string;
  state: QueueEntryState;
  hidden: boolean;
  undoRequested: boolean;
  undoStarted: boolean;
  result?: MailActionResult;
  claimToken?: number;
  readonly donePromise: Promise<EntryDoneOutcome>;
  readonly resolveDone: (outcome: EntryDoneOutcome) => void;
  readonly onSucceeded?: (entry: QueuedMailActionEntry, result: MailActionResult) => void;
  readonly onFailed?: (entry: QueuedMailActionEntry, error: unknown) => void;
}

export interface EnqueueMoveParams {
  action: QueuedMoveAction;
  rows: ListRow[];
  request: MailActionRequest;
  keepInActiveList: boolean;
  removesFromViews: boolean;
  destinationFolderRole?: string;
  destinationLabel?: string;
  sourceScopeKey: string;
  before: UndoPoint;
  toastID: string;
  onSucceeded?: (entry: QueuedMailActionEntry, result: MailActionResult) => void;
  onFailed?: (entry: QueuedMailActionEntry, error: unknown) => void;
}

export interface UndoQueueCallbacks {
  onBeforeServerUndo?: () => void;
  onRestored: (before: UndoPoint) => void;
  onError: (error: unknown) => void;
  onAlreadySuperseded: () => void;
}

export interface MailActionQueueDeps {
  execute: (req: MailActionRequest) => Promise<MailActionResult>;
  undoMoves: (moved: MovedMessage[]) => Promise<void>;
  claimMoves: (moved: MovedMessage[]) => number;
  stillUndoable: (token: number, moved: MovedMessage[]) => MovedMessage[];
  onEntryCommitted?: (entry: QueuedMailActionEntry, result: MailActionResult) => void;
  onDrain?: (settlingEntries: readonly QueuedMailActionEntry[]) => Promise<void>;
}

const EMPTY_HIDDEN_SET: ReadonlySet<string> = new Set();
const EMPTY_HIDDEN_ENTRIES: readonly HiddenMoveEntry[] = [];
const MAX_RETAINED_SETTLED_ENTRIES = 200;

/**
 * Reports whether an optimistic move hides its rows from the Mail list the
 * User is currently viewing. Moves never hide rows inside their own
 * destination folder (e.g. a queued Trash move stays visible if the User
 * opens Trash while the queue drains).
 */
export function isEntryHiddenInScope(entry: HiddenMoveEntry, scope: MailScopeSnapshot): boolean {
  if (entry.keepInActiveList && scope.scopeKey === entry.sourceScopeKey) {
    return false;
  }
  switch (entry.action) {
    case 'trash':
      return !(!scope.searchActive && scope.selection.kind === 'folder' && scope.selectedFolderRole === 'trash');
    case 'spam':
      return !(!scope.searchActive && scope.selection.kind === 'folder' && scope.selectedFolderRole === 'spam');
    case 'archive':
      if (!scope.searchActive && scope.selection.kind === 'folder' && scope.selectedFolderRole === 'archive') {
        return false;
      }
      if (
        !scope.searchActive &&
        scope.selection.kind === 'unified' &&
        (scope.selection.id === 'all_mail' || scope.selection.id === 'flagged')
      ) {
        return false;
      }
      return true;
    case 'not_spam':
    case 'move_to_inbox':
      if (!scope.searchActive && scope.selection.kind === 'folder' && scope.selectedFolderRole === 'inbox') {
        return false;
      }
      if (
        !scope.searchActive &&
        scope.selection.kind === 'unified' &&
        (scope.selection.id === 'all_inboxes' || scope.selection.id === 'all_mail' || scope.selection.id === 'flagged')
      ) {
        return false;
      }
      if (!scope.searchActive && scope.selection.kind === 'mail_view') {
        return false;
      }
      return true;
    case 'move': {
      if (
        !scope.searchActive &&
        scope.selection.kind === 'folder' &&
        entry.destinationFolderID &&
        scope.selection.id === entry.destinationFolderID
      ) {
        return false;
      }
      const movesToTrashOrSpam =
        entry.destinationFolderRole === 'trash' || entry.destinationFolderRole === 'spam';
      if (
        !movesToTrashOrSpam &&
        !scope.searchActive &&
        scope.selection.kind === 'unified' &&
        (scope.selection.id === 'all_mail' || scope.selection.id === 'flagged')
      ) {
        return false;
      }
      return true;
    }
  }
}

/** Collects every row ID hidden in `scope` across all active optimistic moves. */
export function getHiddenRowIDsForScope(
  entries: readonly HiddenMoveEntry[],
  scope: MailScopeSnapshot,
): ReadonlySet<string> {
  if (entries.length === 0) return EMPTY_HIDDEN_SET;
  let out: Set<string> | null = null;
  for (const entry of entries) {
    if (!isEntryHiddenInScope(entry, scope)) continue;
    if (out === null) out = new Set();
    for (const id of entry.rowIDs) out.add(id);
  }
  return out ?? EMPTY_HIDDEN_SET;
}

/**
 * Checks whether a rendered list row is hidden by `hiddenIDs`. Single-message
 * rows also match by `messageID` so switching between flat and grouped modes
 * keeps a queued single-message move hidden without hiding multi-message
 * conversations when only one message in them was targeted.
 */
export function isRowHiddenBySet(
  row: Pick<ListRow, 'id' | 'messageID' | 'count'>,
  hiddenIDs: ReadonlySet<string>,
): boolean {
  if (hiddenIDs.size === 0) return false;
  if (hiddenIDs.has(row.id)) return true;
  if (row.count === 1 && hiddenIDs.has(row.messageID)) return true;
  return false;
}

/**
 * Per-user FIFO background queue for optimistic Mail move actions (Trash,
 * Archive, Move, Spam, Not spam, Move to Inbox).
 *
 * Rows disappear synchronously via `getHiddenEntries()`, server calls run
 * strictly in order without blocking subsequent deletes, Undo works whether
 * an entry is still queued, in flight, or completed, and failures roll back
 * the row in place without stalling later queued work.
 */
export class MailActionQueue {
  private readonly deps: MailActionQueueDeps;
  private nextID = 0;
  private readonly pending: QueuedMailActionEntry[] = [];
  private readonly entriesByID = new Map<number, QueuedMailActionEntry>();
  private readonly settledOrder: number[] = [];
  private running: QueuedMailActionEntry | null = null;
  private draining = false;
  private hiddenEntries: readonly HiddenMoveEntry[] = EMPTY_HIDDEN_ENTRIES;
  private readonly listeners = new Set<() => void>();

  constructor(deps: MailActionQueueDeps) {
    this.deps = deps;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getHiddenEntries = (): readonly HiddenMoveEntry[] => this.hiddenEntries;

  getEntry(id: number): QueuedMailActionEntry | undefined {
    return this.entriesByID.get(id);
  }

  get pendingCount(): number {
    return this.pending.length + (this.running ? 1 : 0);
  }

  isRowHiddenInScope(rowID: string, scope: MailScopeSnapshot): boolean {
    for (const entry of this.hiddenEntries) {
      if (entry.rowIDs.has(rowID) && isEntryHiddenInScope(entry, scope)) {
        return true;
      }
    }
    return false;
  }

  enqueue(params: EnqueueMoveParams): QueuedMailActionEntry {
    let resolveDone!: (outcome: EntryDoneOutcome) => void;
    const donePromise = new Promise<EntryDoneOutcome>((resolve) => {
      resolveDone = resolve;
    });
    const rowIDs = [...params.request.rowIDs];
    const entry: QueuedMailActionEntry = {
      id: ++this.nextID,
      action: params.action,
      rows: [...params.rows],
      rowIDs,
      rowIDSet: new Set(rowIDs),
      request: { ...params.request, rowIDs },
      keepInActiveList: params.keepInActiveList,
      removesFromViews: params.removesFromViews,
      destinationFolderID: params.request.destinationFolderID,
      destinationFolderRole: params.destinationFolderRole,
      destinationLabel: params.destinationLabel,
      sourceScopeKey: params.sourceScopeKey,
      before: params.before,
      toastID: params.toastID,
      state: 'queued',
      hidden: !params.keepInActiveList,
      undoRequested: false,
      undoStarted: false,
      donePromise,
      resolveDone,
      onSucceeded: params.onSucceeded,
      onFailed: params.onFailed,
    };

    this.entriesByID.set(entry.id, entry);
    this.pending.push(entry);
    this.rebuildAndEmit();
    if (!this.draining) {
      void this.drain();
    }
    return entry;
  }

  async undo(entryID: number, callbacks: UndoQueueCallbacks): Promise<void> {
    const entry = this.entriesByID.get(entryID);
    if (!entry || entry.undoStarted) return;
    entry.undoStarted = true;
    entry.undoRequested = true;

    if (entry.state === 'queued') {
      entry.state = 'cancelled';
      entry.hidden = false;
      const idx = this.pending.indexOf(entry);
      if (idx >= 0) this.pending.splice(idx, 1);
      this.recordSettled(entry.id);
      this.rebuildAndEmit();
      entry.resolveDone({ ok: false, cancelled: true });
      callbacks.onRestored(entry.before);
      return;
    }

    if (entry.state === 'failed' || entry.state === 'cancelled') {
      return;
    }

    let announcedPendingUndo = false;
    if (entry.state === 'running') {
      announcedPendingUndo = true;
      callbacks.onBeforeServerUndo?.();
      const outcome = await entry.donePromise;
      if (!outcome.ok) {
        callbacks.onRestored(entry.before);
        return;
      }
    }

    const result = entry.result;
    const token = entry.claimToken;
    if (!result || result.moved.length === 0 || token === undefined) {
      if (entry.hidden || entry.state === 'settling') {
        entry.hidden = false;
        if (entry.state === 'settling') entry.state = 'succeeded';
        this.rebuildAndEmit();
      }
      callbacks.onRestored(entry.before);
      return;
    }

    const moved = this.deps.stillUndoable(token, result.moved);
    if (moved.length === 0) {
      callbacks.onAlreadySuperseded();
      return;
    }

    if (!announcedPendingUndo) {
      callbacks.onBeforeServerUndo?.();
    }

    try {
      await this.deps.undoMoves(moved);
    } catch (error) {
      callbacks.onError(error);
      return;
    }

    if (entry.hidden || entry.state === 'settling') {
      entry.hidden = false;
      if (entry.state === 'settling') entry.state = 'succeeded';
      this.rebuildAndEmit();
    }
    callbacks.onRestored(entry.before);
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    let hadCompletedWork = false;

    try {
      while (this.pending.length > 0) {
        const entry = this.pending.shift()!;
        if (entry.state !== 'queued') continue;
        entry.state = 'running';
        this.running = entry;
        try {
          const result = await this.deps.execute(entry.request);
          entry.result = result;
          entry.claimToken = result.moved.length > 0 ? this.deps.claimMoves(result.moved) : undefined;
          entry.state = entry.hidden ? 'settling' : 'succeeded';
          hadCompletedWork = true;
          this.running = null;
          this.deps.onEntryCommitted?.(entry, result);
          if (!entry.hidden) {
            this.recordSettled(entry.id);
          }
          entry.resolveDone({ ok: true, result });
          if (!entry.undoRequested) {
            entry.onSucceeded?.(entry, result);
          }
        } catch (error) {
          entry.state = 'failed';
          entry.hidden = false;
          this.running = null;
          this.recordSettled(entry.id);
          this.rebuildAndEmit();
          entry.resolveDone({ ok: false, error });
          if (!entry.undoRequested) {
            entry.onFailed?.(entry, error);
          }
        }
      }
    } finally {
      this.running = null;
      this.draining = false;
    }

    if (!hadCompletedWork) return;

    // Snapshot settling entries that have not been undone and keep them hidden
    // until post-drain cache invalidation completes so no earlier refetch can
    // briefly resurrect a committed move.
    const settling: QueuedMailActionEntry[] = [];
    for (const entry of this.entriesByID.values()) {
      if (entry.state === 'settling' && entry.hidden && !entry.undoRequested) {
        settling.push(entry);
      }
    }

    try {
      await this.deps.onDrain?.(settling);
    } finally {
      let changed = false;
      for (const entry of settling) {
        if (entry.state === 'settling') {
          entry.state = 'succeeded';
          entry.hidden = false;
          this.recordSettled(entry.id);
          changed = true;
        }
      }
      if (changed) {
        this.rebuildAndEmit();
      }
    }
  }

  private recordSettled(id: number) {
    this.settledOrder.push(id);
    while (this.settledOrder.length > MAX_RETAINED_SETTLED_ENTRIES) {
      const oldest = this.settledOrder.shift()!;
      const candidate = this.entriesByID.get(oldest);
      if (candidate && !candidate.hidden && candidate.state !== 'queued' && candidate.state !== 'running') {
        this.entriesByID.delete(oldest);
      }
    }
  }

  private rebuildAndEmit() {
    const next: HiddenMoveEntry[] = [];
    for (const entry of this.entriesByID.values()) {
      if (!entry.hidden) continue;
      next.push({
        id: entry.id,
        action: entry.action,
        rowIDs: entry.rowIDSet,
        keepInActiveList: entry.keepInActiveList,
        destinationFolderID: entry.destinationFolderID,
        destinationFolderRole: entry.destinationFolderRole,
        sourceScopeKey: entry.sourceScopeKey,
      });
    }
    this.hiddenEntries = next.length === 0 ? EMPTY_HIDDEN_ENTRIES : next;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}

/**
 * Checks whether a TanStack Query cache key represents a source list from
 * which a committed move should strip its rows, skipping the move's own
 * destination folder or views that retain the moved mail.
 */
function shouldStripCacheQueryForEntry(
  entry: HiddenMoveEntry,
  queryKey: readonly unknown[],
  foldersByID: ReadonlyMap<string, MailFolder>,
): boolean {
  const kind = queryKey[2];
  if (kind !== 'messages' && kind !== 'conversations') return true;
  const folderID = typeof queryKey[4] === 'string' ? queryKey[4] : '';
  const view = typeof queryKey[5] === 'string' ? queryKey[5] : '';
  if (folderID) {
    const role = foldersByID.get(folderID)?.role ?? '';
    return isEntryHiddenInScope(entry, {
      selection: { kind: 'folder', id: folderID },
      selectedFolderRole: role,
      searchActive: false,
      scopeKey: '',
    });
  }
  if (view === 'all_inboxes' || view === 'all_mail' || view === 'flagged' || view === 'drafts' || view === 'sent' || view === 'snoozed') {
    return isEntryHiddenInScope(entry, {
      selection: { kind: 'unified', id: view },
      selectedFolderRole: undefined,
      searchActive: false,
      scopeKey: '',
    });
  }
  return true;
}

const queuesByClient = new WeakMap<QueryClient, Map<string, MailActionQueue>>();

/** Returns the per-user optimistic move queue attached to `queryClient`. */
export function getMailActionQueue(queryClient: QueryClient, userID: string): MailActionQueue {
  let byUser = queuesByClient.get(queryClient);
  if (!byUser) {
    byUser = new Map();
    queuesByClient.set(queryClient, byUser);
  }
  let queue = byUser.get(userID);
  if (!queue) {
    const foldersMap = () => {
      const list = queryClient.getQueryData<MailFolder[]>(mailFoldersKey(userID)) ?? [];
      return new Map(list.map((f) => [f.id, f]));
    };
    const stripCommittedEntry = (entry: QueuedMailActionEntry) => {
      if (entry.keepInActiveList || entry.undoRequested) return;
      const byID = foldersMap();
      const hiddenEntry: HiddenMoveEntry = {
        id: entry.id,
        action: entry.action,
        rowIDs: entry.rowIDSet,
        keepInActiveList: entry.keepInActiveList,
        destinationFolderID: entry.destinationFolderID,
        destinationFolderRole: entry.destinationFolderRole,
        sourceScopeKey: entry.sourceScopeKey,
      };
      removeRowsFromMailCaches(queryClient, userID, entry.rowIDSet, {
        includeViews: entry.removesFromViews,
        includeSearch: true,
        predicate: (queryKey) => shouldStripCacheQueryForEntry(hiddenEntry, queryKey, byID),
      });
    };
    queue = new MailActionQueue({
      execute: executeMailAction,
      undoMoves: (moved) => undoMoves(queryClient, userID, moved, false),
      claimMoves,
      stillUndoable,
      onEntryCommitted: (entry, result) => {
        stripCommittedEntry(entry);
        recordSuccessfulMoveSuggestions(queryClient, userID, entry.request, result);
      },
      onDrain: async (settlingEntries) => {
        await cancelMailListQueries(queryClient, userID);
        for (const entry of settlingEntries) {
          stripCommittedEntry(entry);
        }
        await invalidateMailTriageQueries(queryClient, userID);
      },
    });
    byUser.set(userID, queue);
  }
  return queue;
}

/** Subscribes a React component to the currently hidden optimistic move entries. */
export function useHiddenMailMoves(queryClient: QueryClient, userID: string): readonly HiddenMoveEntry[] {
  const queue = getMailActionQueue(queryClient, userID);
  return useSyncExternalStore(queue.subscribe, queue.getHiddenEntries, queue.getHiddenEntries);
}
