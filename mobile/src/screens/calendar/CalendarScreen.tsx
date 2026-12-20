import type { OutpostApiClient } from '@outpost/api-client';
import {
  QueryClient,
  QueryClientContext,
  QueryClientProvider,
} from '@tanstack/react-query';
import {
  AlertCircle,
  Cake,
  Check,
  CheckSquare,
  ChevronLeft,
  ChevronRight,
  Clock,
  Lock,
  X,
} from 'lucide-react-native';
import React, {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AppState,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  type ListRenderItemInfo,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  addCivilDays,
  calendarDateTimePrefsFromServer,
  formatWallDate,
  instantToWallClock,
  isValidCivilDate,
  type CalendarDateTimePreferences,
  type CalendarResource,
} from '@/calendar-primitives';
import {
  useOptionalCoreRuntime,
  useOptionalMobileRuntime,
  usePullToRefresh,
} from '@/core';
import { useResponsiveLayout } from '@/layout';
import {
  APP_DRAWER_EDGE_SWIPE_WIDTH,
  AppDrawer,
  AppDrawerTitleTrigger,
  OutpostMark,
  ShellHeaderNewButton,
  resolveAppDrawerMode,
  useIsShellRouteActive,
  useShellHeaderSlot,
  useShellRouteReselect,
  type ShellHeaderSlotConfig,
} from '@/navigation';
import type { CacheStore } from '@/storage';
import { shadowTokenToStyle } from '@/surfaces';
import {
  chromeMetrics as designChromeMetrics,
  surfaceMetrics as allSurfaceMetrics,
  useTheme,
} from '@/theme';

import {
  CalendarAgendaView,
  type AgendaScrollRequest,
} from './CalendarAgendaView';
import { CalendarMonthView } from './CalendarMonthView';
import {
  useCalendarNavigationListener,
  type CalendarNavigationRequest,
} from './calendar-nav-bus';
import {
  BIRTHDAYS_CALENDAR_COLOR,
  CALENDAR_VIEW_LABELS,
  PHONE_CALENDAR_VIEWS,
  TABLET_CALENDAR_VIEWS,
  TASK_CHIP_FIXED_HEIGHT,
  TASKS_CALENDAR_COLOR,
  formatCalendarPeriodTitle,
  formatDualEventTime,
  projectScheduleItems,
  resolveCalendarViewForLayout,
  resolveDualTimeZoneContext,
  sortItemsForDay,
  stepCalendarDate,
  todayForCalendarView,
  visibleDaysForView,
  type CalendarViewMode,
  type DualTimeZoneContext,
  type ProjectedBirthdayItem,
  type ProjectedEventItem,
  type ProjectedScheduleItem,
  type ProjectedTaskItem,
} from './calendar-projection';
import {
  CALENDAR_QUERY_KEYS,
  toggleCalendarTaskCompletion,
  useCalendarBirthdaysQuery,
  useCalendarCalendarsQuery,
  useCalendarOccurrencesQuery,
  useCalendarPreferencesQuery,
  useCalendarTasksQuery,
  useCalendarViewPreference,
  type CalendarViewPreferencesStore,
} from './calendar-queries';

const AGENDA_INITIAL_PAST_DAYS = 14;
const AGENDA_INITIAL_FUTURE_DAYS = 45;
const AGENDA_EXPAND_STEP_DAYS = 45;
const SWIPE_COMMIT_DISTANCE_PT = 48;
const SWIPE_COMMIT_VELOCITY = 0.45;
const SWIPE_HORIZONTAL_RATIO = 1.5;

const EMPTY_CALENDARS: readonly CalendarResource[] = [];

export interface CalendarSwipeEvaluationInput {
  readonly dx: number;
  readonly dy: number;
  readonly vx: number;
  readonly startX: number;
  readonly containerLeft: number;
}

/**
 * Pure sideways swipe gesture decision for moving through Calendar periods.
 * Left swipe (`dx < 0`) returns `+1` (next period); right swipe (`dx > 0`) returns `-1`
 * (previous period), ignoring touches inside the ~20pt `AppDrawer` left edge zone.
 */
export function resolveCalendarSwipeDirection({
  dx,
  dy,
  vx,
  startX,
  containerLeft,
}: CalendarSwipeEvaluationInput): -1 | 0 | 1 {
  if (Math.abs(dx) <= Math.abs(dy) * SWIPE_HORIZONTAL_RATIO) {
    return 0;
  }
  if (dx > 0 && startX <= containerLeft + APP_DRAWER_EDGE_SWIPE_WIDTH) {
    return 0;
  }
  if (dx <= -SWIPE_COMMIT_DISTANCE_PT || (dx < -16 && vx <= -SWIPE_COMMIT_VELOCITY)) {
    return 1;
  }
  if (dx >= SWIPE_COMMIT_DISTANCE_PT || (dx > 16 && vx >= SWIPE_COMMIT_VELOCITY)) {
    return -1;
  }
  return 0;
}

export interface CalendarViewExtensionContext {
  readonly view: CalendarViewMode;
  readonly anchorDate: string;
  readonly today: string;
  readonly visibleDays: readonly string[];
  readonly items: readonly ProjectedScheduleItem[];
  readonly calendars: readonly CalendarResource[];
  readonly dualTimeZone: DualTimeZoneContext;
  readonly dateTimePrefs: Partial<CalendarDateTimePreferences>;
  readonly onSelectDate: (date: string) => void;
  readonly onOpenDay: (date: string) => void;
  readonly onSelectEvent?: (item: ProjectedEventItem) => void;
  readonly onSelectTask?: (item: ProjectedTaskItem) => void;
  readonly onSelectBirthday?: (item: ProjectedBirthdayItem) => void;
  readonly onToggleTask?: (item: ProjectedTaskItem, nextDone: boolean) => void;
}

export interface CalendarScreenProps {
  /** Optional API client override for tests (defaults to `CoreRuntime.apiClient`). */
  readonly apiClient?: OutpostApiClient | null;
  /** Optional cache store override for FTS5 hydration (defaults to `MobileRuntime.storage.cache`). */
  readonly cacheStore?: CacheStore | null;
  /** Optional explicit QueryClient (defaults to enclosing `QueryClientProvider`). */
  readonly queryClient?: QueryClient;
  /** Optional explicit per-device Calendar view preferences store. */
  readonly viewPrefsStore?: CalendarViewPreferencesStore | null;
  /** Optional clock override for deterministic tests. */
  readonly now?: Date;
  /** Optional device timezone override for deterministic tests. */
  readonly deviceTimeZone?: string;
  /** Optional initial civil date (`YYYY-MM-DD`). Defaults to `today`. */
  readonly initialDate?: string;
  /** Optional initial view override (primarily for tests). */
  readonly initialView?: CalendarViewMode;
  /** Invoked when tapping the shared `+ New` accent pill in the Workspace Header. */
  readonly onPressNewEvent?: (context: { readonly date: string; readonly view: CalendarViewMode }) => void;
  readonly onSelectEvent?: (item: ProjectedEventItem) => void;
  readonly onSelectTask?: (item: ProjectedTaskItem) => void;
  readonly onSelectBirthday?: (item: ProjectedBirthdayItem) => void;
  readonly onToggleTask?: (item: ProjectedTaskItem, nextDone: boolean) => void;
  /** Extension seam for Part 2 Day hourly grid view. */
  readonly renderDayView?: (ctx: CalendarViewExtensionContext) => React.ReactNode;
  /** Extension seam for Part 2 Week / Work week view (portrait stack / landscape grid). */
  readonly renderWeekView?: (ctx: CalendarViewExtensionContext) => React.ReactNode;
  /** Extension seam for Part 2 full Calendar App Drawer (CRUD, Trash, Sync Conflict banner). */
  readonly renderDrawerContent?: (ctx: {
    readonly calendars: readonly CalendarResource[];
    readonly hiddenCalendarIds: ReadonlySet<string>;
    readonly showBirthdays: boolean;
    readonly showTasks: boolean;
    readonly onToggleCalendar: (calendarId: string) => void;
    readonly onToggleBirthdays: () => void;
    readonly onToggleTasks: () => void;
    readonly onCloseDrawer: () => void;
  }) => React.ReactNode;
}

type DrawerRowItem =
  | { readonly kind: 'heading'; readonly key: string; readonly label: string }
  | {
      readonly kind: 'calendar';
      readonly key: string;
      readonly calendar: CalendarResource;
      readonly visible: boolean;
    }
  | {
      readonly kind: 'builtin';
      readonly key: string;
      readonly id: 'birthdays' | 'tasks';
      readonly label: string;
      readonly color: string;
      readonly readOnly: boolean;
      readonly visible: boolean;
    };

interface ScheduleFallbackRow {
  readonly kind: 'day-header' | 'item' | 'empty';
  readonly key: string;
  readonly day: string;
  readonly item?: ProjectedScheduleItem;
}

const CalendarDayWeekFallback = React.memo(function CalendarDayWeekFallback({
  view,
  days,
  today,
  items,
  dualTimeZone,
  dateTimePrefs,
  onOpenDay,
  onSelectEvent,
  onSelectTask,
  onSelectBirthday,
  onToggleTask,
}: {
  readonly view: 'day' | 'week' | 'work-week';
  readonly days: readonly string[];
  readonly today: string;
  readonly items: readonly ProjectedScheduleItem[];
  readonly dualTimeZone: DualTimeZoneContext;
  readonly dateTimePrefs: Partial<CalendarDateTimePreferences>;
  readonly onOpenDay: (date: string) => void;
  readonly onSelectEvent?: (item: ProjectedEventItem) => void;
  readonly onSelectTask?: (item: ProjectedTaskItem) => void;
  readonly onSelectBirthday?: (item: ProjectedBirthdayItem) => void;
  readonly onToggleTask?: (item: ProjectedTaskItem, nextDone: boolean) => void;
}) {
  const layout = useResponsiveLayout();
  const { theme, surface } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;
  const metrics = allSurfaceMetrics[effectiveSurface];
  const isCard = metrics.itemUsesCard;

  const rows = useMemo<readonly ScheduleFallbackRow[]>(() => {
    const out: ScheduleFallbackRow[] = [];
    for (const day of days) {
      out.push({ kind: 'day-header', key: `hdr:${day}`, day });
      const dayItems = sortItemsForDay(
        items.filter((item) => item.firstDay <= day && item.lastDay >= day),
      );
      if (dayItems.length === 0) {
        out.push({ kind: 'empty', key: `empty:${day}`, day });
      } else {
        for (const item of dayItems) {
          out.push({ kind: 'item', key: `${day}::${item.key}`, day, item });
        }
      }
    }
    return out;
  }, [days, items]);

  const renderRow = useCallback(
    ({ item: row }: ListRenderItemInfo<ScheduleFallbackRow>) => {
      if (row.kind === 'day-header') {
        const isToday = row.day === today;
        const label = formatWallDate(row.day, dateTimePrefs, 'full');
        return (
          <Pressable
            testID={`calendar-schedule-day-${row.day}`}
            onPress={() => {
              if (view !== 'day') {
                onOpenDay(row.day);
              }
            }}
            accessibilityRole={view === 'day' ? 'header' : 'button'}
            style={[
              styles.fallbackDayHeader,
              {
                backgroundColor: isToday ? colors.bgSubtle : colors.bgCanvas,
                borderBottomColor: colors.borderHairline,
                paddingHorizontal: metrics.contentPaddingHorizontal,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={[
                typography.caption,
                styles.fallbackDayHeaderText,
                { color: isToday ? colors.accentText : colors.textSecondary },
              ]}
            >
              {isToday ? `Today · ${label}` : label}
            </Text>
          </Pressable>
        );
      }

      if (row.kind === 'empty') {
        return (
          <View
            style={[
              styles.fallbackEmptyRow,
              {
                paddingHorizontal: metrics.contentPaddingHorizontal,
                borderBottomColor: colors.borderHairline,
                borderBottomWidth: isCard ? 0 : 1,
                backgroundColor: colors.bgCanvas,
              },
            ]}
          >
            <Text style={[typography.secondary, { color: colors.textMuted }]}>
              No events
            </Text>
          </View>
        );
      }

      const scheduleItem = row.item!;
      const timeLabel = formatDualEventTime(scheduleItem, dualTimeZone, dateTimePrefs);
      const accentColor =
        scheduleItem.kind === 'task' && scheduleItem.isOverdue
          ? colors.statusErr
          : scheduleItem.color;
      const rowSurfaceStyle = isCard
        ? {
            marginHorizontal: spacing.md,
            marginVertical: spacing.xs,
            borderRadius: metrics.itemRadius,
            borderWidth: 1,
            borderColor: colors.borderHairline,
            backgroundColor: colors.bgElevated,
            paddingHorizontal: spacing.lg,
          }
        : {
            marginHorizontal: 0,
            borderRadius: 0,
            borderBottomWidth: 1,
            borderBottomColor: colors.borderHairline,
            backgroundColor: colors.bgCanvas,
            paddingHorizontal: metrics.contentPaddingHorizontal,
          };

      return (
        <Pressable
          onPress={() => {
            if (scheduleItem.kind === 'event') onSelectEvent?.(scheduleItem);
            else if (scheduleItem.kind === 'task') onSelectTask?.(scheduleItem);
            else onSelectBirthday?.(scheduleItem);
          }}
          accessibilityRole="button"
          accessibilityLabel={`${scheduleItem.title}, ${timeLabel.primary}`}
          style={({ pressed }) => [
            styles.fallbackItemRow,
            rowSurfaceStyle,
            pressed && { backgroundColor: colors.bgHover },
          ]}
        >
          <View style={[styles.fallbackColorBar, { backgroundColor: accentColor }]} />
          {scheduleItem.kind === 'task' ? (
            <Pressable
              onPress={(e) => {
                e.stopPropagation?.();
                onToggleTask?.(scheduleItem, !scheduleItem.isCompletedToday);
              }}
              hitSlop={8}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: scheduleItem.isCompletedToday }}
              style={[
                styles.fallbackCheckbox,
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
          ) : null}
          <View style={styles.fallbackItemContent}>
            <Text
              numberOfLines={1}
              style={[
                typography.body,
                {
                  color:
                    scheduleItem.kind === 'task' && scheduleItem.isOverdue
                      ? colors.statusErr
                      : scheduleItem.kind === 'task' && scheduleItem.isCompletedToday
                        ? colors.textMuted
                        : colors.textPrimary,
                  textDecorationLine:
                    scheduleItem.kind === 'task' && scheduleItem.isCompletedToday
                      ? 'line-through'
                      : 'none',
                  fontWeight: '500',
                },
              ]}
            >
              {scheduleItem.title}
            </Text>
            <Text numberOfLines={1} style={[typography.caption, { color: colors.textSecondary }]}>
              {timeLabel.primary} · {scheduleItem.calendarName}
            </Text>
            {timeLabel.secondary ? (
              <Text numberOfLines={1} style={[typography.caption, styles.secondaryTime, { color: colors.textMuted }]}>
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
      metrics.itemRadius,
      onOpenDay,
      onSelectBirthday,
      onSelectEvent,
      onSelectTask,
      onToggleTask,
      radii.xs,
      spacing.lg,
      spacing.md,
      spacing.xs,
      today,
      typography.body,
      typography.caption,
      typography.secondary,
      view,
    ],
  );

  return (
    <FlatList
      testID={view === 'day' ? 'calendar-day-view' : 'calendar-week-view'}
      data={rows}
      keyExtractor={(row) => row.key}
      renderItem={renderRow}
      removeClippedSubviews
      style={[styles.fallbackList, { backgroundColor: isCard ? colors.bgSubtle : colors.bgCanvas }]}
    />
  );
});

function CalendarScreenInner({
  apiClient: explicitApiClient,
  cacheStore: explicitCacheStore,
  queryClient,
  viewPrefsStore,
  now,
  deviceTimeZone,
  initialDate,
  initialView,
  onPressNewEvent,
  onSelectEvent,
  onSelectTask,
  onSelectBirthday,
  onToggleTask,
  renderDayView,
  renderWeekView,
  renderDrawerContent,
}: CalendarScreenProps & { readonly queryClient: QueryClient }) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme, surface } = useTheme();
  const { colors, chromeMetrics, radii, shadows, typography } = theme;

  const apiClient =
    explicitApiClient !== undefined ? explicitApiClient : (coreRuntime?.apiClient ?? null);
  const cacheStore =
    explicitCacheStore !== undefined
      ? explicitCacheStore
      : (mobileRuntime?.storage?.cache ?? null);

  const effectiveSurface = layout.isPhone ? 'phone' : surface;
  const surfaceMetrics = allSurfaceMetrics[effectiveSurface];
  const isTablet = layout.isTablet;

  const preferencesQuery = useCalendarPreferencesQuery(apiClient);
  const calendarsQuery = useCalendarCalendarsQuery(apiClient);

  const serverPrefs = preferencesQuery.data;
  const dateTimePrefs = useMemo<CalendarDateTimePreferences>(
    () => calendarDateTimePrefsFromServer(serverPrefs),
    [serverPrefs],
  );

  const [liveNow, setLiveNow] = useState<Date>(() => now ?? new Date());

  // Refresh live clock on AppState 'active' transitions and local midnight rollover
  // when running with the real device clock (skipped when tests inject a deterministic `now`).
  useEffect(() => {
    if (now !== undefined) {
      return;
    }
    const refreshNow = () => setLiveNow(new Date());
    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        refreshNow();
      }
    });

    const current = new Date();
    const nextMidnight = new Date(
      current.getFullYear(),
      current.getMonth(),
      current.getDate() + 1,
      0,
      0,
      1,
      0,
    );
    const msUntilMidnight = Math.max(1_000, nextMidnight.getTime() - current.getTime());
    const timer = setTimeout(refreshNow, msUntilMidnight);
    if (typeof timer === 'object' && timer && 'unref' in timer && typeof timer.unref === 'function') {
      timer.unref();
    }

    return () => {
      appStateSub.remove();
      clearTimeout(timer);
    };
  }, [now, liveNow]);

  const referenceInstant = now ?? liveNow;
  const dualTimeZone = useMemo(
    () =>
      resolveDualTimeZoneContext({
        settingsTimeZone: serverPrefs?.calendar_timezone,
        deviceTimeZone,
        at: referenceInstant,
      }),
    [deviceTimeZone, referenceInstant, serverPrefs?.calendar_timezone],
  );

  const today = useMemo(
    () => instantToWallClock(referenceInstant, dualTimeZone.deviceZone).slice(0, 10),
    [dualTimeZone.deviceZone, referenceInstant],
  );

  const { view: rememberedView, setView: persistView } = useCalendarViewPreference(isTablet, {
    store: viewPrefsStore,
  });

  const [explicitViewOverride, setExplicitViewOverride] = useState<CalendarViewMode | null>(
    initialView ?? null,
  );
  const activeView = useMemo(
    () => resolveCalendarViewForLayout(explicitViewOverride ?? rememberedView, isTablet),
    [explicitViewOverride, isTablet, rememberedView],
  );

  const handleSelectView = useCallback(
    (next: CalendarViewMode) => {
      const normalized = resolveCalendarViewForLayout(next, isTablet);
      setExplicitViewOverride(normalized);
      persistView(normalized);
    },
    [isTablet, persistView],
  );

  const resolvedInitialDate =
    initialDate && isValidCivilDate(initialDate) ? initialDate : today;
  const [anchorDate, setAnchorDate] = useState<string>(resolvedInitialDate);
  const [visibleAgendaDate, setVisibleAgendaDate] = useState<string | null>(null);
  const [scrollRequest, setScrollRequest] = useState<AgendaScrollRequest>(() => ({
    dateKey: resolvedInitialDate,
    seq: 1,
  }));

  // Endless Agenda window bounds centered on anchorDate (today on first run)
  const [agendaWindow, setAgendaWindow] = useState<{
    readonly start: string;
    readonly end: string;
  }>(() => ({
    start: addCivilDays(resolvedInitialDate, -AGENDA_INITIAL_PAST_DAYS),
    end: addCivilDays(resolvedInitialDate, AGENDA_INITIAL_FUTURE_DAYS),
  }));

  const ensureAgendaCoversDate = useCallback((targetDate: string) => {
    setAgendaWindow((prev) => {
      if (targetDate >= prev.start && targetDate <= prev.end) {
        return prev;
      }
      return {
        start: addCivilDays(targetDate, -AGENDA_INITIAL_PAST_DAYS),
        end: addCivilDays(targetDate, AGENDA_INITIAL_FUTURE_DAYS),
      };
    });
  }, []);

  const handleJumpDate = useCallback(
    (targetDate: string, targetView?: CalendarViewMode) => {
      if (!isValidCivilDate(targetDate)) {
        return;
      }
      setAnchorDate(targetDate);
      setVisibleAgendaDate(null);
      ensureAgendaCoversDate(targetDate);
      setScrollRequest((prev) => ({ dateKey: targetDate, seq: prev.seq + 1 }));
      if (targetView) {
        handleSelectView(targetView);
      }
    },
    [ensureAgendaCoversDate, handleSelectView],
  );

  // Listen to Workbench Mini Calendar & cross-app navigation requests via calendar-nav-bus.
  useCalendarNavigationListener(
    useCallback(
      (request: CalendarNavigationRequest) => {
        handleJumpDate(request.date, request.view);
      },
      [handleJumpDate],
    ),
  );

  const handleJumpToday = useCallback(() => {
    const target = todayForCalendarView(today, activeView);
    setAnchorDate(target);
    setVisibleAgendaDate(null);
    ensureAgendaCoversDate(target);
    setScrollRequest((prev) => ({ dateKey: target, seq: prev.seq + 1 }));
  }, [activeView, ensureAgendaCoversDate, today]);

  useShellRouteReselect('calendar', handleJumpToday);

  const handleStepPeriod = useCallback(
    (direction: -1 | 1) => {
      const next = stepCalendarDate(anchorDate, activeView, direction);
      setAnchorDate(next);
      setVisibleAgendaDate(null);
      ensureAgendaCoversDate(next);
      setScrollRequest((prev) => ({ dateKey: next, seq: prev.seq + 1 }));
    },
    [activeView, anchorDate, ensureAgendaCoversDate],
  );

  const handleVisibleAgendaDateChange = useCallback((day: string) => {
    if (isValidCivilDate(day)) {
      setVisibleAgendaDate((prev) => (prev === day ? prev : day));
    }
  }, []);

  const handleExpandAgendaPast = useCallback(() => {
    setAgendaWindow((prev) => ({
      start: addCivilDays(prev.start, -AGENDA_EXPAND_STEP_DAYS),
      end: prev.end,
    }));
  }, []);

  const handleExpandAgendaFuture = useCallback(() => {
    setAgendaWindow((prev) => ({
      start: prev.start,
      end: addCivilDays(prev.end, AGENDA_EXPAND_STEP_DAYS),
    }));
  }, []);

  const visibleDays = useMemo(
    () => visibleDaysForView(anchorDate, activeView, dateTimePrefs.weekStart),
    [activeView, anchorDate, dateTimePrefs.weekStart],
  );

  const queryRange = useMemo(() => {
    if (activeView === 'agenda') {
      return {
        from: agendaWindow.start,
        to: agendaWindow.end,
        endExclusive: addCivilDays(agendaWindow.end, 1),
      };
    }
    const from = visibleDays[0] ?? anchorDate;
    const to = visibleDays[visibleDays.length - 1] ?? anchorDate;
    return {
      from,
      to,
      endExclusive: addCivilDays(to, 1),
    };
  }, [activeView, agendaWindow.end, agendaWindow.start, anchorDate, visibleDays]);

  const calendars = calendarsQuery.data ?? EMPTY_CALENDARS;
  const calendarNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const cal of calendars) {
      map.set(cal.id, cal.name);
    }
    return map;
  }, [calendars]);

  // Local drawer visibility overrides (synced mutation arrives in Part 2)
  const [hiddenOverrides, setHiddenOverrides] = useState<Readonly<Record<string, boolean>>>({});
  const [birthdaysVisibleOverride, setBirthdaysVisibleOverride] = useState<boolean | null>(null);
  const [tasksVisibleOverride, setTasksVisibleOverride] = useState<boolean | null>(null);

  const effectiveCalendars = useMemo(
    () =>
      calendars.map((cal) =>
        Object.hasOwn(hiddenOverrides, cal.id)
          ? { ...cal, hidden: Boolean(hiddenOverrides[cal.id]) }
          : cal,
      ),
    [calendars, hiddenOverrides],
  );

  const hiddenCalendarIds = useMemo(
    () => new Set(effectiveCalendars.filter((c) => c.hidden).map((c) => c.id)),
    [effectiveCalendars],
  );

  const birthdaysEnabled = serverPrefs?.calendar_birthdays_enabled ?? true;
  const showBirthdays =
    birthdaysEnabled &&
    (birthdaysVisibleOverride ?? (serverPrefs?.calendar_birthdays_visible ?? true));
  const tasksEnabled = serverPrefs?.calendar_tasks_enabled ?? true;
  const showTasks =
    tasksEnabled && (tasksVisibleOverride ?? (serverPrefs?.calendar_tasks_visible ?? true));

  const occurrencesQuery = useCalendarOccurrencesQuery(apiClient, {
    start: queryRange.from,
    end: queryRange.endExclusive,
    timezone: dualTimeZone.deviceZone,
    cacheStore,
    calendarNameById,
  });

  const birthdaysQuery = useCalendarBirthdaysQuery(apiClient, {
    from: queryRange.from,
    to: queryRange.to,
    enabled: showBirthdays,
  });

  const tasksQuery = useCalendarTasksQuery(apiClient, {
    from: queryRange.from,
    to: queryRange.to,
    timezone: dualTimeZone.deviceZone,
    cacheStore,
    enabled: showTasks,
  });

  const projectedItems = useMemo(
    () =>
      projectScheduleItems({
        events: occurrencesQuery.data?.items ?? [],
        calendars: effectiveCalendars,
        birthdays: birthdaysQuery.data ?? [],
        tasks: tasksQuery.data ?? [],
        today,
        displayTimeZone: dualTimeZone.deviceZone,
        showBirthdays,
        showTasks,
      }),
    [
      birthdaysQuery.data,
      dualTimeZone.deviceZone,
      effectiveCalendars,
      occurrencesQuery.data?.items,
      showBirthdays,
      showTasks,
      tasksQuery.data,
      today,
    ],
  );

  const drawerMode = resolveAppDrawerMode(layout.windowWidth, layout.isPhone);
  const [drawerOpenByMode, setDrawerOpenByMode] = useState<
    Partial<Record<'overlay' | 'persistent', boolean>>
  >({});
  const drawerOpen = drawerOpenByMode[drawerMode] ?? drawerMode === 'persistent';
  const setDrawerOpen = useCallback(
    (next: boolean) => {
      setDrawerOpenByMode((prev) => ({ ...prev, [drawerMode]: next }));
    },
    [drawerMode],
  );

  const handleToggleDrawer = useCallback(() => {
    setDrawerOpen(!drawerOpen);
  }, [drawerOpen, setDrawerOpen]);

  // Keep Android tab-switching guardrail: auto-close overlay drawer when route blurs.
  const isRouteActive = useIsShellRouteActive('calendar');
  const [prevRouteActive, setPrevRouteActive] = useState(isRouteActive);
  if (prevRouteActive !== isRouteActive) {
    setPrevRouteActive(isRouteActive);
    if (!isRouteActive && drawerMode === 'overlay') {
      setDrawerOpen(false);
    }
  }

  const [pendingTaskIds, setPendingTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const [inlineNotice, setInlineNotice] = useState<string | null>(null);

  const handleToggleTaskInternal = useMemo(() => {
    if (onToggleTask) {
      return onToggleTask;
    }
    if (!apiClient) {
      return undefined;
    }
    return (item: ProjectedTaskItem, nextDone: boolean) => {
      setPendingTaskIds((prev) => {
        const next = new Set(prev);
        next.add(item.task.id);
        return next;
      });
      void toggleCalendarTaskCompletion(apiClient, {
        task: item.task,
        nextDone,
        timezone: dualTimeZone.deviceZone,
      })
        .then(() => {
          setInlineNotice(null);
          return queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.tasksRoot });
        })
        .catch(() => {
          setInlineNotice('Could not update task right now. Please try again.');
        })
        .finally(() => {
          setPendingTaskIds((prev) => {
            if (!prev.has(item.task.id)) return prev;
            const next = new Set(prev);
            next.delete(item.task.id);
            return next;
          });
        });
    };
  }, [apiClient, dualTimeZone.deviceZone, onToggleTask, queryClient]);

  const isScheduleFetching =
    occurrencesQuery.isFetching ||
    (showBirthdays && birthdaysQuery.isFetching) ||
    (showTasks && tasksQuery.isFetching);

  const isAgendaDataReady =
    !apiClient ||
    (!occurrencesQuery.isLoading &&
      (!showBirthdays || !birthdaysQuery.isLoading) &&
      (!showTasks || !tasksQuery.isLoading));

  const hasLoadError =
    calendarsQuery.isError ||
    occurrencesQuery.isError ||
    (showBirthdays && birthdaysQuery.isError) ||
    (showTasks && tasksQuery.isError);

  const handleRetryFailedQueries = useCallback(() => {
    setInlineNotice(null);
    if (calendarsQuery.isError) void calendarsQuery.refetch();
    if (occurrencesQuery.isError) void occurrencesQuery.refetch();
    if (showBirthdays && birthdaysQuery.isError) void birthdaysQuery.refetch();
    if (showTasks && tasksQuery.isError) void tasksQuery.refetch();
  }, [
    birthdaysQuery,
    calendarsQuery,
    occurrencesQuery,
    showBirthdays,
    showTasks,
    tasksQuery,
  ]);

  const headerDisplayDate =
    activeView === 'agenda' && visibleAgendaDate ? visibleAgendaDate : anchorDate;

  const periodTitle = useMemo(
    () =>
      formatCalendarPeriodTitle(
        headerDisplayDate,
        activeView,
        dateTimePrefs.weekStart,
        dateTimePrefs,
      ),
    [activeView, dateTimePrefs, headerDisplayDate],
  );

  const handlePressNew = useCallback(() => {
    if (onPressNewEvent) {
      onPressNewEvent({ date: anchorDate, view: activeView });
      return;
    }
    setInlineNotice('Quick event creation connects in Calendar Part 2.');
  }, [activeView, anchorDate, onPressNewEvent]);

  const headerTitleNode = useMemo(
    () => (
      <AppDrawerTitleTrigger
        testID="calendar-drawer-toggle"
        title={periodTitle}
        open={drawerOpen}
        onPress={handleToggleDrawer}
        accessibilityLabel={`Calendar: ${periodTitle}`}
      />
    ),
    [drawerOpen, handleToggleDrawer, periodTitle],
  );

  const headerRightActions = useMemo(
    () => (
      <View style={styles.headerRightCluster}>
        <Pressable
          testID="calendar-today-button"
          onPress={handleJumpToday}
          accessibilityRole="button"
          accessibilityLabel="Jump to Today"
          style={({ pressed }) => [
            styles.todayButton,
            {
              borderRadius: radii.sm,
              borderColor: colors.borderHairline,
              backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
            },
          ]}
        >
          <Text style={[typography.caption, styles.todayLabel, { color: colors.textPrimary }]}>
            Today
          </Text>
        </Pressable>
        <ShellHeaderNewButton
          testID="calendar-new-event-button"
          accessibilityLabel="New calendar event"
          onPress={handlePressNew}
        />
      </View>
    ),
    [
      colors.bgElevated,
      colors.bgHover,
      colors.borderHairline,
      colors.textPrimary,
      handleJumpToday,
      handlePressNew,
      radii.sm,
      typography.caption,
    ],
  );

  const headerSlot = useMemo<ShellHeaderSlotConfig>(
    () => ({
      title: headerTitleNode,
      rightActions: headerRightActions,
      hasAttachedStrip: true,
    }),
    [headerRightActions, headerTitleNode],
  );

  const inShellHeader = useShellHeaderSlot('calendar', headerSlot);

  const handleRefreshCalendar = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root }),
      queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.birthdaysRoot }),
      queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.tasksRoot }),
    ]);
  }, [queryClient]);

  const { refreshControl } = usePullToRefresh({
    testID: 'calendar-refresh-control',
    onRefresh: handleRefreshCalendar,
  });

  // Sideways swipe gesture tracking (coexists cleanly with vertical scroll and AppDrawer edge swipe)
  const containerLeftRef = useRef(0);
  const swipeStartRef = useRef<{ readonly x: number; readonly y: number; readonly time: number } | null>(
    null,
  );
  const swipeLastRef = useRef<{ readonly x: number; readonly y: number; readonly time: number } | null>(
    null,
  );

  const handleViewportLayout = useCallback((event: LayoutChangeEvent) => {
    containerLeftRef.current = event.nativeEvent.layout.x;
  }, []);

  const handleTouchStart = useCallback((evt: GestureResponderEvent) => {
    const { pageX, pageY, timestamp } = evt.nativeEvent;
    swipeStartRef.current = { x: pageX, y: pageY, time: timestamp };
    swipeLastRef.current = { x: pageX, y: pageY, time: timestamp };
  }, []);

  const handleTouchEndOrCancel = useCallback(() => {
    swipeStartRef.current = null;
    swipeLastRef.current = null;
  }, []);

  const handleMoveShouldSetResponder = useCallback((evt: GestureResponderEvent) => {
    const { pageX, pageY, timestamp } = evt.nativeEvent;
    if (!swipeStartRef.current) {
      swipeStartRef.current = { x: pageX, y: pageY, time: timestamp };
      return false;
    }
    const dx = pageX - swipeStartRef.current.x;
    const dy = pageY - swipeStartRef.current.y;
    if (dx > 0 && swipeStartRef.current.x <= containerLeftRef.current + APP_DRAWER_EDGE_SWIPE_WIDTH) {
      return false;
    }
    return Math.abs(dx) >= 14 && Math.abs(dx) > Math.abs(dy) * SWIPE_HORIZONTAL_RATIO;
  }, []);

  const handleResponderGrant = useCallback((evt: GestureResponderEvent) => {
    const { pageX, pageY, timestamp } = evt.nativeEvent;
    // Preserve the true touch origin recorded in onTouchStart / onMoveShouldSetResponder;
    // only initialize when invoked directly (e.g. synthetic responder events).
    if (!swipeStartRef.current) {
      swipeStartRef.current = { x: pageX, y: pageY, time: timestamp };
    }
    swipeLastRef.current = { x: pageX, y: pageY, time: timestamp };
  }, []);

  const handleResponderMove = useCallback((evt: GestureResponderEvent) => {
    const { pageX, pageY, timestamp } = evt.nativeEvent;
    if (!swipeStartRef.current) {
      swipeStartRef.current = { x: pageX, y: pageY, time: timestamp };
    }
    swipeLastRef.current = { x: pageX, y: pageY, time: timestamp };
  }, []);

  const handleResponderRelease = useCallback(
    (evt: GestureResponderEvent) => {
      const start = swipeStartRef.current;
      const endX = evt.nativeEvent?.pageX ?? swipeLastRef.current?.x ?? 0;
      const endY = evt.nativeEvent?.pageY ?? swipeLastRef.current?.y ?? 0;
      const endTime = evt.nativeEvent?.timestamp ?? swipeLastRef.current?.time ?? 0;
      swipeStartRef.current = null;
      swipeLastRef.current = null;
      if (!start) {
        return;
      }
      const dx = endX - start.x;
      const dy = endY - start.y;
      const dt = Math.max(1, endTime - start.time);
      const vx = dx / dt;
      const direction = resolveCalendarSwipeDirection({
        dx,
        dy,
        vx,
        startX: start.x,
        containerLeft: containerLeftRef.current,
      });
      if (direction !== 0) {
        handleStepPeriod(direction);
      }
    },
    [handleStepPeriod],
  );

  const handleResponderTerminate = useCallback(() => {
    swipeStartRef.current = null;
    swipeLastRef.current = null;
  }, []);

  const handleToggleCalendarVisibility = useCallback(
    (calendarId: string) => {
      setHiddenOverrides((prev) => {
        const current = Object.hasOwn(prev, calendarId)
          ? Boolean(prev[calendarId])
          : Boolean(calendars.find((c) => c.id === calendarId)?.hidden);
        return { ...prev, [calendarId]: !current };
      });
    },
    [calendars],
  );

  const handleToggleBirthdays = useCallback(() => {
    setBirthdaysVisibleOverride((prev) => !(prev ?? (serverPrefs?.calendar_birthdays_visible ?? true)));
  }, [serverPrefs?.calendar_birthdays_visible]);

  const handleToggleTasks = useCallback(() => {
    setTasksVisibleOverride((prev) => !(prev ?? (serverPrefs?.calendar_tasks_visible ?? true)));
  }, [serverPrefs?.calendar_tasks_visible]);

  const drawerRows = useMemo<readonly DrawerRowItem[]>(() => {
    const out: DrawerRowItem[] = [];
    const local = effectiveCalendars.filter((c) => !c.sync_connection_id && !c.read_only);
    const synced = effectiveCalendars.filter((c) => Boolean(c.sync_connection_id));
    const subscriptions = effectiveCalendars.filter((c) => !c.sync_connection_id && c.read_only);

    if (local.length > 0) {
      out.push({ kind: 'heading', key: 'hdr:local', label: 'Local' });
      for (const cal of local) {
        out.push({ kind: 'calendar', key: `cal:${cal.id}`, calendar: cal, visible: !cal.hidden });
      }
    }
    if (synced.length > 0) {
      out.push({ kind: 'heading', key: 'hdr:synced', label: 'Synced' });
      for (const cal of synced) {
        out.push({ kind: 'calendar', key: `cal:${cal.id}`, calendar: cal, visible: !cal.hidden });
      }
    }
    if (subscriptions.length > 0) {
      out.push({ kind: 'heading', key: 'hdr:subs', label: 'Subscriptions' });
      for (const cal of subscriptions) {
        out.push({ kind: 'calendar', key: `cal:${cal.id}`, calendar: cal, visible: !cal.hidden });
      }
    }
    if (birthdaysEnabled || tasksEnabled) {
      out.push({ kind: 'heading', key: 'hdr:from-apps', label: 'From apps' });
      if (birthdaysEnabled) {
        out.push({
          kind: 'builtin',
          key: 'builtin:birthdays',
          id: 'birthdays',
          label: 'Birthdays',
          color: BIRTHDAYS_CALENDAR_COLOR,
          readOnly: true,
          visible: showBirthdays,
        });
      }
      if (tasksEnabled) {
        out.push({
          kind: 'builtin',
          key: 'builtin:tasks',
          id: 'tasks',
          label: 'Tasks calendar',
          color: TASKS_CALENDAR_COLOR,
          readOnly: false,
          visible: showTasks,
        });
      }
    }
    return out;
  }, [birthdaysEnabled, effectiveCalendars, showBirthdays, showTasks, tasksEnabled]);

  const renderDrawerRow = useCallback(
    ({ item }: ListRenderItemInfo<DrawerRowItem>) => {
      if (item.kind === 'heading') {
        return (
          <View style={styles.drawerSectionHeader}>
            <Text style={[typography.caption, styles.drawerSectionLabel, { color: colors.textMuted }]}>
              {item.label}
            </Text>
          </View>
        );
      }

      if (item.kind === 'builtin') {
        const Icon = item.id === 'birthdays' ? Cake : CheckSquare;
        return (
          <Pressable
            testID={`calendar-drawer-builtin-${item.id}`}
            onPress={item.id === 'birthdays' ? handleToggleBirthdays : handleToggleTasks}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: item.visible }}
            accessibilityLabel={item.label}
            style={({ pressed }) => [
              styles.drawerItemRow,
              pressed && { backgroundColor: colors.bgHover },
            ]}
          >
            <View
              style={[
                styles.drawerSwatch,
                {
                  borderColor: item.color,
                  backgroundColor: item.visible ? item.color : 'transparent',
                },
              ]}
            >
              {item.visible ? <Check size={11} color={colors.accentFg} strokeWidth={2.5} /> : null}
            </View>
            <Icon size={15} color={item.color} strokeWidth={1.9} />
            <Text
              numberOfLines={1}
              style={[typography.secondary, styles.drawerItemLabel, { color: colors.textPrimary }]}
            >
              {item.label}
            </Text>
            {item.readOnly ? (
              <Lock size={13} color={colors.textMuted} strokeWidth={1.85} />
            ) : null}
          </Pressable>
        );
      }

      return (
        <Pressable
          testID={`calendar-drawer-cal-${item.calendar.id}`}
          onPress={() => handleToggleCalendarVisibility(item.calendar.id)}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: item.visible }}
          accessibilityLabel={item.calendar.name}
          style={({ pressed }) => [
            styles.drawerItemRow,
            pressed && { backgroundColor: colors.bgHover },
          ]}
        >
          <View
            style={[
              styles.drawerSwatch,
              {
                borderColor: item.calendar.color || colors.accent,
                backgroundColor: item.visible ? item.calendar.color || colors.accent : 'transparent',
              },
            ]}
          >
            {item.visible ? <Check size={11} color={colors.accentFg} strokeWidth={2.5} /> : null}
          </View>
          <Text
            numberOfLines={1}
            style={[typography.secondary, styles.drawerItemLabel, { color: colors.textPrimary }]}
          >
            {item.calendar.name}
          </Text>
          {item.calendar.read_only ? (
            <Lock size={13} color={colors.textMuted} strokeWidth={1.85} />
          ) : null}
        </Pressable>
      );
    },
    [
      colors.accent,
      colors.accentFg,
      colors.bgHover,
      colors.textMuted,
      colors.textPrimary,
      handleToggleBirthdays,
      handleToggleCalendarVisibility,
      handleToggleTasks,
      typography.caption,
      typography.secondary,
    ],
  );

  const drawerContent = useMemo(() => {
    if (renderDrawerContent) {
      return renderDrawerContent({
        calendars: effectiveCalendars,
        hiddenCalendarIds,
        showBirthdays,
        showTasks,
        onToggleCalendar: handleToggleCalendarVisibility,
        onToggleBirthdays: handleToggleBirthdays,
        onToggleTasks: handleToggleTasks,
        onCloseDrawer: () => setDrawerOpen(false),
      });
    }
    return (
      <FlatList
        testID="calendar-drawer-list"
        data={drawerRows}
        keyExtractor={(row) => row.key}
        renderItem={renderDrawerRow}
        contentContainerStyle={styles.drawerListContent}
      />
    );
  }, [
    drawerRows,
    effectiveCalendars,
    handleToggleBirthdays,
    handleToggleCalendarVisibility,
    handleToggleTasks,
    hiddenCalendarIds,
    renderDrawerContent,
    renderDrawerRow,
    setDrawerOpen,
    showBirthdays,
    showTasks,
  ]);

  const viewTabs = isTablet ? TABLET_CALENDAR_VIEWS : PHONE_CALENDAR_VIEWS;

  const extensionContext = useMemo<CalendarViewExtensionContext>(
    () => ({
      view: activeView,
      anchorDate,
      today,
      visibleDays,
      items: projectedItems,
      calendars: effectiveCalendars,
      dualTimeZone,
      dateTimePrefs,
      onSelectDate: (date) => handleJumpDate(date),
      onOpenDay: (date) => handleJumpDate(date, 'day'),
      onSelectEvent,
      onSelectTask,
      onSelectBirthday,
      onToggleTask: handleToggleTaskInternal,
    }),
    [
      activeView,
      anchorDate,
      dateTimePrefs,
      dualTimeZone,
      effectiveCalendars,
      handleJumpDate,
      handleToggleTaskInternal,
      onSelectBirthday,
      onSelectEvent,
      onSelectTask,
      projectedItems,
      today,
      visibleDays,
    ],
  );

  const workSurfaceShadow = surfaceMetrics.workSurfaceUsesShadow
    ? shadowTokenToStyle(shadows.shadowSheet)
    : undefined;
  const hasSurfaceRadius = surfaceMetrics.workSurfaceRadius > 0;
  const isCompactHeader = layout.isPhone || layout.isCompactLandscape;

  return (
    <View testID="calendar-screen" style={[styles.root, { backgroundColor: colors.bgChrome }]}>
      {/* Standalone Workspace Header fallback when rendered outside AppShell */}
      {!inShellHeader ? (
        <View
          testID="calendar-standalone-header"
          style={[
            styles.standaloneHeader,
            {
              backgroundColor: colors.bgChrome,
              paddingTop: insets.top,
              paddingLeft: surfaceMetrics.contentPaddingHorizontal,
              paddingRight: Math.max(insets.right, surfaceMetrics.contentPaddingHorizontal),
            },
          ]}
        >
          <View
            style={[
              styles.standaloneHeaderRow,
              {
                height: isCompactHeader
                  ? chromeMetrics.compactHeaderHeight
                  : chromeMetrics.headerHeight,
              },
            ]}
          >
            <View style={styles.standaloneTitleCluster}>
              {layout.navigationMode !== 'rail' ? (
                <OutpostMark size={isCompactHeader ? 32 : 36} testID="header-outpost-mark" />
              ) : null}
              {headerTitleNode}
            </View>
            {headerRightActions}
          </View>
        </View>
      ) : null}

      <AppDrawer
        testID="calendar-app-drawer"
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        title="Calendar"
        drawerContent={drawerContent}
      >
        <View style={[styles.mainColumn, { backgroundColor: colors.bgChrome }]}>
          {/* Attached Calendar view tabs strip (always visible, NO 3-Day tab) */}
          <View
            testID="calendar-view-tabs"
            style={[
              styles.tabsBar,
              {
                backgroundColor: colors.bgChrome,
                borderBottomColor: colors.borderHairline,
                paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
              },
            ]}
          >
            <View style={styles.tabsList} accessibilityRole="tablist">
              {viewTabs.map((tab) => {
                const selected = activeView === tab;
                return (
                  <Pressable
                    key={tab}
                    testID={`calendar-view-tab-${tab}`}
                    onPress={() => handleSelectView(tab)}
                    accessibilityRole="tab"
                    accessibilityState={{ selected }}
                    accessibilityLabel={CALENDAR_VIEW_LABELS[tab]}
                    style={({ pressed }) => [
                      styles.tabButton,
                      {
                        borderBottomColor: selected ? colors.accent : 'transparent',
                        backgroundColor: pressed ? colors.bgHover : 'transparent',
                      },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        typography.caption,
                        styles.tabLabel,
                        { color: selected ? colors.accentText : colors.textSecondary },
                      ]}
                    >
                      {CALENDAR_VIEW_LABELS[tab]}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {isTablet ? (
              <View style={styles.periodSteppers}>
                <Pressable
                  testID="calendar-prev-period"
                  onPress={() => handleStepPeriod(-1)}
                  accessibilityRole="button"
                  accessibilityLabel="Previous period"
                  style={({ pressed }) => [
                    styles.stepperButton,
                    { borderRadius: radii.sm },
                    pressed && { backgroundColor: colors.bgHover },
                  ]}
                >
                  <ChevronLeft size={18} color={colors.textSecondary} strokeWidth={1.9} />
                </Pressable>
                <Pressable
                  testID="calendar-next-period"
                  onPress={() => handleStepPeriod(1)}
                  accessibilityRole="button"
                  accessibilityLabel="Next period"
                  style={({ pressed }) => [
                    styles.stepperButton,
                    { borderRadius: radii.sm },
                    pressed && { backgroundColor: colors.bgHover },
                  ]}
                >
                  <ChevronRight size={18} color={colors.textSecondary} strokeWidth={1.9} />
                </Pressable>
              </View>
            ) : null}
          </View>

          {/* Dual time-zone banner naming both zones whenever traveling */}
          {dualTimeZone.isDual && dualTimeZone.headerLabel ? (
            <View
              testID="calendar-dual-timezone-banner"
              style={[
                styles.dualTzBanner,
                {
                  backgroundColor: colors.bgSubtle,
                  borderBottomColor: colors.borderHairline,
                  paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
                },
              ]}
            >
              <Clock size={13} color={colors.textSecondary} strokeWidth={1.9} />
              <Text
                numberOfLines={1}
                style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}
              >
                {dualTimeZone.headerLabel}
              </Text>
            </View>
          ) : null}

          {/* Inline error banner when Calendar queries fail (preserves any cached data underneath) */}
          {hasLoadError ? (
            <View
              testID="calendar-error-banner"
              accessibilityRole="alert"
              style={[
                styles.errorBanner,
                {
                  backgroundColor: colors.bgElevated,
                  borderBottomColor: colors.borderHairline,
                  paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
                },
              ]}
            >
              <AlertCircle size={15} color={colors.statusErr} strokeWidth={2} />
              <Text
                numberOfLines={2}
                style={[typography.caption, { color: colors.textPrimary, flex: 1 }]}
              >
                Couldn’t load all calendar events.
              </Text>
              <Pressable
                testID="calendar-error-retry"
                onPress={handleRetryFailedQueries}
                accessibilityRole="button"
                accessibilityLabel="Try again"
                style={({ pressed }) => [
                  styles.retryButton,
                  {
                    borderRadius: radii.sm,
                    borderColor: colors.borderStrong,
                    backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  },
                ]}
              >
                <Text style={[typography.caption, styles.retryLabel, { color: colors.textPrimary }]}>
                  Try again
                </Text>
              </Pressable>
            </View>
          ) : null}

          {inlineNotice ? (
            <View
              testID="calendar-inline-notice"
              accessibilityRole="alert"
              style={[
                styles.errorBanner,
                {
                  backgroundColor: colors.bgSubtle,
                  borderBottomColor: colors.borderHairline,
                  paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
                },
              ]}
            >
              <Text
                numberOfLines={2}
                style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}
              >
                {inlineNotice}
              </Text>
              <Pressable
                testID="calendar-inline-notice-dismiss"
                onPress={() => setInlineNotice(null)}
                accessibilityRole="button"
                accessibilityLabel="Dismiss notice"
                hitSlop={8}
              >
                <X size={15} color={colors.textMuted} strokeWidth={2} />
              </Pressable>
            </View>
          ) : null}

          {/* Work surface honoring all 3 tablet Surface styles + single Phone look */}
          <View
            testID="calendar-work-surface"
            style={[
              styles.workSurfaceOuter,
              {
                backgroundColor: colors.bgCanvas,
                margin: surfaceMetrics.workSurfaceMargin,
                borderRadius: surfaceMetrics.workSurfaceRadius,
              },
              workSurfaceShadow,
            ]}
          >
            <View
              testID="calendar-swipe-viewport"
              onLayout={handleViewportLayout}
              onTouchStart={handleTouchStart}
              onTouchEnd={handleTouchEndOrCancel}
              onTouchCancel={handleTouchEndOrCancel}
              onStartShouldSetResponder={() => false}
              onMoveShouldSetResponder={handleMoveShouldSetResponder}
              onResponderTerminationRequest={() => true}
              onResponderGrant={handleResponderGrant}
              onResponderMove={handleResponderMove}
              onResponderRelease={handleResponderRelease}
              onResponderTerminate={handleResponderTerminate}
              style={[
                styles.workSurfaceInner,
                hasSurfaceRadius && {
                  borderRadius: surfaceMetrics.workSurfaceRadius,
                  overflow: 'hidden',
                },
              ]}
            >
              {activeView === 'agenda' ? (
                <CalendarAgendaView
                  items={projectedItems}
                  today={today}
                  anchorDate={anchorDate}
                  scrollRequest={scrollRequest}
                  windowStart={agendaWindow.start}
                  windowEnd={agendaWindow.end}
                  dualTimeZone={dualTimeZone}
                  dateTimePrefs={dateTimePrefs}
                  isDataReady={isAgendaDataReady}
                  isFetching={isScheduleFetching}
                  pendingTaskIds={pendingTaskIds}
                  refreshControl={refreshControl}
                  onExpandPast={handleExpandAgendaPast}
                  onExpandFuture={handleExpandAgendaFuture}
                  onVisibleDateChange={handleVisibleAgendaDateChange}
                  onSelectEvent={onSelectEvent}
                  onSelectTask={onSelectTask}
                  onSelectBirthday={onSelectBirthday}
                  onToggleTask={handleToggleTaskInternal}
                />
              ) : activeView === 'month' ? (
                <CalendarMonthView
                  anchorDate={anchorDate}
                  today={today}
                  weekStart={dateTimePrefs.weekStart}
                  items={projectedItems}
                  dualTimeZone={dualTimeZone}
                  dateTimePrefs={dateTimePrefs}
                  pendingTaskIds={pendingTaskIds}
                  onOpenDay={(date) => handleJumpDate(date, 'day')}
                  onSelectEvent={onSelectEvent}
                  onSelectTask={onSelectTask}
                  onSelectBirthday={onSelectBirthday}
                  onToggleTask={handleToggleTaskInternal}
                />
              ) : activeView === 'day' ? (
                renderDayView ? (
                  renderDayView(extensionContext)
                ) : (
                  <CalendarDayWeekFallback
                    view="day"
                    days={visibleDays}
                    today={today}
                    items={projectedItems}
                    dualTimeZone={dualTimeZone}
                    dateTimePrefs={dateTimePrefs}
                    onOpenDay={(date) => handleJumpDate(date, 'day')}
                    onSelectEvent={onSelectEvent}
                    onSelectTask={onSelectTask}
                    onSelectBirthday={onSelectBirthday}
                    onToggleTask={handleToggleTaskInternal}
                  />
                )
              ) : renderWeekView ? (
                renderWeekView(extensionContext)
              ) : (
                <CalendarDayWeekFallback
                  view={activeView}
                  days={visibleDays}
                  today={today}
                  items={projectedItems}
                  dualTimeZone={dualTimeZone}
                  dateTimePrefs={dateTimePrefs}
                  onOpenDay={(date) => handleJumpDate(date, 'day')}
                  onSelectEvent={onSelectEvent}
                  onSelectTask={onSelectTask}
                  onSelectBirthday={onSelectBirthday}
                  onToggleTask={handleToggleTaskInternal}
                />
              )}
            </View>
          </View>
        </View>
      </AppDrawer>
    </View>
  );
}

/**
 * Outpost Mobile Wave 2 Calendar screen (#1114):
 * - Live TanStack queries rooted under `['calendar', ...]`, `['calendar-birthdays', ...]`,
 *   and `['tasks', ...]` hydrating `cache.db` FTS5
 * - Unified `Workspace Header` (watchtower mark, inline title-caret `App Drawer`, shared
 *   `+ New` accent pill, `Today` jump button) + always-visible text tabs (no 3-Day tab)
 * - Endless bidirectional Agenda view with sticky day headers & skipped empty days except today
 * - Full-screen Month grid with `"+N more"`, accessibility bar fallback, and day bottom sheet
 * - Dual time-zone display whenever device zone differs from `calendar_timezone`
 * - `calendar-nav-bus` integration for tablet `Workbench` Mini Calendar date jumps
 * - Full 3 tablet Surface style (`inset`, `hybrid`, `flat`) & single `Phone look` parity
 */
export function CalendarScreen(props: CalendarScreenProps = {}) {
  const existingQueryClient = useContext(QueryClientContext);
  const [fallbackQueryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false } },
      }),
  );

  const resolvedQueryClient = props.queryClient ?? existingQueryClient ?? fallbackQueryClient;
  const content = <CalendarScreenInner {...props} queryClient={resolvedQueryClient} />;

  if (props.queryClient || !existingQueryClient) {
    return (
      <QueryClientProvider client={resolvedQueryClient}>
        {content}
      </QueryClientProvider>
    );
  }
  return content;
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  standaloneHeader: {
    flexShrink: 0,
  },
  standaloneHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  standaloneTitleCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
    minWidth: 0,
  },
  headerRightCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  todayButton: {
    minHeight: 32,
    paddingHorizontal: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  todayLabel: {
    fontWeight: '600',
  },
  mainColumn: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  tabsBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: 1,
    minHeight: 40,
  },
  tabsList: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    gap: 4,
  },
  tabButton: {
    minHeight: 40,
    paddingHorizontal: 10,
    borderBottomWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabLabel: {
    fontWeight: '600',
  },
  periodSteppers: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  stepperButton: {
    minWidth: designChromeMetrics.touchTargetMin,
    minHeight: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dualTzBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 6,
    borderBottomWidth: 1,
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  retryButton: {
    minHeight: 30,
    paddingHorizontal: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  retryLabel: {
    fontWeight: '600',
  },
  workSurfaceOuter: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  workSurfaceInner: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  drawerListContent: {
    paddingVertical: 8,
  },
  drawerSectionHeader: {
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 4,
  },
  drawerSectionLabel: {
    fontWeight: '600',
    letterSpacing: 0.4,
    textTransform: 'uppercase',
  },
  drawerItemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 44,
    paddingHorizontal: 14,
  },
  drawerSwatch: {
    width: 18,
    height: 18,
    borderRadius: 4,
    borderWidth: 1.75,
    alignItems: 'center',
    justifyContent: 'center',
  },
  drawerItemLabel: {
    flex: 1,
    minWidth: 0,
  },
  fallbackList: {
    flex: 1,
  },
  fallbackDayHeader: {
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  fallbackDayHeaderText: {
    fontWeight: '600',
  },
  fallbackEmptyRow: {
    minHeight: 44,
    justifyContent: 'center',
    paddingVertical: 10,
  },
  fallbackItemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 50,
    paddingVertical: 10,
    gap: 10,
  },
  fallbackColorBar: {
    width: 3.5,
    alignSelf: 'stretch',
    minHeight: TASK_CHIP_FIXED_HEIGHT,
    borderRadius: 2,
  },
  fallbackCheckbox: {
    width: 20,
    height: 20,
    borderWidth: 1.75,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fallbackItemContent: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  secondaryTime: {
    fontSize: 11,
  },
});
