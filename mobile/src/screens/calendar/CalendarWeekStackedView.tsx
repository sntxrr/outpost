import * as Haptics from 'expo-haptics';
import { Cake, Lock, Repeat } from 'lucide-react-native';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type ListRenderItemInfo,
  type RefreshControlProps,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';

import {
  formatWallDate,
  type CalendarDateTimePreferences,
} from '@/calendar-primitives';
import { surfaceMetrics as allSurfaceMetrics, useTheme } from '@/theme';

import {
  CALENDAR_LONG_PRESS_MIN_DURATION_MS,
  canDragScheduleItem,
  resolveStackedWeekDropDay,
  type DayVerticalLayout,
} from './CalendarTouchGestures';
import {
  TASK_CHIP_FIXED_HEIGHT,
  formatDualEventTime,
  sortItemsForDay,
  type DualTimeZoneContext,
  type ProjectedBirthdayItem,
  type ProjectedEventItem,
  type ProjectedScheduleItem,
  type ProjectedTaskItem,
} from './calendar-projection';

export interface CalendarWeekStackedViewProps {
  /** The 7 civil dates (`YYYY-MM-DD`) of the active week. */
  readonly days: readonly string[];
  readonly today: string;
  readonly items: readonly ProjectedScheduleItem[];
  readonly dualTimeZone: DualTimeZoneContext;
  readonly dateTimePrefs: Partial<CalendarDateTimePreferences>;
  readonly refreshControl?: React.ReactElement;
  /** Optional day highlighted as a drop target during #1122 day-to-day drags. */
  readonly dragTargetDay?: string | null;
  readonly onOpenDay: (date: string) => void;
  /** Called on 350ms long-press of a day header to create an event on that date (#1217). */
  readonly onLongPressDay?: (date: string) => void;
  readonly onSelectEvent?: (item: ProjectedEventItem) => void;
  readonly onSelectTask?: (item: ProjectedTaskItem) => void;
  readonly onSelectBirthday?: (item: ProjectedBirthdayItem) => void;
  /** Drag seam (#1122): long-pressing an event block to drag it day-to-day (keeping time). */
  readonly onLongPressEvent?: (item: ProjectedEventItem, day: string) => void;
  /** Drag seam (#1122): long-pressing a `Tasks calendar` row to snooze it to another day. */
  readonly onLongPressTask?: (item: ProjectedTaskItem, day: string) => void;
  /** Called when an event block is dropped onto another day (#1122). */
  readonly onDropEventDay?: (item: ProjectedEventItem, targetDate: string, originDate: string) => void;
  /** Called when a `Tasks calendar` chip is dropped onto another day to Snooze (#1122). */
  readonly onDropTaskDay?: (item: ProjectedTaskItem, targetDate: string) => void;
  /** Notifies parent (`CalendarScreen`) to lock horizontal period swipe while dragging. */
  readonly onDragActiveChange?: (active: boolean) => void;
  readonly testID?: string;
}

interface StackedDayEntry {
  readonly day: string;
  readonly isToday: boolean;
  readonly items: readonly ProjectedScheduleItem[];
}

interface ActiveStackedDrag {
  readonly title: string;
  readonly kind: 'event' | 'task';
  readonly targetDay: string;
}

function triggerHaptic(): void {
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
}

interface DraggableWeekEventBlockProps {
  readonly item: ProjectedEventItem;
  readonly day: string;
  readonly resolveDropDay: (originDay: string, translationY: number) => string;
  readonly dualTimeZone: DualTimeZoneContext;
  readonly dateTimePrefs: Partial<CalendarDateTimePreferences>;
  readonly onSelectEvent?: (item: ProjectedEventItem) => void;
  readonly onLongPressEvent?: (item: ProjectedEventItem, day: string) => void;
  readonly onDropEventDay?: (item: ProjectedEventItem, targetDate: string, originDate: string) => void;
  readonly onActiveDragChange: (drag: ActiveStackedDrag | null) => void;
}

const DraggableWeekEventBlock = React.memo(function DraggableWeekEventBlock({
  item,
  day,
  resolveDropDay,
  dualTimeZone,
  dateTimePrefs,
  onSelectEvent,
  onLongPressEvent,
  onDropEventDay,
  onActiveDragChange,
}: DraggableWeekEventBlockProps) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;
  const canDrag = canDragScheduleItem(item);
  const timeLabel = formatDualEventTime(item, dualTimeZone, dateTimePrefs);

  const dragGesture = useMemo(() => {
    if (!canDrag || !onDropEventDay) {
      return null;
    }
    return Gesture.Pan()
      .activateAfterLongPress(CALENDAR_LONG_PRESS_MIN_DURATION_MS)
      .runOnJS(true)
      .withTestId(`calendar-week-event-drag-${item.event.id}`)
      .onStart(() => {
        triggerHaptic();
        onLongPressEvent?.(item, day);
        onActiveDragChange({ title: item.title, kind: 'event', targetDay: day });
      })
      .onUpdate((evt) => {
        const targetDay = resolveDropDay(day, evt.translationY);
        onActiveDragChange({ title: item.title, kind: 'event', targetDay });
      })
      .onEnd((evt, success) => {
        onActiveDragChange(null);
        if (!success) return;
        const targetDay = resolveDropDay(day, evt.translationY);
        if (targetDay !== day) {
          onDropEventDay(item, targetDay, day);
        }
      })
      .onFinalize(() => {
        onActiveDragChange(null);
      });
  }, [canDrag, day, item, onActiveDragChange, onDropEventDay, onLongPressEvent, resolveDropDay]);

  const block = (
    <Pressable
      testID={`calendar-week-event-${item.event.id}`}
      delayLongPress={CALENDAR_LONG_PRESS_MIN_DURATION_MS}
      onPress={() => onSelectEvent?.(item)}
      onLongPress={
        !dragGesture && canDrag && onLongPressEvent ? () => onLongPressEvent(item, day) : undefined
      }
      accessibilityRole="button"
      accessibilityLabel={`${item.title}, ${timeLabel.primary}, ${item.calendarName}`}
      style={({ pressed }) => [
        styles.eventBlock,
        {
          borderRadius: radii.xs,
          backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
          borderColor: colors.borderHairline,
          borderLeftColor: item.color,
        },
      ]}
    >
      <View style={styles.eventTitleRow}>
        <Text
          numberOfLines={1}
          style={[typography.secondary, styles.eventTitle, { color: colors.textPrimary }]}
        >
          {item.title}
        </Text>
        {item.recurring ? <Repeat size={11} color={colors.textMuted} strokeWidth={2} /> : null}
        {item.readOnly ? <Lock size={11} color={colors.textMuted} strokeWidth={2} /> : null}
      </View>
      <Text
        testID={`calendar-week-event-time-${item.event.id}`}
        numberOfLines={1}
        style={[typography.caption, { color: colors.textSecondary }]}
      >
        {timeLabel.primary}
      </Text>
      {timeLabel.secondary ? (
        <Text
          testID={`calendar-week-event-secondary-time-${item.event.id}`}
          numberOfLines={1}
          style={[styles.secondaryTime, { color: colors.textMuted }]}
        >
          {timeLabel.secondary}
        </Text>
      ) : null}
    </Pressable>
  );

  if (dragGesture) {
    return <GestureDetector gesture={dragGesture}>{block}</GestureDetector>;
  }
  return block;
});

interface DraggableWeekTaskChipProps {
  readonly item: ProjectedTaskItem;
  readonly day: string;
  readonly resolveDropDay: (originDay: string, translationY: number) => string;
  readonly onSelectTask?: (item: ProjectedTaskItem) => void;
  readonly onLongPressTask?: (item: ProjectedTaskItem, day: string) => void;
  readonly onDropTaskDay?: (item: ProjectedTaskItem, targetDate: string) => void;
  readonly onActiveDragChange: (drag: ActiveStackedDrag | null) => void;
}

const DraggableWeekTaskChip = React.memo(function DraggableWeekTaskChip({
  item,
  day,
  resolveDropDay,
  onSelectTask,
  onLongPressTask,
  onDropTaskDay,
  onActiveDragChange,
}: DraggableWeekTaskChipProps) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;
  const canDrag = canDragScheduleItem(item);
  const taskColor = item.isOverdue ? colors.statusErr : item.color;

  const dragGesture = useMemo(() => {
    if (!canDrag || !onDropTaskDay) {
      return null;
    }
    return Gesture.Pan()
      .activateAfterLongPress(CALENDAR_LONG_PRESS_MIN_DURATION_MS)
      .runOnJS(true)
      .withTestId(`calendar-week-task-drag-${item.task.ref}`)
      .onStart(() => {
        triggerHaptic();
        onLongPressTask?.(item, day);
        onActiveDragChange({ title: item.title, kind: 'task', targetDay: day });
      })
      .onUpdate((evt) => {
        const targetDay = resolveDropDay(day, evt.translationY);
        onActiveDragChange({ title: item.title, kind: 'task', targetDay });
      })
      .onEnd((evt, success) => {
        onActiveDragChange(null);
        if (!success) return;
        const targetDay = resolveDropDay(day, evt.translationY);
        if (targetDay !== day) {
          onDropTaskDay(item, targetDay);
        }
      })
      .onFinalize(() => {
        onActiveDragChange(null);
      });
  }, [canDrag, day, item, onActiveDragChange, onDropTaskDay, onLongPressTask, resolveDropDay]);

  const chip = (
    <Pressable
      testID={`calendar-week-task-chip-${item.task.ref}`}
      delayLongPress={CALENDAR_LONG_PRESS_MIN_DURATION_MS}
      onPress={() => onSelectTask?.(item)}
      onLongPress={
        !dragGesture && canDrag && onLongPressTask ? () => onLongPressTask(item, day) : undefined
      }
      accessibilityRole="button"
      accessibilityLabel={`${item.title}, Tasks calendar`}
      style={({ pressed }) => [
        styles.taskRow,
        {
          height: TASK_CHIP_FIXED_HEIGHT,
          borderRadius: radii.xs,
          backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
          borderColor: colors.borderHairline,
          borderLeftColor: taskColor,
        },
      ]}
    >
      <Text
        numberOfLines={1}
        style={[
          typography.caption,
          styles.taskTitle,
          {
            color: item.isOverdue
              ? colors.statusErr
              : item.isCompletedToday
                ? colors.textMuted
                : colors.textPrimary,
            textDecorationLine: item.isCompletedToday ? 'line-through' : 'none',
          },
        ]}
      >
        {item.title}
      </Text>
      {item.hasRecurrence ? <Repeat size={11} color={colors.textMuted} strokeWidth={2} /> : null}
    </Pressable>
  );

  if (dragGesture) {
    return <GestureDetector gesture={dragGesture}>{chip}</GestureDetector>;
  }
  return chip;
});

/**
 * Portrait phone 7-day stacked Week view:
 * - Stacks all 7 days vertically using the single `Phone look` (edge-to-edge hairlines)
 * - Displays colored event blocks with time + title (plus secondary zone when traveling)
 * - Lists all-day events, Birthdays (read-only lock), and fixed-height `Tasks calendar` rows
 * - Tapping a day header or empty day opens Day view on that date
 * - Exposes clean `onLongPressEvent`, `onLongPressTask`, and `dragTargetDay` seams for #1122
 */
function CalendarWeekStackedViewInner({
  days,
  today,
  items,
  dualTimeZone,
  dateTimePrefs,
  refreshControl,
  dragTargetDay = null,
  onOpenDay,
  onLongPressDay,
  onSelectEvent,
  onSelectTask,
  onSelectBirthday,
  onLongPressEvent,
  onLongPressTask,
  onDropEventDay,
  onDropTaskDay,
  onDragActiveChange,
  testID = 'calendar-week-stacked-view',
}: CalendarWeekStackedViewProps) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;
  const phoneMetrics = allSurfaceMetrics.phone;

  const dayLayoutsRef = useRef<Record<string, DayVerticalLayout>>({});
  const [activeDrag, setActiveDrag] = useState<ActiveStackedDrag | null>(null);

  const handleActiveDragChange = useCallback(
    (next: ActiveStackedDrag | null) => {
      setActiveDrag(next);
      onDragActiveChange?.(next !== null);
    },
    [onDragActiveChange],
  );

  const effectiveDragTargetDay = dragTargetDay ?? activeDrag?.targetDay ?? null;

  const dayEntries = useMemo<readonly StackedDayEntry[]>(() => {
    return days.map((day) => ({
      day,
      isToday: day === today,
      items: sortItemsForDay(
        items.filter((item) => item.firstDay <= day && item.lastDay >= day),
      ),
    }));
  }, [days, items, today]);

  const handleDayLayout = useCallback((day: string, event: LayoutChangeEvent) => {
    const { y, height } = event.nativeEvent.layout;
    if (height > 0) {
      dayLayoutsRef.current[day] = { y, height };
    }
  }, []);

  const resolveDropDay = useCallback(
    (originDay: string, translationY: number) =>
      resolveStackedWeekDropDay({
        days,
        originDay,
        translationY,
        dayLayouts: dayLayoutsRef.current,
      }),
    [days],
  );

  const renderDay = useCallback(
    ({ item: entry }: ListRenderItemInfo<StackedDayEntry>) => {
      const dayLabel = formatWallDate(entry.day, dateTimePrefs, 'full');
      const isDropTarget = effectiveDragTargetDay === entry.day;

      return (
        <View
          testID={`calendar-week-day-section-${entry.day}`}
          onLayout={(evt) => handleDayLayout(entry.day, evt)}
          style={[
            styles.daySection,
            {
              backgroundColor: isDropTarget ? colors.selectionBg : colors.bgCanvas,
              borderBottomColor: colors.borderHairline,
            },
          ]}
        >
          {/* Tappable day header opens Day view; 350ms long-press triggers haptic + Quick Create (#1217) */}
          <Pressable
            testID={`calendar-week-day-${entry.day}`}
            delayLongPress={onLongPressDay ? CALENDAR_LONG_PRESS_MIN_DURATION_MS : undefined}
            onPress={() => onOpenDay(entry.day)}
            onLongPress={
              onLongPressDay
                ? () => {
                    if (activeDrag !== null) {
                      return;
                    }
                    triggerHaptic();
                    onLongPressDay(entry.day);
                  }
                : undefined
            }
            accessibilityRole="button"
            accessibilityLabel={entry.isToday ? `Today, ${dayLabel}, open Day view` : `${dayLabel}, open Day view`}
            accessibilityHint={onLongPressDay ? 'Long press to create an event' : undefined}
            style={({ pressed }) => [
              styles.dayHeader,
              {
                paddingHorizontal: phoneMetrics.contentPaddingHorizontal,
                backgroundColor: pressed
                  ? colors.bgHover
                  : isDropTarget
                    ? colors.selectionBg
                    : entry.isToday
                      ? colors.bgSubtle
                      : colors.bgCanvas,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[
                typography.caption,
                styles.dayHeaderText,
                { color: entry.isToday || isDropTarget ? colors.accentText : colors.textSecondary },
              ]}
            >
              {entry.isToday ? `Today · ${dayLabel}` : dayLabel}
            </Text>
          </Pressable>

          {/* Items for this day */}
          {entry.items.length === 0 ? (
            <Pressable
              delayLongPress={onLongPressDay ? CALENDAR_LONG_PRESS_MIN_DURATION_MS : undefined}
              onPress={() => onOpenDay(entry.day)}
              onLongPress={
                onLongPressDay
                  ? () => {
                      if (activeDrag !== null) {
                        return;
                      }
                      triggerHaptic();
                      onLongPressDay(entry.day);
                    }
                  : undefined
              }
              accessibilityRole="button"
              accessibilityLabel={`No events on ${dayLabel}, open Day view`}
              accessibilityHint={onLongPressDay ? 'Long press to create an event' : undefined}
              style={({ pressed }) => [
                styles.emptyDayRow,
                {
                  paddingHorizontal: phoneMetrics.contentPaddingHorizontal,
                  backgroundColor: pressed ? colors.bgHover : 'transparent',
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textMuted }]}>No events</Text>
            </Pressable>
          ) : (
            <View
              style={[
                styles.dayItemsWrap,
                { paddingHorizontal: phoneMetrics.contentPaddingHorizontal },
              ]}
            >
              {entry.items.map((scheduleItem) => {
                if (scheduleItem.kind === 'task') {
                  return (
                    <DraggableWeekTaskChip
                      key={`${entry.day}::${scheduleItem.key}`}
                      item={scheduleItem}
                      day={entry.day}
                      resolveDropDay={resolveDropDay}
                      onSelectTask={onSelectTask}
                      onLongPressTask={onLongPressTask}
                      onDropTaskDay={onDropTaskDay}
                      onActiveDragChange={handleActiveDragChange}
                    />
                  );
                }

                if (scheduleItem.kind === 'birthday') {
                  return (
                    <Pressable
                      key={`${entry.day}::${scheduleItem.key}`}
                      testID={`calendar-week-birthday-${scheduleItem.contactId}`}
                      onPress={() => onSelectBirthday?.(scheduleItem)}
                      accessibilityRole="button"
                      accessibilityLabel={`${scheduleItem.title}, Birthdays, read only`}
                      style={({ pressed }) => [
                        styles.eventBlock,
                        {
                          borderRadius: radii.xs,
                          backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                          borderColor: colors.borderHairline,
                          borderLeftColor: scheduleItem.color,
                        },
                      ]}
                    >
                      <View style={styles.eventTitleRow}>
                        <Cake size={12} color={scheduleItem.color} strokeWidth={2} />
                        <Text
                          numberOfLines={1}
                          style={[
                            typography.secondary,
                            styles.eventTitle,
                            { color: colors.textPrimary },
                          ]}
                        >
                          {scheduleItem.title}
                        </Text>
                        <Lock size={11} color={colors.textMuted} strokeWidth={2} />
                      </View>
                      <Text style={[typography.caption, { color: colors.textSecondary }]}>
                        All day · Birthdays
                      </Text>
                    </Pressable>
                  );
                }

                return (
                  <DraggableWeekEventBlock
                    key={`${entry.day}::${scheduleItem.key}`}
                    item={scheduleItem}
                    day={entry.day}
                    resolveDropDay={resolveDropDay}
                    dualTimeZone={dualTimeZone}
                    dateTimePrefs={dateTimePrefs}
                    onSelectEvent={onSelectEvent}
                    onLongPressEvent={onLongPressEvent}
                    onDropEventDay={onDropEventDay}
                    onActiveDragChange={handleActiveDragChange}
                  />
                );
              })}
            </View>
          )}
        </View>
      );
    },
    [
      colors.accentText,
      colors.bgCanvas,
      colors.bgHover,
      colors.bgSubtle,
      colors.borderHairline,
      colors.selectionBg,
      colors.textMuted,
      colors.textPrimary,
      colors.textSecondary,
      dateTimePrefs,
      dualTimeZone,
      effectiveDragTargetDay,
      handleActiveDragChange,
      handleDayLayout,
      onDropEventDay,
      onDropTaskDay,
      onLongPressDay,
      onLongPressEvent,
      onLongPressTask,
      onOpenDay,
      onSelectBirthday,
      onSelectEvent,
      onSelectTask,
      phoneMetrics.contentPaddingHorizontal,
      radii.xs,
      resolveDropDay,
      activeDrag,
      typography.caption,
      typography.secondary,
    ],
  );

  return (
    <View style={styles.root}>
      {activeDrag ? (
        <View
          testID="calendar-week-drag-banner"
          pointerEvents="none"
          style={[
            styles.dragBanner,
            {
              backgroundColor: colors.selectionBg,
              borderBottomColor: colors.accent,
              paddingHorizontal: phoneMetrics.contentPaddingHorizontal,
            },
          ]}
        >
          <Text numberOfLines={1} style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
            {activeDrag.kind === 'task' ? 'Snooze' : 'Move'} “{activeDrag.title}” to{' '}
            {formatWallDate(activeDrag.targetDay, dateTimePrefs, 'medium') || activeDrag.targetDay}
          </Text>
        </View>
      ) : null}
      <FlatList
        testID={testID}
        data={dayEntries}
        keyExtractor={(entry) => entry.day}
        renderItem={renderDay}
        scrollEnabled={activeDrag === null}
        refreshControl={refreshControl as React.ReactElement<RefreshControlProps> | undefined}
        removeClippedSubviews={false}
        style={[styles.list, { backgroundColor: colors.bgCanvas }]}
        contentContainerStyle={styles.listContent}
      />
    </View>
  );
}

export const CalendarWeekStackedView = React.memo(CalendarWeekStackedViewInner);

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
    position: 'relative',
  },
  dragBanner: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 20,
    paddingVertical: 6,
    borderBottomWidth: 1,
  },
  list: {
    flex: 1,
  },
  listContent: {
    paddingBottom: 24,
  },
  daySection: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingBottom: 8,
  },
  dayHeader: {
    minHeight: 36,
    justifyContent: 'center',
    paddingVertical: 6,
  },
  dayHeaderText: {
    fontWeight: '600',
  },
  emptyDayRow: {
    minHeight: 28,
    justifyContent: 'center',
    paddingVertical: 2,
  },
  dayItemsWrap: {
    gap: 5,
    paddingTop: 2,
  },
  eventBlock: {
    borderWidth: 1,
    borderLeftWidth: 3.5,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 2,
  },
  eventTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  eventTitle: {
    flex: 1,
    fontWeight: '600',
  },
  secondaryTime: {
    fontSize: 11,
  },
  taskRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderLeftWidth: 3.5,
    paddingHorizontal: 8,
  },
  taskTitle: {
    flex: 1,
    fontWeight: '500',
  },
});
