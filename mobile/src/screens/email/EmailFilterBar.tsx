import { UserRound } from 'lucide-react-native';
import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { useTheme } from '@/theme';

import { EMAIL_FILTER_OPTIONS, type EmailMailboxFilter } from './types';

export interface EmailFilterBarProps {
  readonly activeFilter: EmailMailboxFilter;
  readonly counts: Readonly<Record<EmailMailboxFilter, number>>;
  readonly showAvatars: boolean;
  /**
   * `'quick-filters'` renders Unread/Starred/Drafts + Avatars when ShellHeader owns
   * the full mailbox picker; `'full'` renders all mailboxes as a standalone fallback.
   */
  readonly mode?: 'full' | 'quick-filters';
  /** When true, sits directly below ShellHeader on bgChrome as one unified chrome band. */
  readonly isAttachedToHeader?: boolean;
  readonly onToggleAvatars: () => void;
  readonly onSelectFilter: (filter: EmailMailboxFilter) => void;
}

const QUICK_FILTER_IDS: readonly EmailMailboxFilter[] = [
  'unread',
  'starred',
  'drafts',
];

/**
 * Calm horizontal email filter bar with live tabular counts and
 * an inline sender-avatar (contact tile) visibility toggle.
 */
export function EmailFilterBar({
  activeFilter,
  counts,
  showAvatars,
  mode = 'full',
  isAttachedToHeader = false,
  onToggleAvatars,
  onSelectFilter,
}: EmailFilterBarProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;

  const chipRadius = effectiveSurface === 'flat' ? radii.xs : radii.pill;
  const visibleOptions =
    mode === 'quick-filters'
      ? EMAIL_FILTER_OPTIONS.filter((opt) => QUICK_FILTER_IDS.includes(opt.id))
      : EMAIL_FILTER_OPTIONS;

  return (
    <View
      testID="email-filter-bar"
      style={[
        styles.bar,
        {
          borderBottomColor: colors.borderHairline,
          backgroundColor: isAttachedToHeader
            ? colors.bgChrome
            : effectiveSurface === 'flat'
              ? colors.bgSidebar
              : colors.bgCanvas,
          paddingTop: isAttachedToHeader ? 2 : 6,
          paddingBottom: 6,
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
        {visibleOptions.map((option) => {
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

        <Pressable
          testID="email-toggle-avatars"
          onPress={onToggleAvatars}
          accessibilityRole="switch"
          accessibilityLabel="Show sender avatars"
          accessibilityState={{ checked: showAvatars }}
          style={({ pressed }) => [
            styles.chip,
            {
              borderRadius: chipRadius,
              borderColor: showAvatars ? colors.selectionBorder : colors.borderHairline,
              backgroundColor: showAvatars
                ? colors.selectionBg
                : pressed
                  ? colors.bgHover
                  : effectiveSurface === 'inset'
                    ? colors.bgElevated
                    : 'transparent',
            },
          ]}
        >
          <UserRound
            size={13}
            color={showAvatars ? colors.accentText : colors.textSecondary}
            strokeWidth={2}
          />
          <Text
            style={[
              typography.caption,
              { color: showAvatars ? colors.accentText : colors.textSecondary },
            ]}
          >
            Avatars
          </Text>
        </Pressable>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    borderBottomWidth: 1,
    paddingTop: 2,
    paddingBottom: 6,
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
