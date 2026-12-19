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
import { Forward, Mail, Reply, ReplyAll, SquarePen } from 'lucide-react-native';
import React, {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import {
  useOptionalCoreRuntime,
  useOptionalMobileRuntime,
  usePullToRefresh,
} from '@/core';
import {
  AppDrawer,
  AppDrawerToggleButton,
  openComposer,
  resolveAppDrawerMode,
  useShellHeaderSlot,
  useShellRouteReselect,
  type ShellHeaderSlotConfig,
} from '@/navigation';
import { useResponsiveLayout } from '@/layout';
import {
  confirmExpiredQueuedSend,
  confirmForegroundCalendarInviteSend,
  type PendingChangesEngine,
  type PendingChangesSnapshot,
} from '@/queue';
import type { CacheStore } from '@/storage';
import { TwoPaneLayout } from '@/surfaces';
import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

import { APPEARANCE_PREFERENCES_QUERY_KEY } from '../settings/appearance-sync';
import {
  DEFAULT_SYNCED_MAIL_PREFERENCES,
  normalizeServerMailPreferences,
} from '../settings/mail-settings-service';
import { EmailDrawerContent } from './EmailDrawerContent';
import { EmailListPane } from './EmailListPane';
import { useMailPreferences } from './mail-preferences';
import {
  applyMailViewManualOverride,
  createCustomMailFolder,
  defaultMailSelection,
  deleteCustomMailFolder,
  emptyTrashOrSpamFolder,
  executeMailTriageAction,
  extractWaitingToSendItems,
  fetchMailListPage,
  formatEmailTimestamp,
  lookupMailSenderPhotosBatch,
  MAIL_QUERY_KEYS,
  renameCustomMailFolder,
  selectionTitle,
  serializeMailSelection,
  type EmailListItem,
  type MailBadgeMode,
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

function EmailDetailPreview({
  item,
  now,
}: {
  readonly item: EmailListItem;
  readonly now?: Date;
}) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const senderName = item.from?.name?.trim() || item.from?.address || '(Unknown sender)';
  const senderAddress = item.from?.address ?? '';

  return (
    <ScrollView
      testID="email-detail-preview"
      contentContainerStyle={[styles.detailScroll, { padding: spacing.lg }]}
    >
      <Text
        testID="email-detail-subject"
        style={[typography.heading, { color: colors.textPrimary }]}
      >
        {item.subject}
      </Text>
      <View style={styles.detailMetaRow}>
        <View style={styles.detailSenderCol}>
          <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
            {senderName}
          </Text>
          {senderAddress && senderAddress !== senderName ? (
            <Text style={[typography.caption, { color: colors.textMuted }]}>
              {senderAddress}
            </Text>
          ) : null}
        </View>
        <Text style={[typography.monoSmall, { color: colors.textMuted }]}>
          {formatEmailTimestamp(item.sortAt || item.receivedAt, now)}
        </Text>
      </View>

      <Text
        style={[
          typography.body,
          styles.detailSnippet,
          { color: colors.textSecondary },
        ]}
      >
        {item.snippet || 'No message preview available.'}
      </Text>

      <View style={styles.detailActionsRow}>
        <Pressable
          testID="email-detail-reply"
          onPress={() =>
            openComposer({
              mode: 'reply',
              accountId: item.accountId,
              messageId: item.latestMessageId,
              threadId: item.threadId,
              to: senderAddress ? [{ email: senderAddress, name: item.from?.name }] : undefined,
              subject: item.subject.startsWith('Re:') ? item.subject : `Re: ${item.subject}`,
              source: 'email',
            })
          }
          accessibilityRole="button"
          style={({ pressed }) => [
            styles.detailActionBtn,
            {
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
              backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
            },
          ]}
        >
          <Reply size={15} color={colors.accentText} strokeWidth={1.9} />
          <Text style={[typography.caption, { color: colors.textPrimary }]}>Reply</Text>
        </Pressable>

        <Pressable
          testID="email-detail-reply-all"
          onPress={() =>
            openComposer({
              mode: 'reply_all',
              accountId: item.accountId,
              messageId: item.latestMessageId,
              threadId: item.threadId,
              subject: item.subject.startsWith('Re:') ? item.subject : `Re: ${item.subject}`,
              source: 'email',
            })
          }
          accessibilityRole="button"
          style={({ pressed }) => [
            styles.detailActionBtn,
            {
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
              backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
            },
          ]}
        >
          <ReplyAll size={15} color={colors.accentText} strokeWidth={1.9} />
          <Text style={[typography.caption, { color: colors.textPrimary }]}>Reply all</Text>
        </Pressable>

        <Pressable
          testID="email-detail-forward"
          onPress={() =>
            openComposer({
              mode: 'forward',
              accountId: item.accountId,
              messageId: item.latestMessageId,
              threadId: item.threadId,
              subject: item.subject.startsWith('Fwd:') ? item.subject : `Fwd: ${item.subject}`,
              source: 'email',
            })
          }
          accessibilityRole="button"
          style={({ pressed }) => [
            styles.detailActionBtn,
            {
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
              backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
            },
          ]}
        >
          <Forward size={15} color={colors.accentText} strokeWidth={1.9} />
          <Text style={[typography.caption, { color: colors.textPrimary }]}>Forward</Text>
        </Pressable>
      </View>
    </ScrollView>
  );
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
  const { colors, radii, spacing, typography } = theme;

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

  const drawerMode = resolveAppDrawerMode(layout.windowWidth);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(() => drawerMode === 'persistent');
  const [pickedSelection, setPickedSelection] = useState<MailSelection | null>(null);
  const [sort] = useState<MailListSort>('default');
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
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

  const handleReselect = useCallback(() => {
    setDetailOpen(false);
    setScopedSelectedIds({ scopeKey: '', ids: new Set() });
  }, []);
  useShellRouteReselect('email', handleReselect);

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
        <View style={styles.headerTitleCluster}>
          <AppDrawerToggleButton
            testID="email-drawer-toggle"
            open={drawerOpen}
            onPress={handleToggleDrawer}
            accessibilityLabel={drawerOpen ? 'Close mail drawer' : 'Open mail drawer'}
          />
          <Pressable
            testID="email-mailbox-picker"
            onPress={handleToggleDrawer}
            accessibilityRole="button"
            accessibilityLabel={`Mailbox: ${headerTitle}`}
            style={({ pressed }) => [
              styles.headerTitleButton,
              { borderRadius: radii.sm },
              pressed && { backgroundColor: colors.bgHover },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[typography.heading, { color: colors.textPrimary }]}
            >
              {headerTitle}
            </Text>
          </Pressable>
        </View>
      ),
      rightActions: (
        <Pressable
          testID="email-compose-button"
          onPress={() => openComposer({ mode: 'new', source: 'email' })}
          accessibilityRole="button"
          accessibilityLabel="Compose new email"
          style={({ pressed }) => [
            styles.composeButton,
            { borderRadius: radii.sm },
            pressed && { backgroundColor: colors.bgHover },
          ]}
        >
          <SquarePen size={18} color={colors.accentText} strokeWidth={1.9} />
        </Pressable>
      ),
      hasAttachedStrip: false,
    }),
    [
      colors.accentText,
      colors.bgHover,
      colors.textPrimary,
      drawerOpen,
      handleToggleDrawer,
      headerTitle,
      radii.sm,
      typography.heading,
    ],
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
      extra?: { readonly destinationFolderId?: string; readonly wakeAt?: string },
    ) => {
      if (targets.length === 0) {
        return;
      }
      const messageIds = targets.flatMap((t) => t.messageIds);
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
        setOptimisticRemovedIds((prev) => {
          const next = new Set(prev);
          for (const target of targets) {
            next.add(target.id);
          }
          return next;
        });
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
        setStatusBanner('Saved offline — will sync when connected.');
      }
      void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
    },
    [
      apiClient,
      isOffline,
      queryClient,
      queueEngine,
      setOptimisticPatches,
      setOptimisticRemovedIds,
    ],
  );

  const handleSelectItem = useCallback(
    (item: EmailListItem) => {
      setSelectedItemId(item.id);
      setDetailOpen(true);
      if (!item.isRead && syncedPrefs.markReadDelay !== 'manual') {
        void applyTriageToItems([item], 'mark_read');
      }
    },
    [applyTriageToItems, syncedPrefs.markReadDelay],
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
      if (queueEngine) {
        void queueEngine.discardItem(item.recordId);
      }
      openComposer({
        mode: 'draft',
        draftId: item.serverDraftId ?? item.localDraftId ?? undefined,
        subject: item.subject,
        source: 'draft',
      });
    },
    [queueEngine],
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

  const detailPane = selectedItem
    ? renderDetailPane
      ? renderDetailPane(selectedItem)
      : <EmailDetailPreview item={selectedItem} now={now} />
    : emptyDetail;

  return (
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
        hasSelection={Boolean(selectedItem)}
        isDetailOpen={detailOpen}
        onBack={() => setDetailOpen(false)}
        backLabel={`Back to ${headerTitle}`}
      />
    </AppDrawer>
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
  headerTitleCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flex: 1,
    minWidth: 0,
  },
  headerTitleButton: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 6,
    justifyContent: 'center',
    flexShrink: 1,
  },
  composeButton: {
    minWidth: designChromeMetrics.touchTargetMin,
    minHeight: designChromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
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
  detailScroll: {
    gap: 12,
  },
  detailMetaRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 8,
  },
  detailSenderCol: {
    flex: 1,
    minWidth: 0,
  },
  detailSnippet: {
    lineHeight: 22,
  },
  detailActionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 8,
  },
  detailActionBtn: {
    minHeight: 38,
    paddingHorizontal: 12,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
});
