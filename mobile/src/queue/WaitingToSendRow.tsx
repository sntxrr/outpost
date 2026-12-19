import {
  AlertTriangle,
  ArrowUpCircle,
  ChevronRight,
  Clock,
  RefreshCw,
} from 'lucide-react-native';
import React, { useCallback, useSyncExternalStore } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { HairlineDivider } from '../surfaces';
import { useTheme } from '../theme';
import type { PendingChangesEngine } from './engine';
import type { PendingChangesSnapshot } from './types';

export interface WaitingToSendRowProps {
  /** Explicit queue snapshot (preferred for pure/test renders). */
  readonly snapshot?: PendingChangesSnapshot;
  /** Optional live `PendingChangesEngine` to subscribe to when `snapshot` is omitted. */
  readonly engine?: PendingChangesEngine;
  /** Row heading (defaults to `"Waiting to send"` per ADR-0036). */
  readonly title?: string;
  /** Hide the row completely when there are 0 pending changes (defaults to `true`). */
  readonly hideWhenEmpty?: boolean;
  /** Optional press handler (e.g. open queue details or dev diagnostics). */
  readonly onPress?: () => void;
  /** Optional retry action shown when stuck or retry-waiting items exist (hidden when `paused_app_too_old`). */
  readonly onRetry?: () => void;
  readonly testID?: string;
}

export interface WaitingToSendCopy {
  readonly title: string;
  readonly detail: string;
  readonly accessibilityLabel: string;
  readonly tone: 'neutral' | 'warn' | 'danger';
  readonly showRetry: boolean;
}

const EMPTY_SNAPSHOT: PendingChangesSnapshot = {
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

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function resolveWaitingToSendCopy(
  snapshot: PendingChangesSnapshot,
  title = 'Waiting to send',
): WaitingToSendCopy {
  const { counts, engineState } = snapshot;
  const activeCount = counts.pending + counts.inFlight + counts.waitingRetry;

  if (counts.total === 0) {
    return {
      title,
      detail: 'All changes sent',
      accessibilityLabel: `${title}. All changes sent.`,
      tone: 'neutral',
      showRetry: false,
    };
  }

  if (engineState === 'paused_app_too_old') {
    const detail = `Paused until Outpost is updated — ${pluralize(counts.total, 'change')} saved on this device`;
    return {
      title,
      detail,
      accessibilityLabel: `${title}. ${detail}.`,
      tone: 'warn',
      showRetry: false,
    };
  }

  const hasRetryableItems =
    counts.failed > 0 || counts.waitingUser > 0 || counts.waitingRetry > 0;

  if (counts.stuck > 0 && activeCount > 0) {
    const detail = `${activeCount} waiting · ${counts.stuck} need attention`;
    return {
      title,
      detail,
      accessibilityLabel: `${title}. ${detail}.`,
      tone: counts.failed > 0 ? 'danger' : 'warn',
      showRetry: hasRetryableItems,
    };
  }

  if (counts.stuck > 0) {
    if (counts.conflict > 0 && counts.failed === 0 && counts.waitingUser === 0) {
      const detail = `${pluralize(counts.conflict, 'conflict')} need review`;
      return {
        title,
        detail,
        accessibilityLabel: `${title}. ${detail}.`,
        tone: 'warn',
        // Pure conflicts require explicit resolution (e.g. updated If-Match), not blind retry.
        showRetry: false,
      };
    }
    const detail = `${pluralize(counts.stuck, 'change')} couldn’t be sent`;
    return {
      title,
      detail,
      accessibilityLabel: `${title}. ${detail}.`,
      tone: 'danger',
      showRetry: hasRetryableItems,
    };
  }

  if (counts.inFlight > 0) {
    const detail = `Sending ${pluralize(counts.total, 'change')}…`;
    return {
      title,
      detail,
      accessibilityLabel: `${title}. ${detail}`,
      tone: 'neutral',
      showRetry: false,
    };
  }

  if (counts.waitingRetry > 0) {
    const detail = `${pluralize(counts.total, 'change')} waiting to retry`;
    return {
      title,
      detail,
      accessibilityLabel: `${title}. ${detail}.`,
      tone: 'warn',
      showRetry: true,
    };
  }

  const detail = `${pluralize(counts.total, 'change')} queued — will send automatically`;
  return {
    title,
    detail,
    accessibilityLabel: `${title}. ${detail}.`,
    tone: 'neutral',
    showRetry: false,
  };
}

/**
 * Reusable edge-to-edge Flat Architectural "Waiting to send" summary row
 * (ADR-0036 / #1046). Displays queued/sending/stuck counts, status copy, and
 * optional Retry / navigation affordances with zero rounded card chrome.
 */
export function WaitingToSendRow({
  snapshot: explicitSnapshot,
  engine,
  title = 'Waiting to send',
  hideWhenEmpty = true,
  onPress,
  onRetry,
  testID = 'waiting-to-send-row',
}: WaitingToSendRowProps) {
  const subscribe = useCallback(
    (listener: () => void) => (engine ? engine.subscribe(listener) : () => undefined),
    [engine],
  );
  const getSnapshot = useCallback(
    () => (engine ? engine.getSnapshot() : EMPTY_SNAPSHOT),
    [engine],
  );
  const subscribedSnapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const snapshot = explicitSnapshot ?? subscribedSnapshot;

  const { theme } = useTheme();
  const { colors, spacing, typography, radii, surfaceMetrics } = theme;

  if (hideWhenEmpty && snapshot.counts.total === 0) {
    return null;
  }

  const copy = resolveWaitingToSendCopy(snapshot, title);
  const toneColor =
    copy.tone === 'danger'
      ? colors.statusErr
      : copy.tone === 'warn'
        ? colors.statusWarn
        : colors.accentText;

  const Icon =
    snapshot.engineState === 'paused_app_too_old'
      ? ArrowUpCircle
      : snapshot.counts.stuck > 0
        ? AlertTriangle
        : snapshot.counts.inFlight > 0
          ? RefreshCw
          : Clock;

  const content = (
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
        <View style={styles.titleLine}>
          <Text
            numberOfLines={1}
            style={[typography.secondary, styles.title, { color: colors.textPrimary }]}
          >
            {copy.title}
          </Text>
          {snapshot.counts.total > 0 ? (
            <View
              testID={`${testID}-count`}
              style={[
                styles.countBadge,
                {
                  borderRadius: radii.xs,
                  backgroundColor: colors.badgeBg,
                },
              ]}
            >
              <Text
                style={[
                  typography.micro,
                  styles.tabular,
                  { color: colors.badgeText },
                ]}
              >
                {String(snapshot.counts.total)}
              </Text>
            </View>
          ) : null}
        </View>
        <Text
          numberOfLines={1}
          style={[typography.caption, { color: colors.textSecondary }]}
        >
          {copy.detail}
        </Text>
      </View>

      {onRetry && copy.showRetry ? (
        <Pressable
          testID="waiting-to-send-retry"
          onPress={(event) => {
            event?.stopPropagation?.();
            onRetry();
          }}
          accessibilityRole="button"
          accessibilityLabel="Retry pending changes"
          hitSlop={8}
          style={({ pressed }) => [
            styles.retryButton,
            {
              borderRadius: radii.xs,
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

      {onPress ? (
        <ChevronRight
          size={16}
          color={colors.textMuted}
          strokeWidth={1.8}
          style={styles.chevron}
        />
      ) : null}
    </View>
  );

  return (
    <View style={[styles.container, { backgroundColor: colors.bgSubtle }]}>
      {onPress ? (
        <Pressable
          testID={testID}
          onPress={onPress}
          accessibilityRole="button"
          accessibilityLabel={copy.accessibilityLabel}
          style={({ pressed }) => [
            styles.pressable,
            {
              backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
            },
          ]}
        >
          {content}
        </Pressable>
      ) : (
        <View
          testID={testID}
          accessible
          accessibilityRole="summary"
          accessibilityLabel={copy.accessibilityLabel}
        >
          {content}
        </View>
      )}
      <HairlineDivider />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    width: '100%',
  },
  pressable: {
    width: '100%',
  },
  inner: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 44,
  },
  icon: {
    flexShrink: 0,
  },
  copy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  titleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  title: {
    fontWeight: '600',
  },
  countBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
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
  chevron: {
    flexShrink: 0,
  },
});
