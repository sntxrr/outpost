import type { OutpostApiClient } from '@outpost/api-client';
import {
  QueryClient,
  QueryClientContext,
  QueryClientProvider,
} from '@tanstack/react-query';
import * as Sharing from 'expo-sharing';
import {
  AlertCircle,
  Cake,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  Download,
  ExternalLink,
  FolderInput,
  Lock,
  Mail,
  MapPin,
  Pencil,
  Repeat,
  Trash2,
  User,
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
  BackHandler,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { CapabilitySource } from '@/auth/capabilities';
import {
  addCivilDays,
  calendarDateTimePrefsFromServer,
  filterWritableCalendars,
  formatWallDate,
  formatWallTime,
  instantToWallClock,
  isValidCivilDate,
  safeSwatchColor,
  type CalendarDateTimePreferences,
  type CalendarResource,
} from '@/calendar-primitives';
import {
  useOptionalCoreRuntime,
  useOptionalMobileRuntime,
  usePullToRefresh,
  type PullToRefreshUpstreamSyncContext,
} from '@/core';
import { useResponsiveLayout } from '@/layout';
import {
  APP_DRAWER_EDGE_SWIPE_WIDTH,
  AppDrawer,
  AppDrawerTitleTrigger,
  OutpostMark,
  ShellHeaderNewButton,
  openComposer,
  openInAppLink,
  openSystemBrowserUrl,
  useAppCreateRequest,
  resolveAppDrawerMode,
  useIsShellRouteActive,
  useOpenExternalLink,
  useOpenInAppTarget,
  useShellHeaderSlot,
  useShellRouteReselect,
  type ShellHeaderSlotConfig,
  type WorkspaceLinkTarget,
} from '@/navigation';
import {
  enqueueCalendarEventDelete,
  enqueueCalendarEventPatch,
  enqueueTaskComplete,
  enqueueTaskSnooze,
  enqueueTaskUncomplete,
  type CalendarEventPatchFieldsPayload,
  type PendingChangesEngine,
} from '@/queue';
import { LinkedTasksSection } from '@/screens/tasks';
import type { CacheStore, DurableWave2StagingStore } from '@/storage';
import { setTabFocused } from '@/sync';
import {
  removeScopedCacheFile,
  writeScopedCacheFile,
} from '@/storage/scoped-cache-file';
import {
  ActionSheet,
  SwipeDismissSheet,
  TaskCheckMotion,
  shadowTokenToStyle,
  showOfflineDeleteToast,
  showToast,
  showTrashToast,
  type ActionSheetAction,
} from '@/surfaces';
import {
  chromeMetrics as designChromeMetrics,
  useTheme,
} from '@/theme';

import {
  CalendarAgendaView,
  type AgendaScrollRequest,
} from './CalendarAgendaView';
import { CalendarCreateEventSheet } from './CalendarCreateEventSheet';
import { CalendarDrawerContent } from './CalendarDrawerContent';
import { CalendarEventDetailPane } from './CalendarEventDetailPane';
import { CalendarEventEditorSheet } from './CalendarEventEditorSheet';
import { CalendarMonthView } from './CalendarMonthView';
import {
  CalendarTimeGrid,
  type TimeGridDragPreview,
  type TimeGridEventDropPayload,
  type TimeGridEventResizePayload,
  type TimeGridSlotTarget,
  type TimeGridTaskDropPayload,
} from './CalendarTimeGrid';
import {
  buildTaskSnoozeUndoTarget,
  canDragScheduleItem,
  canEditRecurringSeriesOnDrag,
  canResizeScheduleItem,
  computeEventGesturePatch,
  computeTaskSnoozeTarget,
  formatMinutesHHMM,
  formatWallClockAtMinutes,
  type MonthCreateDateRange,
} from './CalendarTouchGestures';
import {
  CalendarSyncConflictBanner,
  CalendarTrashView,
} from './CalendarTrashView';
import { CalendarWeekStackedView } from './CalendarWeekStackedView';
import {
  canDeleteEventImmediately,
  collectOwnCalendarEmails,
  eventHasExternalGuests,
  extractEmailGuestsRecipients,
  extractExternalAttendeeEmails,
  isReceivedInvitation,
} from './calendar-event-guests';
import {
  useCalendarNavigationListener,
  type CalendarNavigationRequest,
} from './calendar-nav-bus';
import {
  CALENDAR_VIEW_LABELS,
  PHONE_CALENDAR_VIEWS,
  TABLET_CALENDAR_VIEWS,
  buildCalendarSyncSettingsUrl,
  deriveCalendarSyncBanner,
  formatCalendarPeriodTitle,
  formatDualEventTime,
  projectScheduleItems,
  resolveCalendarViewForLayout,
  resolveDualTimeZoneContext,
  resolveOfflineFallbackCalendars,
  stepCalendarDate,
  todayForCalendarView,
  visibleDaysForView,
  type CalendarEventResource,
  type CalendarSyncConnection,
  type CalendarTrashItemResource,
  type CalendarViewMode,
  type DualTimeZoneContext,
  type ProjectedBirthdayItem,
  type ProjectedEventItem,
  type ProjectedScheduleItem,
  type ProjectedTaskItem,
} from './calendar-projection';
import {
  CALENDAR_QUERY_KEYS,
  createLocalCalendar,
  deleteCalendarCollectionTrashItem,
  deleteCalendarEvent,
  deleteCalendarTrashItem,
  deleteLocalCalendar,
  duplicateCalendarEvent,
  editCalendarEvent,
  emptyCalendarTrash,
  exportCalendarEventIcs,
  fetchCalendarCollectionTrashDetail,
  fetchCalendarEventDetail,
  filterSendingIdentitiesForOrganizer,
  patchCalendarBuiltInVisibility,
  restoreCalendarCollectionTrashItem,
  restoreCalendarTrashItem,
  snoozeCalendarTask,
  supportsCalendarTrash,
  toggleCalendarTaskCompletion,
  triggerCalendarUpstreamSync,
  updateCalendar,
  useCalendarBirthdaysQuery,
  useCalendarCalendarsQuery,
  useCalendarCollectionTrashQuery,
  useCalendarOccurrencesQuery,
  useCalendarPreferencesQuery,
  useCalendarSendingIdentitiesQuery,
  useCalendarSyncConnectionsQuery,
  useCalendarTasksQuery,
  useCalendarTrashQuery,
  useCalendarViewPreference,
  useLiveCalendarConnection,
  type CalendarCollectionTrashSummaryResource,
  type CalendarEditEventBody,
  type CalendarEventDocument,
  type CalendarEventEditScope,
  type CalendarFollowingTasksDeleteAction,
  type CalendarSendingIdentity,
  type CalendarViewPreferencesStore,
} from './calendar-queries';

const AGENDA_INITIAL_PAST_DAYS = 14;
const AGENDA_INITIAL_FUTURE_DAYS = 45;
const AGENDA_EXPAND_STEP_DAYS = 45;
const SWIPE_COMMIT_DISTANCE_PT = 48;
const SWIPE_COMMIT_VELOCITY = 0.45;
const SWIPE_HORIZONTAL_RATIO = 1.5;
const TABLET_CALENDAR_MIN_WIDTH = 768;

const EMPTY_CALENDARS: readonly CalendarResource[] = [];
const EMPTY_OCCURRENCES: readonly CalendarEventResource[] = [];
const EMPTY_SYNC_CONNECTIONS: readonly CalendarSyncConnection[] = [];
const EMPTY_SENDING_IDENTITIES: readonly CalendarSendingIdentity[] = [];
const inFlightVisibilityKeys = new WeakMap<QueryClient, Set<string>>();
const taskToggleSeqByClient = new WeakMap<QueryClient, Map<string, number>>();

function getTaskToggleSeqMap(queryClient: QueryClient): Map<string, number> {
  let map = taskToggleSeqByClient.get(queryClient);
  if (!map) {
    map = new Map<string, number>();
    taskToggleSeqByClient.set(queryClient, map);
  }
  return map;
}

interface GestureEventEditPlan {
  readonly kind: 'move' | 'resize';
  readonly item: ProjectedEventItem;
  readonly patch: CalendarEventPatchFieldsPayload;
  readonly previousPatch: CalendarEventPatchFieldsPayload;
  readonly summaryLabel: string;
  readonly scope?: CalendarEventEditScope;
  readonly recurrenceId?: string | null;
  readonly document: CalendarEventDocument | null;
  readonly isSyncedCalendar: boolean;
  readonly hasExternalAttendees: boolean;
  readonly attendees: readonly string[];
}

interface PendingRecurringScopePrompt {
  readonly kind: 'move' | 'resize';
  readonly item: ProjectedEventItem;
  readonly targetDate: string;
  readonly originDate?: string;
  readonly startMinutes?: number;
  readonly endMinutes?: number;
  readonly isAllDayDrop?: boolean;
  readonly isDayToDay?: boolean;
  /** Whether `"All events"` is valid for this move/resize (S7: structured rule & no fixed-weekday day change). */
  readonly canApplyToSeries?: boolean;
  /** Prefetched series master document when prompting scope online. */
  readonly seriesDocument?: CalendarEventDocument | null;
}

function sanitizeIcsFilename(summary: string, eventId: string): string {
  const slug = summary
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `${slug || eventId}.ics`;
}

interface OptimisticEventHide {
  readonly key: string;
  readonly eventId: string;
  readonly scope?: CalendarEventEditScope;
  readonly recurrenceId?: string | null;
  readonly occurrenceStart?: string | null;
  readonly createdOffline: boolean;
  readonly dataUpdatedAtSnapshot: number;
}

function matchesOptimisticEventHide(
  item: CalendarEventResource,
  hide: OptimisticEventHide,
): boolean {
  if (item.id !== hide.eventId) {
    return false;
  }
  if (hide.scope === 'occurrence') {
    if (hide.recurrenceId) {
      return item.recurrence_id === hide.recurrenceId;
    }
    if (hide.occurrenceStart) {
      return item.start === hide.occurrenceStart;
    }
    return false;
  }
  if (hide.scope === 'following') {
    if (hide.recurrenceId && item.recurrence_id) {
      return item.recurrence_id >= hide.recurrenceId;
    }
    if (hide.occurrenceStart) {
      return item.start >= hide.occurrenceStart;
    }
    return false;
  }
  return true;
}

function getInFlightVisibilitySet(queryClient: QueryClient): Set<string> {
  let set = inFlightVisibilityKeys.get(queryClient);
  if (!set) {
    set = new Set<string>();
    inFlightVisibilityKeys.set(queryClient, set);
  }
  return set;
}

const defaultOpenWebBrowser = openSystemBrowserUrl;

function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return fallback;
}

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

export interface CalendarDetailPanelContext {
  readonly item: ProjectedScheduleItem;
  readonly dualTimeZone: DualTimeZoneContext;
  readonly dateTimePrefs: Partial<CalendarDateTimePreferences>;
  readonly pendingTaskIds: ReadonlySet<string>;
  readonly onToggleTask?: (item: ProjectedTaskItem, nextDone: boolean) => void;
  readonly onClose: () => void;
}

export interface CalendarScreenProps {
  /** Optional API client override for tests (defaults to `CoreRuntime.apiClient`). */
  readonly apiClient?: OutpostApiClient | null;
  /** Optional Instance base URL for HTTPS web Settings links (defaults to active auth session). */
  readonly instanceUrl?: string | null;
  /** Optional offline override (defaults to `CoreRuntime.reachability.status === 'offline'`). */
  readonly isOffline?: boolean;
  /** Optional Pending Changes engine override (defaults to `MobileRuntime.queueEngine`). */
  readonly queueEngine?: PendingChangesEngine | null;
  /** Optional Wave 2 durable staging store override (defaults to `MobileRuntime.wave2StagingStore`). */
  readonly wave2StagingStore?: DurableWave2StagingStore | null;
  /** Optional server capabilities override (defaults to signed-in `CoreRuntime` session capabilities). */
  readonly capabilities?: CapabilitySource;
  /** Optional linked Tasks slot renderer for Event Detail (#1126 seam). */
  readonly renderEventLinkedTasks?: (item: ProjectedEventItem) => React.ReactNode;
  /** Injectable browser opener for Sync Conflict & Sync Connection web Settings links. */
  readonly openWebBrowser?: (url: string) => Promise<void>;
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
  /** Optional handler for deleting a local calendar when supported. */
  readonly onDeleteCalendar?: (calendar: CalendarResource) => void | Promise<void>;
  /** Touch-editing seam (#1122): long-pressing an empty hourly slot in `CalendarTimeGrid`. */
  readonly onLongPressSlot?: (slot: TimeGridSlotTarget) => void;
  /** Touch-editing seam (#1122): long-pressing an event in time grid or stacked Week view. */
  readonly onLongPressEvent?: (item: ProjectedEventItem, day?: string) => void;
  /** Touch-editing seam (#1122): starting a bottom-edge resize drag on a timed event. */
  readonly onResizeEventStart?: (item: ProjectedEventItem) => void;
  /** Touch-editing seam (#1122): long-pressing a `Tasks calendar` item to drag/snooze it. */
  readonly onLongPressTask?: (item: ProjectedTaskItem, day?: string) => void;
  /** Optional active drag/create ghost preview rendered in `CalendarTimeGrid` (#1122). */
  readonly activeDragPreview?: TimeGridDragPreview | null;
  /** Optional highlighted drop day rendered in `CalendarWeekStackedView` (#1122). */
  readonly dragTargetDay?: string | null;
  /** Extension seam for custom Day hourly grid view. */
  readonly renderDayView?: (ctx: CalendarViewExtensionContext) => React.ReactNode;
  /** Extension seam for custom Week / Work week view. */
  readonly renderWeekView?: (ctx: CalendarViewExtensionContext) => React.ReactNode;
  /** Extension seam for custom tablet right-hand detail panel (#1120 / #1122). */
  readonly renderDetailPanel?: (ctx: CalendarDetailPanelContext) => React.ReactNode;
  /** Extension seam for custom Calendar App Drawer. */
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

const CalendarDetailPanelFrame = React.memo(function CalendarDetailPanelFrame({
  item,
  dualTimeZone,
  dateTimePrefs,
  pendingTaskIds,
  onToggleTask,
  onClose,
}: CalendarDetailPanelContext) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const timeLabel = formatDualEventTime(item, dualTimeZone, dateTimePrefs);
  const dateLabel = formatWallDate(item.firstDay, dateTimePrefs, 'full');
  const accentColor =
    item.kind === 'task' && item.isOverdue ? colors.statusErr : item.color;

  return (
    <View style={styles.detailPanelInner}>
      <View
        style={[
          styles.detailHeader,
          {
            borderBottomColor: colors.borderHairline,
            paddingHorizontal: spacing.lg,
            paddingVertical: spacing.md,
          },
        ]}
      >
        <View style={[styles.detailColorDot, { backgroundColor: accentColor }]} />
        <Text
          numberOfLines={2}
          style={[typography.body, styles.detailTitle, { color: colors.textPrimary }]}
        >
          {item.title}
        </Text>
        <Pressable
          testID="calendar-detail-panel-close"
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close details"
          hitSlop={8}
          style={({ pressed }) => [
            styles.detailCloseBtn,
            { borderRadius: radii.sm },
            pressed && { backgroundColor: colors.bgHover },
          ]}
        >
          <X size={16} color={colors.textSecondary} strokeWidth={2} />
        </Pressable>
      </View>

      <ScrollView
        contentContainerStyle={[
          styles.detailBody,
          { padding: spacing.lg, gap: spacing.md },
        ]}
      >
        <View style={styles.detailMetaRow}>
          <Clock size={15} color={colors.textSecondary} strokeWidth={1.9} />
          <View style={styles.detailMetaContent}>
            <Text style={[typography.secondary, { color: colors.textPrimary }]}>
              {dateLabel}
            </Text>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>
              {timeLabel.primary}
            </Text>
            {timeLabel.secondary ? (
              <Text style={[typography.caption, { color: colors.textMuted }]}>
                {timeLabel.secondary}
              </Text>
            ) : null}
            {timeLabel.sourceZoneNote ? (
              <Text style={[typography.caption, { color: colors.textMuted }]}>
                Event time zone: {timeLabel.sourceZoneNote}
              </Text>
            ) : null}
          </View>
        </View>

        {item.kind === 'event' ? (
          <>
            <View style={styles.detailMetaRow}>
              <View style={[styles.detailColorDot, { backgroundColor: item.color }]} />
              <Text style={[typography.secondary, { color: colors.textPrimary, flex: 1 }]}>
                {item.calendarName}
              </Text>
              {item.readOnly ? (
                <Lock size={14} color={colors.textMuted} strokeWidth={1.85} />
              ) : null}
            </View>
            {item.location ? (
              <View style={styles.detailMetaRow}>
                <MapPin size={15} color={colors.textSecondary} strokeWidth={1.9} />
                <Text style={[typography.secondary, { color: colors.textPrimary, flex: 1 }]}>
                  {item.location}
                </Text>
              </View>
            ) : null}
            {item.recurring ? (
              <View style={styles.detailMetaRow}>
                <Repeat size={15} color={colors.textSecondary} strokeWidth={1.9} />
                <Text style={[typography.caption, { color: colors.textSecondary }]}>
                  Repeating event
                </Text>
              </View>
            ) : null}
          </>
        ) : item.kind === 'birthday' ? (
          <View style={styles.detailMetaRow}>
            <Cake size={15} color={item.color} strokeWidth={1.9} />
            <Text style={[typography.secondary, { color: colors.textSecondary, flex: 1 }]}>
              Birthdays · Read only
            </Text>
            <Lock size={14} color={colors.textMuted} strokeWidth={1.85} />
          </View>
        ) : (
          <View style={styles.detailTaskActions}>
            <Pressable
              testID={`calendar-detail-task-check-${item.task.ref}`}
              disabled={Boolean(pendingTaskIds.has(item.task.id)) || !onToggleTask}
              onPress={() => onToggleTask?.(item, !item.isCompletedToday)}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: item.isCompletedToday }}
              style={[
                styles.detailTaskToggle,
                {
                  borderRadius: radii.sm,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgSubtle,
                },
              ]}
            >
              <TaskCheckMotion
                checked={item.isCompletedToday}
                ringColor={colors.accent}
                ringSize={24}
                testID={`calendar-detail-task-motion-${item.task.ref}`}
              >
                <View
                  style={[
                    styles.detailCheckbox,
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
              <Text
                style={[
                  typography.secondary,
                  {
                    color: item.isOverdue ? colors.statusErr : colors.textPrimary,
                    textDecorationLine: item.isCompletedToday ? 'line-through' : 'none',
                  },
                ]}
              >
                {item.isCompletedToday ? 'Completed today' : item.isOverdue ? 'Overdue task' : 'Mark complete'}
              </Text>
            </Pressable>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>
              Tasks calendar · {item.task.ref}
            </Text>
          </View>
        )}
      </ScrollView>
    </View>
  );
});

function CalendarScreenInner({
  apiClient: explicitApiClient,
  instanceUrl: explicitInstanceUrl,
  isOffline: explicitIsOffline,
  queueEngine: explicitQueueEngine,
  wave2StagingStore: explicitStagingStore,
  capabilities: explicitCapabilities,
  renderEventLinkedTasks,
  openWebBrowser = defaultOpenWebBrowser,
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
  onDeleteCalendar,
  onLongPressSlot,
  onLongPressEvent,
  onResizeEventStart,
  onLongPressTask,
  activeDragPreview,
  dragTargetDay,
  renderDayView,
  renderWeekView,
  renderDetailPanel,
  renderDrawerContent,
}: CalendarScreenProps & { readonly queryClient: QueryClient }) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, chromeMetrics, radii, shadows, spacing, typography } = theme;

  const apiClient =
    explicitApiClient !== undefined ? explicitApiClient : (coreRuntime?.apiClient ?? null);
  const isOffline =
    explicitIsOffline !== undefined
      ? explicitIsOffline
      : coreRuntime?.reachability.status === 'offline';
  const sessionInstanceUrl =
    coreRuntime?.authSession.state.status === 'signed_in' ||
    coreRuntime?.authSession.state.status === 'app_too_old'
      ? coreRuntime.authSession.state.instanceUrl
      : null;
  const instanceUrl = explicitInstanceUrl !== undefined ? explicitInstanceUrl : sessionInstanceUrl;
  const cacheStore =
    explicitCacheStore !== undefined
      ? explicitCacheStore
      : (mobileRuntime?.storage?.cache ?? null);
  const queueEngine =
    explicitQueueEngine !== undefined
      ? explicitQueueEngine
      : (mobileRuntime?.queueEngine ?? null);
  const wave2StagingStore =
    explicitStagingStore !== undefined
      ? explicitStagingStore
      : (mobileRuntime?.wave2StagingStore ?? null);

  // ADR-0035 + #1118: tablet Calendar views & right-hand detail panel require
  // >= 768pt width AND shortSide >= 600pt (`!layout.isPhone`). Narrowing < 768pt
  // switches cleanly to the phone view set.
  const isTabletCalendar = layout.isTablet && layout.windowWidth >= TABLET_CALENDAR_MIN_WIDTH;
  const surfaceMetrics = theme.surfaceMetrics;
  const isRouteActive = useIsShellRouteActive('calendar');
  useEffect(() => {
    setTabFocused('calendar', isRouteActive);
    return () => {
      setTabFocused('calendar', false);
    };
  }, [isRouteActive]);
  const canOpenSyncSettings = Boolean(buildCalendarSyncSettingsUrl(instanceUrl));

  const [inTrash, setInTrash] = useState(false);
  const [selectedItemKey, setSelectedItemKey] = useState<string | null>(null);
  const [phoneDetailEvent, setPhoneDetailEvent] = useState<ProjectedEventItem | null>(null);
  const [phoneDetailBirthday, setPhoneDetailBirthday] = useState<ProjectedBirthdayItem | null>(
    null,
  );
  const showPhoneDetailView = Boolean((phoneDetailEvent || phoneDetailBirthday) && !isTabletCalendar);

  useEffect(() => {
    if (!showPhoneDetailView) {
      return;
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setPhoneDetailEvent(null);
      setPhoneDetailBirthday(null);
      return true;
    });
    return () => {
      sub.remove();
    };
  }, [showPhoneDetailView]);
  const [pendingFocusEvent, setPendingFocusEvent] = useState<{
    readonly eventId: string;
    readonly recurrenceId: string | null;
  } | null>(null);
  const [createSheetSlot, setCreateSheetSlot] = useState<{
    readonly date?: string;
    readonly endDate?: string;
    readonly allDay?: boolean;
    readonly startTime?: string;
    readonly endTime?: string;
  } | null>(null);
  const [gestureBusy, setGestureBusy] = useState(false);
  const gestureBusyRef = useRef(false);
  const [recurringPrompt, setRecurringPrompt] = useState<PendingRecurringScopePrompt | null>(null);
  const [guestConfirmPlan, setGuestConfirmPlan] = useState<GestureEventEditPlan | null>(null);
  const [selectedGestureSenderId, setSelectedGestureSenderId] = useState<string | null>(null);
  const [optimisticEventHides, setOptimisticEventHides] = useState<
    readonly OptimisticEventHide[]
  >([]);
  const [pendingDetailAutoDeleteKey, setPendingDetailAutoDeleteKey] = useState<string | null>(null);
  const [agendaLongPressItem, setAgendaLongPressItem] = useState<ProjectedScheduleItem | null>(
    null,
  );
  const [agendaMoveEvent, setAgendaMoveEvent] = useState<ProjectedEventItem | null>(null);
  const activeGestureLockRef = useRef(false);
  const monthDaySheetOpenRef = useRef(false);
  const [editEventState, setEditEventState] = useState<{
    readonly eventDocument: CalendarEventDocument;
    readonly recurrenceId?: string | null;
  } | null>(null);
  const [drawerBusy, setDrawerBusy] = useState(false);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [pendingCalendarIds, setPendingCalendarIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [pendingBuiltInVisibility, setPendingBuiltInVisibility] = useState(false);
  const [trashBusy, setTrashBusy] = useState(false);
  const [trashError, setTrashError] = useState<string | null>(null);

  const sessionCapabilities =
    coreRuntime?.authSession.state.status === 'signed_in'
      ? coreRuntime.authSession.state.capabilities
      : undefined;
  const effectiveCapabilities =
    explicitCapabilities !== undefined ? explicitCapabilities : sessionCapabilities;
  const canUseCalendarTrash = supportsCalendarTrash(effectiveCapabilities);

  const preferencesQuery = useCalendarPreferencesQuery(apiClient, { isOffline, cacheStore });
  const calendarsQuery = useCalendarCalendarsQuery(apiClient, { isOffline, cacheStore });
  const syncConnectionsQuery = useCalendarSyncConnectionsQuery(apiClient, {
    isOffline,
    cacheStore,
  });
  const trashQuery = useCalendarTrashQuery(apiClient, inTrash);
  const calendarTrashQuery = useCalendarCollectionTrashQuery(
    apiClient,
    effectiveCapabilities,
    inTrash,
  );

  const trashItems = useMemo<readonly CalendarTrashItemResource[]>(() => {
    const pages = trashQuery.data?.pages ?? [];
    const seen = new Set<string>();
    const out: CalendarTrashItemResource[] = [];
    for (const page of pages) {
      for (const item of page.items) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          out.push(item);
        }
      }
    }
    return out;
  }, [trashQuery.data?.pages]);
  const trashCalendars = useMemo<readonly CalendarCollectionTrashSummaryResource[]>(
    () => calendarTrashQuery.data?.items ?? [],
    [calendarTrashQuery.data?.items],
  );
  const trashRetentionDays =
    trashQuery.data?.pages[0]?.retentionDays ?? calendarTrashQuery.data?.retention_days ?? 30;

  const serverPrefs = preferencesQuery.data;
  const dateTimePrefs = useMemo<CalendarDateTimePreferences>(
    () => calendarDateTimePrefsFromServer(serverPrefs),
    [serverPrefs],
  );

  const [liveNow, setLiveNow] = useState<Date>(() => now ?? new Date());

  // Refresh live clock every minute while Calendar is active (keeping the red
  // current-time line and midnight rollover live) plus on AppState 'active' resume.
  // Bypassed when tests inject a deterministic `now` prop.
  useEffect(() => {
    if (now !== undefined || !isRouteActive) {
      return;
    }
    const refreshNow = () => setLiveNow(new Date());
    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        refreshNow();
      }
    });

    let minuteInterval: ReturnType<typeof setInterval> | null = null;
    const msUntilNextMinute = Math.max(1_000, 60_000 - (Date.now() % 60_000) + 50);
    const alignTimer = setTimeout(() => {
      refreshNow();
      minuteInterval = setInterval(refreshNow, 60_000);
      if (
        typeof minuteInterval === 'object' &&
        minuteInterval &&
        'unref' in minuteInterval &&
        typeof minuteInterval.unref === 'function'
      ) {
        minuteInterval.unref();
      }
    }, msUntilNextMinute);
    if (
      typeof alignTimer === 'object' &&
      alignTimer &&
      'unref' in alignTimer &&
      typeof alignTimer.unref === 'function'
    ) {
      alignTimer.unref();
    }

    return () => {
      appStateSub.remove();
      clearTimeout(alignTimer);
      if (minuteInterval !== null) {
        clearInterval(minuteInterval);
      }
    };
  }, [isRouteActive, now]);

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

  const { view: rememberedView, setView: persistView } = useCalendarViewPreference(isTabletCalendar, {
    store: viewPrefsStore,
  });

  const [explicitViewOverride, setExplicitViewOverride] = useState<CalendarViewMode | null>(
    initialView ?? null,
  );
  const activeView = useMemo(
    () => resolveCalendarViewForLayout(explicitViewOverride ?? rememberedView, isTabletCalendar),
    [explicitViewOverride, isTabletCalendar, rememberedView],
  );

  const handleSelectView = useCallback(
    (next: CalendarViewMode) => {
      const normalized = resolveCalendarViewForLayout(next, isTabletCalendar);
      setInTrash(false);
      setExplicitViewOverride(normalized);
      persistView(normalized);
    },
    [isTabletCalendar, persistView],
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
      setInTrash(false);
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
        if (request.eventId) {
          setPendingFocusEvent({
            eventId: request.eventId,
            recurrenceId: request.recurrenceId ?? null,
          });
        }
      },
      [handleJumpDate],
    ),
  );

  const pendingDateLookupAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    return () => {
      pendingDateLookupAbortRef.current?.abort();
    };
  }, []);

  // Listen to "Open in Calendar" / "Open Calendar Trash" promotions from OverlayDetailHost.
  useOpenInAppTarget(
    'calendar',
    useCallback(
      (target: WorkspaceLinkTarget) => {
        pendingDateLookupAbortRef.current?.abort();
        pendingDateLookupAbortRef.current = null;
        if (target.view === 'trash') {
          setInTrash(true);
          setSelectedItemKey(null);
          setPhoneDetailEvent(null);
          setPendingFocusEvent(null);
          return;
        }
        setInTrash(false);
        if (target.kind !== 'calendar-event' || !target.id) {
          return;
        }
        if (target.date && isValidCivilDate(target.date)) {
          handleJumpDate(target.date);
          setPendingFocusEvent({
            eventId: target.id,
            recurrenceId: target.occurrence ?? null,
          });
          return;
        }
        // Target had no civil date hint: look up its start date online before arming focus
        // so we never leave a stale `pendingFocusEvent` stuck across unrelated navigation.
        if (!apiClient || isOffline) {
          return;
        }
        const controller = new AbortController();
        pendingDateLookupAbortRef.current = controller;
        void fetchCalendarEventDetail(apiClient, target.id, {
          recurrenceId: target.occurrence ?? null,
          signal: controller.signal,
        })
          .then((doc) => {
            if (controller.signal.aborted) {
              return;
            }
            const rawStart = doc.wall_start || doc.start || '';
            const day = rawStart.slice(0, 10);
            if (isValidCivilDate(day)) {
              handleJumpDate(day);
              setPendingFocusEvent({
                eventId: doc.id,
                recurrenceId: doc.recurrence_id ?? target.occurrence ?? null,
              });
            }
          })
          .catch(() => undefined);
      },
      [apiClient, handleJumpDate, isOffline],
    ),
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

  const handleJumpToday = useCallback(() => {
    setInTrash(false);
    setPendingFocusEvent(null);
    setSelectedItemKey(null);
    setPhoneDetailEvent(null);
    setPhoneDetailBirthday(null);
    setCreateSheetSlot(null);
    setEditEventState(null);
    setRecurringPrompt(null);
    setGuestConfirmPlan(null);
    if (drawerMode === 'overlay') {
      setDrawerOpen(false);
    }
    const target = todayForCalendarView(today, activeView);
    setAnchorDate(target);
    setVisibleAgendaDate(null);
    ensureAgendaCoversDate(target);
    setScrollRequest((prev) => ({ dateKey: target, seq: prev.seq + 1 }));
  }, [activeView, drawerMode, ensureAgendaCoversDate, setDrawerOpen, today]);

  useShellRouteReselect('calendar', handleJumpToday);

  const handlePressViewTab = useCallback(
    (tab: CalendarViewMode) => {
      const normalized = resolveCalendarViewForLayout(tab, isTabletCalendar);
      if (!inTrash && normalized === activeView) {
        handleJumpToday();
        return;
      }
      handleSelectView(normalized);
    },
    [activeView, handleJumpToday, handleSelectView, inTrash, isTabletCalendar],
  );

  const handleMonthDayAnchorChange = useCallback(
    (nextDate: string) => {
      if (!isValidCivilDate(nextDate)) {
        return;
      }
      setPendingFocusEvent(null);
      setAnchorDate(nextDate);
      setVisibleAgendaDate(null);
      ensureAgendaCoversDate(nextDate);
    },
    [ensureAgendaCoversDate],
  );

  const handleMonthDaySheetOpenChange = useCallback((open: boolean) => {
    monthDaySheetOpenRef.current = open;
  }, []);

  useEffect(() => {
    if (activeView !== 'month') {
      monthDaySheetOpenRef.current = false;
    }
  }, [activeView]);

  const handleStepPeriod = useCallback(
    (direction: -1 | 1) => {
      setPendingFocusEvent(null);
      const next = stepCalendarDate(anchorDate, activeView, direction);
      setAnchorDate(next);
      setVisibleAgendaDate(null);
      ensureAgendaCoversDate(next);
      setScrollRequest((prev) => ({ dateKey: next, seq: prev.seq + 1 }));
    },
    [activeView, anchorDate, ensureAgendaCoversDate],
  );

  const handleVisibleAgendaDateChange = useCallback(
    (day: string) => {
      if (!isValidCivilDate(day)) {
        return;
      }
      const nextMonth = day.slice(0, 7);
      setVisibleAgendaDate((prev) => {
        const currentMonth = (prev ?? anchorDate).slice(0, 7);
        return currentMonth === nextMonth ? prev : day;
      });
    },
    [anchorDate],
  );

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
  const syncConnections = syncConnectionsQuery.data ?? EMPTY_SYNC_CONNECTIONS;
  const syncBanner = useMemo(
    () => deriveCalendarSyncBanner(syncConnections),
    [syncConnections],
  );

  const calendarNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const cal of calendars) {
      map.set(cal.id, cal.name);
    }
    return map;
  }, [calendars]);

  // Optimistic visibility overrides reconciled with PATCH /api/v1/calendars/{id} and /api/v1/me/preferences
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
    isOffline,
    enabled: !inTrash,
  });

  const birthdaysQuery = useCalendarBirthdaysQuery(apiClient, {
    from: queryRange.from,
    to: queryRange.to,
    cacheStore,
    isOffline,
    enabled: showBirthdays && !inTrash,
  });

  const tasksQuery = useCalendarTasksQuery(apiClient, {
    from: queryRange.from,
    to: queryRange.to,
    timezone: dualTimeZone.deviceZone,
    cacheStore,
    isOffline,
    enabled: showTasks && !inTrash,
  });

  const [optimisticTaskOverrides, setOptimisticTaskOverrides] = useState<
    Readonly<
      Record<
        string,
        {
          readonly completed_at?: string;
          readonly return_date?: string;
          readonly due_date?: string;
          readonly due_time?: string;
        }
      >
    >
  >({});

  // Clear local offline overrides and refresh Calendar queries when reconnecting so fresh server state takes over.
  const prevIsOfflineRef = useRef(isOffline);
  useEffect(() => {
    if (prevIsOfflineRef.current && !isOffline) {
      setOptimisticTaskOverrides({});
      setOptimisticEventHides([]);
      void queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root });
      void queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.birthdaysRoot });
      void queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.tasksRoot });
    }
    prevIsOfflineRef.current = isOffline;
  }, [isOffline, queryClient]);

  const effectiveTasks = useMemo(() => {
    const rawTasks = tasksQuery.data ?? [];
    if (Object.keys(optimisticTaskOverrides).length === 0) {
      return rawTasks;
    }
    return rawTasks.map((task) => {
      const patch = optimisticTaskOverrides[task.id];
      if (!patch) return task;
      return {
        ...task,
        ...(Object.hasOwn(patch, 'completed_at') ? { completed_at: patch.completed_at } : {}),
        ...(Object.hasOwn(patch, 'return_date') ? { return_date: patch.return_date } : {}),
        ...(Object.hasOwn(patch, 'due_date') ? { due_date: patch.due_date } : {}),
        ...(Object.hasOwn(patch, 'due_time') ? { due_time: patch.due_time } : {}),
      };
    });
  }, [optimisticTaskOverrides, tasksQuery.data]);

  const rawOccurrenceItems = occurrencesQuery.data?.items ?? EMPTY_OCCURRENCES;
  const activeOptimisticEventHides = useMemo(
    () =>
      optimisticEventHides.filter(
        (hide) =>
          hide.createdOffline ||
          isOffline ||
          occurrencesQuery.dataUpdatedAt <= hide.dataUpdatedAtSnapshot,
      ),
    [isOffline, occurrencesQuery.dataUpdatedAt, optimisticEventHides],
  );
  const occurrenceItems = useMemo(
    () =>
      activeOptimisticEventHides.length === 0
        ? rawOccurrenceItems
        : rawOccurrenceItems.filter(
            (item) => !activeOptimisticEventHides.some((hide) => matchesOptimisticEventHide(item, hide)),
          ),
    [activeOptimisticEventHides, rawOccurrenceItems],
  );
  const allowOfflineCalendarFallback = isOffline || calendarsQuery.isError || !apiClient;
  const projectionCalendars = useMemo(
    () =>
      allowOfflineCalendarFallback
        ? resolveOfflineFallbackCalendars(effectiveCalendars, occurrenceItems)
        : effectiveCalendars,
    [allowOfflineCalendarFallback, effectiveCalendars, occurrenceItems],
  );

  const projectedItems = useMemo(
    () =>
      projectScheduleItems({
        events: occurrenceItems,
        calendars: projectionCalendars,
        birthdays: birthdaysQuery.data ?? [],
        tasks: effectiveTasks,
        today,
        displayTimeZone: dualTimeZone.deviceZone,
        showBirthdays,
        showTasks,
      }),
    [
      birthdaysQuery.data,
      dualTimeZone.deviceZone,
      effectiveTasks,
      occurrenceItems,
      projectionCalendars,
      showBirthdays,
      showTasks,
      today,
    ],
  );

  const selectedItem = useMemo(
    () => (selectedItemKey ? (projectedItems.find((item) => item.key === selectedItemKey) ?? null) : null),
    [projectedItems, selectedItemKey],
  );

  const handleSelectEventInternal = useCallback(
    (item: ProjectedEventItem) => {
      if (isTabletCalendar) {
        setSelectedItemKey(item.key);
      } else {
        setPhoneDetailBirthday(null);
        setPhoneDetailEvent(item);
      }
      onSelectEvent?.(item);
    },
    [isTabletCalendar, onSelectEvent],
  );

  const handleSelectTaskInternal = useCallback(
    (item: ProjectedTaskItem) => {
      const taskTargetId = item.task.id || item.task.ref;
      openInAppLink(
        {
          kind: 'task',
          appId: 'tasks',
          id: taskTargetId,
          label: item.title,
          canonicalPath: `/tasks/${encodeURIComponent(taskTargetId)}`,
        },
        { label: item.title },
      );
      onSelectTask?.(item);
    },
    [onSelectTask],
  );

  // Focus an event promoted via "Open in Calendar" or calendar-nav-bus once its occurrence loads.
  const pendingFocusMatch = useMemo(() => {
    if (!pendingFocusEvent || inTrash) {
      return null;
    }
    return (
      projectedItems.find(
        (item): item is ProjectedEventItem =>
          item.kind === 'event' &&
          item.event.id === pendingFocusEvent.eventId &&
          (!pendingFocusEvent.recurrenceId ||
            item.event.recurrence_id === pendingFocusEvent.recurrenceId),
      ) ??
      projectedItems.find(
        (item): item is ProjectedEventItem =>
          item.kind === 'event' && item.event.id === pendingFocusEvent.eventId,
      ) ??
      null
    );
  }, [inTrash, pendingFocusEvent, projectedItems]);

  if (pendingFocusMatch) {
    setPendingFocusEvent(null);
    if (isTabletCalendar) {
      setSelectedItemKey(pendingFocusMatch.key);
    } else {
      setPhoneDetailEvent(pendingFocusMatch);
    }
  }

  const handleSelectBirthdayInternal = useCallback(
    (item: ProjectedBirthdayItem) => {
      if (isTabletCalendar) {
        setSelectedItemKey(item.key);
      } else {
        setPhoneDetailEvent(null);
        setPhoneDetailBirthday(item);
      }
      onSelectBirthday?.(item);
    },
    [isTabletCalendar, onSelectBirthday],
  );

  const handleToggleDrawer = useCallback(() => {
    setDrawerOpen(!drawerOpen);
  }, [drawerOpen, setDrawerOpen]);

  // Keep Android tab-switching guardrail: auto-close overlay drawer when route blurs.
  const [prevRouteActive, setPrevRouteActive] = useState(isRouteActive);
  if (prevRouteActive !== isRouteActive) {
    setPrevRouteActive(isRouteActive);
    if (!isRouteActive && drawerMode === 'overlay') {
      setDrawerOpen(false);
    }
  }

  const [pendingTaskIds, setPendingTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const getLiveConnection = useLiveCalendarConnection(apiClient, isOffline);

  const handleToggleTaskInternal = useMemo(() => {
    if (onToggleTask) {
      return onToggleTask;
    }
    if (!apiClient && !(queueEngine && wave2StagingStore)) {
      return undefined;
    }
    return (item: ProjectedTaskItem, nextDone: boolean) => {
      setPendingTaskIds((prev) => {
        const next = new Set(prev);
        next.add(item.task.id);
        return next;
      });
      const finish = () => {
        setPendingTaskIds((prev) => {
          if (!prev.has(item.task.id)) return prev;
          const next = new Set(prev);
          next.delete(item.task.id);
          return next;
        });
      };

      const seqMap = getTaskToggleSeqMap(queryClient);
      const toggleSeq = (seqMap.get(item.task.id) ?? 0) + 1;
      seqMap.set(item.task.id, toggleSeq);
      const optimisticCompletedAt = nextDone ? referenceInstant.toISOString() : undefined;

      const applyOptimisticCompletion = () => {
        setOptimisticTaskOverrides((prev) => ({
          ...prev,
          [item.task.id]: {
            ...(prev[item.task.id] ?? {}),
            completed_at: optimisticCompletedAt,
            ...(nextDone ? { return_date: undefined } : {}),
          },
        }));
      };

      const clearOptimisticCompletionIfCurrent = () => {
        if (seqMap.get(item.task.id) !== toggleSeq) {
          return;
        }
        setOptimisticTaskOverrides((prev) => {
          const existing = prev[item.task.id];
          if (!existing) return prev;
          const rest = { ...existing };
          delete (rest as { completed_at?: string }).completed_at;
          delete (rest as { return_date?: string }).return_date;
          const next = { ...prev };
          if (Object.keys(rest).length === 0) {
            delete next[item.task.id];
          } else {
            next[item.task.id] = rest;
          }
          return next;
        });
      };

      if (isOffline) {
        if (!queueEngine || !wave2StagingStore) {
          showToast({ message: 'Pending Changes unavailable.', tone: 'error' });
          finish();
          return;
        }
        applyOptimisticCompletion();
        const op = nextDone
          ? enqueueTaskComplete(queueEngine, wave2StagingStore, {
              serverTaskId: item.task.id,
              ifMatch: item.task.etag ?? null,
              isRecurring: Boolean(item.task.has_recurrence || item.task.follow),
              expectedDueDate: item.task.due_date ?? null,
              expectedScheduledDueDate: item.task.scheduled_due_date ?? null,
              expectedCompletionCount: item.task.completion_count,
              expectedLastCompletedAt: item.task.last_completed_at ?? null,
              timezone: dualTimeZone.deviceZone,
              displayLabel: `Complete "${item.title}"`,
            })
          : enqueueTaskUncomplete(queueEngine, wave2StagingStore, {
              serverTaskId: item.task.id,
              ifMatch: item.task.etag ?? null,
              expectedCompletionCount: item.task.completion_count,
              timezone: dualTimeZone.deviceZone,
              displayLabel: `Reopen "${item.title}"`,
            });

        void op
          .then(() => {
            showToast({
              message: nextDone
                ? 'Task completion queued in Pending Changes.'
                : 'Task reopen queued in Pending Changes.',
            });
          })
          .catch(() => {
            clearOptimisticCompletionIfCurrent();
            showToast({ message: 'Could not queue task update right now.', tone: 'error' });
          })
          .finally(finish);
        return;
      }

      if (!apiClient) {
        finish();
        return;
      }

      // Apply immediate optimistic state online so checkbox + TaskCheckMotion fire instantly
      // without waiting for the network round-trip.
      applyOptimisticCompletion();

      void toggleCalendarTaskCompletion(apiClient, {
        task: item.task,
        nextDone,
        timezone: dualTimeZone.deviceZone,
      })
        .then(async () => {
          await queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.tasksRoot });
          clearOptimisticCompletionIfCurrent();
        })
        .catch(() => {
          clearOptimisticCompletionIfCurrent();
          showToast({
            message: 'Could not update task right now. Please try again.',
            tone: 'error',
          });
        })
        .finally(finish);
    };
  }, [
    apiClient,
    dualTimeZone.deviceZone,
    isOffline,
    onToggleTask,
    queryClient,
    queueEngine,
    referenceInstant,
    wave2StagingStore,
  ]);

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
    !isOffline &&
    !inTrash &&
    (calendarsQuery.isError ||
      occurrencesQuery.isError ||
      (showBirthdays && birthdaysQuery.isError) ||
      (showTasks && tasksQuery.isError));

  const handleRetryFailedQueries = useCallback(() => {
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

  const periodTitle = useMemo(() => {
    if (inTrash) {
      return 'Trash';
    }
    return formatCalendarPeriodTitle(
      headerDisplayDate,
      activeView,
      dateTimePrefs.weekStart,
      dateTimePrefs,
    );
  }, [activeView, dateTimePrefs, headerDisplayDate, inTrash]);

  const handlePressNew = useCallback(() => {
    if (onPressNewEvent) {
      onPressNewEvent({ date: anchorDate, view: activeView });
      return;
    }
    setCreateSheetSlot({});
  }, [activeView, anchorDate, onPressNewEvent]);

  const handleLongPressSlotInternal = useCallback(
    (slot: TimeGridSlotTarget) => {
      if (onLongPressSlot) {
        onLongPressSlot(slot);
        return;
      }
      setCreateSheetSlot({
        date: slot.date,
        startTime: formatMinutesHHMM(slot.startMinutes),
        endTime: formatMinutesHHMM(Math.min(24 * 60 - 1, slot.endMinutes)),
      });
    },
    [onLongPressSlot],
  );

  const handleLongPressMonthCreate = useCallback((range: MonthCreateDateRange) => {
    if (range.isMultiDay) {
      setCreateSheetSlot({
        date: range.startDate,
        endDate: range.endDate,
        allDay: true,
      });
      return;
    }
    setCreateSheetSlot({
      date: range.startDate,
    });
  }, []);

  const handleLongPressStackedDay = useCallback((date: string) => {
    setCreateSheetSlot({ date });
  }, []);

  const handleDragActiveChange = useCallback((active: boolean) => {
    activeGestureLockRef.current = active;
  }, []);

  const sendingIdentitiesQuery = useCalendarSendingIdentitiesQuery(
    apiClient,
    Boolean(apiClient && !isOffline),
  );
  const cachedSendingIdentities =
    queryClient.getQueryData<readonly CalendarSendingIdentity[]>(
      CALENDAR_QUERY_KEYS.sendingIdentities,
    ) ?? EMPTY_SENDING_IDENTITIES;
  const rawSendingIdentities =
    sendingIdentitiesQuery.data ??
    (cachedSendingIdentities.length > 0 ? cachedSendingIdentities : EMPTY_SENDING_IDENTITIES);

  const ownCalendarEmails = useMemo(
    () => collectOwnCalendarEmails(rawSendingIdentities, syncConnections),
    [rawSendingIdentities, syncConnections],
  );

  const commitEventGestureEdit = useCallback(
    async (
      plan: GestureEventEditPlan,
      options: { readonly notifyAttendees: boolean; readonly sendFrom?: string },
    ) => {
      gestureBusyRef.current = true;
      setGestureBusy(true);
      try {
        if (isOffline) {
          if (!queueEngine || !wave2StagingStore) {
            showToast({ message: 'Pending Changes unavailable.', tone: 'error' });
            return;
          }
          const queuedRecord = await enqueueCalendarEventPatch(queueEngine, wave2StagingStore, {
            serverEventId: plan.item.event.id,
            ifMatch: plan.document?.etag ?? plan.item.event.etag ?? null,
            patch: plan.patch,
            isRecurring: false,
            isSyncedCalendar: plan.isSyncedCalendar,
            hasExternalAttendees: plan.hasExternalAttendees,
            notifyAttendees: options.notifyAttendees,
            sendInvitationsFrom: options.notifyAttendees ? options.sendFrom : undefined,
            sendInvitationsTo:
              options.notifyAttendees && plan.attendees.length > 0 ? plan.attendees : undefined,
            displayLabel: plan.summaryLabel,
          });
          setGuestConfirmPlan(null);
          showToast({
            id: `calendar-gesture-${plan.item.event.id}`,
            message: `${plan.summaryLabel} · Offline`,
            action: {
              label: 'Undo',
              undo: true,
              run: async () => {
                if (queuedRecord?.id) {
                  const cancelRes = await queueEngine.cancelItem(queuedRecord.id);
                  if (cancelRes.status === 'cancelled') {
                    return;
                  }
                }
                await enqueueCalendarEventPatch(queueEngine, wave2StagingStore, {
                  serverEventId: plan.item.event.id,
                  ifMatch: plan.document?.etag ?? plan.item.event.etag ?? null,
                  patch: plan.previousPatch,
                  isRecurring: false,
                  isSyncedCalendar: plan.isSyncedCalendar,
                  hasExternalAttendees: plan.hasExternalAttendees,
                  notifyAttendees: options.notifyAttendees,
                  sendInvitationsFrom: options.notifyAttendees ? options.sendFrom : undefined,
                  sendInvitationsTo:
                    options.notifyAttendees && plan.attendees.length > 0 ? plan.attendees : undefined,
                  displayLabel: `Undo ${plan.summaryLabel}`,
                });
              },
              onError: (err) =>
                showToast({
                  message: getErrorMessage(err, 'Could not undo last change.'),
                  tone: 'error',
                }),
            },
          });
          return;
        }

        if (!apiClient) {
          showToast({ message: 'Calendar service unavailable.', tone: 'error' });
          return;
        }
        const effectiveScope = plan.item.recurring ? plan.scope : undefined;
        const effectiveRecurrenceId =
          effectiveScope === 'occurrence' ? (plan.recurrenceId ?? plan.item.event.recurrence_id) : undefined;
        const sendFrom =
          options.notifyAttendees && !plan.isSyncedCalendar ? options.sendFrom : undefined;
        const sendTo =
          options.notifyAttendees && !plan.isSyncedCalendar && plan.attendees.length > 0
            ? plan.attendees
            : undefined;

        const updated = await editCalendarEvent(
          apiClient,
          plan.item.event.id,
          plan.patch as CalendarEditEventBody,
          {
            ifMatch: plan.document?.etag ?? plan.item.event.etag,
            scope: effectiveScope,
            recurrenceId: effectiveRecurrenceId,
            sendInvitationsFrom: sendFrom,
            sendInvitationsTo: sendTo,
          },
        );
        queryClient.setQueryData(
          CALENDAR_QUERY_KEYS.eventDetail(plan.item.event.id, effectiveRecurrenceId),
          updated,
        );
        await queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root });
        setGuestConfirmPlan(null);
        showToast({
          id: `calendar-gesture-${plan.item.event.id}`,
          message: plan.summaryLabel,
          action: {
            label: 'Undo',
            undo: true,
            run: async () => {
              const reverted = await editCalendarEvent(
                apiClient,
                plan.item.event.id,
                plan.previousPatch as CalendarEditEventBody,
                {
                  ifMatch: updated.etag,
                  scope: effectiveScope,
                  recurrenceId: effectiveRecurrenceId,
                  sendInvitationsFrom: sendFrom,
                  sendInvitationsTo: sendTo,
                },
              );
              queryClient.setQueryData(
                CALENDAR_QUERY_KEYS.eventDetail(plan.item.event.id, effectiveRecurrenceId),
                reverted,
              );
              await queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root });
            },
            onError: (err) =>
              showToast({
                message: getErrorMessage(err, 'Could not undo last change.'),
                tone: 'error',
              }),
          },
        });
      } catch (err) {
        showToast({ message: getErrorMessage(err, 'Could not update event.'), tone: 'error' });
      } finally {
        gestureBusyRef.current = false;
        setGestureBusy(false);
      }
    },
    [apiClient, isOffline, queryClient, queueEngine, wave2StagingStore],
  );

  const prepareAndApplyEventGesture = useCallback(
    async (
      req: PendingRecurringScopePrompt,
      chosenScope?: CalendarEventEditScope,
    ) => {
      if (gestureBusyRef.current) {
        return;
      }
      const { item } = req;
      if (req.kind === 'resize' ? !canResizeScheduleItem(item) : !canDragScheduleItem(item)) {
        return;
      }

      if (item.recurring && isOffline) {
        showToast({ message: 'Connect to move or resize repeating events.' });
        return;
      }

      // S7: Before prompting scope for a repeating event online, fetch the series master
      // so we know whether `"All events"` is valid (structured rule & no fixed-weekday day move).
      if (item.recurring && !chosenScope) {
        if (!apiClient) {
          showToast({ message: 'Calendar service unavailable.', tone: 'error' });
          return;
        }
        gestureBusyRef.current = true;
        setGestureBusy(true);
        let seriesDoc: CalendarEventDocument | null = null;
        try {
          seriesDoc = await fetchCalendarEventDetail(apiClient, item.event.id, {
            recurrenceId: null,
          });
          queryClient.setQueryData(CALENDAR_QUERY_KEYS.eventDetail(item.event.id, null), seriesDoc);
        } catch (err) {
          showToast({
            message: getErrorMessage(err, 'Could not load event details before updating.'),
            tone: 'error',
          });
          gestureBusyRef.current = false;
          setGestureBusy(false);
          return;
        }
        gestureBusyRef.current = false;
        setGestureBusy(false);

        const dayChanged = req.targetDate !== (req.originDate ?? item.firstDay);
        const canApplyToSeries = canEditRecurringSeriesOnDrag({
          kind: req.kind,
          dayChanged,
          document: seriesDoc,
        });
        setRecurringPrompt({
          ...req,
          canApplyToSeries,
          seriesDocument: seriesDoc,
        });
        return;
      }

      const effectiveScope = item.recurring ? chosenScope : undefined;
      const effectiveRecurrenceId =
        effectiveScope === 'occurrence' ? (item.event.recurrence_id ?? null) : null;
      const isSyncedCalendar = Boolean(item.calendar.sync_connection_id);

      let doc: CalendarEventDocument | null = null;
      if (isOffline) {
        doc =
          queryClient.getQueryData<CalendarEventDocument>(
            CALENDAR_QUERY_KEYS.eventDetail(item.event.id, item.event.recurrence_id),
          ) ?? null;
      } else if (effectiveScope === 'series' && req.seriesDocument) {
        doc = req.seriesDocument;
      } else {
        if (!apiClient) {
          showToast({ message: 'Calendar service unavailable.', tone: 'error' });
          return;
        }
        gestureBusyRef.current = true;
        setGestureBusy(true);
        try {
          doc = await fetchCalendarEventDetail(apiClient, item.event.id, {
            recurrenceId: effectiveRecurrenceId,
          });
          queryClient.setQueryData(
            CALENDAR_QUERY_KEYS.eventDetail(item.event.id, effectiveRecurrenceId),
            doc,
          );
        } catch (err) {
          showToast({
            message: getErrorMessage(err, 'Could not load event details before updating.'),
            tone: 'error',
          });
          gestureBusyRef.current = false;
          setGestureBusy(false);
          return;
        }
        gestureBusyRef.current = false;
        setGestureBusy(false);
      }

      // B1 + S4: Compute timing patch preserving event timezone, floating semantics, and
      // series master start/end date when `scope === 'series'`.
      const computed = computeEventGesturePatch({
        kind: req.kind,
        item,
        targetDate: req.targetDate,
        originDate: req.originDate,
        startMinutes: req.startMinutes,
        endMinutes: req.endMinutes,
        isAllDayDrop: req.isAllDayDrop,
        isDayToDay: req.isDayToDay,
        displayTimeZone: dualTimeZone.deviceZone,
        scope: effectiveScope,
        document: doc,
      });
      if (!computed.changed) {
        return;
      }

      let summaryLabel: string;
      if (req.kind === 'resize') {
        const deviceEndWall = formatWallClockAtMinutes(req.targetDate, req.endMinutes ?? 0);
        summaryLabel = `Resized "${item.title}" to ${formatWallTime(deviceEndWall, dateTimePrefs)}`;
      } else if (req.isDayToDay || req.isAllDayDrop || item.allDay) {
        summaryLabel = `Moved "${item.title}" to ${formatWallDate(req.targetDate, dateTimePrefs, 'short') || req.targetDate}`;
      } else {
        const deviceStartWall = formatWallClockAtMinutes(req.targetDate, req.startMinutes ?? 0);
        summaryLabel = `Moved "${item.title}" to ${formatWallTime(deviceStartWall, dateTimePrefs)}`;
      }

      const docHasExternalGuests = doc ? eventHasExternalGuests(doc) : false;
      const docIsReceived = doc ? isReceivedInvitation(doc, ownCalendarEmails) : false;
      const externalAttendees = doc ? extractExternalAttendeeEmails(doc, ownCalendarEmails) : [];
      // When offline without a cached full document:
      // - `has_guests: false` + `participation: 'accepted'` can be a synced solo Event
      //   (Google lists the organizer as an accepted attendee), so do not prompt.
      // - `has_guests: false` + `participation: 'needs_action' | 'tentative' | 'declined'`
      //   is unambiguously a 1-on-1 Received Invitation (an organizer's own line never has
      //   those statuses), so treat as having external attendees on a synced Calendar.
      const uncachedParticipation = item.event.participation;
      const isUncachedReceivedInvitation =
        uncachedParticipation === 'needs_action' ||
        uncachedParticipation === 'tentative' ||
        uncachedParticipation === 'declined';
      const hasExternalAttendees = isOffline
        ? doc
          ? docHasExternalGuests || (isSyncedCalendar && docIsReceived)
          : item.event.has_guests === true ||
            (item.event.has_guests === false
              ? isSyncedCalendar && isUncachedReceivedInvitation
              : Boolean(uncachedParticipation) || isSyncedCalendar)
        : docHasExternalGuests || (isSyncedCalendar && docIsReceived);

      const plan: GestureEventEditPlan = {
        kind: req.kind,
        item,
        patch: computed.patch,
        previousPatch: computed.previousPatch,
        summaryLabel,
        scope: effectiveScope,
        recurrenceId: effectiveRecurrenceId,
        document: doc,
        isSyncedCalendar,
        hasExternalAttendees,
        attendees: externalAttendees,
      };

      // S6: Apply organizer-matched check BOTH online AND offline (when sending identities are cached)
      if (isOffline) {
        if (hasExternalAttendees) {
          if (isSyncedCalendar) {
            setGuestConfirmPlan(plan);
            return;
          }
          if (!docIsReceived) {
            const organizer = doc?.organizer?.trim();
            const matchingIdentities = filterSendingIdentitiesForOrganizer(
              rawSendingIdentities,
              organizer,
            );
            const knownNonOrganizer =
              Boolean(organizer) &&
              rawSendingIdentities.length > 0 &&
              matchingIdentities.length === 0;
            if (!knownNonOrganizer) {
              setSelectedGestureSenderId(null);
              setGuestConfirmPlan(plan);
              return;
            }
          }
        }
        await commitEventGestureEdit(plan, { notifyAttendees: false });
        return;
      }

      // Online external-guest check matching Event <-> Invitation & organizer-matched rules
      if (hasExternalAttendees) {
        if (isSyncedCalendar) {
          setGuestConfirmPlan(plan);
          return;
        }
        if (!docIsReceived) {
          const organizer = doc?.organizer?.trim();
          const matchingIdentities = filterSendingIdentitiesForOrganizer(
            rawSendingIdentities,
            organizer,
          );
          const userOrganizesLocalEvent =
            !organizer || sendingIdentitiesQuery.isLoading || matchingIdentities.length > 0;
          if (userOrganizesLocalEvent) {
            setSelectedGestureSenderId(null);
            setGuestConfirmPlan(plan);
            return;
          }
        }
      }

      await commitEventGestureEdit(plan, { notifyAttendees: false });
    },
    [
      apiClient,
      commitEventGestureEdit,
      dateTimePrefs,
      dualTimeZone.deviceZone,
      isOffline,
      ownCalendarEmails,
      queryClient,
      rawSendingIdentities,
      sendingIdentitiesQuery.isLoading,
    ],
  );

  const handleDropTimeGridEvent = useCallback(
    (payload: TimeGridEventDropPayload) => {
      void prepareAndApplyEventGesture({
        kind: 'move',
        item: payload.item,
        targetDate: payload.targetDate,
        originDate: payload.originDate,
        startMinutes: payload.startMinutes,
        endMinutes: payload.endMinutes,
        isAllDayDrop: payload.isAllDayDrop,
      });
    },
    [prepareAndApplyEventGesture],
  );

  const handleResizeTimeGridEventEnd = useCallback(
    (payload: TimeGridEventResizePayload) => {
      void prepareAndApplyEventGesture({
        kind: 'resize',
        item: payload.item,
        targetDate: payload.date,
        startMinutes: payload.startMinutes,
        endMinutes: payload.endMinutes,
      });
    },
    [prepareAndApplyEventGesture],
  );

  const handleDropDayToDayEvent = useCallback(
    (item: ProjectedEventItem, targetDate: string, originDate: string) => {
      void prepareAndApplyEventGesture({
        kind: 'move',
        item,
        targetDate,
        originDate,
        isDayToDay: true,
      });
    },
    [prepareAndApplyEventGesture],
  );

  const commitTaskSnoozeGesture = useCallback(
    async (
      item: ProjectedTaskItem,
      targetDate: string,
      options: { readonly startMinutes?: number | null; readonly clearDueTime?: boolean } = {},
    ) => {
      if (gestureBusyRef.current || !canDragScheduleItem(item)) {
        return;
      }
      const target = computeTaskSnoozeTarget({
        item,
        targetDate,
        targetStartMinutes: options.startMinutes,
        clearDueTime: options.clearDueTime,
      });
      if (!target.changed) {
        return;
      }
      const undoTarget = buildTaskSnoozeUndoTarget(item);
      const dateLabel = formatWallDate(target.dueDate, dateTimePrefs, 'short') || target.dueDate;
      const summaryLabel = target.dueTime
        ? `Snoozed "${item.title}" to ${dateLabel} ${target.dueTime}`
        : `Snoozed "${item.title}" to ${dateLabel}`;

      gestureBusyRef.current = true;
      setGestureBusy(true);
      try {
        if (isOffline) {
          if (!queueEngine || !wave2StagingStore) {
            showToast({ message: 'Pending Changes unavailable.', tone: 'error' });
            return;
          }
          await enqueueTaskSnooze(queueEngine, wave2StagingStore, {
            serverTaskId: item.task.id,
            ifMatch: item.task.etag ?? null,
            dueDate: target.dueDate,
            ...(target.dueTime !== undefined ? { dueTime: target.dueTime } : {}),
            timezone: dualTimeZone.deviceZone,
            displayLabel: summaryLabel,
          });
          setOptimisticTaskOverrides((prev) => ({
            ...prev,
            [item.task.id]: {
              ...(prev[item.task.id] ?? {}),
              due_date: target.dueDate,
              ...(target.dueTime !== undefined
                ? { due_time: target.dueTime === '' ? undefined : target.dueTime }
                : {}),
            },
          }));
          showToast({
            id: `calendar-snooze-${item.task.id}`,
            message: `${summaryLabel} · Offline`,
            action: {
              label: 'Undo',
              undo: true,
              run: async () => {
                await enqueueTaskSnooze(queueEngine, wave2StagingStore, {
                  serverTaskId: item.task.id,
                  ifMatch: item.task.etag ?? null,
                  dueDate: undoTarget.dueDate,
                  dueTime: undoTarget.dueTime,
                  timezone: dualTimeZone.deviceZone,
                  displayLabel: `Undo snooze "${item.title}"`,
                });
                setOptimisticTaskOverrides((prev) => ({
                  ...prev,
                  [item.task.id]: {
                    ...(prev[item.task.id] ?? {}),
                    due_date: undoTarget.dueDate,
                    due_time: undoTarget.dueTime || undefined,
                  },
                }));
              },
              onError: (err) =>
                showToast({
                  message: getErrorMessage(err, 'Could not undo last change.'),
                  tone: 'error',
                }),
            },
          });
          return;
        }

        if (!apiClient) {
          showToast({ message: 'Tasks service unavailable.', tone: 'error' });
          return;
        }
        const updated = await snoozeCalendarTask(apiClient, {
          task: item.task,
          dueDate: target.dueDate,
          dueTime: target.dueTime,
          timezone: dualTimeZone.deviceZone,
        });
        await queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.tasksRoot });
        showToast({
          id: `calendar-snooze-${item.task.id}`,
          message: summaryLabel,
          action: {
            label: 'Undo',
            undo: true,
            run: async () => {
              await snoozeCalendarTask(apiClient, {
                task: { id: item.task.id, etag: updated.etag },
                dueDate: undoTarget.dueDate,
                dueTime: undoTarget.dueTime,
                timezone: dualTimeZone.deviceZone,
              });
              await queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.tasksRoot });
            },
            onError: (err) =>
              showToast({
                message: getErrorMessage(err, 'Could not undo last change.'),
                tone: 'error',
              }),
          },
        });
      } catch (err) {
        showToast({
          message: getErrorMessage(err, 'Could not snooze task right now.'),
          tone: 'error',
        });
      } finally {
        gestureBusyRef.current = false;
        setGestureBusy(false);
      }
    },
    [
      apiClient,
      dateTimePrefs,
      dualTimeZone.deviceZone,
      isOffline,
      queryClient,
      queueEngine,
      wave2StagingStore,
    ],
  );

  const handleDropTimeGridTask = useCallback(
    (payload: TimeGridTaskDropPayload) => {
      void commitTaskSnoozeGesture(payload.item, payload.targetDate, {
        startMinutes: payload.startMinutes,
        clearDueTime: payload.clearDueTime,
      });
    },
    [commitTaskSnoozeGesture],
  );

  const handleDropDayToDayTask = useCallback(
    (item: ProjectedTaskItem, targetDate: string) => {
      void commitTaskSnoozeGesture(item, targetDate);
    },
    [commitTaskSnoozeGesture],
  );

  const gestureMatchingSenders = useMemo(
    () =>
      guestConfirmPlan && !guestConfirmPlan.isSyncedCalendar
        ? filterSendingIdentitiesForOrganizer(
            rawSendingIdentities,
            guestConfirmPlan.document?.organizer,
          )
        : EMPTY_SENDING_IDENTITIES,
    [guestConfirmPlan, rawSendingIdentities],
  );

  const effectiveGestureSenderId = useMemo(() => {
    if (
      selectedGestureSenderId &&
      gestureMatchingSenders.some((s) => s.id === selectedGestureSenderId)
    ) {
      return selectedGestureSenderId;
    }
    return (
      gestureMatchingSenders.find((s) => s.isPrimary)?.id ??
      gestureMatchingSenders[0]?.id ??
      null
    );
  }, [gestureMatchingSenders, selectedGestureSenderId]);

  const gestureLocalSendBlocked =
    Boolean(guestConfirmPlan) &&
    !isOffline &&
    !guestConfirmPlan?.isSyncedCalendar &&
    (sendingIdentitiesQuery.isLoading || !effectiveGestureSenderId);

  const handleOpenEditEvent = useCallback((doc: CalendarEventDocument) => {
    setPhoneDetailEvent(null);
    setEditEventState({
      eventDocument: doc,
      recurrenceId: doc.recurrence_id ?? null,
    });
  }, []);

  const restoreOptimisticallyDeletedEvent = useCallback((eventId: string) => {
    setOptimisticEventHides((prev) =>
      prev.some((entry) => entry.eventId === eventId)
        ? prev.filter((entry) => entry.eventId !== eventId)
        : prev,
    );
  }, []);

  const restoreOptimisticHideKey = useCallback((hideKey: string) => {
    setOptimisticEventHides((prev) =>
      prev.some((entry) => entry.key === hideKey)
        ? prev.filter((entry) => entry.key !== hideKey)
        : prev,
    );
  }, []);

  const handleEventDeleted = useCallback(
    (info: {
      readonly eventId: string;
      readonly trashId?: string | null;
      readonly title?: string;
      readonly series?: boolean;
      readonly scope?: CalendarEventEditScope;
      readonly recurrenceId?: string | null;
      readonly occurrenceStart?: string | null;
      readonly queuedOffline: boolean;
      readonly mutationId?: string | null;
      readonly followingTasksAction?: CalendarFollowingTasksDeleteAction;
      readonly movedToTrash?: boolean;
      readonly notifyAttendees?: boolean;
    }) => {
      // Close open detail sheet / panel immediately so the Undo toast is clearly visible.
      setPendingDetailAutoDeleteKey(null);
      setSelectedItemKey(null);
      setPhoneDetailEvent(null);
      const hideEntry: OptimisticEventHide = {
        key: `${info.eventId}:${info.scope ?? 'all'}:${info.recurrenceId ?? info.occurrenceStart ?? ''}`,
        eventId: info.eventId,
        scope: info.scope,
        recurrenceId: info.recurrenceId ?? null,
        occurrenceStart: info.occurrenceStart ?? null,
        createdOffline: info.queuedOffline,
        dataUpdatedAtSnapshot: occurrencesQuery.dataUpdatedAt,
      };
      setOptimisticEventHides((prev) => [
        ...prev.filter((entry) => entry.key !== hideEntry.key),
        hideEntry,
      ]);

      const restoreTargetId = info.trashId ?? info.eventId;
      const restoreOnServer = async () => {
        restoreOptimisticHideKey(hideEntry.key);
        const live = getLiveConnection();
        if (!live.apiClient || live.isOffline) return;
        await restoreCalendarTrashItem(live.apiClient, restoreTargetId);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root }),
          queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.tasksRoot }),
        ]);
      };

      if (info.queuedOffline) {
        if (info.mutationId && queueEngine) {
          showOfflineDeleteToast({
            id: `calendar-delete-${restoreTargetId}`,
            title: info.title,
            series: info.series,
            singularLabel: 'event',
            queueEngine,
            mutationIds: info.mutationId,
            onCancelled: () => {
              restoreOptimisticHideKey(hideEntry.key);
            },
            onNeedsServerRestore: restoreOnServer,
            onUndoError: (err) => {
              showToast({
                message: getErrorMessage(err, 'Could not undo event delete.'),
                tone: 'error',
              });
            },
          });
          return;
        }
        showTrashToast({
          id: `calendar-delete-${restoreTargetId}`,
          title: info.title,
          series: info.series,
          singularLabel: 'event',
          offline: true,
        });
        return;
      }

      if (info.movedToTrash) {
        if (info.notifyAttendees) {
          // Cancellations were already sent to guests, so show a 5s informational toast without Undo.
          showTrashToast({
            id: `calendar-delete-${restoreTargetId}`,
            title: info.title,
            series: info.series,
            singularLabel: 'event',
          });
        } else if (getLiveConnection().apiClient) {
          showTrashToast({
            id: `calendar-delete-${restoreTargetId}`,
            title: info.title,
            series: info.series,
            singularLabel: 'event',
            detail:
              info.followingTasksAction === 'delete'
                ? 'Linked tasks stay in Tasks Trash; Undo restores only the event.'
                : undefined,
            onUndo: restoreOnServer,
            onUndoError: (err) => {
              showToast({
                message: getErrorMessage(err, 'Could not restore event.'),
                tone: 'error',
              });
            },
          });
        }
      } else if (info.scope === 'occurrence' || info.scope === 'following') {
        showToast({
          message: info.scope === 'following' ? 'Following events deleted' : 'Event deleted',
        });
      }
    },
    [
      getLiveConnection,
      occurrencesQuery.dataUpdatedAt,
      queryClient,
      queueEngine,
      restoreOptimisticHideKey,
    ],
  );

  const writableCalendars = useMemo(
    () => filterWritableCalendars(effectiveCalendars),
    [effectiveCalendars],
  );
  const automaticFileCache = mobileRuntime?.automaticFileCache ?? null;
  const automaticCacheDir = mobileRuntime?.storage?.layout.automaticCacheDir ?? null;

  const resolveEventDocumentForAction = useCallback(
    async (item: ProjectedEventItem): Promise<CalendarEventDocument | null> => {
      const cached = queryClient.getQueryData<CalendarEventDocument>(
        CALENDAR_QUERY_KEYS.eventDetail(item.event.id, item.event.recurrence_id),
      );
      if (cached) return cached;
      if (!apiClient || isOffline) return null;
      const doc = await fetchCalendarEventDetail(apiClient, item.event.id, {
        recurrenceId: item.event.recurrence_id,
      });
      queryClient.setQueryData(
        CALENDAR_QUERY_KEYS.eventDetail(item.event.id, item.event.recurrence_id),
        doc,
      );
      return doc;
    },
    [apiClient, isOffline, queryClient],
  );

  const handleAgendaDuplicateEvent = useCallback(
    async (item: ProjectedEventItem) => {
      const targetCal = !item.readOnly
        ? item.calendar
        : (writableCalendars.find((c) => !c.hidden) ?? writableCalendars[0] ?? null);
      if (!targetCal || !apiClient || isOffline) {
        showToast({ message: 'Connect to duplicate this event.' });
        return;
      }
      try {
        await duplicateCalendarEvent(apiClient, item.event.id, targetCal.id, {
          ifMatch: item.event.etag,
        });
        showToast({ message: `Duplicated "${item.title}"` });
        void queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root });
      } catch (err) {
        showToast({ message: getErrorMessage(err, 'Could not duplicate event.'), tone: 'error' });
      }
    },
    [apiClient, isOffline, queryClient, writableCalendars],
  );

  const handleAgendaMoveEvent = useCallback(
    async (item: ProjectedEventItem, targetCal: CalendarResource) => {
      if (item.readOnly || targetCal.id === item.calendar.id) return;
      try {
        if (isOffline) {
          if (item.recurring) {
            showToast({ message: 'Connect to move repeating events.' });
            return;
          }
          if (!queueEngine || !wave2StagingStore) {
            showToast({ message: 'Pending Changes unavailable.', tone: 'error' });
            return;
          }
          await enqueueCalendarEventPatch(queueEngine, wave2StagingStore, {
            serverEventId: item.event.id,
            ifMatch: item.event.etag,
            patch: { calendar_id: targetCal.id },
            isRecurring: false,
            isSyncedCalendar: Boolean(
              item.calendar.sync_connection_id || targetCal.sync_connection_id,
            ),
            hasExternalAttendees: eventHasExternalGuests(item.event),
            notifyAttendees: false,
            displayLabel: `Move "${item.title}" to ${targetCal.name}`,
          });
          showToast({ message: `Moved to ${targetCal.name} · Offline` });
          return;
        }
        if (!apiClient) {
          showToast({ message: 'Calendar service unavailable.', tone: 'error' });
          return;
        }
        await editCalendarEvent(
          apiClient,
          item.event.id,
          { calendar_id: targetCal.id },
          {
            ifMatch: item.event.etag,
            scope: item.recurring ? 'series' : undefined,
          },
        );
        showToast({ message: `Moved to ${targetCal.name}` });
        void queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root });
      } catch (err) {
        showToast({ message: getErrorMessage(err, 'Could not move event.'), tone: 'error' });
      }
    },
    [apiClient, isOffline, queryClient, queueEngine, wave2StagingStore],
  );

  const handleAgendaEmailGuests = useCallback(
    async (item: ProjectedEventItem) => {
      try {
        const doc = await resolveEventDocumentForAction(item);
        const recipients = extractEmailGuestsRecipients(doc, ownCalendarEmails);
        if (recipients.length === 0) return;
        openComposer({
          mode: 'new',
          to: recipients,
          subject: item.title || undefined,
          source: 'other',
        });
      } catch (err) {
        showToast({ message: getErrorMessage(err, 'Could not load guests.'), tone: 'error' });
      }
    },
    [ownCalendarEmails, resolveEventDocumentForAction],
  );

  const handleAgendaExportIcs = useCallback(
    async (item: ProjectedEventItem) => {
      let tempFilename: string | null = null;
      let tempFile: Awaited<ReturnType<typeof writeScopedCacheFile>>['file'] = null;
      try {
        const cachedDoc = queryClient.getQueryData<CalendarEventDocument>(
          CALENDAR_QUERY_KEYS.eventDetail(item.event.id, item.event.recurrence_id),
        );
        let icsText = cachedDoc?.icalendar?.trim() ? cachedDoc.icalendar : '';
        if (!icsText) {
          if (!apiClient || isOffline) {
            showToast({ message: 'Connect to export this event.' });
            return;
          }
          icsText = await exportCalendarEventIcs(apiClient, item.event.id);
        }
        tempFilename = sanitizeIcsFilename(item.title, item.event.id);
        const written = await writeScopedCacheFile({
          automaticCache: automaticFileCache,
          automaticCacheDir,
          subDir: 'exports',
          filename: tempFilename,
          bytes: new TextEncoder().encode(icsText),
          mimeType: 'text/calendar',
        });
        tempFile = written.file;
        const available = await Sharing.isAvailableAsync();
        if (available) {
          await Sharing.shareAsync(written.uri, {
            mimeType: 'text/calendar',
            UTI: 'public.calendar-event',
            dialogTitle: `Export ${item.title}`,
          });
        }
      } catch (err) {
        showToast({
          message: getErrorMessage(err, 'Could not export .ics file.'),
          tone: 'error',
        });
      } finally {
        if (tempFilename) {
          await removeScopedCacheFile({
            automaticCache: automaticFileCache,
            subDir: 'exports',
            filename: tempFilename,
            file: tempFile,
          }).catch(() => undefined);
        }
      }
    },
    [apiClient, automaticCacheDir, automaticFileCache, isOffline, queryClient],
  );

  const handleAgendaDeleteEvent = useCallback(
    async (item: ProjectedEventItem) => {
      if (item.readOnly) return;
      try {
        const doc = await resolveEventDocumentForAction(item);
        if (!doc || !canDeleteEventImmediately(doc, ownCalendarEmails)) {
          setPendingDetailAutoDeleteKey(item.key);
          handleSelectEventInternal(item);
          return;
        }
        if (isOffline) {
          if (!queueEngine || !wave2StagingStore) {
            showToast({ message: 'Pending Changes unavailable.', tone: 'error' });
            return;
          }
          const queuedRecord = await enqueueCalendarEventDelete(queueEngine, wave2StagingStore, {
            serverEventId: doc.id,
            ifMatch: doc.etag,
            isRecurring: false,
            isSyncedCalendar: Boolean(item.calendar.sync_connection_id),
            hasExternalAttendees: false,
            notifyAttendees: false,
            displayLabel: `Delete "${doc.summary || item.title}"`,
          });
          handleEventDeleted({
            eventId: doc.id,
            title: doc.summary || item.title,
            queuedOffline: true,
            mutationId: queuedRecord?.id ?? null,
          });
          return;
        }
        if (!apiClient) {
          showToast({ message: 'Calendar service unavailable.', tone: 'error' });
          return;
        }
        await deleteCalendarEvent(apiClient, doc.id, { ifMatch: doc.etag });
        queryClient.removeQueries({ queryKey: ['calendar', 'event', doc.id] });
        handleEventDeleted({
          eventId: doc.id,
          title: doc.summary || item.title,
          queuedOffline: false,
          movedToTrash: true,
        });
        void Promise.all([
          queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root }),
          queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.tasksRoot }),
        ]);
      } catch (err) {
        showToast({ message: getErrorMessage(err, 'Could not delete event.'), tone: 'error' });
      }
    },
    [
      apiClient,
      handleEventDeleted,
      handleSelectEventInternal,
      isOffline,
      ownCalendarEmails,
      queryClient,
      queueEngine,
      resolveEventDocumentForAction,
      wave2StagingStore,
    ],
  );

  const agendaLongPressActions = useMemo<readonly ActionSheetAction[]>(() => {
    if (!agendaLongPressItem) return [];
    if (agendaLongPressItem.kind === 'birthday') {
      const bday = agendaLongPressItem;
      const contactName = (bday.birthday.summary || bday.title).replace(/'s birthday$/i, '').trim();
      return [
        {
          id: 'open',
          label: 'Open',
          icon: ExternalLink,
          onPress: () => handleSelectBirthdayInternal(bday),
        },
        {
          id: 'open-contact',
          label: 'Open Contact',
          icon: User,
          onPress: () =>
            openInAppLink(`outpost-item://contact/${encodeURIComponent(bday.contactId)}`, {
              label: contactName || bday.title,
            }),
        },
      ];
    }
    if (agendaLongPressItem.kind === 'task') {
      const taskItem = agendaLongPressItem;
      return [
        {
          id: 'open',
          label: 'Open',
          icon: ExternalLink,
          onPress: () => handleSelectTaskInternal(taskItem),
        },
        ...(handleToggleTaskInternal
          ? [
              {
                id: 'toggle-complete',
                label: taskItem.isCompletedToday ? 'Reopen task' : 'Mark complete',
                icon: Check,
                disabled: pendingTaskIds.has(taskItem.task.id),
                onPress: () => handleToggleTaskInternal(taskItem, !taskItem.isCompletedToday),
              },
            ]
          : []),
      ];
    }

    const ev = agendaLongPressItem;
    const cachedDoc = queryClient.getQueryData<CalendarEventDocument>(
      CALENDAR_QUERY_KEYS.eventDetail(ev.event.id, ev.event.recurrence_id),
    );
    const hasEmailableGuests = cachedDoc
      ? extractEmailGuestsRecipients(cachedDoc, ownCalendarEmails).length > 0
      : eventHasExternalGuests(ev.event) || isReceivedInvitation(ev.event, ownCalendarEmails);
    const moveTargets = writableCalendars.filter((c) => c.id !== ev.calendar.id);
    const actions: ActionSheetAction[] = [
      {
        id: 'open',
        label: 'Open',
        icon: ExternalLink,
        onPress: () => handleSelectEventInternal(ev),
      },
    ];
    if (!ev.readOnly) {
      actions.push({
        id: 'edit',
        label: 'Edit',
        detail: isOffline && !cachedDoc ? 'Needs connection' : undefined,
        icon: Pencil,
        disabled: isOffline && !cachedDoc,
        onPress: () => {
          void resolveEventDocumentForAction(ev)
            .then((doc) => {
              if (doc) handleOpenEditEvent(doc);
            })
            .catch((err) =>
              showToast({ message: getErrorMessage(err, 'Could not load event.'), tone: 'error' }),
            );
        },
      });
    }
    if (writableCalendars.length > 0) {
      actions.push({
        id: 'duplicate',
        label: ev.readOnly
          ? ev.recurring
            ? 'Copy series to Calendar'
            : 'Copy to Calendar'
          : ev.recurring
            ? 'Duplicate series'
            : 'Duplicate',
        detail: isOffline ? 'Needs connection' : undefined,
        icon: Copy,
        disabled: isOffline,
        onPress: () => void handleAgendaDuplicateEvent(ev),
      });
    }
    if (!ev.readOnly && moveTargets.length > 0) {
      actions.push({
        id: 'move-calendar',
        label: 'Move calendar',
        detail: isOffline && ev.recurring ? 'Needs connection' : undefined,
        icon: FolderInput,
        disabled: isOffline && ev.recurring,
        onPress: () => setAgendaMoveEvent(ev),
      });
    }
    if (hasEmailableGuests) {
      actions.push({
        id: 'email-guests',
        label: 'Email guests',
        detail: isOffline && !cachedDoc ? 'Needs connection' : undefined,
        icon: Mail,
        disabled: isOffline && !cachedDoc,
        onPress: () => void handleAgendaEmailGuests(ev),
      });
    }
    actions.push({
      id: 'export-ics',
      label: 'Export .ics',
      detail: isOffline && !cachedDoc?.icalendar?.trim() ? 'Needs connection' : undefined,
      icon: Download,
      disabled: isOffline && !cachedDoc?.icalendar?.trim(),
      onPress: () => void handleAgendaExportIcs(ev),
    });
    if (!ev.readOnly) {
      actions.push({
        id: 'delete',
        label: 'Move to Trash',
        icon: Trash2,
        tone: 'danger',
        onPress: () => void handleAgendaDeleteEvent(ev),
      });
    }
    return actions;
  }, [
    agendaLongPressItem,
    handleAgendaDeleteEvent,
    handleAgendaDuplicateEvent,
    handleAgendaEmailGuests,
    handleAgendaExportIcs,
    handleOpenEditEvent,
    handleSelectBirthdayInternal,
    handleSelectEventInternal,
    handleSelectTaskInternal,
    handleToggleTaskInternal,
    isOffline,
    ownCalendarEmails,
    pendingTaskIds,
    queryClient,
    resolveEventDocumentForAction,
    writableCalendars,
  ]);

  const agendaMoveCalendarActions = useMemo<readonly ActionSheetAction[]>(() => {
    if (!agendaMoveEvent) return [];
    return writableCalendars
      .filter((c) => c.id !== agendaMoveEvent.calendar.id)
      .map((cal) => ({
        id: cal.id,
        label: cal.name,
        detail: cal.sync_connection_id ? 'Synced calendar' : undefined,
        renderIcon: () => (
          <View
            style={[
              styles.detailColorDot,
              { backgroundColor: safeSwatchColor(cal.color) },
            ]}
          />
        ),
        onPress: () => void handleAgendaMoveEvent(agendaMoveEvent, cal),
      }));
  }, [agendaMoveEvent, handleAgendaMoveEvent, writableCalendars]);

  const handleEditorOrQuickSaved = useCallback(
    (info: { readonly queuedOffline: boolean }) => {
      if (info.queuedOffline) {
        showToast({ message: 'Event saved to Pending Changes.' });
      }
    },
    [],
  );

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
      <ShellHeaderNewButton
        testID="calendar-new-event-button"
        accessibilityLabel="New calendar event"
        onPress={handlePressNew}
      />
    ),
    [handlePressNew],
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
  // Universal Create (long-press `+ New` in any App) → New Event opens Quick Create here.
  useAppCreateRequest('calendar', handlePressNew);

  const handleUpstreamCalendarSync = useCallback(
    async ({ signal, maxWaitMs, syncEngine }: PullToRefreshUpstreamSyncContext) => {
      await triggerCalendarUpstreamSync({
        apiClient,
        isOffline,
        connections: syncConnections,
        calendars,
        syncEngine,
        maxWaitMs,
        signal,
      });
    },
    [apiClient, calendars, isOffline, syncConnections],
  );

  const handleRefreshCalendar = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root }),
      queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.birthdaysRoot }),
      queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.tasksRoot }),
    ]);
  }, [queryClient]);

  const { refreshControl } = usePullToRefresh({
    testID: 'calendar-refresh-control',
    onUpstreamSync: handleUpstreamCalendarSync,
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
    if (activeGestureLockRef.current || monthDaySheetOpenRef.current) {
      swipeStartRef.current = null;
      swipeLastRef.current = null;
      return;
    }
    const { pageX, pageY, timestamp } = evt.nativeEvent;
    swipeStartRef.current = { x: pageX, y: pageY, time: timestamp };
    swipeLastRef.current = { x: pageX, y: pageY, time: timestamp };
  }, []);

  const handleTouchEndOrCancel = useCallback(() => {
    swipeStartRef.current = null;
    swipeLastRef.current = null;
  }, []);

  const handleMoveShouldSetResponder = useCallback((evt: GestureResponderEvent) => {
    if (activeGestureLockRef.current || monthDaySheetOpenRef.current) {
      return false;
    }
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
      if (!start || inTrash || activeGestureLockRef.current || monthDaySheetOpenRef.current) {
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
    [handleStepPeriod, inTrash],
  );

  const handleResponderTerminate = useCallback(() => {
    swipeStartRef.current = null;
    swipeLastRef.current = null;
  }, []);

  // Calendar drawer mutations wired to real /api/v1/calendars & /api/v1/me/preferences
  const handleToggleCalendarVisibility = useCallback(
    async (calendar: CalendarResource) => {
      const inFlight = getInFlightVisibilitySet(queryClient);
      const flightKey = `cal:${calendar.id}`;
      if (isOffline || inFlight.has(flightKey)) {
        return;
      }
      const nextHidden = !calendar.hidden;
      setDrawerError(null);
      setHiddenOverrides((prev) => ({ ...prev, [calendar.id]: nextHidden }));
      if (!apiClient || typeof apiClient.PATCH !== 'function') {
        return;
      }
      inFlight.add(flightKey);
      setPendingCalendarIds((prev) => {
        const next = new Set(prev);
        next.add(calendar.id);
        return next;
      });
      try {
        await updateCalendar(apiClient, calendar, { hidden: nextHidden });
        await queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.calendars });
        setHiddenOverrides((prev) => {
          if (!Object.hasOwn(prev, calendar.id)) return prev;
          const next = { ...prev };
          delete next[calendar.id];
          return next;
        });
      } catch (error) {
        setHiddenOverrides((prev) => {
          const next = { ...prev };
          delete next[calendar.id];
          return next;
        });
        setDrawerError(getErrorMessage(error, 'Could not update calendar visibility.'));
      } finally {
        inFlight.delete(flightKey);
        setPendingCalendarIds((prev) => {
          if (!prev.has(calendar.id)) return prev;
          const next = new Set(prev);
          next.delete(calendar.id);
          return next;
        });
      }
    },
    [apiClient, isOffline, queryClient],
  );

  const handleToggleCalendarById = useCallback(
    (calendarId: string) => {
      const cal = effectiveCalendars.find((c) => c.id === calendarId);
      if (cal) {
        void handleToggleCalendarVisibility(cal);
      }
    },
    [effectiveCalendars, handleToggleCalendarVisibility],
  );

  const handleToggleBirthdays = useCallback(async () => {
    const inFlight = getInFlightVisibilitySet(queryClient);
    const flightKey = 'builtin:prefs';
    if (isOffline || inFlight.has(flightKey)) {
      return;
    }
    const nextVisible = !showBirthdays;
    setDrawerError(null);
    setBirthdaysVisibleOverride(nextVisible);
    if (!apiClient || typeof apiClient.PATCH !== 'function' || !serverPrefs) {
      return;
    }
    inFlight.add(flightKey);
    setPendingBuiltInVisibility(true);
    try {
      await patchCalendarBuiltInVisibility(apiClient, serverPrefs, {
        calendar_birthdays_visible: nextVisible,
      });
      await queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.preferences });
      setBirthdaysVisibleOverride(null);
    } catch (error) {
      setBirthdaysVisibleOverride(null);
      setDrawerError(getErrorMessage(error, 'Could not update Birthdays visibility.'));
    } finally {
      inFlight.delete(flightKey);
      setPendingBuiltInVisibility(false);
    }
  }, [apiClient, isOffline, queryClient, serverPrefs, showBirthdays]);

  const handleToggleTasks = useCallback(async () => {
    const inFlight = getInFlightVisibilitySet(queryClient);
    const flightKey = 'builtin:prefs';
    if (isOffline || inFlight.has(flightKey)) {
      return;
    }
    const nextVisible = !showTasks;
    setDrawerError(null);
    setTasksVisibleOverride(nextVisible);
    if (!apiClient || typeof apiClient.PATCH !== 'function' || !serverPrefs) {
      return;
    }
    inFlight.add(flightKey);
    setPendingBuiltInVisibility(true);
    try {
      await patchCalendarBuiltInVisibility(apiClient, serverPrefs, {
        calendar_tasks_visible: nextVisible,
      });
      await queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.preferences });
      setTasksVisibleOverride(null);
    } catch (error) {
      setTasksVisibleOverride(null);
      setDrawerError(getErrorMessage(error, 'Could not update Tasks calendar visibility.'));
    } finally {
      inFlight.delete(flightKey);
      setPendingBuiltInVisibility(false);
    }
  }, [apiClient, isOffline, queryClient, serverPrefs, showTasks]);

  const handleCreateCalendar = useCallback(
    async (input: { readonly name: string; readonly color: string }): Promise<boolean> => {
      if (!apiClient || isOffline) {
        return false;
      }
      setDrawerBusy(true);
      setDrawerError(null);
      try {
        await createLocalCalendar(apiClient, input);
        await queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root });
        return true;
      } catch (error) {
        setDrawerError(getErrorMessage(error, 'Could not create calendar.'));
        return false;
      } finally {
        setDrawerBusy(false);
      }
    },
    [apiClient, isOffline, queryClient],
  );

  const handleUpdateCalendar = useCallback(
    async (
      calendar: CalendarResource,
      patch: { readonly name?: string; readonly color?: string },
    ): Promise<boolean> => {
      if (!apiClient || isOffline) {
        return false;
      }
      setDrawerBusy(true);
      setDrawerError(null);
      try {
        await updateCalendar(apiClient, calendar, patch);
        await queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root });
        return true;
      } catch (error) {
        setDrawerError(getErrorMessage(error, 'Could not update calendar.'));
        return false;
      } finally {
        setDrawerBusy(false);
      }
    },
    [apiClient, isOffline, queryClient],
  );

  const handleDeleteCalendar = useCallback(
    async (calendar: CalendarResource): Promise<boolean> => {
      if (!apiClient || isOffline || !canUseCalendarTrash) {
        return false;
      }
      setDrawerBusy(true);
      setDrawerError(null);
      try {
        await deleteLocalCalendar(apiClient, calendar.id, { ifMatch: calendar.etag });
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root }),
          queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.tasksRoot }),
        ]);
        showTrashToast({
          id: `calendar-delete-${calendar.id}`,
          title: calendar.name,
          singularLabel: 'calendar',
          onUndo: async () => {
            try {
              await restoreCalendarCollectionTrashItem(apiClient, calendar.id);
              await Promise.all([
                queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root }),
                queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.preferences }),
                queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.tasksRoot }),
              ]);
            } catch (undoErr) {
              showToast({
                message: getErrorMessage(undoErr, `Could not restore "${calendar.name}".`),
                tone: 'error',
              });
            }
          },
        });
        return true;
      } catch (error) {
        setDrawerError(getErrorMessage(error, 'Could not move calendar to Trash.'));
        return false;
      } finally {
        setDrawerBusy(false);
      }
    },
    [apiClient, canUseCalendarTrash, isOffline, queryClient],
  );

  const handleOpenExternalUrl = useOpenExternalLink({
    instanceUrl,
    openBrowser: openWebBrowser,
  });

  const handleOpenSyncSettings = useCallback(
    (connectionId?: string) => {
      const targetUrl = buildCalendarSyncSettingsUrl(instanceUrl, connectionId);
      if (targetUrl) {
        void handleOpenExternalUrl(targetUrl);
      }
    },
    [handleOpenExternalUrl, instanceUrl],
  );

  const handleOpenTrash = useCallback(() => {
    setInTrash(true);
    setSelectedItemKey(null);
    setTrashError(null);
    if (drawerMode === 'overlay') {
      setDrawerOpen(false);
    }
  }, [drawerMode, setDrawerOpen]);

  const handleRestoreTrashItem = useCallback(
    async (item: CalendarTrashItemResource) => {
      if (!apiClient || isOffline) {
        return;
      }
      setTrashBusy(true);
      setTrashError(null);
      try {
        await restoreCalendarTrashItem(apiClient, item.id);
        restoreOptimisticallyDeletedEvent(item.id);
        await queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root });
      } catch (error) {
        setTrashError(getErrorMessage(error, 'Could not restore event.'));
      } finally {
        setTrashBusy(false);
      }
    },
    [apiClient, isOffline, queryClient, restoreOptimisticallyDeletedEvent],
  );

  const handleDeleteTrashItem = useCallback(
    async (item: CalendarTrashItemResource) => {
      if (!apiClient || isOffline) {
        return;
      }
      setTrashBusy(true);
      setTrashError(null);
      try {
        await deleteCalendarTrashItem(apiClient, item.id);
        await queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.trash });
      } catch (error) {
        setTrashError(getErrorMessage(error, 'Could not permanently delete event.'));
      } finally {
        setTrashBusy(false);
      }
    },
    [apiClient, isOffline, queryClient],
  );

  const handleRestoreTrashCalendar = useCallback(
    async (calendar: CalendarCollectionTrashSummaryResource) => {
      if (!apiClient || isOffline) {
        return;
      }
      setTrashBusy(true);
      setTrashError(null);
      try {
        const res = await restoreCalendarCollectionTrashItem(apiClient, calendar.id);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root }),
          queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.preferences }),
          queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.tasksRoot }),
        ]);
        showToast({ message: `Restored "${res.calendar.name}"` });
      } catch (error) {
        setTrashError(getErrorMessage(error, 'Could not restore calendar.'));
      } finally {
        setTrashBusy(false);
      }
    },
    [apiClient, isOffline, queryClient],
  );

  const handleDeleteTrashCalendar = useCallback(
    async (calendar: CalendarCollectionTrashSummaryResource) => {
      if (!apiClient || isOffline) {
        return;
      }
      setTrashBusy(true);
      setTrashError(null);
      try {
        await deleteCalendarCollectionTrashItem(apiClient, calendar.id);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.calendarTrash }),
          queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.trash }),
        ]);
      } catch (error) {
        setTrashError(getErrorMessage(error, 'Could not permanently delete calendar.'));
      } finally {
        setTrashBusy(false);
      }
    },
    [apiClient, isOffline, queryClient],
  );

  const handleLoadTrashCalendarDetail = useCallback(
    async (trashCalendarId: string) => {
      if (!apiClient) {
        throw new Error('Not connected to server.');
      }
      return fetchCalendarCollectionTrashDetail(apiClient, trashCalendarId);
    },
    [apiClient],
  );

  const handleEmptyTrash = useCallback(async () => {
    if (!apiClient || isOffline) {
      return;
    }
    setTrashBusy(true);
    setTrashError(null);
    try {
      await emptyCalendarTrash(apiClient);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.trash }),
        queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.calendarTrash }),
      ]);
    } catch (error) {
      setTrashError(getErrorMessage(error, 'Could not empty Calendar Trash.'));
    } finally {
      setTrashBusy(false);
    }
  }, [apiClient, isOffline, queryClient]);

  const drawerContent = useMemo(() => {
    if (renderDrawerContent) {
      return renderDrawerContent({
        calendars: effectiveCalendars,
        hiddenCalendarIds,
        showBirthdays,
        showTasks,
        onToggleCalendar: handleToggleCalendarById,
        onToggleBirthdays: () => void handleToggleBirthdays(),
        onToggleTasks: () => void handleToggleTasks(),
        onCloseDrawer: () => setDrawerOpen(false),
      });
    }
    return (
      <CalendarDrawerContent
        calendars={effectiveCalendars}
        syncConnections={syncConnections}
        birthdaysEnabled={birthdaysEnabled}
        showBirthdays={showBirthdays}
        tasksEnabled={tasksEnabled}
        showTasks={showTasks}
        inTrash={inTrash}
        trashRetentionDays={trashRetentionDays}
        busy={drawerBusy}
        isOffline={isOffline}
        pendingCalendarIds={pendingCalendarIds}
        pendingBuiltInVisibility={pendingBuiltInVisibility}
        errorMessage={drawerError}
        onToggleCalendar={handleToggleCalendarVisibility}
        onToggleBirthdays={handleToggleBirthdays}
        onToggleTasks={handleToggleTasks}
        onCreateCalendar={apiClient ? handleCreateCalendar : undefined}
        onUpdateCalendar={apiClient && typeof apiClient.PATCH === 'function' ? handleUpdateCalendar : undefined}
        onDeleteCalendar={
          onDeleteCalendar ??
          (apiClient && canUseCalendarTrash && typeof apiClient.DELETE === 'function'
            ? handleDeleteCalendar
            : undefined)
        }
        onOpenSyncSettings={canOpenSyncSettings ? handleOpenSyncSettings : undefined}
        onOpenTrash={handleOpenTrash}
      />
    );
  }, [
    apiClient,
    birthdaysEnabled,
    canOpenSyncSettings,
    canUseCalendarTrash,
    drawerBusy,
    drawerError,
    effectiveCalendars,
    handleCreateCalendar,
    handleDeleteCalendar,
    handleOpenSyncSettings,
    handleOpenTrash,
    handleToggleBirthdays,
    handleToggleCalendarById,
    handleToggleCalendarVisibility,
    handleToggleTasks,
    handleUpdateCalendar,
    hiddenCalendarIds,
    inTrash,
    isOffline,
    onDeleteCalendar,
    pendingBuiltInVisibility,
    pendingCalendarIds,
    renderDrawerContent,
    setDrawerOpen,
    showBirthdays,
    showTasks,
    syncConnections,
    tasksEnabled,
    trashRetentionDays,
  ]);

  const viewTabs = isTabletCalendar ? TABLET_CALENDAR_VIEWS : PHONE_CALENDAR_VIEWS;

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
      onSelectEvent: handleSelectEventInternal,
      onSelectTask: handleSelectTaskInternal,
      onSelectBirthday: handleSelectBirthdayInternal,
      onToggleTask: handleToggleTaskInternal,
    }),
    [
      activeView,
      anchorDate,
      dateTimePrefs,
      dualTimeZone,
      effectiveCalendars,
      handleJumpDate,
      handleSelectBirthdayInternal,
      handleSelectEventInternal,
      handleSelectTaskInternal,
      handleToggleTaskInternal,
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
  const showTabletDetailPanel = isTabletCalendar && !inTrash && Boolean(selectedItem);
  const detailPanelWidth = Math.min(360, Math.max(300, Math.round(layout.windowWidth * 0.34)));

  const renderPrimaryContent = () => {
    if (inTrash) {
      return (
        <CalendarTrashView
          items={trashItems}
          calendars={trashCalendars}
          supportsCalendarTrash={canUseCalendarTrash}
          retentionDays={trashRetentionDays}
          timezone={dualTimeZone.deviceZone}
          dateTimePrefs={dateTimePrefs}
          isLoading={trashQuery.isLoading || (canUseCalendarTrash && calendarTrashQuery.isLoading)}
          hasMore={Boolean(trashQuery.hasNextPage)}
          isLoadingMore={trashQuery.isFetchingNextPage}
          isOffline={isOffline}
          busy={trashBusy}
          errorMessage={
            trashError ??
            (trashQuery.isError || calendarTrashQuery.isError
              ? 'Could not load Calendar Trash.'
              : null)
          }
          refreshControl={refreshControl}
          onBack={() => setInTrash(false)}
          onRetry={() => {
            void trashQuery.refetch();
            if (canUseCalendarTrash) {
              void calendarTrashQuery.refetch();
            }
          }}
          onLoadMore={() => {
            if (trashQuery.hasNextPage && !trashQuery.isFetchingNextPage) {
              void trashQuery.fetchNextPage();
            }
          }}
          onRestore={handleRestoreTrashItem}
          onPermanentDelete={handleDeleteTrashItem}
          onRestoreCalendar={canUseCalendarTrash ? handleRestoreTrashCalendar : undefined}
          onPermanentDeleteCalendar={canUseCalendarTrash ? handleDeleteTrashCalendar : undefined}
          onLoadCalendarDetail={canUseCalendarTrash ? handleLoadTrashCalendarDetail : undefined}
          onEmptyTrash={handleEmptyTrash}
        />
      );
    }

    if (activeView === 'agenda') {
      return (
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
          onSelectEvent={handleSelectEventInternal}
          onSelectTask={handleSelectTaskInternal}
          onSelectBirthday={handleSelectBirthdayInternal}
          onLongPressEvent={(item) => setAgendaLongPressItem(item)}
          onLongPressTask={(item) => setAgendaLongPressItem(item)}
          onLongPressBirthday={(item) => setAgendaLongPressItem(item)}
          onToggleTask={handleToggleTaskInternal}
        />
      );
    }

    if (activeView === 'month') {
      return (
        <CalendarMonthView
          anchorDate={anchorDate}
          today={today}
          weekStart={dateTimePrefs.weekStart}
          items={projectedItems}
          dualTimeZone={dualTimeZone}
          dateTimePrefs={dateTimePrefs}
          pendingTaskIds={pendingTaskIds}
          dismissSheetSeq={scrollRequest.seq}
          onOpenDay={(date) => handleJumpDate(date, 'day')}
          onSelectEvent={handleSelectEventInternal}
          onSelectTask={handleSelectTaskInternal}
          onSelectBirthday={handleSelectBirthdayInternal}
          onToggleTask={handleToggleTaskInternal}
          onDropEventDay={handleDropDayToDayEvent}
          onDropTaskDay={handleDropDayToDayTask}
          onLongPressCreate={handleLongPressMonthCreate}
          onDragActiveChange={handleDragActiveChange}
          onAnchorDateChange={handleMonthDayAnchorChange}
          onDaySheetOpenChange={handleMonthDaySheetOpenChange}
        />
      );
    }

    if (activeView === 'day') {
      return renderDayView ? (
        renderDayView(extensionContext)
      ) : (
        <CalendarTimeGrid
          view="day"
          days={visibleDays}
          today={today}
          now={referenceInstant}
          items={projectedItems}
          dualTimeZone={dualTimeZone}
          dateTimePrefs={dateTimePrefs}
          pendingTaskIds={pendingTaskIds}
          selectedItemKey={selectedItemKey}
          refreshControl={refreshControl}
          onOpenDay={(date) => handleJumpDate(date, 'day')}
          onSelectEvent={handleSelectEventInternal}
          onSelectTask={handleSelectTaskInternal}
          onSelectBirthday={handleSelectBirthdayInternal}
          onToggleTask={handleToggleTaskInternal}
          onLongPressSlot={handleLongPressSlotInternal}
          onLongPressEvent={onLongPressEvent ? (item) => onLongPressEvent(item) : undefined}
          onResizeEventStart={onResizeEventStart}
          onLongPressTask={onLongPressTask ? (item) => onLongPressTask(item) : undefined}
          onDropEvent={handleDropTimeGridEvent}
          onResizeEventEnd={handleResizeTimeGridEventEnd}
          onDropTask={handleDropTimeGridTask}
          onDragActiveChange={handleDragActiveChange}
          activeDragPreview={activeDragPreview}
        />
      );
    }

    if (renderWeekView) {
      return renderWeekView(extensionContext);
    }

    // Portrait phone OR narrowed portrait tablet (< 768pt) Week stacks all 7 days;
    // sideways phone Week & wide tablet (>= 768pt) Week/Work week use the hour grid
    if (activeView === 'week' && !isTabletCalendar && layout.windowWidth <= layout.windowHeight) {
      return (
        <CalendarWeekStackedView
          days={visibleDays}
          today={today}
          items={projectedItems}
          dualTimeZone={dualTimeZone}
          dateTimePrefs={dateTimePrefs}
          refreshControl={refreshControl}
          dragTargetDay={dragTargetDay}
          onOpenDay={(date) => handleJumpDate(date, 'day')}
          onLongPressDay={handleLongPressStackedDay}
          onSelectEvent={handleSelectEventInternal}
          onSelectTask={handleSelectTaskInternal}
          onSelectBirthday={handleSelectBirthdayInternal}
          onLongPressEvent={onLongPressEvent}
          onLongPressTask={onLongPressTask}
          onDropEventDay={handleDropDayToDayEvent}
          onDropTaskDay={handleDropDayToDayTask}
          onDragActiveChange={handleDragActiveChange}
        />
      );
    }

    return (
      <CalendarTimeGrid
        view={activeView === 'work-week' ? 'work-week' : 'week'}
        days={visibleDays}
        today={today}
        now={referenceInstant}
        items={projectedItems}
        dualTimeZone={dualTimeZone}
        dateTimePrefs={dateTimePrefs}
        pendingTaskIds={pendingTaskIds}
        selectedItemKey={selectedItemKey}
        refreshControl={refreshControl}
        onOpenDay={(date) => handleJumpDate(date, 'day')}
        onSelectEvent={handleSelectEventInternal}
        onSelectTask={handleSelectTaskInternal}
        onSelectBirthday={handleSelectBirthdayInternal}
        onToggleTask={handleToggleTaskInternal}
        onLongPressSlot={handleLongPressSlotInternal}
        onLongPressEvent={onLongPressEvent ? (item) => onLongPressEvent(item) : undefined}
        onResizeEventStart={onResizeEventStart}
        onLongPressTask={onLongPressTask ? (item) => onLongPressTask(item) : undefined}
        onDropEvent={handleDropTimeGridEvent}
        onResizeEventEnd={handleResizeTimeGridEventEnd}
        onDropTask={handleDropTimeGridTask}
        onDragActiveChange={handleDragActiveChange}
        activeDragPreview={activeDragPreview}
      />
    );
  };

  const detailPanelContext: CalendarDetailPanelContext | null = selectedItem
    ? {
        item: selectedItem,
        dualTimeZone,
        dateTimePrefs,
        pendingTaskIds,
        onToggleTask: handleToggleTaskInternal,
        onClose: () => setSelectedItemKey(null),
      }
    : null;

  const detailPanelBody = detailPanelContext
    ? renderDetailPanel
      ? renderDetailPanel(detailPanelContext)
      : detailPanelContext.item.kind === 'event'
        ? (
            <CalendarEventDetailPane
              item={detailPanelContext.item}
              calendars={effectiveCalendars}
              dualTimeZone={dualTimeZone}
              dateTimePrefs={dateTimePrefs}
              apiClient={apiClient}
              queueEngine={explicitQueueEngine}
              wave2StagingStore={explicitStagingStore}
              capabilities={explicitCapabilities}
              isOffline={isOffline}
              instanceUrl={instanceUrl}
              ownEmails={ownCalendarEmails}
              initialAction={
                pendingDetailAutoDeleteKey === detailPanelContext.item.key ? 'delete' : null
              }
              suppressDeleteToast
              openWebBrowser={openWebBrowser}
              linkedTasksSlot={renderEventLinkedTasks?.(detailPanelContext.item)}
              presentation="panel"
              onEdit={handleOpenEditEvent}
              onDeleted={handleEventDeleted}
              onClose={() => {
                setPendingDetailAutoDeleteKey(null);
                detailPanelContext.onClose();
              }}
              closeButtonTestID="calendar-detail-panel-close"
            />
          )
        : detailPanelContext.item.kind === 'birthday'
          ? (
              <CalendarEventDetailPane
                birthday={detailPanelContext.item}
                calendars={effectiveCalendars}
                dualTimeZone={dualTimeZone}
                dateTimePrefs={dateTimePrefs}
                apiClient={apiClient}
                queueEngine={explicitQueueEngine}
                wave2StagingStore={explicitStagingStore}
                capabilities={explicitCapabilities}
                isOffline={isOffline}
                instanceUrl={instanceUrl}
                openWebBrowser={openWebBrowser}
                presentation="panel"
                onClose={detailPanelContext.onClose}
                closeButtonTestID="calendar-detail-panel-close"
              />
            )
          : <CalendarDetailPanelFrame {...detailPanelContext} />
    : null;

  const swipeViewport = (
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
      {renderPrimaryContent()}
    </View>
  );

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
          {/* Attached Calendar view tabs strip (always visible outside Trash, NO 3-Day tab) */}
          {!inTrash ? (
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
                      onPress={() => handlePressViewTab(tab)}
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

              {isTabletCalendar ? (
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
          ) : null}

          {/* Non-blocking Sync Conflict / Sync attention banner linking to HTTPS web Settings */}
          {syncBanner && !inTrash ? (
            <CalendarSyncConflictBanner
              banner={syncBanner}
              instanceUrl={instanceUrl}
              onOpenWebSettings={openWebBrowser}
            />
          ) : null}

          {/* Dual time-zone banner naming both zones whenever traveling */}
          {!inTrash && dualTimeZone.isDual && dualTimeZone.headerLabel ? (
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

          {/* Work surface + optional tablet right-hand detail panel (Flat Architectural on tablets) */}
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
              style={[
                styles.workSurfaceSplitBody,
                hasSurfaceRadius && {
                  borderRadius: surfaceMetrics.workSurfaceRadius,
                  overflow: 'hidden',
                },
              ]}
            >
              {swipeViewport}
              {showTabletDetailPanel ? (
                <>
                  <View
                    testID="calendar-detail-divider"
                    style={[
                      styles.detailDivider,
                      { backgroundColor: colors.borderHairline },
                    ]}
                  />
                  <View
                    testID="calendar-detail-panel"
                    style={[
                      styles.inlineDetailPane,
                      {
                        width: detailPanelWidth,
                        backgroundColor: colors.bgCanvas,
                      },
                    ]}
                  >
                    {detailPanelBody}
                  </View>
                </>
              ) : null}
            </View>
          </View>
        </View>
      </AppDrawer>

      {/* Phone in-shell Event / Birthday Detail sheet (#1120, #1126, #1148 scroll-at-top-then-swipe-down, W2 no native Modal) */}
      <SwipeDismissSheet
        visible={showPhoneDetailView}
        useModal={false}
        presentation="sheet"
        detents={['max']}
        maxHeightRatio={0.76}
        onDismiss={() => {
          setPendingDetailAutoDeleteKey(null);
          setPhoneDetailEvent(null);
          setPhoneDetailBirthday(null);
        }}
        backdropAccessibilityLabel="Close details"
        testID={phoneDetailEvent ? 'calendar-event-detail-sheet' : 'calendar-birthday-detail-sheet'}
        sheetTestID={phoneDetailEvent ? 'calendar-event-detail-modal' : 'calendar-birthday-detail-modal'}
      >
        {phoneDetailEvent ? (
          <CalendarEventDetailPane
            item={phoneDetailEvent}
            calendars={effectiveCalendars}
            dualTimeZone={dualTimeZone}
            dateTimePrefs={dateTimePrefs}
            apiClient={apiClient}
            queueEngine={explicitQueueEngine}
            wave2StagingStore={explicitStagingStore}
            capabilities={explicitCapabilities}
            isOffline={isOffline}
            instanceUrl={instanceUrl}
            ownEmails={ownCalendarEmails}
            initialAction={
              pendingDetailAutoDeleteKey === phoneDetailEvent.key ? 'delete' : null
            }
            suppressDeleteToast
            openWebBrowser={openWebBrowser}
            linkedTasksSlot={renderEventLinkedTasks?.(phoneDetailEvent)}
            presentation="sheet"
            onEdit={handleOpenEditEvent}
            onDeleted={handleEventDeleted}
            onClose={() => {
              setPendingDetailAutoDeleteKey(null);
              setPhoneDetailEvent(null);
            }}
            closeButtonTestID="calendar-event-detail-modal-close"
          />
        ) : phoneDetailBirthday ? (
          <CalendarEventDetailPane
            birthday={phoneDetailBirthday}
            calendars={effectiveCalendars}
            dualTimeZone={dualTimeZone}
            dateTimePrefs={dateTimePrefs}
            apiClient={apiClient}
            queueEngine={explicitQueueEngine}
            wave2StagingStore={explicitStagingStore}
            capabilities={explicitCapabilities}
            isOffline={isOffline}
            instanceUrl={instanceUrl}
            openWebBrowser={openWebBrowser}
            presentation="sheet"
            onClose={() => setPhoneDetailBirthday(null)}
            closeButtonTestID="calendar-event-detail-modal-close"
          />
        ) : null}
      </SwipeDismissSheet>

      {/* Unified multi-detent Quick Create <-> Full Event Editor sheet (#1148, #1216) */}
      <CalendarCreateEventSheet
        visible={createSheetSlot !== null}
        initialAllDay={createSheetSlot?.allDay}
        initialDate={createSheetSlot?.date ?? anchorDate}
        initialEndDate={createSheetSlot?.endDate}
        initialStartTime={createSheetSlot?.startTime}
        initialEndTime={createSheetSlot?.endTime}
        defaultCalendarId={serverPrefs?.calendar_default_id}
        calendars={effectiveCalendars}
        dateTimePrefs={dateTimePrefs}
        deviceTimeZone={dualTimeZone.deviceZone}
        now={referenceInstant}
        apiClient={apiClient}
        cacheStore={cacheStore}
        instanceUrl={instanceUrl}
        queueEngine={explicitQueueEngine}
        wave2StagingStore={explicitStagingStore}
        isOffline={isOffline}
        ownEmails={ownCalendarEmails}
        onSaved={handleEditorOrQuickSaved}
        onClose={() => setCreateSheetSlot(null)}
      />

      {/* Online-only "This event / All events" prompt for repeating event drags & resizes via ActionSheet */}
      <ActionSheet
        visible={recurringPrompt !== null}
        title={
          recurringPrompt?.kind === 'resize'
            ? 'Resize repeating event'
            : 'Move repeating event'
        }
        subtitle={
          recurringPrompt?.canApplyToSeries !== false
            ? 'Apply this change to only this occurrence or every event in the series?'
            : 'Only this event can be moved here because the repeat rule fixes specific days or uses a custom rule.'
        }
        showCancel
        onDismiss={() => setRecurringPrompt(null)}
        testID="calendar-recurring-scope"
        sheetTestID="calendar-recurring-scope-modal"
        actions={
          recurringPrompt
            ? [
                {
                  id: 'occurrence',
                  testID: 'calendar-recurring-scope-occurrence',
                  label: 'This event',
                  disabled: gestureBusy,
                  onPress: () => {
                    const pending = recurringPrompt;
                    void prepareAndApplyEventGesture(pending, 'occurrence');
                  },
                },
                ...(recurringPrompt.canApplyToSeries !== false
                  ? [
                      {
                        id: 'series',
                        testID: 'calendar-recurring-scope-series',
                        label: 'All events',
                        disabled: gestureBusy,
                        onPress: () => {
                          const pending = recurringPrompt;
                          void prepareAndApplyEventGesture(pending, 'series');
                        },
                      },
                    ]
                  : []),
              ]
            : []
        }
      />

      {/* Guest-email confirmation sheet for touch drags & resizes via SwipeDismissSheet */}
      <SwipeDismissSheet
        visible={guestConfirmPlan !== null}
        onDismiss={() => setGuestConfirmPlan(null)}
        tabletMaxWidth={420}
        backdropAccessibilityLabel="Close guest notification confirmation"
        testID="calendar-gesture-guest-confirm"
        sheetTestID="calendar-gesture-guest-confirm-modal"
      >
        {guestConfirmPlan ? (
          <View
            style={[
              styles.confirmCard,
              {
                paddingHorizontal: spacing.lg,
                paddingTop: spacing.xs,
                paddingBottom: spacing.md,
                gap: spacing.md,
              },
            ]}
          >
            <Text style={[typography.heading, { color: colors.textPrimary }]}>
              {isOffline
                ? 'Confirm offline guest notification'
                : 'Email guests about this change?'}
            </Text>
            <Text style={[typography.secondary, { color: colors.textSecondary }]}>
              {isOffline
                ? 'Changes that email external guests are held in Pending Changes until you confirm them in the foreground when back online.'
                : guestConfirmPlan.isSyncedCalendar
                  ? 'Saving to your synced calendar will email updates to the attendees.'
                  : 'Outpost can email attendees so their calendars stay up to date.'}
            </Text>

            {guestConfirmPlan.attendees.length > 0 ? (
              <Text style={[typography.caption, { color: colors.textPrimary }]}>
                Update: {guestConfirmPlan.attendees.join(', ')}
              </Text>
            ) : null}

            {!guestConfirmPlan.isSyncedCalendar && gestureMatchingSenders.length > 1 ? (
              <View style={styles.senderGroup}>
                <Text style={[typography.caption, { color: colors.textSecondary }]}>
                  Send from
                </Text>
                {gestureMatchingSenders.map((sender) => {
                  const active = sender.id === effectiveGestureSenderId;
                  return (
                    <Pressable
                      key={sender.id}
                      testID={`calendar-gesture-guest-sender-${sender.id}`}
                      onPress={() => setSelectedGestureSenderId(sender.id)}
                      style={[
                        styles.senderRow,
                        {
                          borderColor: active ? colors.accent : colors.borderHairline,
                          backgroundColor: active ? colors.selectionBg : colors.bgCanvas,
                          borderRadius: radii.sm,
                        },
                      ]}
                    >
                      <Text style={[typography.caption, { color: colors.textPrimary }]}>
                        {sender.displayName ? `${sender.displayName} <${sender.email}>` : sender.email}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}

            {isOffline &&
            !guestConfirmPlan.isSyncedCalendar &&
            gestureMatchingSenders.length === 0 ? (
              <Text
                testID="calendar-gesture-guest-offline-no-sender"
                style={[typography.caption, { color: colors.textMuted }]}
              >
                No sending address is cached offline. Queue to hold in Pending Changes and choose a sender when back online, or queue without emailing.
              </Text>
            ) : !isOffline &&
              !guestConfirmPlan.isSyncedCalendar &&
              sendingIdentitiesQuery.isLoading ? (
              <Text style={[typography.caption, { color: colors.textMuted }]}>
                Loading your sending addresses…
              </Text>
            ) : !isOffline &&
              !guestConfirmPlan.isSyncedCalendar &&
              gestureMatchingSenders.length === 0 ? (
              <Text style={[typography.caption, { color: colors.textMuted }]}>
                No Mail Account can send mail, so save without emailing guests or add a Mail Account in Settings.
              </Text>
            ) : null}

            <View style={styles.confirmActions}>
              <Pressable
                testID="calendar-gesture-guest-confirm-send"
                disabled={gestureBusy || gestureLocalSendBlocked}
                accessibilityState={{ disabled: gestureBusy || gestureLocalSendBlocked }}
                onPress={() =>
                  void commitEventGestureEdit(guestConfirmPlan, {
                    notifyAttendees: true,
                    sendFrom: effectiveGestureSenderId ?? undefined,
                  })
                }
                style={[
                  styles.confirmBtn,
                  {
                    backgroundColor: colors.accent,
                    borderColor: colors.accent,
                    borderRadius: radii.sm,
                    opacity: gestureBusy || gestureLocalSendBlocked ? 0.5 : 1,
                  },
                ]}
              >
                <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
                  {isOffline
                    ? 'Queue & confirm when online'
                    : guestConfirmPlan.isSyncedCalendar
                      ? 'Save & notify guests'
                      : 'Send emails & save'}
                </Text>
              </Pressable>

              {!guestConfirmPlan.isSyncedCalendar ? (
                <Pressable
                  testID="calendar-gesture-guest-confirm-no-email"
                  disabled={gestureBusy}
                  onPress={() =>
                    void commitEventGestureEdit(guestConfirmPlan, { notifyAttendees: false })
                  }
                  style={[
                    styles.confirmBtn,
                    {
                      backgroundColor: colors.bgCanvas,
                      borderColor: colors.borderStrong,
                      borderRadius: radii.sm,
                    },
                  ]}
                >
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    {isOffline ? 'Queue without emailing' : 'Save without emailing'}
                  </Text>
                </Pressable>
              ) : null}

              <Pressable
                testID="calendar-gesture-guest-confirm-cancel"
                onPress={() => setGuestConfirmPlan(null)}
                style={[
                  styles.confirmBtn,
                  {
                    backgroundColor: 'transparent',
                    borderColor: colors.borderHairline,
                    borderRadius: radii.sm,
                  },
                ]}
              >
                <Text style={[typography.bodyMedium, { color: colors.textSecondary }]}>
                  Cancel
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}
      </SwipeDismissSheet>

      {/* Agenda row long-press quick action sheet */}
      <ActionSheet
        visible={agendaLongPressItem !== null}
        title={agendaLongPressItem?.title ?? 'Actions'}
        subtitle={agendaLongPressItem?.calendarName}
        actions={agendaLongPressActions}
        showCancel
        onDismiss={() => setAgendaLongPressItem(null)}
        testID="calendar-agenda-action-sheet"
      />

      {/* Agenda Move calendar destination sheet */}
      <ActionSheet
        visible={agendaMoveEvent !== null}
        title="Move to calendar"
        actions={agendaMoveCalendarActions}
        showCancel
        onDismiss={() => setAgendaMoveEvent(null)}
        testID="calendar-agenda-move-calendar-sheet"
      />

      {/* Full web-parity Event Editor sheet (edit mode, #1120 + #1148) */}
      <CalendarEventEditorSheet
        visible={editEventState !== null}
        mode="edit"
        eventDocument={editEventState?.eventDocument ?? null}
        recurrenceId={editEventState?.recurrenceId ?? null}
        calendars={effectiveCalendars}
        defaultCalendarId={serverPrefs?.calendar_default_id}
        dateTimePrefs={dateTimePrefs}
        deviceTimeZone={dualTimeZone.deviceZone}
        apiClient={apiClient}
        cacheStore={cacheStore}
        instanceUrl={instanceUrl}
        queueEngine={explicitQueueEngine}
        wave2StagingStore={explicitStagingStore}
        isOffline={isOffline}
        ownEmails={ownCalendarEmails}
        linkedItemsSlot={
          editEventState?.eventDocument.id ? (
            <LinkedTasksSection
              testID="calendar-editor-linked-tasks"
              kind="event"
              targetId={editEventState.eventDocument.id}
              dateTimePrefs={dateTimePrefs}
              apiClient={apiClient}
              cacheStore={cacheStore}
              queueEngine={explicitQueueEngine}
              stagingStore={explicitStagingStore}
              isOffline={isOffline}
            />
          ) : undefined
        }
        onSaved={handleEditorOrQuickSaved}
        onClose={() => setEditEventState(null)}
      />
    </View>
  );
}

/**
 * Outpost Mobile Wave 2 Calendar screen (#1114 + #1118):
 * - Live TanStack queries rooted under `['calendar', ...]`, `['calendar-birthdays', ...]`,
 *   and `['tasks', ...]` hydrating `cache.db` FTS5
 * - Unified `Workspace Header`, always-visible text tabs (no 3-Day), `Today` jump, sideways swipe
 * - Phone views: Agenda (default), Day hour grid, Week (portrait 7-day stack / sideways hour grid),
 *   Month + day bottom sheet
 * - Tablet views (`>= 768pt` with `shortSide >= 600pt`): Day, Work week, Week (default), Month,
 *   Agenda with right-hand detail panel frame keeping the grid visible, and `< 768pt` fallback
 * - Dual time-zone header + second hour-label column preserving fractional zones
 * - Full Calendar `App Drawer` (grouped Local, Synced accounts, Subscriptions, `"From apps"`,
 *   visibility, color picker, create/rename, sync attention links), Calendar Trash browse/restore,
 *   and non-blocking `Sync Conflict` banner linking to HTTPS-validated web Settings
 * - Full 3 tablet Surface style (`inset`, `hybrid`, `flat`) & single `Phone look` parity (Light & Dark)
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
  insetSplitRow: {
    flex: 1,
    flexDirection: 'row',
    minHeight: 0,
    minWidth: 0,
  },
  insetDetailSheet: {
    flexShrink: 0,
    minHeight: 0,
  },
  workSurfaceOuter: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  workSurfaceSplitBody: {
    flex: 1,
    flexDirection: 'row',
    minHeight: 0,
    minWidth: 0,
  },
  workSurfaceInner: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  detailDivider: {
    width: StyleSheet.hairlineWidth || 1,
    alignSelf: 'stretch',
  },
  inlineDetailPane: {
    flexShrink: 0,
    minHeight: 0,
  },
  detailPanelInner: {
    flex: 1,
    minHeight: 0,
  },
  detailHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderBottomWidth: 1,
  },
  detailColorDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    flexShrink: 0,
  },
  detailTitle: {
    flex: 1,
    fontWeight: '600',
  },
  detailCloseBtn: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
  },
  detailBody: {
    flexGrow: 1,
  },
  detailMetaRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  detailMetaContent: {
    flex: 1,
    gap: 2,
  },
  detailTaskActions: {
    gap: 8,
  },
  detailTaskToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 10,
  },
  detailCheckbox: {
    width: 18,
    height: 18,
    borderWidth: 1.75,
    alignItems: 'center',
    justifyContent: 'center',
  },
  confirmCard: {
    width: '100%',
  },
  confirmActions: {
    gap: 8,
  },
  confirmBtn: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 14,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  senderGroup: {
    gap: 6,
  },
  senderRow: {
    minHeight: 38,
    paddingHorizontal: 10,
    borderWidth: 1,
    justifyContent: 'center',
  },
  phoneDetailOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 25,
  },
});
