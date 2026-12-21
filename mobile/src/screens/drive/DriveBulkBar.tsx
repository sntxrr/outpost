import { Ellipsis, FolderInput, Star, StarOff, Trash2, X } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { chromeMetrics, useTheme } from '@/theme';

import type { DriveBulkPlan } from './drive-logic';

export interface DriveBulkBarProps {
  readonly plan: DriveBulkPlan;
  readonly totalCount: number;
  readonly onClear: () => void;
  readonly onSelectAll: () => void;
  readonly onMove: () => void;
  readonly onToggleStar: () => void;
  readonly onTrash: () => void;
  readonly onMore: () => void;
}

/** Multi-select bar: Move, Star, Move to Trash, and `⋯` for the rest. */
export function DriveBulkBar({ plan, totalCount, onClear, onSelectAll, onMove, onToggleStar, onTrash, onMore }: DriveBulkBarProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const icon = (
    key: string,
    label: string,
    enabled: boolean,
    onPress: () => void,
    render: (color: string) => React.ReactNode,
    destructive = false,
  ) => (
    <Pressable
      key={key}
      testID={`drive-bulk-${key}`}
      onPress={onPress}
      disabled={!enabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !enabled }}
      style={({ pressed }) => [styles.iconButton, { borderRadius: radii.sm }, pressed && enabled && { backgroundColor: colors.bgHover }]}
    >
      {render(!enabled ? colors.textMuted : destructive ? colors.statusErr : colors.textPrimary)}
    </Pressable>
  );
  return (
    <View
      testID="drive-bulk-bar"
      style={[styles.bar, { paddingHorizontal: spacing.sm, borderTopColor: colors.borderHairline, backgroundColor: colors.bgChrome }]}
    >
      <Pressable
        testID="drive-bulk-clear"
        onPress={onClear}
        accessibilityRole="button"
        accessibilityLabel="Clear selection"
        style={({ pressed }) => [styles.iconButton, { borderRadius: radii.sm }, pressed && { backgroundColor: colors.bgHover }]}
      >
        <X size={18} color={colors.textSecondary} />
      </Pressable>
      <View style={styles.countBlock}>
        <Text testID="drive-bulk-count" style={[typography.bodySemibold, { color: colors.textPrimary }]}>
          {`${plan.count} selected`}
        </Text>
        {plan.disabledReason ? (
          <Text style={[typography.caption, { color: colors.textMuted }]}>{plan.disabledReason}</Text>
        ) : plan.count < totalCount ? (
          <Pressable testID="drive-bulk-select-all" onPress={onSelectAll} accessibilityRole="button" hitSlop={6}>
            <Text style={[typography.caption, { color: colors.accentText }]}>Select all</Text>
          </Pressable>
        ) : null}
      </View>
      {icon('move', 'Move', plan.canMove, onMove, (color) => <FolderInput size={19} color={color} />)}
      {icon('star', plan.starTarget ? 'Star' : 'Unstar', plan.canStar, onToggleStar, (color) =>
        plan.starTarget ? <Star size={19} color={color} /> : <StarOff size={19} color={color} />,
      )}
      {icon('trash', 'Move to Trash', plan.canTrash, onTrash, (color) => <Trash2 size={19} color={color} />, true)}
      {icon('more', 'More actions', plan.count > 0, onMore, (color) => <Ellipsis size={19} color={color} />)}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    minHeight: 56,
    borderTopWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  countBlock: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 4,
  },
  iconButton: {
    width: chromeMetrics.touchTargetMin,
    height: chromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
