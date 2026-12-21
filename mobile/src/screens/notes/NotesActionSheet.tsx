import type { LucideIcon } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { SwipeDismissSheet, SwipeDismissSheetScrollView } from '@/surfaces';
import { useTheme } from '@/theme';

export interface NotesSheetAction {
  readonly id: string;
  readonly label: string;
  readonly icon?: LucideIcon;
  /** Second line (e.g. "Needs connection"). */
  readonly detail?: string;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  /** Indent level for tree rows (Move). */
  readonly depth?: number;
}

export interface NotesActionSheetProps {
  readonly visible: boolean;
  readonly title: string;
  readonly subtitle?: string;
  readonly actions: readonly NotesSheetAction[];
  readonly onSelect: (id: string) => void;
  readonly onDismiss: () => void;
  readonly testID: string;
}

/**
 * Swipe-dismissible list of actions for Notes (the Note `⋯` menu, Share choices,
 * Move targets, templates). A bottom sheet on phones, a centered card on tablets.
 */
export function NotesActionSheet({
  visible,
  title,
  subtitle,
  actions,
  onSelect,
  onDismiss,
  testID,
}: NotesActionSheetProps) {
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;
  return (
    <SwipeDismissSheet
      visible={visible}
      onDismiss={onDismiss}
      backdropAccessibilityLabel={`Close ${title}`}
      testID={testID}
    >
      <View style={[styles.header, { borderBottomColor: colors.borderHairline, padding: spacing.md }]}>
        <Text numberOfLines={1} style={[typography.bodySemibold, { color: colors.textPrimary }]}>
          {title}
        </Text>
        {subtitle ? (
          <Text numberOfLines={2} style={[typography.caption, { color: colors.textSecondary }]}>
            {subtitle}
          </Text>
        ) : null}
      </View>
      <SwipeDismissSheetScrollView contentContainerStyle={{ paddingVertical: spacing.xs }}>
        {actions.map((action) => {
          const Icon = action.icon;
          const tint = action.disabled
            ? colors.textMuted
            : action.destructive
              ? colors.statusErr
              : colors.textPrimary;
          return (
            <Pressable
              key={action.id}
              testID={`${testID}-${action.id}`}
              disabled={action.disabled}
              onPress={() => onSelect(action.id)}
              accessibilityRole="button"
              accessibilityLabel={action.detail ? `${action.label}, ${action.detail}` : action.label}
              accessibilityState={{ disabled: Boolean(action.disabled) }}
              style={({ pressed }) => [
                styles.row,
                {
                  paddingLeft: spacing.md + (action.depth ?? 0) * spacing.lg,
                  paddingRight: spacing.md,
                  backgroundColor: pressed ? colors.bgHover : 'transparent',
                },
              ]}
            >
              {Icon ? <Icon size={18} color={action.destructive && !action.disabled ? colors.statusErr : colors.textSecondary} strokeWidth={1.9} /> : null}
              <View style={styles.rowText}>
                <Text numberOfLines={1} style={[typography.body, { color: tint }]}>
                  {action.label}
                </Text>
                {action.detail ? (
                  <Text numberOfLines={1} style={[typography.caption, { color: colors.textMuted }]}>
                    {action.detail}
                  </Text>
                ) : null}
              </View>
            </Pressable>
          );
        })}
      </SwipeDismissSheetScrollView>
    </SwipeDismissSheet>
  );
}

const styles = StyleSheet.create({
  header: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 2,
  },
  row: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 8,
  },
  rowText: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
});
