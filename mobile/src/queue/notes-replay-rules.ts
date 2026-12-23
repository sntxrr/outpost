import { newIdempotencyKey } from '@outpost/api-client';
import { threeWayMergeLines } from '@outpost/notes-editor-core/session';

import {
  MOBILE_CAPABILITIES,
  formatCapabilityGateMessage,
  hasCapability,
  type CapabilitySource,
} from '../auth/capabilities';
import { extractNoteTagsFromMarkdown } from '../screens/notes/note-tags';
import type { CacheStore } from '../storage/cache-db';
import type { DurableStore, PendingChangeRecord } from '../storage/durable-db';
import type {
  DurableNotesStagingStore,
  NoteConflictSnapshot,
  PendingNoteLink,
} from '../storage/durable-notes-staging';
import { DEFAULT_OFFLINE_NOTES_MAX_BYTES } from '../storage/notes-offline-hydrator';
import { getOfflineNoteText, upsertNotesOfflineText } from '../storage/search-index';
import type { PendingChangesEngine } from './engine';
import { classifyHttpReplayResponse } from './registry';
import type {
  PendingActionReplayRule,
  PendingChangesRegistry,
  PendingReplayContext,
  PendingReplayOutcome,
} from './types';

const MAX_CONFLICT_RETRIES = 2;
/** How long to wait before polling an S3 Trash job again. */
export const NOTE_DELETE_JOB_POLL_MS = 1_000;

export const LOCAL_NOTE_ID_PREFIX = 'local_note_';
export const SCRATCHPAD_ITEM_KEY = 'scratchpad:me';
/**
 * 24-hour auto-replay ceiling for queued offline Scratchpad appends (matching Mail's
 * 24-hour rule so an expired server Idempotency-Key can never append duplicate text).
 */
export const SCRATCHPAD_APPEND_AUTO_REPLAY_WINDOW_MS = 24 * 60 * 60 * 1_000;

export const NOTE_PENDING_ACTIONS = {
  NOTE_CREATE: 'notes.note.create',
  NOTE_SAVE: 'notes.note.save',
  NOTE_RETITLE: 'notes.note.retitle',
  NOTE_PIN: 'notes.note.pin',
  NOTE_DELETE: 'notes.note.delete',
  SCRATCHPAD_SAVE: 'notes.scratchpad.save',
  SCRATCHPAD_APPEND: 'notes.scratchpad.append',
} as const;

export type NotePendingAction = (typeof NOTE_PENDING_ACTIONS)[keyof typeof NOTE_PENDING_ACTIONS];

/**
 * Notes actions that stay online-only (ADR-0036): folder management, moving
 * Notes between folders, and Recently deleted Restore / Delete forever show
 * "Needs connection" instead of queueing.
 */
export const ONLINE_ONLY_NOTE_ACTIONS: readonly string[] = [
  'notes.folder.create',
  'notes.folder.rename',
  'notes.folder.delete',
  'notes.note.move',
  'notes.trash.restore',
  'notes.trash.delete_forever',
] as const;

const ONLINE_ONLY_NOTE_ACTION_SET: ReadonlySet<string> = new Set(ONLINE_ONLY_NOTE_ACTIONS);

export const NOTE_QUEUE_ERROR_CODES = {
  NOTE_NOT_CREATED: 'notes_note_not_created',
  NOT_FOUND: 'not_found',
  CONTENT_CONFLICT: 'note_content_conflict',
  SCRATCHPAD_CONFLICT: 'scratchpad_content_conflict',
  SCRATCHPAD_APPEND_EXPIRED_24H: 'scratchpad_append_expired_24h',
  CAPABILITY_REQUIRED_SCRATCHPAD_APPEND: `capability_required:${MOBILE_CAPABILITIES.SCRATCHPAD_APPEND}`,
  RETITLE_CONFLICT: 'note_retitle_conflict',
  NAME_COLLISION: 'note_name_collision',
  DELETE_ACTIVE_SHARE_HOLD: 'note_delete_active_share_hold',
  DELETE_JOB_PENDING: 'note_delete_job_pending',
  DELETE_JOB_FAILED: 'note_delete_job_failed',
  INVALID_NOTE_RESPONSE: 'notes_invalid_note_response',
} as const;

export class OnlineOnlyNoteActionError extends Error {
  readonly action: string;

  constructor(action: string) {
    super(`Notes action "${action}" needs a connection and cannot be queued in Pending Changes.`);
    this.name = 'OnlineOnlyNoteActionError';
    this.action = action;
  }
}

/**
 * Thrown when a Note with known active Share Links is deleted without the
 * User first seeing (and confirming) the "public link will stop working"
 * warning.
 */
export class NoteDeleteShareWarningRequiredError extends Error {
  readonly knownActiveShareCount: number;

  constructor(knownActiveShareCount: number) {
    super(
      `This note has ${knownActiveShareCount} active Share Link${knownActiveShareCount === 1 ? '' : 's'}. Confirm the warning before deleting it.`,
    );
    this.name = 'NoteDeleteShareWarningRequiredError';
    this.knownActiveShareCount = knownActiveShareCount;
  }
}

export function isOnlineOnlyNoteAction(action: string): boolean {
  return ONLINE_ONLY_NOTE_ACTION_SET.has(action.trim());
}

export function assertNoteActionQueueable(action: string): void {
  if (isOnlineOnlyNoteAction(action)) {
    throw new OnlineOnlyNoteActionError(action.trim());
  }
}

export function isLocalNoteId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.trim().startsWith(LOCAL_NOTE_ID_PREFIX);
}

export function newLocalNoteId(): string {
  return `${LOCAL_NOTE_ID_PREFIX}${newIdempotencyKey()}`;
}

/** Compares Note titles the way the server names files: `.md` suffix and outer spaces ignored. */
function sameNoteTitle(a: string | null | undefined, b: string | null | undefined): boolean {
  const clean = (value: string | null | undefined) =>
    (value ?? '').trim().replace(/\.md$/i, '').trim();
  return typeof a === 'string' && typeof b === 'string' && clean(a) === clean(b);
}

/** Converts a Note title into the `.md` filename the rename/create APIs take. */
export function noteFileNameFromTitle(title: string): string {
  const trimmed = title.trim();
  return trimmed.toLowerCase().endsWith('.md') ? trimmed : `${trimmed}.md`;
}

/**
 * Suggests the next free-looking title after a `409` name collision:
 * `Trip` → `Trip 2`, `Trip 2` → `Trip 3`.
 */
export function suggestAlternateNoteTitle(title: string): string {
  const trimmed = title.trim().replace(/\.md$/i, '');
  const match = /^(.*?)\s+(\d+)$/.exec(trimmed);
  if (match && match[1]) {
    return `${match[1]} ${Number(match[2]) + 1}`;
  }
  return `${trimmed || 'Untitled Note'} 2`;
}

/** Title for a "Save as Conflict Copy" Note made from an unsaved `412` draft. */
export function conflictCopyTitle(title: string | null | undefined): string {
  const base = title?.trim().replace(/\.md$/i, '') || 'Untitled Note';
  return `${base} (Conflict copy)`;
}

/** Title for "Save local copy as Note": the first non-empty line, trimmed of Markdown heading marks. */
export function titleFromFirstLine(content: string): string {
  for (const line of content.split(/\r?\n/)) {
    const clean = line.replace(/^#+\s*/, '').trim();
    if (clean) {
      return clean.slice(0, 120);
    }
  }
  return 'Untitled Note';
}

// -----------------------------------------------------------------------------
// Payloads
// -----------------------------------------------------------------------------

interface NoteTargetPayload {
  readonly localNoteId?: string;
  readonly serverNoteId?: string;
}

export interface NoteCreatePayload {
  readonly localNoteId: string;
  /** Optional title; omitted creates the server's auto-numbered "Untitled" Note. */
  readonly title?: string;
  readonly content: string;
  readonly parentId?: string;
}

export interface NoteSavePayload extends NoteTargetPayload {
  readonly content: string;
  /** Text the edit started from; proves no concurrent edit when no `If-Match` is known. */
  readonly baseContent?: string | null;
  /** Title shown in Sync issues and used for Save as new / Conflict Copy. */
  readonly title?: string | null;
  /** Set only by `resolveNoteConflictOverwrite` after the User reviewed both versions. */
  readonly forceOverwrite?: boolean;
}

export interface NoteRetitlePayload extends NoteTargetPayload {
  readonly title: string;
  /** Title before the offline rename; a different live title means someone renamed it elsewhere. */
  readonly baseTitle?: string | null;
  /** `true` when `notes_auto_update_links` is on, so incoming links are rewritten too. */
  readonly updatesIncomingLinks?: boolean;
  /** Set only by `resolveNoteRetitleRenameAnyway`. */
  readonly forceRename?: boolean;
}

export interface NotePinPayload extends NoteTargetPayload {
  readonly pinned: boolean;
}

export interface NoteDeletePayload extends NoteTargetPayload {
  readonly title?: string | null;
  /** Active Share Links the User was warned about (and accepted) before deleting. */
  readonly confirmedActiveShareCount: number;
  /** Set by the rule when reconnecting finds more active Share Links than confirmed. */
  readonly observedActiveShareCount?: number;
  /** Set by the rule while an S3 Trash job (`202`) runs. */
  readonly trashJobId?: string;
}

export interface ScratchpadSavePayload {
  readonly content: string;
  readonly baseContent?: string | null;
  readonly forceOverwrite?: boolean;
}

export interface ScratchpadAppendPayload {
  readonly text: string;
  /** Original Share Extension capture ISO timestamp used for the 24-hour confirmation rule. */
  readonly capturedAt?: string;
  /** ISO timestamp set when the User manually re-confirms appending past 24 hours. */
  readonly manualReconfirmedAt?: string | null;
  /** Optional Share hand-off capture ID for traceability. */
  readonly captureId?: string;
}

export interface NoteReplayRulesDeps {
  readonly stagingStore: DurableNotesStagingStore;
  readonly durableStore: DurableStore;
  /** Optional `cache.db` store so replayed Note & Scratchpad saves write straight through to local cache. */
  readonly cacheStore?: CacheStore | null;
  /** Optional capability source used to gate `notes.scratchpad.append` on older servers (ADR-0037). */
  readonly getCapabilities?: () => CapabilitySource;
}

export interface ScratchpadMergedSaveEvent {
  readonly pendingChangeId: string;
  readonly content: string;
  readonly etag: string | null;
  readonly updatedAt: string | null;
}

type ScratchpadMergedSaveListener = (event: ScratchpadMergedSaveEvent) => void;
const scratchpadMergedSaveListeners = new Set<ScratchpadMergedSaveListener>();

/**
 * Notifies active Scratchpad sessions when a queued `notes.scratchpad.save`
 * silently 3-way merged remote lines on replay so the open editor reflects the
 * merged text immediately without an extra network round-trip.
 */
export function subscribeScratchpadMergedSave(
  listener: ScratchpadMergedSaveListener,
): () => void {
  scratchpadMergedSaveListeners.add(listener);
  return () => {
    scratchpadMergedSaveListeners.delete(listener);
  };
}

function notifyScratchpadMergedSave(event: ScratchpadMergedSaveEvent): void {
  for (const listener of [...scratchpadMergedSaveListeners]) {
    listener(event);
  }
}

/** Canonical `cache_values` key for the last server-confirmed Scratchpad copy. */
export const SCRATCHPAD_OFFLINE_CACHE_KEY = 'notes.scratchpad.document';

async function writeNoteThroughToCache(
  cacheStore: CacheStore | null | undefined,
  serverId: string,
  content: string,
  etag: string | null,
  raw: unknown,
  fallbackNowIso: string,
  options: { readonly updateVersionFromResponse?: boolean } = {},
): Promise<void> {
  if (!cacheStore) {
    return;
  }
  try {
    const existing = await getOfflineNoteText(cacheStore, serverId).catch(() => null);
    const obj = asRecord(raw);
    const title = (typeof obj?.title === 'string' && obj.title.trim()) || existing?.title || '';
    const name = (typeof obj?.name === 'string' && obj.name.trim()) || existing?.name || '';
    const path = (typeof obj?.path === 'string' && obj.path.trim()) || existing?.path || '';
    if (!existing && (!title || !name || !path)) {
      return;
    }
    const relPath = typeof obj?.rel_path === 'string' ? obj.rel_path : (existing?.relPath ?? '');
    const parentId =
      typeof obj?.parent_id === 'string' ? obj.parent_id : (existing?.parentId ?? null);
    const noteFolderId =
      typeof obj?.note_folder_id === 'string'
        ? obj.note_folder_id
        : (existing?.noteFolderId ?? null);
    const inNoteFolder =
      typeof obj?.in_note_folder === 'boolean'
        ? obj.in_note_folder
        : (existing?.inNoteFolder ?? true);
    const updateVersion = options.updateVersionFromResponse !== false;
    const modifiedAt = updateVersion
      ? (typeof obj?.modified_at === 'string' && obj.modified_at.trim()) ||
        existing?.modifiedAt ||
        fallbackNowIso
      : existing?.modifiedAt || fallbackNowIso;
    const nextEtag = updateVersion ? (etag ?? existing?.etag ?? '') : (existing?.etag ?? '');
    const tags = extractNoteTagsFromMarkdown(content);
    await upsertNotesOfflineText(
      cacheStore,
      [
        {
          noteId: serverId,
          title,
          name,
          path,
          relPath,
          parentId,
          noteFolderId,
          inNoteFolder,
          pinned: existing?.pinned ?? false,
          tags,
          headings: existing?.headings ?? [],
          content,
          etag: nextEtag,
          modifiedAt,
          ...(existing?.lastOpenedMs ? { lastOpenedMs: existing.lastOpenedMs } : {}),
        },
      ],
      { maxBytes: DEFAULT_OFFLINE_NOTES_MAX_BYTES },
    );
  } catch {
    // Best-effort cache write-through never fails queue replay.
  }
}

// -----------------------------------------------------------------------------
// HTTP helpers
// -----------------------------------------------------------------------------

interface ServerNoteSnapshot {
  readonly id: string;
  readonly etag: string | null;
  readonly content: string | null;
  readonly title: string | null;
  readonly raw: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractNoteSnapshot(
  data: unknown,
  etagHeader: string | null | undefined,
): ServerNoteSnapshot {
  const obj = asRecord(data) ?? {};
  const etag =
    (typeof etagHeader === 'string' && etagHeader.trim()) ||
    (typeof obj.etag === 'string' && obj.etag.trim()) ||
    null;
  return {
    id: typeof obj.id === 'string' ? obj.id : '',
    etag,
    content: typeof obj.content === 'string' ? obj.content : null,
    title: typeof obj.title === 'string' ? obj.title : null,
    raw: data,
  };
}

const NOT_FOUND_STATUSES = new Set([404, 410]);

type FetchNoteResult =
  | { readonly kind: 'ok'; readonly note: ServerNoteSnapshot }
  | { readonly kind: 'not_found'; readonly statusCode: number }
  | { readonly kind: 'failed'; readonly outcome: PendingReplayOutcome };

async function fetchNote(
  ctx: PendingReplayContext<unknown>,
  serverId: string,
): Promise<FetchNoteResult> {
  const response = await ctx.sendRequest(`/api/v1/notes/${encodeURIComponent(serverId)}`, {
    method: 'GET',
    includeIdempotencyKey: false,
    includeIfMatch: false,
  });
  if (NOT_FOUND_STATUSES.has(response.status)) {
    await response.body?.cancel().catch(() => undefined);
    return { kind: 'not_found', statusCode: response.status };
  }
  const outcome = await classifyHttpReplayResponse(response, {
    nowMs: ctx.nowMs(),
  });
  if (outcome.kind !== 'succeeded') {
    return { kind: 'failed', outcome };
  }
  return { kind: 'ok', note: extractNoteSnapshot(outcome.data, outcome.etag) };
}

async function fetchScratchpad(
  ctx: PendingReplayContext<unknown>,
): Promise<
  | { readonly kind: 'ok'; readonly note: ServerNoteSnapshot }
  | { readonly kind: 'failed'; readonly outcome: PendingReplayOutcome }
> {
  const response = await ctx.sendRequest('/api/v1/notes/scratchpad', {
    method: 'GET',
    includeIdempotencyKey: false,
    includeIfMatch: false,
  });
  const outcome = await classifyHttpReplayResponse(response, {
    nowMs: ctx.nowMs(),
  });
  if (outcome.kind !== 'succeeded') {
    return { kind: 'failed', outcome };
  }
  return { kind: 'ok', note: extractNoteSnapshot(outcome.data, outcome.etag) };
}

function notFoundOutcome(statusCode: number, message: string): PendingReplayOutcome {
  return {
    kind: 'permanent_failed',
    statusCode,
    code: NOTE_QUEUE_ERROR_CODES.NOT_FOUND,
    message,
  };
}

interface ResolvedNoteTarget {
  readonly serverId: string | null;
  readonly link: PendingNoteLink | null;
  /** Key of the `note_pending_links` row that tracks this Note's ETag. */
  readonly linkKey: string | null;
}

async function resolveNoteTarget(
  stagingStore: DurableNotesStagingStore,
  payload: NoteTargetPayload,
): Promise<ResolvedNoteTarget> {
  const localId = payload.localNoteId?.trim() || null;
  const byLocal = localId ? await stagingStore.getLink(localId) : null;
  const serverId = payload.serverNoteId?.trim() || byLocal?.serverId || null;
  const link = byLocal ?? (serverId ? await stagingStore.getLinkByServerId(serverId) : null);
  return { serverId, link, linkKey: link?.localId ?? localId ?? serverId };
}

/** `If-Match` to send: the queued one, else a trusted ETag the device itself wrote. */
function knownEtag(record: PendingChangeRecord, link: PendingNoteLink | null): string | null {
  return record.ifMatch?.trim() || (link?.etagTrusted ? link.etag : null) || null;
}

async function rememberEtag(
  stagingStore: DurableNotesStagingStore,
  target: ResolvedNoteTarget,
  etag: string | null,
): Promise<void> {
  if (!target.linkKey || !target.serverId) {
    return;
  }
  await stagingStore.upsertLink({
    localId: target.linkKey,
    serverId: target.serverId,
    etag,
    etagTrusted: Boolean(etag),
  });
}

function noteNotCreatedOutcome(action: string): PendingReplayOutcome {
  return {
    kind: 'permanent_failed',
    code: NOTE_QUEUE_ERROR_CODES.NOTE_NOT_CREATED,
    message: `${action} needs the Note to be created on the server first.`,
  };
}

// -----------------------------------------------------------------------------
// Rules
// -----------------------------------------------------------------------------

export function registerNoteReplayRules(
  registry: PendingChangesRegistry,
  deps: NoteReplayRulesDeps,
): () => void {
  const { stagingStore, durableStore, cacheStore } = deps;

  /**
   * Shared `412`-aware content save for Notes and the Scratchpad. `fetchLatest`
   * re-reads the live version; non-overlapping line edits against `baseContent`
   * silently 3-way merge (`threeWayMergeLines`), while overlapping line edits
   * are parked as a durable two-version snapshot instead of being overwritten.
   */
  async function saveContent(
    ctx: PendingReplayContext<NoteSavePayload | ScratchpadSavePayload>,
    options: {
      readonly path: string;
      readonly initialEtag: string | null;
      readonly fetchLatest: () => Promise<FetchNoteResult>;
      readonly onSaved: (
        note: ServerNoteSnapshot,
        savedContent: string,
        wasMerged: boolean,
      ) => Promise<void>;
      readonly saveConflict: (server: ServerNoteSnapshot) => Promise<void>;
      readonly conflictCode: string;
      readonly conflictMessage: string;
      readonly notFoundMessage: string;
    },
  ): Promise<PendingReplayOutcome> {
    const payload = ctx.record.payload;
    const succeededWith = async (
      note: ServerNoteSnapshot,
      savedContent: string,
      wasMerged: boolean,
    ): Promise<PendingReplayOutcome> => {
      await stagingStore.deleteConflictByPendingChangeId(ctx.record.id);
      await options.onSaved(note, savedContent, wasMerged);
      return {
        kind: 'succeeded',
        statusCode: 200,
        data: note.raw,
        etag: note.etag,
      };
    };
    const conflictWith = async (note: ServerNoteSnapshot): Promise<PendingReplayOutcome> => {
      await options.saveConflict(note);
      return {
        kind: 'conflict',
        statusCode: 412,
        code: options.conflictCode,
        message: options.conflictMessage,
        currentEtag: note.etag,
      };
    };
    const notFound = async (statusCode: number): Promise<PendingReplayOutcome> => {
      await stagingStore.deleteConflictByPendingChangeId(ctx.record.id);
      return notFoundOutcome(statusCode, options.notFoundMessage);
    };

    /**
     * Decides what a freshly read live version means: already saved, safe to
     * retry against its ETag (unchanged base or clean line-based 3-way merge),
     * or a real conflict on overlapping lines.
     */
    const judgeLatest = async (
      latest: FetchNoteResult,
      canRetry: boolean,
    ): Promise<
      | { readonly done: PendingReplayOutcome }
      | { readonly retryWith: string; readonly content: string; readonly merged: boolean }
    > => {
      if (latest.kind === 'not_found') {
        return { done: await notFound(latest.statusCode) };
      }
      if (latest.kind === 'failed') {
        return { done: latest.outcome };
      }
      if (latest.note.content === payload.content) {
        return { done: await succeededWith(latest.note, payload.content, false) };
      }
      if (
        canRetry &&
        latest.note.etag &&
        typeof payload.baseContent === 'string' &&
        typeof latest.note.content === 'string'
      ) {
        if (latest.note.content === payload.baseContent) {
          return { retryWith: latest.note.etag, content: payload.content, merged: false };
        }
        // Explicit user Overwrite anchors to the reviewed version; a third edit
        // must surface as a fresh conflict rather than silently merging.
        if (payload.forceOverwrite !== true) {
          const merged = threeWayMergeLines(
            payload.baseContent,
            payload.content,
            latest.note.content,
          );
          if (merged.ok) {
            if (merged.content === latest.note.content) {
              return {
                done: await succeededWith(
                  latest.note,
                  latest.note.content,
                  latest.note.content !== payload.content,
                ),
              };
            }
            return {
              retryWith: latest.note.etag,
              content: merged.content,
              merged: merged.content !== payload.content,
            };
          }
        }
      }
      return { done: await conflictWith(latest.note) };
    };

    let etag = options.initialEtag;
    let contentToSave = payload.content;
    let merged = false;
    if (!etag) {
      const judged = await judgeLatest(await options.fetchLatest(), true);
      if ('done' in judged) {
        return judged.done;
      }
      etag = judged.retryWith;
      contentToSave = judged.content;
      merged = judged.merged;
    }

    for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
      const response = await ctx.sendRequest(options.path, {
        method: 'PUT',
        includeIdempotencyKey: false,
        includeIfMatch: false,
        headers: { 'If-Match': etag },
        jsonBody: { content: contentToSave },
      });
      if (NOT_FOUND_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        return notFound(response.status);
      }
      const outcome = await classifyHttpReplayResponse(response, {
        nowMs: ctx.nowMs(),
      });
      if (outcome.kind === 'succeeded') {
        await stagingStore.deleteConflictByPendingChangeId(ctx.record.id);
        await options.onSaved(
          extractNoteSnapshot(outcome.data, outcome.etag),
          contentToSave,
          merged,
        );
        return outcome;
      }
      if (outcome.kind !== 'conflict' || outcome.statusCode !== 412) {
        return outcome;
      }
      const judged = await judgeLatest(await options.fetchLatest(), attempt < MAX_CONFLICT_RETRIES);
      if ('done' in judged) {
        return judged.done;
      }
      etag = judged.retryWith;
      contentToSave = judged.content;
      merged = judged.merged;
    }
    return {
      kind: 'conflict',
      statusCode: 412,
      code: options.conflictCode,
      message: options.conflictMessage,
    };
  }

  const rules: PendingActionReplayRule<unknown>[] = [
    // 1. Note create: POST /api/v1/notes with a UUID Idempotency-Key + local-ID remap.
    {
      action: NOTE_PENDING_ACTIONS.NOTE_CREATE,
      description:
        'Creates a Note via POST /api/v1/notes with a UUID Idempotency-Key (auto-numbering the filename on collision) and remaps the temporary local_note_ ID to the server itm_ ID in durable.db note_pending_links.',
      lateReplayPolicy:
        'Replays the same Idempotency-Key on every retry, so a dropped response never creates a duplicate Note. A create that was dispatched more than once marks its ETag untrusted, so the next queued save re-reads the Note and compares against the text it started from before writing.',
      conflictPolicy:
        'Validation or permission errors (4xx) mark only this Note failed in Sync issues; later edits to the same Note wait behind it and other Notes keep syncing.',
      execute: async (ctx: PendingReplayContext<NoteCreatePayload>) => {
        const payload = ctx.record.payload;
        const localNoteId = payload?.localNoteId?.trim();
        if (!localNoteId || typeof payload.content !== 'string') {
          return {
            kind: 'permanent_failed',
            code: 'validation_failed',
            message: 'notes.note.create needs a localNoteId and string content.',
          };
        }
        const existing = await stagingStore.getLink(localNoteId);
        if (existing?.serverId) {
          return {
            kind: 'succeeded',
            data: { id: existing.serverId, etag: existing.etag },
            etag: existing.etag,
          };
        }
        const dispatchedBefore = existing?.createDispatched === true;
        await stagingStore.upsertLink({
          localId: localNoteId,
          createDispatched: true,
          createIdempotencyKey: ctx.record.idempotencyKey,
        });

        const body: Record<string, unknown> = {
          content: payload.content,
          auto_number: true,
        };
        if (payload.title?.trim()) {
          body.name = noteFileNameFromTitle(payload.title);
        }
        if (payload.parentId?.trim()) {
          body.parent_id = payload.parentId.trim();
        }
        const response = await ctx.sendRequest('/api/v1/notes', {
          method: 'POST',
          includeIdempotencyKey: true,
          includeIfMatch: false,
          jsonBody: body,
        });
        const outcome = await classifyHttpReplayResponse(response, {
          nowMs: ctx.nowMs(),
        });
        if (outcome.kind !== 'succeeded') {
          return outcome;
        }
        const created = extractNoteSnapshot(outcome.data, outcome.etag);
        if (!created.id) {
          return {
            kind: 'permanent_failed',
            code: NOTE_QUEUE_ERROR_CODES.INVALID_NOTE_RESPONSE,
            message: 'The server did not return an id for the new Note.',
          };
        }
        const etagTrusted = !dispatchedBefore && Boolean(created.etag);
        await stagingStore.upsertLink({
          localId: localNoteId,
          serverId: created.id,
          etag: etagTrusted ? created.etag : null,
          etagTrusted,
        });
        await writeNoteThroughToCache(
          cacheStore,
          created.id,
          created.content ?? payload.content,
          created.etag,
          created.raw,
          new Date(ctx.nowMs()).toISOString(),
        );
        return outcome;
      },
    } satisfies PendingActionReplayRule<NoteCreatePayload> as PendingActionReplayRule<unknown>,

    // 2. Note content save: PUT /api/v1/notes/{id} with If-Match + 412 two-version snapshot.
    {
      action: NOTE_PENDING_ACTIONS.NOTE_SAVE,
      description:
        'Saves Note Markdown via PUT /api/v1/notes/{id} with If-Match, resolving a temporary local ID to its server ID first.',
      lateReplayPolicy:
        'Never overwrites text the device has not seen. Without a trusted ETag, and on every 412, it re-reads GET /api/v1/notes/{id}: identical text succeeds quietly; text matching baseContent retries with the fresh ETag; non-overlapping line edits silently 3-way merge via threeWayMergeLines; overlapping edits are stored in note_conflicts with both versions.',
      conflictPolicy:
        '412 divergence parks the save as a conflict with "Latest in storage" vs "Your draft": Reload latest, Save as Conflict Copy, Overwrite, or Copy unsaved text. 404 (deleted elsewhere) parks it in Sync issues with Save as new or Discard. Other Notes keep syncing.',
      execute: async (ctx: PendingReplayContext<NoteSavePayload>) => {
        const payload = ctx.record.payload;
        if (!payload || typeof payload.content !== 'string') {
          return {
            kind: 'permanent_failed',
            code: 'validation_failed',
            message: 'notes.note.save needs string content.',
          };
        }
        const target = await resolveNoteTarget(stagingStore, payload);
        if (!target.serverId) {
          return noteNotCreatedOutcome('Saving this note');
        }
        const serverId = target.serverId;
        return saveContent(ctx as PendingReplayContext<NoteSavePayload | ScratchpadSavePayload>, {
          path: `/api/v1/notes/${encodeURIComponent(serverId)}`,
          initialEtag: knownEtag(ctx.record, target.link),
          fetchLatest: () => fetchNote(ctx as PendingReplayContext<unknown>, serverId),
          onSaved: async (savedNote, savedContent, wasMerged) => {
            if (wasMerged && target.linkKey) {
              // When a 3-way merge pulled in remote lines, mark the ETag untrusted
              // so any trailing queued save re-reads and merges on top instead of
              // overwriting the merged remote lines.
              await stagingStore.upsertLink({
                localId: target.linkKey,
                serverId,
                etag: savedNote.etag,
                etagTrusted: false,
              });
            } else {
              await rememberEtag(stagingStore, target, savedNote.etag);
            }
            await writeNoteThroughToCache(
              cacheStore,
              serverId,
              savedContent,
              savedNote.etag,
              savedNote.raw,
              new Date(ctx.nowMs()).toISOString(),
            );
          },
          saveConflict: async (server) => {
            await stagingStore.saveConflict({
              pendingChangeId: ctx.record.id,
              targetKind: 'note',
              noteId: serverId,
              title: payload.title ?? server.title,
              baseEtag: ctx.record.ifMatch ?? null,
              serverEtag: server.etag,
              localContent: payload.content,
              serverContent: server.content ?? '',
              baseContent: payload.baseContent ?? null,
            });
            if (target.linkKey) {
              await stagingStore.upsertLink({
                localId: target.linkKey,
                serverId,
                etag: server.etag,
                etagTrusted: false,
              });
            }
          },
          conflictCode: NOTE_QUEUE_ERROR_CODES.CONTENT_CONFLICT,
          conflictMessage:
            'This note changed on another device. Compare both versions to choose what to keep.',
          notFoundMessage: 'This note was deleted on the server while you were offline.',
        });
      },
      onDiscardCache: async (_cache, record) => {
        await stagingStore.deleteConflictByPendingChangeId(record.id);
      },
    } satisfies PendingActionReplayRule<NoteSavePayload> as PendingActionReplayRule<unknown>,

    // 3. Note retitle: PATCH /api/v1/notes/{id} with If-Match; 412 / 409 / 404 to Sync issues.
    {
      action: NOTE_PENDING_ACTIONS.NOTE_RETITLE,
      description:
        'Renames a Note via PATCH /api/v1/notes/{id} with If-Match. When notes_auto_update_links is on the server also rewrites incoming [[links]] and reports link_updates.',
      lateReplayPolicy:
        'Without a trusted ETag, and on 412, it re-reads the Note: already carrying the new title succeeds quietly; still carrying the title the rename started from (only its text changed) retries with the fresh ETag; renamed elsewhere parks a conflict.',
      conflictPolicy:
        '412 after a rename elsewhere shows Rename anyway or Discard. 409 (another Note already has that name) shows a suggested numbered title or Discard. 404 shows Discard. Other Notes keep syncing.',
      execute: async (ctx: PendingReplayContext<NoteRetitlePayload>) => {
        const payload = ctx.record.payload;
        const title = payload?.title?.trim();
        if (!title) {
          return {
            kind: 'permanent_failed',
            code: 'validation_failed',
            message: 'notes.note.retitle needs a non-empty title.',
          };
        }
        const target = await resolveNoteTarget(stagingStore, payload);
        if (!target.serverId) {
          return noteNotCreatedOutcome('Renaming this note');
        }
        const serverId = target.serverId;
        const notFoundMessage = 'This note was deleted on the server, so it can’t be renamed.';
        const renamedElsewhere = (note: ServerNoteSnapshot): PendingReplayOutcome => ({
          kind: 'conflict',
          statusCode: 412,
          code: NOTE_QUEUE_ERROR_CODES.RETITLE_CONFLICT,
          message: `This note was renamed to “${note.title ?? 'another name'}” on another device.`,
          currentEtag: note.etag,
        });

        let lastFetchedBody: string | null = null;
        const judgeLatest = async (
          canRetry: boolean,
        ): Promise<
          { readonly done: PendingReplayOutcome } | { readonly retryWith: string | null }
        > => {
          const latest = await fetchNote(ctx as PendingReplayContext<unknown>, serverId);
          if (latest.kind === 'not_found') {
            return {
              done: notFoundOutcome(latest.statusCode, notFoundMessage),
            };
          }
          if (latest.kind === 'failed') {
            return { done: latest.outcome };
          }
          if (latest.note.content !== null) {
            lastFetchedBody = latest.note.content;
          }
          if (sameNoteTitle(latest.note.title, title)) {
            await rememberEtag(stagingStore, target, latest.note.etag);
            return {
              done: {
                kind: 'succeeded',
                statusCode: 200,
                data: latest.note.raw,
                etag: latest.note.etag,
              },
            };
          }
          // Without the title the rename started from, a changed ETag can't be told apart
          // from a rename elsewhere, so it is parked rather than overwriting that rename.
          const unchangedTitle =
            payload.forceRename === true ||
            (typeof payload.baseTitle === 'string' &&
              sameNoteTitle(latest.note.title, payload.baseTitle));
          if (canRetry && unchangedTitle) {
            return { retryWith: latest.note.etag };
          }
          return { done: renamedElsewhere(latest.note) };
        };

        let etag = payload.forceRename ? null : knownEtag(ctx.record, target.link);
        if (!etag) {
          const judged = await judgeLatest(true);
          if ('done' in judged) {
            return judged.done;
          }
          etag = judged.retryWith;
        }

        for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt += 1) {
          const usedEtag = etag;
          const response = await ctx.sendRequest(`/api/v1/notes/${encodeURIComponent(serverId)}`, {
            method: 'PATCH',
            includeIdempotencyKey: false,
            includeIfMatch: false,
            headers: etag ? { 'If-Match': etag } : undefined,
            jsonBody: { name: noteFileNameFromTitle(title) },
          });
          if (NOT_FOUND_STATUSES.has(response.status)) {
            await response.body?.cancel().catch(() => undefined);
            return notFoundOutcome(response.status, notFoundMessage);
          }
          const outcome = await classifyHttpReplayResponse(response, {
            nowMs: ctx.nowMs(),
          });
          if (outcome.kind === 'succeeded') {
            const renamed = extractNoteSnapshot(outcome.data, outcome.etag);
            await rememberEtag(stagingStore, target, renamed.etag);
            if (cacheStore) {
              const existing = await getOfflineNoteText(cacheStore, serverId).catch(() => null);
              // Only stamp the new ETag / modified_at onto `notes_offline_text` when we
              // have the exact body matching the renamed version (either returned by PATCH,
              // freshly read on 412 retry, or proven unchanged via matching `If-Match`).
              const bodyMatchesVersion =
                renamed.content !== null ||
                lastFetchedBody !== null ||
                (existing !== null && Boolean(usedEtag) && existing.etag === usedEtag);
              const contentToWrite = renamed.content ?? lastFetchedBody ?? existing?.content ?? null;
              if (contentToWrite !== null) {
                await writeNoteThroughToCache(
                  cacheStore,
                  serverId,
                  contentToWrite,
                  renamed.etag,
                  renamed.raw,
                  new Date(ctx.nowMs()).toISOString(),
                  { updateVersionFromResponse: bodyMatchesVersion },
                );
              }
            }
            return outcome;
          }
          if (outcome.kind === 'conflict' && outcome.statusCode === 409) {
            return {
              ...outcome,
              code: NOTE_QUEUE_ERROR_CODES.NAME_COLLISION,
              message: `Another note is already named “${title}”.`,
            };
          }
          if (outcome.kind !== 'conflict' || outcome.statusCode !== 412) {
            return outcome;
          }
          const judged = await judgeLatest(attempt < MAX_CONFLICT_RETRIES);
          if ('done' in judged) {
            return judged.done;
          }
          etag = judged.retryWith;
        }
        return {
          kind: 'conflict',
          statusCode: 412,
          code: NOTE_QUEUE_ERROR_CODES.RETITLE_CONFLICT,
          message: 'This note keeps changing on another device.',
        };
      },
    } satisfies PendingActionReplayRule<NoteRetitlePayload> as PendingActionReplayRule<unknown>,

    // 4. Pin / Unpin: PUT /api/v1/notes/{id}/pin; idempotent, 404 is a clean no-op.
    {
      action: NOTE_PENDING_ACTIONS.NOTE_PIN,
      description: 'Pins or unpins a Note via PUT /api/v1/notes/{id}/pin with {"pinned": bool}.',
      lateReplayPolicy:
        'Setting the same pinned state twice is harmless, so late or repeated replays need no precondition. Queued pin/unpin toggles on the same Note replay in order, so the last tap wins.',
      conflictPolicy:
        '404 or 410 (the Note was deleted elsewhere) completes quietly with nothing to pin. Other 4xx errors mark only this item failed.',
      execute: async (ctx: PendingReplayContext<NotePinPayload>) => {
        const payload = ctx.record.payload;
        if (!payload || typeof payload.pinned !== 'boolean') {
          return {
            kind: 'permanent_failed',
            code: 'validation_failed',
            message: 'notes.note.pin needs a boolean pinned value.',
          };
        }
        const target = await resolveNoteTarget(stagingStore, payload);
        if (!target.serverId) {
          return noteNotCreatedOutcome('Pinning this note');
        }
        const response = await ctx.sendRequest(
          `/api/v1/notes/${encodeURIComponent(target.serverId)}/pin`,
          {
            method: 'PUT',
            includeIdempotencyKey: false,
            includeIfMatch: false,
            jsonBody: { pinned: payload.pinned },
          },
        );
        if (NOT_FOUND_STATUSES.has(response.status)) {
          await response.body?.cancel().catch(() => undefined);
          return {
            kind: 'succeeded',
            statusCode: response.status,
            data: { alreadyDeleted: true },
          };
        }
        return classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
      },
    } satisfies PendingActionReplayRule<NotePinPayload> as PendingActionReplayRule<unknown>,

    // 5. Note delete: reconnect /drive/trash/impact check, then POST /drive/trash (204 / S3 202 job / 404).
    {
      action: NOTE_PENDING_ACTIONS.NOTE_DELETE,
      description:
        'Moves a Note to Trash via POST /api/v1/drive/trash, after re-checking POST /api/v1/drive/trash/impact on reconnect.',
      lateReplayPolicy:
        'Before deleting it asks /drive/trash/impact how many active Share Links the Note has. More than the User confirmed when deleting offline (for example a link was shared from another device meanwhile) pauses the delete for confirmation, so a live public link is never revoked silently. 204 finishes at once; S3 202 stores the job ID durably and polls GET /api/v1/jobs/{id} until it succeeds.',
      conflictPolicy:
        'A new active Share Link holds the delete in Sync issues with Delete anyway or Keep note. 404 (already deleted) completes quietly. A failed S3 job marks the item failed with Retry, which starts a fresh Trash request.',
      execute: async (ctx: PendingReplayContext<NoteDeletePayload>) => {
        const payload =
          ctx.record.payload ?? ({ confirmedActiveShareCount: 0 } as NoteDeletePayload);
        const target = await resolveNoteTarget(stagingStore, payload);
        const cleanup = async () => {
          if (target.linkKey) {
            await stagingStore.deleteLink(target.linkKey);
          }
          if (target.serverId) {
            await stagingStore.deleteConflictsForNote(target.serverId);
          }
        };
        const alreadyGone = async (statusCode: number): Promise<PendingReplayOutcome> => {
          await cleanup();
          return {
            kind: 'succeeded',
            statusCode,
            data: { alreadyDeleted: true },
          };
        };
        const persistPayload = async (next: NoteDeletePayload) => {
          await durableStore.updatePendingChange(ctx.record.id, {
            payload: next,
          });
        };

        if (!target.serverId) {
          if (payload.localNoteId && isLocalNoteId(payload.localNoteId)) {
            // Never reached the server: nothing to delete there.
            return alreadyGone(204);
          }
          return noteNotCreatedOutcome('Deleting this note');
        }
        const serverId = target.serverId;

        // A Trash job ID persisted by an earlier attempt wins over the record the engine
        // passed in: after a 401 refresh the engine re-runs this rule with the original
        // record, and re-POSTing /drive/trash would start a second job.
        const persisted = await durableStore.getPendingChangeById(ctx.record.id);
        const current = persisted
          ? ((persisted.payload as NoteDeletePayload | null) ?? payload)
          : payload;
        const knownJobId = current.trashJobId;

        const pollJob = async (jobId: string): Promise<PendingReplayOutcome> => {
          const response = await ctx.sendRequest(`/api/v1/jobs/${encodeURIComponent(jobId)}`, {
            method: 'GET',
            includeIdempotencyKey: false,
            includeIfMatch: false,
          });
          if (NOT_FOUND_STATUSES.has(response.status)) {
            // The job record is gone (pruned). Forget it and start over: the impact
            // check and Trash request answer 404 if the Note already went to Trash.
            await response.body?.cancel().catch(() => undefined);
            const { trashJobId: _gone, ...rest } = current;
            await persistPayload(rest);
            return {
              kind: 'retryable',
              code: NOTE_QUEUE_ERROR_CODES.DELETE_JOB_PENDING,
              message: 'Checking whether this note reached Trash…',
              retryAfterMs: 0,
              affectsReachability: false,
            };
          }
          const outcome = await classifyHttpReplayResponse(response, {
            nowMs: ctx.nowMs(),
          });
          if (outcome.kind !== 'succeeded') {
            return outcome;
          }
          const job = asRecord(outcome.data) ?? {};
          const status = typeof job.status === 'string' ? job.status : '';
          if (status === 'succeeded') {
            await cleanup();
            return { kind: 'succeeded', statusCode: 200, data: job };
          }
          if (status === 'failed' || status === 'cancelled') {
            // Forget the job so Retry starts a fresh Trash request.
            const { trashJobId: _done, ...rest } = current;
            await persistPayload(rest);
            return {
              kind: 'permanent_failed',
              code: NOTE_QUEUE_ERROR_CODES.DELETE_JOB_FAILED,
              message:
                (typeof job.last_error === 'string' && job.last_error.trim()) ||
                'Moving this note to Trash failed on the server.',
            };
          }
          return {
            kind: 'retryable',
            code: NOTE_QUEUE_ERROR_CODES.DELETE_JOB_PENDING,
            message: 'Moving this note to Trash…',
            retryAfterMs: NOTE_DELETE_JOB_POLL_MS,
            affectsReachability: false,
          };
        };

        if (knownJobId) {
          return pollJob(knownJobId);
        }

        const impactResponse = await ctx.sendRequest('/api/v1/drive/trash/impact', {
          method: 'POST',
          includeIdempotencyKey: false,
          includeIfMatch: false,
          jsonBody: { item_ids: [serverId] },
        });
        if (NOT_FOUND_STATUSES.has(impactResponse.status)) {
          await impactResponse.body?.cancel().catch(() => undefined);
          return alreadyGone(impactResponse.status);
        }
        const impact = await classifyHttpReplayResponse(impactResponse, {
          nowMs: ctx.nowMs(),
        });
        if (impact.kind !== 'succeeded') {
          return impact;
        }
        const activeShares = Number(asRecord(impact.data)?.active_share_count ?? 0);
        if (activeShares > (current.confirmedActiveShareCount ?? 0)) {
          await persistPayload({
            ...current,
            observedActiveShareCount: activeShares,
          });
          return {
            kind: 'waiting_user',
            code: NOTE_QUEUE_ERROR_CODES.DELETE_ACTIVE_SHARE_HOLD,
            message: `This note now has ${activeShares} active Share Link${activeShares === 1 ? '' : 's'}. Deleting it stops ${activeShares === 1 ? 'that link' : 'those links'} from working.`,
          };
        }

        const trashResponse = await ctx.sendRequest('/api/v1/drive/trash', {
          method: 'POST',
          includeIdempotencyKey: false,
          includeIfMatch: false,
          jsonBody: { item_ids: [serverId] },
        });
        if (NOT_FOUND_STATUSES.has(trashResponse.status)) {
          await trashResponse.body?.cancel().catch(() => undefined);
          return alreadyGone(trashResponse.status);
        }
        const trashed = await classifyHttpReplayResponse(trashResponse, {
          nowMs: ctx.nowMs(),
        });
        if (trashed.kind !== 'succeeded') {
          return trashed;
        }
        if (trashResponse.status === 202) {
          const jobId = asRecord(trashed.data)?.job_id;
          if (typeof jobId !== 'string' || !jobId.trim()) {
            return {
              kind: 'permanent_failed',
              code: NOTE_QUEUE_ERROR_CODES.INVALID_NOTE_RESPONSE,
              message: 'The server accepted the delete but returned no job to follow.',
            };
          }
          await persistPayload({ ...current, trashJobId: jobId });
          return pollJob(jobId);
        }
        await cleanup();
        return trashed;
      },
    } satisfies PendingActionReplayRule<NoteDeletePayload> as PendingActionReplayRule<unknown>,

    // 6. Scratchpad save: PUT /api/v1/notes/scratchpad with If-Match + 412 two-version snapshot.
    {
      action: NOTE_PENDING_ACTIONS.SCRATCHPAD_SAVE,
      description: 'Saves the Scratchpad via PUT /api/v1/notes/scratchpad with If-Match.',
      lateReplayPolicy:
        'Never overwrites Scratchpad text the device has not seen. Without an ETag, and on 412, it re-reads GET /api/v1/notes/scratchpad: identical text succeeds; text matching baseContent retries with the fresh ETag; non-overlapping line edits silently 3-way merge via threeWayMergeLines; overlapping edits are stored in note_conflicts.',
      conflictPolicy:
        '412 divergence parks the save with both versions: Reload latest, Save local copy as Note, Overwrite, or Copy unsaved text.',
      execute: async (ctx: PendingReplayContext<ScratchpadSavePayload>) => {
        const payload = ctx.record.payload;
        if (!payload || typeof payload.content !== 'string') {
          return {
            kind: 'permanent_failed',
            code: 'validation_failed',
            message: 'notes.scratchpad.save needs string content.',
          };
        }
        return saveContent(ctx as PendingReplayContext<NoteSavePayload | ScratchpadSavePayload>, {
          path: '/api/v1/notes/scratchpad',
          initialEtag: ctx.record.ifMatch?.trim() || null,
          fetchLatest: () => fetchScratchpad(ctx as PendingReplayContext<unknown>),
          onSaved: async (savedNote, savedContent, wasMerged) => {
            const rawObj = asRecord(savedNote.raw);
            const updatedAt =
              typeof rawObj?.updated_at === 'string'
                ? rawObj.updated_at
                : new Date(ctx.nowMs()).toISOString();
            if (cacheStore) {
              await cacheStore
                .setValue(SCRATCHPAD_OFFLINE_CACHE_KEY, {
                  content: savedContent,
                  etag: savedNote.etag ?? '',
                  updated_at: updatedAt,
                })
                .catch(() => undefined);
            }
            if (wasMerged) {
              notifyScratchpadMergedSave({
                pendingChangeId: ctx.record.id,
                content: savedContent,
                etag: savedNote.etag,
                updatedAt,
              });
            }
          },
          saveConflict: async (server) => {
            await stagingStore.saveConflict({
              pendingChangeId: ctx.record.id,
              targetKind: 'scratchpad',
              baseEtag: ctx.record.ifMatch ?? null,
              serverEtag: server.etag,
              localContent: payload.content,
              serverContent: server.content ?? '',
              baseContent: payload.baseContent ?? null,
            });
          },
          conflictCode: NOTE_QUEUE_ERROR_CODES.SCRATCHPAD_CONFLICT,
          conflictMessage:
            'Your Scratchpad changed on another device. Compare both versions to choose what to keep.',
          notFoundMessage: 'The Scratchpad could not be found on the server.',
        });
      },
      onDiscardCache: async (_cache, record) => {
        await stagingStore.deleteConflictByPendingChangeId(record.id);
      },
    } satisfies PendingActionReplayRule<ScratchpadSavePayload> as PendingActionReplayRule<unknown>,

    // 7. Scratchpad append: POST /api/v1/notes/scratchpad/append with required Idempotency-Key + 24h rule.
    {
      action: NOTE_PENDING_ACTIONS.SCRATCHPAD_APPEND,
      description:
        'Atomically appends UTF-8 Markdown text to the Workspace Scratchpad via POST /api/v1/notes/scratchpad/append with a required UUID Idempotency-Key.',
      lateReplayPolicy:
        'Auto-replays within 24 hours of capture/enqueue. Past 24 hours, transitions to waiting_user for explicit User confirmation instead of risking duplicate text after the server Idempotency-Key retention window expires.',
      conflictPolicy:
        'Captures >=24h old transition cleanly to waiting_user for explicit confirmation; servers lacking scratchpad_append hold as waiting_user with a capability notice; 4xx permanent failures mark failed without blocking other items.',
      execute: async (ctx: PendingReplayContext<ScratchpadAppendPayload>) => {
        const payload = ctx.record.payload;
        if (!payload || typeof payload.text !== 'string' || !payload.text.trim()) {
          return {
            kind: 'permanent_failed',
            code: 'validation_failed',
            message: 'notes.scratchpad.append needs non-empty text.',
          };
        }

        // 24-hour auto-replay ceiling: captures older than 24 hours wait for explicit
        // User confirmation so an expired server Idempotency-Key never double-appends.
        const referenceIso =
          payload.manualReconfirmedAt?.trim() || payload.capturedAt?.trim() || ctx.record.createdAt;
        const referenceMs = Date.parse(referenceIso);
        if (
          Number.isFinite(referenceMs) &&
          ctx.nowMs() - referenceMs >= SCRATCHPAD_APPEND_AUTO_REPLAY_WINDOW_MS
        ) {
          return {
            kind: 'waiting_user',
            code: NOTE_QUEUE_ERROR_CODES.SCRATCHPAD_APPEND_EXPIRED_24H,
            message:
              'This Scratchpad append has been waiting for over 24 hours. Review and confirm to append now.',
          };
        }

        if (deps.getCapabilities) {
          const capabilities = deps.getCapabilities();
          if (!hasCapability(capabilities, MOBILE_CAPABILITIES.SCRATCHPAD_APPEND)) {
            return {
              kind: 'waiting_user',
              code: NOTE_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_SCRATCHPAD_APPEND,
              message: formatCapabilityGateMessage(MOBILE_CAPABILITIES.SCRATCHPAD_APPEND),
            };
          }
        }

        const response = await ctx.sendRequest('/api/v1/notes/scratchpad/append', {
          method: 'POST',
          includeIdempotencyKey: true,
          includeIfMatch: false,
          jsonBody: { text: payload.text },
        });
        if (response.status === 404 || response.status === 405 || response.status === 501) {
          await response.body?.cancel().catch(() => undefined);
          return {
            kind: 'waiting_user',
            code: NOTE_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_SCRATCHPAD_APPEND,
            message: formatCapabilityGateMessage(MOBILE_CAPABILITIES.SCRATCHPAD_APPEND),
          };
        }
        return classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
      },
    } satisfies PendingActionReplayRule<ScratchpadAppendPayload> as PendingActionReplayRule<unknown>,
  ];

  const unregisters = rules.map((rule) => registry.register(rule));
  return () => {
    for (const unregister of unregisters) {
      unregister();
    }
  };
}

// -----------------------------------------------------------------------------
// Enqueue helpers
// -----------------------------------------------------------------------------

interface ResolvedNoteQueueTarget {
  readonly canonicalKeyId: string;
  readonly itemKey: string;
  readonly localNoteId?: string;
  readonly serverNoteId?: string;
  readonly link: PendingNoteLink | null;
}

/**
 * Every queued change to one Note shares one FIFO lane, keyed by its local ID
 * when it was created offline, so edits made before and after the create
 * replays still run in order.
 */
async function resolveCanonicalNoteQueueTarget(
  stagingStore: DurableNotesStagingStore,
  ids: NoteTargetPayload,
): Promise<ResolvedNoteQueueTarget> {
  const rawLocal = ids.localNoteId?.trim() || undefined;
  const rawServer = ids.serverNoteId?.trim() || undefined;
  if (!rawLocal && !rawServer) {
    throw new Error('Note operation needs a localNoteId or serverNoteId.');
  }
  let link = rawLocal ? await stagingStore.getLink(rawLocal) : null;
  if (!link && rawServer) {
    link = await stagingStore.getLinkByServerId(rawServer);
  }
  const localNoteId =
    rawLocal ?? (link && link.localId !== link.serverId ? link.localId : undefined);
  const serverNoteId = rawServer ?? link?.serverId ?? undefined;
  const canonicalKeyId = localNoteId ?? serverNoteId!;
  return {
    canonicalKeyId,
    itemKey: `note:${canonicalKeyId}`,
    ...(localNoteId ? { localNoteId } : {}),
    ...(serverNoteId ? { serverNoteId } : {}),
    link,
  };
}

interface QueuedLaneContext {
  /** An earlier queued change on this lane will move the server ETag before this one runs. */
  readonly etagWillChange: boolean;
  /** Content the server will hold once earlier queued creates/saves land. */
  readonly lastQueuedContent: string | undefined;
  /** Title the Note will carry once earlier queued renames land. */
  readonly lastQueuedTitle: string | undefined;
}

/**
 * Looks at changes already queued for the same Note (or the Scratchpad). A loaded
 * ETag goes stale once an earlier ETag-changing change lands, so a chained change
 * instead proves "nobody else edited it" with the text/title the device itself queued.
 * Pin/Unpin never changes the ETag, so a loaded ETag stays valid behind it.
 */
async function queuedLaneContext(
  engine: PendingChangesEngine,
  itemKey: string,
): Promise<QueuedLaneContext> {
  const snapshot = await engine.refreshSnapshot();
  let etagWillChange = false;
  let lastQueuedContent: string | undefined;
  let lastQueuedTitle: string | undefined;
  for (const row of snapshot.items) {
    if (row.itemKey !== itemKey) {
      continue;
    }
    if (row.action !== NOTE_PENDING_ACTIONS.NOTE_PIN) {
      etagWillChange = true;
    }
    const payload = row.payload as {
      content?: unknown;
      title?: unknown;
    } | null;
    if (
      (row.action === NOTE_PENDING_ACTIONS.NOTE_CREATE ||
        row.action === NOTE_PENDING_ACTIONS.NOTE_SAVE ||
        row.action === NOTE_PENDING_ACTIONS.SCRATCHPAD_SAVE) &&
      typeof payload?.content === 'string'
    ) {
      lastQueuedContent = payload.content;
    }
    if (row.action === NOTE_PENDING_ACTIONS.NOTE_RETITLE && typeof payload?.title === 'string') {
      lastQueuedTitle = payload.title;
    }
  }
  return { etagWillChange, lastQueuedContent, lastQueuedTitle };
}

type CommitHook = (record: PendingChangeRecord) => void | Promise<void>;

export interface EnqueueNoteCreateInput {
  /** Optional explicit durable row ID (used by idempotent Share hand-off ingestion). */
  readonly id?: string;
  /** Optional explicit local ID (defaults to a fresh `local_note_<uuid>`). */
  readonly localNoteId?: string;
  /** Optional explicit Idempotency-Key (defaults to a fresh UUID). */
  readonly idempotencyKey?: string;
  readonly title?: string;
  readonly content: string;
  readonly parentId?: string;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: CommitHook;
}

export interface EnqueueNoteCreateResult {
  readonly localNoteId: string;
  readonly record: PendingChangeRecord;
}

export async function enqueueNoteCreate(
  engine: PendingChangesEngine,
  stagingStore: DurableNotesStagingStore,
  input: EnqueueNoteCreateInput,
): Promise<EnqueueNoteCreateResult> {
  if (typeof input.content !== 'string') {
    throw new Error('enqueueNoteCreate needs string content.');
  }
  const localNoteId = input.localNoteId?.trim() || newLocalNoteId();
  if (!isLocalNoteId(localNoteId)) {
    throw new Error(`Local Note IDs must start with ${LOCAL_NOTE_ID_PREFIX}.`);
  }
  await stagingStore.upsertLink({ localId: localNoteId });
  const record = await engine.enqueue<NoteCreatePayload>({
    ...(input.id?.trim() ? { id: input.id.trim() } : {}),
    ...(input.idempotencyKey?.trim() ? { idempotencyKey: input.idempotencyKey.trim() } : {}),
    itemKey: `note:${localNoteId}`,
    entityType: 'note',
    entityId: localNoteId,
    action: NOTE_PENDING_ACTIONS.NOTE_CREATE,
    payload: {
      localNoteId,
      content: input.content,
      ...(input.title?.trim() ? { title: input.title.trim() } : {}),
      ...(input.parentId?.trim() ? { parentId: input.parentId.trim() } : {}),
    },
    displayLabel: input.displayLabel ?? `Create “${input.title?.trim() || 'Untitled Note'}”`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
  return { localNoteId, record };
}

export interface EnqueueNoteSaveInput extends NoteTargetPayload {
  /** ETag of the version the editor loaded (ignored while earlier changes to this Note are queued). */
  readonly ifMatch?: string | null;
  readonly content: string;
  readonly baseContent?: string | null;
  readonly title?: string | null;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: CommitHook;
}

export async function enqueueNoteSave(
  engine: PendingChangesEngine,
  stagingStore: DurableNotesStagingStore,
  input: EnqueueNoteSaveInput,
): Promise<PendingChangeRecord> {
  if (typeof input.content !== 'string') {
    throw new Error('enqueueNoteSave needs string content.');
  }
  if (!input.ifMatch?.trim() && typeof input.baseContent !== 'string') {
    throw new Error(
      'enqueueNoteSave needs ifMatch or baseContent so a concurrent edit is never silently overwritten (ADR-0036).',
    );
  }
  const target = await resolveCanonicalNoteQueueTarget(stagingStore, input);
  // Chained saves rely on the ETag the device itself wrote, plus the text its
  // earlier queued change leaves on the server as the base.
  const lane = await queuedLaneContext(engine, target.itemKey);
  const baseContent =
    lane.etagWillChange && lane.lastQueuedContent !== undefined
      ? lane.lastQueuedContent
      : input.baseContent;
  return engine.enqueue<NoteSavePayload>({
    itemKey: target.itemKey,
    entityType: 'note',
    entityId: target.canonicalKeyId,
    action: NOTE_PENDING_ACTIONS.NOTE_SAVE,
    ifMatch: lane.etagWillChange ? null : (input.ifMatch ?? null),
    payload: {
      ...(target.localNoteId ? { localNoteId: target.localNoteId } : {}),
      ...(target.serverNoteId ? { serverNoteId: target.serverNoteId } : {}),
      content: input.content,
      ...(baseContent !== undefined ? { baseContent } : {}),
      ...(input.title?.trim() ? { title: input.title.trim() } : {}),
    },
    displayLabel: input.displayLabel ?? `Edit “${input.title?.trim() || 'Untitled Note'}”`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueNoteRetitleInput extends NoteTargetPayload {
  readonly ifMatch?: string | null;
  readonly title: string;
  readonly baseTitle?: string | null;
  readonly updatesIncomingLinks?: boolean;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: CommitHook;
}

export async function enqueueNoteRetitle(
  engine: PendingChangesEngine,
  stagingStore: DurableNotesStagingStore,
  input: EnqueueNoteRetitleInput,
): Promise<PendingChangeRecord> {
  const title = input.title.trim();
  if (!title) {
    throw new Error('enqueueNoteRetitle needs a non-empty title.');
  }
  const target = await resolveCanonicalNoteQueueTarget(stagingStore, input);
  const lane = await queuedLaneContext(engine, target.itemKey);
  const baseTitle = lane.lastQueuedTitle ?? input.baseTitle;
  return engine.enqueue<NoteRetitlePayload>({
    itemKey: target.itemKey,
    entityType: 'note',
    entityId: target.canonicalKeyId,
    action: NOTE_PENDING_ACTIONS.NOTE_RETITLE,
    ifMatch: lane.etagWillChange ? null : (input.ifMatch ?? null),
    payload: {
      ...(target.localNoteId ? { localNoteId: target.localNoteId } : {}),
      ...(target.serverNoteId ? { serverNoteId: target.serverNoteId } : {}),
      title,
      ...(baseTitle !== undefined ? { baseTitle } : {}),
      ...(input.updatesIncomingLinks ? { updatesIncomingLinks: true } : {}),
    },
    displayLabel:
      input.displayLabel ??
      `Rename to “${title}”${input.updatesIncomingLinks ? ' · links update too' : ''}`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueNotePinInput extends NoteTargetPayload {
  readonly pinned: boolean;
  readonly title?: string | null;
  readonly onAfterDurableCommit?: CommitHook;
}

export async function enqueueNotePin(
  engine: PendingChangesEngine,
  stagingStore: DurableNotesStagingStore,
  input: EnqueueNotePinInput,
): Promise<PendingChangeRecord> {
  const target = await resolveCanonicalNoteQueueTarget(stagingStore, input);
  const name = input.title?.trim() || 'note';
  return engine.enqueue<NotePinPayload>({
    itemKey: target.itemKey,
    entityType: 'note',
    entityId: target.canonicalKeyId,
    action: NOTE_PENDING_ACTIONS.NOTE_PIN,
    payload: {
      ...(target.localNoteId ? { localNoteId: target.localNoteId } : {}),
      ...(target.serverNoteId ? { serverNoteId: target.serverNoteId } : {}),
      pinned: input.pinned,
    },
    displayLabel: `${input.pinned ? 'Pin' : 'Unpin'} “${name}”`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueNoteDeleteInput extends NoteTargetPayload {
  readonly title?: string | null;
  /**
   * Active Share Links this device has cached for the Note (from the last
   * online Share list). Above zero, the caller must have shown the
   * "public link stops working" warning and pass `confirmRevokeShares: true`.
   */
  readonly knownActiveShareCount?: number;
  readonly confirmRevokeShares?: boolean;
  readonly onAfterDurableCommit?: CommitHook;
}

/** `true` when deleting needs the cached Share Link warning first. */
export function noteDeleteNeedsShareWarning(
  knownActiveShareCount: number | null | undefined,
): boolean {
  return (knownActiveShareCount ?? 0) > 0;
}

/**
 * Queues a Note delete. A Note created offline whose create never left the
 * device is removed locally instead (its queued create and edits are
 * discarded) and `null` is returned.
 */
export async function enqueueNoteDelete(
  engine: PendingChangesEngine,
  stagingStore: DurableNotesStagingStore,
  input: EnqueueNoteDeleteInput,
): Promise<PendingChangeRecord | null> {
  const known = Math.max(0, Math.floor(input.knownActiveShareCount ?? 0));
  if (noteDeleteNeedsShareWarning(known) && input.confirmRevokeShares !== true) {
    throw new NoteDeleteShareWarningRequiredError(known);
  }
  const target = await resolveCanonicalNoteQueueTarget(stagingStore, input);
  const link = target.link;
  if (link && !link.serverId && !link.createDispatched && target.localNoteId) {
    const snapshot = await engine.refreshSnapshot();
    const laneItems = snapshot.items.filter((row) => row.itemKey === target.itemKey);
    if (!laneItems.some((row) => row.status === 'in_flight')) {
      for (const item of laneItems) {
        await stagingStore.deleteConflictByPendingChangeId(item.id);
        await engine.discardItem(item.id);
      }
      const after = await stagingStore.getLink(target.localNoteId);
      if (!after || (!after.serverId && !after.createDispatched)) {
        await stagingStore.deleteLink(target.localNoteId);
        return null;
      }
    }
  }
  const fresh = target.localNoteId ? await stagingStore.getLink(target.localNoteId) : link;
  const serverNoteId = target.serverNoteId ?? fresh?.serverId ?? undefined;
  return engine.enqueue<NoteDeletePayload>({
    itemKey: target.itemKey,
    entityType: 'note',
    entityId: target.canonicalKeyId,
    action: NOTE_PENDING_ACTIONS.NOTE_DELETE,
    payload: {
      ...(target.localNoteId ? { localNoteId: target.localNoteId } : {}),
      ...(serverNoteId ? { serverNoteId } : {}),
      ...(input.title?.trim() ? { title: input.title.trim() } : {}),
      confirmedActiveShareCount: known,
    },
    displayLabel: `Delete “${input.title?.trim() || 'Untitled Note'}”`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueScratchpadSaveInput {
  readonly ifMatch?: string | null;
  readonly content: string;
  readonly baseContent?: string | null;
  readonly onAfterDurableCommit?: CommitHook;
}

export async function enqueueScratchpadSave(
  engine: PendingChangesEngine,
  input: EnqueueScratchpadSaveInput,
): Promise<PendingChangeRecord> {
  if (typeof input.content !== 'string') {
    throw new Error('enqueueScratchpadSave needs string content.');
  }
  if (!input.ifMatch?.trim() && typeof input.baseContent !== 'string') {
    throw new Error(
      'enqueueScratchpadSave needs ifMatch or baseContent so a concurrent edit is never silently overwritten (ADR-0036).',
    );
  }
  const lane = await queuedLaneContext(engine, SCRATCHPAD_ITEM_KEY);
  const baseContent =
    lane.etagWillChange && lane.lastQueuedContent !== undefined
      ? lane.lastQueuedContent
      : input.baseContent;
  return engine.enqueue<ScratchpadSavePayload>({
    itemKey: SCRATCHPAD_ITEM_KEY,
    entityType: 'scratchpad',
    entityId: 'me',
    action: NOTE_PENDING_ACTIONS.SCRATCHPAD_SAVE,
    ifMatch: lane.etagWillChange ? null : (input.ifMatch ?? null),
    payload: {
      content: input.content,
      ...(baseContent !== undefined ? { baseContent } : {}),
    },
    displayLabel: 'Edit Scratchpad',
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueScratchpadAppendInput {
  /** Optional explicit durable row ID (used by idempotent Share hand-off ingestion). */
  readonly id?: string;
  readonly text: string;
  /** Optional explicit UUID Idempotency-Key (preserved from Share Extension capture). */
  readonly idempotencyKey?: string;
  /** Original capture timestamp (ISO-8601) used for the 24-hour confirmation rule. */
  readonly capturedAt?: string;
  readonly captureId?: string;
  readonly displayLabel?: string | null;
  readonly onAfterDurableCommit?: CommitHook;
}

export async function enqueueScratchpadAppend(
  engine: PendingChangesEngine,
  input: EnqueueScratchpadAppendInput,
): Promise<PendingChangeRecord> {
  if (typeof input.text !== 'string' || !input.text.trim()) {
    throw new Error('enqueueScratchpadAppend needs non-empty text.');
  }
  return engine.enqueue<ScratchpadAppendPayload>({
    ...(input.id?.trim() ? { id: input.id.trim() } : {}),
    ...(input.idempotencyKey?.trim() ? { idempotencyKey: input.idempotencyKey.trim() } : {}),
    itemKey: SCRATCHPAD_ITEM_KEY,
    entityType: 'scratchpad',
    entityId: 'me',
    action: NOTE_PENDING_ACTIONS.SCRATCHPAD_APPEND,
    payload: {
      text: input.text,
      ...(input.capturedAt?.trim() ? { capturedAt: input.capturedAt.trim() } : {}),
      ...(input.captureId?.trim() ? { captureId: input.captureId.trim() } : {}),
    },
    displayLabel: input.displayLabel ?? 'Append to Scratchpad',
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

// -----------------------------------------------------------------------------
// Sync issues resolutions
// -----------------------------------------------------------------------------

async function requirePendingItem(
  engine: PendingChangesEngine,
  pendingChangeId: string,
  actions: readonly string[],
): Promise<PendingChangeRecord> {
  let existing = engine.getSnapshot().items.find((row) => row.id === pendingChangeId);
  if (!existing) {
    existing = (await engine.refreshSnapshot()).items.find((row) => row.id === pendingChangeId);
  }
  if (!existing) {
    throw new Error(`Pending change "${pendingChangeId}" not found.`);
  }
  if (!actions.includes(existing.action)) {
    throw new Error(
      `Pending change "${pendingChangeId}" has action "${existing.action}", expected ${actions.join(' or ')}.`,
    );
  }
  return existing;
}

async function requireConflict(
  stagingStore: DurableNotesStagingStore,
  pendingChangeId: string,
): Promise<NoteConflictSnapshot> {
  const snapshot = await stagingStore.getConflictByPendingChangeId(pendingChangeId);
  if (!snapshot) {
    throw new Error(`No saved Note conflict for pending change "${pendingChangeId}".`);
  }
  return snapshot;
}

export function isNoteSyncIssueNotFound(record: PendingChangeRecord): boolean {
  return (
    record.status === 'failed' &&
    (record.entityType === 'note' || record.entityType === 'scratchpad') &&
    ['not_found', 'http_404', 'http_410'].includes(record.lastErrorCode?.trim().toLowerCase() ?? '')
  );
}

export interface ReloadLatestNoteResult {
  readonly snapshot: NoteConflictSnapshot;
}

/** **Reload latest**: drops the queued draft and its snapshot; callers refetch the Note. */
export async function resolveNoteConflictReloadLatest(
  engine: PendingChangesEngine,
  stagingStore: DurableNotesStagingStore,
  pendingChangeId: string,
): Promise<ReloadLatestNoteResult> {
  const snapshot = await requireConflict(stagingStore, pendingChangeId);
  await engine.discardItem(pendingChangeId);
  await stagingStore.deleteConflictByPendingChangeId(pendingChangeId);
  return { snapshot };
}

/**
 * **Overwrite**: retries the save anchored to the server version the User
 * reviewed, so an unseen third edit raises a fresh conflict instead of being lost.
 */
export async function resolveNoteConflictOverwrite(
  engine: PendingChangesEngine,
  stagingStore: DurableNotesStagingStore,
  pendingChangeId: string,
): Promise<PendingChangeRecord | null> {
  const snapshot = await requireConflict(stagingStore, pendingChangeId);
  const existing = await requirePendingItem(engine, pendingChangeId, [
    NOTE_PENDING_ACTIONS.NOTE_SAVE,
    NOTE_PENDING_ACTIONS.SCRATCHPAD_SAVE,
  ]);
  const serverEtag = snapshot.serverEtag?.trim();
  if (!serverEtag) {
    throw new Error('Overwrite needs the ETag of the server version you reviewed.');
  }
  await stagingStore.deleteConflictByPendingChangeId(pendingChangeId);
  return engine.retryItem(pendingChangeId, {
    ifMatch: serverEtag,
    payload: {
      ...(existing.payload as Record<string, unknown>),
      content: snapshot.localContent,
      baseContent: snapshot.serverContent,
      forceOverwrite: true,
    },
  });
}

export interface SaveConflictCopyResult {
  readonly localNoteId: string;
  readonly record: PendingChangeRecord;
}

/**
 * **Save as Conflict Copy** (Notes) / **Save local copy as Note** (Scratchpad):
 * queues a new Note holding the unsaved draft first, then drops the conflicted save.
 */
export async function resolveNoteConflictSaveAsCopy(
  engine: PendingChangesEngine,
  stagingStore: DurableNotesStagingStore,
  pendingChangeId: string,
  options: { readonly parentId?: string } = {},
): Promise<SaveConflictCopyResult> {
  const snapshot = await requireConflict(stagingStore, pendingChangeId);
  const title =
    snapshot.targetKind === 'scratchpad'
      ? titleFromFirstLine(snapshot.localContent)
      : conflictCopyTitle(snapshot.title);
  const created = await enqueueNoteCreate(engine, stagingStore, {
    title,
    content: snapshot.localContent,
    ...(options.parentId ? { parentId: options.parentId } : {}),
  });
  await engine.discardItem(pendingChangeId);
  await stagingStore.deleteConflictByPendingChangeId(pendingChangeId);
  return created;
}

/** **Copy unsaved text**: returns the draft (and copies it) without resolving anything. */
export async function copyNoteConflictText(
  stagingStore: DurableNotesStagingStore,
  pendingChangeId: string,
  copyToClipboard?: (text: string) => void | Promise<void>,
): Promise<string> {
  const snapshot = await requireConflict(stagingStore, pendingChangeId);
  await copyToClipboard?.(snapshot.localContent);
  return snapshot.localContent;
}

/** `404` Note save → **Save as new**: queues a new Note with the draft, then drops the failed save. */
export async function resolveNoteSyncIssueSaveAsNew(
  engine: PendingChangesEngine,
  stagingStore: DurableNotesStagingStore,
  pendingChangeId: string,
  options: { readonly parentId?: string } = {},
): Promise<SaveConflictCopyResult> {
  const existing = await requirePendingItem(engine, pendingChangeId, [
    NOTE_PENDING_ACTIONS.NOTE_SAVE,
  ]);
  const payload = existing.payload as NoteSavePayload;
  const created = await enqueueNoteCreate(engine, stagingStore, {
    title: payload.title ?? undefined,
    content: payload.content,
    ...(options.parentId ? { parentId: options.parentId } : {}),
  });
  await stagingStore.deleteConflictByPendingChangeId(pendingChangeId);
  await engine.discardItem(pendingChangeId);
  return created;
}

/** Discards any stuck Note/Scratchpad item and its conflict snapshot. */
export async function resolveNoteSyncIssueDiscard(
  engine: PendingChangesEngine,
  stagingStore: DurableNotesStagingStore,
  pendingChangeId: string,
): Promise<boolean> {
  await stagingStore.deleteConflictByPendingChangeId(pendingChangeId);
  return engine.discardItem(pendingChangeId);
}

/** `412` rename conflict → **Rename anyway** with a fresh ETag. */
export async function resolveNoteRetitleRenameAnyway(
  engine: PendingChangesEngine,
  pendingChangeId: string,
): Promise<PendingChangeRecord | null> {
  const existing = await requirePendingItem(engine, pendingChangeId, [
    NOTE_PENDING_ACTIONS.NOTE_RETITLE,
  ]);
  return engine.retryItem(pendingChangeId, {
    ifMatch: null,
    payload: {
      ...(existing.payload as Record<string, unknown>),
      forceRename: true,
    },
  });
}

/** `409` name collision → retry with another title (e.g. `suggestAlternateNoteTitle`). */
export async function resolveNoteRetitleWithTitle(
  engine: PendingChangesEngine,
  pendingChangeId: string,
  title: string,
): Promise<PendingChangeRecord | null> {
  const clean = title.trim();
  if (!clean) {
    throw new Error('A new title is required.');
  }
  const existing = await requirePendingItem(engine, pendingChangeId, [
    NOTE_PENDING_ACTIONS.NOTE_RETITLE,
  ]);
  return engine.retryItem(pendingChangeId, {
    payload: { ...(existing.payload as Record<string, unknown>), title: clean },
  });
}

/** Active-share hold → **Delete anyway**: accepts revoking the Share Links found on reconnect. */
export async function confirmNoteDeleteRevokesShares(
  engine: PendingChangesEngine,
  pendingChangeId: string,
): Promise<PendingChangeRecord | null> {
  const existing = await requirePendingItem(engine, pendingChangeId, [
    NOTE_PENDING_ACTIONS.NOTE_DELETE,
  ]);
  const payload = existing.payload as NoteDeletePayload;
  return engine.retryItem(pendingChangeId, {
    payload: {
      ...payload,
      confirmedActiveShareCount: Math.max(
        payload.confirmedActiveShareCount ?? 0,
        payload.observedActiveShareCount ?? 0,
      ),
    },
  });
}

export function isHeldNoteDeleteShareItem(record: PendingChangeRecord): boolean {
  return (
    record.status === 'waiting_user' &&
    record.action === NOTE_PENDING_ACTIONS.NOTE_DELETE &&
    record.lastErrorCode === NOTE_QUEUE_ERROR_CODES.DELETE_ACTIVE_SHARE_HOLD
  );
}

/**
 * Explicitly confirms replaying a queued Scratchpad append that aged past the
 * 24-hour auto-replay window (#1241).
 */
export async function confirmExpiredScratchpadAppend(
  engine: PendingChangesEngine,
  pendingChangeId: string,
  nowIso: string = new Date().toISOString(),
): Promise<PendingChangeRecord | null> {
  const existing = await requirePendingItem(engine, pendingChangeId, [
    NOTE_PENDING_ACTIONS.SCRATCHPAD_APPEND,
  ]);
  const payload = existing.payload as ScratchpadAppendPayload;
  return engine.retryItem(pendingChangeId, {
    payload: {
      ...payload,
      manualReconfirmedAt: nowIso,
    } satisfies ScratchpadAppendPayload,
  });
}

export function isHeldScratchpadAppend24hItem(record: PendingChangeRecord): boolean {
  return (
    record.status === 'waiting_user' &&
    record.action === NOTE_PENDING_ACTIONS.SCRATCHPAD_APPEND &&
    record.lastErrorCode === NOTE_QUEUE_ERROR_CODES.SCRATCHPAD_APPEND_EXPIRED_24H
  );
}
