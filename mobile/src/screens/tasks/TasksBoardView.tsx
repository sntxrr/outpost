import * as Haptics from 'expo-haptics';
import {
  Calendar,
  Check,
  CheckSquare,
  Clock,
  CornerDownRight,
  MoreHorizontal,
  Plus,
  Repeat,
  WifiOff,
} from 'lucide-react-native';
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';

import type { CalendarDateTimePreferences } from '@/calendar-primitives';
import { useResponsiveLayout } from '@/layout';
import { shadowTokenToStyle, TaskCheckMotion, WorkSurface } from '@/surfaces';
import { TagPillList } from '@/tags';
import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

import {
  TASK_DRAG_ACTIVATION_DISTANCE,
  TASK_LONG_PRESS_LIFT_MS,
} from './TaskListRow';
import {
  canNestTaskAsSubtask,
  formatTaskDueLabel,
  formatTaskShortDate,
  formatWaitingOnSummary,
  getSubtaskProgress,
  getTaskPriorityMeta,
  isTaskBlocked,
  isTaskEffectivelyDone,
  resolvePriorityToneColor,
  resolveStageReorderTarget,
  type TaskColumnResource,
  type TaskResource,
} from './types';

export const BOARD_STAGE_COLUMN_WIDTH = 296;
export const BOARD_ADD_STAGE_FOOTER_WIDTH = 220;
export const BOARD_EDGE_AUTOSCROLL_ZONE = 64;
export const BOARD_EDGE_AUTOSCROLL_MAX_STEP = 24;
export const BOARD_NEST_HOLD_MS = 500;
const BOARD_STAGE_HEADER_HEIGHT = 52;
const BOARD_CARD_FALLBACK_HEIGHT = 96;

/**
 * Pure horizontal edge auto-scroll step calculator during tablet Board drag:
 * returns a negative delta near the left edge, positive near the right edge,
 * and `0` anywhere in the middle viewport.
 */
export function computeBoardEdgeAutoScrollDelta(
  pointerX: number,
  viewportLeft: number,
  viewportWidth: number,
  edgeZone = BOARD_EDGE_AUTOSCROLL_ZONE,
  maxStep = BOARD_EDGE_AUTOSCROLL_MAX_STEP,
): number {
  if (viewportWidth <= 0 || edgeZone <= 0) {
    return 0;
  }
  const relX = pointerX - viewportLeft;
  if (relX < edgeZone) {
    const ratio = Math.max(0, Math.min(1, (edgeZone - relX) / edgeZone));
    return -Math.max(4, Math.round(ratio * maxStep));
  }
  const distRight = viewportWidth - relX;
  if (distRight < edgeZone) {
    const ratio = Math.max(0, Math.min(1, (edgeZone - distRight) / edgeZone));
    return Math.max(4, Math.round(ratio * maxStep));
  }
  return 0;
}

export interface BoardTaskMoveEvent {
  readonly task: TaskResource;
  readonly targetStage: TaskColumnResource;
  readonly beforeId?: string;
  readonly afterId?: string;
  readonly movesIntoDone: boolean;
  readonly movesOutOfDone: boolean;
}

export interface TasksBoardViewProps {
  readonly stages: readonly TaskColumnResource[];
  readonly tasks: readonly TaskResource[];
  readonly today: string;
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  readonly selectedTaskIds?: ReadonlySet<string>;
  readonly isOffline?: boolean;
  readonly refreshing?: boolean;
  readonly pendingTaskIds?: ReadonlySet<string>;
  /** Override hold duration before `"Make subtask"` arms (default 500ms; 0 for deterministic unit tests). */
  readonly nestHoldMs?: number;
  readonly onRefresh?: () => void | Promise<void>;
  readonly onSelectTask?: (task: TaskResource) => void;
  readonly onToggleComplete: (task: TaskResource) => void;
  readonly onMoveTask: (event: BoardTaskMoveEvent) => void;
  readonly onMakeSubtask?: (source: TaskResource, targetParent: TaskResource) => void;
  readonly onEnterMultiSelect?: (task: TaskResource) => void;
  readonly onToggleMultiSelect?: (task: TaskResource) => void;
  readonly onPressAddInStage?: (stageId: string) => void;
  readonly onPressStageMenu?: (stage: TaskColumnResource) => void;
  readonly onPressAddStage?: () => void;
  readonly onReorderStage?: (
    stage: TaskColumnResource,
    neighbor: { readonly before_id?: string; readonly after_id?: string },
  ) => void;
  readonly onTagPress?: (tag: string) => void;
}

interface CardRect {
  readonly height: number;
}

interface StageDragState {
  readonly sourceStageId: string;
  readonly targetStageId: string | null;
  readonly edge: 'left' | 'right';
  readonly offsetX: number;
}

interface CardDragState {
  readonly task: TaskResource;
  readonly moved: boolean;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly targetStageId: string | null;
  readonly dropBeforeTaskId: string | null;
  readonly dropAfterTaskId: string | null;
  readonly armedSubtaskTargetId: string | null;
}

interface BoardCardItemProps {
  readonly task: TaskResource;
  readonly stage: TaskColumnResource;
  readonly today: string;
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  readonly isSelected: boolean;
  readonly multiSelectActive: boolean;
  readonly isLifted: boolean;
  readonly dragOffset: { readonly x: number; readonly y: number } | null;
  readonly isDropBefore: boolean;
  readonly isDropAfter: boolean;
  readonly isArmedSubtaskTarget: boolean;
  readonly disabled: boolean;
  readonly effectiveSurface: 'inset' | 'hybrid' | 'flat' | 'phone';
  readonly onPressCard: (task: TaskResource) => void;
  readonly onToggleComplete: (task: TaskResource) => void;
  readonly onTagPress?: (tag: string) => void;
  readonly onMeasureCard: (stageId: string, taskId: string, rect: CardRect) => void;
  readonly onCardDragStart: (task: TaskResource) => void;
  readonly onCardDragUpdate: (
    task: TaskResource,
    point: {
      readonly translationX: number;
      readonly translationY: number;
      readonly absoluteX: number;
      readonly absoluteY: number;
    },
  ) => void;
  readonly onCardDragEnd: (
    task: TaskResource,
    point: {
      readonly translationX: number;
      readonly translationY: number;
      readonly absoluteX: number;
      readonly absoluteY: number;
    },
  ) => void;
  readonly onCardDragCancel: () => void;
}

const BoardCardItem = memo(function BoardCardItem({
  task,
  stage,
  today,
  dateTimePrefs,
  isSelected,
  multiSelectActive,
  isLifted,
  dragOffset,
  isDropBefore,
  isDropAfter,
  isArmedSubtaskTarget,
  disabled,
  effectiveSurface,
  onPressCard,
  onToggleComplete,
  onTagPress,
  onMeasureCard,
  onCardDragStart,
  onCardDragUpdate,
  onCardDragEnd,
  onCardDragCancel,
}: BoardCardItemProps) {
  const { theme } = useTheme();
  const { colors, radii, shadows, typography } = theme;

  const isInset = effectiveSurface === 'inset';
  const isFlat = effectiveSurface === 'flat';
  const cardRadius = isFlat ? radii.xs : radii.md;
  const chipRadius = isFlat ? radii.xs : radii.sm;

  const isDone = isTaskEffectivelyDone(task, today);
  const blocked = isTaskBlocked(task);
  const waitingLabel = formatWaitingOnSummary(task);
  const priorityMeta = getTaskPriorityMeta(task.priority);
  const priorityColor = resolvePriorityToneColor(priorityMeta?.tone, colors);
  const subtaskProgress = getSubtaskProgress(task, today);
  const dueLabel = formatTaskDueLabel(task.due_date, task.due_time, today, dateTimePrefs);
  const isOverdue = Boolean(!isDone && task.due_date && today && task.due_date < today);
  const isDueToday = Boolean(!isDone && task.due_date && task.due_date === today);

  const cardShadow =
    isLifted
      ? shadowTokenToStyle(shadows.shadowOverlay)
      : isInset && !blocked
        ? shadowTokenToStyle(shadows.shadowSheet)
        : undefined;

  const callbacksRef = useRef({
    task,
    onCardDragStart,
    onCardDragUpdate,
    onCardDragEnd,
    onCardDragCancel,
  });
  callbacksRef.current = {
    task,
    onCardDragStart,
    onCardDragUpdate,
    onCardDragEnd,
    onCardDragCancel,
  };

  const dragGesture = useMemo(
    () =>
      Gesture.Pan()
        .withTestId(`tasks-board-card-drag-${task.id}`)
        .activateAfterLongPress(TASK_LONG_PRESS_LIFT_MS)
        .enabled(!disabled)
        .runOnJS(true)
        .onStart(() => {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
          callbacksRef.current.onCardDragStart(callbacksRef.current.task);
        })
        .onUpdate((event) => {
          callbacksRef.current.onCardDragUpdate(callbacksRef.current.task, {
            translationX: event.translationX,
            translationY: event.translationY,
            absoluteX: event.absoluteX,
            absoluteY: event.absoluteY,
          });
        })
        .onEnd((event) => {
          callbacksRef.current.onCardDragEnd(callbacksRef.current.task, {
            translationX: event.translationX,
            translationY: event.translationY,
            absoluteX: event.absoluteX,
            absoluteY: event.absoluteY,
          });
        })
        .onFinalize(() => {
          callbacksRef.current.onCardDragCancel();
        }),
    [disabled, task.id],
  );

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { height } = event.nativeEvent.layout;
      onMeasureCard(stage.id, task.id, { height });
    },
    [onMeasureCard, stage.id, task.id],
  );

  const cardBg = isSelected
    ? colors.selectionBg
    : blocked
      ? colors.waitingSurface
      : colors.bgElevated;

  const liftedTransformStyle = isLifted
    ? {
        transform: [
          { translateX: dragOffset?.x ?? 0 },
          { translateY: dragOffset?.y ?? 0 },
          { scale: 1.02 },
        ],
        zIndex: 50,
      }
    : undefined;

  return (
    <View style={[styles.cardOuter, isLifted ? styles.cardOuterLifted : undefined]}>
      {isDropBefore ? (
        <View
          testID={`tasks-board-drop-before-${task.id}`}
          pointerEvents="none"
          style={[styles.cardDropLine, { backgroundColor: colors.accent }]}
        />
      ) : null}

      <GestureDetector gesture={dragGesture}>
        <View
          testID={`tasks-board-card-${task.id}`}
          onLayout={handleLayout}
          style={[
            styles.card,
            {
              borderRadius: cardRadius,
              backgroundColor: cardBg,
              borderColor:
                isArmedSubtaskTarget || isSelected || isLifted
                  ? colors.selectionBorder
                  : colors.borderHairline,
              borderWidth: isArmedSubtaskTarget ? 2 : 1,
            },
            isLifted ? styles.cardLifted : undefined,
            liftedTransformStyle,
            cardShadow,
          ]}
        >
          {isArmedSubtaskTarget ? (
            <View
              testID={`tasks-board-make-subtask-badge-${task.id}`}
              style={[
                styles.makeSubtaskBadge,
                {
                  borderRadius: chipRadius,
                  backgroundColor: colors.selectionBg,
                  borderColor: colors.selectionBorder,
                },
              ]}
            >
              <CornerDownRight size={12} color={colors.accentText} strokeWidth={2.2} />
              <Text style={[typography.micro, { color: colors.accentText }]}>
                Make subtask
              </Text>
            </View>
          ) : null}

          <Pressable
            disabled={disabled}
            onPress={() => onPressCard(task)}
            accessibilityRole="button"
            accessibilityLabel={`${task.title}, ${stage.name} Stage`}
            accessibilityState={{ selected: isSelected, disabled }}
            style={styles.cardTop}
          >
            <Pressable
              testID={`tasks-board-checkbox-${task.id}`}
              disabled={disabled || multiSelectActive}
              onPress={(event) => {
                event.stopPropagation();
                if (isDone) {
                  void Haptics.selectionAsync().catch(() => undefined);
                } else {
                  void Haptics.notificationAsync(
                    Haptics.NotificationFeedbackType.Success,
                  ).catch(() => undefined);
                }
                onToggleComplete(task);
              }}
              hitSlop={8}
              accessibilityRole="checkbox"
              accessibilityLabel={
                isDone ? `Mark ${task.title} incomplete` : `Complete ${task.title}`
              }
              accessibilityState={{ checked: isDone, disabled: disabled || multiSelectActive }}
              style={styles.checkboxHitTarget}
            >
              <TaskCheckMotion
                testID={`tasks-board-check-motion-${task.id}`}
                checked={isDone}
                ringColor={colors.accent}
                ringSize={24}
                haptics={false}
                enabled={!multiSelectActive}
              >
                <View
                  style={[
                    styles.checkbox,
                    {
                      borderRadius: isFlat ? radii.xs : radii.pill,
                      borderColor: isDone ? colors.accent : colors.borderStrong,
                      backgroundColor: isDone ? colors.accent : 'transparent',
                    },
                  ]}
                >
                  {isDone ? <Check size={11} color={colors.accentFg} strokeWidth={2.6} /> : null}
                </View>
              </TaskCheckMotion>
            </Pressable>

            <Text
              numberOfLines={3}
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

          {waitingLabel ? (
            <View
              testID={`tasks-board-card-waiting-${task.id}`}
              style={styles.waitingInline}
            >
              <Clock size={11} color={colors.statusWarn} strokeWidth={2} />
              <Text
                numberOfLines={1}
                style={[typography.micro, styles.flexOne, { color: colors.statusWarn }]}
              >
                {waitingLabel}
              </Text>
            </View>
          ) : null}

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

            {dueLabel ? (
              <View style={styles.inlineMeta}>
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
              <View style={styles.inlineMeta}>
                <Repeat size={11} color={colors.textMuted} strokeWidth={2} />
                {isDone && task.return_date ? (
                  <Text style={[typography.micro, { color: colors.textMuted }]}>
                    {`Back ${formatTaskShortDate(task.return_date, today, dateTimePrefs)}`}
                  </Text>
                ) : null}
              </View>
            ) : null}

            {subtaskProgress ? (
              <View style={styles.inlineMeta}>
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

          {task.tags && task.tags.length > 0 ? (
            <View style={styles.cardTagsWrap}>
              <TagPillList
                testID={`tasks-board-card-tags-${task.id}`}
                tags={task.tags}
                maxVisible={3}
                size="compact"
                onTagPress={onTagPress}
              />
            </View>
          ) : null}
        </View>
      </GestureDetector>

      {isDropAfter ? (
        <View
          testID={`tasks-board-drop-after-${task.id}`}
          pointerEvents="none"
          style={[
            styles.cardDropLine,
            styles.cardDropLineBottom,
            { backgroundColor: colors.accent },
          ]}
        />
      ) : null}
    </View>
  );
});

interface BoardStageColumnProps {
  readonly stage: TaskColumnResource;
  readonly isLast: boolean;
  readonly tasks: readonly TaskResource[];
  readonly today: string;
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  readonly selectedTaskIds: ReadonlySet<string>;
  readonly pendingTaskIds: ReadonlySet<string>;
  readonly isOffline: boolean;
  readonly canReorderStages: boolean;
  readonly refreshing: boolean;
  readonly effectiveSurface: 'inset' | 'hybrid' | 'flat' | 'phone';
  readonly cardDrag: CardDragState | null;
  readonly stageDrag: StageDragState | null;
  readonly onRefresh?: () => void | Promise<void>;
  readonly onPressCard: (task: TaskResource) => void;
  readonly onToggleComplete: (task: TaskResource) => void;
  readonly onPressAddInStage?: (stageId: string) => void;
  readonly onPressStageMenu?: (stage: TaskColumnResource) => void;
  readonly onTagPress?: (tag: string) => void;
  readonly onMeasureCard: (stageId: string, taskId: string, rect: CardRect) => void;
  readonly onStageListScroll: (stageId: string, offsetY: number) => void;
  readonly onCardDragStart: (task: TaskResource) => void;
  readonly onCardDragUpdate: (
    task: TaskResource,
    point: {
      readonly translationX: number;
      readonly translationY: number;
      readonly absoluteX: number;
      readonly absoluteY: number;
    },
  ) => void;
  readonly onCardDragEnd: (
    task: TaskResource,
    point: {
      readonly translationX: number;
      readonly translationY: number;
      readonly absoluteX: number;
      readonly absoluteY: number;
    },
  ) => void;
  readonly onCardDragCancel: () => void;
  readonly onStageDragStart: (stage: TaskColumnResource) => void;
  readonly onStageDragUpdate: (
    stage: TaskColumnResource,
    point: { readonly translationX: number; readonly absoluteX: number },
  ) => void;
  readonly onStageDragEnd: (
    stage: TaskColumnResource,
    point: { readonly absoluteX: number },
  ) => void;
  readonly onStageDragCancel: () => void;
}

const BoardStageColumn = memo(function BoardStageColumn({
  stage,
  isLast,
  tasks,
  today,
  dateTimePrefs,
  selectedTaskIds,
  pendingTaskIds,
  isOffline,
  canReorderStages,
  refreshing,
  effectiveSurface,
  cardDrag,
  stageDrag,
  onRefresh,
  onPressCard,
  onToggleComplete,
  onPressAddInStage,
  onPressStageMenu,
  onTagPress,
  onMeasureCard,
  onStageListScroll,
  onCardDragStart,
  onCardDragUpdate,
  onCardDragEnd,
  onCardDragCancel,
  onStageDragStart,
  onStageDragUpdate,
  onStageDragEnd,
  onStageDragCancel,
}: BoardStageColumnProps) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;

  const isInset = effectiveSurface === 'inset';
  const isFlat = effectiveSurface === 'flat';
  const cardRadius = isFlat ? radii.xs : radii.md;
  const multiSelectActive = selectedTaskIds.size > 0;
  const isDropTargetStage = Boolean(
    cardDrag?.moved &&
      cardDrag.targetStageId === stage.id &&
      !cardDrag.armedSubtaskTargetId,
  );
  const isStageBeingDragged = stageDrag?.sourceStageId === stage.id;
  const isStageDropLeft =
    stageDrag?.targetStageId === stage.id && stageDrag.edge === 'left';
  const isStageDropRight =
    stageDrag?.targetStageId === stage.id && stageDrag.edge === 'right';

  const stageDotColor =
    stage.role === 'inbox'
      ? colors.textMuted
      : stage.role === 'done'
        ? colors.statusOk
        : colors.accent;

  const stageCallbacksRef = useRef({
    stage,
    onStageDragStart,
    onStageDragUpdate,
    onStageDragEnd,
    onStageDragCancel,
  });
  stageCallbacksRef.current = {
    stage,
    onStageDragStart,
    onStageDragUpdate,
    onStageDragEnd,
    onStageDragCancel,
  };

  const stageHeaderDragGesture = useMemo(
    () =>
      Gesture.Pan()
        .withTestId(`tasks-board-stage-drag-${stage.id}`)
        .activateAfterLongPress(280)
        .enabled(!isOffline && canReorderStages)
        .runOnJS(true)
        .onStart(() => {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
          stageCallbacksRef.current.onStageDragStart(stageCallbacksRef.current.stage);
        })
        .onUpdate((event) => {
          stageCallbacksRef.current.onStageDragUpdate(stageCallbacksRef.current.stage, {
            translationX: event.translationX,
            absoluteX: event.absoluteX,
          });
        })
        .onEnd((event) => {
          stageCallbacksRef.current.onStageDragEnd(stageCallbacksRef.current.stage, {
            absoluteX: event.absoluteX,
          });
        })
        .onFinalize(() => {
          stageCallbacksRef.current.onStageDragCancel();
        }),
    [canReorderStages, isOffline, stage.id],
  );

  const renderCard = useCallback(
    ({ item }: ListRenderItemInfo<TaskResource>) => (
      <BoardCardItem
        task={item}
        stage={stage}
        today={today}
        dateTimePrefs={dateTimePrefs}
        isSelected={selectedTaskIds.has(item.id)}
        multiSelectActive={multiSelectActive}
        isLifted={cardDrag?.task.id === item.id}
        dragOffset={
          cardDrag?.task.id === item.id
            ? { x: cardDrag.offsetX, y: cardDrag.offsetY }
            : null
        }
        isDropBefore={
          Boolean(
            cardDrag?.moved &&
              cardDrag.targetStageId === stage.id &&
              !cardDrag.armedSubtaskTargetId &&
              cardDrag.dropBeforeTaskId === item.id,
          )
        }
        isDropAfter={
          Boolean(
            cardDrag?.moved &&
              cardDrag.targetStageId === stage.id &&
              !cardDrag.armedSubtaskTargetId &&
              cardDrag.dropBeforeTaskId === null &&
              cardDrag.dropAfterTaskId === item.id,
          )
        }
        isArmedSubtaskTarget={cardDrag?.armedSubtaskTargetId === item.id}
        disabled={pendingTaskIds.has(item.id)}
        effectiveSurface={effectiveSurface}
        onPressCard={onPressCard}
        onToggleComplete={onToggleComplete}
        onTagPress={onTagPress}
        onMeasureCard={onMeasureCard}
        onCardDragStart={onCardDragStart}
        onCardDragUpdate={onCardDragUpdate}
        onCardDragEnd={onCardDragEnd}
        onCardDragCancel={onCardDragCancel}
      />
    ),
    [
      cardDrag,
      dateTimePrefs,
      effectiveSurface,
      multiSelectActive,
      onCardDragCancel,
      onCardDragEnd,
      onCardDragStart,
      onCardDragUpdate,
      onMeasureCard,
      onPressCard,
      onTagPress,
      onToggleComplete,
      pendingTaskIds,
      selectedTaskIds,
      stage,
      today,
    ],
  );

  const stageListExtraData = useMemo(
    () => ({ cardDrag, selectedTaskIds, pendingTaskIds }),
    [cardDrag, pendingTaskIds, selectedTaskIds],
  );

  return (
    <View
      testID={`tasks-board-stage-${stage.id}`}
      style={[
        styles.column,
        isInset
          ? {
              borderRadius: radii.sheet,
              backgroundColor: colors.bgSubtle,
              borderWidth: 1,
              borderColor: isDropTargetStage
                ? colors.selectionBorder
                : colors.borderHairline,
            }
          : {
              borderRadius: 0,
              backgroundColor: isDropTargetStage ? colors.bgSubtle : 'transparent',
              borderRightWidth: isLast ? 0 : 1,
              borderRightColor: colors.borderHairline,
            },
        isStageBeingDragged
          ? [
              styles.stageDragging,
              { transform: [{ translateX: stageDrag?.offsetX ?? 0 }], zIndex: 40 },
            ]
          : undefined,
      ]}
    >
      {isStageDropLeft ? (
        <View
          testID={`tasks-board-stage-drop-left-${stage.id}`}
          pointerEvents="none"
          style={[styles.stageDropEdge, styles.stageDropEdgeLeft, { backgroundColor: colors.accent }]}
        />
      ) : null}
      {isStageDropRight ? (
        <View
          testID={`tasks-board-stage-drop-right-${stage.id}`}
          pointerEvents="none"
          style={[styles.stageDropEdge, styles.stageDropEdgeRight, { backgroundColor: colors.accent }]}
        />
      ) : null}

      {/* Stage header (long-press drag reorders Stages online) */}
      <GestureDetector gesture={stageHeaderDragGesture}>
        <View
          testID={`tasks-board-stage-header-${stage.id}`}
          style={[
            styles.columnHeader,
            !isInset && {
              borderBottomWidth: 1,
              borderBottomColor: colors.borderHairline,
            },
          ]}
        >
          <View style={[styles.columnDot, { backgroundColor: stageDotColor }]} />
          <Text
            accessibilityRole="header"
            numberOfLines={1}
            style={[
              typography.bodySemibold,
              styles.columnTitle,
              { color: colors.textPrimary },
            ]}
          >
            {stage.name}
          </Text>
          <Text
            testID={`tasks-board-stage-count-${stage.id}`}
            style={[typography.monoSmall, styles.tabular, { color: colors.textMuted }]}
          >
            {tasks.length}
          </Text>

          {onPressAddInStage ? (
            <Pressable
              testID={`tasks-board-stage-add-${stage.id}`}
              onPress={() => onPressAddInStage(stage.id)}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={`Add task to ${stage.name} Stage`}
              style={({ pressed }) => [
                styles.headerActionBtn,
                {
                  borderRadius: isFlat ? radii.xs : radii.sm,
                  backgroundColor: pressed ? colors.bgHover : 'transparent',
                },
              ]}
            >
              <Plus size={15} color={colors.textSecondary} strokeWidth={2.2} />
            </Pressable>
          ) : null}

          {onPressStageMenu ? (
            <Pressable
              testID={`tasks-board-stage-menu-${stage.id}`}
              onPress={() => onPressStageMenu(stage)}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel={`Manage ${stage.name} Stage`}
              style={({ pressed }) => [
                styles.headerActionBtn,
                {
                  borderRadius: isFlat ? radii.xs : radii.sm,
                  backgroundColor: pressed ? colors.bgHover : 'transparent',
                },
              ]}
            >
              <MoreHorizontal size={15} color={colors.textSecondary} strokeWidth={2} />
            </Pressable>
          ) : null}
        </View>
      </GestureDetector>

      {/* Virtualized vertical FlatList of Cards per Stage */}
      <FlatList<TaskResource>
        testID={`tasks-board-stage-list-${stage.id}`}
        data={tasks}
        extraData={stageListExtraData}
        keyExtractor={(item) => item.id}
        renderItem={renderCard}
        scrollEnabled={cardDrag === null && stageDrag === null}
        onScroll={(event) => onStageListScroll(stage.id, event.nativeEvent.contentOffset.y)}
        scrollEventThrottle={16}
        showsVerticalScrollIndicator={false}
        removeClippedSubviews={false}
        contentContainerStyle={styles.columnCardsContent}
        refreshControl={
          onRefresh ? (
            <RefreshControl
              testID={`tasks-board-refresh-${stage.id}`}
              refreshing={refreshing}
              onRefresh={() => void onRefresh()}
              tintColor={colors.accent}
              colors={[colors.accent]}
            />
          ) : undefined
        }
        ListEmptyComponent={
          <View style={styles.emptyColumnWrap}>
            {isDropTargetStage &&
            cardDrag?.dropBeforeTaskId === null &&
            cardDrag?.dropAfterTaskId === null ? (
              <View
                testID={`tasks-board-stage-drop-empty-${stage.id}`}
                pointerEvents="none"
                style={[styles.emptyStageDropLine, { backgroundColor: colors.accent }]}
              />
            ) : null}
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
                No tasks in this Stage
              </Text>
            </View>
          </View>
        }
      />
    </View>
  );
});

/**
 * Live Tablet Kanban `Board` (`layout.canShowTasksBoard === true`, >= 768pt & shortSide >= 600pt):
 * - Virtualized horizontal `FlatList` of `Stage` columns with a virtualized vertical
 *   `FlatList` per `Stage` (zero eager `<ScrollView>` row maps).
 * - Horizontal edge auto-scroll during drag.
 * - Stage `+` quick-add, Stage `⋯` management menu, and tablet Stage header drag-to-reorder
 *   (online-only with clear offline indicator).
 * - Unified long-press rule: lift → release without moving enters multi-select;
 *   drag reorders within a `Stage` or moves across `Stage`s (dropping into Done checks off),
 *   and holding over an eligible `Card` arms `"Make subtask"` with cycle & depth guards.
 * - Sunken `waitingSurface` on blocked cards.
 * - Concrete differentiation across all 3 tablet `Surface style`s (`inset`, `hybrid`, `flat`)
 *   in Light & Dark modes.
 */
export const TasksBoardView = memo(function TasksBoardView({
  stages,
  tasks,
  today,
  dateTimePrefs,
  selectedTaskIds = EMPTY_SET,
  isOffline = false,
  refreshing = false,
  pendingTaskIds = EMPTY_SET,
  nestHoldMs = BOARD_NEST_HOLD_MS,
  onRefresh,
  onSelectTask,
  onToggleComplete,
  onMoveTask,
  onMakeSubtask,
  onEnterMultiSelect,
  onToggleMultiSelect,
  onPressAddInStage,
  onPressStageMenu,
  onPressAddStage,
  onReorderStage,
  onTagPress,
}: TasksBoardViewProps) {
  const layout = useResponsiveLayout();
  const { theme, surface } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;

  const isInset = effectiveSurface === 'inset';
  const isFlat = effectiveSurface === 'flat';
  const columnGap = isInset ? spacing.md : 0;
  const boardPad = isInset ? spacing.md : 0;
  const stageStep = BOARD_STAGE_COLUMN_WIDTH + columnGap;

  const boardHostRef = useRef<React.ComponentRef<typeof View>>(null);
  const boardListRef = useRef<FlatList<TaskColumnResource>>(null);
  const scrollOffsetRef = useRef(0);
  const stageScrollOffsetsRef = useRef<Map<string, number>>(new Map());
  const boardViewportRef = useRef({ x: 0, y: 0, width: layout.windowWidth });
  const cardRectsRef = useRef<Map<string, Map<string, CardRect>>>(new Map());

  // B1: Measure board origin in window coordinates so absoluteX/absoluteY from RNGH
  // match exact Stage columns, cards, and edge auto-scroll zones regardless of
  // NavigationRail, ShellHeader, or TasksToolbar offsets.
  const refreshBoardViewportFromWindow = useCallback(() => {
    const node = boardHostRef.current as
      | {
          measureInWindow?: (
            cb: (x: number, y: number, width: number, height: number) => void,
          ) => void;
        }
      | null;
    if (!node || typeof node.measureInWindow !== 'function') {
      return;
    }
    node.measureInWindow((x, y, width) => {
      if (Number.isFinite(x) && Number.isFinite(y) && width > 0) {
        boardViewportRef.current = { x, y, width };
      }
    });
  }, []);

  useEffect(() => {
    refreshBoardViewportFromWindow();
  }, [layout.windowHeight, layout.windowWidth, refreshBoardViewportFromWindow]);

  const [cardDrag, setCardDrag] = useState<CardDragState | null>(null);
  const cardDragRef = useRef<CardDragState | null>(null);

  const [stageDrag, setStageDrag] = useState<StageDragState | null>(null);
  const stageDragRef = useRef<StageDragState | null>(null);

  const updateCardDrag = useCallback((next: CardDragState | null) => {
    cardDragRef.current = next;
    setCardDrag(next);
  }, []);

  const updateStageDrag = useCallback((next: StageDragState | null) => {
    stageDragRef.current = next;
    setStageDrag(next);
  }, []);

  const nestTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nestCandidateIdRef = useRef<string | null>(null);
  const autoScrollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const autoScrollDeltaRef = useRef(0);

  const clearNestTimer = useCallback(() => {
    if (nestTimerRef.current !== null) {
      clearTimeout(nestTimerRef.current);
      nestTimerRef.current = null;
    }
    nestCandidateIdRef.current = null;
  }, []);

  const stopAutoScroll = useCallback(() => {
    autoScrollDeltaRef.current = 0;
    if (autoScrollTimerRef.current !== null) {
      clearInterval(autoScrollTimerRef.current);
      autoScrollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearNestTimer();
      stopAutoScroll();
    };
  }, [clearNestTimer, stopAutoScroll]);

  const updateEdgeAutoScroll = useCallback(
    (pointerX: number) => {
      const vp = boardViewportRef.current;
      const delta = computeBoardEdgeAutoScrollDelta(pointerX, vp.x, vp.width);
      autoScrollDeltaRef.current = delta;
      if (delta === 0) {
        stopAutoScroll();
        return;
      }
      if (autoScrollTimerRef.current === null) {
        // N10: Include Add Stage footer width and horizontal Inset padding in maxOffset.
        const footerWidth = onPressAddStage ? BOARD_ADD_STAGE_FOOTER_WIDTH : 0;
        const contentWidth =
          boardPad * 2 +
          stages.length * BOARD_STAGE_COLUMN_WIDTH +
          Math.max(0, stages.length - 1) * columnGap +
          footerWidth;
        const maxOffset = Math.max(0, contentWidth - vp.width);
        const timer = setInterval(() => {
          const step = autoScrollDeltaRef.current;
          if (step === 0) {
            return;
          }
          const next = Math.max(0, Math.min(maxOffset, scrollOffsetRef.current + step));
          if (next !== scrollOffsetRef.current) {
            scrollOffsetRef.current = next;
            boardListRef.current?.scrollToOffset({ offset: next, animated: false });
          }
        }, 32);
        if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
          (timer as { unref?: () => void }).unref?.();
        }
        autoScrollTimerRef.current = timer;
      }
    },
    [boardPad, columnGap, onPressAddStage, stages.length, stopAutoScroll],
  );

  const tasksByStage = useMemo(() => {
    const map = new Map<string, TaskResource[]>();
    for (const stage of stages) {
      map.set(stage.id, []);
    }
    for (const task of tasks) {
      if (task.parent_id || task.deleted_at || task.archived_at) {
        continue;
      }
      map.get(task.column_id)?.push(task);
    }
    return map;
  }, [stages, tasks]);

  const handleMeasureCard = useCallback((stageId: string, taskId: string, rect: CardRect) => {
    let stageMap = cardRectsRef.current.get(stageId);
    if (!stageMap) {
      stageMap = new Map();
      cardRectsRef.current.set(stageId, stageMap);
    }
    stageMap.set(taskId, rect);
  }, []);

  const handleStageListScroll = useCallback((stageId: string, offsetY: number) => {
    stageScrollOffsetsRef.current.set(stageId, offsetY);
  }, []);

  const resolveStageIndexAtX = useCallback(
    (absoluteX: number): number => {
      if (stages.length === 0) {
        return -1;
      }
      const boardX = absoluteX - boardViewportRef.current.x + scrollOffsetRef.current - boardPad;
      const rawIdx = Math.floor(boardX / stageStep);
      return Math.max(0, Math.min(stages.length - 1, rawIdx));
    },
    [boardPad, stageStep, stages.length],
  );

  const resolveCardDropInStage = useCallback(
    (
      stageId: string,
      draggedTask: TaskResource,
      absoluteY: number,
    ): {
      readonly dropBeforeTaskId: string | null;
      readonly dropAfterTaskId: string | null;
      readonly nestTargetTask: TaskResource | null;
    } => {
      const stageTasks = tasksByStage.get(stageId) ?? [];
      const stageRects = cardRectsRef.current.get(stageId);
      const stageScrollY = stageScrollOffsetsRef.current.get(stageId) ?? 0;
      // B1: Account for window origin + Inset top padding + Stage header height.
      const localY = Math.max(
        0,
        absoluteY -
          boardViewportRef.current.y -
          boardPad -
          BOARD_STAGE_HEADER_HEIGHT +
          stageScrollY,
      );

      let dropBeforeTaskId: string | null = null;
      let lastOtherTaskId: string | null = null;
      let nestTargetTask: TaskResource | null = null;
      let cursorY = 8;

      for (let i = 0; i < stageTasks.length; i += 1) {
        const candidate = stageTasks[i]!;
        const height = stageRects?.get(candidate.id)?.height ?? BOARD_CARD_FALLBACK_HEIGHT;
        const top = cursorY;
        cursorY = top + height + 8;

        if (candidate.id === draggedTask.id) {
          continue;
        }
        lastOtherTaskId = candidate.id;
        const midpoint = top + height / 2;
        if (dropBeforeTaskId === null && localY < midpoint) {
          dropBeforeTaskId = candidate.id;
        }
        // Middle 50% (25%..75%) of a card arms Make subtask when eligible.
        if (
          height > 0 &&
          localY >= top + height * 0.25 &&
          localY <= top + height * 0.75 &&
          canNestTaskAsSubtask(draggedTask, candidate, tasks)
        ) {
          nestTargetTask = candidate;
        }
      }

      const dropAfterTaskId = dropBeforeTaskId === null ? lastOtherTaskId : null;
      return { dropBeforeTaskId, dropAfterTaskId, nestTargetTask };
    },
    [boardPad, tasks, tasksByStage],
  );

  const handlePressCard = useCallback(
    (task: TaskResource) => {
      if (selectedTaskIds.size > 0) {
        onToggleMultiSelect?.(task);
        return;
      }
      onSelectTask?.(task);
    },
    [onSelectTask, onToggleMultiSelect, selectedTaskIds.size],
  );

  const handleCardDragStart = useCallback(
    (task: TaskResource) => {
      refreshBoardViewportFromWindow();
      clearNestTimer();
      stopAutoScroll();
      updateCardDrag({
        task,
        moved: false,
        offsetX: 0,
        offsetY: 0,
        targetStageId: task.column_id,
        dropBeforeTaskId: null,
        dropAfterTaskId: null,
        armedSubtaskTargetId: null,
      });
    },
    [clearNestTimer, refreshBoardViewportFromWindow, stopAutoScroll, updateCardDrag],
  );

  const handleCardDragUpdate = useCallback(
    (
      task: TaskResource,
      point: {
        readonly translationX: number;
        readonly translationY: number;
        readonly absoluteX: number;
        readonly absoluteY: number;
      },
    ) => {
      const current = cardDragRef.current;
      if (!current || current.task.id !== task.id) {
        return;
      }
      const dist = Math.hypot(point.translationX, point.translationY);
      const moved = current.moved || dist >= TASK_DRAG_ACTIVATION_DISTANCE;
      if (!moved) {
        return;
      }

      updateEdgeAutoScroll(point.absoluteX);

      const stageIdx = resolveStageIndexAtX(point.absoluteX);
      const targetStage = stageIdx >= 0 ? stages[stageIdx] : undefined;
      if (!targetStage) {
        return;
      }

      const { dropBeforeTaskId, dropAfterTaskId, nestTargetTask } = resolveCardDropInStage(
        targetStage.id,
        task,
        point.absoluteY,
      );

      if (nestTargetTask) {
        if (nestCandidateIdRef.current !== nestTargetTask.id) {
          clearNestTimer();
          nestCandidateIdRef.current = nestTargetTask.id;
          if (nestHoldMs <= 0) {
            updateCardDrag({
              task,
              moved: true,
              offsetX: point.translationX,
              offsetY: point.translationY,
              targetStageId: targetStage.id,
              dropBeforeTaskId,
              dropAfterTaskId,
              armedSubtaskTargetId: nestTargetTask.id,
            });
            return;
          }
          const armedId = nestTargetTask.id;
          const timer = setTimeout(() => {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
            const latest = cardDragRef.current;
            if (latest && latest.task.id === task.id) {
              updateCardDrag({ ...latest, armedSubtaskTargetId: armedId });
            }
          }, nestHoldMs);
          if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
            (timer as { unref?: () => void }).unref?.();
          }
          nestTimerRef.current = timer;
        }
      } else if (nestCandidateIdRef.current !== null || current.armedSubtaskTargetId !== null) {
        clearNestTimer();
      }

      updateCardDrag({
        ...current,
        moved: true,
        offsetX: point.translationX,
        offsetY: point.translationY,
        targetStageId: targetStage.id,
        dropBeforeTaskId,
        dropAfterTaskId,
        armedSubtaskTargetId:
          nestTargetTask && current.armedSubtaskTargetId === nestTargetTask.id
            ? current.armedSubtaskTargetId
            : null,
      });
    },
    [
      clearNestTimer,
      nestHoldMs,
      resolveCardDropInStage,
      resolveStageIndexAtX,
      stages,
      updateCardDrag,
      updateEdgeAutoScroll,
    ],
  );

  const handleCardDragEnd = useCallback(
    (
      task: TaskResource,
      point: {
        readonly translationX: number;
        readonly translationY: number;
        readonly absoluteX: number;
        readonly absoluteY: number;
      },
    ) => {
      const current = cardDragRef.current;
      clearNestTimer();
      stopAutoScroll();
      updateCardDrag(null);
      if (!current || current.task.id !== task.id) {
        return;
      }

      const dist = Math.hypot(point.translationX, point.translationY);
      if (!current.moved && dist < TASK_DRAG_ACTIVATION_DISTANCE) {
        onEnterMultiSelect?.(task);
        return;
      }

      // If Make subtask was armed on an eligible target card, nest under it!
      if (current.armedSubtaskTargetId) {
        const targetParent = tasks.find((t) => t.id === current.armedSubtaskTargetId);
        if (targetParent && canNestTaskAsSubtask(task, targetParent, tasks)) {
          onMakeSubtask?.(task, targetParent);
          return;
        }
      }

      const stageIdx = resolveStageIndexAtX(point.absoluteX);
      const targetStage =
        (current.targetStageId
          ? stages.find((s) => s.id === current.targetStageId)
          : undefined) ?? (stageIdx >= 0 ? stages[stageIdx] : undefined);
      if (!targetStage) {
        return;
      }

      const stageTasks = tasksByStage.get(targetStage.id) ?? [];
      const others = stageTasks.filter((t) => t.id !== task.id);
      const beforeId = current.dropBeforeTaskId ?? undefined;
      const afterId =
        !beforeId && others.length > 0 ? others[others.length - 1]!.id : undefined;

      // Avoid no-op drop in the exact same slot of the same stage.
      if (targetStage.id === task.column_id) {
        const curIdx = stageTasks.findIndex((t) => t.id === task.id);
        const nextTaskId = stageTasks[curIdx + 1]?.id;
        if (beforeId === nextTaskId || (!beforeId && curIdx === stageTasks.length - 1)) {
          return;
        }
      }

      const sourceStage = stages.find((s) => s.id === task.column_id);
      const movesIntoDone =
        targetStage.role === 'done' && sourceStage?.role !== 'done';
      const movesOutOfDone =
        sourceStage?.role === 'done' && targetStage.role !== 'done';

      onMoveTask({
        task,
        targetStage,
        beforeId,
        afterId,
        movesIntoDone,
        movesOutOfDone,
      });
    },
    [
      clearNestTimer,
      onEnterMultiSelect,
      onMakeSubtask,
      onMoveTask,
      resolveStageIndexAtX,
      stages,
      stopAutoScroll,
      tasks,
      tasksByStage,
      updateCardDrag,
    ],
  );

  const handleCardDragCancel = useCallback(() => {
    clearNestTimer();
    stopAutoScroll();
    updateCardDrag(null);
  }, [clearNestTimer, stopAutoScroll, updateCardDrag]);

  /* ------------------------------------------------------------------------ */
  /* Tablet Stage Header Drag Reorder (online-only)                           */
  /* ------------------------------------------------------------------------ */

  const resolveStageDropEdge = useCallback(
    (
      sourceStageId: string,
      absoluteX: number,
    ): { readonly targetStageId: string; readonly edge: 'left' | 'right' } | null => {
      const idx = resolveStageIndexAtX(absoluteX);
      const target = idx >= 0 ? stages[idx] : undefined;
      if (!target || target.id === sourceStageId) {
        return null;
      }
      const boardX = absoluteX - boardViewportRef.current.x + scrollOffsetRef.current - boardPad;
      const colStart = idx * stageStep;
      const edge: 'left' | 'right' =
        boardX - colStart < BOARD_STAGE_COLUMN_WIDTH / 2 ? 'left' : 'right';
      return { targetStageId: target.id, edge };
    },
    [boardPad, resolveStageIndexAtX, stageStep, stages],
  );

  const handleStageDragStart = useCallback(
    (stage: TaskColumnResource) => {
      if (isOffline) {
        return;
      }
      refreshBoardViewportFromWindow();
      updateStageDrag({
        sourceStageId: stage.id,
        targetStageId: null,
        edge: 'left',
        offsetX: 0,
      });
    },
    [isOffline, refreshBoardViewportFromWindow, updateStageDrag],
  );

  const handleStageDragUpdate = useCallback(
    (
      stage: TaskColumnResource,
      point: { readonly translationX: number; readonly absoluteX: number },
    ) => {
      if (isOffline) {
        return;
      }
      updateEdgeAutoScroll(point.absoluteX);
      const hit = resolveStageDropEdge(stage.id, point.absoluteX);
      updateStageDrag({
        sourceStageId: stage.id,
        targetStageId: hit?.targetStageId ?? null,
        edge: hit?.edge ?? 'left',
        offsetX: point.translationX,
      });
    },
    [isOffline, resolveStageDropEdge, updateEdgeAutoScroll, updateStageDrag],
  );

  const handleStageDragEnd = useCallback(
    (stage: TaskColumnResource, point: { readonly absoluteX: number }) => {
      const current = stageDragRef.current;
      stopAutoScroll();
      updateStageDrag(null);
      if (isOffline || !current || current.sourceStageId !== stage.id) {
        return;
      }
      const hit = resolveStageDropEdge(stage.id, point.absoluteX);
      const targetId = hit?.targetStageId ?? current.targetStageId;
      const edge = hit?.edge ?? current.edge;
      if (!targetId) {
        return;
      }
      const neighbor = resolveStageReorderTarget(stages, stage.id, targetId, edge);
      if (neighbor) {
        onReorderStage?.(stage, neighbor);
      }
    },
    [isOffline, onReorderStage, resolveStageDropEdge, stages, stopAutoScroll, updateStageDrag],
  );

  const handleStageDragCancel = useCallback(() => {
    stopAutoScroll();
    updateStageDrag(null);
  }, [stopAutoScroll, updateStageDrag]);

  const handleBoardLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { x, y, width } = event.nativeEvent.layout;
      if (width > 0) {
        boardViewportRef.current = { x, y, width };
      }
      refreshBoardViewportFromWindow();
    },
    [refreshBoardViewportFromWindow],
  );

  const handleBoardScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    scrollOffsetRef.current = event.nativeEvent.contentOffset.x;
  }, []);

  const renderStage = useCallback(
    ({ item: stage, index }: ListRenderItemInfo<TaskColumnResource>) => (
      <BoardStageColumn
        stage={stage}
        isLast={index === stages.length - 1}
        tasks={tasksByStage.get(stage.id) ?? []}
        today={today}
        dateTimePrefs={dateTimePrefs}
        selectedTaskIds={selectedTaskIds}
        pendingTaskIds={pendingTaskIds}
        isOffline={isOffline}
        canReorderStages={stages.length > 1 && Boolean(onReorderStage)}
        refreshing={refreshing}
        effectiveSurface={effectiveSurface}
        cardDrag={cardDrag}
        stageDrag={stageDrag}
        onRefresh={onRefresh}
        onPressCard={handlePressCard}
        onToggleComplete={onToggleComplete}
        onPressAddInStage={onPressAddInStage}
        onPressStageMenu={onPressStageMenu}
        onTagPress={onTagPress}
        onMeasureCard={handleMeasureCard}
        onStageListScroll={handleStageListScroll}
        onCardDragStart={handleCardDragStart}
        onCardDragUpdate={handleCardDragUpdate}
        onCardDragEnd={handleCardDragEnd}
        onCardDragCancel={handleCardDragCancel}
        onStageDragStart={handleStageDragStart}
        onStageDragUpdate={handleStageDragUpdate}
        onStageDragEnd={handleStageDragEnd}
        onStageDragCancel={handleStageDragCancel}
      />
    ),
    [
      cardDrag,
      dateTimePrefs,
      effectiveSurface,
      handleCardDragCancel,
      handleCardDragEnd,
      handleCardDragStart,
      handleCardDragUpdate,
      handleMeasureCard,
      handleStageListScroll,
      handlePressCard,
      handleStageDragCancel,
      handleStageDragEnd,
      handleStageDragStart,
      handleStageDragUpdate,
      isOffline,
      onPressAddInStage,
      onPressStageMenu,
      onRefresh,
      onReorderStage,
      onTagPress,
      onToggleComplete,
      pendingTaskIds,
      refreshing,
      selectedTaskIds,
      stageDrag,
      stages.length,
      tasksByStage,
      today,
    ],
  );

  const listFooter = useMemo(() => {
    if (!onPressAddStage) {
      return null;
    }
    return (
      <View style={styles.addStageWrap}>
        <Pressable
          testID="tasks-board-add-stage-button"
          disabled={isOffline}
          onPress={onPressAddStage}
          accessibilityRole="button"
          accessibilityLabel="Add Stage"
          accessibilityState={{ disabled: isOffline }}
          style={({ pressed }) => [
            styles.addStageButton,
            {
              borderRadius: isFlat ? radii.xs : radii.sheet,
              borderColor: colors.borderHairline,
              backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
              opacity: isOffline ? 0.55 : 1,
            },
          ]}
        >
          {isOffline ? (
            <View testID="tasks-board-stage-offline-pill" style={styles.addStageInner}>
              <WifiOff size={15} color={colors.statusWarn} strokeWidth={2} />
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                Stages require connection
              </Text>
            </View>
          ) : (
            <View style={styles.addStageInner}>
              <Plus size={15} color={colors.accentText} strokeWidth={2.2} />
              <Text style={[typography.bodyMedium, { color: colors.accentText }]}>
                Add Stage
              </Text>
            </View>
          )}
        </Pressable>
      </View>
    );
  }, [
    colors.accentText,
    colors.bgHover,
    colors.bgSubtle,
    colors.borderHairline,
    colors.statusWarn,
    colors.textSecondary,
    isFlat,
    isOffline,
    onPressAddStage,
    radii.sheet,
    radii.xs,
    typography.bodyMedium,
    typography.caption,
  ]);

  const boardListExtraData = useMemo(
    () => ({ cardDrag, stageDrag, selectedTaskIds, pendingTaskIds }),
    [cardDrag, pendingTaskIds, selectedTaskIds, stageDrag],
  );

  return (
    <WorkSurface testID="tasks-board-surface" frameless={isInset}>
      <View
        ref={boardHostRef}
        testID="tasks-board-host"
        onLayout={handleBoardLayout}
        style={styles.boardHost}
      >
        <FlatList<TaskColumnResource>
          ref={boardListRef}
          testID="tasks-board-view"
          horizontal
          data={stages}
          extraData={boardListExtraData}
          keyExtractor={(stage) => stage.id}
          renderItem={renderStage}
          scrollEnabled={cardDrag === null && stageDrag === null}
          onScroll={handleBoardScroll}
          scrollEventThrottle={16}
          showsHorizontalScrollIndicator={false}
          removeClippedSubviews={false}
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
          ListFooterComponent={listFooter ?? undefined}
          ListEmptyComponent={
            <View style={styles.emptyBoard}>
              <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                No Stages available yet.
              </Text>
            </View>
          }
        />
      </View>
    </WorkSurface>
  );
});

const EMPTY_SET: ReadonlySet<string> = new Set();

const styles = StyleSheet.create({
  boardHost: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  boardRow: {
    flexGrow: 1,
    alignItems: 'stretch',
    minHeight: '100%',
  },
  column: {
    width: BOARD_STAGE_COLUMN_WIDTH,
    minHeight: 0,
    flexDirection: 'column',
    position: 'relative',
  },
  stageDragging: {
    opacity: 0.72,
  },
  stageDropEdge: {
    position: 'absolute',
    top: 4,
    bottom: 4,
    width: 3,
    borderRadius: 2,
    zIndex: 20,
  },
  stageDropEdgeLeft: {
    left: 0,
  },
  stageDropEdgeRight: {
    right: 0,
  },
  columnHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 10,
    minHeight: BOARD_STAGE_HEADER_HEIGHT,
  },
  columnDot: {
    width: 8,
    height: 8,
    borderRadius: 999,
    flexShrink: 0,
  },
  columnTitle: {
    flex: 1,
    minWidth: 0,
  },
  headerActionBtn: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  columnCardsContent: {
    padding: 8,
    gap: 8,
    paddingBottom: 32,
  },
  emptyColumnWrap: {
    position: 'relative',
  },
  emptyStageDropLine: {
    height: 3,
    borderRadius: 1.5,
    marginHorizontal: 4,
    marginBottom: 6,
  },
  emptyColumn: {
    borderWidth: 1,
    borderStyle: 'dashed',
    paddingVertical: 20,
    paddingHorizontal: 12,
    alignItems: 'center',
  },
  emptyBoard: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  cardOuter: {
    position: 'relative',
  },
  cardOuterLifted: {
    zIndex: 50,
  },
  cardDropLine: {
    position: 'absolute',
    top: -5,
    left: 4,
    right: 4,
    height: 3,
    borderRadius: 1.5,
    zIndex: 15,
  },
  cardDropLineBottom: {
    top: undefined,
    bottom: -5,
  },
  card: {
    padding: 10,
    gap: 6,
  },
  cardLifted: {
    opacity: 0.92,
  },
  makeSubtaskBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    alignSelf: 'flex-start',
    borderWidth: 1,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  cardTop: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  checkboxHitTarget: {
    marginTop: 1,
    flexShrink: 0,
  },
  checkbox: {
    width: 18,
    height: 18,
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
  cardTagsWrap: {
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
  addStageWrap: {
    width: 220,
    padding: 8,
  },
  addStageButton: {
    minHeight: designChromeMetrics.touchTargetMin,
    borderWidth: 1,
    borderStyle: 'dashed',
    paddingHorizontal: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  addStageInner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
});
