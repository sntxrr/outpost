import * as Haptics from 'expo-haptics';
import { Cake, Check, Lock, Repeat } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type ListRenderItemInfo,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';

import {
  addCivilDays,
  formatWallDate,
  getOrderedWeekdays,
  type CalendarDateTimePreferences,
  type CalendarWeekStart,
} from '@/calendar-primitives';
import { useResponsiveLayout } from '@/layout';
import {
  SwipeDismissSheet,
  SwipeDismissSheetFlatList,
  TaskCheckMotion,
} from '@/surfaces';
import {
  useTheme,
} from '@/theme';

import {
  CALENDAR_LONG_PRESS_MIN_DURATION_MS,
  canDragScheduleItem,
  normalizeMonthCreateRange,
  resolveMonthCreateDragRange,
  resolveMonthGridDropDate,
  type MonthCreateDateRange,
} from './CalendarTouchGestures';
import {
  buildMonthWeekRows,
  formatDualEventTime,
  shouldUseMonthBarFallback,
  TASK_CHIP_FIXED_HEIGHT,
  type DualTimeZoneContext,
  type MonthSpanningSegment,
  type MonthWeekDayCell,
  type MonthWeekRowLayout,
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
  /** Called when a writable event chip is dragged day-to-day across Month cells (#1122). */
  readonly onDropEventDay?: (item: ProjectedEventItem, targetDate: string, originDate: string) => void;
  /** Called when a `Tasks calendar` chip is dragged to another Month cell to Snooze (#1122). */
  readonly onDropTaskDay?: (item: ProjectedTaskItem, targetDate: string) => void;
  /** Called when a user long-presses a Month date (or press-hold-drags across dates) to create an event (#1217). */
  readonly onLongPressCreate?: (range: MonthCreateDateRange) => void;
  /** Notifies parent (`CalendarScreen`) to lock horizontal period swipe while dragging. */
  readonly onDragActiveChange?: (active: boolean) => void;
  /** Called when swiping days inside the open Month day sheet crosses a month boundary (#1329). */
  readonly onAnchorDateChange?: (date: string) => void;
  /** Notifies parent (`CalendarScreen`) whether the Month day sheet is open so month-level swipe is suppressed (#1329). */
  readonly onDaySheetOpenChange?: (open: boolean) => void;
  /** Monotonic token incremented when Calendar nav re-taps Today to close any open day sheet. */
  readonly dismissSheetSeq?: number;
  readonly testID?: string;
}

type MonthPanGesture = ReturnType<typeof Gesture.Pan>;

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const MONTH_DAY_CELL_PADDING_TOP = 4;
const MONTH_DAY_HEADER_HEIGHT = 22;
const MONTH_DAY_HEADER_GAP = 2;
const MONTH_SPAN_OVERLAY_TOP =
  MONTH_DAY_CELL_PADDING_TOP + MONTH_DAY_HEADER_HEIGHT + MONTH_DAY_HEADER_GAP;
const MONTH_SPAN_BAR_HEIGHT = 18;
const MONTH_SPAN_LANE_GAP = 2;
const MONTH_SPAN_LANE_STRIDE = MONTH_SPAN_BAR_HEIGHT + MONTH_SPAN_LANE_GAP;

interface ActiveMonthDrag {
  readonly title: string;
  readonly kind: 'event' | 'task';
  readonly targetDate: string;
}

interface DraggableMonthGridChipProps {
  readonly item: ProjectedScheduleItem;
  readonly cellDate: string;
  readonly weeks: readonly (readonly MonthWeekDayCell[])[];
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly blocksExternalGesture?: MonthPanGesture | null;
  readonly onDropEventDay?: (item: ProjectedEventItem, targetDate: string, originDate: string) => void;
  readonly onDropTaskDay?: (item: ProjectedTaskItem, targetDate: string) => void;
  readonly onActiveDragChange: (drag: ActiveMonthDrag | null) => void;
}

const DraggableMonthGridChip = React.memo(function DraggableMonthGridChip({
  item,
  cellDate,
  weeks,
  cellWidth,
  cellHeight,
  blocksExternalGesture,
  onDropEventDay,
  onDropTaskDay,
  onActiveDragChange,
}: DraggableMonthGridChipProps) {
  const { theme } = useTheme();
  const { colors, radii } = theme;
  const chipColor = item.kind === 'task' && item.isOverdue ? colors.statusErr : item.color;
  const isDoneTask = item.kind === 'task' && item.isCompletedToday;
  const canDrag = canDragScheduleItem(item);

  const dragGesture = useMemo(() => {
    if (!canDrag) {
      return null;
    }
    if (item.kind === 'event' && !onDropEventDay) {
      return null;
    }
    if (item.kind === 'task' && !onDropTaskDay) {
      return null;
    }
    if (item.kind === 'birthday') {
      return null;
    }
    const testId =
      item.kind === 'event'
        ? `calendar-month-event-drag-${item.event.id}`
        : `calendar-month-task-drag-${item.task.ref}`;
    const dragKind = item.kind;
    const pan = Gesture.Pan()
      .activateAfterLongPress(CALENDAR_LONG_PRESS_MIN_DURATION_MS)
      .cancelsTouchesInView(true)
      .runOnJS(true)
      .withTestId(testId)
      .onStart(() => {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
        onActiveDragChange({ title: item.title, kind: dragKind, targetDate: cellDate });
      })
      .onUpdate((evt) => {
        const targetDate = resolveMonthGridDropDate({
          weeks,
          originDate: cellDate,
          translationX: evt.translationX,
          translationY: evt.translationY,
          cellWidth,
          cellHeight,
        });
        onActiveDragChange({ title: item.title, kind: dragKind, targetDate });
      })
      .onEnd((evt, success) => {
        onActiveDragChange(null);
        if (!success) return;
        const targetDate = resolveMonthGridDropDate({
          weeks,
          originDate: cellDate,
          translationX: evt.translationX,
          translationY: evt.translationY,
          cellWidth,
          cellHeight,
        });
        if (targetDate !== cellDate) {
          if (item.kind === 'event') {
            onDropEventDay?.(item, targetDate, cellDate);
          } else if (item.kind === 'task') {
            onDropTaskDay?.(item, targetDate);
          }
        }
      })
      .onFinalize(() => {
        onActiveDragChange(null);
      });
    if (blocksExternalGesture) {
      pan.blocksExternalGesture(blocksExternalGesture);
    }
    return pan;
  }, [
    blocksExternalGesture,
    canDrag,
    cellDate,
    cellHeight,
    cellWidth,
    item,
    onActiveDragChange,
    onDropEventDay,
    onDropTaskDay,
    weeks,
  ]);

  const isAllDayChip =
    (item.kind === 'event' && (item.allDay || item.firstDay !== item.lastDay)) ||
    item.kind === 'birthday';
  const allDayFillBg = HEX_COLOR_RE.test(chipColor) ? `${chipColor}1F` : colors.bgSubtle;

  const chip = (
    <View
      testID={
        item.kind === 'task'
          ? `calendar-month-task-chip-${item.task.ref}`
          : item.kind === 'event'
            ? `calendar-month-event-chip-${item.event.id}`
            : `calendar-month-birthday-chip-${item.contactId}`
      }
      style={[
        styles.eventChip,
        {
          backgroundColor: isAllDayChip ? allDayFillBg : chipColor,
          borderRadius: radii.xs,
          borderWidth: isAllDayChip ? 1 : 0,
          borderColor: isAllDayChip ? chipColor : 'transparent',
          opacity: isDoneTask ? 0.55 : 1,
          height: item.kind === 'task' ? item.fixedChipHeight : 18,
        },
      ]}
    >
      <Text
        numberOfLines={1}
        ellipsizeMode="clip"
        style={[
          styles.eventChipText,
          {
            color: isAllDayChip ? colors.textPrimary : colors.accentFg,
            textDecorationLine: isDoneTask ? 'line-through' : 'none',
          },
        ]}
      >
        {item.title}
      </Text>
    </View>
  );

  if (dragGesture) {
    return <GestureDetector gesture={dragGesture}>{chip}</GestureDetector>;
  }
  return chip;
});

interface DraggableMonthSpanBarProps {
  readonly segment: MonthSpanningSegment;
  readonly weekKey: string;
  readonly originDate: string;
  readonly weeks: readonly (readonly MonthWeekDayCell[])[];
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly blocksExternalGestures?: readonly MonthPanGesture[];
  readonly onPressCell: (date: string) => void;
  readonly onSelectEvent?: (item: ProjectedEventItem) => void;
  readonly onSelectTask?: (item: ProjectedTaskItem) => void;
  readonly onSelectBirthday?: (item: ProjectedBirthdayItem) => void;
  readonly onDropEventDay?: (item: ProjectedEventItem, targetDate: string, originDate: string) => void;
  readonly onDropTaskDay?: (item: ProjectedTaskItem, targetDate: string) => void;
  readonly onActiveDragChange: (drag: ActiveMonthDrag | null) => void;
}

const DraggableMonthSpanBar = React.memo(function DraggableMonthSpanBar({
  segment,
  weekKey,
  originDate,
  weeks,
  cellWidth,
  cellHeight,
  blocksExternalGestures,
  onPressCell,
  onSelectEvent,
  onSelectTask,
  onSelectBirthday,
  onDropEventDay,
  onDropTaskDay,
  onActiveDragChange,
}: DraggableMonthSpanBarProps) {
  const { theme } = useTheme();
  const { colors, radii } = theme;
  const { item, startCol, endCol, lane, continuesStart, continuesEnd } = segment;
  const chipColor = item.kind === 'task' && item.isOverdue ? colors.statusErr : item.color;
  const isDoneTask = item.kind === 'task' && item.isCompletedToday;
  const canDrag = canDragScheduleItem(item);

  const dragGesture = useMemo(() => {
    if (!canDrag) {
      return null;
    }
    if (item.kind === 'event' && !onDropEventDay) {
      return null;
    }
    if (item.kind === 'task' && !onDropTaskDay) {
      return null;
    }
    if (item.kind === 'birthday') {
      return null;
    }
    const baseTestId =
      item.kind === 'event'
        ? `calendar-month-event-drag-${item.event.id}`
        : `calendar-month-task-drag-${item.task.ref}`;
    const testId = continuesStart ? `${baseTestId}-${weekKey}` : baseTestId;
    const dragKind = item.kind;
    const pan = Gesture.Pan()
      .activateAfterLongPress(CALENDAR_LONG_PRESS_MIN_DURATION_MS)
      .cancelsTouchesInView(true)
      .runOnJS(true)
      .withTestId(testId)
      .onStart(() => {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
        onActiveDragChange({ title: item.title, kind: dragKind, targetDate: originDate });
      })
      .onUpdate((evt) => {
        const targetDate = resolveMonthGridDropDate({
          weeks,
          originDate,
          translationX: evt.translationX,
          translationY: evt.translationY,
          cellWidth,
          cellHeight,
        });
        onActiveDragChange({ title: item.title, kind: dragKind, targetDate });
      })
      .onEnd((evt, success) => {
        onActiveDragChange(null);
        if (!success) return;
        const targetDate = resolveMonthGridDropDate({
          weeks,
          originDate,
          translationX: evt.translationX,
          translationY: evt.translationY,
          cellWidth,
          cellHeight,
        });
        if (targetDate !== originDate) {
          if (item.kind === 'event') {
            onDropEventDay?.(item, targetDate, originDate);
          } else if (item.kind === 'task') {
            onDropTaskDay?.(item, targetDate);
          }
        }
      })
      .onFinalize(() => {
        onActiveDragChange(null);
      });
    if (blocksExternalGestures && blocksExternalGestures.length > 0) {
      pan.blocksExternalGesture(...blocksExternalGestures);
    }
    return pan;
  }, [
    blocksExternalGestures,
    canDrag,
    cellHeight,
    cellWidth,
    continuesStart,
    item,
    onActiveDragChange,
    onDropEventDay,
    onDropTaskDay,
    originDate,
    weekKey,
    weeks,
  ]);

  const handlePress = useCallback(() => {
    if (item.kind === 'event' && onSelectEvent) {
      onSelectEvent(item);
      return;
    }
    if (item.kind === 'task' && onSelectTask) {
      onSelectTask(item);
      return;
    }
    if (item.kind === 'birthday' && onSelectBirthday) {
      onSelectBirthday(item);
      return;
    }
    onPressCell(originDate);
  }, [item, onPressCell, onSelectBirthday, onSelectEvent, onSelectTask, originDate]);

  const allDayFillBg = HEX_COLOR_RE.test(chipColor) ? `${chipColor}1F` : colors.bgSubtle;
  const itemTestSegmentId =
    item.kind === 'event'
      ? item.event.id
      : item.kind === 'task'
        ? item.task.ref
        : item.contactId;

  const bar = (
    <Pressable
      testID={`calendar-month-span-${itemTestSegmentId}-${weekKey}`}
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityLabel={`${item.title}, multi-day event`}
      style={[
        styles.spanBar,
        {
          backgroundColor: allDayFillBg,
          borderColor: chipColor,
          borderTopWidth: 1,
          borderBottomWidth: 1,
          borderLeftWidth: continuesStart ? 0 : 1,
          borderRightWidth: continuesEnd ? 0 : 1,
          borderTopLeftRadius: continuesStart ? 0 : radii.xs,
          borderBottomLeftRadius: continuesStart ? 0 : radii.xs,
          borderTopRightRadius: continuesEnd ? 0 : radii.xs,
          borderBottomRightRadius: continuesEnd ? 0 : radii.xs,
          marginLeft: continuesStart ? 0 : 3,
          marginRight: continuesEnd ? 0 : 3,
          opacity: isDoneTask ? 0.55 : 1,
        },
      ]}
    >
      <Text
        numberOfLines={1}
        ellipsizeMode="clip"
        style={[
          styles.eventChipText,
          {
            color: colors.textPrimary,
            textDecorationLine: isDoneTask ? 'line-through' : 'none',
          },
        ]}
      >
        {item.title}
      </Text>
    </Pressable>
  );

  return (
    <View
      pointerEvents="box-none"
      style={[
        styles.spanSlot,
        {
          top: lane * MONTH_SPAN_LANE_STRIDE,
          left: `${(startCol / 7) * 100}%`,
          width: `${((endCol - startCol + 1) / 7) * 100}%`,
        },
      ]}
    >
      {dragGesture ? <GestureDetector gesture={dragGesture}>{bar}</GestureDetector> : bar}
    </View>
  );
});

interface MonthWeekRowProps {
  readonly weekRow: MonthWeekRowLayout;
  readonly weekIdx: number;
  readonly isLastWeek: boolean;
  readonly weeks: readonly (readonly MonthWeekDayCell[])[];
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly selectedDay: string | null;
  readonly activeDragTargetDate: string | null;
  readonly activeCreateRange: MonthCreateDateRange | null;
  readonly isChipDragActive: () => boolean;
  readonly useBarFallback: boolean;
  readonly isCard: boolean;
  readonly dateTimePrefs: Partial<CalendarDateTimePreferences>;
  readonly onPressCell: (date: string) => void;
  readonly onSelectEvent?: (item: ProjectedEventItem) => void;
  readonly onSelectTask?: (item: ProjectedTaskItem) => void;
  readonly onSelectBirthday?: (item: ProjectedBirthdayItem) => void;
  readonly onDropEventDay?: (item: ProjectedEventItem, targetDate: string, originDate: string) => void;
  readonly onDropTaskDay?: (item: ProjectedTaskItem, targetDate: string) => void;
  readonly onLongPressCreate?: (range: MonthCreateDateRange) => void;
  readonly onActiveDragChange: (drag: ActiveMonthDrag | null) => void;
  readonly onActiveCreateRangeChange: (range: MonthCreateDateRange | null) => void;
}

const MonthWeekRow = React.memo(function MonthWeekRow({
  weekRow,
  weekIdx,
  isLastWeek,
  weeks,
  cellWidth,
  cellHeight,
  selectedDay,
  activeDragTargetDate,
  activeCreateRange,
  isChipDragActive,
  useBarFallback,
  isCard,
  dateTimePrefs,
  onPressCell,
  onSelectEvent,
  onSelectTask,
  onSelectBirthday,
  onDropEventDay,
  onDropTaskDay,
  onLongPressCreate,
  onActiveDragChange,
  onActiveCreateRangeChange,
}: MonthWeekRowProps) {
  const { theme } = useTheme();
  const { colors, typography } = theme;
  const weekKey = weekRow.days[0]?.date ?? `week-${weekIdx}`;

  // Per-cell 350ms press-hold-drag creation gestures armed on date number headers and empty
  // cell areas; writable single-day chips and spanning bars subordinate these via blocksExternalGesture.
  const cellCreateGestures = useMemo<readonly (MonthPanGesture | null)[]>(() => {
    if (!onLongPressCreate) {
      return weekRow.days.map(() => null);
    }
    return weekRow.days.map((cell) =>
      Gesture.Pan()
        .activateAfterLongPress(CALENDAR_LONG_PRESS_MIN_DURATION_MS)
        .cancelsTouchesInView(true)
        .runOnJS(true)
        .withTestId(`calendar-month-cell-create-drag-${cell.date}`)
        .onStart(() => {
          if (isChipDragActive()) {
            return;
          }
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
          onActiveCreateRangeChange(normalizeMonthCreateRange(cell.date, cell.date));
        })
        .onUpdate((evt) => {
          if (isChipDragActive()) {
            return;
          }
          const nextRange = resolveMonthCreateDragRange({
            weeks,
            anchorDate: cell.date,
            translationX: evt.translationX,
            translationY: evt.translationY,
            cellWidth,
            cellHeight,
          });
          onActiveCreateRangeChange(nextRange);
        })
        .onEnd((evt, success) => {
          onActiveCreateRangeChange(null);
          if (!success || isChipDragActive()) return;
          const finalRange = resolveMonthCreateDragRange({
            weeks,
            anchorDate: cell.date,
            translationX: evt.translationX,
            translationY: evt.translationY,
            cellWidth,
            cellHeight,
          });
          onLongPressCreate(finalRange);
        })
        .onFinalize(() => {
          onActiveCreateRangeChange(null);
        }),
    );
  }, [
    cellHeight,
    cellWidth,
    isChipDragActive,
    onActiveCreateRangeChange,
    onLongPressCreate,
    weekRow.days,
    weeks,
  ]);

  return (
    <View
      style={[
        styles.weekRow,
        {
          borderBottomColor: colors.borderHairline,
          borderBottomWidth: isLastWeek ? 0 : 1,
        },
      ]}
    >
      {weekRow.days.map((cell, dayIdx) => {
        const isSelected = selectedDay === cell.date;
        const isDropTarget = activeDragTargetDate === cell.date;
        const isCreateRangeSelected = Boolean(
          activeCreateRange &&
            cell.date >= activeCreateRange.startDate &&
            cell.date <= activeCreateRange.endDate,
        );
        const cellCreateGesture = cellCreateGestures[dayIdx] ?? null;
        const barFallbackOverflow = Math.max(0, cell.items.length - cell.visibleItems.length);
        const eventSummary =
          cell.items.length === 0
            ? 'No events'
            : cell.items.length === 1
              ? '1 event'
              : `${cell.items.length} events`;

        const cellNode = (
          <Pressable
            testID={`calendar-month-cell-${cell.date}`}
            onPress={() => onPressCell(cell.date)}
            accessibilityRole="button"
            accessibilityLabel={`${formatWallDate(cell.date, dateTimePrefs, 'full')}, ${eventSummary}`}
            accessibilityState={{ selected: isSelected || isCreateRangeSelected }}
            style={({ pressed }) => [
              styles.dayCell,
              {
                borderRightColor: colors.borderHairline,
                borderRightWidth: dayIdx === 6 ? 0 : 1,
                backgroundColor:
                  isSelected || isDropTarget || isCreateRangeSelected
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
            <View
              testID={`calendar-month-day-header-${cell.date}`}
              style={styles.dayHeaderRow}
            >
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
                        : isCreateRangeSelected
                          ? colors.accentText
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
                  {barFallbackOverflow > 0 ? (
                    <Text
                      testID={`calendar-month-more-${cell.date}`}
                      numberOfLines={1}
                      style={[styles.moreLabel, { color: colors.textSecondary }]}
                    >
                      +{barFallbackOverflow}
                    </Text>
                  ) : null}
                </View>
              ) : null
            ) : (
              <View style={styles.chipsContainer}>
                {cell.reservedLanes > 0 ? (
                  <View
                    testID={`calendar-month-span-spacer-${cell.date}`}
                    pointerEvents="none"
                    style={{
                      height:
                        cell.reservedLanes * MONTH_SPAN_LANE_STRIDE - MONTH_SPAN_LANE_GAP,
                    }}
                  />
                ) : null}
                {cell.visibleSingleDayItems.map((item) => (
                  <DraggableMonthGridChip
                    key={item.key}
                    item={item}
                    cellDate={cell.date}
                    weeks={weeks}
                    cellWidth={cellWidth}
                    cellHeight={cellHeight}
                    blocksExternalGesture={cellCreateGesture}
                    onDropEventDay={onDropEventDay}
                    onDropTaskDay={onDropTaskDay}
                    onActiveDragChange={onActiveDragChange}
                  />
                ))}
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

        if (cellCreateGesture) {
          return (
            <GestureDetector key={cell.date} gesture={cellCreateGesture}>
              {cellNode}
            </GestureDetector>
          );
        }
        return <React.Fragment key={cell.date}>{cellNode}</React.Fragment>;
      })}

      {!useBarFallback && weekRow.visibleSegments.length > 0 ? (
        <View pointerEvents="box-none" style={styles.spanningOverlay}>
          {weekRow.visibleSegments.map((segment) => {
            const coveredCreateGestures: MonthPanGesture[] = [];
            for (let col = segment.startCol; col <= segment.endCol; col += 1) {
              const g = cellCreateGestures[col];
              if (g) {
                coveredCreateGestures.push(g);
              }
            }
            return (
              <DraggableMonthSpanBar
                key={`${segment.item.key}::${weekKey}`}
                segment={segment}
                weekKey={weekKey}
                originDate={weekRow.days[segment.startCol]?.date ?? weekKey}
                weeks={weeks}
                cellWidth={cellWidth}
                cellHeight={cellHeight}
                blocksExternalGestures={coveredCreateGestures}
                onPressCell={onPressCell}
                onSelectEvent={onSelectEvent}
                onSelectTask={onSelectTask}
                onSelectBirthday={onSelectBirthday}
                onDropEventDay={onDropEventDay}
                onDropTaskDay={onDropTaskDay}
                onActiveDragChange={onActiveDragChange}
              />
            );
          })}
        </View>
      ) : null}
    </View>
  );
});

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
  onDropEventDay,
  onDropTaskDay,
  onLongPressCreate,
  onDragActiveChange,
  onAnchorDateChange,
  onDaySheetOpenChange,
  dismissSheetSeq,
  testID = 'calendar-month-view',
}: CalendarMonthViewProps) {
  const layout = useResponsiveLayout();
  const { fontScale } = useWindowDimensions();
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const metrics = theme.surfaceMetrics;
  const isCard = metrics.itemUsesCard;
  const useBarFallback = shouldUseMonthBarFallback(fontScale);
  const maxSlots = layout.isTablet ? 4 : layout.isCompactLandscape ? 2 : 3;

  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const lastDismissSheetSeqRef = useRef<number | undefined>(dismissSheetSeq);
  useEffect(() => {
    if (dismissSheetSeq !== undefined && dismissSheetSeq !== lastDismissSheetSeqRef.current) {
      lastDismissSheetSeqRef.current = dismissSheetSeq;
      setSelectedDay(null);
    }
  }, [dismissSheetSeq]);

  useEffect(() => {
    onDaySheetOpenChange?.(selectedDay !== null);
  }, [onDaySheetOpenChange, selectedDay]);

  useEffect(() => () => {
    onDaySheetOpenChange?.(false);
  }, [onDaySheetOpenChange]);
  const [activeDrag, setActiveDrag] = useState<ActiveMonthDrag | null>(null);
  const [activeCreateRange, setActiveCreateRange] = useState<MonthCreateDateRange | null>(null);
  const activeChipDragRef = useRef(false);
  const activeCreateDragRef = useRef(false);
  const [gridSize, setGridSize] = useState<{ readonly width: number; readonly height: number }>({
    width: 0,
    height: 0,
  });

  const handleActiveDragChange = useCallback(
    (next: ActiveMonthDrag | null) => {
      activeChipDragRef.current = next !== null;
      setActiveDrag(next);
      onDragActiveChange?.(activeChipDragRef.current || activeCreateDragRef.current);
    },
    [onDragActiveChange],
  );

  const isChipDragActive = useCallback(() => activeChipDragRef.current, []);

  const handleActiveCreateRangeChange = useCallback(
    (next: MonthCreateDateRange | null) => {
      activeCreateDragRef.current = next !== null;
      setActiveCreateRange(next);
      onDragActiveChange?.(activeChipDragRef.current || activeCreateDragRef.current);
    },
    [onDragActiveChange],
  );

  const handleGridLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (width > 0 && height > 0) {
      setGridSize({ width, height });
    }
  }, []);

  const weekdays = useMemo(() => getOrderedWeekdays(weekStart), [weekStart]);

  const weekRows = useMemo(
    () =>
      buildMonthWeekRows({
        anchorDate,
        weekStart,
        today,
        items,
        maxSlots,
      }),
    [anchorDate, items, maxSlots, today, weekStart],
  );

  const weeks = useMemo(() => weekRows.map((row) => row.days), [weekRows]);

  const selectedCell = useMemo<{
    readonly date: string;
    readonly items: readonly ProjectedScheduleItem[];
  } | null>(() => {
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
    return {
      date: selectedDay,
      items: items.filter((item) => item.firstDay <= selectedDay && item.lastDay >= selectedDay),
    };
  }, [items, selectedDay, weeks]);

  const handlePressCell = useCallback((date: string) => {
    setSelectedDay(date);
  }, []);

  const handleCloseSheet = useCallback(() => {
    setSelectedDay(null);
  }, []);

  const handleSwipeDaySheetHorizontal = useCallback(
    (direction: -1 | 1) => {
      if (!selectedDay) {
        return;
      }
      const nextDay = addCivilDays(selectedDay, direction);
      setSelectedDay(nextDay);
      if (nextDay.slice(0, 7) !== anchorDate.slice(0, 7)) {
        onAnchorDateChange?.(nextDay);
      }
    },
    [anchorDate, onAnchorDateChange, selectedDay],
  );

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
                testID={`calendar-month-sheet-task-check-${item.task.ref}`}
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
              >
                <TaskCheckMotion
                  checked={item.isCompletedToday}
                  ringColor={colors.accent}
                  ringSize={26}
                  testID={`calendar-month-sheet-task-motion-${item.task.ref}`}
                >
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
                </TaskCheckMotion>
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
      <View testID="calendar-month-grid-body" onLayout={handleGridLayout} style={styles.gridBody}>
        {/* Overlay drag target banner (position: absolute so cellHeight never shifts mid-drag) */}
        {activeDrag ? (
          <View
            testID="calendar-month-drag-banner"
            pointerEvents="none"
            style={[
              styles.dragBanner,
              {
                backgroundColor: colors.selectionBg,
                borderBottomColor: colors.accent,
                paddingHorizontal: metrics.contentPaddingHorizontal,
              },
            ]}
          >
            <Text numberOfLines={1} style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
              {activeDrag.kind === 'task' ? 'Snooze' : 'Move'} “{activeDrag.title}” to{' '}
              {formatWallDate(activeDrag.targetDate, dateTimePrefs, 'medium') || activeDrag.targetDate}
            </Text>
          </View>
        ) : null}
        {activeCreateRange && !activeDrag ? (
          <View
            testID="calendar-month-create-banner"
            pointerEvents="none"
            style={[
              styles.dragBanner,
              {
                backgroundColor: colors.selectionBg,
                borderBottomColor: colors.accent,
                paddingHorizontal: metrics.contentPaddingHorizontal,
              },
            ]}
          >
            <Text numberOfLines={1} style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
              {activeCreateRange.isMultiDay
                ? `New all-day event · ${formatWallDate(activeCreateRange.startDate, dateTimePrefs, 'short') || activeCreateRange.startDate} – ${formatWallDate(activeCreateRange.endDate, dateTimePrefs, 'short') || activeCreateRange.endDate} (${activeCreateRange.dayCount} days)`
                : `New event · ${formatWallDate(activeCreateRange.startDate, dateTimePrefs, 'medium') || activeCreateRange.startDate}`}
            </Text>
          </View>
        ) : null}
        {weekRows.map((weekRow, weekIdx) => {
          const weekKey = weekRow.days[0]?.date ?? `week-${weekIdx}`;
          const cellWidth =
            gridSize.width > 0 ? gridSize.width / 7 : Math.max(48, layout.windowWidth / 7);
          const cellHeight =
            gridSize.height > 0 && weekRows.length > 0 ? gridSize.height / weekRows.length : 84;
          return (
            <MonthWeekRow
              key={weekKey}
              weekRow={weekRow}
              weekIdx={weekIdx}
              isLastWeek={weekIdx === weekRows.length - 1}
              weeks={weeks}
              cellWidth={cellWidth}
              cellHeight={cellHeight}
              selectedDay={selectedDay}
              activeDragTargetDate={activeDrag?.targetDate ?? null}
              activeCreateRange={activeCreateRange}
              isChipDragActive={isChipDragActive}
              useBarFallback={useBarFallback}
              isCard={isCard}
              dateTimePrefs={dateTimePrefs}
              onPressCell={handlePressCell}
              onSelectEvent={onSelectEvent}
              onSelectTask={onSelectTask}
              onSelectBirthday={onSelectBirthday}
              onDropEventDay={onDropEventDay}
              onDropTaskDay={onDropTaskDay}
              onLongPressCreate={onLongPressCreate}
              onActiveDragChange={handleActiveDragChange}
              onActiveCreateRangeChange={handleActiveCreateRangeChange}
            />
          );
        })}
      </View>

      {/* Day detail bottom sheet (SwipeDismissSheet: swipe up on grip to jump to Day, swipe down to dismiss, swipe left/right to step days) */}
      <SwipeDismissSheet
        visible={selectedCell !== null}
        onDismiss={handleCloseSheet}
        onSwipeUp={handleJumpToDay}
        onSwipeHorizontal={handleSwipeDaySheetHorizontal}
        presentation="sheet"
        maxHeightRatio={0.55}
        backdropAccessibilityLabel="Close day events"
        testID="calendar-month-day-sheet-host"
        sheetTestID="calendar-month-day-sheet"
        sheetStyle={{
          backgroundColor: isCard ? colors.bgSubtle : colors.bgCanvas,
          borderTopLeftRadius: effectiveSurface === 'flat' ? 0 : radii.xl,
          borderTopRightRadius: effectiveSurface === 'flat' ? 0 : radii.xl,
        }}
      >
        {selectedCell ? (
          <View style={styles.sheetInner}>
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
              <Text
                testID="calendar-month-sheet-swipe-hint"
                accessible
                accessibilityHint="Opens this date in Day view"
                accessibilityActions={[{ name: 'activate', label: 'Open in Day' }]}
                onAccessibilityAction={(evt) => {
                  if (evt.nativeEvent.actionName === 'activate') {
                    handleJumpToDay();
                  }
                }}
                style={[typography.micro, { color: colors.textMuted }]}
              >
                Swipe up for Day
              </Text>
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
              <SwipeDismissSheetFlatList
                testID="calendar-month-sheet-list"
                gestureTestID="calendar-month-sheet-list-native"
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
      </SwipeDismissSheet>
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
  dragBanner: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 20,
    paddingVertical: 6,
    borderBottomWidth: 1,
  },
  gridBody: {
    flex: 1,
    minHeight: 0,
    position: 'relative',
  },
  weekRow: {
    flex: 1,
    flexDirection: 'row',
    minHeight: 60,
    position: 'relative',
  },
  spanningOverlay: {
    position: 'absolute',
    top: MONTH_SPAN_OVERLAY_TOP,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 5,
  },
  spanSlot: {
    position: 'absolute',
    height: MONTH_SPAN_BAR_HEIGHT,
  },
  spanBar: {
    height: MONTH_SPAN_BAR_HEIGHT,
    paddingHorizontal: 4,
    justifyContent: 'center',
    overflow: 'hidden',
  },
  dayCell: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 3,
    paddingTop: MONTH_DAY_CELL_PADDING_TOP,
    paddingBottom: 4,
    gap: MONTH_DAY_HEADER_GAP,
  },
  dayHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'flex-start',
    height: MONTH_DAY_HEADER_HEIGHT,
    alignItems: 'center',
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
    paddingHorizontal: 3,
    paddingVertical: 0,
    justifyContent: 'center',
    overflow: 'hidden',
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
  sheetInner: {
    flexShrink: 1,
    minHeight: 200,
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
