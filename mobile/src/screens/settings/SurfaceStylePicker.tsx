import * as Haptics from 'expo-haptics';
import { Check, Info } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { useResponsiveLayout } from '@/layout';
import {
  SURFACE_STYLE_OPTIONS,
  useTheme,
  type SurfaceStyle,
} from '@/theme';

export interface SurfaceStylePickerProps {
  readonly testID?: string;
}

/**
 * Tablet Surface style selector (`inset`, `hybrid`, `flat`) with miniature
 * wireframe previews matching each style's geometry, plus a calm notice on
 * phones explaining that phones always keep the single edge-to-edge phone look.
 */
export function SurfaceStylePicker({
  testID = 'appearance-surface-picker',
}: SurfaceStylePickerProps) {
  const layout = useResponsiveLayout();
  const { theme, surface, isPhone, setSurface } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;

  const horizontalPadding = surfaceMetrics.itemUsesCard
    ? spacing.md
    : surfaceMetrics.contentPaddingHorizontal;
  const useHorizontalCards = layout.windowWidth >= 560;

  const handleSelect = (nextSurface: SurfaceStyle) => {
    void Haptics.selectionAsync().catch(() => undefined);
    setSurface(nextSurface);
  };

  return (
    <View
      testID={testID}
      style={[
        styles.wrap,
        {
          paddingHorizontal: horizontalPadding,
          gap: spacing.sm,
        },
      ]}
    >
      {isPhone ? (
        <View
          testID="appearance-phone-surface-notice"
          style={[
            styles.phoneNotice,
            {
              borderRadius: radii.md,
              borderColor: colors.borderHairline,
              backgroundColor: colors.bgSubtle,
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.sm + 2,
              gap: spacing.sm,
            },
          ]}
        >
          <Info size={16} color={colors.accentText} strokeWidth={2} />
          <Text
            style={[
              typography.secondary,
              styles.phoneNoticeText,
              { color: colors.textSecondary },
            ]}
          >
            Phones always use the single edge-to-edge phone look with hairline dividers so every pixel goes to your content. Choosing a Surface style below saves your preference for tablets and desktop.
          </Text>
        </View>
      ) : null}

      <View
        accessibilityRole="radiogroup"
        accessibilityLabel="Tablet Surface style"
        style={[
          useHorizontalCards ? styles.cardRow : styles.cardColumn,
          { gap: spacing.sm },
        ]}
      >
        {SURFACE_STYLE_OPTIONS.map((option) => {
          const selected = surface === option.id;
          return (
            <Pressable
              key={option.id}
              testID={`appearance-surface-${option.id}`}
              onPress={() => handleSelect(option.id)}
              accessibilityRole="radio"
              accessibilityLabel={`${option.label}. ${option.description}`}
              accessibilityState={{ selected }}
              style={({ pressed }) => [
                styles.optionCard,
                useHorizontalCards && styles.optionCardWide,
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
                  padding: spacing.sm + 2,
                  gap: spacing.sm,
                },
              ]}
            >
              <SurfaceWireframe styleKind={option.id} />

              <View style={styles.optionCopy}>
                <View style={styles.optionHeader}>
                  <Text
                    numberOfLines={1}
                    style={[
                      typography.bodySemibold,
                      styles.optionTitle,
                      {
                        color: selected
                          ? colors.accentText
                          : colors.textPrimary,
                      },
                    ]}
                  >
                    {option.label}
                  </Text>
                  {selected ? (
                    <View
                      testID={`appearance-surface-selected-${option.id}`}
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

                <Text
                  style={[
                    typography.secondary,
                    { color: colors.textSecondary },
                  ]}
                >
                  {option.description}
                </Text>
              </View>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

interface SurfaceWireframeProps {
  readonly styleKind: SurfaceStyle;
}

function SurfaceWireframe({ styleKind }: SurfaceWireframeProps) {
  const { theme } = useTheme();
  const { colors, radii } = theme;

  const isFlat = styleKind === 'flat';
  const isInset = styleKind === 'inset';

  return (
    <View
      testID={`surface-wireframe-${styleKind}`}
      style={[
        styles.wireframe,
        {
          borderRadius: radii.sm,
          borderColor: colors.borderHairline,
          backgroundColor: colors.bgChrome,
          padding: isFlat ? 0 : 5,
          gap: isFlat ? 0 : 5,
        },
      ]}
    >
      <View
        style={[
          styles.wireRail,
          {
            backgroundColor: colors.bgRail,
            borderRadius: isFlat ? 0 : 4,
            borderRightWidth: isFlat ? 1 : 0,
            borderRightColor: colors.borderHairline,
          },
        ]}
      >
        <View
          style={[styles.wireRailActive, { backgroundColor: colors.accent }]}
        />
        <View
          style={[styles.wireRailDot, { backgroundColor: colors.textMuted }]}
        />
      </View>

      {isInset ? (
        <View style={styles.wireInsetSplit}>
          <View
            style={[
              styles.wireSheet,
              styles.wireInsetList,
              {
                backgroundColor: colors.bgCanvas,
                borderColor: colors.borderHairline,
                borderRadius: 5,
              },
            ]}
          >
            <View
              style={[
                styles.wireCardItem,
                {
                  backgroundColor: colors.bgElevated,
                  borderColor: colors.borderHairline,
                },
              ]}
            />
            <View
              style={[
                styles.wireCardItem,
                {
                  backgroundColor: colors.bgElevated,
                  borderColor: colors.borderHairline,
                },
              ]}
            />
          </View>
          <View
            style={[
              styles.wireSheet,
              styles.wireInsetDetail,
              {
                backgroundColor: colors.bgCanvas,
                borderColor: colors.borderHairline,
                borderRadius: 5,
              },
            ]}
          >
            <View
              style={[
                styles.wireLineStrong,
                { backgroundColor: colors.textPrimary },
              ]}
            />
            <View
              style={[
                styles.wireLineMuted,
                { backgroundColor: colors.textMuted },
              ]}
            />
          </View>
        </View>
      ) : (
        <View
          style={[
            styles.wireSheet,
            styles.wireSingleSheet,
            {
              backgroundColor: colors.bgCanvas,
              borderColor: colors.borderHairline,
              borderWidth: isFlat ? 0 : 1,
              borderRadius: isFlat ? 0 : 5,
            },
          ]}
        >
          <View
            style={[
              styles.wireFlatList,
              {
                backgroundColor: isFlat ? colors.bgSidebar : colors.bgCanvas,
                borderRightColor: colors.borderHairline,
              },
            ]}
          >
            <View
              style={[
                styles.wireFlatRow,
                { borderBottomColor: colors.borderHairline },
              ]}
            />
            <View
              style={[
                styles.wireFlatRow,
                { borderBottomColor: colors.borderHairline },
              ]}
            />
          </View>
          <View style={styles.wireFlatDetail}>
            <View
              style={[
                styles.wireLineStrong,
                { backgroundColor: colors.textPrimary },
              ]}
            />
            <View
              style={[
                styles.wireLineMuted,
                { backgroundColor: colors.textMuted },
              ]}
            />
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flexDirection: 'column',
  },
  phoneNotice: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    borderWidth: 1,
  },
  phoneNoticeText: {
    flex: 1,
    minWidth: 0,
  },
  cardRow: {
    flexDirection: 'row',
    alignItems: 'stretch',
  },
  cardColumn: {
    flexDirection: 'column',
  },
  optionCard: {
    flexDirection: 'column',
  },
  optionCardWide: {
    flex: 1,
    minWidth: 0,
  },
  optionCopy: {
    gap: 3,
  },
  optionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
  },
  optionTitle: {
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
  wireframe: {
    height: 60,
    borderWidth: 1,
    flexDirection: 'row',
    overflow: 'hidden',
  },
  wireRail: {
    width: 18,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingVertical: 6,
  },
  wireRailActive: {
    width: 8,
    height: 8,
    borderRadius: 2,
  },
  wireRailDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    opacity: 0.6,
  },
  wireInsetSplit: {
    flex: 1,
    flexDirection: 'row',
    gap: 5,
  },
  wireSheet: {
    borderWidth: 1,
    overflow: 'hidden',
  },
  wireInsetList: {
    width: '44%',
    padding: 4,
    gap: 4,
    justifyContent: 'center',
  },
  wireInsetDetail: {
    flex: 1,
    padding: 6,
    gap: 5,
    justifyContent: 'center',
  },
  wireCardItem: {
    height: 15,
    borderRadius: 3,
    borderWidth: 1,
  },
  wireSingleSheet: {
    flex: 1,
    flexDirection: 'row',
  },
  wireFlatList: {
    width: '42%',
    borderRightWidth: 1,
  },
  wireFlatRow: {
    height: 18,
    borderBottomWidth: 1,
  },
  wireFlatDetail: {
    flex: 1,
    padding: 6,
    gap: 5,
    justifyContent: 'center',
  },
  wireLineStrong: {
    height: 4,
    width: '72%',
    borderRadius: 2,
    opacity: 0.85,
  },
  wireLineMuted: {
    height: 3,
    width: '52%',
    borderRadius: 2,
    opacity: 0.5,
  },
});
