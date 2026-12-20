import * as Haptics from 'expo-haptics';
import {
  Calendar,
  Check,
  CheckSquare,
  Clock,
  Repeat,
  RotateCcw,
  Trash2,
} from 'lucide-react-native';
import React, { memo, useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { CalendarDateTimePreferences } from '@/calendar-primitives';
import { useResponsiveLayout } from '@/layout';
import {
  SwipeableRow,
  type SwipeableExternalGesture,
  type SwipeableRowAction,
  type SwipeSide,
} from '@/surfaces';
import { TagPillList } from '@/tags';
import {
  surfaceMetrics as allSurfaceMetrics,
  useTheme,
} from '@/theme';

import {
  formatTaskDueLabel,
  formatTaskShortDate,
  formatWaitingOnSummary,
  getSubtaskProgress,
  getTaskPriorityMeta,
  isTaskBlocked,
  isTaskEffectivelyDone,
  resolvePriorityToneColor,
  type TaskResource,
} from './types';

export interface TaskListRowExtensionProps {
  /** Multi-select highlight (used by #1123 long-press selection mode). */
  readonly multiSelected?: boolean;
  /** Disables swipe gestures when multi-select mode is active (#1123). */
  readonly swipeEnabled?: boolean;
  /** Long-press handler for #1123 multi-select / drag initiation. */
  readonly onLongPress?: (task: TaskResource) => void;
  /** External RNGH gesture(s) allowed to recognize simultaneously with row swipe (#1123). */
  readonly simultaneousWithExternalGesture?:
    | SwipeableExternalGesture
    | readonly SwipeableExternalGesture[];
  /** External RNGH gesture(s) blocked while row swipe is active (#1123). */
  readonly blocksExternalGesture?:
    | SwipeableExternalGesture
    | readonly SwipeableExternalGesture[];
}

export interface TaskListRowProps extends TaskListRowExtensionProps {
  readonly task: TaskResource;
  readonly today: string;
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  readonly stageName?: string;
  readonly selected?: boolean;
  readonly isLast?: boolean;
  readonly disabled?: boolean;
  readonly openSwipeSide?: SwipeSide | null;
  readonly onOpenSwipeSideChange?: (side: SwipeSide | null) => void;
  readonly onSelect?: (task: TaskResource) => void;
  readonly onToggleComplete: (task: TaskResource) => void;
  readonly onSnooze?: (task: TaskResource) => void;
  readonly onDelete?: (task: TaskResource) => void;
  /** Optional custom tag press handler; omits to let TagPillList open Unified Search for #tag. */
  readonly onTagPress?: (tag: string) => void;
  /** Optional right-side control (e.g. `"Show now"` button in Upcoming view). */
  readonly trailingAccessory?: React.ReactNode;
}

/**
 * Live Tasks list row (#1121):
 * - Runs fixed swipes on #1107's UI-thread bouncy `SwipeableRow`:
 *   right completes/reopens with full-swipe commit; left reveals `Snooze` and Delete.
 * - Renders `TagPillList` from #1112, sunken `waitingSurface` on blocked tasks,
 *   overdue/today due chips, priority pill, recurrence marker, and subtask progress.
 * - Exposes clean gesture & selection seams for #1123 (long-press multi-select/drag)
 *   and #1124 (Task sheet).
 * - Concrete 3 tablet `Surface style`s (`inset`, `hybrid`, `flat`) and single `Phone look`.
 */
export const TaskListRow = memo(function TaskListRow({
  task,
  today,
  dateTimePrefs,
  stageName,
  selected = false,
  multiSelected = false,
  isLast = false,
  disabled = false,
  swipeEnabled = true,
  openSwipeSide,
  onOpenSwipeSideChange,
  onSelect,
  onLongPress,
  onToggleComplete,
  onSnooze,
  onDelete,
  onTagPress,
  trailingAccessory,
  simultaneousWithExternalGesture,
  blocksExternalGesture,
}: TaskListRowProps) {
  const layout = useResponsiveLayout();
  const { theme, surface } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;
  const metrics = allSurfaceMetrics[effectiveSurface];
  const isCardSurface = metrics.itemUsesCard;

  const isDone = isTaskEffectivelyDone(task, today);
  const blocked = isTaskBlocked(task);
  const waitingLabel = formatWaitingOnSummary(task);
  const priorityMeta = getTaskPriorityMeta(task.priority);
  const priorityColor = resolvePriorityToneColor(priorityMeta?.tone, colors);
  const subtaskProgress = getSubtaskProgress(task, today);
  const dueLabel = formatTaskDueLabel(
    task.due_date,
    task.due_time,
    today,
    dateTimePrefs,
  );
  const isOverdue = Boolean(!isDone && task.due_date && today && task.due_date < today);
  const isDueToday = Boolean(!isDone && task.due_date && task.due_date === today);

  const pillRadius = effectiveSurface === 'flat' ? radii.xs : radii.sm;
  const isHighlighted = selected || multiSelected;

  const rightActions = useMemo<readonly SwipeableRowAction[]>(
    () => [
      {
        key: 'complete',
        label: isDone ? 'Reopen' : 'Complete',
        shortLabel: isDone ? 'Reopen' : 'Done',
        tone: 'accent',
        disabled,
        testID: `task-swipe-complete-${task.id}`,
        commitTestID: `task-swipe-complete-commit-${task.id}`,
        accessibilityLabel: isDone
          ? `Mark ${task.title} incomplete`
          : `Complete ${task.title}`,
        icon: (fg) =>
          isDone ? (
            <RotateCcw size={18} color={fg} strokeWidth={2.2} />
          ) : (
            <Check size={18} color={fg} strokeWidth={2.4} />
          ),
        onPress: () => onToggleComplete(task),
      },
    ],
    [disabled, isDone, onToggleComplete, task],
  );

  const leftActions = useMemo<readonly SwipeableRowAction[]>(() => {
    const actions: SwipeableRowAction[] = [];
    if (onSnooze) {
      actions.push({
        key: 'snooze',
        label: 'Snooze',
        shortLabel: 'Snooze',
        tone: 'warn',
        disabled,
        testID: `task-swipe-snooze-${task.id}`,
        accessibilityLabel: `Snooze ${task.title}`,
        icon: (fg) => <Clock size={18} color={fg} strokeWidth={2.1} />,
        onPress: () => onSnooze(task),
      });
    }
    if (onDelete) {
      actions.push({
        key: 'delete',
        label: 'Delete',
        shortLabel: 'Delete',
        tone: 'danger',
        disabled,
        testID: `task-swipe-delete-${task.id}`,
        accessibilityLabel: `Delete ${task.title}`,
        icon: (fg) => <Trash2 size={18} color={fg} strokeWidth={2.1} />,
        onPress: () => onDelete(task),
      });
    }
    return actions;
  }, [disabled, onDelete, onSnooze, task]);

  const baseBackgroundColor = isHighlighted
    ? colors.selectionBg
    : blocked
      ? colors.waitingSurface
      : isCardSurface
        ? colors.bgElevated
        : colors.bgCanvas;

  const rowOuterStyle = isCardSurface
    ? {
        marginHorizontal: spacing.md,
        marginBottom: isLast ? 0 : metrics.itemGap,
        borderRadius: metrics.itemRadius,
        overflow: 'hidden' as const,
      }
    : undefined;

  const rowContent = (
    <Pressable
      testID={`task-list-row-${task.id}`}
      disabled={disabled}
      onPress={onSelect ? () => onSelect(task) : undefined}
      onLongPress={onLongPress ? () => onLongPress(task) : undefined}
      accessibilityRole="button"
      accessibilityLabel={`${task.title}, ${isDone ? 'Completed' : 'Open'}`}
      accessibilityState={{ selected: isHighlighted, disabled }}
      style={({ pressed }) => [
        styles.rowSurface,
        isCardSurface
          ? {
              borderRadius: metrics.itemRadius,
              borderWidth: 1,
              borderColor: isHighlighted ? colors.selectionBorder : colors.borderHairline,
              backgroundColor: pressed ? colors.bgHover : baseBackgroundColor,
              paddingHorizontal: spacing.lg,
              paddingVertical: spacing.md,
            }
          : {
              borderRadius: 0,
              borderBottomWidth: isLast ? 0 : 1,
              borderBottomColor: colors.borderHairline,
              backgroundColor: pressed ? colors.bgHover : baseBackgroundColor,
              paddingHorizontal: metrics.contentPaddingHorizontal,
              paddingVertical: spacing.md,
            },
      ]}
    >
      {isHighlighted && !isCardSurface ? (
        <View
          pointerEvents="none"
          style={[styles.activeEdge, { backgroundColor: colors.accentText }]}
        />
      ) : null}

      <View style={styles.rowLayout}>
        <Pressable
          testID={`task-checkbox-${task.id}`}
          disabled={disabled}
          onPress={(event) => {
            event.stopPropagation();
            void Haptics.selectionAsync().catch(() => undefined);
            onToggleComplete(task);
          }}
          hitSlop={12}
          accessibilityRole="checkbox"
          accessibilityLabel={
            isDone ? `Mark ${task.title} incomplete` : `Complete ${task.title}`
          }
          accessibilityState={{ checked: isDone, disabled }}
          style={[
            styles.checkbox,
            {
              borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.pill,
              borderColor: isDone ? colors.accent : colors.borderStrong,
              backgroundColor: isDone ? colors.accent : 'transparent',
            },
          ]}
        >
          {isDone ? <Check size={12} color={colors.accentFg} strokeWidth={2.6} /> : null}
        </Pressable>

        <View style={styles.content}>
          <View style={styles.titleRow}>
            <Text
              numberOfLines={2}
              style={[
                typography.bodyMedium,
                styles.titleText,
                {
                  color: isDone ? colors.textMuted : colors.textPrimary,
                  textDecorationLine: isDone ? 'line-through' : 'none',
                },
              ]}
            >
              {task.title}
              {task.parent_title ? (
                <Text style={{ color: colors.textMuted }}>
                  {` · ${task.parent_title}`}
                </Text>
              ) : null}
            </Text>
            <Text
              style={[
                typography.monoSmall,
                styles.tabular,
                { color: colors.textMuted },
              ]}
            >
              {task.ref}
            </Text>
          </View>

          {waitingLabel ? (
            <View testID={`task-waiting-${task.id}`} style={styles.waitingRow}>
              <Clock size={12} color={colors.statusWarn} strokeWidth={2} />
              <Text
                numberOfLines={1}
                style={[typography.caption, { color: colors.statusWarn }]}
              >
                {waitingLabel}
              </Text>
            </View>
          ) : null}

          <View style={styles.metaRow}>
            {priorityMeta ? (
              <View
                testID={`task-priority-${task.id}`}
                style={[
                  styles.pill,
                  {
                    borderRadius: pillRadius,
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

            {dueLabel ? (
              <View testID={`task-due-${task.id}`} style={styles.inlineMeta}>
                <Calendar
                  size={11}
                  color={
                    isOverdue
                      ? colors.statusErr
                      : isDueToday
                        ? colors.accentText
                        : colors.textMuted
                  }
                  strokeWidth={2}
                />
                <Text
                  style={[
                    typography.micro,
                    styles.tabular,
                    {
                      color: isOverdue
                        ? colors.statusErr
                        : isDueToday
                          ? colors.accentText
                          : colors.textMuted,
                    },
                  ]}
                >
                  {dueLabel}
                </Text>
              </View>
            ) : null}

            {task.has_recurrence ? (
              <View testID={`task-repeat-${task.id}`} style={styles.inlineMeta}>
                <Repeat size={11} color={colors.textMuted} strokeWidth={2} />
                {isDone && task.return_date ? (
                  <Text style={[typography.micro, { color: colors.textMuted }]}>
                    {`Back ${formatTaskShortDate(task.return_date, today, dateTimePrefs)}`}
                  </Text>
                ) : null}
              </View>
            ) : null}

            {stageName ? (
              <View
                style={[
                  styles.pill,
                  {
                    borderRadius: pillRadius,
                    borderColor: colors.borderHairline,
                    backgroundColor: colors.badgeBg,
                  },
                ]}
              >
                <Text style={[typography.micro, { color: colors.badgeText }]}>
                  {stageName}
                </Text>
              </View>
            ) : null}

            {subtaskProgress ? (
              <View
                testID={`task-subtask-progress-${task.id}`}
                style={styles.inlineMeta}
              >
                <CheckSquare size={11} color={colors.textMuted} strokeWidth={2} />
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
          </View>

          {task.tags && task.tags.length > 0 ? (
            <TagPillList
              testID={`task-tags-${task.id}`}
              tags={task.tags}
              maxVisible={4}
              size="compact"
              onTagPress={onTagPress}
            />
          ) : null}
        </View>

        {trailingAccessory ? (
          <View style={styles.trailingAccessory}>{trailingAccessory}</View>
        ) : null}
      </View>
    </Pressable>
  );

  return (
    <SwipeableRow
      testID={`task-swipe-row-${task.id}`}
      panTestID={`task-row-pan-${task.id}`}
      trayTestID={`task-row-tray-${task.id}`}
      foregroundTestID={`task-row-fg-${task.id}`}
      rightActions={rightActions}
      leftActions={leftActions}
      enableFullSwipeRight={true}
      enableFullSwipeLeft={false}
      enabled={swipeEnabled && !disabled}
      openSide={openSwipeSide}
      onOpenSideChange={onOpenSwipeSideChange}
      simultaneousWithExternalGesture={simultaneousWithExternalGesture}
      blocksExternalGesture={blocksExternalGesture}
      containerStyle={rowOuterStyle}
    >
      {rowContent}
    </SwipeableRow>
  );
});

const styles = StyleSheet.create({
  rowSurface: {
    position: 'relative',
    minHeight: 44,
  },
  activeEdge: {
    position: 'absolute',
    left: 0,
    top: 6,
    bottom: 6,
    width: 2.5,
    borderRadius: 1,
  },
  rowLayout: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  checkbox: {
    width: 20,
    height: 20,
    marginTop: 2,
    borderWidth: 1.75,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  content: {
    flex: 1,
    minWidth: 0,
    gap: 5,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 8,
  },
  titleText: {
    flex: 1,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  waitingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  metaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  pill: {
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  inlineMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  trailingAccessory: {
    alignSelf: 'center',
    flexShrink: 0,
    marginLeft: 4,
  },
});
