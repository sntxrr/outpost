import type { LucideIcon } from 'lucide-react-native';
import React from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { usePullToRefresh } from '../core';
import { SurfaceCard, SurfaceSection, WorkSurface } from '../surfaces';
import { useTheme } from '../theme';

export interface PlaceholderPreviewItem {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly meta?: string;
}

export interface PlaceholderAppScreenProps {
  readonly icon: LucideIcon;
  readonly title: string;
  readonly summary: string;
  readonly badgeLabel: string;
  readonly sectionTitle: string;
  readonly items: readonly PlaceholderPreviewItem[];
  readonly testID?: string;
}

/**
 * Calm Outpost placeholder/preview screen for Apps whose full screens arrive in
 * later waves (Calendar, Contacts, Drive). Adapts cleanly across all 3 tablet
 * Surface styles, the single phone look, Light/Dark modes, and all 14 palettes.
 */
export function PlaceholderAppScreen({
  icon: Icon,
  title,
  summary,
  badgeLabel,
  sectionTitle,
  items,
  testID,
}: PlaceholderAppScreenProps) {
  const { theme } = useTheme();
  const { colors, spacing, radii, typography } = theme;
  const { refreshControl } = usePullToRefresh({
    testID: testID ? `${testID}-refresh-control` : undefined,
  });

  return (
    <WorkSurface testID={testID}>
      <ScrollView
        alwaysBounceVertical
        refreshControl={refreshControl}
        contentContainerStyle={[styles.scrollContent, { paddingBottom: spacing.xxl }]}
        showsVerticalScrollIndicator={false}
      >
        <View
          style={[
            styles.hero,
            {
              paddingHorizontal: theme.surfaceMetrics.contentPaddingHorizontal,
              paddingTop: spacing.xl,
              paddingBottom: spacing.md,
              borderBottomColor: colors.borderHairline,
            },
          ]}
        >
          <View
            style={[
              styles.iconBadge,
              {
                backgroundColor: colors.bgSubtle,
                borderColor: colors.borderHairline,
                borderRadius: radii.lg,
              },
            ]}
          >
            <Icon size={22} color={colors.accentText} strokeWidth={1.85} />
          </View>
          <View style={styles.heroCopy}>
            <View style={styles.heroTitleRow}>
              <Text style={[typography.title, { color: colors.textPrimary }]}>{title}</Text>
              <View
                style={[
                  styles.badge,
                  {
                    backgroundColor: colors.badgeBg,
                    borderRadius: radii.pill,
                  },
                ]}
              >
                <Text style={[typography.monoSmall, { color: colors.badgeText }]}>
                  {badgeLabel}
                </Text>
              </View>
            </View>
            <Text style={[typography.secondary, { color: colors.textSecondary }]}>
              {summary}
            </Text>
          </View>
        </View>

        <SurfaceSection title={sectionTitle}>
          {items.map((item, idx) => (
            <SurfaceCard key={item.id} isLast={idx === items.length - 1}>
              <View style={styles.itemRow}>
                <View style={styles.itemCopy}>
                  <Text
                    numberOfLines={1}
                    style={[typography.bodyMedium, { color: colors.textPrimary }]}
                  >
                    {item.title}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={[typography.secondary, { color: colors.textSecondary }]}
                  >
                    {item.subtitle}
                  </Text>
                </View>
                {item.meta ? (
                  <Text style={[typography.monoSmall, { color: colors.textMuted }]}>
                    {item.meta}
                  </Text>
                ) : null}
              </View>
            </SurfaceCard>
          ))}
        </SurfaceSection>
      </ScrollView>
    </WorkSurface>
  );
}

const styles = StyleSheet.create({
  scrollContent: {
    flexGrow: 1,
  },
  hero: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 14,
    borderBottomWidth: 1,
  },
  iconBadge: {
    width: 44,
    height: 44,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  heroCopy: {
    flex: 1,
    gap: 4,
  },
  heroTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  badge: {
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  itemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  itemCopy: {
    flex: 1,
    gap: 2,
  },
});
