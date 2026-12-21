import type { OutpostApiClient } from '@outpost/api-client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDownToLine,
  Copy,
  FolderInput,
  FolderPlus,
  Info,
  Link2,
  ListPlus,
  Pencil,
  RotateCcw,
  Star,
  StarOff,
  Tag,
  Trash2,
  X,
} from 'lucide-react-native';
import React, { useCallback, useMemo, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';

import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { useResponsiveLayout } from '@/layout';
import {
  AppDrawer,
  AppDrawerTitleTrigger,
  ShellHeaderNewButton,
  resolveAppDrawerMode,
  useAppCreateRequest,
  useIsShellRouteActive,
  useOpenInAppTarget,
  useShellHeaderSlot,
  useShellRouteReselect,
  type ShellHeaderSlotConfig,
} from '@/navigation';
import {
  ShareLinkSheet,
  checkTrashImpact,
  confirmTrashImpactWarning,
  flattenShareLinkPages,
  formatTrashImpactWarning,
  getCachedActiveShareCount,
  isActiveShareLink,
  shareLinksQueryKeys,
  useShareLinksAvailable,
  useShareLinksQuery,
  type ShareLinkSheetActions,
  type ShareLinkTarget,
  type TrashImpactWarning,
} from '@/shares';
import { recordRecentOpenedItem, type CacheStore } from '@/storage';
import { HairlineDivider, WorkSurface, shadowTokenToStyle } from '@/surfaces';
import { TagPicker, tagsQueryKeys } from '@/tags';
import { useTheme } from '@/theme';

import { AddToTasksSheet, type AddToTasksTarget } from '../tasks/AddToTasksSheet';

import { DriveBrowserPane } from './DriveBrowserPane';
import { DriveBulkBar } from './DriveBulkBar';
import { DriveDetailsPanel, DriveDetailsSheet } from './DriveDetails';
import { DriveDrawerContent } from './DriveDrawerContent';
import { DriveJobsBanner } from './DriveJobsBanner';
import {
  DriveActionSheet,
  DriveFolderMenuSheet,
  DriveFolderPickerSheet,
  DriveNameSheet,
  DrivePathSheet,
  type DriveSheetAction,
} from './DriveSheets';
import { DriveTrashView } from './DriveTrashView';
import { useDriveExtensions } from './drive-extensions';
import { useDriveJobTracker } from './drive-jobs';
import {
  ALL_FILES_SCOPE,
  NEEDS_CONNECTION,
  canAddToTasks,
  defaultDriveSort,
  defaultOrderForSort,
  driveScopeKey,
  driveScopeTitle,
  isFolderScope,
  planDriveBulkActions,
  pluralize,
  resolveDriveLayout,
  selectionLabel,
  sortDriveItems,
  type DriveBreadcrumb,
  type DriveItem,
  type DriveLayout,
  type DriveOrder,
  type DriveScope,
  type DriveSort,
  type DriveTrashItem,
} from './drive-logic';
import {
  useAvailableOfflineItemsQuery,
  useAvailableOfflineMarks,
  useDefaultAvailableOfflineController,
  useDriveItemsByIdQuery,
  type DriveAvailableOfflineController,
} from './drive-offline';
import {
  bulkUpdateDriveItemTags,
  createDriveFolder,
  deleteDriveTrashItem,
  driveErrorMessage,
  driveQueryKeys,
  emptyDriveTrash,
  fetchDriveItem,
  flattenDrivePages,
  invalidateDriveQueries,
  patchDrivePreferences,
  renameDriveItem,
  restoreDriveTrashItem,
  setDriveFolderLayout,
  setDriveStars,
  transferDriveItems,
  trashDriveItems,
  useDriveListingQuery,
  useDrivePreferencesQuery,
  useDriveTaggedQuery,
  useDriveTagsQuery,
  useDriveTrashQuery,
} from './drive-queries';
import { DrivePreviewHost, type DrivePreviewRequest } from './preview-host';
import type { DriveTransferManager } from './drive-transfer-manager';
import { DriveTransfersHost, type DriveUploadPickers } from './drive-transfers-extension';

const DETAILS_PANEL_WIDTH = 340;
const EMPTY_ITEMS: readonly DriveItem[] = [];
const EMPTY_CRUMBS: readonly DriveBreadcrumb[] = [];

export interface DriveConfirmOptions {
  readonly title: string;
  readonly message: string;
  readonly confirmLabel: string;
}

export interface DriveScreenProps {
  /** API client override for tests (defaults to `CoreRuntime.apiClient`). */
  readonly apiClient?: OutpostApiClient | null;
  /** `cache.db` for the offline Drive search index (defaults to `MobileRuntime.storage.cache`). */
  readonly cacheStore?: CacheStore | null;
  /** Offline override for tests (defaults to `CoreRuntime.reachability`). */
  readonly isOffline?: boolean;
  /** `Available Offline` marks (defaults to `durable.db` through `MobileRuntime.storage.durable`). */
  readonly availableOffline?: DriveAvailableOfflineController | null;
  /** Canonical route params (`buildDriveFolderHref`): open this folder… */
  readonly routeFolderId?: string | null;
  /** …and highlight this item in it. */
  readonly routeSelectItemId?: string | null;
  /** S3 job polling interval (tests use a short one). */
  readonly jobPollIntervalMs?: number;
  /** Asks before revoking Share Links on Move to Trash (native Alert by default). */
  readonly confirmTrashImpact?: (warning: TrashImpactWarning) => Promise<boolean>;
  /** Asks before Delete forever / Empty Trash (native Alert by default). */
  readonly confirmDestructive?: (options: DriveConfirmOptions) => Promise<boolean>;
  /** Device actions for the Share Link sheet (tests). */
  readonly shareLinkActions?: ShareLinkSheetActions;
  /** Transfer manager override for tests (defaults to `MobileRuntime.driveTransferManager`). */
  readonly transferManager?: DriveTransferManager | null;
  /** Upload picker overrides for tests (Take photo or video, Photo library, Browse files). */
  readonly uploadPickers?: DriveUploadPickers;
}

function defaultConfirmDestructive(options: DriveConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    Alert.alert(
      options.title,
      options.message,
      [
        { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
        { text: options.confirmLabel, style: 'destructive', onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

interface DriveToast {
  readonly message: string;
  readonly tone: 'default' | 'error';
  readonly undo?: () => void;
}

type TransferRequest = { readonly operation: 'move' | 'copy'; readonly items: readonly DriveItem[] };
type NamePrompt = { readonly kind: 'rename'; readonly item: DriveItem } | { readonly kind: 'new-folder' };

/** A live (not trashed) Drive item, for the Share Links feature check. */
const LIVE_SHARE_TARGET = {} as const;

function shareLinkToItem(link: {
  readonly item_id: string;
  readonly item_kind?: 'file' | 'folder';
  readonly item_name?: string;
  readonly item_path?: string;
}): DriveItem {
  return {
    id: link.item_id,
    kind: link.item_kind ?? 'file',
    name: link.item_name?.trim() || 'Unavailable item',
    path: link.item_path ?? '',
    hidden: false,
    starred: false,
    size_bytes: 0,
  };
}

/**
 * Live Drive App (#1152): All files, Recent, Starred, Offline, Shared and Trash; folder tree
 * and `#tag`s in the App Drawer; List/Grid with per-folder layout memory; bouncy swipes
 * (right = `Available Offline`, left = Move to Trash with Undo and the active-Share-Link
 * warning); `⋯` menus, a bulk bar, S3 `202` job progress + Retry, and Details as a sheet on
 * phones or a right-hand panel on wide tablets in every Surface style. File previews open
 * through `preview-host.tsx`.
 */
export function DriveScreen({
  apiClient: apiClientProp,
  cacheStore: cacheStoreProp,
  isOffline: isOfflineProp,
  availableOffline: availableOfflineProp,
  routeFolderId = null,
  routeSelectItemId = null,
  jobPollIntervalMs,
  confirmTrashImpact = confirmTrashImpactWarning,
  confirmDestructive = defaultConfirmDestructive,
  shareLinkActions,
  transferManager: transferManagerProp,
  uploadPickers,
}: DriveScreenProps = {}) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useQueryClient();
  const layout = useResponsiveLayout();
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const extensions = useDriveExtensions();

  const apiClient = apiClientProp !== undefined ? apiClientProp : (coreRuntime?.apiClient ?? null);
  const isOffline = isOfflineProp !== undefined ? isOfflineProp : coreRuntime?.reachability.status === 'offline';
  const cacheStore = cacheStoreProp !== undefined ? cacheStoreProp : (mobileRuntime?.storage?.cache ?? null);
  const defaultOfflineController = useDefaultAvailableOfflineController(
    availableOfflineProp === undefined ? (mobileRuntime?.storage?.durable ?? null) : null,
  );
  const offlineController = availableOfflineProp !== undefined ? availableOfflineProp : defaultOfflineController;
  const transferManager =
    transferManagerProp !== undefined ? transferManagerProp : (mobileRuntime?.driveTransferManager ?? null);
  const isWide = layout.paneCount === 2;

  // --- Drawer ---------------------------------------------------------------
  const drawerMode = resolveAppDrawerMode(layout.windowWidth, layout.isPhone);
  const [drawerOpenByMode, setDrawerOpenByMode] = useState<Partial<Record<'overlay' | 'persistent', boolean>>>({});
  const drawerOpen = drawerOpenByMode[drawerMode] ?? drawerMode === 'persistent';
  const setDrawerOpen = useCallback(
    (next: boolean) => setDrawerOpenByMode((prev) => ({ ...prev, [drawerMode]: next })),
    [drawerMode],
  );

  // --- Where we are ---------------------------------------------------------
  const [scope, setScope] = useState<DriveScope>(() =>
    routeFolderId ? { kind: 'folder', folderId: routeFolderId } : ALL_FILES_SCOPE,
  );
  const [highlightId, setHighlightId] = useState<string | null>(routeSelectItemId);
  const [scrollToId, setScrollToId] = useState<string | null>(routeSelectItemId);
  const routeKey = `${routeFolderId ?? ''}|${routeSelectItemId ?? ''}`;
  const [prevRouteKey, setPrevRouteKey] = useState(routeKey);
  const scopeKey = driveScopeKey(scope);

  const [sortByScope, setSortByScope] = useState<Readonly<Record<string, { sort: DriveSort; order: DriveOrder }>>>({});
  const { sort, order } = sortByScope[scopeKey] ?? defaultDriveSort(scope);
  const [layoutOverrides, setLayoutOverrides] = useState<Readonly<Record<string, DriveLayout>>>({});

  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const [detailsSheetOpen, setDetailsSheetOpen] = useState(false);
  const [detailsPanelOpen, setDetailsPanelOpen] = useState(true);
  // A new route (deep link, Search result) jumps to its folder with a fresh selection.
  if (prevRouteKey !== routeKey) {
    setPrevRouteKey(routeKey);
    if (routeFolderId || routeSelectItemId) {
      setScope({ kind: 'folder', folderId: routeFolderId });
      setHighlightId(routeSelectItemId);
      setScrollToId(routeSelectItemId);
      setSelectionMode(false);
      setSelectedIds(new Set());
      setDetailsId(null);
      setDetailsSheetOpen(false);
    }
  }

  const [menuItem, setMenuItem] = useState<DriveItem | null>(null);
  const [bulkMenuOpen, setBulkMenuOpen] = useState(false);
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  const [folderMenuOpen, setFolderMenuOpen] = useState(false);
  const [pathSheetOpen, setPathSheetOpen] = useState(false);
  const [namePrompt, setNamePrompt] = useState<NamePrompt | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [transfer, setTransfer] = useState<TransferRequest | null>(null);
  const [transferError, setTransferError] = useState<string | null>(null);
  const [tagTargets, setTagTargets] = useState<readonly DriveItem[] | null>(null);
  const [tagDraft, setTagDraft] = useState<readonly string[]>([]);
  const [shareTarget, setShareTarget] = useState<ShareLinkTarget | null>(null);
  const [addToTasksTarget, setAddToTasksTarget] = useState<AddToTasksTarget | null>(null);
  const [preview, setPreview] = useState<DrivePreviewRequest | null>(null);
  const [toast, setToast] = useState<DriveToast | null>(null);
  const [busy, setBusy] = useState(false);
  const [trashBusyId, setTrashBusyId] = useState<string | null>(null);

  const jobs = useDriveJobTracker({ apiClient, pollIntervalMs: jobPollIntervalMs });
  // The Admin can turn Share Links off (`features.share_links`): then Share is never offered.
  const sharingAvailable = useShareLinksAvailable(LIVE_SHARE_TARGET);

  // --- Data -----------------------------------------------------------------
  const prefsQuery = useDrivePreferencesQuery(apiClient);
  const prefs = prefsQuery.data ?? null;
  const showHidden = prefs?.show_hidden_files ?? false;

  const listingView = scope.kind === 'recent' ? 'recent' : scope.kind === 'starred' ? 'starred' : 'folder';
  const listingQuery = useDriveListingQuery({
    apiClient,
    view: listingView,
    folderId: scope.kind === 'folder' ? scope.folderId : null,
    sort,
    order,
    showHidden,
    cacheStore,
    enabled: scope.kind === 'folder' || scope.kind === 'recent' || scope.kind === 'starred',
  });
  const taggedQuery = useDriveTaggedQuery({
    apiClient,
    tag: scope.kind === 'tag' ? scope.tag : null,
    showHidden,
    sort,
    order,
    cacheStore,
  });
  const trashQuery = useDriveTrashQuery(apiClient, scope.kind === 'trash');
  const sharedQuery = useShareLinksQuery({ apiClient, enabled: scope.kind === 'shared' && !isOffline });
  // Share Links only carry a name and path: look up each shared item for size, star and tags.
  const sharedLinksByItem = useMemo(() => {
    const byItem = new Map<string, DriveItem>();
    for (const link of flattenShareLinkPages(sharedQuery.data)) {
      if (isActiveShareLink(link) && !byItem.has(link.item_id)) {
        byItem.set(link.item_id, shareLinkToItem(link));
      }
    }
    return byItem;
  }, [sharedQuery.data]);
  const sharedIds = useMemo(() => [...sharedLinksByItem.keys()], [sharedLinksByItem]);
  const sharedItemsQuery = useDriveItemsByIdQuery({
    listKey: 'shared-items',
    ids: sharedIds,
    fallback: (id) => sharedLinksByItem.get(id) ?? shareLinkToItem({ item_id: id }),
    apiClient,
    cacheStore,
    isOffline,
    enabled: scope.kind === 'shared' && sharedQuery.isSuccess,
  });
  const tagsQuery = useDriveTagsQuery(apiClient);
  const offlineMarks = useAvailableOfflineMarks(offlineController);
  const offlineItemsQuery = useAvailableOfflineItemsQuery({
    marks: offlineMarks.marks,
    apiClient,
    cacheStore,
    isOffline,
    enabled: scope.kind === 'offline' && offlineController !== null,
  });

  const breadcrumbs = (scope.kind === 'folder' && listingQuery.data?.pages[0]?.breadcrumbs) || EMPTY_CRUMBS;

  const { items, activeQuery } = useMemo(() => {
    switch (scope.kind) {
      case 'folder':
      case 'recent':
      case 'starred':
        return { items: flattenDrivePages(listingQuery.data) as readonly DriveItem[], activeQuery: listingQuery };
      case 'tag':
        return {
          items: sortDriveItems(flattenDrivePages(taggedQuery.data), sort, order) as readonly DriveItem[],
          activeQuery: taggedQuery,
        };
      case 'shared': {
        const rows = sharedItemsQuery.data ?? [...sharedLinksByItem.values()];
        return { items: sortDriveItems(rows, sort, order) as readonly DriveItem[], activeQuery: sharedQuery };
      }
      case 'offline':
        return { items: sortDriveItems(offlineItemsQuery.data ?? [], sort, order) as readonly DriveItem[], activeQuery: offlineItemsQuery };
      case 'trash':
        return { items: EMPTY_ITEMS, activeQuery: null };
    }
  }, [listingQuery, offlineItemsQuery, order, scope.kind, sharedItemsQuery.data, sharedLinksByItem, sharedQuery, sort, taggedQuery]);

  const itemsById = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
  const selectedItems = useMemo(() => items.filter((item) => selectedIds.has(item.id)), [items, selectedIds]);

  const currentLayout: DriveLayout =
    layoutOverrides[scopeKey] ??
    resolveDriveLayout({
      scope,
      folderLayout: scope.kind === 'folder' ? listingQuery.data?.pages[0]?.folder_layout : undefined,
      rootLayout: prefs?.drive_root_layout,
      fallback: prefs?.drive_layout,
      breadcrumbs,
    });

  const title = driveScopeTitle(scope, breadcrumbs);
  const sectionTitle = scope.kind === 'folder' ? 'All files' : title;

  // Details: explicit target, else the one selected item, else the open folder (wide tablets).
  const currentFolderId = scope.kind === 'folder' ? scope.folderId : null;
  const detailsTargetId =
    detailsId ?? (selectedIds.size === 1 ? [...selectedIds][0]! : isWide ? currentFolderId : null);
  const detailsFromList = detailsTargetId ? itemsById.get(detailsTargetId) : undefined;
  const detailsQuery = useQuery<DriveItem>({
    queryKey: driveQueryKeys.item(detailsTargetId ?? ''),
    enabled: Boolean(detailsTargetId) && apiClient !== null && !isOffline && (isWide ? detailsPanelOpen : detailsSheetOpen),
    placeholderData: detailsFromList,
    staleTime: 10_000,
    queryFn: ({ signal }) => fetchDriveItem(apiClient!, detailsTargetId!, { showHidden: true, signal }),
  });
  const detailsItem = detailsQuery.data ?? detailsFromList ?? null;

  // --- Helpers --------------------------------------------------------------
  const showError = useCallback((error: unknown, fallback: string) => {
    setToast({ message: driveErrorMessage(error, fallback), tone: 'error' });
  }, []);

  const refreshDrive = useCallback(async () => {
    await Promise.all([
      invalidateDriveQueries(queryClient),
      queryClient.invalidateQueries({ queryKey: shareLinksQueryKeys.all }),
    ]);
  }, [queryClient]);

  const clearSelection = useCallback(() => {
    setSelectionMode(false);
    setSelectedIds(new Set());
  }, []);

  const selectScope = useCallback(
    (next: DriveScope) => {
      setScope(next);
      clearSelection();
      setHighlightId(null);
      setScrollToId(null);
      setDetailsId(null);
      if (drawerMode === 'overlay') {
        setDrawerOpen(false);
      }
    },
    [clearSelection, drawerMode, setDrawerOpen],
  );

  const requireOnline = useCallback((): OutpostApiClient | null => {
    if (!apiClient || isOffline) {
      setToast({ message: `${NEEDS_CONNECTION}. Try again when you’re back online.`, tone: 'error' });
      return null;
    }
    return apiClient;
  }, [apiClient, isOffline]);

  // --- Opening items --------------------------------------------------------
  const openItem = useCallback(
    (item: DriveItem) => {
      if (selectionMode) {
        setSelectedIds((prev) => {
          const next = new Set(prev);
          if (next.has(item.id)) {
            next.delete(item.id);
          } else {
            next.add(item.id);
          }
          if (next.size === 0) {
            setSelectionMode(false);
          }
          return next;
        });
        return;
      }
      if (item.kind === 'folder') {
        selectScope({ kind: 'folder', folderId: item.id });
        return;
      }
      setHighlightId(item.id);
      if (isWide) {
        setDetailsId(item.id);
      }
      setPreview({ item, siblings: items.filter((entry) => entry.kind === 'file') });
      if (cacheStore) {
        void recordRecentOpenedItem(cacheStore, {
          pillar: 'drive',
          itemId: item.id,
          title: item.name,
          subtitle: item.path,
        }).catch(() => undefined);
      }
    },
    [cacheStore, isWide, items, selectScope, selectionMode],
  );

  const startSelection = useCallback((item: DriveItem) => {
    setSelectionMode(true);
    setSelectedIds(new Set([item.id]));
  }, []);

  const openDetails = useCallback(
    (item: DriveItem) => {
      setDetailsId(item.id);
      if (isWide) {
        setDetailsPanelOpen(true);
      } else {
        setDetailsSheetOpen(true);
      }
    },
    [isWide],
  );

  // Listen to "Open in Drive" / "Open Drive Trash" promotions from OverlayDetailHost.
  useOpenInAppTarget('drive', (promoted) => {
    if (promoted.view === 'trash') {
      selectScope({ kind: 'trash' });
      return;
    }
    if (promoted.isFolder) {
      selectScope({ kind: 'folder', folderId: promoted.id });
      return;
    }
    selectScope({ kind: 'folder', folderId: promoted.parentId ?? null });
    setHighlightId(promoted.id);
    setScrollToId(promoted.id);
    const cached =
      queryClient.getQueryData<DriveItem>(driveQueryKeys.item(promoted.id)) ??
      items.find((entry) => entry.id === promoted.id);
    if (cached && cached.kind === 'file') {
      setPreview({ item: cached, siblings: [cached] });
      return;
    }
    if (!isOffline && apiClient) {
      void fetchDriveItem(apiClient, promoted.id, { showHidden: Boolean(promoted.hidden) })
        .then((loaded) => {
          queryClient.setQueryData(driveQueryKeys.item(loaded.id), loaded);
          if (loaded.kind === 'folder') {
            selectScope({ kind: 'folder', folderId: loaded.id });
          } else {
            setPreview({ item: loaded, siblings: [loaded] });
          }
        })
        .catch(() => undefined);
    }
  });

  // --- Writes ---------------------------------------------------------------
  const toggleAvailableOffline = useCallback(
    async (item: DriveItem) => {
      try {
        const next = await offlineMarks.toggle(item);
        if (next === true) {
          setToast({ message: `“${item.name}” will be available offline.`, tone: 'default' });
        } else if (next === false) {
          setToast({ message: `“${item.name}” is no longer available offline.`, tone: 'default' });
        }
      } catch (error) {
        showError(error, 'Could not change Available Offline.');
      }
    },
    [offlineMarks, showError],
  );

  const restoreItems = useCallback(
    async (restored: readonly DriveItem[]) => {
      const client = requireOnline();
      if (!client) {
        return;
      }
      setToast(null);
      try {
        for (const item of restored) {
          const result = await restoreDriveTrashItem(client, item.id);
          if (result.kind === 'job') {
            jobs.track(result.jobId);
          }
        }
      } catch (error) {
        showError(error, 'Could not undo.');
      } finally {
        await refreshDrive();
      }
    },
    [jobs, refreshDrive, requireOnline, showError],
  );

  const moveToTrash = useCallback(
    async (targets: readonly DriveItem[]) => {
      const client = requireOnline();
      if (!client || targets.length === 0) {
        return;
      }
      const ids = targets.map((item) => item.id);
      const cachedCounts = ids.map((id) => getCachedActiveShareCount(queryClient, id));
      const cachedActiveShareCount = cachedCounts.some((count) => count !== null)
        ? cachedCounts.reduce<number>((sum, count) => sum + (count ?? 0), 0)
        : null;
      try {
        const check = await checkTrashImpact({ apiClient: client, itemIds: ids, cachedActiveShareCount });
        if (check.kind === 'gone') {
          setToast({ message: check.message, tone: 'error' });
          await refreshDrive();
          return;
        }
        const warning = formatTrashImpactWarning(check, selectionLabel(targets));
        if (warning && !(await confirmTrashImpact(warning))) {
          return;
        }
        setBusy(true);
        const result = await trashDriveItems(client, ids);
        clearSelection();
        // Details and the highlight never point at an item that just left the folder.
        setDetailsId((prev) => (prev && ids.includes(prev) ? null : prev));
        setHighlightId((prev) => (prev && ids.includes(prev) ? null : prev));
        if (result.kind === 'job') {
          jobs.track(result.jobId);
        } else {
          setToast({
            message: `${targets.length === 1 ? `“${targets[0]!.name}”` : pluralize(targets.length, 'item', 'items')} moved to Trash`,
            tone: 'default',
            undo: () => void restoreItems(targets),
          });
        }
      } catch (error) {
        showError(error, 'Could not move to Trash.');
      } finally {
        setBusy(false);
        await refreshDrive();
      }
    },
    [clearSelection, confirmTrashImpact, jobs, queryClient, refreshDrive, requireOnline, restoreItems, showError],
  );

  const toggleStar = useCallback(
    async (targets: readonly DriveItem[], starred: boolean) => {
      const client = requireOnline();
      if (!client || targets.length === 0) {
        return;
      }
      try {
        await setDriveStars(client, targets.map((item) => item.id), starred, showHidden);
        clearSelection();
      } catch (error) {
        showError(error, starred ? 'Could not star.' : 'Could not unstar.');
      } finally {
        await refreshDrive();
      }
    },
    [clearSelection, refreshDrive, requireOnline, showError, showHidden],
  );

  const submitName = useCallback(
    async (name: string) => {
      const client = requireOnline();
      if (!client || !namePrompt) {
        return;
      }
      setBusy(true);
      setNameError(null);
      try {
        if (namePrompt.kind === 'rename') {
          const result = await renameDriveItem(client, namePrompt.item.id, name);
          if (result.kind === 'job') {
            jobs.track(result.jobId);
          }
        } else {
          await createDriveFolder(client, name, isFolderScope(scope) ? scope.folderId : null);
        }
        setNamePrompt(null);
        await refreshDrive();
      } catch (error) {
        setNameError(driveErrorMessage(error, 'Could not save the name.'));
      } finally {
        setBusy(false);
      }
    },
    [jobs, namePrompt, refreshDrive, requireOnline, scope],
  );

  const submitTransfer = useCallback(
    async (destinationId: string | null) => {
      const client = requireOnline();
      if (!client || !transfer) {
        return;
      }
      setBusy(true);
      setTransferError(null);
      try {
        const result = await transferDriveItems(
          client,
          transfer.operation,
          transfer.items.map((item) => item.id),
          destinationId,
        );
        if (result.kind === 'job') {
          jobs.track(result.jobId);
        } else {
          setToast({
            message: `${transfer.operation === 'move' ? 'Moved' : 'Copied'} ${selectionLabel(transfer.items)}`,
            tone: 'default',
          });
        }
        setTransfer(null);
        clearSelection();
        await refreshDrive();
      } catch (error) {
        setTransferError(driveErrorMessage(error, 'Could not finish. Try again.'));
      } finally {
        setBusy(false);
      }
    },
    [clearSelection, jobs, refreshDrive, requireOnline, transfer],
  );

  const openTagPicker = useCallback((targets: readonly DriveItem[]) => {
    if (targets.length === 0) {
      return;
    }
    const tagSets = targets.map((item) => new Set(item.explicit_tags ?? item.tags ?? []));
    const common = [...tagSets[0]!].filter((tag) => tagSets.every((set) => set.has(tag)));
    setTagDraft(common);
    setTagTargets(targets);
  }, []);

  const toggleTag = useCallback(
    async (tag: string, nextSelected: boolean) => {
      const client = requireOnline();
      if (!client || !tagTargets) {
        return;
      }
      try {
        await bulkUpdateDriveItemTags(
          client,
          tagTargets.map((item) => item.id),
          nextSelected ? { add: [tag] } : { remove: [tag] },
          showHidden,
        );
        // A new tag belongs in every tag suggestion list, not just Drive's.
        void queryClient.invalidateQueries({ queryKey: tagsQueryKeys.all });
      } catch (error) {
        // Undo the checkmark and close the picker so the error toast is visible.
        setTagDraft((prev) => (nextSelected ? prev.filter((entry) => entry !== tag) : [...prev, tag]));
        setTagTargets(null);
        showError(error, 'Could not update tags.');
        await refreshDrive();
      }
    },
    [queryClient, refreshDrive, requireOnline, showError, showHidden, tagTargets],
  );

  const selectSort = useCallback(
    (next: DriveSort) => {
      setSortByScope((prev) => {
        const current = prev[scopeKey] ?? defaultDriveSort(scope);
        const nextOrder = current.sort === next ? current.order : defaultOrderForSort(next);
        return { ...prev, [scopeKey]: { sort: next, order: nextOrder } };
      });
    },
    [scope, scopeKey],
  );

  const selectOrder = useCallback(
    (next: DriveOrder) => {
      setSortByScope((prev) => ({ ...prev, [scopeKey]: { sort: (prev[scopeKey] ?? defaultDriveSort(scope)).sort, order: next } }));
    },
    [scope, scopeKey],
  );

  const selectLayout = useCallback(
    async (next: DriveLayout) => {
      if (!isFolderScope(scope)) {
        // Recent, Starred, tags etc. remember the layout for this session only.
        setLayoutOverrides((prev) => ({ ...prev, [scopeKey]: next }));
        return;
      }
      // Folders sync their layout, so an offline change is refused rather than shown unsaved.
      const client = requireOnline();
      if (!client) {
        return;
      }
      const previous = layoutOverrides[scopeKey];
      setLayoutOverrides((prev) => ({ ...prev, [scopeKey]: next }));
      try {
        if (scope.folderId) {
          await setDriveFolderLayout(client, scope.folderId, next, showHidden);
          await queryClient.invalidateQueries({ queryKey: ['drive', 'listing', 'folder', scope.folderId] });
        } else {
          await patchDrivePreferences(client, queryClient, { drive_root_layout: next });
        }
        // Saved: the synced layout takes over again, so later changes from other devices show.
        setLayoutOverrides((prev) => {
          if (prev[scopeKey] !== next) {
            return prev;
          }
          const copy = { ...prev };
          delete copy[scopeKey];
          return copy;
        });
      } catch (error) {
        setLayoutOverrides((prev) => {
          const copy = { ...prev };
          if (previous) {
            copy[scopeKey] = previous;
          } else {
            delete copy[scopeKey];
          }
          return copy;
        });
        showError(error, 'Could not save this folder’s layout.');
      }
    },
    [layoutOverrides, queryClient, requireOnline, scope, scopeKey, showError, showHidden],
  );

  const toggleHidden = useCallback(
    async (next: boolean) => {
      const client = requireOnline();
      if (!client) {
        return;
      }
      try {
        await patchDrivePreferences(client, queryClient, { show_hidden_files: next });
      } catch (error) {
        showError(error, 'Could not change hidden files.');
      }
    },
    [queryClient, requireOnline, showError],
  );

  // --- Trash view actions ---------------------------------------------------
  const runTrashAction = useCallback(
    async (id: string | null, run: (client: OutpostApiClient) => Promise<{ kind: 'done' } | { kind: 'job'; jobId: string }>, doneMessage: string) => {
      const client = requireOnline();
      if (!client) {
        return;
      }
      setTrashBusyId(id ?? 'all');
      try {
        const result = await run(client);
        if (result.kind === 'job') {
          jobs.track(result.jobId);
        } else {
          setToast({ message: doneMessage, tone: 'default' });
        }
      } catch (error) {
        showError(error, 'Could not finish. Try again.');
      } finally {
        setTrashBusyId(null);
        await refreshDrive();
      }
    },
    [jobs, refreshDrive, requireOnline, showError],
  );

  const restoreTrashItem = useCallback(
    (item: DriveTrashItem) =>
      void runTrashAction(
        item.id,
        async (client) => {
          const result = await restoreDriveTrashItem(client, item.id);
          return result.kind === 'job' ? result : { kind: 'done' as const };
        },
        `Restored to ${item.original_path}`,
      ),
    [runTrashAction],
  );

  const deleteTrashItem = useCallback(
    async (item: DriveTrashItem) => {
      const name = item.original_path.split('/').filter(Boolean).at(-1) ?? item.original_path;
      const ok = await confirmDestructive({
        title: `Delete “${name}” forever?`,
        message: 'This can’t be undone.',
        confirmLabel: 'Delete forever',
      });
      if (ok) {
        await runTrashAction(item.id, (client) => deleteDriveTrashItem(client, item.id), `Deleted “${name}” forever`);
      }
    },
    [confirmDestructive, runTrashAction],
  );

  const emptyTrash = useCallback(async () => {
    const ok = await confirmDestructive({
      title: 'Empty Trash?',
      message: 'Everything in Trash is deleted forever. This can’t be undone.',
      confirmLabel: 'Empty Trash',
    });
    if (ok) {
      await runTrashAction(null, (client) => emptyDriveTrash(client), 'Trash emptied');
    }
  }, [confirmDestructive, runTrashAction]);

  // --- Shell header ---------------------------------------------------------
  const handleToggleDrawer = useCallback(() => setDrawerOpen(!drawerOpen), [drawerOpen, setDrawerOpen]);
  const newButton = useMemo(
    () => (
      <ShellHeaderNewButton testID="drive-new-button" accessibilityLabel="New in Drive" onPress={() => setNewMenuOpen(true)} />
    ),
    [],
  );
  const headerSlot = useMemo<ShellHeaderSlotConfig>(
    () => ({
      title: (
        <AppDrawerTitleTrigger
          testID="drive-drawer-toggle"
          title={sectionTitle}
          open={drawerOpen}
          onPress={handleToggleDrawer}
          accessibilityLabel={`Drive: ${sectionTitle}`}
        />
      ),
      rightActions: newButton,
      hasAttachedStrip: false,
    }),
    [drawerOpen, handleToggleDrawer, newButton, sectionTitle],
  );
  const inShellHeader = useShellHeaderSlot('drive', headerSlot);
  // Universal Create (long-press `+ New` in any App) → Upload to Drive opens the upload menu.
  const openNewMenu = useCallback(() => setNewMenuOpen(true), []);
  useAppCreateRequest('drive', openNewMenu);

  const isRouteActive = useIsShellRouteActive('drive');
  const [prevRouteActive, setPrevRouteActive] = useState(isRouteActive);
  if (prevRouteActive !== isRouteActive) {
    setPrevRouteActive(isRouteActive);
    if (!isRouteActive && drawerMode === 'overlay') {
      setDrawerOpen(false);
    }
  }
  useShellRouteReselect(
    'drive',
    useCallback(() => selectScope(ALL_FILES_SCOPE), [selectScope]),
  );

  // --- Menus ----------------------------------------------------------------
  const offlineHint = isOffline ? NEEDS_CONNECTION : null;
  const itemMenuActions = useMemo<DriveSheetAction[]>(() => {
    if (!menuItem) {
      return [];
    }
    const item = menuItem;
    const close = () => setMenuItem(null);
    const marked = offlineMarks.markedIds.has(item.id);
    const actions: DriveSheetAction[] = [
      { key: 'details', label: 'Details', icon: (c) => <Info size={18} color={c} />, onPress: () => { close(); openDetails(item); } },
    ];
    if (sharingAvailable) {
      actions.push({
        key: 'share',
        label: 'Share',
        icon: (c) => <Link2 size={18} color={c} />,
        disabled: isOffline,
        hint: offlineHint,
        onPress: () => { close(); setShareTarget({ id: item.id, name: item.name }); },
      });
    }
    if (canAddToTasks(item)) {
      actions.push({
        key: 'add-to-tasks',
        label: 'Add to Tasks',
        icon: (c) => <ListPlus size={18} color={c} />,
        onPress: () => { close(); setAddToTasksTarget({ kind: 'file', id: item.id, title: item.name }); },
      });
    }
    actions.push(
      {
        key: 'offline',
        label: marked ? 'Remove from Offline' : 'Make available offline',
        icon: (c) => <ArrowDownToLine size={18} color={c} />,
        onPress: () => { close(); void toggleAvailableOffline(item); },
      },
      {
        key: 'rename',
        label: 'Rename',
        icon: (c) => <Pencil size={18} color={c} />,
        disabled: isOffline,
        hint: offlineHint,
        onPress: () => { close(); setNameError(null); setNamePrompt({ kind: 'rename', item }); },
      },
      {
        key: 'move',
        label: 'Move',
        icon: (c) => <FolderInput size={18} color={c} />,
        disabled: isOffline,
        hint: offlineHint,
        onPress: () => { close(); setTransferError(null); setTransfer({ operation: 'move', items: [item] }); },
      },
      {
        key: 'copy',
        label: 'Copy',
        icon: (c) => <Copy size={18} color={c} />,
        disabled: isOffline,
        hint: offlineHint,
        onPress: () => { close(); setTransferError(null); setTransfer({ operation: 'copy', items: [item] }); },
      },
      {
        key: 'star',
        label: item.starred ? 'Unstar' : 'Star',
        icon: (c) => (item.starred ? <StarOff size={18} color={c} /> : <Star size={18} color={c} />),
        disabled: isOffline,
        hint: offlineHint,
        onPress: () => { close(); void toggleStar([item], !item.starred); },
      },
      {
        key: 'tag',
        label: 'Tag',
        icon: (c) => <Tag size={18} color={c} />,
        disabled: isOffline,
        hint: offlineHint,
        onPress: () => { close(); openTagPicker([item]); },
      },
      {
        key: 'trash',
        label: 'Move to Trash',
        destructive: true,
        icon: (c) => <Trash2 size={18} color={c} />,
        disabled: isOffline,
        hint: offlineHint,
        onPress: () => { close(); void moveToTrash([item]); },
      },
    );
    return actions;
  }, [isOffline, menuItem, moveToTrash, offlineHint, offlineMarks.markedIds, openDetails, openTagPicker, sharingAvailable, toggleAvailableOffline, toggleStar]);

  const bulkPlan = planDriveBulkActions(selectedItems, { isOffline });
  const bulkMenuActions = useMemo<DriveSheetAction[]>(() => {
    const close = () => setBulkMenuOpen(false);
    const single = selectedItems.length === 1 ? selectedItems[0]! : null;
    const actions: DriveSheetAction[] = [
      {
        key: 'copy',
        label: 'Copy',
        icon: (c) => <Copy size={18} color={c} />,
        disabled: !bulkPlan.canCopy,
        hint: bulkPlan.disabledReason,
        onPress: () => { close(); setTransferError(null); setTransfer({ operation: 'copy', items: selectedItems }); },
      },
      {
        key: 'tag',
        label: 'Tag',
        icon: (c) => <Tag size={18} color={c} />,
        disabled: !bulkPlan.canTag,
        hint: bulkPlan.disabledReason,
        onPress: () => { close(); openTagPicker(selectedItems); },
      },
      {
        key: 'offline',
        label: 'Make available offline',
        icon: (c) => <ArrowDownToLine size={18} color={c} />,
        disabled: selectedItems.length === 0,
        onPress: () => {
          close();
          void (async () => {
            for (const item of selectedItems) {
              if (!offlineMarks.markedIds.has(item.id)) {
                await toggleAvailableOffline(item);
              }
            }
            clearSelection();
          })();
        },
      },
    ];
    if (single) {
      if (sharingAvailable) {
        actions.push({
          key: 'share',
          label: 'Share',
          icon: (c) => <Link2 size={18} color={c} />,
          disabled: isOffline,
          hint: offlineHint,
          onPress: () => { close(); setShareTarget({ id: single.id, name: single.name }); },
        });
      }
      actions.push(
        { key: 'details', label: 'Details', icon: (c) => <Info size={18} color={c} />, onPress: () => { close(); openDetails(single); } },
      );
      if (canAddToTasks(single)) {
        actions.push({
          key: 'add-to-tasks',
          label: 'Add to Tasks',
          icon: (c) => <ListPlus size={18} color={c} />,
          onPress: () => { close(); setAddToTasksTarget({ kind: 'file', id: single.id, title: single.name }); },
        });
      }
    }
    return actions;
  }, [bulkPlan, clearSelection, isOffline, offlineHint, offlineMarks.markedIds, openDetails, openTagPicker, selectedItems, sharingAvailable, toggleAvailableOffline]);

  const newMenuActions = useMemo<DriveSheetAction[]>(() => {
    const context = { folderId: isFolderScope(scope) ? scope.folderId : null, isOffline };
    const extra = (extensions.newMenuEntries?.(context) ?? []).map<DriveSheetAction>((entry) => ({
      key: entry.key,
      label: entry.label,
      icon: entry.icon,
      disabled: entry.disabled,
      hint: entry.hint,
      onPress: () => {
        setNewMenuOpen(false);
        entry.onPress(context);
      },
    }));
    return [
      ...extra,
      {
        key: 'new-folder',
        label: 'New folder',
        icon: (c) => <FolderPlus size={18} color={c} />,
        disabled: isOffline,
        hint: offlineHint,
        onPress: () => { setNewMenuOpen(false); setNameError(null); setNamePrompt({ kind: 'new-folder' }); },
      },
    ];
  }, [extensions, isOffline, offlineHint, scope]);

  // --- Rendering ------------------------------------------------------------
  const activeError = activeQuery?.error && items.length === 0 ? driveErrorMessage(activeQuery.error) : null;
  const isLoadingItems =
    scope.kind === 'shared' && isOffline ? false : Boolean(activeQuery?.isLoading) && items.length === 0;
  const emptyMessage =
    scope.kind === 'offline'
      ? 'Nothing is available offline yet. Swipe right on a file or folder to keep it on this device.'
      : scope.kind === 'shared'
        ? isOffline
          ? `${NEEDS_CONNECTION} to see Share Links.`
          : 'Nothing is shared with a Share Link.'
        : scope.kind === 'starred'
          ? 'Nothing starred yet.'
          : scope.kind === 'recent'
            ? 'No recent files.'
            : scope.kind === 'tag'
              ? `Nothing tagged #${scope.tag}.`
              : 'This folder is empty.';

  const infiniteQuery =
    scope.kind === 'folder' || scope.kind === 'recent' || scope.kind === 'starred'
      ? listingQuery
      : scope.kind === 'tag'
        ? taggedQuery
        : scope.kind === 'shared'
          ? sharedQuery
          : null;

  const trashItems = flattenDrivePages(trashQuery.data);
  const trashContent =
    scope.kind === 'trash' ? (
      <DriveTrashView
        items={trashItems}
        retentionDays={trashQuery.data?.pages[0]?.retention_days ?? null}
        isLoading={trashQuery.isLoading && !isOffline}
        errorMessage={trashQuery.error ? driveErrorMessage(trashQuery.error) : null}
        isOffline={isOffline}
        busyId={trashBusyId}
        hasMore={Boolean(trashQuery.hasNextPage)}
        onLoadMore={() => void trashQuery.fetchNextPage()}
        onRestore={restoreTrashItem}
        onDeleteForever={(item) => void deleteTrashItem(item)}
        onEmptyTrash={() => void emptyTrash()}
        onRetry={() => void trashQuery.refetch()}
      />
    ) : undefined;

  const TransfersIndicator = extensions.TransfersIndicator;
  const banners = (
    <>
      {TransfersIndicator ? <TransfersIndicator folderId={currentFolderId} /> : null}
      <DriveJobsBanner
        jobs={jobs.jobs}
        retryingId={jobs.retryingId}
        retryError={jobs.retryError}
        isOffline={isOffline}
        onRetry={(id) => void jobs.retry(id)}
        onDismiss={jobs.dismiss}
      />
    </>
  );

  const browser = (
    <DriveBrowserPane
      scope={scope}
      title={title}
      breadcrumbs={breadcrumbs}
      isWide={isWide}
      layout={currentLayout}
      items={items}
      isLoading={isLoadingItems}
      errorMessage={activeError}
      emptyMessage={emptyMessage}
      hasMore={Boolean(infiniteQuery && 'hasNextPage' in infiniteQuery && infiniteQuery.hasNextPage)}
      refreshing={false}
      markedIds={offlineMarks.markedIds}
      selectionMode={selectionMode}
      selectedIds={selectedIds}
      highlightedId={highlightId ?? (isWide ? detailsId : null)}
      scrollToItemId={scrollToId}
      detailsOpen={detailsPanelOpen}
      trashDisabled={isOffline || busy}
      canSwipeTrash={scope.kind !== 'trash'}
      banners={banners}
      content={trashContent}
      footer={
        selectionMode ? (
          <DriveBulkBar
            plan={bulkPlan}
            totalCount={items.length}
            onClear={clearSelection}
            onSelectAll={() => setSelectedIds(new Set(items.map((item) => item.id)))}
            onMove={() => { setTransferError(null); setTransfer({ operation: 'move', items: selectedItems }); }}
            onToggleStar={() => void toggleStar(selectedItems, bulkPlan.starTarget)}
            onTrash={() => void moveToTrash(selectedItems)}
            onMore={() => setBulkMenuOpen(true)}
          />
        ) : null
      }
      onLoadMore={() => {
        if (infiniteQuery && 'fetchNextPage' in infiniteQuery && infiniteQuery.hasNextPage && !infiniteQuery.isFetchingNextPage) {
          void infiniteQuery.fetchNextPage();
        }
      }}
      onRefresh={() => void refreshDrive()}
      onRetry={() => void activeQuery?.refetch()}
      onOpenItem={openItem}
      onLongPressItem={startSelection}
      onOpenItemMenu={setMenuItem}
      onToggleAvailableOffline={(item) => void toggleAvailableOffline(item)}
      onTrashItem={(item) => void moveToTrash([item])}
      onSelectCrumb={(folderId) => selectScope({ kind: 'folder', folderId })}
      onOpenPathSheet={() => setPathSheetOpen(true)}
      onOpenFolderMenu={() => setFolderMenuOpen(true)}
      onToggleDetails={() => setDetailsPanelOpen((prev) => !prev)}
      onScrolledToItem={() => setScrollToId(null)}
    />
  );

  const detailsCommon = {
    apiClient,
    isOffline,
    isAvailableOffline: detailsItem ? offlineMarks.markedIds.has(detailsItem.id) : false,
    onEditTags: (item: DriveItem) => {
      setDetailsSheetOpen(false); // iOS presents one native modal at a time.
      openTagPicker([item]);
    },
    onShare: (item: DriveItem) => {
      setDetailsSheetOpen(false);
      setShareTarget({ id: item.id, name: item.name });
    },
    onAddToTasks: (item: DriveItem) => {
      setDetailsSheetOpen(false);
      setAddToTasksTarget({ kind: 'file', id: item.id, title: item.name });
    },
    onToggleAvailableOffline: (item: DriveItem) => void toggleAvailableOffline(item),
    onTagPress: (tag: string) => {
      setDetailsSheetOpen(false);
      selectScope({ kind: 'tag', tag });
    },
  };

  const workArea = isWide ? (
    <DriveWideFrame
      browser={browser}
      details={
        detailsPanelOpen ? (
          <DriveDetailsPanel {...detailsCommon} item={detailsItem} onClose={() => setDetailsPanelOpen(false)} />
        ) : null
      }
    />
  ) : (
    <WorkSurface testID="drive-work-surface">{browser}</WorkSurface>
  );

  return (
    <View testID="drive-screen" style={styles.root}>
      {!inShellHeader ? (
        <View
          testID="drive-standalone-header"
          style={[styles.standaloneHeader, { backgroundColor: colors.bgChrome, borderBottomColor: colors.borderHairline, paddingHorizontal: spacing.sm }]}
        >
          <View style={styles.flex}>
            <AppDrawerTitleTrigger
              testID="drive-drawer-toggle"
              title={sectionTitle}
              open={drawerOpen}
              onPress={handleToggleDrawer}
              accessibilityLabel={`Drive: ${sectionTitle}`}
            />
          </View>
          {newButton}
        </View>
      ) : null}

      <AppDrawer
        testID="drive-app-drawer"
        title="Drive"
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        drawerContent={
          <DriveDrawerContent
            scope={scope}
            apiClient={apiClient}
            showHidden={showHidden}
            tags={tagsQuery.data ?? []}
            offlineCount={offlineMarks.marks.length}
            onSelectScope={selectScope}
          />
        }
      >
        {workArea}
      </AppDrawer>

      {toast ? (
        <View
          testID="drive-toast"
          style={[
            styles.toast,
            {
              bottom: selectionMode ? 72 : 16,
              backgroundColor: colors.bgElevated,
              borderColor: toast.tone === 'error' ? colors.statusErr : colors.borderStrong,
              borderRadius: radii.md,
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.sm,
            },
          ]}
        >
          <Text testID="drive-toast-message" style={[typography.secondary, styles.flex, { color: colors.textPrimary }]}>
            {toast.message}
          </Text>
          {toast.undo ? (
            <Pressable
              testID="drive-toast-undo"
              onPress={toast.undo}
              disabled={isOffline}
              accessibilityRole="button"
              accessibilityLabel="Undo"
              style={[styles.undo, { borderRadius: radii.sm, backgroundColor: colors.selectionBg, borderColor: colors.selectionBorder }]}
            >
              <RotateCcw size={13} color={colors.accentText} />
              <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>Undo</Text>
            </Pressable>
          ) : null}
          <Pressable testID="drive-toast-dismiss" onPress={() => setToast(null)} accessibilityRole="button" accessibilityLabel="Dismiss" hitSlop={8}>
            <X size={15} color={colors.textMuted} />
          </Pressable>
        </View>
      ) : null}

      <DriveActionSheet
        visible={menuItem !== null}
        title={menuItem?.name ?? ''}
        subtitle={menuItem?.path}
        actions={itemMenuActions}
        onDismiss={() => setMenuItem(null)}
        testID="drive-item-menu"
      />
      <DriveActionSheet
        visible={bulkMenuOpen}
        title={pluralize(selectedItems.length, 'item selected', 'items selected')}
        actions={bulkMenuActions}
        onDismiss={() => setBulkMenuOpen(false)}
        testID="drive-bulk-menu"
      />
      <DriveActionSheet
        visible={newMenuOpen}
        title="New"
        subtitle={isFolderScope(scope) ? `In ${title}` : 'In All files'}
        actions={newMenuActions}
        onDismiss={() => setNewMenuOpen(false)}
        testID="drive-new-menu"
      />
      <DriveFolderMenuSheet
        visible={folderMenuOpen}
        title={title}
        sort={sort}
        order={order}
        layout={currentLayout}
        layoutSavesPerFolder={isFolderScope(scope)}
        showHidden={showHidden}
        canToggleHidden={!isOffline && prefs !== null}
        onSelectSort={selectSort}
        onSelectOrder={selectOrder}
        onSelectLayout={(next) => void selectLayout(next)}
        onToggleHidden={(next) => void toggleHidden(next)}
        onDismiss={() => setFolderMenuOpen(false)}
      />
      <DrivePathSheet
        visible={pathSheetOpen}
        breadcrumbs={breadcrumbs}
        onSelect={(folderId) => {
          setPathSheetOpen(false);
          selectScope({ kind: 'folder', folderId });
        }}
        onDismiss={() => setPathSheetOpen(false)}
      />
      <DriveNameSheet
        visible={namePrompt !== null}
        title={namePrompt?.kind === 'rename' ? 'Rename' : 'New folder'}
        confirmLabel={namePrompt?.kind === 'rename' ? 'Rename' : 'Create'}
        initialName={namePrompt?.kind === 'rename' ? namePrompt.item.name : ''}
        selectBaseName={namePrompt?.kind === 'rename' && namePrompt.item.kind === 'file'}
        busy={busy}
        errorMessage={nameError}
        onSubmit={(name) => void submitName(name)}
        onDismiss={() => setNamePrompt(null)}
        testID="drive-name-sheet"
      />
      <DriveFolderPickerSheet
        visible={transfer !== null}
        title={transfer ? `${transfer.operation === 'move' ? 'Move' : 'Copy'} ${selectionLabel(transfer.items)}` : ''}
        confirmLabel={transfer?.operation === 'copy' ? 'Copy' : 'Move'}
        apiClient={apiClient}
        showHidden={showHidden}
        excludeIds={transfer?.operation === 'move' ? transfer.items.map((item) => item.id) : []}
        busy={busy}
        errorMessage={transferError}
        onConfirm={(destinationId) => void submitTransfer(destinationId)}
        onDismiss={() => setTransfer(null)}
      />
      <TagPicker
        visible={tagTargets !== null}
        selectedTags={tagDraft}
        title={tagTargets && tagTargets.length > 1 ? `Tags for ${tagTargets.length} items` : 'Tags'}
        apiClient={apiClient}
        isOffline={isOffline}
        maxTags={50}
        onChange={(next) => setTagDraft(next)}
        onToggleTag={(tag, nextSelected) => void toggleTag(tag, nextSelected)}
        onClose={() => {
          setTagTargets(null);
          void refreshDrive();
        }}
        testID="drive-tag-picker"
      />
      <ShareLinkSheet
        visible={shareTarget !== null}
        target={shareTarget}
        apiClient={apiClient}
        actions={shareLinkActions}
        onDismiss={() => setShareTarget(null)}
        testID="drive-share-sheet"
      />
      <AddToTasksSheet
        visible={addToTasksTarget !== null}
        target={addToTasksTarget}
        apiClient={apiClient}
        cacheStore={cacheStore}
        isOffline={isOffline}
        onNotice={(notice) => setToast({ message: notice.message, tone: notice.tone === 'error' ? 'error' : 'default', undo: notice.undo })}
        onClose={() => setAddToTasksTarget(null)}
        testID="drive-add-to-tasks"
      />
      {!isWide ? (
        <DriveDetailsSheet
          {...detailsCommon}
          visible={detailsSheetOpen}
          item={detailsItem}
          onDismiss={() => {
            setDetailsSheetOpen(false);
            setDetailsId(null);
          }}
        />
      ) : null}
      <DrivePreviewHost
        request={preview}
        apiClient={apiClient}
        isOffline={isOffline}
        isAvailableOffline={preview ? offlineMarks.markedIds.has(preview.item.id) : false}
        onClose={() => setPreview(null)}
        onOpenDetails={(item) => {
          setPreview(null);
          openDetails(item);
        }}
        onNavigate={(item) => setPreview((prev) => (prev ? { ...prev, item } : prev))}
      />
      {transferManager ? (
        <DriveTransfersHost
          manager={transferManager}
          showHidden={showHidden}
          pickers={uploadPickers}
          onError={showError}
        />
      ) : null}
    </View>
  );
}

/**
 * Wide tablets: full-width browser plus a right-hand Details panel, framed for each Surface
 * style (Inset & Cards: two sheets; Inset & Flat: one sheet split by a hairline; Flat
 * Architectural: full-bleed panes split by a hairline).
 */
function DriveWideFrame({ browser, details }: { readonly browser: React.ReactNode; readonly details: React.ReactNode | null }) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, shadows, spacing, surfaceMetrics } = theme;

  if (effectiveSurface === 'inset') {
    const sheetShadow = shadowTokenToStyle(shadows.shadowSheet);
    const sheet = (testID: string, child: React.ReactNode, style: object) => (
      <View testID={testID} style={[styles.pane, style, { backgroundColor: colors.bgCanvas, borderRadius: surfaceMetrics.workSurfaceRadius }, sheetShadow]}>
        <View style={[styles.pane, { borderRadius: surfaceMetrics.workSurfaceRadius, overflow: 'hidden' }]}>{child}</View>
      </View>
    );
    return (
      <View
        testID="drive-wide-frame"
        style={[styles.row, { backgroundColor: colors.bgChrome, padding: surfaceMetrics.workSurfaceMargin, gap: spacing.md }]}
      >
        {sheet('drive-wide-browser', browser, { flex: 1 })}
        {details ? sheet('drive-wide-details', details, { width: DETAILS_PANEL_WIDTH, flex: 0 }) : null}
      </View>
    );
  }

  return (
    <WorkSurface testID="drive-wide-frame" style={styles.splitRow}>
      <View testID="drive-wide-browser" style={[styles.pane, { flex: 1 }]}>
        {browser}
      </View>
      {details ? (
        <>
          <HairlineDivider orientation="vertical" testID="drive-wide-divider" />
          <View
            testID="drive-wide-details"
            style={[
              styles.pane,
              { width: DETAILS_PANEL_WIDTH, flex: 0 },
              effectiveSurface === 'flat' ? { backgroundColor: colors.bgSidebar } : null,
            ]}
          >
            {details}
          </View>
        </>
      ) : null}
    </WorkSurface>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  flex: {
    flex: 1,
    minWidth: 0,
  },
  standaloneHeader: {
    height: 48,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  row: {
    flex: 1,
    flexDirection: 'row',
    minHeight: 0,
    minWidth: 0,
  },
  splitRow: {
    flexDirection: 'row',
  },
  pane: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  toast: {
    position: 'absolute',
    left: 16,
    right: 16,
    zIndex: 55,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  undo: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
});
