import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import {
  deleteNotificationDismissals,
  dismissalsToRevisionMap,
  dismissalsToTagSet,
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
  it('optimistically upserts dismissals, filters out admin:insecure-http, closes matching OS tags, and persists via PUT', async () => {
    const queryClient = new QueryClient();
    const userID = 'usr_1';
    const closeTab = vi.fn();
    const fakeTabNotif = { onclose: null, close: closeTab } as unknown as Notification;
    trackTabNotification('outpost-task-tsk_1', fakeTabNotif);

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
    expect([...dismissalsToTagSet(cached)]).toEqual(['outpost-task-tsk_1']);
  });

  it('sends DELETE with only active Bell item_ids so Restore dismissed preserves dismissed reminders', async () => {
    const queryClient = new QueryClient();
    const userID = 'usr_1';
    const key = notificationDismissalsQueryKey(userID);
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

  it('closes dismissed tags and resolved mail/task/calendar OS notifications while keeping active ones open', async () => {
    const queryClient = new QueryClient();
    const userID = 'usr_sweep';
    queryClient.setQueryData(['mail', userID, 'folders'], [
      { id: 'mfl_inbox', role: 'inbox' },
      { id: 'mfl_archive', role: 'archive' },
    ]);

    const closeDismissedCal = vi.fn();
    const closeReadMail = vi.fn();
    const closeUnreadMail = vi.fn();
    const closeDoneTask = vi.fn();
    const closeOpenTask = vi.fn();
    const closeDeletedCal = vi.fn();

    const activeSW = [
      { tag: 'outpost-calendar-evt_dismissed', close: closeDismissedCal },
      { tag: 'outpost-mail-msg_read', close: closeReadMail },
      { tag: 'outpost-mail-msg_unread', close: closeUnreadMail },
      { tag: 'outpost-task-tsk_done', close: closeDoneTask },
      { tag: 'outpost-task-tsk_open', close: closeOpenTask },
      { tag: 'outpost-calendar-evt_deleted', close: closeDeletedCal },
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

    const getSpy = vi.spyOn(apiClient, 'GET').mockImplementation((async (path: string, opts?: { params?: { path?: { id?: string } } }) => {
      const id = opts?.params?.path?.id;
      if (path === '/api/v1/mail/messages/{id}' && id === 'msg_read') {
        return { data: { id, is_read: true, folder_id: 'mfl_inbox' }, response: new Response(null, { status: 200 }) };
      }
      if (path === '/api/v1/mail/messages/{id}' && id === 'msg_unread') {
        return { data: { id, is_read: false, folder_id: 'mfl_inbox' }, response: new Response(null, { status: 200 }) };
      }
      if (path === '/api/v1/tasks/{id}' && id === 'tsk_done') {
        return { data: { id, completed_at: '2026-12-15T12:00:00Z', due_date: '2026-12-15', reminder: { kind: 'at_time' } }, response: new Response(null, { status: 200 }) };
      }
      if (path === '/api/v1/tasks/{id}' && id === 'tsk_open') {
        return { data: { id, due_date: '2026-12-15', reminder: { kind: 'at_time' } }, response: new Response(null, { status: 200 }) };
      }
      if (path === '/api/v1/calendar/events/{id}' && id === 'evt_deleted') {
        return { data: undefined, response: new Response(null, { status: 404 }) };
      }
      throw new Error(`unexpected GET ${path} ${id}`);
    }) as never);

    try {
      await sweepStaleOSNotifications({
        queryClient,
        userID,
        dismissedTags: new Set(['outpost-calendar-evt_dismissed']),
      });

      expect(closeDismissedCal).toHaveBeenCalledTimes(1);
      expect(closeReadMail).toHaveBeenCalledTimes(1);
      expect(closeUnreadMail).not.toHaveBeenCalled();
      expect(closeDoneTask).toHaveBeenCalledTimes(1);
      expect(closeOpenTask).not.toHaveBeenCalled();
      expect(closeDeletedCal).toHaveBeenCalledTimes(1);
      // Dismissed calendar tag was closed before issuing any event GET request.
      expect(getSpy).toHaveBeenCalledTimes(5);
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    }
  });
});
