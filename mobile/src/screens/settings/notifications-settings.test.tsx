import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, Linking, Platform, StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import {
  MobileRuntimeProvider,
  RootProviders,
  type AuthSessionProvider,
  type ForegroundAppState,
  type ForegroundLifecycleListener,
  type MobileRuntimeContextValue,
} from '@/core';
import { requestSettingsSection, resetSettingsSectionRequest } from '@/navigation';
import type {
  LocalRemindersControllerHandle,
  PushManager,
  PushManagerListener,
  PushManagerState,
  PushOsPermissionState,
  PushPermissionsAdapter,
} from '@/notifications';
import type { MeCapabilities } from '@/settings/me-capabilities';
import { ThemeProvider, type ModePreference, type PaletteId } from '@/theme';

import { createMemoryOutpostPushBridge } from '../../../modules/outpost-push/src';
import {
  APPEARANCE_PREFERENCES_QUERY_KEY,
} from './appearance-sync';
import {
  buildNotificationPreferencePatchBody,
  classifyNotificationPermissionSnapshot,
  deriveInstancePushStatus,
  fetchNotificationPreferences,
  fetchPushDevices,
  normalizeServerNotificationPreferences,
  openOsNotificationSettings,
  patchNotificationPreferences,
  PUSH_DEVICES_QUERY_KEY,
  removePushDevice,
  updateMobilePushDeviceEnabled,
} from './notifications-settings-service';
import {
  buildNotificationDiagnosticRows,
  buildWebAdminMobilePushUrl,
  createPlaceholderNotificationsState,
  formatBadgeStyleHelpText,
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

  it('builds valid HTTPS Admin -> General URLs with #mobile-push anchor and rejects insecure or malformed URLs', () => {
    expect(buildWebAdminMobilePushUrl('https://outpost.example.com/mail')).toBe(
      'https://outpost.example.com/admin/general#mobile-push',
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
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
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
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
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
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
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
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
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

interface MockPreferencesPayload {
  badge_mode: 'dot' | 'count' | 'off';
  mail_desktop_notifications: boolean;
  mail_followup_desktop_notifications: boolean;
  calendar_desktop_notifications: boolean;
  tasks_desktop_notifications: boolean;
  etag: string;
  theme?: string;
  mode?: string;
  surface?: string;
}

interface MockServerPushDevice {
  id: string;
  kind: 'browser' | 'ios' | 'android';
  device_label: string;
  current: boolean;
  enabled: boolean;
  registration_state?: 'pending' | 'active' | 'needs_reregister';
  os_notifications_enabled?: boolean;
  created_at: string;
  last_seen_at?: string;
  last_push_at?: string;
}

function makeHeaders(map: Record<string, string> = {}): Headers {
  const headers = new Headers();
  for (const [k, v] of Object.entries(map)) {
    headers.set(k, v);
  }
  return headers;
}

function createFakePushManager(
  initial: Partial<PushManagerState> = {},
  overrides?: {
    requestOsPermission?: () => Promise<PushOsPermissionState>;
    registerOrRetry?: () => Promise<PushManagerState>;
    refreshStatus?: () => Promise<PushManagerState>;
    setDeviceEnabled?: (enabled: boolean) => Promise<PushManagerState>;
  },
) {
  const listeners = new Set<PushManagerListener>();
  let snapshot: PushManagerState = {
    initialized: true,
    busy: false,
    osPermission: 'granted',
    osNotificationsEnabled: true,
    instancePushStatus: 'enabled',
    registrationState: 'active',
    remotePushCoverage: 'active',
    remotePushActive: true,
    deviceId: 'mpd_current',
    deviceEnabled: true,
    relayInstanceIdHash: 'aa'.repeat(32),
    lastPushAt: '2026-12-20T21:56:00Z',
    lastSeenAt: '2026-12-20T21:59:00Z',
    lastCheckInAt: '2026-12-20T21:59:00Z',
    lastSweepAt: null,
    lastError: null,
    tokenError: null,
    pendingSinceMs: null,
    pendingManualRetry: false,
    ...initial,
  };

  const emit = (patch: Partial<PushManagerState>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of [...listeners]) {
      listener(snapshot);
    }
    return snapshot;
  };

  const requestOsPermission = jest.fn(async (): Promise<PushOsPermissionState> => {
    if (overrides?.requestOsPermission) {
      return overrides.requestOsPermission();
    }
    emit({
      osPermission: 'granted',
      osNotificationsEnabled: true,
      registrationState: snapshot.instancePushStatus === 'enabled' ? 'active' : snapshot.registrationState,
      remotePushCoverage: snapshot.instancePushStatus === 'enabled' ? 'active' : 'inactive',
      remotePushActive: snapshot.instancePushStatus === 'enabled',
    });
    return 'granted';
  });

  const registerOrRetry = jest.fn(async (): Promise<PushManagerState> => {
    if (overrides?.registerOrRetry) {
      return overrides.registerOrRetry();
    }
    return emit({
      registrationState: 'active',
      deviceId: snapshot.deviceId ?? 'mpd_current',
      remotePushCoverage: snapshot.instancePushStatus === 'enabled' ? 'active' : 'inactive',
      remotePushActive: snapshot.instancePushStatus === 'enabled',
    });
  });

  const refreshStatus = jest.fn(async (): Promise<PushManagerState> => {
    if (overrides?.refreshStatus) {
      return overrides.refreshStatus();
    }
    return snapshot;
  });

  const setDeviceEnabled = jest.fn(async (enabled: boolean): Promise<PushManagerState> => {
    if (overrides?.setDeviceEnabled) {
      return overrides.setDeviceEnabled(enabled);
    }
    return emit({
      deviceEnabled: enabled,
      remotePushCoverage:
        enabled && snapshot.instancePushStatus === 'enabled' && snapshot.registrationState === 'active'
          ? 'active'
          : snapshot.instancePushStatus === 'enabled'
            ? 'unknown'
            : 'inactive',
      remotePushActive:
        enabled && snapshot.instancePushStatus === 'enabled' && snapshot.registrationState === 'active',
    });
  });

  const manager: PushManager = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start: jest.fn(async () => snapshot),
    onForegroundResume: jest.fn(async () => snapshot),
    onReconnect: jest.fn(async () => snapshot),
    registerOrRetry,
    refreshStatus,
    onPushDeviceSyncChange: jest.fn(async () => snapshot),
    requestOsPermission,
    setDeviceEnabled,
    sweepDelivered: jest.fn(async () => ({
      status: 'ok' as const,
      checkedCount: 0,
      removedCount: 0,
      badge: null,
    })),
    recordPushArrived: jest.fn(),
    dispose: jest.fn(),
  };

  return {
    manager,
    emit,
    requestOsPermission,
    registerOrRetry,
    refreshStatus,
    setDeviceEnabled,
  };
}

function createFakePermissionsAdapter(initial: {
  granted: boolean;
  status: string;
  canAskAgain?: boolean;
}) {
  let current = { ...initial };
  const getPermissionsAsync = jest.fn(async () => ({ ...current }));
  const requestPermissionsAsync = jest.fn(async () => {
    current = { granted: true, status: 'granted', canAskAgain: false };
    return { ...current };
  });
  return {
    adapter: {
      getPermissionsAsync,
      requestPermissionsAsync,
    } satisfies PushPermissionsAdapter,
    getPermissionsAsync,
    requestPermissionsAsync,
    setCurrent(next: { granted: boolean; status: string; canAskAgain?: boolean }) {
      current = { ...next };
    },
  };
}

function createFakeLocalReminders(initialActive = true) {
  let active = initialActive;
  const refresh = jest.fn(async () => {
    active = true;
  });
  const cancelAllLocalReminders = jest.fn(async () => {
    active = false;
  });
  const handle: LocalRemindersControllerHandle = {
    refresh,
    cancelAllLocalReminders,
    isActive: () => active,
    dispose: jest.fn(),
  };
  return {
    handle,
    refresh,
    cancelAllLocalReminders,
    setActive(next: boolean) {
      active = next;
    },
  };
}

function makeMeCapabilities(overrides?: {
  capabilities?: string[];
  mobilePush?: boolean;
  includeMobilePushFeature?: boolean;
  webPush?: boolean;
}): MeCapabilities {
  const includeMobilePushFeature = overrides?.includeMobilePushFeature ?? true;
  return {
    user_id: 'usr_test_1',
    capabilities: overrides?.capabilities ?? ['mobile_oauth', 'unified_devices', 'mobile_push'],
    drive: {
      backend: 'local',
      can_delete: true,
      read_only: false,
    },
    features: {
      app_passwords: true,
      calendar: true,
      calendar_subscriptions: true,
      contacts: true,
      dav: true,
      drive: true,
      drive_write: true,
      external_lookups: true,
      mail: true,
      previews: true,
      share_links: true,
      soft_quota: false,
      uploads: true,
      web_push: overrides?.webPush ?? true,
      ...(includeMobilePushFeature ? { mobile_push: overrides?.mobilePush ?? true } : {}),
    },
    limits: {
      max_simple_upload_bytes: 10_000_000,
      share_max_lifetime_hours: 168,
      tus_chunk_bytes: 5_000_000,
    },
  };
}

function createLiveMockApiClient(options?: {
  preferences?: Partial<MockPreferencesPayload>;
  preferencesStatus?: number;
  capabilities?: MeCapabilities | null;
  capabilitiesStatus?: number;
  devices?: MockServerPushDevice[];
  devicesStatus?: number;
  subscriptionsStatus?: number;
  mobilePushEnabled?: boolean;
  mobilePushRevoked?: boolean;
  webPushEnabled?: boolean;
  failNextPatchWith412?: boolean;
  failPatch412Count?: number;
  onDevicesGet?: () => Promise<void>;
}) {
  let etagCounter = 1;
  let prefs: MockPreferencesPayload = {
    badge_mode: 'dot',
    mail_desktop_notifications: true,
    mail_followup_desktop_notifications: true,
    calendar_desktop_notifications: true,
    tasks_desktop_notifications: true,
    etag: '"prefs-v1"',
    theme: 'graphite',
    mode: 'light',
    surface: 'flat',
    ...options?.preferences,
  };

  let devices: MockServerPushDevice[] = options?.devices
    ? options.devices.map((d) => ({ ...d }))
    : [
        {
          id: 'mpd_current',
          kind: 'ios',
          device_label: 'Maya iPhone',
          current: true,
          enabled: true,
          registration_state: 'active',
          os_notifications_enabled: true,
          created_at: '2026-12-01T12:00:00Z',
          last_seen_at: '2026-12-20T21:59:00Z',
          last_push_at: '2026-12-20T21:56:00Z',
        },
        {
          id: 'wps_chrome_mac',
          kind: 'browser',
          device_label: 'Chrome on Mac',
          current: false,
          enabled: true,
          created_at: '2026-11-15T10:00:00Z',
          last_seen_at: '2026-12-20T20:00:00Z',
          last_push_at: '2026-12-20T19:00:00Z',
        },
        {
          id: 'mpd_pixel_work',
          kind: 'android',
          device_label: 'Pixel 9',
          current: false,
          enabled: true,
          registration_state: 'active',
          os_notifications_enabled: true,
          created_at: '2026-11-20T10:00:00Z',
          last_seen_at: '2026-12-20T18:00:00Z',
          last_push_at: '2026-12-20T17:00:00Z',
        },
      ];

  const capabilitiesPayload: MeCapabilities =
    options?.capabilities ??
    makeMeCapabilities({
      mobilePush: options?.mobilePushEnabled ?? true,
      webPush: options?.webPushEnabled ?? true,
    });

  let remaining412Failures =
    options?.failPatch412Count ?? (options?.failNextPatchWith412 ? 1 : 0);
  const mobilePushEnabled = options?.mobilePushEnabled ?? true;
  const mobilePushRevoked = options?.mobilePushRevoked ?? false;
  const webPushEnabled = options?.webPushEnabled ?? true;

  const GET = jest.fn(async (path: string) => {
    if (path === '/api/v1/me/preferences') {
      const status = options?.preferencesStatus ?? 200;
      if (status !== 200) {
        return {
          response: { ok: false, status, headers: makeHeaders() },
          error: { title: 'Bad Gateway' },
        };
      }
      return {
        response: {
          ok: true,
          status: 200,
          headers: makeHeaders({ ETag: prefs.etag }),
        },
        data: { ...prefs },
      };
    }
    if (path === '/api/v1/me/capabilities') {
      const status = options?.capabilitiesStatus ?? 200;
      if (status !== 200) {
        return {
          response: { ok: false, status, headers: makeHeaders() },
          error: { title: 'Unavailable' },
        };
      }
      // Return a fresh object on every call (matching real JSON parsing) so any
      // effect re-fetch loop immediately fails call-count assertions.
      return {
        response: { ok: true, status: 200, headers: makeHeaders() },
        data: {
          ...capabilitiesPayload,
          capabilities: [...capabilitiesPayload.capabilities],
          drive: { ...capabilitiesPayload.drive },
          features: { ...capabilitiesPayload.features },
          limits: { ...capabilitiesPayload.limits },
        },
      };
    }
    if (path === '/api/v1/push/devices') {
      if (options?.onDevicesGet) {
        await options.onDevicesGet();
      }
      const status = options?.devicesStatus ?? 200;
      if (status !== 200) {
        return {
          response: { ok: false, status, headers: makeHeaders() },
          error: { title: status === 404 ? 'Not Found' : 'Server Error' },
        };
      }
      return {
        response: { ok: true, status: 200, headers: makeHeaders() },
        data: {
          items: devices.map((d) => ({ ...d })),
          mobile_push_enabled: mobilePushEnabled,
          mobile_push_revoked: mobilePushRevoked,
          web_push_enabled: webPushEnabled,
        },
      };
    }
    if (path === '/api/v1/push/subscriptions') {
      const status = options?.subscriptionsStatus ?? 200;
      if (status !== 200) {
        return {
          response: { ok: false, status, headers: makeHeaders() },
          error: { title: 'Unavailable' },
        };
      }
      return {
        response: { ok: true, status: 200, headers: makeHeaders() },
        data: { items: [], enabled: false },
      };
    }
    return {
      response: { ok: false, status: 404, headers: makeHeaders() },
      error: { title: 'Not Found' },
    };
  });

  const PATCH = jest.fn(
    async (
      path: string,
      init?: {
        params?: { header?: Record<string, string>; path?: { id?: string } };
        body?: Record<string, unknown>;
      },
    ) => {
      if (path === '/api/v1/me/preferences') {
        if (remaining412Failures > 0) {
          remaining412Failures -= 1;
          etagCounter += 1;
          prefs = {
            ...prefs,
            badge_mode: 'count',
            etag: `"prefs-v${etagCounter}"`,
          };
          return {
            response: { ok: false, status: 412, headers: makeHeaders() },
            error: { title: 'Precondition Failed' },
          };
        }
        etagCounter += 1;
        prefs = {
          ...prefs,
          ...(init?.body as Partial<MockPreferencesPayload>),
          etag: `"prefs-v${etagCounter}"`,
        };
        return {
          response: {
            ok: true,
            status: 200,
            headers: makeHeaders({ ETag: prefs.etag }),
          },
          data: { ...prefs },
        };
      }
      if (path === '/api/v1/push/mobile/devices/{id}') {
        const id = init?.params?.path?.id;
        const found = devices.find((d) => d.id === id);
        if (!found) {
          return {
            response: { ok: false, status: 404, headers: makeHeaders() },
            error: { title: 'Not Found' },
          };
        }
        if (typeof init?.body?.enabled === 'boolean') {
          found.enabled = init.body.enabled;
        }
        return {
          response: { ok: true, status: 200, headers: makeHeaders() },
          data: {
            id: found.id,
            platform: found.kind === 'android' ? 'android' : 'ios',
            app_id: 'com.tumbleweedlabs.outpost',
            device_label: found.device_label,
            enabled: found.enabled,
            os_notifications_enabled: found.os_notifications_enabled ?? true,
            registration_state: found.registration_state ?? 'active',
            timezone: 'UTC',
            created_at: found.created_at,
            last_seen_at: found.last_seen_at,
            last_push_at: found.last_push_at,
            current: found.current,
          },
        };
      }
      return {
        response: { ok: false, status: 404, headers: makeHeaders() },
        error: { title: 'Not Found' },
      };
    },
  );

  const DELETE = jest.fn(
    async (
      path: string,
      init?: { params?: { path?: { id?: string } } },
    ) => {
      const id = init?.params?.path?.id;
      if (
        path === '/api/v1/push/mobile/devices/{id}' ||
        path === '/api/v1/push/subscriptions/{id}'
      ) {
        devices = devices.filter((d) => d.id !== id);
        return {
          response: { ok: true, status: 204, headers: makeHeaders() },
        };
      }
      return {
        response: { ok: false, status: 404, headers: makeHeaders() },
        error: { title: 'Not Found' },
      };
    },
  );

  return {
    apiClient: { GET, PATCH, DELETE } as unknown as OutpostApiClient,
    GET,
    PATCH,
    DELETE,
    getPrefs: () => ({ ...prefs }),
    getDevices: () => devices.map((d) => ({ ...d })),
    setDevices: (next: MockServerPushDevice[]) => {
      devices = next.map((d) => ({ ...d }));
    },
  };
}

const createdQueryClients: QueryClient[] = [];

function createTestQueryClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  createdQueryClients.push(client);
  return client;
}

function createRuntimeWrappers(options: {
  apiClient: OutpostApiClient | null;
  pushManager?: PushManager | null;
  localReminders?: LocalRemindersControllerHandle | null;
  isAdmin?: boolean;
  instanceUrl?: string;
  capabilities?: readonly string[];
  queryClient?: QueryClient;
}) {
  const foregroundListeners = new Set<ForegroundLifecycleListener>();
  let fgState: ForegroundAppState = 'foreground';

  const authSession: AuthSessionProvider = {
    state: {
      status: 'signed_in',
      instanceUrl: options.instanceUrl ?? 'https://outpost.example.test',
      familyId: 'fam_test_1',
      userId: 'usr_1',
      isAdmin: options.isAdmin ?? false,
      protocolStatus: 'compatible',
      capabilities: options.capabilities ?? ['mobile_oauth', 'mobile_push'],
    },
    getAccessToken: async () => 'tok_test',
    refreshSession: async () => ({
      status: 'ok',
      accessToken: 'tok_test',
      accessExpiresAt: '2026-12-21T00:00:00Z',
    }),
    signOut: async () => undefined,
  };

  const foregroundLifecycleSource = {
    getState: () => fgState,
    subscribe: (listener: ForegroundLifecycleListener) => {
      foregroundListeners.add(listener);
      return () => {
        foregroundListeners.delete(listener);
      };
    },
  };

  const mobileValue: MobileRuntimeContextValue = {
    ready: true,
    credentialsTemporarilyUnavailable: false,
    authStore: null,
    signOutController: null,
    storage: null,
    syncEngine: null,
    queueEngine: null,
    queueRegistry: null,
    pushManager: options.pushManager ?? null,
    localReminders: options.localReminders ?? null,
    appearanceCache: null,
    userProfile: {
      id: 'usr_1',
      email: 'maya@example.test',
      username: 'maya',
      displayName: 'Maya Lin',
      isAdmin: options.isAdmin ?? false,
    },
    refreshUserProfile: async () => true,
    retryCredentialUnlock: async () => undefined,
  };

  const queryClient = options.queryClient ?? createTestQueryClient();

  const emitForeground = (next: ForegroundAppState) => {
    fgState = next;
    for (const listener of [...foregroundListeners]) {
      listener(next);
    }
  };

  const Wrapper = ({ children }: { readonly children: React.ReactNode }) => (
    <SafeAreaProvider initialMetrics={mockViewport(390, 844)}>
      <RootProviders
        queryClient={queryClient}
        authSession={authSession}
        apiClient={options.apiClient}
        foregroundLifecycleSource={foregroundLifecycleSource}
        initialPaletteId="graphite"
        initialMode="light"
      >
        <MobileRuntimeProvider value={mobileValue}>{children}</MobileRuntimeProvider>
      </RootProviders>
    </SafeAreaProvider>
  );

  return { Wrapper, queryClient, emitForeground };
}

describe('notifications-settings-service', () => {
  afterEach(() => {
    for (const client of createdQueryClients.splice(0)) {
      client.clear();
    }
  });

  it('normalizes notification preferences and builds isolated notification-only PATCH payloads', () => {
    const normalized = normalizeServerNotificationPreferences(
      {
        badge_mode: 'count',
        mail_desktop_notifications: true,
        mail_followup_desktop_notifications: false,
        calendar_desktop_notifications: true,
        tasks_desktop_notifications: false,
        etag: '"etag-1"',
      },
      null,
    );
    expect(normalized).toEqual({
      badgeMode: 'count',
      categories: {
        mail: true,
        mailFollowup: false,
        calendar: true,
        tasks: false,
      },
      etag: '"etag-1"',
    });

    const patchBody = buildNotificationPreferencePatchBody({
      badgeMode: 'off',
      mail: true,
      tasks: false,
    });
    expect(patchBody).toEqual({
      badge_mode: 'off',
      mail_desktop_notifications: true,
      tasks_desktop_notifications: false,
    });
    expect('theme' in patchBody).toBe(false);
    expect('surface' in patchBody).toBe(false);
  });

  it('fetches and patches notification preferences with If-Match and handles 412 conflicts', async () => {
    const queryClient = createTestQueryClient();
    const mock = createLiveMockApiClient({ failNextPatchWith412: true });

    const fetched = await fetchNotificationPreferences(mock.apiClient, { queryClient });
    expect(fetched.status).toBe('ok');
    if (fetched.status !== 'ok') return;
    expect(fetched.etag).toBe('"prefs-v1"');

    const conflict = await patchNotificationPreferences(mock.apiClient, {
      patch: { badgeMode: 'off' },
      ifMatch: fetched.etag,
      queryClient,
    });
    expect(conflict.status).toBe('conflict');
    if (conflict.status !== 'conflict') return;
    expect(conflict.latest?.badgeMode).toBe('count');
    expect(conflict.etag).toBe('"prefs-v2"');

    const saved = await patchNotificationPreferences(mock.apiClient, {
      patch: { badgeMode: 'off', mail: false },
      ifMatch: conflict.etag,
      queryClient,
    });
    expect(saved.status).toBe('ok');
    if (saved.status !== 'ok') return;
    expect(saved.notifications.badgeMode).toBe('off');
    expect(saved.notifications.categories.mail).toBe(false);
    expect(mock.PATCH).toHaveBeenLastCalledWith('/api/v1/me/preferences', {
      params: { header: { 'If-Match': '"prefs-v2"' } },
      body: { badge_mode: 'off', mail_desktop_notifications: false },
    });
    expect(queryClient.getQueryData(APPEARANCE_PREFERENCES_QUERY_KEY)).toMatchObject({
      badge_mode: 'off',
      mail_desktop_notifications: false,
    });
  });

  it('fetches unified devices, handles 404 unsupported, updates mobile devices, and removes mobile vs browser devices', async () => {
    const mock = createLiveMockApiClient();

    const listRes = await fetchPushDevices(mock.apiClient);
    expect(listRes.status).toBe('ok');
    if (listRes.status !== 'ok') return;
    expect(listRes.devices).toHaveLength(3);
    expect(listRes.mobilePushEnabled).toBe(true);

    const toggleRes = await updateMobilePushDeviceEnabled(mock.apiClient, 'mpd_pixel_work', false);
    expect(toggleRes.status).toBe('ok');
    expect(mock.PATCH).toHaveBeenCalledWith('/api/v1/push/mobile/devices/{id}', {
      params: { path: { id: 'mpd_pixel_work' } },
      body: { enabled: false },
    });

    const delMobile = await removePushDevice(mock.apiClient, {
      id: 'mpd_pixel_work',
      kind: 'android',
    });
    expect(delMobile.status).toBe('ok');
    expect(mock.DELETE).toHaveBeenCalledWith('/api/v1/push/mobile/devices/{id}', {
      params: { path: { id: 'mpd_pixel_work' } },
    });

    const delBrowser = await removePushDevice(mock.apiClient, {
      id: 'wps_chrome_mac',
      kind: 'browser',
    });
    expect(delBrowser.status).toBe('ok');
    expect(mock.DELETE).toHaveBeenCalledWith('/api/v1/push/subscriptions/{id}', {
      params: { path: { id: 'wps_chrome_mac' } },
    });

    const unsupportedMock = createLiveMockApiClient({ devicesStatus: 404 });
    const unsupportedRes = await fetchPushDevices(unsupportedMock.apiClient);
    expect(unsupportedRes.status).toBe('unsupported');
  });

  it('derives instance push status cleanly across capability gate, revoked, disabled, and enabled states', () => {
    expect(
      deriveInstancePushStatus({
        capabilities: ['mobile_oauth', 'unified_devices'],
        meCapabilities: makeMeCapabilities({
          capabilities: ['mobile_oauth', 'unified_devices'],
          includeMobilePushFeature: false,
        }),
        devicesStatus: 'idle',
      }),
    ).toBe('server_unsupported');

    expect(
      deriveInstancePushStatus({
        capabilities: ['mobile_oauth', 'mobile_push'],
        devicesStatus: 'ok',
        mobilePushEnabled: false,
        mobilePushRevoked: true,
      }),
    ).toBe('revoked');

    expect(
      deriveInstancePushStatus({
        capabilities: ['mobile_oauth', 'mobile_push'],
        devicesStatus: 'ok',
        mobilePushEnabled: false,
        mobilePushRevoked: false,
      }),
    ).toBe('disabled');

    expect(
      deriveInstancePushStatus({
        capabilities: ['mobile_oauth', 'mobile_push'],
        devicesStatus: 'ok',
        mobilePushEnabled: true,
        mobilePushRevoked: false,
      }),
    ).toBe('enabled');
  });
});

describe('Settings -> NotificationsSettingsScreen (live wiring #1184)', () => {
  afterEach(() => {
    for (const client of createdQueryClients.splice(0)) {
      client.clear();
    }
    resetSettingsSectionRequest();
    jest.restoreAllMocks();
  });

  it('never prompts for OS notification permission on mount; prompts only on explicit contextual user tap', async () => {
    const mock = createLiveMockApiClient({
      preferences: {
        mail_desktop_notifications: false,
        mail_followup_desktop_notifications: false,
        calendar_desktop_notifications: false,
        tasks_desktop_notifications: false,
      },
      devices: [],
    });
    const perms = createFakePermissionsAdapter({
      granted: false,
      status: 'undetermined',
      canAskAgain: true,
    });
    const push = createFakePushManager(
      {
        osPermission: 'undetermined',
        osNotificationsEnabled: false,
        registrationState: 'unregistered',
        remotePushCoverage: 'unknown',
        remotePushActive: false,
        deviceId: null,
        deviceEnabled: true,
        lastPushAt: null,
      },
      {
        requestOsPermission: async () => {
          await perms.adapter.requestPermissionsAsync();
          mock.setDevices([
            {
              id: 'mpd_new_1',
              kind: 'ios',
              device_label: 'Maya iPhone',
              current: true,
              enabled: true,
              registration_state: 'active',
              os_notifications_enabled: true,
              created_at: '2026-12-20T22:00:00Z',
              last_seen_at: '2026-12-20T22:00:00Z',
            },
          ]);
          push.emit({
            osPermission: 'granted',
            osNotificationsEnabled: true,
            registrationState: 'active',
            remotePushCoverage: 'active',
            remotePushActive: true,
            deviceId: 'mpd_new_1',
          });
          return 'granted';
        },
      },
    );

    const { Wrapper } = createRuntimeWrappers({
      apiClient: mock.apiClient,
      pushManager: push.manager,
    });

    await render(
      <Wrapper>
        <NotificationsSettingsScreen
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('notifications-fix-os-permission')).toHaveTextContent(
        'Allow notifications',
      );
    });

    // Contextual-only rule: never prompts automatically on screen load.
    expect(perms.getPermissionsAsync).toHaveBeenCalled();
    expect(perms.requestPermissionsAsync).not.toHaveBeenCalled();
    expect(push.requestOsPermission).not.toHaveBeenCalled();

    // User explicitly taps "Allow notifications" -> contextual prompt fires, registers, and flips all 4 categories on.
    await fireEvent.press(screen.getByTestId('notifications-fix-os-permission'));

    await waitFor(() => {
      expect(push.requestOsPermission).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('notifications-fix-os-permission')).toBeNull();
      expect(screen.getByTestId('notifications-device-mpd_new_1')).toBeTruthy();
      expect(screen.getByTestId('notifications-category-switch-mail').props.value).toBe(true);
    });
  });

  it('opens OS Settings when permission is denied and refreshes permission on foreground return', async () => {
    const openSettingsSpy = jest.spyOn(Linking, 'openSettings').mockResolvedValue(undefined);
    const mock = createLiveMockApiClient();
    const perms = createFakePermissionsAdapter({
      granted: false,
      status: 'denied',
      canAskAgain: false,
    });
    const push = createFakePushManager({
      osPermission: 'denied',
      osNotificationsEnabled: false,
      remotePushCoverage: 'unknown',
      remotePushActive: false,
    });

    const { Wrapper, emitForeground } = createRuntimeWrappers({
      apiClient: mock.apiClient,
      pushManager: push.manager,
    });

    await render(
      <Wrapper>
        <NotificationsSettingsScreen
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('notifications-fix-os-permission')).toHaveTextContent(
        'Open settings',
      );
    });

    await fireEvent.press(screen.getByTestId('notifications-fix-os-permission'));
    expect(openSettingsSpy).toHaveBeenCalledTimes(1);
    expect(perms.requestPermissionsAsync).not.toHaveBeenCalled();

    // User leaves for system Settings, grants permission, and returns to Outpost.
    perms.setCurrent({ granted: true, status: 'granted', canAskAgain: false });
    await act(async () => {
      emitForeground('background');
      push.emit({ osPermission: 'granted', osNotificationsEnabled: true });
      emitForeground('foreground');
    });

    await waitFor(() => {
      expect(screen.queryByTestId('notifications-fix-os-permission')).toBeNull();
      expect(screen.getByTestId('notifications-check-os-permission')).toHaveTextContent(
        /Allowed in system settings/,
      );
    });
  });

  it('wires Badge style and Workspace category switches to PATCH /api/v1/me/preferences with If-Match and updates QueryClient', async () => {
    const mock = createLiveMockApiClient({
      preferences: {
        badge_mode: 'dot',
        mail_desktop_notifications: true,
        mail_followup_desktop_notifications: false,
        calendar_desktop_notifications: true,
        tasks_desktop_notifications: false,
      },
    });
    const push = createFakePushManager();
    const perms = createFakePermissionsAdapter({ granted: true, status: 'granted' });
    const { Wrapper, queryClient } = createRuntimeWrappers({
      apiClient: mock.apiClient,
      pushManager: push.manager,
    });

    await render(
      <Wrapper>
        <NotificationsSettingsScreen
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('notifications-category-switch-mail').props.value).toBe(true);
      expect(screen.getByTestId('notifications-category-switch-mail-followup').props.value).toBe(
        false,
      );
    });

    // Preserves short iPhone help text.
    expect(screen.getByTestId('notifications-badge-iphone-help')).toHaveTextContent(/iPhone/i);

    // Switch Badge style to Count -> sends PATCH with If-Match and updates QueryClient cache.
    await fireEvent.press(screen.getByTestId('notifications-badge-mode-count'));
    await waitFor(() => {
      expect(mock.PATCH).toHaveBeenCalledWith('/api/v1/me/preferences', {
        params: { header: { 'If-Match': '"prefs-v1"' } },
        body: { badge_mode: 'count' },
      });
      expect(queryClient.getQueryData(APPEARANCE_PREFERENCES_QUERY_KEY)).toMatchObject({
        badge_mode: 'count',
      });
    });

    // Regression guard: fresh JSON objects from /api/v1/me/capabilities must never loop fetches.
    expect(
      mock.GET.mock.calls.filter(([path]) => path === '/api/v1/me/capabilities'),
    ).toHaveLength(1);
    expect(
      mock.GET.mock.calls.filter(([path]) => path === '/api/v1/me/preferences'),
    ).toHaveLength(1);
    expect(
      mock.GET.mock.calls.filter(([path]) => path === '/api/v1/push/devices'),
    ).toHaveLength(1);

    // Toggle Follow-up reminders ON -> chains ETag ("prefs-v2").
    await fireEvent(
      screen.getByTestId('notifications-category-switch-mail-followup'),
      'valueChange',
      true,
    );
    await waitFor(() => {
      expect(mock.PATCH).toHaveBeenCalledWith('/api/v1/me/preferences', {
        params: { header: { 'If-Match': '"prefs-v2"' } },
        body: { mail_followup_desktop_notifications: true },
      });
    });
  });

  it('auto-flips all four categories to true on first device enable when all four are false, and leaves them untouched when any is already true', async () => {
    const mockAllOff = createLiveMockApiClient({
      preferences: {
        mail_desktop_notifications: false,
        mail_followup_desktop_notifications: false,
        calendar_desktop_notifications: false,
        tasks_desktop_notifications: false,
      },
      devices: [
        {
          id: 'mpd_current',
          kind: 'ios',
          device_label: 'Maya iPhone',
          current: true,
          enabled: false,
          registration_state: 'active',
          os_notifications_enabled: true,
          created_at: '2026-12-01T12:00:00Z',
        },
      ],
    });
    const pushAllOff = createFakePushManager({
      deviceEnabled: false,
      remotePushCoverage: 'unknown',
      remotePushActive: false,
    });
    const perms = createFakePermissionsAdapter({ granted: true, status: 'granted' });
    const { Wrapper: WrapperAllOff } = createRuntimeWrappers({
      apiClient: mockAllOff.apiClient,
      pushManager: pushAllOff.manager,
    });

    const view = await render(
      <WrapperAllOff>
        <NotificationsSettingsScreen
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
        />
      </WrapperAllOff>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('notifications-this-device-switch').props.value).toBe(false);
      expect(screen.getByTestId('notifications-category-switch-mail').props.value).toBe(false);
    });

    await fireEvent(screen.getByTestId('notifications-this-device-switch'), 'valueChange', true);

    await waitFor(() => {
      expect(pushAllOff.setDeviceEnabled).toHaveBeenCalledWith(true);
      expect(mockAllOff.PATCH).toHaveBeenCalledWith('/api/v1/me/preferences', {
        params: { header: { 'If-Match': '"prefs-v1"' } },
        body: {
          mail_desktop_notifications: true,
          mail_followup_desktop_notifications: true,
          calendar_desktop_notifications: true,
          tasks_desktop_notifications: true,
        },
      });
      expect(screen.getByTestId('notifications-category-switch-mail').props.value).toBe(true);
      expect(screen.getByTestId('notifications-category-switch-tasks').props.value).toBe(true);
    });

    await view.unmount();

    // Case 2: One category is already true -> enabling this device leaves categories untouched.
    const mockOneOn = createLiveMockApiClient({
      preferences: {
        mail_desktop_notifications: false,
        mail_followup_desktop_notifications: false,
        calendar_desktop_notifications: true,
        tasks_desktop_notifications: false,
      },
      devices: [
        {
          id: 'mpd_current',
          kind: 'ios',
          device_label: 'Maya iPhone',
          current: true,
          enabled: false,
          registration_state: 'active',
          os_notifications_enabled: true,
          created_at: '2026-12-01T12:00:00Z',
        },
      ],
    });
    const pushOneOn = createFakePushManager({
      deviceEnabled: false,
      remotePushCoverage: 'unknown',
      remotePushActive: false,
    });
    const { Wrapper: WrapperOneOn } = createRuntimeWrappers({
      apiClient: mockOneOn.apiClient,
      pushManager: pushOneOn.manager,
    });

    await render(
      <WrapperOneOn>
        <NotificationsSettingsScreen
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
        />
      </WrapperOneOn>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('notifications-this-device-switch').props.value).toBe(false);
      expect(screen.getByTestId('notifications-category-switch-calendar').props.value).toBe(true);
    });

    await fireEvent(screen.getByTestId('notifications-this-device-switch'), 'valueChange', true);

    await waitFor(() => {
      expect(pushOneOn.setDeviceEnabled).toHaveBeenCalledWith(true);
    });
    expect(
      mockOneOn.PATCH.mock.calls.filter(([path]) => path === '/api/v1/me/preferences'),
    ).toHaveLength(0);
    expect(screen.getByTestId('notifications-category-switch-mail').props.value).toBe(false);
    expect(screen.getByTestId('notifications-category-switch-calendar').props.value).toBe(true);
  });

  it('wires registration retry actions (pending & needs_reregister), other-device toggles, and device removal (mobile & browser)', async () => {
    const mock = createLiveMockApiClient({
      devices: [
        {
          id: 'mpd_current',
          kind: 'ios',
          device_label: 'Maya iPhone',
          current: true,
          enabled: true,
          registration_state: 'needs_reregister',
          os_notifications_enabled: true,
          created_at: '2026-12-01T12:00:00Z',
          last_push_at: '2026-12-20T21:56:00Z',
        },
        {
          id: 'mpd_pixel_work',
          kind: 'android',
          device_label: 'Pixel 9',
          current: false,
          enabled: true,
          registration_state: 'active',
          os_notifications_enabled: true,
          created_at: '2026-11-20T10:00:00Z',
          last_push_at: '2026-12-20T20:00:00Z',
        },
        {
          id: 'wps_chrome_mac',
          kind: 'browser',
          device_label: 'Chrome on Mac',
          current: false,
          enabled: true,
          created_at: '2026-11-15T10:00:00Z',
          last_push_at: '2026-12-20T19:00:00Z',
        },
      ],
    });
    const push = createFakePushManager({
      registrationState: 'needs_reregister',
      remotePushCoverage: 'unknown',
      remotePushActive: false,
    });
    const perms = createFakePermissionsAdapter({ granted: true, status: 'granted' });
    const { Wrapper } = createRuntimeWrappers({
      apiClient: mock.apiClient,
      pushManager: push.manager,
    });

    await render(
      <Wrapper>
        <NotificationsSettingsScreen
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
        />
      </Wrapper>,
    );

    // Checklist row 3 shows Re-register action for needs_reregister and row 5 shows last push time.
    await waitFor(() => {
      expect(screen.getByTestId('notifications-fix-this-device')).toHaveTextContent('Re-register');
      expect(screen.getByTestId('notifications-check-last-push')).toHaveTextContent(/4m ago/);
    });

    // Tapping Re-register triggers pushManager.registerOrRetry().
    await fireEvent.press(screen.getByTestId('notifications-fix-this-device'));
    await waitFor(() => {
      expect(push.registerOrRetry).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId('notifications-fix-this-device')).toBeNull();
    });

    // Toggle other mobile device off via PATCH /api/v1/push/mobile/devices/{id}.
    await fireEvent(
      screen.getByTestId('notifications-device-toggle-mpd_pixel_work'),
      'valueChange',
      false,
    );
    await waitFor(() => {
      expect(mock.PATCH).toHaveBeenCalledWith('/api/v1/push/mobile/devices/{id}', {
        params: { path: { id: 'mpd_pixel_work' } },
        body: { enabled: false },
      });
    });

    // Remove mobile device calls DELETE /api/v1/push/mobile/devices/{id}.
    await fireEvent.press(screen.getByTestId('notifications-device-remove-mpd_pixel_work'));
    await waitFor(() => {
      expect(mock.DELETE).toHaveBeenCalledWith('/api/v1/push/mobile/devices/{id}', {
        params: { path: { id: 'mpd_pixel_work' } },
      });
      expect(screen.queryByTestId('notifications-device-mpd_pixel_work')).toBeNull();
    });

    // Remove browser device calls DELETE /api/v1/push/subscriptions/{id}.
    await fireEvent.press(screen.getByTestId('notifications-device-remove-wps_chrome_mac'));
    await waitFor(() => {
      expect(mock.DELETE).toHaveBeenCalledWith('/api/v1/push/subscriptions/{id}', {
        params: { path: { id: 'wps_chrome_mac' } },
      });
      expect(screen.queryByTestId('notifications-device-wps_chrome_mac')).toBeNull();
    });

    // This device does NOT expose Remove (controlled by the dedicated "This device" switch above
    // so foreground check-ins never silently re-register a removed current device).
    expect(screen.queryByTestId('notifications-device-remove-mpd_current')).toBeNull();
    expect(screen.getByTestId('notifications-device-mpd_current')).toBeTruthy();
  });

  it('enforces ADR-0037 capability gate ("Needs Outpost server 1.0.4 or later") while keeping local reminder alerts functional', async () => {
    const mock = createLiveMockApiClient({
      capabilities: makeMeCapabilities({
        capabilities: ['mobile_oauth', 'unified_devices'],
        includeMobilePushFeature: false,
        webPush: false,
      }),
      devicesStatus: 404,
      mobilePushEnabled: false,
    });
    const push = createFakePushManager({
      instancePushStatus: 'server_unsupported',
      registrationState: 'unregistered',
      remotePushCoverage: 'inactive',
      remotePushActive: false,
      deviceId: null,
      deviceEnabled: true,
      lastPushAt: null,
    });
    const localReminders = createFakeLocalReminders(false);
    const perms = createFakePermissionsAdapter({ granted: true, status: 'granted' });
    const { Wrapper } = createRuntimeWrappers({
      apiClient: mock.apiClient,
      pushManager: push.manager,
      localReminders: localReminders.handle,
      capabilities: ['mobile_oauth', 'unified_devices'],
    });

    await render(
      <Wrapper>
        <NotificationsSettingsScreen
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('notifications-check-instance-push')).toHaveTextContent(
        /Needs Outpost server 1\.0\.4 or later/,
      );
      expect(screen.getByTestId('notifications-check-instance-push')).toHaveTextContent(
        /Local reminder alerts remain available/,
      );
      expect(screen.getByTestId('notifications-fix-this-device')).toHaveTextContent(
        'Sync reminders',
      );
    });

    // Tapping "Sync reminders" schedules local reminders and turns row 3 healthy.
    await fireEvent.press(screen.getByTestId('notifications-fix-this-device'));
    await waitFor(() => {
      expect(localReminders.refresh).toHaveBeenCalledWith({ reason: 'manual' });
      expect(screen.getByTestId('notifications-check-this-device')).toHaveTextContent(
        /Local alerts cover Calendar, Task, and Follow-up reminders/,
      );
    });

    // Turning this device off cancels local reminders cleanly.
    await fireEvent(screen.getByTestId('notifications-this-device-switch'), 'valueChange', false);
    await waitFor(() => {
      expect(localReminders.cancelAllLocalReminders).toHaveBeenCalledTimes(1);
    });

    // Badge style and category switches still work against /api/v1/me/preferences on older servers.
    await fireEvent.press(screen.getByTestId('notifications-badge-mode-off'));
    await waitFor(() => {
      expect(mock.PATCH).toHaveBeenCalledWith('/api/v1/me/preferences', {
        params: { header: { 'If-Match': '"prefs-v1"' } },
        body: { badge_mode: 'off' },
      });
    });
  });

  it('shows Admin link when Instance mobile push is disabled/revoked and states plainly that new-mail alerts require mobile push', async () => {
    const openWebBrowser = jest.fn(async () => undefined);
    const mock = createLiveMockApiClient({
      mobilePushEnabled: false,
      mobilePushRevoked: false,
      devices: [],
    });
    const push = createFakePushManager({
      instancePushStatus: 'disabled',
      registrationState: 'unregistered',
      remotePushCoverage: 'inactive',
      remotePushActive: false,
      deviceId: null,
      deviceEnabled: true,
      lastPushAt: null,
    });
    const localReminders = createFakeLocalReminders(true);
    const perms = createFakePermissionsAdapter({ granted: true, status: 'granted' });
    const { Wrapper } = createRuntimeWrappers({
      apiClient: mock.apiClient,
      pushManager: push.manager,
      localReminders: localReminders.handle,
      isAdmin: true,
      instanceUrl: 'https://outpost.example.test',
    });

    await render(
      <Wrapper>
        <NotificationsSettingsScreen
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
          openWebBrowser={openWebBrowser}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('notifications-check-instance-push')).toHaveTextContent(
        /new-mail alerts require an Admin to turn on mobile push/i,
      );
      expect(screen.getByTestId('notifications-fix-instance-push')).toHaveTextContent(
        'Open Admin settings',
      );
    });

    await fireEvent.press(screen.getByTestId('notifications-fix-instance-push'));
    expect(openWebBrowser).toHaveBeenCalledWith(
      'https://outpost.example.test/admin/general#mobile-push',
    );
  });

  it('handles pending registration retry, 412 preference conflicts, and revoked Instance push status cleanly', async () => {
    const mock = createLiveMockApiClient({
      preferences: { badge_mode: 'dot' },
      failNextPatchWith412: true,
      devices: [
        {
          id: 'mpd_current',
          kind: 'ios',
          device_label: 'Maya iPhone',
          current: true,
          enabled: true,
          registration_state: 'pending',
          os_notifications_enabled: true,
          created_at: '2026-12-01T12:00:00Z',
        },
      ],
    });
    const push = createFakePushManager({
      registrationState: 'pending',
      remotePushCoverage: 'unknown',
      remotePushActive: false,
      lastPushAt: null,
      pendingSinceMs: FIXED_NOW_MS - 25_000,
    });
    const perms = createFakePermissionsAdapter({ granted: true, status: 'granted' });
    const { Wrapper } = createRuntimeWrappers({
      apiClient: mock.apiClient,
      pushManager: push.manager,
    });

    const view = await render(
      <Wrapper>
        <NotificationsSettingsScreen
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
        />
      </Wrapper>,
    );

    // Pending registration shows "Retry check-in" and calls registerOrRetry().
    await waitFor(() => {
      expect(screen.getByTestId('notifications-fix-this-device')).toHaveTextContent(
        'Retry check-in',
      );
      expect(screen.getByTestId('notifications-check-last-push')).toHaveTextContent(
        /No push received on this device yet/,
      );
    });
    await fireEvent.press(screen.getByTestId('notifications-fix-this-device'));
    await waitFor(() => {
      expect(push.registerOrRetry).toHaveBeenCalledTimes(1);
    });

    // Single 412 conflict automatically reloads the latest ETag and retries the user's change.
    await fireEvent.press(screen.getByTestId('notifications-badge-mode-off'));
    await waitFor(() => {
      expect(mock.PATCH).toHaveBeenCalledWith('/api/v1/me/preferences', {
        params: { header: { 'If-Match': '"prefs-v1"' } },
        body: { badge_mode: 'off' },
      });
      expect(mock.PATCH).toHaveBeenCalledWith('/api/v1/me/preferences', {
        params: { header: { 'If-Match': '"prefs-v2"' } },
        body: { badge_mode: 'off' },
      });
      expect(screen.getByTestId('notifications-badge-mode-off').props.accessibilityState).toEqual({
        selected: true,
        disabled: false,
      });
    });
    expect(screen.queryByTestId('notifications-error-banner')).toBeNull();

    await view.unmount();

    // Persistent double-412 conflict rolls back to latest server preference and shows conflict notice.
    const doubleConflictMock = createLiveMockApiClient({
      preferences: { badge_mode: 'dot' },
      failPatch412Count: 2,
    });
    const { Wrapper: ConflictWrapper } = createRuntimeWrappers({
      apiClient: doubleConflictMock.apiClient,
      pushManager: push.manager,
    });
    const conflictView = await render(
      <ConflictWrapper>
        <NotificationsSettingsScreen
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
        />
      </ConflictWrapper>,
    );
    await waitFor(() => {
      expect(
        screen.getByTestId('notifications-badge-mode-dot').props.accessibilityState,
      ).toEqual({ selected: true, disabled: false });
    });
    await fireEvent.press(screen.getByTestId('notifications-badge-mode-off'));
    await waitFor(() => {
      expect(screen.getByTestId('notifications-error-banner')).toHaveTextContent(
        /changed in another session/i,
      );
      expect(
        screen.getByTestId('notifications-badge-mode-count').props.accessibilityState,
      ).toEqual({ selected: true, disabled: false });
    });
    await conflictView.unmount();

    // Revoked Instance status shows revocation guidance while keeping local reminders healthy.
    const revokedMock = createLiveMockApiClient({
      mobilePushEnabled: false,
      mobilePushRevoked: true,
      devices: [],
    });
    const revokedPush = createFakePushManager({
      instancePushStatus: 'revoked',
      registrationState: 'unregistered',
      remotePushCoverage: 'inactive',
      remotePushActive: false,
      deviceId: null,
      lastPushAt: null,
    });
    const localReminders = createFakeLocalReminders(true);
    const { Wrapper: RevokedWrapper } = createRuntimeWrappers({
      apiClient: revokedMock.apiClient,
      pushManager: revokedPush.manager,
      localReminders: localReminders.handle,
      isAdmin: false,
    });

    await render(
      <RevokedWrapper>
        <NotificationsSettingsScreen
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
        />
      </RevokedWrapper>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('notifications-check-instance-push')).toHaveTextContent(
        /Mobile push was revoked for this Instance/i,
      );
      expect(screen.getByTestId('notifications-fix-instance-push')).toHaveTextContent(
        'How to resolve',
      );
      expect(screen.getByTestId('notifications-check-this-device')).toHaveTextContent(
        /Local alerts cover Calendar, Task, and Follow-up reminders/,
      );
    });
  });

  it('does not flash a disabled warning while initial push devices fetch is still in flight, and surfaces local reminder refresh errors safely', async () => {
    let releaseDevices!: () => void;
    const devicesGate = new Promise<void>((resolve) => {
      releaseDevices = resolve;
    });
    const mock = createLiveMockApiClient({
      capabilitiesStatus: 500,
      onDevicesGet: () => devicesGate,
    });
    const push = createFakePushManager({
      initialized: false,
      instancePushStatus: 'unknown',
      registrationState: 'unregistered',
      remotePushCoverage: 'unknown',
      remotePushActive: false,
    });
    const perms = createFakePermissionsAdapter({ granted: true, status: 'granted' });
    const { Wrapper } = createRuntimeWrappers({
      apiClient: mock.apiClient,
      pushManager: push.manager,
    });

    const view = await render(
      <Wrapper>
        <NotificationsSettingsScreen
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
        />
      </Wrapper>,
    );

    // While GET /api/v1/push/devices is pending, row 4 shows neutral checking copy (no disabled flash).
    expect(screen.getByTestId('notifications-check-instance-push')).toHaveTextContent(
      /Checking Instance mobile push status/,
    );
    expect(screen.queryByTestId('notifications-fix-instance-push')).toBeNull();

    await act(async () => {
      releaseDevices();
      push.emit({
        initialized: true,
        instancePushStatus: 'enabled',
        registrationState: 'active',
        remotePushCoverage: 'active',
        remotePushActive: true,
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('notifications-check-instance-push')).toHaveTextContent(
        /Enabled on this Instance/,
      );
    });

    await view.unmount();

    // Failed manual local-reminder sync shows an error banner instead of rejecting unhandled.
    const disabledMock = createLiveMockApiClient({
      mobilePushEnabled: false,
      devices: [],
    });
    const disabledPush = createFakePushManager({
      instancePushStatus: 'disabled',
      registrationState: 'unregistered',
      remotePushCoverage: 'inactive',
      remotePushActive: false,
    });
    const failingLocalReminders: LocalRemindersControllerHandle = {
      refresh: jest.fn(async () => {
        throw new Error('Reminder store unavailable');
      }),
      cancelAllLocalReminders: jest.fn(async () => undefined),
      isActive: () => false,
      dispose: jest.fn(),
    };
    const { Wrapper: DisabledWrapper } = createRuntimeWrappers({
      apiClient: disabledMock.apiClient,
      pushManager: disabledPush.manager,
      localReminders: failingLocalReminders,
    });

    await render(
      <DisabledWrapper>
        <NotificationsSettingsScreen
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
        />
      </DisabledWrapper>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('notifications-fix-this-device')).toHaveTextContent(
        'Sync reminders',
      );
    });

    await fireEvent.press(screen.getByTestId('notifications-fix-this-device'));
    await waitFor(() => {
      expect(screen.getByTestId('notifications-error-banner')).toHaveTextContent(
        /Reminder store unavailable/,
      );
    });
  });

  it('classifies Android 13+ never-asked permission (denied + canAskAgain: true) as undetermined and renders Allow notifications', async () => {
    expect(
      classifyNotificationPermissionSnapshot({
        granted: false,
        status: 'denied',
        canAskAgain: true,
      }),
    ).toBe('undetermined');
    expect(
      classifyNotificationPermissionSnapshot({
        granted: false,
        status: 'denied',
        canAskAgain: false,
      }),
    ).toBe('denied');
    expect(
      classifyNotificationPermissionSnapshot({
        granted: false,
        status: 'denied',
        canAskAgain: undefined,
      }),
    ).toBe('denied');
    expect(
      classifyNotificationPermissionSnapshot({
        granted: false,
        status: 'undetermined',
        canAskAgain: false,
      }),
    ).toBe('denied');
    expect(
      classifyNotificationPermissionSnapshot({
        granted: false,
        status: 'unavailable',
        canAskAgain: false,
      }),
    ).toBeNull();

    const mock = createLiveMockApiClient({ devices: [] });
    const perms = createFakePermissionsAdapter({
      granted: false,
      status: 'denied',
      canAskAgain: true,
    });
    const push = createFakePushManager({
      osPermission: 'undetermined',
      osNotificationsEnabled: false,
      registrationState: 'unregistered',
      remotePushCoverage: 'unknown',
      remotePushActive: false,
    });
    const { Wrapper } = createRuntimeWrappers({
      apiClient: mock.apiClient,
      pushManager: push.manager,
    });

    await render(
      <Wrapper>
        <NotificationsSettingsScreen
          nowMs={FIXED_NOW_MS}
          platform="android"
          permissionsAdapter={perms.adapter}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('notifications-fix-os-permission')).toHaveTextContent(
        'Allow notifications',
      );
      expect(screen.getByTestId('notifications-check-os-permission')).not.toHaveTextContent(
        /Blocked in system settings/i,
      );
    });
  });

  it('syncs Badge style segmented control with the shared React Query preferences cache on cold relaunch and cross-device updates', async () => {
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(APPEARANCE_PREFERENCES_QUERY_KEY, {
      badge_mode: 'count',
      mail_desktop_notifications: true,
      mail_followup_desktop_notifications: true,
      calendar_desktop_notifications: true,
      tasks_desktop_notifications: true,
      etag: '"prefs-cached"',
    });

    const mock = createLiveMockApiClient({
      preferences: {
        badge_mode: 'count',
        etag: '"prefs-v1"',
      },
    });
    const push = createFakePushManager();
    const perms = createFakePermissionsAdapter({ granted: true, status: 'granted' });
    const { Wrapper } = createRuntimeWrappers({
      apiClient: mock.apiClient,
      pushManager: push.manager,
      queryClient,
    });

    await render(
      <Wrapper>
        <NotificationsSettingsScreen
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
        />
      </Wrapper>,
    );

    // Cold relaunch: immediately reflects cached badge_mode ('count') without defaulting to 'dot'.
    expect(
      screen.getByTestId('notifications-badge-mode-count').props.accessibilityState,
    ).toMatchObject({ selected: true });

    // Cross-device sync updates the shared React Query cache while NotificationsSettingsScreen stays mounted.
    await act(async () => {
      queryClient.setQueryData(APPEARANCE_PREFERENCES_QUERY_KEY, {
        badge_mode: 'off',
        mail_desktop_notifications: true,
        mail_followup_desktop_notifications: true,
        calendar_desktop_notifications: true,
        tasks_desktop_notifications: true,
        etag: '"prefs-v2"',
      });
    });

    await waitFor(() => {
      expect(
        screen.getByTestId('notifications-badge-mode-off').props.accessibilityState,
      ).toMatchObject({ selected: true });
      expect(
        screen.getByTestId('notifications-badge-mode-count').props.accessibilityState,
      ).toMatchObject({ selected: false });
    });
  });

  it('shows unavailable states instead of false-negative facts when preferences/devices fail with 502 or proxy 404, while keeping Allow notifications enabled offline', async () => {
    const offlineMock = createLiveMockApiClient({
      preferencesStatus: 502,
      capabilitiesStatus: 502,
      devicesStatus: 502,
      subscriptionsStatus: 502,
    });
    const perms = createFakePermissionsAdapter({
      granted: false,
      status: 'denied',
      canAskAgain: true,
    });
    const push = createFakePushManager({
      initialized: false,
      osPermission: 'undetermined',
      osNotificationsEnabled: false,
      instancePushStatus: 'unknown',
      registrationState: 'unregistered',
      remotePushCoverage: 'unknown',
      remotePushActive: false,
      lastPushAt: null,
      lastError: null,
    });
    const { Wrapper } = createRuntimeWrappers({
      apiClient: offlineMock.apiClient,
      pushManager: push.manager,
      capabilities: [],
    });

    const view = await render(
      <Wrapper>
        <NotificationsSettingsScreen
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('notifications-check-categories')).toHaveTextContent(
        /Unavailable while offline/i,
      );
      expect(screen.getByTestId('notifications-check-instance-push')).toHaveTextContent(
        /Unavailable while offline/i,
      );
      expect(screen.getByTestId('notifications-devices-count')).toHaveTextContent(
        /Unavailable while offline/i,
      );
    });

    expect(screen.getByTestId('notifications-check-categories')).not.toHaveTextContent(
      /All four notification categories are turned off/i,
    );
    expect(screen.getByTestId('notifications-check-instance-push')).not.toHaveTextContent(
      /Off on this Instance/i,
    );
    expect(screen.getByTestId('notifications-devices-count')).not.toHaveTextContent(
      /0 signed-up devices/i,
    );
    expect(screen.queryByTestId('notifications-fix-categories')).toBeNull();
    expect(screen.queryByTestId('notifications-fix-instance-push')).toBeNull();

    // OS permission action remains enabled offline; category switches report disabled accessibilityState.
    expect(
      screen.getByTestId('notifications-fix-os-permission').props.accessibilityState,
    ).toEqual({ disabled: false });
    expect(
      screen.getByTestId('notifications-category-switch-mail').props.accessibilityState,
    ).toEqual({ disabled: true });
    expect(
      screen.getByTestId('notifications-refresh-devices').props.accessibilityState,
    ).toEqual({ disabled: false });

    await view.unmount();

    // Proxy/upstream 404 on /api/v1/push/devices when capabilities & subscriptions also fail
    // must NOT falsely claim "Needs Outpost server 1.0.4 or later".
    const proxy404Mock = createLiveMockApiClient({
      preferencesStatus: 502,
      capabilitiesStatus: 502,
      devicesStatus: 404,
      subscriptionsStatus: 502,
    });
    const { Wrapper: ProxyWrapper } = createRuntimeWrappers({
      apiClient: proxy404Mock.apiClient,
      pushManager: push.manager,
      capabilities: [],
    });

    await render(
      <ProxyWrapper>
        <NotificationsSettingsScreen
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
        />
      </ProxyWrapper>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('notifications-check-instance-push')).toHaveTextContent(
        /Unavailable while offline/i,
      );
    });
    expect(screen.getByTestId('notifications-check-instance-push')).not.toHaveTextContent(
      /Needs Outpost server/i,
    );
  });

  it('gates Sync reminders and local-alert subtitle on OS notification permission', async () => {
    const mock = createLiveMockApiClient({
      mobilePushEnabled: false,
      devices: [],
    });
    const push = createFakePushManager({
      osPermission: 'denied',
      osNotificationsEnabled: false,
      instancePushStatus: 'disabled',
      registrationState: 'unregistered',
      remotePushCoverage: 'inactive',
      remotePushActive: false,
      lastPushAt: null,
    });
    const localReminders = createFakeLocalReminders(false);
    const perms = createFakePermissionsAdapter({
      granted: false,
      status: 'denied',
      canAskAgain: false,
    });
    const { Wrapper } = createRuntimeWrappers({
      apiClient: mock.apiClient,
      pushManager: push.manager,
      localReminders: localReminders.handle,
    });

    const view = await render(
      <Wrapper>
        <NotificationsSettingsScreen
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('notifications-fix-this-device')).toHaveTextContent(
        'Sync reminders',
      );
    });

    // Subtitle must NOT claim local alerts are active when OS permission is denied.
    expect(screen.getByTestId('notifications-this-device-section')).toHaveTextContent(
      /Allow device notifications to use local reminder alerts/i,
    );
    expect(screen.getByTestId('notifications-this-device-section')).not.toHaveTextContent(
      /Using local alerts on this device/i,
    );

    await fireEvent.press(screen.getByTestId('notifications-fix-this-device'));
    await waitFor(() => {
      expect(screen.getByTestId('notifications-status-feedback')).toHaveTextContent(
        /Allow notifications in system settings before syncing reminders/i,
      );
    });
    expect(localReminders.refresh).not.toHaveBeenCalled();

    await view.unmount();

    // When OS permission is undetermined, Sync reminders prompts contextually and aborts if denied.
    const undeterminedPerms = createFakePermissionsAdapter({
      granted: false,
      status: 'undetermined',
      canAskAgain: true,
    });
    undeterminedPerms.requestPermissionsAsync.mockResolvedValueOnce({
      granted: false,
      status: 'denied',
      canAskAgain: false,
    });
    const undeterminedPush = createFakePushManager(
      {
        osPermission: 'undetermined',
        osNotificationsEnabled: false,
        instancePushStatus: 'disabled',
        registrationState: 'unregistered',
        remotePushCoverage: 'inactive',
        remotePushActive: false,
        lastPushAt: null,
      },
      {
        requestOsPermission: async () => {
          await undeterminedPerms.adapter.requestPermissionsAsync();
          undeterminedPush.emit({ osPermission: 'denied', osNotificationsEnabled: false });
          return 'denied';
        },
      },
    );
    const { Wrapper: UndeterminedWrapper } = createRuntimeWrappers({
      apiClient: mock.apiClient,
      pushManager: undeterminedPush.manager,
      localReminders: localReminders.handle,
    });

    await render(
      <UndeterminedWrapper>
        <NotificationsSettingsScreen
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={undeterminedPerms.adapter}
        />
      </UndeterminedWrapper>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('notifications-fix-this-device')).toHaveTextContent(
        'Sync reminders',
      );
    });

    await fireEvent.press(screen.getByTestId('notifications-fix-this-device'));
    await waitFor(() => {
      expect(undeterminedPush.requestOsPermission).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('notifications-status-feedback')).toHaveTextContent(
        /Allow notifications in system settings before syncing reminders/i,
      );
    });
    expect(localReminders.refresh).not.toHaveBeenCalled();
  });

  it('renders platform-accurate Badge style help text for iPhone, iPad, and Android', async () => {
    expect(formatBadgeStyleHelpText('ios', false)).toBe(
      'On iPhone, Dot hides the home screen badge and Count shows unread Inbox mail plus due tasks. Inside Outpost, Dot and Count both work.',
    );
    expect(formatBadgeStyleHelpText('ios', true)).toBe(
      'On iPad, Dot hides the home screen badge and Count shows unread Inbox mail plus due tasks. Inside Outpost, Dot and Count both work.',
    );
    expect(formatBadgeStyleHelpText('android', false)).toBe(
      'On Android, launcher badges reflect active notifications. Inside Outpost, Dot and Count both work.',
    );

    const androidView = await renderNotifications({
      props: { platform: 'android' },
    });
    expect(screen.getByTestId('notifications-badge-iphone-help')).toHaveTextContent(
      /On Android, launcher badges reflect active notifications\. Inside Outpost, Dot and Count both work\./,
    );
    await androidView.unmount();

    const originalIsPad = (Platform as { isPad?: boolean }).isPad;
    Object.defineProperty(Platform, 'isPad', { value: true, configurable: true });
    try {
      await renderNotifications({
        props: { platform: 'ios' },
      });
      expect(screen.getByTestId('notifications-badge-iphone-help')).toHaveTextContent(
        /On iPad, Dot hides the home screen badge/,
      );
    } finally {
      Object.defineProperty(Platform, 'isPad', { value: originalIsPad, configurable: true });
    }
  });

  it('uses explicit high-contrast switch and segmented control styling in light and dark modes', async () => {
    const darkView = await renderNotifications({ mode: 'dark', paletteId: 'graphite' });
    const darkSwitch = screen.getByTestId('notifications-category-switch-mail');
    const darkSwitchStyle = StyleSheet.flatten(darkSwitch.props.style);
    expect(darkSwitch.props.tintColor).toBe('#4b5563');
    expect(darkSwitch.props.onTintColor).toBe('#3b82f6');
    expect(darkSwitchStyle.backgroundColor).toBe('#4b5563');
    expect(darkSwitch.props.thumbTintColor).toBe('#f1f3f7');
    expect(darkSwitch.props.thumbTintColor).not.toBe('#1a1d24');

    const darkThisDeviceSwitch = screen.getByTestId('notifications-this-device-switch');
    expect(darkThisDeviceSwitch.props.tintColor).toBe('#4b5563');
    expect(darkThisDeviceSwitch.props.thumbTintColor).toBe('#f1f3f7');

    const darkTrackStyle = StyleSheet.flatten(
      screen.getByTestId('notifications-badge-mode-control').props.style,
    );
    const darkSelectedStyle = StyleSheet.flatten(
      screen.getByTestId('notifications-badge-mode-dot').props.style,
    );
    expect(darkTrackStyle.backgroundColor).toBe('#0b0c0f');
    expect(darkSelectedStyle.backgroundColor).not.toBe('#1a1d24');
    expect(darkSelectedStyle.backgroundColor).not.toBe(darkTrackStyle.backgroundColor);
    expect(darkSelectedStyle.borderWidth).toBeGreaterThanOrEqual(1);
    await darkView.unmount();

    const lightView = await renderNotifications({ mode: 'light', paletteId: 'graphite' });
    const lightSwitch = screen.getByTestId('notifications-category-switch-mail');
    const lightSwitchStyle = StyleSheet.flatten(lightSwitch.props.style);
    expect(lightSwitch.props.tintColor).toBe('#94a3b8');
    expect(lightSwitch.props.onTintColor).toBe('#2563eb');
    expect(lightSwitchStyle.backgroundColor).toBe('#94a3b8');
    expect(lightSwitch.props.thumbTintColor).toBe('#ffffff');
    await lightView.unmount();
  });

  it('lists only enabled local reminder categories in This device copy and uses outpost-push openNotificationSettings with Linking fallback', async () => {
    const base = createPlaceholderNotificationsState({ nowMs: FIXED_NOW_MS });

    const onlyCalendar = await renderNotifications({
      props: {
        state: {
          ...base,
          instancePushStatus: 'disabled',
          localRemindersActive: true,
          categories: {
            mail: false,
            mailFollowup: false,
            calendar: true,
            tasks: false,
          },
        },
      },
    });
    expect(screen.getByTestId('notifications-check-this-device')).toHaveTextContent(
      /Local alerts cover Calendar reminders\./,
    );
    expect(screen.getByTestId('notifications-this-device-section')).toHaveTextContent(
      /synced Calendar reminders\./,
    );
    await onlyCalendar.unmount();

    const allLocalOff = await renderNotifications({
      props: {
        state: {
          ...base,
          instancePushStatus: 'disabled',
          localRemindersActive: true,
          categories: {
            mail: true,
            mailFollowup: false,
            calendar: false,
            tasks: false,
          },
        },
      },
    });
    expect(screen.getByTestId('notifications-check-this-device')).toHaveTextContent(
      /No local reminder categories are turned on/,
    );
    expect(screen.getByTestId('notifications-this-device-section')).toHaveTextContent(
      /No local reminder categories are turned on/,
    );
    await allLocalOff.unmount();

    // openOsNotificationSettings: prefers outpost-push bridge method, falls back to Linking.openSettings()
    const fallback = jest.fn(async () => undefined);
    const nativeTrue = jest.fn(async () => true);
    await openOsNotificationSettings({
      pushBridge: { openNotificationSettings: nativeTrue },
      openFallbackSettings: fallback,
    });
    expect(nativeTrue).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();

    const nativeFalse = jest.fn(async () => false);
    await openOsNotificationSettings({
      pushBridge: { openNotificationSettings: nativeFalse },
      openFallbackSettings: fallback,
    });
    expect(nativeFalse).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledTimes(1);

    await openOsNotificationSettings({
      pushBridge: {},
      openFallbackSettings: fallback,
    });
    expect(fallback).toHaveBeenCalledTimes(2);
  });

  it('keeps Row 3 calm during normal <20s pending check-ins and reveals troubleshooting hint + Retry check-in after >20s or after a manual retry stays pending (#1328)', async () => {
    const base = createPlaceholderNotificationsState({ nowMs: FIXED_NOW_MS });

    // 1. Normal ~2s check-in: calm neutral row, NOT blocking, no Retry check-in button yet.
    const freshPendingRows = buildNotificationDiagnosticRows(
      {
        ...base,
        registrationState: 'pending',
        pendingSinceMs: FIXED_NOW_MS - 2_000,
        pendingManualRetry: false,
      },
      { nowMs: FIXED_NOW_MS, platform: 'android' },
    );
    const freshRow3 = freshPendingRows.find((r) => r.id === 'this-device');
    expect(freshRow3).toMatchObject({
      severity: 'neutral',
      blocking: false,
    });
    expect(freshRow3?.actionLabel).toBeUndefined();
    expect(freshRow3?.detail).toMatch(/Finishing secure device check-in/);

    // 2. Past 20 seconds: escalates with VPN/Tailscale, Play Services, battery hint + Retry check-in.
    const stalledAndroidRows = buildNotificationDiagnosticRows(
      {
        ...base,
        registrationState: 'pending',
        pendingSinceMs: FIXED_NOW_MS - 21_000,
        pendingManualRetry: false,
      },
      { nowMs: FIXED_NOW_MS, platform: 'android' },
    );
    const stalledAndroidRow3 = stalledAndroidRows.find((r) => r.id === 'this-device');
    expect(stalledAndroidRow3).toMatchObject({
      severity: 'warn',
      blocking: true,
      actionLabel: 'Retry check-in',
      actionKind: 'retry-registration',
    });
    expect(stalledAndroidRow3?.detail).toMatch(/VPN or Tailscale/i);
    expect(stalledAndroidRow3?.detail).toMatch(/Google Play Services/i);
    expect(stalledAndroidRow3?.detail).toMatch(/battery/i);

    // 3. Immediately after manual retry stays pending (even at 1s elapsed) -> shows iOS APNs hint + Retry check-in.
    const manualRetryIosRows = buildNotificationDiagnosticRows(
      {
        ...base,
        registrationState: 'pending',
        pendingSinceMs: FIXED_NOW_MS - 1_000,
        pendingManualRetry: true,
      },
      { nowMs: FIXED_NOW_MS, platform: 'ios' },
    );
    const manualRetryIosRow3 = manualRetryIosRows.find((r) => r.id === 'this-device');
    expect(manualRetryIosRow3).toMatchObject({
      severity: 'warn',
      blocking: true,
      actionLabel: 'Retry check-in',
      actionKind: 'retry-registration',
    });
    expect(manualRetryIosRow3?.detail).toMatch(/VPN or Tailscale/i);
    expect(manualRetryIosRow3?.detail).toMatch(/APNs/i);
    expect(manualRetryIosRow3?.detail).toMatch(/battery/i);

    // 4. Live automatic timer reveal on screen once 20s elapses while sitting in Pending.
    jest.useFakeTimers({ now: FIXED_NOW_MS });
    try {
      const mock = createLiveMockApiClient({
        devices: [
          {
            id: 'mpd_current',
            kind: 'android',
            device_label: 'Pixel 9',
            current: true,
            enabled: true,
            registration_state: 'pending',
            os_notifications_enabled: true,
            created_at: '2026-12-20T21:59:58Z',
          },
        ],
      });
      const push = createFakePushManager({
        registrationState: 'pending',
        remotePushCoverage: 'unknown',
        remotePushActive: false,
        pendingSinceMs: FIXED_NOW_MS,
        pendingManualRetry: false,
      });
      const perms = createFakePermissionsAdapter({ granted: true, status: 'granted' });
      const { Wrapper } = createRuntimeWrappers({
        apiClient: mock.apiClient,
        pushManager: push.manager,
      });

      const view = await render(
        <Wrapper>
          <NotificationsSettingsScreen
            platform="android"
            permissionsAdapter={perms.adapter}
          />
        </Wrapper>,
      );

      await waitFor(() => {
        expect(screen.getByTestId('notifications-check-this-device')).toHaveTextContent(
          /Finishing secure device check-in/,
        );
      });
      expect(screen.queryByTestId('notifications-fix-this-device')).toBeNull();

      await act(async () => {
        jest.advanceTimersByTime(20_500);
      });

      await waitFor(() => {
        expect(screen.getByTestId('notifications-check-this-device')).toHaveTextContent(
          /VPN or Tailscale/i,
        );
        expect(screen.getByTestId('notifications-fix-this-device')).toHaveTextContent(
          'Retry check-in',
        );
      });
      await view.unmount();
    } finally {
      jest.useRealTimers();
    }
  });

  it('explains permanent token environment limits plainly without a dead Register device button and shows real transient errors with a working Retry action (#1328)', async () => {
    const base = createPlaceholderNotificationsState({ nowMs: FIXED_NOW_MS });

    // 1. Android firebase_not_configured -> plain explanation, confirms local reminders work, NO Register button.
    const firebaseView = await renderNotifications({
      props: {
        platform: 'android',
        state: {
          ...base,
          registrationState: 'unregistered',
          tokenError: {
            reason: 'firebase_not_configured',
            permanent: true,
            message: 'Firebase Cloud Messaging is not configured in this build.',
          },
        },
      },
    });
    expect(screen.getByTestId('notifications-check-this-device')).toHaveTextContent(
      /Firebase is not set up/i,
    );
    expect(screen.getByTestId('notifications-check-this-device')).toHaveTextContent(
      /Local alerts still work/i,
    );
    expect(screen.queryByTestId('notifications-fix-this-device')).toBeNull();
    await firebaseView.unmount();

    // 2. iOS Simulator / missing entitlement -> plain explanation, confirms local reminders work, NO Register button.
    const iosSimView = await renderNotifications({
      props: {
        platform: 'ios',
        state: {
          ...base,
          registrationState: 'unregistered',
          tokenError: {
            reason: 'apns_environment_unsupported',
            permanent: true,
            message: 'remote notifications are not supported in the simulator',
          },
        },
      },
    });
    expect(screen.getByTestId('notifications-check-this-device')).toHaveTextContent(
      /iOS Simulator|push entitlements/i,
    );
    expect(screen.getByTestId('notifications-check-this-device')).toHaveTextContent(
      /Local alerts still work/i,
    );
    expect(screen.queryByTestId('notifications-fix-this-device')).toBeNull();
    await iosSimView.unmount();

    // 3. Transient APNs error -> displays real error message with a working Retry button that recovers.
    const mock = createLiveMockApiClient({
      devices: [],
    });
    const push = createFakePushManager(
      {
        registrationState: 'unregistered',
        remotePushCoverage: 'inactive',
        remotePushActive: false,
        deviceId: null,
        tokenError: {
          reason: 'apns_registration_failed',
          permanent: false,
          message: 'The Internet connection appears to be offline.',
        },
      },
      {
        registerOrRetry: async () => {
          mock.setDevices([
            {
              id: 'mpd_retried_1',
              kind: 'ios',
              device_label: 'Maya iPhone',
              current: true,
              enabled: true,
              registration_state: 'active',
              os_notifications_enabled: true,
              created_at: '2026-12-20T22:00:00Z',
            },
          ]);
          return push.emit({
            registrationState: 'active',
            remotePushCoverage: 'active',
            remotePushActive: true,
            deviceId: 'mpd_retried_1',
            tokenError: null,
          });
        },
      },
    );
    const perms = createFakePermissionsAdapter({ granted: true, status: 'granted' });
    const { Wrapper } = createRuntimeWrappers({
      apiClient: mock.apiClient,
      pushManager: push.manager,
    });

    const transientView = await render(
      <Wrapper>
        <NotificationsSettingsScreen
          platform="ios"
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('notifications-check-this-device')).toHaveTextContent(
        /The Internet connection appears to be offline\./,
      );
      expect(screen.getByTestId('notifications-fix-this-device')).toHaveTextContent('Retry');
    });

    await fireEvent.press(screen.getByTestId('notifications-fix-this-device'));
    await waitFor(() => {
      expect(push.registerOrRetry).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('notifications-check-this-device')).toHaveTextContent(
        /On and registered for instant zero-content push/,
      );
      expect(screen.queryByTestId('notifications-fix-this-device')).toBeNull();
    });
    await transientView.unmount();
  });

  it('updates live on SSE push_device invalidation and native onChallengeVerified / onPushToken events (#1328)', async () => {
    const pushBridge = createMemoryOutpostPushBridge();
    const mock = createLiveMockApiClient({
      devices: [
        {
          id: 'mpd_current',
          kind: 'ios',
          device_label: 'Maya iPhone',
          current: true,
          enabled: true,
          registration_state: 'pending',
          os_notifications_enabled: true,
          created_at: '2026-12-20T21:59:58Z',
        },
      ],
    });
    const push = createFakePushManager(
      {
        registrationState: 'pending',
        remotePushCoverage: 'unknown',
        remotePushActive: false,
        pendingSinceMs: FIXED_NOW_MS - 1_000,
      },
      {
        refreshStatus: async () =>
          push.emit({
            registrationState: 'active',
            remotePushCoverage: 'active',
            remotePushActive: true,
            pendingSinceMs: null,
          }),
      },
    );
    const perms = createFakePermissionsAdapter({ granted: true, status: 'granted' });
    const { Wrapper, queryClient } = createRuntimeWrappers({
      apiClient: mock.apiClient,
      pushManager: push.manager,
    });

    const view = await render(
      <Wrapper>
        <NotificationsSettingsScreen
          platform="ios"
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
          pushBridge={pushBridge}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('notifications-device-mpd_current')).toHaveTextContent(/Pending/);
    });

    // 1. SSE push_device invalidation reloads the unified device list live.
    mock.setDevices([
      {
        id: 'mpd_current',
        kind: 'ios',
        device_label: 'Maya iPhone',
        current: true,
        enabled: true,
        registration_state: 'pending',
        os_notifications_enabled: true,
        created_at: '2026-12-20T21:59:58Z',
      },
      {
        id: 'mpd_other_tablet',
        kind: 'android',
        device_label: 'Galaxy Tab S9',
        current: false,
        enabled: true,
        registration_state: 'active',
        os_notifications_enabled: true,
        created_at: '2026-12-20T21:59:59Z',
      },
    ]);
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: PUSH_DEVICES_QUERY_KEY });
    });
    await waitFor(() => {
      expect(screen.getByTestId('notifications-device-mpd_other_tablet')).toHaveTextContent(
        /Galaxy Tab S9/,
      );
    });

    // 2. Native onChallengeVerified flips Pending -> Active live.
    mock.setDevices([
      {
        id: 'mpd_current',
        kind: 'ios',
        device_label: 'Maya iPhone',
        current: true,
        enabled: true,
        registration_state: 'active',
        os_notifications_enabled: true,
        created_at: '2026-12-20T21:59:58Z',
      },
      {
        id: 'mpd_other_tablet',
        kind: 'android',
        device_label: 'Galaxy Tab S9',
        current: false,
        enabled: true,
        registration_state: 'active',
        os_notifications_enabled: true,
        created_at: '2026-12-20T21:59:59Z',
      },
    ]);
    await act(async () => {
      pushBridge.emitChallengeVerified({
        deviceId: 'mpd_current',
        verifiedAt: '2026-12-20T22:00:01Z',
      });
    });

    await waitFor(() => {
      expect(push.refreshStatus).toHaveBeenCalled();
      expect(screen.getByTestId('notifications-check-this-device')).toHaveTextContent(
        /On and registered for instant zero-content push/,
      );
      expect(screen.getByTestId('notifications-device-mpd_current')).not.toHaveTextContent(
        /Pending/,
      );
    });

    await view.unmount();
  });

  it('escalates apns_token_pending after 20s with Retry, prioritizes token errors over pending, keeps first Register tap calm, and handles repeated SSE invalidations (#1328 critic fixes)', async () => {
    const base = createPlaceholderNotificationsState({ nowMs: FIXED_NOW_MS });

    // 1. apns_token_pending is calm <20s and shows Retry after >=20s.
    const calmApnsRow = buildNotificationDiagnosticRows(
      {
        ...base,
        registrationState: 'unregistered',
        tokenError: {
          reason: 'apns_token_pending',
          permanent: false,
          message: 'Waiting for Apple Push Notification service token.',
        },
        pendingSinceMs: FIXED_NOW_MS - 3_000,
      },
      { nowMs: FIXED_NOW_MS, platform: 'ios' },
    ).find((r) => r.id === 'this-device');
    expect(calmApnsRow).toMatchObject({ severity: 'neutral', blocking: false });
    expect(calmApnsRow?.actionLabel).toBeUndefined();

    const stalledApnsRow = buildNotificationDiagnosticRows(
      {
        ...base,
        registrationState: 'unregistered',
        tokenError: {
          reason: 'apns_token_pending',
          permanent: false,
          message: 'Waiting for Apple Push Notification service token.',
        },
        pendingSinceMs: FIXED_NOW_MS - 21_000,
      },
      { nowMs: FIXED_NOW_MS, platform: 'ios' },
    ).find((r) => r.id === 'this-device');
    expect(stalledApnsRow).toMatchObject({
      severity: 'warn',
      blocking: true,
      actionLabel: 'Retry',
      actionKind: 'retry-registration',
    });

    // 2. Token error takes precedence over pending state so a failed retry surfaces the real error.
    const tokenErrorWhilePendingRow = buildNotificationDiagnosticRows(
      {
        ...base,
        registrationState: 'pending',
        tokenError: {
          reason: 'token_fetch_failed',
          permanent: false,
          message: 'SERVICE_NOT_AVAILABLE',
        },
        pendingSinceMs: FIXED_NOW_MS - 25_000,
      },
      { nowMs: FIXED_NOW_MS, platform: 'android' },
    ).find((r) => r.id === 'this-device');
    expect(tokenErrorWhilePendingRow).toMatchObject({
      severity: 'err',
      blocking: true,
      actionLabel: 'Retry',
    });
    expect(tokenErrorWhilePendingRow?.detail).toContain('SERVICE_NOT_AVAILABLE');

    // 3. First "Register device" tap transitioning unregistered -> pending keeps Row 3 calm (not immediately showing >20s hint).
    const firstRegMock = createLiveMockApiClient({ devices: [] });
    const firstRegPush = createFakePushManager(
      {
        registrationState: 'unregistered',
        remotePushCoverage: 'unknown',
        remotePushActive: false,
        deviceId: null,
        pendingSinceMs: null,
        pendingManualRetry: false,
      },
      {
        registerOrRetry: async () => {
          firstRegMock.setDevices([
            {
              id: 'mpd_first_1',
              kind: 'android',
              device_label: 'Pixel 9',
              current: true,
              enabled: true,
              registration_state: 'pending',
              os_notifications_enabled: true,
              created_at: '2026-12-20T22:00:00Z',
            },
          ]);
          return firstRegPush.emit({
            registrationState: 'pending',
            deviceId: 'mpd_first_1',
            pendingSinceMs: FIXED_NOW_MS,
            pendingManualRetry: false,
          });
        },
      },
    );
    const perms = createFakePermissionsAdapter({ granted: true, status: 'granted' });
    const { Wrapper, queryClient } = createRuntimeWrappers({
      apiClient: firstRegMock.apiClient,
      pushManager: firstRegPush.manager,
    });
    const view = await render(
      <Wrapper>
        <NotificationsSettingsScreen
          platform="android"
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('notifications-fix-this-device')).toHaveTextContent(
        'Register device',
      );
    });
    await fireEvent.press(screen.getByTestId('notifications-fix-this-device'));
    await waitFor(() => {
      expect(screen.getByTestId('notifications-check-this-device')).toHaveTextContent(
        /Finishing secure device check-in/,
      );
    });
    expect(screen.queryByTestId('notifications-fix-this-device')).toBeNull();

    // 4. Repeated SSE push_device invalidations via QueryObserver work reliably even back-to-back.
    firstRegMock.setDevices([
      {
        id: 'mpd_first_1',
        kind: 'android',
        device_label: 'Pixel 9',
        current: true,
        enabled: true,
        registration_state: 'pending',
        os_notifications_enabled: true,
        created_at: '2026-12-20T22:00:00Z',
      },
      {
        id: 'mpd_second_1',
        kind: 'ios',
        device_label: 'iPad Pro',
        current: false,
        enabled: true,
        registration_state: 'active',
        os_notifications_enabled: true,
        created_at: '2026-12-20T22:00:01Z',
      },
    ]);
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: PUSH_DEVICES_QUERY_KEY });
      await queryClient.invalidateQueries({ queryKey: PUSH_DEVICES_QUERY_KEY });
    });
    await waitFor(() => {
      expect(screen.getByTestId('notifications-device-mpd_second_1')).toHaveTextContent(/iPad Pro/);
    });

    await view.unmount();
  });

  it('renders independent bordered attention pills (Pending, Needs re-register, System alerts off, Paused) on Mobile without Paused masking warnings', async () => {
    const devices: NotificationDeviceItem[] = [
      {
        id: 'dev_browser',
        kind: 'browser',
        label: 'Chrome on macOS',
        current: false,
        enabled: false,
        createdAt: '2026-12-01T10:00:00Z',
        lastPushAt: '2026-12-20T21:59:00Z',
      },
      {
        id: 'dev_healthy',
        kind: 'ios',
        label: 'Healthy iPhone',
        current: true,
        enabled: true,
        registrationState: 'active',
        osNotificationsEnabled: true,
        createdAt: '2026-12-01T10:00:00Z',
        lastPushAt: '2026-12-20T21:58:00Z',
      },
      {
        id: 'dev_pending',
        kind: 'android',
        label: 'Pending Pixel',
        current: false,
        enabled: true,
        registrationState: 'pending',
        osNotificationsEnabled: true,
        createdAt: '2026-12-01T10:00:00Z',
        lastPushAt: '2026-12-20T21:57:00Z',
      },
      {
        id: 'dev_reregister',
        kind: 'ios',
        label: 'Stale iPad',
        current: false,
        enabled: true,
        registrationState: 'needs_reregister',
        osNotificationsEnabled: true,
        createdAt: '2026-12-01T10:00:00Z',
        lastPushAt: '2026-12-20T21:56:00Z',
      },
      {
        id: 'dev_os_off',
        kind: 'android',
        label: 'Muted Galaxy',
        current: false,
        enabled: true,
        registrationState: 'active',
        osNotificationsEnabled: false,
        createdAt: '2026-12-01T10:00:00Z',
        lastPushAt: '2026-12-20T21:55:00Z',
      },
      {
        id: 'dev_paused_pending_os_off',
        kind: 'android',
        label: 'Paused Pending Galaxy',
        current: false,
        enabled: false,
        registrationState: 'pending',
        osNotificationsEnabled: false,
        createdAt: '2026-12-01T10:00:00Z',
        lastPushAt: '2026-12-20T21:54:00Z',
      },
      {
        id: 'dev_paused_reregister_os_off',
        kind: 'ios',
        label: 'Paused Stale iPad',
        current: false,
        enabled: false,
        registrationState: 'needs_reregister',
        osNotificationsEnabled: false,
        createdAt: '2026-12-01T10:00:00Z',
        lastPushAt: '2026-12-20T21:53:00Z',
      },
    ];

    await renderNotifications({
      props: {
        initialState: { devices },
      },
    });

    // Expand Show all so all 7 devices are visible.
    await fireEvent.press(screen.getByTestId('notifications-devices-show-all'));

    // Browser and healthy mobile devices render zero attention pills.
    expect(screen.queryByTestId('notifications-device-pill-paused-dev_browser')).toBeNull();
    expect(screen.queryByTestId('notifications-device-pill-pending-dev_healthy')).toBeNull();
    expect(screen.queryByTestId('notifications-device-pill-needs_reregister-dev_healthy')).toBeNull();
    expect(screen.queryByTestId('notifications-device-pill-system_alerts_off-dev_healthy')).toBeNull();
    expect(screen.queryByTestId('notifications-device-pill-paused-dev_healthy')).toBeNull();

    // Pending pill -> yellow warning border & text.
    const pendingPill = screen.getByTestId('notifications-device-pill-pending-dev_pending');
    expect(pendingPill).toHaveTextContent('Pending');
    expect(StyleSheet.flatten(pendingPill.props.style)?.borderWidth).toBe(1);

    // Needs re-register pill -> red error border & text.
    const reregisterPill = screen.getByTestId(
      'notifications-device-pill-needs_reregister-dev_reregister',
    );
    expect(reregisterPill).toHaveTextContent('Needs re-register');
    expect(StyleSheet.flatten(reregisterPill.props.style)?.borderWidth).toBe(1);

    // System alerts off pill -> yellow warning border & text (matching Pending border color, distinct from error).
    const osOffPill = screen.getByTestId('notifications-device-pill-system_alerts_off-dev_os_off');
    expect(osOffPill).toHaveTextContent('System alerts off');
    const pendingBorder = StyleSheet.flatten(pendingPill.props.style)?.borderColor;
    const reregisterBorder = StyleSheet.flatten(reregisterPill.props.style)?.borderColor;
    const osOffBorder = StyleSheet.flatten(osOffPill.props.style)?.borderColor;
    expect(StyleSheet.flatten(osOffPill.props.style)?.borderWidth).toBe(1);
    expect(osOffBorder).toBe(pendingBorder);
    expect(reregisterBorder).not.toBe(pendingBorder);

    // Combined states: Paused never masks Pending, Needs re-register, or System alerts off.
    expect(
      screen.getByTestId('notifications-device-pill-pending-dev_paused_pending_os_off'),
    ).toHaveTextContent('Pending');
    expect(
      screen.getByTestId('notifications-device-pill-system_alerts_off-dev_paused_pending_os_off'),
    ).toHaveTextContent('System alerts off');
    const pausedPill = screen.getByTestId(
      'notifications-device-pill-paused-dev_paused_pending_os_off',
    );
    expect(pausedPill).toHaveTextContent('Paused');
    const pausedBorder = StyleSheet.flatten(pausedPill.props.style)?.borderColor;
    expect(pausedBorder).not.toBe(pendingBorder);
    expect(pausedBorder).not.toBe(reregisterBorder);

    expect(
      screen.getByTestId('notifications-device-pill-needs_reregister-dev_paused_reregister_os_off'),
    ).toHaveTextContent('Needs re-register');
    expect(
      screen.getByTestId('notifications-device-pill-system_alerts_off-dev_paused_reregister_os_off'),
    ).toHaveTextContent('System alerts off');
    expect(
      screen.getByTestId('notifications-device-pill-paused-dev_paused_reregister_os_off'),
    ).toHaveTextContent('Paused');
  });

  it('surfaces System alerts off alongside Paused from live GET /api/v1/push/devices for other devices', async () => {
    const mock = createLiveMockApiClient({
      devices: [
        {
          id: 'mpd_current',
          kind: 'ios',
          device_label: 'Current iPhone',
          current: true,
          enabled: true,
          registration_state: 'active',
          os_notifications_enabled: true,
          created_at: '2026-12-01T10:00:00Z',
          last_push_at: '2026-12-20T21:55:00Z',
        },
        {
          id: 'mpd_other_muted',
          kind: 'android',
          device_label: 'Other Galaxy',
          current: false,
          enabled: false,
          registration_state: 'needs_reregister',
          os_notifications_enabled: false,
          created_at: '2026-12-01T10:00:00Z',
          last_push_at: '2026-12-20T21:50:00Z',
        },
      ],
    });
    const push = createFakePushManager({
      osPermission: 'granted',
      osNotificationsEnabled: true,
      registrationState: 'active',
      deviceId: 'mpd_current',
      deviceEnabled: true,
    });
    const perms = createFakePermissionsAdapter({ granted: true, status: 'granted' });
    const { Wrapper } = createRuntimeWrappers({
      apiClient: mock.apiClient,
      pushManager: push.manager,
    });

    const view = await render(
      <Wrapper>
        <NotificationsSettingsScreen
          platform="ios"
          nowMs={FIXED_NOW_MS}
          permissionsAdapter={perms.adapter}
        />
      </Wrapper>,
    );

    await waitFor(() => {
      expect(
        screen.getByTestId('notifications-device-pill-system_alerts_off-mpd_other_muted'),
      ).toHaveTextContent('System alerts off');
    });
    expect(
      screen.getByTestId('notifications-device-pill-needs_reregister-mpd_other_muted'),
    ).toHaveTextContent('Needs re-register');
    expect(
      screen.getByTestId('notifications-device-pill-paused-mpd_other_muted'),
    ).toHaveTextContent('Paused');

    await view.unmount();
  });
});
