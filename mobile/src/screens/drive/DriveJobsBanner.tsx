import { AlertTriangle, RotateCcw, X } from 'lucide-react-native';
import React from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { AnimatedProgressBar } from '@/surfaces';
import { useTheme } from '@/theme';

import type { TrackedDriveJob } from './drive-jobs';
import { describeDriveJob, driveJobFraction } from './drive-logic';

export interface DriveJobsBannerProps {
  readonly jobs: readonly TrackedDriveJob[];
  readonly retryingId: string | null;
  readonly retryError: string | null;
  readonly isOffline: boolean;
  readonly onRetry: (jobId: string) => void;
  readonly onDismiss: (jobId: string) => void;
}

/** Progress and Retry for S3 storage jobs (`202 Accepted`) started from this screen. */
export function DriveJobsBanner({ jobs, retryingId, retryError, isOffline, onRetry, onDismiss }: DriveJobsBannerProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  if (jobs.length === 0) {
    return null;
  }
  return (
    <View testID="drive-jobs-banner" style={{ paddingHorizontal: spacing.md, paddingTop: spacing.sm, gap: spacing.xs }}>
      {jobs.map(({ id, job }) => {
        const failed = job?.status === 'failed' || job?.status === 'cancelled';
        // The server only requeues failed jobs; a cancelled one can only be dismissed.
        const retryable = job?.status === 'failed';
        const fraction = job ? driveJobFraction(job) : null;
        const label = job ? describeDriveJob(job) : 'Working on it…';
        return (
          <View
            key={id}
            testID={`drive-job-${id}`}
            style={[
              styles.card,
              {
                borderRadius: radii.md,
                borderColor: failed ? colors.statusErr : colors.borderHairline,
                backgroundColor: colors.bgElevated,
                padding: spacing.sm,
              },
            ]}
          >
            <View style={styles.row}>
              {failed ? (
                <AlertTriangle size={15} color={colors.statusErr} />
              ) : (
                <ActivityIndicator size="small" color={colors.accentText} />
              )}
              <Text testID={`drive-job-${id}-label`} numberOfLines={2} style={[typography.caption, styles.flex, { color: colors.textPrimary }]}>
                {label}
              </Text>
              {retryable ? (
                <Pressable
                  testID={`drive-job-${id}-retry`}
                  onPress={() => onRetry(id)}
                  disabled={isOffline || retryingId === id}
                  accessibilityRole="button"
                  accessibilityLabel="Retry"
                  style={({ pressed }) => [
                    styles.retry,
                    { borderRadius: radii.sm, borderColor: colors.selectionBorder, backgroundColor: pressed ? colors.bgHover : colors.selectionBg },
                  ]}
                >
                  <RotateCcw size={13} color={colors.accentText} />
                  <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>Retry</Text>
                </Pressable>
              ) : null}
              {failed ? (
                <Pressable
                  testID={`drive-job-${id}-dismiss`}
                  onPress={() => onDismiss(id)}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel="Dismiss"
                >
                  <X size={15} color={colors.textMuted} />
                </Pressable>
              ) : null}
            </View>
            {failed && job?.error ? (
              <Text style={[typography.caption, { color: colors.textMuted }]}>{job.error}</Text>
            ) : null}
            {!failed && fraction !== null ? (
              <AnimatedProgressBar
                testID={`drive-job-${id}-progress`}
                progress={fraction}
                progressKey={`drive-job:${id}`}
                resetKey={job?.attempts ?? 0}
                height={4}
                trackColor={colors.bgSubtle}
                fillColor={colors.accent}
                borderRadius={radii.pill}
                accessibilityLabel={label}
              />
            ) : null}
          </View>
        );
      })}
      {retryError ? (
        <Text testID="drive-jobs-retry-error" style={[typography.caption, { color: colors.statusErr }]}>
          {retryError}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
    minWidth: 0,
  },
  card: {
    borderWidth: 1,
    gap: 6,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  retry: {
    minHeight: 30,
    borderWidth: 1,
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
});
