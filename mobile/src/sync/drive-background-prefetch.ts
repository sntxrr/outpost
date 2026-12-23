import { parseLatestSeq, type OutpostApiClient } from '@outpost/api-client';
import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';

import {
  MOBILE_CAPABILITIES,
  hasCapability,
  type CapabilitySource,
} from '../auth/capabilities';
import type { DriveItem, DriveListing } from '../screens/drive/drive-logic';
import {
  DRIVE_RECURSIVE_DEFAULT_LIMIT,
  DriveRequestError,
  driveItemToCachedInput,
  driveQueryKeys,
  fetchDriveItem,
  fetchDriveListing,
  fetchDriveListingWithSeq,
  fetchDriveRecursivePage,
  fetchDriveTags,
  markCachedDriveFolderListed,
  readCachedDriveFolderChildrenFromDb,
  readCachedDriveListingWithMetaFromDb,
  readCachedDriveTreeMetaFromDb,
  readCachedDriveViewListingWithMetaFromDb,
  writeCachedDriveTreeMetaToDb,
  writeCachedDriveViewListingToDb,
} from '../screens/drive/drive-queries';
import {
  createDiskFullGuard,
  deleteCachedDriveSubtree,
  getCachedDriveItem,
  isDiskFullError,
  reconcileCachedDriveTree,
  runWithDiskFullGuard,
  upsertCachedDriveItems,
  type DiskFullGuard,
} from '../storage/bulk-cache';
import type { CacheStore } from '../storage/cache-db';
import { evictDriveSearchItems, upsertDriveItemsFromListing } from '../storage/search-index';
import type { SyncChangeItem } from './types';

const ME_PREFERENCES_QUERY_KEY = ['me', 'preferences'] as const;

export const DRIVE_BFS_CHECKPOINT_KEY = 'drive:cached:bfs:checkpoint';

export const DRIVE_RECURSIVE_FULL_BUDGET_MAX_PAGES = 200;
export const DRIVE_RECURSIVE_SHORT_BUDGET_MAX_PAGES = 20;
export const DRIVE_BFS_DEFAULT_CONCURRENCY = 4;
export const DRIVE_BFS_PAGE_LIMIT = 200;
export const DRIVE_BFS_SHORT_BUDGET_MAX_FOLDERS = 25;
export const DRIVE_BFS_MAX_PAGES_PER_FOLDER = 25;
export const DRIVE_STARRED_MAX_PAGES = 20;
export const DRIVE_DELTA_REPLAY_PAGE_LIMIT = 200;
export const DRIVE_DELTA_REPLAY_MAX_PAGES = 50;
export const DRIVE_DELTA_REPLAY_MAX_UPSERTS = 250;
export const DRIVE_DELTA_FETCH_CONCURRENCY = 4;
export const MAX_TARGET_DRIVE_ITEM_FETCHES = 20;

export type DrivePrefetchBudget = 'short' | 'full';
export type DrivePrefetchStrategy = 'recursive' | 'bfs' | 'incremental';

export interface RunDriveBackgroundPrefetchOptions {
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  readonly queryClient?: QueryClient;
  /**
   * Server-advertised capabilities (ADR-0037). When `drive_recursive_list` is
   * present, consumes `GET /api/v1/drive/items?recursive=true` + delta replay;
   * otherwise falls back to capped-concurrency BFS folder listing.
   */
  readonly capabilities?: CapabilitySource;
  /**
   * Whether hidden files are enabled in the user's preferences (controls which
   * launch-snapshot `QueryClient` keys and Recent/Starred queries are warmed).
   * Full-tree metadata always fetches with `show_hidden=true` so toggling
   * hidden files works offline without losing hidden rows.
   */
  readonly showHidden?: boolean;
  readonly budget?: DrivePrefetchBudget;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  /** Optional changed Drive item IDs from quiet foreground delta catch-up. */
  readonly targetItemIds?: readonly string[];
  /** Optional overrides for deterministic pagination/concurrency testing. */
  readonly recursivePageLimit?: number;
  readonly maxRecursivePages?: number;
  readonly bfsConcurrency?: number;
  readonly bfsPageLimit?: number;
  readonly maxBfsFolders?: number;
}

export interface DriveBackgroundPrefetchResult {
  readonly strategy: DrivePrefetchStrategy;
  readonly treeComplete: boolean;
  readonly itemsCached: number;
  readonly foldersVisited: number;
  readonly recursivePagesFetched: number;
  readonly deltaChangesReplayed: number;
  readonly recentCount: number;
  readonly starredCount: number;
  readonly tagsCount: number;
  readonly stoppedOnDiskFull: boolean;
  readonly failedSteps: readonly string[];
}

interface DriveBfsCheckpoint {
  readonly remainingQueue: readonly (string | null)[];
  readonly visited: readonly string[];
  readonly observedIds: readonly string[];
  readonly page1Seq: string | null;
  readonly startedAtIso: string;
}

// Serialize full-tree runs per CacheStore and track mid-run delete tombstones
// so overlapping runs never interleave and deleted items are never resurrected.
const activeRunTailByCache = new WeakMap<CacheStore, Promise<void>>();
const activeDeletedIdsByCache = new WeakMap<CacheStore, Set<string>>();

async function withSerializedDrivePrefetch<T>(
  cacheStore: CacheStore,
  run: (deletedDuringRun: Set<string>) => Promise<T>,
): Promise<T> {
  const previous = activeRunTailByCache.get(cacheStore) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  activeRunTailByCache.set(cacheStore, chained);

  await previous;
  const deletedDuringRun = new Set<string>();
  activeDeletedIdsByCache.set(cacheStore, deletedDuringRun);
  try {
    return await run(deletedDuringRun);
  } finally {
    if (activeDeletedIdsByCache.get(cacheStore) === deletedDuringRun) {
      activeDeletedIdsByCache.delete(cacheStore);
    }
    release();
    if (activeRunTailByCache.get(cacheStore) === chained) {
      activeRunTailByCache.delete(cacheStore);
    }
  }
}

function resolveDrivePrefetchShowHidden(
  queryClient: QueryClient | undefined,
  explicitShowHidden?: boolean,
): boolean {
  if (explicitShowHidden !== undefined) {
    return explicitShowHidden;
  }
  const prefs = queryClient?.getQueryData<{ readonly show_hidden_files?: boolean | null }>(
    ME_PREFERENCES_QUERY_KEY,
  );
  return Boolean(prefs?.show_hidden_files);
}

function isDriveItemResourceType(resourceType: string): boolean {
  const normalized = resourceType.trim().toLowerCase();
  return normalized === 'item' || normalized === 'drive_item' || normalized === '';
}

function parseChangeSeq(value: unknown): bigint | undefined {
  if (typeof value === 'bigint') {
    return value >= 0n ? value : undefined;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      return undefined;
    }
    return BigInt(value);
  }
  if (typeof value === 'string') {
    return parseLatestSeq(value);
  }
  return undefined;
}

function deleteSubtreeFromSnapshot(snapshot: Map<string, DriveItem>, targetId: string): string[] {
  const existing = snapshot.get(targetId);
  const normalizedPath = existing?.path?.trim().replace(/\/+$/u, '') ?? '';
  const pathPrefix = normalizedPath ? `${normalizedPath}/` : '';
  const removed = new Set<string>([targetId]);

  if (pathPrefix) {
    for (const [id, item] of snapshot) {
      if (id === targetId || item.parent_id === targetId || item.path.startsWith(pathPrefix)) {
        removed.add(id);
      }
    }
  } else {
    let changed = true;
    while (changed) {
      changed = false;
      for (const [id, item] of snapshot) {
        if (!removed.has(id) && item.parent_id && removed.has(item.parent_id)) {
          removed.add(id);
          changed = true;
        }
      }
    }
  }

  const out: string[] = [];
  for (const id of removed) {
    if (snapshot.delete(id)) {
      out.push(id);
    }
  }
  return out;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal | undefined,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const poolSize = Math.max(1, Math.min(Math.floor(concurrency), items.length));
  let cursor = 0;

  const runWorker = async () => {
    while (cursor < items.length) {
      if (signal?.aborted) {
        return;
      }
      const nextIndex = cursor;
      cursor += 1;
      await worker(items[nextIndex]!);
    }
  };

  await Promise.all(Array.from({ length: poolSize }, () => runWorker()));
}

async function readBfsCheckpoint(cacheStore: CacheStore): Promise<DriveBfsCheckpoint | null> {
  if (typeof cacheStore.getValue !== 'function') {
    return null;
  }
  const raw = await cacheStore.getValue<unknown>(DRIVE_BFS_CHECKPOINT_KEY).catch(() => null);
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const rec = raw as Partial<DriveBfsCheckpoint>;
  if (
    !Array.isArray(rec.remainingQueue) ||
    !Array.isArray(rec.visited) ||
    !Array.isArray(rec.observedIds) ||
    typeof rec.startedAtIso !== 'string' ||
    rec.remainingQueue.length === 0
  ) {
    return null;
  }
  return {
    remainingQueue: rec.remainingQueue.filter(
      (entry): entry is string | null => entry === null || typeof entry === 'string',
    ),
    visited: rec.visited.filter((entry): entry is string => typeof entry === 'string'),
    observedIds: rec.observedIds.filter((entry): entry is string => typeof entry === 'string'),
    page1Seq: typeof rec.page1Seq === 'string' && rec.page1Seq.trim() ? rec.page1Seq.trim() : null,
    startedAtIso: rec.startedAtIso,
  };
}

async function writeBfsCheckpoint(
  cacheStore: CacheStore,
  checkpoint: DriveBfsCheckpoint | null,
  options: { readonly diskFullGuard: DiskFullGuard; readonly now: string },
): Promise<boolean> {
  if (typeof cacheStore.setValue !== 'function') {
    return true;
  }
  const res = await options.diskFullGuard.run(() =>
    cacheStore.setValue(DRIVE_BFS_CHECKPOINT_KEY, checkpoint, options.now),
  );
  return res.ok;
}

/**
 * Safely seeds or invalidates a `QueryClient` entry:
 * - If empty (unvisited tab): seeds with `updatedAt: 0` so the screen renders
 *   cached data on the first frame while still refreshing quietly on open.
 * - If headless persistence is requested and the existing infinite query only
 *   holds page 1: updates with `updatedAt: 0` and persists to `query_snapshots`.
 * - If already loaded/scrolled in memory: invalidates instead of collapsing
 *   multi-page scroll state or marking stale data artificially fresh.
 */
async function syncQueryClientEntry<T>(options: {
  readonly queryClient: QueryClient | undefined;
  readonly queryKey: QueryKey;
  readonly data: T;
  readonly isInfinite?: boolean;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  readonly diskFullGuard: DiskFullGuard;
  readonly signal?: AbortSignal;
}): Promise<boolean> {
  const { queryClient, queryKey, data, isInfinite, onPersistQueryKey, diskFullGuard, signal } =
    options;
  if (!queryClient || signal?.aborted) {
    return true;
  }
  const existing = queryClient.getQueryData(queryKey);
  const existingPagesCount =
    isInfinite &&
    existing !== null &&
    typeof existing === 'object' &&
    Array.isArray((existing as { readonly pages?: unknown }).pages)
      ? (existing as { readonly pages: readonly unknown[] }).pages.length
      : 0;

  if (existing === undefined) {
    queryClient.setQueryData(queryKey, data, { updatedAt: 0 });
    if (onPersistQueryKey) {
      const res = await diskFullGuard.run(() => onPersistQueryKey(queryKey));
      return res.ok;
    }
    return true;
  }

  if (onPersistQueryKey && (!isInfinite || existingPagesCount <= 1)) {
    queryClient.setQueryData(queryKey, data, { updatedAt: 0 });
    const res = await diskFullGuard.run(() => onPersistQueryKey(queryKey));
    return res.ok;
  }

  void queryClient.invalidateQueries({ queryKey, exact: true });
  return true;
}

interface ReplayDriveDeltaResult {
  readonly complete: boolean;
  readonly tooManyUpserts: boolean;
  readonly changesReplayed: number;
  readonly upsertedItems: readonly DriveItem[];
  readonly deletedIds: readonly string[];
}

/**
 * Replays `GET /api/v1/sync/changes?since=<page1_seq>&pillars=drive` after
 * a `recursive=true` or BFS listing completes, reconciling any concurrent
 * renames, moves, additions, or deletes that occurred mid-listing.
 */
async function replayDriveDeltaChanges(options: {
  readonly apiClient: OutpostApiClient;
  readonly sinceSeq: bigint;
  readonly snapshot: Map<string, DriveItem>;
  readonly deletedDuringRun: ReadonlySet<string>;
  readonly signal?: AbortSignal;
}): Promise<ReplayDriveDeltaResult> {
  const { apiClient, snapshot, deletedDuringRun, signal } = options;
  let currentSince = options.sinceSeq;
  let changesReplayed = 0;
  const effectiveOps = new Map<string, 'upsert' | 'delete'>();
  let complete = false;

  for (let page = 0; page < DRIVE_DELTA_REPLAY_MAX_PAGES; page += 1) {
    if (signal?.aborted) {
      return {
        complete: false,
        tooManyUpserts: false,
        changesReplayed,
        upsertedItems: [],
        deletedIds: [],
      };
    }
    const sinceParam =
      currentSince <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(currentSince)
        : (currentSince.toString() as unknown as number);
    const res = await apiClient.GET('/api/v1/sync/changes', {
      signal,
      params: {
        query: {
          since: sinceParam,
          pillars: 'drive',
          limit: DRIVE_DELTA_REPLAY_PAGE_LIMIT,
        },
      },
    });
    if (!res.response.ok || !res.data) {
      return {
        complete: false,
        tooManyUpserts: false,
        changesReplayed,
        upsertedItems: [],
        deletedIds: [],
      };
    }

    const items = res.data.items ?? [];
    let maxPageSeq = currentSince;
    for (const change of items) {
      const chSeq = parseChangeSeq(change.seq);
      if (chSeq !== undefined && chSeq > maxPageSeq) {
        maxPageSeq = chSeq;
      }
      if (change.pillar.trim().toLowerCase() !== 'drive') {
        continue;
      }
      if (!isDriveItemResourceType(change.resource_type)) {
        continue;
      }
      const id = change.resource_id.trim();
      if (!id) {
        continue;
      }
      const op = change.op.trim().toLowerCase();
      if (op === 'delete') {
        effectiveOps.set(id, 'delete');
        changesReplayed += 1;
      } else if (op === 'upsert') {
        effectiveOps.set(id, 'upsert');
        changesReplayed += 1;
      }
    }

    if (!res.data.has_more) {
      complete = true;
      break;
    }
    if (maxPageSeq <= currentSince) {
      return {
        complete: false,
        tooManyUpserts: false,
        changesReplayed,
        upsertedItems: [],
        deletedIds: [],
      };
    }
    currentSince = maxPageSeq;
  }

  if (!complete || signal?.aborted) {
    return {
      complete: false,
      tooManyUpserts: false,
      changesReplayed,
      upsertedItems: [],
      deletedIds: [],
    };
  }

  const deletedIds: string[] = [];
  const upsertIds: string[] = [];
  for (const [id, op] of effectiveOps) {
    if (op === 'delete' || deletedDuringRun.has(id)) {
      deletedIds.push(id, ...deleteSubtreeFromSnapshot(snapshot, id));
    } else {
      upsertIds.push(id);
    }
  }

  // If a huge folder move generated hundreds/thousands of descendant upserts mid-listing,
  // avoid issuing thousands of single-item GETs and let the caller restart cleanly.
  if (upsertIds.length > DRIVE_DELTA_REPLAY_MAX_UPSERTS) {
    return {
      complete: false,
      tooManyUpserts: true,
      changesReplayed,
      upsertedItems: [],
      deletedIds: Array.from(new Set(deletedIds)),
    };
  }

  const upsertedItems: DriveItem[] = [];
  let fetchFailed = false;
  await runWithConcurrency(upsertIds, DRIVE_DELTA_FETCH_CONCURRENCY, signal, async (id) => {
    if (deletedDuringRun.has(id)) {
      deletedIds.push(id, ...deleteSubtreeFromSnapshot(snapshot, id));
      return;
    }
    try {
      const item = await fetchDriveItem(apiClient, id, { showHidden: true, signal });
      if (deletedDuringRun.has(item.id)) {
        deletedIds.push(item.id, ...deleteSubtreeFromSnapshot(snapshot, item.id));
        return;
      }
      snapshot.set(item.id, item);
      upsertedItems.push(item);
    } catch (error) {
      if (error instanceof DriveRequestError && error.status === 404) {
        deletedIds.push(id, ...deleteSubtreeFromSnapshot(snapshot, id));
        return;
      }
      if (!signal?.aborted) {
        fetchFailed = true;
      }
    }
  });

  if (fetchFailed || signal?.aborted) {
    return {
      complete: false,
      tooManyUpserts: false,
      changesReplayed,
      upsertedItems,
      deletedIds: Array.from(new Set(deletedIds)),
    };
  }

  return {
    complete: true,
    tooManyUpserts: false,
    changesReplayed,
    upsertedItems,
    deletedIds: Array.from(new Set(deletedIds)),
  };
}

/**
 * Prefetches full Drive folder tree metadata (never downloading file bytes beyond
 * `Available Offline`) plus separate Recent and Starred queries into `cache.db`
 * (`drive_cached_items`, `cache_values`, and FTS5) and `QueryClient` (#1327).
 *
 * - Fetches Recent and Starred first so even a short/interrupted background wakeup
 *   always warms those views.
 * - On quiet foreground delta sync (`budget: 'short'` with `targetItemIds`), updates
 *   only the changed items when the tree is already complete instead of re-listing
 *   the entire tree.
 * - Persists every recursive page and BFS folder incrementally as it arrives so an
 *   interrupted wakeup never discards progress, and resumes BFS checkpoints on older
 *   servers lacking `drive_recursive_list`.
 * - Replays `GET /api/v1/sync/changes?since=<page1_seq>&pillars=drive` on BOTH
 *   `recursive=true` and BFS paths before sweeping stale rows older than the run start.
 * - Serializes overlapping tree runs per `CacheStore` and stops cleanly on disk-full.
 */
export async function runDriveBackgroundPrefetch(
  options: RunDriveBackgroundPrefetchOptions,
): Promise<DriveBackgroundPrefetchResult> {
  return withSerializedDrivePrefetch(options.cacheStore, (deletedDuringRun) =>
    runDriveBackgroundPrefetchSerialized(options, deletedDuringRun),
  );
}

async function runDriveBackgroundPrefetchSerialized(
  options: RunDriveBackgroundPrefetchOptions,
  deletedDuringRun: Set<string>,
): Promise<DriveBackgroundPrefetchResult> {
  const { apiClient, cacheStore, queryClient, signal, onPersistQueryKey } = options;
  const nowMs = (options.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const budget: DrivePrefetchBudget = options.budget ?? 'full';
  const showHidden = resolveDrivePrefetchShowHidden(queryClient, options.showHidden);
  const diskFullGuard = options.diskFullGuard ?? createDiskFullGuard();

  const useRecursive = hasCapability(
    options.capabilities,
    MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST,
  );
  let strategy: DrivePrefetchStrategy = useRecursive ? 'recursive' : 'bfs';

  const failedSteps: string[] = [];
  let treeComplete = false;
  let itemsCached = 0;
  let foldersVisited = 0;
  let recursivePagesFetched = 0;
  let deltaChangesReplayed = 0;
  let recentCount = 0;
  let starredCount = 0;
  let tagsCount = 0;

  const makeResult = (stoppedOnDiskFull: boolean): DriveBackgroundPrefetchResult => ({
    strategy,
    treeComplete,
    itemsCached,
    foldersVisited,
    recursivePagesFetched,
    deltaChangesReplayed,
    recentCount,
    starredCount,
    tagsCount,
    stoppedOnDiskFull,
    failedSteps,
  });

  if (signal?.aborted || diskFullGuard.isDiskFull()) {
    return makeResult(diskFullGuard.isDiskFull());
  }

  const persistBatch = async (batch: readonly DriveItem[]): Promise<boolean> => {
    const filtered = batch.filter((item) => !deletedDuringRun.has(item.id));
    if (filtered.length === 0) {
      return true;
    }
    if (typeof cacheStore.withTransaction === 'function') {
      const writeRes = await upsertCachedDriveItems(
        cacheStore,
        filtered.map(driveItemToCachedInput),
        { priority: 'background', diskFullGuard, now: nowIso },
      );
      itemsCached += writeRes.writtenCount;
      if (writeRes.stoppedOnDiskFull) {
        return false;
      }
    } else {
      itemsCached += filtered.length;
    }
    const ftsRes = await diskFullGuard.run(() =>
      upsertDriveItemsFromListing(cacheStore, filtered),
    );
    return ftsRes.ok;
  };

  // -------------------------------------------------------------------------
  // 1. Separate Recent & Starred queries FIRST (fast, survives short wakeups)
  // -------------------------------------------------------------------------
  if (!signal?.aborted && !diskFullGuard.isDiskFull()) {
    try {
      const recentPage = await fetchDriveListing(apiClient, {
        view: 'recent',
        sort: 'modified',
        order: 'desc',
        showHidden,
        signal,
      });
      const recentItems = (recentPage.items ?? []).filter((item) => !deletedDuringRun.has(item.id));
      recentCount = recentItems.length;
      const saved = await writeCachedDriveViewListingToDb(
        cacheStore,
        'recent',
        showHidden,
        { ...recentPage, items: recentItems },
        { diskFullGuard, now: nowIso },
      );
      if (!saved) {
        return makeResult(true);
      }
      if (recentItems.length > 0) {
        if (!(await persistBatch(recentItems))) {
          return makeResult(true);
        }
      }
      const recentKey = driveQueryKeys.listing('recent', null, 'modified', 'desc', showHidden);
      const synced = await syncQueryClientEntry<InfiniteData<DriveListing, string | null>>({
        queryClient,
        queryKey: recentKey,
        data: { pages: [{ ...recentPage, items: recentItems }], pageParams: [null] },
        isInfinite: true,
        onPersistQueryKey,
        diskFullGuard,
        signal,
      });
      if (!synced) {
        return makeResult(true);
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (!signal?.aborted) {
        failedSteps.push('drive:recent');
      }
    }
  }

  if (!signal?.aborted && !diskFullGuard.isDiskFull()) {
    try {
      const allStarred: DriveItem[] = [];
      let starredCursor: string | null = null;
      let starredFirstPage: DriveListing | null = null;
      let starredHasMore = false;

      for (let pageIdx = 0; pageIdx < DRIVE_STARRED_MAX_PAGES; pageIdx += 1) {
        if (signal?.aborted || diskFullGuard.isDiskFull()) {
          starredHasMore = true;
          break;
        }
        const page = await fetchDriveListing(apiClient, {
          view: 'starred',
          sort: 'name',
          order: 'asc',
          showHidden,
          cursor: starredCursor,
          signal,
        });
        const pageItems = (page.items ?? []).filter((item) => !deletedDuringRun.has(item.id));
        if (pageIdx === 0) {
          starredFirstPage = { ...page, items: pageItems };
        }
        allStarred.push(...pageItems);
        if (!page.has_more) {
          starredHasMore = false;
          break;
        }
        if (!page.next_cursor || page.next_cursor === starredCursor) {
          starredHasMore = true;
          break;
        }
        starredHasMore = true;
        starredCursor = page.next_cursor;
      }

      starredCount = allStarred.length;
      const saved = await writeCachedDriveViewListingToDb(
        cacheStore,
        'starred',
        showHidden,
        {
          items: allStarred,
          breadcrumbs: [],
          has_more: starredHasMore,
          next_cursor: null,
        },
        { diskFullGuard, now: nowIso },
      );
      if (!saved) {
        return makeResult(true);
      }
      if (allStarred.length > 0) {
        if (!(await persistBatch(allStarred))) {
          return makeResult(true);
        }
      }
      if (starredFirstPage) {
        const starredKey = driveQueryKeys.listing('starred', null, 'name', 'asc', showHidden);
        const synced = await syncQueryClientEntry<InfiniteData<DriveListing, string | null>>({
          queryClient,
          queryKey: starredKey,
          data: { pages: [starredFirstPage], pageParams: [null] },
          isInfinite: true,
          onPersistQueryKey,
          diskFullGuard,
          signal,
        });
        if (!synced) {
          return makeResult(true);
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (!signal?.aborted) {
        failedSteps.push('drive:starred');
      }
    }
  }

  // -------------------------------------------------------------------------
  // 2. Incremental fast path for small quiet foreground deltas when the cached
  //    tree is already complete (avoids re-listing the whole tree per rename/upload)
  // -------------------------------------------------------------------------
  const cleanTargetItemIds = Array.from(
    new Set(
      (options.targetItemIds ?? [])
        .map((id) => id.trim())
        .filter((id) => id.length > 0 && !deletedDuringRun.has(id)),
    ),
  );
  const [existingTreeMeta, existingBfsCheckpoint] = await Promise.all([
    readCachedDriveTreeMetaFromDb(cacheStore),
    readBfsCheckpoint(cacheStore),
  ]);

  let handledIncrementally = false;
  if (
    budget === 'short' &&
    cleanTargetItemIds.length > 0 &&
    cleanTargetItemIds.length <= MAX_TARGET_DRIVE_ITEM_FETCHES &&
    Boolean(existingTreeMeta?.complete) &&
    existingBfsCheckpoint === null &&
    !signal?.aborted &&
    !diskFullGuard.isDiskFull()
  ) {
    const fetchedTargets: DriveItem[] = [];
    const deletedTargets: string[] = [];
    let folderPathChanged = false;
    let targetFetchFailed = false;

    await runWithConcurrency(
      cleanTargetItemIds,
      DRIVE_DELTA_FETCH_CONCURRENCY,
      signal,
      async (id) => {
        if (deletedDuringRun.has(id)) {
          deletedTargets.push(id);
          return;
        }
        try {
          const prev = await getCachedDriveItem<DriveItem>(cacheStore, id).catch(() => null);
          const item = await fetchDriveItem(apiClient, id, { showHidden: true, signal });
          if (deletedDuringRun.has(item.id)) {
            deletedTargets.push(item.id);
            return;
          }
          if (item.kind === 'folder' && prev && prev.path !== item.path) {
            // A folder rename/move can change descendant paths; fall back to a tree sync.
            folderPathChanged = true;
          }
          fetchedTargets.push(item);
        } catch (error) {
          if (error instanceof DriveRequestError && error.status === 404) {
            deletedTargets.push(id);
            return;
          }
          if (!signal?.aborted) {
            targetFetchFailed = true;
          }
        }
      },
    );

    if (!folderPathChanged && !targetFetchFailed && !signal?.aborted && !diskFullGuard.isDiskFull()) {
      if (fetchedTargets.length > 0) {
        if (!(await persistBatch(fetchedTargets))) {
          return makeResult(true);
        }
      }
      for (const id of deletedTargets) {
        await runWithDiskFullGuard(() => deleteCachedDriveSubtree(cacheStore, id)).catch(
          () => undefined,
        );
      }
      if (deletedTargets.length > 0) {
        await runWithDiskFullGuard(() => evictDriveSearchItems(cacheStore, deletedTargets)).catch(
          () => undefined,
        );
      }
      strategy = 'incremental';
      treeComplete = true;
      handledIncrementally = true;
    }
  }

  // -------------------------------------------------------------------------
  // 3. Full Drive tree metadata (recursive=true or resumable capped-BFS)
  // -------------------------------------------------------------------------
  if (!handledIncrementally && !signal?.aborted && !diskFullGuard.isDiskFull()) {
    const snapshot = new Map<string, DriveItem>();
    const deletedFromDelta = new Set<string>();
    let sweepCutoffIso = nowIso;

    if (useRecursive) {
      const pageLimit = options.recursivePageLimit ?? DRIVE_RECURSIVE_DEFAULT_LIMIT;
      const maxPages =
        options.maxRecursivePages ??
        (budget === 'short'
          ? DRIVE_RECURSIVE_SHORT_BUDGET_MAX_PAGES
          : DRIVE_RECURSIVE_FULL_BUDGET_MAX_PAGES);

      const maxAttempts = 2;
      let listingComplete = false;
      let deltaComplete = false;

      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        if (signal?.aborted || diskFullGuard.isDiskFull()) {
          break;
        }
        snapshot.clear();
        deletedFromDelta.clear();
        listingComplete = false;
        deltaComplete = false;

        let cursor: string | null = null;
        let page1Seq: bigint | undefined;

        for (let pageIdx = 0; pageIdx < maxPages; pageIdx += 1) {
          if (signal?.aborted || diskFullGuard.isDiskFull()) {
            break;
          }
          try {
            const res = await fetchDriveRecursivePage(apiClient, {
              showHidden: true,
              cursor,
              limit: pageLimit,
              signal,
            });
            recursivePagesFetched += 1;
            if (pageIdx === 0) {
              page1Seq = res.latestSeq;
            }
            const pageItems = (res.listing.items ?? []).filter(
              (item) => !deletedDuringRun.has(item.id),
            );
            for (const item of pageItems) {
              snapshot.set(item.id, item);
            }
            // Persist each page incrementally so an interrupted wakeup keeps progress.
            if (!(await persistBatch(pageItems))) {
              return makeResult(true);
            }
            if (!res.listing.has_more) {
              listingComplete = true;
              break;
            }
            if (!res.listing.next_cursor || res.listing.next_cursor === cursor) {
              // Malformed pagination cursor: treat as incomplete, never sweep!
              listingComplete = false;
              break;
            }
            cursor = res.listing.next_cursor;
          } catch (error) {
            if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
              return makeResult(true);
            }
            if (!signal?.aborted) {
              failedSteps.push('drive:recursive_list');
            }
            break;
          }
        }

        if (!listingComplete || signal?.aborted) {
          break;
        }
        if (page1Seq === undefined) {
          // Missing X-Outpost-Latest-Seq: cannot guarantee replay consistency, so skip sweep.
          deltaComplete = false;
          break;
        }

        try {
          const replay = await replayDriveDeltaChanges({
            apiClient,
            sinceSeq: page1Seq,
            snapshot,
            deletedDuringRun,
            signal,
          });
          deltaChangesReplayed += replay.changesReplayed;
          for (const id of replay.deletedIds) {
            deletedFromDelta.add(id);
          }
          if (replay.upsertedItems.length > 0) {
            if (!(await persistBatch(replay.upsertedItems))) {
              return makeResult(true);
            }
          }
          if (replay.tooManyUpserts && attempt + 1 < maxAttempts) {
            // Large folder move happened mid-listing; restart listing cleanly once.
            continue;
          }
          if (replay.complete) {
            deltaComplete = true;
          } else if (!signal?.aborted) {
            failedSteps.push('drive:delta_replay');
          }
          break;
        } catch (error) {
          if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
            return makeResult(true);
          }
          if (!signal?.aborted) {
            failedSteps.push('drive:delta_replay');
          }
          break;
        }
      }

      treeComplete = listingComplete && deltaComplete && !signal?.aborted;
    } else {
      // Older-server fallback: resumable capped-concurrency BFS folder listing.
      const concurrency = Math.max(
        1,
        Math.floor(options.bfsConcurrency ?? DRIVE_BFS_DEFAULT_CONCURRENCY),
      );
      const pageLimit = Math.max(
        1,
        Math.min(200, Math.floor(options.bfsPageLimit ?? DRIVE_BFS_PAGE_LIMIT)),
      );
      const maxFolders =
        options.maxBfsFolders !== undefined
          ? Math.max(1, Math.floor(options.maxBfsFolders))
          : budget === 'short'
            ? DRIVE_BFS_SHORT_BUDGET_MAX_FOLDERS
            : Number.POSITIVE_INFINITY;

      const resumed = existingBfsCheckpoint;
      const queue: (string | null)[] = resumed ? [...resumed.remainingQueue] : [null];
      const visited = new Set<string>(resumed ? resumed.visited : ['']);
      const observedIds = new Set<string>(resumed ? resumed.observedIds : []);
      let page1Seq: bigint | undefined = resumed?.page1Seq
        ? parseLatestSeq(resumed.page1Seq)
        : undefined;
      if (resumed) {
        sweepCutoffIso = resumed.startedAtIso;
      }

      let activeWorkers = 0;
      const inFlightParents = new Set<string | null>();
      let bfsComplete = true;
      let hitFolderCap = false;
      let hadFolderError = false;
      const waiters: (() => void)[] = [];

      const wakeAll = () => {
        while (waiters.length > 0) {
          waiters.shift()!();
        }
      };

      const onAbort = () => wakeAll();
      signal?.addEventListener('abort', onAbort, { once: true });

      const runBfsWorker = async () => {
        for (;;) {
          if (signal?.aborted || diskFullGuard.isDiskFull()) {
            bfsComplete = false;
            return;
          }
          if (queue.length === 0) {
            if (activeWorkers === 0) {
              return;
            }
            await new Promise<void>((resolve) => {
              waiters.push(resolve);
            });
            continue;
          }
          if (foldersVisited >= maxFolders) {
            hitFolderCap = true;
            bfsComplete = false;
            wakeAll();
            return;
          }

          const parentId = queue.shift()!;
          foldersVisited += 1;
          activeWorkers += 1;
          inFlightParents.add(parentId);
          let completedThisFolder = false;
          try {
            let cursor: string | null = null;
            let folderPagesComplete = false;
            for (let pageIdx = 0; pageIdx < DRIVE_BFS_MAX_PAGES_PER_FOLDER; pageIdx += 1) {
              if (signal?.aborted || diskFullGuard.isDiskFull()) {
                bfsComplete = false;
                break;
              }
              const { listing, latestSeq } = await fetchDriveListingWithSeq(apiClient, {
                view: 'folder',
                parentId,
                showHidden: true,
                limit: pageLimit,
                cursor,
                signal,
              });
              if (parentId === null && pageIdx === 0 && page1Seq === undefined) {
                page1Seq = latestSeq;
              }
              const pageItems = (listing.items ?? []).filter(
                (item) => !deletedDuringRun.has(item.id),
              );
              for (const item of pageItems) {
                snapshot.set(item.id, item);
                observedIds.add(item.id);
                if (item.kind === 'folder' && !visited.has(item.id)) {
                  visited.add(item.id);
                  queue.push(item.id);
                }
              }
              // Wake idle BFS workers immediately so newly discovered subfolders start
              // fetching concurrently while this worker persists its batch to cache.db.
              if (queue.length > 0) {
                wakeAll();
              }
              // Persist each folder page incrementally so interrupted runs keep progress.
              if (!(await persistBatch(pageItems))) {
                bfsComplete = false;
                return;
              }
              if (!listing.has_more) {
                folderPagesComplete = true;
                break;
              }
              if (!listing.next_cursor || listing.next_cursor === cursor) {
                folderPagesComplete = false;
                break;
              }
              cursor = listing.next_cursor;
            }
            if (folderPagesComplete) {
              completedThisFolder = true;
              await markCachedDriveFolderListed(cacheStore, parentId, {
                diskFullGuard,
                now: nowIso,
              });
            } else if (!signal?.aborted) {
              bfsComplete = false;
            }
          } catch (error) {
            if (error instanceof DriveRequestError && error.status === 404 && parentId !== null) {
              // Subfolder was deleted/trashed between discovery and visit.
              completedThisFolder = true;
              deletedFromDelta.add(parentId);
              observedIds.delete(parentId);
              for (const removedId of deleteSubtreeFromSnapshot(snapshot, parentId)) {
                deletedFromDelta.add(removedId);
                observedIds.delete(removedId);
              }
            } else if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
              bfsComplete = false;
              return;
            } else if (!signal?.aborted) {
              bfsComplete = false;
              hadFolderError = true;
              failedSteps.push(`drive:bfs:${parentId ?? 'root'}`);
            }
          } finally {
            inFlightParents.delete(parentId);
            if (!completedThisFolder && !hitFolderCap && !hadFolderError) {
              // Re-queue interrupted folder so checkpoint resumes it cleanly next run.
              queue.unshift(parentId);
            }
            activeWorkers -= 1;
            wakeAll();
          }
        }
      };

      try {
        await Promise.all(Array.from({ length: concurrency }, () => runBfsWorker()));
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }

      if (diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }

      // Persist BFS checkpoint if unvisited folders remain (cap hit or aborted),
      // or clear the checkpoint once the BFS queue has completely drained.
      const remainingToSave: (string | null)[] = [...inFlightParents, ...queue];
      if ((hitFolderCap || signal?.aborted) && remainingToSave.length > 0 && !hadFolderError) {
        const checkpointSaved = await writeBfsCheckpoint(
          cacheStore,
          {
            remainingQueue: remainingToSave,
            visited: [...visited],
            observedIds: [...observedIds],
            page1Seq: page1Seq !== undefined ? page1Seq.toString() : null,
            startedAtIso: sweepCutoffIso,
          },
          { diskFullGuard, now: nowIso },
        );
        if (!checkpointSaved) {
          return makeResult(true);
        }
        treeComplete = false;
      } else if (bfsComplete && !hitFolderCap && !signal?.aborted) {
        // BFS drained completely: clear checkpoint and replay Drive deltas since page1Seq.
        await writeBfsCheckpoint(cacheStore, null, { diskFullGuard, now: nowIso });
        if (page1Seq !== undefined) {
          try {
            const replay = await replayDriveDeltaChanges({
              apiClient,
              sinceSeq: page1Seq,
              snapshot,
              deletedDuringRun,
              signal,
            });
            deltaChangesReplayed += replay.changesReplayed;
            for (const id of replay.deletedIds) {
              deletedFromDelta.add(id);
              observedIds.delete(id);
            }
            for (const item of replay.upsertedItems) {
              observedIds.add(item.id);
            }
            if (replay.upsertedItems.length > 0) {
              if (!(await persistBatch(replay.upsertedItems))) {
                return makeResult(true);
              }
            }
            if (replay.complete) {
              treeComplete = true;
            } else if (!signal?.aborted) {
              failedSteps.push('drive:delta_replay');
              treeComplete = false;
            }
          } catch (error) {
            if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
              return makeResult(true);
            }
            if (!signal?.aborted) {
              failedSteps.push('drive:delta_replay');
            }
            treeComplete = false;
          }
        } else {
          // Older server omitted X-Outpost-Latest-Seq: skip destructive sweep.
          treeComplete = false;
        }

        // Seed snapshot with every observed ID from resumed runs for sweep reconciliation.
        if (treeComplete) {
          for (const id of observedIds) {
            if (!snapshot.has(id) && !deletedFromDelta.has(id) && !deletedDuringRun.has(id)) {
              // Keep previously persisted resumed rows in observedIds by adding placeholder key tracking below.
              snapshot.set(id, {
                id,
                kind: 'file',
                name: '',
                path: '',
                hidden: false,
                starred: false,
                size_bytes: 0,
              });
            }
          }
        }
      } else {
        treeComplete = false;
      }
    }

    // Reconcile deletions & stale rows ONLY after a verified complete tree walk + replay.
    if (!signal?.aborted && !diskFullGuard.isDiskFull()) {
      const liveIds = new Set<string>();
      for (const id of snapshot.keys()) {
        if (!deletedDuringRun.has(id)) {
          liveIds.add(id);
        }
      }

      const evictFromSearch = new Set<string>();
      for (const id of deletedFromDelta) {
        if (!liveIds.has(id)) {
          evictFromSearch.add(id);
        }
      }
      for (const id of deletedDuringRun) {
        evictFromSearch.add(id);
      }

      // Immediately delete explicit delta tombstones from `drive_cached_items`.
      for (const id of evictFromSearch) {
        if (typeof cacheStore.withTransaction === 'function') {
          await runWithDiskFullGuard(() => deleteCachedDriveSubtree(cacheStore, id)).catch(
            () => undefined,
          );
        }
      }

      if (treeComplete && typeof cacheStore.withTransaction === 'function') {
        const reconcileRes = await reconcileCachedDriveTree(cacheStore, [...liveIds], {
          onlyAtOrBeforeCachedAt: sweepCutoffIso,
          priority: 'background',
          diskFullGuard,
        });
        if (reconcileRes.stoppedOnDiskFull) {
          return makeResult(true);
        }
        for (const sweptId of reconcileRes.deletedIds) {
          if (!liveIds.has(sweptId)) {
            evictFromSearch.add(sweptId);
          }
        }
        const metaOk = await writeCachedDriveTreeMetaToDb(
          cacheStore,
          {
            complete: true,
            strategy: useRecursive ? 'recursive' : 'bfs',
            syncedAt: nowIso,
            itemCount: liveIds.size,
          },
          { diskFullGuard, now: nowIso },
        );
        if (!metaOk) {
          return makeResult(true);
        }
      }

      if (evictFromSearch.size > 0 && !diskFullGuard.isDiskFull()) {
        await runWithDiskFullGuard(() =>
          evictDriveSearchItems(cacheStore, [...evictFromSearch]),
        ).catch(() => undefined);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 4. Best-effort Drive tags + seed/invalidate compact launch snapshots
  // -------------------------------------------------------------------------
  if (!signal?.aborted && !diskFullGuard.isDiskFull()) {
    try {
      const tags = await fetchDriveTags(apiClient, { signal, cacheStore, diskFullGuard });
      if (diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      tagsCount = tags.length;
      const synced = await syncQueryClientEntry({
        queryClient,
        queryKey: driveQueryKeys.tags,
        data: tags,
        onPersistQueryKey,
        diskFullGuard,
        signal,
      });
      if (!synced) {
        return makeResult(true);
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      // Tags are best-effort metadata; tree + Recent + Starred still succeed.
    }
  }

  if (queryClient && !signal?.aborted && !diskFullGuard.isDiskFull()) {
    const cachedRoot = await readCachedDriveListingWithMetaFromDb(cacheStore, {
      view: 'folder',
      folderId: null,
      sort: 'name',
      order: 'asc',
      showHidden,
    }).catch(() => null);
    if (cachedRoot?.hasCachedData) {
      const rootKey = driveQueryKeys.listing('folder', null, 'name', 'asc', showHidden);
      const synced = await syncQueryClientEntry<InfiniteData<DriveListing, string | null>>({
        queryClient,
        queryKey: rootKey,
        data: { pages: [cachedRoot.listing], pageParams: [null] },
        isInfinite: true,
        onPersistQueryKey,
        diskFullGuard,
        signal,
      });
      if (!synced) {
        return makeResult(true);
      }
    }

    const cachedRootFolders = await readCachedDriveFolderChildrenFromDb(cacheStore, {
      parentId: null,
      showHidden,
    }).catch(() => null);
    if (cachedRootFolders?.hasCachedData) {
      const foldersKey = driveQueryKeys.folders(null, showHidden);
      const synced = await syncQueryClientEntry<DriveItem[]>({
        queryClient,
        queryKey: foldersKey,
        data: cachedRootFolders.items,
        onPersistQueryKey,
        diskFullGuard,
        signal,
      });
      if (!synced) {
        return makeResult(true);
      }
    }
  }

  return makeResult(diskFullGuard.isDiskFull());
}

/**
 * Reconciles `drive` delete tombstones from `/api/v1/sync/changes` or SSE
 * `item.changed` against `drive_cached_items`, Drive FTS5, and cached Recent /
 * Starred view snapshots. Also marks deleted IDs on any in-flight prefetch run
 * for `cacheStore` so deleted items are never resurrected mid-run.
 * Stops cleanly on disk-full errors without throwing.
 */
export async function reconcileDriveBulkCacheForSyncChanges(
  cacheStore: CacheStore,
  changes: readonly SyncChangeItem[],
): Promise<void> {
  if (typeof cacheStore.withTransaction !== 'function') {
    return;
  }

  const deletedIds = new Set<string>();
  for (const change of changes) {
    if (change.pillar.trim().toLowerCase() !== 'drive') {
      continue;
    }
    if (change.op.trim().toLowerCase() !== 'delete') {
      continue;
    }
    if (!isDriveItemResourceType(change.resource_type)) {
      continue;
    }
    const id = change.resource_id.trim();
    if (id) {
      deletedIds.add(id);
    }
  }

  if (deletedIds.size === 0) {
    return;
  }

  const activeDeletedSet = activeDeletedIdsByCache.get(cacheStore);
  if (activeDeletedSet) {
    for (const id of deletedIds) {
      activeDeletedSet.add(id);
    }
  }

  const deletedPathPrefixes: string[] = [];
  for (const id of deletedIds) {
    const existing = await getCachedDriveItem<DriveItem>(cacheStore, id).catch(() => null);
    const normalizedPath = existing?.path?.trim().replace(/\/+$/u, '');
    if (normalizedPath) {
      deletedPathPrefixes.push(`${normalizedPath}/`);
    }
    await runWithDiskFullGuard(() => deleteCachedDriveSubtree(cacheStore, id)).catch(
      () => undefined,
    );
  }
  await runWithDiskFullGuard(() => evictDriveSearchItems(cacheStore, [...deletedIds])).catch(
    () => undefined,
  );

  // Prune deleted items (and descendants of deleted folders) from cached Recent and Starred snapshots immediately.
  for (const view of ['recent', 'starred'] as const) {
    for (const showHidden of [false, true] as const) {
      const existing = await readCachedDriveViewListingWithMetaFromDb(
        cacheStore,
        view,
        showHidden,
      ).catch(() => null);
      if (!existing || existing.items.length === 0) {
        continue;
      }
      const pruned = existing.items.filter(
        (item) =>
          !deletedIds.has(item.id) &&
          !(item.parent_id && deletedIds.has(item.parent_id)) &&
          !deletedPathPrefixes.some((prefix) => item.path.startsWith(prefix)),
      );
      if (pruned.length !== existing.items.length) {
        await writeCachedDriveViewListingToDb(cacheStore, view, showHidden, {
          items: pruned,
          breadcrumbs: [],
          has_more: existing.hasMore,
          next_cursor: null,
        }).catch(() => undefined);
      }
    }
  }
}
