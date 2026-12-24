import { newIdempotencyKey, type OutpostApiClient } from '@outpost/api-client';
import {
  createNoteSession,
  threeWayMergeLines,
  type CreateNoteParams,
  type NoteDocument,
  type NoteDraft,
  type NoteRefreshSubscribe,
  type NoteRenameResult,
  type NoteSaveResult,
  type NoteSession,
  type NoteSessionConnectivityCallbacks,
  type NoteSessionRecoveryStorage,
  type NoteSessionSnapshot,
  type NoteSessionTimers,
  type NoteSessionTransport,
} from '@outpost/notes-editor-core/session';

import type { PendingChangesEngine } from '@/queue/engine';
import {
  NOTE_PENDING_ACTIONS,
  enqueueNoteCreate,
  enqueueNoteRetitle,
  enqueueNoteSave,
  noteFileNameFromTitle,
  resolveNoteConflictOverwrite,
  resolveNoteConflictReloadLatest,
  resolveNoteConflictSaveAsCopy,
} from '@/queue/notes-replay-rules';
import type { PendingChangeRecord } from '@/storage/durable-db';
import type { DurableNotesStagingStore } from '@/storage/durable-notes-staging';
import {
  DEFAULT_OFFLINE_NOTES_MAX_BYTES,
  getOfflineNoteText,
  touchOfflineNoteOpened,
  upsertNotesOfflineText,
  type CacheStore,
  type NoteOfflineRecord,
} from '@/storage';
import type { MobileSyncEngine } from '@/sync';

import { extractNoteTagsFromMarkdown } from './note-tags';

/**
 * The Notes editor's save engine.
 *
 * Exactly one writer owns a Note at a time, so a save is never sent twice and a
 * replayed offline edit never looks like a conflict:
 *
 * - **Live** (online): the shared `createNoteSession` from `@outpost/notes-editor-core`
 *   (the same engine web uses) autosaves with `If-Match`, renames through
 *   `PATCH /api/v1/notes/{id}` and keeps a recovery draft on the device.
 * - **Queued** (offline, or a Note created offline): edits go to the durable
 *   Pending Changes queue (`notes.note.save` / `create` / `retitle`, ADR-0036) so
 *   they survive app restarts and replay in the background.
 * - Coming back online, the editor waits until that Note's queued changes have
 *   landed, then starts a live session on the version they left on the server.
 *
 * A new Note (`+ New`) exists only on the device until the first character is typed.
 */

export const UNTITLED_NOTE_PLACEHOLDER = 'Untitled Note';
/** Names the server gives a Note nobody titled yet; the title field shows them as the placeholder. */
const PLACEHOLDER_TITLE_RE = /^Untitled(?: \d+)?$/;
/** A line holding only `/Template` asks for the template picker. */
const TEMPLATE_COMMAND_RE = /^[ \t]*\/template[ \t]*$/im;

export function isPlaceholderNoteTitle(title: string | null | undefined): boolean {
  return PLACEHOLDER_TITLE_RE.test((title ?? '').trim());
}

/** The title the field shows: empty (placeholder "Untitled Note") for a Note nobody titled. */
export function shownNoteTitle(title: string | null | undefined): string {
  const clean = (title ?? '').trim();
  return isPlaceholderNoteTitle(clean) ? '' : clean;
}

/** Index of a `/Template` command line in `content`, or -1. */
export function findTemplateCommand(content: string): { readonly from: number; readonly to: number } | null {
  const match = TEMPLATE_COMMAND_RE.exec(content);
  if (!match) return null;
  return { from: match.index, to: match.index + match[0].length };
}

/** Replaces the `/Template` command line with the rendered template text. */
export function replaceTemplateCommand(content: string, rendered: string): string {
  const range = findTemplateCommand(content);
  if (!range) return content;
  return `${content.slice(0, range.from)}${rendered.replace(/\n+$/, '')}${content.slice(range.to)}`;
}

// -----------------------------------------------------------------------------
// HTTP transport for `createNoteSession`
// -----------------------------------------------------------------------------

/** Error shape `createNoteSession` classifies (`status`, `code`). */
export class NoteHttpError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(status: number, code: string | undefined, message: string) {
    super(message);
    this.name = 'NoteHttpError';
    this.status = status;
    this.code = code;
  }
}

function problemOf(error: unknown): { readonly code?: string; readonly detail?: string; readonly title?: string } {
  return error && typeof error === 'object' ? (error as { code?: string; detail?: string; title?: string }) : {};
}

function httpError(status: number, error: unknown, fallback: string): NoteHttpError {
  const problem = problemOf(error);
  // `createNoteSession` treats only `412 version_conflict` as a two-version conflict.
  const code = status === 412 ? 'version_conflict' : problem.code;
  const message = problem.detail || problem.title || fallback;
  return new NoteHttpError(status, code, message);
}

function timeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

/** `createNoteSession` transport over the generated API client. Network failures surface as `TypeError`. */
export function createApiNoteSessionTransport(apiClient: OutpostApiClient): NoteSessionTransport {
  return {
    async getNote(itemID, signal) {
      const result = await apiClient.GET('/api/v1/notes/{id}', { signal, params: { path: { id: itemID } } });
      if (!result.response.ok || !result.data) {
        throw httpError(result.response.status, result.error, 'Could not open this note.');
      }
      return result.data as NoteDocument;
    },
    async saveNote(itemID, content, etag): Promise<NoteSaveResult> {
      const result = await apiClient.PUT('/api/v1/notes/{id}', {
        params: { path: { id: itemID }, header: { 'If-Match': etag } },
        body: { content },
      });
      if (!result.response.ok || !result.data) {
        throw httpError(result.response.status, result.error, 'Could not save changes.');
      }
      return result.data as NoteSaveResult;
    },
    async renameNote(itemID, name, etag): Promise<NoteRenameResult> {
      const result = await apiClient.PATCH('/api/v1/notes/{id}', {
        params: { path: { id: itemID }, header: etag ? { 'If-Match': etag } : undefined },
        body: { name },
      });
      if (!result.response.ok || !result.data) {
        throw httpError(result.response.status, result.error, 'Could not rename this note.');
      }
      return result.data as NoteRenameResult;
    },
    async createNote(params: CreateNoteParams): Promise<NoteDocument> {
      return createNoteRequest(apiClient, params);
    },
  };
}

/** "New from template": creates the Note on the server with the template filled in. */
export async function createNoteFromTemplate(
  apiClient: OutpostApiClient,
  options: {
    readonly templateId: string;
    readonly title: string;
    readonly parentId: string | null;
    readonly idempotencyKey?: string;
  },
): Promise<NoteDocument> {
  const title = options.title.trim();
  return createNoteRequest(apiClient, {
    templateID: options.templateId,
    ...(title ? { name: noteFileNameFromTitle(title) } : {}),
    ...(options.parentId ? { parentID: options.parentId } : {}),
    autoNumber: true,
    idempotencyKey: options.idempotencyKey ?? newIdempotencyKey(),
  });
}

export async function createNoteRequest(apiClient: OutpostApiClient, params: CreateNoteParams): Promise<NoteDocument> {
  const result = await apiClient.POST('/api/v1/notes', {
    params: { header: { 'Idempotency-Key': params.idempotencyKey ?? newIdempotencyKey() } },
    body: {
      ...(params.parentID ? { parent_id: params.parentID } : {}),
      ...(params.name ? { name: params.name } : {}),
      ...(params.content !== undefined ? { content: params.content } : {}),
      ...(params.driveDestination !== undefined ? { drive_destination: params.driveDestination } : {}),
      ...(params.autoNumber !== undefined ? { auto_number: params.autoNumber } : {}),
      ...(params.templateID ? { template_id: params.templateID, time_zone: timeZone() } : {}),
    },
  });
  if (!result.response.ok || !result.data) {
    throw httpError(result.response.status, result.error, 'Could not create the note.');
  }
  return result.data as NoteDocument;
}

/** `POST /api/v1/notes/{id}/template`: the template's text with its placeholders filled in. */
export async function renderNoteTemplate(
  apiClient: OutpostApiClient,
  noteId: string,
  templateId: string,
): Promise<string> {
  const result = await apiClient.POST('/api/v1/notes/{id}/template', {
    params: { path: { id: noteId } },
    body: { template_id: templateId, ...(timeZone() ? { time_zone: timeZone() } : {}) },
  });
  if (!result.response.ok || !result.data) {
    throw httpError(result.response.status, result.error, 'Could not insert the template.');
  }
  return result.data.content;
}

/** Recovery drafts kept in `cache.db` so an unsaved live draft survives an app restart. */
export function noteRecoveryDraftKey(noteId: string): string {
  return `notes.draft.${noteId}`;
}

export function createCacheNoteRecoveryStorage(
  cacheStore: CacheStore | null,
  noteId: string,
): NoteSessionRecoveryStorage & { readonly clear: () => Promise<void> } {
  const key = noteRecoveryDraftKey(noteId);
  let memory: NoteDraft | undefined;
  // Writes land in order, so a later clear never loses to an earlier write.
  let chain: Promise<void> = Promise.resolve();
  const write = (draft: NoteDraft | undefined): Promise<void> => {
    memory = draft;
    const next = chain.then(async () => {
      if (!cacheStore) return;
      if (draft) {
        await cacheStore.setValue(key, draft);
      } else {
        await cacheStore.deleteValue(key);
      }
    });
    chain = next.catch(() => undefined);
    return next;
  };
  return {
    async readDraft() {
      if (!cacheStore) return memory;
      return (await cacheStore.getValue<NoteDraft>(key).catch(() => null)) ?? undefined;
    },
    writeDraft: write,
    clear: () => write(undefined),
  };
}

const DEFAULT_TIMERS: NoteSessionTimers = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type MobileNoteSyncEngineSource = Pick<
  MobileSyncEngine,
  'getSnapshot' | 'subscribe' | 'subscribeEvents'
>;

/**
 * Adapts `MobileSyncEngine` SSE events (`item.changed`, `resync.required`) and
 * reconnect transitions (`sseState` → `'connected'`) into `createNoteSession`'s
 * `subscribeRefresh` contract (matching web's `WorkspaceEventDispatcher`).
 */
export function createMobileNoteRefreshSubscribe(
  syncEngine: MobileNoteSyncEngineSource | null | undefined,
): NoteRefreshSubscribe | undefined {
  if (!syncEngine) return undefined;
  return (itemID, onRefresh) => {
    let lastSseState = syncEngine.getSnapshot().sseState;
    const unsubState = syncEngine.subscribe((snap) => {
      const prev = lastSseState;
      lastSseState = snap.sseState;
      if (snap.sseState === 'connected' && prev !== 'connected') {
        onRefresh(true);
      }
    });
    const unsubEvents = syncEngine.subscribeEvents((ev) => {
      if (ev.event === 'resync.required') {
        onRefresh(true);
        return;
      }
      if (ev.event !== 'item.changed' || !ev.payload) return;
      const pillar =
        typeof ev.payload.pillar === 'string' ? ev.payload.pillar.trim().toLowerCase() : '';
      const resourceType =
        typeof ev.payload.resource_type === 'string'
          ? ev.payload.resource_type.trim().toLowerCase()
          : '';
      const resourceId =
        typeof ev.payload.resource_id === 'string' ? ev.payload.resource_id.trim() : '';

      if (pillar === 'drive') {
        if (resourceType === 'storage') {
          onRefresh(true);
        } else if (resourceType === 'item' && resourceId === itemID) {
          onRefresh(false);
        }
      } else if (pillar === 'notes') {
        if (resourceType === 'scratchpad') {
          if (itemID === 'scratchpad') onRefresh(false);
        } else if (resourceType === 'note_folder') {
          onRefresh(false);
        } else if (resourceType === 'note_metadata' && resourceId === itemID) {
          onRefresh(false);
        }
      }
    });
    return () => {
      unsubState();
      unsubEvents();
    };
  };
}

function noteDocumentFromOfflineRecord(record: NoteOfflineRecord): NoteDocument {
  return {
    id: record.noteId,
    title: record.title,
    name: record.name,
    path: record.path,
    rel_path: record.relPath,
    parent_id: record.parentId ?? undefined,
    note_folder_id: record.noteFolderId ?? undefined,
    in_note_folder: record.inNoteFolder,
    content: record.content,
    etag: record.etag,
    modified_at: record.modifiedAt,
    size_bytes: record.contentBytes,
  };
}

async function writeNoteDocumentToCache(
  cacheStore: CacheStore,
  doc: NoteDocument,
  openedAtMs: number,
): Promise<void> {
  const existing = await getOfflineNoteText(cacheStore, doc.id).catch(() => null);
  const tags = extractNoteTagsFromMarkdown(doc.content);
  await upsertNotesOfflineText(
    cacheStore,
    [
      {
        noteId: doc.id,
        title: doc.title,
        name: doc.name,
        path: doc.path,
        relPath: doc.rel_path ?? existing?.relPath ?? '',
        parentId: doc.parent_id ?? existing?.parentId ?? null,
        noteFolderId: doc.note_folder_id ?? existing?.noteFolderId ?? null,
        inNoteFolder: doc.in_note_folder,
        pinned: existing?.pinned ?? false,
        tags,
        headings: existing?.headings ?? [],
        content: doc.content,
        etag: doc.etag,
        modifiedAt: doc.modified_at,
        lastOpenedMs: Math.max(existing?.lastOpenedMs ?? 0, openedAtMs),
      },
    ],
    { maxBytes: DEFAULT_OFFLINE_NOTES_MAX_BYTES },
  );
}

function wrapTransportWithCacheWriteThrough(
  base: NoteSessionTransport,
  cacheStore: CacheStore | null,
  getOpenedAtMs: () => number,
  getCurrentContent: () => string | undefined,
): NoteSessionTransport {
  if (!cacheStore) return base;
  return {
    async getNote(itemID, signal) {
      const doc = await base.getNote(itemID, signal);
      // Fire-and-forget on reads so background SQLite writes never stall editor delivery.
      void writeNoteDocumentToCache(cacheStore, doc, getOpenedAtMs()).catch(() => undefined);
      return doc;
    },
    async saveNote(itemID, content, etag) {
      const saved = await base.saveNote(itemID, content, etag);
      await writeNoteDocumentToCache(cacheStore, { ...saved, content }, getOpenedAtMs()).catch(
        () => undefined,
      );
      return saved;
    },
    async renameNote(itemID, name, etag) {
      const renamed = await base.renameNote(itemID, name, etag);
      const content = renamed.content ?? getCurrentContent();
      if (content !== undefined) {
        await writeNoteDocumentToCache(cacheStore, { ...renamed, content }, getOpenedAtMs()).catch(
          () => undefined,
        );
      }
      return renamed;
    },
    async createNote(params) {
      const created = await base.createNote(params);
      await writeNoteDocumentToCache(cacheStore, created, getOpenedAtMs()).catch(() => undefined);
      return created;
    },
  };
}

// -----------------------------------------------------------------------------
// Controller
// -----------------------------------------------------------------------------

export type NoteEditorTarget =
  | {
      readonly kind: 'note';
      readonly noteId: string;
      readonly title?: string;
    }
  | { readonly kind: 'new'; readonly parentId: string | null };

export type NoteEditorPhase = 'blank' | 'creating' | 'loading' | 'ready' | 'missing' | 'unavailable' | 'error';
export type NoteEditorMode = 'none' | 'live' | 'queued';
export type NoteEditorStatus = 'idle' | 'dirty' | 'saving' | 'saved' | 'queued' | 'failed';

export interface NoteEditorConflict {
  /** "Latest in storage"; `null` while it is still being read. */
  readonly latest: string | null;
  /** "Your draft". */
  readonly draft: string;
  readonly source: 'live' | 'queued';
  readonly pendingChangeId: string | null;
}

export interface NoteEditorSnapshot {
  readonly phase: NoteEditorPhase;
  readonly mode: NoteEditorMode;
  /** Server ID once known. */
  readonly serverNoteId: string | null;
  /** `local_note_…` for a Note created offline. */
  readonly localNoteId: string | null;
  readonly doc: NoteDocument | null;
  /** Committed title as the field shows it (`''` = placeholder "Untitled Note"). */
  readonly title: string;
  /** Text the editor should load; `revision` bumps only when it must replace what is shown. */
  readonly source: { readonly content: string; readonly revision: number };
  readonly draft: string;
  readonly status: NoteEditorStatus;
  readonly offline: boolean;
  readonly conflict: NoteEditorConflict | null;
  readonly notice: string;
  readonly error: string;
  readonly working: boolean;
}

export interface NoteEditorControllerDeps {
  readonly target: NoteEditorTarget;
  readonly apiClient: OutpostApiClient | null;
  readonly cacheStore: CacheStore | null;
  readonly engine: PendingChangesEngine | null;
  readonly stagingStore: DurableNotesStagingStore | null;
  readonly isOffline: boolean;
  /** `notes_auto_update_links`: rename rewrites incoming links (the server applies it; queued renames say so). */
  readonly autoUpdateLinks?: boolean;
  readonly timers?: NoteSessionTimers;
  /** Pause after the last offline keystroke before the edit is queued (default 600 ms). */
  readonly queueDelayMs?: number;
  /** Builds the live transport (tests inject failures). */
  readonly createTransport?: (apiClient: OutpostApiClient) => NoteSessionTransport;
  /** Subscribes to live SSE / reconnect refresh hints for the open Note. */
  readonly subscribeRefresh?: NoteRefreshSubscribe;
  /** A new Note now exists (server ID, or `local_note_…` offline). */
  readonly onCreated?: (noteId: string) => void;
  /** Lists, counts or titles changed. */
  readonly onListsChanged?: () => void;
}

export interface NoteEditorController {
  readonly getSnapshot: () => NoteEditorSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly start: () => void;
  /** Saves what it can (queues offline), then stops. */
  readonly dispose: () => Promise<void>;
  readonly setOffline: (offline: boolean) => void;
  readonly setContent: (content: string, sourceRevision?: number) => void;
  /** Replaces the text (template insert) and reloads the editor with it. */
  readonly replaceContent: (content: string) => void;
  /** Title typing (creates a new Note on its first character). */
  readonly setTitleDraft: (title: string) => void;
  /** Renames the `.md` to the typed title (Return / blur). Resolves `false` when refused. */
  readonly commitTitle: (title: string) => Promise<boolean>;
  readonly flush: () => Promise<void>;
  readonly reloadLatest: () => Promise<void>;
  /** Save as Conflict Copy (Notes): keeps the draft as a new Note, then shows the latest. */
  readonly saveConflictCopy: () => Promise<void>;
  readonly overwrite: () => Promise<void>;
  /** Missing on the server: re-create it from the draft. */
  readonly saveAsNew: () => Promise<void>;
  readonly dismissNotice: () => void;
  /** Re-reads the Note from the server (after a Move changes its folder, path and ETag). */
  readonly refresh: () => void;
}

const LIVE_STATUS: Record<NoteSessionSnapshot['status'], NoteEditorStatus> = {
  idle: 'idle',
  dirty: 'dirty',
  saving: 'saving',
  saved: 'saved',
};

function laneKeys(serverId: string | null, localId: string | null): readonly string[] {
  return [serverId ? `note:${serverId}` : null, localId ? `note:${localId}` : null].filter(
    (key): key is string => key !== null,
  );
}

function isNoteContentAction(action: string): boolean {
  return action === NOTE_PENDING_ACTIONS.NOTE_SAVE || action === NOTE_PENDING_ACTIONS.NOTE_CREATE;
}

export function createNoteEditorController(deps: NoteEditorControllerDeps): NoteEditorController {
  const timers = deps.timers ?? DEFAULT_TIMERS;
  const queueDelayMs = deps.queueDelayMs ?? 600;
  const createTransport = deps.createTransport ?? createApiNoteSessionTransport;
  const listeners = new Set<() => void>();

  let snapshot: NoteEditorSnapshot = {
    phase: deps.target.kind === 'new' ? 'blank' : 'loading',
    mode: 'none',
    serverNoteId: deps.target.kind === 'note' && !deps.target.noteId.startsWith('local_note_') ? deps.target.noteId : null,
    localNoteId: deps.target.kind === 'note' && deps.target.noteId.startsWith('local_note_') ? deps.target.noteId : null,
    doc: null,
    title: deps.target.kind === 'note' ? shownNoteTitle(deps.target.title) : '',
    source: { content: '', revision: 0 },
    draft: '',
    status: 'idle',
    offline: deps.isOffline || deps.apiClient === null,
    conflict: null,
    notice: '',
    error: '',
    working: false,
  };

  let active = false;
  let disposed = false;
  let offline = snapshot.offline;
  let session: NoteSession | null = null;
  let unsubscribeSession: (() => void) | null = null;
  let connectivity: NoteSessionConnectivityCallbacks | null = null;
  let recovery: ReturnType<typeof createCacheNoteRecoveryStorage> | null = null;
  /** The title as typed and not yet committed (also waits for a new Note to exist or go live). */
  let pendingTitle: string | null = null;
  /** A commit (Return / blur) asked for before the Note could take it. */
  let titleCommitWanted = false;
  let titleCommit: { readonly title: string; readonly promise: Promise<boolean> } | null = null;

  // Queued mode bookkeeping.
  let queueTimer: unknown;
  let queuedBaseContent: string | null = null;
  let queuedIfMatch: string | null = null;
  let lastQueued: { readonly id: string; readonly content: string } | null = null;
  let unsubscribeEngine: (() => void) | null = null;
  let creating: Promise<void> | null = null;
  let closing = false;
  let openedAtMs = (timers.now?.() ?? new Date()).getTime();

  function currentNowMs(): number {
    return (timers.now?.() ?? new Date()).getTime();
  }

  function emit(changes: Partial<NoteEditorSnapshot>) {
    if (disposed) return;
    snapshot = { ...snapshot, ...changes };
    for (const listener of [...listeners]) listener();
  }

  // ---------------------------------------------------------------------------
  // Live mode
  // ---------------------------------------------------------------------------

  let lastSessionRevision = 0;
  const sourceToSessionRevision = new Map<number, number>();
  // Text typed before the live session has loaded (a `+ New` Note just created, or a
  // queued draft handed back online). The session takes it once it is ready, and the
  // editor keeps showing it meanwhile instead of reloading the server copy over it.
  let heldLiveDraft: string | null = null;
  /** Baseline text `heldLiveDraft` was typed on top of (for 3-way merging against a merged replay). */
  let heldLiveBase: string | null = null;
  let heldLiveUnsubscribe: (() => void) | null = null;

  function applyHeldLiveDraft(): boolean {
    const live = session?.getSnapshot();
    if (!session || !live || live.loading !== 'ready' || !live.doc || heldLiveDraft === null) return false;
    const draft = heldLiveDraft;
    const baseText = heldLiveBase;
    heldLiveDraft = null;
    heldLiveBase = null;
    heldLiveUnsubscribe?.();
    heldLiveUnsubscribe = null;
    if (baseText !== null && live.doc.content !== baseText) {
      const merged = threeWayMergeLines(baseText, draft, live.doc.content);
      if (merged.ok) {
        if (live.draftContent !== merged.content) session.onChange(merged.content);
        const nextRev = snapshot.source.revision + 1;
        sourceToSessionRevision.set(nextRev, session.getSnapshot().source.revision);
        emit({
          draft: merged.content,
          ...(merged.content !== draft ? { source: { content: merged.content, revision: nextRev } } : {}),
        });
        return true;
      }
      // Overlapping edit typed while replay merged remote lines on the same line:
      // route through the durable queue with the original base so 412 surfaces
      // the conflict compare view instead of silently overwriting remote lines.
      stopLive();
      emit({ draft });
      void enterQueued({ content: baseText, etag: null })
        .then(() => queueDraft())
        .then(() => {
          if (!offline) void deps.engine?.flush().catch(() => undefined);
        });
      return true;
    }
    if (live.draftContent !== draft) session.onChange(draft);
    emit({ draft });
    return true;
  }

  function holdLiveDraft(draft: string, baseText: string | null = heldLiveBase) {
    heldLiveDraft = draft;
    heldLiveBase = baseText;
    emit({ draft });
    if (!session || applyHeldLiveDraft() || heldLiveUnsubscribe) return;
    heldLiveUnsubscribe = session.subscribe(() => {
      applyHeldLiveDraft();
    });
  }

  function mapSession(next: NoteSessionSnapshot) {
    const conflict: NoteEditorConflict | null =
      next.problem?.kind === 'conflict'
        ? {
            latest: next.problem.latest ? next.problem.latest.content : null,
            draft: next.comparisonDraft || next.draftContent,
            source: 'live',
            pendingChangeId: null,
          }
        : null;
    const sourceChanged = next.source.revision !== lastSessionRevision;
    lastSessionRevision = next.source.revision;
    const doc = next.doc ?? snapshot.doc;
    const shouldPushSource = sourceChanged && heldLiveDraft === null && next.source.content !== snapshot.draft;
    const nextSnapshotSourceRev = shouldPushSource ? snapshot.source.revision + 1 : snapshot.source.revision;
    if (sourceChanged) {
      sourceToSessionRevision.set(nextSnapshotSourceRev, next.source.revision);
    }
    emit({
      phase:
        next.problem?.kind === 'missing'
          ? 'missing'
          : next.loading === 'ready'
            ? 'ready'
            : next.loading === 'error' && !snapshot.doc
              ? 'error'
              : snapshot.phase === 'ready'
                ? 'ready'
                : 'loading',
      doc,
      title: doc && pendingTitle === null ? shownNoteTitle(doc.title) : snapshot.title,
      ...(shouldPushSource
        ? { source: { content: next.source.content, revision: nextSnapshotSourceRev } }
        : {}),
      draft: heldLiveDraft ?? next.draftContent,
      status: next.error && !next.problem ? 'failed' : LIVE_STATUS[next.status],
      conflict,
      notice: next.notice,
      error: next.loading === 'error' && !snapshot.doc ? next.error : next.problem ? '' : next.error,
      working: next.working,
    });
  }

  /**
   * `synced` is the text the server already holds from this device (the drained queue),
   * so only typing newer than that carries over; anything else loads from the server,
   * where a newer edit from another device wins or raises the compare.
   */
  function startLive(serverId: string, synced?: string, initialDoc?: NoteDocument | null) {
    if (!deps.apiClient || session || closing) return;
    recovery = createCacheNoteRecoveryStorage(deps.cacheStore, serverId);
    const transport = wrapTransportWithCacheWriteThrough(
      createTransport(deps.apiClient),
      deps.cacheStore,
      () => openedAtMs,
      () => session?.getSnapshot().doc?.content ?? snapshot.doc?.content,
    );
    session = createNoteSession({
      itemID: serverId,
      ...(initialDoc ? { initialDoc } : {}),
      transport,
      recovery,
      timers,
      connectivity: {
        subscribe(callbacks) {
          connectivity = callbacks;
          return () => {
            if (connectivity === callbacks) connectivity = null;
          };
        },
      },
      ...(deps.subscribeRefresh ? { subscribeRefresh: deps.subscribeRefresh } : {}),
      onListsChanged: deps.onListsChanged,
      newIdempotencyKey,
    });
    lastSessionRevision = 0;
    sourceToSessionRevision.clear();
    unsubscribeSession = session.subscribe(() => {
      if (session) mapSession(session.getSnapshot());
    });
    emit({ mode: 'live', serverNoteId: serverId, offline: false });
    if (initialDoc) {
      mapSession(session.getSnapshot());
    }
    session.start();
    // Edits typed while the queue drained (or while a `+ New` Note was created)
    // carry over into the live draft.
    const carried = snapshot.draft;
    const baseline = synced ?? snapshot.doc?.content;
    if (baseline !== undefined && carried !== baseline) {
      holdLiveDraft(carried, synced ?? null);
    }
    if (pendingTitle !== null && titleCommitWanted) {
      titleCommitWanted = false;
      void waitForLiveReady().then((ready) => {
        if (ready && pendingTitle !== null) void commitTitle(pendingTitle);
      });
    }
  }

  function waitForLiveReady(): Promise<boolean> {
    return new Promise((resolve) => {
      const check = () => {
        const live = session?.getSnapshot();
        if (!session || disposed) return true;
        if (live && live.loading === 'ready' && live.doc && !live.working) return true;
        return false;
      };
      if (check()) {
        resolve(Boolean(session));
        return;
      }
      const unsubscribe = session!.subscribe(() => {
        if (check()) {
          unsubscribe();
          resolve(Boolean(session) && !disposed);
        }
      });
    });
  }

  function stopLive(): { readonly base: NoteDocument | null; readonly draft: string; readonly dirty: boolean } {
    const current = session;
    const held = heldLiveDraft;
    heldLiveDraft = null;
    heldLiveBase = null;
    heldLiveUnsubscribe?.();
    heldLiveUnsubscribe = null;
    if (!current) return { base: snapshot.doc, draft: held ?? snapshot.draft, dirty: held !== null };
    const live = current.getSnapshot();
    const base = live.doc ?? snapshot.doc;
    const result =
      held !== null
        ? { base, draft: held, dirty: held !== (base?.content ?? '') }
        : { base: live.doc, draft: current.draft(), dirty: current.dirty() };
    unsubscribeSession?.();
    unsubscribeSession = null;
    session = null;
    current.dispose();
    return result;
  }

  // ---------------------------------------------------------------------------
  // Queued mode
  // ---------------------------------------------------------------------------

  function queueItems(): readonly PendingChangeRecord[] {
    if (!deps.engine) return [];
    const keys = laneKeys(snapshot.serverNoteId, snapshot.localNoteId);
    return deps.engine.getSnapshot().items.filter((item) => keys.includes(item.itemKey));
  }

  /** Newest content / title this device has queued for the Note. */
  function latestQueued(): { readonly content?: string; readonly title?: string } {
    let content: string | undefined;
    let title: string | undefined;
    for (const item of [...queueItems()].sort((a, b) => a.seq - b.seq)) {
      const payload = (item.payload ?? {}) as { content?: unknown; title?: unknown };
      if (isNoteContentAction(item.action) && typeof payload.content === 'string') content = payload.content;
      if (
        (item.action === NOTE_PENDING_ACTIONS.NOTE_RETITLE || item.action === NOTE_PENDING_ACTIONS.NOTE_CREATE) &&
        typeof payload.title === 'string'
      ) {
        title = payload.title;
      }
    }
    return { content, title };
  }

  async function enterQueued(base: { readonly content: string; readonly etag: string | null }) {
    queuedBaseContent = base.content;
    queuedIfMatch = base.etag;
    lastQueued = null;
    emit({ mode: 'queued', offline, phase: 'ready' });
    watchEngine();
  }

  function clearQueueTimer() {
    if (queueTimer !== undefined) {
      timers.clearTimeout(queueTimer);
      queueTimer = undefined;
    }
  }

  function scheduleQueue() {
    clearQueueTimer();
    emit({ status: 'dirty' });
    queueTimer = timers.setTimeout(() => {
      queueTimer = undefined;
      void queueDraft();
    }, queueDelayMs);
  }

  let queueing: Promise<void> = Promise.resolve();

  /** Queues the current draft, replacing this editor's earlier queued save while it still waits. */
  function queueDraft(): Promise<void> {
    clearQueueTimer();
    const run = queueing.then(async () => {
      const { engine, stagingStore } = deps;
      if (!engine || !stagingStore || snapshot.mode !== 'queued') return;
      const content = snapshot.draft;
      if (lastQueued?.content === content || (lastQueued === null && content === queuedBaseContent)) {
        emit({ status: lastQueued ? 'queued' : 'idle' });
        return;
      }
      let ifMatch = queuedIfMatch;
      let baseContent = queuedBaseContent;
      if (lastQueued) {
        const previous = engine.getSnapshot().items.find((item) => item.id === lastQueued!.id);
        if (previous && previous.status === 'pending') {
          // Still waiting: replace it so the queue sends one save, not one per pause.
          await engine.discardItem(previous.id);
        } else {
          // It already left (or is leaving): chain on the text it sends and advance
          // the queued baseline so any subsequent edit replacing this pending save
          // never reuses the stale pre-in-flight ETag/baseContent.
          ifMatch = null;
          baseContent = lastQueued.content;
          queuedIfMatch = null;
          queuedBaseContent = lastQueued.content;
        }
      }
      const record = await enqueueNoteSave(engine, stagingStore, {
        ...(snapshot.localNoteId ? { localNoteId: snapshot.localNoteId } : {}),
        ...(snapshot.serverNoteId ? { serverNoteId: snapshot.serverNoteId } : {}),
        ifMatch,
        baseContent: baseContent ?? '',
        content,
        title: snapshot.title || snapshot.doc?.title || null,
      });
      lastQueued = { id: record.id, content };
      // A replaced pending save is gone; the base stays what the server held.
      emit({ status: 'queued' });
      deps.onListsChanged?.();
    });
    queueing = run.catch((error: unknown) => {
      emit({ status: 'failed', error: error instanceof Error ? error.message : 'Could not save on this device.' });
    });
    return queueing;
  }

  function watchEngine() {
    if (!deps.engine || unsubscribeEngine) return;
    unsubscribeEngine = deps.engine.subscribe(() => {
      void onQueueChanged();
    });
  }

  function stopWatchingEngine() {
    unsubscribeEngine?.();
    unsubscribeEngine = null;
  }

  let checkingQueue = false;

  /** While queued: surface parked conflicts, and go live once the lane has drained online. */
  async function onQueueChanged() {
    if (disposed || closing || snapshot.mode !== 'queued' || checkingQueue) return;
    checkingQueue = true;
    try {
      const items = queueItems();
      const conflict = items.find((item) => item.status === 'conflict' && isNoteContentAction(item.action));
      if (conflict && deps.stagingStore) {
        const saved = await deps.stagingStore.getConflictByPendingChangeId(conflict.id);
        if (saved && snapshot.conflict?.pendingChangeId !== conflict.id) {
          emit({
            conflict: {
              latest: saved.serverContent,
              draft: snapshot.draft !== saved.localContent ? snapshot.draft : saved.localContent,
              source: 'queued',
              pendingChangeId: conflict.id,
            },
          });
        }
        return;
      }
      if (snapshot.conflict?.source === 'queued' && !conflict) {
        emit({ conflict: null });
      }
      if (offline || !deps.apiClient) return;
      if (queueTimer !== undefined || snapshot.status === 'dirty') return;
      const stuck = items.find((item) => item.status === 'failed' || item.status === 'waiting_user');
      if (stuck) {
        emit({ error: stuck.lastError ?? 'A change to this note needs attention in Sync issues.' });
        return;
      }
      if (items.length > 0) return;
      // Drained: the server now has everything this device queued.
      let serverId = snapshot.serverNoteId;
      if (!serverId && snapshot.localNoteId && deps.stagingStore) {
        serverId = (await deps.stagingStore.getLink(snapshot.localNoteId))?.serverId ?? null;
        if (serverId) deps.onCreated?.(serverId);
      }
      if (!serverId || disposed || snapshot.mode !== 'queued') return;
      const synced = lastQueued?.content ?? queuedBaseContent ?? undefined;
      const cachedAfterDrain =
        deps.cacheStore && (synced === undefined || snapshot.draft === synced)
          ? await getOfflineNoteText(deps.cacheStore, serverId).catch(() => null)
          : null;
      // Re-check after the async SQLite read: the user may have typed or queued
      // another edit while we were reading `cache.db`.
      const afterRead: NoteEditorSnapshot = snapshot;
      if (
        disposed ||
        closing ||
        offline ||
        !deps.apiClient ||
        afterRead.mode !== 'queued' ||
        queueTimer !== undefined ||
        afterRead.status === 'dirty' ||
        queueItems().length > 0
      ) {
        return;
      }
      stopWatchingEngine();
      lastQueued = null;
      const carriedAfter = afterRead.draft;
      startLive(
        serverId,
        synced,
        cachedAfterDrain && (synced === undefined || carriedAfter === synced)
          ? noteDocumentFromOfflineRecord(cachedAfterDrain)
          : null,
      );
    } finally {
      checkingQueue = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Opening
  // ---------------------------------------------------------------------------

  async function openOffline(noteId: string) {
    const readRecord = (id: string) =>
      deps.cacheStore ? getOfflineNoteText(deps.cacheStore, id).catch(() => null) : Promise.resolve(null);
    const record =
      (await readRecord(noteId)) ??
      (snapshot.localNoteId && snapshot.localNoteId !== noteId ? await readRecord(snapshot.localNoteId) : null);
    if (disposed) return;
    if (record && deps.cacheStore) {
      void touchOfflineNoteOpened(deps.cacheStore, record.noteId, openedAtMs).catch(() => false);
    }
    const queued = latestQueued();
    if (!record && queued.content === undefined) {
      emit({
        phase: 'unavailable',
        error: 'This note is not saved on this device yet. Connect to open it.',
      });
      watchEngine();
      return;
    }
    const content = queued.content ?? record?.content ?? '';
    const title = queued.title ?? record?.title ?? snapshot.title;
    const doc: NoteDocument | null = record ? noteDocumentFromOfflineRecord(record) : null;
    emit({
      doc,
      title: shownNoteTitle(title),
      draft: content,
      source: { content, revision: snapshot.source.revision + 1 },
      status: queued.content !== undefined ? 'queued' : 'idle',
    });
    // Queued edits already carry their own base; a fresh draft starts from the device copy.
    await enterQueued({
      content: queued.content ?? record?.content ?? '',
      etag: queued.content !== undefined ? null : (record?.etag ?? null),
    });
    void onQueueChanged();
  }

  function start() {
    if (active || disposed) return;
    active = true;
    openedAtMs = currentNowMs();
    if (deps.target.kind === 'new') return;
    void open(deps.target.noteId);
  }

  async function open(targetId: string) {
    let noteId = targetId;
    // A Note created on this device (`local_note_…`) may already exist on the server.
    if (snapshot.localNoteId && deps.stagingStore) {
      const serverId = (await deps.stagingStore.getLink(snapshot.localNoteId).catch(() => null))?.serverId ?? null;
      if (disposed) return;
      if (serverId) {
        emit({ serverNoteId: serverId });
        deps.onCreated?.(serverId);
        noteId = serverId;
      }
    }
    // Offline, not on the server yet, or still holding offline edits that must land first.
    if (!snapshot.serverNoteId || offline || !deps.apiClient || queueItems().length > 0) {
      await openOffline(noteId);
      return;
    }
    // Instant cache-open even when online: seed `createNoteSession` via `initialDoc`
    // from `notes_offline_text` and stamp `last_opened_ms` so the note opens without
    // waiting on the network while reconciling quietly in the background.
    let initialDoc: NoteDocument | null = null;
    if (deps.cacheStore) {
      const cached = await getOfflineNoteText(deps.cacheStore, noteId).catch(() => null);
      if (disposed) return;
      if (cached) {
        initialDoc = noteDocumentFromOfflineRecord(cached);
        // Fire-and-forget so a SQLite write queued behind hydration never delays instant open.
        void touchOfflineNoteOpened(deps.cacheStore, cached.noteId, openedAtMs).catch(() => false);
      }
    }
    if (offline || !deps.apiClient || queueItems().length > 0) {
      await openOffline(noteId);
      return;
    }
    startLive(noteId, undefined, initialDoc);
  }

  // ---------------------------------------------------------------------------
  // New Note: nothing exists until the first character.
  // ---------------------------------------------------------------------------

  function createFromBlank(): Promise<void> {
    if (creating) return creating;
    const parentId = deps.target.kind === 'new' ? deps.target.parentId : null;
    emit({ phase: 'creating', working: true });
    creating = (async () => {
      const content = snapshot.draft;
      const title = pendingTitle?.trim() ?? '';
      if (!offline && deps.apiClient) {
        try {
          const created = await createNoteRequest(deps.apiClient, {
            ...(parentId ? { parentID: parentId } : {}),
            content,
            autoNumber: true,
            idempotencyKey: newIdempotencyKey(),
          });
          if (disposed) return;
          if (deps.cacheStore) {
            await writeNoteDocumentToCache(deps.cacheStore, created, openedAtMs).catch(() => undefined);
            if (disposed) return;
          }
          emit({ serverNoteId: created.id, doc: created, working: false });
          deps.onCreated?.(created.id);
          deps.onListsChanged?.();
          if (offline && deps.engine && deps.stagingStore) {
            // Went offline while the create was in flight: later typing goes to the queue.
            await enterQueued({ content: created.content, etag: created.etag });
            if (snapshot.draft !== created.content) await queueDraft();
            return;
          }
          startLive(created.id);
          return;
        } catch (error) {
          if (!(error instanceof TypeError)) {
            emit({
              phase: 'blank',
              working: false,
              error: error instanceof Error ? error.message : 'Could not create the note.',
            });
            creating = null;
            return;
          }
          // Unreachable: the queue creates it and retries; the editor goes live once it lands.
        }
      }
      const { engine, stagingStore } = deps;
      if (!engine || !stagingStore) {
        emit({ phase: 'blank', working: false, error: 'Connect to create notes on this device.' });
        creating = null;
        return;
      }
      const result = await enqueueNoteCreate(engine, stagingStore, {
        content,
        ...(title ? { title } : {}),
        ...(parentId ? { parentId } : {}),
      });
      if (disposed) return;
      pendingTitle = null;
      emit({ localNoteId: result.localNoteId, title: title, working: false, status: 'queued' });
      deps.onCreated?.(result.localNoteId);
      deps.onListsChanged?.();
      lastQueued = null;
      await enterQueued({ content, etag: null });
      // The create carries this text; later edits chain on it.
      queuedBaseContent = content;
      if (snapshot.draft !== content) scheduleQueue();
    })();
    return creating;
  }

  // ---------------------------------------------------------------------------
  // Editing
  // ---------------------------------------------------------------------------

  function setContent(content: string, sourceRevision?: number) {
    if (disposed) return;
    if ((snapshot.phase === 'blank' || snapshot.phase === 'creating') && snapshot.mode === 'none') {
      // Before the Note exists: the create (or the live session it starts) carries this text.
      emit({ draft: content });
      if (snapshot.phase === 'blank' && content.length > 0) void createFromBlank();
      return;
    }
    if (snapshot.mode === 'live' && session) {
      const live = session.getSnapshot();
      if (heldLiveDraft === null && live.loading === 'ready' && live.doc) {
        const mappedRevision = sourceRevision !== undefined
          ? sourceToSessionRevision.get(sourceRevision)
          : undefined;
        session.onChange(content, null, mappedRevision);
      } else {
        holdLiveDraft(content);
      }
      return;
    }
    if (snapshot.mode === 'queued') {
      emit({ draft: content });
      scheduleQueue();
    }
  }

  function replaceContent(content: string) {
    setContent(content);
    const nextRev = snapshot.source.revision + 1;
    if (session) sourceToSessionRevision.set(nextRev, session.getSnapshot().source.revision);
    emit({ draft: content, source: { content, revision: nextRev } });
  }

  function setTitleDraft(title: string) {
    if (disposed) return;
    if (snapshot.phase === 'blank') {
      if (title.trim().length === 0) return;
      pendingTitle = title;
      void createFromBlank();
      return;
    }
    // Typed, not yet committed: Return / blur renames, and closing the editor commits it.
    pendingTitle = title;
  }

  /** Clears the typed title once committed, unless the User has typed past it meanwhile. */
  function settleTitle(raw: string) {
    if (pendingTitle === null || pendingTitle.trim() === raw.trim()) pendingTitle = null;
  }

  /** Return and blur both commit; the same title in flight is committed once. */
  function commitTitle(raw: string): Promise<boolean> {
    const key = raw.trim();
    if (titleCommit && titleCommit.title === key) return titleCommit.promise;
    const previous = titleCommit?.promise ?? Promise.resolve(true);
    const promise = previous.catch(() => false).then(() => commitTitleNow(raw));
    const entry = { title: key, promise };
    titleCommit = entry;
    void promise.finally(() => {
      if (titleCommit === entry) titleCommit = null;
    });
    return promise;
  }

  async function commitTitleNow(raw: string): Promise<boolean> {
    const title = raw.trim();
    if (creating && snapshot.phase === 'creating') {
      pendingTitle = raw;
      await creating;
    }
    if (snapshot.phase === 'blank') {
      return true;
    }
    const current = snapshot.doc?.title ?? snapshot.title;
    if (!title) {
      // Clearing the title of an untitled Note keeps it untitled; otherwise refuse.
      if (isPlaceholderNoteTitle(current) || !current) {
        settleTitle(raw);
        return true;
      }
      emit({ error: 'Enter a note title.', title: shownNoteTitle(current) });
      return false;
    }
    if (title === shownNoteTitle(current)) {
      settleTitle(raw);
      return true;
    }
    if (snapshot.mode === 'live' && session) {
      pendingTitle = raw;
      if (!(await waitForLiveReady())) return false;
      applyHeldLiveDraft();
      emit({ error: '' });
      try {
        // Save the body first, so a rename that rewrites links here never races an unsaved draft.
        await session.flushSave();
        const renamed = await session?.rename(noteFileNameFromTitle(title));
        settleTitle(raw);
        if (!renamed) {
          const live = session?.getSnapshot();
          emit({
            title: shownNoteTitle(live?.doc?.title ?? current),
            error: live?.error || (live?.offline ? 'Could not rename while offline.' : 'Could not rename this note.'),
          });
          return false;
        }
        const doc = session?.getSnapshot().doc ?? snapshot.doc;
        emit({ title: shownNoteTitle(doc?.title ?? title), doc });
        return true;
      } catch (error) {
        settleTitle(raw);
        emit({
          title: shownNoteTitle(current),
          error:
            error instanceof NoteHttpError && error.status === 409
              ? `A note named “${title}” already exists here.`
              : error instanceof Error
                ? error.message
                : 'Could not rename this note.',
        });
        return false;
      }
    }
    if (snapshot.mode === 'queued' && deps.engine && deps.stagingStore) {
      await queueDraft();
      await enqueueNoteRetitle(deps.engine, deps.stagingStore, {
        ...(snapshot.localNoteId ? { localNoteId: snapshot.localNoteId } : {}),
        ...(snapshot.serverNoteId ? { serverNoteId: snapshot.serverNoteId } : {}),
        title,
        baseTitle: current || null,
        ifMatch: lastQueued ? null : queuedIfMatch,
        updatesIncomingLinks: deps.autoUpdateLinks ?? true,
      });
      // The retitle moves the ETag; later saves chain on the text instead.
      queuedIfMatch = null;
      settleTitle(raw);
      emit({ title, status: 'queued' });
      deps.onListsChanged?.();
      return true;
    }
    pendingTitle = raw;
    titleCommitWanted = true;
    return true;
  }

  async function flush() {
    if (creating) await creating;
    if (snapshot.mode === 'live' && session) {
      if (heldLiveDraft !== null && !(await waitForLiveReady())) return;
      applyHeldLiveDraft();
      await session?.flushSave();
    } else if (snapshot.mode === 'queued') {
      await queueDraft();
    } else if (creating) {
      await creating;
    }
  }

  // ---------------------------------------------------------------------------
  // Connectivity
  // ---------------------------------------------------------------------------

  function setOffline(next: boolean) {
    const nowOffline = next || deps.apiClient === null;
    if (nowOffline === offline) return;
    offline = nowOffline;
    if (disposed || !active) {
      emit({ offline });
      return;
    }
    if (offline) {
      connectivity?.onOffline();
      if (snapshot.mode === 'live') {
        void goQueued();
      } else {
        emit({ offline: true });
      }
      return;
    }
    emit({ offline: false });
    if (snapshot.mode === 'queued') {
      void queueDraft().then(() => {
        void deps.engine?.flush().catch(() => undefined);
        void onQueueChanged();
      });
    } else if (snapshot.phase === 'unavailable' && snapshot.serverNoteId) {
      emit({ phase: 'loading', error: '' });
      stopWatchingEngine();
      startLive(snapshot.serverNoteId);
    }
  }

  /** Live → queued: hand the unsaved draft to the durable queue, then stop the live session. */
  async function goQueued() {
    const { base, draft, dirty } = stopLive();
    await recovery?.clear().catch(() => undefined);
    recovery = null;
    if (!base) {
      if (snapshot.serverNoteId) await openOffline(snapshot.serverNoteId);
      return;
    }
    emit({ doc: base, draft });
    await enterQueued({ content: base.content, etag: base.etag });
    if (dirty) await queueDraft();
    else emit({ status: 'idle' });
  }

  // ---------------------------------------------------------------------------
  // Conflicts
  // ---------------------------------------------------------------------------

  async function runWorking(work: () => Promise<void>, fallback: string) {
    emit({ working: true, error: '' });
    try {
      await work();
    } catch (error) {
      emit({ error: error instanceof Error ? error.message : fallback });
    } finally {
      emit({ working: false });
    }
  }

  async function resolveQueued(kind: 'reload' | 'copy' | 'overwrite') {
    const conflict = snapshot.conflict;
    const { engine, stagingStore } = deps;
    if (!conflict?.pendingChangeId || !engine || !stagingStore) return;
    const id = conflict.pendingChangeId;
    if (kind === 'overwrite') {
      await resolveNoteConflictOverwrite(engine, stagingStore, id);
      emit({ conflict: null, status: 'queued' });
      if (!offline) void engine.flush().catch(() => undefined);
      return;
    }
    if (kind === 'copy') {
      await resolveNoteConflictSaveAsCopy(engine, stagingStore, id, {
        ...(snapshot.doc?.parent_id ? { parentId: snapshot.doc.parent_id } : {}),
      });
      emit({ notice: 'Your draft was saved as a conflict copy.' });
      deps.onListsChanged?.();
    } else {
      await resolveNoteConflictReloadLatest(engine, stagingStore, id);
    }
    // Show the version in storage.
    const latest = conflict.latest ?? '';
    lastQueued = null;
    queuedBaseContent = latest;
    queuedIfMatch = null;
    emit({
      conflict: null,
      draft: latest,
      source: { content: latest, revision: snapshot.source.revision + 1 },
      status: 'idle',
    });
    void onQueueChanged();
  }

  async function reloadLatest() {
    await runWorking(async () => {
      if (snapshot.conflict?.source === 'queued') {
        await resolveQueued('reload');
        return;
      }
      await session?.reloadLatest();
    }, 'Could not load the latest version.');
  }

  async function saveConflictCopy() {
    await runWorking(async () => {
      if (snapshot.conflict?.source === 'queued') {
        await resolveQueued('copy');
        return;
      }
      const created = await session?.createRecovery('copy');
      if (created) {
        await session?.reloadLatest();
        // After the reload, which resets the session's own notice.
        emit({ notice: `Your draft was saved as “${created.title}”.` });
      }
    }, 'Could not save a conflict copy.');
  }

  async function overwrite() {
    await runWorking(async () => {
      if (snapshot.conflict?.source === 'queued') {
        await resolveQueued('overwrite');
        return;
      }
      const live = session?.getSnapshot();
      const etag = live?.problem?.kind === 'conflict' ? live.problem.latest?.etag : undefined;
      if (!session || !etag) {
        throw new Error('The latest version is still loading. Try again in a moment.');
      }
      await session.overwrite(etag);
    }, 'Could not overwrite.');
  }

  async function saveAsNew() {
    await runWorking(async () => {
      const created = await session?.createRecovery('recreate');
      if (created) {
        stopLive();
        emit({ serverNoteId: created.id, phase: 'loading', mode: 'none' });
        deps.onCreated?.(created.id);
        startLive(created.id);
      }
    }, 'Could not save the note again.');
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  async function dispose() {
    if (disposed || closing) return;
    // Closing saves what it can and never reopens a live session on the way out.
    closing = true;
    try {
      if (creating) await creating;
      const doc = snapshot.doc;
      if (
        snapshot.mode === 'none' &&
        snapshot.serverNoteId &&
        doc &&
        snapshot.draft !== doc.content &&
        deps.engine &&
        deps.stagingStore
      ) {
        // Closed while the create was in flight: queue what was typed after it left.
        await enterQueued({ content: doc.content, etag: doc.etag });
        await queueDraft();
      }
      const live = session?.getSnapshot();
      if (heldLiveDraft !== null && !(live?.loading === 'ready' && live.doc) && deps.engine && deps.stagingStore) {
        // Closed before the new Note finished loading: queue the typed text durably
        // instead of waiting on the load.
        await goQueued();
      }
      if (pendingTitle !== null && snapshot.phase !== 'blank') {
        await commitTitle(pendingTitle).catch(() => false);
      }
      await flush().catch(() => undefined);
    } finally {
      clearQueueTimer();
      stopWatchingEngine();
      stopLive();
      disposed = true;
      active = false;
      listeners.clear();
    }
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
    setOffline,
    setContent,
    replaceContent,
    setTitleDraft,
    commitTitle,
    flush,
    reloadLatest,
    saveConflictCopy,
    overwrite,
    saveAsNew,
    dismissNotice: () => emit({ notice: '', error: '' }),
    refresh: () => session?.refresh(),
  };
}
