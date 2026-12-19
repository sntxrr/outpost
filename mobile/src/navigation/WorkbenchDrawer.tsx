import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Pin,
  PinOff,
  Plus,
  X,
} from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { shadowTokenToStyle } from '../surfaces';
import {
  syntheticTaskLists,
  syntheticTasks,
  syntheticWorkbench,
} from '../synthetic';
import { useTheme } from '../theme';

export interface WorkbenchDrawerProps {
  readonly onClose: () => void;
}

type WorkbenchTab = 'tasks' | 'scratchpad';

const WEEKDAY_HEADERS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'] as const;
const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

// Deterministic prototype "today" matching synthetic fixtures (Dec 18, 2026).
const TODAY_YEAR = 2026;
const TODAY_MONTH = 11; // 0-indexed (December)
const TODAY_DAY = 18;

interface CalendarDayCell {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly inCurrentMonth: boolean;
  readonly isToday: boolean;
}

interface CalendarWeekRow {
  readonly weekNumber: number;
  readonly days: readonly CalendarDayCell[];
}

function getIsoWeekNumber(date: Date): number {
  const utc = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  return Math.ceil(((utc.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}

function buildMonthGrid(year: number, month: number): readonly CalendarWeekRow[] {
  const firstOfMonth = new Date(year, month, 1);
  const startDayOfWeek = firstOfMonth.getDay(); // 0 = Sunday
  const gridStart = new Date(year, month, 1 - startDayOfWeek);
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const totalWeeks = Math.ceil((startDayOfWeek + daysInMonth) / 7);

  const weeks: CalendarWeekRow[] = [];
  for (let w = 0; w < totalWeeks; w++) {
    const days: CalendarDayCell[] = [];
    for (let d = 0; d < 7; d++) {
      const cellDate = new Date(
        gridStart.getFullYear(),
        gridStart.getMonth(),
        gridStart.getDate() + w * 7 + d,
      );
      const cellYear = cellDate.getFullYear();
      const cellMonth = cellDate.getMonth();
      const cellDay = cellDate.getDate();
      days.push({
        year: cellYear,
        month: cellMonth,
        day: cellDay,
        inCurrentMonth: cellMonth === month && cellYear === year,
        isToday:
          cellYear === TODAY_YEAR &&
          cellMonth === TODAY_MONTH &&
          cellDay === TODAY_DAY,
      });
    }
    // Use Thursday of the week for canonical ISO week numbering.
    const thursday = days[4]!;
    const weekNumber = getIsoWeekNumber(
      new Date(thursday.year, thursday.month, thursday.day),
    );
    weeks.push({ weekNumber, days });
  }
  return weeks;
}

/**
 * Tablet-only Workbench side drawer (available from 768pt per ADR-0035),
 * matching Outpost web's Workbench layout:
 * - Compact Micro Calendar pinned at top with ISO week numbers and month navigation
 * - Tabbed tool switcher (`Tasks` | `Scratchpad`) underneath so each tool has room to breathe
 */
export function WorkbenchDrawer({ onClose }: WorkbenchDrawerProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, shadows, spacing, radii, typography, surfaceMetrics } = theme;

  const [pinned, setPinned] = useState(false);
  const [activeTab, setActiveTab] = useState<WorkbenchTab>('tasks');
  const [calYear, setCalYear] = useState(TODAY_YEAR);
  const [calMonth, setCalMonth] = useState(TODAY_MONTH);
  const [selectedDateKey, setSelectedDateKey] = useState(
    `${TODAY_YEAR}-${TODAY_MONTH}-${TODAY_DAY}`,
  );
  const [scratchpad, setScratchpad] = useState(syntheticWorkbench.scratchpad);
  const [completedIds, setCompletedIds] = useState<ReadonlySet<string>>(
    () => new Set(syntheticTasks.filter((t) => t.column_id === 'done').map((t) => t.id)),
  );
  const [collapsedListIds, setCollapsedListIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const monthWeeks = useMemo(() => buildMonthGrid(calYear, calMonth), [calYear, calMonth]);

  const stepMonth = (delta: number) => {
    const next = new Date(calYear, calMonth + delta, 1);
    setCalYear(next.getFullYear());
    setCalMonth(next.getMonth());
  };

  const jumpToToday = () => {
    setCalYear(TODAY_YEAR);
    setCalMonth(TODAY_MONTH);
    setSelectedDateKey(`${TODAY_YEAR}-${TODAY_MONTH}-${TODAY_DAY}`);
  };

  const toggleTask = (taskId: string) => {
    setCompletedIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) {
        next.delete(taskId);
      } else {
        next.add(taskId);
      }
      return next;
    });
  };

  const toggleListCollapsed = (listId: string) => {
    setCollapsedListIds((prev) => {
      const next = new Set(prev);
      if (next.has(listId)) {
        next.delete(listId);
      } else {
        next.add(listId);
      }
      return next;
    });
  };

  const isInsetDrawer = effectiveSurface === 'inset' || effectiveSurface === 'hybrid';

  return (
    <View
      testID="workbench-drawer"
      accessibilityLabel="Workbench"
      style={[
        styles.drawer,
        isInsetDrawer
          ? [
              {
                backgroundColor: colors.bgCanvas,
                top: surfaceMetrics.workSurfaceMargin,
                right: surfaceMetrics.workSurfaceMargin,
                bottom: surfaceMetrics.workSurfaceMargin,
                borderRadius: surfaceMetrics.workSurfaceRadius,
              },
              shadowTokenToStyle(shadows.shadowOverlay),
            ]
          : [
              {
                backgroundColor: colors.bgSidebar,
                top: 0,
                right: 0,
                bottom: 0,
                borderLeftWidth: 1,
                borderLeftColor: colors.borderStrong,
              },
              shadowTokenToStyle(shadows.shadowOverlay),
            ],
      ]}
    >
      <View
        style={[
          styles.drawerInner,
          isInsetDrawer && {
            borderRadius: surfaceMetrics.workSurfaceRadius,
            overflow: 'hidden',
          },
        ]}
      >
        {/* Header */}
        <View
          style={[
            styles.header,
            {
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: spacing.md,
            },
          ]}
        >
          <Text style={[typography.heading, { color: colors.textPrimary }]}>
            Workbench
          </Text>
          <View style={styles.headerActions}>
            <Pressable
              testID="workbench-pin-button"
              onPress={() => setPinned((prev) => !prev)}
              accessibilityRole="button"
              accessibilityLabel={pinned ? 'Unpin Workbench' : 'Pin Workbench'}
              accessibilityState={{ selected: pinned }}
              style={({ pressed }) => [
                styles.iconButton,
                { borderRadius: radii.sm },
                pressed && { backgroundColor: colors.bgHover },
              ]}
            >
              {pinned ? (
                <Pin size={16} color={colors.accentText} strokeWidth={1.9} />
              ) : (
                <PinOff size={16} color={colors.textSecondary} strokeWidth={1.8} />
              )}
            </Pressable>
            <Pressable
              testID="workbench-close-button"
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel="Close Workbench"
              style={({ pressed }) => [
                styles.iconButton,
                { borderRadius: radii.sm },
                pressed && { backgroundColor: colors.bgHover },
              ]}
            >
              <X size={17} color={colors.textSecondary} strokeWidth={1.9} />
            </Pressable>
          </View>
        </View>

        {/* Pinned Micro Calendar at top */}
        <View
          testID="workbench-micro-calendar"
          style={[
            styles.calendarWrap,
            {
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.sm + 2,
            },
          ]}
        >
          <View style={styles.calendarHeader}>
            <Text style={[typography.bodySemibold, { color: colors.textPrimary }]}>
              {`${MONTH_NAMES[calMonth]} ${calYear}`}
            </Text>
            <View style={styles.calendarNav}>
              <Pressable
                testID="workbench-cal-prev"
                onPress={() => stepMonth(-1)}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel="Previous month"
                style={styles.calNavBtn}
              >
                <ChevronLeft size={15} color={colors.textSecondary} />
              </Pressable>
              <Pressable
                testID="workbench-cal-today"
                onPress={jumpToToday}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel="Jump to today"
                style={styles.calTodayBtn}
              >
                <Text style={[typography.caption, { color: colors.textSecondary }]}>
                  Today
                </Text>
              </Pressable>
              <Pressable
                testID="workbench-cal-next"
                onPress={() => stepMonth(1)}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel="Next month"
                style={styles.calNavBtn}
              >
                <ChevronRight size={15} color={colors.textSecondary} />
              </Pressable>
            </View>
          </View>

          {/* Day-of-week header row */}
          <View style={styles.calRow}>
            <View
              style={[
                styles.weekCol,
                { borderRightColor: colors.borderHairline },
              ]}
            >
              <Text style={[typography.micro, { color: colors.textMuted }]}>W</Text>
            </View>
            {WEEKDAY_HEADERS.map((letter, idx) => (
              <View key={`${letter}-${idx}`} style={styles.dayCell}>
                <Text style={[typography.micro, { color: colors.textMuted }]}>
                  {letter}
                </Text>
              </View>
            ))}
          </View>

          {/* Month week rows */}
          {monthWeeks.map((week) => (
            <View key={week.weekNumber} style={styles.calRow}>
              <View
                style={[
                  styles.weekCol,
                  { borderRightColor: colors.borderHairline },
                ]}
              >
                <Text
                  style={[
                    typography.micro,
                    styles.tabular,
                    { color: colors.textMuted },
                  ]}
                >
                  {week.weekNumber}
                </Text>
              </View>
              {week.days.map((cell) => {
                const key = `${cell.year}-${cell.month}-${cell.day}`;
                const isSelected = selectedDateKey === key;
                return (
                  <Pressable
                    key={key}
                    onPress={() => setSelectedDateKey(key)}
                    style={styles.dayCell}
                  >
                    <View
                      style={[
                        styles.dayPill,
                        cell.isToday && { backgroundColor: colors.accent },
                        !cell.isToday &&
                          isSelected && {
                            backgroundColor: colors.selectionBg,
                            borderWidth: 1,
                            borderColor: colors.selectionBorder,
                          },
                      ]}
                    >
                      <Text
                        style={[
                          typography.micro,
                          styles.tabular,
                          {
                            color: cell.isToday
                              ? colors.accentFg
                              : cell.inCurrentMonth
                                ? colors.textPrimary
                                : colors.textMuted,
                            fontWeight: cell.isToday ? '700' : '400',
                          },
                        ]}
                      >
                        {cell.day}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          ))}
        </View>

        {/* Tabbed tools: Tasks | Scratchpad */}
        <View
          accessibilityRole="tablist"
          style={[styles.tabBar, { borderBottomColor: colors.borderHairline }]}
        >
          {(
            [
              { id: 'tasks', label: 'Tasks' },
              { id: 'scratchpad', label: 'Scratchpad' },
            ] as const
          ).map((tab, idx) => {
            const active = activeTab === tab.id;
            return (
              <Pressable
                key={tab.id}
                testID={`workbench-tab-${tab.id}`}
                onPress={() => setActiveTab(tab.id)}
                accessibilityRole="tab"
                accessibilityLabel={tab.label}
                accessibilityState={{ selected: active }}
                style={[
                  styles.tabButton,
                  idx === 0 && {
                    borderRightWidth: 1,
                    borderRightColor: colors.borderHairline,
                  },
                  {
                    backgroundColor: active ? colors.bgCanvas : colors.bgSubtle,
                  },
                ]}
              >
                <Text
                  style={[
                    typography.caption,
                    {
                      color: active ? colors.textPrimary : colors.textSecondary,
                      fontWeight: active ? '600' : '500',
                    },
                  ]}
                >
                  {tab.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {/* Active tab content */}
        {activeTab === 'tasks' ? (
          <ScrollView
            testID="workbench-tasks-pane"
            style={styles.tabBody}
            contentContainerStyle={{ paddingBottom: spacing.xl }}
            showsVerticalScrollIndicator={false}
          >
            <View
              style={[
                styles.tasksHeaderBar,
                {
                  borderBottomColor: colors.borderHairline,
                  paddingHorizontal: spacing.md,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                All tasks
              </Text>
              <Text
                style={[
                  typography.micro,
                  styles.tabular,
                  { color: colors.textMuted },
                ]}
              >
                {`${syntheticTasks.filter((t) => !completedIds.has(t.id)).length} open`}
              </Text>
            </View>

            {syntheticTaskLists.map((list) => {
              const listTasks = syntheticTasks.filter(
                (t) => t.list_id === list.id && !completedIds.has(t.id),
              );
              const collapsed = collapsedListIds.has(list.id);

              return (
                <View
                  key={list.id}
                  style={[
                    styles.listGroup,
                    { borderBottomColor: colors.borderHairline },
                  ]}
                >
                  <Pressable
                    onPress={() => toggleListCollapsed(list.id)}
                    style={[
                      styles.listGroupHeader,
                      { paddingHorizontal: spacing.md },
                    ]}
                  >
                    <View style={styles.listGroupTitleRow}>
                      {collapsed ? (
                        <ChevronRight size={13} color={colors.textMuted} />
                      ) : (
                        <ChevronDown size={13} color={colors.textMuted} />
                      )}
                      <Text
                        style={[typography.caption, { color: colors.textSecondary }]}
                      >
                        {list.name}
                      </Text>
                    </View>
                    <View
                      style={[
                        styles.countBadge,
                        { backgroundColor: colors.badgeBg, borderRadius: radii.pill },
                      ]}
                    >
                      <Text
                        style={[
                          typography.micro,
                          styles.tabular,
                          { color: colors.badgeText },
                        ]}
                      >
                        {listTasks.length}
                      </Text>
                    </View>
                  </Pressable>

                  {!collapsed ? (
                    <View style={{ paddingHorizontal: spacing.md, paddingBottom: spacing.sm }}>
                      {listTasks.map((task) => {
                        const checked = completedIds.has(task.id);
                        return (
                          <Pressable
                            key={task.id}
                            testID={`workbench-task-${task.id}`}
                            onPress={() => toggleTask(task.id)}
                            accessibilityRole="checkbox"
                            accessibilityLabel={task.title}
                            accessibilityState={{ checked }}
                            style={styles.taskRow}
                          >
                            <View
                              style={[
                                styles.circleCheck,
                                {
                                  borderColor: checked
                                    ? colors.accent
                                    : colors.borderStrong,
                                  backgroundColor: checked
                                    ? colors.accent
                                    : 'transparent',
                                },
                              ]}
                            >
                              {checked ? (
                                <Check
                                  size={10}
                                  color={colors.accentFg}
                                  strokeWidth={3}
                                />
                              ) : null}
                            </View>
                            <Text
                              numberOfLines={2}
                              style={[
                                typography.secondary,
                                styles.taskTitle,
                                {
                                  color: checked
                                    ? colors.textMuted
                                    : colors.textPrimary,
                                  textDecorationLine: checked
                                    ? 'line-through'
                                    : 'none',
                                },
                              ]}
                            >
                              {task.title}
                            </Text>
                          </Pressable>
                        );
                      })}

                      <View style={styles.addTaskRow}>
                        <Plus size={13} color={colors.textMuted} />
                        <Text style={[typography.micro, { color: colors.textMuted }]}>
                          Add task
                        </Text>
                      </View>
                    </View>
                  ) : null}
                </View>
              );
            })}
          </ScrollView>
        ) : (
          <View
            testID="workbench-scratchpad-pane"
            style={[styles.scratchpadPane, { padding: spacing.md }]}
          >
            <TextInput
              testID="workbench-scratchpad-input"
              value={scratchpad}
              onChangeText={setScratchpad}
              multiline
              textAlignVertical="top"
              accessibilityLabel="Scratchpad"
              placeholder="Jot down quick notes..."
              placeholderTextColor={colors.textMuted}
              style={[
                typography.body,
                styles.scratchpadInput,
                {
                  color: colors.textPrimary,
                  backgroundColor: colors.bgCanvas,
                  borderColor: colors.borderHairline,
                  borderRadius: radii.sm,
                  padding: spacing.md,
                },
              ]}
            />
          </View>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  drawer: {
    position: 'absolute',
    width: 312,
    minHeight: 0,
    zIndex: 25,
  },
  drawerInner: {
    flex: 1,
    minHeight: 0,
  },
  header: {
    height: 46,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: 1,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  iconButton: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  calendarWrap: {
    borderBottomWidth: 1,
    gap: 4,
  },
  calendarHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  calendarNav: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  calNavBtn: {
    width: 24,
    height: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  calTodayBtn: {
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  calRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  weekCol: {
    width: 26,
    alignItems: 'center',
    justifyContent: 'center',
    borderRightWidth: 1,
    marginRight: 4,
    paddingVertical: 3,
  },
  dayCell: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 2,
  },
  dayPill: {
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  tabBar: {
    flexDirection: 'row',
    borderBottomWidth: 1,
  },
  tabButton: {
    flex: 1,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabBody: {
    flex: 1,
    minHeight: 0,
  },
  tasksHeaderBar: {
    height: 36,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: 1,
  },
  listGroup: {
    borderBottomWidth: 1,
  },
  listGroupHeader: {
    height: 36,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  listGroupTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  countBadge: {
    minWidth: 20,
    paddingHorizontal: 6,
    paddingVertical: 1,
    alignItems: 'center',
  },
  taskRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 9,
    paddingVertical: 5,
  },
  circleCheck: {
    width: 16,
    height: 16,
    borderRadius: 8,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 2,
    flexShrink: 0,
  },
  taskTitle: {
    flex: 1,
    minWidth: 0,
  },
  addTaskRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingTop: 6,
    paddingBottom: 2,
  },
  scratchpadPane: {
    flex: 1,
    minHeight: 0,
  },
  scratchpadInput: {
    flex: 1,
    borderWidth: 1,
  },
});
