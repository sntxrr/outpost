import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useTheme } from '../theme';
import { OUTPOST_APPS, type AppId, type ShellRouteId } from './apps';
import type { LongPressNavItem } from './NavLabelOverlay';

export interface BottomTabBarProps {
  readonly activeRoute: ShellRouteId;
  readonly isNarrowPhone: boolean;
  readonly onSelectApp: (appId: AppId) => void;
  readonly onLongPressItem: (item: LongPressNavItem) => void;
}

/**
 * Upright phone presentation of Outpost's unified six-App navigator.
 * Engineered so all 6 Apps fit and remain comfortably tappable (>= 48pt height)
 * down to 320–375pt screen width.
 */
export function BottomTabBar({
  activeRoute,
  isNarrowPhone,
  onSelectApp,
  onLongPressItem,
}: BottomTabBarProps) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, spacing, radii, fontFamilies } = theme;

  return (
    <View
      testID="shell-bottom-tab-bar"
      accessibilityRole="tablist"
      style={[
        styles.bar,
        {
          backgroundColor: colors.bgRail,
          borderTopColor: colors.borderHairline,
          paddingBottom: Math.max(insets.bottom, spacing.xs),
          paddingHorizontal: isNarrowPhone ? 2 : spacing.xs,
        },
      ]}
    >
      {OUTPOST_APPS.map((app) => {
        const selected = activeRoute === app.id;
        const Icon = app.icon;
        const tint = selected ? colors.accentText : colors.textSecondary;

        return (
          <Pressable
            key={app.id}
            testID={`nav-tab-${app.id}`}
            onPress={() => onSelectApp(app.id)}
            onLongPress={() => onLongPressItem({ label: app.label, icon: app.icon })}
            accessibilityRole="tab"
            accessibilityLabel={app.label}
            accessibilityHint={`Opens ${app.label}. Long press to preview label.`}
            accessibilityState={{ selected }}
            style={({ pressed }) => [
              styles.tabItem,
              {
                borderRadius: radii.sm,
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
                style={[styles.activeTopIndicator, { backgroundColor: colors.accentText }]}
              />
            ) : null}
            <Icon
              size={isNarrowPhone ? 19 : 20}
              color={tint}
              strokeWidth={selected ? 2.15 : 1.75}
            />
            <Text
              numberOfLines={1}
              ellipsizeMode="tail"
              adjustsFontSizeToFit
              minimumFontScale={0.82}
              maxFontSizeMultiplier={1.15}
              style={[
                styles.label,
                {
                  color: tint,
                  fontFamily: selected
                    ? fontFamilies.sans.semibold
                    : fontFamilies.sans.medium,
                  fontSize: isNarrowPhone ? 9.5 : 10.5,
                  lineHeight: isNarrowPhone ? 12 : 13,
                },
              ]}
            >
              {app.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'stretch',
    borderTopWidth: 1,
    paddingTop: 4,
    gap: 2,
  },
  tabItem: {
    flex: 1,
    minWidth: 0,
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 1,
    paddingVertical: 4,
    gap: 3,
    position: 'relative',
  },
  activeTopIndicator: {
    position: 'absolute',
    top: 0,
    left: '26%',
    right: '26%',
    height: 2,
    borderRadius: 1,
  },
  label: {
    letterSpacing: -0.2,
    textAlign: 'center',
  },
});
