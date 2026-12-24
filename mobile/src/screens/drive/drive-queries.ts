import { parseLatestSeq, type components, type OutpostApiClient } from '@outpost/api-client';
import {
  onlineManager,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
  type UseInfiniteQueryResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';

import { isAbortError } from '../../core/http';
import { useOptionalMobileRuntime } from '../../core/mobile-runtime-context';
import {
  getCachedDriveBreadcrumbs,
  getCachedDriveFolderStats,
  listCachedDriveChildren,
  listCachedDriveRecent,
  listCachedDriveStarred,
  runWithDiskFullGuard,
  upsertCachedDriveItems,
  upsertDriveItemsFromListing,
  type CacheStore,
  type DiskFullGuard,
  type DriveCachedItemInput,
} from '../../storage';

import {
  acceptedJobId,
  searchHitToDriveItem,
  sortDriveItems,
  type DriveFolderLayout,
  type DriveItem,
  type DriveListing,
  type DriveOrder,
  type DriveS3Job,
  type DriveSort,
  type DriveTag,
  type DriveTrashListing,
} from './drive-logic';

export type DrivePreferences = components['schemas']['Preferences'];
export type DrivePreferencePatch = components['schemas']['PreferencePatch'];

/** Every Drive query lives under `['drive']`, so one invalidation refreshes the browser. */
/** `GET /api/v1/drive/search` sort values. */
export type DriveSearchSort = 'name' | 'newest' | 'oldest' | 'size';

/** The server search order closest to Drive's Sort + direction (Type sorts by name first). */
export function driveSearchSortFor(sort: DriveSort, order: DriveOrder): DriveSearchSort {
  if (sort === 'modified') {
    return order === 'desc' ? 'newest' : 'oldest';
  }
  return sort === 'size' ? 'size' : 'name';
}

export const driveQueryKeys = {
  all: ['drive'] as const,
  listing: (
    view: 'folder' | 'recent' | 'starred',
    folderId: string | null,
    sort: DriveSort,
    order: DriveOrder,
    showHidden: boolean,
  ) => ['drive', 'listing', view, folderId ?? 'root', sort, order, showHidden] as const,
  folders: (parentId: string | null, showHidden: boolean) =>
    ['drive', 'folders', parentId ?? 'root', showHidden] as const,
  tagged: (tag: string, showHidden: boolean, sort: DriveSearchSort) => ['drive', 'tagged', tag, showHidden, sort] as const,
  tags: ['drive', 'tags'] as const,
  trash: ['drive', 'trash'] as const,
  item: (id: string) => ['drive', 'item', id] as const,
  jobs: ['drive', 'jobs'] as const,
} as const;

/** Shared with Settings, Calendar and the shell badges. */
export const DRIVE_PREFERENCES_QUERY_KEY = ['me', 'preferences'] as const;

/** A failed Drive call, with the server's plain-language `detail` when it sent one. */
export class DriveRequestError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.name = 'DriveRequestError';
    this.status = status;
    this.code = code;
  }
}

function problemDetail(error: unknown): { detail: string | null; code: string | null } {
  if (!error || typeof error !== 'object') {
    return { detail: null, code: null };
  }
  const record = error as Record<string, unknown>;
  const detail =
    (typeof record.detail === 'string' && record.detail.trim()) ||
    (typeof record.title === 'string' && record.title.trim()) ||
    null;
  return { detail, code: typeof record.code === 'string' ? record.code : null };
}

function fail(result: { readonly error?: unknown; readonly response: Response }, fallback: string): never {
  const { detail, code } = problemDetail(result.error);
  throw new DriveRequestError(result.response.status, detail ?? fallback, code);
}

function unwrap<T>(
  result: { readonly data?: T; readonly error?: unknown; readonly response: Response },
  fallback: string,
): T {
  if (result.response.ok && result.data !== undefined) {
    return result.data;
  }
  return fail(result, fallback);
}

function requireOk(result: { readonly error?: unknown; readonly response: Response }, fallback: string): void {
  if (!result.response.ok) {
    fail(result, fallback);
  }
}

export function driveErrorMessage(error: unknown, fallback = 'Something went wrong. Try again.'): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return fallback;
}

/** Result of a Drive write: done now, or accepted as a durable S3 job (`202`). */
export type DriveWriteOutcome<T = undefined> =
  | { readonly kind: 'done'; readonly value: T }
  | { readonly kind: 'job'; readonly jobId: string };

function outcome<T>(data: unknown, value: T): DriveWriteOutcome<T> {
  const jobId = acceptedJobId(data);
  return jobId ? { kind: 'job', jobId } : { kind: 'done', value };
}

// --- Reads -----------------------------------------------------------------

export const DEFAULT_DRIVE_LISTING_LIMIT = 50;
export const DRIVE_RECURSIVE_DEFAULT_LIMIT = 500;
export const DRIVE_RECURSIVE_MAX_LIMIT = 1000;

export const DRIVE_CACHED_TREE_META_KEY = 'drive:cached:tree:meta';
export const DRIVE_CACHED_TAGS_KEY = 'drive:cached:tags';
const CACHE_DRIVE_CURSOR_PREFIX = 'cache:';

export function isCacheDriveCursor(cursor: string | null | undefined): boolean {
  return typeof cursor === 'string' && cursor.startsWith(CACHE_DRIVE_CURSOR_PREFIX);
}

export function driveCachedViewKey(view: 'recent' | 'starred', showHidden: boolean): string {
  return `drive:cached:view:${view}:${showHidden ? 'hidden' : 'visible'}`;
}

export function driveCachedFolderLayoutKey(folderId: string): string {
  return `drive:cached:folder-layout:${folderId}`;
}

export function driveCachedFolderListedKey(folderId: string | null): string {
  return `drive:cached:folder-listed:${folderId?.trim() || 'root'}`;
}

export async function markCachedDriveFolderListed(
  cacheStore: CacheStore,
  folderId: string | null,
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  return writeDriveCacheValue(
    cacheStore,
    driveCachedFolderListedKey(folderId),
    { listedAt: options?.now ?? new Date().toISOString() },
    options,
  );
}

export async function isCachedDriveFolderListed(
  cacheStore: CacheStore,
  folderId: string | null,
): Promise<boolean> {
  if (typeof cacheStore.getValue !== 'function') {
    return false;
  }
  const stored = await cacheStore
    .getValue<{ readonly listedAt?: string }>(driveCachedFolderListedKey(folderId))
    .catch(() => null);
  return Boolean(stored && typeof stored.listedAt === 'string');
}

export interface CachedDriveTreeMeta {
  readonly complete: boolean;
  readonly strategy: 'recursive' | 'bfs';
  readonly syncedAt: string;
  readonly itemCount: number;
}

export function driveItemToCachedInput(item: DriveItem): DriveCachedItemInput {
  return {
    itemId: item.id,
    parentId: item.parent_id ?? null,
    kind: item.kind,
    name: item.name,
    path: item.path,
    mimeType: item.mime_type ?? null,
    sizeBytes: item.size_bytes ?? 0,
    starred: Boolean(item.starred),
    hidden: Boolean(item.hidden),
    modifiedAt: item.modified_at ?? null,
    writeEtag: item.write_etag ?? null,
    item,
  };
}

function isDriveEffectivelyOffline(explicitOffline?: boolean): boolean {
  return Boolean(explicitOffline) || !onlineManager.isOnline();
}

function isDriveNetworkFallbackError(error: unknown, explicitOffline?: boolean): boolean {
  if (isDriveEffectivelyOffline(explicitOffline)) {
    return true;
  }
  return !(error instanceof DriveRequestError) && !isAbortError(error);
}

async function writeDriveCacheValue(
  cacheStore: CacheStore,
  key: string,
  value: unknown,
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  if (typeof cacheStore.setValue !== 'function') {
    return true;
  }
  const now = options?.now ?? new Date().toISOString();
  const write = () => cacheStore.setValue(key, value, now);
  if (options?.diskFullGuard) {
    const res = await options.diskFullGuard.run(write);
    return res.ok;
  }
  const res = await runWithDiskFullGuard(write);
  return res.ok;
}

export async function writeCachedDriveTreeMetaToDb(
  cacheStore: CacheStore,
  meta: CachedDriveTreeMeta,
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  return writeDriveCacheValue(cacheStore, DRIVE_CACHED_TREE_META_KEY, meta, options);
}

export async function readCachedDriveTreeMetaFromDb(
  cacheStore: CacheStore,
): Promise<CachedDriveTreeMeta | null> {
  if (typeof cacheStore.getValue !== 'function') {
    return null;
  }
  const stored = await cacheStore
    .getValue<CachedDriveTreeMeta>(DRIVE_CACHED_TREE_META_KEY)
    .catch(() => null);
  if (!stored || typeof stored !== 'object' || typeof stored.complete !== 'boolean') {
    return null;
  }
  return stored;
}

export async function writeCachedDriveViewListingToDb(
  cacheStore: CacheStore,
  view: 'recent' | 'starred',
  showHidden: boolean,
  listing: DriveListing,
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  return writeDriveCacheValue(
    cacheStore,
    driveCachedViewKey(view, showHidden),
    {
      items: listing.items ?? [],
      hasMore: Boolean(listing.has_more),
      cachedAt: options?.now ?? new Date().toISOString(),
    },
    options,
  );
}

export interface CachedDriveViewListingSnapshot {
  readonly items: DriveItem[];
  readonly hasMore: boolean;
}

export async function readCachedDriveViewListingWithMetaFromDb(
  cacheStore: CacheStore,
  view: 'recent' | 'starred',
  showHidden: boolean,
): Promise<CachedDriveViewListingSnapshot | null> {
  if (typeof cacheStore.getValue !== 'function') {
    return null;
  }
  const stored = await cacheStore
    .getValue<
      { readonly items?: readonly DriveItem[]; readonly hasMore?: boolean } | readonly DriveItem[]
    >(driveCachedViewKey(view, showHidden))
    .catch(() => null);
  if (Array.isArray(stored)) {
    return { items: [...stored], hasMore: false };
  }
  if (stored && typeof stored === 'object' && 'items' in stored && Array.isArray(stored.items)) {
    return { items: [...stored.items], hasMore: Boolean(stored.hasMore) };
  }
  if (!showHidden) {
    // If only the `showHidden: true` snapshot was prefetched, filter hidden rows out cleanly.
    const withHidden = await cacheStore
      .getValue<
        { readonly items?: readonly DriveItem[]; readonly hasMore?: boolean } | readonly DriveItem[]
      >(driveCachedViewKey(view, true))
      .catch(() => null);
    const hiddenItems = Array.isArray(withHidden)
      ? withHidden
      : withHidden &&
          typeof withHidden === 'object' &&
          'items' in withHidden &&
          Array.isArray(withHidden.items)
        ? withHidden.items
        : null;
    if (hiddenItems) {
      const hasMore =
        !Array.isArray(withHidden) &&
        withHidden !== null &&
        typeof withHidden === 'object' &&
        'hasMore' in withHidden
          ? Boolean(withHidden.hasMore)
          : false;
      return { items: hiddenItems.filter((item) => !item.hidden), hasMore };
    }
  }
  return null;
}

export async function readCachedDriveViewListingFromDb(
  cacheStore: CacheStore,
  view: 'recent' | 'starred',
  showHidden: boolean,
): Promise<DriveItem[] | null> {
  const snapshot = await readCachedDriveViewListingWithMetaFromDb(cacheStore, view, showHidden);
  return snapshot ? snapshot.items : null;
}

export async function writeCachedDriveTagsToDb(
  cacheStore: CacheStore,
  tags: readonly DriveTag[],
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  return writeDriveCacheValue(
    cacheStore,
    DRIVE_CACHED_TAGS_KEY,
    { items: tags, cachedAt: options?.now ?? new Date().toISOString() },
    options,
  );
}

export async function readCachedDriveTagsFromDb(
  cacheStore: CacheStore,
): Promise<DriveTag[] | null> {
  if (typeof cacheStore.getValue !== 'function') {
    return null;
  }
  const stored = await cacheStore
    .getValue<{ readonly items?: readonly DriveTag[] } | readonly DriveTag[]>(DRIVE_CACHED_TAGS_KEY)
    .catch(() => null);
  if (Array.isArray(stored)) {
    return [...stored];
  }
  if (stored && typeof stored === 'object' && 'items' in stored && Array.isArray(stored.items)) {
    return [...stored.items];
  }
  return null;
}

export async function writeCachedDriveFolderLayoutToDb(
  cacheStore: CacheStore,
  folderId: string,
  layout: 'list' | 'grid',
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  const trimmed = folderId.trim();
  if (!trimmed) {
    return true;
  }
  return writeDriveCacheValue(
    cacheStore,
    driveCachedFolderLayoutKey(trimmed),
    { layout, cachedAt: options?.now ?? new Date().toISOString() },
    options,
  );
}

export async function readCachedDriveFolderLayoutFromDb(
  cacheStore: CacheStore,
  folderId: string,
): Promise<'list' | 'grid' | undefined> {
  const trimmed = folderId.trim();
  if (!trimmed || typeof cacheStore.getValue !== 'function') {
    return undefined;
  }
  const stored = await cacheStore
    .getValue<{ readonly layout?: unknown }>(driveCachedFolderLayoutKey(trimmed))
    .catch(() => null);
  return stored?.layout === 'list' || stored?.layout === 'grid' ? stored.layout : undefined;
}

/**
 * Enriches folder `DriveItem`s with derived `item_count`, `has_subfolders`, and
 * `modified_at` computed from `drive_cached_items` (matching `#1284`'s
 * `recursive=true` contract where the server omits per-folder summary subqueries).
 */
export async function enrichDriveItemsWithCachedFolderStats(
  cacheStore: CacheStore,
  items: readonly DriveItem[],
  options: {
    readonly showHidden: boolean;
    readonly hasCompleteTree?: boolean;
  },
): Promise<DriveItem[]> {
  if (items.length === 0 || typeof cacheStore.withDatabase !== 'function') {
    return [...items];
  }
  const folderIds = items.filter((item) => item.kind === 'folder').map((item) => item.id);
  if (folderIds.length === 0) {
    return [...items];
  }
  const [stats, hasCompleteTree] = await Promise.all([
    getCachedDriveFolderStats(cacheStore, folderIds, { showHidden: options.showHidden }).catch(
      () => new Map(),
    ),
    options.hasCompleteTree !== undefined
      ? Promise.resolve(options.hasCompleteTree)
      : readCachedDriveTreeMetaFromDb(cacheStore).then((meta) => Boolean(meta?.complete)),
  ]);

  return items.map((item) => {
    if (item.kind !== 'folder') {
      return item;
    }
    const stat = stats.get(item.id);
    if (!stat) {
      return item;
    }
    // Only override an existing server-provided count once the full tree is cached
    // (or when `item_count` was omitted, e.g., from `#1284`'s `recursive=true` endpoint).
    const shouldOverride = hasCompleteTree || typeof item.item_count !== 'number';
    if (!shouldOverride) {
      return item;
    }
    const derivedModifiedAt =
      stat.latestModifiedMs > 0
        ? new Date(stat.latestModifiedMs).toISOString()
        : item.modified_at;
    return {
      ...item,
      item_count: stat.itemCount,
      has_subfolders: stat.hasSubfolders,
      ...(derivedModifiedAt ? { modified_at: derivedModifiedAt } : {}),
    };
  });
}

export interface ReadCachedDriveListingOptions {
  readonly view: 'folder' | 'recent' | 'starred';
  readonly folderId: string | null;
  readonly sort: DriveSort;
  readonly order: DriveOrder;
  readonly showHidden: boolean;
  readonly cursor?: string | null;
  readonly loadedItemCount?: number;
  readonly limit?: number;
}

export interface ReadCachedDriveListingResult {
  readonly listing: DriveListing;
  readonly hasCachedData: boolean;
}

function resolveCachedDriveOffset(
  cursor: string | null | undefined,
  loadedItemCount?: number,
): number {
  if (isCacheDriveCursor(cursor)) {
    const parsed = Number.parseInt(cursor!.slice(CACHE_DRIVE_CURSOR_PREFIX.length), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  } else if (
    cursor &&
    cursor.trim().length > 0 &&
    loadedItemCount !== undefined &&
    Number.isFinite(loadedItemCount) &&
    loadedItemCount > 0
  ) {
    return Math.floor(loadedItemCount);
  }
  return 0;
}

/**
 * Reads a Drive directory, Recent, or Starred listing directly from `cache.db`
 * (`drive_cached_items` + dedicated Recent/Starred snapshots), sorting locally
 * and deriving per-folder counts and root-to-folder breadcrumbs (#1327).
 */
export async function readCachedDriveListingWithMetaFromDb(
  cacheStore: CacheStore,
  options: ReadCachedDriveListingOptions,
): Promise<ReadCachedDriveListingResult> {
  const limit = Math.max(1, Math.floor(options.limit ?? DEFAULT_DRIVE_LISTING_LIMIT));
  const offset = resolveCachedDriveOffset(options.cursor, options.loadedItemCount);

  if (options.view === 'recent' || options.view === 'starred') {
    const [dedicated, treeMeta] = await Promise.all([
      readCachedDriveViewListingWithMetaFromDb(cacheStore, options.view, options.showHidden),
      readCachedDriveTreeMetaFromDb(cacheStore),
    ]);
    const hasCompleteTree = Boolean(treeMeta?.complete);

    // For Starred, if the dedicated snapshot was truncated (`hasMore: true`) and we
    // have a complete cached tree in `drive_cached_items`, read all starred rows from
    // `drive_cached_items` so later starred items are never silently omitted.
    const useDedicatedSnapshot =
      dedicated !== null && !(options.view === 'starred' && dedicated.hasMore && hasCompleteTree);

    if (useDedicatedSnapshot) {
      const enriched = await enrichDriveItemsWithCachedFolderStats(cacheStore, dedicated.items, {
        showHidden: options.showHidden,
        hasCompleteTree,
      });
      const isDefaultRecent =
        options.view === 'recent' && options.sort === 'modified' && options.order === 'desc';
      const sorted = isDefaultRecent
        ? enriched
        : sortDriveItems(enriched, options.sort, options.order);
      const pageItems = sorted.slice(offset, offset + limit);
      const hasMore = offset + limit < sorted.length;
      return {
        listing: {
          items: pageItems,
          breadcrumbs: [],
          has_more: hasMore,
          next_cursor: hasMore ? `${CACHE_DRIVE_CURSOR_PREFIX}${offset + limit}` : null,
        },
        hasCachedData: true,
      };
    }

    if (typeof cacheStore.withDatabase !== 'function') {
      return {
        listing: { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
        hasCachedData: false,
      };
    }

    const records =
      options.view === 'recent'
        ? await listCachedDriveRecent<DriveItem>(cacheStore, {
            showHidden: options.showHidden,
            limit: limit + 1,
            offset,
          }).catch(() => [])
        : await listCachedDriveStarred<DriveItem>(cacheStore, {
            showHidden: options.showHidden,
            sort: options.sort,
            order: options.order,
            limit: limit + 1,
            offset,
          }).catch(() => []);

    const hasMore = records.length > limit;
    const rawItems = (hasMore ? records.slice(0, limit) : records).map((rec) => rec.item);
    const enriched = await enrichDriveItemsWithCachedFolderStats(cacheStore, rawItems, {
      showHidden: options.showHidden,
      hasCompleteTree,
    });
    const isDefaultRecent =
      options.view === 'recent' && options.sort === 'modified' && options.order === 'desc';
    const items =
      options.view === 'recent' && !isDefaultRecent
        ? sortDriveItems(enriched, options.sort, options.order)
        : options.sort === 'type'
          ? sortDriveItems(enriched, options.sort, options.order)
          : enriched;
    return {
      listing: {
        items,
        breadcrumbs: [],
        has_more: hasMore,
        next_cursor: hasMore ? `${CACHE_DRIVE_CURSOR_PREFIX}${offset + limit}` : null,
      },
      hasCachedData: items.length > 0 || hasCompleteTree,
    };
  }

  // Folder view (`view === 'folder'`)
  if (typeof cacheStore.withDatabase !== 'function') {
    return {
      listing: { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
      hasCachedData: false,
    };
  }

  const [treeMeta, rawBreadcrumbs, folderLayout, folderListed] = await Promise.all([
    readCachedDriveTreeMetaFromDb(cacheStore),
    options.folderId
      ? getCachedDriveBreadcrumbs(cacheStore, options.folderId).catch(() => [])
      : Promise.resolve([]),
    options.folderId
      ? readCachedDriveFolderLayoutFromDb(cacheStore, options.folderId)
      : Promise.resolve(undefined),
    isCachedDriveFolderListed(cacheStore, options.folderId),
  ]);
  const breadcrumbs = rawBreadcrumbs.map((crumb) => ({
    id: crumb.id,
    name: crumb.name,
    hidden: crumb.name.startsWith('.'),
  }));
  const hasCompleteTree = Boolean(treeMeta?.complete);

  // `type` sorts by file extension (`driveItemExtension`) and `modified` sorts folders by
  // derived `latestModifiedMs`, so load all children of this folder and sort locally when
  // either sort is active; otherwise use SQLite's indexed ORDER BY + LIMIT/OFFSET directly.
  const needsInMemorySort = options.sort === 'type' || options.sort === 'modified';
  let pageItems: DriveItem[];
  let hasMore: boolean;

  if (needsInMemorySort) {
    const allRecords = await listCachedDriveChildren<DriveItem>(cacheStore, {
      parentId: options.folderId,
      showHidden: options.showHidden,
      sort: options.sort,
      order: options.order,
    }).catch(() => []);
    const enriched = await enrichDriveItemsWithCachedFolderStats(
      cacheStore,
      allRecords.map((rec) => rec.item),
      { showHidden: options.showHidden, hasCompleteTree },
    );
    const sorted = sortDriveItems(enriched, options.sort, options.order);
    pageItems = sorted.slice(offset, offset + limit);
    hasMore = offset + limit < sorted.length;
  } else {
    const records = await listCachedDriveChildren<DriveItem>(cacheStore, {
      parentId: options.folderId,
      showHidden: options.showHidden,
      sort: options.sort,
      order: options.order,
      limit: limit + 1,
      offset,
    }).catch(() => []);
    hasMore = records.length > limit;
    const rawItems = (hasMore ? records.slice(0, limit) : records).map((rec) => rec.item);
    pageItems = await enrichDriveItemsWithCachedFolderStats(cacheStore, rawItems, {
      showHidden: options.showHidden,
      hasCompleteTree,
    });
  }

  // Only treat an empty child query as cached when the full tree is complete (and the
  // folder itself exists) or this specific folder was previously listed; otherwise an
  // unlisted folder from an incomplete cache would falsely claim "This folder is empty".
  const hasCachedData =
    pageItems.length > 0 ||
    folderListed ||
    (hasCompleteTree && (options.folderId === null || breadcrumbs.length > 0));

  return {
    listing: {
      items: pageItems,
      breadcrumbs,
      ...(folderLayout ? { folder_layout: folderLayout } : {}),
      has_more: hasMore,
      next_cursor: hasMore ? `${CACHE_DRIVE_CURSOR_PREFIX}${offset + limit}` : null,
    },
    hasCachedData,
  };
}

export async function readCachedDriveListingFromDb(
  cacheStore: CacheStore,
  options: ReadCachedDriveListingOptions,
): Promise<DriveListing> {
  const { listing } = await readCachedDriveListingWithMetaFromDb(cacheStore, options);
  return listing;
}

export async function readCachedDriveFolderChildrenFromDb(
  cacheStore: CacheStore,
  options: {
    readonly parentId: string | null;
    readonly showHidden: boolean;
  },
): Promise<{ readonly items: DriveItem[]; readonly hasCachedData: boolean }> {
  if (typeof cacheStore.withDatabase !== 'function') {
    return { items: [], hasCachedData: false };
  }
  const [records, treeMeta, folderListed] = await Promise.all([
    listCachedDriveChildren<DriveItem>(cacheStore, {
      parentId: options.parentId,
      showHidden: options.showHidden,
      foldersOnly: true,
      sort: 'name',
      order: 'asc',
    }).catch(() => []),
    readCachedDriveTreeMetaFromDb(cacheStore),
    isCachedDriveFolderListed(cacheStore, options.parentId),
  ]);
  const hasCompleteTree = Boolean(treeMeta?.complete);
  const items = await enrichDriveItemsWithCachedFolderStats(
    cacheStore,
    records.map((rec) => rec.item),
    { showHidden: options.showHidden, hasCompleteTree },
  );
  const hasCachedData = items.length > 0 || hasCompleteTree || folderListed;
  return { items, hasCachedData };
}

function upsertDriveItemsToBulkCache(
  cacheStore: CacheStore | null | undefined,
  items: readonly DriveItem[],
): void {
  if (!cacheStore || items.length === 0 || typeof cacheStore.withTransaction !== 'function') {
    return;
  }
  const inputs = items.map(driveItemToCachedInput);
  void runWithDiskFullGuard(() =>
    upsertCachedDriveItems(cacheStore, inputs, { priority: 'background' }),
  ).catch(() => undefined);
}

export interface FetchDriveListingOptions {
  readonly view?: 'folder' | 'recent' | 'starred';
  readonly parentId?: string | null;
  readonly sort?: DriveSort;
  readonly order?: DriveOrder;
  readonly showHidden?: boolean;
  readonly foldersOnly?: boolean;
  readonly cursor?: string | null;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export interface DriveListingWithSeqResult {
  readonly listing: DriveListing;
  readonly latestSeq: bigint | undefined;
}

export async function fetchDriveListingWithSeq(
  apiClient: OutpostApiClient,
  options: FetchDriveListingOptions = {},
): Promise<DriveListingWithSeqResult> {
  const result = await apiClient.GET('/api/v1/drive/items', {
    signal: options.signal,
    params: {
      query: {
        view: options.view ?? 'folder',
        ...(options.parentId ? { parent_id: options.parentId } : {}),
        ...(options.sort ? { sort: options.sort } : {}),
        ...(options.order ? { order: options.order } : {}),
        ...(options.showHidden ? { show_hidden: true } : {}),
        ...(options.foldersOnly ? { folders_only: true } : {}),
        ...(options.cursor ? { cursor: options.cursor } : {}),
        ...(options.limit ? { limit: options.limit } : {}),
      },
    },
  });
  const listing = unwrap(result, 'Could not load this folder.');
  const latestSeq = parseLatestSeq(result.response.headers.get('X-Outpost-Latest-Seq'));
  return { listing, latestSeq };
}

export async function fetchDriveListing(
  apiClient: OutpostApiClient,
  options: FetchDriveListingOptions = {},
): Promise<DriveListing> {
  const { listing } = await fetchDriveListingWithSeq(apiClient, options);
  return listing;
}

export interface FetchDriveRecursivePageOptions {
  readonly showHidden?: boolean;
  readonly cursor?: string | null;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export interface DriveRecursivePageResult {
  readonly listing: DriveListing;
  /** `X-Outpost-Latest-Seq` header emitted on every recursive page (#1284). */
  readonly latestSeq: bigint | undefined;
}

/**
 * Fetches one page of `#1284`'s flat ID-keyset recursive Drive tree snapshot
 * (`GET /api/v1/drive/items?recursive=true`), strictly honoring `#1284`'s
 * query contract (never passing `parent_id`, `view`, `folders_only`, `sort`,
 * or `order`).
 */
export async function fetchDriveRecursivePage(
  apiClient: OutpostApiClient,
  options: FetchDriveRecursivePageOptions = {},
): Promise<DriveRecursivePageResult> {
  const rawLimit = options.limit ?? DRIVE_RECURSIVE_DEFAULT_LIMIT;
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(DRIVE_RECURSIVE_MAX_LIMIT, Math.floor(rawLimit)))
    : DRIVE_RECURSIVE_DEFAULT_LIMIT;

  const query = {
    recursive: true,
    ...(options.showHidden ? { show_hidden: true } : {}),
    ...(options.cursor ? { cursor: options.cursor } : {}),
    limit,
  };

  const result = await apiClient.GET('/api/v1/drive/items', {
    signal: options.signal,
    params: {
      // `recursive` is advertised via `drive_recursive_list` (#1284) and may not
      // be present in older generated OpenAPI query types yet.
      query: query as unknown as {
        readonly show_hidden?: boolean;
        readonly cursor?: string;
        readonly limit?: number;
      },
    },
  });
  const listing = unwrap(result, 'Could not load Drive tree.');
  const latestSeq = parseLatestSeq(result.response.headers.get('X-Outpost-Latest-Seq'));
  return { listing, latestSeq };
}

/** Indexes fetched rows into `cache.db` so offline Drive search finds them. Never throws. */
export function indexDriveItems(cacheStore: CacheStore | null | undefined, items: readonly DriveItem[]): void {
  if (!cacheStore || items.length === 0) {
    return;
  }
  void upsertDriveItemsFromListing(cacheStore, items).catch(() => undefined);
}

export function flattenDrivePages<T extends { readonly items: readonly unknown[] | null }>(
  data: InfiniteData<T> | undefined,
): NonNullable<T['items']> {
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const page of data?.pages ?? []) {
    for (const item of page.items ?? []) {
      const id = (item as { id?: string }).id;
      if (id && seen.has(id)) {
        continue;
      }
      if (id) {
        seen.add(id);
      }
      out.push(item);
    }
  }
  return out as NonNullable<T['items']>;
}

export interface UseDriveListingOptions {
  readonly apiClient: OutpostApiClient | null;
  readonly view: 'folder' | 'recent' | 'starred';
  readonly folderId: string | null;
  readonly sort: DriveSort;
  readonly order: DriveOrder;
  readonly showHidden: boolean;
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly enabled?: boolean;
}

/**
 * Paged `GET /api/v1/drive/items` for a folder, Recent or Starred.
 *
 * Renders cached directory listings immediately from `cache.db` on open while
 * refreshing quietly behind the screen, and opens unvisited cached folders
 * offline with zero network calls (#1327).
 */
export function useDriveListingQuery(
  options: UseDriveListingOptions,
): UseInfiniteQueryResult<InfiniteData<DriveListing>, Error> {
  const { apiClient, view, folderId, sort, order, showHidden } = options;
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useQueryClient();
  const cacheStore =
    options.cacheStore !== undefined
      ? options.cacheStore
      : (mobileRuntime?.storage?.cache ?? null);
  const explicitOffline = Boolean(options.isOffline);
  const enabled =
    (options.enabled ?? true) &&
    (apiClient !== null || Boolean(cacheStore)) &&
    (!explicitOffline || Boolean(cacheStore));
  const queryKey = useMemo(
    () => driveQueryKeys.listing(view, folderId, sort, order, showHidden),
    [view, folderId, sort, order, showHidden],
  );
  const effectiveFolderId = view === 'folder' ? folderId : null;

  const prevOfflineRef = useRef(explicitOffline);
  useEffect(() => {
    const wasOffline = prevOfflineRef.current;
    prevOfflineRef.current = explicitOffline;
    if (wasOffline && !explicitOffline && enabled && apiClient) {
      void queryClient.invalidateQueries({ queryKey, exact: true });
    }
  }, [apiClient, enabled, explicitOffline, queryClient, queryKey]);

  // Instant online open for unvisited folders/views: if QueryClient has no pages yet
  // while the live network fetch is in flight, seed page 1 from `cache.db` with
  // `updatedAt: 0` so the screen renders immediately while still refreshing quietly.
  useEffect(() => {
    if (!enabled || !cacheStore || isDriveEffectivelyOffline(explicitOffline)) {
      return;
    }
    if (queryClient.getQueryData(queryKey) !== undefined) {
      return;
    }
    let cancelled = false;
    void readCachedDriveListingWithMetaFromDb(cacheStore, {
      view,
      folderId: effectiveFolderId,
      sort,
      order,
      showHidden,
    })
      .then((cached) => {
        if (
          cancelled ||
          !cached.hasCachedData ||
          queryClient.getQueryData(queryKey) !== undefined
        ) {
          return;
        }
        queryClient.setQueryData<InfiniteData<DriveListing, string | null>>(
          queryKey,
          {
            pages: [cached.listing],
            pageParams: [null],
          },
          { updatedAt: 0 },
        );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [
    cacheStore,
    effectiveFolderId,
    enabled,
    explicitOffline,
    order,
    queryClient,
    queryKey,
    showHidden,
    sort,
    view,
  ]);

  return useInfiniteQuery<
    DriveListing,
    Error,
    InfiniteData<DriveListing>,
    ReturnType<typeof driveQueryKeys.listing>,
    string | null
  >({
    queryKey,
    enabled,
    initialPageParam: null,
    staleTime: 15_000,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    queryFn: async ({ signal, pageParam }) => {
      const existingData = queryClient.getQueryData<InfiniteData<DriveListing>>(queryKey);
      let loadedItemCount = 0;
      if (existingData && pageParam !== null) {
        const paramIndex = existingData.pageParams.findIndex((p) => p === pageParam);
        const pagesBefore =
          paramIndex >= 0 ? existingData.pages.slice(0, paramIndex) : existingData.pages;
        loadedItemCount = pagesBefore.reduce((sum, p) => sum + (p.items?.length ?? 0), 0);
      }
      const offline = isDriveEffectivelyOffline(explicitOffline);

      if (offline || !apiClient) {
        if (cacheStore) {
          const cached = await readCachedDriveListingWithMetaFromDb(cacheStore, {
            view,
            folderId: effectiveFolderId,
            sort,
            order,
            showHidden,
            cursor: pageParam,
            loadedItemCount,
          });
          if (cached.hasCachedData || !existingData?.pages?.[0]) {
            return cached.listing;
          }
        }
        if (existingData && existingData.pages.length > 0 && pageParam === null) {
          return existingData.pages[0]!;
        }
        return { items: [], breadcrumbs: [], has_more: false, next_cursor: null };
      }

      const serverCursor = pageParam && !isCacheDriveCursor(pageParam) ? pageParam : null;
      let page: DriveListing;
      try {
        page = await fetchDriveListing(apiClient, {
          view,
          parentId: effectiveFolderId,
          sort,
          order,
          showHidden,
          cursor: serverCursor,
          signal,
        });
      } catch (err) {
        if (isDriveNetworkFallbackError(err, explicitOffline) && cacheStore) {
          const cached = await readCachedDriveListingWithMetaFromDb(cacheStore, {
            view,
            folderId: effectiveFolderId,
            sort,
            order,
            showHidden,
            cursor: pageParam,
            loadedItemCount,
          });
          if (cached.hasCachedData) {
            return cached.listing;
          }
        }
        throw err;
      }

      const pageItems = page.items ?? [];
      indexDriveItems(cacheStore, pageItems);
      upsertDriveItemsToBulkCache(cacheStore, pageItems);

      if (cacheStore && pageParam === null) {
        if (view === 'recent' && sort === 'modified' && order === 'desc') {
          void writeCachedDriveViewListingToDb(cacheStore, 'recent', showHidden, page).catch(
            () => undefined,
          );
        } else if (view === 'starred' && sort === 'name' && order === 'asc') {
          void writeCachedDriveViewListingToDb(cacheStore, 'starred', showHidden, page).catch(
            () => undefined,
          );
        } else if (view === 'folder') {
          void markCachedDriveFolderListed(cacheStore, folderId).catch(() => undefined);
          if (folderId && page.folder_layout) {
            void writeCachedDriveFolderLayoutToDb(
              cacheStore,
              folderId,
              page.folder_layout,
            ).catch(() => undefined);
          }
        }
      }

      if (view === 'folder' && pageParam === null) {
        const authState = mobileRuntime?.authStore?.getState();
        const storageScope = mobileRuntime?.storage?.layout.scope;
        const publisher = mobileRuntime?.driveFolderSnapshotPublisher;
        const instanceUrl =
          storageScope?.instanceUrl ??
          (authState?.status === 'signed_in' ? authState.instanceUrl : null);
        const userId =
          storageScope?.userId ??
          (authState?.status === 'signed_in' ? authState.userId : null);
        if (publisher && instanceUrl && userId && authState?.status !== 'signed_out') {
          void publisher
            .publishFoldersFromItems(
              { instanceUrl, userId },
              pageItems,
              {
                mode: 'merge',
                ...(!page.has_more ? { refreshedParentId: folderId } : {}),
              },
            )
            .catch(() => undefined);
        }
      }
      return page;
    },
    getNextPageParam: (page) => (page.has_more && page.next_cursor ? page.next_cursor : undefined),
  });
}

/** Subfolders of `parentId` (or the top of Drive) for the drawer's folder tree. */
export function useDriveFolderChildrenQuery(options: {
  readonly apiClient: OutpostApiClient | null;
  readonly parentId: string | null;
  readonly showHidden: boolean;
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly enabled?: boolean;
}): UseQueryResult<DriveItem[], Error> {
  const { apiClient, parentId, showHidden } = options;
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useQueryClient();
  const cacheStore =
    options.cacheStore !== undefined
      ? options.cacheStore
      : (mobileRuntime?.storage?.cache ?? null);
  const explicitOffline = Boolean(options.isOffline);
  const enabled =
    (options.enabled ?? true) &&
    (apiClient !== null || Boolean(cacheStore)) &&
    (!explicitOffline || Boolean(cacheStore));
  const queryKey = useMemo(
    () => driveQueryKeys.folders(parentId, showHidden),
    [parentId, showHidden],
  );

  const prevOfflineRef = useRef(explicitOffline);
  useEffect(() => {
    const wasOffline = prevOfflineRef.current;
    prevOfflineRef.current = explicitOffline;
    if (wasOffline && !explicitOffline && enabled && apiClient) {
      void queryClient.invalidateQueries({ queryKey, exact: true });
    }
  }, [apiClient, enabled, explicitOffline, queryClient, queryKey]);

  useEffect(() => {
    if (!enabled || !cacheStore || isDriveEffectivelyOffline(explicitOffline)) {
      return;
    }
    if (queryClient.getQueryData(queryKey) !== undefined) {
      return;
    }
    let cancelled = false;
    void readCachedDriveFolderChildrenFromDb(cacheStore, { parentId, showHidden })
      .then((cached) => {
        if (
          cancelled ||
          !cached.hasCachedData ||
          queryClient.getQueryData(queryKey) !== undefined
        ) {
          return;
        }
        queryClient.setQueryData<DriveItem[]>(queryKey, cached.items, { updatedAt: 0 });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [cacheStore, enabled, explicitOffline, parentId, queryClient, queryKey, showHidden]);

  return useQuery<DriveItem[], Error>({
    queryKey,
    enabled,
    staleTime: 30_000,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    queryFn: async ({ signal }) => {
      const offline = isDriveEffectivelyOffline(explicitOffline);
      if (offline || !apiClient) {
        if (cacheStore) {
          const cached = await readCachedDriveFolderChildrenFromDb(cacheStore, {
            parentId,
            showHidden,
          });
          return cached.items;
        }
        return queryClient.getQueryData<DriveItem[]>(queryKey) ?? [];
      }

      const items: DriveItem[] = [];
      let cursor: string | null = null;
      try {
        // Folder trees are small; page through so deep folders are never cut off.
        for (let page = 0; page < 20; page += 1) {
          const listing = await fetchDriveListing(apiClient, {
            parentId,
            foldersOnly: true,
            sort: 'name',
            order: 'asc',
            showHidden,
            cursor,
            signal,
          });
          items.push(...(listing.items ?? []));
          if (!listing.has_more || !listing.next_cursor) {
            break;
          }
          cursor = listing.next_cursor;
        }
      } catch (err) {
        if (isDriveNetworkFallbackError(err, explicitOffline) && cacheStore) {
          const cached = await readCachedDriveFolderChildrenFromDb(cacheStore, {
            parentId,
            showHidden,
          });
          if (cached.hasCachedData) {
            return cached.items;
          }
        }
        throw err;
      }

      indexDriveItems(cacheStore, items);
      upsertDriveItemsToBulkCache(cacheStore, items);

      const authState = mobileRuntime?.authStore?.getState();
      const storageScope = mobileRuntime?.storage?.layout.scope;
      const publisher = mobileRuntime?.driveFolderSnapshotPublisher;
      const instanceUrl =
        storageScope?.instanceUrl ??
        (authState?.status === 'signed_in' ? authState.instanceUrl : null);
      const userId =
        storageScope?.userId ??
        (authState?.status === 'signed_in' ? authState.userId : null);
      if (publisher && instanceUrl && userId && authState?.status !== 'signed_out') {
        void publisher
          .publishFoldersFromItems(
            { instanceUrl, userId },
            items,
            { mode: 'merge', refreshedParentId: parentId },
          )
          .catch(() => undefined);
      }
      return items;
    },
  });
}

export async function fetchDriveTags(
  apiClient: OutpostApiClient,
  options?: {
    readonly signal?: AbortSignal;
    readonly cacheStore?: CacheStore | null;
    readonly diskFullGuard?: DiskFullGuard;
  },
): Promise<DriveTag[]> {
  const result = await apiClient.GET('/api/v1/drive/tags', {
    signal: options?.signal,
    params: { query: { sort: 'name', limit: 200 } },
  });
  const items = unwrap(result, 'Could not load Drive tags.').items ?? [];
  if (options?.cacheStore) {
    await writeCachedDriveTagsToDb(options.cacheStore, items, {
      diskFullGuard: options.diskFullGuard,
    }).catch(() => undefined);
  }
  return items;
}

export function useDriveTagsQuery(
  apiClient: OutpostApiClient | null,
  options?: {
    readonly cacheStore?: CacheStore | null;
    readonly isOffline?: boolean;
    readonly enabled?: boolean;
  },
): UseQueryResult<DriveTag[], Error> {
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useQueryClient();
  const cacheStore =
    options?.cacheStore !== undefined
      ? options.cacheStore
      : (mobileRuntime?.storage?.cache ?? null);
  const explicitOffline = Boolean(options?.isOffline);
  const enabled =
    (options?.enabled ?? true) &&
    (apiClient !== null || Boolean(cacheStore)) &&
    (!explicitOffline || Boolean(cacheStore));

  const prevOfflineRef = useRef(explicitOffline);
  useEffect(() => {
    const wasOffline = prevOfflineRef.current;
    prevOfflineRef.current = explicitOffline;
    if (wasOffline && !explicitOffline && enabled && apiClient) {
      void queryClient.invalidateQueries({ queryKey: driveQueryKeys.tags, exact: true });
    }
  }, [apiClient, enabled, explicitOffline, queryClient]);

  return useQuery<DriveTag[], Error>({
    queryKey: driveQueryKeys.tags,
    enabled,
    staleTime: 60_000,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    queryFn: async ({ signal }) => {
      const cachedInMemory = queryClient.getQueryData<DriveTag[]>(driveQueryKeys.tags);
      const offline = isDriveEffectivelyOffline(explicitOffline);
      if (offline || !apiClient) {
        if (cacheStore) {
          const fromDb = await readCachedDriveTagsFromDb(cacheStore);
          if (fromDb !== null) {
            return fromDb;
          }
        }
        return cachedInMemory ?? [];
      }
      try {
        return await fetchDriveTags(apiClient, { signal, cacheStore });
      } catch (err) {
        if (isDriveNetworkFallbackError(err, explicitOffline) && cacheStore) {
          const fromDb = await readCachedDriveTagsFromDb(cacheStore);
          if (fromDb !== null) {
            return fromDb;
          }
        }
        throw err;
      }
    },
  });
}

/**
 * Every item carrying `#tag` (through `GET /api/v1/drive/search?tag=`). Search sorts by
 * name, newest, oldest or size only, so pages arrive in the closest server order and the
 * screen finishes the exact Sort and direction over the loaded rows.
 */
export function useDriveTaggedQuery(options: {
  readonly apiClient: OutpostApiClient | null;
  readonly tag: string | null;
  readonly showHidden: boolean;
  readonly sort: DriveSort;
  readonly order: DriveOrder;
  readonly cacheStore?: CacheStore | null;
}): UseInfiniteQueryResult<InfiniteData<{ items: DriveItem[]; next_cursor: string | null; has_more: boolean }>, Error> {
  const { apiClient, tag, showHidden, cacheStore } = options;
  const searchSort = driveSearchSortFor(options.sort, options.order);
  return useInfiniteQuery<
    { items: DriveItem[]; next_cursor: string | null; has_more: boolean },
    Error,
    InfiniteData<{ items: DriveItem[]; next_cursor: string | null; has_more: boolean }>,
    ReturnType<typeof driveQueryKeys.tagged>,
    string | null
  >({
    queryKey: driveQueryKeys.tagged(tag ?? '', showHidden, searchSort),
    enabled: apiClient !== null && Boolean(tag),
    initialPageParam: null,
    staleTime: 15_000,
    queryFn: async ({ signal, pageParam }) => {
      if (!apiClient || !tag) {
        throw new Error('Not signed in');
      }
      const result = await apiClient.GET('/api/v1/drive/search', {
        signal,
        params: {
          query: {
            tag: [tag],
            sort: searchSort,
            ...(showHidden ? { include_hidden: true } : {}),
            ...(pageParam ? { cursor: pageParam } : {}),
          },
        },
      });
      const page = unwrap(result, 'Could not load tagged items.');
      const items = (page.items ?? []).map(searchHitToDriveItem);
      indexDriveItems(cacheStore, items);
      return { items, next_cursor: page.next_cursor, has_more: page.has_more };
    },
    getNextPageParam: (page) => (page.has_more && page.next_cursor ? page.next_cursor : undefined),
  });
}

export function useDriveTrashQuery(
  apiClient: OutpostApiClient | null,
  enabled = true,
): UseInfiniteQueryResult<InfiniteData<DriveTrashListing>, Error> {
  return useInfiniteQuery<
    DriveTrashListing,
    Error,
    InfiniteData<DriveTrashListing>,
    typeof driveQueryKeys.trash,
    string | null
  >({
    queryKey: driveQueryKeys.trash,
    enabled: enabled && apiClient !== null,
    initialPageParam: null,
    staleTime: 15_000,
    queryFn: async ({ signal, pageParam }) => {
      if (!apiClient) {
        throw new Error('Not signed in');
      }
      const result = await apiClient.GET('/api/v1/drive/trash', {
        signal,
        params: { query: pageParam ? { cursor: pageParam } : {} },
      });
      return unwrap(result, 'Could not load Trash.');
    },
    getNextPageParam: (page) => (page.has_more && page.next_cursor ? page.next_cursor : undefined),
  });
}

export async function fetchDriveItem(
  apiClient: OutpostApiClient,
  id: string,
  options: { readonly showHidden?: boolean; readonly signal?: AbortSignal } = {},
): Promise<DriveItem> {
  const result = await apiClient.GET('/api/v1/drive/items/{id}', {
    signal: options.signal,
    params: { path: { id }, query: options.showHidden ? { show_hidden: true } : {} },
  });
  return unwrap(result, 'Could not load this item.');
}

export function useDrivePreferencesQuery(
  apiClient: OutpostApiClient | null,
  options?: { readonly isOffline?: boolean },
): UseQueryResult<DrivePreferences | null, Error> {
  const queryClient = useQueryClient();
  const explicitOffline = Boolean(options?.isOffline);
  return useQuery<DrivePreferences | null, Error>({
    queryKey: DRIVE_PREFERENCES_QUERY_KEY,
    enabled: apiClient !== null && !explicitOffline,
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      if (!apiClient || isDriveEffectivelyOffline(explicitOffline)) {
        return queryClient.getQueryData<DrivePreferences | null>(DRIVE_PREFERENCES_QUERY_KEY) ?? null;
      }
      const result = await apiClient.GET('/api/v1/me/preferences', { signal });
      return unwrap(result, 'Could not load preferences.');
    },
  });
}

/** `PATCH /api/v1/me/preferences` with the cached ETag, retrying once on `412`. */
export async function patchDrivePreferences(
  apiClient: OutpostApiClient,
  queryClient: QueryClient,
  patch: DrivePreferencePatch,
): Promise<DrivePreferences> {
  const send = (etag: string | undefined) =>
    apiClient.PATCH('/api/v1/me/preferences', {
      ...(etag ? { params: { header: { 'If-Match': etag } } } : {}),
      body: patch,
    });
  const cached = queryClient.getQueryData<DrivePreferences | null>(DRIVE_PREFERENCES_QUERY_KEY);
  let result = await send(cached?.etag?.trim() || undefined);
  if (result.response.status === 412) {
    const fresh = await apiClient.GET('/api/v1/me/preferences');
    const freshPrefs = unwrap(fresh, 'Could not refresh preferences.');
    queryClient.setQueryData(DRIVE_PREFERENCES_QUERY_KEY, freshPrefs);
    result = await send(freshPrefs.etag);
  }
  const saved = unwrap(result, 'Could not save Drive preferences.');
  queryClient.setQueryData(DRIVE_PREFERENCES_QUERY_KEY, saved);
  return saved;
}

// --- Writes ----------------------------------------------------------------

export async function setDriveFolderLayout(
  apiClient: OutpostApiClient,
  folderId: string,
  layout: DriveFolderLayout,
  showHidden: boolean,
): Promise<void> {
  const result = await apiClient.PUT('/api/v1/drive/items/{id}/layout', {
    params: { path: { id: folderId }, query: showHidden ? { show_hidden: true } : {} },
    body: { layout },
  });
  requireOk(result, 'Could not save this folder’s layout.');
}

export async function renameDriveItem(
  apiClient: OutpostApiClient,
  id: string,
  name: string,
): Promise<DriveWriteOutcome<DriveItem | null>> {
  const result = await apiClient.PATCH('/api/v1/drive/items/{id}', {
    params: { path: { id } },
    body: { name },
  });
  const data = unwrap(result, 'Could not rename this item.');
  return outcome(data, acceptedJobId(data) ? null : (data as DriveItem));
}

export async function transferDriveItems(
  apiClient: OutpostApiClient,
  operation: 'move' | 'copy',
  itemIds: readonly string[],
  destinationId: string | null,
): Promise<DriveWriteOutcome<DriveItem[]>> {
  const result = await apiClient.POST('/api/v1/drive/items/transfer', {
    body: {
      operation,
      item_ids: [...itemIds],
      ...(destinationId ? { destination_id: destinationId } : {}),
    },
  });
  const data = unwrap(result, operation === 'move' ? 'Could not move these items.' : 'Could not copy these items.');
  return outcome(data, 'items' in data ? (data.items ?? []) : []);
}

export async function setDriveStars(
  apiClient: OutpostApiClient,
  itemIds: readonly string[],
  starred: boolean,
  showHidden: boolean,
): Promise<void> {
  const result = await apiClient.PUT('/api/v1/drive/items/stars', {
    body: { item_ids: [...itemIds], starred, ...(showHidden ? { show_hidden: true } : {}) },
  });
  requireOk(result, starred ? 'Could not star.' : 'Could not unstar.');
}

export async function setDriveItemTags(
  apiClient: OutpostApiClient,
  id: string,
  tags: readonly string[],
  showHidden: boolean,
): Promise<components['schemas']['ItemTags']> {
  const result = await apiClient.PUT('/api/v1/drive/items/{id}/tags', {
    params: { path: { id }, query: showHidden ? { show_hidden: true } : {} },
    body: { tags: [...tags] },
  });
  return unwrap(result, 'Could not save tags.');
}

export async function bulkUpdateDriveItemTags(
  apiClient: OutpostApiClient,
  itemIds: readonly string[],
  change: { readonly add?: readonly string[]; readonly remove?: readonly string[] },
  showHidden: boolean,
): Promise<void> {
  const result = await apiClient.POST('/api/v1/drive/items/tags', {
    body: {
      item_ids: [...itemIds],
      ...(change.add?.length ? { add: [...change.add] } : {}),
      ...(change.remove?.length ? { remove: [...change.remove] } : {}),
      ...(showHidden ? { show_hidden: true } : {}),
    },
  });
  requireOk(result, 'Could not update tags.');
}

export async function createDriveFolder(
  apiClient: OutpostApiClient,
  name: string,
  parentId: string | null,
): Promise<DriveItem> {
  const result = await apiClient.POST('/api/v1/drive/items/folders', {
    body: { name, ...(parentId ? { parent_id: parentId } : {}) },
  });
  return unwrap(result, 'Could not create the folder.');
}

export async function trashDriveItems(
  apiClient: OutpostApiClient,
  itemIds: readonly string[],
): Promise<DriveWriteOutcome> {
  const result = await apiClient.POST('/api/v1/drive/trash', { body: { item_ids: [...itemIds] } });
  requireOk(result, 'Could not move to Trash.');
  return outcome(result.data, undefined);
}

export async function restoreDriveTrashItem(
  apiClient: OutpostApiClient,
  id: string,
): Promise<DriveWriteOutcome<components['schemas']['RestoreResult'] | null>> {
  const result = await apiClient.POST('/api/v1/drive/trash/{id}/restore', { params: { path: { id } } });
  const data = unwrap(result, 'Could not restore this item.');
  return outcome(data, acceptedJobId(data) ? null : (data as components['schemas']['RestoreResult']));
}

export async function deleteDriveTrashItem(apiClient: OutpostApiClient, id: string): Promise<DriveWriteOutcome> {
  const result = await apiClient.DELETE('/api/v1/drive/trash/{id}', { params: { path: { id } } });
  requireOk(result, 'Could not delete this item permanently.');
  return outcome(result.data, undefined);
}

export async function emptyDriveTrash(apiClient: OutpostApiClient): Promise<DriveWriteOutcome> {
  const result = await apiClient.DELETE('/api/v1/drive/trash');
  requireOk(result, 'Could not empty Trash.');
  return outcome(result.data, undefined);
}

export async function fetchDriveJobs(apiClient: OutpostApiClient, signal?: AbortSignal): Promise<DriveS3Job[]> {
  const result = await apiClient.GET('/api/v1/drive/jobs', { signal });
  return unwrap(result, 'Could not load Drive activity.').jobs ?? [];
}

export async function retryDriveJob(apiClient: OutpostApiClient, id: string): Promise<string> {
  const result = await apiClient.POST('/api/v1/drive/jobs/{id}/retry', { params: { path: { id } } });
  const data = unwrap(result, 'Could not retry this operation.');
  return acceptedJobId(data) ?? id;
}

export function invalidateDriveQueries(queryClient: QueryClient): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: driveQueryKeys.all });
}
