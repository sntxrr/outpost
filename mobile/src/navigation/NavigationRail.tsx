import { PanelRight, PanelRightClose } from 'lucide-react-native';
import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useTheme } from '../theme';
import { OUTPOST_APPS, SETTINGS_ROUTE, type AppId, type ShellRouteId } from './apps';
import type { LongPressNavItem } from './NavLabelOverlay';
import { OutpostMark } from './OutpostMark';

export interface NavigationRailProps {
  readonly activeRoute: ShellRouteId;
  readonly canShowWorkbench: boolean;
  readonly workbenchOpen: boolean;
  readonly onSelectApp: (appId: AppId) => void;
  readonly onSelectSettings: () => void;
  readonly onToggleWorkbench: () => void;
  readonly onLongPressItem: (item: LongPressNavItem) => void;
}

/**
 * Tablet presentation of Outpost's unified six-App navigator (from 600pt width).
 * Anchors Outpost's fire-lookout tower mark at top, the 6 Apps in the primary column,
 * and Workbench (from 768pt) + Settings in the footer.
 */
export function NavigationRail({
  activeRoute,
  canShowWorkbench,
  workbenchOpen,
  onSelectApp,
  onSelectSettings,
  onToggleWorkbench,
  onLongPressItem,
}: NavigationRailProps) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, chromeMetrics, radii, spacing, fontFamilies } = theme;
  const SettingsIcon = SETTINGS_ROUTE.icon;
  const settingsSelected = activeRoute === 'settings';
  const WorkbenchIcon = workbenchOpen ? PanelRightClose : PanelRight;

  return (
    <View
      testID="shell-navigation-rail"
      style={[
        styles.rail,
        {
          width: chromeMetrics.navigationRailWidth + insets.left,
          paddingLeft: insets.left + 6,
          paddingRight: 6,
          paddingTop: Math.max(insets.top, spacing.md),
          paddingBottom: Math.max(insets.bottom, spacing.md),
          backgroundColor: colors.bgRail,
          borderRightColor: colors.borderHairline,
        },
      ]}
    >
      <View style={styles.brandSlot}>
        <OutpostMark size={26} testID="rail-outpost-mark" />
      </View>

      <ScrollView
        accessibilityRole="tablist"
        contentContainerStyle={styles.appList}
        showsVerticalScrollIndicator={false}
      >
        {OUTPOST_APPS.map((app) => {
          const selected = activeRoute === app.id;
          const Icon = app.icon;
          const tint = selected ? colors.accentText : colors.textSecondary;

          return (
            <Pressable
              key={app.id}
              testID={`nav-rail-${app.id}`}
              onPress={() => onSelectApp(app.id)}
              onLongPress={() => onLongPressItem({ label: app.label, icon: app.icon })}
              accessibilityRole="tab"
              accessibilityLabel={app.label}
              accessibilityHint={`Opens ${app.label}. Long press to preview label.`}
              accessibilityState={{ selected }}
              style={({ pressed }) => [
                styles.railItem,
                {
                  borderRadius: radii.md,
                  backgroundColor: selected
                    ? colors.selectionBg
                    : pressed
                      ? colors.bgHover
                      : 'transparent',
                },
              ]}
            >
              {selected ? (
                <View
                  pointerEvents="none"
                  style={[styles.activeEdge, { backgroundColor: colors.accentText }]}
                />
              ) : null}
              <Icon size={20} color={tint} strokeWidth={selected ? 2.15 : 1.75} />
              <Text
                numberOfLines={1}
                ellipsizeMode="clip"
                adjustsFontSizeToFit
                minimumFontScale={0.85}
                style={[
                  styles.label,
                  {
                    color: tint,
                    fontFamily: selected
                      ? fontFamilies.sans.semibold
                      : fontFamilies.sans.medium,
                  },
                ]}
              >
                {app.label}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      <View style={[styles.footer, { borderTopColor: colors.borderHairline }]}>
        {canShowWorkbench ? (
          <Pressable
            testID="rail-workbench-toggle"
            onPress={onToggleWorkbench}
            onLongPress={() =>
              onLongPressItem({ label: 'Workbench', icon: WorkbenchIcon })
            }
            accessibilityRole="button"
            accessibilityLabel="Workbench"
            accessibilityState={{ expanded: workbenchOpen }}
            style={({ pressed }) => [
              styles.railItem,
              {
                borderRadius: radii.md,
                backgroundColor: workbenchOpen
                  ? colors.selectionBg
                  : pressed
                    ? colors.bgHover
                    : 'transparent',
              },
            ]}
          >
            <WorkbenchIcon
              size={19}
              color={workbenchOpen ? colors.accentText : colors.textSecondary}
              strokeWidth={1.85}
            />
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              adjustsFontSizeToFit
              minimumFontScale={0.8}
              style={[
                styles.label,
                {
                  fontSize: 9.5,
                  color: workbenchOpen ? colors.accentText : colors.textSecondary,
                  fontFamily: workbenchOpen
                    ? fontFamilies.sans.semibold
                    : fontFamilies.sans.medium,
                },
              ]}
            >
              Workbench
            </Text>
          </Pressable>
        ) : null}

        <Pressable
          testID="rail-settings-button"
          onPress={onSelectSettings}
          onLongPress={() =>
            onLongPressItem({
              label: SETTINGS_ROUTE.label,
              icon: SETTINGS_ROUTE.icon,
            })
          }
          accessibilityRole="tab"
          accessibilityLabel={SETTINGS_ROUTE.label}
          accessibilityState={{ selected: settingsSelected }}
          style={({ pressed }) => [
            styles.railItem,
            {
              borderRadius: radii.md,
              backgroundColor: settingsSelected
                ? colors.selectionBg
                : pressed
                  ? colors.bgHover
                  : 'transparent',
            },
          ]}
        >
          {settingsSelected ? (
            <View
              pointerEvents="none"
              style={[styles.activeEdge, { backgroundColor: colors.accentText }]}
            />
          ) : null}
          <SettingsIcon
            size={19}
            color={settingsSelected ? colors.accentText : colors.textSecondary}
            strokeWidth={settingsSelected ? 2.15 : 1.75}
          />
          <Text
            numberOfLines={1}
            style={[
              styles.label,
              {
                color: settingsSelected ? colors.accentText : colors.textSecondary,
                fontFamily: settingsSelected
                  ? fontFamilies.sans.semibold
                  : fontFamilies.sans.medium,
              },
            ]}
          >
            Settings
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  rail: {
    flexDirection: 'column',
    borderRightWidth: 1,
    alignItems: 'stretch',
  },
  brandSlot: {
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 8,
  },
  appList: {
    gap: 4,
    paddingBottom: 8,
  },
  railItem: {
    minHeight: 50,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 6,
    paddingHorizontal: 2,
    gap: 3,
    position: 'relative',
  },
  activeEdge: {
    position: 'absolute',
    left: 0,
    top: 9,
    bottom: 9,
    width: 2.5,
    borderRadius: 1,
  },
  label: {
    fontSize: 10.5,
    lineHeight: 13,
    letterSpacing: -0.15,
    textAlign: 'center',
  },
  footer: {
    borderTopWidth: 1,
    paddingTop: 8,
    gap: 4,
  },
});
