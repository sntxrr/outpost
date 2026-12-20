import type { OutpostApiClient } from '@outpost/api-client';
import {
  QueryClient,
  QueryClientContext,
  QueryClientProvider,
  useInfiniteQuery,
  useQuery,
  type InfiniteData,
} from '@tanstack/react-query';
import * as WebBrowser from 'expo-web-browser';
import { Mail, RotateCcw, X } from 'lucide-react-native';
import React, {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  Linking,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { calendarDateTimePrefsFromServer } from '@/calendar-primitives';
import {
  useOptionalCoreRuntime,
  useOptionalMobileRuntime,
  usePullToRefresh,
} from '@/core';
import {
  AppDrawer,
  AppDrawerTitleTrigger,
  ShellHeaderNewButton,
  openComposer,
  resolveAppDrawerMode,
  useIsShellRouteActive,
  useOpenInAppTarget,
  useShellHeaderSlot,
  useShellRouteReselect,
  type ShellHeaderSlotConfig,
} from '@/navigation';
import { useResponsiveLayout } from '@/layout';
import {
  MAIL_PENDING_ACTIONS,
  confirmExpiredQueuedSend,
  confirmForegroundCalendarInviteSend,
  type PendingChangesEngine,
  type PendingChangesSnapshot,
} from '@/queue';
import { recordRecentOpenedItem, type CacheStore } from '@/storage';
import { TwoPaneLayout } from '@/surfaces';
import { useTheme } from '@/theme';

import { APPEARANCE_PREFERENCES_QUERY_KEY } from '../settings/appearance-sync';
import {
  DEFAULT_SYNCED_MAIL_PREFERENCES,
  normalizeServerMailPreferences,
} from '../settings/mail-settings-service';
import { EmailDrawerContent } from './EmailDrawerContent';
import { EmailListPane } from './EmailListPane';
import {
  EmailThreadView,
  registerEmailOverlayDetailRenderers,
} from './EmailThreadView';
import { useMailPreferences } from './mail-preferences';
import {
  accountHasArchiveFolder,
  applyMailViewManualOverride,
  createCustomMailFolder,
  defaultMailSelection,
  deleteCustomMailFolder,
  emptyTrashOrSpamFolder,
  ensureArchiveFolderForAccount,
  executeMailTriageAction,
  extractWaitingToSendItems,
  fetchMailListPage,
  formatMailActionToastLabel,
  lookupMailSenderPhotosBatch,
  MAIL_QUERY_KEYS,
  renameCustomMailFolder,
  resolveFolderRole,
  selectionTitle,
  serializeMailSelection,
  undoKindForMailAction,
  type EmailListItem,
  type MailBadgeMode,
  type MailDraftsViewItem,
  type MailListPageResult,
  type MailListSort,
  type MailSelection,
  type MailTriageActionKind,
  type ResolvedSwipeAction,
  type WaitingToSendItemSummary,
} from './mail-queries';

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

async function defaultOpenWebBrowser(url: string): Promise<void> {
  try {
    await WebBrowser.openBrowserAsync(url);
  } catch {
    await Linking.openURL(url);
  }
}

export interface EmailScreenProps {
  /** Optional explicit API client (defaults to `useOptionalCoreRuntime()?.apiClient`). */
  readonly apiClient?: OutpostApiClient | null;
  /** Optional explicit Pending Changes engine (defaults to `useOptionalMobileRuntime()?.queueEngine`). */
  readonly queueEngine?: PendingChangesEngine | null;
  /** Optional explicit cache store for FTS5 hydration (defaults to `useOptionalMobileRuntime()?.storage?.cache`). */
  readonly cacheStore?: CacheStore | null;
  /** Optional explicit QueryClient (defaults to enclosing `QueryClientProvider`). */
  readonly queryClient?: QueryClient;
  /** Optional explicit offline override (defaults to `useOptionalCoreRuntime()?.reachability`). */
  readonly isOffline?: boolean;
  /** Optional explicit Instance URL for web reconnect handoff. */
  readonly instanceUrl?: string | null;
  /** Optional custom web browser opener for reconnect links. */
  readonly openWebBrowser?: (url: string) => Promise<void>;
  /** Optional detail pane renderer seam used by #1092 Mail Reader. */
  readonly renderDetailPane?: (item: EmailListItem) => React.ReactNode;
  /** Optional clock override for deterministic tests. */
  readonly now?: Date;
}

interface OptimisticRowPatch {
  readonly isRead?: boolean;
  readonly isPinned?: boolean;
  readonly isFlagged?: boolean;
}

function EmailScreenInner({
  apiClient: explicitApiClient,
  queueEngine: explicitQueueEngine,
  cacheStore: explicitCacheStore,
  queryClient,
  isOffline: explicitIsOffline,
  instanceUrl: explicitInstanceUrl,
  openWebBrowser = defaultOpenWebBrowser,
  renderDetailPane,
  now,
}: EmailScreenProps & { readonly queryClient: QueryClient }) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const layout = useResponsiveLayout();
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;

  const apiClient =
    explicitApiClient !== undefined ? explicitApiClient : (coreRuntime?.apiClient ?? null);
  const queueEngine =
    explicitQueueEngine !== undefined
      ? explicitQueueEngine
      : (mobileRuntime?.queueEngine ?? null);
  const cacheStore =
    explicitCacheStore !== undefined
      ? explicitCacheStore
      : (mobileRuntime?.storage?.cache ?? null);
  const isOffline =
    explicitIsOffline !== undefined
      ? explicitIsOffline
      : coreRuntime?.reachability.status === 'offline';

  const authState = coreRuntime?.authSession.state;
  const instanceUrl =
    explicitInstanceUrl !== undefined
      ? explicitInstanceUrl
      : authState?.status === 'signed_in' || authState?.status === 'app_too_old'
        ? authState.instanceUrl
        : null;

  const { rowDensity, showAvatars } = useMailPreferences();

  const drawerMode = resolveAppDrawerMode(layout.windowWidth, layout.isPhone);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(() => drawerMode === 'persistent');
  const [pickedSelection, setPickedSelection] = useState<MailSelection | null>(null);
  const [sort] = useState<MailListSort>('default');
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [explicitDetailTarget, setExplicitDetailTarget] = useState<{
    readonly id: string;
    readonly mode: 'grouped' | 'flat';
    readonly threadId?: string;
    readonly messageId?: string;
  } | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [scopedOptimisticRemoved, setScopedOptimisticRemoved] = useState<{
    readonly scopeKey: string;
    readonly ids: ReadonlySet<string>;
  }>(() => ({ scopeKey: '', ids: new Set() }));
  const [scopedOptimisticPatches, setScopedOptimisticPatches] = useState<{
    readonly scopeKey: string;
    readonly patches: Readonly<Record<string, OptimisticRowPatch>>;
  }>(() => ({ scopeKey: '', patches: {} }));
  const [scopedSelectedIds, setScopedSelectedIds] = useState<{
    readonly scopeKey: string;
    readonly ids: ReadonlySet<string>;
  }>(() => ({ scopeKey: '', ids: new Set() }));
  const [statusBanner, setStatusBanner] = useState<string | null>(null);
  const [actionToast, setActionToast] = useState<{
    readonly message: string;
    readonly undoAction?: MailTriageActionKind;
    readonly undoTargets?: readonly EmailListItem[];
  } | null>(null);
  const actionToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [createArchivePrompt, setCreateArchivePrompt] = useState<{
    readonly targets: readonly EmailListItem[];
    readonly missingAccountIds: readonly string[];
    readonly extra?: { readonly destinationFolderId?: string; readonly wakeAt?: string };
  } | null>(null);
  const [createArchiveBusy, setCreateArchiveBusy] = useState(false);

  const showActionToast = useCallback(
    (toast: {
      readonly message: string;
      readonly undoAction?: MailTriageActionKind;
      readonly undoTargets?: readonly EmailListItem[];
    }) => {
      if (actionToastTimerRef.current) {
        clearTimeout(actionToastTimerRef.current);
      }
      setActionToast(toast);
      actionToastTimerRef.current = setTimeout(() => {
        setActionToast(null);
        actionToastTimerRef.current = null;
      }, 4200);
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (actionToastTimerRef.current) {
        clearTimeout(actionToastTimerRef.current);
      }
    };
  }, []);

  const isRouteActive = useIsShellRouteActive('email');
  const [prevRouteActive, setPrevRouteActive] = useState(isRouteActive);
  if (prevRouteActive !== isRouteActive) {
    setPrevRouteActive(isRouteActive);
    if (!isRouteActive && drawerMode === 'overlay') {
      setDrawerOpen(false);
    }
  }

  const handleReselect = useCallback(() => {
    setDetailOpen(false);
    setScopedSelectedIds({ scopeKey: '', ids: new Set() });
    setPickedSelection({ kind: 'unified', id: 'all_inboxes' });
    if (drawerMode === 'overlay') {
      setDrawerOpen(false);
    }
  }, [drawerMode]);
  useShellRouteReselect('email', handleReselect);

  // Register unified EmailThreadView with #1085 OverlayDetailHost for in-app mail links
  useEffect(() => {
    const unregisterOverlay = registerEmailOverlayDetailRenderers({
      apiClient,
      queueEngine,
      cacheStore,
      instanceUrl,
      isOffline,
    });
    return () => {
      unregisterOverlay();
    };
  }, [apiClient, cacheStore, instanceUrl, isOffline, queueEngine]);

  // Consume both live and buffered "Open in Email" target promotions
  useOpenInAppTarget('email', (target) => {
    if (target.kind === 'email-thread') {
      setSelectedItemId(target.id);
      setExplicitDetailTarget({ id: target.id, mode: 'grouped', threadId: target.id });
      setDetailOpen(true);
    } else if (target.kind === 'email-message') {
      setSelectedItemId(target.id);
      setExplicitDetailTarget({ id: target.id, mode: 'flat', messageId: target.id });
      setDetailOpen(true);
    }
  });

  // Subscribe to PendingChangesEngine for local "Waiting to send" items
  const subscribeQueue = useCallback(
    (listener: () => void) => (queueEngine ? queueEngine.subscribe(listener) : () => undefined),
    [queueEngine],
  );
  const getQueueSnapshot = useCallback(
    () => (queueEngine ? queueEngine.getSnapshot() : EMPTY_QUEUE_SNAPSHOT),
    [queueEngine],
  );
  const queueSnapshot = useSyncExternalStore(
    subscribeQueue,
    getQueueSnapshot,
    getQueueSnapshot,
  );
  const waitingToSendItems = useMemo(
    () => extractWaitingToSendItems(queueSnapshot.items, now?.getTime()),
    [queueSnapshot.items, now],
  );
  const waitingToSendExpiredCount = useMemo(
    () => waitingToSendItems.filter((item) => item.isExpired24h).length,
    [waitingToSendItems],
  );

  // Synced User preferences
  const prefsQuery = useQuery({
    queryKey: APPEARANCE_PREFERENCES_QUERY_KEY,
    enabled: Boolean(apiClient),
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return null;
      }
      const res = await apiClient.GET('/api/v1/me/preferences', { signal });
      return res.response.ok && res.data ? res.data : null;
    },
  });

  const syncedPrefs = useMemo(
    () =>
      prefsQuery.data
        ? normalizeServerMailPreferences(prefsQuery.data)
        : DEFAULT_SYNCED_MAIL_PREFERENCES,
    [prefsQuery.data],
  );

  const badgeMode: MailBadgeMode = useMemo(() => {
    const raw = prefsQuery.data?.badge_mode ?? prefsQuery.data?.mail_badge_mode;
    return raw === 'count' || raw === 'dot' || raw === 'off' ? raw : 'dot';
  }, [prefsQuery.data]);

  // Accounts, folders, and views
  const accountsQuery = useQuery({
    queryKey: MAIL_QUERY_KEYS.accounts,
    enabled: Boolean(apiClient),
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return [];
      }
      const res = await apiClient.GET('/api/v1/mail/accounts', { signal });
      return res.response.ok && res.data?.items ? res.data.items : [];
    },
  });

  const foldersQuery = useQuery({
    queryKey: MAIL_QUERY_KEYS.folders,
    enabled: Boolean(apiClient),
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return [];
      }
      const res = await apiClient.GET('/api/v1/mail/folders', { signal });
      return res.response.ok && res.data?.items ? res.data.items : [];
    },
  });

  const viewsQuery = useQuery({
    queryKey: MAIL_QUERY_KEYS.views,
    enabled: Boolean(apiClient),
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return [];
      }
      const res = await apiClient.GET('/api/v1/mail/views', { signal });
      return res.response.ok && res.data?.items ? res.data.items : [];
    },
  });

  const followUpCountsQuery = useQuery({
    queryKey: MAIL_QUERY_KEYS.followUpCounts,
    enabled: Boolean(apiClient),
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return { due_count: 0, waiting_count: 0 };
      }
      const res = await apiClient.GET('/api/v1/mail/follow-ups/counts', { signal });
      return res.response.ok && res.data
        ? res.data
        : { due_count: 0, waiting_count: 0 };
    },
  });

  const snoozeCountsQuery = useQuery({
    queryKey: MAIL_QUERY_KEYS.snoozeCounts,
    enabled: Boolean(apiClient),
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return { conversation_count: 0, message_count: 0 };
      }
      const res = await apiClient.GET('/api/v1/mail/snoozes/counts', { signal });
      return res.response.ok && res.data
        ? res.data
        : { conversation_count: 0, message_count: 0 };
    },
  });

  const draftsViewQuery = useQuery({
    queryKey: MAIL_QUERY_KEYS.draftsView,
    enabled: Boolean(apiClient),
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return { items: [], has_more: false, next_cursor: null, total_count: 0 };
      }
      const res = await apiClient.GET('/api/v1/mail/drafts/view', { signal });
      return res.response.ok && res.data
        ? res.data
        : { items: [], has_more: false, next_cursor: null, total_count: 0 };
    },
  });

  const scheduledQuery = useQuery({
    queryKey: MAIL_QUERY_KEYS.scheduled,
    enabled: Boolean(apiClient),
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return { items: [], has_more: false, next_cursor: null, total_count: 0 };
      }
      const res = await apiClient.GET('/api/v1/mail/scheduled', { signal });
      return res.response.ok && res.data
        ? res.data
        : { items: [], has_more: false, next_cursor: null, total_count: 0 };
    },
  });

  const outboxQuery = useQuery({
    queryKey: MAIL_QUERY_KEYS.outbox,
    enabled: Boolean(apiClient),
    staleTime: 15_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return [];
      }
      const res = await apiClient.GET('/api/v1/mail/outbox', { signal });
      return res.response.ok && res.data?.items ? res.data.items : [];
    },
  });

  const remoteImageSendersQuery = useQuery({
    queryKey: MAIL_QUERY_KEYS.remoteImageSenders,
    enabled: Boolean(apiClient) && showAvatars,
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return [];
      }
      const res = await apiClient.GET('/api/v1/mail/remote-image-senders', { signal });
      return res.response.ok && res.data?.items ? res.data.items : [];
    },
  });

  const accounts = useMemo(() => accountsQuery.data ?? [], [accountsQuery.data]);
  const folders = useMemo(() => foldersQuery.data ?? [], [foldersQuery.data]);
  const views = useMemo(() => viewsQuery.data ?? [], [viewsQuery.data]);

  const activeSelection = useMemo<MailSelection>(() => {
    if (pickedSelection) {
      return pickedSelection;
    }
    return defaultMailSelection(accounts, folders, syncedPrefs.startupAccountId);
  }, [accounts, folders, pickedSelection, syncedPrefs.startupAccountId]);

  const selectionKey = useMemo(
    () => serializeMailSelection(activeSelection),
    [activeSelection],
  );

  const isStandardListSelection =
    activeSelection.kind === 'folder' ||
    activeSelection.kind === 'mail_view' ||
    (activeSelection.kind === 'unified' && activeSelection.id !== 'drafts');

  const followUpsQuery = useQuery({
    queryKey: MAIL_QUERY_KEYS.followUps,
    enabled: Boolean(apiClient) && activeSelection.kind === 'follow_ups',
    staleTime: 20_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return { due: [], waiting: [], due_count: 0, waiting_count: 0 };
      }
      const res = await apiClient.GET('/api/v1/mail/follow-ups', { signal });
      return res.response.ok && res.data
        ? res.data
        : { due: [], waiting: [], due_count: 0, waiting_count: 0 };
    },
  });

  const listQuery = useInfiniteQuery<
    MailListPageResult,
    Error,
    InfiniteData<MailListPageResult>,
    ReturnType<typeof MAIL_QUERY_KEYS.list>,
    string | undefined
  >({
    queryKey: MAIL_QUERY_KEYS.list(selectionKey, syncedPrefs.conversationGrouping, sort),
    enabled: Boolean(apiClient) && isStandardListSelection,
    initialPageParam: undefined,
    getNextPageParam: (lastPage) =>
      lastPage.hasMore && lastPage.nextCursor ? lastPage.nextCursor : undefined,
    queryFn: async ({ pageParam, signal }) => {
      if (!apiClient) {
        return { items: [], nextCursor: null, hasMore: false, totalCount: 0 };
      }
      return fetchMailListPage(apiClient, {
        selection: activeSelection,
        grouping: syncedPrefs.conversationGrouping,
        sort,
        cursor: pageParam,
        signal,
        cacheStore,
        queryClient,
      });
    },
  });

  const scopeKey = `${selectionKey}:${syncedPrefs.conversationGrouping}`;

  const selectedIds = useMemo<ReadonlySet<string>>(
    () => (scopedSelectedIds.scopeKey === scopeKey ? scopedSelectedIds.ids : new Set()),
    [scopeKey, scopedSelectedIds],
  );
  const optimisticRemovedIds = useMemo<ReadonlySet<string>>(
    () =>
      scopedOptimisticRemoved.scopeKey === scopeKey
        ? scopedOptimisticRemoved.ids
        : new Set(),
    [scopeKey, scopedOptimisticRemoved],
  );
  const optimisticPatches = useMemo<Readonly<Record<string, OptimisticRowPatch>>>(
    () =>
      scopedOptimisticPatches.scopeKey === scopeKey ? scopedOptimisticPatches.patches : {},
    [scopeKey, scopedOptimisticPatches],
  );

  const setSelectedIds = useCallback(
    (
      updater:
        | ReadonlySet<string>
        | ((prev: ReadonlySet<string>) => ReadonlySet<string>),
    ) => {
      setScopedSelectedIds((prev) => {
        const base = prev.scopeKey === scopeKey ? prev.ids : new Set<string>();
        const next = typeof updater === 'function' ? updater(base) : updater;
        return { scopeKey, ids: next };
      });
    },
    [scopeKey],
  );

  const setOptimisticRemovedIds = useCallback(
    (
      updater:
        | ReadonlySet<string>
        | ((prev: ReadonlySet<string>) => ReadonlySet<string>),
    ) => {
      setScopedOptimisticRemoved((prev) => {
        const base = prev.scopeKey === scopeKey ? prev.ids : new Set<string>();
        const next = typeof updater === 'function' ? updater(base) : updater;
        return { scopeKey, ids: next };
      });
    },
    [scopeKey],
  );

  const setOptimisticPatches = useCallback(
    (
      updater:
        | Readonly<Record<string, OptimisticRowPatch>>
        | ((
            prev: Readonly<Record<string, OptimisticRowPatch>>,
          ) => Readonly<Record<string, OptimisticRowPatch>>),
    ) => {
      setScopedOptimisticPatches((prev) => {
        const base = prev.scopeKey === scopeKey ? prev.patches : {};
        const next = typeof updater === 'function' ? updater(base) : updater;
        return { scopeKey, patches: next };
      });
    },
    [scopeKey],
  );

  const visibleItems = useMemo<readonly EmailListItem[]>(() => {
    const pages = listQuery.data?.pages ?? [];
    const out: EmailListItem[] = [];
    const seen = new Set<string>();
    for (const page of pages) {
      for (const row of page.items) {
        if (seen.has(row.id) || optimisticRemovedIds.has(row.id)) {
          continue;
        }
        seen.add(row.id);
        const patch = optimisticPatches[row.id];
        out.push(patch ? { ...row, ...patch } : row);
      }
    }
    return out;
  }, [listQuery.data?.pages, optimisticPatches, optimisticRemovedIds]);

  const remoteImageAllowlist = useMemo(() => {
    const set = new Set<string>();
    for (const entry of remoteImageSendersQuery.data ?? []) {
      if (entry.address) {
        set.add(entry.address.trim().toLowerCase());
      }
    }
    return set;
  }, [remoteImageSendersQuery.data]);

  const senderPhotoBatchKey = useMemo(
    () =>
      visibleItems
        .slice(0, 100)
        .map((i) => `${i.latestMessageId}:${i.from?.address ?? ''}`)
        .join('|'),
    [visibleItems],
  );

  const senderPhotosQuery = useQuery({
    queryKey: MAIL_QUERY_KEYS.senderPhotos(senderPhotoBatchKey),
    enabled: Boolean(apiClient) && showAvatars && visibleItems.length > 0,
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return new Map();
      }
      return lookupMailSenderPhotosBatch(apiClient, visibleItems, signal);
    },
  });

  const selectedItem = useMemo(() => {
    if (selectedItemId) {
      const exact = visibleItems.find((i) => i.id === selectedItemId);
      if (exact) {
        return exact;
      }
      // Never silently fall back to visibleItems[0] when an explicit selection or
      // promoted deep link is not on the current list page.
      return null;
    }
    return visibleItems[0] ?? null;
  }, [selectedItemId, visibleItems]);

  const headerTitle = useMemo(
    () => selectionTitle(activeSelection, folders, views),
    [activeSelection, folders, views],
  );

  const handleToggleDrawer = useCallback(() => {
    setDrawerOpen((prev) => !prev);
  }, []);

  const headerSlot = useMemo<ShellHeaderSlotConfig>(
    () => ({
      title: (
        <AppDrawerTitleTrigger
          testID="email-drawer-toggle"
          title={headerTitle}
          open={drawerOpen}
          onPress={handleToggleDrawer}
          accessibilityLabel={`Mailbox: ${headerTitle}`}
        />
      ),
      rightActions: (
        <ShellHeaderNewButton
          testID="email-compose-button"
          accessibilityLabel="Compose new email"
          onPress={() => openComposer({ mode: 'new', source: 'email' })}
        />
      ),
      hasAttachedStrip: false,
    }),
    [drawerOpen, handleToggleDrawer, headerTitle],
  );

  useShellHeaderSlot('email', headerSlot);

  const handleRefreshMail = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
  }, [queryClient]);

  const { refreshControl } = usePullToRefresh({
    testID: 'email-refresh-control',
    onRefresh: handleRefreshMail,
  });

  const handleSelectMailbox = useCallback(
    (next: MailSelection) => {
      setPickedSelection(next);
      setDetailOpen(false);
      setSelectedIds(new Set());
      if (drawerMode === 'overlay') {
        setDrawerOpen(false);
      }
    },
    [drawerMode, setSelectedIds],
  );

  const applyTriageToItems = useCallback(
    async (
      targets: readonly EmailListItem[],
      actionKind: MailTriageActionKind,
      extra?: {
        readonly destinationFolderId?: string;
        readonly wakeAt?: string;
        readonly skipArchiveCheck?: boolean;
        readonly suppressToast?: boolean;
      },
    ) => {
      if (targets.length === 0) {
        return;
      }

      // If archiving online in an account with no Archive folder, offer to create it first.
      if (
        actionKind === 'archive' &&
        !extra?.skipArchiveCheck &&
        !isOffline &&
        apiClient &&
        folders.length > 0
      ) {
        const missingIds = [
          ...new Set(
            targets
              .map((t) => t.accountId)
              .filter((acctId) => Boolean(acctId) && !accountHasArchiveFolder(folders, acctId)),
          ),
        ];
        if (missingIds.length > 0) {
          setCreateArchivePrompt({ targets, missingAccountIds: missingIds, extra });
          return;
        }
      }
      // Snapshot ALL thread message_ids in grouped mode (from query cache or conversation endpoint)
      // rather than acting only on latest_message_id.
      const resolvedMessageIdSet = new Set<string>();
      for (const target of targets) {
        let ids: readonly string[] = target.messageIds;
        if (target.mode === 'grouped' && target.messageCount > ids.length && target.threadId) {
          const cachedConv = queryClient.getQueryData<{
            readonly messages?: readonly { readonly id: string }[];
          }>(MAIL_QUERY_KEYS.conversation(target.threadId));
          if (cachedConv?.messages && cachedConv.messages.length > 0) {
            ids = cachedConv.messages.map((m) => m.id);
          } else if (!isOffline && apiClient) {
            try {
              const res = await apiClient.GET('/api/v1/mail/conversations/{id}', {
                params: { path: { id: target.threadId } },
              });
              const fetchedMsgs = res.data?.messages;
              if (res.response.ok && fetchedMsgs && fetchedMsgs.length > 0) {
                ids = fetchedMsgs.map((m) => m.id);
              }
            } catch {
              // Fall back to known messageIds if conversation fetch fails.
            }
          }
        }
        for (const id of ids) {
          if (id) {
            resolvedMessageIdSet.add(id);
          }
        }
      }
      const messageIds = [...resolvedMessageIdSet];
      const result = await executeMailTriageAction({
        actionKind,
        messageIds,
        destinationFolderId: extra?.destinationFolderId,
        wakeAt: extra?.wakeAt,
        displayLabel:
          targets.length === 1 ? targets[0]!.subject : `${targets.length} messages`,
        isOffline,
        queueEngine,
        apiClient,
      });

      if (result.status === 'offline_blocked' || result.status === 'error') {
        setStatusBanner(result.message);
        return;
      }

      // Apply immediate optimistic list update
      const removingActions = new Set<MailTriageActionKind>([
        'archive',
        'trash',
        'delete',
        'spam',
        'not_spam',
        'move_to_inbox',
        'move',
        'snooze',
      ]);
      if (removingActions.has(actionKind)) {
        const removedSet = new Set(targets.map((t) => t.id));
        setOptimisticRemovedIds((prev) => {
          const next = new Set(prev);
          for (const target of targets) {
            next.add(target.id);
          }
          return next;
        });
        if (selectedItemId && removedSet.has(selectedItemId)) {
          setSelectedItemId(null);
          setExplicitDetailTarget(null);
          if (layout.isPhone || layout.windowWidth < 768) {
            setDetailOpen(false);
          }
        }
      } else {
        setOptimisticPatches((prev) => {
          const next = { ...prev };
          for (const target of targets) {
            const cur = next[target.id] ?? {};
            if (actionKind === 'mark_read') {
              next[target.id] = { ...cur, isRead: true };
            } else if (actionKind === 'mark_unread') {
              next[target.id] = { ...cur, isRead: false };
            } else if (actionKind === 'pin') {
              next[target.id] = { ...cur, isPinned: true };
            } else if (actionKind === 'unpin') {
              next[target.id] = { ...cur, isPinned: false };
            } else if (actionKind === 'star') {
              next[target.id] = { ...cur, isFlagged: true };
            } else if (actionKind === 'unstar') {
              next[target.id] = { ...cur, isFlagged: false };
            }
          }
          return next;
        });
      }

      if (result.status === 'queued' && isOffline) {
        showActionToast({
          message: `${formatMailActionToastLabel(actionKind, targets.length)} · Saved offline`,
        });
      } else if (!extra?.suppressToast) {
        const undoKind = undoKindForMailAction(actionKind);
        showActionToast({
          message: formatMailActionToastLabel(actionKind, targets.length),
          ...(undoKind ? { undoAction: undoKind, undoTargets: targets } : {}),
        });
      }
      void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
    },
    [
      apiClient,
      folders,
      isOffline,
      layout.isPhone,
      layout.windowWidth,
      queryClient,
      queueEngine,
      selectedItemId,
      setOptimisticPatches,
      setOptimisticRemovedIds,
      showActionToast,
    ],
  );

  const handleConfirmCreateArchive = useCallback(async () => {
    if (!createArchivePrompt || !apiClient) {
      return;
    }
    setCreateArchiveBusy(true);
    try {
      for (const accountId of createArchivePrompt.missingAccountIds) {
        await ensureArchiveFolderForAccount(apiClient, accountId, folders);
      }
      await queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.folders });
      const { targets, extra } = createArchivePrompt;
      setCreateArchivePrompt(null);
      await applyTriageToItems(targets, 'archive', {
        ...extra,
        skipArchiveCheck: true,
      });
    } catch (err) {
      setStatusBanner(err instanceof Error ? err.message : 'Could not create Archive folder.');
      setCreateArchivePrompt(null);
    } finally {
      setCreateArchiveBusy(false);
    }
  }, [apiClient, applyTriageToItems, createArchivePrompt, folders, queryClient]);

  const handleUndoToast = useCallback(() => {
    if (!actionToast?.undoAction || !actionToast.undoTargets) {
      return;
    }
    const { undoAction, undoTargets } = actionToast;
    setActionToast(null);
    const undoIds = new Set(undoTargets.map((t) => t.id));
    setOptimisticRemovedIds((prev) => {
      const next = new Set(prev);
      for (const id of undoIds) {
        next.delete(id);
      }
      return next;
    });
    void applyTriageToItems(undoTargets, undoAction, { suppressToast: true });
  }, [actionToast, applyTriageToItems, setOptimisticRemovedIds]);

  const handleDiscardDraftItem = useCallback(
    async (draftItem: MailDraftsViewItem) => {
      if (!apiClient || isOffline) {
        setStatusBanner('Connect to discard drafts.');
        return;
      }
      try {
        if (draftItem.kind === 'draft') {
          const res = await apiClient.DELETE('/api/v1/mail/drafts/{id}', {
            params: { path: { id: draftItem.id } },
          });
          if (!res.response.ok && res.response.status !== 404) {
            throw new Error(`Could not discard draft (${res.response.status}).`);
          }
          showActionToast({ message: 'Discarded draft' });
        } else {
          const res = await executeMailTriageAction({
            actionKind: 'trash',
            messageIds: [draftItem.id],
            displayLabel: draftItem.subject || '(No subject)',
            isOffline,
            queueEngine,
            apiClient,
          });
          if (res.status === 'error' || res.status === 'offline_blocked') {
            setStatusBanner(res.message);
            return;
          }
          showActionToast({ message: 'Moved draft to Trash' });
        }
        void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
      } catch (err) {
        setStatusBanner(err instanceof Error ? err.message : 'Could not discard draft.');
      }
    },
    [apiClient, isOffline, queryClient, queueEngine, showActionToast],
  );

  const handleSelectItem = useCallback(
    (item: EmailListItem) => {
      setSelectedItemId(item.id);
      setExplicitDetailTarget(null);
      setDetailOpen(true);
      if (cacheStore) {
        const itemId = item.mode === 'grouped' ? item.threadId : item.latestMessageId;
        const canonicalPath =
          item.mode === 'grouped'
            ? `/mail/threads/${encodeURIComponent(item.threadId)}`
            : `/mail/messages/${encodeURIComponent(item.latestMessageId)}`;
        void recordRecentOpenedItem(cacheStore, {
          pillar: 'mail',
          itemId,
          route: canonicalPath,
          title: item.subject || '(No subject)',
          subtitle: item.from?.name || item.from?.address || '',
        }).catch(() => undefined);
      }
    },
    [cacheStore],
  );

  const handleToggleCheck = useCallback(
    (item: EmailListItem) => {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(item.id)) {
          next.delete(item.id);
        } else {
          next.add(item.id);
        }
        return next;
      });
    },
    [setSelectedIds],
  );

  const handleLongPressItem = useCallback(
    (item: EmailListItem) => {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.add(item.id);
        return next;
      });
    },
    [setSelectedIds],
  );

  const handleExecuteSwipeAction = useCallback(
    (item: EmailListItem, action: ResolvedSwipeAction) => {
      void applyTriageToItems([item], action.actionKind);
    },
    [applyTriageToItems],
  );

  const handleBulkAction = useCallback(
    (
      actionKind: MailTriageActionKind,
      extra?: {
        readonly destinationFolderId?: string;
        readonly wakeAt?: string;
        readonly targetItem?: EmailListItem;
      },
    ) => {
      const targets = extra?.targetItem
        ? [extra.targetItem]
        : visibleItems.filter((item) => selectedIds.has(item.id));
      void applyTriageToItems(targets, actionKind, extra).then(() => {
        if (!extra?.targetItem) {
          setSelectedIds(new Set());
        }
      });
    },
    [applyTriageToItems, selectedIds, setSelectedIds, visibleItems],
  );

  const handleApplyViewOverride = useCallback(
    (viewId: string, action: 'manual_add' | 'manual_remove', messageIds: readonly string[]) => {
      if (!apiClient || messageIds.length === 0) {
        return;
      }
      void applyMailViewManualOverride(apiClient, { viewId, action, messageIds })
        .then(() => {
          setSelectedIds(new Set());
          setStatusBanner(
            action === 'manual_add' ? 'Added to Mail View.' : 'Removed from Mail View.',
          );
          void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
        })
        .catch((err) => {
          setStatusBanner(err instanceof Error ? err.message : 'Could not update Mail View.');
        });
    },
    [apiClient, queryClient, setSelectedIds],
  );

  const handleCancelWaitingToSend = useCallback(
    (recordId: string) => {
      if (!queueEngine) {
        return;
      }
      void queueEngine.discardItem(recordId).then(() => {
        setStatusBanner('Cancelled queued send.');
      });
    },
    [queueEngine],
  );

  const handleEditWaitingToSend = useCallback(
    (item: WaitingToSendItemSummary) => {
      // Extract the durable draft payload from Pending Changes BEFORE opening composer;
      // MailComposerHost cancels the queued send only after hydrating the full draft.
      const sendRecord = queueSnapshot.items.find((r) => r.id === item.recordId);
      const createRecord = item.localDraftId
        ? queueSnapshot.items.find(
            (r) =>
              r.action === MAIL_PENDING_ACTIONS.DRAFT_CREATE &&
              r.entityId === item.localDraftId,
          )
        : undefined;
      const sendPayload =
        sendRecord?.payload && typeof sendRecord.payload === 'object'
          ? (sendRecord.payload as Record<string, unknown>)
          : undefined;
      const createPayload =
        createRecord?.payload && typeof createRecord.payload === 'object'
          ? (createRecord.payload as Record<string, unknown>)
          : undefined;
      const localDraftPayload =
        (sendPayload?.draftForStagedFlush as Record<string, unknown> | undefined) ??
        (createPayload?.draft as Record<string, unknown> | undefined);

      openComposer({
        mode: 'draft',
        ...(item.localDraftId
          ? {
              localDraftId: item.localDraftId,
              pendingSendChangeId: item.recordId,
              localDraftPayload,
            }
          : {
              draftId: item.serverDraftId ?? undefined,
            }),
        subject: item.subject,
        source: 'draft',
      });
    },
    [queueSnapshot.items],
  );

  const handleConfirmExpiredWaitingToSend = useCallback(
    (recordId: string) => {
      if (!queueEngine) {
        return;
      }
      void confirmExpiredQueuedSend(queueEngine, recordId)
        .then(() => queueEngine.flush({ ignoreBackoff: true }))
        .then(() => {
          setStatusBanner('Confirmed — sending queued email.');
        })
        .catch((err) => {
          setStatusBanner(err instanceof Error ? err.message : 'Could not confirm send.');
        });
    },
    [queueEngine],
  );

  const handleConfirmCalendarWaitingToSend = useCallback(
    (recordId: string) => {
      if (!queueEngine) {
        return;
      }
      void confirmForegroundCalendarInviteSend(queueEngine, recordId, () => 'foreground')
        .then(() => queueEngine.flush({ ignoreBackoff: true }))
        .then(() => {
          setStatusBanner('Confirmed — sending calendar invite email.');
        })
        .catch((err) => {
          setStatusBanner(err instanceof Error ? err.message : 'Could not confirm invite send.');
        });
    },
    [queueEngine],
  );

  const snoozedCount = syncedPrefs.conversationGrouping
    ? (snoozeCountsQuery.data?.conversation_count ?? 0)
    : (snoozeCountsQuery.data?.message_count ?? 0);

  const drawerContent = (
    <EmailDrawerContent
      selection={activeSelection}
      accounts={accounts}
      folders={folders}
      views={views}
      hiddenViews={syncedPrefs.hiddenViews}
      grouping={syncedPrefs.conversationGrouping}
      badgeMode={badgeMode}
      followUpsDueCount={followUpCountsQuery.data?.due_count ?? 0}
      snoozedCount={snoozedCount}
      scheduledCount={scheduledQuery.data?.total_count ?? 0}
      draftsCount={draftsViewQuery.data?.total_count ?? 0}
      serverOutboxCount={(outboxQuery.data ?? []).length}
      waitingToSendCount={waitingToSendItems.length}
      waitingToSendExpiredCount={waitingToSendExpiredCount}
      isOffline={isOffline}
      instanceUrl={instanceUrl}
      onSelect={handleSelectMailbox}
      onCreateFolder={async (input) => {
        if (!apiClient) {
          return;
        }
        await createCustomMailFolder(apiClient, input);
        await queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.folders });
      }}
      onRenameFolder={async (folderId, name) => {
        if (!apiClient) {
          return;
        }
        await renameCustomMailFolder(apiClient, folderId, name);
        await queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.folders });
      }}
      onDeleteFolder={async (folderId) => {
        if (!apiClient) {
          return;
        }
        await deleteCustomMailFolder(apiClient, folderId);
        await queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.folders });
      }}
      onEmptyFolder={async (folderId) => {
        if (!apiClient) {
          return;
        }
        await emptyTrashOrSpamFolder(apiClient, folderId, isOffline);
        await queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
      }}
      onOpenWebReconnect={(url) => {
        void openWebBrowser(url);
      }}
    />
  );

  const listPane = (
    <EmailListPane
      selection={activeSelection}
      items={visibleItems}
      accounts={accounts}
      folders={folders}
      views={views}
      draftsViewItems={draftsViewQuery.data?.items ?? []}
      scheduledItems={scheduledQuery.data?.items ?? []}
      serverOutboxItems={outboxQuery.data ?? []}
      followUpsDue={followUpsQuery.data?.due ?? []}
      followUpsWaiting={followUpsQuery.data?.waiting ?? []}
      waitingToSendItems={waitingToSendItems}
      senderPhotos={senderPhotosQuery.data}
      remoteImageAllowlist={remoteImageAllowlist}
      instanceUrl={instanceUrl}
      selectedItemId={selectedItem?.id ?? null}
      selectedIds={selectedIds}
      sort={sort}
      rowDensity={rowDensity}
      showAvatars={showAvatars}
      swipeLeftConfig={syncedPrefs.swipeLeft}
      swipeRightConfig={syncedPrefs.swipeRight}
      isOffline={isOffline}
      isLoading={listQuery.isPending && visibleItems.length === 0}
      hasMore={Boolean(listQuery.hasNextPage)}
      statusBanner={statusBanner}
      refreshControl={refreshControl}
      now={now}
      weekStart={
        prefsQuery.data?.calendar_week_start === 'monday' ? 'monday' : 'sunday'
      }
      timeZone={prefsQuery.data?.calendar_timezone || undefined}
      onLoadMore={() => {
        if (listQuery.hasNextPage && !listQuery.isFetchingNextPage) {
          void listQuery.fetchNextPage();
        }
      }}
      onSelectItem={handleSelectItem}
      onToggleCheck={handleToggleCheck}
      onLongPressItem={handleLongPressItem}
      onClearSelection={() => setSelectedIds(new Set())}
      onSelectAll={() => setSelectedIds(new Set(visibleItems.map((i) => i.id)))}
      onOpenDraft={(draftId, accountId) =>
        openComposer({ mode: 'draft', draftId, accountId, source: 'draft' })
      }
      onDiscardDraftItem={(draftItem) => void handleDiscardDraftItem(draftItem)}
      onOpenFollowUp={(followUp) => {
        if (followUp.thread_id) {
          setSelectedItemId(followUp.thread_id);
          setExplicitDetailTarget({
            id: followUp.thread_id,
            mode: 'grouped',
            threadId: followUp.thread_id,
            messageId: followUp.sent_message_id || undefined,
          });
          setDetailOpen(true);
        } else if (followUp.sent_message_id) {
          setSelectedItemId(followUp.sent_message_id);
          setExplicitDetailTarget({
            id: followUp.sent_message_id,
            mode: 'flat',
            messageId: followUp.sent_message_id,
          });
          setDetailOpen(true);
        } else {
          setStatusBanner('Sent message is still syncing to your account.');
        }
      }}
      onOpenScheduled={(outboxItem) => {
        if (outboxItem.calendar) {
          setStatusBanner('Calendar invitation sends cannot be edited as drafts.');
          return;
        }
        if (isOffline || !apiClient) {
          setStatusBanner('Connect to edit or cancel scheduled messages.');
          return;
        }
        void apiClient
          .POST('/api/v1/mail/outbox/{id}/undo', {
            params: { path: { id: outboxItem.id } },
          })
          .then((res) => {
            if (res.response.ok && res.data?.id) {
              void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
              openComposer({
                mode: 'draft',
                draftId: res.data.id,
                accountId: res.data.account_id,
                source: 'draft',
              });
            } else {
              setStatusBanner('This scheduled message can no longer be edited.');
            }
          })
          .catch(() => {
            setStatusBanner('Could not reopen scheduled message.');
          });
      }}
      onOpenOutbox={(outboxItem) => {
        if (outboxItem.calendar) {
          setStatusBanner('Calendar invitation is waiting in Outbox.');
          return;
        }
        if (isOffline || !apiClient) {
          setStatusBanner('Connect to inspect or cancel server Outbox messages.');
          return;
        }
        void apiClient
          .POST('/api/v1/mail/outbox/{id}/undo', {
            params: { path: { id: outboxItem.id } },
          })
          .then((res) => {
            if (res.response.ok && res.data?.id) {
              void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
              openComposer({
                mode: 'draft',
                draftId: res.data.id,
                accountId: res.data.account_id,
                source: 'draft',
              });
            } else {
              setStatusBanner(outboxItem.last_error || `Outbox status: ${outboxItem.status}`);
            }
          })
          .catch(() => {
            setStatusBanner(outboxItem.last_error || `Outbox status: ${outboxItem.status}`);
          });
      }}
      onExecuteSwipeAction={handleExecuteSwipeAction}
      onBulkAction={handleBulkAction}
      onApplyViewOverride={handleApplyViewOverride}
      onOpenWaitingToSend={() => handleSelectMailbox({ kind: 'waiting_to_send' })}
      onCancelWaitingToSend={handleCancelWaitingToSend}
      onEditWaitingToSend={handleEditWaitingToSend}
      onConfirmExpiredWaitingToSend={handleConfirmExpiredWaitingToSend}
      onConfirmCalendarWaitingToSend={handleConfirmCalendarWaitingToSend}
      onCompleteFollowUp={(followUpId) => {
        if (!apiClient) {
          return;
        }
        void apiClient
          .POST('/api/v1/mail/follow-ups/{id}/done', {
            params: { path: { id: followUpId } },
          })
          .then(() => queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root }));
      }}
      onCancelFollowUp={(followUpId) => {
        if (!apiClient) {
          return;
        }
        void apiClient
          .DELETE('/api/v1/mail/follow-ups/{id}', {
            params: { path: { id: followUpId } },
          })
          .then(() => queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root }));
      }}
      onOpenWebReconnect={(url) => {
        void openWebBrowser(url);
      }}
      onDismissStatusBanner={() => setStatusBanner(null)}
    />
  );

  const emptyDetail = (
    <View testID="email-empty-detail" style={[styles.emptyDetail, { padding: spacing.xxl }]}>
      <Mail size={26} color={colors.textMuted} strokeWidth={1.6} />
      <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
        Select a message
      </Text>
      <Text style={[typography.secondary, styles.emptyCopy, { color: colors.textSecondary }]}>
        Choose an item from the list to read it.
      </Text>
    </View>
  );

  const activeFolderRole = useMemo(
    () => resolveFolderRole(activeSelection, folders),
    [activeSelection, folders],
  );
  const dateTimePrefs = useMemo(
    () => (prefsQuery.data ? calendarDateTimePrefsFromServer(prefsQuery.data) : undefined),
    [prefsQuery.data],
  );

  const hasActiveDetail = Boolean(selectedItem || explicitDetailTarget);
  const isPhoneLayout = layout.isPhone || layout.windowWidth < 768;

  const detailPane = selectedItem
    ? renderDetailPane
      ? renderDetailPane(selectedItem)
      : (
          <EmailThreadView
            mode={selectedItem.mode}
            threadId={selectedItem.threadId}
            messageId={selectedItem.latestMessageId}
            item={selectedItem}
            folderRole={activeFolderRole}
            accounts={accounts}
            folders={folders}
            views={views}
            mailInviteCalendarId={prefsQuery.data?.mail_invite_calendar_id ?? null}
            calendarDefaultId={prefsQuery.data?.calendar_default_id ?? null}
            dateTimePrefs={dateTimePrefs}
            markReadDelay={syncedPrefs.markReadDelay}
            registerPhoneBottomBar={detailOpen && isPhoneLayout}
            apiClient={apiClient}
            queueEngine={queueEngine}
            cacheStore={cacheStore}
            instanceUrl={instanceUrl}
            isOffline={isOffline}
            onTriageAction={(actionKind, extra) => {
              const target =
                extra?.messageIds && extra.messageIds.length > 0
                  ? { ...selectedItem, messageIds: extra.messageIds }
                  : selectedItem;
              return applyTriageToItems([target], actionKind, extra);
            }}
            onApplyViewOverride={(viewId, action, msgIds) =>
              handleApplyViewOverride(viewId, action, msgIds)
            }
            now={now}
          />
        )
    : explicitDetailTarget
      ? (
          <EmailThreadView
            mode={explicitDetailTarget.mode}
            threadId={explicitDetailTarget.threadId}
            messageId={explicitDetailTarget.messageId}
            folderRole={activeFolderRole}
            accounts={accounts}
            folders={folders}
            views={views}
            mailInviteCalendarId={prefsQuery.data?.mail_invite_calendar_id ?? null}
            calendarDefaultId={prefsQuery.data?.calendar_default_id ?? null}
            dateTimePrefs={dateTimePrefs}
            markReadDelay={syncedPrefs.markReadDelay}
            registerPhoneBottomBar={detailOpen && isPhoneLayout}
            apiClient={apiClient}
            queueEngine={queueEngine}
            cacheStore={cacheStore}
            instanceUrl={instanceUrl}
            isOffline={isOffline}
            onApplyViewOverride={(viewId, action, msgIds) =>
              handleApplyViewOverride(viewId, action, msgIds)
            }
            now={now}
          />
        )
      : emptyDetail;

  const archiveAccountNames = useMemo(() => {
    if (!createArchivePrompt) {
      return '';
    }
    return createArchivePrompt.missingAccountIds
      .map((id) => {
        const acct = accounts.find((a) => a.id === id);
        return acct?.name || acct?.email || 'this account';
      })
      .join(', ');
  }, [accounts, createArchivePrompt]);

  return (
    <View style={styles.root}>
      <AppDrawer
        testID="email-app-drawer"
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        title="Mail"
        drawerContent={drawerContent}
      >
        <TwoPaneLayout
          testID="email-screen"
          listPane={listPane}
          detailPane={detailPane}
          emptyDetail={emptyDetail}
          hasSelection={hasActiveDetail}
          isDetailOpen={detailOpen}
          onBack={() => setDetailOpen(false)}
          backLabel={`Back to ${headerTitle}`}
        />
      </AppDrawer>

      {actionToast ? (
        <View
          testID="email-action-toast"
          accessibilityRole="alert"
          style={[
            styles.actionToast,
            {
              backgroundColor: colors.bgElevated,
              borderColor: colors.borderStrong,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[typography.secondary, styles.actionToastText, { color: colors.textPrimary }]}
          >
            {actionToast.message}
          </Text>
          {actionToast.undoAction ? (
            <Pressable
              testID="email-action-toast-undo"
              onPress={handleUndoToast}
              accessibilityRole="button"
              accessibilityLabel="Undo"
              style={({ pressed }) => [
                styles.toastUndoBtn,
                {
                  backgroundColor: pressed ? colors.bgHover : colors.selectionBg,
                  borderColor: colors.selectionBorder,
                },
              ]}
            >
              <RotateCcw size={13} color={colors.accentText} strokeWidth={2} />
              <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                Undo
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            testID="email-action-toast-dismiss"
            onPress={() => setActionToast(null)}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Dismiss"
          >
            <X size={15} color={colors.textMuted} strokeWidth={1.9} />
          </Pressable>
        </View>
      ) : null}

      <Modal
        visible={createArchivePrompt !== null}
        transparent
        animationType="fade"
        onRequestClose={() => {
          if (!createArchiveBusy) {
            setCreateArchivePrompt(null);
          }
        }}
      >
        <View style={[styles.dialogBackdrop, { backgroundColor: colors.overlayScrim }]}>
          <View
            testID="email-create-archive-dialog"
            style={[
              styles.dialogCard,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderStrong,
              },
            ]}
          >
            <Text style={[typography.heading, { color: colors.textPrimary }]}>
              Create Archive folder?
            </Text>
            <Text style={[typography.body, { color: colors.textSecondary }]}>
              {`${archiveAccountNames} doesn’t have an Archive folder yet. Create “Archive” and move ${
                createArchivePrompt && createArchivePrompt.targets.length > 1
                  ? `these ${createArchivePrompt.targets.length} messages`
                  : 'this message'
              } there now?`}
            </Text>
            <View style={styles.dialogActions}>
              <Pressable
                testID="email-create-archive-cancel"
                disabled={createArchiveBusy}
                onPress={() => setCreateArchivePrompt(null)}
                accessibilityRole="button"
                accessibilityLabel="Cancel"
                style={[
                  styles.dialogBtn,
                  { borderColor: colors.borderHairline, backgroundColor: colors.bgSubtle },
                ]}
              >
                <Text style={[typography.caption, { color: colors.textPrimary }]}>Cancel</Text>
              </Pressable>
              <Pressable
                testID="email-create-archive-confirm"
                disabled={createArchiveBusy}
                onPress={() => void handleConfirmCreateArchive()}
                accessibilityRole="button"
                accessibilityLabel="Create Archive"
                style={[
                  styles.dialogBtn,
                  {
                    borderColor: colors.accent,
                    backgroundColor: colors.accent,
                    opacity: createArchiveBusy ? 0.6 : 1,
                  },
                ]}
              >
                <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
                  {createArchiveBusy ? 'Creating…' : 'Create Archive'}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

/**
 * Outpost Mobile Wave 1 live Email screen:
 * - Virtualized `SectionList`/`FlatList` (no eager ScrollView maps or per-row PanResponder)
 * - Grouped conversations vs. flat mode honoring synced `mail_conversation_grouping`
 * - Shared `#1085` `AppDrawer` with unified views, distinct server Outbox vs. local
 *   `"Waiting to send"`, collapsible `Views`, and per-account folder trees
 * - Configurable two-sided swipes + Gmail-style multi-select bulk bar
 * - On-device FTS5 hydration + tablet 2-pane framing across all 3 Surface styles.
 */
export function EmailScreen(props: EmailScreenProps = {}) {
  const enclosingClient = useContext(QueryClientContext);
  const [fallbackClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      }),
  );
  useEffect(() => {
    return () => {
      fallbackClient.clear();
    };
  }, [fallbackClient]);
  const activeClient = props.queryClient ?? enclosingClient ?? fallbackClient;

  if (!enclosingClient) {
    return (
      <QueryClientProvider client={activeClient}>
        <EmailScreenInner {...props} queryClient={activeClient} />
      </QueryClientProvider>
    );
  }
  return <EmailScreenInner {...props} queryClient={activeClient} />;
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  emptyDetail: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  emptyCopy: {
    textAlign: 'center',
  },
  actionToast: {
    position: 'absolute',
    left: 16,
    right: 16,
    bottom: 14,
    zIndex: 55,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  actionToastText: {
    flex: 1,
    minWidth: 0,
  },
  toastUndoBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  dialogBackdrop: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  dialogCard: {
    width: '100%',
    maxWidth: 360,
    borderWidth: 1,
    borderRadius: 12,
    padding: 18,
    gap: 12,
  },
  dialogActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
    marginTop: 4,
  },
  dialogBtn: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
});
