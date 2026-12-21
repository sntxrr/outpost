import {
  queryOptions,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { apiClient } from '../../api/client';
import { requireData } from '../../api/result';
import type { TimeFormat, WeekStart } from '../../calendar/dates';
import { useDateTimePreferences } from '../../lib/date-time';
import type { TasksView } from '../search-params';
import {
  invalidateTaskSurfaces,
  taskDetailKey,
  taskListKey,
  taskPagedListKey,
  taskTagsKey,
} from './cache';
import { msUntilNextMidnight, todayDateString, useTasksTimezone } from './counts';
import type {
  Task,
  TaskReminderItem,
  TaskSearchResults,
  TasksPageResult,
} from './types';

export function useTasksCalendarPrefs(userID: string): {
  timezone: string;
  weekStart: WeekStart;
  timeFormat: TimeFormat;
} {
  const { timezone, weekStart, timeFormat } = useDateTimePreferences(userID);
  return { timezone, weekStart, timeFormat };
}

/**
 * Returns today's YYYY-MM-DD date in timeZone and schedules a local-midnight
 * rollover timer so Today, Upcoming, and Board refresh cleanly across midnight.
 */
export function useLocalToday(userID: string, timeZone: string): string {
  const queryClient = useQueryClient();
  const [today, setToday] = useState(() => todayDateString(timeZone));

  useEffect(() => {
    setToday(todayDateString(timeZone));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      timer = setTimeout(() => {
        setToday(todayDateString(timeZone));
        invalidateTaskSurfaces(queryClient, userID);
        schedule();
      }, msUntilNextMidnight(timeZone));
    };
    schedule();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [queryClient, timeZone, userID]);

  return today;
}

export async function fetchActiveTasks(timezone?: string, signal?: AbortSignal): Promise<Task[]> {
  const items: Task[] = [];
  let after: string | undefined;
  do {
    const page = requireData(
      await apiClient.GET('/api/v1/tasks', {
        signal,
        params: {
          query: {
            limit: 200,
            ...(timezone ? { timezone } : {}),
            ...(after ? { after } : {}),
          },
        },
      }),
    );
    items.push(...(page.items ?? []));
    after = page.has_more && page.next_cursor ? page.next_cursor : undefined;
  } while (after);
  return items;
}

export async function fetchTaskReminders(params: {
  from: string;
  through: string;
  timezone?: string;
  signal?: AbortSignal;
}): Promise<TaskReminderItem[]> {
  const items: TaskReminderItem[] = [];
  let after: string | undefined;
  do {
    const page = requireData(
      await apiClient.GET('/api/v1/tasks/reminders', {
        signal: params.signal,
        params: {
          query: {
            from: params.from,
            through: params.through,
            ...(params.timezone ? { timezone: params.timezone } : {}),
            ...(after ? { after } : {}),
          },
        },
      }),
    );
    items.push(...(page.items ?? []));
    after = page.has_more && page.next_cursor ? page.next_cursor : undefined;
  } while (after);
  return items;
}

export function taskTagsQuery(userID: string) {
  return queryOptions({
    queryKey: taskTagsKey(userID),
    queryFn: async ({ signal }) => {
      const data = requireData(await apiClient.GET('/api/v1/tasks/tags', { signal }));
      return data.items ?? [];
    },
  });
}

export function useTaskTags(userID: string, options?: { enabled?: boolean }) {
  return useQuery({
    ...taskTagsQuery(userID),
    enabled: options?.enabled ?? true,
  });
}

export function taskListQuery(
  userID: string,
  view: TasksView,
  timezone: string,
  tags?: readonly string[],
) {
  const apiView = view === 'list' ? 'board' : view;
  const tagFilter = tags && tags.length > 0 ? [...tags] : undefined;
  return queryOptions({
    queryKey: taskListKey(userID, view, timezone, tagFilter),
    queryFn: async ({ signal }) => {
      const items: Task[] = [];
      let after: string | undefined;
      for (;;) {
        const page = requireData(
          await apiClient.GET('/api/v1/tasks', {
            signal,
            params: {
              query: {
                view: apiView,
                timezone,
                limit: 200,
                ...(tagFilter ? { tag: tagFilter } : {}),
                ...(after ? { after } : {}),
              },
            },
          }),
        );
        items.push(...(page.items ?? []));
        if (!page.has_more || !page.next_cursor) break;
        after = page.next_cursor;
      }
      return items;
    },
  });
}

export function taskDetailQuery(userID: string, idOrRef: string, timezone?: string) {
  return queryOptions({
    queryKey: taskDetailKey(userID, idOrRef),
    queryFn: async ({ signal }): Promise<Task> =>
      requireData(
        await apiClient.GET('/api/v1/tasks/{id}', {
          signal,
          params: {
            path: { id: idOrRef },
            ...(timezone ? { query: { timezone } } : {}),
          },
        }),
      ),
  });
}

export async function getTaskRequest(idOrRef: string, timezone?: string): Promise<Task> {
  return requireData(
    await apiClient.GET('/api/v1/tasks/{id}', {
      params: {
        path: { id: idOrRef },
        ...(timezone ? { query: { timezone } } : {}),
      },
    }),
  );
}

export function useTask(userID: string, idOrRef: string | null | undefined) {
  const timezone = useTasksTimezone(userID);
  return useQuery({
    ...taskDetailQuery(userID, idOrRef ?? '', timezone),
    enabled: Boolean(idOrRef),
  });
}

export function useTasksList(
  userID: string,
  view: TasksView,
  options?: { enabled?: boolean; tags?: readonly string[]; keepPreviousDataSameView?: boolean },
) {
  const timezone = useTasksTimezone(userID);
  return useQuery({
    ...taskListQuery(userID, view, timezone, options?.tags),
    enabled: options?.enabled ?? true,
    placeholderData: options?.keepPreviousDataSameView
      ? (prev, prevQuery) => (prevQuery?.queryKey[3] === view ? prev : undefined)
      : undefined,
  });
}

export function usePagedTasksList(
  userID: string,
  view: 'archive' | 'trash',
  options?: { enabled?: boolean; limit?: number },
) {
  const timezone = useTasksTimezone(userID);
  const limit = options?.limit ?? 50;
  return useInfiniteQuery<
    TasksPageResult,
    Error,
    InfiniteData<TasksPageResult>,
    readonly unknown[],
    string | undefined
  >({
    queryKey: taskPagedListKey(userID, view, timezone, limit),
    enabled: options?.enabled ?? true,
    initialPageParam: undefined,
    getNextPageParam: (page) => (page.has_more && page.next_cursor ? page.next_cursor : undefined),
    queryFn: async ({ pageParam, signal }) =>
      requireData(
        await apiClient.GET('/api/v1/tasks', {
          signal,
          params: {
            query: {
              view,
              timezone,
              limit,
              ...(pageParam ? { after: pageParam } : {}),
            },
          },
        }),
      ),
  });
}

export async function searchTasksRequest(
  params: {
    q: string;
    timezone?: string;
    limit?: number;
    cursor?: string;
  },
  signal?: AbortSignal,
): Promise<TaskSearchResults> {
  const trimmed = params.q.trim();
  if (!trimmed) {
    return { items: [], has_more: false, next_cursor: null, total_count: 0 };
  }
  return requireData(
    await apiClient.GET('/api/v1/tasks/search', {
      signal,
      params: {
        query: {
          q: trimmed,
          ...(params.timezone ? { timezone: params.timezone } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.cursor ? { cursor: params.cursor } : {}),
        },
      },
    }),
  );
}
