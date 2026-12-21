import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { components, OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, Pressable, StyleSheet, Text, View } from 'react-native';
import * as GestureHandler from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import {
  PREFERENCES_QUERY_KEY,
  getDeviceTimeZone,
  resolveTimeZone,
  type ServerPreferences,
} from '@/calendar-primitives';
import {
  createPendingChangesEngine,
  createPendingChangesRegistry,
  registerTaskReplayRules,
} from '@/queue';
import {
  resetCalendarNavigationBus,
  subscribeCalendarNavigationRequests,
  type CalendarNavigationRequest,
} from '@/screens/calendar/calendar-nav-bus';
import type { TaskColumnResource, TaskResource, TaskTagCountResource } from '@/screens/tasks/types';
import { createDurableWave2StagingStore, openDurableDatabase } from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import {
  ToastHost,
  resetToastStore,
} from '@/surfaces';
import {
  ThemeProvider,
  getPaletteTokens,
  type ResolvedColorMode,
} from '@/theme';

import { AppShell, useShellRouteReselect } from './AppShell';
import type { ShellRouteId } from './apps';
import {
  WORKBENCH_STAY_OPEN_MIN_WIDTH,
  WorkbenchDrawer,
  activeWorkbenchStages,
  buildMiniCalendarMonthGrid,
  getIsoWeekNumber,
  hasActiveWorkbenchTaskFilter,
  patchWorkbenchTaskFilterPreferences,
  resolveSelectedWorkbenchStageIds,
  resolveWorkbenchDragTarget,
  resolveWorkbenchFilterState,
  shouldAutoCloseWorkbenchOnNavigate,
  toggleWorkbenchStageFilter,
  toggleWorkbenchTagFilter,
  type WorkbenchDrawerProps,
} from './WorkbenchDrawer';
import {
  getOverlayDetailStack,
  registerOverlayDetailRenderer,
  resetLinkRouter,
} from './link-router';

type ColumnResource = components['schemas']['ColumnResource'];

interface MockGestureHandle {
  readonly config: Record<string, unknown>;
  readonly handlers: {
    readonly onStart?: (event: Record<string, unknown>) => void;
    readonly onUpdate?: (event: Record<string, unknown>) => void;
    readonly onEnd?: (event: Record<string, unknown>) => void;
    readonly onFinalize?: (event: Record<string, unknown>) => void;
  };
}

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

async function simulateSwipePan(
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

async function fireLongPressDrag(
  testId: string,
  steps: {
    readonly startX?: number;
    readonly startY?: number;
    readonly updates?: readonly { readonly translationX: number; readonly translationY: number }[];
    readonly end: { readonly translationX: number; readonly translationY: number };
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
        absoluteX: startX + u.translationX,
        absoluteY: startY + u.translationY,
        translationX: u.translationX,
        translationY: u.translationY,
        velocityX: 0,
        velocityY: 0,
      });
    }
    g.handlers.onEnd?.({
      x: startX + steps.end.translationX,
      y: startY + steps.end.translationY,
      absoluteX: startX + steps.end.translationX,
      absoluteY: startY + steps.end.translationY,
      translationX: steps.end.translationX,
      translationY: steps.end.translationY,
      velocityX: 0,
      velocityY: 0,
    });
    g.handlers.onFinalize?.({
      x: startX + steps.end.translationX,
      y: startY + steps.end.translationY,
      absoluteX: startX + steps.end.translationX,
      absoluteY: startY + steps.end.translationY,
      translationX: steps.end.translationX,
      translationY: steps.end.translationY,
      velocityX: 0,
      velocityY: 0,
    });
  });
}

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
    title: 'Review launch checklist',
    description: '',
    priority: 'none',
    position: 'a0',
    has_recurrence: false,
    tags: [],
    created_at: '2026-12-10T10:00:00Z',
    updated_at: '2026-12-10T10:00:00Z',
    version: 1,
    etag: '"etag-1"',
    ...overrides,
  };
}

function makePreferences(overrides: Partial<ServerPreferences> = {}): ServerPreferences {
  return {
    etag: '"pref-1"',
    theme: 'graphite',
    color_mode: 'light',
    surface_style: 'flat',
    badge_mode: 'count',
    calendar_timezone: 'UTC',
    calendar_week_start: 'sunday',
    calendar_time_format: '12h',
    date_format: 'auto',
    calendar_show_birthdays: true,
    calendar_show_tasks: true,
    mail_mark_read_delay_ms: 0,
    mail_after_action: 'next',
    mail_default_reply_mode: 'reply',
    mail_swipe_left: 'delete',
    mail_swipe_right: 'read',
    mail_undo_send_seconds: 5,
    mail_auto_load_remote_images: false,
    mail_show_trash_in_all_mail: false,
    mail_show_spam_in_all_mail: false,
    mail_hidden_views: [],
    mail_invite_calendar_id: '',
    tasks_auto_archive_days: 7,
    tasks_default_timed_reminder: '15m',
    tasks_default_date_reminder: 'none',
    tasks_default_date_reminder_time: '09:00',
    tasks_desktop_notifications: false,
    tasks_float_shown: false,
    tasks_float_source: '',
    workbench_task_scope: 'columns',
    workbench_task_columns: [],
    workbench_task_tags: [],
    ...overrides,
  } as ServerPreferences;
}

function okResponse<T>(data: T, status = 200, etag?: string) {
  const headers: Record<string, string> = {};
  if (status !== 204) {
    headers['Content-Type'] = 'application/json';
  }
  if (etag) {
    headers.ETag = etag;
  }
  return {
    data,
    response: new Response(status === 204 ? null : JSON.stringify(data), {
      status,
      headers,
    }),
  };
}

function errorResponse(status: number, detail = 'error') {
  return {
    error: { status, detail },
    response: new Response(JSON.stringify({ status, detail }), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  };
}

function mockViewport(width: number, height: number) {
  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });
  return {
    frame: { x: 0, y: 0, width, height },
    insets: { top: 20, right: 0, bottom: 20, left: 0 },
  };
}

function createStatefulWorkbenchApi(initial: {
  readonly stages?: TaskColumnResource[];
  readonly tasks?: TaskResource[];
  readonly tags?: TaskTagCountResource[];
  readonly contacts?: readonly {
    readonly id: string;
    readonly display_name: string;
    readonly email?: string;
  }[];
  readonly prefs?: Partial<ServerPreferences>;
}) {
  const stages = initial.stages ?? [
    makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 'a0' }),
    makeStage({ id: 'col_next', name: 'Next', role: undefined, position: 'a1' }),
    makeStage({ id: 'col_done', name: 'Done', role: 'done', position: 'a2' }),
  ];
  let tasks: TaskResource[] = [...(initial.tasks ?? [])];
  const tags: TaskTagCountResource[] = [...(initial.tags ?? [])];
  const contacts = [...(initial.contacts ?? [])];
  let prefs: ServerPreferences = makePreferences(initial.prefs);
  let prefSeq = 1;
  let nextTaskNum = 50;

  const getMock = jest.fn(async (route: string, init?: { params?: { query?: { view?: string; tag?: string[] } } }) => {
    if (route === '/api/v1/me/preferences') {
      return okResponse(prefs, 200, prefs.etag);
    }
    if (route === '/api/v1/tasks/columns') {
      return okResponse({ items: stages });
    }
    if (route === '/api/v1/tasks/tags') {
      return okResponse({ items: tags });
    }
    if (route === '/api/v1/tags') {
      return okResponse({ items: tags.map((t) => ({ name: t.path, count: t.count })) });
    }
    if (route === '/api/v1/contacts') {
      return okResponse({ items: contacts });
    }
    if (route === '/api/v1/tasks') {
      const view = init?.params?.query?.view;
      const filterTags = init?.params?.query?.tag ?? [];
      let items = [...tasks];
      if (view === 'today') {
        items = items.filter((t) => t.due_date && t.due_date <= '2026-12-20');
      } else if (view === 'upcoming') {
        items = items.filter((t) => Boolean(t.start_date || t.return_date));
      }
      if (filterTags.length > 0) {
        items = items.filter((t) =>
          (t.tags ?? []).some((tag) => filterTags.includes(tag.toLowerCase())),
        );
      }
      return okResponse({ items, has_more: false, next_cursor: null });
    }
    return okResponse({ items: [] });
  });

  const patchMock = jest.fn(
    async (
      route: string,
      init?: {
        params?: { header?: { 'If-Match'?: string } };
        body?: Partial<ServerPreferences>;
      },
    ) => {
      if (route === '/api/v1/me/preferences') {
        prefSeq += 1;
        prefs = {
          ...prefs,
          ...(init?.body ?? {}),
          etag: `"pref-${prefSeq}"`,
        };
        return okResponse(prefs, 200, prefs.etag);
      }
      return okResponse({});
    },
  );

  const postMock = jest.fn(
    async (
      route: string,
      init?: {
        params?: { path?: { id?: string } };
        body?: Record<string, unknown>;
      },
    ) => {
      const id = init?.params?.path?.id;
      if (route === '/api/v1/tasks') {
        const body = init?.body ?? {};
        nextTaskNum += 1;
        const created: TaskResource = makeTask({
          id: `tsk_created_${nextTaskNum}`,
          task_number: nextTaskNum,
          ref: `T-${nextTaskNum}`,
          column_id: String(body.column_id ?? 'col_inbox'),
          title: String(body.title ?? ''),
          due_date: typeof body.due_date === 'string' ? body.due_date : undefined,
          due_time: typeof body.due_time === 'string' ? body.due_time : undefined,
          tags: Array.isArray(body.tags) ? (body.tags as string[]) : [],
          etag: `"etag-created-${nextTaskNum}"`,
        });
        tasks = [created, ...tasks];
        return okResponse(created, 201, created.etag);
      }
      if (route === '/api/v1/tasks/{id}/complete') {
        const target = tasks.find((t) => t.id === id);
        const updated: TaskResource = {
          ...(target ?? makeTask({ id: id ?? 'tsk_1' })),
          previous_column_id: target?.column_id,
          column_id: 'col_done',
          completed_at: '2026-12-20T15:05:00Z',
          etag: '"etag-completed"',
        };
        tasks = tasks.map((t) => (t.id === id ? updated : t));
        return okResponse({ ...updated, cascaded_subtask_ids: [] });
      }
      if (route === '/api/v1/tasks/{id}/uncomplete') {
        const target = tasks.find((t) => t.id === id);
        const updated: TaskResource = {
          ...(target ?? makeTask({ id: id ?? 'tsk_1' })),
          column_id: target?.previous_column_id ?? 'col_inbox',
          completed_at: undefined,
          etag: '"etag-reopened"',
        };
        tasks = tasks.map((t) => (t.id === id ? updated : t));
        return okResponse(updated);
      }
      if (route === '/api/v1/tasks/{id}/snooze') {
        const target = tasks.find((t) => t.id === id);
        const updated: TaskResource = {
          ...(target ?? makeTask({ id: id ?? 'tsk_1' })),
          due_date: String(init?.body?.due_date ?? ''),
          etag: '"etag-snoozed"',
        };
        tasks = tasks.map((t) => (t.id === id ? updated : t));
        return okResponse(updated);
      }
      if (route === '/api/v1/tasks/{id}/restore') {
        const restored = makeTask({ id: id ?? 'tsk_1', title: 'Restored task' });
        if (!tasks.some((t) => t.id === restored.id)) {
          tasks = [restored, ...tasks];
        }
        return okResponse(restored);
      }
      if (route === '/api/v1/tasks/{id}/move') {
        const target = tasks.find((t) => t.id === id);
        const nextCol = String(init?.body?.column_id ?? target?.column_id ?? 'col_inbox');
        const updated: TaskResource = {
          ...(target ?? makeTask({ id: id ?? 'tsk_1' })),
          column_id: nextCol,
          etag: '"etag-moved"',
        };
        tasks = tasks.map((t) => (t.id === id ? updated : t));
        return okResponse(updated);
      }
      if (route === '/api/v1/tasks/{id}/show-now') {
        const target = tasks.find((t) => t.id === id);
        const updated: TaskResource = {
          ...(target ?? makeTask({ id: id ?? 'tsk_1' })),
          start_date: undefined,
          return_date: undefined,
          etag: '"etag-shown"',
        };
        tasks = tasks.filter((t) => t.id !== id);
        return okResponse(updated);
      }
      return okResponse({});
    },
  );

  const deleteMock = jest.fn(async (route: string, init?: { params?: { path?: { id?: string } } }) => {
    const id = init?.params?.path?.id;
    if (route === '/api/v1/tasks/{id}') {
      tasks = tasks.filter((t) => t.id !== id);
      return okResponse(undefined, 204);
    }
    return okResponse(undefined, 204);
  });

  return {
    apiClient: {
      GET: getMock,
      PATCH: patchMock,
      POST: postMock,
      DELETE: deleteMock,
    } as unknown as OutpostApiClient,
    getMock,
    patchMock,
    postMock,
    deleteMock,
    getPrefs: () => prefs,
    getTasks: () => tasks,
  };
}

describe('Live tablet Workbench — Slice 1: pure helpers, synced filter prefs & Mini Calendar', () => {
  afterEach(async () => {
    await cleanup();
    resetToastStore();
    resetCalendarNavigationBus();
    resetLinkRouter();
    jest.restoreAllMocks();
  });

  it('computes canonical ISO-8601 week numbers and Sunday/Monday month grids accurately', () => {
    expect(getIsoWeekNumber('2026-12-17')).toBe(51);
    expect(getIsoWeekNumber('2026-12-20')).toBe(51);
    expect(getIsoWeekNumber('2026-12-21')).toBe(52);
    expect(getIsoWeekNumber('2026-01-01')).toBe(1);
    // ISO-8601 year-boundary edge cases (N5):
    expect(getIsoWeekNumber('2021-01-01')).toBe(53);
    expect(getIsoWeekNumber('2026-12-31')).toBe(53);
    expect(getIsoWeekNumber('2027-01-01')).toBe(53);
    expect(getIsoWeekNumber('2024-12-30')).toBe(1);

    const sunGrid = buildMiniCalendarMonthGrid({
      monthDate: '2026-12-20',
      today: '2026-12-20',
      weekStart: 'sunday',
    });
    expect(sunGrid.monthLabel).toBe('December 2026');
    expect(sunGrid.weekdayHeaders).toEqual(['S', 'M', 'T', 'W', 'T', 'F', 'S']);
    expect(sunGrid.weeks.length).toBeGreaterThanOrEqual(5);
    const todayCell = sunGrid.weeks
      .flatMap((w) => w.days)
      .find((d) => d.date === '2026-12-20');
    expect(todayCell).toMatchObject({
      date: '2026-12-20',
      day: 20,
      inCurrentMonth: true,
      isToday: true,
    });

    const monGrid = buildMiniCalendarMonthGrid({
      monthDate: '2026-12-20',
      today: '2026-12-20',
      weekStart: 'monday',
    });
    expect(monGrid.weekdayHeaders).toEqual(['M', 'T', 'W', 'T', 'F', 'S', 'S']);
    const weekWithToday = monGrid.weeks.find((w) =>
      w.days.some((d) => d.date === '2026-12-20'),
    );
    expect(weekWithToday?.weekNumber).toBe(51);
  });

  it('enforces responsive auto-close boundary (< 1024pt) and synced Stage/tag filter invariants', () => {
    expect(WORKBENCH_STAY_OPEN_MIN_WIDTH).toBe(1024);
    expect(shouldAutoCloseWorkbenchOnNavigate(768)).toBe(true);
    expect(shouldAutoCloseWorkbenchOnNavigate(1023)).toBe(true);
    expect(shouldAutoCloseWorkbenchOnNavigate(1024)).toBe(false);
    expect(shouldAutoCloseWorkbenchOnNavigate(1366)).toBe(false);

    const stages: ColumnResource[] = [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
      makeStage({ id: 'col_next', name: 'Next', role: undefined }),
      makeStage({ id: 'col_done', name: 'Done', role: 'done' }),
    ];
    const active = activeWorkbenchStages(stages);
    expect(active.map((s) => s.id)).toEqual(['col_inbox', 'col_next']);

    expect(resolveSelectedWorkbenchStageIds([], active)).toEqual(['col_inbox', 'col_next']);
    expect(resolveSelectedWorkbenchStageIds(['col_deleted'], active)).toEqual([
      'col_inbox',
      'col_next',
    ]);

    expect(toggleWorkbenchStageFilter([], 'col_next', active)).toEqual(['col_inbox']);
    expect(toggleWorkbenchStageFilter(['col_inbox'], 'col_inbox', active)).toBeNull();
    expect(toggleWorkbenchStageFilter(['col_inbox'], 'col_next', active)).toEqual([]);

    expect(toggleWorkbenchTagFilter([], '#Work/Q4')).toEqual(['work/q4']);
    expect(toggleWorkbenchTagFilter(['work/q4'], 'work/q4')).toEqual([]);
    const twentyTags = Array.from({ length: 20 }, (_, i) => `t${i}`);
    expect(toggleWorkbenchTagFilter(twentyTags, 'overflow')).toBeNull();

    expect(
      hasActiveWorkbenchTaskFilter({ scope: 'columns', columns: [], tags: [] }, active),
    ).toBe(false);
    expect(
      hasActiveWorkbenchTaskFilter({ scope: 'today', columns: [], tags: [] }, active),
    ).toBe(true);
    expect(
      hasActiveWorkbenchTaskFilter({ scope: 'columns', columns: ['col_inbox'], tags: [] }, active),
    ).toBe(true);
    expect(
      hasActiveWorkbenchTaskFilter({ scope: 'columns', columns: [], tags: ['urgent'] }, active),
    ).toBe(true);

    expect(
      resolveWorkbenchFilterState(
        makePreferences({
          workbench_task_scope: 'upcoming',
          workbench_task_columns: ['col_next'],
          workbench_task_tags: ['ops'],
        }),
        { workbench_task_scope: 'today' },
      ),
    ).toEqual({
      scope: 'today',
      columns: ['col_next'],
      tags: ['ops'],
    });
  });

  it('persists workbench_task_* preferences via PATCH /api/v1/me/preferences with If-Match and recovers transparently from 412', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const stalePrefs = makePreferences({ etag: '"etag-old"' });
    const freshPrefs = makePreferences({
      etag: '"etag-fresh"',
      workbench_task_tags: ['existing'],
    });
    const savedPrefs = makePreferences({
      etag: '"etag-saved"',
      workbench_task_scope: 'today',
      workbench_task_tags: ['existing'],
    });
    queryClient.setQueryData(PREFERENCES_QUERY_KEY, stalePrefs);

    let patchCalls = 0;
    const patchMock = jest.fn(
      async (
        _path: string,
        init?: { params?: { header?: { 'If-Match'?: string } }; body?: unknown },
      ) => {
        patchCalls += 1;
        if (patchCalls === 1) {
          expect(init?.params?.header?.['If-Match']).toBe('"etag-old"');
          return errorResponse(412, 'precondition failed');
        }
        expect(init?.params?.header?.['If-Match']).toBe('"etag-fresh"');
        expect(init?.body).toEqual({ workbench_task_scope: 'today' });
        return okResponse(savedPrefs, 200, '"etag-saved"');
      },
    );
    const getMock = jest.fn(async () => okResponse(freshPrefs, 200, '"etag-fresh"'));

    const apiClient = {
      GET: getMock,
      PATCH: patchMock,
    } as unknown as OutpostApiClient;

    const result = await patchWorkbenchTaskFilterPreferences({
      apiClient,
      queryClient,
      patch: { workbench_task_scope: 'today' },
    });

    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.preferences.workbench_task_scope).toBe('today');
      expect(result.etag).toBe('"etag-saved"');
    }
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(patchMock).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryData<ServerPreferences>(PREFERENCES_QUERY_KEY)?.etag).toBe(
      '"etag-saved"',
    );
    queryClient.clear();
  });

  it('resolves cross-Stage drag targets accurately including measured section footer heights and Inset rowGap across multiple Stages', () => {
    const inbox = makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' });
    const next = makeStage({ id: 'col_next', name: 'Next', role: undefined });
    const later = makeStage({ id: 'col_later', name: 'Later', role: undefined });
    const t1 = makeTask({ id: 'tsk_1', column_id: 'col_inbox' });
    const t1b = makeTask({ id: 'tsk_1b', column_id: 'col_inbox' });
    const t2 = makeTask({ id: 'tsk_2', column_id: 'col_next' });
    const t3 = makeTask({ id: 'tsk_3', column_id: 'col_later' });

    // With footer heights (expanded inline-add form 96pt in Inbox, 36pt in Next/Later) and rowGap=8 (Inset):
    // col_inbox header: 0..36
    // tsk_1: 36..104 (60 + 8 gap, mid = 66)
    // tsk_1b: 104..164 (60 + 0 gap since last in section, mid = 134)
    // col_inbox footer: 164..260 (96pt)
    // col_next header: 260..296
    // tsk_2: 296..356 (60 + 0 gap, mid = 326)
    // col_next footer: 356..392 (36pt)
    // col_later header: 392..428
    // tsk_3: 428..488 (60 + 0 gap, mid = 458)
    const sections = [
      {
        key: inbox.id,
        title: inbox.name,
        stage: inbox,
        totalCount: 2,
        collapsed: false,
        showInlineAdd: true,
        data: [t1, t1b],
      },
      {
        key: next.id,
        title: next.name,
        stage: next,
        totalCount: 1,
        collapsed: false,
        showInlineAdd: true,
        data: [t2],
      },
      {
        key: later.id,
        title: later.name,
        stage: later,
        totalCount: 1,
        collapsed: false,
        showInlineAdd: true,
        data: [t3],
      },
    ];
    const rowHeights = new Map([
      ['tsk_1', 60],
      ['tsk_1b', 60],
      ['tsk_2', 60],
      ['tsk_3', 60],
    ]);
    const headerHeights = new Map([
      ['col_inbox', 36],
      ['col_next', 36],
      ['col_later', 36],
    ]);
    const footerHeights = new Map([
      ['col_inbox', 96],
      ['col_next', 36],
      ['col_later', 36],
    ]);

    // Dragging +160pt from tsk_1 (mid=66 -> targetY=226) lands inside col_inbox's tall 96pt footer (164..260),
    // so it stays in Inbox (after tsk_1b), NOT prematurely jumping to Next!
    const insideTallFooter = resolveWorkbenchDragTarget({
      sourceTask: t1,
      sections,
      rowHeights,
      headerHeights,
      footerHeights,
      rowGap: 8,
      translationY: 160,
    });
    expect(insideTallFooter).toEqual({
      targetStage: inbox,
      targetTask: t1b,
      edge: 'after',
    });

    // Dragging +270pt (targetY = 336) lands cleanly on tsk_2 (after midpoint 326) in Next Stage.
    const intoNext = resolveWorkbenchDragTarget({
      sourceTask: t1,
      sections,
      rowHeights,
      headerHeights,
      footerHeights,
      rowGap: 8,
      translationY: 270,
    });
    expect(intoNext).toEqual({
      targetStage: next,
      targetTask: t2,
      edge: 'after',
    });

    // Dragging +380pt (targetY = 446) lands cleanly on tsk_3 (before midpoint 458) in Later Stage.
    const intoLater = resolveWorkbenchDragTarget({
      sourceTask: t1,
      sections,
      rowHeights,
      headerHeights,
      footerHeights,
      rowGap: 8,
      translationY: 380,
    });
    expect(intoLater).toEqual({
      targetStage: later,
      targetTask: t3,
      edge: 'before',
    });

    // Dropping into an empty Stage targets the empty Stage header (targetTask: null).
    // col_inbox header 0..36, tsk_1 36..96 (mid=66), col_inbox footer 96..130, col_next header 130..166.
    const targetIntoEmpty = resolveWorkbenchDragTarget({
      sourceTask: t1,
      sections: [
        {
          key: inbox.id,
          title: inbox.name,
          stage: inbox,
          totalCount: 1,
          collapsed: false,
          showInlineAdd: true,
          data: [t1],
        },
        {
          key: next.id,
          title: next.name,
          stage: next,
          totalCount: 0,
          collapsed: false,
          showInlineAdd: true,
          data: [],
        },
      ],
      rowHeights: new Map([['tsk_1', 60]]),
      headerHeights: new Map([['col_inbox', 36], ['col_next', 36]]),
      footerHeights: new Map([['col_inbox', 34], ['col_next', 34]]),
      rowGap: 8,
      translationY: 85,
    });
    expect(targetIntoEmpty).toEqual({
      targetStage: next,
      targetTask: null,
      edge: 'before',
    });
  });

  it('renders Mini Calendar with ISO week numbers, today highlight, Today jump button, prev/next month nav, day jump via calendar-nav-bus (no event dots), Tasks | Scratchpad tabs, and shows Scratchpad directly inside the Tasks App', async () => {
    const initialMetrics = mockViewport(1024, 768);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const navEvents: CalendarNavigationRequest[] = [];
    const unsubCal = subscribeCalendarNavigationRequests((req) => navEvents.push(req));
    const onNavigateToCalendar = jest.fn();
    const onClose = jest.fn();

    const api = createStatefulWorkbenchApi({
      tasks: [makeTask({ id: 'tsk_1', column_id: 'col_inbox' })],
      tags: [{ path: 'release', count: 1 }],
    });

    const fixedNow = () => new Date('2026-12-20T15:00:00Z');

    const renderDrawer = (props: Partial<WorkbenchDrawerProps> = {}) => (
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <WorkbenchDrawer
              activeRoute="email"
              autoCloseOnNavigate={false}
              onNavigateToCalendar={onNavigateToCalendar}
              onClose={onClose}
              apiClient={api.apiClient}
              now={fixedNow}
              timezone="UTC"
              {...props}
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>
    );

    const view = await render(renderDrawer());

    // A standalone drawer has no pin handler, so no Pin button.
    expect(screen.queryByTestId('workbench-pin-button')).toBeNull();
    expect(screen.getByTestId('workbench-tab-tasks').props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true }),
    );
    expect(screen.queryByTestId('workbench-scratchpad-pane')).toBeNull();

    expect(screen.getByTestId('workbench-micro-calendar')).toBeTruthy();
    expect(screen.getByText('December 2026')).toBeTruthy();
    expect(screen.getByTestId('workbench-cal-week-51')).toBeTruthy();
    const todayBtn = screen.getByTestId('workbench-cal-day-2026-12-20');
    expect(todayBtn.props.accessibilityLabel).toContain('Today');
    expect(screen.queryAllByTestId(/^workbench-cal-dot-/)).toHaveLength(0);

    await fireEvent.press(screen.getByTestId('workbench-cal-next'));
    expect(screen.getByText('January 2027')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('workbench-cal-today'));
    expect(screen.getByText('December 2026')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('workbench-cal-prev'));
    expect(screen.getByText('November 2026')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('workbench-cal-today'));
    expect(screen.getByText('December 2026')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('workbench-cal-day-2026-12-25'));
    expect(onNavigateToCalendar).toHaveBeenCalledTimes(1);
    expect(navEvents).toEqual([
      expect.objectContaining({
        date: '2026-12-25',
        source: 'workbench-mini-calendar',
      }),
    ]);
    expect(onClose).not.toHaveBeenCalled();

    await waitFor(() => {
      expect(screen.getByTestId('workbench-tasks-pane')).toBeTruthy();
    });

    await view.rerender(renderDrawer({ activeRoute: 'tasks' }));
    expect(screen.getByTestId('workbench-micro-calendar')).toBeTruthy();
    expect(screen.queryByTestId('workbench-tasks-pane')).toBeNull();
    // Inside Tasks the Scratchpad shows directly below the Mini Calendar, with no tabs.
    expect(screen.queryByTestId('workbench-tabs')).toBeNull();
    expect(screen.getByTestId('workbench-scratchpad-pane')).toBeTruthy();

    unsubCal();
    queryClient.clear();
  });
});

describe('Live tablet Workbench — Slice 2: grouped Stages, synced filters, inline + Add task, SwipeableRow & drag (no multi-select)', () => {
  afterEach(async () => {
    await cleanup();
    resetToastStore();
    resetCalendarNavigationBus();
    resetLinkRouter();
    jest.restoreAllMocks();
  });

  it('renders collapsible non-Done Stage sections in virtualized SectionList (never "Column"), persists workbench_task_* filters, and supports inline + Add task with quick-add tokens', async () => {
    const initialMetrics = mockViewport(1024, 768);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const api = createStatefulWorkbenchApi({
      tasks: [
        makeTask({
          id: 'tsk_inbox_1',
          ref: 'T-10',
          column_id: 'col_inbox',
          title: 'Draft press note',
          tags: ['press'],
          due_date: '2026-12-20',
        }),
        makeTask({
          id: 'tsk_next_1',
          ref: 'T-11',
          column_id: 'col_next',
          title: 'Prepare beta build',
          tags: ['release'],
          start_date: '2026-12-24',
        }),
        makeTask({
          id: 'tsk_done_1',
          ref: 'T-12',
          column_id: 'col_done',
          title: 'Completed item excluded from Workbench',
          completed_at: '2026-12-19T12:00:00Z',
        }),
      ],
      tags: [
        { path: 'press', count: 1 },
        { path: 'release', count: 1 },
      ],
    });

    await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <WorkbenchDrawer
              activeRoute="email"
              onClose={jest.fn()}
              apiClient={api.apiClient}
              now={() => new Date('2026-12-20T15:00:00Z')}
              timezone="UTC"
            />
            <ToastHost />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    // Virtualized SectionList renders non-Done Stages only (Done excluded).
    await waitFor(() => {
      expect(screen.getByTestId('workbench-tasks-section-list')).toBeTruthy();
      expect(screen.getByTestId('workbench-stage-header-col_inbox')).toBeTruthy();
      expect(screen.getByTestId('workbench-stage-header-col_next')).toBeTruthy();
    });
    expect(screen.queryByTestId('workbench-stage-header-col_done')).toBeNull();
    expect(screen.getByTestId('workbench-task-row-tsk_inbox_1')).toBeTruthy();
    expect(screen.getByTestId('workbench-task-row-tsk_next_1')).toBeTruthy();
    expect(screen.queryByTestId('workbench-task-row-tsk_done_1')).toBeNull();

    // Collapsing a Stage hides its rows and inline + Add task trigger; re-tapping expands it.
    await fireEvent.press(screen.getByTestId('workbench-stage-header-col_inbox'));
    expect(screen.queryByTestId('workbench-task-row-tsk_inbox_1')).toBeNull();
    expect(screen.queryByTestId('workbench-stage-add-col_inbox')).toBeNull();

    await fireEvent.press(screen.getByTestId('workbench-stage-header-col_inbox'));
    expect(screen.getByTestId('workbench-task-row-tsk_inbox_1')).toBeTruthy();

    // Open filter panel -> uses "Stages" (never "Columns"), toggles Stage, Tag, Scope, and Reset.
    await fireEvent.press(screen.getByTestId('workbench-tasks-filter-trigger'));
    expect(screen.getByTestId('workbench-tasks-filter-panel')).toBeTruthy();
    expect(screen.getByText('Stages')).toBeTruthy();
    expect(screen.queryByText(/Columns/i)).toBeNull();

    // Filter to Inbox Stage only -> PATCH workbench_task_columns: ['col_inbox'] and hides Next Stage.
    await fireEvent.press(screen.getByTestId('workbench-filter-stage-col_next'));
    await waitFor(() => {
      expect(api.patchMock).toHaveBeenCalledWith(
        '/api/v1/me/preferences',
        expect.objectContaining({
          body: { workbench_task_columns: ['col_inbox'] },
        }),
      );
    });
    expect(screen.getByTestId('workbench-tasks-filter-dot')).toBeTruthy();
    expect(screen.queryByTestId('workbench-stage-header-col_next')).toBeNull();

    // Filter by #release tag -> persists workbench_task_tags: ['release'].
    await fireEvent.press(screen.getByTestId('workbench-filter-tag-release'));
    await waitFor(() => {
      expect(api.patchMock).toHaveBeenCalledWith(
        '/api/v1/me/preferences',
        expect.objectContaining({
          body: expect.objectContaining({ workbench_task_tags: ['release'] }),
        }),
      );
    });

    // Switch scope to Today -> persists workbench_task_scope: 'today'.
    await fireEvent.press(screen.getByTestId('workbench-filter-scope-today'));
    await waitFor(() => {
      expect(api.patchMock).toHaveBeenCalledWith(
        '/api/v1/me/preferences',
        expect.objectContaining({
          body: expect.objectContaining({ workbench_task_scope: 'today' }),
        }),
      );
    });

    // Switch scope to Upcoming -> persists workbench_task_scope: 'upcoming'.
    await fireEvent.press(screen.getByTestId('workbench-filter-scope-upcoming'));
    await waitFor(() => {
      expect(api.patchMock).toHaveBeenCalledWith(
        '/api/v1/me/preferences',
        expect.objectContaining({
          body: expect.objectContaining({ workbench_task_scope: 'upcoming' }),
        }),
      );
    });

    // Reset filters -> returns to All Stages with zero active filter dot.
    await fireEvent.press(screen.getByTestId('workbench-tasks-filter-reset'));
    await waitFor(() => {
      expect(screen.queryByTestId('workbench-tasks-filter-dot')).toBeNull();
      expect(screen.getByTestId('workbench-stage-header-col_next')).toBeTruthy();
    });

    // Inline + Add task inside Next Stage with @outpost/tasks-quick-add token parsing & token-only guard.
    await fireEvent.press(screen.getByTestId('workbench-stage-add-col_next'));
    const input = screen.getByTestId('workbench-inline-add-input-col_next');

    // Token-only input is rejected cleanly without calling POST /api/v1/tasks.
    await fireEvent.changeText(input, '#release tomorrow');
    await fireEvent.press(screen.getByTestId('workbench-inline-add-submit-col_next'));
    expect(screen.getByTestId('workbench-inline-add-error-col_next')).toBeTruthy();
    expect(api.postMock).not.toHaveBeenCalled();

    // Valid shorthand input shows live chips and creates task in col_next.
    await fireEvent.changeText(input, 'Publish changelog #release tomorrow');
    expect(screen.getByTestId('workbench-inline-add-chips-col_next')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('workbench-inline-add-submit-col_next'));
    await waitFor(() => {
      expect(api.postMock).toHaveBeenCalledWith(
        '/api/v1/tasks',
        expect.objectContaining({
          body: expect.objectContaining({
            title: 'Publish changelog',
            column_id: 'col_next',
            tags: ['release'],
            due_date: '2026-12-21',
          }),
        }),
      );
    });
    await waitFor(() => {
      expect(screen.getByText('Publish changelog')).toBeTruthy();
    });

    queryClient.clear();
  });

  it('queues inline + Add task durably offline via PendingChangesEngine', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-wb-offline-'));
    const durableStore = await openDurableDatabase({
      dbPath: path.join(tempDir, 'durable.db'),
      driver: createNodeSqliteDriver(),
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

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const inbox = makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' });
    queryClient.setQueryData(['tasks', 'stages', 'UTC'], [inbox]);
    queryClient.setQueryData(['tasks', 'list', 'all', 'UTC'], []);

    try {
      const initialMetrics = mockViewport(1024, 768);
      await render(
        <QueryClientProvider client={queryClient}>
          <SafeAreaProvider initialMetrics={initialMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <WorkbenchDrawer
                activeRoute="email"
                onClose={jest.fn()}
                apiClient={null}
                queueEngine={queueEngine}
                stagingStore={stagingStore}
                isOffline
                now={() => new Date('2026-12-20T15:00:00Z')}
                timezone="UTC"
              />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      await fireEvent.press(screen.getByTestId('workbench-stage-add-col_inbox'));
      await fireEvent.changeText(
        screen.getByTestId('workbench-inline-add-input-col_inbox'),
        'Offline capture #field',
      );
      await fireEvent.press(screen.getByTestId('workbench-inline-add-submit-col_inbox'));

      await waitFor(() => {
        expect(screen.getByText('Offline capture')).toBeTruthy();
      });
      const snap = await queueEngine.refreshSnapshot();
      expect(snap.items).toHaveLength(1);
      expect(snap.items[0]?.action).toBe('tasks.task.create');
    } finally {
      await cleanup();
      queryClient.clear();
      await queueEngine.stop();
      await durableStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('supports SwipeableRow complete+Undo, Snooze, Delete+Undo, long-press drag between Stages (NO multi-select), and single tap opening Task overlay', async () => {
    const initialMetrics = mockViewport(1024, 768);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const api = createStatefulWorkbenchApi({
      tasks: [
        makeTask({ id: 'tsk_1', ref: 'T-01', column_id: 'col_inbox', title: 'Alpha task' }),
        makeTask({ id: 'tsk_2', ref: 'T-02', column_id: 'col_next', title: 'Beta task' }),
      ],
    });

    await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <WorkbenchDrawer
              activeRoute="email"
              onClose={jest.fn()}
              apiClient={api.apiClient}
              now={() => new Date('2026-12-20T15:00:00Z')}
              timezone="UTC"
            />
            <ToastHost />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('workbench-task-row-tsk_1')).toBeTruthy();
      expect(screen.getByTestId('workbench-task-row-tsk_2')).toBeTruthy();
    });

    // SwipeableRow pan gesture is wired simultaneously with long-press drag gesture.
    const panGesture = getMockGesture('workbench-row-pan-tsk_1');
    expect(panGesture.config.simultaneousWith).toBeTruthy();

    // 1. Long-press release WITHOUT moving cancels lift cleanly and NEVER enters multi-select!
    await fireLongPressDrag('workbench-task-drag-tsk_1', {
      end: { translationX: 1, translationY: 2 },
    });
    expect(screen.queryByTestId('tasks-bulk-bar')).toBeNull();
    expect(screen.queryByText(/selected/i)).toBeNull();
    expect(api.postMock).not.toHaveBeenCalled();

    // 2. Long-press drag tsk_1 from Inbox down into Next Stage -> POST /api/v1/tasks/tsk_1/move!
    await fireLongPressDrag('workbench-task-drag-tsk_1', {
      updates: [{ translationX: 0, translationY: 95 }],
      end: { translationX: 0, translationY: 95 },
    });
    await waitFor(() => {
      expect(api.postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/move',
        expect.objectContaining({
          params: expect.objectContaining({ path: { id: 'tsk_1' } }),
          body: expect.objectContaining({ column_id: 'col_next' }),
        }),
      );
    });

    // 3. SwipeableRow right full-swipe Complete + Undo -> complete then uncomplete via global ToastHost!
    await simulateSwipePan('workbench-row-pan-tsk_2', {
      beginX: 120,
      updates: [{ translationX: 280, velocityX: 400 }],
      end: { translationX: 280, velocityX: 400 },
    });
    await waitFor(() => {
      expect(api.postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/complete',
        expect.objectContaining({
          params: expect.objectContaining({ path: { id: 'tsk_2' } }),
        }),
      );
      expect(screen.getByTestId('toast-action')).toBeTruthy();
    });
    expect(screen.queryByTestId('workbench-undo-banner')).toBeNull();
    await fireEvent.press(screen.getByTestId('toast-action'));
    await waitFor(() => {
      expect(api.postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/uncomplete',
        expect.objectContaining({
          params: expect.objectContaining({ path: { id: 'tsk_2' } }),
        }),
      );
    });

    // 4. SwipeableRow left swipe reveals Snooze & Delete (no eager full-swipe delete) -> Snooze opens SwipeDismissSheet!
    await simulateSwipePan('workbench-row-pan-tsk_2', {
      beginX: 300,
      updates: [{ translationX: -120, velocityX: -300 }],
      end: { translationX: -120, velocityX: -300 },
    });
    // Left-bezel close gesture is disabled while a row swipe tray is open (conflict guard).
    expect(getMockGesture('workbench-left-bezel-pan').config.enabled).toBe(false);
    expect(api.deleteMock).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('workbench-swipe-snooze-tsk_2'));
    await waitFor(() => {
      expect(screen.getByTestId('workbench-snooze-sheet')).toBeTruthy();
      expect(getMockGesture('workbench-snooze-pan')).toBeDefined();
    });
    await fireEvent.press(screen.getByTestId('workbench-snooze-preset-tomorrow'));
    await waitFor(() => {
      expect(api.postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/snooze',
        expect.objectContaining({
          params: expect.objectContaining({ path: { id: 'tsk_2' } }),
          body: expect.objectContaining({ due_date: '2026-12-21' }),
        }),
      );
    });

    // 5. SwipeableRow left swipe -> Delete + Undo restore via unified Trash toast!
    await simulateSwipePan('workbench-row-pan-tsk_2', {
      beginX: 300,
      updates: [{ translationX: -120, velocityX: -300 }],
      end: { translationX: -120, velocityX: -300 },
    });
    await fireEvent.press(screen.getByTestId('workbench-swipe-delete-tsk_2'));
    await waitFor(() => {
      expect(api.deleteMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}',
        expect.objectContaining({
          params: expect.objectContaining({ path: { id: 'tsk_2' } }),
        }),
      );
      expect(screen.getByLabelText('Moved "Beta task" to Trash')).toBeTruthy();
      expect(screen.getByTestId('toast-action')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('toast-action'));
    await waitFor(() => {
      expect(api.postMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}/restore',
        expect.objectContaining({
          params: expect.objectContaining({ path: { id: 'tsk_2' } }),
        }),
      );
    });

    // 6. Single tap on Task row opens Task overlay via openInAppLink!
    await fireEvent.press(screen.getByTestId('workbench-task-row-tsk_1'));
    expect(getOverlayDetailStack()).toHaveLength(1);
    expect(getOverlayDetailStack()[0]?.target).toMatchObject({
      kind: 'task',
      appId: 'tasks',
      id: 'T-01',
      label: 'Alpha task',
    });

    // 7. Full-swipe left past threshold triggers outer-edge Delete directly + TaskCheckMotion on checkbox!
    expect(screen.getByTestId('workbench-check-motion-tsk_1')).toBeTruthy();
    api.deleteMock.mockClear();
    await simulateSwipePan('workbench-row-pan-tsk_1', {
      beginX: 300,
      updates: [{ translationX: -280, velocityX: -500 }],
      end: { translationX: -280, velocityX: -500 },
    });
    await waitFor(() => {
      expect(api.deleteMock).toHaveBeenCalledWith(
        '/api/v1/tasks/{id}',
        expect.objectContaining({
          params: expect.objectContaining({ path: { id: 'tsk_1' } }),
        }),
      );
    });

    queryClient.clear();
  });

  it('locks SectionList scroll while lifted during drag and highlights empty/collapsed Stage headers as drop targets (S2, N3)', async () => {
    const initialMetrics = mockViewport(1024, 768);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const tokens = getPaletteTokens('graphite', 'light').colors;

    const api = createStatefulWorkbenchApi({
      tasks: [
        makeTask({ id: 'tsk_1', ref: 'T-01', column_id: 'col_inbox', title: 'Alpha task' }),
      ],
    });

    await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <WorkbenchDrawer
              activeRoute="email"
              onClose={jest.fn()}
              apiClient={api.apiClient}
              now={() => new Date('2026-12-20T15:00:00Z')}
              timezone="UTC"
            />
            <ToastHost />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('workbench-task-row-tsk_1')).toBeTruthy();
      expect(screen.getByTestId('workbench-stage-header-col_next')).toBeTruthy();
    });

    // Normally SectionList scrolling is enabled.
    expect(screen.getByTestId('workbench-tasks-section-list').props.scrollEnabled).toBe(true);

    const dragGesture = getMockGesture('workbench-task-drag-tsk_1');
    await act(async () => {
      dragGesture.handlers.onStart?.({
        x: 120,
        y: 64,
        absoluteX: 120,
        absoluteY: 64,
        translationX: 0,
        translationY: 0,
        velocityX: 0,
        velocityY: 0,
      });
    });

    // While lifted, SectionList scrolling MUST be locked (S2) AND left-bezel close pan disabled.
    expect(screen.getByTestId('workbench-tasks-section-list').props.scrollEnabled).toBe(false);
    expect(getMockGesture('workbench-left-bezel-pan').config.enabled).toBe(false);

    // Drag over empty Next Stage header -> highlights Next Stage header (N3).
    await act(async () => {
      dragGesture.handlers.onUpdate?.({
        x: 120,
        y: 160,
        absoluteX: 120,
        absoluteY: 160,
        translationX: 0,
        translationY: 95,
        velocityX: 0,
        velocityY: 0,
      });
    });

    const nextHeaderStyle = StyleSheet.flatten(
      screen.getByTestId('workbench-stage-header-col_next').props.style,
    );
    expect(nextHeaderStyle.backgroundColor).toBe(tokens.selectionBg);
    expect(nextHeaderStyle.borderBottomColor).toBe(tokens.accent);
    expect(nextHeaderStyle.borderBottomWidth).toBe(2);

    // Finalize drag -> unlocks SectionList scrolling cleanly.
    await act(async () => {
      dragGesture.handlers.onFinalize?.({
        x: 120,
        y: 160,
        absoluteX: 120,
        absoluteY: 160,
        translationX: 0,
        translationY: 95,
        velocityX: 0,
        velocityY: 0,
      });
    });
    expect(screen.getByTestId('workbench-tasks-section-list').props.scrollEnabled).toBe(true);

    queryClient.clear();
  });

  it('parses @contact and [[link]] inline shorthand, keeps unmatched @text in title, and does NOT silently inject active #tag filters onto new tasks (S4, S5)', async () => {
    const initialMetrics = mockViewport(1024, 768);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const api = createStatefulWorkbenchApi({
      tasks: [
        makeTask({
          id: 'tsk_ref_10',
          ref: 'T-10',
          column_id: 'col_inbox',
          title: 'Launch checklist',
          tags: ['release'],
        }),
      ],
      tags: [
        { path: 'release', count: 1 },
        { path: 'ops', count: 1 },
      ],
      contacts: [
        { id: 'cnt_ada', display_name: 'Ada Lovelace', email: 'ada@example.test' },
      ],
      prefs: {
        workbench_task_tags: ['release'],
      },
    });

    await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <WorkbenchDrawer
              activeRoute="email"
              onClose={jest.fn()}
              apiClient={api.apiClient}
              now={() => new Date('2026-12-20T15:00:00Z')}
              timezone="UTC"
            />
            <ToastHost />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('workbench-stage-add-col_inbox')).toBeTruthy();
    });

    await fireEvent.press(screen.getByTestId('workbench-stage-add-col_inbox'));
    // Wait for contacts query to resolve so @Ada matches cnt_ada.
    await waitFor(() => {
      expect(api.getMock).toHaveBeenCalledWith('/api/v1/contacts', expect.anything());
    });

    const input = screen.getByTestId('workbench-inline-add-input-col_inbox');
    await fireEvent.changeText(input, 'Email @Ada about [[T-10]] with @nobody #ops tomorrow');

    // Live chips render parsed date, #ops tag, @Ada contact, and [[T-10]] link.
    const chipsContainer = screen.getByTestId('workbench-inline-add-chips-col_inbox');
    expect(chipsContainer).toBeTruthy();
    expect(screen.getByText('#ops')).toBeTruthy();
    expect(screen.getByText('@Ada Lovelace')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('workbench-inline-add-submit-col_inbox'));

    // POST /api/v1/tasks must carry ONLY user-typed tags (['ops'], NOT 'release'!), matched links, and unmatched @nobody preserved in title!
    await waitFor(() => {
      expect(api.postMock).toHaveBeenCalledWith(
        '/api/v1/tasks',
        expect.objectContaining({
          body: expect.objectContaining({
            title: 'Email about with @nobody',
            column_id: 'col_inbox',
            due_date: '2026-12-21',
            tags: ['ops'],
            links: [
              { kind: 'contact', target_id: 'cnt_ada' },
              { kind: 'task', target_id: 'tsk_ref_10' },
            ],
          }),
        }),
      );
    });

    // Because active #tag filter ['release'] hides the newly created '#ops' task, show calm toast via ToastHost!
    await waitFor(() => {
      expect(screen.getByTestId('toast-message')).toBeTruthy();
      expect(screen.getByText(/Hidden by active tag filter/)).toBeTruthy();
    });

    queryClient.clear();
  });

  it('queues offline Workbench filter changes locally and replays PATCH /api/v1/me/preferences automatically on reconnect (S7)', async () => {
    const initialMetrics = mockViewport(1024, 768);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    const api = createStatefulWorkbenchApi({
      tasks: [makeTask({ id: 'tsk_1', column_id: 'col_inbox', title: 'Alpha task' })],
      tags: [{ path: 'ops', count: 1 }],
    });
    // Pre-populate cached stages, tasks, and preferences so offline rendering works immediately.
    queryClient.setQueryData(PREFERENCES_QUERY_KEY, api.getPrefs());
    queryClient.setQueryData(['tasks', 'stages', 'UTC'], [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
      makeStage({ id: 'col_next', name: 'Next', role: undefined }),
    ]);
    queryClient.setQueryData(['tasks', 'list', 'all', 'UTC'], api.getTasks());

    const renderOfflineAware = (isOffline: boolean) => (
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <WorkbenchDrawer
              activeRoute="email"
              onClose={jest.fn()}
              apiClient={api.apiClient}
              isOffline={isOffline}
              now={() => new Date('2026-12-20T15:00:00Z')}
              timezone="UTC"
            />
            <ToastHost />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>
    );

    const view = await render(renderOfflineAware(true));

    await fireEvent.press(screen.getByTestId('workbench-tasks-filter-trigger'));
    await fireEvent.press(screen.getByTestId('workbench-filter-scope-today'));

    // While offline: no PATCH sent yet, calm notice explains it will sync when online.
    expect(api.patchMock).not.toHaveBeenCalled();
    expect(screen.getByText(/Saved locally — will sync when online/)).toBeTruthy();

    // Reconnect (isOffline: true -> false): pending filter patch replays automatically!
    await view.rerender(renderOfflineAware(false));
    await waitFor(() => {
      expect(api.patchMock).toHaveBeenCalledWith(
        '/api/v1/me/preferences',
        expect.objectContaining({
          body: { workbench_task_scope: 'today' },
        }),
      );
    });

    queryClient.clear();
  });

  it('uses removing-swipe collapse on Workbench Delete/Complete, restores row on server error, and supports offline Delete Undo via showOfflineDeleteToast', async () => {
    const initialMetrics = mockViewport(1024, 768);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const api = createStatefulWorkbenchApi({
      tasks: [
        makeTask({ id: 'tsk_fail', ref: 'T-30', column_id: 'col_inbox', title: 'Keep me on error' }),
      ],
    });
    api.deleteMock.mockImplementationOnce(
      async () => errorResponse(500, 'Delete failed') as never,
    );

    await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <WorkbenchDrawer
              activeRoute="email"
              onClose={jest.fn()}
              apiClient={api.apiClient}
              now={() => new Date('2026-12-20T15:00:00Z')}
              timezone="UTC"
            />
            <ToastHost />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('workbench-task-row-tsk_fail')).toBeTruthy();
    });

    // Measure row height so removing-swipe collapse runs both exit + height collapse phases.
    await fireEvent(screen.getByTestId('workbench-swipe-row-tsk_fail'), 'layout', {
      nativeEvent: { layout: { width: 320, height: 56 } },
    });

    // Full-swipe left Delete fails with 500 -> returns false -> SwipeableRow restores row + shows error toast!
    await simulateSwipePan('workbench-row-pan-tsk_fail', {
      beginX: 300,
      updates: [{ translationX: -280, velocityX: -500 }],
      end: { translationX: -280, velocityX: -500 },
    });

    await waitFor(() => {
      expect(screen.getByText('Delete failed')).toBeTruthy();
      expect(
        screen.getByTestId('toast-error-icon', { includeHiddenElements: true }),
      ).toBeTruthy();
      expect(screen.getByTestId('workbench-task-row-tsk_fail')).toBeTruthy();
    });
    // Row is restored (not stuck collapsed at height 0).
    const rowContainerStyle = StyleSheet.flatten(
      screen.getByTestId('workbench-swipe-row-tsk_fail').props.style,
    );
    expect(rowContainerStyle.height).not.toBe(0);

    await cleanup();
    resetToastStore();
    queryClient.clear();

    // Offline Delete -> unified `Moved "<title>" to Trash · Offline` + inline Undo cancels pending queue item!
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-wb-offline-del-'));
    const durableStore = await openDurableDatabase({
      dbPath: path.join(tempDir, 'durable.db'),
      driver: createNodeSqliteDriver(),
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

    const offlineQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const offlineTask = makeTask({
      id: 'tsk_off_del',
      ref: 'T-31',
      column_id: 'col_inbox',
      title: 'Offline removable',
    });
    offlineQueryClient.setQueryData(['tasks', 'stages', 'UTC'], [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
    ]);
    offlineQueryClient.setQueryData(['tasks', 'list', 'all', 'UTC'], [offlineTask]);

    try {
      await render(
        <QueryClientProvider client={offlineQueryClient}>
          <SafeAreaProvider initialMetrics={initialMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <WorkbenchDrawer
                activeRoute="email"
                onClose={jest.fn()}
                apiClient={null}
                queueEngine={queueEngine}
                stagingStore={stagingStore}
                isOffline
                now={() => new Date('2026-12-20T15:00:00Z')}
                timezone="UTC"
              />
              <ToastHost />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId('workbench-task-row-tsk_off_del')).toBeTruthy();
      });

      await simulateSwipePan('workbench-row-pan-tsk_off_del', {
        beginX: 300,
        updates: [{ translationX: -280, velocityX: -500 }],
        end: { translationX: -280, velocityX: -500 },
      });

      await waitFor(() => {
        expect(screen.getByLabelText('Moved "Offline removable" to Trash · Offline')).toBeTruthy();
        expect(screen.getByTestId('toast-action')).toBeTruthy();
      });
      expect((await queueEngine.refreshSnapshot()).items).toHaveLength(1);

      // Tap Undo -> cancels pending delete mutation and restores task cleanly!
      await fireEvent.press(screen.getByTestId('toast-action'));
      await waitFor(async () => {
        expect((await queueEngine.refreshSnapshot()).items).toHaveLength(0);
        expect(screen.getByTestId('workbench-task-row-tsk_off_del')).toBeTruthy();
      });
    } finally {
      await cleanup();
      resetToastStore();
      offlineQueryClient.clear();
      await queueEngine.stop();
      await durableStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Live tablet Workbench — Slice 3: AppShell responsive rules & 3 tablet Surface styles (Light & Dark)', () => {
  afterEach(async () => {
    await cleanup();
    resetToastStore();
    resetCalendarNavigationBus();
    resetLinkRouter();
    jest.restoreAllMocks();
  });

  it('auto-closes Workbench on navigating taps at 768–1023pt, stays open while using App underneath at >=1024pt, and hides/restores across <768pt narrowing WITHOUT closing an open Task sheet', async () => {
    const initialWindow = Dimensions.get('window');
    let currentWindow = { width: 820, height: 1180, scale: 2, fontScale: 1 };
    const setViewport = async (width: number, height: number) => {
      currentWindow = { width, height, scale: 2, fontScale: 1 };
      await act(async () => {
        Dimensions.set({ window: currentWindow, screen: currentWindow });
      });
    };
    await setViewport(820, 1180);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const inbox = makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' });
    const sampleTask = makeTask({
      id: 'tsk_resp_1',
      ref: 'T-77',
      column_id: 'col_inbox',
      title: 'Responsive Workbench Task',
    });
    const tz = resolveTimeZone(getDeviceTimeZone());
    queryClient.setQueryData(['tasks', 'stages', tz], [inbox]);
    queryClient.setQueryData(['tasks', 'list', 'all', tz], [sampleTask]);
    queryClient.setQueryData(PREFERENCES_QUERY_KEY, makePreferences({ calendar_timezone: tz }));

    registerOverlayDetailRenderer('task', ({ target }) => (
      <Text testID={`wb-overlay-task-${target.id}`}>{`Sheet:${target.id}`}</Text>
    ));

    const underlyingTaps = jest.fn();
    const navigatedRoutes: ShellRouteId[] = [];
    const onNavigate = jest.fn((route: ShellRouteId) => navigatedRoutes.push(route));

    const renderShellTree = (activeRoute: ShellRouteId = 'email') => (
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: currentWindow.width, height: currentWindow.height },
            insets: { top: 20, right: 0, bottom: 20, left: 0 },
          }}
        >
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <AppShell activeRoute={activeRoute} onNavigate={onNavigate}>
              <Pressable testID="underlying-app-action" onPress={underlyingTaps}>
                <Text>Underlying App Button</Text>
              </Pressable>
            </AppShell>
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>
    );

    const view = await render(renderShellTree());

    // 1. At 820pt (768–1023pt): tapping a Mini Calendar day switches to Calendar AND auto-closes Workbench.
    await fireEvent.press(screen.getByTestId('shell-workbench-toggle'));
    expect(screen.getByTestId('workbench-drawer')).toBeTruthy();

    const calDayBtn = screen.getAllByTestId(/^workbench-cal-day-/)[10]!;
    await fireEvent.press(calDayBtn);
    expect(onNavigate).toHaveBeenCalledWith('calendar');
    expect(screen.queryByTestId('workbench-drawer')).toBeNull();

    // Still at 820pt: reopening Workbench and tapping a Task opens Task sheet AND auto-closes Workbench.
    await fireEvent.press(screen.getByTestId('shell-workbench-toggle'));
    expect(screen.getByTestId('workbench-drawer')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('workbench-task-row-tsk_resp_1'));
    expect(screen.queryByTestId('workbench-drawer')).toBeNull();
    expect(screen.getByTestId('wb-overlay-task-T-77')).toBeTruthy();

    // Close the Task overlay before testing >= 1024pt.
    await fireEvent.press(screen.getByTestId('overlay-detail-close-button'));
    expect(screen.queryByTestId('wb-overlay-task-T-77')).toBeNull();

    // 2. Widen to 1024pt (>= 1024pt): Workbench stays open while using underlying App AND on navigating taps!
    await setViewport(1024, 768);
    await view.rerender(renderShellTree());

    await fireEvent.press(screen.getByTestId('shell-workbench-toggle'));
    expect(screen.getByTestId('workbench-drawer')).toBeTruthy();

    // Interact with the App underneath while Workbench stays open.
    await fireEvent.press(screen.getByTestId('underlying-app-action'));
    expect(underlyingTaps).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('workbench-drawer')).toBeTruthy();

    // Tap Task row at 1024pt -> opens Task sheet in OverlayDetailHost while Workbench stays open!
    await fireEvent.press(screen.getByTestId('workbench-task-row-tsk_resp_1'));
    expect(screen.getByTestId('wb-overlay-task-T-77')).toBeTruthy();
    expect(
      screen.getByTestId('workbench-drawer', { includeHiddenElements: true }),
    ).toBeTruthy();

    // 3. Narrow below 768pt (640x900): hides Workbench while remembering its open state, WITHOUT closing the open Task sheet!
    await setViewport(640, 900);
    await view.rerender(renderShellTree());

    expect(
      screen.queryByTestId('workbench-drawer', { includeHiddenElements: true }),
    ).toBeNull();
    expect(screen.getByTestId('wb-overlay-task-T-77')).toBeTruthy();
    expect(screen.getByTestId('overlay-detail-phone-screen')).toBeTruthy();

    // 4. Widen back >= 768pt (1024x768): Workbench automatically restores open AND the Task sheet is still open!
    await setViewport(1024, 768);
    await view.rerender(renderShellTree());

    expect(
      screen.getByTestId('workbench-drawer', { includeHiddenElements: true }),
    ).toBeTruthy();
    expect(screen.getByTestId('wb-overlay-task-T-77')).toBeTruthy();
    expect(screen.getByTestId('overlay-detail-tablet-sheet')).toBeTruthy();

    await act(async () => {
      Dimensions.set({ window: initialWindow, screen: initialWindow });
    });
    queryClient.clear();
  });

  it('tapping a Mini Calendar day while already on Calendar jumps to that date WITHOUT firing calendar reselectBus (B1), and Navigation Rail App navigation auto-closes Workbench at 834pt while staying open at 1024pt (S6)', async () => {
    const initialWindow = Dimensions.get('window');
    let currentWindow = { width: 834, height: 1112, scale: 2, fontScale: 1 };
    const setViewport = async (width: number, height: number) => {
      currentWindow = { width, height, scale: 2, fontScale: 1 };
      await act(async () => {
        Dimensions.set({ window: currentWindow, screen: currentWindow });
      });
    };
    await setViewport(834, 1112);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const tz = resolveTimeZone(getDeviceTimeZone());
    queryClient.setQueryData(['tasks', 'stages', tz], [
      makeStage({ id: 'col_inbox', name: 'Inbox', role: 'inbox' }),
    ]);
    queryClient.setQueryData(['tasks', 'list', 'all', tz], []);
    queryClient.setQueryData(PREFERENCES_QUERY_KEY, makePreferences({ calendar_timezone: tz }));

    const calendarReselectSpy = jest.fn();
    function CalendarReselectProbe() {
      useShellRouteReselect('calendar', calendarReselectSpy);
      return <View testID="calendar-reselect-probe" />;
    }

    const navEvents: CalendarNavigationRequest[] = [];
    const unsubCal = subscribeCalendarNavigationRequests((req) => navEvents.push(req));
    const onNavigate = jest.fn();

    const renderShell = (activeRoute: ShellRouteId) => (
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: currentWindow.width, height: currentWindow.height },
            insets: { top: 20, right: 0, bottom: 20, left: 0 },
          }}
        >
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <AppShell activeRoute={activeRoute} onNavigate={onNavigate}>
              <CalendarReselectProbe />
            </AppShell>
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>
    );

    const view = await render(renderShell('calendar'));

    // B1: Open Workbench while already on Calendar at 834pt, then tap a Mini Calendar day.
    await fireEvent.press(screen.getByTestId('shell-workbench-toggle'));
    expect(screen.getByTestId('workbench-drawer')).toBeTruthy();

    const targetDayBtn = screen.getAllByTestId(/^workbench-cal-day-/)[15]!;
    const targetDate = String(targetDayBtn.props.testID).replace('workbench-cal-day-', '');
    await fireEvent.press(targetDayBtn);

    // Must publish jumpCalendarToDate, auto-close Workbench at 834pt, and NEVER fire calendar reselectBus or onNavigate('calendar')!
    expect(navEvents).toEqual([
      expect.objectContaining({
        date: targetDate,
        source: 'workbench-mini-calendar',
      }),
    ]);
    expect(calendarReselectSpy).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
    expect(screen.queryByTestId('workbench-drawer')).toBeNull();

    // S6 at 834pt (768–1023pt): reopen Workbench via ShellHeader (never NavigationRail), then tap another App in NavigationRail -> auto-closes Workbench!
    expect(screen.queryByTestId('rail-workbench-toggle')).toBeNull();
    expect(screen.queryByTestId('rail-settings-button')).toBeNull();
    await fireEvent.press(screen.getByTestId('shell-workbench-toggle'));
    expect(screen.getByTestId('workbench-drawer')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('nav-rail-email'));
    expect(onNavigate).toHaveBeenCalledWith('email');
    expect(screen.queryByTestId('workbench-drawer')).toBeNull();

    // S6 at 1024pt (>= 1024pt): open Workbench via ShellHeader (never NavigationRail), then tap another App in NavigationRail -> Workbench STAYS open!
    await setViewport(1024, 768);
    await view.rerender(renderShell('email'));

    expect(screen.queryByTestId('rail-workbench-toggle')).toBeNull();
    expect(screen.queryByTestId('rail-settings-button')).toBeNull();
    await fireEvent.press(screen.getByTestId('shell-workbench-toggle'));
    expect(screen.getByTestId('workbench-drawer')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('nav-rail-contacts'));
    expect(onNavigate).toHaveBeenCalledWith('contacts');
    expect(screen.getByTestId('workbench-drawer')).toBeTruthy();

    unsubCal();
    await act(async () => {
      Dimensions.set({ window: initialWindow, screen: initialWindow });
    });
    queryClient.clear();
  });

  it('never renders Workbench on phones (upright or sideways with shortSide < 600pt)', async () => {
    for (const vp of [
      { width: 390, height: 844 },
      { width: 844, height: 390 },
    ]) {
      const initialMetrics = mockViewport(vp.width, vp.height);
      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <AppShell activeRoute="email" onNavigate={jest.fn()}>
              <View />
            </AppShell>
          </ThemeProvider>
        </SafeAreaProvider>,
      );
      expect(screen.queryByTestId('shell-workbench-toggle')).toBeNull();
      expect(screen.queryByTestId('rail-workbench-toggle')).toBeNull();
      expect(screen.queryByTestId('workbench-drawer')).toBeNull();
      await view.unmount();
      jest.restoreAllMocks();
    }
  });

  it.each<{ mode: ResolvedColorMode }>([
    { mode: 'light' },
    { mode: 'dark' },
  ])(
    'renders unpinned floating card framing (12pt margins, 10pt radius, hairline border, drop shadow) and pinned flush Flat Architectural framing in $mode mode',
    async ({ mode }) => {
      const initialMetrics = mockViewport(1024, 768);
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });
      const expectedTokens = getPaletteTokens('graphite', mode).colors;

      const api = createStatefulWorkbenchApi({
        tasks: [
          makeTask({ id: 'tsk_s1', column_id: 'col_inbox', title: 'Style check 1' }),
          makeTask({ id: 'tsk_s2', column_id: 'col_inbox', title: 'Style check 2' }),
        ],
      });

      const renderDrawer = (docked: boolean) => (
        <QueryClientProvider client={queryClient}>
          <SafeAreaProvider initialMetrics={initialMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode={mode}>
              <WorkbenchDrawer
                activeRoute="email"
                docked={docked}
                pinned={docked}
                onClose={jest.fn()}
                apiClient={api.apiClient}
                now={() => new Date('2026-12-20T15:00:00Z')}
                timezone="UTC"
              />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>
      );

      const view = await render(renderDrawer(false));

      await waitFor(() => {
        expect(screen.getByTestId('workbench-task-row-tsk_s1')).toBeTruthy();
      });

      // Unpinned floating card: equal 12pt top/right/bottom margins, 10pt radius, hairline border, drop shadow.
      const floatingStyle = StyleSheet.flatten(screen.getByTestId('workbench-drawer').props.style);
      const calStyle = StyleSheet.flatten(
        screen.getByTestId('workbench-micro-calendar').props.style,
      );
      const rowStyle = StyleSheet.flatten(
        screen.getByTestId('workbench-task-row-tsk_s1').props.style,
      );

      expect(floatingStyle.backgroundColor).toBe(expectedTokens.bgSidebar);
      expect(floatingStyle.top).toBe(12);
      expect(floatingStyle.right).toBe(12);
      expect(floatingStyle.bottom).toBe(12);
      expect(floatingStyle.borderRadius).toBe(10);
      expect(floatingStyle.borderWidth).toBe(1);
      expect(floatingStyle.borderColor).toBe(expectedTokens.borderHairline);
      expect(floatingStyle.shadowOpacity).toBeGreaterThan(0);
      expect(floatingStyle.elevation).toBeGreaterThan(0);
      expect(calStyle.backgroundColor).toBe(expectedTokens.bgSidebar);
      expect(rowStyle.backgroundColor).toBe(expectedTokens.bgCanvas);
      expect(rowStyle.borderRadius).toBe(0);
      expect(rowStyle.borderBottomWidth).toBe(1);

      // Pinned docked: flush full-height Flat Architectural (0 margin, 0 radius, 1px left divider).
      await view.rerender(renderDrawer(true));
      const pinnedStyle = StyleSheet.flatten(screen.getByTestId('workbench-drawer').props.style);
      expect(pinnedStyle.position).toBe('relative');
      expect(pinnedStyle.top).toBeUndefined();
      expect(pinnedStyle.right).toBeUndefined();
      expect(pinnedStyle.bottom).toBeUndefined();
      expect(pinnedStyle.marginRight).toBeUndefined();
      expect(pinnedStyle.borderRadius).toBe(0);
      expect(pinnedStyle.borderLeftWidth).toBe(1);
      expect(pinnedStyle.borderLeftColor).toBe(expectedTokens.borderStrong);

      queryClient.clear();
    },
  );
});
