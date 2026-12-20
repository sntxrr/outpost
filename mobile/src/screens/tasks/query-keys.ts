import { PREFERENCES_QUERY_KEY } from '../../calendar-primitives/calendars';
import type { TaskLinkKind } from '../../queue';

/**
 * TanStack Query keys rooted under `['tasks', ...]` so `mobile/src/sync/invalidation.ts`
 * (`case 'tasks': return [['tasks'], ['tags']]`) refreshes automatically via
 * delta sync (`/api/v1/sync/changes`) and foreground SSE (`item.changed`).
 *
 * Kept free of React Native / Expo imports so queue/navigation/cross-app helpers
 * and Node integration tests can share one canonical key factory.
 */
export const TASKS_QUERY_KEYS = {
  root: ['tasks'] as const,
  stagesRoot: ['tasks', 'stages'] as const,
  stages: (timezone: string) => ['tasks', 'stages', timezone] as const,
  counts: (timezone: string) => ['tasks', 'counts', timezone] as const,
  tags: ['tasks', 'tags'] as const,
  listRoot: ['tasks', 'list'] as const,
  listView: (view: 'all' | 'today' | 'upcoming') => ['tasks', 'list', view] as const,
  list: (
    view: 'all' | 'today' | 'upcoming',
    timezone: string,
    tags: readonly string[] = [],
  ) => ['tasks', 'list', view, timezone, ...tags] as const,
  pagedRoot: (view: 'archive' | 'trash') => ['tasks', 'paged', view] as const,
  paged: (view: 'archive' | 'trash', timezone: string, limit: number) =>
    ['tasks', 'paged', view, timezone, limit] as const,
  detailRoot: ['tasks', 'detail'] as const,
  detail: (idOrRef: string) => ['tasks', 'detail', idOrRef] as const,
  linkedRoot: ['tasks', 'linked'] as const,
  linked: (kind: TaskLinkKind, targetId: string) =>
    ['tasks', 'linked', kind, targetId] as const,
  linkedMultiRoot: (kind: TaskLinkKind) =>
    ['tasks', 'linked', kind, 'multi'] as const,
  linkedMulti: (kind: TaskLinkKind, targetIdsKey: string) =>
    ['tasks', 'linked', kind, 'multi', targetIdsKey] as const,
  search: (query: string, timezone: string) =>
    ['tasks', 'search', query, timezone] as const,
  recentOpened: ['tasks', 'recent-opened'] as const,
  quickAddContacts: ['tasks', 'quick-add-contacts'] as const,
  notesSuggestions: ['notes', 'autocomplete-suggestions'] as const,
  preferences: PREFERENCES_QUERY_KEY,
} as const;
