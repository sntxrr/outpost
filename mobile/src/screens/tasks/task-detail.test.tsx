import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import React from 'react';
import { Dimensions, StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { EditorMode, MarkdownEditorDomRef } from '@/markdown-editor';
import { AppShell } from '@/navigation';
import {
  TASK_PENDING_ACTIONS,
  createPendingChangesEngine,
  createPendingChangesRegistry,
  enqueueTaskDescriptionUpdate,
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
import {
  ThemeProvider,
  resolveTheme,
  type ResolvedColorMode,
  type SurfaceStyle,
} from '@/theme';

import { TaskDescriptionConflictModal } from './TaskDescriptionConflictModal';
import { TaskDetailPane } from './TaskDetailPane';
import { TasksScreen } from './TasksScreen';
import {
  TASKS_QUERY_KEYS,
  executeTaskCreate,
  executeTaskDescriptionUpdate,
  executeTaskDismissDeletedBlocker,
  executeTaskKeepAfterEventDeleted,
  executeTaskListOps,
  executeTaskStopRepeating,
  fetchTaskDetail,
} from './tasks-queries';
import {
  FOLLOW_DIALOG_LEAD_OPTIONS,
  eventDeletedBannerText,
  followDetachPrompt,
  formatFollowLead,
  formatFollowSummary,
  formatRecurrenceHistory,
  reminderToSelectValue,
  selectValueToReminderInput,
  wouldCreateWaitingCycle,
  type TaskColumnResource,
  type TaskResource,
} from './types';

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => true),
  getStringAsync: jest.fn(async () => ''),
}));

// Controlled mock for Expo "use dom" MarkdownEditorDom so RNTL tests can drive
// the full NativeMarkdownView -> MarkdownEditorSheet round-trip cleanly.
const mockMarkdownDom = {
  currentDoc: '',
  lastSurface: '' as string,
  triggerDocChange: (_doc: string, _rev: number) => undefined as void,
  triggerDomReady: () => undefined as void,
};

jest.mock('@/markdown-editor/MarkdownEditorDom', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ReactMod = require('react') as typeof import('react');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { View } = require('react-native') as typeof import('react-native');

  const MockDom = ReactMod.forwardRef<
    MarkdownEditorDomRef,
    {
      readonly surface?: string;
      readonly onDomReady: () => void;
      readonly onDocChange: (doc: string, localRevision: number) => void;
      readonly onSnapshot: (requestId: string, doc: string) => void;
      readonly onModeChange?: (mode: EditorMode) => void;
    }
  >(function MockDom(props, ref) {
    mockMarkdownDom.lastSurface = props.surface ?? '';
    mockMarkdownDom.triggerDomReady = props.onDomReady;
    mockMarkdownDom.triggerDocChange = (doc: string, rev: number) => {
      mockMarkdownDom.currentDoc = doc;
      props.onDocChange(doc, rev);
    };

    const didReadyRef = ReactMod.useRef(false);
    ReactMod.useEffect(() => {
      if (!didReadyRef.current) {
        didReadyRef.current = true;
        props.onDomReady();
      }
    }, [props]);

    ReactMod.useImperativeHandle(ref, () => ({
      loadDocument: (payloadJson) => {
        if (typeof payloadJson !== 'string') return;
        try {
          const parsed = JSON.parse(payloadJson) as { doc?: string };
          if (typeof parsed.doc === 'string') {
            mockMarkdownDom.currentDoc = parsed.doc;
          }
        } catch {
          // ignore
        }
      },
      requestSnapshot: (requestId) => {
        if (typeof requestId === 'string') {
          props.onSnapshot(requestId, mockMarkdownDom.currentDoc);
        }
      },
      setMode: (mode) => {
        if (typeof mode === 'string') {
          props.onModeChange?.(mode as EditorMode);
        }
      },
      execCommand: () => undefined,
      insertText: () => undefined,
      setReadOnly: () => undefined,
      setKeyboardInset: () => undefined,
      focusEditor: () => undefined,
      blurEditor: () => undefined,
      requestDiagnostics: () => undefined,
      simulateComposition: () => undefined,
      triggerAutocompleteProbe: () => undefined,
    }));

    return ReactMod.createElement(View, { testID: 'mock-markdown-editor-dom' });
  });

  return {
    __esModule: true,
    default: MockDom,
  };
});

const INITIAL_SAFE_AREA_METRICS = {
  frame: { x: 0, y: 0, width: 1024, height: 768 },
  insets: { top: 20, left: 0, right: 0, bottom: 20 },
};

function makeStage(overrides: Partial<TaskColumnResource> = {}): TaskColumnResource {
  return {
    id: 'col_inbox',
    name: 'Inbox',
    position: 'a0',
    role: 'inbox',
    task_count: 1,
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
    title: 'Ship Task Detail Sheet',
    description: 'Initial description\n- [ ] Check spec\nSee [[T-02]] and [[Project Spec]]',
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
    response: new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  };
}

function errorResponse(status: number, code: string, message: string) {
  return {
    error: { code, message },
    response: new Response(JSON.stringify({ code, message }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  };
}

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { gcTime: 0 },
    },
  });
}

function setViewport(width: number, height: number): void {
  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });
}

async function renderWithProviders(
  node: React.ReactElement,
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly surface?: SurfaceStyle;
    readonly colorMode?: ResolvedColorMode;
    readonly queryClient?: QueryClient;
  } = {},
) {
  const width = options.width ?? 1024;
  const height = options.height ?? 768;
  setViewport(width, height);
  const queryClient = options.queryClient ?? createTestQueryClient();
  const view = await render(
    <SafeAreaProvider
      initialMetrics={{
        ...INITIAL_SAFE_AREA_METRICS,
        frame: { x: 0, y: 0, width, height },
      }}
    >
      <QueryClientProvider client={queryClient}>
        <ThemeProvider
          initialSurface={options.surface ?? 'inset'}
          initialMode={options.colorMode ?? 'light'}
        >
          {node}
        </ThemeProvider>
      </QueryClientProvider>
    </SafeAreaProvider>,
  );
  return { view, queryClient };
}

describe('Ticket #1124: Full-parity autosaving Task detail sheet', () => {
  let tempDir: string;
  let durableStore: DurableStore;
  let stagingStore: DurableWave2StagingStore;
  let queueEngine: PendingChangesEngine;
  let activeQueryClients: QueryClient[];

  beforeEach(async () => {
    activeQueryClients = [];
    jest.clearAllMocks();
    mockMarkdownDom.currentDoc = '';
    mockMarkdownDom.lastSurface = '';

    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-task-detail-1124-'));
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
    for (const qc of activeQueryClients) {
      qc.clear();
    }
    await queueEngine?.stop();
    await durableStore?.close();
    await rm(tempDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  /* ------------------------------------------------------------------------ */
  /* Slice 1: Pure helpers & data mutations                                   */
  /* ------------------------------------------------------------------------ */

  it('guards Waiting On cycles: self, parent/child, and transitive waiting_on chains', () => {
    const parent = makeTask({
      id: 'tsk_parent',
      ref: 'T-01',
      title: 'Parent',
      subtasks: [
        makeTask({
          id: 'tsk_sub',
          ref: 'T-02',
          parent_id: 'tsk_parent',
          title: 'Subtask',
        }),
      ],
    });
    const taskA = makeTask({
      id: 'tsk_a',
      ref: 'T-03',
      title: 'Task A',
      waiting_on: [
        { kind: 'task', target_id: 'tsk_b', label: 'Task B', task_ref: 'T-04', status: 'live' },
      ],
    });
    const taskB = makeTask({
      id: 'tsk_b',
      ref: 'T-04',
      title: 'Task B',
      waiting_on: [
        { kind: 'task', target_id: 'tsk_c', label: 'Task C', task_ref: 'T-05', status: 'live' },
      ],
    });
    const taskC = makeTask({ id: 'tsk_c', ref: 'T-05', title: 'Task C' });
    const unrelated = makeTask({ id: 'tsk_other', ref: 'T-06', title: 'Unrelated' });

    const allTasks = [parent, taskA, taskB, taskC, unrelated];

    expect(wouldCreateWaitingCycle(taskA, 'tsk_a', allTasks)).toBe(true);
    expect(wouldCreateWaitingCycle(parent, 'tsk_sub', allTasks)).toBe(true);
    expect(wouldCreateWaitingCycle(parent.subtasks![0]!, 'tsk_parent', allTasks)).toBe(true);
    expect(wouldCreateWaitingCycle(taskB, 'tsk_a', allTasks)).toBe(true);
    expect(wouldCreateWaitingCycle(taskC, 'tsk_a', allTasks)).toBe(true);
    expect(wouldCreateWaitingCycle(taskC, 'tsk_other', allTasks)).toBe(false);
    expect(wouldCreateWaitingCycle(taskA, 'tsk_c', allTasks)).toBe(false);
  });

  it('formats follow summaries, detach prompts, deleted-event notices, reminders, and recurrence history', () => {
    expect(FOLLOW_DIALOG_LEAD_OPTIONS.map((o) => o.days)).toEqual([0, 1, 3, 7, 14]);
    expect(formatFollowLead(0)).toBe('On the day');
    expect(formatFollowLead(7)).toBe('1 week before');
    expect(
      formatFollowSummary({
        kind: 'event',
        event_id: 'evt_1',
        target_title: 'Board Review',
        show_days_before: 7,
      }),
    ).toBe('With Board Review · 1 week before');
    expect(followDetachPrompt({ kind: 'event', event_id: 'evt_1' })).toBe(
      'Stop following the event and set your own date?',
    );
    expect(followDetachPrompt({ kind: 'birthday', contact_id: 'cnt_1' })).toBe(
      'Stop following the birthday and set your own date?',
    );
    expect(
      eventDeletedBannerText({
        links: [{ kind: 'event', target_id: 'evt_1', title: 'X', status: 'deleted' }],
      }),
    ).toBe('Its event was deleted');
    expect(
      eventDeletedBannerText({
        links: [{ kind: 'contact', target_id: 'cnt_1', title: 'Maya', status: 'live' }],
      }),
    ).toBe('Its birthday was deleted');
    expect(formatRecurrenceHistory(0, undefined, () => 'Dec 10')).toBe('Done 0 times');
    expect(formatRecurrenceHistory(1, '2026-12-10T10:00:00Z', () => 'Dec 10')).toBe(
      'Done 1 time · last on Dec 10',
    );
    expect(formatRecurrenceHistory(4, '2026-12-15T10:00:00Z', () => 'Dec 15')).toBe(
      'Done 4 times · last on Dec 15',
    );
    expect(reminderToSelectValue({ kind: 'minutes_before', offset_minutes: 15 }, true)).toBe(
      '15m',
    );
    expect(selectValueToReminderInput('15m')).toEqual({
      kind: 'minutes_before',
      offset_minutes: 15,
    });
    expect(reminderToSelectValue({ kind: 'day_before' }, false, '09:00')).toBe('day_before');
    expect(selectValueToReminderInput('day_before')).toEqual({ kind: 'day_before' });
  });

  it('executes list ops, description updates (412 conflict & offline), subtasks, and follow/recurrence actions', async () => {
    const queryClient = createTestQueryClient();
    activeQueryClients.push(queryClient);

    const initial = makeTask({
      tags: ['work'],
      links: [{ kind: 'contact', target_id: 'cnt_1', title: 'Maya Lin', status: 'live' }],
      waiting_on: [
        { kind: 'text', target_id: 'Legal signoff', label: 'Legal signoff', status: 'live' },
      ],
    });
    queryClient.setQueryData(TASKS_QUERY_KEYS.detail(initial.id), initial);

    const serverLatest = makeTask({
      description: 'Server edited prose v2',
      etag: '"etag-server-2"',
      version: 2,
    });

    const getMock = jest.fn(async (url: string) => {
      if (url === '/api/v1/tasks/{id}') return okResponse(serverLatest);
      return okResponse({});
    });
    const patchMock = jest.fn(
      async (_url: string, opts: { body?: Record<string, unknown> }) => {
        if (opts.body && opts.body.description === 'Conflict draft') {
          return errorResponse(412, 'precondition_failed', 'ETag mismatch');
        }
        return okResponse({ ...initial, ...(opts.body ?? {}), etag: '"etag-2"', version: 2 });
      },
    );
    const postMock = jest.fn(
      async (url: string, opts?: { body?: Record<string, unknown> }) => {
        if (url === '/api/v1/tasks') {
          return okResponse(
            makeTask({
              id: 'tsk_sub_1',
              ref: 'T-02',
              parent_id: String(opts?.body?.parent_id ?? ''),
              title: String(opts?.body?.title ?? ''),
            }),
            201,
          );
        }
        return okResponse({
          ...initial,
          has_recurrence: false,
          recurrence: undefined,
          follow_event_deleted: false,
          etag: '"etag-3"',
        });
      },
    );

    const apiClient = {
      GET: getMock,
      PATCH: patchMock,
      POST: postMock,
    } as unknown as OutpostApiClient;

    const fetched = await fetchTaskDetail(apiClient, { idOrRef: 'tsk_1', timezone: 'UTC' });
    expect(fetched.etag).toBe('"etag-server-2"');

    const listRes = await executeTaskListOps({
      apiClient,
      queueEngine,
      stagingStore,
      isOffline: false,
      task: initial,
      tags: { add: ['urgent'], remove: ['work'] },
      timezone: 'UTC',
      queryClient,
    });
    expect(listRes.status).toBe('sent');
    expect(patchMock).toHaveBeenCalledWith(
      '/api/v1/tasks/{id}',
      expect.objectContaining({
        body: expect.objectContaining({ tags: ['urgent'] }),
      }),
    );

    const offlineListRes = await executeTaskListOps({
      apiClient,
      queueEngine,
      stagingStore,
      isOffline: true,
      task: initial,
      waitingOn: { add: [{ kind: 'tag', target_id: 'review' }] },
      timezone: 'UTC',
      queryClient,
    });
    expect(offlineListRes.status).toBe('queued');
    expect(offlineListRes.status === 'queued' && offlineListRes.record?.action).toBe(
      TASK_PENDING_ACTIONS.TASK_LIST_OPS,
    );

    const conflictRes = await executeTaskDescriptionUpdate({
      apiClient,
      queueEngine,
      stagingStore,
      isOffline: false,
      task: initial,
      description: 'Conflict draft',
      baseDescription: initial.description,
      timezone: 'UTC',
      queryClient,
    });
    expect(conflictRes.status).toBe('conflict');
    if (conflictRes.status === 'conflict') {
      expect(conflictRes.serverDescription).toBe('Server edited prose v2');
      expect(conflictRes.serverEtag).toBe('"etag-server-2"');
    }

    const offlineDescRes = await executeTaskDescriptionUpdate({
      apiClient,
      queueEngine,
      stagingStore,
      isOffline: true,
      task: initial,
      description: 'Offline prose v2',
      baseDescription: initial.description,
      timezone: 'UTC',
      queryClient,
    });
    expect(offlineDescRes.status).toBe('queued');
    expect(offlineDescRes.status === 'queued' && offlineDescRes.record?.action).toBe(
      TASK_PENDING_ACTIONS.TASK_DESCRIPTION_UPDATE,
    );

    const subRes = await executeTaskCreate({
      apiClient,
      queueEngine,
      stagingStore,
      isOffline: false,
      title: 'Draft release notes',
      parentId: initial.id,
      timezone: 'UTC',
      queryClient,
    });
    expect(subRes.status).toBe('sent');

    expect(
      (
        await executeTaskStopRepeating({
          apiClient,
          queueEngine,
          stagingStore,
          isOffline: false,
          task: { ...initial, has_recurrence: true },
          timezone: 'UTC',
          queryClient,
        })
      ).status,
    ).toBe('sent');

    expect(
      (
        await executeTaskKeepAfterEventDeleted({
          apiClient,
          isOffline: false,
          task: { ...initial, follow_event_deleted: true },
          timezone: 'UTC',
          queryClient,
        })
      ).status,
    ).toBe('sent');

    expect(
      (
        await executeTaskDismissDeletedBlocker({
          apiClient,
          isOffline: false,
          task: initial,
          targetId: 'tsk_deleted',
          queryClient,
        })
      ).status,
    ).toBe('sent');
  });

  /* ------------------------------------------------------------------------ */
  /* Slice 2: Autosaving scalar & op-based fields (online + offline)          */
  /* ------------------------------------------------------------------------ */

  it('autosaves scalar fields (title, stage, priority, reminder, return lead, recurrence, snooze) and op-based tags online & offline with no Save button', async () => {
    const stages: TaskColumnResource[] = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' }),
      makeStage({ id: 'col_doing', name: 'In Progress', role: undefined, position: 'a1' }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done', position: 'a2' }),
    ];

    const recurringTask = makeTask({
      id: 'tsk_rec',
      ref: 'T-09',
      title: 'Monthly security audit',
      due_date: '2026-12-25',
      due_time: '10:00',
      has_recurrence: true,
      recurrence: { frequency: 'monthly', interval: 1, show_days_before_due: 5 },
      completion_count: 3,
      last_completed_at: '2026-11-25T12:00:00Z',
      tags: ['security'],
      etag: '"etag-rec-1"',
    });

    const patchMock = jest.fn(async (_url: string, opts: { body?: Record<string, unknown> }) =>
      okResponse({
        ...recurringTask,
        ...(opts.body ?? {}),
        etag: '"etag-rec-2"',
        version: 2,
      }),
    );
    const postMock = jest.fn(async (url: string) => {
      if (url === '/api/v1/tasks/{id}/stop-repeating') {
        return okResponse({
          ...recurringTask,
          has_recurrence: false,
          recurrence: undefined,
          etag: '"etag-rec-3"',
        });
      }
      if (url === '/api/v1/tasks/{id}/move') {
        return okResponse({
          ...recurringTask,
          column_id: 'col_doing',
          etag: '"etag-rec-4"',
        });
      }
      if (url === '/api/v1/tasks/{id}/snooze') {
        return okResponse({
          ...recurringTask,
          due_date: '2026-12-21',
          scheduled_due_date: '2026-12-25',
          etag: '"etag-rec-5"',
        });
      }
      return okResponse(recurringTask);
    });
    const getMock = jest.fn(async (url: string) => {
      if (url === '/api/v1/tags') {
        return okResponse({
          items: [
            { path: 'security', count: 2, task_count: 2, note_count: 0, drive_count: 0 },
            { path: 'urgent', count: 1, task_count: 1, note_count: 0, drive_count: 0 },
          ],
        });
      }
      return okResponse({ items: [] });
    });
    const apiClient = {
      GET: getMock,
      PATCH: patchMock,
      POST: postMock,
    } as unknown as OutpostApiClient;

    const { view, queryClient } = await renderWithProviders(
      <TaskDetailPane
        task={recurringTask}
        stages={stages}
        knownTasks={[recurringTask]}
        today="2026-12-20"
        timezone="UTC"
        apiClient={apiClient}
        queueEngine={queueEngine}
        stagingStore={stagingStore}
        isOffline={false}
        now={() => new Date('2026-12-20T09:00:00Z')}
      />,
    );
    activeQueryClients.push(queryClient);

    // Permanent T- ID, Stage label (never Column), NO Save button, recurrence history visible
    expect(screen.getByTestId('task-detail-ref').props.children).toBe('T-09');
    expect(screen.getByText('STAGE')).toBeTruthy();
    expect(screen.queryByText(/^Column$/i)).toBeNull();
    expect(screen.queryByText(/^Save$/i)).toBeNull();
    expect(screen.getByTestId('task-detail-recurrence-history').props.children).toContain(
      'Done 3 times · last on',
    );

    // Autosave title on blur
    const titleInput = screen.getByTestId('task-detail-title-input');
    await fireEvent.changeText(titleInput, 'Monthly security audit v2');
    await fireEvent(titleInput, 'blur');
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}',
        expect.objectContaining({
          body: expect.objectContaining({ title: 'Monthly security audit v2' }),
        }),
      );
    });

    // Autosave Stage move
    await fireEvent.press(screen.getByTestId('task-detail-stage-col_doing'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/move',
        expect.objectContaining({
          body: expect.objectContaining({ column_id: 'col_doing' }),
        }),
      );
    });

    // Autosave Priority
    await fireEvent.press(screen.getByTestId('task-detail-priority-high'));
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}',
        expect.objectContaining({
          body: expect.objectContaining({ priority: 'high' }),
        }),
      );
    });

    // Autosave Reminder
    await fireEvent.press(screen.getByTestId('task-detail-reminder-button'));
    await fireEvent.press(screen.getByTestId('task-detail-reminder-option-15m'));
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}',
        expect.objectContaining({
          body: expect.objectContaining({
            reminder: { kind: 'minutes_before', offset_minutes: 15 },
          }),
        }),
      );
    });

    // Autosave recurring "Show on Board from" return lead days (show_days_before_due)
    const leadInput = screen.getByTestId('task-detail-return-lead-days');
    await fireEvent.changeText(leadInput, '10');
    await fireEvent(leadInput, 'blur');
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}',
        expect.objectContaining({
          body: expect.objectContaining({
            recurrence: expect.objectContaining({ show_days_before_due: 10 }),
          }),
        }),
      );
    });

    // Snooze via preset
    await fireEvent.press(screen.getByTestId('task-detail-snooze-button'));
    await fireEvent.press(screen.getByTestId('task-detail-snooze-preset-tomorrow'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/snooze',
        expect.objectContaining({
          body: expect.objectContaining({ due_date: '2026-12-21' }),
        }),
      );
    });

    // Stop repeating
    await fireEvent.press(screen.getByTestId('task-detail-stop-repeating'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/stop-repeating',
        expect.anything(),
      );
    });

    await view.unmount();

    // Offline scalar & op-based tag edit enqueues into durable.db via #1117
    const offlineTask = makeTask({ id: 'tsk_off', ref: 'T-10', tags: ['alpha'] });
    const { queryClient: qc2 } = await renderWithProviders(
      <TaskDetailPane
        task={offlineTask}
        stages={stages}
        today="2026-12-20"
        timezone="UTC"
        apiClient={null}
        queueEngine={queueEngine}
        stagingStore={stagingStore}
        isOffline={true}
      />,
    );
    activeQueryClients.push(qc2);

    await fireEvent.press(screen.getByTestId('task-detail-priority-medium'));
    await fireEvent.press(screen.getByTestId('task-detail-tags-pill-alpha-remove'));

    await waitFor(async () => {
      const snap = await queueEngine.refreshSnapshot();
      const actions = snap.items.map((i) => i.action);
      expect(actions).toContain(TASK_PENDING_ACTIONS.TASK_PATCH);
      expect(actions).toContain(TASK_PENDING_ACTIONS.TASK_LIST_OPS);
    });
  });

  /* ------------------------------------------------------------------------ */
  /* Slice 3: NativeMarkdownView -> MarkdownEditorSheet round-trip            */
  /* ------------------------------------------------------------------------ */

  it('renders NativeMarkdownView with interactive checkbox autosave and full-screen MarkdownEditorSheet round-trip', async () => {
    const task = makeTask({
      id: 'tsk_md',
      ref: 'T-15',
      description: 'Notes:\n- [ ] Review PR\nSee [[Project Spec]]',
    });
    const onOpenNoteLink = jest.fn();
    const patchMock = jest.fn(async (_url: string, opts: { body?: Record<string, unknown> }) =>
      okResponse({
        ...task,
        description: String(opts.body?.description ?? task.description),
        etag: '"etag-md-2"',
        version: 2,
      }),
    );
    const apiClient = { PATCH: patchMock } as unknown as OutpostApiClient;

    const { queryClient } = await renderWithProviders(
      <TaskDetailPane
        task={task}
        today="2026-12-20"
        timezone="UTC"
        apiClient={apiClient}
        queueEngine={queueEngine}
        stagingStore={stagingStore}
        isOffline={false}
        onOpenNoteLink={onOpenNoteLink}
      />,
    );
    activeQueryClients.push(queryClient);

    // NativeMarkdownView renders without mounting MarkdownEditorSheet until tapped
    expect(screen.getByTestId('task-detail-description-view')).toBeTruthy();
    expect(screen.queryByTestId('task-detail-markdown-editor-sheet')).toBeNull();

    // Tapping [[Project Spec]] note wikilink invokes onOpenNoteLink
    await fireEvent.press(screen.getByTestId('native-md-note-link-Project Spec'));
    expect(onOpenNoteLink).toHaveBeenCalledWith('Project Spec', undefined);

    // Toggling inline checkbox in NativeMarkdownView autosaves updated Markdown
    await fireEvent.press(screen.getByTestId('native-md-checkbox-1'));
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}',
        expect.objectContaining({
          body: { description: 'Notes:\n- [x] Review PR\nSee [[Project Spec]]' },
        }),
      );
    });

    // Tapping Edit opens full-screen MarkdownEditorSheet with surface="task"
    await fireEvent.press(screen.getByTestId('task-detail-description-edit'));
    await waitFor(() => {
      expect(screen.getByTestId('task-detail-markdown-editor-sheet')).toBeTruthy();
    });
    expect(mockMarkdownDom.lastSurface).toBe('task');

    // Simulate user editing Markdown inside CodeMirror DOM and tapping Done
    await act(async () => {
      mockMarkdownDom.triggerDocChange('Updated full-screen Markdown prose', 2);
    });
    await fireEvent.press(screen.getByTestId('md-sheet-done'));

    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}',
        expect.objectContaining({
          body: { description: 'Updated full-screen Markdown prose' },
        }),
      );
    });
    expect(screen.queryByTestId('task-detail-markdown-editor-sheet')).toBeNull();
    expect(screen.getByText('Updated full-screen Markdown prose')).toBeTruthy();
  });

  /* ------------------------------------------------------------------------ */
  /* Slice 4: 412 description conflict UI with REAL SQLite durable.db         */
  /* ------------------------------------------------------------------------ */

  it('opens 412 two-version description conflict UI from real SQLite durable.db snapshot and settles Copy, Reload latest, and Overwrite', async () => {
    const task = makeTask({
      id: 'tsk_conflict',
      ref: 'T-20',
      description: 'Base text v1',
      etag: '"etag-v1"',
    });

    // 1. Seed a real pending change + durable task_description_conflicts snapshot in SQLite
    const pending1 = await enqueueTaskDescriptionUpdate(queueEngine, stagingStore, {
      serverTaskId: task.id,
      ifMatch: '"etag-v1"',
      description: 'My offline prose v2',
      baseDescription: 'Base text v1',
      timezone: 'UTC',
    });
    await stagingStore.saveTaskDescriptionConflict({
      taskId: task.id,
      pendingChangeId: pending1.id,
      baseEtag: '"etag-v1"',
      serverEtag: '"etag-server-v2"',
      localDescription: 'My offline prose v2',
      serverDescription: 'Server prose edited on desktop',
      baseDescription: 'Base text v1',
    });

    const getMock = jest.fn(async () =>
      okResponse({
        ...task,
        description: 'Server prose edited on desktop',
        etag: '"etag-server-v2"',
        version: 2,
      }),
    );
    const apiClient = { GET: getMock } as unknown as OutpostApiClient;

    const { view, queryClient } = await renderWithProviders(
      <TaskDetailPane
        task={task}
        today="2026-12-20"
        timezone="UTC"
        apiClient={apiClient}
        queueEngine={queueEngine}
        stagingStore={stagingStore}
        isOffline={false}
      />,
    );
    activeQueryClients.push(queryClient);

    // Modal auto-opens with both versions visible
    await waitFor(() => {
      expect(screen.getByTestId('task-desc-conflict-modal')).toBeTruthy();
    });
    expect(screen.getByTestId('task-desc-conflict-local-text').props.children).toBe(
      'My offline prose v2',
    );
    expect(screen.getByTestId('task-desc-conflict-server-text').props.children).toBe(
      'Server prose edited on desktop',
    );

    // Copy unsaved text copies via expo-clipboard WITHOUT clearing the durable snapshot
    await fireEvent.press(screen.getByTestId('task-desc-conflict-copy'));
    await waitFor(() => {
      expect(Clipboard.setStringAsync).toHaveBeenCalledWith('My offline prose v2');
    });
    expect(await stagingStore.getTaskDescriptionConflict(task.id)).not.toBeNull();

    // Reload latest discards the pending change and clears the SQLite conflict row
    await fireEvent.press(screen.getByTestId('task-desc-conflict-reload'));
    await waitFor(async () => {
      expect(await stagingStore.getTaskDescriptionConflict(task.id)).toBeNull();
    });
    expect(
      (await queueEngine.refreshSnapshot()).items.some((i) => i.id === pending1.id),
    ).toBe(false);
    expect(screen.getByText('Server prose edited on desktop')).toBeTruthy();
    await view.unmount();

    // 2. Test Overwrite path against a fresh durable SQLite conflict snapshot
    const pending2 = await enqueueTaskDescriptionUpdate(queueEngine, stagingStore, {
      serverTaskId: task.id,
      ifMatch: '"etag-v1"',
      description: 'Overwrite local prose v3',
      baseDescription: 'Base text v1',
      timezone: 'UTC',
    });
    await stagingStore.saveTaskDescriptionConflict({
      taskId: task.id,
      pendingChangeId: pending2.id,
      baseEtag: '"etag-v1"',
      serverEtag: '"etag-server-v2"',
      localDescription: 'Overwrite local prose v3',
      serverDescription: 'Server prose edited on desktop',
      baseDescription: 'Base text v1',
    });

    const onOverwrite = jest.fn();
    const { queryClient: qc2 } = await renderWithProviders(
      <TaskDescriptionConflictModal
        visible={true}
        taskId={task.id}
        taskTitle={task.title}
        taskRef={task.ref}
        localDescription="Overwrite local prose v3"
        serverDescription="Server prose edited on desktop"
        serverEtag='"etag-server-v2"'
        pendingChangeId={pending2.id}
        queueEngine={queueEngine}
        stagingStore={stagingStore}
        onReloadLatest={jest.fn()}
        onOverwrite={onOverwrite}
        onClose={jest.fn()}
      />,
    );
    activeQueryClients.push(qc2);

    await fireEvent.press(screen.getByTestId('task-desc-conflict-overwrite'));
    await waitFor(() => {
      expect(onOverwrite).toHaveBeenCalledWith({
        description: 'Overwrite local prose v3',
        serverEtag: '"etag-server-v2"',
      });
    });
    // Durable conflict row cleared & pending item retried with forceOverwrite anchored to reviewed server ETag
    expect(await stagingStore.getTaskDescriptionConflict(task.id)).toBeNull();
    const retried = (await queueEngine.refreshSnapshot()).items.find(
      (i) => i.id === pending2.id,
    );
    expect(retried?.ifMatch).toBe('"etag-server-v2"');
    expect((retried?.payload as Record<string, unknown>).forceOverwrite).toBe(true);
    expect((retried?.payload as Record<string, unknown>).baseDescription).toBe(
      'Server prose edited on desktop',
    );
  });

  /* ------------------------------------------------------------------------ */
  /* Slice 5: Subtasks inline tick, + Add subtask & same-sheet breadcrumb     */
  /* ------------------------------------------------------------------------ */

  it('supports inline Subtask tick, + Add subtask, and same-sheet parent breadcrumb navigation', async () => {
    const sub1 = makeTask({
      id: 'tsk_sub_1',
      ref: 'T-02',
      parent_id: 'tsk_parent',
      parent_title: 'Launch Mobile Wave 2',
      title: 'Verify iOS gestures',
      etag: '"etag-sub-1"',
    });
    const parent = makeTask({
      id: 'tsk_parent',
      ref: 'T-01',
      title: 'Launch Mobile Wave 2',
      subtasks: [sub1],
      etag: '"etag-parent-1"',
    });

    const postMock = jest.fn(
      async (url: string, opts?: { body?: Record<string, unknown> }) => {
        if (url === '/api/v1/tasks/{id}/complete') {
          return okResponse({ ...sub1, completed_at: '2026-12-20T12:00:00Z' });
        }
        if (url === '/api/v1/tasks') {
          return okResponse(
            makeTask({
              id: 'tsk_sub_2',
              ref: 'T-03',
              parent_id: parent.id,
              parent_title: parent.title,
              title: String(opts?.body?.title ?? ''),
            }),
            201,
          );
        }
        return okResponse(parent);
      },
    );
    const getMock = jest.fn(async (url: string, opts?: { params?: { path?: { id?: string } } }) => {
      if (url === '/api/v1/tasks/{id}' && opts?.params?.path?.id === sub1.id) {
        return okResponse(sub1);
      }
      return okResponse(parent);
    });
    const apiClient = { GET: getMock, POST: postMock } as unknown as OutpostApiClient;

    const { queryClient } = await renderWithProviders(
      <TaskDetailPane
        task={parent}
        knownTasks={[parent]}
        today="2026-12-20"
        timezone="UTC"
        apiClient={apiClient}
        queueEngine={queueEngine}
        stagingStore={stagingStore}
        isOffline={false}
      />,
    );
    activeQueryClients.push(queryClient);

    // Inline tick subtask
    expect(screen.getByTestId('task-detail-subtask-count').props.children).toBe('0/1');
    await fireEvent.press(screen.getByTestId('task-detail-subtask-check-tsk_sub_1'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/complete',
        expect.objectContaining({
          params: expect.objectContaining({ path: { id: 'tsk_sub_1' } }),
        }),
      );
    });
    expect(screen.getByTestId('task-detail-subtask-count').props.children).toBe('1/1');

    // Inline + Add subtask
    await fireEvent.changeText(
      screen.getByTestId('task-detail-add-subtask-input'),
      'Verify Android gestures',
    );
    await fireEvent.press(screen.getByTestId('task-detail-add-subtask-submit'));
    await waitFor(() => {
      expect(screen.getByTestId('task-detail-subtask-row-tsk_sub_2')).toBeTruthy();
    });

    // Tapping a subtask opens it in the SAME sheet with a parent breadcrumb and hides nested subtasks
    await fireEvent.press(screen.getByTestId('task-detail-subtask-open-tsk_sub_1'));
    await waitFor(() => {
      expect(screen.getByTestId('task-detail-ref').props.children).toBe('T-02');
    });
    expect(screen.getByTestId('task-detail-parent-breadcrumb')).toBeTruthy();
    expect(screen.getByText('T-01 · Launch Mobile Wave 2')).toBeTruthy();
    expect(screen.queryByTestId('task-detail-subtasks-section')).toBeNull();
    expect(screen.getByTestId('task-detail-make-task')).toBeTruthy();

    // Tapping parent breadcrumb returns to parent in the same sheet
    await fireEvent.press(screen.getByTestId('task-detail-parent-breadcrumb'));
    await waitFor(() => {
      expect(screen.getByTestId('task-detail-ref').props.children).toBe('T-01');
    });
    expect(screen.queryByTestId('task-detail-parent-breadcrumb')).toBeNull();
  });

  /* ------------------------------------------------------------------------ */
  /* Slice 6: Waiting On cycle guard + Contact PersonAvatar + Tag + Text      */
  /* ------------------------------------------------------------------------ */

  it('enforces Waiting On cycle guard and renders Contact PersonAvatar, Tag, plain text, and deleted blocker Dismiss', async () => {
    const taskA = makeTask({
      id: 'tsk_a',
      ref: 'T-01',
      title: 'Deploy API',
      is_blocked: true,
      waiting_on: [
        { kind: 'contact', target_id: 'cnt_maya', label: 'Maya Lin', status: 'live' },
        { kind: 'task', target_id: 'tsk_gone', label: 'Old migration', task_ref: 'T-99', status: 'deleted' },
      ],
    });
    const taskB = makeTask({
      id: 'tsk_b',
      ref: 'T-02',
      title: 'Run smoke tests',
      waiting_on: [
        { kind: 'task', target_id: 'tsk_a', label: 'Deploy API', task_ref: 'T-01', status: 'live' },
      ],
    });
    const knownContacts = [
      {
        id: 'cnt_maya',
        label: 'Maya Lin',
        email: 'maya@outpost.test',
        photoUrl: 'https://demo.outpost.test/api/v1/contacts/cnt_maya/photo',
      },
      {
        id: 'cnt_sam',
        label: 'Sam Park',
        email: 'sam@outpost.test',
        photoUrl: null,
      },
    ];

    const patchMock = jest.fn(async (_url: string, opts: { body?: Record<string, unknown> }) =>
      okResponse({ ...taskA, ...(opts.body ?? {}), etag: '"etag-2"' }),
    );
    const postMock = jest.fn(async () =>
      okResponse({
        ...taskA,
        waiting_on: [{ kind: 'contact', target_id: 'cnt_maya', label: 'Maya Lin', status: 'live' }],
      }),
    );
    const getMock = jest.fn(async () => okResponse({ items: [] }));
    const apiClient = { GET: getMock, PATCH: patchMock, POST: postMock } as unknown as OutpostApiClient;

    const { queryClient } = await renderWithProviders(
      <TaskDetailPane
        task={taskA}
        knownTasks={[taskA, taskB]}
        knownContacts={knownContacts}
        today="2026-12-20"
        timezone="UTC"
        apiClient={apiClient}
        isOffline={false}
      />,
    );
    activeQueryClients.push(queryClient);

    // Renders Contact @ with #1111's PersonAvatar and deleted blocker Dismiss button
    expect(screen.getByTestId('task-waiting-avatar-cnt_maya')).toBeTruthy();
    expect(screen.getByText('@Maya Lin')).toBeTruthy();
    expect(screen.getByText('Blocker deleted')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('task-waiting-dismiss-tsk_gone'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/dismiss-deleted-blocker',
        expect.objectContaining({
          body: { target_id: 'tsk_gone' },
        }),
      );
    });

    // Open Waiting On picker: selecting taskB (which already waits on taskA) triggers cycle guard!
    await fireEvent.press(screen.getByTestId('task-waiting-add-button'));
    await waitFor(() => {
      expect(screen.getByTestId('task-waiting-picker-modal')).toBeTruthy();
    });
    expect(screen.getByTestId('task-waiting-cycle-badge-tsk_b')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('task-waiting-option-task-tsk_b'));
    expect(screen.getByTestId('task-waiting-cycle-error').props.children).toContain(
      'dependency cycle',
    );
    expect(patchMock).not.toHaveBeenCalled();

    // Add a plain text blocker cleanly
    await fireEvent.press(screen.getByTestId('task-waiting-tab-text'));
    await fireEvent.changeText(
      screen.getByTestId('task-waiting-search-input'),
      'Vendor invoice',
    );
    await fireEvent.press(screen.getByTestId('task-waiting-option-text'));
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}',
        expect.objectContaining({
          body: expect.objectContaining({
            waiting_on: expect.arrayContaining([
              expect.objectContaining({ kind: 'text', label: 'Vendor invoice' }),
            ]),
          }),
        }),
      );
    });
  });

  /* ------------------------------------------------------------------------ */
  /* Slice 7: Event/Birthday following, detach confirm & deleted Keep/Delete  */
  /* ------------------------------------------------------------------------ */

  it('supports Event/Birthday following via Calendar queries, confirmation before breaking follow, and deleted-event Keep/Delete', async () => {
    const followingTask = makeTask({
      id: 'tsk_fol',
      ref: 'T-30',
      title: 'Prepare slides',
      due_date: '2026-12-27',
      follow: {
        kind: 'event',
        event_id: 'evt_board',
        target_title: 'Board Review',
        show_days_before: 7,
        repeating: true,
      },
    });

    const patchMock = jest.fn(async (_url: string, opts: { body?: Record<string, unknown> }) =>
      okResponse({
        ...followingTask,
        ...(opts.body ?? {}),
        follow:
          (opts.body?.follow as { kind?: string } | undefined)?.kind === 'none'
            ? undefined
            : followingTask.follow,
        etag: '"etag-fol-2"',
      }),
    );
    const postMock = jest.fn(async () =>
      okResponse({
        ...followingTask,
        follow: undefined,
        follow_event_deleted: false,
      }),
    );
    const deleteMock = jest.fn(async () => okResponse(undefined, 204));
    const getMock = jest.fn(async (url: string) => {
      if (url === '/api/v1/calendar/occurrences') {
        return okResponse({
          items: [
            {
              id: 'evt_q1',
              calendar_id: 'cal_1',
              summary: 'Q1 Planning',
              start: '2026-12-28T10:00:00Z',
              end: '2026-12-28T11:00:00Z',
              editable_start: true,
              etag: '"ev-1"',
            },
          ],
          incomplete: false,
          next_cursor: null,
        });
      }
      if (url === '/api/v1/calendar/birthdays') {
        return okResponse({
          items: [{ contact_id: 'cnt_maya', date: '2026-12-30', summary: "Maya's Birthday" }],
          next_cursor: null,
        });
      }
      return okResponse({ items: [] });
    });
    const apiClient = {
      GET: getMock,
      PATCH: patchMock,
      POST: postMock,
      DELETE: deleteMock,
    } as unknown as OutpostApiClient;

    const { view, queryClient } = await renderWithProviders(
      <TaskDetailPane
        task={followingTask}
        today="2026-12-20"
        timezone="UTC"
        apiClient={apiClient}
        isOffline={false}
      />,
    );
    activeQueryClients.push(queryClient);

    // Renders "With Board Review · 1 week before" & repeating note
    expect(screen.getByTestId('task-follow-summary').props.children).toBe(
      'With Board Review · 1 week before',
    );
    expect(screen.getByTestId('task-follow-repeat-note')).toBeTruthy();

    // Attempting to clear due date asks explicit confirmation before breaking follow
    await fireEvent.press(screen.getByTestId('task-detail-due-date-clear'));
    await waitFor(() => {
      expect(screen.getByTestId('task-follow-detach-modal')).toBeTruthy();
    });
    expect(screen.getByText('Stop following the event and set your own date?')).toBeTruthy();

    // Cancel keeps follow intact (no PATCH sent)
    await fireEvent.press(screen.getByTestId('task-follow-detach-cancel'));
    expect(patchMock).not.toHaveBeenCalled();

    // Proceed breaks follow and applies the edit
    await fireEvent.press(screen.getByTestId('task-detail-due-date-clear'));
    await fireEvent.press(screen.getByTestId('task-follow-detach-proceed'));
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}',
        expect.objectContaining({
          body: expect.objectContaining({
            follow: { kind: 'none' },
            due_date: '',
          }),
        }),
      );
    });
    await view.unmount();

    // Now test attaching a Calendar event follow + "Its event was deleted" Keep/Delete actions
    const deletedEventTask = makeTask({
      id: 'tsk_del_ev',
      ref: 'T-31',
      title: 'Book flights',
      follow_event_deleted: true,
      links: [{ kind: 'event', target_id: 'evt_deleted', title: 'Offsite', status: 'deleted' }],
    });
    const onTaskDeleted = jest.fn();
    const { view: view2, queryClient: qc2 } = await renderWithProviders(
      <TaskDetailPane
        task={deletedEventTask}
        today="2026-12-20"
        timezone="UTC"
        apiClient={apiClient}
        isOffline={false}
        onTaskDeleted={onTaskDeleted}
      />,
    );
    activeQueryClients.push(qc2);

    expect(screen.getByTestId('task-follow-deleted-text').props.children).toBe(
      'Its event was deleted',
    );

    // Open follow picker -> queries Calendar events & birthdays via #1114
    await fireEvent.press(screen.getByTestId('task-follow-picker-open'));
    await waitFor(() => {
      expect(screen.getByTestId('task-follow-option-event-evt_q1')).toBeTruthy();
      expect(screen.getByTestId('task-follow-option-birthday-cnt_maya')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('task-follow-option-birthday-cnt_maya'));
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}',
        expect.objectContaining({
          body: expect.objectContaining({
            follow: { kind: 'birthday', contact_id: 'cnt_maya', show_days_before: 7 },
          }),
        }),
      );
    });

    // Keep action calls POST /api/v1/tasks/{id}/keep-after-event-deleted
    await fireEvent.press(screen.getByTestId('task-follow-deleted-keep'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/keep-after-event-deleted',
        expect.anything(),
      );
    });
    await view2.unmount();

    // Delete action on a separate deleted-event task calls DELETE /api/v1/tasks/{id}
    const { queryClient: qc3 } = await renderWithProviders(
      <TaskDetailPane
        task={deletedEventTask}
        today="2026-12-20"
        timezone="UTC"
        apiClient={apiClient}
        isOffline={false}
        onTaskDeleted={onTaskDeleted}
      />,
    );
    activeQueryClients.push(qc3);
    await fireEvent.press(screen.getByTestId('task-follow-deleted-delete'));
    await waitFor(() => {
      expect(deleteMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}',
        expect.objectContaining({
          params: expect.objectContaining({ path: { id: 'tsk_del_ev' } }),
        }),
      );
    });
    expect(onTaskDeleted).toHaveBeenCalledWith(expect.objectContaining({ id: 'tsk_del_ev' }));
  });

  /* ------------------------------------------------------------------------ */
  /* Slice 8: Cross-App links & Quick-Add expand -> full sheet                */
  /* ------------------------------------------------------------------------ */

  it('adds/removes cross-App links, opens built targets via onOpenLink, keeps Notes/Drive read-only, and expands Quick-Add into the full Task sheet', async () => {
    const taskWithLinks = makeTask({
      id: 'tsk_lnk',
      ref: 'T-40',
      links: [
        { kind: 'contact', target_id: 'cnt_maya', title: 'Maya Lin', status: 'live' },
        { kind: 'note', target_id: 'itm_note_1', title: 'Design Doc', status: 'live' },
      ],
    });

    const onOpenLink = jest.fn();
    const patchMock = jest.fn(async (_url: string, opts: { body?: Record<string, unknown> }) =>
      okResponse({ ...taskWithLinks, ...(opts.body ?? {}), etag: '"etag-lnk-2"' }),
    );
    let expandedTask: TaskResource | null = null;
    const postMock = jest.fn(async (url: string, opts?: { body?: Record<string, unknown> }) => {
      if (url === '/api/v1/tasks/{id}/resolve-link') {
        return okResponse({
          healed: false,
          link: { kind: 'contact', target_id: 'cnt_maya', title: 'Maya Lin', status: 'live' },
        });
      }
      if (url === '/api/v1/tasks') {
        expandedTask = makeTask({
          id: 'tsk_expanded',
          ref: 'T-41',
          title: String(opts?.body?.title ?? ''),
          tags: (opts?.body?.tags as string[] | undefined) ?? [],
          due_date: opts?.body?.due_date as string | undefined,
          due_time: opts?.body?.due_time as string | undefined,
        });
        return okResponse(expandedTask, 201);
      }
      return okResponse(taskWithLinks);
    });
    const getMock = jest.fn(async (url: string, opts?: { params?: { path?: { id?: string } } }) => {
      if (url === '/api/v1/tasks/{id}') {
        const id = opts?.params?.path?.id;
        if (id === 'tsk_expanded' && expandedTask) {
          return okResponse(expandedTask);
        }
        return okResponse(taskWithLinks);
      }
      if (url === '/api/v1/mail/search') {
        return okResponse({
          items: [
            {
              id: 'msg_99',
              account_id: 'acc_1',
              thread_id: 'thr_99',
              subject: 'Q4 Budget Approval',
              subject_highlight: { text: 'Q4 Budget Approval', spans: [] },
              folder_name: 'Inbox',
            },
          ],
          has_more: false,
          next_cursor: null,
        });
      }
      if (url === '/api/v1/tasks/columns') {
        return okResponse({
          items: [
            makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' }),
            makeStage({ id: 'col_done', name: 'Done', role: 'done', position: 'a1' }),
          ],
        });
      }
      if (url === '/api/v1/tasks') {
        return okResponse({ items: [taskWithLinks], has_more: false, next_cursor: null });
      }
      if (url === '/api/v1/tasks/counts') {
        return okResponse({ all: 1, today: 0, upcoming: 0, archive: 0, trash: 0 });
      }
      return okResponse({ items: [] });
    });

    const apiClient = { GET: getMock, PATCH: patchMock, POST: postMock } as unknown as OutpostApiClient;

    const { view, queryClient } = await renderWithProviders(
      <TaskDetailPane
        task={taskWithLinks}
        today="2026-12-20"
        timezone="UTC"
        apiClient={apiClient}
        isOffline={false}
        onOpenLink={onOpenLink}
      />,
    );
    activeQueryClients.push(queryClient);

    // Built Contact link calls onOpenLink; unbuilt Note link stays a plain read-only chip
    expect(screen.getByTestId('task-link-readonly-note-itm_note_1')).toBeTruthy();
    expect(screen.queryByTestId('task-link-open-note-itm_note_1')).toBeNull();

    await fireEvent.press(screen.getByTestId('task-link-open-contact-cnt_maya'));
    await waitFor(() => {
      expect(onOpenLink).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'contact', target_id: 'cnt_maya' }),
      );
    });

    // + Add link -> search Email -> attach link via op-based PATCH
    await fireEvent.press(screen.getByTestId('task-links-add-button'));
    await fireEvent.press(screen.getByTestId('task-link-tab-email'));
    await fireEvent.changeText(screen.getByTestId('task-link-search-input'), 'Budget');
    await waitFor(() => {
      expect(screen.getByTestId('task-link-option-email-msg_99')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('task-link-option-email-msg_99'));
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}',
        expect.objectContaining({
          body: expect.objectContaining({
            links: expect.arrayContaining([
              expect.objectContaining({ kind: 'email', target_id: 'msg_99' }),
            ]),
          }),
        }),
      );
    });
    await view.unmount();

    // Quick-Add expand in TasksScreen opens full TaskDetailPane pre-filled with parsed draft!
    const { view: tabletScreen, queryClient: qc2 } = await renderWithProviders(
      <AppShell activeRoute="tasks" onNavigate={jest.fn()}>
        <TasksScreen
          apiClient={apiClient}
          timezone="UTC"
          now={() => new Date('2026-12-20T10:00:00Z')}
          initialDisplayMode="list"
        />
      </AppShell>,
      { width: 1024, height: 768 },
    );
    activeQueryClients.push(qc2);

    await waitFor(() => {
      expect(screen.getByTestId('task-list-row-tsk_lnk')).toBeTruthy();
    });

    await fireEvent.press(screen.getByTestId('tasks-header-new-button'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-quick-add-sheet')).toBeTruthy();
    });
    await fireEvent.changeText(
      screen.getByTestId('tasks-quick-add-input'),
      'Plan offsite #work tomorrow 14:00',
    );
    await fireEvent.press(screen.getByTestId('tasks-quick-add-expand'));

    // Tablet right-hand detail panel opens pre-filled with the parsed draft & creates the task
    await waitFor(() => {
      expect(screen.getByTestId('tasks-detail-tablet-panel')).toBeTruthy();
      expect(screen.getByTestId('task-detail-title-input').props.value).toBe(
        'Plan offsite',
      );
    });
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/tasks',
        expect.objectContaining({
          body: expect.objectContaining({
            title: 'Plan offsite',
            tags: ['work'],
            due_date: '2026-12-21',
            due_time: '14:00',
          }),
        }),
      );
    });
    await tabletScreen.unmount();

    // Phone tap on task row opens full-height slide-up TaskDetailPane modal
    const { queryClient: qc3 } = await renderWithProviders(
      <AppShell activeRoute="tasks" onNavigate={jest.fn()}>
        <TasksScreen
          apiClient={apiClient}
          timezone="UTC"
          now={() => new Date('2026-12-20T10:00:00Z')}
        />
      </AppShell>,
      { width: 390, height: 844 },
    );
    activeQueryClients.push(qc3);

    await waitFor(() => {
      expect(screen.getByTestId('task-list-row-tsk_lnk')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('task-list-row-tsk_lnk'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-detail-phone-modal')).toBeTruthy();
      expect(screen.getByTestId('task-detail-surface-phone')).toBeTruthy();
    });
  });

  /* ------------------------------------------------------------------------ */
  /* Slice 9: 3 Tablet Surface styles + Phone look in Light & Dark modes      */
  /* ------------------------------------------------------------------------ */

  it('renders concrete per-style visual diffs across all 3 tablet Surface styles and Phone look in Light & Dark modes', async () => {
    const task = makeTask({ id: 'tsk_surf', ref: 'T-50', tags: ['design'] });
    const stages = [makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' })];

    for (const colorMode of ['light', 'dark'] as const) {
      const palette = resolveTheme({
        mode: colorMode,
        systemColorScheme: colorMode,
        surface: 'inset',
        paletteId: 'graphite',
        isPhone: false,
      }).colors;

      // 1. Tablet Inset & Cards (`inset`)
      const insetRender = await renderWithProviders(
        <TaskDetailPane
          task={task}
          stages={stages}
          presentation="panel"
          today="2026-12-20"
          timezone="UTC"
        />,
        { width: 1024, height: 768, surface: 'inset', colorMode },
      );
      activeQueryClients.push(insetRender.queryClient);
      const insetPane = StyleSheet.flatten(
        screen.getByTestId('task-detail-pane').props.style,
      );
      const insetHeader = StyleSheet.flatten(
        screen.getByTestId('task-detail-surface-inset').props.style,
      );
      const insetTitleCard = StyleSheet.flatten(
        screen.getByTestId('task-detail-section-title').props.style,
      );
      expect(insetPane.backgroundColor).toBe(palette.bgChrome);
      expect(insetHeader.backgroundColor).toBe(palette.bgElevated);
      expect(insetTitleCard.backgroundColor).toBe(palette.bgElevated);
      expect(insetTitleCard.borderWidth).toBe(1);
      await insetRender.view.unmount();

      // 2. Tablet Inset & Flat (`hybrid`)
      const hybridRender = await renderWithProviders(
        <TaskDetailPane
          task={task}
          stages={stages}
          presentation="panel"
          today="2026-12-20"
          timezone="UTC"
        />,
        { width: 1024, height: 768, surface: 'hybrid', colorMode },
      );
      activeQueryClients.push(hybridRender.queryClient);
      const hybridPane = StyleSheet.flatten(
        screen.getByTestId('task-detail-pane').props.style,
      );
      const hybridHeader = StyleSheet.flatten(
        screen.getByTestId('task-detail-surface-hybrid').props.style,
      );
      const hybridTitleSection = StyleSheet.flatten(
        screen.getByTestId('task-detail-section-title').props.style,
      );
      expect(hybridPane.backgroundColor).toBe(palette.bgCanvas);
      expect(hybridHeader.backgroundColor).toBe(palette.bgCanvas);
      expect(hybridHeader.borderBottomColor).toBe(palette.borderHairline);
      expect(hybridTitleSection.borderWidth).toBeUndefined();
      await hybridRender.view.unmount();

      // 3. Tablet Flat Architectural (`flat`)
      const flatRender = await renderWithProviders(
        <TaskDetailPane
          task={task}
          stages={stages}
          presentation="panel"
          today="2026-12-20"
          timezone="UTC"
        />,
        { width: 1024, height: 768, surface: 'flat', colorMode },
      );
      activeQueryClients.push(flatRender.queryClient);
      const flatPane = StyleSheet.flatten(
        screen.getByTestId('task-detail-pane').props.style,
      );
      const flatHeader = StyleSheet.flatten(
        screen.getByTestId('task-detail-surface-flat').props.style,
      );
      expect(flatPane.borderRadius).toBe(0);
      expect(flatPane.borderColor).toBe(palette.borderStrong);
      expect(flatHeader.borderBottomColor).toBe(palette.borderStrong);
      await flatRender.view.unmount();

      // 4. Phone look (`phone`, ignores saved surface style)
      const phoneRender = await renderWithProviders(
        <TaskDetailPane
          task={task}
          stages={stages}
          presentation="sheet"
          today="2026-12-20"
          timezone="UTC"
          onClose={jest.fn()}
        />,
        { width: 390, height: 844, surface: 'inset', colorMode },
      );
      activeQueryClients.push(phoneRender.queryClient);
      const phonePane = StyleSheet.flatten(
        screen.getByTestId('task-detail-pane').props.style,
      );
      const phoneHeader = StyleSheet.flatten(
        screen.getByTestId('task-detail-surface-phone').props.style,
      );
      expect(phonePane.backgroundColor).toBe(palette.bgCanvas);
      expect(phonePane.borderRadius).toBe(0);
      expect(phoneHeader.backgroundColor).toBe(palette.bgCanvas);
      expect(screen.getByTestId('task-detail-back-button')).toBeTruthy();
      await phoneRender.view.unmount();
    }
  });
});
