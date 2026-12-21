import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useTheme } from '../theme';
import { OUTPOST_APPS, type AppId, type ShellRouteId } from './apps';
import {
  EMPTY_SHELL_BADGES,
  formatShellBadge,
  formatShellBadgeAccessibilityLabel,
  type ShellBadgeSnapshot,
} from './badge-counts';
import type { LongPressNavItem } from './NavLabelOverlay';
import { OutpostMark } from './OutpostMark';
import { useNavScrub } from './useNavScrub';

export interface NavigationRailProps {
  readonly activeRoute: ShellRouteId;
  readonly badges?: ShellBadgeSnapshot;
  readonly onSelectApp: (appId: AppId) => void;
  readonly onScrubPreview: (
    item: LongPressNavItem | null,
    options?: { readonly scrubbing: boolean },
  ) => void;
}

/**
 * Tablet presentation of Outpost's unified six-App navigator (from 600pt width).
 * Anchors Outpost's fire-lookout tower mark at top and the 6 Apps in the primary column
 * (with hold-and-scrub switching), matching the Web shell rail. Workbench lives in
 * `ShellHeader` (from 768pt) and Settings lives in `ShellUserMenu`.
 */
export function NavigationRail({
  activeRoute,
  badges = EMPTY_SHELL_BADGES,
  onSelectApp,
  onScrubPreview,
}: NavigationRailProps) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, chromeMetrics, radii, spacing, fontFamilies } = theme;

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
    axis: 'vertical',
    allowImmediateSlide: false,
    onSelectApp,
    onScrubPreview,
  });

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
        <OutpostMark size={30} testID="rail-outpost-mark" />
      </View>

      <ScrollView
        accessibilityRole="tablist"
        contentContainerStyle={styles.appList}
        showsVerticalScrollIndicator={false}
      >
        <View
          ref={setContainerNode}
          onLayout={handleContainerLayout}
          style={styles.appList}
          {...panHandlers}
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
            const badge = badgeTarget
              ? formatShellBadge(badgeCount, badges.mode)
              : { kind: 'none' as const };
            const accessibilityLabel = badgeTarget
              ? formatShellBadgeAccessibilityLabel(app.label, badgeTarget, badgeCount, badges.mode)
              : app.label;
            const badgeRingColor = colors.bgRail;

            return (
              <Pressable
                key={app.id}
                testID={`nav-rail-${app.id}`}
                delayLongPress={240}
                onPressIn={handleItemPressIn}
                onPress={() => onSelectApp(app.id)}
                onLongPress={() => handleItemLongPress(app)}
                onPressOut={handleItemPressOut}
                accessibilityRole="tab"
                accessibilityLabel={accessibilityLabel}
                accessibilityHint={`Opens ${app.label}. Hold and scrub up or down to switch Apps.`}
                accessibilityState={{ selected }}
                style={({ pressed }) => [
                  styles.railItem,
                  {
                    borderRadius: radii.md,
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
                    style={[styles.activeEdge, { backgroundColor: colors.accentText }]}
                  />
                ) : null}
                <View style={styles.iconWrap}>
                  <Icon size={20} color={tint} strokeWidth={highlighted ? 2.15 : 1.75} />
                  {badge.kind === 'dot' ? (
                    <View
                      pointerEvents="none"
                      testID={`nav-rail-${app.id}-badge-dot`}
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
                      testID={`nav-rail-${app.id}-badge-count`}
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
                  minimumFontScale={0.85}
                  style={[
                    styles.label,
                    {
                      color: tint,
                      fontFamily: highlighted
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
        </View>
      </ScrollView>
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
    fontSize: 10.5,
    lineHeight: 13,
    letterSpacing: -0.15,
    textAlign: 'center',
  },
});
