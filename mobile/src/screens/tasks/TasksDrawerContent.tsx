import {
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Flag,
  Hash,
  List,
  Sun,
} from 'lucide-react-native';
import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { HairlineDivider } from '@/surfaces';
import type { SyntheticTaskList } from '@/synthetic';
import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

export interface TasksTagCount {
  readonly tag: string;
  readonly count: number;
}

export interface TasksDrawerContentProps {
  readonly selectedScopeId: string;
  readonly totalCount: number;
  readonly activeCount: number;
  readonly highCount: number;
  readonly doneCount: number;
  readonly lists: readonly SyntheticTaskList[];
  readonly listCounts: Readonly<Record<string, number>>;
  readonly tags: readonly TasksTagCount[];
  readonly activeTags: readonly string[];
  readonly onSelectScope: (scopeId: string) => void;
  readonly onToggleTag: (tag: string) => void;
  readonly onClearTags?: () => void;
  readonly testID?: string;
}

/**
 * Tasks App Drawer content matching Outpost web's `TasksSidebar` (`web/src/tasks/tasks-sidebar.tsx`):
 * - Filter views: All Tasks, Active, High Priority, Completed
 * - Lists: Product, Studio Ops, Personal (with counts)
 * - Interactive Tags browser with per-tag counts and Clear action
 */
export function TasksDrawerContent({
  selectedScopeId,
  totalCount,
  activeCount,
  highCount,
  doneCount,
  lists,
  listCounts,
  tags,
  activeTags,
  onSelectScope,
  onToggleTag,
  onClearTags,
  testID = 'tasks-drawer-content',
}: TasksDrawerContentProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const [tagsExpanded, setTagsExpanded] = useState(true);

  const renderRow = ({
    id,
    label,
    count,
    icon: Icon,
    rowTestID,
  }: {
    readonly id: string;
    readonly label: string;
    readonly count?: number;
    readonly icon: React.ComponentType<{ size?: number; color?: string; strokeWidth?: number }>;
    readonly rowTestID: string;
  }) => {
    const selected = selectedScopeId === id;
    return (
      <Pressable
        key={id}
        testID={rowTestID}
        onPress={() => onSelectScope(id)}
        accessibilityRole="button"
        accessibilityLabel={count !== undefined ? `${label}, ${count}` : label}
        accessibilityState={{ selected }}
        style={({ pressed }) => [
          styles.navRow,
          {
            borderRadius: radii.sm,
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
      {/* Views */}
      <Text style={[typography.micro, styles.sectionHeading, { color: colors.textMuted }]}>
        VIEWS
      </Text>
      {renderRow({
        id: 'view:all',
        label: 'All Tasks',
        count: totalCount,
        icon: CheckSquare,
        rowTestID: 'tasks-list-filter-all',
      })}
      {renderRow({
        id: 'view:active',
        label: 'Active',
        count: activeCount,
        icon: Sun,
        rowTestID: 'tasks-status-filter-active',
      })}
      {renderRow({
        id: 'view:high',
        label: 'High Priority',
        count: highCount,
        icon: Flag,
        rowTestID: 'tasks-status-filter-high',
      })}
      {renderRow({
        id: 'view:done',
        label: 'Completed',
        count: doneCount,
        icon: CheckCircle2,
        rowTestID: 'tasks-status-filter-done',
      })}

      {/* Lists */}
      {lists.length > 0 ? (
        <View style={styles.section}>
          <HairlineDivider />
          <Text
            style={[
              typography.micro,
              styles.sectionHeading,
              styles.sectionHeadingSpaced,
              { color: colors.textMuted },
            ]}
          >
            LISTS
          </Text>
          {lists.map((list) =>
            renderRow({
              id: `list:${list.id}`,
              label: list.name,
              count: listCounts[list.id] ?? 0,
              icon: List,
              rowTestID: `tasks-list-filter-${list.id}`,
            }),
          )}
        </View>
      ) : null}

      {/* Tags */}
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
            <Text style={[typography.micro, styles.sectionHeadingText, { color: colors.textMuted }]}>
              TAGS
            </Text>
            {activeTags.length > 0 ? (
              <Text style={[typography.monoSmall, styles.tabular, { color: colors.accentText }]}>
                {activeTags.length}
              </Text>
            ) : null}
          </Pressable>
          {activeTags.length > 0 && onClearTags ? (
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
          tags.length > 0 ? (
            <View testID="tasks-drawer-tag-pills" style={styles.tagPillsWrap}>
              {tags.map((item) => {
                const selected = activeTags.includes(item.tag);
                return (
                  <Pressable
                    key={item.tag}
                    testID={`tasks-drawer-tag-${item.tag}`}
                    onPress={() => onToggleTag(item.tag)}
                    accessibilityRole="button"
                    accessibilityLabel={`Tag ${item.tag}, ${item.count}`}
                    accessibilityState={{ selected }}
                    style={({ pressed }) => [
                      styles.tagPill,
                      {
                        borderRadius: radii.sm,
                        borderColor: selected ? colors.selectionBorder : colors.borderHairline,
                        backgroundColor: selected
                          ? colors.selectionBg
                          : pressed
                            ? colors.bgHover
                            : colors.bgElevated,
                      },
                    ]}
                  >
                    <Hash
                      size={11}
                      color={selected ? colors.accentText : colors.textMuted}
                      strokeWidth={2}
                    />
                    <Text
                      style={[
                        typography.caption,
                        { color: selected ? colors.accentText : colors.textPrimary },
                      ]}
                    >
                      {item.tag}
                    </Text>
                    <Text
                      style={[
                        typography.monoSmall,
                        styles.tabular,
                        { color: selected ? colors.accentText : colors.textMuted },
                      ]}
                    >
                      {item.count}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : (
            <Text style={[typography.caption, styles.emptyTags, { color: colors.textMuted }]}>
              No tags yet
            </Text>
          )
        ) : null}
      </View>
    </ScrollView>
  );
}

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
  sectionHeadingSpaced: {
    marginTop: 6,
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
    minHeight: 36,
    paddingHorizontal: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  clearButton: {
    minHeight: 32,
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
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  emptyTags: {
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
});
