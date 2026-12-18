import React from 'react';
import {
  Pressable,
  StyleSheet,
  View,
  type AccessibilityRole,
  type AccessibilityState,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import { useTheme } from '../theme';

export interface SurfaceCardProps {
  readonly children: React.ReactNode;
  readonly style?: StyleProp<ViewStyle>;
  readonly isLast?: boolean;
  readonly testID?: string;
}

/**
 * Content block that renders as an elevated rounded card on `inset` (Inset & Cards),
 * and as a flat hairline-divided row/block on `hybrid`, `flat`, and `phone`.
 */
export function SurfaceCard({
  children,
  style,
  isLast = false,
  testID,
}: SurfaceCardProps) {
  const { theme } = useTheme();
  const { colors, spacing, surfaceMetrics } = theme;

  if (surfaceMetrics.itemUsesCard) {
    return (
      <View
        testID={testID}
        style={[
          {
            backgroundColor: colors.bgElevated,
            borderRadius: surfaceMetrics.itemRadius,
            borderWidth: 1,
            borderColor: colors.borderHairline,
            paddingHorizontal: spacing.lg,
            paddingVertical: spacing.md,
            marginHorizontal: spacing.md,
            marginBottom: isLast ? 0 : surfaceMetrics.itemGap,
          },
          style,
        ]}
      >
        {children}
      </View>
    );
  }

  return (
    <View
      testID={testID}
      style={[
        {
          backgroundColor: colors.bgCanvas,
          borderRadius: 0,
          borderBottomWidth: isLast ? 0 : 1,
          borderBottomColor: colors.borderHairline,
          paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
          paddingVertical: spacing.md,
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

export interface SurfaceRowProps {
  readonly children: React.ReactNode;
  readonly onPress?: () => void;
  readonly onLongPress?: () => void;
  readonly selected?: boolean;
  readonly isLast?: boolean;
  readonly disabled?: boolean;
  readonly accessibilityLabel?: string;
  readonly accessibilityRole?: AccessibilityRole;
  readonly accessibilityState?: AccessibilityState;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

/**
 * Interactive list row primitive with automatic Surface style differentiation:
 * - `inset`: rounded outlined card with gap between items
 * - `hybrid` / `flat`: flat full-width row separated by 1px borderHairline
 * - `phone`: edge-to-edge tight row (12pt horizontal padding) with 1px hairline dividers
 */
export function SurfaceRow({
  children,
  onPress,
  onLongPress,
  selected = false,
  isLast = false,
  disabled = false,
  accessibilityLabel,
  accessibilityRole = 'button',
  accessibilityState,
  style,
  testID,
}: SurfaceRowProps) {
  const { theme } = useTheme();
  const { colors, spacing, surfaceMetrics } = theme;

  const isCard = surfaceMetrics.itemUsesCard;

  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      onLongPress={onLongPress}
      disabled={disabled}
      accessibilityRole={accessibilityRole}
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected, disabled, ...accessibilityState }}
      style={({ pressed }) => [
        styles.rowBase,
        isCard
          ? {
              marginHorizontal: spacing.md,
              marginBottom: isLast ? 0 : surfaceMetrics.itemGap,
              borderRadius: surfaceMetrics.itemRadius,
              borderWidth: 1,
              borderColor: selected ? colors.selectionBorder : colors.borderHairline,
              backgroundColor: selected
                ? colors.selectionBg
                : pressed
                  ? colors.bgHover
                  : colors.bgElevated,
              paddingHorizontal: spacing.lg,
              paddingVertical: spacing.md,
            }
          : {
              marginHorizontal: 0,
              borderRadius: 0,
              borderBottomWidth: isLast ? 0 : 1,
              borderBottomColor: colors.borderHairline,
              backgroundColor: selected
                ? colors.selectionBg
                : pressed
                  ? colors.bgHover
                  : colors.bgCanvas,
              paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
              paddingVertical: spacing.md,
            },
        style,
      ]}
    >
      {selected && !isCard ? (
        <View
          pointerEvents="none"
          style={[styles.activeEdge, { backgroundColor: colors.accentText }]}
        />
      ) : null}
      {children}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  rowBase: {
    position: 'relative',
    minHeight: 44,
  },
  activeEdge: {
    position: 'absolute',
    left: 0,
    top: 6,
    bottom: 6,
    width: 2.5,
    borderRadius: 1,
  },
});
