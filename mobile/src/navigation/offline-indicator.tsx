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
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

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
  listHeldForegroundPromptItems,
} from '../queue/PendingCalendarConfirmPrompt';
import { SyncIssuesSheet, listSyncIssueRecords } from '../queue/SyncIssuesSheet';
import { TASKS_QUERY_KEYS } from '../screens/tasks/query-keys';
import type { PendingChangeRecord } from '../storage/durable-db';
import type { DurableDriveStagingStore } from '../storage/durable-drive-staging';
import type { DurableNotesStagingStore } from '../storage/durable-notes-staging';
import type {
  DurableWave2StagingStore,
  TaskDescriptionConflictSnapshot,
} from '../storage/durable-wave2-staging';
import { HairlineDivider } from '../surfaces';
import { useTheme } from '../theme';
import { openInAppLink } from './link-router';

/**
 * Hysteresis settle window before switching an already-visible offline banner
 * between transient offline sub-reasons (e.g. `instance_unreachable` <->
 * `server_error`). Prevents rapid visual oscillation when concurrent requests
 * alternate between timeouts and HTTP 5xx responses while offline.
 */
export const OFFLINE_REASON_STABILIZE_MS = 4_000;

interface DisplayedOfflineBannerState {
  readonly status: 'offline' | 'reconnecting';
  readonly reason: InstanceReachabilityReason;
}

function shouldCommitOfflineVariantImmediately(
  current: DisplayedOfflineBannerState | null,
  next: DisplayedOfflineBannerState,
): boolean {
  if (!current) {
    return true;
  }
  if (current.status !== next.status) {
    return true;
  }
  // OS-level offline and TLS certificate errors are concrete signals, not
  // timeout-vs-5xx retry races.
  if (next.reason === 'network_offline' || next.reason === 'tls_error') {
    return true;
  }
  return false;
}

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
  /** Optional explicit Notes staging store (defaults to `useOptionalMobileRuntime()?.notesStagingStore`). */
  readonly notesStagingStore?: DurableNotesStagingStore | null;
  /** Optional explicit Drive staging store (defaults to `useOptionalMobileRuntime()?.driveStagingStore`). */
  readonly driveStagingStore?: DurableDriveStagingStore | null;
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
        detail: 'No internet connection',
        accessibilityLabel: 'Offline. No internet connection.',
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
  notesStagingStore: explicitNotesStagingStore,
  driveStagingStore: explicitDriveStagingStore,
  queueSnapshot: explicitQueueSnapshot,
  appState: explicitAppState,
}: OfflineIndicatorProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useContext(QueryClientContext);
  const insets = useSafeAreaInsets();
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
  const notesStagingStore =
    explicitNotesStagingStore !== undefined
      ? explicitNotesStagingStore
      : (mobileRuntime?.notesStagingStore ?? null);
  const driveStagingStore =
    explicitDriveStagingStore !== undefined
      ? explicitDriveStagingStore
      : (mobileRuntime?.driveStagingStore ?? null);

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
  // Held changes that pop the reconnect prompt: guest-emailing Calendar edits and
  // Note deletes that would break an active Share Link.
  const heldPromptItems = useMemo(() => listHeldForegroundPromptItems(snapshot), [snapshot]);
  const activeSyncingCount =
    snapshot.counts.pending + snapshot.counts.inFlight + snapshot.counts.waitingRetry;

  const effectiveDismissedPromptIds = useMemo(() => {
    if (dismissedPromptIds.size === 0) {
      return dismissedPromptIds;
    }
    const currentIds = new Set(heldPromptItems.map((item) => item.id));
    const next = new Set<string>();
    for (const id of dismissedPromptIds) {
      if (currentIds.has(id)) {
        next.add(id);
      }
    }
    return next;
  }, [dismissedPromptIds, heldPromptItems]);

  /** Hides the reconnect prompt for `record` until the app next returns from background. */
  const dismissHeldPromptItem = useCallback(
    (record: PendingChangeRecord) => {
      const currentIds = new Set(heldPromptItems.map((item) => item.id));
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
    },
    [heldPromptItems],
  );

  const handleReviewHeldCalendarItem = useCallback(
    (record: PendingChangeRecord) => {
      dismissHeldPromptItem(record);
      setSheetOpen(true);
    },
    [dismissHeldPromptItem],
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
  const incomingOfflineVariant: DisplayedOfflineBannerState | null =
    showOfflineBanner && state
      ? {
          status: state.status === 'reconnecting' ? 'reconnecting' : 'offline',
          reason: state.reason,
        }
      : null;

  const [stabilizedOffline, setStabilizedOffline] =
    useState<DisplayedOfflineBannerState | null>(incomingOfflineVariant);

  if (incomingOfflineVariant === null) {
    if (stabilizedOffline !== null) {
      setStabilizedOffline(null);
    }
  } else if (
    stabilizedOffline === null ||
    ((stabilizedOffline.status !== incomingOfflineVariant.status ||
      stabilizedOffline.reason !== incomingOfflineVariant.reason) &&
      shouldCommitOfflineVariantImmediately(stabilizedOffline, incomingOfflineVariant))
  ) {
    setStabilizedOffline(incomingOfflineVariant);
  }

  const incomingStatus = incomingOfflineVariant?.status ?? null;
  const incomingReason = incomingOfflineVariant?.reason ?? null;
  const needsDeferredCommit =
    incomingStatus !== null &&
    stabilizedOffline !== null &&
    (stabilizedOffline.status !== incomingStatus ||
      stabilizedOffline.reason !== incomingReason);

  useEffect(() => {
    if (!needsDeferredCommit || incomingStatus === null) {
      return;
    }
    const nextVariant: DisplayedOfflineBannerState = {
      status: incomingStatus,
      reason: incomingReason,
    };
    const timer = setTimeout(() => {
      setStabilizedOffline(nextVariant);
    }, OFFLINE_REASON_STABILIZE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [needsDeferredCommit, incomingStatus, incomingReason]);

  const displayedOffline =
    incomingOfflineVariant === null
      ? null
      : stabilizedOffline ?? incomingOfflineVariant;

  const showSyncIssuesBanner = syncIssues.length > 0;
  const hasUnreviewedHeldCalendar =
    isOnline &&
    appState === 'foreground' &&
    heldPromptItems.some((item) => !effectiveDismissedPromptIds.has(item.id));

  if (
    !showOfflineBanner &&
    !showSyncIssuesBanner &&
    !sheetOpen &&
    !hasUnreviewedHeldCalendar
  ) {
    return null;
  }

  const paddingLeft = surfaceMetrics.contentPaddingHorizontal;
  const paddingRight = Math.max(insets.right, surfaceMetrics.contentPaddingHorizontal);

  let offlineBanner: React.ReactNode = null;
  if (showOfflineBanner && displayedOffline) {
    const visibleStatus = displayedOffline.status;
    const visibleReason = displayedOffline.reason;
    const copy = resolveOfflineCopy(visibleStatus, visibleReason);

    const toneColor =
      copy.tone === 'danger'
        ? colors.statusErr
        : copy.tone === 'warn'
          ? colors.statusWarn
          : colors.textSecondary;

    const Icon =
      visibleStatus === 'reconnecting'
        ? RefreshCw
        : visibleReason === 'network_offline'
          ? WifiOff
          : visibleReason === 'tls_error'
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
          testID="offline-indicator-inner"
          style={[
            styles.inner,
            {
              paddingLeft,
              paddingRight,
              paddingVertical: spacing.sm,
              gap: spacing.sm,
            },
          ]}
        >
          <Icon size={16} color={toneColor} strokeWidth={2} style={styles.icon} />
          {/* Short copy that wraps rather than truncating mid-sentence on narrow phones or large text. */}
          <View style={styles.copy}>
            <Text style={[typography.secondary, styles.title, { color: colors.textPrimary }]}>
              {copy.title}
            </Text>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>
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
              paddingLeft,
              paddingRight,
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

  // Each sheet presents its own `SwipeDismissSheet`. Only one is ever mounted: opening
  // Sync issues hides the prompt, and a sheet the parent closes unmounts at once, so
  // iOS never stacks a modal on one that is still closing.
  return (
    <>
      {offlineBanner}
      {syncIssuesBanner}
      <SyncIssuesSheet
        visible={sheetOpen}
        onClose={() => setSheetOpen(false)}
        engine={queueEngine}
        stagingStore={stagingStore}
        notesStagingStore={notesStagingStore}
        driveStagingStore={driveStagingStore}
        snapshot={explicitQueueSnapshot}
        appState={appState}
        onOpenDescriptionConflict={handleOpenDescriptionConflict}
        onTaskDescriptionReloaded={handleTaskDescriptionReloaded}
      />
      {!sheetOpen && hasUnreviewedHeldCalendar ? (
        <PendingCalendarConfirmPrompt
          visible
          engine={queueEngine}
          snapshot={explicitQueueSnapshot}
          isOnline={isOnline}
          appState={appState}
          dismissedIds={effectiveDismissedPromptIds}
          onReview={handleReviewHeldCalendarItem}
          onDismissed={dismissHeldPromptItem}
        />
      ) : null}
    </>
  );
}

export interface CreateOfflineIndicatorRendererOptions {
  readonly onRetry?: () => void;
  readonly showWhileReconnecting?: boolean;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly stagingStore?: DurableWave2StagingStore | null;
  readonly notesStagingStore?: DurableNotesStagingStore | null;
  readonly driveStagingStore?: DurableDriveStagingStore | null;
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
        notesStagingStore={options.notesStagingStore}
        driveStagingStore={options.driveStagingStore}
        queueSnapshot={options.queueSnapshot}
      />
    );
  }
  return renderOfflineIndicator;
}

const styles = StyleSheet.create({
  container: {
    width: '100%',
    minWidth: 0,
    overflow: 'hidden',
  },
  inner: {
    width: '100%',
    minWidth: 0,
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
