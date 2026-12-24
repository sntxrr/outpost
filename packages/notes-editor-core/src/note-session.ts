import { formatLinkUpdates, type LinkUpdateSummary } from './link-updates';
import {
  threeWayMergeLines,
  type ThreeWayMergeConflict,
  type ThreeWayMergeResult,
  type ThreeWayMergeSuccess,
} from './three-way-merge';

export {
  formatLinkUpdates,
  threeWayMergeLines,
  type LinkUpdateSummary,
  type ThreeWayMergeConflict,
  type ThreeWayMergeResult,
  type ThreeWayMergeSuccess,
};

export type NoteRefreshSubscribe = (
  itemID: string,
  onRefresh: (reconnect: boolean) => void,
) => () => void;

export interface NoteDocument {
  content: string;
  etag: string;
  id: string;
  in_note_folder: boolean;
  modified_at: string;
  name: string;
  note_folder_id?: string;
  parent_id?: string;
  path: string;
  rel_path?: string;
  size_bytes: number;
  title: string;
}

export interface NoteSaveResult {
  etag: string;
  id: string;
  in_note_folder: boolean;
  modified_at: string;
  name: string;
  note_folder_id?: string;
  parent_id?: string;
  path: string;
  rel_path?: string;
  size_bytes: number;
  title: string;
}

export interface NoteRenameResult extends NoteSaveResult {
  content?: string;
  link_updates?: LinkUpdateSummary;
}

export type RecoveryAction = 'copy' | 'recreate';
export interface RecoveryAttempt {
  action: RecoveryAction;
  params: Omit<CreateNoteParams, 'content'>;
}

export interface NoteDraft {
  base: NoteDocument;
  content: string;
  conflicted: boolean;
  attempt?: RecoveryAttempt;
  attemptedSave?: string;
}

interface HttpErrorLike {
  readonly status: number;
  readonly code?: string;
  readonly message?: string;
}

function isHttpErrorLike(error: unknown): error is HttpErrorLike {
  return typeof error === 'object' && error !== null && typeof (error as { status?: unknown }).status === 'number';
}


export type NoteProblem = { kind: 'missing' } | { kind: 'conflict'; latest?: NoteDocument };
export type NoteSaveStatus = 'idle' | 'dirty' | 'saving' | 'saved';
export type NoteLocalDraftState = 'pending' | 'stored' | 'failed';
export type NoteLoadingState = 'opening' | 'indexing' | 'ready' | 'error';

export interface NoteSessionSnapshot {
  readonly doc: NoteDocument | null;
  readonly source: { readonly content: string; readonly revision: number };
  /**
   * Increments only on full document replacements (initial open, external
   * replace while clean, reloadLatest, discard, recovery restore) — NOT on
   * silent 3-way auto-merges, so editors can patch merged remote lines in place
   * while preserving cursor position, undo history, and IME composition.
   */
  readonly resetRevision: number;
  readonly draftContent: string;
  readonly draftOrigin: string | null;
  readonly loading: NoteLoadingState;
  readonly problem: NoteProblem | null;
  readonly comparisonDraft: string;
  readonly offline: boolean;
  readonly local: NoteLocalDraftState;
  readonly status: NoteSaveStatus;
  readonly isDirty: boolean;
  readonly notice: string;
  readonly error: string;
  readonly working: boolean;
}

export interface CreateNoteParams {
  parentID?: string;
  name?: string;
  content?: string;
  templateID?: string;
  idempotencyKey?: string;
  driveDestination?: boolean;
  autoNumber?: boolean;
}

export interface NoteSessionTransport {
  getNote: (itemID: string, signal?: AbortSignal) => Promise<NoteDocument>;
  saveNote: (itemID: string, content: string, etag: string) => Promise<NoteSaveResult>;
  renameNote: (itemID: string, name: string, etag?: string) => Promise<NoteRenameResult>;
  createNote: (params: CreateNoteParams) => Promise<NoteDocument>;
}

export interface NoteSessionRecoveryStorage {
  readDraft: () => Promise<NoteDraft | undefined>;
  writeDraft: (draft: NoteDraft | undefined) => Promise<void>;
}

export type NoteSessionTimerHandle = unknown;

export interface NoteSessionTimers {
  setTimeout: (callback: () => void, delayMs: number) => NoteSessionTimerHandle;
  clearTimeout: (handle: NoteSessionTimerHandle) => void;
  now?: () => Date;
}

export interface NoteSessionConnectivityCallbacks {
  onOnline: () => void;
  onOffline: () => void;
  onHidden: () => void;
}

export interface NoteSessionConnectivity {
  subscribe: (callbacks: NoteSessionConnectivityCallbacks) => () => void;
}

export interface NoteSessionOptions {
  itemID: string;
  initialDoc?: NoteDocument | null;
  transport: NoteSessionTransport;
  recovery: NoteSessionRecoveryStorage;
  timers: NoteSessionTimers;
  connectivity?: NoteSessionConnectivity;
  subscribeRefresh?: NoteRefreshSubscribe;
  onListsChanged?: () => void;
  newIdempotencyKey: () => string;
}

export interface NoteSession {
  getSnapshot: () => NoteSessionSnapshot;
  subscribe: (listener: () => void) => () => void;
  start: () => void;
  dispose: () => void;
  dirty: () => boolean;
  draft: () => string;
  pending: () => boolean;
  setReadOnly: (readOnly: boolean) => void;
  onChange: (content: string, origin?: string | null, sourceRevision?: number) => void;
  flushSave: () => Promise<void>;
  rename: (name: string) => Promise<boolean | undefined>;
  reloadLatest: () => Promise<boolean | undefined>;
  createRecovery: (action: RecoveryAction) => Promise<NoteDocument | undefined>;
  discard: () => Promise<void>;
  refresh: () => void;
  overwrite: (etag: string) => Promise<void>;
}

const autosaveDelay = 450;
const retryDelay = 2000;
const recoveryDelay = 150;
const refreshDefaultDelay = 50;
const savedStatusDuration = 2000;
const noticeDuration = 4000;
const maxConflictMergeRetries = 3;

function isMissing(error: unknown): boolean {
  return isHttpErrorLike(error) && (error.status === 404 || error.code === 'not_markdown');
}

function isConflict(error: unknown): boolean {
  return isHttpErrorLike(error) && error.status === 412 && error.code === 'version_conflict';
}

function isDisconnected(error: unknown): boolean {
  return error instanceof TypeError ||
    (isHttpErrorLike(error) && [502, 503, 504].includes(error.status));
}

function isIndexingError(error: unknown): boolean {
  return isHttpErrorLike(error) && error.code === 'drive_indexing';
}

function errorMessage(error: unknown, fallback: string): string {
  return isHttpErrorLike(error) && typeof error.message === 'string' && error.message
    ? error.message
    : fallback;
}

function isNoteDocument(value: unknown): value is NoteDocument {
  return typeof value === 'object' && value !== null && 'content' in value && 'etag' in value;
}

function fileCopyName(doc: NoteDocument, conflict: boolean, now: () => Date): string {
  const current = now();
  const part = (value: number) => String(value).padStart(2, '0');
  const date = `${current.getFullYear()}-${part(current.getMonth() + 1)}-${part(current.getDate())}`;
  const time = `${part(current.getHours())}-${part(current.getMinutes())}`;
  const suffix = conflict ? ` (conflict ${date} ${time}).md` : ' (recovered).md';
  const title = doc.title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim() || 'Recovered note';
  const encoder = new TextEncoder();
  let bytes = encoder.encode(suffix).length;
  let stem = '';
  for (const character of title) {
    bytes += encoder.encode(character).length;
    if (bytes > 255) break;
    stem += character;
  }
  return stem + suffix;
}

export function createNoteSession(options: NoteSessionOptions): NoteSession {
  const {
    itemID,
    transport,
    recovery,
    timers,
    connectivity,
    subscribeRefresh,
    onListsChanged,
    newIdempotencyKey,
  } = options;
  const now = timers.now ?? (() => new Date());
  const seededDoc = options.initialDoc ?? null;

  let snapshot: NoteSessionSnapshot = seededDoc
    ? {
        doc: seededDoc,
        source: { content: seededDoc.content, revision: 1 },
        resetRevision: 1,
        draftContent: seededDoc.content,
        draftOrigin: null,
        loading: 'ready',
        problem: null,
        comparisonDraft: '',
        offline: false,
        local: 'pending',
        status: 'idle',
        isDirty: false,
        notice: '',
        error: '',
        working: false,
      }
    : {
        doc: null,
        source: { content: '', revision: 0 },
        resetRevision: 0,
        draftContent: '',
        draftOrigin: null,
        loading: 'opening',
        problem: null,
        comparisonDraft: '',
        offline: false,
        local: 'pending',
        status: 'idle',
        isDirty: false,
        notice: '',
        error: '',
        working: false,
      };

  const listeners = new Set<() => void>();

  interface PendingMergeGuard {
    readonly preMergeBase: NoteDocument;
    readonly preMergeDraft: string;
    readonly revision: number;
  }

  let active = false;
  let epoch = 0;
  let base: NoteDocument | null = seededDoc;
  let draftContent = seededDoc ? seededDoc.content : '';
  let hasHydratedFromServer = false;
  let recoveryApplied = false;
  let recoverySettled = false;
  let preserveStoredDraft = false;
  let userEdited = false;
  let conflictPending = false;
  let conflictRetries = 0;
  let lastMerge: PendingMergeGuard | null = null;
  let problem: NoteProblem | null = null;
  let offline = false;
  let readOnly = false;
  let validate = false;
  let validating = false;
  let refreshQueued = false;
  let reader: AbortController | null = null;
  let refreshPromise: Promise<void> | null = null;
  let recoveryRead: Promise<NoteDraft | undefined> | null = null;
  let attempt: RecoveryAttempt | undefined;
  let attemptedSave: string | undefined;
  let saveFailed = false;
  let operation: Promise<unknown> | null = null;
  let flushPromise: Promise<void> | null = null;
  let saveTimer: NoteSessionTimerHandle | undefined;
  let refreshTimer: NoteSessionTimerHandle | undefined;
  let savedTimer: NoteSessionTimerHandle | undefined;
  let recoveryTimer: NoteSessionTimerHandle | undefined;
  let noticeTimer: NoteSessionTimerHandle | undefined;
  let storageRevision = 0;
  let unsubscribeConnectivity: (() => void) | null = null;
  let unsubscribeRefresh: (() => void) | null = null;

  function isAlive(runEpoch: number): boolean {
    return active && epoch === runEpoch;
  }

  function dirty(): boolean {
    return Boolean(base && (
      draftContent !== base.content ||
      (attemptedSave !== undefined && draftContent !== attemptedSave)
    ));
  }

  function draft(): string {
    return draftContent;
  }

  function pending(): boolean {
    return Boolean(operation);
  }

  function emit(next: NoteSessionSnapshot) {
    snapshot = next;
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) listener();
    }
  }

  function update(changes: Partial<NoteSessionSnapshot>, runEpoch = epoch) {
    if (!isAlive(runEpoch)) return;
    const next: NoteSessionSnapshot = {
      ...snapshot,
      ...changes,
      draftContent,
      draftOrigin: 'draftOrigin' in changes ? (changes.draftOrigin ?? null) : snapshot.draftOrigin,
      isDirty: dirty(),
    };
    let changed = false;
    for (const key of Object.keys(next) as Array<keyof NoteSessionSnapshot>) {
      if (!Object.is(snapshot[key], next[key])) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    emit(next);
  }

  function clearSaveTimer() {
    if (saveTimer !== undefined) {
      timers.clearTimeout(saveTimer);
      saveTimer = undefined;
    }
  }

  function clearRefreshTimer() {
    if (refreshTimer !== undefined) {
      timers.clearTimeout(refreshTimer);
      refreshTimer = undefined;
    }
  }

  function clearSavedTimer() {
    if (savedTimer !== undefined) {
      timers.clearTimeout(savedTimer);
      savedTimer = undefined;
    }
  }

  function clearRecoveryTimer() {
    if (recoveryTimer !== undefined) {
      timers.clearTimeout(recoveryTimer);
      recoveryTimer = undefined;
    }
  }

  function clearNoticeTimer() {
    if (noticeTimer !== undefined) {
      timers.clearTimeout(noticeTimer);
      noticeTimer = undefined;
    }
  }

  function persistDraft(): Promise<void> {
    clearRecoveryTimer();
    if (preserveStoredDraft) return Promise.resolve();
    const revision = ++storageRevision;
    const runEpoch = epoch;
    const writeNow = (): Promise<void> => {
      if (revision !== storageRevision || preserveStoredDraft) return Promise.resolve();
      const entry: NoteDraft | undefined = base && dirty() ? {
        base,
        content: draftContent,
        conflicted: problem?.kind === 'conflict',
        attempt,
        attemptedSave,
      } : undefined;
      if (entry) update({ local: 'pending' }, runEpoch);

      let writePromise: Promise<void>;
      try {
        writePromise = recovery.writeDraft(entry);
      } catch (error) {
        writePromise = Promise.reject(error);
      }

      return writePromise.then(
        () => { if (revision === storageRevision) update({ local: 'stored' }, runEpoch); },
        () => { if (revision === storageRevision) update({ local: 'failed' }, runEpoch); },
      );
    };

    // Never overwrite an unread crash-recovery draft before recovery.readDraft() settles.
    if (!recoverySettled && recoveryRead) {
      return recoveryRead.then(() => writeNow());
    }
    return writeNow();
  }

  function announce(notice: string, runEpoch = epoch) {
    if (!isAlive(runEpoch)) return;
    clearNoticeTimer();
    update({ notice }, runEpoch);
    noticeTimer = timers.setTimeout(() => {
      noticeTimer = undefined;
      update({ notice: '' }, runEpoch);
    }, noticeDuration);
  }

  function setProblem(nextProblem: NoteProblem | null, runEpoch = epoch) {
    problem = nextProblem;
    if (nextProblem) clearSaveTimer();
    update({ problem: nextProblem, comparisonDraft: nextProblem ? draftContent : '' }, runEpoch);
  }

  function showDraft(runEpoch = epoch) {
    if (!isAlive(runEpoch)) return;
    emit({
      ...snapshot,
      loading: 'ready',
      doc: base,
      resetRevision: snapshot.resetRevision + 1,
      source: { revision: snapshot.source.revision + 1, content: draftContent },
      draftContent,
      draftOrigin: null,
      isDirty: dirty(),
    });
  }

  function applyMergedDraft(
    previousBase: NoteDocument,
    previousDraft: string,
    latestDoc: NoteDocument,
    mergedContent: string,
    runEpoch = epoch,
  ) {
    if (!isAlive(runEpoch)) return;
    const draftChanged = mergedContent !== previousDraft;
    const nextRevision = draftChanged ? snapshot.source.revision + 1 : snapshot.source.revision;
    base = latestDoc;
    draftContent = mergedContent;
    attempt = undefined;
    saveFailed = false;
    preserveStoredDraft = false;
    problem = null;
    if (draftChanged) {
      lastMerge = {
        preMergeBase: previousBase,
        preMergeDraft: previousDraft,
        revision: nextRevision,
      };
    }
    update({
      doc: base,
      problem: null,
      comparisonDraft: '',
      error: '',
      loading: 'ready',
      draftOrigin: null,
      ...(draftChanged ? { source: { revision: nextRevision, content: draftContent } } : {}),
    }, runEpoch);
  }

  function reconcileEarlyRecovery(restored: NoteDraft, runEpoch: number) {
    if (!isAlive(runEpoch) || recoveryApplied || hasHydratedFromServer) return;
    recoveryApplied = true;
    recoveryRead = null;
    if (!userEdited) {
      base = restored.base;
      draftContent = restored.content;
      attempt = restored.attempt;
      attemptedSave = restored.attemptedSave;
      if (restored.conflicted) {
        problem = { kind: 'conflict' };
        clearSaveTimer();
      }
      update({
        local: 'stored',
        loading: 'ready',
        doc: base,
        draftOrigin: null,
        resetRevision: snapshot.resetRevision + 1,
        source: { revision: snapshot.source.revision + 1, content: draftContent },
        ...(restored.conflicted ? { problem, comparisonDraft: draftContent } : {}),
      }, runEpoch);
      return;
    }

    // User already typed onto initialDoc before recovery.readDraft() finished.
    if (restored.content === draftContent) {
      base = restored.base;
      attempt = restored.attempt;
      attemptedSave = restored.attemptedSave;
      return;
    }
    if (base && restored.base.content === base.content) {
      const merged = threeWayMergeLines(base.content, draftContent, restored.content);
      if (merged.ok) {
        const previousDraft = draftContent;
        const draftChanged = merged.content !== previousDraft;
        const nextRevision = draftChanged ? snapshot.source.revision + 1 : snapshot.source.revision;
        base = restored.base;
        draftContent = merged.content;
        if (draftChanged) {
          lastMerge = {
            preMergeBase: restored.base,
            preMergeDraft: previousDraft,
            revision: nextRevision,
          };
        }
        update({
          doc: base,
          draftOrigin: null,
          ...(draftChanged ? { source: { revision: nextRevision, content: draftContent } } : {}),
        }, runEpoch);
        return;
      }
    }
    // Early typing overlaps the unread crash-recovery draft: surface it in the
    // conflict compare view and refuse to overwrite stored recovery until resolved.
    preserveStoredDraft = true;
    setProblem({ kind: 'conflict', latest: { ...restored.base, content: restored.content } }, runEpoch);
  }

  function adopt(loaded: NoteDocument, runEpoch = epoch, guardStalePreAdoptEdits = false) {
    if (!isAlive(runEpoch)) return;
    const previousBase = base;
    const previousDraft = draftContent;
    const resetEditor = !previousBase || previousDraft !== loaded.content;
    const clearStatus = resetEditor || dirty() || Boolean(problem);
    const nextRevision = resetEditor ? snapshot.source.revision + 1 : snapshot.source.revision;
    clearSaveTimer();
    base = loaded;
    draftContent = loaded.content;
    attempt = undefined;
    attemptedSave = undefined;
    saveFailed = false;
    conflictPending = false;
    conflictRetries = 0;
    // When adopting newer server content over an already-open document (for
    // example, initial background reconciliation after opening from `initialDoc`),
    // keep a merge guard so debounced or IME-deferred keystrokes still tagged
    // with the pre-adopt `sourceRevision` 3-way merge instead of overwriting the
    // remote lines under the fresh ETag.
    lastMerge =
      guardStalePreAdoptEdits && previousBase && resetEditor
        ? {
            preMergeBase: previousBase,
            preMergeDraft: previousDraft,
            revision: nextRevision,
          }
        : null;
    preserveStoredDraft = false;
    problem = null;
    update({
      doc: loaded,
      problem: null,
      comparisonDraft: '',
      error: '',
      loading: 'ready',
      draftOrigin: null,
      ...(clearStatus ? { status: 'idle' } : {}),
      ...(resetEditor
        ? {
            resetRevision: snapshot.resetRevision + 1,
            source: { revision: nextRevision, content: loaded.content },
          }
        : {}),
    }, runEpoch);
  }

  function requestRefresh(shouldValidate = false, delay = refreshDefaultDelay) {
    if (!active) return;
    validate ||= shouldValidate;
    // A new event can shorten a delayed connectivity retry.
    clearRefreshTimer();
    const runEpoch = epoch;
    refreshTimer = timers.setTimeout(() => {
      refreshTimer = undefined;
      if (!isAlive(runEpoch)) return;
      void refresh();
    }, delay);
  }

  function disconnected(runEpoch = epoch) {
    if (!isAlive(runEpoch)) return;
    offline = true;
    validate = true;
    clearSaveTimer();
    update({ offline: true, status: 'idle' }, runEpoch);
    if (dirty()) void persistDraft();
    requestRefresh(true, retryDelay);
  }

  async function refresh() {
    if (!active) return;
    if (operation || reader) {
      refreshQueued = true;
      return;
    }
    const readerController = new AbortController();
    reader = readerController;
    const runEpoch = epoch;
    const mustValidate = validate;
    validate = false;
    validating = mustValidate;
    const previous = base;
    let resumeSave = false;

    const run = (async () => {
      try {
        const currentRecovery = recoveryRead;
        const [latest, restored] = await Promise.all([
          transport.getNote(itemID, readerController.signal).catch((error: unknown) => error),
          currentRecovery,
        ]);
        if (!isAlive(runEpoch) || readerController.signal.aborted) return;

        if (
          restored &&
          !recoveryApplied &&
          !userEdited &&
          (isMissing(latest) || isDisconnected(latest) || isNoteDocument(latest))
        ) {
          recoveryApplied = true;
          recoveryRead = null;
          base = restored.base;
          draftContent = restored.content;
          attempt = restored.attempt;
          attemptedSave = restored.attemptedSave;
          if (restored.conflicted) {
            problem = { kind: 'conflict' };
            clearSaveTimer();
          }
          update({
            local: 'stored',
            loading: 'ready',
            doc: base,
            draftOrigin: null,
            resetRevision: snapshot.resetRevision + 1,
            source: { revision: snapshot.source.revision + 1, content: draftContent },
            ...(restored.conflicted ? { problem, comparisonDraft: draftContent } : {}),
          }, runEpoch);
        }

        if (isNoteDocument(latest)) {
          recoveryRead = null;
          const wasHydrated = hasHydratedFromServer;
          hasHydratedFromServer = true;
          const wasConflictPending = conflictPending;
          conflictPending = false;
          offline = false;
          update({ offline: false }, runEpoch);
          // Storage can commit a write even when the response never reaches
          // the browser. New edits then belong on top of that committed version.
          const previousAttemptedSave = attemptedSave;
          const acknowledged = previousAttemptedSave === latest.content;
          attemptedSave = undefined;
          if (acknowledged) {
            base = latest;
            saveFailed = false;
            conflictRetries = 0;
            setProblem(null, runEpoch);
          }
          const currentBase = base;
          const moved = Boolean(wasHydrated && previous && previous.path !== latest.path);
          const changed = Boolean(wasHydrated && previous && previous.content !== latest.content);
          const currentProblem = problem;
          const mustResolveConflict =
            mustValidate ||
            Boolean(restored) ||
            saveFailed ||
            wasConflictPending ||
            currentProblem?.kind === 'missing' ||
            currentProblem?.kind === 'conflict';

          if (currentProblem?.kind === 'conflict' && currentProblem.latest !== undefined && draftContent !== latest.content) {
            // Preserve an early crash-recovery conflict compare view when local
            // edits collided with an unread recovery draft rather than server.
            if (preserveStoredDraft) return;
            problem = { kind: 'conflict', latest };
            clearSaveTimer();
            // Follow the item's live location while keeping the base bytes and
            // ETag against which local changes were made.
            base = currentBase ? { ...latest, content: currentBase.content, etag: currentBase.etag } : latest;
            update({ problem, comparisonDraft: draftContent, doc: base, error: '' }, runEpoch);
            if (dirty()) void persistDraft();
          } else if (!dirty() || draftContent === latest.content) {
            const wasDirty = dirty();
            adopt(latest, runEpoch, !wasDirty);
            if (restored || wasDirty || previousAttemptedSave !== undefined) void persistDraft();
            if (moved) announce(`Moved to ${latest.path}`, runEpoch);
            else if (changed && !acknowledged) announce('Updated from storage', runEpoch);
          } else if (currentBase && currentBase.content !== latest.content) {
            const staleServerEtag = wasConflictPending && latest.etag === currentBase.etag;
            const exhaustedRetries = wasConflictPending && conflictRetries > maxConflictMergeRetries;
            const merged = staleServerEtag || exhaustedRetries
              ? { ok: false as const }
              : threeWayMergeLines(currentBase.content, draftContent, latest.content);

            if (merged.ok) {
              if (merged.content === latest.content) {
                adopt(latest, runEpoch);
                void persistDraft();
                if (moved) announce(`Moved to ${latest.path}`, runEpoch);
              } else {
                applyMergedDraft(currentBase, draftContent, latest, merged.content, runEpoch);
                void persistDraft();
                if (moved) announce(`Moved to ${latest.path}`, runEpoch);
                resumeSave = true;
              }
            } else if (mustResolveConflict) {
              problem = { kind: 'conflict', latest };
              clearSaveTimer();
              // Follow the item's live location while keeping the base bytes and
              // ETag against which local changes were made.
              base = { ...latest, content: currentBase.content, etag: currentBase.etag };
              update({ problem, comparisonDraft: draftContent, doc: base, error: '' }, runEpoch);
              if (dirty()) void persistDraft();
            } else {
              // Non-validated SSE update with overlapping edits while actively
              // typing: keep base bytes/ETag so the next save validates via 412.
              base = { ...latest, content: currentBase.content, etag: currentBase.etag };
              problem = null;
              update({ doc: base, problem: null, comparisonDraft: '' }, runEpoch);
              if (moved) announce(`Moved to ${latest.path}`, runEpoch);
              if (previousAttemptedSave !== undefined) void persistDraft();
            }
          } else if (currentBase) {
            // A move or metadata-only edit can change the ETag. With the same
            // bytes it is safe to keep writing against the new location.
            if (wasConflictPending && (latest.etag === currentBase.etag || conflictRetries > maxConflictMergeRetries)) {
              problem = { kind: 'conflict', latest };
              clearSaveTimer();
              base = { ...latest, content: currentBase.content, etag: currentBase.etag };
              update({ problem, comparisonDraft: draftContent, doc: base, error: '' }, runEpoch);
              if (dirty()) void persistDraft();
            } else {
              base = latest;
              problem = null;
              update({ doc: base, problem: null, comparisonDraft: '' }, runEpoch);
              if (moved) announce(`Moved to ${latest.path}`, runEpoch);
              if (previousAttemptedSave !== undefined || latest.etag !== currentBase.etag || moved) {
                void persistDraft();
              }
              resumeSave = true;
            }
          }
          return;
        }

        if (isMissing(latest)) {
          recoveryRead = null;
          conflictPending = false;
          offline = false;
          problem = { kind: 'missing' };
          clearSaveTimer();
          update({
            problem,
            comparisonDraft: draftContent,
            offline: false,
            loading: 'ready',
            error: '',
          }, runEpoch);
          if (base && !dirty()) showDraft(runEpoch);
        } else if (isDisconnected(latest) || isIndexingError(latest)) {
          if (!base) {
            update({
              loading: isIndexingError(latest) ? 'indexing' : 'error',
              error: errorMessage(latest, 'Could not connect to storage.'),
            }, runEpoch);
          }
          disconnected(runEpoch);
        } else {
          offline = false;
          if (conflictPending) {
            conflictPending = false;
            problem = { kind: 'conflict' };
            clearSaveTimer();
            update({
              problem,
              comparisonDraft: draftContent,
              loading: base ? 'ready' : 'error',
              offline: false,
              error: errorMessage(latest, 'Could not open this Markdown file.'),
            }, runEpoch);
            if (dirty()) void persistDraft();
            requestRefresh(true, retryDelay);
          } else {
            update({
              loading: base ? 'ready' : 'error',
              offline: false,
              error: errorMessage(latest, 'Could not open this Markdown file.'),
            }, runEpoch);
          }
        }
      } finally {
        if (reader === readerController) {
          reader = null;
          refreshPromise = null;
          validating = false;
          if (isAlive(runEpoch)) {
            if (refreshQueued) {
              refreshQueued = false;
              requestRefresh();
            }
            if (resumeSave) scheduleSave();
          }
        }
      }
    })();

    refreshPromise = run;
    await run;
  }

  function runOperation<T>(action: (runEpoch: number) => Promise<T>): Promise<T> | undefined {
    if (operation || !active) return undefined;
    const runEpoch = epoch;
    if (reader) {
      reader.abort();
      reader = null;
      refreshPromise = null;
      validate ||= validating;
      validating = false;
      refreshQueued = true;
    }
    const currentOperation = action(runEpoch).finally(() => {
      if (operation === currentOperation) {
        operation = null;
      }
      if (!isAlive(runEpoch)) return;
      if (refreshQueued) {
        refreshQueued = false;
        requestRefresh();
      }
      update({ working: false }, runEpoch);
    });
    operation = currentOperation;
    update({ working: true }, runEpoch);
    return currentOperation;
  }

  function setReadOnly(next: boolean) {
    if (readOnly === next) return;
    readOnly = next;
    if (readOnly) {
      clearSaveTimer();
    } else if (active && !operation) {
      scheduleSave();
    }
  }

  function scheduleSave() {
    clearSaveTimer();
    if (!active || readOnly || !dirty() || problem || offline || validate || validating || conflictPending) return;
    const runEpoch = epoch;
    update({ status: 'dirty' }, runEpoch);
    saveTimer = timers.setTimeout(() => {
      saveTimer = undefined;
      if (!isAlive(runEpoch)) return;
      void flushSave();
    }, autosaveDelay);
  }

  function onChange(content: string, origin: string | null = null, sourceRevision?: number) {
    if (!active) return;
    userEdited = true;

    if (lastMerge !== null && sourceRevision !== undefined) {
      if (sourceRevision >= lastMerge.revision) {
        lastMerge = null;
      } else {
        // Stale pre-merge keystroke from a debounced or IME-deferred editor:
        // re-merge against the pre-merge draft so remote merged lines are never
        // silently overwritten with the newer ETag.
        const remerged = threeWayMergeLines(lastMerge.preMergeDraft, content, draftContent);
        if (remerged.ok) {
          const nextRevision = snapshot.source.revision + 1;
          lastMerge = { ...lastMerge, preMergeDraft: content, revision: nextRevision };
          if (remerged.content !== draftContent) attempt = undefined;
          draftContent = remerged.content;
          ++storageRevision;
          update({
            draftOrigin: null,
            source: { revision: nextRevision, content: draftContent },
            ...(recoveryTimer === undefined ? { local: 'pending' as const } : {}),
            ...(problem?.kind === 'conflict' ? { comparisonDraft: draftContent } : {}),
          });
          clearRecoveryTimer();
          const runEpoch = epoch;
          recoveryTimer = timers.setTimeout(() => {
            recoveryTimer = undefined;
            if (!isAlive(runEpoch)) return;
            void persistDraft();
          }, recoveryDelay);
          if (!operation) scheduleSave();
          return;
        }
        // Late pre-merge edit touched the same line as the remote merge: revert
        // base to pre-merge ETag and open conflict compare view.
        const remoteLatest = base ?? undefined;
        base = lastMerge.preMergeBase;
        lastMerge = null;
        draftContent = content;
        attempt = undefined;
        ++storageRevision;
        clearSaveTimer();
        setProblem({ kind: 'conflict', latest: remoteLatest });
        update({ doc: base });
        void persistDraft();
        return;
      }
    }

    if (content !== draftContent) attempt = undefined;
    draftContent = content;
    ++storageRevision;
    update({
      draftOrigin: origin,
      ...(recoveryTimer === undefined ? { local: 'pending' as const } : {}),
      ...(problem?.kind === 'conflict' ? { comparisonDraft: content } : {}),
    });
    clearRecoveryTimer();
    const runEpoch = epoch;
    recoveryTimer = timers.setTimeout(() => {
      recoveryTimer = undefined;
      if (!isAlive(runEpoch)) return;
      void persistDraft();
    }, recoveryDelay);
    if (!operation) scheduleSave();
  }

  function reportWriteFailure(error: unknown, fallback: string, runEpoch = epoch) {
    if (!isAlive(runEpoch)) return;
    if (isConflict(error)) {
      if (problem?.kind === 'conflict') {
        setProblem({ kind: 'conflict' }, runEpoch);
        if (dirty()) void persistDraft();
        requestRefresh();
      } else {
        conflictPending = true;
        conflictRetries += 1;
        clearSaveTimer();
        if (dirty()) void persistDraft();
        requestRefresh(true);
      }
    } else if (isMissing(error)) {
      // The item may be between paths while the scanner reconciles its ID.
      // Re-read it by ID, then show the deletion actions if it is still absent.
      setProblem({ kind: 'missing' }, runEpoch);
      requestRefresh(true);
    } else if (isDisconnected(error)) {
      disconnected(runEpoch);
    } else {
      saveFailed = true;
      update({ error: errorMessage(error, fallback) }, runEpoch);
    }
  }

  async function save(etag: string): Promise<void> {
    await runOperation(async (runEpoch) => {
      clearSaveTimer();
      clearSavedTimer();
      clearNoticeTimer();
      const content = draftContent;
      attemptedSave = content;
      saveFailed = false;
      update({ status: 'saving', error: '', notice: '' }, runEpoch);
      try {
        const saved = await transport.saveNote(itemID, content, etag);
        if (!isAlive(runEpoch)) return;
        attemptedSave = undefined;
        conflictPending = false;
        conflictRetries = 0;
        preserveStoredDraft = false;
        base = base
          ? {
              ...saved,
              id: saved.id ?? base.id,
              title: saved.title ?? base.title,
              name: saved.name ?? base.name,
              path: saved.path ?? base.path,
              in_note_folder: saved.in_note_folder ?? base.in_note_folder,
              etag: saved.etag ?? base.etag,
              modified_at: saved.modified_at ?? base.modified_at,
              size_bytes: saved.size_bytes ?? base.size_bytes,
              // Optional server fields (parent_id, note_folder_id, rel_path) are
              // omitted when cleared, so take them directly from `saved`.
              parent_id: saved.parent_id,
              note_folder_id: saved.note_folder_id,
              rel_path: saved.rel_path,
              content,
            }
          : { ...saved, content };
        problem = null;
        update({ doc: base, problem: null, comparisonDraft: '', status: 'saved' }, runEpoch);
        void persistDraft();
        onListsChanged?.();
        if (dirty()) {
          scheduleSave();
        } else {
          savedTimer = timers.setTimeout(() => {
            savedTimer = undefined;
            update({ status: 'idle' }, runEpoch);
          }, savedStatusDuration);
        }
      } catch (error) {
        if (!isAlive(runEpoch)) return;
        if (!isDisconnected(error)) {
          attemptedSave = undefined;
          if (!dirty()) void persistDraft();
        }
        update({ status: 'idle' }, runEpoch);
        reportWriteFailure(error, 'Could not save changes.', runEpoch);
      }
    });
  }

  async function flushSave(): Promise<void> {
    if (readOnly) return;
    if (flushPromise) {
      await flushPromise;
      return;
    }
    const runEpoch = epoch;
    const run = (async () => {
      while (isAlive(runEpoch)) {
        if (operation) {
          await operation.catch(() => undefined);
          continue;
        }
        if (refreshPromise && (validating || validate)) {
          await refreshPromise.catch(() => undefined);
          continue;
        }
        if (readOnly || problem || offline || !base || !dirty()) {
          break;
        }
        if (validate && !validating) {
          clearRefreshTimer();
          await refresh();
          continue;
        }
        if (validate || validating) {
          break;
        }
        await save(base.etag);
        if (!isAlive(runEpoch) || saveFailed || problem || offline || readOnly) break;
      }
    })().finally(() => {
      if (flushPromise === run) flushPromise = null;
    });
    flushPromise = run;
    await run;
  }

  async function rename(name: string): Promise<boolean | undefined> {
    const startEpoch = epoch;
    while (operation && isAlive(startEpoch)) {
      await operation.catch(() => undefined);
    }
    if (!isAlive(startEpoch)) return undefined;
    return await runOperation(async (runEpoch) => {
      if (!base || problem || offline) return false;
      if (name === base.name) return true;
      clearSaveTimer();

      const applyRenameResult = (saved: NoteRenameResult): boolean => {
        if (!isAlive(runEpoch) || !base) return false;
        const currentBase = base;
        const wasDirty = dirty();
        const { content, link_updates, ...metadata } = saved;
        if (content === undefined || content === currentBase.content) {
          base = { ...metadata, content: currentBase.content };
          update({ doc: base, error: '' }, runEpoch);
        } else if (dirty() && draftContent !== content) {
          const latestDoc: NoteDocument = { ...metadata, content };
          const merged = threeWayMergeLines(currentBase.content, draftContent, content);
          if (merged.ok) {
            if (merged.content === content) {
              adopt(latestDoc, runEpoch);
            } else {
              applyMergedDraft(currentBase, draftContent, latestDoc, merged.content, runEpoch);
            }
          } else {
            problem = { kind: 'conflict', latest: latestDoc };
            clearSaveTimer();
            base = { ...metadata, content: currentBase.content, etag: currentBase.etag };
            update({ problem, comparisonDraft: draftContent, doc: base, error: '' }, runEpoch);
          }
        } else {
          adopt({ ...metadata, content }, runEpoch);
        }
        if (wasDirty || dirty()) void persistDraft();
        const message = formatLinkUpdates(link_updates);
        if (message) announce(message, runEpoch);
        onListsChanged?.();
        return true;
      };

      try {
        try {
          const saved = await transport.renameNote(itemID, name, base.etag);
          return applyRenameResult(saved);
        } catch (error) {
          if (!isAlive(runEpoch)) return false;
          if (!isConflict(error) || !base) throw error;

          // On 412 during rename, fetch latest and auto-merge non-overlapping
          // body edits before retrying the rename once with the fresh ETag.
          const latest = await transport.getNote(itemID);
          if (!isAlive(runEpoch)) return false;
          const currentBase = base;
          if (!dirty() || draftContent === latest.content) {
            const wasDirty = dirty();
            adopt(latest, runEpoch);
            if (wasDirty) void persistDraft();
          } else if (latest.content === currentBase.content) {
            base = latest;
            update({ doc: base, error: '' }, runEpoch);
            void persistDraft();
          } else {
            const merged = threeWayMergeLines(currentBase.content, draftContent, latest.content);
            if (!merged.ok) {
              problem = { kind: 'conflict', latest };
              clearSaveTimer();
              base = { ...latest, content: currentBase.content, etag: currentBase.etag };
              update({ problem, comparisonDraft: draftContent, doc: base, error: '' }, runEpoch);
              if (dirty()) void persistDraft();
              return false;
            }
            if (merged.content === latest.content) {
              adopt(latest, runEpoch);
            } else {
              applyMergedDraft(currentBase, draftContent, latest, merged.content, runEpoch);
            }
            void persistDraft();
          }

          if (name === latest.name) {
            onListsChanged?.();
            return true;
          }
          try {
            const retried = await transport.renameNote(itemID, name, latest.etag);
            return applyRenameResult(retried);
          } catch (retryError) {
            if (!isAlive(runEpoch)) return false;
            if (isConflict(retryError)) {
              setProblem({ kind: 'conflict' }, runEpoch);
              if (dirty()) void persistDraft();
              requestRefresh();
              return false;
            }
            throw retryError;
          }
        }
      } catch (error) {
        if (!isAlive(runEpoch)) return false;
        if (!isDisconnected(error) && !isMissing(error) && !isConflict(error)) throw error;
        reportWriteFailure(error, 'Could not rename this note.', runEpoch);
        return false;
      } finally {
        if (isAlive(runEpoch)) scheduleSave();
      }
    });
  }

  async function reloadLatest(): Promise<boolean | undefined> {
    return await runOperation(async (runEpoch) => {
      try {
        const latest = await transport.getNote(itemID);
        if (!isAlive(runEpoch)) return false;
        adopt(latest, runEpoch);
        void persistDraft();
        onListsChanged?.();
        return true;
      } catch (error) {
        if (!isAlive(runEpoch)) return false;
        if (isMissing(error)) {
          setProblem({ kind: 'missing' }, runEpoch);
          return true;
        }
        throw error;
      }
    });
  }

  async function createRecovery(action: RecoveryAction): Promise<NoteDocument | undefined> {
    return await runOperation(async (runEpoch) => {
      const currentBase = base;
      if (!currentBase || !dirty()) return undefined;
      const content = draftContent;
      const conflict = problem?.kind === 'conflict';
      let params = attempt?.action === action ? attempt.params : {
        parentID: currentBase.parent_id || undefined,
        name: action === 'recreate' ? currentBase.name : fileCopyName(currentBase, conflict, now),
        driveDestination: true,
        autoNumber: action === 'copy',
        idempotencyKey: newIdempotencyKey(),
      };
      update({ error: '', notice: '' }, runEpoch);
      clearNoticeTimer();
      try {
        let created: NoteDocument;
        attempt = { action, params };
        await persistDraft();
        if (!isAlive(runEpoch)) return undefined;
        try {
          created = await transport.createNote({ ...params, content });
        } catch (error) {
          // If the original parent also disappeared, Save as copy still has
          // a safe destination. Recreate must keep the original path.
          if (action !== 'copy' || !params.parentID || !isMissing(error) || draftContent !== content) throw error;
          if (!isAlive(runEpoch)) return undefined;
          params = { ...params, parentID: undefined, idempotencyKey: newIdempotencyKey() };
          attempt = { action, params };
          await persistDraft();
          if (!isAlive(runEpoch)) return undefined;
          created = await transport.createNote({ ...params, content });
        }
        if (!isAlive(runEpoch)) return undefined;
        attempt = undefined;
        onListsChanged?.();
        if (draftContent !== content) {
          announce(`Saved ${created.path}. Newer edits are still open.`, runEpoch);
          return undefined;
        }
        await discard();
        return created;
      } catch (error) {
        if (!isAlive(runEpoch)) return undefined;
        update({ error: errorMessage(error, 'Could not save the recovery file. Your draft is still open.') }, runEpoch);
        return undefined;
      }
    });
  }

  function discard(): Promise<void> {
    clearSaveTimer();
    const nextContent = base?.content ?? '';
    const changed = draftContent !== nextContent;
    draftContent = nextContent;
    attempt = undefined;
    attemptedSave = undefined;
    conflictPending = false;
    conflictRetries = 0;
    lastMerge = null;
    preserveStoredDraft = false;
    problem = null;
    update({
      problem: null,
      comparisonDraft: '',
      draftOrigin: null,
      ...(changed
        ? {
            resetRevision: snapshot.resetRevision + 1,
            source: { revision: snapshot.source.revision + 1, content: draftContent },
            status: 'idle',
          }
        : {}),
    });
    return persistDraft();
  }

  function start() {
    if (active) return;
    active = true;
    epoch += 1;
    const runEpoch = epoch;
    const clearStatus = snapshot.status === 'saving' || snapshot.status === 'saved';
    if (snapshot.working || clearStatus || snapshot.notice !== '') {
      update({
        working: false,
        notice: '',
        ...(clearStatus ? { status: 'idle' } : {}),
      }, runEpoch);
    }

    recoverySettled = false;
    let readPromise: Promise<NoteDraft | undefined>;
    try {
      readPromise = recovery.readDraft();
    } catch {
      readPromise = Promise.resolve(undefined);
    }
    recoveryRead = readPromise.catch(() => undefined).then((restored) => {
      recoverySettled = true;
      if (isAlive(runEpoch) && seededDoc && restored && !recoveryApplied) {
        reconcileEarlyRecovery(restored, runEpoch);
      }
      return restored;
    });

    unsubscribeConnectivity = connectivity?.subscribe({
      onOnline() {
        if (!isAlive(runEpoch)) return;
        requestRefresh(true);
      },
      onOffline() {
        if (!isAlive(runEpoch)) return;
        offline = true;
        validate = true;
        clearSaveTimer();
        update({ offline: true }, runEpoch);
      },
      onHidden() {
        if (!isAlive(runEpoch)) return;
        if (recoveryTimer !== undefined) void persistDraft();
      },
    }) ?? null;

    unsubscribeRefresh = subscribeRefresh?.(itemID, (reconnect) => {
      if (!isAlive(runEpoch)) return;
      requestRefresh(reconnect);
    }) ?? null;

    requestRefresh(true);
  }

  function dispose() {
    if (!active) return;
    active = false;
    epoch += 1;

    unsubscribeConnectivity?.();
    unsubscribeConnectivity = null;
    unsubscribeRefresh?.();
    unsubscribeRefresh = null;

    if (recoveryTimer !== undefined) {
      void persistDraft();
    }

    reader?.abort();
    reader = null;
    refreshPromise = null;
    validating = false;
    refreshQueued = false;
    validate = false;
    conflictPending = false;
    conflictRetries = 0;
    lastMerge = null;
    operation = null;
    flushPromise = null;
    recoveryRead = null;

    clearSaveTimer();
    clearRefreshTimer();
    clearSavedTimer();
    clearRecoveryTimer();
    clearNoticeTimer();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start,
    dispose,
    dirty,
    draft,
    pending,
    setReadOnly,
    onChange,
    flushSave,
    rename,
    reloadLatest,
    createRecovery,
    discard,
    refresh: () => requestRefresh(true, 0),
    overwrite: (etag: string) => save(etag),
  };
}
