import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientContext, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import {
  CalendarClock,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Clock,
  Columns3,
  List,
  MoreHorizontal,
  Plus,
  Sun,
  X,
} from 'lucide-react-native';
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  Pressable,
  SectionList,
  StyleSheet,
  Text,
  View,
  type SectionListRenderItemInfo,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  CalendarDatePickerModal,
  calendarDateTimePrefsFromServer,
  getDeviceTimeZone,
  resolveTimeZone,
  type CalendarDateTimePreferences,
} from '@/calendar-primitives';
import {
  useOptionalCoreRuntime,
  useOptionalMobileRuntime,
  usePullToRefresh,
} from '@/core';
import { useBottomChromeInset, useResponsiveLayout } from '@/layout';
import {
  AppDrawer,
  AppDrawerTitleTrigger,
  ShellHeaderNewButton,
  createNoteWikilinkTarget,
  openInAppLink,
  useAppCreateRequest,
  resolveAppDrawerMode,
  useIsShellRouteActive,
  useOpenInAppTarget,
  useShellHeaderSlot,
  useShellRouteReselect,
  type ShellHeaderSlotConfig,
  type WorkspaceLinkTarget,
} from '@/navigation';
import type { PendingChangesEngine, TaskWaitingOnInputPayload } from '@/queue';
import type { CacheStore, DurableWave2StagingStore } from '@/storage';
import { setTabFocused } from '@/sync';
import {
  SwipeDismissSheet,
  confirmDiscardChanges,
  shadowTokenToStyle,
  showOfflineDeleteToast,
  showToast,
  showTrashToast,
  type SwipeSide,
} from '@/surfaces';
import { normalizeTag } from '@/tags';
import {
  chromeMetrics as designChromeMetrics,
  useTheme,
} from '@/theme';

import { TaskDetailPane, type TaskDeletedEventInfo } from './TaskDetailPane';
import {
  TaskListRow,
  type TaskDragEventPoint,
  type TaskListRowExtensionProps,
} from './TaskListRow';
import { TasksArchiveView, TasksTrashView } from './TasksArchiveTrashView';
import { TasksBoardView, type BoardTaskMoveEvent } from './TasksBoardView';
import { TasksBulkBar } from './TasksBulkBar';
import { TasksDrawerContent } from './TasksDrawerContent';
import {
  TasksQuickAddSheet,
  formatTaskCreatedUpcomingToast,
  type QuickAddContactCandidate,
  type TasksQuickAddExpandDraft,
} from './TasksQuickAddSheet';
import { TasksStageDialogs, type StageDialogMode } from './TasksStageDialogs';
import { TasksToolbar } from './TasksToolbar';
import {
  executeBulkTasks,
  executeEmptyTaskTrash,
  executeStageReorder,
  executeTaskComplete,
  executeTaskDelete,
  executeTaskListOps,
  executeTaskMove,
  executeTaskPermanentDelete,
  executeTaskRestore,
  executeTaskShowNow,
  executeTaskSnooze,
  executeTaskUnarchive,
  executeTaskUncomplete,
  restoreTasksIntoListCaches,
  useLocalToday,
  usePagedTasksQuery,
  useQuickAddContactsQuery,
  useTaskCountsQuery,
  useTaskPreferencesQuery,
  useTaskStagesQuery,
  useTaskTagsQuery,
  useTasksListPreferences,
  useTasksViewQuery,
  type TaskMutationOutcome,
  type TasksListPreferencesStore,
} from './tasks-queries';
import {
  buildTaskListSections,
  buildTaskSnoozePresets,
  buildTodaySections,
  buildUpcomingSections,
  filterTasksByTagsOr,
  isTaskEffectivelyDone,
  type DateReminderPreset,
  type TaskColumnResource,
  type TaskLinkResource,
  type TaskListSection,
  type TaskPriority,
  type TaskReminderDefaults,
  type TaskResource,
  type TaskWaitingOnResource,
  type TasksNavView,
  type TasksViewMode,
  type TimedReminderPreset,
} from './types';

export interface TasksBoardRenderContext {
  readonly stages: readonly TaskColumnResource[];
  readonly tasks: readonly TaskResource[];
  readonly today: string;
  readonly timezone: string;
  readonly dateTimePrefs: Partial<CalendarDateTimePreferences>;
  readonly isOffline: boolean;
  readonly refreshing: boolean;
  readonly onRefresh: () => void | Promise<void>;
  readonly onSelectTask?: (task: TaskResource) => void;
  readonly onToggleComplete: (task: TaskResource) => void;
  readonly onSnoozeTask: (task: TaskResource) => void;
  readonly onDeleteTask: (task: TaskResource) => void;
  readonly onPressAddInStage?: (stageId: string) => void;
}

export interface TasksScreenProps {
  /** Optional explicit API client override (defaults to `CoreRuntime.apiClient`). */
  readonly apiClient?: OutpostApiClient | null;
  /** Optional explicit `cache.db` override (defaults to `MobileRuntime.storage.cache`). */
  readonly cacheStore?: CacheStore | null;
  /** Optional explicit Pending Changes engine override (defaults to `MobileRuntime.queueEngine`). */
  readonly queueEngine?: PendingChangesEngine | null;
  /** Optional explicit Wave 2 staging store override (defaults to `MobileRuntime.wave2StagingStore`). */
  readonly stagingStore?: DurableWave2StagingStore | null;
  /** Optional per-device list preferences store override. */
  readonly preferencesStore?: TasksListPreferencesStore | null;
  /** Optional offline override (defaults to `CoreRuntime.reachability.status === 'offline'`). */
  readonly isOffline?: boolean;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => Date;
  /** Optional IANA timezone override (defaults to user `calendar_timezone` or device timezone). */
  readonly timezone?: string;
  /** Initial navigation view (defaults to `'all'`). */
  readonly initialView?: TasksNavView;
  /** Initial display mode on tablets (defaults to `'board'`; phones always render `'list'`). */
  readonly initialDisplayMode?: TasksViewMode;
  /** Extension seam: optional custom tablet Kanban Board renderer override. */
  readonly renderBoardView?: (ctx: TasksBoardRenderContext) => React.ReactNode;
  /** Optional custom `+ New` override; when omitted, opens `TasksQuickAddSheet`. */
  readonly onPressNewTask?: (context: {
    readonly view: TasksNavView;
    readonly stageId?: string;
  }) => void;
  /** Extension seam for #1124: expand quick-add draft into the full Task sheet. */
  readonly onExpandQuickAdd?: (draft: TasksQuickAddExpandDraft) => void;
  /** Extension seam for #1124: Task sheet open handler. */
  readonly onSelectTask?: (task: TaskResource) => void;
  /** Optional linked-item opener forwarded to `TaskDetailPane`. */
  readonly onOpenLink?: (link: TaskLinkResource) => void | Promise<void>;
  /** Extension seam: custom per-row gesture & multi-select props. */
  readonly getRowExtensionProps?: (task: TaskResource) => Partial<TaskListRowExtensionProps>;
  /** Optional bottom overlay slot rendered alongside/above the bulk bar. */
  readonly renderBottomOverlay?: () => React.ReactNode;
}

const VIEW_TITLES: Readonly<Record<TasksNavView, string>> = {
  all: 'All Tasks',
  today: 'Today',
  upcoming: 'Upcoming',
  archive: 'Archive',
  trash: 'Trash',
};

const LIST_DRAG_DEFAULT_ROW_HEIGHT = 72;
const LIST_DRAG_DEFAULT_HEADER_HEIGHT = 38;

function BoardViewExtensionSlot({
  renderBoardView,
  context,
}: {
  readonly renderBoardView: (ctx: TasksBoardRenderContext) => React.ReactNode;
  readonly context: TasksBoardRenderContext;
}) {
  return <>{renderBoardView(context)}</>;
}

function TasksScreenInner({
  apiClient: explicitApiClient,
  cacheStore: explicitCacheStore,
  queueEngine: explicitQueueEngine,
  stagingStore: explicitStagingStore,
  preferencesStore,
  isOffline: explicitOffline,
  now: explicitNow,
  timezone: explicitTimezone,
  initialView = 'all',
  initialDisplayMode = 'board',
  renderBoardView,
  onPressNewTask,
  onExpandQuickAdd,
  onSelectTask,
  onOpenLink,
  getRowExtensionProps,
  renderBottomOverlay,
}: TasksScreenProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const bottomChromeInset = useBottomChromeInset();
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, shadows, spacing, typography } = theme;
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

  const surfaceMetrics = theme.surfaceMetrics;
  const drawerMode = resolveAppDrawerMode(layout.windowWidth, layout.isPhone);
  const isRouteActive = useIsShellRouteActive('tasks');
  useEffect(() => {
    setTabFocused('tasks', isRouteActive);
    return () => {
      setTabFocused('tasks', false);
    };
  }, [isRouteActive]);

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
  const dateTimePrefs = useMemo(
    () => calendarDateTimePrefsFromServer(preferencesQuery.data),
    [preferencesQuery.data],
  );
  const today = useLocalToday(timezone, { now: explicitNow });

  const [activeView, setActiveView] = useState<TasksNavView>(initialView);
  const [activeTags, setActiveTags] = useState<readonly string[]>([]);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(
    () => drawerMode === 'persistent',
  );
  const [requestedDisplayMode, setRequestedDisplayMode] =
    useState<TasksViewMode>(initialDisplayMode);
  const [doneExpanded, setDoneExpanded] = useState<boolean>(false);
  const [openSwipeRow, setOpenSwipeRow] = useState<{
    readonly taskId: string;
    readonly side: SwipeSide;
  } | null>(null);
  const [snoozeTarget, setSnoozeTarget] = useState<TaskResource | null>(null);
  const [customSnoozePickerOpen, setCustomSnoozePickerOpen] = useState(false);
  const [pendingTaskIds, setPendingTaskIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [rowResetVersions, setRowResetVersions] = useState<Readonly<Record<string, number>>>(
    () => ({}),
  );
  const [emptyTrashBusy, setEmptyTrashBusy] = useState(false);

  const liveRuntimeRef = useRef({
    apiClient,
    queueEngine,
    stagingStore,
    isOffline,
  });
  useEffect(() => {
    liveRuntimeRef.current = {
      apiClient,
      queueEngine,
      stagingStore,
      isOffline,
    };
  }, [apiClient, isOffline, queueEngine, stagingStore]);

  const bumpRowResetVersion = useCallback((taskIds: string | readonly string[]) => {
    const list = typeof taskIds === 'string' ? [taskIds] : taskIds;
    if (list.length === 0) {
      return;
    }
    setRowResetVersions((prev) => {
      const next = { ...prev };
      for (const id of list) {
        next[id] = (next[id] ?? 0) + 1;
      }
      return next;
    });
  }, []);

  const emitNotice = useCallback((message: string, isError = false) => {
    showToast({
      message,
      tone: isError ? 'error' : 'neutral',
    });
  }, []);

  // #1123 Part 2 state: multi-select, bulk ops, Stage management, Quick-Add, List drag
  const [selectedTaskIds, setSelectedTaskIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [bulkBusy, setBulkBusy] = useState(false);
  const [stageDialogMode, setStageDialogMode] = useState<StageDialogMode | null>(null);
  const [quickAddState, setQuickAddState] = useState<{
    readonly visible: boolean;
    readonly stageId?: string;
  }>({ visible: false });
  // #1213 Phone unified multi-detent `+ New` sheet (Quick Add 360pt <-> Full draft TaskDetailPane max)
  const [createSheetState, setCreateSheetState] = useState<{
    readonly stage: 'quick' | 'full';
    readonly initialStageId?: string;
    readonly draft: TasksQuickAddExpandDraft;
    readonly quickSeedDraft: TasksQuickAddExpandDraft | null;
    readonly fullSeedDraft: TasksQuickAddExpandDraft | null;
    readonly submitting: boolean;
  } | null>(null);
  const [createMarkdownEditorOpen, setCreateMarkdownEditorOpen] = useState(false);
  const createCloseMarkdownRef = useRef<(() => Promise<void>) | null>(null);
  // #1124 / #1213 Full-parity autosaving Task detail sheet / tablet panel state
  const [activeDetailTaskId, setActiveDetailTaskId] = useState<string | null>(null);
  const [expandedQuickAddDraft, setExpandedQuickAddDraft] =
    useState<TasksQuickAddExpandDraft | null>(null);
  const [phoneDetailDirty, setPhoneDetailDirty] = useState(false);
  const [phoneDetailMarkdownOpen, setPhoneDetailMarkdownOpen] = useState(false);
  const phoneDetailCloseMarkdownRef = useRef<(() => Promise<void>) | null>(null);
  const detailFlushRef = useRef<(() => void) | null>(null);
  const handleRegisterDetailFlush = useCallback((fn: (() => void) | null) => {
    detailFlushRef.current = fn;
  }, []);
  const [liftedListTaskId, setLiftedListTaskId] = useState<string | null>(null);
  const [listDropTarget, setListDropTarget] = useState<{
    readonly taskId: string;
    readonly edge: 'before' | 'after';
  } | null>(null);
  const listRowHeightsRef = useRef<Map<string, number>>(new Map());
  const listSectionHeaderHeightsRef = useRef<Map<string, number>>(new Map());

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
        setPendingTaskIds((prev) => {
          if (!prev.has(taskId)) {
            return prev;
          }
          const next = new Set(prev);
          next.delete(taskId);
          return next;
        });
      }
    },
    [],
  );

  const { prefs: listPrefs, setPrefs: setListPrefs } = useTasksListPreferences({
    store: preferencesStore,
  });

  // Android tab-switching guardrail: dismiss overlay App Drawer when switching away from Tasks.
  const [prevRouteActive, setPrevRouteActive] = useState(isRouteActive);
  if (prevRouteActive !== isRouteActive) {
    setPrevRouteActive(isRouteActive);
    if (!isRouteActive && drawerMode === 'overlay') {
      setDrawerOpen(false);
    }
    if (!isRouteActive) {
      setOpenSwipeRow(null);
    }
  }

  const handleReselect = useCallback(() => {
    setOpenSwipeRow(null);
    setSnoozeTarget(null);
    if (drawerMode === 'overlay') {
      setDrawerOpen(false);
    }
  }, [drawerMode]);
  useShellRouteReselect('tasks', handleReselect);

  // Listen to "Open in Tasks" / "Open Tasks Trash" promotions from OverlayDetailHost.
  useOpenInAppTarget(
    'tasks',
    useCallback(
      (target: WorkspaceLinkTarget) => {
        setSelectedTaskIds(new Set());
        setOpenSwipeRow(null);
        setSnoozeTarget(null);
        setExpandedQuickAddDraft(null);
        if (drawerMode === 'overlay') {
          setDrawerOpen(false);
        }
        if (target.view === 'trash') {
          setActiveView('trash');
          setActiveDetailTaskId(null);
          return;
        }
        if (target.view === 'archive') {
          setActiveView('archive');
          setActiveDetailTaskId(target.id || null);
          return;
        }
        setActiveView('all');
        setActiveTags([]);
        setActiveDetailTaskId(target.id || null);
      },
      [drawerMode],
    ),
  );

  // ADR-0035: Board is strictly a tablet >= 768pt view in All Tasks.
  const canShowBoard = layout.canShowTasksBoard && activeView === 'all';
  const activeDisplayMode: TasksViewMode = canShowBoard
    ? requestedDisplayMode
    : 'list';

  // Live TanStack queries rooted under ['tasks', ...]
  const stagesQuery = useTaskStagesQuery(apiClient, timezone, {
    enabled: true,
    isOffline,
    cacheStore,
  });
  const countsQuery = useTaskCountsQuery(apiClient, timezone, {
    enabled: true,
    isOffline,
    cacheStore,
  });
  const tagsQuery = useTaskTagsQuery(apiClient, {
    enabled: true,
    isOffline,
    cacheStore,
  });
  const quickAddContactsQuery = useQuickAddContactsQuery(
    apiClient,
    !isOffline &&
      (quickAddState.visible ||
        createSheetState !== null ||
        activeDetailTaskId !== null ||
        expandedQuickAddDraft !== null ||
        selectedTaskIds.size === 1),
  );
  const quickAddContacts = useMemo<readonly QuickAddContactCandidate[]>(
    () => quickAddContactsQuery.data ?? EMPTY_QUICK_ADD_CONTACTS,
    [quickAddContactsQuery.data],
  );

  const stages = useMemo<readonly TaskColumnResource[]>(
    () => stagesQuery.data ?? [],
    [stagesQuery.data],
  );
  const stageMetaById = useMemo(() => {
    const map = new Map<string, { readonly name: string; readonly role?: string | null }>();
    for (const stage of stages) {
      map.set(stage.id, { name: stage.name, role: stage.role });
    }
    return map;
  }, [stages]);

  const isPagedView = activeView === 'archive' || activeView === 'trash';
  const listViewKind: 'all' | 'today' | 'upcoming' = isPagedView ? 'all' : activeView;

  const listTasksQuery = useTasksViewQuery(apiClient, {
    view: listViewKind,
    timezone,
    tags: activeView === 'all' ? activeTags : [],
    cacheStore,
    stageMetaById,
    isOffline,
    enabled: !isPagedView,
  });

  const archiveQuery = usePagedTasksQuery(apiClient, {
    view: 'archive',
    timezone,
    cacheStore,
    stageMetaById,
    isOffline,
    enabled: activeView === 'archive',
  });

  const trashQuery = usePagedTasksQuery(apiClient, {
    view: 'trash',
    timezone,
    cacheStore,
    stageMetaById,
    isOffline,
    enabled: activeView === 'trash' && !isOffline,
  });

  const rawListTasks = useMemo<readonly TaskResource[]>(
    () => listTasksQuery.data ?? [],
    [listTasksQuery.data],
  );

  // Client-side OR tag filter guarantees immediate response even while offline or switching cached queries.
  const filteredTasks = useMemo<readonly TaskResource[]>(() => {
    if (activeTags.length === 0) {
      return rawListTasks;
    }
    return filterTasksByTagsOr(rawListTasks, activeTags);
  }, [activeTags, rawListTasks]);

  const archiveTasks = useMemo<readonly TaskResource[]>(
    () => archiveQuery.data?.pages.flatMap((page) => page.items ?? []) ?? [],
    [archiveQuery.data],
  );

  const trashTasks = useMemo<readonly TaskResource[]>(
    () => trashQuery.data?.pages.flatMap((page) => page.items ?? []) ?? [],
    [trashQuery.data],
  );

  const trashRetentionDays = useMemo(() => {
    const apiDays = trashQuery.data?.pages.find(
      (page) => typeof page.retention_days === 'number' && page.retention_days > 0,
    )?.retention_days;
    return apiDays ?? 30;
  }, [trashQuery.data]);

  const sections = useMemo<readonly TaskListSection[]>(() => {
    if (activeView === 'today') {
      return buildTodaySections(filteredTasks, today);
    }
    if (activeView === 'upcoming') {
      return buildUpcomingSections(filteredTasks, today, dateTimePrefs);
    }
    return buildTaskListSections(filteredTasks, stages, {
      groupBy: listPrefs.groupBy,
      sortBy: listPrefs.sortBy,
      today,
    });
  }, [
    activeView,
    dateTimePrefs,
    filteredTasks,
    listPrefs.groupBy,
    listPrefs.sortBy,
    stages,
    today,
  ]);

  // Keep collapsed Done section header visible while passing empty data array so SectionList renders the header cleanly.
  const displayedSections = useMemo<readonly TaskListSection[]>(
    () =>
      sections.map((section) =>
        section.collapsible && !doneExpanded
          ? { ...section, data: [] }
          : section,
      ),
    [doneExpanded, sections],
  );

  const sectionTotalCountByKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const section of sections) {
      map.set(section.key, section.data.length);
    }
    return map;
  }, [sections]);

  const { refreshControl, refreshing, onRefresh } = usePullToRefresh({
    testID: 'tasks-refresh-control',
    onRefresh: async () => {
      await queryClient.invalidateQueries({ queryKey: ['tasks'] });
    },
  });

  /* ------------------------------------------------------------------------ */
  /* Mutations                                                                */
  /* ------------------------------------------------------------------------ */

  const emitCompleteUndoToast = useCallback(
    (input: {
      readonly task: TaskResource;
      readonly restoreSubtaskIds?: readonly string[];
      readonly expectedCompletionCount?: number;
      readonly queued: boolean;
    }) => {
      const { task, restoreSubtaskIds, expectedCompletionCount, queued } = input;
      showToast({
        id: `task-complete-${task.id}`,
        message: queued
          ? `Completed "${task.title}" · Offline`
          : `Completed "${task.title}"`,
        action: {
          label: 'Undo',
          undo: true,
          run: async () => {
            await runWithTaskPending(task.id, async () => {
              const live = liveRuntimeRef.current;
              const res = await executeTaskUncomplete({
                apiClient: live.apiClient,
                queueEngine: live.queueEngine,
                stagingStore: live.stagingStore,
                isOffline: live.isOffline,
                task,
                restoreSubtaskIds,
                expectedCompletionCount,
                timezone,
                queryClient,
              });
              if (res.status === 'error' || res.status === 'offline_blocked') {
                emitNotice(res.message, true);
              } else {
                bumpRowResetVersion(task.id);
              }
            });
          },
        },
      });
    },
    [bumpRowResetVersion, emitNotice, queryClient, runWithTaskPending, timezone],
  );

  const emitTaskDeleteToast = useCallback(
    (task: TaskResource, info: TaskDeletedEventInfo) => {
      const restoreOnServer = async () => {
        await runWithTaskPending(task.id, async () => {
          const live = liveRuntimeRef.current;
          const res = await executeTaskRestore({
            apiClient: live.apiClient,
            isOffline: live.isOffline,
            task,
            skipIfMatch: true,
            queryClient,
          });
          if (res.status === 'error' || res.status === 'offline_blocked') {
            emitNotice(res.message, true);
          } else {
            bumpRowResetVersion(task.id);
          }
        });
      };

      if (info.queuedOffline) {
        const activeQueue = liveRuntimeRef.current.queueEngine;
        if (info.mutationId && activeQueue) {
          showOfflineDeleteToast({
            id: `task-delete-${task.id}`,
            title: task.title,
            singularLabel: 'task',
            queueEngine: activeQueue,
            mutationIds: info.mutationId,
            onCancelled: () => {
              restoreTasksIntoListCaches(queryClient, [task]);
              bumpRowResetVersion(task.id);
            },
            onNeedsServerRestore: restoreOnServer,
            onUndoError: (err) => {
              emitNotice(
                err instanceof Error ? err.message : 'Could not undo delete.',
                true,
              );
            },
          });
          return;
        }
        showToast({
          id: `task-delete-${task.id}`,
          message: `Removed draft "${task.title}"`,
        });
        return;
      }

      showTrashToast({
        id: `task-delete-${task.id}`,
        title: task.title,
        singularLabel: 'task',
        onUndo: restoreOnServer,
        onUndoError: (err) => {
          emitNotice(
            err instanceof Error ? err.message : 'Could not restore task.',
            true,
          );
        },
      });
    },
    [bumpRowResetVersion, emitNotice, queryClient, runWithTaskPending],
  );

  const handleToggleComplete = useCallback(
    async (task: TaskResource): Promise<boolean> => {
      setOpenSwipeRow(null);
      const currentlyDone = isTaskEffectivelyDone(task, today);
      return runWithTaskPending(task.id, async () => {
        if (currentlyDone) {
          const res = await executeTaskUncomplete({
            apiClient,
            queueEngine,
            stagingStore,
            isOffline,
            task,
            timezone,
            queryClient,
          });
          if (res.status === 'error' || res.status === 'offline_blocked') {
            emitNotice(res.message, true);
            return false;
          }
          return true;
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
          emitCompleteUndoToast({
            task: res.data ?? task,
            restoreSubtaskIds: res.data?.cascaded_subtask_ids ?? undefined,
            queued: false,
          });
          return true;
        }
        if (res.status === 'queued') {
          emitCompleteUndoToast({
            task,
            expectedCompletionCount: (task.completion_count ?? 0) + 1,
            queued: true,
          });
          return true;
        }
        emitNotice(res.message, true);
        return false;
      });
    },
    [
      apiClient,
      emitCompleteUndoToast,
      emitNotice,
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

  const handleOpenSnooze = useCallback((task: TaskResource) => {
    setOpenSwipeRow(null);
    setSnoozeTarget(task);
  }, []);

  const handleApplySnooze = useCallback(
    async (dueDate: string, dueTime?: string) => {
      if (!snoozeTarget) {
        return;
      }
      const target = snoozeTarget;
      setSnoozeTarget(null);
      setCustomSnoozePickerOpen(false);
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
        if (res.status === 'sent') {
          emitNotice(`Snoozed · ${target.title}`);
        } else if (res.status === 'queued') {
          emitNotice(`Snoozed · ${target.title} · Offline`);
        } else if (res.status === 'error') {
          emitNotice(res.message, true);
        }
      });
    },
    [
      apiClient,
      emitNotice,
      isOffline,
      queryClient,
      queueEngine,
      runWithTaskPending,
      snoozeTarget,
      stagingStore,
      timezone,
    ],
  );

  const handleDeleteTask = useCallback(
    async (task: TaskResource): Promise<boolean> => {
      setOpenSwipeRow(null);
      return runWithTaskPending(task.id, async () => {
        const res = await executeTaskDelete({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task,
          queryClient,
        });
        if (res.status === 'sent') {
          emitTaskDeleteToast(task, { queuedOffline: false });
          return true;
        }
        if (res.status === 'queued') {
          emitTaskDeleteToast(task, {
            queuedOffline: true,
            mutationId: res.record?.id ?? null,
          });
          return true;
        }
        emitNotice(res.message, true);
        return false;
      });
    },
    [
      apiClient,
      emitNotice,
      emitTaskDeleteToast,
      isOffline,
      queryClient,
      queueEngine,
      runWithTaskPending,
      stagingStore,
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
        if (res.status === 'sent') {
          emitNotice(`Showing now · ${task.title}`);
        } else if (res.status === 'queued') {
          emitNotice(`Showing now · ${task.title} · Offline`);
        } else if (res.status === 'offline_blocked' || res.status === 'error') {
          emitNotice(res.message, true);
        }
      });
    },
    [apiClient, emitNotice, isOffline, queryClient, queueEngine, runWithTaskPending, stagingStore, timezone],
  );

  const handleUnarchive = useCallback(
    async (task: TaskResource) => {
      await runWithTaskPending(task.id, async () => {
        const res = await executeTaskUnarchive({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task,
          queryClient,
        });
        if (res.status === 'sent') {
          emitNotice(`Unarchived · ${task.title}`);
        } else if (res.status === 'queued') {
          emitNotice(`Unarchived · ${task.title} · Offline`);
        } else if (res.status === 'error') {
          emitNotice(res.message, true);
        }
      });
    },
    [apiClient, emitNotice, isOffline, queryClient, queueEngine, runWithTaskPending, stagingStore],
  );

  const handleRestore = useCallback(
    async (task: TaskResource) => {
      await runWithTaskPending(task.id, async () => {
        const res = await executeTaskRestore({
          apiClient,
          isOffline,
          task,
          queryClient,
        });
        if (res.status === 'sent') {
          emitNotice(`Restored · ${task.title}`);
        } else if (res.status === 'offline_blocked' || res.status === 'error') {
          emitNotice(res.message, true);
        }
      });
    },
    [apiClient, emitNotice, isOffline, queryClient, runWithTaskPending],
  );

  const handlePermanentDelete = useCallback(
    async (task: TaskResource) => {
      await runWithTaskPending(task.id, async () => {
        const res = await executeTaskPermanentDelete({
          apiClient,
          isOffline,
          task,
          queryClient,
        });
        if (res.status === 'sent') {
          emitNotice(`Deleted permanently · ${task.title}`);
        } else if (res.status === 'offline_blocked' || res.status === 'error') {
          emitNotice(res.message, true);
        }
      });
    },
    [apiClient, emitNotice, isOffline, queryClient, runWithTaskPending],
  );

  const handleEmptyTrash = useCallback(async () => {
    setEmptyTrashBusy(true);
    try {
      const res = await executeEmptyTaskTrash({
        apiClient,
        isOffline,
        queryClient,
      });
      if (res.status === 'sent') {
        emitNotice('Trash emptied');
      } else if (res.status === 'offline_blocked' || res.status === 'error') {
        emitNotice(res.message, true);
      }
    } finally {
      setEmptyTrashBusy(false);
    }
  }, [apiClient, emitNotice, isOffline, queryClient]);

  /* ------------------------------------------------------------------------ */
  /* Navigation & Header Slot                                                 */
  /* ------------------------------------------------------------------------ */

  const handleSelectView = useCallback(
    (nextView: TasksNavView) => {
      setActiveView(nextView);
      setOpenSwipeRow(null);
      setSelectedTaskIds(new Set());
      if (drawerMode === 'overlay') {
        setDrawerOpen(false);
      }
    },
    [drawerMode],
  );

  const handleToggleTag = useCallback((rawTag: string) => {
    const normalized = normalizeTag(rawTag) ?? rawTag;
    setActiveTags((prev) =>
      prev.includes(normalized)
        ? prev.filter((item) => item !== normalized)
        : [...prev, normalized],
    );
  }, []);

  const handleClearTags = useCallback(() => {
    setActiveTags([]);
  }, []);

  const handleToggleDrawer = useCallback(() => {
    setDrawerOpen((prev) => !prev);
  }, []);

  const handleSelectTaskInternal = useCallback(
    (task: TaskResource) => {
      if (onSelectTask) {
        onSelectTask(task);
        return;
      }
      setOpenSwipeRow(null);
      setExpandedQuickAddDraft(null);
      setActiveDetailTaskId(task.id);
    },
    [onSelectTask],
  );

  const handleOpenQuickAdd = useCallback(
    (stageId?: string) => {
      if (onPressNewTask) {
        onPressNewTask({ view: activeView, stageId });
        return;
      }
      if (layout.isPhone) {
        const emptyDraft: TasksQuickAddExpandDraft = {
          rawInput: '',
          title: '',
          stageId,
          tags: [],
          contacts: [],
          links: [],
          resolvedLinks: [],
          chips: [],
        };
        setCreateMarkdownEditorOpen(false);
        setCreateSheetState({
          stage: 'quick',
          initialStageId: stageId,
          draft: emptyDraft,
          quickSeedDraft: null,
          fullSeedDraft: null,
          submitting: false,
        });
        return;
      }
      setQuickAddState({ visible: true, stageId });
    },
    [activeView, layout.isPhone, onPressNewTask],
  );

  const handlePressNew = useCallback(() => {
    handleOpenQuickAdd();
  }, [handleOpenQuickAdd]);

  /* ------------------------------------------------------------------------ */
  /* #1123 Multi-Select, Bulk Ops, Board/List Drag & Stage Handlers           */
  /* ------------------------------------------------------------------------ */

  const selectableTasks = useMemo<readonly TaskResource[]>(() => {
    if (activeDisplayMode === 'board') {
      return filteredTasks.filter(
        (task) => !task.parent_id && !task.deleted_at && !task.archived_at,
      );
    }
    return displayedSections.flatMap((section) => section.data);
  }, [activeDisplayMode, displayedSections, filteredTasks]);

  const selectedTasks = useMemo<readonly TaskResource[]>(() => {
    if (selectedTaskIds.size === 0) {
      return [];
    }
    return filteredTasks.filter((t) => selectedTaskIds.has(t.id));
  }, [filteredTasks, selectedTaskIds]);

  const handleEnterMultiSelect = useCallback((task: TaskResource) => {
    setOpenSwipeRow(null);
    setSelectedTaskIds((prev) => {
      const next = new Set(prev);
      next.add(task.id);
      return next;
    });
  }, []);

  const handleToggleMultiSelect = useCallback((task: TaskResource) => {
    setSelectedTaskIds((prev) => {
      const next = new Set(prev);
      if (next.has(task.id)) {
        next.delete(task.id);
      } else {
        next.add(task.id);
      }
      return next;
    });
  }, []);

  const handleClearMultiSelect = useCallback(() => {
    setSelectedTaskIds(new Set());
  }, []);

  const handleSelectAllTasks = useCallback(() => {
    if (selectableTasks.length === 0) {
      return;
    }
    const capped = selectableTasks.slice(0, 100);
    setSelectedTaskIds(new Set(capped.map((t) => t.id)));
    if (selectableTasks.length > 100) {
      emitNotice('Selected first 100 tasks (max 100)');
    }
  }, [emitNotice, selectableTasks]);

  const handleBulkComplete = useCallback(async () => {
    if (selectedTasks.length === 0 || bulkBusy) {
      return;
    }
    const targets = selectedTasks.filter((t) => !isTaskEffectivelyDone(t, today));
    if (targets.length === 0) {
      return;
    }
    setBulkBusy(true);
    try {
      const nowIso = (explicitNow ? explicitNow() : new Date()).toISOString();
      const completed: {
        readonly task: TaskResource;
        readonly restoreSubtaskIds?: readonly string[];
        readonly expectedCompletionCount?: number;
        readonly queued: boolean;
      }[] = [];
      const failedIds = new Set<string>();
      let firstError: string | null = null;
      for (const target of targets) {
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
        if (res.status === 'sent') {
          completed.push({
            task: res.data ?? target,
            restoreSubtaskIds: res.data?.cascaded_subtask_ids ?? undefined,
            queued: false,
          });
        } else if (res.status === 'queued') {
          completed.push({
            task: target,
            expectedCompletionCount: (target.completion_count ?? 0) + 1,
            queued: true,
          });
        } else {
          failedIds.add(target.id);
          if (!firstError) {
            firstError = res.message;
          }
        }
      }
      if (completed.length > 0) {
        setSelectedTaskIds(failedIds.size > 0 ? failedIds : new Set());
        if (completed.length === 1) {
          emitCompleteUndoToast(completed[0]!);
        } else {
          const anyQueued = completed.some((c) => c.queued);
          showToast({
            message: anyQueued
              ? `Completed ${completed.length} tasks · Offline`
              : `Completed ${completed.length} tasks`,
            action: {
              label: 'Undo',
              undo: true,
              run: async () => {
                const live = liveRuntimeRef.current;
                let undoErr: string | null = null;
                const restoredIds: string[] = [];
                for (const entry of completed) {
                  const r = await executeTaskUncomplete({
                    apiClient: live.apiClient,
                    queueEngine: live.queueEngine,
                    stagingStore: live.stagingStore,
                    isOffline: live.isOffline,
                    task: entry.task,
                    restoreSubtaskIds: entry.restoreSubtaskIds,
                    expectedCompletionCount: entry.expectedCompletionCount,
                    timezone,
                    queryClient,
                  });
                  if (r.status === 'error' || r.status === 'offline_blocked') {
                    undoErr ??= r.message;
                  } else {
                    restoredIds.push(entry.task.id);
                  }
                }
                bumpRowResetVersion(restoredIds);
                if (undoErr) {
                  emitNotice(undoErr, true);
                }
              },
            },
          });
        }
      }
      if (firstError) {
        emitNotice(firstError, true);
      }
    } finally {
      setBulkBusy(false);
    }
  }, [
    apiClient,
    bulkBusy,
    bumpRowResetVersion,
    emitCompleteUndoToast,
    emitNotice,
    explicitNow,
    isOffline,
    queryClient,
    queueEngine,
    selectedTasks,
    stagingStore,
    timezone,
    today,
  ]);

  const handleBulkReopen = useCallback(async () => {
    if (selectedTasks.length === 0 || bulkBusy) {
      return;
    }
    const targets = selectedTasks.filter((t) => isTaskEffectivelyDone(t, today));
    if (targets.length === 0) {
      return;
    }
    setBulkBusy(true);
    try {
      const succeededTargets: TaskResource[] = [];
      const failedIds = new Set<string>();
      let anyQueued = false;
      let firstError: string | null = null;
      for (const target of targets) {
        const res = await executeTaskUncomplete({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: target,
          timezone,
          queryClient,
        });
        if (res.status === 'sent' || res.status === 'queued') {
          succeededTargets.push(target);
          if (res.status === 'queued') {
            anyQueued = true;
          }
        } else {
          failedIds.add(target.id);
          if (!firstError) {
            firstError = res.message;
          }
        }
      }
      if (succeededTargets.length > 0) {
        setSelectedTaskIds(failedIds.size > 0 ? failedIds : new Set());
        const base =
          succeededTargets.length === 1
            ? `Reopened "${succeededTargets[0]!.title}"`
            : `Reopened ${succeededTargets.length} tasks`;
        emitNotice(anyQueued ? `${base} · Offline` : base);
      }
      if (firstError) {
        emitNotice(firstError, true);
      }
    } finally {
      setBulkBusy(false);
    }
  }, [
    apiClient,
    bulkBusy,
    emitNotice,
    isOffline,
    queryClient,
    queueEngine,
    selectedTasks,
    stagingStore,
    timezone,
    today,
  ]);

  const handleBulkSnooze = useCallback(
    async (dueDate: string, dueTime?: string) => {
      if (selectedTasks.length === 0 || bulkBusy) {
        return;
      }
      const targets = [...selectedTasks];
      setBulkBusy(true);
      try {
        const succeededTargets: TaskResource[] = [];
        const failedIds = new Set<string>();
        let anyQueued = false;
        let firstError: string | null = null;
        for (const target of targets) {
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
            succeededTargets.push(target);
            if (res.status === 'queued') {
              anyQueued = true;
            }
          } else {
            failedIds.add(target.id);
            if (!firstError) {
              firstError = res.message;
            }
          }
        }
        if (succeededTargets.length > 0) {
          setSelectedTaskIds(failedIds.size > 0 ? failedIds : new Set());
          const base =
            succeededTargets.length === 1
              ? `Snoozed · ${succeededTargets[0]!.title}`
              : `Snoozed ${succeededTargets.length} tasks`;
          emitNotice(anyQueued ? `${base} · Offline` : base);
        }
        if (firstError) {
          emitNotice(firstError, true);
        }
      } finally {
        setBulkBusy(false);
      }
    },
    [
      apiClient,
      bulkBusy,
      emitNotice,
      isOffline,
      queryClient,
      queueEngine,
      selectedTasks,
      stagingStore,
      timezone,
    ],
  );

  const handleBulkMove = useCallback(
    async (stage: TaskColumnResource) => {
      if (selectedTasks.length === 0 || bulkBusy) {
        return;
      }
      setBulkBusy(true);
      try {
        const res = await executeBulkTasks({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          tasks: selectedTasks,
          action: 'move',
          columnId: stage.id,
          movesIntoDone: stage.role === 'done',
          timezone,
          queryClient,
        });
        if (res.status === 'error' || res.status === 'offline_blocked') {
          emitNotice(res.message, true);
        } else {
          setSelectedTaskIds(new Set());
          emitNotice(
            `Moved ${selectedTasks.length} ${selectedTasks.length === 1 ? 'task' : 'tasks'} to ${stage.name}`,
          );
        }
      } finally {
        setBulkBusy(false);
      }
    },
    [apiClient, bulkBusy, emitNotice, isOffline, queryClient, queueEngine, selectedTasks, stagingStore, timezone],
  );

  const handleBulkTag = useCallback(
    async (addTags: readonly string[], removeTags: readonly string[]) => {
      if (selectedTasks.length === 0 || (addTags.length === 0 && removeTags.length === 0)) {
        return;
      }
      setBulkBusy(true);
      try {
        const res = await executeBulkTasks({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          tasks: selectedTasks,
          action: 'tag',
          addTags,
          removeTags,
          timezone,
          queryClient,
        });
        if (res.status === 'error' || res.status === 'offline_blocked') {
          emitNotice(res.message, true);
        }
      } finally {
        setBulkBusy(false);
      }
    },
    [apiClient, emitNotice, isOffline, queryClient, queueEngine, selectedTasks, stagingStore, timezone],
  );

  const handleBulkPriority = useCallback(
    async (priority: TaskPriority) => {
      if (selectedTasks.length === 0 || bulkBusy) {
        return;
      }
      setBulkBusy(true);
      try {
        const res = await executeBulkTasks({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          tasks: selectedTasks,
          action: 'priority',
          priority,
          timezone,
          queryClient,
        });
        if (res.status === 'error' || res.status === 'offline_blocked') {
          emitNotice(res.message, true);
        } else {
          setSelectedTaskIds(new Set());
          emitNotice('Updated priority');
        }
      } finally {
        setBulkBusy(false);
      }
    },
    [apiClient, bulkBusy, emitNotice, isOffline, queryClient, queueEngine, selectedTasks, stagingStore, timezone],
  );

  const handleBulkDueDate = useCallback(
    async (dueDate: string) => {
      if (selectedTasks.length === 0 || bulkBusy) {
        return;
      }
      setBulkBusy(true);
      try {
        const res = await executeBulkTasks({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          tasks: selectedTasks,
          action: 'due_date',
          dueDate,
          timezone,
          queryClient,
        });
        if (res.status === 'error' || res.status === 'offline_blocked') {
          emitNotice(res.message, true);
        } else {
          setSelectedTaskIds(new Set());
          emitNotice(dueDate ? 'Updated due date' : 'Cleared due date');
        }
      } finally {
        setBulkBusy(false);
      }
    },
    [apiClient, bulkBusy, emitNotice, isOffline, queryClient, queueEngine, selectedTasks, stagingStore, timezone],
  );

  const handleBulkArchive = useCallback(async () => {
    if (selectedTasks.length === 0 || bulkBusy) {
      return;
    }
    setBulkBusy(true);
    try {
      const res = await executeBulkTasks({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        tasks: selectedTasks,
        action: 'archive',
        timezone,
        queryClient,
      });
      if (res.status === 'error' || res.status === 'offline_blocked') {
        emitNotice(res.message, true);
      } else {
        setSelectedTaskIds(new Set());
        emitNotice(
          `Archived ${selectedTasks.length} ${selectedTasks.length === 1 ? 'task' : 'tasks'}`,
        );
      }
    } finally {
      setBulkBusy(false);
    }
  }, [apiClient, bulkBusy, emitNotice, isOffline, queryClient, queueEngine, selectedTasks, stagingStore, timezone]);

  const handleBulkDelete = useCallback(async () => {
    if (selectedTasks.length === 0 || bulkBusy) {
      return;
    }
    const targets = [...selectedTasks];
    setBulkBusy(true);
    try {
      const res = await executeBulkTasks({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        tasks: targets,
        action: 'delete',
        timezone,
        queryClient,
      });
      if (res.status === 'error' || res.status === 'offline_blocked') {
        emitNotice(res.message, true);
        return;
      }

      setSelectedTaskIds(new Set());
      const singleTitle = targets.length === 1 ? targets[0]!.title : undefined;

      if (res.status === 'queued') {
        const taskByMutationId = new Map<string, TaskResource>();
        const recordsByTaskId = res.recordsByTaskId ?? {};
        for (const t of targets) {
          const rec = recordsByTaskId[t.id];
          if (rec?.id) {
            taskByMutationId.set(rec.id, t);
          }
        }
        const mutationIds = [...taskByMutationId.keys()];
        const discardedDraftCount = targets.length - mutationIds.length;
        const activeQueue = liveRuntimeRef.current.queueEngine;

        if (mutationIds.length > 0 && activeQueue) {
          const trashSingleTitle =
            mutationIds.length === 1
              ? taskByMutationId.get(mutationIds[0]!)?.title
              : undefined;
          showOfflineDeleteToast({
            count: mutationIds.length,
            singularLabel: 'task',
            singleTitle: trashSingleTitle,
            detail:
              discardedDraftCount > 0
                ? `Also removed ${discardedDraftCount} unsynced ${discardedDraftCount === 1 ? 'draft' : 'drafts'}`
                : undefined,
            queueEngine: activeQueue,
            mutationIds,
            onCancelled: (cancelledResults) => {
              const cancelledTasks = cancelledResults
                .map((item) => taskByMutationId.get(item.id))
                .filter((t): t is TaskResource => Boolean(t));
              restoreTasksIntoListCaches(queryClient, cancelledTasks);
              bumpRowResetVersion(cancelledTasks.map((t) => t.id));
            },
            onNeedsServerRestore: async (needsRestoreResults) => {
              const live = liveRuntimeRef.current;
              let firstErr: string | null = null;
              const restoredIds: string[] = [];
              for (const item of needsRestoreResults) {
                const taskToRestore = taskByMutationId.get(item.id);
                if (!taskToRestore) continue;
                const restoreRes = await executeTaskRestore({
                  apiClient: live.apiClient,
                  isOffline: live.isOffline,
                  task: taskToRestore,
                  skipIfMatch: true,
                  queryClient,
                });
                if (restoreRes.status === 'error' || restoreRes.status === 'offline_blocked') {
                  firstErr ??= restoreRes.message;
                } else {
                  restoredIds.push(taskToRestore.id);
                }
              }
              bumpRowResetVersion(restoredIds);
              if (firstErr) {
                emitNotice(firstErr, true);
              }
            },
            onUndoError: (err) => {
              emitNotice(
                err instanceof Error ? err.message : 'Could not undo delete.',
                true,
              );
            },
          });
        } else {
          showToast({
            message:
              targets.length === 1
                ? `Removed draft "${targets[0]!.title}"`
                : `Removed ${targets.length} drafts`,
          });
        }
        return;
      }

      showTrashToast({
        count: targets.length,
        singularLabel: 'task',
        singleTitle,
        onUndo: async () => {
          const live = liveRuntimeRef.current;
          let firstErr: string | null = null;
          const restoredIds: string[] = [];
          for (const taskToRestore of targets) {
            const restoreRes = await executeTaskRestore({
              apiClient: live.apiClient,
              isOffline: live.isOffline,
              task: taskToRestore,
              skipIfMatch: true,
              queryClient,
            });
            if (restoreRes.status === 'error' || restoreRes.status === 'offline_blocked') {
              firstErr ??= restoreRes.message;
            } else {
              restoredIds.push(taskToRestore.id);
            }
          }
          bumpRowResetVersion(restoredIds);
          if (firstErr) {
            emitNotice(firstErr, true);
          }
        },
        onUndoError: (err) => {
          emitNotice(
            err instanceof Error ? err.message : 'Could not restore tasks.',
            true,
          );
        },
      });
    } finally {
      setBulkBusy(false);
    }
  }, [
    apiClient,
    bulkBusy,
    bumpRowResetVersion,
    emitNotice,
    isOffline,
    queryClient,
    queueEngine,
    selectedTasks,
    stagingStore,
    timezone,
  ]);

  const handleBulkAddWaitingOn = useCallback(
    async (
      task: TaskResource,
      item: TaskWaitingOnInputPayload,
      optimisticMeta?: Partial<TaskWaitingOnResource>,
    ): Promise<string | null> => {
      const key = `${item.kind}:${item.kind === 'tag' ? (item.target_id ?? '').toLowerCase() : (item.target_id ?? item.label ?? '')}`;
      const metaMap = optimisticMeta ? new Map([[key, optimisticMeta]]) : undefined;
      const res = await executeTaskListOps({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        task,
        waitingOn: { add: [item] },
        optimisticWaitingMeta: metaMap,
        timezone,
        displayLabel: `Update Waiting On for "${task.title}"`,
        queryClient,
      });
      if (res.status === 'error' || res.status === 'offline_blocked') {
        emitNotice(res.message, true);
        return res.message;
      }
      return null;
    },
    [apiClient, emitNotice, isOffline, queryClient, queueEngine, stagingStore, timezone],
  );

  const handleBulkRemoveWaitingOn = useCallback(
    async (task: TaskResource, existing: TaskWaitingOnResource) => {
      const res = await executeTaskListOps({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline,
        task,
        waitingOn: {
          remove: [
            existing.kind === 'text'
              ? { kind: 'text', target_id: existing.target_id, label: existing.label }
              : { kind: existing.kind, target_id: existing.target_id },
          ],
        },
        timezone,
        displayLabel: `Remove blocker on "${task.title}"`,
        queryClient,
      });
      if (res.status === 'error' || res.status === 'offline_blocked') {
        emitNotice(res.message, true);
      }
    },
    [apiClient, emitNotice, isOffline, queryClient, queueEngine, stagingStore, timezone],
  );

  const handleBulkPromoteToTask = useCallback(
    async (task: TaskResource) => {
      if (!task.parent_id) {
        return;
      }
      await runWithTaskPending(task.id, async () => {
        const res = await executeTaskMove({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task,
          parentId: '',
          timezone,
          queryClient,
        });
        if (res.status === 'error' || res.status === 'offline_blocked') {
          emitNotice(res.message, true);
        } else {
          setSelectedTaskIds(new Set());
          emitNotice(
            res.status === 'queued'
              ? `Promoted ${task.ref} to a task · Offline`
              : `Promoted ${task.ref} to a task`,
          );
        }
      });
    },
    [apiClient, emitNotice, isOffline, queryClient, queueEngine, runWithTaskPending, stagingStore, timezone],
  );

  const handleBoardMoveTask = useCallback(
    async (event: BoardTaskMoveEvent) => {
      await runWithTaskPending(event.task.id, async () => {
        const res = await executeTaskMove({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: event.task,
          columnId: event.targetStage.id,
          beforeId: event.beforeId,
          afterId: event.afterId,
          movesIntoDone: event.movesIntoDone,
          movesOutOfDone: event.movesOutOfDone,
          timezone,
          nowIso: (explicitNow ? explicitNow() : new Date()).toISOString(),
          queryClient,
        });
        if (res.status === 'error' || res.status === 'offline_blocked') {
          emitNotice(res.message, true);
        } else if (event.movesIntoDone) {
          emitCompleteUndoToast({
            task: res.status === 'sent' && res.data ? res.data : event.task,
            restoreSubtaskIds:
              res.status === 'sent' ? res.data?.cascaded_subtask_ids ?? undefined : undefined,
            expectedCompletionCount:
              res.status === 'queued' ? (event.task.completion_count ?? 0) + 1 : undefined,
            queued: res.status === 'queued',
          });
        }
      });
    },
    [
      apiClient,
      emitCompleteUndoToast,
      emitNotice,
      explicitNow,
      isOffline,
      queryClient,
      queueEngine,
      runWithTaskPending,
      stagingStore,
      timezone,
    ],
  );

  const handleBoardMakeSubtask = useCallback(
    async (source: TaskResource, targetParent: TaskResource) => {
      await runWithTaskPending(source.id, async () => {
        const res = await executeTaskMove({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: source,
          parentId: targetParent.id,
          timezone,
          queryClient,
        });
        if (res.status === 'error' || res.status === 'offline_blocked') {
          emitNotice(res.message, true);
        } else {
          emitNotice(`Made ${source.ref} a subtask of ${targetParent.ref}`);
        }
      });
    },
    [apiClient, emitNotice, isOffline, queryClient, queueEngine, runWithTaskPending, stagingStore, timezone],
  );

  const handleBulkConvertToSubtask = useCallback(
    async (source: TaskResource, targetParent: TaskResource) => {
      setSelectedTaskIds(new Set());
      await handleBoardMakeSubtask(source, targetParent);
    },
    [handleBoardMakeSubtask],
  );

  const handleBoardReorderStage = useCallback(
    async (
      stage: TaskColumnResource,
      neighbor: { readonly before_id?: string; readonly after_id?: string },
    ) => {
      const res = await executeStageReorder({
        apiClient,
        isOffline,
        stage,
        beforeId: neighbor.before_id,
        afterId: neighbor.after_id,
        timezone,
        queryClient,
      });
      if (res.status === 'error' || res.status === 'offline_blocked') {
        emitNotice(res.message, true);
      }
    },
    [apiClient, emitNotice, isOffline, queryClient, timezone],
  );

  // S4: List drag target resolution accounting for measured Stage section headers,
  // variable row heights, cross-Stage boundaries (including empty Stages), and
  // omitting before/after neighbor IDs on non-manual sorts.
  const resolveListDragTarget = useCallback(
    (source: TaskResource, point: TaskDragEventPoint) => {
      if (activeView !== 'all' || listPrefs.groupBy !== 'stage') {
        return null;
      }

      type TimelineEntry =
        | {
            readonly kind: 'header';
            readonly stage: TaskColumnResource;
            readonly firstTask: TaskResource | null;
            readonly top: number;
            readonly bottom: number;
          }
        | {
            readonly kind: 'row';
            readonly task: TaskResource;
            readonly stage: TaskColumnResource;
            readonly top: number;
            readonly bottom: number;
          };

      const entries: TimelineEntry[] = [];
      let cursorY = 0;
      let sourceMidY: number | null = null;

      for (const sec of displayedSections) {
        if (!sec.stage) {
          continue;
        }
        const headerH =
          listSectionHeaderHeightsRef.current.get(sec.key) ??
          LIST_DRAG_DEFAULT_HEADER_HEIGHT;
        entries.push({
          kind: 'header',
          stage: sec.stage,
          firstTask: sec.data[0] ?? null,
          top: cursorY,
          bottom: cursorY + headerH,
        });
        cursorY += headerH;

        for (let rowIdx = 0; rowIdx < sec.data.length; rowIdx += 1) {
          const task = sec.data[rowIdx]!;
          const rowH =
            listRowHeightsRef.current.get(task.id) ?? LIST_DRAG_DEFAULT_ROW_HEIGHT;
          const rowGap =
            surfaceMetrics.itemUsesCard && rowIdx < sec.data.length - 1
              ? surfaceMetrics.itemGap
              : 0;
          const top = cursorY;
          const bottom = cursorY + rowH + rowGap;
          if (task.id === source.id) {
            sourceMidY = top + rowH / 2;
          }
          entries.push({
            kind: 'row',
            task,
            stage: sec.stage,
            top,
            bottom,
          });
          cursorY = bottom;
        }
      }

      if (sourceMidY === null || entries.length === 0) {
        return null;
      }

      const pointerY = Math.max(0, Math.min(cursorY - 1, sourceMidY + point.translationY));
      const hit =
        entries.find((e) => pointerY >= e.top && pointerY < e.bottom) ??
        entries[entries.length - 1];
      if (!hit) {
        return null;
      }

      if (hit.kind === 'header') {
        if (hit.stage.id === source.column_id) {
          // Dropped on own Stage header -> top of own Stage (if not already first).
          if (!hit.firstTask || hit.firstTask.id === source.id) {
            return null;
          }
          return {
            targetStage: hit.stage,
            targetTask: hit.firstTask,
            edge: 'before' as const,
          };
        }
        // Cross-Stage drop onto Stage B's header -> top (index 0) of Stage B!
        return {
          targetStage: hit.stage,
          targetTask: hit.firstTask,
          edge: 'before' as const,
        };
      }

      if (hit.task.id === source.id) {
        return null;
      }
      const mid = (hit.top + hit.bottom) / 2;
      const edge: 'before' | 'after' = pointerY < mid ? 'before' : 'after';
      return {
        targetStage: hit.stage,
        targetTask: hit.task,
        edge,
      };
    },
    [
      activeView,
      displayedSections,
      listPrefs.groupBy,
      surfaceMetrics.itemGap,
      surfaceMetrics.itemUsesCard,
    ],
  );

  const handleListRowDragUpdate = useCallback(
    (task: TaskResource, point: TaskDragEventPoint) => {
      const resolved = resolveListDragTarget(task, point);
      if (!resolved) {
        setListDropTarget(null);
        return;
      }
      const sameStage = resolved.targetStage.id === task.column_id;
      // Only show a row-level drop bar when the drop will actually use that row position
      // (manual sort, or same-Stage reorder which switches to manual sort).
      if (resolved.targetTask && (sameStage || listPrefs.sortBy === 'manual')) {
        setListDropTarget({ taskId: resolved.targetTask.id, edge: resolved.edge });
      } else {
        setListDropTarget(null);
      }
    },
    [listPrefs.sortBy, resolveListDragTarget],
  );

  const handleListRowDragEnd = useCallback(
    (task: TaskResource, point: TaskDragEventPoint) => {
      setLiftedListTaskId(null);
      setListDropTarget(null);
      const resolved = resolveListDragTarget(task, point);
      if (!resolved) {
        return;
      }
      const sameStage = resolved.targetStage.id === task.column_id;
      if (sameStage && listPrefs.sortBy !== 'manual') {
        setListPrefs({ sortBy: 'manual' });
        emitNotice('Switched sort to Manual to save order');
      }
      const sourceStage = stages.find((s) => s.id === task.column_id);
      const movesIntoDone =
        resolved.targetStage.role === 'done' && sourceStage?.role !== 'done';
      const movesOutOfDone =
        sourceStage?.role === 'done' && resolved.targetStage.role !== 'done';

      // Include neighbor IDs for manual sorts and intra-Stage manual reorders;
      // on cross-Stage drops under non-manual sorts send only column_id.
      const includeNeighbors =
        (sameStage || listPrefs.sortBy === 'manual') && resolved.targetTask !== null;
      void handleBoardMoveTask({
        task,
        targetStage: resolved.targetStage,
        beforeId:
          includeNeighbors && resolved.edge === 'before'
            ? resolved.targetTask?.id
            : undefined,
        afterId:
          includeNeighbors && resolved.edge === 'after'
            ? resolved.targetTask?.id
            : undefined,
        movesIntoDone,
        movesOutOfDone,
      });
    },
    [emitNotice, handleBoardMoveTask, listPrefs.sortBy, resolveListDragTarget, setListPrefs, stages],
  );

  const stageTaskCounts = useMemo<Readonly<Record<string, number>>>(() => {
    const counts: Record<string, number> = {};
    for (const task of filteredTasks) {
      if (!task.parent_id && !task.deleted_at && !task.archived_at) {
        counts[task.column_id] = (counts[task.column_id] ?? 0) + 1;
      }
    }
    return counts;
  }, [filteredTasks]);

  const headerSlot = useMemo<ShellHeaderSlotConfig>(
    () => ({
      title: (
        <AppDrawerTitleTrigger
          testID="tasks-list-picker"
          title={VIEW_TITLES[activeView]}
          open={drawerOpen}
          onPress={handleToggleDrawer}
          accessibilityLabel={`Tasks: ${VIEW_TITLES[activeView]}`}
        />
      ),
      rightActions: (
        <View style={styles.headerRightGroup}>
          {canShowBoard ? (
            <View
              testID="tasks-view-switcher"
              accessibilityRole="tablist"
              style={[
                styles.headerViewSwitch,
                {
                  borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgHover,
                },
              ]}
            >
              <Pressable
                testID="tasks-switch-list"
                onPress={() => setRequestedDisplayMode('list')}
                hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                accessibilityRole="tab"
                accessibilityLabel="List view"
                accessibilityState={{ selected: activeDisplayMode === 'list' }}
                style={[
                  styles.headerViewSwitchBtn,
                  {
                    borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.xs,
                    backgroundColor:
                      activeDisplayMode === 'list' ? colors.bgElevated : 'transparent',
                  },
                ]}
              >
                <List
                  size={14}
                  color={
                    activeDisplayMode === 'list'
                      ? colors.accentText
                      : colors.textSecondary
                  }
                  strokeWidth={2}
                />
                <Text
                  style={[
                    typography.caption,
                    {
                      color:
                        activeDisplayMode === 'list'
                          ? colors.accentText
                          : colors.textSecondary,
                    },
                  ]}
                >
                  List
                </Text>
              </Pressable>
              <Pressable
                testID="tasks-switch-board"
                onPress={() => setRequestedDisplayMode('board')}
                hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                accessibilityRole="tab"
                accessibilityLabel="Board view"
                accessibilityState={{ selected: activeDisplayMode === 'board' }}
                style={[
                  styles.headerViewSwitchBtn,
                  {
                    borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.xs,
                    backgroundColor:
                      activeDisplayMode === 'board' ? colors.bgElevated : 'transparent',
                  },
                ]}
              >
                <Columns3
                  size={14}
                  color={
                    activeDisplayMode === 'board'
                      ? colors.accentText
                      : colors.textSecondary
                  }
                  strokeWidth={2}
                />
                <Text
                  style={[
                    typography.caption,
                    {
                      color:
                        activeDisplayMode === 'board'
                          ? colors.accentText
                          : colors.textSecondary,
                    },
                  ]}
                >
                  Board
                </Text>
              </Pressable>
            </View>
          ) : null}

          <ShellHeaderNewButton
            testID="tasks-header-new-button"
            accessibilityLabel="New task"
            onPress={handlePressNew}
          />
        </View>
      ),
      hasAttachedStrip: false,
    }),
    [
      activeDisplayMode,
      activeView,
      canShowBoard,
      colors.accentText,
      colors.bgElevated,
      colors.bgHover,
      colors.borderHairline,
      colors.textSecondary,
      drawerOpen,
      effectiveSurface,
      handlePressNew,
      handleToggleDrawer,
      radii.sm,
      radii.xs,
      typography.caption,
    ],
  );

  const inShellHeader = useShellHeaderSlot('tasks', headerSlot);
  // Universal Create (long-press `+ New` in any App) → New Task opens Quick Add here.
  useAppCreateRequest('tasks', handlePressNew);

  /* ------------------------------------------------------------------------ */
  /* Virtualized SectionList renderers                                        */
  /* ------------------------------------------------------------------------ */

  const renderSectionHeader = useCallback(
    ({ section }: { readonly section: TaskListSection }) => {
      if (section.hideHeader) {
        return null;
      }
      const totalCount = sectionTotalCountByKey.get(section.key) ?? section.data.length;
      const isOverdue = section.tone === 'overdue';
      const isCollapsible = Boolean(section.collapsible);
      const headerBg = colors.bgSubtle;

      if (isCollapsible) {
        return (
          <View
            onLayout={(event) => {
              const h = event.nativeEvent.layout.height;
              if (h > 0) {
                listSectionHeaderHeightsRef.current.set(section.key, h);
              }
            }}
            style={[
              styles.sectionHeaderRow,
              {
                backgroundColor: headerBg,
                borderBottomColor: colors.borderHairline,
                paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
              },
            ]}
          >
            <Pressable
              testID={`tasks-section-header-${section.key}`}
              onPress={() => setDoneExpanded((prev) => !prev)}
              accessibilityRole="button"
              accessibilityLabel={`${section.title}, ${totalCount}`}
              accessibilityState={{ expanded: doneExpanded }}
              style={styles.sectionHeaderToggle}
            >
              {doneExpanded ? (
                <ChevronDown size={14} color={colors.textMuted} strokeWidth={2} />
              ) : (
                <ChevronRight size={14} color={colors.textMuted} strokeWidth={2} />
              )}
              <Text
                style={[
                  typography.caption,
                  styles.sectionTitle,
                  { color: colors.textSecondary },
                ]}
              >
                {section.title}
              </Text>
              <Text
                style={[typography.monoSmall, styles.tabular, { color: colors.textMuted }]}
              >
                {totalCount}
              </Text>
            </Pressable>

            {section.stage ? (
              <View style={styles.sectionHeaderActions}>
                <Pressable
                  testID={`tasks-stage-section-add-${section.stage.id}`}
                  onPress={() => handleOpenQuickAdd(section.stage!.id)}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={`Add task to ${section.stage.name} Stage`}
                  style={styles.sectionMenuBtn}
                >
                  <Plus size={15} color={colors.textSecondary} strokeWidth={2.2} />
                </Pressable>
                <Pressable
                  testID={`tasks-stage-section-menu-${section.stage.id}`}
                  onPress={() => setStageDialogMode({ kind: 'menu', stage: section.stage! })}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={`Manage ${section.stage.name} Stage`}
                  style={styles.sectionMenuBtn}
                >
                  <MoreHorizontal size={15} color={colors.textMuted} strokeWidth={2} />
                </Pressable>
              </View>
            ) : null}
          </View>
        );
      }

      return (
        <View
          testID={`tasks-section-header-${section.key}`}
          onLayout={(event) => {
            const h = event.nativeEvent.layout.height;
            if (h > 0) {
              listSectionHeaderHeightsRef.current.set(section.key, h);
            }
          }}
          style={[
            styles.sectionHeader,
            {
              backgroundColor: headerBg,
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: surfaceMetrics.contentPaddingHorizontal,
            },
          ]}
        >
          <Text
            style={[
              typography.caption,
              styles.sectionTitle,
              { color: isOverdue ? colors.statusErr : colors.textSecondary },
            ]}
          >
            {section.title}
          </Text>
          <Text
            style={[
              typography.monoSmall,
              styles.tabular,
              { color: isOverdue ? colors.statusErr : colors.textMuted },
            ]}
          >
            {totalCount}
          </Text>
          {section.stage ? (
            <View style={styles.sectionHeaderActions}>
              <Pressable
                testID={`tasks-stage-section-add-${section.stage.id}`}
                onPress={() => handleOpenQuickAdd(section.stage!.id)}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={`Add task to ${section.stage.name} Stage`}
                style={styles.sectionMenuBtn}
              >
                <Plus size={15} color={colors.textSecondary} strokeWidth={2.2} />
              </Pressable>
              <Pressable
                testID={`tasks-stage-section-menu-${section.stage.id}`}
                onPress={() => setStageDialogMode({ kind: 'menu', stage: section.stage! })}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={`Manage ${section.stage.name} Stage`}
                style={styles.sectionMenuBtn}
              >
                <MoreHorizontal size={15} color={colors.textMuted} strokeWidth={2} />
              </Pressable>
            </View>
          ) : null}
        </View>
      );
    },
    [
      colors.bgSubtle,
      colors.borderHairline,
      colors.statusErr,
      colors.textMuted,
      colors.textSecondary,
      doneExpanded,
      handleOpenQuickAdd,
      sectionTotalCountByKey,
      surfaceMetrics.contentPaddingHorizontal,
      typography.caption,
      typography.monoSmall,
    ],
  );

  const renderTaskItem = useCallback(
    ({ item, index, section }: SectionListRenderItemInfo<TaskResource, TaskListSection>) => {
      const isLast = index === section.data.length - 1;
      const extProps = getRowExtensionProps?.(item);
      const showStagePill =
        activeView === 'all' && listPrefs.groupBy !== 'stage'
          ? stageMetaById.get(item.column_id)?.name
          : undefined;
      const rowOpenSide =
        openSwipeRow?.taskId === item.id ? openSwipeRow.side : null;
      const isRowPending = pendingTaskIds.has(item.id);
      const isMultiSelected = selectedTaskIds.has(item.id);
      const multiSelectActive = selectedTaskIds.size > 0;
      const listDragEnabled = activeView === 'all' || activeView === 'today' || activeView === 'upcoming';
      const rowDropIndicator =
        listDropTarget?.taskId === item.id ? listDropTarget.edge : null;
      const isItemDone = isTaskEffectivelyDone(item, today);
      const hasDoneStage = stages.some((stage) => stage.role === 'done');
      const completeHidesInCurrentView =
        activeView === 'all' &&
        !doneExpanded &&
        listPrefs.groupBy !== 'none' &&
        (listPrefs.groupBy !== 'stage' || hasDoneStage);
      const completeRemovesRow =
        completeHidesInCurrentView &&
        !isItemDone &&
        !item.has_recurrence &&
        !item.follow;
      const rowResetKey = `${item.id}:${rowResetVersions[item.id] ?? 0}:${isItemDone ? 1 : 0}`;

      return (
        <TaskListRow
          task={item}
          today={today}
          dateTimePrefs={dateTimePrefs}
          stageName={showStagePill}
          isLast={isLast}
          disabled={isRowPending}
          multiSelected={isMultiSelected}
          multiSelectActive={multiSelectActive}
          lifted={liftedListTaskId === item.id}
          dropIndicator={rowDropIndicator}
          dragEnabled={listDragEnabled}
          resetKey={rowResetKey}
          completeRemovesRow={completeRemovesRow}
          deleteRemovesRow={true}
          openSwipeSide={rowOpenSide}
          onOpenSwipeSideChange={(nextSide) => {
            if (nextSide) {
              setOpenSwipeRow({ taskId: item.id, side: nextSide });
            } else if (openSwipeRow?.taskId === item.id) {
              setOpenSwipeRow(null);
            }
          }}
          onSelect={(t) => {
            if (multiSelectActive) {
              handleToggleMultiSelect(t);
              return;
            }
            handleSelectTaskInternal(t);
          }}
          onLongPressLift={(t) => {
            setOpenSwipeRow(null);
            setLiftedListTaskId(t.id);
          }}
          onLongPressReleaseWithoutDrag={(t) => {
            setLiftedListTaskId(null);
            setListDropTarget(null);
            handleEnterMultiSelect(t);
          }}
          onDragUpdate={handleListRowDragUpdate}
          onDragEnd={handleListRowDragEnd}
          onDragCancel={() => {
            setLiftedListTaskId(null);
            setListDropTarget(null);
          }}
          onRowLayout={(t, event) => {
            const h = event.nativeEvent.layout.height;
            if (h > 0) {
              listRowHeightsRef.current.set(t.id, h);
            }
          }}
          onToggleComplete={handleToggleComplete}
          onSnooze={handleOpenSnooze}
          onDelete={handleDeleteTask}
          trailingAccessory={
            activeView === 'upcoming' ? (
              <Pressable
                testID={`tasks-show-now-${item.id}`}
                disabled={isRowPending}
                onPress={(event) => {
                  event.stopPropagation();
                  void handleShowNow(item);
                }}
                accessibilityRole="button"
                accessibilityLabel={`Show ${item.title} now`}
                style={({ pressed }) => [
                  styles.showNowButton,
                  {
                    borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  },
                ]}
              >
                <Text style={[typography.caption, { color: colors.accentText }]}>
                  Show now
                </Text>
              </Pressable>
            ) : undefined
          }
          {...extProps}
        />
      );
    },
    [
      activeView,
      colors.accentText,
      colors.bgHover,
      colors.bgSubtle,
      colors.borderHairline,
      dateTimePrefs,
      doneExpanded,
      effectiveSurface,
      getRowExtensionProps,
      handleDeleteTask,
      handleEnterMultiSelect,
      handleListRowDragEnd,
      handleListRowDragUpdate,
      handleOpenSnooze,
      handleSelectTaskInternal,
      handleShowNow,
      handleToggleComplete,
      handleToggleMultiSelect,
      liftedListTaskId,
      listDropTarget,
      listPrefs.groupBy,
      openSwipeRow,
      pendingTaskIds,
      radii.sm,
      radii.xs,
      rowResetVersions,
      selectedTaskIds,
      stageMetaById,
      stages,
      today,
      typography.caption,
    ],
  );

  /* ------------------------------------------------------------------------ */
  /* Snooze Preset Sheet                                                      */
  /* ------------------------------------------------------------------------ */

  const snoozePresets = useMemo(
    () =>
      snoozeTarget
        ? buildTaskSnoozePresets({
            today,
            now: explicitNow ? explicitNow() : new Date(),
            timezone,
            timeFormat: dateTimePrefs.timeFormat ?? '12h',
            dateFormat: dateTimePrefs.dateFormat,
            taskDueDate: snoozeTarget.due_date,
            taskDueTime: snoozeTarget.due_time,
          })
        : [],
    [
      dateTimePrefs.dateFormat,
      dateTimePrefs.timeFormat,
      explicitNow,
      snoozeTarget,
      timezone,
      today,
    ],
  );

  const drawerContent = useMemo(
    () => (
      <TasksDrawerContent
        activeView={activeView}
        counts={countsQuery.data ?? null}
        tags={tagsQuery.data ?? []}
        activeTags={activeTags}
        isLoadingTags={tagsQuery.isLoading}
        isTagsError={tagsQuery.isError}
        onRetryTags={() => void tagsQuery.refetch()}
        onSelectView={handleSelectView}
        onToggleTag={handleToggleTag}
        onClearTags={handleClearTags}
      />
    ),
    [
      activeTags,
      activeView,
      countsQuery.data,
      handleClearTags,
      handleSelectView,
      handleToggleTag,
      tagsQuery,
    ],
  );

  const sheetShadow = surfaceMetrics.workSurfaceUsesShadow
    ? shadowTokenToStyle(shadows.shadowSheet)
    : undefined;

  const listExtraData = useMemo(
    () => ({
      listDropTarget,
      liftedListTaskId,
      openSwipeRow,
      selectedTaskIds,
      pendingTaskIds,
      doneExpanded,
      rowResetVersions,
    }),
    [
      doneExpanded,
      liftedListTaskId,
      listDropTarget,
      openSwipeRow,
      pendingTaskIds,
      rowResetVersions,
      selectedTaskIds,
    ],
  );

  const isListLoading = listTasksQuery.isLoading && rawListTasks.length === 0;
  const totalSectionTasks = sections.reduce((acc, sec) => acc + sec.data.length, 0);

  const emptyIcon =
    activeView === 'today' ? (
      <Sun size={26} color={colors.textMuted} strokeWidth={1.6} />
    ) : activeView === 'upcoming' ? (
      <CalendarClock size={26} color={colors.textMuted} strokeWidth={1.6} />
    ) : (
      <CheckSquare size={26} color={colors.textMuted} strokeWidth={1.6} />
    );

  const emptyHeadline =
    activeView === 'today'
      ? 'Nothing due today'
      : activeView === 'upcoming'
        ? 'No upcoming tasks'
        : activeTags.length > 0
          ? 'No tasks match those tags'
          : 'No tasks yet';

  const handleExpandQuickAddInternal = useCallback(
    (draft: TasksQuickAddExpandDraft) => {
      if (onExpandQuickAdd) {
        onExpandQuickAdd(draft);
        return;
      }
      if (layout.isPhone) {
        setCreateSheetState((prev) =>
          prev
            ? {
                ...prev,
                stage: 'full',
                draft,
                fullSeedDraft: draft,
              }
            : {
                stage: 'full',
                initialStageId: draft.stageId,
                draft,
                quickSeedDraft: null,
                fullSeedDraft: draft,
                submitting: false,
              },
        );
        return;
      }
      setQuickAddState({ visible: false });
      setActiveDetailTaskId(null);
      setExpandedQuickAddDraft(draft);
    },
    [layout.isPhone, onExpandQuickAdd],
  );

  const handleQuickCreateDraftChange = useCallback(
    (draft: TasksQuickAddExpandDraft) => {
      setCreateSheetState((prev) =>
        prev
          ? {
              ...prev,
              draft,
            }
          : prev,
      );
    },
    [],
  );

  const handleFullCreateDraftChange = useCallback(
    (draft: TasksQuickAddExpandDraft) => {
      setCreateSheetState((prev) =>
        prev
          ? {
              ...prev,
              draft,
            }
          : prev,
      );
    },
    [],
  );

  const defaultCreateStageId = useMemo(
    () => stages.find((s) => s.role === 'inbox')?.id ?? stages[0]?.id,
    [stages],
  );

  const isCreateSheetDirty = useMemo(() => {
    if (!createSheetState) return false;
    return isCreateTaskDraftDirty(
      createSheetState.draft,
      createSheetState.initialStageId,
      defaultCreateStageId,
    );
  }, [createSheetState, defaultCreateStageId]);

  const handleCollapseCreateToQuickAdd = useCallback(() => {
    setCreateSheetState((prev) =>
      prev
        ? {
            ...prev,
            stage: 'quick',
            quickSeedDraft: prev.draft,
          }
        : prev,
    );
  }, []);

  const handleCloseCreateSheetExplicit = useCallback(() => {
    if (createMarkdownEditorOpen) {
      void createCloseMarkdownRef.current?.();
      return;
    }
    if (isCreateSheetDirty) {
      void confirmDiscardChanges().then((ok) => {
        if (ok) {
          setCreateMarkdownEditorOpen(false);
          setCreateSheetState(null);
        }
      });
      return;
    }
    setCreateMarkdownEditorOpen(false);
    setCreateSheetState(null);
  }, [createMarkdownEditorOpen, isCreateSheetDirty]);

  const handleCreateSubmittingChange = useCallback((submitting: boolean) => {
    setCreateSheetState((prev) =>
      prev && prev.submitting !== submitting ? { ...prev, submitting } : prev,
    );
  }, []);

  const handleQuickAddCreated = useCallback(
    (outcome: TaskMutationOutcome<TaskResource>) => {
      const createdTask =
        outcome.status === 'sent' || outcome.status === 'queued'
          ? outcome.data
          : undefined;
      const upcomingMsg = formatTaskCreatedUpcomingToast(
        createdTask,
        today,
        dateTimePrefs,
      );
      if (upcomingMsg) {
        emitNotice(upcomingMsg);
      } else if (outcome.status === 'queued') {
        emitNotice('Task saved offline — will sync when online');
      } else if (outcome.status === 'sent' && outcome.data) {
        emitNotice(`Added · ${outcome.data.title}`);
      }
    },
    [dateTimePrefs, emitNotice, today],
  );

  const handleCloseDetailPane = useCallback(() => {
    detailFlushRef.current?.();
    setActiveDetailTaskId(null);
    setExpandedQuickAddDraft(null);
    setPhoneDetailDirty(false);
    setPhoneDetailMarkdownOpen(false);
  }, []);

  const handleDefaultOpenTaskLink = useCallback(
    (link: TaskLinkResource) => {
      if (link.status === 'deleted') {
        emitNotice('This linked item was deleted.');
        return;
      }
      const id =
        link.kind === 'task' ? link.task_ref || link.target_id : link.target_id;
      if (!id.trim()) {
        return;
      }
      const result = openInAppLink(
        `outpost-item://${encodeURIComponent(link.kind)}/${encodeURIComponent(id)}`,
        { label: link.title },
      );
      if (!result.handled) {
        emitNotice('Could not open this linked item.');
      }
    },
    [emitNotice],
  );

  const resolvedOnOpenLink = onOpenLink ?? handleDefaultOpenTaskLink;

  const handleOpenNoteLink = useCallback(
    (target: string, alias?: string) => {
      const clean = target.trim();
      if (!clean) {
        return;
      }
      const result = openInAppLink(createNoteWikilinkTarget(clean, alias));
      if (!result.handled) {
        emitNotice('Could not open this note link.');
      }
    },
    [emitNotice],
  );

  const reminderDefaults = useMemo<TaskReminderDefaults>(
    () => ({
      timed:
        (preferencesQuery.data?.tasks_default_timed_reminder as
          | TimedReminderPreset
          | undefined) ?? 'at_time',
      date:
        (preferencesQuery.data?.tasks_default_date_reminder as
          | DateReminderPreset
          | undefined) ?? 'none',
      dateTime: preferencesQuery.data?.tasks_date_reminder_time || '09:00',
    }),
    [preferencesQuery.data],
  );

  const activeDetailTask = useMemo<TaskResource | null>(() => {
    if (!activeDetailTaskId) {
      return null;
    }
    const targetLower = activeDetailTaskId.trim().toLowerCase();
    const pools = [filteredTasks, rawListTasks, archiveTasks, trashTasks];
    for (const pool of pools) {
      for (const t of pool) {
        if (t.id === activeDetailTaskId || t.ref.toLowerCase() === targetLower) {
          return t;
        }
        for (const sub of t.subtasks ?? []) {
          if (sub.id === activeDetailTaskId || sub.ref.toLowerCase() === targetLower) {
            return sub;
          }
        }
      }
    }
    return null;
  }, [activeDetailTaskId, archiveTasks, filteredTasks, rawListTasks, trashTasks]);

  const showDetailPane = activeDetailTaskId !== null || expandedQuickAddDraft !== null;
  const showTabletDetailPanel = showDetailPane && !layout.isPhone;
  const showPhoneDetailModal = showDetailPane && layout.isPhone;

  useEffect(() => {
    if (!showPhoneDetailModal) {
      return;
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (phoneDetailDirty) {
        void confirmDiscardChanges().then((ok) => {
          if (ok) {
            handleCloseDetailPane();
          }
        });
        return true;
      }
      handleCloseDetailPane();
      return true;
    });
    return () => {
      sub.remove();
    };
  }, [handleCloseDetailPane, phoneDetailDirty, showPhoneDetailModal]);

  const boardContext: TasksBoardRenderContext = {
    stages,
    tasks: filteredTasks,
    today,
    timezone,
    dateTimePrefs,
    isOffline,
    refreshing,
    onRefresh,
    onSelectTask: handleSelectTaskInternal,
    onToggleComplete: (t) => void handleToggleComplete(t),
    onSnoozeTask: handleOpenSnooze,
    onDeleteTask: (t) => void handleDeleteTask(t),
    onPressAddInStage: (stageId) => handleOpenQuickAdd(stageId),
  };

  return (
    <View
      testID="tasks-screen"
      style={[
        styles.root,
        {
          backgroundColor: colors.bgChrome,
        },
      ]}
    >
      <AppDrawer
        testID="tasks-app-drawer"
        title="Tasks"
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        drawerContent={drawerContent}
      >
        <View style={styles.tabletSplitRow}>
          <View
            testID="tasks-work-surface"
            style={[
              styles.workSurface,
              {
                backgroundColor: colors.bgCanvas,
                margin: surfaceMetrics.workSurfaceMargin,
                borderRadius: surfaceMetrics.workSurfaceRadius,
                borderWidth: surfaceMetrics.workSurfaceBorderWidth,
                borderColor:
                  surfaceMetrics.workSurfaceBorderWidth > 0
                    ? colors.borderHairline
                    : 'transparent',
              },
              sheetShadow,
            ]}
          >
          <View
            style={[
              styles.workSurfaceInner,
              surfaceMetrics.workSurfaceRadius > 0
                ? {
                    borderRadius: surfaceMetrics.workSurfaceRadius,
                    overflow: 'hidden',
                  }
                : undefined,
            ]}
          >
            {activeView === 'all' && activeDisplayMode === 'list' ? (
              <TasksToolbar
                groupBy={listPrefs.groupBy}
                sortBy={listPrefs.sortBy}
                activeTags={activeTags}
                showListControls={true}
                viewMode={activeDisplayMode}
                canShowBoard={!inShellHeader && canShowBoard}
                onChangeGroupBy={(next) => setListPrefs({ groupBy: next })}
                onChangeSortBy={(next) => setListPrefs({ sortBy: next })}
                onRemoveTag={handleToggleTag}
                onClearTags={handleClearTags}
                onSelectViewMode={setRequestedDisplayMode}
              />
            ) : activeTags.length > 0 && !isPagedView ? (
              <TasksToolbar
                groupBy={listPrefs.groupBy}
                sortBy={listPrefs.sortBy}
                activeTags={activeTags}
                showListControls={false}
                onChangeGroupBy={(next) => setListPrefs({ groupBy: next })}
                onChangeSortBy={(next) => setListPrefs({ sortBy: next })}
                onRemoveTag={handleToggleTag}
                onClearTags={handleClearTags}
              />
            ) : null}

            {activeView === 'archive' ? (
              <TasksArchiveView
                tasks={archiveTasks}
                today={today}
                timezone={timezone}
                dateTimePrefs={dateTimePrefs}
                isLoading={archiveQuery.isLoading}
                hasMore={Boolean(archiveQuery.hasNextPage)}
                isLoadingMore={archiveQuery.isFetchingNextPage}
                pendingTaskIds={pendingTaskIds}
                errorMessage={archiveQuery.error?.message ?? null}
                refreshControl={refreshControl}
                onRetry={() => void archiveQuery.refetch()}
                onLoadMore={() => void archiveQuery.fetchNextPage()}
                onSelectTask={handleSelectTaskInternal}
                onUnarchive={handleUnarchive}
              />
            ) : activeView === 'trash' ? (
              <TasksTrashView
                tasks={trashTasks}
                retentionDays={trashRetentionDays}
                today={today}
                timezone={timezone}
                dateTimePrefs={dateTimePrefs}
                isLoading={trashQuery.isLoading}
                hasMore={Boolean(trashQuery.hasNextPage)}
                isLoadingMore={trashQuery.isFetchingNextPage}
                isOffline={isOffline}
                busy={emptyTrashBusy}
                pendingTaskIds={pendingTaskIds}
                errorMessage={trashQuery.error?.message ?? null}
                refreshControl={refreshControl}
                onRetry={() => void trashQuery.refetch()}
                onLoadMore={() => void trashQuery.fetchNextPage()}
                onRestore={handleRestore}
                onPermanentDelete={handlePermanentDelete}
                onEmptyTrash={handleEmptyTrash}
              />
            ) : activeDisplayMode === 'board' ? (
              renderBoardView ? (
                <BoardViewExtensionSlot
                  renderBoardView={renderBoardView}
                  context={boardContext}
                />
              ) : (
                <TasksBoardView
                  stages={stages}
                  tasks={filteredTasks}
                  today={today}
                  dateTimePrefs={dateTimePrefs}
                  selectedTaskIds={selectedTaskIds}
                  isOffline={isOffline}
                  refreshing={refreshing}
                  pendingTaskIds={pendingTaskIds}
                  onRefresh={onRefresh}
                  onSelectTask={handleSelectTaskInternal}
                  onToggleComplete={(t) => void handleToggleComplete(t)}
                  onMoveTask={(ev) => void handleBoardMoveTask(ev)}
                  onMakeSubtask={(src, target) => void handleBoardMakeSubtask(src, target)}
                  onEnterMultiSelect={handleEnterMultiSelect}
                  onToggleMultiSelect={handleToggleMultiSelect}
                  onPressAddInStage={(stageId) => handleOpenQuickAdd(stageId)}
                  onPressStageMenu={(stage) => setStageDialogMode({ kind: 'menu', stage })}
                  onPressAddStage={() => setStageDialogMode({ kind: 'add' })}
                  onReorderStage={(stage, neighbor) =>
                    void handleBoardReorderStage(stage, neighbor)
                  }
                />
              )
            ) : isListLoading ? (
              <View testID="tasks-list-loading" style={styles.emptyState}>
                <ActivityIndicator color={colors.accent} />
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  Loading tasks…
                </Text>
              </View>
            ) : totalSectionTasks === 0 ? (
              <View testID="tasks-empty-state" style={styles.emptyState}>
                {emptyIcon}
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  {emptyHeadline}
                </Text>
                {activeTags.length > 0 ? (
                  <Pressable
                    testID="tasks-empty-reset-button"
                    onPress={handleClearTags}
                    accessibilityRole="button"
                    accessibilityLabel="Clear tag filters"
                    style={[
                      styles.resetButton,
                      {
                        borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.md,
                        borderColor: colors.borderHairline,
                        backgroundColor: colors.bgElevated,
                      },
                    ]}
                  >
                    <Text style={[typography.caption, { color: colors.accentText }]}>
                      Clear tag filters
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : (
              <SectionList<TaskResource, TaskListSection>
                testID="tasks-list-view"
                sections={displayedSections}
                extraData={listExtraData}
                keyExtractor={(item) => item.id}
                renderSectionHeader={renderSectionHeader}
                renderItem={renderTaskItem}
                scrollEnabled={liftedListTaskId === null}
                stickySectionHeadersEnabled={false}
                refreshControl={refreshControl}
                removeClippedSubviews={false}
                onScrollBeginDrag={() => {
                  if (openSwipeRow) {
                    setOpenSwipeRow(null);
                  }
                }}
                contentContainerStyle={{
                  paddingTop: 0,
                  paddingBottom:
                    spacing.xxxl +
                    (bottomChromeInset.consumesBottomSafeArea ? 0 : insets.bottom),
                }}
              />
            )}

            {selectedTasks.length > 0 ? (
              <TasksBulkBar
                selectedTasks={selectedTasks}
                totalCount={Math.min(selectableTasks.length, 100)}
                allTasks={rawListTasks}
                knownContacts={quickAddContacts}
                stages={stages}
                today={today}
                timezone={timezone}
                now={explicitNow}
                dateTimePrefs={dateTimePrefs}
                apiClient={apiClient}
                isOffline={isOffline}
                busy={bulkBusy}
                onSelectAll={handleSelectAllTasks}
                onComplete={handleBulkComplete}
                onReopen={handleBulkReopen}
                onSnooze={handleBulkSnooze}
                onMove={handleBulkMove}
                onTag={handleBulkTag}
                onPriority={handleBulkPriority}
                onDueDate={handleBulkDueDate}
                onArchive={handleBulkArchive}
                onDelete={handleBulkDelete}
                onAddWaitingOn={handleBulkAddWaitingOn}
                onRemoveWaitingOn={handleBulkRemoveWaitingOn}
                onConvertToSubtask={handleBulkConvertToSubtask}
                onPromoteToTask={handleBulkPromoteToTask}
                onShowNow={
                  activeView === 'upcoming'
                    ? (task) => {
                        setSelectedTaskIds(new Set());
                        return handleShowNow(task);
                      }
                    : undefined
                }
                onClear={handleClearMultiSelect}
              />
            ) : null}

            {renderBottomOverlay?.()}
          </View>
          </View>

          {/* Tablet right-hand Task Detail panel (#1124) */}
          {showTabletDetailPanel ? (
            <View
              testID="tasks-detail-tablet-panel"
              style={[
                styles.tabletDetailContainer,
                {
                  marginTop: surfaceMetrics.workSurfaceMargin,
                  marginBottom: surfaceMetrics.workSurfaceMargin,
                  marginRight: surfaceMetrics.workSurfaceMargin,
                },
              ]}
            >
              <TaskDetailPane
                task={activeDetailTask}
                taskIdOrRef={activeDetailTaskId}
                initialDraft={expandedQuickAddDraft}
                stages={stages}
                knownTasks={rawListTasks}
                knownContacts={quickAddContacts}
                today={today}
                timezone={timezone}
                dateTimePrefs={dateTimePrefs}
                reminderDefaults={reminderDefaults}
                presentation="panel"
                apiClient={apiClient}
                cacheStore={cacheStore}
                queueEngine={queueEngine}
                stagingStore={stagingStore}
                isOffline={isOffline}
                now={explicitNow}
                onOpenLink={resolvedOnOpenLink}
                onOpenNoteLink={handleOpenNoteLink}
                onDraftCreated={(created) => {
                  setExpandedQuickAddDraft(null);
                  setActiveDetailTaskId(created.id);
                }}
                onRegisterFlush={handleRegisterDetailFlush}
                suppressDeleteToast
                onTaskDeleted={handleCloseDetailPane}
                onTaskDeletedInfo={(deletedTask, info) => {
                  emitTaskDeleteToast(deletedTask, info);
                }}
                onNotice={emitNotice}
                onClose={handleCloseDetailPane}
              />
            </View>
          ) : null}
        </View>
      </AppDrawer>

      {/* Phone full-height in-shell SwipeDismissSheet Task Detail (#1124, W2, #1213) */}
      <SwipeDismissSheet
        visible={showPhoneDetailModal}
        useModal={false}
        presentation="sheet"
        detents={['max']}
        maxHeightRatio={0.94}
        avoidKeyboard={!phoneDetailMarkdownOpen}
        swipeEnabled={!phoneDetailMarkdownOpen}
        dismissOnBackdropPress={!phoneDetailMarkdownOpen}
        confirmDismiss={
          phoneDetailMarkdownOpen
            ? async () => {
                await phoneDetailCloseMarkdownRef.current?.();
                return false;
              }
            : phoneDetailDirty
              ? () => confirmDiscardChanges()
              : undefined
        }
        onDismiss={handleCloseDetailPane}
        backdropAccessibilityLabel="Close task"
        testID="tasks-detail-phone-sheet"
        sheetTestID="tasks-detail-phone-modal"
        sheetStyle={phoneDetailMarkdownOpen ? { paddingBottom: 0 } : undefined}
      >
        <TaskDetailPane
          task={activeDetailTask}
          taskIdOrRef={activeDetailTaskId}
          initialDraft={expandedQuickAddDraft}
          stages={stages}
          knownTasks={rawListTasks}
          knownContacts={quickAddContacts}
          today={today}
          timezone={timezone}
          dateTimePrefs={dateTimePrefs}
          reminderDefaults={reminderDefaults}
          presentation="sheet"
          embeddedInSheet
          apiClient={apiClient}
          cacheStore={cacheStore}
          queueEngine={queueEngine}
          stagingStore={stagingStore}
          isOffline={isOffline}
          now={explicitNow}
          onOpenLink={resolvedOnOpenLink}
          onOpenNoteLink={handleOpenNoteLink}
          onDraftCreated={(created) => {
            setExpandedQuickAddDraft(null);
            setActiveDetailTaskId(created.id);
          }}
          onRegisterFlush={handleRegisterDetailFlush}
          onRegisterCloseMarkdownEditor={(fn) => {
            phoneDetailCloseMarkdownRef.current = fn;
          }}
          onDirtyChange={setPhoneDetailDirty}
          onMarkdownEditorOpenChange={setPhoneDetailMarkdownOpen}
          suppressDeleteToast
          onTaskDeleted={handleCloseDetailPane}
          onTaskDeletedInfo={(deletedTask, info) => {
            emitTaskDeleteToast(deletedTask, info);
          }}
          onNotice={emitNotice}
          onClose={handleCloseDetailPane}
        />
      </SwipeDismissSheet>

      {/* Snooze preset sheet */}
      <SwipeDismissSheet
        visible={snoozeTarget !== null && !customSnoozePickerOpen}
        onDismiss={() => setSnoozeTarget(null)}
        backdropAccessibilityLabel="Close Snooze"
        tabletMaxWidth={380}
        testID="tasks-snooze"
        sheetTestID="tasks-snooze-sheet"
      >
        <View
          style={[
            styles.snoozeHeader,
            { borderBottomColor: colors.borderHairline },
          ]}
        >
          <Clock size={16} color={colors.statusWarn} strokeWidth={2} />
          <Text
            numberOfLines={1}
            accessibilityRole="header"
            style={[
              typography.bodySemibold,
              styles.snoozeHeaderTitle,
              { color: colors.textPrimary },
            ]}
          >
            {snoozeTarget ? `Snooze · ${snoozeTarget.title}` : 'Snooze'}
          </Text>
          <Pressable
            testID="tasks-snooze-close"
            onPress={() => setSnoozeTarget(null)}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel="Close Snooze"
          >
            <X size={18} color={colors.textMuted} strokeWidth={2} />
          </Pressable>
        </View>

        {snoozePresets.map((preset) => (
          <Pressable
            key={preset.id}
            testID={`tasks-snooze-preset-${preset.id}`}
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

        <Pressable
          testID="tasks-snooze-preset-custom"
          onPress={() => setCustomSnoozePickerOpen(true)}
          accessibilityRole="button"
          accessibilityLabel="Custom snooze date"
          style={({ pressed }) => [
            styles.snoozeRow,
            styles.snoozeCustomRow,
            {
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
        visible={customSnoozePickerOpen && snoozeTarget !== null}
        value={snoozeTarget?.due_date ?? today}
        title="Snooze until"
        weekStart={dateTimePrefs.weekStart}
        onSelect={(date) => void handleApplySnooze(date)}
        onClose={() => {
          setCustomSnoozePickerOpen(false);
          setSnoozeTarget(null);
        }}
      />

      {/* #1213 Phone unified multi-detent `+ New` sheet: Quick Add (360pt) <-> Full draft TaskDetailPane ('max') */}
      <SwipeDismissSheet
        visible={layout.isPhone && createSheetState !== null}
        detents={[360, 'max']}
        detentIndex={createSheetState?.stage === 'full' ? 1 : 0}
        onDetentIndexChange={(nextIdx) => {
          setCreateSheetState((prev) => {
            if (!prev) return prev;
            const nextStage = nextIdx === 1 ? 'full' : 'quick';
            if (nextStage === prev.stage) return prev;
            return {
              ...prev,
              stage: nextStage,
              ...(nextStage === 'full'
                ? { fullSeedDraft: prev.draft }
                : { quickSeedDraft: prev.draft }),
            };
          });
        }}
        confirmDismiss={
          createMarkdownEditorOpen
            ? async () => {
                await createCloseMarkdownRef.current?.();
                return false;
              }
            : createSheetState?.stage === 'full'
              ? () => {
                  handleCollapseCreateToQuickAdd();
                  return false;
                }
              : isCreateSheetDirty
                ? () => confirmDiscardChanges()
                : undefined
        }
        swipeEnabled={!createSheetState?.submitting && !createMarkdownEditorOpen}
        dismissOnBackdropPress={!createSheetState?.submitting && !createMarkdownEditorOpen}
        avoidKeyboard={!createMarkdownEditorOpen}
        onDismiss={() => {
          setCreateMarkdownEditorOpen(false);
          setCreateSheetState(null);
        }}
        maxHeightRatio={0.92}
        backdropAccessibilityLabel="Close new task"
        testID="tasks-create-sheet"
        sheetTestID={
          createSheetState?.stage === 'full'
            ? 'tasks-create-full-sheet'
            : 'tasks-quick-add-sheet-surface'
        }
        sheetStyle={createMarkdownEditorOpen ? { paddingBottom: 0 } : undefined}
      >
        {createSheetState?.stage === 'full' ? (
          <TaskDetailPane
            initialDraft={createSheetState.fullSeedDraft ?? createSheetState.draft}
            deferDraftCreate
            embeddedInSheet
            embeddedInModalSheet
            stages={stages}
            knownTasks={rawListTasks}
            knownContacts={quickAddContacts}
            today={today}
            timezone={timezone}
            dateTimePrefs={dateTimePrefs}
            reminderDefaults={reminderDefaults}
            presentation="sheet"
            apiClient={apiClient}
            cacheStore={cacheStore}
            queueEngine={queueEngine}
            stagingStore={stagingStore}
            isOffline={isOffline}
            now={explicitNow}
            onOpenLink={resolvedOnOpenLink}
            onOpenNoteLink={handleOpenNoteLink}
            onDraftChange={handleFullCreateDraftChange}
            onDraftCreated={(created) => {
              setCreateMarkdownEditorOpen(false);
              setCreateSheetState(null);
              const upcomingMsg = formatTaskCreatedUpcomingToast(
                created,
                today,
                dateTimePrefs,
              );
              emitNotice(upcomingMsg ?? `Added · ${created.title}`);
            }}
            onCollapseToQuickAdd={handleCollapseCreateToQuickAdd}
            onRegisterCloseMarkdownEditor={(fn) => {
              createCloseMarkdownRef.current = fn;
            }}
            onMarkdownEditorOpenChange={setCreateMarkdownEditorOpen}
            onNotice={emitNotice}
            onClose={handleCloseCreateSheetExplicit}
          />
        ) : createSheetState ? (
          <TasksQuickAddSheet
            visible
            embeddedInSheet
            stages={stages}
            initialStageId={createSheetState.initialStageId}
            draftSeed={createSheetState.quickSeedDraft}
            extraDraftFields={createSheetState.draft}
            today={today}
            timezone={timezone}
            dateTimePrefs={dateTimePrefs}
            knownContacts={quickAddContacts}
            knownTasks={filteredTasks}
            apiClient={apiClient}
            queueEngine={queueEngine}
            stagingStore={stagingStore}
            isOffline={isOffline}
            onDraftChange={handleQuickCreateDraftChange}
            onSubmittingChange={handleCreateSubmittingChange}
            onCreated={handleQuickAddCreated}
            onExpandToFullSheet={handleExpandQuickAddInternal}
            onClose={() => {
              setCreateMarkdownEditorOpen(false);
              setCreateSheetState(null);
            }}
            testID="tasks-quick-add-sheet"
          />
        ) : null}
      </SwipeDismissSheet>

      {/* #1123 Tablet Quick-Add sheet (expands into right-hand tablet detail panel) */}
      <TasksQuickAddSheet
        visible={!layout.isPhone && quickAddState.visible}
        stages={stages}
        initialStageId={quickAddState.stageId}
        today={today}
        timezone={timezone}
        dateTimePrefs={dateTimePrefs}
        knownContacts={quickAddContacts}
        knownTasks={filteredTasks}
        apiClient={apiClient}
        queueEngine={queueEngine}
        stagingStore={stagingStore}
        isOffline={isOffline}
        onCreated={handleQuickAddCreated}
        onExpandToFullSheet={handleExpandQuickAddInternal}
        onClose={() => setQuickAddState({ visible: false })}
      />

      {/* #1123 Online-only Stage management dialogs */}
      <TasksStageDialogs
        mode={stageDialogMode}
        stages={stages}
        stageTaskCounts={stageTaskCounts}
        timezone={timezone}
        apiClient={apiClient}
        isOffline={isOffline}
        onChangeMode={setStageDialogMode}
        onNotice={emitNotice}
        onClose={() => setStageDialogMode(null)}
      />
    </View>
  );
}

/**
 * Outpost Mobile Wave 2 Live Tasks screen (#1121):
 * - Replaces Wave 0 synthetic prototype with live virtualized queries rooted under
 *   `['tasks', ...]` hydrating `cache.db` FTS5
 * - Views: All Tasks (List with per-device persisted grouping/sorting + tablet Board seam),
 *   Today (Overdue first, completed-today crossed out, live midnight/AppState refresh),
 *   Upcoming (future Start dates & returning recurring tasks with `"Show now"`),
 *   Archive (grouped by month + Unarchive, cursor-paginated past 50), and
 *   Trash (Restore, Delete permanently, Empty Trash, cursor-paginated past 50)
 * - Fixed `SwipeableRow` swipes (right complete+Undo; left `Snooze` preset sheet & Delete),
 *   offline enqueueing via #1117, and full 3 tablet Surface style + `Phone look` parity.
 */
export function TasksScreen(props: TasksScreenProps = {}) {
  const existingQueryClient = useContext(QueryClientContext);
  const [fallbackQueryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false } },
      }),
  );

  if (existingQueryClient) {
    return <TasksScreenInner {...props} />;
  }
  return (
    <QueryClientProvider client={fallbackQueryClient}>
      <TasksScreenInner {...props} />
    </QueryClientProvider>
  );
}

function isCreateTaskDraftDirty(
  draft: TasksQuickAddExpandDraft,
  initialStageId: string | undefined,
  defaultStageId: string | undefined,
): boolean {
  const baselineStageId = initialStageId ?? defaultStageId;
  return Boolean(
    draft.rawInput.trim() ||
      draft.title.trim() ||
      draft.description?.trim() ||
      (draft.priority && draft.priority !== 'none') ||
      draft.dueDate ||
      draft.dueTime ||
      draft.startDate ||
      (draft.recurrence && draft.recurrence.frequency !== 'none') ||
      (draft.reminder && draft.reminder.kind !== 'none') ||
      draft.tags.length > 0 ||
      draft.resolvedLinks.length > 0 ||
      (draft.waitingOn && draft.waitingOn.length > 0) ||
      draft.follow ||
      (draft.stageId && baselineStageId && draft.stageId !== baselineStageId),
  );
}

const EMPTY_QUICK_ADD_CONTACTS: readonly QuickAddContactCandidate[] = [];

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  tabletSplitRow: {
    flex: 1,
    flexDirection: 'row',
    minHeight: 0,
    minWidth: 0,
  },
  tabletDetailContainer: {
    width: 400,
    minWidth: 340,
    maxWidth: 440,
    minHeight: 0,
  },
  workSurface: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  workSurfaceInner: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
    position: 'relative',
  },
  headerRightGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  headerViewSwitch: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    padding: 2,
    gap: 2,
  },
  headerViewSwitchBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    minHeight: 28,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingVertical: 4,
    borderBottomWidth: 1,
  },
  sectionHeaderToggle: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 4,
    minWidth: 0,
  },
  sectionHeaderActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    flexShrink: 0,
  },
  sectionMenuBtn: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  sectionTitle: {
    fontWeight: '600',
    flex: 1,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  showNowButton: {
    minHeight: 32,
    paddingHorizontal: 10,
    justifyContent: 'center',
    borderWidth: 1,
  },
  emptyState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    gap: 8,
  },
  resetButton: {
    marginTop: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderWidth: 1,
  },
  snoozeHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  snoozeHeaderTitle: {
    flex: 1,
    minWidth: 0,
  },
  snoozeRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  snoozeCustomRow: {
    borderTopWidth: 1,
  },
});
