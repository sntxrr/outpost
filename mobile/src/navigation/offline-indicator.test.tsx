import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet, Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '../auth/capabilities';
import {
  MobileRuntimeProvider,
  RootProviders,
  type AuthSessionState,
  type ForegroundAppState,
  type InstanceReachabilityState,
  type MobileRuntimeContextValue,
} from '../core';
import {
  createPendingChangesEngine,
  createPendingChangesRegistry,
  enqueueCalendarEventPatch,
  enqueueTaskDescriptionUpdate,
  enqueueTaskScalarPatch,
  registerCalendarReplayRules,
  registerTaskReplayRules,
  type QueueAuthSession,
} from '../queue';
import { TASKS_QUERY_KEYS } from '../screens/tasks/query-keys';
import { openDurableDatabase } from '../storage/durable-db';
import { createDurableWave2StagingStore } from '../storage/durable-wave2-staging';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import type { SyncClock, SyncTimerHandle } from '../sync/types';
import { ThemeProvider } from '../theme';
import { AppShell } from './AppShell';
import {
  closeAllOverlayDetails,
  getOverlayDetailStack,
} from './link-router';
import {
  OFFLINE_REASON_STABILIZE_MS,
  OfflineIndicator,
  createOfflineIndicatorRenderer,
} from './offline-indicator';

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => true),
}));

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
  return { clock };
}

function createQueueAuthSession(): QueueAuthSession {
  const state: AuthSessionState = {
    status: 'signed_in',
    instanceUrl: 'https://outpost.example.test',
    familyId: 'oaf_offline_ind',
    userId: 'usr_1',
    protocolStatus: 'compatible',
    capabilities: [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY],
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

function makeMobileRuntime(
  overrides: Partial<MobileRuntimeContextValue>,
): MobileRuntimeContextValue {
  return {
    ready: true,
    credentialsTemporarilyUnavailable: false,
    authStore: null,
    signOutController: null,
    storage: null,
    mailStagingStore: null,
    wave2StagingStore: null,
    syncEngine: null,
    queueEngine: null,
    queueRegistry: null,
    waitingMailReminder: null,
    appearanceCache: null,
    userProfile: null,
    refreshUserProfile: async () => true,
    retryCredentialUnlock: async () => undefined,
    ...overrides,
  };
}

const initialMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, left: 0, right: 0, bottom: 34 },
};

function renderWithTheme(node: React.ReactElement) {
  return render(
    <SafeAreaProvider initialMetrics={initialMetrics}>
      <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
        {node}
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('OfflineIndicator', () => {
  it('renders nothing when Instance reachability is online, unknown, or reconnecting by default', async () => {
    const view = await renderWithTheme(
      <OfflineIndicator
        reachability={{ status: 'online', lastReachableAt: '2026-12-19T00:00:00Z', reason: null }}
      />,
    );
    expect(screen.queryByTestId('offline-indicator')).toBeNull();

    await view.rerender(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <OfflineIndicator
            reachability={{ status: 'unknown', lastReachableAt: null, reason: null }}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.queryByTestId('offline-indicator')).toBeNull();

    await view.rerender(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <OfflineIndicator
            reachability={{
              status: 'reconnecting',
              lastReachableAt: '2026-12-19T00:00:00Z',
              reason: 'instance_unreachable',
            }}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    expect(screen.queryByTestId('offline-indicator')).toBeNull();
  });

  it('renders accessible Instance-unreachable offline indicator with optional retry action', async () => {
    const onRetry = jest.fn();
    await renderWithTheme(
      <OfflineIndicator
        reachability={{
          status: 'offline',
          lastReachableAt: '2026-12-19T00:00:00Z',
          reason: 'instance_unreachable',
        }}
        onRetry={onRetry}
      />,
    );

    const banner = screen.getByTestId('offline-indicator');
    expect(banner.props.accessibilityRole).toBe('alert');
    expect(banner.props.accessibilityLiveRegion).toBe('polite');
    expect(banner.props.accessibilityLabel).toMatch(/cannot reach outpost/i);
    expect(screen.getByText('Cannot reach Outpost')).toBeTruthy();
    expect(screen.getByText('Showing offline data')).toBeTruthy();

    const retryButton = screen.getByTestId('offline-indicator-retry');
    expect(retryButton.props.accessibilityRole).toBe('button');
    await fireEvent.press(retryButton);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('shows the concise "Offline" / "No internet connection" banner that wraps instead of truncating', async () => {
    await renderWithTheme(
      <OfflineIndicator
        reachability={{ status: 'offline', lastReachableAt: null, reason: 'network_offline' }}
        onRetry={jest.fn()}
      />,
    );

    const banner = screen.getByTestId('offline-indicator');
    expect(banner.props.accessibilityLabel).toBe('Offline. No internet connection.');
    const title = screen.getByText('Offline');
    const detail = screen.getByText('No internet connection');
    // Never cut off mid-sentence on narrow phones or with large text: lines wrap.
    expect(title.props.numberOfLines).toBeUndefined();
    expect(detail.props.numberOfLines).toBeUndefined();
    expect(screen.queryByText(/showing offline data/i)).toBeNull();
  });

  it('renders distinct copy for network_offline, server_error, tls_error, and opt-in reconnecting', async () => {
    const cases: {
      readonly state: InstanceReachabilityState;
      readonly expectedText: string;
      readonly showWhileReconnecting?: boolean;
    }[] = [
      {
        state: { status: 'offline', lastReachableAt: null, reason: 'network_offline' },
        expectedText: 'Offline',
      },
      {
        state: { status: 'offline', lastReachableAt: null, reason: 'server_error' },
        expectedText: 'Outpost unavailable',
      },
      {
        state: { status: 'offline', lastReachableAt: null, reason: 'tls_error' },
        expectedText: 'Cannot verify secure connection',
      },
      {
        state: { status: 'reconnecting', lastReachableAt: null, reason: 'instance_unreachable' },
        expectedText: 'Reconnecting to Outpost…',
        showWhileReconnecting: true,
      },
    ];

    for (const testCase of cases) {
      const view = await renderWithTheme(
        <OfflineIndicator
          reachability={testCase.state}
          showWhileReconnecting={testCase.showWhileReconnecting}
        />,
      );
      expect(screen.getByTestId('offline-indicator')).toBeTruthy();
      expect(screen.getByText(testCase.expectedText)).toBeTruthy();
      await view.unmount();
    }
  });

  it('plugs cleanly into AppShell via RootProviders renderOfflineIndicator slot', async () => {
    const onRetry = jest.fn();
    const renderOffline = createOfflineIndicatorRenderer({ onRetry });

    const view = await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <RootProviders
          reachability={{
            status: 'offline',
            lastReachableAt: '2026-12-19T00:00:00Z',
            reason: 'instance_unreachable',
          }}
          renderOfflineIndicator={renderOffline}
        >
          <AppShell activeRoute="email" onNavigate={jest.fn()}>
            <Text testID="body">Inbox</Text>
          </AppShell>
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('shell-offline-indicator-slot')).toBeTruthy();
    expect(screen.getByTestId('offline-indicator')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('offline-indicator-retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);

    await view.rerender(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <RootProviders
          reachability={{
            status: 'online',
            lastReachableAt: '2026-12-19T00:01:00Z',
            reason: null,
          }}
          renderOfflineIndicator={renderOffline}
        >
          <AppShell activeRoute="email" onNavigate={jest.fn()}>
            <Text testID="body">Inbox</Text>
          </AppShell>
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(screen.queryByTestId('shell-offline-indicator-slot')).toBeNull();
    expect(screen.queryByTestId('offline-indicator')).toBeNull();
    expect(screen.queryByTestId('sync-issues-banner')).toBeNull();
  });

  it('returns null when online & healthy (no double hairline), wakes up reactively on sync issues, swaps modals cleanly on Review, and re-prompts after returning from background', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-offline-indicator-'));
    const { clock } = createManualClock();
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
    let appState: ForegroundAppState = 'foreground';
    const requests: { url: string; method: string }[] = [];

    registerCalendarReplayRules(registry, {
      stagingStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY],
      getAppState: () => appState,
    });
    registerTaskReplayRules(registry, { durableStore, stagingStore });

    const engine = createPendingChangesEngine({
      instanceUrl: 'https://outpost.example.test',
      durableStore,
      registry,
      authSession: createQueueAuthSession(),
      clock,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const method = (init?.method ?? 'GET').toUpperCase();
        requests.push({ url, method });
        if (method === 'PATCH' && url.includes('/api/v1/tasks/tsk_gone')) {
          return new Response(
            JSON.stringify({ type: 'about:blank', title: 'Not Found', status: 404, code: 'not_found' }),
            { status: 404, headers: { 'Content-Type': 'application/problem+json' } },
          );
        }
        return new Response(JSON.stringify({ id: 'ok', etag: '"etag-2"' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: '"etag-2"' },
        });
      }) as typeof fetch,
    });
    await engine.start();

    try {
      const renderOffline = createOfflineIndicatorRenderer({
        onRetry: jest.fn(),
        queueEngine: engine,
        stagingStore,
      });
      const mobileRuntime = makeMobileRuntime({
        queueEngine: engine,
        wave2StagingStore: stagingStore,
      });
      let foregroundState: ForegroundAppState = 'foreground';
      const foregroundListeners = new Set<(state: ForegroundAppState) => void>();
      const foregroundSource = {
        getState: () => foregroundState,
        subscribe: (listener: (state: ForegroundAppState) => void) => {
          foregroundListeners.add(listener);
          return () => {
            foregroundListeners.delete(listener);
          };
        },
      };

      // 0. Online + healthy (0 sync issues) -> omits shell-offline-indicator-slot completely (hasTopBanner = false)!
      const view = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            reachability={{
              status: 'online',
              lastReachableAt: '2026-12-19T00:00:00Z',
              reason: null,
            }}
            foregroundLifecycleSource={foregroundSource}
            renderOfflineIndicator={renderOffline}
          >
            <MobileRuntimeProvider value={mobileRuntime}>
              <AppShell activeRoute="calendar" onNavigate={jest.fn()}>
                <Text testID="body">Calendar</Text>
              </AppShell>
            </MobileRuntimeProvider>
          </RootProviders>
        </SafeAreaProvider>,
      );

      expect(screen.queryByTestId('shell-offline-indicator-slot')).toBeNull();
      expect(screen.queryByTestId('offline-indicator')).toBeNull();
      expect(screen.queryByTestId('sync-issues-banner')).toBeNull();

      // 1. Go offline and queue one 404 Task edit + one held Calendar attendee-notifying edit.
      let failedTaskId = '';
      let heldCalendarId = '';
      await act(async () => {
        const failedTask = await enqueueTaskScalarPatch(engine, stagingStore, {
          serverTaskId: 'tsk_gone',
          ifMatch: '"etag-1"',
          displayLabel: 'Update "Deleted task"',
          patch: { title: 'Deleted task' },
        });
        const heldCalendar = await enqueueCalendarEventPatch(engine, stagingStore, {
          serverEventId: 'evt_guests',
          ifMatch: '"etag-1"',
          isRecurring: false,
          hasExternalAttendees: true,
          notifyAttendees: true,
          isSyncedCalendar: false,
          displayLabel: 'Board call',
          patch: { summary: 'Board call (moved)' },
        });
        failedTaskId = failedTask.id;
        heldCalendarId = heldCalendar.id;
        await engine.flush();
      });
      const requestCountBeforeReconnect = requests.length;

      // While offline: shows offline banner + sync issues banner, does NOT auto-open Send updated invitations? prompt.
      await view.rerender(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            reachability={{
              status: 'offline',
              lastReachableAt: '2026-12-19T00:00:00Z',
              reason: 'network_offline',
            }}
            foregroundLifecycleSource={foregroundSource}
            renderOfflineIndicator={renderOffline}
          >
            <MobileRuntimeProvider value={mobileRuntime}>
              <AppShell activeRoute="calendar" onNavigate={jest.fn()}>
                <Text testID="body">Calendar</Text>
              </AppShell>
            </MobileRuntimeProvider>
          </RootProviders>
        </SafeAreaProvider>,
      );

      expect(screen.getByTestId('offline-indicator')).toBeTruthy();
      expect(screen.getByTestId('sync-issues-banner')).toBeTruthy();
      expect(screen.queryByText('Send updated invitations?')).toBeNull();

      // 2. Reconnect online in foreground -> automatically surfaces "Send updated invitations?"!
      await view.rerender(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <RootProviders
            reachability={{
              status: 'online',
              lastReachableAt: '2026-12-19T00:02:00Z',
              reason: null,
            }}
            foregroundLifecycleSource={foregroundSource}
            renderOfflineIndicator={renderOffline}
          >
            <MobileRuntimeProvider value={mobileRuntime}>
              <AppShell activeRoute="calendar" onNavigate={jest.fn()}>
                <Text testID="body">Calendar</Text>
              </AppShell>
            </MobileRuntimeProvider>
          </RootProviders>
        </SafeAreaProvider>,
      );

      expect(screen.queryByTestId('offline-indicator')).toBeNull();
      expect(screen.getByTestId('sync-issues-banner')).toBeTruthy();
      expect(screen.getByText('Send updated invitations?')).toBeTruthy();

      // 3. Tapping Review swaps cleanly to SyncIssuesSheet inside the shared Modal with BOTH issues visible!
      await fireEvent.press(screen.getByTestId('calendar-confirm-review'));
      expect(screen.queryByText('Send updated invitations?')).toBeNull();
      expect(screen.getByTestId('sync-issues-sheet')).toBeTruthy();
      expect(screen.getByTestId(`sync-issue-save-as-new-${failedTaskId}`)).toBeTruthy();
      expect(screen.getByTestId(`sync-issue-send-updates-${heldCalendarId}`)).toBeTruthy();

      // 4. Close SyncIssuesSheet -> does not re-loop prompt immediately while staying foregrounded.
      await fireEvent.press(screen.getByTestId('sync-issues-close'));
      expect(screen.queryByTestId('sync-issues-sheet')).toBeNull();
      expect(screen.queryByText('Send updated invitations?')).toBeNull();

      // 5. N2: Backgrounding and returning to foreground clears dismissedPromptIds so unresolved held invite re-prompts!
      await act(async () => {
        appState = 'background';
        foregroundState = 'background';
        for (const listener of foregroundListeners) {
          listener('background');
        }
      });
      expect(screen.queryByText('Send updated invitations?')).toBeNull();

      await act(async () => {
        appState = 'foreground';
        foregroundState = 'foreground';
        for (const listener of foregroundListeners) {
          listener('foreground');
        }
      });
      expect(screen.getByText('Send updated invitations?')).toBeTruthy();

      // 6. Open SyncIssuesSheet via Review and discard both items -> zero invite emails sent & slot disappears completely!
      await fireEvent.press(screen.getByTestId('calendar-confirm-review'));
      await fireEvent.press(screen.getByTestId(`sync-issue-discard-${heldCalendarId}`));
      await fireEvent.press(screen.getByTestId(`sync-issue-discard-${failedTaskId}`));
      await waitFor(() => {
        expect(engine.getSnapshot().counts.stuck).toBe(0);
      });
      expect(requests.length).toBe(requestCountBeforeReconnect);
      expect(screen.queryByTestId('sync-issues-banner')).toBeNull();
      expect(screen.queryByTestId('shell-offline-indicator-slot')).toBeNull();

      // 7. Backgrounded app with a newly held Calendar edit wakes banner reactively but NEVER auto-opens prompt.
      await act(async () => {
        appState = 'background';
        foregroundState = 'background';
        for (const listener of foregroundListeners) {
          listener('background');
        }
        await enqueueCalendarEventPatch(engine, stagingStore, {
          serverEventId: 'evt_bg',
          ifMatch: '"etag-1"',
          isRecurring: false,
          hasExternalAttendees: true,
          notifyAttendees: true,
          displayLabel: 'Background edit',
          patch: { summary: 'Background edit v2' },
        });
        await engine.flush();
      });
      expect(screen.getByTestId('sync-issues-banner')).toBeTruthy();
      expect(screen.queryByText('Send updated invitations?')).toBeNull();
    } finally {
      await engine.stop();
      await durableStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('M2: wires SyncIssuesSheet Open compare jump via openInAppLink and invalidates task queries on Reload latest', async () => {
    closeAllOverlayDetails();
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-offline-m2-'));
    const { clock } = createManualClock();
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
    registerTaskReplayRules(registry, { durableStore, stagingStore });

    const engine = createPendingChangesEngine({
      instanceUrl: 'https://outpost.example.test',
      durableStore,
      registry,
      authSession: createQueueAuthSession(),
      clock,
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'PATCH' && url.includes('/api/v1/tasks/tsk_412')) {
          return new Response(
            JSON.stringify({
              type: 'about:blank',
              title: 'Precondition Failed',
              status: 412,
              code: 'precondition_failed',
            }),
            { status: 412, headers: { 'Content-Type': 'application/problem+json' } },
          );
        }
        if (method === 'GET' && url.includes('/api/v1/tasks/tsk_412')) {
          return new Response(
            JSON.stringify({
              id: 'tsk_412',
              ref: 'T-412',
              title: 'Draft launch memo',
              description: 'Latest server prose',
              etag: '"etag-server-2"',
            }),
            {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                ETag: '"etag-server-2"',
              },
            },
          );
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }) as typeof fetch,
    });
    await engine.start();

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');

    try {
      let conflictRecordId = '';
      await act(async () => {
        const rec = await enqueueTaskDescriptionUpdate(engine, stagingStore, {
          serverTaskId: 'tsk_412',
          ifMatch: '"etag-stale-1"',
          description: 'Unsaved local prose',
          baseDescription: 'Original prose',
          timezone: 'UTC',
          displayLabel: 'Update description for "Draft launch memo"',
        });
        conflictRecordId = rec.id;
        await engine.flush();
      });

      const mobileRuntime = makeMobileRuntime({
        queueEngine: engine,
        wave2StagingStore: stagingStore,
      });

      await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider>
              <MobileRuntimeProvider value={mobileRuntime}>
                <OfflineIndicator
                  reachability={{
                    status: 'online',
                    lastReachableAt: '2026-12-20T09:00:00Z',
                    reason: null,
                  }}
                  queueEngine={engine}
                  stagingStore={stagingStore}
                />
              </MobileRuntimeProvider>
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>,
      );

      // Open SyncIssuesSheet from the production banner
      await fireEvent.press(screen.getByTestId('sync-issues-banner'));

      // "Open compare" renders in the production OfflineIndicator wrapper and opens the Task overlay
      const compareBtn = await screen.findByTestId(`sync-issue-compare-${conflictRecordId}`);
      await fireEvent.press(compareBtn);

      await waitFor(() => {
        expect(screen.queryByTestId(`sync-issue-compare-${conflictRecordId}`)).toBeNull();
        expect(getOverlayDetailStack()[0]?.target).toMatchObject({
          kind: 'task',
          id: 'tsk_412',
        });
      });

      // Re-open SyncIssuesSheet and tap "Reload latest" -> invalidates task detail + tasks root queries
      closeAllOverlayDetails();
      await fireEvent.press(screen.getByTestId('sync-issues-banner'));
      const reloadBtn = await screen.findByTestId(`sync-issue-reload-latest-${conflictRecordId}`);
      await fireEvent.press(reloadBtn);

      await waitFor(() => {
        expect(invalidateSpy).toHaveBeenCalledWith({
          queryKey: TASKS_QUERY_KEYS.detail('tsk_412'),
        });
        expect(invalidateSpy).toHaveBeenCalledWith({
          queryKey: TASKS_QUERY_KEYS.root,
        });
      });
    } finally {
      invalidateSpy.mockRestore();
      closeAllOverlayDetails();
      queryClient.clear();
      await engine.stop();
      await durableStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('stabilizes rapid oscillation between instance_unreachable and server_error without flapping, then transitions after a sustained change', async () => {
    jest.useFakeTimers();
    try {
      const renderBanner = (state: InstanceReachabilityState) => (
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
            <OfflineIndicator reachability={state} />
          </ThemeProvider>
        </SafeAreaProvider>
      );

      const view = await render(
        renderBanner({
          status: 'offline',
          lastReachableAt: '2026-12-20T09:00:00Z',
          reason: 'instance_unreachable',
        }),
      );
      expect(screen.getByText('Cannot reach Outpost')).toBeTruthy();

      // Rapid back-and-forth retries between server_error and instance_unreachable stay steady.
      await view.rerender(
        renderBanner({
          status: 'offline',
          lastReachableAt: '2026-12-20T09:00:00Z',
          reason: 'server_error',
        }),
      );
      await act(async () => {
        jest.advanceTimersByTime(OFFLINE_REASON_STABILIZE_MS / 2);
      });
      expect(screen.getByText('Cannot reach Outpost')).toBeTruthy();
      expect(screen.queryByText('Outpost unavailable')).toBeNull();

      await view.rerender(
        renderBanner({
          status: 'offline',
          lastReachableAt: '2026-12-20T09:00:00Z',
          reason: 'instance_unreachable',
        }),
      );
      await act(async () => {
        jest.advanceTimersByTime(OFFLINE_REASON_STABILIZE_MS);
      });
      expect(screen.getByText('Cannot reach Outpost')).toBeTruthy();

      // Sustained server_error lasting the full settle window commits cleanly.
      await view.rerender(
        renderBanner({
          status: 'offline',
          lastReachableAt: '2026-12-20T09:00:00Z',
          reason: 'server_error',
        }),
      );
      await act(async () => {
        jest.advanceTimersByTime(OFFLINE_REASON_STABILIZE_MS);
      });
      expect(screen.getByText('Outpost unavailable')).toBeTruthy();

      // Definitive OS network_offline and returning online both apply immediately.
      await view.rerender(
        renderBanner({
          status: 'offline',
          lastReachableAt: '2026-12-20T09:00:00Z',
          reason: 'network_offline',
        }),
      );
      expect(screen.getByText('Offline')).toBeTruthy();

      await view.rerender(
        renderBanner({
          status: 'online',
          lastReachableAt: '2026-12-20T09:05:00Z',
          reason: null,
        }),
      );
      expect(screen.queryByTestId('offline-indicator')).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('aligns offline banner right safe-area padding with ShellHeader on landscape phones without overflowing', async () => {
    const dimSpy = jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 844,
      height: 390,
      scale: 3,
      fontScale: 1,
    });
    const landscapeMetrics = {
      frame: { x: 0, y: 0, width: 844, height: 390 },
      insets: { top: 0, left: 47, right: 47, bottom: 21 },
    };

    try {
      await render(
        <SafeAreaProvider initialMetrics={landscapeMetrics}>
          <RootProviders
            reachability={{
              status: 'offline',
              lastReachableAt: '2026-12-20T09:00:00Z',
              reason: 'instance_unreachable',
            }}
            renderOfflineIndicator={createOfflineIndicatorRenderer({ onRetry: jest.fn() })}
          >
            <AppShell activeRoute="email" onNavigate={jest.fn()}>
              <Text testID="landscape-body">Inbox</Text>
            </AppShell>
          </RootProviders>
        </SafeAreaProvider>,
      );

      const headerStyle = StyleSheet.flatten(screen.getByTestId('shell-header').props.style);
      const bannerInnerStyle = StyleSheet.flatten(
        screen.getByTestId('offline-indicator-inner').props.style,
      );
      const bannerSlotStyle = StyleSheet.flatten(
        screen.getByTestId('shell-offline-indicator-slot').props.style,
      );

      expect(bannerInnerStyle.paddingRight).toBe(headerStyle.paddingRight);
      expect(bannerInnerStyle.paddingRight).toBeGreaterThanOrEqual(47);
      expect(bannerSlotStyle.overflow).toBe('hidden');
      expect(bannerSlotStyle.width).toBe('100%');
    } finally {
      dimSpy.mockRestore();
    }
  });
});
