import type { components, OutpostApiClient } from '@outpost/api-client';
import {
  useInfiniteQuery,
  useQuery,
  type InfiniteData,
  type QueryClient,
  type UseInfiniteQueryResult,
  type UseQueryResult,
} from '@tanstack/react-query';

import { useOptionalMobileRuntime } from '../../core/mobile-runtime-context';
import { upsertDriveItemsFromListing, type CacheStore } from '../../storage';

import {
  acceptedJobId,
  searchHitToDriveItem,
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

export async function fetchDriveListing(
  apiClient: OutpostApiClient,
  options: FetchDriveListingOptions = {},
): Promise<DriveListing> {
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
  return unwrap(result, 'Could not load this folder.');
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
  readonly enabled?: boolean;
}

/** Paged `GET /api/v1/drive/items` for a folder, Recent or Starred. */
export function useDriveListingQuery(
  options: UseDriveListingOptions,
): UseInfiniteQueryResult<InfiniteData<DriveListing>, Error> {
  const { apiClient, view, folderId, sort, order, showHidden, cacheStore } = options;
  const mobileRuntime = useOptionalMobileRuntime();
  return useInfiniteQuery<
    DriveListing,
    Error,
    InfiniteData<DriveListing>,
    ReturnType<typeof driveQueryKeys.listing>,
    string | null
  >({
    queryKey: driveQueryKeys.listing(view, folderId, sort, order, showHidden),
    enabled: (options.enabled ?? true) && apiClient !== null,
    initialPageParam: null,
    staleTime: 15_000,
    queryFn: async ({ signal, pageParam }) => {
      if (!apiClient) {
        throw new Error('Not signed in');
      }
      const page = await fetchDriveListing(apiClient, {
        view,
        parentId: view === 'folder' ? folderId : null,
        sort,
        order,
        showHidden,
        cursor: pageParam,
        signal,
      });
      indexDriveItems(cacheStore, page.items ?? []);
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
              page.items ?? [],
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
  readonly enabled?: boolean;
}): UseQueryResult<DriveItem[], Error> {
  const { apiClient, parentId, showHidden } = options;
  const mobileRuntime = useOptionalMobileRuntime();
  return useQuery<DriveItem[], Error>({
    queryKey: driveQueryKeys.folders(parentId, showHidden),
    enabled: (options.enabled ?? true) && apiClient !== null,
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        throw new Error('Not signed in');
      }
      const items: DriveItem[] = [];
      let cursor: string | null = null;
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

export function useDriveTagsQuery(apiClient: OutpostApiClient | null): UseQueryResult<DriveTag[], Error> {
  return useQuery<DriveTag[], Error>({
    queryKey: driveQueryKeys.tags,
    enabled: apiClient !== null,
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        throw new Error('Not signed in');
      }
      const result = await apiClient.GET('/api/v1/drive/tags', {
        signal,
        params: { query: { sort: 'name', limit: 200 } },
      });
      return unwrap(result, 'Could not load Drive tags.').items ?? [];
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
): UseQueryResult<DrivePreferences | null, Error> {
  return useQuery<DrivePreferences | null, Error>({
    queryKey: DRIVE_PREFERENCES_QUERY_KEY,
    enabled: apiClient !== null,
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return null;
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
  requireOk(result, 'Could not delete this item forever.');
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
