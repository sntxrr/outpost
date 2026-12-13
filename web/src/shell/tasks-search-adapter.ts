import { SquareCheckBig } from 'lucide-react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components, operations } from '../api/schema';
import { formatClockTime, formatShortDate } from '../lib/date-time';
import { validateTasksSearch, type TasksSearch, type TasksView } from '../tasks/search-params';
import type { PillarSearchAdapter } from './search-adapter';
import { hasBarePositiveIntegerToken } from './search-operators';

export type TaskSearchHit = components['schemas']['TaskSearchHit'];
type TasksSearchQuery = NonNullable<operations['searchTasks']['parameters']['query']>;
type WorkspaceSearchQuery = NonNullable<operations['searchWorkspace']['parameters']['query']>;

export type TasksSearchView = TasksView;
export type TasksSearchParams = TasksSearch;

export function validateTasksSearchParams(search: Record<string, unknown>): TasksSearchParams {
  return validateTasksSearch(search);
}

export async function searchTasksScopedRequest(
  query: TasksSearchQuery,
  signal: AbortSignal,
): Promise<{ items?: TaskSearchHit[] | null }> {
  return requireData(await apiClient.GET('/api/v1/tasks/search', { params: { query }, signal }));
}

export async function searchTasksUnscopedRequest(
  query: WorkspaceSearchQuery,
  signal: AbortSignal,
): Promise<{ items?: TaskSearchHit[] | null }> {
  const data = requireData(await apiClient.GET('/api/v1/search', { params: { query }, signal }));
  return { items: data.tasks };
}

function formatTaskDueLabel(dueDate: string | undefined, dueTime: string | undefined): string | undefined {
  if (!dueDate) return undefined;
  const dateLabel = formatShortDate(dueDate) || dueDate;
  const timeLabel = dueTime ? (formatClockTime(dueTime) || dueTime) : '';
  return timeLabel ? `Due ${dateLabel} ${timeLabel}` : `Due ${dateLabel}`;
}

export interface TasksSearchAdapterDeps {
  searchScoped?: typeof searchTasksScopedRequest;
  searchUnscoped?: typeof searchTasksUnscopedRequest;
}

export function createTasksSearchAdapter(
  deps: TasksSearchAdapterDeps = {},
): PillarSearchAdapter<TaskSearchHit, TasksSearchParams> {
  const searchScopedFn = deps.searchScoped ?? searchTasksScopedRequest;
  const searchUnscopedFn = deps.searchUnscoped ?? searchTasksUnscopedRequest;

  return {
    pillar: 'tasks',
    label: 'Tasks',
    supportsFullResults: false,
    isEnabled: () => true,
    validateSearch: validateTasksSearchParams,
    extractQuery: () => '',
    isResultsOpen: () => false,
    buildResultsNavigation: ({ rawQuery, replace }) => ({
      inputValue: rawQuery,
      expectedUrlQuery: '',
      keepPhoneOpen: Boolean(rawQuery.trim()),
      navigation: {
        to: '/tasks',
        search: {},
        replace,
        resetScroll: false,
      },
    }),
    buildClearNavigation: () => ({
      to: '/tasks',
      search: (previous) => validateTasksSearchParams(previous),
      replace: true,
      resetScroll: false,
    }),
    search: ({ query, limit, timezone, scoped }, signal) => {
      if (!scoped && hasBarePositiveIntegerToken(query)) {
        return searchUnscopedFn({ q: query, limit, timezone }, signal);
      }
      return searchScopedFn({ q: query, limit, timezone }, signal);
    },
    formatError: () => 'Could not search Tasks.',
    mapHits: (hits, { navigate }) => hits.map((hit) => {
      const parentSummary = hit.parent_ref || hit.parent_title
        ? `Subtask of ${[hit.parent_ref, hit.parent_title].filter(Boolean).join(' ')}`
        : undefined;
      const locationLabel = hit.deleted_at
        ? 'Trash'
        : hit.archived_at
          ? 'Archive'
          : hit.column_name;
      const dueLabel = formatTaskDueLabel(hit.due_date, hit.due_time);
      const path = [hit.ref, parentSummary, locationLabel, dueLabel].filter(Boolean).join(' · ');
      const targetRef = hit.parent_ref || hit.ref;
      const targetSearch: TasksSearchParams = hit.deleted_at
        ? { view: 'trash' }
        : hit.archived_at
          ? { view: 'archive' }
          : {};
      return {
        id: 'task-' + hit.id,
        label: hit.title,
        kind: 'result',
        pillar: 'tasks',
        icon: SquareCheckBig,
        path,
        highlight: hit.title_highlight.text ? hit.title_highlight : undefined,
        snippet: hit.excerpt,
        pinned: Boolean(hit.pinned),
        tags: hit.tags && hit.tags.length > 0 ? hit.tags : undefined,
        run: () => navigate({
          to: '/tasks/$taskRef',
          params: { taskRef: targetRef },
          search: targetSearch,
        }),
      };
    }),
  };
}

export const tasksSearchAdapter = createTasksSearchAdapter();
