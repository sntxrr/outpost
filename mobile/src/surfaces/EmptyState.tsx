import React from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import { chromeMetrics, useTheme } from '../theme';
import type { ActionSheetIconComponent } from './ActionSheet';

export interface EmptyStateAction {
  readonly label: string;
  readonly onPress: () => void | Promise<void>;
  readonly disabled?: boolean;
  readonly accessibilityLabel?: string;
  readonly testID?: string;
}

export interface EmptyStateProps {
  /** Optional Lucide icon component or React element displayed above the title. */
  readonly icon?: ActionSheetIconComponent | React.ReactElement;
  readonly title: string;
  readonly description?: string | null;
  readonly primaryAction?: EmptyStateAction;
  readonly secondaryAction?: EmptyStateAction;
  /** Uses tighter vertical padding for pickers, sheets, or inline sections. */
  readonly compact?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

function renderEmptyIcon(
  icon: EmptyStateProps['icon'],
  color: string,
  size: number,
): React.ReactNode {
  if (!icon) {
    return null;
  }
  if (React.isValidElement(icon)) {
    return icon;
  }
  const IconComponent = icon;
  return <IconComponent size={size} color={color} strokeWidth={1.7} />;
}

/**
 * Shared centered empty/placeholder state for lists, pickers, Trash views,
 * and empty tablet detail panes (ADR-0038).
 */
export function EmptyState({
  icon,
  title,
  description,
  primaryAction,
  secondaryAction,
  compact = false,
  style,
  testID = 'empty-state',
}: EmptyStateProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const buttonRadius = effectiveSurface === 'flat' ? radii.xs : radii.sm;
  const iconSize = compact ? 22 : 28;
  const renderedIcon = renderEmptyIcon(icon, colors.textMuted, iconSize);

  return (
    <View
      testID={testID}
      style={[
        styles.container,
        {
          paddingHorizontal: compact ? spacing.lg : spacing.xxl,
          paddingVertical: compact ? spacing.xl : spacing.xxl,
          gap: compact ? spacing.xs : spacing.sm,
        },
        style,
      ]}
    >
      {renderedIcon ? (
        <View
          style={[
            styles.iconWrap,
            {
              marginBottom: compact ? 2 : spacing.xs,
            },
          ]}
        >
          {renderedIcon}
        </View>
      ) : null}

      <Text
        style={[
          compact ? typography.bodyMedium : typography.bodySemibold,
          styles.centeredText,
          { color: colors.textPrimary },
        ]}
      >
        {title}
      </Text>

      {description ? (
        <Text
          style={[
            typography.secondary,
            styles.centeredText,
            styles.description,
            { color: colors.textSecondary },
          ]}
        >
          {description}
        </Text>
      ) : null}

      {primaryAction || secondaryAction ? (
        <View
          style={[
            styles.actionsRow,
            {
              marginTop: spacing.sm,
              gap: spacing.sm,
            },
          ]}
        >
          {primaryAction ? (
            <Pressable
              testID={primaryAction.testID ?? `${testID}-primary-action`}
              disabled={primaryAction.disabled}
              onPress={() => {
                if (!primaryAction.disabled) {
                  void primaryAction.onPress();
                }
              }}
              accessibilityRole="button"
              accessibilityLabel={primaryAction.accessibilityLabel ?? primaryAction.label}
              accessibilityState={{ disabled: Boolean(primaryAction.disabled) }}
              style={({ pressed }) => [
                styles.button,
                {
                  borderRadius: buttonRadius,
                  backgroundColor: pressed ? colors.accentHover : colors.accent,
                  opacity: primaryAction.disabled ? 0.5 : 1,
                },
              ]}
            >
              <Text style={[typography.bodyMedium, { color: colors.accentFg }]}>
                {primaryAction.label}
              </Text>
            </Pressable>
          ) : null}

          {secondaryAction ? (
            <Pressable
              testID={secondaryAction.testID ?? `${testID}-secondary-action`}
              disabled={secondaryAction.disabled}
              onPress={() => {
                if (!secondaryAction.disabled) {
                  void secondaryAction.onPress();
                }
              }}
              accessibilityRole="button"
              accessibilityLabel={
                secondaryAction.accessibilityLabel ?? secondaryAction.label
              }
              accessibilityState={{ disabled: Boolean(secondaryAction.disabled) }}
              style={({ pressed }) => [
                styles.button,
                {
                  borderRadius: buttonRadius,
                  borderWidth: 1,
                  borderColor: colors.borderStrong,
                  backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                  opacity: secondaryAction.disabled ? 0.5 : 1,
                },
              ]}
            >
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                {secondaryAction.label}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconWrap: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  centeredText: {
    textAlign: 'center',
  },
  description: {
    maxWidth: 320,
  },
  actionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
  },
  button: {
    minHeight: chromeMetrics.touchTargetMin,
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
