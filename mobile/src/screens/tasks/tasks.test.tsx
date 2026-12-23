import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { AppState, Dimensions, SectionList, StyleSheet, Text } from 'react-native';
import * as GestureHandler from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { AppShell } from '@/navigation';
import {
  TASK_PENDING_ACTIONS,
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerTaskReplayRules,
  type PendingChangesEngine,
} from '@/queue';
import {
  createDurableWave2StagingStore,
  openCacheDatabase,
  openDurableDatabase,
  searchTasksOffline,
  type CacheStore,
  type DurableStore,
  type DurableWave2StagingStore,
  type TextFileStore,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { ToastHost, resetToastStore } from '@/surfaces';
import { ThemeProvider, getPaletteTokens, type ResolvedColorMode, type SurfaceStyle } from '@/theme';

import { TaskListRow } from './TaskListRow';
import { TasksArchiveView, TasksTrashView } from './TasksArchiveTrashView';
import { TasksDrawerContent } from './TasksDrawerContent';
import { TasksScreen } from './TasksScreen';
import { TasksToolbar } from './TasksToolbar';

import {
  TASKS_QUERY_KEYS,
  createTasksListPreferencesStore,
  executeEmptyTaskTrash,
  executeTaskArchive,
  executeTaskComplete,
  executeTaskDelete,
  executeTaskPermanentDelete,
  executeTaskRestore,
  executeTaskShowNow,
  executeTaskSnooze,
  executeTaskUnarchive,
  executeTaskUncomplete,
  fetchPagedTasksPage,
  fetchTaskCounts,
  fetchTaskStages,
  fetchTaskTags,
  fetchTasksForView,
  flushTasksListPreferencesWrites,
  getTasksListPreferences,
  hydrateTasksListPreferences,
  resetTasksListPreferences,
  setTasksListPreferences,
} from './tasks-queries';
import {
  buildTaskListSections,
  buildTaskSnoozePresets,
  buildTodaySections,
  buildUpcomingSections,
  filterTasksByTagsOr,
  groupArchivedTasksByMonth,
  type TaskColumnResource,
  type TaskResource,
} from './types';

function makeStage(overrides: Partial<TaskColumnResource> = {}): TaskColumnResource {
  return {
    id: 'col_inbox',
    name: 'Inbox',
    position: 'a0',
    role: 'inbox',
    task_count: 0,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    etag: '"col-1"',
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskResource> = {}): TaskResource {
  return {
    id: 'tsk_1',
    task_number: 1,
    ref: 'T-01',
    column_id: 'col_inbox',
    title: 'Ship Wave 2 Tasks',
    description: '',
    priority: 'none',
    position: 'a0',
    has_recurrence: false,
    created_at: '2026-12-10T10:00:00Z',
    updated_at: '2026-12-10T10:00:00Z',
    version: 1,
    etag: '"etag-1"',
    ...overrides,
  };
}

function createMemoryTextFileStore(): TextFileStore {
  const files = new Map<string, string>();
  return {
    async readText(filePath: string) {
      return files.get(filePath) ?? null;
    },
    async writeText(filePath: string, content: string) {
      files.set(filePath, content);
    },
    async deleteFile(filePath: string) {
      files.delete(filePath);
    },
  };
}

function okResponse<T>(data: T) {
  return {
    data,
    response: new Response(JSON.stringify(data), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  };
}

describe('Tasks Slice 1: domain helpers, live queries, FTS5 hydration, prefs persistence & offline queue', () => {
  let tempDir: string;
  let cacheStore: CacheStore;
  let durableStore: DurableStore;
  let stagingStore: DurableWave2StagingStore;
  let queueEngine: PendingChangesEngine;

  beforeEach(async () => {
    resetToastStore();
    resetTasksListPreferences();
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-tasks-1121-'));
    const driver = createNodeSqliteDriver();
    const openedCache = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver,
    });
    cacheStore = openedCache.store;
    durableStore = await openDurableDatabase({
      dbPath: path.join(tempDir, 'durable.db'),
      driver,
    });
    stagingStore = createDurableWave2StagingStore({ durableStore });
    const registry = createPendingChangesRegistry();
    registerTaskReplayRules(registry, { stagingStore, durableStore });
    queueEngine = createPendingChangesEngine({
      instanceUrl: 'https://demo.outpost.test',
      durableStore,
      registry,
      authSession: {
        state: { status: 'signed_out', reason: 'initial' },
        getAccessToken: async () => null,
        refreshSession: async () => ({ status: 'transient_error', error: new Error('offline') }),
        signOut: async () => undefined,
      },
    });
  });

  afterEach(async () => {
    await queueEngine?.stop();
    await cacheStore?.close();
    await durableStore?.close();
    await rm(tempDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('fetches live tasks rooted under ["tasks", ...], paginates Archive/Trash past 50 items, and hydrates cache.db FTS5', async () => {
    const stages: TaskColumnResource[] = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' }),
      makeStage({ id: 'col_doing', name: 'In Progress', role: undefined, position: 'a1' }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done', position: 'a2' }),
    ];

    const liveTask = makeTask({
      id: 'tsk_live_1',
      task_number: 42,
      ref: 'T-42',
      column_id: 'col_doing',
      title: 'Audit quarterly ledger',
      description: 'Verify reconciliation with finance',
      tags: ['finance', 'q4'],
      priority: 'high',
    });

    const page1Archive = Array.from({ length: 50 }, (_, idx) =>
      makeTask({
        id: `tsk_arch_${idx + 1}`,
        task_number: 100 + idx,
        ref: `T-${100 + idx}`,
        column_id: 'col_done',
        title: `Archived item ${idx + 1}`,
        completed_at: '2026-12-05T10:00:00Z',
        archived_at: '2026-12-06T10:00:00Z',
      }),
    );
    const page2Archive = [
      makeTask({
        id: 'tsk_arch_51',
        task_number: 151,
        ref: 'T-151',
        column_id: 'col_done',
        title: 'Archived item 51 zebra',
        completed_at: '2026-11-18T10:00:00Z',
        archived_at: '2026-11-19T10:00:00Z',
      }),
    ];

    const getMock = jest.fn(async (route: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
      if (route === '/api/v1/tasks/columns') {
        return okResponse({ items: stages });
      }
      if (route === '/api/v1/tasks/counts') {
        return okResponse({ today_count: 3, upcoming_count: 2 });
      }
      if (route === '/api/v1/tasks/tags') {
        return okResponse({ items: [{ path: 'finance', count: 4 }] });
      }
      if (route === '/api/v1/tasks') {
        const q = opts?.params?.query ?? {};
        if (q.view === 'archive') {
          if (q.after === 'cur_page_2') {
            return okResponse({ items: page2Archive, has_more: false, next_cursor: null });
          }
          return okResponse({ items: page1Archive, has_more: true, next_cursor: 'cur_page_2' });
        }
        return okResponse({ items: [liveTask], has_more: false, next_cursor: null });
      }
      throw new Error(`Unexpected GET ${route}`);
    });

    const apiClient = { GET: getMock } as unknown as OutpostApiClient;

    // Query keys must be rooted under ['tasks', ...] for SSE/delta invalidation.
    expect(TASKS_QUERY_KEYS.root).toEqual(['tasks']);
    expect(TASKS_QUERY_KEYS.stages('UTC')[0]).toBe('tasks');
    expect(TASKS_QUERY_KEYS.counts('UTC')[0]).toBe('tasks');
    expect(TASKS_QUERY_KEYS.tags[0]).toBe('tasks');
    expect(TASKS_QUERY_KEYS.list('all', 'UTC', ['finance'])[0]).toBe('tasks');
    expect(TASKS_QUERY_KEYS.paged('archive', 'UTC', 50)[0]).toBe('tasks');

    const fetchedStages = await fetchTaskStages(apiClient, { timezone: 'UTC' });
    expect(fetchedStages).toHaveLength(3);

    const fetchedCounts = await fetchTaskCounts(apiClient, { timezone: 'UTC' });
    expect(fetchedCounts.today_count).toBe(3);

    const fetchedTags = await fetchTaskTags(apiClient);
    expect(fetchedTags[0]?.path).toBe('finance');

    const stageMetaById = new Map(fetchedStages.map((s) => [s.id, { name: s.name, role: s.role }]));
    const items = await fetchTasksForView(apiClient, {
      view: 'all',
      timezone: 'UTC',
      cacheStore,
      stageMetaById,
    });
    expect(items).toHaveLength(1);

    // Verify real cache.db FTS5 hydration!
    const ftsHits = await searchTasksOffline(cacheStore, 'ledger');
    expect(ftsHits.map((h) => h.taskId)).toContain('tsk_live_1');

    // Verify Archive cursor pagination past 50 items + FTS5 hydration!
    const p1 = await fetchPagedTasksPage(apiClient, {
      view: 'archive',
      timezone: 'UTC',
      limit: 50,
      cacheStore,
      stageMetaById,
    });
    expect(p1.items).toHaveLength(50);
    expect(p1.has_more).toBe(true);
    expect(p1.next_cursor).toBe('cur_page_2');

    const p2 = await fetchPagedTasksPage(apiClient, {
      view: 'archive',
      timezone: 'UTC',
      limit: 50,
      cursor: p1.next_cursor ?? undefined,
      cacheStore,
      stageMetaById,
    });
    expect(p2.items).toHaveLength(1);
    expect(p2.has_more).toBe(false);

    const archiveHit = await searchTasksOffline(cacheStore, 'zebra', { inArchive: true });
    expect(archiveHit.map((h) => h.taskId)).toContain('tsk_arch_51');
  });

  it('persists per-device list grouping and sorting preferences cleanly', async () => {
    const files = createMemoryTextFileStore();
    const store = createTasksListPreferencesStore(
      {
        persistentScopeDir: '/tmp/scope-a',
        scope: {
          instanceUrl: 'https://demo.outpost.test',
          userId: 'usr_1',
          instanceKey: 'inst_1',
          userKey: 'usr_1',
        },
      },
      files,
    );

    await hydrateTasksListPreferences(store);
    expect(getTasksListPreferences()).toEqual({ groupBy: 'stage', sortBy: 'manual' });

    setTasksListPreferences({ groupBy: 'priority', sortBy: 'due' });
    await flushTasksListPreferencesWrites();

    // Reset memory state and re-hydrate from persistent file store.
    resetTasksListPreferences();
    expect(getTasksListPreferences()).toEqual({ groupBy: 'stage', sortBy: 'manual' });

    await hydrateTasksListPreferences(store);
    expect(getTasksListPreferences()).toEqual({ groupBy: 'priority', sortBy: 'due' });
  });

  it('enqueues offline task mutations via #1117 Pending Changes and blocks online-only Trash actions', async () => {
    const queryClient = new QueryClient();
    const task = makeTask({
      id: 'tsk_off_1',
      title: 'Offline triage task',
      etag: '"etag-off-1"',
      start_date: '2026-12-25',
      due_date: '2026-12-20',
      has_recurrence: false,
    });

    const completeRes = await executeTaskComplete({
      apiClient: null,
      queueEngine,
      stagingStore,
      isOffline: true,
      task,
      timezone: 'UTC',
      queryClient,
    });
    expect(completeRes.status).toBe('queued');

    const uncompleteRes = await executeTaskUncomplete({
      apiClient: null,
      queueEngine,
      stagingStore,
      isOffline: true,
      task,
      timezone: 'UTC',
      queryClient,
    });
    expect(uncompleteRes.status).toBe('queued');

    const snoozeRes = await executeTaskSnooze({
      apiClient: null,
      queueEngine,
      stagingStore,
      isOffline: true,
      task,
      dueDate: '2026-12-22',
      dueTime: '09:00',
      timezone: 'UTC',
      queryClient,
    });
    expect(snoozeRes.status).toBe('queued');

    const archiveRes = await executeTaskArchive({
      apiClient: null,
      queueEngine,
      stagingStore,
      isOffline: true,
      task,
      queryClient,
    });
    expect(archiveRes.status).toBe('queued');

    const unarchiveRes = await executeTaskUnarchive({
      apiClient: null,
      queueEngine,
      stagingStore,
      isOffline: true,
      task,
      queryClient,
    });
    expect(unarchiveRes.status).toBe('queued');

    const showNowRes = await executeTaskShowNow({
      apiClient: null,
      queueEngine,
      stagingStore,
      isOffline: true,
      task,
      timezone: 'UTC',
      queryClient,
    });
    expect(showNowRes.status).toBe('queued');

    const deleteRes = await executeTaskDelete({
      apiClient: null,
      queueEngine,
      stagingStore,
      isOffline: true,
      task,
      queryClient,
    });
    expect(deleteRes.status).toBe('queued');

    // Online-only destructive Trash operations refuse offline queueing.
    const permRes = await executeTaskPermanentDelete({
      apiClient: null,
      isOffline: true,
      task,
      queryClient,
    });
    expect(permRes.status).toBe('offline_blocked');

    const emptyRes = await executeEmptyTaskTrash({
      apiClient: null,
      isOffline: true,
      queryClient,
    });
    expect(emptyRes.status).toBe('offline_blocked');

    const restoreRes = await executeTaskRestore({
      apiClient: null,
      isOffline: true,
      task,
      queryClient,
    });
    expect(restoreRes.status).toBe('offline_blocked');

    const snap = await queueEngine.refreshSnapshot();
    const actions = snap.items.map((item) => item.action);
    expect(actions).toEqual([
      TASK_PENDING_ACTIONS.TASK_COMPLETE,
      TASK_PENDING_ACTIONS.TASK_UNCOMPLETE,
      TASK_PENDING_ACTIONS.TASK_SNOOZE,
      TASK_PENDING_ACTIONS.TASK_ARCHIVE,
      TASK_PENDING_ACTIONS.TASK_UNARCHIVE,
      TASK_PENDING_ACTIONS.TASK_PATCH,
      TASK_PENDING_ACTIONS.TASK_DELETE,
    ]);
  });

  it('groups/sorts List, Today (Overdue first + completed-today crossed out), Upcoming, Archive by month, Snooze presets, and OR tag filtering', () => {
    const today = '2026-12-20';
    const stages: TaskColumnResource[] = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done', position: 'a1' }),
    ];

    const overdueTask = makeTask({
      id: 'tsk_overdue',
      title: 'Overdue invoice',
      due_date: '2026-12-18',
      priority: 'high',
      tags: ['finance'],
    });
    const todayOpen = makeTask({
      id: 'tsk_today_open',
      title: 'Prepare standup',
      due_date: '2026-12-20',
      priority: 'medium',
      tags: ['work/team'],
    });
    const todayDone = makeTask({
      id: 'tsk_today_done',
      title: 'Morning review',
      column_id: 'col_done',
      due_date: '2026-12-20',
      completed_at: '2026-12-20T08:30:00Z',
      tags: ['ops'],
    });

    // Today: Overdue first, then Today (with completed-today preserved).
    const todaySections = buildTodaySections([todayDone, todayOpen, overdueTask], today);
    expect(todaySections.map((s) => s.key)).toEqual(['overdue', 'today']);
    expect(todaySections[0]?.data.map((t) => t.id)).toEqual(['tsk_overdue']);
    expect(todaySections[1]?.data.map((t) => t.id)).toEqual(['tsk_today_open', 'tsk_today_done']);

    // List grouped by Stage (Done collapsible) & sorted by priority.
    const stageSections = buildTaskListSections([todayDone, todayOpen, overdueTask], stages, {
      groupBy: 'stage',
      sortBy: 'priority',
      today,
    });
    expect(stageSections.map((s) => s.title)).toEqual(['Inbox', 'Done']);
    expect(stageSections[1]?.collapsible).toBe(true);
    expect(stageSections[0]?.data.map((t) => t.id)).toEqual(['tsk_overdue', 'tsk_today_open']);

    // OR multi-select tag filter with nested descendant support AND matching subtask tags.
    const parentWithUrgentSubtask = makeTask({
      id: 'tsk_parent_subtag',
      title: 'Parent without direct tag',
      tags: [],
      subtasks: [
        makeTask({
          id: 'sub_urgent',
          parent_id: 'tsk_parent_subtag',
          title: 'Urgent child',
          tags: ['urgent'],
        }),
      ],
    });
    const orFiltered = filterTasksByTagsOr(
      [overdueTask, todayOpen, todayDone, parentWithUrgentSubtask],
      ['finance', 'work', 'urgent'],
    );
    expect(orFiltered.map((t) => t.id)).toEqual([
      'tsk_overdue',
      'tsk_today_open',
      'tsk_parent_subtag',
    ]);

    // Upcoming grouping: both future start_date and returning recurring task.
    const upcomingStart = makeTask({
      id: 'tsk_up_1',
      title: 'Start next week',
      start_date: '2026-12-23',
    });
    const upcomingRecurring = makeTask({
      id: 'tsk_up_2',
      title: 'Weekly backup',
      completed_at: '2026-12-19T12:00:00Z',
      return_date: '2026-12-21',
      has_recurrence: true,
    });
    const upSections = buildUpcomingSections([upcomingStart, upcomingRecurring], today);
    expect(upSections.map((s) => s.key)).toEqual(['2026-12-21', '2026-12-23']);

    // Archive grouped by month (newest month first, with invalid/unknown dates sorted last).
    const decArchived = makeTask({
      id: 'tsk_a1',
      completed_at: '2026-12-15T10:00:00Z',
      archived_at: '2026-12-16T10:00:00Z',
    });
    const novArchived = makeTask({
      id: 'tsk_a2',
      completed_at: '2026-11-10T10:00:00Z',
      archived_at: '2026-11-11T10:00:00Z',
    });
    const unknownArchived = makeTask({
      id: 'tsk_a3',
      completed_at: undefined,
      archived_at: undefined,
      updated_at: 'not-a-date',
    });
    const archGroups = groupArchivedTasksByMonth([unknownArchived, novArchived, decArchived], 'UTC');
    expect(archGroups.map((g) => g.key)).toEqual(['2026-12', '2026-11', 'unknown']);

    // Snooze presets include Later today (at 10am), Tomorrow, Next week (Monday).
    const presets = buildTaskSnoozePresets({
      today,
      now: new Date('2026-12-20T10:00:00Z'),
      timezone: 'UTC',
      timeFormat: '12h',
      taskDueDate: today,
      taskDueTime: '11:00',
    });
    expect(presets.map((p) => p.id)).toContain('later_today');
    expect(presets.map((p) => p.id)).toContain('tomorrow');
    expect(presets.map((p) => p.id)).toContain('next_week');
    expect(presets.find((p) => p.id === 'later_today')?.dueTime).toBe('13:00');
    expect(presets.find((p) => p.id === 'tomorrow')?.dueDate).toBe('2026-12-21');
    expect(presets.find((p) => p.id === 'next_week')?.dueDate).toBe('2026-12-21'); // 2026-12-20 is Sunday -> Monday is 2026-12-21
  });
});

function renderUi(
  ui: React.ReactElement,
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly surface?: SurfaceStyle;
    readonly mode?: ResolvedColorMode;
  } = {},
) {
  const width = options.width ?? 390;
  const height = options.height ?? 844;
  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });
  return render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width, height },
        insets: { top: 20, right: 0, bottom: 20, left: 0 },
      }}
    >
      <ThemeProvider
        initialPaletteId="graphite"
        initialMode={options.mode ?? 'light'}
      >
        {ui}
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('Tasks Slice 2: TasksDrawerContent & TasksToolbar', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders All Tasks, Today, Upcoming, Archive, Trash and collapsible top-10 #tag pill cloud with Show more', async () => {
    const onSelectView = jest.fn();
    const onToggleTag = jest.fn();
    const onClearTags = jest.fn();

    const tags = Array.from({ length: 13 }, (_, idx) => ({
      path: `tag-${String(idx + 1).padStart(2, '0')}`,
      count: 20 - idx,
    }));

    await renderUi(
      <TasksDrawerContent
        activeView="today"
        counts={{ today_count: 5, upcoming_count: 3, due_today_count: 3, overdue_count: 2 }}
        tags={tags}
        activeTags={['tag-12']}
        onSelectView={onSelectView}
        onToggleTag={onToggleTag}
        onClearTags={onClearTags}
      />,
    );

    expect(screen.getByTestId('tasks-drawer-nav-all')).toBeTruthy();
    expect(screen.getByTestId('tasks-drawer-nav-today')).toBeTruthy();
    expect(screen.getByTestId('tasks-drawer-nav-upcoming')).toBeTruthy();
    expect(screen.getByTestId('tasks-drawer-nav-archive')).toBeTruthy();
    expect(screen.getByTestId('tasks-drawer-nav-trash')).toBeTruthy();
    expect(screen.getByTestId('tasks-drawer-nav-today-count').props.children).toBe(5);
    expect(screen.getByTestId('tasks-drawer-nav-upcoming-count').props.children).toBe(3);

    await fireEvent.press(screen.getByTestId('tasks-drawer-nav-upcoming'));
    expect(onSelectView).toHaveBeenCalledWith('upcoming');

    // Top 10 tags visible + selected tag-12 kept visible, tag-11 and tag-13 hidden until Show more.
    expect(screen.getByTestId('tasks-drawer-tag-tag-01')).toBeTruthy();
    expect(screen.getByTestId('tasks-drawer-tag-tag-10')).toBeTruthy();
    expect(screen.getByTestId('tasks-drawer-tag-tag-12')).toBeTruthy();
    expect(screen.queryByTestId('tasks-drawer-tag-tag-11')).toBeNull();
    expect(screen.queryByTestId('tasks-drawer-tag-tag-13')).toBeNull();

    await fireEvent.press(screen.getByTestId('tasks-drawer-tags-show-more'));
    expect(screen.getByTestId('tasks-drawer-tag-tag-11')).toBeTruthy();
    expect(screen.getByTestId('tasks-drawer-tag-tag-13')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('tasks-drawer-tag-tag-02'));
    expect(onToggleTag).toHaveBeenCalledWith('tag-02');

    await fireEvent.press(screen.getByTestId('tasks-drawer-tags-clear'));
    expect(onClearTags).toHaveBeenCalledTimes(1);

    // Collapsing tag section hides tag pills.
    await fireEvent.press(screen.getByTestId('tasks-drawer-tags-toggle'));
    expect(screen.queryByTestId('tasks-drawer-tag-pills')).toBeNull();
  });

  it('renders TasksToolbar with Stage grouping (never Column), sorting pickers, and active tag filter chips', async () => {
    const onChangeGroupBy = jest.fn();
    const onChangeSortBy = jest.fn();
    const onToggleTag = jest.fn();
    const onClearTags = jest.fn();

    await renderUi(
      <TasksToolbar
        groupBy="stage"
        sortBy="manual"
        activeTags={['finance', 'ops']}
        onChangeGroupBy={onChangeGroupBy}
        onChangeSortBy={onChangeSortBy}
        onRemoveTag={onToggleTag}
        onClearTags={onClearTags}
      />,
    );

    const groupTrigger = screen.getByTestId('tasks-toolbar-group-trigger');
    expect(groupTrigger).toBeTruthy();
    expect(screen.getByText(/Stage/)).toBeTruthy();
    expect(screen.queryByText(/Column/i)).toBeNull();

    // Open Group by picker and pick Priority.
    await fireEvent.press(groupTrigger);
    expect(screen.getByTestId('tasks-toolbar-group-option-stage')).toBeTruthy();
    expect(screen.getByTestId('tasks-toolbar-group-option-due')).toBeTruthy();
    expect(screen.getByTestId('tasks-toolbar-group-option-priority')).toBeTruthy();
    expect(screen.getByTestId('tasks-toolbar-group-option-tag')).toBeTruthy();
    expect(screen.getByTestId('tasks-toolbar-group-option-none')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('tasks-toolbar-group-option-priority'));
    expect(onChangeGroupBy).toHaveBeenCalledWith('priority');

    // Open Sort by picker and pick Due date.
    await fireEvent.press(screen.getByTestId('tasks-toolbar-sort-trigger'));
    await fireEvent.press(screen.getByTestId('tasks-toolbar-sort-option-due'));
    expect(onChangeSortBy).toHaveBeenCalledWith('due');

    // Active tag chips are shown and removable.
    expect(screen.getByTestId('tasks-toolbar-active-tag-finance')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('tasks-toolbar-active-tag-finance'));
    expect(onToggleTag).toHaveBeenCalledWith('finance');
  });
});

async function simulatePan(
  testId: string,
  steps: {
    readonly beginX?: number;
    readonly updates?: readonly { readonly translationX: number; readonly velocityX?: number }[];
    readonly end: { readonly translationX: number; readonly velocityX?: number };
    readonly success?: boolean;
  },
) {
  const mod = GestureHandler as unknown as {
    readonly __fireMockPanGesture: (id: string, opts: typeof steps) => void;
  };
  await act(async () => {
    mod.__fireMockPanGesture(testId, steps);
  });
}

describe('Tasks Slice 3: TaskListRow (SwipeableRow, TagPillList, waitingSurface, Surface styles)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders TagPillList, sunken waitingSurface for blocked tasks, checkbox, and fixed SwipeableRow swipes (right complete; left reveals Snooze & Delete)', async () => {
    const onSelect = jest.fn();
    const onToggleComplete = jest.fn();
    const onSnooze = jest.fn();
    const onDelete = jest.fn();

    const blockedTask = makeTask({
      id: 'tsk_row_1',
      ref: 'T-09',
      title: 'Waiting on legal signoff',
      priority: 'high',
      due_date: '2026-12-18',
      tags: ['legal', 'q4'],
      is_blocked: true,
      waiting_on: [{ kind: 'contact', label: 'Alex Chen', target_id: 'con_1', status: 'live' }],
      subtasks: [
        makeTask({ id: 'sub_1', parent_id: 'tsk_row_1', completed_at: '2026-12-19T10:00:00Z' }),
        makeTask({ id: 'sub_2', parent_id: 'tsk_row_1' }),
      ],
    });

    const view = await renderUi(
      <TaskListRow
        task={blockedTask}
        today="2026-12-20"
        selected={false}
        isLast={false}
        onSelect={onSelect}
        onToggleComplete={onToggleComplete}
        onSnooze={onSnooze}
        onDelete={onDelete}
        trailingAccessory={<Text testID="custom-accessory">Show now</Text>}
      />,
      { width: 390, height: 844, surface: 'inset', mode: 'light' },
    );

    const tokens = getPaletteTokens('graphite', 'light');
    const rowSurface = StyleSheet.flatten(
      screen.getByTestId('task-list-row-tsk_row_1').props.style,
    );
    expect(rowSurface.backgroundColor).toBe(tokens.colors.waitingSurface);
    expect(screen.getByText(/Waiting on @Alex Chen/)).toBeTruthy();
    expect(screen.getByTestId('task-tags-tsk_row_1')).toBeTruthy();
    expect(screen.getByTestId('task-tags-tsk_row_1-pill-legal')).toBeTruthy();
    expect(screen.getByTestId('task-subtask-progress-tsk_row_1')).toBeTruthy();
    expect(screen.getByTestId('custom-accessory')).toBeTruthy();

    // Swipe right past full-swipe commit threshold triggers complete!
    await simulatePan('task-row-pan-tsk_row_1', {
      beginX: 120,
      updates: [{ translationX: 280, velocityX: 400 }],
      end: { translationX: 280, velocityX: 400 },
    });
    expect(onToggleComplete).toHaveBeenCalledWith(blockedTask);

    // Swipe left reveals Snooze and Delete buttons (no eager full-swipe delete).
    await simulatePan('task-row-pan-tsk_row_1', {
      beginX: 300,
      updates: [{ translationX: -120, velocityX: -300 }],
      end: { translationX: -120, velocityX: -300 },
    });
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.getByTestId('task-swipe-snooze-tsk_row_1')).toBeTruthy();
    expect(screen.getByTestId('task-swipe-delete-tsk_row_1')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('task-swipe-snooze-tsk_row_1'));
    expect(onSnooze).toHaveBeenCalledWith(blockedTask);

    // Re-open left tray and press Delete (kind: 'removing' -> collapses row).
    await simulatePan('task-row-pan-tsk_row_1', {
      beginX: 300,
      updates: [{ translationX: -120, velocityX: -300 }],
      end: { translationX: -120, velocityX: -300 },
    });
    await fireEvent.press(screen.getByTestId('task-swipe-delete-tsk_row_1'));
    expect(onDelete).toHaveBeenCalledWith(blockedTask);

    // Updating resetKey (e.g. after Undo) restores the collapsed row so full-swipe Delete works again.
    await view.rerender(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 0, right: 0, bottom: 0, left: 0 },
        }}
      >
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <TaskListRow
            task={blockedTask}
            today="2026-12-20"
            stageName="Inbox"
            resetKey="tsk_row_1:1"
            onToggleComplete={onToggleComplete}
            onSnooze={onSnooze}
            onDelete={onDelete}
            trailingAccessory={<Text testID="custom-accessory">Show now</Text>}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    // Full-swipe left past threshold triggers outer-edge Delete directly (haptic full-swipe).
    onDelete.mockClear();
    await simulatePan('task-row-pan-tsk_row_1', {
      beginX: 300,
      updates: [{ translationX: -280, velocityX: -500 }],
      end: { translationX: -280, velocityX: -500 },
    });
    expect(onDelete).toHaveBeenCalledWith(blockedTask);

    // Checkbox is wrapped in TaskCheckMotion for rewarding check-off animation.
    expect(screen.getByTestId('task-check-motion-tsk_row_1')).toBeTruthy();
  });
});

describe('Tasks Slice 4: TasksArchiveView & TasksTrashView', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders TasksArchiveView grouped by month with Unarchive and cursor load-more', async () => {
    const onUnarchive = jest.fn();
    const onLoadMore = jest.fn();
    const decTask = makeTask({
      id: 'tsk_arch_dec',
      ref: 'T-51',
      title: 'Close Q4 books',
      completed_at: '2026-12-14T10:00:00Z',
      archived_at: '2026-12-15T10:00:00Z',
    });
    const novTask = makeTask({
      id: 'tsk_arch_nov',
      ref: 'T-40',
      title: 'Renew domain',
      completed_at: '2026-11-10T10:00:00Z',
      archived_at: '2026-11-11T10:00:00Z',
    });

    await renderUi(
      <TasksArchiveView
        tasks={[novTask, decTask]}
        today="2026-12-20"
        timezone="UTC"
        isLoading={false}
        hasMore={true}
        onUnarchive={onUnarchive}
        onLoadMore={onLoadMore}
      />,
    );

    expect(screen.getByTestId('tasks-archive-group-2026-12')).toBeTruthy();
    expect(screen.getByTestId('tasks-archive-group-2026-11')).toBeTruthy();
    expect(screen.getByText(/December 2026/)).toBeTruthy();
    expect(screen.getByText(/November 2026/)).toBeTruthy();

    await fireEvent.press(screen.getByTestId('tasks-unarchive-tsk_arch_dec'));
    expect(onUnarchive).toHaveBeenCalledWith(decTask);

    await fireEvent.press(screen.getByTestId('tasks-archive-load-more'));
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it('renders TasksTrashView with Restore, confirmed Delete permanently, confirmed Empty Trash, and offline lock', async () => {
    const onRestore = jest.fn();
    const onPermanentDelete = jest.fn();
    const onEmptyTrash = jest.fn();
    const trashedTask = makeTask({
      id: 'tsk_tr_1',
      ref: 'T-61',
      title: 'Old draft task',
      deleted_at: '2026-12-18T10:00:00Z',
    });

    const view = await renderUi(
      <TasksTrashView
        tasks={[trashedTask]}
        today="2026-12-20"
        timezone="UTC"
        isLoading={false}
        onRestore={onRestore}
        onPermanentDelete={onPermanentDelete}
        onEmptyTrash={onEmptyTrash}
      />,
    );

    await fireEvent.press(screen.getByTestId('tasks-trash-restore-tsk_tr_1'));
    expect(onRestore).toHaveBeenCalledWith(trashedTask);

    await fireEvent.press(screen.getByTestId('tasks-trash-delete-forever-tsk_tr_1'));
    expect(screen.getByTestId('tasks-trash-confirm-dialog')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('tasks-trash-confirm-cancel'));
    expect(onPermanentDelete).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId('tasks-trash-delete-forever-tsk_tr_1'));
    expect(screen.getByTestId('tasks-trash-confirm-dialog')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('tasks-trash-confirm-confirm'));
    expect(onPermanentDelete).toHaveBeenCalledWith(trashedTask);

    await fireEvent.press(screen.getByTestId('tasks-trash-empty-button'));
    expect(screen.getByTestId('tasks-trash-confirm-dialog')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('tasks-trash-confirm-confirm'));
    expect(onEmptyTrash).toHaveBeenCalledTimes(1);

    await view.unmount();

    // Offline renders offline banner and disables Trash actions.
    await renderUi(
      <TasksTrashView
        tasks={[trashedTask]}
        today="2026-12-20"
        timezone="UTC"
        isLoading={false}
        isOffline={true}
        onRestore={onRestore}
        onPermanentDelete={onPermanentDelete}
        onEmptyTrash={onEmptyTrash}
      />,
    );
    expect(screen.getByTestId('tasks-trash-offline-banner')).toBeTruthy();
    expect(
      screen.getByTestId('tasks-trash-empty-button').props.accessibilityState?.disabled,
    ).toBe(true);
  });

  it('displays API retention_days in TasksTrashView (populated and empty) and falls back to 30 days', async () => {
    const trashedTask = makeTask({
      id: 'tsk_tr_ret',
      ref: 'T-62',
      title: 'Retention note task',
      deleted_at: '2026-12-18T10:00:00Z',
    });

    const populatedCustom = await renderUi(
      <TasksTrashView
        tasks={[trashedTask]}
        retentionDays={45}
        today="2026-12-20"
        timezone="UTC"
        isLoading={false}
        onRestore={jest.fn()}
        onPermanentDelete={jest.fn()}
        onEmptyTrash={jest.fn()}
      />,
    );
    expect(screen.getByTestId('tasks-trash-retention-note').props.children).toBe(
      'Items in Trash are permanently deleted after 45 days.',
    );
    await populatedCustom.unmount();

    const emptyCustom = await renderUi(
      <TasksTrashView
        tasks={[]}
        retentionDays={14}
        today="2026-12-20"
        timezone="UTC"
        isLoading={false}
        onRestore={jest.fn()}
        onPermanentDelete={jest.fn()}
        onEmptyTrash={jest.fn()}
      />,
    );
    expect(screen.getByTestId('tasks-trash-retention-note').props.children).toBe(
      'Deleted tasks stay in Trash for 14 days before permanent removal.',
    );
    await emptyCustom.unmount();

    const emptyFallback = await renderUi(
      <TasksTrashView
        tasks={[]}
        today="2026-12-20"
        timezone="UTC"
        isLoading={false}
        onRestore={jest.fn()}
        onPermanentDelete={jest.fn()}
        onEmptyTrash={jest.fn()}
      />,
    );
    expect(screen.getByTestId('tasks-trash-retention-note').props.children).toBe(
      'Deleted tasks stay in Trash for 30 days before permanent removal.',
    );
    await emptyFallback.unmount();
  });
});

interface MockTasksServerOptions {
  readonly stages?: readonly TaskColumnResource[];
  readonly boardTasks?: readonly TaskResource[];
  readonly todayTasks?: readonly TaskResource[];
  readonly upcomingTasks?: readonly TaskResource[];
  readonly archivePages?: readonly (readonly TaskResource[])[];
  readonly trashPages?: readonly (readonly TaskResource[])[];
  /** Override `retention_days` on `view=trash`; pass `null` to omit (older Instance). */
  readonly trashRetentionDays?: number | null;
  readonly tags?: readonly { readonly path: string; readonly count: number }[];
  readonly counts?: { readonly today_count: number; readonly upcoming_count: number };
}

function createMockTasksApi(opts: MockTasksServerOptions = {}) {
  const stages = opts.stages ?? [
    makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' }),
    makeStage({ id: 'col_doing', name: 'In Progress', role: undefined, position: 'a1' }),
    makeStage({ id: 'col_done', name: 'Done', role: 'done', position: 'a2' }),
  ];
  const boardTasks = [...(opts.boardTasks ?? [])];
  const todayTasks = [...(opts.todayTasks ?? [])];
  const upcomingTasks = [...(opts.upcomingTasks ?? [])];
  const archivePages = opts.archivePages ?? [[]];
  const trashPages = opts.trashPages ?? [[]];
  const tags = opts.tags ?? [];
  const counts = opts.counts ?? { today_count: todayTasks.length, upcoming_count: upcomingTasks.length };

  const calls: { method: string; route: string; params?: unknown; body?: unknown }[] = [];

  const getMock = jest.fn(async (route: string, req?: { params?: { query?: Record<string, unknown> } }) => {
    calls.push({ method: 'GET', route, params: req?.params });
    if (route === '/api/v1/tasks/columns') {
      return okResponse({ items: stages });
    }
    if (route === '/api/v1/tasks/counts') {
      return okResponse(counts);
    }
    if (route === '/api/v1/tasks/tags') {
      return okResponse({ items: tags });
    }
    if (route === '/api/v1/me/preferences') {
      return okResponse({
        time_format: '12h',
        date_format: 'mdy',
        week_start: 'monday',
        calendar_timezone: 'UTC',
        etag: '"pref-1"',
      });
    }
    if (route === '/api/v1/tasks') {
      const q = req?.params?.query ?? {};
      if (q.view === 'today') {
        return okResponse({ items: todayTasks, has_more: false, next_cursor: null });
      }
      if (q.view === 'upcoming') {
        return okResponse({ items: upcomingTasks, has_more: false, next_cursor: null });
      }
      if (q.view === 'archive') {
        const pageIdx = q.after ? Number(String(q.after).replace('page_', '')) : 0;
        const pageItems = archivePages[pageIdx] ?? [];
        const hasMore = pageIdx + 1 < archivePages.length;
        return okResponse({
          items: pageItems,
          has_more: hasMore,
          next_cursor: hasMore ? `page_${pageIdx + 1}` : null,
        });
      }
      if (q.view === 'trash') {
        const pageIdx = q.after ? Number(String(q.after).replace('page_', '')) : 0;
        const pageItems = trashPages[pageIdx] ?? [];
        const hasMore = pageIdx + 1 < trashPages.length;
        const retention = opts.trashRetentionDays === undefined ? 30 : opts.trashRetentionDays;
        return okResponse({
          items: pageItems,
          has_more: hasMore,
          next_cursor: hasMore ? `page_${pageIdx + 1}` : null,
          ...(retention !== null ? { retention_days: retention } : {}),
        });
      }
      // board / all
      const tagParam = q.tag as string[] | undefined;
      const filtered =
        tagParam && tagParam.length > 0
          ? filterTasksByTagsOr(boardTasks, tagParam)
          : boardTasks;
      return okResponse({ items: filtered, has_more: false, next_cursor: null });
    }
    throw new Error(`Unexpected GET ${route}`);
  });

  const postMock = jest.fn(async (
    route: string,
    req?: {
      params?: {
        path?: { id?: string };
        query?: Record<string, unknown>;
        header?: Record<string, string>;
      };
      body?: Record<string, unknown>;
    },
  ) => {
    calls.push({ method: 'POST', route, params: req?.params, body: req?.body });
    const id = req?.params?.path?.id ?? '';
    const existing =
      [...boardTasks, ...todayTasks, ...upcomingTasks, ...archivePages.flat(), ...trashPages.flat()].find(
        (t) => t.id === id,
      ) ?? makeTask({ id });

    if (route === '/api/v1/tasks/{id}/complete') {
      return okResponse({
        ...existing,
        previous_column_id: existing.column_id,
        column_id: 'col_done',
        completed_at: '2026-12-20T12:00:00Z',
        cascaded_subtask_ids: ['sub_auto_1'],
      });
    }
    if (route === '/api/v1/tasks/{id}/uncomplete') {
      return okResponse({
        ...existing,
        column_id: existing.previous_column_id ?? 'col_inbox',
        completed_at: undefined,
      });
    }
    if (route === '/api/v1/tasks/{id}/snooze') {
      return okResponse({
        ...existing,
        due_date: String(req?.body?.due_date ?? '2026-12-21'),
        ...(req?.body?.due_time ? { due_time: String(req.body.due_time) } : {}),
      });
    }
    if (route === '/api/v1/tasks/{id}/show-now') {
      return okResponse({
        ...existing,
        start_date: undefined,
        return_date: undefined,
        completed_at: undefined,
      });
    }
    if (route === '/api/v1/tasks/{id}/unarchive') {
      return okResponse({ ...existing, archived_at: undefined });
    }
    if (route === '/api/v1/tasks/{id}/restore') {
      // Simulate real server behavior: a stale pre-delete If-Match ETag is rejected with 412!
      if (req?.params?.header?.['If-Match'] && req.params.header['If-Match'] === existing.etag && existing.deleted_at === undefined) {
        return {
          data: undefined,
          error: { title: 'Precondition Failed', status: 412 },
          response: new Response(JSON.stringify({ title: 'Precondition Failed', status: 412 }), {
            status: 412,
            headers: { 'Content-Type': 'application/json' },
          }),
        };
      }
      return okResponse({ ...existing, deleted_at: undefined });
    }
    if (route === '/api/v1/tasks/trash/empty') {
      return okResponse({ deleted_count: trashPages.flat().length });
    }
    throw new Error(`Unexpected POST ${route}`);
  });

  const deleteMock = jest.fn(async (route: string, req?: { params?: { path?: { id?: string } } }) => {
    calls.push({ method: 'DELETE', route, params: req?.params });
    return {
      data: undefined,
      response: new Response(null, { status: 204 }),
    };
  });

  const apiClient = {
    GET: getMock,
    POST: postMock,
    DELETE: deleteMock,
  } as unknown as OutpostApiClient;

  return { apiClient, calls, getMock, postMock, deleteMock };
}

async function renderTasksScreen(
  props: React.ComponentProps<typeof TasksScreen>,
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly surface?: SurfaceStyle;
    readonly mode?: ResolvedColorMode;
    readonly queryClient?: QueryClient;
    readonly withShell?: boolean;
  } = {},
) {
  const width = options.width ?? 390;
  const height = options.height ?? 844;
  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });
  const queryClient =
    options.queryClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
  const content = options.withShell === false ? (
    <TasksScreen {...props} />
  ) : (
    <AppShell activeRoute="tasks" onNavigate={jest.fn()}>
      <TasksScreen {...props} />
    </AppShell>
  );

  const view = await render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width, height },
        insets: { top: 20, right: 0, bottom: 20, left: 0 },
      }}
    >
      <QueryClientProvider client={queryClient}>
        <ThemeProvider
          initialPaletteId="graphite"
          initialMode={options.mode ?? 'light'}
        >
          {content}
          <ToastHost />
        </ThemeProvider>
      </QueryClientProvider>
    </SafeAreaProvider>,
  );

  return { view, queryClient };
}

describe('Tasks Slice 5: Full TasksScreen integration, views, swipes, offline, midnight rollover & 3 Surface styles', () => {
  let tempDir: string;
  let cacheStore: CacheStore;
  let durableStore: DurableStore;
  let stagingStore: DurableWave2StagingStore;
  let queueEngine: PendingChangesEngine;

  beforeEach(async () => {
    resetToastStore();
    resetTasksListPreferences();
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-tasks-screen-'));
    const driver = createNodeSqliteDriver();
    const openedCache = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver,
    });
    cacheStore = openedCache.store;
    durableStore = await openDurableDatabase({
      dbPath: path.join(tempDir, 'durable.db'),
      driver,
    });
    stagingStore = createDurableWave2StagingStore({ durableStore });
    const registry = createPendingChangesRegistry();
    registerTaskReplayRules(registry, { stagingStore, durableStore });
    queueEngine = createPendingChangesEngine({
      instanceUrl: 'https://demo.outpost.test',
      durableStore,
      registry,
      authSession: {
        state: { status: 'signed_out', reason: 'initial' },
        getAccessToken: async () => null,
        refreshSession: async () => ({ status: 'transient_error', error: new Error('offline') }),
        signOut: async () => undefined,
      },
    });
  });

  afterEach(async () => {
    await queueEngine?.stop();
    await cacheStore?.close();
    await durableStore?.close();
    await rm(tempDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('renders live virtualized SectionList grouped by Stage (Done collapsed), hydrates FTS5, persists grouping/sorting, and supports swipe Complete+Undo & Snooze/Delete', async () => {
    const inboxTask = makeTask({
      id: 'tsk_1',
      ref: 'T-01',
      column_id: 'col_inbox',
      title: 'Draft quarterly roadmap',
      priority: 'high',
      due_date: '2026-12-20',
      due_time: '11:00',
      tags: ['planning'],
    });
    const doneTask = makeTask({
      id: 'tsk_2',
      ref: 'T-02',
      column_id: 'col_done',
      title: 'Finished kickoff',
      completed_at: '2026-12-19T14:00:00Z',
    });

    const mockApi = createMockTasksApi({
      boardTasks: [inboxTask, doneTask],
      tags: [{ path: 'planning', count: 1 }],
    });
    const textFiles = createMemoryTextFileStore();
    const prefsStore = createTasksListPreferencesStore(
      {
        persistentScopeDir: '/tmp/scope-device',
        scope: {
          instanceUrl: 'https://demo.outpost.test',
          userId: 'usr_1',
          instanceKey: 'inst_1',
          userKey: 'usr_1',
        },
      },
      textFiles,
    );
    const onPressNewTask = jest.fn();
    const onSelectTask = jest.fn();

    const sectionListRenderSpy = jest.spyOn(SectionList.prototype, 'render');

    const { view } = await renderTasksScreen(
      {
        apiClient: mockApi.apiClient,
        cacheStore,
        preferencesStore: prefsStore,
        timezone: 'UTC',
        now: () => new Date('2026-12-20T10:00:00Z'),
        onPressNewTask,
        onSelectTask,
      },
      { width: 390, height: 844 },
    );

    await waitFor(() => {
      expect(screen.getByTestId('task-list-row-tsk_1')).toBeTruthy();
    });

    // Virtualized SectionList (zero eager ScrollView row maps).
    expect(sectionListRenderSpy).toHaveBeenCalled();
    expect(screen.getByTestId('tasks-list-view')).toBeTruthy();

    // Done Stage is collapsed by default; tapping its header reveals tsk_2.
    expect(screen.queryByTestId('task-list-row-tsk_2')).toBeNull();
    await fireEvent.press(screen.getByTestId('tasks-section-header-col_done'));
    expect(screen.getByTestId('task-list-row-tsk_2')).toBeTruthy();

    // FTS5 cache hydrated automatically on query fetch.
    const hits = await searchTasksOffline(cacheStore, 'roadmap');
    expect(hits.map((h) => h.taskId)).toContain('tsk_1');

    // Extension seams: tap row -> onSelectTask; tap + New -> onPressNewTask.
    await fireEvent.press(screen.getByTestId('task-list-row-tsk_1'));
    expect(onSelectTask).toHaveBeenCalledWith(expect.objectContaining({ id: 'tsk_1' }));
    await fireEvent.press(screen.getByTestId('tasks-header-new-button'));
    expect(onPressNewTask).toHaveBeenCalled();

    // Swipe right completes task -> shows global Undo toast -> tapping Undo uncompletes.
    await simulatePan('task-row-pan-tsk_1', {
      beginX: 120,
      updates: [{ translationX: 280, velocityX: 400 }],
      end: { translationX: 280, velocityX: 400 },
    });
    await waitFor(() => {
      expect(screen.getByText('Completed "Draft quarterly roadmap"')).toBeTruthy();
    });
    expect(mockApi.postMock).toHaveBeenCalledWith(
      '/api/v1/tasks/{id}/complete',
      expect.anything(),
    );
    await fireEvent.press(screen.getByLabelText('Undo'));
    await waitFor(() => {
      expect(mockApi.postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/uncomplete',
        expect.anything(),
      );
    });

    // Swipe left reveals Snooze -> opens preset sheet -> choose Tomorrow -> calls /snooze.
    await simulatePan('task-row-pan-tsk_1', {
      beginX: 300,
      updates: [{ translationX: -120, velocityX: -300 }],
      end: { translationX: -120, velocityX: -300 },
    });
    await fireEvent.press(screen.getByTestId('task-swipe-snooze-tsk_1'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-snooze-sheet')).toBeTruthy();
    });
    expect(screen.getByTestId('tasks-snooze-preset-later_today')).toBeTruthy();
    expect(screen.getByTestId('tasks-snooze-preset-tomorrow')).toBeTruthy();
    expect(screen.getByTestId('tasks-snooze-preset-next_week')).toBeTruthy();
    expect(screen.getByTestId('tasks-snooze-preset-custom')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('tasks-snooze-preset-tomorrow'));
    await waitFor(() => {
      expect(mockApi.postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/snooze',
        expect.objectContaining({
          params: expect.objectContaining({
            query: { timezone: 'UTC' },
          }),
          body: { due_date: '2026-12-21' },
        }),
      );
    });

    // Swipe left -> Delete calls DELETE /api/v1/tasks/{id} -> unified Trash toast + Undo restores WITHOUT stale pre-delete If-Match!
    await simulatePan('task-row-pan-tsk_1', {
      beginX: 300,
      updates: [{ translationX: -120, velocityX: -300 }],
      end: { translationX: -120, velocityX: -300 },
    });
    await fireEvent.press(screen.getByTestId('task-swipe-delete-tsk_1'));
    await waitFor(() => {
      expect(mockApi.deleteMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}',
        expect.anything(),
      );
      expect(
        screen.getByLabelText('Moved "Draft quarterly roadmap" to Trash'),
      ).toBeTruthy();
    });
    await fireEvent.press(screen.getByLabelText('Undo'));
    await waitFor(() => {
      expect(mockApi.postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/restore',
        expect.anything(),
      );
    });
    const restoreCall = mockApi.calls.find(
      (c) => c.method === 'POST' && c.route === '/api/v1/tasks/{id}/restore',
    );
    const restoreHeaders = (restoreCall?.params as { header?: Record<string, string> } | undefined)?.header;
    expect(restoreHeaders?.['If-Match']).toBeUndefined();

    // Change Group by -> Priority and Sort by -> Due date; verify persisted per device.
    await fireEvent.press(screen.getByTestId('tasks-toolbar-group-trigger'));
    await fireEvent.press(screen.getByTestId('tasks-toolbar-group-option-priority'));
    await fireEvent.press(screen.getByTestId('tasks-toolbar-sort-trigger'));
    await fireEvent.press(screen.getByTestId('tasks-toolbar-sort-option-due'));
    await flushTasksListPreferencesWrites();
    expect(await prefsStore.read()).toEqual({ groupBy: 'priority', sortBy: 'due' });

    await view.unmount();
  });

  it('supports Today (Overdue first + completed-today crossed out + AppState rollover), Upcoming Show now, Archive by month + Unarchive, Trash, and App Drawer #tag OR filter', async () => {
    const overdueTask = makeTask({
      id: 'tsk_od',
      ref: 'T-10',
      title: 'Overdue report',
      due_date: '2026-12-18',
    });
    const todayDone = makeTask({
      id: 'tsk_td_done',
      ref: 'T-11',
      column_id: 'col_done',
      title: 'Finished morning prep',
      due_date: '2026-12-20',
      completed_at: '2026-12-20T07:00:00Z',
    });
    const upcomingTask = makeTask({
      id: 'tsk_up',
      ref: 'T-12',
      title: 'Future kickoff',
      start_date: '2026-12-24',
    });
    const archiveTask = makeTask({
      id: 'tsk_ar',
      ref: 'T-13',
      title: 'Archived retro',
      completed_at: '2026-11-20T10:00:00Z',
      archived_at: '2026-11-21T10:00:00Z',
    });
    const trashTask = makeTask({
      id: 'tsk_tr',
      ref: 'T-14',
      title: 'Trashed idea',
      deleted_at: '2026-12-19T10:00:00Z',
    });
    const taggedA = makeTask({ id: 'tsk_ta', ref: 'T-15', title: 'Alpha work', tags: ['alpha'] });
    const taggedB = makeTask({ id: 'tsk_tb', ref: 'T-16', title: 'Beta ops', tags: ['beta'] });
    const taggedC = makeTask({ id: 'tsk_tc', ref: 'T-17', title: 'Gamma misc', tags: ['gamma'] });

    let currentNow = new Date('2026-12-20T23:59:50Z');
    const appStateListeners: ((state: string) => void)[] = [];
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, handler) => {
      appStateListeners.push(handler as (state: string) => void);
      return { remove: jest.fn() };
    });

    const mockApi = createMockTasksApi({
      boardTasks: [taggedA, taggedB, taggedC],
      todayTasks: [overdueTask, todayDone],
      upcomingTasks: [upcomingTask],
      archivePages: [[archiveTask]],
      trashPages: [[trashTask]],
      tags: [
        { path: 'alpha', count: 3 },
        { path: 'beta', count: 2 },
        { path: 'gamma', count: 1 },
      ],
    });

    await renderTasksScreen(
      {
        apiClient: mockApi.apiClient,
        cacheStore,
        timezone: 'UTC',
        now: () => currentNow,
        initialView: 'today',
        initialDisplayMode: 'list',
      },
      { width: 1024, height: 768 },
    );

    // Today view: Overdue first, then Today (with completed-today crossed out).
    await waitFor(() => {
      expect(screen.getByTestId('tasks-section-header-overdue')).toBeTruthy();
      expect(screen.getByTestId('tasks-section-header-today')).toBeTruthy();
    });
    expect(screen.getByTestId('task-list-row-tsk_od')).toBeTruthy();
    expect(screen.getByTestId('task-list-row-tsk_td_done')).toBeTruthy();
    expect(
      screen.getByTestId('task-checkbox-tsk_td_done').props.accessibilityState,
    ).toEqual({ checked: true, disabled: false });

    // AppState resume after midnight triggers day rollover and invalidates ['tasks'].
    const priorGetCount = mockApi.getMock.mock.calls.length;
    currentNow = new Date('2026-12-21T00:05:00Z');
    await act(async () => {
      for (const listener of appStateListeners) {
        listener('active');
      }
    });
    await waitFor(() => {
      expect(mockApi.getMock.mock.calls.length).toBeGreaterThan(priorGetCount);
    });

    // Switch to Upcoming via persistent tablet App Drawer -> tap Show now.
    await fireEvent.press(screen.getByTestId('tasks-drawer-nav-upcoming'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-show-now-tsk_up')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('tasks-show-now-tsk_up'));
    await waitFor(() => {
      expect(mockApi.postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/show-now',
        expect.anything(),
      );
    });

    // Switch to Archive -> grouped by month -> Unarchive.
    await fireEvent.press(screen.getByTestId('tasks-drawer-nav-archive'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-archive-group-2026-11')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('tasks-unarchive-tsk_ar'));
    await waitFor(() => {
      expect(mockApi.postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/unarchive',
        expect.anything(),
      );
    });

    // Switch to Trash -> displays API retention_days and Restore works.
    await fireEvent.press(screen.getByTestId('tasks-drawer-nav-trash'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-trash-restore-tsk_tr')).toBeTruthy();
      expect(screen.getByTestId('tasks-trash-retention-note').props.children).toBe(
        'Items in Trash are permanently deleted after 30 days.',
      );
    });
    await fireEvent.press(screen.getByTestId('tasks-trash-restore-tsk_tr'));
    await waitFor(() => {
      expect(mockApi.postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/restore',
        expect.anything(),
      );
    });

    // Switch to All Tasks and apply OR multi-select #tag filter (alpha + beta -> excludes gamma).
    await fireEvent.press(screen.getByTestId('tasks-drawer-nav-all'));
    await waitFor(() => {
      expect(screen.getByTestId('task-list-row-tsk_tc')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('tasks-drawer-tag-alpha'));
    await fireEvent.press(screen.getByTestId('tasks-drawer-tag-beta'));
    await waitFor(() => {
      expect(screen.getByTestId('task-list-row-tsk_ta')).toBeTruthy();
      expect(screen.getByTestId('task-list-row-tsk_tb')).toBeTruthy();
      expect(screen.queryByTestId('task-list-row-tsk_tc')).toBeNull();
    });
  });

  it('enqueues complete, undo, snooze, and delete via #1117 Pending Changes when offline', async () => {
    const task = makeTask({
      id: 'tsk_off_ui',
      ref: 'T-20',
      title: 'Offline swipe task',
      due_date: '2026-12-20',
      has_recurrence: true,
      completion_count: 3,
      etag: '"off-etag-1"',
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    // Pre-populate cached query data as if previously synced before going offline.
    queryClient.setQueryData(TASKS_QUERY_KEYS.stages('UTC'), [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done' }),
    ]);
    queryClient.setQueryData(TASKS_QUERY_KEYS.list('all', 'UTC', []), [task]);

    await renderTasksScreen(
      {
        apiClient: null,
        queueEngine,
        stagingStore,
        isOffline: true,
        timezone: 'UTC',
        now: () => new Date('2026-12-20T10:00:00Z'),
      },
      { width: 390, height: 844, queryClient },
    );

    expect(screen.getByTestId('task-list-row-tsk_off_ui')).toBeTruthy();

    // Complete via checkbox while offline -> queues TASK_COMPLETE and shows global Undo toast.
    await fireEvent.press(screen.getByTestId('task-checkbox-tsk_off_ui'));
    await waitFor(() => {
      expect(screen.getByText('Completed "Offline swipe task" · Offline')).toBeTruthy();
    });
    // Undo while offline -> queues TASK_UNCOMPLETE and restores row to Inbox.
    await fireEvent.press(screen.getByLabelText('Undo'));
    await waitFor(() => {
      expect(screen.getByTestId('task-list-row-tsk_off_ui')).toBeTruthy();
    });

    // Swipe left -> Snooze -> Tomorrow -> queues TASK_SNOOZE.
    await simulatePan('task-row-pan-tsk_off_ui', {
      beginX: 300,
      updates: [{ translationX: -120, velocityX: -300 }],
      end: { translationX: -120, velocityX: -300 },
    });
    await fireEvent.press(screen.getByTestId('task-swipe-snooze-tsk_off_ui'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-snooze-preset-tomorrow')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('tasks-snooze-preset-tomorrow'));

    // Swipe left -> Delete while offline -> shows "Moved ... to Trash · Offline" + Undo cancels queued delete by ID and restores row!
    await simulatePan('task-row-pan-tsk_off_ui', {
      beginX: 300,
      updates: [{ translationX: -120, velocityX: -300 }],
      end: { translationX: -120, velocityX: -300 },
    });
    await fireEvent.press(screen.getByTestId('task-swipe-delete-tsk_off_ui'));
    await waitFor(() => {
      expect(
        screen.getByLabelText('Moved "Offline swipe task" to Trash · Offline'),
      ).toBeTruthy();
      expect(screen.queryByTestId('task-list-row-tsk_off_ui')).toBeNull();
    });
    await fireEvent.press(screen.getByLabelText('Undo'));
    await waitFor(() => {
      expect(screen.getByTestId('task-list-row-tsk_off_ui')).toBeTruthy();
    });

    const snap = await queueEngine.refreshSnapshot();
    expect(snap.items.map((item) => item.action)).toEqual([
      TASK_PENDING_ACTIONS.TASK_COMPLETE,
      TASK_PENDING_ACTIONS.TASK_UNCOMPLETE,
      TASK_PENDING_ACTIONS.TASK_SNOOZE,
    ]);
    // Verify offline recurring complete Undo carried post-completion count (3 + 1 = 4).
    const uncompleteRecord = snap.items.find(
      (item) => item.action === TASK_PENDING_ACTIONS.TASK_UNCOMPLETE,
    );
    expect(
      (uncompleteRecord?.payload as { expectedCompletionCount?: number } | undefined)
        ?.expectedCompletionCount,
    ).toBe(4);
  });

  it('renders Flat Architectural on tablets and single Phone look on phones in Light & Dark modes, and honors renderBoardView seam', async () => {
    const task = makeTask({
      id: 'tsk_surf',
      ref: 'T-30',
      title: 'Surface parity check',
    });
    const mockApi = createMockTasksApi({ boardTasks: [task] });

    // Tablet Flat Architectural x Light & Dark
    for (const mode of ['light', 'dark'] as const) {
      const tokens = getPaletteTokens('graphite', mode);

      const flatView = await renderTasksScreen(
        { apiClient: mockApi.apiClient, timezone: 'UTC', initialDisplayMode: 'list' },
        { width: 1024, height: 768, mode },
      );
      await waitFor(() => {
        expect(screen.getByTestId('task-list-row-tsk_surf')).toBeTruthy();
      });
      const flatSurface = StyleSheet.flatten(
        screen.getByTestId('tasks-work-surface').props.style,
      );
      const flatRow = StyleSheet.flatten(
        screen.getByTestId('task-list-row-tsk_surf').props.style,
      );
      expect(flatSurface.margin).toBe(0);
      expect(flatSurface.borderRadius).toBe(0);
      expect(flatSurface.shadowOpacity).toBeUndefined();
      expect(flatRow.borderRadius).toBe(0);
      expect(flatRow.backgroundColor).toBe(tokens.colors.bgCanvas);
      await flatView.view.unmount();
    }

    // Phone upright (390x844) & sideways (844x390) always use single Phone look regardless of saved desktop surface.
    for (const [width, height] of [
      [390, 844],
      [844, 390],
    ] as const) {
      const phoneView = await renderTasksScreen(
        { apiClient: mockApi.apiClient, timezone: 'UTC' },
        { width, height, surface: 'inset', mode: 'dark' },
      );
      await waitFor(() => {
        expect(screen.getByTestId('task-list-row-tsk_surf')).toBeTruthy();
      });
      const phoneSurface = StyleSheet.flatten(
        screen.getByTestId('tasks-work-surface').props.style,
      );
      const phoneRow = StyleSheet.flatten(
        screen.getByTestId('task-list-row-tsk_surf').props.style,
      );
      const phoneRoot = StyleSheet.flatten(
        screen.getByTestId('tasks-screen').props.style,
      );
      expect(phoneRoot.paddingRight).toBeUndefined();
      expect(phoneSurface.margin).toBe(0);
      expect(phoneSurface.borderRadius).toBe(0);
      expect(phoneRow.borderRadius).toBe(0);
      expect(phoneRow.paddingHorizontal).toBe(12);
      expect(screen.queryByTestId('tasks-view-switcher')).toBeNull();
      await phoneView.view.unmount();
    }

    // Tablet renderBoardView extension seam (#1123 ready).
    const renderBoardView = jest.fn(() => (
      <Text testID="custom-board-seam">Custom Board Seam</Text>
    ));
    const boardView = await renderTasksScreen(
      { apiClient: mockApi.apiClient, timezone: 'UTC', renderBoardView },
      { width: 1024, height: 768, surface: 'flat', mode: 'light' },
    );
    await waitFor(() => {
      expect(screen.getByTestId('tasks-switch-board')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('tasks-switch-board'));
    expect(screen.getByTestId('custom-board-seam')).toBeTruthy();
    expect(renderBoardView).toHaveBeenCalled();
    await boardView.view.unmount();
  });

  it('#1214 AC1 & AC3: renders Stage header + button targeting that Stage in unified create sheet and avoids double insets.bottom in shell list container', async () => {
    const stages = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' }),
      makeStage({ id: 'col_doing', name: 'In Progress', role: undefined, position: 'a1' }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done', position: 'a2' }),
    ];
    const inboxTask = makeTask({
      id: 'tsk_stage_1',
      ref: 'T-71',
      column_id: 'col_inbox',
      title: 'Triage bug',
    });
    const doingTask = makeTask({
      id: 'tsk_stage_2',
      ref: 'T-72',
      column_id: 'col_doing',
      title: 'Build feature',
    });
    const doneTask = makeTask({
      id: 'tsk_stage_3',
      ref: 'T-73',
      column_id: 'col_done',
      title: 'Already shipped',
      completed_at: '2026-12-19T10:00:00Z',
    });

    const postMock = jest.fn(async (route: string, opts?: { body?: Record<string, unknown> }) => {
      if (route === '/api/v1/tasks') {
        return okResponse(
          makeTask({
            id: 'tsk_new_stage',
            ref: 'T-74',
            title: String(opts?.body?.title ?? ''),
            column_id: String(opts?.body?.column_id ?? 'col_inbox'),
          }),
        );
      }
      return okResponse({});
    });
    const getMock = jest.fn(async (route: string) => {
      if (route === '/api/v1/tasks/columns') return okResponse({ items: stages });
      if (route === '/api/v1/tasks/counts') return okResponse({ today_count: 0, upcoming_count: 0 });
      if (route === '/api/v1/tasks/tags') return okResponse({ items: [] });
      if (route === '/api/v1/me/preferences') return okResponse({ calendar_timezone: 'UTC' });
      if (route === '/api/v1/contacts') return okResponse({ items: [], has_more: false, next_cursor: null });
      if (route === '/api/v1/tasks') {
        return okResponse({ items: [inboxTask, doingTask, doneTask], has_more: false, next_cursor: null });
      }
      return okResponse({ items: [] });
    });
    const apiClient = { GET: getMock, POST: postMock, DELETE: jest.fn() } as unknown as OutpostApiClient;

    const { view } = await renderTasksScreen(
      {
        apiClient,
        timezone: 'UTC',
        now: () => new Date('2026-12-20T10:00:00Z'),
      },
      { width: 390, height: 844, withShell: true },
    );

    await waitFor(() => {
      expect(screen.getByTestId('tasks-stage-section-add-col_inbox')).toBeTruthy();
      expect(screen.getByTestId('tasks-stage-section-add-col_doing')).toBeTruthy();
      expect(screen.getByTestId('tasks-stage-section-add-col_done')).toBeTruthy();
    });

    // Inside AppShell (BottomTabBar consumes bottom safe area), list paddingBottom does NOT double-add insets.bottom (20).
    const shellListContentStyle = StyleSheet.flatten(
      screen.getByTestId('tasks-list-view').props.contentContainerStyle,
    );
    expect(shellListContentStyle.paddingBottom).toBe(32);

    // Tapping + on "In Progress" Stage header opens #1213 unified phone create sheet pre-targeted to col_doing!
    await fireEvent.press(screen.getByTestId('tasks-stage-section-add-col_doing'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-create-sheet')).toBeTruthy();
      expect(screen.getByTestId('tasks-quick-add-input')).toBeTruthy();
    });

    await fireEvent.changeText(
      screen.getByTestId('tasks-quick-add-input'),
      'Stage targeted task',
    );
    await fireEvent.press(screen.getByTestId('tasks-quick-add-submit'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/tasks',
        expect.objectContaining({
          body: expect.objectContaining({
            title: 'Stage targeted task',
            column_id: 'col_doing',
          }),
        }),
      );
    });

    // Tapping + on collapsed Done header opens create sheet without expanding Done section.
    expect(screen.queryByTestId('task-list-row-tsk_stage_3')).toBeNull();
    await fireEvent.press(screen.getByTestId('tasks-stage-section-add-col_done'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-create-sheet')).toBeTruthy();
    });
    expect(screen.queryByTestId('task-list-row-tsk_stage_3')).toBeNull();

    await view.unmount();

    // Standalone (no AppShell BottomTabBar) applies insets.bottom (20) cleanly.
    const standalone = await renderTasksScreen(
      {
        apiClient,
        timezone: 'UTC',
        now: () => new Date('2026-12-20T10:00:00Z'),
      },
      { width: 390, height: 844, withShell: false },
    );
    await waitFor(() => {
      expect(screen.getByTestId('tasks-list-view')).toBeTruthy();
    });
    const standaloneListContentStyle = StyleSheet.flatten(
      screen.getByTestId('tasks-list-view').props.contentContainerStyle,
    );
    expect(standaloneListContentStyle.paddingBottom).toBe(52);
    await standalone.view.unmount();
  });

  it('#1214 AC4: offline delete Undo reads live apiClient/online state in onNeedsServerRestore after reconnect and restores failed swipe delete', async () => {
    const task = makeTask({
      id: 'tsk_live_restore',
      ref: 'T-88',
      column_id: 'col_inbox',
      title: 'Reconnect restore task',
      etag: '"v-live-1"',
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    queryClient.setQueryData(TASKS_QUERY_KEYS.stages('UTC'), [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done' }),
    ]);
    queryClient.setQueryData(TASKS_QUERY_KEYS.list('all', 'UTC', []), [task]);

    const { view } = await renderTasksScreen(
      {
        apiClient: null,
        queueEngine,
        stagingStore,
        isOffline: true,
        timezone: 'UTC',
        now: () => new Date('2026-12-20T10:00:00Z'),
      },
      { width: 390, height: 844, queryClient, withShell: false },
    );

    await waitFor(() => {
      expect(screen.getByTestId('task-list-row-tsk_live_restore')).toBeTruthy();
    });

    // Delete offline -> queues mutation and displays "Moved ... to Trash · Offline" toast.
    await simulatePan('task-row-pan-tsk_live_restore', {
      beginX: 300,
      updates: [{ translationX: -280, velocityX: -500 }],
      end: { translationX: -280, velocityX: -500 },
    });
    await waitFor(() => {
      expect(
        screen.getByLabelText('Moved "Reconnect restore task" to Trash · Offline'),
      ).toBeTruthy();
      expect(screen.queryByTestId('task-list-row-tsk_live_restore')).toBeNull();
    });

    // Simulate queue already having replayed/removed the delete record before user taps Undo,
    // AND the device having reconnected with a live apiClient!
    const snap = await queueEngine.refreshSnapshot();
    expect(snap.items).toHaveLength(1);
    await queueEngine.discardItem(snap.items[0]!.id);

    const liveRestorePost = jest.fn(async (route: string) => {
      if (route === '/api/v1/tasks/{id}/restore') {
        return okResponse(task);
      }
      return okResponse({});
    });
    const liveGetMock = jest.fn(async (route: string) => {
      if (route === '/api/v1/tasks/columns') {
        return okResponse({
          items: [
            makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
            makeStage({ id: 'col_done', name: 'Done', role: 'done' }),
          ],
        });
      }
      if (route === '/api/v1/tasks') {
        return okResponse({ items: [task], has_more: false, next_cursor: null });
      }
      return okResponse({ items: [] });
    });
    const liveApiClient = {
      GET: liveGetMock,
      POST: liveRestorePost,
      DELETE: jest.fn(),
    } as unknown as OutpostApiClient;

    await view.rerender(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 20, right: 0, bottom: 20, left: 0 },
        }}
      >
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <TasksScreen
              apiClient={liveApiClient}
              queueEngine={queueEngine}
              stagingStore={stagingStore}
              isOffline={false}
              timezone="UTC"
              now={() => new Date('2026-12-20T10:00:00Z')}
            />
            <ToastHost />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    // Tapping Undo on the toast created while offline MUST read live apiClient + isOffline=false
    // in onNeedsServerRestore and call POST /api/v1/tasks/{id}/restore!
    await fireEvent.press(screen.getByLabelText('Undo'));
    await waitFor(() => {
      expect(liveRestorePost).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/restore',
        expect.objectContaining({
          params: expect.objectContaining({
            path: { id: 'tsk_live_restore' },
          }),
        }),
      );
    });

    await view.unmount();
  });

  it('#1214 critic #1: swipe-to-complete stays in-place (never permanently collapses) when groupBy is none or when no Done Stage exists', async () => {
    const task = makeTask({
      id: 'tsk_stay_visible',
      ref: 'T-95',
      column_id: 'col_inbox',
      title: 'Visible after complete',
      etag: '"v-vis-1"',
    });

    // Case A: groupBy === 'none' (completed tasks stay in the single flat list)
    setTasksListPreferences({ groupBy: 'none', sortBy: 'manual' });
    let completed = false;
    const postMock = jest.fn(async (route: string) => {
      if (route === '/api/v1/tasks/{id}/complete') {
        completed = true;
        return okResponse({
          ...task,
          completed_at: '2026-12-20T10:00:00Z',
          column_id: 'col_done',
          etag: '"v-vis-2"',
        });
      }
      if (route === '/api/v1/tasks/{id}/uncomplete') {
        completed = false;
        return okResponse({
          ...task,
          completed_at: undefined,
          column_id: 'col_inbox',
          etag: '"v-vis-3"',
        });
      }
      return okResponse({});
    });
    const getMockNone = jest.fn(async (route: string) => {
      if (route === '/api/v1/tasks/columns') {
        return okResponse({
          items: [
            makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
            makeStage({ id: 'col_done', name: 'Done', role: 'done' }),
          ],
        });
      }
      if (route === '/api/v1/tasks') {
        return okResponse({
          items: [
            completed
              ? { ...task, completed_at: '2026-12-20T10:00:00Z', column_id: 'col_done' }
              : task,
          ],
          has_more: false,
          next_cursor: null,
        });
      }
      return okResponse({ items: [] });
    });
    const apiNone = { GET: getMockNone, POST: postMock, DELETE: jest.fn() } as unknown as OutpostApiClient;

    const noneView = await renderTasksScreen(
      { apiClient: apiNone, timezone: 'UTC', now: () => new Date('2026-12-20T10:00:00Z') },
      { width: 390, height: 844, withShell: false },
    );
    await waitFor(() => {
      expect(screen.getByTestId('task-list-row-tsk_stay_visible')).toBeTruthy();
    });

    // Swipe right completes task -> row stays visible AND uncollapsed so a second right swipe immediately reopens it!
    await simulatePan('task-row-pan-tsk_stay_visible', {
      beginX: 120,
      updates: [{ translationX: 280, velocityX: 400 }],
      end: { translationX: 280, velocityX: 400 },
    });
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith('/api/v1/tasks/{id}/complete', expect.anything());
    });
    expect(screen.getByTestId('task-list-row-tsk_stay_visible')).toBeTruthy();

    await simulatePan('task-row-pan-tsk_stay_visible', {
      beginX: 120,
      updates: [{ translationX: 280, velocityX: 400 }],
      end: { translationX: 280, velocityX: 400 },
    });
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith('/api/v1/tasks/{id}/uncomplete', expect.anything());
    });
    await noneView.view.unmount();

    // Case B: groupBy === 'stage' with NO Done Stage present -> task stays in Inbox, never permanently collapsed
    setTasksListPreferences({ groupBy: 'stage', sortBy: 'manual' });
    postMock.mockClear();
    completed = false;
    const getMockNoDone = jest.fn(async (route: string) => {
      if (route === '/api/v1/tasks/columns') {
        return okResponse({
          items: [makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' })],
        });
      }
      if (route === '/api/v1/tasks') {
        return okResponse({
          items: [
            completed ? { ...task, completed_at: '2026-12-20T10:00:00Z' } : task,
          ],
          has_more: false,
          next_cursor: null,
        });
      }
      return okResponse({ items: [] });
    });
    const apiNoDone = {
      GET: getMockNoDone,
      POST: jest.fn(async (route: string) => {
        if (route === '/api/v1/tasks/{id}/complete') {
          completed = true;
          return okResponse({ ...task, completed_at: '2026-12-20T10:00:00Z' });
        }
        if (route === '/api/v1/tasks/{id}/uncomplete') {
          completed = false;
          return okResponse({ ...task, completed_at: undefined });
        }
        return okResponse({});
      }),
      DELETE: jest.fn(),
    } as unknown as OutpostApiClient;

    const noDoneView = await renderTasksScreen(
      { apiClient: apiNoDone, timezone: 'UTC', now: () => new Date('2026-12-20T10:00:00Z') },
      { width: 390, height: 844, withShell: false },
    );
    await waitFor(() => {
      expect(screen.getByTestId('task-list-row-tsk_stay_visible')).toBeTruthy();
    });

    await simulatePan('task-row-pan-tsk_stay_visible', {
      beginX: 120,
      updates: [{ translationX: 280, velocityX: 400 }],
      end: { translationX: 280, velocityX: 400 },
    });
    await waitFor(() => {
      expect(apiNoDone.POST).toHaveBeenCalledWith('/api/v1/tasks/{id}/complete', expect.anything());
    });
    await simulatePan('task-row-pan-tsk_stay_visible', {
      beginX: 120,
      updates: [{ translationX: 280, velocityX: 400 }],
      end: { translationX: 280, velocityX: 400 },
    });
    await waitFor(() => {
      expect(apiNoDone.POST).toHaveBeenCalledWith('/api/v1/tasks/{id}/uncomplete', expect.anything());
    });
    await noDoneView.view.unmount();
  });

  it('TasksScreen Trash view renders API retention_days and falls back to 30 days on older Instances', async () => {
    const trashedTask = makeTask({
      id: 'tsk_tr_screen_ret',
      ref: 'T-77',
      title: 'Trashed screen retention task',
      deleted_at: '2026-12-18T10:00:00Z',
    });

    // 1. Custom retention_days from API (e.g. 45) propagates through fetchPagedTasksPage -> TasksScreen -> TasksTrashView.
    const customApi = createMockTasksApi({
      trashPages: [[trashedTask]],
      trashRetentionDays: 45,
    });
    const customRendered = await renderTasksScreen(
      {
        apiClient: customApi.apiClient,
        timezone: 'UTC',
        now: () => new Date('2026-12-20T10:00:00Z'),
      },
      { width: 1024, height: 768 },
    );
    await fireEvent.press(screen.getByTestId('tasks-drawer-nav-trash'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-trash-row-tsk_tr_screen_ret')).toBeTruthy();
      expect(screen.getByTestId('tasks-trash-retention-note').props.children).toBe(
        'Items in Trash are permanently deleted after 45 days.',
      );
    });
    await customRendered.view.unmount();

    // 2. Older Instance omitting retention_days falls back safely to 30 days (ADR-0037).
    const legacyApi = createMockTasksApi({
      trashPages: [[trashedTask]],
      trashRetentionDays: null,
    });
    const legacyRendered = await renderTasksScreen(
      {
        apiClient: legacyApi.apiClient,
        timezone: 'UTC',
        now: () => new Date('2026-12-20T10:00:00Z'),
      },
      { width: 1024, height: 768 },
    );
    await fireEvent.press(screen.getByTestId('tasks-drawer-nav-trash'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-trash-row-tsk_tr_screen_ret')).toBeTruthy();
      expect(screen.getByTestId('tasks-trash-retention-note').props.children).toBe(
        'Items in Trash are permanently deleted after 30 days.',
      );
    });
    await legacyRendered.view.unmount();
  });
});
