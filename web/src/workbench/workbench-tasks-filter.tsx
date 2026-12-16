/*
 * Workbench Tasks filter state, account-synced preference persistence
 * (`PATCH /api/v1/me/preferences` with `If-Match` and stale-ETag recovery),
 * grouping helpers, and the filter icon popover UI.
 */
import {
  useMutation,
  useQuery,
  useQueryClient,
  type MutationOptions,
  type QueryClient,
} from '@tanstack/react-query';
import { SlidersHorizontal } from 'lucide-react';
import {
  useCallback,
  useMemo,
  useSyncExternalStore,
} from 'react';
import { caseFold } from 'unicode-case-folding';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { Popover } from '../components/ui/popover';
import { showToast } from '../components/ui/toast';
import { effectiveShowDate, isTaskEffectivelyDone } from '../tasks/api/format';
import type { Task, TaskColumn, TaskTagCount } from '../tasks/api/types';

export type Preferences = components['schemas']['Preferences'];
export type WorkbenchTaskScope = Preferences['workbench_task_scope'];

export const MAX_WORKBENCH_TASK_TAGS = 20;

export interface WorkbenchTaskFilterState {
  scope: WorkbenchTaskScope;
  columns: string[];
  tags: string[];
}

export interface WorkbenchTaskFilterPatch {
  workbench_task_scope?: WorkbenchTaskScope;
  workbench_task_columns?: string[];
  workbench_task_tags?: string[];
}

export interface WorkbenchColumnGroup {
  column: TaskColumn;
  slug: string;
  tasks: Task[];
}

export interface WorkbenchTodayGroups {
  overdue: Task[];
  dueToday: Task[];
}

export interface WorkbenchUpcomingGroup {
  date: string;
  tasks: Task[];
}

export type WorkbenchFilterPreferenceResult = {
  response: Response;
  data?: Preferences;
  error?: unknown;
};

export interface WorkbenchFilterMutationDeps {
  patchPreferences?: (input: {
    ifMatch?: string;
    body: WorkbenchTaskFilterPatch;
  }) => Promise<WorkbenchFilterPreferenceResult>;
  getPreferences?: () => Promise<WorkbenchFilterPreferenceResult>;
  onError?: (message: string) => void;
}

export interface WorkbenchFilterQueueSnapshot {
  readonly pending: Readonly<WorkbenchTaskFilterPatch>;
  readonly version: number;
}

interface UserWorkbenchFilterQueue {
  unsaved: WorkbenchTaskFilterPatch;
  version: number;
  lastConfirmed: Preferences | undefined;
  snapshot: WorkbenchFilterQueueSnapshot;
  listeners: Set<() => void>;
}

const CONFLICT_MESSAGE = 'Task filters changed in another session. Try again.';
const EMPTY_SNAPSHOT: WorkbenchFilterQueueSnapshot = Object.freeze({
  pending: Object.freeze({}),
  version: 0,
});

class WorkbenchFilterConflictError extends Error {
  constructor() {
    super(CONFLICT_MESSAGE);
    this.name = 'WorkbenchFilterConflictError';
  }
}

const queues = new Map<string, UserWorkbenchFilterQueue>();

export function workbenchFilterMutationKey(userID: string) {
  return ['settings', 'workbench-task-filters', userID] as const;
}

export function workbenchFilterMutationScope(userID: string) {
  return { id: workbenchFilterMutationKey(userID).join(':') };
}

export function columnSlug(column: Pick<TaskColumn, 'id' | 'name' | 'role'>): string {
  if (column.role) return column.role;
  const normalized = column.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return normalized || column.id;
}

/** Active non-Done Columns in display order (Inbox, To Do, In Progress, custom). */
export function activeTaskColumns(columns: readonly TaskColumn[]): TaskColumn[] {
  return columns.filter((col) => col.role !== 'done');
}

/**
 * Resolves the effective active Column IDs for Columns scope.
 * An empty stored list (or a stored list containing no remaining active Columns)
 * defaults to all active non-Done Columns.
 */
export function resolveSelectedColumnIDs(
  storedColumnIDs: readonly string[],
  activeColumns: readonly TaskColumn[],
): string[] {
  if (activeColumns.length === 0) return [];
  if (storedColumnIDs.length === 0) {
    return activeColumns.map((col) => col.id);
  }
  const storedSet = new Set(storedColumnIDs);
  const matching = activeColumns.filter((col) => storedSet.has(col.id)).map((col) => col.id);
  return matching.length > 0 ? matching : activeColumns.map((col) => col.id);
}

/**
 * Toggles one active Column in the multi-select Column filter.
 * - Prevents unchecking the last remaining active Column (returns `null`).
 * - Normalizes selecting every active Column back to `[]` (default "all").
 */
export function toggleColumnFilter(
  storedColumnIDs: readonly string[],
  columnID: string,
  activeColumns: readonly TaskColumn[],
): string[] | null {
  if (!activeColumns.some((col) => col.id === columnID)) return null;
  const current = resolveSelectedColumnIDs(storedColumnIDs, activeColumns);
  const currentSet = new Set(current);
  if (currentSet.has(columnID)) {
    if (current.length <= 1) return null;
    return current.filter((id) => id !== columnID);
  }
  currentSet.add(columnID);
  const next = activeColumns.filter((col) => currentSet.has(col.id)).map((col) => col.id);
  return next.length === activeColumns.length ? [] : next;
}

export function normalizeFilterTag(raw: string): string {
  const stripped = raw.trim().replace(/^#+/, '');
  return stripped ? caseFold(stripped).normalize('NFC') : '';
}

/**
 * Toggles a `#tag` in the multi-select OR tag filter (max 20 tags).
 * Returns `null` if the tag is empty or adding it would exceed `maxTags`.
 */
export function toggleTagFilter(
  storedTags: readonly string[],
  tagPath: string,
  maxTags = MAX_WORKBENCH_TASK_TAGS,
): string[] | null {
  const normalized = normalizeFilterTag(tagPath);
  if (!normalized) return null;
  const existing = storedTags.map(normalizeFilterTag).filter(Boolean);
  if (existing.includes(normalized)) {
    return existing.filter((tag) => tag !== normalized);
  }
  if (existing.length >= maxTags) return null;
  return [...existing, normalized];
}

export function hasActiveWorkbenchTaskFilter(
  state: WorkbenchTaskFilterState,
  activeColumns: readonly TaskColumn[],
): boolean {
  if (state.scope !== 'columns') return true;
  if (state.tags.length > 0) return true;
  if (activeColumns.length > 0 && state.columns.length > 0) {
    const resolved = resolveSelectedColumnIDs(state.columns, activeColumns);
    if (resolved.length < activeColumns.length) return true;
  }
  return false;
}

export function buildWorkbenchColumnGroups(
  tasks: readonly Task[],
  selectedColumns: readonly TaskColumn[],
): WorkbenchColumnGroup[] {
  const byCol = new Map<string, Task[]>();
  for (const col of selectedColumns) {
    byCol.set(col.id, []);
  }
  for (const task of tasks) {
    if (task.parent_id || task.deleted_at || task.archived_at) continue;
    byCol.get(task.column_id)?.push(task);
  }
  return selectedColumns.map((column) => ({
    column,
    slug: columnSlug(column),
    tasks: byCol.get(column.id) ?? [],
  }));
}

export function buildWorkbenchTodayGroups(
  tasks: readonly Task[],
  today: string,
): WorkbenchTodayGroups {
  const overdue: Task[] = [];
  const dueToday: Task[] = [];
  for (const task of tasks) {
    if (!isTaskEffectivelyDone(task, today) && task.due_date && task.due_date < today) {
      overdue.push(task);
    } else if (isTaskEffectivelyDone(task, today) || task.due_date === today) {
      dueToday.push(task);
    }
  }
  return { overdue, dueToday };
}

export function buildWorkbenchUpcomingGroups(
  tasks: readonly Task[],
): WorkbenchUpcomingGroup[] {
  const map = new Map<string, Task[]>();
  for (const task of tasks) {
    const showDate = effectiveShowDate(task);
    if (!showDate) continue;
    const bucket = map.get(showDate);
    if (bucket) {
      bucket.push(task);
    } else {
      map.set(showDate, [task]);
    }
  }
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, list]) => ({ date, tasks: list }));
}

function patchValueEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => item === b[index]);
  }
  return false;
}

function getOrCreateQueue(userID: string): UserWorkbenchFilterQueue {
  let queue = queues.get(userID);
  if (!queue) {
    queue = {
      unsaved: {},
      version: 0,
      lastConfirmed: undefined,
      snapshot: EMPTY_SNAPSHOT,
      listeners: new Set(),
    };
    queues.set(userID, queue);
  }
  return queue;
}

function maybePruneQueue(userID: string) {
  const queue = queues.get(userID);
  if (!queue) return;
  if (
    queue.listeners.size === 0
    && Object.keys(queue.unsaved).length === 0
    && queue.lastConfirmed === undefined
  ) {
    queues.delete(userID);
  }
}

function publishQueue(queue: UserWorkbenchFilterQueue) {
  queue.snapshot = {
    pending: { ...queue.unsaved },
    version: queue.version,
  };
  for (const listener of [...queue.listeners]) {
    if (queue.listeners.has(listener)) listener();
  }
}

export function getWorkbenchFilterQueueSnapshot(userID: string): WorkbenchFilterQueueSnapshot {
  return queues.get(userID)?.snapshot ?? EMPTY_SNAPSHOT;
}

export function subscribeWorkbenchFilterQueue(
  userID: string,
  listener: () => void,
): () => void {
  const queue = getOrCreateQueue(userID);
  queue.listeners.add(listener);
  return () => {
    queue.listeners.delete(listener);
    maybePruneQueue(userID);
  };
}

export function resetWorkbenchFilterStoreForTests() {
  queues.clear();
}

async function defaultPatchPreferences({
  ifMatch,
  body,
}: {
  ifMatch?: string;
  body: WorkbenchTaskFilterPatch;
}): Promise<WorkbenchFilterPreferenceResult> {
  return apiClient.PATCH('/api/v1/me/preferences', {
    ...(ifMatch ? { params: { header: { 'If-Match': ifMatch } } } : {}),
    body,
  });
}

async function defaultGetPreferences(): Promise<WorkbenchFilterPreferenceResult> {
  return apiClient.GET('/api/v1/me/preferences');
}

export function resolveWorkbenchFilterState(
  prefs: Pick<Preferences, 'workbench_task_scope' | 'workbench_task_columns' | 'workbench_task_tags'> | undefined,
  pending: Readonly<WorkbenchTaskFilterPatch>,
): WorkbenchTaskFilterState {
  const scope: WorkbenchTaskScope =
    pending.workbench_task_scope ?? prefs?.workbench_task_scope ?? 'columns';
  const columns =
    pending.workbench_task_columns ?? prefs?.workbench_task_columns ?? [];
  const tags =
    pending.workbench_task_tags ?? prefs?.workbench_task_tags ?? [];
  return {
    scope,
    columns: [...columns],
    tags: [...tags],
  };
}

export function queueWorkbenchFilterPatch(
  queryClient: QueryClient,
  userID: string,
  patch: WorkbenchTaskFilterPatch,
  mutate: () => void,
) {
  const { queryKey } = preferencesQuery(userID);
  const queue = getOrCreateQueue(userID);
  queue.unsaved = {
    ...queue.unsaved,
    ...(patch.workbench_task_scope !== undefined
      ? { workbench_task_scope: patch.workbench_task_scope }
      : {}),
    ...(patch.workbench_task_columns !== undefined
      ? { workbench_task_columns: [...patch.workbench_task_columns] }
      : {}),
    ...(patch.workbench_task_tags !== undefined
      ? { workbench_task_tags: [...patch.workbench_task_tags] }
      : {}),
  };
  queue.version += 1;
  publishQueue(queue);
  void queryClient.cancelQueries({ queryKey });
  mutate();
}

export function createWorkbenchFilterMutationOptions(
  queryClient: QueryClient,
  userID: string,
  deps?: WorkbenchFilterMutationDeps,
): MutationOptions<Preferences | undefined, Error, void> {
  const patchPreferences = deps?.patchPreferences ?? defaultPatchPreferences;
  const getPreferences = deps?.getPreferences ?? defaultGetPreferences;
  const { queryKey } = preferencesQuery(userID);
  const mutationKey = workbenchFilterMutationKey(userID);
  const scope = workbenchFilterMutationScope(userID);

  return {
    mutationKey,
    scope,
    mutationFn: async () => {
      const queue = getOrCreateQueue(userID);
      const body: WorkbenchTaskFilterPatch = {
        ...(queue.unsaved.workbench_task_scope !== undefined
          ? { workbench_task_scope: queue.unsaved.workbench_task_scope }
          : {}),
        ...(queue.unsaved.workbench_task_columns !== undefined
          ? { workbench_task_columns: [...queue.unsaved.workbench_task_columns] }
          : {}),
        ...(queue.unsaved.workbench_task_tags !== undefined
          ? { workbench_task_tags: [...queue.unsaved.workbench_task_tags] }
          : {}),
      };
      const keys = Object.keys(body) as (keyof WorkbenchTaskFilterPatch)[];
      if (keys.length === 0) {
        return queryClient.getQueryData<Preferences>(queryKey);
      }

      const cached = queryClient.getQueryData<Preferences>(queryKey);
      const ifMatch = cached?.etag ?? queue.lastConfirmed?.etag;
      await queryClient.cancelQueries({ queryKey });

      let result = await patchPreferences({ ifMatch, body });
      if (result.response.status === 412) {
        // Recover transparently from a stale ETag by fetching fresh preferences and retrying once.
        const freshResult = await getPreferences();
        const freshPrefs = requireData(freshResult);
        queue.lastConfirmed = freshPrefs;
        await queryClient.cancelQueries({ queryKey });
        queryClient.setQueryData(queryKey, freshPrefs);
        result = await patchPreferences({ ifMatch: freshPrefs.etag, body });
        if (result.response.status === 412) {
          await queryClient.invalidateQueries({ queryKey });
          throw new WorkbenchFilterConflictError();
        }
      }

      const preferences = requireData(result);
      queue.lastConfirmed = preferences;

      await queryClient.cancelQueries({ queryKey });
      for (const key of keys) {
        if (patchValueEqual(queue.unsaved[key], body[key])) {
          delete queue.unsaved[key];
        }
      }
      // Keep any newer optimistic choices made while this save was in flight
      // and populate the preferences cache before clearing pending overrides so
      // subscribers never observe empty pending state against stale cached prefs.
      const nextCached: Preferences =
        Object.keys(queue.unsaved).length > 0
          ? { ...preferences, ...queue.unsaved }
          : preferences;
      queryClient.setQueryData(queryKey, nextCached);
      publishQueue(queue);
      return preferences;
    },
    onError(error) {
      const queue = getOrCreateQueue(userID);
      const message =
        error instanceof Error && error.message
          ? error.message
          : 'Could not save task filters.';
      queue.unsaved = {};
      const cached = queryClient.getQueryData<Preferences>(queryKey);
      if (queue.lastConfirmed && cached?.etag === queue.lastConfirmed.etag) {
        queryClient.setQueryData(queryKey, queue.lastConfirmed);
      }
      publishQueue(queue);
      if (!(error instanceof WorkbenchFilterConflictError)) {
        void queryClient.invalidateQueries({ queryKey });
      }
      deps?.onError?.(message);
    },
    onSettled() {
      const queue = queues.get(userID);
      if (
        queryClient.isMutating({ mutationKey }) > 1
        || (queue && Object.keys(queue.unsaved).length > 0)
      ) {
        return;
      }
      if (queue) {
        queue.lastConfirmed = undefined;
      }
      maybePruneQueue(userID);
    },
  };
}

function showWorkbenchFilterErrorToast(message: string) {
  showToast({
    id: 'workbench-task-filters-error',
    message: 'Could not save task filters',
    detail: message,
    tone: 'error',
  });
}

export function useWorkbenchTaskFilterPrefs(userID: string) {
  const queryClient = useQueryClient();
  const { data: prefs } = useQuery(preferencesQuery(userID));

  const subscribe = useCallback(
    (listener: () => void) => subscribeWorkbenchFilterQueue(userID, listener),
    [userID],
  );
  const getSnapshot = useCallback(
    () => getWorkbenchFilterQueueSnapshot(userID),
    [userID],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const { mutate } = useMutation(
    createWorkbenchFilterMutationOptions(queryClient, userID, {
      onError: showWorkbenchFilterErrorToast,
    }),
  );

  const updateFilter = useCallback(
    (patch: WorkbenchTaskFilterPatch) => {
      queueWorkbenchFilterPatch(queryClient, userID, patch, () => mutate());
    },
    [mutate, queryClient, userID],
  );

  const filter = useMemo(
    () => resolveWorkbenchFilterState(prefs, snapshot.pending),
    [prefs, snapshot.pending],
  );

  const resetFilters = useCallback(() => {
    updateFilter({
      workbench_task_scope: 'columns',
      workbench_task_columns: [],
      workbench_task_tags: [],
    });
  }, [updateFilter]);

  return {
    filter,
    updateFilter,
    resetFilters,
  };
}

export interface WorkbenchTasksFilterPopoverProps {
  filter: WorkbenchTaskFilterState;
  activeColumns: readonly TaskColumn[];
  selectedColumnIDs: readonly string[];
  taskTags: readonly TaskTagCount[];
  hasActiveFilter: boolean;
  onChangeScope: (scope: WorkbenchTaskScope) => void;
  onToggleColumn: (columnID: string) => void;
  onToggleTag: (tagPath: string) => void;
  onReset: () => void;
}

const SCOPE_OPTIONS: ReadonlyArray<{ value: WorkbenchTaskScope; label: string }> = [
  { value: 'columns', label: 'All' },
  { value: 'today', label: 'Today' },
  { value: 'upcoming', label: 'Upcoming' },
];

export function WorkbenchTasksFilterPopover({
  filter,
  activeColumns,
  selectedColumnIDs,
  taskTags,
  hasActiveFilter,
  onChangeScope,
  onToggleColumn,
  onToggleTag,
  onReset,
}: WorkbenchTasksFilterPopoverProps) {
  const selectedColumnSet = useMemo(() => new Set(selectedColumnIDs), [selectedColumnIDs]);
  const selectedTagSet = useMemo(() => new Set(filter.tags), [filter.tags]);

  // Keep any persisted tag filter visible even if its active task count dropped to 0.
  const tagItems = useMemo(() => {
    const byPath = new Map<string, TaskTagCount>();
    for (const tag of taskTags) {
      byPath.set(tag.path, tag);
    }
    const merged: TaskTagCount[] = [...taskTags];
    for (const selected of filter.tags) {
      if (!byPath.has(selected)) {
        merged.push({ path: selected, count: 0 });
      }
    }
    return merged;
  }, [filter.tags, taskTags]);

  const atTagLimit = filter.tags.length >= MAX_WORKBENCH_TASK_TAGS;

  return (
    <Popover
      label="Filter Workbench tasks"
      side="bottom"
      align="end"
      testID="workbench-tasks-filter-popover"
      className="workbench-tasks-filter-popover"
      popupProps={{ 'data-workbench': 'true' }}
      trigger={
        <button
          type="button"
          className="icon-button workbench-tasks-filter-trigger"
          data-testid="workbench-tasks-filter-trigger"
          data-active={hasActiveFilter ? 'true' : undefined}
          aria-label={hasActiveFilter ? 'Filter tasks (filters active)' : 'Filter tasks'}
        >
          <SlidersHorizontal size={14} strokeWidth={1.75} aria-hidden="true" />
          {hasActiveFilter && (
            <span
              className="workbench-tasks-filter-dot"
              data-testid="workbench-tasks-filter-dot"
              aria-hidden="true"
            />
          )}
        </button>
      }
    >
      <div className="workbench-tasks-filter-head">
        <span className="workbench-tasks-filter-title">View &amp; filter</span>
        <button
          type="button"
          className="workbench-tasks-filter-reset"
          data-testid="workbench-tasks-filter-reset"
          disabled={!hasActiveFilter}
          onClick={onReset}
        >
          Reset
        </button>
      </div>

      <fieldset className="workbench-filter-group">
        <legend className="workbench-filter-legend">Scope</legend>
        <div className="workbench-filter-scopes" role="radiogroup" aria-label="Task scope">
          {SCOPE_OPTIONS.map((opt) => {
            const checked = filter.scope === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={checked}
                className="workbench-filter-scope-btn"
                data-testid={`workbench-filter-scope-${opt.value}`}
                onClick={() => onChangeScope(opt.value)}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </fieldset>

      {filter.scope === 'columns' && activeColumns.length > 0 && (
        <fieldset className="workbench-filter-group" data-testid="workbench-filter-columns">
          <legend className="workbench-filter-legend">Columns</legend>
          <div className="workbench-filter-columns">
            {activeColumns.map((col) => {
              const checked = selectedColumnSet.has(col.id);
              const isLastSelected = checked && selectedColumnSet.size <= 1;
              const slug = columnSlug(col);
              return (
                <label
                  key={col.id}
                  className="workbench-filter-column-option"
                  data-disabled={isLastSelected ? 'true' : undefined}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={isLastSelected}
                    data-testid={`workbench-filter-col-${slug}`}
                    onChange={() => onToggleColumn(col.id)}
                  />
                  <span>{col.name}</span>
                </label>
              );
            })}
          </div>
        </fieldset>
      )}

      <fieldset className="workbench-filter-group" data-testid="workbench-filter-tags">
        <legend className="workbench-filter-legend">
          Tags
          {filter.tags.length > 1 && (
            <span className="workbench-filter-legend-hint"> · matches any</span>
          )}
        </legend>
        {tagItems.length === 0 ? (
          <p className="workbench-filter-empty" data-testid="workbench-filter-tags-empty">
            No tags yet
          </p>
        ) : (
          <div className="workbench-filter-tags">
            {tagItems.map((tag) => {
              const selected = selectedTagSet.has(tag.path);
              return (
                <button
                  key={tag.path}
                  type="button"
                  className="tag-pill workbench-filter-tag-pill"
                  data-interactive=""
                  aria-pressed={selected}
                  disabled={!selected && atTagLimit}
                  data-testid={`workbench-filter-tag-${tag.path}`}
                  onClick={() => onToggleTag(tag.path)}
                >
                  <bdi>#{tag.path}</bdi>
                  {tag.count > 0 && (
                    <span className="workbench-filter-tag-count">{tag.count}</span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </fieldset>
    </Popover>
  );
}
