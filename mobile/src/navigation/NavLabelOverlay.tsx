import type { LucideIcon } from 'lucide-react-native';
import React from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { NavigationMode } from '../layout';
import { shadowTokenToStyle } from '../surfaces';
import { useTheme } from '../theme';

export interface LongPressNavItem {
  readonly label: string;
  readonly icon: LucideIcon;
}

export interface NavLabelOverlayProps {
  readonly item: LongPressNavItem | null;
  readonly navigationMode?: NavigationMode;
  readonly isScrubbing?: boolean;
  readonly onDismiss: () => void;
}

/**
 * Long-press & scrub-to-switch label preview for App navigation controls
 * (ADR-0035, spec #1017 US 19):
 * - On iOS: centered Large Content Viewer HUD card with enlarged icon + label.
 * - On Android and other platforms: tooltip pill anchored near the active navigator
 *   (above the bottom bar or beside the left sideways strip / Navigation Rail).
 * - While actively scrubbing (`isScrubbing`), uses `pointerEvents="none"` so the
 *   user's finger glides freely across tabs without the overlay stealing touches.
 */
export function NavLabelOverlay({
  item,
  navigationMode = 'bottom-tabs',
  isScrubbing = false,
  onDismiss,
}: NavLabelOverlayProps) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { chromeMetrics, colors, shadows, typography, radii } = theme;

  if (!item) {
    return null;
  }

  const Icon = item.icon;
  const isIOS = Platform.OS === 'ios';
  const androidAnchorStyle =
    navigationMode === 'bottom-tabs'
      ? styles.androidBottomBackdrop
      : navigationMode === 'rail'
        ? [
            styles.androidLeftBackdrop,
            { paddingLeft: chromeMetrics.navigationRailWidth + insets.left + 16 },
          ]
        : [
            styles.androidLeftBackdrop,
            { paddingLeft: chromeMetrics.sidewaysStripWidth + insets.left + 16 },
          ];

  return (
    <Pressable
      testID="nav-long-press-backdrop"
      pointerEvents={isScrubbing ? 'none' : 'auto'}
      onPress={onDismiss}
      accessibilityRole="button"
      accessibilityLabel={`Dismiss ${item.label} label`}
      style={[styles.backdrop, !isIOS && androidAnchorStyle]}
    >
      <View
        testID="nav-long-press-label"
        accessibilityRole="alert"
        accessibilityLiveRegion="polite"
        style={[
          isIOS ? styles.iosHudCard : styles.androidTooltip,
          {
            backgroundColor: colors.bgElevated,
            borderRadius: isIOS ? radii.xl : radii.md,
          },
          shadowTokenToStyle(shadows.shadowOverlay),
        ]}
      >
        {isIOS ? (
          <>
            <Icon size={44} color={colors.textPrimary} strokeWidth={1.75} />
            <Text style={[typography.title, { color: colors.textPrimary }]}>
              {item.label}
            </Text>
          </>
        ) : (
          <View style={styles.androidRow}>
            <Icon size={18} color={colors.accentText} strokeWidth={2} />
            <Text style={[typography.bodySemibold, { color: colors.textPrimary }]}>
              {item.label}
            </Text>
          </View>
        )}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 40,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  androidBottomBackdrop: {
    justifyContent: 'flex-end',
    paddingBottom: 76,
  },
  androidLeftBackdrop: {
    alignItems: 'flex-start',
    justifyContent: 'center',
  },
  iosHudCard: {
    minWidth: 156,
    minHeight: 148,
    paddingHorizontal: 24,
    paddingVertical: 22,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
  },
  androidTooltip: {
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  androidRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
});
