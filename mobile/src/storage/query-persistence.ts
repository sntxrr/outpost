import { getQuerySeq, parseLatestSeq, recordQuerySeqValue } from '@outpost/api-client';
import {
  hashKey,
  type Query,
  type QueryClient,
  type QueryKey,
} from '@tanstack/react-query';

import type { CacheStore, QuerySnapshotRecord } from './cache-db';

export interface HydrateQueryCacheResult {
  readonly hydratedCount: number;
  readonly skippedCount: number;
}

export interface PersistQueryOptions {
  readonly etag?: string | null;
  readonly latestSeq?: bigint | string | null;
  readonly persistedAt?: string;
}

export interface QueryCachePersistenceOptions {
  readonly shouldPersistQuery?: (query: Query<unknown, Error, unknown, QueryKey>) => boolean;
  readonly syncRemovals?: boolean;
  readonly now?: () => string;
  readonly onError?: (error: unknown) => void;
}

export interface QueryCachePersistenceHandle {
  /** Awaits all currently queued SQLite persistence operations. */
  flush(): Promise<void>;
  /** Persists every successful query currently held in `QueryClient` in one transaction. */
  persistAll(): Promise<number>;
  /** Unsubscribes from `QueryClient` and flushes queued persistence writes. */
  dispose(): Promise<void>;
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

function buildSnapshotFromQuery(
  queryClient: QueryClient,
  query: Query<unknown, Error, unknown, QueryKey>,
  options?: PersistQueryOptions,
): QuerySnapshotRecord | null {
  if (query.state.status !== 'success' || query.state.data === undefined) {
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
    data: query.state.data,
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
 * Hydrates a fresh TanStack `QueryClient` from persisted cache DB snapshots
 * so screens render immediately on startup before any network fetch completes.
 */
export async function hydrateQueryClientFromCache(
  queryClient: QueryClient,
  cacheStore: CacheStore,
): Promise<HydrateQueryCacheResult> {
  const snapshots = await cacheStore.listQuerySnapshots();
  let hydratedCount = 0;
  let skippedCount = 0;

  for (const snapshot of snapshots) {
    if (!Array.isArray(snapshot.queryKey) || snapshot.data === undefined) {
      skippedCount += 1;
      continue;
    }
    let data: unknown = snapshot.data;
    if (isPhotoRecordKey(snapshot.queryKey)) {
      const photoRecord = toPhotoRecord(snapshot.data);
      if (photoRecord === null || Object.keys(photoRecord).length === 0) {
        skippedCount += 1;
        await cacheStore.deleteQuerySnapshot(snapshot.queryHash).catch(() => undefined);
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

  return { hydratedCount, skippedCount };
}

/**
 * Persists a single query from `QueryClient` into the cache SQLite database.
 * Returns `true` if a successful query was found and persisted, `false` otherwise.
 */
export async function persistQueryToCache(
  queryClient: QueryClient,
  cacheStore: CacheStore,
  queryKey: QueryKey,
  options?: PersistQueryOptions,
): Promise<boolean> {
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
 * Subscribes to a `QueryClient`'s cache updates and persists successful query
 * snapshots into the cache SQLite database asynchronously without blocking UI renders.
 */
export function attachQueryCachePersistence(
  queryClient: QueryClient,
  cacheStore: CacheStore,
  options: QueryCachePersistenceOptions = {},
): QueryCachePersistenceHandle {
  const shouldPersist = options.shouldPersistQuery ?? (() => true);
  const syncRemovals = options.syncRemovals ?? false;
  const now = options.now ?? (() => new Date().toISOString());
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
