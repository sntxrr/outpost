import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import {
  getBrowserTimeZone,
  resetDateTimePreferencesForTests,
  setDateTimePreferences,
} from '../lib/date-time';
import {
  calendarNotificationTag,
  calendarNotificationTarget,
  closeServiceWorkerNotifications,
  isOpenNotificationTarget,
  isWebPushSupported,
  mailFollowUpNotificationTag,
  parseOSNotificationTag,
  pushDevicesQuery,
  pushDevicesQueryKey,
  registerOpenNotificationTarget,
  removePushDevice,
  subscribeCurrentBrowser,
  sweepStaleOSNotifications,
  updateMobilePushDevice,
} from './web-push';

afterEach(() => {
  resetDateTimePreferencesForTests();
  vi.restoreAllMocks();
});

describe('calendarNotificationTarget and open target registry', () => {
  it('returns plain event ID for non-recurring events and occurrence-scoped key for recurring events', () => {
    expect(calendarNotificationTarget('')).toBeNull();
    expect(calendarNotificationTarget(null)).toBeNull();
    expect(calendarNotificationTarget('evt_abc')).toBe('evt_abc');
    expect(calendarNotificationTarget('evt_abc', '')).toBe('evt_abc');
    expect(calendarNotificationTarget('evt_abc', '2027-03-10T10:00:00Z')).toBe('calendar:evt_abc:2027-03-10T10:00:00Z');
  });

  it('builds calendar notification tags matching the backend detail endpoint', () => {
    expect(calendarNotificationTag('')).toBeNull();
    expect(calendarNotificationTag('evt_abc')).toBe('outpost-calendar-evt_abc');
    expect(calendarNotificationTag('evt_abc', '2027-03-10T10:00:00Z')).toBe('outpost-calendar-evt_abc-2027-03-10T10:00:00Z');
  });

  it('tracks ref-counted open targets and keeps recurring occurrences isolated', () => {
    const day1 = calendarNotificationTarget('evt_series', '2027-03-10T10:00:00Z');
    const day2 = calendarNotificationTarget('evt_series', '2027-03-11T10:00:00Z');

    const releaseDialog = registerOpenNotificationTarget(day1);
    const releaseToast = registerOpenNotificationTarget(day1);

    expect(isOpenNotificationTarget(day1)).toBe(true);
    expect(isOpenNotificationTarget(day2)).toBe(false);
    expect(isOpenNotificationTarget('evt_series')).toBe(false);

    // Releasing one holder keeps the target open while the second remains mounted.
    releaseDialog();
    expect(isOpenNotificationTarget(day1)).toBe(true);
    // Double-release is a safe no-op.
    releaseDialog();
    expect(isOpenNotificationTarget(day1)).toBe(true);

    releaseToast();
    expect(isOpenNotificationTarget(day1)).toBe(false);
  });

  it('closes matching service worker notifications by tag', async () => {
    const closeMatch = vi.fn();
    const getNotifications = vi.fn(async ({ tag }: { tag?: string }) => (
      tag === 'outpost-calendar-evt_1' ? [{ close: closeMatch }] : []
    ));
    const origNav = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        serviceWorker: {
          getRegistration: vi.fn(async () => ({ getNotifications })),
        },
      },
    });
    try {
      await closeServiceWorkerNotifications(['outpost-calendar-evt_1', 'outpost-calendar-evt_1', null]);
      expect(getNotifications).toHaveBeenCalledTimes(1);
      expect(getNotifications).toHaveBeenCalledWith({ tag: 'outpost-calendar-evt_1' });
      expect(closeMatch).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    }
  });
});

describe('web-push subscription timezone header', () => {
  it('always records the browser timezone in X-Outpost-Timezone so server calendar_timezone fallback stays accurate per device', async () => {
    const p256dh = new Uint8Array([1, 2, 3, 4]).buffer;
    const auth = new Uint8Array([5, 6, 7, 8]).buffer;
    const subscription = {
      endpoint: 'https://push.example.test/sub/1',
      options: { applicationServerKey: null },
      getKey: (name: string) => (name === 'p256dh' ? p256dh : auth),
      unsubscribe: vi.fn(async () => true),
    };
    const registration = {
      active: {} as ServiceWorker,
      pushManager: {
        getSubscription: vi.fn(async () => subscription),
        subscribe: vi.fn(async () => subscription),
      },
    };
    const origNav = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        userAgent: 'Mozilla/5.0 Chrome/130.0.0.0',
        serviceWorker: {
          register: vi.fn(async () => registration),
        },
      },
    });

    const getSpy = vi.spyOn(apiClient, 'GET').mockResolvedValue({
      data: { enabled: true, public_key: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U' },
      response: new Response(null, { status: 200 }),
    } as never);
    const postSpy = vi.spyOn(apiClient, 'POST').mockResolvedValue({
      data: { id: 'psb_1', current: true, endpoint_hash: 'abc', device_label: 'Chrome', created_at: '2026-12-09T00:00:00Z' },
      response: new Response(null, { status: 201 }),
    } as never);

    try {
      setDateTimePreferences({ timezone: 'Asia/Tokyo' });
      await subscribeCurrentBrowser();
      expect(getSpy).toHaveBeenCalledTimes(1);
      expect(postSpy).toHaveBeenLastCalledWith('/api/v1/push/subscriptions', expect.objectContaining({
        headers: { 'X-Outpost-Timezone': getBrowserTimeZone() },
      }));

      setDateTimePreferences({ timezone: '' });
      await subscribeCurrentBrowser();
      expect(postSpy).toHaveBeenLastCalledWith('/api/v1/push/subscriptions', expect.objectContaining({
        headers: { 'X-Outpost-Timezone': getBrowserTimeZone() },
      }));
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    }
  });
});

describe('mail_followup OS notification tag and stale sweep', () => {
  it('builds and parses outpost-mail-followup-<mfu> tags', () => {
    expect(mailFollowUpNotificationTag('')).toBeNull();
    expect(mailFollowUpNotificationTag('mfu_1234')).toBe('outpost-mail-followup-mfu_1234');
    expect(parseOSNotificationTag('outpost-mail-followup-mfu_1234')).toEqual({
      kind: 'mail_followup',
      id: 'mfu_1234',
    });
  });

  it('sweeps dismissed and resolved mail_followup OS notifications while keeping unresolved ones open', async () => {
    const closeDismissed = vi.fn();
    const closeResolved = vi.fn();
    const closeActive = vi.fn();

    const activeNotifications = [
      {
        tag: 'outpost-mail-followup-mfu_dismissed',
        data: { user_id: 'usr_1', shown_at: 1_000 },
        close: closeDismissed,
      },
      {
        tag: 'outpost-mail-followup-mfu_resolved',
        data: { user_id: 'usr_1', shown_at: 1_000 },
        close: closeResolved,
      },
      {
        tag: 'outpost-mail-followup-mfu_active',
        data: { user_id: 'usr_1', shown_at: 1_000 },
        close: closeActive,
      },
    ];
    const origNav = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        serviceWorker: {
          getRegistration: vi.fn(async () => ({
            getNotifications: vi.fn(async () => activeNotifications),
          })),
        },
      },
    });

    const getSpy = vi.spyOn(apiClient, 'GET').mockImplementation((async (_path: string, opts?: { params?: { path?: { id?: string }; query?: { type?: string } } }) => {
      const id = opts?.params?.path?.id;
      if (id === 'mfu_resolved') {
        return { data: { resolved: true }, response: new Response(null, { status: 200 }) };
      }
      return { data: { resolved: false }, response: new Response(null, { status: 200 }) };
    }) as never);

    try {
      await sweepStaleOSNotifications({
        userID: 'usr_1',
        dismissedAtByTag: new Map([['outpost-mail-followup-mfu_dismissed', 2_000]]),
        kinds: ['mail'],
      });

      expect(closeDismissed).toHaveBeenCalledTimes(1);
      expect(closeResolved).toHaveBeenCalledTimes(1);
      expect(closeActive).not.toHaveBeenCalled();
      expect(getSpy).toHaveBeenCalledWith(
        '/api/v1/push/notifications/{id}',
        expect.objectContaining({
          params: { path: { id: 'mfu_resolved' }, query: { type: 'mail_followup' } },
        }),
      );
      expect(getSpy).toHaveBeenCalledWith(
        '/api/v1/push/notifications/{id}',
        expect.objectContaining({
          params: { path: { id: 'mfu_active' }, query: { type: 'mail_followup' } },
        }),
      );
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    }
  });
});

describe('unified push devices API helpers', () => {
  it('returns false from isWebPushSupported when window is unavailable', () => {
    expect(isWebPushSupported()).toBe(false);
  });

  it('fetches GET /api/v1/push/devices with pushDevicesQuery', async () => {
    const payload = {
      items: [
        {
          id: 'mpd_1',
          kind: 'ios' as const,
          device_label: 'Maya’s iPhone',
          current: false,
          enabled: true,
          registration_state: 'active' as const,
          os_notifications_enabled: true,
          created_at: '2026-12-10T00:00:00Z',
        },
      ],
      web_push_enabled: true,
      mobile_push_enabled: true,
      mobile_push_revoked: false,
    };
    const getSpy = vi.spyOn(apiClient, 'GET').mockResolvedValue({
      data: payload,
      response: new Response(null, { status: 200 }),
    } as never);

    const opts = pushDevicesQuery('usr_1');
    expect(opts.queryKey).toEqual(pushDevicesQueryKey('usr_1'));
    const controller = new AbortController();
    const result = await opts.queryFn!({
      client: {} as never,
      queryKey: opts.queryKey,
      signal: controller.signal,
      meta: undefined,
    });
    expect(result).toEqual(payload);
    expect(getSpy).toHaveBeenCalledWith('/api/v1/push/devices', { signal: controller.signal });
  });

  it('updates a mobile push device via PATCH /api/v1/push/mobile/devices/{id}', async () => {
    const updated = {
      id: 'mpd_1',
      platform: 'ios' as const,
      app_id: 'com.tumbleweedlabs.outpost',
      device_label: 'Maya’s iPhone',
      current: false,
      enabled: false,
      registration_state: 'active' as const,
      os_notifications_enabled: true,
      created_at: '2026-12-10T00:00:00Z',
    };
    const patchSpy = vi.spyOn(apiClient, 'PATCH').mockResolvedValue({
      data: updated,
      response: new Response(null, { status: 200 }),
    } as never);

    const result = await updateMobilePushDevice('mpd_1', { enabled: false });
    expect(result).toEqual(updated);
    expect(patchSpy).toHaveBeenCalledWith('/api/v1/push/mobile/devices/{id}', {
      params: { path: { id: 'mpd_1' } },
      body: { enabled: false },
    });
  });

  it('removes mobile devices via DELETE /api/v1/push/mobile/devices/{id} without touching browser PushManager and treats 404 as already removed', async () => {
    const deleteSpy = vi
      .spyOn(apiClient, 'DELETE')
      .mockResolvedValueOnce({
        response: new Response(null, { status: 204 }),
      } as never)
      .mockResolvedValueOnce({
        error: { detail: 'not found' },
        response: new Response(null, { status: 404 }),
      } as never);

    await removePushDevice({ id: 'mpd_2', kind: 'android', current: false });
    expect(deleteSpy).toHaveBeenCalledWith('/api/v1/push/mobile/devices/{id}', {
      params: { path: { id: 'mpd_2' } },
    });

    await expect(
      removePushDevice({ id: 'mpd_gone', kind: 'ios', current: false }),
    ).resolves.toBeUndefined();
  });

  it('removes browser devices via DELETE /api/v1/push/subscriptions/{id}, unsubscribes PushManager only when current, and treats 404 as already removed', async () => {
    const unsubscribe = vi.fn(async () => true);
    const getRegistration = vi.fn(async () => ({
      pushManager: {
        getSubscription: vi.fn(async () => ({ unsubscribe })),
      },
    }));
    const origNav = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { serviceWorker: { getRegistration } },
    });

    const deleteSpy = vi
      .spyOn(apiClient, 'DELETE')
      .mockResolvedValueOnce({
        response: new Response(null, { status: 204 }),
      } as never)
      .mockResolvedValueOnce({
        response: new Response(null, { status: 204 }),
      } as never)
      .mockResolvedValueOnce({
        error: { detail: 'not found' },
        response: new Response(null, { status: 404 }),
      } as never);

    try {
      await removePushDevice({ id: 'psb_other', kind: 'browser', current: false });
      expect(deleteSpy).toHaveBeenCalledWith('/api/v1/push/subscriptions/{id}', {
        params: { path: { id: 'psb_other' } },
      });
      expect(unsubscribe).not.toHaveBeenCalled();

      await removePushDevice({ id: 'psb_curr', kind: 'browser', current: true });
      expect(deleteSpy).toHaveBeenCalledWith('/api/v1/push/subscriptions/{id}', {
        params: { path: { id: 'psb_curr' } },
      });
      expect(unsubscribe).toHaveBeenCalledTimes(1);

      await expect(
        removePushDevice({ id: 'psb_gone', kind: 'browser', current: true }),
      ).resolves.toBeUndefined();
      expect(unsubscribe).toHaveBeenCalledTimes(2);
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
    }
  });
});
