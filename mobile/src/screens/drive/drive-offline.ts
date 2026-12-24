import type { OutpostApiClient } from '@outpost/api-client';
import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import {
  DRIVE_PENDING_ACTIONS,
  type DriveFileCreatePayload,
  type DriveFolderCreatePayload,
  type DriveItemMovePayload,
  type DriveItemRenamePayload,
} from '@/queue';
import {
  createDurableAvailableOfflineStore,
  getDriveSearchItemsByIds,
  type AvailableOfflineMark,
  type CacheStore,
  type DurableAvailableOfflineStore,
  type DurableStore,
  type PendingChangeRecord,
} from '@/storage';

import { getDriveExtensions } from './drive-extensions';
import type { DriveItem, DriveScope } from './drive-logic';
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

/**
 * Overlays queued offline Drive mutations from `Pending Changes` onto a Drive listing
 * so offline folder creates, file uploads, renames, moves, and Trash deletes appear
 * immediately in the UI without waiting for reconnect (#1287).
 */
export function projectPendingDriveChanges(
  rawItems: readonly DriveItem[],
  scope: DriveScope,
  pendingItems: readonly PendingChangeRecord[],
  settlingHiddenIds?: ReadonlySet<string>,
): DriveItem[] {
  // Keep failed/conflicted creates visible in the folder (so they never vanish into
  // Sync Issues only), while ignoring failed structural deletes/moves/renames.
  const activeDrivePending = pendingItems.filter(
    (row) =>
      row.entityType === 'drive' &&
      (row.status !== 'failed' ||
        row.action === DRIVE_PENDING_ACTIONS.FOLDER_CREATE ||
        row.action === DRIVE_PENDING_ACTIONS.FILE_CREATE),
  );
  if (activeDrivePending.length === 0 && (!settlingHiddenIds || settlingHiddenIds.size === 0)) {
    return [...rawItems];
  }

  const trashedIds = new Set<string>(settlingHiddenIds ?? []);
  const renamedNameById = new Map<string, string>();
  const movedDestById = new Map<string, string | null>();
  const movedMetaById = new Map<string, { readonly name: string; readonly kind: 'file' | 'folder'; readonly modifiedAt: string }>();
  const createdFolders: DriveItem[] = [];
  const createdFiles: DriveItem[] = [];

  for (const row of activeDrivePending) {
    switch (row.action) {
      case DRIVE_PENDING_ACTIONS.ITEM_TRASH:
        trashedIds.add(row.entityId);
        break;
      case DRIVE_PENDING_ACTIONS.ITEM_RENAME: {
        const payload = row.payload as DriveItemRenamePayload | null;
        if (payload?.name) {
          renamedNameById.set(row.entityId, payload.name);
        }
        break;
      }
      case DRIVE_PENDING_ACTIONS.ITEM_MOVE: {
        const payload = row.payload as DriveItemMovePayload | null;
        if (payload) {
          movedDestById.set(row.entityId, payload.destinationId ?? null);
          movedMetaById.set(row.entityId, {
            name: renamedNameById.get(row.entityId) ?? payload.name,
            kind: payload.kind,
            modifiedAt: payload.localModifiedAt,
          });
        }
        break;
      }
      case DRIVE_PENDING_ACTIONS.FOLDER_CREATE: {
        const payload = row.payload as DriveFolderCreatePayload | null;
        if (payload?.localFolderId && payload.name) {
          createdFolders.push({
            id: payload.localFolderId,
            kind: 'folder',
            name: payload.name,
            path: payload.name,
            hidden: payload.name.startsWith('.'),
            starred: false,
            size_bytes: 0,
            ...(payload.parentId ? { parent_id: payload.parentId } : {}),
            modified_at: payload.localModifiedAt,
          });
        }
        break;
      }
      case DRIVE_PENDING_ACTIONS.FILE_CREATE: {
        const payload = row.payload as DriveFileCreatePayload | null;
        if (payload?.localItemId && payload.name) {
          createdFiles.push({
            id: payload.localItemId,
            kind: 'file',
            name: payload.name,
            path: payload.name,
            hidden: payload.name.startsWith('.'),
            starred: false,
            size_bytes: payload.byteSize,
            ...(payload.parentId ? { parent_id: payload.parentId } : {}),
            ...(payload.mimeType ? { mime_type: payload.mimeType } : {}),
            modified_at: payload.localModifiedAt,
          });
        }
        break;
      }
    }
  }

  const currentFolderId = scope.kind === 'folder' ? scope.folderId : undefined;
  const out: DriveItem[] = [];
  const presentIds = new Set<string>();

  for (const item of rawItems) {
    if (trashedIds.has(item.id)) {
      continue;
    }
    if (scope.kind === 'folder' && movedDestById.has(item.id)) {
      const dest = movedDestById.get(item.id) ?? null;
      if (dest !== (currentFolderId ?? null)) {
        continue;
      }
    }
    const nextName = renamedNameById.get(item.id);
    const projected = nextName && nextName !== item.name ? { ...item, name: nextName } : item;
    out.push(projected);
    presentIds.add(projected.id);
  }

  if (scope.kind === 'folder') {
    const targetParent = currentFolderId ?? null;
    for (const synthetic of [...createdFolders, ...createdFiles]) {
      if (trashedIds.has(synthetic.id) || presentIds.has(synthetic.id)) {
        continue;
      }
      const effectiveParent = movedDestById.has(synthetic.id)
        ? (movedDestById.get(synthetic.id) ?? null)
        : (synthetic.parent_id ?? null);
      if (effectiveParent !== targetParent) {
        continue;
      }
      const nextName = renamedNameById.get(synthetic.id);
      out.push(nextName ? { ...synthetic, name: nextName } : synthetic);
      presentIds.add(synthetic.id);
    }

    for (const [movedId, dest] of movedDestById.entries()) {
      if (dest !== targetParent || trashedIds.has(movedId) || presentIds.has(movedId)) {
        continue;
      }
      const meta = movedMetaById.get(movedId);
      if (!meta) {
        continue;
      }
      out.push({
        id: movedId,
        kind: meta.kind,
        name: renamedNameById.get(movedId) ?? meta.name,
        path: renamedNameById.get(movedId) ?? meta.name,
        hidden: meta.name.startsWith('.'),
        starred: false,
        size_bytes: 0,
        ...(targetParent ? { parent_id: targetParent } : {}),
        modified_at: meta.modifiedAt,
      });
      presentIds.add(movedId);
    }
  }

  return out;
}

/**
 * Returns locally created offline folders whose current parent matches `parentId`,
 * so `DriveFolderPickerSheet` can browse and target offline-created folders when moving items.
 */
export function getPendingOfflineFolderChildren(
  parentId: string | null,
  pendingItems: readonly PendingChangeRecord[],
): DriveItem[] {
  const projected = projectPendingDriveChanges([], { kind: 'folder', folderId: parentId }, pendingItems);
  return projected.filter((item) => item.kind === 'folder');
}

/**
 * Reads cached subfolders under `parentId` from `cache.db` (`drive_search_items`)
 * for offline folder-picker browsing.
 */
export async function listCachedDriveFolders(
  cacheStore: CacheStore | null | undefined,
  parentId: string | null,
  showHidden: boolean,
): Promise<DriveItem[]> {
  if (!cacheStore) {
    return [];
  }
  try {
    const rows = await cacheStore.withDatabase((db) =>
      parentId === null
        ? db.getAll<{
            readonly item_id: string;
            readonly parent_id: string | null;
            readonly name: string;
            readonly path: string;
            readonly starred: number;
            readonly hidden: number;
            readonly modified_at: string;
          }>(
            `SELECT item_id, parent_id, name, path, starred, hidden, modified_at
             FROM drive_search_items
             WHERE kind = 'folder' AND (parent_id IS NULL OR parent_id = '')
               ${showHidden ? '' : 'AND hidden = 0'}
             ORDER BY LOWER(name) ASC`,
          )
        : db.getAll<{
            readonly item_id: string;
            readonly parent_id: string | null;
            readonly name: string;
            readonly path: string;
            readonly starred: number;
            readonly hidden: number;
            readonly modified_at: string;
          }>(
            `SELECT item_id, parent_id, name, path, starred, hidden, modified_at
             FROM drive_search_items
             WHERE kind = 'folder' AND parent_id = ?
               ${showHidden ? '' : 'AND hidden = 0'}
             ORDER BY LOWER(name) ASC`,
            [parentId],
          ),
    );
    return rows.map((row) => ({
      id: row.item_id,
      kind: 'folder',
      name: row.name,
      path: row.path,
      hidden: Boolean(row.hidden),
      starred: Boolean(row.starred),
      size_bytes: 0,
      ...(row.parent_id ? { parent_id: row.parent_id } : {}),
      ...(row.modified_at ? { modified_at: row.modified_at } : {}),
    }));
  } catch {
    return [];
  }
}
