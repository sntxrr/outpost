import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import React from 'react';
import { Dimensions, StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '../auth/capabilities';
import type { AuthSessionState, ForegroundAppState } from '../core/contracts';
import { openDurableDatabase, type DurableStore } from '../storage/durable-db';
import {
  createDurableDriveStagingStore,
} from '../storage/durable-drive-staging';
import {
  createDurableWave2StagingStore,
  type DurableWave2StagingStore,
} from '../storage/durable-wave2-staging';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import type { SyncClock, SyncTimerHandle } from '../sync/types';
import {
  ThemeProvider,
  getPaletteTokens,
  type ResolvedColorMode,
} from '../theme';
import {
  CALENDAR_QUEUE_ERROR_CODES,
  enqueueCalendarEventPatch,
  enqueueCalendarEventResponse,
  registerCalendarReplayRules,
} from './calendar-replay-rules';
import {
  enqueueDriveFileEdit,
  registerDriveReplayRules,
} from './drive-replay-rules';
import { createPendingChangesEngine, type PendingChangesEngine } from './engine';
import { MAIL_PENDING_ACTIONS, MAIL_QUEUE_ERROR_CODES } from './mail-replay-rules';
import { PendingCalendarConfirmPrompt } from './PendingCalendarConfirmPrompt';
import { createPendingChangesRegistry } from './registry';
import { SyncIssuesSheet } from './SyncIssuesSheet';
import {
  TASK_PENDING_ACTIONS,
  TASK_QUEUE_ERROR_CODES,
  enqueueTaskComplete,
  enqueueTaskDescriptionUpdate,
  enqueueTaskScalarPatch,
  registerTaskReplayRules,
} from './tasks-replay-rules';
import type { PendingChangesRegistry, QueueAuthSession } from './types';

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => true),
}));

function mockViewport(width: number, height: number) {
  const dim = { width, height, scale: 2, fontScale: 1 };
  jest.spyOn(Dimensions, 'get').mockImplementation(() => dim);
  return {
    frame: { x: 0, y: 0, width, height },
    insets: { top: 47, left: 0, right: 0, bottom: 34 },
  };
}

function createManualClock(initialMs = Date.parse('2026-12-20T09:00:00.000Z')) {
  let currentMs = initialMs;
  let nextId = 1;
  const timers = new Map<number, { runAt: number; callback: () => void }>();

  const clock: SyncClock = {
    now: () => currentMs,
    nowIso: () => new Date(currentMs).toISOString(),
    setTimeout: (callback, delayMs) => {
      const id = nextId++;
      timers.set(id, { runAt: currentMs + Math.max(0, delayMs), callback });
      return id as unknown as SyncTimerHandle;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as unknown as number);
    },
  };

  return {
    clock,
    advanceMs(ms: number) {
      currentMs += ms;
    },
  };
}

function createAuthSession(
  capabilities: readonly string[] = [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY],
): QueueAuthSession {
  const state: AuthSessionState = {
    status: 'signed_in',
    instanceUrl: 'https://outpost.example.test',
    familyId: 'oaf_sync_issues_ui',
    userId: 'usr_1',
    protocolStatus: 'compatible',
    capabilities,
  };

  return {
    get state() {
      return state;
    },
    getAccessToken: async () => 'at_valid',
    refreshSession: async () => ({
      status: 'ok',
      accessToken: 'at_valid',
      accessExpiresAt: '2026-12-20T10:00:00.000Z',
    }),
    signOut: async () => undefined,
  };
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': status >= 400 ? 'application/problem+json' : 'application/json',
      ...extraHeaders,
    },
  });
}

interface TestHarness {
  readonly tempDir: string;
  readonly durableStore: DurableStore;
  readonly stagingStore: DurableWave2StagingStore;
  readonly registry: PendingChangesRegistry;
  readonly engine: PendingChangesEngine;
  readonly requests: { url: string; method: string; body: unknown }[];
  advanceMs: (ms: number) => void;
  setAppState: (next: ForegroundAppState) => void;
  getAppState: () => ForegroundAppState;
  setFetchHandler: (handler: (url: string, init?: RequestInit) => Promise<Response>) => void;
  cleanup: () => Promise<void>;
}

async function createTestHarness(options?: {
  readonly initialAppState?: ForegroundAppState;
  readonly capabilities?: readonly string[];
  readonly autoStart?: boolean;
}): Promise<TestHarness> {
  const { clock, advanceMs } = createManualClock();
  const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-sync-issues-ui-'));
  const durableStore = await openDurableDatabase({
    dbPath: path.join(tempDir, 'durable.db'),
    driver: createNodeSqliteDriver(),
    now: () => clock.nowIso(),
  });
  const stagingStore = createDurableWave2StagingStore({
    durableStore,
    now: () => clock.nowIso(),
  });
  const registry = createPendingChangesRegistry();
  let appState: ForegroundAppState = options?.initialAppState ?? 'foreground';
  const capabilities = options?.capabilities ?? [
    MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY,
  ];
  const requests: { url: string; method: string; body: unknown }[] = [];

  let fetchHandler: (url: string, init?: RequestInit) => Promise<Response> = async () =>
    jsonResponse({ id: 'evt_1', etag: '"etag-2"' }, 200, { ETag: '"etag-2"' });

  registerCalendarReplayRules(registry, {
    stagingStore,
    getCapabilities: () => capabilities,
    getAppState: () => appState,
  });
  registerTaskReplayRules(registry, {
    durableStore,
    stagingStore,
  });

  const engine = createPendingChangesEngine({
    instanceUrl: 'https://outpost.example.test',
    durableStore,
    registry,
    authSession: createAuthSession(capabilities),
    clock,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      let parsedBody: unknown = undefined;
      if (typeof init?.body === 'string' && init.body.length > 0) {
        try {
          parsedBody = JSON.parse(init.body);
        } catch {
          parsedBody = init.body;
        }
      }
      requests.push({ url, method, body: parsedBody });
      return fetchHandler(url, init);
    }) as typeof fetch,
  });
  if (options?.autoStart !== false) {
    await engine.start();
  }

  return {
    tempDir,
    durableStore,
    stagingStore,
    registry,
    engine,
    requests,
    advanceMs,
    setAppState: (next) => {
      appState = next;
    },
    getAppState: () => appState,
    setFetchHandler: (handler) => {
      fetchHandler = handler;
    },
    cleanup: async () => {
      await engine.stop();
      await durableStore.close();
      await rm(tempDir, { recursive: true, force: true });
    },
  };
}

describe('PendingCalendarConfirmPrompt', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('surfaces "Send updated invitations?" on online foreground reconnect and handles Send updates, Review, Discard (no send), and local Save without emailing', async () => {
    const harness = await createTestHarness({ initialAppState: 'foreground' });
    try {
      const metrics = mockViewport(390, 844);

      // Enqueue a local-calendar attendee-notifying edit -> flushes into waiting_user without hitting network.
      const held = await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_standup',
        ifMatch: '"etag-1"',
        isRecurring: false,
        hasExternalAttendees: true,
        notifyAttendees: true,
        isSyncedCalendar: false,
        sendInvitationsFrom: 'sid_maya',
        displayLabel: 'Design sync',
        patch: { start: '2026-12-21T16:00:00Z' },
      });
      await harness.engine.flush();
      expect(harness.requests).toHaveLength(0);
      expect(
        harness.engine.getSnapshot().items.find((i) => i.id === held.id)?.lastErrorCode,
      ).toBe(CALENDAR_QUEUE_ERROR_CODES.ATTENDEE_NOTIFY_REQUIRES_FOREGROUND_CONFIRMATION);

      const onReview = jest.fn();

      // Hidden when offline or backgrounded.
      const view = await render(
        <SafeAreaProvider initialMetrics={metrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <PendingCalendarConfirmPrompt
              engine={harness.engine}
              isOnline={false}
              appState="foreground"
              onReview={onReview}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );
      expect(screen.queryByText('Send updated invitations?')).toBeNull();

      await view.rerender(
        <SafeAreaProvider initialMetrics={metrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <PendingCalendarConfirmPrompt
              engine={harness.engine}
              isOnline
              appState="background"
              onReview={onReview}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );
      expect(screen.queryByText('Send updated invitations?')).toBeNull();

      // Online + foreground -> surfaces "Send updated invitations?" with all local-calendar controls.
      await view.rerender(
        <SafeAreaProvider initialMetrics={metrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <PendingCalendarConfirmPrompt
              engine={harness.engine}
              isOnline
              appState="foreground"
              onReview={onReview}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      expect(screen.getByText('Send updated invitations?')).toBeTruthy();
      expect(screen.getByText(/Design sync/i)).toBeTruthy();
      expect(screen.getByTestId('calendar-confirm-send-updates')).toBeTruthy();
      expect(screen.getByTestId('calendar-confirm-save-without-emailing')).toBeTruthy();
      expect(screen.getByTestId('calendar-confirm-review')).toBeTruthy();
      expect(screen.getByTestId('calendar-confirm-discard')).toBeTruthy();

      // Review invokes callback without sending or discarding.
      await fireEvent.press(screen.getByTestId('calendar-confirm-review'));
      expect(onReview).toHaveBeenCalledTimes(1);
      expect(onReview.mock.calls[0]?.[0]?.id).toBe(held.id);
      expect(harness.requests).toHaveLength(0);

      // Discard cancels cleanly without sending any request.
      await fireEvent.press(screen.getByTestId('calendar-confirm-discard'));
      await waitFor(() => {
        expect(harness.engine.getSnapshot().items).toHaveLength(0);
      });
      expect(harness.requests).toHaveLength(0);

      // Enqueue another local edit and confirm via "Send updates" -> sends PATCH with send_invitations_from!
      await act(async () => {
        await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
          serverEventId: 'evt_send_me',
          ifMatch: '"etag-1"',
          isRecurring: false,
          hasExternalAttendees: true,
          notifyAttendees: true,
          isSyncedCalendar: false,
          sendInvitationsFrom: 'sid_maya',
          displayLabel: 'Quarterly review',
          patch: { summary: 'Quarterly review (moved)' },
        });
        await harness.engine.flush();
      });
      expect(harness.requests).toHaveLength(0);

      await waitFor(() => {
        expect(screen.getByText(/Quarterly review/i)).toBeTruthy();
      });

      await fireEvent.press(screen.getByTestId('calendar-confirm-send-updates'));
      await waitFor(() => {
        expect(harness.requests.length).toBeGreaterThanOrEqual(1);
      });
      expect(harness.requests[0]?.method).toBe('PATCH');
      expect(harness.requests[0]?.url).toContain('send_invitations_from=sid_maya');
    } finally {
      await harness.cleanup();
    }
  });

  it('NEVER offers "Save without emailing" for a synced calendar event and allows local "Save without emailing"', async () => {
    const harness = await createTestHarness({ initialAppState: 'foreground' });
    try {
      const metrics = mockViewport(1024, 768);

      // Synced calendar event with external guests.
      await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_synced',
        ifMatch: '"etag-1"',
        isRecurring: false,
        hasExternalAttendees: true,
        isSyncedCalendar: true,
        displayLabel: 'Synced client call',
        patch: { summary: 'Synced client call (updated)' },
      });
      await harness.engine.flush();

      await render(
        <SafeAreaProvider initialMetrics={metrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <PendingCalendarConfirmPrompt
              engine={harness.engine}
              isOnline
              appState="foreground"
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      expect(screen.getByText('Send updated invitations?')).toBeTruthy();
      expect(screen.queryByTestId('calendar-confirm-save-without-emailing')).toBeNull();
      expect(screen.getByText(/synced calendar/i)).toBeTruthy();

      // Discard the synced item cleanly.
      await fireEvent.press(screen.getByTestId('calendar-confirm-discard'));
      await waitFor(() => {
        expect(harness.engine.getSnapshot().items).toHaveLength(0);
      });
      expect(harness.requests).toHaveLength(0);

      // Now enqueue a LOCAL calendar edit -> "Save without emailing" appears and saves without send_invitations_from.
      await act(async () => {
        await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
          serverEventId: 'evt_local_silent',
          ifMatch: '"etag-1"',
          isRecurring: false,
          hasExternalAttendees: true,
          notifyAttendees: true,
          isSyncedCalendar: false,
          sendInvitationsFrom: 'sid_maya',
          displayLabel: 'Local team lunch',
          patch: { location: 'Cafe 2' },
        });
        await harness.engine.flush();
      });

      await waitFor(() => {
        expect(screen.getByTestId('calendar-confirm-save-without-emailing')).toBeTruthy();
      });

      await fireEvent.press(screen.getByTestId('calendar-confirm-save-without-emailing'));
      await waitFor(() => {
        expect(harness.requests.length).toBeGreaterThanOrEqual(1);
      });
      expect(harness.requests[0]?.method).toBe('PATCH');
      expect(harness.requests[0]?.url).not.toContain('send_invitations_from');
    } finally {
      await harness.cleanup();
    }
  });

  it.each<{ mode: ResolvedColorMode }>([
    { mode: 'light' },
    { mode: 'dark' },
  ])(
    'renders Flat Architectural tablet dialog vs Phone sheet ($mode)',
    async ({ mode }) => {
      const harness = await createTestHarness({ initialAppState: 'foreground' });
      try {
        await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
          serverEventId: 'evt_style',
          ifMatch: '"etag-1"',
          isRecurring: false,
          hasExternalAttendees: true,
          notifyAttendees: true,
          isSyncedCalendar: false,
          displayLabel: 'Surface check',
          patch: { summary: 'Surface check v2' },
        });
        await harness.engine.flush();

        const tabletMetrics = mockViewport(1024, 768);
        const tokens = getPaletteTokens('graphite', mode).colors;

        const tabletView = await render(
          <SafeAreaProvider initialMetrics={tabletMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode={mode}>
              <PendingCalendarConfirmPrompt
                engine={harness.engine}
                isOnline
                appState="foreground"
              />
            </ThemeProvider>
          </SafeAreaProvider>,
        );

        const tabletDialog = screen.getByTestId('calendar-confirm-dialog');
        const tabletStyle = StyleSheet.flatten(tabletDialog.props.style);
        expect(tabletStyle.borderRadius).toBe(0);
        expect(tabletStyle.backgroundColor).toBe(tokens.bgCanvas);
        expect(tabletStyle.borderColor).toBe(tokens.borderStrong);
        await tabletView.unmount();

        const phoneMetrics = mockViewport(390, 844);
        const phoneView = await render(
          <SafeAreaProvider initialMetrics={phoneMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode={mode}>
              <PendingCalendarConfirmPrompt
                engine={harness.engine}
                isOnline
                appState="foreground"
              />
            </ThemeProvider>
          </SafeAreaProvider>,
        );

        const phoneSheet = screen.getByTestId('calendar-confirm-phone-sheet');
        const phoneStyle = StyleSheet.flatten(phoneSheet.props.style);
        expect(phoneStyle.borderTopLeftRadius).toBe(16);
        expect(phoneStyle.borderTopRightRadius).toBe(16);
        expect(phoneStyle.borderBottomLeftRadius).toBe(0);
        expect(phoneStyle.backgroundColor).toBe(tokens.bgCanvas);
        await phoneView.unmount();
      } finally {
        await harness.cleanup();
      }
    },
  );
});

describe('SyncIssuesSheet', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    (Clipboard.setStringAsync as jest.Mock).mockClear();
  });

  it('resolves parked 404 Task content edits via Save as new and Discard without blocking unrelated items', async () => {
    const harness = await createTestHarness();
    try {
      const metrics = mockViewport(390, 844);

      // Server returns 404 for both deleted tasks; returns 201 for newly created task.
      harness.setFetchHandler(async (url, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'PATCH' && url.includes('/api/v1/tasks/tsk_deleted_')) {
          return jsonResponse(
            { type: 'about:blank', title: 'Not Found', status: 404, code: 'not_found', detail: 'Task not found' },
            404,
          );
        }
        if (method === 'POST' && url.endsWith('/api/v1/tasks')) {
          return jsonResponse(
            { id: 'tsk_recreated_1', title: 'Ship launch checklist', etag: '"etag-new-1"' },
            201,
            { ETag: '"etag-new-1"' },
          );
        }
        return jsonResponse({ id: 'tsk_ok', etag: '"etag-ok"' }, 200, { ETag: '"etag-ok"' });
      });

      const first404 = await enqueueTaskScalarPatch(harness.engine, harness.stagingStore, {
        serverTaskId: 'tsk_deleted_1',
        ifMatch: '"etag-1"',
        displayLabel: 'Update "Ship launch checklist"',
        patch: { title: 'Ship launch checklist', priority: 'high' },
      });
      const second404 = await enqueueTaskScalarPatch(harness.engine, harness.stagingStore, {
        serverTaskId: 'tsk_deleted_2',
        ifMatch: '"etag-1"',
        displayLabel: 'Update "Old errand"',
        patch: { title: 'Old errand' },
      });
      await harness.engine.flush();

      expect(harness.engine.getSnapshot().counts.failed).toBe(2);

      // Insert an unrelated pending item directly into durableStore (simulating another item still syncing).
      await harness.durableStore.enqueuePendingChange({
        id: 'chg_healthy_pending',
        itemKey: 'task:tsk_healthy',
        entityType: 'task',
        entityId: 'tsk_healthy',
        action: TASK_PENDING_ACTIONS.TASK_PATCH,
        payload: { serverTaskId: 'tsk_healthy', patch: { priority: 'low' } },
        idempotencyKey: '11111111-1111-4111-8111-111111111111',
        displayLabel: 'Healthy edit',
      });
      await harness.engine.refreshSnapshot();

      await render(
        <SafeAreaProvider initialMetrics={metrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <SyncIssuesSheet
              visible
              onClose={jest.fn()}
              engine={harness.engine}
              stagingStore={harness.stagingStore}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      // Non-blocking status shows unrelated pending change is unaffected.
      expect(screen.getByTestId('sync-issues-non-blocking-status')).toBeTruthy();
      expect(screen.getByText(/1 other change continues syncing normally/i)).toBeTruthy();

      // Both 404 items show Save as new + Discard.
      expect(screen.getByTestId(`sync-issue-save-as-new-${first404.id}`)).toBeTruthy();
      expect(screen.getByTestId(`sync-issue-discard-${second404.id}`)).toBeTruthy();

      // Tap Save as new on first 404 -> creates fresh task via POST /api/v1/tasks and removes 404 item.
      const beforeCount = harness.requests.length;
      await fireEvent.press(screen.getByTestId(`sync-issue-save-as-new-${first404.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === first404.id),
        ).toBeUndefined();
      });
      const postCalls = harness.requests
        .slice(beforeCount)
        .filter((r) => r.method === 'POST' && r.url.endsWith('/api/v1/tasks'));
      expect(postCalls.length).toBeGreaterThanOrEqual(1);
      expect((postCalls[0]?.body as Record<string, unknown>)?.title).toBe('Ship launch checklist');
      expect((postCalls[0]?.body as Record<string, unknown>)?.priority).toBe('high');

      // Tap Discard on second 404 -> removes cleanly with no extra POST.
      const beforeDiscardCount = harness.requests.length;
      await fireEvent.press(screen.getByTestId(`sync-issue-discard-${second404.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === second404.id),
        ).toBeUndefined();
      });
      expect(
        harness.requests
          .slice(beforeDiscardCount)
          .filter((r) => r.url.includes('tsk_deleted_2')),
      ).toHaveLength(0);
    } finally {
      await harness.cleanup();
    }
  });

  it('renders 412 Task Markdown description conflicts with both versions and resolves via Copy unsaved text, Reload latest, and Overwrite', async () => {
    const harness = await createTestHarness();
    try {
      const metrics = mockViewport(1024, 768);

      // Simulate 412 conflict on first description PATCH, returning latest server version on GET.
      let acceptOverwrite = false;
      harness.setFetchHandler(async (url, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'PATCH' && !acceptOverwrite) {
          return jsonResponse(
            { type: 'about:blank', title: 'Precondition Failed', status: 412, code: 'etag_mismatch' },
            412,
          );
        }
        if (method === 'GET' && url.includes('/api/v1/tasks/tsk_desc_1')) {
          return jsonResponse(
            {
              id: 'tsk_desc_1',
              title: 'Draft roadmap',
              description: 'Server edited roadmap bullet A',
              etag: '"etag-server-2"',
            },
            200,
            { ETag: '"etag-server-2"' },
          );
        }
        if (method === 'GET' && url.includes('/api/v1/tasks/tsk_desc_2')) {
          return jsonResponse(
            {
              id: 'tsk_desc_2',
              title: 'Architecture notes',
              description: 'Server architecture notes v2',
              etag: '"etag-server-b2"',
            },
            200,
            { ETag: '"etag-server-b2"' },
          );
        }
        return jsonResponse(
          {
            id: 'tsk_desc_2',
            title: 'Architecture notes',
            description: 'My offline architecture notes',
            etag: '"etag-server-b3"',
          },
          200,
          { ETag: '"etag-server-b3"' },
        );
      });

      const conflictReload = await enqueueTaskDescriptionUpdate(
        harness.engine,
        harness.stagingStore,
        {
          serverTaskId: 'tsk_desc_1',
          ifMatch: '"etag-1"',
          baseDescription: 'Initial roadmap',
          description: 'My offline roadmap paragraphs',
          displayLabel: 'Draft roadmap',
        },
      );
      const conflictOverwrite = await enqueueTaskDescriptionUpdate(
        harness.engine,
        harness.stagingStore,
        {
          serverTaskId: 'tsk_desc_2',
          ifMatch: '"etag-b1"',
          baseDescription: 'Initial notes',
          description: 'My offline architecture notes',
          displayLabel: 'Architecture notes',
        },
      );
      await harness.engine.flush();

      expect(
        harness.engine.getSnapshot().items.find((i) => i.id === conflictReload.id)?.lastErrorCode,
      ).toBe(TASK_QUEUE_ERROR_CODES.DESCRIPTION_CONFLICT);

      const onTaskDescriptionReloaded = jest.fn();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { gcTime: 0, retry: false } },
      });
      const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
      await render(
        <QueryClientProvider client={queryClient}>
          <SafeAreaProvider initialMetrics={metrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <SyncIssuesSheet
                visible
                onClose={jest.fn()}
                engine={harness.engine}
                stagingStore={harness.stagingStore}
                onTaskDescriptionReloaded={onTaskDescriptionReloaded}
              />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      // Both versions are displayed for the conflict.
      await waitFor(() => {
        expect(screen.getByText('My offline roadmap paragraphs')).toBeTruthy();
        expect(screen.getByText('Server edited roadmap bullet A')).toBeTruthy();
      });

      // Copy unsaved text copies local prose WITHOUT discarding or modifying conflict.
      await fireEvent.press(screen.getByTestId(`sync-issue-copy-unsaved-${conflictReload.id}`));
      await waitFor(() => {
        expect(Clipboard.setStringAsync).toHaveBeenCalledWith('My offline roadmap paragraphs');
      });
      expect(
        await harness.stagingStore.getTaskDescriptionConflictByPendingChangeId(conflictReload.id),
      ).not.toBeNull();

      // Reload latest discards the conflicting pending change & deletes snapshot & invalidates ['tasks'].
      await fireEvent.press(screen.getByTestId(`sync-issue-reload-latest-${conflictReload.id}`));
      await waitFor(() => {
        expect(onTaskDescriptionReloaded).toHaveBeenCalledWith(
          expect.objectContaining({
            taskId: 'tsk_desc_1',
            serverDescription: 'Server edited roadmap bullet A',
          }),
        );
      });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks'] });
      expect(
        await harness.stagingStore.getTaskDescriptionConflictByPendingChangeId(conflictReload.id),
      ).toBeNull();

      // Overwrite on the second conflict sends PATCH with local description & reviewed server ETag & invalidates ['tasks'].
      invalidateSpy.mockClear();
      acceptOverwrite = true;
      const beforeOverwrite = harness.requests.length;
      await fireEvent.press(screen.getByTestId(`sync-issue-overwrite-${conflictOverwrite.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === conflictOverwrite.id),
        ).toBeUndefined();
      });
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['tasks'] });
      const patchCalls = harness.requests
        .slice(beforeOverwrite)
        .filter((r) => r.method === 'PATCH' && r.url.includes('/api/v1/tasks/tsk_desc_2'));
      expect(patchCalls.length).toBeGreaterThanOrEqual(1);
      expect((patchCalls[0]?.body as Record<string, unknown>)?.description).toBe(
        'My offline architecture notes',
      );
      queryClient.clear();
    } finally {
      await harness.cleanup();
    }
  });

  it('handles ambiguous recurring completion conflict (Complete anyway & Discard) and capability-missing Calendar RSVP notices', async () => {
    const harness = await createTestHarness({ capabilities: [], autoStart: false });
    try {
      const metrics = mockViewport(390, 844);

      // Simulate recurring completion 412 with ambiguous server state (past 24h window + missing completion metadata).
      let allowComplete = false;
      harness.setFetchHandler(async (url, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'POST' && url.includes('/complete')) {
          if (!allowComplete) {
            return jsonResponse(
              { type: 'about:blank', title: 'Precondition Failed', status: 412, code: 'etag_mismatch' },
              412,
            );
          }
          return jsonResponse({ id: 'tsk_rec_1', status: 'open', etag: '"etag-rec-3"' }, 200, {
            ETag: '"etag-rec-3"',
          });
        }
        if (method === 'GET' && url.includes('/api/v1/tasks/tsk_rec_1')) {
          // Server omitted completion metadata -> triggers task_recurring_completion_ambiguous!
          return jsonResponse({ id: 'tsk_rec_1', title: 'Weekly water plants', etag: '"etag-rec-2"' }, 200, {
            ETag: '"etag-rec-2"',
          });
        }
        return jsonResponse({ ok: true }, 200);
      });

      const recComplete = await enqueueTaskComplete(harness.engine, harness.stagingStore, {
        serverTaskId: 'tsk_rec_1',
        ifMatch: '"etag-rec-1"',
        isRecurring: true,
        expectedDueDate: '2026-12-20',
        displayLabel: 'Complete "Weekly water plants"',
      });

      // Advance clock past the 24-hour idempotency window before starting/flushing so 412 triggers ambiguity!
      harness.advanceMs(25 * 60 * 60 * 1000);
      await harness.engine.start();

      // Enqueue RSVP without checking capability upfront -> replay rule holds with capability_required notice.
      const capRsvp = await enqueueCalendarEventResponse(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_invite_1',
        status: 'accepted',
        isRecurring: false,
        displayLabel: 'RSVP Yes — All hands',
      });

      // Also enqueue one local + one synced held Calendar attendee-notifying edit.
      const localCalHold = await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_local_hold',
        ifMatch: '"etag-1"',
        isRecurring: false,
        hasExternalAttendees: true,
        notifyAttendees: true,
        isSyncedCalendar: false,
        displayLabel: 'Local coffee sync',
        patch: { location: 'Room B' },
      });
      const syncedCalHold = await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_synced_hold',
        ifMatch: '"etag-1"',
        isRecurring: false,
        hasExternalAttendees: true,
        isSyncedCalendar: true,
        displayLabel: 'Synced board meeting',
        patch: { location: 'Boardroom' },
      });

      await harness.engine.flush();

      expect(
        harness.engine.getSnapshot().items.find((i) => i.id === recComplete.id)?.lastErrorCode,
      ).toBe(TASK_QUEUE_ERROR_CODES.RECURRING_COMPLETION_AMBIGUOUS);
      expect(
        harness.engine.getSnapshot().items.find((i) => i.id === capRsvp.id)?.lastErrorCode,
      ).toBe(CALENDAR_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_RESPONSE_IDEMPOTENCY);

      await render(
        <SafeAreaProvider initialMetrics={metrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <SyncIssuesSheet
              visible
              onClose={jest.fn()}
              engine={harness.engine}
              stagingStore={harness.stagingStore}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      // Local held calendar item shows Save without emailing; synced NEVER shows Save without emailing!
      expect(screen.getByTestId(`sync-issue-send-updates-${localCalHold.id}`)).toBeTruthy();
      expect(
        screen.getByTestId(`sync-issue-save-without-emailing-${localCalHold.id}`),
      ).toBeTruthy();
      expect(screen.getByTestId(`sync-issue-send-updates-${syncedCalHold.id}`)).toBeTruthy();
      expect(
        screen.queryByTestId(`sync-issue-save-without-emailing-${syncedCalHold.id}`),
      ).toBeNull();

      // Capability-missing RSVP notice displays server version requirement + Discard.
      expect(screen.getByText(/Needs Outpost server/i)).toBeTruthy();
      expect(screen.getByTestId(`sync-issue-discard-${capRsvp.id}`)).toBeTruthy();

      // Recurring completion conflict shows Complete anyway + Discard.
      expect(screen.getByTestId(`sync-issue-complete-anyway-${recComplete.id}`)).toBeTruthy();
      allowComplete = true;
      await fireEvent.press(screen.getByTestId(`sync-issue-complete-anyway-${recComplete.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === recComplete.id),
        ).toBeUndefined();
      });

      // Discard capability-missing RSVP cleanly.
      await fireEvent.press(screen.getByTestId(`sync-issue-discard-${capRsvp.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === capRsvp.id),
        ).toBeUndefined();
      });
    } finally {
      await harness.cleanup();
    }
  });

  it('merges cached event fields for Calendar 404 Save as new, hides Save as new when start is unavailable, and invalidates ["calendar"]', async () => {
    const harness = await createTestHarness();
    try {
      const metrics = mockViewport(1024, 768);
      harness.setFetchHandler(async (url, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'PATCH' && url.includes('/api/v1/calendar/events/evt_deleted_')) {
          return jsonResponse(
            { type: 'about:blank', title: 'Not Found', status: 404, code: 'not_found' },
            404,
          );
        }
        if (method === 'POST' && url.endsWith('/api/v1/calendar/events')) {
          return jsonResponse(
            { id: 'evt_recreated_1', summary: 'Design review (updated)', etag: '"etag-new-evt"' },
            201,
            { ETag: '"etag-new-evt"' },
          );
        }
        return jsonResponse({ ok: true }, 200);
      });

      const cached404 = await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_deleted_cached',
        ifMatch: '"etag-1"',
        isRecurring: false,
        displayLabel: 'Design review',
        patch: { summary: 'Design review (updated)', location: 'Room 402' },
      });
      const uncached404 = await enqueueCalendarEventPatch(harness.engine, harness.stagingStore, {
        serverEventId: 'evt_deleted_uncached',
        ifMatch: '"etag-1"',
        isRecurring: false,
        displayLabel: 'Mystery meeting',
        patch: { location: 'Coffee shop' },
      });
      await harness.engine.flush();

      // Pre-populate TanStack Query cache with the original cached event for evt_deleted_cached ONLY.
      const queryClient = new QueryClient({
        defaultOptions: { queries: { gcTime: 0, retry: false } },
      });
      queryClient.setQueryData(['calendar', 'occurrences', '2026-12-20', '2026-12-27', 'UTC'], {
        items: [
          {
            event_id: 'evt_deleted_cached',
            calendar_id: 'cal_work',
            summary: 'Design review',
            start: '2026-12-21T15:00:00Z',
            end: '2026-12-21T16:00:00Z',
            timezone: 'America/Los_Angeles',
            description: 'Original agenda notes',
          },
        ],
      });
      const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');

      await render(
        <QueryClientProvider client={queryClient}>
          <SafeAreaProvider initialMetrics={metrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <SyncIssuesSheet
                visible
                onClose={jest.fn()}
                engine={harness.engine}
                stagingStore={harness.stagingStore}
              />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      // Cached event has both start + calendar_id -> Save as new is enabled; uncached event has NO start -> Save as new is hidden!
      await waitFor(() => {
        expect(screen.getByTestId(`sync-issue-save-as-new-${cached404.id}`)).toBeTruthy();
      });
      expect(screen.queryByTestId(`sync-issue-save-as-new-${uncached404.id}`)).toBeNull();
      expect(screen.getByText(/Original event timing isn’t cached/i)).toBeTruthy();

      // Press Save as new -> POST /api/v1/calendar/events includes merged start, end, calendar_id, untouched description, and patched summary/location!
      const beforePosts = harness.requests.length;
      await fireEvent.press(screen.getByTestId(`sync-issue-save-as-new-${cached404.id}`));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === cached404.id),
        ).toBeUndefined();
      });

      const postCalls = harness.requests
        .slice(beforePosts)
        .filter((r) => r.method === 'POST' && r.url.endsWith('/api/v1/calendar/events'));
      expect(postCalls.length).toBeGreaterThanOrEqual(1);
      const createdBody = postCalls[0]?.body as Record<string, unknown>;
      expect(createdBody.calendar_id).toBe('cal_work');
      expect(createdBody.start).toBe('2026-12-21T15:00:00Z');
      expect(createdBody.end).toBe('2026-12-21T16:00:00Z');
      expect(createdBody.summary).toBe('Design review (updated)');
      expect(createdBody.location).toBe('Room 402');
      expect(createdBody.description).toBe('Original agenda notes');
      await waitFor(() => {
        expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['calendar'] });
      });

      // Uncached 404 item was NOT discarded automatically.
      expect(
        harness.engine.getSnapshot().items.find((i) => i.id === uncached404.id),
      ).toBeDefined();
      queryClient.clear();
    } finally {
      await harness.cleanup();
    }
  });

  it('requires inline two-step confirmation for irreversible Discard on mail/generic items and shows accurate snooze-passed copy', async () => {
    const harness = await createTestHarness();
    try {
      const metrics = mockViewport(390, 844);

      await harness.durableStore.enqueuePendingChange({
        id: 'chg_mail_snooze_passed',
        itemKey: 'mail:msg_1',
        entityType: 'mail_message',
        entityId: 'msg_1',
        action: MAIL_PENDING_ACTIONS.SNOOZE,
        payload: { messageIds: ['msg_1'], wakeAt: '2026-12-19T08:00:00Z' },
        idempotencyKey: '22222222-2222-4222-8222-222222222222',
        status: 'waiting_user',
        displayLabel: 'Snooze "Flight receipt"',
      });
      await harness.durableStore.updatePendingChange('chg_mail_snooze_passed', {
        status: 'waiting_user',
        lastErrorCode: MAIL_QUEUE_ERROR_CODES.SNOOZE_TIME_PASSED,
        lastError: 'Wake time already passed.',
      });
      await harness.engine.refreshSnapshot();

      await render(
        <SafeAreaProvider initialMetrics={metrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <SyncIssuesSheet
              visible
              onClose={jest.fn()}
              engine={harness.engine}
              stagingStore={harness.stagingStore}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      // Accurate snooze-passed copy & no pointless Retry button.
      expect(
        screen.getByText(/Snooze time already passed — discard here and re-snooze from Mail/i),
      ).toBeTruthy();
      expect(screen.queryByTestId('sync-issue-retry-chg_mail_snooze_passed')).toBeNull();

      // First tap on Discard does NOT discard yet; reveals Confirm discard + Cancel.
      await fireEvent.press(screen.getByTestId('sync-issue-discard-chg_mail_snooze_passed'));
      expect(screen.getByTestId('sync-issue-confirm-discard-chg_mail_snooze_passed')).toBeTruthy();
      expect(screen.getByTestId('sync-issue-cancel-discard-chg_mail_snooze_passed')).toBeTruthy();
      expect(
        harness.engine.getSnapshot().items.find((i) => i.id === 'chg_mail_snooze_passed'),
      ).toBeDefined();

      // Cancel exits confirmation without discarding.
      await fireEvent.press(screen.getByTestId('sync-issue-cancel-discard-chg_mail_snooze_passed'));
      expect(screen.queryByTestId('sync-issue-confirm-discard-chg_mail_snooze_passed')).toBeNull();
      expect(
        harness.engine.getSnapshot().items.find((i) => i.id === 'chg_mail_snooze_passed'),
      ).toBeDefined();

      // Discard -> Confirm discard removes the item cleanly.
      await fireEvent.press(screen.getByTestId('sync-issue-discard-chg_mail_snooze_passed'));
      await fireEvent.press(screen.getByTestId('sync-issue-confirm-discard-chg_mail_snooze_passed'));
      await waitFor(() => {
        expect(
          harness.engine.getSnapshot().items.find((i) => i.id === 'chg_mail_snooze_passed'),
        ).toBeUndefined();
      });
    } finally {
      await harness.cleanup();
    }
  });

  it.each<{ mode: ResolvedColorMode }>([
    { mode: 'light' },
    { mode: 'dark' },
  ])(
    'renders Flat Architectural tablet sheet and Phone look for SyncIssuesSheet ($mode)',
    async ({ mode }) => {
      const harness = await createTestHarness();
      try {
        harness.setFetchHandler(async () =>
          jsonResponse(
            { type: 'about:blank', title: 'Not Found', status: 404, code: 'not_found' },
            404,
          ),
        );
        const item = await enqueueTaskScalarPatch(harness.engine, harness.stagingStore, {
          serverTaskId: 'tsk_style_404',
          ifMatch: '"etag-1"',
          displayLabel: 'Update "Style check"',
          patch: { title: 'Style check' },
        });
        await harness.engine.flush();

        const tokens = getPaletteTokens('graphite', mode).colors;
        const tabletMetrics = mockViewport(1024, 768);

        const tabletView = await render(
          <SafeAreaProvider initialMetrics={tabletMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode={mode}>
              <SyncIssuesSheet
                visible
                onClose={jest.fn()}
                engine={harness.engine}
                stagingStore={harness.stagingStore}
              />
            </ThemeProvider>
          </SafeAreaProvider>,
        );

        const tabletSheet = screen.getByTestId('sync-issues-tablet-sheet');
        const tabletSheetStyle = StyleSheet.flatten(tabletSheet.props.style);
        const itemRow = screen.getByTestId(`sync-issue-item-${item.id}`);
        const itemRowStyle = StyleSheet.flatten(itemRow.props.style);

        expect(tabletSheetStyle.borderRadius).toBe(0);
        expect(tabletSheetStyle.backgroundColor).toBe(tokens.bgCanvas);
        expect(tabletSheetStyle.borderColor).toBe(tokens.borderStrong);
        expect(tabletSheetStyle.height).toBe(460);
        expect(itemRowStyle.backgroundColor).toBe(tokens.bgCanvas);
        expect(itemRowStyle.borderRadius).toBe(0);
        expect(itemRowStyle.borderBottomWidth).toBe(1);
        await tabletView.unmount();

        const phoneMetrics = mockViewport(390, 844);
        const phoneView = await render(
          <SafeAreaProvider initialMetrics={phoneMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode={mode}>
              <SyncIssuesSheet
                visible
                onClose={jest.fn()}
                engine={harness.engine}
                stagingStore={harness.stagingStore}
              />
            </ThemeProvider>
          </SafeAreaProvider>,
        );

        const phoneSheet = screen.getByTestId('sync-issues-phone-sheet');
        const phoneSheetStyle = StyleSheet.flatten(phoneSheet.props.style);
        const phoneItemRow = screen.getByTestId(`sync-issue-item-${item.id}`);
        const phoneItemStyle = StyleSheet.flatten(phoneItemRow.props.style);
        expect(phoneSheetStyle.borderTopLeftRadius).toBe(16);
        expect(phoneSheetStyle.borderTopRightRadius).toBe(16);
        expect(phoneSheetStyle.backgroundColor).toBe(tokens.bgCanvas);
        expect(phoneSheetStyle.height).toBe(460);
        expect(phoneItemStyle.borderRadius).toBe(0);
        expect(phoneItemStyle.backgroundColor).toBe(tokens.bgCanvas);
        await phoneView.unmount();
      } finally {
        await harness.cleanup();
      }
    },
  );

  it('surfaces Drive 412 conflicts with timestamps, device attribution, Open to compare, and Keep mine / Keep the server’s / Keep both (#1287)', async () => {
    const harness = await createTestHarness();
    const driveStagingStore = createDurableDriveStagingStore({
      durableStore: harness.durableStore,
    });
    registerDriveReplayRules(harness.registry, {
      durableStore: harness.durableStore,
      driveStagingStore,
      getLocalDeviceName: () => 'Pixel 9',
    });

    try {
      const uploadCalls: { name: string | null; collision: string | null; ifMatch: string | null }[] = [];
      harness.setFetchHandler(async (url, init) => {
        const parsed = new URL(url);
        const method = (init?.method ?? 'GET').toUpperCase();
        const headers = new Headers(init?.headers);
        if (parsed.pathname === '/api/v1/drive/items/itm_report' && method === 'GET') {
          return jsonResponse({
            id: 'itm_report',
            kind: 'file',
            name: 'Report.md',
            parent_id: 'fld_work',
            path: 'Work/Report.md',
            mime_type: 'text/markdown',
            size_bytes: 28,
            write_etag: '"w-srv-5"',
            content_sha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            modified_at: '2026-12-23T09:10:00.000Z',
            last_modified_device_name: 'MacBook Pro',
            last_modified_source: 'drive',
          });
        }
        if (parsed.pathname === '/api/v1/drive/items/itm_report/download' && method === 'GET') {
          return new Response('Server version from MacBook', { status: 200 });
        }
        if (parsed.pathname === '/api/v1/drive/items/upload' && method === 'POST') {
          const ifMatch = headers.get('if-match');
          uploadCalls.push({
            name: parsed.searchParams.get('name'),
            collision: parsed.searchParams.get('collision'),
            ifMatch,
          });
          if (ifMatch === '"w-base-1"') {
            return jsonResponse({ code: 'version_conflict', detail: 'Changed remotely' }, 412);
          }
          return jsonResponse({
            id: 'itm_report_saved',
            kind: 'file',
            name: parsed.searchParams.get('name'),
            write_etag: '"w-srv-6"',
          }, 200);
        }
        return jsonResponse({ title: 'Unexpected' }, 500);
      });

      const edit = await enqueueDriveFileEdit(
        harness.engine,
        harness.durableStore,
        {
          itemId: 'itm_report',
          name: 'Report.md',
          parentId: 'fld_work',
          mimeType: 'text/markdown',
          textContent: 'Local draft on Pixel',
          baseWriteEtag: '"w-base-1"',
          localModifiedAt: '2026-12-23T09:15:00.000Z',
          localDeviceName: 'Pixel 9',
        },
        driveStagingStore,
      );
      await harness.engine.flush();

      const metrics = mockViewport(390, 844);
      const queryClient = new QueryClient();
      const view = await render(
        <SafeAreaProvider initialMetrics={metrics}>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <SyncIssuesSheet
                visible
                onClose={jest.fn()}
                engine={harness.engine}
                stagingStore={harness.stagingStore}
                driveStagingStore={driveStagingStore}
                durableStore={harness.durableStore}
                localDeviceName="Pixel 9"
              />
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>,
      );

      // Attribution card shows both versions' device names and timestamps.
      const attribution = await screen.findByTestId(`sync-issue-drive-attribution-${edit.id}`);
      expect(attribution).toHaveTextContent(/Pixel 9/);
      expect(attribution).toHaveTextContent(/MacBook Pro \(Outpost Drive\)/);
      expect(attribution).toHaveTextContent(/Dec 23, 2026/);

      // Open to compare renders shared ConflictCompareSheet with both versions' text.
      await fireEvent.press(screen.getByTestId(`sync-issue-drive-compare-${edit.id}`));
      const compareSheet = await screen.findByTestId('sync-issues-drive-compare-sheet');
      expect(compareSheet).toBeTruthy();
      expect(screen.getByTestId('sync-issues-drive-compare-sheet-remote')).toHaveTextContent(
        /Server version from MacBook/,
      );
      expect(screen.getByTestId('sync-issues-drive-compare-sheet-local')).toHaveTextContent(
        /Local draft on Pixel/,
      );

      // Choosing Keep both inside compare sheet creates conflict copy & clears the issue!
      await fireEvent.press(screen.getByTestId('sync-issues-drive-compare-sheet-save-copy'));
      await waitFor(() => {
        expect(screen.queryByTestId(`sync-issue-item-${edit.id}`)).toBeNull();
      });
      await act(async () => {
        await harness.engine.flush();
      });
      expect(
        uploadCalls.some(
          (c) =>
            c.name === 'Report (Conflict from Pixel 9 2026-12-23).md' &&
            c.collision === 'keep_both',
        ),
      ).toBe(true);

      // Stage a second conflict and verify inline Keep mine and Keep the server's buttons.
      let edit2Id = '';
      await act(async () => {
        const edit2 = await enqueueDriveFileEdit(
          harness.engine,
          harness.durableStore,
          {
            itemId: 'itm_report',
            name: 'Report.md',
            parentId: 'fld_work',
            mimeType: 'text/markdown',
            textContent: 'Second local edit',
            baseWriteEtag: '"w-base-1"',
            localModifiedAt: '2026-12-23T09:20:00.000Z',
            localDeviceName: 'Pixel 9',
          },
          driveStagingStore,
        );
        edit2Id = edit2.id;
        await harness.engine.flush();
      });
      await screen.findByTestId(`sync-issue-drive-keep-mine-${edit2Id}`);
      await fireEvent.press(screen.getByTestId(`sync-issue-drive-keep-mine-${edit2Id}`));
      await waitFor(() => {
        expect(screen.queryByTestId(`sync-issue-item-${edit2Id}`)).toBeNull();
      });
      await act(async () => {
        await harness.engine.flush();
      });
      expect(
        uploadCalls.some(
          (c) =>
            c.name === 'Report.md' &&
            c.collision === 'replace' &&
            c.ifMatch === '"w-srv-5"',
        ),
      ).toBe(true);

      let edit3Id = '';
      await act(async () => {
        const edit3 = await enqueueDriveFileEdit(
          harness.engine,
          harness.durableStore,
          {
            itemId: 'itm_report',
            name: 'Report.md',
            parentId: 'fld_work',
            mimeType: 'text/markdown',
            textContent: 'Third local edit to drop',
            baseWriteEtag: '"w-base-1"',
            localModifiedAt: '2026-12-23T09:25:00.000Z',
            localDeviceName: 'Pixel 9',
          },
          driveStagingStore,
        );
        edit3Id = edit3.id;
        await harness.engine.flush();
      });
      await screen.findByTestId(`sync-issue-drive-keep-server-${edit3Id}`);
      await fireEvent.press(screen.getByTestId(`sync-issue-drive-keep-server-${edit3Id}`));
      await waitFor(() => {
        expect(screen.queryByTestId(`sync-issue-item-${edit3Id}`)).toBeNull();
      });
      expect(await driveStagingStore.listConflicts()).toHaveLength(0);

      await view.unmount();
      queryClient.clear();
    } finally {
      await harness.cleanup();
    }
  });
});
