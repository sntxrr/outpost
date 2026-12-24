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
  Share2,
  Star,
  StarOff,
  Tag,
  Trash2,
} from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Platform, StyleSheet, View } from 'react-native';

import type { CapabilitySource } from '@/auth/capabilities';
import { useOptionalCoreRuntime, useOptionalMobileRuntime, usePullToRefresh } from '@/core';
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
  DRIVE_PENDING_ACTIONS,
  canQueueOfflineDriveStructuralMutation,
  driveItemQueueKey,
  enqueueDriveFolderCreate,
  enqueueDriveItemMove,
  enqueueDriveItemRename,
  getDriveMutationPreconditionsNotice,
  isLocalDriveId,
  type PendingChangesEngine,
  type PendingChangesSnapshot,
} from '@/queue';
import {
  ShareLinkSheet,
  flattenShareLinkPages,
  isActiveShareLink,
  shareLinksQueryKeys,
  useShareLinksAvailable,
  useShareLinksQuery,
  type ShareLinkSheetActions,
  type ShareLinkTarget,
  type TrashImpactWarning,
} from '@/shares';
import {
  getCachedDriveItem,
  recordRecentOpenedItem,
  type CacheStore,
  type DurableDriveStagingStore,
  type DurableStore,
} from '@/storage';
import { ConfirmSheet, HairlineDivider, WorkSurface, showToast } from '@/surfaces';
import { setTabFocused } from '@/sync';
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
import { DriveShareProgressSheet, useDriveFileShare } from './drive-file-share';
import { useDriveJobTracker } from './drive-jobs';
import { executeDriveMoveToTrash, useLiveDriveConnection } from './drive-trash-actions';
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
  projectPendingDriveChanges,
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
  useDriveListingQuery,
  useDrivePreferencesQuery,
  useDriveTaggedQuery,
  useDriveTagsQuery,
  useDriveTrashQuery,
} from './drive-queries';
import {
  DrivePreviewHost,
  useHasActivePreviewModal,
  type DrivePreviewItemActions,
  type DrivePreviewRequest,
} from './preview-host';
import type { DriveTransferManager } from './drive-transfer-manager';
import { DriveTransfersHost, type DriveUploadPickers } from './drive-transfers-extension';

/**
 * Delay (ms) on iOS between dismissing `PreviewFrame`'s full-screen native `<Modal>`
 * and presenting a sibling native `<Modal>` sheet (`SwipeDismissSheet`), matching
 * `IOS_MODAL_DISMISS_HANDOFF_MS` in `MarkdownEditorSheet.tsx`.
 */
export const DRIVE_IOS_MODAL_DISMISS_HANDOFF_MS = 340;

const DETAILS_PANEL_WIDTH = 340;
const EMPTY_ITEMS: readonly DriveItem[] = [];
const EMPTY_CRUMBS: readonly DriveBreadcrumb[] = [];
const EMPTY_QUEUE_SNAPSHOT: PendingChangesSnapshot = {
  engineState: 'idle',
  items: [],
  counts: {
    total: 0,
    pending: 0,
    inFlight: 0,
    waitingRetry: 0,
    failed: 0,
    conflict: 0,
    waitingUser: 0,
    stuck: 0,
  },
  inFlightCount: 0,
  nextRetryAt: null,
  lastDrainAt: null,
  appTooOldDetails: null,
};
const NOOP_SUBSCRIBE = () => () => undefined;
const GET_EMPTY_QUEUE_SNAPSHOT = () => EMPTY_QUEUE_SNAPSHOT;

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
  /** Asks before revoking Share Links on Move to Trash (shared `ConfirmSheet` by default). */
  readonly confirmTrashImpact?: (warning: TrashImpactWarning) => Promise<boolean>;
  /** Asks before Delete forever / Empty Trash (shared `ConfirmSheet` by default). */
  readonly confirmDestructive?: (options: DriveConfirmOptions) => Promise<boolean>;
  /** Device actions for the Share Link sheet (tests). */
  readonly shareLinkActions?: ShareLinkSheetActions;
  /** Transfer manager override for tests (defaults to `MobileRuntime.driveTransferManager`). */
  readonly transferManager?: DriveTransferManager | null;
  /** Offline pending-changes queue override for tests (defaults to `MobileRuntime.queueEngine`). */
  readonly queueEngine?: PendingChangesEngine | null;
  /** Durable store override for offline folder/move/edit queueing (defaults to `MobileRuntime.storage.durable`). */
  readonly durableStore?: DurableStore | null;
  /** Durable Drive staging store override (defaults to `MobileRuntime.driveStagingStore`). */
  readonly driveStagingStore?: DurableDriveStagingStore | null;
  /** Server capability override for tests (defaults to `CoreRuntime.authSession.state.capabilities`). */
  readonly capabilities?: CapabilitySource;
  /** Upload picker overrides for tests (Take photo or video, Photo library, Browse files). */
  readonly uploadPickers?: DriveUploadPickers;
}

interface PendingDriveConfirm {
  readonly title: string;
  readonly message: string;
  readonly confirmLabel: string;
  readonly cancelLabel: string;
  readonly tone: 'default' | 'danger';
  readonly resolve: (accepted: boolean) => void;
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
  confirmTrashImpact,
  confirmDestructive,
  shareLinkActions,
  transferManager: transferManagerProp,
  queueEngine: queueEngineProp,
  durableStore: durableStoreProp,
  driveStagingStore: driveStagingStoreProp,
  capabilities: capabilitiesProp,
  uploadPickers,
}: DriveScreenProps = {}) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useQueryClient();
  const layout = useResponsiveLayout();
  const { theme } = useTheme();
  const { colors, spacing } = theme;
  const extensions = useDriveExtensions();

  const apiClient = apiClientProp !== undefined ? apiClientProp : (coreRuntime?.apiClient ?? null);
  const isOffline = isOfflineProp !== undefined ? isOfflineProp : coreRuntime?.reachability.status === 'offline';
  const cacheStore = cacheStoreProp !== undefined ? cacheStoreProp : (mobileRuntime?.storage?.cache ?? null);
  const durableStore =
    durableStoreProp !== undefined ? durableStoreProp : (mobileRuntime?.storage?.durable ?? null);
  const driveStagingStore =
    driveStagingStoreProp !== undefined
      ? driveStagingStoreProp
      : (mobileRuntime?.driveStagingStore ?? null);
  const effectiveCapabilities: CapabilitySource | undefined =
    capabilitiesProp !== undefined
      ? capabilitiesProp
      : coreRuntime?.authSession.state.status === 'signed_in'
        ? coreRuntime.authSession.state.capabilities
        : undefined;
  const hasMutationPreconditions =
    effectiveCapabilities === undefined
      ? true
      : canQueueOfflineDriveStructuralMutation(effectiveCapabilities);
  const preconditionsNotice = getDriveMutationPreconditionsNotice();
  const defaultOfflineController = useDefaultAvailableOfflineController(
    availableOfflineProp === undefined ? durableStore : null,
  );
  const offlineController = availableOfflineProp !== undefined ? availableOfflineProp : defaultOfflineController;
  const transferManager =
    transferManagerProp !== undefined ? transferManagerProp : (mobileRuntime?.driveTransferManager ?? null);
  const queueEngine =
    queueEngineProp !== undefined ? queueEngineProp : (mobileRuntime?.queueEngine ?? null);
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
  const [busy, setBusy] = useState(false);
  const [trashBusyId, setTrashBusyId] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingDriveConfirm | null>(null);
  const pendingConfirmRef = useRef<PendingDriveConfirm | null>(null);
  const hasActivePreviewModal = useHasActivePreviewModal();
  const renderConfirmInPreview = preview !== null && hasActivePreviewModal;
  const [rowResetVersions, setRowResetVersions] = useState<Readonly<Record<string, number>>>({});
  const [settlingOfflineTrashIds, setSettlingOfflineTrashIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const previewHandoffTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelPreviewHandoff = useCallback(() => {
    if (previewHandoffTimerRef.current !== null) {
      clearTimeout(previewHandoffTimerRef.current);
      previewHandoffTimerRef.current = null;
    }
  }, []);

  useEffect(() => cancelPreviewHandoff, [cancelPreviewHandoff]);

  const dismissPreviewAndRun = useCallback(
    (action: () => void) => {
      cancelPreviewHandoff();
      setPreview(null);
      if (Platform.OS === 'ios') {
        previewHandoffTimerRef.current = setTimeout(() => {
          previewHandoffTimerRef.current = null;
          action();
        }, DRIVE_IOS_MODAL_DISMISS_HANDOFF_MS);
        return;
      }
      action();
    },
    [cancelPreviewHandoff],
  );

  const getLiveConnection = useLiveDriveConnection(apiClient, isOffline);

  useEffect(() => {
    pendingConfirmRef.current = pendingConfirm;
  }, [pendingConfirm]);

  useEffect(() => {
    return () => {
      pendingConfirmRef.current?.resolve(false);
      pendingConfirmRef.current = null;
    };
  }, []);

  const requestConfirmSheet = useCallback(
    (options: {
      readonly title: string;
      readonly message: string;
      readonly confirmLabel: string;
      readonly cancelLabel?: string;
      readonly tone?: 'default' | 'danger';
    }): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        const next: PendingDriveConfirm = {
          title: options.title,
          message: options.message,
          confirmLabel: options.confirmLabel,
          cancelLabel: options.cancelLabel ?? 'Cancel',
          tone: options.tone ?? 'danger',
          resolve,
        };
        setPendingConfirm((prev) => {
          prev?.resolve(false);
          return next;
        });
      }),
    [],
  );

  const settlePendingConfirm = useCallback((accepted: boolean) => {
    setPendingConfirm((current) => {
      current?.resolve(accepted);
      return null;
    });
  }, []);

  const runConfirmTrashImpact = useCallback(
    (warning: TrashImpactWarning): Promise<boolean> =>
      confirmTrashImpact
        ? confirmTrashImpact(warning)
        : requestConfirmSheet({
            title: warning.title,
            message: warning.message,
            confirmLabel: warning.confirmLabel,
            cancelLabel: warning.cancelLabel,
            tone: 'danger',
          }),
    [confirmTrashImpact, requestConfirmSheet],
  );

  const runConfirmDestructive = useCallback(
    (options: DriveConfirmOptions): Promise<boolean> =>
      confirmDestructive
        ? confirmDestructive(options)
        : requestConfirmSheet({
            title: options.title,
            message: options.message,
            confirmLabel: options.confirmLabel,
            tone: 'danger',
          }),
    [confirmDestructive, requestConfirmSheet],
  );

  const bumpRowResetVersions = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) return;
    setRowResetVersions((prev) => {
      const next: Record<string, number> = { ...prev };
      for (const id of ids) {
        next[id] = (next[id] ?? 0) + 1;
      }
      return next;
    });
  }, []);

  const releaseSettlingIds = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) return;
    setSettlingOfflineTrashIds((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const id of ids) {
        if (next.delete(id)) changed = true;
      }
      return changed ? next : prev;
    });
  }, []);

  const subscribeQueue = useCallback(
    (listener: () => void) => (queueEngine ? queueEngine.subscribe(listener) : NOOP_SUBSCRIBE()),
    [queueEngine],
  );
  const getQueueSnapshot = useCallback(
    () => (queueEngine ? queueEngine.getSnapshot() : GET_EMPTY_QUEUE_SNAPSHOT()),
    [queueEngine],
  );
  const queueSnapshot = useSyncExternalStore(
    subscribeQueue,
    getQueueSnapshot,
    GET_EMPTY_QUEUE_SNAPSHOT,
  );
  const pendingOfflineTrashIds = useMemo(() => {
    const hidden = new Set<string>();
    for (const row of queueSnapshot.items) {
      if (row.action === DRIVE_PENDING_ACTIONS.ITEM_TRASH && row.status !== 'failed') {
        hidden.add(row.entityId);
      }
    }
    return hidden;
  }, [queueSnapshot.items]);

  const prevPendingTrashIdsRef = useRef<ReadonlySet<string>>(pendingOfflineTrashIds);
  const prevLastDrainAtRef = useRef<string | null>(queueSnapshot.lastDrainAt);

  const fileShare = useDriveFileShare({ apiClient, isOffline });
  const jobs = useDriveJobTracker({ apiClient, pollIntervalMs: jobPollIntervalMs });
  // The Admin can turn Share Links off (`features.share_links`): then Share Link is never offered.
  const sharingAvailable = useShareLinksAvailable(LIVE_SHARE_TARGET);

  // --- Data -----------------------------------------------------------------
  const prefsQuery = useDrivePreferencesQuery(apiClient, { isOffline });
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
    isOffline,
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
  const tagsQuery = useDriveTagsQuery(apiClient, { cacheStore, isOffline });
  const offlineMarks = useAvailableOfflineMarks(offlineController);
  const offlineItemsQuery = useAvailableOfflineItemsQuery({
    marks: offlineMarks.marks,
    apiClient,
    cacheStore,
    isOffline,
    enabled: scope.kind === 'offline' && offlineController !== null,
  });

  const breadcrumbs = (scope.kind === 'folder' && listingQuery.data?.pages[0]?.breadcrumbs) || EMPTY_CRUMBS;

  const { items: rawItems, activeQuery } = useMemo(() => {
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

  const items = useMemo(
    () =>
      projectPendingDriveChanges(rawItems, scope, queueSnapshot.items, settlingOfflineTrashIds),
    [queueSnapshot.items, rawItems, scope, settlingOfflineTrashIds],
  );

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
  const detailsQuery = useQuery<DriveItem | null>({
    queryKey: driveQueryKeys.item(detailsTargetId ?? ''),
    enabled:
      Boolean(detailsTargetId) &&
      (apiClient !== null || Boolean(cacheStore)) &&
      (isWide ? detailsPanelOpen : detailsSheetOpen),
    networkMode: 'always',
    placeholderData: detailsFromList,
    staleTime: 10_000,
    queryFn: async ({ signal }) => {
      if (!detailsTargetId) {
        return null;
      }
      if (isOffline || !apiClient) {
        if (detailsFromList) {
          return detailsFromList;
        }
        if (cacheStore && typeof cacheStore.withDatabase === 'function') {
          const cached = await getCachedDriveItem<DriveItem>(cacheStore, detailsTargetId).catch(
            () => null,
          );
          if (cached?.item) {
            return cached.item;
          }
        }
        return null;
      }
      return fetchDriveItem(apiClient, detailsTargetId, { showHidden: true, signal });
    },
  });
  const detailsItem = detailsQuery.data ?? detailsFromList ?? null;

  // --- Helpers --------------------------------------------------------------
  const showError = useCallback((error: unknown, fallback: string) => {
    showToast({ message: driveErrorMessage(error, fallback), tone: 'error' });
  }, []);

  const refreshDrive = useCallback(async () => {
    await Promise.all([
      invalidateDriveQueries(queryClient),
      queryClient.invalidateQueries({ queryKey: shareLinksQueryKeys.all }),
    ]);
  }, [queryClient]);

  const pullToRefresh = usePullToRefresh({
    testID: 'drive-refresh-control',
    onRefresh: refreshDrive,
  });

  // When a queued offline Trash finishes replaying on the server (leaving the queue
  // with a new `lastDrainAt` or while online), keep those IDs hidden while Drive
  // refetches so deleted items never flash back from a stale cached listing.
  useEffect(() => {
    const prevIds = prevPendingTrashIdsRef.current;
    const prevDrainAt = prevLastDrainAtRef.current;
    prevPendingTrashIdsRef.current = pendingOfflineTrashIds;
    prevLastDrainAtRef.current = queueSnapshot.lastDrainAt;

    const disappeared: string[] = [];
    for (const id of prevIds) {
      if (!pendingOfflineTrashIds.has(id)) {
        disappeared.push(id);
      }
    }
    if (disappeared.length === 0) {
      return;
    }
    const drainedOnServer = queueSnapshot.lastDrainAt !== prevDrainAt;
    if (!drainedOnServer && isOffline) {
      return;
    }
    setSettlingOfflineTrashIds((prev) => {
      const next = new Set(prev);
      for (const id of disappeared) {
        next.add(id);
      }
      return next;
    });
    void refreshDrive().finally(() => {
      releaseSettlingIds(disappeared);
    });
  }, [isOffline, pendingOfflineTrashIds, queueSnapshot.lastDrainAt, refreshDrive, releaseSettlingIds]);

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
      showToast({ message: `${NEEDS_CONNECTION}. Try again when you’re back online.`, tone: 'error' });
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
      cancelPreviewHandoff();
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
    [cacheStore, cancelPreviewHandoff, isWide, items, selectScope, selectionMode],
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
      cancelPreviewHandoff();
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
            cancelPreviewHandoff();
            setPreview({ item: loaded, siblings: [loaded] });
          }
        })
        .catch(() => undefined);
    }
  });

  // --- Writes ---------------------------------------------------------------
  const toggleAvailableOffline = useCallback(
    async (item: DriveItem): Promise<boolean> => {
      try {
        const next = await offlineMarks.toggle(item);
        if (next === true) {
          showToast({
            id: `drive-offline-${item.id}`,
            message: `“${item.name}” will be available offline.`,
          });
          return true;
        }
        if (next === false) {
          showToast({
            id: `drive-offline-${item.id}`,
            message: `“${item.name}” is no longer available offline.`,
          });
          return true;
        }
        return false;
      } catch (error) {
        showError(error, 'Could not change Available Offline.');
        return false;
      }
    },
    [offlineMarks, showError],
  );

  const toggleAvailableOfflineBulk = useCallback(
    async (targets: readonly DriveItem[], makeOffline: boolean) => {
      if (targets.length === 0) {
        return;
      }
      let changed = 0;
      try {
        for (const item of targets) {
          const isMarked = offlineMarks.markedIds.has(item.id);
          if (makeOffline && !isMarked) {
            const next = await offlineMarks.toggle(item);
            if (next === true) changed += 1;
          } else if (!makeOffline && isMarked) {
            const next = await offlineMarks.toggle(item);
            if (next === false) changed += 1;
          }
        }
        clearSelection();
        if (changed > 0) {
          const label =
            changed === 1 && targets.length === 1
              ? `“${targets[0]!.name}”`
              : pluralize(changed, 'item', 'items');
          showToast({
            id: 'drive-offline-bulk',
            message: makeOffline
              ? `${label} will be available offline.`
              : `${label} ${changed === 1 ? 'is' : 'are'} no longer available offline.`,
          });
        }
      } catch (error) {
        showError(error, 'Could not change Available Offline.');
      }
    },
    [clearSelection, offlineMarks, showError],
  );

  const moveToTrash = useCallback(
    (targets: readonly DriveItem[]): Promise<boolean> =>
      executeDriveMoveToTrash(targets, {
        getLiveConnection,
        queryClient,
        queueEngine,
        durableStore,
        driveStagingStore,
        capabilities: effectiveCapabilities,
        toastIdPrefix: 'drive-trash',
        confirmTrashImpact: runConfirmTrashImpact,
        onTrackJob: jobs.track,
        onBusyChange: setBusy,
        onCommitted: (ids) => {
          clearSelection();
          // Details, preview, and highlight never point at an item that just left the folder.
          setDetailsId((prev) => (prev && ids.includes(prev) ? null : prev));
          setHighlightId((prev) => (prev && ids.includes(prev) ? null : prev));
          setPreview((prev) => (prev && ids.includes(prev.item.id) ? null : prev));
        },
        onResetRows: bumpRowResetVersions,
        onOfflineUndoCancelled: releaseSettlingIds,
        onError: showError,
      }),
    [
      bumpRowResetVersions,
      clearSelection,
      driveStagingStore,
      durableStore,
      effectiveCapabilities,
      getLiveConnection,
      jobs.track,
      queryClient,
      queueEngine,
      releaseSettlingIds,
      runConfirmTrashImpact,
      showError,
    ],
  );

  const toggleStar = useCallback(
    async (targets: readonly DriveItem[], starred: boolean) => {
      const client = requireOnline();
      if (!client || targets.length === 0) {
        return;
      }
      const targetIds = new Set(targets.map((item) => item.id));
      try {
        await setDriveStars(client, targets.map((item) => item.id), starred, showHidden);
        setPreview((prev) =>
          prev && targetIds.has(prev.item.id)
            ? {
                ...prev,
                item: { ...prev.item, starred },
                siblings: prev.siblings.map((sibling) =>
                  targetIds.has(sibling.id) ? { ...sibling, starred } : sibling,
                ),
              }
            : prev,
        );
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
      if (!namePrompt) {
        return;
      }
      const pendingItems = queueSnapshot?.items ?? [];
      const currentParentId = isFolderScope(scope) ? scope.folderId : null;
      const mustQueueName =
        isOffline ||
        !apiClient ||
        (namePrompt.kind === 'new-folder'
          ? isLocalDriveId(currentParentId)
          : isLocalDriveId(namePrompt.item.id) ||
            pendingItems.some(
              (row) =>
                row.entityType === 'drive' &&
                row.itemKey === driveItemQueueKey(namePrompt.item.id),
            ));

      if (mustQueueName) {
        if (namePrompt.kind === 'new-folder') {
          if (!queueEngine || !durableStore) {
            setNameError(`${NEEDS_CONNECTION}. Try again when you’re back online.`);
            return;
          }
          setBusy(true);
          setNameError(null);
          try {
            await enqueueDriveFolderCreate(
              queueEngine,
              durableStore,
              {
                name,
                parentId: currentParentId,
              },
              driveStagingStore ?? undefined,
            );
            setNamePrompt(null);
            showToast({
              message: isOffline
                ? `Created folder “${name}” · Offline`
                : `Queued folder “${name}”`,
            });
          } catch (error) {
            setNameError(driveErrorMessage(error, 'Could not queue new folder.'));
          } finally {
            setBusy(false);
          }
          return;
        }
        if (!hasMutationPreconditions) {
          setNameError(preconditionsNotice);
          return;
        }
        if (!queueEngine) {
          setNameError(`${NEEDS_CONNECTION}. Try again when you’re back online.`);
          return;
        }
        setBusy(true);
        setNameError(null);
        try {
          await enqueueDriveItemRename(
            queueEngine,
            {
              itemId: namePrompt.item.id,
              kind: namePrompt.item.kind,
              name,
              previousName: namePrompt.item.name,
              parentId: namePrompt.item.parent_id ?? null,
              expectedWriteEtag: namePrompt.item.write_etag ?? null,
              baseContentSha256: namePrompt.item.content_sha256 ?? null,
              ...(effectiveCapabilities !== undefined ? { capabilities: effectiveCapabilities } : {}),
            },
            durableStore ?? undefined,
            driveStagingStore ?? undefined,
          );
          setNamePrompt(null);
          showToast({
            message: isOffline ? `Renamed to “${name}” · Offline` : `Queued rename to “${name}”`,
          });
        } catch (error) {
          setNameError(driveErrorMessage(error, 'Could not queue rename.'));
        } finally {
          setBusy(false);
        }
        return;
      }

      setBusy(true);
      setNameError(null);
      try {
        if (namePrompt.kind === 'rename') {
          const result = await renameDriveItem(apiClient, namePrompt.item.id, name);
          if (result.kind === 'job') {
            jobs.track(result.jobId);
          }
        } else {
          await createDriveFolder(apiClient, name, currentParentId);
        }
        setNamePrompt(null);
        await refreshDrive();
      } catch (error) {
        setNameError(driveErrorMessage(error, 'Could not save the name.'));
      } finally {
        setBusy(false);
      }
    },
    [
      apiClient,
      driveStagingStore,
      durableStore,
      effectiveCapabilities,
      hasMutationPreconditions,
      isOffline,
      jobs,
      namePrompt,
      preconditionsNotice,
      queueEngine,
      queueSnapshot,
      refreshDrive,
      scope,
    ],
  );

  const submitTransfer = useCallback(
    async (destinationId: string | null) => {
      if (!transfer) {
        return;
      }
      const pendingItems = queueSnapshot?.items ?? [];
      const involvesLocalOrPending =
        isLocalDriveId(destinationId) ||
        transfer.items.some(
          (item) =>
            isLocalDriveId(item.id) ||
            pendingItems.some(
              (row) => row.entityType === 'drive' && row.itemKey === driveItemQueueKey(item.id),
            ),
        );

      if (isOffline || !apiClient || (transfer.operation === 'move' && involvesLocalOrPending)) {
        if (transfer.operation !== 'move') {
          setTransferError(`${NEEDS_CONNECTION}. Try again when you’re back online.`);
          return;
        }
        if (!hasMutationPreconditions) {
          setTransferError(preconditionsNotice);
          return;
        }
        if (!queueEngine || !durableStore) {
          setTransferError(`${NEEDS_CONNECTION}. Try again when you’re back online.`);
          return;
        }
        setBusy(true);
        setTransferError(null);
        try {
          for (const item of transfer.items) {
            await enqueueDriveItemMove(
              queueEngine,
              durableStore,
              {
                itemId: item.id,
                kind: item.kind,
                name: item.name,
                sourceParentId: item.parent_id ?? null,
                destinationId,
                expectedWriteEtag: item.write_etag ?? null,
                baseContentSha256: item.content_sha256 ?? null,
                ...(effectiveCapabilities !== undefined ? { capabilities: effectiveCapabilities } : {}),
              },
              driveStagingStore ?? undefined,
            );
          }
          showToast({
            message: isOffline
              ? `Moved ${selectionLabel(transfer.items)} · Offline`
              : `Queued move for ${selectionLabel(transfer.items)}`,
          });
          setTransfer(null);
          clearSelection();
        } catch (error) {
          setTransferError(driveErrorMessage(error, 'Could not queue move.'));
        } finally {
          setBusy(false);
        }
        return;
      }

      setBusy(true);
      setTransferError(null);
      try {
        const result = await transferDriveItems(
          apiClient,
          transfer.operation,
          transfer.items.map((item) => item.id),
          destinationId,
        );
        if (result.kind === 'job') {
          jobs.track(result.jobId);
        } else {
          showToast({
            message: `${transfer.operation === 'move' ? 'Moved' : 'Copied'} ${selectionLabel(transfer.items)}`,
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
    [
      apiClient,
      clearSelection,
      driveStagingStore,
      durableStore,
      effectiveCapabilities,
      hasMutationPreconditions,
      isOffline,
      jobs,
      preconditionsNotice,
      queueEngine,
      queueSnapshot,
      refreshDrive,
      transfer,
    ],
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
          showToast({ message: doneMessage });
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
      const ok = await runConfirmDestructive({
        title: `Delete “${name}” permanently?`,
        message: 'This can’t be undone.',
        confirmLabel: 'Delete permanently',
      });
      if (ok) {
        await runTrashAction(item.id, (client) => deleteDriveTrashItem(client, item.id), `Deleted “${name}” permanently`);
      }
    },
    [runConfirmDestructive, runTrashAction],
  );

  const emptyTrash = useCallback(async () => {
    const ok = await runConfirmDestructive({
      title: 'Empty Trash?',
      message: 'Everything in Trash is deleted permanently. This can’t be undone.',
      confirmLabel: 'Empty Trash',
    });
    if (ok) {
      await runTrashAction(null, (client) => emptyDriveTrash(client), 'Trash emptied');
    }
  }, [runConfirmDestructive, runTrashAction]);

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
  useEffect(() => {
    setTabFocused('drive', isRouteActive);
    return () => {
      setTabFocused('drive', false);
    };
  }, [isRouteActive]);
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
  const canTrashOffline = queueEngine !== null && hasMutationPreconditions;
  const canRenameOffline = queueEngine !== null && hasMutationPreconditions;
  const canMoveOffline = queueEngine !== null && durableStore !== null && hasMutationPreconditions;
  const canCreateFolderOffline = queueEngine !== null && durableStore !== null;
  const structuralOfflineHint = !isOffline
    ? null
    : !hasMutationPreconditions
      ? preconditionsNotice
      : NEEDS_CONNECTION;
  const itemMenuActions = useMemo<DriveSheetAction[]>(() => {
    if (!menuItem) {
      return [];
    }
    const item = menuItem;
    const close = () => setMenuItem(null);
    const marked = offlineMarks.markedIds.has(item.id);
    const renameDisabledForItem = isOffline && !canRenameOffline;
    const moveDisabledForItem = isOffline && !canMoveOffline;
    const trashDisabledForItem = isOffline && !canTrashOffline;
    const actions: DriveSheetAction[] = [
      { key: 'details', label: 'Details', icon: (c) => <Info size={18} color={c} />, onPress: () => { close(); openDetails(item); } },
    ];
    if (item.kind === 'file') {
      actions.push({
        key: 'share-file',
        label: 'Share file…',
        icon: (c) => <Share2 size={18} color={c} />,
        disabled: fileShare.busy,
        onPress: () => { close(); void fileShare.shareFile(item); },
      });
    }
    if (sharingAvailable) {
      actions.push({
        key: 'share',
        label: 'Share Link',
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
        disabled: renameDisabledForItem,
        hint: renameDisabledForItem ? structuralOfflineHint : null,
        onPress: () => { close(); setNameError(null); setNamePrompt({ kind: 'rename', item }); },
      },
      {
        key: 'move',
        label: 'Move',
        icon: (c) => <FolderInput size={18} color={c} />,
        disabled: moveDisabledForItem,
        hint: moveDisabledForItem ? structuralOfflineHint : null,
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
        disabled: trashDisabledForItem,
        hint: trashDisabledForItem ? structuralOfflineHint : null,
        onPress: () => { close(); void moveToTrash([item]); },
      },
    );
    return actions;
  }, [
    canMoveOffline,
    canRenameOffline,
    canTrashOffline,
    fileShare,
    isOffline,
    menuItem,
    moveToTrash,
    offlineHint,
    offlineMarks.markedIds,
    openDetails,
    openTagPicker,
    sharingAvailable,
    structuralOfflineHint,
    toggleAvailableOffline,
    toggleStar,
  ]);

  const bulkPlan = planDriveBulkActions(selectedItems, {
    isOffline,
    markedOfflineIds: offlineMarks.markedIds,
    canQueueOfflineTrash: canTrashOffline,
    canQueueOfflineMove: canMoveOffline,
    canQueueOfflineRename: canRenameOffline,
    structuralOfflineReason: !hasMutationPreconditions ? preconditionsNotice : null,
  });

  const previewConfirmOverlay = useMemo(
    () =>
      renderConfirmInPreview ? (
        <ConfirmSheet
          visible={pendingConfirm !== null}
          title={pendingConfirm?.title ?? ''}
          message={pendingConfirm?.message ?? null}
          confirmLabel={pendingConfirm?.confirmLabel ?? 'Confirm'}
          cancelLabel={pendingConfirm?.cancelLabel ?? 'Cancel'}
          tone={pendingConfirm?.tone ?? 'danger'}
          useModal={false}
          onConfirm={() => settlePendingConfirm(true)}
          onCancel={() => settlePendingConfirm(false)}
          onDismiss={() => settlePendingConfirm(false)}
          testID="drive-confirm-sheet"
        />
      ) : null,
    [pendingConfirm, renderConfirmInPreview, settlePendingConfirm],
  );

  const cancelPreviewConfirmOverlay = useCallback(() => {
    if (!pendingConfirm) {
      return false;
    }
    settlePendingConfirm(false);
    return true;
  }, [pendingConfirm, settlePendingConfirm]);

  const previewItemActions = useMemo<DrivePreviewItemActions>(
    () => ({
      onRename: (item) => {
        dismissPreviewAndRun(() => {
          setNameError(null);
          setNamePrompt({ kind: 'rename', item });
        });
      },
      onMove: (item) => {
        dismissPreviewAndRun(() => {
          setTransferError(null);
          setTransfer({ operation: 'move', items: [item] });
        });
      },
      onCopy: (item) => {
        dismissPreviewAndRun(() => {
          setTransferError(null);
          setTransfer({ operation: 'copy', items: [item] });
        });
      },
      onToggleStar: (item) => toggleStar([item], !item.starred),
      onToggleAvailableOffline: async (item) => {
        await toggleAvailableOffline(item);
      },
      onShareLink: (item) => {
        dismissPreviewAndRun(() => {
          setShareTarget({ id: item.id, name: item.name });
        });
      },
      onAddToTasks: (item) => {
        dismissPreviewAndRun(() => {
          setAddToTasksTarget({ kind: 'file', id: item.id, title: item.name });
        });
      },
      onTrash: (item) => moveToTrash([item]),
      sharingAvailable,
      canTrashOffline,
      canRenameOffline,
      canMoveOffline,
      structuralOfflineHint,
      confirmOverlay: previewConfirmOverlay,
      onCancelConfirmOverlay: cancelPreviewConfirmOverlay,
    }),
    [
      canMoveOffline,
      canRenameOffline,
      canTrashOffline,
      cancelPreviewConfirmOverlay,
      dismissPreviewAndRun,
      moveToTrash,
      previewConfirmOverlay,
      sharingAvailable,
      structuralOfflineHint,
      toggleAvailableOffline,
      toggleStar,
    ],
  );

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
    const newFolderDisabled = isOffline && !canCreateFolderOffline;
    return [
      ...extra,
      {
        key: 'new-folder',
        label: 'New folder',
        icon: (c) => <FolderPlus size={18} color={c} />,
        disabled: newFolderDisabled,
        hint: newFolderDisabled ? offlineHint : null,
        onPress: () => { setNewMenuOpen(false); setNameError(null); setNamePrompt({ kind: 'new-folder' }); },
      },
    ];
  }, [canCreateFolderOffline, extensions, isOffline, offlineHint, scope]);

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
        refreshControl={pullToRefresh.refreshControl}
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
      refreshing={pullToRefresh.refreshing}
      refreshControl={pullToRefresh.refreshControl}
      markedIds={offlineMarks.markedIds}
      selectionMode={selectionMode}
      selectedIds={selectedIds}
      highlightedId={highlightId ?? (isWide ? detailsId : null)}
      scrollToItemId={scrollToId}
      detailsOpen={detailsPanelOpen}
      trashDisabled={(isOffline && !canTrashOffline) || busy}
      canSwipeTrash={scope.kind !== 'trash'}
      rowResetVersions={rowResetVersions}
      banners={banners}
      content={trashContent}
      footer={
        selectionMode ? (
          <DriveBulkBar
            selectedItems={selectedItems}
            plan={bulkPlan}
            totalCount={items.length}
            isOffline={isOffline}
            sharingAvailable={sharingAvailable}
            busy={busy}
            onClear={clearSelection}
            onSelectAll={() => setSelectedIds(new Set(items.map((item) => item.id)))}
            onMove={() => { setTransferError(null); setTransfer({ operation: 'move', items: selectedItems }); }}
            onCopy={() => { setTransferError(null); setTransfer({ operation: 'copy', items: selectedItems }); }}
            onToggleStar={() => void toggleStar(selectedItems, bulkPlan.starTarget)}
            onTag={() => openTagPicker(selectedItems)}
            onToggleAvailableOffline={() => void toggleAvailableOfflineBulk(selectedItems, bulkPlan.offlineTarget)}
            onRename={(item) => { setNameError(null); setNamePrompt({ kind: 'rename', item }); }}
            onShareFile={(item) => void fileShare.shareFile(item)}
            onShareLink={(item) => setShareTarget({ id: item.id, name: item.name })}
            onDetails={(item) => openDetails(item)}
            onAddToTasks={(item) => setAddToTasksTarget({ kind: 'file', id: item.id, title: item.name })}
            onTrash={() => void moveToTrash(selectedItems)}
          />
        ) : null
      }
      onLoadMore={() => {
        if (infiniteQuery && 'fetchNextPage' in infiniteQuery && infiniteQuery.hasNextPage && !infiniteQuery.isFetchingNextPage) {
          void infiniteQuery.fetchNextPage();
        }
      }}
      onRefresh={() => void pullToRefresh.onRefresh()}
      onRetry={() => void activeQuery?.refetch()}
      onOpenItem={openItem}
      onLongPressItem={startSelection}
      onOpenItemMenu={setMenuItem}
      onToggleAvailableOffline={(item) => toggleAvailableOffline(item)}
      onTrashItem={(item) => moveToTrash([item])}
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
    onShareFile: (item: DriveItem) => {
      setDetailsSheetOpen(false);
      void fileShare.shareFile(item);
    },
    shareFileBusy: fileShare.busy,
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
            cacheStore={cacheStore}
            isOffline={isOffline}
            showHidden={showHidden}
            tags={tagsQuery.data ?? []}
            offlineCount={offlineMarks.marks.length}
            onSelectScope={selectScope}
          />
        }
      >
        {workArea}
      </AppDrawer>

      <DriveActionSheet
        visible={menuItem !== null}
        title={menuItem?.name ?? ''}
        subtitle={menuItem?.path}
        actions={itemMenuActions}
        onDismiss={() => setMenuItem(null)}
        testID="drive-item-menu"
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
        cacheStore={cacheStore}
        queueEngine={queueEngine}
        durableStore={durableStore}
        isOffline={isOffline}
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
        apiClient={isOffline ? null : apiClient}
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
        onNotice={(notice) =>
          showToast({
            message: notice.message,
            tone: notice.tone === 'error' ? 'error' : 'neutral',
            action: notice.undo ? { label: 'Undo', run: notice.undo, undo: true } : undefined,
          })
        }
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
        itemActions={previewItemActions}
        onClose={() => {
          cancelPreviewHandoff();
          setPreview(null);
        }}
        onOpenDetails={(item) => {
          dismissPreviewAndRun(() => {
            openDetails(item);
          });
        }}
        onNavigate={(item) => setPreview((prev) => (prev ? { ...prev, item } : prev))}
      />
      <DriveShareProgressSheet state={fileShare.progressState} onCancel={fileShare.cancel} />
      {!renderConfirmInPreview ? (
        <ConfirmSheet
          visible={pendingConfirm !== null}
          title={pendingConfirm?.title ?? ''}
          message={pendingConfirm?.message ?? null}
          confirmLabel={pendingConfirm?.confirmLabel ?? 'Confirm'}
          cancelLabel={pendingConfirm?.cancelLabel ?? 'Cancel'}
          tone={pendingConfirm?.tone ?? 'danger'}
          onConfirm={() => settlePendingConfirm(true)}
          onCancel={() => settlePendingConfirm(false)}
          onDismiss={() => settlePendingConfirm(false)}
          testID="drive-confirm-sheet"
        />
      ) : null}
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
  const { colors } = theme;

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
});
