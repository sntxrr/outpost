import type { OutpostApiClient } from '@outpost/api-client';
import { useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Bell,
  Calendar,
  Check,
  ChevronRight,
  Clock,
  Hash,
  Plus,
  Repeat,
  Tag,
  Trash2,
  X,
} from 'lucide-react-native';
import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ActivityIndicator,
  BackHandler,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  type SharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  CalendarDatePickerModal,
  CalendarTimePickerModal,
  RecurrenceEditor,
  getDeviceTimeZone,
  type CalendarDateTimePreferences,
  type RecurrenceRule,
  type RecurrenceWeekday,
} from '@/calendar-primitives';
import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { BottomChromeInsetProvider, useResponsiveLayout } from '@/layout';
import { openInAppLink, useOptionalShell } from '@/navigation';
import {
  MarkdownEditorSheet,
  NativeMarkdownView,
  createMobileMarkdownEditorHost,
  type MarkdownAutocompleteSuggestions,
  type MarkdownEditorSheetHandle,
  type TagSuggestion,
  type TaskWikilinkCandidate,
} from '@/markdown-editor';
import type {
  PendingChangesEngine,
  TaskFollowInputPayload,
  TaskLinkInputPayload,
  TaskRecurrenceInputPayload,
  TaskScalarPatchFieldsPayload,
  TaskWaitingOnInputPayload,
} from '@/queue';
import type {
  CacheStore,
  DurableWave2StagingStore,
  TaskDescriptionConflictSnapshot,
} from '@/storage';
import {
  HairlineDivider,
  SwipeDismissSheet,
  TaskCheckMotion,
  showOfflineDeleteToast,
  showToast,
  showTrashToast,
  useSwipeDismissScrollable,
  useSwipeDismissSheet,
  shadowTokenToStyle,
} from '@/surfaces';
import {
  TagPicker,
  TagPillList,
  normalizeTagList,
  tagsQueryKeys,
  type SharedTag,
} from '@/tags';
import {
  chromeMetrics as designChromeMetrics,
  useTheme,
} from '@/theme';

import { TaskDescriptionConflictModal } from './TaskDescriptionConflictModal';
import {
  FollowDetachConfirmModal,
  TaskFollowSection,
} from './TaskFollowSection';
import { TaskLinkPicker } from './TaskLinkPicker';
import { TASK_LONG_PRESS_LIFT_MS } from './TaskListRow';
import {
  TaskWaitingOnPicker,
  type TaskWaitingContactCandidate,
} from './TaskWaitingOnPicker';
import {
  buildQuickAddRawInputFromDraft,
  type TasksQuickAddExpandDraft,
} from './TasksQuickAddSheet';
import {
  TASKS_QUERY_KEYS,
  executeTaskArchive,
  executeTaskComplete,
  executeTaskCreate,
  executeTaskDelete,
  executeTaskDescriptionUpdate,
  executeTaskDismissDeletedBlocker,
  executeTaskKeepAfterEventDeleted,
  executeTaskListOps,
  executeTaskMove,
  executeTaskResolveLink,
  executeTaskRestore,
  executeTaskScalarPatch,
  executeTaskShowNow,
  executeTaskSnooze,
  executeTaskStopRepeating,
  executeTaskUnarchive,
  executeTaskUncomplete,
  fetchTaskDetail,
  restoreTasksIntoListCaches,
  useTaskDetailQuery,
} from './tasks-queries';
import {
  TIMED_REMINDER_PRESETS,
  buildTaskSnoozePresets,
  formatCustomReminderLabel,
  formatIsoTimestampDay,
  formatRecurrenceHistory,
  formatTaskClockTime,
  formatTaskDueLabel,
  formatTaskShortDate,
  getSubtaskProgress,
  isTaskEffectivelyDone,
  optimisticallyMoveTaskInList,
  reminderToSelectValue,
  selectValueToReminderInput,
  todayDateKeyInTimeZone,
  type DateReminderPreset,
  type ReminderSelectValue,
  type TaskColumnResource,
  type TaskFollowResource,
  type TaskLinkResource,
  type TaskPriority,
  type TaskReminderDefaults,
  type TaskResource,
  type TaskWaitingOnResource,
} from './types';

const PRIORITY_OPTIONS: readonly { readonly id: TaskPriority; readonly label: string }[] = [
  { id: 'none', label: 'None' },
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
];

const DEFAULT_REMINDER_DEFAULTS: TaskReminderDefaults = {
  timed: 'at_time',
  date: 'none',
  dateTime: '09:00',
};

const TITLE_AUTOSAVE_DEBOUNCE_MS = 450;
const SUBTASK_DEFAULT_ROW_HEIGHT = 48;
const SUBTASK_ROW_GAP = 6;
const SUBTASK_TAP_SLOP_PX = 10;

function writeSharedValue<T>(shared: SharedValue<T>, next: T): void {
  'worklet';
  shared.value = next;
}

interface SubtaskDropTarget {
  readonly beforeId?: string;
  readonly afterId?: string;
  readonly indicatorTaskId: string;
  readonly indicatorEdge: 'before' | 'after';
}

function resolveSubtaskDropTarget(
  draggedId: string,
  translationY: number,
  subtasks: readonly TaskResource[],
  heights: ReadonlyMap<string, number>,
): SubtaskDropTarget | null {
  const fromIdx = subtasks.findIndex((s) => s.id === draggedId);
  if (fromIdx < 0 || subtasks.length < 2) {
    return null;
  }
  const offsets: { top: number; height: number; mid: number }[] = [];
  let cursor = 0;
  for (let i = 0; i < subtasks.length; i += 1) {
    const h = heights.get(subtasks[i]!.id) ?? SUBTASK_DEFAULT_ROW_HEIGHT;
    offsets.push({ top: cursor, height: h, mid: cursor + h / 2 });
    cursor += h + SUBTASK_ROW_GAP;
  }
  const draggedMid = offsets[fromIdx]!.mid + translationY;

  if (translationY < 0) {
    for (let i = 0; i < fromIdx; i += 1) {
      if (draggedMid <= offsets[i]!.mid) {
        const target = subtasks[i]!;
        return {
          beforeId: target.id,
          indicatorTaskId: target.id,
          indicatorEdge: 'before',
        };
      }
    }
    return null;
  }

  if (translationY > 0) {
    for (let i = subtasks.length - 1; i > fromIdx; i -= 1) {
      if (draggedMid >= offsets[i]!.mid) {
        const target = subtasks[i]!;
        return {
          afterId: target.id,
          indicatorTaskId: target.id,
          indicatorEdge: 'after',
        };
      }
    }
    return null;
  }

  return null;
}

interface SubtaskDraggableRowProps {
  readonly sub: TaskResource;
  readonly subDone: boolean;
  readonly total: number;
  readonly readOnlyFields: boolean;
  readonly effectiveSurface: string;
  readonly controlRadius: number;
  readonly isLifted: boolean;
  readonly dropIndicator: 'before' | 'after' | null;
  readonly anyLifted: boolean;
  readonly onLayoutHeight: (id: string, height: number) => void;
  readonly onToggleComplete: (sub: TaskResource) => void;
  readonly onNavigate: (id: string) => void;
  readonly onDragStart: (id: string) => void;
  readonly onDragUpdate: (id: string, translationY: number) => void;
  readonly onDragEnd: (id: string, translationY: number) => void;
  readonly onDragCancel: (id: string) => void;
}

const SubtaskDraggableRow = memo(function SubtaskDraggableRow({
  sub,
  subDone,
  total,
  readOnlyFields,
  effectiveSurface,
  controlRadius,
  isLifted,
  dropIndicator,
  anyLifted,
  onLayoutHeight,
  onToggleComplete,
  onNavigate,
  onDragStart,
  onDragUpdate,
  onDragEnd,
  onDragCancel,
}: SubtaskDraggableRowProps) {
  const { theme } = useTheme();
  const { colors, radii, shadows, typography } = theme;
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const suppressOpenRef = useRef(false);
  const dragTranslateY = useSharedValue(0);

  useEffect(() => {
    if (isLifted) {
      suppressOpenRef.current = true;
    } else {
      writeSharedValue(dragTranslateY, 0);
    }
  }, [dragTranslateY, isLifted]);

  const animatedDragStyle = useAnimatedStyle(() => ({
    transform: [
      { translateY: dragTranslateY.value },
      { scale: isLifted ? 1.015 : 1 },
    ],
  }));

  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .withTestId(`task-detail-subtask-drag-${sub.id}`)
        .enabled(!readOnlyFields && total > 1)
        .activateAfterLongPress(TASK_LONG_PRESS_LIFT_MS)
        .runOnJS(true)
        .onStart(() => {
          writeSharedValue(dragTranslateY, 0);
          onDragStart(sub.id);
        })
        .onUpdate((e) => {
          writeSharedValue(dragTranslateY, e.translationY);
          onDragUpdate(sub.id, e.translationY);
        })
        .onEnd((e) => {
          writeSharedValue(dragTranslateY, 0);
          onDragEnd(sub.id, e.translationY);
        })
        .onFinalize((_e, success) => {
          writeSharedValue(dragTranslateY, 0);
          if (!success) {
            onDragCancel(sub.id);
          }
        }),
    [
      dragTranslateY,
      onDragCancel,
      onDragEnd,
      onDragStart,
      onDragUpdate,
      readOnlyFields,
      sub.id,
      total,
    ],
  );

  return (
    <View
      style={styles.subtaskRowWrap}
      onLayout={(e) => {
        const h = e.nativeEvent.layout.height;
        if (h > 0) {
          onLayoutHeight(sub.id, h);
        }
      }}
    >
      {dropIndicator === 'before' ? (
        <View
          pointerEvents="none"
          testID={`task-detail-subtask-drop-before-${sub.id}`}
          style={[
            styles.subtaskDropLine,
            styles.subtaskDropLineBefore,
            { backgroundColor: colors.accent },
          ]}
        />
      ) : null}

      <GestureDetector gesture={panGesture}>
        <Animated.View
          testID={`task-detail-subtask-row-${sub.id}`}
          style={[
            styles.subtaskRow,
            {
              borderRadius: controlRadius,
              borderColor: isLifted ? colors.accent : colors.borderHairline,
              backgroundColor: isLifted ? colors.bgElevated : colors.bgSubtle,
              zIndex: isLifted ? 20 : 1,
            },
            isLifted ? shadowTokenToStyle(shadows.shadowOverlay) : undefined,
            animatedDragStyle,
          ]}
        >
          <TaskCheckMotion
            checked={subDone}
            haptics={false}
            testID={`task-detail-subtask-check-motion-${sub.id}`}
          >
            <Pressable
              testID={`task-detail-subtask-check-${sub.id}`}
              disabled={readOnlyFields}
              onPress={() => onToggleComplete(sub)}
              accessibilityRole="checkbox"
              accessibilityLabel={`Complete subtask ${sub.title}`}
              accessibilityState={{ checked: subDone }}
              style={[
                styles.subtaskCheck,
                {
                  borderRadius:
                    effectiveSurface === 'flat' ? radii.xs : radii.sm,
                  borderColor: subDone
                    ? colors.accent
                    : colors.borderStrong,
                  backgroundColor: subDone
                    ? colors.accent
                    : 'transparent',
                },
              ]}
            >
              {subDone ? (
                <Check
                  size={11}
                  color={colors.accentFg}
                  strokeWidth={2.5}
                />
              ) : null}
            </Pressable>
          </TaskCheckMotion>

          <Pressable
            testID={`task-detail-subtask-open-${sub.id}`}
            onPressIn={(e) => {
              suppressOpenRef.current = false;
              touchStartRef.current = {
                x: e.nativeEvent.pageX ?? 0,
                y: e.nativeEvent.pageY ?? 0,
              };
            }}
            onTouchMove={(e) => {
              const start = touchStartRef.current;
              if (!start) return;
              const dx = Math.abs((e.nativeEvent.pageX ?? start.x) - start.x);
              const dy = Math.abs((e.nativeEvent.pageY ?? start.y) - start.y);
              if (dx > SUBTASK_TAP_SLOP_PX || dy > SUBTASK_TAP_SLOP_PX) {
                suppressOpenRef.current = true;
              }
            }}
            onPress={() => {
              if (suppressOpenRef.current || anyLifted) {
                suppressOpenRef.current = false;
                return;
              }
              onNavigate(sub.id);
            }}
            accessibilityRole="button"
            accessibilityLabel={`Open subtask ${sub.title}`}
            style={styles.subtaskOpenPress}
          >
            <Text
              numberOfLines={1}
              style={[
                typography.secondary,
                {
                  color: subDone
                    ? colors.textMuted
                    : colors.textPrimary,
                  textDecorationLine: subDone
                    ? 'line-through'
                    : 'none',
                  flex: 1,
                },
              ]}
            >
              {sub.title}
            </Text>
            <Text
              style={[
                typography.monoSmall,
                styles.tabular,
                { color: colors.textMuted },
              ]}
            >
              {sub.ref}
            </Text>
            <ChevronRight
              size={14}
              color={colors.textMuted}
              strokeWidth={2}
            />
          </Pressable>
        </Animated.View>
      </GestureDetector>

      {dropIndicator === 'after' ? (
        <View
          pointerEvents="none"
          testID={`task-detail-subtask-drop-after-${sub.id}`}
          style={[
            styles.subtaskDropLine,
            styles.subtaskDropLineAfter,
            { backgroundColor: colors.accent },
          ]}
        />
      ) : null}
    </View>
  );
});

export interface TaskDeletedEventInfo {
  readonly queuedOffline: boolean;
  readonly mutationId?: string | null;
}

export interface TaskDetailPaneProps {
  /** Task to inspect & autosave. May be omitted when loading via `taskIdOrRef` or `initialDraft`. */
  readonly task?: TaskResource | null;
  /** Optional Task ID or `T-` ref when opened from overlay link router (#1125/#1128). */
  readonly taskIdOrRef?: string | null;
  /** Optional Quick-Add expanded draft used to pre-fill and materialize a new Task. */
  readonly initialDraft?: TasksQuickAddExpandDraft | null;
  /**
   * When `true`, keeps `initialDraft` in local draft mode until the user explicitly taps
   * `"Add task"` (used by the phone multi-detent create sheet so swiping down can collapse
   * back to Quick Add or discard without prematurely creating a Task on the server).
   */
  readonly deferDraftCreate?: boolean;
  /** Notifies the host whenever the deferred draft changes. */
  readonly onDraftChange?: (draft: TasksQuickAddExpandDraft, dirty: boolean) => void;
  /** Available Workspace Stages (`"Stage"` everywhere, never `"Column"`). */
  readonly stages?: readonly TaskColumnResource[];
  /** Known Tasks used for same-sheet subtask/parent lookup, Waiting On cycle guard, and wikilink autocomplete. */
  readonly knownTasks?: readonly TaskResource[];
  /** Known Contacts used for Waiting On `@Contact` `PersonAvatar` and link picker. */
  readonly knownContacts?: readonly TaskWaitingContactCandidate[];
  readonly today?: string;
  readonly timezone?: string;
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  readonly reminderDefaults?: TaskReminderDefaults;
  /** Presentation mode: right-hand tablet `'panel'`, phone full-height `'sheet'`, or `'overlay'`. */
  readonly presentation?: 'panel' | 'sheet' | 'overlay';
  /** True when hosted directly inside a `SwipeDismissSheet` (which owns safe-area padding & dismissal). */
  readonly embeddedInSheet?: boolean;
  /** True when hosted inside a native-modal `SwipeDismissSheet` so the in-tree Markdown editor wraps in `BottomChromeInsetProvider` (never nest a second `KeyboardProvider` inside a native modal on Android). */
  readonly embeddedInModalSheet?: boolean;
  readonly apiClient?: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly stagingStore?: DurableWave2StagingStore | null;
  readonly isOffline?: boolean;
  readonly now?: () => Date;
  /** Injectable clipboard writer for description conflict copy (defaults to `expo-clipboard`). */
  readonly copyToClipboard?: (text: string) => void | Promise<void>;
  /** Called when the user closes the Task detail sheet/panel. */
  readonly onClose?: () => void;
  /** Called when a linked item (Calendar event, Contact, Email, etc.) is tapped. */
  readonly onOpenLink?: (link: TaskLinkResource) => void | Promise<void>;
  /** Called when a `[[Note]]` wikilink inside the Markdown description is tapped. */
  readonly onOpenNoteLink?: (target: string, alias?: string) => void;
  /** Called when a `#tag` inside description or tag pills is tapped. */
  readonly onPressTag?: (tag: string) => void;
  /** Called when a Quick-Add draft materializes into a created Task. */
  readonly onDraftCreated?: (task: TaskResource) => void;
  /** Called when the task is updated. */
  readonly onTaskUpdated?: (task: TaskResource) => void;
  /** Registers a synchronous flush callback (e.g. for host Modal `onRequestClose` / Android back). */
  readonly onRegisterFlush?: (flush: (() => void) | null) => void;
  /** Called after the task is deleted (so host can close/clear selection). */
  readonly onTaskDeleted?: (task: TaskResource) => void;
  /** Optional rich delete callback carrying offline-queue metadata for host-managed Undo toasts. */
  readonly onTaskDeletedInfo?: (task: TaskResource, info: TaskDeletedEventInfo) => void;
  /** Suppresses the built-in Trash/Undo toast when a host (e.g. TasksScreen) emits it. */
  readonly suppressDeleteToast?: boolean;
  /** Optional notice toast hook surfaced to parent screen. */
  readonly onNotice?: (message: string, isError?: boolean) => void;
  /** Called whenever the in-tree Markdown description editor opens or closes. */
  readonly onMarkdownEditorOpenChange?: (open: boolean) => void;
  /** Registers an async handler to flush, save, and close an open in-tree Markdown editor. */
  readonly onRegisterCloseMarkdownEditor?: (fn: (() => Promise<void>) | null) => void;
  /** Called when tapping the top-left Back arrow in a deferred multi-detent create draft to collapse back to Quick Add. */
  readonly onCollapseToQuickAdd?: () => void;
  /** Called whenever uncommitted local edits (e.g. unsaved subtask text) change dirty state. */
  readonly onDirtyChange?: (dirty: boolean) => void;
  readonly testID?: string;
}

interface ActiveDescriptionConflict {
  readonly taskId: string;
  readonly localDescription: string;
  readonly serverDescription: string;
  readonly serverEtag: string | null;
  readonly pendingChangeId: string | null;
}

interface PendingDetachAction {
  readonly follow: TaskFollowResource;
  readonly apply: () => void;
}

function taskRecurrenceToCalendarRule(
  rec: TaskResource['recurrence'],
): RecurrenceRule | null {
  if (!rec) return null;
  return {
    frequency: rec.frequency,
    interval: rec.interval,
    ...(rec.weekdays && rec.weekdays.length > 0
      ? { weekdays: rec.weekdays as RecurrenceWeekday[] }
      : {}),
  };
}

function calendarRuleToTaskRecurrence(
  rule: RecurrenceRule | undefined,
  existingShowDays?: number,
): TaskRecurrenceInputPayload {
  if (!rule || rule.frequency === 'none') {
    return { frequency: 'none' };
  }
  const out: {
    frequency: TaskRecurrenceInputPayload['frequency'];
    interval?: number;
    weekdays?: readonly string[];
    show_days_before_due?: number;
  } = {
    frequency: rule.frequency,
    interval: rule.interval ?? 1,
  };
  if (rule.frequency === 'weekly' && rule.weekdays && rule.weekdays.length > 0) {
    out.weekdays = [...rule.weekdays];
  }
  if (
    (rule.frequency === 'monthly' || rule.frequency === 'yearly') &&
    existingShowDays !== undefined
  ) {
    out.show_days_before_due = existingShowDays;
  }
  return out;
}

function matchesTaskIdOrRef(
  task: TaskResource | null | undefined,
  idOrRef: string | null | undefined,
): task is TaskResource {
  if (!task || !idOrRef) return false;
  const clean = idOrRef.trim();
  if (!clean) return false;
  return task.id === clean || task.ref.toLowerCase() === clean.toLowerCase();
}

function findTaskInKnown(
  idOrRef: string,
  knownTasks: readonly TaskResource[],
): TaskResource | null {
  const clean = idOrRef.trim();
  if (!clean) return null;
  const lower = clean.toLowerCase();
  for (const t of knownTasks) {
    if (t.id === clean || t.ref.toLowerCase() === lower) {
      return t;
    }
    for (const sub of t.subtasks ?? []) {
      if (sub.id === clean || sub.ref.toLowerCase() === lower) {
        return sub;
      }
    }
  }
  return null;
}

function buildDraftSyntheticTask(
  draft: TasksQuickAddExpandDraft,
  stages: readonly TaskColumnResource[],
  nowIso: string,
): TaskResource {
  const defaultStageId =
    draft.stageId ??
    stages.find((s) => s.role === 'inbox')?.id ??
    stages[0]?.id ??
    '';
  return {
    id: '__draft__',
    task_number: 0,
    ref: 'T-NEW',
    column_id: defaultStageId,
    title: draft.title,
    description: draft.description ?? '',
    priority: draft.priority ?? 'none',
    position: '0',
    has_recurrence: Boolean(draft.recurrence && draft.recurrence.frequency !== 'none'),
    ...(draft.recurrence && draft.recurrence.frequency !== 'none'
      ? {
          recurrence: {
            frequency: draft.recurrence.frequency,
            interval: draft.recurrence.interval ?? 1,
            ...(draft.recurrence.weekdays ? { weekdays: [...draft.recurrence.weekdays] } : {}),
            ...(typeof draft.recurrence.show_days_before_due === 'number'
              ? { show_days_before_due: draft.recurrence.show_days_before_due }
              : {}),
          },
        }
      : {}),
    ...(draft.dueDate ? { due_date: draft.dueDate } : {}),
    ...(draft.dueDate && draft.dueTime ? { due_time: draft.dueTime } : {}),
    ...(draft.startDate ? { start_date: draft.startDate } : {}),
    ...(draft.tags.length > 0 ? { tags: [...draft.tags] } : {}),
    ...(draft.resolvedLinks.length > 0
      ? {
          links: draft.resolvedLinks.map((l) => ({
            kind: l.kind,
            target_id: l.target_id,
            title: l.target_id,
            status: 'live' as const,
          })),
        }
      : {}),
    ...(draft.waitingOn && draft.waitingOn.length > 0
      ? {
          is_blocked: true,
          waiting_on: draft.waitingOn.map((w) => ({
            kind: w.kind,
            target_id: w.target_id ?? w.label ?? '',
            label: w.label ?? w.target_id ?? '',
            status: 'live' as const,
          })),
        }
      : {}),
    created_at: nowIso,
    updated_at: nowIso,
    version: 1,
    etag: '',
  };
}

/**
 * Full-parity autosaving `Task` detail sheet / panel (#1124):
 * - Overlay-ready for `#1125` (Workbench) & `#1128` (Link Router) with NO Save button.
 * - Full-height slide-up sheet on phones (`Phone look` + safe-area insets), right-hand
 *   detail panel on tablets honoring all 3 `Surface style`s (`inset`, `hybrid`, `flat`)
 *   in Light & Dark modes.
 * - Carries every web Task dialog field: checkbox + editable title, permanent `T-` ID,
 *   `Stage`, due date/time & reminder, `"Show on Board from"` (Start date / recurring
 *   return lead time / follow lead time), recurrence (`RecurrenceEditor`, `"Stop repeating"`,
 *   `"Done N times · last on …"`), priority, `Tag`s (`TagPicker` + `TagPillList`), `Snooze`,
 *   native Markdown description (`NativeMarkdownView` -> full-screen `MarkdownEditorSheet`
 *   + `TaskDescriptionConflictModal` on `412`), `Subtask`s (1 level deep, inline tick,
 *   same-sheet breadcrumb navigation), `Waiting On` (`TaskWaitingOnPicker` with cycle guard
 *   + Contact `PersonAvatar`), event/birthday following (`TaskFollowSection`), and
 *   cross-`App` links (`TaskLinkPicker`).
 */
export function TaskDetailPane({
  task: externalTask = null,
  taskIdOrRef = null,
  initialDraft = null,
  deferDraftCreate = false,
  onDraftChange,
  stages = EMPTY_STAGES,
  knownTasks = EMPTY_TASKS,
  knownContacts = EMPTY_CONTACTS,
  today: explicitToday,
  timezone: explicitTimezone,
  dateTimePrefs,
  reminderDefaults = DEFAULT_REMINDER_DEFAULTS,
  presentation = 'panel',
  embeddedInSheet = false,
  embeddedInModalSheet = false,
  apiClient: explicitApiClient,
  cacheStore: explicitCacheStore,
  queueEngine: explicitQueueEngine,
  stagingStore: explicitStagingStore,
  isOffline: explicitOffline,
  now: explicitNow,
  copyToClipboard,
  onClose,
  onOpenLink,
  onOpenNoteLink,
  onPressTag,
  onDraftCreated,
  onTaskUpdated,
  onRegisterFlush,
  onTaskDeleted,
  onTaskDeletedInfo,
  suppressDeleteToast = false,
  onNotice,
  onMarkdownEditorOpenChange,
  onRegisterCloseMarkdownEditor,
  onCollapseToQuickAdd,
  onDirtyChange,
  testID = 'task-detail-pane',
}: TaskDetailPaneProps) {
  const timezone = explicitTimezone ?? getDeviceTimeZone();
  const today = useMemo(
    () =>
      explicitToday ??
      todayDateKeyInTimeZone(timezone, explicitNow ? explicitNow() : new Date()),
    [explicitNow, explicitToday, timezone],
  );
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const overlayScroll = useSwipeDismissScrollable(undefined, 'task-detail-scroll-native');
  const swipeSheet = useSwipeDismissSheet();
  const inAppShell = useOptionalShell() !== null;
  const queryClient = useQueryClient();
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, typography } = theme;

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

  const activeMetrics = theme.surfaceMetrics;
  const controlRadius = effectiveSurface === 'flat' ? radii.xs : radii.md;
  const chipRadius = effectiveSurface === 'flat' ? radii.xs : radii.pill;

  // Same-sheet navigation stack (e.g. Parent -> Subtask -> back to Parent)
  const [navStack, setNavStack] = useState<readonly string[]>([]);
  const [localTaskOverride, setLocalTaskOverride] = useState<TaskResource | null>(null);
  const [draftState, setDraftState] = useState<TasksQuickAddExpandDraft | null>(
    initialDraft,
  );
  const draftDirtyRef = useRef(false);
  const [creatingDraft, setCreatingDraft] = useState(false);
  const updateDraftState = useCallback(
    (
      updater: (prev: TasksQuickAddExpandDraft) => TasksQuickAddExpandDraft,
      markDirty = true,
    ) => {
      if (markDirty) {
        draftDirtyRef.current = true;
      }
      setDraftState((prev) => (prev ? updater(prev) : prev));
    },
    [],
  );

  useEffect(() => {
    if (!deferDraftCreate || !draftState || !onDraftChange || !draftDirtyRef.current) {
      return;
    }
    onDraftChange(draftState, true);
  }, [deferDraftCreate, draftState, onDraftChange]);
  const draftMaterializingRef = useRef(false);
  const pendingDraftEditsRef = useRef<{
    title?: string;
    scalarPatch: TaskScalarPatchFieldsPayload;
    stageId?: string;
    tags?: string[];
    description?: string;
  } | null>(null);

  // Per-task serialized autosave state (B1 + S7)
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const latestTaskByIdRef = useRef<Map<string, TaskResource>>(new Map());
  const lastSavedTitleByIdRef = useRef<Map<string, string>>(new Map());
  const lastSavedDescriptionByIdRef = useRef<Map<string, string>>(new Map());
  const pendingTitleEditRef = useRef<{ readonly task: TaskResource; readonly title: string } | null>(
    null,
  );
  const markdownSheetRef = useRef<MarkdownEditorSheetHandle | null>(null);
  const liveEditorMarkdownRef = useRef<string>('');

  const rootTargetId = externalTask?.id ?? taskIdOrRef ?? null;

  // Reset navigation stack / draft state on prop identity changes (render-time sync, no effect cascade)
  const [prevRootTargetId, setPrevRootTargetId] = useState(rootTargetId);
  if (prevRootTargetId !== rootTargetId) {
    setPrevRootTargetId(rootTargetId);
    setNavStack([]);
    setLocalTaskOverride(null);
  }

  const [prevInitialDraft, setPrevInitialDraft] = useState(initialDraft);
  if (prevInitialDraft !== initialDraft) {
    setPrevInitialDraft(initialDraft);
    setDraftState(initialDraft);
  }
  useEffect(() => {
    draftMaterializingRef.current = false;
    pendingDraftEditsRef.current = null;
    draftDirtyRef.current = false;
  }, [initialDraft]);

  const currentNavTargetId =
    navStack.length > 0 ? navStack[navStack.length - 1]! : rootTargetId;

  const detailQuery = useTaskDetailQuery(apiClient, {
    idOrRef:
      currentNavTargetId && currentNavTargetId !== '__draft__'
        ? currentNavTargetId
        : null,
    timezone,
    cacheStore,
    isOffline,
    enabled:
      (Boolean(apiClient) || Boolean(cacheStore)) &&
      (!isOffline || Boolean(cacheStore)) &&
      Boolean(currentNavTargetId) &&
      currentNavTargetId !== '__draft__' &&
      (navStack.length > 0 || !externalTask),
  });

  // Resolve the active TaskResource strictly matching currentNavTargetId (B3: never leak previous task)
  const activeTask = useMemo<TaskResource | null>(() => {
    if (
      localTaskOverride &&
      (!currentNavTargetId || matchesTaskIdOrRef(localTaskOverride, currentNavTargetId))
    ) {
      return localTaskOverride;
    }
    const matchedDetail = matchesTaskIdOrRef(detailQuery.data, currentNavTargetId)
      ? detailQuery.data
      : null;

    if (navStack.length > 0 && currentNavTargetId) {
      if (matchedDetail) {
        return matchedDetail;
      }
      const fromExternalSub = (externalTask?.subtasks ?? []).find((s) =>
        matchesTaskIdOrRef(s, currentNavTargetId),
      );
      if (fromExternalSub) return fromExternalSub;
      const fromKnown = findTaskInKnown(currentNavTargetId, knownTasks);
      if (fromKnown) return fromKnown;
      if (matchesTaskIdOrRef(externalTask, currentNavTargetId)) {
        return externalTask;
      }
      return null;
    }
    if (matchedDetail && (!externalTask || matchedDetail.id === externalTask.id)) {
      if (!externalTask || matchedDetail.version >= externalTask.version) {
        return matchedDetail;
      }
    }
    if (externalTask && (!currentNavTargetId || matchesTaskIdOrRef(externalTask, currentNavTargetId))) {
      return externalTask;
    }
    if (currentNavTargetId) {
      return findTaskInKnown(currentNavTargetId, knownTasks);
    }
    if (draftState) {
      return buildDraftSyntheticTask(
        draftState,
        stages,
        (explicitNow ? explicitNow() : new Date()).toISOString(),
      );
    }
    return null;
  }, [
    currentNavTargetId,
    detailQuery.data,
    draftState,
    explicitNow,
    externalTask,
    knownTasks,
    localTaskOverride,
    navStack.length,
    stages,
  ]);

  const isDraftMode = activeTask?.id === '__draft__';

  // Sync localTaskOverride when externalTask updates with newer version
  if (
    externalTask &&
    localTaskOverride &&
    externalTask.id === localTaskOverride.id &&
    externalTask.version > localTaskOverride.version
  ) {
    setLocalTaskOverride(externalTask);
  }

  // Parent task lookup for breadcrumb when viewing a Subtask
  const parentTask = useMemo<TaskResource | null>(() => {
    if (!activeTask?.parent_id) return null;
    if (externalTask && externalTask.id === activeTask.parent_id) {
      return externalTask;
    }
    return findTaskInKnown(activeTask.parent_id, knownTasks);
  }, [activeTask, externalTask, knownTasks]);

  // Local editable form state
  const [titleDraft, setTitleDraft] = useState(activeTask?.title ?? '');
  const titleInputRef = useRef<React.ComponentRef<typeof TextInput> | null>(null);
  const titleDraftRef = useRef(titleDraft);
  const titleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [descriptionDraft, setDescriptionDraft] = useState(
    activeTask?.description ?? '',
  );

  useEffect(() => {
    titleDraftRef.current = titleDraft;
  }, [titleDraft]);

  const [markdownEditorOpen, setMarkdownEditorOpen] = useState(false);
  const [markdownEditorRevision, setMarkdownEditorRevision] = useState(1);
  const [activeConflict, setActiveConflict] =
    useState<ActiveDescriptionConflict | null>(null);
  const [conflictModalVisible, setConflictModalVisible] = useState(false);

  // Pickers / sub-modals
  const [dueDatePickerOpen, setDueDatePickerOpen] = useState(false);
  const [dueTimePickerOpen, setDueTimePickerOpen] = useState(false);
  const [startDatePickerOpen, setStartDatePickerOpen] = useState(false);
  const [reminderModalOpen, setReminderModalOpen] = useState(false);
  const [tagPickerOpen, setTagPickerOpen] = useState(false);
  const [snoozeModalOpen, setSnoozeModalOpen] = useState(false);
  const [customSnoozeOpen, setCustomSnoozeOpen] = useState(false);
  const [pendingDetach, setPendingDetach] = useState<PendingDetachAction | null>(null);
  const [newSubtaskTitle, setNewSubtaskTitle] = useState('');
  const subtaskCreateChainRef = useRef<Promise<void>>(Promise.resolve());
  const subtaskMountedRef = useRef(true);
  useEffect(() => {
    subtaskMountedRef.current = true;
    return () => {
      subtaskMountedRef.current = false;
    };
  }, []);
  const [liftedSubtaskId, setLiftedSubtaskId] = useState<string | null>(null);
  const [subtaskDropTarget, setSubtaskDropTarget] =
    useState<SubtaskDropTarget | null>(null);
  const subtaskHeightsRef = useRef<Map<string, number>>(new Map());
  const subtaskDropTargetRef = useRef<SubtaskDropTarget | null>(null);
  const [returnLeadDaysText, setReturnLeadDaysText] = useState<string>(
    activeTask?.recurrence?.show_days_before_due !== undefined
      ? String(activeTask.recurrence.show_days_before_due)
      : '7',
  );
  const [busyFlag, setBusyFlag] = useState(false);

  const activeTaskId = activeTask?.id ?? '';
  const activeTaskIdRef = useRef(activeTaskId);
  useEffect(() => {
    activeTaskIdRef.current = activeTaskId;
  }, [activeTaskId]);

  // Sync local form state when switching tasks (render-time sync, zero effect cascades).
  // When transitioning from `__draft__` -> newly created task, preserve any user-typed title
  // or description edited while create was in flight (S5)!
  const [syncedTaskId, setSyncedTaskId] = useState(activeTaskId);
  const [syncedServerDescription, setSyncedServerDescription] = useState(
    activeTask?.description ?? '',
  );
  if (syncedTaskId !== activeTaskId) {
    const wasDraft = syncedTaskId === '__draft__';
    setSyncedTaskId(activeTaskId);
    if (activeTask) {
      if (!wasDraft) {
        setTitleDraft(activeTask.title);
        setDescriptionDraft(activeTask.description ?? '');
      }
      setSyncedServerDescription(activeTask.description ?? '');
      setReturnLeadDaysText(
        activeTask.recurrence?.show_days_before_due !== undefined
          ? String(activeTask.recurrence.show_days_before_due)
          : '7',
      );
      setNewSubtaskTitle('');
      setActiveConflict(null);
      setConflictModalVisible(false);
    }
  } else if (
    activeTask &&
    !markdownEditorOpen &&
    !activeConflict &&
    (activeTask.description ?? '') !== syncedServerDescription
  ) {
    setSyncedServerDescription(activeTask.description ?? '');
    setDescriptionDraft(activeTask.description ?? '');
  }

  // Keep per-task latest refs seeded without overwriting newer in-flight response ETags
  useEffect(() => {
    if (!activeTask || activeTask.id === '__draft__') return;
    const existing = latestTaskByIdRef.current.get(activeTask.id);
    if (!existing || activeTask.version >= existing.version) {
      latestTaskByIdRef.current.set(activeTask.id, {
        ...activeTask,
        subtasks: activeTask.subtasks ?? existing?.subtasks,
      });
    }
    if (!lastSavedTitleByIdRef.current.has(activeTask.id)) {
      lastSavedTitleByIdRef.current.set(activeTask.id, activeTask.title);
    }
    if (!lastSavedDescriptionByIdRef.current.has(activeTask.id)) {
      lastSavedDescriptionByIdRef.current.set(activeTask.id, activeTask.description ?? '');
    }
  }, [activeTask]);

  // Check durable.db for an existing persisted Task description 412 conflict snapshot (#1117)
  useEffect(() => {
    if (!stagingStore || !activeTaskId || activeTaskId === '__draft__') {
      return;
    }
    let cancelled = false;
    void stagingStore
      .getTaskDescriptionConflict(activeTaskId)
      .then((snap: TaskDescriptionConflictSnapshot | null) => {
        if (cancelled) return;
        if (snap) {
          setActiveConflict({
            taskId: snap.taskId,
            localDescription: snap.localDescription,
            serverDescription: snap.serverDescription,
            serverEtag: snap.serverEtag,
            pendingChangeId: snap.pendingChangeId,
          });
          setConflictModalVisible(true);
        } else {
          setActiveConflict((prev) =>
            prev?.pendingChangeId ? null : prev,
          );
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [activeTaskId, stagingStore]);

  const reportNotice = useCallback(
    (message: string, isError = false) => {
      if (onNotice) {
        onNotice(message, isError);
        return;
      }
      showToast({
        message,
        tone: isError ? 'error' : 'neutral',
      });
    },
    [onNotice],
  );

  const recordLatestTask = useCallback(
    (updated: TaskResource, options?: { readonly notifyParent?: boolean }) => {
      const prevCached = latestTaskByIdRef.current.get(updated.id);
      const merged: TaskResource = {
        ...updated,
        subtasks: updated.subtasks ?? prevCached?.subtasks,
      };
      latestTaskByIdRef.current.set(merged.id, merged);
      lastSavedTitleByIdRef.current.set(merged.id, merged.title);
      lastSavedDescriptionByIdRef.current.set(merged.id, merged.description ?? '');
      setLocalTaskOverride((prev) => {
        if (!prev || prev.id === merged.id) {
          return {
            ...merged,
            subtasks: merged.subtasks ?? (prev?.id === merged.id ? prev.subtasks : undefined),
          };
        }
        return prev;
      });
      if (options?.notifyParent !== false) {
        onTaskUpdated?.(merged);
      }
      return merged;
    },
    [onTaskUpdated],
  );

  /**
   * Serializes all autosave writes for a task through a single FIFO promise chain
   * (mirroring web `use-task-dialog-autosave.ts`), always passing the latest
   * server-updated ETag & Task snapshot to each queued mutation (B1).
   */
  const enqueueSerialized = useCallback(
    <T,>(
      snapshot: TaskResource,
      work: (latestTask: TaskResource) => Promise<T>,
    ): Promise<T> => {
      const run = saveQueueRef.current.then(async () => {
        const cached = latestTaskByIdRef.current.get(snapshot.id);
        const latest =
          cached && cached.version >= snapshot.version ? cached : snapshot;
        return work(latest);
      });
      saveQueueRef.current = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    [],
  );

  const recordPendingDraftEdit = useCallback(
    (updater: (prev: {
      title?: string;
      scalarPatch: TaskScalarPatchFieldsPayload;
      stageId?: string;
      tags?: string[];
      description?: string;
    }) => void) => {
      if (!pendingDraftEditsRef.current) {
        pendingDraftEditsRef.current = { scalarPatch: {} };
      }
      updater(pendingDraftEditsRef.current);
    },
    [],
  );

  const flushPendingDraftEditsOnto = useCallback(
    (created: TaskResource) => {
      const pending = pendingDraftEditsRef.current;
      pendingDraftEditsRef.current = null;
      const latestTypedTitle = titleDraftRef.current.trim();
      const scalarPatch: TaskScalarPatchFieldsPayload = {
        ...(pending?.scalarPatch ?? {}),
        ...(latestTypedTitle && latestTypedTitle !== created.title
          ? { title: latestTypedTitle }
          : pending?.title && pending.title !== created.title
            ? { title: pending.title }
            : {}),
      };
      if (Object.keys(scalarPatch).length > 0) {
        void enqueueSerialized(created, async (latest) => {
          const res = await executeTaskScalarPatch({
            apiClient,
            queueEngine,
            stagingStore,
            isOffline,
            task: latest,
            patch: scalarPatch,
            timezone,
            queryClient,
          });
          if (res.status === 'sent' && res.data) {
            recordLatestTask(res.data);
          }
        });
      }
      if (pending?.stageId && pending.stageId !== created.column_id) {
        const targetStageId = pending.stageId;
        void enqueueSerialized(created, async (latest) => {
          const res = await executeTaskMove({
            apiClient,
            queueEngine,
            stagingStore,
            isOffline,
            task: latest,
            columnId: targetStageId,
            timezone,
            queryClient,
          });
          if (res.status === 'sent' && res.data) {
            const { cascaded_subtask_ids: _ignored, ...clean } = res.data;
            recordLatestTask(clean);
          }
        });
      }
      if (pending?.tags) {
        const prevSet = new Set(normalizeTagList(created.tags));
        const nextList = normalizeTagList(pending.tags);
        const nextSet = new Set(nextList);
        const add = nextList.filter((t) => !prevSet.has(t));
        const remove = [...prevSet].filter((t) => !nextSet.has(t));
        if (add.length > 0 || remove.length > 0) {
          void enqueueSerialized(created, async (latest) => {
            const res = await executeTaskListOps({
              apiClient,
              queueEngine,
              stagingStore,
              isOffline,
              task: latest,
              tags: {
                ...(add.length > 0 ? { add } : {}),
                ...(remove.length > 0 ? { remove } : {}),
              },
              timezone,
              queryClient,
            });
            if (res.status === 'sent' && res.data) {
              recordLatestTask(res.data);
            }
          });
        }
      }
      if (pending?.description !== undefined && pending.description !== created.description) {
        const nextDesc = pending.description;
        void enqueueSerialized(created, async (latest) => {
          const res = await executeTaskDescriptionUpdate({
            apiClient,
            queueEngine,
            stagingStore,
            isOffline,
            task: latest,
            description: nextDesc,
            baseDescription: latest.description,
            timezone,
            queryClient,
          });
          if (res.status === 'sent') {
            recordLatestTask(res.data);
          }
        });
      }
    },
    [
      apiClient,
      enqueueSerialized,
      isOffline,
      queryClient,
      queueEngine,
      recordLatestTask,
      stagingStore,
      timezone,
    ],
  );

  // Materialize a non-empty Quick-Add expanded draft automatically (no Save button!)
  // unless `deferDraftCreate` holds creation until the user taps "Add task" in the phone create sheet.
  useEffect(() => {
    if (deferDraftCreate || !draftState || !isDraftMode || draftMaterializingRef.current) {
      return;
    }
    if (!draftState.title.trim()) {
      return;
    }
    if (!apiClient && !isOffline) {
      return;
    }
    draftMaterializingRef.current = true;
    void executeTaskCreate({
      apiClient,
      queueEngine,
      stagingStore,
      isOffline,
      title: draftState.title.trim(),
      description: draftState.description,
      columnId: draftState.stageId,
      priority: draftState.priority,
      dueDate: draftState.dueDate,
      dueTime: draftState.dueTime,
      startDate: draftState.startDate,
      recurrence: draftState.recurrence,
      reminder: draftState.reminder,
      follow: draftState.follow,
      tags: draftState.tags,
      links: draftState.resolvedLinks,
      waitingOn: draftState.waitingOn,
      timezone,
      nowIso: (explicitNow ? explicitNow() : new Date()).toISOString(),
      queryClient,
    }).then((outcome) => {
      if ((outcome.status === 'sent' || outcome.status === 'queued') && outcome.data) {
        const created = outcome.data;
        recordLatestTask(created, { notifyParent: false });
        setDraftState(null);
        onDraftCreated?.(created);
        onTaskUpdated?.(created);
        flushPendingDraftEditsOnto(created);
      } else {
        draftMaterializingRef.current = false;
      }
    });
  }, [
    apiClient,
    deferDraftCreate,
    draftState,
    explicitNow,
    flushPendingDraftEditsOnto,
    isDraftMode,
    isOffline,
    onDraftCreated,
    onTaskUpdated,
    queryClient,
    queueEngine,
    recordLatestTask,
    stagingStore,
    timezone,
  ]);

  const commitDraftTask = useCallback(
    async (overrideTitle?: string) => {
      if (!draftState || draftMaterializingRef.current) return null;
      const finalTitle = (overrideTitle ?? titleDraftRef.current).trim();
      if (!finalTitle) return null;
      draftMaterializingRef.current = true;
      setCreatingDraft(true);
      try {
        const outcome = await executeTaskCreate({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          title: finalTitle,
          description: draftState.description,
          columnId: draftState.stageId,
          priority: draftState.priority,
          dueDate: draftState.dueDate,
          dueTime: draftState.dueTime,
          startDate: draftState.startDate,
          recurrence: draftState.recurrence,
          reminder: draftState.reminder,
          follow: draftState.follow,
          tags: draftState.tags,
          links: draftState.resolvedLinks,
          waitingOn: draftState.waitingOn,
          timezone,
          nowIso: (explicitNow ? explicitNow() : new Date()).toISOString(),
          queryClient,
        });
        if ((outcome.status === 'sent' || outcome.status === 'queued') && outcome.data) {
          const created = outcome.data;
          recordLatestTask(created, { notifyParent: false });
          setDraftState(null);
          onDraftCreated?.(created);
          onTaskUpdated?.(created);
          flushPendingDraftEditsOnto(created);
          return created;
        }
        draftMaterializingRef.current = false;
        if (outcome.status === 'error') {
          reportNotice(outcome.message, true);
        }
        return null;
      } finally {
        setCreatingDraft(false);
      }
    },
    [
      apiClient,
      draftState,
      explicitNow,
      flushPendingDraftEditsOnto,
      isOffline,
      onDraftCreated,
      onTaskUpdated,
      queryClient,
      queueEngine,
      recordLatestTask,
      reportNotice,
      stagingStore,
      timezone,
    ],
  );

  const applyUpdatedTask = recordLatestTask;

  /* ------------------------------------------------------------------------ */
  /* Autosave Mutation Handlers (all serialized via enqueueSerialized)        */
  /* ------------------------------------------------------------------------ */

  const runScalarPatch = useCallback(
    async (
      patch: TaskScalarPatchFieldsPayload,
      displayLabel?: string,
      optimisticExtra?: Partial<TaskResource>,
      explicitTarget?: TaskResource,
    ) => {
      const target = explicitTarget ?? activeTask;
      if (!target) return;
      if (target.id === '__draft__') {
        if (draftMaterializingRef.current) {
          recordPendingDraftEdit((draft) => {
            draft.scalarPatch = { ...draft.scalarPatch, ...patch };
          });
        } else {
          updateDraftState((prev) => {
            const nextTitle = patch.title !== undefined ? patch.title : prev.title;
            const nextDraft: TasksQuickAddExpandDraft = {
              ...prev,
              title: nextTitle,
              ...(patch.column_id !== undefined ? { stageId: patch.column_id } : {}),
              ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
              ...(patch.due_date !== undefined
                ? { dueDate: patch.due_date || undefined }
                : {}),
              ...(patch.due_time !== undefined
                ? { dueTime: patch.due_time || undefined }
                : {}),
              ...(patch.start_date !== undefined
                ? { startDate: patch.start_date || undefined }
                : {}),
              ...(patch.recurrence !== undefined
                ? {
                    recurrence:
                      patch.recurrence.frequency === 'none' ? undefined : patch.recurrence,
                  }
                : {}),
              ...(patch.reminder !== undefined ? { reminder: patch.reminder } : {}),
            };
            return {
              ...nextDraft,
              rawInput:
                patch.title !== undefined ||
                patch.due_date !== undefined ||
                patch.due_time !== undefined
                  ? buildQuickAddRawInputFromDraft(nextDraft)
                  : prev.rawInput,
            };
          });
        }
        return;
      }
      await enqueueSerialized(target, async (latest) => {
        const res = await executeTaskScalarPatch({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: latest,
          patch,
          timezone,
          displayLabel,
          queryClient,
        });
        if (res.status === 'sent' && res.data) {
          recordLatestTask(res.data);
        } else if (res.status === 'queued') {
          const nextLocal: TaskResource = {
            ...latest,
            ...(patch.title !== undefined ? { title: patch.title } : {}),
            ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
            ...(patch.column_id !== undefined ? { column_id: patch.column_id } : {}),
            ...(patch.due_date !== undefined
              ? { due_date: patch.due_date || undefined }
              : {}),
            ...(patch.due_time !== undefined
              ? { due_time: patch.due_time || undefined }
              : {}),
            ...(patch.start_date !== undefined
              ? { start_date: patch.start_date || undefined }
              : {}),
            ...(patch.recurrence !== undefined
              ? patch.recurrence.frequency === 'none'
                ? { has_recurrence: false, recurrence: undefined }
                : {
                    has_recurrence: true,
                    recurrence: {
                      frequency: patch.recurrence.frequency,
                      interval: patch.recurrence.interval ?? 1,
                      ...(patch.recurrence.weekdays
                        ? { weekdays: [...patch.recurrence.weekdays] }
                        : {}),
                      ...(patch.recurrence.show_days_before_due !== undefined &&
                      patch.recurrence.show_days_before_due !== null
                        ? { show_days_before_due: patch.recurrence.show_days_before_due }
                        : {}),
                    },
                  }
              : {}),
            ...(patch.reminder !== undefined
              ? patch.reminder.kind === 'none'
                ? { reminder: undefined }
                : {
                    reminder: {
                      kind: patch.reminder.kind as NonNullable<
                        TaskResource['reminder']
                      >['kind'],
                      ...(typeof patch.reminder.offset_minutes === 'number'
                        ? { offset_minutes: patch.reminder.offset_minutes }
                        : {}),
                      ...(typeof patch.reminder.time === 'string'
                        ? { time: patch.reminder.time }
                        : {}),
                    },
                  }
              : {}),
            ...(patch.follow !== undefined
              ? patch.follow.kind === 'none'
                ? { follow: undefined }
                : {
                    follow: {
                      kind: patch.follow.kind,
                      ...(typeof patch.follow.event_id === 'string'
                        ? { event_id: patch.follow.event_id }
                        : {}),
                      ...(typeof patch.follow.contact_id === 'string'
                        ? { contact_id: patch.follow.contact_id }
                        : {}),
                      ...(typeof patch.follow.show_days_before === 'number'
                        ? { show_days_before: patch.follow.show_days_before }
                        : {}),
                      ...(latest.follow?.target_title
                        ? { target_title: latest.follow.target_title }
                        : {}),
                    },
                  }
              : {}),
            ...optimisticExtra,
          };
          recordLatestTask(nextLocal);
        } else if (res.status === 'error') {
          reportNotice(res.message, true);
        }
      });
    },
    [
      activeTask,
      apiClient,
      enqueueSerialized,
      isOffline,
      queryClient,
      queueEngine,
      recordLatestTask,
      recordPendingDraftEdit,
      reportNotice,
      stagingStore,
      timezone,
      updateDraftState,
    ],
  );

  const flushTitleSave = useCallback(
    async (explicitValue?: string, explicitTask?: TaskResource) => {
      if (titleTimerRef.current) {
        clearTimeout(titleTimerRef.current);
        titleTimerRef.current = null;
      }
      const pending = pendingTitleEditRef.current;
      pendingTitleEditRef.current = null;
      const target = explicitTask ?? pending?.task ?? activeTask;
      if (!target) return;
      const trimmed = (
        explicitValue ??
        pending?.title ??
        titleDraftRef.current
      ).trim();

      if (target.id === '__draft__') {
        if (deferDraftCreate) {
          return;
        }
        if (draftMaterializingRef.current) {
          if (trimmed) {
            recordPendingDraftEdit((d) => {
              d.title = trimmed;
            });
          }
          return;
        }
        if (trimmed) {
          await commitDraftTask(trimmed);
        }
        return;
      }

      const lastSaved =
        lastSavedTitleByIdRef.current.get(target.id) ?? target.title;
      if (!trimmed) {
        if (target.id === activeTask?.id) {
          setTitleDraft(lastSaved);
        }
        return;
      }
      if (trimmed === lastSaved) {
        return;
      }
      lastSavedTitleByIdRef.current.set(target.id, trimmed);
      await runScalarPatch(
        { title: trimmed },
        `Rename "${trimmed}"`,
        undefined,
        target,
      );
    },
    [activeTask, commitDraftTask, deferDraftCreate, recordPendingDraftEdit, runScalarPatch],
  );

  // Register synchronous flush for host Modal `onRequestClose` (Android Back), task switch, and unmount (S7)
  const flushTitleSaveRef = useRef(flushTitleSave);
  useEffect(() => {
    flushTitleSaveRef.current = flushTitleSave;
  }, [flushTitleSave]);

  useEffect(() => {
    const pending = pendingTitleEditRef.current;
    if (pending && rootTargetId && pending.task.id !== rootTargetId) {
      void flushTitleSaveRef.current();
    }
  }, [rootTargetId]);

  useEffect(() => {
    if (!onRegisterFlush) return;
    const trigger = () => {
      void flushTitleSaveRef.current();
    };
    onRegisterFlush(trigger);
    return () => {
      onRegisterFlush(null);
    };
  }, [onRegisterFlush]);

  useEffect(() => {
    return () => {
      if (titleTimerRef.current) {
        clearTimeout(titleTimerRef.current);
        titleTimerRef.current = null;
      }
      if (pendingTitleEditRef.current) {
        void flushTitleSaveRef.current();
      }
    };
  }, []);

  const handleTitleChange = useCallback(
    (next: string) => {
      titleDraftRef.current = next;
      setTitleDraft(next);
      if (titleTimerRef.current) {
        clearTimeout(titleTimerRef.current);
        titleTimerRef.current = null;
      }
      if (!activeTask) return;
      if (activeTask.id === '__draft__') {
        if (draftMaterializingRef.current) {
          recordPendingDraftEdit((d) => {
            d.title = next.trim();
          });
        } else if (deferDraftCreate) {
          updateDraftState((prev) => {
            const nextDraft: TasksQuickAddExpandDraft = {
              ...prev,
              title: next,
            };
            return {
              ...nextDraft,
              rawInput: buildQuickAddRawInputFromDraft(nextDraft),
            };
          });
        }
        return;
      }
      const capturedTask = latestTaskByIdRef.current.get(activeTask.id) ?? activeTask;
      pendingTitleEditRef.current = { task: capturedTask, title: next };
      titleTimerRef.current = setTimeout(() => {
        void flushTitleSave(next, capturedTask);
      }, TITLE_AUTOSAVE_DEBOUNCE_MS);
      if (
        typeof titleTimerRef.current === 'object' &&
        titleTimerRef.current !== null &&
        'unref' in titleTimerRef.current
      ) {
        (titleTimerRef.current as { unref?: () => void }).unref?.();
      }
    },
    [activeTask, deferDraftCreate, flushTitleSave, recordPendingDraftEdit, updateDraftState],
  );

  const saveDescription = useCallback(
    async (nextMarkdown: string, ifMatchOverride?: string | null) => {
      if (!activeTask) return;
      setDescriptionDraft(nextMarkdown);
      if (activeTask.id === '__draft__') {
        if (draftMaterializingRef.current) {
          recordPendingDraftEdit((d) => {
            d.description = nextMarkdown;
          });
        } else {
          updateDraftState((prev) => ({
            ...prev,
            description: nextMarkdown,
          }));
        }
        return;
      }
      const target = activeTask;
      await enqueueSerialized(target, async (latest) => {
        const lastSaved =
          lastSavedDescriptionByIdRef.current.get(latest.id) ?? latest.description ?? '';
        if (nextMarkdown === lastSaved && ifMatchOverride === undefined) {
          return;
        }
        const res = await executeTaskDescriptionUpdate({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: latest,
          description: nextMarkdown,
          baseDescription: lastSaved,
          ifMatchOverride,
          timezone,
          queryClient,
        });
        if (res.status === 'sent') {
          recordLatestTask(res.data);
          setDescriptionDraft(res.data.description);
        } else if (res.status === 'queued') {
          recordLatestTask({ ...latest, description: nextMarkdown });
        } else if (res.status === 'conflict') {
          setActiveConflict({
            taskId: latest.id,
            localDescription: nextMarkdown,
            serverDescription: res.serverDescription,
            serverEtag: res.serverEtag,
            pendingChangeId: null,
          });
          setConflictModalVisible(true);
        } else if (res.status === 'error') {
          reportNotice(res.message, true);
        }
      });
    },
    [
      activeTask,
      apiClient,
      enqueueSerialized,
      isOffline,
      queryClient,
      queueEngine,
      recordLatestTask,
      recordPendingDraftEdit,
      reportNotice,
      stagingStore,
      timezone,
      updateDraftState,
    ],
  );

  const handleToggleComplete = useCallback(
    async (target: TaskResource) => {
      if (target.id === '__draft__') return;
      const currentlyDoneInitial = isTaskEffectivelyDone(target, today);
      if (currentlyDoneInitial) {
        void Haptics.selectionAsync().catch(() => undefined);
      } else {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(
          () => undefined,
        );
      }
      const nowIso = (explicitNow ? explicitNow() : new Date()).toISOString();
      const shouldOptimisticallyToggle =
        isOffline || currentlyDoneInitial || (!target.has_recurrence && !target.follow);
      const optimisticToggled: TaskResource = currentlyDoneInitial
        ? { ...target, completed_at: undefined }
        : { ...target, completed_at: nowIso };
      const applyLocal = (nextTask: TaskResource) => {
        if (nextTask.id === activeTask?.id) {
          setLocalTaskOverride((prev) => ({
            ...nextTask,
            subtasks:
              nextTask.subtasks ??
              (prev?.id === nextTask.id ? prev.subtasks : activeTask?.subtasks),
          }));
        } else {
          setLocalTaskOverride((prev) => {
            const base = prev ?? activeTask;
            if (!base?.subtasks) return prev;
            return {
              ...base,
              subtasks: base.subtasks.map((s) =>
                s.id === nextTask.id ? nextTask : s,
              ),
            };
          });
        }
      };

      // Optimistic immediate toggle so checkbox & TaskCheckMotion animate instantly
      if (shouldOptimisticallyToggle) {
        applyLocal(optimisticToggled);
      }

      await enqueueSerialized(target, async (latest) => {
        const currentlyDone = isTaskEffectivelyDone(latest, today);
        if (currentlyDone) {
          const res = await executeTaskUncomplete({
            apiClient,
            queueEngine,
            stagingStore,
            isOffline,
            task: latest,
            timezone,
            queryClient,
          });
          if (res.status === 'sent' && res.data) {
            if (latest.id === activeTask?.id) {
              applyUpdatedTask(res.data);
            } else {
              latestTaskByIdRef.current.set(latest.id, res.data);
              applyLocal(res.data);
            }
          } else if (res.status === 'queued') {
            const nextSub: TaskResource = { ...latest, completed_at: undefined };
            if (latest.id === activeTask?.id) {
              applyUpdatedTask(nextSub);
            } else {
              latestTaskByIdRef.current.set(latest.id, nextSub);
              applyLocal(nextSub);
            }
          } else if (res.status === 'error') {
            applyLocal(latest);
            reportNotice(res.message, true);
          }
        } else {
          const res = await executeTaskComplete({
            apiClient,
            queueEngine,
            stagingStore,
            isOffline,
            task: latest,
            timezone,
            nowIso,
            queryClient,
          });
          if (res.status === 'sent' && res.data) {
            const { cascaded_subtask_ids: _ignored, ...clean } = res.data;
            if (latest.id === activeTask?.id) {
              applyUpdatedTask(clean);
            } else {
              latestTaskByIdRef.current.set(latest.id, clean);
              applyLocal(clean);
            }
          } else if (res.status === 'queued') {
            const nextSub: TaskResource = { ...latest, completed_at: nowIso };
            if (latest.id === activeTask?.id) {
              applyUpdatedTask(nextSub);
            } else {
              latestTaskByIdRef.current.set(latest.id, nextSub);
              applyLocal(nextSub);
            }
          } else if (res.status === 'error') {
            applyLocal(latest);
            reportNotice(res.message, true);
          }
        }
      });
    },
    [
      activeTask,
      apiClient,
      applyUpdatedTask,
      enqueueSerialized,
      explicitNow,
      isOffline,
      queryClient,
      queueEngine,
      reportNotice,
      stagingStore,
      timezone,
      today,
    ],
  );

  const handleMoveStage = useCallback(
    async (stage: TaskColumnResource) => {
      if (!activeTask || activeTask.parent_id || stage.id === activeTask.column_id) {
        return;
      }
      if (activeTask.id === '__draft__') {
        if (draftMaterializingRef.current) {
          recordPendingDraftEdit((d) => {
            d.stageId = stage.id;
          });
        } else {
          updateDraftState((prev) => ({ ...prev, stageId: stage.id }));
        }
        return;
      }
      void Haptics.selectionAsync().catch(() => undefined);
      await enqueueSerialized(activeTask, async (latest) => {
        if (stage.id === latest.column_id) return;
        const currentStage = stages.find((s) => s.id === latest.column_id);
        const res = await executeTaskMove({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: latest,
          columnId: stage.id,
          movesIntoDone: stage.role === 'done',
          movesOutOfDone: currentStage?.role === 'done' && stage.role !== 'done',
          timezone,
          nowIso: (explicitNow ? explicitNow() : new Date()).toISOString(),
          queryClient,
        });
        if (res.status === 'sent' && res.data) {
          const { cascaded_subtask_ids: _ignored, ...clean } = res.data;
          applyUpdatedTask(clean);
        } else if (res.status === 'queued') {
          applyUpdatedTask({
            ...latest,
            column_id: stage.id,
            ...(stage.role === 'done' && !latest.completed_at
              ? { completed_at: (explicitNow ? explicitNow() : new Date()).toISOString() }
              : {}),
          });
        } else if (res.status === 'error') {
          reportNotice(res.message, true);
        }
      });
    },
    [
      activeTask,
      apiClient,
      applyUpdatedTask,
      enqueueSerialized,
      explicitNow,
      isOffline,
      queryClient,
      queueEngine,
      recordPendingDraftEdit,
      reportNotice,
      stages,
      stagingStore,
      timezone,
      updateDraftState,
    ],
  );

  const handleChangeTags = useCallback(
    async (nextTags: string[]) => {
      if (!activeTask) return;
      const normalizedNext = normalizeTagList(nextTags);
      if (activeTask.id === '__draft__') {
        if (draftMaterializingRef.current) {
          recordPendingDraftEdit((d) => {
            d.tags = normalizedNext;
          });
        } else {
          updateDraftState((prev) => {
            const nextDraft: TasksQuickAddExpandDraft = {
              ...prev,
              tags: normalizedNext,
            };
            return {
              ...nextDraft,
              rawInput: buildQuickAddRawInputFromDraft(nextDraft),
            };
          });
        }
        return;
      }
      await enqueueSerialized(activeTask, async (latest) => {
        const prevSet = new Set(normalizeTagList(latest.tags));
        const nextSet = new Set(normalizedNext);
        const add = normalizedNext.filter((t) => !prevSet.has(t));
        const remove = [...prevSet].filter((t) => !nextSet.has(t));
        if (add.length === 0 && remove.length === 0) return;

        const res = await executeTaskListOps({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: latest,
          tags: {
            ...(add.length > 0 ? { add } : {}),
            ...(remove.length > 0 ? { remove } : {}),
          },
          timezone,
          displayLabel: `Update tags on "${latest.title}"`,
          queryClient,
        });
        if (res.status === 'sent' && res.data) {
          applyUpdatedTask(res.data);
        } else if (res.status === 'queued') {
          applyUpdatedTask({ ...latest, tags: normalizedNext });
        } else if (res.status === 'error') {
          reportNotice(res.message, true);
        }
      });
    },
    [
      activeTask,
      apiClient,
      applyUpdatedTask,
      enqueueSerialized,
      isOffline,
      queryClient,
      queueEngine,
      recordPendingDraftEdit,
      reportNotice,
      stagingStore,
      timezone,
      updateDraftState,
    ],
  );

  const handleAddWaitingOn = useCallback(
    async (
      item: TaskWaitingOnInputPayload,
      optimisticMeta?: Partial<TaskWaitingOnResource>,
    ): Promise<string | null> => {
      if (!activeTask || activeTask.id === '__draft__') return null;
      const key = `${item.kind}:${item.kind === 'tag' ? (item.target_id ?? '').toLowerCase() : (item.target_id ?? item.label ?? '')}`;
      const metaMap = optimisticMeta ? new Map([[key, optimisticMeta]]) : undefined;
      return enqueueSerialized(activeTask, async (latest) => {
        const res = await executeTaskListOps({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: latest,
          waitingOn: { add: [item] },
          optimisticWaitingMeta: metaMap,
          timezone,
          displayLabel: `Update Waiting On for "${latest.title}"`,
          queryClient,
        });
        if (res.status === 'sent' && res.data) {
          applyUpdatedTask(res.data);
          return null;
        }
        if (res.status === 'queued') {
          const added: TaskWaitingOnResource = {
            kind: item.kind,
            target_id: item.target_id ?? item.label ?? '',
            label: optimisticMeta?.label ?? item.label ?? item.target_id ?? '',
            status: 'live',
            ...(optimisticMeta?.task_ref ? { task_ref: optimisticMeta.task_ref } : {}),
          };
          applyUpdatedTask({
            ...latest,
            is_blocked: true,
            waiting_on: [...(latest.waiting_on ?? []), added],
          });
          return null;
        }
        if (res.status === 'error') {
          reportNotice(res.message, true);
          return res.message;
        }
        return null;
      });
    },
    [
      activeTask,
      apiClient,
      applyUpdatedTask,
      enqueueSerialized,
      isOffline,
      queryClient,
      queueEngine,
      reportNotice,
      stagingStore,
      timezone,
    ],
  );

  const handleRemoveWaitingOn = useCallback(
    async (existing: TaskWaitingOnResource) => {
      if (!activeTask || activeTask.id === '__draft__') return;
      await enqueueSerialized(activeTask, async (latest) => {
        const res = await executeTaskListOps({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: latest,
          waitingOn: {
            remove: [
              existing.kind === 'text'
                ? { kind: 'text', target_id: existing.target_id, label: existing.label }
                : { kind: existing.kind, target_id: existing.target_id },
            ],
          },
          timezone,
          displayLabel: `Remove blocker on "${latest.title}"`,
          queryClient,
        });
        if (res.status === 'sent' && res.data) {
          applyUpdatedTask(res.data);
        } else if (res.status === 'queued') {
          const nextList = (latest.waiting_on ?? []).filter(
            (w) => !(w.kind === existing.kind && w.target_id === existing.target_id),
          );
          applyUpdatedTask({
            ...latest,
            is_blocked: nextList.length > 0,
            waiting_on: nextList,
          });
        } else if (res.status === 'error') {
          reportNotice(res.message, true);
        }
      });
    },
    [
      activeTask,
      apiClient,
      applyUpdatedTask,
      enqueueSerialized,
      isOffline,
      queryClient,
      queueEngine,
      reportNotice,
      stagingStore,
      timezone,
    ],
  );

  const handleDismissDeletedBlocker = useCallback(
    async (targetId: string) => {
      if (!activeTask || activeTask.id === '__draft__') return;
      await enqueueSerialized(activeTask, async (latest) => {
        const res = await executeTaskDismissDeletedBlocker({
          apiClient,
          isOffline,
          task: latest,
          targetId,
          queryClient,
        });
        if (res.status === 'sent' && res.data) {
          applyUpdatedTask(res.data);
        } else if (res.status === 'offline_blocked' || res.status === 'error') {
          reportNotice(res.message, true);
        }
      });
    },
    [
      activeTask,
      apiClient,
      applyUpdatedTask,
      enqueueSerialized,
      isOffline,
      queryClient,
      reportNotice,
    ],
  );

  const handleAddLink = useCallback(
    async (
      link: TaskLinkInputPayload,
      optimisticMeta?: Partial<TaskLinkResource>,
    ) => {
      if (!activeTask || activeTask.id === '__draft__') return;
      const key = `${link.kind}:${link.target_id}`;
      const metaMap = optimisticMeta ? new Map([[key, optimisticMeta]]) : undefined;
      await enqueueSerialized(activeTask, async (latest) => {
        const res = await executeTaskListOps({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: latest,
          links: { add: [link] },
          optimisticLinkMeta: metaMap,
          timezone,
          displayLabel: `Add link to "${latest.title}"`,
          queryClient,
        });
        if (res.status === 'sent' && res.data) {
          applyUpdatedTask(res.data);
        } else if (res.status === 'queued') {
          const added: TaskLinkResource = {
            kind: link.kind,
            target_id: link.target_id,
            title: optimisticMeta?.title ?? link.target_id,
            status: 'live',
            ...(optimisticMeta?.task_ref ? { task_ref: optimisticMeta.task_ref } : {}),
          };
          applyUpdatedTask({
            ...latest,
            links: [...(latest.links ?? []), added],
          });
        } else if (res.status === 'error') {
          reportNotice(res.message, true);
        }
      });
    },
    [
      activeTask,
      apiClient,
      applyUpdatedTask,
      enqueueSerialized,
      isOffline,
      queryClient,
      queueEngine,
      reportNotice,
      stagingStore,
      timezone,
    ],
  );

  const handleRemoveLink = useCallback(
    async (link: TaskLinkResource) => {
      if (!activeTask || activeTask.id === '__draft__') return;
      await enqueueSerialized(activeTask, async (latest) => {
        const res = await executeTaskListOps({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: latest,
          links: { remove: [{ kind: link.kind, target_id: link.target_id }] },
          timezone,
          displayLabel: `Remove link from "${latest.title}"`,
          queryClient,
        });
        if (res.status === 'sent' && res.data) {
          applyUpdatedTask(res.data);
        } else if (res.status === 'queued') {
          applyUpdatedTask({
            ...latest,
            links: (latest.links ?? []).filter(
              (l) => !(l.kind === link.kind && l.target_id === link.target_id),
            ),
          });
        } else if (res.status === 'error') {
          reportNotice(res.message, true);
        }
      });
    },
    [
      activeTask,
      apiClient,
      applyUpdatedTask,
      enqueueSerialized,
      isOffline,
      queryClient,
      queueEngine,
      reportNotice,
      stagingStore,
      timezone,
    ],
  );

  const handlePressEmailBlocker = useCallback(
    (blocker: TaskWaitingOnResource) => {
      if (onOpenLink) {
        const link: TaskLinkResource = {
          kind: 'email',
          target_id: blocker.target_id,
          title: blocker.label || blocker.target_id,
          status: blocker.status,
          ...(blocker.account_id ? { account_id: blocker.account_id } : {}),
          ...(blocker.thread_id ? { thread_id: blocker.thread_id } : {}),
        };
        void onOpenLink(link);
        return;
      }
      openInAppLink(`outpost-item://email/${encodeURIComponent(blocker.target_id)}`, {
        label: blocker.label || blocker.target_id,
      });
    },
    [onOpenLink],
  );

  const handleSubtaskLayoutHeight = useCallback((id: string, height: number) => {
    subtaskHeightsRef.current.set(id, height);
  }, []);

  const handleSubtaskDragStart = useCallback((subId: string) => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
    setLiftedSubtaskId(subId);
    subtaskDropTargetRef.current = null;
    setSubtaskDropTarget(null);
  }, []);

  const handleSubtaskDragUpdate = useCallback(
    (subId: string, translationY: number) => {
      const list = (activeTask?.subtasks ?? []).filter(
        (s) => !s.deleted_at && (activeTask?.archived_at ? true : !s.archived_at),
      );
      const target = resolveSubtaskDropTarget(
        subId,
        translationY,
        list,
        subtaskHeightsRef.current,
      );
      const prev = subtaskDropTargetRef.current;
      if (
        prev?.indicatorTaskId === target?.indicatorTaskId &&
        prev?.indicatorEdge === target?.indicatorEdge &&
        prev?.beforeId === target?.beforeId &&
        prev?.afterId === target?.afterId
      ) {
        return;
      }
      subtaskDropTargetRef.current = target;
      setSubtaskDropTarget(target);
    },
    [activeTask],
  );

  const handleSubtaskDragCancel = useCallback(() => {
    setLiftedSubtaskId(null);
    subtaskDropTargetRef.current = null;
    setSubtaskDropTarget(null);
  }, []);

  const handleSubtaskDragEnd = useCallback(
    (subId: string, translationY: number) => {
      const list = (activeTask?.subtasks ?? []).filter(
        (s) => !s.deleted_at && (activeTask?.archived_at ? true : !s.archived_at),
      );
      const drop =
        subtaskDropTargetRef.current ??
        resolveSubtaskDropTarget(
          subId,
          translationY,
          list,
          subtaskHeightsRef.current,
        );
      setLiftedSubtaskId(null);
      subtaskDropTargetRef.current = null;
      setSubtaskDropTarget(null);

      if (!drop || !activeTask || activeTask.id === '__draft__') {
        return;
      }
      const draggedSub = list.find((s) => s.id === subId);
      if (!draggedSub) {
        return;
      }

      const previousSubtasks = activeTask.subtasks ?? [];
      const reorderedSubtasks = optimisticallyMoveTaskInList(previousSubtasks, {
        taskId: subId,
        beforeId: drop.beforeId,
        afterId: drop.afterId,
      });
      setLocalTaskOverride((prev) => {
        const base = prev ?? activeTask;
        return { ...base, subtasks: reorderedSubtasks };
      });
      void Haptics.selectionAsync().catch(() => undefined);

      void enqueueSerialized(draggedSub, async (latest) => {
        const res = await executeTaskMove({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: latest,
          beforeId: drop.beforeId,
          afterId: drop.afterId,
          timezone,
          queryClient,
        });
        if (res.status === 'sent' && res.data) {
          const { cascaded_subtask_ids: _ignored, ...clean } = res.data;
          latestTaskByIdRef.current.set(clean.id, clean);
          setLocalTaskOverride((prev) => {
            const base = prev ?? activeTask;
            if (!base.subtasks) return prev;
            return {
              ...base,
              subtasks: base.subtasks.map((s) => (s.id === clean.id ? clean : s)),
            };
          });
        } else if (res.status === 'error') {
          setLocalTaskOverride((prev) => {
            const base = prev ?? activeTask;
            return { ...base, subtasks: previousSubtasks };
          });
          reportNotice(res.message, true);
        }
      });
    },
    [
      activeTask,
      apiClient,
      enqueueSerialized,
      isOffline,
      queryClient,
      queueEngine,
      reportNotice,
      stagingStore,
      timezone,
    ],
  );

  const handleOpenLinkTarget = useCallback(
    async (link: TaskLinkResource) => {
      if (!activeTask) return;
      let resolvedLink = link;
      if (!isOffline && apiClient && activeTask.id !== '__draft__') {
        const res = await executeTaskResolveLink({
          apiClient,
          isOffline,
          taskId: activeTask.id,
          kind: link.kind,
          targetId: link.target_id,
          queryClient,
        });
        if (res.status === 'sent' && res.data) {
          resolvedLink = res.data.link;
          if (res.data.link.status === 'deleted') {
            reportNotice('This linked item was deleted.');
            return;
          }
        }
      }
      if (resolvedLink.kind === 'task') {
        void flushTitleSave();
        setNavStack((prev) => [...prev, resolvedLink.task_ref || resolvedLink.target_id]);
        return;
      }
      await onOpenLink?.(resolvedLink);
    },
    [activeTask, apiClient, flushTitleSave, isOffline, onOpenLink, queryClient, reportNotice],
  );

  const handleAddSubtask = useCallback(() => {
    if (!activeTask || activeTask.parent_id || activeTask.id === '__draft__') return;
    const trimmed = newSubtaskTitle.trim();
    if (!trimmed) return;
    const parentTask = activeTask;
    const parentTaskId = parentTask.id;
    // Clear immediately so the always-editable input stays focused and ready for the next subtask.
    setNewSubtaskTitle('');
    const createdAtIso = (explicitNow ? explicitNow() : new Date()).toISOString();
    const handleSubtaskError = (reason: string) => {
      if (!subtaskMountedRef.current) {
        return;
      }
      reportNotice(`Could not add "${trimmed}": ${reason}`, true);
      if (activeTaskIdRef.current === parentTaskId) {
        setNewSubtaskTitle((prev) => (prev === '' ? trimmed : prev));
      }
    };
    subtaskCreateChainRef.current = subtaskCreateChainRef.current
      .then(async () => {
        const res = await executeTaskCreate({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          title: trimmed,
          parentId: parentTaskId,
          timezone,
          nowIso: createdAtIso,
          queryClient,
        });
        if (!subtaskMountedRef.current) {
          return;
        }
        if ((res.status === 'sent' || res.status === 'queued') && res.data) {
          if (activeTaskIdRef.current !== parentTaskId) {
            return;
          }
          const createdSubtask = res.data;
          setLocalTaskOverride((prev) => {
            const base = prev && prev.id === parentTaskId ? prev : parentTask;
            const existing = base.subtasks ?? [];
            if (existing.some((s) => s.id === createdSubtask.id)) {
              return base;
            }
            return { ...base, subtasks: [...existing, createdSubtask] };
          });
        } else if (res.status === 'error' || res.status === 'offline_blocked') {
          handleSubtaskError(res.message);
        }
      })
      .catch((err) => {
        handleSubtaskError(
          err instanceof Error ? err.message : 'Could not create subtask.',
        );
      });
  }, [
    activeTask,
    apiClient,
    explicitNow,
    isOffline,
    newSubtaskTitle,
    queryClient,
    queueEngine,
    reportNotice,
    stagingStore,
    timezone,
  ]);

  const handlePromoteSubtask = useCallback(async () => {
    if (!activeTask || !activeTask.parent_id) return;
    setBusyFlag(true);
    try {
      const res = await executeTaskMove({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        task: activeTask,
        parentId: '',
        timezone,
        queryClient,
      });
      if (res.status === 'sent' && res.data) {
        const { cascaded_subtask_ids: _ignored, ...clean } = res.data;
        applyUpdatedTask(clean);
        reportNotice(`Promoted ${activeTask.ref} to a task`);
      } else if (res.status === 'queued') {
        setLocalTaskOverride({ ...activeTask, parent_id: undefined, parent_title: undefined });
        reportNotice(`Queued promote · ${activeTask.title}`);
      } else if (res.status === 'error') {
        reportNotice(res.message, true);
      }
    } finally {
      setBusyFlag(false);
    }
  }, [
    activeTask,
    apiClient,
    applyUpdatedTask,
    isOffline,
    queryClient,
    queueEngine,
    reportNotice,
    stagingStore,
    timezone,
  ]);

  const handleStopRepeating = useCallback(async () => {
    if (!activeTask || !activeTask.has_recurrence) return;
    setBusyFlag(true);
    try {
      await enqueueSerialized(activeTask, async (latest) => {
        const res = await executeTaskStopRepeating({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: latest,
          timezone,
          queryClient,
        });
        if (res.status === 'sent' && res.data) {
          applyUpdatedTask(res.data);
          reportNotice(`Stopped repeating ${res.data.ref}`);
        } else if (res.status === 'queued') {
          applyUpdatedTask({ ...latest, has_recurrence: false, recurrence: undefined });
          reportNotice('Queued stop repeating');
        } else if (res.status === 'error') {
          reportNotice(res.message, true);
        }
      });
    } finally {
      setBusyFlag(false);
    }
  }, [
    activeTask,
    apiClient,
    applyUpdatedTask,
    enqueueSerialized,
    isOffline,
    queryClient,
    queueEngine,
    reportNotice,
    stagingStore,
    timezone,
  ]);

  const handleKeepAfterEventDeleted = useCallback(async () => {
    if (!activeTask || !activeTask.follow_event_deleted) return;
    setBusyFlag(true);
    try {
      await enqueueSerialized(activeTask, async (latest) => {
        const res = await executeTaskKeepAfterEventDeleted({
          apiClient,
          isOffline,
          task: latest,
          timezone,
          queryClient,
        });
        if (res.status === 'sent' && res.data) {
          applyUpdatedTask(res.data);
          reportNotice(`Kept ${res.data.ref}`);
        } else if (res.status === 'offline_blocked' || res.status === 'error') {
          reportNotice(res.message, true);
        }
      });
    } finally {
      setBusyFlag(false);
    }
  }, [
    activeTask,
    apiClient,
    applyUpdatedTask,
    enqueueSerialized,
    isOffline,
    queryClient,
    reportNotice,
    timezone,
  ]);

  const handleShowNow = useCallback(async () => {
    if (!activeTask) return;
    setBusyFlag(true);
    try {
      await enqueueSerialized(activeTask, async (latest) => {
        const res = await executeTaskShowNow({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: latest,
          timezone,
          queryClient,
        });
        if (res.status === 'sent' && res.data) {
          applyUpdatedTask(res.data);
          reportNotice(`Moved ${res.data.ref} to Board`);
        } else if (res.status === 'queued') {
          applyUpdatedTask({ ...latest, start_date: undefined });
          reportNotice(`Queued show now · ${latest.title}`);
        } else if (res.status === 'offline_blocked' || res.status === 'error') {
          reportNotice(res.message, true);
        }
      });
    } finally {
      setBusyFlag(false);
    }
  }, [
    activeTask,
    apiClient,
    applyUpdatedTask,
    enqueueSerialized,
    isOffline,
    queryClient,
    queueEngine,
    reportNotice,
    stagingStore,
    timezone,
  ]);

  const handleApplySnooze = useCallback(
    async (dueDate: string, dueTime?: string) => {
      if (!activeTask || activeTask.id === '__draft__') return;
      setSnoozeModalOpen(false);
      setCustomSnoozeOpen(false);
      await enqueueSerialized(activeTask, async (latest) => {
        const res = await executeTaskSnooze({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: latest,
          dueDate,
          dueTime,
          timezone,
          queryClient,
        });
        if (res.status === 'sent' && res.data) {
          applyUpdatedTask(res.data);
          reportNotice(`Snoozed · ${res.data.title}`);
        } else if (res.status === 'queued') {
          applyUpdatedTask({
            ...latest,
            due_date: dueDate,
            ...(dueTime !== undefined ? { due_time: dueTime || undefined } : {}),
          });
          reportNotice(`Queued snooze · ${latest.title}`);
        } else if (res.status === 'error') {
          reportNotice(res.message, true);
        }
      });
    },
    [
      activeTask,
      apiClient,
      applyUpdatedTask,
      enqueueSerialized,
      isOffline,
      queryClient,
      queueEngine,
      reportNotice,
      stagingStore,
      timezone,
    ],
  );

  const handleArchiveToggle = useCallback(async () => {
    if (!activeTask || activeTask.id === '__draft__') return;
    setBusyFlag(true);
    try {
      if (activeTask.archived_at) {
        const res = await executeTaskUnarchive({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: activeTask,
          queryClient,
        });
        if (res.status === 'sent' && res.data) {
          applyUpdatedTask(res.data);
          reportNotice(`Unarchived ${res.data.ref}`);
        } else if (res.status === 'queued') {
          setLocalTaskOverride({ ...activeTask, archived_at: undefined });
          reportNotice(`Queued unarchive · ${activeTask.title}`);
        } else if (res.status === 'error') {
          reportNotice(res.message, true);
        }
      } else {
        const res = await executeTaskArchive({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: activeTask,
          queryClient,
        });
        if (res.status === 'sent' && res.data) {
          applyUpdatedTask(res.data);
          reportNotice(`Archived ${res.data.ref}`);
        } else if (res.status === 'queued') {
          setLocalTaskOverride({
            ...activeTask,
            archived_at: (explicitNow ? explicitNow() : new Date()).toISOString(),
          });
          reportNotice(`Queued archive · ${activeTask.title}`);
        } else if (res.status === 'error') {
          reportNotice(res.message, true);
        }
      }
    } finally {
      setBusyFlag(false);
    }
  }, [
    activeTask,
    apiClient,
    applyUpdatedTask,
    explicitNow,
    isOffline,
    queryClient,
    queueEngine,
    reportNotice,
    stagingStore,
  ]);

  const handleDeleteTask = useCallback(async () => {
    if (!activeTask || activeTask.id === '__draft__') {
      onClose?.();
      return;
    }
    const target = activeTask;
    setBusyFlag(true);
    try {
      const res = await executeTaskDelete({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        task: target,
        queryClient,
      });
      if (res.status === 'sent' || res.status === 'queued') {
        const deleteInfo: TaskDeletedEventInfo = {
          queuedOffline: res.status === 'queued',
          mutationId: res.status === 'queued' ? (res.record?.id ?? null) : null,
        };
        if (!suppressDeleteToast) {
          const runServerRestore = async () => {
            const liveClient = coreRuntime?.apiClient ?? apiClient;
            const liveOffline =
              coreRuntime !== null
                ? coreRuntime.reachability.status === 'offline'
                : isOffline;
            const restoreRes = await executeTaskRestore({
              apiClient: liveClient,
              isOffline: liveOffline,
              task: target,
              skipIfMatch: true,
              queryClient,
            });
            if (restoreRes.status === 'error' || restoreRes.status === 'offline_blocked') {
              showToast({ message: restoreRes.message, tone: 'error' });
            }
          };
          if (deleteInfo.queuedOffline && deleteInfo.mutationId && queueEngine) {
            showOfflineDeleteToast({
              id: `task-delete-${target.id}`,
              title: target.title,
              singularLabel: 'task',
              queueEngine,
              mutationIds: deleteInfo.mutationId,
              onCancelled: () => {
                restoreTasksIntoListCaches(queryClient, [target]);
              },
              onNeedsServerRestore: runServerRestore,
              onUndoError: (err) => {
                showToast({
                  message: err instanceof Error ? err.message : 'Could not undo delete.',
                  tone: 'error',
                });
              },
            });
          } else if (deleteInfo.queuedOffline) {
            showToast({
              id: `task-delete-${target.id}`,
              message: `Removed draft "${target.title}"`,
            });
          } else {
            showTrashToast({
              id: `task-delete-${target.id}`,
              title: target.title,
              singularLabel: 'task',
              onUndo: runServerRestore,
              onUndoError: (err) => {
                showToast({
                  message: err instanceof Error ? err.message : 'Could not restore task.',
                  tone: 'error',
                });
              },
            });
          }
        }
        onTaskDeleted?.(target);
        onTaskDeletedInfo?.(target, deleteInfo);
        if (navStack.length > 0) {
          setNavStack((prev) => prev.slice(0, -1));
        } else {
          onClose?.();
        }
      } else if (res.status === 'error') {
        reportNotice(res.message, true);
      }
    } finally {
      setBusyFlag(false);
    }
  }, [
    activeTask,
    apiClient,
    coreRuntime,
    isOffline,
    navStack.length,
    onClose,
    onTaskDeleted,
    onTaskDeletedInfo,
    queryClient,
    queueEngine,
    reportNotice,
    stagingStore,
    suppressDeleteToast,
  ]);

  // Same-sheet navigation helpers
  const handleNavigateToTask = useCallback(
    (targetIdOrRef: string) => {
      void flushTitleSave();
      setLocalTaskOverride(null);
      setNavStack((prev) => [...prev, targetIdOrRef]);
    },
    [flushTitleSave],
  );

  const handleNavigateToParent = useCallback(() => {
    if (!activeTask?.parent_id) return;
    void flushTitleSave();
    setLocalTaskOverride(null);
    if (navStack.length > 0) {
      setNavStack((prev) => prev.slice(0, -1));
    } else {
      setNavStack([activeTask.parent_id]);
    }
  }, [activeTask, flushTitleSave, navStack.length]);

  const handleCloseSheet = useCallback(() => {
    void flushTitleSave();
    if (embeddedInSheet && swipeSheet && !(isDraftMode && deferDraftCreate)) {
      swipeSheet.dismiss();
      return;
    }
    onClose?.();
  }, [deferDraftCreate, embeddedInSheet, flushTitleSave, isDraftMode, onClose, swipeSheet]);

  const handleBackButtonPress = useCallback(() => {
    if (isDraftMode && deferDraftCreate && onCollapseToQuickAdd) {
      onCollapseToQuickAdd();
      return;
    }
    handleCloseSheet();
  }, [deferDraftCreate, handleCloseSheet, isDraftMode, onCollapseToQuickAdd]);

  const openMarkdownEditor = useCallback(() => {
    // Release native TextInput focus (e.g. title or subtask input) before focusing the
    // CodeMirror WebView so iOS transfers focus cleanly in a single tap without hiding the keyboard.
    titleInputRef.current?.blur();
    liveEditorMarkdownRef.current = descriptionDraft;
    setMarkdownEditorRevision((r) => r + 1);
    setMarkdownEditorOpen(true);
  }, [descriptionDraft]);

  /**
   * Autosaves any edited Markdown whenever the in-tree editor exits via
   * Done, Close (X), Android Back, or `[[` link taps (B2).
   */
  const closeMarkdownEditorAndSave = useCallback(
    async (explicitMarkdown?: string, afterClose?: () => void) => {
      let finalMarkdown = explicitMarkdown;
      if (finalMarkdown === undefined) {
        try {
          finalMarkdown =
            (await markdownSheetRef.current?.flushMarkdown()) ??
            liveEditorMarkdownRef.current;
        } catch {
          finalMarkdown = liveEditorMarkdownRef.current;
        }
      }
      setMarkdownEditorOpen(false);
      if (finalMarkdown !== undefined) {
        await saveDescription(finalMarkdown);
      }
      afterClose?.();
    },
    [saveDescription],
  );

  const closeMarkdownEditorRef = useRef(closeMarkdownEditorAndSave);
  useEffect(() => {
    closeMarkdownEditorRef.current = closeMarkdownEditorAndSave;
  }, [closeMarkdownEditorAndSave]);

  useEffect(() => {
    if (!onRegisterCloseMarkdownEditor) {
      return;
    }
    onRegisterCloseMarkdownEditor(async () => {
      await closeMarkdownEditorRef.current();
    });
    return () => {
      onRegisterCloseMarkdownEditor(null);
    };
  }, [onRegisterCloseMarkdownEditor]);

  useEffect(() => {
    onMarkdownEditorOpenChange?.(markdownEditorOpen);
    if (markdownEditorOpen) {
      markdownSheetRef.current?.focus('end');
    }
  }, [markdownEditorOpen, onMarkdownEditorOpenChange]);

  useEffect(() => {
    if (!markdownEditorOpen) {
      return;
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      void closeMarkdownEditorAndSave();
      return true;
    });
    return () => {
      sub.remove();
    };
  }, [closeMarkdownEditorAndSave, markdownEditorOpen]);

  useEffect(() => {
    if (!onDirtyChange) {
      return;
    }
    const hasUnsavedExistingDraft = !isDraftMode && newSubtaskTitle.trim().length > 0;
    onDirtyChange(hasUnsavedExistingDraft);
  }, [isDraftMode, newSubtaskTitle, onDirtyChange]);

  // Shared mobile Markdown editor host (ADR-0038 / #1213): replaces bespoke TanStack
  // suggestion queries with live on-demand searchNotes, searchTasks, resolveNote, and
  // resolveItemLink backed by createMobileMarkdownEditorHost.
  const markdownHost = useMemo(
    () =>
      createMobileMarkdownEditorHost({
        apiClient: isOffline ? null : apiClient,
        noteId: null,
        notePath: null,
        timezone,
        automaticFileCache: mobileRuntime?.automaticFileCache ?? null,
        instanceUrl:
          coreRuntime?.authSession.state.status === 'signed_in'
            ? coreRuntime.authSession.state.instanceUrl
            : null,
        getAccessToken: coreRuntime
          ? async () => (await coreRuntime.authSession.getAccessToken()) ?? null
          : null,
      }),
    [apiClient, coreRuntime, isOffline, mobileRuntime, timezone],
  );

  // Purely local synchronous fallback suggestions (zero extra network queries) for
  // offline `#tag` (including any already-cached Workspace tags) and cached `[[T-` autocomplete.
  const autocompleteSuggestions = useMemo<MarkdownAutocompleteSuggestions>(() => {
    if (!markdownEditorOpen) {
      return { tasks: [], tags: [] };
    }
    const cachedLists = queryClient.getQueriesData<readonly TaskResource[]>({
      queryKey: TASKS_QUERY_KEYS.listRoot,
    });
    const combinedTasks: TaskResource[] = [...knownTasks];
    for (const [, list] of cachedLists) {
      if (Array.isArray(list)) {
        combinedTasks.push(...list);
      }
    }

    const seenTaskIds = new Set<string>();
    const taskCandidates: TaskWikilinkCandidate[] = [];
    const pushTaskCandidate = (t: TaskResource) => {
      if (t.deleted_at || t.archived_at || seenTaskIds.has(t.id)) {
        return;
      }
      seenTaskIds.add(t.id);
      taskCandidates.push({ id: t.id, ref: t.ref, title: t.title });
    };
    for (const t of combinedTasks) {
      pushTaskCandidate(t);
      for (const sub of t.subtasks ?? []) {
        pushTaskCandidate(sub);
      }
      if (taskCandidates.length >= 60) {
        break;
      }
    }

    const tagCounts = new Map<string, number>();
    const cachedSharedTagQueries = queryClient.getQueriesData<readonly SharedTag[]>({
      queryKey: tagsQueryKeys.all,
    });
    for (const [, sharedList] of cachedSharedTagQueries) {
      if (!Array.isArray(sharedList)) continue;
      for (const shared of sharedList) {
        const normalized = normalizeTagList([shared.path])[0];
        if (normalized) {
          tagCounts.set(
            normalized,
            Math.max(tagCounts.get(normalized) ?? 0, shared.count ?? 1),
          );
        }
      }
    }
    const localTags = normalizeTagList([
      ...(activeTask?.tags ?? []),
      ...combinedTasks.flatMap((t) => t.tags ?? []),
    ]);
    for (const path of localTags) {
      if (!tagCounts.has(path)) {
        tagCounts.set(path, 1);
      }
    }
    const tagSuggestions: TagSuggestion[] = Array.from(tagCounts.entries()).map(
      ([path, count]) => ({ path, count }),
    );

    return {
      tasks: taskCandidates.slice(0, 60),
      tags: tagSuggestions,
    };
  }, [activeTask?.tags, knownTasks, markdownEditorOpen, queryClient]);

  // Snooze presets
  const snoozePresets = useMemo(
    () =>
      activeTask
        ? buildTaskSnoozePresets({
            today,
            now: explicitNow ? explicitNow() : new Date(),
            timezone,
            timeFormat: dateTimePrefs?.timeFormat ?? '12h',
            dateFormat: dateTimePrefs?.dateFormat,
            taskDueDate: activeTask.due_date,
            taskDueTime: activeTask.due_time,
          })
        : [],
    [
      activeTask,
      dateTimePrefs?.dateFormat,
      dateTimePrefs?.timeFormat,
      explicitNow,
      timezone,
      today,
    ],
  );

  // Flat Architectural / Phone hairline-divided section wrapper
  const renderSection = (content: React.ReactNode, key: string, sectionTestID?: string) => (
    <View
      key={key}
      testID={sectionTestID}
      style={[
        styles.flatSection,
        {
          paddingVertical: spacing.md,
        },
      ]}
    >
      {content}
    </View>
  );

  if (!activeTask) {
    return (
      <View
        testID={testID}
        style={[
          styles.loadingContainer,
          {
            backgroundColor: colors.bgCanvas,
          },
        ]}
      >
        {detailQuery.isLoading ? (
          <>
            <ActivityIndicator color={colors.accent} />
            <Text style={[typography.secondary, { color: colors.textSecondary }]}>
              Loading task…
            </Text>
          </>
        ) : (
          <Text style={[typography.secondary, { color: colors.textMuted }]}>
            Task not found.
          </Text>
        )}
      </View>
    );
  }

  const isDone = isTaskEffectivelyDone(activeTask, today);
  const isArchivedOrDeleted = Boolean(activeTask.archived_at || activeTask.deleted_at);
  const readOnlyFields = isArchivedOrDeleted || Boolean(activeConflict);
  const dueLabel = formatTaskDueLabel(
    activeTask.due_date,
    activeTask.due_time,
    today,
    dateTimePrefs,
  );
  const activeSubtasks = (activeTask.subtasks ?? []).filter(
    (s) => !s.deleted_at && (activeTask.archived_at ? true : !s.archived_at),
  );
  const subtaskProgress = getSubtaskProgress({ subtasks: activeSubtasks }, today);

  // Reminder select state
  const hasDueDate = Boolean(activeTask.due_date);
  const hasDueTime = Boolean(activeTask.due_date && activeTask.due_time);
  const defaultDateHHMM = reminderDefaults.dateTime || '09:00';
  const defaultDateTimeLabel = formatTaskClockTime(defaultDateHHMM, dateTimePrefs);
  const dateReminderOptions: readonly {
    readonly value: DateReminderPreset;
    readonly label: string;
  }[] = [
    { value: 'none', label: 'No reminder' },
    { value: 'on_day', label: `On the day at ${defaultDateTimeLabel}` },
    { value: 'day_before', label: `The day before at ${defaultDateTimeLabel}` },
  ];
  const currentReminderValue: ReminderSelectValue = hasDueDate
    ? reminderToSelectValue(activeTask.reminder, hasDueTime, defaultDateHHMM)
    : 'none';
  const activeReminderOptions = hasDueTime
    ? TIMED_REMINDER_PRESETS
    : dateReminderOptions;
  const currentReminderLabel =
    currentReminderValue === 'custom' && activeTask.reminder
      ? formatCustomReminderLabel(activeTask.reminder, dateTimePrefs)
      : (activeReminderOptions.find((o) => o.value === currentReminderValue)?.label ??
        'No reminder');

  // Upcoming / Returning Show Now note
  const showNowNoteLabel =
    activeTask.completed_at && activeTask.return_date && activeTask.return_date > today
      ? `Back ${formatTaskShortDate(activeTask.return_date, today, dateTimePrefs)}`
      : activeTask.start_date && activeTask.start_date > today && !activeTask.completed_at
        ? `In Upcoming until ${formatTaskShortDate(activeTask.start_date, today, dateTimePrefs)}`
        : null;

  const showNowFooter = showNowNoteLabel ? (
    <View testID="task-detail-show-now-bar" style={styles.showNowBar}>
      <Text style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}>
        {showNowNoteLabel}
      </Text>
      <Pressable
        testID="task-detail-show-now-button"
        disabled={busyFlag || readOnlyFields}
        onPress={() => void handleShowNow()}
        accessibilityRole="button"
        accessibilityLabel="Show now"
        style={({ pressed }) => [
          styles.smallActionBtn,
          {
            borderRadius: controlRadius,
            borderColor: colors.borderHairline,
            backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
          },
        ]}
      >
        <Text style={[typography.caption, { color: colors.accentText }]}>Show now</Text>
      </Pressable>
    </View>
  ) : null;

  const recurrenceSupportsLeadDays =
    activeTask.recurrence?.frequency === 'monthly' ||
    activeTask.recurrence?.frequency === 'yearly';
  const hasRecurrenceLeadDays =
    recurrenceSupportsLeadDays &&
    activeTask.recurrence?.show_days_before_due !== undefined;

  const parentBreadcrumbLabel = parentTask
    ? `${parentTask.ref} · ${parentTask.title}`
    : activeTask.parent_title || 'Parent task';

  const containerSurfaceStyle =
    effectiveSurface === 'flat'
      ? {
          backgroundColor: colors.bgCanvas,
          borderColor: colors.borderStrong,
          borderRadius: 0,
        }
      : {
          backgroundColor: colors.bgCanvas,
          borderColor: 'transparent',
          borderRadius: 0,
        };

  const applyPhoneSafeArea = presentation === 'sheet' && layout.isPhone && !embeddedInSheet;
  // When presented as an in-shell phone view inside AppShell, AppShell already consumes
  // top/bottom insets (and sideways-strip left/right insets). When hosted inside a
  // `SwipeDismissSheet` (`embeddedInSheet`), the sheet owns left/right/bottom insets.
  const phoneSheetTopInset = applyPhoneSafeArea && !inAppShell ? insets.top : 0;
  const phoneSheetBottomInset = applyPhoneSafeArea && !inAppShell ? insets.bottom : 0;
  const phoneSheetLeftInset =
    applyPhoneSafeArea && !(inAppShell && layout.navigationMode === 'sideways-strip')
      ? insets.left
      : 0;
  const phoneSheetRightInset =
    applyPhoneSafeArea && !(inAppShell && layout.navigationMode === 'sideways-strip')
      ? insets.right
      : 0;

  return (
    <View style={styles.keyboardRoot}>
      <View
        testID={testID}
        style={[
          styles.root,
          containerSurfaceStyle,
          applyPhoneSafeArea && {
            paddingLeft: phoneSheetLeftInset,
            paddingRight: phoneSheetRightInset,
          },
          presentation === 'panel' && {
            borderLeftWidth: 1,
            borderWidth: 0,
          },
        ]}
      >
        {/* Top bar: permanent T- ID, actions, close (NO Save button!) */}
        <View
          testID={`task-detail-surface-${effectiveSurface}`}
          style={[
            styles.topBar,
            {
              backgroundColor: colors.bgCanvas,
              borderBottomColor:
                effectiveSurface === 'flat'
                  ? colors.borderStrong
                  : colors.borderHairline,
              paddingTop: applyPhoneSafeArea
                ? Math.max(spacing.sm, phoneSheetTopInset)
                : spacing.sm,
              paddingHorizontal: activeMetrics.contentPaddingHorizontal,
            },
          ]}
        >
          <View style={styles.topBarLeft}>
            {presentation === 'sheet' && (onClose || onCollapseToQuickAdd) ? (
              <Pressable
                testID="task-detail-back-button"
                onPress={handleBackButtonPress}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel={
                  isDraftMode && deferDraftCreate && onCollapseToQuickAdd
                    ? 'Back to quick add'
                    : 'Close task'
                }
                style={styles.iconBtn}
              >
                <ArrowLeft size={19} color={colors.textPrimary} strokeWidth={2} />
              </Pressable>
            ) : null}
            <View
              testID="task-detail-ref-badge"
              style={[
                styles.refBadge,
                {
                  borderRadius: chipRadius,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgSubtle,
                },
              ]}
            >
              <Text
                testID="task-detail-ref"
                style={[typography.monoSmall, styles.tabular, { color: colors.textMuted }]}
              >
                {activeTask.ref}
              </Text>
            </View>
            {isOffline ? (
              <Text style={[typography.micro, { color: colors.statusWarn }]}>
                Offline
              </Text>
            ) : null}
          </View>

          <View style={styles.topBarRight}>
            {isDraftMode && deferDraftCreate ? (
              <Pressable
                testID="task-detail-draft-create-button"
                disabled={creatingDraft || !titleDraft.trim()}
                onPress={() => void commitDraftTask(titleDraft)}
                accessibilityRole="button"
                accessibilityLabel="Add task"
                accessibilityState={{
                  disabled: creatingDraft || !titleDraft.trim(),
                }}
                style={({ pressed }) => [
                  styles.draftCreateBtn,
                  {
                    borderRadius: controlRadius,
                    backgroundColor: !titleDraft.trim()
                      ? colors.bgHover
                      : pressed
                        ? colors.accentHover
                        : colors.accent,
                    opacity: !titleDraft.trim() || creatingDraft ? 0.55 : 1,
                  },
                ]}
              >
                {creatingDraft ? (
                  <ActivityIndicator size="small" color={colors.accentFg} />
                ) : (
                  <Text
                    style={[
                      typography.caption,
                      {
                        color: !titleDraft.trim() ? colors.textMuted : colors.accentFg,
                        fontWeight: '600',
                      },
                    ]}
                  >
                    Add task
                  </Text>
                )}
              </Pressable>
            ) : null}

            {!activeTask.deleted_at && !isDraftMode ? (
              <Pressable
                testID="task-detail-archive-button"
                disabled={busyFlag}
                onPress={() => void handleArchiveToggle()}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={
                  activeTask.archived_at ? 'Unarchive task' : 'Archive task'
                }
                style={styles.iconBtn}
              >
                {activeTask.archived_at ? (
                  <ArchiveRestore size={17} color={colors.textSecondary} strokeWidth={2} />
                ) : (
                  <Archive size={17} color={colors.textSecondary} strokeWidth={2} />
                )}
              </Pressable>
            ) : null}

            {!activeTask.deleted_at && !isDraftMode ? (
              <Pressable
                testID="task-detail-delete-button"
                disabled={busyFlag}
                onPress={() => void handleDeleteTask()}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Move to Trash"
                style={styles.iconBtn}
              >
                <Trash2 size={17} color={colors.statusErr} strokeWidth={2} />
              </Pressable>
            ) : null}

            {onClose ? (
              <Pressable
                testID="task-detail-close-button"
                onPress={handleCloseSheet}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Close task detail"
                style={styles.iconBtn}
              >
                <X size={19} color={colors.textSecondary} strokeWidth={2} />
              </Pressable>
            ) : null}
          </View>
        </View>

        {/* Parent breadcrumb when inspecting a Subtask in the same sheet */}
        {activeTask.parent_id ? (
          <Pressable
            testID="task-detail-parent-breadcrumb"
            onPress={handleNavigateToParent}
            accessibilityRole="button"
            accessibilityLabel={`Back to parent task ${parentBreadcrumbLabel}`}
            style={({ pressed }) => [
              styles.breadcrumbBar,
              {
                backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                borderBottomColor: colors.borderHairline,
                paddingHorizontal: activeMetrics.contentPaddingHorizontal,
              },
            ]}
          >
            <ArrowLeft size={14} color={colors.accentText} strokeWidth={2.2} />
            <Text
              numberOfLines={1}
              style={[typography.caption, { color: colors.accentText, flex: 1 }]}
            >
              {parentBreadcrumbLabel}
            </Text>
          </Pressable>
        ) : null}

        {(() => {
          const detailScroll = (
            <KeyboardAwareScrollView
              testID="task-detail-scroll"
              style={styles.scroll}
              bottomOffset={48}
              extraKeyboardSpace={24}
              scrollEnabled={liftedSubtaskId === null}
              bounces={overlayScroll.gesture ? false : undefined}
              overScrollMode={overlayScroll.gesture ? 'never' : undefined}
              scrollEventThrottle={16}
              onScroll={overlayScroll.handleScroll}
              contentContainerStyle={{
                paddingHorizontal: activeMetrics.contentPaddingHorizontal,
                paddingTop: spacing.xs,
                paddingBottom: Math.max(spacing.xxxl, phoneSheetBottomInset + spacing.xl),
                gap: 0,
              }}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
          {/* Archived banner */}
          {activeTask.archived_at && !activeTask.deleted_at ? (
            <View
              testID="task-detail-archived-banner"
              style={[
                styles.statusBanner,
                {
                  backgroundColor: colors.bgSubtle,
                  borderColor: colors.borderStrong,
                  borderRadius: controlRadius,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}>
                This task is archived.
              </Text>
              <Pressable
                testID="task-detail-unarchive-banner-button"
                onPress={() => void handleArchiveToggle()}
                style={[
                  styles.smallActionBtn,
                  {
                    borderRadius: controlRadius,
                    borderColor: colors.borderHairline,
                    backgroundColor: colors.bgElevated,
                  },
                ]}
              >
                <Text style={[typography.caption, { color: colors.accentText }]}>
                  Unarchive
                </Text>
              </Pressable>
            </View>
          ) : null}

          {/* Unresolved description conflict banner */}
          {activeConflict ? (
            <Pressable
              testID="task-detail-conflict-banner"
              onPress={() => setConflictModalVisible(true)}
              accessibilityRole="button"
              accessibilityLabel="Resolve description conflict"
              style={[
                styles.statusBanner,
                {
                  backgroundColor: colors.waitingSurface,
                  borderColor: colors.statusWarn,
                  borderRadius: controlRadius,
                },
              ]}
            >
              <AlertTriangle size={15} color={colors.statusWarn} strokeWidth={2} />
              <Text style={[typography.caption, { color: colors.textPrimary, flex: 1 }]}>
                Description changed elsewhere. Tap to compare versions.
              </Text>
              <Text style={[typography.caption, { color: colors.accentText }]}>
                Compare
              </Text>
            </Pressable>
          ) : null}

          {/* 1. Checkbox + Editable Title */}
          {renderSection(
            <View style={styles.titleRow}>
              <TaskCheckMotion
                checked={isDone}
                haptics={false}
                testID="task-detail-check-motion"
              >
                <Pressable
                  testID="task-detail-complete-button"
                  disabled={readOnlyFields || isDraftMode}
                  onPress={() => void handleToggleComplete(activeTask)}
                  accessibilityRole="checkbox"
                  accessibilityLabel={isDone ? 'Mark incomplete' : 'Mark complete'}
                  accessibilityState={{ checked: isDone, disabled: readOnlyFields }}
                  style={[
                    styles.checkCircle,
                    {
                      borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.pill,
                      borderColor: isDone ? colors.accent : colors.borderStrong,
                      backgroundColor: isDone ? colors.accent : 'transparent',
                    },
                  ]}
                >
                  {isDone ? (
                    <Check size={14} color={colors.accentFg} strokeWidth={2.5} />
                  ) : null}
                </Pressable>
              </TaskCheckMotion>
              <TextInput
                ref={titleInputRef}
                testID="task-detail-title-input"
                value={titleDraft}
                onChangeText={handleTitleChange}
                onBlur={() => void flushTitleSave()}
                onSubmitEditing={() => void flushTitleSave()}
                editable={!readOnlyFields}
                multiline
                placeholder="Task title"
                placeholderTextColor={colors.textMuted}
                accessibilityLabel="Task title"
                style={[
                  typography.title,
                  styles.titleInput,
                  {
                    color: isDone ? colors.textMuted : colors.textPrimary,
                    textDecorationLine: isDone ? 'line-through' : 'none',
                  },
                ]}
              />
            </View>,
            'title',
            'task-detail-section-title',
          )}

          <HairlineDivider />

          {/* 2. Description -> Full-screen MarkdownEditorSheet */}
          {renderSection(
            <View style={styles.sectionBlock}>
              <View style={styles.sectionHeaderRow}>
                <Text style={[typography.micro, { color: colors.textMuted }]}>
                  DESCRIPTION
                </Text>
              </View>

              <NativeMarkdownView
                testID="task-detail-description-view"
                markdown={descriptionDraft}
                placeholder="Tap to add description"
                editableCheckboxes={!readOnlyFields && !isDraftMode}
                onChangeMarkdown={(nextMd) => {
                  void saveDescription(nextMd);
                }}
                onPressTaskLink={(ref) => handleNavigateToTask(ref)}
                onPressNoteLink={onOpenNoteLink}
                onPressTag={onPressTag}
                onPressBody={
                  !readOnlyFields && (!isDraftMode || deferDraftCreate)
                    ? openMarkdownEditor
                    : undefined
                }
              />
            </View>,
            'description',
            'task-detail-section-description',
          )}

          <HairlineDivider />

          {/* 3. Stage & Priority */}
          {renderSection(
            <View style={styles.sectionBlock}>
              {stages.length > 0 ? (
                <View style={styles.fieldGroup}>
                  <Text style={[typography.micro, { color: colors.textMuted }]}>
                    STAGE
                  </Text>
                  <View style={styles.pillsWrap}>
                    {stages.map((stage) => {
                      const selected = activeTask.column_id === stage.id;
                      const stageDisabled =
                        readOnlyFields || Boolean(activeTask.parent_id);
                      return (
                        <Pressable
                          key={stage.id}
                          testID={`task-detail-stage-${stage.id}`}
                          disabled={stageDisabled}
                          onPress={() => void handleMoveStage(stage)}
                          accessibilityRole="radio"
                          accessibilityLabel={`Stage ${stage.name}`}
                          accessibilityState={{ selected, disabled: stageDisabled }}
                          style={[
                            styles.choicePill,
                            {
                              borderRadius: controlRadius,
                              borderColor: selected
                                ? colors.selectionBorder
                                : colors.borderHairline,
                              backgroundColor: selected
                                ? colors.selectionBg
                                : colors.bgSubtle,
                              opacity: stageDisabled && !selected ? 0.5 : 1,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              typography.caption,
                              {
                                color: selected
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

              <View style={styles.fieldGroup}>
                <Text style={[typography.micro, { color: colors.textMuted }]}>
                  PRIORITY
                </Text>
                <View style={styles.pillsWrap}>
                  {PRIORITY_OPTIONS.map((opt) => {
                    const selected = activeTask.priority === opt.id;
                    return (
                      <Pressable
                        key={opt.id}
                        testID={`task-detail-priority-${opt.id}`}
                        disabled={readOnlyFields}
                        onPress={() => {
                          if (!selected) {
                            void runScalarPatch(
                              { priority: opt.id },
                              `Set priority to ${opt.label}`,
                            );
                          }
                        }}
                        accessibilityRole="radio"
                        accessibilityLabel={`Priority ${opt.label}`}
                        accessibilityState={{ selected, disabled: readOnlyFields }}
                        style={[
                          styles.choicePill,
                          {
                            borderRadius: controlRadius,
                            borderColor: selected
                              ? colors.selectionBorder
                              : colors.borderHairline,
                            backgroundColor: selected
                              ? colors.selectionBg
                              : colors.bgSubtle,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            typography.caption,
                            {
                              color: selected
                                ? colors.accentText
                                : opt.id === 'high'
                                  ? colors.statusErr
                                  : opt.id === 'medium'
                                    ? colors.statusWarn
                                    : colors.textSecondary,
                            },
                          ]}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            </View>,
            'stage-priority',
            'task-detail-section-stage',
          )}

          <HairlineDivider />

          {/* 4. Schedule: Due date/time, Reminder, Snooze, Show on Board from, Recurrence, Event/Birthday Following */}
          {renderSection(
            <View style={styles.sectionBlock}>
              {/* Due date & time row */}
              <View style={styles.fieldGroup}>
                <Text style={[typography.micro, { color: colors.textMuted }]}>
                  DUE DATE & TIME
                </Text>
                <View style={styles.inlineActionRow}>
                  <View
                    testID="task-detail-due-date-pill-group"
                    style={[
                      styles.dueDatePillGroup,
                      {
                        borderRadius: controlRadius,
                        borderColor: colors.borderHairline,
                        backgroundColor: colors.bgSubtle,
                      },
                    ]}
                  >
                    <Pressable
                      testID="task-detail-due-date-button"
                      disabled={readOnlyFields}
                      onPress={() => setDueDatePickerOpen(true)}
                      accessibilityRole="button"
                      accessibilityLabel="Pick due date"
                      style={({ pressed }) => [
                        styles.dueDatePillTrigger,
                        {
                          backgroundColor: pressed ? colors.bgHover : 'transparent',
                        },
                      ]}
                    >
                      <Calendar size={14} color={colors.accentText} strokeWidth={2} />
                      <Text
                        testID="task-detail-due-date-value"
                        style={[
                          typography.bodyMedium,
                          {
                            color: activeTask.due_date
                              ? colors.textPrimary
                              : colors.textMuted,
                          },
                        ]}
                      >
                        {dueLabel ?? 'No due date'}
                      </Text>
                    </Pressable>

                    {activeTask.due_date &&
                    (!activeTask.has_recurrence || Boolean(activeTask.follow)) &&
                    !readOnlyFields ? (
                      <Pressable
                        testID="task-detail-due-date-clear"
                        onPress={() => {
                          const apply = () =>
                            void runScalarPatch({
                              ...(activeTask.follow
                                ? { follow: { kind: 'none' } }
                                : {}),
                              due_date: '',
                              due_time: '',
                            });
                          if (activeTask.follow) {
                            setPendingDetach({ follow: activeTask.follow, apply });
                          } else {
                            apply();
                          }
                        }}
                        hitSlop={6}
                        accessibilityRole="button"
                        accessibilityLabel="Clear due date"
                        style={({ pressed }) => [
                          styles.dueDateClearBtn,
                          {
                            borderLeftColor: colors.borderHairline,
                            backgroundColor: pressed ? colors.bgHover : 'transparent',
                          },
                        ]}
                      >
                        <X size={14} color={colors.textMuted} strokeWidth={2.2} />
                      </Pressable>
                    ) : null}
                  </View>

                  <Pressable
                    testID="task-detail-due-time-button"
                    disabled={readOnlyFields || !activeTask.due_date}
                    onPress={() => setDueTimePickerOpen(true)}
                    accessibilityRole="button"
                    accessibilityLabel="Pick due time"
                    style={({ pressed }) => [
                      styles.pickerTrigger,
                      {
                        borderRadius: controlRadius,
                        borderColor: colors.borderHairline,
                        backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                        opacity: !activeTask.due_date ? 0.5 : 1,
                      },
                    ]}
                  >
                    <Clock size={14} color={colors.textSecondary} strokeWidth={2} />
                    <Text
                      testID="task-detail-due-time-value"
                      style={[
                        typography.caption,
                        {
                          color: activeTask.due_time
                            ? colors.textPrimary
                            : colors.textMuted,
                        },
                      ]}
                    >
                      {activeTask.due_time
                        ? formatTaskClockTime(activeTask.due_time, dateTimePrefs)
                        : 'Add time'}
                    </Text>
                  </Pressable>

                  {!readOnlyFields && !isDraftMode ? (
                    <Pressable
                      testID="task-detail-snooze-button"
                      onPress={() => setSnoozeModalOpen(true)}
                      accessibilityRole="button"
                      accessibilityLabel="Snooze task"
                      style={({ pressed }) => [
                        styles.pickerTrigger,
                        {
                          borderRadius: controlRadius,
                          borderColor: colors.borderHairline,
                          backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                        },
                      ]}
                    >
                      <Clock size={14} color={colors.statusWarn} strokeWidth={2} />
                      <Text style={[typography.caption, { color: colors.statusWarn }]}>
                        Snooze
                      </Text>
                    </Pressable>
                  ) : null}
                </View>

                {activeTask.scheduled_due_date &&
                activeTask.due_date &&
                activeTask.scheduled_due_date !== activeTask.due_date ? (
                  <Text
                    testID="task-detail-scheduled-hint"
                    style={[typography.caption, { color: colors.textMuted }]}
                  >
                    Scheduled{' '}
                    {formatTaskShortDate(
                      activeTask.scheduled_due_date,
                      today,
                      dateTimePrefs,
                    )}
                  </Text>
                ) : null}
              </View>

              {/* Reminder */}
              <View style={styles.fieldGroup}>
                <Text style={[typography.micro, { color: colors.textMuted }]}>
                  REMINDER
                </Text>
                <Pressable
                  testID="task-detail-reminder-button"
                  disabled={readOnlyFields || !hasDueDate}
                  onPress={() => setReminderModalOpen(true)}
                  accessibilityRole="button"
                  accessibilityLabel="Set reminder"
                  style={({ pressed }) => [
                    styles.pickerTrigger,
                    {
                      borderRadius: controlRadius,
                      borderColor: colors.borderHairline,
                      backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                      opacity: !hasDueDate ? 0.5 : 1,
                    },
                  ]}
                >
                  <Bell size={14} color={colors.textSecondary} strokeWidth={2} />
                  <Text
                    testID="task-detail-reminder-value"
                    style={[typography.caption, { color: colors.textPrimary }]}
                  >
                    {hasDueDate ? currentReminderLabel : 'Set a due date first'}
                  </Text>
                </Pressable>
              </View>

              {/* Event / Birthday Following (includes its own Show on Board from lead time when active) */}
              <TaskFollowSection
                task={activeTask}
                today={today}
                timezone={timezone}
                dateTimePrefs={dateTimePrefs}
                apiClient={apiClient}
                isOffline={isOffline}
                disabled={readOnlyFields || isDraftMode}
                keepingDeleted={busyFlag}
                deletingTask={busyFlag}
                onChangeFollow={(follow: TaskFollowInputPayload) =>
                  void runScalarPatch({ follow }, 'Update event following')
                }
                onRequestDetachFollow={() => {
                  if (!activeTask.follow) return;
                  setPendingDetach({
                    follow: activeTask.follow,
                    apply: () =>
                      void runScalarPatch(
                        { follow: { kind: 'none' } },
                        'Stop following event',
                      ),
                  });
                }}
                onKeepAfterEventDeleted={handleKeepAfterEventDeleted}
                onDeleteTask={handleDeleteTask}
                showNowFooter={showNowFooter}
              />

              {/* Show on Board from (Start date OR Recurring return lead time when NOT following) */}
              {!activeTask.follow ? (
                !activeTask.parent_id &&
                activeTask.has_recurrence &&
                activeTask.recurrence ? (
                  <View
                    testID="task-detail-recurring-show-from"
                    style={styles.fieldGroup}
                  >
                    <Text style={[typography.micro, { color: colors.textMuted }]}>
                      SHOW ON BOARD FROM
                    </Text>
                    {recurrenceSupportsLeadDays ? (
                      <View style={styles.sectionBlock}>
                        <View style={styles.pillsWrap}>
                          <Pressable
                            testID="task-detail-return-mode-week"
                            disabled={readOnlyFields}
                            onPress={() => {
                              if (!activeTask.recurrence) return;
                              void runScalarPatch({
                                recurrence: {
                                  frequency: activeTask.recurrence.frequency,
                                  interval: activeTask.recurrence.interval,
                                },
                              });
                            }}
                            style={[
                              styles.choicePill,
                              {
                                borderRadius: controlRadius,
                                borderColor: !hasRecurrenceLeadDays
                                  ? colors.selectionBorder
                                  : colors.borderHairline,
                                backgroundColor: !hasRecurrenceLeadDays
                                  ? colors.selectionBg
                                  : colors.bgSubtle,
                              },
                            ]}
                          >
                            <Text
                              style={[
                                typography.caption,
                                {
                                  color: !hasRecurrenceLeadDays
                                    ? colors.accentText
                                    : colors.textSecondary,
                                },
                              ]}
                            >
                              Start of the week it’s due
                            </Text>
                          </Pressable>
                          <Pressable
                            testID="task-detail-return-mode-days"
                            disabled={readOnlyFields}
                            onPress={() => {
                              if (!activeTask.recurrence) return;
                              const parsed = Number.parseInt(returnLeadDaysText, 10);
                              const days = Number.isNaN(parsed)
                                ? 7
                                : Math.max(0, Math.min(365, parsed));
                              setReturnLeadDaysText(String(days));
                              void runScalarPatch({
                                recurrence: {
                                  frequency: activeTask.recurrence.frequency,
                                  interval: activeTask.recurrence.interval,
                                  show_days_before_due: days,
                                },
                              });
                            }}
                            style={[
                              styles.choicePill,
                              {
                                borderRadius: controlRadius,
                                borderColor: hasRecurrenceLeadDays
                                  ? colors.selectionBorder
                                  : colors.borderHairline,
                                backgroundColor: hasRecurrenceLeadDays
                                  ? colors.selectionBg
                                  : colors.bgSubtle,
                              },
                            ]}
                          >
                            <Text
                              style={[
                                typography.caption,
                                {
                                  color: hasRecurrenceLeadDays
                                    ? colors.accentText
                                    : colors.textSecondary,
                                },
                              ]}
                            >
                              Days before due
                            </Text>
                          </Pressable>
                        </View>
                        {hasRecurrenceLeadDays ? (
                          <View style={styles.inlineActionRow}>
                            <TextInput
                              testID="task-detail-return-lead-days"
                              value={returnLeadDaysText}
                              onChangeText={setReturnLeadDaysText}
                              onBlur={() => {
                                if (!activeTask.recurrence) return;
                                const parsed = Number.parseInt(
                                  returnLeadDaysText.trim(),
                                  10,
                                );
                                const clamped = Number.isNaN(parsed)
                                  ? (activeTask.recurrence.show_days_before_due ?? 7)
                                  : Math.max(0, Math.min(365, parsed));
                                setReturnLeadDaysText(String(clamped));
                                void runScalarPatch({
                                  recurrence: {
                                    frequency: activeTask.recurrence.frequency,
                                    interval: activeTask.recurrence.interval,
                                    show_days_before_due: clamped,
                                  },
                                });
                              }}
                              keyboardType="number-pad"
                              editable={!readOnlyFields}
                              accessibilityLabel="Days before due"
                              style={[
                                typography.bodyMedium,
                                styles.daysInput,
                                {
                                  color: colors.textPrimary,
                                  borderColor: colors.borderStrong,
                                  backgroundColor: colors.bgSubtle,
                                  borderRadius: controlRadius,
                                },
                              ]}
                            />
                            <Text
                              style={[typography.caption, { color: colors.textSecondary }]}
                            >
                              days before due
                            </Text>
                          </View>
                        ) : null}
                      </View>
                    ) : (
                      <Text style={[typography.caption, { color: colors.textSecondary }]}>
                        Start of the week it’s due
                      </Text>
                    )}
                    {showNowFooter}
                  </View>
                ) : (
                  <View style={styles.fieldGroup}>
                    <Text style={[typography.micro, { color: colors.textMuted }]}>
                      SHOW ON BOARD FROM
                    </Text>
                    <View style={styles.inlineActionRow}>
                      <Pressable
                        testID="task-detail-start-date-button"
                        disabled={readOnlyFields}
                        onPress={() => setStartDatePickerOpen(true)}
                        accessibilityRole="button"
                        accessibilityLabel="Pick Show on Board from start date"
                        style={({ pressed }) => [
                          styles.pickerTrigger,
                          {
                            borderRadius: controlRadius,
                            borderColor: colors.borderHairline,
                            backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                          },
                        ]}
                      >
                        <Calendar size={14} color={colors.textSecondary} strokeWidth={2} />
                        <Text
                          testID="task-detail-start-date-value"
                          style={[
                            typography.caption,
                            {
                              color: activeTask.start_date
                                ? colors.textPrimary
                                : colors.textMuted,
                            },
                          ]}
                        >
                          {activeTask.start_date
                            ? formatTaskShortDate(
                                activeTask.start_date,
                                today,
                                dateTimePrefs,
                              )
                            : 'Immediately'}
                        </Text>
                      </Pressable>
                      {activeTask.start_date && !readOnlyFields ? (
                        <Pressable
                          testID="task-detail-start-date-clear"
                          onPress={() => void runScalarPatch({ start_date: '' })}
                          hitSlop={8}
                          accessibilityRole="button"
                          accessibilityLabel="Clear start date"
                          style={styles.clearSmallBtn}
                        >
                          <X size={15} color={colors.textMuted} strokeWidth={2} />
                        </Pressable>
                      ) : null}
                    </View>
                    {showNowFooter}
                  </View>
                )
              ) : null}

              {/* Recurrence (!task.parent_id) */}
              {!activeTask.parent_id ? (
                <View style={styles.fieldGroup}>
                  <RecurrenceEditor
                    testID="task-detail-recurrence-editor"
                    value={taskRecurrenceToCalendarRule(activeTask.recurrence)}
                    start={activeTask.due_date ?? today}
                    weekStart={dateTimePrefs?.weekStart}
                    dateFormat={dateTimePrefs?.dateFormat}
                    collapsible
                    defaultExpanded={Boolean(activeTask.has_recurrence)}
                    disabled={
                      readOnlyFields || (!activeTask.due_date && !activeTask.has_recurrence)
                    }
                    onChange={(rule) => {
                      const nextRec = calendarRuleToTaskRecurrence(
                        rule,
                        activeTask.recurrence?.show_days_before_due,
                      );
                      if (nextRec.frequency === 'none') {
                        void handleStopRepeating();
                        return;
                      }
                      const apply = () =>
                        void runScalarPatch({
                          ...(activeTask.follow
                            ? { follow: { kind: 'none' } }
                            : {}),
                          recurrence: nextRec,
                        });
                      if (activeTask.follow) {
                        setPendingDetach({ follow: activeTask.follow, apply });
                      } else {
                        apply();
                      }
                    }}
                  />
                  {!activeTask.due_date && !activeTask.has_recurrence ? (
                    <Text style={[typography.caption, { color: colors.textMuted }]}>
                      Set a due date to repeat
                    </Text>
                  ) : null}
                  {activeTask.has_recurrence ? (
                    <View style={styles.recurrenceMetaRow}>
                      <Pressable
                        testID="task-detail-stop-repeating"
                        disabled={readOnlyFields || busyFlag}
                        onPress={() => void handleStopRepeating()}
                        accessibilityRole="button"
                        accessibilityLabel="Stop repeating"
                        style={({ pressed }) => [
                          styles.smallActionBtn,
                          {
                            borderRadius: controlRadius,
                            borderColor: colors.borderStrong,
                            backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                          },
                        ]}
                      >
                        <Repeat size={13} color={colors.textSecondary} strokeWidth={2} />
                        <Text
                          style={[typography.caption, { color: colors.textPrimary }]}
                        >
                          Stop repeating
                        </Text>
                      </Pressable>
                      <Text
                        testID="task-detail-recurrence-history"
                        style={[typography.caption, { color: colors.textMuted }]}
                      >
                        {formatRecurrenceHistory(
                          activeTask.completion_count,
                          activeTask.last_completed_at,
                          (iso) =>
                            formatIsoTimestampDay(iso, today, timezone, dateTimePrefs) ??
                            iso.slice(0, 10),
                        )}
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : null}
            </View>,
            'schedule',
            'task-detail-section-schedule',
          )}

          <HairlineDivider />

          {/* 5. Tags (#1112 TagPillList + TagPicker) */}
          {renderSection(
            <View style={styles.sectionBlock}>
              <View style={styles.sectionHeaderRow}>
                <View style={styles.labelRow}>
                  <Tag size={13} color={colors.textMuted} strokeWidth={2} />
                  <Text style={[typography.micro, { color: colors.textMuted }]}>
                    TAGS
                  </Text>
                </View>
                {!readOnlyFields ? (
                  <Pressable
                    testID="task-detail-add-tag-button"
                    onPress={() => setTagPickerOpen(true)}
                    accessibilityRole="button"
                    accessibilityLabel="Add tag"
                    style={({ pressed }) => [
                      styles.smallActionBtn,
                      {
                        borderRadius: chipRadius,
                        borderColor: colors.borderHairline,
                        backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                      },
                    ]}
                  >
                    <Hash size={12} color={colors.accentText} strokeWidth={2} />
                    <Text style={[typography.caption, { color: colors.accentText }]}>
                      Add tag
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              {(activeTask.tags?.length ?? 0) > 0 ? (
                <TagPillList
                  testID="task-detail-tags"
                  tags={activeTask.tags}
                  size="regular"
                  onTagPress={onPressTag}
                  onRemoveTag={
                    !readOnlyFields
                      ? (tag) => {
                          const next = (activeTask.tags ?? []).filter((t) => t !== tag);
                          void handleChangeTags(next);
                        }
                      : undefined
                  }
                />
              ) : (
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  No tags
                </Text>
              )}
            </View>,
            'tags',
            'task-detail-section-tags',
          )}

          <HairlineDivider />

          {/* 6. Subtasks (1 level deep, inline tick, long-press drag reorder, swipe-vs-tap guard, + Add subtask) */}
          {!activeTask.parent_id ? (
            renderSection(
              <View
                testID="task-detail-subtasks-section"
                style={styles.sectionBlock}
              >
                <View style={styles.sectionHeaderRow}>
                  <Text style={[typography.micro, { color: colors.textMuted }]}>
                    SUBTASKS
                  </Text>
                  {subtaskProgress ? (
                    <Text
                      testID="task-detail-subtask-count"
                      style={[
                        typography.monoSmall,
                        styles.tabular,
                        { color: colors.textMuted },
                      ]}
                    >
                      {subtaskProgress.label}
                    </Text>
                  ) : null}
                </View>

                {activeSubtasks.length > 0 ? (
                  <View style={styles.subtasksList}>
                    {activeSubtasks.map((sub) => {
                      const subDone = isTaskEffectivelyDone(sub, today);
                      const isLifted = liftedSubtaskId === sub.id;
                      const dropIndicator =
                        subtaskDropTarget?.indicatorTaskId === sub.id
                          ? subtaskDropTarget.indicatorEdge
                          : null;
                      return (
                        <SubtaskDraggableRow
                          key={sub.id}
                          sub={sub}
                          subDone={subDone}
                          total={activeSubtasks.length}
                          readOnlyFields={readOnlyFields}
                          effectiveSurface={effectiveSurface}
                          controlRadius={controlRadius}
                          isLifted={isLifted}
                          dropIndicator={dropIndicator}
                          anyLifted={liftedSubtaskId !== null}
                          onLayoutHeight={handleSubtaskLayoutHeight}
                          onToggleComplete={(s) => void handleToggleComplete(s)}
                          onNavigate={handleNavigateToTask}
                          onDragStart={handleSubtaskDragStart}
                          onDragUpdate={handleSubtaskDragUpdate}
                          onDragEnd={handleSubtaskDragEnd}
                          onDragCancel={handleSubtaskDragCancel}
                        />
                      );
                    })}
                  </View>
                ) : null}

                {!readOnlyFields && !isDraftMode ? (
                  <View
                    style={[
                      styles.addSubtaskRow,
                      {
                        borderRadius: controlRadius,
                        borderColor: colors.borderHairline,
                        backgroundColor: colors.bgSubtle,
                      },
                    ]}
                  >
                    <Plus size={15} color={colors.textMuted} strokeWidth={2} />
                    <TextInput
                      testID="task-detail-add-subtask-input"
                      value={newSubtaskTitle}
                      onChangeText={setNewSubtaskTitle}
                      onSubmitEditing={handleAddSubtask}
                      placeholder="Add subtask"
                      placeholderTextColor={colors.textMuted}
                      returnKeyType="default"
                      submitBehavior="submit"
                      editable={true}
                      accessibilityLabel="Add subtask"
                      style={[
                        typography.secondary,
                        styles.addSubtaskInput,
                        { color: colors.textPrimary },
                      ]}
                    />
                    {newSubtaskTitle.trim().length > 0 ? (
                      <Pressable
                        testID="task-detail-add-subtask-submit"
                        onPress={handleAddSubtask}
                        accessibilityRole="button"
                        accessibilityLabel="Create subtask"
                        style={[
                          styles.smallActionBtn,
                          {
                            borderRadius: radii.xs,
                            backgroundColor: colors.accent,
                            borderColor: colors.accent,
                          },
                        ]}
                      >
                        <Text
                          style={[typography.caption, { color: colors.accentFg }]}
                        >
                          Add
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                ) : null}
              </View>,
              'subtasks',
              'task-detail-section-subtasks',
            )
          ) : (
            renderSection(
              <View style={styles.sectionBlock}>
                <Pressable
                  testID="task-detail-make-task"
                  disabled={readOnlyFields || busyFlag}
                  onPress={() => void handlePromoteSubtask()}
                  accessibilityRole="button"
                  accessibilityLabel="Promote subtask to top-level task"
                  style={({ pressed }) => [
                    styles.smallActionBtn,
                    {
                      alignSelf: 'flex-start',
                      borderRadius: controlRadius,
                      borderColor: colors.borderStrong,
                      backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.textPrimary }]}>
                    Make task
                  </Text>
                </Pressable>
              </View>,
              'promote-subtask',
            )
          )}

          <HairlineDivider />

          {/* 7. Waiting On */}
          {renderSection(
            <TaskWaitingOnPicker
              task={activeTask}
              knownTasks={knownTasks}
              knownContacts={knownContacts}
              apiClient={apiClient}
              isOffline={isOffline}
              disabled={readOnlyFields || isDraftMode}
              timezone={timezone}
              onAddWaitingOn={handleAddWaitingOn}
              onRemoveWaitingOn={handleRemoveWaitingOn}
              onDismissDeletedBlocker={handleDismissDeletedBlocker}
              onPressTaskBlocker={handleNavigateToTask}
              onPressEmailBlocker={handlePressEmailBlocker}
            />,
            'waiting-on',
            'task-detail-section-waiting',
          )}

          <HairlineDivider />

          {/* 8. Cross-App Links */}
          {renderSection(
            <TaskLinkPicker
              task={activeTask}
              today={today}
              timezone={timezone}
              knownTasks={knownTasks}
              knownContacts={knownContacts}
              apiClient={apiClient}
              isOffline={isOffline}
              disabled={readOnlyFields || isDraftMode}
              onAddLink={handleAddLink}
              onRemoveLink={handleRemoveLink}
              onOpenLink={handleOpenLinkTarget}
              onNavigateTask={handleNavigateToTask}
            />,
            'links',
            'task-detail-section-links',
          )}

          {/* Footer metadata */}
          {!isDraftMode && (activeTask.created_at || activeTask.updated_at) ? (
            <View testID="task-detail-footer" style={styles.footer}>
              <Text style={[typography.micro, { color: colors.textMuted }]}>
                Created{' '}
                {formatIsoTimestampDay(
                  activeTask.created_at,
                  today,
                  timezone,
                  dateTimePrefs,
                ) ?? (activeTask.created_at ? activeTask.created_at.slice(0, 10) : '—')}{' '}
                · Updated{' '}
                {formatIsoTimestampDay(
                  activeTask.updated_at,
                  today,
                  timezone,
                  dateTimePrefs,
                ) ?? (activeTask.updated_at ? activeTask.updated_at.slice(0, 10) : '—')}
              </Text>
            </View>
          ) : null}
            </KeyboardAwareScrollView>
          );
          return overlayScroll.gesture ? (
            <GestureDetector gesture={overlayScroll.gesture}>{detailScroll}</GestureDetector>
          ) : (
            detailScroll
          );
        })()}

        {/* In-tree MarkdownEditorSheet overlay (#1213, ADR-0038): stays inside KeyboardProvider
            so KeyboardStickyView keeps MarkdownFormattingBar flush above the software keyboard
            and focuses immediately on 1-tap without a native Modal transition blocking WKWebView. */}
        {markdownEditorOpen ? (
          <View
            testID="task-detail-markdown-editor-overlay"
            accessibilityViewIsModal
            style={[styles.markdownEditorOverlay, { backgroundColor: colors.bgCanvas }]}
          >
            {(() => {
              const editorSheetNode = (
                <MarkdownEditorSheet
                  ref={markdownSheetRef}
                  testID="task-detail-markdown-editor-sheet"
                  visible={markdownEditorOpen}
                  docKey={`${activeTask.id}:${markdownEditorRevision}`}
                  initialMarkdown={descriptionDraft}
                  revision={markdownEditorRevision}
                  title={titleDraft || activeTask.title || 'Description'}
                  placeholder="Add description…"
                  surface="task"
                  framed={false}
                  applyTopSafeArea={applyPhoneSafeArea && !inAppShell}
                  autoFocus={true}
                  host={markdownHost}
                  apiClient={apiClient}
                  cacheStore={cacheStore}
                  isOffline={isOffline}
                  autocompleteSuggestions={autocompleteSuggestions}
                  onChangeMarkdown={(doc) => {
                    liveEditorMarkdownRef.current = doc;
                  }}
                  onDone={(markdown) => void closeMarkdownEditorAndSave(markdown)}
                  onClose={() => void closeMarkdownEditorAndSave()}
                  onOpenTask={(ref) =>
                    void closeMarkdownEditorAndSave(undefined, () =>
                      handleNavigateToTask(ref),
                    )
                  }
                  onOpenNote={(id) =>
                    void closeMarkdownEditorAndSave(undefined, () => {
                      openInAppLink(`outpost-item://note/${encodeURIComponent(id)}`);
                    })
                  }
                  onFilterTag={onPressTag}
                />
              );
              if (embeddedInModalSheet) {
                return (
                  <BottomChromeInsetProvider
                    height={0}
                    consumesBottomSafeArea={false}
                    isOverlayLayer
                  >
                    {editorSheetNode}
                  </BottomChromeInsetProvider>
                );
              }
              return editorSheetNode;
            })()}
          </View>
        ) : null}

        {/* 412 Description Conflict Compare Modal */}
        <TaskDescriptionConflictModal
          visible={conflictModalVisible && activeConflict !== null}
          taskId={activeConflict?.taskId ?? activeTask.id}
          taskTitle={activeTask.title}
          taskRef={activeTask.ref}
          localDescription={activeConflict?.localDescription ?? ''}
          serverDescription={activeConflict?.serverDescription ?? ''}
          serverEtag={activeConflict?.serverEtag ?? null}
          pendingChangeId={activeConflict?.pendingChangeId ?? null}
          queueEngine={queueEngine}
          stagingStore={stagingStore}
          copyToClipboard={copyToClipboard}
          onReloadLatest={async ({ serverDescription, serverEtag }) => {
            setConflictModalVisible(false);
            setActiveConflict(null);
            lastSavedDescriptionByIdRef.current.set(activeTask.id, serverDescription);
            setDescriptionDraft(serverDescription);
            recordLatestTask({
              ...activeTask,
              description: serverDescription,
              ...(serverEtag ? { etag: serverEtag } : {}),
            });
            if (!isOffline && apiClient) {
              try {
                const fresh = await fetchTaskDetail(apiClient, {
                  idOrRef: activeTask.id,
                  timezone,
                  cacheStore,
                });
                setDescriptionDraft(fresh.description);
                recordLatestTask(fresh);
                queryClient.setQueryData(TASKS_QUERY_KEYS.detail(activeTask.id), fresh);
              } catch {
                // Keep snapshot serverDescription applied above
              }
            }
          }}
          onOverwrite={async ({ description, serverEtag }) => {
            const wasPendingDurable = Boolean(activeConflict?.pendingChangeId);
            setConflictModalVisible(false);
            setActiveConflict(null);
            setDescriptionDraft(description);
            if (!wasPendingDurable) {
              await saveDescription(description, serverEtag);
            } else {
              lastSavedDescriptionByIdRef.current.set(activeTask.id, description);
              recordLatestTask({
                ...activeTask,
                description,
                ...(serverEtag ? { etag: serverEtag } : {}),
              });
            }
          }}
          onClose={() => setConflictModalVisible(false)}
        />

        {/* Date / Time Pickers (reusing @/calendar-primitives) */}
        <CalendarDatePickerModal
          visible={dueDatePickerOpen}
          value={activeTask.due_date ?? today}
          title="Due date"
          weekStart={dateTimePrefs?.weekStart}
          onSelect={(date) => {
            setDueDatePickerOpen(false);
            const apply = () =>
              void runScalarPatch({
                ...(activeTask.follow ? { follow: { kind: 'none' } } : {}),
                due_date: date,
              });
            if (activeTask.follow) {
              setPendingDetach({ follow: activeTask.follow, apply });
            } else {
              apply();
            }
          }}
          onClose={() => setDueDatePickerOpen(false)}
        />

        <CalendarTimePickerModal
          visible={dueTimePickerOpen}
          value={activeTask.due_time ?? '09:00'}
          title="Due time"
          timeFormat={dateTimePrefs?.timeFormat}
          onSelect={(time) => {
            setDueTimePickerOpen(false);
            const apply = () =>
              void runScalarPatch({
                ...(activeTask.follow ? { follow: { kind: 'none' } } : {}),
                due_time: time,
              });
            if (activeTask.follow) {
              setPendingDetach({ follow: activeTask.follow, apply });
            } else {
              apply();
            }
          }}
          onClose={() => setDueTimePickerOpen(false)}
        />

        <CalendarDatePickerModal
          visible={startDatePickerOpen}
          value={activeTask.start_date ?? today}
          title="Show on Board from"
          weekStart={dateTimePrefs?.weekStart}
          onSelect={(date) => {
            setStartDatePickerOpen(false);
            void runScalarPatch({ start_date: date });
          }}
          onClose={() => setStartDatePickerOpen(false)}
        />

        {/* Reminder picker sheet */}
        <SwipeDismissSheet
          visible={reminderModalOpen}
          onDismiss={() => setReminderModalOpen(false)}
          backdropAccessibilityLabel="Close Reminder picker"
          tabletMaxWidth={380}
          testID="task-detail-reminder"
          sheetTestID="task-detail-reminder-modal"
        >
          <View
            style={[styles.pickerModalHeader, { borderBottomColor: colors.borderHairline }]}
          >
            <Bell size={15} color={colors.accentText} strokeWidth={2} />
            <Text
              accessibilityRole="header"
              style={[
                typography.bodySemibold,
                { color: colors.textPrimary, flex: 1 },
              ]}
            >
              Reminder
            </Text>
          </View>
          {activeReminderOptions.map((opt) => {
            const selected = currentReminderValue === opt.value;
            return (
              <Pressable
                key={opt.value}
                testID={`task-detail-reminder-option-${opt.value}`}
                onPress={() => {
                  setReminderModalOpen(false);
                  void runScalarPatch({
                    reminder: selectValueToReminderInput(
                      opt.value,
                      activeTask.reminder,
                    ),
                  });
                }}
                accessibilityRole="button"
                accessibilityLabel={opt.label}
                accessibilityState={{ selected }}
                style={({ pressed }) => [
                  styles.pickerModalRow,
                  {
                    backgroundColor: selected
                      ? colors.selectionBg
                      : pressed
                        ? colors.bgHover
                        : 'transparent',
                  },
                ]}
              >
                <Text
                  style={[
                    typography.body,
                    { color: selected ? colors.accentText : colors.textPrimary },
                  ]}
                >
                  {opt.label}
                </Text>
                {selected ? (
                  <Check size={15} color={colors.accentText} strokeWidth={2.2} />
                ) : null}
              </Pressable>
            );
          })}
        </SwipeDismissSheet>

        {/* Snooze presets sheet */}
        <SwipeDismissSheet
          visible={snoozeModalOpen && !customSnoozeOpen}
          onDismiss={() => setSnoozeModalOpen(false)}
          backdropAccessibilityLabel="Close Snooze picker"
          tabletMaxWidth={380}
          testID="task-detail-snooze"
          sheetTestID="task-detail-snooze-modal"
        >
          <View
            style={[styles.pickerModalHeader, { borderBottomColor: colors.borderHairline }]}
          >
            <Clock size={15} color={colors.statusWarn} strokeWidth={2} />
            <Text
              accessibilityRole="header"
              style={[
                typography.bodySemibold,
                { color: colors.textPrimary, flex: 1 },
              ]}
            >
              Snooze
            </Text>
          </View>
          {snoozePresets.map((preset) => (
            <Pressable
              key={preset.id}
              testID={`task-detail-snooze-preset-${preset.id}`}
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
                styles.pickerModalRow,
                {
                  backgroundColor: pressed ? colors.bgHover : 'transparent',
                  opacity: preset.disabled ? 0.45 : 1,
                },
              ]}
            >
              <Text style={[typography.body, { color: colors.textPrimary }]}>
                {preset.label}
              </Text>
              <Text style={[typography.caption, { color: colors.textMuted }]}>
                {preset.hint}
              </Text>
            </Pressable>
          ))}
          <Pressable
            testID="task-detail-snooze-custom"
            onPress={() => setCustomSnoozeOpen(true)}
            accessibilityRole="button"
            accessibilityLabel="Custom snooze date"
            style={({ pressed }) => [
              styles.pickerModalRow,
              {
                borderTopWidth: 1,
                borderTopColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : 'transparent',
              },
            ]}
          >
            <Text style={[typography.bodyMedium, { color: colors.accentText }]}>
              Custom…
            </Text>
            <Text style={[typography.caption, { color: colors.textMuted }]}>
              Pick a date
            </Text>
          </Pressable>
        </SwipeDismissSheet>

        <CalendarDatePickerModal
          visible={customSnoozeOpen}
          value={activeTask.due_date ?? today}
          title="Snooze until"
          weekStart={dateTimePrefs?.weekStart}
          onSelect={(date) => void handleApplySnooze(date)}
          onClose={() => {
            setCustomSnoozeOpen(false);
            setSnoozeModalOpen(false);
          }}
        />

        {/* Shared TagPicker (#1112) */}
        <TagPicker
          visible={tagPickerOpen}
          selectedTags={activeTask.tags ?? []}
          apiClient={apiClient}
          onChange={(nextTags) => void handleChangeTags(nextTags)}
          onClose={() => setTagPickerOpen(false)}
          testID="task-detail-tag-picker"
        />

        {/* Follow Detach Confirmation Modal */}
        <FollowDetachConfirmModal
          visible={pendingDetach !== null}
          follow={pendingDetach?.follow ?? null}
          onCancel={() => setPendingDetach(null)}
          onProceed={() => {
            const action = pendingDetach?.apply;
            setPendingDetach(null);
            action?.();
          }}
        />
      </View>
    </View>
  );
}

const EMPTY_STAGES: readonly TaskColumnResource[] = [];
const EMPTY_TASKS: readonly TaskResource[] = [];
const EMPTY_CONTACTS: readonly TaskWaitingContactCandidate[] = [];

const styles = StyleSheet.create({
  keyboardRoot: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  root: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    overflow: 'hidden',
  },
  loadingContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    padding: 24,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingBottom: 10,
    borderBottomWidth: 1,
    gap: 8,
  },
  topBarLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  topBarRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  refBadge: {
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  iconBtn: {
    minWidth: 36,
    minHeight: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  breadcrumbBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 9,
    borderBottomWidth: 1,
  },
  scroll: {
    flex: 1,
  },
  insetCard: {
    borderWidth: 1,
  },
  flatSection: {
    width: '100%',
  },
  statusBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    marginBottom: 4,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  checkCircle: {
    width: 24,
    height: 24,
    marginTop: 4,
    borderWidth: 1.8,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  titleInput: {
    flex: 1,
    paddingVertical: 0,
  },
  sectionBlock: {
    gap: 10,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  labelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  fieldGroup: {
    gap: 6,
  },
  pillsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  choicePill: {
    minHeight: 34,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inlineActionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  pickerTrigger: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 36,
    paddingHorizontal: 10,
    borderWidth: 1,
  },
  dueDatePillGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    overflow: 'hidden',
  },
  dueDatePillTrigger: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 34,
    paddingLeft: 10,
    paddingRight: 8,
  },
  dueDateClearBtn: {
    minWidth: 28,
    minHeight: 34,
    paddingHorizontal: 6,
    borderLeftWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  clearSmallBtn: {
    minWidth: 30,
    minHeight: 30,
    alignItems: 'center',
    justifyContent: 'center',
  },
  smallActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 9,
    minHeight: 30,
    borderWidth: 1,
  },
  showNowBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingTop: 2,
  },
  daysInput: {
    width: 68,
    minHeight: 36,
    paddingHorizontal: 10,
    borderWidth: 1,
    textAlign: 'center',
  },
  recurrenceMetaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingTop: 4,
  },
  subtasksList: {
    gap: 6,
  },
  subtaskRowWrap: {
    position: 'relative',
  },
  subtaskDropLine: {
    position: 'absolute',
    left: 0,
    right: 0,
    height: 3,
    borderRadius: 2,
    zIndex: 30,
  },
  subtaskDropLineBefore: {
    top: -4,
  },
  subtaskDropLineAfter: {
    bottom: -4,
  },
  subtaskRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    minHeight: designChromeMetrics.touchTargetMin,
  },
  subtaskCheck: {
    width: 20,
    height: 20,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  subtaskOpenPress: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 10,
  },
  addSubtaskRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    minHeight: designChromeMetrics.touchTargetMin,
  },
  addSubtaskInput: {
    flex: 1,
    paddingVertical: 8,
  },
  footer: {
    paddingTop: 12,
    alignItems: 'flex-start',
  },
  pickerModalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  pickerModalRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    minHeight: designChromeMetrics.touchTargetMin,
  },
  markdownEditorOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 40,
  },
  draftCreateBtn: {
    minHeight: 32,
    paddingHorizontal: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
