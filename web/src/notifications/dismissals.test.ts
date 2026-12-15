import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import {
  deleteNotificationDismissals,
  dismissalsToRevisionMap,
  dismissalsToTagMap,
  notificationDismissalsQueryKey,
  upsertNotificationDismissals,
  type NotificationDismissal,
} from './dismissals';
import {
  parseOSNotificationTag,
  sweepStaleOSNotifications,
  trackTabNotification,
} from './web-push';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('notification dismissal sync store', () => {
  it('cancels in-flight queries, optimistically upserts dismissals, filters out admin:insecure-http, closes matching OS tags, and persists via PUT', async () => {
    const queryClient = new QueryClient();
    const userID = 'usr_1';
    const cancelSpy = vi.spyOn(queryClient, 'cancelQueries');
    const closeTab = vi.fn();
    const fakeTabNotif = { onclose: null, close: closeTab } as unknown as Notification;
    trackTabNotification('outpost-task-tsk_1', fakeTabNotif, userID);

    const putSpy = vi.spyOn(apiClient, 'PUT').mockResolvedValue({
      data: {
        items: [
          {
            item_id: 'storage:workspace',
            revision: 'warning',
            dismissed_at: '2026-12-15T12:00:00Z',
          },
          {
            item_id: 'task-reminder:["tsk_1","2027-03-10T10:00:00Z"]',
            revision: '1804672800000',
            notification_tag: 'outpost-task-tsk_1',
            dismissed_at: '2026-12-15T12:00:00Z',
          },
        ],
      },
      response: new Response(null, { status: 200 }),
    } as never);

    await upsertNotificationDismissals(queryClient, userID, [
      { item_id: 'admin:insecure-http', revision: 'insecure-http' },
      { item_id: 'storage:workspace', revision: 'warning' },
      {
        item_id: 'task-reminder:["tsk_1","2027-03-10T10:00:00Z"]',
        revision: '1804672800000',
        notification_tag: 'outpost-task-tsk_1',
      },
    ]);

    expect(cancelSpy).toHaveBeenCalledWith({ queryKey: notificationDismissalsQueryKey(userID) });
    expect(closeTab).toHaveBeenCalledTimes(1);
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(putSpy).toHaveBeenCalledWith('/api/v1/me/notifications/dismissals', {
      body: {
        items: [
          { item_id: 'storage:workspace', revision: 'warning' },
          {
            item_id: 'task-reminder:["tsk_1","2027-03-10T10:00:00Z"]',
            revision: '1804672800000',
            notification_tag: 'outpost-task-tsk_1',
          },
        ],
      },
    });

    const cached = queryClient.getQueryData<NotificationDismissal[]>(notificationDismissalsQueryKey(userID));
    expect(dismissalsToRevisionMap(cached)).toEqual({
      'storage:workspace': 'warning',
      'task-reminder:["tsk_1","2027-03-10T10:00:00Z"]': '1804672800000',
    });
    expect(dismissalsToTagMap(cached).get('outpost-task-tsk_1')).toBe(Date.parse('2026-12-15T12:00:00Z'));
  });

  it('cancels in-flight queries and sends DELETE with only active Bell item_ids so Restore dismissed preserves dismissed reminders', async () => {
    const queryClient = new QueryClient();
    const userID = 'usr_1';
    const key = notificationDismissalsQueryKey(userID);
    const cancelSpy = vi.spyOn(queryClient, 'cancelQueries');
    queryClient.setQueryData<NotificationDismissal[]>(key, [
      { item_id: 'storage:workspace', revision: 'warning', dismissed_at: '2026-12-15T12:00:00Z' },
      { item_id: 'sync:conn_1', revision: 'error:fail', dismissed_at: '2026-12-15T12:00:00Z' },
      {
        item_id: 'calendar:["evt_1","","2027-03-10T09:45:00Z"]',
        revision: '1804671900000',
        notification_tag: 'outpost-calendar-evt_1',
        dismissed_at: '2026-12-15T12:00:00Z',
      },
    ]);

    const delSpy = vi.spyOn(apiClient, 'DELETE').mockResolvedValue({
      response: new Response(null, { status: 204 }),
    } as never);

    await deleteNotificationDismissals(queryClient, userID, ['storage:workspace', 'sync:conn_1', 'storage:workspace']);

    expect(cancelSpy).toHaveBeenCalledWith({ queryKey: key });
    expect(delSpy).toHaveBeenCalledTimes(1);
    expect(delSpy).toHaveBeenCalledWith('/api/v1/me/notifications/dismissals', {
      body: { item_ids: ['storage:workspace', 'sync:conn_1'] },
    });
    const remaining = queryClient.getQueryData<NotificationDismissal[]>(key) ?? [];
    expect(remaining.map((d) => d.item_id)).toEqual(['calendar:["evt_1","","2027-03-10T09:45:00Z"]']);
  });
});

describe('OS notification tag parsing and next-open sweep', () => {
  it('parses mail, follow-up, calendar (with or without occurrence), and task tags', () => {
    expect(parseOSNotificationTag('outpost-mail-msg_0195a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b')).toEqual({
      kind: 'mail',
      id: 'msg_0195a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
    });
    expect(parseOSNotificationTag('outpost-mail-usr_1-batch')).toBeNull();
    expect(parseOSNotificationTag('outpost-mail-followup-mfu_0195a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b')).toEqual({
      kind: 'mail_followup',
      id: 'mfu_0195a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
    });
    expect(parseOSNotificationTag('outpost-task-tsk_0195a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b')).toEqual({
      kind: 'task',
      id: 'tsk_0195a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
    });
    expect(parseOSNotificationTag('outpost-calendar-evt_0195a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b')).toEqual({
      kind: 'calendar',
      eventID: 'evt_0195a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
    });
    expect(parseOSNotificationTag('outpost-calendar-evt_0195a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b-2027-03-10T10:00:00Z')).toEqual({
      kind: 'calendar',
      eventID: 'evt_0195a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
      occurrence: '2027-03-10T10:00:00Z',
    });
  });

  it('closes dismissed/resolved notifications via push detail endpoint, keeps newer reminders with the same tag open, and skips other users on shared browsers', async () => {
    const userID = 'usr_sweep';
    const dismissedAt = Date.parse('2026-12-15T12:00:00Z');
    const shownBeforeDismiss = dismissedAt - 60_000;
    const shownAfterDismiss = dismissedAt + 60_000;

    const closeDismissedCal = vi.fn();
    const closeNewerAlarmCal = vi.fn();
    const closeOtherUserMail = vi.fn();
    const closeReadMail = vi.fn();
    const closeUnreadMail = vi.fn();
    const closeDoneTask = vi.fn();
    const closeOpenTask = vi.fn();
    const closeDeletedCal = vi.fn();

    const activeSW = [
      { tag: 'outpost-calendar-evt_dismissed', data: { user_id: userID, shown_at: shownBeforeDismiss }, close: closeDismissedCal },
      // Same tag as an older dismissal, but shown AFTER that dismissal (e.g., second alarm or rescheduled reminder): must NOT be closed!
      { tag: 'outpost-calendar-evt_second_alarm', data: { user_id: userID, shown_at: shownAfterDismiss }, close: closeNewerAlarmCal },
      // Notification belonging to another user on the same shared browser: must be skipped even though API would 404.
      { tag: 'outpost-mail-msg_other_user', data: { user_id: 'usr_other', shown_at: shownBeforeDismiss }, close: closeOtherUserMail },
      { tag: 'outpost-mail-msg_read', data: { user_id: userID, shown_at: shownBeforeDismiss }, close: closeReadMail },
      { tag: 'outpost-mail-msg_unread', data: { user_id: userID, shown_at: shownBeforeDismiss }, close: closeUnreadMail },
      { tag: 'outpost-task-tsk_done', data: { user_id: userID, shown_at: shownBeforeDismiss }, close: closeDoneTask },
      { tag: 'outpost-task-tsk_open', data: { user_id: userID, shown_at: shownBeforeDismiss }, close: closeOpenTask },
      { tag: 'outpost-calendar-evt_deleted', data: { user_id: userID, shown_at: shownBeforeDismiss }, close: closeDeletedCal },
    ];

    const origNav = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        serviceWorker: {
          getRegistration: vi.fn(async () => ({
            getNotifications: vi.fn(async () => activeSW),
          })),
        },
      },
    });

    const getSpy = vi.spyOn(apiClient, 'GET').mockImplementation((async (
      path: string,
      opts?: { params?: { path?: { id?: string }; query?: { type?: string } } },
    ) => {
      expect(path).toBe('/api/v1/push/notifications/{id}');
      const id = opts?.params?.path?.id;
      if (id === 'msg_read') return { data: { id, resolved: true }, response: new Response(null, { status: 200 }) };
      if (id === 'msg_unread') return { data: { id, resolved: false }, response: new Response(null, { status: 200 }) };
      if (id === 'tsk_done') return { data: { id, resolved: true }, response: new Response(null, { status: 200 }) };
      if (id === 'tsk_open') return { data: { id, resolved: false }, response: new Response(null, { status: 200 }) };
      if (id === 'evt_second_alarm') return { data: { id, resolved: false }, response: new Response(null, { status: 200 }) };
      if (id === 'evt_deleted') return { data: undefined, response: new Response(null, { status: 404 }) };
      throw new Error(`unexpected GET ${path} ${id}`);
    }) as never);

    try {
      await sweepStaleOSNotifications({
        userID,
        dismissedAtByTag: new Map([
          ['outpost-calendar-evt_dismissed', dismissedAt],
          ['outpost-calendar-evt_second_alarm', dismissedAt],
        ]),
      });

      expect(closeDismissedCal).toHaveBeenCalledTimes(1);
      expect(closeNewerAlarmCal).not.toHaveBeenCalled();
      expect(closeOtherUserMail).not.toHaveBeenCalled();
      expect(closeReadMail).toHaveBeenCalledTimes(1);
      expect(closeUnreadMail).not.toHaveBeenCalled();
      expect(closeDoneTask).toHaveBeenCalledTimes(1);
      expect(closeOpenTask).not.toHaveBeenCalled();
      expect(closeDeletedCal).toHaveBeenCalledTimes(1);
      // Dismissed calendar tag and other user's mail tag made zero API calls.
      expect(getSpy).toHaveBeenCalledTimes(6);
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    }
  });
});
