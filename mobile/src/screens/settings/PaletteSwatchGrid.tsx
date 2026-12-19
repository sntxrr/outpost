import * as Haptics from 'expo-haptics';
import { Check } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { useResponsiveLayout } from '@/layout';
import {
  paletteIds,
  paletteNames,
  palettes,
  useTheme,
  type PaletteId,
} from '@/theme';

export interface PaletteSwatchGridProps {
  readonly testID?: string;
  readonly onSelectPalette?: (paletteId: PaletteId) => void;
}

/**
 * 14-palette visual swatch picker rendered using each palette's real light or
 * dark design tokens (`bgChrome`, `bgRail`, `bgCanvas`, `accent`, `textPrimary`,
 * `borderHairline`), mirroring web's `Settings -> Appearance` swatches.
 */
export function PaletteSwatchGrid({
  testID = 'appearance-palette-grid',
  onSelectPalette,
}: PaletteSwatchGridProps) {
  const layout = useResponsiveLayout();
  const { theme, paletteId, colorScheme, setPaletteId } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;

  // Pick a balanced column count across 320pt phones, sideways phones, and tablets.
  const columnCount =
    layout.paneCount === 2
      ? layout.windowWidth >= 1080
        ? 4
        : 3
      : layout.windowWidth >= 600
        ? 4
        : layout.windowWidth >= 480
          ? 3
          : 2;

  const gap = spacing.sm;
  const horizontalPadding = surfaceMetrics.itemUsesCard
    ? spacing.md
    : surfaceMetrics.contentPaddingHorizontal;

  // Chunk into rows so flex widths remain exact on every viewport width without wrapping drift.
  const rows: PaletteId[][] = [];
  for (let i = 0; i < paletteIds.length; i += columnCount) {
    rows.push(paletteIds.slice(i, i + columnCount));
  }

  const handleSelect = (id: PaletteId) => {
    void Haptics.selectionAsync().catch(() => undefined);
    if (onSelectPalette) {
      onSelectPalette(id);
    } else {
      setPaletteId(id);
    }
  };

  return (
    <View
      testID={testID}
      accessibilityRole="radiogroup"
      accessibilityLabel="Color palette"
      style={[
        styles.grid,
        {
          paddingHorizontal: horizontalPadding,
          gap,
        },
      ]}
    >
      {rows.map((row, rowIndex) => (
        <View key={`palette-row-${rowIndex}`} style={[styles.row, { gap }]}>
          {row.map((id) => {
            const selected = paletteId === id;
            const previewTokens = palettes[id][colorScheme].colors;
            const label = paletteNames[id];

            return (
              <Pressable
                key={id}
                testID={`appearance-palette-${id}`}
                onPress={() => handleSelect(id)}
                accessibilityRole="radio"
                accessibilityLabel={`${label} palette`}
                accessibilityState={{ selected }}
                style={({ pressed }) => [
                  styles.swatchCard,
                  {
                    borderRadius: radii.md,
                    borderWidth: selected ? 1.5 : 1,
                    borderColor: selected
                      ? colors.accent
                      : pressed
                        ? colors.borderStrong
                        : colors.borderHairline,
                    backgroundColor: selected
                      ? colors.selectionBg
                      : colors.bgElevated,
                    padding: spacing.sm,
                    gap: spacing.xs + 2,
                  },
                ]}
              >
                <View
                  testID={`palette-preview-${id}`}
                  style={[
                    styles.previewFrame,
                    {
                      borderRadius: radii.sm,
                      borderColor: previewTokens.borderHairline,
                      backgroundColor: previewTokens.bgChrome,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.previewRail,
                      {
                        backgroundColor: previewTokens.bgRail,
                        borderRightColor: previewTokens.borderHairline,
                      },
                    ]}
                  >
                    <View
                      style={[
                        styles.railDot,
                        { backgroundColor: previewTokens.accent },
                      ]}
                    />
                    <View
                      style={[
                        styles.railDot,
                        { backgroundColor: previewTokens.textMuted },
                      ]}
                    />
                    <View
                      style={[
                        styles.railDot,
                        { backgroundColor: previewTokens.textMuted },
                      ]}
                    />
                  </View>

                  <View
                    style={[
                      styles.previewCanvas,
                      { backgroundColor: previewTokens.bgCanvas },
                    ]}
                  >
                    <View style={styles.previewLines}>
                      <View
                        style={[
                          styles.previewTextPrimary,
                          { backgroundColor: previewTokens.textPrimary },
                        ]}
                      />
                      <View
                        style={[
                          styles.previewTextMuted,
                          { backgroundColor: previewTokens.textMuted },
                        ]}
                      />
                    </View>
                    <View
                      style={[
                        styles.previewAccentPill,
                        { backgroundColor: previewTokens.accent },
                      ]}
                    />
                  </View>
                </View>

                <View style={styles.labelRow}>
                  <Text
                    numberOfLines={1}
                    style={[
                      typography.caption,
                      styles.labelText,
                      {
                        color: selected
                          ? colors.accentText
                          : colors.textPrimary,
                      },
                    ]}
                  >
                    {label}
                  </Text>
                  {selected ? (
                    <View
                      testID={`appearance-palette-selected-${id}`}
                      style={[
                        styles.checkBadge,
                        { backgroundColor: colors.accent },
                      ]}
                    >
                      <Check
                        size={11}
                        color={colors.accentFg}
                        strokeWidth={2.75}
                      />
                    </View>
                  ) : null}
                </View>
              </Pressable>
            );
          })}
          {row.length < columnCount
            ? Array.from({ length: columnCount - row.length }).map(
                (_, fillerIdx) => (
                  <View
                    key={`filler-${rowIndex}-${fillerIdx}`}
                    style={styles.filler}
                  />
                ),
              )
            : null}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  grid: {
    flexDirection: 'column',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'stretch',
  },
  swatchCard: {
    flex: 1,
    minWidth: 0,
  },
  filler: {
    flex: 1,
    minWidth: 0,
  },
  previewFrame: {
    height: 46,
    borderWidth: 1,
    flexDirection: 'row',
    overflow: 'hidden',
  },
  previewRail: {
    width: '28%',
    borderRightWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    paddingVertical: 5,
  },
  railDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  previewCanvas: {
    flex: 1,
    padding: 6,
    justifyContent: 'space-between',
  },
  previewLines: {
    gap: 4,
  },
  previewTextPrimary: {
    height: 4,
    width: '72%',
    borderRadius: 2,
    opacity: 0.85,
  },
  previewTextMuted: {
    height: 3,
    width: '48%',
    borderRadius: 2,
    opacity: 0.55,
  },
  previewAccentPill: {
    height: 7,
    width: '54%',
    borderRadius: 999,
  },
  labelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 4,
  },
  labelText: {
    flex: 1,
    minWidth: 0,
  },
  checkBadge: {
    width: 18,
    height: 18,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
