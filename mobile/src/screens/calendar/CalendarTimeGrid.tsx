import * as Haptics from 'expo-haptics';
import { Cake, Check, Lock, Repeat } from 'lucide-react-native';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type RefreshControlProps,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { useSharedValue, type SharedValue } from 'react-native-reanimated';

import {
  formatWallDate,
  formatWallTime,
  instantToWallClock,
  parseCivilDate,
  weekdayOfCivilDate,
  type CalendarDateTimePreferences,
} from '@/calendar-primitives';
import { useResponsiveLayout } from '@/layout';
import { TaskCheckMotion, shadowTokenToStyle } from '@/surfaces';
import { surfaceMetrics as allSurfaceMetrics, useTheme } from '@/theme';

import {
  CALENDAR_LONG_PRESS_MIN_DURATION_MS,
  canDragScheduleItem,
  canResizeScheduleItem,
  computeEmptySlotDragRange,
  computeTimedEventDragTarget,
  computeTimedEventResizeTarget,
  formatWallClockAtMinutes,
  isNearExistingEventResizeEdge,
  resolveAllDayTaskDropMinutes,
  resolveLongPressCreateSlot,
  resolveTimedEventDurationMinutes,
  type AllDayTaskDropResolution,
  type ResizeProximityBlock,
} from './CalendarTouchGestures';
import {
  TASK_CHIP_FIXED_HEIGHT,
  formatDualHourRow,
  isAllDayStripItem,
  layoutTimedGridItems,
  sortItemsForDay,
  type DualTimeZoneContext,
  type ProjectedBirthdayItem,
  type ProjectedEventItem,
  type ProjectedScheduleItem,
  type ProjectedTaskItem,
  type TimedGridBlock,
} from './calendar-projection';

/** Vertical height (in pt) of one hour row in the Day / Week / Work week time grid. */
export const HOUR_HEIGHT_PT = 60;

const HOURS = Array.from({ length: 24 }, (_, idx) => idx);
const SHORT_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const PRIMARY_GUTTER_WIDTH = 48;
const SECONDARY_GUTTER_WIDTH = 54;

export interface TimeGridSlotTarget {
  readonly date: string;
  readonly startMinutes: number;
  readonly endMinutes: number;
}

export interface TimeGridDragPreview {
  readonly date: string;
  readonly startMinutes: number;
  readonly endMinutes: number;
  readonly title: string;
  readonly color: string;
  /** Distinguishes opaque elevated drag/resize previews from dashed empty-slot creation previews. */
  readonly mode?: 'drag' | 'resize' | 'create';
}

export interface TimeGridEventDropPayload {
  readonly item: ProjectedEventItem;
  readonly targetDate: string;
  /** Specific civil date of the dragged chip (used for multi-day All-day strip drags). */
  readonly originDate?: string;
  readonly startMinutes?: number;
  readonly endMinutes?: number;
  readonly isAllDayDrop?: boolean;
}

export interface TimeGridEventResizePayload {
  readonly item: ProjectedEventItem;
  readonly date: string;
  readonly startMinutes: number;
  readonly endMinutes: number;
}

export interface TimeGridTaskDropPayload {
  readonly item: ProjectedTaskItem;
  readonly targetDate: string;
  readonly startMinutes?: number | null;
  readonly clearDueTime?: boolean;
}

export interface CalendarTimeGridProps {
  readonly view: 'day' | 'work-week' | 'week';
  readonly days: readonly string[];
  readonly today: string;
  /** Reference clock instant for the current-time indicator line and initial opening scroll. */
  readonly now?: Date;
  readonly items: readonly ProjectedScheduleItem[];
  readonly dualTimeZone: DualTimeZoneContext;
  readonly dateTimePrefs: Partial<CalendarDateTimePreferences>;
  readonly pendingTaskIds?: ReadonlySet<string>;
  readonly selectedItemKey?: string | null;
  readonly refreshControl?: React.ReactElement;
  readonly onOpenDay?: (date: string) => void;
  readonly onSelectEvent?: (item: ProjectedEventItem) => void;
  readonly onSelectTask?: (item: ProjectedTaskItem) => void;
  readonly onSelectBirthday?: (item: ProjectedBirthdayItem) => void;
  readonly onToggleTask?: (item: ProjectedTaskItem, nextDone: boolean) => void;
  /** Touch-editing seam (#1122): long-pressing an empty hourly slot to create an event. */
  readonly onLongPressSlot?: (slot: TimeGridSlotTarget) => void;
  /** Touch-editing seam (#1122): long-pressing a timed event block to drag it. */
  readonly onLongPressEvent?: (item: ProjectedEventItem) => void;
  /** Touch-editing seam (#1122): starting a bottom-edge resize drag on a timed event. */
  readonly onResizeEventStart?: (item: ProjectedEventItem) => void;
  /** Touch-editing seam (#1122): long-pressing a `Tasks calendar` item to drag/snooze it. */
  readonly onLongPressTask?: (item: ProjectedTaskItem) => void;
  /** Called when an event drag completes on a new day/time slot (#1122). */
  readonly onDropEvent?: (payload: TimeGridEventDropPayload) => void;
  /** Called when a bottom-edge resize drag completes on a new end time (#1122). */
  readonly onResizeEventEnd?: (payload: TimeGridEventResizePayload) => void;
  /** Called when a `Tasks calendar` chip drag completes to Snooze it (#1122). */
  readonly onDropTask?: (payload: TimeGridTaskDropPayload) => void;
  /** Notifies parent (`CalendarScreen`) to lock horizontal period swipe while dragging/resizing. */
  readonly onDragActiveChange?: (active: boolean) => void;
  /** Optional ghost preview block rendered while dragging or creating an event (#1122). */
  readonly activeDragPreview?: TimeGridDragPreview | null;
  readonly testID?: string;
}

function triggerDragHaptic(): void {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
}

function writeSV<T>(shared: SharedValue<T>, next: T): void {
  'worklet';
  shared.value = next;
}

type NativeScrollGesture = ReturnType<typeof Gesture.Native>;

interface DraggableTimedEventBlockProps {
  readonly block: TimedGridBlock;
  readonly eventItem: ProjectedEventItem;
  readonly day: string;
  readonly dayIndex: number;
  readonly days: readonly string[];
  readonly columnWidth: number;
  readonly displayTimeZone: string;
  readonly dateTimePrefs: Partial<CalendarDateTimePreferences>;
  readonly isSelected: boolean;
  readonly blockRadius: number;
  readonly blockFillBg: string;
  readonly scrollNativeGesture: NativeScrollGesture;
  readonly onSelectEvent?: (item: ProjectedEventItem) => void;
  readonly onLongPressEvent?: (item: ProjectedEventItem) => void;
  readonly onResizeEventStart?: (item: ProjectedEventItem) => void;
  readonly onDropEvent?: (payload: TimeGridEventDropPayload) => void;
  readonly onResizeEventEnd?: (payload: TimeGridEventResizePayload) => void;
  readonly onPreviewChange: (preview: TimeGridDragPreview | null) => void;
  readonly onActiveDragChange: (active: boolean) => void;
}

const DraggableTimedEventBlock = React.memo(function DraggableTimedEventBlock({
  block,
  eventItem,
  day,
  dayIndex,
  days,
  columnWidth,
  displayTimeZone,
  dateTimePrefs,
  isSelected,
  blockRadius,
  blockFillBg,
  scrollNativeGesture,
  onSelectEvent,
  onLongPressEvent,
  onResizeEventStart,
  onDropEvent,
  onResizeEventEnd,
  onPreviewChange,
  onActiveDragChange,
}: DraggableTimedEventBlockProps) {
  const { theme } = useTheme();
  const { colors, shadows, typography } = theme;
  const [isDraggingThis, setIsDraggingThis] = useState(false);
  const canDrag = canDragScheduleItem(eventItem);
  const canResize = canResizeScheduleItem(eventItem);
  const durationMinutes = useMemo(
    () => resolveTimedEventDurationMinutes(eventItem, displayTimeZone),
    [displayTimeZone, eventItem],
  );

  const resizeGesture = useMemo(() => {
    if (!canResize || !onResizeEventEnd) {
      return null;
    }
    return Gesture.Pan()
      .activeOffsetY([-4, 4])
      .cancelsTouchesInView(true)
      .blocksExternalGesture(scrollNativeGesture)
      .runOnJS(true)
      .withTestId(`calendar-grid-resize-drag-${eventItem.event.id}`)
      .onStart(() => {
        triggerDragHaptic();
        setIsDraggingThis(true);
        onActiveDragChange(true);
        onResizeEventStart?.(eventItem);
        onPreviewChange({
          date: day,
          startMinutes: block.startMinutes,
          endMinutes: block.endMinutes,
          title: eventItem.title,
          color: eventItem.color,
          mode: 'resize',
        });
      })
      .onUpdate((evt) => {
        const target = computeTimedEventResizeTarget({
          date: day,
          startMinutes: block.startMinutes,
          originalEndMinutes: block.endMinutes,
          translationY: evt.translationY,
          hourHeight: HOUR_HEIGHT_PT,
        });
        onPreviewChange({
          date: day,
          startMinutes: target.startMinutes,
          endMinutes: target.endMinutes,
          title: eventItem.title,
          color: eventItem.color,
          mode: 'resize',
        });
      })
      .onEnd((evt, success) => {
        setIsDraggingThis(false);
        onPreviewChange(null);
        onActiveDragChange(false);
        if (!success) {
          return;
        }
        const target = computeTimedEventResizeTarget({
          date: day,
          startMinutes: block.startMinutes,
          originalEndMinutes: block.endMinutes,
          translationY: evt.translationY,
          hourHeight: HOUR_HEIGHT_PT,
        });
        if (target.changed) {
          onResizeEventEnd({
            item: eventItem,
            date: day,
            startMinutes: target.startMinutes,
            endMinutes: target.endMinutes,
          });
        }
      })
      .onFinalize(() => {
        setIsDraggingThis(false);
        onPreviewChange(null);
        onActiveDragChange(false);
      });
  }, [
    block.endMinutes,
    block.startMinutes,
    canResize,
    day,
    eventItem,
    onActiveDragChange,
    onPreviewChange,
    onResizeEventEnd,
    onResizeEventStart,
    scrollNativeGesture,
  ]);

  const dragGesture = useMemo(() => {
    if (!canDrag || !onDropEvent) {
      return null;
    }
    const pan = Gesture.Pan()
      .activateAfterLongPress(CALENDAR_LONG_PRESS_MIN_DURATION_MS)
      .cancelsTouchesInView(true)
      .blocksExternalGesture(scrollNativeGesture)
      .runOnJS(true)
      .withTestId(`calendar-grid-event-drag-${eventItem.event.id}`)
      .onStart(() => {
        triggerDragHaptic();
        setIsDraggingThis(true);
        onActiveDragChange(true);
        onLongPressEvent?.(eventItem);
        onPreviewChange({
          date: day,
          startMinutes: block.startMinutes,
          endMinutes: Math.min(24 * 60, block.startMinutes + durationMinutes),
          title: eventItem.title,
          color: eventItem.color,
          mode: 'drag',
        });
      })
      .onUpdate((evt) => {
        const target = computeTimedEventDragTarget({
          days,
          originDayIndex: dayIndex,
          originStartMinutes: block.startMinutes,
          durationMinutes,
          translationX: evt.translationX,
          translationY: evt.translationY,
          columnWidth,
          hourHeight: HOUR_HEIGHT_PT,
        });
        onPreviewChange({
          date: target.date,
          startMinutes: target.startMinutes,
          endMinutes: target.endMinutes,
          title: eventItem.title,
          color: eventItem.color,
          mode: 'drag',
        });
      })
      .onEnd((evt, success) => {
        setIsDraggingThis(false);
        onPreviewChange(null);
        onActiveDragChange(false);
        if (!success) {
          return;
        }
        const target = computeTimedEventDragTarget({
          days,
          originDayIndex: dayIndex,
          originStartMinutes: block.startMinutes,
          durationMinutes,
          translationX: evt.translationX,
          translationY: evt.translationY,
          columnWidth,
          hourHeight: HOUR_HEIGHT_PT,
        });
        if (target.changed) {
          onDropEvent({
            item: eventItem,
            targetDate: target.date,
            startMinutes: target.startMinutes,
            endMinutes: target.endMinutes,
          });
        }
      })
      .onFinalize(() => {
        setIsDraggingThis(false);
        onPreviewChange(null);
        onActiveDragChange(false);
      });
    if (resizeGesture) {
      pan.requireExternalGestureToFail(resizeGesture);
    }
    return pan;
  }, [
    block.startMinutes,
    canDrag,
    columnWidth,
    day,
    dayIndex,
    days,
    durationMinutes,
    eventItem,
    onActiveDragChange,
    onDropEvent,
    onLongPressEvent,
    onPreviewChange,
    resizeGesture,
    scrollNativeGesture,
  ]);

  const top = (block.startMinutes / 60) * HOUR_HEIGHT_PT;
  const durationHeight = ((block.endMinutes - block.startMinutes) / 60) * HOUR_HEIGHT_PT;
  const widthPct = `${(100 / block.columnCount).toFixed(4).replace(/\.?0+$/, '')}%` as `${number}%`;
  const leftPct = `${((block.column * 100) / block.columnCount).toFixed(4).replace(/\.?0+$/, '')}%` as `${number}%`;
  const startLabel = formatWallTime(eventItem.start, dateTimePrefs);
  const remainingHeight = Math.max(15, 24 * HOUR_HEIGHT_PT - top);
  const blockHeight = Math.min(remainingHeight, Math.max(26, durationHeight));
  const showTimeLine = blockHeight >= 42;
  const resizeGripHeight = Math.min(22, Math.max(12, Math.round(blockHeight * 0.35)));

  const resizeHandleNode =
    canResize && (onResizeEventStart || onResizeEventEnd) ? (
      <Pressable
        testID={`calendar-grid-resize-${eventItem.event.id}`}
        onPress={() => onSelectEvent?.(eventItem)}
        onPressIn={(e) => {
          e?.stopPropagation?.();
          onResizeEventStart?.(eventItem);
        }}
        hitSlop={{ top: 4, bottom: 8, left: 6, right: 6 }}
        accessibilityLabel={`Resize ${eventItem.title}`}
        style={[styles.resizeHandle, { height: resizeGripHeight }]}
      >
        <View style={[styles.resizeHandlePill, { backgroundColor: eventItem.color }]} />
      </Pressable>
    ) : null;

  const content = (
    <Pressable
      testID={`calendar-grid-event-${eventItem.event.id}`}
      delayLongPress={CALENDAR_LONG_PRESS_MIN_DURATION_MS}
      onPress={() => onSelectEvent?.(eventItem)}
      onLongPress={
        !dragGesture && canDrag && onLongPressEvent ? () => onLongPressEvent(eventItem) : undefined
      }
      accessibilityRole="button"
      accessibilityLabel={`${eventItem.title}, ${startLabel}, ${eventItem.calendarName}`}
      style={({ pressed }) => [
        styles.timedBlockOuter,
        {
          top,
          height: blockHeight,
          left: leftPct,
          width: widthPct,
          zIndex: isDraggingThis ? 15 : 2,
          borderRadius: blockRadius,
          // Always use an opaque elevated fill when pressing/dragging (never translucent bgHover).
          backgroundColor: isDraggingThis || pressed ? colors.bgElevated : blockFillBg,
          borderColor: isDraggingThis || isSelected ? colors.accent : colors.borderHairline,
          borderWidth: isDraggingThis || isSelected ? 1.5 : 1,
          borderLeftWidth: 3.5,
          borderLeftColor: eventItem.color,
        },
        isDraggingThis ? shadowTokenToStyle(shadows.shadowOverlay) : null,
      ]}
    >
      <View style={styles.timedBlockClip}>
        <View style={styles.timedBlockHeader}>
          <Text
            numberOfLines={showTimeLine ? 2 : 1}
            style={[typography.caption, styles.timedBlockTitle, { color: colors.textPrimary }]}
          >
            {eventItem.title}
          </Text>
          {eventItem.recurring ? <Repeat size={10} color={colors.textMuted} strokeWidth={2} /> : null}
          {eventItem.readOnly ? <Lock size={10} color={colors.textMuted} strokeWidth={2} /> : null}
        </View>
        {showTimeLine ? (
          <Text numberOfLines={1} style={[styles.timedBlockTime, { color: colors.textSecondary }]}>
            {startLabel}
          </Text>
        ) : null}
      </View>

      {resizeHandleNode && resizeGesture ? (
        <GestureDetector gesture={resizeGesture}>{resizeHandleNode}</GestureDetector>
      ) : (
        resizeHandleNode
      )}
    </Pressable>
  );

  if (dragGesture) {
    return <GestureDetector gesture={dragGesture}>{content}</GestureDetector>;
  }
  return content;
});

interface DraggableTimeGridTaskChipProps {
  readonly taskItem: ProjectedTaskItem;
  readonly variant: 'all-day' | 'timed';
  readonly block?: TimedGridBlock;
  readonly day: string;
  readonly dayIndex: number;
  readonly days: readonly string[];
  readonly columnWidth: number;
  readonly isSelected: boolean;
  readonly canTickTasks: boolean;
  readonly taskPending: boolean;
  readonly blockRadius: number;
  readonly blockFillBg: string;
  readonly scrollNativeGesture: NativeScrollGesture;
  readonly onSelectTask?: (item: ProjectedTaskItem) => void;
  readonly onToggleTask?: (item: ProjectedTaskItem, nextDone: boolean) => void;
  readonly onLongPressTask?: (item: ProjectedTaskItem) => void;
  readonly onDropTask?: (payload: TimeGridTaskDropPayload) => void;
  readonly resolveAllDayTaskDrop: (
    translationY: number,
    absoluteY?: number,
  ) => AllDayTaskDropResolution;
  readonly onPreviewChange: (preview: TimeGridDragPreview | null) => void;
  readonly onActiveDragChange: (active: boolean) => void;
}

const DraggableTimeGridTaskChip = React.memo(function DraggableTimeGridTaskChip({
  taskItem,
  variant,
  block,
  day,
  dayIndex,
  days,
  columnWidth,
  isSelected,
  canTickTasks,
  taskPending,
  blockRadius,
  blockFillBg,
  scrollNativeGesture,
  onSelectTask,
  onToggleTask,
  onLongPressTask,
  onDropTask,
  resolveAllDayTaskDrop,
  onPreviewChange,
  onActiveDragChange,
}: DraggableTimeGridTaskChipProps) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;
  const canDrag = canDragScheduleItem(taskItem);
  const taskColor = taskItem.isOverdue ? colors.statusErr : taskItem.color;
  const originStartMinutes = variant === 'timed' && block ? block.startMinutes : 9 * 60;

  const dragGesture = useMemo(() => {
    if (!canDrag || !onDropTask) {
      return null;
    }
    return Gesture.Pan()
      .activateAfterLongPress(CALENDAR_LONG_PRESS_MIN_DURATION_MS)
      .cancelsTouchesInView(true)
      .blocksExternalGesture(scrollNativeGesture)
      .runOnJS(true)
      .withTestId(`calendar-grid-task-drag-${taskItem.task.ref}`)
      .onStart(() => {
        triggerDragHaptic();
        onActiveDragChange(true);
        onLongPressTask?.(taskItem);
        if (variant === 'timed') {
          onPreviewChange({
            date: day,
            startMinutes: originStartMinutes,
            endMinutes: Math.min(24 * 60, originStartMinutes + 30),
            title: taskItem.title,
            color: taskColor,
          });
        }
      })
      .onUpdate((evt) => {
        if (variant === 'timed') {
          const target = computeTimedEventDragTarget({
            days,
            originDayIndex: dayIndex,
            originStartMinutes,
            durationMinutes: 30,
            translationX: evt.translationX,
            translationY: evt.translationY,
            columnWidth,
            hourHeight: HOUR_HEIGHT_PT,
          });
          onPreviewChange({
            date: target.date,
            startMinutes: target.startMinutes,
            endMinutes: target.endMinutes,
            title: taskItem.title,
            color: taskColor,
          });
          return;
        }
        const resolved = resolveAllDayTaskDrop(evt.translationY, evt.absoluteY);
        if (resolved.droppedInGrid && resolved.startMinutes !== null) {
          const dayOffset =
            days.length > 1 && columnWidth > 0 ? Math.round(evt.translationX / columnWidth) : 0;
          const targetIdx = Math.max(0, Math.min(days.length - 1, dayIndex + dayOffset));
          const targetDate = days[targetIdx] ?? day;
          onPreviewChange({
            date: targetDate,
            startMinutes: resolved.startMinutes,
            endMinutes: Math.min(24 * 60, resolved.startMinutes + 30),
            title: taskItem.title,
            color: taskColor,
          });
        } else {
          onPreviewChange(null);
        }
      })
      .onEnd((evt, success) => {
        onPreviewChange(null);
        onActiveDragChange(false);
        if (!success) {
          return;
        }
        if (variant === 'all-day') {
          const dayOffset =
            days.length > 1 && columnWidth > 0 ? Math.round(evt.translationX / columnWidth) : 0;
          const targetIdx = Math.max(0, Math.min(days.length - 1, dayIndex + dayOffset));
          const targetDate = days[targetIdx] ?? day;
          const resolved = resolveAllDayTaskDrop(evt.translationY, evt.absoluteY);
          if (resolved.droppedInGrid && resolved.startMinutes !== null) {
            onDropTask({
              item: taskItem,
              targetDate,
              startMinutes: resolved.startMinutes,
            });
          } else if (targetDate !== day) {
            onDropTask({
              item: taskItem,
              targetDate,
            });
          }
          return;
        }
        const target = computeTimedEventDragTarget({
          days,
          originDayIndex: dayIndex,
          originStartMinutes,
          durationMinutes: 30,
          translationX: evt.translationX,
          translationY: evt.translationY,
          columnWidth,
          hourHeight: HOUR_HEIGHT_PT,
        });
        if (target.changed) {
          onDropTask({
            item: taskItem,
            targetDate: target.date,
            startMinutes: target.startMinutes,
          });
        }
      })
      .onFinalize(() => {
        onPreviewChange(null);
        onActiveDragChange(false);
      });
  }, [
    canDrag,
    columnWidth,
    day,
    dayIndex,
    days,
    onActiveDragChange,
    onDropTask,
    onLongPressTask,
    onPreviewChange,
    originStartMinutes,
    resolveAllDayTaskDrop,
    scrollNativeGesture,
    taskColor,
    taskItem,
    variant,
  ]);

  const checkboxNode = canTickTasks ? (
    <Pressable
      testID={`calendar-grid-task-check-${taskItem.task.ref}`}
      disabled={taskPending}
      onPress={() => onToggleTask?.(taskItem, !taskItem.isCompletedToday)}
      hitSlop={6}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: taskItem.isCompletedToday, disabled: taskPending }}
      accessibilityLabel={
        taskItem.isCompletedToday
          ? `Mark ${taskItem.title} not done`
          : `Complete ${taskItem.title}`
      }
    >
      <TaskCheckMotion
        checked={taskItem.isCompletedToday}
        ringColor={colors.accent}
        ringSize={22}
        testID={`calendar-grid-task-motion-${taskItem.task.ref}`}
      >
        <View
          style={[
            styles.taskCheckbox,
            {
              borderColor: taskItem.isCompletedToday ? colors.accent : taskColor,
              backgroundColor: taskItem.isCompletedToday ? colors.accent : 'transparent',
              borderRadius: radii.xs,
            },
          ]}
        >
          {taskItem.isCompletedToday ? (
            <Check size={11} color={colors.accentFg} strokeWidth={2.5} />
          ) : null}
        </View>
      </TaskCheckMotion>
    </Pressable>
  ) : null;

  const openPressable = (
    <Pressable
      testID={`calendar-grid-task-open-${taskItem.task.ref}`}
      delayLongPress={CALENDAR_LONG_PRESS_MIN_DURATION_MS}
      onPress={() => onSelectTask?.(taskItem)}
      onLongPress={
        !dragGesture && canDrag && onLongPressTask ? () => onLongPressTask(taskItem) : undefined
      }
      accessibilityRole="button"
      accessibilityLabel={`${taskItem.title}, Tasks calendar`}
      style={variant === 'all-day' ? styles.allDayChipPress : styles.timedTaskOpen}
    >
      <Text
        numberOfLines={1}
        style={[
          typography.caption,
          variant === 'all-day' ? styles.allDayChipText : styles.timedBlockTitle,
          {
            color: taskItem.isOverdue
              ? colors.statusErr
              : taskItem.isCompletedToday
                ? colors.textMuted
                : colors.textPrimary,
            textDecorationLine: taskItem.isCompletedToday ? 'line-through' : 'none',
          },
        ]}
      >
        {taskItem.title}
      </Text>
      {variant === 'all-day' && taskItem.hasRecurrence ? (
        <Repeat size={10} color={colors.textMuted} strokeWidth={2} />
      ) : null}
    </Pressable>
  );

  const openNode = dragGesture ? (
    <GestureDetector gesture={dragGesture}>{openPressable}</GestureDetector>
  ) : (
    openPressable
  );

  if (variant === 'all-day') {
    return (
      <View
        testID={`calendar-grid-task-chip-${taskItem.task.ref}`}
        style={[
          styles.allDayTaskChip,
          {
            height: TASK_CHIP_FIXED_HEIGHT,
            borderRadius: blockRadius,
            backgroundColor: blockFillBg,
            borderColor: isSelected ? colors.accent : colors.borderHairline,
            borderLeftColor: taskColor,
          },
        ]}
      >
        {checkboxNode}
        {openNode}
      </View>
    );
  }

  const top = block ? (block.startMinutes / 60) * HOUR_HEIGHT_PT : 0;
  const widthPct = block
    ? (`${(100 / block.columnCount).toFixed(4).replace(/\.?0+$/, '')}%` as `${number}%`)
    : ('100%' as const);
  const leftPct = block
    ? (`${((block.column * 100) / block.columnCount).toFixed(4).replace(/\.?0+$/, '')}%` as `${number}%`)
    : ('0%' as const);

  return (
    <View
      testID={`calendar-grid-task-chip-${taskItem.task.ref}`}
      style={[
        styles.timedBlock,
        styles.timedTaskBlock,
        {
          top,
          height: TASK_CHIP_FIXED_HEIGHT,
          left: leftPct,
          width: widthPct,
          borderRadius: blockRadius,
          backgroundColor: blockFillBg,
          borderColor: isSelected ? colors.accent : colors.borderHairline,
          borderLeftColor: taskColor,
        },
      ]}
    >
      {checkboxNode}
      {openNode}
    </View>
  );
});

interface DraggableAllDayEventChipProps {
  readonly eventItem: ProjectedEventItem;
  readonly day: string;
  readonly dayIndex: number;
  readonly days: readonly string[];
  readonly columnWidth: number;
  readonly isSelected: boolean;
  readonly blockRadius: number;
  readonly blockFillBg: string;
  readonly scrollNativeGesture: NativeScrollGesture;
  readonly onSelectEvent?: (item: ProjectedEventItem) => void;
  readonly onLongPressEvent?: (item: ProjectedEventItem) => void;
  readonly onDropEvent?: (payload: TimeGridEventDropPayload) => void;
  readonly onActiveDragChange: (active: boolean) => void;
}

const DraggableAllDayEventChip = React.memo(function DraggableAllDayEventChip({
  eventItem,
  day,
  dayIndex,
  days,
  columnWidth,
  isSelected,
  blockRadius,
  blockFillBg,
  scrollNativeGesture,
  onSelectEvent,
  onLongPressEvent,
  onDropEvent,
  onActiveDragChange,
}: DraggableAllDayEventChipProps) {
  const { theme } = useTheme();
  const { colors, typography } = theme;
  const canDrag = canDragScheduleItem(eventItem);

  const dragGesture = useMemo(() => {
    if (!canDrag || !onDropEvent || days.length <= 1) {
      return null;
    }
    return Gesture.Pan()
      .activateAfterLongPress(CALENDAR_LONG_PRESS_MIN_DURATION_MS)
      .cancelsTouchesInView(true)
      .blocksExternalGesture(scrollNativeGesture)
      .runOnJS(true)
      .withTestId(`calendar-grid-event-drag-${eventItem.event.id}`)
      .onStart(() => {
        triggerDragHaptic();
        onActiveDragChange(true);
        onLongPressEvent?.(eventItem);
      })
      .onEnd((evt, success) => {
        onActiveDragChange(false);
        if (!success) return;
        const dayOffset = columnWidth > 0 ? Math.round(evt.translationX / columnWidth) : 0;
        const targetIdx = Math.max(0, Math.min(days.length - 1, dayIndex + dayOffset));
        const targetDate = days[targetIdx] ?? day;
        if (targetDate !== day) {
          onDropEvent({
            item: eventItem,
            targetDate,
            originDate: day,
            isAllDayDrop: true,
          });
        }
      })
      .onFinalize(() => {
        onActiveDragChange(false);
      });
  }, [
    canDrag,
    columnWidth,
    day,
    dayIndex,
    days,
    eventItem,
    onActiveDragChange,
    onDropEvent,
    onLongPressEvent,
    scrollNativeGesture,
  ]);

  const chip = (
    <Pressable
      testID={`calendar-grid-event-${eventItem.event.id}`}
      delayLongPress={CALENDAR_LONG_PRESS_MIN_DURATION_MS}
      onPress={() => onSelectEvent?.(eventItem)}
      onLongPress={
        !dragGesture && canDrag && onLongPressEvent ? () => onLongPressEvent(eventItem) : undefined
      }
      accessibilityRole="button"
      accessibilityLabel={`${eventItem.title}, All day, ${eventItem.calendarName}`}
      style={({ pressed }) => [
        styles.allDayChip,
        {
          borderRadius: blockRadius,
          backgroundColor: pressed ? colors.bgElevated : blockFillBg,
          borderColor: isSelected ? colors.accent : colors.borderHairline,
          borderLeftColor: eventItem.color,
        },
      ]}
    >
      <Text
        numberOfLines={1}
        style={[typography.caption, styles.allDayChipText, { color: colors.textPrimary }]}
      >
        {eventItem.title}
      </Text>
      {eventItem.readOnly ? <Lock size={10} color={colors.textMuted} strokeWidth={2} /> : null}
    </Pressable>
  );

  if (dragGesture) {
    return <GestureDetector gesture={dragGesture}>{chip}</GestureDetector>;
  }
  return chip;
});

interface DayColumnEmptySlotLayerProps {
  readonly day: string;
  readonly blocks: readonly TimedGridBlock[];
  readonly scrollNativeGesture: NativeScrollGesture;
  readonly isAnyDragActiveRef: React.RefObject<boolean>;
  readonly onLongPressSlot?: (slot: TimeGridSlotTarget) => void;
  readonly onPreviewChange: (preview: TimeGridDragPreview | null) => void;
  readonly onActiveDragChange: (active: boolean) => void;
}

const DayColumnEmptySlotLayer = React.memo(function DayColumnEmptySlotLayer({
  day,
  blocks,
  scrollNativeGesture,
  isAnyDragActiveRef,
  onLongPressSlot,
  onPreviewChange,
  onActiveDragChange,
}: DayColumnEmptySlotLayerProps) {
  const { theme } = useTheme();
  const { colors } = theme;

  const proximityBlocks = useMemo<readonly ResizeProximityBlock[]>(
    () =>
      blocks.map((b) => ({
        startMinutes: b.startMinutes,
        endMinutes: b.endMinutes,
        resizable: canResizeScheduleItem(b.item),
      })),
    [blocks],
  );

  const activeAnchorYSV = useSharedValue<number | null>(null);

  const emptySlotGesture = useMemo(() => {
    if (!onLongPressSlot) {
      return null;
    }
    return Gesture.Pan()
      .activateAfterLongPress(CALENDAR_LONG_PRESS_MIN_DURATION_MS)
      .cancelsTouchesInView(true)
      .blocksExternalGesture(scrollNativeGesture)
      .runOnJS(true)
      .withTestId(`calendar-grid-empty-slot-drag-${day}`)
      .onTouchesDown((evt, stateManager) => {
        const touchY = evt.allTouches?.[0]?.y;
        if (
          typeof touchY === 'number' &&
          Number.isFinite(touchY) &&
          isNearExistingEventResizeEdge({
            y: touchY,
            blocks: proximityBlocks,
            hourHeight: HOUR_HEIGHT_PT,
          })
        ) {
          // Fail immediately so blocked touches never freeze scrolling or contend with event gestures.
          stateManager.fail();
        }
      })
      .onStart((evt) => {
        const y = typeof evt.y === 'number' && Number.isFinite(evt.y) ? evt.y : 0;
        if (
          isNearExistingEventResizeEdge({
            y,
            blocks: proximityBlocks,
            hourHeight: HOUR_HEIGHT_PT,
          })
        ) {
          writeSV(activeAnchorYSV, null);
          return;
        }
        writeSV(activeAnchorYSV, y);
        triggerDragHaptic();
        onActiveDragChange(true);
        const range = computeEmptySlotDragRange({
          date: day,
          anchorY: y,
          translationY: 0,
          hourHeight: HOUR_HEIGHT_PT,
        });
        onPreviewChange({
          date: day,
          startMinutes: range.startMinutes,
          endMinutes: range.endMinutes,
          title: 'New event',
          color: colors.accent,
          mode: 'create',
        });
      })
      .onUpdate((evt) => {
        const anchorY = activeAnchorYSV.value;
        if (anchorY === null) {
          return;
        }
        const range = computeEmptySlotDragRange({
          date: day,
          anchorY,
          translationY: evt.translationY,
          hourHeight: HOUR_HEIGHT_PT,
        });
        onPreviewChange({
          date: day,
          startMinutes: range.startMinutes,
          endMinutes: range.endMinutes,
          title: 'New event',
          color: colors.accent,
          mode: 'create',
        });
      })
      .onEnd((evt, success) => {
        const anchorY = activeAnchorYSV.value;
        writeSV(activeAnchorYSV, null);
        if (anchorY === null) {
          return;
        }
        onPreviewChange(null);
        onActiveDragChange(false);
        if (!success) {
          return;
        }
        const range = computeEmptySlotDragRange({
          date: day,
          anchorY,
          translationY: evt.translationY,
          hourHeight: HOUR_HEIGHT_PT,
        });
        onLongPressSlot(range);
      })
      .onFinalize(() => {
        if (activeAnchorYSV.value !== null) {
          writeSV(activeAnchorYSV, null);
          onPreviewChange(null);
          onActiveDragChange(false);
        }
      });
  }, [
    activeAnchorYSV,
    colors.accent,
    day,
    onActiveDragChange,
    onLongPressSlot,
    onPreviewChange,
    proximityBlocks,
    scrollNativeGesture,
  ]);

  // Pressable.onLongPress is retained as a VoiceOver / accessibility fallback when RNGH pan is bypassed.
  const slotsNode = (
    <View style={styles.emptySlotsLayer}>
      {HOURS.map((hour) => (
        <Pressable
          key={hour}
          testID={`calendar-grid-slot-${day}-${hour}`}
          delayLongPress={CALENDAR_LONG_PRESS_MIN_DURATION_MS + 150}
          onLongPress={
            onLongPressSlot
              ? (evt: GestureResponderEvent) => {
                  if (isAnyDragActiveRef.current) {
                    return;
                  }
                  const rawLocalY = evt?.nativeEvent?.locationY;
                  const localY =
                    typeof rawLocalY === 'number' && Number.isFinite(rawLocalY) && rawLocalY > 0
                      ? rawLocalY
                      : 0;
                  const slotY = hour * HOUR_HEIGHT_PT + localY;
                  if (
                    isNearExistingEventResizeEdge({
                      y: slotY,
                      blocks: proximityBlocks,
                      hourHeight: HOUR_HEIGHT_PT,
                    })
                  ) {
                    return;
                  }
                  const slot = resolveLongPressCreateSlot({
                    date: day,
                    y: slotY,
                    hourHeight: HOUR_HEIGHT_PT,
                    snapMinutes: 15,
                    defaultDurationMinutes: 60,
                  });
                  onLongPressSlot(slot);
                }
              : undefined
          }
          accessibilityLabel={`${day} hour ${hour}`}
          style={[
            styles.hourSlot,
            {
              height: HOUR_HEIGHT_PT,
              borderTopColor: colors.borderHairline,
            },
          ]}
        />
      ))}
    </View>
  );

  if (emptySlotGesture) {
    return <GestureDetector gesture={emptySlotGesture}>{slotsNode}</GestureDetector>;
  }
  return slotsNode;
});

function nowMinutesInZone(now: Date, zone: string): number {
  const wall = instantToWallClock(now, zone);
  const hour = Number(wall.slice(11, 13));
  const minute = Number(wall.slice(14, 16));
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) {
    return 9 * 60;
  }
  return Math.max(0, Math.min(24 * 60, hour * 60 + minute));
}

function dayHeaderParts(day: string): { readonly weekday: string; readonly dayNumber: string } {
  const dow = weekdayOfCivilDate(day);
  const parsed = parseCivilDate(day);
  return {
    weekday: dow >= 0 ? (SHORT_WEEKDAYS[dow] ?? '') : '',
    dayNumber: parsed ? String(parsed.day) : day.slice(8, 10),
  };
}

/**
 * Virtual-friendly 24-hour time grid for Day, tablet Work week, tablet Week,
 * and sideways phone Week (`shortSide < 600pt && width > height`):
 * - Overlap column layout for concurrent timed events & timed `Tasks calendar` items
 * - All-day / multi-day / Birthdays / `Tasks calendar` strip (with in-place checkboxes in Day)
 * - Dual time-zone second hour-label column via `formatDualHourRow` (preserving fractional zones)
 * - Current-time indicator line on today's column
 * - Clean touch-editing prop seams (`onLongPressSlot`, `onLongPressEvent`, `onResizeEventStart`,
 *   `onLongPressTask`, `activeDragPreview`) ready for #1122
 */
function CalendarTimeGridInner({
  view,
  days,
  today,
  now,
  items,
  dualTimeZone,
  dateTimePrefs,
  pendingTaskIds,
  selectedItemKey,
  refreshControl,
  onOpenDay,
  onSelectEvent,
  onSelectTask,
  onSelectBirthday,
  onToggleTask,
  onLongPressSlot,
  onLongPressEvent,
  onResizeEventStart,
  onLongPressTask,
  onDropEvent,
  onResizeEventEnd,
  onDropTask,
  onDragActiveChange,
  activeDragPreview,
  testID,
}: CalendarTimeGridProps) {
  const layout = useResponsiveLayout();
  const { theme, surface } = useTheme();
  const { colors, radii, shadows, typography } = theme;

  const [internalDragPreview, setInternalDragPreview] = useState<TimeGridDragPreview | null>(null);
  const [isInternalDragActive, setIsInternalDragActive] = useState(false);
  const isInternalDragActiveRef = useRef(false);
  const [columnsRowWidth, setColumnsRowWidth] = useState(0);

  const scrollNativeGesture = useMemo(
    () => Gesture.Native().withTestId('calendar-time-grid-scroll-native'),
    [],
  );

  const handleActiveDragChange = useCallback(
    (active: boolean) => {
      isInternalDragActiveRef.current = active;
      setIsInternalDragActive(active);
      onDragActiveChange?.(active);
    },
    [onDragActiveChange],
  );

  const handleColumnsLayout = useCallback((event: LayoutChangeEvent) => {
    const width = event.nativeEvent.layout.width;
    if (width > 0) {
      setColumnsRowWidth(width);
    }
  }, []);

  const effectiveDragPreview = activeDragPreview ?? internalDragPreview;
  const effectiveColumnWidth = useMemo(() => {
    const fallbackTotal = Math.max(240, layout.windowWidth - PRIMARY_GUTTER_WIDTH);
    const total = columnsRowWidth > 0 ? columnsRowWidth : fallbackTotal;
    return days.length > 0 ? total / days.length : total;
  }, [columnsRowWidth, days.length, layout.windowWidth]);

  const effectiveSurface = layout.isPhone ? 'phone' : surface;
  const metrics = allSurfaceMetrics[effectiveSurface];
  const isCardSurface = metrics.itemUsesCard;
  const isFlatSurface = effectiveSurface === 'flat';
  const isDayView = view === 'day';
  const canTickTasks = isDayView && Boolean(onToggleTask);

  const resolvedTestID = testID ?? (isDayView ? 'calendar-day-view' : 'calendar-week-view');
  const gutterWidth = dualTimeZone.isDual
    ? PRIMARY_GUTTER_WIDTH + SECONDARY_GUTTER_WIDTH
    : PRIMARY_GUTTER_WIDTH;
  const anchorDay = days[0] ?? today;
  const currentMinutes = useMemo(
    () => nowMinutesInZone(now ?? new Date(), dualTimeZone.deviceZone),
    [dualTimeZone.deviceZone, now],
  );

  const initialScrollY = useMemo(() => {
    const openingHour = Math.min(18, Math.max(7, Math.floor(currentMinutes / 60) - 1));
    return openingHour * HOUR_HEIGHT_PT;
  }, [currentMinutes]);

  const scrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const scrollContainerRef = useRef<React.ComponentRef<typeof View>>(null);
  const didInitialScrollRef = useRef(false);
  const scrollOffsetYRef = useRef(0);
  const allDayStripHeightRef = useRef(36);
  const gridViewportTopRef = useRef<number | null>(null);

  const handleGridScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    scrollOffsetYRef.current = Math.max(0, event.nativeEvent.contentOffset.y);
  }, []);

  const handleAllDayStripLayout = useCallback((event: LayoutChangeEvent) => {
    const h = event.nativeEvent.layout.height;
    if (h > 0) {
      allDayStripHeightRef.current = h;
    }
  }, []);

  const measureGridViewportTop = useCallback(() => {
    const node = scrollContainerRef.current as unknown as {
      measureInWindow?: (cb: (x: number, y: number, w: number, h: number) => void) => void;
    } | null;
    if (typeof node?.measureInWindow === 'function') {
      node.measureInWindow((_x, y) => {
        if (typeof y === 'number' && Number.isFinite(y)) {
          gridViewportTopRef.current = y;
        }
      });
    }
  }, []);

  const resolveAllDayTaskDrop = useCallback(
    (translationY: number, absoluteY?: number) =>
      resolveAllDayTaskDropMinutes({
        translationY,
        absoluteY,
        gridViewportTop: gridViewportTopRef.current,
        scrollOffsetY: scrollOffsetYRef.current,
        allDayStripOffset: Math.max(20, allDayStripHeightRef.current / 2),
        hourHeight: HOUR_HEIGHT_PT,
      }),
    [],
  );

  const hourLabels = useMemo(
    () =>
      HOURS.map((hour) => ({
        hour,
        ...formatDualHourRow(anchorDay, hour, dualTimeZone, dateTimePrefs),
      })),
    [anchorDay, dateTimePrefs, dualTimeZone],
  );

  const allDayByDay = useMemo(() => {
    const map = new Map<string, readonly ProjectedScheduleItem[]>();
    let hasAny = false;
    for (const day of days) {
      const stripItems = sortItemsForDay(
        items.filter(
          (item) => isAllDayStripItem(item) && item.firstDay <= day && item.lastDay >= day,
        ),
      );
      if (stripItems.length > 0) {
        hasAny = true;
      }
      map.set(day, stripItems);
    }
    return { map, hasAny };
  }, [days, items]);

  const timedBlocksByDay = useMemo(() => {
    const map = new Map<string, ReturnType<typeof layoutTimedGridItems>>();
    for (const day of days) {
      map.set(day, layoutTimedGridItems(items, day));
    }
    return map;
  }, [days, items]);

  const blockRadius = layout.isPhone ? 4 : isCardSurface ? radii.sm : isFlatSurface ? 2 : radii.xs;
  const blockFillBg = isCardSurface ? colors.bgElevated : colors.bgSubtle;

  return (
    <View
      testID={resolvedTestID}
      style={[
        styles.root,
        { backgroundColor: isCardSurface ? colors.bgSubtle : colors.bgCanvas },
      ]}
    >
      {/* Sticky day column headers + dual-timezone gutter labels */}
      <View
        testID="calendar-time-grid-header"
        style={[
          styles.headerRow,
          {
            backgroundColor: colors.bgCanvas,
            borderBottomColor: colors.borderHairline,
          },
        ]}
      >
        <View style={[styles.gutterHeader, { width: gutterWidth }]}>
          {dualTimeZone.isDual ? (
            <View style={styles.dualGutterHeader}>
              <Text
                testID="calendar-time-grid-tz-secondary"
                numberOfLines={1}
                style={[styles.tzHeaderLabel, { color: colors.textMuted, width: SECONDARY_GUTTER_WIDTH }]}
              >
                {dualTimeZone.settingsAbbreviation}
              </Text>
              <Text
                testID="calendar-time-grid-tz-primary"
                numberOfLines={1}
                style={[styles.tzHeaderLabel, { color: colors.textSecondary, width: PRIMARY_GUTTER_WIDTH }]}
              >
                {dualTimeZone.deviceAbbreviation}
              </Text>
            </View>
          ) : (
            <Text
              testID="calendar-time-grid-tz-primary"
              numberOfLines={1}
              style={[styles.tzHeaderLabel, { color: colors.textMuted }]}
            >
              {dualTimeZone.deviceAbbreviation}
            </Text>
          )}
        </View>

        <View style={styles.daysHeaderColumns}>
          {days.map((day) => {
            const { weekday, dayNumber } = dayHeaderParts(day);
            const isToday = day === today;
            return (
              <Pressable
                key={day}
                testID={`calendar-grid-day-header-${day}`}
                disabled={isDayView || !onOpenDay}
                onPress={() => onOpenDay?.(day)}
                accessibilityRole={isDayView ? 'header' : 'button'}
                accessibilityLabel={`${weekday} ${dayNumber}${isToday ? ', Today' : ''}`}
                style={({ pressed }) => [
                  styles.dayHeaderCell,
                  { borderLeftColor: colors.borderHairline },
                  pressed && !isDayView && { backgroundColor: colors.bgHover },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    typography.caption,
                    styles.dayWeekdayText,
                    { color: isToday ? colors.accentText : colors.textSecondary },
                  ]}
                >
                  {weekday}
                </Text>
                <View
                  style={[
                    styles.dayNumberBadge,
                    isToday && { backgroundColor: colors.accent },
                  ]}
                >
                  <Text
                    style={[
                      typography.secondary,
                      styles.dayNumberText,
                      { color: isToday ? colors.accentFg : colors.textPrimary },
                    ]}
                  >
                    {dayNumber}
                  </Text>
                </View>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* All-day, multi-day, Birthdays, and all-day Tasks calendar strip */}
      {allDayByDay.hasAny ? (
        <View
          testID="calendar-time-grid-allday-strip"
          onLayout={handleAllDayStripLayout}
          style={[
            styles.allDayStrip,
            {
              backgroundColor: colors.bgCanvas,
              borderBottomColor: colors.borderHairline,
            },
          ]}
        >
          <View style={[styles.allDayGutter, { width: gutterWidth }]}>
            <Text style={[styles.allDayGutterLabel, { color: colors.textMuted }]}>
              All day
            </Text>
          </View>
          <View style={styles.allDayColumns}>
            {days.map((day, dayIndex) => {
              const stripItems = allDayByDay.map.get(day) ?? [];
              return (
                <View
                  key={day}
                  testID={`calendar-grid-allday-col-${day}`}
                  style={[styles.allDayCol, { borderLeftColor: colors.borderHairline }]}
                >
                  {stripItems.map((item) => {
                    const isSelected = selectedItemKey === item.key;
                    if (item.kind === 'task') {
                      const taskPending = Boolean(pendingTaskIds?.has(item.task.id));
                      return (
                        <DraggableTimeGridTaskChip
                          key={item.key}
                          taskItem={item}
                          variant="all-day"
                          day={day}
                          dayIndex={dayIndex}
                          days={days}
                          columnWidth={effectiveColumnWidth}
                          isSelected={isSelected}
                          canTickTasks={canTickTasks}
                          taskPending={taskPending}
                          blockRadius={blockRadius}
                          blockFillBg={blockFillBg}
                          scrollNativeGesture={scrollNativeGesture}
                          onSelectTask={onSelectTask}
                          onToggleTask={onToggleTask}
                          onLongPressTask={onLongPressTask}
                          onDropTask={onDropTask}
                          resolveAllDayTaskDrop={resolveAllDayTaskDrop}
                          onPreviewChange={setInternalDragPreview}
                          onActiveDragChange={handleActiveDragChange}
                        />
                      );
                    }

                    if (item.kind === 'birthday') {
                      return (
                        <Pressable
                          key={item.key}
                          testID={`calendar-grid-birthday-${item.contactId}`}
                          onPress={() => onSelectBirthday?.(item)}
                          accessibilityRole="button"
                          accessibilityLabel={`${item.title}, Birthdays, read only`}
                          style={({ pressed }) => [
                            styles.allDayChip,
                            {
                              borderRadius: blockRadius,
                              backgroundColor: pressed ? colors.bgHover : blockFillBg,
                              borderColor: isSelected ? colors.accent : colors.borderHairline,
                              borderLeftColor: item.color,
                            },
                          ]}
                        >
                          <Cake size={11} color={item.color} strokeWidth={2} />
                          <Text
                            numberOfLines={1}
                            style={[typography.caption, styles.allDayChipText, { color: colors.textPrimary }]}
                          >
                            {item.title}
                          </Text>
                          <Lock size={10} color={colors.textMuted} strokeWidth={2} />
                        </Pressable>
                      );
                    }

                    return (
                      <DraggableAllDayEventChip
                        key={item.key}
                        eventItem={item}
                        day={day}
                        dayIndex={dayIndex}
                        days={days}
                        columnWidth={effectiveColumnWidth}
                        isSelected={isSelected}
                        blockRadius={blockRadius}
                        blockFillBg={blockFillBg}
                        scrollNativeGesture={scrollNativeGesture}
                        onSelectEvent={onSelectEvent}
                        onLongPressEvent={onLongPressEvent}
                        onDropEvent={onDropEvent}
                        onActiveDragChange={handleActiveDragChange}
                      />
                    );
                  })}
                </View>
              );
            })}
          </View>
        </View>
      ) : null}

      {/* Scrollable 24-hour time grid (RNGH ScrollView coordinated with drag/resize/create gestures) */}
      <View
        ref={scrollContainerRef}
        onLayout={measureGridViewportTop}
        style={styles.gridScrollContainer}
      >
        <GestureDetector gesture={scrollNativeGesture}>
          <ScrollView
            ref={scrollRef}
            testID="calendar-time-grid"
            scrollEnabled={!isInternalDragActive}
            onScroll={handleGridScroll}
            scrollEventThrottle={16}
            refreshControl={refreshControl as React.ReactElement<RefreshControlProps> | undefined}
            onLayout={() => {
              if (!didInitialScrollRef.current) {
                didInitialScrollRef.current = true;
                scrollOffsetYRef.current = initialScrollY;
                scrollRef.current?.scrollTo({ y: initialScrollY, animated: false });
              }
            }}
            contentContainerStyle={{ height: 24 * HOUR_HEIGHT_PT }}
          >
        <View style={[styles.gridCanvas, { height: 24 * HOUR_HEIGHT_PT }]}>
          {/* Dual time-zone secondary hour-label column (only when device zone != calendar_timezone) */}
          {dualTimeZone.isDual ? (
            <View
              testID="calendar-time-grid-secondary-gutter"
              style={[
                styles.hourGutter,
                {
                  width: SECONDARY_GUTTER_WIDTH,
                  borderRightColor: colors.borderHairline,
                  borderRightWidth: StyleSheet.hairlineWidth,
                  backgroundColor: colors.bgSubtle,
                },
              ]}
            >
              {hourLabels.map(({ hour, secondaryLabel }) => (
                <View key={hour} style={[styles.hourLabelCell, { height: HOUR_HEIGHT_PT }]}>
                  <Text
                    testID={`calendar-time-grid-secondary-hour-${hour}`}
                    numberOfLines={1}
                    style={[styles.hourLabelText, { color: colors.textMuted }]}
                  >
                    {secondaryLabel ?? ''}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {/* Primary device-local hour-label column */}
          <View
            testID="calendar-time-grid-primary-gutter"
            style={[
              styles.hourGutter,
              {
                width: PRIMARY_GUTTER_WIDTH,
                backgroundColor: colors.bgCanvas,
              },
            ]}
          >
            {hourLabels.map(({ hour, primaryLabel }) => (
              <View key={hour} style={[styles.hourLabelCell, { height: HOUR_HEIGHT_PT }]}>
                <Text
                  testID={`calendar-time-grid-primary-hour-${hour}`}
                  numberOfLines={1}
                  style={[styles.hourLabelText, { color: colors.textSecondary }]}
                >
                  {primaryLabel}
                </Text>
              </View>
            ))}
          </View>

          {/* Day columns */}
          <View style={styles.dayColumnsRow} onLayout={handleColumnsLayout}>
            {days.map((day, dayIndex) => {
              const blocks = timedBlocksByDay.get(day) ?? [];
              const isToday = day === today;
              const previewForDay =
                effectiveDragPreview &&
                (effectiveDragPreview.date === day ||
                  (days.length === 1 && effectiveDragPreview.mode !== 'create'))
                  ? effectiveDragPreview
                  : null;
              const isCrossDaySingleDayPreview =
                Boolean(previewForDay) && days.length === 1 && previewForDay!.date !== day;

              return (
                <View
                  key={day}
                  testID={`calendar-grid-column-${day}`}
                  style={[
                    styles.dayColumn,
                    {
                      borderLeftColor: colors.borderHairline,
                      backgroundColor: isCardSurface ? colors.bgSubtle : colors.bgCanvas,
                    },
                  ]}
                >
                  {/* 24 hourly slots with empty-slot long-press-and-drag + resize-edge proximity guard */}
                  <DayColumnEmptySlotLayer
                    day={day}
                    blocks={blocks}
                    scrollNativeGesture={scrollNativeGesture}
                    isAnyDragActiveRef={isInternalDragActiveRef}
                    onLongPressSlot={onLongPressSlot}
                    onPreviewChange={setInternalDragPreview}
                    onActiveDragChange={handleActiveDragChange}
                  />

                  {/* Positioned overlapping timed events & timed tasks */}
                  {blocks.map((block) => {
                    const isSelected = selectedItemKey === block.item.key;

                    if (block.item.kind === 'task') {
                      const taskItem = block.item;
                      const taskPending = Boolean(pendingTaskIds?.has(taskItem.task.id));
                      return (
                        <DraggableTimeGridTaskChip
                          key={taskItem.key}
                          taskItem={taskItem}
                          variant="timed"
                          block={block}
                          day={day}
                          dayIndex={dayIndex}
                          days={days}
                          columnWidth={effectiveColumnWidth}
                          isSelected={isSelected}
                          canTickTasks={canTickTasks}
                          taskPending={taskPending}
                          blockRadius={blockRadius}
                          blockFillBg={blockFillBg}
                          scrollNativeGesture={scrollNativeGesture}
                          onSelectTask={onSelectTask}
                          onToggleTask={onToggleTask}
                          onLongPressTask={onLongPressTask}
                          onDropTask={onDropTask}
                          resolveAllDayTaskDrop={resolveAllDayTaskDrop}
                          onPreviewChange={setInternalDragPreview}
                          onActiveDragChange={handleActiveDragChange}
                        />
                      );
                    }

                    return (
                      <DraggableTimedEventBlock
                        key={block.item.key}
                        block={block}
                        eventItem={block.item}
                        day={day}
                        dayIndex={dayIndex}
                        days={days}
                        columnWidth={effectiveColumnWidth}
                        displayTimeZone={dualTimeZone.deviceZone}
                        dateTimePrefs={dateTimePrefs}
                        isSelected={isSelected}
                        blockRadius={blockRadius}
                        blockFillBg={blockFillBg}
                        scrollNativeGesture={scrollNativeGesture}
                        onSelectEvent={onSelectEvent}
                        onLongPressEvent={onLongPressEvent}
                        onResizeEventStart={onResizeEventStart}
                        onDropEvent={onDropEvent}
                        onResizeEventEnd={onResizeEventEnd}
                        onPreviewChange={setInternalDragPreview}
                        onActiveDragChange={handleActiveDragChange}
                      />
                    );
                  })}

                  {/* Active drag/resize opaque elevated preview OR empty-slot dashed creation preview */}
                  {previewForDay ? (
                    previewForDay.mode === 'create' ? (
                      <View
                        testID="calendar-grid-create-preview"
                        pointerEvents="none"
                        style={[
                          styles.createPreview,
                          {
                            top: (previewForDay.startMinutes / 60) * HOUR_HEIGHT_PT,
                            height: Math.max(
                              26,
                              ((previewForDay.endMinutes - previewForDay.startMinutes) / 60) *
                                HOUR_HEIGHT_PT,
                            ),
                            borderRadius: blockRadius,
                            borderColor: colors.accent,
                            backgroundColor: colors.selectionBg,
                          },
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}
                        >
                          {previewForDay.title || 'New event'}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={[styles.timedBlockTime, { color: colors.accentText }]}
                        >
                          {`${formatWallTime(
                            formatWallClockAtMinutes(previewForDay.date, previewForDay.startMinutes),
                            dateTimePrefs,
                          )} – ${formatWallTime(
                            formatWallClockAtMinutes(previewForDay.date, previewForDay.endMinutes),
                            dateTimePrefs,
                          )}`}
                        </Text>
                      </View>
                    ) : (
                      <View
                        testID="calendar-grid-drag-preview"
                        pointerEvents="none"
                        style={[
                          styles.dragPreview,
                          {
                            top: (previewForDay.startMinutes / 60) * HOUR_HEIGHT_PT,
                            height: Math.max(
                              26,
                              ((previewForDay.endMinutes - previewForDay.startMinutes) / 60) *
                                HOUR_HEIGHT_PT,
                            ),
                            borderRadius: blockRadius,
                            borderColor: colors.accent,
                            borderLeftColor: previewForDay.color,
                            backgroundColor: colors.bgElevated,
                          },
                          shadowTokenToStyle(shadows.shadowOverlay),
                        ]}
                      >
                        <Text
                          numberOfLines={1}
                          style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}
                        >
                          {previewForDay.title || 'New event'}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={[styles.timedBlockTime, { color: colors.textSecondary }]}
                        >
                          {isCrossDaySingleDayPreview
                            ? `${formatWallDate(previewForDay.date, dateTimePrefs, 'short') || previewForDay.date} · ${formatWallTime(
                                formatWallClockAtMinutes(previewForDay.date, previewForDay.startMinutes),
                                dateTimePrefs,
                              )} – ${formatWallTime(
                                formatWallClockAtMinutes(previewForDay.date, previewForDay.endMinutes),
                                dateTimePrefs,
                              )}`
                            : `${formatWallTime(
                                formatWallClockAtMinutes(previewForDay.date, previewForDay.startMinutes),
                                dateTimePrefs,
                              )} – ${formatWallTime(
                                formatWallClockAtMinutes(previewForDay.date, previewForDay.endMinutes),
                                dateTimePrefs,
                              )}`}
                        </Text>
                      </View>
                    )
                  ) : null}

                  {/* Current-time indicator line on today's column */}
                  {isToday ? (
                    <View
                      testID="calendar-current-time-indicator"
                      pointerEvents="none"
                      style={[
                        styles.nowIndicator,
                        { top: (currentMinutes / 60) * HOUR_HEIGHT_PT },
                      ]}
                    >
                      <View style={[styles.nowDot, { backgroundColor: colors.statusErr }]} />
                      <View style={[styles.nowLine, { backgroundColor: colors.statusErr }]} />
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        </View>
        </ScrollView>
        </GestureDetector>
      </View>
    </View>
  );
}

export const CalendarTimeGrid = React.memo(CalendarTimeGridInner);

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: 1,
    minHeight: 48,
  },
  gutterHeader: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 4,
  },
  dualGutterHeader: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  tzHeaderLabel: {
    fontSize: 10,
    fontWeight: '600',
    textAlign: 'center',
  },
  daysHeaderColumns: {
    flex: 1,
    flexDirection: 'row',
    minWidth: 0,
  },
  dayHeaderCell: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 4,
    gap: 2,
    borderLeftWidth: StyleSheet.hairlineWidth,
  },
  dayWeekdayText: {
    fontWeight: '600',
    fontSize: 11,
  },
  dayNumberBadge: {
    minWidth: 26,
    height: 26,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 5,
  },
  dayNumberText: {
    fontWeight: '600',
  },
  allDayStrip: {
    flexDirection: 'row',
    borderBottomWidth: 1,
  },
  allDayGutter: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 6,
  },
  allDayGutterLabel: {
    fontSize: 10,
    fontWeight: '600',
  },
  allDayColumns: {
    flex: 1,
    flexDirection: 'row',
    minWidth: 0,
  },
  allDayCol: {
    flex: 1,
    padding: 3,
    gap: 3,
    borderLeftWidth: StyleSheet.hairlineWidth,
    minWidth: 0,
  },
  allDayChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minHeight: 24,
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderWidth: 1,
    borderLeftWidth: 3,
  },
  allDayTaskChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 5,
    borderWidth: 1,
    borderLeftWidth: 3,
  },
  allDayChipPress: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minWidth: 0,
  },
  allDayChipText: {
    flex: 1,
    fontWeight: '500',
    fontSize: 11,
  },
  taskCheckbox: {
    width: 16,
    height: 16,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  gridScrollContainer: {
    flex: 1,
    minHeight: 0,
  },
  gridCanvas: {
    flexDirection: 'row',
    width: '100%',
  },
  hourGutter: {
    flexShrink: 0,
  },
  hourLabelCell: {
    justifyContent: 'flex-start',
    paddingRight: 4,
    paddingLeft: 2,
    paddingTop: 2,
  },
  hourLabelText: {
    fontSize: 10,
    textAlign: 'right',
    fontVariant: ['tabular-nums'],
  },
  dayColumnsRow: {
    flex: 1,
    flexDirection: 'row',
    minWidth: 0,
  },
  dayColumn: {
    flex: 1,
    position: 'relative',
    borderLeftWidth: StyleSheet.hairlineWidth,
    minWidth: 0,
  },
  emptySlotsLayer: {
    width: '100%',
  },
  hourSlot: {
    width: '100%',
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  timedBlockOuter: {
    position: 'absolute',
    overflow: 'visible',
  },
  timedBlockClip: {
    flex: 1,
    paddingHorizontal: 5,
    paddingVertical: 3,
    overflow: 'hidden',
  },
  timedBlock: {
    position: 'absolute',
    paddingHorizontal: 5,
    paddingVertical: 3,
    overflow: 'hidden',
  },
  timedTaskBlock: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    borderLeftWidth: 3,
    paddingVertical: 0,
  },
  timedTaskOpen: {
    flex: 1,
    minWidth: 0,
  },
  timedBlockHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  timedBlockTitle: {
    flex: 1,
    fontWeight: '600',
    fontSize: 11,
  },
  timedBlockTime: {
    fontSize: 10,
    marginTop: 1,
  },
  resizeHandle: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: -6,
    height: 22,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 4,
  },
  resizeHandlePill: {
    width: 32,
    height: 4,
    borderRadius: 2,
    opacity: 0.8,
  },
  dragPreview: {
    position: 'absolute',
    left: 2,
    right: 2,
    borderWidth: 1.5,
    borderLeftWidth: 4,
    borderStyle: 'solid',
    paddingHorizontal: 6,
    paddingVertical: 4,
    opacity: 1,
    zIndex: 25,
  },
  createPreview: {
    position: 'absolute',
    left: 2,
    right: 2,
    borderWidth: 2,
    borderStyle: 'dashed',
    paddingHorizontal: 6,
    paddingVertical: 4,
    zIndex: 20,
  },
  nowIndicator: {
    position: 'absolute',
    left: -4,
    right: 0,
    flexDirection: 'row',
    alignItems: 'center',
    zIndex: 10,
  },
  nowDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  nowLine: {
    flex: 1,
    height: 1.5,
  },
});
