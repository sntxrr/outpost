import type { LucideIcon } from 'lucide-react-native';
import React from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { shadowTokenToStyle } from '../surfaces';
import { useTheme } from '../theme';

export interface LongPressNavItem {
  readonly label: string;
  readonly icon: LucideIcon;
}

export interface NavLabelOverlayProps {
  readonly item: LongPressNavItem | null;
  readonly onDismiss: () => void;
}

/**
 * Long-press label reveal for App navigation controls (ADR-0035, spec #1017 US 19):
 * - On iOS: centered Large Content Viewer HUD card with enlarged icon + label.
 * - On Android and other platforms: anchored tooltip pill with crisp border and label.
 */
export function NavLabelOverlay({ item, onDismiss }: NavLabelOverlayProps) {
  const { theme } = useTheme();
  const { colors, shadows, typography, radii } = theme;

  if (!item) {
    return null;
  }

  const Icon = item.icon;
  const isIOS = Platform.OS === 'ios';

  return (
    <Pressable
      testID="nav-long-press-backdrop"
      onPress={onDismiss}
      accessibilityRole="button"
      accessibilityLabel={`Dismiss ${item.label} label`}
      style={[styles.backdrop, !isIOS && styles.androidBackdrop]}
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
  androidBackdrop: {
    justifyContent: 'flex-end',
    paddingBottom: 76,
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
