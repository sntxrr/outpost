import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import type {
  ForegroundAppState,
  ForegroundLifecycleListener,
  ForegroundLifecycleSource,
} from '../core/contracts';
import { resolvePushTargetFields } from '../navigation/link-router';
import type {
  ScheduleLocalNotificationRequest,
  ScheduledWaitingNotification,
  WaitingReminderNotificationsAdapter,
} from '../queue/waiting-reminder';
import type { MobileStorage } from '../storage';
import type { InstanceReachabilityTracker, SyncChangeItem } from '../sync';
import {
  createLocalRemindersController,
  DEFAULT_MAX_LOCAL_REMINDERS,
  IOS_MAX_PENDING_LOCAL_NOTIFICATIONS,
  LOCAL_REMINDER_CHANNELS,
  NOTIFICATION_DISMISSALS_QUERY_KEY,
} from './local-reminders';
import {
  getRegisteredLocalRemindersFactory,
  LOCAL_REMINDER_ID_PREFIX,
  type LocalRemindersRuntimeContext,
} from './local-reminders-seam';
import type { PushManager, PushManagerListener, PushManagerState } from './push-manager';
import { registerDefaultLocalReminders } from './register-local-reminders';
import { normalizeLocalNotificationTap } from './tap-router';

function createFakeClock(initialIso: string) {
  let currentMs = Date.parse(initialIso);
  return {
    now: () => currentMs,
    nowIso: () => new Date(currentMs).toISOString(),
    advanceMs: (deltaMs: number) => {
      currentMs += deltaMs;
    },
    setIso: (iso: string) => {
      currentMs = Date.parse(iso);
    },
  };
}

function createMemoryNotificationsAdapter(
  initialScheduled: readonly ScheduledWaitingNotification[] = [],
) {
  const scheduled = new Map<
    string,
    {
      readonly identifier: string;
      readonly request?: ScheduleLocalNotificationRequest;
      readonly data?: Readonly<Record<string, unknown>>;
    }
  >();

  for (const item of initialScheduled) {
    scheduled.set(item.identifier, {
      identifier: item.identifier,
      data: item.data,
    });
  }

  const scheduleCalls: ScheduleLocalNotificationRequest[] = [];
  const cancelCalls: string[] = [];
  const cancelAllCalls = jest.fn(async () => undefined);
  const ensureChannelCalls = jest.fn(async (_channelId: string) => undefined);

  const adapter: WaitingReminderNotificationsAdapter = {
    getPermissionsAsync: jest.fn(async () => ({ granted: true, canAskAgain: true })),
    requestPermissionsAsync: jest.fn(async () => ({ granted: true, canAskAgain: true })),
    ensureChannelAsync: ensureChannelCalls,
    scheduleNotificationAsync: jest.fn(async (request: ScheduleLocalNotificationRequest) => {
      scheduleCalls.push(request);
      scheduled.set(request.identifier, {
        identifier: request.identifier,
        request,
        data: request.data,
      });
      return request.identifier;
    }),
    cancelScheduledNotificationAsync: jest.fn(async (identifier: string) => {
      cancelCalls.push(identifier);
      scheduled.delete(identifier);
    }),
    getAllScheduledNotificationsAsync: jest.fn(async () =>
      [...scheduled.values()].map((entry) => ({
        identifier: entry.identifier,
        data: entry.data,
      })),
    ),
    cancelAllScheduledNotificationsAsync: cancelAllCalls,
  };

  return {
    adapter,
    scheduled,
    scheduleCalls,
    cancelCalls,
    cancelAllCalls,
    ensureChannelCalls,
    getScheduledIds: () => [...scheduled.keys()].sort(),
    getScheduledLocalIds: () =>
      [...scheduled.keys()]
        .filter((id) => id.startsWith(LOCAL_REMINDER_ID_PREFIX))
        .sort(),
    getScheduledRequest: (id: string) => scheduled.get(id)?.request,
  };
}

function createFakePushManager(initial: Partial<PushManagerState> = {}) {
  let state: PushManagerState = {
    initialized: true,
    busy: false,
    osPermission: 'granted',
    osNotificationsEnabled: true,
    instancePushStatus: 'disabled',
    registrationState: 'unregistered',
    remotePushCoverage: 'inactive',
    remotePushActive: false,
    deviceId: null,
    deviceEnabled: true,
    relayInstanceIdHash: null,
    lastPushAt: null,
    lastSeenAt: null,
    lastCheckInAt: null,
    lastSweepAt: null,
    lastError: null,
    tokenError: null,
    pendingSinceMs: null,
    pendingManualRetry: false,
    ...initial,
  };

  const listeners = new Set<PushManagerListener>();

  const pushManager: PushManager = {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start: async () => state,
    onForegroundResume: async () => state,
    onReconnect: async () => state,
    registerOrRetry: async () => state,
    refreshStatus: async () => state,
    onPushDeviceSyncChange: async () => state,
    requestOsPermission: async () => state.osPermission,
    setDeviceEnabled: async (enabled) => {
      emit({ deviceEnabled: enabled });
      return state;
    },
    sweepDelivered: async () => ({
      status: 'ok',
      checkedCount: 0,
      removedCount: 0,
      badge: null,
    }),
    recordPushArrived: () => undefined,
    dispose: () => {
      listeners.clear();
    },
  };

  function emit(patch: Partial<PushManagerState>) {
    const nextCoverage = patch.remotePushCoverage ?? state.remotePushCoverage;
    state = {
      ...state,
      ...patch,
      remotePushCoverage: nextCoverage,
      remotePushActive: nextCoverage === 'active',
    };
    for (const listener of [...listeners]) {
      if (listeners.has(listener)) {
        listener(state);
      }
    }
  }

  return { pushManager, emit, getState: () => state };
}

type MockApiGetHandler = (
  path: string,
  init?: { readonly params?: { readonly path?: Record<string, string>; readonly query?: Record<string, unknown> } },
) => Promise<{ readonly response: { readonly ok: boolean; readonly status: number }; readonly data?: unknown }>;

function createTestHarness(options?: {
  readonly nowIso?: string;
  readonly pushState?: Partial<PushManagerState>;
  readonly initialScheduled?: readonly ScheduledWaitingNotification[];
  readonly maxLocalReminders?: number;
  readonly lookaheadDays?: number;
  readonly defaultTimeZone?: string;
  readonly online?: boolean;
  readonly onApiGet?: MockApiGetHandler;
}) {
  const clock = createFakeClock(options?.nowIso ?? '2026-12-21T10:00:00Z');
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const notifications = createMemoryNotificationsAdapter(options?.initialScheduled);
  const push = createFakePushManager(options?.pushState);

  const syncListeners = new Set<(changes: readonly SyncChangeItem[]) => void>();
  const foregroundListeners = new Set<ForegroundLifecycleListener>();
  let fgState: ForegroundAppState = 'foreground';
  const foregroundLifecycle: ForegroundLifecycleSource = {
    getState: () => fgState,
    subscribe: (listener) => {
      foregroundListeners.add(listener);
      return () => {
        foregroundListeners.delete(listener);
      };
    },
  };

  const apiGetCalls: { readonly path: string; readonly params?: unknown }[] = [];
  const apiGetSpy = jest.fn(async (path: string, init?: { readonly params?: unknown }) => {
    apiGetCalls.push({ path, params: init?.params });
    if (options?.onApiGet) {
      return options.onApiGet(
        path,
        init as {
          readonly params?: {
            readonly path?: Record<string, string>;
            readonly query?: Record<string, unknown>;
          };
        },
      );
    }
    return { response: { ok: false, status: 503 }, data: undefined };
  });
  const apiPostSpy = jest.fn(async () => {
    throw new Error('Local reminders must never call POST');
  });
  const apiClient =
    options?.onApiGet || options?.online === true
      ? ({
          GET: apiGetSpy,
          POST: apiPostSpy,
        } as unknown as OutpostApiClient)
      : null;

  const storage = {
    cache: {
      listQuerySnapshots: jest.fn(async () => []),
      getQuerySnapshot: jest.fn(async () => null),
    },
  } as unknown as MobileStorage;

  const isOnline = options?.online ?? Boolean(options?.onApiGet);
  const reachability = {
    getState: () => ({
      status: (isOnline ? 'online' : 'offline') as 'online' | 'offline',
      lastReachableAt: null,
      reason: null,
    }),
    getOsNetworkConnected: () => isOnline,
    subscribe: () => () => undefined,
  } as unknown as InstanceReachabilityTracker;

  const context: LocalRemindersRuntimeContext = {
    instanceUrl: 'https://outpost.example.test',
    userId: 'usr_1',
    queryClient,
    storage,
    getApiClient: () => apiClient,
    apiClient,
    pushManager: push.pushManager,
    notificationsAdapter: notifications.adapter,
    foregroundLifecycle,
    reachability,
    subscribeSyncChanges: (listener) => {
      syncListeners.add(listener);
      return () => {
        syncListeners.delete(listener);
      };
    },
  };

  const controller = createLocalRemindersController(context, {
    clock,
    maxLocalReminders: options?.maxLocalReminders,
    lookaheadDays: options?.lookaheadDays,
    getDeviceTimeZone: () => options?.defaultTimeZone ?? 'UTC',
  });

  function emitSyncChanges(changes: readonly SyncChangeItem[]) {
    for (const listener of [...syncListeners]) {
      listener(changes);
    }
  }

  return {
    clock,
    queryClient,
    notifications,
    push,
    apiGetCalls,
    apiGetSpy,
    apiPostSpy,
    storage,
    controller,
    emitSyncChanges,
    setForegroundState: (next: ForegroundAppState) => {
      fgState = next;
      for (const listener of [...foregroundListeners]) {
        listener(next);
      }
    },
  };
}

function seedPreferences(
  queryClient: QueryClient,
  overrides: Partial<{
    calendar_desktop_notifications: boolean;
    tasks_desktop_notifications: boolean;
    mail_followup_desktop_notifications: boolean;
    mail_desktop_notifications: boolean;
    calendar_timezone: string;
    tasks_date_reminder_time: string;
    mail_conversation_grouping: boolean;
  }> = {},
) {
  queryClient.setQueryData(['me', 'preferences'], {
    calendar_desktop_notifications: true,
    tasks_desktop_notifications: true,
    mail_followup_desktop_notifications: true,
    mail_desktop_notifications: true,
    calendar_timezone: 'UTC',
    tasks_date_reminder_time: '09:00',
    mail_conversation_grouping: true,
    ...overrides,
  });
}

describe('local-reminders controller (#1183)', () => {
  it('only schedules when remotePushCoverage is inactive with device & OS enabled, and cancels by prefix on handoff to active without touching waiting-mail alerts', async () => {
    const waitingId = 'outpost-waiting-mail-send:pc_offline_1';
    const harness = createTestHarness({
      nowIso: '2026-12-21T10:00:00Z',
      pushState: {
        instancePushStatus: 'unknown',
        remotePushCoverage: 'unknown',
        deviceEnabled: true,
        osNotificationsEnabled: true,
      },
      initialScheduled: [
        {
          identifier: waitingId,
          data: { kind: 'waiting_mail_send', pendingChangeId: 'pc_offline_1' },
        },
      ],
    });

    try {
      seedPreferences(harness.queryClient);
      harness.queryClient.setQueryData(['tasks', 'list', 'today', 'UTC'], [
        {
          id: 'tsk_1',
          ref: 'T-01',
          title: 'Submit quarterly report',
          due_date: '2026-12-21',
          due_time: '12:00',
          reminder: { kind: 'minutes_before', offset_minutes: 15 },
          updated_at: '2026-12-21T09:00:00Z',
          version: 1,
        },
      ]);

      // 1. While remotePushCoverage is 'unknown', NEVER schedule anything.
      await harness.controller.refresh({ reason: 'launch' });
      expect(harness.controller.isActive?.()).toBe(false);
      expect(harness.notifications.getScheduledLocalIds()).toEqual([]);
      expect(harness.notifications.getScheduledIds()).toEqual([waitingId]);

      // 2. Coverage settles to 'inactive' -> schedules local reminder while preserving waiting-mail alert!
      harness.push.emit({
        instancePushStatus: 'disabled',
        remotePushCoverage: 'inactive',
      });
      await harness.controller.refresh({ reason: 'push_state_change' });
      expect(harness.controller.isActive?.()).toBe(true);
      const scheduledLocal = harness.notifications.getScheduledLocalIds();
      expect(scheduledLocal).toHaveLength(1);
      expect(scheduledLocal[0]).toMatch(/^outpost-local-reminder:task:tsk_1:/);
      expect(harness.notifications.getScheduledIds()).toContain(waitingId);

      // 3. Remote mobile push transitions to 'active' -> immediately cancels ONLY outpost-local-reminder:* alerts!
      harness.push.emit({
        instancePushStatus: 'enabled',
        registrationState: 'active',
        remotePushCoverage: 'active',
      });
      await harness.controller.refresh({ reason: 'push_state_change' });

      expect(harness.controller.isActive?.()).toBe(false);
      expect(harness.notifications.getScheduledLocalIds()).toEqual([]);
      expect(harness.notifications.getScheduledIds()).toEqual([waitingId]);
      expect(harness.notifications.cancelAllCalls).not.toHaveBeenCalled();
      expect(harness.notifications.ensureChannelCalls).not.toHaveBeenCalled();
    } finally {
      harness.controller.dispose();
      harness.queryClient.clear();
    }
  });

  it('activates local reminders for disabled, revoked, and server_unsupported Instances and cancels when deviceEnabled or OS permission turns off', async () => {
    for (const status of ['disabled', 'revoked', 'server_unsupported'] as const) {
      const harness = createTestHarness({
        nowIso: '2026-12-21T10:00:00Z',
        pushState: {
          instancePushStatus: status,
          remotePushCoverage: 'inactive',
          deviceEnabled: true,
          osNotificationsEnabled: true,
        },
      });
      try {
        seedPreferences(harness.queryClient);
        harness.queryClient.setQueryData(['tasks', 'list', 'today', 'UTC'], [
          {
            id: `tsk_${status}`,
            ref: 'T-02',
            title: `Task for ${status}`,
            due_date: '2026-12-21',
            due_time: '15:00',
            reminder: { kind: 'at_time' },
            updated_at: '2026-12-21T09:00:00Z',
            version: 1,
          },
        ]);

        await harness.controller.refresh({ reason: 'launch' });
        expect(harness.controller.isActive?.()).toBe(true);
        expect(harness.notifications.getScheduledLocalIds()).toHaveLength(1);

        harness.push.emit({ deviceEnabled: false });
        await harness.controller.refresh({ reason: 'push_state_change' });
        expect(harness.controller.isActive?.()).toBe(false);
        expect(harness.notifications.getScheduledLocalIds()).toEqual([]);

        harness.push.emit({ deviceEnabled: true, osNotificationsEnabled: false });
        await harness.controller.refresh({ reason: 'push_state_change' });
        expect(harness.controller.isActive?.()).toBe(false);
        expect(harness.notifications.getScheduledLocalIds()).toEqual([]);
      } finally {
        harness.controller.dispose();
        harness.queryClient.clear();
      }
    }
  });

  it('hydrates remote Calendar events (never opened on phone), Tasks, Follow-ups, and Dismissals on sync/background refresh without ever polling inbox mail (H1/H2/M1)', async () => {
    let eventEtag = '"ev1"';
    let eventSummary = 'Web Created Meeting';
    let eventStartIcal = '20261221T150000Z';
    let eventEndIcal = '20261221T160000Z';
    let eventDeleted = false;
    let taskCompletedAt: string | undefined;
    let followUpStatus: 'pending' | 'done' = 'pending';
    let dismissals: {
      item_id: string;
      revision: string;
      notification_tag?: string;
      dismissed_at: string;
    }[] = [];

    const harness = createTestHarness({
      nowIso: '2026-12-21T10:00:00Z',
      online: true,
      onApiGet: async (path, init) => {
        if (path === '/api/v1/me/preferences') {
          return {
            response: { ok: true, status: 200 },
            data: {
              calendar_desktop_notifications: true,
              tasks_desktop_notifications: true,
              mail_followup_desktop_notifications: true,
              mail_desktop_notifications: true,
              calendar_timezone: 'UTC',
              tasks_date_reminder_time: '09:00',
              mail_conversation_grouping: true,
            },
          };
        }
        if (path === '/api/v1/calendars') {
          return {
            response: { ok: true, status: 200 },
            data: {
              items: [{ id: 'cal_local', name: 'Personal', read_only: false, hidden: false }],
            },
          };
        }
        if (path === '/api/v1/calendar/occurrences') {
          return {
            response: { ok: true, status: 200 },
            data: {
              items: eventDeleted
                ? []
                : [
                    {
                      id: 'evt_web_1',
                      calendar_id: 'cal_local',
                      summary: eventSummary,
                      start: '2026-12-21T15:00:00Z',
                      end: '2026-12-21T16:00:00Z',
                      recurring: false,
                      editable_start: true,
                      etag: eventEtag,
                    },
                  ],
              has_more: false,
              incomplete: false,
              next_cursor: null,
            },
          };
        }
        if (path === '/api/v1/calendar/events/{id}' && init?.params?.path?.id === 'evt_web_1') {
          if (eventDeleted) {
            return { response: { ok: false, status: 404 } };
          }
          return {
            response: { ok: true, status: 200 },
            data: {
              id: 'evt_web_1',
              calendar_id: 'cal_local',
              summary: eventSummary,
              start: '2026-12-21T15:00:00Z',
              end: '2026-12-21T16:00:00Z',
              wall_start: '2026-12-21T15:00:00',
              wall_end: '2026-12-21T16:00:00',
              timezone: 'UTC',
              recurring: false,
              alarm_offsets: [{ minutes_before: 15, position: 1 }],
              other_alarms: 0,
              etag: eventEtag,
              icalendar: [
                'BEGIN:VCALENDAR',
                'BEGIN:VEVENT',
                `SUMMARY:${eventSummary}`,
                `DTSTART:${eventStartIcal}`,
                `DTEND:${eventEndIcal}`,
                'BEGIN:VALARM',
                'ACTION:DISPLAY',
                'TRIGGER:-PT15M',
                'END:VALARM',
                'END:VEVENT',
                'END:VCALENDAR',
              ].join('\r\n'),
            },
          };
        }
        if (path === '/api/v1/tasks') {
          return {
            response: { ok: true, status: 200 },
            data: {
              items: taskCompletedAt
                ? []
                : [
                    {
                      id: 'tsk_web_1',
                      ref: 'T-77',
                      title: 'Task created on desktop',
                      due_date: '2026-12-21',
                      due_time: '16:00',
                      reminder: { kind: 'at_time' },
                      updated_at: '2026-12-21T09:00:00Z',
                      version: 1,
                    },
                  ],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        if (path === '/api/v1/mail/follow-ups') {
          return {
            response: { ok: true, status: 200 },
            data: {
              due: [],
              waiting: [
                {
                  id: 'mfu_web_1',
                  account_id: 'mac_1',
                  status: followUpStatus,
                  remind_at: '2026-12-21T17:00:00Z',
                  subject: 'Desktop Follow-up',
                  thread_id: 'thr_desk_1',
                  to: [{ name: 'Sam', address: 'sam@example.test' }],
                  created_at: '2026-12-21T09:00:00Z',
                  updated_at: '2026-12-21T09:00:00Z',
                },
              ],
              due_count: 0,
              waiting_count: followUpStatus === 'pending' ? 1 : 0,
            },
          };
        }
        if (path === '/api/v1/me/notifications/dismissals') {
          return {
            response: { ok: true, status: 200 },
            data: { items: dismissals },
          };
        }
        throw new Error(`Unexpected API call: ${path}`);
      },
    });

    try {
      // 1. Fresh launch with empty QueryClient -> hydrates Calendar event, Task, and Follow-up!
      await harness.controller.refresh({ reason: 'launch' });
      expect(harness.notifications.getScheduledLocalIds().map((id) => id.split(':')[1])).toEqual([
        'calendar',
        'followup',
        'task',
      ]);

      // Verify ZERO inbox mail polling (only /api/v1/mail/follow-ups was called, never messages/conversations/accounts/folders).
      const fetchedPaths = harness.apiGetCalls.map((c) => c.path);
      expect(fetchedPaths).not.toContain('/api/v1/mail/messages');
      expect(fetchedPaths).not.toContain('/api/v1/mail/conversations');
      expect(fetchedPaths).not.toContain('/api/v1/mail/accounts');
      expect(fetchedPaths).not.toContain('/api/v1/mail/folders');

      // 2. Foreground refresh when Calendar ETag hasn't changed does NOT re-fetch event detail!
      const detailCallsBefore = harness.apiGetCalls.filter(
        (c) => c.path === '/api/v1/calendar/events/{id}',
      ).length;
      expect(detailCallsBefore).toBe(1);
      await harness.controller.refresh({ reason: 'foreground' });
      const detailCallsAfter = harness.apiGetCalls.filter(
        (c) => c.path === '/api/v1/calendar/events/{id}',
      ).length;
      expect(detailCallsAfter).toBe(1);

      // 3. Cross-device edits on web: reschedule Calendar event (new ETag), complete Task, mark Follow-up done!
      eventEtag = '"ev2"';
      eventStartIcal = '20261221T180000Z';
      eventEndIcal = '20261221T190000Z';
      taskCompletedAt = '2026-12-21T10:15:00Z';
      followUpStatus = 'done';

      harness.emitSyncChanges([
        { seq: 1, pillar: 'calendar', resource_type: 'event', resource_id: 'evt_web_1', op: 'upsert' },
        { seq: 2, pillar: 'tasks', resource_type: 'task', resource_id: 'tsk_web_1', op: 'upsert' },
        { seq: 3, pillar: 'mail', resource_type: 'mail_follow_up', resource_id: 'mfu_web_1', op: 'upsert' },
      ]);
      await harness.controller.refresh({ reason: 'sync' });

      // Completed task & done follow-up are immediately cancelled; Calendar event rescheduled to 17:45Z!
      const remaining = harness.notifications.getScheduledLocalIds();
      expect(remaining).toHaveLength(1);
      expect(remaining[0]).toContain(':evt_web_1:');
      expect(
        new Date(harness.notifications.getScheduledRequest(remaining[0]!)!.triggerAtMs).toISOString(),
      ).toBe('2026-12-21T17:45:00.000Z');

      // 4. Cross-device dismissal using Web's exact `calendar:["<id>","","<due_at>"]` format cancels the alert!
      const dueMs = Date.parse('2026-12-21T17:45:00Z');
      dismissals = [
        {
          item_id: `calendar:${JSON.stringify(['evt_web_1', '', '2026-12-21T17:45:00Z'])}`,
          revision: String(dueMs),
          notification_tag: 'outpost-calendar-evt_web_1',
          dismissed_at: '2026-12-21T10:20:00Z',
        },
      ];
      harness.emitSyncChanges([
        {
          seq: 4,
          pillar: 'notifications',
          resource_type: 'notification_dismissal',
          resource_id: dismissals[0]!.item_id,
          op: 'upsert',
        },
      ]);
      await harness.controller.refresh({ reason: 'sync' });
      expect(harness.notifications.getScheduledLocalIds()).toEqual([]);

      // 5. Deleting event on web clears it even if dismissals are cleared!
      dismissals = [];
      eventDeleted = true;
      harness.emitSyncChanges([
        { seq: 5, pillar: 'calendar', resource_type: 'event', resource_id: 'evt_web_1', op: 'delete' },
      ]);
      await harness.controller.refresh({ reason: 'background_refresh' });
      expect(harness.notifications.getScheduledLocalIds()).toEqual([]);
    } finally {
      harness.controller.dispose();
      harness.queryClient.clear();
    }
  });

  it('expands recurring Calendar occurrences, EXDATEs, moved/cancelled RECURRENCE-ID exceptions, VALARMs (DST + RELATED=END), and resolves tap targets end-to-end (L2)', async () => {
    const harness = createTestHarness({
      nowIso: '2026-10-31T10:00:00Z',
      lookaheadDays: 5,
      defaultTimeZone: 'America/New_York',
    });

    try {
      seedPreferences(harness.queryClient, {
        calendar_timezone: 'America/New_York',
      });

      const ical = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'BEGIN:VEVENT',
        'UID:standup-1@outpost',
        'SUMMARY:Team Standup',
        'DTSTART;TZID=America/New_York:20261026T090000',
        'DTEND;TZID=America/New_York:20261026T093000',
        'RRULE:FREQ=WEEKLY;BYDAY=MO,WE',
        'EXDATE;TZID=America/New_York:20261104T090000',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER:-PT15M',
        'DESCRIPTION:Standup soon',
        'END:VALARM',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER:-P1D',
        'DESCRIPTION:Tomorrow standup',
        'END:VALARM',
        'BEGIN:VALARM',
        'ACTION:EMAIL',
        'TRIGGER:-PT30M',
        'END:VALARM',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER:-PT5M',
        'REPEAT:2',
        'DURATION:PT5M',
        'END:VALARM',
        'END:VEVENT',
        'BEGIN:VEVENT',
        'UID:standup-1@outpost',
        'RECURRENCE-ID;TZID=America/New_York:20261028T090000',
        'SUMMARY:Moved Standup',
        'DTSTART;TZID=America/New_York:20261103T110000',
        'DTEND;TZID=America/New_York:20261103T120000',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER;RELATED=END:-PT5M',
        'DESCRIPTION:Wrap up',
        'END:VALARM',
        'END:VEVENT',
        'END:VCALENDAR',
      ].join('\r\n');

      harness.queryClient.setQueryData(['calendar', 'event', 'evt_standup', ''], {
        id: 'evt_standup',
        calendar_id: 'cal_personal',
        summary: 'Team Standup',
        start: '2026-10-26T13:00:00Z',
        end: '2026-10-26T13:30:00Z',
        wall_start: '2026-10-26T09:00:00',
        wall_end: '2026-10-26T09:30:00',
        timezone: 'America/New_York',
        recurring: true,
        alarm_offsets: [{ minutes_before: 15, position: 1 }],
        other_alarms: 1,
        icalendar: ical,
        etag: '"e1"',
      });

      harness.queryClient.setQueryData(['calendar', 'calendars'], [
        { id: 'cal_personal', name: 'Personal', read_only: false, hidden: false },
        { id: 'cal_external', name: 'Work Synced', sync_connection_id: 'scn_1', read_only: true, hidden: false },
      ]);
      harness.queryClient.setQueryData(['calendar', 'event', 'evt_ext', ''], {
        id: 'evt_ext',
        calendar_id: 'cal_external',
        summary: 'External Meeting',
        start: '2026-11-02T15:00:00Z',
        end: '2026-11-02T16:00:00Z',
        wall_start: '2026-11-02T10:00:00',
        timezone: 'America/New_York',
        recurring: false,
        alarm_offsets: [{ minutes_before: 10, position: 1 }],
        other_alarms: 0,
        icalendar: '',
        etag: '"e2"',
      });

      await harness.controller.refresh({ reason: 'launch' });

      const requests = harness.notifications
        .getScheduledLocalIds()
        .map((id) => harness.notifications.getScheduledRequest(id)!)
        .sort((a, b) => a.triggerAtMs - b.triggerAtMs);

      expect(
        requests.map((r) => ({
          title: r.title,
          triggerIso: new Date(r.triggerAtMs).toISOString(),
          channelId: r.channelId,
          occurrence: r.data.occurrence,
        })),
      ).toEqual([
        {
          title: 'Team Standup',
          triggerIso: '2026-11-01T14:00:00.000Z',
          channelId: LOCAL_REMINDER_CHANNELS.calendar,
          occurrence: '2026-11-02T14:00:00Z',
        },
        {
          title: 'Team Standup',
          triggerIso: '2026-11-02T13:45:00.000Z',
          channelId: LOCAL_REMINDER_CHANNELS.calendar,
          occurrence: '2026-11-02T14:00:00Z',
        },
        {
          title: 'Moved Standup',
          triggerIso: '2026-11-03T16:55:00.000Z',
          channelId: LOCAL_REMINDER_CHANNELS.calendar,
          occurrence: '2026-10-28T13:00:00Z',
        },
      ]);

      // End-to-end tap normalization AND link-router target resolution (L2)!
      const tap = normalizeLocalNotificationTap({
        notification: {
          request: {
            identifier: requests[1]!.identifier,
            content: {
              title: requests[1]!.title,
              body: requests[1]!.body,
              data: requests[1]!.data,
            },
          },
        },
      });
      expect(tap).not.toBeNull();
      const target = resolvePushTargetFields({
        url: tap?.url,
        eventType: tap?.eventType,
        targetKind: tap?.targetKind,
        targetId: tap?.targetId,
        occurrence: tap?.occurrence,
        date: tap?.date,
        label: tap?.title,
      });
      expect(target).toEqual({
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_standup',
        occurrence: '2026-11-02T14:00:00Z',
        date: '2026-11-02',
        label: 'Team Standup',
        canonicalPath: '/calendar/events/evt_standup?occ=2026-11-02T14%3A00%3A00Z&date=2026-11-02',
      });
    } finally {
      harness.controller.dispose();
      harness.queryClient.clear();
    }
  });

  it('handles RRULE edge cases: rejects unsupported BYSETPOS, intersects BYDAY+BYMONTHDAY, and preserves final UTC UNTIL occurrence ahead of UTC (M2/M3)', async () => {
    const harness = createTestHarness({
      nowIso: '2026-12-30T00:00:00Z',
      lookaheadDays: 60,
      defaultTimeZone: 'Asia/Tokyo',
    });

    try {
      seedPreferences(harness.queryClient, {
        calendar_timezone: 'Asia/Tokyo',
      });

      // M3: Asia/Tokyo 08:00 daily event with UNTIL=20261231T230000Z.
      // 2027-01-01T08:00 Asia/Tokyo == 2026-12-31T23:00:00Z (MUST be included!).
      // 2027-01-02T08:00 Asia/Tokyo == 2027-01-01T23:00:00Z (MUST be excluded!).
      harness.queryClient.setQueryData(['calendar', 'event', 'evt_tokyo_until', ''], {
        id: 'evt_tokyo_until',
        calendar_id: 'cal_1',
        summary: 'Tokyo Sunrise',
        start: '2026-12-30T23:00:00Z',
        end: '2026-12-30T23:30:00Z',
        wall_start: '2026-12-31T08:00:00',
        timezone: 'Asia/Tokyo',
        recurring: true,
        alarm_offsets: [{ minutes_before: 10, position: 1 }],
        other_alarms: 0,
        etag: '"t1"',
        icalendar: [
          'BEGIN:VCALENDAR',
          'BEGIN:VEVENT',
          'SUMMARY:Tokyo Sunrise',
          'DTSTART;TZID=Asia/Tokyo:20261231T080000',
          'DTEND;TZID=Asia/Tokyo:20261231T083000',
          'RRULE:FREQ=DAILY;UNTIL=20261231T230000Z',
          'BEGIN:VALARM',
          'ACTION:DISPLAY',
          'TRIGGER:-PT10M',
          'END:VALARM',
          'END:VEVENT',
          'END:VCALENDAR',
        ].join('\r\n'),
      });

      // M2a: Unsupported BYSETPOS=-1 must NOT over-expand to every weekday!
      harness.queryClient.setQueryData(['calendar', 'event', 'evt_bysetpos', ''], {
        id: 'evt_bysetpos',
        calendar_id: 'cal_1',
        summary: 'Last Weekday',
        start: '2026-12-31T10:00:00Z',
        end: '2026-12-31T11:00:00Z',
        wall_start: '2026-12-31T10:00:00',
        timezone: 'UTC',
        recurring: true,
        alarm_offsets: [{ minutes_before: 10, position: 1 }],
        other_alarms: 0,
        etag: '"t2"',
        icalendar: [
          'BEGIN:VCALENDAR',
          'BEGIN:VEVENT',
          'SUMMARY:Last Weekday',
          'DTSTART:20261231T100000Z',
          'DTEND:20261231T110000Z',
          'RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1',
          'BEGIN:VALARM',
          'ACTION:DISPLAY',
          'TRIGGER:-PT10M',
          'END:VALARM',
          'END:VEVENT',
          'END:VCALENDAR',
        ].join('\r\n'),
      });

      // M2b: BYDAY=FR;BYMONTHDAY=13 intersects both -> Jan 13 2027 is Wednesday (skip),
      // Feb 13 2027 is Saturday (skip), so 0 alerts in Jan-Feb 2027, whereas BYDAY=WE;BYMONTHDAY=13
      // matches ONLY 2027-01-13!
      harness.queryClient.setQueryData(['calendar', 'event', 'evt_intersect', ''], {
        id: 'evt_intersect',
        calendar_id: 'cal_1',
        summary: 'Wednesday 13th',
        start: '2027-01-13T12:00:00Z',
        end: '2027-01-13T13:00:00Z',
        wall_start: '2027-01-13T12:00:00',
        timezone: 'UTC',
        recurring: true,
        alarm_offsets: [{ minutes_before: 15, position: 1 }],
        other_alarms: 0,
        etag: '"t3"',
        icalendar: [
          'BEGIN:VCALENDAR',
          'BEGIN:VEVENT',
          'SUMMARY:Wednesday 13th',
          'DTSTART:20270113T120000Z',
          'DTEND:20270113T130000Z',
          'RRULE:FREQ=MONTHLY;BYDAY=WE;BYMONTHDAY=13',
          'BEGIN:VALARM',
          'ACTION:DISPLAY',
          'TRIGGER:-PT15M',
          'END:VALARM',
          'END:VEVENT',
          'END:VCALENDAR',
        ].join('\r\n'),
      });

      await harness.controller.refresh({ reason: 'launch' });

      const reqs = harness.notifications
        .getScheduledLocalIds()
        .map((id) => harness.notifications.getScheduledRequest(id)!)
        .sort((a, b) => a.triggerAtMs - b.triggerAtMs);

      expect(
        reqs.map((r) => ({
          id: r.data.target_id,
          occurrence: r.data.occurrence,
          triggerIso: new Date(r.triggerAtMs).toISOString(),
        })),
      ).toEqual([
        {
          id: 'evt_tokyo_until',
          occurrence: '2026-12-30T23:00:00Z',
          triggerIso: '2026-12-30T22:50:00.000Z',
        },
        {
          id: 'evt_tokyo_until',
          occurrence: '2026-12-31T23:00:00Z', // 2027-01-01 08:00 JST preserved!
          triggerIso: '2026-12-31T22:50:00.000Z',
        },
        {
          id: 'evt_intersect',
          occurrence: '2027-01-13T12:00:00Z', // Only Jan 13 (Wed), NOT Feb 13 (Sat)!
          triggerIso: '2027-01-13T11:45:00.000Z',
        },
      ]);
    } finally {
      harness.controller.dispose();
      harness.queryClient.clear();
    }
  });

  it('honors all four Workspace category switches independently and never polls mail or schedules local new-mail alerts', async () => {
    const harness = createTestHarness({
      nowIso: '2026-12-21T10:00:00Z',
      online: true,
      onApiGet: async (path) => {
        if (path === '/api/v1/me/preferences') {
          return { response: { ok: false, status: 503 } };
        }
        return { response: { ok: false, status: 503 } };
      },
    });

    try {
      harness.queryClient.setQueryData(['calendar', 'event', 'evt_1', ''], {
        id: 'evt_1',
        calendar_id: 'cal_1',
        summary: 'Design Sync',
        start: '2026-12-21T14:00:00Z',
        end: '2026-12-21T15:00:00Z',
        wall_start: '2026-12-21T14:00:00',
        timezone: 'UTC',
        recurring: false,
        alarm_offsets: [{ minutes_before: 15, position: 1 }],
        other_alarms: 0,
        icalendar: '',
        etag: '"c1"',
      });
      harness.queryClient.setQueryData(['tasks', 'list', 'today', 'UTC'], [
        {
          id: 'tsk_cat_1',
          ref: 'T-10',
          title: 'Renew passport',
          due_date: '2026-12-21',
          due_time: '16:00',
          reminder: { kind: 'at_time' },
          updated_at: '2026-12-21T09:00:00Z',
          version: 1,
        },
      ]);
      harness.queryClient.setQueryData(['mail', 'follow-ups'], {
        due: [],
        waiting: [
          {
            id: 'mfu_cat_1',
            account_id: 'mac_1',
            status: 'pending',
            remind_at: '2026-12-21T18:00:00Z',
            subject: 'Vendor quote',
            snippet: 'Checking in on the revised quote',
            thread_id: 'thr_quote_1',
            sent_message_id: 'msg_quote_1',
            to: [{ name: 'Alex', address: 'alex@example.test' }],
            created_at: '2026-12-20T10:00:00Z',
            updated_at: '2026-12-20T10:00:00Z',
          },
        ],
        due_count: 0,
        waiting_count: 1,
      });

      // Only mail_desktop_notifications is ON -> 0 local alerts scheduled, ZERO /api/v1/mail/* requests!
      seedPreferences(harness.queryClient, {
        mail_desktop_notifications: true,
        calendar_desktop_notifications: false,
        tasks_desktop_notifications: false,
        mail_followup_desktop_notifications: false,
      });
      await harness.controller.refresh({ reason: 'background_refresh' });
      expect(harness.notifications.getScheduledLocalIds()).toEqual([]);
      expect(harness.apiGetCalls.filter((c) => c.path.startsWith('/api/v1/mail'))).toEqual([]);

      // Enable only Calendar -> schedules only Calendar.
      seedPreferences(harness.queryClient, {
        mail_desktop_notifications: true,
        calendar_desktop_notifications: true,
        tasks_desktop_notifications: false,
        mail_followup_desktop_notifications: false,
      });
      await harness.controller.refresh({ reason: 'sync' });
      expect(harness.notifications.getScheduledLocalIds().map((id) => id.split(':')[1])).toEqual([
        'calendar',
      ]);

      // Enable Calendar + Tasks + Follow-ups -> schedules all three.
      seedPreferences(harness.queryClient, {
        mail_desktop_notifications: true,
        calendar_desktop_notifications: true,
        tasks_desktop_notifications: true,
        mail_followup_desktop_notifications: true,
      });
      await harness.controller.refresh({ reason: 'sync' });
      expect(harness.notifications.getScheduledLocalIds().map((id) => id.split(':')[1])).toEqual([
        'calendar',
        'followup',
        'task',
      ]);

      // Turn off Tasks and Follow-ups -> cancels those two while preserving Calendar!
      seedPreferences(harness.queryClient, {
        mail_desktop_notifications: false,
        calendar_desktop_notifications: true,
        tasks_desktop_notifications: false,
        mail_followup_desktop_notifications: false,
      });
      await harness.controller.refresh({ reason: 'sync' });
      expect(harness.notifications.getScheduledLocalIds().map((id) => id.split(':')[1])).toEqual([
        'calendar',
      ]);
    } finally {
      harness.controller.dispose();
      harness.queryClient.clear();
    }
  });

  it('schedules all Task reminder kinds (including subtasks & returned recurring tasks), resolves tap targets end-to-end, and cancels on completion, archive, or reschedule', async () => {
    const harness = createTestHarness({
      nowIso: '2026-12-21T08:00:00Z',
    });

    try {
      seedPreferences(harness.queryClient, {
        calendar_timezone: 'UTC',
        tasks_date_reminder_time: '09:30',
      });

      const baseTasks = [
        {
          id: 'tsk_at',
          ref: 'T-01',
          title: 'Call dentist',
          due_date: '2026-12-21',
          due_time: '11:00',
          reminder: { kind: 'at_time' },
          updated_at: '2026-12-21T07:00:00Z',
          version: 1,
          subtasks: [
            {
              id: 'tsk_sub',
              ref: 'T-02',
              parent_id: 'tsk_at',
              title: 'Bring insurance card',
              due_date: '2026-12-21',
              due_time: '11:00',
              reminder: { kind: 'minutes_before', offset_minutes: 30 },
              updated_at: '2026-12-21T07:00:00Z',
              version: 1,
            },
          ],
        },
        {
          id: 'tsk_days',
          ref: 'T-03',
          title: 'File quarterly taxes',
          due_date: '2026-12-23',
          due_time: '14:00',
          reminder: { kind: 'days_before', offset_minutes: 1440 },
          updated_at: '2026-12-21T07:00:00Z',
          version: 1,
        },
        {
          id: 'tsk_onday',
          ref: 'T-04',
          title: 'Water plants',
          due_date: '2026-12-21',
          reminder: { kind: 'on_day' },
          updated_at: '2026-12-21T07:00:00Z',
          version: 1,
        },
        {
          id: 'tsk_daybefore',
          ref: 'T-05',
          title: 'Pack luggage',
          due_date: '2026-12-22',
          reminder: { kind: 'day_before', time: '18:00' },
          updated_at: '2026-12-21T07:00:00Z',
          version: 1,
        },
        {
          id: 'tsk_returned',
          ref: 'T-06',
          title: 'Weekly review',
          due_date: '2026-12-21',
          due_time: '17:00',
          reminder: { kind: 'at_time' },
          completed_at: '2026-12-14T17:00:00Z',
          return_date: '2026-12-21',
          updated_at: '2026-12-14T17:00:00Z',
          version: 2,
        },
        {
          id: 'tsk_done',
          ref: 'T-07',
          title: 'Already done',
          due_date: '2026-12-21',
          due_time: '13:00',
          reminder: { kind: 'at_time' },
          completed_at: '2026-12-21T07:30:00Z',
          updated_at: '2026-12-21T07:30:00Z',
          version: 2,
        },
      ];

      harness.queryClient.setQueryData(['tasks', 'list', 'all', 'UTC'], baseTasks);
      await harness.controller.refresh({ reason: 'launch' });

      const scheduled = harness.notifications
        .getScheduledLocalIds()
        .map((id) => harness.notifications.getScheduledRequest(id)!)
        .sort((a, b) => a.triggerAtMs - b.triggerAtMs);

      expect(
        scheduled.map((r) => ({
          id: r.data.target_id,
          triggerIso: new Date(r.triggerAtMs).toISOString(),
          url: r.data.url,
          channelId: r.channelId,
        })),
      ).toEqual([
        {
          id: 'tsk_onday',
          triggerIso: '2026-12-21T09:30:00.000Z',
          url: '/tasks/T-04',
          channelId: LOCAL_REMINDER_CHANNELS.tasks,
        },
        {
          id: 'tsk_sub',
          triggerIso: '2026-12-21T10:30:00.000Z',
          url: '/tasks/T-02',
          channelId: LOCAL_REMINDER_CHANNELS.tasks,
        },
        {
          id: 'tsk_at',
          triggerIso: '2026-12-21T11:00:00.000Z',
          url: '/tasks/T-01',
          channelId: LOCAL_REMINDER_CHANNELS.tasks,
        },
        {
          id: 'tsk_returned',
          triggerIso: '2026-12-21T17:00:00.000Z',
          url: '/tasks/T-06',
          channelId: LOCAL_REMINDER_CHANNELS.tasks,
        },
        {
          id: 'tsk_daybefore',
          triggerIso: '2026-12-21T18:00:00.000Z',
          url: '/tasks/T-05',
          channelId: LOCAL_REMINDER_CHANNELS.tasks,
        },
        {
          id: 'tsk_days',
          triggerIso: '2026-12-22T14:00:00.000Z',
          url: '/tasks/T-03',
          channelId: LOCAL_REMINDER_CHANNELS.tasks,
        },
      ]);

      // End-to-end tap normalization AND link-router target resolution (L2)!
      const tap = normalizeLocalNotificationTap({
        notification: {
          request: {
            identifier: scheduled[0]!.identifier,
            content: {
              title: scheduled[0]!.title,
              body: scheduled[0]!.body,
              data: scheduled[0]!.data,
            },
          },
        },
      });
      const target = resolvePushTargetFields({
        url: tap?.url,
        eventType: tap?.eventType,
        targetKind: tap?.targetKind,
        targetId: tap?.targetId,
        label: tap?.title,
      });
      expect(target).toEqual({
        kind: 'task',
        appId: 'tasks',
        id: 'tsk_onday',
        label: 'Water plants',
        canonicalPath: '/tasks/tsk_onday',
      });

      // Completing tsk_at, rescheduling tsk_onday, and archiving tsk_days cancel old alerts!
      harness.queryClient.setQueryData(['tasks', 'detail', 'tsk_at'], {
        ...baseTasks[0],
        completed_at: '2026-12-21T08:05:00Z',
        updated_at: '2026-12-21T08:05:00Z',
        version: 2,
      });
      harness.queryClient.setQueryData(['tasks', 'detail', 'tsk_onday'], {
        ...baseTasks[2],
        reminder: { kind: 'on_day', time: '12:15' },
        updated_at: '2026-12-21T08:06:00Z',
        version: 2,
      });
      harness.queryClient.setQueryData(['tasks', 'paged', 'archive', 'UTC', 50], {
        pages: [
          {
            items: [
              {
                ...baseTasks[1],
                archived_at: '2026-12-21T08:07:00Z',
                updated_at: '2026-12-21T08:07:00Z',
                version: 2,
              },
            ],
          },
        ],
        pageParams: [undefined],
      });

      await harness.controller.refresh({ reason: 'sync' });
      const afterIds = harness.notifications.getScheduledLocalIds();
      expect(afterIds.some((id) => id.includes(':tsk_at:'))).toBe(false);
      expect(afterIds.some((id) => id.includes(':tsk_days:'))).toBe(false);
      const rescheduledOnDay = afterIds.find((id) => id.includes(':tsk_onday:'));
      expect(rescheduledOnDay).toBeDefined();
      expect(
        new Date(harness.notifications.getScheduledRequest(rescheduledOnDay!)!.triggerAtMs).toISOString(),
      ).toBe('2026-12-21T12:15:00.000Z');
    } finally {
      harness.controller.dispose();
      harness.queryClient.clear();
    }
  });

  it('schedules Mail Follow-up Reminders with end-to-end tap resolution, cancels done/cancelled/rescheduled items, and honors grouping', async () => {
    const harness = createTestHarness({
      nowIso: '2026-12-21T10:00:00Z',
    });

    try {
      seedPreferences(harness.queryClient, {
        mail_conversation_grouping: true,
      });

      harness.queryClient.setQueryData(['mail', 'follow-ups'], {
        due: [],
        waiting: [
          {
            id: 'mfu_1',
            account_id: 'mac_1',
            status: 'pending',
            remind_at: '2026-12-21T15:00:00Z',
            subject: 'Contract signature',
            snippet: '',
            thread_id: 'thr_100',
            sent_message_id: 'msg_100',
            to: [{ name: 'Jordan Lee', address: 'jordan@example.test' }],
            created_at: '2026-12-20T10:00:00Z',
            updated_at: '2026-12-20T10:00:00Z',
          },
          {
            id: 'mfu_no_msg',
            account_id: 'mac_1',
            status: 'pending',
            remind_at: '2026-12-21T16:00:00Z',
            subject: '',
            snippet: 'Waiting for reply',
            to: [],
            created_at: '2026-12-20T10:00:00Z',
            updated_at: '2026-12-20T10:00:00Z',
          },
          {
            id: 'mfu_done',
            account_id: 'mac_1',
            status: 'done',
            remind_at: '2026-12-21T17:00:00Z',
            subject: 'Already replied',
            to: [],
            created_at: '2026-12-20T10:00:00Z',
            updated_at: '2026-12-20T10:00:00Z',
          },
        ],
        due_count: 0,
        waiting_count: 2,
      });

      await harness.controller.refresh({ reason: 'launch' });

      const reqs = harness.notifications
        .getScheduledLocalIds()
        .map((id) => harness.notifications.getScheduledRequest(id)!)
        .sort((a, b) => a.triggerAtMs - b.triggerAtMs);

      expect(reqs).toHaveLength(2);
      expect(reqs[0]).toMatchObject({
        title: 'Follow up: Contract signature',
        body: 'No reply from Jordan Lee',
        channelId: LOCAL_REMINDER_CHANNELS.mailFollowup,
        data: {
          event_type: 'mail_followup',
          target_kind: 'mail_thread',
          target_id: 'thr_100',
          url: '/mail?view=follow_ups&message=thr_100',
        },
      });
      expect(reqs[1]).toMatchObject({
        title: 'Follow-up reminder',
        body: 'Waiting for reply',
        data: {
          event_type: 'mail_followup',
          target_kind: 'mail_followup',
          target_id: 'mfu_no_msg',
          url: '/mail?view=follow_ups',
        },
      });

      // End-to-end tap normalization AND link-router target resolution (L2)!
      const tap = normalizeLocalNotificationTap({
        notification: {
          request: {
            identifier: reqs[0]!.identifier,
            content: {
              title: reqs[0]!.title,
              body: reqs[0]!.body,
              data: reqs[0]!.data,
            },
          },
        },
      });
      const target = resolvePushTargetFields({
        url: tap?.url,
        eventType: tap?.eventType,
        targetKind: tap?.targetKind,
        targetId: tap?.targetId,
        label: tap?.title,
      });
      expect(target).toEqual({
        kind: 'email-thread',
        appId: 'email',
        id: 'thr_100',
        view: 'follow_ups',
        label: 'Follow up: Contract signature',
        canonicalPath: '/mail/threads/thr_100',
      });

      harness.queryClient.setQueryData(['mail', 'follow-ups'], {
        due: [],
        waiting: [
          {
            id: 'mfu_1',
            account_id: 'mac_1',
            status: 'cancelled',
            remind_at: '2026-12-21T15:00:00Z',
            subject: 'Contract signature',
            thread_id: 'thr_100',
            to: [],
            created_at: '2026-12-20T10:00:00Z',
            updated_at: '2026-12-21T10:05:00Z',
          },
          {
            id: 'mfu_no_msg',
            account_id: 'mac_1',
            status: 'pending',
            remind_at: '2026-12-22T09:00:00Z',
            subject: 'Updated subject',
            snippet: 'Waiting for reply',
            to: [],
            created_at: '2026-12-20T10:00:00Z',
            updated_at: '2026-12-21T10:05:00Z',
          },
        ],
        due_count: 0,
        waiting_count: 1,
      });

      await harness.controller.refresh({ reason: 'sync' });
      const afterIds = harness.notifications.getScheduledLocalIds();
      expect(afterIds).toHaveLength(1);
      expect(afterIds[0]).toContain(':mfu_no_msg:');
      expect(
        new Date(harness.notifications.getScheduledRequest(afterIds[0]!)!.triggerAtMs).toISOString(),
      ).toBe('2026-12-22T09:00:00.000Z');
    } finally {
      harness.controller.dispose();
      harness.queryClient.clear();
    }
  });

  it('caps cleanly under iOS 64-pending-notification ceiling, reserves headroom for Wave 1 waiting-mail alerts, and shifts window forward on refresh', async () => {
    const waitingAlerts = Array.from({ length: 12 }, (_, idx) => ({
      identifier: `outpost-waiting-mail-send:pc_${idx + 1}`,
      data: { kind: 'waiting_mail_send', pendingChangeId: `pc_${idx + 1}` },
    }));

    const harness = createTestHarness({
      nowIso: '2026-12-21T08:00:00Z',
      initialScheduled: waitingAlerts,
    });

    try {
      seedPreferences(harness.queryClient);

      const tasks = Array.from({ length: 80 }, (_, idx) => {
        const triggerMs = Date.parse('2026-12-21T09:00:00Z') + idx * 15 * 60_000;
        const iso = new Date(triggerMs).toISOString();
        return {
          id: `tsk_cap_${String(idx + 1).padStart(3, '0')}`,
          ref: `T-${idx + 1}`,
          title: `Reminder #${idx + 1}`,
          due_date: iso.slice(0, 10),
          due_time: iso.slice(11, 16),
          reminder: { kind: 'at_time' as const },
          updated_at: '2026-12-21T07:00:00Z',
          version: 1,
        };
      });
      harness.queryClient.setQueryData(['tasks', 'list', 'upcoming', 'UTC'], tasks);

      await harness.controller.refresh({ reason: 'launch' });

      const localIds = harness.notifications.getScheduledLocalIds();
      expect(localIds).toHaveLength(IOS_MAX_PENDING_LOCAL_NOTIFICATIONS - 12);
      expect(harness.notifications.getScheduledIds()).toHaveLength(
        IOS_MAX_PENDING_LOCAL_NOTIFICATIONS,
      );

      const scheduledTaskIds = localIds
        .map((id) => harness.notifications.getScheduledRequest(id)!)
        .sort((a, b) => a.triggerAtMs - b.triggerAtMs)
        .map((r) => r.data.target_id);
      expect(scheduledTaskIds[0]).toBe('tsk_cap_001');
      expect(scheduledTaskIds[51]).toBe('tsk_cap_052');

      for (const w of waitingAlerts) {
        expect(harness.notifications.getScheduledIds()).toContain(w.identifier);
      }

      harness.clock.setIso('2026-12-21T10:05:00Z');
      await harness.controller.refresh({ reason: 'background_refresh' });
      const shiftedTaskIds = harness.notifications
        .getScheduledLocalIds()
        .map((id) => harness.notifications.getScheduledRequest(id)!)
        .sort((a, b) => a.triggerAtMs - b.triggerAtMs)
        .map((r) => r.data.target_id);
      expect(shiftedTaskIds).toHaveLength(52);
      expect(shiftedTaskIds[0]).toBe('tsk_cap_006');
      expect(shiftedTaskIds[51]).toBe('tsk_cap_057');
      expect(harness.notifications.cancelAllCalls).not.toHaveBeenCalled();
    } finally {
      harness.controller.dispose();
      harness.queryClient.clear();
    }
  });

  it('reserves default 8-slot headroom (56 local max) when no waiting-mail alerts are currently scheduled', async () => {
    const harness = createTestHarness({
      nowIso: '2026-12-21T08:00:00Z',
    });

    try {
      seedPreferences(harness.queryClient);
      const tasks = Array.from({ length: 70 }, (_, idx) => {
        const triggerMs = Date.parse('2026-12-21T09:00:00Z') + idx * 10 * 60_000;
        const iso = new Date(triggerMs).toISOString();
        return {
          id: `tsk_headroom_${idx + 1}`,
          ref: `T-${idx + 1}`,
          title: `Task ${idx + 1}`,
          due_date: iso.slice(0, 10),
          due_time: iso.slice(11, 16),
          reminder: { kind: 'at_time' as const },
          updated_at: '2026-12-21T07:00:00Z',
          version: 1,
        };
      });
      harness.queryClient.setQueryData(['tasks', 'list', 'upcoming', 'UTC'], tasks);

      await harness.controller.refresh({ reason: 'launch' });
      expect(harness.notifications.getScheduledLocalIds()).toHaveLength(
        DEFAULT_MAX_LOCAL_REMINDERS,
      );
      expect(DEFAULT_MAX_LOCAL_REMINDERS).toBeLessThan(IOS_MAX_PENDING_LOCAL_NOTIFICATIONS);
    } finally {
      harness.controller.dispose();
      harness.queryClient.clear();
    }
  });

  it('matches real Web task-reminder and per-occurrence calendar dismissals without silencing future recurring occurrences (M1)', async () => {
    const harness = createTestHarness({
      nowIso: '2026-12-21T10:00:00Z',
      lookaheadDays: 3,
    });

    try {
      seedPreferences(harness.queryClient);

      harness.queryClient.setQueryData(['tasks', 'list', 'today', 'UTC'], [
        {
          id: 'tsk_d1',
          ref: 'T-20',
          title: 'Dismissable task',
          due_date: '2026-12-21',
          due_time: '15:00',
          reminder: { kind: 'at_time' },
          updated_at: '2026-12-21T09:00:00Z',
          version: 1,
        },
      ]);

      harness.queryClient.setQueryData(['calendar', 'event', 'evt_rec_dismiss', ''], {
        id: 'evt_rec_dismiss',
        calendar_id: 'cal_1',
        summary: 'Daily Check-in',
        start: '2026-12-21T14:00:00Z',
        end: '2026-12-21T14:30:00Z',
        wall_start: '2026-12-21T14:00:00',
        timezone: 'UTC',
        recurring: true,
        alarm_offsets: [{ minutes_before: 10, position: 1 }],
        other_alarms: 0,
        etag: '"d1"',
        icalendar: [
          'BEGIN:VCALENDAR',
          'BEGIN:VEVENT',
          'SUMMARY:Daily Check-in',
          'DTSTART:20261221T140000Z',
          'DTEND:20261221T143000Z',
          'RRULE:FREQ=DAILY;COUNT=2',
          'BEGIN:VALARM',
          'ACTION:DISPLAY',
          'TRIGGER:-PT10M',
          'END:VALARM',
          'END:VEVENT',
          'END:VCALENDAR',
        ].join('\r\n'),
      });

      await harness.controller.refresh({ reason: 'launch' });
      expect(harness.notifications.getScheduledLocalIds()).toHaveLength(3);

      // Dismiss ONLY the task reminder and the FIRST recurring occurrence using exact Web formats!
      const taskDueMs = Date.parse('2026-12-21T15:00:00Z');
      const occ1AlarmMs = Date.parse('2026-12-21T13:50:00Z');
      harness.queryClient.setQueryData(NOTIFICATION_DISMISSALS_QUERY_KEY, {
        items: [
          {
            item_id: `task-reminder:${JSON.stringify(['tsk_d1', '2026-12-21T15:00:00Z'])}`,
            revision: String(taskDueMs),
            notification_tag: 'outpost-task-tsk_d1',
            dismissed_at: '2026-12-21T10:05:00Z',
          },
          {
            item_id: `calendar:${JSON.stringify(['evt_rec_dismiss', '2026-12-21T14:00:00Z', '2026-12-21T13:50:00Z'])}`,
            revision: String(occ1AlarmMs),
            notification_tag: 'outpost-calendar-evt_rec_dismiss-2026-12-21T14:00:00Z',
            dismissed_at: '2026-12-21T10:05:00Z',
          },
        ],
      });
      await harness.controller.refresh({ reason: 'sync' });

      // Task & first recurring occurrence are cancelled, while SECOND recurring occurrence (Dec 22) stays scheduled!
      const remaining = harness.notifications
        .getScheduledLocalIds()
        .map((id) => harness.notifications.getScheduledRequest(id)!);
      expect(remaining).toHaveLength(1);
      expect(remaining[0]!.data.occurrence).toBe('2026-12-22T14:00:00Z');

      // Rescheduling the task to a new due time resurfaces it (new revision !== old revision)!
      harness.queryClient.setQueryData(['tasks', 'list', 'today', 'UTC'], [
        {
          id: 'tsk_d1',
          ref: 'T-20',
          title: 'Dismissable task',
          due_date: '2026-12-21',
          due_time: '16:30',
          reminder: { kind: 'at_time' },
          updated_at: '2026-12-21T10:10:00Z',
          version: 2,
        },
      ]);
      await harness.controller.refresh({ reason: 'sync' });
      expect(harness.notifications.getScheduledLocalIds()).toHaveLength(2);
    } finally {
      harness.controller.dispose();
      harness.queryClient.clear();
    }
  });

  it('reads cache.db snapshots at most once, never resurrects removed QueryClient entries, and ignores routine mail message sync events (H2/M4)', async () => {
    const harness = createTestHarness({
      nowIso: '2026-12-21T10:00:00Z',
    });

    try {
      (harness.storage.cache.listQuerySnapshots as jest.Mock).mockResolvedValue([
        {
          queryHash: '["me","preferences"]',
          queryKey: ['me', 'preferences'],
          data: {
            calendar_desktop_notifications: false,
            tasks_desktop_notifications: true,
            mail_followup_desktop_notifications: false,
            mail_desktop_notifications: false,
            calendar_timezone: 'UTC',
            tasks_date_reminder_time: '09:00',
          },
          dataUpdatedAt: 100,
          etag: null,
          latestSeq: null,
          persistedAt: '2026-12-21T09:00:00Z',
        },
        {
          queryHash: '["tasks","list","today","UTC"]',
          queryKey: ['tasks', 'list', 'today', 'UTC'],
          data: [
            {
              id: 'tsk_from_cache_db',
              ref: 'T-50',
              title: 'Persisted task',
              due_date: '2026-12-21',
              due_time: '13:00',
              reminder: { kind: 'at_time' },
              updated_at: '2026-12-21T09:00:00Z',
              version: 1,
            },
          ],
          dataUpdatedAt: 100,
          etag: null,
          latestSeq: null,
          persistedAt: '2026-12-21T09:00:00Z',
        },
      ]);

      await harness.controller.refresh({ reason: 'background_refresh' });
      expect(harness.notifications.getScheduledLocalIds()).toHaveLength(1);
      expect(harness.storage.cache.listQuerySnapshots).toHaveBeenCalledTimes(1);

      // Subsequent refreshes NEVER re-read cache.db!
      await harness.controller.refresh({ reason: 'foreground' });
      expect(harness.storage.cache.listQuerySnapshots).toHaveBeenCalledTimes(1);

      // Routine incoming mail message sync event does NOT trigger a refresh!
      const getScheduledBefore = (
        harness.notifications.adapter.getAllScheduledNotificationsAsync as jest.Mock
      ).mock.calls.length;
      harness.emitSyncChanges([
        {
          seq: 42,
          pillar: 'mail',
          resource_type: 'message',
          resource_id: 'msg_new_1',
          op: 'upsert',
        },
      ]);
      await Promise.resolve();
      await Promise.resolve();
      expect(
        (harness.notifications.adapter.getAllScheduledNotificationsAsync as jest.Mock).mock.calls
          .length,
      ).toBe(getScheduledBefore);

      // Removing a query from QueryClient MUST NOT resurrect its old cache.db snapshot!
      harness.queryClient.setQueryData(['tasks', 'list', 'today', 'UTC'], [
        {
          id: 'tsk_from_cache_db',
          ref: 'T-50',
          title: 'Persisted task',
          due_date: '2026-12-21',
          due_time: '13:00',
          reminder: { kind: 'at_time' },
          updated_at: '2026-12-21T09:00:00Z',
          version: 1,
        },
      ]);
      harness.queryClient.removeQueries({
        queryKey: ['tasks', 'list', 'today', 'UTC'],
        exact: true,
      });
      await harness.controller.refresh({ reason: 'sync' });
      expect(harness.notifications.getScheduledLocalIds()).toEqual([]);
    } finally {
      harness.controller.dispose();
      harness.queryClient.clear();
    }
  });

  it('prevents duplicate alerts if remotePushCoverage becomes active mid-flight during scheduling', async () => {
    const harness = createTestHarness({
      nowIso: '2026-12-21T10:00:00Z',
    });

    try {
      seedPreferences(harness.queryClient);
      harness.queryClient.setQueryData(['tasks', 'list', 'today', 'UTC'], [
        {
          id: 'tsk_race_1',
          ref: 'T-99',
          title: 'Race check',
          due_date: '2026-12-21',
          due_time: '12:00',
          reminder: { kind: 'at_time' },
          updated_at: '2026-12-21T09:00:00Z',
          version: 1,
        },
      ]);

      let releaseSchedule: (() => void) | null = null;
      const originalSchedule = harness.notifications.adapter.scheduleNotificationAsync;
      (
        harness.notifications.adapter as {
          scheduleNotificationAsync: WaitingReminderNotificationsAdapter['scheduleNotificationAsync'];
        }
      ).scheduleNotificationAsync = jest.fn(async (req) => {
        const id = await originalSchedule(req);
        await new Promise<void>((resolve) => {
          releaseSchedule = resolve;
        });
        return id;
      });

      const refreshPromise = harness.controller.refresh({ reason: 'launch' });

      for (let i = 0; i < 10 && !releaseSchedule; i++) {
        await Promise.resolve();
      }
      expect(releaseSchedule).not.toBeNull();

      harness.push.emit({
        instancePushStatus: 'enabled',
        registrationState: 'active',
        remotePushCoverage: 'active',
      });
      releaseSchedule!();
      await refreshPromise;
      await harness.controller.refresh({ reason: 'push_state_change' });

      expect(harness.notifications.getScheduledLocalIds()).toEqual([]);
      expect(harness.notifications.cancelAllCalls).not.toHaveBeenCalled();
    } finally {
      harness.controller.dispose();
      harness.queryClient.clear();
    }
  });

  it('does not churn unchanged scheduled alerts on repeat refresh, and reschedules when title changes at the same time', async () => {
    const harness = createTestHarness({
      nowIso: '2026-12-21T10:00:00Z',
    });

    try {
      seedPreferences(harness.queryClient);
      harness.queryClient.setQueryData(['calendar', 'event', 'evt_rename', ''], {
        id: 'evt_rename',
        calendar_id: 'cal_1',
        summary: 'Draft Title',
        start: '2026-12-21T14:00:00Z',
        end: '2026-12-21T15:00:00Z',
        wall_start: '2026-12-21T14:00:00',
        timezone: 'UTC',
        recurring: false,
        alarm_offsets: [{ minutes_before: 10, position: 1 }],
        other_alarms: 0,
        icalendar: '',
        etag: '"r1"',
      });

      await harness.controller.refresh({ reason: 'launch' });
      expect(harness.notifications.scheduleCalls).toHaveLength(1);
      expect(harness.notifications.cancelCalls).toHaveLength(0);

      await harness.controller.refresh({ reason: 'foreground' });
      expect(harness.notifications.scheduleCalls).toHaveLength(1);
      expect(harness.notifications.cancelCalls).toHaveLength(0);

      harness.queryClient.setQueryData(['calendar', 'event', 'evt_rename', ''], {
        id: 'evt_rename',
        calendar_id: 'cal_1',
        summary: 'Final Title',
        start: '2026-12-21T14:00:00Z',
        end: '2026-12-21T15:00:00Z',
        wall_start: '2026-12-21T14:00:00',
        timezone: 'UTC',
        recurring: false,
        alarm_offsets: [{ minutes_before: 10, position: 1 }],
        other_alarms: 0,
        icalendar: '',
        etag: '"r2"',
      });
      await harness.controller.refresh({ reason: 'sync' });
      expect(harness.notifications.scheduleCalls).toHaveLength(2);
      expect(harness.notifications.cancelCalls).toHaveLength(1);
      const id = harness.notifications.getScheduledLocalIds()[0]!;
      expect(harness.notifications.getScheduledRequest(id)?.title).toBe('Final Title');
    } finally {
      harness.controller.dispose();
      harness.queryClient.clear();
    }
  });

  it('ignores settings/push_device SSE events so push registration churn does not trigger unrelated local-reminder refreshes (#1328)', async () => {
    const harness = createTestHarness({
      nowIso: '2026-12-21T08:00:00Z',
      onApiGet: async (path) => {
        if (path === '/api/v1/me/preferences') {
          return {
            response: { ok: true, status: 200 },
            data: {
              calendar_desktop_notifications: true,
              tasks_desktop_notifications: true,
              mail_followup_desktop_notifications: true,
            },
          };
        }
        return { response: { ok: true, status: 200 }, data: { items: [], events: [], tasks: [] } };
      },
    });

    try {
      seedPreferences(harness.queryClient);
      await harness.controller.refresh({ reason: 'launch' });
      // Drain any microtask-coalesced refresh triggered by seedPreferences.
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      const callsAfterLaunch = harness.apiGetCalls.length;

      harness.emitSyncChanges([
        {
          seq: 201,
          pillar: 'settings',
          resource_type: 'push_device',
          resource_id: 'mpd_live_1',
          op: 'upsert',
        },
      ]);
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(harness.apiGetCalls.length).toBe(callsAfterLaunch);

      // Contrast: real settings/preferences changes still trigger a local-reminders refresh.
      harness.emitSyncChanges([
        {
          seq: 202,
          pillar: 'settings',
          resource_type: 'preferences',
          resource_id: 'prefs',
          op: 'upsert',
        },
      ]);
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(harness.apiGetCalls.length).toBeGreaterThan(callsAfterLaunch);
    } finally {
      harness.controller.dispose();
      harness.queryClient.clear();
    }
  });

  it('registers the default local-reminders factory automatically via register-local-reminders.ts', () => {
    expect(getRegisteredLocalRemindersFactory()).not.toBeNull();
    const unregister = registerDefaultLocalReminders();
    expect(getRegisteredLocalRemindersFactory()).not.toBeNull();
    unregister();
    expect(getRegisteredLocalRemindersFactory()).toBeNull();
    registerDefaultLocalReminders();
    expect(getRegisteredLocalRemindersFactory()).not.toBeNull();
  });
});
