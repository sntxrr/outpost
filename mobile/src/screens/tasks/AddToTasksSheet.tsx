import type { OutpostApiClient } from '@outpost/api-client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Check,
  ListPlus,
  ListTodo,
  Plus,
  Search,
  X,
} from 'lucide-react-native';
import React, { memo, useCallback, useEffect, useMemo, useState } from 'react';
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
  getDeviceTimeZone,
  type CalendarDateTimePreferences,
} from '@/calendar-primitives';
import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { useResponsiveLayout } from '@/layout';
import type {
  PendingChangesEngine,
  TaskFollowInputPayload,
  TaskLinkInputPayload,
  TaskLinkKind,
  TaskWaitingOnInputPayload,
} from '@/queue';
import {
  listRecentOpenedItems,
  searchTasksOffline,
  type CacheStore,
  type DurableWave2StagingStore,
  type RecentOpenedItemRecord,
} from '@/storage';
import { shadowTokenToStyle } from '@/surfaces';
import {
  chromeMetrics as designChromeMetrics,
  overlayScrim,
  useTheme,
} from '@/theme';

import {
  TasksQuickAddSheet,
  type TasksQuickAddExpandDraft,
} from './TasksQuickAddSheet';
import {
  TASKS_QUERY_KEYS,
  executeAddToTaskLink,
  executeUndoAddToTaskLink,
  searchTasksOnline,
  useLinkedTasksQuery,
  useLocalToday,
  useTaskStagesQuery,
  useTasksViewQuery,
  type TaskMutationOutcome,
} from './tasks-queries';
import {
  formatTaskDueLabel,
  isTaskEffectivelyDone,
  type TaskColumnResource,
  type TaskResource,
} from './types';

const MODAL_SUPPORTED_ORIENTATIONS: NonNullable<ModalProps['supportedOrientations']> = [
  'portrait',
  'portrait-upside-down',
  'landscape',
  'landscape-left',
  'landscape-right',
];

export type CrossAppTaskLinkKind = Exclude<TaskLinkKind, 'task'>;

export interface AddToTasksTarget {
  readonly kind: CrossAppTaskLinkKind;
  readonly id: string;
  readonly title: string;
  /** True when triggered from a Calendar Birthday entry (attaches birthday follow & title, not "Waiting on @Name"). */
  readonly isBirthday?: boolean;
  /** Optional due date (`YYYY-MM-DD`) for Calendar event or Birthday one-way following. */
  readonly dueDate?: string;
  /** Optional due time (`HH:MM`) for timed Calendar event following. */
  readonly dueTime?: string;
  /** Optional default `"Shows"` lead time in days (defaults to 1 for events, 7 for birthdays). */
  readonly followLeadDays?: number;
}

export interface AddToTasksNotice {
  readonly message: string;
  readonly detail?: string;
  readonly undo?: () => void;
}

export interface AddToTasksQuickAddPrefill {
  readonly initialText: string;
  readonly initialLinks: readonly TaskLinkInputPayload[];
  readonly initialWaitingOn?: readonly TaskWaitingOnInputPayload[];
  readonly initialDueDate?: string;
  readonly initialDueTime?: string;
  readonly initialFollow?: TaskFollowInputPayload;
  readonly initialAttachmentLabel: string;
}

export interface AddToTaskCandidate {
  readonly id: string;
  readonly ref: string;
  readonly title: string;
  readonly parentTitle?: string;
  readonly stageName?: string;
  readonly dueDate?: string;
  readonly dueTime?: string;
  readonly done: boolean;
  readonly alreadyLinked: boolean;
  readonly task?: TaskResource;
}

export interface AddToTasksSheetProps {
  readonly visible: boolean;
  readonly target: AddToTasksTarget | null;
  readonly initialMode?: 'menu' | 'quick_add' | 'existing_picker';
  readonly today?: string;
  readonly timezone?: string;
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  readonly stages?: readonly TaskColumnResource[];
  readonly apiClient?: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly stagingStore?: DurableWave2StagingStore | null;
  readonly isOffline?: boolean;
  readonly onCreated?: (outcome: TaskMutationOutcome<TaskResource>) => void;
  readonly onLinked?: (task: TaskResource) => void;
  readonly onExpandToFullSheet?: (draft: TasksQuickAddExpandDraft) => void;
  readonly onNotice?: (notice: AddToTasksNotice) => void;
  readonly onClose: () => void;
  readonly testID?: string;
}

function defaultTargetTitle(kind: CrossAppTaskLinkKind): string {
  switch (kind) {
    case 'email':
      return '(No subject)';
    case 'event':
      return 'Untitled event';
    case 'contact':
      return 'Unnamed contact';
    case 'note':
      return 'Untitled note';
    case 'file':
      return 'Untitled file';
  }
}

export function buildAddToTasksQuickAddPrefill(
  target: AddToTasksTarget,
): AddToTasksQuickAddPrefill {
  const cleanTitle = target.title.trim() || defaultTargetTitle(target.kind);

  if (target.kind === 'contact' && !target.isBirthday) {
    return {
      initialText: `Waiting on @${cleanTitle}`,
      initialLinks: [{ kind: 'contact', target_id: target.id }],
      initialWaitingOn: [{ kind: 'contact', target_id: target.id, label: cleanTitle }],
      initialAttachmentLabel: `Waiting on @${cleanTitle}`,
    };
  }

  if (target.kind === 'contact' && target.isBirthday) {
    return {
      initialText: cleanTitle,
      initialLinks: [{ kind: 'contact', target_id: target.id }],
      ...(target.dueDate ? { initialDueDate: target.dueDate } : {}),
      initialFollow: {
        kind: 'birthday',
        contact_id: target.id,
        show_days_before: target.followLeadDays ?? 7,
      },
      initialAttachmentLabel: cleanTitle,
    };
  }

  if (target.kind === 'event') {
    return {
      initialText: cleanTitle,
      initialLinks: [{ kind: 'event', target_id: target.id }],
      ...(target.dueDate ? { initialDueDate: target.dueDate } : {}),
      ...(target.dueDate && target.dueTime ? { initialDueTime: target.dueTime } : {}),
      initialFollow: {
        kind: 'event',
        event_id: target.id,
        show_days_before: target.followLeadDays ?? 1,
      },
      initialAttachmentLabel: cleanTitle,
    };
  }

  return {
    initialText: cleanTitle,
    initialLinks: [{ kind: target.kind, target_id: target.id }],
    initialAttachmentLabel: cleanTitle,
  };
}

function isActiveNonArchived(task: Pick<TaskResource, 'archived_at' | 'deleted_at'>): boolean {
  return !task.archived_at && !task.deleted_at;
}

function taskToCandidate(
  task: TaskResource,
  today: string,
  linkedIds: ReadonlySet<string>,
  stageNameById: ReadonlyMap<string, string>,
): AddToTaskCandidate {
  return {
    id: task.id,
    ref: task.ref,
    title: task.title,
    parentTitle: task.parent_title,
    stageName: stageNameById.get(task.column_id),
    dueDate: task.due_date,
    dueTime: task.due_time,
    done: isTaskEffectivelyDone(task, today),
    alreadyLinked: linkedIds.has(task.id),
    task,
  };
}

function recentRecordToCandidate(
  item: RecentOpenedItemRecord,
  liveTask: TaskResource | undefined,
  today: string,
  linkedIds: ReadonlySet<string>,
  stageNameById: ReadonlyMap<string, string>,
): AddToTaskCandidate | null {
  if (liveTask) {
    if (!isActiveNonArchived(liveTask)) {
      return null;
    }
    return taskToCandidate(liveTask, today, linkedIds, stageNameById);
  }
  const metaRef =
    typeof item.metadata?.ref === 'string' && item.metadata.ref.trim()
      ? item.metadata.ref.trim()
      : item.subtitle.trim().startsWith('T-')
        ? item.subtitle.trim()
        : item.itemId;
  return {
    id: item.itemId,
    ref: metaRef,
    title: item.title || 'Untitled task',
    done: false,
    alreadyLinked: linkedIds.has(item.itemId),
  };
}

/**
 * Shared `"Add to Tasks"` sheet (#1126):
 * - **"New task"** opens `TasksQuickAddSheet` pre-attached to the source item:
 *   - Email: attaches `{ kind: 'email', target_id }` + pre-fills subject.
 *   - Contact: attaches `{ kind: 'contact', target_id }` + pre-fills `"Waiting on @Name"`
 *     with structured contact `waiting_on`.
 *   - Calendar event / Birthday: attaches one-way schedule following with a visible
 *     interactive `"Shows"` chip.
 * - **"Add to a task…"** opens a picker listing **Today**, **Recently opened** (from
 *   `cache.db`'s `recent_opened_items`), and **live search** (online `/api/v1/tasks/search`
 *   and offline FTS5 `searchTasksOffline`), linking via online `PATCH` or offline `#1117`
 *   `enqueueAddToTaskLink`, and showing a **`"Linked to T-12 · Undo"`** toast.
 * - Adapts cleanly across all 3 tablet Surface styles (`inset`, `hybrid`, `flat`) and
 *   `Phone look` in Light & Dark modes.
 */
export const AddToTasksSheet = memo(function AddToTasksSheet({
  visible,
  target,
  initialMode = 'menu',
  today: explicitToday,
  timezone: explicitTimezone,
  dateTimePrefs,
  stages: explicitStages,
  apiClient: explicitApiClient,
  cacheStore: explicitCacheStore,
  queueEngine: explicitQueueEngine,
  stagingStore: explicitStagingStore,
  isOffline: explicitIsOffline,
  onCreated,
  onLinked,
  onExpandToFullSheet,
  onNotice,
  onClose,
  testID = 'add-to-tasks-sheet',
}: AddToTasksSheetProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useQueryClient();
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme, surface } = useTheme();
  const { colors, colorMode, radii, shadows, spacing, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;

  const apiClient =
    explicitApiClient !== undefined ? explicitApiClient : (coreRuntime?.apiClient ?? null);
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
    explicitIsOffline !== undefined
      ? explicitIsOffline
      : coreRuntime?.reachability.status === 'offline';

  const timezone = explicitTimezone || dateTimePrefs?.timezone || getDeviceTimeZone();
  const liveToday = useLocalToday(timezone);
  const today = explicitToday || liveToday;

  const [mode, setMode] = useState<'menu' | 'quick_add' | 'existing_picker'>(initialMode);
  const [searchText, setSearchText] = useState('');
  const [linkingId, setLinkingId] = useState<string | null>(null);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const [localToast, setLocalToast] = useState<AddToTasksNotice | null>(null);

  useEffect(() => {
    if (visible) {
      setMode(initialMode);
      setSearchText('');
      setLinkingId(null);
      setPickerError(null);
    }
  }, [initialMode, visible]);

  const stagesQuery = useTaskStagesQuery(
    apiClient,
    timezone,
    visible && !explicitStages && !isOffline,
  );
  const effectiveStages = explicitStages ?? stagesQuery.data ?? EMPTY_STAGES;
  const stageNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const stage of effectiveStages) {
      map.set(stage.id, stage.name);
    }
    return map;
  }, [effectiveStages]);

  const pickerActive = visible && mode === 'existing_picker' && Boolean(target);

  const linkedQuery = useLinkedTasksQuery(apiClient, {
    kind: target?.kind ?? 'email',
    targetId: target?.id,
    enabled: pickerActive && !isOffline,
  });

  const todayQuery = useTasksViewQuery(apiClient, {
    view: 'today',
    timezone,
    cacheStore,
    enabled: pickerActive && !isOffline,
  });

  const allQuery = useTasksViewQuery(apiClient, {
    view: 'all',
    timezone,
    cacheStore,
    enabled: pickerActive && !isOffline,
  });

  const recentOpenedQuery = useQuery<readonly RecentOpenedItemRecord[]>({
    queryKey: ['tasks', 'recent-opened'],
    enabled: pickerActive && Boolean(cacheStore),
    staleTime: 0,
    queryFn: async () => {
      if (!cacheStore) return [];
      return listRecentOpenedItems(cacheStore, { pillar: 'tasks', limit: 12 });
    },
  });

  const trimmedQuery = searchText.trim();

  const searchQuery = useQuery<readonly AddToTaskCandidate[]>({
    queryKey: TASKS_QUERY_KEYS.search(
      `${isOffline ? 'offline' : 'online'}:${trimmedQuery}`,
      timezone,
    ),
    enabled: pickerActive && trimmedQuery.length > 0,
    staleTime: 5_000,
    queryFn: async ({ signal }) => {
      if (!trimmedQuery) return [];
      if (isOffline || !apiClient) {
        if (cacheStore) {
          const hits = await searchTasksOffline(cacheStore, trimmedQuery, {
            today,
            limit: 20,
          });
          return hits
            .filter((h) => !h.archivedAt && !h.deletedAt)
            .map((hit) => ({
              id: hit.taskId,
              ref: hit.ref,
              title: hit.title,
              stageName: stageNameById.get(hit.columnId),
              dueDate: hit.dueDate ?? undefined,
              dueTime: hit.dueTime ?? undefined,
              done: Boolean(hit.completedAt),
              alreadyLinked: false,
            }));
        }
        // Fallback over cached list queries when cacheStore isn't mounted
        const cachedLists = queryClient.getQueriesData<readonly TaskResource[]>({
          queryKey: ['tasks', 'list'],
        });
        const lower = trimmedQuery.toLowerCase();
        const seen = new Set<string>();
        const out: AddToTaskCandidate[] = [];
        for (const [, list] of cachedLists) {
          for (const task of list ?? []) {
            if (!isActiveNonArchived(task) || seen.has(task.id)) continue;
            if (
              task.title.toLowerCase().includes(lower) ||
              task.ref.toLowerCase().includes(lower)
            ) {
              seen.add(task.id);
              out.push(taskToCandidate(task, today, new Set(), stageNameById));
            }
          }
        }
        return out;
      }

      const hits = await searchTasksOnline(apiClient, {
        q: trimmedQuery,
        timezone,
        limit: 20,
        signal,
      });
      return hits
        .filter((h) => !h.archived_at && !h.deleted_at)
        .map((hit) => ({
          id: hit.id,
          ref: hit.ref,
          title: hit.title,
          parentTitle: hit.parent_title,
          stageName: hit.column_name,
          dueDate: hit.due_date,
          dueTime: hit.due_time,
          done: hit.is_done,
          alreadyLinked: false,
        }));
    },
  });

  const linkedTaskIds = useMemo(() => {
    const set = new Set<string>();
    if (!target) return set;
    for (const task of linkedQuery.data ?? []) {
      const hasDirectLink = (task.links ?? []).some(
        (l) => l.kind === target.kind && l.target_id === target.id,
      );
      if (hasDirectLink || target.kind !== 'contact') {
        set.add(task.id);
      }
    }
    return set;
  }, [linkedQuery.data, target]);

  // Also check any cached lists for offline empty-state hydration
  const cachedAllTasks = useMemo(() => {
    if (allQuery.data && allQuery.data.length > 0) {
      return allQuery.data;
    }
    const entries = queryClient.getQueriesData<readonly TaskResource[]>({
      queryKey: ['tasks', 'list', 'all'],
    });
    for (const [, list] of entries) {
      if (list && list.length > 0) return list;
    }
    return EMPTY_TASKS;
  }, [allQuery.data, queryClient]);

  const cachedTodayTasks = useMemo(() => {
    if (todayQuery.data && todayQuery.data.length > 0) {
      return todayQuery.data;
    }
    const entries = queryClient.getQueriesData<readonly TaskResource[]>({
      queryKey: ['tasks', 'list', 'today'],
    });
    for (const [, list] of entries) {
      if (list && list.length > 0) return list;
    }
    return EMPTY_TASKS;
  }, [queryClient, todayQuery.data]);

  const taskById = useMemo(() => {
    const map = new Map<string, TaskResource>();
    for (const task of cachedAllTasks) {
      if (isActiveNonArchived(task)) {
        map.set(task.id, task);
      }
      for (const sub of task.subtasks ?? []) {
        if (isActiveNonArchived(sub)) {
          map.set(sub.id, sub);
        }
      }
    }
    for (const task of cachedTodayTasks) {
      if (isActiveNonArchived(task) && !map.has(task.id)) {
        map.set(task.id, task);
      }
    }
    return map;
  }, [cachedAllTasks, cachedTodayTasks]);

  const pickerSections = useMemo(() => {
    if (trimmedQuery.length > 0) {
      const results = (searchQuery.data ?? []).map((item) => ({
        ...item,
        alreadyLinked: linkedTaskIds.has(item.id),
        task: item.task ?? taskById.get(item.id),
      }));
      return results.length > 0
        ? [{ id: 'results', label: 'Matching tasks', items: results }]
        : [];
    }

    const seen = new Set<string>();
    const todayCandidates: AddToTaskCandidate[] = [];
    for (const task of cachedTodayTasks) {
      if (!isActiveNonArchived(task) || seen.has(task.id)) continue;
      seen.add(task.id);
      todayCandidates.push(taskToCandidate(task, today, linkedTaskIds, stageNameById));
    }

    const recentCandidates: AddToTaskCandidate[] = [];
    for (const rec of recentOpenedQuery.data ?? []) {
      if (seen.has(rec.itemId)) continue;
      const cand = recentRecordToCandidate(
        rec,
        taskById.get(rec.itemId),
        today,
        linkedTaskIds,
        stageNameById,
      );
      if (!cand) continue;
      seen.add(cand.id);
      recentCandidates.push(cand);
      if (recentCandidates.length >= 8) break;
    }

    const fallbackCandidates: AddToTaskCandidate[] = [];
    if (todayCandidates.length === 0 && recentCandidates.length === 0) {
      for (const task of cachedAllTasks) {
        if (!isActiveNonArchived(task) || seen.has(task.id)) continue;
        seen.add(task.id);
        fallbackCandidates.push(taskToCandidate(task, today, linkedTaskIds, stageNameById));
        if (fallbackCandidates.length >= 8) break;
      }
    }

    const groups: { id: string; label: string; items: readonly AddToTaskCandidate[] }[] = [];
    if (todayCandidates.length > 0) {
      groups.push({ id: 'today', label: 'Today', items: todayCandidates });
    }
    if (recentCandidates.length > 0) {
      groups.push({ id: 'recent', label: 'Recently opened', items: recentCandidates });
    }
    if (fallbackCandidates.length > 0) {
      groups.push({ id: 'active', label: 'Active tasks', items: fallbackCandidates });
    }
    return groups;
  }, [
    cachedAllTasks,
    cachedTodayTasks,
    linkedTaskIds,
    recentOpenedQuery.data,
    searchQuery.data,
    stageNameById,
    taskById,
    today,
    trimmedQuery.length,
  ]);

  const emitNotice = useCallback(
    (notice: AddToTasksNotice) => {
      if (onNotice) {
        onNotice(notice);
      } else {
        setLocalToast(notice);
      }
    },
    [onNotice],
  );

  const handleSelectCandidate = useCallback(
    async (candidate: AddToTaskCandidate) => {
      if (!target || linkingId || candidate.alreadyLinked) {
        return;
      }
      setLinkingId(candidate.id);
      setPickerError(null);
      try {
        const baseTask = candidate.task ?? {
          id: candidate.id,
          ref: candidate.ref,
          title: candidate.title,
          etag: '',
          links: [],
        };
        const outcome = await executeAddToTaskLink({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline,
          task: baseTask,
          link: { kind: target.kind, target_id: target.id },
          linkTitle: target.title,
          timezone,
          queryClient,
        });

        if (outcome.status === 'error') {
          setPickerError(outcome.message);
          return;
        }

        if (outcome.alreadyPresent) {
          onClose();
          emitNotice({
            message: `Already linked to ${outcome.task.ref}`,
            detail: outcome.task.title,
          });
          return;
        }

        const linkedTask = outcome.task;
        const addedLink = outcome.addedLink;
        onLinked?.(linkedTask);
        onClose();

        emitNotice({
          message: `Linked to ${linkedTask.ref}`,
          detail: linkedTask.title,
          undo: () => {
            void executeUndoAddToTaskLink({
              apiClient,
              queueEngine,
              stagingStore,
              isOffline,
              task: linkedTask,
              link: addedLink,
              timezone,
              queryClient,
            }).then(() => setLocalToast(null));
          },
        });
      } finally {
        setLinkingId(null);
      }
    },
    [
      apiClient,
      emitNotice,
      isOffline,
      linkingId,
      onClose,
      onLinked,
      queryClient,
      queueEngine,
      stagingStore,
      target,
      timezone,
    ],
  );

  const prefill = useMemo(
    () => (target ? buildAddToTasksQuickAddPrefill(target) : null),
    [target],
  );

  const sheetShadow =
    effectiveSurface === 'inset' || effectiveSurface === 'hybrid'
      ? shadowTokenToStyle(shadows.shadowOverlay)
      : undefined;
  const sheetRadius =
    effectiveSurface === 'phone'
      ? radii.sheet
      : effectiveSurface === 'flat'
        ? radii.none
        : radii.sheet;

  const sheetSurfaceStyle =
    effectiveSurface === 'inset'
      ? {
          backgroundColor: colors.bgElevated,
          borderColor: colors.borderHairline,
          borderRadius: sheetRadius,
        }
      : effectiveSurface === 'hybrid'
        ? {
            backgroundColor: colors.bgCanvas,
            borderColor: colors.borderHairline,
            borderRadius: sheetRadius,
          }
        : effectiveSurface === 'flat'
          ? {
              backgroundColor: colors.bgCanvas,
              borderColor: colors.borderStrong,
              borderRadius: sheetRadius,
            }
          : {
              backgroundColor: colors.bgCanvas,
              borderColor: colors.borderHairline,
              borderTopLeftRadius: sheetRadius,
              borderTopRightRadius: sheetRadius,
              borderBottomLeftRadius: 0,
              borderBottomRightRadius: 0,
            };

  const isPickerLoading =
    trimmedQuery.length > 0
      ? searchQuery.isPending
      : !isOffline && todayQuery.isPending && allQuery.isPending && pickerSections.length === 0;

  return (
    <>
      {/* 1) Choice Sheet ("New task" / "Add to a task…") */}
      <Modal
        visible={visible && mode === 'menu' && Boolean(target)}
        transparent
        animationType="fade"
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
        onRequestClose={onClose}
      >
        <Pressable
          testID={`${testID}-backdrop`}
          onPress={onClose}
          style={[
            styles.backdrop,
            layout.isPhone ? styles.backdropPhone : styles.backdropTablet,
            { backgroundColor: overlayScrim[colorMode] },
          ]}
        >
          <Pressable
            testID={testID}
            onPress={(e) => e.stopPropagation()}
            style={[
              styles.menuSheet,
              layout.isPhone ? styles.sheetPhone : styles.sheetTablet,
              sheetSurfaceStyle,
              sheetShadow,
              layout.isPhone
                ? {
                    paddingBottom: Math.max(spacing.md, insets.bottom),
                    paddingLeft: insets.left,
                    paddingRight: insets.right,
                  }
                : { paddingBottom: spacing.md },
            ]}
          >
            <View style={[styles.header, { borderBottomColor: colors.borderHairline }]}>
              <View style={styles.headerTitleWrap}>
                <Text
                  accessibilityRole="header"
                  style={[typography.bodySemibold, { color: colors.textPrimary }]}
                >
                  Add to Tasks
                </Text>
                {target ? (
                  <Text
                    numberOfLines={1}
                    style={[typography.caption, { color: colors.textSecondary }]}
                  >
                    {target.title.trim() || defaultTargetTitle(target.kind)}
                  </Text>
                ) : null}
              </View>
              <Pressable
                testID={`${testID}-close`}
                onPress={onClose}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Close Add to Tasks"
                style={styles.closeBtn}
              >
                <X size={18} color={colors.textMuted} strokeWidth={2} />
              </Pressable>
            </View>

            <View style={styles.menuBody}>
              <Pressable
                testID="add-to-tasks-new-task"
                onPress={() => setMode('quick_add')}
                accessibilityRole="button"
                accessibilityLabel="New task"
                style={({ pressed }) => [
                  styles.menuRow,
                  {
                    borderRadius: effectiveSurface === 'flat' ? radii.none : radii.md,
                    backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    borderColor: colors.borderHairline,
                  },
                ]}
              >
                <View
                  style={[
                    styles.menuIconWrap,
                    { backgroundColor: colors.selectionBg, borderRadius: radii.sm },
                  ]}
                >
                  <Plus size={18} color={colors.accentText} strokeWidth={2.2} />
                </View>
                <View style={styles.menuTextCol}>
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    New task
                  </Text>
                  <Text style={[typography.caption, { color: colors.textSecondary }]}>
                    {target?.kind === 'contact' && !target.isBirthday
                      ? `Pre-fill "Waiting on @${target.title.trim() || 'contact'}"`
                      : target?.kind === 'event' || target?.isBirthday
                        ? 'Create a task following this schedule'
                        : 'Create a task linked to this item'}
                  </Text>
                </View>
              </Pressable>

              <Pressable
                testID="add-to-tasks-existing-task"
                onPress={() => setMode('existing_picker')}
                accessibilityRole="button"
                accessibilityLabel="Add to a task"
                style={({ pressed }) => [
                  styles.menuRow,
                  {
                    borderRadius: effectiveSurface === 'flat' ? radii.none : radii.md,
                    backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    borderColor: colors.borderHairline,
                  },
                ]}
              >
                <View
                  style={[
                    styles.menuIconWrap,
                    { backgroundColor: colors.bgElevated, borderRadius: radii.sm },
                  ]}
                >
                  <ListPlus size={18} color={colors.textPrimary} strokeWidth={2} />
                </View>
                <View style={styles.menuTextCol}>
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    Add to a task…
                  </Text>
                  <Text style={[typography.caption, { color: colors.textSecondary }]}>
                    Link this item to an existing task
                  </Text>
                </View>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </Modal>

      {/* 2) "New task" Quick-Add Sheet pre-attached to source item */}
      {prefill ? (
        <TasksQuickAddSheet
          visible={visible && mode === 'quick_add'}
          stages={effectiveStages}
          initialText={prefill.initialText}
          initialLinks={prefill.initialLinks}
          initialWaitingOn={prefill.initialWaitingOn}
          initialDueDate={prefill.initialDueDate}
          initialDueTime={prefill.initialDueTime}
          initialFollow={prefill.initialFollow}
          initialAttachmentLabel={prefill.initialAttachmentLabel}
          today={today}
          timezone={timezone}
          dateTimePrefs={dateTimePrefs}
          apiClient={apiClient}
          queueEngine={queueEngine}
          stagingStore={stagingStore}
          isOffline={isOffline}
          onCreated={(outcome) => {
            onCreated?.(outcome);
            if (outcome.status === 'sent' && outcome.data) {
              emitNotice({
                message: `Created ${outcome.data.ref}`,
                detail: outcome.data.title,
              });
            } else if (outcome.status === 'queued') {
              emitNotice({
                message: 'Task saved offline',
                detail: 'Will sync when reconnected.',
              });
            }
          }}
          onExpandToFullSheet={onExpandToFullSheet}
          onClose={onClose}
        />
      ) : null}

      {/* 3) "Add to a task…" Existing Task Picker */}
      <Modal
        visible={visible && mode === 'existing_picker' && Boolean(target)}
        transparent
        animationType="fade"
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
        onRequestClose={onClose}
      >
        <KeyboardAvoidingView behavior="padding" style={styles.keyboardRoot}>
          <Pressable
            testID="add-to-task-picker-backdrop"
            onPress={onClose}
            style={[
              styles.backdrop,
              layout.isPhone ? styles.backdropPhone : styles.backdropTablet,
              { backgroundColor: overlayScrim[colorMode] },
            ]}
          >
            <Pressable
              testID="add-to-task-picker"
              onPress={(e) => e.stopPropagation()}
              style={[
                styles.pickerSheet,
                layout.isPhone ? styles.sheetPhone : styles.sheetTablet,
                sheetSurfaceStyle,
                sheetShadow,
                layout.isPhone
                  ? {
                      paddingBottom: Math.max(spacing.md, insets.bottom),
                      paddingLeft: insets.left,
                      paddingRight: insets.right,
                    }
                  : { paddingBottom: spacing.md },
              ]}
            >
              <View style={[styles.header, { borderBottomColor: colors.borderHairline }]}>
                <View style={styles.headerTitleWrap}>
                  <Text
                    accessibilityRole="header"
                    style={[typography.bodySemibold, { color: colors.textPrimary }]}
                  >
                    Add to a task
                  </Text>
                  {target ? (
                    <Text
                      numberOfLines={1}
                      style={[typography.caption, { color: colors.textSecondary }]}
                    >
                      {target.title.trim() || defaultTargetTitle(target.kind)}
                    </Text>
                  ) : null}
                </View>
                <Pressable
                  testID="add-to-task-picker-close"
                  onPress={onClose}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel="Close task picker"
                  style={styles.closeBtn}
                >
                  <X size={18} color={colors.textMuted} strokeWidth={2} />
                </Pressable>
              </View>

              <View style={styles.pickerBody}>
                <View
                  style={[
                    styles.searchWrap,
                    {
                      backgroundColor:
                        effectiveSurface === 'inset' ? colors.bgSubtle : colors.bgElevated,
                      borderColor: colors.borderHairline,
                      borderRadius: effectiveSurface === 'flat' ? radii.none : radii.md,
                    },
                  ]}
                >
                  <Search size={15} color={colors.textMuted} strokeWidth={2} />
                  <TextInput
                    testID="add-to-task-search-input"
                    value={searchText}
                    onChangeText={(next) => {
                      setSearchText(next);
                      setPickerError(null);
                    }}
                    placeholder="Search tasks by title or T- number…"
                    placeholderTextColor={colors.textMuted}
                    accessibilityLabel="Search tasks"
                    returnKeyType="search"
                    style={[typography.body, styles.searchInput, { color: colors.textPrimary }]}
                  />
                  {searchText.length > 0 ? (
                    <Pressable
                      testID="add-to-task-search-clear"
                      onPress={() => setSearchText('')}
                      hitSlop={6}
                      accessibilityRole="button"
                      accessibilityLabel="Clear search"
                    >
                      <X size={14} color={colors.textMuted} strokeWidth={2} />
                    </Pressable>
                  ) : null}
                </View>

                {isOffline ? (
                  <Text
                    testID="add-to-task-offline-note"
                    style={[typography.caption, { color: colors.textSecondary }]}
                  >
                    Offline — searching tasks on this device; link will sync when reconnected.
                  </Text>
                ) : null}

                {pickerError ? (
                  <Text
                    testID="add-to-task-picker-error"
                    accessibilityRole="alert"
                    style={[typography.caption, { color: colors.statusErr }]}
                  >
                    {pickerError}
                  </Text>
                ) : null}

                <ScrollView
                  testID="add-to-task-results"
                  style={styles.resultsScroll}
                  keyboardShouldPersistTaps="handled"
                  contentContainerStyle={styles.resultsContent}
                >
                  {isPickerLoading ? (
                    <View style={styles.emptyState}>
                      <ActivityIndicator size="small" color={colors.textMuted} />
                      <Text style={[typography.caption, { color: colors.textMuted }]}>
                        {trimmedQuery.length > 0 ? 'Searching tasks…' : 'Loading tasks…'}
                      </Text>
                    </View>
                  ) : pickerSections.length === 0 ? (
                    <View style={styles.emptyState}>
                      <ListTodo size={18} color={colors.textMuted} strokeWidth={1.8} />
                      <Text style={[typography.caption, { color: colors.textMuted }]}>
                        {trimmedQuery.length > 0
                          ? 'No matching active tasks.'
                          : 'No active tasks yet.'}
                      </Text>
                    </View>
                  ) : (
                    pickerSections.map((section) => (
                      <View
                        key={section.id}
                        testID={`add-to-task-group-${section.id}`}
                        style={styles.sectionBlock}
                      >
                        <Text
                          style={[
                            typography.micro,
                            styles.sectionHeading,
                            { color: colors.textMuted },
                          ]}
                        >
                          {section.label}
                        </Text>
                        {section.items.map((candidate) => {
                          const isBusy = linkingId === candidate.id;
                          const disabled = candidate.alreadyLinked || Boolean(linkingId);
                          const subParts = [
                            candidate.parentTitle
                              ? `Subtask of ${candidate.parentTitle}`
                              : undefined,
                            candidate.stageName,
                            formatTaskDueLabel(
                              candidate.dueDate,
                              candidate.dueTime,
                              today,
                              dateTimePrefs,
                            ) ?? undefined,
                          ].filter(Boolean);

                          return (
                            <Pressable
                              key={candidate.id}
                              testID={`add-to-task-option-${candidate.ref}`}
                              disabled={disabled}
                              onPress={() => void handleSelectCandidate(candidate)}
                              accessibilityRole="button"
                              accessibilityLabel={`${candidate.ref} ${candidate.title}`}
                              accessibilityState={{ disabled }}
                              style={({ pressed }) => [
                                styles.optionRow,
                                {
                                  borderRadius:
                                    effectiveSurface === 'flat' ? radii.none : radii.sm,
                                  backgroundColor:
                                    pressed && !disabled ? colors.bgHover : 'transparent',
                                  opacity: candidate.alreadyLinked ? 0.55 : 1,
                                },
                              ]}
                            >
                              <Text
                                style={[
                                  typography.micro,
                                  styles.optionRef,
                                  {
                                    color: colors.textMuted,
                                    backgroundColor: colors.bgSubtle,
                                    borderRadius: radii.xs,
                                  },
                                ]}
                              >
                                {candidate.ref}
                              </Text>
                              <View style={styles.optionMain}>
                                <Text
                                  numberOfLines={1}
                                  style={[
                                    typography.secondary,
                                    {
                                      color: candidate.done
                                        ? colors.textMuted
                                        : colors.textPrimary,
                                      textDecorationLine: candidate.done
                                        ? 'line-through'
                                        : 'none',
                                    },
                                  ]}
                                >
                                  {candidate.title}
                                </Text>
                                {subParts.length > 0 ? (
                                  <Text
                                    numberOfLines={1}
                                    style={[typography.caption, { color: colors.textMuted }]}
                                  >
                                    {subParts.join(' · ')}
                                  </Text>
                                ) : null}
                              </View>
                              {candidate.alreadyLinked ? (
                                <View style={styles.linkedBadge}>
                                  <Check size={12} color={colors.accentText} strokeWidth={2.2} />
                                  <Text style={[typography.micro, { color: colors.accentText }]}>
                                    Linked
                                  </Text>
                                </View>
                              ) : isBusy ? (
                                <ActivityIndicator size="small" color={colors.accent} />
                              ) : null}
                            </Pressable>
                          );
                        })}
                      </View>
                    ))
                  )}
                </ScrollView>
              </View>
            </Pressable>
          </Pressable>
        </KeyboardAvoidingView>
      </Modal>

      {/* 4) Built-in "Linked to T-12 · Undo" Toast when caller doesn't supply onNotice */}
      {!onNotice && localToast ? (
        <View
          testID="add-to-tasks-toast"
          style={[
            styles.toastBar,
            {
              backgroundColor: colors.bgElevated,
              borderColor: colors.borderStrong,
              borderRadius: effectiveSurface === 'flat' ? radii.none : radii.md,
              bottom: Math.max(spacing.md, insets.bottom + 8),
            },
            shadowTokenToStyle(shadows.shadowOverlay),
          ]}
        >
          <Text
            testID="add-to-tasks-toast-message"
            numberOfLines={1}
            style={[typography.secondary, { color: colors.textPrimary, flex: 1 }]}
          >
            {localToast.undo ? `${localToast.message} · Undo` : localToast.message}
          </Text>
          {localToast.undo ? (
            <Pressable
              testID="add-to-tasks-toast-undo"
              onPress={() => localToast.undo?.()}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="Undo"
              style={styles.toastUndoBtn}
            >
              <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                Undo
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            testID="add-to-tasks-toast-dismiss"
            onPress={() => setLocalToast(null)}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel="Dismiss"
          >
            <X size={14} color={colors.textMuted} strokeWidth={2} />
          </Pressable>
        </View>
      ) : null}
    </>
  );
});

const EMPTY_STAGES: readonly TaskColumnResource[] = [];
const EMPTY_TASKS: readonly TaskResource[] = [];

const styles = StyleSheet.create({
  keyboardRoot: {
    flex: 1,
  },
  backdrop: {
    flex: 1,
  },
  backdropPhone: {
    justifyContent: 'flex-end',
  },
  backdropTablet: {
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  menuSheet: {
    borderWidth: 1,
    overflow: 'hidden',
  },
  pickerSheet: {
    borderWidth: 1,
    overflow: 'hidden',
    maxHeight: '80%',
  },
  sheetPhone: {
    width: '100%',
  },
  sheetTablet: {
    width: '100%',
    maxWidth: 480,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  headerTitleWrap: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  closeBtn: {
    minWidth: 32,
    minHeight: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  menuBody: {
    padding: 16,
    gap: 10,
  },
  menuRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 12,
    paddingVertical: 12,
    borderWidth: 1,
    minHeight: designChromeMetrics.touchTargetMin,
  },
  menuIconWrap: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  menuTextCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  pickerBody: {
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 10,
  },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    paddingHorizontal: 12,
    minHeight: designChromeMetrics.touchTargetMin,
  },
  searchInput: {
    flex: 1,
    paddingVertical: 8,
  },
  resultsScroll: {
    maxHeight: 340,
  },
  resultsContent: {
    gap: 12,
    paddingBottom: 8,
  },
  sectionBlock: {
    gap: 4,
  },
  sectionHeading: {
    fontWeight: '600',
    paddingHorizontal: 4,
  },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 8,
    paddingVertical: 8,
    minHeight: designChromeMetrics.touchTargetMin,
  },
  optionRef: {
    paddingHorizontal: 5,
    paddingVertical: 2,
    overflow: 'hidden',
  },
  optionMain: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  linkedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  emptyState: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 28,
  },
  toastBar: {
    position: 'absolute',
    left: 16,
    right: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  toastUndoBtn: {
    paddingHorizontal: 6,
    paddingVertical: 4,
  },
});
