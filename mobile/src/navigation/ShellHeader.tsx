import { PanelRight, PanelRightClose, Settings } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { ResponsiveLayout } from '../layout';
import { chromeMetrics as designChromeMetrics, useTheme } from '../theme';
import { getShellRouteDefinition, type ShellRouteId } from './apps';
import { OutpostMark } from './OutpostMark';
import type { ShellHeaderSlotConfig } from './ShellHeaderSlot';

export interface ShellHeaderProps {
  readonly activeRoute: ShellRouteId;
  readonly layout: ResponsiveLayout;
  readonly workbenchOpen: boolean;
  readonly onSelectSettings: () => void;
  readonly onToggleWorkbench: () => void;
  /** Optional screen-owned title, right-side actions, and attached-strip flag. */
  readonly slot?: ShellHeaderSlotConfig | null;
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
  onSelectSettings,
  onToggleWorkbench,
  slot = null,
  hasTopBanner = false,
  hasOfflineIndicator = false,
}: ShellHeaderProps) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, chromeMetrics, radii, typography, surfaceMetrics } = theme;

  const routeDef = getShellRouteDefinition(activeRoute);
  const isCompactHeader = layout.isPhone || layout.isCompactLandscape;
  const headerHeight = isCompactHeader
    ? chromeMetrics.compactHeaderHeight
    : chromeMetrics.headerHeight;
  const settingsActive = activeRoute === 'settings';
  const WorkbenchIcon = workbenchOpen ? PanelRightClose : PanelRight;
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
            <OutpostMark size={isCompactHeader ? 18 : 20} testID="header-outpost-mark" />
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

          {layout.canShowWorkbench ? (
            <Pressable
              testID="shell-workbench-toggle"
              onPress={onToggleWorkbench}
              accessibilityRole="button"
              accessibilityLabel="Workbench"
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
                </View>
              )}
            </Pressable>
          ) : null}

          <Pressable
            testID="shell-settings-button"
            onPress={onSelectSettings}
            accessibilityRole="button"
            accessibilityLabel="Settings"
            accessibilityState={{ selected: settingsActive }}
            style={({ pressed }) => [
              styles.actionButton,
              styles.iconOnlyButton,
              {
                borderRadius: radii.md,
                backgroundColor: settingsActive
                  ? colors.selectionBg
                  : pressed
                    ? colors.bgHover
                    : 'transparent',
              },
            ]}
          >
            <Settings
              size={20}
              color={settingsActive ? colors.accentText : colors.textSecondary}
              strokeWidth={settingsActive ? 2.15 : 1.75}
            />
          </Pressable>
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
  iconOnlyButton: {
    width: designChromeMetrics.touchTargetMin,
    height: designChromeMetrics.touchTargetMin,
  },
});
