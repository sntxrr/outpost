import { Columns3, List } from 'lucide-react-native';
import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { shadowTokenToStyle } from '@/surfaces';
import type { SyntheticTaskList } from '@/synthetic';
import { useTheme } from '@/theme';

import type { TasksStatusFilter, TasksViewMode } from './types';

export interface TasksToolbarProps {
  readonly lists: readonly SyntheticTaskList[];
  readonly listFilter: string;
  readonly listCounts: Readonly<Record<string, number>>;
  readonly statusFilter: TasksStatusFilter;
  readonly viewMode: TasksViewMode;
  readonly canShowBoard: boolean;
  /** When true, the active list picker lives in ShellHeader so the duplicate list chips row is omitted. */
  readonly hideListChips?: boolean;
  /** When true, renders on bgChrome with tightened padding as one unified band below ShellHeader. */
  readonly isAttachedToHeader?: boolean;
  readonly onSelectListFilter: (listId: string) => void;
  readonly onSelectStatusFilter: (filter: TasksStatusFilter) => void;
  readonly onSelectViewMode: (mode: TasksViewMode) => void;
}

const STATUS_OPTIONS: readonly { id: TasksStatusFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Open' },
  { id: 'high', label: 'High' },
  { id: 'done', label: 'Done' },
];

/**
 * Top control bar for Tasks:
 * - Scrollable list selector (`All Tasks` + syntheticTaskLists) and status/priority chips
 * - Segmented `List | Board` switcher strictly gated behind `canShowBoard` (tablet >= 768pt)
 */
export function TasksToolbar({
  lists,
  listFilter,
  listCounts,
  statusFilter,
  viewMode,
  canShowBoard,
  hideListChips = false,
  isAttachedToHeader = false,
  onSelectListFilter,
  onSelectStatusFilter,
  onSelectViewMode,
}: TasksToolbarProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, shadows, spacing, surfaceMetrics, typography } = theme;

  const chipRadius = effectiveSurface === 'flat' ? radii.xs : radii.pill;
  const switcherRadius = effectiveSurface === 'flat' ? radii.xs : radii.md;
  const segmentRadius = effectiveSurface === 'flat' ? radii.xs - 1 : radii.sm;
  const activeSegmentShadow =
    effectiveSurface === 'inset' ? shadowTokenToStyle(shadows.shadowSheet) : undefined;

  const barBg = isAttachedToHeader
    ? colors.bgChrome
    : effectiveSurface === 'inset' || effectiveSurface === 'hybrid'
      ? colors.bgChrome
      : colors.bgCanvas;

  const viewSwitcher = canShowBoard ? (
    <View
      testID="tasks-view-switcher"
      accessibilityRole="tablist"
      style={[
        styles.switcher,
        {
          backgroundColor: colors.bgSubtle,
          borderColor: colors.borderHairline,
          borderRadius: switcherRadius,
        },
      ]}
    >
      <Pressable
        testID="tasks-switch-list"
        onPress={() => onSelectViewMode('list')}
        accessibilityRole="tab"
        accessibilityLabel="List view"
        accessibilityState={{ selected: viewMode === 'list' }}
        style={[
          styles.switchSegment,
          {
            borderRadius: segmentRadius,
            backgroundColor:
              viewMode === 'list' ? colors.bgElevated : 'transparent',
          },
          viewMode === 'list' ? activeSegmentShadow : undefined,
          viewMode === 'list' && effectiveSurface !== 'inset'
            ? { borderWidth: 1, borderColor: colors.borderHairline }
            : undefined,
        ]}
      >
        <List
          size={14}
          color={viewMode === 'list' ? colors.textPrimary : colors.textSecondary}
          strokeWidth={2}
        />
        <Text
          style={[
            typography.caption,
            {
              color:
                viewMode === 'list' ? colors.textPrimary : colors.textSecondary,
            },
          ]}
        >
          List
        </Text>
      </Pressable>

      <Pressable
        testID="tasks-switch-board"
        onPress={() => onSelectViewMode('board')}
        accessibilityRole="tab"
        accessibilityLabel="Board view"
        accessibilityState={{ selected: viewMode === 'board' }}
        style={[
          styles.switchSegment,
          {
            borderRadius: segmentRadius,
            backgroundColor:
              viewMode === 'board' ? colors.bgElevated : 'transparent',
          },
          viewMode === 'board' ? activeSegmentShadow : undefined,
          viewMode === 'board' && effectiveSurface !== 'inset'
            ? { borderWidth: 1, borderColor: colors.borderHairline }
            : undefined,
        ]}
      >
        <Columns3
          size={14}
          color={viewMode === 'board' ? colors.textPrimary : colors.textSecondary}
          strokeWidth={2}
        />
        <Text
          style={[
            typography.caption,
            {
              color:
                viewMode === 'board' ? colors.textPrimary : colors.textSecondary,
            },
          ]}
        >
          Board
        </Text>
      </Pressable>
    </View>
  ) : null;

  return (
    <View
      testID="tasks-toolbar"
      style={[
        styles.wrapper,
        {
          backgroundColor: barBg,
          borderBottomColor: colors.borderHairline,
          paddingTop: isAttachedToHeader ? 2 : 8,
          paddingBottom: 6,
        },
      ]}
    >
      {!hideListChips ? (
        <View
          testID="tasks-list-chips-row"
          style={[
            styles.primaryRow,
            {
              paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
              gap: spacing.sm,
            },
          ]}
        >
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.chipsScroll}
            contentContainerStyle={[styles.chipsRow, { gap: spacing.xs + 2 }]}
          >
            <Pressable
              testID="tasks-list-filter-all"
              onPress={() => onSelectListFilter('all')}
              accessibilityRole="tab"
              accessibilityLabel={`All Tasks, ${listCounts.all ?? 0}`}
              accessibilityState={{ selected: listFilter === 'all' }}
              style={({ pressed }) => [
                styles.chip,
                {
                  borderRadius: chipRadius,
                  borderColor:
                    listFilter === 'all' ? colors.selectionBorder : colors.borderHairline,
                  backgroundColor:
                    listFilter === 'all'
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
                    color: listFilter === 'all' ? colors.accentText : colors.textSecondary,
                  },
                ]}
              >
                All Tasks
              </Text>
              <Text
                style={[
                  typography.monoSmall,
                  styles.tabular,
                  {
                    color: listFilter === 'all' ? colors.accentText : colors.textMuted,
                  },
                ]}
              >
                {listCounts.all ?? 0}
              </Text>
            </Pressable>

            {lists.map((list) => {
              const isActive = listFilter === list.id;
              const count = listCounts[list.id] ?? 0;

              return (
                <Pressable
                  key={list.id}
                  testID={`tasks-list-filter-${list.id}`}
                  onPress={() => onSelectListFilter(list.id)}
                  accessibilityRole="tab"
                  accessibilityLabel={`${list.name}, ${count}`}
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
                      { color: isActive ? colors.accentText : colors.textSecondary },
                    ]}
                  >
                    {list.name}
                  </Text>
                  <Text
                    style={[
                      typography.monoSmall,
                      styles.tabular,
                      { color: isActive ? colors.accentText : colors.textMuted },
                    ]}
                  >
                    {count}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>

          {viewSwitcher}
        </View>
      ) : null}

      {/* Compact status/priority filter strip (shares row with List | Board on tablet when list picker is in ShellHeader) */}
      <View
        style={[
          styles.primaryRow,
          {
            paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
            gap: spacing.sm,
          },
        ]}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.chipsScroll}
          contentContainerStyle={[
            styles.statusRow,
            { gap: spacing.xs + 2 },
          ]}
        >
          {STATUS_OPTIONS.map((option) => {
            const isActive = statusFilter === option.id;
            return (
              <Pressable
                key={option.id}
                testID={`tasks-status-filter-${option.id}`}
                onPress={() => onSelectStatusFilter(option.id)}
                accessibilityRole="button"
                accessibilityLabel={`Filter: ${option.label}`}
                accessibilityState={{ selected: isActive }}
                style={({ pressed }) => [
                  styles.statusChip,
                  {
                    borderRadius: chipRadius,
                    borderColor: isActive
                      ? colors.selectionBorder
                      : colors.borderHairline,
                    backgroundColor: isActive
                      ? colors.selectionBg
                      : pressed
                        ? colors.bgHover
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
              </Pressable>
            );
          })}
        </ScrollView>

        {hideListChips ? viewSwitcher : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    borderBottomWidth: 1,
    paddingTop: 8,
    paddingBottom: 6,
    gap: 6,
  },
  primaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  chipsScroll: {
    flex: 1,
    minWidth: 0,
  },
  chipsRow: {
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
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  switcher: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 2,
    borderWidth: 1,
    flexShrink: 0,
  },
  switchSegment: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 28,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  statusChip: {
    minHeight: 30,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
