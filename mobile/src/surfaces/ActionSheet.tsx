import { Check } from 'lucide-react-native';
import React from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { chromeMetrics, useTheme } from '../theme';
import { SwipeDismissSheet, SwipeDismissSheetScrollView } from './SwipeDismissSheet';

export type ActionSheetIconComponent = React.ComponentType<{
  readonly size?: number;
  readonly color?: string;
  readonly strokeWidth?: number;
}>;

export interface ActionSheetIconRenderParams {
  readonly color: string;
  readonly size: number;
}

export type ActionSheetTone = 'default' | 'danger';

export interface ActionSheetAction {
  readonly id: string;
  readonly label: string;
  /** Optional secondary line under the label (e.g. `"Needs connection"` or `"Can be undone"`). */
  readonly detail?: string | null;
  /** Lucide icon component or React element rendered at the start of the row. */
  readonly icon?: ActionSheetIconComponent | React.ReactElement;
  /** Optional custom icon renderer receiving the resolved tint color and size. */
  readonly renderIcon?: (params: ActionSheetIconRenderParams) => React.ReactNode;
  readonly onPress: () => void | Promise<void>;
  readonly tone?: ActionSheetTone;
  /** Convenience alias for `tone: 'danger'`. */
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly selected?: boolean;
  /** Automatically invokes `onDismiss` after `onPress` when true (default `true`). */
  readonly dismissOnPress?: boolean;
  readonly accessibilityLabel?: string;
  readonly accessibilityHint?: string;
  readonly testID?: string;
}

export interface ActionSheetProps {
  readonly visible: boolean;
  readonly title?: string;
  readonly subtitle?: string | null;
  readonly actions: readonly ActionSheetAction[];
  readonly onDismiss: () => void;
  /** Renders an explicit Cancel row separated by a hairline at the bottom (default `false`). */
  readonly showCancel?: boolean;
  readonly cancelLabel?: string;
  readonly tabletMaxWidth?: number;
  readonly useModal?: boolean;
  readonly backdropAccessibilityLabel?: string;
  readonly testID?: string;
  readonly sheetTestID?: string;
}

function renderSheetIcon(
  action: ActionSheetAction,
  color: string,
  size: number,
): React.ReactNode {
  if (action.renderIcon) {
    return action.renderIcon({ color, size });
  }
  if (!action.icon) {
    return null;
  }
  if (React.isValidElement(action.icon)) {
    return action.icon;
  }
  const IconComponent = action.icon;
  return <IconComponent size={size} color={color} strokeWidth={1.9} />;
}

/**
 * Shared mobile action menu sheet built on `SwipeDismissSheet` (ADR-0038).
 * Replaces ad-hoc action sheets and native `ActionSheetIOS` choosers with one
 * swipe-dismissible, themed surface across phones and tablets.
 */
export function ActionSheet({
  visible,
  title,
  subtitle,
  actions,
  onDismiss,
  showCancel = false,
  cancelLabel = 'Cancel',
  tabletMaxWidth = 400,
  useModal = true,
  backdropAccessibilityLabel,
  testID = 'action-sheet',
  sheetTestID,
}: ActionSheetProps) {
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;
  const resolvedBackdropLabel =
    backdropAccessibilityLabel ?? (title ? `Close ${title}` : 'Close actions');

  return (
    <SwipeDismissSheet
      visible={visible}
      onDismiss={onDismiss}
      tabletMaxWidth={tabletMaxWidth}
      useModal={useModal}
      backdropAccessibilityLabel={resolvedBackdropLabel}
      testID={testID}
      sheetTestID={sheetTestID}
    >
      {title || subtitle ? (
        <View
          style={[
            styles.header,
            {
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: spacing.lg,
              paddingTop: spacing.xs,
              paddingBottom: spacing.md,
            },
          ]}
        >
          {title ? (
            <Text
              accessibilityRole="header"
              numberOfLines={1}
              style={[typography.bodySemibold, { color: colors.textPrimary }]}
            >
              {title}
            </Text>
          ) : null}
          {subtitle ? (
            <Text
              numberOfLines={2}
              style={[typography.caption, { color: colors.textSecondary }]}
            >
              {subtitle}
            </Text>
          ) : null}
        </View>
      ) : null}

      <SwipeDismissSheetScrollView
        contentContainerStyle={{
          paddingVertical: spacing.xs,
        }}
      >
        {actions.map((action) => {
          const isDisabled = Boolean(action.disabled);
          const isDanger = action.tone === 'danger' || action.destructive === true;
          const labelColor = isDisabled
            ? colors.textMuted
            : isDanger
              ? colors.statusErr
              : action.selected
                ? colors.accentText
                : colors.textPrimary;
          const iconColor = isDisabled
            ? colors.textMuted
            : isDanger
              ? colors.statusErr
              : action.selected
                ? colors.accentText
                : colors.textSecondary;
          const a11yLabel =
            action.accessibilityLabel ??
            (action.detail ? `${action.label}, ${action.detail}` : action.label);
          const renderedIcon = renderSheetIcon(action, iconColor, 18);

          return (
            <Pressable
              key={action.id}
              testID={action.testID ?? `${testID}-action-${action.id}`}
              disabled={isDisabled}
              onPress={() => {
                if (isDisabled) {
                  return;
                }
                void action.onPress();
                if (action.dismissOnPress !== false) {
                  onDismiss();
                }
              }}
              accessibilityRole="button"
              accessibilityLabel={a11yLabel}
              accessibilityHint={action.accessibilityHint}
              accessibilityState={{
                disabled: isDisabled,
                ...(action.selected !== undefined ? { selected: action.selected } : {}),
              }}
              style={({ pressed }) => [
                styles.row,
                {
                  paddingHorizontal: spacing.lg,
                  backgroundColor: action.selected
                    ? colors.selectionBg
                    : pressed && !isDisabled
                      ? colors.bgHover
                      : 'transparent',
                  opacity: isDisabled ? 0.45 : 1,
                },
              ]}
            >
              {renderedIcon}
              <View style={styles.rowText}>
                <Text
                  numberOfLines={1}
                  style={[
                    action.selected ? typography.bodySemibold : typography.body,
                    { color: labelColor },
                  ]}
                >
                  {action.label}
                </Text>
                {action.detail ? (
                  <Text
                    numberOfLines={2}
                    style={[typography.caption, { color: colors.textMuted }]}
                  >
                    {action.detail}
                  </Text>
                ) : null}
              </View>
              {action.selected ? (
                <Check size={16} color={colors.accentText} strokeWidth={2.2} />
              ) : null}
            </Pressable>
          );
        })}

        {showCancel ? (
          <View
            style={[
              styles.cancelDivider,
              {
                borderTopColor: colors.borderHairline,
                marginTop: spacing.xs,
                paddingTop: spacing.xs,
              },
            ]}
          >
            <Pressable
              testID={`${testID}-cancel`}
              onPress={onDismiss}
              accessibilityRole="button"
              accessibilityLabel={cancelLabel}
              style={({ pressed }) => [
                styles.cancelRow,
                {
                  paddingHorizontal: spacing.lg,
                  backgroundColor: pressed ? colors.bgHover : 'transparent',
                },
              ]}
            >
              <Text style={[typography.bodyMedium, { color: colors.textSecondary }]}>
                {cancelLabel}
              </Text>
            </Pressable>
          </View>
        ) : null}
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
    minHeight: chromeMetrics.touchTargetMin,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 10,
  },
  rowText: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  cancelDivider: {
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  cancelRow: {
    minHeight: chromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
  },
});
