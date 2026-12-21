import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import React from 'react';
import { Dimensions, FlatList, StyleSheet, View } from 'react-native';
import * as GestureHandler from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { BottomChromeInsetProvider } from '@/layout';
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
import { ToastHost, resetToastStore } from '@/surfaces';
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

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => true),
}));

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

  it('S7: applies online move optimistically before server reply and rolls back cleanly on server error', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const t1 = makeTask({ id: 'tsk_opt_1', column_id: 'col_inbox', title: 'Optimistic task' });
    queryClient.setQueryData(TASKS_QUERY_KEYS.list('all', 'UTC', []), [t1]);

    let rejectPost!: (err: Error) => void;
    const postMock = jest.fn(
      () =>
        new Promise((_resolve, reject) => {
          rejectPost = reject;
        }),
    );
    const apiClient = { POST: postMock } as unknown as OutpostApiClient;

    const movePromise = executeTaskMove({
      apiClient,
      isOffline: false,
      task: t1,
      columnId: 'col_doing',
      timezone: 'UTC',
      queryClient,
    });

    // Immediately after invoking move (before server responds), cache already reflects col_doing!
    const optimistic = queryClient.getQueryData<readonly TaskResource[]>(
      TASKS_QUERY_KEYS.list('all', 'UTC', []),
    );
    expect(optimistic?.[0]?.column_id).toBe('col_doing');

    // Non-network server error rolls back cache cleanly to col_inbox.
    rejectPost(new Error('412 precondition failed'));
    const outcome = await movePromise;
    expect(outcome.status).toBe('error');
    const rolledBack = queryClient.getQueryData<readonly TaskResource[]>(
      TASKS_QUERY_KEYS.list('all', 'UTC', []),
    );
    expect(rolledBack?.[0]?.column_id).toBe('col_inbox');
  });

  it('S9: reuses the exact same Idempotency-Key when executeTaskCreate falls back to offline queue after a network error', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    let sentKey: string | undefined;
    const postMock = jest.fn(async (_route: string, opts?: { params?: { header?: Record<string, string> } }) => {
      sentKey = opts?.params?.header?.['Idempotency-Key'];
      throw new TypeError('Network request failed');
    });
    const apiClient = { POST: postMock } as unknown as OutpostApiClient;

    const outcome = await executeTaskCreate({
      apiClient,
      queueEngine,
      stagingStore,
      isOffline: false,
      title: 'Flaky network task',
      columnId: 'col_inbox',
      timezone: 'UTC',
      queryClient,
    });

    expect(outcome.status).toBe('queued');
    expect(sentKey).toBeTruthy();
    const snap = await queueEngine.refreshSnapshot();
    expect(snap.items).toHaveLength(1);
    expect(snap.items[0]?.idempotencyKey).toBe(sentKey);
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

  resetToastStore();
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
        >
          {ui}
          <ToastHost />
        </ThemeProvider>
      </QueryClientProvider>
    </SafeAreaProvider>,
  );
}

describe('Tasks Part 2 — Slice 2: TasksQuickAddSheet (@outpost/tasks-quick-add live chips, token-only rejection, Stage pre-select & expand hook)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('shows live removable #tag, @contact, and natural date/time chips (dropping mobile [[ shorthand), shows live @ Contact (with photos) & # tag popups, refuses token-only input, submits with pre-selected Stage, and calls onExpandToFullSheet', async () => {
    const stages = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
      makeStage({ id: 'col_doing', name: 'In Progress', role: undefined }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done' }),
    ];
    const getMock = jest.fn(async (route: string) => {
      if (route === '/api/v1/contacts/search') {
        return okResponse({
          items: [
            {
              id: 'cnt_maya',
              name_highlight: { text: 'Maya Lin', ranges: [] },
              emails: ['maya@linhome.example'],
              organization: '',
              address_book: 'Personal',
              address_book_id: 'ab_1',
              photo_url: '/api/v1/contacts/cnt_maya/photo',
            },
          ],
          has_more: false,
          next_cursor: null,
        });
      }
      if (route === '/api/v1/tags') {
        return okResponse({
          items: [
            { path: 'finance', count: 4 },
            { path: 'work/q4', count: 2 },
          ],
        });
      }
      return okResponse({ items: [] });
    });
    const postMock = jest.fn(async (_route: string, _opts?: { body?: Record<string, unknown> }) =>
      okResponse(makeTask({ id: 'tsk_qa_1', title: 'Review budget', column_id: 'col_doing' }), 201),
    );
    const apiClient = { GET: getMock, POST: postMock } as unknown as OutpostApiClient;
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
        knownContacts={[
          {
            id: 'cnt_dana',
            label: 'Dana Whitfield',
            email: 'dana@example.test',
            photoUrl: '/api/v1/contacts/cnt_dana/photo',
          },
        ]}
        knownTasks={[
          makeTask({ id: 'tsk_12', ref: 'T-12', title: 'Q4 Roadmap', tags: ['finance'] }),
        ]}
        apiClient={apiClient}
        isOffline={false}
        onCreated={onCreated}
        onExpandToFullSheet={onExpandToFullSheet}
        onClose={onClose}
      />,
    );

    const input = screen.getByTestId('tasks-quick-add-input');
    expect(input.props.placeholder).not.toContain('[[');

    // Token-only input is refused cleanly.
    await fireEvent.changeText(input, '#finance tomorrow');
    expect(screen.getByTestId('tasks-quick-add-token-only-error')).toBeTruthy();
    expect(screen.getByTestId('tasks-quick-add-submit').props.accessibilityState?.disabled).toBe(
      true,
    );

    // Live # tag autocomplete popup opens when typing #fin and inserts #finance on tap.
    await fireEvent.changeText(input, 'Review budget #fin');
    await waitFor(() => {
      expect(screen.getByTestId('tasks-quick-add-tag-popup')).toBeTruthy();
      expect(screen.getByTestId('tasks-quick-add-tag-option-finance')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('tasks-quick-add-tag-option-finance'));
    expect(screen.getByTestId('tasks-quick-add-input').props.value).toContain('#finance ');

    // Live @ Contact autocomplete popup (with photos from ContactSearchHit.photo_url) opens on @May and inserts @Maya Lin.
    await fireEvent.changeText(input, 'Review budget #finance @May');
    await waitFor(() => {
      expect(screen.getByTestId('tasks-quick-add-mention-popup')).toBeTruthy();
      expect(screen.getByTestId('tasks-quick-add-mention-option-cnt_maya')).toBeTruthy();
      expect(screen.getByTestId('tasks-quick-add-mention-avatar-cnt_maya')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('tasks-quick-add-mention-option-cnt_maya'));
    expect(screen.getByTestId('tasks-quick-add-input').props.value).toContain('@Maya Lin ');

    // Full shorthand with #tag, matched @contact, literal [[T-12]] (NO mobile [[ parsing), and natural date/time.
    await fireEvent.changeText(
      input,
      'Review budget [[T-12]] #finance @Dana Whitfield tomorrow 5pm',
    );
    expect(screen.queryByTestId('tasks-quick-add-token-only-error')).toBeNull();
    expect(screen.getByText('#finance')).toBeTruthy();
    expect(screen.getByText('@Dana Whitfield')).toBeTruthy();
    expect(screen.queryByTestId('tasks-quick-add-chip-link-tsk_12')).toBeNull();
    expect(screen.getByTestId('tasks-quick-add-chip-due')).toBeTruthy();

    // Expand hook passes parsed draft + resolvedLinks (only contact link, [[T-12]] kept literal in title).
    await fireEvent.press(screen.getByTestId('tasks-quick-add-expand'));
    expect(onExpandToFullSheet).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Review budget [[T-12]]',
        stageId: 'col_doing',
        tags: ['finance'],
        dueDate: '2026-12-21',
        dueTime: '17:00',
        contacts: ['cnt_dana'],
        resolvedLinks: [{ kind: 'contact', target_id: 'cnt_dana' }],
      }),
    );

    // Removing the #finance chip strips it from the input via removeQuickAddChip.
    await fireEvent.press(screen.getByTestId('tasks-quick-add-chip-remove-tag-finance'));
    expect(screen.queryByText('#finance')).toBeNull();

    // Submit sends POST /api/v1/tasks with matched @contact in links (NOT waiting_on, and NO [[ link).
    await fireEvent.press(screen.getByTestId('tasks-quick-add-submit'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/tasks',
        expect.objectContaining({
          params: expect.objectContaining({
            header: expect.objectContaining({ 'Idempotency-Key': expect.any(String) }),
          }),
          body: expect.objectContaining({
            title: 'Review budget [[T-12]]',
            column_id: 'col_doing',
            due_date: '2026-12-21',
            due_time: '17:00',
            links: [{ kind: 'contact', target_id: 'cnt_dana' }],
          }),
        }),
      );
    });
    const createBody = (postMock.mock.calls[0]?.[1] as { body?: Record<string, unknown> } | undefined)
      ?.body;
    expect(createBody?.waiting_on).toBeUndefined();
    expect(onCreated).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('B2/B3: keeps unmatched @word and unresolved [[unknown]] intact in title instead of discarding or turning into waiting_on', async () => {
    const stages = [makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' })];
    const postMock = jest.fn(async (_route: string, opts?: { body?: Record<string, unknown> }) =>
      okResponse(makeTask({ id: 'tsk_plain', title: String(opts?.body?.title ?? '') }), 201),
    );
    const getMock = jest.fn(async () => okResponse({ items: [] }));
    const apiClient = { GET: getMock, POST: postMock } as unknown as OutpostApiClient;

    await renderWithProviders(
      <TasksQuickAddSheet
        visible={true}
        stages={stages}
        today="2026-12-20"
        timezone="UTC"
        knownContacts={[{ id: 'cnt_dana', label: 'Dana Whitfield' }]}
        knownTasks={[makeTask({ id: 'tsk_12', ref: 'T-12', title: 'Budget' })]}
        apiClient={apiClient}
        isOffline={false}
        onClose={jest.fn()}
      />,
    );

    await fireEvent.changeText(
      screen.getByTestId('tasks-quick-add-input'),
      'Check @unknownperson and [[Missing Doc]] soon',
    );
    // Neither unresolved token renders as a stripped chip.
    expect(screen.queryByTestId('tasks-quick-add-chips')).toBeNull();

    await fireEvent.press(screen.getByTestId('tasks-quick-add-submit'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/tasks',
        expect.objectContaining({
          body: expect.objectContaining({
            title: 'Check @unknownperson and [[Missing Doc]] soon',
          }),
        }),
      );
    });
    const sentBody = (postMock.mock.calls[0]?.[1] as { body?: Record<string, unknown> } | undefined)
      ?.body;
    expect(sentBody?.waiting_on).toBeUndefined();
    expect(sentBody?.links).toBeUndefined();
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

  it('S8: preserves typed Stage name input when background stages list refreshes', async () => {
    const initialStages = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done' }),
    ];
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    const view = await renderWithProviders(
      <TasksStageDialogs
        mode={{ kind: 'add' }}
        stages={initialStages}
        timezone="UTC"
        isOffline={false}
        onChangeMode={jest.fn()}
        onClose={jest.fn()}
      />,
      { queryClient },
    );

    await fireEvent.changeText(screen.getByTestId('tasks-stage-name-input'), 'Needs Review');
    expect(screen.getByTestId('tasks-stage-name-input').props.value).toBe('Needs Review');

    // Simulate background SSE refresh delivering a new stages array reference.
    await view.rerender(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 1024, height: 768 },
          insets: { top: 0, right: 0, bottom: 0, left: 0 },
        }}
      >
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialMode="light">
            <TasksStageDialogs
              mode={{ kind: 'add' }}
              stages={[...initialStages]}
              timezone="UTC"
              isOffline={false}
              onChangeMode={jest.fn()}
              onClose={jest.fn()}
            />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('tasks-stage-name-input').props.value).toBe('Needs Review');
    await view.unmount();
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

    const onSelectAll = jest.fn();
    const onComplete = jest.fn();
    const onSnooze = jest.fn();

    await renderWithProviders(
      <TasksBulkBar
        selectedTasks={selectedTasks}
        totalCount={4}
        stages={stages}
        today="2026-12-20"
        timezone="UTC"
        now={() => new Date('2026-12-20T10:00:00Z')}
        tagSuggestions={[
          { path: 'work', count: 5, note_count: 2, task_count: 3, drive_count: 0 },
          { path: 'release', count: 2, note_count: 0, task_count: 2, drive_count: 0 },
        ]}
        onSelectAll={onSelectAll}
        onComplete={onComplete}
        onSnooze={onSnooze}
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
    expect(screen.getByTestId('tasks-bulk-bar-select-all')).toBeTruthy();

    // Select all button fires onSelectAll.
    await fireEvent.press(screen.getByTestId('tasks-bulk-bar-select-all'));
    expect(onSelectAll).toHaveBeenCalledTimes(1);

    // 1. Primary actions: Complete, Move, Delete.
    await fireEvent.press(screen.getByTestId('tasks-bulk-complete'));
    expect(onComplete).toHaveBeenCalledTimes(1);

    await fireEvent.press(screen.getByTestId('tasks-bulk-move'));
    await fireEvent.press(screen.getByTestId('tasks-bulk-move-stage-col_doing'));
    expect(onMove).toHaveBeenCalledWith(expect.objectContaining({ id: 'col_doing' }));

    await fireEvent.press(screen.getByTestId('tasks-bulk-delete'));
    expect(onDelete).toHaveBeenCalledTimes(1);

    // 2. ⋯ overflow -> Snooze… -> Tomorrow.
    await fireEvent.press(screen.getByTestId('tasks-bulk-bar-overflow-trigger'));
    await fireEvent.press(screen.getByTestId('tasks-bulk-snooze'));
    await fireEvent.press(screen.getByTestId('tasks-bulk-snooze-preset-tomorrow'));
    expect(onSnooze).toHaveBeenCalledWith('2026-12-21', undefined);

    // 3. ⋯ overflow -> Tag… -> shared #1112 TagPicker -> toggling #release invokes onTag(['release'], []).
    await fireEvent.press(screen.getByTestId('tasks-bulk-bar-overflow-trigger'));
    await fireEvent.press(screen.getByTestId('tasks-bulk-tag'));
    expect(screen.getByTestId('tasks-bulk-tag-picker')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('tasks-bulk-tag-picker-option-release'));
    expect(onTag).toHaveBeenCalledWith(['release'], []);
    await fireEvent.press(screen.getByTestId('tasks-bulk-tag-picker-backdrop'));

    // 4. ⋯ overflow -> Priority -> High.
    await fireEvent.press(screen.getByTestId('tasks-bulk-bar-overflow-trigger'));
    await fireEvent.press(screen.getByTestId('tasks-bulk-more-priority'));
    await fireEvent.press(screen.getByTestId('tasks-bulk-priority-high'));
    expect(onPriority).toHaveBeenCalledWith('high');

    // 5. ⋯ overflow -> Due date -> Clear due date.
    await fireEvent.press(screen.getByTestId('tasks-bulk-bar-overflow-trigger'));
    await fireEvent.press(screen.getByTestId('tasks-bulk-more-due-clear'));
    expect(onDueDate).toHaveBeenCalledWith('');

    // 6. ⋯ overflow -> Archive.
    await fireEvent.press(screen.getByTestId('tasks-bulk-bar-overflow-trigger'));
    await fireEvent.press(screen.getByTestId('tasks-bulk-more-archive'));
    expect(onArchive).toHaveBeenCalledTimes(1);

    // Single-only detail actions are NOT shown in batch (2 selected) mode.
    await fireEvent.press(screen.getByTestId('tasks-bulk-bar-overflow-trigger'));
    expect(screen.queryByTestId('tasks-bulk-waiting-on')).toBeNull();
    expect(screen.queryByTestId('tasks-bulk-copy-ref')).toBeNull();
    expect(screen.queryByTestId('tasks-bulk-convert-subtask')).toBeNull();
    await fireEvent.press(screen.getByTestId('tasks-bulk-bar-overflow-close'));

    // Clear selection.
    await fireEvent.press(screen.getByTestId('tasks-bulk-bar-clear'));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it('#1214 AC3: exposes single-select detail parity (Waiting On, Copy ref, Convert to subtask / Promote to task, Reopen) and avoids double insets.bottom inside BottomChromeInsetProvider', async () => {
    resetToastStore();
    (Clipboard.setStringAsync as jest.Mock).mockClear();

    const stages = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done' }),
    ];
    const openTask = makeTask({ id: 'tsk_s1', ref: 'T-41', title: 'Draft memo' });
    const parentCandidate = makeTask({ id: 'tsk_s2', ref: 'T-42', title: 'Q4 launch' });
    const doneSubtask = makeTask({
      id: 'tsk_sub_1',
      ref: 'T-43',
      title: 'Verify copy',
      parent_id: 'tsk_s2',
      parent_title: 'Q4 launch',
      completed_at: '2026-12-20T09:00:00Z',
    });

    const onAddWaitingOn = jest.fn(async () => null);
    const onRemoveWaitingOn = jest.fn();
    const onConvertToSubtask = jest.fn();
    const onPromoteToTask = jest.fn();
    const onReopen = jest.fn();

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const view = await render(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 47, right: 0, bottom: 34, left: 0 },
        }}
      >
        <QueryClientProvider client={qc}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <BottomChromeInsetProvider height={56} consumesBottomSafeArea={true}>
              <TasksBulkBar
                selectedTasks={[openTask]}
                totalCount={2}
                allTasks={[openTask, parentCandidate]}
                stages={stages}
                today="2026-12-20"
                timezone="UTC"
                onSelectAll={jest.fn()}
                onComplete={jest.fn()}
                onReopen={onReopen}
                onSnooze={jest.fn()}
                onMove={jest.fn()}
                onTag={jest.fn()}
                onPriority={jest.fn()}
                onDueDate={jest.fn()}
                onArchive={jest.fn()}
                onDelete={jest.fn()}
                onAddWaitingOn={onAddWaitingOn}
                onRemoveWaitingOn={onRemoveWaitingOn}
                onConvertToSubtask={onConvertToSubtask}
                onPromoteToTask={onPromoteToTask}
                onClear={jest.fn()}
              />
            </BottomChromeInsetProvider>
            <ToastHost />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    // Double insets.bottom fix: paddingBottom is spacing.sm (8), NOT 34 when BottomTabBar owns bottom safe area.
    const barStyle = StyleSheet.flatten(screen.getByTestId('tasks-bulk-bar').props.style);
    expect(barStyle.paddingBottom).toBeLessThan(34);

    // 1. Copy ref copies T-41 and surfaces confirmation toast.
    await fireEvent.press(screen.getByTestId('tasks-bulk-bar-overflow-trigger'));
    expect(screen.getByTestId('tasks-bulk-waiting-on')).toBeTruthy();
    expect(screen.getByTestId('tasks-bulk-copy-ref')).toBeTruthy();
    expect(screen.getByTestId('tasks-bulk-convert-subtask')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('tasks-bulk-copy-ref'));
    await waitFor(() => {
      expect(Clipboard.setStringAsync).toHaveBeenCalledWith('T-41');
      expect(screen.getByText('Copied T-41')).toBeTruthy();
    });

    // 2. Waiting On… opens TaskWaitingOnPicker directly and adds a blocker.
    await fireEvent.press(screen.getByTestId('tasks-bulk-bar-overflow-trigger'));
    await fireEvent.press(screen.getByTestId('tasks-bulk-waiting-on'));
    await waitFor(() => {
      expect(screen.getByTestId('task-waiting-picker-modal')).toBeTruthy();
    });
    await fireEvent.changeText(screen.getByTestId('task-waiting-search-input'), 'Legal review');
    await fireEvent.press(screen.getByTestId('task-waiting-option-text'));
    await waitFor(() => {
      expect(onAddWaitingOn).toHaveBeenCalledWith(
        openTask,
        { kind: 'text', target_id: 'Legal review', label: 'Legal review' },
        expect.objectContaining({ label: 'Legal review' }),
      );
    });

    // 3. Convert to subtask… opens parent picker and converts openTask into subtask of parentCandidate.
    await fireEvent.press(screen.getByTestId('tasks-bulk-bar-overflow-trigger'));
    await fireEvent.press(screen.getByTestId('tasks-bulk-convert-subtask'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-bulk-subtask-parent-tsk_s2')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('tasks-bulk-subtask-parent-tsk_s2'));
    expect(onConvertToSubtask).toHaveBeenCalledWith(openTask, parentCandidate);

    await view.unmount();

    // 4. Selecting a completed subtask shows Reopen on primary slot and Promote to task in overflow!
    const subView = await renderWithProviders(
      <TasksBulkBar
        selectedTasks={[doneSubtask]}
        totalCount={1}
        allTasks={[openTask, parentCandidate, doneSubtask]}
        stages={stages}
        today="2026-12-20"
        timezone="UTC"
        onComplete={jest.fn()}
        onReopen={onReopen}
        onMove={jest.fn()}
        onTag={jest.fn()}
        onPriority={jest.fn()}
        onDueDate={jest.fn()}
        onArchive={jest.fn()}
        onDelete={jest.fn()}
        onConvertToSubtask={onConvertToSubtask}
        onPromoteToTask={onPromoteToTask}
        onClear={jest.fn()}
      />,
    );

    expect(screen.getByLabelText('Reopen 1 task')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('tasks-bulk-complete'));
    expect(onReopen).toHaveBeenCalledTimes(1);

    await fireEvent.press(screen.getByTestId('tasks-bulk-bar-overflow-trigger'));
    expect(screen.getByTestId('tasks-bulk-promote-task')).toBeTruthy();
    expect(screen.queryByTestId('tasks-bulk-convert-subtask')).toBeNull();
    await fireEvent.press(screen.getByTestId('tasks-bulk-promote-task'));
    expect(onPromoteToTask).toHaveBeenCalledWith(doneSubtask);
    await subView.unmount();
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

    // Sunken waiting surface on blocked card t2 vs elevated on t1 (Flat Architectural: crisp 4pt corners, no card drop shadow).
    const lightTokens = getPaletteTokens('graphite', 'light');
    const blockedStyle = StyleSheet.flatten(screen.getByTestId('tasks-board-card-tsk_2').props.style);
    const plainStyle = StyleSheet.flatten(screen.getByTestId('tasks-board-card-tsk_1').props.style);
    expect(blockedStyle.backgroundColor).toBe(lightTokens.colors.waitingSurface);
    expect(blockedStyle.shadowOpacity).toBeUndefined();
    expect(plainStyle.backgroundColor).toBe(lightTokens.colors.bgElevated);
    expect(plainStyle.shadowOpacity).toBeUndefined();
    expect(plainStyle.borderRadius).toBe(4);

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
    await fireEvent(screen.getByTestId('tasks-board-card-tsk_2'), 'layout', {
      nativeEvent: { layout: { x: 0, y: 120, width: 270, height: 100 } },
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

    // Concrete Flat Architectural tablet Board framing in Light & Dark modes.
    for (const mode of ['light', 'dark'] as const) {
      const flatV = await renderWithProviders(
        <TasksBoardView
          stages={stages}
          tasks={[t1]}
          today="2026-12-20"
          selectedTaskIds={new Set()}
          onToggleComplete={jest.fn()}
          onMoveTask={jest.fn()}
        />,
        { width: 1024, height: 768, mode },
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

  it('B1/S5/S6: measures non-zero window offset (NavigationRail + ShellHeader + Inset padding) for accurate drops & Make subtask, locks board scroll during drag, and translates lifted Card', async () => {
    const stages = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' }),
      makeStage({ id: 'col_doing', name: 'In Progress', role: undefined, position: 'a1' }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done', position: 'a2' }),
    ];
    const t1 = makeTask({ id: 'tsk_1', ref: 'T-01', column_id: 'col_inbox', title: 'Alpha' });
    const t2 = makeTask({ id: 'tsk_2', ref: 'T-02', column_id: 'col_doing', title: 'Beta' });
    const t3 = makeTask({ id: 'tsk_3', ref: 'T-03', column_id: 'col_doing', title: 'Gamma' });

    const onMoveTask = jest.fn();
    const onMakeSubtask = jest.fn();

    // Simulate realistic tablet window origin offset by NavigationRail (x=72) and ShellHeader+Toolbar (y=120).
    const measureSpy = jest
      .spyOn(View.prototype, 'measureInWindow')
      .mockImplementation((cb: unknown) => {
        if (typeof cb === 'function') {
          (cb as (x: number, y: number, w: number, h: number) => void)(72, 120, 952, 648);
        }
      });
    try {

    const view = await renderWithProviders(
      <TasksBoardView
        stages={stages}
        tasks={[t1, t2, t3]}
        today="2026-12-20"
        selectedTaskIds={new Set()}
        nestHoldMs={0}
        onToggleComplete={jest.fn()}
        onMoveTask={onMoveTask}
        onMakeSubtask={onMakeSubtask}
      />,
      { width: 1024, height: 768, surface: 'inset', mode: 'light' },
    );

    await fireEvent(screen.getByTestId('tasks-board-host'), 'layout', {
      nativeEvent: { layout: { x: 0, y: 0, width: 952, height: 648 } },
    });

    // Measure cards in col_doing: each 100pt tall.
    await fireEvent(screen.getByTestId('tasks-board-card-tsk_2'), 'layout', {
      nativeEvent: { layout: { x: 0, y: 0, width: 270, height: 100 } },
    });
    await fireEvent(screen.getByTestId('tasks-board-card-tsk_3'), 'layout', {
      nativeEvent: { layout: { x: 0, y: 0, width: 270, height: 100 } },
    });

    // Under Inset (boardPad=12, gap=12, colWidth=296 -> stageStep=308):
    // col_inbox window X: [72+12=84 .. 380], col_doing window X: [392 .. 688], col_done window X: [700 .. 996].
    // Card t3 in col_doing: localY starts at 8 + 100 + 8 = 116..216, middle 50% is 141..191.
    // Window Y for t3 center: 120 (windowY) + 12 (Inset top pad) + 52 (header) + 166 (card center) = 350!
    const t1Drag = getMockGesture('tasks-board-card-drag-tsk_1');
    await act(async () => {
      t1Drag.handlers.onStart?.({ x: 150, y: 200, absoluteX: 150, absoluteY: 200 });
      t1Drag.handlers.onUpdate?.({
        x: 500,
        y: 350,
        absoluteX: 500,
        absoluteY: 350,
        translationX: 350,
        translationY: 150,
      });
    });

    // S5: Both outer horizontal Board FlatList and vertical Stage FlatList lock scroll while dragging.
    expect(screen.getByTestId('tasks-board-view').props.scrollEnabled).toBe(false);
    expect(screen.getByTestId('tasks-board-stage-list-col_inbox').props.scrollEnabled).toBe(false);

    // S6: Lifted Card tsk_1 visually translates with the finger.
    const liftedStyle = StyleSheet.flatten(screen.getByTestId('tasks-board-card-tsk_1').props.style);
    expect(liftedStyle.transform).toEqual(
      expect.arrayContaining([{ translateX: 350 }, { translateY: 150 }]),
    );

    // B1: Holding at window (500, 350) lands accurately on tsk_3 inside col_doing (NOT tsk_2 or col_done)!
    await waitFor(() => {
      expect(screen.getByTestId('tasks-board-make-subtask-badge-tsk_3')).toBeTruthy();
    });

    await act(async () => {
      t1Drag.handlers.onEnd?.(
        {
          x: 500,
          y: 350,
          absoluteX: 500,
          absoluteY: 350,
          translationX: 350,
          translationY: 150,
        },
        true,
      );
      t1Drag.handlers.onFinalize?.({}, true);
    });
    expect(onMakeSubtask).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'tsk_1' }),
      expect.objectContaining({ id: 'tsk_3' }),
    );
    // Scroll unlocks cleanly after drag ends.
    expect(screen.getByTestId('tasks-board-view').props.scrollEnabled).toBe(true);

    // Dropping at windowX = 760 lands in col_done (NOT col_doing).
    await fireLongPressDrag('tasks-board-card-drag-tsk_1', {
      startX: 150,
      startY: 200,
      updates: [{ translationX: 610, translationY: 0, absoluteX: 760, absoluteY: 220 }],
      end: { translationX: 610, translationY: 0, absoluteX: 760, absoluteY: 220 },
    });
    expect(onMoveTask).toHaveBeenCalledWith(
      expect.objectContaining({
        task: expect.objectContaining({ id: 'tsk_1' }),
        targetStage: expect.objectContaining({ id: 'col_done' }),
        movesIntoDone: true,
      }),
    );

    await view.unmount();
    } finally {
      measureSpy.mockReset();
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
    if (route === '/api/v1/contacts') {
      return okResponse({
        items: [{ id: 'cnt_dana', display_name: 'Dana Whitfield', first_name: 'Dana', last_name: 'Whitfield' }],
        has_more: false,
        next_cursor: null,
      });
    }
    if (route === '/api/v1/contacts/search' || route === '/api/v1/tasks/search') {
      return okResponse({ items: [], has_more: false, next_cursor: null });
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

    // Bulk Tag via shared TagPicker (in ⋯ overflow) -> calls POST /api/v1/tasks/bulk with action: 'tag'.
    await fireEvent.press(screen.getByTestId('tasks-bulk-bar-overflow-trigger'));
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
    await fireEvent.press(screen.getByTestId('tasks-bulk-tag-picker-backdrop'));
    await fireEvent.press(screen.getByTestId('tasks-bulk-bar-clear'));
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

    // S4: Switching Sort to Due date (non-manual) and dragging across Stages omits before_id/after_id (sends ONLY column_id)!
    api.postMock.mockClear();
    await fireEvent.press(screen.getByTestId('tasks-toolbar-sort-trigger'));
    await fireEvent.press(screen.getByTestId('tasks-toolbar-sort-option-due'));
    // Drag tsk_1 (in col_inbox) down across col_inbox's 2 rows + col_doing header into col_doing.
    await fireLongPressDrag('task-list-drag-tsk_1', {
      updates: [{ translationX: 0, translationY: 185 }],
      end: { translationX: 0, translationY: 185 },
    });
    await waitFor(() => {
      expect(api.postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/move',
        expect.objectContaining({
          params: expect.objectContaining({ path: { id: 'tsk_1' } }),
          body: { column_id: 'col_doing' },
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

  it('#1149: tablet Board renders orange drop-after bar below the last card and wraps checkboxes in TaskCheckMotion', async () => {
    const t1 = makeTask({
      id: 'tsk_same_1',
      task_number: 1,
      ref: 'T-01',
      title: 'First in stage',
      column_id: 'col_inbox',
      due_date: '2026-12-22',
    });
    const t2 = makeTask({
      id: 'tsk_same_2',
      task_number: 2,
      ref: 'T-02',
      title: 'Second in stage',
      column_id: 'col_inbox',
      due_date: '2026-12-21',
    });
    const stages = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done' }),
    ];

    const onMoveTask = jest.fn();
    const boardView = await renderWithProviders(
      <TasksBoardView
        stages={stages}
        tasks={[t1, t2]}
        today="2026-12-20"
        onToggleComplete={jest.fn()}
        onMoveTask={onMoveTask}
      />,
      { width: 1024, height: 768, surface: 'inset', mode: 'light' },
    );

    expect(screen.getByTestId('tasks-board-check-motion-tsk_same_1')).toBeTruthy();

    const boardDragGesture = getMockGesture('tasks-board-card-drag-tsk_same_1');
    await act(async () => {
      boardDragGesture.handlers.onStart?.({
        x: 140,
        y: 110,
        absoluteX: 140,
        absoluteY: 110,
        translationX: 0,
        translationY: 0,
        velocityX: 0,
        velocityY: 0,
      });
      boardDragGesture.handlers.onUpdate?.({
        x: 140,
        y: 330,
        absoluteX: 140,
        absoluteY: 330,
        translationX: 0,
        translationY: 220,
        velocityX: 0,
        velocityY: 0,
      });
    });

    expect(screen.getByTestId('tasks-board-drop-after-tsk_same_2')).toBeTruthy();

    await act(async () => {
      boardDragGesture.handlers.onEnd?.({
        x: 140,
        y: 330,
        absoluteX: 140,
        absoluteY: 330,
        translationX: 0,
        translationY: 220,
        velocityX: 0,
        velocityY: 0,
      });
    });
    expect(onMoveTask).toHaveBeenCalledWith(
      expect.objectContaining({
        task: t1,
        targetStage: stages[0],
        afterId: 'tsk_same_2',
      }),
    );
    await boardView.unmount();
  });

  it('#1149: Tasks List shows orange drop bar during intra-Stage drag under non-manual sort and notifies user when switching to Manual', async () => {
    const api = createMockTasksScreenApi();
    const t1 = makeTask({
      id: 'tsk_same_1',
      task_number: 1,
      ref: 'T-01',
      title: 'First in stage',
      column_id: 'col_inbox',
      due_date: '2026-12-22',
    });
    const t2 = makeTask({
      id: 'tsk_same_2',
      task_number: 2,
      ref: 'T-02',
      title: 'Second in stage',
      column_id: 'col_inbox',
      due_date: '2026-12-21',
    });
    const stages = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done' }),
    ];

    (api.getMock as jest.Mock).mockImplementation(async (route: string) => {
      if (route === '/api/v1/tasks/columns') {
        return okResponse({ items: stages });
      }
      if (route === '/api/v1/tasks') {
        return okResponse({ items: [t1, t2], has_more: false, next_cursor: null });
      }
      if (route === '/api/v1/tasks/counts') {
        return okResponse({ all: 2, today: 0, upcoming: 0, archive: 0, trash: 0 });
      }
      return okResponse({ items: [] });
    });

    const prefsStore = {
      filePath: '/tmp/tasks-list-prefs.json',
      scope: {
        instanceUrl: 'https://outpost.test',
        instanceKey: 'test',
        userId: 'usr_1',
        userKey: 'usr_1',
      },
      read: jest.fn(async () => ({ groupBy: 'stage' as const, sortBy: 'due' as const })),
      write: jest.fn(async () => undefined),
      clear: jest.fn(async () => undefined),
    };

    const listView = await renderWithProviders(
      <TasksScreen
        apiClient={api.apiClient}
        preferencesStore={prefsStore}
        timezone="UTC"
        now={() => new Date('2026-12-20T10:00:00Z')}
      />,
      { width: 390, height: 844, surface: 'inset', mode: 'light' },
    );

    await waitFor(() => {
      expect(screen.getByTestId('task-list-row-tsk_same_1')).toBeTruthy();
      expect(screen.getByTestId('task-list-row-tsk_same_2')).toBeTruthy();
    });

    // Under sortBy='due', t2 (Dec 21) is first and t1 (Dec 22) is second.
    // Drag t2 down past t1: orange drop-after bar appears and drop switches sort to Manual with notice!
    const listDragGesture = getMockGesture('task-list-drag-tsk_same_2');
    await act(async () => {
      listDragGesture.handlers.onStart?.({
        x: 120,
        y: 80,
        absoluteX: 120,
        absoluteY: 80,
        translationX: 0,
        translationY: 0,
        velocityX: 0,
        velocityY: 0,
      });
      listDragGesture.handlers.onUpdate?.({
        x: 120,
        y: 170,
        absoluteX: 120,
        absoluteY: 170,
        translationX: 0,
        translationY: 90,
        velocityX: 0,
        velocityY: 0,
      });
    });

    expect(screen.getByTestId('task-list-drop-after-tsk_same_1')).toBeTruthy();

    await act(async () => {
      listDragGesture.handlers.onEnd?.({
        x: 120,
        y: 170,
        absoluteX: 120,
        absoluteY: 170,
        translationX: 0,
        translationY: 90,
        velocityX: 0,
        velocityY: 0,
      });
    });

    await waitFor(() => {
      expect(api.postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/move',
        expect.objectContaining({
          params: expect.objectContaining({ path: { id: 'tsk_same_2' } }),
          body: expect.objectContaining({
            column_id: 'col_inbox',
            after_id: 'tsk_same_1',
          }),
        }),
      );
    });
    expect(screen.getByText('Switched sort to Manual to save order')).toBeTruthy();
    await listView.unmount();
  });

  it('#1214 AC3 & AC4: supports Select all, Bulk Complete+Undo, Bulk Snooze, and offline Bulk Delete cancel-by-ID Undo in TasksScreen', async () => {
    resetToastStore();
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-tasks-1214-bulk-'));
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
      const t1 = makeTask({ id: 'tsk_b1', ref: 'T-91', column_id: 'col_inbox', title: 'Alpha task', etag: '"b-1"' });
      const t2 = makeTask({ id: 'tsk_b2', ref: 'T-92', column_id: 'col_inbox', title: 'Beta task', etag: '"b-2"' });
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      queryClient.setQueryData(TASKS_QUERY_KEYS.stages('UTC'), [
        makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
        makeStage({ id: 'col_done', name: 'Done', role: 'done' }),
      ]);
      queryClient.setQueryData(TASKS_QUERY_KEYS.list('all', 'UTC', []), [t1, t2]);

      const view = await render(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 20, right: 0, bottom: 20, left: 0 },
          }}
        >
          <QueryClientProvider client={queryClient}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <TasksScreen
                apiClient={null}
                queueEngine={queueEngine}
                stagingStore={stagingStore}
                isOffline={true}
                timezone="UTC"
                now={() => new Date('2026-12-20T10:00:00Z')}
              />
              <ToastHost />
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId('task-list-row-tsk_b1')).toBeTruthy();
        expect(screen.getByTestId('task-list-row-tsk_b2')).toBeTruthy();
      });

      // Enter selection on t1, then press Select all -> selects both tasks!
      await fireLongPressDrag('task-list-drag-tsk_b1', {
        end: { translationX: 0, translationY: 0 },
      });
      await waitFor(() => {
        expect(screen.getByText('1 selected')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('tasks-bulk-bar-select-all'));
      expect(screen.getByText('2 selected')).toBeTruthy();

      // Bulk Snooze offline -> queues TASK_SNOOZE for both tasks.
      await fireEvent.press(screen.getByTestId('tasks-bulk-bar-overflow-trigger'));
      await fireEvent.press(screen.getByTestId('tasks-bulk-snooze'));
      await fireEvent.press(screen.getByTestId('tasks-bulk-snooze-preset-tomorrow'));
      await waitFor(() => {
        expect(screen.getByText('Snoozed 2 tasks · Offline')).toBeTruthy();
      });

      // Re-select both tasks and Bulk Delete offline -> shows "Moved 2 tasks to Trash · Offline"
      // and tapping Undo cancels BOTH queued delete mutation IDs and restores both rows!
      await fireLongPressDrag('task-list-drag-tsk_b1', {
        end: { translationX: 0, translationY: 0 },
      });
      await fireEvent.press(screen.getByTestId('tasks-bulk-bar-select-all'));
      await fireEvent.press(screen.getByTestId('tasks-bulk-delete'));

      await waitFor(() => {
        expect(screen.getByText('Moved 2 tasks to Trash · Offline')).toBeTruthy();
        expect(screen.queryByTestId('task-list-row-tsk_b1')).toBeNull();
        expect(screen.queryByTestId('task-list-row-tsk_b2')).toBeNull();
      });

      const snapBeforeUndo = await queueEngine.refreshSnapshot();
      expect(
        snapBeforeUndo.items.filter((i) => i.action === TASK_PENDING_ACTIONS.TASK_DELETE),
      ).toHaveLength(2);

      await fireEvent.press(screen.getByLabelText('Undo'));
      await waitFor(() => {
        expect(screen.getByTestId('task-list-row-tsk_b1')).toBeTruthy();
        expect(screen.getByTestId('task-list-row-tsk_b2')).toBeTruthy();
      });

      const snapAfterUndo = await queueEngine.refreshSnapshot();
      expect(
        snapAfterUndo.items.filter((i) => i.action === TASK_PENDING_ACTIONS.TASK_DELETE),
      ).toHaveLength(0);

      await view.unmount();
    } finally {
      await durableStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('#1214 critic #5 & #6: partial bulk Snooze failure keeps failed task selected and toasts the succeeded task title', async () => {
    resetToastStore();
    const failTask = makeTask({
      id: 'tsk_p_fail',
      ref: 'T-101',
      column_id: 'col_inbox',
      title: 'Failing task',
      etag: '"p-1"',
    });
    const okTask = makeTask({
      id: 'tsk_p_ok',
      ref: 'T-102',
      column_id: 'col_inbox',
      title: 'Succeeded task',
      etag: '"p-2"',
    });
    const stages = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done' }),
    ];

    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/tasks/columns') return okResponse({ items: stages });
        if (route === '/api/v1/tasks') {
          return okResponse({ items: [failTask, okTask], has_more: false, next_cursor: null });
        }
        return okResponse({ items: [] });
      }),
      POST: jest.fn(async (route: string, opts?: { params?: { path?: { id?: string } } }) => {
        if (route === '/api/v1/tasks/{id}/snooze') {
          if (opts?.params?.path?.id === 'tsk_p_fail') {
            throw new Error('Conflict on failing task');
          }
          return okResponse({ ...okTask, due_date: '2026-12-21' });
        }
        return okResponse({});
      }),
      DELETE: jest.fn(),
    } as unknown as OutpostApiClient;

    const view = await renderWithProviders(
      <TasksScreen
        apiClient={apiClient}
        timezone="UTC"
        now={() => new Date('2026-12-20T10:00:00Z')}
      />,
      { width: 390, height: 844 },
    );

    await waitFor(() => {
      expect(screen.getByTestId('task-list-row-tsk_p_fail')).toBeTruthy();
      expect(screen.getByTestId('task-list-row-tsk_p_ok')).toBeTruthy();
    });

    await fireLongPressDrag('task-list-drag-tsk_p_fail', {
      end: { translationX: 0, translationY: 0 },
    });
    await fireEvent.press(screen.getByTestId('tasks-bulk-bar-select-all'));
    expect(screen.getByText('2 selected')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('tasks-bulk-bar-overflow-trigger'));
    await fireEvent.press(screen.getByTestId('tasks-bulk-snooze'));
    await fireEvent.press(screen.getByTestId('tasks-bulk-snooze-preset-tomorrow'));

    // Failed task stays selected (1 selected), and success toast names the succeeded task!
    await waitFor(() => {
      expect(screen.getByText('Snoozed · Succeeded task')).toBeTruthy();
      expect(screen.getByText('Conflict on failing task')).toBeTruthy();
      expect(screen.getByText('1 selected')).toBeTruthy();
    });
    await view.unmount();
  });
});





