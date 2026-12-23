import {
  Activity,
  FlaskConical,
  Play,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react-native';
import React, { useCallback, useSyncExternalStore } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import type { StartupStorageError } from '../../core/mobile-runtime-context';
import type { PendingChangesEngine } from '../../queue/engine';
import type { PendingChangesRegistry, PendingChangesSnapshot } from '../../queue/types';
import { WaitingToSendRow } from '../../queue/WaitingToSendRow';
import type { PendingChangeRecord, PendingChangeStatus } from '../../storage/durable-db';
import type { MobileSyncEngine } from '../../sync/engine';
import type { SyncEngineSnapshot } from '../../sync/types';
import {
  HairlineDivider,
  SurfaceCard,
  SurfaceSection,
  WorkSurface,
} from '../../surfaces';
import { useTheme } from '../../theme';
import {
  DEV_DIAGNOSTICS_TEST_ACTION,
  formatIdempotencyKeyPrefix,
  isDevDiagnosticsEnabled,
  registerDevDiagnosticsTestAction,
} from './dev-diagnostics';

export interface DevSyncDiagnosticsScreenProps {
  /** Explicit sync snapshot (or omit and pass `syncEngine`). */
  readonly syncSnapshot?: SyncEngineSnapshot;
  /** Optional live `MobileSyncEngine` subscribed automatically when `syncSnapshot` is omitted. */
  readonly syncEngine?: MobileSyncEngine;
  /** Explicit queue snapshot (or omit and pass `queueEngine`). */
  readonly queueSnapshot?: PendingChangesSnapshot;
  /** Optional live `PendingChangesEngine` subscribed automatically when `queueSnapshot` is omitted. */
  readonly queueEngine?: PendingChangesEngine;
  /**
   * Optional queue registry paired with `queueEngine`. When both are supplied
   * and `onEnqueueTestChange` is omitted, the screen provides a built-in dev-only
   * trigger that registers `DEV_DIAGNOSTICS_TEST_ACTION`, enqueues a test change,
   * and flushes the queue.
   */
  readonly queueRegistry?: PendingChangesRegistry;
  /**
   * Explicit gate override. Defaults to `isDevDiagnosticsEnabled()` so production
   * builds do not expose dev diagnostics or test triggers by default.
   */
  readonly enabled?: boolean;
  readonly onTriggerSyncNow?: () => void;
  readonly onFlushQueue?: () => void | Promise<unknown>;
  readonly onRetryAll?: () => void | Promise<unknown>;
  readonly onRetryItem?: (id: string) => void | Promise<unknown>;
  readonly onDiscardItem?: (id: string) => void | Promise<unknown>;
  /** Dev-only trigger to enqueue and flush a test change through the real queue engine. */
  readonly onEnqueueTestChange?: () => void | Promise<unknown>;
  /** Active signed-in startup/storage failure, if local storage failed to open (#1308). */
  readonly startupStorageError?: StartupStorageError | null;
  /** Recent startup/storage failure records captured during this session (#1308). */
  readonly startupStorageErrors?: readonly StartupStorageError[];
  /** True while a startup storage retry is in flight. */
  readonly retryingStartupStorage?: boolean;
  /** Retries opening signed-in local storage and starting sync/queue engines. */
  readonly onRetryStartupStorage?: () => void;
}

const DEFAULT_SYNC_SNAPSHOT: SyncEngineSnapshot = {
  cursor: null,
  sseState: 'idle',
  lastSyncAt: null,
  reachability: {
    status: 'unknown',
    lastReachableAt: null,
    reason: null,
  },
  retryAttempt: 0,
  lastError: null,
};

const DEFAULT_QUEUE_SNAPSHOT: PendingChangesSnapshot = {
  engineState: 'stopped',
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

function formatStatusLabel(status: PendingChangeStatus): string {
  switch (status) {
    case 'pending':
      return 'Pending';
    case 'in_flight':
      return 'In flight';
    case 'failed':
      return 'Failed';
    case 'conflict':
      return 'Conflict';
    case 'waiting_user':
      return 'Waiting user';
  }
}

/**
 * Dev-build diagnostics screen inspecting `SyncEngineSnapshot` (`cursor`,
 * `sseState`, `lastSyncAt`, `reachability`) and queued `Pending Changes` rows
 * with manual Retry / Discard / Flush / Test triggers in Flat Architectural style (#1032, #1046).
 */
export function DevSyncDiagnosticsScreen({
  syncSnapshot: explicitSyncSnapshot,
  syncEngine,
  queueSnapshot: explicitQueueSnapshot,
  queueEngine,
  queueRegistry,
  enabled,
  onTriggerSyncNow,
  onFlushQueue,
  onRetryAll,
  onRetryItem,
  onDiscardItem,
  onEnqueueTestChange,
  startupStorageError = null,
  startupStorageErrors,
  retryingStartupStorage = false,
  onRetryStartupStorage,
}: DevSyncDiagnosticsScreenProps) {
  const isEnabled = enabled ?? isDevDiagnosticsEnabled();

  const subscribeSync = useCallback(
    (listener: () => void) => (syncEngine ? syncEngine.subscribe(listener) : () => undefined),
    [syncEngine],
  );
  const getSyncSnap = useCallback(
    () => (syncEngine ? syncEngine.getSnapshot() : DEFAULT_SYNC_SNAPSHOT),
    [syncEngine],
  );
  const liveSyncSnapshot = useSyncExternalStore(subscribeSync, getSyncSnap, getSyncSnap);

  const subscribeQueue = useCallback(
    (listener: () => void) => (queueEngine ? queueEngine.subscribe(listener) : () => undefined),
    [queueEngine],
  );
  const getQueueSnap = useCallback(
    () => (queueEngine ? queueEngine.getSnapshot() : DEFAULT_QUEUE_SNAPSHOT),
    [queueEngine],
  );
  const liveQueueSnapshot = useSyncExternalStore(subscribeQueue, getQueueSnap, getQueueSnap);

  const { theme } = useTheme();

  if (!isEnabled) {
    return null;
  }

  const sync = explicitSyncSnapshot ?? liveSyncSnapshot;
  const queue = explicitQueueSnapshot ?? liveQueueSnapshot;
  const { colors, spacing, typography, radii, surfaceMetrics } = theme;

  const handleTriggerSync =
    onTriggerSyncNow ?? (syncEngine ? () => syncEngine.triggerSyncNow() : undefined);
  const handleFlushQueue =
    onFlushQueue ??
    (queueEngine ? () => void queueEngine.flush({ ignoreBackoff: true }) : undefined);
  const handleRetryAll =
    onRetryAll ?? (queueEngine ? () => void queueEngine.retryAll() : undefined);
  const handleRetryItem =
    onRetryItem ?? (queueEngine ? (id: string) => void queueEngine.retryItem(id) : undefined);
  const handleDiscardItem =
    onDiscardItem ?? (queueEngine ? (id: string) => void queueEngine.discardItem(id) : undefined);
  const handleEnqueueTestChange =
    onEnqueueTestChange ??
    (queueEngine && queueRegistry
      ? async () => {
          if (!queueRegistry.has(DEV_DIAGNOSTICS_TEST_ACTION)) {
            registerDevDiagnosticsTestAction(queueRegistry);
          }
          await queueEngine.enqueue({
            itemKey: 'dev:diagnostics_ping',
            entityType: 'dev_diagnostics',
            entityId: 'ping',
            action: DEV_DIAGNOSTICS_TEST_ACTION,
            payload: { note: 'Dev diagnostics probe' },
            displayLabel: 'Dev sync test change',
          });
          await queueEngine.flush({ ignoreBackoff: true });
        }
      : undefined);

  const reachabilityText = sync.reachability.reason
    ? `${sync.reachability.status} (${sync.reachability.reason})`
    : sync.reachability.status;

  const recordedStartupErrors: readonly StartupStorageError[] =
    startupStorageErrors ?? (startupStorageError ? [startupStorageError] : []);

  const statusToneColor = (status: PendingChangeStatus): string => {
    switch (status) {
      case 'failed':
        return colors.statusErr;
      case 'conflict':
      case 'waiting_user':
        return colors.statusWarn;
      case 'in_flight':
        return colors.accentText;
      case 'pending':
      default:
        return colors.textSecondary;
    }
  };

  const renderMetricRow = (
    label: string,
    value: string,
    valueTestID: string,
    isLast = false,
    toneColor?: string,
  ) => (
    <View
      style={[
        styles.metricRow,
        {
          paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
          paddingVertical: spacing.sm,
          borderBottomWidth: isLast ? 0 : 1,
          borderBottomColor: colors.borderHairline,
        },
      ]}
    >
      <Text style={[typography.secondary, { color: colors.textSecondary }]}>{label}</Text>
      <Text
        testID={valueTestID}
        numberOfLines={2}
        style={[
          typography.monoSmall,
          styles.metricValue,
          { color: toneColor ?? colors.textPrimary },
        ]}
      >
        {value}
      </Text>
    </View>
  );

  const renderQueueItem = (item: PendingChangeRecord, index: number) => {
    const isLast = index === queue.items.length - 1;
    const tone = statusToneColor(item.status);
    return (
      <SurfaceCard key={item.id} testID={`diag-queue-item-${item.id}`} isLast={isLast}>
        <View style={{ gap: spacing.xs }}>
          <View style={styles.itemHeaderRow}>
            <Text
              numberOfLines={1}
              style={[typography.monoSmall, styles.itemAction, { color: colors.textPrimary }]}
            >
              {item.action}
            </Text>
            <View
              style={[
                styles.statusBadge,
                {
                  borderRadius: radii.xs,
                  borderColor: tone,
                  backgroundColor: colors.bgSubtle,
                },
              ]}
            >
              <Text style={[typography.micro, { color: tone }]}>
                {formatStatusLabel(item.status)}
              </Text>
            </View>
          </View>

          {item.displayLabel ? (
            <Text style={[typography.secondary, { color: colors.textPrimary }]}>
              {item.displayLabel}
            </Text>
          ) : null}

          <View style={styles.metaGrid}>
            <Text style={[typography.monoSmall, { color: colors.textSecondary }]}>
              {item.itemKey}
            </Text>
            <Text style={[typography.monoSmall, styles.tabular, { color: colors.textMuted }]}>
              {`Attempts: ${item.attemptCount}`}
            </Text>
          </View>

          <View style={styles.metaGrid}>
            <Text style={[typography.monoSmall, { color: colors.textMuted }]}>
              {formatIdempotencyKeyPrefix(item.idempotencyKey)}
            </Text>
            {item.ifMatch ? (
              <Text
                numberOfLines={1}
                style={[typography.monoSmall, { color: colors.textMuted }]}
              >
                {`If-Match: ${item.ifMatch}`}
              </Text>
            ) : null}
          </View>

          {item.nextRetryAt ? (
            <Text style={[typography.monoSmall, { color: colors.textMuted }]}>
              {`Next retry: ${item.nextRetryAt}`}
            </Text>
          ) : null}

          {item.lastError ? (
            <Text style={[typography.caption, { color: colors.statusErr }]}>
              {item.lastErrorCode ? `${item.lastErrorCode}: ${item.lastError}` : item.lastError}
            </Text>
          ) : null}

          {handleRetryItem || handleDiscardItem ? (
            <View style={[styles.itemActionsRow, { marginTop: spacing.xs, gap: spacing.sm }]}>
              {handleRetryItem ? (
                <Pressable
                  testID={`diag-retry-${item.id}`}
                  onPress={() => handleRetryItem(item.id)}
                  accessibilityRole="button"
                  accessibilityLabel={`Retry ${item.action}`}
                  style={({ pressed }) => [
                    styles.actionButton,
                    {
                      borderRadius: radii.xs,
                      borderColor: colors.borderHairline,
                      backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    },
                  ]}
                >
                  <RotateCcw size={13} color={colors.accentText} strokeWidth={2} />
                  <Text style={[typography.caption, styles.actionText, { color: colors.accentText }]}>
                    Retry
                  </Text>
                </Pressable>
              ) : null}

              {handleDiscardItem ? (
                <Pressable
                  testID={`diag-discard-${item.id}`}
                  onPress={() => handleDiscardItem(item.id)}
                  accessibilityRole="button"
                  accessibilityLabel={`Discard ${item.action}`}
                  style={({ pressed }) => [
                    styles.actionButton,
                    {
                      borderRadius: radii.xs,
                      borderColor: colors.borderHairline,
                      backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    },
                  ]}
                >
                  <Trash2 size={13} color={colors.statusErr} strokeWidth={2} />
                  <Text style={[typography.caption, styles.actionText, { color: colors.statusErr }]}>
                    Discard
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>
      </SurfaceCard>
    );
  };

  return (
    <WorkSurface testID="dev-sync-diagnostics-screen">
      <ScrollView
        contentContainerStyle={{ paddingBottom: spacing.xxxl }}
        showsVerticalScrollIndicator={false}
      >
        <View
          style={[
            styles.devBanner,
            {
              paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
              paddingVertical: spacing.sm,
              backgroundColor: colors.bgSubtle,
              gap: spacing.xs,
            },
          ]}
        >
          <Activity size={15} color={colors.accentText} strokeWidth={2} />
          <Text style={[typography.secondary, styles.devBannerText, { color: colors.textPrimary }]}>
            Dev Sync &amp; Queue Diagnostics
          </Text>
          <View
            style={[
              styles.devPill,
              {
                borderRadius: radii.xs,
                borderColor: colors.borderHairline,
                backgroundColor: colors.bgCanvas,
              },
            ]}
          >
            <Text style={[typography.micro, { color: colors.textMuted }]}>DEV</Text>
          </View>
        </View>
        <HairlineDivider />

        <WaitingToSendRow snapshot={queue} onRetry={handleRetryAll} />

        <SurfaceSection
          title="Startup & storage"
          description="Local storage initialization and signed-in session startup status."
          grouped
        >
          {renderMetricRow(
            'Status',
            startupStorageError ? `Failed (${startupStorageError.stage})` : 'OK',
            'diag-storage-status',
            recordedStartupErrors.length === 0 && !(startupStorageError && onRetryStartupStorage),
            startupStorageError ? colors.statusErr : colors.statusOk,
          )}
          {startupStorageError && onRetryStartupStorage ? (
            <View
              style={[
                styles.toolbarRow,
                {
                  paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
                  paddingVertical: spacing.sm,
                  borderBottomWidth: recordedStartupErrors.length > 0 ? 1 : 0,
                  borderBottomColor: colors.borderHairline,
                  gap: spacing.sm,
                },
              ]}
            >
              <Pressable
                testID="diag-retry-startup-storage"
                onPress={onRetryStartupStorage}
                disabled={retryingStartupStorage}
                accessibilityRole="button"
                accessibilityLabel="Retry opening local storage"
                accessibilityState={{ disabled: retryingStartupStorage }}
                style={({ pressed }) => [
                  styles.actionButton,
                  {
                    borderRadius: radii.xs,
                    borderColor: colors.borderHairline,
                    backgroundColor:
                      pressed && !retryingStartupStorage ? colors.bgHover : colors.bgSubtle,
                    opacity: retryingStartupStorage ? 0.6 : 1,
                  },
                ]}
              >
                <RotateCcw size={13} color={colors.accentText} strokeWidth={2} />
                <Text style={[typography.caption, styles.actionText, { color: colors.accentText }]}>
                  {retryingStartupStorage ? 'Retrying…' : 'Retry storage boot'}
                </Text>
              </Pressable>
            </View>
          ) : null}
          {recordedStartupErrors.length === 0 ? (
            <SurfaceCard testID="diag-startup-errors-empty" isLast>
              <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                No startup or storage errors recorded.
              </Text>
            </SurfaceCard>
          ) : (
            recordedStartupErrors.map((entry, idx) => (
              <SurfaceCard
                key={`${entry.occurredAt}-${entry.attemptCount}-${idx}`}
                testID={`diag-startup-error-${idx}`}
                isLast={idx === recordedStartupErrors.length - 1}
              >
                <View style={{ gap: spacing.xs }}>
                  <View style={styles.itemHeaderRow}>
                    <Text
                      numberOfLines={1}
                      style={[typography.monoSmall, styles.itemAction, { color: colors.statusErr }]}
                    >
                      {entry.code ? `${entry.stage} · ${entry.code}` : entry.stage}
                    </Text>
                    <Text
                      style={[typography.monoSmall, styles.tabular, { color: colors.textMuted }]}
                    >
                      {`Attempts: ${entry.attemptCount}`}
                    </Text>
                  </View>
                  <Text style={[typography.caption, { color: colors.textPrimary }]}>
                    {entry.message}
                  </Text>
                  <Text style={[typography.monoSmall, { color: colors.textMuted }]}>
                    {entry.occurredAt}
                  </Text>
                </View>
              </SurfaceCard>
            ))
          )}
        </SurfaceSection>

        <SurfaceSection
          title="Sync engine"
          description="Delta catch-up cursor, foreground SSE state, and Instance reachability."
          grouped
        >
          {renderMetricRow('Cursor', sync.cursor ?? '—', 'diag-sync-cursor')}
          {renderMetricRow('SSE state', sync.sseState, 'diag-sync-sse-state')}
          {renderMetricRow(
            'Reachability',
            reachabilityText,
            'diag-sync-reachability',
            false,
            sync.reachability.status === 'offline'
              ? colors.statusWarn
              : sync.reachability.status === 'online'
                ? colors.statusOk
                : colors.textPrimary,
          )}
          {renderMetricRow(
            'Last sync',
            sync.lastSyncAt ?? 'Never',
            'diag-sync-last-sync',
            !sync.lastError && !handleTriggerSync,
          )}
          {sync.lastError
            ? renderMetricRow(
                'Last error',
                sync.lastError,
                'diag-sync-last-error',
                !handleTriggerSync,
                colors.statusErr,
              )
            : null}
          {handleTriggerSync ? (
            <View
              style={[
                styles.toolbarRow,
                {
                  paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
                  paddingVertical: spacing.sm,
                  gap: spacing.sm,
                },
              ]}
            >
              <Pressable
                testID="diag-trigger-sync"
                onPress={handleTriggerSync}
                accessibilityRole="button"
                accessibilityLabel="Trigger sync now"
                style={({ pressed }) => [
                  styles.actionButton,
                  {
                    borderRadius: radii.xs,
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  },
                ]}
              >
                <RefreshCw size={13} color={colors.accentText} strokeWidth={2} />
                <Text style={[typography.caption, styles.actionText, { color: colors.accentText }]}>
                  Sync now
                </Text>
              </Pressable>
            </View>
          ) : null}
        </SurfaceSection>

        <SurfaceSection
          title={`Pending Changes (${queue.counts.total})`}
          description={`Engine: ${queue.engineState} · Pending: ${queue.counts.pending} · Retry wait: ${queue.counts.waitingRetry} · Stuck: ${queue.counts.stuck}`}
          grouped
        >
          {handleFlushQueue || handleRetryAll || handleEnqueueTestChange ? (
            <View
              style={[
                styles.toolbarRow,
                {
                  paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
                  paddingVertical: spacing.sm,
                  borderBottomWidth: 1,
                  borderBottomColor: colors.borderHairline,
                  gap: spacing.sm,
                },
              ]}
            >
              {handleFlushQueue ? (
                <Pressable
                  testID="diag-flush-queue"
                  onPress={() => void handleFlushQueue()}
                  accessibilityRole="button"
                  accessibilityLabel="Flush pending changes queue"
                  style={({ pressed }) => [
                    styles.actionButton,
                    {
                      borderRadius: radii.xs,
                      borderColor: colors.borderHairline,
                      backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    },
                  ]}
                >
                  <Play size={13} color={colors.accentText} strokeWidth={2} />
                  <Text style={[typography.caption, styles.actionText, { color: colors.accentText }]}>
                    Flush queue
                  </Text>
                </Pressable>
              ) : null}

              {handleRetryAll &&
              (queue.counts.failed > 0 ||
                queue.counts.waitingUser > 0 ||
                queue.counts.waitingRetry > 0) ? (
                <Pressable
                  testID="diag-retry-all"
                  onPress={() => void handleRetryAll()}
                  accessibilityRole="button"
                  accessibilityLabel="Retry all stuck pending changes"
                  style={({ pressed }) => [
                    styles.actionButton,
                    {
                      borderRadius: radii.xs,
                      borderColor: colors.borderHairline,
                      backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    },
                  ]}
                >
                  <RotateCcw size={13} color={colors.accentText} strokeWidth={2} />
                  <Text style={[typography.caption, styles.actionText, { color: colors.accentText }]}>
                    Retry all
                  </Text>
                </Pressable>
              ) : null}

              {handleEnqueueTestChange ? (
                <Pressable
                  testID="diag-enqueue-test-change"
                  onPress={() => void handleEnqueueTestChange()}
                  accessibilityRole="button"
                  accessibilityLabel="Enqueue dev test change"
                  style={({ pressed }) => [
                    styles.actionButton,
                    {
                      borderRadius: radii.xs,
                      borderColor: colors.borderHairline,
                      backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    },
                  ]}
                >
                  <FlaskConical size={13} color={colors.textPrimary} strokeWidth={2} />
                  <Text style={[typography.caption, styles.actionText, { color: colors.textPrimary }]}>
                    Enqueue test change
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}

          {queue.items.length === 0 ? (
            <SurfaceCard testID="diag-queue-empty" isLast>
              <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                No pending changes queued.
              </Text>
            </SurfaceCard>
          ) : (
            queue.items.map(renderQueueItem)
          )}
        </SurfaceSection>
      </ScrollView>
    </WorkSurface>
  );
}

const styles = StyleSheet.create({
  devBanner: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  devBannerText: {
    flex: 1,
    fontWeight: '600',
  },
  devPill: {
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  metricRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    minHeight: 40,
  },
  metricValue: {
    flex: 1,
    textAlign: 'right',
    fontVariant: ['tabular-nums'],
  },
  toolbarRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
  },
  itemHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  itemAction: {
    flex: 1,
    fontWeight: '600',
  },
  statusBadge: {
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  metaGrid: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  itemActionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  actionButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 32,
    paddingHorizontal: 10,
    borderWidth: 1,
  },
  actionText: {
    fontWeight: '600',
  },
});
