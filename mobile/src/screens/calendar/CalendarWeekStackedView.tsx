import { Cake, Lock, Repeat } from 'lucide-react-native';
import React, { useCallback, useMemo } from 'react';
import {
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ListRenderItemInfo,
  type RefreshControlProps,
} from 'react-native';

import {
  formatWallDate,
  type CalendarDateTimePreferences,
} from '@/calendar-primitives';
import { surfaceMetrics as allSurfaceMetrics, useTheme } from '@/theme';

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
  readonly onSelectEvent?: (item: ProjectedEventItem) => void;
  readonly onSelectTask?: (item: ProjectedTaskItem) => void;
  readonly onSelectBirthday?: (item: ProjectedBirthdayItem) => void;
  /** Drag seam (#1122): long-pressing an event block to drag it day-to-day (keeping time). */
  readonly onLongPressEvent?: (item: ProjectedEventItem, day: string) => void;
  /** Drag seam (#1122): long-pressing a `Tasks calendar` row to snooze it to another day. */
  readonly onLongPressTask?: (item: ProjectedTaskItem, day: string) => void;
  readonly testID?: string;
}

interface StackedDayEntry {
  readonly day: string;
  readonly isToday: boolean;
  readonly items: readonly ProjectedScheduleItem[];
}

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
  onSelectEvent,
  onSelectTask,
  onSelectBirthday,
  onLongPressEvent,
  onLongPressTask,
  testID = 'calendar-week-stacked-view',
}: CalendarWeekStackedViewProps) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;
  const phoneMetrics = allSurfaceMetrics.phone;

  const dayEntries = useMemo<readonly StackedDayEntry[]>(() => {
    return days.map((day) => ({
      day,
      isToday: day === today,
      items: sortItemsForDay(
        items.filter((item) => item.firstDay <= day && item.lastDay >= day),
      ),
    }));
  }, [days, items, today]);

  const renderDay = useCallback(
    ({ item: entry }: ListRenderItemInfo<StackedDayEntry>) => {
      const dayLabel = formatWallDate(entry.day, dateTimePrefs, 'full');
      const isDropTarget = dragTargetDay === entry.day;

      return (
        <View
          style={[
            styles.daySection,
            {
              backgroundColor: isDropTarget ? colors.bgSubtle : colors.bgCanvas,
              borderBottomColor: colors.borderHairline,
            },
          ]}
        >
          {/* Tappable day header opens Day view */}
          <Pressable
            testID={`calendar-week-day-${entry.day}`}
            onPress={() => onOpenDay(entry.day)}
            accessibilityRole="button"
            accessibilityLabel={entry.isToday ? `Today, ${dayLabel}, open Day view` : `${dayLabel}, open Day view`}
            style={({ pressed }) => [
              styles.dayHeader,
              {
                paddingHorizontal: phoneMetrics.contentPaddingHorizontal,
                backgroundColor: pressed
                  ? colors.bgHover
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
                { color: entry.isToday ? colors.accentText : colors.textSecondary },
              ]}
            >
              {entry.isToday ? `Today · ${dayLabel}` : dayLabel}
            </Text>
          </Pressable>

          {/* Items for this day */}
          {entry.items.length === 0 ? (
            <Pressable
              onPress={() => onOpenDay(entry.day)}
              accessibilityRole="button"
              accessibilityLabel={`No events on ${dayLabel}, open Day view`}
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
                  const taskColor = scheduleItem.isOverdue ? colors.statusErr : scheduleItem.color;
                  return (
                    <Pressable
                      key={`${entry.day}::${scheduleItem.key}`}
                      testID={`calendar-week-task-chip-${scheduleItem.task.ref}`}
                      onPress={() => onSelectTask?.(scheduleItem)}
                      onLongPress={
                        onLongPressTask ? () => onLongPressTask(scheduleItem, entry.day) : undefined
                      }
                      accessibilityRole="button"
                      accessibilityLabel={`${scheduleItem.title}, Tasks calendar`}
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
                            color: scheduleItem.isOverdue
                              ? colors.statusErr
                              : scheduleItem.isCompletedToday
                                ? colors.textMuted
                                : colors.textPrimary,
                            textDecorationLine: scheduleItem.isCompletedToday
                              ? 'line-through'
                              : 'none',
                          },
                        ]}
                      >
                        {scheduleItem.title}
                      </Text>
                      {scheduleItem.hasRecurrence ? (
                        <Repeat size={11} color={colors.textMuted} strokeWidth={2} />
                      ) : null}
                    </Pressable>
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

                const timeLabel = formatDualEventTime(scheduleItem, dualTimeZone, dateTimePrefs);
                return (
                  <Pressable
                    key={`${entry.day}::${scheduleItem.key}`}
                    testID={`calendar-week-event-${scheduleItem.event.id}`}
                    onPress={() => onSelectEvent?.(scheduleItem)}
                    onLongPress={
                      !scheduleItem.readOnly && onLongPressEvent
                        ? () => onLongPressEvent(scheduleItem, entry.day)
                        : undefined
                    }
                    accessibilityRole="button"
                    accessibilityLabel={`${scheduleItem.title}, ${timeLabel.primary}, ${scheduleItem.calendarName}`}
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
                      {scheduleItem.recurring ? (
                        <Repeat size={11} color={colors.textMuted} strokeWidth={2} />
                      ) : null}
                      {scheduleItem.readOnly ? (
                        <Lock size={11} color={colors.textMuted} strokeWidth={2} />
                      ) : null}
                    </View>
                    <Text
                      testID={`calendar-week-event-time-${scheduleItem.event.id}`}
                      numberOfLines={1}
                      style={[typography.caption, { color: colors.textSecondary }]}
                    >
                      {timeLabel.primary}
                    </Text>
                    {timeLabel.secondary ? (
                      <Text
                        testID={`calendar-week-event-secondary-time-${scheduleItem.event.id}`}
                        numberOfLines={1}
                        style={[styles.secondaryTime, { color: colors.textMuted }]}
                      >
                        {timeLabel.secondary}
                      </Text>
                    ) : null}
                  </Pressable>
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
      colors.statusErr,
      colors.textMuted,
      colors.textPrimary,
      colors.textSecondary,
      dateTimePrefs,
      dragTargetDay,
      dualTimeZone,
      onLongPressEvent,
      onLongPressTask,
      onOpenDay,
      onSelectBirthday,
      onSelectEvent,
      onSelectTask,
      phoneMetrics.contentPaddingHorizontal,
      radii.xs,
      typography.caption,
      typography.secondary,
    ],
  );

  return (
    <FlatList
      testID={testID}
      data={dayEntries}
      keyExtractor={(entry) => entry.day}
      renderItem={renderDay}
      refreshControl={refreshControl as React.ReactElement<RefreshControlProps> | undefined}
      removeClippedSubviews
      style={[styles.list, { backgroundColor: colors.bgCanvas }]}
      contentContainerStyle={styles.listContent}
    />
  );
}

export const CalendarWeekStackedView = React.memo(CalendarWeekStackedViewInner);

const styles = StyleSheet.create({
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
