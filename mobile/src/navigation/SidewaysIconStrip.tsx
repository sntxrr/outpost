import React from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useTheme } from '../theme';
import { OUTPOST_APPS, type AppId, type ShellRouteId } from './apps';
import type { LongPressNavItem } from './NavLabelOverlay';

export interface SidewaysIconStripProps {
  readonly activeRoute: ShellRouteId;
  readonly isCompactLandscape: boolean;
  readonly onSelectApp: (appId: AppId) => void;
  readonly onLongPressItem: (item: LongPressNavItem) => void;
}

/**
 * Sideways phone presentation of Outpost's unified six-App navigator (ADR-0035):
 * - Slim icon-only strip anchored to the left edge (no bottom tab bar).
 * - Cleared past the left camera cut-out using `useSafeAreaInsets().left`.
 * - Works cleanly down to 320pt height: 6 items x 44pt + gaps + padding <= 300pt.
 */
export function SidewaysIconStrip({
  activeRoute,
  isCompactLandscape,
  onSelectApp,
  onLongPressItem,
}: SidewaysIconStripProps) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, chromeMetrics, radii } = theme;

  const stripPaddingLeft = insets.left + 3;
  const totalWidth = chromeMetrics.sidewaysStripWidth + insets.left;
  const verticalPad = isCompactLandscape ? 4 : 8;
  const verticalInsets = insets.top + insets.bottom;
  const itemGap = isCompactLandscape ? (verticalInsets > 36 ? 0 : 2) : 5;
  const itemMinHeight = 44;
  const itemMaxHeight = isCompactLandscape ? 46 : 52;

  return (
    <View
      testID="shell-sideways-strip"
      accessibilityRole="tablist"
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
        const Icon = app.icon;
        const tint = selected ? colors.accentText : colors.textSecondary;

        return (
          <Pressable
            key={app.id}
            testID={`nav-strip-${app.id}`}
            onPress={() => onSelectApp(app.id)}
            onLongPress={() => onLongPressItem({ label: app.label, icon: app.icon })}
            accessibilityRole="tab"
            accessibilityLabel={app.label}
            accessibilityHint={`Opens ${app.label}. Long press to preview label.`}
            accessibilityState={{ selected }}
            style={({ pressed }) => [
              styles.iconButton,
              {
                minHeight: itemMinHeight,
                maxHeight: itemMaxHeight,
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
            <Icon
              size={isCompactLandscape ? 20 : 21}
              color={tint}
              strokeWidth={selected ? 2.15 : 1.75}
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
