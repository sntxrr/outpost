import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpFromLine,
  Pause,
  Play,
  RotateCw,
  Wifi,
  X,
} from 'lucide-react-native';
import React, { useState, useSyncExternalStore } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  ACTIVE_DOWNLOAD_JOB_STATUSES,
  ACTIVE_UPLOAD_JOB_STATUSES,
  type DownloadJob,
  type UploadJob,
} from '@/storage';
import { AnimatedProgressBar, SwipeDismissSheet, SwipeDismissSheetFlatList } from '@/surfaces';
import { chromeMetrics, useTheme } from '@/theme';

import {
  DRIVE_TRANSFERS_INDICATOR_PROGRESS_KEY,
  describeOfflineConfirmRequest,
  driveDownloadProgressKey,
  driveUploadProgressKey,
  type DriveOfflineConfirmRequest,
} from './drive-offline-handlers';
import { formatDriveSize, pluralize } from './drive-logic';
import type { DriveTransferManager, DriveTransfersSnapshot } from './drive-transfer-manager';

type UnifiedTransferRow =
  | { readonly kind: 'upload'; readonly job: UploadJob }
  | { readonly kind: 'download'; readonly job: DownloadJob };

function useTransfersSnapshot(manager: DriveTransferManager): DriveTransfersSnapshot {
  return useSyncExternalStore(
    (listener) => manager.subscribe(listener),
    () => manager.getSnapshot(),
    () => manager.getSnapshot(),
  );
}

function downloadDisplayName(job: DownloadJob): string {
  return job.localRelPath.split('/').filter(Boolean).at(-1) ?? job.itemId;
}

function transferFraction(done: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(1, done / total));
}

const ACTIVE_UPLOAD_SET = new Set(ACTIVE_UPLOAD_JOB_STATUSES);
const ACTIVE_DOWNLOAD_SET = new Set(ACTIVE_DOWNLOAD_JOB_STATUSES);
const EMPTY_ID_SET: ReadonlySet<string> = new Set();

interface IndicatorBatchState {
  readonly generation: number;
  readonly lastSnapshotBatchId: number | undefined;
  readonly wasActive: boolean;
  readonly jobIds: ReadonlySet<string>;
  readonly maxFraction: number;
}

/**
 * Computes aggregate batch bytes for `DriveTransfersIndicator`: when the manager
 * already tracks batch totals (`snap.batchId !== undefined`), trusts those directly;
 * otherwise (synthetic snapshots in tests), includes completed jobs belonging to the
 * current active batch so sequential multi-file folder downloads advance smoothly
 * from 0% -> 100% without snapping back as individual files complete.
 */
function computeIndicatorBatchFraction(
  snap: DriveTransfersSnapshot,
  batchJobIds: ReadonlySet<string>,
): { readonly fraction: number; readonly totalBytes: number } {
  if (snap.batchId !== undefined) {
    return {
      fraction: transferFraction(snap.transferredBytes, snap.totalBytes),
      totalBytes: snap.totalBytes,
    };
  }
  let totalBytes = 0;
  let transferredBytes = 0;
  for (const job of snap.uploads) {
    if (!batchJobIds.has(job.id)) continue;
    if (ACTIVE_UPLOAD_SET.has(job.status)) {
      totalBytes += job.byteSize;
      transferredBytes += Math.min(job.bytesUploaded, job.byteSize);
    } else if (job.status === 'completed') {
      totalBytes += job.byteSize;
      transferredBytes += job.byteSize;
    }
  }
  for (const job of snap.downloads) {
    if (!batchJobIds.has(job.id)) continue;
    if (ACTIVE_DOWNLOAD_SET.has(job.status)) {
      totalBytes += job.byteSize;
      transferredBytes += Math.min(job.bytesDownloaded, job.byteSize);
    } else if (job.status === 'completed') {
      totalBytes += job.byteSize;
      transferredBytes += job.byteSize;
    }
  }
  if (totalBytes <= 0 && snap.totalBytes > 0) {
    return {
      fraction: transferFraction(snap.transferredBytes, snap.totalBytes),
      totalBytes: snap.totalBytes,
    };
  }
  return {
    fraction: transferFraction(transferredBytes, totalBytes),
    totalBytes,
  };
}

function advanceIndicatorBatchState(
  prev: IndicatorBatchState,
  snap: DriveTransfersSnapshot,
): { readonly next: IndicatorBatchState; readonly changed: boolean; readonly totalBytes: number } {
  if (snap.activeCount === 0) {
    if (!prev.wasActive && prev.jobIds.size === 0 && prev.maxFraction === 0) {
      return { next: prev, changed: false, totalBytes: snap.totalBytes };
    }
    return {
      next: {
        generation: prev.generation,
        lastSnapshotBatchId: snap.batchId,
        wasActive: false,
        jobIds: EMPTY_ID_SET,
        maxFraction: 0,
      },
      changed: true,
      totalBytes: snap.totalBytes,
    };
  }

  let overlapsPreviousBatch = false;
  if (prev.wasActive && prev.jobIds.size > 0) {
    for (const job of snap.uploads) {
      if (job.status !== 'cancelled' && prev.jobIds.has(job.id)) {
        overlapsPreviousBatch = true;
        break;
      }
    }
    if (!overlapsPreviousBatch) {
      for (const job of snap.downloads) {
        if (job.status !== 'cancelled' && prev.jobIds.has(job.id)) {
          overlapsPreviousBatch = true;
          break;
        }
      }
    }
  }

  const batchIdChanged =
    snap.batchId !== undefined &&
    prev.lastSnapshotBatchId !== undefined &&
    snap.batchId !== prev.lastSnapshotBatchId;
  const startingNewBatch =
    !prev.wasActive ||
    batchIdChanged ||
    (prev.jobIds.size > 0 && !overlapsPreviousBatch);

  let nextJobIds: ReadonlySet<string>;
  let jobIdsChanged = false;
  if (startingNewBatch) {
    const fresh = new Set<string>();
    for (const job of snap.uploads) {
      if (ACTIVE_UPLOAD_SET.has(job.status)) fresh.add(job.id);
    }
    for (const job of snap.downloads) {
      if (ACTIVE_DOWNLOAD_SET.has(job.status)) fresh.add(job.id);
    }
    nextJobIds = fresh;
    jobIdsChanged = true;
  } else {
    let mutable: Set<string> | null = null;
    for (const job of snap.uploads) {
      if (ACTIVE_UPLOAD_SET.has(job.status) && !prev.jobIds.has(job.id)) {
        mutable ??= new Set(prev.jobIds);
        mutable.add(job.id);
      } else if (job.status === 'cancelled' && prev.jobIds.has(job.id)) {
        mutable ??= new Set(prev.jobIds);
        mutable.delete(job.id);
      }
    }
    for (const job of snap.downloads) {
      if (ACTIVE_DOWNLOAD_SET.has(job.status) && !prev.jobIds.has(job.id)) {
        mutable ??= new Set(prev.jobIds);
        mutable.add(job.id);
      } else if (job.status === 'cancelled' && prev.jobIds.has(job.id)) {
        mutable ??= new Set(prev.jobIds);
        mutable.delete(job.id);
      }
    }
    nextJobIds = mutable ?? prev.jobIds;
    jobIdsChanged = mutable !== null;
  }

  const { fraction, totalBytes } = computeIndicatorBatchFraction(snap, nextJobIds);
  const nextGeneration = startingNewBatch ? prev.generation + 1 : prev.generation;
  const nextMaxFraction = startingNewBatch ? fraction : Math.max(prev.maxFraction, fraction);
  const changed =
    startingNewBatch ||
    jobIdsChanged ||
    nextMaxFraction !== prev.maxFraction ||
    prev.lastSnapshotBatchId !== snap.batchId;

  return {
    next: changed
      ? {
          generation: nextGeneration,
          lastSnapshotBatchId: snap.batchId,
          wasActive: true,
          jobIds: nextJobIds,
          maxFraction: nextMaxFraction,
        }
      : prev,
    changed,
    totalBytes,
  };
}

// --- Inline Drive progress indicator ----------------------------------------

export interface DriveTransfersIndicatorProps {
  readonly manager: DriveTransferManager;
  readonly onPress: () => void;
}

/**
 * Inline progress row rendered above the Drive file list via `drive-extensions.ts`.
 * Tapping opens the unified `DriveTransfersSheet`.
 */
export function DriveTransfersIndicator({ manager, onPress }: DriveTransfersIndicatorProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const snap = useTransfersSnapshot(manager);

  const [batchState, setBatchState] = useState<IndicatorBatchState>(() => {
    const initial: IndicatorBatchState = {
      generation: 0,
      lastSnapshotBatchId: undefined,
      wasActive: false,
      jobIds: EMPTY_ID_SET,
      maxFraction: 0,
    };
    return advanceIndicatorBatchState(initial, snap).next;
  });

  const { next: resolvedBatch, changed, totalBytes } = advanceIndicatorBatchState(batchState, snap);
  if (changed) {
    setBatchState(resolvedBatch);
  }

  if (snap.activeCount === 0 && snap.attentionCount === 0) {
    return null;
  }

  const displayFraction = resolvedBatch.maxFraction;
  const percent = Math.round(displayFraction * 100);
  const headline =
    snap.attentionCount > 0
      ? `${pluralize(snap.attentionCount, 'transfer needs', 'transfers need')} attention`
      : snap.waitingWifiCount > 0 && snap.waitingWifiCount === snap.activeCount
        ? `Waiting for Wi-Fi · ${pluralize(snap.waitingWifiCount, 'transfer', 'transfers')}`
        : `${pluralize(snap.activeCount, 'transfer', 'transfers')} · ${percent}%`;

  const accent = snap.attentionCount > 0 ? colors.statusErr : colors.accentText;

  return (
    <Pressable
      testID="drive-transfers-indicator"
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`Transfers: ${headline}`}
      style={({ pressed }) => [
        styles.indicator,
        {
          marginHorizontal: spacing.md,
          marginTop: spacing.xs,
          marginBottom: spacing.xs,
          paddingHorizontal: spacing.md,
          paddingVertical: spacing.sm,
          borderRadius: radii.sm,
          borderColor: snap.attentionCount > 0 ? colors.statusErr : colors.borderHairline,
          backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
        },
      ]}
    >
      <View style={styles.indicatorTop}>
        {snap.attentionCount > 0 ? (
          <AlertTriangle size={15} color={colors.statusErr} />
        ) : snap.waitingWifiCount > 0 && snap.waitingWifiCount === snap.activeCount ? (
          <Wifi size={15} color={colors.accentText} />
        ) : snap.activeUploadCount === 0 && snap.activeDownloadCount > 0 ? (
          <ArrowDownToLine size={15} color={colors.accentText} />
        ) : (
          <ArrowUpFromLine size={15} color={colors.accentText} />
        )}
        <Text numberOfLines={1} style={[typography.secondary, styles.flex, { color: colors.textPrimary }]}>
          {headline}
        </Text>
        <Text style={[typography.caption, { color: accent, fontWeight: '600' }]}>View</Text>
      </View>
      {totalBytes > 0 && snap.activeCount > 0 ? (
        <AnimatedProgressBar
          testID="drive-transfers-indicator-progress"
          progress={displayFraction}
          progressKey={DRIVE_TRANSFERS_INDICATOR_PROGRESS_KEY}
          resetKey={resolvedBatch.generation}
          height={4}
          trackColor={colors.borderHairline}
          fillColor={accent}
          borderRadius={radii.xs}
          accessibilityLabel={`Transfers progress ${percent}%`}
        />
      ) : null}
    </Pressable>
  );
}

// --- Unified Transfers Sheet ------------------------------------------------

export interface DriveTransfersSheetProps {
  readonly visible: boolean;
  readonly manager: DriveTransferManager;
  readonly onDismiss: () => void;
  readonly testID?: string;
}

/**
 * Unified Transfers sheet (`SwipeDismissSheet`) covering active, paused, waiting-for-Wi-Fi,
 * queued, collision, and failed uploads AND `Available Offline` downloads.
 */
export function DriveTransfersSheet({
  visible,
  manager,
  onDismiss,
  testID = 'drive-transfers-sheet',
}: DriveTransfersSheetProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const snap = useTransfersSnapshot(manager);

  const rows: UnifiedTransferRow[] = [
    ...snap.uploads.map((job): UnifiedTransferRow => ({ kind: 'upload', job })),
    ...snap.downloads.map((job): UnifiedTransferRow => ({ kind: 'download', job })),
  ];
  const hasCompleted = rows.some(
    (row) => row.job.status === 'completed' || row.job.status === 'cancelled',
  );

  return (
    <SwipeDismissSheet
      visible={visible}
      onDismiss={onDismiss}
      testID={testID}
      detents={[420, 'max']}
      tabletMaxWidth={520}
    >
      <View style={styles.sheetRoot}>
        <View
          style={[
            styles.sheetHeader,
            { paddingHorizontal: spacing.lg, borderBottomColor: colors.borderHairline },
          ]}
        >
          <Text style={[typography.heading, styles.flex, { color: colors.textPrimary }]}>
            Transfers
          </Text>
          {hasCompleted ? (
            <Pressable
              testID={`${testID}-clear-completed`}
              onPress={() => void manager.clearCompleted()}
              accessibilityRole="button"
              accessibilityLabel="Clear finished transfers"
              style={({ pressed }) => [
                styles.smallChip,
                { borderRadius: radii.sm, borderColor: colors.borderHairline },
                pressed && { backgroundColor: colors.bgHover },
              ]}
            >
              <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                Clear finished
              </Text>
            </Pressable>
          ) : null}
        </View>

        <SwipeDismissSheetFlatList<UnifiedTransferRow>
          data={rows}
          keyExtractor={(row) => `${row.kind}:${row.job.id}`}
          removeClippedSubviews={false}
          style={styles.flex}
          ListEmptyComponent={
            <Text style={[typography.secondary, { color: colors.textMuted, padding: spacing.lg }]}>
              No active uploads or offline downloads.
            </Text>
          }
          renderItem={({ item: row }) => {
            if (row.kind === 'upload') {
              return <UploadTransferRow job={row.job} manager={manager} />;
            }
            return <DownloadTransferRow job={row.job} manager={manager} />;
          }}
        />
      </View>
    </SwipeDismissSheet>
  );
}

function ActionPill({
  label,
  icon,
  onPress,
  destructive = false,
  testID,
}: {
  readonly label: string;
  readonly icon?: (color: string) => React.ReactNode;
  readonly onPress: () => void;
  readonly destructive?: boolean;
  readonly testID: string;
}) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;
  const tint = destructive ? colors.statusErr : colors.accentText;
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [
        styles.smallChip,
        {
          borderRadius: radii.sm,
          borderColor: destructive ? colors.statusErr : colors.borderStrong,
        },
        pressed && { backgroundColor: colors.bgHover },
      ]}
    >
      {icon ? icon(tint) : null}
      <Text style={[typography.caption, { color: tint, fontWeight: '600' }]}>{label}</Text>
    </Pressable>
  );
}

function UploadTransferRow({
  job,
  manager,
}: {
  readonly job: UploadJob;
  readonly manager: DriveTransferManager;
}) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const fraction = transferFraction(job.bytesUploaded, job.byteSize);
  const isTerminal = job.status === 'completed' || job.status === 'cancelled';

  const statusLine =
    job.status === 'uploading'
      ? `Uploading · ${formatDriveSize(job.bytesUploaded)} of ${formatDriveSize(job.byteSize)}`
      : job.status === 'queued'
        ? `Queued · ${formatDriveSize(job.byteSize)}`
        : job.status === 'paused'
          ? `Paused · ${formatDriveSize(job.bytesUploaded)} of ${formatDriveSize(job.byteSize)}`
          : job.status === 'waiting_wifi'
            ? `Waiting for Wi-Fi · ${formatDriveSize(job.byteSize)}`
            : job.status === 'collision'
              ? job.lastError ?? 'A file with this name already exists.'
              : job.status === 'failed' || job.status === 'needs_retry'
                ? job.lastError ?? 'Upload failed.'
                : job.status === 'completed'
                  ? `Uploaded · ${formatDriveSize(job.byteSize)}`
                  : 'Cancelled';

  return (
    <View
      testID={`transfer-upload-${job.id}`}
      style={[
        styles.transferRow,
        { paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, borderBottomColor: colors.borderHairline },
      ]}
    >
      <View style={styles.rowHeader}>
        <ArrowUpFromLine size={16} color={colors.accentText} />
        <View style={styles.flex}>
          <Text numberOfLines={1} style={[typography.bodyMedium, { color: colors.textPrimary }]}>
            {job.filename}
          </Text>
          <Text
            numberOfLines={2}
            style={[
              typography.caption,
              {
                color:
                  job.status === 'failed' || job.status === 'needs_retry' || job.status === 'collision'
                    ? colors.statusErr
                    : colors.textMuted,
              },
            ]}
          >
            {statusLine}
          </Text>
        </View>
      </View>

      {job.status === 'uploading' || job.status === 'paused' ? (
        <AnimatedProgressBar
          testID={`transfer-upload-${job.id}-progress`}
          progress={fraction}
          progressKey={driveUploadProgressKey(job.id)}
          resetKey={job.attemptCount}
          height={4}
          trackColor={colors.borderHairline}
          fillColor={colors.accent}
          borderRadius={radii.xs}
          accessibilityLabel={`Upload progress for ${job.filename}`}
        />
      ) : null}

      {!isTerminal ? (
        <View style={styles.actionsRow}>
          {job.status === 'uploading' || job.status === 'queued' ? (
            <ActionPill
              testID={`transfer-upload-${job.id}-pause`}
              label="Pause"
              icon={(c) => <Pause size={12} color={c} />}
              onPress={() => void manager.pauseUpload(job.id)}
            />
          ) : null}
          {job.status === 'paused' ? (
            <ActionPill
              testID={`transfer-upload-${job.id}-resume`}
              label="Resume"
              icon={(c) => <Play size={12} color={c} />}
              onPress={() => void manager.resumeUpload(job.id)}
            />
          ) : null}
          {job.status === 'waiting_wifi' ? (
            <ActionPill
              testID={`transfer-upload-${job.id}-now`}
              label="Upload now"
              icon={(c) => <ArrowUpFromLine size={12} color={c} />}
              onPress={() => void manager.uploadNow(job.id)}
            />
          ) : null}
          {job.status === 'failed' || job.status === 'needs_retry' ? (
            <ActionPill
              testID={`transfer-upload-${job.id}-retry`}
              label="Retry"
              icon={(c) => <RotateCw size={12} color={c} />}
              onPress={() => void manager.retryUpload(job.id)}
            />
          ) : null}
          {job.status === 'collision' ? (
            <>
              <ActionPill
                testID={`transfer-upload-${job.id}-keep-both`}
                label="Keep both"
                onPress={() => void manager.resolveUploadCollision(job.id, 'keep_both')}
              />
              {job.ifMatch ? (
                <ActionPill
                  testID={`transfer-upload-${job.id}-replace`}
                  label="Replace"
                  onPress={() => void manager.resolveUploadCollision(job.id, 'replace')}
                />
              ) : null}
            </>
          ) : null}
          <ActionPill
            testID={`transfer-upload-${job.id}-cancel`}
            label="Cancel"
            destructive
            icon={(c) => <X size={12} color={c} />}
            onPress={() => void manager.cancelUpload(job.id)}
          />
        </View>
      ) : null}
    </View>
  );
}

function DownloadTransferRow({
  job,
  manager,
}: {
  readonly job: DownloadJob;
  readonly manager: DriveTransferManager;
}) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const fraction = transferFraction(job.bytesDownloaded, job.byteSize);
  const isTerminal = job.status === 'completed' || job.status === 'cancelled';

  const statusLine =
    job.status === 'downloading'
      ? `Downloading offline · ${formatDriveSize(job.bytesDownloaded)} of ${formatDriveSize(job.byteSize)}`
      : job.status === 'queued'
        ? `Queued for offline · ${formatDriveSize(job.byteSize)}`
        : job.status === 'paused'
          ? `Paused · ${formatDriveSize(job.bytesDownloaded)} of ${formatDriveSize(job.byteSize)}`
          : job.status === 'waiting_wifi'
            ? `Waiting for Wi-Fi · ${formatDriveSize(job.byteSize)}`
            : job.status === 'failed' || job.status === 'needs_retry'
              ? job.lastError ?? 'Offline download failed.'
              : job.status === 'completed'
                ? `Available offline · ${formatDriveSize(job.byteSize)}`
                : 'Cancelled';

  return (
    <View
      testID={`transfer-download-${job.id}`}
      style={[
        styles.transferRow,
        { paddingHorizontal: spacing.lg, paddingVertical: spacing.sm, borderBottomColor: colors.borderHairline },
      ]}
    >
      <View style={styles.rowHeader}>
        <ArrowDownToLine size={16} color={colors.accentText} />
        <View style={styles.flex}>
          <Text numberOfLines={1} style={[typography.bodyMedium, { color: colors.textPrimary }]}>
            {downloadDisplayName(job)}
          </Text>
          <Text
            numberOfLines={2}
            style={[
              typography.caption,
              {
                color:
                  job.status === 'failed' || job.status === 'needs_retry'
                    ? colors.statusErr
                    : colors.textMuted,
              },
            ]}
          >
            {statusLine}
          </Text>
        </View>
      </View>

      {job.status === 'downloading' || job.status === 'paused' ? (
        <AnimatedProgressBar
          testID={`transfer-download-${job.id}-progress`}
          progress={fraction}
          progressKey={driveDownloadProgressKey(job.id)}
          resetKey={job.attemptCount}
          height={4}
          trackColor={colors.borderHairline}
          fillColor={colors.accent}
          borderRadius={radii.xs}
          accessibilityLabel={`Offline download progress for ${downloadDisplayName(job)}`}
        />
      ) : null}

      {!isTerminal ? (
        <View style={styles.actionsRow}>
          {job.status === 'downloading' || job.status === 'queued' ? (
            <ActionPill
              testID={`transfer-download-${job.id}-pause`}
              label="Pause"
              icon={(c) => <Pause size={12} color={c} />}
              onPress={() => void manager.pauseDownload(job.id)}
            />
          ) : null}
          {job.status === 'paused' ? (
            <ActionPill
              testID={`transfer-download-${job.id}-resume`}
              label="Resume"
              icon={(c) => <Play size={12} color={c} />}
              onPress={() => void manager.resumeDownload(job.id)}
            />
          ) : null}
          {job.status === 'waiting_wifi' ? (
            <ActionPill
              testID={`transfer-download-${job.id}-now`}
              label="Download now"
              icon={(c) => <ArrowDownToLine size={12} color={c} />}
              onPress={() => void manager.downloadNow(job.id)}
            />
          ) : null}
          {job.status === 'failed' || job.status === 'needs_retry' ? (
            <ActionPill
              testID={`transfer-download-${job.id}-retry`}
              label="Retry"
              icon={(c) => <RotateCw size={12} color={c} />}
              onPress={() => void manager.retryDownload(job.id)}
            />
          ) : null}
          <ActionPill
            testID={`transfer-download-${job.id}-cancel`}
            label="Cancel"
            destructive
            icon={(c) => <X size={12} color={c} />}
            onPress={() => void manager.cancelDownload(job.id)}
          />
        </View>
      ) : null}
    </View>
  );
}

// --- 1 GiB folder summary / capability fallback confirmation sheet ----------

export type { DriveOfflineConfirmRequest } from './drive-offline-handlers';

export interface DriveOfflineConfirmSheetProps {
  readonly request: DriveOfflineConfirmRequest | null;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

export function DriveOfflineConfirmSheet({
  request,
  onConfirm,
  onCancel,
}: DriveOfflineConfirmSheetProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const copy = request ? describeOfflineConfirmRequest(request) : null;
  const title = copy?.title ?? '';
  const body = copy?.body ?? '';

  return (
    <SwipeDismissSheet
      visible={request !== null}
      onDismiss={onCancel}
      testID="drive-offline-confirm-sheet"
      tabletMaxWidth={420}
    >
      <View style={{ padding: spacing.lg, gap: spacing.md }}>
        <Text style={[typography.heading, { color: colors.textPrimary }]}>{title}</Text>
        <Text style={[typography.secondary, { color: colors.textSecondary }]}>{body}</Text>
        <View style={styles.modalButtons}>
          <Pressable
            testID="drive-offline-confirm-cancel"
            onPress={onCancel}
            accessibilityRole="button"
            accessibilityLabel="Cancel"
            style={({ pressed }) => [
              styles.secondaryButton,
              {
                borderRadius: radii.sm,
                borderColor: colors.borderStrong,
                backgroundColor: pressed ? colors.bgHover : 'transparent',
              },
            ]}
          >
            <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>Cancel</Text>
          </Pressable>
          <Pressable
            testID="drive-offline-confirm-download"
            onPress={onConfirm}
            accessibilityRole="button"
            accessibilityLabel="Download"
            style={({ pressed }) => [
              styles.primaryButton,
              {
                borderRadius: radii.sm,
                backgroundColor: pressed ? colors.accentHover : colors.accent,
              },
            ]}
          >
            <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
              {copy?.confirmLabel ?? 'Download'}
            </Text>
          </Pressable>
        </View>
      </View>
    </SwipeDismissSheet>
  );
}

// --- Interactive 409 upload collision sheet ---------------------------------

export interface DriveCollisionPromptSheetProps {
  readonly job: UploadJob | null;
  readonly onKeepBoth: () => void;
  readonly onReplace: () => void;
  /** Hides the prompt without cancelling the upload (swipe-down / backdrop tap). */
  readonly onDismiss?: () => void;
  readonly onCancel: () => void;
}

export function DriveCollisionPromptSheet({
  job,
  onKeepBoth,
  onReplace,
  onDismiss,
  onCancel,
}: DriveCollisionPromptSheetProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  return (
    <SwipeDismissSheet
      visible={job !== null}
      onDismiss={onDismiss ?? onCancel}
      testID="drive-collision-sheet"
      tabletMaxWidth={420}
    >
      <View style={{ padding: spacing.lg, gap: spacing.md }}>
        <Text style={[typography.heading, { color: colors.textPrimary }]}>
          {job ? `“${job.filename}” already exists` : ''}
        </Text>
        <Text style={[typography.secondary, { color: colors.textSecondary }]}>
          Choose whether to keep both files or replace the existing file.
        </Text>
        <View style={{ gap: spacing.sm }}>
          <Pressable
            testID="drive-collision-keep-both"
            onPress={onKeepBoth}
            accessibilityRole="button"
            accessibilityLabel="Keep both"
            style={({ pressed }) => [
              styles.primaryButton,
              { borderRadius: radii.sm, backgroundColor: pressed ? colors.accentHover : colors.accent },
            ]}
          >
            <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>Keep both</Text>
          </Pressable>
          {job?.ifMatch ? (
            <Pressable
              testID="drive-collision-replace"
              onPress={onReplace}
              accessibilityRole="button"
              accessibilityLabel="Replace"
              style={({ pressed }) => [
                styles.secondaryButton,
                {
                  borderRadius: radii.sm,
                  borderColor: colors.borderStrong,
                  backgroundColor: pressed ? colors.bgHover : 'transparent',
                },
              ]}
            >
              <Text style={[typography.bodySemibold, { color: colors.textPrimary }]}>Replace</Text>
            </Pressable>
          ) : null}
          <Pressable
            testID="drive-collision-cancel"
            onPress={onCancel}
            accessibilityRole="button"
            accessibilityLabel="Cancel upload"
            style={({ pressed }) => [
              styles.secondaryButton,
              {
                borderRadius: radii.sm,
                borderColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : 'transparent',
              },
            ]}
          >
            <Text style={[typography.body, { color: colors.textMuted }]}>Cancel upload</Text>
          </Pressable>
        </View>
      </View>
    </SwipeDismissSheet>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
    minWidth: 0,
  },
  indicator: {
    borderWidth: 1,
    gap: 6,
  },
  indicatorTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  sheetRoot: {
    flex: 1,
    minHeight: 320,
  },
  sheetHeader: {
    minHeight: 52,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  transferRow: {
    borderBottomWidth: 1,
    gap: 8,
  },
  rowHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  actionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  smallChip: {
    minHeight: 32,
    paddingHorizontal: 10,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  modalButtons: {
    flexDirection: 'row',
    gap: 10,
  },
  primaryButton: {
    flex: 1,
    minHeight: chromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  secondaryButton: {
    flex: 1,
    minHeight: chromeMetrics.touchTargetMin,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
});
