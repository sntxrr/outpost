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
import type { LongPressNavItem } from './NavLabelOverlay';
import { useNavScrub } from './useNavScrub';

export interface SidewaysIconStripProps {
  readonly activeRoute: ShellRouteId;
  readonly isCompactLandscape: boolean;
  readonly badges?: ShellBadgeSnapshot;
  readonly onSelectApp: (appId: AppId) => void;
  readonly onScrubPreview: (
    item: LongPressNavItem | null,
    options?: { readonly scrubbing: boolean },
  ) => void;
}

/**
 * Sideways phone presentation of Outpost's unified six-App navigator (ADR-0035):
 * - Slim icon-only strip anchored to the left edge (no bottom tab bar).
 * - Cleared past the left camera cut-out using `useSafeAreaInsets().left`.
 * - Supports vertical scrub-to-switch across all six Apps.
 */
export function SidewaysIconStrip({
  activeRoute,
  isCompactLandscape,
  badges = EMPTY_SHELL_BADGES,
  onSelectApp,
  onScrubPreview,
}: SidewaysIconStripProps) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, chromeMetrics, radii, fontFamilies } = theme;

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
    allowImmediateSlide: true,
    onSelectApp,
    onScrubPreview,
  });

  const stripPaddingLeft = insets.left + 3;
  const totalWidth = chromeMetrics.sidewaysStripWidth + insets.left;
  const verticalPad = isCompactLandscape ? 4 : 8;
  const verticalInsets = insets.top + insets.bottom;
  const itemGap = isCompactLandscape ? (verticalInsets > 36 ? 0 : 2) : 5;
  const itemMinHeight = 44;
  const itemMaxHeight = isCompactLandscape ? 46 : 52;

  return (
    <View
      ref={setContainerNode}
      testID="shell-sideways-strip"
      accessibilityRole="tablist"
      onLayout={handleContainerLayout}
      {...panHandlers}
      style={[
        styles.strip,
        {
          width: totalWidth,
          paddingLeft: stripPaddingLeft,
          paddingRight: 3,
          paddingTop: Math.max(insets.top, verticalPad),
          paddingBottom: Math.max(insets.bottom, verticalPad),
          gap: itemGap,
          backgroundColor: colors.bgRail,
          borderRightColor: colors.borderHairline,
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
        const badge = badgeTarget
          ? formatShellBadge(badgeCount, badges.mode)
          : { kind: 'none' as const };
        const accessibilityLabel = badgeTarget
          ? formatShellBadgeAccessibilityLabel(app.label, badgeTarget, badgeCount, badges.mode)
          : app.label;
        const badgeRingColor = hovered
          ? colors.accentSoft
          : selected
            ? colors.selectionBg
            : colors.bgRail;

        return (
          <Pressable
            key={app.id}
            testID={`nav-strip-${app.id}`}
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
              styles.iconButton,
              {
                minHeight: itemMinHeight,
                maxHeight: itemMaxHeight,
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
              <Icon
                size={isCompactLandscape ? 20 : 21}
                color={tint}
                strokeWidth={highlighted ? 2.15 : 1.75}
              />
              {badge.kind === 'dot' ? (
                <View
                  pointerEvents="none"
                  testID={`nav-strip-${app.id}-badge-dot`}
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
                  testID={`nav-strip-${app.id}-badge-count`}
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
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  strip: {
    flexDirection: 'column',
    justifyContent: 'center',
    alignItems: 'stretch',
    borderRightWidth: 1,
  },
  iconButton: {
    flex: 1,
    minWidth: 44,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  activeEdge: {
    position: 'absolute',
    left: 0,
    top: 8,
    bottom: 8,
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
    right: -11,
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
});
