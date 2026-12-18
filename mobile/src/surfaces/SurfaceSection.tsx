import React from 'react';
import { StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';

import { useTheme } from '../theme';

export interface SurfaceSectionProps {
  readonly title?: string;
  readonly description?: string;
  readonly trailing?: React.ReactNode;
  readonly children: React.ReactNode;
  /** When true, wraps children in a single rounded card on `inset` (useful for settings groups). */
  readonly grouped?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

/**
 * Titled section container that pairs cleanly with SurfaceCard / SurfaceRow
 * across all three tablet Surface styles and the single phone look.
 */
export function SurfaceSection({
  title,
  description,
  trailing,
  children,
  grouped = false,
  style,
  testID,
}: SurfaceSectionProps) {
  const { theme } = useTheme();
  const { colors, spacing, typography, surfaceMetrics } = theme;
  const horizontalInset = surfaceMetrics.itemUsesCard
    ? spacing.md
    : surfaceMetrics.contentPaddingHorizontal;

  return (
    <View testID={testID} style={[styles.section, style]}>
      {title || trailing ? (
        <View
          style={[
            styles.headerRow,
            {
              paddingHorizontal: horizontalInset,
              marginBottom: spacing.xs,
            },
          ]}
        >
          <View style={styles.headerTextWrap}>
            {title ? (
              <Text
                accessibilityRole="header"
                style={[
                  typography.caption,
                  styles.sectionTitle,
                  { color: colors.textMuted },
                ]}
              >
                {title.toUpperCase()}
              </Text>
            ) : null}
            {description ? (
              <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                {description}
              </Text>
            ) : null}
          </View>
          {trailing}
        </View>
      ) : null}

      {grouped && surfaceMetrics.itemUsesCard ? (
        <View
          style={[
            styles.groupedCard,
            {
              marginHorizontal: spacing.md,
              borderRadius: surfaceMetrics.itemRadius,
              borderColor: colors.borderHairline,
              backgroundColor: colors.bgElevated,
            },
          ]}
        >
          {children}
        </View>
      ) : (
        <View
          style={
            grouped && surfaceMetrics.usesHairlineDividers
              ? {
                  borderTopWidth: 1,
                  borderBottomWidth: 1,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgCanvas,
                }
              : undefined
          }
        >
          {children}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  section: {
    marginTop: 16,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  headerTextWrap: {
    flex: 1,
    gap: 2,
  },
  sectionTitle: {
    letterSpacing: 0.6,
  },
  groupedCard: {
    borderWidth: 1,
    overflow: 'hidden',
  },
});
