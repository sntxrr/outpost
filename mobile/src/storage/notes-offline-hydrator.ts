import type { OutpostApiClient, components } from '@outpost/api-client';

import { MOBILE_CAPABILITIES } from '../auth/capabilities';
import type { CacheStore } from './cache-db';
import {
  evictOfflineNotes,
  evictOfflineNotesToBudget,
  getOfflineNotesStorageBytes,
  upsertNotesOfflineText,
  utf8ByteLength,
  type NoteSearchItemInput,
  type SearchIndexSyncChange,
} from './search-index';

/** Default bounded ceiling for offline Markdown note text storage (500 MiB, ADR-0036). */
export const DEFAULT_OFFLINE_NOTES_MAX_BYTES = 500 * 1024 * 1024;
/** Server maximum `item_ids` per `POST /api/v1/notes/batch` request (`MaxNoteBatchItems`). */
export const DEFAULT_NOTES_BATCH_SIZE = 100;
/** Default bounded concurrency when falling back to single-note `GET /api/v1/notes/{id}`. */
export const DEFAULT_NOTES_FALLBACK_CONCURRENCY = 4;

type ListedNote = components['schemas']['ListedNote'];
type NoteBatchItem = components['schemas']['NoteBatchItem'];
type NoteDocument = components['schemas']['NoteDocument'];

export type NoteHydrationMode = 'batch' | 'single_fallback';

export interface HydrateNotesResult {
  readonly mode: NoteHydrationMode;
  readonly hydratedIds: readonly string[];
  readonly missingIds: readonly string[];
  readonly evictedIds: readonly string[];
  readonly totalBytes: number;
  readonly noteCount: number;
  readonly aborted?: boolean;
}

export interface OfflineNotesUsage {
  readonly totalBytes: number;
  readonly noteCount: number;
  readonly maxBytes: number;
}

export interface CreateOfflineNotesHydratorOptions {
  readonly cacheStore: CacheStore;
  readonly apiClient: OutpostApiClient;
  /**
   * Returns active Workspace/Instance capabilities (e.g. from `authStore`).
   * When omitted or empty, probes `POST /api/v1/notes/batch` and falls back cleanly
   * if the server returns `404`/`405`/`501`. When non-empty and `notes_batch_content`
   * is absent, skips `/notes/batch` entirely and uses bounded single-note fetches.
   */
  readonly getCapabilities?: () => readonly string[];
  /** Maximum total offline note text bytes (default 500 MiB; configurable for tests). */
  readonly maxBytes?: number;
  /** Maximum note IDs per `POST /api/v1/notes/batch` request (default 100, clamped to 1..100). */
  readonly batchSize?: number;
  /** Maximum concurrent `GET /api/v1/notes/{id}` requests in fallback mode (default 4). */
  readonly fallbackConcurrency?: number;
  readonly now?: () => string;
}

export interface OfflineNotesHydrator {
  readonly maxBytes: number;
  /**
   * Full hydration in retention-priority order (`last_opened_ms DESC`, then
   * `modified DESC`) via `POST /api/v1/notes/batch` (or bounded single-note
   * fallback when `notes_batch_content` is absent), committing each batch
   * independently so large notebooks never buffer 500 MiB on the JS heap and
   * recently-opened notes stay protected during hydration.
   */
  hydrateAll(options?: { readonly signal?: AbortSignal }): Promise<HydrateNotesResult>;
  /**
   * Incrementally fetches and updates a set of note IDs (e.g. from delta sync),
   * pruning missing/non-note IDs and evicting least-recently-opened bodies past
   * `maxBytes` (never-opened oldest-modified first, then least-recently-opened).
   */
  refreshNoteIds(
    noteIds: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<HydrateNotesResult>;
  /**
   * Extracts changed note IDs from `/api/v1/sync/changes` or SSE `item.changed`
   * events and refreshes them incrementally.
   */
  handleSyncChanges(
    changes: readonly SearchIndexSyncChange[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<HydrateNotesResult>;
  /**
   * Coalesces per-change notifications from a sync catch-up page into a single
   * batched `refreshNoteIds` run on the next microtask, avoiding one network
   * round-trip per Drive item during bulk uploads.
   */
  queueSyncChanges(changes: readonly SearchIndexSyncChange[]): void;
  /**
   * Subscribes to `cacheStore.onRebuild(...)` so every `cache.db` rebuild (`410`
   * resync, `rebuildCache()`, or `clearCache()`) automatically triggers re-hydration.
   */
  attachToCacheRebuilds(): () => void;
  /** Awaits all currently tracked hydration/refresh operations (including queued microtask flushes). */
  waitForIdle(): Promise<void>;
  getUsage(): Promise<OfflineNotesUsage>;
}

function normalizeMaxBytes(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_OFFLINE_NOTES_MAX_BYTES;
  }
  return Math.max(0, Math.floor(raw));
}

function normalizeBatchSize(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_NOTES_BATCH_SIZE;
  }
  return Math.max(1, Math.min(DEFAULT_NOTES_BATCH_SIZE, Math.floor(raw)));
}

function normalizeConcurrency(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_NOTES_FALLBACK_CONCURRENCY;
  }
  return Math.max(1, Math.min(16, Math.floor(raw)));
}

function dedupeIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function mapBatchItemToInput(item: NoteBatchItem): NoteSearchItemInput {
  return {
    noteId: item.id,
    title: item.title,
    name: item.name,
    path: item.path,
    relPath: item.rel_path ?? '',
    parentId: item.parent_id ?? null,
    noteFolderId: item.note_folder_id ?? null,
    inNoteFolder: item.in_note_folder,
    pinned: item.pinned,
    tags: item.tags ?? [],
    headings: (item.headings ?? []).map((h) => ({ level: h.level, text: h.text })),
    content: item.content,
    contentBytes: utf8ByteLength(item.content),
    etag: item.etag,
    modifiedAt: item.modified_at,
  };
}

function mapNoteDocumentToInput(
  doc: NoteDocument,
  meta?: { readonly pinned?: boolean; readonly tags?: readonly string[] },
): NoteSearchItemInput {
  return {
    noteId: doc.id,
    title: doc.title,
    name: doc.name,
    path: doc.path,
    relPath: doc.rel_path ?? '',
    parentId: doc.parent_id ?? null,
    noteFolderId: doc.note_folder_id ?? null,
    inNoteFolder: doc.in_note_folder,
    pinned: meta?.pinned ?? false,
    tags: meta?.tags ?? [],
    headings: [],
    content: doc.content,
    contentBytes: utf8ByteLength(doc.content),
    etag: doc.etag,
    modifiedAt: doc.modified_at,
  };
}

/**
 * Extracts note IDs that need content/metadata refresh from delta sync changes.
 * Delete/trash tombstones are handled synchronously by `reconcileSearchIndexForSyncChanges`.
 */
export function extractNoteIdsToRefreshFromSyncChanges(
  changes: readonly SearchIndexSyncChange[],
): string[] {
  const ids: string[] = [];
  for (const change of changes) {
    const pillar = change.pillar.trim().toLowerCase();
    const resourceType = change.resource_type.trim().toLowerCase();
    const op = change.op.trim().toLowerCase();
    const resourceId = change.resource_id.trim();
    if (!resourceId) {
      continue;
    }
    if (pillar === 'notes' && resourceType === 'note_metadata' && op === 'upsert') {
      ids.push(resourceId);
    } else if (pillar === 'drive' && resourceType === 'item' && op === 'upsert') {
      ids.push(resourceId);
    }
  }
  return dedupeIds(ids);
}

/**
 * Creates the `500 MiB` offline note text hydrator backed by `cache.db`'s
 * `notes_offline_text` + `notes_search_fts` tables.
 */
export function createOfflineNotesHydrator(
  options: CreateOfflineNotesHydratorOptions,
): OfflineNotesHydrator {
  const { cacheStore, apiClient, getCapabilities } = options;
  const maxBytes = normalizeMaxBytes(options.maxBytes);
  const batchSize = normalizeBatchSize(options.batchSize);
  const fallbackConcurrency = normalizeConcurrency(options.fallbackConcurrency);
  const now = options.now ?? (() => new Date().toISOString());

  let batchEndpointUnavailable = false;
  let activeTail: Promise<void> = Promise.resolve();
  const queuedSyncRefreshIds = new Set<string>();
  let queuedFlushPromise: Promise<void> | null = null;

  function trackOperation<T>(task: () => Promise<T>): Promise<T> {
    const next = activeTail.then(task, task);
    activeTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function shouldUseBatchEndpoint(): boolean {
    if (batchEndpointUnavailable) {
      return false;
    }
    if (!getCapabilities) {
      return true;
    }
    const caps = getCapabilities();
    if (caps.length === 0) {
      return true;
    }
    return caps.includes(MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT);
  }

  async function commitChunk(
    chunkItems: readonly NoteSearchItemInput[],
    chunkMissingIds: readonly string[],
    accumulators: {
      readonly hydratedIds: string[];
      readonly missingIds: string[];
      readonly evictedIds: string[];
    },
  ): Promise<void> {
    if (chunkMissingIds.length > 0) {
      const dedupedMissing = dedupeIds(chunkMissingIds);
      await evictOfflineNotes(cacheStore, dedupedMissing);
      accumulators.missingIds.push(...dedupedMissing);
    }
    if (chunkItems.length > 0) {
      const res = await upsertNotesOfflineText(cacheStore, chunkItems, {
        maxBytes,
        now: now(),
      });
      for (const item of chunkItems) {
        accumulators.hydratedIds.push(item.noteId);
      }
      accumulators.evictedIds.push(...res.evictedIds);
    }
  }

  async function streamSingleFallback(
    ids: readonly string[],
    pinnedById: ReadonlyMap<string, boolean>,
    accumulators: {
      readonly hydratedIds: string[];
      readonly missingIds: string[];
      readonly evictedIds: string[];
    },
    signal?: AbortSignal,
  ): Promise<void> {
    if (ids.length === 0) {
      return;
    }
    const existingRows = await cacheStore.withDatabase((db) =>
      db.getAll<{ note_id: string; pinned: number; tags_json: string }>(
        'SELECT note_id, pinned, tags_json FROM notes_offline_text',
      ),
    );
    const existingMetaById = new Map<
      string,
      { readonly pinned: boolean; readonly tags: readonly string[] }
    >();
    for (const row of existingRows) {
      let tags: string[] = [];
      try {
        const parsed: unknown = JSON.parse(row.tags_json);
        if (Array.isArray(parsed)) {
          tags = parsed.filter((t): t is string => typeof t === 'string');
        }
      } catch {
        tags = [];
      }
      existingMetaById.set(row.note_id, { pinned: row.pinned === 1, tags });
    }

    // Fetch and commit in bounded waves of `fallbackConcurrency` so memory and
    // SQLite write lock duration stay tightly bounded.
    for (let offset = 0; offset < ids.length; offset += fallbackConcurrency) {
      if (signal?.aborted) {
        return;
      }
      const wave = ids.slice(offset, offset + fallbackConcurrency);
      const waveItems: NoteSearchItemInput[] = [];
      const waveMissing: string[] = [];

      await Promise.all(
        wave.map(async (noteId) => {
          if (signal?.aborted) {
            return;
          }
          const result = await apiClient.GET('/api/v1/notes/{id}', {
            params: { path: { id: noteId } },
            signal,
          });
          const status = result.response.status;
          if (status === 404 || status === 413 || status === 422) {
            waveMissing.push(noteId);
            return;
          }
          if (!result.response.ok || !result.data) {
            return;
          }
          if (!result.data.in_note_folder) {
            waveMissing.push(noteId);
            return;
          }
          const known = existingMetaById.get(noteId);
          const pinned = pinnedById.has(noteId)
            ? Boolean(pinnedById.get(noteId))
            : (known?.pinned ?? false);
          waveItems.push(mapNoteDocumentToInput(result.data, { pinned, tags: known?.tags }));
        }),
      );

      if (signal?.aborted) {
        return;
      }
      await commitChunk(waveItems, waveMissing, accumulators);
    }
  }

  async function streamBatchOrFallback(
    ids: readonly string[],
    pinnedById: ReadonlyMap<string, boolean>,
    accumulators: {
      readonly hydratedIds: string[];
      readonly missingIds: string[];
      readonly evictedIds: string[];
    },
    signal?: AbortSignal,
  ): Promise<NoteHydrationMode> {
    if (ids.length === 0) {
      return shouldUseBatchEndpoint() ? 'batch' : 'single_fallback';
    }

    if (!shouldUseBatchEndpoint()) {
      await streamSingleFallback(ids, pinnedById, accumulators, signal);
      return 'single_fallback';
    }

    let pending = [...ids];
    while (pending.length > 0) {
      if (signal?.aborted) {
        break;
      }
      const chunk = pending.slice(0, batchSize);
      const rest = pending.slice(batchSize);

      const result = await apiClient.POST('/api/v1/notes/batch', {
        body: { item_ids: chunk },
        signal,
      });

      const status = result.response.status;
      if (status === 404 || status === 405 || status === 501) {
        batchEndpointUnavailable = true;
        await streamSingleFallback(pending, pinnedById, accumulators, signal);
        return 'single_fallback';
      }

      if (!result.response.ok || !result.data) {
        throw new Error(`POST /api/v1/notes/batch failed with HTTP ${status}`);
      }

      const returnedItems = result.data.items ?? [];
      const returnedMissing = result.data.missing_ids ?? [];
      const returnedTruncated = result.data.truncated_ids ?? [];

      const chunkItems: NoteSearchItemInput[] = [];
      const chunkMissing: string[] = [...returnedMissing];

      for (const batchItem of returnedItems) {
        if (!batchItem.in_note_folder) {
          chunkMissing.push(batchItem.id);
          continue;
        }
        chunkItems.push(mapBatchItemToInput(batchItem));
      }

      if (signal?.aborted) {
        break;
      }

      // Commit each server batch response in its own bounded SQLite transaction
      // so JS heap usage stays capped at one ~8 MiB batch and cache reads never stall.
      await commitChunk(chunkItems, chunkMissing, accumulators);

      if (
        returnedTruncated.length > 0 &&
        returnedItems.length === 0 &&
        returnedMissing.length === 0
      ) {
        break;
      }

      pending = [...dedupeIds(returnedTruncated), ...rest];
    }

    return 'batch';
  }

  /**
   * Skips Drive item IDs already indexed in `drive_search_items` as folders or
   * non-Markdown files so bulk photo/PDF uploads do not trigger redundant note
   * fetches during delta sync.
   */
  async function filterKnownNonNoteDriveIds(ids: readonly string[]): Promise<string[]> {
    if (ids.length === 0) {
      return [];
    }
    const excluded = await cacheStore.withDatabase(async (db) => {
      const rows = await db.getAll<{ item_id: string }>(
        `SELECT item_id
         FROM drive_search_items
         WHERE item_id IN (SELECT value FROM json_each(?))
           AND (kind <> 'file' OR (extension <> '' AND LOWER(extension) <> 'md'))`,
        [JSON.stringify(ids)],
      );
      return new Set(rows.map((r) => r.item_id));
    });
    if (excluded.size === 0) {
      return [...ids];
    }
    return ids.filter((id) => !excluded.has(id));
  }

  async function hydrateAllInner(signal?: AbortSignal): Promise<HydrateNotesResult> {
    const listedNotes: ListedNote[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (;;) {
      if (signal?.aborted) {
        const usage = await getOfflineNotesStorageBytes(cacheStore);
        return {
          mode: shouldUseBatchEndpoint() ? 'batch' : 'single_fallback',
          hydratedIds: [],
          missingIds: [],
          evictedIds: [],
          totalBytes: usage.totalBytes,
          noteCount: usage.noteCount,
          aborted: true,
        };
      }
      const res = await apiClient.GET('/api/v1/notes', {
        params: {
          query: {
            sort: 'modified',
            limit: 200,
            ...(cursor ? { cursor } : {}),
          },
        },
        signal,
      });
      if (signal?.aborted) {
        const usage = await getOfflineNotesStorageBytes(cacheStore);
        return {
          mode: shouldUseBatchEndpoint() ? 'batch' : 'single_fallback',
          hydratedIds: [],
          missingIds: [],
          evictedIds: [],
          totalBytes: usage.totalBytes,
          noteCount: usage.noteCount,
          aborted: true,
        };
      }
      if (!res.response.ok || !res.data) {
        throw new Error(`GET /api/v1/notes failed with HTTP ${res.response.status}`);
      }
      const pageItems = res.data.items ?? [];
      listedNotes.push(...pageItems);
      if (!res.data.has_more || !res.data.next_cursor || seenCursors.has(res.data.next_cursor)) {
        break;
      }
      seenCursors.add(res.data.next_cursor);
      cursor = res.data.next_cursor;
    }

    const listedIdSet = new Set(listedNotes.map((n) => n.id));
    const pinnedById = new Map<string, boolean>();
    for (const note of listedNotes) {
      pinnedById.set(note.id, Boolean(note.pinned));
    }

    // Prune any cached notes that no longer appear in the complete Workspace Notes listing,
    // and read `last_opened_ms` so recently-opened notes stay protected during full hydration.
    const existingRows = await cacheStore.withDatabase((db) =>
      db.getAll<{
        note_id: string;
        modified_at: string;
        content_bytes: number;
        pinned: number;
        last_opened_ms: number;
      }>(
        'SELECT note_id, modified_at, content_bytes, pinned, last_opened_ms FROM notes_offline_text',
      ),
    );
    const staleIds: string[] = [];
    const existingById = new Map<
      string,
      {
        readonly modifiedAt: string;
        readonly contentBytes: number;
        readonly pinned: boolean;
        readonly lastOpenedMs: number;
      }
    >();
    for (const row of existingRows) {
      if (!listedIdSet.has(row.note_id)) {
        staleIds.push(row.note_id);
      } else {
        existingById.set(row.note_id, {
          modifiedAt: row.modified_at,
          contentBytes: Number(row.content_bytes),
          pinned: row.pinned === 1,
          lastOpenedMs: Number(row.last_opened_ms ?? 0),
        });
      }
    }
    if (staleIds.length > 0) {
      await evictOfflineNotes(cacheStore, staleIds);
    }

    // Order strictly in reverse eviction order (`last_opened_ms DESC, modified_ms DESC, id ASC`),
    // matching the inverse of `evictOfflineNotesToBudgetTx` (`last_opened_ms ASC, modified_ms ASC, note_id DESC`),
    // so recently-opened notes are always protected and refreshed first even under a tight cap.
    const sortedNotes = [...listedNotes].sort((a, b) => {
      const aOpened = existingById.get(a.id)?.lastOpenedMs ?? 0;
      const bOpened = existingById.get(b.id)?.lastOpenedMs ?? 0;
      if (aOpened !== bOpened) {
        return bOpened - aOpened;
      }
      const aMod = Date.parse(a.modified_at || '');
      const bMod = Date.parse(b.modified_at || '');
      const diff = (Number.isFinite(bMod) ? bMod : 0) - (Number.isFinite(aMod) ? aMod : 0);
      if (diff !== 0) {
        return diff;
      }
      return a.id.localeCompare(b.id);
    });

    const idsToFetch: string[] = [];
    const pinUpdates: { readonly noteId: string; readonly pinned: boolean }[] = [];
    let projectedBytes = 0;

    for (const note of sortedNotes) {
      const sizeBytes = Math.max(0, Number(note.size_bytes ?? 0));
      const existing = existingById.get(note.id);
      if (
        existing &&
        existing.modifiedAt === note.modified_at &&
        existing.contentBytes === sizeBytes
      ) {
        projectedBytes += existing.contentBytes;
        if (existing.pinned !== Boolean(note.pinned)) {
          pinUpdates.push({ noteId: note.id, pinned: Boolean(note.pinned) });
        }
        continue;
      }
      if (projectedBytes > maxBytes && maxBytes > 0) {
        continue;
      }
      idsToFetch.push(note.id);
      projectedBytes += sizeBytes;
    }

    if (pinUpdates.length > 0) {
      await cacheStore.withTransaction(async (tx) => {
        for (const upd of pinUpdates) {
          await tx.run('UPDATE notes_offline_text SET pinned = ? WHERE note_id = ?', [
            upd.pinned ? 1 : 0,
            upd.noteId,
          ]);
        }
      });
    }

    const accumulators = {
      hydratedIds: [] as string[],
      missingIds: [] as string[],
      evictedIds: [] as string[],
    };

    const mode = await streamBatchOrFallback(idsToFetch, pinnedById, accumulators, signal);
    const finalEviction = await evictOfflineNotesToBudget(cacheStore, maxBytes);
    accumulators.evictedIds.push(...finalEviction.evictedIds);

    const usage = await getOfflineNotesStorageBytes(cacheStore);
    return {
      mode,
      hydratedIds: dedupeIds(accumulators.hydratedIds),
      missingIds: dedupeIds(accumulators.missingIds),
      evictedIds: dedupeIds(accumulators.evictedIds),
      totalBytes: usage.totalBytes,
      noteCount: usage.noteCount,
      ...(signal?.aborted ? { aborted: true } : {}),
    };
  }

  async function refreshNoteIdsInner(
    noteIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<HydrateNotesResult> {
    const candidateIds = await filterKnownNonNoteDriveIds(dedupeIds(noteIds));
    if (candidateIds.length === 0) {
      const usage = await getOfflineNotesStorageBytes(cacheStore);
      return {
        mode: shouldUseBatchEndpoint() ? 'batch' : 'single_fallback',
        hydratedIds: [],
        missingIds: [],
        evictedIds: [],
        totalBytes: usage.totalBytes,
        noteCount: usage.noteCount,
      };
    }

    const accumulators = {
      hydratedIds: [] as string[],
      missingIds: [] as string[],
      evictedIds: [] as string[],
    };
    const mode = await streamBatchOrFallback(candidateIds, new Map(), accumulators, signal);
    const finalEviction = await evictOfflineNotesToBudget(cacheStore, maxBytes);
    accumulators.evictedIds.push(...finalEviction.evictedIds);

    const usage = await getOfflineNotesStorageBytes(cacheStore);
    return {
      mode,
      hydratedIds: dedupeIds(accumulators.hydratedIds),
      missingIds: dedupeIds(accumulators.missingIds),
      evictedIds: dedupeIds(accumulators.evictedIds),
      totalBytes: usage.totalBytes,
      noteCount: usage.noteCount,
      ...(signal?.aborted ? { aborted: true } : {}),
    };
  }

  return {
    maxBytes,

    hydrateAll(opts?: { readonly signal?: AbortSignal }): Promise<HydrateNotesResult> {
      return trackOperation(() => hydrateAllInner(opts?.signal));
    },

    refreshNoteIds(
      noteIds: readonly string[],
      opts?: { readonly signal?: AbortSignal },
    ): Promise<HydrateNotesResult> {
      return trackOperation(() => refreshNoteIdsInner(noteIds, opts?.signal));
    },

    handleSyncChanges(
      changes: readonly SearchIndexSyncChange[],
      opts?: { readonly signal?: AbortSignal },
    ): Promise<HydrateNotesResult> {
      const ids = extractNoteIdsToRefreshFromSyncChanges(changes);
      return trackOperation(() => refreshNoteIdsInner(ids, opts?.signal));
    },

    queueSyncChanges(changes: readonly SearchIndexSyncChange[]): void {
      const ids = extractNoteIdsToRefreshFromSyncChanges(changes);
      if (ids.length === 0) {
        return;
      }
      for (const id of ids) {
        queuedSyncRefreshIds.add(id);
      }
      if (queuedFlushPromise) {
        return;
      }
      queuedFlushPromise = Promise.resolve()
        .then(() => {
          queuedFlushPromise = null;
          const batch = [...queuedSyncRefreshIds];
          queuedSyncRefreshIds.clear();
          if (batch.length === 0) {
            return;
          }
          return trackOperation(() => refreshNoteIdsInner(batch)).then(
            () => undefined,
            () => undefined,
          );
        });
    },

    attachToCacheRebuilds(): () => void {
      return cacheStore.onRebuild(() => {
        void trackOperation(() => hydrateAllInner()).catch(() => undefined);
      });
    },

    async waitForIdle(): Promise<void> {
      for (;;) {
        const pendingFlush = queuedFlushPromise;
        if (pendingFlush) {
          await pendingFlush;
        }
        const tailBefore = activeTail;
        await tailBefore;
        if (!queuedFlushPromise && activeTail === tailBefore) {
          break;
        }
      }
    },

    async getUsage(): Promise<OfflineNotesUsage> {
      const usage = await getOfflineNotesStorageBytes(cacheStore);
      return {
        totalBytes: usage.totalBytes,
        noteCount: usage.noteCount,
        maxBytes,
      };
    },
  };
}
