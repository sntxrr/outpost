import { AlertTriangle } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { HairlineDivider } from '../surfaces';
import { useTheme } from '../theme';
import type { StartupStorageError } from './mobile-runtime-context';

export interface StorageStartupErrorBannerProps {
  readonly error: StartupStorageError;
  readonly retrying?: boolean;
  readonly onRetry?: () => void;
}

/**
 * Calm, edge-to-edge recovery banner rendered inside the shell top banner slot
 * whenever signed-in local storage or session startup fails (#1308).
 */
export function StorageStartupErrorBanner({
  error,
  retrying = false,
  onRetry,
}: StorageStartupErrorBannerProps) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const { colors, spacing, typography, radii, surfaceMetrics } = theme;

  const title =
    error.stage === 'open_storage'
      ? "Local storage couldn't open"
      : "Offline storage and sync couldn't start";
  const detail = 'Offline cache, sync, and reminders are paused. Try again to restore them.';

  const paddingLeft = surfaceMetrics.contentPaddingHorizontal;
  const paddingRight = Math.max(insets.right, surfaceMetrics.contentPaddingHorizontal);

  return (
    <View
      testID="storage-startup-error-banner"
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      accessibilityLabel={`${title}. ${detail}`}
      style={[
        styles.container,
        {
          backgroundColor: colors.bgSubtle,
        },
      ]}
    >
      <View
        style={[
          styles.accentBar,
          {
            backgroundColor: colors.statusErr,
          },
        ]}
      />
      <View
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
        <AlertTriangle
          size={16}
          color={colors.statusErr}
          strokeWidth={2}
          style={styles.icon}
        />
        <View style={styles.copy}>
          <Text style={[typography.secondary, styles.title, { color: colors.textPrimary }]}>
            {title}
          </Text>
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            {detail}
          </Text>
        </View>
        {onRetry ? (
          <Pressable
            testID="storage-startup-error-retry"
            onPress={onRetry}
            disabled={retrying}
            accessibilityRole="button"
            accessibilityLabel="Retry opening local storage"
            accessibilityState={{ disabled: retrying }}
            hitSlop={8}
            style={({ pressed }) => [
              styles.retryButton,
              {
                borderRadius: radii.sm,
                borderColor: colors.borderHairline,
                backgroundColor: pressed && !retrying ? colors.bgHover : colors.bgElevated,
                opacity: retrying ? 0.6 : 1,
              },
            ]}
          >
            <Text style={[typography.caption, styles.retryText, { color: colors.accentText }]}>
              {retrying ? 'Retrying…' : 'Retry'}
            </Text>
          </Pressable>
        ) : null}
      </View>
      <HairlineDivider />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    width: '100%',
  },
  accentBar: {
    height: 2,
    width: '100%',
  },
  inner: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  icon: {
    flexShrink: 0,
  },
  copy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  title: {
    fontWeight: '600',
  },
  retryButton: {
    flexShrink: 0,
    minHeight: 32,
    paddingHorizontal: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  retryText: {
    fontWeight: '600',
  },
});
