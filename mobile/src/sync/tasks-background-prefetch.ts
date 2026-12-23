import type { OutpostApiClient } from '@outpost/api-client';
import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';

import { getDeviceTimeZone, resolveTimeZone } from '../calendar-primitives';
import {
  DEFAULT_PAGED_TASKS_LIMIT,
  TASKS_QUERY_KEYS,
  fetchPagedTasksPage,
  fetchTaskCounts,
  fetchTaskStages,
  fetchTaskTags,
  fetchTasksForView,
  readCachedArchivedTasksPage1FromDb,
  readCachedTaskStagesFromDb,
  readCachedTasksForViewFromDb,
  writeCachedArchivedTasksPage1ToDb,
  writeCachedTaskStagesToDb,
  writeCachedTasksForViewToDb,
  type TasksStageMetaMap,
} from '../screens/tasks/tasks-queries';
import type { TaskColumnResource, TasksPageResource } from '../screens/tasks/types';
import {
  createDiskFullGuard,
  isDiskFullError,
  type DiskFullGuard,
} from '../storage/bulk-cache';
import type { CacheStore } from '../storage/cache-db';
import type { SyncChangeItem } from './types';

const ME_PREFERENCES_QUERY_KEY = ['me', 'preferences'] as const;

export type TasksPrefetchBudget = 'short' | 'full';

export function resolveTasksPrefetchTimezone(
  queryClient: QueryClient | undefined,
  explicitTimezone?: string | null,
): string {
  if (explicitTimezone && explicitTimezone.trim()) {
    return resolveTimeZone(explicitTimezone);
  }
  const prefs = queryClient?.getQueryData<{ readonly calendar_timezone?: string | null }>(
    ME_PREFERENCES_QUERY_KEY,
  );
  return resolveTimeZone(prefs?.calendar_timezone ?? getDeviceTimeZone());
}

export interface RunTasksBackgroundPrefetchOptions {
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  readonly queryClient?: QueryClient;
  readonly timezone?: string | null;
  readonly budget?: TasksPrefetchBudget;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
}

export interface TasksBackgroundPrefetchResult {
  readonly timezone: string;
  readonly stagesCount: number;
  readonly todayCount: number;
  readonly upcomingCount: number;
  readonly allCount: number;
  readonly archiveCount: number;
  readonly stoppedOnDiskFull: boolean;
  readonly failedSteps: readonly string[];
}

/**
 * Prefetches `Stage`s, counts, tags, Today (`view=today`), Upcoming (`view=upcoming`),
 * All Tasks (`view=board`), and recently completed archived Tasks (`view=archive` page 1)
 * into `cache.db` (`cache_values` + FTS5) and `QueryClient`, even when the Tasks tab
 * has never been visited (#1326). Stops cleanly on disk-full errors.
 */
export async function runTasksBackgroundPrefetch(
  options: RunTasksBackgroundPrefetchOptions,
): Promise<TasksBackgroundPrefetchResult> {
  const { apiClient, cacheStore, queryClient, signal, onPersistQueryKey } = options;
  const diskFullGuard = options.diskFullGuard ?? createDiskFullGuard();
  const timezone = resolveTasksPrefetchTimezone(queryClient, options.timezone);

  const failedSteps: string[] = [];
  let stagesCount = 0;
  let todayCount = 0;
  let upcomingCount = 0;
  let allCount = 0;
  let archiveCount = 0;

  const makeResult = (stoppedOnDiskFull: boolean): TasksBackgroundPrefetchResult => ({
    timezone,
    stagesCount,
    todayCount,
    upcomingCount,
    allCount,
    archiveCount,
    stoppedOnDiskFull,
    failedSteps,
  });

  if (signal?.aborted || diskFullGuard.isDiskFull()) {
    return makeResult(diskFullGuard.isDiskFull());
  }

  const persistIfRequested = async (queryKey: QueryKey): Promise<boolean> => {
    if (!onPersistQueryKey || !queryClient || signal?.aborted) {
      return true;
    }
    const res = await diskFullGuard.run(() => onPersistQueryKey(queryKey));
    return res.ok;
  };

  // 1. Stages (`GET /api/v1/tasks/columns`)
  const stageMetaMap = new Map<string, { readonly name: string; readonly role?: string | null }>();
  let stages: readonly TaskColumnResource[] = [];
  try {
    stages = await fetchTaskStages(apiClient, {
      timezone,
      signal,
      cacheStore,
      diskFullGuard,
    });
    if (diskFullGuard.isDiskFull()) {
      return makeResult(true);
    }
    stagesCount = stages.length;
    for (const stage of stages) {
      stageMetaMap.set(stage.id, { name: stage.name, role: stage.role });
    }
    if (queryClient && !signal?.aborted) {
      const stagesKey = TASKS_QUERY_KEYS.stages(timezone);
      queryClient.setQueryData(stagesKey, stages);
      if (!(await persistIfRequested(stagesKey))) {
        return makeResult(true);
      }
    }
  } catch (error) {
    if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
      return makeResult(true);
    }
    if (!signal?.aborted) {
      failedSteps.push('stages');
    }
  }

  const stageMetaById: TasksStageMetaMap = stageMetaMap;

  // 2. Counts & Tags (best-effort metadata alongside Stages)
  if (!signal?.aborted && !diskFullGuard.isDiskFull()) {
    try {
      const counts = await fetchTaskCounts(apiClient, {
        timezone,
        signal,
        cacheStore,
        diskFullGuard,
      });
      if (diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (queryClient && !signal?.aborted) {
        const countsKey = TASKS_QUERY_KEYS.counts(timezone);
        queryClient.setQueryData(countsKey, counts);
        if (!(await persistIfRequested(countsKey))) {
          return makeResult(true);
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      // Best-effort counts metadata; core task lists still proceed.
    }
  }

  if (!signal?.aborted && !diskFullGuard.isDiskFull()) {
    try {
      const tags = await fetchTaskTags(apiClient, { signal, cacheStore, diskFullGuard });
      if (diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (queryClient && !signal?.aborted) {
        queryClient.setQueryData(TASKS_QUERY_KEYS.tags, tags);
        if (!(await persistIfRequested(TASKS_QUERY_KEYS.tags))) {
          return makeResult(true);
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      // Best-effort tags metadata.
    }
  }

  // 3. Today, Upcoming, and All Tasks (`view=board`)
  const views = ['today', 'upcoming', 'all'] as const;
  for (const view of views) {
    if (signal?.aborted || diskFullGuard.isDiskFull()) {
      break;
    }
    try {
      const items = await fetchTasksForView(apiClient, {
        view,
        timezone,
        signal,
        cacheStore,
        stageMetaById,
        diskFullGuard,
      });
      if (diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (view === 'today') {
        todayCount = items.length;
      } else if (view === 'upcoming') {
        upcomingCount = items.length;
      } else {
        allCount = items.length;
      }
      if (queryClient && !signal?.aborted) {
        const listKey = TASKS_QUERY_KEYS.list(view, timezone);
        queryClient.setQueryData(listKey, items);
        if (!(await persistIfRequested(listKey))) {
          return makeResult(true);
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (!signal?.aborted) {
        failedSteps.push(`view:${view}`);
      }
    }
  }

  // 4. Recently completed archived Tasks (`view=archive`, page 1 only)
  if (!signal?.aborted && !diskFullGuard.isDiskFull()) {
    try {
      const page1 = await fetchPagedTasksPage(apiClient, {
        view: 'archive',
        timezone,
        limit: DEFAULT_PAGED_TASKS_LIMIT,
        signal,
        cacheStore,
        stageMetaById,
        diskFullGuard,
      });
      if (diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      archiveCount = (page1.items ?? []).length;
      if (queryClient && !signal?.aborted) {
        const archiveKey = TASKS_QUERY_KEYS.paged('archive', timezone, DEFAULT_PAGED_TASKS_LIMIT);
        queryClient.setQueryData<InfiniteData<TasksPageResource, string | undefined>>(archiveKey, {
          pages: [page1],
          pageParams: [undefined],
        });
        if (!(await persistIfRequested(archiveKey))) {
          return makeResult(true);
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      if (!signal?.aborted) {
        failedSteps.push('view:archive');
      }
    }
  }

  return makeResult(diskFullGuard.isDiskFull());
}

/**
 * Reconciles `tasks` delete tombstones from `/api/v1/sync/changes` or SSE
 * `item.changed` against cached Tasks view lists, archive page 1, and Stages
 * in `cache_values`. Stops cleanly on disk-full errors without throwing.
 */
export async function reconcileTasksCacheForSyncChanges(
  cacheStore: CacheStore,
  changes: readonly SyncChangeItem[],
): Promise<void> {
  if (typeof cacheStore.getValue !== 'function' || typeof cacheStore.setValue !== 'function') {
    return;
  }
  const deletedTaskIds = new Set<string>();
  const deletedStageIds = new Set<string>();

  for (const change of changes) {
    if (change.pillar.trim().toLowerCase() !== 'tasks') {
      continue;
    }
    if (change.op.trim().toLowerCase() !== 'delete') {
      continue;
    }
    const id = change.resource_id.trim();
    if (!id) {
      continue;
    }
    const resourceType = change.resource_type.trim().toLowerCase();
    if (resourceType === 'task') {
      deletedTaskIds.add(id);
    } else if (
      resourceType === 'task_column' ||
      resourceType === 'column' ||
      resourceType === 'stage'
    ) {
      deletedStageIds.add(id);
    }
  }

  if (deletedTaskIds.size > 0) {
    const pruneDeletedTasks = <T extends { readonly id: string; readonly subtasks?: readonly T[] | null }>(
      list: readonly T[],
    ): { readonly next: T[]; readonly changed: boolean } => {
      let changed = false;
      const next: T[] = [];
      for (const task of list) {
        if (deletedTaskIds.has(task.id)) {
          changed = true;
          continue;
        }
        if (Array.isArray(task.subtasks) && task.subtasks.length > 0) {
          const subRes = pruneDeletedTasks(task.subtasks);
          if (subRes.changed) {
            changed = true;
            next.push({ ...task, subtasks: subRes.next });
            continue;
          }
        }
        next.push(task);
      }
      return { next, changed };
    };

    for (const view of ['all', 'today', 'upcoming'] as const) {
      const existing = await readCachedTasksForViewFromDb(cacheStore, view).catch(() => []);
      const pruned = pruneDeletedTasks(existing);
      if (pruned.changed) {
        await writeCachedTasksForViewToDb(cacheStore, view, '', pruned.next).catch(() => undefined);
      }
    }
    const archived = await readCachedArchivedTasksPage1FromDb(cacheStore).catch(() => null);
    const archivedItems = archived?.items ?? [];
    if (archived && archivedItems.length > 0) {
      const pruned = pruneDeletedTasks(archivedItems);
      if (pruned.changed) {
        await writeCachedArchivedTasksPage1ToDb(cacheStore, '', {
          ...archived,
          items: pruned.next,
        }).catch(() => undefined);
      }
    }
  }

  if (deletedStageIds.size > 0) {
    const existingStages = await readCachedTaskStagesFromDb(cacheStore).catch(() => []);
    const filteredStages = existingStages.filter((stage) => !deletedStageIds.has(stage.id));
    if (filteredStages.length !== existingStages.length) {
      await writeCachedTaskStagesToDb(cacheStore, '', filteredStages).catch(() => undefined);
    }
  }
}
