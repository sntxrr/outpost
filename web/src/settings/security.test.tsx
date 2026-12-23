import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { components } from '../api/schema';
import { StepUpProvider } from '../account/step-up';
import { activityLabel } from './activity';
import {
  devicesQueryKey,
  deviceSignOutConfirmDescription,
  MobilePairingDialog,
  REMOTE_WIPE_DRIVE_DESCRIPTION,
  SIGN_OUT_OTHER_DEVICES_DESCRIPTION,
  SignedInDevices,
} from './security';

vi.mock('../components/ui/dialog', () => ({
  Dialog: ({ title, testID, children }: { title: string; testID: string; children: React.ReactNode }) => (
    <div role="dialog" data-testid={testID} aria-label={title}>
      <h2>{title}</h2>
      {children}
    </div>
  ),
}));

const testUser = {
  id: 'usr_1',
  email: 'admin@example.test',
  display_name: 'Admin',
  is_admin: true,
  totp_enabled: false,
} as components['schemas']['UserProfileResponse'];

function renderPairingDialog(nowMs: number, expiresAt: string): string {
  const client = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <StepUpProvider user={testUser}>
        <MobilePairingDialog
          userID={testUser.id}
          initialPairing={{
            version: 1,
            instance_url: 'https://outpost.example.test',
            code: 'pair-code-store-links-test',
            expires_at: expiresAt,
          }}
          initialDeadlineMs={Date.parse(expiresAt)}
          close={() => {}}
          finalFocus={{ current: null }}
          now={() => nowMs}
        />
      </StepUpProvider>
    </QueryClientProvider>,
  );
}

describe('MobilePairingDialog store links', () => {
  it('renders App Store and Google Play download links beside the active pairing QR code', () => {
    const baseMs = Date.UTC(2026, 11, 20, 12, 0, 0);
    const html = renderPairingDialog(baseMs, new Date(baseMs + 120_000).toISOString());

    expect(html).toContain('data-testid="mobile-pairing-qr"');
    expect(html).toContain('data-testid="mobile-pairing-stores"');
    expect(html).toContain('data-testid="mobile-pairing-app-store"');
    expect(html).toContain('href="https://apps.apple.com/app/id6850414235"');
    expect(html).toContain('App Store');
    expect(html).toContain('data-testid="mobile-pairing-google-play"');
    expect(html).toContain('href="https://play.google.com/store/apps/details?id=com.tumbleweedlabs.outpost"');
    expect(html).toContain('Google Play');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it('keeps App Store and Google Play download links available when the pairing code expires', () => {
    const baseMs = Date.UTC(2026, 11, 20, 12, 5, 0);
    const html = renderPairingDialog(baseMs, new Date(baseMs - 60_000).toISOString());

    expect(html).toContain('data-testid="mobile-pairing-expired"');
    expect(html).toContain('href="https://apps.apple.com/app/id6850414235"');
    expect(html).toContain('href="https://play.google.com/store/apps/details?id=com.tumbleweedlabs.outpost"');
  });
});

type Device = components['schemas']['DeviceResponse'];

function makeDevice(overrides: Partial<Device>): Device {
  return {
    id: 'oaf_drive_1',
    kind: 'drive',
    status: 'active',
    name: 'Arch ThinkPad',
    platform: 'linux',
    app_version: '0.1.0',
    client_ip: '203.0.113.55',
    created_at: '2026-12-22T18:00:00Z',
    last_seen_at: '2026-12-22T19:00:00Z',
    idle_expires_at: null,
    absolute_expires_at: null,
    is_current: false,
    ...overrides,
  };
}

function renderSignedInDevices(items: Device[]): string {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(devicesQueryKey(testUser.id), {
    pages: [{ items, has_more: false, next_cursor: null }],
    pageParams: [undefined],
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <StepUpProvider user={testUser}>
        <SignedInDevices userID={testUser.id} />
      </StepUpProvider>
    </QueryClientProvider>,
  );
}

describe('SignedInDevices Outpost Drive support', () => {
  it('renders active and locked Outpost Drive rows with Drive kind badge, platform, version, IP, status, and Remote wipe action', () => {
    const html = renderSignedInDevices([
      makeDevice({
        id: 'ses_browser_1',
        kind: 'browser',
        status: 'active',
        name: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        platform: '',
        app_version: undefined,
        client_ip: '::1',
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
        id: 'oaf_drive_locked',
        kind: 'drive',
        status: 'locked',
        name: 'Travel Laptop',
        platform: 'macos',
        app_version: '0.1.2',
        client_ip: '',
      }),
    ]);

    expect(html).toContain('Sign out of other devices');
    expect(html).toContain('data-kind="drive"');
    expect(html).toContain('data-status="active"');
    expect(html).toContain('data-status="locked"');
    expect(html).toContain('Outpost Drive');
    expect(html).toContain('Arch ThinkPad');
    expect(html).toContain('Linux · v0.1.0 · Last active');
    expect(html).toContain('203.0.113.55');
    expect(html).toContain('Travel Laptop');
    expect(html).toContain('Locked — pending re-sign-in');
    expect(html).toContain('macOS · v0.1.2 · Last active');
    expect(html).toContain('Remote wipe');
  });

  it('hides Sign out of other devices when only the current device and locked Drive devices remain', () => {
    const html = renderSignedInDevices([
      makeDevice({
        id: 'ses_browser_1',
        kind: 'browser',
        status: 'active',
        name: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        platform: '',
        app_version: undefined,
        client_ip: '::1',
        is_current: true,
      }),
      makeDevice({
        id: 'oaf_drive_locked',
        kind: 'drive',
        status: 'locked',
        name: 'Travel Laptop',
        platform: 'linux',
        app_version: '0.1.0',
        client_ip: '',
      }),
    ]);

    expect(html).not.toContain('Sign out of other devices');
    expect(html).toContain('Locked — pending re-sign-in');
    expect(html).toContain('Remote wipe');
  });

  it('uses explicit remote-wipe and lock confirmation copy and labels auth.drive_device_wipe_queued', () => {
    const activeDriveCopy = deviceSignOutConfirmDescription({ kind: 'drive', is_current: false });
    expect(activeDriveCopy).toMatch(/next time this computer connects/i);
    expect(activeDriveCopy).toMatch(/unmount/i);
    expect(activeDriveCopy).toMatch(/wipe|erase/i);
    expect(activeDriveCopy).toContain('Pending Changes');
    expect(activeDriveCopy).toMatch(/unresolved conflicts/i);
    expect(activeDriveCopy).toMatch(/cannot be undone/i);

    expect(SIGN_OUT_OTHER_DEVICES_DESCRIPTION).toMatch(/browsers and mobile/i);
    expect(SIGN_OUT_OTHER_DEVICES_DESCRIPTION).toMatch(/Outpost Drive/i);
    expect(SIGN_OUT_OTHER_DEVICES_DESCRIPTION).toMatch(/lock/i);
    expect(SIGN_OUT_OTHER_DEVICES_DESCRIPTION).toContain('Pending Changes');

    expect(REMOTE_WIPE_DRIVE_DESCRIPTION).toMatch(/90 days/i);
    expect(REMOTE_WIPE_DRIVE_DESCRIPTION).toMatch(/Outpost Drive/i);
    expect(REMOTE_WIPE_DRIVE_DESCRIPTION).toMatch(/erase|wipe/i);
    expect(REMOTE_WIPE_DRIVE_DESCRIPTION).toContain('Pending Changes');
    expect(REMOTE_WIPE_DRIVE_DESCRIPTION).toMatch(/unresolved conflicts/i);
    expect(REMOTE_WIPE_DRIVE_DESCRIPTION).toMatch(/cannot be undone/i);

    expect(activityLabel('auth.drive_device_wipe_queued')).toBe(
      'Queued a remote wipe for an Outpost Drive device',
    );
  });
});
