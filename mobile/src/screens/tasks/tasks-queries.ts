import {
  checkResponse,
  isAPIError,
  newIdempotencyKey,
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';
import type { QuickAddKnownContact } from '@outpost/tasks-quick-add';
import {
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
  type UseInfiniteQueryResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';

import {
  PREFERENCES_QUERY_KEY,
  type ServerPreferences,
} from '@/calendar-primitives';
import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import {
  enqueueAddToTaskLink,
  enqueueTaskArchive,
  enqueueTaskComplete,
  enqueueTaskCreate,
  enqueueTaskDelete,
  enqueueTaskDescriptionUpdate,
  enqueueTaskListOps,
  enqueueTaskMove,
  enqueueTaskScalarPatch,
  enqueueTaskSnooze,
  enqueueTaskUnarchive,
  enqueueTaskUncomplete,
  type PendingChangesEngine,
  type TaskFollowInputPayload,
  type TaskLinkInputPayload,
  type TaskLinkKind,
  type TaskLinkListOps,
  type TaskRecurrenceInputPayload,
  type TaskReminderInputPayload,
  type TaskScalarPatchFieldsPayload,
  type TaskTagListOps,
  type TaskWaitingOnInputPayload,
  type TaskWaitingOnListOps,
} from '@/queue';
import {
  buildStorageLayout,
  createExpoTextFileStore,
  joinStoragePath,
  upsertTasksFromResources,
  type CacheStore,
  type DurableWave2StagingStore,
  type NormalizedStorageScope,
  type PendingChangeRecord,
  type StorageLayout,
  type StorageRootPaths,
  type StorageScope,
  type TextFileStore,
} from '@/storage';
import { normalizeTagList } from '@/tags';

import {
  DEFAULT_TASK_LIST_PREFERENCES,
  isTaskListGroupBy,
  isTaskListSortBy,
  msUntilNextMidnightInTimeZone,
  optimisticallyMoveTaskInList,
  todayDateKeyInTimeZone,
  type ArchiveDoneResultResource,
  type BulkTaskAction,
  type BulkTasksResultResource,
  type CompleteTaskResource,
  type ResolveTaskLinkResultResource,
  type TaskColumnResource,
  type TaskCountsResource,
  type TaskLinkResource,
  type TaskListPreferences,
  type TaskPriority,
  type TaskResource,
  type TasksPageResource,
  type TaskTagCountResource,
  type TaskWaitingOnResource,
} from './types';

export type TasksStageMetaMap =
  | ReadonlyMap<string, { readonly name: string; readonly role?: string | null }>
  | Readonly<Record<string, { readonly name: string; readonly role?: string | null }>>;

/**
 * TanStack Query keys rooted under `['tasks', ...]` so `mobile/src/sync/invalidation.ts`
 * (`case 'tasks': return [['tasks'], ['tags']]`) refreshes automatically via
 * delta sync (`/api/v1/sync/changes`) and foreground SSE (`item.changed`).
 */
export const TASKS_QUERY_KEYS = {
  root: ['tasks'] as const,
  stages: (timezone: string) => ['tasks', 'stages', timezone] as const,
  counts: (timezone: string) => ['tasks', 'counts', timezone] as const,
  tags: ['tasks', 'tags'] as const,
  list: (
    view: 'all' | 'today' | 'upcoming',
    timezone: string,
    tags: readonly string[] = [],
  ) => ['tasks', 'list', view, timezone, ...tags] as const,
  paged: (view: 'archive' | 'trash', timezone: string, limit: number) =>
    ['tasks', 'paged', view, timezone, limit] as const,
  detail: (idOrRef: string) => ['tasks', 'detail', idOrRef] as const,
  linked: (kind: TaskLinkKind, targetId: string) =>
    ['tasks', 'linked', kind, targetId] as const,
  linkedMulti: (kind: TaskLinkKind, targetIdsKey: string) =>
    ['tasks', 'linked', kind, 'multi', targetIdsKey] as const,
  search: (query: string, timezone: string) =>
    ['tasks', 'search', query, timezone] as const,
  quickAddContacts: ['tasks', 'quick-add-contacts'] as const,
  preferences: PREFERENCES_QUERY_KEY,
} as const;

export const DEFAULT_PAGED_TASKS_LIMIT = 50;
const TASKS_LIST_PAGE_LIMIT = 200;

/* -------------------------------------------------------------------------- */
/* Live API Fetchers + FTS5 Hydration                                         */
/* -------------------------------------------------------------------------- */

export async function fetchTaskStages(
  apiClient: OutpostApiClient,
  options: { readonly timezone: string; readonly signal?: AbortSignal },
): Promise<readonly TaskColumnResource[]> {
  const data = requireData(
    await apiClient.GET('/api/v1/tasks/columns', {
      signal: options.signal,
      params: { query: { timezone: options.timezone } },
    }),
  );
  return data.items ?? [];
}

export async function fetchTaskCounts(
  apiClient: OutpostApiClient,
  options: { readonly timezone: string; readonly signal?: AbortSignal },
): Promise<TaskCountsResource> {
  return requireData(
    await apiClient.GET('/api/v1/tasks/counts', {
      signal: options.signal,
      params: { query: { timezone: options.timezone } },
    }),
  );
}

export async function fetchTaskTags(
  apiClient: OutpostApiClient,
  options?: { readonly signal?: AbortSignal },
): Promise<readonly TaskTagCountResource[]> {
  const data = requireData(
    await apiClient.GET('/api/v1/tasks/tags', {
      signal: options?.signal,
    }),
  );
  return data.items ?? [];
}

export async function fetchTaskPreferences(
  apiClient: OutpostApiClient,
  options?: { readonly signal?: AbortSignal },
): Promise<ServerPreferences> {
  return requireData(
    await apiClient.GET('/api/v1/me/preferences', {
      signal: options?.signal,
    }),
  );
}

export interface TaskContactLookupItem extends QuickAddKnownContact {
  readonly email?: string | null;
  readonly photoUrl?: string | null;
}

/**
 * Fetches existing Contacts for Quick-Add `@contact` resolution (`B3`) and
 * Task Detail `Waiting On` `@Contact` avatars (`PersonAvatar`).
 */
export async function fetchQuickAddContacts(
  apiClient: OutpostApiClient,
  options?: { readonly signal?: AbortSignal },
): Promise<readonly TaskContactLookupItem[]> {
  try {
    const data = requireData(
      await apiClient.GET('/api/v1/contacts', {
        signal: options?.signal,
        params: { query: { limit: 200 } },
      }),
    );
    const out: TaskContactLookupItem[] = [];
    for (const item of data.items ?? []) {
      const displayName =
        item.display_name?.trim() ||
        [item.first_name, item.last_name].filter(Boolean).join(' ').trim() ||
        item.email?.trim() ||
        '';
      if (item.id && displayName) {
        out.push({
          id: item.id,
          label: displayName,
          email: item.email ?? null,
          photoUrl: item.photo_url ?? null,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export interface FetchTasksForViewOptions {
  readonly view: 'all' | 'today' | 'upcoming';
  readonly timezone: string;
  readonly tags?: readonly string[];
  readonly signal?: AbortSignal;
  /** Optional `cache.db` store hydrated with fetched Tasks for offline FTS5 search. */
  readonly cacheStore?: CacheStore | null;
  readonly stageMetaById?: TasksStageMetaMap;
}

/**
 * Fetches live Tasks for All Tasks (`view=board`), Today (`view=today`), or
 * Upcoming (`view=upcoming`), paginating all pages and hydrating `cache.db` FTS5
 * via `upsertTasksFromResources`.
 */
export async function fetchTasksForView(
  apiClient: OutpostApiClient,
  options: FetchTasksForViewOptions,
): Promise<readonly TaskResource[]> {
  const apiView = options.view === 'all' ? 'board' : options.view;
  const tagFilter = normalizeTagList(options.tags);
  const seen = new Set<string>();
  const items: TaskResource[] = [];
  let after: string | undefined;

  for (;;) {
    const page = requireData(
      await apiClient.GET('/api/v1/tasks', {
        signal: options.signal,
        params: {
          query: {
            view: apiView,
            timezone: options.timezone,
            limit: TASKS_LIST_PAGE_LIMIT,
            ...(tagFilter.length > 0 ? { tag: tagFilter } : {}),
            ...(after ? { after } : {}),
          },
        },
      }),
    );
    for (const item of page.items ?? []) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        items.push(item);
      }
    }
    if (!page.has_more || !page.next_cursor) {
      break;
    }
    after = page.next_cursor;
  }

  if (options.cacheStore && items.length > 0) {
    await upsertTasksFromResources(options.cacheStore, items, {
      columnMetaById: options.stageMetaById,
    }).catch(() => undefined);
  }

  return items;
}

export interface FetchPagedTasksPageOptions {
  readonly view: 'archive' | 'trash';
  readonly timezone: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
  readonly cacheStore?: CacheStore | null;
  readonly stageMetaById?: TasksStageMetaMap;
}

/**
 * Fetches one cursor-paginated page of Archive or Trash tasks (default 50 items)
 * and hydrates `cache.db` FTS5 via `upsertTasksFromResources`.
 */
export async function fetchPagedTasksPage(
  apiClient: OutpostApiClient,
  options: FetchPagedTasksPageOptions,
): Promise<TasksPageResource> {
  const limit = options.limit ?? DEFAULT_PAGED_TASKS_LIMIT;
  const page = requireData(
    await apiClient.GET('/api/v1/tasks', {
      signal: options.signal,
      params: {
        query: {
          view: options.view,
          timezone: options.timezone,
          limit,
          ...(options.cursor ? { after: options.cursor } : {}),
        },
      },
    }),
  );

  const items = page.items ?? [];
  if (options.cacheStore && items.length > 0) {
    await upsertTasksFromResources(options.cacheStore, items, {
      columnMetaById: options.stageMetaById,
    }).catch(() => undefined);
  }

  return {
    items,
    has_more: Boolean(page.has_more),
    next_cursor: page.next_cursor ?? null,
  };
}

export async function fetchTaskDetail(
  apiClient: OutpostApiClient,
  options: {
    readonly idOrRef: string;
    readonly timezone: string;
    readonly signal?: AbortSignal;
    readonly cacheStore?: CacheStore | null;
    readonly stageMetaById?: TasksStageMetaMap;
  },
): Promise<TaskResource> {
  const task = requireData(
    await apiClient.GET('/api/v1/tasks/{id}', {
      signal: options.signal,
      params: {
        path: { id: options.idOrRef },
        query: { timezone: options.timezone },
      },
    }),
  );
  if (options.cacheStore) {
    await upsertTasksFromResources(options.cacheStore, [task], {
      columnMetaById: options.stageMetaById,
    }).catch(() => undefined);
  }
  return task;
}

export function useTaskDetailQuery(
  apiClient: OutpostApiClient | null,
  options: {
    readonly idOrRef: string | null | undefined;
    readonly timezone: string;
    readonly cacheStore?: CacheStore | null;
    readonly stageMetaById?: TasksStageMetaMap;
    readonly enabled?: boolean;
  },
): UseQueryResult<TaskResource, Error> {
  const { idOrRef, timezone, cacheStore, stageMetaById, enabled = true } = options;
  const cleanId = idOrRef?.trim() ?? '';
  return useQuery({
    queryKey: TASKS_QUERY_KEYS.detail(cleanId),
    enabled: Boolean(apiClient) && Boolean(cleanId) && enabled,
    queryFn: ({ signal }) =>
      fetchTaskDetail(apiClient!, {
        idOrRef: cleanId,
        timezone,
        signal,
        cacheStore,
        stageMetaById,
      }),
  });
}

/* -------------------------------------------------------------------------- */
/* TanStack Query Hooks                                                       */
/* -------------------------------------------------------------------------- */

export function useTaskStagesQuery(
  apiClient: OutpostApiClient | null,
  timezone: string,
  enabled = true,
): UseQueryResult<readonly TaskColumnResource[], Error> {
  return useQuery({
    queryKey: TASKS_QUERY_KEYS.stages(timezone),
    enabled: Boolean(apiClient) && enabled,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => fetchTaskStages(apiClient!, { timezone, signal }),
  });
}

export function useTaskCountsQuery(
  apiClient: OutpostApiClient | null,
  timezone: string,
  enabled = true,
): UseQueryResult<TaskCountsResource, Error> {
  return useQuery({
    queryKey: TASKS_QUERY_KEYS.counts(timezone),
    enabled: Boolean(apiClient) && enabled,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => fetchTaskCounts(apiClient!, { timezone, signal }),
  });
}

export function useTaskTagsQuery(
  apiClient: OutpostApiClient | null,
  enabled = true,
): UseQueryResult<readonly TaskTagCountResource[], Error> {
  return useQuery({
    queryKey: TASKS_QUERY_KEYS.tags,
    enabled: Boolean(apiClient) && enabled,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => fetchTaskTags(apiClient!, { signal }),
  });
}

export function useTaskPreferencesQuery(
  apiClient: OutpostApiClient | null,
  enabled = true,
): UseQueryResult<ServerPreferences, Error> {
  return useQuery({
    queryKey: TASKS_QUERY_KEYS.preferences,
    enabled: Boolean(apiClient) && enabled,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => fetchTaskPreferences(apiClient!, { signal }),
  });
}

export function useQuickAddContactsQuery(
  apiClient: OutpostApiClient | null,
  enabled = true,
): UseQueryResult<readonly TaskContactLookupItem[], Error> {
  return useQuery({
    queryKey: TASKS_QUERY_KEYS.quickAddContacts,
    enabled: Boolean(apiClient) && enabled,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => fetchQuickAddContacts(apiClient!, { signal }),
  });
}

export function useTasksViewQuery(
  apiClient: OutpostApiClient | null,
  options: {
    readonly view: 'all' | 'today' | 'upcoming';
    readonly timezone: string;
    readonly tags?: readonly string[];
    readonly cacheStore?: CacheStore | null;
    readonly stageMetaById?: TasksStageMetaMap;
    readonly enabled?: boolean;
  },
): UseQueryResult<readonly TaskResource[], Error> {
  const { view, timezone, tags = [], cacheStore, stageMetaById, enabled = true } = options;
  const normalizedTags = useMemo(() => normalizeTagList(tags), [tags]);

  return useQuery({
    queryKey: TASKS_QUERY_KEYS.list(view, timezone, normalizedTags),
    enabled: Boolean(apiClient) && enabled,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      fetchTasksForView(apiClient!, {
        view,
        timezone,
        tags: normalizedTags,
        signal,
        cacheStore,
        stageMetaById,
      }),
  });
}

export function usePagedTasksQuery(
  apiClient: OutpostApiClient | null,
  options: {
    readonly view: 'archive' | 'trash';
    readonly timezone: string;
    readonly limit?: number;
    readonly cacheStore?: CacheStore | null;
    readonly stageMetaById?: TasksStageMetaMap;
    readonly enabled?: boolean;
  },
): UseInfiniteQueryResult<InfiniteData<TasksPageResource, string | undefined>, Error> {
  const {
    view,
    timezone,
    limit = DEFAULT_PAGED_TASKS_LIMIT,
    cacheStore,
    stageMetaById,
    enabled = true,
  } = options;

  return useInfiniteQuery<
    TasksPageResource,
    Error,
    InfiniteData<TasksPageResource, string | undefined>,
    readonly unknown[],
    string | undefined
  >({
    queryKey: TASKS_QUERY_KEYS.paged(view, timezone, limit),
    enabled: Boolean(apiClient) && enabled,
    initialPageParam: undefined as string | undefined,
    placeholderData: keepPreviousData,
    getNextPageParam: (page) =>
      page.has_more && page.next_cursor ? page.next_cursor : undefined,
    queryFn: ({ pageParam, signal }) =>
      fetchPagedTasksPage(apiClient!, {
        view,
        timezone,
        cursor: pageParam,
        limit,
        signal,
        cacheStore,
        stageMetaById,
      }),
  });
}

/**
 * Returns today's civil date (`YYYY-MM-DD`) in `timeZone` and automatically
 * refreshes at local midnight AND whenever the app returns to foreground
 * (`CoreRuntime.foregroundLifecycle` or React Native `AppState`), invalidating
 * `['tasks']` queries so Today, Overdue, and Upcoming stay accurate across midnight.
 */
export function useLocalToday(
  timeZone: string,
  options?: { readonly now?: () => Date },
): string {
  const queryClient = useQueryClient();
  const coreRuntime = useOptionalCoreRuntime();
  const getNow = options?.now;
  const [today, setToday] = useState(() =>
    todayDateKeyInTimeZone(timeZone, getNow ? getNow() : new Date()),
  );
  const todayRef = useRef(today);

  useEffect(() => {
    const syncToday = () => {
      const nextToday = todayDateKeyInTimeZone(
        timeZone,
        getNow ? getNow() : new Date(),
      );
      if (nextToday !== todayRef.current) {
        todayRef.current = nextToday;
        setToday(nextToday);
        void queryClient.invalidateQueries({ queryKey: TASKS_QUERY_KEYS.root });
      }
    };

    syncToday();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const delay = msUntilNextMidnightInTimeZone(
        timeZone,
        getNow ? getNow() : new Date(),
      );
      timer = setTimeout(() => {
        syncToday();
        schedule();
      }, delay);
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
        (timer as { unref?: () => void }).unref?.();
      }
    };
    schedule();

    const unsubForeground = coreRuntime?.foregroundLifecycle.subscribe((state) => {
      if (state === 'foreground') {
        syncToday();
      }
    });

    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        syncToday();
      }
    });

    return () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      unsubForeground?.();
      appStateSub.remove();
    };
  }, [coreRuntime?.foregroundLifecycle, getNow, queryClient, timeZone]);

  return today;
}

/* -------------------------------------------------------------------------- */
/* Online + Offline Mutation Executors (#1117 Pending Changes integration)    */
/* -------------------------------------------------------------------------- */

export type TaskMutationOutcome<T = TaskResource | void> =
  | { readonly status: 'sent'; readonly data?: T }
  | { readonly status: 'queued'; readonly record: PendingChangeRecord | null; readonly data?: T }
  | { readonly status: 'offline_blocked'; readonly message: string }
  | { readonly status: 'error'; readonly message: string };

export type TaskDescriptionUpdateOutcome =
  | { readonly status: 'sent'; readonly data: TaskResource }
  | { readonly status: 'queued'; readonly record: PendingChangeRecord | null }
  | {
      readonly status: 'conflict';
      readonly serverDescription: string;
      readonly serverEtag: string | null;
      readonly serverTask: TaskResource | null;
    }
  | { readonly status: 'error'; readonly message: string };

function isLikelyNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const msg = err.message.toLowerCase();
  return (
    err.name === 'TypeError' ||
    msg.includes('network') ||
    msg.includes('fetch') ||
    msg.includes('offline') ||
    msg.includes('timed out') ||
    msg.includes('connection')
  );
}

export function invalidateTasksQueries(
  queryClient: QueryClient,
  options?: { readonly includeTags?: boolean },
): void {
  void queryClient.invalidateQueries({ queryKey: TASKS_QUERY_KEYS.root });
  if (options?.includeTags) {
    void queryClient.invalidateQueries({ queryKey: ['tags'] });
  }
}

function patchTaskAcrossListCaches(
  queryClient: QueryClient,
  taskId: string,
  updater: (task: TaskResource) => TaskResource | null,
): void {
  const applyToTask = (item: TaskResource): TaskResource | null => {
    if (item.id === taskId) {
      return updater(item);
    }
    if (item.subtasks && item.subtasks.some((sub) => sub.id === taskId)) {
      const nextSubtasks: TaskResource[] = [];
      for (const sub of item.subtasks) {
        if (sub.id === taskId) {
          const updatedSub = updater(sub);
          if (updatedSub) {
            nextSubtasks.push(updatedSub);
          }
        } else {
          nextSubtasks.push(sub);
        }
      }
      return { ...item, subtasks: nextSubtasks };
    }
    return item;
  };

  queryClient.setQueriesData<readonly TaskResource[]>(
    { queryKey: ['tasks', 'list'] },
    (prev) => {
      if (!prev) {
        return prev;
      }
      const next: TaskResource[] = [];
      for (const item of prev) {
        const updated = applyToTask(item);
        if (updated) {
          next.push(updated);
        }
      }
      return next;
    },
  );

  queryClient.setQueriesData<readonly TaskResource[]>(
    { queryKey: ['tasks', 'linked'] },
    (prev) => {
      if (!prev) {
        return prev;
      }
      const next: TaskResource[] = [];
      for (const item of prev) {
        const updated = applyToTask(item);
        if (updated) {
          next.push(updated);
        }
      }
      return next;
    },
  );

  queryClient.setQueriesData<TaskResource | undefined>(
    { queryKey: ['tasks', 'detail'] },
    (prev) => {
      if (!prev) {
        return prev;
      }
      const updated = applyToTask(prev);
      return updated ?? prev;
    },
  );
}

function removeTaskAcrossPagedCaches(
  queryClient: QueryClient,
  view: 'archive' | 'trash',
  taskId: string,
): void {
  queryClient.setQueriesData<InfiniteData<TasksPageResource, string | undefined>>(
    { queryKey: ['tasks', 'paged', view] },
    (prev) => {
      if (!prev) {
        return prev;
      }
      return {
        ...prev,
        pages: prev.pages.map((page) => ({
          ...page,
          items: (page.items ?? []).filter((item) => item.id !== taskId),
        })),
      };
    },
  );
}

function resolveDoneStageId(queryClient: QueryClient): string | undefined {
  const stageQueries = queryClient.getQueriesData<readonly TaskColumnResource[]>({
    queryKey: ['tasks', 'stages'],
  });
  for (const [, stages] of stageQueries) {
    const done = stages?.find((s) => s.role === 'done');
    if (done) {
      return done.id;
    }
  }
  return undefined;
}

export function isLocalTaskId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith('local_tsk_');
}

function buildTaskQueueTargetId(
  taskId: string,
): { readonly localTaskId: string } | { readonly serverTaskId: string } {
  return isLocalTaskId(taskId)
    ? { localTaskId: taskId }
    : { serverTaskId: taskId };
}

export interface TaskMutationRuntimeDeps {
  readonly apiClient: OutpostApiClient | null;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly stagingStore?: DurableWave2StagingStore | null;
  readonly isOffline: boolean;
  readonly queryClient: QueryClient;
}

export async function executeTaskComplete(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
    readonly timezone: string;
    readonly nowIso?: string;
  },
): Promise<TaskMutationOutcome<CompleteTaskResource>> {
  const { apiClient, queueEngine, stagingStore, isOffline, task, timezone, queryClient } =
    input;
  const doneStageId = resolveDoneStageId(queryClient);
  const completedAt = input.nowIso ?? new Date().toISOString();

  const applyOptimisticComplete = () => {
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...prev,
      previous_column_id: prev.column_id,
      column_id: doneStageId ?? prev.column_id,
      completed_at: completedAt,
    }));
  };

  const enqueueOffline = async (): Promise<TaskMutationOutcome<CompleteTaskResource>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const record = await enqueueTaskComplete(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      ifMatch: task.etag ?? null,
      isRecurring: Boolean(task.has_recurrence || task.follow),
      expectedDueDate: task.due_date ?? null,
      expectedScheduledDueDate: task.scheduled_due_date ?? null,
      expectedCompletionCount: task.completion_count,
      expectedLastCompletedAt: task.last_completed_at ?? null,
      timezone,
      displayLabel: `Complete "${task.title}"`,
    });
    applyOptimisticComplete();
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/complete', {
        params: {
          path: { id: task.id },
          query: { timezone },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
      }),
    );
    const { cascaded_subtask_ids: _ignored, ...cleanTask } = updated;
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...cleanTask,
      subtasks: cleanTask.subtasks ?? prev.subtasks,
    }));
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not complete task.',
    };
  }
}

export async function executeTaskUncomplete(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
    readonly restoreSubtaskIds?: readonly string[];
    readonly expectedCompletionCount?: number;
    readonly timezone: string;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const {
    apiClient,
    queueEngine,
    stagingStore,
    isOffline,
    task,
    restoreSubtaskIds,
    expectedCompletionCount,
    timezone,
    queryClient,
  } = input;

  const applyOptimisticUncomplete = () => {
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...prev,
      column_id: prev.previous_column_id ?? prev.column_id,
      completed_at: undefined,
    }));
  };

  const enqueueOffline = async (): Promise<TaskMutationOutcome<TaskResource>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const record = await enqueueTaskUncomplete(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      ifMatch: task.etag ?? null,
      restoreSubtaskIds,
      expectedCompletionCount: expectedCompletionCount ?? task.completion_count,
      timezone,
      displayLabel: `Reopen "${task.title}"`,
    });
    applyOptimisticUncomplete();
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/uncomplete', {
        params: {
          path: { id: task.id },
          query: { timezone },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
        body: restoreSubtaskIds?.length
          ? { restore_subtask_ids: [...restoreSubtaskIds] }
          : {},
      }),
    );
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...updated,
      subtasks: updated.subtasks ?? prev.subtasks,
    }));
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not reopen task.',
    };
  }
}

export async function executeTaskSnooze(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
    readonly dueDate: string;
    readonly dueTime?: string;
    readonly timezone: string;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const {
    apiClient,
    queueEngine,
    stagingStore,
    isOffline,
    task,
    dueDate,
    dueTime,
    timezone,
    queryClient,
  } = input;

  const applyOptimisticSnooze = () => {
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...prev,
      due_date: dueDate,
      ...(dueTime !== undefined ? { due_time: dueTime || undefined } : {}),
    }));
  };

  const enqueueOffline = async (): Promise<TaskMutationOutcome<TaskResource>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const record = await enqueueTaskSnooze(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      ifMatch: task.etag ?? null,
      dueDate,
      dueTime,
      timezone,
      displayLabel: `Snooze "${task.title}" to ${dueDate}`,
    });
    applyOptimisticSnooze();
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/snooze', {
        params: {
          path: { id: task.id },
          query: { timezone },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
        body: {
          due_date: dueDate,
          ...(dueTime !== undefined ? { due_time: dueTime } : {}),
        },
      }),
    );
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...updated,
      subtasks: updated.subtasks ?? prev.subtasks,
    }));
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not snooze task.',
    };
  }
}

export async function executeTaskDelete(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
  },
): Promise<TaskMutationOutcome<void>> {
  const { apiClient, queueEngine, stagingStore, isOffline, task, queryClient } = input;

  const applyOptimisticDelete = () => {
    patchTaskAcrossListCaches(queryClient, task.id, () => null);
  };

  const enqueueOffline = async (): Promise<TaskMutationOutcome<void>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const record = await enqueueTaskDelete(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      ifMatch: task.etag ?? null,
      displayLabel: `Delete "${task.title}"`,
    });
    applyOptimisticDelete();
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    checkResponse(
      await apiClient.DELETE('/api/v1/tasks/{id}', {
        params: {
          path: { id: task.id },
          ...(task.etag ? { header: { 'If-Match': task.etag } } : {}),
        },
      }),
    );
    applyOptimisticDelete();
    invalidateTasksQueries(queryClient, { includeTags: true });
    return { status: 'sent' };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not delete task.',
    };
  }
}

export async function executeTaskArchive(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const { apiClient, queueEngine, stagingStore, isOffline, task, queryClient } = input;

  const applyOptimisticArchive = () => {
    patchTaskAcrossListCaches(queryClient, task.id, () => null);
  };

  const enqueueOffline = async (): Promise<TaskMutationOutcome<TaskResource>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const record = await enqueueTaskArchive(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      ifMatch: task.etag ?? null,
      displayLabel: `Archive "${task.title}"`,
    });
    applyOptimisticArchive();
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/archive', {
        params: {
          path: { id: task.id },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
      }),
    );
    applyOptimisticArchive();
    invalidateTasksQueries(queryClient, { includeTags: true });
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not archive task.',
    };
  }
}

export async function executeTaskUnarchive(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const { apiClient, queueEngine, stagingStore, isOffline, task, queryClient } = input;

  const applyOptimisticUnarchive = () => {
    removeTaskAcrossPagedCaches(queryClient, 'archive', task.id);
  };

  const enqueueOffline = async (): Promise<TaskMutationOutcome<TaskResource>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const record = await enqueueTaskUnarchive(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      ifMatch: task.etag ?? null,
      displayLabel: `Unarchive "${task.title}"`,
    });
    applyOptimisticUnarchive();
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/unarchive', {
        params: {
          path: { id: task.id },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
      }),
    );
    applyOptimisticUnarchive();
    invalidateTasksQueries(queryClient, { includeTags: true });
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not unarchive task.',
    };
  }
}

export async function executeTaskScalarPatch(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
    readonly patch: TaskScalarPatchFieldsPayload;
    readonly timezone?: string;
    readonly displayLabel?: string;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const {
    apiClient,
    queueEngine,
    stagingStore,
    isOffline,
    task,
    patch,
    timezone,
    displayLabel,
    queryClient,
  } = input;

  const applyOptimisticScalarPatch = () => {
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...prev,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
      ...(patch.column_id !== undefined ? { column_id: patch.column_id } : {}),
      ...(patch.due_date !== undefined ? { due_date: patch.due_date || undefined } : {}),
      ...(patch.due_time !== undefined ? { due_time: patch.due_time || undefined } : {}),
      ...(patch.start_date !== undefined ? { start_date: patch.start_date || undefined } : {}),
      ...(patch.recurrence !== undefined
        ? patch.recurrence.frequency === 'none'
          ? { has_recurrence: false, recurrence: undefined }
          : {
              has_recurrence: true,
              recurrence: {
                frequency: patch.recurrence.frequency,
                interval: patch.recurrence.interval ?? 1,
                ...(patch.recurrence.weekdays ? { weekdays: [...patch.recurrence.weekdays] } : {}),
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
                kind: patch.reminder.kind as NonNullable<TaskResource['reminder']>['kind'],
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
                  : typeof patch.follow.show_days_before_due === 'number'
                    ? { show_days_before: patch.follow.show_days_before_due }
                    : {}),
                ...(prev.follow?.target_title ? { target_title: prev.follow.target_title } : {}),
                ...(prev.follow?.repeating !== undefined ? { repeating: prev.follow.repeating } : {}),
              },
            }
        : {}),
    }));
  };

  const enqueueOffline = async (): Promise<TaskMutationOutcome<TaskResource>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const record = await enqueueTaskScalarPatch(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      ifMatch: task.etag ?? null,
      patch,
      timezone,
      displayLabel: displayLabel ?? `Update "${task.title}"`,
    });
    applyOptimisticScalarPatch();
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const body: components['schemas']['UpdateTaskInputBody'] = {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
      ...(patch.column_id !== undefined ? { column_id: patch.column_id } : {}),
      ...(patch.due_date !== undefined ? { due_date: patch.due_date } : {}),
      ...(patch.due_time !== undefined ? { due_time: patch.due_time } : {}),
      ...(patch.start_date !== undefined ? { start_date: patch.start_date } : {}),
      ...(patch.recurrence !== undefined
        ? {
            recurrence: {
              frequency: patch.recurrence.frequency,
              ...(patch.recurrence.interval !== undefined
                ? { interval: patch.recurrence.interval }
                : {}),
              ...(patch.recurrence.weekdays !== undefined
                ? {
                    weekdays: patch.recurrence.weekdays
                      ? [...patch.recurrence.weekdays]
                      : null,
                  }
                : {}),
              ...(patch.recurrence.show_days_before_due !== undefined &&
              patch.recurrence.show_days_before_due !== null
                ? { show_days_before_due: patch.recurrence.show_days_before_due }
                : {}),
            },
          }
        : {}),
      ...(patch.reminder !== undefined
        ? {
            reminder: {
              kind: patch.reminder.kind as NonNullable<
                components['schemas']['UpdateTaskInputBody']['reminder']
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
        ? {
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
                : typeof patch.follow.show_days_before_due === 'number'
                  ? { show_days_before: patch.follow.show_days_before_due }
                  : {}),
            },
          }
        : {}),
    };
    const updated = requireData(
      await apiClient.PATCH('/api/v1/tasks/{id}', {
        params: {
          path: { id: task.id },
          ...(timezone ? { query: { timezone } } : {}),
          header: {
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
        body,
      }),
    );
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...updated,
      subtasks: updated.subtasks ?? prev.subtasks,
    }));
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not update task.',
    };
  }
}

function mergeTagsWithOps(
  baseTags: readonly string[] | null | undefined,
  ops: TaskTagListOps,
): string[] {
  const set = new Set(normalizeTagList(baseTags));
  for (const tag of normalizeTagList(ops.add)) {
    set.add(tag);
  }
  for (const tag of normalizeTagList(ops.remove)) {
    set.delete(tag);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}

function mergeLinksWithOps(
  baseLinks: readonly TaskLinkResource[] | null | undefined,
  ops: TaskLinkListOps,
  optimisticMeta?: ReadonlyMap<string, Partial<TaskLinkResource>>,
): { readonly inputs: TaskLinkInputPayload[]; readonly optimistic: TaskLinkResource[] } {
  const removeKeys = new Set(
    (ops.remove ?? []).map((item) => `${item.kind}:${item.target_id.trim()}`),
  );
  const optimistic: TaskLinkResource[] = [];
  const seen = new Set<string>();
  for (const existing of baseLinks ?? []) {
    const key = `${existing.kind}:${existing.target_id}`;
    if (removeKeys.has(key) || seen.has(key)) {
      continue;
    }
    seen.add(key);
    optimistic.push(existing);
  }
  for (const added of ops.add ?? []) {
    const id = added.target_id.trim();
    if (!id) continue;
    const key = `${added.kind}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const meta = optimisticMeta?.get(key);
    optimistic.push({
      kind: added.kind,
      target_id: id,
      title: meta?.title ?? id,
      status: meta?.status ?? 'live',
      ...(meta?.task_ref ? { task_ref: meta.task_ref } : {}),
      ...(meta?.account_id ? { account_id: meta.account_id } : {}),
      ...(meta?.thread_id ? { thread_id: meta.thread_id } : {}),
      ...(meta?.calendar_id ? { calendar_id: meta.calendar_id } : {}),
    });
  }
  const inputs: TaskLinkInputPayload[] = optimistic.map((item) => ({
    kind: item.kind,
    target_id: item.target_id,
  }));
  return { inputs, optimistic };
}

function waitingOnKey(item: {
  readonly kind: string;
  readonly target_id?: string;
  readonly label?: string;
}): string {
  const target = (item.target_id ?? item.label ?? '').trim();
  return `${item.kind}:${item.kind === 'tag' ? target.toLowerCase() : target}`;
}

function mergeWaitingOnWithOps(
  baseItems: readonly TaskWaitingOnResource[] | null | undefined,
  ops: TaskWaitingOnListOps,
  optimisticMeta?: ReadonlyMap<string, Partial<TaskWaitingOnResource>>,
): { readonly inputs: TaskWaitingOnInputPayload[]; readonly optimistic: TaskWaitingOnResource[] } {
  const removeKeys = new Set((ops.remove ?? []).map((item) => waitingOnKey(item)));
  const optimistic: TaskWaitingOnResource[] = [];
  const seen = new Set<string>();
  for (const existing of baseItems ?? []) {
    const key = waitingOnKey(existing);
    if (removeKeys.has(key) || seen.has(key)) {
      continue;
    }
    seen.add(key);
    optimistic.push(existing);
  }
  for (const added of ops.add ?? []) {
    const key = waitingOnKey(added);
    const targetId = (added.target_id ?? added.label ?? '').trim();
    if (!targetId || seen.has(key)) continue;
    seen.add(key);
    const meta = optimisticMeta?.get(key);
    optimistic.push({
      kind: added.kind,
      target_id: targetId,
      label: meta?.label ?? added.label?.trim() ?? targetId,
      status: meta?.status ?? 'live',
      ...(meta?.task_ref ? { task_ref: meta.task_ref } : {}),
    });
  }
  const inputs: TaskWaitingOnInputPayload[] = optimistic.map((item) =>
    item.kind === 'text'
      ? { kind: 'text', target_id: item.target_id, label: item.label }
      : { kind: item.kind, target_id: item.target_id },
  );
  return { inputs, optimistic };
}

/**
 * Autosaves list-typed fields (`tags`, `links`, `waiting_on`):
 * - Online: exact `PATCH /api/v1/tasks/{id}` with `If-Match`.
 * - Offline (or network drop): op-based `#1117` `enqueueTaskListOps` (`add`/`remove`)
 *   so concurrent additions on another device survive `412` replay without wipeout.
 */
export async function executeTaskListOps(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
    readonly tags?: TaskTagListOps;
    readonly links?: TaskLinkListOps;
    readonly waitingOn?: TaskWaitingOnListOps;
    readonly optimisticLinkMeta?: ReadonlyMap<string, Partial<TaskLinkResource>>;
    readonly optimisticWaitingMeta?: ReadonlyMap<string, Partial<TaskWaitingOnResource>>;
    readonly timezone?: string;
    readonly displayLabel?: string;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const {
    apiClient,
    queueEngine,
    stagingStore,
    isOffline,
    task,
    tags,
    links,
    waitingOn,
    optimisticLinkMeta,
    optimisticWaitingMeta,
    timezone,
    displayLabel,
    queryClient,
  } = input;

  const mergedTags = tags ? mergeTagsWithOps(task.tags, tags) : undefined;
  const mergedLinks = links
    ? mergeLinksWithOps(task.links, links, optimisticLinkMeta)
    : undefined;
  const mergedWaiting = waitingOn
    ? mergeWaitingOnWithOps(task.waiting_on, waitingOn, optimisticWaitingMeta)
    : undefined;

  const applyOptimistic = () => {
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...prev,
      ...(mergedTags !== undefined ? { tags: mergedTags } : {}),
      ...(mergedLinks !== undefined ? { links: mergedLinks.optimistic } : {}),
      ...(mergedWaiting !== undefined
        ? {
            waiting_on: mergedWaiting.optimistic,
            is_blocked: mergedWaiting.optimistic.length > 0,
          }
        : {}),
    }));
  };

  const enqueueOffline = async (): Promise<TaskMutationOutcome<TaskResource>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const baseLinks: TaskLinkInputPayload[] = (task.links ?? []).map((l) => ({
      kind: l.kind,
      target_id: l.target_id,
    }));
    const baseWaiting: TaskWaitingOnInputPayload[] = (task.waiting_on ?? []).map((w) =>
      w.kind === 'text'
        ? { kind: 'text', target_id: w.target_id, label: w.label }
        : { kind: w.kind, target_id: w.target_id },
    );
    const record = await enqueueTaskListOps(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      ifMatch: task.etag ?? null,
      ...(tags ? { tags, baseTags: task.tags ?? [] } : {}),
      ...(links ? { links, baseLinks } : {}),
      ...(waitingOn ? { waitingOn, baseWaitingOn: baseWaiting } : {}),
      timezone,
      displayLabel: displayLabel ?? `Update "${task.title}"`,
    });
    applyOptimistic();
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const body: components['schemas']['UpdateTaskInputBody'] = {
      ...(mergedTags !== undefined ? { tags: mergedTags } : {}),
      ...(mergedLinks !== undefined ? { links: mergedLinks.inputs } : {}),
      ...(mergedWaiting !== undefined ? { waiting_on: mergedWaiting.inputs } : {}),
    };
    const updated = requireData(
      await apiClient.PATCH('/api/v1/tasks/{id}', {
        params: {
          path: { id: task.id },
          ...(timezone ? { query: { timezone } } : {}),
          header: {
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
        body,
      }),
    );
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...updated,
      subtasks: updated.subtasks ?? prev.subtasks,
    }));
    invalidateTasksQueries(queryClient, { includeTags: Boolean(tags) });
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    if (isAPIError(err) && err.code === 'task_dependency_cycle') {
      return {
        status: 'error',
        message: "Can't add that task: it would create a dependency cycle.",
      };
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not update task.',
    };
  }
}

/**
 * Autosaves a `Task`'s Markdown `description`:
 * - Online: conditional `PATCH /api/v1/tasks/{id}` with `If-Match`. On `412`,
 *   fetches the latest server version and returns `status: 'conflict'` so
 *   `TaskDescriptionConflictModal` presents both versions without losing prose.
 * - Offline (or network drop): enqueues `#1117` `enqueueTaskDescriptionUpdate`
 *   with `ifMatch` and `baseDescription` so replay detects `412` conflicts durably.
 */
export async function executeTaskDescriptionUpdate(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
    readonly description: string;
    readonly baseDescription?: string | null;
    readonly ifMatchOverride?: string | null;
    readonly timezone?: string;
  },
): Promise<TaskDescriptionUpdateOutcome> {
  const {
    apiClient,
    queueEngine,
    stagingStore,
    isOffline,
    task,
    description,
    baseDescription,
    ifMatchOverride,
    timezone,
    queryClient,
  } = input;

  const effectiveIfMatch =
    ifMatchOverride !== undefined ? ifMatchOverride : (task.etag || null);

  const enqueueOffline = async (): Promise<TaskDescriptionUpdateOutcome> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const record = await enqueueTaskDescriptionUpdate(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      ifMatch: effectiveIfMatch,
      description,
      baseDescription: baseDescription !== undefined ? baseDescription : task.description,
      timezone,
      displayLabel: `Update description of "${task.title}"`,
    });
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...prev,
      description,
    }));
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.PATCH('/api/v1/tasks/{id}', {
        params: {
          path: { id: task.id },
          ...(timezone ? { query: { timezone } } : {}),
          header: {
            ...(effectiveIfMatch ? { 'If-Match': effectiveIfMatch } : {}),
          },
        },
        body: { description },
      }),
    );
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...updated,
      subtasks: updated.subtasks ?? prev.subtasks,
    }));
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isAPIError(err) && (err.status === 412 || err.status === 428)) {
      let serverTask: TaskResource | null = null;
      try {
        serverTask = await fetchTaskDetail(apiClient, {
          idOrRef: task.id,
          timezone: timezone ?? 'UTC',
        });
      } catch {
        serverTask = null;
      }
      if (!serverTask) {
        return {
          status: 'error',
          message: 'Could not load latest version — try again.',
        };
      }
      return {
        status: 'conflict',
        serverDescription: serverTask.description,
        serverEtag: serverTask.etag || null,
        serverTask,
      };
    }
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not save description.',
    };
  }
}

export async function executeTaskStopRepeating(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
    readonly timezone: string;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const { apiClient, queueEngine, stagingStore, isOffline, task, timezone, queryClient } =
    input;

  if (isOffline) {
    return executeTaskScalarPatch({
      apiClient,
      queueEngine,
      stagingStore,
      isOffline: true,
      task,
      patch: { recurrence: { frequency: 'none' } },
      timezone,
      displayLabel: `Stop repeating "${task.title}"`,
      queryClient,
    });
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/stop-repeating', {
        params: {
          path: { id: task.id },
          query: { timezone },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
      }),
    );
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...updated,
      subtasks: updated.subtasks ?? prev.subtasks,
    }));
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return executeTaskScalarPatch({
        apiClient,
        queueEngine,
        stagingStore,
        isOffline: true,
        task,
        patch: { recurrence: { frequency: 'none' } },
        timezone,
        displayLabel: `Stop repeating "${task.title}"`,
        queryClient,
      });
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not stop repeating.',
    };
  }
}

export async function executeTaskKeepAfterEventDeleted(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly task: TaskResource;
    readonly timezone: string;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const { apiClient, isOffline, task, timezone, queryClient } = input;
  if (isOffline) {
    return {
      status: 'offline_blocked',
      message: 'Keeping a task after its followed event was deleted requires a connection.',
    };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/keep-after-event-deleted', {
        params: {
          path: { id: task.id },
          query: { timezone },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
      }),
    );
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...updated,
      subtasks: updated.subtasks ?? prev.subtasks,
    }));
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not keep task.',
    };
  }
}

export async function executeTaskDismissDeletedBlocker(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly task: TaskResource;
    readonly targetId?: string;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const { apiClient, isOffline, task, targetId, queryClient } = input;
  if (isOffline) {
    return {
      status: 'offline_blocked',
      message: 'Dismissing a deleted blocker requires a connection.',
    };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/dismiss-deleted-blocker', {
        params: {
          path: { id: task.id },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
        ...(targetId ? { body: { target_id: targetId } } : {}),
      }),
    );
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...updated,
      subtasks: updated.subtasks ?? prev.subtasks,
    }));
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not dismiss blocker.',
    };
  }
}

export async function executeTaskResolveLink(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly taskId: string;
    readonly kind: TaskLinkResource['kind'];
    readonly targetId: string;
  },
): Promise<TaskMutationOutcome<ResolveTaskLinkResultResource>> {
  const { apiClient, isOffline, taskId, kind, targetId, queryClient } = input;
  if (isOffline) {
    return {
      status: 'offline_blocked',
      message: 'Resolving linked items requires a connection.',
    };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const result = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/resolve-link', {
        params: {
          path: { id: taskId },
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
        body: { kind, target_id: targetId },
      }),
    );
    if (result.healed || result.link.status === 'deleted') {
      patchTaskAcrossListCaches(queryClient, taskId, (prev) => ({
        ...prev,
        links: (prev.links ?? []).map((item) =>
          item.kind === kind && item.target_id === targetId ? result.link : item,
        ),
      }));
      invalidateTasksQueries(queryClient);
    }
    return { status: 'sent', data: result };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not resolve linked item.',
    };
  }
}

/**
 * Executes `Upcoming` `"Show now"`:
 * - Online: `POST /api/v1/tasks/{id}/show-now` (works for both future Start dates and returning recurring tasks).
 * - Offline: clears `start_date` via `#1117`'s `enqueueTaskScalarPatch` for future Start date tasks;
 *   returning recurring tasks require a connection so server-side cycle reset & history count stay exact.
 */
export async function executeTaskShowNow(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
    readonly timezone: string;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const { apiClient, queueEngine, stagingStore, isOffline, task, timezone, queryClient } =
    input;

  const isReturningRecurring = Boolean(task.completed_at && task.return_date);

  const enqueueStartDateClearOffline = async (): Promise<
    TaskMutationOutcome<TaskResource>
  > => {
    if (isReturningRecurring) {
      return {
        status: 'offline_blocked',
        message: 'Showing a returning recurring task early requires a connection.',
      };
    }
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const record = await enqueueTaskScalarPatch(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      ifMatch: task.etag ?? null,
      patch: { start_date: '' },
      timezone,
      displayLabel: `Show "${task.title}" now`,
    });
    patchTaskAcrossListCaches(queryClient, task.id, () => null);
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueStartDateClearOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/show-now', {
        params: {
          path: { id: task.id },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
      }),
    );
    patchTaskAcrossListCaches(queryClient, task.id, () => null);
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueStartDateClearOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not show task now.',
    };
  }
}

/**
 * Cancels a queued offline Task delete (`PendingChangesEngine.discardItem`)
 * when the user taps Undo before replay begins, and re-inserts the task into
 * cached list queries so it reappears immediately.
 */
export async function executeUndoOfflineTaskDelete(input: {
  readonly queueEngine: PendingChangesEngine | null | undefined;
  readonly recordId: string;
  readonly task: TaskResource;
  readonly queryClient: QueryClient;
}): Promise<TaskMutationOutcome<void>> {
  const { queueEngine, recordId, task, queryClient } = input;
  if (!queueEngine) {
    return { status: 'error', message: 'Offline queue is unavailable.' };
  }
  const snap = await queueEngine.refreshSnapshot();
  const pending = snap.items.find((item) => item.id === recordId);
  if (!pending) {
    return { status: 'error', message: 'Delete was already synced.' };
  }
  if (pending.status === 'in_flight') {
    return { status: 'error', message: 'Delete is currently syncing.' };
  }
  await queueEngine.discardItem(recordId);
  queryClient.setQueriesData<readonly TaskResource[]>(
    { queryKey: ['tasks', 'list'] },
    (prev) => {
      if (!prev) {
        return prev;
      }
      if (prev.some((item) => item.id === task.id)) {
        return prev;
      }
      return [task, ...prev];
    },
  );
  return { status: 'sent' };
}

export async function executeTaskRestore(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly task: TaskResource;
    /** Omit `If-Match` when undoing a fresh soft-delete whose 204 bumped server ETag. */
    readonly skipIfMatch?: boolean;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const { apiClient, isOffline, task, skipIfMatch = false, queryClient } = input;
  if (isOffline) {
    return {
      status: 'offline_blocked',
      message: 'Restoring a task from Trash requires a connection.',
    };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const restored = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/restore', {
        params: {
          path: { id: task.id },
          header: {
            'Idempotency-Key': newIdempotencyKey(),
            ...(!skipIfMatch && task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
      }),
    );
    removeTaskAcrossPagedCaches(queryClient, 'trash', task.id);
    invalidateTasksQueries(queryClient, { includeTags: true });
    return { status: 'sent', data: restored };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not restore task.',
    };
  }
}

export async function executeTaskPermanentDelete(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly task: TaskResource;
  },
): Promise<TaskMutationOutcome<void>> {
  const { apiClient, isOffline, task, queryClient } = input;
  if (isOffline) {
    return {
      status: 'offline_blocked',
      message: 'Permanently deleting a task requires a connection.',
    };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    checkResponse(
      await apiClient.DELETE('/api/v1/tasks/{id}/permanent', {
        params: {
          path: { id: task.id },
          ...(task.etag ? { header: { 'If-Match': task.etag } } : {}),
        },
      }),
    );
    removeTaskAcrossPagedCaches(queryClient, 'trash', task.id);
    invalidateTasksQueries(queryClient);
    return { status: 'sent' };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not permanently delete task.',
    };
  }
}

export async function executeEmptyTaskTrash(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'>,
): Promise<TaskMutationOutcome<void>> {
  const { apiClient, isOffline, queryClient } = input;
  if (isOffline) {
    return {
      status: 'offline_blocked',
      message: 'Emptying Trash requires a connection.',
    };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    requireData(
      await apiClient.POST('/api/v1/tasks/trash/empty', {
        params: {
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
      }),
    );
    queryClient.setQueriesData<InfiniteData<TasksPageResource, string | undefined>>(
      { queryKey: ['tasks', 'paged', 'trash'] },
      (prev) =>
        prev
          ? {
              ...prev,
              pages: [{ items: [], has_more: false, next_cursor: null }],
              pageParams: [undefined],
            }
          : prev,
    );
    invalidateTasksQueries(queryClient);
    return { status: 'sent' };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not empty Trash.',
    };
  }
}

/* -------------------------------------------------------------------------- */
/* #1123 Stage Management (strictly online-only)                              */
/* -------------------------------------------------------------------------- */

const STAGE_OFFLINE_MESSAGE = 'Managing Stages requires a connection.';

function patchStagesCache(
  queryClient: QueryClient,
  updater: (stages: readonly TaskColumnResource[]) => readonly TaskColumnResource[],
): void {
  queryClient.setQueriesData<readonly TaskColumnResource[]>(
    { queryKey: ['tasks', 'stages'] },
    (prev) => (prev ? updater(prev) : prev),
  );
}

export async function executeStageCreate(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly name: string;
    readonly beforeId?: string;
    readonly afterId?: string;
  },
): Promise<TaskMutationOutcome<TaskColumnResource>> {
  const { apiClient, isOffline, name, beforeId, afterId, queryClient } = input;
  const trimmed = name.trim();
  if (!trimmed) {
    return { status: 'error', message: 'Enter a Stage name.' };
  }
  if (isOffline) {
    return { status: 'offline_blocked', message: STAGE_OFFLINE_MESSAGE };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const created = requireData(
      await apiClient.POST('/api/v1/tasks/columns', {
        params: { header: { 'Idempotency-Key': newIdempotencyKey() } },
        body: {
          name: trimmed,
          ...(beforeId ? { before_id: beforeId } : {}),
          ...(afterId ? { after_id: afterId } : {}),
        },
      }),
    );
    patchStagesCache(queryClient, (prev) => [...prev, created]);
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: created };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not create Stage.',
    };
  }
}

export async function executeStageRename(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly stage: TaskColumnResource;
    readonly name: string;
    readonly timezone: string;
  },
): Promise<TaskMutationOutcome<TaskColumnResource>> {
  const { apiClient, isOffline, stage, name, timezone, queryClient } = input;
  const trimmed = name.trim();
  if (!trimmed) {
    return { status: 'error', message: 'Enter a Stage name.' };
  }
  if (isOffline) {
    return { status: 'offline_blocked', message: STAGE_OFFLINE_MESSAGE };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.PATCH('/api/v1/tasks/columns/{id}', {
        params: {
          path: { id: stage.id },
          query: { timezone },
          header: { 'If-Match': stage.etag },
        },
        body: { name: trimmed },
      }),
    );
    patchStagesCache(queryClient, (prev) =>
      prev.map((item) => (item.id === stage.id ? updated : item)),
    );
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not rename Stage.',
    };
  }
}

export async function executeStageReorder(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly stage: TaskColumnResource;
    readonly beforeId?: string;
    readonly afterId?: string;
    readonly timezone: string;
  },
): Promise<TaskMutationOutcome<TaskColumnResource>> {
  const { apiClient, isOffline, stage, beforeId, afterId, timezone, queryClient } = input;
  if (!beforeId && !afterId) {
    return { status: 'error', message: 'Choose a destination for this Stage.' };
  }
  if (isOffline) {
    return { status: 'offline_blocked', message: STAGE_OFFLINE_MESSAGE };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const updated = requireData(
      await apiClient.PATCH('/api/v1/tasks/columns/{id}', {
        params: {
          path: { id: stage.id },
          query: { timezone },
          header: { 'If-Match': stage.etag },
        },
        body: {
          ...(beforeId ? { before_id: beforeId } : {}),
          ...(afterId ? { after_id: afterId } : {}),
        },
      }),
    );
    patchStagesCache(queryClient, (prev) => {
      const remaining = prev.filter((item) => item.id !== stage.id);
      if (beforeId) {
        const idx = remaining.findIndex((item) => item.id === beforeId);
        if (idx >= 0) {
          return [...remaining.slice(0, idx), updated, ...remaining.slice(idx)];
        }
      }
      if (afterId) {
        const idx = remaining.findIndex((item) => item.id === afterId);
        if (idx >= 0) {
          return [...remaining.slice(0, idx + 1), updated, ...remaining.slice(idx + 1)];
        }
      }
      return [...remaining, updated];
    });
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not reorder Stage.',
    };
  }
}

export async function executeStageDelete(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly stage: TaskColumnResource;
    readonly transferToStageId?: string;
  },
): Promise<TaskMutationOutcome<void>> {
  const { apiClient, isOffline, stage, transferToStageId, queryClient } = input;
  if (isOffline) {
    return { status: 'offline_blocked', message: STAGE_OFFLINE_MESSAGE };
  }
  if (stage.role === 'inbox' || stage.role === 'done') {
    return {
      status: 'error',
      message: `${stage.name} is a built-in Stage and cannot be deleted.`,
    };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    checkResponse(
      await apiClient.DELETE('/api/v1/tasks/columns/{id}', {
        params: {
          path: { id: stage.id },
          query: transferToStageId
            ? { transfer_to_column_id: transferToStageId }
            : undefined,
          header: { 'If-Match': stage.etag },
        },
      }),
    );
    patchStagesCache(queryClient, (prev) =>
      prev.filter((item) => item.id !== stage.id),
    );
    invalidateTasksQueries(queryClient);
    return { status: 'sent' };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not delete Stage.',
    };
  }
}

export async function executeStageArchiveDone(
  input: Omit<TaskMutationRuntimeDeps, 'queueEngine' | 'stagingStore'> & {
    readonly stage: TaskColumnResource;
  },
): Promise<TaskMutationOutcome<ArchiveDoneResultResource>> {
  const { apiClient, isOffline, stage, queryClient } = input;
  if (isOffline) {
    return {
      status: 'offline_blocked',
      message: 'Archiving done tasks in a Stage requires a connection.',
    };
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const res = requireData(
      await apiClient.POST('/api/v1/tasks/columns/{id}/archive-done', {
        params: {
          path: { id: stage.id },
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
      }),
    );
    invalidateTasksQueries(queryClient, { includeTags: true });
    return { status: 'sent', data: res };
  } catch (err) {
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not archive done tasks.',
    };
  }
}

/* -------------------------------------------------------------------------- */
/* #1123 Task Move / Subtask Nest / Bulk / Quick-Add Create (Online + Offline)*/
/* -------------------------------------------------------------------------- */

export async function executeTaskMove(
  input: TaskMutationRuntimeDeps & {
    readonly task: TaskResource;
    readonly columnId?: string;
    readonly beforeId?: string;
    readonly afterId?: string;
    readonly parentId?: string;
    readonly movesIntoDone?: boolean;
    readonly movesOutOfDone?: boolean;
    readonly timezone: string;
    readonly nowIso?: string;
  },
): Promise<TaskMutationOutcome<CompleteTaskResource>> {
  const {
    apiClient,
    queueEngine,
    stagingStore,
    isOffline,
    task,
    columnId,
    beforeId,
    afterId,
    parentId,
    movesIntoDone = false,
    movesOutOfDone = false,
    timezone,
    nowIso,
    queryClient,
  } = input;

  const idempotencyKey = newIdempotencyKey();

  const applyOptimisticMove = () => {
    queryClient.setQueriesData<readonly TaskResource[]>(
      { queryKey: ['tasks', 'list'] },
      (prev) =>
        prev
          ? optimisticallyMoveTaskInList(prev, {
              taskId: task.id,
              columnId,
              beforeId,
              afterId,
              parentId,
              movesIntoDone,
              movesOutOfDone,
              nowIso,
            })
          : prev,
    );
  };

  const enqueueOffline = async (
    alreadyOptimisticallyApplied: boolean,
  ): Promise<TaskMutationOutcome<CompleteTaskResource>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const record = await enqueueTaskMove(queueEngine, stagingStore, {
      ...buildTaskQueueTargetId(task.id),
      idempotencyKey,
      ifMatch: task.etag ?? null,
      columnId,
      beforeId,
      afterId,
      parentId,
      movesIntoDone,
      isRecurring: Boolean(task.has_recurrence || task.follow),
      expectedDueDate: task.due_date ?? null,
      expectedScheduledDueDate: task.scheduled_due_date ?? null,
      expectedCompletionCount: task.completion_count,
      expectedLastCompletedAt: task.last_completed_at ?? null,
      timezone,
      displayLabel: parentId
        ? `Make "${task.title}" a subtask`
        : `Move "${task.title}"`,
    });
    if (!alreadyOptimisticallyApplied) {
      applyOptimisticMove();
    }
    return { status: 'queued', record };
  };

  if (isOffline) {
    return enqueueOffline(false);
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  // S7: Apply optimistic move immediately before awaiting server reply, capturing
  // prior snapshots so we can roll back cleanly on non-network server errors.
  const priorSnapshots = queryClient.getQueriesData<readonly TaskResource[]>({
    queryKey: ['tasks', 'list'],
  });
  const rollbackOptimisticMove = () => {
    for (const [key, data] of priorSnapshots) {
      queryClient.setQueryData(key, data);
    }
  };
  applyOptimisticMove();

  try {
    const moved = requireData(
      await apiClient.POST('/api/v1/tasks/{id}/move', {
        params: {
          path: { id: task.id },
          query: { timezone },
          header: {
            'Idempotency-Key': idempotencyKey,
            ...(task.etag ? { 'If-Match': task.etag } : {}),
          },
        },
        body: {
          ...(columnId !== undefined ? { column_id: columnId } : {}),
          ...(beforeId !== undefined ? { before_id: beforeId } : {}),
          ...(afterId !== undefined ? { after_id: afterId } : {}),
          ...(parentId !== undefined ? { parent_id: parentId } : {}),
        },
      }),
    );
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: moved };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline(true);
    }
    rollbackOptimisticMove();
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not move task.',
    };
  }
}

export async function executeBulkTasks(
  input: TaskMutationRuntimeDeps & {
    readonly tasks: readonly TaskResource[];
    readonly action: BulkTaskAction;
    readonly columnId?: string;
    readonly movesIntoDone?: boolean;
    readonly priority?: TaskPriority;
    readonly dueDate?: string;
    readonly dueTime?: string;
    readonly addTags?: readonly string[];
    readonly removeTags?: readonly string[];
    readonly timezone: string;
  },
): Promise<TaskMutationOutcome<BulkTasksResultResource>> {
  const {
    apiClient,
    queueEngine,
    stagingStore,
    isOffline,
    tasks,
    action,
    columnId,
    movesIntoDone = false,
    priority,
    dueDate,
    dueTime,
    addTags,
    removeTags,
    timezone,
    queryClient,
  } = input;

  if (tasks.length === 0) {
    return { status: 'error', message: 'Select at least one task.' };
  }
  if (tasks.length > 100) {
    return { status: 'error', message: 'Select up to 100 tasks at a time.' };
  }

  const normalizedAdd = normalizeTagList(addTags);
  const normalizedRemove = normalizeTagList(removeTags);

  const enqueueOffline = async (): Promise<TaskMutationOutcome<BulkTasksResultResource>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    let lastRecord: PendingChangeRecord | null = null;
    for (const task of tasks) {
      if (action === 'move' && columnId) {
        lastRecord = await enqueueTaskMove(queueEngine, stagingStore, {
          ...buildTaskQueueTargetId(task.id),
          ifMatch: task.etag ?? null,
          columnId,
          movesIntoDone,
          isRecurring: Boolean(task.has_recurrence || task.follow),
          expectedDueDate: task.due_date ?? null,
          expectedScheduledDueDate: task.scheduled_due_date ?? null,
          expectedCompletionCount: task.completion_count,
          expectedLastCompletedAt: task.last_completed_at ?? null,
          timezone,
          displayLabel: `Move "${task.title}"`,
        });
        patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
          ...prev,
          column_id: columnId,
          ...(movesIntoDone && !prev.completed_at
            ? { completed_at: new Date().toISOString(), previous_column_id: prev.column_id }
            : {}),
        }));
      } else if (action === 'priority' && priority !== undefined) {
        lastRecord = await enqueueTaskScalarPatch(queueEngine, stagingStore, {
          ...buildTaskQueueTargetId(task.id),
          ifMatch: task.etag ?? null,
          patch: { priority },
          timezone,
          displayLabel: `Set priority on "${task.title}"`,
        });
        patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
          ...prev,
          priority,
        }));
      } else if (action === 'due_date' && dueDate !== undefined) {
        lastRecord = await enqueueTaskScalarPatch(queueEngine, stagingStore, {
          ...buildTaskQueueTargetId(task.id),
          ifMatch: task.etag ?? null,
          patch: {
            due_date: dueDate,
            ...(dueTime !== undefined ? { due_time: dueTime } : {}),
          },
          timezone,
          displayLabel: dueDate
            ? `Set due date on "${task.title}"`
            : `Clear due date on "${task.title}"`,
        });
        patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
          ...prev,
          due_date: dueDate || undefined,
          ...(dueTime !== undefined ? { due_time: dueTime || undefined } : {}),
        }));
      } else if (action === 'tag' && (normalizedAdd.length > 0 || normalizedRemove.length > 0)) {
        lastRecord = await enqueueTaskListOps(queueEngine, stagingStore, {
          ...buildTaskQueueTargetId(task.id),
          ifMatch: task.etag ?? null,
          tags: {
            ...(normalizedAdd.length > 0 ? { add: normalizedAdd } : {}),
            ...(normalizedRemove.length > 0 ? { remove: normalizedRemove } : {}),
          },
          baseTags: task.tags ?? [],
          timezone,
          displayLabel: `Update tags on "${task.title}"`,
        });
        patchTaskAcrossListCaches(queryClient, task.id, (prev) => {
          const current = new Set(normalizeTagList(prev.tags));
          for (const t of normalizedAdd) current.add(t);
          for (const t of normalizedRemove) current.delete(t);
          return { ...prev, tags: [...current].sort() };
        });
      } else if (action === 'archive') {
        lastRecord = await enqueueTaskArchive(queueEngine, stagingStore, {
          ...buildTaskQueueTargetId(task.id),
          ifMatch: task.etag ?? null,
          displayLabel: `Archive "${task.title}"`,
        });
        patchTaskAcrossListCaches(queryClient, task.id, () => null);
      } else if (action === 'delete') {
        lastRecord = await enqueueTaskDelete(queueEngine, stagingStore, {
          ...buildTaskQueueTargetId(task.id),
          ifMatch: task.etag ?? null,
          displayLabel: `Delete "${task.title}"`,
        });
        patchTaskAcrossListCaches(queryClient, task.id, () => null);
      }
    }
    return { status: 'queued', record: lastRecord };
  };

  if (isOffline) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const res = requireData(
      await apiClient.POST('/api/v1/tasks/bulk', {
        params: {
          query: { timezone },
          header: { 'Idempotency-Key': newIdempotencyKey() },
        },
        body: {
          task_ids: tasks.map((t) => t.id),
          action,
          ...(columnId !== undefined ? { column_id: columnId } : {}),
          ...(priority !== undefined ? { priority } : {}),
          ...(dueDate !== undefined ? { due_date: dueDate } : {}),
          ...(dueTime !== undefined ? { due_time: dueTime } : {}),
          ...(normalizedAdd.length > 0 ? { add_tags: normalizedAdd } : {}),
          ...(normalizedRemove.length > 0 ? { remove_tags: normalizedRemove } : {}),
        },
      }),
    );
    invalidateTasksQueries(queryClient, { includeTags: action === 'tag' || action === 'archive' || action === 'delete' });
    return { status: 'sent', data: res };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not update selected tasks.',
    };
  }
}

export async function executeTaskCreate(
  input: TaskMutationRuntimeDeps & {
    readonly title: string;
    readonly description?: string;
    readonly columnId?: string;
    readonly parentId?: string;
    readonly priority?: TaskPriority;
    readonly dueDate?: string;
    readonly dueTime?: string;
    readonly startDate?: string;
    readonly recurrence?: TaskRecurrenceInputPayload;
    readonly reminder?: TaskReminderInputPayload;
    readonly follow?: TaskFollowInputPayload;
    readonly tags?: readonly string[];
    readonly links?: readonly TaskLinkInputPayload[];
    readonly waitingOn?: readonly TaskWaitingOnInputPayload[];
    readonly timezone: string;
    readonly nowIso?: string;
  },
): Promise<TaskMutationOutcome<TaskResource>> {
  const {
    apiClient,
    queueEngine,
    stagingStore,
    isOffline,
    title,
    description,
    columnId,
    parentId,
    priority,
    dueDate,
    dueTime,
    startDate,
    recurrence,
    reminder,
    follow,
    tags,
    links,
    waitingOn,
    timezone,
    nowIso,
    queryClient,
  } = input;

  const trimmedTitle = title.trim();
  if (!trimmedTitle) {
    return { status: 'error', message: 'Enter a task title.' };
  }
  const normalizedTags = normalizeTagList(tags);
  // S9: Reuse the exact same Idempotency-Key across online POST and network-error offline fallback.
  const idempotencyKey = newIdempotencyKey();

  const resolveInboxOrFirstStageId = (): string => {
    if (columnId) {
      return columnId;
    }
    const stageQueries = queryClient.getQueriesData<readonly TaskColumnResource[]>({
      queryKey: ['tasks', 'stages'],
    });
    for (const [, list] of stageQueries) {
      const inbox = list?.find((s) => s.role === 'inbox') ?? list?.[0];
      if (inbox) {
        return inbox.id;
      }
    }
    return '';
  };

  const insertCreatedIntoCaches = (created: TaskResource) => {
    if (parentId) {
      patchTaskAcrossListCaches(queryClient, parentId, (parent) => ({
        ...parent,
        subtasks: [...(parent.subtasks ?? []), created],
      }));
      return;
    }
    queryClient.setQueriesData<readonly TaskResource[]>(
      { queryKey: ['tasks', 'list', 'all'] },
      (prev) => (prev ? [created, ...prev] : [created]),
    );
    const matchingTargets = new Set<string>();
    for (const link of created.links ?? []) {
      if (link.target_id.trim()) {
        matchingTargets.add(`${link.kind}:${link.target_id.trim()}`);
      }
    }
    for (const blocker of created.waiting_on ?? []) {
      if (blocker.kind === 'contact' && blocker.target_id.trim()) {
        matchingTargets.add(`contact:${blocker.target_id.trim()}`);
      }
    }
    for (const entry of matchingTargets) {
      const sep = entry.indexOf(':');
      const kind = entry.slice(0, sep) as TaskLinkKind;
      const targetId = entry.slice(sep + 1);
      queryClient.setQueryData<readonly TaskResource[]>(
        TASKS_QUERY_KEYS.linked(kind, targetId),
        (prev) => {
          if (!prev) return [created];
          if (prev.some((t) => t.id === created.id)) return prev;
          return [created, ...prev];
        },
      );
      queryClient.setQueriesData<readonly TaskResource[]>(
        { queryKey: ['tasks', 'linked', kind, 'multi'] },
        (prev) => {
          if (!prev) return prev;
          if (prev.some((t) => t.id === created.id)) return prev;
          return [created, ...prev];
        },
      );
    }
  };

  const enqueueOffline = async (): Promise<TaskMutationOutcome<TaskResource>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const resolvedColumnId = resolveInboxOrFirstStageId();
    const res = await enqueueTaskCreate(queueEngine, stagingStore, {
      idempotencyKey,
      ...(parentId && isLocalTaskId(parentId)
        ? { localParentTaskId: parentId }
        : {}),
      task: {
        title: trimmedTitle,
        ...(description ? { description } : {}),
        ...(parentId && !isLocalTaskId(parentId) ? { parent_id: parentId } : {}),
        ...(resolvedColumnId && !parentId ? { column_id: resolvedColumnId } : {}),
        ...(priority ? { priority } : {}),
        ...(dueDate ? { due_date: dueDate } : {}),
        ...(dueDate && dueTime ? { due_time: dueTime } : {}),
        ...(startDate ? { start_date: startDate } : {}),
        ...(recurrence ? { recurrence } : {}),
        ...(reminder ? { reminder } : {}),
        ...(follow ? { follow } : {}),
        ...(normalizedTags.length > 0 ? { tags: normalizedTags } : {}),
        ...(links && links.length > 0 ? { links } : {}),
        ...(waitingOn && waitingOn.length > 0 ? { waiting_on: waitingOn } : {}),
      },
      timezone,
      displayLabel: parentId
        ? `Add subtask "${trimmedTitle}"`
        : `Create "${trimmedTitle}"`,
    });
    const ts = nowIso ?? new Date().toISOString();
    const optimisticTask: TaskResource = {
      id: res.localTaskId,
      task_number: 0,
      ref: 'T-NEW',
      column_id: resolvedColumnId,
      ...(parentId ? { parent_id: parentId } : {}),
      title: trimmedTitle,
      description: description ?? '',
      priority: priority ?? 'none',
      position: '0',
      has_recurrence: Boolean(recurrence && recurrence.frequency !== 'none'),
      ...(dueDate ? { due_date: dueDate } : {}),
      ...(dueDate && dueTime ? { due_time: dueTime } : {}),
      ...(startDate ? { start_date: startDate } : {}),
      ...(normalizedTags.length > 0 ? { tags: normalizedTags } : {}),
      ...(links && links.length > 0
        ? {
            links: links.map((l) => ({
              kind: l.kind,
              target_id: l.target_id,
              title: l.target_id,
              status: 'live' as const,
            })),
          }
        : {}),
      ...(waitingOn && waitingOn.length > 0
        ? {
            is_blocked: true,
            waiting_on: waitingOn.map((w) => ({
              kind: w.kind,
              target_id: w.target_id ?? w.label ?? '',
              label: w.label ?? w.target_id ?? '',
              status: 'live' as const,
            })),
          }
        : {}),
      created_at: ts,
      updated_at: ts,
      version: 1,
      etag: '',
    };
    insertCreatedIntoCaches(optimisticTask);
    return { status: 'queued', record: res.record, data: optimisticTask };
  };

  if (isOffline) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const created = requireData(
      await apiClient.POST('/api/v1/tasks', {
        params: {
          query: { timezone },
          header: { 'Idempotency-Key': idempotencyKey },
        },
        body: {
          title: trimmedTitle,
          ...(description ? { description } : {}),
          ...(parentId ? { parent_id: parentId } : {}),
          ...(columnId && !parentId ? { column_id: columnId } : {}),
          ...(priority ? { priority } : {}),
          ...(dueDate ? { due_date: dueDate } : {}),
          ...(dueDate && dueTime ? { due_time: dueTime } : {}),
          ...(startDate ? { start_date: startDate } : {}),
          ...(recurrence
            ? {
                recurrence: {
                  frequency: recurrence.frequency,
                  ...(recurrence.interval !== undefined ? { interval: recurrence.interval } : {}),
                  ...(recurrence.weekdays !== undefined
                    ? { weekdays: recurrence.weekdays ? [...recurrence.weekdays] : null }
                    : {}),
                  ...(recurrence.show_days_before_due !== undefined &&
                  recurrence.show_days_before_due !== null
                    ? { show_days_before_due: recurrence.show_days_before_due }
                    : {}),
                },
              }
            : {}),
          ...(reminder
            ? {
                reminder: {
                  kind: reminder.kind as NonNullable<
                    components['schemas']['CreateTaskInputBody']['reminder']
                  >['kind'],
                  ...(typeof reminder.offset_minutes === 'number'
                    ? { offset_minutes: reminder.offset_minutes }
                    : {}),
                  ...(typeof reminder.time === 'string' ? { time: reminder.time } : {}),
                },
              }
            : {}),
          ...(follow
            ? {
                follow: {
                  kind: follow.kind,
                  ...(typeof follow.event_id === 'string' ? { event_id: follow.event_id } : {}),
                  ...(typeof follow.contact_id === 'string'
                    ? { contact_id: follow.contact_id }
                    : {}),
                  ...(typeof follow.show_days_before === 'number'
                    ? { show_days_before: follow.show_days_before }
                    : typeof follow.show_days_before_due === 'number'
                      ? { show_days_before: follow.show_days_before_due }
                      : {}),
                },
              }
            : {}),
          ...(normalizedTags.length > 0 ? { tags: normalizedTags } : {}),
          ...(links && links.length > 0 ? { links: [...links] } : {}),
          ...(waitingOn && waitingOn.length > 0 ? { waiting_on: [...waitingOn] } : {}),
        },
      }),
    );
    insertCreatedIntoCaches(created);
    invalidateTasksQueries(queryClient, { includeTags: normalizedTags.length > 0 });
    return { status: 'sent', data: created };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not create task.',
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Per-device remembered List grouping & sorting store                        */
/* -------------------------------------------------------------------------- */

export const TASKS_LIST_PREFERENCES_FILENAME = 'outpost-tasks-list-prefs.json';

export interface TasksListPreferencesStore {
  readonly filePath: string;
  readonly scope: NormalizedStorageScope;
  read(): Promise<TaskListPreferences | null>;
  write(prefs: TaskListPreferences): Promise<void>;
  clear(): Promise<void>;
}

function parseTaskListPreferencesJson(raw: string): TaskListPreferences | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    const groupBy = isTaskListGroupBy(rec.groupBy)
      ? rec.groupBy
      : DEFAULT_TASK_LIST_PREFERENCES.groupBy;
    const sortBy = isTaskListSortBy(rec.sortBy)
      ? rec.sortBy
      : DEFAULT_TASK_LIST_PREFERENCES.sortBy;
    return { groupBy, sortBy };
  } catch {
    return null;
  }
}

export function createTasksListPreferencesStore(
  layoutOrConfig:
    | Pick<StorageLayout, 'persistentScopeDir' | 'scope'>
    | { readonly roots: StorageRootPaths; readonly scope: StorageScope },
  textFiles: TextFileStore = createExpoTextFileStore(),
): TasksListPreferencesStore {
  const resolved =
    'persistentScopeDir' in layoutOrConfig
      ? layoutOrConfig
      : buildStorageLayout(layoutOrConfig.roots, layoutOrConfig.scope);
  const filePath = joinStoragePath(
    resolved.persistentScopeDir,
    TASKS_LIST_PREFERENCES_FILENAME,
  );

  return {
    filePath,
    scope: resolved.scope,
    async read(): Promise<TaskListPreferences | null> {
      const raw = await textFiles.readText(filePath);
      if (raw === null) {
        return null;
      }
      return parseTaskListPreferencesJson(raw);
    },
    async write(prefs: TaskListPreferences): Promise<void> {
      const normalized: TaskListPreferences = {
        groupBy: isTaskListGroupBy(prefs.groupBy)
          ? prefs.groupBy
          : DEFAULT_TASK_LIST_PREFERENCES.groupBy,
        sortBy: isTaskListSortBy(prefs.sortBy)
          ? prefs.sortBy
          : DEFAULT_TASK_LIST_PREFERENCES.sortBy,
      };
      await textFiles.writeText(filePath, JSON.stringify(normalized));
    },
    async clear(): Promise<void> {
      await textFiles.deleteFile(filePath);
    },
  };
}

let currentListPrefs: TaskListPreferences = DEFAULT_TASK_LIST_PREFERENCES;
let boundListStore: TasksListPreferencesStore | null = null;
let listStoreGeneration = 0;
let listMutationSeq = 0;
let listWriteQueue: Promise<void> = Promise.resolve();
let defaultListTextFiles: TextFileStore | null = null;
const listPrefListeners = new Set<() => void>();

function getDefaultListTextFiles(): TextFileStore {
  if (!defaultListTextFiles) {
    defaultListTextFiles = createExpoTextFileStore();
  }
  return defaultListTextFiles;
}

export function setTasksListPreferencesTextFileStore(
  textFiles: TextFileStore | null,
): void {
  defaultListTextFiles = textFiles;
}

function notifyListPrefListeners(): void {
  for (const listener of [...listPrefListeners]) {
    if (listPrefListeners.has(listener)) {
      listener();
    }
  }
}

function enqueueListPrefsPersist(
  targetStore: TasksListPreferencesStore | null,
  snapshot: TaskListPreferences,
): void {
  if (!targetStore) {
    return;
  }
  const gen = listStoreGeneration;
  listWriteQueue = listWriteQueue.then(async () => {
    if (gen !== listStoreGeneration) {
      return;
    }
    try {
      await targetStore.write(snapshot);
    } catch {
      // Best-effort per-device persistence.
    }
  });
}

export function getTasksListPreferences(): TaskListPreferences {
  return currentListPrefs;
}

export function setTasksListPreferences(next: Partial<TaskListPreferences>): void {
  const nextGroupBy =
    next.groupBy !== undefined && isTaskListGroupBy(next.groupBy)
      ? next.groupBy
      : currentListPrefs.groupBy;
  const nextSortBy =
    next.sortBy !== undefined && isTaskListSortBy(next.sortBy)
      ? next.sortBy
      : currentListPrefs.sortBy;
  if (
    nextGroupBy === currentListPrefs.groupBy &&
    nextSortBy === currentListPrefs.sortBy
  ) {
    return;
  }
  listMutationSeq += 1;
  currentListPrefs = { groupBy: nextGroupBy, sortBy: nextSortBy };
  enqueueListPrefsPersist(boundListStore, currentListPrefs);
  notifyListPrefListeners();
}

export async function hydrateTasksListPreferences(
  store: TasksListPreferencesStore,
): Promise<TaskListPreferences> {
  const scopeChanged = boundListStore?.filePath !== store.filePath;
  boundListStore = store;
  if (scopeChanged) {
    listStoreGeneration += 1;
    listMutationSeq += 1;
    currentListPrefs = DEFAULT_TASK_LIST_PREFERENCES;
    notifyListPrefListeners();
  }

  const readGen = listStoreGeneration;
  const readSeq = listMutationSeq;
  let persisted: TaskListPreferences | null = null;
  try {
    persisted = await store.read();
  } catch {
    persisted = null;
  }
  if (readGen !== listStoreGeneration || readSeq !== listMutationSeq) {
    return currentListPrefs;
  }
  const next = persisted ?? DEFAULT_TASK_LIST_PREFERENCES;
  if (
    next.groupBy !== currentListPrefs.groupBy ||
    next.sortBy !== currentListPrefs.sortBy
  ) {
    currentListPrefs = next;
    notifyListPrefListeners();
  }
  return currentListPrefs;
}

export async function flushTasksListPreferencesWrites(): Promise<void> {
  await listWriteQueue;
}

export function resetTasksListPreferences(): void {
  listStoreGeneration += 1;
  listMutationSeq += 1;
  boundListStore = null;
  currentListPrefs = DEFAULT_TASK_LIST_PREFERENCES;
  notifyListPrefListeners();
}

function subscribeListPrefs(listener: () => void): () => void {
  listPrefListeners.add(listener);
  return () => {
    listPrefListeners.delete(listener);
  };
}

export function useTasksListPreferences(options?: {
  readonly store?: TasksListPreferencesStore | null;
}): {
  readonly prefs: TaskListPreferences;
  readonly setPrefs: (next: Partial<TaskListPreferences>) => void;
} {
  const mobileRuntime = useOptionalMobileRuntime();
  const storageLayout = mobileRuntime?.storage?.layout ?? null;
  const explicitStore = options?.store;

  const autoStore = useMemo<TasksListPreferencesStore | null>(() => {
    if (explicitStore !== undefined) {
      return explicitStore;
    }
    if (!storageLayout) {
      return null;
    }
    return createTasksListPreferencesStore(storageLayout, getDefaultListTextFiles());
  }, [explicitStore, storageLayout]);

  useEffect(() => {
    if (!autoStore) {
      return;
    }
    void hydrateTasksListPreferences(autoStore);
  }, [autoStore]);

  const prefs = useSyncExternalStore(
    subscribeListPrefs,
    getTasksListPreferences,
    getTasksListPreferences,
  );

  return {
    prefs,
    setPrefs: setTasksListPreferences,
  };
}

/* -------------------------------------------------------------------------- */
/* Cross-App Linked Tasks & Add-to-Task Link Helpers (#1126)                  */
/* -------------------------------------------------------------------------- */

export type TaskSearchHitResource = components['schemas']['TaskSearchHit'];

export interface PartitionedLinkedTasks {
  readonly waitingTasks: readonly TaskResource[];
  readonly linkedTasks: readonly TaskResource[];
}

/**
 * Partitions linked Tasks for a Contact into `"Waiting on <Name>"` blockers
 * and directly linked Tasks, matching web (`web/src/tasks/linked-tasks.tsx`).
 */
export function partitionLinkedTasks(
  tasks: readonly TaskResource[],
  kind: TaskLinkKind,
  targetId?: string | null,
): PartitionedLinkedTasks {
  const trimmed = targetId?.trim();
  if (kind !== 'contact' || !trimmed) {
    return { waitingTasks: [], linkedTasks: [...tasks] };
  }
  const waitingTasks: TaskResource[] = [];
  const linkedTasks: TaskResource[] = [];
  for (const task of tasks) {
    const isWaitingOnTarget = (task.waiting_on ?? []).some(
      (blocker) => blocker.kind === 'contact' && blocker.target_id === trimmed,
    );
    if (isWaitingOnTarget) {
      waitingTasks.push(task);
    } else {
      linkedTasks.push(task);
    }
  }
  return { waitingTasks, linkedTasks };
}

export function normalizeTaskLinkInputs(
  links: readonly Pick<TaskLinkInputPayload, 'kind' | 'target_id'>[],
): TaskLinkInputPayload[] {
  const seen = new Set<string>();
  const out: TaskLinkInputPayload[] = [];
  for (const link of links) {
    const targetId = link.target_id.trim();
    if (!targetId) continue;
    const key = `${link.kind}:${targetId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: link.kind, target_id: targetId });
  }
  return out;
}

export function appendTaskLink(
  existing: readonly Pick<TaskLinkInputPayload, 'kind' | 'target_id'>[],
  addition: TaskLinkInputPayload,
): { readonly links: TaskLinkInputPayload[]; readonly alreadyPresent: boolean } {
  const normalized = normalizeTaskLinkInputs(existing);
  const targetId = addition.target_id.trim();
  const alreadyPresent = normalized.some(
    (entry) => entry.kind === addition.kind && entry.target_id === targetId,
  );
  if (alreadyPresent || !targetId) {
    return { links: normalized, alreadyPresent };
  }
  return {
    links: normalizeTaskLinkInputs([...normalized, { kind: addition.kind, target_id: targetId }]),
    alreadyPresent: false,
  };
}

export function removeTaskLink(
  existing: readonly Pick<TaskLinkInputPayload, 'kind' | 'target_id'>[],
  target: TaskLinkInputPayload,
): TaskLinkInputPayload[] {
  const targetId = target.target_id.trim();
  return normalizeTaskLinkInputs(
    existing.filter((entry) => !(entry.kind === target.kind && entry.target_id === targetId)),
  );
}

/**
 * Fetches active Tasks linked to a workspace item (`GET /api/v1/tasks/linked`).
 * Returns `[]` on 404 (matching web when a target was deleted or not yet indexed).
 */
export async function fetchLinkedTasks(
  apiClient: OutpostApiClient,
  kind: TaskLinkKind,
  targetId: string,
  signal?: AbortSignal,
): Promise<TaskResource[]> {
  const trimmed = targetId.trim();
  if (!trimmed) {
    return [];
  }
  try {
    const data = requireData(
      await apiClient.GET('/api/v1/tasks/linked', {
        signal,
        params: {
          query: {
            kind,
            target_id: trimmed,
          },
        },
      }),
    );
    return data.items ?? [];
  } catch (err) {
    if (isAPIError(err) && err.status === 404) {
      return [];
    }
    throw err;
  }
}

export async function fetchMultiLinkedTasks(
  apiClient: OutpostApiClient,
  kind: TaskLinkKind,
  targetIds: readonly string[],
  signal?: AbortSignal,
): Promise<TaskResource[]> {
  const uniqueIds = Array.from(
    new Set(targetIds.map((id) => id.trim()).filter((id) => id.length > 0)),
  ).slice(0, 15);
  if (uniqueIds.length === 0) {
    return [];
  }
  const lists = await Promise.all(
    uniqueIds.map((id) => fetchLinkedTasks(apiClient, kind, id, signal)),
  );
  const seen = new Set<string>();
  const merged: TaskResource[] = [];
  for (const list of lists) {
    for (const task of list) {
      if (seen.has(task.id)) continue;
      seen.add(task.id);
      merged.push(task);
    }
  }
  return merged;
}

export function useLinkedTasksQuery(
  apiClient: OutpostApiClient | null,
  options: {
    readonly kind: TaskLinkKind;
    readonly targetId?: string | null;
    readonly targetIds?: readonly string[];
    readonly enabled?: boolean;
  },
): UseQueryResult<readonly TaskResource[], Error> {
  const uniqueTargetIds = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const rawList =
      options.targetIds && options.targetIds.length > 0
        ? options.targetIds
        : options.targetId
          ? [options.targetId]
          : [];
    for (const raw of rawList) {
      const trimmed = raw.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
    return out;
  }, [options.targetId, options.targetIds]);

  const isMulti = Boolean(options.targetIds && options.targetIds.length > 0);
  const multiKey = uniqueTargetIds.join(',');
  const queryKey = isMulti
    ? TASKS_QUERY_KEYS.linkedMulti(options.kind, multiKey)
    : TASKS_QUERY_KEYS.linked(options.kind, uniqueTargetIds[0] ?? '');

  return useQuery<readonly TaskResource[], Error>({
    queryKey,
    enabled: (options.enabled ?? true) && Boolean(apiClient) && uniqueTargetIds.length > 0,
    staleTime: 30_000,
    retry: false,
    queryFn: ({ signal }) => {
      if (!apiClient) {
        return [];
      }
      return isMulti
        ? fetchMultiLinkedTasks(apiClient, options.kind, uniqueTargetIds, signal)
        : fetchLinkedTasks(apiClient, options.kind, uniqueTargetIds[0] ?? '', signal);
    },
  });
}

export async function searchTasksOnline(
  apiClient: OutpostApiClient,
  options: {
    readonly q: string;
    readonly timezone: string;
    readonly limit?: number;
    readonly signal?: AbortSignal;
  },
): Promise<readonly TaskSearchHitResource[]> {
  const trimmed = options.q.trim();
  if (!trimmed) {
    return [];
  }
  const data = requireData(
    await apiClient.GET('/api/v1/tasks/search', {
      signal: options.signal,
      params: {
        query: {
          q: trimmed,
          timezone: options.timezone,
          limit: options.limit ?? 20,
        },
      },
    }),
  );
  return data.items ?? [];
}

export type AddToTaskLinkOutcome =
  | {
      readonly status: 'sent';
      readonly task: TaskResource;
      readonly alreadyPresent: boolean;
      readonly addedLink: TaskLinkInputPayload;
    }
  | {
      readonly status: 'queued';
      readonly task: TaskResource;
      readonly alreadyPresent: boolean;
      readonly addedLink: TaskLinkInputPayload;
      readonly record: PendingChangeRecord;
    }
  | {
      readonly status: 'error';
      readonly message: string;
    };

/**
 * Appends a cross-App link to an existing Task online (`PATCH /api/v1/tasks/{id}`)
 * or offline via `#1117`'s op-based `enqueueAddToTaskLink` so concurrent link edits
 * on another device are preserved across `412`.
 */
export async function executeAddToTaskLink(
  input: TaskMutationRuntimeDeps & {
    readonly task: Pick<TaskResource, 'id' | 'ref' | 'title' | 'etag' | 'links' | 'waiting_on'> &
      Partial<TaskResource>;
    readonly link: TaskLinkInputPayload;
    readonly linkTitle?: string;
    readonly waitingOnAdd?: TaskWaitingOnInputPayload;
    readonly timezone: string;
  },
): Promise<AddToTaskLinkOutcome> {
  const {
    apiClient,
    queueEngine,
    stagingStore,
    isOffline,
    task,
    link,
    linkTitle,
    waitingOnAdd,
    timezone,
    queryClient,
  } = input;

  const targetId = link.target_id.trim();
  if (!targetId) {
    return { status: 'error', message: 'Missing link target.' };
  }
  const normalizedLink: TaskLinkInputPayload = { kind: link.kind, target_id: targetId };

  const applyOptimisticLink = (baseTask: TaskResource): TaskResource => {
    const existingLinks = baseTask.links ?? [];
    const hasLink = existingLinks.some(
      (entry) => entry.kind === normalizedLink.kind && entry.target_id === normalizedLink.target_id,
    );
    const nextLinks: TaskLinkResource[] = hasLink
      ? [...existingLinks]
      : [
          ...existingLinks,
          {
            kind: normalizedLink.kind,
            target_id: normalizedLink.target_id,
            title: linkTitle?.trim() || normalizedLink.target_id,
            status: 'live',
          },
        ];
    const updated: TaskResource = { ...baseTask, links: nextLinks };
    patchTaskAcrossListCaches(queryClient, updated.id, () => updated);
    queryClient.setQueryData<readonly TaskResource[]>(
      TASKS_QUERY_KEYS.linked(normalizedLink.kind, normalizedLink.target_id),
      (prev) => {
        if (!prev) return [updated];
        if (prev.some((t) => t.id === updated.id)) {
          return prev.map((t) => (t.id === updated.id ? updated : t));
        }
        return [updated, ...prev];
      },
    );
    queryClient.setQueriesData<readonly TaskResource[]>(
      { queryKey: ['tasks', 'linked', normalizedLink.kind, 'multi'] },
      (prev) => {
        if (!prev) return prev;
        if (prev.some((t) => t.id === updated.id)) {
          return prev.map((t) => (t.id === updated.id ? updated : t));
        }
        return [updated, ...prev];
      },
    );
    return updated;
  };

  const enqueueOffline = async (): Promise<AddToTaskLinkOutcome> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const baseLinks = normalizeTaskLinkInputs(task.links ?? []);
    const alreadyPresent = baseLinks.some(
      (entry) => entry.kind === normalizedLink.kind && entry.target_id === normalizedLink.target_id,
    );
    const fullTask: TaskResource = {
      task_number: 0,
      column_id: '',
      description: '',
      priority: 'none',
      position: '0',
      has_recurrence: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      version: 1,
      ...task,
    };
    if (alreadyPresent) {
      return {
        status: 'sent',
        task: fullTask,
        alreadyPresent: true,
        addedLink: normalizedLink,
      };
    }
    const record = await enqueueAddToTaskLink(queueEngine, stagingStore, {
      ...(isLocalTaskId(task.id) ? { localTaskId: task.id } : { serverTaskId: task.id }),
      ifMatch: task.etag || null,
      link: normalizedLink,
      baseLinks,
      ...(waitingOnAdd ? { waitingOnAdd } : {}),
      timezone,
      displayLabel: `Link to ${task.ref}`,
    });
    const optimistic = applyOptimisticLink(fullTask);
    return {
      status: 'queued',
      task: optimistic,
      alreadyPresent: false,
      addedLink: normalizedLink,
      record,
    };
  };

  if (isOffline || isLocalTaskId(task.id)) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const fresh = await fetchTaskDetail(apiClient, { idOrRef: task.id, timezone });
    const { links: nextLinks, alreadyPresent } = appendTaskLink(fresh.links ?? [], normalizedLink);
    if (alreadyPresent) {
      return {
        status: 'sent',
        task: fresh,
        alreadyPresent: true,
        addedLink: normalizedLink,
      };
    }
    const updated = requireData(
      await apiClient.PATCH('/api/v1/tasks/{id}', {
        params: {
          path: { id: fresh.id },
          query: { timezone },
          header: fresh.etag ? { 'If-Match': fresh.etag } : undefined,
        },
        body: {
          links: nextLinks,
        },
      }),
    );
    const resolvedLink =
      (updated.links ?? []).find(
        (entry) => entry.kind === normalizedLink.kind && entry.target_id === normalizedLink.target_id,
      ) ?? normalizedLink;
    applyOptimisticLink(updated);
    invalidateTasksQueries(queryClient);
    return {
      status: 'sent',
      task: updated,
      alreadyPresent: false,
      addedLink: { kind: resolvedLink.kind, target_id: resolvedLink.target_id },
    };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not link to task.',
    };
  }
}

/**
 * Undoes an `"Add to a task…"` link both online and offline (via op-based `remove` list op).
 */
export async function executeUndoAddToTaskLink(
  input: TaskMutationRuntimeDeps & {
    readonly task: Pick<TaskResource, 'id' | 'ref' | 'etag' | 'links'>;
    readonly link: TaskLinkInputPayload;
    readonly timezone: string;
  },
): Promise<TaskMutationOutcome<TaskResource | void>> {
  const { apiClient, queueEngine, stagingStore, isOffline, task, link, timezone, queryClient } =
    input;
  const targetId = link.target_id.trim();
  if (!targetId) {
    return { status: 'error', message: 'Missing link target.' };
  }
  const normalizedLink: TaskLinkInputPayload = { kind: link.kind, target_id: targetId };

  const removeOptimisticLink = () => {
    patchTaskAcrossListCaches(queryClient, task.id, (prev) => ({
      ...prev,
      links: (prev.links ?? []).filter(
        (entry) =>
          !(entry.kind === normalizedLink.kind && entry.target_id === normalizedLink.target_id),
      ),
    }));
    queryClient.setQueryData<readonly TaskResource[]>(
      TASKS_QUERY_KEYS.linked(normalizedLink.kind, normalizedLink.target_id),
      (prev) => prev?.filter((item) => item.id !== task.id),
    );
    queryClient.setQueriesData<readonly TaskResource[]>(
      { queryKey: ['tasks', 'linked', normalizedLink.kind, 'multi'] },
      (prev) => prev?.filter((item) => item.id !== task.id),
    );
  };

  const enqueueOffline = async (): Promise<TaskMutationOutcome<void>> => {
    if (!queueEngine || !stagingStore) {
      return { status: 'error', message: 'Offline queue is unavailable.' };
    }
    const baseLinks = normalizeTaskLinkInputs(task.links ?? []);
    const record = await enqueueTaskListOps(queueEngine, stagingStore, {
      ...(isLocalTaskId(task.id) ? { localTaskId: task.id } : { serverTaskId: task.id }),
      ifMatch: task.etag || null,
      links: { remove: [normalizedLink] },
      baseLinks,
      timezone,
      displayLabel: `Remove link from ${task.ref}`,
    });
    removeOptimisticLink();
    return { status: 'queued', record, data: undefined };
  };

  if (isOffline || isLocalTaskId(task.id)) {
    return enqueueOffline();
  }
  if (!apiClient) {
    return { status: 'error', message: 'Not connected to Instance.' };
  }

  try {
    const latest = await fetchTaskDetail(apiClient, { idOrRef: task.id, timezone });
    const revertedLinks = removeTaskLink(latest.links ?? [], normalizedLink);
    const updated = requireData(
      await apiClient.PATCH('/api/v1/tasks/{id}', {
        params: {
          path: { id: latest.id },
          query: { timezone },
          header: latest.etag ? { 'If-Match': latest.etag } : undefined,
        },
        body: {
          links: revertedLinks,
        },
      }),
    );
    removeOptimisticLink();
    invalidateTasksQueries(queryClient);
    return { status: 'sent', data: updated };
  } catch (err) {
    if (isLikelyNetworkError(err) && queueEngine && stagingStore) {
      return enqueueOffline();
    }
    return {
      status: 'error',
      message: err instanceof Error ? err.message : 'Could not undo link.',
    };
  }
}
