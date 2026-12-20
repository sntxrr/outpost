import { PanelRight, PanelRightClose, Search } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { ResponsiveLayout } from '../layout';
import { chromeMetrics as designChromeMetrics, useTheme } from '../theme';
import { getShellRouteDefinition, type ShellRouteId } from './apps';
import {
  EMPTY_SHELL_BADGES,
  formatShellBadge,
  formatShellBadgeAccessibilityLabel,
  type ShellBadgeSnapshot,
} from './badge-counts';
import { OutpostMark } from './OutpostMark';
import type { ShellHeaderSlotConfig } from './ShellHeaderSlot';
import { ShellUserMenu } from './ShellUserMenu';

export interface ShellHeaderProps {
  readonly activeRoute: ShellRouteId;
  readonly layout: ResponsiveLayout;
  readonly workbenchOpen: boolean;
  readonly badges?: ShellBadgeSnapshot;
  readonly onSelectSettings: () => void;
  readonly onToggleWorkbench: () => void;
  /** Optional screen-owned title, right-side actions, and attached-strip flag. */
  readonly slot?: ShellHeaderSlotConfig | null;
  /** Optional Unified Search icon trigger handler registered via `useShellSearchTrigger` (#1096). */
  readonly onPressSearch?: () => void;
  /** When true, a top chrome banner (offline indicator or compatibility warning) sits directly below ShellHeader so the bottom hairline stays visible. */
  readonly hasTopBanner?: boolean;
  /** Back-compat alias for `hasTopBanner`. */
  readonly hasOfflineIndicator?: boolean;
}

/**
 * Top App chrome bar displaying the active App title (or screen-owned picker),
 * optional screen right-side actions, Settings action on every size,
 * and the Workbench toggle on tablets from 768pt.
 */
export function ShellHeader({
  activeRoute,
  layout,
  workbenchOpen,
  badges = EMPTY_SHELL_BADGES,
  onSelectSettings,
  onToggleWorkbench,
  slot = null,
  onPressSearch,
  hasTopBanner = false,
  hasOfflineIndicator = false,
}: ShellHeaderProps) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, chromeMetrics, radii, typography, surfaceMetrics, fontFamilies } = theme;

  const routeDef = getShellRouteDefinition(activeRoute);
  const isCompactHeader = layout.isPhone || layout.isCompactLandscape;
  const headerHeight = isCompactHeader
    ? chromeMetrics.compactHeaderHeight
    : chromeMetrics.headerHeight;
  const settingsActive = activeRoute === 'settings';
  const WorkbenchIcon = workbenchOpen ? PanelRightClose : PanelRight;
  const workbenchBadge = formatShellBadge(badges.tasksDue, badges.mode);
  const workbenchAccessibilityLabel = formatShellBadgeAccessibilityLabel(
    'Workbench',
    'workbench',
    badges.tasksDue,
    badges.mode,
  );
  const omitBottomBorder = Boolean(slot?.hasAttachedStrip && !hasTopBanner && !hasOfflineIndicator);

  return (
    <View
      testID="shell-header"
      style={[
        styles.header,
        {
          backgroundColor: colors.bgChrome,
          borderBottomColor: colors.borderHairline,
          borderBottomWidth: omitBottomBorder ? 0 : chromeMetrics.hairlineWidth,
          paddingTop: insets.top,
          paddingLeft: surfaceMetrics.contentPaddingHorizontal,
          paddingRight: Math.max(insets.right, surfaceMetrics.contentPaddingHorizontal),
        },
      ]}
    >
      <View testID="shell-header-row" style={[styles.row, { height: headerHeight }]}>
        <View style={styles.titleCluster}>
          {layout.navigationMode !== 'rail' ? (
            <OutpostMark size={isCompactHeader ? 32 : 36} testID="header-outpost-mark" />
          ) : null}
          {slot?.title ? (
            <View testID="shell-header-title-slot" style={styles.titleSlot}>
              {slot.title}
            </View>
          ) : (
            <Text
              testID="shell-header-title"
              accessibilityRole="header"
              numberOfLines={1}
              style={[
                layout.isCompactLandscape ? typography.heading : typography.title,
                { color: colors.textPrimary },
              ]}
            >
              {routeDef.label}
            </Text>
          )}
        </View>

        <View style={styles.actions}>
          {slot?.rightActions ? (
            <View testID="shell-header-right-actions" style={styles.screenActions}>
              {slot.rightActions}
            </View>
          ) : null}

          {onPressSearch ? (
            <Pressable
              testID="shell-header-search-button"
              onPress={onPressSearch}
              accessibilityRole="button"
              accessibilityLabel="Search"
              style={({ pressed }) => [
                styles.actionButton,
                {
                  borderRadius: radii.sm,
                  backgroundColor: pressed ? colors.bgHover : 'transparent',
                },
              ]}
            >
              <Search size={18} color={colors.textSecondary} strokeWidth={1.85} />
            </Pressable>
          ) : null}

          {layout.canShowWorkbench ? (
            <Pressable
              testID="shell-workbench-toggle"
              onPress={onToggleWorkbench}
              accessibilityRole="button"
              accessibilityLabel={workbenchAccessibilityLabel}
              accessibilityState={{ expanded: workbenchOpen }}
              style={styles.actionButton}
            >
              {({ pressed }) => (
                <View
                  style={[
                    styles.workbenchPill,
                    {
                      borderRadius: radii.md,
                      borderColor: workbenchOpen ? colors.selectionBorder : colors.borderHairline,
                      backgroundColor: workbenchOpen
                        ? colors.selectionBg
                        : pressed
                          ? colors.bgHover
                          : colors.bgElevated,
                    },
                  ]}
                >
                  <WorkbenchIcon
                    size={17}
                    color={workbenchOpen ? colors.accentText : colors.textSecondary}
                    strokeWidth={1.85}
                  />
                  <Text
                    style={[
                      typography.caption,
                      { color: workbenchOpen ? colors.accentText : colors.textPrimary },
                    ]}
                  >
                    Workbench
                  </Text>
                  {workbenchBadge.kind === 'dot' ? (
                    <View
                      pointerEvents="none"
                      testID="shell-workbench-badge-dot"
                      style={[
                        styles.workbenchBadgeDot,
                        { backgroundColor: colors.accent },
                      ]}
                    />
                  ) : workbenchBadge.kind === 'count' ? (
                    <View
                      pointerEvents="none"
                      testID="shell-workbench-badge-count"
                      style={[
                        styles.workbenchBadgeCount,
                        { backgroundColor: colors.accent },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        maxFontSizeMultiplier={1.1}
                        style={[
                          styles.workbenchBadgeCountText,
                          {
                            color: colors.accentFg,
                            fontFamily: fontFamilies.sans.bold,
                          },
                        ]}
                      >
                        {workbenchBadge.label}
                      </Text>
                    </View>
                  ) : null}
                </View>
              )}
            </Pressable>
          ) : null}

          <ShellUserMenu
            layout={layout}
            settingsActive={settingsActive}
            onSelectSettings={onSelectSettings}
          />
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  header: {
    borderBottomWidth: 1,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  titleCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
    minWidth: 0,
  },
  titleSlot: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
  },
  screenActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  actionButton: {
    minHeight: designChromeMetrics.touchTargetMin,
    minWidth: designChromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
  },
  workbenchPill: {
    minHeight: 34,
    paddingHorizontal: 10,
    gap: 6,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  workbenchBadgeDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  workbenchBadgeCount: {
    minWidth: 18,
    height: 18,
    paddingHorizontal: 5,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  workbenchBadgeCountText: {
    fontSize: 10,
    lineHeight: 12,
    fontVariant: ['tabular-nums'],
    includeFontPadding: false,
  },
});
