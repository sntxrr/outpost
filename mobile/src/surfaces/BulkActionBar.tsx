import { MoreHorizontal, X } from 'lucide-react-native';
import React, { useCallback, useContext, useMemo, useState } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';

import { useBottomChromeInset, useRegisterBottomChromeInset } from '../layout';
import { chromeMetrics, useTheme } from '../theme';
import {
  DEFAULT_MAX_PRIMARY_BULK_ACTIONS,
  resolveBulkActions,
  type BulkActionItem,
  type BulkSelectionMode,
} from './bulk-action-resolver';
import { SwipeDismissSheet, SwipeDismissSheetScrollView } from './SwipeDismissSheet';

/** Minimum bar height (in pt/dp) before layout measurement settles. */
export const BULK_ACTION_BAR_MIN_HEIGHT = 56;

export interface BulkActionBarItemLabel {
  readonly singular: string;
  readonly plural: string;
}

export interface BulkActionBarProps {
  /** Number of currently selected items. Bar hides and unregisters when `<= 0`. */
  readonly selectedCount: number;
  /**
   * Optional total selectable count in the current view. When provided, `Select all`
   * displays only while `selectedCount < totalCount`.
   */
  readonly totalCount?: number;
  /** Declarative `scope: 'single' | 'batch' | 'both'` action list (ADR-0038 §3). */
  readonly actions: readonly BulkActionItem[];
  /** Clears the current selection. */
  readonly onClear: () => void;
  /** Optional handler enabling the `Select all` control. */
  readonly onSelectAll?: () => void;
  /** Maximum icon slots rendered directly on the bar before spilling to `⋯` (default `3`). */
  readonly maxPrimaryActions?: number;
  /** Disables actions while a bulk mutation is in flight. */
  readonly busy?: boolean;
  /** Noun used in the toolbar accessibility label (e.g. `{ singular: 'note', plural: 'notes' }`). */
  readonly itemLabel?: string | BulkActionBarItemLabel;
  /** Optional display override for the count label (default `"<N> selected"`). */
  readonly countLabel?: string;
  /** Optional status or guard explanation (e.g. `"Move: Needs connection"` or `"Max 100"`). */
  readonly subtitle?: string | null;
  readonly subtitleTone?: 'muted' | 'danger';
  readonly selectAllLabel?: string;
  readonly selectAllAccessibilityLabel?: string;
  readonly clearAccessibilityLabel?: string;
  readonly overflowTitle?: string;
  readonly overflowAccessibilityLabel?: string;
  /**
   * Optional custom handler for the `⋯` button when a screen manages its own
   * overflow sheet externally. When omitted, `BulkActionBar` presents a built-in
   * `SwipeDismissSheet` populated with all resolved overflow actions.
   */
  readonly onOverflowPress?: () => void;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

function formatToolbarAccessibilityLabel(
  selectedCount: number,
  itemLabel?: string | BulkActionBarItemLabel,
): string {
  if (!itemLabel) {
    return `${selectedCount} ${selectedCount === 1 ? 'item' : 'items'} selected`;
  }
  if (typeof itemLabel === 'string') {
    return `${selectedCount} ${itemLabel} selected`;
  }
  return `${selectedCount} ${selectedCount === 1 ? itemLabel.singular : itemLabel.plural} selected`;
}

function isActionDestructive(action: BulkActionItem): boolean {
  return action.tone === 'danger' || action.destructive === true;
}

function renderActionIcon(
  action: BulkActionItem,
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
 * Shared mobile multi-select action bar (ADR-0038).
 *
 * - Evaluates declarative `scope: 'single' | 'batch' | 'both'` actions so single
 *   selection mirrors detail `⋯` parity and batch selection narrows cleanly.
 * - Docks cleanly at the bottom on phones while consulting
 *   `useBottomChromeInset().consumesBottomSafeArea` so `insets.bottom` is never
 *   double-applied above `BottomTabBar`.
 * - Renders consistently in Flat Architectural framing on tablets (`effectiveSurface`).
 * - Registers its live height under the `'bulk-action-bar'` bottom-chrome slot so
 *   root-mounted `ToastHost` clears it automatically without overlap.
 * - Integrates a `SwipeDismissSheet` for `⋯` overflow actions (zero raw `<Modal>`).
 */
export function BulkActionBar(props: BulkActionBarProps) {
  if (!Number.isFinite(props.selectedCount) || props.selectedCount <= 0) {
    return null;
  }
  return <BulkActionBarContent {...props} />;
}

function BulkActionBarContent({
  selectedCount,
  totalCount,
  actions,
  onClear,
  onSelectAll,
  maxPrimaryActions = DEFAULT_MAX_PRIMARY_BULK_ACTIONS,
  busy = false,
  itemLabel,
  countLabel,
  subtitle,
  subtitleTone = 'muted',
  selectAllLabel = 'Select all',
  selectAllAccessibilityLabel,
  clearAccessibilityLabel = 'Clear selection',
  overflowTitle = 'More actions',
  overflowAccessibilityLabel = 'More actions',
  onOverflowPress,
  style,
  testID = 'bulk-action-bar',
}: BulkActionBarProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, typography, surfaceMetrics } = theme;
  const insets = useContext(SafeAreaInsetsContext);
  const bottomChromeInset = useBottomChromeInset();

  const [overflowOpenForMode, setOverflowOpenForMode] =
    useState<BulkSelectionMode | null>(null);
  const [measuredHeight, setMeasuredHeight] = useState<number | null>(null);

  const resolved = useMemo(
    () => resolveBulkActions(actions, selectedCount, { maxPrimaryActions }),
    [actions, selectedCount, maxPrimaryActions],
  );

  const safeAreaBottom = insets?.bottom ?? 0;
  const applySafeAreaBottom =
    !bottomChromeInset.consumesBottomSafeArea && safeAreaBottom > 0;
  const paddingBottom = applySafeAreaBottom
    ? Math.max(spacing.sm, safeAreaBottom)
    : spacing.sm;
  const fallbackHeight =
    BULK_ACTION_BAR_MIN_HEIGHT + Math.max(0, paddingBottom - spacing.sm);
  const registeredHeight = measuredHeight ?? fallbackHeight;

  useRegisterBottomChromeInset('bulk-action-bar', registeredHeight, {
    consumesBottomSafeArea: applySafeAreaBottom,
  });

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const nextHeight = Math.round(event.nativeEvent.layout.height);
    if (nextHeight > 0) {
      setMeasuredHeight((prev) => (prev === nextHeight ? prev : nextHeight));
    }
  }, []);

  const isFlatTablet = effectiveSurface === 'flat';
  const buttonRadius = isFlatTablet ? radii.xs : radii.sm;
  const horizontalPadding = isFlatTablet
    ? surfaceMetrics.contentPaddingHorizontal
    : spacing.sm;
  const showSelectAll =
    typeof onSelectAll === 'function' &&
    (totalCount === undefined || selectedCount < totalCount);
  const showOverflowTrigger =
    resolved.overflow.length > 0 || typeof onOverflowPress === 'function';
  const overflowSheetVisible =
    overflowOpenForMode !== null &&
    overflowOpenForMode === resolved.mode &&
    resolved.overflow.length > 0 &&
    !onOverflowPress;
  const resolvedCountLabel = countLabel ?? `${selectedCount} selected`;

  const handleClearPress = () => {
    setOverflowOpenForMode(null);
    onClear();
  };

  const handleOverflowTriggerPress = () => {
    if (onOverflowPress) {
      onOverflowPress();
      return;
    }
    setOverflowOpenForMode(resolved.mode);
  };

  return (
    <>
      <View
        testID={testID}
        accessibilityRole="toolbar"
        accessibilityLabel={formatToolbarAccessibilityLabel(selectedCount, itemLabel)}
        onLayout={handleLayout}
        style={[
          styles.bar,
          {
            backgroundColor: colors.bgElevated,
            borderTopColor: colors.borderStrong,
            paddingHorizontal: horizontalPadding,
            paddingTop: spacing.sm,
            paddingBottom,
            margin: 0,
            borderRadius: 0,
          },
          style,
        ]}
      >
        <Pressable
          testID={`${testID}-clear`}
          onPress={handleClearPress}
          hitSlop={6}
          accessibilityRole="button"
          accessibilityLabel={clearAccessibilityLabel}
          style={({ pressed }) => [
            styles.clearButton,
            {
              borderRadius: buttonRadius,
              backgroundColor: pressed ? colors.bgHover : 'transparent',
            },
          ]}
        >
          <X size={18} color={colors.textSecondary} strokeWidth={2} />
        </Pressable>

        <View style={styles.metaColumn}>
          <View style={styles.countRow}>
            <Text
              testID={`${testID}-count`}
              numberOfLines={1}
              style={[
                typography.bodySemibold,
                styles.tabular,
                styles.countText,
                { color: colors.textPrimary },
              ]}
            >
              {resolvedCountLabel}
            </Text>
          </View>

          {showSelectAll ? (
            <Pressable
              testID={`${testID}-select-all`}
              disabled={busy}
              onPress={onSelectAll}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={selectAllAccessibilityLabel ?? selectAllLabel}
              accessibilityState={{ disabled: busy }}
              style={({ pressed }) => [
                styles.selectAllButton,
                {
                  borderRadius: radii.xs,
                  opacity: busy ? 0.45 : pressed ? 0.7 : 1,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  typography.caption,
                  styles.selectAllLabel,
                  { color: colors.accentText },
                ]}
              >
                {selectAllLabel}
              </Text>
            </Pressable>
          ) : null}

          {subtitle ? (
            <Text
              testID={`${testID}-subtitle`}
              numberOfLines={1}
              style={[
                typography.micro,
                {
                  color:
                    subtitleTone === 'danger'
                      ? colors.statusErr
                      : colors.textMuted,
                },
              ]}
            >
              {subtitle}
            </Text>
          ) : null}
        </View>

        <View
          style={[
            styles.actionsCluster,
            { gap: isFlatTablet ? spacing.xs + 2 : spacing.xs },
          ]}
        >
          {resolved.primary.map((action) => {
            const isDisabled = busy || Boolean(action.disabled);
            const destructive = isActionDestructive(action);
            const iconColor = isDisabled
              ? colors.textMuted
              : destructive
                ? colors.statusErr
                : colors.textPrimary;
            const a11yLabel =
              action.accessibilityLabel ??
              (action.detail ? `${action.label}, ${action.detail}` : action.label);

            return (
              <Pressable
                key={action.id}
                testID={action.testID ?? `${testID}-action-${action.id}`}
                disabled={isDisabled}
                onPress={() => {
                  void action.onPress();
                }}
                hitSlop={2}
                accessibilityRole="button"
                accessibilityLabel={a11yLabel}
                accessibilityHint={action.accessibilityHint}
                accessibilityState={{ disabled: isDisabled }}
                style={({ pressed }) => [
                  styles.iconAction,
                  {
                    borderRadius: buttonRadius,
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    opacity: isDisabled ? 0.45 : 1,
                  },
                ]}
              >
                {renderActionIcon(action, iconColor, 18)}
              </Pressable>
            );
          })}

          {showOverflowTrigger ? (
            <Pressable
              testID={`${testID}-overflow-trigger`}
              disabled={busy}
              onPress={handleOverflowTriggerPress}
              hitSlop={2}
              accessibilityRole="button"
              accessibilityLabel={overflowAccessibilityLabel}
              accessibilityState={{ disabled: busy }}
              style={({ pressed }) => [
                styles.iconAction,
                {
                  borderRadius: buttonRadius,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  opacity: busy ? 0.45 : 1,
                },
              ]}
            >
              <MoreHorizontal size={18} color={colors.textPrimary} strokeWidth={2} />
            </Pressable>
          ) : null}
        </View>
      </View>

      <SwipeDismissSheet
        visible={overflowSheetVisible}
        onDismiss={() => setOverflowOpenForMode(null)}
        tabletMaxWidth={360}
        backdropAccessibilityLabel={`Close ${overflowTitle}`}
        testID={`${testID}-overflow-sheet`}
        sheetTestID={`${testID}-overflow-menu`}
      >
        <View
          style={[
            styles.sheetHeader,
            {
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: spacing.lg,
              paddingVertical: spacing.md,
            },
          ]}
        >
          <Text
            accessibilityRole="header"
            numberOfLines={1}
            style={[
              typography.bodySemibold,
              styles.sheetTitle,
              { color: colors.textPrimary },
            ]}
          >
            {overflowTitle}
          </Text>
          <Pressable
            testID={`${testID}-overflow-close`}
            onPress={() => setOverflowOpenForMode(null)}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel={`Close ${overflowTitle}`}
          >
            <X size={18} color={colors.textMuted} strokeWidth={2} />
          </Pressable>
        </View>

        <SwipeDismissSheetScrollView
          contentContainerStyle={{ paddingVertical: spacing.xs }}
        >
          {resolved.overflow.map((action) => {
            const isDisabled = busy || Boolean(action.disabled);
            const destructive = isActionDestructive(action);
            const labelColor = isDisabled
              ? colors.textMuted
              : destructive
                ? colors.statusErr
                : colors.textPrimary;
            const iconColor = isDisabled
              ? colors.textMuted
              : destructive
                ? colors.statusErr
                : colors.textSecondary;
            const a11yLabel =
              action.accessibilityLabel ??
              (action.detail ? `${action.label}, ${action.detail}` : action.label);

            return (
              <Pressable
                key={action.id}
                testID={action.testID ?? `${testID}-overflow-${action.id}`}
                disabled={isDisabled}
                onPress={() => {
                  setOverflowOpenForMode(null);
                  void action.onPress();
                }}
                accessibilityRole="button"
                accessibilityLabel={a11yLabel}
                accessibilityHint={action.accessibilityHint}
                accessibilityState={{ disabled: isDisabled }}
                style={({ pressed }) => [
                  styles.sheetRow,
                  {
                    paddingHorizontal: spacing.lg,
                    backgroundColor: pressed ? colors.bgHover : 'transparent',
                    opacity: isDisabled ? 0.45 : 1,
                  },
                ]}
              >
                {renderActionIcon(action, iconColor, 18)}
                <View style={styles.sheetRowText}>
                  <Text
                    numberOfLines={1}
                    style={[typography.body, { color: labelColor }]}
                  >
                    {action.label}
                  </Text>
                  {action.detail ? (
                    <Text
                      numberOfLines={1}
                      style={[typography.caption, { color: colors.textMuted }]}
                    >
                      {action.detail}
                    </Text>
                  ) : null}
                </View>
              </Pressable>
            );
          })}
        </SwipeDismissSheetScrollView>
      </SwipeDismissSheet>
    </>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: BULK_ACTION_BAR_MIN_HEIGHT,
    borderTopWidth: 1,
  },
  clearButton: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  metaColumn: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  countRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  countText: {
    flexShrink: 1,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  selectAllButton: {
    alignSelf: 'flex-start',
    paddingVertical: 1,
  },
  selectAllLabel: {
    fontWeight: '600',
  },
  actionsCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 0,
  },
  iconAction: {
    width: 40,
    height: 40,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  sheetTitle: {
    flex: 1,
  },
  sheetRow: {
    minHeight: chromeMetrics.touchTargetMin,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 8,
  },
  sheetRowText: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
});
