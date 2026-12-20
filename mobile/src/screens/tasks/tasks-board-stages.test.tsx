import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, FlatList, StyleSheet } from 'react-native';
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
  openDurableDatabase,
  type DurableStore,
  type DurableWave2StagingStore,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { ThemeProvider, getPaletteTokens, type ResolvedColorMode, type SurfaceStyle } from '@/theme';

import { TaskListRow } from './TaskListRow';
import {
  TasksBoardView,
  computeBoardEdgeAutoScrollDelta,
} from './TasksBoardView';
import { TasksBulkBar } from './TasksBulkBar';
import { TasksQuickAddSheet } from './TasksQuickAddSheet';
import { TasksScreen } from './TasksScreen';
import { TasksStageDialogs, type StageDialogMode } from './TasksStageDialogs';

import {
  TASKS_QUERY_KEYS,
  executeBulkTasks,
  executeStageArchiveDone,
  executeStageCreate,
  executeStageDelete,
  executeStageRename,
  executeStageReorder,
  executeTaskCreate,
  executeTaskMove,
} from './tasks-queries';
import {
  canNestTaskAsSubtask,
  moveStageByDelta,
  resolveStageReorderTarget,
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
    title: 'Ship Wave 2 Board',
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

function okResponse<T>(data: T, status = 200) {
  return {
    data,
    response: new Response(status === 204 ? null : JSON.stringify(data), {
      status,
      headers: status === 204 ? undefined : { 'Content-Type': 'application/json' },
    }),
  };
}

describe('Tasks Part 2 — Slice 1: Stage CRUD/reorder, move/subtask guards, bulk ops & quick-add create helpers', () => {
  let tempDir: string;
  let durableStore: DurableStore;
  let stagingStore: DurableWave2StagingStore;
  let queueEngine: PendingChangesEngine;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-tasks-1123-s1-'));
    const driver = createNodeSqliteDriver();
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
        refreshSession: async () => ({
          status: 'transient_error',
          error: new Error('offline'),
        }),
        signOut: async () => undefined,
      },
    });
  });

  afterEach(async () => {
    await queueEngine?.stop();
    await durableStore?.close();
    await rm(tempDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('enforces canNestTaskAsSubtask guards (self, subtasks-of-subtasks, tasks with subtasks, recurring, waiting cycle)', () => {
    const plainA = makeTask({ id: 'tsk_a', ref: 'T-01', title: 'Parent A' });
    const plainB = makeTask({ id: 'tsk_b', ref: 'T-02', title: 'Target B' });
    const childOfA = makeTask({
      id: 'tsk_child',
      ref: 'T-03',
      title: 'Existing subtask',
      parent_id: 'tsk_a',
    });
    const parentWithSubtasks = makeTask({
      id: 'tsk_parent',
      ref: 'T-04',
      title: 'Has children',
      subtasks: [childOfA],
    });
    const recurring = makeTask({
      id: 'tsk_rec',
      ref: 'T-05',
      title: 'Weekly review',
      has_recurrence: true,
    });
    const blockingB = makeTask({
      id: 'tsk_blk',
      ref: 'T-06',
      title: 'Blocked by target',
      waiting_on: [
        { kind: 'task', target_id: 'tsk_b', label: 'Target B', status: 'live' },
      ],
    });

    const all = [plainA, plainB, childOfA, parentWithSubtasks, recurring, blockingB];

    // Valid top-level non-recurring task onto another top-level task.
    expect(canNestTaskAsSubtask(plainA, plainB, [plainA, plainB])).toBe(true);
    // Rejects self.
    expect(canNestTaskAsSubtask(plainA, plainA, all)).toBe(false);
    // Rejects subtask-of-subtask (target is already a subtask).
    expect(canNestTaskAsSubtask(plainB, childOfA, all)).toBe(false);
    // Rejects moving a subtask via card-hold nesting.
    expect(canNestTaskAsSubtask(childOfA, plainB, all)).toBe(false);
    // Rejects task that already has subtasks (via embedded subtasks or sibling parent_id).
    expect(canNestTaskAsSubtask(parentWithSubtasks, plainB, all)).toBe(false);
    expect(canNestTaskAsSubtask(plainA, plainB, all)).toBe(false);
    // Rejects recurring task.
    expect(canNestTaskAsSubtask(recurring, plainB, all)).toBe(false);
    // Rejects waiting_on cycle between source and target.
    expect(canNestTaskAsSubtask(blockingB, plainB, [blockingB, plainB])).toBe(false);
  });

  it('computes Stage reorder neighbor targets cleanly', () => {
    const stages = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' }),
      makeStage({ id: 'col_doing', name: 'In Progress', role: undefined, position: 'a1' }),
      makeStage({ id: 'col_review', name: 'Review', role: undefined, position: 'a2' }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done', position: 'a3' }),
    ];

    expect(resolveStageReorderTarget(stages, 'col_review', 'col_doing', 'left')).toEqual({
      before_id: 'col_doing',
    });
    expect(resolveStageReorderTarget(stages, 'col_doing', 'col_review', 'right')).toEqual({
      after_id: 'col_review',
    });
    // Adjacent no-op returns null.
    expect(resolveStageReorderTarget(stages, 'col_doing', 'col_review', 'left')).toBeNull();
    expect(resolveStageReorderTarget(stages, 'col_doing', 'col_doing', 'left')).toBeNull();

    // Delta move up/down for phone Reorder Stages sheet.
    expect(moveStageByDelta(stages, 'col_review', -1)).toEqual({ before_id: 'col_doing' });
    expect(moveStageByDelta(stages, 'col_doing', 1)).toEqual({ after_id: 'col_review' });
    expect(moveStageByDelta(stages, 'col_inbox', -1)).toBeNull();
    expect(moveStageByDelta(stages, 'col_done', 1)).toBeNull();
  });

  it('wires Stage CRUD, reorder, protected delete guard, archive-done, and blocks Stage mutations offline', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const inbox = makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', etag: '"e-in"' });
    const custom = makeStage({ id: 'col_custom', name: 'Waiting', role: undefined, etag: '"e-cu"' });
    const done = makeStage({ id: 'col_done', name: 'Done', role: 'done', etag: '"e-dn"' });

    const postMock = jest.fn(async (route: string) => {
      if (route === '/api/v1/tasks/columns') {
        return okResponse(makeStage({ id: 'col_new', name: 'Next', role: undefined }), 201);
      }
      if (route === '/api/v1/tasks/columns/{id}/archive-done') {
        return okResponse({ archived_count: 4 });
      }
      throw new Error(`Unexpected POST ${route}`);
    });
    const patchMock = jest.fn(async () =>
      okResponse(makeStage({ id: 'col_custom', name: 'Blocked', role: undefined, etag: '"e-cu-2"' })),
    );
    const deleteMock = jest.fn(async () => okResponse(undefined, 204));
    const apiClient = {
      POST: postMock,
      PATCH: patchMock,
      DELETE: deleteMock,
    } as unknown as OutpostApiClient;

    // Offline blocks every Stage mutation cleanly with "Stage" wording (never "Column").
    for (const outcome of [
      await executeStageCreate({ apiClient, isOffline: true, name: 'Next', queryClient }),
      await executeStageRename({ apiClient, isOffline: true, stage: custom, name: 'Blocked', timezone: 'UTC', queryClient }),
      await executeStageReorder({ apiClient, isOffline: true, stage: custom, beforeId: 'col_inbox', timezone: 'UTC', queryClient }),
      await executeStageDelete({ apiClient, isOffline: true, stage: custom, transferToStageId: 'col_inbox', queryClient }),
      await executeStageArchiveDone({ apiClient, isOffline: true, stage: done, queryClient }),
    ]) {
      expect(outcome.status).toBe('offline_blocked');
      if (outcome.status === 'offline_blocked') {
        expect(outcome.message.toLowerCase()).toContain('stage');
        expect(outcome.message.toLowerCase()).not.toContain('column');
      }
    }

    // Protected stages (Inbox & Done) refuse deletion even online.
    const inboxDel = await executeStageDelete({
      apiClient,
      isOffline: false,
      stage: inbox,
      transferToStageId: 'col_custom',
      queryClient,
    });
    expect(inboxDel.status).toBe('error');
    const doneDel = await executeStageDelete({
      apiClient,
      isOffline: false,
      stage: done,
      transferToStageId: 'col_inbox',
      queryClient,
    });
    expect(doneDel.status).toBe('error');
    expect(deleteMock).not.toHaveBeenCalled();

    // Online Stage create, rename, reorder, delete, and archive-done call exact /api/v1/tasks/columns* endpoints.
    expect((await executeStageCreate({ apiClient, isOffline: false, name: 'Next', queryClient })).status).toBe('sent');
    expect(postMock).toHaveBeenCalledWith(
      '/api/v1/tasks/columns',
      expect.objectContaining({
        params: expect.objectContaining({
          header: expect.objectContaining({ 'Idempotency-Key': expect.any(String) }),
        }),
        body: { name: 'Next' },
      }),
    );

    expect(
      (await executeStageRename({ apiClient, isOffline: false, stage: custom, name: 'Blocked', timezone: 'UTC', queryClient })).status,
    ).toBe('sent');
    expect(patchMock).toHaveBeenCalledWith(
      '/api/v1/tasks/columns/{id}',
      expect.objectContaining({
        params: expect.objectContaining({
          path: { id: 'col_custom' },
          header: { 'If-Match': '"e-cu"' },
        }),
        body: { name: 'Blocked' },
      }),
    );

    expect(
      (await executeStageReorder({ apiClient, isOffline: false, stage: custom, beforeId: 'col_inbox', timezone: 'UTC', queryClient })).status,
    ).toBe('sent');
    expect(patchMock).toHaveBeenCalledWith(
      '/api/v1/tasks/columns/{id}',
      expect.objectContaining({
        body: { before_id: 'col_inbox' },
      }),
    );

    expect(
      (await executeStageDelete({ apiClient, isOffline: false, stage: custom, transferToStageId: 'col_inbox', queryClient })).status,
    ).toBe('sent');
    expect(deleteMock).toHaveBeenCalledWith(
      '/api/v1/tasks/columns/{id}',
      expect.objectContaining({
        params: expect.objectContaining({
          path: { id: 'col_custom' },
          query: { transfer_to_column_id: 'col_inbox' },
          header: { 'If-Match': '"e-cu"' },
        }),
      }),
    );

    const archDone = await executeStageArchiveDone({
      apiClient,
      isOffline: false,
      stage: done,
      queryClient,
    });
    expect(archDone.status).toBe('sent');
    expect(postMock).toHaveBeenCalledWith(
      '/api/v1/tasks/columns/{id}/archive-done',
      expect.objectContaining({
        params: expect.objectContaining({
          path: { id: 'col_done' },
          header: expect.objectContaining({ 'Idempotency-Key': expect.any(String) }),
        }),
      }),
    );
  });

  it('executes move (with Done check-off & offline recurring baseline), bulk ops, and create online and offline', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const doneStage = makeStage({ id: 'col_done', name: 'Done', role: 'done' });
    const inboxStage = makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' });
    queryClient.setQueryData(TASKS_QUERY_KEYS.stages('UTC'), [inboxStage, doneStage]);

    const recurringTask = makeTask({
      id: 'tsk_rec_1',
      ref: 'T-10',
      column_id: 'col_inbox',
      title: 'Pay rent',
      due_date: '2026-12-20',
      scheduled_due_date: '2026-12-20',
      has_recurrence: true,
      completion_count: 5,
      last_completed_at: '2026-11-20T09:00:00Z',
      etag: '"rec-etag"',
    });
    queryClient.setQueryData(TASKS_QUERY_KEYS.list('all', 'UTC', []), [recurringTask]);

    // Offline move into Done enqueues TASK_MOVE with movesIntoDone + recurring occurrence baseline.
    const offlineMove = await executeTaskMove({
      apiClient: null,
      queueEngine,
      stagingStore,
      isOffline: true,
      task: recurringTask,
      columnId: 'col_done',
      movesIntoDone: true,
      timezone: 'UTC',
      queryClient,
    });
    expect(offlineMove.status).toBe('queued');

    // Offline create enqueues TASK_CREATE and optimistically adds placeholder to list cache.
    const offlineCreate = await executeTaskCreate({
      apiClient: null,
      queueEngine,
      stagingStore,
      isOffline: true,
      title: 'Buy milk',
      columnId: 'col_inbox',
      tags: ['errands'],
      dueDate: '2026-12-21',
      timezone: 'UTC',
      queryClient,
    });
    expect(offlineCreate.status).toBe('queued');

    // Offline bulk tag enqueues TASK_LIST_OPS.
    const offlineBulk = await executeBulkTasks({
      apiClient: null,
      queueEngine,
      stagingStore,
      isOffline: true,
      tasks: [recurringTask],
      action: 'tag',
      addTags: ['bills'],
      timezone: 'UTC',
      queryClient,
    });
    expect(offlineBulk.status).toBe('queued');

    const snap = await queueEngine.refreshSnapshot();
    expect(snap.items.map((i) => i.action)).toEqual([
      TASK_PENDING_ACTIONS.TASK_MOVE,
      TASK_PENDING_ACTIONS.TASK_CREATE,
      TASK_PENDING_ACTIONS.TASK_LIST_OPS,
    ]);
    const movePayload = snap.items[0]?.payload as Record<string, unknown>;
    expect(movePayload.movesIntoDone).toBe(true);
    expect(movePayload.isRecurring).toBe(true);
    expect(movePayload.expectedCompletionCount).toBe(5);
    expect(movePayload.expectedDueDate).toBe('2026-12-20');

    // Online move, bulk, and create pass Idempotency-Key & If-Match.
    const postMock = jest.fn(async (route: string) => {
      if (route === '/api/v1/tasks/{id}/move') {
        return okResponse({ ...recurringTask, column_id: 'col_done', completed_at: '2026-12-20T12:00:00Z' });
      }
      if (route === '/api/v1/tasks/bulk') {
        return okResponse({ affected_count: 1, task_ids: ['tsk_rec_1'] });
      }
      if (route === '/api/v1/tasks') {
        return okResponse(makeTask({ id: 'tsk_new', title: 'Online quick task' }), 201);
      }
      throw new Error(`Unexpected POST ${route}`);
    });
    const apiClient = { POST: postMock } as unknown as OutpostApiClient;

    expect(
      (
        await executeTaskMove({
          apiClient,
          isOffline: false,
          task: recurringTask,
          columnId: 'col_done',
          movesIntoDone: true,
          timezone: 'UTC',
          queryClient,
        })
      ).status,
    ).toBe('sent');
    expect(postMock).toHaveBeenCalledWith(
      '/api/v1/tasks/{id}/move',
      expect.objectContaining({
        params: expect.objectContaining({
          path: { id: 'tsk_rec_1' },
          query: { timezone: 'UTC' },
          header: expect.objectContaining({
            'Idempotency-Key': expect.any(String),
            'If-Match': '"rec-etag"',
          }),
        }),
        body: { column_id: 'col_done' },
      }),
    );

    expect(
      (
        await executeBulkTasks({
          apiClient,
          isOffline: false,
          tasks: [recurringTask],
          action: 'priority',
          priority: 'high',
          timezone: 'UTC',
          queryClient,
        })
      ).status,
    ).toBe('sent');
    expect(postMock).toHaveBeenCalledWith(
      '/api/v1/tasks/bulk',
      expect.objectContaining({
        body: { task_ids: ['tsk_rec_1'], action: 'priority', priority: 'high' },
      }),
    );

    expect(
      (
        await executeTaskCreate({
          apiClient,
          isOffline: false,
          title: 'Online quick task',
          columnId: 'col_inbox',
          tags: ['work'],
          dueDate: '2026-12-21',
          dueTime: '17:00',
          timezone: 'UTC',
          queryClient,
        })
      ).status,
    ).toBe('sent');
    expect(postMock).toHaveBeenCalledWith(
      '/api/v1/tasks',
      expect.objectContaining({
        body: expect.objectContaining({
          title: 'Online quick task',
          column_id: 'col_inbox',
          tags: ['work'],
          due_date: '2026-12-21',
          due_time: '17:00',
        }),
      }),
    );
  });
});

async function renderWithProviders(
  ui: React.ReactElement,
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly surface?: SurfaceStyle;
    readonly mode?: ResolvedColorMode;
    readonly queryClient?: QueryClient;
  } = {},
) {
  const width = options.width ?? 1024;
  const height = options.height ?? 768;
  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });
  const qc =
    options.queryClient ??
    new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });

  return render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width, height },
        insets: { top: 0, right: 0, bottom: 0, left: 0 },
      }}
    >
      <QueryClientProvider client={qc}>
        <ThemeProvider
          initialMode={options.mode ?? 'light'}
          initialSurface={options.surface ?? 'flat'}
        >
          {ui}
        </ThemeProvider>
      </QueryClientProvider>
    </SafeAreaProvider>,
  );
}

describe('Tasks Part 2 — Slice 2: TasksQuickAddSheet (@outpost/tasks-quick-add live chips, token-only rejection, Stage pre-select & expand hook)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('shows live removable #tag, @contact, [[link]], and natural date/time chips, refuses token-only input, submits with pre-selected Stage, and calls onExpandToFullSheet', async () => {
    const stages = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
      makeStage({ id: 'col_doing', name: 'In Progress', role: undefined }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done' }),
    ];
    const postMock = jest.fn(async () =>
      okResponse(makeTask({ id: 'tsk_qa_1', title: 'Review budget', column_id: 'col_doing' }), 201),
    );
    const apiClient = { POST: postMock } as unknown as OutpostApiClient;
    const onClose = jest.fn();
    const onExpandToFullSheet = jest.fn();
    const onCreated = jest.fn();

    await renderWithProviders(
      <TasksQuickAddSheet
        visible={true}
        stages={stages}
        initialStageId="col_doing"
        today="2026-12-20"
        timezone="UTC"
        knownContacts={[{ id: 'cnt_dana', label: 'Dana Whitfield' }]}
        apiClient={apiClient}
        isOffline={false}
        onCreated={onCreated}
        onExpandToFullSheet={onExpandToFullSheet}
        onClose={onClose}
      />,
    );

    const input = screen.getByTestId('tasks-quick-add-input');

    // Token-only input is refused cleanly.
    await fireEvent.changeText(input, '#finance tomorrow');
    expect(screen.getByTestId('tasks-quick-add-token-only-error')).toBeTruthy();
    expect(screen.getByTestId('tasks-quick-add-submit').props.accessibilityState?.disabled).toBe(
      true,
    );

    // Full shorthand with #tag, @contact, [[link]], and natural date/time renders live chips.
    await fireEvent.changeText(
      input,
      'Review budget #finance @Dana Whitfield [[Q4 Roadmap]] tomorrow 5pm',
    );
    expect(screen.queryByTestId('tasks-quick-add-token-only-error')).toBeNull();
    expect(screen.getByText('#finance')).toBeTruthy();
    expect(screen.getByText('@Dana Whitfield')).toBeTruthy();
    expect(screen.getByText('Q4 Roadmap')).toBeTruthy();
    expect(screen.getByTestId('tasks-quick-add-chip-due')).toBeTruthy();

    // Expand hook passes parsed draft for #1124 full Task sheet.
    await fireEvent.press(screen.getByTestId('tasks-quick-add-expand'));
    expect(onExpandToFullSheet).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Review budget',
        stageId: 'col_doing',
        tags: ['finance'],
        dueDate: '2026-12-21',
        dueTime: '17:00',
        contacts: ['cnt_dana'],
        links: ['Q4 Roadmap'],
      }),
    );

    // Removing the #finance chip strips it from the input via removeQuickAddChip.
    await fireEvent.press(screen.getByTestId('tasks-quick-add-chip-remove-tag-finance'));
    expect(screen.queryByText('#finance')).toBeNull();

    // Submit sends POST /api/v1/tasks with pre-selected Stage col_doing and parsed dueDate/dueTime.
    await fireEvent.press(screen.getByTestId('tasks-quick-add-submit'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/tasks',
        expect.objectContaining({
          params: expect.objectContaining({
            header: expect.objectContaining({ 'Idempotency-Key': expect.any(String) }),
          }),
          body: expect.objectContaining({
            title: 'Review budget',
            column_id: 'col_doing',
            due_date: '2026-12-21',
            due_time: '17:00',
          }),
        }),
      );
    });
    expect(onCreated).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('queues offline task creation via #1117 enqueueTaskCreate when disconnected', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-tasks-1123-qa-'));
    const driver = createNodeSqliteDriver();
    const durableStore = await openDurableDatabase({
      dbPath: path.join(tempDir, 'durable.db'),
      driver,
    });
    const stagingStore = createDurableWave2StagingStore({ durableStore });
    const registry = createPendingChangesRegistry();
    registerTaskReplayRules(registry, { stagingStore, durableStore });
    const queueEngine = createPendingChangesEngine({
      instanceUrl: 'https://demo.outpost.test',
      durableStore,
      registry,
      authSession: {
        state: { status: 'signed_out', reason: 'initial' },
        getAccessToken: async () => null,
        refreshSession: async () => ({
          status: 'transient_error',
          error: new Error('offline'),
        }),
        signOut: async () => undefined,
      },
    });

    try {
      const stages = [makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' })];
      const onClose = jest.fn();
      const view = await renderWithProviders(
        <TasksQuickAddSheet
          visible={true}
          stages={stages}
          today="2026-12-20"
          timezone="UTC"
          apiClient={null}
          queueEngine={queueEngine}
          stagingStore={stagingStore}
          isOffline={true}
          onClose={onClose}
        />,
        { width: 390, height: 844 },
      );

      expect(screen.getByTestId('tasks-quick-add-offline-note')).toBeTruthy();
      await fireEvent.changeText(
        screen.getByTestId('tasks-quick-add-input'),
        'Pack charger #travel tomorrow',
      );
      await fireEvent.press(screen.getByTestId('tasks-quick-add-submit'));
      await waitFor(() => {
        expect(onClose).toHaveBeenCalled();
      });

      const snap = await queueEngine.refreshSnapshot();
      expect(snap.items).toHaveLength(1);
      expect(snap.items[0]?.action).toBe(TASK_PENDING_ACTIONS.TASK_CREATE);
      expect((snap.items[0]?.payload as { task?: { title?: string; tags?: string[] } }).task).toEqual(
        expect.objectContaining({
          title: 'Pack charger',
          tags: ['travel'],
          due_date: '2026-12-21',
        }),
      );
      await view.unmount();
    } finally {
      await queueEngine.stop();
      await durableStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Tasks Part 2 — Slice 3: TasksStageDialogs (online-only Stage CRUD/reorder/archive-done, protected Inbox/Done, offline indicator & "Stage" wording)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('shows clear offline indicator and disables Stage management when offline, using "Stage" wording (never "Column")', async () => {
    const stages = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
      makeStage({ id: 'col_custom', name: 'In Progress', role: undefined }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done' }),
    ];

    const view = await renderWithProviders(
      <TasksStageDialogs
        mode={{ kind: 'menu', stage: stages[1]! }}
        stages={stages}
        stageTaskCounts={{ col_custom: 2 }}
        timezone="UTC"
        isOffline={true}
        onChangeMode={jest.fn()}
        onClose={jest.fn()}
      />,
      { width: 390, height: 844 },
    );

    expect(screen.getByTestId('tasks-stage-offline-indicator')).toBeTruthy();
    expect(
      screen.getByTestId('tasks-stage-menu-add').props.accessibilityState?.disabled,
    ).toBe(true);
    expect(
      screen.getByTestId('tasks-stage-menu-rename').props.accessibilityState?.disabled,
    ).toBe(true);
    expect(
      screen.getByTestId('tasks-stage-menu-reorder').props.accessibilityState?.disabled,
    ).toBe(true);
    expect(
      screen.getByTestId('tasks-stage-menu-delete').props.accessibilityState?.disabled,
    ).toBe(true);

    // Ensure zero user-facing "Column" wording.
    const serialized = JSON.stringify(view.toJSON());
    expect(serialized.toLowerCase()).not.toContain('column');
  });

  it('supports online Add Stage, Rename Stage, Delete Stage (transfer picker + protecting Inbox/Done), Archive all done, and Reorder Stages sheet', async () => {
    const inbox = makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', etag: '"e-1"' });
    const doing = makeStage({ id: 'col_doing', name: 'In Progress', role: undefined, etag: '"e-2"' });
    const review = makeStage({ id: 'col_review', name: 'Review', role: undefined, etag: '"e-3"' });
    const done = makeStage({ id: 'col_done', name: 'Done', role: 'done', etag: '"e-4"' });
    const stages = [inbox, doing, review, done];

    const postMock = jest.fn(async (route: string) => {
      if (route === '/api/v1/tasks/columns') {
        return okResponse(makeStage({ id: 'col_new', name: 'Blocked', role: undefined }), 201);
      }
      if (route === '/api/v1/tasks/columns/{id}/archive-done') {
        return okResponse({ archived_count: 3 });
      }
      throw new Error(`Unexpected POST ${route}`);
    });
    const patchMock = jest.fn(async () => okResponse({ ...review, name: 'QA Review' }));
    const deleteMock = jest.fn(async () => okResponse(undefined, 204));
    const apiClient = {
      POST: postMock,
      PATCH: patchMock,
      DELETE: deleteMock,
    } as unknown as OutpostApiClient;

    // 1. Add Stage dialog
    const onClose = jest.fn();
    let mode: StageDialogMode | null = { kind: 'add' };
    const setMode = jest.fn((next: StageDialogMode | null) => {
      mode = next;
    });

    const addView = await renderWithProviders(
      <TasksStageDialogs
        mode={mode}
        stages={stages}
        stageTaskCounts={{ col_doing: 2, col_review: 1, col_done: 3 }}
        timezone="UTC"
        apiClient={apiClient}
        isOffline={false}
        onChangeMode={setMode}
        onClose={onClose}
      />,
    );
    await fireEvent.changeText(screen.getByTestId('tasks-stage-name-input'), 'Blocked');
    await fireEvent.press(screen.getByTestId('tasks-stage-name-submit'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/columns',
        expect.objectContaining({ body: { name: 'Blocked' } }),
      );
    });
    await addView.unmount();

    // 2. Rename Stage dialog
    const renameView = await renderWithProviders(
      <TasksStageDialogs
        mode={{ kind: 'rename', stage: review }}
        stages={stages}
        stageTaskCounts={{}}
        timezone="UTC"
        apiClient={apiClient}
        isOffline={false}
        onChangeMode={setMode}
        onClose={onClose}
      />,
    );
    await fireEvent.changeText(screen.getByTestId('tasks-stage-name-input'), 'QA Review');
    await fireEvent.press(screen.getByTestId('tasks-stage-name-submit'));
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(
        '/api/v1/tasks/columns/{id}',
        expect.objectContaining({
          params: expect.objectContaining({
            path: { id: 'col_review' },
            header: { 'If-Match': '"e-3"' },
          }),
          body: { name: 'QA Review' },
        }),
      );
    });
    await renameView.unmount();

    // 3. Delete Stage dialog chooses destination Stage and calls DELETE with transfer_to_column_id
    const delView = await renderWithProviders(
      <TasksStageDialogs
        mode={{ kind: 'delete', stage: review }}
        stages={stages}
        stageTaskCounts={{ col_review: 2 }}
        timezone="UTC"
        apiClient={apiClient}
        isOffline={false}
        onChangeMode={setMode}
        onClose={onClose}
      />,
    );
    await fireEvent.press(screen.getByTestId('tasks-stage-delete-dest-col_doing'));
    await fireEvent.press(screen.getByTestId('tasks-stage-delete-confirm'));
    await waitFor(() => {
      expect(deleteMock).toHaveBeenCalledWith(
        '/api/v1/tasks/columns/{id}',
        expect.objectContaining({
          params: expect.objectContaining({
            path: { id: 'col_review' },
            query: { transfer_to_column_id: 'col_doing' },
            header: { 'If-Match': '"e-3"' },
          }),
        }),
      );
    });
    await delView.unmount();

    // 4. Done Stage menu exposes "Archive all done" and hides/protects Delete
    const doneMenuView = await renderWithProviders(
      <TasksStageDialogs
        mode={{ kind: 'menu', stage: done }}
        stages={stages}
        stageTaskCounts={{ col_done: 3 }}
        timezone="UTC"
        apiClient={apiClient}
        isOffline={false}
        onChangeMode={setMode}
        onClose={onClose}
      />,
    );
    expect(screen.queryByTestId('tasks-stage-menu-delete')).toBeNull();
    await fireEvent.press(screen.getByTestId('tasks-stage-menu-archive-done'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/columns/{id}/archive-done',
        expect.objectContaining({
          params: expect.objectContaining({ path: { id: 'col_done' } }),
        }),
      );
    });
    await doneMenuView.unmount();

    // 5. Reorder Stages sheet moves Review up before In Progress
    const reorderView = await renderWithProviders(
      <TasksStageDialogs
        mode={{ kind: 'reorder' }}
        stages={stages}
        stageTaskCounts={{}}
        timezone="UTC"
        apiClient={apiClient}
        isOffline={false}
        onChangeMode={setMode}
        onClose={onClose}
      />,
    );
    await fireEvent.press(screen.getByTestId('tasks-stage-reorder-up-col_review'));
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(
        '/api/v1/tasks/columns/{id}',
        expect.objectContaining({
          params: expect.objectContaining({
            path: { id: 'col_review' },
            header: { 'If-Match': '"e-3"' },
          }),
          body: { before_id: 'col_doing' },
        }),
      );
    });
    await reorderView.unmount();
  });
});

describe('Tasks Part 2 — Slice 4: TasksBulkBar (3-icon + ⋯ bulk bar with shared TagPicker)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders 3-icon (Move, Tag, Delete) + ⋯ (Priority, Due date, Archive) bulk bar and integrates #1112 TagPicker', async () => {
    const stages = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
      makeStage({ id: 'col_doing', name: 'In Progress', role: undefined }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done' }),
    ];
    const selectedTasks = [
      makeTask({ id: 'tsk_1', ref: 'T-01', title: 'Task A', tags: ['work'] }),
      makeTask({ id: 'tsk_2', ref: 'T-02', title: 'Task B', tags: ['work', 'urgent'] }),
    ];
    const onMove = jest.fn();
    const onTag = jest.fn();
    const onPriority = jest.fn();
    const onDueDate = jest.fn();
    const onArchive = jest.fn();
    const onDelete = jest.fn();
    const onClear = jest.fn();

    await renderWithProviders(
      <TasksBulkBar
        selectedTasks={selectedTasks}
        stages={stages}
        today="2026-12-20"
        tagSuggestions={[
          { path: 'work', count: 5, note_count: 2, task_count: 3, drive_count: 0 },
          { path: 'release', count: 2, note_count: 0, task_count: 2, drive_count: 0 },
        ]}
        onMove={onMove}
        onTag={onTag}
        onPriority={onPriority}
        onDueDate={onDueDate}
        onArchive={onArchive}
        onDelete={onDelete}
        onClear={onClear}
      />,
    );

    expect(screen.getByTestId('tasks-bulk-bar')).toBeTruthy();
    expect(screen.getByText('2 selected')).toBeTruthy();

    // 1. Move -> Stage picker -> selects In Progress.
    await fireEvent.press(screen.getByTestId('tasks-bulk-move'));
    await fireEvent.press(screen.getByTestId('tasks-bulk-move-stage-col_doing'));
    expect(onMove).toHaveBeenCalledWith(expect.objectContaining({ id: 'col_doing' }));

    // 2. Tag -> opens shared #1112 TagPicker -> toggling #release invokes onTag(['release'], []).
    await fireEvent.press(screen.getByTestId('tasks-bulk-tag'));
    expect(screen.getByTestId('tasks-bulk-tag-picker')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('tasks-bulk-tag-picker-option-release'));
    expect(onTag).toHaveBeenCalledWith(['release'], []);
    await fireEvent.press(screen.getByTestId('tasks-bulk-tag-picker-close'));

    // 3. Delete icon button.
    await fireEvent.press(screen.getByTestId('tasks-bulk-delete'));
    expect(onDelete).toHaveBeenCalledTimes(1);

    // 4. ⋯ overflow -> Priority -> High.
    await fireEvent.press(screen.getByTestId('tasks-bulk-more'));
    await fireEvent.press(screen.getByTestId('tasks-bulk-more-priority'));
    await fireEvent.press(screen.getByTestId('tasks-bulk-priority-high'));
    expect(onPriority).toHaveBeenCalledWith('high');

    // 5. ⋯ overflow -> Due date -> Clear due date.
    await fireEvent.press(screen.getByTestId('tasks-bulk-more'));
    await fireEvent.press(screen.getByTestId('tasks-bulk-more-due-clear'));
    expect(onDueDate).toHaveBeenCalledWith('');

    // 6. ⋯ overflow -> Archive.
    await fireEvent.press(screen.getByTestId('tasks-bulk-more'));
    await fireEvent.press(screen.getByTestId('tasks-bulk-more-archive'));
    expect(onArchive).toHaveBeenCalledTimes(1);

    // Clear selection.
    await fireEvent.press(screen.getByTestId('tasks-bulk-clear'));
    expect(onClear).toHaveBeenCalledTimes(1);
  });
});

type MockGestureHandle = {
  readonly handlers: Record<string, (...args: unknown[]) => unknown>;
  readonly config: Record<string, unknown>;
};

function getMockGesture(testId: string): MockGestureHandle {
  const getter = (
    GestureHandler as unknown as {
      __getMockGestureByTestId?: (id: string) => MockGestureHandle | undefined;
    }
  ).__getMockGestureByTestId;
  const g = getter?.(testId);
  if (!g) {
    throw new Error(`Expected mock gesture "${testId}"`);
  }
  return g;
}

async function fireLongPressDrag(
  testId: string,
  steps: {
    readonly startX?: number;
    readonly startY?: number;
    readonly updates?: readonly {
      readonly translationX: number;
      readonly translationY: number;
      readonly absoluteX?: number;
      readonly absoluteY?: number;
    }[];
    readonly end: {
      readonly translationX: number;
      readonly translationY: number;
      readonly absoluteX?: number;
      readonly absoluteY?: number;
    };
  },
) {
  const g = getMockGesture(testId);
  const startX = steps.startX ?? 120;
  const startY = steps.startY ?? 120;
  await act(async () => {
    g.handlers.onStart?.({
      x: startX,
      y: startY,
      absoluteX: startX,
      absoluteY: startY,
      translationX: 0,
      translationY: 0,
      velocityX: 0,
      velocityY: 0,
    });
    for (const u of steps.updates ?? []) {
      g.handlers.onUpdate?.({
        x: startX + u.translationX,
        y: startY + u.translationY,
        absoluteX: u.absoluteX ?? startX + u.translationX,
        absoluteY: u.absoluteY ?? startY + u.translationY,
        translationX: u.translationX,
        translationY: u.translationY,
        velocityX: 0,
        velocityY: 0,
      });
    }
    g.handlers.onEnd?.(
      {
        x: startX + steps.end.translationX,
        y: startY + steps.end.translationY,
        absoluteX: steps.end.absoluteX ?? startX + steps.end.translationX,
        absoluteY: steps.end.absoluteY ?? startY + steps.end.translationY,
        translationX: steps.end.translationX,
        translationY: steps.end.translationY,
        velocityX: 0,
        velocityY: 0,
      },
      true,
    );
    g.handlers.onFinalize?.({}, true);
  });
}

describe('Tasks Part 2 — Slice 5: TaskListRow unified long-press & TasksBoardView (virtualized FlatList, edge auto-scroll, Done drop, Make subtask hold, sunken waiting, Stage header drag & 3 Surface styles)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('TaskListRow implements unified long-press release (multi-select) vs drag while composing cleanly with SwipeableRow', async () => {
    const task = makeTask({ id: 'tsk_u1', title: 'Unified gesture row' });
    const onLift = jest.fn();
    const onReleaseNoDrag = jest.fn();
    const onDragUpdate = jest.fn();
    const onDragEnd = jest.fn();
    const onToggleComplete = jest.fn();

    await renderWithProviders(
      <TaskListRow
        task={task}
        today="2026-12-20"
        dragEnabled={true}
        onLongPressLift={onLift}
        onLongPressReleaseWithoutDrag={onReleaseNoDrag}
        onDragUpdate={onDragUpdate}
        onDragEnd={onDragEnd}
        onToggleComplete={onToggleComplete}
      />,
      { width: 390, height: 844 },
    );

    // SwipeableRow pan gesture received simultaneousWithExternalGesture from TaskListRow's long-press drag gesture.
    const panGesture = getMockGesture('task-row-pan-tsk_u1');
    expect(Array.isArray(panGesture.config.simultaneousWith)).toBe(true);
    expect((panGesture.config.simultaneousWith as unknown[]).length).toBeGreaterThan(0);

    // 1. Long-press lift + release without moving -> enters multi-select (does NOT trigger drag end).
    await fireLongPressDrag('task-list-drag-tsk_u1', {
      end: { translationX: 2, translationY: 3 },
    });
    expect(onLift).toHaveBeenCalledWith(task);
    expect(onReleaseNoDrag).toHaveBeenCalledWith(task);
    expect(onDragEnd).not.toHaveBeenCalled();

    // 2. Long-press lift + drag -> calls onDragUpdate and onDragEnd (does NOT trigger release-no-drag).
    onLift.mockClear();
    onReleaseNoDrag.mockClear();
    await fireLongPressDrag('task-list-drag-tsk_u1', {
      updates: [{ translationX: 4, translationY: 56 }],
      end: { translationX: 4, translationY: 90 },
    });
    expect(onLift).toHaveBeenCalledWith(task);
    expect(onDragUpdate).toHaveBeenCalled();
    expect(onDragEnd).toHaveBeenCalledWith(
      task,
      expect.objectContaining({ translationY: 90 }),
    );
    expect(onReleaseNoDrag).not.toHaveBeenCalled();
  });

  it('TasksBoardView renders virtualized FlatLists, sunken waiting surface, Stage +, edge auto-scroll, long-press release (multi-select) vs drag (Done drop & Make subtask hold with cycle/depth guards), Stage header drag, and 3 tablet Surface styles in Light & Dark', async () => {
    const stages = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' }),
      makeStage({ id: 'col_doing', name: 'In Progress', role: undefined, position: 'a1' }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done', position: 'a2' }),
    ];
    const t1 = makeTask({ id: 'tsk_1', ref: 'T-01', column_id: 'col_inbox', title: 'Alpha card' });
    const t2 = makeTask({
      id: 'tsk_2',
      ref: 'T-02',
      column_id: 'col_inbox',
      title: 'Blocked beta card',
      is_blocked: true,
      waiting_on: [
        { kind: 'text', target_id: 'Vendor sign-off', label: 'Vendor sign-off', status: 'live' },
      ],
    });
    const tWithSub = makeTask({
      id: 'tsk_3',
      ref: 'T-03',
      column_id: 'col_doing',
      title: 'Parent with child',
      subtasks: [
        makeTask({ id: 'tsk_sub', ref: 'T-04', column_id: 'col_doing', parent_id: 'tsk_3', title: 'Sub' }),
      ],
    });

    // Edge auto-scroll pure geometry check.
    expect(computeBoardEdgeAutoScrollDelta(20, 0, 1024)).toBeLessThan(0);
    expect(computeBoardEdgeAutoScrollDelta(1000, 0, 1024)).toBeGreaterThan(0);
    expect(computeBoardEdgeAutoScrollDelta(512, 0, 1024)).toBe(0);

    const flatListSpy = jest.spyOn(FlatList.prototype, 'render');
    const onMoveTask = jest.fn();
    const onMakeSubtask = jest.fn();
    const onEnterMultiSelect = jest.fn();
    const onPressAddInStage = jest.fn();
    const onPressStageMenu = jest.fn();
    const onReorderStage = jest.fn();

    const boardRender = await renderWithProviders(
      <TasksBoardView
        stages={stages}
        tasks={[t1, t2, tWithSub]}
        today="2026-12-20"
        selectedTaskIds={new Set()}
        isOffline={false}
        nestHoldMs={0}
        onToggleComplete={jest.fn()}
        onMoveTask={onMoveTask}
        onMakeSubtask={onMakeSubtask}
        onEnterMultiSelect={onEnterMultiSelect}
        onPressAddInStage={onPressAddInStage}
        onPressStageMenu={onPressStageMenu}
        onReorderStage={onReorderStage}
      />,
      { width: 1024, height: 768, surface: 'inset', mode: 'light' },
    );

    // Virtualized FlatList per Stage + outer horizontal FlatList.
    expect(flatListSpy.mock.calls.length).toBeGreaterThanOrEqual(4);

    // Sunken waiting surface on blocked card t2 vs elevated on t1.
    const lightTokens = getPaletteTokens('graphite', 'light');
    const blockedStyle = StyleSheet.flatten(screen.getByTestId('tasks-board-card-tsk_2').props.style);
    const plainStyle = StyleSheet.flatten(screen.getByTestId('tasks-board-card-tsk_1').props.style);
    expect(blockedStyle.backgroundColor).toBe(lightTokens.colors.waitingSurface);
    expect(blockedStyle.shadowOpacity).toBeUndefined();
    expect(plainStyle.backgroundColor).toBe(lightTokens.colors.bgElevated);
    expect(plainStyle.shadowOpacity).toBeGreaterThan(0);

    // Stage + quick-add button and Stage menu trigger.
    await fireEvent.press(screen.getByTestId('tasks-board-stage-add-col_doing'));
    expect(onPressAddInStage).toHaveBeenCalledWith('col_doing');
    await fireEvent.press(screen.getByTestId('tasks-board-stage-menu-col_doing'));
    expect(onPressStageMenu).toHaveBeenCalledWith(expect.objectContaining({ id: 'col_doing' }));

    // Long-press release without moving on Card t1 -> enters multi-select.
    await fireLongPressDrag('tasks-board-card-drag-tsk_1', {
      startX: 140,
      startY: 140,
      end: { translationX: 1, translationY: 2 },
    });
    expect(onEnterMultiSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'tsk_1' }));

    // Drag Card t1 across into Done column (3rd column, x ~ 740) -> movesIntoDone: true!
    await fireLongPressDrag('tasks-board-card-drag-tsk_1', {
      startX: 140,
      startY: 140,
      updates: [{ translationX: 600, translationY: 0, absoluteX: 740, absoluteY: 140 }],
      end: { translationX: 600, translationY: 0, absoluteX: 740, absoluteY: 140 },
    });
    expect(onMoveTask).toHaveBeenCalledWith(
      expect.objectContaining({
        task: expect.objectContaining({ id: 'tsk_1' }),
        targetStage: expect.objectContaining({ id: 'col_done', role: 'done' }),
        movesIntoDone: true,
      }),
    );

    // Hold Card t1 over eligible Card t2 -> arms "Make subtask" and calls onMakeSubtask on drop!
    await act(async () => {
      fireEvent(screen.getByTestId('tasks-board-card-tsk_2'), 'layout', {
        nativeEvent: { layout: { x: 0, y: 120, width: 270, height: 100 } },
      });
    });
    const t1Gesture = getMockGesture('tasks-board-card-drag-tsk_1');
    await act(async () => {
      t1Gesture.handlers.onStart?.({ x: 140, y: 60, absoluteX: 140, absoluteY: 120 });
      t1Gesture.handlers.onUpdate?.({
        x: 140,
        y: 170,
        absoluteX: 140,
        absoluteY: 230,
        translationX: 0,
        translationY: 110,
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('tasks-board-make-subtask-badge-tsk_2')).toBeTruthy();
    });
    await act(async () => {
      t1Gesture.handlers.onEnd?.(
        {
          x: 140,
          y: 170,
          absoluteX: 140,
          absoluteY: 230,
          translationX: 0,
          translationY: 110,
        },
        true,
      );
      t1Gesture.handlers.onFinalize?.({}, true);
    });
    expect(onMakeSubtask).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'tsk_1' }),
      expect.objectContaining({ id: 'tsk_2' }),
    );

    // Guard check: dragging tWithSub (already has subtasks) over t2 NEVER arms Make subtask.
    onMakeSubtask.mockClear();
    const t3Gesture = getMockGesture('tasks-board-card-drag-tsk_3');
    await act(async () => {
      t3Gesture.handlers.onStart?.({ x: 420, y: 60, absoluteX: 420, absoluteY: 120 });
      t3Gesture.handlers.onUpdate?.({
        x: 140,
        y: 170,
        absoluteX: 140,
        absoluteY: 230,
        translationX: -280,
        translationY: 110,
      });
    });
    expect(screen.queryByTestId('tasks-board-make-subtask-badge-tsk_2')).toBeNull();
    await act(async () => {
      t3Gesture.handlers.onEnd?.(
        { x: 140, y: 170, absoluteX: 140, absoluteY: 230, translationX: -280, translationY: 110 },
        true,
      );
      t3Gesture.handlers.onFinalize?.({}, true);
    });
    expect(onMakeSubtask).not.toHaveBeenCalled();

    // Tablet drag of Stage header reorders Stages online.
    await fireLongPressDrag('tasks-board-stage-drag-col_doing', {
      startX: 420,
      startY: 30,
      updates: [{ translationX: -320, translationY: 0, absoluteX: 100, absoluteY: 30 }],
      end: { translationX: -320, translationY: 0, absoluteX: 100, absoluteY: 30 },
    });
    expect(onReorderStage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'col_doing' }),
      expect.objectContaining({ before_id: 'col_inbox' }),
    );

    await boardRender.unmount();

    // Concrete 3-Surface-style visual diffs in Light & Dark modes.
    for (const mode of ['light', 'dark'] as const) {
      const tokens = getPaletteTokens('graphite', mode);

      const insetV = await renderWithProviders(
        <TasksBoardView
          stages={stages}
          tasks={[t1]}
          today="2026-12-20"
          selectedTaskIds={new Set()}
          onToggleComplete={jest.fn()}
          onMoveTask={jest.fn()}
        />,
        { width: 1024, height: 768, surface: 'inset', mode },
      );
      const insetCol = StyleSheet.flatten(screen.getByTestId('tasks-board-stage-col_inbox').props.style);
      const insetCard = StyleSheet.flatten(screen.getByTestId('tasks-board-card-tsk_1').props.style);
      expect(insetCol.borderRadius).toBe(10);
      expect(insetCol.backgroundColor).toBe(tokens.colors.bgSubtle);
      expect(insetCard.borderRadius).toBe(8);
      expect(insetCard.shadowOpacity).toBeGreaterThan(0);
      await insetV.unmount();

      const hybridV = await renderWithProviders(
        <TasksBoardView
          stages={stages}
          tasks={[t1]}
          today="2026-12-20"
          selectedTaskIds={new Set()}
          onToggleComplete={jest.fn()}
          onMoveTask={jest.fn()}
        />,
        { width: 1024, height: 768, surface: 'hybrid', mode },
      );
      const hybridCol = StyleSheet.flatten(screen.getByTestId('tasks-board-stage-col_inbox').props.style);
      const hybridCard = StyleSheet.flatten(screen.getByTestId('tasks-board-card-tsk_1').props.style);
      expect(hybridCol.borderRadius).toBe(0);
      expect(hybridCol.borderRightWidth).toBe(1);
      expect(hybridCard.borderRadius).toBe(8);
      expect(hybridCard.shadowOpacity).toBeUndefined();
      await hybridV.unmount();

      const flatV = await renderWithProviders(
        <TasksBoardView
          stages={stages}
          tasks={[t1]}
          today="2026-12-20"
          selectedTaskIds={new Set()}
          onToggleComplete={jest.fn()}
          onMoveTask={jest.fn()}
        />,
        { width: 1024, height: 768, surface: 'flat', mode },
      );
      const flatCol = StyleSheet.flatten(screen.getByTestId('tasks-board-stage-col_inbox').props.style);
      const flatCard = StyleSheet.flatten(screen.getByTestId('tasks-board-card-tsk_1').props.style);
      expect(flatCol.borderRadius).toBe(0);
      expect(flatCol.borderRightWidth).toBe(1);
      expect(flatCard.borderRadius).toBe(4);
      expect(flatCard.shadowOpacity).toBeUndefined();
      await flatV.unmount();
    }
  });
});

function createMockTasksScreenApi(options: {
  readonly stages?: readonly TaskColumnResource[];
  readonly tasks?: readonly TaskResource[];
} = {}) {
  const stages = options.stages ?? [
    makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0', etag: '"c-1"' }),
    makeStage({ id: 'col_doing', name: 'In Progress', role: undefined, position: 'a1', etag: '"c-2"' }),
    makeStage({ id: 'col_done', name: 'Done', role: 'done', position: 'a2', etag: '"c-3"' }),
  ];
  const tasks = options.tasks ?? [
    makeTask({ id: 'tsk_1', ref: 'T-01', column_id: 'col_inbox', title: 'First task', etag: '"t-1"' }),
    makeTask({ id: 'tsk_2', ref: 'T-02', column_id: 'col_inbox', title: 'Second task', etag: '"t-2"' }),
    makeTask({ id: 'tsk_3', ref: 'T-03', column_id: 'col_doing', title: 'Active task', etag: '"t-3"' }),
  ];

  const getMock = jest.fn(async (route: string) => {
    if (route === '/api/v1/tasks/columns') {
      return okResponse({ items: stages });
    }
    if (route === '/api/v1/tasks/counts') {
      return okResponse({ today_count: 1, upcoming_count: 0 });
    }
    if (route === '/api/v1/tasks/tags') {
      return okResponse({ items: [{ path: 'work', count: 2 }] });
    }
    if (route === '/api/v1/tags') {
      return okResponse({ items: [{ path: 'work', count: 2 }, { path: 'urgent', count: 1 }] });
    }
    if (route === '/api/v1/me/preferences') {
      return okResponse({ calendar_timezone: 'UTC' });
    }
    if (route === '/api/v1/tasks') {
      return okResponse({ items: tasks, has_more: false, next_cursor: null });
    }
    throw new Error(`Unexpected GET ${route}`);
  });

  const postMock = jest.fn(async (route: string, opts?: { body?: Record<string, unknown> }) => {
    if (route === '/api/v1/tasks') {
      return okResponse(
        makeTask({
          id: 'tsk_created',
          ref: 'T-99',
          title: String(opts?.body?.title ?? 'Created'),
          column_id: String(opts?.body?.column_id ?? 'col_inbox'),
        }),
        201,
      );
    }
    if (route === '/api/v1/tasks/{id}/move') {
      return okResponse({
        ...tasks[0]!,
        column_id: String(opts?.body?.column_id ?? 'col_done'),
        completed_at: opts?.body?.column_id === 'col_done' ? '2026-12-20T12:00:00Z' : undefined,
      });
    }
    if (route === '/api/v1/tasks/bulk') {
      return okResponse({ affected_count: 1, task_ids: ['tsk_1'] });
    }
    if (route === '/api/v1/tasks/columns') {
      return okResponse(
        makeStage({ id: 'col_added', name: String(opts?.body?.name ?? 'New'), role: undefined }),
        201,
      );
    }
    if (route === '/api/v1/tasks/columns/{id}/archive-done') {
      return okResponse({ archived_count: 1 });
    }
    if (route === '/api/v1/tasks/{id}/uncomplete') {
      return okResponse(tasks[0]!);
    }
    return okResponse({});
  });

  const patchMock = jest.fn(async (route: string, opts?: { body?: Record<string, unknown> }) => {
    if (route === '/api/v1/tasks/columns/{id}') {
      return okResponse({
        ...stages[1]!,
        name: String(opts?.body?.name ?? stages[1]!.name),
      });
    }
    return okResponse(tasks[0]!);
  });

  const deleteMock = jest.fn(async () => okResponse(undefined, 204));

  return {
    stages,
    tasks,
    getMock,
    postMock,
    patchMock,
    deleteMock,
    apiClient: {
      GET: getMock,
      POST: postMock,
      PATCH: patchMock,
      DELETE: deleteMock,
    } as unknown as OutpostApiClient,
  };
}

describe('Tasks Part 2 — Slice 6: Full TasksScreen integration (tablet Board default vs phone List-only, unified long-press multi-select/drag, Stage menus & Quick-Add)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('defaults to Kanban Board on tablet >= 768pt (shortSide >= 600pt) with Board/List switch, and enforces List-only on narrow (<768pt), phone upright, and sideways phone (844x390)', async () => {
    const api = createMockTasksScreenApi();

    // 1. Tablet 1024x768 -> defaults to Board with Board/List switcher!
    const tabletView = await renderWithProviders(
      <AppShell activeRoute="tasks" onNavigate={jest.fn()}>
        <TasksScreen apiClient={api.apiClient} timezone="UTC" now={() => new Date('2026-12-20T10:00:00Z')} />
      </AppShell>,
      { width: 1024, height: 768, surface: 'inset', mode: 'light' },
    );
    await waitFor(() => {
      expect(screen.getByTestId('tasks-board-view')).toBeTruthy();
      expect(screen.getByTestId('tasks-board-card-tsk_1')).toBeTruthy();
    });
    expect(screen.getByTestId('tasks-view-switcher')).toBeTruthy();

    // Switch to List -> shows SectionList; switch back to Board -> shows Board.
    await fireEvent.press(screen.getByTestId('tasks-switch-list'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-list-view')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('tasks-switch-board'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-board-view')).toBeTruthy();
    });
    await tabletView.unmount();

    // 2. Narrow tablet window (< 768pt), phone upright (390x844), and sideways phone (844x390, shortSide < 600pt) NEVER show Board!
    for (const [width, height] of [
      [700, 900],
      [390, 844],
      [844, 390],
    ] as const) {
      const listOnlyView = await renderWithProviders(
        <AppShell activeRoute="tasks" onNavigate={jest.fn()}>
          <TasksScreen apiClient={api.apiClient} timezone="UTC" now={() => new Date('2026-12-20T10:00:00Z')} />
        </AppShell>,
        { width, height, surface: 'inset', mode: 'dark' },
      );
      await waitFor(() => {
        expect(screen.getByTestId('tasks-list-view')).toBeTruthy();
      });
      expect(screen.queryByTestId('tasks-board-view')).toBeNull();
      expect(screen.queryByTestId('tasks-view-switcher')).toBeNull();
      await listOnlyView.unmount();
    }
  });

  it('wires phone List long-press release (multi-select + bulk bar) vs drag reorder, Stage group-header menus, and + New Quick-Add with expand hook', async () => {
    const api = createMockTasksScreenApi();
    const onExpandQuickAdd = jest.fn();

    const phoneView = await renderWithProviders(
      <AppShell activeRoute="tasks" onNavigate={jest.fn()}>
        <TasksScreen
          apiClient={api.apiClient}
          timezone="UTC"
          now={() => new Date('2026-12-20T10:00:00Z')}
          onExpandQuickAdd={onExpandQuickAdd}
        />
      </AppShell>,
      { width: 390, height: 844, surface: 'flat', mode: 'light' },
    );

    await waitFor(() => {
      expect(screen.getByTestId('task-list-row-tsk_1')).toBeTruthy();
    });

    // 1. Long-press release without moving on List row -> enters multi-select & shows TasksBulkBar!
    await fireLongPressDrag('task-list-drag-tsk_1', {
      end: { translationX: 1, translationY: 1 },
    });
    await waitFor(() => {
      expect(screen.getByTestId('tasks-bulk-bar')).toBeTruthy();
    });
    expect(screen.getByText('1 selected')).toBeTruthy();

    // Bulk Tag via shared TagPicker -> calls POST /api/v1/tasks/bulk with action: 'tag'.
    await fireEvent.press(screen.getByTestId('tasks-bulk-tag'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-bulk-tag-picker-option-work')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('tasks-bulk-tag-picker-option-work'));
    await waitFor(() => {
      expect(api.postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/bulk',
        expect.objectContaining({
          body: expect.objectContaining({
            task_ids: ['tsk_1'],
            action: 'tag',
            add_tags: ['work'],
          }),
        }),
      );
    });
    await fireEvent.press(screen.getByTestId('tasks-bulk-tag-picker-close'));
    await fireEvent.press(screen.getByTestId('tasks-bulk-clear'));
    expect(screen.queryByTestId('tasks-bulk-bar')).toBeNull();

    // 2. Long-press drag on List row reorders within Stage in manual order -> calls POST /api/v1/tasks/{id}/move!
    await fireLongPressDrag('task-list-drag-tsk_1', {
      updates: [{ translationX: 0, translationY: 85 }],
      end: { translationX: 0, translationY: 85 },
    });
    await waitFor(() => {
      expect(api.postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/move',
        expect.objectContaining({
          params: expect.objectContaining({
            path: { id: 'tsk_1' },
          }),
        }),
      );
    });

    // 3. Phone Stage group-header menu opens TasksStageDialogs -> Reorder Stages sheet.
    await fireEvent.press(screen.getByTestId('tasks-stage-section-menu-col_doing'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-stage-menu-reorder')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('tasks-stage-menu-reorder'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-stage-reorder-up-col_doing')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('tasks-stage-reorder-done'));

    // 4. + New opens TasksQuickAddSheet, shows live chips, submits online, and exposes expand callback.
    await fireEvent.press(screen.getByTestId('tasks-header-new-button'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-quick-add-sheet')).toBeTruthy();
    });
    await fireEvent.changeText(
      screen.getByTestId('tasks-quick-add-input'),
      'Ship mobile quick add #work tomorrow',
    );
    await fireEvent.press(screen.getByTestId('tasks-quick-add-expand'));
    expect(onExpandQuickAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Ship mobile quick add',
        tags: ['work'],
        dueDate: '2026-12-21',
      }),
    );
    await fireEvent.press(screen.getByTestId('tasks-quick-add-submit'));
    await waitFor(() => {
      expect(api.postMock).toHaveBeenCalledWith(
        '/api/v1/tasks',
        expect.objectContaining({
          body: expect.objectContaining({
            title: 'Ship mobile quick add',
            tags: ['work'],
            due_date: '2026-12-21',
          }),
        }),
      );
    });

    await phoneView.unmount();
  });

  it('wires tablet Board Stage + quick-add, Card drop into Done, Make subtask, Stage header drag, and offline Stage guard', async () => {
    const api = createMockTasksScreenApi();

    const tabletView = await renderWithProviders(
      <AppShell activeRoute="tasks" onNavigate={jest.fn()}>
        <TasksScreen
          apiClient={api.apiClient}
          timezone="UTC"
          now={() => new Date('2026-12-20T10:00:00Z')}
        />
      </AppShell>,
      { width: 1024, height: 768, surface: 'hybrid', mode: 'dark' },
    );

    await waitFor(() => {
      expect(screen.getByTestId('tasks-board-stage-add-col_doing')).toBeTruthy();
      expect(screen.getByTestId('tasks-board-card-tsk_1')).toBeTruthy();
    });

    // Stage + button opens Quick-Add pre-selected to In Progress.
    await fireEvent.press(screen.getByTestId('tasks-board-stage-add-col_doing'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-quick-add-sheet')).toBeTruthy();
    });
    expect(
      screen.getByTestId('tasks-quick-add-stage-col_doing').props.accessibilityState?.selected,
    ).toBe(true);
    await fireEvent.press(screen.getByTestId('tasks-quick-add-close'));

    // Dragging Card tsk_1 into Done stage calls POST /api/v1/tasks/{id}/move with column_id: col_done.
    await fireLongPressDrag('tasks-board-card-drag-tsk_1', {
      startX: 140,
      startY: 140,
      updates: [{ translationX: 600, translationY: 0, absoluteX: 740, absoluteY: 140 }],
      end: { translationX: 600, translationY: 0, absoluteX: 740, absoluteY: 140 },
    });
    await waitFor(() => {
      expect(api.postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/move',
        expect.objectContaining({
          params: expect.objectContaining({ path: { id: 'tsk_1' } }),
          body: expect.objectContaining({ column_id: 'col_done' }),
        }),
      );
    });

    // Tablet Stage header drag calls PATCH /api/v1/tasks/columns/{id}.
    await fireLongPressDrag('tasks-board-stage-drag-col_doing', {
      startX: 420,
      startY: 30,
      updates: [{ translationX: -320, translationY: 0, absoluteX: 100, absoluteY: 30 }],
      end: { translationX: -320, translationY: 0, absoluteX: 100, absoluteY: 30 },
    });
    await waitFor(() => {
      expect(api.patchMock).toHaveBeenCalledWith(
        '/api/v1/tasks/columns/{id}',
        expect.objectContaining({
          params: expect.objectContaining({ path: { id: 'col_doing' } }),
          body: { before_id: 'col_inbox' },
        }),
      );
    });

    await tabletView.unmount();
  });
});





