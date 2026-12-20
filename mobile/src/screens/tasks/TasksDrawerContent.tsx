import {
  Archive,
  CalendarClock,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Hash,
  Sun,
  Trash2,
} from 'lucide-react-native';
import React, { memo, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { useResponsiveLayout } from '@/layout';
import { HairlineDivider } from '@/surfaces';
import { normalizeTag } from '@/tags';
import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

import type { TaskCountsResource, TasksNavView, TaskTagCountResource } from './types';

export const INITIAL_VISIBLE_DRAWER_TAGS = 10;

export interface TasksDrawerContentProps {
  readonly activeView: TasksNavView;
  readonly counts?: TaskCountsResource | null;
  readonly tags: readonly TaskTagCountResource[];
  readonly activeTags: readonly string[];
  readonly isLoadingTags?: boolean;
  readonly isTagsError?: boolean;
  readonly onRetryTags?: () => void;
  readonly onSelectView: (view: TasksNavView) => void;
  readonly onToggleTag: (tag: string) => void;
  readonly onClearTags?: () => void;
  readonly defaultTagsExpanded?: boolean;
  readonly initialVisibleTags?: number;
  readonly testID?: string;
}

interface DisplayDrawerTag {
  readonly path: string;
  readonly key: string;
  readonly count?: number;
}

function buildVisibleDrawerTags(
  tags: readonly TaskTagCountResource[],
  activeTags: readonly string[],
  showAll: boolean,
  initialVisible: number,
): readonly DisplayDrawerTag[] {
  const sorted = [...tags].sort((a, b) => {
    if (b.count !== a.count) {
      return b.count - a.count;
    }
    return a.path.localeCompare(b.path);
  });

  const byKey = new Map<string, TaskTagCountResource>();
  for (const tag of sorted) {
    const key = normalizeTag(tag.path) ?? tag.path;
    if (!byKey.has(key)) {
      byKey.set(key, tag);
    }
  }

  const base = showAll ? sorted : sorted.slice(0, initialVisible);
  const out: DisplayDrawerTag[] = [];
  const seen = new Set<string>();

  for (const tag of base) {
    const key = normalizeTag(tag.path) ?? tag.path;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({ path: tag.path, key, count: tag.count });
  }

  // Always keep active tags visible and toggleable even if ranked below top 10.
  for (const raw of activeTags) {
    const key = normalizeTag(raw) ?? raw;
    if (!key || seen.has(key)) {
      continue;
    }
    seen.add(key);
    const found = byKey.get(key);
    out.push(found ? { path: found.path, key, count: found.count } : { path: key, key });
  }

  return out;
}

/**
 * Live Tasks `App Drawer` content (#1121):
 * - Navigation views: All Tasks, Today (badge count), Upcoming (badge count), Archive, Trash
 * - Collapsible `#tag` pill cloud (top 10 + `"Show more"`, OR multi-select filter, reusing #1112 tag normalization)
 * - Honors 3 tablet Surface styles (`inset`, `hybrid`, `flat`) and `Phone look` in Light & Dark
 */
export const TasksDrawerContent = memo(function TasksDrawerContent({
  activeView,
  counts,
  tags,
  activeTags,
  isLoadingTags = false,
  isTagsError = false,
  onRetryTags,
  onSelectView,
  onToggleTag,
  onClearTags,
  defaultTagsExpanded = true,
  initialVisibleTags = INITIAL_VISIBLE_DRAWER_TAGS,
  testID = 'tasks-drawer-content',
}: TasksDrawerContentProps) {
  const layout = useResponsiveLayout();
  const { theme, surface } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;

  const [tagsExpanded, setTagsExpanded] = useState(defaultTagsExpanded);
  const [showAllTags, setShowAllTags] = useState(false);

  const selectedSet = useMemo(
    () => new Set(activeTags.map((t) => normalizeTag(t) ?? t)),
    [activeTags],
  );

  const visibleTags = useMemo(
    () => buildVisibleDrawerTags(tags, activeTags, showAllTags, initialVisibleTags),
    [tags, activeTags, showAllTags, initialVisibleTags],
  );

  const hasMoreTags = !showAllTags && tags.length > initialVisibleTags;
  const canShowLess = showAllTags && tags.length > initialVisibleTags;

  const pillRadius =
    effectiveSurface === 'flat'
      ? radii.xs
      : effectiveSurface === 'hybrid'
        ? radii.sm
        : radii.pill;

  const navRowRadius = effectiveSurface === 'flat' ? radii.xs : radii.sm;

  const renderNavRow = ({
    view,
    label,
    count,
    icon: Icon,
  }: {
    readonly view: TasksNavView;
    readonly label: string;
    readonly count?: number;
    readonly icon: React.ComponentType<{
      size?: number;
      color?: string;
      strokeWidth?: number;
    }>;
  }) => {
    const selected = activeView === view;
    const rowTestID = `tasks-drawer-nav-${view}`;
    return (
      <Pressable
        key={view}
        testID={rowTestID}
        onPress={() => onSelectView(view)}
        accessibilityRole="button"
        accessibilityLabel={
          count !== undefined && count > 0 ? `${label}, ${count}` : label
        }
        accessibilityState={{ selected }}
        style={({ pressed }) => [
          styles.navRow,
          {
            borderRadius: navRowRadius,
            backgroundColor: selected
              ? colors.selectionBg
              : pressed
                ? colors.bgHover
                : 'transparent',
          },
        ]}
      >
        <Icon
          size={16}
          color={selected ? colors.accentText : colors.textSecondary}
          strokeWidth={1.85}
        />
        <Text
          numberOfLines={1}
          style={[
            selected ? typography.bodySemibold : typography.bodyMedium,
            styles.navLabel,
            { color: selected ? colors.accentText : colors.textPrimary },
          ]}
        >
          {label}
        </Text>
        {count !== undefined && count > 0 ? (
          <Text
            testID={`${rowTestID}-count`}
            style={[
              typography.monoSmall,
              styles.tabular,
              { color: selected ? colors.accentText : colors.textMuted },
            ]}
          >
            {count}
          </Text>
        ) : null}
      </Pressable>
    );
  };

  return (
    <ScrollView
      testID={testID}
      showsVerticalScrollIndicator={false}
      contentContainerStyle={[styles.content, { padding: spacing.sm }]}
    >
      <Text style={[typography.micro, styles.sectionHeading, { color: colors.textMuted }]}>
        VIEWS
      </Text>
      {renderNavRow({
        view: 'all',
        label: 'All Tasks',
        icon: CheckSquare,
      })}
      {renderNavRow({
        view: 'today',
        label: 'Today',
        count: counts?.today_count,
        icon: Sun,
      })}
      {renderNavRow({
        view: 'upcoming',
        label: 'Upcoming',
        count: counts?.upcoming_count,
        icon: CalendarClock,
      })}
      {renderNavRow({
        view: 'archive',
        label: 'Archive',
        icon: Archive,
      })}
      {renderNavRow({
        view: 'trash',
        label: 'Trash',
        icon: Trash2,
      })}

      <View testID="tasks-drawer-tags-section" style={styles.section}>
        <HairlineDivider />
        <View style={styles.tagsHeaderRow}>
          <Pressable
            testID="tasks-drawer-tags-toggle"
            onPress={() => setTagsExpanded((prev) => !prev)}
            accessibilityRole="button"
            accessibilityLabel="Tags"
            accessibilityState={{ expanded: tagsExpanded }}
            style={styles.tagsHeaderButton}
          >
            {tagsExpanded ? (
              <ChevronDown size={14} color={colors.textMuted} strokeWidth={2} />
            ) : (
              <ChevronRight size={14} color={colors.textMuted} strokeWidth={2} />
            )}
            <Text
              style={[
                typography.micro,
                styles.sectionHeadingText,
                { color: colors.textMuted },
              ]}
            >
              TAGS
            </Text>
            {selectedSet.size > 0 ? (
              <Text
                testID="tasks-drawer-tags-active-count"
                style={[typography.monoSmall, styles.tabular, { color: colors.accentText }]}
              >
                {selectedSet.size}
              </Text>
            ) : null}
          </Pressable>
          {selectedSet.size > 0 && onClearTags ? (
            <Pressable
              testID="tasks-drawer-tags-clear"
              onPress={onClearTags}
              accessibilityRole="button"
              accessibilityLabel="Clear selected tags"
              style={styles.clearButton}
            >
              <Text style={[typography.caption, { color: colors.accentText }]}>Clear</Text>
            </Pressable>
          ) : null}
        </View>

        {tagsExpanded ? (
          isLoadingTags && visibleTags.length === 0 ? (
            <Text style={[typography.caption, styles.statusCopy, { color: colors.textMuted }]}>
              Loading tags…
            </Text>
          ) : isTagsError && visibleTags.length === 0 ? (
            <View style={styles.errorRow}>
              <Text style={[typography.caption, { color: colors.statusErr }]}>
                Could not load tags.
              </Text>
              {onRetryTags ? (
                <Pressable
                  testID="tasks-drawer-tags-retry"
                  onPress={onRetryTags}
                  accessibilityRole="button"
                  accessibilityLabel="Reload tags"
                  style={styles.retryButton}
                >
                  <Text style={[typography.caption, { color: colors.accentText }]}>
                    Retry
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : visibleTags.length > 0 ? (
            <View>
              <View
                testID="tasks-drawer-tag-pills"
                accessibilityLabel="Filter tasks by tag"
                style={styles.tagPillsWrap}
              >
                {visibleTags.map((item) => {
                  const selected = selectedSet.has(item.key);
                  return (
                    <Pressable
                      key={item.key}
                      testID={`tasks-drawer-tag-${item.path}`}
                      onPress={() => onToggleTag(item.path)}
                      accessibilityRole="button"
                      accessibilityLabel={
                        item.count !== undefined
                          ? `Tag #${item.path}, ${item.count}`
                          : `Tag #${item.path}`
                      }
                      accessibilityState={{ selected }}
                      style={({ pressed }) => [
                        styles.tagPill,
                        {
                          borderRadius: pillRadius,
                          borderColor: selected
                            ? colors.selectionBorder
                            : effectiveSurface === 'flat'
                              ? colors.borderStrong
                              : colors.borderHairline,
                          backgroundColor: selected
                            ? colors.selectionBg
                            : pressed
                              ? colors.bgHover
                              : effectiveSurface === 'inset'
                                ? colors.bgElevated
                                : colors.badgeBg,
                        },
                      ]}
                    >
                      <Hash
                        size={11}
                        color={selected ? colors.accentText : colors.textMuted}
                        strokeWidth={2}
                      />
                      <Text
                        numberOfLines={1}
                        style={[
                          typography.caption,
                          { color: selected ? colors.accentText : colors.textPrimary },
                        ]}
                      >
                        {item.path}
                      </Text>
                      {item.count !== undefined ? (
                        <Text
                          style={[
                            typography.monoSmall,
                            styles.tabular,
                            { color: selected ? colors.accentText : colors.textMuted },
                          ]}
                        >
                          {item.count}
                        </Text>
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>

              {hasMoreTags ? (
                <Pressable
                  testID="tasks-drawer-tags-show-more"
                  onPress={() => setShowAllTags(true)}
                  accessibilityRole="button"
                  accessibilityLabel="Show more tags"
                  style={styles.moreButton}
                >
                  <Text style={[typography.caption, { color: colors.accentText }]}>
                    Show more
                  </Text>
                </Pressable>
              ) : null}

              {canShowLess ? (
                <Pressable
                  testID="tasks-drawer-tags-show-less"
                  onPress={() => setShowAllTags(false)}
                  accessibilityRole="button"
                  accessibilityLabel="Show fewer tags"
                  style={styles.moreButton}
                >
                  <Text style={[typography.caption, { color: colors.accentText }]}>
                    Show less
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : (
            <Text style={[typography.caption, styles.statusCopy, { color: colors.textMuted }]}>
              No tags yet.
            </Text>
          )
        ) : null}
      </View>
    </ScrollView>
  );
});

const styles = StyleSheet.create({
  content: {
    paddingBottom: 24,
  },
  section: {
    marginTop: 8,
  },
  sectionHeading: {
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  sectionHeadingText: {
    textTransform: 'uppercase',
    letterSpacing: 0.6,
  },
  navRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  navLabel: {
    flex: 1,
    minWidth: 0,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  tagsHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 4,
    paddingRight: 6,
  },
  tagsHeaderButton: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  clearButton: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 8,
    justifyContent: 'center',
  },
  tagPillsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    paddingHorizontal: 8,
    paddingTop: 4,
    paddingBottom: 6,
  },
  tagPill: {
    minHeight: 32,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    maxWidth: 184,
  },
  moreButton: {
    minHeight: 36,
    paddingHorizontal: 10,
    justifyContent: 'center',
    alignSelf: 'flex-start',
  },
  statusCopy: {
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  errorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  retryButton: {
    minHeight: 32,
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
});
