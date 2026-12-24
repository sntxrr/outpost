import type { OutpostApiClient } from '@outpost/api-client';
import {
  keepPreviousData,
  onlineManager,
  QueryClient,
  QueryClientContext,
  QueryClientProvider,
  useInfiniteQuery,
  useQuery,
  type InfiniteData,
} from '@tanstack/react-query';
import * as Print from 'expo-print';
import { Mail } from 'lucide-react-native';
import React, {
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  Platform,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import {
  CALENDARS_QUERY_KEY,
  calendarDateTimePrefsFromServer,
  fetchCalendars,
} from '@/calendar-primitives';
import {
  useOptionalCoreRuntime,
  useOptionalMobileRuntime,
  usePullToRefresh,
  type PullToRefreshUpstreamSyncContext,
} from '@/core';
import {
  createMailHtmlOfflineCache,
  fetchAndPrepareMailHtml,
  prepareMailHtmlDocument,
  type MailMessageHtmlResource,
  type PreparedMailHtml,
} from '@/mail';
import {
  AppDrawer,
  AppDrawerTitleTrigger,
  ShellHeaderNewButton,
  openComposer,
  openSystemBrowserUrl,
  resolveAppDrawerMode,
  useIsShellRouteActive,
  useOpenExternalLink,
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
import { AddToTasksSheet } from '@/screens/tasks/AddToTasksSheet';
import {
  prepareMailAddToCalendarSeed,
  type MailCalendarQuickSeed,
} from '@/screens/tasks/cross-app-helpers';
import { recordRecentOpenedItem, type CacheStore } from '@/storage';
import { setMailTabFocused } from '@/sync';
import {
  ConfirmSheet,
  TwoPaneLayout,
  showOfflineDeleteToast,
  showToast,
  showTrashToast,
} from '@/surfaces';
import type { CapabilitySource } from '@/auth/capabilities';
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
  buildPrintableHtml,
  registerEmailOverlayDetailRenderers,
} from './EmailThreadView';
import { useMailPreferences } from './mail-preferences';
import {
  CACHE_MAIL_CURSOR_PREFIX,
  EMPTY_SENDER_PHOTOS,
  accountHasArchiveFolder,
  applyMailViewManualOverride,
  buildOwnMailAddressSet,
  buildSenderPhotoBatchKey,
  buildSenderPhotoTargetsForMailItems,
  createCustomMailFolder,
  defaultMailSelection,
  deleteCustomMailFolder,
  doesTriageActionRemoveFromSelection,
  emptyTrashOrSpamFolder,
  ensureArchiveFolderForAccount,
  executeMailTriageAction,
  extractWaitingToSendItems,
  fetchMailListPage,
  isCacheMailCursor,
  readCachedMailListPage,
  formatMailActionToastLabel,
  lookupMailSenderPhotosBatch,
  triggerMailUpstreamSync,
  normalizeSenderEmail,
  normalizeSenderPhotoRecord,
  MAIL_QUERY_KEYS,
  renameCustomMailFolder,
  resolveEmailRowCorrespondent,
  resolveFolderRole,
  selectionTitle,
  serializeMailSelection,
  undoKindForMailAction,
  type EmailListItem,
  type MailAccountResource,
  type MailBadgeMode,
  type MailDraftsViewItem,
  type MailFolderResource,
  type MailFollowUpResource,
  type MailListPageResult,
  type MailListSort,
  type MailOutboxResource,
  type MailSelection,
  type MailTriageActionKind,
  type MailViewResource,
  type ResolvedSwipeAction,
  type WaitingToSendItemSummary,
} from './mail-queries';

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_OPTIMISTIC_PATCHES: Readonly<Record<string, OptimisticRowPatch>> = {};
const EMPTY_ACCOUNTS: readonly MailAccountResource[] = [];
const EMPTY_FOLDERS: readonly MailFolderResource[] = [];
const EMPTY_VIEWS: readonly MailViewResource[] = [];
const EMPTY_DRAFTS_VIEW_ITEMS: readonly MailDraftsViewItem[] = [];
const EMPTY_OUTBOX_ITEMS: readonly MailOutboxResource[] = [];
const EMPTY_FOLLOW_UP_ITEMS: readonly MailFollowUpResource[] = [];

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

const defaultOpenWebBrowser = openSystemBrowserUrl;

const LazyCalendarCreateEventSheet = React.lazy(async () => {
  try {
    const mod = await import('@/screens/calendar/CalendarCreateEventSheet');
    return { default: mod.CalendarCreateEventSheet };
  } catch {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('@/screens/calendar/CalendarCreateEventSheet') as typeof import('@/screens/calendar/CalendarCreateEventSheet');
    return { default: mod.CalendarCreateEventSheet };
  }
});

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
  /** Optional custom print handler for deterministic tests. */
  readonly onPrint?: (html: string) => Promise<void> | void;
  /** Optional clock override for deterministic tests. */
  readonly now?: Date;
  /** Optional server capabilities override (defaults to signed-in session capabilities). */
  readonly capabilities?: CapabilitySource;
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
  onPrint,
  now,
  capabilities: explicitCapabilities,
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
  const authSession = coreRuntime?.authSession;
  const capabilities =
    explicitCapabilities !== undefined
      ? explicitCapabilities
      : authState?.status === 'signed_in'
        ? authState.capabilities
        : undefined;
  const instanceUrl =
    explicitInstanceUrl !== undefined
      ? explicitInstanceUrl
      : authState?.status === 'signed_in' || authState?.status === 'app_too_old'
        ? authState.instanceUrl
        : null;
  const getAccessToken = useMemo(() => {
    if (!authSession?.getAccessToken) {
      return undefined;
    }
    return async (): Promise<string | null> => {
      const tok = await authSession.getAccessToken();
      return tok ?? null;
    };
  }, [authSession]);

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
  const [rowResetVersions, setRowResetVersions] = useState<Readonly<Record<string, number>>>(
    () => ({}),
  );
  const [createArchivePrompt, setCreateArchivePrompt] = useState<{
    readonly targets: readonly EmailListItem[];
    readonly missingAccountIds: readonly string[];
    readonly extra?: { readonly destinationFolderId?: string; readonly wakeAt?: string };
    readonly clearSelection?: boolean;
  } | null>(null);
  const [createArchiveBusy, setCreateArchiveBusy] = useState(false);
  const [permanentDeletePrompt, setPermanentDeletePrompt] = useState<{
    readonly targets: readonly EmailListItem[];
    readonly extra?: {
      readonly destinationFolderId?: string;
      readonly wakeAt?: string;
      readonly suppressToast?: boolean;
    };
    readonly clearSelection?: boolean;
  } | null>(null);
  const [permanentDeleteBusy, setPermanentDeleteBusy] = useState(false);
  const [singleAddToTasksItem, setSingleAddToTasksItem] = useState<EmailListItem | null>(null);
  const [singleCalendarSeed, setSingleCalendarSeed] = useState<MailCalendarQuickSeed | null>(null);

  // Live ref reading latest `{ apiClient, isOffline }` so async Undo callbacks created
  // while offline always see live reconnected state when invoked later.
  const liveConnectionRef = useRef<{
    readonly apiClient: OutpostApiClient | null;
    readonly isOffline: boolean;
  }>({ apiClient, isOffline });
  useLayoutEffect(() => {
    liveConnectionRef.current = { apiClient, isOffline };
  }, [apiClient, isOffline]);
  const getLiveConnection = useCallback(() => liveConnectionRef.current, []);

  const bumpRowResetVersions = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) {
      return;
    }
    setRowResetVersions((prev) => {
      const next: Record<string, number> = { ...prev };
      for (const id of ids) {
        next[id] = (next[id] ?? 0) + 1;
      }
      return next;
    });
  }, []);

  const isRouteActive = useIsShellRouteActive('email');
  useEffect(() => {
    setMailTabFocused(isRouteActive);
    return () => {
      setMailTabFocused(false);
    };
  }, [isRouteActive]);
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

  const vipsQuery = useQuery({
    queryKey: MAIL_QUERY_KEYS.vips,
    enabled: Boolean(apiClient),
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return { items: [], resolved_emails: [] };
      }
      const res = await apiClient.GET('/api/v1/mail/vips', { signal });
      return res.response.ok && res.data ? res.data : { items: [], resolved_emails: [] };
    },
  });

  const vipEmails = useMemo(() => {
    const set = new Set<string>();
    for (const addr of vipsQuery.data?.resolved_emails ?? []) {
      const norm = normalizeSenderEmail(addr);
      if (norm) {
        set.add(norm);
      }
    }
    for (const entry of vipsQuery.data?.items ?? []) {
      const norm = normalizeSenderEmail(entry.email_address);
      if (norm) {
        set.add(norm);
      }
    }
    return set;
  }, [vipsQuery.data]);

  const findVipIdForEmail = useCallback(
    (email?: string | null): string | null => {
      const norm = normalizeSenderEmail(email);
      if (!norm) {
        return null;
      }
      const match = (vipsQuery.data?.items ?? []).find(
        (vip) =>
          normalizeSenderEmail(vip.email_address) === norm ||
          (vip.emails ?? []).some((e) => normalizeSenderEmail(e) === norm),
      );
      return match?.id ?? null;
    },
    [vipsQuery.data?.items],
  );

  const calendarsQuery = useQuery({
    queryKey: CALENDARS_QUERY_KEY,
    enabled: Boolean(apiClient) && !isOffline,
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return [];
      }
      return fetchCalendars(apiClient, { signal });
    },
  });

  const accounts = accountsQuery.data ?? EMPTY_ACCOUNTS;
  const folders = foldersQuery.data ?? EMPTY_FOLDERS;
  const views = viewsQuery.data ?? EMPTY_VIEWS;

  const rawSelection = useMemo<MailSelection>(() => {
    if (pickedSelection) {
      return pickedSelection;
    }
    return defaultMailSelection(accounts, folders, syncedPrefs.startupAccountId);
  }, [accounts, folders, pickedSelection, syncedPrefs.startupAccountId]);

  // Stabilize selection identity by primitive kind/id so background account/folder refetches
  // do not churn downstream memoized props when the selected mailbox has not changed.
  const rawSelectionKind = rawSelection.kind;
  const rawSelectionId = 'id' in rawSelection ? rawSelection.id : null;
  const activeSelection = useMemo<MailSelection>(() => {
    if (
      rawSelectionKind === 'unified' ||
      rawSelectionKind === 'folder' ||
      rawSelectionKind === 'mail_view'
    ) {
      return { kind: rawSelectionKind, id: rawSelectionId } as MailSelection;
    }
    return { kind: rawSelectionKind };
  }, [rawSelectionId, rawSelectionKind]);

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

  const listQueryKey = useMemo(
    () => MAIL_QUERY_KEYS.list(selectionKey, syncedPrefs.conversationGrouping, sort),
    [selectionKey, sort, syncedPrefs.conversationGrouping],
  );

  const listQuery = useInfiniteQuery<
    MailListPageResult,
    Error,
    InfiniteData<MailListPageResult>,
    ReturnType<typeof MAIL_QUERY_KEYS.list>,
    string | undefined
  >({
    queryKey: listQueryKey,
    // Offline reads come directly from indexed cache.db tables so unvisited folders
    // open instantaneously even when TanStack Query marks the device offline (#1322).
    networkMode: 'always',
    refetchOnReconnect: true,
    enabled: (Boolean(apiClient) || Boolean(cacheStore)) && isStandardListSelection,
    initialPageParam: undefined,
    getNextPageParam: (lastPage, allPages) => {
      if (!lastPage.hasMore || !lastPage.nextCursor) {
        return undefined;
      }
      const currentlyOffline = isOffline || !onlineManager.isOnline();
      if (!currentlyOffline && isCacheMailCursor(lastPage.nextCursor)) {
        // Never send a phone-only `cache:` offset marker to the live server.
        return undefined;
      }
      if (currentlyOffline && !isCacheMailCursor(lastPage.nextCursor)) {
        // Transitioned offline after loading live page(s): advance by loaded item count.
        const loadedCount = allPages.reduce((sum, page) => sum + page.items.length, 0);
        return `${CACHE_MAIL_CURSOR_PREFIX}${loadedCount}`;
      }
      return lastPage.nextCursor;
    },
    queryFn: async ({ pageParam, signal }) => {
      const currentlyOffline = isOffline || !onlineManager.isOnline();
      if (!apiClient || currentlyOffline) {
        const existingData =
          queryClient.getQueryData<InfiniteData<MailListPageResult, string | undefined>>(
            listQueryKey,
          );
        const loadedItemCount = existingData
          ? existingData.pages.reduce((sum, page) => sum + page.items.length, 0)
          : 0;
        const cached = await readCachedMailListPage(cacheStore, {
          selection: activeSelection,
          grouping: syncedPrefs.conversationGrouping,
          sort,
          cursor: pageParam,
          loadedItemCount,
          accounts,
          folders,
        });
        if (cached.items.length > 0) {
          return cached;
        }
        // Preserve previously hydrated snapshot data if an offline refetch finds an empty
        // bulk table (e.g. immediately after upgrading or during offline triage invalidation).
        if (!pageParam && existingData?.pages?.[0] && existingData.pages[0].items.length > 0) {
          return existingData.pages[0];
        }
        if (!apiClient || !onlineManager.isOnline()) {
          return cached;
        }
      }
      return fetchMailListPage(apiClient, {
        selection: activeSelection,
        grouping: syncedPrefs.conversationGrouping,
        sort,
        cursor: pageParam && !isCacheMailCursor(pageParam) ? pageParam : undefined,
        signal,
        cacheStore,
        queryClient,
        accounts,
        folders,
      });
    },
  });

  // When folders finish hydrating offline for a unified view that initially rendered empty,
  // re-run the local cache read so the unified filter resolves folder roles cleanly.
  const offlineFoldersHydratedRef = useRef(false);
  useEffect(() => {
    const hasFolders = folders.length > 0;
    const becameReady = hasFolders && !offlineFoldersHydratedRef.current;
    offlineFoldersHydratedRef.current = hasFolders;
    if (
      becameReady &&
      (isOffline || !onlineManager.isOnline()) &&
      isStandardListSelection &&
      activeSelection.kind !== 'folder' &&
      (listQuery.data?.pages?.[0]?.items.length ?? 0) === 0
    ) {
      void listQuery.refetch();
    }
  }, [activeSelection.kind, folders.length, isOffline, isStandardListSelection, listQuery]);

  // Instant online open for unvisited folders/views: if QueryClient has no pages yet
  // while the live network fetch is in flight, seed page 1 from indexed cache.db tables.
  useEffect(() => {
    if (isOffline || !cacheStore || !isStandardListSelection) {
      return;
    }
    if (queryClient.getQueryData(listQueryKey) !== undefined) {
      return;
    }
    let cancelled = false;
    void readCachedMailListPage(cacheStore, {
      selection: activeSelection,
      grouping: syncedPrefs.conversationGrouping,
      sort,
      accounts,
      folders,
    })
      .then((cachedPage) => {
        if (
          cancelled ||
          cachedPage.items.length === 0 ||
          queryClient.getQueryData(listQueryKey) !== undefined
        ) {
          return;
        }
        queryClient.setQueryData<InfiniteData<MailListPageResult, string | undefined>>(
          listQueryKey,
          {
            pages: [cachedPage],
            pageParams: [undefined],
          },
        );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [
    accounts,
    activeSelection,
    cacheStore,
    folders,
    isOffline,
    isStandardListSelection,
    listQueryKey,
    queryClient,
    sort,
    syncedPrefs.conversationGrouping,
  ]);

  const scopeKey = `${selectionKey}:${syncedPrefs.conversationGrouping}`;

  const selectedIds = useMemo<ReadonlySet<string>>(
    () => (scopedSelectedIds.scopeKey === scopeKey ? scopedSelectedIds.ids : EMPTY_STRING_SET),
    [scopeKey, scopedSelectedIds],
  );
  const optimisticRemovedIds = useMemo<ReadonlySet<string>>(
    () =>
      scopedOptimisticRemoved.scopeKey === scopeKey
        ? scopedOptimisticRemoved.ids
        : EMPTY_STRING_SET,
    [scopeKey, scopedOptimisticRemoved],
  );
  const optimisticPatches = useMemo<Readonly<Record<string, OptimisticRowPatch>>>(
    () =>
      scopedOptimisticPatches.scopeKey === scopeKey
        ? scopedOptimisticPatches.patches
        : EMPTY_OPTIMISTIC_PATCHES,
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

  // Prune optimistically removed IDs once a server refetch confirms they are absent
  // from the loaded query pages so a later move-back to this mailbox is never hidden.
  const [prevListPages, setPrevListPages] = useState(listQuery.data?.pages);
  if (prevListPages !== listQuery.data?.pages) {
    setPrevListPages(listQuery.data?.pages);
    if (optimisticRemovedIds.size > 0 && listQuery.data?.pages) {
      const serverIds = new Set<string>();
      for (const page of listQuery.data.pages) {
        for (const row of page.items) {
          serverIds.add(row.id);
        }
      }
      let changed = false;
      const retained = new Set<string>();
      for (const id of optimisticRemovedIds) {
        if (serverIds.has(id)) {
          retained.add(id);
        } else {
          changed = true;
        }
      }
      if (changed) {
        setScopedOptimisticRemoved({
          scopeKey,
          ids: retained.size > 0 ? retained : EMPTY_STRING_SET,
        });
      }
    }
  }

  const ownMailAddressesKey = useMemo(
    () =>
      [...buildOwnMailAddressSet(accounts, [mobileRuntime?.userProfile?.email])]
        .sort()
        .join('\0'),
    [accounts, mobileRuntime?.userProfile?.email],
  );
  const ownMailAddresses = useMemo<ReadonlySet<string>>(
    () => (ownMailAddressesKey ? new Set(ownMailAddressesKey.split('\0')) : EMPTY_STRING_SET),
    [ownMailAddressesKey],
  );

  const senderPhotoBatchKey = useMemo(
    () =>
      buildSenderPhotoBatchKey(
        buildSenderPhotoTargetsForMailItems(visibleItems, ownMailAddresses),
      ),
    [ownMailAddresses, visibleItems],
  );

  const senderPhotosQuery = useQuery({
    queryKey: MAIL_QUERY_KEYS.senderPhotos(senderPhotoBatchKey),
    enabled: Boolean(apiClient) && !isOffline && showAvatars && senderPhotoBatchKey.length > 0,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return EMPTY_SENDER_PHOTOS;
      }
      return lookupMailSenderPhotosBatch(apiClient, visibleItems, signal, ownMailAddresses);
    },
  });

  const safeSenderPhotos = useMemo(
    () => normalizeSenderPhotoRecord(senderPhotosQuery.data),
    [senderPhotosQuery.data],
  );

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

  const handleUpstreamMailSync = useCallback(
    async ({ signal, maxWaitMs, syncEngine }: PullToRefreshUpstreamSyncContext) => {
      await triggerMailUpstreamSync({
        apiClient,
        isOffline,
        selection: activeSelection,
        accounts,
        folders,
        syncEngine,
        maxWaitMs,
        signal,
      });
    },
    [accounts, activeSelection, apiClient, folders, isOffline],
  );

  const handleRefreshMail = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
  }, [queryClient]);

  const { refreshing, onRefresh } = usePullToRefresh({
    testID: 'email-refresh-control',
    onUpstreamSync: handleUpstreamMailSync,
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
        readonly skipDeleteConfirm?: boolean;
        readonly clearSelectionOnConfirm?: boolean;
        readonly suppressToast?: boolean;
      },
    ): Promise<boolean> => {
      if (targets.length === 0) {
        return false;
      }

      const targetIds = targets.map((t) => t.id);

      // Require ConfirmSheet confirmation before executing permanent delete (single or bulk).
      if (
        actionKind === 'delete' &&
        !extra?.skipDeleteConfirm &&
        !isOffline &&
        apiClient
      ) {
        setPermanentDeletePrompt({
          targets,
          extra,
          clearSelection: Boolean(extra?.clearSelectionOnConfirm),
        });
        return false;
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
          setCreateArchivePrompt({
            targets,
            missingAccountIds: missingIds,
            extra,
            clearSelection: Boolean(extra?.clearSelectionOnConfirm),
          });
          return false;
        }
      }
      // For permanent delete in a grouped Trash/Spam folder, send conversation_ids +
      // folder_id (matching Web) so the server atomically removes every message in
      // that folder without failing when other messages of the thread live elsewhere.
      const scopeFolderId =
        activeSelection.kind === 'folder' ? activeSelection.id : undefined;
      const deleteConversationIdSet = new Set<string>();
      const resolvedMessageIdSet = new Set<string>();
      for (const target of targets) {
        if (
          actionKind === 'delete' &&
          target.mode === 'grouped' &&
          target.threadId &&
          scopeFolderId
        ) {
          deleteConversationIdSet.add(target.threadId);
          continue;
        }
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
      const conversationIds = [...deleteConversationIdSet];
      const result = await executeMailTriageAction({
        actionKind,
        messageIds,
        ...(conversationIds.length > 0
          ? { conversationIds, folderId: scopeFolderId }
          : {}),
        destinationFolderId: extra?.destinationFolderId,
        wakeAt: extra?.wakeAt,
        displayLabel:
          targets.length === 1 ? targets[0]!.subject : `${targets.length} messages`,
        isOffline,
        queueEngine,
        apiClient,
      });

      if (result.status === 'offline_blocked' || result.status === 'error') {
        showToast({ message: result.message, tone: 'error' });
        bumpRowResetVersions(targetIds);
        return false;
      }

      // Apply immediate optimistic list update strictly when the action removes
      // the item from the currently viewed folder/view (e.g., Archive in Inbox
      // removes it, while Archive in All Mail / Starred / Mail Views stays in place).
      const currentFolderRole = resolveFolderRole(activeSelection, folders);
      const isRemoving = doesTriageActionRemoveFromSelection(
        actionKind,
        activeSelection,
        currentFolderRole,
      );
      if (isRemoving) {
        const removedSet = new Set(targetIds);
        setOptimisticRemovedIds((prev) => {
          const next = new Set(prev);
          for (const id of targetIds) {
            next.add(id);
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

      const restoreLocalOptimisticState = () => {
        if (isRemoving) {
          setOptimisticRemovedIds((prev) => {
            const next = new Set(prev);
            for (const id of targetIds) {
              next.delete(id);
            }
            return next;
          });
          bumpRowResetVersions(targetIds);
        } else {
          setOptimisticPatches((prev) => {
            const next = { ...prev };
            for (const target of targets) {
              const cur = next[target.id] ?? {};
              if (actionKind === 'mark_read') {
                next[target.id] = { ...cur, isRead: false };
              } else if (actionKind === 'mark_unread') {
                next[target.id] = { ...cur, isRead: true };
              } else if (actionKind === 'pin') {
                next[target.id] = { ...cur, isPinned: false };
              } else if (actionKind === 'unpin') {
                next[target.id] = { ...cur, isPinned: true };
              } else if (actionKind === 'star') {
                next[target.id] = { ...cur, isFlagged: false };
              } else if (actionKind === 'unstar') {
                next[target.id] = { ...cur, isFlagged: true };
              }
            }
            return next;
          });
        }
      };

      const undoKind = undoKindForMailAction(actionKind);

      const runLiveServerRestore = async () => {
        if (!undoKind) {
          return;
        }
        const { apiClient: liveApiClient, isOffline: liveIsOffline } = getLiveConnection();
        if (!liveApiClient || liveIsOffline) {
          showToast({
            message: 'Connect to undo — this change is already syncing.',
            tone: 'error',
          });
          return;
        }
        const undoRes = await executeMailTriageAction({
          actionKind: undoKind,
          messageIds,
          displayLabel:
            targets.length === 1 ? targets[0]!.subject : `${targets.length} messages`,
          isOffline: false,
          queueEngine: null,
          apiClient: liveApiClient,
        });
        if (undoRes.status === 'error' || undoRes.status === 'offline_blocked') {
          showToast({ message: undoRes.message, tone: 'error' });
          return;
        }
        restoreLocalOptimisticState();
        void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
      };

      const singularLabel =
        targets[0]?.mode === 'grouped' ? 'conversation' : 'message';
      const toastId = `mail-triage-${actionKind}-${targetIds.join(',')}`;

      if (!extra?.suppressToast) {
        if (actionKind === 'trash') {
          if (isOffline && result.status === 'queued' && queueEngine) {
            const commonOfflineUndo = {
              id: toastId,
              queueEngine,
              mutationIds: result.record.id,
              onCancelled: () => {
                restoreLocalOptimisticState();
                void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
              },
              onNeedsServerRestore: async () => {
                await runLiveServerRestore();
              },
              onUndoError: () => {
                showToast({ message: 'Could not undo.', tone: 'error' });
              },
            };
            if (targets.length === 1) {
              showOfflineDeleteToast({
                ...commonOfflineUndo,
                title: targets[0]!.subject,
                singularLabel,
              });
            } else {
              showOfflineDeleteToast({
                ...commonOfflineUndo,
                count: targets.length,
                singularLabel,
              });
            }
          } else {
            const handleOnlineTrashUndo = async () => {
              if (result.status === 'queued' && queueEngine) {
                const cancelRes = await queueEngine.cancelItem(result.record.id);
                if (cancelRes.status === 'cancelled') {
                  restoreLocalOptimisticState();
                  void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
                  return;
                }
              }
              await runLiveServerRestore();
            };
            if (targets.length === 1) {
              showTrashToast({
                id: toastId,
                title: targets[0]!.subject,
                singularLabel,
                onUndo: handleOnlineTrashUndo,
              });
            } else {
              showTrashToast({
                id: toastId,
                count: targets.length,
                singularLabel,
                onUndo: handleOnlineTrashUndo,
              });
            }
          }
        } else if (result.status === 'queued' && isOffline && queueEngine) {
          showToast({
            id: toastId,
            message: `${formatMailActionToastLabel(actionKind, targets.length)} · Offline`,
            action: {
              label: 'Undo',
              undo: true,
              run: async () => {
                const cancelRes = await queueEngine.cancelItem(result.record.id);
                if (cancelRes.status === 'cancelled') {
                  restoreLocalOptimisticState();
                  void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
                  return;
                }
                if (cancelRes.status === 'error') {
                  showToast({ message: 'Could not undo.', tone: 'error' });
                  return;
                }
                await runLiveServerRestore();
              },
            },
          });
        } else {
          showToast({
            id: toastId,
            message: formatMailActionToastLabel(actionKind, targets.length),
            action: undoKind
              ? {
                  label: 'Undo',
                  undo: true,
                  run: async () => {
                    if (result.status === 'queued' && queueEngine) {
                      const cancelRes = await queueEngine.cancelItem(result.record.id);
                      if (cancelRes.status === 'cancelled') {
                        restoreLocalOptimisticState();
                        void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
                        return;
                      }
                    }
                    await runLiveServerRestore();
                  },
                }
              : undefined,
          });
        }
      }

      void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
      return true;
    },
    [
      activeSelection,
      apiClient,
      bumpRowResetVersions,
      folders,
      getLiveConnection,
      isOffline,
      layout.isPhone,
      layout.windowWidth,
      queryClient,
      queueEngine,
      selectedItemId,
      setOptimisticPatches,
      setOptimisticRemovedIds,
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
      const { targets, extra, clearSelection } = createArchivePrompt;
      setCreateArchivePrompt(null);
      const ok = await applyTriageToItems(targets, 'archive', {
        ...extra,
        skipArchiveCheck: true,
      });
      if (ok && clearSelection) {
        setSelectedIds(new Set());
      }
    } catch (err) {
      showToast({
        message: err instanceof Error ? err.message : 'Could not create Archive folder.',
        tone: 'error',
      });
      setCreateArchivePrompt(null);
    } finally {
      setCreateArchiveBusy(false);
    }
  }, [apiClient, applyTriageToItems, createArchivePrompt, folders, queryClient, setSelectedIds]);

  const handleConfirmPermanentDelete = useCallback(async () => {
    if (!permanentDeletePrompt) {
      return;
    }
    const prompt = permanentDeletePrompt;
    setPermanentDeleteBusy(true);
    try {
      const ok = await applyTriageToItems(prompt.targets, 'delete', {
        ...prompt.extra,
        skipDeleteConfirm: true,
      });
      if (ok && prompt.clearSelection) {
        setSelectedIds(new Set());
      }
    } catch (err) {
      showToast({
        message:
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : 'Could not delete permanently.',
        tone: 'error',
      });
      bumpRowResetVersions(prompt.targets.map((t) => t.id));
    } finally {
      setPermanentDeleteBusy(false);
      setPermanentDeletePrompt(null);
    }
  }, [applyTriageToItems, bumpRowResetVersions, permanentDeletePrompt, setSelectedIds]);

  const handleDiscardDraftItem = useCallback(
    async (draftItem: MailDraftsViewItem): Promise<boolean> => {
      const draftKey = `${draftItem.kind}:${draftItem.id}`;
      if (!apiClient || isOffline) {
        showToast({ message: 'Connect to discard drafts.', tone: 'error' });
        bumpRowResetVersions([draftKey]);
        return false;
      }
      try {
        if (draftItem.kind === 'draft') {
          const res = await apiClient.DELETE('/api/v1/mail/drafts/{id}', {
            params: { path: { id: draftItem.id } },
          });
          if (!res.response.ok && res.response.status !== 404) {
            throw new Error(`Could not discard draft (${res.response.status}).`);
          }
          showToast({ message: 'Discarded draft' });
        } else {
          const res = await apiClient.POST('/api/v1/mail/drafts/discard', {
            body: { message_ids: [draftItem.id] },
          });
          if (!res.response.ok) {
            if (res.response.status === 404) {
              void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
            }
            const detail = (res.error as { detail?: string } | undefined)?.detail;
            throw new Error(detail || `Could not discard draft (${res.response.status}).`);
          }
          showToast({ message: 'Discarded draft' });
        }
        void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
        return true;
      } catch (err) {
        showToast({
          message: err instanceof Error ? err.message : 'Could not discard draft.',
          tone: 'error',
        });
        bumpRowResetVersions([draftKey]);
        return false;
      }
    },
    [apiClient, bumpRowResetVersions, isOffline, queryClient],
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
    (item: EmailListItem, action: ResolvedSwipeAction) =>
      applyTriageToItems([item], action.actionKind),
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
      if (!extra?.targetItem && targets.length === 0) {
        setSelectedIds(new Set());
        return;
      }
      void applyTriageToItems(targets, actionKind, {
        ...extra,
        clearSelectionOnConfirm: !extra?.targetItem,
      }).then((executed) => {
        if (executed && !extra?.targetItem) {
          setSelectedIds(new Set());
        }
      });
    },
    [applyTriageToItems, selectedIds, setSelectedIds, visibleItems],
  );

  const dateTimePrefs = useMemo(
    () => (prefsQuery.data ? calendarDateTimePrefsFromServer(prefsQuery.data) : undefined),
    [prefsQuery.data],
  );

  const handleSingleCompose = useCallback(
    (item: EmailListItem, composeMode: 'reply' | 'reply_all' | 'forward') => {
      const sender = resolveEmailRowCorrespondent(item, ownMailAddresses) ?? item.from;
      const prefix = composeMode === 'forward' ? 'Fwd:' : 'Re:';
      const normalizedSubject =
        composeMode === 'forward'
          ? /^fwd:/i.test(item.subject)
            ? item.subject
            : `${prefix} ${item.subject}`
          : /^re:/i.test(item.subject)
            ? item.subject
            : `${prefix} ${item.subject}`;
      setSelectedIds(new Set());
      openComposer({
        mode: composeMode,
        accountId: item.accountId || undefined,
        messageId: item.latestMessageId || undefined,
        threadId: item.mode === 'grouped' ? item.threadId : undefined,
        to:
          composeMode !== 'forward' && sender?.address
            ? [{ email: sender.address, ...(sender.name ? { name: sender.name } : {}) }]
            : undefined,
        subject: normalizedSubject,
        source: 'email',
      });
    },
    [ownMailAddresses, setSelectedIds],
  );

  const handleSingleAddToTasks = useCallback(
    (item: EmailListItem) => {
      setSelectedIds(new Set());
      setSingleAddToTasksItem(item);
    },
    [setSelectedIds],
  );

  const handleSingleAddToCalendar = useCallback(
    async (item: EmailListItem) => {
      setSelectedIds(new Set());
      const sender = resolveEmailRowCorrespondent(item, ownMailAddresses) ?? item.from;
      const seed = await prepareMailAddToCalendarSeed({
        apiClient,
        isOffline,
        messageId: item.latestMessageId || item.id,
        subject: item.subject,
        senderName: sender?.name,
        senderAddress: sender?.address,
        timezone: dateTimePrefs?.timezone,
      });
      setSingleCalendarSeed(seed);
    },
    [apiClient, dateTimePrefs?.timezone, isOffline, ownMailAddresses, setSelectedIds],
  );

  const handleSingleToggleVip = useCallback(
    async (item: EmailListItem) => {
      const sender = resolveEmailRowCorrespondent(item, ownMailAddresses) ?? item.from;
      const senderEmail = normalizeSenderEmail(sender?.address);
      if (!senderEmail || isOffline || !apiClient) {
        return;
      }
      setSelectedIds(new Set());
      const currentlyVip = vipEmails.has(senderEmail);
      const vipId = findVipIdForEmail(senderEmail);
      try {
        if (currentlyVip) {
          if (!vipId) {
            showToast({
              message: 'Could not find VIP entry to remove.',
              tone: 'error',
            });
            void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.vips });
            return;
          }
          const res = await apiClient.DELETE('/api/v1/mail/vips/{id}', {
            params: { path: { id: vipId } },
          });
          if (!res.response?.ok) {
            showToast({ message: 'Could not update Mail VIP.', tone: 'error' });
            return;
          }
          showToast({ message: 'Removed from Mail VIP.' });
        } else {
          const res = await apiClient.POST('/api/v1/mail/vips', {
            body: { email_address: senderEmail },
          });
          if (!res.response?.ok) {
            showToast({ message: 'Could not update Mail VIP.', tone: 'error' });
            return;
          }
          showToast({ message: 'Marked as Mail VIP.' });
        }
        void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.vips });
      } catch {
        showToast({ message: 'Could not update Mail VIP.', tone: 'error' });
      }
    },
    [apiClient, findVipIdForEmail, isOffline, ownMailAddresses, queryClient, setSelectedIds, vipEmails],
  );

  const handleSinglePrint = useCallback(
    async (item: EmailListItem) => {
      setSelectedIds(new Set());
      const startedAt = Date.now();
      let bodyHtml: string | null = null;
      let bodyText: string | null = item.snippet || '';
      const messageId = item.latestMessageId || item.id;
      const workspaceId =
        authState?.status === 'signed_in' && authState.userId ? authState.userId : 'default';

      if (messageId) {
        let prepared: PreparedMailHtml | null = null;
        if (cacheStore) {
          try {
            const offlineHtmlCache = createMailHtmlOfflineCache(cacheStore);
            prepared = await offlineHtmlCache.read(workspaceId, messageId);
          } catch {
            prepared = null;
          }
        }
        if (!prepared && !isOffline && instanceUrl && getAccessToken) {
          try {
            const token = await getAccessToken();
            if (token) {
              prepared = await fetchAndPrepareMailHtml({
                instanceUrl,
                messageId,
                accessToken: token,
                loadRemote: false,
              });
            }
          } catch {
            prepared = null;
          }
        }
        if (!prepared && !isOffline && apiClient) {
          try {
            const htmlRes = await apiClient.GET('/api/v1/mail/messages/{id}/html', {
              params: { path: { id: messageId } },
            });
            if (htmlRes.response?.ok && htmlRes.data) {
              const rawDoc = htmlRes.data as unknown as MailMessageHtmlResource;
              prepared = prepareMailHtmlDocument(
                {
                  ...rawDoc,
                  inline_images: rawDoc.inline_images ?? [],
                },
                { instanceUrl: instanceUrl || 'https://outpost.local' },
              );
            }
          } catch {
            prepared = null;
          }
        }
        if (prepared?.html) {
          bodyHtml = prepared.html;
        } else if (!isOffline && apiClient) {
          try {
            const res = await apiClient.GET('/api/v1/mail/messages/{id}', {
              params: { path: { id: messageId } },
            });
            if (res.response?.ok && res.data?.text_body) {
              bodyText = res.data.text_body;
            }
          } catch {
            // Fall back to snippet when message detail is unreachable.
          }
        }
      }

      const html = buildPrintableHtml({
        subject: item.subject,
        from: item.from ?? null,
        receivedAt: item.receivedAt,
        bodyHtml,
        bodyText,
      });

      // On native iOS, presenting UIPrintInteractionController while the bulk overflow
      // modal is mid-dismissal can be dropped by UIKit; defer briefly until modal teardown.
      const isNativeIos =
        Platform.OS === 'ios' && typeof process?.env?.JEST_WORKER_ID === 'undefined';
      if (isNativeIos) {
        const remaining = 340 - (Date.now() - startedAt);
        if (remaining > 0) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, remaining);
          });
        }
      }

      try {
        if (onPrint) {
          await onPrint(html);
        } else {
          await Print.printAsync({ html });
        }
      } catch {
        showToast({ message: 'Could not start printing.', tone: 'error' });
      }
    },
    [
      apiClient,
      authState,
      cacheStore,
      getAccessToken,
      instanceUrl,
      isOffline,
      onPrint,
      setSelectedIds,
    ],
  );

  const handleApplyViewOverride = useCallback(
    (viewId: string, action: 'manual_add' | 'manual_remove', messageIds: readonly string[]) => {
      if (!apiClient || messageIds.length === 0) {
        return;
      }
      void applyMailViewManualOverride(apiClient, { viewId, action, messageIds })
        .then(() => {
          setSelectedIds(new Set());
          showToast({
            message: action === 'manual_add' ? 'Added to Mail View.' : 'Removed from Mail View.',
          });
          void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
        })
        .catch((err) => {
          showToast({
            message: err instanceof Error ? err.message : 'Could not update Mail View.',
            tone: 'error',
          });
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
        showToast({ message: 'Cancelled queued send.' });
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
          showToast({ message: 'Confirmed — sending queued email.' });
        })
        .catch((err) => {
          showToast({
            message: err instanceof Error ? err.message : 'Could not confirm send.',
            tone: 'error',
          });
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
          showToast({ message: 'Confirmed — sending calendar invite email.' });
        })
        .catch((err) => {
          showToast({
            message: err instanceof Error ? err.message : 'Could not confirm invite send.',
            tone: 'error',
          });
        });
    },
    [queueEngine],
  );

  const snoozedCount = syncedPrefs.conversationGrouping
    ? (snoozeCountsQuery.data?.conversation_count ?? 0)
    : (snoozeCountsQuery.data?.message_count ?? 0);

  const handleOpenExternalUrl = useOpenExternalLink({
    instanceUrl,
    openBrowser: openWebBrowser,
  });

  const handleEmptyFolder = useCallback(
    async (folderId: string) => {
      if (!apiClient) {
        throw new Error('Not connected to Outpost server.');
      }
      await emptyTrashOrSpamFolder(apiClient, folderId, isOffline);
      await queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
    },
    [apiClient, isOffline, queryClient],
  );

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
      onEmptyFolder={handleEmptyFolder}
      onOpenWebReconnect={(url) => {
        void handleOpenExternalUrl(url);
      }}
    />
  );

  const {
    hasNextPage: listHasNextPage,
    isFetchingNextPage: listIsFetchingNextPage,
    fetchNextPage: fetchNextListPage,
  } = listQuery;

  const handleLoadMore = useCallback(() => {
    if (listHasNextPage && !listIsFetchingNextPage) {
      void fetchNextListPage();
    }
  }, [fetchNextListPage, listHasNextPage, listIsFetchingNextPage]);

  const handleClearSelection = useCallback(() => {
    setSelectedIds(EMPTY_STRING_SET);
  }, [setSelectedIds]);

  const handleSelectAll = useCallback(() => {
    setSelectedIds(new Set(visibleItems.map((i) => i.id)));
  }, [setSelectedIds, visibleItems]);

  const handleOpenDraft = useCallback((draftId: string, accountId: string) => {
    openComposer({ mode: 'draft', draftId, accountId, source: 'draft' });
  }, []);

  const handleOpenFollowUp = useCallback((followUp: MailFollowUpResource) => {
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
      showToast({ message: 'Sent message is still syncing to your account.' });
    }
  }, []);

  const handleOpenScheduled = useCallback(
    (outboxItem: MailOutboxResource) => {
      if (outboxItem.calendar) {
        showToast({ message: 'Calendar invitation sends cannot be edited as drafts.' });
        return;
      }
      if (isOffline || !apiClient) {
        showToast({
          message: 'Connect to edit or cancel scheduled messages.',
          tone: 'error',
        });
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
            showToast({
              message: 'This scheduled message can no longer be edited.',
              tone: 'error',
            });
          }
        })
        .catch(() => {
          showToast({
            message: 'Could not reopen scheduled message.',
            tone: 'error',
          });
        });
    },
    [apiClient, isOffline, queryClient],
  );

  const handleOpenOutbox = useCallback(
    (outboxItem: MailOutboxResource) => {
      if (outboxItem.calendar) {
        showToast({ message: 'Calendar invitation is waiting in Outbox.' });
        return;
      }
      if (isOffline || !apiClient) {
        showToast({
          message: 'Connect to inspect or cancel server Outbox messages.',
          tone: 'error',
        });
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
            showToast({
              message: outboxItem.last_error || `Outbox status: ${outboxItem.status}`,
              tone: outboxItem.last_error ? 'error' : 'neutral',
            });
          }
        })
        .catch(() => {
          showToast({
            message: outboxItem.last_error || `Outbox status: ${outboxItem.status}`,
            tone: 'error',
          });
        });
    },
    [apiClient, isOffline, queryClient],
  );

  const handleSingleReply = useCallback(
    (item: EmailListItem) => handleSingleCompose(item, 'reply'),
    [handleSingleCompose],
  );
  const handleSingleReplyAll = useCallback(
    (item: EmailListItem) => handleSingleCompose(item, 'reply_all'),
    [handleSingleCompose],
  );
  const handleSingleForward = useCallback(
    (item: EmailListItem) => handleSingleCompose(item, 'forward'),
    [handleSingleCompose],
  );
  const handleSingleAddToCalendarPress = useCallback(
    (item: EmailListItem) => {
      void handleSingleAddToCalendar(item);
    },
    [handleSingleAddToCalendar],
  );
  const handleSingleToggleVipPress = useCallback(
    (item: EmailListItem) => {
      void handleSingleToggleVip(item);
    },
    [handleSingleToggleVip],
  );
  const handleSinglePrintPress = useCallback(
    (item: EmailListItem) => {
      void handleSinglePrint(item);
    },
    [handleSinglePrint],
  );
  const handleOpenWaitingToSend = useCallback(
    () => handleSelectMailbox({ kind: 'waiting_to_send' }),
    [handleSelectMailbox],
  );
  const handleCompleteFollowUp = useCallback(
    (followUpId: string) => {
      if (!apiClient) {
        return;
      }
      void apiClient
        .POST('/api/v1/mail/follow-ups/{id}/done', {
          params: { path: { id: followUpId } },
        })
        .then(() => queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root }));
    },
    [apiClient, queryClient],
  );
  const handleCancelFollowUp = useCallback(
    (followUpId: string) => {
      if (!apiClient) {
        return;
      }
      void apiClient
        .DELETE('/api/v1/mail/follow-ups/{id}', {
          params: { path: { id: followUpId } },
        })
        .then(() => queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root }));
    },
    [apiClient, queryClient],
  );
  const handleOpenWebReconnect = useCallback(
    (url: string) => {
      void handleOpenExternalUrl(url);
    },
    [handleOpenExternalUrl],
  );

  const listPane = (
    <EmailListPane
      selection={activeSelection}
      items={visibleItems}
      accounts={accounts}
      folders={folders}
      views={views}
      draftsViewItems={draftsViewQuery.data?.items ?? EMPTY_DRAFTS_VIEW_ITEMS}
      scheduledItems={scheduledQuery.data?.items ?? EMPTY_OUTBOX_ITEMS}
      serverOutboxItems={outboxQuery.data ?? EMPTY_OUTBOX_ITEMS}
      followUpsDue={followUpsQuery.data?.due ?? EMPTY_FOLLOW_UP_ITEMS}
      followUpsWaiting={followUpsQuery.data?.waiting ?? EMPTY_FOLLOW_UP_ITEMS}
      waitingToSendItems={waitingToSendItems}
      senderPhotos={safeSenderPhotos}
      ownAddresses={ownMailAddresses}
      instanceUrl={instanceUrl}
      getAccessToken={getAccessToken}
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
      rowResetVersions={rowResetVersions}
      vipEmails={vipEmails}
      refreshing={refreshing}
      onRefresh={onRefresh}
      refreshControlTestID="email-refresh-control"
      now={now}
      weekStart={
        prefsQuery.data?.calendar_week_start === 'monday' ? 'monday' : 'sunday'
      }
      timeZone={prefsQuery.data?.calendar_timezone || undefined}
      onLoadMore={handleLoadMore}
      onSelectItem={handleSelectItem}
      onToggleCheck={handleToggleCheck}
      onLongPressItem={handleLongPressItem}
      onClearSelection={handleClearSelection}
      onSelectAll={handleSelectAll}
      onOpenDraft={handleOpenDraft}
      onDiscardDraftItem={handleDiscardDraftItem}
      onOpenFollowUp={handleOpenFollowUp}
      onOpenScheduled={handleOpenScheduled}
      onOpenOutbox={handleOpenOutbox}
      onExecuteSwipeAction={handleExecuteSwipeAction}
      onBulkAction={handleBulkAction}
      onSingleReply={handleSingleReply}
      onSingleReplyAll={handleSingleReplyAll}
      onSingleForward={handleSingleForward}
      onSingleAddToTasks={handleSingleAddToTasks}
      onSingleAddToCalendar={handleSingleAddToCalendarPress}
      onSingleToggleVip={handleSingleToggleVipPress}
      onSinglePrint={handleSinglePrintPress}
      onApplyViewOverride={handleApplyViewOverride}
      onOpenWaitingToSend={handleOpenWaitingToSend}
      onCancelWaitingToSend={handleCancelWaitingToSend}
      onEditWaitingToSend={handleEditWaitingToSend}
      onConfirmExpiredWaitingToSend={handleConfirmExpiredWaitingToSend}
      onConfirmCalendarWaitingToSend={handleConfirmCalendarWaitingToSend}
      onCompleteFollowUp={handleCompleteFollowUp}
      onCancelFollowUp={handleCancelFollowUp}
      onOpenWebReconnect={handleOpenWebReconnect}
      capabilities={capabilities}
      onEmptyFolder={handleEmptyFolder}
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
            senderPhotos={safeSenderPhotos}
            folderId={activeSelection.kind === 'folder' ? activeSelection.id : undefined}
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
              return applyTriageToItems([target], actionKind, extra).then(() => undefined);
            }}
            onApplyViewOverride={(viewId, action, msgIds) =>
              handleApplyViewOverride(viewId, action, msgIds)
            }
            onPrint={onPrint}
            onOpenExternalUrl={openWebBrowser}
            now={now}
          />
        )
    : explicitDetailTarget
      ? (
          <EmailThreadView
            mode={explicitDetailTarget.mode}
            threadId={explicitDetailTarget.threadId}
            messageId={explicitDetailTarget.messageId}
            senderPhotos={safeSenderPhotos}
            folderId={activeSelection.kind === 'folder' ? activeSelection.id : undefined}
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
            onClose={() => {
              setExplicitDetailTarget(null);
              if (isPhoneLayout) {
                setDetailOpen(false);
              }
            }}
            onApplyViewOverride={(viewId, action, msgIds) =>
              handleApplyViewOverride(viewId, action, msgIds)
            }
            onOpenExternalUrl={openWebBrowser}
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

  const permanentDeleteCopy = useMemo(() => {
    if (!permanentDeletePrompt || permanentDeletePrompt.targets.length === 0) {
      return { title: 'Delete permanently?', message: '' };
    }
    const count = permanentDeletePrompt.targets.length;
    const noun =
      permanentDeletePrompt.targets[0]?.mode === 'grouped'
        ? 'conversation'
        : 'message';
    if (count === 1) {
      return {
        title: `Delete ${noun} permanently?`,
        message: `This ${noun} will be permanently deleted. This cannot be undone.`,
      };
    }
    return {
      title: `Delete ${count} ${noun}s permanently?`,
      message: `These ${count} ${noun}s will be permanently deleted. This cannot be undone.`,
    };
  }, [permanentDeletePrompt]);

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

      <ConfirmSheet
        visible={createArchivePrompt !== null}
        title="Create Archive folder?"
        message={`${archiveAccountNames} doesn’t have an Archive folder yet. Create “Archive” and move ${
          createArchivePrompt && createArchivePrompt.targets.length > 1
            ? `these ${createArchivePrompt.targets.length} messages`
            : 'this message'
        } there now?`}
        confirmLabel={createArchiveBusy ? 'Creating…' : 'Create Archive'}
        busy={createArchiveBusy}
        onConfirm={() => void handleConfirmCreateArchive()}
        onDismiss={() => {
          if (createArchivePrompt) {
            bumpRowResetVersions(createArchivePrompt.targets.map((t) => t.id));
          }
          setCreateArchivePrompt(null);
        }}
        testID="email-create-archive"
        sheetTestID="email-create-archive-dialog"
        backdropAccessibilityLabel="Close create archive prompt"
        tabletMaxWidth={380}
      />

      <ConfirmSheet
        visible={permanentDeletePrompt !== null}
        destructive
        title={permanentDeleteCopy.title}
        message={permanentDeleteCopy.message}
        confirmLabel="Delete permanently"
        cancelLabel="Cancel"
        busy={permanentDeleteBusy}
        confirmDisabled={isOffline}
        onConfirm={() => void handleConfirmPermanentDelete()}
        onDismiss={() => {
          if (permanentDeleteBusy) {
            return;
          }
          if (permanentDeletePrompt) {
            bumpRowResetVersions(permanentDeletePrompt.targets.map((t) => t.id));
          }
          setPermanentDeletePrompt(null);
        }}
        testID="email-permanent-delete-confirm"
        sheetTestID="email-permanent-delete-confirm-dialog"
        backdropAccessibilityLabel="Close permanent delete confirmation"
        tabletMaxWidth={380}
      />

      {singleAddToTasksItem ? (
        <AddToTasksSheet
          visible
          target={{
            kind: 'email',
            id: singleAddToTasksItem.latestMessageId || singleAddToTasksItem.id,
            title: singleAddToTasksItem.subject,
          }}
          dateTimePrefs={dateTimePrefs}
          apiClient={apiClient}
          cacheStore={cacheStore}
          queueEngine={queueEngine}
          stagingStore={mobileRuntime?.wave2StagingStore ?? null}
          isOffline={isOffline}
          onClose={() => setSingleAddToTasksItem(null)}
        />
      ) : null}

      {singleCalendarSeed !== null ? (
        <Suspense fallback={null}>
          <LazyCalendarCreateEventSheet
            visible
            initialSummary={singleCalendarSeed.summary}
            initialAllDay={singleCalendarSeed.allDay}
            initialDate={singleCalendarSeed.date}
            initialEndDate={singleCalendarSeed.endDate}
            initialStartTime={singleCalendarSeed.startTime}
            initialEndTime={singleCalendarSeed.endTime}
            initialLocation={singleCalendarSeed.location}
            initialUrl={singleCalendarSeed.url}
            initialLinkedEmail={singleCalendarSeed.linkedEmail ?? null}
            defaultCalendarId={prefsQuery.data?.calendar_default_id ?? null}
            calendars={calendarsQuery.data ?? []}
            dateTimePrefs={dateTimePrefs}
            deviceTimeZone={singleCalendarSeed.timezone}
            apiClient={apiClient}
            cacheStore={cacheStore}
            instanceUrl={instanceUrl}
            queueEngine={queueEngine}
            wave2StagingStore={mobileRuntime?.wave2StagingStore ?? null}
            isOffline={isOffline}
            ownEmails={[...ownMailAddresses]}
            onSaved={({ queuedOffline }) => {
              showToast({
                message: queuedOffline
                  ? 'Event saved offline — will sync when connected.'
                  : 'Added to Calendar.',
              });
            }}
            onClose={() => setSingleCalendarSeed(null)}
          />
        </Suspense>
      ) : null}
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
});
