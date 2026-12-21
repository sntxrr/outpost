import type { OutpostApiClient } from '@outpost/api-client';
import type { QueryClient } from '@tanstack/react-query';

import {
  enqueueNoteDelete,
  enqueueNotePin,
  isLocalNoteId,
  enqueueNoteSave,
  type PendingChangesEngine,
  type PendingChangesSnapshot,
} from '@/queue';
import {
  evictOfflineNotes,
  getOfflineNoteText,
  setOfflineNotePinned,
  upsertNotesOfflineText,
  type CacheStore,
  type DurableNotesStagingStore,
  type NoteOfflineRecord,
} from '@/storage';

import {
  NEEDS_CONNECTION_LABEL,
  NOTES_QUERY_KEYS,
  NotesRequestError,
  applyInlineNoteTags,
  isLikelyNotesNetworkError,
  notesProblemMessage,
  type NoteFolder,
  type NoteListItem,
  type NoteTrashItem,
} from './notes-queries';

/** Thrown when an online-only Notes action (folders, Move, Recently deleted) runs offline. */
export class NotesNeedsConnectionError extends Error {
  constructor() {
    super(NEEDS_CONNECTION_LABEL);
    this.name = 'NotesNeedsConnectionError';
  }
}

export interface NotesMutationContext {
  readonly apiClient: OutpostApiClient | null;
  readonly isOffline: boolean;
  readonly queueEngine: PendingChangesEngine | null;
  readonly stagingStore: DurableNotesStagingStore | null;
  readonly cacheStore: CacheStore | null;
  readonly queryClient: QueryClient;
}

function canQueue(ctx: NotesMutationContext): boolean {
  return ctx.queueEngine !== null && ctx.stagingStore !== null;
}

function assertOnline(ctx: NotesMutationContext): OutpostApiClient {
  if (ctx.isOffline || !ctx.apiClient) {
    throw new NotesNeedsConnectionError();
  }
  return ctx.apiClient;
}

export function invalidateNotesQueries(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: NOTES_QUERY_KEYS.root });
}

function check(
  result: { readonly response: Response; readonly error?: unknown },
  fallback: string,
): void {
  if (!result.response.ok) {
    throw new NotesRequestError(result.response.status, notesProblemMessage(result.error, fallback));
  }
}

/**
 * Runs `online` when connected and falls back to `queue` when offline or when the
 * request fails for lack of a connection (and the queue is available).
 */
/** A Note made on this device (`local_note_…`) is addressed by its local ID until its create lands. */
function noteTarget(id: string): { readonly localNoteId: string } | { readonly serverNoteId: string } {
  return isLocalNoteId(id) ? { localNoteId: id } : { serverNoteId: id };
}

async function onlineOrQueued<T>(
  ctx: NotesMutationContext,
  online: (apiClient: OutpostApiClient) => Promise<T>,
  queue: () => Promise<T>,
  options: { readonly queueOnly?: boolean } = {},
): Promise<T> {
  if (ctx.isOffline || !ctx.apiClient || options.queueOnly) {
    if (!canQueue(ctx)) {
      throw new NotesNeedsConnectionError();
    }
    return queue();
  }
  try {
    return await online(ctx.apiClient);
  } catch (error) {
    if (isLikelyNotesNetworkError(error) && canQueue(ctx)) {
      return queue();
    }
    throw error;
  }
}

// -----------------------------------------------------------------------------
// Pin / Unpin (queues offline)
// -----------------------------------------------------------------------------

export interface NotesPinOutcome {
  readonly queued: boolean;
}

export async function setNotesPinned(
  ctx: NotesMutationContext,
  notes: readonly NoteListItem[],
  pinned: boolean,
): Promise<NotesPinOutcome> {
  const targets = notes.filter((note) => note.pinned !== pinned);
  if (targets.length === 0) {
    return { queued: false };
  }
  const outcome = await onlineOrQueued<NotesPinOutcome>(
    ctx,
    async (apiClient) => {
      await Promise.all(
        targets.map(async (note) =>
          check(
            await apiClient.PUT('/api/v1/notes/{id}/pin', {
              params: { path: { id: note.id } },
              body: { pinned },
            }),
            pinned ? 'Could not pin the note.' : 'Could not unpin the note.',
          ),
        ),
      );
      return { queued: false };
    },
    async () => {
      for (const note of targets) {
        await enqueueNotePin(ctx.queueEngine!, ctx.stagingStore!, {
          ...noteTarget(note.id),
          pinned,
          title: note.title,
        });
      }
      return { queued: true };
    },
    // The server has no `local_note_…` IDs: those go through the queue, after their create.
    { queueOnly: targets.some((note) => isLocalNoteId(note.id)) },
  );
  if (ctx.cacheStore) {
    await setOfflineNotePinned(
      ctx.cacheStore,
      targets.map((note) => note.id),
      pinned,
    ).catch(() => undefined);
  }
  invalidateNotesQueries(ctx.queryClient);
  return outcome;
}

// -----------------------------------------------------------------------------
// Delete with Undo (queues offline)
// -----------------------------------------------------------------------------

export type NotesTrashOutcome =
  /** Moved to Trash now; Undo restores them. */
  | { readonly kind: 'trashed'; readonly notes: readonly NoteListItem[] }
  /** The server queued an S3 storage job; there is no Undo. */
  | { readonly kind: 'job'; readonly notes: readonly NoteListItem[] }
  /** Queued offline; Undo discards the queued deletes. */
  | {
      readonly kind: 'queued';
      readonly notes: readonly NoteListItem[];
      /** Queued delete per note (the queue record ID and the note it deletes). */
      readonly queued: readonly { readonly recordId: string; readonly noteId: string }[];
      readonly offlineRecords: readonly NoteOfflineRecord[];
    };

export interface TrashNotesOptions {
  /** The User confirmed the Share Link warning (or there was none to confirm). */
  readonly confirmedShares: boolean;
  /**
   * Cached active Share Link count per note (`null` when unknown). A queued
   * delete is stamped with its own note's count only, so replay still holds
   * when that note has more Share Links than the User confirmed.
   */
  readonly cachedActiveShareCounts: ReadonlyMap<string, number | null>;
}

export async function trashNotes(
  ctx: NotesMutationContext,
  notes: readonly NoteListItem[],
  options: TrashNotesOptions,
): Promise<NotesTrashOutcome> {
  const ids = notes.map((note) => note.id);
  const outcome = await onlineOrQueued<NotesTrashOutcome>(
    ctx,
    async (apiClient) => {
      const result = await apiClient.POST('/api/v1/drive/trash', { body: { item_ids: ids } });
      check(result, 'Could not delete the notes.');
      return result.response.status === 202 ? { kind: 'job', notes } : { kind: 'trashed', notes };
    },
    async () => {
      const offlineRecords: NoteOfflineRecord[] = [];
      if (ctx.cacheStore) {
        for (const id of ids) {
          const record = await getOfflineNoteText(ctx.cacheStore, id).catch(() => null);
          if (record) {
            offlineRecords.push(record);
          }
        }
      }
      const queued: { recordId: string; noteId: string }[] = [];
      for (const note of notes) {
        const known = options.confirmedShares ? (options.cachedActiveShareCounts.get(note.id) ?? 0) : 0;
        const record = await enqueueNoteDelete(ctx.queueEngine!, ctx.stagingStore!, {
          ...noteTarget(note.id),
          title: note.title,
          knownActiveShareCount: known,
          confirmRevokeShares: known > 0,
        });
        if (record) {
          queued.push({ recordId: record.id, noteId: note.id });
        }
      }
      return { kind: 'queued', notes, queued, offlineRecords };
    },
    // A Note still only on this device is discarded with its queued create, never sent.
    { queueOnly: notes.some((note) => isLocalNoteId(note.id)) },
  );
  if (ctx.cacheStore) {
    await evictOfflineNotes(ctx.cacheStore, ids).catch(() => 0);
  }
  invalidateNotesQueries(ctx.queryClient);
  return outcome;
}

/** Undo for a Delete: restores trashed notes, or discards queued deletes still waiting. */
export async function undoTrashNotes(
  ctx: NotesMutationContext,
  outcome: NotesTrashOutcome,
): Promise<void> {
  if (outcome.kind === 'job') {
    return;
  }
  if (outcome.kind === 'queued') {
    const engine = ctx.queueEngine;
    // Notes whose delete never reached the server: their device copy comes back.
    const undone = new Set<string>();
    if (engine) {
      const mine = new Set(outcome.queued.map((entry) => entry.recordId));
      // A delete being sent right now can't be pulled back: wait for it to land
      // (or fail) so Undo restores it from Trash rather than racing it.
      const snapshot = await waitForSettledRecords(engine, mine);
      const waiting = new Set(snapshot.items.filter((item) => mine.has(item.id)).map((item) => item.id));
      const sent: string[] = [];
      for (const entry of outcome.queued) {
        if (waiting.has(entry.recordId)) {
          await engine.discardItem(entry.recordId);
          undone.add(entry.noteId);
        } else {
          sent.push(entry.noteId);
        }
      }
      if (sent.length > 0) {
        if (!ctx.apiClient || ctx.isOffline) {
          invalidateNotesQueries(ctx.queryClient);
          throw new NotesNeedsConnectionError();
        }
        // These deletes already reached the server: restore them from Trash.
        await restoreNoteIds(ctx.apiClient, sent);
        for (const id of sent) {
          undone.add(id);
        }
      }
    }
    const records = outcome.offlineRecords.filter((record) => undone.has(record.noteId));
    if (ctx.cacheStore && records.length > 0) {
      await upsertNotesOfflineText(ctx.cacheStore, records).catch(() => undefined);
    }
    invalidateNotesQueries(ctx.queryClient);
    return;
  }
  const apiClient = assertOnline(ctx);
  await restoreNoteIds(
    apiClient,
    outcome.notes.map((note) => note.id),
  );
  invalidateNotesQueries(ctx.queryClient);
}

/** Resolves once none of `recordIds` is being sent, with the snapshot at that moment. */
async function waitForSettledRecords(
  engine: PendingChangesEngine,
  recordIds: ReadonlySet<string>,
): Promise<PendingChangesSnapshot> {
  const settled = (snapshot: PendingChangesSnapshot) =>
    !snapshot.items.some((item) => recordIds.has(item.id) && item.status === 'in_flight');
  const first = await engine.refreshSnapshot();
  if (settled(first)) {
    return first;
  }
  return new Promise<PendingChangesSnapshot>((resolve) => {
    const unsubscribe = engine.subscribe((snapshot) => {
      if (settled(snapshot)) {
        unsubscribe();
        resolve(snapshot);
      }
    });
  });
}

async function restoreNoteIds(apiClient: OutpostApiClient, ids: readonly string[]): Promise<void> {
  for (const id of ids) {
    const result = await apiClient.POST('/api/v1/drive/trash/{id}/restore', {
      params: { path: { id } },
    });
    if (result.response.status === 404) {
      continue;
    }
    check(result, 'Could not restore the note.');
  }
}

// -----------------------------------------------------------------------------
// Move (online only)
// -----------------------------------------------------------------------------

export async function moveNotes(
  ctx: NotesMutationContext,
  notes: readonly NoteListItem[],
  destination: NoteFolder,
): Promise<void> {
  const apiClient = assertOnline(ctx);
  const targets = notes.filter((note) => note.parentId !== destination.id);
  if (targets.length === 0) {
    return;
  }
  const result = await apiClient.POST('/api/v1/drive/items/transfer', {
    body: {
      operation: 'move',
      destination_id: destination.id,
      item_ids: targets.map((note) => note.id),
    },
  });
  check(result, `Could not move the notes to ${destination.name}.`);
  invalidateNotesQueries(ctx.queryClient);
}

// -----------------------------------------------------------------------------
// Tag (inline `#tag`s; queues offline when the note text is on the device)
// -----------------------------------------------------------------------------

function nextNoteTags(
  tags: readonly string[],
  add: readonly string[],
  remove: readonly string[],
): string[] {
  const clean = (tag: string) => tag.trim().replace(/^#/, '');
  const removed = new Set(remove.map((tag) => clean(tag).toLowerCase()));
  const out = tags.filter((tag) => !removed.has(tag.toLowerCase()));
  for (const tag of add.map(clean).filter(Boolean)) {
    if (!out.some((have) => have.toLowerCase() === tag.toLowerCase())) {
      out.push(tag);
    }
  }
  return out;
}

export interface NotesTagOutcome {
  readonly changed: number;
  readonly queued: number;
  readonly skipped: number;
}

export async function tagNotes(
  ctx: NotesMutationContext,
  notes: readonly NoteListItem[],
  add: readonly string[],
  remove: readonly string[],
): Promise<NotesTagOutcome> {
  let changed = 0;
  let queued = 0;
  let skipped = 0;
  for (const note of notes) {
    const queueSave = async (): Promise<void> => {
      const record = ctx.cacheStore ? await getOfflineNoteText(ctx.cacheStore, note.id) : null;
      if (!record || !canQueue(ctx)) {
        skipped += 1;
        return;
      }
      const next = applyInlineNoteTags(record.content, add, remove, record.tags);
      if (next === record.content) {
        return;
      }
      await enqueueNoteSave(ctx.queueEngine!, ctx.stagingStore!, {
        serverNoteId: note.id,
        ifMatch: record.etag || null,
        baseContent: record.content,
        content: next,
        title: note.title,
      });
      // Keep the device copy in step with the queued text, so the next offline
      // edit builds on it and the list, tag counts and #tag filter show it now.
      await upsertNotesOfflineText(ctx.cacheStore!, [
        { ...record, content: next, tags: nextNoteTags(record.tags, add, remove) },
      ]).catch(() => undefined);
      queued += 1;
    };
    if (ctx.isOffline || !ctx.apiClient) {
      await queueSave();
      continue;
    }
    const apiClient = ctx.apiClient;
    try {
      const current = await apiClient.GET('/api/v1/notes/{id}', { params: { path: { id: note.id } } });
      check(current, 'Could not read the note.');
      const doc = current.data!;
      const etag = current.response.headers.get('ETag') ?? doc.etag;
      const next = applyInlineNoteTags(doc.content, add, remove, note.tags);
      if (next === doc.content) {
        continue;
      }
      const saved = await apiClient.PUT('/api/v1/notes/{id}', {
        params: { path: { id: note.id }, header: { 'If-Match': etag } },
        body: { content: next },
      });
      check(saved, 'Could not tag the note.');
      changed += 1;
    } catch (error) {
      if (isLikelyNotesNetworkError(error)) {
        await queueSave();
        continue;
      }
      throw error;
    }
  }
  invalidateNotesQueries(ctx.queryClient);
  return { changed, queued, skipped };
}

// -----------------------------------------------------------------------------
// Folders (online only)
// -----------------------------------------------------------------------------

export async function createNoteFolder(
  ctx: NotesMutationContext,
  name: string,
  parent: NoteFolder,
): Promise<void> {
  const apiClient = assertOnline(ctx);
  const result = await apiClient.POST('/api/v1/drive/items/folders', {
    body: { name: name.trim(), parent_id: parent.id },
  });
  check(result, 'Could not create the folder.');
  invalidateNotesQueries(ctx.queryClient);
}

export async function renameNoteFolder(
  ctx: NotesMutationContext,
  folder: NoteFolder,
  name: string,
): Promise<void> {
  const apiClient = assertOnline(ctx);
  const result = await apiClient.PATCH('/api/v1/drive/items/{id}', {
    params: { path: { id: folder.id } },
    body: { name: name.trim() },
  });
  check(result, 'Could not rename the folder.');
  invalidateNotesQueries(ctx.queryClient);
}

export async function trashNoteFolder(ctx: NotesMutationContext, folder: NoteFolder): Promise<void> {
  const apiClient = assertOnline(ctx);
  const result = await apiClient.POST('/api/v1/drive/trash', { body: { item_ids: [folder.id] } });
  check(result, 'Could not delete the folder.');
  invalidateNotesQueries(ctx.queryClient);
}

// -----------------------------------------------------------------------------
// Recently deleted (online only)
// -----------------------------------------------------------------------------

export async function restoreDeletedNote(
  ctx: NotesMutationContext,
  item: NoteTrashItem,
): Promise<{ readonly queued: boolean }> {
  const apiClient = assertOnline(ctx);
  const result = await apiClient.POST('/api/v1/drive/trash/{id}/restore', {
    params: { path: { id: item.id } },
  });
  check(result, 'Could not restore the note.');
  invalidateNotesQueries(ctx.queryClient);
  return { queued: result.response.status === 202 };
}

export async function deleteNoteForever(
  ctx: NotesMutationContext,
  item: NoteTrashItem,
): Promise<void> {
  const apiClient = assertOnline(ctx);
  const result = await apiClient.DELETE('/api/v1/drive/trash/{id}', {
    params: { path: { id: item.id } },
  });
  check(result, 'Could not delete the note forever.');
  invalidateNotesQueries(ctx.queryClient);
}
