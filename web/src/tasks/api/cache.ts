import type { QueryClient } from '@tanstack/react-query';
import type { TasksView } from '../search-params';
import type { TaskFollow, TaskFollowInput, TaskLinkKind } from './types';

// All query keys share the 'tasks' root so SSE item.changed (pillar: "tasks")
// automatically invalidates Columns, Boards, Lists, and Rail counts.
export const taskColumnsKey = (userID: string, timezone: string) =>
  ['tasks', userID, 'columns', timezone] as const;

export const taskTagsKey = (userID: string) => ['tasks', userID, 'tags'] as const;

export const taskListKey = (
  userID: string,
  view: TasksView,
  timezone: string,
  tags?: readonly string[],
) =>
  tags && tags.length > 0
    ? (['tasks', userID, 'list', view, timezone, [...tags].sort().join(',')] as const)
    : (['tasks', userID, 'list', view, timezone] as const);

export const taskPagedListKey = (
  userID: string,
  view: 'archive' | 'trash',
  timezone: string,
  limit: number,
) => ['tasks', userID, 'paged', view, timezone, limit] as const;

export const taskDetailKey = (userID: string, idOrRef: string) =>
  ['tasks', userID, 'detail', idOrRef] as const;

export const taskRemindersKey = (userID: string, timezone: string) =>
  ['tasks', userID, 'reminders', timezone] as const;

export const taskEventDeletedNoticesKey = (userID: string, timezone: string) =>
  ['task-event-deleted-notices', userID, timezone] as const;

export const taskLinkedKey = (userID: string, kind: TaskLinkKind, targetID: string) =>
  ['tasks', userID, 'linked', kind, targetID] as const;

export interface InvalidateTaskSurfacesOptions {
  tags?: boolean;
  eventDeletedNotices?: boolean;
  followKind?: TaskFollow['kind'] | TaskFollowInput['kind'];
}

export function invalidateTaskSurfaces(
  queryClient: QueryClient,
  userID: string,
  opts: InvalidateTaskSurfacesOptions = {},
): void {
  void queryClient.invalidateQueries({ queryKey: ['tasks', userID] });
  if (opts.tags) {
    void queryClient.invalidateQueries({ queryKey: ['tags', userID] });
  }
  if (opts.eventDeletedNotices) {
    void queryClient.invalidateQueries({ queryKey: ['task-event-deleted-notices', userID] });
  }
  if (opts.followKind === 'event') {
    void queryClient.invalidateQueries({ queryKey: ['calendar', userID] });
  } else if (opts.followKind === 'birthday') {
    void queryClient.invalidateQueries({ queryKey: ['contacts', userID, 'card'] });
  }
}

export function hasFlaggedEventDeletedNotices(queryClient: QueryClient, userID: string): boolean {
  return queryClient
    .getQueryCache()
    .findAll({ queryKey: ['task-event-deleted-notices', userID], type: 'active' })
    .some(({ state }) =>
      Array.isArray(state.data)
      && state.data.some(
        (item) =>
          item !== null
          && typeof item === 'object'
          && (item as { follow_event_deleted?: unknown }).follow_event_deleted === true,
      ),
    );
}

export function idempotencyKey(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
