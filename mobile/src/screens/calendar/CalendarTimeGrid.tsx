import { Cake, Check, Lock, Repeat } from 'lucide-react-native';
import React, { useMemo, useRef } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type RefreshControlProps,
} from 'react-native';

import {
  formatWallTime,
  instantToWallClock,
  parseCivilDate,
  weekdayOfCivilDate,
  type CalendarDateTimePreferences,
} from '@/calendar-primitives';
import { useResponsiveLayout } from '@/layout';
import { surfaceMetrics as allSurfaceMetrics, useTheme } from '@/theme';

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
  /** Optional ghost preview block rendered while dragging or creating an event (#1122). */
  readonly activeDragPreview?: TimeGridDragPreview | null;
  readonly testID?: string;
}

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
  activeDragPreview,
  testID,
}: CalendarTimeGridProps) {
  const layout = useResponsiveLayout();
  const { theme, surface } = useTheme();
  const { colors, radii, typography } = theme;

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
  const didInitialScrollRef = useRef(false);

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
            {days.map((day) => {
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
                      const taskColor = item.isOverdue ? colors.statusErr : item.color;
                      return (
                        <View
                          key={item.key}
                          testID={`calendar-grid-task-chip-${item.task.ref}`}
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
                          {canTickTasks ? (
                            <Pressable
                              testID={`calendar-grid-task-check-${item.task.ref}`}
                              disabled={taskPending}
                              onPress={() => onToggleTask?.(item, !item.isCompletedToday)}
                              hitSlop={6}
                              accessibilityRole="checkbox"
                              accessibilityState={{ checked: item.isCompletedToday, disabled: taskPending }}
                              accessibilityLabel={
                                item.isCompletedToday
                                  ? `Mark ${item.title} not done`
                                  : `Complete ${item.title}`
                              }
                              style={[
                                styles.taskCheckbox,
                                {
                                  borderColor: item.isCompletedToday ? colors.accent : taskColor,
                                  backgroundColor: item.isCompletedToday ? colors.accent : 'transparent',
                                  borderRadius: radii.xs,
                                  opacity: taskPending ? 0.5 : 1,
                                },
                              ]}
                            >
                              {item.isCompletedToday ? (
                                <Check size={11} color={colors.accentFg} strokeWidth={2.5} />
                              ) : null}
                            </Pressable>
                          ) : null}
                          <Pressable
                            testID={`calendar-grid-task-open-${item.task.ref}`}
                            onPress={() => onSelectTask?.(item)}
                            onLongPress={onLongPressTask ? () => onLongPressTask(item) : undefined}
                            accessibilityRole="button"
                            accessibilityLabel={`${item.title}, Tasks calendar`}
                            style={styles.allDayChipPress}
                          >
                            <Text
                              numberOfLines={1}
                              style={[
                                typography.caption,
                                styles.allDayChipText,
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
                            {item.hasRecurrence ? (
                              <Repeat size={10} color={colors.textMuted} strokeWidth={2} />
                            ) : null}
                          </Pressable>
                        </View>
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
                      <Pressable
                        key={item.key}
                        testID={`calendar-grid-event-${item.event.id}`}
                        onPress={() => onSelectEvent?.(item)}
                        onLongPress={
                          !item.readOnly && onLongPressEvent
                            ? () => onLongPressEvent(item)
                            : undefined
                        }
                        accessibilityRole="button"
                        accessibilityLabel={`${item.title}, All day, ${item.calendarName}`}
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
                        <Text
                          numberOfLines={1}
                          style={[typography.caption, styles.allDayChipText, { color: colors.textPrimary }]}
                        >
                          {item.title}
                        </Text>
                        {item.readOnly ? (
                          <Lock size={10} color={colors.textMuted} strokeWidth={2} />
                        ) : null}
                      </Pressable>
                    );
                  })}
                </View>
              );
            })}
          </View>
        </View>
      ) : null}

      {/* Scrollable 24-hour time grid */}
      <ScrollView
        ref={scrollRef}
        testID="calendar-time-grid"
        refreshControl={refreshControl as React.ReactElement<RefreshControlProps> | undefined}
        onLayout={() => {
          if (!didInitialScrollRef.current) {
            didInitialScrollRef.current = true;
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
          <View style={styles.dayColumnsRow}>
            {days.map((day) => {
              const blocks = timedBlocksByDay.get(day) ?? [];
              const isToday = day === today;
              const previewForDay =
                activeDragPreview && activeDragPreview.date === day ? activeDragPreview : null;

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
                  {/* 24 hourly slot press targets */}
                  {HOURS.map((hour) => (
                    <Pressable
                      key={hour}
                      testID={`calendar-grid-slot-${day}-${hour}`}
                      onLongPress={
                        onLongPressSlot
                          ? () =>
                              onLongPressSlot({
                                date: day,
                                startMinutes: hour * 60,
                                endMinutes: Math.min(24 * 60, (hour + 1) * 60),
                              })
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

                  {/* Positioned overlapping timed events & timed tasks */}
                  {blocks.map((block) => {
                    const top = (block.startMinutes / 60) * HOUR_HEIGHT_PT;
                    const durationHeight = ((block.endMinutes - block.startMinutes) / 60) * HOUR_HEIGHT_PT;
                    const widthPct = `${(100 / block.columnCount).toFixed(4).replace(/\.?0+$/, '')}%` as `${number}%`;
                    const leftPct = `${((block.column * 100) / block.columnCount).toFixed(4).replace(/\.?0+$/, '')}%` as `${number}%`;
                    const isSelected = selectedItemKey === block.item.key;

                    if (block.item.kind === 'task') {
                      const taskItem = block.item;
                      const taskPending = Boolean(pendingTaskIds?.has(taskItem.task.id));
                      const taskColor = taskItem.isOverdue ? colors.statusErr : taskItem.color;
                      return (
                        <View
                          key={taskItem.key}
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
                          {canTickTasks ? (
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
                              style={[
                                styles.taskCheckbox,
                                {
                                  borderColor: taskItem.isCompletedToday ? colors.accent : taskColor,
                                  backgroundColor: taskItem.isCompletedToday ? colors.accent : 'transparent',
                                  borderRadius: radii.xs,
                                  opacity: taskPending ? 0.5 : 1,
                                },
                              ]}
                            >
                              {taskItem.isCompletedToday ? (
                                <Check size={11} color={colors.accentFg} strokeWidth={2.5} />
                              ) : null}
                            </Pressable>
                          ) : null}
                          <Pressable
                            onPress={() => onSelectTask?.(taskItem)}
                            onLongPress={onLongPressTask ? () => onLongPressTask(taskItem) : undefined}
                            accessibilityRole="button"
                            accessibilityLabel={`${taskItem.title}, Tasks calendar`}
                            style={styles.timedTaskOpen}
                          >
                            <Text
                              numberOfLines={1}
                              style={[
                                typography.caption,
                                styles.timedBlockTitle,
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
                          </Pressable>
                        </View>
                      );
                    }

                    const eventItem = block.item;
                    const startLabel = formatWallTime(eventItem.start, dateTimePrefs);
                    const remainingHeight = Math.max(15, 24 * HOUR_HEIGHT_PT - top);
                    const blockHeight = Math.min(remainingHeight, Math.max(26, durationHeight));
                    const showTimeLine = blockHeight >= 42;
                    return (
                      <Pressable
                        key={eventItem.key}
                        testID={`calendar-grid-event-${eventItem.event.id}`}
                        onPress={() => onSelectEvent?.(eventItem)}
                        onLongPress={
                          !eventItem.readOnly && onLongPressEvent
                            ? () => onLongPressEvent(eventItem)
                            : undefined
                        }
                        accessibilityRole="button"
                        accessibilityLabel={`${eventItem.title}, ${startLabel}, ${eventItem.calendarName}`}
                        style={({ pressed }) => [
                          styles.timedBlock,
                          {
                            top,
                            height: blockHeight,
                            left: leftPct,
                            width: widthPct,
                            borderRadius: blockRadius,
                            backgroundColor: pressed ? colors.bgHover : blockFillBg,
                            borderColor: isSelected ? colors.accent : colors.borderHairline,
                            borderWidth: isSelected ? 1.5 : 1,
                            borderLeftWidth: 3.5,
                            borderLeftColor: eventItem.color,
                          },
                        ]}
                      >
                        <View style={styles.timedBlockHeader}>
                          <Text
                            numberOfLines={showTimeLine ? 2 : 1}
                            style={[
                              typography.caption,
                              styles.timedBlockTitle,
                              { color: colors.textPrimary },
                            ]}
                          >
                            {eventItem.title}
                          </Text>
                          {eventItem.recurring ? (
                            <Repeat size={10} color={colors.textMuted} strokeWidth={2} />
                          ) : null}
                          {eventItem.readOnly ? (
                            <Lock size={10} color={colors.textMuted} strokeWidth={2} />
                          ) : null}
                        </View>
                        {showTimeLine ? (
                          <Text
                            numberOfLines={1}
                            style={[styles.timedBlockTime, { color: colors.textSecondary }]}
                          >
                            {startLabel}
                          </Text>
                        ) : null}

                        {/* Bottom-edge resize handle seam for #1122 */}
                        {!eventItem.readOnly && onResizeEventStart ? (
                          <Pressable
                            testID={`calendar-grid-resize-${eventItem.event.id}`}
                            onPressIn={(e) => {
                              e?.stopPropagation?.();
                              onResizeEventStart(eventItem);
                            }}
                            hitSlop={6}
                            accessibilityLabel={`Resize ${eventItem.title}`}
                            style={styles.resizeHandle}
                          >
                            <View
                              style={[
                                styles.resizeHandlePill,
                                { backgroundColor: eventItem.color },
                              ]}
                            />
                          </Pressable>
                        ) : null}
                      </Pressable>
                    );
                  })}

                  {/* Active drag/create ghost preview (#1122) */}
                  {previewForDay ? (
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
                          borderColor: previewForDay.color,
                          backgroundColor: colors.bgElevated,
                        },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}
                      >
                        {previewForDay.title || 'New event'}
                      </Text>
                    </View>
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
  hourSlot: {
    width: '100%',
    borderTopWidth: StyleSheet.hairlineWidth,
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
    bottom: 0,
    height: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  resizeHandlePill: {
    width: 24,
    height: 3,
    borderRadius: 1.5,
    opacity: 0.65,
  },
  dragPreview: {
    position: 'absolute',
    left: 2,
    right: 2,
    borderWidth: 1.5,
    borderStyle: 'dashed',
    paddingHorizontal: 6,
    paddingVertical: 4,
    opacity: 0.9,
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
