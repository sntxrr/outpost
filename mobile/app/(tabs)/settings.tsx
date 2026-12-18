import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { SurfaceRow, SurfaceSection, WorkSurface } from '../../src/surfaces';
import {
  MODE_PREFERENCE_OPTIONS,
  paletteIds,
  paletteNames,
  SURFACE_STYLE_OPTIONS,
  useTheme,
} from '../../src/theme';

/**
 * Starter Settings -> Appearance shell driving live mode, Surface style, and
 * all 14 palettes (replaced with full User Settings -> Appearance screen in #1031).
 */
export default function SettingsTabScreen() {
  const {
    theme,
    paletteId,
    mode,
    surface,
    effectiveSurface,
    isPhone,
    setPaletteId,
    setMode,
    setSurface,
  } = useTheme();
  const { colors, spacing, radii, typography } = theme;

  return (
    <WorkSurface testID="settings-screen">
      <ScrollView
        contentContainerStyle={{ paddingBottom: spacing.xxl }}
        showsVerticalScrollIndicator={false}
      >
        <SurfaceSection title="Appearance mode">
          <View
            style={[
              styles.segmentedRow,
              {
                paddingHorizontal: theme.surfaceMetrics.contentPaddingHorizontal,
                gap: spacing.sm,
              },
            ]}
          >
            {MODE_PREFERENCE_OPTIONS.map((option) => {
              const selected = mode === option.id;
              return (
                <Pressable
                  key={option.id}
                  onPress={() => setMode(option.id)}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                  style={[
                    styles.chip,
                    {
                      borderRadius: radii.md,
                      borderColor: selected ? colors.selectionBorder : colors.borderHairline,
                      backgroundColor: selected ? colors.selectionBg : colors.bgElevated,
                    },
                  ]}
                >
                  <Text
                    style={[
                      typography.bodyMedium,
                      { color: selected ? colors.accentText : colors.textPrimary },
                    ]}
                  >
                    {option.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </SurfaceSection>

        <SurfaceSection
          title="Tablet Surface style"
          description={
            isPhone
              ? `Saved as ${surface}. Phones always use the single phone look (${effectiveSurface}).`
              : `Active Surface style: ${effectiveSurface}`
          }
        >
          {SURFACE_STYLE_OPTIONS.map((option, idx) => (
            <SurfaceRow
              key={option.id}
              selected={surface === option.id}
              isLast={idx === SURFACE_STYLE_OPTIONS.length - 1}
              onPress={() => setSurface(option.id)}
              accessibilityRole="radio"
              accessibilityLabel={option.label}
            >
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                {option.label}
              </Text>
              <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                {option.description}
              </Text>
            </SurfaceRow>
          ))}
        </SurfaceSection>

        <SurfaceSection title="Palette (14)">
          <View
            style={[
              styles.paletteGrid,
              {
                paddingHorizontal: theme.surfaceMetrics.contentPaddingHorizontal,
                gap: spacing.sm,
              },
            ]}
          >
            {paletteIds.map((id) => {
              const selected = paletteId === id;
              return (
                <Pressable
                  key={id}
                  onPress={() => setPaletteId(id)}
                  accessibilityRole="radio"
                  accessibilityState={{ selected }}
                  style={[
                    styles.palettePill,
                    {
                      borderRadius: radii.md,
                      borderColor: selected ? colors.selectionBorder : colors.borderHairline,
                      backgroundColor: selected ? colors.selectionBg : colors.bgElevated,
                    },
                  ]}
                >
                  <Text
                    style={[
                      typography.caption,
                      { color: selected ? colors.accentText : colors.textPrimary },
                    ]}
                  >
                    {paletteNames[id]}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </SurfaceSection>
      </ScrollView>
    </WorkSurface>
  );
}

const styles = StyleSheet.create({
  segmentedRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  chip: {
    minHeight: 40,
    paddingHorizontal: 14,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  paletteGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  palettePill: {
    minHeight: 38,
    paddingHorizontal: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
