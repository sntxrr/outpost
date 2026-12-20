import { QueryClientContext } from '@tanstack/react-query';
import {
  AlertTriangle,
  ChevronRight,
  CloudOff,
  RefreshCw,
  ShieldAlert,
  WifiOff,
} from 'lucide-react-native';
import React, {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';

import {
  useOptionalCoreRuntime,
  useOptionalMobileRuntime,
  type ForegroundAppState,
  type InstanceReachabilityReason,
  type InstanceReachabilityState,
  type OfflineIndicatorRenderer,
} from '../core';
import type {
  PendingChangesEngine,
  PendingChangesSnapshot,
  ReloadLatestTaskDescriptionResult,
} from '../queue';
import {
  PendingCalendarConfirmPrompt,
  listHeldAttendeeNotifyCalendarItems,
} from '../queue/PendingCalendarConfirmPrompt';
import { SyncIssuesSheet, listSyncIssueRecords } from '../queue/SyncIssuesSheet';
import { TASKS_QUERY_KEYS } from '../screens/tasks/query-keys';
import type { PendingChangeRecord } from '../storage/durable-db';
import type {
  DurableWave2StagingStore,
  TaskDescriptionConflictSnapshot,
} from '../storage/durable-wave2-staging';
import { HairlineDivider, MODAL_SUPPORTED_ORIENTATIONS } from '../surfaces';
import { useTheme } from '../theme';
import { openInAppLink } from './link-router';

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

export interface OfflineIndicatorProps {
  /**
   * Explicit Instance reachability state. When omitted, reads from
   * `useOptionalCoreRuntime()?.reachability`.
   */
  readonly reachability?: InstanceReachabilityState;
  /** Optional retry trigger (e.g. `syncEngine.triggerSyncNow`). */
  readonly onRetry?: () => void;
  /** Whether to show a subtle strip while `status === 'reconnecting'` (default `false`). */
  readonly showWhileReconnecting?: boolean;
  /** Optional explicit queue engine (defaults to `useOptionalMobileRuntime()?.queueEngine`). */
  readonly queueEngine?: PendingChangesEngine | null;
  /** Optional explicit Wave 2 staging store (defaults to `useOptionalMobileRuntime()?.wave2StagingStore`). */
  readonly stagingStore?: DurableWave2StagingStore | null;
  /** Optional explicit queue snapshot override (primarily for tests). */
  readonly queueSnapshot?: PendingChangesSnapshot;
  /** Optional explicit foreground app state (defaults to `useOptionalCoreRuntime()?.foregroundLifecycle.state`). */
  readonly appState?: ForegroundAppState;
}

export interface OfflineIndicatorCopy {
  readonly title: string;
  readonly detail: string;
  readonly accessibilityLabel: string;
  readonly tone: 'warn' | 'danger' | 'neutral';
}

export function shouldShowOfflineIndicator(
  state: InstanceReachabilityState | null | undefined,
  showWhileReconnecting = false,
): boolean {
  if (!state) {
    return false;
  }
  if (state.status === 'offline') {
    return true;
  }
  if (state.status === 'reconnecting' && showWhileReconnecting) {
    return true;
  }
  return false;
}

function resolveOfflineCopy(
  status: 'offline' | 'reconnecting',
  reason: InstanceReachabilityReason,
): OfflineIndicatorCopy {
  if (status === 'reconnecting') {
    return {
      title: 'Reconnecting to Outpost…',
      detail: 'Showing offline data until the Instance responds',
      accessibilityLabel:
        'Reconnecting to Outpost. Showing offline data until the Instance responds.',
      tone: 'neutral',
    };
  }

  switch (reason) {
    case 'network_offline':
      return {
        title: 'Offline',
        detail: 'No internet connection — showing offline data',
        accessibilityLabel: 'Offline. No internet connection. Showing offline data.',
        tone: 'warn',
      };
    case 'server_error':
      return {
        title: 'Outpost unavailable',
        detail: 'Server returned an error — retrying',
        accessibilityLabel: 'Outpost unavailable. Server returned an error, retrying.',
        tone: 'warn',
      };
    case 'tls_error':
      return {
        title: 'Cannot verify secure connection',
        detail: 'Check your Wi-Fi sign-in page or Instance certificate',
        accessibilityLabel:
          'Cannot verify secure connection. Check your Wi-Fi sign-in page or Instance certificate.',
        tone: 'warn',
      };
    case 'instance_unreachable':
    default:
      return {
        title: 'Cannot reach Outpost',
        detail: 'Showing offline data',
        accessibilityLabel: 'Cannot reach Outpost. Showing offline data.',
        tone: 'warn',
      };
  }
}

function resolveSyncIssuesBannerCopy(
  syncIssues: readonly PendingChangeRecord[],
  activeSyncingCount: number,
  heldCalendarCount: number,
): {
  readonly title: string;
  readonly detail: string;
  readonly tone: 'warn' | 'danger';
  readonly accessibilityLabel: string;
} {
  const count = syncIssues.length;
  const title = count === 1 ? '1 sync issue' : `${count} sync issues`;
  const hasFailed = syncIssues.some((item) => item.status === 'failed');
  const tone: 'warn' | 'danger' = hasFailed ? 'danger' : 'warn';

  let primaryDetail = 'Tap to review and resolve';
  if (heldCalendarCount > 0 && count === heldCalendarCount) {
    primaryDetail =
      heldCalendarCount === 1
        ? '1 calendar update waiting for confirmation'
        : `${heldCalendarCount} calendar updates waiting for confirmation`;
  } else if (syncIssues.every((item) => item.status === 'conflict')) {
    primaryDetail = 'Conflict needs your review';
  }

  const detail =
    activeSyncingCount > 0
      ? `${primaryDetail} · ${activeSyncingCount} other ${
          activeSyncingCount === 1 ? 'change' : 'changes'
        } syncing`
      : primaryDetail;

  return {
    title,
    detail,
    tone,
    accessibilityLabel: `${title}. ${detail}.`,
  };
}

/**
 * Edge-to-edge Flat Architectural Instance-reachability & Sync issues host
 * designed for `AppShell`'s `offlineIndicator` slot.
 *
 * - Driven by actual Instance reachability for the offline strip.
 * - Subscribes to `PendingChangesEngine` (via `useOptionalMobileRuntime()` or
 *   explicit prop) to surface a non-blocking **Sync issues** banner opening
 *   `SyncIssuesSheet` whenever any item enters `conflict`, `failed`, or
 *   `waiting_user`.
 * - Automatically surfaces `PendingCalendarConfirmPrompt` ("Send updated
 *   invitations?") when online and in the foreground with a held offline
 *   Calendar attendee-notifying edit.
 */
export function OfflineIndicator({
  reachability: explicitReachability,
  onRetry,
  showWhileReconnecting = false,
  queueEngine: explicitQueueEngine,
  stagingStore: explicitStagingStore,
  queueSnapshot: explicitQueueSnapshot,
  appState: explicitAppState,
}: OfflineIndicatorProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useContext(QueryClientContext);
  const { theme } = useTheme();
  const { colors, spacing, typography, radii, surfaceMetrics } = theme;

  const queueEngine =
    explicitQueueEngine !== undefined
      ? explicitQueueEngine
      : (mobileRuntime?.queueEngine ?? null);
  const stagingStore =
    explicitStagingStore !== undefined
      ? explicitStagingStore
      : (mobileRuntime?.wave2StagingStore ?? null);

  const subscribe = useCallback(
    (listener: () => void) => (queueEngine ? queueEngine.subscribe(listener) : () => undefined),
    [queueEngine],
  );
  const getSnapshot = useCallback(
    () => (queueEngine ? queueEngine.getSnapshot() : EMPTY_QUEUE_SNAPSHOT),
    [queueEngine],
  );
  const subscribedSnapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const snapshot = explicitQueueSnapshot ?? subscribedSnapshot;

  const [sheetOpen, setSheetOpen] = useState(false);
  const [dismissedPromptIds, setDismissedPromptIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  // N2: Clear dismissed prompt IDs when the app returns to foreground after
  // backgrounding so unresolved held attendee invites re-prompt politely.
  const sawBackgroundRef = useRef(false);
  const foregroundSubscribe = coreRuntime?.foregroundLifecycle.subscribe;
  useEffect(() => {
    if (!foregroundSubscribe) {
      return;
    }
    return foregroundSubscribe((nextState) => {
      if (nextState === 'background') {
        sawBackgroundRef.current = true;
      } else if (nextState === 'foreground' && sawBackgroundRef.current) {
        sawBackgroundRef.current = false;
        setDismissedPromptIds((prev) => (prev.size === 0 ? prev : new Set()));
      }
    });
  }, [foregroundSubscribe]);

  const state = explicitReachability ?? coreRuntime?.reachability;
  const appState: ForegroundAppState =
    explicitAppState ?? coreRuntime?.foregroundLifecycle.state ?? 'foreground';
  const isOnline = state?.status === 'online';

  const syncIssues = useMemo(() => listSyncIssueRecords(snapshot), [snapshot]);
  const heldCalendarItems = useMemo(
    () => listHeldAttendeeNotifyCalendarItems(snapshot),
    [snapshot],
  );
  const activeSyncingCount =
    snapshot.counts.pending + snapshot.counts.inFlight + snapshot.counts.waitingRetry;

  const effectiveDismissedPromptIds = useMemo(() => {
    if (dismissedPromptIds.size === 0) {
      return dismissedPromptIds;
    }
    const currentIds = new Set(heldCalendarItems.map((item) => item.id));
    const next = new Set<string>();
    for (const id of dismissedPromptIds) {
      if (currentIds.has(id)) {
        next.add(id);
      }
    }
    return next;
  }, [dismissedPromptIds, heldCalendarItems]);

  const handleReviewHeldCalendarItem = useCallback(
    (record: PendingChangeRecord) => {
      const currentIds = new Set(heldCalendarItems.map((item) => item.id));
      setDismissedPromptIds((prev) => {
        const next = new Set<string>();
        for (const id of prev) {
          if (currentIds.has(id)) {
            next.add(id);
          }
        }
        next.add(record.id);
        return next;
      });
      setSheetOpen(true);
    },
    [heldCalendarItems],
  );

  const handleOpenDescriptionConflict = useCallback(
    (record: PendingChangeRecord, conflict: TaskDescriptionConflictSnapshot | null) => {
      setSheetOpen(false);
      const payload =
        record.payload && typeof record.payload === 'object'
          ? (record.payload as Record<string, unknown>)
          : null;
      const taskId = (
        conflict?.taskId ||
        record.entityId ||
        (typeof payload?.serverTaskId === 'string' ? payload.serverTaskId : '') ||
        (typeof payload?.localTaskId === 'string' ? payload.localTaskId : '')
      ).trim();
      if (!taskId) {
        return;
      }
      openInAppLink(`outpost-item://task/${encodeURIComponent(taskId)}`, {
        label: record.displayLabel ?? undefined,
      });
    },
    [],
  );

  const handleTaskDescriptionReloaded = useCallback(
    (result: ReloadLatestTaskDescriptionResult) => {
      if (!queryClient) {
        return;
      }
      void queryClient.invalidateQueries({
        queryKey: TASKS_QUERY_KEYS.detail(result.taskId),
      });
      void queryClient.invalidateQueries({
        queryKey: TASKS_QUERY_KEYS.root,
      });
    },
    [queryClient],
  );

  const showOfflineBanner = Boolean(
    state && shouldShowOfflineIndicator(state, showWhileReconnecting),
  );
  const showSyncIssuesBanner = syncIssues.length > 0;
  const hasUnreviewedHeldCalendar =
    isOnline &&
    appState === 'foreground' &&
    heldCalendarItems.some((item) => !effectiveDismissedPromptIds.has(item.id));

  if (
    !showOfflineBanner &&
    !showSyncIssuesBanner &&
    !sheetOpen &&
    !hasUnreviewedHeldCalendar
  ) {
    return null;
  }

  let offlineBanner: React.ReactNode = null;
  if (showOfflineBanner && state) {
    const visibleStatus: 'offline' | 'reconnecting' =
      state.status === 'reconnecting' ? 'reconnecting' : 'offline';
    const copy = resolveOfflineCopy(visibleStatus, state.reason);

    const toneColor =
      copy.tone === 'danger'
        ? colors.statusErr
        : copy.tone === 'warn'
          ? colors.statusWarn
          : colors.textSecondary;

    const Icon =
      visibleStatus === 'reconnecting'
        ? RefreshCw
        : state.reason === 'network_offline'
          ? WifiOff
          : state.reason === 'tls_error'
            ? ShieldAlert
            : CloudOff;

    offlineBanner = (
      <View
        testID="offline-indicator"
        accessibilityRole="alert"
        accessibilityLiveRegion="polite"
        accessibilityLabel={copy.accessibilityLabel}
        style={[
          styles.container,
          {
            backgroundColor: colors.bgSubtle,
          },
        ]}
      >
        <View
          style={[
            styles.inner,
            {
              paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
              paddingVertical: spacing.sm,
              gap: spacing.sm,
            },
          ]}
        >
          <Icon size={16} color={toneColor} strokeWidth={2} style={styles.icon} />
          <View style={styles.copy}>
            <Text
              numberOfLines={1}
              style={[typography.secondary, styles.title, { color: colors.textPrimary }]}
            >
              {copy.title}
            </Text>
            <Text
              numberOfLines={1}
              style={[typography.caption, { color: colors.textSecondary }]}
            >
              {copy.detail}
            </Text>
          </View>
          {onRetry ? (
            <Pressable
              testID="offline-indicator-retry"
              onPress={onRetry}
              accessibilityRole="button"
              accessibilityLabel="Retry connection"
              hitSlop={8}
              style={({ pressed }) => [
                styles.retryButton,
                {
                  borderRadius: radii.sm,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                },
              ]}
            >
              <Text style={[typography.caption, styles.retryText, { color: colors.accentText }]}>
                Retry
              </Text>
            </Pressable>
          ) : null}
        </View>
        <HairlineDivider />
      </View>
    );
  }

  let syncIssuesBanner: React.ReactNode = null;
  if (showSyncIssuesBanner) {
    const issueCopy = resolveSyncIssuesBannerCopy(
      syncIssues,
      activeSyncingCount,
      heldCalendarItems.length,
    );
    const issueToneColor =
      issueCopy.tone === 'danger' ? colors.statusErr : colors.statusWarn;

    syncIssuesBanner = (
      <View style={[styles.container, { backgroundColor: colors.bgSubtle }]}>
        <Pressable
          testID="sync-issues-banner"
          onPress={() => setSheetOpen(true)}
          accessibilityRole="button"
          accessibilityLabel={issueCopy.accessibilityLabel}
          style={({ pressed }) => [
            styles.inner,
            styles.syncBannerRow,
            {
              paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
              paddingVertical: spacing.sm,
              gap: spacing.sm,
              backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
            },
          ]}
        >
          <AlertTriangle
            size={16}
            color={issueToneColor}
            strokeWidth={2}
            style={styles.icon}
          />
          <View style={styles.copy}>
            <Text
              numberOfLines={1}
              style={[typography.secondary, styles.title, { color: colors.textPrimary }]}
            >
              {issueCopy.title}
            </Text>
            <Text
              numberOfLines={1}
              style={[typography.caption, { color: colors.textSecondary }]}
            >
              {issueCopy.detail}
            </Text>
          </View>
          <View style={styles.reviewAction}>
            <Text style={[typography.caption, styles.retryText, { color: colors.accentText }]}>
              Review
            </Text>
            <ChevronRight size={15} color={colors.accentText} strokeWidth={2} />
          </View>
        </Pressable>
        <HairlineDivider />
      </View>
    );
  }

  const activeModalMode: 'sheet' | 'calendar_prompt' | null = sheetOpen
    ? 'sheet'
    : hasUnreviewedHeldCalendar
      ? 'calendar_prompt'
      : null;

  const handleModalRequestClose = () => {
    if (activeModalMode === 'sheet') {
      setSheetOpen(false);
    } else if (activeModalMode === 'calendar_prompt') {
      const nextHeld = heldCalendarItems.find(
        (item) => !effectiveDismissedPromptIds.has(item.id),
      );
      if (nextHeld) {
        handleReviewHeldCalendarItem(nextHeld);
      }
    }
  };

  return (
    <>
      {offlineBanner}
      {syncIssuesBanner}
      {activeModalMode !== null ? (
        <Modal
          visible
          transparent
          animationType="fade"
          supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
          onRequestClose={handleModalRequestClose}
        >
          {activeModalMode === 'sheet' ? (
            <SyncIssuesSheet
              embedded
              visible
              onClose={() => setSheetOpen(false)}
              engine={queueEngine}
              stagingStore={stagingStore}
              snapshot={explicitQueueSnapshot}
              appState={appState}
              onOpenDescriptionConflict={handleOpenDescriptionConflict}
              onTaskDescriptionReloaded={handleTaskDescriptionReloaded}
            />
          ) : (
            <PendingCalendarConfirmPrompt
              embedded
              visible
              engine={queueEngine}
              snapshot={explicitQueueSnapshot}
              isOnline={isOnline}
              appState={appState}
              dismissedIds={effectiveDismissedPromptIds}
              onReview={handleReviewHeldCalendarItem}
            />
          )}
        </Modal>
      ) : null}
    </>
  );
}

export interface CreateOfflineIndicatorRendererOptions {
  readonly onRetry?: () => void;
  readonly showWhileReconnecting?: boolean;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly stagingStore?: DurableWave2StagingStore | null;
  readonly queueSnapshot?: PendingChangesSnapshot;
}

/**
 * Factory producing an `OfflineIndicatorRenderer` compatible with
 * `RootProviders`'s `renderOfflineIndicator` prop.
 *
 * Returns `null` when online and healthy (zero sync issues and zero held
 * Calendar items) so `AppShell` keeps `hasTopBanner = false` (preserving
 * `ShellHeader`'s attached-strip border omission on Calendar) and omits
 * `shell-offline-indicator-slot` cleanly. `useOfflineIndicatorSlot` subscribes
 * to `queueEngine` so the slot wakes up reactively whenever any item enters
 * `conflict`, `failed`, or `waiting_user`.
 */
export function createOfflineIndicatorRenderer(
  options: CreateOfflineIndicatorRendererOptions = {},
): OfflineIndicatorRenderer {
  const showWhileReconnecting = options.showWhileReconnecting ?? false;
  function renderOfflineIndicator(state: InstanceReachabilityState) {
    const showOffline = shouldShowOfflineIndicator(state, showWhileReconnecting);
    const snapshot = options.queueSnapshot ?? options.queueEngine?.getSnapshot();
    const hasSyncIssues = snapshot ? listSyncIssueRecords(snapshot).length > 0 : false;
    if (!showOffline && !hasSyncIssues) {
      return null;
    }
    return (
      <OfflineIndicator
        reachability={state}
        onRetry={options.onRetry}
        showWhileReconnecting={showWhileReconnecting}
        queueEngine={options.queueEngine}
        stagingStore={options.stagingStore}
        queueSnapshot={options.queueSnapshot}
      />
    );
  }
  return renderOfflineIndicator;
}

const styles = StyleSheet.create({
  container: {
    width: '100%',
  },
  inner: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 40,
  },
  syncBannerRow: {
    minHeight: 44,
  },
  icon: {
    flexShrink: 0,
  },
  copy: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  title: {
    fontWeight: '600',
  },
  retryButton: {
    minHeight: 32,
    paddingHorizontal: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  retryText: {
    fontWeight: '600',
  },
  reviewAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    flexShrink: 0,
  },
});
