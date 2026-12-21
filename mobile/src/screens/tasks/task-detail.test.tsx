import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import React from 'react';
import { Alert, BackHandler, Dimensions, StyleSheet } from 'react-native';
import * as GestureHandler from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { EditorMode, MarkdownEditorDomRef } from '@/markdown-editor';
import {
  AppShell,
  closeAllOverlayDetails,
  getOverlayDetailStack,
} from '@/navigation';
import { UnifiedSearchHost } from '@/screens/search';
import { MOBILE_CAPABILITIES } from '@/auth/capabilities';
import { ME_CAPABILITIES_QUERY_KEY } from '@/settings/me-capabilities';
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
import { tagsQueryKeys } from '@/tags';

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
  executeTaskScalarPatch,
  executeTaskStopRepeating,
  fetchTaskDetail,
  isLocalTaskId,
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
  lastAutoFocus: false,
  lastHostFeaturesJson: '{}',
  lastNoteSuggestionsJson: '[]',
  lastTaskSuggestionsJson: '[]',
  lastTagSuggestionsJson: '[]',
  focusEditorCalls: [] as (string | undefined)[],
  hostResponses: {} as Record<string, string>,
  triggerDocChange: (_doc: string, _rev: number) => undefined as void,
  triggerDomReady: () => undefined as void,
  triggerOpenTask: (_ref: string) => undefined as void,
  triggerHostRequest: (_requestId: string, _kind: string, _payloadJson: string) =>
    undefined as void,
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
      readonly hostFeaturesJson?: string;
      readonly noteSuggestionsJson?: string;
      readonly taskSuggestionsJson?: string;
      readonly tagSuggestionsJson?: string;
      readonly onDomReady: () => void;
      readonly onDocChange: (doc: string, localRevision: number) => void;
      readonly onSnapshot: (requestId: string, doc: string) => void;
      readonly onModeChange?: (mode: EditorMode) => void;
      readonly onOpenTask?: (ref: string) => void;
      readonly onHostRequest?: (requestId: string, kind: string, payloadJson: string) => void;
    }
  >(function MockDom(props, ref) {
    mockMarkdownDom.lastSurface = props.surface ?? '';
    mockMarkdownDom.lastHostFeaturesJson = props.hostFeaturesJson ?? '{}';
    mockMarkdownDom.lastNoteSuggestionsJson = props.noteSuggestionsJson ?? '[]';
    mockMarkdownDom.lastTaskSuggestionsJson = props.taskSuggestionsJson ?? '[]';
    mockMarkdownDom.lastTagSuggestionsJson = props.tagSuggestionsJson ?? '[]';
    mockMarkdownDom.triggerDomReady = props.onDomReady;
    mockMarkdownDom.triggerDocChange = (doc: string, rev: number) => {
      mockMarkdownDom.currentDoc = doc;
      props.onDocChange(doc, rev);
    };
    mockMarkdownDom.triggerOpenTask = (taskRef: string) => {
      props.onOpenTask?.(taskRef);
    };
    mockMarkdownDom.triggerHostRequest = (
      requestId: string,
      kind: string,
      payloadJson: string,
    ) => {
      props.onHostRequest?.(requestId, kind, payloadJson);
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
          const parsed = JSON.parse(payloadJson) as { doc?: string; autoFocus?: boolean };
          if (typeof parsed.doc === 'string') {
            mockMarkdownDom.currentDoc = parsed.doc;
          }
          if (typeof parsed.autoFocus === 'boolean') {
            mockMarkdownDom.lastAutoFocus = parsed.autoFocus;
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
      focusEditor: (position) => {
        mockMarkdownDom.focusEditorCalls.push(
          typeof position === 'string' ? position : undefined,
        );
      },
      blurEditor: () => undefined,
      requestDiagnostics: () => undefined,
      simulateComposition: () => undefined,
      triggerAutocompleteProbe: () => undefined,
      deliverHostResponse: (requestId, responseJson) => {
        if (typeof requestId === 'string' && typeof responseJson === 'string') {
          mockMarkdownDom.hostResponses[requestId] = responseJson;
        }
      },
      completeAttachment: () => undefined,
      beginAttachmentAtCursor: () => undefined,
      insertItemLink: () => undefined,
      openItemLinkPicker: () => undefined,
      revealSourceAt: () => undefined,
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
    readonly insets?: {
      readonly top: number;
      readonly left: number;
      readonly right: number;
      readonly bottom: number;
    };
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
        insets: options.insets ?? INITIAL_SAFE_AREA_METRICS.insets,
        frame: { x: 0, y: 0, width, height },
      }}
    >
      <QueryClientProvider client={queryClient}>
        <ThemeProvider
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

    // Tapping description body opens full-screen MarkdownEditorSheet with surface="task" (no redundant Edit button)
    expect(screen.queryByTestId('task-detail-description-edit')).toBeNull();
    await fireEvent.press(screen.getByTestId('task-detail-description-view-body-pressable'));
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

    // ConflictCompareSheet auto-opens with both versions visible
    await waitFor(() => {
      expect(screen.getByTestId('task-desc-conflict-modal')).toBeTruthy();
    });
    expect(screen.getByTestId('task-desc-conflict-modal-local')).toBeTruthy();
    expect(screen.getByTestId('task-desc-conflict-modal-remote')).toBeTruthy();
    expect(screen.getByText('My offline prose v2')).toBeTruthy();
    expect(screen.getByText('Server prose edited on desktop')).toBeTruthy();

    // Copy unsaved text copies via expo-clipboard WITHOUT clearing the durable snapshot
    await fireEvent.press(screen.getByTestId('task-desc-conflict-modal-copy-unsaved'));
    await waitFor(() => {
      expect(Clipboard.setStringAsync).toHaveBeenCalledWith('My offline prose v2');
    });
    expect(await stagingStore.getTaskDescriptionConflict(task.id)).not.toBeNull();

    // Reload latest discards the pending change and clears the SQLite conflict row
    await fireEvent.press(screen.getByTestId('task-desc-conflict-modal-reload'));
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

    await fireEvent.press(screen.getByTestId('task-desc-conflict-modal-overwrite'));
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
    await fireEvent.press(screen.getByTestId('task-follow-detach-modal-cancel'));
    expect(patchMock).not.toHaveBeenCalled();

    // Proceed breaks follow and applies the edit
    await fireEvent.press(screen.getByTestId('task-detail-due-date-clear'));
    await fireEvent.press(screen.getByTestId('task-follow-detach-modal-confirm'));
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

  it('adds/removes cross-App links, opens built targets (including Notes) via onOpenLink, and expands Quick-Add into the full Task sheet', async () => {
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
        const reqKind = String(opts?.body?.kind ?? 'contact');
        const reqTargetId = String(opts?.body?.target_id ?? 'cnt_maya');
        const matched = (taskWithLinks.links ?? []).find(
          (l) => l.kind === reqKind && l.target_id === reqTargetId,
        );
        return okResponse({
          healed: false,
          link: matched ?? {
            kind: reqKind,
            target_id: reqTargetId,
            title: reqTargetId,
            status: 'live',
          },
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

    // Both Contact and Note links are built and interactive (calling onOpenLink)
    expect(screen.queryByTestId('task-link-readonly-note-itm_note_1')).toBeNull();
    expect(screen.getByTestId('task-link-open-note-itm_note_1')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('task-link-open-note-itm_note_1'));
    await waitFor(() => {
      expect(onOpenLink).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'note', target_id: 'itm_note_1' }),
      );
    });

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

  it('renders Flat Architectural on tablets and Phone look on phones in Light & Dark modes', async () => {
    const task = makeTask({ id: 'tsk_surf', ref: 'T-50', tags: ['design'] });
    const stages = [makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' })];

    for (const colorMode of ['light', 'dark'] as const) {
      const palette = resolveTheme({
        mode: colorMode,
        systemColorScheme: colorMode,
        paletteId: 'graphite',
        isPhone: false,
      }).colors;

      // 1. Tablet Flat Architectural (`flat`)
      const flatRender = await renderWithProviders(
        <TaskDetailPane
          task={task}
          stages={stages}
          presentation="panel"
          today="2026-12-20"
          timezone="UTC"
        />,
        { width: 1024, height: 768, colorMode },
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

      // 2. Phone look (`phone`)
      const phoneRender = await renderWithProviders(
        <TaskDetailPane
          task={task}
          stages={stages}
          presentation="sheet"
          today="2026-12-20"
          timezone="UTC"
          onClose={jest.fn()}
        />,
        { width: 390, height: 844, colorMode },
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

  /* ------------------------------------------------------------------------ */
  /* Critic Review Settlements (B1-B3, S4-S9, N10)                            */
  /* ------------------------------------------------------------------------ */

  it('B1: serializes overlapping autosaves (title + priority, back-to-back checkboxes) with fresh sequential If-Match ETags', async () => {
    let serverVersion = 1;
    let serverEtag = '"etag-1"';
    let serverTitle = 'Initial';
    let serverDescription = '- [ ] First\n- [ ] Second';
    const seenHeaders: string[] = [];
    const seenBodies: Record<string, unknown>[] = [];
    let releaseFirstPatch!: () => void;
    const firstPatchGate = new Promise<void>((resolve) => {
      releaseFirstPatch = resolve;
    });

    const task = makeTask({
      id: 'tsk_b1',
      ref: 'T-60',
      title: serverTitle,
      description: serverDescription,
      etag: serverEtag,
      version: serverVersion,
    });

    const patchMock = jest.fn(
      async (
        _url: string,
        opts: {
          params?: { header?: Record<string, string> };
          body?: Record<string, unknown>;
        },
      ) => {
        const ifMatch = opts.params?.header?.['If-Match'] ?? '';
        seenHeaders.push(ifMatch);
        seenBodies.push(opts.body ?? {});
        if (seenHeaders.length === 1) {
          await firstPatchGate;
        }
        if (ifMatch !== serverEtag) {
          return errorResponse(412, 'precondition_failed', 'Stale ETag');
        }
        serverVersion += 1;
        serverEtag = `"etag-${serverVersion}"`;
        if (typeof opts.body?.title === 'string') serverTitle = opts.body.title;
        if (typeof opts.body?.description === 'string') {
          serverDescription = opts.body.description;
        }
        return okResponse({
          ...task,
          title: serverTitle,
          description: serverDescription,
          priority: (opts.body?.priority as TaskResource['priority']) ?? task.priority,
          etag: serverEtag,
          version: serverVersion,
        });
      },
    );
    const apiClient = { PATCH: patchMock } as unknown as OutpostApiClient;

    const { queryClient } = await renderWithProviders(
      <TaskDetailPane
        task={task}
        today="2026-12-20"
        timezone="UTC"
        apiClient={apiClient}
        isOffline={false}
      />,
    );
    activeQueryClients.push(queryClient);

    // (a) Edit title + blur, immediately tap priority while title PATCH is still in flight
    const titleInput = screen.getByTestId('task-detail-title-input');
    await fireEvent.changeText(titleInput, 'Renamed while busy');
    await fireEvent(titleInput, 'blur');
    await fireEvent.press(screen.getByTestId('task-detail-priority-high'));

    // Release PATCH #1 and verify PATCH #2 received the fresh "etag-2" sequentially
    releaseFirstPatch();
    await waitFor(() => {
      expect(seenHeaders.length).toBe(2);
    });
    expect(seenHeaders).toEqual(['"etag-1"', '"etag-2"']);
    expect(seenBodies[0]).toEqual(expect.objectContaining({ title: 'Renamed while busy' }));
    expect(seenBodies[1]).toEqual(expect.objectContaining({ priority: 'high' }));

    // (b) Tick two Markdown checkboxes back-to-back without false self-conflict
    await fireEvent.press(screen.getByTestId('native-md-checkbox-0'));
    await fireEvent.press(screen.getByTestId('native-md-checkbox-1'));

    await waitFor(() => {
      expect(seenHeaders.length).toBe(4);
    });
    expect(seenHeaders[2]).toBe('"etag-3"');
    expect(seenHeaders[3]).toBe('"etag-4"');
    expect(seenBodies[2]).toEqual({ description: '- [x] First\n- [ ] Second' });
    expect(seenBodies[3]).toEqual({ description: '- [x] First\n- [x] Second' });
    expect(screen.queryByTestId('task-desc-conflict-modal')).toBeNull();
  });

  it('B2: autosaves full-screen MarkdownEditorSheet prose on Close (X) and before [[T- link navigation', async () => {
    const task1 = makeTask({
      id: 'tsk_b2_1',
      ref: 'T-61',
      description: 'Original prose',
      etag: '"etag-1"',
    });
    const task2 = makeTask({
      id: 'tsk_b2_2',
      ref: 'T-62',
      title: 'Linked Task',
      description: 'Second task body',
      etag: '"etag-t2"',
    });

    let etagCounter = 1;
    const patchMock = jest.fn(async (_url: string, opts: { body?: Record<string, unknown> }) => {
      etagCounter += 1;
      return okResponse({
        ...task1,
        description: String(opts.body?.description ?? task1.description),
        etag: `"etag-${etagCounter}"`,
        version: etagCounter,
      });
    });
    const getMock = jest.fn(async () => okResponse(task2));
    const apiClient = { GET: getMock, PATCH: patchMock } as unknown as OutpostApiClient;

    const { queryClient } = await renderWithProviders(
      <TaskDetailPane
        task={task1}
        knownTasks={[task1, task2]}
        today="2026-12-20"
        timezone="UTC"
        apiClient={apiClient}
        isOffline={false}
      />,
    );
    activeQueryClients.push(queryClient);

    // 1. Edit in MarkdownEditorSheet and close via X (onClose) -> must autosave!
    await fireEvent.press(screen.getByTestId('task-detail-description-view-body-pressable'));
    await waitFor(() => {
      expect(screen.getByTestId('task-detail-markdown-editor-sheet')).toBeTruthy();
    });
    await act(async () => {
      mockMarkdownDom.triggerDocChange('Saved on X close', 2);
    });
    await fireEvent.press(screen.getByTestId('md-sheet-close'));
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}',
        expect.objectContaining({ body: { description: 'Saved on X close' } }),
      );
    });

    // 2. Edit in MarkdownEditorSheet and tap [[T-62]] -> must autosave BEFORE navigating!
    await fireEvent.press(screen.getByTestId('task-detail-description-view-body-pressable'));
    await waitFor(() => {
      expect(screen.getByTestId('task-detail-markdown-editor-sheet')).toBeTruthy();
    });
    await act(async () => {
      mockMarkdownDom.triggerDocChange('Saved before wikilink jump', 3);
    });
    await act(async () => {
      mockMarkdownDom.triggerOpenTask('T-62');
    });
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}',
        expect.objectContaining({
          body: { description: 'Saved before wikilink jump' },
        }),
      );
      expect(screen.getByTestId('task-detail-ref').props.children).toBe('T-62');
    });
  });

  it('B3: switching TaskDetailPane from Task A to Task B by ID never leaks Task A placeholder data', async () => {
    const taskA = makeTask({ id: 'tsk_a_only', ref: 'T-70', title: 'Task Alpha' });
    const getMock = jest.fn(async (_url: string, opts?: { params?: { path?: { id?: string } } }) => {
      if (opts?.params?.path?.id === 'tsk_a_only') {
        return okResponse(taskA);
      }
      // Task B fails to load (404)
      return errorResponse(404, 'not_found', 'Not found');
    });
    const apiClient = { GET: getMock } as unknown as OutpostApiClient;
    const queryClient = createTestQueryClient();
    activeQueryClients.push(queryClient);

    const { view } = await renderWithProviders(
      <TaskDetailPane
        taskIdOrRef="tsk_a_only"
        today="2026-12-20"
        timezone="UTC"
        apiClient={apiClient}
        isOffline={false}
      />,
      { queryClient },
    );

    await waitFor(() => {
      expect(screen.getByTestId('task-detail-title-input').props.value).toBe('Task Alpha');
    });

    // Switch to Task B which returns 404: Task Alpha must NEVER stay rendered!
    await view.rerender(
      <SafeAreaProvider initialMetrics={INITIAL_SAFE_AREA_METRICS}>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider initialMode="light">
            <TaskDetailPane
              taskIdOrRef="tsk_b_missing"
              today="2026-12-20"
              timezone="UTC"
              apiClient={apiClient}
              isOffline={false}
            />
          </ThemeProvider>
        </QueryClientProvider>
      </SafeAreaProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByTestId('task-detail-title-input')).toBeNull();
      expect(screen.getByText('Task not found.')).toBeTruthy();
    });
  });

  it('S4: editing a navigated Subtask in TasksScreen preserves the parent breadcrumb and Back navigation', async () => {
    const sub = makeTask({
      id: 'tsk_sub_s4',
      ref: 'T-81',
      parent_id: 'tsk_parent_s4',
      parent_title: 'Parent Epic',
      title: 'Child Step',
      priority: 'none',
      etag: '"etag-sub-1"',
    });
    const parent = makeTask({
      id: 'tsk_parent_s4',
      ref: 'T-80',
      title: 'Parent Epic',
      subtasks: [sub],
      etag: '"etag-par-1"',
    });

    const getMock = jest.fn(async (url: string, opts?: { params?: { path?: { id?: string } } }) => {
      if (url === '/api/v1/tasks/columns') {
        return okResponse({ items: [makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' })] });
      }
      if (url === '/api/v1/tasks') {
        return okResponse({ items: [parent], has_more: false, next_cursor: null });
      }
      if (url === '/api/v1/tasks/counts') {
        return okResponse({ all: 1, today: 0, upcoming: 0, archive: 0, trash: 0 });
      }
      if (url === '/api/v1/tasks/{id}') {
        return okResponse(opts?.params?.path?.id === sub.id ? sub : parent);
      }
      return okResponse({ items: [] });
    });
    const patchMock = jest.fn(async () =>
      okResponse({ ...sub, priority: 'high', etag: '"etag-sub-2"', version: 2 }),
    );
    const apiClient = { GET: getMock, PATCH: patchMock } as unknown as OutpostApiClient;

    const { queryClient } = await renderWithProviders(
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
    activeQueryClients.push(queryClient);

    await waitFor(() => {
      expect(screen.getByTestId('task-list-row-tsk_parent_s4')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('task-list-row-tsk_parent_s4'));
    await waitFor(() => {
      expect(screen.getByTestId('task-detail-subtask-open-tsk_sub_s4')).toBeTruthy();
    });

    // Navigate into Subtask in the same sheet
    await fireEvent.press(screen.getByTestId('task-detail-subtask-open-tsk_sub_s4'));
    await waitFor(() => {
      expect(screen.getByTestId('task-detail-ref').props.children).toBe('T-81');
      expect(screen.getByTestId('task-detail-parent-breadcrumb')).toBeTruthy();
    });

    // Edit Subtask priority -> parent breadcrumb must remain intact and navigate back to parent!
    await fireEvent.press(screen.getByTestId('task-detail-priority-high'));
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalled();
    });
    expect(screen.getByTestId('task-detail-parent-breadcrumb')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('task-detail-parent-breadcrumb'));
    await waitFor(() => {
      expect(screen.getByTestId('task-detail-ref').props.children).toBe('T-80');
    });
  });

  it('S5: preserves title and priority edits made while Quick-Add draft create is in flight and flushes them onto the created task', async () => {
    let resolveCreate!: (val: ReturnType<typeof okResponse<TaskResource>>) => void;
    const createPromise = new Promise<ReturnType<typeof okResponse<TaskResource>>>(
      (resolve) => {
        resolveCreate = resolve;
      },
    );

    const postMock = jest.fn(() => createPromise);
    const patchMock = jest.fn(async (_url: string, opts: { body?: Record<string, unknown> }) =>
      okResponse(
        makeTask({
          id: 'tsk_from_draft',
          ref: 'T-90',
          title: String(opts.body?.title ?? 'Draft title'),
          priority: (opts.body?.priority as TaskResource['priority']) ?? 'none',
          etag: '"etag-draft-2"',
          version: 2,
        }),
      ),
    );
    const apiClient = { POST: postMock, PATCH: patchMock } as unknown as OutpostApiClient;

    const { queryClient } = await renderWithProviders(
      <TaskDetailPane
        initialDraft={{
          rawInput: 'Draft title',
          title: 'Draft title',
          stageId: 'col_inbox',
          tags: [],
          contacts: [],
          links: [],
          resolvedLinks: [],
          chips: [],
        }}
        stages={[makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' })]}
        today="2026-12-20"
        timezone="UTC"
        apiClient={apiClient}
        isOffline={false}
      />,
    );
    activeQueryClients.push(queryClient);

    // While POST /api/v1/tasks is in flight, user edits title AND taps High priority
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledTimes(1);
    });
    await fireEvent.changeText(
      screen.getByTestId('task-detail-title-input'),
      'Draft title edited while creating',
    );
    await fireEvent.press(screen.getByTestId('task-detail-priority-high'));

    // Now resolve the initial create with the older title
    await act(async () => {
      resolveCreate(
        okResponse(
          makeTask({
            id: 'tsk_from_draft',
            ref: 'T-90',
            title: 'Draft title',
            etag: '"etag-draft-1"',
            version: 1,
          }),
          201,
        ),
      );
    });

    // Edited title must NOT be overwritten, and delta PATCH must flush automatically!
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}',
        expect.objectContaining({
          params: expect.objectContaining({ path: { id: 'tsk_from_draft' } }),
          body: expect.objectContaining({
            title: 'Draft title edited while creating',
            priority: 'high',
          }),
        }),
      );
    });
    expect(screen.getByTestId('task-detail-title-input').props.value).toBe(
      'Draft title edited while creating',
    );
  });

  it('S6: routes offline edits on local_tsk_... tasks to localTaskId instead of serverTaskId', async () => {
    const queryClient = createTestQueryClient();
    activeQueryClients.push(queryClient);

    expect(isLocalTaskId('local_tsk_123')).toBe(true);
    expect(isLocalTaskId('tsk_123')).toBe(false);

    // First create an offline task so wave2_pending_entity_links has the local ID
    const created = await executeTaskCreate({
      apiClient: null,
      queueEngine,
      stagingStore,
      isOffline: true,
      title: 'Offline local task',
      timezone: 'UTC',
      queryClient,
    });
    expect(created.status).toBe('queued');
    const localTask = created.status === 'queued' ? created.data! : makeTask();
    expect(isLocalTaskId(localTask.id)).toBe(true);

    // Queue offline scalar patch, list ops, and description update on the local task
    await executeTaskScalarPatch({
      apiClient: null,
      queueEngine,
      stagingStore,
      isOffline: true,
      task: localTask,
      patch: { priority: 'high' },
      timezone: 'UTC',
      queryClient,
    });
    await executeTaskListOps({
      apiClient: null,
      queueEngine,
      stagingStore,
      isOffline: true,
      task: localTask,
      tags: { add: ['offline'] },
      timezone: 'UTC',
      queryClient,
    });
    await executeTaskDescriptionUpdate({
      apiClient: null,
      queueEngine,
      stagingStore,
      isOffline: true,
      task: localTask,
      description: 'Offline body',
      baseDescription: '',
      timezone: 'UTC',
      queryClient,
    });

    const snap = await queueEngine.refreshSnapshot();
    const followUps = snap.items.filter((i) => i.action !== TASK_PENDING_ACTIONS.TASK_CREATE);
    expect(followUps).toHaveLength(3);
    for (const item of followUps) {
      const payload = item.payload as Record<string, unknown>;
      expect(item.itemKey).toBe(`task:${localTask.id}`);
      expect(payload.localTaskId).toBe(localTask.id);
      expect(payload.serverTaskId).toBeUndefined();
    }
  });

  it('S7: flushes pending debounced title edit on phone Modal onRequestClose (Android back)', async () => {
    const task = makeTask({
      id: 'tsk_s7',
      ref: 'T-91',
      title: 'Before Android back',
      etag: '"etag-s7-1"',
    });
    const getMock = jest.fn(async (url: string) => {
      if (url === '/api/v1/tasks/columns') {
        return okResponse({ items: [makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' })] });
      }
      if (url === '/api/v1/tasks') {
        return okResponse({ items: [task], has_more: false, next_cursor: null });
      }
      if (url === '/api/v1/tasks/counts') {
        return okResponse({ all: 1, today: 0, upcoming: 0, archive: 0, trash: 0 });
      }
      return okResponse({ items: [] });
    });
    const patchMock = jest.fn(async (_url: string, opts: { body?: Record<string, unknown> }) =>
      okResponse({ ...task, ...(opts.body ?? {}), etag: '"etag-s7-2"', version: 2 }),
    );
    const apiClient = { GET: getMock, PATCH: patchMock } as unknown as OutpostApiClient;

    const backHandlers: (() => boolean | null | undefined)[] = [];
    const backSpy = jest
      .spyOn(BackHandler, 'addEventListener')
      .mockImplementation((_eventName, handler) => {
        const invoke = () => handler({} as never);
        backHandlers.push(invoke);
        return {
          remove: () => {
            const idx = backHandlers.indexOf(invoke);
            if (idx >= 0) backHandlers.splice(idx, 1);
          },
        };
      });

    try {
      const { queryClient } = await renderWithProviders(
        <AppShell activeRoute="tasks" onNavigate={jest.fn()}>
          <TasksScreen
            apiClient={apiClient}
            timezone="UTC"
            now={() => new Date('2026-12-20T10:00:00Z')}
          />
        </AppShell>,
        { width: 390, height: 844 },
      );
      activeQueryClients.push(queryClient);

      await waitFor(() => {
        expect(screen.getByTestId('task-list-row-tsk_s7')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('task-list-row-tsk_s7'));
      await waitFor(() => {
        expect(screen.getByTestId('tasks-detail-phone-modal')).toBeTruthy();
      });

      // Type new title WITHOUT blurring (debounced save still pending)
      await fireEvent.changeText(
        screen.getByTestId('task-detail-title-input'),
        'Saved on Android back',
      );
      expect(patchMock).not.toHaveBeenCalled();

      // Trigger Android hardware Back on the visible in-shell phone detail view
      expect(backHandlers.length).toBeGreaterThan(0);
      await act(async () => {
        const latestHandler = backHandlers[backHandlers.length - 1];
        expect(latestHandler?.()).toBe(true);
      });

      await waitFor(() => {
        expect(patchMock).toHaveBeenCalledWith(
          '/api/v1/tasks/{id}',
          expect.objectContaining({
            body: expect.objectContaining({ title: 'Saved on Android back' }),
          }),
        );
      });
    } finally {
      backSpy.mockRestore();
    }
  });

  it('S8: returns a retry error instead of fabricating a conflict when fetching latest server copy after 412 fails', async () => {
    const queryClient = createTestQueryClient();
    activeQueryClients.push(queryClient);

    const task = makeTask({
      id: 'tsk_s8',
      description: 'Local base prose',
      etag: '"etag-1"',
    });
    const apiClient = {
      PATCH: jest.fn(async () => errorResponse(412, 'precondition_failed', 'Mismatch')),
      GET: jest.fn(async () => {
        throw new Error('Transient 503');
      }),
    } as unknown as OutpostApiClient;

    const outcome = await executeTaskDescriptionUpdate({
      apiClient,
      queueEngine,
      stagingStore,
      isOffline: false,
      task,
      description: 'Edited prose',
      baseDescription: 'Local base prose',
      timezone: 'UTC',
      queryClient,
    });
    expect(outcome).toEqual({
      status: 'error',
      message: 'Could not load latest version — try again.',
    });
  });

  it('S9 & N10: applies left/right safe-area insets on sideways phone sheet and uses live default date/timezone when omitted', async () => {
    const task = makeTask({
      id: 'tsk_s9',
      ref: 'T-92',
      due_date: '2026-12-20',
    });
    const { queryClient } = await renderWithProviders(
      <TaskDetailPane
        task={task}
        presentation="sheet"
        now={() => new Date('2027-03-15T12:00:00Z')}
        onClose={jest.fn()}
      />,
      {
        width: 844,
        height: 390,
        insets: { top: 0, left: 44, right: 44, bottom: 21 },
      },
    );
    activeQueryClients.push(queryClient);

    // Sideways phone (short side 390 < 600 -> layout.isPhone === true) gets left & right safe-area padding
    const paneStyle = StyleSheet.flatten(
      screen.getByTestId('task-detail-pane').props.style,
    );
    expect(paneStyle.paddingLeft).toBe(44);
    expect(paneStyle.paddingRight).toBe(44);

    // N10: Without explicit today prop, 2026-12-20 is NOT formatted as "Today" when live clock is 2027-03-15
    expect(screen.getByTestId('task-detail-due-date-value').props.children).not.toBe(
      'Today',
    );
  });

  it('W1 + W2: TasksScreen wires default cross-App link routing without onOpenLink and renders phone detail in-shell so overlays and Unified Search appear on top', async () => {
    closeAllOverlayDetails();
    const taskWithLinks = makeTask({
      id: 'tsk_w1_w2',
      ref: 'T-101',
      title: 'Coordinate launch',
      tags: ['launch'],
      links: [
        { kind: 'event', target_id: 'evt_launch', title: 'Launch Sync', status: 'live' },
        { kind: 'email', target_id: 'msg_launch', title: 'Launch Checklist', status: 'live' },
        { kind: 'contact', target_id: 'cnt_maya', title: 'Maya Lin', status: 'live' },
        { kind: 'note', target_id: 'note_spec', title: 'Launch Spec', status: 'live' },
      ],
    });

    const stages: TaskColumnResource[] = [
      makeStage({ id: 'col_inbox', name: 'Inbox', position: 'a0', role: 'inbox' }),
      makeStage({ id: 'col_done', name: 'Done', position: 'a1', role: 'done' }),
    ];
    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/tasks/columns') return okResponse({ items: stages });
        if (url === '/api/v1/tasks/counts') {
          return okResponse({ all: 1, today: 0, upcoming: 0, archive: 0, trash: 0 });
        }
        if (url === '/api/v1/tasks/tags') return okResponse({ items: [] });
        if (url === '/api/v1/tasks') return okResponse({ items: [taskWithLinks], has_more: false });
        if (url === '/api/v1/tasks/{id}') return okResponse(taskWithLinks);
        if (url === '/api/v1/me/preferences') return okResponse({ etag: '"p1"' });
        return okResponse({ items: [] });
      }),
      POST: jest.fn(async (_url: string, opts?: { body?: { kind?: string; target_id?: string } }) => {
        const match = taskWithLinks.links?.find(
          (l) => l.kind === opts?.body?.kind && l.target_id === opts?.body?.target_id,
        );
        return okResponse({
          link: match ?? {
            kind: opts?.body?.kind ?? 'event',
            target_id: opts?.body?.target_id ?? '',
            status: 'live',
          },
        });
      }),
      PATCH: jest.fn(async () => okResponse(taskWithLinks)),
      DELETE: jest.fn(async () => okResponse(undefined)),
    } as unknown as OutpostApiClient;

    try {
      // Mount TasksScreen WITHOUT passing onOpenLink (matching production tasks.tsx)
      const { queryClient } = await renderWithProviders(
        <AppShell
          activeRoute="tasks"
          onNavigate={jest.fn()}
          overlayHost={<UnifiedSearchHost apiClient={apiClient} isOffline={false} />}
        >
          <TasksScreen
            apiClient={apiClient}
            isOffline={false}
            timezone="UTC"
            now={() => new Date('2026-12-20T10:00:00Z')}
          />
        </AppShell>,
        { width: 390, height: 844 },
      );
      activeQueryClients.push(queryClient);

      await waitFor(() => {
        expect(screen.getByTestId('task-list-row-tsk_w1_w2')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('task-list-row-tsk_w1_w2'));
      await waitFor(() => {
        expect(screen.getByTestId('tasks-detail-phone-modal')).toBeTruthy();
      });

      // W2: Phone Task detail MUST NOT be trapped inside a native <Modal>
      const phoneDetailView = screen.getByTestId('tasks-detail-phone-modal');
      let ancestor = phoneDetailView.parent;
      let wrappedInModal = false;
      while (ancestor) {
        if (ancestor.type === 'Modal') {
          wrappedInModal = true;
          break;
        }
        ancestor = ancestor.parent;
      }
      expect(wrappedInModal).toBe(false);

      // Note chip is now built and routes through openInAppLink into OverlayDetailHost
      expect(screen.queryByTestId('task-link-readonly-note-note_spec')).toBeNull();
      await fireEvent.press(screen.getByTestId('task-link-open-note-note_spec'));
      await waitFor(() => {
        expect(screen.getByTestId('overlay-detail-host')).toBeTruthy();
        expect(getOverlayDetailStack()[0]?.target).toMatchObject({
          kind: 'note',
          appId: 'notes',
          id: 'note_spec',
        });
      });
      await fireEvent.press(screen.getByTestId('overlay-detail-back-button'));
      await waitFor(() => {
        expect(screen.queryByTestId('overlay-detail-host')).toBeNull();
        expect(screen.getByTestId('tasks-detail-phone-modal')).toBeTruthy();
      });

      // W1: Tapping Event, Email, and Contact link chips routes through openInAppLink into OverlayDetailHost
      await fireEvent.press(screen.getByTestId('task-link-open-event-evt_launch'));
      await waitFor(() => {
        expect(screen.getByTestId('overlay-detail-host')).toBeTruthy();
        expect(getOverlayDetailStack()[0]?.target).toMatchObject({
          kind: 'calendar-event',
          id: 'evt_launch',
        });
      });

      // Closing overlay returns straight back to the open Task detail view without losing state
      await fireEvent.press(screen.getByTestId('overlay-detail-back-button'));
      await waitFor(() => {
        expect(screen.queryByTestId('overlay-detail-host')).toBeNull();
        expect(screen.getByTestId('tasks-detail-phone-modal')).toBeTruthy();
      });

      await fireEvent.press(screen.getByTestId('task-link-open-email-msg_launch'));
      await waitFor(() => {
        expect(getOverlayDetailStack()[0]?.target).toMatchObject({
          kind: 'email-message',
          id: 'msg_launch',
        });
      });
      await fireEvent.press(screen.getByTestId('overlay-detail-back-button'));

      await fireEvent.press(screen.getByTestId('task-link-open-contact-cnt_maya'));
      await waitFor(() => {
        expect(getOverlayDetailStack()[0]?.target).toMatchObject({
          kind: 'contact',
          id: 'cnt_maya',
        });
      });
      await fireEvent.press(screen.getByTestId('overlay-detail-back-button'));

      // W2: Tapping a #tag pill inside phone Task detail opens UnifiedSearchHost visibly in-shell
      await fireEvent.press(screen.getByTestId('task-detail-tags-pill-launch'));
      await waitFor(() => {
        expect(screen.getByTestId('unified-search-host')).toBeTruthy();
      });
    } finally {
      closeAllOverlayDetails();
    }
  });

  it('M1 (#1213): wires createMobileMarkdownEditorHost instead of bespoke TanStack suggestion queries and opens MarkdownEditorSheet in-tree with 1-tap focus and unified formatting bar', async () => {
    mockMarkdownDom.focusEditorCalls = [];
    mockMarkdownDom.hostResponses = {};
    mockMarkdownDom.lastAutoFocus = false;

    const task = makeTask({
      id: 'tsk_m1',
      ref: 'T-200',
      title: 'Write RFC',
      description: '',
      tags: ['rfc'],
    });

    const getMock = jest.fn(async (url: string) => {
      if (url === '/api/v1/notes') {
        return okResponse({
          items: [{ id: 'note_anchor_1' }],
          has_more: false,
          next_cursor: null,
        });
      }
      if (url === '/api/v1/notes/{id}/wikilink-suggestions') {
        return okResponse({
          items: [
            {
              target: 'Engineering/Architecture',
              label: 'Architecture',
              path: 'Engineering/Architecture.md',
            },
          ],
        });
      }
      if (url === '/api/v1/search') {
        return okResponse({
          tasks: [
            { id: 'tsk_m1_other', ref: 'T-201', title: 'Review architecture' },
          ],
        });
      }
      return okResponse({ items: [] });
    });
    const patchMock = jest.fn(async (_url: string, opts?: { body?: Record<string, unknown> }) =>
      okResponse({
        ...task,
        description: String(opts?.body?.description ?? task.description),
        etag: '"etag-m1-2"',
        version: 2,
      }),
    );
    const apiClient = { GET: getMock, PATCH: patchMock } as unknown as OutpostApiClient;

    const backHandlers: (() => boolean | null | undefined)[] = [];
    const backSpy = jest
      .spyOn(BackHandler, 'addEventListener')
      .mockImplementation((_eventName, handler) => {
        const invoke = () => handler({} as never);
        backHandlers.push(invoke);
        return {
          remove: () => {
            const idx = backHandlers.indexOf(invoke);
            if (idx >= 0) backHandlers.splice(idx, 1);
          },
        };
      });

    try {
      const { queryClient } = await renderWithProviders(
        <TaskDetailPane
          task={task}
          today="2026-12-20"
          timezone="UTC"
          apiClient={apiClient}
          isOffline={false}
        />,
      );
      activeQueryClients.push(queryClient);
      await act(async () => {
        queryClient.setQueryData(tagsQueryKeys.shared('', 8), [
          { path: 'workspace-tag', count: 9, note_count: 5, task_count: 4, drive_count: 0 },
        ]);
      });

      // 1-tap on "Tap to add description" opens MarkdownEditorSheet in-tree (zero raw <Modal>!)
      await fireEvent.press(screen.getByTestId('task-detail-description-view-body-pressable'));
      const editorSheet = await screen.findByTestId('task-detail-markdown-editor-sheet');

      // Verify zero raw <Modal> ancestor traps KeyboardStickyView outside KeyboardProvider
      let ancestor = editorSheet.parent;
      let wrappedInModal = false;
      while (ancestor) {
        if (ancestor.type === 'Modal') {
          wrappedInModal = true;
          break;
        }
        ancestor = ancestor.parent;
      }
      expect(wrappedInModal).toBe(false);

      // Immediately focuses the editor in 1 tap (autoFocus or explicit focusEditor('end'))
      expect(
        mockMarkdownDom.lastAutoFocus || mockMarkdownDom.focusEditorCalls.includes('end'),
      ).toBe(true);

      // Full unified MarkdownFormattingBar for surface="task" (no Attach, no @ Item Link)
      expect(screen.getByTestId('markdown-formatting-bar')).toBeTruthy();
      expect(screen.getByTestId('md-tool-bold')).toBeTruthy();
      expect(screen.getByTestId('md-tool-italic')).toBeTruthy();
      expect(screen.getByTestId('md-tool-checklist')).toBeTruthy();
      expect(screen.getByTestId('md-tool-table')).toBeTruthy();
      expect(screen.getByTestId('md-tool-horizontalRule')).toBeTruthy();
      expect(screen.getByTestId('md-tool-dismiss-keyboard')).toBeTruthy();
      expect(screen.queryByTestId('md-tool-attach')).toBeNull();
      expect(screen.queryByTestId('md-tool-itemLink')).toBeNull();

      // No bespoke eager TanStack suggestion queries fired on editor open
      expect(getMock).not.toHaveBeenCalledWith('/api/v1/tasks', expect.anything());
      expect(getMock).not.toHaveBeenCalledWith('/api/v1/tags', expect.anything());

      // Cached Workspace tags merge into #tag suggestions with zero bespoke network queries
      const cachedTags = JSON.parse(mockMarkdownDom.lastTagSuggestionsJson) as {
        path: string;
        count: number;
      }[];
      expect(cachedTags).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: 'workspace-tag', count: 9 }),
          expect.objectContaining({ path: 'rfc', count: 1 }),
        ]),
      );

      // createMobileMarkdownEditorHost services are advertised and respond on demand
      const hostFeatures = JSON.parse(mockMarkdownDom.lastHostFeaturesJson) as Record<
        string,
        boolean
      >;
      expect(hostFeatures.searchNotes).toBe(true);
      expect(hostFeatures.searchTasks).toBe(true);
      expect(hostFeatures.resolveNote).toBe(true);
      expect(hostFeatures.searchItems).toBe(true);
      expect(hostFeatures.resolveCanonicalURI).toBe(true);

      // Live searchTasks and searchNotes route through createMobileMarkdownEditorHost
      await act(async () => {
        mockMarkdownDom.triggerHostRequest('req_tasks', 'searchTasks', JSON.stringify({ query: 'arch' }));
        mockMarkdownDom.triggerHostRequest('req_notes', 'searchNotes', JSON.stringify({ query: 'arch' }));
      });
      await waitFor(() => {
        expect(mockMarkdownDom.hostResponses.req_tasks).toBeDefined();
        expect(mockMarkdownDom.hostResponses.req_notes).toBeDefined();
      });
      const tasksRes = JSON.parse(mockMarkdownDom.hostResponses.req_tasks!) as {
        ok: boolean;
        value: { ref: string; title: string }[];
      };
      const notesRes = JSON.parse(mockMarkdownDom.hostResponses.req_notes!) as {
        ok: boolean;
        value: { target: string; label: string }[];
      };
      expect(tasksRes.ok).toBe(true);
      expect(tasksRes.value).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ ref: 'T-201', title: 'Review architecture' }),
        ]),
      );
      expect(notesRes.ok).toBe(true);
      expect(notesRes.value).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            target: 'Engineering/Architecture',
            label: 'Architecture',
          }),
        ]),
      );

      // Android hardware Back closes the in-tree Markdown editor and autosaves prose
      await act(async () => {
        mockMarkdownDom.triggerDocChange('Saved via Android back', 2);
      });
      expect(backHandlers.length).toBeGreaterThan(0);
      await act(async () => {
        expect(backHandlers[backHandlers.length - 1]?.()).toBe(true);
      });
      await waitFor(() => {
        expect(screen.queryByTestId('task-detail-markdown-editor-sheet')).toBeNull();
        expect(patchMock).toHaveBeenCalledWith(
          '/api/v1/tasks/{id}',
          expect.objectContaining({
            body: { description: 'Saved via Android back' },
          }),
        );
      });
    } finally {
      backSpy.mockRestore();
    }
  });

  it('#1149: tightens due-date clear X onto date pill, shows formatted due time, removes Edit button and markdown copy, and wraps checkboxes in TaskCheckMotion', async () => {
    const sub1 = makeTask({
      id: 'sub_ord_1',
      task_number: 301,
      ref: 'T-301',
      parent_id: 'tsk_300',
      parent_title: 'Ship polish',
      title: 'First subtask',
      position: 'a0',
      etag: '"s1"',
    });
    const mainTask = makeTask({
      id: 'tsk_300',
      task_number: 300,
      ref: 'T-300',
      title: 'Ship polish',
      description: '',
      due_date: '2026-12-22',
      due_time: '15:00',
      subtasks: [sub1],
    });

    const { queryClient } = await renderWithProviders(
      <TaskDetailPane
        task={mainTask}
        stages={[
          makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' }),
          makeStage({ id: 'col_done', name: 'Done', role: 'done', position: 'a1' }),
        ]}
        knownTasks={[mainTask]}
        today="2026-12-20"
        timezone="UTC"
        isOffline={false}
      />,
    );
    activeQueryClients.push(queryClient);

    expect(screen.queryByTestId('task-detail-description-edit')).toBeNull();
    expect(screen.getByText('Tap to add description')).toBeTruthy();
    expect(screen.queryByText(/markdown/i)).toBeNull();

    const datePillGroup = screen.getByTestId('task-detail-due-date-pill-group');
    expect(datePillGroup).toBeTruthy();
    const clearX = screen.getByTestId('task-detail-due-date-clear');
    expect(clearX.parent).toBe(datePillGroup);
    expect(screen.getByTestId('task-detail-due-time-value').props.children).toBe('3:00 PM');

    expect(screen.getByTestId('task-detail-check-motion')).toBeTruthy();
    expect(screen.getByTestId('task-detail-subtask-check-motion-sub_ord_1')).toBeTruthy();
  });

  it('#1149: guards Subtask rows against swipe-to-tap navigation and supports long-press Subtask drag-reordering', async () => {
    const sub1 = makeTask({
      id: 'sub_ord_1',
      task_number: 301,
      ref: 'T-301',
      parent_id: 'tsk_300',
      parent_title: 'Ship polish',
      title: 'First subtask',
      position: 'a0',
      etag: '"s1"',
    });
    const sub2 = makeTask({
      id: 'sub_ord_2',
      task_number: 302,
      ref: 'T-302',
      parent_id: 'tsk_300',
      parent_title: 'Ship polish',
      title: 'Second subtask',
      position: 'a1',
      etag: '"s2"',
    });
    const mainTask = makeTask({
      id: 'tsk_300',
      task_number: 300,
      ref: 'T-300',
      title: 'Ship polish',
      subtasks: [sub1, sub2],
    });

    const movePosts: { pathId: string; body: Record<string, unknown> }[] = [];
    const apiClient = {
      POST: jest.fn(
        async (
          route: string,
          opts?: { params?: { path?: { id?: string } }; body?: Record<string, unknown> },
        ) => {
          if (route === '/api/v1/tasks/{id}/move') {
            const pathId = String(opts?.params?.path?.id ?? '');
            movePosts.push({ pathId, body: opts?.body ?? {} });
            return okResponse({ ...(pathId === 'sub_ord_1' ? sub1 : sub2), etag: '"moved"' });
          }
          return okResponse(mainTask);
        },
      ),
    } as unknown as OutpostApiClient;

    const { queryClient } = await renderWithProviders(
      <TaskDetailPane
        task={mainTask}
        stages={[
          makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' }),
          makeStage({ id: 'col_done', name: 'Done', role: 'done', position: 'a1' }),
        ]}
        knownTasks={[mainTask]}
        today="2026-12-20"
        timezone="UTC"
        apiClient={apiClient}
        isOffline={false}
      />,
    );
    activeQueryClients.push(queryClient);

    // Horizontal swipe (>10pt) suppresses accidental navigation into Subtask ("Make task")
    const subOpenBtn = screen.getByTestId('task-detail-subtask-open-sub_ord_1');
    await fireEvent(subOpenBtn, 'pressIn', { nativeEvent: { pageX: 100, pageY: 400 } });
    await fireEvent(subOpenBtn, 'touchMove', { nativeEvent: { pageX: 145, pageY: 402 } });
    await fireEvent.press(subOpenBtn);
    expect(screen.queryByTestId('task-detail-make-task')).toBeNull();
    expect(screen.getByTestId('task-detail-subtasks-section')).toBeTruthy();

    // Long-press drag-reordering sub_ord_2 above sub_ord_1 shows orange bar and calls move API
    const gestureModule = GestureHandler as unknown as {
      __getMockGestureByTestId?: (id: string) => {
        handlers: Record<string, (...args: unknown[]) => unknown>;
      };
    };
    const subDrag = gestureModule.__getMockGestureByTestId?.('task-detail-subtask-drag-sub_ord_2');
    expect(subDrag).toBeTruthy();
    await act(async () => {
      subDrag!.handlers.onStart?.({ x: 100, y: 100, translationX: 0, translationY: 0 });
      subDrag!.handlers.onUpdate?.({ x: 100, y: 40, translationX: 0, translationY: -60 });
    });
    expect(screen.getByTestId('task-detail-subtask-drop-before-sub_ord_1')).toBeTruthy();
    await act(async () => {
      subDrag!.handlers.onEnd?.({ x: 100, y: 40, translationX: 0, translationY: -60 });
    });
    await waitFor(() => {
      expect(movePosts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            pathId: 'sub_ord_2',
            body: expect.objectContaining({ before_id: 'sub_ord_1' }),
          }),
        ]),
      );
    });
  });

  it('#1149: renders Waiting On email chip with click-through and SwipeDismissSheet picker with Email search, Contact photos, and centered SingleLineSearchInput', async () => {
    const mainTask = makeTask({
      id: 'tsk_300',
      task_number: 300,
      ref: 'T-300',
      title: 'Ship polish',
      waiting_on: [
        {
          kind: 'email',
          target_id: 'msg_wait_1',
          label: 'Waiting on Q4 invoice reply',
          status: 'live',
          account_id: 'acc_1',
          thread_id: 'thr_1',
        },
      ],
      is_blocked: true,
    });

    const patchBodies: Record<string, unknown>[] = [];
    const onOpenLink = jest.fn();

    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/mail/search') {
          return okResponse({
            items: [
              {
                id: 'msg_wait_2',
                account_id: 'acc_1',
                thread_id: 'thr_2',
                folder_name: 'Inbox',
                subject: 'Contract signature needed',
                subject_highlight: { text: 'Contract signature needed', ranges: [] },
                from: { name: 'Dana Whitfield', address: 'dana@example.test' },
              },
            ],
          });
        }
        if (route === '/api/v1/contacts/search') {
          return okResponse({
            items: [
              {
                id: 'cnt_photo_1',
                name_highlight: { text: 'Maya Lin', ranges: [] },
                emails: ['maya@linhome.example'],
                organization: '',
                address_book: 'Personal',
                address_book_id: 'ab_1',
                photo_url: '/api/v1/contacts/cnt_photo_1/photo',
              },
            ],
          });
        }
        if (route === '/api/v1/me/capabilities') {
          return okResponse({
            capabilities: [MOBILE_CAPABILITIES.TASK_WAITING_ON_EMAIL],
            features: { mail: true },
            limits: {},
          });
        }
        return okResponse({ items: [] });
      }),
      PATCH: jest.fn(async (_route: string, opts?: { body?: Record<string, unknown> }) => {
        patchBodies.push(opts?.body ?? {});
        return okResponse({
          ...mainTask,
          version: mainTask.version + patchBodies.length,
          etag: `"v${patchBodies.length + 1}"`,
          ...(opts?.body?.waiting_on
            ? {
                waiting_on: (opts.body.waiting_on as { kind: string; target_id: string; label?: string }[]).map((w) => ({
                  kind: w.kind,
                  target_id: w.target_id,
                  label: w.label ?? w.target_id,
                  status: 'live',
                })),
              }
            : {}),
        });
      }),
    } as unknown as OutpostApiClient;

    const { queryClient } = await renderWithProviders(
      <TaskDetailPane
        task={mainTask}
        stages={[
          makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' }),
          makeStage({ id: 'col_done', name: 'Done', role: 'done', position: 'a1' }),
        ]}
        knownTasks={[mainTask]}
        today="2026-12-20"
        timezone="UTC"
        apiClient={apiClient}
        isOffline={false}
        onOpenLink={onOpenLink}
      />,
    );
    activeQueryClients.push(queryClient);

    await act(async () => {
      queryClient.setQueryData(ME_CAPABILITIES_QUERY_KEY, {
        capabilities: [MOBILE_CAPABILITIES.TASK_WAITING_ON_EMAIL],
        features: { mail: true },
        limits: {},
      });
    });

    // Email chip click-through opens Email overlay
    expect(screen.getByTestId('task-waiting-chip-email-msg_wait_1')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('task-waiting-open-email-msg_wait_1'));
    expect(onOpenLink).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'email',
        target_id: 'msg_wait_1',
      }),
    );

    // Waiting On SwipeDismissSheet picker with Email tab, Contact photos, and SingleLineSearchInput
    await fireEvent.press(screen.getByTestId('task-waiting-add-button'));
    await waitFor(() => {
      expect(screen.getByTestId('task-waiting-picker-modal')).toBeTruthy();
      expect(screen.getByTestId('task-waiting-picker-grab-handle')).toBeTruthy();
      expect(screen.getByTestId('task-waiting-tab-email')).toBeTruthy();
    });

    const waitingInputStyle = StyleSheet.flatten(
      screen.getByTestId('task-waiting-search-input').props.style,
    );
    expect(waitingInputStyle.lineHeight).toBeUndefined();

    await fireEvent.press(screen.getByTestId('task-waiting-tab-contact'));
    await fireEvent.changeText(screen.getByTestId('task-waiting-search-input'), 'Maya');
    await waitFor(() => {
      expect(screen.getByTestId('task-waiting-option-contact-cnt_photo_1')).toBeTruthy();
      expect(screen.getByTestId('task-waiting-option-avatar-cnt_photo_1')).toBeTruthy();
    });

    await fireEvent.press(screen.getByTestId('task-waiting-tab-email'));
    await fireEvent.changeText(screen.getByTestId('task-waiting-search-input'), 'Contract');
    await waitFor(() => {
      expect(screen.getByTestId('task-waiting-option-email-msg_wait_2')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('task-waiting-option-email-msg_wait_2'));
    await waitFor(() => {
      expect(patchBodies.some((b) =>
        Array.isArray(b.waiting_on) &&
        (b.waiting_on as { kind: string; target_id: string }[]).some(
          (w) => w.kind === 'email' && w.target_id === 'msg_wait_2',
        ),
      )).toBe(true);
    });
  });

  it('#1149: hides Waiting On Email tab when task_waiting_on_email capability is absent', async () => {
    const t = makeTask({ id: 'tsk_no_cap', ref: 'T-310', title: 'Old server task' });
    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/me/capabilities') {
          return okResponse({
            capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH],
            features: { mail: true },
            limits: {},
          });
        }
        return okResponse({ items: [] });
      }),
    } as unknown as OutpostApiClient;

    const { queryClient } = await renderWithProviders(
      <TaskDetailPane
        task={t}
        stages={[
          makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' }),
          makeStage({ id: 'col_done', name: 'Done', role: 'done', position: 'a1' }),
        ]}
        today="2026-12-20"
        timezone="UTC"
        apiClient={apiClient}
        isOffline={false}
      />,
    );
    activeQueryClients.push(queryClient);

    await act(async () => {
      queryClient.setQueryData(ME_CAPABILITIES_QUERY_KEY, {
        capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH],
        features: { mail: true },
        limits: {},
      });
    });

    await fireEvent.press(screen.getByTestId('task-waiting-add-button'));
    await waitFor(() => {
      expect(screen.getByTestId('task-waiting-picker-modal')).toBeTruthy();
    });
    expect(screen.queryByTestId('task-waiting-tab-email')).toBeNull();
  });

  it('#1213 AC3: wraps phone existing TaskDetailPane in in-shell SwipeDismissSheet with scroll-at-top coordination and unsaved-changes guard', async () => {
    const task = makeTask({
      id: 'tsk_swipe_detail',
      ref: 'T-401',
      title: 'Swipeable phone task',
      etag: '"etag-swipe-1"',
    });
    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/tasks/columns') {
          return okResponse({ items: [makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' })] });
        }
        if (url === '/api/v1/tasks') {
          return okResponse({ items: [task], has_more: false, next_cursor: null });
        }
        if (url === '/api/v1/tasks/counts') {
          return okResponse({ all: 1, today: 0, upcoming: 0, archive: 0, trash: 0 });
        }
        return okResponse({ items: [] });
      }),
      PATCH: jest.fn(async () => okResponse(task)),
    } as unknown as OutpostApiClient;

    type MockGesture = {
      readonly config: Record<string, unknown>;
      readonly handlers: Record<string, (...args: unknown[]) => unknown>;
    };
    const getGesture = (id: string): MockGesture => {
      const g = (
        GestureHandler as unknown as {
          readonly __getMockGestureByTestId: (testId: string) => MockGesture | undefined;
        }
      ).__getMockGestureByTestId(id);
      if (!g) throw new Error(`Missing mock gesture "${id}"`);
      return g;
    };
    const dragVertical = async (
      panId: string,
      opts: { readonly updates: readonly number[]; readonly end: number; readonly afterBegin?: () => void },
    ) => {
      const pan = getGesture(panId);
      const ev = (y: number) => ({ translationX: 0, translationY: y, velocityX: 0, velocityY: 0 });
      await act(async () => {
        pan.handlers.onBegin?.(ev(0));
        opts.afterBegin?.();
        pan.handlers.onStart?.(ev(0));
        for (const y of opts.updates) pan.handlers.onUpdate?.(ev(y));
        pan.handlers.onEnd?.(ev(opts.end), true);
        pan.handlers.onFinalize?.(ev(opts.end), true);
      });
    };

    const alertSpy = jest.spyOn(Alert, 'alert');
    try {
      const { queryClient } = await renderWithProviders(
        <AppShell activeRoute="tasks" onNavigate={jest.fn()}>
          <TasksScreen
            apiClient={apiClient}
            timezone="UTC"
            now={() => new Date('2026-12-20T10:00:00Z')}
          />
        </AppShell>,
        { width: 390, height: 844 },
      );
      activeQueryClients.push(queryClient);

      await waitFor(() => {
        expect(screen.getByTestId('task-list-row-tsk_swipe_detail')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('task-list-row-tsk_swipe_detail'));
      await waitFor(() => {
        expect(screen.getByTestId('tasks-detail-phone-modal')).toBeTruthy();
        expect(screen.getByTestId('tasks-detail-phone-sheet-grab-handle')).toBeTruthy();
      });

      // Scroll-at-top coordination: inner scroll gesture is registered with sheet pan
      const nativeScroll = getGesture('task-detail-scroll-native');
      expect(getGesture('tasks-detail-phone-sheet-pan').config.simultaneousWith).toContain(
        nativeScroll,
      );

      // When scrolled down (y > 0), downward drag scrolls content and does NOT dismiss
      await fireEvent.scroll(screen.getByTestId('task-detail-scroll'), {
        nativeEvent: { contentOffset: { x: 0, y: 200 } },
      });
      await dragVertical('tasks-detail-phone-sheet-pan', {
        afterBegin: () => nativeScroll.handlers.onBegin?.({}),
        updates: [80, 200, 320],
        end: 320,
      });
      expect(screen.getByTestId('tasks-detail-phone-modal')).toBeTruthy();

      // Scroll back to top (y = 0) and type an uncommitted subtask draft -> unsaved guard triggers!
      await fireEvent.scroll(screen.getByTestId('task-detail-scroll'), {
        nativeEvent: { contentOffset: { x: 0, y: 0 } },
      });
      await fireEvent.changeText(
        screen.getByTestId('task-detail-add-subtask-input'),
        'Unsaved subtask note',
      );

      await dragVertical('tasks-detail-phone-sheet-pan', {
        afterBegin: () => nativeScroll.handlers.onBegin?.({}),
        updates: [80, 220, 340],
        end: 340,
      });
      expect(alertSpy).toHaveBeenCalledWith(
        'Discard changes?',
        expect.any(String),
        expect.any(Array),
        expect.any(Object),
      );

      // Choosing "Keep editing" keeps the sheet open with draft intact
      const keepButtons = alertSpy.mock.calls[0]?.[2] ?? [];
      await act(async () => {
        keepButtons.find((b) => b.text === 'Keep editing')?.onPress?.();
      });
      expect(screen.getByTestId('tasks-detail-phone-modal')).toBeTruthy();
      expect(screen.getByTestId('task-detail-add-subtask-input').props.value).toBe(
        'Unsaved subtask note',
      );

      // Swiping down again and choosing "Discard" dismisses the sheet
      await dragVertical('tasks-detail-phone-sheet-pan', {
        afterBegin: () => nativeScroll.handlers.onBegin?.({}),
        updates: [80, 220, 340],
        end: 340,
      });
      const discardButtons = alertSpy.mock.calls[1]?.[2] ?? [];
      await act(async () => {
        discardButtons.find((b) => b.text === 'Discard')?.onPress?.();
      });
      await waitFor(() => {
        expect(screen.queryByTestId('tasks-detail-phone-modal')).toBeNull();
      });
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('#1213 AC1: unifies phone + New Quick Add <-> draft TaskDetailPane in one detents={[360, max]} SwipeDismissSheet with flick-up expand, swipe-down collapse, discard confirmation, and full create', async () => {
    const stages: TaskColumnResource[] = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' }),
      makeStage({ id: 'col_doing', name: 'In Progress', position: 'a1' }),
    ];
    const postBodies: Record<string, unknown>[] = [];
    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/tasks/columns') return okResponse({ items: stages });
        if (url === '/api/v1/tasks') return okResponse({ items: [], has_more: false, next_cursor: null });
        if (url === '/api/v1/tasks/counts') {
          return okResponse({ all: 0, today: 0, upcoming: 0, archive: 0, trash: 0 });
        }
        return okResponse({ items: [] });
      }),
      POST: jest.fn(async (url: string, opts?: { body?: Record<string, unknown> }) => {
        if (url === '/api/v1/tasks') {
          postBodies.push(opts?.body ?? {});
          return okResponse(
            makeTask({
              id: `tsk_created_${postBodies.length}`,
              ref: `T-50${postBodies.length}`,
              title: String(opts?.body?.title ?? ''),
              description: String(opts?.body?.description ?? ''),
              column_id: String(opts?.body?.column_id ?? 'col_inbox'),
            }),
          );
        }
        return okResponse({});
      }),
    } as unknown as OutpostApiClient;

    type MockGesture = {
      readonly config: Record<string, unknown>;
      readonly handlers: Record<string, (...args: unknown[]) => unknown>;
    };
    const getGesture = (id: string): MockGesture => {
      const g = (
        GestureHandler as unknown as {
          readonly __getMockGestureByTestId: (testId: string) => MockGesture | undefined;
        }
      ).__getMockGestureByTestId(id);
      if (!g) throw new Error(`Missing mock gesture "${id}"`);
      return g;
    };
    const dragVertical = async (
      panId: string,
      opts: { readonly updates: readonly number[]; readonly end: number; readonly velocityY?: number },
    ) => {
      const pan = getGesture(panId);
      const ev = (y: number, v = 0) => ({ translationX: 0, translationY: y, velocityX: 0, velocityY: v });
      await act(async () => {
        pan.handlers.onBegin?.(ev(0));
        pan.handlers.onStart?.(ev(0));
        for (const y of opts.updates) pan.handlers.onUpdate?.(ev(y));
        pan.handlers.onEnd?.(ev(opts.end, opts.velocityY ?? 0), true);
        pan.handlers.onFinalize?.(ev(opts.end, opts.velocityY ?? 0), true);
      });
    };

    const alertSpy = jest.spyOn(Alert, 'alert');
    try {
      const { queryClient } = await renderWithProviders(
        <AppShell activeRoute="tasks" onNavigate={jest.fn()}>
          <TasksScreen
            apiClient={apiClient}
            timezone="UTC"
            now={() => new Date('2026-12-20T10:00:00Z')}
          />
        </AppShell>,
        { width: 390, height: 844 },
      );
      activeQueryClients.push(queryClient);

      await waitFor(() => {
        expect(screen.getByTestId('tasks-header-new-button')).toBeTruthy();
      });

      // 1. Open + New on phone -> opens unified multi-detent sheet at 360pt with Quick Add
      await fireEvent.press(screen.getByTestId('tasks-header-new-button'));
      await waitFor(() => {
        expect(screen.getByTestId('tasks-create-sheet')).toBeTruthy();
        expect(screen.getByTestId('tasks-quick-add-sheet-surface')).toBeTruthy();
      });
      expect(
        StyleSheet.flatten(screen.getByTestId('tasks-quick-add-sheet-surface').props.style).height,
      ).toBe(360);

      // Clean swipe-down from Quick Add dismisses immediately without discard prompt
      await dragVertical('tasks-create-sheet-pan', { updates: [100, 220], end: 220 });
      await waitFor(() => {
        expect(screen.queryByTestId('tasks-create-sheet')).toBeNull();
      });
      expect(alertSpy).not.toHaveBeenCalled();

      // 2. Re-open + New, type shorthand, flick up -> expands in-place to Full draft TaskDetailPane
      await fireEvent.press(screen.getByTestId('tasks-header-new-button'));
      await waitFor(() => {
        expect(screen.getByTestId('tasks-quick-add-input')).toBeTruthy();
      });
      await fireEvent.changeText(
        screen.getByTestId('tasks-quick-add-input'),
        'Prepare deck #q4 tomorrow',
      );
      await dragVertical('tasks-create-sheet-pan', { updates: [-60, -140], end: -140 });

      await waitFor(() => {
        expect(screen.getByTestId('tasks-create-full-sheet')).toBeTruthy();
        expect(screen.getByTestId('task-detail-title-input').props.value).toBe('Prepare deck');
      });
      // Must NOT prematurely create the task before the user confirms
      expect(postBodies).toHaveLength(0);

      // Edit title and add description via 1-tap Markdown editor in Full draft view
      await fireEvent.changeText(
        screen.getByTestId('task-detail-title-input'),
        'Prepare Q4 deck',
      );
      await fireEvent.press(screen.getByTestId('task-detail-description-view-body-pressable'));
      await waitFor(() => {
        expect(screen.getByTestId('task-detail-markdown-editor-sheet')).toBeTruthy();
      });
      await act(async () => {
        mockMarkdownDom.triggerDocChange('Slide notes', 2);
      });
      await fireEvent.press(screen.getByTestId('md-sheet-done'));
      await waitFor(() => {
        expect(screen.queryByTestId('task-detail-markdown-editor-sheet')).toBeNull();
      });

      // 3. Swipe down from Full View -> collapses back to Quick Add (does NOT dismiss!)
      await dragVertical('tasks-create-sheet-pan', { updates: [200, 420], end: 420 });
      await waitFor(() => {
        expect(screen.getByTestId('tasks-quick-add-sheet-surface')).toBeTruthy();
        expect(screen.getByTestId('tasks-quick-add-input').props.value).toContain(
          'Prepare Q4 deck',
        );
      });
      expect(alertSpy).not.toHaveBeenCalled();

      // 4. Swipe down from Quick Add while dirty -> prompts "Discard changes?"
      await dragVertical('tasks-create-sheet-pan', { updates: [100, 220], end: 220 });
      expect(alertSpy).toHaveBeenCalledWith(
        'Discard changes?',
        expect.any(String),
        expect.any(Array),
        expect.any(Object),
      );
      // Keep editing preserves sheet & draft
      await act(async () => {
        (alertSpy.mock.calls[0]?.[2] ?? []).find((b) => b.text === 'Keep editing')?.onPress?.();
      });
      expect(screen.getByTestId('tasks-quick-add-input').props.value).toContain('Prepare Q4 deck');

      // Discard closes cleanly with zero server POSTs
      await dragVertical('tasks-create-sheet-pan', { updates: [100, 220], end: 220 });
      await act(async () => {
        (alertSpy.mock.calls[1]?.[2] ?? []).find((b) => b.text === 'Discard')?.onPress?.();
      });
      await waitFor(() => {
        expect(screen.queryByTestId('tasks-create-sheet')).toBeNull();
      });
      expect(postBodies).toHaveLength(0);

      // 5. Re-open, flick up, add description, and tap "Add task" in Full View -> creates task cleanly
      await fireEvent.press(screen.getByTestId('tasks-header-new-button'));
      await fireEvent.changeText(
        screen.getByTestId('tasks-quick-add-input'),
        'Launch checklist #release',
      );
      await dragVertical('tasks-create-sheet-pan', { updates: [-60, -140], end: -140 });
      await waitFor(() => {
        expect(screen.getByTestId('task-detail-draft-create-button')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('task-detail-description-view-body-pressable'));
      await waitFor(() => {
        expect(screen.getByTestId('task-detail-markdown-editor-sheet')).toBeTruthy();
      });
      await act(async () => {
        mockMarkdownDom.triggerDocChange('Ship it', 3);
      });
      await fireEvent.press(screen.getByTestId('md-sheet-done'));
      await waitFor(() => {
        expect(screen.queryByTestId('task-detail-markdown-editor-sheet')).toBeNull();
      });

      await fireEvent.press(screen.getByTestId('task-detail-draft-create-button'));
      await waitFor(() => {
        expect(postBodies).toHaveLength(1);
        expect(screen.queryByTestId('tasks-create-sheet')).toBeNull();
      });
      expect(postBodies[0]).toMatchObject({
        title: 'Launch checklist',
        description: 'Ship it',
        tags: ['release'],
      });
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('#1213 critic #1, #6, #7: preserves Full due-date clear and @contact links across Full -> Quick Add collapse, steps Android Back Full -> Quick Add -> Dismiss, and resets dirtiness when cleared', async () => {
    const stages: TaskColumnResource[] = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' }),
    ];
    const postBodies: Record<string, unknown>[] = [];
    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/tasks/columns') return okResponse({ items: stages });
        if (url === '/api/v1/tasks') return okResponse({ items: [], has_more: false, next_cursor: null });
        if (url === '/api/v1/tasks/counts') {
          return okResponse({ all: 0, today: 0, upcoming: 0, archive: 0, trash: 0 });
        }
        if (url === '/api/v1/contacts') {
          return okResponse({
            items: [{ id: 'cnt_maya', display_name: 'Maya', email: 'maya@example.com' }],
          });
        }
        return okResponse({ items: [] });
      }),
      POST: jest.fn(async (url: string, opts?: { body?: Record<string, unknown> }) => {
        if (url === '/api/v1/tasks') {
          postBodies.push(opts?.body ?? {});
          return okResponse(
            makeTask({
              id: `tsk_c1_${postBodies.length}`,
              ref: `T-60${postBodies.length}`,
              title: String(opts?.body?.title ?? ''),
            }),
          );
        }
        return okResponse({});
      }),
    } as unknown as OutpostApiClient;

    const alertSpy = jest.spyOn(Alert, 'alert');
    try {
      const { queryClient } = await renderWithProviders(
        <AppShell activeRoute="tasks" onNavigate={jest.fn()}>
          <TasksScreen
            apiClient={apiClient}
            timezone="UTC"
            now={() => new Date('2026-12-20T10:00:00Z')}
          />
        </AppShell>,
        { width: 390, height: 844 },
      );
      activeQueryClients.push(queryClient);

      await waitFor(() => {
        expect(screen.getByTestId('tasks-header-new-button')).toBeTruthy();
      });

      // 1. Open + New, type @Maya + #work + tomorrow, expand to Full
      await fireEvent.press(screen.getByTestId('tasks-header-new-button'));
      await waitFor(() => {
        expect(screen.getByTestId('tasks-quick-add-input')).toBeTruthy();
      });
      await fireEvent.changeText(
        screen.getByTestId('tasks-quick-add-input'),
        'Sync with @Maya #work tomorrow',
      );
      await waitFor(() => {
        expect(screen.getByTestId('tasks-quick-add-chip-contact-cnt_maya')).toBeTruthy();
        expect(screen.getByTestId('tasks-quick-add-chip-due')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('tasks-quick-add-expand'));
      await waitFor(() => {
        expect(screen.getByTestId('tasks-create-full-sheet')).toBeTruthy();
      });

      // Edit title and clear due date in Full View
      await fireEvent.changeText(
        screen.getByTestId('task-detail-title-input'),
        'Sync with Maya Lin',
      );
      await fireEvent.press(screen.getByTestId('task-detail-due-date-clear'));

      // Critic #6: Android Back (requestClose on Modal) in Full stage steps down to Quick Add first!
      await fireEvent(screen.getByTestId('tasks-create-sheet'), 'requestClose');
      await waitFor(() => {
        expect(screen.getByTestId('tasks-quick-add-sheet-surface')).toBeTruthy();
      });
      // Critic #1: Full title edit & cleared due date are preserved (old "tomorrow" NOT re-parsed!)
      expect(screen.getByTestId('tasks-quick-add-input').props.value).toBe(
        'Sync with Maya Lin #work',
      );
      expect(screen.queryByTestId('tasks-quick-add-chip-due')).toBeNull();
      expect(screen.queryByTestId('tasks-quick-add-chip-prefilled-due')).toBeNull();

      // Submitting from Quick Add preserves @Maya contact link AND omits cleared due_date
      await fireEvent.press(screen.getByTestId('tasks-quick-add-submit'));
      await waitFor(() => {
        expect(postBodies).toHaveLength(1);
      });
      expect(postBodies[0]).toMatchObject({
        title: 'Sync with Maya Lin',
        tags: ['work'],
        links: [{ kind: 'contact', target_id: 'cnt_maya' }],
      });
      expect(postBodies[0]?.due_date).toBeUndefined();

      // Critic #7: Typing then clearing back to empty in Full resets dirtiness (no false discard prompt)
      await fireEvent.press(screen.getByTestId('tasks-header-new-button'));
      await fireEvent.press(screen.getByTestId('tasks-quick-add-expand'));
      await waitFor(() => {
        expect(screen.getByTestId('tasks-create-full-sheet')).toBeTruthy();
      });
      await fireEvent.changeText(screen.getByTestId('task-detail-title-input'), 'Temporary');
      await fireEvent.changeText(screen.getByTestId('task-detail-title-input'), '');
      // Step Full -> Quick Add, then dismiss -> zero discard alert!
      await fireEvent.press(screen.getByTestId('task-detail-back-button'));
      await waitFor(() => {
        expect(screen.getByTestId('tasks-quick-add-sheet-surface')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('tasks-create-sheet-backdrop'));
      await waitFor(() => {
        expect(screen.queryByTestId('tasks-create-sheet')).toBeNull();
      });
      expect(alertSpy).not.toHaveBeenCalled();
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('#1213 critic #2: tablet non-deferred empty draft does not POST on first keystroke and commits once on blur', async () => {
    const postBodies: Record<string, unknown>[] = [];
    const apiClient = {
      POST: jest.fn(async (url: string, opts?: { body?: Record<string, unknown> }) => {
        if (url === '/api/v1/tasks') {
          postBodies.push(opts?.body ?? {});
          return okResponse(
            makeTask({
              id: 'tsk_tablet_draft',
              ref: 'T-701',
              title: String(opts?.body?.title ?? ''),
            }),
          );
        }
        return okResponse({});
      }),
    } as unknown as OutpostApiClient;

    const { queryClient } = await renderWithProviders(
      <TaskDetailPane
        initialDraft={{
          rawInput: '',
          title: '',
          stageId: 'col_inbox',
          tags: [],
          contacts: [],
          links: [],
          resolvedLinks: [],
          chips: [],
        }}
        stages={[makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' })]}
        presentation="panel"
        today="2026-12-20"
        timezone="UTC"
        apiClient={apiClient}
        isOffline={false}
      />,
      { width: 1024, height: 768 },
    );
    activeQueryClients.push(queryClient);

    const input = screen.getByTestId('task-detail-title-input');
    await fireEvent.changeText(input, 'A');
    await fireEvent.changeText(input, 'Ab');
    await fireEvent.changeText(input, 'Abc');
    expect(postBodies).toHaveLength(0);

    await fireEvent(input, 'blur');
    await waitFor(() => {
      expect(postBodies).toHaveLength(1);
    });
    expect(postBodies[0]).toMatchObject({ title: 'Abc' });
  });

  it('#1213 critic #3: blocks backdrop dismiss and saves+closes in-tree Markdown editor first on Back without losing edits', async () => {
    const task = makeTask({
      id: 'tsk_md_guard',
      ref: 'T-801',
      title: 'Guard markdown edits',
      description: 'Old copy',
      etag: '"etag-mdg-1"',
    });
    const patchMock = jest.fn(async (_url: string, opts?: { body?: Record<string, unknown> }) =>
      okResponse({
        ...task,
        description: String(opts?.body?.description ?? task.description),
        etag: '"etag-mdg-2"',
        version: 2,
      }),
    );
    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/tasks/columns') {
          return okResponse({ items: [makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' })] });
        }
        if (url === '/api/v1/tasks') {
          return okResponse({ items: [task], has_more: false, next_cursor: null });
        }
        if (url === '/api/v1/tasks/counts') {
          return okResponse({ all: 1, today: 0, upcoming: 0, archive: 0, trash: 0 });
        }
        return okResponse({ items: [] });
      }),
      PATCH: patchMock,
    } as unknown as OutpostApiClient;

    const { queryClient } = await renderWithProviders(
      <AppShell activeRoute="tasks" onNavigate={jest.fn()}>
        <TasksScreen
          apiClient={apiClient}
          timezone="UTC"
          now={() => new Date('2026-12-20T10:00:00Z')}
        />
      </AppShell>,
      { width: 390, height: 844 },
    );
    activeQueryClients.push(queryClient);

    // 1. Existing phone Task sheet: open Markdown editor -> backdrop press MUST NOT dismiss
    await waitFor(() => {
      expect(screen.getByTestId('task-list-row-tsk_md_guard')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('task-list-row-tsk_md_guard'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-detail-phone-modal')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('task-detail-description-view-body-pressable'));
    await waitFor(() => {
      expect(screen.getByTestId('task-detail-markdown-editor-sheet')).toBeTruthy();
    });
    await act(async () => {
      mockMarkdownDom.triggerDocChange('Preserved prose', 2);
    });
    await fireEvent.press(screen.getByTestId('tasks-detail-phone-sheet-backdrop'));
    expect(screen.getByTestId('task-detail-markdown-editor-sheet')).toBeTruthy();
    expect(screen.getByTestId('tasks-detail-phone-modal')).toBeTruthy();

    // Close via Done -> saves prose cleanly
    await fireEvent.press(screen.getByTestId('md-sheet-done'));
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}',
        expect.objectContaining({ body: { description: 'Preserved prose' } }),
      );
      expect(screen.queryByTestId('task-detail-markdown-editor-sheet')).toBeNull();
    });

    // Dismiss phone existing task sheet cleanly now that editor is closed
    await fireEvent.press(screen.getByTestId('tasks-detail-phone-sheet-backdrop'));
    await waitFor(() => {
      expect(screen.queryByTestId('tasks-detail-phone-modal')).toBeNull();
    });

    // 2. Phone + New Full sheet: Modal requestClose while Markdown editor is open saves & closes ONLY editor
    await fireEvent.press(screen.getByTestId('tasks-header-new-button'));
    await fireEvent.changeText(screen.getByTestId('tasks-quick-add-input'), 'New task');
    await fireEvent.press(screen.getByTestId('tasks-quick-add-expand'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-create-full-sheet')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('task-detail-description-view-body-pressable'));
    await waitFor(() => {
      expect(screen.getByTestId('task-detail-markdown-editor-sheet')).toBeTruthy();
    });
    await act(async () => {
      mockMarkdownDom.triggerDocChange('Draft body saved on Back', 3);
    });
    await fireEvent(screen.getByTestId('tasks-create-sheet'), 'requestClose');
    await waitFor(() => {
      expect(screen.queryByTestId('task-detail-markdown-editor-sheet')).toBeNull();
      expect(screen.getByTestId('tasks-create-full-sheet')).toBeTruthy();
      expect(screen.getByText('Draft body saved on Back')).toBeTruthy();
    });
  });

  it('#1214 AC2: keeps subtask input editable with submitBehavior="submit" so rapid Return presses chain cleanly mid-mutation', async () => {
    const parent = makeTask({
      id: 'tsk_sub_chain',
      ref: 'T-77',
      title: 'Prepare release notes',
      subtasks: [],
    });
    const stages = [makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' })];

    const resolvers: ((value: unknown) => void)[] = [];
    const createdTitles: string[] = [];
    const postMock = jest.fn(async (route: string, opts?: { body?: Record<string, unknown> }) => {
      if (route === '/api/v1/tasks') {
        const title = String(opts?.body?.title ?? '');
        createdTitles.push(title);
        const index = createdTitles.length;
        return new Promise((resolve) => {
          resolvers.push(() =>
            resolve(
              okResponse(
                makeTask({
                  id: `sub_chain_${index}`,
                  ref: `T-77${index}`,
                  parent_id: parent.id,
                  parent_title: parent.title,
                  title,
                }),
              ),
            ),
          );
        });
      }
      return okResponse({});
    });
    const apiClient = {
      GET: jest.fn(async () => okResponse(parent)),
      POST: postMock,
      PATCH: jest.fn(async () => okResponse(parent)),
      DELETE: jest.fn(async () => okResponse({}, 204)),
    } as unknown as OutpostApiClient;

    const { queryClient } = await renderWithProviders(
      <TaskDetailPane
        task={parent}
        stages={stages}
        today="2026-12-20"
        timezone="UTC"
        apiClient={apiClient}
      />,
    );
    activeQueryClients.push(queryClient);

    const input = screen.getByTestId('task-detail-add-subtask-input');
    expect(input.props.editable).toBe(true);
    expect(input.props.submitBehavior).toBe('submit');

    // Type Subtask 1 and hit Return -> input clears immediately and stays editable while POST #1 is still in flight!
    await fireEvent.changeText(input, 'Draft changelog');
    await fireEvent(input, 'submitEditing');

    expect(screen.getByTestId('task-detail-add-subtask-input').props.value).toBe('');
    expect(screen.getByTestId('task-detail-add-subtask-input').props.editable).toBe(true);
    expect(screen.getByTestId('task-detail-add-subtask-input').props.submitBehavior).toBe('submit');

    // Immediately type Subtask 2 and hit Return BEFORE POST #1 finishes!
    await fireEvent.changeText(screen.getByTestId('task-detail-add-subtask-input'), 'Tag build');
    await fireEvent(screen.getByTestId('task-detail-add-subtask-input'), 'submitEditing');
    expect(screen.getByTestId('task-detail-add-subtask-input').props.value).toBe('');

    // Resolve POST #1 -> POST #2 fires in order -> resolve POST #2 -> both subtasks appear!
    await waitFor(() => {
      expect(resolvers).toHaveLength(1);
    });
    await act(async () => {
      resolvers[0]?.(undefined);
    });
    await waitFor(() => {
      expect(resolvers).toHaveLength(2);
    });
    await act(async () => {
      resolvers[1]?.(undefined);
    });

    await waitFor(() => {
      expect(screen.getByText('Draft changelog')).toBeTruthy();
      expect(screen.getByText('Tag build')).toBeTruthy();
    });
    expect(createdTitles).toEqual(['Draft changelog', 'Tag build']);
  });

  it('#1214 critic #2, #3 & #10: a thrown subtask create does not poison subsequent Return presses and reports the failed subtask title', async () => {
    const parent = makeTask({
      id: 'tsk_sub_err',
      ref: 'T-78',
      title: 'Resilient subtasks',
      subtasks: [],
    });
    const stages = [makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' })];
    const onNotice = jest.fn();

    let enqueueCount = 0;
    const throwingQueueEngine = {
      enqueue: jest.fn(async () => {
        enqueueCount += 1;
        if (enqueueCount === 1) {
          throw new Error('Disk full');
        }
        return {
          id: `chg_${enqueueCount}`,
          action: 'task.create',
          status: 'pending',
        };
      }),
    } as unknown as PendingChangesEngine;
    const minimalStaging = {
      upsertEntityLink: jest.fn(async () => undefined),
      getEntityLink: jest.fn(async () => null),
      getTaskDescriptionConflict: jest.fn(async () => null),
    } as unknown as DurableWave2StagingStore;

    const { queryClient } = await renderWithProviders(
      <TaskDetailPane
        task={parent}
        stages={stages}
        today="2026-12-20"
        timezone="UTC"
        apiClient={null}
        queueEngine={throwingQueueEngine}
        stagingStore={minimalStaging}
        isOffline={true}
        onNotice={onNotice}
      />,
    );
    activeQueryClients.push(queryClient);

    const input = screen.getByTestId('task-detail-add-subtask-input');
    expect(input.props.returnKeyType).toBe('default');

    // First subtask throws inside enqueueTaskCreate -> reports error naming the failed subtask title.
    await fireEvent.changeText(input, 'First failing step');
    await fireEvent(input, 'submitEditing');

    await waitFor(() => {
      expect(onNotice).toHaveBeenCalledWith(
        'Could not add "First failing step": Disk full',
        true,
      );
    });

    // Second subtask submitted right after the throw MUST still run (chain is NOT poisoned)!
    await fireEvent.changeText(screen.getByTestId('task-detail-add-subtask-input'), 'Second working step');
    await fireEvent(screen.getByTestId('task-detail-add-subtask-input'), 'submitEditing');

    await waitFor(() => {
      expect(screen.getByText('Second working step')).toBeTruthy();
    });
  });
});
