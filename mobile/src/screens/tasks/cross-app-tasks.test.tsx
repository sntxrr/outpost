import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Alert, Dimensions } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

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
  recordRecentOpenedItem,
  upsertTasksFromResources,
  type CacheStore,
  type DurableStore,
  type DurableWave2StagingStore,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { ThemeProvider, type ResolvedColorMode, type SurfaceStyle } from '@/theme';

import { CalendarEventDetailPane, CalendarScreen } from '@/screens/calendar';
import { AddToTasksSheet } from './AddToTasksSheet';
import { LinkedTasksSection } from './LinkedTasksSection';
import { TaskLinkPicker } from './TaskLinkPicker';
import { optimisticallyMoveTaskInListCore } from './task-mutations';
import {
  TASKS_QUERY_KEYS,
  executeAddToTaskLink,
  executeTaskComplete,
  executeTaskUncomplete,
  executeUndoAddToTaskLink,
  fetchMultiLinkedTasks,
  selectLinkedTargetIds,
} from './tasks-queries';
import {
  formatTaskDueLabel,
  type TaskColumnResource,
  type TaskResource,
} from './types';

jest.mock('@/markdown-editor/MarkdownEditorDom', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ReactMod = require('react') as typeof import('react');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { View } = require('react-native') as typeof import('react-native');
  return {
    __esModule: true,
    default: ReactMod.forwardRef(function MockDom(_props: unknown, _ref: unknown) {
      return ReactMod.createElement(View, { testID: 'mock-markdown-dom' });
    }),
  };
});

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

const TEST_STAGES: readonly TaskColumnResource[] = [
  {
    id: 'col_inbox',
    name: 'Inbox',
    role: 'inbox',
    position: 'a0',
    task_count: 0,
    etag: '"c1"',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  },
  {
    id: 'col_progress',
    name: 'In Progress',
    position: 'a1',
    task_count: 0,
    etag: '"c2"',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  },
  {
    id: 'col_done',
    name: 'Done',
    role: 'done',
    position: 'a2',
    task_count: 0,
    etag: '"c3"',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  },
];

function makeTask(overrides: Partial<TaskResource> = {}): TaskResource {
  return {
    id: 'tsk_12',
    task_number: 12,
    ref: 'T-12',
    column_id: 'col_inbox',
    position: 'a0',
    title: 'Send Q4 proposal',
    description: '',
    priority: 'medium',
    has_recurrence: false,
    version: 1,
    etag: '"v1"',
    created_at: '2026-12-10T09:00:00Z',
    updated_at: '2026-12-10T09:00:00Z',
    ...overrides,
  };
}

async function renderWithProviders(
  ui: React.ReactElement,
  options?: {
    readonly queryClient?: QueryClient;
    readonly surface?: SurfaceStyle;
    readonly colorMode?: ResolvedColorMode;
  },
) {
  const queryClient =
    options?.queryClient ??
    new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 0 },
        mutations: { retry: false },
      },
    });
  const view = await render(
    <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
      <ThemeProvider
        initialMode={options?.colorMode ?? 'light'}
      >
        <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>
      </ThemeProvider>
    </SafeAreaProvider>,
  );
  return { ...view, queryClient };
}

interface OfflineEnv {
  readonly dir: string;
  readonly durable: DurableStore;
  readonly cache: CacheStore;
  readonly queueEngine: PendingChangesEngine;
  readonly stagingStore: DurableWave2StagingStore;
  cleanup: () => Promise<void>;
}

async function createOfflineEnv(): Promise<OfflineEnv> {
  const dir = await mkdtemp(path.join(tmpdir(), 'outpost-cross-app-'));
  const driver = createNodeSqliteDriver();
  const durable = await openDurableDatabase({ driver, dbPath: path.join(dir, 'durable.db') });
  const { store: cache } = await openCacheDatabase({ driver, dbPath: path.join(dir, 'cache.db') });
  const stagingStore = createDurableWave2StagingStore({ durableStore: durable });
  const registry = createPendingChangesRegistry();
  registerTaskReplayRules(registry, { stagingStore, durableStore: durable });
  const queueEngine = createPendingChangesEngine({
    instanceUrl: 'https://demo.outpost.test',
    durableStore: durable,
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
  return {
    dir,
    durable,
    cache,
    queueEngine,
    stagingStore,
    async cleanup() {
      await queueEngine.stop();
      await cache.close();
      await durable.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe('LinkedTasksSection (#1126)', () => {
  beforeEach(() => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 390,
      height: 844,
      scale: 2,
      fontScale: 1,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('queries linked Tasks under ["tasks", ...] keys, toggles inline checkboxes online & offline, and opens the Task sheet in one tap', async () => {
    const t1 = makeTask({
      id: 'tsk_12',
      ref: 'T-12',
      title: 'Finalize Q4 deck',
      due_date: '2026-12-20',
      links: [{ kind: 'email', target_id: 'msg_1', title: 'Q4 Deck', status: 'live' }],
    });
    const t2 = makeTask({
      id: 'tsk_15',
      task_number: 15,
      ref: 'T-15',
      title: 'Recurring sync notes',
      has_recurrence: true,
      due_date: '2026-12-20',
      recurrence: { frequency: 'weekly', interval: 1 },
      links: [{ kind: 'email', target_id: 'msg_2', title: 'Q4 Deck', status: 'live' }],
    });
    let currentT1 = { ...t1 };

    const completeCalls: string[] = [];
    const uncompleteCalls: string[] = [];

    const apiClient = {
      GET: jest.fn(async (url: string, init?: { params?: { path?: { id?: string }; query?: Record<string, string> } }) => {
        if (url === '/api/v1/tasks/linked') {
          const targetId = init?.params?.query?.target_id;
          if (targetId === 'msg_1') {
            return { data: { items: [currentT1] }, response: { ok: true, status: 200 } };
          }
          if (targetId === 'msg_2') {
            return { data: { items: [currentT1, t2] }, response: { ok: true, status: 200 } };
          }
          return { data: { items: [] }, response: { ok: true, status: 200 } };
        }
        if (url === '/api/v1/tasks/{id}') {
          const id = init?.params?.path?.id;
          if (id === 'tsk_12' || id === 'T-12') {
            return { data: currentT1, response: { ok: true, status: 200 } };
          }
          return { data: t2, response: { ok: true, status: 200 } };
        }
        if (url === '/api/v1/tasks/columns') {
          return { data: { items: TEST_STAGES }, response: { ok: true, status: 200 } };
        }
        return { data: { items: [] }, response: { ok: true, status: 200 } };
      }),
      POST: jest.fn(async (url: string, init?: { params?: { path?: { id?: string } } }) => {
        if (url === '/api/v1/tasks/{id}/complete') {
          const id = init?.params?.path?.id ?? '';
          completeCalls.push(id);
          currentT1 = {
            ...currentT1,
            column_id: 'col_done',
            completed_at: '2026-12-20T10:00:00Z',
            version: 2,
            etag: '"v2"',
          };
          return { data: currentT1, response: { ok: true, status: 200 } };
        }
        if (url === '/api/v1/tasks/{id}/uncomplete') {
          const id = init?.params?.path?.id ?? '';
          uncompleteCalls.push(id);
          currentT1 = {
            ...currentT1,
            column_id: 'col_inbox',
            completed_at: undefined,
            version: 3,
            etag: '"v3"',
          };
          return { data: currentT1, response: { ok: true, status: 200 } };
        }
        return { data: {}, response: { ok: true, status: 200 } };
      }),
    } as unknown as OutpostApiClient;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
    });

    const view = await renderWithProviders(
      <LinkedTasksSection
        kind="email"
        targetIds={['msg_1', 'msg_2']}
        today="2026-12-20"
        timezone="UTC"
        stages={TEST_STAGES}
        apiClient={apiClient}
      />,
      { queryClient },
    );

    await waitFor(() => {
      expect(screen.getByTestId('linked-task-row-T-12')).toBeTruthy();
      expect(screen.getByTestId('linked-task-row-T-15')).toBeTruthy();
    });

    // Query key lives under ['tasks', ...] so sync/invalidation.ts auto-invalidates it.
    const cachedKeys = queryClient
      .getQueryCache()
      .getAll()
      .map((q) => q.queryKey);
    expect(cachedKeys.some((k) => k[0] === TASKS_QUERY_KEYS.root[0] && k[1] === 'linked')).toBe(true);

    // Inline checkbox completes online
    await fireEvent.press(screen.getByTestId('linked-task-checkbox-T-12'));
    await waitFor(() => {
      expect(completeCalls).toEqual(['tsk_12']);
    });

    // Pressing again uncompletes online
    await fireEvent.press(screen.getByTestId('linked-task-checkbox-T-12'));
    await waitFor(() => {
      expect(uncompleteCalls).toEqual(['tsk_12']);
    });

    // One-tap opens the Task detail sheet
    await fireEvent.press(screen.getByTestId('linked-task-open-T-12'));
    await waitFor(() => {
      expect(screen.getByTestId('linked-task-detail-modal')).toBeTruthy();
    });
    await view.unmount();

    // Now prove offline inline completion queues through #1117 Pending Changes with recurring baseline!
    const env = await createOfflineEnv();
    try {
      const offlineQC = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
      });
      offlineQC.setQueryData(TASKS_QUERY_KEYS.linked('email', 'msg_2'), [t2]);
      const offlineView = await renderWithProviders(
        <LinkedTasksSection
          kind="email"
          targetId="msg_2"
          today="2026-12-20"
          timezone="UTC"
          stages={TEST_STAGES}
          apiClient={apiClient}
          queueEngine={env.queueEngine}
          stagingStore={env.stagingStore}
          isOffline
        />,
        { queryClient: offlineQC },
      );

      await waitFor(() => {
        expect(screen.getByTestId('linked-task-row-T-15')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('linked-task-checkbox-T-15'));

      await waitFor(async () => {
        const pending = await env.durable.listPendingChanges();
        expect(pending).toHaveLength(1);
        expect(pending[0]?.action).toBe(TASK_PENDING_ACTIONS.TASK_COMPLETE);
        const payload = pending[0]!.payload as Record<string, unknown>;
        expect(payload.serverTaskId).toBe('tsk_15');
        expect(payload.isRecurring).toBe(true);
        expect(payload.expectedDueDate).toBe('2026-12-20');
      });

      await offlineView.unmount();
    } finally {
      await env.cleanup();
    }
  });

  it('partitions Contact linked Tasks into Waiting on <Name> and Linked tasks with working inline checkboxes', async () => {
    const waitingTask = makeTask({
      id: 'tsk_wait',
      task_number: 20,
      ref: 'T-20',
      title: 'Waiting on Ada Lovelace for blueprints',
      is_blocked: true,
      waiting_on: [
        { kind: 'contact', target_id: 'cnt_ada', label: 'Ada Lovelace', status: 'live' },
      ],
    });
    const directTask = makeTask({
      id: 'tsk_link',
      task_number: 21,
      ref: 'T-21',
      title: 'Send thank-you note',
      links: [{ kind: 'contact', target_id: 'cnt_ada', title: 'Ada Lovelace', status: 'live' }],
    });

    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/tasks/linked') {
          return {
            data: { items: [waitingTask, directTask] },
            response: { ok: true, status: 200 },
          };
        }
        return { data: { items: [] }, response: { ok: true, status: 200 } };
      }),
    } as unknown as OutpostApiClient;

    const onOpenTask = jest.fn();
    const view = await renderWithProviders(
      <LinkedTasksSection
        kind="contact"
        targetId="cnt_ada"
        contactName="Ada Lovelace"
        today="2026-12-20"
        timezone="UTC"
        stages={TEST_STAGES}
        apiClient={apiClient}
        onOpenTask={onOpenTask}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('contact-waiting-on-tasks')).toBeTruthy();
      expect(screen.getByText('Waiting on Ada Lovelace')).toBeTruthy();
      expect(screen.getByTestId('linked-task-row-T-20')).toBeTruthy();
      expect(screen.getByTestId('linked-task-row-T-21')).toBeTruthy();
    });

    await fireEvent.press(screen.getByTestId('linked-task-open-T-20'));
    expect(onOpenTask).toHaveBeenCalledWith(expect.objectContaining({ id: 'tsk_wait', ref: 'T-20' }));
    await view.unmount();
  });
});

describe('AddToTasksSheet (#1126)', () => {
  beforeEach(() => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 390,
      height: 844,
      scale: 2,
      fontScale: 1,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('New task from Email attaches email link online & queues offline via Pending Changes', async () => {
    const postBodies: Record<string, unknown>[] = [];
    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/tasks/columns') {
          return { data: { items: TEST_STAGES }, response: { ok: true, status: 200 } };
        }
        return { data: { items: [] }, response: { ok: true, status: 200 } };
      }),
      POST: jest.fn(async (url: string, init?: { body?: Record<string, unknown> }) => {
        if (url === '/api/v1/tasks') {
          postBodies.push(init?.body ?? {});
          return {
            data: makeTask({
              id: 'tsk_new_email',
              ref: 'T-30',
              title: String(init?.body?.title ?? ''),
              links: [{ kind: 'email', target_id: 'msg_42', title: 'Q4 Budget', status: 'live' }],
            }),
            response: { ok: true, status: 201 },
          };
        }
        return { data: {}, response: { ok: true, status: 200 } };
      }),
    } as unknown as OutpostApiClient;

    const onClose = jest.fn();
    const view = await renderWithProviders(
      <AddToTasksSheet
        visible
        target={{ kind: 'email', id: 'msg_42', title: 'Q4 Budget Review' }}
        today="2026-12-20"
        timezone="UTC"
        stages={TEST_STAGES}
        apiClient={apiClient}
        onClose={onClose}
      />,
    );

    await fireEvent.press(screen.getByTestId('add-to-tasks-new-task'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-quick-add-input').props.value).toBe('Q4 Budget Review');
    });

    await fireEvent.press(screen.getByTestId('tasks-quick-add-submit'));
    await waitFor(() => {
      expect(postBodies).toHaveLength(1);
    });
    expect(postBodies[0]).toMatchObject({
      title: 'Q4 Budget Review',
      links: [{ kind: 'email', target_id: 'msg_42' }],
    });
    await view.unmount();

    // Offline New task queues through #1117 enqueueTaskCreate
    const env = await createOfflineEnv();
    try {
      const offlineView = await renderWithProviders(
        <AddToTasksSheet
          visible
          target={{ kind: 'email', id: 'msg_42', title: 'Offline Email Task' }}
          today="2026-12-20"
          timezone="UTC"
          stages={TEST_STAGES}
          queueEngine={env.queueEngine}
          stagingStore={env.stagingStore}
          isOffline
          onClose={jest.fn()}
        />,
      );

      await fireEvent.press(screen.getByTestId('add-to-tasks-new-task'));
      await waitFor(() => {
        expect(screen.getByTestId('tasks-quick-add-input').props.value).toBe('Offline Email Task');
      });
      await fireEvent.press(screen.getByTestId('tasks-quick-add-submit'));

      await waitFor(async () => {
        const pending = await env.durable.listPendingChanges();
        expect(pending).toHaveLength(1);
        expect(pending[0]?.action).toBe(TASK_PENDING_ACTIONS.TASK_CREATE);
        const payload = pending[0]!.payload as {
          task: { title: string; links?: { kind: string; target_id: string }[] };
        };
        expect(payload.task.title).toBe('Offline Email Task');
        expect(payload.task.links).toEqual([{ kind: 'email', target_id: 'msg_42' }]);
      });
      await offlineView.unmount();
    } finally {
      await env.cleanup();
    }
  });

  it('New task from Contact pre-fills "Waiting on @Name" with structured contact waiting_on and contact link', async () => {
    const postBodies: Record<string, unknown>[] = [];
    const apiClient = {
      GET: jest.fn(async () => ({ data: { items: [] }, response: { ok: true, status: 200 } })),
      POST: jest.fn(async (url: string, init?: { body?: Record<string, unknown> }) => {
        if (url === '/api/v1/tasks') {
          postBodies.push(init?.body ?? {});
          return {
            data: makeTask({
              id: 'tsk_wait_ada',
              ref: 'T-31',
              title: String(init?.body?.title ?? ''),
            }),
            response: { ok: true, status: 201 },
          };
        }
        return { data: {}, response: { ok: true, status: 200 } };
      }),
    } as unknown as OutpostApiClient;

    const view = await renderWithProviders(
      <AddToTasksSheet
        visible
        target={{ kind: 'contact', id: 'cnt_ada', title: 'Ada Lovelace' }}
        today="2026-12-20"
        timezone="UTC"
        stages={TEST_STAGES}
        apiClient={apiClient}
        onClose={jest.fn()}
      />,
    );

    await fireEvent.press(screen.getByTestId('add-to-tasks-new-task'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-quick-add-input').props.value).toBe(
        'Waiting on @Ada Lovelace',
      );
    });

    await fireEvent.press(screen.getByTestId('tasks-quick-add-submit'));
    await waitFor(() => {
      expect(postBodies).toHaveLength(1);
    });
    expect(postBodies[0]).toMatchObject({
      title: 'Waiting on Ada Lovelace',
      links: [{ kind: 'contact', target_id: 'cnt_ada' }],
      waiting_on: [{ kind: 'contact', target_id: 'cnt_ada' }],
    });
    await view.unmount();
  });

  it('New task from Calendar event and Birthday attaches one-way schedule following with interactive "Shows" chip', async () => {
    const postBodies: Record<string, unknown>[] = [];
    const apiClient = {
      GET: jest.fn(async () => ({ data: { items: [] }, response: { ok: true, status: 200 } })),
      POST: jest.fn(async (url: string, init?: { body?: Record<string, unknown> }) => {
        if (url === '/api/v1/tasks') {
          postBodies.push(init?.body ?? {});
          return {
            data: makeTask({ id: `tsk_f_${postBodies.length}`, ref: `T-4${postBodies.length}` }),
            response: { ok: true, status: 201 },
          };
        }
        return { data: {}, response: { ok: true, status: 200 } };
      }),
    } as unknown as OutpostApiClient;

    // 1) Calendar event with default "Shows 1 day before", changed to "Shows 3 days before"
    const eventView = await renderWithProviders(
      <AddToTasksSheet
        visible
        target={{
          kind: 'event',
          id: 'evt_launch',
          title: 'Product Launch',
          dueDate: '2026-12-28',
          dueTime: '14:00',
        }}
        today="2026-12-20"
        timezone="UTC"
        stages={TEST_STAGES}
        apiClient={apiClient}
        onClose={jest.fn()}
      />,
    );

    await fireEvent.press(screen.getByTestId('add-to-tasks-new-task'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-quick-add-chip-shows')).toBeTruthy();
      expect(screen.getByText('Shows 1 day before')).toBeTruthy();
    });

    // Cycle/pick lead time to 3 days before
    await fireEvent.press(screen.getByTestId('tasks-quick-add-chip-shows'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-quick-add-shows-option-3')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('tasks-quick-add-shows-option-3'));
    expect(screen.getByText('Shows 3 days before')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('tasks-quick-add-submit'));
    await waitFor(() => {
      expect(postBodies).toHaveLength(1);
    });
    expect(postBodies[0]).toMatchObject({
      title: 'Product Launch',
      due_date: '2026-12-28',
      due_time: '14:00',
      links: [{ kind: 'event', target_id: 'evt_launch' }],
      follow: { kind: 'event', event_id: 'evt_launch', show_days_before: 3 },
    });
    await eventView.unmount();

    // 2) Birthday with default "Shows 1 week before" and birthday title (not "Waiting on @")
    const bdayView = await renderWithProviders(
      <AddToTasksSheet
        visible
        target={{
          kind: 'contact',
          id: 'cnt_ada',
          title: "Ada Lovelace's birthday",
          isBirthday: true,
          dueDate: '2026-12-10',
        }}
        today="2026-12-01"
        timezone="UTC"
        stages={TEST_STAGES}
        apiClient={apiClient}
        onClose={jest.fn()}
      />,
    );

    await fireEvent.press(screen.getByTestId('add-to-tasks-new-task'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-quick-add-input').props.value).toBe(
        "Ada Lovelace's birthday",
      );
      expect(screen.getByText('Shows 1 week before')).toBeTruthy();
    });

    await fireEvent.press(screen.getByTestId('tasks-quick-add-submit'));
    await waitFor(() => {
      expect(postBodies).toHaveLength(2);
    });
    expect(postBodies[1]).toMatchObject({
      title: "Ada Lovelace's birthday",
      due_date: '2026-12-10',
      links: [{ kind: 'contact', target_id: 'cnt_ada' }],
      follow: { kind: 'birthday', contact_id: 'cnt_ada', show_days_before: 7 },
    });
    await bdayView.unmount();
  });

  it('Add to a task… lists Today, recently opened from cache.db, live search, links online/offline, and shows "Linked to T-12 · Undo" toast', async () => {
    const env = await createOfflineEnv();
    try {
      const tToday = makeTask({
        id: 'tsk_12',
        task_number: 12,
        ref: 'T-12',
        title: 'Ship Wave 2 release',
        due_date: '2026-12-20',
      });
      const tRecent = makeTask({
        id: 'tsk_18',
        task_number: 18,
        ref: 'T-18',
        title: 'Review mobile spec',
      });
      const tSearchOnly = makeTask({
        id: 'tsk_29',
        task_number: 29,
        ref: 'T-29',
        title: 'Quarterly tax filing',
      });

      await recordRecentOpenedItem(env.cache, {
        pillar: 'tasks',
        itemId: 'tsk_18',
        title: 'Review mobile spec',
        subtitle: 'T-18',
        metadata: { ref: 'T-18' },
      });
      await upsertTasksFromResources(env.cache, [tToday, tRecent, tSearchOnly]);

      const patchBodies: { id: string; body: Record<string, unknown> }[] = [];
      let currentT12 = { ...tToday };

      const apiClient = {
        GET: jest.fn(async (url: string, init?: { params?: { path?: { id?: string }; query?: Record<string, string> } }) => {
          if (url === '/api/v1/tasks') {
            const viewParam = init?.params?.query?.view;
            if (viewParam === 'today') {
              return { data: { items: [currentT12] }, response: { ok: true, status: 200 } };
            }
            return { data: { items: [currentT12, tRecent, tSearchOnly] }, response: { ok: true, status: 200 } };
          }
          if (url === '/api/v1/tasks/linked') {
            return { data: { items: [] }, response: { ok: true, status: 200 } };
          }
          if (url === '/api/v1/tasks/search') {
            const q = (init?.params?.query?.q ?? '').toLowerCase();
            const hits = [currentT12, tRecent, tSearchOnly]
              .filter((t) => t.title.toLowerCase().includes(q) || t.ref.toLowerCase().includes(q))
              .map((t) => ({
                id: t.id,
                ref: t.ref,
                title: t.title,
                column_id: t.column_id,
                column_name: 'Inbox',
                is_done: false,
                due_date: t.due_date,
              }));
            return { data: { items: hits, next_cursor: null, total_count: hits.length }, response: { ok: true, status: 200 } };
          }
          if (url === '/api/v1/tasks/{id}') {
            const id = init?.params?.path?.id;
            if (id === 'tsk_12') {
              return { data: currentT12, response: { ok: true, status: 200 } };
            }
            return { data: tSearchOnly, response: { ok: true, status: 200 } };
          }
          return { data: { items: [] }, response: { ok: true, status: 200 } };
        }),
        PATCH: jest.fn(async (url: string, init?: { params?: { path?: { id?: string } }; body?: Record<string, unknown> }) => {
          if (url === '/api/v1/tasks/{id}') {
            const id = init?.params?.path?.id ?? '';
            patchBodies.push({ id, body: init?.body ?? {} });
            const links = (init?.body?.links ?? []) as { kind: 'email'; target_id: string }[];
            currentT12 = {
              ...currentT12,
              etag: `"v${patchBodies.length + 1}"`,
              links: links.map((l) => ({ ...l, title: 'Status email', status: 'live' as const })),
            };
            return { data: currentT12, response: { ok: true, status: 200 } };
          }
          return { data: {}, response: { ok: true, status: 200 } };
        }),
      } as unknown as OutpostApiClient;

      const notices: { message: string; undo?: () => void }[] = [];
      const view = await renderWithProviders(
        <AddToTasksSheet
          visible
          target={{ kind: 'email', id: 'msg_99', title: 'Status email' }}
          today="2026-12-20"
          timezone="UTC"
          stages={TEST_STAGES}
          apiClient={apiClient}
          cacheStore={env.cache}
          onNotice={(n) => notices.push(n)}
          onClose={jest.fn()}
        />,
      );

      // Open "Add to a task…" picker
      await fireEvent.press(screen.getByTestId('add-to-tasks-existing-task'));
      await waitFor(() => {
        expect(screen.getByTestId('add-to-task-group-today')).toBeTruthy();
        expect(screen.getByTestId('add-to-task-option-T-12')).toBeTruthy();
        expect(screen.getByTestId('add-to-task-group-recent')).toBeTruthy();
        expect(screen.getByTestId('add-to-task-option-T-18')).toBeTruthy();
      });

      // Live search finds T-29
      await fireEvent.changeText(screen.getByTestId('add-to-task-search-input'), 'Quarterly');
      await waitFor(() => {
        expect(screen.getByTestId('add-to-task-option-T-29')).toBeTruthy();
      });

      // Clear search and select T-12
      await fireEvent.changeText(screen.getByTestId('add-to-task-search-input'), '');
      await waitFor(() => {
        expect(screen.getByTestId('add-to-task-option-T-12')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('add-to-task-option-T-12'));

      await waitFor(() => {
        expect(patchBodies).toHaveLength(1);
        expect(notices).toHaveLength(1);
      });
      expect(patchBodies[0]?.body).toEqual({
        links: [{ kind: 'email', target_id: 'msg_99' }],
      });
      expect(notices[0]?.message).toBe('Linked to T-12');
      expect(typeof notices[0]?.undo).toBe('function');

      // Undo removes the link cleanly
      notices[0]?.undo?.();
      await waitFor(() => {
        expect(patchBodies).toHaveLength(2);
      });
      expect(patchBodies[1]?.body).toEqual({ links: [] });
      await view.unmount();

      // Offline search (FTS5) + enqueueAddToTaskLink + offline Undo
      const offlineNotices: { message: string; undo?: () => void }[] = [];
      const offlineView = await renderWithProviders(
        <AddToTasksSheet
          visible
          target={{ kind: 'email', id: 'msg_offline', title: 'Offline memo' }}
          today="2026-12-20"
          timezone="UTC"
          stages={TEST_STAGES}
          cacheStore={env.cache}
          queueEngine={env.queueEngine}
          stagingStore={env.stagingStore}
          isOffline
          onNotice={(n) => offlineNotices.push(n)}
          onClose={jest.fn()}
        />,
      );

      await fireEvent.press(screen.getByTestId('add-to-tasks-existing-task'));
      await fireEvent.changeText(screen.getByTestId('add-to-task-search-input'), 'Quarterly');
      await waitFor(() => {
        expect(screen.getByTestId('add-to-task-option-T-29')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('add-to-task-option-T-29'));

      await waitFor(async () => {
        const pending = await env.durable.listPendingChanges();
        expect(pending).toHaveLength(1);
        expect(pending[0]?.action).toBe(TASK_PENDING_ACTIONS.TASK_LIST_OPS);
        const payload = pending[0]!.payload as {
          serverTaskId?: string;
          links?: { add?: { kind: string; target_id: string }[] };
        };
        expect(payload.serverTaskId).toBe('tsk_29');
        expect(payload.links?.add).toEqual([{ kind: 'email', target_id: 'msg_offline' }]);
      });
      expect(offlineNotices[0]?.message).toBe('Linked to T-29');

      // Offline Undo queues op-based remove
      offlineNotices[0]?.undo?.();
      await waitFor(async () => {
        const pending = await env.durable.listPendingChanges();
        expect(pending).toHaveLength(2);
        const payload = pending[1]!.payload as {
          links?: { remove?: { kind: string; target_id: string }[] };
        };
        expect(payload.links?.remove).toEqual([{ kind: 'email', target_id: 'msg_offline' }]);
      });
      await offlineView.unmount();
    } finally {
      await env.cleanup();
    }
  });
});

describe('CalendarEventDetailPane cross-App flows (#1126)', () => {
  beforeEach(() => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 390,
      height: 844,
      scale: 2,
      fontScale: 1,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('wires Add to Tasks (one-way event following with Shows chip) and default inline-checkbox LinkedTasksSection on Calendar events', async () => {
    const postBodies: Record<string, unknown>[] = [];
    const completeCalls: string[] = [];
    const linkedTask = makeTask({
      id: 'tsk_evt_1',
      task_number: 51,
      ref: 'T-51',
      title: 'Prepare demo slides',
      due_date: '2026-12-28',
      links: [{ kind: 'event', target_id: 'evt_demo', title: 'Demo Day', status: 'live' }],
    });

    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/tasks/linked') {
          return { data: { items: [linkedTask] }, response: { ok: true, status: 200 } };
        }
        if (url === '/api/v1/tasks/columns') {
          return { data: { items: TEST_STAGES }, response: { ok: true, status: 200 } };
        }
        return { data: { items: [] }, response: { ok: true, status: 200 } };
      }),
      POST: jest.fn(async (url: string, init?: { params?: { path?: { id?: string } }; body?: Record<string, unknown> }) => {
        if (url === '/api/v1/tasks') {
          postBodies.push(init?.body ?? {});
          return { data: makeTask({ id: 'tsk_new_evt', ref: 'T-52' }), response: { ok: true, status: 201 } };
        }
        if (url === '/api/v1/tasks/{id}/complete') {
          completeCalls.push(init?.params?.path?.id ?? '');
          return {
            data: { ...linkedTask, column_id: 'col_done', completed_at: '2026-12-20T10:00:00Z' },
            response: { ok: true, status: 200 },
          };
        }
        return { data: {}, response: { ok: true, status: 200 } };
      }),
    } as unknown as OutpostApiClient;

    const view = await renderWithProviders(
      <CalendarEventDetailPane
        eventDocument={{
          id: 'evt_demo',
          calendar_id: 'cal_work',
          summary: 'Demo Day',
          start: '2026-12-28T15:00:00',
          end: '2026-12-28T16:00:00',
          wall_start: '2026-12-28T15:00:00',
          wall_end: '2026-12-28T16:00:00',
          timezone: 'UTC',
          etag: '"ev1"',
          recurring: false,
          availability: 'busy',
          alarm_offsets: null,
          attendees: null,
          can_counter: false,
          editable_start: true,
          icalendar: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR',
          other_alarms: 0,
        }}
        calendars={[
          {
            id: 'cal_work',
            name: 'Work',
            slug: 'work',
            color: '#2563eb',
            hidden: false,
            read_only: false,
            dav_exposed: true,
            order: 0,
            etag: '"c1"',
          },
        ]}
        apiClient={apiClient}
        onClose={jest.fn()}
      />,
    );

    // Default LinkedTasksSection renders and inline checkbox works
    await waitFor(() => {
      expect(screen.getByTestId('linked-task-row-T-51')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('linked-task-checkbox-T-51'));
    await waitFor(() => {
      expect(completeCalls).toEqual(['tsk_evt_1']);
    });

    // Add to Tasks button opens sheet -> New task with Shows chip & event follow
    await fireEvent.press(screen.getByTestId('calendar-detail-add-to-tasks'));
    await waitFor(() => {
      expect(screen.getByTestId('add-to-tasks-new-task')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('add-to-tasks-new-task'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-quick-add-chip-shows')).toBeTruthy();
      expect(screen.getByText('Shows 1 day before')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('tasks-quick-add-submit'));
    await waitFor(() => {
      expect(postBodies).toHaveLength(1);
    });
    expect(postBodies[0]).toMatchObject({
      title: 'Demo Day',
      due_date: '2026-12-28',
      due_time: '15:00',
      links: [{ kind: 'event', target_id: 'evt_demo' }],
      follow: { kind: 'event', event_id: 'evt_demo', show_days_before: 1 },
    });
    await view.unmount();
  });

  it('wires Add to Tasks (one-way birthday following with Shows 1 week before chip) and inline LinkedTasksSection on Birthdays', async () => {
    const postBodies: Record<string, unknown>[] = [];
    const linkedTask = makeTask({
      id: 'tsk_bday_1',
      task_number: 61,
      ref: 'T-61',
      title: 'Buy birthday gift for Ada',
      links: [{ kind: 'contact', target_id: 'cnt_ada', title: 'Ada Lovelace', status: 'live' }],
    });

    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/tasks/linked') {
          return { data: { items: [linkedTask] }, response: { ok: true, status: 200 } };
        }
        if (url === '/api/v1/tasks/columns') {
          return { data: { items: TEST_STAGES }, response: { ok: true, status: 200 } };
        }
        return { data: { items: [] }, response: { ok: true, status: 200 } };
      }),
      POST: jest.fn(async (url: string, init?: { body?: Record<string, unknown> }) => {
        if (url === '/api/v1/tasks') {
          postBodies.push(init?.body ?? {});
          return { data: makeTask({ id: 'tsk_bday_new', ref: 'T-62' }), response: { ok: true, status: 201 } };
        }
        return { data: {}, response: { ok: true, status: 200 } };
      }),
    } as unknown as OutpostApiClient;

    const view = await renderWithProviders(
      <CalendarEventDetailPane
        birthday={{
          kind: 'birthday',
          key: 'bday:cnt_ada:2026-12-10',
          contactId: 'cnt_ada',
          birthday: {
            contact_id: 'cnt_ada',
            summary: "Ada Lovelace's birthday",
            date: '2026-12-10',
          },
          start: '2026-12-10',
          end: '2026-12-11',
          rawStart: '2026-12-10',
          rawEnd: '2026-12-11',
          firstDay: '2026-12-10',
          lastDay: '2026-12-10',
          allDay: true,
          calendarName: 'Birthdays',
          title: "Ada Lovelace's birthday",
          color: '#ec4899',
          readOnly: true,
          sourceZone: null,
        }}
        apiClient={apiClient}
        onClose={jest.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Birthdays · Read only')).toBeTruthy();
      expect(screen.getByTestId('linked-task-row-T-61')).toBeTruthy();
    });

    await fireEvent.press(screen.getByTestId('calendar-birthday-add-to-tasks'));
    await waitFor(() => {
      expect(screen.getByTestId('add-to-tasks-new-task')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('add-to-tasks-new-task'));
    await waitFor(() => {
      expect(screen.getByText('Shows 1 week before')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('tasks-quick-add-submit'));
    await waitFor(() => {
      expect(postBodies).toHaveLength(1);
    });
    expect(postBodies[0]).toMatchObject({
      title: "Ada Lovelace's birthday",
      due_date: '2026-12-10',
      links: [{ kind: 'contact', target_id: 'cnt_ada' }],
      follow: { kind: 'birthday', contact_id: 'cnt_ada', show_days_before: 7 },
    });
    await view.unmount();
  });

  it('renders built-in "Linked to T-12 · Undo" toast when onNotice is omitted and renders cleanly across all 3 tablet Surface styles + Phone look (upright & sideways) in Light & Dark modes', async () => {
    const t12 = makeTask({
      id: 'tsk_12',
      task_number: 12,
      ref: 'T-12',
      title: 'Follow up with client',
      due_date: '2026-12-20',
    });
    let currentT12 = { ...t12 };
    const patchBodies: Record<string, unknown>[] = [];
    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/tasks') {
          return { data: { items: [currentT12] }, response: { ok: true, status: 200 } };
        }
        if (url === '/api/v1/tasks/{id}') {
          return { data: currentT12, response: { ok: true, status: 200 } };
        }
        if (url === '/api/v1/tasks/linked') {
          return { data: { items: [] }, response: { ok: true, status: 200 } };
        }
        return { data: { items: [] }, response: { ok: true, status: 200 } };
      }),
      PATCH: jest.fn(async (_url: string, init?: { body?: Record<string, unknown> }) => {
        patchBodies.push(init?.body ?? {});
        const links = (init?.body?.links ?? []) as { kind: 'email'; target_id: string }[];
        currentT12 = {
          ...currentT12,
          etag: `"v${patchBodies.length + 1}"`,
          links: links.map((l) => ({ ...l, title: 'Contract', status: 'live' as const })),
        };
        return { data: currentT12, response: { ok: true, status: 200 } };
      }),
    } as unknown as OutpostApiClient;

    // 1) Built-in toast + Undo press without onNotice prop
    const toastView = await renderWithProviders(
      <AddToTasksSheet
        visible
        initialMode="existing_picker"
        target={{ kind: 'email', id: 'msg_contract', title: 'Contract PDF' }}
        today="2026-12-20"
        timezone="UTC"
        stages={TEST_STAGES}
        apiClient={apiClient}
        onClose={jest.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('add-to-task-option-T-12')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('add-to-task-option-T-12'));
    await waitFor(() => {
      expect(screen.getByTestId('add-to-tasks-toast')).toBeTruthy();
      expect(screen.getByTestId('add-to-tasks-toast-message').props.children).toBe(
        'Linked to T-12',
      );
      expect(screen.getByTestId('add-to-tasks-toast-undo')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('add-to-tasks-toast-undo'));
    await waitFor(() => {
      expect(patchBodies).toHaveLength(2);
      expect(patchBodies[1]).toEqual({ links: [] });
    });
    await toastView.unmount();

    // 1b) Failed Undo displays an error toast instead of silently clearing (S5)
    let patchAttempt = 0;
    const failingUndoClient = {
      GET: apiClient.GET,
      PATCH: jest.fn(async (_url: string, init?: { body?: Record<string, unknown> }) => {
        patchAttempt += 1;
        if (patchAttempt === 1) {
          const links = (init?.body?.links ?? []) as { kind: 'email'; target_id: string }[];
          currentT12 = {
            ...currentT12,
            etag: '"v-undo-fail"',
            links: links.map((l) => ({ ...l, title: 'Contract', status: 'live' as const })),
          };
          return { data: currentT12, response: { ok: true, status: 200 } };
        }
        throw new Error('Server rejected undo');
      }),
    } as unknown as OutpostApiClient;

    const failToastView = await renderWithProviders(
      <AddToTasksSheet
        visible
        initialMode="existing_picker"
        target={{ kind: 'email', id: 'msg_contract_fail', title: 'Contract PDF' }}
        today="2026-12-20"
        timezone="UTC"
        stages={TEST_STAGES}
        apiClient={failingUndoClient}
        onClose={jest.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('add-to-task-option-T-12')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('add-to-task-option-T-12'));
    await waitFor(() => {
      expect(screen.getByTestId('add-to-tasks-toast-message').props.children).toBe(
        'Linked to T-12',
      );
    });
    await fireEvent.press(screen.getByTestId('add-to-tasks-toast-undo'));
    await waitFor(() => {
      expect(screen.getByTestId('add-to-tasks-toast')).toBeTruthy();
      expect(screen.getByTestId('add-to-tasks-toast-message').props.children).toBe(
        'Server rejected undo',
      );
    });
    await failToastView.unmount();

    // 2) Tablet 3 Surface styles + Phone upright & sideways in Light & Dark
    const viewports = [
      { width: 1024, height: 768, surfaces: ['inset', 'hybrid', 'flat'] as const },
      { width: 390, height: 844, surfaces: ['inset'] as const },
      { width: 844, height: 390, surfaces: ['inset'] as const },
    ];
    for (const vp of viewports) {
      jest.spyOn(Dimensions, 'get').mockReturnValue({
        width: vp.width,
        height: vp.height,
        scale: 2,
        fontScale: 1,
      });
      for (const surf of vp.surfaces) {
        for (const mode of ['light', 'dark'] as const) {
          const v = await renderWithProviders(
            <AddToTasksSheet
              visible
              target={{ kind: 'email', id: 'msg_1', title: 'Matrix check' }}
              today="2026-12-20"
              timezone="UTC"
              stages={TEST_STAGES}
              apiClient={apiClient}
              onClose={jest.fn()}
            />,
            { surface: surf, colorMode: mode },
          );
          expect(screen.getByTestId('add-to-tasks-sheet')).toBeTruthy();
          await v.unmount();
        }
      }
    }
  });

  it('S2: isolates optimistic multi-target linked-task cache updates so linking/undoing on thread A never mutates thread B', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const tExistingB = makeTask({
      id: 'tsk_b',
      task_number: 2,
      ref: 'T-02',
      title: 'Thread B task',
    });
    const tToLink = makeTask({
      id: 'tsk_a',
      task_number: 1,
      ref: 'T-01',
      title: 'Thread A task',
    });

    const threadAKey = TASKS_QUERY_KEYS.linkedMulti('email', 'msg_a1,msg_a2');
    const threadBKey = TASKS_QUERY_KEYS.linkedMulti('email', 'msg_b1,msg_b2');
    queryClient.setQueryData<readonly TaskResource[]>(threadAKey, []);
    queryClient.setQueryData<readonly TaskResource[]>(threadBKey, [tExistingB]);

    const env = await createOfflineEnv();
    try {
      await executeAddToTaskLink({
        apiClient: null,
        queueEngine: env.queueEngine,
        stagingStore: env.stagingStore,
        isOffline: true,
        queryClient,
        task: tToLink,
        link: { kind: 'email', target_id: 'msg_a2' },
        timezone: 'UTC',
      });

      expect((queryClient.getQueryData<readonly TaskResource[]>(threadAKey) ?? []).map((t) => t.id)).toEqual([
        'tsk_a',
      ]);
      expect((queryClient.getQueryData<readonly TaskResource[]>(threadBKey) ?? []).map((t) => t.id)).toEqual([
        'tsk_b',
      ]);

      await executeUndoAddToTaskLink({
        apiClient: null,
        queueEngine: env.queueEngine,
        stagingStore: env.stagingStore,
        isOffline: true,
        queryClient,
        task: tToLink,
        link: { kind: 'email', target_id: 'msg_a2' },
        timezone: 'UTC',
      });

      expect(queryClient.getQueryData<readonly TaskResource[]>(threadAKey)).toEqual([]);
      expect((queryClient.getQueryData<readonly TaskResource[]>(threadBKey) ?? []).map((t) => t.id)).toEqual([
        'tsk_b',
      ]);
    } finally {
      queryClient.clear();
      await env.cleanup();
    }
  });

  it('S3: queries the newest 15 messages (and always includes primaryTargetId) in 16+ message Email threads', async () => {
    const twentyMsgs = Array.from({ length: 20 }, (_, i) => `msg_${i + 1}`);
    const selected = selectLinkedTargetIds(twentyMsgs, 'msg_20');
    expect(selected).toHaveLength(15);
    expect(selected[0]).toBe('msg_6');
    expect(selected[selected.length - 1]).toBe('msg_20');

    // Even if primaryTargetId is older than the tail 15, it is guaranteed included
    const selectedWithOldPrimary = selectLinkedTargetIds(twentyMsgs, 'msg_1');
    expect(selectedWithOldPrimary).toHaveLength(15);
    expect(selectedWithOldPrimary).toContain('msg_1');
    expect(selectedWithOldPrimary).toContain('msg_20');

    const queriedIds: string[] = [];
    const newestTask = makeTask({
      id: 'tsk_newest_msg',
      task_number: 88,
      ref: 'T-88',
      title: 'Linked to newest message',
    });
    const apiClient = {
      GET: jest.fn(async (url: string, init?: { params?: { query?: { target_id?: string } } }) => {
        if (url === '/api/v1/tasks/linked') {
          const targetId = init?.params?.query?.target_id ?? '';
          queriedIds.push(targetId);
          return {
            data: { items: targetId === 'msg_20' ? [newestTask] : [] },
            response: { ok: true, status: 200 },
          };
        }
        return { data: { items: [] }, response: { ok: true, status: 200 } };
      }),
    } as unknown as OutpostApiClient;

    const merged = await fetchMultiLinkedTasks(apiClient, 'email', twentyMsgs, undefined, 'msg_20');
    expect(queriedIds).toContain('msg_20');
    expect(merged.map((t) => t.id)).toEqual(['tsk_newest_msg']);
  });

  it('B1: tapping a Birthday in CalendarScreen opens CalendarEventDetailPane with Add to Tasks on both phone and tablet', async () => {
    const birthdayResponse = {
      items: [
        {
          contact_id: 'cnt_ada',
          summary: "Ada Lovelace's birthday",
          date: '2026-12-20',
        },
      ],
      has_more: false,
      next_cursor: null,
    };
    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/calendars') {
          return {
            data: {
              items: [
                {
                  id: 'cal_work',
                  name: 'Work',
                  slug: 'work',
                  color: '#2563eb',
                  hidden: false,
                  read_only: false,
                  dav_exposed: true,
                  order: 0,
                  etag: '"c1"',
                },
              ],
            },
            response: { ok: true, status: 200 },
          };
        }
        if (url === '/api/v1/calendar/birthdays') {
          return { data: birthdayResponse, response: { ok: true, status: 200 } };
        }
        if (url === '/api/v1/calendar/occurrences') {
          return { data: { items: [], has_more: false, next_cursor: null }, response: { ok: true, status: 200 } };
        }
        if (url === '/api/v1/tasks/linked') {
          return {
            data: {
              items: [
                makeTask({
                  id: 'tsk_bday_cal',
                  task_number: 77,
                  ref: 'T-77',
                  title: 'Pick up cake for Ada',
                }),
              ],
            },
            response: { ok: true, status: 200 },
          };
        }
        if (url === '/api/v1/tasks/columns') {
          return { data: { items: TEST_STAGES }, response: { ok: true, status: 200 } };
        }
        if (url === '/api/v1/me/preferences') {
          return {
            data: {
              calendar_birthdays_enabled: true,
              calendar_birthdays_visible: true,
              calendar_tasks_enabled: false,
              calendar_timezone: 'UTC',
            },
            response: { ok: true, status: 200 },
          };
        }
        return { data: { items: [] }, response: { ok: true, status: 200 } };
      }),
    } as unknown as OutpostApiClient;

    // 1) Phone Agenda -> tap Birthday -> full-screen modal with CalendarEventDetailPane & Add to Tasks
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 390,
      height: 844,
      scale: 2,
      fontScale: 1,
    });
    const phoneView = await renderWithProviders(
      <CalendarScreen
        initialDate="2026-12-20"
        initialView="agenda"
        now={new Date('2026-12-20T12:00:00Z')}
        apiClient={apiClient}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Ada Lovelace's birthday")).toBeTruthy();
    });
    await fireEvent.press(screen.getByText("Ada Lovelace's birthday"));
    await waitFor(() => {
      expect(screen.getByTestId('calendar-birthday-detail-modal')).toBeTruthy();
      expect(screen.getByTestId('calendar-birthday-add-to-tasks')).toBeTruthy();
      expect(screen.getByTestId('linked-task-row-T-77')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('calendar-birthday-add-to-tasks'));
    await waitFor(() => {
      expect(screen.getByTestId('add-to-tasks-new-task')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('add-to-tasks-new-task'));
    await waitFor(() => {
      expect(screen.getByText('Shows 1 week before')).toBeTruthy();
    });
    await phoneView.unmount();

    // 2) Tablet Agenda -> tap Birthday -> right-hand detail panel with CalendarEventDetailPane & Add to Tasks
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 1024,
      height: 768,
      scale: 2,
      fontScale: 1,
    });
    const tabletView = await renderWithProviders(
      <CalendarScreen
        initialDate="2026-12-20"
        initialView="agenda"
        now={new Date('2026-12-20T12:00:00Z')}
        apiClient={apiClient}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Ada Lovelace's birthday")).toBeTruthy();
    });
    await fireEvent.press(screen.getByText("Ada Lovelace's birthday"));
    await waitFor(() => {
      expect(screen.getByTestId('calendar-detail-panel')).toBeTruthy();
      expect(screen.getByTestId('calendar-birthday-add-to-tasks')).toBeTruthy();
      expect(screen.getByTestId('linked-task-row-T-77')).toBeTruthy();
    });
    await tabletView.unmount();
  });

  it('#1149: formats bare HH:MM due_time cleanly without stray trailing commas', () => {
    expect(formatTaskDueLabel('2026-12-08', '14:30', '2026-12-20')).toBe('Dec 8, 2:30 PM');
    expect(
      formatTaskDueLabel('2026-12-08', '14:30', '2026-12-20', { timeFormat: '24h' }),
    ).toBe('Dec 8, 14:30');
    expect(formatTaskDueLabel('2026-12-08', '', '2026-12-20')).toBe('Dec 8');
    expect(formatTaskDueLabel('2026-12-08', 'not-a-time', '2026-12-20')).toBe('Dec 8');
  });

  it('#1149: optimistic complete/uncomplete scopes rollback to the failed task and skips online Done flicker for repeating tasks', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tA = makeTask({
      id: 'tsk_opt_a',
      ref: 'T-90',
      title: 'Task A',
      column_id: 'col_inbox',
      completed_at: undefined,
    });
    const tB = makeTask({
      id: 'tsk_opt_b',
      ref: 'T-91',
      title: 'Task B',
      column_id: 'col_inbox',
      completed_at: undefined,
    });
    const tRepeat = makeTask({
      id: 'tsk_opt_rep',
      ref: 'T-92',
      title: 'Weekly standup',
      column_id: 'col_inbox',
      has_recurrence: true,
      completed_at: undefined,
    });
    qc.setQueryData(TASKS_QUERY_KEYS.stages('UTC'), TEST_STAGES);
    qc.setQueryData(TASKS_QUERY_KEYS.list('all', 'UTC', []), [tA, tB, tRepeat]);

    let resolveA!: (res: unknown) => void;
    let resolveB!: (res: unknown) => void;
    let resolveRep!: (res: unknown) => void;
    const delayedApi = {
      POST: jest.fn((_url: string, opts?: { params?: { path?: { id?: string } } }) => {
        const id = opts?.params?.path?.id;
        return new Promise((resolve) => {
          if (id === 'tsk_opt_a') resolveA = resolve;
          else if (id === 'tsk_opt_b') resolveB = resolve;
          else resolveRep = resolve;
        });
      }),
    } as unknown as OutpostApiClient;

    const pA = executeTaskComplete({
      apiClient: delayedApi,
      isOffline: false,
      task: tA,
      timezone: 'UTC',
      nowIso: '2026-12-20T10:00:00Z',
      queryClient: qc,
    });
    const pB = executeTaskComplete({
      apiClient: delayedApi,
      isOffline: false,
      task: tB,
      timezone: 'UTC',
      nowIso: '2026-12-20T10:00:01Z',
      queryClient: qc,
    });
    const pRep = executeTaskComplete({
      apiClient: delayedApi,
      isOffline: false,
      task: tRepeat,
      timezone: 'UTC',
      nowIso: '2026-12-20T10:00:02Z',
      queryClient: qc,
    });

    // Regular tasks A & B update immediately, while repeating task does NOT flicker to Done online
    const midCache = qc.getQueryData<readonly TaskResource[]>(
      TASKS_QUERY_KEYS.list('all', 'UTC', []),
    );
    expect(midCache?.find((t) => t.id === 'tsk_opt_a')?.column_id).toBe('col_done');
    expect(midCache?.find((t) => t.id === 'tsk_opt_b')?.column_id).toBe('col_done');
    expect(midCache?.find((t) => t.id === 'tsk_opt_rep')?.column_id).toBe('col_inbox');
    expect(midCache?.find((t) => t.id === 'tsk_opt_rep')?.completed_at).toBeUndefined();

    // Failing A rolls back ONLY A, leaving B's optimistic completion intact!
    resolveA({
      data: undefined,
      error: { detail: 'Server error' },
      response: { ok: false, status: 500 },
    });
    expect((await pA).status).toBe('error');
    const afterAFailed = qc.getQueryData<readonly TaskResource[]>(
      TASKS_QUERY_KEYS.list('all', 'UTC', []),
    );
    expect(afterAFailed?.find((t) => t.id === 'tsk_opt_a')?.completed_at).toBeUndefined();
    expect(afterAFailed?.find((t) => t.id === 'tsk_opt_a')?.column_id).toBe('col_inbox');
    expect(afterAFailed?.find((t) => t.id === 'tsk_opt_b')?.completed_at).toBe('2026-12-20T10:00:01Z');
    expect(afterAFailed?.find((t) => t.id === 'tsk_opt_b')?.column_id).toBe('col_done');

    resolveB({ data: { ...tB, column_id: 'col_done', completed_at: '2026-12-20T10:00:01Z' }, response: { ok: true, status: 200 } });
    resolveRep({ data: { ...tRepeat, due_date: '2026-12-27' }, response: { ok: true, status: 200 } });
    await Promise.all([pB, pRep]);

    // executeTaskUncomplete updates optimistically and rolls back on error
    const tDone = makeTask({
      id: 'tsk_opt_a',
      ref: 'T-90',
      title: 'Task A',
      column_id: 'col_done',
      previous_column_id: 'col_inbox',
      completed_at: '2026-12-20T10:00:00Z',
    });
    qc.setQueryData(TASKS_QUERY_KEYS.list('all', 'UTC', []), [tDone]);
    let resolveUncomplete!: (res: unknown) => void;
    const delayedUncompleteApi = {
      POST: jest.fn(
        () =>
          new Promise((resolve) => {
            resolveUncomplete = resolve;
          }),
      ),
    } as unknown as OutpostApiClient;
    const uncompletePromise = executeTaskUncomplete({
      apiClient: delayedUncompleteApi,
      isOffline: false,
      task: tDone,
      timezone: 'UTC',
      queryClient: qc,
    });
    const midUncomplete = qc.getQueryData<readonly TaskResource[]>(
      TASKS_QUERY_KEYS.list('all', 'UTC', []),
    );
    expect(midUncomplete?.[0]?.completed_at).toBeUndefined();
    expect(midUncomplete?.[0]?.column_id).toBe('col_inbox');
    resolveUncomplete({
      data: undefined,
      error: { detail: 'Failed' },
      response: { ok: false, status: 500 },
    });
    await uncompletePromise;
    expect(
      qc.getQueryData<readonly TaskResource[]>(TASKS_QUERY_KEYS.list('all', 'UTC', []))?.[0]
        ?.completed_at,
    ).toBe('2026-12-20T10:00:00Z');
  });

  it('#1149: optimisticallyMoveTaskInListCore reorders subtasks within a parent', () => {
    const parentWithSubs = makeTask({
      id: 'tsk_parent_reord',
      ref: 'T-91',
      title: 'Parent',
      subtasks: [
        makeTask({ id: 'sub_1', ref: 'T-92', title: 'Sub 1', parent_id: 'tsk_parent_reord' }),
        makeTask({ id: 'sub_2', ref: 'T-93', title: 'Sub 2', parent_id: 'tsk_parent_reord' }),
        makeTask({ id: 'sub_3', ref: 'T-94', title: 'Sub 3', parent_id: 'tsk_parent_reord' }),
      ],
    });
    const reordered = optimisticallyMoveTaskInListCore([parentWithSubs], {
      taskId: 'sub_3',
      beforeId: 'sub_1',
    });
    expect(reordered[0]?.subtasks?.map((s) => s.id)).toEqual(['sub_3', 'sub_1', 'sub_2']);
  });

  it('#1149 D1: AddToTasksSheet runs offline SQLite queries when onlineManager is offline and renders clean meta labels without accessible swallowing', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-add-to-tasks-d1-'));
    const { store: cache } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    try {
      await upsertTasksFromResources(cache, [
        makeTask({
          id: 'tsk_off_1',
          task_number: 81,
          ref: 'T-81',
          title: 'Offline Quarterly Review',
          column_id: 'col_inbox',
          due_date: '2026-12-08',
          due_time: '14:30',
        }),
      ]);
      await recordRecentOpenedItem(cache, {
        pillar: 'tasks',
        itemId: 'tsk_off_1',
        title: 'Offline Quarterly Review',
        subtitle: 'T-81',
        metadata: { ref: 'T-81' },
      });

      onlineManager.setOnline(false);
      const addView = await renderWithProviders(
        <AddToTasksSheet
          visible
          initialMode="existing_picker"
          target={{ kind: 'email', id: 'msg_off', title: 'Offline Email' }}
          today="2026-12-20"
          timezone="UTC"
          stages={TEST_STAGES}
          cacheStore={cache}
          isOffline={true}
          onClose={jest.fn()}
        />,
      );

      await waitFor(() => {
        expect(screen.getByTestId('add-to-task-option-T-81')).toBeTruthy();
      });

      // Verify VoiceOver accessibility: option button has no parent with accessible={true}
      let cursor = screen.getByTestId('add-to-task-option-T-81').parent;
      while (cursor) {
        expect(cursor.props?.accessible).not.toBe(true);
        cursor = cursor.parent;
      }

      // Search offline while onlineManager is offline
      await fireEvent.changeText(screen.getByTestId('add-to-task-search-input'), 'Quarterly');
      await waitFor(() => {
        expect(screen.getByTestId('add-to-task-option-T-81')).toBeTruthy();
      });
      // Meta row renders formatted time, never trailing comma "Dec 8,"
      expect(screen.queryByText(/Dec 8,\s*$/)).toBeNull();
      expect(screen.getByText(/Dec 8, 2:30 PM/)).toBeTruthy();

      await addView.unmount();
    } finally {
      onlineManager.setOnline(true);
      await cache.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('#1149: TaskLinkPicker search input provides clear X, accessibilityLabel, returnKeyType="search", and VoiceOver-accessible controls', async () => {
    const linkTask = makeTask({ id: 'tsk_lp_1', ref: 'T-95', title: 'Link host' });
    const linkView = await renderWithProviders(
      <TaskLinkPicker
        task={linkTask}
        today="2026-12-20"
        timezone="UTC"
        knownTasks={[
          linkTask,
          makeTask({ id: 'tsk_lp_2', ref: 'T-96', title: 'Target link task' }),
        ]}
        onAddLink={jest.fn()}
        onRemoveLink={jest.fn()}
      />,
    );
    await fireEvent.press(screen.getByTestId('task-links-add-button'));
    const linkInput = screen.getByTestId('task-link-search-input');
    expect(linkInput.props.returnKeyType).toBe('search');
    expect(linkInput.props.accessibilityLabel).toBeTruthy();
    expect(screen.queryByTestId('task-link-search-clear')).toBeNull();
    await fireEvent.changeText(linkInput, 'Target');
    expect(screen.getByTestId('task-link-search-clear')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('task-link-search-clear'));
    expect(screen.getByTestId('task-link-search-input').props.value).toBe('');

    // Verify VoiceOver accessibility: search input inside TaskLinkPicker has no parent with accessible={true}
    let linkCursor = screen.getByTestId('task-link-search-input').parent;
    while (linkCursor) {
      expect(linkCursor.props?.accessible).not.toBe(true);
      linkCursor = linkCursor.parent;
    }

    await linkView.unmount();
  });

  it('#1149: event-created Tasks offer "Show now" alongside 1/3/7/14 days and toast "Added to Upcoming · Shows 1 day before" when scheduled ahead', async () => {
    const postBodies: Record<string, unknown>[] = [];
    const notices: { readonly message: string; readonly detail?: string }[] = [];
    let nextStartDate: string | undefined = '2026-12-24';

    const apiClient = {
      GET: jest.fn(async () => ({ data: { items: [] }, response: { ok: true, status: 200 } })),
      POST: jest.fn(async (_url: string, init?: { body?: Record<string, unknown> }) => {
        const body = init?.body ?? {};
        postBodies.push(body);
        const follow = body.follow as { kind: 'event'; event_id: string; show_days_before?: number } | undefined;
        return {
          data: makeTask({
            id: `tsk_ev_${postBodies.length}`,
            task_number: 50 + postBodies.length,
            ref: `T-${50 + postBodies.length}`,
            title: String(body.title ?? ''),
            due_date: '2026-12-25',
            ...(nextStartDate ? { start_date: nextStartDate } : {}),
            ...(follow ? { follow } : {}),
          }),
          response: { ok: true, status: 201 },
        };
      }),
    } as unknown as OutpostApiClient;

    // 1. Default 1 day before -> future start_date -> toasts "Added to Upcoming · Shows 1 day before"
    const view1 = await renderWithProviders(
      <AddToTasksSheet
        visible
        initialMode="quick_add"
        target={{
          kind: 'event',
          id: 'evt_holiday',
          title: 'Holiday Dinner',
          dueDate: '2026-12-25',
        }}
        today="2026-12-20"
        timezone="UTC"
        stages={TEST_STAGES}
        apiClient={apiClient}
        onNotice={(n) => notices.push(n)}
        onClose={jest.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('tasks-quick-add-chip-shows')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('tasks-quick-add-submit'));
    await waitFor(() => {
      expect(notices).toHaveLength(1);
    });
    expect(notices[0]?.message).toBe('Added to Upcoming · Shows 1 day before');
    await view1.unmount();

    // 2. Choose "Show now" -> omits show_days_before so task appears immediately on Board
    nextStartDate = undefined;
    const view2 = await renderWithProviders(
      <AddToTasksSheet
        visible
        initialMode="quick_add"
        target={{
          kind: 'event',
          id: 'evt_holiday',
          title: 'Holiday Dinner',
          dueDate: '2026-12-25',
        }}
        today="2026-12-20"
        timezone="UTC"
        stages={TEST_STAGES}
        apiClient={apiClient}
        onNotice={(n) => notices.push(n)}
        onClose={jest.fn()}
      />,
    );

    await fireEvent.press(screen.getByTestId('tasks-quick-add-chip-shows'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-quick-add-shows-option-now')).toBeTruthy();
      expect(screen.getByText('Show now')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('tasks-quick-add-shows-option-now'));
    expect(screen.getByText('Shows now')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('tasks-quick-add-submit'));
    await waitFor(() => {
      expect(postBodies).toHaveLength(2);
    });
    const secondFollow = postBodies[1]?.follow as Record<string, unknown> | undefined;
    expect(secondFollow?.kind).toBe('event');
    expect(secondFollow?.event_id).toBe('evt_holiday');
    expect(secondFollow?.show_days_before).toBeUndefined();
    expect(notices[1]?.message).toBe('Created T-52');
    await view2.unmount();
  });

  it('#1213 AC2: consolidates menu, quick_add, and existing_picker modes into one persistent SwipeDismissSheet host with discard guard', async () => {
    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/tasks/columns') {
          return { data: { items: TEST_STAGES }, response: { ok: true, status: 200 } };
        }
        return { data: { items: [] }, response: { ok: true, status: 200 } };
      }),
    } as unknown as OutpostApiClient;

    const alertSpy = jest.spyOn(Alert, 'alert');
    try {
      const onClose1 = jest.fn();
      const view1 = await renderWithProviders(
        <AddToTasksSheet
          visible
          target={{ kind: 'email', id: 'msg_host_1', title: 'Q4 Launch Plan' }}
          today="2026-12-20"
          timezone="UTC"
          stages={TEST_STAGES}
          apiClient={apiClient}
          onClose={onClose1}
        />,
      );

      // Starts in menu mode with one persistent SwipeDismissSheet host
      const findEnclosingModal = (node: ReturnType<typeof screen.getByTestId>) => {
        let cur = node.parent;
        while (cur && cur.type !== 'Modal') {
          cur = cur.parent;
        }
        return cur;
      };
      const persistentHostModal = findEnclosingModal(screen.getByTestId('add-to-tasks-sheet'));
      expect(persistentHostModal).not.toBeNull();

      // Switching menu -> quick_add keeps the EXACT SAME SwipeDismissSheet host mounted!
      await fireEvent.press(screen.getByTestId('add-to-tasks-new-task'));
      await waitFor(() => {
        expect(screen.getByTestId('tasks-quick-add-input').props.value).toBe('Q4 Launch Plan');
      });
      expect(findEnclosingModal(screen.getByTestId('add-to-tasks-sheet'))).toBe(
        persistentHostModal,
      );
      expect(screen.getByTestId('tasks-quick-add-sheet')).toBeTruthy();

      // Editing quick_add text and dismissing via backdrop prompts "Discard changes?"
      await fireEvent.changeText(
        screen.getByTestId('tasks-quick-add-input'),
        'Q4 Launch Plan edited',
      );
      await fireEvent.press(screen.getByTestId('add-to-tasks-sheet-backdrop'));
      expect(alertSpy).toHaveBeenCalledWith(
        'Discard changes?',
        expect.any(String),
        expect.any(Array),
        expect.any(Object),
      );
      expect(onClose1).not.toHaveBeenCalled();

      // Choosing "Keep editing" keeps sheet open; choosing "Discard" closes it
      await act(async () => {
        (alertSpy.mock.calls[0]?.[2] ?? []).find((b) => b.text === 'Keep editing')?.onPress?.();
      });
      expect(onClose1).not.toHaveBeenCalled();

      await fireEvent.press(screen.getByTestId('add-to-tasks-sheet-backdrop'));
      await act(async () => {
        (alertSpy.mock.calls[1]?.[2] ?? []).find((b) => b.text === 'Discard')?.onPress?.();
      });
      await waitFor(() => {
        expect(onClose1).toHaveBeenCalledTimes(1);
      });
      await view1.unmount();

      // Switching menu -> existing_picker also keeps ONE persistent SwipeDismissSheet host!
      alertSpy.mockClear();
      const onClose2 = jest.fn();
      const view2 = await renderWithProviders(
        <AddToTasksSheet
          visible
          target={{ kind: 'email', id: 'msg_host_2', title: 'Roadmap Notes' }}
          today="2026-12-20"
          timezone="UTC"
          stages={TEST_STAGES}
          apiClient={apiClient}
          onClose={onClose2}
        />,
      );

      const host2Before = findEnclosingModal(screen.getByTestId('add-to-tasks-sheet'));
      expect(host2Before).not.toBeNull();
      await fireEvent.press(screen.getByTestId('add-to-tasks-existing-task'));
      await waitFor(() => {
        expect(screen.getByTestId('add-to-task-search-input')).toBeTruthy();
      });
      expect(findEnclosingModal(screen.getByTestId('add-to-tasks-sheet'))).toBe(host2Before);
      expect(screen.getByTestId('add-to-task-picker')).toBeTruthy();

      // Dismissing existing_picker via backdrop closes cleanly with no discard prompt
      await fireEvent.press(screen.getByTestId('add-to-tasks-sheet-backdrop'));
      await waitFor(() => {
        expect(onClose2).toHaveBeenCalledTimes(1);
      });
      expect(alertSpy).not.toHaveBeenCalled();
      await view2.unmount();
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('#1213 critic #4: LinkedTasksSection fallback SwipeDismissSheet guards backdrop and closes+saves in-tree Markdown editor on requestClose', async () => {
    const linkedTask = makeTask({
      id: 'tsk_linked_md',
      ref: 'T-77',
      title: 'Linked spec review',
      description: 'Initial linked description',
      etag: '"etag-lnk-1"',
    });
    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/tasks/columns') {
          return { data: { items: TEST_STAGES }, response: { ok: true, status: 200 } };
        }
        if (url === '/api/v1/tasks/linked') {
          return { data: { items: [linkedTask] }, response: { ok: true, status: 200 } };
        }
        return { data: { items: [] }, response: { ok: true, status: 200 } };
      }),
      PATCH: jest.fn(async () => ({
        data: { ...linkedTask, etag: '"etag-lnk-2"', version: 2 },
        response: { ok: true, status: 200 },
      })),
    } as unknown as OutpostApiClient;

    const view = await renderWithProviders(
      <LinkedTasksSection
        kind="email"
        targetId="msg_lnk_md"
        today="2026-12-20"
        timezone="UTC"
        stages={TEST_STAGES}
        apiClient={apiClient}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('linked-task-open-T-77')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('linked-task-open-T-77'));
    await waitFor(() => {
      expect(screen.getByTestId('linked-task-detail-modal')).toBeTruthy();
      expect(screen.getByTestId('task-detail-description-view-body-pressable')).toBeTruthy();
    });

    // Open in-tree Markdown editor inside LinkedTasksSection's SwipeDismissSheet
    await fireEvent.press(screen.getByTestId('task-detail-description-view-body-pressable'));
    await waitFor(() => {
      expect(screen.getByTestId('task-detail-markdown-editor-sheet')).toBeTruthy();
    });

    // Backdrop press MUST NOT dismiss while Markdown editor is open
    await fireEvent.press(screen.getByTestId('linked-task-detail-sheet-backdrop'));
    expect(screen.getByTestId('task-detail-markdown-editor-sheet')).toBeTruthy();
    expect(screen.getByTestId('linked-task-detail-modal')).toBeTruthy();

    // Android Back (Modal requestClose) closes ONLY the Markdown editor, keeping the Task sheet open
    await fireEvent(screen.getByTestId('linked-task-detail-sheet'), 'requestClose');
    await waitFor(() => {
      expect(screen.queryByTestId('task-detail-markdown-editor-sheet')).toBeNull();
      expect(screen.getByTestId('linked-task-detail-modal')).toBeTruthy();
    });

    // Subsequent backdrop press dismisses the Task sheet cleanly
    await fireEvent.press(screen.getByTestId('linked-task-detail-sheet-backdrop'));
    await waitFor(() => {
      expect(screen.queryByTestId('linked-task-detail-modal')).toBeNull();
    });
    await view.unmount();
  });
});
