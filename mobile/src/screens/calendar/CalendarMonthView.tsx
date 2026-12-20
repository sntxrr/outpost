import { ArrowRight, Cake, Check, Lock, Repeat, X } from 'lucide-react-native';
import React, { useCallback, useMemo, useState } from 'react';
import {
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  formatWallDate,
  getOrderedWeekdays,
  type CalendarDateTimePreferences,
  type CalendarWeekStart,
} from '@/calendar-primitives';
import { useResponsiveLayout } from '@/layout';
import { shadowTokenToStyle } from '@/surfaces';
import {
  chromeMetrics as designChromeMetrics,
  surfaceMetrics as allSurfaceMetrics,
  useTheme,
} from '@/theme';

import {
  buildMonthGridWeeks,
  formatDualEventTime,
  shouldUseMonthBarFallback,
  TASK_CHIP_FIXED_HEIGHT,
  type DualTimeZoneContext,
  type MonthDayCell,
  type ProjectedBirthdayItem,
  type ProjectedEventItem,
  type ProjectedScheduleItem,
  type ProjectedTaskItem,
} from './calendar-projection';

export interface CalendarMonthViewProps {
  readonly anchorDate: string;
  readonly today: string;
  readonly weekStart: CalendarWeekStart;
  readonly items: readonly ProjectedScheduleItem[];
  readonly dualTimeZone: DualTimeZoneContext;
  readonly dateTimePrefs: Partial<CalendarDateTimePreferences>;
  readonly onOpenDay: (date: string) => void;
  readonly pendingTaskIds?: ReadonlySet<string>;
  readonly onSelectEvent?: (item: ProjectedEventItem) => void;
  readonly onSelectTask?: (item: ProjectedTaskItem) => void;
  readonly onSelectBirthday?: (item: ProjectedBirthdayItem) => void;
  readonly onToggleTask?: (item: ProjectedTaskItem, nextDone: boolean) => void;
  readonly testID?: string;
}

function CalendarMonthViewInner({
  anchorDate,
  today,
  weekStart,
  items,
  dualTimeZone,
  dateTimePrefs,
  onOpenDay,
  pendingTaskIds,
  onSelectEvent,
  onSelectTask,
  onSelectBirthday,
  onToggleTask,
  testID = 'calendar-month-view',
}: CalendarMonthViewProps) {
  const layout = useResponsiveLayout();
  const { fontScale } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const { theme, surface } = useTheme();
  const { colors, radii, shadows, spacing, typography } = theme;

  const effectiveSurface = layout.isPhone ? 'phone' : surface;
  const metrics = allSurfaceMetrics[effectiveSurface];
  const isCard = metrics.itemUsesCard;
  const useBarFallback = shouldUseMonthBarFallback(fontScale);
  const maxSlots = layout.isCompactLandscape ? 2 : 3;

  const [selectedDay, setSelectedDay] = useState<string | null>(null);

  const weekdays = useMemo(() => getOrderedWeekdays(weekStart), [weekStart]);

  const weeks = useMemo(
    () =>
      buildMonthGridWeeks({
        anchorDate,
        weekStart,
        today,
        items,
        maxSlots,
      }),
    [anchorDate, items, maxSlots, today, weekStart],
  );

  const selectedCell = useMemo<MonthDayCell | null>(() => {
    if (!selectedDay) {
      return null;
    }
    for (const week of weeks) {
      for (const cell of week) {
        if (cell.date === selectedDay) {
          return cell;
        }
      }
    }
    return null;
  }, [selectedDay, weeks]);

  const handlePressCell = useCallback((date: string) => {
    setSelectedDay(date);
  }, []);

  const handleCloseSheet = useCallback(() => {
    setSelectedDay(null);
  }, []);

  const handleJumpToDay = useCallback(() => {
    if (!selectedDay) {
      return;
    }
    const target = selectedDay;
    setSelectedDay(null);
    onOpenDay(target);
  }, [onOpenDay, selectedDay]);

  const renderSheetItem = useCallback(
    ({ item, index }: ListRenderItemInfo<ProjectedScheduleItem>) => {
      const count = selectedCell?.items.length ?? 0;
      const isLast = index === count - 1;
      const timeLabel = formatDualEventTime(item, dualTimeZone, dateTimePrefs);
      const accentColor =
        item.kind === 'task' && item.isOverdue ? colors.statusErr : item.color;

      const rowSurfaceStyle = isCard
        ? {
            marginHorizontal: spacing.md,
            marginBottom: isLast ? 0 : metrics.itemGap,
            borderRadius: metrics.itemRadius,
            borderWidth: 1,
            borderColor: colors.borderHairline,
            backgroundColor: colors.bgElevated,
            paddingHorizontal: spacing.md,
          }
        : {
            marginHorizontal: 0,
            borderRadius: 0,
            borderBottomWidth: isLast ? 0 : 1,
            borderBottomColor: colors.borderHairline,
            backgroundColor: colors.bgCanvas,
            paddingHorizontal: metrics.contentPaddingHorizontal,
          };

      if (item.kind === 'task') {
        const titleColor = item.isOverdue
          ? colors.statusErr
          : item.isCompletedToday
            ? colors.textMuted
            : colors.textPrimary;

        const isTaskPending = Boolean(pendingTaskIds?.has(item.task.id));
        const canToggle = Boolean(onToggleTask) && !isTaskPending;

        return (
          <Pressable
            testID={`calendar-month-sheet-task-${item.task.ref}`}
            onPress={
              onSelectTask
                ? () => {
                    setSelectedDay(null);
                    onSelectTask(item);
                  }
                : undefined
            }
            accessibilityRole={onSelectTask ? 'button' : 'summary'}
            accessibilityLabel={`${item.title}, Tasks calendar`}
            style={({ pressed }) => [
              styles.sheetRow,
              rowSurfaceStyle,
              pressed && onSelectTask && { backgroundColor: colors.bgHover },
            ]}
          >
            <View style={[styles.sheetColorBar, { backgroundColor: accentColor }]} />
            {onToggleTask ? (
              <Pressable
                disabled={!canToggle}
                onPress={(e) => {
                  e.stopPropagation?.();
                  onToggleTask(item, !item.isCompletedToday);
                }}
                hitSlop={8}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: item.isCompletedToday, disabled: !canToggle }}
                accessibilityLabel={
                  item.isCompletedToday
                    ? `Mark ${item.title} not done`
                    : `Check off ${item.title}`
                }
                style={[
                  styles.sheetCheckbox,
                  {
                    borderColor: item.isCompletedToday ? colors.accent : accentColor,
                    backgroundColor: item.isCompletedToday ? colors.accent : 'transparent',
                    borderRadius: radii.xs,
                    opacity: isTaskPending ? 0.5 : 1,
                  },
                ]}
              >
                {item.isCompletedToday ? (
                  <Check size={12} color={colors.accentFg} strokeWidth={2.5} />
                ) : null}
              </Pressable>
            ) : (
              <View
                style={[
                  styles.sheetCheckbox,
                  {
                    borderColor: item.isCompletedToday ? colors.accent : accentColor,
                    backgroundColor: item.isCompletedToday ? colors.accent : 'transparent',
                    borderRadius: radii.xs,
                  },
                ]}
              >
                {item.isCompletedToday ? (
                  <Check size={12} color={colors.accentFg} strokeWidth={2.5} />
                ) : null}
              </View>
            )}
            <View style={styles.sheetRowContent}>
              <Text
                numberOfLines={2}
                style={[
                  typography.body,
                  styles.sheetRowTitle,
                  {
                    color: titleColor,
                    textDecorationLine: item.isCompletedToday ? 'line-through' : 'none',
                  },
                ]}
              >
                {item.title}
              </Text>
              <Text
                style={[
                  typography.caption,
                  { color: item.isOverdue ? colors.statusErr : colors.textSecondary },
                ]}
              >
                {item.isOverdue ? `Overdue · ${timeLabel.primary}` : `${timeLabel.primary} · Tasks`}
              </Text>
            </View>
          </Pressable>
        );
      }

      if (item.kind === 'birthday') {
        return (
          <Pressable
            testID={`calendar-month-sheet-birthday-${item.contactId}`}
            onPress={() => {
              setSelectedDay(null);
              onSelectBirthday?.(item);
            }}
            accessibilityRole="button"
            accessibilityLabel={`${item.title}, Birthdays, Read only`}
            style={({ pressed }) => [
              styles.sheetRow,
              rowSurfaceStyle,
              pressed && { backgroundColor: colors.bgHover },
            ]}
          >
            <View style={[styles.sheetColorBar, { backgroundColor: item.color }]} />
            <View style={styles.sheetRowContent}>
              <View style={styles.sheetTitleRow}>
                <Cake size={14} color={item.color} strokeWidth={1.9} />
                <Text
                  numberOfLines={2}
                  style={[typography.body, styles.sheetRowTitle, { color: colors.textPrimary }]}
                >
                  {item.title}
                </Text>
                <Lock size={12} color={colors.textMuted} strokeWidth={1.85} />
              </View>
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                All day · Birthdays · Read only
              </Text>
            </View>
          </Pressable>
        );
      }

      return (
        <Pressable
          testID={`calendar-month-sheet-event-${item.event.id}`}
          onPress={() => {
            setSelectedDay(null);
            onSelectEvent?.(item);
          }}
          accessibilityRole="button"
          accessibilityLabel={`${item.title}, ${timeLabel.primary}`}
          style={({ pressed }) => [
            styles.sheetRow,
            rowSurfaceStyle,
            pressed && { backgroundColor: colors.bgHover },
          ]}
        >
          <View style={[styles.sheetColorBar, { backgroundColor: item.color }]} />
          <View style={styles.sheetRowContent}>
            <View style={styles.sheetTitleRow}>
              <Text
                numberOfLines={2}
                style={[typography.body, styles.sheetRowTitle, { color: colors.textPrimary }]}
              >
                {item.title}
              </Text>
              {item.recurring ? (
                <Repeat size={13} color={colors.textMuted} strokeWidth={1.85} />
              ) : null}
              {item.readOnly ? (
                <Lock size={12} color={colors.textMuted} strokeWidth={1.85} />
              ) : null}
            </View>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>
              {timeLabel.primary} · {item.calendarName}
            </Text>
            {timeLabel.secondary ? (
              <Text style={[typography.caption, styles.secondaryTime, { color: colors.textMuted }]}>
                {timeLabel.secondary}
              </Text>
            ) : null}
          </View>
        </Pressable>
      );
    },
    [
      colors,
      dateTimePrefs,
      dualTimeZone,
      isCard,
      metrics.contentPaddingHorizontal,
      metrics.itemGap,
      metrics.itemRadius,
      onSelectBirthday,
      onSelectEvent,
      onSelectTask,
      onToggleTask,
      pendingTaskIds,
      radii.xs,
      selectedCell?.items.length,
      spacing.md,
      typography.body,
      typography.caption,
    ],
  );

  return (
    <View
      testID={testID}
      style={[
        styles.root,
        { backgroundColor: isCard ? colors.bgSubtle : colors.bgCanvas },
      ]}
    >
      {/* Weekday header row */}
      <View
        testID="calendar-month-weekday-header"
        style={[
          styles.weekdayRow,
          {
            backgroundColor: colors.bgCanvas,
            borderBottomColor: colors.borderHairline,
          },
        ]}
      >
        {weekdays.map((day) => (
          <View key={day.code} style={styles.weekdayCell}>
            <Text
              numberOfLines={1}
              style={[typography.caption, styles.weekdayLabel, { color: colors.textMuted }]}
            >
              {layout.isNarrowPhone ? day.narrow : day.short}
            </Text>
          </View>
        ))}
      </View>

      {/* Full-screen week rows */}
      <View style={styles.gridBody}>
        {weeks.map((week, weekIdx) => (
          <View
            key={week[0]?.date ?? `week-${weekIdx}`}
            style={[
              styles.weekRow,
              {
                borderBottomColor: colors.borderHairline,
                borderBottomWidth: weekIdx === weeks.length - 1 ? 0 : 1,
              },
            ]}
          >
            {week.map((cell, dayIdx) => {
              const isSelected = selectedDay === cell.date;
              const eventSummary =
                cell.items.length === 0
                  ? 'No events'
                  : cell.items.length === 1
                    ? '1 event'
                    : `${cell.items.length} events`;

              return (
                <Pressable
                  key={cell.date}
                  testID={`calendar-month-cell-${cell.date}`}
                  onPress={() => handlePressCell(cell.date)}
                  accessibilityRole="button"
                  accessibilityLabel={`${formatWallDate(cell.date, dateTimePrefs, 'full')}, ${eventSummary}`}
                  accessibilityState={{ selected: isSelected }}
                  style={({ pressed }) => [
                    styles.dayCell,
                    {
                      borderRightColor: colors.borderHairline,
                      borderRightWidth: dayIdx === 6 ? 0 : 1,
                      backgroundColor: isSelected
                        ? colors.selectionBg
                        : pressed
                          ? colors.bgHover
                          : cell.isCurrentMonth
                            ? isCard
                              ? colors.bgElevated
                              : colors.bgCanvas
                            : colors.bgSubtle,
                    },
                  ]}
                >
                  <View style={styles.dayHeaderRow}>
                    <View
                      style={[
                        styles.dayNumberBadge,
                        cell.isToday && { backgroundColor: colors.accent },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={[
                          typography.caption,
                          styles.dayNumberText,
                          {
                            color: cell.isToday
                              ? colors.accentFg
                              : cell.isCurrentMonth
                                ? colors.textPrimary
                                : colors.textMuted,
                          },
                        ]}
                      >
                        {cell.dayNumber}
                      </Text>
                    </View>
                  </View>

                  {useBarFallback ? (
                    cell.items.length > 0 ? (
                      <View
                        testID={`calendar-month-bars-${cell.date}`}
                        style={styles.barsContainer}
                      >
                        {cell.visibleItems.map((item) => {
                          const barColor =
                            item.kind === 'task' && item.isOverdue
                              ? colors.statusErr
                              : item.color;
                          return (
                            <View
                              key={item.key}
                              style={[
                                styles.colorBarFallback,
                                {
                                  backgroundColor: barColor,
                                  opacity:
                                    item.kind === 'task' && item.isCompletedToday ? 0.45 : 1,
                                },
                              ]}
                            />
                          );
                        })}
                        {cell.overflowCount > 0 ? (
                          <Text
                            testID={`calendar-month-more-${cell.date}`}
                            numberOfLines={1}
                            style={[styles.moreLabel, { color: colors.textSecondary }]}
                          >
                            +{cell.overflowCount}
                          </Text>
                        ) : null}
                      </View>
                    ) : null
                  ) : (
                    <View style={styles.chipsContainer}>
                      {cell.visibleItems.map((item) => {
                        const chipColor =
                          item.kind === 'task' && item.isOverdue
                            ? colors.statusErr
                            : item.color;
                        const isDoneTask =
                          item.kind === 'task' && item.isCompletedToday;
                        return (
                          <View
                            key={item.key}
                            testID={
                              item.kind === 'task'
                                ? `calendar-month-task-chip-${item.task.ref}`
                                : undefined
                            }
                            style={[
                              styles.eventChip,
                              {
                                backgroundColor: chipColor,
                                borderRadius: radii.xs,
                                opacity: isDoneTask ? 0.55 : 1,
                                height:
                                  item.kind === 'task'
                                    ? item.fixedChipHeight
                                    : 18,
                              },
                            ]}
                          >
                            <Text
                              numberOfLines={1}
                              ellipsizeMode="tail"
                              style={[
                                styles.eventChipText,
                                {
                                  color: colors.accentFg,
                                  textDecorationLine: isDoneTask ? 'line-through' : 'none',
                                },
                              ]}
                            >
                              {item.title}
                            </Text>
                          </View>
                        );
                      })}
                      {cell.overflowCount > 0 ? (
                        <Text
                          testID={`calendar-month-more-${cell.date}`}
                          numberOfLines={1}
                          style={[styles.moreLabel, { color: colors.textSecondary }]}
                        >
                          +{cell.overflowCount} more
                        </Text>
                      ) : null}
                    </View>
                  )}
                </Pressable>
              );
            })}
          </View>
        ))}
      </View>

      {/* Day detail bottom sheet */}
      <Modal
        visible={selectedCell !== null}
        transparent
        animationType="fade"
        onRequestClose={handleCloseSheet}
      >
        <View style={styles.sheetBackdropWrap}>
          <Pressable
            testID="calendar-month-sheet-backdrop"
            onPress={handleCloseSheet}
            accessibilityRole="button"
            accessibilityLabel="Close day events"
            style={[styles.sheetBackdrop, { backgroundColor: colors.overlayScrim }]}
          />
          {selectedCell ? (
            <View
              testID="calendar-month-day-sheet"
              style={[
                styles.sheetContainer,
                {
                  backgroundColor: isCard ? colors.bgSubtle : colors.bgCanvas,
                  borderTopColor: colors.borderStrong,
                  borderTopLeftRadius: effectiveSurface === 'flat' ? 0 : radii.xl,
                  borderTopRightRadius: effectiveSurface === 'flat' ? 0 : radii.xl,
                  paddingBottom: Math.max(insets.bottom, spacing.md),
                },
                effectiveSurface !== 'flat' && shadowTokenToStyle(shadows.shadowOverlay),
              ]}
            >
              {layout.isPhone ? (
                <View style={styles.grabHandleWrap}>
                  <View
                    style={[styles.grabHandle, { backgroundColor: colors.borderStrong }]}
                  />
                </View>
              ) : null}

              <View
                style={[
                  styles.sheetHeader,
                  {
                    borderBottomColor: colors.borderHairline,
                    paddingHorizontal: metrics.contentPaddingHorizontal,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  accessibilityRole="header"
                  style={[typography.heading, styles.sheetTitle, { color: colors.textPrimary }]}
                >
                  {formatWallDate(selectedCell.date, dateTimePrefs, 'full')}
                </Text>

                <Pressable
                  testID="calendar-month-sheet-open-day"
                  onPress={handleJumpToDay}
                  accessibilityRole="button"
                  accessibilityLabel="Open in Day view"
                  style={({ pressed }) => [
                    styles.openDayButton,
                    {
                      borderRadius: radii.sm,
                      backgroundColor: pressed ? colors.accentHover : colors.accent,
                    },
                  ]}
                >
                  <Text
                    style={[
                      typography.caption,
                      styles.openDayLabel,
                      { color: colors.accentFg },
                    ]}
                  >
                    Open in Day
                  </Text>
                  <ArrowRight size={13} color={colors.accentFg} strokeWidth={2.2} />
                </Pressable>

                <Pressable
                  testID="calendar-month-sheet-close"
                  onPress={handleCloseSheet}
                  accessibilityRole="button"
                  accessibilityLabel="Close day sheet"
                  style={({ pressed }) => [
                    styles.closeButton,
                    { borderRadius: radii.sm },
                    pressed && { backgroundColor: colors.bgHover },
                  ]}
                >
                  <X size={18} color={colors.textSecondary} strokeWidth={1.9} />
                </Pressable>
              </View>

              {selectedCell.items.length === 0 ? (
                <View
                  testID="calendar-month-sheet-empty"
                  style={[styles.sheetEmpty, { paddingHorizontal: metrics.contentPaddingHorizontal }]}
                >
                  <Text style={[typography.secondary, { color: colors.textMuted }]}>
                    No events scheduled on this day.
                  </Text>
                </View>
              ) : (
                <FlatList
                  testID="calendar-month-sheet-list"
                  data={selectedCell.items}
                  keyExtractor={(item) => item.key}
                  renderItem={renderSheetItem}
                  contentContainerStyle={
                    isCard ? { paddingVertical: spacing.sm } : undefined
                  }
                  style={styles.sheetList}
                />
              )}
            </View>
          ) : null}
        </View>
      </Modal>
    </View>
  );
}

export const CalendarMonthView = React.memo(CalendarMonthViewInner);

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
  },
  weekdayRow: {
    flexDirection: 'row',
    borderBottomWidth: 1,
    paddingVertical: 6,
  },
  weekdayCell: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  weekdayLabel: {
    fontWeight: '600',
    letterSpacing: 0.3,
  },
  gridBody: {
    flex: 1,
    minHeight: 0,
  },
  weekRow: {
    flex: 1,
    flexDirection: 'row',
    minHeight: 60,
  },
  dayCell: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 3,
    paddingVertical: 4,
    gap: 2,
  },
  dayHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'flex-start',
    marginBottom: 1,
  },
  dayNumberBadge: {
    minWidth: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  dayNumberText: {
    fontWeight: '600',
    fontSize: 12,
  },
  chipsContainer: {
    flex: 1,
    gap: 2,
    overflow: 'hidden',
  },
  eventChip: {
    paddingHorizontal: 4,
    paddingVertical: 1,
    justifyContent: 'center',
  },
  eventChipText: {
    fontSize: 10,
    fontWeight: '600',
  },
  barsContainer: {
    flex: 1,
    gap: 3,
    paddingTop: 2,
  },
  colorBarFallback: {
    height: 5,
    borderRadius: 2.5,
    width: '100%',
  },
  moreLabel: {
    fontSize: 10,
    fontWeight: '600',
    paddingHorizontal: 2,
  },
  sheetBackdropWrap: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheetBackdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  sheetContainer: {
    maxHeight: '55%',
    minHeight: 220,
    borderTopWidth: 1,
    overflow: 'hidden',
  },
  grabHandleWrap: {
    alignItems: 'center',
    paddingTop: 8,
    paddingBottom: 2,
  },
  grabHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  sheetTitle: {
    flex: 1,
    minWidth: 0,
  },
  openDayButton: {
    minHeight: 34,
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  openDayLabel: {
    fontWeight: '600',
  },
  closeButton: {
    minWidth: designChromeMetrics.touchTargetMin,
    minHeight: designChromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetEmpty: {
    paddingVertical: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetList: {
    flexGrow: 0,
  },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 50,
    paddingVertical: 10,
    gap: 10,
  },
  sheetColorBar: {
    width: 3.5,
    alignSelf: 'stretch',
    minHeight: TASK_CHIP_FIXED_HEIGHT,
    borderRadius: 2,
  },
  sheetCheckbox: {
    width: 20,
    height: 20,
    borderWidth: 1.75,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetRowContent: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  sheetTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  sheetRowTitle: {
    flexShrink: 1,
    fontWeight: '500',
  },
  secondaryTime: {
    fontSize: 11,
  },
});
