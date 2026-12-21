import * as Haptics from 'expo-haptics';
import { Plus } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';

import { chromeMetrics as designChromeMetrics, useTheme } from '../theme';
import { useOptionalShell } from './shell-context';

export interface ShellHeaderNewButtonProps {
  readonly onPress: () => void;
  /**
   * Long-press action. Inside `AppShell` it defaults to Universal Create (every create
   * action across the six Apps); pass `null` to turn long-press off.
   */
  readonly onLongPress?: (() => void) | null;
  readonly accessibilityLabel: string;
  readonly label?: string;
  readonly disabled?: boolean;
  readonly testID?: string;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * Shared `+ New` primary create button rendered inside `ShellHeader`'s right
 * action slot across all mobile apps, matching Outpost web's visual identity.
 * Maintains a >=44pt touch target around a crisp accent-filled pill. A tap runs the
 * App's own create; a long-press opens Universal Create.
 */
export function ShellHeaderNewButton({
  onPress,
  onLongPress,
  accessibilityLabel,
  label = 'New',
  disabled = false,
  testID,
  style,
}: ShellHeaderNewButtonProps) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;
  const shell = useOptionalShell();
  const openUniversalCreate = shell
    ? () => {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
        shell.openUniversalCreate();
      }
    : undefined;
  const handleLongPress = onLongPress === null ? undefined : (onLongPress ?? openUniversalCreate);

  return (
    <Pressable
      testID={testID}
      // A disabled tap (e.g. Contacts offline) still lets long-press open Universal Create,
      // since most of its actions work offline.
      disabled={disabled && !handleLongPress}
      onPress={disabled ? undefined : onPress}
      onLongPress={handleLongPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint={handleLongPress ? 'Long-press for more ways to create' : undefined}
      accessibilityActions={handleLongPress ? [{ name: 'longpress', label: 'More ways to create' }] : undefined}
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === 'longpress') handleLongPress?.();
      }}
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
          <Text style={[typography.caption, styles.label, { color: colors.accentFg }]}>{label}</Text>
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
