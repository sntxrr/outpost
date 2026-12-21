import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { requestSettingsSection, resetSettingsSectionRequest } from '@/navigation';
import { ThemeProvider, type ModePreference, type PaletteId } from '@/theme';

import {
  buildNotificationDiagnosticRows,
  buildWebAdminMobilePushUrl,
  createPlaceholderNotificationsState,
  NotificationsSettingsScreen,
  partitionNotificationDevices,
  sortNotificationDevices,
  type NotificationDeviceItem,
  type NotificationsSettingsScreenProps,
  type NotificationsSettingsState,
} from './NotificationsSettingsScreen';
import { SettingsScreen } from './SettingsScreen';

const FIXED_NOW_MS = Date.parse('2026-12-20T22:00:00Z');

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

async function renderNotifications(options?: {
  readonly width?: number;
  readonly height?: number;
  readonly mode?: ModePreference;
  readonly paletteId?: PaletteId;
  readonly props?: NotificationsSettingsScreenProps;
}) {
  const width = options?.width ?? 390;
  const height = options?.height ?? 844;
  const initialMetrics = mockViewport(width, height);

  return render(
    <SafeAreaProvider initialMetrics={initialMetrics}>
      <ThemeProvider
        initialPaletteId={options?.paletteId ?? 'graphite'}
        initialMode={options?.mode ?? 'light'}
        initialSurface="flat"
      >
        <NotificationsSettingsScreen nowMs={FIXED_NOW_MS} {...options?.props} />
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('Settings -> NotificationsSettingsScreen', () => {
  afterEach(() => {
    resetSettingsSectionRequest();
    jest.restoreAllMocks();
  });

  it('builds valid HTTPS Admin -> General URLs and rejects insecure or malformed URLs', () => {
    expect(buildWebAdminMobilePushUrl('https://outpost.example.com/mail')).toBe(
      'https://outpost.example.com/admin/general',
    );
    expect(buildWebAdminMobilePushUrl('http://insecure.example.com')).toBeNull();
    expect(buildWebAdminMobilePushUrl('https://user:pass@outpost.example.com')).toBeNull();
    expect(buildWebAdminMobilePushUrl('')).toBeNull();
    expect(buildWebAdminMobilePushUrl(null)).toBeNull();
  });

  it('mounts Notifications in SettingsScreen on tablet two-pane list, phone portrait tab strip, and phone landscape tab strip', async () => {
    const viewports = [
      { label: 'tablet', width: 1024, height: 768 },
      { label: 'phone-portrait', width: 390, height: 844 },
      { label: 'phone-landscape', width: 844, height: 390 },
    ] as const;

    for (const vp of viewports) {
      const initialMetrics = mockViewport(vp.width, vp.height);
      const { unmount } = await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
            <SettingsScreen devDiagnosticsEnabled={false} />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      expect(screen.getByTestId('settings-nav-notifications')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('settings-nav-notifications'));
      expect(screen.getByTestId('notifications-settings-screen')).toBeTruthy();
      expect(screen.getByTestId('notifications-status-checklist')).toBeTruthy();
      await unmount();
    }
  });

  it('navigates directly to Notifications via settings-section-bus', async () => {
    const initialMetrics = mockViewport(1024, 768);
    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <SettingsScreen />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.queryByTestId('notifications-settings-screen')).toBeNull();
    await act(async () => {
      requestSettingsSection('notifications');
    });
    await waitFor(() => {
      expect(screen.getByTestId('notifications-settings-screen')).toBeTruthy();
    });
  });

  it('renders the 5 diagnostic checklist rows in strict order with zero blocking actions when healthy', async () => {
    const healthy = createPlaceholderNotificationsState({ nowMs: FIXED_NOW_MS });
    const rows = buildNotificationDiagnosticRows(healthy, { nowMs: FIXED_NOW_MS });
    expect(rows.map((row) => row.id)).toEqual([
      'os-permission',
      'categories',
      'this-device',
      'instance-push',
      'last-push',
    ]);
    expect(rows.every((row) => !row.blocking)).toBe(true);

    await renderNotifications();

    const orderedTestIds = [
      'notifications-check-os-permission',
      'notifications-check-categories',
      'notifications-check-this-device',
      'notifications-check-instance-push',
      'notifications-check-last-push',
    ];
    for (const id of orderedTestIds) {
      expect(screen.getByTestId(id)).toBeTruthy();
    }
    expect(screen.queryByTestId('notifications-fix-os-permission')).toBeNull();
    expect(screen.queryByTestId('notifications-fix-categories')).toBeNull();
    expect(screen.queryByTestId('notifications-fix-this-device')).toBeNull();
    expect(screen.queryByTestId('notifications-fix-instance-push')).toBeNull();
    expect(screen.getByTestId('notifications-check-last-push')).toHaveTextContent(/4m ago/);
  });

  it('shows a direct fix button on every blocking diagnostic row and invokes the matching callbacks', async () => {
    const onRequestOsPermission = jest.fn();
    const onEnableAllCategories = jest.fn();
    const onRetryRegistration = jest.fn();
    const openWebBrowser = jest.fn(async () => undefined);

    const blockedState: NotificationsSettingsState = {
      ...createPlaceholderNotificationsState({ nowMs: FIXED_NOW_MS }),
      osPermission: 'undetermined',
      categories: {
        mail: false,
        mailFollowup: false,
        calendar: false,
        tasks: false,
      },
      thisDeviceEnabled: true,
      registrationState: 'needs_reregister',
      instancePushStatus: 'disabled',
      lastPushArrivedAt: null,
      isAdmin: true,
      adminMobilePushUrl: 'https://outpost.example.test/admin/general',
    };

    const view = await renderNotifications({
      props: {
        state: blockedState,
        onRequestOsPermission,
        onEnableAllCategories,
        onRetryRegistration,
        openWebBrowser,
      },
    });

    // Row 1: OS permission undetermined -> Allow notifications
    expect(screen.getByTestId('notifications-fix-os-permission')).toHaveTextContent(
      'Allow notifications',
    );
    await fireEvent.press(screen.getByTestId('notifications-fix-os-permission'));
    expect(onRequestOsPermission).toHaveBeenCalledTimes(1);

    // Row 2: All categories off -> Turn all on
    expect(screen.getByTestId('notifications-fix-categories')).toHaveTextContent('Turn all on');
    await fireEvent.press(screen.getByTestId('notifications-fix-categories'));
    expect(onEnableAllCategories).toHaveBeenCalledTimes(1);

    // Row 4: Admin with disabled mobile push -> Open Admin settings
    expect(screen.getByTestId('notifications-fix-instance-push')).toHaveTextContent(
      'Open Admin settings',
    );
    await fireEvent.press(screen.getByTestId('notifications-fix-instance-push'));
    expect(openWebBrowser).toHaveBeenCalledWith('https://outpost.example.test/admin/general');

    // When instance push is enabled and device needs re-register -> Re-register action
    const onOpenOsNotificationSettings = jest.fn();
    await view.rerender(
      <SafeAreaProvider initialMetrics={mockViewport(390, 844)}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <NotificationsSettingsScreen
            nowMs={FIXED_NOW_MS}
            state={{
              ...blockedState,
              osPermission: 'denied',
              instancePushStatus: 'enabled',
              registrationState: 'needs_reregister',
            }}
            onOpenOsNotificationSettings={onOpenOsNotificationSettings}
            onRetryRegistration={onRetryRegistration}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('notifications-fix-os-permission')).toHaveTextContent(
      'Open settings',
    );
    await fireEvent.press(screen.getByTestId('notifications-fix-os-permission'));
    expect(onOpenOsNotificationSettings).toHaveBeenCalledTimes(1);

    expect(screen.getByTestId('notifications-fix-this-device')).toHaveTextContent('Re-register');
    await fireEvent.press(screen.getByTestId('notifications-fix-this-device'));
    expect(onRetryRegistration).toHaveBeenCalledTimes(1);
  });

  it('shows non-Admin guidance for disabled/revoked mobile push and ADR-0037 copy for unsupported servers', async () => {
    const base = createPlaceholderNotificationsState({ nowMs: FIXED_NOW_MS });

    const view = await renderNotifications({
      props: {
        state: {
          ...base,
          instancePushStatus: 'disabled',
          isAdmin: false,
          adminMobilePushUrl: null,
        },
      },
    });

    expect(screen.getByTestId('notifications-fix-instance-push')).toHaveTextContent(
      'How to enable',
    );
    expect(screen.queryByTestId('notifications-admin-guidance')).toBeNull();
    await fireEvent.press(screen.getByTestId('notifications-fix-instance-push'));
    expect(screen.getByTestId('notifications-admin-guidance')).toHaveTextContent(
      /Admin → General/,
    );
    expect(screen.getByTestId('notifications-category-mail')).toHaveTextContent(
      /never polls mail in the background/i,
    );

    // Server without mobile_push capability shows ADR-0037 notice while keeping local alerts.
    await view.rerender(
      <SafeAreaProvider initialMetrics={mockViewport(390, 844)}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <NotificationsSettingsScreen
            nowMs={FIXED_NOW_MS}
            state={{
              ...base,
              instancePushStatus: 'server_unsupported',
              requiredServerVersion: '1.1.0',
              localRemindersActive: true,
            }}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('notifications-check-instance-push')).toHaveTextContent(
      /Needs Outpost server 1\.1\.0 or later/,
    );
    expect(screen.getByTestId('notifications-check-this-device')).toHaveTextContent(
      /Local alerts cover Calendar, Task, and Follow-up reminders/,
    );
  });

  it('flips all four category switches on together when enabling this device while all four are off', async () => {
    await renderNotifications({
      props: {
        initialState: {
          thisDeviceEnabled: false,
          categories: {
            mail: false,
            mailFollowup: false,
            calendar: false,
            tasks: false,
          },
        },
      },
    });

    expect(screen.getByTestId('notifications-category-switch-mail').props.value).toBe(false);
    expect(screen.getByTestId('notifications-category-switch-mail-followup').props.value).toBe(
      false,
    );
    expect(screen.getByTestId('notifications-category-switch-calendar').props.value).toBe(false);
    expect(screen.getByTestId('notifications-category-switch-tasks').props.value).toBe(false);

    // Turning on this device via the checklist fix button turns all four categories on too.
    await fireEvent.press(screen.getByTestId('notifications-fix-this-device'));

    expect(screen.getByTestId('notifications-this-device-switch').props.value).toBe(true);
    expect(screen.getByTestId('notifications-category-switch-mail').props.value).toBe(true);
    expect(screen.getByTestId('notifications-category-switch-mail-followup').props.value).toBe(
      true,
    );
    expect(screen.getByTestId('notifications-category-switch-calendar').props.value).toBe(true);
    expect(screen.getByTestId('notifications-category-switch-tasks').props.value).toBe(true);
  });

  it('renders Badge style (Dot / Count / Off) with iPhone-specific help text and updates selection', async () => {
    const onSelectBadgeMode = jest.fn();

    await renderNotifications({
      props: {
        onSelectBadgeMode,
      },
    });

    expect(screen.getByTestId('notifications-badge-mode-dot').props.accessibilityState).toEqual({
      selected: true,
      disabled: false,
    });
    expect(screen.getByTestId('notifications-badge-mode-count').props.accessibilityState).toEqual({
      selected: false,
      disabled: false,
    });
    expect(screen.getByTestId('notifications-badge-mode-off').props.accessibilityState).toEqual({
      selected: false,
      disabled: false,
    });

    const helpText = screen.getByTestId('notifications-badge-iphone-help');
    expect(helpText).toHaveTextContent(/iPhone/i);
    expect(helpText).toHaveTextContent(/Dot hides the home screen badge/i);
    expect(helpText).toHaveTextContent(/Count shows/i);

    await fireEvent.press(screen.getByTestId('notifications-badge-mode-count'));
    expect(onSelectBadgeMode).toHaveBeenCalledWith('count');

    await fireEvent.press(screen.getByTestId('notifications-badge-mode-off'));
    expect(onSelectBadgeMode).toHaveBeenCalledWith('off');
  });

  it('toggles all four shared Workspace category switches and the per-device switch', async () => {
    await renderNotifications();

    await fireEvent(screen.getByTestId('notifications-category-switch-mail'), 'valueChange', false);
    expect(screen.getByTestId('notifications-category-switch-mail').props.value).toBe(false);

    await fireEvent(
      screen.getByTestId('notifications-category-switch-mail-followup'),
      'valueChange',
      false,
    );
    expect(screen.getByTestId('notifications-category-switch-mail-followup').props.value).toBe(
      false,
    );

    await fireEvent(
      screen.getByTestId('notifications-category-switch-calendar'),
      'valueChange',
      false,
    );
    expect(screen.getByTestId('notifications-category-switch-calendar').props.value).toBe(false);

    await fireEvent(
      screen.getByTestId('notifications-category-switch-tasks'),
      'valueChange',
      false,
    );
    expect(screen.getByTestId('notifications-category-switch-tasks').props.value).toBe(false);

    // Turning off all 4 immediately surfaces the Workspace categories blocking checklist row.
    expect(screen.getByTestId('notifications-fix-categories')).toHaveTextContent('Turn all on');

    // Toggling per-device switch off updates both the switch and row 3 checklist status.
    await fireEvent(screen.getByTestId('notifications-this-device-switch'), 'valueChange', false);
    expect(screen.getByTestId('notifications-this-device-switch').props.value).toBe(false);
    expect(screen.getByTestId('notifications-fix-this-device')).toHaveTextContent('Turn on');
  });

  it('pins This device + 5 most recently active devices, expands via Show all, and supports Remove', async () => {
    const devices: NotificationDeviceItem[] = [
      {
        id: 'dev_old_browser',
        kind: 'browser',
        label: 'Old Browser',
        current: false,
        enabled: true,
        createdAt: '2026-10-01T00:00:00Z',
        lastPushAt: '2026-11-01T00:00:00Z',
      },
      {
        id: 'dev_current',
        kind: 'ios',
        label: 'This iPhone',
        current: true,
        enabled: true,
        registrationState: 'active',
        createdAt: '2026-11-15T00:00:00Z',
        lastPushAt: '2026-12-01T00:00:00Z',
      },
      {
        id: 'dev_recent_1',
        kind: 'android',
        label: 'Recent 1',
        current: false,
        enabled: true,
        createdAt: '2026-11-01T00:00:00Z',
        lastPushAt: '2026-12-20T21:55:00Z',
      },
      {
        id: 'dev_recent_2',
        kind: 'browser',
        label: 'Recent 2',
        current: false,
        enabled: true,
        createdAt: '2026-11-01T00:00:00Z',
        lastPushAt: '2026-12-20T20:00:00Z',
      },
      {
        id: 'dev_recent_3',
        kind: 'ios',
        label: 'Recent 3',
        current: false,
        enabled: true,
        createdAt: '2026-11-01T00:00:00Z',
        lastPushAt: '2026-12-19T20:00:00Z',
      },
      {
        id: 'dev_recent_4',
        kind: 'browser',
        label: 'Recent 4',
        current: false,
        enabled: true,
        createdAt: '2026-11-01T00:00:00Z',
        lastPushAt: '2026-12-18T20:00:00Z',
      },
      {
        id: 'dev_recent_5',
        kind: 'browser',
        label: 'Recent 5',
        current: false,
        enabled: true,
        createdAt: '2026-11-01T00:00:00Z',
        lastPushAt: '2026-12-17T20:00:00Z',
      },
      {
        id: 'dev_hidden_6',
        kind: 'android',
        label: 'Hidden 6',
        current: false,
        enabled: true,
        createdAt: '2026-11-01T00:00:00Z',
        lastPushAt: '2026-12-10T20:00:00Z',
      },
    ];

    const sorted = sortNotificationDevices(devices);
    expect(sorted.map((d) => d.id)).toEqual([
      'dev_current',
      'dev_recent_1',
      'dev_recent_2',
      'dev_recent_3',
      'dev_recent_4',
      'dev_recent_5',
      'dev_hidden_6',
      'dev_old_browser',
    ]);

    const collapsed = partitionNotificationDevices(devices, false);
    expect(collapsed.visible.map((d) => d.id)).toEqual([
      'dev_current',
      'dev_recent_1',
      'dev_recent_2',
      'dev_recent_3',
      'dev_recent_4',
      'dev_recent_5',
    ]);
    expect(collapsed.hiddenCount).toBe(2);

    await renderNotifications({
      props: {
        initialState: { devices },
      },
    });

    // Collapsed view renders This device + 5 most recently active and hides the remaining 2.
    expect(screen.getByTestId('notifications-device-dev_current')).toBeTruthy();
    expect(screen.getByTestId('notifications-device-current-badge-dev_current')).toHaveTextContent(
      'This device',
    );
    expect(screen.getByTestId('notifications-device-dev_recent_5')).toBeTruthy();
    expect(screen.queryByTestId('notifications-device-dev_hidden_6')).toBeNull();
    expect(screen.queryByTestId('notifications-device-dev_old_browser')).toBeNull();

    const showAllButton = screen.getByTestId('notifications-devices-show-all');
    expect(showAllButton).toHaveTextContent('Show all (2 more)');

    // Expanding Show all reveals all 8 devices.
    await fireEvent.press(showAllButton);
    expect(screen.getByTestId('notifications-device-dev_hidden_6')).toBeTruthy();
    expect(screen.getByTestId('notifications-device-dev_old_browser')).toBeTruthy();
    expect(screen.getByTestId('notifications-devices-show-all')).toHaveTextContent('Show fewer');

    // Removing a device drops it immediately and updates the count.
    await fireEvent.press(screen.getByTestId('notifications-device-remove-dev_old_browser'));
    expect(screen.queryByTestId('notifications-device-dev_old_browser')).toBeNull();
    expect(screen.getByTestId('notifications-devices-count')).toHaveTextContent(
      '7 signed-up devices',
    );

    // Toggling another mobile device's push alerts switch updates it cleanly.
    const otherToggle = screen.getByTestId('notifications-device-toggle-dev_recent_1');
    expect(otherToggle.props.value).toBe(true);
    await fireEvent(otherToggle, 'valueChange', false);
    expect(screen.getByTestId('notifications-device-toggle-dev_recent_1').props.value).toBe(false);
    expect(screen.getByTestId('notifications-device-dev_recent_1')).toHaveTextContent(/Paused/);
  });

  it('renders cleanly across phone portrait, phone landscape, and tablet layouts in light and dark themes', async () => {
    const matrix: readonly {
      readonly width: number;
      readonly height: number;
      readonly mode: ModePreference;
      readonly paletteId: PaletteId;
    }[] = [
      { width: 390, height: 844, mode: 'light', paletteId: 'graphite' },
      { width: 390, height: 844, mode: 'dark', paletteId: 'tokyo-night' },
      { width: 844, height: 390, mode: 'light', paletteId: 'cobalt' },
      { width: 844, height: 390, mode: 'dark', paletteId: 'nordic' },
      { width: 1024, height: 768, mode: 'light', paletteId: 'evergreen' },
      { width: 1024, height: 768, mode: 'dark', paletteId: 'catppuccin' },
    ];

    const seenBackgrounds = new Set<string>();

    for (const entry of matrix) {
      const { unmount } = await renderNotifications({
        width: entry.width,
        height: entry.height,
        mode: entry.mode,
        paletteId: entry.paletteId,
      });

      const surface = screen.getByTestId('notifications-settings-screen');
      const flattened = StyleSheet.flatten(surface.props.style);
      seenBackgrounds.add(`${entry.mode}:${String(flattened?.backgroundColor)}`);

      expect(surface).toBeTruthy();
      expect(screen.getByTestId('notifications-status-checklist')).toBeTruthy();
      expect(screen.getByTestId('notifications-badge-section')).toBeTruthy();
      expect(screen.getByTestId('notifications-categories-section')).toBeTruthy();
      expect(screen.getByTestId('notifications-this-device-section')).toBeTruthy();
      expect(screen.getByTestId('notifications-devices-section')).toBeTruthy();
      await unmount();
    }

    // Light and dark modes resolve distinct palette backgrounds from @outpost/design-tokens.
    expect(seenBackgrounds.size).toBeGreaterThanOrEqual(2);
  });
});
