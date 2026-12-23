import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import * as ReactNative from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '@/auth/capabilities';
import type { AuthSessionProvider } from '@/core';
import {
  APP_LOCK_FILES_DISCLOSURE,
  createAppLockController,
  type LocalAuthAttemptResult,
} from '@/security';
import { createDeviceSettingsStore, openDurableDatabase } from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { ThemeProvider } from '@/theme';

import { createMemoryAuthStoreBridge } from '../../../modules/outpost-auth-store/src/memory-bridge';

import {
  buildWebSecuritySettingsUrl,
  formatDeviceKind,
  formatDeviceName,
  formatDevicePlatform,
  isCurrentDevice,
  isLockedDevice,
  isTabletDeviceName,
  sortDevicesWithCurrentFirst,
  type SignedInDevice,
} from './security-service';
import { SecurityScreen } from './SecurityScreen';

const initialMetrics = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 20, right: 0, bottom: 20, left: 0 },
};

function makeDevice(overrides: Partial<SignedInDevice>): SignedInDevice {
  return {
    id: 'oaf_other',
    kind: 'mobile',
    name: 'Pixel 9',
    platform: 'android',
    client_ip: '198.51.100.42',
    created_at: '2026-12-18T10:00:00Z',
    last_seen_at: '2026-12-19T01:00:00Z',
    idle_expires_at: null,
    absolute_expires_at: null,
    is_current: false,
    ...overrides,
  };
}

describe('Settings -> SecurityScreen & security-service', () => {
  it('formats browser/mobile device labels, marks this device via family_id, and builds HTTPS web handoff URLs', () => {
    const current = makeDevice({
      id: 'oaf_this_phone',
      name: 'iPhone 16 Pro',
      platform: 'ios',
      is_current: false,
    });
    const browser = makeDevice({
      id: 'ses_chrome_mac',
      kind: 'browser',
      name: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      platform: '',
    });

    expect(formatDeviceName(current)).toBe('iPhone 16 Pro');
    expect(formatDeviceName(browser)).toBe('Chrome on Mac');
    expect(formatDeviceKind('drive')).toBe('Outpost Drive');
    expect(formatDevicePlatform('linux')).toBe('Linux');
    expect(formatDevicePlatform('macos')).toBe('macOS');
    expect(formatDevicePlatform('windows')).toBe('Windows');
    expect(formatDeviceName({ kind: 'drive', name: 'Arch ThinkPad', platform: 'linux' })).toBe(
      'Arch ThinkPad',
    );
    expect(formatDeviceName({ kind: 'drive', name: '', platform: 'linux' })).toBe(
      'Outpost Drive on Linux',
    );
    expect(isLockedDevice({ status: 'locked' })).toBe(true);
    expect(isLockedDevice({ status: 'active' })).toBe(false);
    expect(isCurrentDevice(current, 'oaf_this_phone')).toBe(true);
    expect(isCurrentDevice(browser, 'oaf_this_phone')).toBe(false);

    const sorted = sortDevicesWithCurrentFirst([browser, current], 'oaf_this_phone');
    expect(sorted.map((d) => d.id)).toEqual(['oaf_this_phone', 'ses_chrome_mac']);

    expect(buildWebSecuritySettingsUrl('https://outpost.example.com/some/path')).toBe(
      'https://outpost.example.com/settings/security',
    );
    expect(buildWebSecuritySettingsUrl('http://insecure.example.com')).toBeNull();

    expect(isTabletDeviceName('Android Tablet')).toBe(true);
    expect(isTabletDeviceName('Pixel Tablet')).toBe(true);
    expect(isTabletDeviceName('iPad Air')).toBe(true);
    expect(isTabletDeviceName('Galaxy Tab S9')).toBe(true);
    expect(isTabletDeviceName('Android Phone')).toBe(false);
    expect(isTabletDeviceName('iPhone 16 Pro')).toBe(false);
  });

  it('renders a tablet icon for tablet devices and a phone icon for phones in Signed-in devices', async () => {
    const devices: SignedInDevice[] = [
      makeDevice({
        id: 'oaf_tablet_1',
        kind: 'mobile',
        name: 'Android Tablet',
        platform: 'android',
      }),
      makeDevice({
        id: 'oaf_phone_1',
        kind: 'mobile',
        name: 'Pixel 9',
        platform: 'android',
      }),
      makeDevice({
        id: 'ses_web_1',
        kind: 'browser',
        name: 'Chrome',
        platform: '',
      }),
    ];
    const mockApiClient = {
      GET: jest.fn(async (path: string) => {
        if (path === '/api/v1/me/devices') {
          return {
            data: { items: devices, has_more: false, next_cursor: null },
            response: new Response(null, { status: 200 }),
          };
        }
        return { response: new Response(null, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SecurityScreen apiClient={mockApiClient} openWebBrowser={async () => undefined} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('security-device-icon-tablet-oaf_tablet_1')).toBeTruthy();
      expect(screen.getByTestId('security-device-icon-phone-oaf_phone_1')).toBeTruthy();
      expect(screen.getByTestId('security-device-icon-browser-ses_web_1')).toBeTruthy();
    });
  });

  it('lists unified devices marking this device via family_id, signs out another device, hands off Step-up to browser, and signs out locally', async () => {
    const devices: SignedInDevice[] = [
      makeDevice({
        id: 'ses_browser_1',
        kind: 'browser',
        name: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0 Safari/537.36',
        platform: '',
        client_ip: '192.168.1.20',
      }),
      makeDevice({
        id: 'oaf_current_1',
        kind: 'mobile',
        name: 'Andrew iPhone',
        platform: 'ios',
        app_version: '0.1.0',
        is_current: false,
      }),
    ];

    const revokedIds: string[] = [];
    const mockApiClient = {
      GET: jest.fn(async (path: string) => {
        if (path === '/api/v1/me/devices') {
          return {
            data: {
              items: devices.filter((d) => !revokedIds.includes(d.id)),
              has_more: false,
              next_cursor: null,
            },
            response: new Response(null, { status: 200 }),
          };
        }
        return { response: new Response(null, { status: 404 }) };
      }),
      DELETE: jest.fn(async (_path: string, opts?: { params?: { path?: { id?: string } } }) => {
        const id = opts?.params?.path?.id;
        if (id) {
          revokedIds.push(id);
        }
        return { response: new Response(null, { status: 204 }) };
      }),
    } as unknown as OutpostApiClient;

    const signOutMock = jest.fn(async () => undefined);
    const authSession: AuthSessionProvider = {
      state: {
        status: 'signed_in',
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_current_1',
        userId: 'usr_1',
        isAdmin: true,
        protocolStatus: 'compatible',
        capabilities: ['mobile_pairing'],
      },
      getAccessToken: async () => 'tok_1',
      refreshSession: async () => ({
        status: 'ok',
        accessToken: 'tok_2',
        accessExpiresAt: new Date(Date.now() + 900_000).toISOString(),
      }),
      signOut: signOutMock,
    };

    const openedUrls: string[] = [];
    const openBrowser = jest.fn(async (url: string) => {
      openedUrls.push(url);
    });

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SecurityScreen
            authSession={authSession}
            apiClient={mockApiClient}
            userProfile={{
              id: 'usr_1',
              email: 'maya@example.test',
              username: 'maya',
              displayName: 'Maya Lin',
              isAdmin: true,
            }}
            pendingChangesCount={2}
            openWebBrowser={openBrowser}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('security-instance-url').props.children).toBe(
      'https://outpost.example.test',
    );
    expect(screen.getByText('Maya Lin')).toBeTruthy();

    // Wait for devices list to populate.
    await waitFor(
      () => {
        expect(screen.getByTestId('security-device-oaf_current_1')).toBeTruthy();
        expect(screen.getByTestId('security-device-ses_browser_1')).toBeTruthy();
      },
      { timeout: 5000 },
    );

    // Current device is marked via family_id and has no remote-revoke button.
    expect(screen.getByTestId('security-device-current-badge-oaf_current_1')).toBeTruthy();
    expect(screen.queryByTestId('security-device-revoke-oaf_current_1')).toBeNull();
    expect(screen.getByTestId('security-device-revoke-ses_browser_1')).toBeTruthy();

    // Remotely sign out browser session.
    await fireEvent.press(screen.getByTestId('security-device-revoke-ses_browser_1'));
    await waitFor(
      () => {
        expect(revokedIds).toEqual(['ses_browser_1']);
        expect(screen.queryByTestId('security-device-ses_browser_1')).toBeNull();
      },
      { timeout: 5000 },
    );

    // Step-up handoff opens Instance web security page in system browser.
    await fireEvent.press(screen.getByTestId('security-open-web-settings'));
    expect(openedUrls).toEqual(['https://outpost.example.test/settings/security']);

    // Local sign-out requires confirmation and warns about Pending Changes waiting to send (M4).
    await fireEvent.press(screen.getByTestId('security-sign-out-button'));
    expect(signOutMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('security-sign-out-confirm-card')).toBeTruthy();
    expect(screen.getByTestId('security-sign-out-pending-warning').props.children).toContain(
      '2 changes waiting to send',
    );

    // Cancel aborts safely.
    await fireEvent.press(screen.getByTestId('security-sign-out-cancel'));
    expect(screen.queryByTestId('security-sign-out-confirm-card')).toBeNull();
    expect(signOutMock).not.toHaveBeenCalled();

    // Confirm triggers authSession.signOut().
    await fireEvent.press(screen.getByTestId('security-sign-out-button'));
    await fireEvent.press(screen.getByTestId('security-sign-out-confirm'));
    expect(signOutMock).toHaveBeenCalledTimes(1);
  });

  it('renders Outpost Drive devices with Drive icon/label, confirms active Drive remote wipe, supports bulk lock sign-out, and confirms locked-device Remote wipe', async () => {
    let devices: SignedInDevice[] = [
      makeDevice({
        id: 'oaf_current_phone',
        kind: 'mobile',
        status: 'active',
        name: 'Pixel 9',
        platform: 'android',
        is_current: true,
      }),
      makeDevice({
        id: 'oaf_drive_active',
        kind: 'drive',
        status: 'active',
        name: 'Arch ThinkPad',
        platform: 'linux',
        app_version: '0.1.0',
        client_ip: '203.0.113.55',
      }),
      makeDevice({
        id: 'oaf_drive_keep',
        kind: 'drive',
        status: 'active',
        name: 'Studio MacBook',
        platform: 'macos',
        app_version: '0.1.2',
        client_ip: '',
      }),
      makeDevice({
        id: 'ses_other_browser',
        kind: 'browser',
        status: 'active',
        name: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0 Safari/537.36',
        platform: '',
        client_ip: '',
      }),
    ];

    const revokedIds: string[] = [];
    const wipedIds: string[] = [];
    let bulkSignOutCalls = 0;

    const mockApiClient = {
      GET: jest.fn(async (path: string) => {
        if (path === '/api/v1/me/devices') {
          return {
            data: { items: devices, has_more: false, next_cursor: null },
            response: new Response(null, { status: 200 }),
          };
        }
        return { response: new Response(null, { status: 404 }) };
      }),
      DELETE: jest.fn(async (_path: string, opts?: { params?: { path?: { id?: string } } }) => {
        const id = opts?.params?.path?.id;
        if (id) {
          revokedIds.push(id);
          devices = devices.filter((d) => d.id !== id);
        }
        return { response: new Response(null, { status: 204 }) };
      }),
      POST: jest.fn(async (path: string, opts?: { params?: { path?: { id?: string } } }) => {
        if (path === '/api/v1/me/devices/sign-out-others') {
          bulkSignOutCalls += 1;
          devices = devices.flatMap((d) => {
            if (d.id === 'oaf_current_phone') return [d];
            if (d.kind === 'drive') return [{ ...d, status: 'locked' as const, client_ip: '' }];
            return [];
          });
          return { response: new Response(null, { status: 204 }) };
        }
        if (path === '/api/v1/me/devices/{id}/wipe') {
          const id = opts?.params?.path?.id;
          if (id) {
            wipedIds.push(id);
            devices = devices.filter((d) => d.id !== id);
          }
          return { response: new Response(null, { status: 204 }) };
        }
        return { response: new Response(null, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    const authSession: AuthSessionProvider = {
      state: {
        status: 'signed_in',
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_current_phone',
        userId: 'usr_1',
        isAdmin: false,
        protocolStatus: 'compatible',
        capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH, MOBILE_CAPABILITIES.DRIVE_OAUTH],
      },
      getAccessToken: async () => 'tok_1',
      refreshSession: async () => ({
        status: 'ok',
        accessToken: 'tok_2',
        accessExpiresAt: new Date(Date.now() + 900_000).toISOString(),
      }),
      signOut: async () => undefined,
    };

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <SecurityScreen
            authSession={authSession}
            apiClient={mockApiClient}
            openWebBrowser={async () => undefined}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('security-device-icon-drive-oaf_drive_active')).toBeTruthy();
      expect(screen.getByTestId('security-device-icon-drive-oaf_drive_keep')).toBeTruthy();
    });

    expect(screen.getByText('Arch ThinkPad')).toBeTruthy();
    expect(screen.getByText('Outpost Drive · Linux · v0.1.0 · 203.0.113.55')).toBeTruthy();
    expect(screen.getByText('Studio MacBook')).toBeTruthy();
    expect(screen.getByText('Outpost Drive · macOS · v0.1.2')).toBeTruthy();

    // Active Drive single-device Sign out asks for confirmation before triggering terminal wipe.
    await fireEvent.press(screen.getByTestId('security-device-revoke-oaf_drive_active'));
    expect(revokedIds).toEqual([]);
    expect(screen.getByTestId('security-device-action-confirm-oaf_drive_active')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('security-device-action-confirm-cancel-oaf_drive_active'));
    expect(screen.queryByTestId('security-device-action-confirm-oaf_drive_active')).toBeNull();
    expect(revokedIds).toEqual([]);

    await fireEvent.press(screen.getByTestId('security-device-revoke-oaf_drive_active'));
    await fireEvent.press(screen.getByTestId('security-device-action-confirm-submit-oaf_drive_active'));
    await waitFor(() => {
      expect(revokedIds).toEqual(['oaf_drive_active']);
      expect(screen.queryByTestId('security-device-oaf_drive_active')).toBeNull();
    });

    // Bulk Sign out of other devices confirms lock behavior and transitions remaining Drive device to locked.
    await fireEvent.press(screen.getByTestId('security-sign-out-others-button'));
    expect(bulkSignOutCalls).toBe(0);
    expect(screen.getByTestId('security-sign-out-others-confirm-card')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('security-sign-out-others-confirm'));

    await waitFor(() => {
      expect(bulkSignOutCalls).toBe(1);
      expect(screen.queryByTestId('security-device-ses_other_browser')).toBeNull();
      expect(screen.getByTestId('security-device-locked-badge-oaf_drive_keep')).toBeTruthy();
    });

    expect(screen.getByText('Locked — pending re-sign-in')).toBeTruthy();
    expect(screen.queryByTestId('security-sign-out-others-button')).toBeNull();
    expect(screen.queryByTestId('security-device-revoke-oaf_drive_keep')).toBeNull();
    expect(screen.getByTestId('security-device-wipe-oaf_drive_keep')).toBeTruthy();

    // Locked Drive Remote wipe requires confirmation and calls POST /api/v1/me/devices/{id}/wipe.
    await fireEvent.press(screen.getByTestId('security-device-wipe-oaf_drive_keep'));
    expect(wipedIds).toEqual([]);
    expect(screen.getByTestId('security-device-action-confirm-oaf_drive_keep')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('security-device-action-confirm-cancel-oaf_drive_keep'));
    expect(wipedIds).toEqual([]);

    await fireEvent.press(screen.getByTestId('security-device-wipe-oaf_drive_keep'));
    await fireEvent.press(screen.getByTestId('security-device-action-confirm-submit-oaf_drive_keep'));
    await waitFor(() => {
      expect(wipedIds).toEqual(['oaf_drive_keep']);
      expect(screen.queryByTestId('security-device-oaf_drive_keep')).toBeNull();
    });
  });

  it('gates bulk Sign out of other devices on drive_oauth capability, reloads stale rows on 404, and renders Drive rows on tablet flat surface', async () => {
    let devices: SignedInDevice[] = [
      makeDevice({
        id: 'oaf_current_tablet',
        kind: 'mobile',
        status: 'active',
        name: 'iPad Pro',
        platform: 'ipados',
        is_current: true,
      }),
      makeDevice({
        id: 'oaf_drive_stale',
        kind: 'drive',
        status: 'locked',
        name: 'Workstation with a Very Long Hostname That Should Wrap Cleanly',
        platform: 'linux',
        app_version: '0.1.0',
        client_ip: '',
      }),
      makeDevice({
        id: 'ses_other_web',
        kind: 'browser',
        status: 'active',
        name: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0 Safari/537.36',
        platform: '',
        client_ip: '',
      }),
    ];

    let getCount = 0;
    const mockApiClient = {
      GET: jest.fn(async (path: string) => {
        if (path === '/api/v1/me/devices') {
          getCount += 1;
          return {
            data: { items: devices, has_more: false, next_cursor: null },
            response: new Response(null, { status: 200 }),
          };
        }
        return { response: new Response(null, { status: 404 }) };
      }),
      POST: jest.fn(async (path: string) => {
        if (path === '/api/v1/me/devices/{id}/wipe') {
          // Simulate device already re-signed in elsewhere: server returns 404 and list updates.
          devices = devices.map((d) =>
            d.id === 'oaf_drive_stale' ? { ...d, status: 'active' as const } : d,
          );
          return { response: new Response(null, { status: 404 }) };
        }
        return { response: new Response(null, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    // Older server (e.g. v1.0.4) lacks drive_oauth capability.
    const olderServerAuthSession: AuthSessionProvider = {
      state: {
        status: 'signed_in',
        instanceUrl: 'https://outpost.example.test',
        familyId: 'oaf_current_tablet',
        userId: 'usr_1',
        isAdmin: false,
        protocolStatus: 'compatible',
        capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH, MOBILE_CAPABILITIES.UNIFIED_DEVICES],
      },
      getAccessToken: async () => 'tok_1',
      refreshSession: async () => ({
        status: 'ok',
        accessToken: 'tok_2',
        accessExpiresAt: new Date(Date.now() + 900_000).toISOString(),
      }),
      signOut: async () => undefined,
    };

    const tabletMetrics = {
      frame: { x: 0, y: 0, width: 1024, height: 768 },
      insets: { top: 20, right: 0, bottom: 20, left: 0 },
    };

    const dimensionsSpy = jest.spyOn(ReactNative, 'useWindowDimensions').mockReturnValue({
      width: 1024,
      height: 768,
      scale: 2,
      fontScale: 1,
    });
    try {
      await render(
        <SafeAreaProvider initialMetrics={tabletMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="dark">
            <SecurityScreen
              authSession={olderServerAuthSession}
              apiClient={mockApiClient}
              openWebBrowser={async () => undefined}
            />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId('security-device-icon-drive-oaf_drive_stale')).toBeTruthy();
        expect(screen.getByTestId('security-device-locked-badge-oaf_drive_stale')).toBeTruthy();
        expect(screen.getByTestId('security-device-icon-tablet-oaf_current_tablet')).toBeTruthy();
      });

      // Older server replaces bulk sign-out with the ADR-0037 capability gate notice.
      expect(screen.queryByTestId('security-sign-out-others-button')).toBeNull();
      const gateNotice = screen.getByTestId('security-sign-out-others-unsupported-note');
      expect(gateNotice).toHaveTextContent(/Needs Outpost server 1\.1\.0 or later/);

      // Stale 404 on Remote wipe reloads devices and replaces the stale locked row with the active row.
      const callsBeforeWipe = getCount;
      await fireEvent.press(screen.getByTestId('security-device-wipe-oaf_drive_stale'));
      await fireEvent.press(screen.getByTestId('security-device-action-confirm-submit-oaf_drive_stale'));

      await waitFor(() => {
        expect(getCount).toBeGreaterThan(callsBeforeWipe);
        expect(screen.queryByTestId('security-device-locked-badge-oaf_drive_stale')).toBeNull();
        expect(screen.getByTestId('security-device-revoke-oaf_drive_stale')).toBeTruthy();
      });
    } finally {
      dimensionsSpy.mockRestore();
    }
  });

  describe('Allow optional external lookups', () => {
    interface FakePrefsServer {
      readonly apiClient: OutpostApiClient;
      readonly patches: { body: unknown; ifMatch: string | undefined }[];
      setServerValue(enabled: boolean, etag: string): void;
    }

    function createPrefsServer(options: {
      readonly capabilities: readonly string[];
      readonly adminAllowed: boolean;
      readonly userEnabled: boolean;
    }): FakePrefsServer {
      let prefs = { external_lookups_enabled: options.userEnabled, etag: '"prefs-1"' };
      const patches: { body: unknown; ifMatch: string | undefined }[] = [];
      const ok = (data: unknown) => ({ data, response: new Response(null, { status: 200 }) });
      const apiClient = {
        GET: jest.fn(async (path: string) => {
          if (path === '/api/v1/me/capabilities') {
            return ok({
              capabilities: options.capabilities,
              features: { external_lookups: options.adminAllowed },
              limits: {},
              drive: {},
            });
          }
          if (path === '/api/v1/me/preferences') {
            return ok({ ...prefs });
          }
          if (path === '/api/v1/me/devices') {
            return ok({ items: [], has_more: false, next_cursor: null });
          }
          return { response: new Response(null, { status: 404 }) };
        }),
        PATCH: jest.fn(
          async (
            _path: string,
            init: { body: { external_lookups_enabled: boolean }; params?: { header?: { 'If-Match'?: string } } },
          ) => {
            const ifMatch = init.params?.header?.['If-Match'];
            patches.push({ body: init.body, ifMatch });
            if (ifMatch !== prefs.etag) {
              return { response: new Response(null, { status: 412 }) };
            }
            prefs = {
              external_lookups_enabled: init.body.external_lookups_enabled,
              etag: `"prefs-${patches.length + 1}"`,
            };
            return ok({ ...prefs });
          },
        ),
      } as unknown as OutpostApiClient;
      return {
        apiClient,
        patches,
        setServerValue(enabled, etag) {
          prefs = { external_lookups_enabled: enabled, etag };
        },
      };
    }

    async function renderWithQueries(apiClient: OutpostApiClient) {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      await render(
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <SecurityScreen apiClient={apiClient} openWebBrowser={async () => undefined} />
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>,
      );
      return queryClient;
    }

    const switchProps = () => screen.getByTestId('security-external-lookups-switch').props;

    it('turns off with one tap and syncs the choice to the server', async () => {
      const server = createPrefsServer({
        capabilities: [MOBILE_CAPABILITIES.EXTERNAL_LOOKUPS_PREFERENCE],
        adminAllowed: true,
        userEnabled: true,
      });
      const queryClient = await renderWithQueries(server.apiClient);
      try {
        await waitFor(() => {
          expect(switchProps().value).toBe(true);
          expect(switchProps().disabled).toBe(false);
        });

        await act(async () => {
          fireEvent(screen.getByTestId('security-external-lookups-switch'), 'valueChange', false);
        });

        await waitFor(() => {
          expect(server.patches).toEqual([
            { body: { external_lookups_enabled: false }, ifMatch: '"prefs-1"' },
          ]);
          expect(switchProps().value).toBe(false);
          expect(switchProps().disabled).toBe(false);
        });
        expect(
          queryClient.getQueryData<{ external_lookups_enabled: boolean }>(['me', 'preferences'])
            ?.external_lookups_enabled,
        ).toBe(false);
      } finally {
        queryClient.clear();
      }
    });

    it('retries once with the fresh ETag when another device changed preferences first', async () => {
      const server = createPrefsServer({
        capabilities: [MOBILE_CAPABILITIES.EXTERNAL_LOOKUPS_PREFERENCE],
        adminAllowed: true,
        userEnabled: false,
      });
      const queryClient = await renderWithQueries(server.apiClient);
      try {
        await waitFor(() => expect(switchProps().disabled).toBe(false));
        // Another device saved a different preference since this screen loaded.
        server.setServerValue(false, '"prefs-other-device"');

        await act(async () => {
          fireEvent(screen.getByTestId('security-external-lookups-switch'), 'valueChange', true);
        });

        await waitFor(() => expect(switchProps().value).toBe(true));
        expect(server.patches.map((patch) => patch.ifMatch)).toEqual([
          '"prefs-1"',
          '"prefs-other-device"',
        ]);
        expect(screen.queryByTestId('security-external-lookups-error')).toBeNull();
      } finally {
        queryClient.clear();
      }
    });

    it('shows off and locked when the Admin turned lookups off, whatever the User chose', async () => {
      const server = createPrefsServer({
        capabilities: [MOBILE_CAPABILITIES.EXTERNAL_LOOKUPS_PREFERENCE],
        adminAllowed: false,
        userEnabled: true,
      });
      const queryClient = await renderWithQueries(server.apiClient);
      try {
        await screen.findByTestId('security-external-lookups-admin-note');
        expect(switchProps().value).toBe(false);
        expect(switchProps().disabled).toBe(true);
        expect(server.patches).toEqual([]);
      } finally {
        queryClient.clear();
      }
    });

    it('replaces the switch with the server version it needs when an older server has no such setting', async () => {
      const server = createPrefsServer({
        capabilities: ['mobile_oauth'],
        adminAllowed: true,
        userEnabled: true,
      });
      const queryClient = await renderWithQueries(server.apiClient);
      try {
        const note = await screen.findByTestId('security-external-lookups-unsupported-note');
        expect(note).toHaveTextContent(/^Needs Outpost server .+ or later/);
        expect(screen.queryByTestId('security-external-lookups-switch')).toBeNull();
      } finally {
        queryClient.clear();
      }
    });
  });

  describe('App Lock (#1239)', () => {
    let tempDir: string;

    beforeEach(async () => {
      tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-security-applock-'));
    });

    afterEach(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    it('verifies biometrics/passcode before enabling, persists timeout via SwipeDismissSheet, shows Files-app disclosure, and mirrors appLockEnabled to SharedMetadataStorage', async () => {
      const durable = await openDurableDatabase({
        dbPath: path.join(tempDir, 'durable.db'),
        driver: createNodeSqliteDriver(),
      });
      try {
        const deviceSettings = createDeviceSettingsStore({ durableStore: durable });
        const authBridge = createMemoryAuthStoreBridge();
        const authCalls: { promptMessage: string; disableDeviceFallback: boolean }[] = [];
        let nextAuthResult: LocalAuthAttemptResult = { success: false, error: 'user_cancel' };

        const appLock = createAppLockController({
          authenticator: {
            getEnrolledLevel: async () => 2,
            authenticate: async (opts) => {
              authCalls.push({
                promptMessage: opts.promptMessage,
                disableDeviceFallback: opts.disableDeviceFallback,
              });
              return nextAuthResult;
            },
          },
          sharedMetadataMirror: {
            readEnabled: async () => (await authBridge.getSharedAppLock!()).appLockEnabled,
            writeEnabled: async (enabled) => {
              await authBridge.setSharedAppLock!({
                appLockEnabled: enabled,
                updatedAt: '2026-12-22T00:00:00.000Z',
              });
            },
          },
          isSignedIn: () => true,
        });
        await appLock.hydrateFromSettings(deviceSettings);

        await render(
          <SafeAreaProvider initialMetrics={initialMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode="light">
              <SecurityScreen
                apiClient={null}
                appLock={appLock}
                deviceSettings={deviceSettings}
                openWebBrowser={async () => undefined}
              />
            </ThemeProvider>
          </SafeAreaProvider>,
        );

        // Off by default with exact one-line Files-app disclosure.
        expect(screen.getByTestId('security-app-lock-switch').props.value).toBe(false);
        expect(screen.getByTestId('security-app-lock-disclosure')).toHaveTextContent(
          APP_LOCK_FILES_DISCLOSURE,
        );

        // Toggle ON while verification cancels -> stays OFF and shows InlineNoticeBanner.
        await act(async () => {
          fireEvent(screen.getByTestId('security-app-lock-switch'), 'valueChange', true);
        });
        await waitFor(() => {
          expect(authCalls).toHaveLength(1);
          expect(authCalls[0]?.disableDeviceFallback).toBe(false);
          expect(screen.getByTestId('security-app-lock-switch').props.value).toBe(false);
          expect(screen.getByTestId('security-app-lock-notice')).toBeTruthy();
        });
        expect((await authBridge.getSharedAppLock!()).appLockEnabled).toBe(false);

        // Toggle ON with successful verification -> enables, mirrors SharedMetadataStorage, shows timeout picker.
        nextAuthResult = { success: true };
        await act(async () => {
          fireEvent(screen.getByTestId('security-app-lock-switch'), 'valueChange', true);
        });
        await waitFor(() => {
          expect(screen.getByTestId('security-app-lock-switch').props.value).toBe(true);
          expect(screen.getByTestId('security-app-lock-timeout-row')).toBeTruthy();
        });
        expect(screen.queryByTestId('security-app-lock-notice')).toBeNull();
        expect(await deviceSettings.getBoolean('security.app_lock_enabled', false)).toBe(true);
        expect((await authBridge.getSharedAppLock!()).appLockEnabled).toBe(true);

        // Open Lock timeout SwipeDismissSheet and pick "5 minutes".
        await act(async () => {
          fireEvent.press(screen.getByTestId('security-app-lock-timeout-row'));
        });
        await waitFor(() => {
          expect(screen.getByTestId('security-app-lock-timeout-sheet')).toBeTruthy();
          expect(screen.getByTestId('security-app-lock-timeout-option-0')).toBeTruthy();
          expect(screen.getByTestId('security-app-lock-timeout-option-60')).toBeTruthy();
          expect(screen.getByTestId('security-app-lock-timeout-option-300')).toBeTruthy();
          expect(screen.getByTestId('security-app-lock-timeout-option-900')).toBeTruthy();
        });

        await act(async () => {
          fireEvent.press(screen.getByTestId('security-app-lock-timeout-option-300'));
        });
        await waitFor(() => {
          expect(screen.getByTestId('security-app-lock-timeout-value')).toHaveTextContent(
            '5 minutes',
          );
        });
        expect(await deviceSettings.getNumber('security.app_lock_timeout_seconds', 0)).toBe(300);

        // Toggle OFF -> disables and clears SharedMetadataStorage mirror.
        await act(async () => {
          fireEvent(screen.getByTestId('security-app-lock-switch'), 'valueChange', false);
        });
        await waitFor(() => {
          expect(screen.getByTestId('security-app-lock-switch').props.value).toBe(false);
        });
        expect(await deviceSettings.getBoolean('security.app_lock_enabled', true)).toBe(false);
        expect((await authBridge.getSharedAppLock!()).appLockEnabled).toBe(false);

        // Regression (#1250): Switch track & thumb use explicit high-contrast colors in Light & Dark modes.
        const lightSwitch = screen.getByTestId('security-app-lock-switch');
        expect(lightSwitch.props.tintColor ?? lightSwitch.props.trackColor?.false).toBe('#94a3b8');
        expect(lightSwitch.props.thumbTintColor ?? lightSwitch.props.thumbColor).toBe('#ffffff');
      } finally {
        await durable.close();
      }
    });
  });
});
