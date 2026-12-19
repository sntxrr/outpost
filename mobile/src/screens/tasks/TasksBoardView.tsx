import * as Haptics from 'expo-haptics';
import {
  ArrowRight,
  Calendar,
  Check,
  CheckSquare,
  Clock,
} from 'lucide-react-native';
import React, { useState } from 'react';
import { Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';

import { shadowTokenToStyle, WorkSurface } from '@/surfaces';
import type {
  SyntheticTask,
  SyntheticTaskColumn,
  SyntheticTaskColumnId,
} from '@/synthetic';
import { useTheme } from '@/theme';

import {
  getOtherColumns,
  getSubtaskProgress,
  getTaskPriorityMeta,
  resolvePriorityToneColor,
} from './types';

export interface TasksBoardViewProps {
  readonly columns: readonly SyntheticTaskColumn[];
  readonly tasks: readonly SyntheticTask[];
  readonly onToggleComplete: (taskId: string) => void;
  readonly onMoveToColumn: (taskId: string, columnId: SyntheticTaskColumnId) => void;
  readonly onToggleSubtask: (taskId: string, subtaskId: string) => void;
  readonly refreshing?: boolean;
  readonly onRefresh?: () => void | Promise<void>;
}

/**
 * Tablet Kanban Board (`layout.canShowTasksBoard === true`, >= 768pt).
 * Faithfully differentiates Outpost's three tablet Surface styles (matching web/src/tasks/board.css):
 * - `inset` (Inset & Cards): rounded column cards on bgChrome + elevated shadowed task cards
 * - `hybrid` (Inset & Flat): elevated floating WorkSurface sheet + flush hairline columns + flat bordered cards
 * - `flat` (Flat Architectural): full-bleed WorkSurface + flush hairline columns + tight 4pt corner cards
 */
export function TasksBoardView({
  columns,
  tasks,
  onToggleComplete,
  onMoveToColumn,
  onToggleSubtask,
  refreshing = false,
  onRefresh,
}: TasksBoardViewProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, shadows, spacing, typography } = theme;
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);

  const isInset = effectiveSurface === 'inset';
  const isFlat = effectiveSurface === 'flat';
  const cardRadius = isFlat ? radii.xs : radii.md;
  const chipRadius = isFlat ? radii.xs : radii.sm;
  const cardShadow = isInset ? shadowTokenToStyle(shadows.shadowSheet) : undefined;

  const getColumnDotColor = (columnId: SyntheticTaskColumnId): string => {
    switch (columnId) {
      case 'todo':
        return colors.textMuted;
      case 'in_progress':
        return colors.accent;
      case 'done':
        return colors.statusOk;
    }
  };

  return (
    <WorkSurface testID="tasks-board-surface" frameless={isInset}>
      <ScrollView
        testID="tasks-board-view"
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.horizontalScroll}
        contentContainerStyle={[
          styles.boardRow,
          isInset
            ? {
                padding: spacing.md,
                gap: spacing.md,
              }
            : {
                padding: 0,
                gap: 0,
              },
        ]}
      >
        {columns.map((column, colIdx) => {
          const columnTasks = tasks.filter((t) => t.column_id === column.id);
          const isLastColumn = colIdx === columns.length - 1;
          const moveTargets = getOtherColumns(column.id, columns);

          return (
            <View
              key={column.id}
              testID={`tasks-board-column-${column.id}`}
              style={[
                styles.column,
                isInset
                  ? {
                      borderRadius: radii.sheet,
                      backgroundColor: colors.bgSubtle,
                      borderWidth: 1,
                      borderColor: colors.borderHairline,
                    }
                  : {
                      borderRadius: 0,
                      backgroundColor: 'transparent',
                      borderRightWidth: isLastColumn ? 0 : 1,
                      borderRightColor: colors.borderHairline,
                    },
              ]}
            >
              {/* Column header */}
              <View
                style={[
                  styles.columnHeader,
                  !isInset && {
                    borderBottomWidth: 1,
                    borderBottomColor: colors.borderHairline,
                  },
                ]}
              >
                <View
                  style={[
                    styles.columnDot,
                    { backgroundColor: getColumnDotColor(column.id) },
                  ]}
                />
                <Text
                  accessibilityRole="header"
                  numberOfLines={1}
                  style={[
                    typography.bodySemibold,
                    styles.columnTitle,
                    { color: colors.textPrimary },
                  ]}
                >
                  {column.title}
                </Text>
                <Text
                  testID={`tasks-board-column-count-${column.id}`}
                  style={[
                    typography.monoSmall,
                    styles.tabular,
                    { color: colors.textMuted },
                  ]}
                >
                  {columnTasks.length}
                </Text>
              </View>

              {/* Column cards */}
              <ScrollView
                style={styles.columnCardsScroll}
                contentContainerStyle={styles.columnCardsContent}
                alwaysBounceVertical
                refreshControl={
                  onRefresh ? (
                    <RefreshControl
                      testID={`tasks-board-refresh-${column.id}`}
                      refreshing={refreshing}
                      onRefresh={() => void onRefresh()}
                      tintColor={colors.accent}
                      colors={[colors.accent]}
                    />
                  ) : undefined
                }
                showsVerticalScrollIndicator={false}
              >
                {columnTasks.length === 0 ? (
                  <View
                    style={[
                      styles.emptyColumn,
                      {
                        borderColor: colors.borderHairline,
                        borderRadius: cardRadius,
                      },
                    ]}
                  >
                    <Text style={[typography.secondary, { color: colors.textMuted }]}>
                      No tasks here
                    </Text>
                  </View>
                ) : (
                  columnTasks.map((task) => {
                    const isDone = task.column_id === 'done';
                    const isExpanded = expandedTaskId === task.id;
                    const priorityMeta = getTaskPriorityMeta(task.priority);
                    const subtaskProgress = getSubtaskProgress(task);
                    const priorityColor = resolvePriorityToneColor(priorityMeta?.tone, colors);

                    return (
                      <View
                        key={task.id}
                        testID={`tasks-board-card-${task.id}`}
                        style={[
                          styles.card,
                          {
                            borderRadius: cardRadius,
                            backgroundColor: task.is_blocked
                              ? colors.waitingSurface
                              : colors.bgElevated,
                            borderColor: colors.borderHairline,
                            borderWidth: 1,
                          },
                          !task.is_blocked ? cardShadow : undefined,
                        ]}
                      >
                        <Pressable
                          onPress={() =>
                            setExpandedTaskId((prev) => (prev === task.id ? null : task.id))
                          }
                          accessibilityRole="button"
                          accessibilityLabel={`${task.title}, ${column.title}`}
                          accessibilityState={{ expanded: isExpanded }}
                          style={styles.cardTop}
                        >
                          <Pressable
                            testID={`tasks-board-checkbox-${task.id}`}
                            onPress={(event) => {
                              event.stopPropagation();
                              void Haptics.selectionAsync().catch(() => undefined);
                              onToggleComplete(task.id);
                            }}
                            hitSlop={8}
                            accessibilityRole="checkbox"
                            accessibilityLabel={
                              isDone
                                ? `Mark ${task.title} incomplete`
                                : `Complete ${task.title}`
                            }
                            accessibilityState={{ checked: isDone }}
                            style={[
                              styles.checkbox,
                              {
                                borderRadius: isFlat ? radii.xs : radii.pill,
                                borderColor: isDone ? colors.accent : colors.borderStrong,
                                backgroundColor: isDone ? colors.accent : 'transparent',
                              },
                            ]}
                          >
                            {isDone ? (
                              <Check size={11} color={colors.accentFg} strokeWidth={2.6} />
                            ) : null}
                          </Pressable>

                          <Text
                            numberOfLines={isExpanded ? undefined : 3}
                            style={[
                              typography.bodyMedium,
                              styles.cardTitle,
                              {
                                color: isDone ? colors.textMuted : colors.textPrimary,
                                textDecorationLine: isDone ? 'line-through' : 'none',
                              },
                            ]}
                          >
                            {task.title}
                          </Text>
                        </Pressable>

                        {/* Meta chips: priority, due date, list, subtasks, ref */}
                        <View style={styles.cardMetaRow}>
                          {priorityMeta ? (
                            <View
                              style={[
                                styles.metaChip,
                                {
                                  borderRadius: chipRadius,
                                  borderColor: colors.borderHairline,
                                  backgroundColor: colors.bgSubtle,
                                },
                              ]}
                            >
                              <Text style={[typography.micro, { color: priorityColor }]}>
                                {priorityMeta.shortLabel}
                              </Text>
                            </View>
                          ) : null}

                          {task.due_label ? (
                            <View style={styles.inlineMeta}>
                              <Calendar
                                size={11}
                                color={colors.textMuted}
                                strokeWidth={2}
                              />
                              <Text
                                style={[
                                  typography.micro,
                                  styles.tabular,
                                  { color: colors.textMuted },
                                ]}
                              >
                                {task.due_label}
                              </Text>
                            </View>
                          ) : null}

                          <View
                            style={[
                              styles.metaChip,
                              {
                                borderRadius: chipRadius,
                                borderColor: colors.borderHairline,
                                backgroundColor: colors.badgeBg,
                              },
                            ]}
                          >
                            <Text style={[typography.micro, { color: colors.badgeText }]}>
                              {task.list_name}
                            </Text>
                          </View>

                          {subtaskProgress ? (
                            <View style={styles.inlineMeta}>
                              <CheckSquare
                                size={11}
                                color={colors.textMuted}
                                strokeWidth={2}
                              />
                              <Text
                                style={[
                                  typography.monoSmall,
                                  styles.tabular,
                                  { color: colors.textMuted },
                                ]}
                              >
                                {subtaskProgress.label}
                              </Text>
                            </View>
                          ) : null}

                          <Text
                            style={[
                              typography.monoSmall,
                              styles.tabular,
                              styles.cardRef,
                              { color: colors.textMuted },
                            ]}
                          >
                            {task.ref}
                          </Text>
                        </View>

                        {/* Waiting notice for blocked cards */}
                        {task.is_blocked && task.waiting_on ? (
                          <View style={styles.waitingInline}>
                            <Clock size={11} color={colors.statusWarn} strokeWidth={2} />
                            <Text
                              numberOfLines={1}
                              style={[
                                typography.micro,
                                styles.flexOne,
                                { color: colors.textSecondary },
                              ]}
                            >
                              {task.waiting_on}
                            </Text>
                          </View>
                        ) : null}

                        {/* Expanded description & inline subtasks */}
                        {isExpanded ? (
                          <View
                            style={[
                              styles.expandedBody,
                              { borderTopColor: colors.borderHairline },
                            ]}
                          >
                            <Text
                              style={[typography.secondary, { color: colors.textSecondary }]}
                            >
                              {task.description}
                            </Text>
                            {task.subtasks.map((sub) => (
                              <Pressable
                                key={sub.id}
                                onPress={() => {
                                  void Haptics.selectionAsync().catch(() => undefined);
                                  onToggleSubtask(task.id, sub.id);
                                }}
                                accessibilityRole="checkbox"
                                accessibilityLabel={sub.title}
                                accessibilityState={{ checked: sub.completed }}
                                style={styles.inlineSubtask}
                              >
                                <View
                                  style={[
                                    styles.miniCheck,
                                    {
                                      borderRadius: isFlat ? radii.xs : radii.sm,
                                      borderColor: sub.completed
                                        ? colors.accent
                                        : colors.borderStrong,
                                      backgroundColor: sub.completed
                                        ? colors.accent
                                        : 'transparent',
                                    },
                                  ]}
                                >
                                  {sub.completed ? (
                                    <Check
                                      size={10}
                                      color={colors.accentFg}
                                      strokeWidth={2.5}
                                    />
                                  ) : null}
                                </View>
                                <Text
                                  style={[
                                    typography.caption,
                                    styles.flexOne,
                                    {
                                      color: sub.completed
                                        ? colors.textMuted
                                        : colors.textPrimary,
                                      textDecorationLine: sub.completed
                                        ? 'line-through'
                                        : 'none',
                                    },
                                  ]}
                                >
                                  {sub.title}
                                </Text>
                              </Pressable>
                            ))}
                          </View>
                        ) : null}

                        {/* One-tap Move to <column> actions */}
                        <View
                          style={[
                            styles.moveBar,
                            { borderTopColor: colors.borderHairline },
                          ]}
                        >
                          {moveTargets.map((target) => (
                            <Pressable
                              key={target.id}
                              testID={`tasks-board-move-${task.id}-to-${target.id}`}
                              onPress={() => {
                                void Haptics.selectionAsync().catch(() => undefined);
                                onMoveToColumn(task.id, target.id);
                              }}
                              accessibilityRole="button"
                              accessibilityLabel={`Move ${task.title} to ${target.title}`}
                              style={({ pressed }) => [
                                styles.moveBtn,
                                {
                                  borderRadius: chipRadius,
                                  borderColor: colors.borderHairline,
                                  backgroundColor: pressed
                                    ? colors.selectionBg
                                    : colors.bgSubtle,
                                },
                              ]}
                            >
                              <ArrowRight
                                size={11}
                                color={colors.accentText}
                                strokeWidth={2}
                              />
                              <Text
                                numberOfLines={1}
                                style={[typography.micro, { color: colors.textSecondary }]}
                              >
                                {`Move to ${target.title}`}
                              </Text>
                            </Pressable>
                          ))}
                        </View>
                      </View>
                    );
                  })
                )}
              </ScrollView>
            </View>
          );
        })}
      </ScrollView>
    </WorkSurface>
  );
}

const styles = StyleSheet.create({
  horizontalScroll: {
    flex: 1,
  },
  boardRow: {
    flexGrow: 1,
    flexDirection: 'row',
    alignItems: 'stretch',
    minHeight: '100%',
  },
  column: {
    flex: 1,
    minWidth: 256,
    minHeight: 0,
    flexDirection: 'column',
  },
  columnHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  columnDot: {
    width: 8,
    height: 8,
    borderRadius: 999,
    flexShrink: 0,
  },
  columnTitle: {
    flex: 1,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  columnCardsScroll: {
    flex: 1,
  },
  columnCardsContent: {
    padding: 8,
    gap: 8,
    paddingBottom: 24,
  },
  emptyColumn: {
    borderWidth: 1,
    borderStyle: 'dashed',
    paddingVertical: 20,
    paddingHorizontal: 12,
    alignItems: 'center',
  },
  card: {
    padding: 10,
    gap: 8,
  },
  cardTop: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  checkbox: {
    width: 18,
    height: 18,
    marginTop: 1,
    borderWidth: 1.75,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  cardTitle: {
    flex: 1,
  },
  cardMetaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    paddingLeft: 26,
  },
  metaChip: {
    borderWidth: 1,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  inlineMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  cardRef: {
    marginLeft: 'auto',
  },
  waitingInline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingLeft: 26,
  },
  flexOne: {
    flex: 1,
  },
  expandedBody: {
    borderTopWidth: 1,
    paddingTop: 8,
    gap: 6,
  },
  inlineSubtask: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 2,
  },
  miniCheck: {
    width: 15,
    height: 15,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  moveBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    borderTopWidth: 1,
    paddingTop: 8,
  },
  moveBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    paddingHorizontal: 7,
    paddingVertical: 4,
  },
});
