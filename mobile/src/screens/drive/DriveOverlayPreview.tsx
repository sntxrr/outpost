import type { OutpostApiClient } from '@outpost/api-client';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, FolderOpen, WifiOff } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import {
  canQueueOfflineDriveStructuralMutation,
  enqueueDriveItemMove,
  enqueueDriveItemRename,
  getDriveMutationPreconditionsNotice,
} from '@/queue';
import {
  ShareLinkSheet,
  useShareLinksAvailable,
  type ShareLinkTarget,
  type TrashImpactWarning,
} from '@/shares';
import type { CacheStore } from '@/storage';
import { ConfirmSheet, SwipeDismissSheetFlatList, showToast } from '@/surfaces';
import { TagPicker, tagsQueryKeys } from '@/tags';
import { chromeMetrics, useTheme } from '@/theme';

import { AddToTasksSheet, type AddToTasksTarget } from '../tasks/AddToTasksSheet';
import { DriveDetailsSheet } from './DriveDetails';
import { DriveItemIcon } from './DriveItemViews';
import { DriveFolderPickerSheet, DriveNameSheet } from './DriveSheets';
import { DriveOfflineConfirmHost } from './DriveTransfersSheet';
import { DriveShareProgressSheet, useDriveFileShare } from './drive-file-share';
import {
  describeDriveItem,
  selectionLabel,
  sortDriveItems,
  type DriveItem,
  type DriveListing,
} from './drive-logic';
import {
  useAvailableOfflineMarks,
  useDefaultAvailableOfflineController,
} from './drive-offline';
import {
  driveErrorMessage,
  driveQueryKeys,
  fetchDriveListing,
  flattenDrivePages,
  indexDriveItems,
  invalidateDriveQueries,
  renameDriveItem,
  setDriveItemTags,
  setDriveStars,
  transferDriveItems,
} from './drive-queries';
import { executeDriveMoveToTrash, useLiveDriveConnection } from './drive-trash-actions';
import { DrivePreviewHost, type DrivePreviewItemActions } from './preview-host';

const LIVE_SHARE_TARGET = {} as const;

export interface DriveOverlayPreviewProps {
  readonly item: DriveItem;
  readonly apiClient?: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly showHidden?: boolean;
  readonly onClose: () => void;
  readonly onOpenNestedItem: (item: DriveItem) => void;
  readonly onPressTag?: (tag: string) => void;
  readonly onRegisterBeforeClose?: (guard: (() => boolean | Promise<boolean>) | null) => void;
}

interface CachedChildRow {
  readonly item_id: string;
  readonly parent_id: string | null;
  readonly kind: string;
  readonly name: string;
  readonly path: string;
  readonly size_bytes: number;
  readonly starred: number;
  readonly hidden: number;
  readonly tags_json: string;
  readonly modified_at: string;
  readonly [key: string]: unknown;
}

async function listCachedFolderChildren(
  cacheStore: CacheStore | null | undefined,
  folderId: string,
  showHidden: boolean,
): Promise<DriveItem[]> {
  if (!cacheStore) {
    return [];
  }
  try {
    const rows = await cacheStore.withDatabase((db) =>
      db.getAll<CachedChildRow>(
        `SELECT item_id, parent_id, kind, name, path, size_bytes, starred, hidden, tags_json, modified_at
         FROM drive_search_items
         WHERE parent_id = ?
           ${showHidden ? '' : 'AND hidden = 0'}
         ORDER BY CASE WHEN kind = 'folder' THEN 0 ELSE 1 END, LOWER(name) ASC`,
        [folderId],
      ),
    );
    return rows.map((row) => {
      let tags: string[] = [];
      try {
        const parsed: unknown = JSON.parse(row.tags_json);
        if (Array.isArray(parsed)) {
          tags = parsed.filter((t): t is string => typeof t === 'string');
        }
      } catch {
        // ignore malformed tags JSON
      }
      return {
        id: row.item_id,
        name: row.name,
        path: row.path,
        kind: row.kind === 'folder' ? 'folder' : 'file',
        size_bytes: Number(row.size_bytes) || 0,
        starred: Boolean(row.starred),
        hidden: Boolean(row.hidden),
        ...(row.parent_id ? { parent_id: row.parent_id } : {}),
        ...(row.modified_at ? { modified_at: row.modified_at } : {}),
        ...(tags.length > 0 ? { tags } : {}),
      };
    });
  } catch {
    return [];
  }
}

/**
 * Embedded Drive file and folder preview rendered inside `OverlayDetailHost`.
 * - Files render inline through `DrivePreviewHost` (`embedded: true`) so they stay inside
 *   the phone full-screen overlay or tablet centered sheet with `"Open in Drive"`.
 * - Folders render a paginated scrollable child list (backed by `GET /api/v1/drive/items`
 *   online and `cache.db` `drive_search_items` offline with `networkMode: 'always'`) where
 *   tapping any child stacks a nested overlay.
 */
export function DriveOverlayPreview({
  item,
  apiClient: apiClientProp,
  cacheStore: cacheStoreProp,
  isOffline: isOfflineProp,
  showHidden = false,
  onClose,
  onOpenNestedItem,
  onPressTag,
  onRegisterBeforeClose,
}: DriveOverlayPreviewProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useQueryClient();
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const apiClient = apiClientProp !== undefined ? apiClientProp : (coreRuntime?.apiClient ?? null);
  const cacheStore =
    cacheStoreProp !== undefined ? cacheStoreProp : (mobileRuntime?.storage?.cache ?? null);
  const isOffline =
    isOfflineProp !== undefined
      ? isOfflineProp
      : coreRuntime?.reachability.status === 'offline';

  const offlineController = useDefaultAvailableOfflineController(
    mobileRuntime?.storage?.durable ?? null,
  );
  const offlineMarks = useAvailableOfflineMarks(offlineController);
  const queueEngine = mobileRuntime?.queueEngine ?? null;
  const durableStore = mobileRuntime?.storage?.durable ?? null;
  const effectiveCapabilities =
    coreRuntime?.authSession.state.status === 'signed_in'
      ? coreRuntime.authSession.state.capabilities
      : undefined;
  const hasMutationPreconditions =
    effectiveCapabilities === undefined
      ? true
      : canQueueOfflineDriveStructuralMutation(effectiveCapabilities);
  const preconditionsNotice = getDriveMutationPreconditionsNotice();
  const canRenameOffline = queueEngine !== null && hasMutationPreconditions;
  const canMoveOffline = queueEngine !== null && durableStore !== null && hasMutationPreconditions;
  const canTrashOffline = queueEngine !== null && hasMutationPreconditions;
  const structuralOfflineHint = !isOffline
    ? null
    : !hasMutationPreconditions
      ? preconditionsNotice
      : null;
  const sharingAvailable = useShareLinksAvailable(LIVE_SHARE_TARGET);
  const fileShare = useDriveFileShare({ apiClient, isOffline });
  const getLiveConnection = useLiveDriveConnection(apiClient, isOffline);

  const [activeFile, setActiveFile] = useState<DriveItem>(item);
  const [detailsItem, setDetailsItem] = useState<DriveItem | null>(null);
  const [tagTarget, setTagTarget] = useState<DriveItem | null>(null);
  const [tagDraft, setTagDraft] = useState<readonly string[]>([]);
  const [shareTarget, setShareTarget] = useState<ShareLinkTarget | null>(null);
  const [addToTasksTarget, setAddToTasksTarget] = useState<AddToTasksTarget | null>(null);
  const [renameTarget, setRenameTarget] = useState<DriveItem | null>(null);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [transfer, setTransfer] = useState<{
    readonly operation: 'move' | 'copy';
    readonly item: DriveItem;
  } | null>(null);
  const [transferError, setTransferError] = useState<string | null>(null);
  const [mutationBusy, setMutationBusy] = useState(false);
  const [pendingTrashConfirm, setPendingTrashConfirm] = useState<{
    readonly warning: TrashImpactWarning;
    readonly resolve: (accepted: boolean) => void;
  } | null>(null);
  const pendingTrashConfirmRef = useRef<{
    readonly warning: TrashImpactWarning;
    readonly resolve: (accepted: boolean) => void;
  } | null>(null);

  useEffect(() => {
    pendingTrashConfirmRef.current = pendingTrashConfirm;
  }, [pendingTrashConfirm]);

  useEffect(() => {
    return () => {
      pendingTrashConfirmRef.current?.resolve(false);
      pendingTrashConfirmRef.current = null;
    };
  }, []);

  const confirmOverlayTrashImpact = useCallback(
    (warning: TrashImpactWarning): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        setPendingTrashConfirm((prev) => {
          prev?.resolve(false);
          return { warning, resolve };
        });
      }),
    [],
  );

  const settleOverlayTrashConfirm = useCallback((accepted: boolean) => {
    setPendingTrashConfirm((current) => {
      current?.resolve(accepted);
      return null;
    });
  }, []);

  // Keep local activeFile in sync when the resolved item prop changes.
  const [prevItemId, setPrevItemId] = useState(item.id);
  if (prevItemId !== item.id) {
    setPrevItemId(item.id);
    setActiveFile(item);
  }

  const isFolder = item.kind === 'folder';

  // Local SQLite fallback requires `networkMode: 'always'` so offline folder views resolve
  // immediately instead of pausing in React Query's online-only queue.
  const folderChildrenQuery = useInfiniteQuery<
    DriveListing,
    Error,
    { readonly pages: readonly DriveListing[]; readonly pageParams: readonly (string | null)[] },
    readonly ['drive', 'overlay-folder', string, boolean, boolean],
    string | null
  >({
    queryKey: ['drive', 'overlay-folder', item.id, showHidden, isOffline],
    enabled: isFolder,
    initialPageParam: null,
    networkMode: 'always',
    staleTime: 15_000,
    queryFn: async ({ signal, pageParam }) => {
      if (!isOffline && apiClient) {
        try {
          const listing = await fetchDriveListing(apiClient, {
            view: 'folder',
            parentId: item.id,
            sort: 'name',
            order: 'asc',
            showHidden,
            cursor: pageParam,
            limit: 100,
            signal,
          });
          const loaded = listing.items ?? [];
          indexDriveItems(cacheStore, loaded);
          for (const child of loaded) {
            queryClient.setQueryData(driveQueryKeys.item(child.id), child);
          }
          return listing;
        } catch (err) {
          if (
            err &&
            typeof err === 'object' &&
            'name' in err &&
            (err as { name?: unknown }).name === 'AbortError'
          ) {
            throw err;
          }
          if (!pageParam) {
            const fallback = await listCachedFolderChildren(cacheStore, item.id, showHidden);
            if (fallback.length > 0) {
              return {
                items: fallback,
                has_more: false,
                next_cursor: null,
              } as DriveListing;
            }
          }
          throw err;
        }
      }
      const cached = await listCachedFolderChildren(cacheStore, item.id, showHidden);
      return {
        items: cached,
        has_more: false,
        next_cursor: null,
      } as DriveListing;
    },
    getNextPageParam: (page) => (page.has_more && page.next_cursor ? page.next_cursor : undefined),
  });

  const folderItems = useMemo(
    () =>
      sortDriveItems(
        flattenDrivePages(folderChildrenQuery.data as Parameters<typeof flattenDrivePages<DriveListing>>[0]),
        'name',
        'asc',
      ),
    [folderChildrenQuery.data],
  );

  const handleOpenDetails = useCallback((target: DriveItem) => {
    setDetailsItem(target);
  }, []);

  const handleOpenTagPicker = useCallback((target: DriveItem) => {
    setDetailsItem(null);
    setTagTarget(target);
    setTagDraft(target.explicit_tags ?? target.tags ?? []);
  }, []);

  const handleToggleTag = useCallback(
    async (tag: string, nextSelected: boolean) => {
      if (!tagTarget || isOffline || !apiClient) {
        return;
      }
      const current = new Set(tagDraft);
      if (nextSelected) {
        current.add(tag);
      } else {
        current.delete(tag);
      }
      const nextTags = [...current];
      setTagDraft(nextTags);
      try {
        const saved = await setDriveItemTags(apiClient, tagTarget.id, nextTags, showHidden);
        const updatedTags = saved.tags ?? nextTags;
        setActiveFile((prev) =>
          prev.id === tagTarget.id
            ? { ...prev, tags: updatedTags, explicit_tags: updatedTags }
            : prev,
        );
        queryClient.setQueryData<DriveItem>(driveQueryKeys.item(tagTarget.id), (prev) =>
          prev ? { ...prev, tags: updatedTags, explicit_tags: updatedTags } : prev,
        );
        void queryClient.invalidateQueries({ queryKey: tagsQueryKeys.all });
        void invalidateDriveQueries(queryClient);
      } catch {
        // Keep user in TagPicker if save fails
      }
    },
    [apiClient, isOffline, queryClient, showHidden, tagDraft, tagTarget],
  );

  const handleOverlayRename = useCallback(
    async (nextName: string) => {
      if (!renameTarget) return;
      if (isOffline || !apiClient) {
        if (!hasMutationPreconditions) {
          setRenameError(preconditionsNotice);
          return;
        }
        if (!queueEngine) return;
        setMutationBusy(true);
        setRenameError(null);
        try {
          await enqueueDriveItemRename(
            queueEngine,
            {
              itemId: renameTarget.id,
              kind: renameTarget.kind,
              name: nextName,
              previousName: renameTarget.name,
              parentId: renameTarget.parent_id ?? null,
              expectedWriteEtag: renameTarget.write_etag ?? null,
              ...(effectiveCapabilities !== undefined ? { capabilities: effectiveCapabilities } : {}),
            },
            durableStore ?? undefined,
          );
          setActiveFile((prev) => (prev.id === renameTarget.id ? { ...prev, name: nextName } : prev));
          setRenameTarget(null);
          showToast({ message: `Renamed to “${nextName}” · Offline` });
        } catch (err) {
          setRenameError(driveErrorMessage(err, 'Could not queue rename.'));
        } finally {
          setMutationBusy(false);
        }
        return;
      }
      setMutationBusy(true);
      setRenameError(null);
      try {
        await renameDriveItem(apiClient, renameTarget.id, nextName);
        setActiveFile((prev) => (prev.id === renameTarget.id ? { ...prev, name: nextName } : prev));
        setRenameTarget(null);
        void invalidateDriveQueries(queryClient);
      } catch (err) {
        setRenameError(driveErrorMessage(err, 'Could not save the name.'));
      } finally {
        setMutationBusy(false);
      }
    },
    [
      apiClient,
      durableStore,
      effectiveCapabilities,
      hasMutationPreconditions,
      isOffline,
      preconditionsNotice,
      queryClient,
      queueEngine,
      renameTarget,
    ],
  );

  const handleOverlayTransfer = useCallback(
    async (destinationId: string | null) => {
      if (!transfer) return;
      if (isOffline || !apiClient) {
        if (transfer.operation !== 'move') return;
        if (!hasMutationPreconditions) {
          setTransferError(preconditionsNotice);
          return;
        }
        if (!queueEngine || !durableStore) return;
        setMutationBusy(true);
        setTransferError(null);
        try {
          await enqueueDriveItemMove(queueEngine, durableStore, {
            itemId: transfer.item.id,
            kind: transfer.item.kind,
            name: transfer.item.name,
            sourceParentId: transfer.item.parent_id ?? null,
            destinationId,
            expectedWriteEtag: transfer.item.write_etag ?? null,
            ...(effectiveCapabilities !== undefined ? { capabilities: effectiveCapabilities } : {}),
          });
          showToast({ message: `Moved ${selectionLabel([transfer.item])} · Offline` });
          setTransfer(null);
        } catch (err) {
          setTransferError(driveErrorMessage(err, 'Could not queue move.'));
        } finally {
          setMutationBusy(false);
        }
        return;
      }
      setMutationBusy(true);
      setTransferError(null);
      try {
        await transferDriveItems(apiClient, transfer.operation, [transfer.item.id], destinationId);
        showToast({
          message: `${transfer.operation === 'move' ? 'Moved' : 'Copied'} ${selectionLabel([transfer.item])}`,
        });
        setTransfer(null);
        void invalidateDriveQueries(queryClient);
      } catch (err) {
        setTransferError(driveErrorMessage(err, 'Could not finish. Try again.'));
      } finally {
        setMutationBusy(false);
      }
    },
    [
      apiClient,
      durableStore,
      effectiveCapabilities,
      hasMutationPreconditions,
      isOffline,
      preconditionsNotice,
      queryClient,
      queueEngine,
      transfer,
    ],
  );

  const handleOverlayTrash = useCallback(
    (target: DriveItem): Promise<boolean> =>
      executeDriveMoveToTrash([target], {
        getLiveConnection,
        queryClient,
        queueEngine,
        capabilities: effectiveCapabilities,
        toastIdPrefix: 'drive-overlay-trash',
        confirmTrashImpact: confirmOverlayTrashImpact,
        onCommitted: () => {
          onClose();
        },
      }),
    [
      confirmOverlayTrashImpact,
      effectiveCapabilities,
      getLiveConnection,
      onClose,
      queryClient,
      queueEngine,
    ],
  );

  const handleToggleAvailableOffline = useCallback(
    async (target: DriveItem) => {
      try {
        const next = await offlineMarks.toggle(target);
        if (next === true) {
          showToast({
            id: `drive-offline-${target.id}`,
            message: `“${target.name}” will be available offline.`,
          });
        } else if (next === false) {
          showToast({
            id: `drive-offline-${target.id}`,
            message: `“${target.name}” is no longer available offline.`,
          });
        }
      } catch (err) {
        showToast({
          message: driveErrorMessage(err, 'Could not change Available Offline.'),
          tone: 'error',
        });
      }
    },
    [offlineMarks],
  );

  const overlayItemActions = useMemo<DrivePreviewItemActions>(
    () => ({
      onRename: (target) => {
        setRenameError(null);
        setRenameTarget(target);
      },
      onMove: (target) => {
        setTransferError(null);
        setTransfer({ operation: 'move', item: target });
      },
      onCopy: (target) => {
        setTransferError(null);
        setTransfer({ operation: 'copy', item: target });
      },
      onToggleStar: async (target) => {
        if (!apiClient || isOffline) return;
        const nextStarred = !target.starred;
        try {
          await setDriveStars(apiClient, [target.id], nextStarred, showHidden);
          setActiveFile((prev) =>
            prev.id === target.id ? { ...prev, starred: nextStarred } : prev,
          );
          void invalidateDriveQueries(queryClient);
        } catch (err) {
          showToast({
            message: driveErrorMessage(err, nextStarred ? 'Could not star.' : 'Could not unstar.'),
            tone: 'error',
          });
        }
      },
      onToggleAvailableOffline: handleToggleAvailableOffline,
      onShareLink: (target) => setShareTarget({ id: target.id, name: target.name }),
      onAddToTasks: (target) =>
        setAddToTasksTarget({ kind: 'file', id: target.id, title: target.name }),
      onTrash: handleOverlayTrash,
      sharingAvailable,
      canTrashOffline,
      canRenameOffline,
      canMoveOffline,
      structuralOfflineHint,
    }),
    [
      apiClient,
      canMoveOffline,
      canRenameOffline,
      canTrashOffline,
      handleOverlayTrash,
      handleToggleAvailableOffline,
      isOffline,
      queryClient,
      sharingAvailable,
      showHidden,
      structuralOfflineHint,
    ],
  );

  if (isFolder) {
    return (
      <View testID="drive-folder-overlay-preview" style={[styles.root, { backgroundColor: colors.bgCanvas }]}>
        {item.path ? (
          <View
            style={[
              styles.pathBar,
              {
                borderBottomColor: colors.borderHairline,
                paddingHorizontal: spacing.md,
                paddingVertical: spacing.xs,
              },
            ]}
          >
            <FolderOpen size={14} color={colors.textMuted} strokeWidth={1.85} />
            <Text
              numberOfLines={1}
              style={[typography.caption, { color: colors.textMuted, flex: 1 }]}
            >
              {item.path}
            </Text>
          </View>
        ) : null}

        {folderChildrenQuery.isLoading ? (
          <View testID="drive-folder-overlay-loading" style={[styles.centerState, { padding: spacing.xl }]}>
            <ActivityIndicator size="small" color={colors.accent} />
            <Text style={[typography.secondary, { color: colors.textMuted }]}>Loading folder…</Text>
          </View>
        ) : folderChildrenQuery.isError ? (
          <View testID="drive-folder-overlay-error" style={[styles.centerState, { padding: spacing.xl }]}>
            {isOffline ? (
              <WifiOff size={24} color={colors.textMuted} strokeWidth={1.7} />
            ) : (
              <FolderOpen size={24} color={colors.textMuted} strokeWidth={1.7} />
            )}
            <Text style={[typography.secondary, styles.centerText, { color: colors.textSecondary }]}>
              {isOffline ? 'Folder contents are not cached offline.' : 'Could not load this folder.'}
            </Text>
          </View>
        ) : folderItems.length === 0 ? (
          <View testID="drive-folder-overlay-empty" style={[styles.centerState, { padding: spacing.xl }]}>
            <FolderOpen size={28} color={colors.textMuted} strokeWidth={1.6} />
            <Text style={[typography.secondary, styles.centerText, { color: colors.textMuted }]}>
              {isOffline ? 'No cached items in this folder.' : 'This folder is empty.'}
            </Text>
          </View>
        ) : (
          <SwipeDismissSheetFlatList
            testID="drive-folder-overlay-list"
            gestureTestID="drive-folder-overlay-list-native"
            removeClippedSubviews={false}
            data={folderItems}
            keyExtractor={(child) => child.id}
            contentContainerStyle={{ paddingVertical: spacing.xs }}
            onEndReachedThreshold={0.4}
            onEndReached={() => {
              if (folderChildrenQuery.hasNextPage && !folderChildrenQuery.isFetchingNextPage) {
                void folderChildrenQuery.fetchNextPage();
              }
            }}
            ListFooterComponent={
              folderChildrenQuery.isFetchingNextPage ? (
                <View style={{ padding: spacing.md, alignItems: 'center' }}>
                  <ActivityIndicator size="small" color={colors.accent} />
                </View>
              ) : undefined
            }
            renderItem={({ item: child }) => (
              <Pressable
                testID={`drive-folder-overlay-item-${child.id}`}
                onPress={() => onOpenNestedItem(child)}
                accessibilityRole="button"
                accessibilityLabel={`Open ${child.name}`}
                style={({ pressed }) => [
                  styles.folderRow,
                  {
                    paddingHorizontal: spacing.md,
                    borderBottomColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : 'transparent',
                  },
                ]}
              >
                <View
                  style={[
                    styles.itemIconWrap,
                    { backgroundColor: colors.bgSubtle, borderRadius: radii.sm },
                  ]}
                >
                  <DriveItemIcon item={child} size={18} />
                </View>
                <View style={styles.itemMeta}>
                  <Text
                    numberOfLines={1}
                    style={[typography.bodyMedium, { color: colors.textPrimary }]}
                  >
                    {child.name}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={[typography.caption, { color: colors.textMuted }]}
                  >
                    {describeDriveItem(child)}
                  </Text>
                </View>
                <ChevronRight size={16} color={colors.textMuted} strokeWidth={1.85} />
              </Pressable>
            )}
          />
        )}
      </View>
    );
  }

  return (
    <View testID="drive-file-overlay-preview" style={styles.root}>
      <DrivePreviewHost
        request={{ item: activeFile, siblings: [activeFile] }}
        apiClient={apiClient}
        isOffline={isOffline}
        isAvailableOffline={offlineMarks.markedIds.has(activeFile.id)}
        itemActions={overlayItemActions}
        onClose={onClose}
        onOpenDetails={handleOpenDetails}
        onNavigate={setActiveFile}
        embedded
        onRegisterBeforeClose={onRegisterBeforeClose}
      />

      <DriveDetailsSheet
        visible={detailsItem !== null}
        item={detailsItem}
        apiClient={apiClient}
        isOffline={isOffline}
        isAvailableOffline={detailsItem ? offlineMarks.markedIds.has(detailsItem.id) : false}
        onDismiss={() => setDetailsItem(null)}
        onEditTags={handleOpenTagPicker}
        onShare={(target) => {
          setDetailsItem(null);
          setShareTarget({ id: target.id, name: target.name });
        }}
        onShareFile={(target) => {
          setDetailsItem(null);
          void fileShare.shareFile(target);
        }}
        shareFileBusy={fileShare.busy}
        onAddToTasks={(target) => {
          setDetailsItem(null);
          setAddToTasksTarget({ kind: 'file', id: target.id, title: target.name });
        }}
        onToggleAvailableOffline={(target) => {
          void handleToggleAvailableOffline(target);
        }}
        onTagPress={(tag) => {
          setDetailsItem(null);
          onPressTag?.(tag);
        }}
      />

      <DriveNameSheet
        visible={renameTarget !== null}
        title="Rename"
        confirmLabel="Rename"
        initialName={renameTarget?.name ?? ''}
        selectBaseName={renameTarget?.kind === 'file'}
        busy={mutationBusy}
        errorMessage={renameError}
        onSubmit={(name) => void handleOverlayRename(name)}
        onDismiss={() => setRenameTarget(null)}
        testID="drive-overlay-name-sheet"
      />

      <DriveFolderPickerSheet
        visible={transfer !== null}
        title={
          transfer
            ? `${transfer.operation === 'move' ? 'Move' : 'Copy'} ${selectionLabel([transfer.item])}`
            : ''
        }
        confirmLabel={transfer?.operation === 'copy' ? 'Copy' : 'Move'}
        apiClient={apiClient}
        showHidden={showHidden}
        excludeIds={transfer?.operation === 'move' ? [transfer.item.id] : []}
        busy={mutationBusy}
        errorMessage={transferError}
        onConfirm={(destinationId) => void handleOverlayTransfer(destinationId)}
        onDismiss={() => setTransfer(null)}
        testID="drive-overlay-folder-picker"
      />

      <DriveShareProgressSheet state={fileShare.progressState} onCancel={fileShare.cancel} />

      <TagPicker
        visible={tagTarget !== null}
        selectedTags={tagDraft}
        title="Tags"
        apiClient={apiClient}
        isOffline={isOffline}
        maxTags={50}
        onChange={setTagDraft}
        onToggleTag={(tag, nextSelected) => void handleToggleTag(tag, nextSelected)}
        onClose={() => setTagTarget(null)}
        testID="drive-overlay-tag-picker"
      />

      <ShareLinkSheet
        visible={shareTarget !== null}
        target={shareTarget}
        apiClient={apiClient}
        onDismiss={() => setShareTarget(null)}
      />

      <AddToTasksSheet
        visible={addToTasksTarget !== null}
        target={addToTasksTarget}
        apiClient={apiClient}
        cacheStore={cacheStore}
        isOffline={isOffline}
        onClose={() => setAddToTasksTarget(null)}
      />

      <ConfirmSheet
        visible={pendingTrashConfirm !== null}
        title={pendingTrashConfirm?.warning.title ?? ''}
        message={pendingTrashConfirm?.warning.message ?? null}
        confirmLabel={pendingTrashConfirm?.warning.confirmLabel ?? 'Move to Trash'}
        cancelLabel={pendingTrashConfirm?.warning.cancelLabel ?? 'Cancel'}
        tone="danger"
        onConfirm={() => settleOverlayTrashConfirm(true)}
        onCancel={() => settleOverlayTrashConfirm(false)}
        onDismiss={() => settleOverlayTrashConfirm(false)}
        testID="drive-overlay-confirm-sheet"
      />

      <DriveOfflineConfirmHost />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
  },
  pathBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  centerState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  centerText: {
    textAlign: 'center',
    maxWidth: 300,
  },
  folderRow: {
    minHeight: chromeMetrics.touchTargetMin + 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  itemIconWrap: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  itemMeta: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
});
