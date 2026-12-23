import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createOutpostClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import {
  createAuthStore,
  createMemoryAuthStoreBridge,
  MOBILE_CAPABILITIES,
} from '../auth';
import { AUTH_LOCK_TIMEOUT_ERROR_CODE } from '../auth/store';
import type { AuthCredentialRecord, TerminalWipeEvent } from '../core/contracts';
import {
  buildStorageLayout,
  createDurableMailStagingStore,
  openCacheDatabase,
  openDurableDatabase,
  type DurableMailStagingStore,
  type DurableStore,
} from '../storage';
import { createNodeBinaryFileStore, createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import { runBackgroundReadPrefetch } from '../sync/background-prefetch';
import { createMailBackgroundPrefetchRunner } from '../sync/background-prefetch-fetchers';
import type { SyncClock, SyncTimerHandle } from '../sync/types';
import {
  BACKGROUND_MAIL_SEND_TASK_NAME,
  BACKGROUND_TASK_RESULT,
  BACKGROUND_TASK_STATUS,
  defineBackgroundMailSendTask,
  isLiveStorageOpening,
  markLiveStorageOpening,
  registerBackgroundMailSendTask,
  runBackgroundMailSendPass,
  runPushNewMailBackgroundWake,
  runUnifiedBackgroundRefresh,
  setActiveBackgroundMailSendProvider,
  setActiveBackgroundRefreshProvider,
  setBackgroundForegroundStateReader,
  unregisterBackgroundMailSendTask,
  waitForHeadlessStorageIdle,
  type BackgroundMailSendTaskAdapter,
  type BackgroundTaskExecutionBody,
  type BackgroundTaskExpirationEvent,
} from './background-mail-send';
import {
  BACKGROUND_REFRESH_LOCK_TIMEOUT_MS,
  parseBackgroundRefreshTrigger,
  parsePushNewMailWakePayload,
} from './background-refresh';
import { createPendingChangesEngine } from './engine';
import {
  enqueueMailTriageAction,
  enqueueOfflineDraftChain,
  MAIL_PENDING_ACTIONS,
  MAIL_QUEUE_ERROR_CODES,
  MAIL_SEND_AUTO_REPLAY_WINDOW_MS,
  registerMailReplayRules,
} from './mail-replay-rules';
import { createPendingChangesRegistry } from './registry';
import {
  WAITING_MAIL_REMINDER_DELAY_MS,
  WAITING_MAIL_REMINDER_MESSAGE,
  buildWaitingMailReminderId,
  createWaitingMailReminderController,
  type NotificationPermissionSnapshot,
  type ScheduledWaitingNotification,
  type WaitingReminderNotificationsAdapter,
} from './waiting-reminder';

function createFakeClock(initialIso = '2026-12-19T12:00:00.000Z') {
  let currentMs = Date.parse(initialIso);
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
    now: () => currentMs,
    advanceMs(ms: number) {
      currentMs += ms;
    },
  };
}

interface FakeScheduledNotification {
  readonly identifier: string;
  readonly title: string;
  readonly body: string;
  readonly triggerAtMs: number;
  readonly delaySeconds: number;
  readonly channelId: string;
  readonly data: Readonly<Record<string, unknown>>;
}

function createFakeNotificationsAdapter(options?: {
  readonly initialPermission?: NotificationPermissionSnapshot;
  readonly requestResult?: NotificationPermissionSnapshot;
  readonly throwOnRequest?: Error;
}) {
  let permission: NotificationPermissionSnapshot = options?.initialPermission ?? {
    granted: false,
    canAskAgain: true,
    status: 'undetermined',
  };
  const scheduled = new Map<string, FakeScheduledNotification>();
  let getPermissionCalls = 0;
  let requestPermissionCalls = 0;
  let cancelAllCalls = 0;
  let dismissAllCalls = 0;
  const cancelledIds: string[] = [];

  const adapter: WaitingReminderNotificationsAdapter = {
    async getPermissionsAsync() {
      getPermissionCalls += 1;
      return { ...permission };
    },
    async requestPermissionsAsync() {
      requestPermissionCalls += 1;
      if (options?.throwOnRequest) {
        throw options.throwOnRequest;
      }
      permission = options?.requestResult ?? {
        granted: true,
        canAskAgain: true,
        status: 'granted',
      };
      return { ...permission };
    },
    async scheduleNotificationAsync(request) {
      scheduled.set(request.identifier, { ...request });
      return request.identifier;
    },
    async cancelScheduledNotificationAsync(identifier) {
      cancelledIds.push(identifier);
      scheduled.delete(identifier);
    },
    async getAllScheduledNotificationsAsync(): Promise<readonly ScheduledWaitingNotification[]> {
      return [...scheduled.values()].map((item) => ({
        identifier: item.identifier,
        data: { ...item.data },
      }));
    },
    async cancelAllScheduledNotificationsAsync() {
      cancelAllCalls += 1;
      scheduled.clear();
    },
    async dismissAllNotificationsAsync() {
      dismissAllCalls += 1;
    },
  };

  return {
    adapter,
    scheduled,
    cancelledIds,
    getPermissionCalls: () => getPermissionCalls,
    requestPermissionCalls: () => requestPermissionCalls,
    cancelAllCalls: () => cancelAllCalls,
    dismissAllCalls: () => dismissAllCalls,
  };
}

describe('Contextual ~2h waiting-mail local reminder (#1089)', () => {
  it('never requests notification permission before an offline send is queued, then schedules ~2h ahead on first offline queue and cancels immediately on send or cancel', async () => {
    const fakeClock = createFakeClock('2026-12-19T12:00:00.000Z');
    const notifications = createFakeNotificationsAdapter();

    const controller = createWaitingMailReminderController({
      adapter: notifications.adapter,
      clock: fakeClock.clock,
    });

    // Zero permission checks or prompts on creation (launch / sign-in).
    expect(notifications.getPermissionCalls()).toBe(0);
    expect(notifications.requestPermissionCalls()).toBe(0);

    // Online send must NOT prompt for notification permission or schedule a reminder.
    const onlineResult = await controller.scheduleForQueuedEmail({
      pendingChangeId: 'chg_online_1',
      localDraftId: 'local_online_1',
      isOffline: false,
    });
    expect(onlineResult.status).toBe('skipped_online');
    expect(notifications.getPermissionCalls()).toBe(0);
    expect(notifications.requestPermissionCalls()).toBe(0);
    expect(notifications.scheduled.size).toBe(0);

    // First offline queued email requests permission in context and schedules ~2h ahead.
    const queuedResult = await controller.scheduleForQueuedEmail({
      pendingChangeId: 'chg_send_1',
      localDraftId: 'local_draft_1',
      itemKey: 'mail_draft:local_draft_1',
      isOffline: true,
    });
    expect(queuedResult).toEqual({
      status: 'scheduled',
      notificationId: buildWaitingMailReminderId('chg_send_1'),
      triggerAtMs: fakeClock.now() + WAITING_MAIL_REMINDER_DELAY_MS,
    });
    expect(notifications.requestPermissionCalls()).toBe(1);

    const entry = notifications.scheduled.get(buildWaitingMailReminderId('chg_send_1'));
    expect(entry).toBeDefined();
    expect(entry?.body).toBe(WAITING_MAIL_REMINDER_MESSAGE);
    expect(entry?.body).toBe('Email waiting to send — open Outpost to finish sending');
    expect(entry?.triggerAtMs).toBe(Date.parse('2026-12-19T14:00:00.000Z'));
    expect(entry?.delaySeconds).toBe(7200);

    // Cancel immediately when sent or cancelled/edited.
    await controller.cancelForQueuedEmail({ pendingChangeId: 'chg_send_1' });
    expect(notifications.scheduled.size).toBe(0);
    expect(notifications.cancelledIds).toContain(buildWaitingMailReminderId('chg_send_1'));
  });

  it('degrades gracefully to the in-app Waiting to send row without errors when notification permission is denied', async () => {
    const fakeClock = createFakeClock('2026-12-19T12:00:00.000Z');
    const notifications = createFakeNotificationsAdapter({
      requestResult: { granted: false, canAskAgain: false, status: 'denied' },
    });

    const controller = createWaitingMailReminderController({
      adapter: notifications.adapter,
      clock: fakeClock.clock,
    });

    const first = await controller.scheduleForQueuedEmail({
      pendingChangeId: 'chg_denied_1',
      localDraftId: 'local_denied_1',
      isOffline: true,
    });
    expect(first).toEqual({
      status: 'permission_denied',
      fallbackToInAppRow: true,
    });
    expect(notifications.requestPermissionCalls()).toBe(1);
    expect(notifications.scheduled.size).toBe(0);

    // Subsequent offline queues do not nag with repeated permission prompts.
    const second = await controller.scheduleForQueuedEmail({
      pendingChangeId: 'chg_denied_2',
      localDraftId: 'local_denied_2',
      isOffline: true,
    });
    expect(second).toEqual({
      status: 'permission_denied',
      fallbackToInAppRow: true,
    });
    expect(notifications.requestPermissionCalls()).toBe(1);
    expect(notifications.scheduled.size).toBe(0);
  });

  it('cancels notifications by localDraftId on edit/cancel and wipes all scheduled notifications on sign-out', async () => {
    const fakeClock = createFakeClock('2026-12-19T12:00:00.000Z');
    const notifications = createFakeNotificationsAdapter({
      initialPermission: { granted: true, canAskAgain: true, status: 'granted' },
    });

    const controller = createWaitingMailReminderController({
      adapter: notifications.adapter,
      clock: fakeClock.clock,
    });

    await controller.scheduleForQueuedEmail({
      pendingChangeId: 'chg_send_a',
      localDraftId: 'local_a',
      itemKey: 'mail_draft:local_a',
      isOffline: true,
    });
    await controller.scheduleForQueuedEmail({
      pendingChangeId: 'chg_send_b',
      localDraftId: 'local_b',
      itemKey: 'mail_draft:local_b',
      isOffline: true,
    });
    expect(notifications.scheduled.size).toBe(2);

    // Cancel by localDraftId (e.g. User taps Edit/Cancel on the draft).
    await controller.cancelForQueuedEmail({ localDraftId: 'local_a' });
    expect(notifications.scheduled.has(buildWaitingMailReminderId('chg_send_a'))).toBe(false);
    expect(notifications.scheduled.has(buildWaitingMailReminderId('chg_send_b'))).toBe(true);

    // Sign-out wipe cancels all remaining notifications and dismisses presented ones.
    await controller.cancelAll();
    expect(notifications.scheduled.size).toBe(0);
    expect(notifications.cancelAllCalls()).toBe(1);
    expect(notifications.dismissAllCalls()).toBe(1);
  });
});

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': status >= 400 ? 'application/problem+json' : 'application/json',
      ...headers,
    },
  });
}

function makeAuthRecord(
  nowMs: number,
  overrides: Partial<AuthCredentialRecord> = {},
): AuthCredentialRecord {
  return {
    instanceUrl: 'https://mail.example.test',
    clientId: 'outpost-mobile',
    familyId: 'oaf_bg_1',
    refreshToken: 'ref_initial_1',
    accessToken: 'acc_expired_1',
    // Expired 5 minutes ago so outpost-auth-store MUST run serialized refresh!
    accessExpiresAt: new Date(nowMs - 5 * 60_000).toISOString(),
    pendingAttemptId: null,
    ...overrides,
  };
}

function createFakeBackgroundTaskAdapter(options?: {
  readonly status?: number;
}) {
  const definedTasks = new Map<string, (body?: BackgroundTaskExecutionBody) => Promise<number>>();
  const registeredTasks = new Map<
    string,
    {
      readonly minimumInterval?: number;
      readonly processingInterval?: number;
      readonly processingRequiresExternalPower?: boolean;
    }
  >();
  const expirationListeners = new Set<(event?: BackgroundTaskExpirationEvent) => void>();
  let registerCalls = 0;
  let unregisterCalls = 0;

  const adapter: BackgroundMailSendTaskAdapter = {
    defineTask(taskName, executor) {
      definedTasks.set(taskName, executor);
    },
    isTaskDefined(taskName) {
      return definedTasks.has(taskName);
    },
    async getStatusAsync() {
      return options?.status ?? BACKGROUND_TASK_STATUS.Available;
    },
    async isTaskRegisteredAsync(taskName) {
      return registeredTasks.has(taskName);
    },
    async getTaskOptionsAsync(taskName) {
      return registeredTasks.get(taskName) ?? null;
    },
    async registerTaskAsync(taskName, taskOptions) {
      registerCalls += 1;
      registeredTasks.set(taskName, taskOptions ?? {});
    },
    async unregisterTaskAsync(taskName) {
      unregisterCalls += 1;
      registeredTasks.delete(taskName);
    },
    addExpirationListener(listener) {
      expirationListeners.add(listener);
      return {
        remove: () => {
          expirationListeners.delete(listener);
        },
      };
    },
  };

  return {
    adapter,
    definedTasks,
    registeredTasks,
    emitExpired(event?: BackgroundTaskExpirationEvent) {
      for (const listener of [...expirationListeners]) {
        listener(event);
      }
    },
    registerCalls: () => registerCalls,
    unregisterCalls: () => unregisterCalls,
  };
}

describe('Background 24-hour queued email send (ADR-0036 / #1089)', () => {
  let tempDir: string;
  let durableStore: DurableStore;
  let stagingStore: DurableMailStagingStore;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-bg-mail-'));
  });

  afterEach(async () => {
    setActiveBackgroundMailSendProvider(null);
    setActiveBackgroundRefreshProvider(null);
    setBackgroundForegroundStateReader(null);
    if (durableStore) {
      await durableStore.close().catch(() => undefined);
    }
    await rm(tempDir, { recursive: true, force: true });
  });

  async function openTestStores(clock: SyncClock) {
    const layout = buildStorageLayout(
      {
        persistentBaseDir: path.join(tempDir, 'persistent'),
        cacheBaseDir: path.join(tempDir, 'cache'),
      },
      { instanceUrl: 'https://mail.example.test', userId: 'usr_1' },
    );
    durableStore = await openDurableDatabase({
      dbPath: layout.durableDbPath,
      driver: createNodeSqliteDriver(),
      now: clock.nowIso,
    });
    stagingStore = createDurableMailStagingStore({
      durableStore,
      binaryFiles: createNodeBinaryFileStore(),
      pendingUploadsDir: layout.pendingUploadsDir,
      durableFilesDir: layout.durableFilesDir,
      automaticCacheDir: layout.automaticCacheDir,
      now: clock.nowIso,
    });
  }

  it('refreshes tokens via outpost-auth-store serialized refresh, flushes <24h ordinary queued emails, and immediately cancels the ~2h local notification', async () => {
    const fakeClock = createFakeClock('2026-12-19T12:00:00.000Z');
    await openTestStores(fakeClock.clock);
    const notifications = createFakeNotificationsAdapter({
      initialPermission: { granted: true, canAskAgain: true, status: 'granted' },
    });
    const reminder = createWaitingMailReminderController({
      adapter: notifications.adapter,
      clock: fakeClock.clock,
    });

    const requests: { method: string; url: string; auth: string | null; idem: string | null }[] = [];
    const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      requests.push({
        method,
        url,
        auth: headers.get('Authorization'),
        idem: headers.get('Idempotency-Key'),
      });

      if (url.endsWith('/api/v1/oauth/token')) {
        return jsonResponse({
          access_token: 'acc_refreshed_bg_1',
          refresh_token: 'ref_rotated_bg_1',
          expires_in: 900,
          family_id: 'oaf_bg_1',
        });
      }
      if (method === 'POST' && url.endsWith('/api/v1/mail/drafts')) {
        return jsonResponse({ id: 'drf_bg_1', etag: '"etag-1"' }, 201, { ETag: '"etag-1"' });
      }
      if (method === 'POST' && url.endsWith('/api/v1/mail/drafts/drf_bg_1/send')) {
        return jsonResponse({ queued: true, message_id: 'msg_sent_1' }, 202);
      }
      return jsonResponse({ error: 'unexpected_url', url }, 404);
    }) as unknown as typeof fetch;

    const bridge = createMemoryAuthStoreBridge({
      initialRecord: makeAuthRecord(fakeClock.now()),
      initialInstallMarker: true,
      fetchImpl,
      now: fakeClock.now,
    });
    const authStore = createAuthStore({
      bridge,
      fetchImpl,
      now: fakeClock.now,
    });
    await authStore.initialize();
    authStore.updateSessionMetadata({
      userId: 'usr_1',
      capabilities: [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
    });

    // Enqueue offline draft + send at T = 12:00 (engine stopped while offline).
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
      getAppState: () => 'foreground',
    });
    const offlineEngine = createPendingChangesEngine({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      registry,
      authSession: authStore,
      clock: fakeClock.clock,
      fetchImpl,
    });
    const chain = await enqueueOfflineDraftChain(offlineEngine, stagingStore, {
      draft: {
        account_id: 'mac_1',
        to: [{ address: 'alex@example.test' }],
        subject: 'Train note',
        body_html: '<p>On the train</p>',
      },
      send: true,
    });
    await reminder.scheduleForQueuedEmail({
      pendingChangeId: chain.sendRecord!.id,
      localDraftId: chain.localDraftId,
      itemKey: chain.itemKey,
      isOffline: true,
    });
    expect(notifications.scheduled.size).toBe(1);

    // Advance 1 hour (< 24h) and execute background mail send pass.
    fakeClock.advanceMs(60 * 60 * 1_000);

    const pass = await runBackgroundMailSendPass({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      stagingStore,
      authSession: authStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
      fetchImpl,
      clock: fakeClock.clock,
      reminderController: reminder,
    });

    expect(pass.taskResult).toBe('success');
    expect(pass.refreshedToken).toBe(true);
    expect(pass.sentIds).toEqual([chain.sendRecord!.id]);
    expect(pass.expiredIds).toEqual([]);
    expect(pass.skippedCalendarInviteIds).toEqual([]);

    // Token refresh ran via outpost-auth-store, then create + send used the refreshed token.
    expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      'POST /api/v1/oauth/token',
      'POST /api/v1/mail/drafts',
      'POST /api/v1/mail/drafts/drf_bg_1/send',
    ]);
    expect(requests[1]?.auth).toBe('Bearer acc_refreshed_bg_1');
    expect(requests[2]?.auth).toBe('Bearer acc_refreshed_bg_1');
    expect(requests[1]?.idem).toBe(chain.createIdempotencyKey);
    expect(requests[2]?.idem).toBe(chain.sendIdempotencyKey);
    expect(bridge.peekRecord()?.refreshToken).toBe('ref_rotated_bg_1');

    // Queue drained and ~2h local notification cancelled immediately.
    expect(await durableStore.listPendingChanges()).toEqual([]);
    expect(notifications.scheduled.size).toBe(0);
    expect(notifications.cancelledIds).toContain(buildWaitingMailReminderId(chain.sendRecord!.id));
  });

  it('skips the pass cleanly, sending nothing, when another refresh holds the sign-in lock', async () => {
    const fakeClock = createFakeClock('2026-12-19T12:00:00.000Z');
    await openTestStores(fakeClock.clock);
    const fetchImpl = jest.fn(async () => jsonResponse({ error: 'unexpected' }, 500)) as unknown as typeof fetch;
    const bridge = createMemoryAuthStoreBridge({
      initialRecord: makeAuthRecord(fakeClock.now()),
      initialInstallMarker: true,
      fetchImpl,
      now: fakeClock.now,
    });
    const authStore = createAuthStore({ bridge, fetchImpl, now: fakeClock.now });
    await authStore.initialize();
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
      getAppState: () => 'foreground',
    });
    const offlineEngine = createPendingChangesEngine({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      registry,
      authSession: authStore,
      clock: fakeClock.clock,
      fetchImpl,
    });
    await enqueueOfflineDraftChain(offlineEngine, stagingStore, {
      draft: { account_id: 'mac_1', to: [{ address: 'alex@example.test' }], subject: 'Later', body_html: '<p>x</p>' },
      send: true,
    });
    const before = await durableStore.listPendingChanges();
    fakeClock.advanceMs(60 * 60 * 1_000);

    const pass = await runBackgroundMailSendPass({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      stagingStore,
      authSession: {
        get state() {
          return authStore.state;
        },
        getAccessToken: () => authStore.getAccessToken(),
        refreshSession: async () => ({
          status: 'transient_error',
          error: new Error('Another refresh is in progress; skipped this refresh.'),
          errorCode: AUTH_LOCK_TIMEOUT_ERROR_CODE,
        }),
      },
      getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
      fetchImpl,
      clock: fakeClock.clock,
    });

    expect(pass).toMatchObject({ taskResult: 'success', haltedReason: 'auth_lock_busy', sentIds: [] });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await durableStore.listPendingChanges()).toEqual(before);
  });

  it('strictly skips calendar_invite drafts (leaving waiting_user) and transitions >=24h emails to waiting_user without sending', async () => {
    const fakeClock = createFakeClock('2026-12-19T12:00:00.000Z');
    await openTestStores(fakeClock.clock);
    const notifications = createFakeNotificationsAdapter({
      initialPermission: { granted: true, canAskAgain: true, status: 'granted' },
    });
    const reminder = createWaitingMailReminderController({
      adapter: notifications.adapter,
      clock: fakeClock.clock,
    });

    const requests: string[] = [];
    const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      requests.push(`${method} ${new URL(url).pathname}`);

      if (url.endsWith('/api/v1/oauth/token')) {
        return jsonResponse({
          access_token: 'acc_bg_mixed',
          refresh_token: 'ref_bg_mixed',
          expires_in: 900,
          family_id: 'oaf_bg_1',
        });
      }
      if (method === 'POST' && url.endsWith('/api/v1/mail/drafts')) {
        return jsonResponse({ id: 'drf_fresh_1', etag: '"etag-fresh"' }, 201, {
          ETag: '"etag-fresh"',
        });
      }
      if (method === 'POST' && url.endsWith('/api/v1/mail/drafts/drf_fresh_1/send')) {
        return jsonResponse({ queued: true }, 202);
      }
      return jsonResponse({ error: 'unexpected' }, 404);
    }) as unknown as typeof fetch;

    const bridge = createMemoryAuthStoreBridge({
      initialRecord: makeAuthRecord(fakeClock.now()),
      initialInstallMarker: true,
      fetchImpl,
      now: fakeClock.now,
    });
    const authStore = createAuthStore({
      bridge,
      fetchImpl,
      now: fakeClock.now,
    });
    await authStore.initialize();

    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
      getAppState: () => 'foreground',
    });
    const offlineEngine = createPendingChangesEngine({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      registry,
      authSession: authStore,
      clock: fakeClock.clock,
      fetchImpl,
    });

    // 1. Stale email queued at T = 0 (will be exactly 24h old when background wakes).
    await stagingStore.upsertDraftLink({
      localDraftId: 'local_stale',
      serverDraftId: 'drf_stale_existing',
      etag: '"etag-stale"',
      etagTrusted: true,
    });
    const staleSend = await offlineEngine.enqueue({
      itemKey: 'mail_draft:local_stale',
      entityType: 'mail_draft',
      entityId: 'local_stale',
      action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
      payload: {
        localDraftId: 'local_stale',
        serverDraftId: 'drf_stale_existing',
      },
    });

    // Advance 23 hours -> enqueue a fresh ordinary email and a fresh calendar_invite draft + an unrelated triage action.
    fakeClock.advanceMs(23 * 60 * 60 * 1_000);

    const inviteChain = await enqueueOfflineDraftChain(offlineEngine, stagingStore, {
      draft: {
        account_id: 'mac_1',
        to: [{ address: 'team@example.test' }],
        subject: 'Design review invite',
        body_html: '<p>Let us meet</p>',
        calendar_invite: {
          calendar_id: 'cal_1',
          summary: 'Design review',
          start_at: '2026-12-21T16:00:00Z',
          end_at: '2026-12-21T17:00:00Z',
        },
      },
      send: true,
    });

    const freshChain = await enqueueOfflineDraftChain(offlineEngine, stagingStore, {
      draft: {
        account_id: 'mac_1',
        to: [{ address: 'sam@example.test' }],
        subject: 'Fresh <24h note',
        body_html: '<p>Still fresh</p>',
      },
      send: true,
    });

    const triageRecord = await enqueueMailTriageAction(offlineEngine, {
      action: MAIL_PENDING_ACTIONS.ARCHIVE,
      messageIds: ['msg_unrelated_1'],
    });

    await reminder.scheduleForQueuedEmail({
      pendingChangeId: freshChain.sendRecord!.id,
      localDraftId: freshChain.localDraftId,
      isOffline: true,
    });
    await reminder.scheduleForQueuedEmail({
      pendingChangeId: inviteChain.sendRecord!.id,
      localDraftId: inviteChain.localDraftId,
      isOffline: true,
    });

    // Advance 1 more hour: staleSend is now exactly 24h old; inviteChain & freshChain are 1h old.
    fakeClock.advanceMs(60 * 60 * 1_000);
    expect(fakeClock.now() - Date.parse(staleSend.createdAt)).toBe(MAIL_SEND_AUTO_REPLAY_WINDOW_MS);

    const pass = await runBackgroundMailSendPass({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      stagingStore,
      authSession: authStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
      fetchImpl,
      clock: fakeClock.clock,
      reminderController: reminder,
    });

    expect(pass.taskResult).toBe('success');
    expect(pass.sentIds).toEqual([freshChain.sendRecord!.id]);
    expect(pass.expiredIds).toEqual([staleSend.id]);
    expect(pass.skippedCalendarInviteIds).toEqual([inviteChain.sendRecord!.id]);

    // Only the fresh <24h email hit the server (after token refresh).
    expect(requests).toEqual([
      'POST /api/v1/oauth/token',
      'POST /api/v1/mail/drafts',
      'POST /api/v1/mail/drafts/drf_fresh_1/send',
    ]);

    // Stale >=24h email transitioned to waiting_user with recorded serverDraftId preserved.
    const staleAfter = await durableStore.getPendingChangeById(staleSend.id);
    expect(staleAfter?.status).toBe('waiting_user');
    expect(staleAfter?.lastErrorCode).toBe(MAIL_QUEUE_ERROR_CODES.SEND_EXPIRED_24H);
    expect((await stagingStore.getDraftLink('local_stale'))?.serverDraftId).toBe(
      'drf_stale_existing',
    );

    // Calendar invite draft was strictly skipped and left waiting_user without sending.
    const inviteSendAfter = await durableStore.getPendingChangeById(inviteChain.sendRecord!.id);
    expect(inviteSendAfter?.status).toBe('waiting_user');
    expect(inviteSendAfter?.lastErrorCode).toBe(
      MAIL_QUEUE_ERROR_CODES.CALENDAR_INVITE_REQUIRES_FOREGROUND_CONFIRMATION,
    );

    // Unrelated triage action stays pending untouched.
    const triageAfter = await durableStore.getPendingChangeById(triageRecord.id);
    expect(triageAfter?.status).toBe('pending');

    // Sent email's notification cancelled immediately; waiting invite reminder remains until cancelled/confirmed.
    expect(notifications.scheduled.has(buildWaitingMailReminderId(freshChain.sendRecord!.id))).toBe(
      false,
    );
    expect(
      notifications.scheduled.has(buildWaitingMailReminderId(inviteChain.sendRecord!.id)),
    ).toBe(true);
  });

  it('makes zero network or token-refresh calls when only calendar_invite or >=24h emails are queued', async () => {
    const fakeClock = createFakeClock('2026-12-19T12:00:00.000Z');
    await openTestStores(fakeClock.clock);

    const fetchImpl = jest.fn(async () => jsonResponse({ error: 'must_not_be_called' }, 500)) as unknown as typeof fetch;
    const bridge = createMemoryAuthStoreBridge({
      initialRecord: makeAuthRecord(fakeClock.now()),
      initialInstallMarker: true,
      fetchImpl,
      now: fakeClock.now,
    });
    const authStore = createAuthStore({
      bridge,
      fetchImpl,
      now: fakeClock.now,
    });
    await authStore.initialize();

    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
    });
    const offlineEngine = createPendingChangesEngine({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      registry,
      authSession: authStore,
      clock: fakeClock.clock,
      fetchImpl,
    });

    const inviteChain = await enqueueOfflineDraftChain(offlineEngine, stagingStore, {
      draft: {
        account_id: 'mac_1',
        to: [{ address: 'guest@example.test' }],
        subject: 'Invite only',
        calendar_invite: { summary: 'Lunch' },
      },
      send: true,
    });
    const oldChain = await enqueueOfflineDraftChain(offlineEngine, stagingStore, {
      draft: {
        account_id: 'mac_1',
        to: [{ address: 'old@example.test' }],
        subject: 'Old email',
      },
      send: true,
    });

    // Advance 25 hours so oldChain is >= 24h old.
    fakeClock.advanceMs(25 * 60 * 60 * 1_000);

    const pass = await runBackgroundMailSendPass({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      stagingStore,
      authSession: authStore,
      fetchImpl,
      clock: fakeClock.clock,
    });

    expect(pass.taskResult).toBe('success');
    expect(pass.refreshedToken).toBe(false);
    expect(pass.sentIds).toEqual([]);
    expect(pass.skippedCalendarInviteIds).toEqual([inviteChain.sendRecord!.id]);
    expect(pass.expiredIds).toEqual([oldChain.sendRecord!.id]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('integrates WaitingMailReminderController with PendingChangesEngine: no prompt on pre-existing launch items, schedules on new offline queue, cancels on foreground send or cancel/edit', async () => {
    const fakeClock = createFakeClock('2026-12-19T12:00:00.000Z');
    await openTestStores(fakeClock.clock);
    const notifications = createFakeNotificationsAdapter();
    const reminder = createWaitingMailReminderController({
      adapter: notifications.adapter,
      clock: fakeClock.clock,
    });

    let online = false;
    const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!online) {
        throw new TypeError('Network request failed');
      }
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.endsWith('/api/v1/mail/drafts')) {
        return jsonResponse({ id: 'drf_fg_1', etag: '"e1"' }, 201, { ETag: '"e1"' });
      }
      if (method === 'GET' && url.endsWith('/api/v1/mail/drafts/drf_fg_1')) {
        return jsonResponse({ id: 'drf_fg_1', etag: '"e1"' }, 200, { ETag: '"e1"' });
      }
      if (method === 'POST' && url.endsWith('/api/v1/mail/drafts/drf_fg_1/send')) {
        return jsonResponse({ queued: true }, 202);
      }
      return jsonResponse({ error: 'unexpected' }, 404);
    }) as unknown as typeof fetch;

    const bridge = createMemoryAuthStoreBridge({
      initialRecord: makeAuthRecord(fakeClock.now(), {
        accessToken: 'acc_fg_valid',
        accessExpiresAt: new Date(fakeClock.now() + 60 * 60_000).toISOString(),
      }),
      initialInstallMarker: true,
      fetchImpl,
      now: fakeClock.now,
    });
    const authStore = createAuthStore({ bridge, fetchImpl, now: fakeClock.now });
    await authStore.initialize();

    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
      getAppState: () => 'foreground',
    });

    // Seed a pre-existing queued send in durable.db BEFORE engine starts (simulating cold launch).
    await durableStore.enqueuePendingChange({
      id: 'chg_preexisting_send',
      itemKey: 'mail_draft:local_pre',
      entityType: 'mail_draft',
      entityId: 'local_pre',
      action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
      payload: { localDraftId: 'local_pre', serverDraftId: 'drf_pre' },
      idempotencyKey: '11111111-1111-4111-8111-111111111111',
      status: 'waiting_user',
    });

    const engine = createPendingChangesEngine({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      registry,
      authSession: authStore,
      clock: fakeClock.clock,
      fetchImpl,
    });
    await engine.start();

    const detach = reminder.attachToEngine(engine, {
      isOffline: () => !online,
    });

    // Starting and attaching on launch with existing items MUST NOT request notification permissions.
    expect(notifications.getPermissionCalls()).toBe(0);
    expect(notifications.requestPermissionCalls()).toBe(0);

    // Queue email #1 while offline -> requests permission in context and schedules ~2h reminder.
    const chain1 = await enqueueOfflineDraftChain(engine, stagingStore, {
      draft: {
        account_id: 'mac_1',
        to: [{ address: 'fg@example.test' }],
        subject: 'Foreground send later',
      },
      send: true,
    });
    // Flush microtasks for async permission + schedule.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(notifications.requestPermissionCalls()).toBe(1);
    expect(notifications.scheduled.has(buildWaitingMailReminderId(chain1.sendRecord!.id))).toBe(true);

    // Queue email #2 while offline -> schedules reminder without re-prompting.
    const chain2 = await enqueueOfflineDraftChain(engine, stagingStore, {
      draft: {
        account_id: 'mac_1',
        to: [{ address: 'cancel@example.test' }],
        subject: 'User cancels/edits this one',
      },
      send: true,
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(notifications.requestPermissionCalls()).toBe(1);
    expect(notifications.scheduled.has(buildWaitingMailReminderId(chain2.sendRecord!.id))).toBe(true);

    // User cancels/edits email #2 -> reminder cancelled immediately!
    await engine.discardItem(chain2.sendRecord!.id);
    await Promise.resolve();
    expect(notifications.scheduled.has(buildWaitingMailReminderId(chain2.sendRecord!.id))).toBe(false);
    expect(notifications.scheduled.has(buildWaitingMailReminderId(chain1.sendRecord!.id))).toBe(true);

    // Connection returns -> email #1 sends in foreground -> reminder cancelled immediately!
    online = true;
    await engine.flush({ ignoreBackoff: true });
    await Promise.resolve();
    expect(notifications.scheduled.has(buildWaitingMailReminderId(chain1.sendRecord!.id))).toBe(false);

    detach();
    await engine.stop();
  });

  it('defines, registers, executes, and unregisters the background refresh task cleanly and handles terminal revocation + app_too_old', async () => {
    setBackgroundForegroundStateReader(() => false);
    const fakeClock = createFakeClock('2026-12-19T12:00:00.000Z');
    await openTestStores(fakeClock.clock);
    const taskAdapter = createFakeBackgroundTaskAdapter();

    const wipeEvents: TerminalWipeEvent[] = [];
    const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/oauth/token')) {
        return jsonResponse({ error: 'invalid_grant', error_description: 'Session revoked' }, 400);
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const bridge = createMemoryAuthStoreBridge({
      initialRecord: makeAuthRecord(fakeClock.now()),
      initialInstallMarker: true,
      fetchImpl,
      now: fakeClock.now,
    });
    const authStore = createAuthStore({
      bridge,
      fetchImpl,
      now: fakeClock.now,
      onTerminalWipe: async (event) => {
        wipeEvents.push(event);
      },
    });
    await authStore.initialize();

    await durableStore.enqueuePendingChange({
      id: 'chg_revoked_send',
      itemKey: 'mail_draft:local_rev',
      entityType: 'mail_draft',
      entityId: 'local_rev',
      action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
      payload: { localDraftId: 'local_rev', serverDraftId: 'drf_rev' },
      idempotencyKey: '22222222-2222-4222-8222-222222222222',
    });

    setActiveBackgroundMailSendProvider(() => ({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      stagingStore,
      authSession: authStore,
      fetchImpl,
      clock: fakeClock.clock,
      onTerminalAuthRejection: async (event) => {
        wipeEvents.push(event);
      },
    }));

    defineBackgroundMailSendTask({ adapter: taskAdapter.adapter });
    expect(taskAdapter.definedTasks.has(BACKGROUND_MAIL_SEND_TASK_NAME)).toBe(true);

    // Registration is idempotent.
    await registerBackgroundMailSendTask({ adapter: taskAdapter.adapter });
    await registerBackgroundMailSendTask({ adapter: taskAdapter.adapter });
    expect(taskAdapter.registerCalls()).toBe(1);
    expect(taskAdapter.registeredTasks.has(BACKGROUND_MAIL_SEND_TASK_NAME)).toBe(true);

    // Executing the defined background task runs the pass cleanly.
    const executor = taskAdapter.definedTasks.get(BACKGROUND_MAIL_SEND_TASK_NAME)!;
    const taskResult = await executor();
    expect(taskResult).toBe(BACKGROUND_TASK_RESULT.Success);
    expect(wipeEvents.length).toBeGreaterThanOrEqual(1);
    expect(wipeEvents[0]?.reason).toBe('refresh_rejected');

    // Unregistering cleans up registration.
    await unregisterBackgroundMailSendTask({ adapter: taskAdapter.adapter });
    expect(taskAdapter.unregisterCalls()).toBe(1);
    expect(taskAdapter.registeredTasks.has(BACKGROUND_MAIL_SEND_TASK_NAME)).toBe(false);
  });

  it('retries once via serialized refresh on 401 and preserves queued emails untouched on 426 app_too_old', async () => {
    const fakeClock = createFakeClock('2026-12-19T12:00:00.000Z');
    await openTestStores(fakeClock.clock);

    let sendAttempts = 0;
    const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      if (url.endsWith('/api/v1/oauth/token')) {
        return jsonResponse({
          access_token: 'acc_force_refreshed',
          refresh_token: 'ref_rotated_401',
          expires_in: 900,
          family_id: 'oaf_bg_1',
        });
      }
      if (url.endsWith('/api/v1/mail/drafts/drf_401/send')) {
        sendAttempts += 1;
        if (sendAttempts === 1) {
          expect(headers.get('Authorization')).toBe('Bearer acc_initially_fresh');
          return jsonResponse({ error: 'unauthorized' }, 401);
        }
        expect(headers.get('Authorization')).toBe('Bearer acc_force_refreshed');
        return jsonResponse({ queued: true }, 202);
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const bridge = createMemoryAuthStoreBridge({
      initialRecord: makeAuthRecord(fakeClock.now(), {
        accessToken: 'acc_initially_fresh',
        accessExpiresAt: new Date(fakeClock.now() + 60 * 60_000).toISOString(),
      }),
      initialInstallMarker: true,
      fetchImpl,
      now: fakeClock.now,
    });
    const authStore = createAuthStore({ bridge, fetchImpl, now: fakeClock.now });
    await authStore.initialize();

    const sendRow = await durableStore.enqueuePendingChange({
      id: 'chg_401_send',
      itemKey: 'mail_draft:local_401',
      entityType: 'mail_draft',
      entityId: 'local_401',
      action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
      payload: { localDraftId: 'local_401', serverDraftId: 'drf_401' },
      idempotencyKey: '33333333-3333-4333-8333-333333333333',
    });

    const pass = await runBackgroundMailSendPass({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      stagingStore,
      authSession: authStore,
      fetchImpl,
      clock: fakeClock.clock,
    });

    expect(pass.taskResult).toBe('success');
    expect(pass.sentIds).toEqual([sendRow.id]);
    expect(sendAttempts).toBe(2);

    // Now test 426 app_too_old: preserves queued mail untouched and never wipes.
    const appTooOldFetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/mail/drafts/drf_426/send')) {
        return jsonResponse(
          { error: 'app_too_old', min_mobile_protocol_revision: 99, server_version: '2.0.0' },
          426,
        );
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const send426 = await durableStore.enqueuePendingChange({
      id: 'chg_426_send',
      itemKey: 'mail_draft:local_426',
      entityType: 'mail_draft',
      entityId: 'local_426',
      action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
      payload: { localDraftId: 'local_426', serverDraftId: 'drf_426' },
      idempotencyKey: '44444444-4444-4444-8444-444444444444',
    });

    const onAppTooOld = jest.fn();
    const pass426 = await runBackgroundMailSendPass({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      stagingStore,
      authSession: authStore,
      fetchImpl: appTooOldFetch,
      clock: fakeClock.clock,
      onAppTooOld,
    });

    expect(pass426.haltedReason).toBe('app_too_old');
    expect(pass426.sentIds).toEqual([]);
    expect(onAppTooOld).toHaveBeenCalledWith(
      expect.objectContaining({ minMobileProtocolRevision: 99 }),
    );
    expect((await durableStore.getPendingChangeById(send426.id))?.status).toBe('pending');
  });

  it('fetches capabilities in headless background wakeup when creating a queued draft and prevents ghost reminders if cancelled mid-prompt', async () => {
    const fakeClock = createFakeClock('2026-12-19T12:00:00.000Z');
    await openTestStores(fakeClock.clock);

    // 1. Headless capability fetch for offline draft create + send chain.
    const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (url.endsWith('/api/v1/oauth/token')) {
        return jsonResponse({
          access_token: 'acc_headless',
          refresh_token: 'ref_headless',
          expires_in: 900,
          family_id: 'oaf_bg_1',
        });
      }
      if (method === 'GET' && url.endsWith('/api/v1/meta')) {
        return jsonResponse({
          mobile_protocol_revision: 1,
          capabilities: [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
        });
      }
      if (method === 'GET' && url.endsWith('/api/v1/me/capabilities')) {
        return jsonResponse({
          capabilities: [MOBILE_CAPABILITIES.MAIL_DRAFT_IDEMPOTENCY],
        });
      }
      if (method === 'POST' && url.endsWith('/api/v1/mail/drafts')) {
        return jsonResponse({ id: 'drf_headless_1', etag: '"e-hl"' }, 201, { ETag: '"e-hl"' });
      }
      if (method === 'POST' && url.endsWith('/api/v1/mail/drafts/drf_headless_1/send')) {
        return jsonResponse({ queued: true }, 202);
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const bridge = createMemoryAuthStoreBridge({
      initialRecord: makeAuthRecord(fakeClock.now()),
      initialInstallMarker: true,
      fetchImpl,
      now: fakeClock.now,
    });
    const authStore = createAuthStore({ bridge, fetchImpl, now: fakeClock.now });
    await authStore.initialize();
    // authStore.state.capabilities is intentionally empty (cold headless boot).

    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore,
      stagingStore,
      getCapabilities: () => [],
    });
    const offlineEngine = createPendingChangesEngine({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      registry,
      authSession: authStore,
      clock: fakeClock.clock,
      fetchImpl,
    });
    const chain = await enqueueOfflineDraftChain(offlineEngine, stagingStore, {
      draft: {
        account_id: 'mac_1',
        to: [{ address: 'headless@example.test' }],
        subject: 'Headless wake',
      },
      send: true,
    });

    const pass = await runBackgroundMailSendPass({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      stagingStore,
      authSession: authStore,
      fetchImpl,
      clock: fakeClock.clock,
    });

    expect(pass.taskResult).toBe('success');
    expect(pass.sentIds).toEqual([chain.sendRecord!.id]);

    // 2. Race guard: cancelling a queued send while permission prompt is in flight leaves zero ghost notifications.
    let resolvePermission!: (snapshot: NotificationPermissionSnapshot) => void;
    const permissionPromise = new Promise<NotificationPermissionSnapshot>((resolve) => {
      resolvePermission = resolve;
    });
    const scheduledIds = new Set<string>();
    const raceAdapter: WaitingReminderNotificationsAdapter = {
      async getPermissionsAsync() {
        return { granted: false, canAskAgain: true, status: 'undetermined' };
      },
      requestPermissionsAsync() {
        return permissionPromise;
      },
      async scheduleNotificationAsync(request) {
        scheduledIds.add(request.identifier);
        return request.identifier;
      },
      async cancelScheduledNotificationAsync(identifier) {
        scheduledIds.delete(identifier);
      },
      async cancelAllScheduledNotificationsAsync() {
        scheduledIds.clear();
      },
    };
    const raceController = createWaitingMailReminderController({
      adapter: raceAdapter,
      clock: fakeClock.clock,
    });

    const schedulePromise = raceController.scheduleForQueuedEmail({
      pendingChangeId: 'chg_race_1',
      localDraftId: 'local_race_1',
      isOffline: true,
    });
    await raceController.cancelForQueuedEmail({ pendingChangeId: 'chg_race_1' });
    resolvePermission({ granted: true, canAskAgain: true, status: 'granted' });
    const raceResult = await schedulePromise;

    expect(raceResult.status).toBe('cancelled_before_schedule');
    expect(scheduledIds.size).toBe(0);
  });

  it('defers to the active foreground sync engine when open and propagates iOS app_refresh/processing and Android periodic triggers', async () => {
    const fakeClock = createFakeClock('2026-12-19T12:00:00.000Z');
    await openTestStores(fakeClock.clock);
    const taskAdapter = createFakeBackgroundTaskAdapter();

    const fetchImpl = jest.fn(async () => jsonResponse({ ok: true })) as unknown as typeof fetch;
    const bridge = createMemoryAuthStoreBridge({
      initialRecord: makeAuthRecord(fakeClock.now(), {
        accessExpiresAt: new Date(fakeClock.now() + 15 * 60_000).toISOString(),
      }),
      initialInstallMarker: true,
      fetchImpl,
      now: fakeClock.now,
    });
    const authStore = createAuthStore({ bridge, fetchImpl, now: fakeClock.now });
    await authStore.initialize();

    let foreground = true;
    const deferCalls = jest.fn();
    const beginCalls = jest.fn();
    const endCalls = jest.fn();
    const observedRuns: { readonly trigger: string; readonly budget: string }[] = [];

    setActiveBackgroundMailSendProvider(() => ({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      stagingStore,
      authSession: authStore,
      fetchImpl,
      clock: fakeClock.clock,
    }));
    setActiveBackgroundRefreshProvider(() => ({
      isForeground: () => foreground,
      onDeferToForeground: deferCalls,
      begin: beginCalls,
      end: endCalls,
      readConditions: async () => ({
        networkConnected: true,
        batteryLevel: 0.9,
        charging: false,
        lowPowerMode: false,
      }),
      steps: {
        read_prefetch: async (ctx) => {
          observedRuns.push({ trigger: ctx.trigger, budget: ctx.budget });
        },
      },
    }));

    await registerBackgroundMailSendTask({
      adapter: taskAdapter.adapter,
      minimumIntervalMinutes: 15,
      processingIntervalMinutes: 60,
      processingRequiresExternalPower: true,
    });
    expect(taskAdapter.registeredTasks.get(BACKGROUND_MAIL_SEND_TASK_NAME)).toEqual({
      minimumInterval: 15,
      processingInterval: 60,
      processingRequiresExternalPower: true,
    });

    const executor = taskAdapter.definedTasks.get(BACKGROUND_MAIL_SEND_TASK_NAME)!;

    // 1. App is foregrounded -> defers cleanly to foreground sync engine without touching background steps.
    const fgResult = await executor({ data: { trigger: 'periodic', platform: 'android' } });
    expect(fgResult).toBe(BACKGROUND_TASK_RESULT.Success);
    expect(deferCalls).toHaveBeenCalledTimes(1);
    expect(beginCalls).not.toHaveBeenCalled();
    expect(observedRuns).toEqual([]);

    // 2. App is backgrounded -> iOS daytime BGAppRefreshTask delivers short budget, BGProcessingTask & Android periodic deliver full budget.
    foreground = false;
    await expect(
      executor({ data: { trigger: 'app_refresh', platform: 'ios' } }),
    ).resolves.toBe(BACKGROUND_TASK_RESULT.Success);
    await expect(
      executor({ data: { trigger: 'processing', platform: 'ios' } }),
    ).resolves.toBe(BACKGROUND_TASK_RESULT.Success);
    await expect(
      executor({ data: { trigger: 'periodic', platform: 'android' } }),
    ).resolves.toBe(BACKGROUND_TASK_RESULT.Success);

    expect(beginCalls).toHaveBeenCalledTimes(3);
    expect(endCalls).toHaveBeenCalledTimes(3);
    expect(observedRuns).toEqual([
      { trigger: 'app_refresh', budget: 'short' },
      { trigger: 'processing', budget: 'full' },
      { trigger: 'periodic', budget: 'full' },
    ]);
  });

  it('defers when foregrounded even before providers mount or with only the mail provider set (ADR-0036)', async () => {
    const fakeClock = createFakeClock('2026-12-19T12:00:00.000Z');
    await openTestStores(fakeClock.clock);
    const taskAdapter = createFakeBackgroundTaskAdapter();
    defineBackgroundMailSendTask({ adapter: taskAdapter.adapter });
    const executor = taskAdapter.definedTasks.get(BACKGROUND_MAIL_SEND_TASK_NAME)!;

    // 1. App is foregrounded with NO providers mounted yet (cold boot / storage failure):
    // must return Success immediately without opening durable.db or cache.db headlessly.
    setBackgroundForegroundStateReader(() => true);
    setActiveBackgroundMailSendProvider(null);
    setActiveBackgroundRefreshProvider(null);
    await expect(
      executor({ data: { trigger: 'periodic', platform: 'android' } }),
    ).resolves.toBe(BACKGROUND_TASK_RESULT.Success);

    // 2. App is foregrounded with ONLY the mail provider mounted (before refresh provider attaches):
    // must still defer and never invoke mail send or token refresh.
    const mailProviderSpy = jest.fn(() => {
      throw new Error('mail provider must not run while foregrounded');
    });
    setActiveBackgroundMailSendProvider(mailProviderSpy);
    setActiveBackgroundRefreshProvider(null);
    await expect(
      executor({ data: { trigger: 'periodic', platform: 'android' } }),
    ).resolves.toBe(BACKGROUND_TASK_RESULT.Success);
    expect(mailProviderSpy).not.toHaveBeenCalled();
  });

  it('re-registers when schedule options change and scopes OS expiration events to the matching trigger', async () => {
    const fakeClock = createFakeClock('2026-12-19T12:00:00.000Z');
    await openTestStores(fakeClock.clock);
    const taskAdapter = createFakeBackgroundTaskAdapter();

    // Register with defaults, then re-register identically (idempotent), then change interval (updates!).
    await registerBackgroundMailSendTask({
      adapter: taskAdapter.adapter,
      minimumIntervalMinutes: 15,
      processingIntervalMinutes: 60,
      processingRequiresExternalPower: true,
    });
    await registerBackgroundMailSendTask({
      adapter: taskAdapter.adapter,
      minimumIntervalMinutes: 15,
      processingIntervalMinutes: 60,
      processingRequiresExternalPower: true,
    });
    expect(taskAdapter.registerCalls()).toBe(1);

    await registerBackgroundMailSendTask({
      adapter: taskAdapter.adapter,
      minimumIntervalMinutes: 30,
      processingIntervalMinutes: 90,
      processingRequiresExternalPower: false,
    });
    expect(taskAdapter.registerCalls()).toBe(2);
    expect(taskAdapter.registeredTasks.get(BACKGROUND_MAIL_SEND_TASK_NAME)).toEqual({
      minimumInterval: 30,
      processingInterval: 90,
      processingRequiresExternalPower: false,
    });

    // Trigger-scoped expiration: an app_refresh expiry must NOT abort a running processing pass,
    // while a matching processing expiry MUST abort it.
    const fetchImpl = jest.fn(async () => jsonResponse({ ok: true })) as unknown as typeof fetch;
    const bridge = createMemoryAuthStoreBridge({
      initialRecord: makeAuthRecord(fakeClock.now(), {
        accessExpiresAt: new Date(fakeClock.now() + 15 * 60_000).toISOString(),
      }),
      initialInstallMarker: true,
      fetchImpl,
      now: fakeClock.now,
    });
    const authStore = createAuthStore({ bridge, fetchImpl, now: fakeClock.now });
    await authStore.initialize();

    let releaseStep!: () => void;
    let stepStarted!: () => void;
    const stepStartedPromise = new Promise<void>((resolve) => {
      stepStarted = resolve;
    });
    let observedAbortedAfterOtherExpiry = false;
    let observedAbortedAfterMatchingExpiry = false;

    setBackgroundForegroundStateReader(() => false);
    setActiveBackgroundMailSendProvider(() => ({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      stagingStore,
      authSession: authStore,
      fetchImpl,
      clock: fakeClock.clock,
    }));
    setActiveBackgroundRefreshProvider(() => ({
      isForeground: () => false,
      readConditions: async () => ({
        networkConnected: true,
        batteryLevel: 0.9,
        charging: true,
        lowPowerMode: false,
      }),
      steps: {
        read_prefetch: async (ctx) => {
          stepStarted();
          await new Promise<void>((resolve) => {
            releaseStep = resolve;
          });
          observedAbortedAfterOtherExpiry = ctx.signal.aborted;
          taskAdapter.emitExpired({ trigger: 'processing' });
          observedAbortedAfterMatchingExpiry = ctx.signal.aborted;
        },
      },
    }));

    const executor = taskAdapter.definedTasks.get(BACKGROUND_MAIL_SEND_TASK_NAME)!;
    const runPromise = executor({ data: { trigger: 'processing', platform: 'ios' } });
    await stepStartedPromise;

    // Unrelated app_refresh expiry should NOT abort the running processing pass.
    taskAdapter.emitExpired({ trigger: 'app_refresh' });
    releaseStep();
    const result = await runPromise;

    expect(observedAbortedAfterOtherExpiry).toBe(false);
    expect(observedAbortedAfterMatchingExpiry).toBe(true);
    expect(result).toBe(BACKGROUND_TASK_RESULT.Failed);
  });

  it('keeps background Mail prefetch strictly silent (never schedules local new-mail notifications when mobile push is off)', async () => {
    const fakeClock = createFakeClock('2026-12-20T12:00:00.000Z');
    await openTestStores(fakeClock.clock);
    const cacheDbPath = path.join(tempDir, 'silent-prefetch-cache.db');
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: cacheDbPath,
      driver: createNodeSqliteDriver(),
    });
    const notifications = createFakeNotificationsAdapter();

    const fetchImpl = jest.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/mail/accounts')) {
        return jsonResponse({
          items: [
            {
              id: 'acc_1',
              email: 'alex@example.com',
              include_in_all_inboxes: true,
              local_copy_window: '90d',
              state: 'connected',
            },
          ],
        });
      }
      if (url.endsWith('/api/v1/mail/folders')) {
        return jsonResponse({
          items: [
            {
              id: 'fld_inbox',
              account_id: 'acc_1',
              role: 'inbox',
              display_name: 'Inbox',
              selectable: true,
              unread_count: 5,
              total_count: 5,
            },
          ],
        });
      }
      if (url.includes('/api/v1/mail/conversations')) {
        return jsonResponse({
          items: [
            {
              id: 'thr_unread_bg',
              account_id: 'acc_1',
              latest_message_id: 'msg_unread_bg',
              subject: 'New unread mail during background refresh',
              snippet: 'Should stay silent',
              latest_at: '2026-12-20T11:55:00.000Z',
              sort_at: '2026-12-20T11:55:00.000Z',
              is_read: false,
              is_flagged: false,
              is_pinned: false,
              has_attachments: false,
              message_count: 1,
              unread_count: 1,
            },
          ],
          has_more: false,
          next_cursor: null,
        });
      }
      return jsonResponse({ items: [] });
    }) as unknown as typeof fetch;

    const bridge = createMemoryAuthStoreBridge({
      initialRecord: makeAuthRecord(fakeClock.now(), {
        accessExpiresAt: new Date(fakeClock.now() + 15 * 60_000).toISOString(),
      }),
      initialInstallMarker: true,
      fetchImpl,
      now: fakeClock.now,
    });
    const authStore = createAuthStore({ bridge, fetchImpl, now: fakeClock.now });
    await authStore.initialize();

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const apiClient = createOutpostClient({
      baseUrl: 'https://mail.example.test',
      auth: { mode: 'bearer', getAccessToken: () => authStore.getAccessToken() },
      fetch: fetchImpl,
    });

    try {
      const refreshResult = await runUnifiedBackgroundRefresh({
        trigger: 'app_refresh',
        isForeground: () => false,
        readConditions: async () => ({
          networkConnected: true,
          batteryLevel: 0.85,
          charging: false,
          lowPowerMode: false,
        }),
        mailSendOptions: {
          instanceUrl: 'https://mail.example.test',
          durableStore,
          stagingStore,
          authSession: authStore,
          fetchImpl,
          clock: fakeClock.clock,
          notificationsAdapter: notifications.adapter,
        },
        extraSteps: {
          read_prefetch: async ({ signal, budget }) => {
            await runBackgroundReadPrefetch({
              queryClient,
              signal,
              budget,
              now: () => fakeClock.now(),
              prefetchMail: createMailBackgroundPrefetchRunner({
                apiClient,
                cacheStore,
                queryClient,
                instanceUrl: 'https://mail.example.test',
              }),
            });
          },
        },
      });

      expect(refreshResult.taskResult).toBe('success');
      expect(refreshResult.budget).toBe('short');
      // Strictly silent: ZERO local new-mail notifications scheduled!
      expect(notifications.scheduled.size).toBe(0);
    } finally {
      queryClient.clear();
      await cacheStore.close();
    }
  });

  it('routes push_new_mail wakes through headless handler, honors 3s auth lock, defers in foreground, and serializes back-to-back pushes (#1333)', async () => {
    // 1. Trigger and payload parsing.
    expect(parseBackgroundRefreshTrigger({ trigger: 'push_new_mail' })).toBe('push_new_mail');
    expect(
      parsePushNewMailWakePayload({
        trigger: 'push_new_mail',
        reference: 'prf_wake_1',
        collapseId: 'op_wake_1',
        eventType: 'mail',
      }),
    ).toEqual({ reference: 'prf_wake_1', collapseId: 'op_wake_1', eventType: 'mail' });
    expect(
      parsePushNewMailWakePayload({
        trigger: 'push_new_mail',
        reference: 'prf_cal_1',
        eventType: 'calendar_reminder',
      }),
    ).toBeNull();
    expect(
      parsePushNewMailWakePayload({
        trigger: 'push_new_mail',
        reference: 'bad/ref',
        eventType: 'mail',
      }),
    ).toBeNull();

    const fakeClock = createFakeClock('2026-12-23T12:00:00.000Z');
    await openTestStores(fakeClock.clock);
    const taskAdapter = createFakeBackgroundTaskAdapter();
    defineBackgroundMailSendTask({ adapter: taskAdapter.adapter });

    const observedLockTimeouts: (number | undefined)[] = [];
    let lockBusy = false;
    const fakeAuthSession = {
      state: {
        status: 'signed_in' as const,
        instanceUrl: 'https://mail.example.test',
        familyId: 'fam_1',
        protocolStatus: 'compatible' as const,
        capabilities: [] as readonly string[],
      },
      getAccessToken: async () => 'at_1',
      refreshSession: async (opts?: { readonly lockTimeoutMs?: number }) => {
        observedLockTimeouts.push(opts?.lockTimeoutMs);
        if (lockBusy) {
          return {
            status: 'transient_error' as const,
            error: new Error('lock busy'),
            errorCode: AUTH_LOCK_TIMEOUT_ERROR_CODE,
          };
        }
        return {
          status: 'ok' as const,
          accessToken: 'at_1',
          accessExpiresAt: new Date(fakeClock.now() + 900_000).toISOString(),
          familyId: 'fam_1',
          refreshed: false,
        };
      },
    };

    // 2. Direct runPushNewMailBackgroundWake enforces 3s lock timeout and skips cleanly on AUTH_LOCK_TIMEOUT.
    lockBusy = true;
    const busyWakeSpy = jest.fn(async () => 'success' as const);
    const busyRes = await runPushNewMailBackgroundWake({
      wake: { reference: 'prf_lock_busy', collapseId: null, eventType: 'mail' },
      authSession: fakeAuthSession,
      isForeground: () => false,
      runWake: busyWakeSpy,
    });
    expect(busyRes).toEqual({ taskResult: 'success', skippedReason: 'auth_lock_busy' });
    expect(observedLockTimeouts).toEqual([BACKGROUND_REFRESH_LOCK_TIMEOUT_MS]);
    expect(busyWakeSpy).not.toHaveBeenCalled();

    // 3. Foreground active defers immediately to foreground sync without running wake or auth refresh.
    lockBusy = false;
    const deferredSpy = jest.fn();
    const fgRes = await runPushNewMailBackgroundWake({
      wake: { reference: 'prf_fg_1', collapseId: null, eventType: 'mail' },
      authSession: fakeAuthSession,
      isForeground: () => true,
      onDeferToForeground: deferredSpy,
      runWake: busyWakeSpy,
    });
    expect(fgRes).toEqual({ taskResult: 'success', skippedReason: 'foreground_active' });
    expect(deferredSpy).toHaveBeenCalledTimes(1);
    expect(busyWakeSpy).not.toHaveBeenCalled();

    // 4. Task executor routes push_new_mail strictly to runPushNewMailWake, serializes
    //    rapid back-to-back pushes with max concurrency 1, scopes expiry by reference,
    //    and queues a periodic refresh arriving during a push wake instead of skipping it!
    const periodicStepSpy = jest.fn(async () => undefined);
    const wakeOrder: string[] = [];
    let activeHandlers = 0;
    let maxConcurrentHandlers = 0;
    let releaseFirstWake!: () => void;
    let firstWakeStarted!: () => void;
    const firstWakeStartedPromise = new Promise<void>((resolve) => {
      firstWakeStarted = resolve;
    });

    setBackgroundForegroundStateReader(() => false);
    setActiveBackgroundMailSendProvider(() => ({
      instanceUrl: 'https://mail.example.test',
      durableStore,
      stagingStore,
      authSession: fakeAuthSession,
      clock: fakeClock.clock,
    }));
    setActiveBackgroundRefreshProvider(() => ({
      isForeground: () => false,
      readConditions: async () => ({
        networkConnected: true,
        batteryLevel: 0.5,
        charging: false,
        lowPowerMode: false,
      }),
      steps: {
        read_prefetch: periodicStepSpy,
        pending_flush: periodicStepSpy,
      },
      runPushNewMailWake: async ({ wake, signal }) => {
        activeHandlers += 1;
        maxConcurrentHandlers = Math.max(maxConcurrentHandlers, activeHandlers);
        wakeOrder.push(`start:${wake.reference}`);
        try {
          if (wake.reference === 'prf_first') {
            firstWakeStarted();
            await new Promise<void>((resolve) => {
              releaseFirstWake = resolve;
            });
          }
          if (signal.aborted) {
            return 'failed';
          }
          wakeOrder.push(`end:${wake.reference}`);
          return 'success';
        } finally {
          activeHandlers -= 1;
        }
      },
    }));

    const executor = taskAdapter.definedTasks.get(BACKGROUND_MAIL_SEND_TASK_NAME)!;
    const firstPromise = executor({
      data: { trigger: 'push_new_mail', platform: 'ios', reference: 'prf_first', eventType: 'mail' },
    });
    await firstWakeStartedPromise;

    const secondPromise = executor({
      data: { trigger: 'push_new_mail', platform: 'android', reference: 'prf_second', eventType: 'mail' },
    });
    const expiredQueuedPromise = executor({
      data: { trigger: 'push_new_mail', platform: 'ios', reference: 'prf_expired_in_queue', eventType: 'mail' },
    });
    const periodicDuringPushPromise = executor({
      data: { trigger: 'app_refresh', platform: 'ios' },
    });

    // Drain several microtask turns so unserialized async handlers would have entered.
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
    expect(maxConcurrentHandlers).toBe(1);
    expect(wakeOrder).toEqual(['start:prf_first']);
    expect(periodicStepSpy).not.toHaveBeenCalled();

    // Expiry scoped to `prf_expired_in_queue` must NOT abort `prf_first` or `prf_second`,
    // and must cause `prf_expired_in_queue` to skip when its turn arrives.
    taskAdapter.emitExpired({ trigger: 'push_new_mail', reference: 'prf_expired_in_queue' });
    releaseFirstWake();

    const [res1, res2, resExpired, resPeriodic] = await Promise.all([
      firstPromise,
      secondPromise,
      expiredQueuedPromise,
      periodicDuringPushPromise,
    ]);
    expect(res1).toBe(BACKGROUND_TASK_RESULT.Success);
    expect(res2).toBe(BACKGROUND_TASK_RESULT.Success);
    expect(resExpired).toBe(BACKGROUND_TASK_RESULT.Failed);
    expect(resPeriodic).toBe(BACKGROUND_TASK_RESULT.Success);
    expect(maxConcurrentHandlers).toBe(1);
    expect(wakeOrder).toEqual([
      'start:prf_first',
      'end:prf_first',
      'start:prf_second',
      'end:prf_second',
    ]);
    // Periodic refresh queued behind push wake MUST have run (not skipped!).
    expect(periodicStepSpy).toHaveBeenCalledTimes(2);

    // 5. Live storage opening gate toggles cleanly and waitForHeadlessStorageIdle resolves immediately when idle.
    expect(isLiveStorageOpening()).toBe(false);
    const releaseOpening = markLiveStorageOpening();
    expect(isLiveStorageOpening()).toBe(true);
    releaseOpening();
    releaseOpening();
    expect(isLiveStorageOpening()).toBe(false);
    await expect(waitForHeadlessStorageIdle()).resolves.toBeUndefined();
  });
});
