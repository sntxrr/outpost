import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { SurfaceCard } from '@/surfaces';
import { SURFACE_STYLE_OPTIONS, useTheme } from '@/theme';

function surfaceLabel(id: string): string {
  if (id === 'phone') {
    return 'Single Phone Look';
  }
  return SURFACE_STYLE_OPTIONS.find((opt) => opt.id === id)?.label ?? id;
}

/**
 * Live summary card showing the currently active Mode, Palette, and Surface
 * tokens so every change on Settings -> Appearance gives immediate confirmation.
 */
export function AppearancePreviewCard() {
  const { theme, mode, colorScheme, surface, effectiveSurface, isPhone } =
    useTheme();
  const { colors, radii, spacing, typography } = theme;

  const modeLabel =
    mode === 'system'
      ? `System (${colorScheme === 'dark' ? 'Dark' : 'Light'})`
      : mode === 'dark'
        ? 'Dark'
        : 'Light';

  return (
    <SurfaceCard testID="appearance-live-preview" isLast>
      <View style={[styles.content, { gap: spacing.md }]}>
        <View style={styles.summaryRow}>
          <View style={styles.summaryCol}>
            <Text style={[typography.micro, { color: colors.textMuted }]}>
              PALETTE
            </Text>
            <Text
              testID="appearance-summary-palette"
              style={[typography.bodySemibold, { color: colors.textPrimary }]}
            >
              {theme.paletteName}
            </Text>
          </View>

          <View style={styles.summaryCol}>
            <Text style={[typography.micro, { color: colors.textMuted }]}>
              MODE
            </Text>
            <Text
              testID="appearance-summary-mode"
              style={[typography.bodySemibold, { color: colors.textPrimary }]}
            >
              {modeLabel}
            </Text>
          </View>

          <View style={styles.summaryCol}>
            <Text style={[typography.micro, { color: colors.textMuted }]}>
              SURFACE
            </Text>
            <Text
              testID="appearance-summary-surface"
              style={[typography.bodySemibold, { color: colors.textPrimary }]}
            >
              {isPhone
                ? `${surfaceLabel(effectiveSurface)} (Tablet: ${surfaceLabel(surface)})`
                : surfaceLabel(effectiveSurface)}
            </Text>
          </View>
        </View>

        <View
          style={[
            styles.tokenStrip,
            {
              borderRadius: radii.md,
              borderColor: colors.borderHairline,
              backgroundColor: colors.bgSubtle,
              padding: spacing.sm,
              gap: spacing.sm,
            },
          ]}
        >
          <View style={styles.tokenSwatches}>
            <TokenChip label="Chrome" color={colors.bgChrome} />
            <TokenChip label="Canvas" color={colors.bgCanvas} />
            <TokenChip label="Accent" color={colors.accent} />
            <TokenChip label="Status" color={colors.statusOk} />
          </View>

          <View
            style={[
              styles.sampleBanner,
              {
                borderRadius: radii.sm,
                backgroundColor: colors.selectionBg,
                borderColor: colors.selectionBorder,
                paddingHorizontal: spacing.sm + 2,
                paddingVertical: spacing.xs + 2,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[typography.caption, { color: colors.accentText }]}
            >
              Active theme applies live across all six Apps, the Navigation Rail, and Workbench.
            </Text>
          </View>
        </View>
      </View>
    </SurfaceCard>
  );
}

interface TokenChipProps {
  readonly label: string;
  readonly color: string;
}

function TokenChip({ label, color }: TokenChipProps) {
  const { theme } = useTheme();
  const { colors, typography } = theme;

  return (
    <View style={styles.tokenChip}>
      <View
        style={[
          styles.tokenDot,
          {
            backgroundColor: color,
            borderColor: colors.borderStrong,
          },
        ]}
      />
      <Text style={[typography.micro, { color: colors.textSecondary }]}>
        {label}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  content: {
    flexDirection: 'column',
  },
  summaryRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
  },
  summaryCol: {
    minWidth: 92,
    flex: 1,
    gap: 2,
  },
  tokenStrip: {
    borderWidth: 1,
  },
  tokenSwatches: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
  },
  tokenChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  tokenDot: {
    width: 12,
    height: 12,
    borderRadius: 6,
    borderWidth: 1,
  },
  sampleBanner: {
    borderWidth: 1,
  },
});
