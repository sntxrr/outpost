import { Cake, Check, ChevronDown, ChevronUp, Lock, Repeat } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import {
  ActivityIndicator,
  Pressable,
  SectionList,
  StyleSheet,
  Text,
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
import { useResponsiveLayout } from '@/layout';
import { surfaceMetrics as allSurfaceMetrics, useTheme } from '@/theme';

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
const MAX_SCROLL_TO_INDEX_RETRIES = 3;
const ESTIMATED_ROW_HEIGHT_PT = 56;
const MAINTAIN_VISIBLE_CONTENT_POSITION = { minIndexForVisible: 0 } as const;
const AGENDA_VIEWABILITY_CONFIG = { itemVisiblePercentThreshold: 10 } as const;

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
  onToggleTask,
  testID = 'calendar-agenda-view',
}: CalendarAgendaViewProps) {
  const layout = useResponsiveLayout();
  const { theme, surface } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const effectiveSurface = layout.isPhone ? 'phone' : surface;
  const metrics = allSurfaceMetrics[effectiveSurface];
  const isCard = metrics.itemUsesCard;
  const busyFetching = isFetching || isLoading;

  const listRef = useRef<SectionList<AgendaSectionRow, AgendaDaySection>>(null);
  const initialAnchoredRef = useRef(false);
  const hasUserScrolledRef = useRef(false);
  const lastHandledScrollSeqRef = useRef<number>(0);
  const activeScrollTargetRef = useRef<{
    readonly sectionIndex: number;
    readonly seq: number;
    retriesLeft: number;
  } | null>(null);
  const pendingRetryRafRef = useRef<number | null>(null);
  const lastExpandedPastWindowRef = useRef<string | null>(null);
  const lastExpandedFutureWindowRef = useRef<string | null>(null);
  const onVisibleDateChangeRef = useRef(onVisibleDateChange);

  useEffect(() => {
    onVisibleDateChangeRef.current = onVisibleDateChange;
  }, [onVisibleDateChange]);

  useEffect(() => {
    return () => {
      if (pendingRetryRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingRetryRafRef.current);
        pendingRetryRafRef.current = null;
      }
    };
  }, []);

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

  const scrollToDateKey = useCallback(
    (dateKey: string, seq: number, animated: boolean) => {
      if (!dateKey || sections.length === 0) {
        return false;
      }
      let targetIdx = sections.findIndex((sec) => sec.day >= dateKey);
      if (targetIdx < 0) {
        targetIdx = sections.length - 1;
      }
      activeScrollTargetRef.current = {
        sectionIndex: targetIdx,
        seq,
        retriesLeft: MAX_SCROLL_TO_INDEX_RETRIES,
      };
      try {
        listRef.current?.scrollToLocation({
          sectionIndex: targetIdx,
          itemIndex: 0,
          viewOffset: 0,
          animated,
        });
      } catch {
        // Fallback handled by onScrollToIndexFailed if VirtualizedList throws.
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

  // 2) Explicit monotonic scroll requests (Today button, tab re-tap, Mini Calendar jump):
  //    always scroll even if dateKey hasn't changed since last anchor.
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

  const handleScrollToIndexFailed = useCallback(
    (info: {
      readonly index: number;
      readonly highestMeasuredFrameIndex: number;
      readonly averageItemLength: number;
    }) => {
      const activeTarget = activeScrollTargetRef.current;
      if (!activeTarget || activeTarget.retriesLeft <= 0) {
        return;
      }
      activeTarget.retriesLeft -= 1;

      const avgHeight =
        Number.isFinite(info.averageItemLength) && info.averageItemLength > 0
          ? info.averageItemLength
          : ESTIMATED_ROW_HEIGHT_PT;
      const estimatedOffset = Math.max(0, info.index * avgHeight);

      // Access inner scroll responder to pre-scroll near target before retrying scrollToLocation.
      const listInstance = listRef.current as unknown as {
        getScrollResponder?: () => {
          scrollTo?: (opts: { y: number; animated: boolean }) => void;
        } | null;
      } | null;
      listInstance?.getScrollResponder?.()?.scrollTo?.({
        y: estimatedOffset,
        animated: false,
      });

      const retry = () => {
        pendingRetryRafRef.current = null;
        if (activeScrollTargetRef.current?.seq !== activeTarget.seq) {
          return;
        }
        try {
          listRef.current?.scrollToLocation({
            sectionIndex: activeTarget.sectionIndex,
            itemIndex: 0,
            viewOffset: 0,
            animated: false,
          });
        } catch {
          // Give up quietly after retry budget is exhausted.
        }
      };

      if (typeof requestAnimationFrame === 'function') {
        pendingRetryRafRef.current = requestAnimationFrame(retry);
      } else {
        retry();
      }
    },
    [],
  );

  const handleScrollBeginDrag = useCallback(() => {
    hasUserScrolledRef.current = true;
  }, []);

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
    },
    [busyFetching, onExpandPast, windowStart],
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
      for (const token of viewableItems) {
        const section = token.section as AgendaDaySection | undefined;
        if (section?.day) {
          callback(section.day);
          return;
        }
      }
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
    [colors, dateTimePrefs, metrics.contentPaddingHorizontal, typography.caption],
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

      const containerSurfaceStyle = isCard
        ? {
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
            disabled={!onSelectTask && !canToggle}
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
                  height: scheduleItem.fixedChipHeight,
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
                  style={[
                    styles.taskCheckbox,
                    {
                      borderColor: scheduleItem.isCompletedToday ? colors.accent : accentColor,
                      backgroundColor: scheduleItem.isCompletedToday ? colors.accent : 'transparent',
                      borderRadius: radii.xs,
                      opacity: isTaskPending ? 0.5 : 1,
                    },
                  ]}
                >
                  {scheduleItem.isCompletedToday ? (
                    <Check size={11} color={colors.accentFg} strokeWidth={2.5} />
                  ) : null}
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
      onSelectBirthday,
      onSelectEvent,
      onSelectTask,
      onToggleTask,
      pendingTaskIds,
      radii.sm,
      radii.xs,
      spacing.lg,
      spacing.md,
      spacing.sm,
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
      stickySectionHeadersEnabled
      maintainVisibleContentPosition={MAINTAIN_VISIBLE_CONTENT_POSITION}
      ListHeaderComponent={listHeader}
      ListFooterComponent={listFooter}
      refreshControl={refreshControl as React.ReactElement<RefreshControlProps> | undefined}
      onEndReached={handleEndReached}
      onEndReachedThreshold={0.4}
      onScrollBeginDrag={handleScrollBeginDrag}
      onScroll={handleScroll}
      scrollEventThrottle={32}
      onScrollToIndexFailed={handleScrollToIndexFailed}
      viewabilityConfig={AGENDA_VIEWABILITY_CONFIG}
      onViewableItemsChanged={handleViewableItemsChanged}
      initialNumToRender={24}
      maxToRenderPerBatch={16}
      windowSize={7}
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
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 8,
    borderBottomWidth: 1,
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
    minHeight: 48,
    justifyContent: 'center',
    paddingVertical: 12,
  },
  rowBase: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 44,
    paddingVertical: 8,
    gap: 10,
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
    width: 112,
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
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderBottomWidth: 1,
  },
});
