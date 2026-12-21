import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../api/client';
import { capabilitiesQuery, preferencesQuery } from '../api/queries';
import type { components } from '../api/schema';
import {
  pushDevicesQueryKey,
  pushSubscriptionsQueryKey,
  type PushDevice,
  type PushDevicesResponse,
} from '../notifications/web-push';
import { NotificationSettings } from './notifications';
import { deletePushDevice, toggleMobilePushDevice } from './push-devices-section';

vi.mock('../components/ui/relative-time', () => ({
  RelativeTime: ({ value }: { value: string | number | Date }) => (
    <time dateTime={String(value)}>{String(value)}</time>
  ),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

function makeDevice(
  overrides: Partial<PushDevice> & Pick<PushDevice, 'id' | 'kind' | 'device_label'>,
): PushDevice {
  const defaultActivity = overrides.last_push_at ?? '2026-12-20T10:00:00.000Z';
  return {
    current: false,
    enabled: true,
    created_at: '2026-12-01T10:00:00.000Z',
    last_seen_at: defaultActivity,
    last_push_at: '2026-12-20T10:00:00.000Z',
    ...(overrides.kind !== 'browser'
      ? { registration_state: 'active' as const, os_notifications_enabled: true }
      : {}),
    ...overrides,
  };
}

function renderNotificationSettings({
  webPushEnabled = true,
  mobilePushEnabled = true,
  mobilePushRevoked = false,
  mailEnabled = true,
  devices = [],
}: {
  webPushEnabled?: boolean;
  mobilePushEnabled?: boolean;
  mobilePushRevoked?: boolean;
  mailEnabled?: boolean;
  devices?: PushDevice[];
} = {}): string {
  const client = new QueryClient();
  client.setQueryData(preferencesQuery('user-1').queryKey, {
    etag: '"prefs-1"',
    badge_mode: 'dot',
    calendar_desktop_notifications: true,
    mail_desktop_notifications: true,
    mail_followup_desktop_notifications: true,
    mail_tab_title_count: true,
    tasks_desktop_notifications: true,
  } as components['schemas']['Preferences']);
  client.setQueryData(capabilitiesQuery('user-1').queryKey, {
    capabilities: ['mobile_push'],
    features: {
      mail: mailEnabled,
      web_push: webPushEnabled,
      mobile_push: mobilePushEnabled,
      calendar: true,
      contacts: true,
      drive: true,
      drive_write: true,
      dav: true,
      app_passwords: true,
      calendar_subscriptions: true,
      external_lookups: true,
      previews: true,
      share_links: true,
      soft_quota: false,
      uploads: true,
    },
  } as unknown as components['schemas']['CapabilityOutputBody']);
  client.setQueryData<PushDevicesResponse>(pushDevicesQueryKey('user-1'), {
    items: devices,
    web_push_enabled: webPushEnabled,
    mobile_push_enabled: mobilePushEnabled,
    mobile_push_revoked: mobilePushRevoked,
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <NotificationSettings userID="user-1" />
    </QueryClientProvider>,
  );
}

describe('NotificationSettings unified device list and clutter control', () => {
  it('wires Devices signed up for notifications to live GET /api/v1/push/devices with no prototype preview or fake devices', () => {
    const html = renderNotificationSettings({
      devices: [
        makeDevice({
          id: 'psb_curr',
          kind: 'browser',
          device_label: 'Chrome on macOS',
          current: true,
        }),
        makeDevice({
          id: 'mpd_iphone',
          kind: 'ios',
          device_label: 'Personal iPhone',
          enabled: true,
        }),
      ],
    });

    expect(html).toContain('data-testid="push-devices-section"');
    expect(html).toContain('Devices signed up for notifications');
    expect(html).toContain('Chrome on macOS');
    expect(html).toContain('This device');
    expect(html).toContain('Personal iPhone');
    expect(html).not.toContain('data-testid="push-devices-prototype-preview"');
    expect(html).not.toContain('Maya’s iPhone 16 Pro');
    expect(html).not.toContain('Pixel 9 Pro');
    // Only the mobile device renders a per-device on/off switch.
    expect(html.match(/data-testid="push-device-mobile-switch"/g) ?? []).toHaveLength(1);
    expect(html).toContain('aria-label="Remove Chrome on macOS"');
    expect(html).toContain('aria-label="Remove Personal iPhone"');
  });

  it('pins This device first, caps other devices to the 5 most recently active, and shows Show all when >5 other devices exist', () => {
    const devices: PushDevice[] = [
      makeDevice({
        id: 'psb_curr',
        kind: 'browser',
        device_label: 'Current Browser',
        current: true,
        last_push_at: '2026-12-01T00:00:00.000Z',
      }),
      makeDevice({
        id: 'mpd_oldest',
        kind: 'android',
        device_label: 'Oldest Android',
        last_push_at: '2026-12-05T12:00:00.000Z',
      }),
      ...Array.from({ length: 5 }, (_, i) =>
        makeDevice({
          id: `mpd_recent_${i + 1}`,
          kind: i % 2 === 0 ? 'ios' : 'android',
          device_label: `Recent Mobile ${i + 1}`,
          last_push_at: `2026-12-${String(15 + i).padStart(2, '0')}T12:00:00.000Z`,
        }),
      ),
    ];

    const html = renderNotificationSettings({ devices });
    const rows = html.match(/data-testid="push-device-row"/g) ?? [];
    expect(rows).toHaveLength(6); // This device + 5 most recently active others
    expect(html.indexOf('Current Browser')).toBeLessThan(html.indexOf('Recent Mobile 5'));
    expect(html.indexOf('Recent Mobile 5')).toBeLessThan(html.indexOf('Recent Mobile 1'));
    expect(html).not.toContain('Oldest Android');
    expect(html).toContain('data-testid="push-devices-show-all"');
    expect(html).toContain('Show all (7)');
  });

  it('hides the device section when both Web Push and Mobile Push are disabled and zero devices exist, but keeps it when devices remain', () => {
    const hiddenHtml = renderNotificationSettings({
      webPushEnabled: false,
      mobilePushEnabled: false,
      devices: [],
    });
    expect(hiddenHtml).not.toContain('data-testid="push-devices-section"');
    expect(hiddenHtml).toContain('data-testid="web-push-disabled-notice"');

    const retainedHtml = renderNotificationSettings({
      webPushEnabled: false,
      mobilePushEnabled: false,
      devices: [
        makeDevice({ id: 'mpd_old', kind: 'ios', device_label: 'Retained iPhone' }),
      ],
    });
    expect(retainedHtml).toContain('data-testid="push-devices-section"');
    expect(retainedHtml).toContain('Retained iPhone');
    expect(retainedHtml).toContain('You can still remove signed-up devices below.');
  });
});

describe('NotificationSettings per-device mobile toggle and device removal', () => {
  it('toggles a mobile device via PATCH /api/v1/push/mobile/devices/{id} and updates cached push devices', async () => {
    const client = new QueryClient();
    const initial: PushDevicesResponse = {
      items: [
        makeDevice({ id: 'mpd_1', kind: 'ios', device_label: 'Work iPhone', enabled: true }),
        makeDevice({ id: 'psb_1', kind: 'browser', device_label: 'Chrome', current: true }),
      ],
      web_push_enabled: true,
      mobile_push_enabled: true,
      mobile_push_revoked: false,
    };
    client.setQueryData(pushDevicesQueryKey('user-1'), initial);

    const patchSpy = vi.spyOn(apiClient, 'PATCH').mockResolvedValue({
      data: {
        id: 'mpd_1',
        platform: 'ios',
        app_id: 'com.tumbleweedlabs.outpost',
        device_label: 'Work iPhone',
        current: false,
        enabled: false,
        registration_state: 'active',
        os_notifications_enabled: true,
        created_at: '2026-12-01T10:00:00.000Z',
        last_seen_at: '2026-12-20T12:00:00.000Z',
      },
      response: new Response(null, { status: 200 }),
    } as never);
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    await toggleMobilePushDevice(client, 'user-1', initial.items[0]!, false);

    expect(patchSpy).toHaveBeenCalledWith('/api/v1/push/mobile/devices/{id}', {
      params: { path: { id: 'mpd_1' } },
      body: { enabled: false },
    });
    const updated = client.getQueryData<PushDevicesResponse>(pushDevicesQueryKey('user-1'));
    expect(updated?.items.find((d) => d.id === 'mpd_1')?.enabled).toBe(false);
    expect(updated?.items.find((d) => d.id === 'psb_1')?.enabled).toBe(true);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: pushDevicesQueryKey('user-1') });
  });

  it('removes mobile devices via DELETE /api/v1/push/mobile/devices/{id} and browser devices via DELETE /api/v1/push/subscriptions/{id}', async () => {
    const client = new QueryClient();
    const mobile = makeDevice({ id: 'mpd_2', kind: 'android', device_label: 'Pixel 9' });
    const browser = makeDevice({ id: 'psb_2', kind: 'browser', device_label: 'Chrome on Linux', current: false });
    client.setQueryData<PushDevicesResponse>(pushDevicesQueryKey('user-1'), {
      items: [browser, mobile],
      web_push_enabled: true,
      mobile_push_enabled: true,
      mobile_push_revoked: false,
    });

    const deleteSpy = vi.spyOn(apiClient, 'DELETE').mockResolvedValue({
      response: new Response(null, { status: 204 }),
    } as never);
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');

    await deletePushDevice(client, 'user-1', mobile);
    expect(deleteSpy).toHaveBeenCalledWith('/api/v1/push/mobile/devices/{id}', {
      params: { path: { id: 'mpd_2' } },
    });
    expect(
      client.getQueryData<PushDevicesResponse>(pushDevicesQueryKey('user-1'))?.items.map((d) => d.id),
    ).toEqual(['psb_2']);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: pushDevicesQueryKey('user-1') });

    await deletePushDevice(client, 'user-1', browser);
    expect(deleteSpy).toHaveBeenCalledWith('/api/v1/push/subscriptions/{id}', {
      params: { path: { id: 'psb_2' } },
    });
    expect(
      client.getQueryData<PushDevicesResponse>(pushDevicesQueryKey('user-1'))?.items,
    ).toEqual([]);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: pushSubscriptionsQueryKey('user-1') });
  });
});

describe('NotificationSettings cross-device category descriptions and shared switch state', () => {
  it('renders accurate cross-device descriptions across all Web Push and Mobile Push combinations with no stale desktop-only copy', () => {
    const bothOnHtml = renderNotificationSettings({ webPushEnabled: true, mobilePushEnabled: true });
    expect(bothOnHtml).toContain(
      'Show calendar reminders on your signed-up browsers, phones, and tablets, even when Outpost isn’t open.',
    );
    expect(bothOnHtml).toContain(
      'Show a notification on your signed-up browsers, phones, and tablets when new mail reaches All Inboxes, even when Outpost isn’t open.',
    );
    expect(bothOnHtml).toContain(
      'Show a notification on your signed-up browsers, phones, and tablets when a Mail follow-up reminder becomes due, even when Outpost isn’t open.',
    );
    expect(bothOnHtml).toContain(
      'Show task reminders on your signed-up browsers, phones, and tablets, even when Outpost isn’t open.',
    );
    expect(bothOnHtml.toLowerCase()).not.toContain('on your desktop');

    const webOnMobileOffHtml = renderNotificationSettings({
      webPushEnabled: true,
      mobilePushEnabled: false,
    });
    expect(webOnMobileOffHtml).toContain(
      'Show calendar reminders on your signed-up browsers, even when Outpost isn’t open, and as local reminders on phones and tablets.',
    );
    expect(webOnMobileOffHtml).toContain(
      'Show a notification on your signed-up browsers when new mail reaches All Inboxes. Phones and tablets require mobile push to be enabled by your administrator.',
    );
    expect(webOnMobileOffHtml).toContain(
      'Show a notification on your signed-up browsers when a Mail follow-up reminder becomes due, and as local reminders on phones and tablets.',
    );
    expect(webOnMobileOffHtml).toContain(
      'Show task reminders on your signed-up browsers, even when Outpost isn’t open, and as local reminders on phones and tablets.',
    );

    const webOffMobileOnHtml = renderNotificationSettings({
      webPushEnabled: false,
      mobilePushEnabled: true,
    });
    expect(webOffMobileOnHtml).toContain(
      'Show calendar reminders on your signed-up phones and tablets even when Outpost isn’t open, and in browsers while an Outpost tab is open.',
    );
    expect(webOffMobileOnHtml).toContain(
      'Show a notification on your signed-up phones and tablets when new mail reaches All Inboxes, and in browsers while an Outpost tab is open.',
    );
    expect(webOffMobileOnHtml).toContain(
      'Show a notification on your signed-up phones and tablets when a Mail follow-up reminder becomes due, and in browsers while an Outpost tab is open.',
    );
    expect(webOffMobileOnHtml).toContain(
      'Show task reminders on your signed-up phones and tablets even when Outpost isn’t open, and in browsers while an Outpost tab is open.',
    );
    expect(webOffMobileOnHtml).toContain(
      'mobile push notifications stay active on phones and tablets.',
    );

    const bothOffHtml = renderNotificationSettings({
      webPushEnabled: false,
      mobilePushEnabled: false,
    });
    expect(bothOffHtml).toContain(
      'Show calendar reminders in browsers while an Outpost tab is open, and as local reminders on phones and tablets.',
    );
    expect(bothOffHtml).toContain(
      'Show a notification in browsers while an Outpost tab is open when new mail reaches All Inboxes. Phones and tablets require mobile push to be enabled by your administrator.',
    );
    expect(bothOffHtml).toContain(
      'Show a notification in browsers while an Outpost tab is open when a Mail follow-up reminder becomes due, and as local reminders on phones and tablets.',
    );
    expect(bothOffHtml).toContain(
      'Show task reminders in browsers while an Outpost tab is open, and as local reminders on phones and tablets.',
    );
    expect(bothOffHtml.toLowerCase()).not.toContain('on your desktop');
  });

  it('keeps shared Workspace switches interactive and reflecting the account setting when mobile push is active even without browser Notification support', () => {
    // In Node, window.Notification is unavailable. With mobilePushEnabled=true,
    // the four category switches still reflect checked=true and stay enabled so
    // phones and tablets can be configured from any browser.
    const withMobileHtml = renderNotificationSettings({
      webPushEnabled: true,
      mobilePushEnabled: true,
    });
    const calendarSwitch = withMobileHtml.match(
      /<section id="calendar-reminders"[\s\S]*?<input[^>]*role="switch"[^>]*>/,
    )?.[0];
    expect(calendarSwitch).toBeTruthy();
    expect(calendarSwitch).toContain('checked=""');
    expect(calendarSwitch).not.toContain('disabled=""');
    expect(withMobileHtml).toContain('phones and tablets still follow this setting.');

    // On browser-only setups (mobile push off and zero mobile devices), browser
    // unavailability still disables the switch as before.
    const browserOnlyHtml = renderNotificationSettings({
      webPushEnabled: true,
      mobilePushEnabled: false,
      devices: [],
    });
    const browserOnlyCalendarSwitch = browserOnlyHtml.match(
      /<section id="calendar-reminders"[\s\S]*?<input[^>]*role="switch"[^>]*>/,
    )?.[0];
    expect(browserOnlyCalendarSwitch).toBeTruthy();
    expect(browserOnlyCalendarSwitch).not.toContain('checked=""');
    expect(browserOnlyCalendarSwitch).toContain('disabled=""');
  });
});
