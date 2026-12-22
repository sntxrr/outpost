import { CheckCircle2, RefreshCw, X } from 'lucide-react-native';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { useOptionalCoreRuntime } from '../core/root-providers';
import { chromeMetrics as designChromeMetrics, useTheme } from '../theme';
import { AnimatedProgressBar } from './AnimatedProgressBar';
import { InlineNoticeBanner } from './InlineNoticeBanner';
import { SwipeDismissSheet, SwipeDismissSheetScrollView } from './SwipeDismissSheet';
import { showToast, type ToastOptions } from './toast-store';

export type AsyncImportJobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface AsyncImportJobSnapshot {
  readonly id: string;
  readonly status: AsyncImportJobStatus;
  readonly progress?: unknown;
  readonly last_error?: string | null;
}

export interface AsyncImportSubmitResult {
  readonly jobId: string;
}

export interface AsyncImportProgressDisplay {
  /** Normalized progress in `[0, 1]`. */
  readonly ratio: number;
  readonly label: string;
}

export type AsyncImportPreviewStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface AsyncImportCommitErrorResolution {
  readonly message: string;
  readonly resetToForm?: boolean;
}

export interface AsyncImportSheetProps {
  readonly visible: boolean;
  readonly title: string;
  readonly subtitle?: string | null;
  readonly primaryActionLabel: string;
  readonly cancelLabel?: string;
  readonly canSubmit?: boolean;
  readonly isOffline?: boolean;
  readonly offlineMessage?: string;
  readonly previewStatus?: AsyncImportPreviewStatus;
  readonly previewLoadingMessage?: string;
  readonly previewError?: string | null;
  readonly onRetryPreview?: () => void;
  readonly previewSummary?: string | null;
  readonly previewDetails?: readonly string[];
  readonly renderForm?: () => React.ReactNode;
  /** Optional active `job_id` recovered after the app was closed while a job was running. */
  readonly initialJobId?: string | null;
  readonly pollIntervalMs?: number;
  readonly onSubmit: () => Promise<AsyncImportSubmitResult>;
  readonly pollJob: (jobId: string, signal?: AbortSignal) => Promise<AsyncImportJobSnapshot>;
  readonly onJobStarted?: (jobId: string) => void | Promise<void>;
  readonly onJobSucceeded?: (job: AsyncImportJobSnapshot) => void | Promise<void>;
  readonly onJobFailed?: (job: AsyncImportJobSnapshot) => void | Promise<void>;
  readonly onCommitError?: (error: unknown) => AsyncImportCommitErrorResolution | null;
  readonly formatProgress?: (job: AsyncImportJobSnapshot | null) => AsyncImportProgressDisplay;
  readonly formatSuccessSummary?: (job: AsyncImportJobSnapshot) => string;
  readonly formatFailureMessage?: (job: AsyncImportJobSnapshot) => string;
  readonly announceToast?: (toast: ToastOptions) => void;
  readonly onDismiss: () => void;
  readonly testID?: string;
}

const DEFAULT_POLL_INTERVAL_MS = 1500;

export function defaultFormatAsyncImportProgress(
  job: AsyncImportJobSnapshot | null,
): AsyncImportProgressDisplay {
  if (!job) {
    return { ratio: 0.1, label: 'Starting…' };
  }
  if (job.status === 'succeeded') {
    return { ratio: 1, label: 'Complete' };
  }
  const raw = job.progress;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const processed = typeof rec.processed === 'number' ? rec.processed : null;
    const total = typeof rec.total === 'number' ? rec.total : null;
    if (processed !== null && total !== null && total > 0) {
      return {
        ratio: Math.min(0.98, Math.max(0.08, processed / total)),
        label: `${processed} of ${total} processed`,
      };
    }
    if (rec.phase === 'applying') {
      const countText =
        total !== null && total > 0
          ? `Saving ${total} ${total === 1 ? 'entry' : 'entries'}…`
          : 'Saving imported items…';
      return { ratio: 0.72, label: countText };
    }
    if (rec.phase === 'reading') {
      return { ratio: 0.35, label: 'Reading entries…' };
    }
  }
  if (job.status === 'running') {
    return { ratio: 0.45, label: 'Processing…' };
  }
  return { ratio: 0.15, label: 'Queued…' };
}

function defaultFormatFailure(job: AsyncImportJobSnapshot): string {
  const err = typeof job.last_error === 'string' ? job.last_error.trim() : '';
  if (err) {
    return err;
  }
  if (job.status === 'cancelled') {
    return 'The import was cancelled.';
  }
  return 'The import could not be completed.';
}

function extractErrorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    if (typeof rec.detail === 'string' && rec.detail.trim()) {
      return rec.detail.trim();
    }
    if (typeof rec.message === 'string' && rec.message.trim()) {
      return rec.message.trim();
    }
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return fallback;
}

/**
 * Single shared preview-and-import scaffold (ADR-0038 / #1240) built on
 * `SwipeDismissSheet` + `AnimatedProgressBar` + `InlineNoticeBanner` + `showToast()`.
 *
 * Handles preview loading/error, destination/duplicate-policy forms, `202 Accepted`
 * async job polling, failure/retry, and app-closed job recovery across `.ics` Calendar
 * import, `.vcf` Contacts import, and `webcal://` / `webcals://` Calendar subscription.
 */
export function AsyncImportSheet(props: AsyncImportSheetProps) {
  if (!props.visible) {
    return null;
  }
  return (
    <AsyncImportSheetBody
      key={props.initialJobId ?? 'async-import-form'}
      {...props}
    />
  );
}

function AsyncImportSheetBody({
  visible,
  title,
  subtitle,
  primaryActionLabel,
  cancelLabel = 'Cancel',
  canSubmit = true,
  isOffline: isOfflineProp,
  offlineMessage = 'Connect to your Outpost Instance to continue.',
  previewStatus = 'ready',
  previewLoadingMessage = 'Preparing preview…',
  previewError,
  onRetryPreview,
  previewSummary,
  previewDetails,
  renderForm,
  initialJobId,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  onSubmit,
  pollJob,
  onJobStarted,
  onJobSucceeded,
  onJobFailed,
  onCommitError,
  formatProgress = defaultFormatAsyncImportProgress,
  formatSuccessSummary = () => 'Import complete.',
  formatFailureMessage = defaultFormatFailure,
  announceToast = showToast,
  onDismiss,
  testID = 'async-import-sheet',
}: AsyncImportSheetProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const isOffline =
    isOfflineProp !== undefined
      ? isOfflineProp
      : coreRuntime?.reachability.status === 'offline';

  const [submitting, setSubmitting] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(initialJobId ?? null);
  const [jobSnapshot, setJobSnapshot] = useState<AsyncImportJobSnapshot | null>(null);
  const [pollWarning, setPollWarning] = useState<string | null>(null);
  const [attemptGen, setAttemptGen] = useState(0);

  const settledJobIdRef = useRef<string | null>(null);
  const pollJobRef = useRef(pollJob);
  const onJobSucceededRef = useRef(onJobSucceeded);
  const onJobFailedRef = useRef(onJobFailed);
  const formatSuccessSummaryRef = useRef(formatSuccessSummary);
  const announceToastRef = useRef(announceToast);

  useEffect(() => {
    pollJobRef.current = pollJob;
  }, [pollJob]);
  useEffect(() => {
    onJobSucceededRef.current = onJobSucceeded;
  }, [onJobSucceeded]);
  useEffect(() => {
    onJobFailedRef.current = onJobFailed;
  }, [onJobFailed]);
  useEffect(() => {
    formatSuccessSummaryRef.current = formatSuccessSummary;
  }, [formatSuccessSummary]);
  useEffect(() => {
    announceToastRef.current = announceToast;
  }, [announceToast]);

  const isJobSucceeded = jobSnapshot?.status === 'succeeded';
  const isJobFailed = jobSnapshot?.status === 'failed' || jobSnapshot?.status === 'cancelled';
  const isJobRunning = Boolean(activeJobId) && !isJobSucceeded && !isJobFailed;

  // Poll `GET /api/v1/jobs/{id}` until terminal status (`succeeded` | `failed` | `cancelled`).
  useEffect(() => {
    if (!visible || !activeJobId) {
      return;
    }
    const controller = new AbortController();
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    const tick = async () => {
      try {
        const snapshot = await pollJobRef.current(activeJobId, controller.signal);
        if (cancelled || controller.signal.aborted) {
          return;
        }
        setJobSnapshot(snapshot);
        setPollWarning(null);

        if (snapshot.status === 'succeeded') {
          if (settledJobIdRef.current !== snapshot.id) {
            settledJobIdRef.current = snapshot.id;
            const summary = formatSuccessSummaryRef.current(snapshot);
            announceToastRef.current({ message: summary });
            void Promise.resolve(onJobSucceededRef.current?.(snapshot)).catch(() => undefined);
          }
          return;
        }

        if (snapshot.status === 'failed' || snapshot.status === 'cancelled') {
          if (settledJobIdRef.current !== snapshot.id) {
            settledJobIdRef.current = snapshot.id;
            void Promise.resolve(onJobFailedRef.current?.(snapshot)).catch(() => undefined);
          }
          return;
        }

        timerId = setTimeout(() => {
          void tick();
        }, Math.max(50, pollIntervalMs));
      } catch {
        if (cancelled || controller.signal.aborted) {
          return;
        }
        setPollWarning('Could not load progress. Retrying…');
        timerId = setTimeout(() => {
          void tick();
        }, Math.max(50, pollIntervalMs));
      }
    };

    void tick();

    return () => {
      cancelled = true;
      controller.abort();
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    };
  }, [visible, activeJobId, pollIntervalMs, attemptGen]);

  const startSubmission = useCallback(async () => {
    if (submitting || isOffline) {
      return;
    }
    setSubmitting(true);
    setCommitError(null);
    setPollWarning(null);
    try {
      const result = await onSubmit();
      settledJobIdRef.current = null;
      setJobSnapshot(null);
      setActiveJobId(result.jobId);
      setAttemptGen((n) => n + 1);
      await Promise.resolve(onJobStarted?.(result.jobId));
    } catch (error) {
      const custom = onCommitError?.(error);
      if (custom) {
        setCommitError(custom.message);
        if (custom.resetToForm) {
          setActiveJobId(null);
          setJobSnapshot(null);
        }
      } else {
        setCommitError(extractErrorMessage(error, 'Could not start import.'));
      }
    } finally {
      setSubmitting(false);
    }
  }, [isOffline, onCommitError, onJobStarted, onSubmit, submitting]);

  const handleRetryJob = useCallback(() => {
    setActiveJobId(null);
    setJobSnapshot(null);
    setCommitError(null);
    setPollWarning(null);
    settledJobIdRef.current = null;
    void startSubmission();
  }, [startSubmission]);

  const progressDisplay = formatProgress(jobSnapshot);
  const submitDisabled =
    isOffline || submitting || previewStatus !== 'ready' || !canSubmit || Boolean(activeJobId);

  return (
    <SwipeDismissSheet
      visible={visible}
      onDismiss={onDismiss}
      swipeEnabled={!submitting}
      dismissOnBackdropPress={!submitting}
      avoidKeyboard
      maxHeightRatio={0.85}
      tabletMaxWidth={560}
      backdropAccessibilityLabel={`Close ${title}`}
      testID={testID}
      sheetTestID={`${testID}-surface`}
    >
      <View style={[styles.container, { backgroundColor: colors.bgCanvas }]}>
        <View
          style={[
            styles.header,
            {
              backgroundColor: colors.bgChrome,
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: spacing.md,
            },
          ]}
        >
          <View style={styles.headerText}>
            <Text
              accessibilityRole="header"
              numberOfLines={1}
              style={[typography.heading, { color: colors.textPrimary }]}
            >
              {title}
            </Text>
            {subtitle ? (
              <Text
                numberOfLines={1}
                style={[typography.caption, { color: colors.textMuted }]}
              >
                {subtitle}
              </Text>
            ) : null}
          </View>
          <Pressable
            testID={`${testID}-close`}
            disabled={submitting}
            onPress={onDismiss}
            accessibilityRole="button"
            accessibilityLabel="Close"
            accessibilityState={{ disabled: submitting }}
            style={[styles.closeBtn, { opacity: submitting ? 0.45 : 1 }]}
          >
            <X size={18} color={colors.textPrimary} strokeWidth={1.9} />
          </Pressable>
        </View>

        <SwipeDismissSheetScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[
            styles.body,
            { padding: spacing.lg, gap: spacing.md },
          ]}
        >
          {isOffline ? (
            <InlineNoticeBanner
              testID={`${testID}-offline`}
              tone="offline"
              message={offlineMessage}
            />
          ) : null}

          {commitError ? (
            <InlineNoticeBanner
              testID={`${testID}-commit-error`}
              tone="error"
              message={commitError}
            />
          ) : null}

          {activeJobId ? (
            <View style={{ gap: spacing.md }}>
              {isJobRunning ? (
                <View testID={`${testID}-progress`} style={{ gap: spacing.sm }}>
                  <AnimatedProgressBar
                    testID={`${testID}-progress-bar`}
                    progress={progressDisplay.ratio}
                    progressKey={activeJobId}
                    resetKey={attemptGen}
                    accessibilityLabel={`${title} progress`}
                  />
                  <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                    {progressDisplay.label}
                  </Text>
                </View>
              ) : null}

              {pollWarning ? (
                <InlineNoticeBanner
                  testID={`${testID}-poll-warning`}
                  tone="warning"
                  compact
                  message={pollWarning}
                />
              ) : null}

              {isJobSucceeded && jobSnapshot ? (
                <View
                  testID={`${testID}-complete`}
                  style={[
                    styles.completeCard,
                    {
                      backgroundColor: colors.bgSubtle,
                      borderColor: colors.borderHairline,
                      borderRadius: radii.sm,
                      padding: spacing.md,
                      gap: spacing.sm,
                    },
                  ]}
                >
                  <CheckCircle2 size={18} color={colors.statusOk} strokeWidth={2} />
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary, flex: 1 }]}>
                    {formatSuccessSummary(jobSnapshot)}
                  </Text>
                </View>
              ) : null}

              {isJobFailed && jobSnapshot ? (
                <InlineNoticeBanner
                  testID={`${testID}-error`}
                  tone="error"
                  title="Import failed"
                  message={formatFailureMessage(jobSnapshot)}
                />
              ) : null}

              <View style={styles.actions}>
                {isJobFailed ? (
                  <Pressable
                    testID={`${testID}-retry`}
                    disabled={isOffline || submitting}
                    onPress={handleRetryJob}
                    accessibilityRole="button"
                    accessibilityLabel="Retry"
                    accessibilityState={{ disabled: isOffline || submitting }}
                    style={({ pressed }) => [
                      styles.primaryBtn,
                      {
                        borderRadius: radii.sm,
                        backgroundColor: pressed ? colors.accentHover : colors.accent,
                        opacity: isOffline || submitting ? 0.5 : 1,
                      },
                    ]}
                  >
                    <RefreshCw size={15} color={colors.accentFg} strokeWidth={2} />
                    <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
                      Retry
                    </Text>
                  </Pressable>
                ) : null}

                <Pressable
                  testID={`${testID}-done`}
                  onPress={onDismiss}
                  accessibilityRole="button"
                  accessibilityLabel={isJobRunning ? 'Run in background' : 'Done'}
                  style={({ pressed }) => [
                    isJobSucceeded ? styles.primaryBtn : styles.secondaryBtn,
                    {
                      borderRadius: radii.sm,
                      borderColor: isJobSucceeded ? colors.accent : colors.borderStrong,
                      backgroundColor: isJobSucceeded
                        ? pressed
                          ? colors.accentHover
                          : colors.accent
                        : pressed
                          ? colors.bgHover
                          : colors.bgSubtle,
                    },
                  ]}
                >
                  <Text
                    style={[
                      typography.bodySemibold,
                      { color: isJobSucceeded ? colors.accentFg : colors.textPrimary },
                    ]}
                  >
                    {isJobRunning ? 'Close' : 'Done'}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : (
            <View style={{ gap: spacing.md }}>
              {previewStatus === 'loading' ? (
                <View
                  testID={`${testID}-preview-loading`}
                  style={[
                    styles.previewLoadingRow,
                    {
                      backgroundColor: colors.bgSubtle,
                      borderColor: colors.borderHairline,
                      borderRadius: radii.sm,
                      padding: spacing.md,
                      gap: spacing.sm,
                    },
                  ]}
                >
                  <ActivityIndicator size="small" color={colors.accent} />
                  <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                    {previewLoadingMessage}
                  </Text>
                </View>
              ) : null}

              {previewStatus === 'error' ? (
                <InlineNoticeBanner
                  testID={`${testID}-preview-error`}
                  tone="error"
                  message={previewError || 'Could not inspect this item.'}
                  action={
                    onRetryPreview
                      ? {
                          label: 'Try again',
                          onPress: onRetryPreview,
                        }
                      : undefined
                  }
                />
              ) : null}

              {previewSummary ? (
                <View
                  testID={`${testID}-preview-summary`}
                  style={[
                    styles.previewCard,
                    {
                      backgroundColor: colors.bgSubtle,
                      borderColor: colors.borderHairline,
                      borderRadius: radii.sm,
                      padding: spacing.md,
                      gap: spacing.xs,
                    },
                  ]}
                >
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    {previewSummary}
                  </Text>
                  {previewDetails && previewDetails.length > 0 ? (
                    <View style={{ gap: 4 }}>
                      {previewDetails.slice(0, 6).map((detail, index) => (
                        <Text
                          key={`${index}-${detail}`}
                          style={[typography.caption, { color: colors.textSecondary }]}
                        >
                          {`• ${detail}`}
                        </Text>
                      ))}
                      {previewDetails.length > 6 ? (
                        <Text style={[typography.caption, { color: colors.textMuted }]}>
                          {`+${previewDetails.length - 6} more`}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              ) : null}

              {renderForm ? renderForm() : null}

              <View style={styles.actions}>
                <Pressable
                  testID={`${testID}-cancel`}
                  disabled={submitting}
                  onPress={onDismiss}
                  accessibilityRole="button"
                  accessibilityLabel={cancelLabel}
                  accessibilityState={{ disabled: submitting }}
                  style={({ pressed }) => [
                    styles.secondaryBtn,
                    {
                      borderRadius: radii.sm,
                      borderColor: colors.borderStrong,
                      backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                      opacity: submitting ? 0.5 : 1,
                    },
                  ]}
                >
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    {cancelLabel}
                  </Text>
                </Pressable>

                <Pressable
                  testID={`${testID}-submit`}
                  disabled={submitDisabled}
                  onPress={() => void startSubmission()}
                  accessibilityRole="button"
                  accessibilityLabel={primaryActionLabel}
                  accessibilityState={{ disabled: submitDisabled, busy: submitting }}
                  style={({ pressed }) => [
                    styles.primaryBtn,
                    {
                      borderRadius: radii.sm,
                      backgroundColor: submitDisabled
                        ? colors.bgSubtle
                        : pressed
                          ? colors.accentHover
                          : colors.accent,
                      opacity: submitDisabled ? 0.55 : 1,
                    },
                  ]}
                >
                  {submitting ? (
                    <ActivityIndicator size="small" color={colors.accentFg} />
                  ) : (
                    <Text
                      style={[
                        typography.bodySemibold,
                        { color: submitDisabled ? colors.textMuted : colors.accentFg },
                      ]}
                    >
                      {primaryActionLabel}
                    </Text>
                  )}
                </Pressable>
              </View>
            </View>
          )}
        </SwipeDismissSheetScrollView>
      </View>
    </SwipeDismissSheet>
  );
}

const styles = StyleSheet.create({
  container: {
    flexShrink: 1,
    minHeight: 0,
    flexDirection: 'column',
  },
  header: {
    minHeight: 54,
    paddingVertical: 10,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  headerText: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  closeBtn: {
    width: designChromeMetrics.touchTargetMin,
    height: designChromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: {
    paddingBottom: 24,
  },
  previewLoadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
  },
  previewCard: {
    borderWidth: 1,
  },
  completeCard: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
  },
  actions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: 10,
    marginTop: 4,
  },
  secondaryBtn: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 14,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    gap: 6,
  },
  primaryBtn: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    gap: 6,
  },
});
