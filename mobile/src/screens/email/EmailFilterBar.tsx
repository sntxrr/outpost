import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { useTheme } from '@/theme';

import { EMAIL_FILTER_OPTIONS, type EmailMailboxFilter } from './types';

export interface EmailFilterBarProps {
  readonly activeFilter: EmailMailboxFilter;
  readonly counts: Readonly<Record<EmailMailboxFilter, number>>;
  readonly onSelectFilter: (filter: EmailMailboxFilter) => void;
}

/**
 * Calm horizontal mailbox filter bar with live tabular counts.
 * Adapts corner radius, padding, and surface framing to the active Surface style.
 */
export function EmailFilterBar({
  activeFilter,
  counts,
  onSelectFilter,
}: EmailFilterBarProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;

  const chipRadius = effectiveSurface === 'flat' ? radii.xs : radii.pill;

  return (
    <View
      testID="email-filter-bar"
      style={[
        styles.bar,
        {
          borderBottomColor: colors.borderHairline,
          backgroundColor:
            effectiveSurface === 'flat' ? colors.bgSidebar : colors.bgCanvas,
        },
      ]}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={[
          styles.scrollContent,
          {
            paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
            gap: spacing.xs + 2,
          },
        ]}
      >
        {EMAIL_FILTER_OPTIONS.map((option) => {
          const isActive = option.id === activeFilter;
          const count = counts[option.id];

          return (
            <Pressable
              key={option.id}
              testID={`email-filter-${option.id}`}
              onPress={() => onSelectFilter(option.id)}
              accessibilityRole="tab"
              accessibilityLabel={`${option.label}, ${count}`}
              accessibilityState={{ selected: isActive }}
              style={({ pressed }) => [
                styles.chip,
                {
                  borderRadius: chipRadius,
                  borderColor: isActive ? colors.selectionBorder : colors.borderHairline,
                  backgroundColor: isActive
                    ? colors.selectionBg
                    : pressed
                      ? colors.bgHover
                      : effectiveSurface === 'inset'
                        ? colors.bgElevated
                        : 'transparent',
                },
              ]}
            >
              <Text
                style={[
                  typography.caption,
                  {
                    color: isActive ? colors.accentText : colors.textSecondary,
                  },
                ]}
              >
                {option.label}
              </Text>
              <Text
                testID={`email-filter-count-${option.id}`}
                style={[
                  typography.monoSmall,
                  styles.countText,
                  {
                    color: isActive ? colors.accentText : colors.textMuted,
                  },
                ]}
              >
                {count}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    borderBottomWidth: 1,
    paddingVertical: 8,
  },
  scrollContent: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 32,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderWidth: 1,
  },
  countText: {
    fontVariant: ['tabular-nums'],
  },
});
