import * as Haptics from 'expo-haptics';
import { Plus } from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';

import { chromeMetrics as designChromeMetrics, useTheme } from '../theme';
import { useOptionalShell } from './AppShell';
import { UniversalCreateSheet, type UniversalCreateRoutes } from './UniversalCreateSheet';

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
  const [universalCreateOpen, setUniversalCreateOpen] = useState(false);

  const routes = useMemo<UniversalCreateRoutes | null>(
    () =>
      shell
        ? {
            navigateTo: shell.navigateTo,
            openWorkbench: shell.canShowWorkbench ? shell.openWorkbench : null,
          }
        : null,
    [shell],
  );

  const openUniversalCreate = routes
    ? () => {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
        setUniversalCreateOpen(true);
      }
    : undefined;
  const handleLongPress = onLongPress === null ? undefined : (onLongPress ?? openUniversalCreate);

  return (
    <>
      <Pressable
        testID={testID}
        disabled={disabled}
        onPress={onPress}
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
      {routes ? (
        <UniversalCreateSheet
          visible={universalCreateOpen}
          onDismiss={() => setUniversalCreateOpen(false)}
          routes={routes}
        />
      ) : null}
    </>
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
