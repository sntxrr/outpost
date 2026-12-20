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

export interface CalendarAgendaViewProps {
  readonly items: readonly ProjectedScheduleItem[];
  readonly today: string;
  readonly anchorDate: string;
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly dualTimeZone: DualTimeZoneContext;
  readonly dateTimePrefs: Partial<CalendarDateTimePreferences>;
  readonly isLoading?: boolean;
  readonly refreshControl?: React.ReactElement;
  readonly onExpandPast: () => void;
  readonly onExpandFuture: () => void;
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
  windowStart,
  windowEnd,
  dualTimeZone,
  dateTimePrefs,
  isLoading = false,
  refreshControl,
  onExpandPast,
  onExpandFuture,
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

  const listRef = useRef<SectionList<AgendaSectionRow, AgendaDaySection>>(null);
  const lastScrolledAnchorRef = useRef<string | null>(null);
  const pastScrollLockRef = useRef<string | null>(null);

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

  // Scroll to anchorDate on first open (today) and whenever anchorDate changes explicitly.
  useEffect(() => {
    if (!anchorDate || sections.length === 0) {
      return;
    }
    if (lastScrolledAnchorRef.current === anchorDate) {
      return;
    }
    const targetIdx = sections.findIndex((sec) => sec.day >= anchorDate);
    if (targetIdx < 0) {
      return;
    }
    lastScrolledAnchorRef.current = anchorDate;
    try {
      listRef.current?.scrollToLocation({
        sectionIndex: targetIdx,
        itemIndex: 0,
        viewOffset: 0,
        animated: false,
      });
    } catch {
      // Ignore layout-not-ready errors on initial mount; onScrollToIndexFailed handles fallback.
    }
  }, [anchorDate, sections]);

  const handleScrollEndDrag = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (event.nativeEvent.contentOffset.y <= -16 && pastScrollLockRef.current !== windowStart) {
        pastScrollLockRef.current = windowStart;
        onExpandPast();
      }
    },
    [onExpandPast, windowStart],
  );

  const handleEndReached = useCallback(() => {
    onExpandFuture();
  }, [onExpandFuture]);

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

        return (
          <Pressable
            testID={`calendar-agenda-task-${scheduleItem.task.ref}`}
            onPress={() => onSelectTask?.(scheduleItem)}
            accessibilityRole="button"
            accessibilityLabel={`${scheduleItem.title}, Tasks calendar${scheduleItem.isOverdue ? ', Overdue' : ''}${scheduleItem.isCompletedToday ? ', Completed today' : ''}`}
            style={({ pressed }) => [
              styles.rowBase,
              styles.taskChipRow,
              containerSurfaceStyle,
              pressed && { backgroundColor: colors.bgHover },
            ]}
          >
            <View style={[styles.colorBar, { backgroundColor: accentColor }]} />
            <Pressable
              testID={`calendar-agenda-task-check-${scheduleItem.task.ref}`}
              onPress={(e) => {
                e.stopPropagation?.();
                onToggleTask?.(scheduleItem, !scheduleItem.isCompletedToday);
              }}
              hitSlop={8}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: scheduleItem.isCompletedToday }}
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
                },
              ]}
            >
              {scheduleItem.isCompletedToday ? (
                <Check size={12} color={colors.accentFg} strokeWidth={2.5} />
              ) : null}
            </Pressable>

            <View style={styles.rowContent}>
              <View style={styles.titleLine}>
                <Text
                  numberOfLines={1}
                  style={[
                    typography.body,
                    styles.itemTitle,
                    {
                      color: titleColor,
                      textDecorationLine: scheduleItem.isCompletedToday ? 'line-through' : 'none',
                    },
                  ]}
                >
                  {scheduleItem.title}
                </Text>
                {scheduleItem.hasRecurrence ? (
                  <Repeat size={13} color={colors.textMuted} strokeWidth={1.85} />
                ) : null}
              </View>

              <View style={styles.metaLine}>
                <Text
                  numberOfLines={1}
                  style={[
                    typography.caption,
                    { color: scheduleItem.isOverdue ? colors.statusErr : colors.textSecondary },
                  ]}
                >
                  {scheduleItem.isOverdue
                    ? `Overdue · ${timeLabel.primary}`
                    : scheduleItem.parentTitle
                      ? `${timeLabel.primary} · ${scheduleItem.parentTitle}`
                      : `${timeLabel.primary} · Tasks`}
                </Text>
              </View>
            </View>
          </Pressable>
        );
      }

      if (scheduleItem.kind === 'birthday') {
        return (
          <Pressable
            testID={`calendar-agenda-birthday-${scheduleItem.contactId}`}
            onPress={() => onSelectBirthday?.(scheduleItem)}
            accessibilityRole="button"
            accessibilityLabel={`${scheduleItem.title}, Birthdays, Read only`}
            style={({ pressed }) => [
              styles.rowBase,
              containerSurfaceStyle,
              pressed && { backgroundColor: colors.bgHover },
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
          onPress={() => onSelectEvent?.(scheduleItem)}
          accessibilityRole="button"
          accessibilityLabel={`${scheduleItem.title}, ${timeLabel.primary}, ${scheduleItem.calendarName}`}
          style={({ pressed }) => [
            styles.rowBase,
            containerSurfaceStyle,
            pressed && { backgroundColor: colors.bgHover },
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
        onPress={onExpandPast}
        accessibilityRole="button"
        accessibilityLabel="Load earlier dates"
        style={({ pressed }) => [
          styles.boundaryButton,
          {
            borderBottomColor: colors.borderHairline,
            backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
          },
        ]}
      >
        <ChevronUp size={15} color={colors.textSecondary} strokeWidth={2} />
        <Text style={[typography.caption, { color: colors.textSecondary }]}>
          Load earlier
        </Text>
      </Pressable>
    ),
    [colors.bgCanvas, colors.bgHover, colors.borderHairline, colors.textSecondary, onExpandPast, typography.caption],
  );

  const listFooter = useMemo(
    () => (
      <Pressable
        testID="calendar-agenda-load-later"
        onPress={onExpandFuture}
        accessibilityRole="button"
        accessibilityLabel="Load later dates"
        style={({ pressed }) => [
          styles.boundaryButton,
          {
            borderTopWidth: 1,
            borderTopColor: colors.borderHairline,
            borderBottomColor: 'transparent',
            backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
          },
        ]}
      >
        {isLoading ? (
          <ActivityIndicator size="small" color={colors.textMuted} />
        ) : (
          <ChevronDown size={15} color={colors.textSecondary} strokeWidth={2} />
        )}
        <Text style={[typography.caption, { color: colors.textSecondary }]}>
          Load more dates
        </Text>
      </Pressable>
    ),
    [colors.bgCanvas, colors.bgHover, colors.borderHairline, colors.textMuted, colors.textSecondary, isLoading, onExpandFuture, typography.caption],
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
      ListHeaderComponent={listHeader}
      ListFooterComponent={listFooter}
      refreshControl={refreshControl as React.ReactElement<RefreshControlProps> | undefined}
      onEndReached={handleEndReached}
      onEndReachedThreshold={0.4}
      onScrollEndDrag={handleScrollEndDrag}
      onScrollToIndexFailed={() => undefined}
      initialNumToRender={24}
      maxToRenderPerBatch={16}
      windowSize={7}
      removeClippedSubviews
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
    minHeight: 52,
    paddingVertical: 10,
    gap: 10,
  },
  taskChipRow: {
    minHeight: Math.max(44, TASK_CHIP_FIXED_HEIGHT + 16),
  },
  colorBar: {
    width: 3.5,
    alignSelf: 'stretch',
    minHeight: TASK_CHIP_FIXED_HEIGHT,
    borderRadius: 2,
  },
  taskCheckbox: {
    width: 20,
    height: 20,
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
  metaLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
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
