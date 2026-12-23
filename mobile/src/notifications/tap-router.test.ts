import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import { createMemoryOutpostPushBridge } from '../../modules/outpost-push/src';
import type { WipeInProgressMarkerStore } from '../auth/signout';
import type { TerminalWipeCoordinator, TerminalWipeEvent } from '../core/contracts';
import type { AppId } from '../navigation/apps';
import {
  getOverlayDetailStack,
  openInAppLink,
  resetLinkRouter,
  subscribeOverlayOpenInApp,
  type WorkspaceLinkTarget,
} from '../navigation/link-router';
import { MAIL_QUERY_KEYS } from '../screens/email/mail-queries';
import {
  getCachedMailConversation,
  getCachedMailMessage,
  openCacheDatabase,
} from '../storage';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import {
  createNotificationTapRouter,
  normalizeLocalNotificationTap,
  type NotificationTapToast,
} from './tap-router';

function createFakeApiClient(
  getHandler: (path: string, init?: unknown) => Promise<unknown>,
): OutpostApiClient {
  return {
    GET: jest.fn((routePath: string, init?: unknown) => getHandler(routePath, init)),
  } as unknown as OutpostApiClient;
}

describe('notification tap-router', () => {
  afterEach(() => {
    resetLinkRouter();
  });

  it('routes warm hydrated remote push taps for all four categories to the exact item via link-router', async () => {
    const navigated: { readonly appId: AppId; readonly view?: string }[] = [];
    const openedTargets: WorkspaceLinkTarget[] = [];
    const unsub = subscribeOverlayOpenInApp((target) => openedTargets.push(target));

    const apiClient = createFakeApiClient(async (routePath, init) => {
      const id = (init as { params?: { path?: { id?: string } } })?.params?.path?.id;
      if (routePath === '/api/v1/mail/conversations/{id}' && id === 'thr_10') {
        return { response: { ok: true, status: 200 }, data: { id: 'thr_10' } };
      }
      if (routePath === '/api/v1/mail/messages/{id}' && id === 'msg_20') {
        return { response: { ok: true, status: 200 }, data: { id: 'msg_20' } };
      }
      if (routePath === '/api/v1/calendar/events/{id}' && id === 'evt_30') {
        return {
          response: { ok: true, status: 200 },
          data: {
            id: 'evt_30',
            wall_start: '2026-12-20T10:00:00',
            start: '2026-12-20T10:00:00Z',
          },
        };
      }
      if (routePath === '/api/v1/tasks/{id}' && id === 'tsk_40') {
        return { response: { ok: true, status: 200 }, data: { id: 'tsk_40', ref: 'T-40' } };
      }
      return { response: { ok: false, status: 404 }, error: { status: 404 } };
    });

    const router = createNotificationTapRouter({
      getApiClient: () => apiClient,
      isOffline: () => false,
      navigateToApp: (appId, opts) => {
        navigated.push({ appId, ...(opts?.view ? { view: opts.view } : {}) });
      },
    });

    const mailRes = await router.handleTap({
      launchMode: 'warm_tap',
      tappedAt: '2026-12-20T10:00:00Z',
      eventType: 'mail',
      url: '/mail?message=thr_10',
      targetKind: 'mail_thread',
      targetId: 'thr_10',
      title: 'Alice Chen',
    });
    expect(mailRes).toMatchObject({
      status: 'opened_item',
      hydratedInForeground: false,
      launchMode: 'warm_tap',
      target: { kind: 'email-thread', appId: 'email', id: 'thr_10', label: 'Alice Chen' },
    });

    const fuRes = await router.handleTap({
      launchMode: 'warm_tap',
      tappedAt: '2026-12-20T10:01:00Z',
      eventType: 'mail_followup',
      url: '/mail?view=follow_ups&message=msg_20',
      targetKind: 'mail_message',
      targetId: 'msg_20',
      title: 'Follow up: Proposal',
    });
    expect(fuRes).toMatchObject({
      status: 'opened_item',
      target: {
        kind: 'email-message',
        appId: 'email',
        id: 'msg_20',
        view: 'follow_ups',
      },
    });

    const calRes = await router.handleTap({
      launchMode: 'warm_tap',
      tappedAt: '2026-12-20T10:02:00Z',
      eventType: 'calendar_reminder',
      url: '/calendar?view=agenda&event=evt_30&occurrence=2026-12-20T10%3A00%3A00Z',
      targetKind: 'calendar_event',
      targetId: 'evt_30',
      occurrence: '2026-12-20T10:00:00Z',
      title: 'Standup',
    });
    expect(calRes).toMatchObject({
      status: 'opened_item',
      target: {
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_30',
        occurrence: '2026-12-20T10:00:00Z',
        date: '2026-12-20',
      },
    });

    const taskRes = await router.handleTap({
      launchMode: 'warm_tap',
      tappedAt: '2026-12-20T10:03:00Z',
      eventType: 'task_reminder',
      url: '/tasks/T-40',
      targetKind: 'task',
      targetId: 'tsk_40',
      title: 'Ship Wave 4',
    });
    expect(taskRes).toMatchObject({
      status: 'opened_item',
      target: { kind: 'task', appId: 'tasks', id: 'tsk_40' },
    });

    expect(navigated).toEqual([
      { appId: 'email' },
      { appId: 'email', view: 'follow_ups' },
      { appId: 'calendar' },
      { appId: 'tasks' },
    ]);
    expect(openedTargets.map((t) => `${t.kind}:${t.id}`)).toEqual([
      'email-thread:thr_10',
      'email-message:msg_20',
      'calendar-event:evt_30',
      'task:tsk_40',
    ]);
    unsub();
  });

  it('queues cold-launch taps from outpost-push until auth/shell is ready, then flushes once and deduplicates OS double-delivery', async () => {
    const bridge = createMemoryOutpostPushBridge({
      initialColdLaunchTap: {
        notificationId: 'ios_notif_1',
        launchMode: 'cold_launch',
        tappedAt: '2026-12-20T09:00:00Z',
        eventType: 'task_reminder',
        url: '/tasks/T-77',
        targetKind: 'task',
        targetId: 'tsk_77',
      },
    });

    let authStatus: 'loading' | 'signed_in' = 'loading';
    const openedTargets: WorkspaceLinkTarget[] = [];
    const unsub = subscribeOverlayOpenInApp((target) => openedTargets.push(target));

    const apiClient = createFakeApiClient(async (routePath) => {
      if (routePath === '/api/v1/tasks/{id}') {
        return { response: { ok: true, status: 200 }, data: { id: 'tsk_77', ref: 'T-77' } };
      }
      return { response: { ok: false, status: 404 }, error: { status: 404 } };
    });

    const router = createNotificationTapRouter({
      pushBridge: bridge,
      getApiClient: () => apiClient,
      isOffline: () => false,
      getAuthStatus: () => authStatus,
      navigateToApp: () => undefined,
    });

    const startRes = await router.start();
    expect(startRes).toMatchObject({ status: 'queued', launchMode: 'cold_launch' });
    expect(openedTargets).toHaveLength(0);

    // Duplicate delivery of the same cold-launch notification over listener is ignored
    bridge.emitNotificationTap({
      notificationId: 'ios_notif_1',
      launchMode: 'warm_tap',
      tappedAt: '2026-12-20T09:00:00Z',
      eventType: 'task_reminder',
      url: '/tasks/T-77',
      targetKind: 'task',
      targetId: 'tsk_77',
    });

    authStatus = 'signed_in';
    const flushed = await router.flushPendingTap();
    expect(flushed).toMatchObject({
      status: 'opened_item',
      launchMode: 'cold_launch',
      target: { kind: 'task', appId: 'tasks', id: 'tsk_77' },
    });
    expect(openedTargets).toHaveLength(1);

    // Subsequent flush is a no-op
    expect(await router.flushPendingTap()).toBeNull();
    router.dispose();
    unsub();
  });

  it('normalizes and routes local reminder alert taps (Calendar, Task, Follow-up, and Wave 1 waiting_mail_send)', async () => {
    const navigated: { readonly appId: AppId; readonly view?: string }[] = [];
    const openedTargets: WorkspaceLinkTarget[] = [];
    const unsub = subscribeOverlayOpenInApp((target) => openedTargets.push(target));

    const apiClient = createFakeApiClient(async (routePath, init) => {
      const id = (init as { params?: { path?: { id?: string } } })?.params?.path?.id;
      if (routePath === '/api/v1/calendar/events/{id}' && id === 'evt_local_1') {
        return {
          response: { ok: true, status: 200 },
          data: { id: 'evt_local_1', wall_start: '2026-12-22T14:00:00' },
        };
      }
      if (routePath === '/api/v1/tasks/{id}' && id === 'tsk_local_2') {
        return { response: { ok: true, status: 200 }, data: { id: 'tsk_local_2', ref: 'T-51' } };
      }
      if (routePath === '/api/v1/mail/conversations/{id}' && id === 'thr_local_3') {
        return { response: { ok: true, status: 200 }, data: { id: 'thr_local_3' } };
      }
      return { response: { ok: false, status: 404 }, error: { status: 404 } };
    });

    const router = createNotificationTapRouter({
      getApiClient: () => apiClient,
      isOffline: () => false,
      navigateToApp: (appId, opts) => {
        navigated.push({ appId, ...(opts?.view ? { view: opts.view } : {}) });
      },
    });

    const calTap = normalizeLocalNotificationTap(
      {
        notification: {
          request: {
            identifier: 'outpost-local-reminder:cal:evt_local_1',
            content: {
              title: 'Dentist',
              body: 'Calendar reminder',
              data: {
                event_type: 'calendar_reminder',
                target_kind: 'calendar_event',
                target_id: 'evt_local_1',
                occurrence: '2026-12-22T14:00:00Z',
                url: '/calendar?view=agenda&event=evt_local_1&occurrence=2026-12-22T14%3A00%3A00Z',
              },
            },
          },
        },
      },
      'warm_tap',
    );
    expect(calTap).not.toBeNull();
    expect(await router.handleTap(calTap!)).toMatchObject({
      status: 'opened_item',
      target: {
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_local_1',
        occurrence: '2026-12-22T14:00:00Z',
        date: '2026-12-22',
      },
    });

    const taskTap = normalizeLocalNotificationTap(
      {
        notification: {
          request: {
            identifier: 'outpost-local-reminder:task:tsk_local_2',
            content: {
              title: 'Pay rent',
              data: {
                eventType: 'task_reminder',
                targetKind: 'task',
                targetId: 'tsk_local_2',
              },
            },
          },
        },
      },
      'cold_launch',
    );
    expect(await router.handleTap(taskTap!)).toMatchObject({
      status: 'opened_item',
      launchMode: 'cold_launch',
      target: { kind: 'task', appId: 'tasks', id: 'tsk_local_2', label: 'Pay rent' },
    });

    const fuTap = normalizeLocalNotificationTap(
      {
        notification: {
          request: {
            identifier: 'outpost-local-reminder:followup:mfu_3',
            content: {
              title: 'Follow up: Contract',
              data: {
                event_type: 'mail_followup',
                url: '/mail?view=follow_ups&message=thr_local_3',
              },
            },
          },
        },
      },
      'warm_tap',
    );
    expect(await router.handleTap(fuTap!)).toMatchObject({
      status: 'opened_item',
      target: { kind: 'email-thread', appId: 'email', id: 'thr_local_3', view: 'follow_ups' },
    });

    // Wave 1 waiting_mail_send local notification lands cleanly in Email App
    const waitingTap = normalizeLocalNotificationTap(
      {
        notification: {
          request: {
            identifier: 'outpost-waiting-mail-send:pc_1',
            content: {
              title: 'Outpost',
              body: 'Email waiting to send — open Outpost to finish sending',
              data: {
                kind: 'waiting_mail_send',
                pendingChangeId: 'pc_1',
              },
            },
          },
        },
      },
      'warm_tap',
    );
    expect(await router.handleTap(waitingTap!)).toMatchObject({
      status: 'opened_app_root',
      appId: 'email',
      reason: 'local_waiting_mail',
    });

    expect(navigated).toEqual([
      { appId: 'calendar' },
      { appId: 'tasks' },
      { appId: 'email', view: 'follow_ups' },
      { appId: 'email' },
    ]);
    expect(openedTargets.map((t) => `${t.kind}:${t.id}`)).toEqual([
      'calendar-event:evt_local_1',
      'task:tsk_local_2',
      'email-thread:thr_local_3',
    ]);
    unsub();
  });

  it('hydrates un-hydrated fallback taps online via GET /api/v1/push/notifications/{reference} first and opens the exact item', async () => {
    const navigated: { readonly appId: AppId; readonly view?: string }[] = [];
    const openedTargets: WorkspaceLinkTarget[] = [];
    const requestedRefs: { readonly id: string; readonly type?: string }[] = [];
    const unsub = subscribeOverlayOpenInApp((target) => openedTargets.push(target));

    const apiClient = createFakeApiClient(async (routePath, init) => {
      if (routePath === '/api/v1/push/notifications/{id}') {
        const params = (
          init as {
            params?: { path?: { id?: string }; query?: { type?: string } };
          }
        )?.params;
        const id = params?.path?.id ?? '';
        requestedRefs.push({ id, type: params?.query?.type });

        if (id === 'prf_mail_123456789012345678901234') {
          return {
            response: { ok: true, status: 200 },
            data: {
              type: 'mail',
              id: 'msg_1',
              reference: id,
              target_kind: 'mail_thread',
              target_id: 'thr_hydrated_1',
              title: 'Maya Lin',
              body: 'Quarterly design review',
              url: '/mail?message=thr_hydrated_1',
              tag: 'mail:msg_1',
            },
          };
        }
        if (id === 'prf_cal_1234567890123456789012345') {
          return {
            response: { ok: true, status: 200 },
            data: {
              type: 'calendar_reminder',
              id: 'evt_hydrated_2',
              reference: id,
              target_kind: 'calendar_event',
              target_id: 'evt_hydrated_2',
              occurrence: '2026-12-21T09:00:00Z',
              title: 'Weekly Sync',
              body: 'Calendar reminder',
              url: '/calendar?date=2026-12-21&event=evt_hydrated_2&occurrence=2026-12-21T09%3A00%3A00Z&view=agenda',
              tag: 'calendar_reminder:evt_hydrated_2:2026-12-21T09:00:00Z',
            },
          };
        }
        if (id === 'prf_fu_only_123456789012345678901') {
          return {
            response: { ok: true, status: 200 },
            data: {
              type: 'mail',
              event_type: 'mail_followup',
              id: 'mfu_9',
              reference: id,
              target_kind: 'mail_followup',
              target_id: 'mfu_9',
              title: 'Follow-up reminder',
              body: 'No reply yet',
              url: '/mail?view=follow_ups',
              tag: 'mail_followup:mfu_9',
            },
          };
        }
      }
      return { response: { ok: false, status: 404 }, error: { status: 404 } };
    });

    const router = createNotificationTapRouter({
      getApiClient: () => apiClient,
      isOffline: () => false,
      navigateToApp: (appId, opts) => {
        navigated.push({ appId, ...(opts?.view ? { view: opts.view } : {}) });
      },
    });

    const mailFallback = await router.handleTap({
      launchMode: 'cold_launch',
      reference: 'prf_mail_123456789012345678901234',
      eventType: 'mail',
      isFallback: true,
      url: '/mail',
      title: 'New mail',
      body: 'Open Outpost to view.',
    });
    expect(mailFallback).toMatchObject({
      status: 'opened_item',
      hydratedInForeground: true,
      launchMode: 'cold_launch',
      target: {
        kind: 'email-thread',
        appId: 'email',
        id: 'thr_hydrated_1',
        label: 'Maya Lin',
      },
    });

    const calFallback = await router.handleTap({
      launchMode: 'warm_tap',
      reference: 'prf_cal_1234567890123456789012345',
      eventType: 'calendar_reminder',
      isFallback: true,
      title: 'Calendar reminder',
      body: 'Open Outpost to view.',
    });
    expect(calFallback).toMatchObject({
      status: 'opened_item',
      hydratedInForeground: true,
      target: {
        kind: 'calendar-event',
        appId: 'calendar',
        id: 'evt_hydrated_2',
        occurrence: '2026-12-21T09:00:00Z',
        date: '2026-12-21',
      },
    });

    // Follow-up without thread/message lands in Email follow_ups view
    const fuOnlyFallback = await router.handleTap({
      launchMode: 'warm_tap',
      reference: 'prf_fu_only_123456789012345678901',
      eventType: 'mail_followup',
      isFallback: true,
    });
    expect(fuOnlyFallback).toMatchObject({
      status: 'opened_app_root',
      appId: 'email',
      view: 'follow_ups',
      reason: 'followup_view',
      hydratedInForeground: true,
    });

    expect(requestedRefs).toEqual([
      { id: 'prf_mail_123456789012345678901234', type: 'mail' },
      { id: 'prf_cal_1234567890123456789012345', type: 'calendar_reminder' },
      { id: 'prf_fu_only_123456789012345678901', type: 'mail_followup' },
    ]);
    expect(navigated).toEqual([
      { appId: 'email' },
      { appId: 'calendar' },
      { appId: 'email', view: 'follow_ups' },
    ]);
    expect(openedTargets.map((t) => `${t.kind}:${t.id}`)).toEqual([
      'email-thread:thr_hydrated_1',
      'calendar-event:evt_hydrated_2',
    ]);
    unsub();
  });

  it('falls back to the parent App root when offline (skipping network hydration) or on transient 5xx without showing a deleted toast', async () => {
    const navigated: { readonly appId: AppId; readonly view?: string }[] = [];
    const toasts: NotificationTapToast[] = [];
    const getSpy = jest.fn(async () => ({
      response: { ok: false, status: 503 },
      error: { status: 503, detail: 'Service unavailable' },
    }));
    const apiClient = { GET: getSpy } as unknown as OutpostApiClient;

    let offline = true;
    const router = createNotificationTapRouter({
      getApiClient: () => apiClient,
      isOffline: () => offline,
      navigateToApp: (appId, opts) => {
        navigated.push({ appId, ...(opts?.view ? { view: opts.view } : {}) });
      },
      showToast: (toast) => toasts.push(toast),
    });

    const offlineMail = await router.handleTap({
      launchMode: 'cold_launch',
      reference: 'prf_offline_mail_1234567890123456',
      eventType: 'mail',
      isFallback: true,
    });
    expect(offlineMail).toEqual({
      status: 'fallback_app_root',
      appId: 'email',
      reason: 'offline',
      launchMode: 'cold_launch',
    });

    const offlineFollowUp = await router.handleTap({
      launchMode: 'warm_tap',
      reference: 'prf_offline_fu_123456789012345678',
      eventType: 'mail_followup',
      isFallback: true,
    });
    expect(offlineFollowUp).toEqual({
      status: 'fallback_app_root',
      appId: 'email',
      view: 'follow_ups',
      reason: 'offline',
      launchMode: 'warm_tap',
    });

    const offlineCal = await router.handleTap({
      launchMode: 'warm_tap',
      reference: 'prf_offline_cal_12345678901234567',
      eventType: 'calendar_reminder',
      isFallback: true,
    });
    expect(offlineCal).toEqual({
      status: 'fallback_app_root',
      appId: 'calendar',
      reason: 'offline',
      launchMode: 'warm_tap',
    });

    const offlineTask = await router.handleTap({
      launchMode: 'warm_tap',
      reference: 'prf_offline_task_1234567890123456',
      eventType: 'task_reminder',
      isFallback: true,
    });
    expect(offlineTask).toEqual({
      status: 'fallback_app_root',
      appId: 'tasks',
      reason: 'offline',
      launchMode: 'warm_tap',
    });

    // Zero network calls while offline!
    expect(getSpy).not.toHaveBeenCalled();

    // Online transient 503 also falls back cleanly without a false deleted toast
    offline = false;
    const transientTask = await router.handleTap({
      launchMode: 'warm_tap',
      reference: 'prf_503_task_12345678901234567890',
      eventType: 'task_reminder',
      isFallback: true,
    });
    expect(transientTask).toEqual({
      status: 'fallback_app_root',
      appId: 'tasks',
      reason: 'transient_error',
      launchMode: 'warm_tap',
    });
    expect(getSpy).toHaveBeenCalledTimes(1);
    expect(toasts).toHaveLength(0);
    expect(navigated).toEqual([
      { appId: 'email' },
      { appId: 'email', view: 'follow_ups' },
      { appId: 'calendar' },
      { appId: 'tasks' },
      { appId: 'tasks' },
    ]);
  });

  it('handles deleted and moved targets by landing in the parent App with item-appropriate non-blocking toasts, and heals moved targets when reference still resolves', async () => {
    const navigated: { readonly appId: AppId; readonly view?: string }[] = [];
    const toasts: NotificationTapToast[] = [];
    const openedTargets: WorkspaceLinkTarget[] = [];
    const unsub = subscribeOverlayOpenInApp((target) => openedTargets.push(target));

    const apiClient = createFakeApiClient(async (routePath, init) => {
      const id = (init as { params?: { path?: { id?: string } } })?.params?.path?.id;
      if (routePath === '/api/v1/push/notifications/{id}') {
        if (id === 'prf_healed_1234567890123456789012') {
          return {
            response: { ok: true, status: 200 },
            data: {
              type: 'mail',
              id: 'msg_moved',
              reference: id,
              target_kind: 'mail_thread',
              target_id: 'thr_new_location',
              title: 'Moved thread',
              body: 'Updated',
              url: '/mail?message=thr_new_location',
              tag: 'mail:msg_moved',
            },
          };
        }
        return { response: { ok: false, status: 404 }, error: { status: 404, code: 'not_found' } };
      }
      if (routePath === '/api/v1/tasks/{id}' && id === 'tsk_in_trash') {
        return {
          response: { ok: true, status: 200 },
          data: { id: 'tsk_in_trash', ref: 'T-99', deleted_at: '2026-12-20T08:00:00Z' },
        };
      }
      return { response: { ok: false, status: 404 }, error: { status: 404, code: 'not_found' } };
    });

    const router = createNotificationTapRouter({
      getApiClient: () => apiClient,
      isOffline: () => false,
      navigateToApp: (appId, opts) => {
        navigated.push({ appId, ...(opts?.view ? { view: opts.view } : {}) });
      },
      showToast: (toast) => toasts.push(toast),
    });

    // Open an overlay first to verify deleted-target navigation clears stale overlays
    openInAppLink('/notes/note_stale');
    expect(getOverlayDetailStack()).toHaveLength(1);

    // 1. Deleted mail fallback (404 from push detail hydration)
    const deletedMail = await router.handleTap({
      launchMode: 'warm_tap',
      reference: 'prf_deleted_mail_1234567890123456',
      eventType: 'mail',
      isFallback: true,
    });
    expect(deletedMail).toEqual({
      status: 'target_unavailable',
      appId: 'email',
      toastMessage: 'This message is no longer available',
      launchMode: 'warm_tap',
    });
    expect(getOverlayDetailStack()).toHaveLength(0);

    // 2. Deleted calendar event on hydrated tap (404 from calendar event endpoint)
    const deletedEvent = await router.handleTap({
      launchMode: 'warm_tap',
      eventType: 'calendar_reminder',
      url: '/calendar?view=agenda&event=evt_deleted&occurrence=2026-12-20T10%3A00%3A00Z',
      targetKind: 'calendar_event',
      targetId: 'evt_deleted',
      occurrence: '2026-12-20T10:00:00Z',
    });
    expect(deletedEvent).toEqual({
      status: 'target_unavailable',
      appId: 'calendar',
      toastMessage: 'This event is no longer available',
      launchMode: 'warm_tap',
    });

    // 3. Deleted (in Trash) task on local reminder tap
    const trashedTask = await router.handleTap({
      launchMode: 'warm_tap',
      source: 'local_reminder',
      eventType: 'task_reminder',
      targetKind: 'task',
      targetId: 'tsk_in_trash',
    });
    expect(trashedTask).toEqual({
      status: 'target_unavailable',
      appId: 'tasks',
      toastMessage: 'This task is no longer available',
      launchMode: 'warm_tap',
    });

    // 4. Deleted follow-up reminder
    const deletedFollowUp = await router.handleTap({
      launchMode: 'warm_tap',
      reference: 'prf_deleted_fu_123456789012345678',
      eventType: 'mail_followup',
      isFallback: true,
    });
    expect(deletedFollowUp).toEqual({
      status: 'target_unavailable',
      appId: 'email',
      view: 'follow_ups',
      toastMessage: 'This follow-up reminder is no longer available',
      launchMode: 'warm_tap',
    });

    // 5. Moved hydrated push whose old thread ID 404s but reference heals to updated thread ID
    const healed = await router.handleTap({
      launchMode: 'warm_tap',
      reference: 'prf_healed_1234567890123456789012',
      eventType: 'mail',
      url: '/mail?message=thr_old_location',
      targetKind: 'mail_thread',
      targetId: 'thr_old_location',
    });
    expect(healed).toMatchObject({
      status: 'opened_item',
      hydratedInForeground: true,
      target: { kind: 'email-thread', appId: 'email', id: 'thr_new_location' },
    });

    expect(toasts).toEqual([
      {
        message: 'This message is no longer available',
        appId: 'email',
        reason: 'deleted_or_moved',
      },
      {
        message: 'This event is no longer available',
        appId: 'calendar',
        reason: 'deleted_or_moved',
      },
      {
        message: 'This task is no longer available',
        appId: 'tasks',
        reason: 'deleted_or_moved',
      },
      {
        message: 'This follow-up reminder is no longer available',
        appId: 'email',
        reason: 'deleted_or_moved',
      },
    ]);
    expect(navigated).toEqual([
      { appId: 'email' },
      { appId: 'calendar' },
      { appId: 'tasks' },
      { appId: 'email', view: 'follow_ups' },
      { appId: 'email' },
    ]);
    expect(openedTargets.map((t) => `${t.kind}:${t.id}`)).toEqual([
      'email-thread:thr_new_location',
    ]);
    unsub();
  });

  it('follows ADR-0036 on HTTP 401: refreshes routine expiry, never wipes on transient refresh failure, avoids duplicate wipes, and wipes strictly on definitive revocation', async () => {
    const lifecycleSteps: string[] = [];
    const wipeEvents: TerminalWipeEvent[] = [];
    const navigated: AppId[] = [];
    const toasts: NotificationTapToast[] = [];
    let marker: TerminalWipeEvent | null = null;

    const markerStore: WipeInProgressMarkerStore = {
      async read() {
        return marker;
      },
      async write(event) {
        marker = event;
        lifecycleSteps.push(`marker:write:${event.reason}`);
      },
      async clear() {
        marker = null;
        lifecycleSteps.push('marker:clear');
      },
    };

    const terminalWipe: TerminalWipeCoordinator = {
      async triggerWipe(event) {
        wipeEvents.push(event);
        lifecycleSteps.push(`wipe:${event.reason}`);
      },
      registerParticipant: () => () => undefined,
    };

    // 1. Bare 401 while still signed_in (e.g. fetch wrapper hit retry_later on a shaky connection):
    //    MUST NOT wipe local data! Falls back cleanly to parent App root.
    const bare401Client = createFakeApiClient(async () => ({
      response: { ok: false, status: 401 },
      error: { status: 401, code: 'unauthorized', detail: 'Access token expired' },
    }));
    const bareRouter = createNotificationTapRouter({
      getApiClient: () => bare401Client,
      isOffline: () => false,
      getAuthStatus: () => 'signed_in',
      terminalWipe,
      wipeMarkerStore: markerStore,
      onReturnToSignIn: () => {
        lifecycleSteps.push('unexpected_sign_in');
      },
      navigateToApp: (appId) => {
        navigated.push(appId);
      },
      showToast: (toast) => toasts.push(toast),
    });

    expect(
      await bareRouter.handleTap({
        launchMode: 'cold_launch',
        reference: 'prf_transient_401_123456789012345',
        eventType: 'mail',
        isFallback: true,
      }),
    ).toEqual({
      status: 'fallback_app_root',
      appId: 'email',
      reason: 'transient_error',
      launchMode: 'cold_launch',
    });
    expect(wipeEvents).toEqual([]);
    expect(lifecycleSteps).toEqual([]);
    expect(navigated).toEqual(['email']);
    expect(toasts).toEqual([]);

    // 2. Explicit definitive revocation (`auth.revoked`) triggers crash-resilient terminal wipe
    //    and returns to sign-in without opening any Workspace screen.
    navigated.length = 0;
    const revokedClient = createFakeApiClient(async () => ({
      response: { ok: false, status: 401 },
      error: { status: 401, code: 'auth.revoked', detail: 'Session revoked' },
    }));
    const revokedRouter = createNotificationTapRouter({
      getApiClient: () => revokedClient,
      isOffline: () => false,
      getSessionContext: () => ({
        instanceUrl: 'https://mail.example.test',
        familyId: 'fam_revoked_1',
      }),
      terminalWipe,
      wipeMarkerStore: markerStore,
      onReturnToSignIn: () => {
        lifecycleSteps.push('return_to_sign_in');
      },
      navigateToApp: (appId) => {
        navigated.push(appId);
      },
    });

    expect(
      await revokedRouter.handleTap({
        launchMode: 'cold_launch',
        reference: 'prf_revoked_123456789012345678901',
        eventType: 'mail',
        isFallback: true,
      }),
    ).toEqual({
      status: 'revoked',
      wiped: true,
      launchMode: 'cold_launch',
    });
    expect(wipeEvents).toEqual([
      {
        reason: 'auth_revoked',
        instanceUrl: 'https://mail.example.test',
        familyId: 'fam_revoked_1',
      },
    ]);
    expect(lifecycleSteps).toEqual([
      'marker:write:auth_revoked',
      'wipe:auth_revoked',
      'marker:clear',
      'return_to_sign_in',
    ]);
    expect(navigated).toEqual([]);

    // 3. authSignOutController refreshes routine 401 expiry and retries cleanly without wiping,
    //    and handles confirmed revocation without triggering a duplicate terminalWipe call.
    let attempt = 0;
    const refreshingClient = createFakeApiClient(async (routePath) => {
      attempt += 1;
      if (attempt === 1) {
        return { response: { ok: false, status: 401 }, error: { status: 401 } };
      }
      if (routePath === '/api/v1/push/notifications/{id}') {
        return {
          response: { ok: true, status: 200 },
          data: {
            type: 'task_reminder',
            id: 'tsk_refreshed',
            target_kind: 'task',
            target_id: 'tsk_refreshed',
            title: 'Refreshed task',
            body: 'Task reminder',
            url: '/tasks/T-9',
            tag: 'task_reminder:tsk_refreshed',
          },
        };
      }
      return { response: { ok: false, status: 404 }, error: { status: 404 } };
    });

    const controllerRetryRouter = createNotificationTapRouter({
      getApiClient: () => refreshingClient,
      isOffline: () => false,
      terminalWipe,
      authSignOutController: {
        handleApiAuthFailure: jest.fn(async () => ({
          action: 'retry_with_token' as const,
          accessToken: 'fresh_token',
          accessExpiresAt: '2026-12-20T12:00:00Z',
          wiped: false as const,
        })),
      },
      navigateToApp: (appId) => {
        navigated.push(appId);
      },
    });
    expect(
      await controllerRetryRouter.handleTap({
        launchMode: 'warm_tap',
        reference: 'prf_refresh_ok_123456789012345678',
        eventType: 'task_reminder',
        isFallback: true,
      }),
    ).toMatchObject({
      status: 'opened_item',
      hydratedInForeground: true,
      target: { kind: 'task', appId: 'tasks', id: 'tsk_refreshed' },
    });
    expect(attempt).toBe(2);
    expect(wipeEvents).toHaveLength(1);

    // 4. When authSignOutController confirms revocation and already ran wipe,
    //    or when fetch wrapper already transitioned auth to signed_out, do NOT double-wipe.
    const signInCalls: string[] = [];
    const controllerWipedRouter = createNotificationTapRouter({
      getApiClient: () => bare401Client,
      isOffline: () => false,
      terminalWipe,
      authSignOutController: {
        handleApiAuthFailure: jest.fn(async () => ({
          action: 'wiped' as const,
          reason: 'refresh_rejected' as const,
          wiped: true as const,
        })),
      },
      onReturnToSignIn: () => {
        signInCalls.push('controller_wiped');
      },
      navigateToApp: () => undefined,
    });
    expect(
      await controllerWipedRouter.handleTap({
        launchMode: 'warm_tap',
        eventType: 'task_reminder',
        url: '/tasks/T-12',
        targetKind: 'task',
        targetId: 'tsk_12',
      }),
    ).toEqual({ status: 'revoked', wiped: true, launchMode: 'warm_tap' });
    expect(wipeEvents).toHaveLength(1);
    expect(signInCalls).toEqual(['controller_wiped']);

    let authAfterWrapper: 'signed_in' | 'signed_out' = 'signed_in';
    const wrapperWipedClient = createFakeApiClient(async () => {
      authAfterWrapper = 'signed_out';
      return { response: { ok: false, status: 401 }, error: { status: 401 } };
    });
    const wrapperWipedRouter = createNotificationTapRouter({
      getApiClient: () => wrapperWipedClient,
      isOffline: () => false,
      getAuthStatus: () => authAfterWrapper,
      terminalWipe,
      onReturnToSignIn: () => {
        signInCalls.push('wrapper_wiped');
      },
      navigateToApp: () => undefined,
    });
    expect(
      await wrapperWipedRouter.handleTap({
        launchMode: 'warm_tap',
        reference: 'prf_wrapper_wiped_123456789012345',
        eventType: 'mail',
        isFallback: true,
      }),
    ).toEqual({ status: 'revoked', wiped: true, launchMode: 'warm_tap' });
    expect(wipeEvents).toHaveLength(1);
    expect(signInCalls).toEqual(['controller_wiped', 'wrapper_wiped']);

    // 5. Truthful wiped: false when auth.revoked occurs with no terminalWipe coordinator configured.
    const noWipeRouter = createNotificationTapRouter({
      getApiClient: () => revokedClient,
      isOffline: () => false,
      navigateToApp: () => undefined,
    });
    expect(
      await noWipeRouter.handleTap({
        launchMode: 'warm_tap',
        reference: 'prf_no_wipe_123456789012345678901',
        eventType: 'mail',
        isFallback: true,
      }),
    ).toEqual({ status: 'revoked', wiped: false, launchMode: 'warm_tap' });
  });

  it('buffers listener events arriving while getInitialNotificationTap is pending so cold-launch taps never route twice, and catches listener errors cleanly', async () => {
    let resolveInitialTap: ((tap: {
      readonly notificationId: string;
      readonly reference?: string;
      readonly launchMode: 'cold_launch';
      readonly tappedAt: string;
      readonly eventType: 'mail';
      readonly isFallback: true;
    } | null) => void) | null = null;

    const listeners = new Set<
      (event: {
        readonly notificationId: string;
        readonly reference?: string;
        readonly launchMode: 'warm_tap';
        readonly tappedAt: string;
        readonly eventType: 'mail';
        readonly isFallback: true;
      }) => void
    >();

    const navigated: AppId[] = [];
    const caughtErrors: unknown[] = [];

    const router = createNotificationTapRouter({
      pushBridge: {
        getInitialNotificationTap: () =>
          new Promise((resolve) => {
            resolveInitialTap = resolve;
          }),
        addNotificationTapListener: (listener) => {
          listeners.add(listener as never);
          return {
            remove: () => {
              listeners.delete(listener as never);
            },
          };
        },
      },
      getApiClient: () => null,
      isOffline: () => true,
      navigateToApp: (appId) => {
        navigated.push(appId);
        if (navigated.length === 2) {
          throw new Error('navigation failed');
        }
      },
      onError: (err) => {
        caughtErrors.push(err);
      },
    });

    const startPromise = router.start();

    // Native side emits the exact same cold-launch notification over the listener
    // BEFORE getInitialNotificationTap() resolves.
    for (const listener of listeners) {
      listener({
        notificationId: 'cold_race_1',
        reference: 'prf_cold_race_1234567890123456789',
        launchMode: 'warm_tap',
        tappedAt: '2026-12-20T09:00:01Z',
        eventType: 'mail',
        isFallback: true,
      });
    }

    resolveInitialTap!({
      notificationId: 'cold_race_1',
      reference: 'prf_cold_race_1234567890123456789',
      launchMode: 'cold_launch',
      tappedAt: '2026-12-20T09:00:00Z',
      eventType: 'mail',
      isFallback: true,
    });

    const startResult = await startPromise;
    expect(startResult).toEqual({
      status: 'fallback_app_root',
      appId: 'email',
      reason: 'offline',
      launchMode: 'cold_launch',
    });
    // Routed exactly ONCE, not twice!
    expect(navigated).toEqual(['email']);

    // Next distinct warm tap whose navigateToApp throws is routed to onError instead of unhandled rejection.
    for (const listener of listeners) {
      listener({
        notificationId: 'warm_err_2',
        launchMode: 'warm_tap',
        tappedAt: '2026-12-20T09:05:00Z',
        eventType: 'mail',
        isFallback: true,
      });
    }
    // Flush microtasks deterministically (zero setTimeout)
    await Promise.resolve();
    await Promise.resolve();
    expect(caughtErrors).toHaveLength(1);
    expect((caughtErrors[0] as Error).message).toBe('navigation failed');

    router.dispose();
  });

  it('respects signed_out and 426 app_too_old without wiping local data, and supersedes stale overlapping taps deterministically', async () => {
    const wipeSpy = jest.fn(async () => undefined);
    const signInSpy = jest.fn();
    const navigated: AppId[] = [];
    const openedTargets: WorkspaceLinkTarget[] = [];
    const unsub = subscribeOverlayOpenInApp((target) => openedTargets.push(target));

    let resolveFirstFetch: ((value: unknown) => void) | null = null;
    const apiClient = createFakeApiClient(async (routePath, init) => {
      const id = (init as { params?: { path?: { id?: string } } })?.params?.path?.id;
      if (routePath === '/api/v1/push/notifications/{id}' && id === 'prf_slow_123456789012345678901234') {
        return new Promise((resolve) => {
          resolveFirstFetch = resolve;
        });
      }
      if (routePath === '/api/v1/push/notifications/{id}' && id === 'prf_426_1234567890123456789012345') {
        return {
          response: { ok: false, status: 426 },
          error: { status: 426, code: 'app_too_old' },
        };
      }
      if (routePath === '/api/v1/tasks/{id}' && id === 'tsk_fast') {
        return { response: { ok: true, status: 200 }, data: { id: 'tsk_fast', ref: 'T-1' } };
      }
      return { response: { ok: false, status: 404 }, error: { status: 404 } };
    });

    let authStatus: 'signed_in' | 'signed_out' = 'signed_out';
    const router = createNotificationTapRouter({
      getApiClient: () => apiClient,
      isOffline: () => false,
      getAuthStatus: () => authStatus,
      terminalWipe: {
        triggerWipe: wipeSpy,
        registerParticipant: () => () => undefined,
      },
      onReturnToSignIn: signInSpy,
      navigateToApp: (appId) => {
        navigated.push(appId);
      },
    });

    // Signed-out tap returns straight to sign-in without hitting API or wiping
    expect(
      await router.handleTap({
        launchMode: 'cold_launch',
        reference: 'prf_slow_123456789012345678901234',
        eventType: 'mail',
        isFallback: true,
      }),
    ).toEqual({ status: 'signed_out', launchMode: 'cold_launch' });
    expect(signInSpy).toHaveBeenCalledTimes(1);
    expect(wipeSpy).not.toHaveBeenCalled();

    // 426 app_too_old must preserve local data (ADR-0037)
    authStatus = 'signed_in';
    expect(
      await router.handleTap({
        launchMode: 'warm_tap',
        reference: 'prf_426_1234567890123456789012345',
        eventType: 'mail',
        isFallback: true,
      }),
    ).toEqual({ status: 'deferred_app_too_old', launchMode: 'warm_tap' });
    expect(wipeSpy).not.toHaveBeenCalled();

    // Overlapping taps: slow tap A is superseded by fast tap B without any timers/sleeps
    const slowPromise = router.handleTap({
      launchMode: 'warm_tap',
      reference: 'prf_slow_123456789012345678901234',
      eventType: 'mail',
      isFallback: true,
    });
    const fastRes = await router.handleTap({
      launchMode: 'warm_tap',
      eventType: 'task_reminder',
      url: '/tasks/T-1',
      targetKind: 'task',
      targetId: 'tsk_fast',
    });
    expect(fastRes).toMatchObject({
      status: 'opened_item',
      target: { kind: 'task', appId: 'tasks', id: 'tsk_fast' },
    });

    resolveFirstFetch!({
      response: { ok: true, status: 200 },
      data: {
        type: 'mail',
        id: 'msg_late',
        target_kind: 'mail_thread',
        target_id: 'thr_late',
        title: 'Late',
        body: 'Should be ignored',
        url: '/mail?message=thr_late',
        tag: 'mail:msg_late',
      },
    });
    expect(await slowPromise).toEqual({ status: 'superseded', launchMode: 'warm_tap' });
    expect(navigated).toEqual(['tasks']);
    expect(openedTargets.map((t) => t.id)).toEqual(['tsk_fast']);
    unsub();
  });

  it('queues notification taps behind App Lock without hydrating or navigating, flushes immediately upon unlock, and discards on clear (#1239)', async () => {
    let locked = true;
    const apiCalls: string[] = [];
    const navigated: AppId[] = [];
    const openedTargets: WorkspaceLinkTarget[] = [];

    const apiClient = createFakeApiClient(async (routePath) => {
      apiCalls.push(routePath);
      return {
        response: { ok: true, status: 200 },
        data: { id: 'thr_locked_1', subject: 'Private message' },
      };
    });

    const router = createNotificationTapRouter({
      getApiClient: () => apiClient,
      isOffline: () => false,
      isReady: () => true,
      getAuthStatus: () => 'signed_in',
      isLocked: () => locked,
      navigateToApp: (appId) => {
        navigated.push(appId);
      },
      openTarget: (target) => {
        openedTargets.push(target);
      },
    });

    // Tap while locked is queued in memory with zero network or navigation side effects.
    const queuedRes = await router.handleTap({
      launchMode: 'warm_tap',
      eventType: 'mail',
      targetKind: 'mail_thread',
      targetId: 'thr_locked_1',
      url: '/mail?message=thr_locked_1',
    });
    expect(queuedRes).toEqual({ status: 'queued', launchMode: 'warm_tap' });
    expect(router.getPendingTap()?.targetId).toBe('thr_locked_1');
    expect(apiCalls).toEqual([]);
    expect(navigated).toEqual([]);
    expect(openedTargets).toEqual([]);

    // Flushing while still locked remains queued.
    expect(await router.flushPendingTap()).toEqual({ status: 'queued', launchMode: 'warm_tap' });
    expect(router.getPendingTap()?.targetId).toBe('thr_locked_1');

    // Unlocking and flushing opens the pending notification target immediately.
    locked = false;
    const flushed = await router.flushPendingTap();
    expect(flushed).toMatchObject({
      status: 'opened_item',
      target: { kind: 'email-thread', appId: 'email', id: 'thr_locked_1' },
    });
    expect(router.getPendingTap()).toBeNull();
    expect(openedTargets.map((t) => t.id)).toEqual(['thr_locked_1']);

    // Dynamic setLockGuard defers a second tap; clearPendingTap discards it cleanly (cancel/wipe).
    const detachGuard = router.setLockGuard(() => true);
    const secondQueued = await router.handleTap({
      launchMode: 'warm_tap',
      eventType: 'task_reminder',
      targetKind: 'task',
      targetId: 'tsk_cancelled',
    });
    expect(secondQueued).toEqual({ status: 'queued', launchMode: 'warm_tap' });
    router.clearPendingTap();
    expect(router.getPendingTap()).toBeNull();
    detachGuard();
    expect(await router.flushPendingTap()).toBeNull();
    expect(openedTargets.map((t) => t.id)).toEqual(['thr_locked_1']);
  });

  it('seeds QueryClient directly and persists to cache.db with fetched conversation and message payloads before opening so the reader never double-fetches and stays readable offline (#1333)', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-tap-seed-'));
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const conversationPayload = {
      id: 'thr_seed_1',
      account_id: 'acc_1',
      subject: 'Quarterly review',
      messages: [
        {
          id: 'msg_seed_1',
          thread_id: 'thr_seed_1',
          account_id: 'acc_1',
          folder_id: 'fld_inbox',
          subject: 'Quarterly review',
          snippet: 'Notes attached',
          received_at: '2026-12-23T10:00:00Z',
          is_read: false,
          is_flagged: false,
          has_html: true,
        },
      ],
    };
    const messagePayload = {
      id: 'msg_seed_2',
      thread_id: 'thr_seed_2',
      account_id: 'acc_1',
      folder_id: 'fld_inbox',
      subject: 'Flight confirmation',
      text_body: 'Gate 12B',
      received_at: '2026-12-23T10:05:00Z',
      is_read: false,
      is_flagged: false,
      has_html: false,
    };

    const apiClient = createFakeApiClient(async (routePath, init) => {
      const id = (init as { params?: { path?: { id?: string } } })?.params?.path?.id;
      if (routePath === '/api/v1/mail/conversations/{id}' && id === 'thr_seed_1') {
        return {
          response: new Response(null, { status: 200, headers: { 'X-Outpost-Seq': '42' } }),
          data: conversationPayload,
        };
      }
      if (routePath === '/api/v1/mail/messages/{id}' && id === 'msg_seed_2') {
        return {
          response: new Response(null, { status: 200, headers: { 'X-Outpost-Seq': '43' } }),
          data: messagePayload,
        };
      }
      return { response: { ok: false, status: 404 }, error: { status: 404 } };
    });

    let cachedConvAtOpen: unknown = null;
    let cachedMsgAtOpen: unknown = null;

    const router = createNotificationTapRouter({
      getApiClient: () => apiClient,
      queryClient,
      getCacheStore: () => cacheStore,
      isOffline: () => false,
      navigateToApp: () => undefined,
      openTarget: (target) => {
        if (target.kind === 'email-thread') {
          cachedConvAtOpen = queryClient.getQueryData(MAIL_QUERY_KEYS.conversation(target.id));
        } else if (target.kind === 'email-message') {
          cachedMsgAtOpen = queryClient.getQueryData(MAIL_QUERY_KEYS.message(target.id));
        }
      },
    });

    try {
      // 1. Thread tap seeds MAIL_QUERY_KEYS.conversation(id) BEFORE openTarget runs.
      const threadRes = await router.handleTap({
        launchMode: 'warm_tap',
        eventType: 'mail',
        targetKind: 'mail_thread',
        targetId: 'thr_seed_1',
        url: '/mail?message=thr_seed_1',
      });
      expect(threadRes).toMatchObject({ status: 'opened_item', target: { kind: 'email-thread', id: 'thr_seed_1' } });
      expect(cachedConvAtOpen).toEqual(conversationPayload);

      // Reader query with 20s staleTime hits the seeded QueryClient entry without a second GET!
      const readerConvFetch = jest.fn(async () => ({ id: 'should_not_fetch' }));
      const resolvedConv = await queryClient.fetchQuery({
        queryKey: MAIL_QUERY_KEYS.conversation('thr_seed_1'),
        staleTime: 20_000,
        queryFn: readerConvFetch,
      });
      expect(resolvedConv).toEqual(conversationPayload);
      expect(readerConvFetch).not.toHaveBeenCalled();

      // 2. Message tap seeds MAIL_QUERY_KEYS.message(id) BEFORE openTarget runs.
      const msgRes = await router.handleTap({
        launchMode: 'warm_tap',
        eventType: 'mail',
        targetKind: 'mail_message',
        targetId: 'msg_seed_2',
        url: '/mail?message=msg_seed_2',
      });
      expect(msgRes).toMatchObject({ status: 'opened_item', target: { kind: 'email-message', id: 'msg_seed_2' } });
      expect(cachedMsgAtOpen).toEqual(messagePayload);

      const readerMsgFetch = jest.fn(async () => ({ id: 'should_not_fetch' }));
      const resolvedMsg = await queryClient.fetchQuery({
        queryKey: MAIL_QUERY_KEYS.message('msg_seed_2'),
        staleTime: 20_000,
        queryFn: readerMsgFetch,
      });
      expect(resolvedMsg).toEqual(messagePayload);
      expect(readerMsgFetch).not.toHaveBeenCalled();

      // Background cache.db persistence keeps tapped emails readable offline after restart.
      await expect(
        (async () => {
          for (let attempt = 0; attempt < 20; attempt += 1) {
            const convRow = await getCachedMailConversation(cacheStore, 'thr_seed_1');
            const msgRow = await getCachedMailMessage(cacheStore, 'msg_seed_2');
            if (convRow?.detail && msgRow?.detail) {
              return { conv: convRow.detail, msg: msgRow.detail };
            }
            await Promise.resolve();
          }
          return null;
        })(),
      ).resolves.toEqual({ conv: conversationPayload, msg: messagePayload });

      // 3. Unavailable 404 target does NOT seed QueryClient.
      const missingRes = await router.handleTap({
        launchMode: 'warm_tap',
        eventType: 'mail',
        targetKind: 'mail_message',
        targetId: 'msg_missing_9',
        url: '/mail?message=msg_missing_9',
      });
      expect(missingRes).toMatchObject({ status: 'target_unavailable' });
      expect(queryClient.getQueryData(MAIL_QUERY_KEYS.message('msg_missing_9'))).toBeUndefined();
    } finally {
      queryClient.clear();
      await cacheStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
