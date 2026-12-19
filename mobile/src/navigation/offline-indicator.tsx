import { CloudOff, RefreshCw, ShieldAlert, WifiOff } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  useOptionalCoreRuntime,
  type InstanceReachabilityReason,
  type InstanceReachabilityState,
  type OfflineIndicatorRenderer,
} from '../core';
import { HairlineDivider } from '../surfaces';
import { useTheme } from '../theme';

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

/**
 * Edge-to-edge Flat Architectural Instance-reachability indicator designed for
 * `AppShell`'s `offlineIndicator` slot. Driven by actual Instance reachability
 * (not solely the OS network flag), showing calm status copy and an optional
 * retry control.
 */
export function OfflineIndicator({
  reachability: explicitReachability,
  onRetry,
  showWhileReconnecting = false,
}: OfflineIndicatorProps) {
  const runtime = useOptionalCoreRuntime();
  const { theme } = useTheme();
  const { colors, spacing, typography, radii, surfaceMetrics } = theme;

  const state = explicitReachability ?? runtime?.reachability;
  if (!state || !shouldShowOfflineIndicator(state, showWhileReconnecting)) {
    return null;
  }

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

  return (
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

export interface CreateOfflineIndicatorRendererOptions {
  readonly onRetry?: () => void;
  readonly showWhileReconnecting?: boolean;
}

/**
 * Factory producing an `OfflineIndicatorRenderer` compatible with
 * `RootProviders`'s `renderOfflineIndicator` prop. Returns `null` when online or
 * unknown so `AppShell` omits `shell-offline-indicator-slot` cleanly.
 */
export function createOfflineIndicatorRenderer(
  options: CreateOfflineIndicatorRendererOptions = {},
): OfflineIndicatorRenderer {
  const showWhileReconnecting = options.showWhileReconnecting ?? false;
  function renderOfflineIndicator(state: InstanceReachabilityState) {
    if (!shouldShowOfflineIndicator(state, showWhileReconnecting)) {
      return null;
    }
    return (
      <OfflineIndicator
        reachability={state}
        onRetry={options.onRetry}
        showWhileReconnecting={showWhileReconnecting}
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
});
