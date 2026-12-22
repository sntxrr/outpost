import { Cake, Check, ChevronDown, ChevronUp, Lock, Repeat } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import {
  ActivityIndicator,
  Pressable,
  SectionList,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type RefreshControlProps,
  type SectionListData,
  type SectionListRenderItemInfo,
} from 'react-native';

import {
  formatWallDate,
  type CalendarDateTimePreferences,
} from '@/calendar-primitives';
import { TaskCheckMotion } from '@/surfaces';
import { useTheme } from '@/theme';

import {
  buildAgendaSections,
  formatDualEventTime,
  TASK_CHIP_FIXED_HEIGHT,
  type AgendaDaySection,
  type AgendaSectionRow,
  type DualTimeZoneContext,
  type ProjectedBirthdayItem,
  type ProjectedEventItem,
  type ProjectedScheduleItem,
  type ProjectedTaskItem,
} from './calendar-projection';

const NEAR_TOP_PAST_EXPAND_THRESHOLD_PT = 120;
const VISIBLE_MONTH_THROTTLE_MS = 160;
const ZONED_SUFFIX_RE = /(Z|[+-]\d{2}:?\d{2})$/i;
const MAINTAIN_VISIBLE_CONTENT_POSITION = { minIndexForVisible: 0 } as const;
const AGENDA_VIEWABILITY_CONFIG = {
  itemVisiblePercentThreshold: 10,
  minimumViewTime: 80,
} as const;

/** Fixed heights used by both rendered rows and `SectionList.getItemLayout` for jitter-free scrolling. */
export const AGENDA_LIST_HEADER_HEIGHT = 44;
export const AGENDA_SECTION_HEADER_HEIGHT = 36;
export const AGENDA_EMPTY_TODAY_ROW_HEIGHT = 48;
export const AGENDA_TASK_ROW_HEIGHT = 44;
export const AGENDA_EVENT_ROW_HEIGHT = 56;
export const AGENDA_DUAL_TZ_EVENT_ROW_HEIGHT = 64;

export interface AgendaItemLayoutMetric {
  readonly index: number;
  readonly length: number;
  readonly offset: number;
}

export interface ComputeAgendaItemLayoutsOptions {
  readonly isCard: boolean;
  readonly isDualTimeZone: boolean;
  readonly listHeaderHeight: number;
  readonly cardTopMargin: number;
  readonly cardBottomMargin: number;
  readonly cardGap: number;
  /** Accessibility font scale (defaults to 1). Row and header heights scale proportionally so Large Text never clips. */
  readonly fontScale?: number;
}

const MAX_AGENDA_FONT_SCALE = 2.5;

function normalizeAgendaFontScale(fontScale?: number): number {
  if (typeof fontScale !== 'number' || !Number.isFinite(fontScale) || fontScale <= 1) {
    return 1;
  }
  return Math.min(fontScale, MAX_AGENDA_FONT_SCALE);
}

function scaledAgendaDimension(basePt: number, fontScale?: number): number {
  const scale = normalizeAgendaFontScale(fontScale);
  return scale === 1 ? basePt : Math.ceil(basePt * scale);
}

function rowShowsSecondaryTime(row: AgendaSectionRow, isDualTimeZone: boolean): boolean {
  if (!isDualTimeZone || row.kind !== 'item' || row.item.kind !== 'event') {
    return false;
  }
  return !row.item.allDay && ZONED_SUFFIX_RE.test(row.item.rawStart.trim());
}

function computeAgendaRowContentHeight(
  row: AgendaSectionRow,
  isDualTimeZone: boolean,
  fontScale?: number,
): number {
  if (row.kind === 'empty-today') {
    return scaledAgendaDimension(AGENDA_EMPTY_TODAY_ROW_HEIGHT, fontScale);
  }
  if (row.item.kind === 'task') {
    return scaledAgendaDimension(AGENDA_TASK_ROW_HEIGHT, fontScale);
  }
  const base = rowShowsSecondaryTime(row, isDualTimeZone)
    ? AGENDA_DUAL_TZ_EVENT_ROW_HEIGHT
    : AGENDA_EVENT_ROW_HEIGHT;
  return scaledAgendaDimension(base, fontScale);
}

/**
 * Precomputes exact `{ index, length, offset }` metrics for every flattened
 * `SectionList` cell (section header + rows + zero-height section footer) so
 * fast scrolling and `scrollToLocation` are 100% deterministic without
 * `onScrollToIndexFailed` multi-step bouncing.
 */
export function computeAgendaItemLayouts(
  sections: readonly AgendaDaySection[],
  options: ComputeAgendaItemLayoutsOptions,
): readonly AgendaItemLayoutMetric[] {
  const metrics: AgendaItemLayoutMetric[] = [];
  const headerHeight = scaledAgendaDimension(AGENDA_SECTION_HEADER_HEIGHT, options.fontScale);
  let offset = Math.max(0, options.listHeaderHeight);
  let flatIndex = 0;

  for (const section of sections) {
    // 1) Section header
    metrics.push({
      index: flatIndex,
      length: headerHeight,
      offset,
    });
    offset += headerHeight;
    flatIndex += 1;

    // 2) Section rows
    const rowCount = section.data.length;
    for (let i = 0; i < rowCount; i += 1) {
      const row = section.data[i]!;
      const contentHeight = computeAgendaRowContentHeight(
        row,
        options.isDualTimeZone,
        options.fontScale,
      );
      let length = contentHeight;
      if (options.isCard && row.kind !== 'empty-today') {
        const topMargin = i === 0 ? options.cardTopMargin : 0;
        const bottomMargin = i === rowCount - 1 ? options.cardBottomMargin : options.cardGap;
        length = contentHeight + topMargin + bottomMargin;
      }
      metrics.push({ index: flatIndex, length, offset });
      offset += length;
      flatIndex += 1;
    }

    // 3) Section footer (zero height when no renderSectionFooter is supplied)
    metrics.push({ index: flatIndex, length: 0, offset });
    flatIndex += 1;
  }

  return metrics;
}

export interface AgendaScrollRequest {
  readonly dateKey: string;
  readonly seq: number;
}

export interface CalendarAgendaViewProps {
  readonly items: readonly ProjectedScheduleItem[];
  readonly today: string;
  readonly anchorDate: string;
  /** Explicit monotonic scroll request (incremented by Today, tab re-tap, and Mini Calendar jumps). */
  readonly scrollRequest?: AgendaScrollRequest;
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly dualTimeZone: DualTimeZoneContext;
  readonly dateTimePrefs: Partial<CalendarDateTimePreferences>;
  /** True once initial query data has settled (or when offline/no client). */
  readonly isDataReady?: boolean;
  /** True while any schedule query is currently in flight (guards runaway boundary fetches). */
  readonly isFetching?: boolean;
  /** Back-compat alias for `isFetching`. */
  readonly isLoading?: boolean;
  readonly pendingTaskIds?: ReadonlySet<string>;
  readonly refreshControl?: React.ReactElement;
  readonly onExpandPast: () => void;
  readonly onExpandFuture: () => void;
  readonly onVisibleDateChange?: (day: string) => void;
  readonly onSelectEvent?: (item: ProjectedEventItem) => void;
  readonly onSelectTask?: (item: ProjectedTaskItem) => void;
  readonly onSelectBirthday?: (item: ProjectedBirthdayItem) => void;
  readonly onLongPressEvent?: (item: ProjectedEventItem) => void;
  readonly onLongPressTask?: (item: ProjectedTaskItem) => void;
  readonly onLongPressBirthday?: (item: ProjectedBirthdayItem) => void;
  readonly onToggleTask?: (item: ProjectedTaskItem, nextDone: boolean) => void;
  readonly testID?: string;
}

function CalendarAgendaViewInner({
  items,
  today,
  anchorDate,
  scrollRequest,
  windowStart,
  windowEnd,
  dualTimeZone,
  dateTimePrefs,
  isDataReady = true,
  isFetching = false,
  isLoading = false,
  pendingTaskIds,
  refreshControl,
  onExpandPast,
  onExpandFuture,
  onVisibleDateChange,
  onSelectEvent,
  onSelectTask,
  onSelectBirthday,
  onLongPressEvent,
  onLongPressTask,
  onLongPressBirthday,
  onToggleTask,
  testID = 'calendar-agenda-view',
}: CalendarAgendaViewProps) {
  const { fontScale } = useWindowDimensions();
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const metrics = theme.surfaceMetrics;
  const isCard = metrics.itemUsesCard;
  const busyFetching = isFetching || isLoading;
  const textScale = normalizeAgendaFontScale(fontScale);
  const scaledListHeaderHeight = scaledAgendaDimension(AGENDA_LIST_HEADER_HEIGHT, textScale);
  const scaledSectionHeaderHeight = scaledAgendaDimension(AGENDA_SECTION_HEADER_HEIGHT, textScale);
  const scaledEmptyTodayHeight = scaledAgendaDimension(AGENDA_EMPTY_TODAY_ROW_HEIGHT, textScale);

  const listRef = useRef<SectionList<AgendaSectionRow, AgendaDaySection>>(null);
  const initialAnchoredRef = useRef(false);
  const hasUserScrolledRef = useRef(false);
  const isScrollingRef = useRef(false);
  const lastHandledScrollSeqRef = useRef<number>(0);
  const lastEmittedMonthRef = useRef<string>(anchorDate.slice(0, 7));
  const lastEmitTimeRef = useRef<number>(0);
  const pendingVisibleDayRef = useRef<string | null>(null);
  const lastExpandedPastWindowRef = useRef<string | null>(null);
  const lastExpandedFutureWindowRef = useRef<string | null>(null);
  const onVisibleDateChangeRef = useRef(onVisibleDateChange);

  useEffect(() => {
    onVisibleDateChangeRef.current = onVisibleDateChange;
  }, [onVisibleDateChange]);

  const sections = useMemo(
    () =>
      buildAgendaSections({
        startDate: windowStart,
        endDate: windowEnd,
        today,
        items,
      }),
    [items, today, windowEnd, windowStart],
  );

  const itemLayouts = useMemo(
    () =>
      computeAgendaItemLayouts(sections, {
        isCard,
        isDualTimeZone: dualTimeZone.isDual,
        listHeaderHeight: scaledListHeaderHeight,
        cardTopMargin: spacing.sm,
        cardBottomMargin: spacing.sm,
        cardGap: metrics.itemGap,
        fontScale: textScale,
      }),
    [
      dualTimeZone.isDual,
      isCard,
      metrics.itemGap,
      scaledListHeaderHeight,
      sections,
      spacing.sm,
      textScale,
    ],
  );

  const totalContentEndOffset = useMemo(() => {
    const last = itemLayouts[itemLayouts.length - 1];
    return last ? last.offset + last.length : scaledListHeaderHeight;
  }, [itemLayouts, scaledListHeaderHeight]);

  const getItemLayout = useCallback(
    (_data: SectionListData<AgendaSectionRow, AgendaDaySection>[] | null, index: number) => {
      const entry = itemLayouts[index];
      if (entry) {
        return entry;
      }
      return { length: 0, offset: totalContentEndOffset, index };
    },
    [itemLayouts, totalContentEndOffset],
  );

  const scrollToDateKey = useCallback(
    (dateKey: string, _seq: number, animated: boolean) => {
      if (!dateKey || sections.length === 0) {
        return false;
      }
      let targetIdx = sections.findIndex((sec) => sec.day >= dateKey);
      if (targetIdx < 0) {
        targetIdx = sections.length - 1;
      }
      pendingVisibleDayRef.current = null;
      lastEmittedMonthRef.current = dateKey.slice(0, 7);
      try {
        listRef.current?.scrollToLocation({
          sectionIndex: targetIdx,
          itemIndex: 0,
          viewOffset: 0,
          animated,
        });
      } catch {
        // Ignore if unmounted mid-scroll.
      }
      return true;
    },
    [sections],
  );

  // 1) Initial anchor to `today` (or initial anchorDate) strictly AFTER initial data settles,
  //    so past events loaded above today never leave Agenda stuck at the far top.
  useEffect(() => {
    if (!isDataReady || initialAnchoredRef.current || hasUserScrolledRef.current) {
      return;
    }
    const targetDate = scrollRequest?.dateKey ?? anchorDate;
    const seq = scrollRequest?.seq ?? 0;
    if (scrollToDateKey(targetDate, seq, false)) {
      initialAnchoredRef.current = true;
      if (seq > lastHandledScrollSeqRef.current) {
        lastHandledScrollSeqRef.current = seq;
      }
    }
  }, [anchorDate, isDataReady, scrollRequest?.dateKey, scrollRequest?.seq, scrollToDateKey]);

  // 2) Explicit monotonic scroll requests (Calendar nav re-tap, Mini Calendar jump):
  //    always scroll smoothly in one deterministic step even if dateKey hasn't changed.
  useEffect(() => {
    if (!scrollRequest || scrollRequest.seq <= lastHandledScrollSeqRef.current) {
      return;
    }
    if (!isDataReady && !initialAnchoredRef.current) {
      return;
    }
    if (scrollToDateKey(scrollRequest.dateKey, scrollRequest.seq, true)) {
      lastHandledScrollSeqRef.current = scrollRequest.seq;
      initialAnchoredRef.current = true;
    }
  }, [isDataReady, scrollRequest, scrollToDateKey]);

  const flushPendingVisibleMonth = useCallback(() => {
    const callback = onVisibleDateChangeRef.current;
    const pendingDay = pendingVisibleDayRef.current;
    if (!callback || !pendingDay) {
      return;
    }
    const monthKey = pendingDay.slice(0, 7);
    if (monthKey === lastEmittedMonthRef.current) {
      pendingVisibleDayRef.current = null;
      return;
    }
    lastEmittedMonthRef.current = monthKey;
    lastEmitTimeRef.current = Date.now();
    pendingVisibleDayRef.current = null;
    callback(pendingDay);
  }, []);

  const handleScrollBeginDrag = useCallback(() => {
    hasUserScrolledRef.current = true;
    isScrollingRef.current = true;
    lastEmitTimeRef.current = Date.now();
  }, []);

  const handleMomentumScrollBegin = useCallback(() => {
    isScrollingRef.current = true;
    lastEmitTimeRef.current = Date.now();
  }, []);

  const handleScrollEndDrag = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const vy = Math.abs(event.nativeEvent?.velocity?.y ?? 0);
      if (vy < 0.05) {
        isScrollingRef.current = false;
        flushPendingVisibleMonth();
      }
    },
    [flushPendingVisibleMonth],
  );

  const handleMomentumScrollEnd = useCallback(() => {
    isScrollingRef.current = false;
    flushPendingVisibleMonth();
  }, [flushPendingVisibleMonth]);

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const offsetY = event.nativeEvent.contentOffset.y;
      if (
        hasUserScrolledRef.current &&
        !busyFetching &&
        offsetY <= NEAR_TOP_PAST_EXPAND_THRESHOLD_PT &&
        lastExpandedPastWindowRef.current !== windowStart
      ) {
        lastExpandedPastWindowRef.current = windowStart;
        onExpandPast();
      }
      // On Android, flinging into the top/bottom edge can stop without firing
      // onMomentumScrollEnd; reset scroll state when reported velocity hits zero.
      const velocity = event.nativeEvent.velocity;
      if (
        isScrollingRef.current &&
        velocity !== undefined &&
        Math.abs(velocity.y) < 0.01
      ) {
        isScrollingRef.current = false;
        flushPendingVisibleMonth();
      }
    },
    [busyFetching, flushPendingVisibleMonth, onExpandPast, windowStart],
  );

  const handleEndReached = useCallback(() => {
    if (busyFetching || lastExpandedFutureWindowRef.current === windowEnd) {
      return;
    }
    lastExpandedFutureWindowRef.current = windowEnd;
    onExpandFuture();
  }, [busyFetching, onExpandFuture, windowEnd]);

  const handlePressLoadEarlier = useCallback(() => {
    if (busyFetching) {
      return;
    }
    lastExpandedPastWindowRef.current = windowStart;
    onExpandPast();
  }, [busyFetching, onExpandPast, windowStart]);

  const handlePressLoadLater = useCallback(() => {
    if (busyFetching) {
      return;
    }
    lastExpandedFutureWindowRef.current = windowEnd;
    onExpandFuture();
  }, [busyFetching, onExpandFuture, windowEnd]);

  const handleViewableItemsChanged = useCallback(
    ({ viewableItems }: { readonly viewableItems: readonly { readonly section?: unknown }[] }) => {
      const callback = onVisibleDateChangeRef.current;
      if (!callback || viewableItems.length === 0) {
        return;
      }
      let firstDay: string | null = null;
      for (const token of viewableItems) {
        const section = token.section as AgendaDaySection | undefined;
        if (section?.day) {
          firstDay = section.day;
          break;
        }
      }
      if (!firstDay) {
        return;
      }
      const monthKey = firstDay.slice(0, 7);
      if (monthKey === lastEmittedMonthRef.current) {
        pendingVisibleDayRef.current = null;
        return;
      }
      pendingVisibleDayRef.current = firstDay;
      if (isScrollingRef.current) {
        // Throttle cross-month header updates while actively scrolling so rapid flings
        // never churn ShellHeader on every frame; final month flushes on scroll settle.
        const nowMs = Date.now();
        if (nowMs - lastEmitTimeRef.current < VISIBLE_MONTH_THROTTLE_MS) {
          return;
        }
      }
      lastEmittedMonthRef.current = monthKey;
      lastEmitTimeRef.current = Date.now();
      pendingVisibleDayRef.current = null;
      callback(firstDay);
    },
    [],
  );

  const renderSectionHeader = useCallback(
    ({ section }: { section: SectionListData<AgendaSectionRow, AgendaDaySection> }) => {
      const fullDateLabel = formatWallDate(section.day, dateTimePrefs, 'full');
      const heading = section.isToday ? `Today · ${fullDateLabel}` : fullDateLabel;

      return (
        <View
          testID={`calendar-agenda-header-${section.day}`}
          style={[
            styles.sectionHeader,
            {
              height: scaledSectionHeaderHeight,
              backgroundColor: section.isToday ? colors.bgSubtle : colors.bgCanvas,
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: metrics.contentPaddingHorizontal,
            },
          ]}
        >
          <Text
            accessibilityRole="header"
            numberOfLines={1}
            style={[
              typography.caption,
              styles.sectionHeaderText,
              { color: section.isToday ? colors.accentText : colors.textSecondary },
            ]}
          >
            {heading}
          </Text>
          {section.isToday ? (
            <View style={[styles.todayDot, { backgroundColor: colors.accent }]} />
          ) : null}
        </View>
      );
    },
    [
      colors,
      dateTimePrefs,
      metrics.contentPaddingHorizontal,
      scaledSectionHeaderHeight,
      typography.caption,
    ],
  );

  const renderItem = useCallback(
    ({ item: row, index, section }: SectionListRenderItemInfo<AgendaSectionRow, AgendaDaySection>) => {
      const isLast = index === section.data.length - 1;

      if (row.kind === 'empty-today') {
        return (
          <View
            testID={`calendar-agenda-empty-today-${row.day}`}
            style={[
              styles.emptyTodayRow,
              {
                height: scaledEmptyTodayHeight,
                paddingHorizontal: metrics.contentPaddingHorizontal,
                backgroundColor: colors.bgCanvas,
                borderBottomColor: colors.borderHairline,
                borderBottomWidth: isCard ? 0 : 1,
              },
            ]}
          >
            <Text style={[typography.secondary, { color: colors.textMuted }]}>
              Nothing scheduled today
            </Text>
          </View>
        );
      }

      const scheduleItem = row.item;
      const timeLabel = formatDualEventTime(scheduleItem, dualTimeZone, dateTimePrefs);
      const rowHeight = computeAgendaRowContentHeight(row, dualTimeZone.isDual, textScale);

      const containerSurfaceStyle = isCard
        ? {
            height: rowHeight,
            marginHorizontal: spacing.md,
            marginTop: index === 0 ? spacing.sm : 0,
            marginBottom: isLast ? spacing.sm : metrics.itemGap,
            borderRadius: metrics.itemRadius,
            borderWidth: 1,
            borderColor: colors.borderHairline,
            backgroundColor: colors.bgElevated,
            paddingHorizontal: spacing.lg,
          }
        : {
            height: rowHeight,
            marginHorizontal: 0,
            borderRadius: 0,
            borderBottomWidth: isLast ? 0 : 1,
            borderBottomColor: colors.borderHairline,
            backgroundColor: colors.bgCanvas,
            paddingHorizontal: metrics.contentPaddingHorizontal,
          };

      if (scheduleItem.kind === 'task') {
        const accentColor = scheduleItem.isOverdue ? colors.statusErr : scheduleItem.color;
        const titleColor = scheduleItem.isOverdue
          ? colors.statusErr
          : scheduleItem.isCompletedToday
            ? colors.textMuted
            : colors.textPrimary;
        const isTaskPending = Boolean(pendingTaskIds?.has(scheduleItem.task.id));
        const canToggle = Boolean(onToggleTask) && !isTaskPending;

        return (
          <Pressable
            testID={`calendar-agenda-task-${scheduleItem.task.ref}`}
            onPress={onSelectTask ? () => onSelectTask(scheduleItem) : undefined}
            onLongPress={onLongPressTask ? () => onLongPressTask(scheduleItem) : undefined}
            disabled={!onSelectTask && !onLongPressTask && !canToggle}
            accessibilityRole={onSelectTask ? 'button' : 'summary'}
            accessibilityLabel={`${scheduleItem.title}, Tasks calendar${scheduleItem.isOverdue ? ', Overdue' : ''}${scheduleItem.isCompletedToday ? ', Completed today' : ''}`}
            style={({ pressed }) => [
              styles.rowBase,
              containerSurfaceStyle,
              pressed && onSelectTask && { backgroundColor: colors.bgHover },
            ]}
          >
            <View
              testID={`calendar-agenda-task-chip-${scheduleItem.task.ref}`}
              style={[
                styles.taskChipContainer,
                {
                  height: scaledAgendaDimension(scheduleItem.fixedChipHeight, textScale),
                  borderRadius: radii.sm,
                  borderColor: accentColor,
                  backgroundColor: colors.bgSubtle,
                },
              ]}
            >
              <View style={[styles.taskChipAccent, { backgroundColor: accentColor }]} />
              {onToggleTask ? (
                <Pressable
                  testID={`calendar-agenda-task-check-${scheduleItem.task.ref}`}
                  disabled={!canToggle}
                  onPress={(e) => {
                    e.stopPropagation?.();
                    onToggleTask(scheduleItem, !scheduleItem.isCompletedToday);
                  }}
                  hitSlop={8}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: scheduleItem.isCompletedToday, disabled: !canToggle }}
                  accessibilityLabel={
                    scheduleItem.isCompletedToday
                      ? `Mark ${scheduleItem.title} not done`
                      : `Check off ${scheduleItem.title}`
                  }
                >
                  <TaskCheckMotion
                    checked={scheduleItem.isCompletedToday}
                    ringColor={colors.accent}
                    ringSize={24}
                    testID={`calendar-agenda-task-motion-${scheduleItem.task.ref}`}
                  >
                    <View
                      style={[
                        styles.taskCheckbox,
                        {
                          borderColor: scheduleItem.isCompletedToday ? colors.accent : accentColor,
                          backgroundColor: scheduleItem.isCompletedToday ? colors.accent : 'transparent',
                          borderRadius: radii.xs,
                        },
                      ]}
                    >
                      {scheduleItem.isCompletedToday ? (
                        <Check size={11} color={colors.accentFg} strokeWidth={2.5} />
                      ) : null}
                    </View>
                  </TaskCheckMotion>
                </Pressable>
              ) : (
                <View
                  testID={`calendar-agenda-task-check-${scheduleItem.task.ref}`}
                  style={[
                    styles.taskCheckbox,
                    {
                      borderColor: scheduleItem.isCompletedToday ? colors.accent : accentColor,
                      backgroundColor: scheduleItem.isCompletedToday ? colors.accent : 'transparent',
                      borderRadius: radii.xs,
                    },
                  ]}
                >
                  {scheduleItem.isCompletedToday ? (
                    <Check size={11} color={colors.accentFg} strokeWidth={2.5} />
                  ) : null}
                </View>
              )}

              <Text
                numberOfLines={1}
                ellipsizeMode="tail"
                style={[
                  typography.secondary,
                  styles.taskChipTitle,
                  {
                    color: titleColor,
                    textDecorationLine: scheduleItem.isCompletedToday ? 'line-through' : 'none',
                  },
                ]}
              >
                {scheduleItem.title}
              </Text>

              {scheduleItem.hasRecurrence ? (
                <Repeat size={12} color={colors.textMuted} strokeWidth={1.85} />
              ) : null}

              <Text
                numberOfLines={1}
                style={[
                  typography.caption,
                  styles.taskChipMeta,
                  { color: scheduleItem.isOverdue ? colors.statusErr : colors.textSecondary },
                ]}
              >
                {scheduleItem.isOverdue
                  ? 'Overdue'
                  : scheduleItem.parentTitle
                    ? scheduleItem.parentTitle
                    : timeLabel.primary}
              </Text>
            </View>
          </Pressable>
        );
      }

      if (scheduleItem.kind === 'birthday') {
        return (
          <Pressable
            testID={`calendar-agenda-birthday-${scheduleItem.contactId}`}
            onPress={onSelectBirthday ? () => onSelectBirthday(scheduleItem) : undefined}
            onLongPress={
              onLongPressBirthday ? () => onLongPressBirthday(scheduleItem) : undefined
            }
            accessibilityRole={onSelectBirthday ? 'button' : 'summary'}
            accessibilityLabel={`${scheduleItem.title}, Birthdays, Read only`}
            style={({ pressed }) => [
              styles.rowBase,
              containerSurfaceStyle,
              pressed && onSelectBirthday && { backgroundColor: colors.bgHover },
            ]}
          >
            <View style={[styles.colorBar, { backgroundColor: scheduleItem.color }]} />
            <View style={styles.rowContent}>
              <View style={styles.titleLine}>
                <Cake size={14} color={scheduleItem.color} strokeWidth={1.9} />
                <Text
                  numberOfLines={1}
                  style={[typography.body, styles.itemTitle, { color: colors.textPrimary }]}
                >
                  {scheduleItem.title}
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

      // Calendar event
      return (
        <Pressable
          testID={`calendar-agenda-event-${scheduleItem.event.id}`}
          onPress={onSelectEvent ? () => onSelectEvent(scheduleItem) : undefined}
          onLongPress={onLongPressEvent ? () => onLongPressEvent(scheduleItem) : undefined}
          accessibilityRole={onSelectEvent ? 'button' : 'summary'}
          accessibilityLabel={`${scheduleItem.title}, ${timeLabel.primary}, ${scheduleItem.calendarName}`}
          style={({ pressed }) => [
            styles.rowBase,
            containerSurfaceStyle,
            pressed && onSelectEvent && { backgroundColor: colors.bgHover },
          ]}
        >
          <View style={[styles.colorBar, { backgroundColor: scheduleItem.color }]} />
          <View style={styles.timeColumn}>
            <Text
              numberOfLines={1}
              style={[
                typography.caption,
                styles.primaryTime,
                { color: scheduleItem.allDay ? colors.accentText : colors.textPrimary },
              ]}
            >
              {timeLabel.primary}
            </Text>
            {timeLabel.secondary ? (
              <Text
                testID={`calendar-agenda-secondary-time-${scheduleItem.event.id}`}
                numberOfLines={1}
                style={[typography.caption, styles.secondaryTime, { color: colors.textMuted }]}
              >
                {timeLabel.secondary}
              </Text>
            ) : null}
          </View>

          <View style={styles.rowContent}>
            <View style={styles.titleLine}>
              <Text
                numberOfLines={1}
                style={[typography.body, styles.itemTitle, { color: colors.textPrimary }]}
              >
                {scheduleItem.title}
              </Text>
              {scheduleItem.recurring ? (
                <Repeat size={13} color={colors.textMuted} strokeWidth={1.85} />
              ) : null}
              {scheduleItem.readOnly ? (
                <Lock size={12} color={colors.textMuted} strokeWidth={1.85} />
              ) : null}
            </View>
            <Text numberOfLines={1} style={[typography.caption, { color: colors.textSecondary }]}>
              {scheduleItem.location
                ? `${scheduleItem.calendarName} · ${scheduleItem.location}`
                : scheduleItem.calendarName}
            </Text>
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
      onLongPressBirthday,
      onLongPressEvent,
      onLongPressTask,
      onSelectBirthday,
      onSelectEvent,
      onSelectTask,
      onToggleTask,
      pendingTaskIds,
      radii.sm,
      radii.xs,
      scaledEmptyTodayHeight,
      spacing.lg,
      spacing.md,
      spacing.sm,
      textScale,
      typography.body,
      typography.caption,
      typography.secondary,
    ],
  );

  const listHeader = useMemo(
    () => (
      <Pressable
        testID="calendar-agenda-load-earlier"
        disabled={busyFetching}
        onPress={handlePressLoadEarlier}
        accessibilityRole="button"
        accessibilityLabel="Load earlier dates"
        style={({ pressed }) => [
          styles.boundaryButton,
          {
            height: scaledListHeaderHeight,
            borderBottomColor: colors.borderHairline,
            backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
            opacity: busyFetching ? 0.6 : 1,
          },
        ]}
      >
        <ChevronUp size={15} color={colors.textSecondary} strokeWidth={2} />
        <Text style={[typography.caption, { color: colors.textSecondary }]}>
          Load earlier
        </Text>
      </Pressable>
    ),
    [
      busyFetching,
      colors.bgCanvas,
      colors.bgHover,
      colors.borderHairline,
      colors.textSecondary,
      handlePressLoadEarlier,
      scaledListHeaderHeight,
      typography.caption,
    ],
  );

  const listFooter = useMemo(
    () => (
      <Pressable
        testID="calendar-agenda-load-later"
        disabled={busyFetching}
        onPress={handlePressLoadLater}
        accessibilityRole="button"
        accessibilityLabel="Load later dates"
        style={({ pressed }) => [
          styles.boundaryButton,
          {
            borderTopWidth: 1,
            borderTopColor: colors.borderHairline,
            borderBottomColor: 'transparent',
            backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
            opacity: busyFetching ? 0.6 : 1,
          },
        ]}
      >
        {busyFetching ? (
          <ActivityIndicator size="small" color={colors.textMuted} />
        ) : (
          <ChevronDown size={15} color={colors.textSecondary} strokeWidth={2} />
        )}
        <Text style={[typography.caption, { color: colors.textSecondary }]}>
          Load more dates
        </Text>
      </Pressable>
    ),
    [
      busyFetching,
      colors.bgCanvas,
      colors.bgHover,
      colors.borderHairline,
      colors.textMuted,
      colors.textSecondary,
      handlePressLoadLater,
      typography.caption,
    ],
  );

  return (
    <SectionList
      ref={listRef}
      testID={testID}
      sections={sections}
      keyExtractor={(row) => row.key}
      renderItem={renderItem}
      renderSectionHeader={renderSectionHeader}
      getItemLayout={getItemLayout}
      stickySectionHeadersEnabled={false}
      maintainVisibleContentPosition={MAINTAIN_VISIBLE_CONTENT_POSITION}
      bounces
      overScrollMode="always"
      ListHeaderComponent={listHeader}
      ListFooterComponent={listFooter}
      refreshControl={refreshControl as React.ReactElement<RefreshControlProps> | undefined}
      onEndReached={handleEndReached}
      onEndReachedThreshold={0.4}
      onScrollBeginDrag={handleScrollBeginDrag}
      onScrollEndDrag={handleScrollEndDrag}
      onMomentumScrollBegin={handleMomentumScrollBegin}
      onMomentumScrollEnd={handleMomentumScrollEnd}
      onScroll={handleScroll}
      scrollEventThrottle={64}
      viewabilityConfig={AGENDA_VIEWABILITY_CONFIG}
      onViewableItemsChanged={handleViewableItemsChanged}
      initialNumToRender={24}
      maxToRenderPerBatch={16}
      windowSize={9}
      removeClippedSubviews={false}
      contentContainerStyle={styles.contentContainer}
      style={[styles.list, { backgroundColor: isCard ? colors.bgSubtle : colors.bgCanvas }]}
    />
  );
}

export const CalendarAgendaView = React.memo(CalendarAgendaViewInner);

const styles = StyleSheet.create({
  list: {
    flex: 1,
  },
  contentContainer: {
    flexGrow: 1,
    paddingBottom: 24,
  },
  sectionHeader: {
    height: AGENDA_SECTION_HEADER_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: 1,
    overflow: 'hidden',
  },
  sectionHeaderText: {
    fontWeight: '600',
    letterSpacing: 0.2,
  },
  todayDot: {
    width: 7,
    height: 7,
    borderRadius: 999,
  },
  emptyTodayRow: {
    height: AGENDA_EMPTY_TODAY_ROW_HEIGHT,
    justifyContent: 'center',
  },
  rowBase: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    overflow: 'hidden',
  },
  taskChipContainer: {
    flex: 1,
    height: TASK_CHIP_FIXED_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    paddingRight: 8,
    gap: 8,
    overflow: 'hidden',
  },
  taskChipAccent: {
    width: 3.5,
    height: '100%',
  },
  taskChipTitle: {
    flex: 1,
    minWidth: 0,
    fontWeight: '500',
  },
  taskChipMeta: {
    flexShrink: 0,
    fontSize: 11,
  },
  colorBar: {
    width: 3.5,
    alignSelf: 'stretch',
    minHeight: TASK_CHIP_FIXED_HEIGHT,
    borderRadius: 2,
  },
  taskCheckbox: {
    width: 18,
    height: 18,
    borderWidth: 1.75,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  timeColumn: {
    width: 122,
    flexShrink: 0,
    gap: 2,
  },
  primaryTime: {
    fontWeight: '500',
  },
  secondaryTime: {
    fontSize: 11,
  },
  rowContent: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  titleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  itemTitle: {
    flexShrink: 1,
    fontWeight: '500',
  },
  boundaryButton: {
    height: AGENDA_LIST_HEADER_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderBottomWidth: 1,
  },
});
