import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useTheme } from '../theme';
import { OUTPOST_APPS, type AppId, type ShellRouteId } from './apps';
import {
  EMPTY_SHELL_BADGES,
  formatShellBadge,
  formatShellBadgeAccessibilityLabel,
  type ShellBadgeSnapshot,
} from './badge-counts';
import {
  PHONE_BOTTOM_BAR_PADDING_TOP,
  PHONE_BOTTOM_BAR_SLOT_MIN_HEIGHT,
  computePhoneBottomBarPaddingBottom,
} from './bottom-bar-metrics';
import type { LongPressNavItem } from './NavLabelOverlay';
import { useNavScrub } from './useNavScrub';

export interface BottomTabBarProps {
  readonly activeRoute: ShellRouteId;
  readonly isNarrowPhone: boolean;
  readonly badges?: ShellBadgeSnapshot;
  readonly onSelectApp: (appId: AppId) => void;
  readonly onScrubPreview: (
    item: LongPressNavItem | null,
    options?: { readonly scrubbing: boolean },
  ) => void;
  readonly onLayoutHeight?: (height: number) => void;
}

/**
 * Upright phone presentation of Outpost's unified six-App navigator.
 * Engineered so all 6 Apps fit and remain comfortably tappable (>= 48pt height)
 * down to 320–375pt screen width, with scrub-to-switch across tabs.
 */
export function BottomTabBar({
  activeRoute,
  isNarrowPhone,
  badges = EMPTY_SHELL_BADGES,
  onSelectApp,
  onScrubPreview,
  onLayoutHeight,
}: BottomTabBarProps) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, spacing, radii, fontFamilies } = theme;

  const {
    setContainerNode,
    hoveredAppId,
    panHandlers,
    handleContainerLayout,
    handleItemPressIn,
    handleItemLongPress,
    handleItemPressOut,
  } = useNavScrub({
    apps: OUTPOST_APPS,
    axis: 'horizontal',
    allowImmediateSlide: true,
    onSelectApp,
    onScrubPreview,
  });

  return (
    <View
      ref={setContainerNode}
      testID="shell-bottom-tab-bar"
      accessibilityRole="tablist"
      onLayout={(event) => {
        handleContainerLayout(event);
        onLayoutHeight?.(event.nativeEvent.layout.height);
      }}
      {...panHandlers}
      style={[
        styles.bar,
        {
          backgroundColor: colors.bgRail,
          borderTopColor: colors.borderHairline,
          paddingBottom: computePhoneBottomBarPaddingBottom(insets.bottom),
          paddingHorizontal: isNarrowPhone ? 2 : spacing.xs,
        },
      ]}
    >
      {OUTPOST_APPS.map((app) => {
        const selected = activeRoute === app.id;
        const hovered = hoveredAppId === app.id;
        const highlighted = hovered || (hoveredAppId === null && selected);
        const Icon = app.icon;
        const tint = highlighted ? colors.accentText : colors.textSecondary;
        const badgeCount =
          app.id === 'email'
            ? badges.mailUnread
            : app.id === 'tasks'
              ? badges.tasksDue
              : 0;
        const badgeTarget =
          app.id === 'email' ? 'mail' : app.id === 'tasks' ? 'tasks' : null;
        const badge = badgeTarget ? formatShellBadge(badgeCount, badges.mode) : { kind: 'none' as const };
        const accessibilityLabel = badgeTarget
          ? formatShellBadgeAccessibilityLabel(app.label, badgeTarget, badgeCount, badges.mode)
          : app.label;
        const badgeRingColor = colors.bgRail;

        return (
          <Pressable
            key={app.id}
            testID={`nav-tab-${app.id}`}
            delayLongPress={240}
            onPressIn={handleItemPressIn}
            onPress={() => onSelectApp(app.id)}
            onLongPress={() => handleItemLongPress(app)}
            onPressOut={handleItemPressOut}
            accessibilityRole="tab"
            accessibilityLabel={accessibilityLabel}
            accessibilityHint={`Opens ${app.label}. Hold and scrub left or right to switch Apps.`}
            accessibilityState={{ selected }}
            style={({ pressed }) => [
              styles.tabItem,
              {
                borderRadius: radii.sm,
                backgroundColor: hovered
                  ? colors.accentSoft
                  : selected
                    ? colors.selectionBg
                    : pressed
                      ? colors.bgHover
                      : 'transparent',
              },
            ]}
          >
            {highlighted ? (
              <View
                pointerEvents="none"
                style={[styles.activeTopIndicator, { backgroundColor: colors.accentText }]}
              />
            ) : null}
            <View style={styles.iconWrap}>
              <Icon
                size={isNarrowPhone ? 19 : 20}
                color={tint}
                strokeWidth={highlighted ? 2.15 : 1.75}
              />
              {badge.kind === 'dot' ? (
                <View
                  pointerEvents="none"
                  testID={`nav-tab-${app.id}-badge-dot`}
                  style={[
                    styles.badgeDot,
                    {
                      backgroundColor: colors.accent,
                      borderColor: badgeRingColor,
                    },
                  ]}
                />
              ) : badge.kind === 'count' ? (
                <View
                  pointerEvents="none"
                  testID={`nav-tab-${app.id}-badge-count`}
                  style={[
                    styles.badgeCount,
                    {
                      backgroundColor: colors.accent,
                      borderColor: badgeRingColor,
                    },
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    maxFontSizeMultiplier={1.1}
                    style={[
                      styles.badgeCountText,
                      {
                        color: colors.accentFg,
                        fontFamily: fontFamilies.sans.bold,
                      },
                    ]}
                  >
                    {badge.label}
                  </Text>
                </View>
              ) : null}
            </View>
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
                  fontFamily: highlighted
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
    paddingTop: PHONE_BOTTOM_BAR_PADDING_TOP,
    gap: 2,
  },
  tabItem: {
    flex: 1,
    minWidth: 0,
    minHeight: PHONE_BOTTOM_BAR_SLOT_MIN_HEIGHT,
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
  iconWrap: {
    position: 'relative',
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeDot: {
    position: 'absolute',
    top: -2,
    right: -5,
    width: 8,
    height: 8,
    borderRadius: 4,
    borderWidth: 1.5,
  },
  badgeCount: {
    position: 'absolute',
    top: -6,
    right: -13,
    minWidth: 16,
    height: 16,
    paddingHorizontal: 3.5,
    borderRadius: 8,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeCountText: {
    fontSize: 9.5,
    lineHeight: 11,
    fontVariant: ['tabular-nums'],
    includeFontPadding: false,
  },
  label: {
    letterSpacing: -0.2,
    textAlign: 'center',
  },
});
