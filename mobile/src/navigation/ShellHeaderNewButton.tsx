import { Plus } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';

import { chromeMetrics as designChromeMetrics, useTheme } from '../theme';

export interface ShellHeaderNewButtonProps {
  readonly onPress: () => void;
  readonly accessibilityLabel: string;
  readonly label?: string;
  readonly disabled?: boolean;
  readonly testID?: string;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * Shared `+ New` primary create button rendered inside `ShellHeader`'s right
 * action slot across all mobile apps, matching Outpost web's visual identity.
 * Maintains a >=44pt touch target around a crisp accent-filled pill.
 */
export function ShellHeaderNewButton({
  onPress,
  accessibilityLabel,
  label = 'New',
  disabled = false,
  testID,
  style,
}: ShellHeaderNewButtonProps) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;

  return (
    <Pressable
      testID={testID}
      disabled={disabled}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      style={[styles.target, style]}
    >
      {({ pressed }) => (
        <View
          style={[
            styles.pill,
            {
              borderRadius: radii.sm,
              backgroundColor: pressed ? colors.accentHover : colors.accent,
              opacity: disabled ? 0.45 : 1,
            },
          ]}
        >
          <Plus size={14} color={colors.accentFg} strokeWidth={2.25} />
          <Text style={[typography.caption, styles.label, { color: colors.accentFg }]}>
            {label}
          </Text>
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  target: {
    minHeight: designChromeMetrics.touchTargetMin,
    minWidth: designChromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pill: {
    height: 32,
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  label: {
    fontWeight: '600',
  },
});
