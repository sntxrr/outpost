import { getQuerySeq, parseLatestSeq, recordQuerySeqValue } from '@outpost/api-client';
import {
  hashKey,
  type Query,
  type QueryClient,
  type QueryKey,
} from '@tanstack/react-query';

import type { CacheStore, QuerySnapshotRecord } from './cache-db';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Active Calendar window margin around `now` allowed in `query_snapshots`
 * (±45 days covers the current Month/Week/Day/Agenda view across month edges
 * while rejecting distant months or multi-year bulk caches).
 */
export const ACTIVE_CALENDAR_WINDOW_MARGIN_DAYS = 45;

/**
 * Maximum Calendar query span allowed in `query_snapshots` (62 days covers a
 * 6-week Month grid plus buffer while preventing multi-month / 2-year ranges
 * from entering launch snapshots).
 */
export const MAX_ACTIVE_CALENDAR_WINDOW_SPAN_DAYS = 62;

const DEFAULT_INBOX_SELECTION_KEY = 'unified:all_inboxes';
const COMPACT_ME_SCOPES = new Set(['preferences', 'profile', 'capabilities']);
const COMPACT_MAIL_METADATA_SCOPES = new Set(['accounts', 'folders', 'views', 'vips']);
const COMPACT_MAIL_COUNT_SCOPES = new Set(['follow-ups', 'snoozes']);
const COMPACT_TASK_VIEWS = new Set(['all', 'today', 'upcoming']);

export interface HydrateQueryCacheResult {
  readonly hydratedCount: number;
  readonly skippedCount: number;
}

export interface HydrateQueryCacheOptions {
  /**
   * Optional predicate controlling which `query_snapshots` rows hydrate at
   * startup. Defaults to `isCompactLaunchSnapshotQueryKey` so only the compact
   * first-frame launch set enters RAM on cold launch.
   */
  readonly shouldHydrateQueryKey?: (queryKey: QueryKey) => boolean;
  /** Clock override used for evaluating active Calendar window bounds. */
  readonly nowMs?: () => number;
  /**
   * When `true` (default), deletes snapshots rejected by `shouldHydrateQueryKey`
   * (such as Calendar windows that have drifted outside the active window) so
   * stale snapshots do not accumulate across weeks.
   */
  readonly pruneRejectedSnapshots?: boolean;
}

export interface PersistQueryOptions {
  readonly etag?: string | null;
  readonly latestSeq?: bigint | string | null;
  readonly persistedAt?: string;
  /** Clock override used for evaluating active Calendar window bounds. */
  readonly nowMs?: number;
  /**
   * Bypasses `isCompactLaunchSnapshotQueryKey` (for unit tests verifying
   * generic persistence mechanics). Production callers should omit this.
   */
  readonly bypassLaunchFilter?: boolean;
}

export interface QueryCachePersistenceOptions {
  /**
   * Optional predicate controlling which queries persist to `query_snapshots`.
   * Defaults to `isCompactLaunchSnapshotQueryKey` (ADR-0036 / #1313).
   */
  readonly shouldPersistQuery?: (query: Query<unknown, Error, unknown, QueryKey>) => boolean;
  readonly syncRemovals?: boolean;
  readonly now?: () => string;
  readonly nowMs?: () => number;
  readonly onError?: (error: unknown) => void;
}

export interface QueryCachePersistenceHandle {
  /** Awaits all currently queued SQLite persistence operations. */
  flush(): Promise<void>;
  /** Persists every eligible successful query currently held in `QueryClient` in one transaction. */
  persistAll(): Promise<number>;
  /** Unsubscribes from `QueryClient` and flushes queued persistence writes. */
  dispose(): Promise<void>;
}

interface InfiniteQueryDataLike {
  readonly pages: readonly unknown[];
  readonly pageParams: readonly unknown[];
}

function isInfiniteQueryData(data: unknown): data is InfiniteQueryDataLike {
  return (
    data !== null &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    Array.isArray((data as InfiniteQueryDataLike).pages) &&
    Array.isArray((data as InfiniteQueryDataLike).pageParams)
  );
}

function parseCalendarBoundMs(raw: unknown): number | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function isActiveCalendarWindow(start: unknown, end: unknown, nowMs: number): boolean {
  const startMs = parseCalendarBoundMs(start);
  const endMs = parseCalendarBoundMs(end);
  if (startMs === null || endMs === null || endMs < startMs) {
    return false;
  }
  const spanMs = endMs - startMs;
  if (spanMs > MAX_ACTIVE_CALENDAR_WINDOW_SPAN_DAYS * DAY_MS) {
    return false;
  }
  const windowStart = nowMs - ACTIVE_CALENDAR_WINDOW_MARGIN_DAYS * DAY_MS;
  const windowEnd = nowMs + ACTIVE_CALENDAR_WINDOW_MARGIN_DAYS * DAY_MS;
  return startMs <= windowEnd && endMs >= windowStart;
}

/**
 * Returns `true` when `queryKey` belongs to the compact first-frame launch
 * snapshot set stored in `query_snapshots` (ADR-0036 / #1313):
 * - Preferences, profile, capabilities, push/reminder metadata
 * - Mail: Inbox (`unified:all_inboxes`) page 1 + accounts/folders/views/VIPs/counts/sender-photos
 * - Calendar: calendars list + active Calendar window (`<= 62d`, overlapping `now ± 45d`) + attendee-photos
 * - Drive: root folder, Recent, Starred (page 1) + root folders & tags
 * - Notes: unfiltered Notes list (page 1), folders, tags, offline summaries
 * - Tasks: Stages, counts, tags, board (`all`)/Today/Upcoming, archived page 1, active Calendar tasks
 * - Contacts: Address Books, Groups, unfiltered A-Z index, unfiltered Contacts list (page 1)
 *
 * Bulk caches (Mail conversations/messages/HTML/non-Inbox folders, multi-year Calendar ranges
 * & event details, Drive subfolders/items/previews, Contacts detail cards, Task details/search,
 * Trash views) live in dedicated indexed SQLite bulk tables read on demand instead.
 */
export function isCompactLaunchSnapshotQueryKey(
  queryKey: QueryKey,
  nowMs: number = Date.now(),
): boolean {
  if (!Array.isArray(queryKey) || queryKey.length === 0) {
    return false;
  }

  const [domain, scope, arg2, arg3, arg4, arg5] = queryKey as readonly unknown[];

  if (domain === 'me') {
    return typeof scope === 'string' && COMPACT_ME_SCOPES.has(scope);
  }

  if (domain === 'notifications') {
    return scope === 'dismissals';
  }

  if (domain === 'push') {
    return scope === 'devices';
  }

  if (domain === 'mail') {
    if (typeof scope !== 'string') {
      return false;
    }
    // ADR-0034: strictly never persist mail HTML (especially load_remote=true) in query_snapshots.
    if (scope === 'message-html') {
      return false;
    }
    if (COMPACT_MAIL_METADATA_SCOPES.has(scope)) {
      return true;
    }
    if (COMPACT_MAIL_COUNT_SCOPES.has(scope) && arg2 === 'counts') {
      return true;
    }
    if (scope === 'sender-photos') {
      return true;
    }
    if (scope === 'list') {
      return arg2 === DEFAULT_INBOX_SELECTION_KEY;
    }
    return false;
  }

  if (domain === 'calendar') {
    if (scope === 'calendars' || scope === 'attendee-photos') {
      return true;
    }
    if (scope === 'occurrences') {
      return isActiveCalendarWindow(arg2, arg3, nowMs);
    }
    return false;
  }

  if (domain === 'calendar-birthdays') {
    return isActiveCalendarWindow(scope, arg2, nowMs);
  }

  if (domain === 'drive') {
    if (scope === 'tags') {
      return true;
    }
    if (scope === 'folders') {
      return arg2 === 'root' || arg2 === null || arg2 === '';
    }
    if (scope === 'listing') {
      if (arg2 === 'recent' || arg2 === 'starred') {
        return true;
      }
      if (arg2 === 'folder') {
        return arg3 === 'root' || arg3 === null || arg3 === '';
      }
    }
    return false;
  }

  if (domain === 'notes') {
    if (scope === 'folders' || scope === 'tags' || scope === 'offline-summaries') {
      return true;
    }
    if (scope === 'list') {
      // Only unfiltered Notes lists (`tags` array empty or omitted) belong in launch snapshots.
      return arg4 === undefined || (Array.isArray(arg4) && arg4.length === 0);
    }
    return false;
  }

  if (domain === 'tasks') {
    if (scope === 'stages' || scope === 'counts' || scope === 'tags') {
      return true;
    }
    if (scope === 'list') {
      // Board (`all`), Today, Upcoming without tag filters (`['tasks', 'list', view, timezone]`).
      return (
        typeof arg2 === 'string' &&
        COMPACT_TASK_VIEWS.has(arg2) &&
        queryKey.length <= 4
      );
    }
    if (scope === 'paged') {
      // Recently completed archived tasks page 1 only (never Trash).
      return arg2 === 'archive';
    }
    if (scope === 'calendar') {
      return isActiveCalendarWindow(arg2, arg3, nowMs);
    }
    return false;
  }

  if (domain === 'contacts') {
    if (scope === 'address-books' || scope === 'groups') {
      return true;
    }
    if (scope === 'index') {
      // Unfiltered A-Z index (`groupId` empty/null).
      return arg4 === undefined || arg4 === null || arg4 === '';
    }
    if (scope === 'list') {
      // Unfiltered first-page Contacts list (`groupId` empty and `anchorCursor` empty).
      const noGroup = arg4 === undefined || arg4 === null || arg4 === '';
      const noAnchor = arg5 === undefined || arg5 === null || arg5 === '';
      return noGroup && noAnchor;
    }
    return false;
  }

  return false;
}

/**
 * Keeps persisted infinite-list snapshots compact by storing only page 1
 * (`pages[0]` / `pageParams[0]`), without mutating the live `QueryClient` value.
 */
export function trimSnapshotDataForLaunch(_queryKey: QueryKey, data: unknown): unknown {
  if (!isInfiniteQueryData(data)) {
    return data;
  }
  if (data.pages.length <= 1) {
    return data;
  }
  return {
    pages: data.pages.slice(0, 1),
    pageParams: data.pageParams.slice(0, 1),
  };
}

function serializeLatestSeq(value: bigint | string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'bigint') {
    return value >= 0n ? value.toString() : null;
  }
  const parsed = parseLatestSeq(value);
  return parsed !== undefined ? parsed.toString() : null;
}

function isMailMessageHtmlKey(queryKey: QueryKey): boolean {
  return (
    Array.isArray(queryKey) &&
    queryKey[0] === 'mail' &&
    queryKey[1] === 'message-html'
  );
}

function buildSnapshotFromQuery(
  queryClient: QueryClient,
  query: Query<unknown, Error, unknown, QueryKey>,
  options?: PersistQueryOptions,
): QuerySnapshotRecord | null {
  if (query.state.status !== 'success' || query.state.data === undefined) {
    return null;
  }
  // ADR-0034 hard invariant: mail message HTML (especially load_remote=true with
  // signed 24-hour remote-image proxy URLs) must NEVER be persisted in query_snapshots,
  // regardless of caller filter overrides.
  if (isMailMessageHtmlKey(query.queryKey)) {
    return null;
  }
  if (isPhotoRecordKey(query.queryKey) && isEmptyPhotoRecord(query.state.data)) {
    return null;
  }
  const latestSeq =
    options?.latestSeq !== undefined
      ? serializeLatestSeq(options.latestSeq)
      : serializeLatestSeq(getQuerySeq(queryClient, query.queryHash));

  return {
    queryHash: query.queryHash,
    queryKey: query.queryKey,
    data: trimSnapshotDataForLaunch(query.queryKey, query.state.data),
    dataUpdatedAt: query.state.dataUpdatedAt,
    etag: options?.etag ?? null,
    latestSeq,
    persistedAt: options?.persistedAt ?? new Date().toISOString(),
  };
}

/** Photo lookups (Mail senders, Unified Search, Calendar attendees) are plain `{ key: entry }` records. */
function isPhotoRecordKey(queryKey: QueryKey): boolean {
  if (!Array.isArray(queryKey) || queryKey.length < 2) {
    return false;
  }
  const [domain, scope] = queryKey;
  return (
    (domain === 'mail' && scope === 'sender-photos') ||
    (domain === 'unified-search' && scope === 'sender-photos') ||
    (domain === 'calendar' && scope === 'attendee-photos')
  );
}

/**
 * Returns true when a photo lookup snapshot is an empty plain record (`{}`) or
 * an empty `Map`. Empty photo lookups have no offline rendering value (missing
 * entries already fall back to initials) and must never be persisted into
 * `cache.db` where they could mask freshly uploaded Contact photos.
 */
function isEmptyPhotoRecord(data: unknown): boolean {
  if (data instanceof Map) {
    return data.size === 0;
  }
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    return Object.keys(data as Record<string, unknown>).length === 0;
  }
  return false;
}

/**
 * A photo snapshot as a plain record. A `Map` written by an older build becomes a
 * record; anything else (null, an array, a primitive) is unreadable and returns null.
 */
function toPhotoRecord(data: unknown): Record<string, unknown> | null {
  if (data instanceof Map) {
    const record: Record<string, unknown> = {};
    for (const [key, value] of data) {
      if (typeof key === 'string') record[key] = value;
    }
    return record;
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return data as Record<string, unknown>;
  }
  return null;
}

/**
 * Hydrates a fresh TanStack `QueryClient` from persisted compact launch snapshots
 * so screens render immediately on cold startup before any network fetch completes.
 */
export async function hydrateQueryClientFromCache(
  queryClient: QueryClient,
  cacheStore: CacheStore,
  options?: HydrateQueryCacheOptions,
): Promise<HydrateQueryCacheResult> {
  const nowMs = options?.nowMs ?? Date.now;
  const shouldHydrate =
    options?.shouldHydrateQueryKey ??
    ((queryKey: QueryKey) => isCompactLaunchSnapshotQueryKey(queryKey, nowMs()));
  const pruneRejected = options?.pruneRejectedSnapshots ?? true;

  const snapshots = await cacheStore.listQuerySnapshots();
  let hydratedCount = 0;
  let skippedCount = 0;
  const hashesToPrune: string[] = [];

  for (const snapshot of snapshots) {
    if (!Array.isArray(snapshot.queryKey) || snapshot.data === undefined) {
      skippedCount += 1;
      continue;
    }
    // ADR-0034 hard invariant: never hydrate mail message HTML from query_snapshots.
    if (isMailMessageHtmlKey(snapshot.queryKey)) {
      skippedCount += 1;
      hashesToPrune.push(snapshot.queryHash);
      continue;
    }
    if (!shouldHydrate(snapshot.queryKey)) {
      skippedCount += 1;
      if (pruneRejected) {
        hashesToPrune.push(snapshot.queryHash);
      }
      continue;
    }
    // Never overwrite fresher live data already loaded into QueryClient (e.g. when
    // hydration finishes after the 1.5s cold-launch cap or on Retry) — especially
    // because persisted infinite snapshots are trimmed to page 1.
    const existing = queryClient.getQueryState(snapshot.queryKey);
    if (
      existing &&
      existing.status === 'success' &&
      existing.data !== undefined &&
      existing.dataUpdatedAt >= snapshot.dataUpdatedAt
    ) {
      skippedCount += 1;
      continue;
    }
    let data: unknown = trimSnapshotDataForLaunch(snapshot.queryKey, snapshot.data);
    if (isPhotoRecordKey(snapshot.queryKey)) {
      const photoRecord = toPhotoRecord(data);
      if (photoRecord === null || Object.keys(photoRecord).length === 0) {
        skippedCount += 1;
        hashesToPrune.push(snapshot.queryHash);
        continue;
      }
      data = photoRecord;
    }
    queryClient.setQueryData(snapshot.queryKey, data, {
      updatedAt: snapshot.dataUpdatedAt,
    });
    const parsedSeq = parseLatestSeq(snapshot.latestSeq);
    if (parsedSeq !== undefined) {
      recordQuerySeqValue(queryClient, snapshot.queryKey, parsedSeq);
    }
    hydratedCount += 1;
  }

  if (hashesToPrune.length > 0) {
    await cacheStore
      .deleteQuerySnapshots(hashesToPrune, { priority: 'background' })
      .catch(() => undefined);
  }

  return { hydratedCount, skippedCount };
}

/**
 * Persists a single eligible launch query from `QueryClient` into `query_snapshots`.
 * Returns `true` if a successful compact launch query was found and persisted,
 * `false` otherwise.
 */
export async function persistQueryToCache(
  queryClient: QueryClient,
  cacheStore: CacheStore,
  queryKey: QueryKey,
  options?: PersistQueryOptions,
): Promise<boolean> {
  const nowMs = options?.nowMs ?? Date.now();
  if (!options?.bypassLaunchFilter && !isCompactLaunchSnapshotQueryKey(queryKey, nowMs)) {
    return false;
  }
  const query = queryClient.getQueryCache().find({ queryKey, exact: true });
  if (!query) {
    return false;
  }
  const snapshot = buildSnapshotFromQuery(queryClient, query, options);
  if (!snapshot) {
    return false;
  }
  await cacheStore.saveQuerySnapshot(snapshot);
  return true;
}

/**
 * Subscribes to a `QueryClient`'s cache updates and persists eligible compact
 * first-frame launch snapshots into `query_snapshots` asynchronously without
 * blocking UI renders or bloating cold-launch RAM with bulk caches.
 */
export function attachQueryCachePersistence(
  queryClient: QueryClient,
  cacheStore: CacheStore,
  options: QueryCachePersistenceOptions = {},
): QueryCachePersistenceHandle {
  const now = options.now ?? (() => new Date().toISOString());
  const nowMs =
    options.nowMs ??
    (() => {
      if (options.now) {
        const parsed = Date.parse(options.now());
        if (Number.isFinite(parsed)) {
          return parsed;
        }
      }
      return Date.now();
    });
  const shouldPersist =
    options.shouldPersistQuery ??
    ((query: Query<unknown, Error, unknown, QueryKey>) =>
      isCompactLaunchSnapshotQueryKey(query.queryKey, nowMs()));
  const syncRemovals = options.syncRemovals ?? false;
  const onError = options.onError;

  let disposed = false;
  let pendingTail: Promise<void> = Promise.resolve();
  const lastPersistedVersionByHash = new Map<string, string>();
  const clearedEmptyPhotoHashes = new Set<string>();
  const pendingSnapshotsByHash = new Map<string, QuerySnapshotRecord>();
  const pendingDeletes = new Set<string>();
  let microtaskFlushScheduled = false;

  const snapshotVersionKey = (snapshot: QuerySnapshotRecord): string =>
    `${snapshot.dataUpdatedAt}:${snapshot.latestSeq ?? ''}:${snapshot.etag ?? ''}`;

  const enqueue = (task: () => Promise<void>): void => {
    const next = pendingTail.then(async () => {
      try {
        await task();
      } catch (error) {
        onError?.(error);
      }
    });
    pendingTail = next;
  };

  const drainPendingBatch = (): void => {
    microtaskFlushScheduled = false;
    if (pendingSnapshotsByHash.size > 0) {
      const batch = [...pendingSnapshotsByHash.values()];
      pendingSnapshotsByHash.clear();
      enqueue(() =>
        batch.length === 1
          ? cacheStore.saveQuerySnapshot(batch[0]!, { priority: 'background' })
          : cacheStore.saveQuerySnapshots(batch, { priority: 'background' }),
      );
    }
    if (pendingDeletes.size > 0) {
      const deletes = [...pendingDeletes];
      pendingDeletes.clear();
      for (const queryHash of deletes) {
        enqueue(() => cacheStore.deleteQuerySnapshot(queryHash, { priority: 'background' }));
      }
    }
  };

  const scheduleMicrotaskFlush = (): void => {
    if (microtaskFlushScheduled) {
      return;
    }
    microtaskFlushScheduled = true;
    void Promise.resolve().then(() => {
      drainPendingBatch();
    });
  };

  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (disposed) {
      return;
    }
    if (event.type === 'added' || event.type === 'updated') {
      // Skip non-data lifecycle updates (e.g. fetch start, pause, observer
      // attach/detach) so one fetch does not rewrite identical JSON repeatedly.
      if (
        event.type === 'updated' &&
        event.action.type !== 'success' &&
        event.action.type !== 'setState'
      ) {
        return;
      }
      const query = event.query as Query<unknown, Error, unknown, QueryKey>;
      if (!shouldPersist(query)) {
        return;
      }
      const snapshot = buildSnapshotFromQuery(queryClient, query, { persistedAt: now() });
      if (!snapshot) {
        if (
          query.state.status === 'success' &&
          isPhotoRecordKey(query.queryKey) &&
          isEmptyPhotoRecord(query.state.data)
        ) {
          lastPersistedVersionByHash.delete(query.queryHash);
          pendingSnapshotsByHash.delete(query.queryHash);
          if (!clearedEmptyPhotoHashes.has(query.queryHash)) {
            clearedEmptyPhotoHashes.add(query.queryHash);
            pendingDeletes.add(query.queryHash);
            scheduleMicrotaskFlush();
          }
        }
        return;
      }
      const versionKey = snapshotVersionKey(snapshot);
      if (lastPersistedVersionByHash.get(snapshot.queryHash) === versionKey) {
        return;
      }
      clearedEmptyPhotoHashes.delete(snapshot.queryHash);
      lastPersistedVersionByHash.set(snapshot.queryHash, versionKey);
      pendingDeletes.delete(snapshot.queryHash);
      pendingSnapshotsByHash.set(snapshot.queryHash, snapshot);
      scheduleMicrotaskFlush();
      return;
    }
    if (syncRemovals && event.type === 'removed') {
      const queryHash = event.query.queryHash || hashKey(event.query.queryKey);
      clearedEmptyPhotoHashes.delete(queryHash);
      lastPersistedVersionByHash.delete(queryHash);
      pendingSnapshotsByHash.delete(queryHash);
      pendingDeletes.add(queryHash);
      scheduleMicrotaskFlush();
    }
  });

  return {
    async flush(): Promise<void> {
      drainPendingBatch();
      await pendingTail;
    },

    async persistAll(): Promise<number> {
      const queries = queryClient.getQueryCache().getAll();
      const snapshots: QuerySnapshotRecord[] = [];
      const persistedAt = now();
      for (const rawQuery of queries) {
        const query = rawQuery as Query<unknown, Error, unknown, QueryKey>;
        if (!shouldPersist(query)) {
          continue;
        }
        const snapshot = buildSnapshotFromQuery(queryClient, query, { persistedAt });
        if (snapshot) {
          snapshots.push(snapshot);
        }
      }
      drainPendingBatch();
      await pendingTail;
      await cacheStore.saveQuerySnapshots(snapshots);
      return snapshots.length;
    },

    async dispose(): Promise<void> {
      if (disposed) {
        drainPendingBatch();
        await pendingTail;
        return;
      }
      disposed = true;
      unsubscribe();
      drainPendingBatch();
      await pendingTail;
    },
  };
}
