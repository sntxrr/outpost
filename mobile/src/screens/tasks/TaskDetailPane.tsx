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
  Edit3,
  Hash,
  Plus,
  Repeat,
  Tag,
  Trash2,
  X,
} from 'lucide-react-native';
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ModalProps,
} from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  CalendarDatePickerModal,
  CalendarTimePickerModal,
  RecurrenceEditor,
  formatWallTime,
  type CalendarDateTimePreferences,
  type RecurrenceRule,
  type RecurrenceWeekday,
} from '@/calendar-primitives';
import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { useResponsiveLayout } from '@/layout';
import {
  MarkdownEditorSheet,
  NativeMarkdownView,
  type MarkdownAutocompleteSuggestions,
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
import { HairlineDivider, shadowTokenToStyle } from '@/surfaces';
import { TagPicker, TagPillList, normalizeTagList } from '@/tags';
import {
  chromeMetrics as designChromeMetrics,
  overlayScrim,
  surfaceMetrics as allSurfaceMetrics,
  useTheme,
} from '@/theme';

import { TaskDescriptionConflictModal } from './TaskDescriptionConflictModal';
import {
  FollowDetachConfirmModal,
  TaskFollowSection,
} from './TaskFollowSection';
import { TaskLinkPicker } from './TaskLinkPicker';
import {
  TaskWaitingOnPicker,
  type TaskWaitingContactCandidate,
} from './TaskWaitingOnPicker';
import type { TasksQuickAddExpandDraft } from './TasksQuickAddSheet';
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
  executeTaskScalarPatch,
  executeTaskShowNow,
  executeTaskSnooze,
  executeTaskStopRepeating,
  executeTaskUnarchive,
  executeTaskUncomplete,
  fetchTaskDetail,
  useTaskDetailQuery,
} from './tasks-queries';
import {
  TIMED_REMINDER_PRESETS,
  buildTaskSnoozePresets,
  formatCustomReminderLabel,
  formatIsoTimestampDay,
  formatRecurrenceHistory,
  formatTaskDueLabel,
  formatTaskShortDate,
  getSubtaskProgress,
  isTaskEffectivelyDone,
  reminderToSelectValue,
  selectValueToReminderInput,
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

const MODAL_SUPPORTED_ORIENTATIONS: NonNullable<ModalProps['supportedOrientations']> = [
  'portrait',
  'portrait-upside-down',
  'landscape',
  'landscape-left',
  'landscape-right',
];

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

export interface TaskDetailPaneProps {
  /** Task to inspect & autosave. May be omitted when loading via `taskIdOrRef` or `initialDraft`. */
  readonly task?: TaskResource | null;
  /** Optional Task ID or `T-` ref when opened from overlay link router (#1125/#1128). */
  readonly taskIdOrRef?: string | null;
  /** Optional Quick-Add expanded draft used to pre-fill and materialize a new Task. */
  readonly initialDraft?: TasksQuickAddExpandDraft | null;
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
  /** Called when the task is updated or created (e.g. from Quick-Add expand). */
  readonly onTaskUpdated?: (task: TaskResource) => void;
  /** Called after the task is deleted (so host can close/clear selection). */
  readonly onTaskDeleted?: (task: TaskResource) => void;
  /** Optional notice toast hook surfaced to parent screen. */
  readonly onNotice?: (message: string, isError?: boolean) => void;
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
    description: '',
    priority: 'none',
    position: '0',
    has_recurrence: false,
    ...(draft.dueDate ? { due_date: draft.dueDate } : {}),
    ...(draft.dueDate && draft.dueTime ? { due_time: draft.dueTime } : {}),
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
  stages = EMPTY_STAGES,
  knownTasks = EMPTY_TASKS,
  knownContacts = EMPTY_CONTACTS,
  today = '2026-12-20',
  timezone = 'UTC',
  dateTimePrefs,
  reminderDefaults = DEFAULT_REMINDER_DEFAULTS,
  presentation = 'panel',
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
  onTaskUpdated,
  onTaskDeleted,
  onNotice,
  testID = 'task-detail-pane',
}: TaskDetailPaneProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const { theme, surface } = useTheme();
  const { colors, colorMode, radii, shadows, spacing, typography } = theme;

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

  const effectiveSurface = layout.isPhone ? 'phone' : surface;
  const activeMetrics = allSurfaceMetrics[effectiveSurface];
  const controlRadius = effectiveSurface === 'flat' ? radii.xs : radii.md;
  const chipRadius =
    effectiveSurface === 'flat'
      ? radii.xs
      : effectiveSurface === 'hybrid'
        ? radii.sm
        : radii.pill;

  // Same-sheet navigation stack (e.g. Parent -> Subtask -> back to Parent)
  const [navStack, setNavStack] = useState<readonly string[]>([]);
  const [localTaskOverride, setLocalTaskOverride] = useState<TaskResource | null>(null);
  const [draftState, setDraftState] = useState<TasksQuickAddExpandDraft | null>(
    initialDraft,
  );
  const draftMaterializingRef = useRef(false);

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
    enabled:
      Boolean(apiClient) &&
      !isOffline &&
      Boolean(currentNavTargetId) &&
      currentNavTargetId !== '__draft__' &&
      (navStack.length > 0 || !externalTask),
  });

  // Resolve the active TaskResource from local override -> detailQuery -> knownTasks -> externalTask -> draft
  const activeTask = useMemo<TaskResource | null>(() => {
    if (localTaskOverride && (!currentNavTargetId || localTaskOverride.id === currentNavTargetId)) {
      return localTaskOverride;
    }
    if (navStack.length > 0 && currentNavTargetId) {
      if (detailQuery.data && detailQuery.data.id === currentNavTargetId) {
        return detailQuery.data;
      }
      const fromExternalSub = (externalTask?.subtasks ?? []).find(
        (s) => s.id === currentNavTargetId || s.ref.toLowerCase() === currentNavTargetId.toLowerCase(),
      );
      if (fromExternalSub) return fromExternalSub;
      const fromKnown = findTaskInKnown(currentNavTargetId, knownTasks);
      if (fromKnown) return fromKnown;
      if (externalTask && externalTask.id === currentNavTargetId) {
        return externalTask;
      }
      return detailQuery.data ?? null;
    }
    if (detailQuery.data && (!externalTask || detailQuery.data.id === externalTask.id)) {
      if (!externalTask || detailQuery.data.version >= externalTask.version) {
        return detailQuery.data;
      }
    }
    if (externalTask) {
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

  // Materialize a non-empty Quick-Add expanded draft automatically (no Save button!)
  useEffect(() => {
    if (!draftState || !isDraftMode || draftMaterializingRef.current) {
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
      columnId: draftState.stageId,
      dueDate: draftState.dueDate,
      dueTime: draftState.dueTime,
      tags: draftState.tags,
      links: draftState.resolvedLinks,
      waitingOn: draftState.waitingOn,
      timezone,
      nowIso: (explicitNow ? explicitNow() : new Date()).toISOString(),
      queryClient,
    }).then((outcome) => {
      if ((outcome.status === 'sent' || outcome.status === 'queued') && outcome.data) {
        setLocalTaskOverride(outcome.data);
        setDraftState(null);
        onTaskUpdated?.(outcome.data);
      } else {
        draftMaterializingRef.current = false;
      }
    });
  }, [
    apiClient,
    draftState,
    explicitNow,
    isDraftMode,
    isOffline,
    onTaskUpdated,
    queryClient,
    queueEngine,
    stagingStore,
    timezone,
  ]);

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
  const titleDraftRef = useRef(titleDraft);
  const lastSavedTitleRef = useRef(activeTask?.title ?? '');
  const titleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [descriptionDraft, setDescriptionDraft] = useState(
    activeTask?.description ?? '',
  );
  const lastSavedDescriptionRef = useRef(activeTask?.description ?? '');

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
  const [creatingSubtask, setCreatingSubtask] = useState(false);
  const [returnLeadDaysText, setReturnLeadDaysText] = useState<string>(
    activeTask?.recurrence?.show_days_before_due !== undefined
      ? String(activeTask.recurrence.show_days_before_due)
      : '7',
  );
  const [busyFlag, setBusyFlag] = useState(false);
  const [inlineNotice, setInlineNotice] = useState<{
    readonly message: string;
    readonly isError?: boolean;
  } | null>(null);

  const activeTaskId = activeTask?.id ?? '';

  // Sync local form state when switching tasks (render-time sync, zero effect cascades)
  const [syncedTaskId, setSyncedTaskId] = useState(activeTaskId);
  const [syncedServerDescription, setSyncedServerDescription] = useState(
    activeTask?.description ?? '',
  );
  if (syncedTaskId !== activeTaskId) {
    setSyncedTaskId(activeTaskId);
    if (activeTask) {
      setTitleDraft(activeTask.title);
      setDescriptionDraft(activeTask.description ?? '');
      setSyncedServerDescription(activeTask.description ?? '');
      setReturnLeadDaysText(
        activeTask.recurrence?.show_days_before_due !== undefined
          ? String(activeTask.recurrence.show_days_before_due)
          : '7',
      );
      setNewSubtaskTitle('');
      setInlineNotice(null);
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

  useEffect(() => {
    if (!activeTask) return;
    lastSavedTitleRef.current = activeTask.title;
    lastSavedDescriptionRef.current = activeTask.description ?? '';
  }, [activeTaskId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!activeTask || markdownEditorOpen || activeConflict) return;
    lastSavedDescriptionRef.current = activeTask.description ?? '';
  }, [activeConflict, activeTask, markdownEditorOpen]);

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

  // Clear pending title debounce timer on unmount
  useEffect(() => {
    return () => {
      if (titleTimerRef.current) {
        clearTimeout(titleTimerRef.current);
      }
    };
  }, []);

  const reportNotice = useCallback(
    (message: string, isError = false) => {
      setInlineNotice({ message, isError });
      onNotice?.(message, isError);
    },
    [onNotice],
  );

  const applyUpdatedTask = useCallback(
    (updated: TaskResource) => {
      setLocalTaskOverride((prev) => ({
        ...updated,
        subtasks: updated.subtasks ?? (prev?.id === updated.id ? prev.subtasks : undefined),
      }));
      onTaskUpdated?.(updated);
    },
    [onTaskUpdated],
  );

  const commitDraftTask = useCallback(
    async (overrideTitle?: string) => {
      if (!draftState || draftMaterializingRef.current) return null;
      const finalTitle = (overrideTitle ?? titleDraftRef.current).trim();
      if (!finalTitle) return null;
      draftMaterializingRef.current = true;
      const outcome = await executeTaskCreate({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        title: finalTitle,
        columnId: draftState.stageId,
        dueDate: draftState.dueDate,
        dueTime: draftState.dueTime,
        tags: draftState.tags,
        links: draftState.resolvedLinks,
        waitingOn: draftState.waitingOn,
        timezone,
        nowIso: (explicitNow ? explicitNow() : new Date()).toISOString(),
        queryClient,
      });
      if ((outcome.status === 'sent' || outcome.status === 'queued') && outcome.data) {
        setLocalTaskOverride(outcome.data);
        setDraftState(null);
        lastSavedTitleRef.current = outcome.data.title;
        onTaskUpdated?.(outcome.data);
        return outcome.data;
      }
      draftMaterializingRef.current = false;
      if (outcome.status === 'error') {
        reportNotice(outcome.message, true);
      }
      return null;
    },
    [
      apiClient,
      draftState,
      explicitNow,
      isOffline,
      onTaskUpdated,
      queryClient,
      queueEngine,
      reportNotice,
      stagingStore,
      timezone,
    ],
  );

  /* ------------------------------------------------------------------------ */
  /* Autosave Mutation Handlers                                               */
  /* ------------------------------------------------------------------------ */

  const runScalarPatch = useCallback(
    async (
      patch: TaskScalarPatchFieldsPayload,
      displayLabel?: string,
      optimisticExtra?: Partial<TaskResource>,
    ) => {
      if (!activeTask) return;
      if (activeTask.id === '__draft__') {
        setDraftState((prev) =>
          prev
            ? {
                ...prev,
                ...(patch.title !== undefined ? { title: patch.title } : {}),
                ...(patch.column_id !== undefined ? { stageId: patch.column_id } : {}),
                ...(patch.due_date !== undefined
                  ? { dueDate: patch.due_date || undefined }
                  : {}),
                ...(patch.due_time !== undefined
                  ? { dueTime: patch.due_time || undefined }
                  : {}),
              }
            : prev,
        );
        return;
      }
      const res = await executeTaskScalarPatch({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        task: activeTask,
        patch,
        timezone,
        displayLabel,
        queryClient,
      });
      if (res.status === 'sent' && res.data) {
        applyUpdatedTask(res.data);
      } else if (res.status === 'queued') {
        setLocalTaskOverride((prev) => {
          const base = prev ?? activeTask;
          return {
            ...base,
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
                      ...(base.follow?.target_title
                        ? { target_title: base.follow.target_title }
                        : {}),
                    },
                  }
              : {}),
            ...optimisticExtra,
          };
        });
      } else if (res.status === 'error') {
        reportNotice(res.message, true);
      }
    },
    [
      activeTask,
      apiClient,
      applyUpdatedTask,
      isOffline,
      queryClient,
      queueEngine,
      reportNotice,
      stagingStore,
      timezone,
    ],
  );

  const flushTitleSave = useCallback(
    async (explicitValue?: string) => {
      if (titleTimerRef.current) {
        clearTimeout(titleTimerRef.current);
        titleTimerRef.current = null;
      }
      if (!activeTask) return;
      const trimmed = (explicitValue ?? titleDraftRef.current).trim();
      if (activeTask.id === '__draft__') {
        if (trimmed) {
          await commitDraftTask(trimmed);
        }
        return;
      }
      if (!trimmed) {
        setTitleDraft(lastSavedTitleRef.current);
        return;
      }
      if (trimmed === lastSavedTitleRef.current) {
        return;
      }
      lastSavedTitleRef.current = trimmed;
      await runScalarPatch({ title: trimmed }, `Rename "${trimmed}"`);
    },
    [activeTask, commitDraftTask, runScalarPatch],
  );

  const handleTitleChange = useCallback(
    (next: string) => {
      titleDraftRef.current = next;
      setTitleDraft(next);
      if (titleTimerRef.current) {
        clearTimeout(titleTimerRef.current);
      }
      if (activeTask?.id === '__draft__') {
        return;
      }
      titleTimerRef.current = setTimeout(() => {
        void flushTitleSave(next);
      }, TITLE_AUTOSAVE_DEBOUNCE_MS);
      if (
        typeof titleTimerRef.current === 'object' &&
        titleTimerRef.current !== null &&
        'unref' in titleTimerRef.current
      ) {
        (titleTimerRef.current as { unref?: () => void }).unref?.();
      }
    },
    [activeTask?.id, flushTitleSave],
  );

  const saveDescription = useCallback(
    async (nextMarkdown: string, ifMatchOverride?: string | null) => {
      if (!activeTask || activeTask.id === '__draft__') {
        setDescriptionDraft(nextMarkdown);
        return;
      }
      setDescriptionDraft(nextMarkdown);
      if (
        nextMarkdown === lastSavedDescriptionRef.current &&
        ifMatchOverride === undefined
      ) {
        return;
      }
      const res = await executeTaskDescriptionUpdate({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        task: activeTask,
        description: nextMarkdown,
        baseDescription: lastSavedDescriptionRef.current,
        ifMatchOverride,
        timezone,
        queryClient,
      });
      if (res.status === 'sent') {
        lastSavedDescriptionRef.current = res.data.description;
        setDescriptionDraft(res.data.description);
        applyUpdatedTask(res.data);
      } else if (res.status === 'queued') {
        lastSavedDescriptionRef.current = nextMarkdown;
        setLocalTaskOverride((prev) =>
          prev ? { ...prev, description: nextMarkdown } : { ...activeTask, description: nextMarkdown },
        );
      } else if (res.status === 'conflict') {
        setActiveConflict({
          taskId: activeTask.id,
          localDescription: nextMarkdown,
          serverDescription: res.serverDescription,
          serverEtag: res.serverEtag,
          pendingChangeId: null,
        });
        setConflictModalVisible(true);
      } else if (res.status === 'error') {
        reportNotice(res.message, true);
      }
    },
    [
      activeTask,
      apiClient,
      applyUpdatedTask,
      isOffline,
      queryClient,
      queueEngine,
      reportNotice,
      stagingStore,
      timezone,
    ],
  );

  const handleToggleComplete = useCallback(
    async (target: TaskResource) => {
      if (target.id === '__draft__') return;
      void Haptics.selectionAsync().catch(() => undefined);
      const currentlyDone = isTaskEffectivelyDone(target, today);
      if (currentlyDone) {
        const res = await executeTaskUncomplete({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: target,
          timezone,
          queryClient,
        });
        if (res.status === 'sent' && res.data) {
          if (target.id === activeTask?.id) {
            applyUpdatedTask(res.data);
          } else if (activeTask && activeTask.subtasks) {
            setLocalTaskOverride({
              ...activeTask,
              subtasks: activeTask.subtasks.map((s) =>
                s.id === target.id ? res.data! : s,
              ),
            });
          }
        } else if (res.status === 'queued') {
          const nextSub: TaskResource = { ...target, completed_at: undefined };
          if (target.id === activeTask?.id) {
            setLocalTaskOverride(nextSub);
          } else if (activeTask && activeTask.subtasks) {
            setLocalTaskOverride({
              ...activeTask,
              subtasks: activeTask.subtasks.map((s) =>
                s.id === target.id ? nextSub : s,
              ),
            });
          }
        } else if (res.status === 'error') {
          reportNotice(res.message, true);
        }
      } else {
        const nowIso = (explicitNow ? explicitNow() : new Date()).toISOString();
        const res = await executeTaskComplete({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: target,
          timezone,
          nowIso,
          queryClient,
        });
        if (res.status === 'sent' && res.data) {
          const { cascaded_subtask_ids: _ignored, ...clean } = res.data;
          if (target.id === activeTask?.id) {
            applyUpdatedTask(clean);
          } else if (activeTask && activeTask.subtasks) {
            setLocalTaskOverride({
              ...activeTask,
              subtasks: activeTask.subtasks.map((s) =>
                s.id === target.id ? clean : s,
              ),
            });
          }
        } else if (res.status === 'queued') {
          const nextSub: TaskResource = { ...target, completed_at: nowIso };
          if (target.id === activeTask?.id) {
            setLocalTaskOverride(nextSub);
          } else if (activeTask && activeTask.subtasks) {
            setLocalTaskOverride({
              ...activeTask,
              subtasks: activeTask.subtasks.map((s) =>
                s.id === target.id ? nextSub : s,
              ),
            });
          }
        } else if (res.status === 'error') {
          reportNotice(res.message, true);
        }
      }
    },
    [
      activeTask,
      apiClient,
      applyUpdatedTask,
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
        setDraftState((prev) => (prev ? { ...prev, stageId: stage.id } : prev));
        return;
      }
      void Haptics.selectionAsync().catch(() => undefined);
      const currentStage = stages.find((s) => s.id === activeTask.column_id);
      const res = await executeTaskMove({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        task: activeTask,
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
        setLocalTaskOverride({
          ...activeTask,
          column_id: stage.id,
          ...(stage.role === 'done' && !activeTask.completed_at
            ? { completed_at: (explicitNow ? explicitNow() : new Date()).toISOString() }
            : {}),
        });
      } else if (res.status === 'error') {
        reportNotice(res.message, true);
      }
    },
    [
      activeTask,
      apiClient,
      applyUpdatedTask,
      explicitNow,
      isOffline,
      queryClient,
      queueEngine,
      reportNotice,
      stages,
      stagingStore,
      timezone,
    ],
  );

  const handleChangeTags = useCallback(
    async (nextTags: string[]) => {
      if (!activeTask) return;
      const normalizedNext = normalizeTagList(nextTags);
      if (activeTask.id === '__draft__') {
        setDraftState((prev) => (prev ? { ...prev, tags: normalizedNext } : prev));
        return;
      }
      const prevSet = new Set(normalizeTagList(activeTask.tags));
      const nextSet = new Set(normalizedNext);
      const add = normalizedNext.filter((t) => !prevSet.has(t));
      const remove = [...prevSet].filter((t) => !nextSet.has(t));
      if (add.length === 0 && remove.length === 0) return;

      const res = await executeTaskListOps({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        task: activeTask,
        tags: {
          ...(add.length > 0 ? { add } : {}),
          ...(remove.length > 0 ? { remove } : {}),
        },
        timezone,
        displayLabel: `Update tags on "${activeTask.title}"`,
        queryClient,
      });
      if (res.status === 'sent' && res.data) {
        applyUpdatedTask(res.data);
      } else if (res.status === 'queued') {
        setLocalTaskOverride({ ...activeTask, tags: normalizedNext });
      } else if (res.status === 'error') {
        reportNotice(res.message, true);
      }
    },
    [
      activeTask,
      apiClient,
      applyUpdatedTask,
      isOffline,
      queryClient,
      queueEngine,
      reportNotice,
      stagingStore,
      timezone,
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
      const res = await executeTaskListOps({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        task: activeTask,
        waitingOn: { add: [item] },
        optimisticWaitingMeta: metaMap,
        timezone,
        displayLabel: `Update Waiting On for "${activeTask.title}"`,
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
        setLocalTaskOverride({
          ...activeTask,
          is_blocked: true,
          waiting_on: [...(activeTask.waiting_on ?? []), added],
        });
        return null;
      }
      if (res.status === 'error') {
        reportNotice(res.message, true);
        return res.message;
      }
      return null;
    },
    [
      activeTask,
      apiClient,
      applyUpdatedTask,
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
      const res = await executeTaskListOps({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        task: activeTask,
        waitingOn: {
          remove: [
            existing.kind === 'text'
              ? { kind: 'text', target_id: existing.target_id, label: existing.label }
              : { kind: existing.kind, target_id: existing.target_id },
          ],
        },
        timezone,
        displayLabel: `Remove blocker on "${activeTask.title}"`,
        queryClient,
      });
      if (res.status === 'sent' && res.data) {
        applyUpdatedTask(res.data);
      } else if (res.status === 'queued') {
        const nextList = (activeTask.waiting_on ?? []).filter(
          (w) => !(w.kind === existing.kind && w.target_id === existing.target_id),
        );
        setLocalTaskOverride({
          ...activeTask,
          is_blocked: nextList.length > 0,
          waiting_on: nextList,
        });
      } else if (res.status === 'error') {
        reportNotice(res.message, true);
      }
    },
    [
      activeTask,
      apiClient,
      applyUpdatedTask,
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
      const res = await executeTaskDismissDeletedBlocker({
        apiClient,
        isOffline,
        task: activeTask,
        targetId,
        queryClient,
      });
      if (res.status === 'sent' && res.data) {
        applyUpdatedTask(res.data);
      } else if (res.status === 'offline_blocked' || res.status === 'error') {
        reportNotice(res.message, true);
      }
    },
    [activeTask, apiClient, applyUpdatedTask, isOffline, queryClient, reportNotice],
  );

  const handleAddLink = useCallback(
    async (
      link: TaskLinkInputPayload,
      optimisticMeta?: Partial<TaskLinkResource>,
    ) => {
      if (!activeTask || activeTask.id === '__draft__') return;
      const key = `${link.kind}:${link.target_id}`;
      const metaMap = optimisticMeta ? new Map([[key, optimisticMeta]]) : undefined;
      const res = await executeTaskListOps({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        task: activeTask,
        links: { add: [link] },
        optimisticLinkMeta: metaMap,
        timezone,
        displayLabel: `Add link to "${activeTask.title}"`,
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
        setLocalTaskOverride({
          ...activeTask,
          links: [...(activeTask.links ?? []), added],
        });
      } else if (res.status === 'error') {
        reportNotice(res.message, true);
      }
    },
    [
      activeTask,
      apiClient,
      applyUpdatedTask,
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
      const res = await executeTaskListOps({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        task: activeTask,
        links: { remove: [{ kind: link.kind, target_id: link.target_id }] },
        timezone,
        displayLabel: `Remove link from "${activeTask.title}"`,
        queryClient,
      });
      if (res.status === 'sent' && res.data) {
        applyUpdatedTask(res.data);
      } else if (res.status === 'queued') {
        setLocalTaskOverride({
          ...activeTask,
          links: (activeTask.links ?? []).filter(
            (l) => !(l.kind === link.kind && l.target_id === link.target_id),
          ),
        });
      } else if (res.status === 'error') {
        reportNotice(res.message, true);
      }
    },
    [
      activeTask,
      apiClient,
      applyUpdatedTask,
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

  const handleAddSubtask = useCallback(async () => {
    if (!activeTask || activeTask.parent_id || activeTask.id === '__draft__') return;
    const trimmed = newSubtaskTitle.trim();
    if (!trimmed || creatingSubtask) return;
    setCreatingSubtask(true);
    try {
      const res = await executeTaskCreate({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        title: trimmed,
        parentId: activeTask.id,
        timezone,
        nowIso: (explicitNow ? explicitNow() : new Date()).toISOString(),
        queryClient,
      });
      if ((res.status === 'sent' || res.status === 'queued') && res.data) {
        setNewSubtaskTitle('');
        setLocalTaskOverride((prev) => {
          const base = prev ?? activeTask;
          const existing = base.subtasks ?? [];
          if (existing.some((s) => s.id === res.data!.id)) {
            return base;
          }
          return { ...base, subtasks: [...existing, res.data!] };
        });
      } else if (res.status === 'error') {
        reportNotice(res.message, true);
      }
    } finally {
      setCreatingSubtask(false);
    }
  }, [
    activeTask,
    apiClient,
    creatingSubtask,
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
      const res = await executeTaskStopRepeating({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        task: activeTask,
        timezone,
        queryClient,
      });
      if (res.status === 'sent' && res.data) {
        applyUpdatedTask(res.data);
        reportNotice(`Stopped repeating ${res.data.ref}`);
      } else if (res.status === 'queued') {
        setLocalTaskOverride({ ...activeTask, has_recurrence: false, recurrence: undefined });
        reportNotice('Queued stop repeating');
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

  const handleKeepAfterEventDeleted = useCallback(async () => {
    if (!activeTask || !activeTask.follow_event_deleted) return;
    setBusyFlag(true);
    try {
      const res = await executeTaskKeepAfterEventDeleted({
        apiClient,
        isOffline,
        task: activeTask,
        timezone,
        queryClient,
      });
      if (res.status === 'sent' && res.data) {
        applyUpdatedTask(res.data);
        reportNotice(`Kept ${res.data.ref}`);
      } else if (res.status === 'offline_blocked' || res.status === 'error') {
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
    reportNotice,
    timezone,
  ]);

  const handleShowNow = useCallback(async () => {
    if (!activeTask) return;
    setBusyFlag(true);
    try {
      const res = await executeTaskShowNow({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        task: activeTask,
        timezone,
        queryClient,
      });
      if (res.status === 'sent' && res.data) {
        applyUpdatedTask(res.data);
        reportNotice(`Moved ${res.data.ref} to Board`);
      } else if (res.status === 'queued') {
        setLocalTaskOverride({ ...activeTask, start_date: undefined });
        reportNotice(`Queued show now · ${activeTask.title}`);
      } else if (res.status === 'offline_blocked' || res.status === 'error') {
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

  const handleApplySnooze = useCallback(
    async (dueDate: string, dueTime?: string) => {
      if (!activeTask || activeTask.id === '__draft__') return;
      setSnoozeModalOpen(false);
      setCustomSnoozeOpen(false);
      const res = await executeTaskSnooze({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        task: activeTask,
        dueDate,
        dueTime,
        timezone,
        queryClient,
      });
      if (res.status === 'sent' && res.data) {
        applyUpdatedTask(res.data);
        reportNotice(`Snoozed · ${res.data.title}`);
      } else if (res.status === 'queued') {
        setLocalTaskOverride({
          ...activeTask,
          due_date: dueDate,
          ...(dueTime !== undefined ? { due_time: dueTime || undefined } : {}),
        });
        reportNotice(`Queued snooze · ${activeTask.title}`);
      } else if (res.status === 'error') {
        reportNotice(res.message, true);
      }
    },
    [
      activeTask,
      apiClient,
      applyUpdatedTask,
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
    setBusyFlag(true);
    try {
      const res = await executeTaskDelete({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        task: activeTask,
        queryClient,
      });
      if (res.status === 'sent' || res.status === 'queued') {
        onTaskDeleted?.(activeTask);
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
    isOffline,
    navStack.length,
    onClose,
    onTaskDeleted,
    queryClient,
    queueEngine,
    reportNotice,
    stagingStore,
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
    onClose?.();
  }, [flushTitleSave, onClose]);

  // Autocomplete suggestions for full-screen MarkdownEditorSheet
  const autocompleteSuggestions = useMemo<MarkdownAutocompleteSuggestions>(
    () => ({
      tasks: knownTasks
        .filter((t) => !t.deleted_at && !t.archived_at)
        .slice(0, 40)
        .map((t) => ({ id: t.id, ref: t.ref, title: t.title })),
      tags: normalizeTagList([
        ...(activeTask?.tags ?? []),
        ...knownTasks.flatMap((t) => t.tags ?? []),
      ]).map((path) => ({ path, count: 1 })),
      notes: [],
    }),
    [activeTask?.tags, knownTasks],
  );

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

  const modalShadow =
    effectiveSurface === 'inset' || effectiveSurface === 'hybrid'
      ? shadowTokenToStyle(shadows.shadowOverlay)
      : undefined;

  // Per-Surface-style card wrapper for clear visual distinction across inset / hybrid / flat / phone
  const renderSection = (content: React.ReactNode, key: string, sectionTestID?: string) => {
    if (effectiveSurface === 'inset') {
      return (
        <View
          key={key}
          testID={sectionTestID}
          style={[
            styles.insetCard,
            {
              backgroundColor: colors.bgElevated,
              borderColor: colors.borderHairline,
              borderRadius: radii.md,
              padding: spacing.md,
            },
            shadowTokenToStyle(shadows.shadowSheet),
          ]}
        >
          {content}
        </View>
      );
    }
    return (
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
  };

  if (!activeTask) {
    return (
      <View
        testID={testID}
        style={[
          styles.loadingContainer,
          {
            backgroundColor:
              effectiveSurface === 'inset' ? colors.bgChrome : colors.bgCanvas,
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
  const defaultDateTimeLabel = formatWallTime(defaultDateHHMM, dateTimePrefs);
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
    effectiveSurface === 'inset'
      ? {
          backgroundColor: colors.bgChrome,
          borderColor: colors.borderHairline,
          borderRadius: presentation === 'panel' ? activeMetrics.workSurfaceRadius : 0,
        }
      : effectiveSurface === 'hybrid'
        ? {
            backgroundColor: colors.bgCanvas,
            borderColor: colors.borderHairline,
            borderRadius: presentation === 'panel' ? activeMetrics.workSurfaceRadius : 0,
          }
        : effectiveSurface === 'flat'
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

  const applyTopInset = presentation === 'sheet' && layout.isPhone;

  return (
    <KeyboardAvoidingView
      behavior="padding"
      style={styles.keyboardRoot}
    >
      <View
        testID={testID}
        style={[
          styles.root,
          containerSurfaceStyle,
          presentation === 'panel' && {
            borderLeftWidth: effectiveSurface === 'inset' ? 0 : 1,
            borderWidth: effectiveSurface === 'inset' ? 1 : 0,
          },
          presentation === 'panel' && effectiveSurface === 'inset'
            ? shadowTokenToStyle(shadows.shadowSheet)
            : undefined,
        ]}
      >
        {/* Top bar: permanent T- ID, actions, close (NO Save button!) */}
        <View
          testID={`task-detail-surface-${effectiveSurface}`}
          style={[
            styles.topBar,
            {
              backgroundColor:
                effectiveSurface === 'inset' ? colors.bgElevated : colors.bgCanvas,
              borderBottomColor:
                effectiveSurface === 'flat'
                  ? colors.borderStrong
                  : colors.borderHairline,
              paddingTop: applyTopInset
                ? Math.max(spacing.sm, insets.top)
                : spacing.sm,
              paddingHorizontal: activeMetrics.contentPaddingHorizontal,
            },
          ]}
        >
          <View style={styles.topBarLeft}>
            {presentation === 'sheet' && onClose ? (
              <Pressable
                testID="task-detail-back-button"
                onPress={handleCloseSheet}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Close task"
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
                accessibilityLabel="Delete task"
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

        <ScrollView
          testID="task-detail-scroll"
          style={styles.scroll}
          contentContainerStyle={{
            paddingHorizontal: activeMetrics.contentPaddingHorizontal,
            paddingTop: effectiveSurface === 'inset' ? spacing.md : spacing.xs,
            paddingBottom: Math.max(spacing.xxxl, insets.bottom + spacing.xl),
            gap: effectiveSurface === 'inset' ? spacing.md : 0,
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

          {inlineNotice ? (
            <Text
              testID="task-detail-inline-notice"
              style={[
                typography.caption,
                {
                  color: inlineNotice.isError ? colors.statusErr : colors.textSecondary,
                  paddingVertical: 4,
                },
              ]}
            >
              {inlineNotice.message}
            </Text>
          ) : null}

          {/* 1. Checkbox + Editable Title */}
          {renderSection(
            <View style={styles.titleRow}>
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
              <TextInput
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

          {effectiveSurface !== 'inset' ? <HairlineDivider /> : null}

          {/* 2. Native Markdown Description -> Full-screen MarkdownEditorSheet */}
          {renderSection(
            <View style={styles.sectionBlock}>
              <View style={styles.sectionHeaderRow}>
                <Text style={[typography.micro, { color: colors.textMuted }]}>
                  DESCRIPTION
                </Text>
                {!readOnlyFields && !isDraftMode ? (
                  <Pressable
                    testID="task-detail-description-edit"
                    onPress={() => {
                      setMarkdownEditorRevision((r) => r + 1);
                      setMarkdownEditorOpen(true);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel="Edit Markdown description"
                    style={({ pressed }) => [
                      styles.smallActionBtn,
                      {
                        borderRadius: chipRadius,
                        borderColor: colors.borderHairline,
                        backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                      },
                    ]}
                  >
                    <Edit3 size={12} color={colors.accentText} strokeWidth={2} />
                    <Text style={[typography.caption, { color: colors.accentText }]}>
                      Edit
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              <NativeMarkdownView
                testID="task-detail-description-view"
                markdown={descriptionDraft}
                placeholder="Tap to add Markdown description…"
                editableCheckboxes={!readOnlyFields && !isDraftMode}
                onChangeMarkdown={(nextMd) => {
                  void saveDescription(nextMd);
                }}
                onPressTaskLink={(ref) => handleNavigateToTask(ref)}
                onPressNoteLink={onOpenNoteLink}
                onPressTag={onPressTag}
                onPressBody={
                  !readOnlyFields && !isDraftMode
                    ? () => {
                        setMarkdownEditorRevision((r) => r + 1);
                        setMarkdownEditorOpen(true);
                      }
                    : undefined
                }
              />
            </View>,
            'description',
            'task-detail-section-description',
          )}

          {effectiveSurface !== 'inset' ? <HairlineDivider /> : null}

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

          {effectiveSurface !== 'inset' ? <HairlineDivider /> : null}

          {/* 4. Schedule: Due date/time, Reminder, Snooze, Show on Board from, Recurrence, Event/Birthday Following */}
          {renderSection(
            <View style={styles.sectionBlock}>
              {/* Due date & time row */}
              <View style={styles.fieldGroup}>
                <Text style={[typography.micro, { color: colors.textMuted }]}>
                  DUE DATE & TIME
                </Text>
                <View style={styles.inlineActionRow}>
                  <Pressable
                    testID="task-detail-due-date-button"
                    disabled={readOnlyFields}
                    onPress={() => setDueDatePickerOpen(true)}
                    accessibilityRole="button"
                    accessibilityLabel="Pick due date"
                    style={({ pressed }) => [
                      styles.pickerTrigger,
                      {
                        borderRadius: controlRadius,
                        borderColor: colors.borderHairline,
                        backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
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
                      hitSlop={8}
                      accessibilityRole="button"
                      accessibilityLabel="Clear due date"
                      style={styles.clearSmallBtn}
                    >
                      <X size={15} color={colors.textMuted} strokeWidth={2} />
                    </Pressable>
                  ) : null}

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
                        ? formatWallTime(activeTask.due_time, dateTimePrefs)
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

          {effectiveSurface !== 'inset' ? <HairlineDivider /> : null}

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

          {effectiveSurface !== 'inset' ? <HairlineDivider /> : null}

          {/* 6. Subtasks (1 level deep, inline tick, same-sheet breadcrumb nav, + Add subtask) */}
          {!activeTask.parent_id ? (
            renderSection(
              <View testID="task-detail-subtasks-section" style={styles.sectionBlock}>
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
                      return (
                        <View
                          key={sub.id}
                          testID={`task-detail-subtask-row-${sub.id}`}
                          style={[
                            styles.subtaskRow,
                            {
                              borderRadius: controlRadius,
                              borderColor: colors.borderHairline,
                              backgroundColor: colors.bgSubtle,
                            },
                          ]}
                        >
                          <Pressable
                            testID={`task-detail-subtask-check-${sub.id}`}
                            disabled={readOnlyFields}
                            onPress={() => void handleToggleComplete(sub)}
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

                          <Pressable
                            testID={`task-detail-subtask-open-${sub.id}`}
                            onPress={() => handleNavigateToTask(sub.id)}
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
                        </View>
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
                      onSubmitEditing={() => void handleAddSubtask()}
                      placeholder="Add subtask"
                      placeholderTextColor={colors.textMuted}
                      returnKeyType="done"
                      editable={!creatingSubtask}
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
                        disabled={creatingSubtask}
                        onPress={() => void handleAddSubtask()}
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

          {effectiveSurface !== 'inset' ? <HairlineDivider /> : null}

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
            />,
            'waiting-on',
            'task-detail-section-waiting',
          )}

          {effectiveSurface !== 'inset' ? <HairlineDivider /> : null}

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
        </ScrollView>

        {/* Full-screen MarkdownEditorSheet Modal (#1116) */}
        <Modal
          visible={markdownEditorOpen}
          animationType="fade"
          supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
          onRequestClose={() => setMarkdownEditorOpen(false)}
        >
          {markdownEditorOpen ? (
            <MarkdownEditorSheet
              testID="task-detail-markdown-editor-sheet"
              visible={markdownEditorOpen}
              docKey={`${activeTask.id}:${markdownEditorRevision}`}
              initialMarkdown={descriptionDraft}
              revision={markdownEditorRevision}
              title={titleDraft || activeTask.title || 'Description'}
              placeholder="Add description in Markdown…"
              surface="task"
              autocompleteSuggestions={autocompleteSuggestions}
              onDone={(markdown) => {
                setMarkdownEditorOpen(false);
                void saveDescription(markdown);
              }}
              onClose={() => setMarkdownEditorOpen(false)}
              onOpenTask={(ref) => {
                setMarkdownEditorOpen(false);
                handleNavigateToTask(ref);
              }}
              onOpenNote={(id) => {
                setMarkdownEditorOpen(false);
                onOpenNoteLink?.(id);
              }}
              onFilterTag={onPressTag}
            />
          ) : null}
        </Modal>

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
            lastSavedDescriptionRef.current = serverDescription;
            setDescriptionDraft(serverDescription);
            setLocalTaskOverride((prev) => {
              const base = prev ?? activeTask;
              return {
                ...base,
                description: serverDescription,
                ...(serverEtag ? { etag: serverEtag } : {}),
              };
            });
            if (!isOffline && apiClient) {
              try {
                const fresh = await fetchTaskDetail(apiClient, {
                  idOrRef: activeTask.id,
                  timezone,
                  cacheStore,
                });
                lastSavedDescriptionRef.current = fresh.description;
                setDescriptionDraft(fresh.description);
                applyUpdatedTask(fresh);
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
            lastSavedDescriptionRef.current = description;
            setDescriptionDraft(description);
            if (!wasPendingDurable) {
              await saveDescription(description, serverEtag);
            } else {
              setLocalTaskOverride((prev) =>
                prev
                  ? {
                      ...prev,
                      description,
                      ...(serverEtag ? { etag: serverEtag } : {}),
                    }
                  : prev,
              );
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

        {/* Reminder picker modal */}
        <Modal
          visible={reminderModalOpen}
          transparent
          animationType="fade"
          supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
          onRequestClose={() => setReminderModalOpen(false)}
        >
          <Pressable
            testID="task-detail-reminder-backdrop"
            onPress={() => setReminderModalOpen(false)}
            style={[
              styles.modalBackdrop,
              { backgroundColor: overlayScrim[colorMode] },
            ]}
          >
            <Pressable
              testID="task-detail-reminder-modal"
              onPress={(e) => e.stopPropagation()}
              style={[
                styles.pickerModalCard,
                {
                  backgroundColor: colors.bgElevated,
                  borderColor: colors.borderStrong,
                  borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sheet,
                },
                modalShadow,
              ]}
            >
              <View
                style={[styles.pickerModalHeader, { borderBottomColor: colors.borderHairline }]}
              >
                <Bell size={15} color={colors.accentText} strokeWidth={2} />
                <Text
                  style={[
                    typography.bodySemibold,
                    { color: colors.textPrimary, flex: 1 },
                  ]}
                >
                  Reminder
                </Text>
                <Pressable onPress={() => setReminderModalOpen(false)} hitSlop={8}>
                  <X size={18} color={colors.textMuted} strokeWidth={2} />
                </Pressable>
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
            </Pressable>
          </Pressable>
        </Modal>

        {/* Snooze presets modal */}
        <Modal
          visible={snoozeModalOpen && !customSnoozeOpen}
          transparent
          animationType="fade"
          supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
          onRequestClose={() => setSnoozeModalOpen(false)}
        >
          <Pressable
            testID="task-detail-snooze-backdrop"
            onPress={() => setSnoozeModalOpen(false)}
            style={[
              styles.modalBackdrop,
              { backgroundColor: overlayScrim[colorMode] },
            ]}
          >
            <Pressable
              testID="task-detail-snooze-modal"
              onPress={(e) => e.stopPropagation()}
              style={[
                styles.pickerModalCard,
                {
                  backgroundColor: colors.bgElevated,
                  borderColor: colors.borderStrong,
                  borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sheet,
                },
                modalShadow,
              ]}
            >
              <View
                style={[styles.pickerModalHeader, { borderBottomColor: colors.borderHairline }]}
              >
                <Clock size={15} color={colors.statusWarn} strokeWidth={2} />
                <Text
                  style={[
                    typography.bodySemibold,
                    { color: colors.textPrimary, flex: 1 },
                  ]}
                >
                  Snooze
                </Text>
                <Pressable onPress={() => setSnoozeModalOpen(false)} hitSlop={8}>
                  <X size={18} color={colors.textMuted} strokeWidth={2} />
                </Pressable>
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
            </Pressable>
          </Pressable>
        </Modal>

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
    </KeyboardAvoidingView>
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
  modalBackdrop: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  pickerModalCard: {
    width: '100%',
    maxWidth: 360,
    borderWidth: 1,
    overflow: 'hidden',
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
});
