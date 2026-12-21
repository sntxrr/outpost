import type { OutpostApiClient } from '@outpost/api-client';
import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import {
  createDurableAvailableOfflineStore,
  getDriveSearchItemsByIds,
  type AvailableOfflineMark,
  type CacheStore,
  type DurableAvailableOfflineStore,
  type DurableStore,
} from '@/storage';

import { getDriveExtensions } from './drive-extensions';
import type { DriveItem } from './drive-logic';
import { fetchDriveItem } from './drive-queries';

/**
 * Drive's `Available Offline` marks. The marks live in `durable.db` (ADR-0036), so they
 * survive cache rebuilds; the actual downloads belong to T22, which listens through
 * `registerDriveExtensions({ onAvailableOfflineMarked, onAvailableOfflineUnmarked })`.
 */
export interface DriveAvailableOfflineController {
  listMarks(): Promise<readonly AvailableOfflineMark[]>;
  /**
   * Marks the item. Resolves `false` when a registered confirm (the `1 GiB` folder prompt)
   * said no.
   */
  mark(item: DriveItem): Promise<boolean>;
  unmark(itemId: string): Promise<void>;
}

export function createDriveAvailableOfflineController(
  store: DurableAvailableOfflineStore,
): DriveAvailableOfflineController {
  return {
    listMarks: () => store.listMarks(),
    async mark(item) {
      const event = {
        item: { id: item.id, kind: item.kind, name: item.name, path: item.path, size_bytes: item.size_bytes },
      };
      const confirm = getDriveExtensions().confirmAvailableOffline;
      if (confirm && !(await confirm(event))) {
        return false;
      }
      const mark = await store.upsertMark({ itemId: item.id, itemKind: item.kind });
      getDriveExtensions().onAvailableOfflineMarked?.({ ...event, mark });
      return true;
    },
    async unmark(itemId) {
      const result = await store.removeMark(itemId);
      getDriveExtensions().onAvailableOfflineUnmarked?.({
        itemId,
        orphanedLocalRelPaths: result.orphanedLocalRelPaths,
      });
    },
  };
}

/** Builds the default controller over the signed-in `durable.db` (memoized per store). */
export function useDefaultAvailableOfflineController(
  durableStore: DurableStore | null | undefined,
): DriveAvailableOfflineController | null {
  return useMemo(
    () =>
      durableStore
        ? createDriveAvailableOfflineController(createDurableAvailableOfflineStore({ durableStore }))
        : null,
    [durableStore],
  );
}

export const AVAILABLE_OFFLINE_MARKS_QUERY_KEY = ['drive-offline', 'marks'] as const;

export interface AvailableOfflineMarksState {
  readonly marks: readonly AvailableOfflineMark[];
  readonly markedIds: ReadonlySet<string>;
  readonly isLoading: boolean;
  /** Marks or unmarks; resolves to the new state (`null` when nothing changed). */
  readonly toggle: (item: DriveItem) => Promise<boolean | null>;
}

const EMPTY_MARKS: readonly AvailableOfflineMark[] = [];

export function useAvailableOfflineMarks(
  controller: DriveAvailableOfflineController | null,
): AvailableOfflineMarksState {
  const queryClient = useQueryClient();
  const query = useQuery<readonly AvailableOfflineMark[]>({
    queryKey: AVAILABLE_OFFLINE_MARKS_QUERY_KEY,
    enabled: controller !== null,
    // Local SQLite: always fresh, never garbage-collected mid-session.
    staleTime: Infinity,
    networkMode: 'always',
    queryFn: () => (controller ? controller.listMarks() : Promise.resolve(EMPTY_MARKS)),
  });
  const marks = query.data ?? EMPTY_MARKS;
  const markedIds = useMemo(() => new Set(marks.map((mark) => mark.itemId)), [marks]);

  const toggle = useCallback(
    async (item: DriveItem): Promise<boolean | null> => {
      if (!controller) {
        return null;
      }
      const current = (queryClient.getQueryData<readonly AvailableOfflineMark[]>(AVAILABLE_OFFLINE_MARKS_QUERY_KEY) ??
        EMPTY_MARKS).some((mark) => mark.itemId === item.id);
      let next: boolean | null;
      if (current) {
        await controller.unmark(item.id);
        next = false;
      } else {
        next = (await controller.mark(item)) ? true : null;
      }
      await queryClient.invalidateQueries({ queryKey: AVAILABLE_OFFLINE_MARKS_QUERY_KEY });
      return next;
    },
    [controller, queryClient],
  );

  return { marks, markedIds, isLoading: query.isLoading, toggle };
}

/**
 * Full Drive rows for a known list of item IDs: live from the server when online, else from
 * the `cache.db` Drive index, else `fallback(id)` so an entry never disappears from view.
 * Reads local SQLite, so it runs even while TanStack Query is offline (`networkMode: 'always'`).
 */
export function useDriveItemsByIdQuery(options: {
  readonly listKey: string;
  readonly ids: readonly string[];
  readonly fallback: (id: string) => DriveItem;
  readonly apiClient: OutpostApiClient | null;
  readonly cacheStore: CacheStore | null;
  readonly isOffline: boolean;
  readonly enabled: boolean;
}): UseQueryResult<DriveItem[]> {
  const { listKey, ids, fallback, apiClient, cacheStore, isOffline, enabled } = options;
  return useQuery<DriveItem[]>({
    queryKey: ['drive', listKey, ids, isOffline],
    enabled,
    networkMode: 'always',
    staleTime: 15_000,
    queryFn: async ({ signal }) => {
      const cached = cacheStore ? await getDriveSearchItemsByIds(cacheStore, ids).catch(() => []) : [];
      const cachedById = new Map(cached.map((hit) => [hit.itemId, hit]));
      const live = new Map<string, DriveItem>();
      if (apiClient && !isOffline) {
        const results = await Promise.allSettled(
          ids.map((id) => fetchDriveItem(apiClient, id, { showHidden: true, signal })),
        );
        results.forEach((result, index) => {
          if (result.status === 'fulfilled') {
            live.set(ids[index]!, result.value);
          }
        });
      }
      return ids.map((id): DriveItem => {
        const fresh = live.get(id);
        if (fresh) {
          return fresh;
        }
        const hit = cachedById.get(id);
        if (hit) {
          return {
            id: hit.itemId,
            kind: hit.kind,
            name: hit.name,
            path: hit.path,
            hidden: hit.hidden,
            starred: hit.starred,
            size_bytes: hit.sizeBytes,
            tags: [...hit.tags],
            ...(hit.parentId ? { parent_id: hit.parentId } : {}),
            ...(hit.modifiedAt ? { modified_at: hit.modifiedAt } : {}),
          };
        }
        return fallback(id);
      });
    },
  });
}

/** Rows for Drive's **Offline** view (see {@link useDriveItemsByIdQuery}). */
export function useAvailableOfflineItemsQuery(options: {
  readonly marks: readonly AvailableOfflineMark[];
  readonly apiClient: OutpostApiClient | null;
  readonly cacheStore: CacheStore | null;
  readonly isOffline: boolean;
  readonly enabled: boolean;
}): UseQueryResult<DriveItem[]> {
  const { marks, ...rest } = options;
  const ids = useMemo(() => marks.map((mark) => mark.itemId), [marks]);
  const kinds = useMemo(() => new Map(marks.map((mark) => [mark.itemId, mark.itemKind])), [marks]);
  return useDriveItemsByIdQuery({
    ...rest,
    listKey: 'offline-items',
    ids,
    fallback: (id) => {
      const kind = kinds.get(id) ?? 'file';
      return {
        id,
        kind,
        name: kind === 'folder' ? 'Offline folder' : 'Offline file',
        path: '',
        hidden: false,
        starred: false,
        size_bytes: 0,
      };
    },
  });
}
