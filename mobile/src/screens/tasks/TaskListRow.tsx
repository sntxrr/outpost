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
import React, { memo, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';

import type { CalendarDateTimePreferences } from '@/calendar-primitives';
import {
  shadowTokenToStyle,
  SwipeableRow,
  TaskCheckMotion,
  type SwipeableExternalGesture,
  type SwipeableRowAction,
  type SwipeSide,
} from '@/surfaces';
import { TagPillList } from '@/tags';
import {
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

export interface TaskDragEventPoint {
  readonly translationX: number;
  readonly translationY: number;
  readonly absoluteX: number;
  readonly absoluteY: number;
}

export const TASK_LONG_PRESS_LIFT_MS = 320;
export const TASK_DRAG_ACTIVATION_DISTANCE = 10;

export interface TaskListRowExtensionProps {
  /** Multi-select highlight (used by #1123 long-press selection mode). */
  readonly multiSelected?: boolean;
  /** True when multi-select mode is active across the list (#1123). */
  readonly multiSelectActive?: boolean;
  /** True while this row is lifted via long-press (#1123). */
  readonly lifted?: boolean;
  /** Visual drop-target insertion line during List drag (#1123). */
  readonly dropIndicator?: 'before' | 'after' | null;
  /** Disables swipe gestures when multi-select mode is active (#1123). */
  readonly swipeEnabled?: boolean;
  /** Enables the unified long-press lift -> release (multi-select) vs drag gesture (#1123). */
  readonly dragEnabled?: boolean;
  /** Long-press handler for #1123 multi-select / drag initiation. */
  readonly onLongPress?: (task: TaskResource) => void;
  /** Fires when long-press lifts the row (#1123). */
  readonly onLongPressLift?: (task: TaskResource) => void;
  /** Fires when long-press releases without moving past drag threshold -> enters multi-select (#1123). */
  readonly onLongPressReleaseWithoutDrag?: (task: TaskResource) => void;
  /** Fires continuously while dragging after long-press lift (#1123). */
  readonly onDragUpdate?: (task: TaskResource, point: TaskDragEventPoint) => void;
  /** Fires when a drag finishes (#1123). */
  readonly onDragEnd?: (task: TaskResource, point: TaskDragEventPoint) => void;
  /** Fires when a lifted drag cancels without completing (#1123). */
  readonly onDragCancel?: (task: TaskResource) => void;
  /** Optional layout measurement callback for List drag hit-testing (#1123). */
  readonly onRowLayout?: (task: TaskResource, event: LayoutChangeEvent) => void;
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
  /** Identity/version key forwarded to `SwipeableRow` so undone/restored rows reset collapse state. */
  readonly resetKey?: string | number;
  /** When `true`, swiping to complete uses removing-swipe collapse (`kind: 'removing'`). */
  readonly completeRemovesRow?: boolean;
  /** When `true` (default), swiping to delete uses removing-swipe collapse (`kind: 'removing'`). */
  readonly deleteRemovesRow?: boolean;
  readonly onSelect?: (task: TaskResource) => void;
  readonly onToggleComplete: (task: TaskResource) => void | boolean | Promise<void | boolean>;
  readonly onSnooze?: (task: TaskResource) => void;
  readonly onDelete?: (task: TaskResource) => void | boolean | Promise<void | boolean>;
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
  multiSelectActive = false,
  lifted = false,
  dropIndicator = null,
  isLast = false,
  disabled = false,
  swipeEnabled = true,
  dragEnabled = false,
  openSwipeSide,
  onOpenSwipeSideChange,
  resetKey,
  completeRemovesRow = false,
  deleteRemovesRow = true,
  onSelect,
  onLongPress,
  onLongPressLift,
  onLongPressReleaseWithoutDrag,
  onDragUpdate,
  onDragEnd,
  onDragCancel,
  onRowLayout,
  onToggleComplete,
  onSnooze,
  onDelete,
  onTagPress,
  trailingAccessory,
  simultaneousWithExternalGesture,
  blocksExternalGesture,
}: TaskListRowProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, shadows, spacing, typography } = theme;
  const metrics = theme.surfaceMetrics;
  const isCardSurface = metrics.itemUsesCard;

  const hasUnifiedLongPressDrag = Boolean(
    dragEnabled &&
      !disabled &&
      (onLongPressLift || onLongPressReleaseWithoutDrag || onDragUpdate || onDragEnd),
  );
  const liftedRef = useRef(false);
  const movedRef = useRef(false);
  const [dragOffset, setDragOffset] = useState<{ readonly x: number; readonly y: number } | null>(
    null,
  );
  const dragCallbacksRef = useRef({
    task,
    onLongPress,
    onLongPressLift,
    onLongPressReleaseWithoutDrag,
    onDragUpdate,
    onDragEnd,
    onDragCancel,
  });
  dragCallbacksRef.current = {
    task,
    onLongPress,
    onLongPressLift,
    onLongPressReleaseWithoutDrag,
    onDragUpdate,
    onDragEnd,
    onDragCancel,
  };

  const longPressDragGesture = useMemo(() => {
    if (!hasUnifiedLongPressDrag) {
      return null;
    }
    return Gesture.Pan()
      .withTestId(`task-list-drag-${task.id}`)
      .activateAfterLongPress(TASK_LONG_PRESS_LIFT_MS)
      .enabled(true)
      .runOnJS(true)
      .onStart(() => {
        liftedRef.current = true;
        movedRef.current = false;
        setDragOffset({ x: 0, y: 0 });
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
        dragCallbacksRef.current.onLongPressLift?.(dragCallbacksRef.current.task);
      })
      .onUpdate((event) => {
        if (!liftedRef.current) {
          return;
        }
        const dist = Math.hypot(event.translationX, event.translationY);
        if (!movedRef.current && dist >= TASK_DRAG_ACTIVATION_DISTANCE) {
          movedRef.current = true;
        }
        if (movedRef.current) {
          setDragOffset({ x: event.translationX, y: event.translationY });
          dragCallbacksRef.current.onDragUpdate?.(dragCallbacksRef.current.task, {
            translationX: event.translationX,
            translationY: event.translationY,
            absoluteX: event.absoluteX,
            absoluteY: event.absoluteY,
          });
        }
      })
      .onEnd((event) => {
        if (!liftedRef.current) {
          return;
        }
        const wasMoved = movedRef.current;
        liftedRef.current = false;
        movedRef.current = false;
        setDragOffset(null);
        if (!wasMoved) {
          if (dragCallbacksRef.current.onLongPressReleaseWithoutDrag) {
            dragCallbacksRef.current.onLongPressReleaseWithoutDrag(
              dragCallbacksRef.current.task,
            );
          } else {
            dragCallbacksRef.current.onLongPress?.(dragCallbacksRef.current.task);
          }
          return;
        }
        dragCallbacksRef.current.onDragEnd?.(dragCallbacksRef.current.task, {
          translationX: event.translationX,
          translationY: event.translationY,
          absoluteX: event.absoluteX,
          absoluteY: event.absoluteY,
        });
      })
      .onFinalize(() => {
        if (liftedRef.current) {
          liftedRef.current = false;
          movedRef.current = false;
          setDragOffset(null);
          dragCallbacksRef.current.onDragCancel?.(dragCallbacksRef.current.task);
        }
      });
  }, [hasUnifiedLongPressDrag, task.id]);

  const combinedSimultaneousGestures = useMemo(() => {
    const base: SwipeableExternalGesture[] = simultaneousWithExternalGesture
      ? Array.isArray(simultaneousWithExternalGesture)
        ? [...(simultaneousWithExternalGesture as readonly SwipeableExternalGesture[])]
        : [simultaneousWithExternalGesture as SwipeableExternalGesture]
      : [];
    if (longPressDragGesture) {
      base.push(longPressDragGesture);
    }
    return base.length > 0 ? base : undefined;
  }, [longPressDragGesture, simultaneousWithExternalGesture]);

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
        kind: completeRemovesRow && !isDone ? 'removing' : 'in-place',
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
    [completeRemovesRow, disabled, isDone, onToggleComplete, task],
  );

  const leftActions = useMemo<readonly SwipeableRowAction[]>(() => {
    const actions: SwipeableRowAction[] = [];
    if (onSnooze) {
      actions.push({
        key: 'snooze',
        label: 'Snooze',
        shortLabel: 'Snooze',
        tone: 'warn',
        kind: 'in-place',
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
        label: 'Move to Trash',
        shortLabel: 'Trash',
        tone: 'danger',
        kind: deleteRemovesRow ? 'removing' : 'in-place',
        disabled,
        testID: `task-swipe-delete-${task.id}`,
        commitTestID: `task-swipe-delete-commit-${task.id}`,
        accessibilityLabel: `Move ${task.title} to Trash`,
        icon: (fg) => <Trash2 size={18} color={fg} strokeWidth={2.1} />,
        onPress: () => onDelete(task),
      });
    }
    return actions;
  }, [deleteRemovesRow, disabled, onDelete, onSnooze, task]);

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

  const isVisuallyLifted = lifted || dragOffset !== null;
  const liftedShadow = isVisuallyLifted
    ? shadowTokenToStyle(shadows.shadowOverlay)
    : undefined;
  const liftedTransformStyle = isVisuallyLifted
    ? {
        transform: [
          { translateX: dragOffset?.x ?? 0 },
          { translateY: dragOffset?.y ?? 0 },
          { scale: 1.015 },
        ],
        zIndex: 50,
      }
    : undefined;

  const rowContent = (
    <View
      onLayout={onRowLayout ? (event) => onRowLayout(task, event) : undefined}
      style={[styles.rowWrapper, isVisuallyLifted ? styles.rowWrapperLifted : undefined]}
    >
      {dropIndicator === 'before' ? (
        <View
          testID={`task-list-drop-before-${task.id}`}
          pointerEvents="none"
          style={[styles.dropLine, styles.dropLineTop, { backgroundColor: colors.accent }]}
        />
      ) : null}

      <Pressable
        testID={`task-list-row-${task.id}`}
        disabled={disabled}
        onPress={onSelect ? () => onSelect(task) : undefined}
        onLongPress={
          !hasUnifiedLongPressDrag && onLongPress ? () => onLongPress(task) : undefined
        }
        accessibilityRole="button"
        accessibilityLabel={`${task.title}, ${isDone ? 'Completed' : 'Open'}`}
        accessibilityState={{ selected: isHighlighted, disabled }}
        style={({ pressed }) => [
          styles.rowSurface,
          isCardSurface
            ? {
                borderRadius: metrics.itemRadius,
                borderWidth: 1,
                borderColor:
                  isVisuallyLifted || isHighlighted
                    ? colors.selectionBorder
                    : colors.borderHairline,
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
          isVisuallyLifted ? styles.rowLifted : undefined,
          liftedTransformStyle,
          liftedShadow,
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
            if (isDone) {
              void Haptics.selectionAsync().catch(() => undefined);
            } else {
              void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(
                () => undefined,
              );
            }
            onToggleComplete(task);
          }}
          hitSlop={12}
          accessibilityRole="checkbox"
          accessibilityLabel={
            isDone ? `Mark ${task.title} incomplete` : `Complete ${task.title}`
          }
          accessibilityState={{ checked: isDone, disabled }}
          style={styles.checkboxHitTarget}
        >
          <TaskCheckMotion
            testID={`task-check-motion-${task.id}`}
            checked={isDone}
            ringColor={colors.accent}
            ringSize={26}
            haptics={false}
            enabled={!multiSelectActive}
          >
            <View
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
            </View>
          </TaskCheckMotion>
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

      {dropIndicator === 'after' ? (
        <View
          testID={`task-list-drop-after-${task.id}`}
          pointerEvents="none"
          style={[styles.dropLine, styles.dropLineBottom, { backgroundColor: colors.accent }]}
        />
      ) : null}
    </View>
  );

  const swipeRow = (
    <SwipeableRow
      testID={`task-swipe-row-${task.id}`}
      panTestID={`task-row-pan-${task.id}`}
      trayTestID={`task-row-tray-${task.id}`}
      foregroundTestID={`task-row-fg-${task.id}`}
      rightActions={rightActions}
      leftActions={leftActions}
      enableFullSwipeRight={true}
      enableFullSwipeLeft={true}
      fullSwipeLeftTarget="outer-edge"
      enabled={swipeEnabled && !multiSelectActive && !isVisuallyLifted && !disabled}
      dragLifted={isVisuallyLifted}
      resetKey={resetKey}
      openSide={openSwipeSide}
      onOpenSideChange={onOpenSwipeSideChange}
      simultaneousWithExternalGesture={combinedSimultaneousGestures}
      blocksExternalGesture={blocksExternalGesture}
      containerStyle={rowOuterStyle}
      foregroundStyle={{ backgroundColor: baseBackgroundColor }}
    >
      {rowContent}
    </SwipeableRow>
  );

  if (longPressDragGesture) {
    return (
      <GestureDetector gesture={longPressDragGesture}>{swipeRow}</GestureDetector>
    );
  }
  return swipeRow;
});

const styles = StyleSheet.create({
  rowWrapper: {
    position: 'relative',
  },
  rowWrapperLifted: {
    zIndex: 50,
  },
  rowSurface: {
    position: 'relative',
    minHeight: 44,
  },
  rowLifted: {
    opacity: 0.94,
  },
  dropLine: {
    position: 'absolute',
    left: 12,
    right: 12,
    height: 3,
    borderRadius: 1.5,
    zIndex: 10,
  },
  dropLineTop: {
    top: 0,
  },
  dropLineBottom: {
    bottom: 0,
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
  checkboxHitTarget: {
    marginTop: 2,
    flexShrink: 0,
  },
  checkbox: {
    width: 20,
    height: 20,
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
