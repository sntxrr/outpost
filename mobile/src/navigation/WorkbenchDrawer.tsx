import type { OutpostApiClient } from '@outpost/api-client';
import {
  parseQuickAddInput,
  removeQuickAddChip,
  type QuickAddParsedChip,
} from '@outpost/tasks-quick-add';
import {
  QueryClient,
  QueryClientContext,
  QueryClientProvider,
  useQueryClient,
} from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import {
  Calendar,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Hash,
  Pin,
  PinOff,
  Plus,
  Repeat,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
  Undo2,
  X,
} from 'lucide-react-native';
import React, {
  Suspense,
  lazy,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  SectionList,
  StyleSheet,
  Text,
  TextInput,
  View,
  type LayoutChangeEvent,
  type SectionListRenderItemInfo,
  type ViewStyle,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';

import {
  addCivilMonths,
  calendarDateTimePrefsFromServer,
  getDeviceTimeZone,
  resolveTimeZone,
  type CalendarDateTimePreferences,
} from '@/calendar-primitives';
import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import type { PendingChangesEngine } from '@/queue';
import { jumpCalendarToDate } from '@/screens/calendar/calendar-nav-bus';
import type { ScratchpadViewProps } from '@/screens/notes/ScratchpadView';
import {
  executeTaskComplete,
  executeTaskCreate,
  executeTaskDelete,
  executeTaskMove,
  executeTaskRestore,
  executeTaskShowNow,
  executeTaskSnooze,
  executeTaskUncomplete,
  executeUndoOfflineTaskDelete,
  useLocalToday,
  useQuickAddContactsQuery,
  useTaskPreferencesQuery,
  useTaskStagesQuery,
  useTaskTagsQuery,
  useTasksViewQuery,
} from '@/screens/tasks/tasks-queries';
import {
  buildTaskSnoozePresets,
  buildTodaySections,
  buildUpcomingSections,
  filterTasksByTagsOr,
  formatTaskDueLabel,
  formatWaitingOnSummary,
  getSubtaskProgress,
  getTaskPriorityMeta,
  isTaskBlocked,
  isTaskEffectivelyDone,
  resolvePriorityToneColor,
  type TaskResource,
  type TaskTagCountResource,
} from '@/screens/tasks/types';
import type { CacheStore, DurableNotesStagingStore, DurableWave2StagingStore } from '@/storage';
import { MODAL_SUPPORTED_ORIENTATIONS } from '@/surfaces/modal-orientations';
import { shadowTokenToStyle } from '@/surfaces/shadows';
import { SwipeableRow, type SwipeableRowAction } from '@/surfaces/SwipeableRow';
import { TaskCheckMotion } from '@/surfaces/TaskCheckMotion';
import type { SwipeSide } from '@/surfaces/swipeable-row-math';
import { TagPicker } from '@/tags/TagPicker';
import { TagPillList } from '@/tags/TagPillList';
import {
  overlayScrim,
  surfaceMetrics as allSurfaceMetrics,
  useTheme,
  type SurfaceStyle,
} from '@/theme';

import type { ShellRouteId } from './apps';
import { openInAppLink } from './link-router';
import {
  MAX_WORKBENCH_TASK_TAGS,
  WORKBENCH_DRAWER_WIDTH,
  WORKBENCH_STAY_OPEN_MIN_WIDTH,
  activeWorkbenchStages,
  buildMiniCalendarMonthGrid,
  buildWorkbenchQuickAddExtensions,
  effectiveWorkbenchTab,
  getIsoWeekNumber,
  hasActiveWorkbenchTaskFilter,
  parseWorkbenchInlineQuickAdd,
  patchWorkbenchTaskFilterPreferences,
  resolveSelectedWorkbenchStageIds,
  resolveWorkbenchDragTarget,
  resolveWorkbenchFilterState,
  shouldAutoCloseWorkbenchOnNavigate,
  taskMatchesAnyWorkbenchTagFilter,
  toggleWorkbenchStageFilter,
  toggleWorkbenchTagFilter,
  type MiniCalendarDayCell,
  type MiniCalendarMonthGrid,
  type MiniCalendarWeekRow,
  type WorkbenchDragTarget,
  type WorkbenchFilterSaveResult,
  type WorkbenchSection,
  type WorkbenchTaskFilterPatch,
  type WorkbenchTaskFilterState,
  type WorkbenchTaskScope,
  type WorkbenchTab,
} from './workbench-helpers';

export {
  MAX_WORKBENCH_TASK_TAGS,
  WORKBENCH_STAY_OPEN_MIN_WIDTH,
  activeWorkbenchStages,
  buildMiniCalendarMonthGrid,
  buildWorkbenchQuickAddExtensions,
  getIsoWeekNumber,
  hasActiveWorkbenchTaskFilter,
  parseWorkbenchInlineQuickAdd,
  patchWorkbenchTaskFilterPreferences,
  resolveSelectedWorkbenchStageIds,
  resolveWorkbenchDragTarget,
  resolveWorkbenchFilterState,
  shouldAutoCloseWorkbenchOnNavigate,
  taskMatchesAnyWorkbenchTagFilter,
  toggleWorkbenchStageFilter,
  toggleWorkbenchTagFilter,
  type MiniCalendarDayCell,
  type MiniCalendarMonthGrid,
  type MiniCalendarWeekRow,
  type WorkbenchDragTarget,
  type WorkbenchFilterSaveResult,
  type WorkbenchSection,
  type WorkbenchTaskFilterPatch,
  type WorkbenchTaskFilterState,
  type WorkbenchTaskScope,
  type WorkbenchTab,
};

/* -------------------------------------------------------------------------- */
/* Constants & Public Types                                                   */
/* -------------------------------------------------------------------------- */

export const WORKBENCH_LONG_PRESS_LIFT_MS = 320;
export const WORKBENCH_DRAG_ACTIVATION_DISTANCE = 10;

const BANNER_AUTO_DISMISS_MS = 6000;

/**
 * The Scratchpad editor (CodeMirror, Notes editor core) loads when Workbench first opens,
 * never at app start: the tab shell stays free of editor code for a fast cold launch.
 */
const LazyScratchpadView = lazy(async (): Promise<{ default: React.ComponentType<ScratchpadViewProps> }> => {
  try {
    const mod = await import('../screens/notes/ScratchpadView');
    return { default: mod.ScratchpadView };
  } catch {
    // Jest runs without dynamic `import()` support; the app bundle never takes this path.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../screens/notes/ScratchpadView') as typeof import('../screens/notes/ScratchpadView');
    return { default: mod.ScratchpadView };
  }
});

const WORKBENCH_TABS: readonly { readonly id: WorkbenchTab; readonly label: string }[] = [
  { id: 'tasks', label: 'Tasks' },
  { id: 'scratchpad', label: 'Scratchpad' },
];

const SCOPE_OPTIONS: readonly { readonly value: WorkbenchTaskScope; readonly label: string }[] = [
  { value: 'columns', label: 'All' },
  { value: 'today', label: 'Today' },
  { value: 'upcoming', label: 'Upcoming' },
];

export interface WorkbenchDrawerProps {
  readonly onClose: () => void;
  /** Currently active shell App route (hides duplicate Tasks panel when `'tasks'`). */
  readonly activeRoute?: ShellRouteId;
  /** True at 768–1023pt so navigating taps auto-close Workbench; false at >=1024pt. */
  readonly autoCloseOnNavigate?: boolean;
  /** Called when tapping a day in Mini Calendar so AppShell switches to Calendar. */
  readonly onNavigateToCalendar?: () => void;
  /** Optional explicit API client override (defaults to `CoreRuntime.apiClient`). */
  readonly apiClient?: OutpostApiClient | null;
  /** Optional explicit `cache.db` override (defaults to `MobileRuntime.storage.cache`). */
  readonly cacheStore?: CacheStore | null;
  /** Optional explicit Pending Changes engine override. */
  readonly queueEngine?: PendingChangesEngine | null;
  /** Optional explicit Wave 2 staging store override. */
  readonly stagingStore?: DurableWave2StagingStore | null;
  /** Optional offline override. */
  readonly isOffline?: boolean;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => Date;
  /** Optional IANA timezone override. */
  readonly timezone?: string;
  /** Active tab (`Tasks` | `Scratchpad`). Uncontrolled when omitted. */
  readonly tab?: WorkbenchTab;
  readonly onChangeTab?: (tab: WorkbenchTab) => void;
  /** Docked beside the App (in-flow) instead of floating over it. */
  readonly docked?: boolean;
  /** Pinned to dock beside the App; shown on the Pin button. */
  readonly pinned?: boolean;
  /** Pin/Unpin. The Pin button shows only when this is set (wide tablets, `>=1024pt`). */
  readonly onTogglePin?: () => void;
  /** Non-zero when something (Universal Create) asked for the Scratchpad editor to take focus. */
  readonly focusScratchpadRequest?: number;
  /** Called once a `focusScratchpadRequest` has been handled. */
  readonly onScratchpadFocusHandled?: () => void;
  /** Optional explicit Notes staging store (the shared Scratchpad). */
  readonly notesStagingStore?: DurableNotesStagingStore | null;
}

/* -------------------------------------------------------------------------- */
/* Compact Workbench Task Row (SwipeableRow + Long-Press Drag, NO multi-select)*/
/* -------------------------------------------------------------------------- */

interface WorkbenchTaskRowProps {
  readonly task: TaskResource;
  readonly today: string;
  readonly dateTimePrefs: Partial<CalendarDateTimePreferences>;
  readonly surface: SurfaceStyle;
  readonly isLast: boolean;
  readonly disabled: boolean;
  readonly dragEnabled: boolean;
  readonly lifted: boolean;
  readonly dropIndicator: 'before' | 'after' | null;
  readonly openSwipeSide: SwipeSide | null;
  readonly showNowAction?: boolean;
  readonly onOpenSwipeSideChange: (side: SwipeSide | null) => void;
  readonly onOpenTask: (task: TaskResource) => void;
  readonly onToggleComplete: (task: TaskResource) => void;
  readonly onSnooze: (task: TaskResource) => void;
  readonly onDelete: (task: TaskResource) => void;
  readonly onShowNow?: (task: TaskResource) => void;
  readonly onDragLift: (task: TaskResource) => void;
  readonly onDragUpdate: (task: TaskResource, translationY: number) => void;
  readonly onDragEnd: (task: TaskResource, translationY: number) => void;
  readonly onDragCancel: (task: TaskResource) => void;
  readonly onRowLayout: (taskId: string, event: LayoutChangeEvent) => void;
  readonly onTagPress?: (tag: string) => void;
}

const WorkbenchTaskRow = memo(function WorkbenchTaskRow({
  task,
  today,
  dateTimePrefs,
  surface,
  isLast,
  disabled,
  dragEnabled,
  lifted,
  dropIndicator,
  openSwipeSide,
  showNowAction = false,
  onOpenSwipeSideChange,
  onOpenTask,
  onToggleComplete,
  onSnooze,
  onDelete,
  onShowNow,
  onDragLift,
  onDragUpdate,
  onDragEnd,
  onDragCancel,
  onRowLayout,
  onTagPress,
}: WorkbenchTaskRowProps) {
  const { theme } = useTheme();
  const { colors, radii, shadows, spacing, typography } = theme;
  const metrics = allSurfaceMetrics[surface];
  const isCardSurface = metrics.itemUsesCard;

  const [dragOffset, setDragOffset] = useState<{ readonly x: number; readonly y: number } | null>(
    null,
  );

  // Long-press drag between Stages ONLY (strictly NO multi-select in Workbench!).
  // Releasing without moving cancels the lift cleanly without selecting anything.
  const longPressDragGesture = useMemo(() => {
    if (!dragEnabled || disabled) {
      return null;
    }
    const dragState = { lifted: false, moved: false };
    return Gesture.Pan()
      .withTestId(`workbench-task-drag-${task.id}`)
      .activateAfterLongPress(WORKBENCH_LONG_PRESS_LIFT_MS)
      .enabled(true)
      .runOnJS(true)
      .onStart(() => {
        dragState.lifted = true;
        dragState.moved = false;
        setDragOffset({ x: 0, y: 0 });
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
        onDragLift(task);
      })
      .onUpdate((event) => {
        if (!dragState.lifted) {
          return;
        }
        const dist = Math.hypot(event.translationX, event.translationY);
        if (!dragState.moved && dist >= WORKBENCH_DRAG_ACTIVATION_DISTANCE) {
          dragState.moved = true;
        }
        if (dragState.moved) {
          setDragOffset({ x: event.translationX, y: event.translationY });
          onDragUpdate(task, event.translationY);
        }
      })
      .onEnd((event) => {
        if (!dragState.lifted) {
          return;
        }
        const wasMoved = dragState.moved;
        dragState.lifted = false;
        dragState.moved = false;
        setDragOffset(null);
        if (!wasMoved) {
          onDragCancel(task);
          return;
        }
        onDragEnd(task, event.translationY);
      })
      .onFinalize(() => {
        if (dragState.lifted) {
          dragState.lifted = false;
          dragState.moved = false;
          setDragOffset(null);
          onDragCancel(task);
        }
      });
  }, [disabled, dragEnabled, onDragCancel, onDragEnd, onDragLift, onDragUpdate, task]);

  const isDone = isTaskEffectivelyDone(task, today);
  const blocked = isTaskBlocked(task);
  const waitingLabel = formatWaitingOnSummary(task);
  const priorityMeta = getTaskPriorityMeta(task.priority);
  const priorityColor = resolvePriorityToneColor(priorityMeta?.tone, colors);
  const subtaskProgress = getSubtaskProgress(task, today);
  const dueLabel = formatTaskDueLabel(task.due_date, task.due_time, today, dateTimePrefs);
  const isOverdue = Boolean(!isDone && task.due_date && today && task.due_date < today);
  const isDueToday = Boolean(!isDone && task.due_date && task.due_date === today);
  const pillRadius = surface === 'flat' ? radii.xs : radii.sm;

  const rightActions = useMemo<readonly SwipeableRowAction[]>(
    () => [
      {
        key: 'complete',
        label: isDone ? 'Reopen' : 'Complete',
        shortLabel: isDone ? 'Reopen' : 'Done',
        tone: 'accent',
        disabled,
        testID: `workbench-swipe-complete-${task.id}`,
        commitTestID: `workbench-swipe-complete-commit-${task.id}`,
        accessibilityLabel: isDone
          ? `Mark ${task.title} incomplete`
          : `Complete ${task.title}`,
        icon: (fg) =>
          isDone ? (
            <RotateCcw size={16} color={fg} strokeWidth={2.2} />
          ) : (
            <Check size={16} color={fg} strokeWidth={2.4} />
          ),
        onPress: () => onToggleComplete(task),
      },
    ],
    [disabled, isDone, onToggleComplete, task],
  );

  const leftActions = useMemo<readonly SwipeableRowAction[]>(
    () => [
      {
        key: 'snooze',
        label: 'Snooze',
        shortLabel: 'Snooze',
        tone: 'warn',
        disabled,
        testID: `workbench-swipe-snooze-${task.id}`,
        accessibilityLabel: `Snooze ${task.title}`,
        icon: (fg) => <Clock size={16} color={fg} strokeWidth={2.1} />,
        onPress: () => onSnooze(task),
      },
      {
        key: 'delete',
        label: 'Delete',
        shortLabel: 'Delete',
        tone: 'danger',
        disabled,
        testID: `workbench-swipe-delete-${task.id}`,
        commitTestID: `workbench-swipe-delete-commit-${task.id}`,
        accessibilityLabel: `Delete ${task.title}`,
        icon: (fg) => <Trash2 size={16} color={fg} strokeWidth={2.1} />,
        onPress: () => onDelete(task),
      },
    ],
    [disabled, onDelete, onSnooze, task],
  );

  const baseBackgroundColor = blocked
    ? colors.waitingSurface
    : isCardSurface
      ? colors.bgElevated
      : colors.bgCanvas;

  const isVisuallyLifted = lifted || dragOffset !== null;
  const liftedShadow = isVisuallyLifted
    ? shadowTokenToStyle(shadows.shadowOverlay)
    : undefined;
  const liftedTransformStyle = isVisuallyLifted
    ? {
        transform: [
          { translateX: dragOffset?.x ?? 0 },
          { translateY: dragOffset?.y ?? 0 },
          { scale: 1.015 },
        ],
        zIndex: 50,
      }
    : undefined;

  const rowOuterStyle: ViewStyle | undefined = isCardSurface
    ? {
        marginHorizontal: spacing.sm,
        marginBottom: isLast ? 0 : metrics.itemGap,
        borderRadius: metrics.itemRadius,
        overflow: 'hidden',
      }
    : undefined;

  const rowContent = (
    <View
      onLayout={(event) => onRowLayout(task.id, event)}
      style={[styles.rowWrapper, isVisuallyLifted && styles.rowWrapperLifted]}
    >
      {dropIndicator === 'before' ? (
        <View
          testID={`workbench-drop-before-${task.id}`}
          pointerEvents="none"
          style={[styles.dropLine, styles.dropLineTop, { backgroundColor: colors.accent }]}
        />
      ) : null}

      <Pressable
        testID={`workbench-task-row-${task.id}`}
        disabled={disabled}
        onPress={() => onOpenTask(task)}
        accessibilityRole="button"
        accessibilityLabel={`${task.title}, ${isDone ? 'Completed' : 'Open'}`}
        style={({ pressed }) => [
          styles.taskRowSurface,
          isCardSurface
            ? {
                borderRadius: metrics.itemRadius,
                borderWidth: 1,
                borderColor: isVisuallyLifted
                  ? colors.selectionBorder
                  : colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : baseBackgroundColor,
                paddingHorizontal: spacing.md,
                paddingVertical: spacing.sm + 2,
              }
            : {
                borderRadius: 0,
                borderBottomWidth: isLast ? 0 : 1,
                borderBottomColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : baseBackgroundColor,
                paddingHorizontal: spacing.md,
                paddingVertical: spacing.sm + 2,
              },
          isVisuallyLifted && styles.rowLifted,
          liftedTransformStyle,
          liftedShadow,
        ]}
      >
        <View style={styles.taskRowLayout}>
          <Pressable
            testID={`workbench-task-checkbox-${task.id}`}
            disabled={disabled}
            onPress={(event) => {
              event.stopPropagation();
              if (isDone) {
                void Haptics.selectionAsync().catch(() => undefined);
              } else {
                void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(
                  () => undefined,
                );
              }
              onToggleComplete(task);
            }}
            hitSlop={10}
            accessibilityRole="checkbox"
            accessibilityLabel={
              isDone ? `Mark ${task.title} incomplete` : `Complete ${task.title}`
            }
            accessibilityState={{ checked: isDone, disabled }}
            style={styles.circleCheckHitTarget}
          >
            <TaskCheckMotion
              testID={`workbench-check-motion-${task.id}`}
              checked={isDone}
              ringColor={colors.accent}
              ringSize={24}
              haptics={false}
            >
              <View
                style={[
                  styles.circleCheck,
                  {
                    borderRadius: surface === 'flat' ? radii.xs : radii.pill,
                    borderColor: isDone ? colors.accent : colors.borderStrong,
                    backgroundColor: isDone ? colors.accent : 'transparent',
                  },
                ]}
              >
                {isDone ? <Check size={11} color={colors.accentFg} strokeWidth={2.6} /> : null}
              </View>
            </TaskCheckMotion>
          </Pressable>

          <View style={styles.taskContent}>
            <View style={styles.taskTitleRow}>
              <Text
                numberOfLines={2}
                style={[
                  typography.secondary,
                  styles.taskTitle,
                  {
                    color: isDone ? colors.textMuted : colors.textPrimary,
                    textDecorationLine: isDone ? 'line-through' : 'none',
                  },
                ]}
              >
                {task.title}
              </Text>
              <Text
                style={[
                  typography.monoSmall,
                  styles.tabular,
                  { color: colors.textMuted },
                ]}
              >
                {task.ref}
              </Text>
            </View>

            {waitingLabel ? (
              <View style={styles.waitingRow}>
                <Clock size={11} color={colors.statusWarn} strokeWidth={2} />
                <Text
                  numberOfLines={1}
                  style={[typography.micro, { color: colors.statusWarn }]}
                >
                  {waitingLabel}
                </Text>
              </View>
            ) : null}

            {(priorityMeta || dueLabel || task.has_recurrence || subtaskProgress) ? (
              <View style={styles.metaRow}>
                {priorityMeta ? (
                  <View
                    style={[
                      styles.pill,
                      {
                        borderRadius: pillRadius,
                        borderColor: colors.borderHairline,
                        backgroundColor: colors.bgSubtle,
                      },
                    ]}
                  >
                    <Text style={[typography.micro, { color: priorityColor }]}>
                      {priorityMeta.shortLabel}
                    </Text>
                  </View>
                ) : null}

                {dueLabel ? (
                  <View style={styles.inlineMeta}>
                    <Calendar
                      size={11}
                      color={
                        isOverdue
                          ? colors.statusErr
                          : isDueToday
                            ? colors.accentText
                            : colors.textMuted
                      }
                      strokeWidth={2}
                    />
                    <Text
                      style={[
                        typography.micro,
                        styles.tabular,
                        {
                          color: isOverdue
                            ? colors.statusErr
                            : isDueToday
                              ? colors.accentText
                              : colors.textMuted,
                        },
                      ]}
                    >
                      {dueLabel}
                    </Text>
                  </View>
                ) : null}

                {task.has_recurrence ? (
                  <Repeat size={11} color={colors.textMuted} strokeWidth={2} />
                ) : null}

                {subtaskProgress ? (
                  <View style={styles.inlineMeta}>
                    <CheckSquare size={11} color={colors.textMuted} strokeWidth={2} />
                    <Text
                      style={[
                        typography.monoSmall,
                        styles.tabular,
                        { color: colors.textMuted },
                      ]}
                    >
                      {subtaskProgress.label}
                    </Text>
                  </View>
                ) : null}
              </View>
            ) : null}

            {task.tags && task.tags.length > 0 ? (
              <TagPillList
                testID={`workbench-task-tags-${task.id}`}
                tags={task.tags}
                maxVisible={3}
                size="compact"
                onTagPress={onTagPress}
              />
            ) : null}
          </View>

          {showNowAction && onShowNow ? (
            <Pressable
              testID={`workbench-show-now-${task.id}`}
              onPress={(event) => {
                event.stopPropagation();
                onShowNow(task);
              }}
              accessibilityRole="button"
              accessibilityLabel={`Show ${task.title} now`}
              style={({ pressed }) => [
                styles.showNowBtn,
                {
                  borderRadius: pillRadius,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                },
              ]}
            >
              <Text style={[typography.micro, { color: colors.accentText }]}>
                Show now
              </Text>
            </Pressable>
          ) : null}
        </View>
      </Pressable>

      {dropIndicator === 'after' ? (
        <View
          testID={`workbench-drop-after-${task.id}`}
          pointerEvents="none"
          style={[styles.dropLine, styles.dropLineBottom, { backgroundColor: colors.accent }]}
        />
      ) : null}
    </View>
  );

  const swipeRow = (
    <SwipeableRow
      testID={`workbench-swipe-row-${task.id}`}
      panTestID={`workbench-row-pan-${task.id}`}
      trayTestID={`workbench-row-tray-${task.id}`}
      foregroundTestID={`workbench-row-fg-${task.id}`}
      rightActions={rightActions}
      leftActions={leftActions}
      enableFullSwipeRight={true}
      enableFullSwipeLeft={true}
      fullSwipeLeftTarget="outer-edge"
      enabled={!isVisuallyLifted && !disabled}
      dragLifted={isVisuallyLifted}
      openSide={openSwipeSide}
      onOpenSideChange={onOpenSwipeSideChange}
      simultaneousWithExternalGesture={longPressDragGesture ?? undefined}
      containerStyle={rowOuterStyle}
    >
      {rowContent}
    </SwipeableRow>
  );

  if (longPressDragGesture) {
    return <GestureDetector gesture={longPressDragGesture}>{swipeRow}</GestureDetector>;
  }
  return swipeRow;
});

/* -------------------------------------------------------------------------- */
/* Live Tablet Workbench Drawer                                               */
/* -------------------------------------------------------------------------- */

type WorkbenchBannerState =
  | {
      readonly kind: 'complete_undo';
      readonly task: TaskResource;
      readonly restoreSubtaskIds?: readonly string[];
      readonly expectedCompletionCount?: number;
      readonly queued: boolean;
    }
  | {
      readonly kind: 'delete_undo';
      readonly task: TaskResource;
      readonly queued: boolean;
      readonly queuedRecordId?: string;
    }
  | {
      readonly kind: 'notice';
      readonly message: string;
      readonly isError?: boolean;
    };

function WorkbenchDrawerInner({
  onClose,
  activeRoute = 'email',
  autoCloseOnNavigate = false,
  onNavigateToCalendar,
  apiClient: explicitApiClient,
  cacheStore: explicitCacheStore,
  queueEngine: explicitQueueEngine,
  stagingStore: explicitStagingStore,
  isOffline: explicitOffline,
  now: explicitNow,
  timezone: explicitTimezone,
  tab: controlledTab,
  onChangeTab,
  docked = false,
  pinned = false,
  onTogglePin,
  focusScratchpadRequest = 0,
  onScratchpadFocusHandled,
  notesStagingStore: explicitNotesStagingStore,
}: WorkbenchDrawerProps) {
  const { theme, surface } = useTheme();
  const { colors, colorMode, shadows, spacing, radii, typography } = theme;
  const metrics = allSurfaceMetrics[surface];
  const queryClient = useQueryClient();
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();

  const apiClient =
    explicitApiClient !== undefined
      ? explicitApiClient
      : (coreRuntime?.apiClient ?? null);
  const cacheStore =
    explicitCacheStore !== undefined
      ? explicitCacheStore
      : (mobileRuntime?.storage?.cache ?? null);
  const queueEngine =
    explicitQueueEngine !== undefined
      ? explicitQueueEngine
      : (mobileRuntime?.queueEngine ?? null);
  const stagingStore =
    explicitStagingStore !== undefined
      ? explicitStagingStore
      : (mobileRuntime?.wave2StagingStore ?? null);
  const isOffline =
    explicitOffline !== undefined
      ? explicitOffline
      : coreRuntime?.reachability.status === 'offline';

  const isInTasksApp = activeRoute === 'tasks';

  // Tasks | Scratchpad tabs. Inside the Tasks App the Scratchpad shows directly.
  const [uncontrolledTab, setUncontrolledTab] = useState<WorkbenchTab>('tasks');
  const chosenTab = controlledTab ?? uncontrolledTab;
  const activeTab = effectiveWorkbenchTab(chosenTab, activeRoute);
  const showTabs = !isInTasksApp;
  const showTasksPanel = !isInTasksApp;

  // The Scratchpad editor takes focus only when asked: a tap on its tab, or Universal
  // Create. A Workbench restored docked at launch never pops the keyboard by itself.
  const [scratchpadAutoFocus] = useState(() => focusScratchpadRequest > 0);
  const [scratchpadFocusTick, setScratchpadFocusTick] = useState(0);
  const onScratchpadFocusHandledRef = useRef(onScratchpadFocusHandled);
  useEffect(() => {
    onScratchpadFocusHandledRef.current = onScratchpadFocusHandled;
  }, [onScratchpadFocusHandled]);
  // A new request while open moves the caret to the end (adjusted during render, React's
  // pattern for state derived from a changed prop); a request present at mount is
  // covered by `scratchpadAutoFocus`.
  const [seenFocusRequest, setSeenFocusRequest] = useState(focusScratchpadRequest);
  if (focusScratchpadRequest !== seenFocusRequest) {
    setSeenFocusRequest(focusScratchpadRequest);
    if (focusScratchpadRequest > 0) {
      setScratchpadFocusTick((tick) => tick + 1);
    }
  }
  useEffect(() => {
    if (focusScratchpadRequest > 0) {
      onScratchpadFocusHandledRef.current?.();
    }
  }, [focusScratchpadRequest]);

  const handleSelectTab = useCallback(
    (next: WorkbenchTab) => {
      void Haptics.selectionAsync().catch(() => undefined);
      if (next === 'scratchpad' && chosenTab !== 'scratchpad') {
        setScratchpadFocusTick((tick) => tick + 1);
      }
      setUncontrolledTab(next);
      onChangeTab?.(next);
    },
    [chosenTab, onChangeTab],
  );

  const notesStagingStore =
    explicitNotesStagingStore !== undefined
      ? explicitNotesStagingStore
      : (mobileRuntime?.notesStagingStore ?? null);
  const [scratchpadNotice, setScratchpadNotice] = useState<{
    readonly message: string;
    readonly isError: boolean;
    readonly action?: { readonly label: string; readonly onPress: () => void };
  } | null>(null);
  useEffect(() => {
    if (!scratchpadNotice) return undefined;
    const timer = setTimeout(() => setScratchpadNotice(null), BANNER_AUTO_DISMISS_MS);
    return () => clearTimeout(timer);
  }, [scratchpadNotice]);
  const handleOpenScratchpadNote = useCallback(
    (noteId: string) => {
      openInAppLink(`outpost-item://note/${noteId}`);
      if (autoCloseOnNavigate) {
        onClose();
      }
    },
    [autoCloseOnNavigate, onClose],
  );

  const preferencesQuery = useTaskPreferencesQuery(apiClient, !isOffline);
  const timezone = useMemo(
    () =>
      resolveTimeZone(
        explicitTimezone ??
          preferencesQuery.data?.calendar_timezone ??
          getDeviceTimeZone(),
      ),
    [explicitTimezone, preferencesQuery.data?.calendar_timezone],
  );
  const dateTimePrefs = useMemo<CalendarDateTimePreferences>(
    () => calendarDateTimePrefsFromServer(preferencesQuery.data),
    [preferencesQuery.data],
  );
  const today = useLocalToday(timezone, { now: explicitNow });

  // Mini Calendar browsing state (advances cleanly on local midnight rollover if tracking previous today)
  const [browsingMonthDate, setBrowsingMonthDate] = useState<string>(today);
  const [selectedCalDate, setSelectedCalDate] = useState<string>(today);
  const prevTodayRef = useRef<string>(today);

  useEffect(() => {
    const prevToday = prevTodayRef.current;
    if (prevToday === today) {
      return;
    }
    prevTodayRef.current = today;
    setSelectedCalDate((prev) => (prev === prevToday ? today : prev));
    setBrowsingMonthDate((prev) =>
      prev.slice(0, 7) === prevToday.slice(0, 7) ? today : prev,
    );
  }, [today]);

  const monthGrid = useMemo(
    () =>
      buildMiniCalendarMonthGrid({
        monthDate: browsingMonthDate,
        today,
        weekStart: dateTimePrefs.weekStart,
      }),
    [browsingMonthDate, dateTimePrefs.weekStart, today],
  );

  // Synced workbench_task_* filter state + serialized persistence queue
  const [pendingFilterPatch, setPendingFilterPatch] = useState<WorkbenchTaskFilterPatch>({});
  const unsavedFilterRef = useRef<WorkbenchTaskFilterPatch>({});
  const filterSaveChainRef = useRef<Promise<void>>(Promise.resolve());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const filter = useMemo(
    () => resolveWorkbenchFilterState(preferencesQuery.data, pendingFilterPatch),
    [pendingFilterPatch, preferencesQuery.data],
  );

  const [filterPanelOpen, setFilterPanelOpen] = useState(false);
  const [tagPickerOpen, setTagPickerOpen] = useState(false);
  const [collapsedSectionKeys, setCollapsedSectionKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [addingStageId, setAddingStageId] = useState<string | null>(null);
  const [inlineAddText, setInlineAddText] = useState('');
  const [inlineAddError, setInlineAddError] = useState<string | null>(null);
  const [inlineAddSubmitting, setInlineAddSubmitting] = useState(false);

  const [openSwipeRow, setOpenSwipeRow] = useState<{
    readonly taskId: string;
    readonly side: SwipeSide;
  } | null>(null);
  const [snoozeTarget, setSnoozeTarget] = useState<TaskResource | null>(null);
  const [banner, setBanner] = useState<WorkbenchBannerState | null>(null);
  const [pendingTaskIds, setPendingTaskIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [liftedTaskId, setLiftedTaskId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    readonly stageId: string;
    readonly taskId: string | null;
    readonly edge: 'before' | 'after';
  } | null>(null);
  const rowHeightsRef = useRef<Map<string, number>>(new Map());
  const headerHeightsRef = useRef<Map<string, number>>(new Map());
  const footerHeightsRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    if (!banner) {
      return;
    }
    const timer = setTimeout(() => {
      setBanner(null);
    }, BANNER_AUTO_DISMISS_MS);
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      (timer as { unref?: () => void }).unref?.();
    }
    return () => {
      clearTimeout(timer);
    };
  }, [banner]);

  // Live Tasks queries (disabled inside Tasks App to avoid duplicate fetches)
  const stagesQuery = useTaskStagesQuery(apiClient, timezone, showTasksPanel);
  const allStages = useMemo(() => stagesQuery.data ?? [], [stagesQuery.data]);
  const activeStages = useMemo(() => activeWorkbenchStages(allStages), [allStages]);
  const doneStageIds = useMemo(
    () => new Set(allStages.filter((s) => s.role === 'done').map((s) => s.id)),
    [allStages],
  );
  const stageMetaById = useMemo(() => {
    const map = new Map<string, { readonly name: string; readonly role?: string | null }>();
    for (const s of allStages) {
      map.set(s.id, { name: s.name, role: s.role });
    }
    return map;
  }, [allStages]);

  const queryView: 'all' | 'today' | 'upcoming' =
    filter.scope === 'today'
      ? 'today'
      : filter.scope === 'upcoming'
        ? 'upcoming'
        : 'all';

  const tasksQuery = useTasksViewQuery(apiClient, {
    view: queryView,
    timezone,
    tags: filter.tags,
    cacheStore,
    stageMetaById,
    enabled: showTasksPanel,
  });
  const taskTagsQuery = useTaskTagsQuery(apiClient, showTasksPanel);
  const taskTags = useMemo(() => taskTagsQuery.data ?? [], [taskTagsQuery.data]);

  const selectedStageIds = useMemo(
    () => resolveSelectedWorkbenchStageIds(filter.columns, activeStages),
    [activeStages, filter.columns],
  );
  const selectedStages = useMemo(() => {
    const set = new Set(selectedStageIds);
    return activeStages.filter((s) => set.has(s.id));
  }, [activeStages, selectedStageIds]);

  const hasActiveFilter = useMemo(
    () => hasActiveWorkbenchTaskFilter(filter, activeStages),
    [activeStages, filter],
  );

  const visibleTasks = useMemo(() => {
    const raw = tasksQuery.data ?? [];
    const tagFiltered = filterTasksByTagsOr(raw, filter.tags);
    if (filter.scope !== 'columns') {
      return tagFiltered;
    }
    return tagFiltered.filter(
      (task) =>
        !task.parent_id &&
        !task.deleted_at &&
        !task.archived_at &&
        !doneStageIds.has(task.column_id),
    );
  }, [doneStageIds, filter.scope, filter.tags, tasksQuery.data]);

  const sections = useMemo<WorkbenchSection[]>(() => {
    if (filter.scope === 'today') {
      const built = buildTodaySections(visibleTasks, today);
      return built.map((sec) => {
        const collapsed = collapsedSectionKeys.has(sec.key);
        return {
          key: sec.key,
          title: sec.title,
          tone: sec.tone,
          totalCount: sec.data.length,
          collapsed,
          data: collapsed ? [] : sec.data,
        };
      });
    }
    if (filter.scope === 'upcoming') {
      const built = buildUpcomingSections(visibleTasks, today, dateTimePrefs);
      return built.map((sec) => {
        const collapsed = collapsedSectionKeys.has(sec.key);
        return {
          key: sec.key,
          title: sec.title,
          totalCount: sec.data.length,
          collapsed,
          data: collapsed ? [] : sec.data,
        };
      });
    }

    const byStage = new Map<string, TaskResource[]>();
    for (const stage of selectedStages) {
      byStage.set(stage.id, []);
    }
    for (const task of visibleTasks) {
      byStage.get(task.column_id)?.push(task);
    }
    return selectedStages.map((stage) => {
      const list = byStage.get(stage.id) ?? [];
      const collapsed = collapsedSectionKeys.has(stage.id);
      return {
        key: stage.id,
        title: stage.name,
        stage,
        totalCount: list.length,
        collapsed,
        showInlineAdd: !collapsed,
        data: collapsed ? [] : list,
      };
    });
  }, [
    collapsedSectionKeys,
    dateTimePrefs,
    filter.scope,
    selectedStages,
    today,
    visibleTasks,
  ]);

  const openTaskCount = useMemo(
    () => visibleTasks.filter((t) => !isTaskEffectivelyDone(t, today)).length,
    [today, visibleTasks],
  );

  // Merge available task tags with any persisted selected tags so users can always unselect them
  const filterTagItems = useMemo<readonly TaskTagCountResource[]>(() => {
    const byPath = new Map<string, TaskTagCountResource>();
    for (const item of taskTags) {
      byPath.set(item.path, item);
    }
    const merged: TaskTagCountResource[] = [...taskTags];
    for (const selected of filter.tags) {
      if (!byPath.has(selected)) {
        merged.push({ path: selected, count: 0 });
      }
    }
    return merged;
  }, [filter.tags, taskTags]);

  const flushPendingFilterPatch = useCallback(() => {
    if (!apiClient || isOffline) {
      return;
    }
    filterSaveChainRef.current = filterSaveChainRef.current.then(async () => {
      const snapshot: WorkbenchTaskFilterPatch = { ...unsavedFilterRef.current };
      const keys = Object.keys(snapshot) as (keyof WorkbenchTaskFilterPatch)[];
      if (keys.length === 0) {
        return;
      }
      const res = await patchWorkbenchTaskFilterPreferences({
        apiClient,
        queryClient,
        patch: snapshot,
      });
      if (!mountedRef.current) {
        return;
      }
      if (res.status === 'ok') {
        const remaining: Record<string, unknown> = { ...unsavedFilterRef.current };
        for (const key of keys) {
          const cur = remaining[key];
          const sent = snapshot[key];
          const same =
            cur === sent ||
            (Array.isArray(cur) &&
              Array.isArray(sent) &&
              cur.length === sent.length &&
              cur.every((v, idx) => v === sent[idx]));
          if (same) {
            delete remaining[key];
          }
        }
        unsavedFilterRef.current = remaining as WorkbenchTaskFilterPatch;
        setPendingFilterPatch({ ...unsavedFilterRef.current });
      } else {
        unsavedFilterRef.current = {};
        setPendingFilterPatch({});
        setBanner({ kind: 'notice', message: res.message, isError: true });
      }
    });
  }, [apiClient, isOffline, queryClient]);

  // Replay any offline filter changes automatically as soon as connectivity returns.
  useEffect(() => {
    if (!isOffline && apiClient && Object.keys(unsavedFilterRef.current).length > 0) {
      flushPendingFilterPatch();
    }
  }, [apiClient, flushPendingFilterPatch, isOffline]);

  const persistFilterPatch = useCallback(
    (patch: WorkbenchTaskFilterPatch) => {
      unsavedFilterRef.current = {
        ...unsavedFilterRef.current,
        ...(patch.workbench_task_scope !== undefined
          ? { workbench_task_scope: patch.workbench_task_scope }
          : {}),
        ...(patch.workbench_task_columns !== undefined
          ? { workbench_task_columns: [...patch.workbench_task_columns] }
          : {}),
        ...(patch.workbench_task_tags !== undefined
          ? { workbench_task_tags: [...patch.workbench_task_tags] }
          : {}),
      };
      setPendingFilterPatch({ ...unsavedFilterRef.current });

      if (isOffline) {
        setBanner({
          kind: 'notice',
          message: 'Saved locally — will sync when online',
        });
        return;
      }
      if (!apiClient) {
        return;
      }

      flushPendingFilterPatch();
    },
    [apiClient, flushPendingFilterPatch, isOffline],
  );

  const handleChangeScope = useCallback(
    (nextScope: WorkbenchTaskScope) => {
      if (nextScope === filter.scope) {
        return;
      }
      setAddingStageId(null);
      setInlineAddText('');
      setInlineAddError(null);
      persistFilterPatch({ workbench_task_scope: nextScope });
    },
    [filter.scope, persistFilterPatch],
  );

  const handleToggleStageFilter = useCallback(
    (stageId: string) => {
      const next = toggleWorkbenchStageFilter(filter.columns, stageId, activeStages);
      if (next === null) {
        return;
      }
      persistFilterPatch({ workbench_task_columns: next });
    },
    [activeStages, filter.columns, persistFilterPatch],
  );

  const handleToggleTagFilter = useCallback(
    (tagPath: string) => {
      const next = toggleWorkbenchTagFilter(filter.tags, tagPath);
      if (next === null) {
        setBanner({
          kind: 'notice',
          message: `You can filter by up to ${MAX_WORKBENCH_TASK_TAGS} tags.`,
          isError: true,
        });
        return;
      }
      persistFilterPatch({ workbench_task_tags: next });
    },
    [filter.tags, persistFilterPatch],
  );

  const handleChangePickerTags = useCallback(
    (nextTags: string[]) => {
      persistFilterPatch({
        workbench_task_tags: nextTags.slice(0, MAX_WORKBENCH_TASK_TAGS),
      });
    },
    [persistFilterPatch],
  );

  const handleResetFilters = useCallback(() => {
    persistFilterPatch({
      workbench_task_scope: 'columns',
      workbench_task_columns: [],
      workbench_task_tags: [],
    });
  }, [persistFilterPatch]);

  // Mini Calendar actions
  const stepMonth = useCallback(
    (delta: number) => {
      setBrowsingMonthDate((prev) => addCivilMonths(`${prev.slice(0, 7)}-01`, delta));
    },
    [],
  );

  const handleMiniCalToday = useCallback(() => {
    setBrowsingMonthDate(today);
    setSelectedCalDate(today);
  }, [today]);

  const handlePressMiniCalDay = useCallback(
    (date: string) => {
      setSelectedCalDate(date);
      setBrowsingMonthDate(date);
      jumpCalendarToDate(date, { source: 'workbench-mini-calendar' });
      // When already on Calendar, jump directly via calendar-nav-bus without re-tapping
      // the Calendar tab (which emits tab-reselect and snaps back to Today).
      if (activeRoute !== 'calendar') {
        onNavigateToCalendar?.();
      }
      if (autoCloseOnNavigate) {
        onClose();
      }
    },
    [activeRoute, autoCloseOnNavigate, onClose, onNavigateToCalendar],
  );

  // Task actions
  const runWithTaskPending = useCallback(
    async <T,>(taskId: string, fn: () => Promise<T>): Promise<T> => {
      setPendingTaskIds((prev) => {
        const next = new Set(prev);
        next.add(taskId);
        return next;
      });
      try {
        return await fn();
      } finally {
        if (mountedRef.current) {
          setPendingTaskIds((prev) => {
            if (!prev.has(taskId)) {
              return prev;
            }
            const next = new Set(prev);
            next.delete(taskId);
            return next;
          });
        }
      }
    },
    [],
  );

  const handleOpenTask = useCallback(
    (task: TaskResource) => {
      setOpenSwipeRow(null);
      const refOrId = task.ref || task.id;
      openInAppLink(`/tasks/${encodeURIComponent(refOrId)}`, {
        label: task.title,
      });
      if (autoCloseOnNavigate) {
        onClose();
      }
    },
    [autoCloseOnNavigate, onClose],
  );

  const handleToggleComplete = useCallback(
    async (task: TaskResource) => {
      const done = isTaskEffectivelyDone(task, today);
      await runWithTaskPending(task.id, async () => {
        if (done) {
          const res = await executeTaskUncomplete({
            apiClient,
            queueEngine,
            stagingStore,
            isOffline,
            task,
            timezone,
            queryClient,
          });
          if (res.status === 'error') {
            setBanner({ kind: 'notice', message: res.message, isError: true });
          } else {
            setBanner({ kind: 'notice', message: `Reopened · ${task.title}` });
          }
          return;
        }
        const res = await executeTaskComplete({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task,
          timezone,
          nowIso: (explicitNow ? explicitNow() : new Date()).toISOString(),
          queryClient,
        });
        if (res.status === 'sent') {
          setBanner({
            kind: 'complete_undo',
            task: res.data ?? task,
            restoreSubtaskIds: res.data?.cascaded_subtask_ids ?? undefined,
            queued: false,
          });
        } else if (res.status === 'queued') {
          setBanner({
            kind: 'complete_undo',
            task,
            expectedCompletionCount: (task.completion_count ?? 0) + 1,
            queued: true,
          });
        } else if (res.status === 'error') {
          setBanner({ kind: 'notice', message: res.message, isError: true });
        }
      });
    },
    [
      apiClient,
      explicitNow,
      isOffline,
      queryClient,
      queueEngine,
      runWithTaskPending,
      stagingStore,
      timezone,
      today,
    ],
  );

  const handleDeleteTask = useCallback(
    async (task: TaskResource) => {
      setOpenSwipeRow(null);
      await runWithTaskPending(task.id, async () => {
        const res = await executeTaskDelete({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task,
          queryClient,
        });
        if (res.status === 'sent') {
          setBanner({ kind: 'delete_undo', task, queued: false });
        } else if (res.status === 'queued') {
          setBanner({
            kind: 'delete_undo',
            task,
            queued: true,
            queuedRecordId: res.record?.id,
          });
        } else if (res.status === 'error') {
          setBanner({ kind: 'notice', message: res.message, isError: true });
        }
      });
    },
    [apiClient, isOffline, queryClient, queueEngine, runWithTaskPending, stagingStore],
  );

  const handleApplySnooze = useCallback(
    async (dueDate: string, dueTime?: string) => {
      const target = snoozeTarget;
      if (!target) {
        return;
      }
      setSnoozeTarget(null);
      setOpenSwipeRow(null);
      await runWithTaskPending(target.id, async () => {
        const res = await executeTaskSnooze({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: target,
          dueDate,
          dueTime,
          timezone,
          queryClient,
        });
        if (res.status === 'sent' || res.status === 'queued') {
          setBanner({
            kind: 'notice',
            message: `${res.status === 'queued' ? 'Queued snooze' : 'Snoozed'} · ${target.title}`,
          });
        } else if (res.status === 'error') {
          setBanner({ kind: 'notice', message: res.message, isError: true });
        }
      });
    },
    [
      apiClient,
      isOffline,
      queryClient,
      queueEngine,
      runWithTaskPending,
      snoozeTarget,
      stagingStore,
      timezone,
    ],
  );

  const handleShowNow = useCallback(
    async (task: TaskResource) => {
      await runWithTaskPending(task.id, async () => {
        const res = await executeTaskShowNow({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task,
          timezone,
          queryClient,
        });
        if (res.status === 'sent' || res.status === 'queued') {
          setBanner({
            kind: 'notice',
            message: `${res.status === 'queued' ? 'Queued show now' : 'Showing now'} · ${task.title}`,
          });
        } else {
          setBanner({ kind: 'notice', message: res.message, isError: true });
        }
      });
    },
    [apiClient, isOffline, queryClient, queueEngine, runWithTaskPending, stagingStore, timezone],
  );

  const handleUndoBanner = useCallback(async () => {
    if (!banner) {
      return;
    }
    const current = banner;
    setBanner(null);
    if (current.kind === 'complete_undo') {
      const res = await executeTaskUncomplete({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        task: current.task,
        restoreSubtaskIds: current.restoreSubtaskIds,
        expectedCompletionCount: current.expectedCompletionCount,
        timezone,
        queryClient,
      });
      if (res.status === 'error') {
        setBanner({ kind: 'notice', message: res.message, isError: true });
      }
      return;
    }
    if (current.kind === 'delete_undo') {
      if (current.queued && current.queuedRecordId) {
        const res = await executeUndoOfflineTaskDelete({
          queueEngine,
          recordId: current.queuedRecordId,
          task: current.task,
          queryClient,
        });
        if (res.status === 'error') {
          setBanner({ kind: 'notice', message: res.message, isError: true });
        }
        return;
      }
      const res = await executeTaskRestore({
        apiClient,
        isOffline,
        task: current.task,
        skipIfMatch: true,
        queryClient,
      });
      if (res.status === 'error' || res.status === 'offline_blocked') {
        setBanner({ kind: 'notice', message: res.message, isError: true });
      }
    }
  }, [apiClient, banner, isOffline, queryClient, queueEngine, stagingStore, timezone]);

  // Inline `+ Add task` per Stage (powered by `@outpost/tasks-quick-add` + `executeTaskCreate`)
  const quickAddContactsQuery = useQuickAddContactsQuery(
    apiClient,
    showTasksPanel && !isOffline && addingStageId !== null,
  );
  const inlineQuickAddExtensions = useMemo(
    () =>
      buildWorkbenchQuickAddExtensions(
        quickAddContactsQuery.data ?? [],
        tasksQuery.data ?? [],
      ),
    [quickAddContactsQuery.data, tasksQuery.data],
  );
  const parsedInlineAdd = useMemo(
    () =>
      parseQuickAddInput(inlineAddText, {
        today,
        extensions: inlineQuickAddExtensions,
      }),
    [inlineAddText, inlineQuickAddExtensions, today],
  );

  const handleStartInlineAdd = useCallback((stageId: string) => {
    setAddingStageId(stageId);
    setInlineAddText('');
    setInlineAddError(null);
  }, []);

  const handleCancelInlineAdd = useCallback(() => {
    setAddingStageId(null);
    setInlineAddText('');
    setInlineAddError(null);
  }, []);

  const handleRemoveInlineChip = useCallback(
    (chip: QuickAddParsedChip) => {
      setInlineAddText((prev) => removeQuickAddChip(prev, chip));
      setInlineAddError(null);
    },
    [],
  );

  const handleSubmitInlineAdd = useCallback(
    async (stageId: string, defaultDueDate?: string) => {
      if (inlineAddSubmitting) {
        return;
      }
      const trimmed = inlineAddText.trim();
      if (!trimmed) {
        handleCancelInlineAdd();
        return;
      }
      const payload = parseWorkbenchInlineQuickAdd({
        rawText: trimmed,
        today,
        extensions: inlineQuickAddExtensions,
        defaultDueDate,
      });
      if (!payload) {
        setInlineAddError('Add a task title alongside tags or dates.');
        return;
      }
      setInlineAddSubmitting(true);
      setInlineAddError(null);
      try {
        const res = await executeTaskCreate({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          title: payload.title,
          columnId: stageId,
          tags: payload.tags.length > 0 ? payload.tags : undefined,
          links: payload.links.length > 0 ? payload.links : undefined,
          dueDate: payload.dueDate,
          dueTime: payload.dueTime,
          timezone,
          nowIso: (explicitNow ? explicitNow() : new Date()).toISOString(),
          queryClient,
        });
        if (res.status === 'sent' || res.status === 'queued') {
          setInlineAddText('');
          setAddingStageId(null);
          const createdTags = res.data?.tags ?? payload.tags;
          const hiddenByTagFilter =
            filter.tags.length > 0 &&
            !taskMatchesAnyWorkbenchTagFilter(createdTags, filter.tags);
          if (res.status === 'queued') {
            setBanner({
              kind: 'notice',
              message: hiddenByTagFilter
                ? `Queued offline · ${payload.title} · Hidden by active tag filter`
                : `Queued offline · ${payload.title}`,
            });
          } else if (hiddenByTagFilter) {
            setBanner({
              kind: 'notice',
              message: `Added · ${payload.title} · Hidden by active tag filter`,
            });
          }
        } else {
          setInlineAddError(res.message);
        }
      } finally {
        if (mountedRef.current) {
          setInlineAddSubmitting(false);
        }
      }
    },
    [
      apiClient,
      explicitNow,
      filter.tags,
      handleCancelInlineAdd,
      inlineAddSubmitting,
      inlineAddText,
      inlineQuickAddExtensions,
      isOffline,
      queryClient,
      queueEngine,
      stagingStore,
      timezone,
      today,
    ],
  );

  // Collapsible Stage sections
  const handleToggleSectionCollapsed = useCallback((sectionKey: string) => {
    setCollapsedSectionKeys((prev) => {
      const next = new Set(prev);
      if (next.has(sectionKey)) {
        next.delete(sectionKey);
      } else {
        next.add(sectionKey);
      }
      return next;
    });
  }, []);

  // Long-press drag between Stages (NO multi-select!)
  const handleRowLayout = useCallback((taskId: string, event: LayoutChangeEvent) => {
    const h = event.nativeEvent.layout.height;
    if (h > 0) {
      rowHeightsRef.current.set(taskId, h);
    }
  }, []);

  const handleHeaderLayout = useCallback((sectionKey: string, event: LayoutChangeEvent) => {
    const h = event.nativeEvent.layout.height;
    if (h > 0) {
      headerHeightsRef.current.set(sectionKey, h);
    }
  }, []);

  const handleFooterLayout = useCallback((sectionKey: string, event: LayoutChangeEvent) => {
    const h = event.nativeEvent.layout.height;
    if (h > 0) {
      footerHeightsRef.current.set(sectionKey, h);
    }
  }, []);

  const dragRowGap = metrics.itemUsesCard ? metrics.itemGap : 0;

  const handleDragLift = useCallback((task: TaskResource) => {
    setOpenSwipeRow(null);
    setLiftedTaskId(task.id);
    setDropTarget(null);
  }, []);

  const handleDragUpdate = useCallback(
    (task: TaskResource, translationY: number) => {
      const resolved = resolveWorkbenchDragTarget({
        sourceTask: task,
        sections,
        rowHeights: rowHeightsRef.current,
        headerHeights: headerHeightsRef.current,
        footerHeights: footerHeightsRef.current,
        rowGap: dragRowGap,
        translationY,
      });
      if (!resolved) {
        setDropTarget(null);
        return;
      }
      setDropTarget({
        stageId: resolved.targetStage.id,
        taskId: resolved.targetTask?.id ?? null,
        edge: resolved.edge,
      });
    },
    [dragRowGap, sections],
  );

  const handleDragCancel = useCallback(() => {
    setLiftedTaskId(null);
    setDropTarget(null);
  }, []);

  const handleDragEnd = useCallback(
    async (task: TaskResource, translationY: number) => {
      setLiftedTaskId(null);
      setDropTarget(null);
      const resolved = resolveWorkbenchDragTarget({
        sourceTask: task,
        sections,
        rowHeights: rowHeightsRef.current,
        headerHeights: headerHeightsRef.current,
        footerHeights: footerHeightsRef.current,
        rowGap: dragRowGap,
        translationY,
      });
      if (!resolved) {
        return;
      }
      const beforeId =
        resolved.edge === 'before' && resolved.targetTask
          ? resolved.targetTask.id
          : undefined;
      const afterId =
        resolved.edge === 'after' && resolved.targetTask
          ? resolved.targetTask.id
          : undefined;

      await runWithTaskPending(task.id, async () => {
        const res = await executeTaskMove({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task,
          columnId: resolved.targetStage.id,
          beforeId,
          afterId,
          timezone,
          nowIso: (explicitNow ? explicitNow() : new Date()).toISOString(),
          queryClient,
        });
        if (res.status === 'error' || res.status === 'offline_blocked') {
          setBanner({ kind: 'notice', message: res.message, isError: true });
        }
      });
    },
    [
      apiClient,
      dragRowGap,
      explicitNow,
      isOffline,
      queryClient,
      queueEngine,
      runWithTaskPending,
      sections,
      stagingStore,
      timezone,
    ],
  );

  const snoozePresets = useMemo(
    () =>
      snoozeTarget
        ? buildTaskSnoozePresets({
            today,
            now: explicitNow ? explicitNow() : new Date(),
            timezone,
            timeFormat: dateTimePrefs.timeFormat,
            dateFormat: dateTimePrefs.dateFormat,
            taskDueDate: snoozeTarget.due_date,
            taskDueTime: snoozeTarget.due_time,
          })
        : [],
    [dateTimePrefs.dateFormat, dateTimePrefs.timeFormat, explicitNow, snoozeTarget, timezone, today],
  );

  // Surface-distinct styles across all 3 tablet Surface styles (`inset`, `hybrid`, `flat`).
  // Docked, it sits in the row beside the App: margins instead of offsets, and the same sheet
  // elevation as the App's work surface instead of the floating overlay shadow.
  const drawerSurfaceStyle = useMemo<ViewStyle>(() => {
    if (docked) {
      if (surface === 'flat') {
        return {
          backgroundColor: colors.bgSidebar,
          borderRadius: 0,
          borderLeftWidth: 1,
          borderLeftColor: colors.borderStrong,
        };
      }
      return {
        backgroundColor: surface === 'inset' ? colors.bgSubtle : colors.bgCanvas,
        marginTop: metrics.workSurfaceMargin,
        marginRight: metrics.workSurfaceMargin,
        marginBottom: metrics.workSurfaceMargin,
        borderRadius: metrics.workSurfaceRadius,
        borderWidth: 1,
        borderColor: colors.borderHairline,
        ...(metrics.workSurfaceUsesShadow ? shadowTokenToStyle(shadows.shadowSheet) : null),
      };
    }
    if (surface === 'inset') {
      return {
        backgroundColor: colors.bgSubtle,
        top: metrics.workSurfaceMargin,
        right: metrics.workSurfaceMargin,
        bottom: metrics.workSurfaceMargin,
        borderRadius: metrics.workSurfaceRadius,
        borderWidth: 1,
        borderColor: colors.borderHairline,
        ...shadowTokenToStyle(shadows.shadowOverlay),
      };
    }
    if (surface === 'hybrid') {
      return {
        backgroundColor: colors.bgCanvas,
        top: metrics.workSurfaceMargin,
        right: metrics.workSurfaceMargin,
        bottom: metrics.workSurfaceMargin,
        borderRadius: metrics.workSurfaceRadius,
        borderWidth: 1,
        borderColor: colors.borderHairline,
        ...shadowTokenToStyle(shadows.shadowOverlay),
      };
    }
    return {
      backgroundColor: colors.bgSidebar,
      top: 0,
      right: 0,
      bottom: 0,
      borderRadius: 0,
      borderLeftWidth: 1,
      borderLeftColor: colors.borderStrong,
    };
  }, [colors, docked, metrics, shadows.shadowOverlay, shadows.shadowSheet, surface]);

  const calendarSurfaceStyle = useMemo<ViewStyle>(() => {
    if (surface === 'inset') {
      return {
        backgroundColor: colors.bgElevated,
        marginHorizontal: spacing.sm,
        marginTop: spacing.sm,
        borderRadius: radii.md,
        borderWidth: 1,
        borderColor: colors.borderHairline,
        paddingHorizontal: spacing.sm + 2,
        paddingVertical: spacing.sm,
      };
    }
    if (surface === 'hybrid') {
      return {
        backgroundColor: colors.bgCanvas,
        borderBottomWidth: 1,
        borderBottomColor: colors.borderHairline,
        paddingHorizontal: spacing.md,
        paddingVertical: spacing.sm + 2,
      };
    }
    return {
      backgroundColor: colors.bgSidebar,
      borderBottomWidth: 1,
      borderBottomColor: colors.borderStrong,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm + 2,
    };
  }, [colors, radii.md, spacing, surface]);

  const isFloatingSheet = surface === 'inset' || surface === 'hybrid';
  const dayPillRadius = surface === 'flat' ? radii.xs : 12;

  const renderSectionHeader = useCallback(
    ({ section }: { readonly section: WorkbenchSection }) => {
      const isStageDropHighlight = Boolean(
        liftedTaskId &&
          section.stage &&
          dropTarget?.stageId === section.stage.id &&
          dropTarget.taskId === null,
      );
      return (
        <Pressable
          testID={
            section.stage
              ? `workbench-stage-header-${section.stage.id}`
              : `workbench-section-header-${section.key}`
          }
          onLayout={(event) => handleHeaderLayout(section.key, event)}
          onPress={() => handleToggleSectionCollapsed(section.key)}
          accessibilityRole="button"
          accessibilityLabel={`${section.title}, ${section.totalCount} tasks`}
          accessibilityState={{ expanded: !section.collapsed }}
          style={[
            styles.sectionHeader,
            {
              backgroundColor: isStageDropHighlight
                ? colors.selectionBg
                : surface === 'inset'
                  ? colors.bgSubtle
                  : surface === 'flat'
                    ? colors.bgSidebar
                    : colors.bgCanvas,
              borderBottomColor: isStageDropHighlight
                ? colors.accent
                : colors.borderHairline,
              borderBottomWidth: isStageDropHighlight ? 2 : 1,
              paddingHorizontal: spacing.md,
            },
          ]}
        >
          <View style={styles.sectionHeaderLeft}>
            {section.collapsed ? (
              <ChevronRight size={13} color={colors.textMuted} />
            ) : (
              <ChevronDown size={13} color={colors.textMuted} />
            )}
            <Text
              numberOfLines={1}
              style={[
                typography.caption,
                {
                  color: isStageDropHighlight
                    ? colors.accentText
                    : section.tone === 'overdue'
                      ? colors.statusErr
                      : colors.textSecondary,
                  fontWeight: '600',
                },
              ]}
            >
              {section.title}
            </Text>
          </View>
          <View
            style={[
              styles.countBadge,
              {
                backgroundColor: colors.badgeBg,
                borderRadius: surface === 'flat' ? radii.xs : radii.pill,
              },
            ]}
          >
            <Text
              style={[
                typography.micro,
                styles.tabular,
                { color: colors.badgeText },
              ]}
            >
              {section.totalCount}
            </Text>
          </View>
        </Pressable>
      );
    },
    [
      colors,
      dropTarget,
      handleHeaderLayout,
      handleToggleSectionCollapsed,
      liftedTaskId,
      radii,
      spacing.md,
      surface,
      typography,
    ],
  );

  const renderSectionFooter = useCallback(
    ({ section }: { readonly section: WorkbenchSection }) => {
      if (!section.stage || !section.showInlineAdd) {
        return null;
      }
      const stage = section.stage;
      const isEditing = addingStageId === stage.id;
      if (!isEditing) {
        return (
          <Pressable
            testID={`workbench-stage-add-${stage.id}`}
            onLayout={(event) => handleFooterLayout(section.key, event)}
            onPress={() => handleStartInlineAdd(stage.id)}
            accessibilityRole="button"
            accessibilityLabel={`Add task to ${stage.name}`}
            style={({ pressed }) => [
              styles.addTaskTrigger,
              {
                paddingHorizontal: spacing.md,
                backgroundColor: pressed ? colors.bgHover : 'transparent',
                borderBottomColor: colors.borderHairline,
              },
            ]}
          >
            <Plus size={13} color={colors.textMuted} strokeWidth={2} />
            <Text style={[typography.caption, { color: colors.textMuted }]}>
              Add task
            </Text>
          </Pressable>
        );
      }

      return (
        <View
          testID={`workbench-inline-add-form-${stage.id}`}
          onLayout={(event) => handleFooterLayout(section.key, event)}
          style={[
            styles.inlineAddBox,
            {
              paddingHorizontal: spacing.md,
              backgroundColor: surface === 'inset' ? colors.bgElevated : colors.bgSubtle,
              borderBottomColor: colors.borderHairline,
            },
          ]}
        >
          <TextInput
            testID={`workbench-inline-add-input-${stage.id}`}
            value={inlineAddText}
            onChangeText={(text) => {
              setInlineAddText(text);
              if (inlineAddError) {
                setInlineAddError(null);
              }
            }}
            onSubmitEditing={() => void handleSubmitInlineAdd(stage.id)}
            placeholder={`Add task to ${stage.name}…`}
            placeholderTextColor={colors.textMuted}
            autoFocus
            returnKeyType="done"
            editable={!inlineAddSubmitting}
            accessibilityLabel={`New task in ${stage.name}`}
            style={[
              typography.secondary,
              styles.inlineAddInput,
              {
                color: colors.textPrimary,
                backgroundColor: colors.bgCanvas,
                borderColor: inlineAddError ? colors.statusErr : colors.borderStrong,
                borderRadius: surface === 'flat' ? radii.none : radii.sm,
              },
            ]}
          />

          {parsedInlineAdd.chips.length > 0 ? (
            <View
              testID={`workbench-inline-add-chips-${stage.id}`}
              style={styles.inlineChipsRow}
            >
              {parsedInlineAdd.chips.map((chip) => (
                <Pressable
                  key={`${chip.kind}-${chip.start}-${chip.raw}`}
                  testID={`workbench-inline-chip-${chip.kind}-${chip.label}`}
                  onPress={() => handleRemoveInlineChip(chip)}
                  accessibilityRole="button"
                  accessibilityLabel={`Remove ${chip.label}`}
                  style={[
                    styles.inlineChip,
                    {
                      backgroundColor: colors.selectionBg,
                      borderColor: colors.selectionBorder,
                      borderRadius: surface === 'flat' ? radii.xs : radii.pill,
                    },
                  ]}
                >
                  <Text style={[typography.micro, { color: colors.accentText }]}>
                    {chip.label}
                  </Text>
                  <X size={10} color={colors.accentText} strokeWidth={2.2} />
                </Pressable>
              ))}
            </View>
          ) : null}

          {inlineAddError ? (
            <Text
              testID={`workbench-inline-add-error-${stage.id}`}
              accessibilityRole="alert"
              style={[typography.micro, { color: colors.statusErr }]}
            >
              {inlineAddError}
            </Text>
          ) : null}

          <View style={styles.inlineAddActions}>
            <Pressable
              testID={`workbench-inline-add-cancel-${stage.id}`}
              onPress={handleCancelInlineAdd}
              accessibilityRole="button"
              accessibilityLabel="Cancel adding task"
              style={styles.inlineActionBtn}
            >
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                Cancel
              </Text>
            </Pressable>
            <Pressable
              testID={`workbench-inline-add-submit-${stage.id}`}
              disabled={inlineAddSubmitting}
              onPress={() => void handleSubmitInlineAdd(stage.id)}
              accessibilityRole="button"
              accessibilityLabel="Add task"
              style={[
                styles.inlineSubmitBtn,
                {
                  backgroundColor: colors.accent,
                  borderRadius: surface === 'flat' ? radii.xs : radii.sm,
                  opacity: inlineAddSubmitting ? 0.6 : 1,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
                Add
              </Text>
            </Pressable>
          </View>
        </View>
      );
    },
    [
      addingStageId,
      colors,
      handleCancelInlineAdd,
      handleFooterLayout,
      handleRemoveInlineChip,
      handleStartInlineAdd,
      handleSubmitInlineAdd,
      inlineAddError,
      inlineAddSubmitting,
      inlineAddText,
      parsedInlineAdd.chips,
      radii,
      spacing.md,
      surface,
      typography,
    ],
  );

  const handleToggleCompleteAction = useCallback(
    (task: TaskResource) => {
      void handleToggleComplete(task);
    },
    [handleToggleComplete],
  );

  const handleSnoozeAction = useCallback((task: TaskResource) => {
    setSnoozeTarget(task);
  }, []);

  const handleDeleteAction = useCallback(
    (task: TaskResource) => {
      void handleDeleteTask(task);
    },
    [handleDeleteTask],
  );

  const handleShowNowAction = useCallback(
    (task: TaskResource) => {
      void handleShowNow(task);
    },
    [handleShowNow],
  );

  const handleDragEndAction = useCallback(
    (task: TaskResource, translationY: number) => {
      void handleDragEnd(task, translationY);
    },
    [handleDragEnd],
  );

  const renderTaskItem = useCallback(
    ({ item, index, section }: SectionListRenderItemInfo<TaskResource, WorkbenchSection>) => (
      <WorkbenchTaskRow
        task={item}
        today={today}
        dateTimePrefs={dateTimePrefs}
        surface={surface}
        isLast={index === section.data.length - 1}
        disabled={pendingTaskIds.has(item.id)}
        dragEnabled={filter.scope === 'columns' && activeStages.length > 0}
        lifted={liftedTaskId === item.id}
        dropIndicator={dropTarget?.taskId === item.id ? dropTarget.edge : null}
        openSwipeSide={openSwipeRow?.taskId === item.id ? openSwipeRow.side : null}
        showNowAction={filter.scope === 'upcoming'}
        onOpenSwipeSideChange={(side) => {
          setOpenSwipeRow(side ? { taskId: item.id, side } : null);
        }}
        onOpenTask={handleOpenTask}
        onToggleComplete={handleToggleCompleteAction}
        onSnooze={handleSnoozeAction}
        onDelete={handleDeleteAction}
        onShowNow={handleShowNowAction}
        onDragLift={handleDragLift}
        onDragUpdate={handleDragUpdate}
        onDragEnd={handleDragEndAction}
        onDragCancel={handleDragCancel}
        onRowLayout={handleRowLayout}
      />
    ),
    [
      activeStages.length,
      dateTimePrefs,
      dropTarget,
      filter.scope,
      handleDeleteAction,
      handleDragCancel,
      handleDragEndAction,
      handleDragLift,
      handleDragUpdate,
      handleOpenTask,
      handleRowLayout,
      handleShowNowAction,
      handleSnoozeAction,
      handleToggleCompleteAction,
      liftedTaskId,
      openSwipeRow,
      pendingTaskIds,
      surface,
      today,
    ],
  );

  return (
    <View
      testID="workbench-drawer"
      accessibilityLabel={docked ? 'Workbench, docked' : 'Workbench'}
      style={[docked ? styles.drawerDocked : styles.drawer, drawerSurfaceStyle]}
    >
      <View
        style={[
          styles.drawerInner,
          isFloatingSheet && {
            borderRadius: metrics.workSurfaceRadius,
            overflow: 'hidden',
          },
        ]}
      >
        {/* Header: title, Pin-to-Dock (wide tablets), Close */}
        <View
          style={[
            styles.header,
            {
              backgroundColor:
                surface === 'inset'
                  ? colors.bgElevated
                  : surface === 'flat'
                    ? colors.bgSidebar
                    : colors.bgCanvas,
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: spacing.md,
            },
          ]}
        >
          <Text style={[typography.heading, styles.headerTitle, { color: colors.textPrimary }]}>
            Workbench
          </Text>
          {onTogglePin ? (
            <Pressable
              testID="workbench-pin-button"
              onPress={() => {
                void Haptics.selectionAsync().catch(() => undefined);
                onTogglePin();
              }}
              accessibilityRole="button"
              accessibilityLabel={pinned ? 'Unpin Workbench (float over page)' : 'Pin Workbench (dock beside page)'}
              accessibilityState={{ selected: pinned }}
              style={({ pressed }) => [
                styles.iconButton,
                { borderRadius: radii.sm },
                pinned && { backgroundColor: colors.selectionBg },
                pressed && { backgroundColor: colors.bgHover },
              ]}
            >
              {pinned ? (
                <PinOff size={16} color={colors.accentText} strokeWidth={1.9} />
              ) : (
                <Pin size={16} color={colors.textSecondary} strokeWidth={1.9} />
              )}
            </Pressable>
          ) : null}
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

        {/* Mini Calendar (ISO week numbers, today highlight, Today jump, prev/next, tap day -> Calendar, NO event dots) */}
        <View
          testID="workbench-micro-calendar"
          style={[styles.calendarWrap, calendarSurfaceStyle]}
        >
          <View style={styles.calendarHeader}>
            <Text
              testID="workbench-cal-month-label"
              style={[typography.bodySemibold, { color: colors.textPrimary }]}
            >
              {monthGrid.monthLabel}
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
                onPress={handleMiniCalToday}
                hitSlop={6}
                accessibilityRole="button"
                accessibilityLabel="Today"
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

          {/* Weekday header row */}
          <View style={styles.calRow}>
            <View
              style={[
                styles.weekCol,
                { borderRightColor: colors.borderHairline },
              ]}
            >
              <Text style={[typography.micro, { color: colors.textMuted }]}>W</Text>
            </View>
            {monthGrid.weekdayHeaders.map((letter, idx) => (
              <View key={`${letter}-${idx}`} style={styles.dayCell}>
                <Text style={[typography.micro, { color: colors.textMuted }]}>
                  {letter}
                </Text>
              </View>
            ))}
          </View>

          {/* Week rows */}
          {monthGrid.weeks.map((week) => (
            <View key={`${monthGrid.monthPrefix}-w${week.weekNumber}-${week.days[0]?.date}`} style={styles.calRow}>
              <View
                testID={`workbench-cal-week-${week.weekNumber}`}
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
                const isSelected = selectedCalDate === cell.date;
                return (
                  <Pressable
                    key={cell.date}
                    testID={`workbench-cal-day-${cell.date}`}
                    onPress={() => handlePressMiniCalDay(cell.date)}
                    accessibilityRole="button"
                    accessibilityLabel={
                      cell.isToday ? `${cell.date}, Today` : cell.date
                    }
                    accessibilityState={{ selected: isSelected }}
                    style={styles.dayCell}
                  >
                    <View
                      style={[
                        styles.dayPill,
                        { borderRadius: dayPillRadius },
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

        {/* Tasks | Scratchpad tabs (inside the Tasks App the Scratchpad shows directly) */}
        {showTabs ? (
          <View
            testID="workbench-tabs"
            accessibilityRole="tablist"
            style={[
              styles.tabsRow,
              { borderBottomColor: colors.borderHairline, paddingHorizontal: spacing.md },
            ]}
          >
            {WORKBENCH_TABS.map((option) => {
              const selected = activeTab === option.id;
              return (
                <Pressable
                  key={option.id}
                  testID={`workbench-tab-${option.id}`}
                  onPress={() => handleSelectTab(option.id)}
                  accessibilityRole="tab"
                  accessibilityLabel={option.label}
                  accessibilityState={{ selected }}
                  style={[
                    styles.tabButton,
                    { borderBottomColor: selected ? colors.accent : 'transparent' },
                  ]}
                >
                  <Text
                    style={[
                      selected ? typography.bodySemibold : typography.bodyMedium,
                      { color: selected ? colors.textPrimary : colors.textSecondary },
                    ]}
                  >
                    {option.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {/* Live grouped Tasks panel (kept mounted while the Scratchpad tab shows) */}
        {showTasksPanel ? (
          <View
            testID="workbench-tasks-pane"
            style={[styles.tasksPane, activeTab !== 'tasks' && styles.hiddenPane]}
          >
            {/* Tasks panel header + Filter trigger */}
            <View
              style={[
                styles.tasksHeaderBar,
                {
                  borderBottomColor: colors.borderHairline,
                  paddingHorizontal: spacing.md,
                },
              ]}
            >
              <View style={styles.tasksHeaderLeft}>
                <Text style={[typography.bodySemibold, { color: colors.textPrimary }]}>
                  Tasks
                </Text>
                <Text
                  testID="workbench-tasks-open-count"
                  style={[
                    typography.micro,
                    styles.tabular,
                    { color: colors.textMuted },
                  ]}
                >
                  {`${openTaskCount} open`}
                </Text>
              </View>

              <Pressable
                testID="workbench-tasks-filter-trigger"
                onPress={() => setFilterPanelOpen((prev) => !prev)}
                accessibilityRole="button"
                accessibilityLabel={
                  hasActiveFilter ? 'Filter tasks (filters active)' : 'Filter tasks'
                }
                accessibilityState={{ expanded: filterPanelOpen }}
                style={({ pressed }) => [
                  styles.filterTriggerBtn,
                  {
                    borderRadius: surface === 'flat' ? radii.xs : radii.sm,
                    backgroundColor: filterPanelOpen
                      ? colors.selectionBg
                      : pressed
                        ? colors.bgHover
                        : 'transparent',
                  },
                ]}
              >
                <SlidersHorizontal
                  size={14}
                  color={hasActiveFilter ? colors.accentText : colors.textSecondary}
                  strokeWidth={1.9}
                />
                {hasActiveFilter ? (
                  <View
                    testID="workbench-tasks-filter-dot"
                    style={[styles.filterDot, { backgroundColor: colors.accent }]}
                  />
                ) : null}
              </Pressable>
            </View>

            {/* Synced Scope / Stages / #Tag Filter Panel */}
            {filterPanelOpen ? (
              <View
                testID="workbench-tasks-filter-panel"
                style={[
                  styles.filterPanel,
                  {
                    backgroundColor:
                      surface === 'inset' ? colors.bgElevated : colors.bgSubtle,
                    borderBottomColor: colors.borderHairline,
                    paddingHorizontal: spacing.md,
                    paddingVertical: spacing.sm,
                  },
                ]}
              >
                <View style={styles.filterPanelHead}>
                  <Text style={[typography.caption, { color: colors.textSecondary, fontWeight: '600' }]}>
                    View & filter
                  </Text>
                  <Pressable
                    testID="workbench-tasks-filter-reset"
                    disabled={!hasActiveFilter}
                    onPress={handleResetFilters}
                    accessibilityRole="button"
                    accessibilityLabel="Reset filters"
                    accessibilityState={{ disabled: !hasActiveFilter }}
                  >
                    <Text
                      style={[
                        typography.micro,
                        {
                          color: hasActiveFilter ? colors.accentText : colors.textMuted,
                          fontWeight: '600',
                        },
                      ]}
                    >
                      Reset
                    </Text>
                  </Pressable>
                </View>

                {/* Scope selector: All (columns) / Today / Upcoming */}
                <View
                  accessibilityRole="radiogroup"
                  accessibilityLabel="Task scope"
                  style={styles.scopeRow}
                >
                  {SCOPE_OPTIONS.map((opt) => {
                    const active = filter.scope === opt.value;
                    return (
                      <Pressable
                        key={opt.value}
                        testID={`workbench-filter-scope-${opt.value}`}
                        onPress={() => handleChangeScope(opt.value)}
                        accessibilityRole="radio"
                        accessibilityLabel={opt.label}
                        accessibilityState={{ checked: active }}
                        style={[
                          styles.scopePill,
                          {
                            borderRadius: surface === 'flat' ? radii.xs : radii.sm,
                            borderColor: active
                              ? colors.selectionBorder
                              : colors.borderHairline,
                            backgroundColor: active
                              ? colors.selectionBg
                              : colors.bgCanvas,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            typography.micro,
                            {
                              color: active ? colors.accentText : colors.textSecondary,
                              fontWeight: active ? '600' : '500',
                            },
                          ]}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                {/* Multi-select Stage filter (only when Scope === 'columns') */}
                {filter.scope === 'columns' && activeStages.length > 0 ? (
                  <View testID="workbench-filter-stages" style={styles.filterGroup}>
                    <Text style={[typography.micro, { color: colors.textMuted }]}>
                      Stages
                    </Text>
                    <View style={styles.filterChipsWrap}>
                      {activeStages.map((stage) => {
                        const checked = selectedStageIds.includes(stage.id);
                        const isLastSelected = checked && selectedStageIds.length <= 1;
                        return (
                          <Pressable
                            key={stage.id}
                            testID={`workbench-filter-stage-${stage.id}`}
                            disabled={isLastSelected}
                            onPress={() => handleToggleStageFilter(stage.id)}
                            accessibilityRole="checkbox"
                            accessibilityLabel={stage.name}
                            accessibilityState={{ checked, disabled: isLastSelected }}
                            style={[
                              styles.filterChip,
                              {
                                borderRadius: surface === 'flat' ? radii.xs : radii.pill,
                                borderColor: checked
                                  ? colors.selectionBorder
                                  : colors.borderHairline,
                                backgroundColor: checked
                                  ? colors.selectionBg
                                  : colors.bgCanvas,
                                opacity: isLastSelected ? 0.65 : 1,
                              },
                            ]}
                          >
                            <Text
                              style={[
                                typography.micro,
                                {
                                  color: checked
                                    ? colors.accentText
                                    : colors.textSecondary,
                                },
                              ]}
                            >
                              {stage.name}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                ) : null}

                {/* Multi-select #tag filter + shared TagPicker trigger */}
                <View testID="workbench-filter-tags" style={styles.filterGroup}>
                  <View style={styles.filterTagsHeader}>
                    <Text style={[typography.micro, { color: colors.textMuted }]}>
                      {filter.tags.length > 1 ? 'Tags · matches any' : 'Tags'}
                    </Text>
                    <Pressable
                      testID="workbench-filter-tags-picker-trigger"
                      onPress={() => setTagPickerOpen(true)}
                      accessibilityRole="button"
                      accessibilityLabel="Pick tags"
                      style={styles.tagPickerBtn}
                    >
                      <Hash size={11} color={colors.accentText} strokeWidth={2} />
                      <Text style={[typography.micro, { color: colors.accentText }]}>
                        Pick tags
                      </Text>
                    </Pressable>
                  </View>
                  {filterTagItems.length === 0 ? (
                    <Text style={[typography.micro, { color: colors.textMuted }]}>
                      No tags yet
                    </Text>
                  ) : (
                    <View style={styles.filterChipsWrap}>
                      {filterTagItems.map((tag) => {
                        const selected = filter.tags.includes(tag.path);
                        return (
                          <Pressable
                            key={tag.path}
                            testID={`workbench-filter-tag-${tag.path}`}
                            onPress={() => handleToggleTagFilter(tag.path)}
                            accessibilityRole="button"
                            accessibilityLabel={`Filter by #${tag.path}`}
                            accessibilityState={{ selected }}
                            style={[
                              styles.filterChip,
                              {
                                borderRadius: surface === 'flat' ? radii.xs : radii.pill,
                                borderColor: selected
                                  ? colors.selectionBorder
                                  : colors.borderHairline,
                                backgroundColor: selected
                                  ? colors.selectionBg
                                  : colors.bgCanvas,
                              },
                            ]}
                          >
                            <Text
                              style={[
                                typography.micro,
                                {
                                  color: selected
                                    ? colors.accentText
                                    : colors.textSecondary,
                                },
                              ]}
                            >
                              {`#${tag.path}`}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  )}
                </View>
              </View>
            ) : null}

            {/* Virtualized grouped Tasks SectionList (zero eager ScrollView row maps!) */}
            {tasksQuery.isLoading && !tasksQuery.data ? (
              <View testID="workbench-tasks-loading" style={styles.stateCenter}>
                <ActivityIndicator size="small" color={colors.accent} />
              </View>
            ) : (
              <SectionList<TaskResource, WorkbenchSection>
                testID="workbench-tasks-section-list"
                sections={sections}
                scrollEnabled={liftedTaskId === null}
                extraData={{
                  addingStageId,
                  inlineAddText,
                  inlineAddError,
                  inlineAddSubmitting,
                  liftedTaskId,
                  dropTarget,
                  openSwipeRow,
                  surface,
                }}
                keyExtractor={(item) => item.id}
                renderItem={renderTaskItem}
                renderSectionHeader={renderSectionHeader}
                renderSectionFooter={renderSectionFooter}
                stickySectionHeadersEnabled={false}
                keyboardShouldPersistTaps="handled"
                removeClippedSubviews={false}
                onScrollBeginDrag={() => setOpenSwipeRow(null)}
                contentContainerStyle={[
                  styles.sectionListContent,
                  { paddingBottom: spacing.xl },
                ]}
                ListEmptyComponent={
                  <View testID="workbench-tasks-empty" style={styles.stateCenter}>
                    <Text style={[typography.caption, { color: colors.textMuted }]}>
                      {filter.scope === 'today'
                        ? 'Nothing due today.'
                        : filter.scope === 'upcoming'
                          ? 'No upcoming tasks.'
                          : 'No tasks match your filters.'}
                    </Text>
                  </View>
                }
              />
            )}

            {/* Undo / status banner */}
            {banner ? (
              <View
                testID="workbench-undo-banner"
                style={[
                  styles.undoBanner,
                  {
                    backgroundColor: colors.bgElevated,
                    borderColor:
                      banner.kind === 'notice' && banner.isError
                        ? colors.statusErr
                        : colors.borderStrong,
                    borderRadius: surface === 'flat' ? radii.xs : radii.md,
                    margin: spacing.sm,
                  },
                  shadowTokenToStyle(shadows.shadowOverlay),
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[
                    typography.caption,
                    styles.undoBannerText,
                    {
                      color:
                        banner.kind === 'notice' && banner.isError
                          ? colors.statusErr
                          : colors.textPrimary,
                    },
                  ]}
                >
                  {banner.kind === 'complete_undo'
                    ? `${banner.queued ? 'Queued complete' : 'Completed'} · ${banner.task.title}`
                    : banner.kind === 'delete_undo'
                      ? `${banner.queued ? 'Queued delete' : 'Moved to Trash'} · ${banner.task.title}`
                      : banner.message}
                </Text>
                {banner.kind === 'complete_undo' || banner.kind === 'delete_undo' ? (
                  <Pressable
                    testID="workbench-undo-button"
                    onPress={() => void handleUndoBanner()}
                    accessibilityRole="button"
                    accessibilityLabel="Undo"
                    style={({ pressed }) => [
                      styles.undoBtn,
                      {
                        borderRadius: radii.xs,
                        backgroundColor: pressed ? colors.bgHover : colors.selectionBg,
                      },
                    ]}
                  >
                    <Undo2 size={12} color={colors.accentText} strokeWidth={2} />
                    <Text style={[typography.micro, { color: colors.accentText, fontWeight: '600' }]}>
                      Undo
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  testID="workbench-undo-dismiss"
                  onPress={() => setBanner(null)}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel="Dismiss"
                >
                  <X size={14} color={colors.textMuted} strokeWidth={1.8} />
                </Pressable>
              </View>
            ) : null}
          </View>
        ) : null}

        {/* Scratchpad: a second warm editor bound to the same live Scratchpad as Notes */}
        <View
          testID="workbench-scratchpad-pane"
          style={[
            styles.tasksPane,
            { borderTopColor: colors.borderHairline },
            !showTabs && styles.scratchpadPaneDivider,
            activeTab !== 'scratchpad' && styles.hiddenPane,
          ]}
        >
          <Suspense
            fallback={
              <ActivityIndicator
                testID="workbench-scratchpad-loading"
                style={{ padding: spacing.lg }}
                color={colors.textMuted}
              />
            }
          >
            <LazyScratchpadView
              testID="workbench-scratchpad-view"
              surface="workbench"
              visible={activeTab === 'scratchpad'}
              showTitle={false}
              autoFocus={scratchpadAutoFocus}
              focusRequest={scratchpadFocusTick}
              apiClient={apiClient}
              queueEngine={queueEngine}
              notesStagingStore={notesStagingStore}
              isOffline={isOffline}
              onOpenNote={handleOpenScratchpadNote}
              notify={(message, isError, action) =>
                setScratchpadNotice({ message, isError: Boolean(isError), action })
              }
            />
          </Suspense>
          {scratchpadNotice ? (
            <View
              testID="workbench-scratchpad-notice"
              accessibilityLiveRegion="polite"
              style={[
                styles.scratchpadNotice,
                {
                  backgroundColor: colors.bgElevated,
                  borderTopColor: colors.borderHairline,
                  paddingHorizontal: spacing.md,
                },
              ]}
            >
              <Text
                numberOfLines={2}
                style={[
                  typography.caption,
                  styles.scratchpadNoticeText,
                  { color: scratchpadNotice.isError ? colors.statusErr : colors.textPrimary },
                ]}
              >
                {scratchpadNotice.message}
              </Text>
              {scratchpadNotice.action ? (
                <Pressable
                  testID="workbench-scratchpad-notice-action"
                  onPress={() => {
                    const action = scratchpadNotice.action;
                    setScratchpadNotice(null);
                    action?.onPress();
                  }}
                  accessibilityRole="button"
                  hitSlop={8}
                >
                  <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                    {scratchpadNotice.action.label}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>
      </View>

      {/* Shared #tag picker popover for Workbench tag filters */}
      <TagPicker
        testID="workbench-tag-picker"
        visible={tagPickerOpen}
        title="Filter by #tag"
        selectedTags={filter.tags}
        maxTags={MAX_WORKBENCH_TASK_TAGS}
        apiClient={apiClient}
        isOffline={isOffline}
        suggestions={
          isOffline || !apiClient
            ? filterTagItems.map((t) => ({
                path: t.path,
                count: t.count,
                task_count: t.count,
                note_count: 0,
                drive_count: 0,
              }))
            : undefined
        }
        onChange={handleChangePickerTags}
        onClose={() => setTagPickerOpen(false)}
      />

      {/* Snooze preset modal */}
      <Modal
        visible={snoozeTarget !== null}
        transparent
        animationType="fade"
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
        onRequestClose={() => setSnoozeTarget(null)}
      >
        <Pressable
          testID="workbench-snooze-backdrop"
          onPress={() => setSnoozeTarget(null)}
          style={[
            styles.modalBackdrop,
            { backgroundColor: overlayScrim[colorMode] },
          ]}
        >
          <Pressable
            testID="workbench-snooze-sheet"
            onPress={(e) => e.stopPropagation()}
            style={[
              styles.snoozeSheet,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderStrong,
                borderRadius: surface === 'flat' ? radii.xs : radii.sheet,
              },
              shadowTokenToStyle(shadows.shadowOverlay),
            ]}
          >
            <View
              style={[
                styles.snoozeHeader,
                { borderBottomColor: colors.borderHairline },
              ]}
            >
              <Clock size={15} color={colors.statusWarn} strokeWidth={2} />
              <Text
                numberOfLines={1}
                style={[
                  typography.bodySemibold,
                  styles.snoozeHeaderTitle,
                  { color: colors.textPrimary },
                ]}
              >
                {snoozeTarget ? `Snooze · ${snoozeTarget.title}` : 'Snooze'}
              </Text>
              <Pressable
                testID="workbench-snooze-close"
                onPress={() => setSnoozeTarget(null)}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Close Snooze"
              >
                <X size={16} color={colors.textMuted} strokeWidth={2} />
              </Pressable>
            </View>

            {snoozePresets.map((preset) => (
              <Pressable
                key={preset.id}
                testID={`workbench-snooze-preset-${preset.id}`}
                disabled={preset.disabled || !preset.dueDate}
                onPress={() => {
                  if (preset.dueDate) {
                    void handleApplySnooze(preset.dueDate, preset.dueTime);
                  }
                }}
                accessibilityRole="button"
                accessibilityLabel={`${preset.label}, ${preset.hint}`}
                accessibilityState={{ disabled: Boolean(preset.disabled) }}
                style={({ pressed }) => [
                  styles.snoozeRow,
                  {
                    backgroundColor: pressed ? colors.bgHover : 'transparent',
                    opacity: preset.disabled ? 0.45 : 1,
                  },
                ]}
              >
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  {preset.label}
                </Text>
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  {preset.hint}
                </Text>
              </Pressable>
            ))}
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

/**
 * Live tablet-only Workbench side drawer (`>= 768pt` with `shortSide >= 600pt`,
 * never on phones; floats over the App, or docks beside it when pinned at `>= 1024pt`):
 * - Mini Calendar at top (ISO week numbers, today highlight, Today jump button,
 *   prev/next month nav, tap any day -> jumps Calendar via `calendar-nav-bus`, no event dots)
 * - Live grouped Tasks panel below (synced `workbench_task_*` filters via
 *   `/api/v1/me/preferences`, collapsible non-Done Stage sections, virtualized `SectionList`,
 *   inline `+ Add task` per Stage, shared `SwipeableRow`, long-press drag between Stages
 *   with no multi-select, single tap opening the Task sheet over the current App)
 * - `Tasks` | `Scratchpad` tabs below the Mini Calendar; inside the Tasks App the
 *   Scratchpad shows directly. The Scratchpad is a second warm editor bound to the
 *   same live `ScratchpadSession` as Notes, so it can open over an open Note.
 * - Full 3 tablet Surface style (`inset`, `hybrid`, `flat`) parity in Light & Dark modes.
 */
export function WorkbenchDrawer(props: WorkbenchDrawerProps) {
  const existingQueryClient = useContext(QueryClientContext);
  const [fallbackQueryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      }),
  );

  if (existingQueryClient) {
    return <WorkbenchDrawerInner {...props} />;
  }
  return (
    <QueryClientProvider client={fallbackQueryClient}>
      <WorkbenchDrawerInner {...props} />
    </QueryClientProvider>
  );
}

const styles = StyleSheet.create({
  drawer: {
    position: 'absolute',
    width: WORKBENCH_DRAWER_WIDTH,
    minHeight: 0,
    zIndex: 25,
  },
  drawerDocked: {
    position: 'relative',
    width: WORKBENCH_DRAWER_WIDTH,
    flexShrink: 0,
    alignSelf: 'stretch',
    minHeight: 0,
  },
  headerTitle: {
    flex: 1,
  },
  tabsRow: {
    flexDirection: 'row',
    gap: 16,
    borderBottomWidth: 1,
  },
  tabButton: {
    minHeight: 40,
    justifyContent: 'center',
    borderBottomWidth: 2,
  },
  hiddenPane: {
    display: 'none',
  },
  scratchpadPaneDivider: {
    borderTopWidth: 1,
  },
  scratchpadNotice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 40,
    borderTopWidth: 1,
  },
  scratchpadNoticeText: {
    flex: 1,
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
  iconButton: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  calendarWrap: {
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
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  tasksPane: {
    flex: 1,
    minHeight: 0,
  },
  tasksHeaderBar: {
    height: 38,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: 1,
  },
  tasksHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  filterTriggerBtn: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  filterDot: {
    position: 'absolute',
    top: 5,
    right: 5,
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  filterPanel: {
    borderBottomWidth: 1,
    gap: 8,
  },
  filterPanelHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  scopeRow: {
    flexDirection: 'row',
    gap: 6,
  },
  scopePill: {
    flex: 1,
    minHeight: 28,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  filterGroup: {
    gap: 5,
  },
  filterTagsHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  tagPickerBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  filterChipsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 5,
  },
  filterChip: {
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  sectionListContent: {
    flexGrow: 1,
  },
  sectionHeader: {
    height: 36,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: 1,
  },
  sectionHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  countBadge: {
    minWidth: 20,
    paddingHorizontal: 6,
    paddingVertical: 1,
    alignItems: 'center',
  },
  rowWrapper: {
    position: 'relative',
  },
  rowWrapperLifted: {
    zIndex: 50,
  },
  rowLifted: {
    opacity: 0.94,
  },
  dropLine: {
    position: 'absolute',
    left: 10,
    right: 10,
    height: 2,
    borderRadius: 1,
    zIndex: 10,
  },
  dropLineTop: {
    top: 0,
  },
  dropLineBottom: {
    bottom: 0,
  },
  taskRowSurface: {
    minHeight: 44,
  },
  taskRowLayout: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  circleCheckHitTarget: {
    marginTop: 1,
    flexShrink: 0,
  },
  circleCheck: {
    width: 18,
    height: 18,
    borderWidth: 1.6,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  taskContent: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  taskTitleRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 6,
  },
  taskTitle: {
    flex: 1,
    minWidth: 0,
  },
  waitingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  metaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 5,
  },
  pill: {
    borderWidth: 1,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  inlineMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  showNowBtn: {
    borderWidth: 1,
    paddingHorizontal: 7,
    paddingVertical: 3,
    alignSelf: 'center',
    flexShrink: 0,
  },
  addTaskTrigger: {
    height: 34,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderBottomWidth: 1,
  },
  inlineAddBox: {
    paddingVertical: 8,
    gap: 6,
    borderBottomWidth: 1,
  },
  inlineAddInput: {
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 6,
    minHeight: 34,
  },
  inlineChipsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 4,
  },
  inlineChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  inlineAddActions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 8,
  },
  inlineActionBtn: {
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  inlineSubmitBtn: {
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  stateCenter: {
    paddingVertical: 24,
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  undoBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  undoBannerText: {
    flex: 1,
    minWidth: 0,
  },
  undoBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  modalBackdrop: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  snoozeSheet: {
    width: '100%',
    maxWidth: 320,
    borderWidth: 1,
    overflow: 'hidden',
  },
  snoozeHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  snoozeHeaderTitle: {
    flex: 1,
    minWidth: 0,
  },
  snoozeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    minHeight: 44,
  },
});
