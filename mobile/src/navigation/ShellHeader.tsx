import { PanelRight, PanelRightClose, Settings } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { ResponsiveLayout } from '../layout';
import { useTheme } from '../theme';
import { getShellRouteDefinition, type ShellRouteId } from './apps';
import { OutpostMark } from './OutpostMark';

export interface ShellHeaderProps {
  readonly activeRoute: ShellRouteId;
  readonly layout: ResponsiveLayout;
  readonly workbenchOpen: boolean;
  readonly onSelectSettings: () => void;
  readonly onToggleWorkbench: () => void;
}

/**
 * Top App chrome bar displaying the active App title, Settings action on every size,
 * and the Workbench toggle on tablets from 768pt.
 */
export function ShellHeader({
  activeRoute,
  layout,
  workbenchOpen,
  onSelectSettings,
  onToggleWorkbench,
}: ShellHeaderProps) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, chromeMetrics, radii, typography, surfaceMetrics } = theme;

  const routeDef = getShellRouteDefinition(activeRoute);
  const headerHeight = layout.isCompactLandscape
    ? chromeMetrics.compactHeaderHeight
    : chromeMetrics.headerHeight;
  const settingsActive = activeRoute === 'settings';
  const WorkbenchIcon = workbenchOpen ? PanelRightClose : PanelRight;

  return (
    <View
      testID="shell-header"
      style={[
        styles.header,
        {
          backgroundColor: colors.bgChrome,
          borderBottomColor: colors.borderHairline,
          paddingTop: insets.top,
          paddingLeft: surfaceMetrics.contentPaddingHorizontal,
          paddingRight: Math.max(insets.right, surfaceMetrics.contentPaddingHorizontal),
        },
      ]}
    >
      <View style={[styles.row, { height: headerHeight }]}>
        <View style={styles.titleCluster}>
          {layout.navigationMode !== 'rail' ? (
            <OutpostMark size={layout.isCompactLandscape ? 18 : 20} testID="header-outpost-mark" />
          ) : null}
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
        </View>

        <View style={styles.actions}>
          {layout.canShowWorkbench ? (
            <Pressable
              testID="shell-workbench-toggle"
              onPress={onToggleWorkbench}
              accessibilityRole="button"
              accessibilityLabel="Workbench"
              accessibilityState={{ expanded: workbenchOpen }}
              style={({ pressed }) => [
                styles.actionButton,
                styles.workbenchButton,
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
    gap: 12,
  },
  titleCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
    minWidth: 0,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  actionButton: {
    minHeight: 40,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
  },
  workbenchButton: {
    paddingHorizontal: 10,
    gap: 6,
    borderWidth: 1,
  },
  iconOnlyButton: {
    width: 44,
    height: 44,
  },
});
