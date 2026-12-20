import { formatLinkUpdates, type LinkUpdateSummary } from './link-updates';

export { formatLinkUpdates, type LinkUpdateSummary };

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
  onChange: (content: string, origin?: string | null) => void;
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

  let snapshot: NoteSessionSnapshot = {
    doc: null,
    source: { content: '', revision: 0 },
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

  let active = false;
  let epoch = 0;
  let base: NoteDocument | null = null;
  let draftContent = '';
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
    const revision = ++storageRevision;
    const runEpoch = epoch;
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
      source: { revision: snapshot.source.revision + 1, content: draftContent },
      draftContent,
      draftOrigin: null,
      isDirty: dirty(),
    });
  }

  function adopt(loaded: NoteDocument, runEpoch = epoch) {
    if (!isAlive(runEpoch)) return;
    const resetEditor = !base || draftContent !== loaded.content;
    const clearStatus = resetEditor || dirty() || Boolean(problem);
    clearSaveTimer();
    base = loaded;
    draftContent = loaded.content;
    attempt = undefined;
    attemptedSave = undefined;
    saveFailed = false;
    problem = null;
    update({
      doc: loaded,
      problem: null,
      comparisonDraft: '',
      error: '',
      loading: 'ready',
      draftOrigin: null,
      ...(clearStatus ? { status: 'idle' } : {}),
      ...(resetEditor ? { source: { revision: snapshot.source.revision + 1, content: loaded.content } } : {}),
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

        if (restored && (!previous && (isMissing(latest) || isDisconnected(latest) || isNoteDocument(latest)))) {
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
            source: { revision: snapshot.source.revision + 1, content: draftContent },
            ...(restored.conflicted ? { problem, comparisonDraft: draftContent } : {}),
          }, runEpoch);
        }

        if (isNoteDocument(latest)) {
          recoveryRead = null;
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
            setProblem(null, runEpoch);
          }
          const currentBase = base;
          const moved = Boolean(previous && previous.path !== latest.path);
          const changed = Boolean(previous && previous.content !== latest.content);
          const currentProblem = problem;
          if (
            (currentProblem?.kind === 'conflict' && draftContent !== latest.content) ||
            (dirty() && currentBase?.content !== latest.content && draftContent !== latest.content &&
              (mustValidate || restored || saveFailed || currentProblem?.kind === 'missing'))
          ) {
            problem = { kind: 'conflict', latest };
            clearSaveTimer();
            // Follow the item's live location while keeping the base bytes and
            // ETag against which local changes were made.
            base = currentBase ? { ...latest, content: currentBase.content, etag: currentBase.etag } : latest;
            update({ problem, comparisonDraft: draftContent, doc: base, error: '' }, runEpoch);
            if (dirty()) void persistDraft();
          } else if (!dirty() || draftContent === latest.content) {
            const wasDirty = dirty();
            adopt(latest, runEpoch);
            if (restored || wasDirty || previousAttemptedSave !== undefined) void persistDraft();
            if (moved) announce(`Moved to ${latest.path}`, runEpoch);
            else if (changed && !acknowledged) announce('Updated from storage', runEpoch);
          } else if (currentBase) {
            // A move or metadata-only edit can change the ETag. With the same
            // bytes it is safe to keep writing against the new location.
            const sameBytes = latest.content === currentBase.content;
            base = sameBytes ? latest : { ...latest, content: currentBase.content, etag: currentBase.etag };
            problem = null;
            update({ doc: base, problem: null, comparisonDraft: '' }, runEpoch);
            if (moved) announce(`Moved to ${latest.path}`, runEpoch);
            if (previousAttemptedSave !== undefined || (sameBytes && (latest.etag !== currentBase.etag || moved))) {
              void persistDraft();
            }
            resumeSave = sameBytes || mustValidate || Boolean(restored) || currentProblem?.kind === 'missing';
          }
          return;
        }

        if (isMissing(latest)) {
          recoveryRead = null;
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
          update({
            loading: base ? 'ready' : 'error',
            offline: false,
            error: errorMessage(latest, 'Could not open this Markdown file.'),
          }, runEpoch);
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
    if (!active || readOnly || !dirty() || problem || offline || validate || validating) return;
    const runEpoch = epoch;
    update({ status: 'dirty' }, runEpoch);
    saveTimer = timers.setTimeout(() => {
      saveTimer = undefined;
      if (!isAlive(runEpoch)) return;
      void flushSave();
    }, autosaveDelay);
  }

  function onChange(content: string, origin: string | null = null) {
    if (!active) return;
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
      setProblem({ kind: 'conflict' }, runEpoch);
      if (dirty()) void persistDraft();
      requestRefresh();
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
        base = { ...saved, content };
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
        if (validating && refreshPromise) {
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
      try {
        const saved = await transport.renameNote(itemID, name, base.etag);
        if (!isAlive(runEpoch)) return false;
        const currentBase = base;
        const { content, link_updates, ...metadata } = saved;
        if (content === undefined || content === currentBase.content) {
          base = { ...metadata, content: currentBase.content };
          update({ doc: base, error: '' }, runEpoch);
        } else if (dirty() && draftContent !== content) {
          problem = { kind: 'conflict', latest: { ...metadata, content } };
          clearSaveTimer();
          base = { ...metadata, content: currentBase.content, etag: currentBase.etag };
          update({ problem, comparisonDraft: draftContent, doc: base, error: '' }, runEpoch);
        } else {
          adopt({ ...metadata, content }, runEpoch);
        }
        if (dirty()) void persistDraft();
        const message = formatLinkUpdates(link_updates);
        if (message) announce(message, runEpoch);
        onListsChanged?.();
        return true;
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
    problem = null;
    update({
      problem: null,
      comparisonDraft: '',
      draftOrigin: null,
      ...(changed ? { source: { revision: snapshot.source.revision + 1, content: draftContent }, status: 'idle' } : {}),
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

    let readPromise: Promise<NoteDraft | undefined>;
    try {
      readPromise = recovery.readDraft();
    } catch {
      readPromise = Promise.resolve(undefined);
    }
    recoveryRead = readPromise.catch(() => undefined);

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
