import React from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useTheme } from '../theme';
import { OUTPOST_APPS, type AppId, type ShellRouteId } from './apps';
import type { LongPressNavItem } from './NavLabelOverlay';
import { useNavScrub } from './useNavScrub';

export interface SidewaysIconStripProps {
  readonly activeRoute: ShellRouteId;
  readonly isCompactLandscape: boolean;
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
  onSelectApp,
  onScrubPreview,
}: SidewaysIconStripProps) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, chromeMetrics, radii } = theme;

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
            accessibilityLabel={app.label}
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
            <Icon
              size={isCompactLandscape ? 20 : 21}
              color={tint}
              strokeWidth={highlighted ? 2.15 : 1.75}
            />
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
});
