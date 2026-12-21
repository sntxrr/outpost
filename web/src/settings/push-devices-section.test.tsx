import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  formatPushDevicePlatform,
  partitionPushDevices,
  PushDevicesSection,
  sortPushDevices,
  type PushDeviceItem,
  type PushDevicesSectionProps,
} from './push-devices-section';

vi.mock('../components/ui/relative-time', () => ({
  RelativeTime: ({ value }: { value: string | number | Date }) => (
    <time dateTime={String(value)}>{String(value)}</time>
  ),
}));

function makeDevice(overrides: Partial<PushDeviceItem> & Pick<PushDeviceItem, 'id' | 'kind' | 'device_label'>): PushDeviceItem {
  const defaultActivity = overrides.last_push_at ?? '2026-12-20T10:00:00.000Z';
  return {
    current: false,
    enabled: true,
    created_at: '2026-12-01T10:00:00.000Z',
    last_seen_at: defaultActivity,
    last_push_at: '2026-12-20T10:00:00.000Z',
    ...overrides,
  };
}

function renderDevicesSection(props: Partial<PushDevicesSectionProps>): string {
  const client = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <PushDevicesSection
        userID="user-1"
        webPushEnabled={true}
        mobilePushEnabled={true}
        canSignUpCurrentBrowser={false}
        devices={[]}
        {...props}
      />
    </QueryClientProvider>,
  );
}

describe('PushDevicesSection sorting, partitioning, and formatting', () => {
  it('pins This device first and orders remaining devices by the latest of last_push_at, last_seen_at, and created_at', () => {
    const items: PushDeviceItem[] = [
      makeDevice({ id: 'old', kind: 'android', device_label: 'Old Pixel', last_push_at: '2026-12-10T00:00:00.000Z', last_seen_at: '2026-12-10T00:00:00.000Z' }),
      makeDevice({ id: 'pushed-yesterday', kind: 'ios', device_label: 'iPhone 16', last_push_at: '2026-12-19T18:00:00.000Z', last_seen_at: '2026-12-19T18:00:00.000Z' }),
      makeDevice({ id: 'opened-today', kind: 'android', device_label: 'Pixel 9', last_push_at: '2026-12-12T00:00:00.000Z', last_seen_at: '2026-12-20T18:00:00.000Z' }),
      makeDevice({
        id: 'current-browser',
        kind: 'browser',
        device_label: 'Chrome on macOS',
        current: true,
        last_push_at: '2026-12-01T00:00:00.000Z',
        last_seen_at: '2026-12-01T00:00:00.000Z',
      }),
      makeDevice({ id: 'mid', kind: 'ios', device_label: 'iPad Air', last_push_at: null, last_seen_at: '2026-12-18T00:00:00.000Z' }),
    ];

    expect(sortPushDevices(items).map((d) => d.id)).toEqual([
      'current-browser',
      'opened-today',
      'pushed-yesterday',
      'mid',
      'old',
    ]);
  });

  it('shows This device plus 5 most recently active other devices before Show all', () => {
    const items: PushDeviceItem[] = [
      makeDevice({ id: 'curr', kind: 'browser', device_label: 'This Chrome', current: true, last_push_at: '2026-12-01T00:00:00.000Z' }),
      ...Array.from({ length: 7 }, (_, i) =>
        makeDevice({
          id: `dev-${i + 1}`,
          kind: i % 2 === 0 ? 'ios' : 'android',
          device_label: `Device ${i + 1}`,
          last_push_at: `2026-12-${String(10 + i).padStart(2, '0')}T12:00:00.000Z`,
        }),
      ),
    ];

    const collapsed = partitionPushDevices(items, false);
    expect(collapsed.visible).toHaveLength(6); // This device + 5 others
    expect(collapsed.visible[0]?.id).toBe('curr');
    expect(collapsed.visible[1]?.id).toBe('dev-7');
    expect(collapsed.visible[5]?.id).toBe('dev-3');
    expect(collapsed.hiddenCount).toBe(2);

    const expanded = partitionPushDevices(items, true);
    expect(expanded.visible).toHaveLength(8);
    expect(expanded.hiddenCount).toBe(0);
  });

  it('formats platform labels for browsers, iPhones, iPads, generic iOS, and Android', () => {
    expect(formatPushDevicePlatform({ kind: 'browser', device_label: 'Chrome on Linux' })).toBe('Browser');
    expect(formatPushDevicePlatform({ kind: 'ios', device_label: 'Maya’s iPhone 16 Pro' })).toBe('iPhone');
    expect(formatPushDevicePlatform({ kind: 'ios', device_label: 'iPad Air' })).toBe('iPad');
    expect(formatPushDevicePlatform({ kind: 'ios', device_label: 'Work Mobile' })).toBe('iOS');
    expect(formatPushDevicePlatform({ kind: 'android', device_label: 'Pixel 9' })).toBe('Android');
  });

  it('reports hasOverflow as false when This device plus exactly 5 other devices exist', () => {
    const items: PushDeviceItem[] = [
      makeDevice({ id: 'curr', kind: 'browser', device_label: 'This Chrome', current: true }),
      ...Array.from({ length: 5 }, (_, i) =>
        makeDevice({
          id: `dev-${i + 1}`,
          kind: 'ios',
          device_label: `Device ${i + 1}`,
        }),
      ),
    ];

    expect(partitionPushDevices(items, false).hasOverflow).toBe(false);
    expect(partitionPushDevices(items, true).hasOverflow).toBe(false);
  });
});

describe('PushDevicesSection rendering', () => {
  it('renders browsers, iPhones, iPads, and Android phones with This device pinned, mobile-only switches, timestamps, and Remove actions', () => {
    const devices: PushDeviceItem[] = [
      makeDevice({
        id: 'b-current',
        kind: 'browser',
        device_label: 'Chrome on macOS',
        current: true,
      }),
      makeDevice({
        id: 'ios-1',
        kind: 'ios',
        device_label: 'Maya’s iPhone 16 Pro',
        enabled: true,
        registration_state: 'active',
        os_notifications_enabled: true,
      }),
      makeDevice({
        id: 'ios-2',
        kind: 'ios',
        device_label: 'iPad Air',
        enabled: false,
        registration_state: 'active',
        os_notifications_enabled: true,
      }),
      makeDevice({
        id: 'and-1',
        kind: 'android',
        device_label: 'Pixel 9',
        enabled: true,
        registration_state: 'active',
        os_notifications_enabled: false,
      }),
    ];

    const html = renderDevicesSection({ devices });

    expect(html).toContain('data-testid="push-devices-section"');
    expect(html).toContain('Devices signed up for notifications');
    expect(html).toContain('This device');
    expect(html).toContain('Browser');
    expect(html).toContain('iPhone');
    expect(html).toContain('iPad');
    expect(html).toContain('Android');
    expect(html).toContain('Notifications paused');
    expect(html).toContain('System notifications turned off on device');
    expect(html).toContain('Added ');
    expect(html).toContain('Last push ');

    // Per-device on/off switch renders only for the 3 mobile devices, not the browser.
    const switchMatches = html.match(/data-testid="push-device-mobile-switch"/g) ?? [];
    expect(switchMatches).toHaveLength(3);

    // Every device row has an accessible Remove button.
    expect(html).toContain('aria-label="Remove Chrome on macOS"');
    expect(html).toContain('aria-label="Remove Maya’s iPhone 16 Pro"');
    expect(html).toContain('aria-label="Remove iPad Air"');
    expect(html).toContain('aria-label="Remove Pixel 9"');
    expect(html).not.toContain('data-testid="push-devices-show-all"');
  });

  it('renders Show all toggle when more than 5 non-current devices exist', () => {
    const devices: PushDeviceItem[] = [
      makeDevice({ id: 'curr', kind: 'browser', device_label: 'Current Browser', current: true }),
      ...Array.from({ length: 6 }, (_, i) =>
        makeDevice({
          id: `m-${i + 1}`,
          kind: 'android',
          device_label: `Android Phone ${i + 1}`,
          last_push_at: `2026-12-${String(10 + i).padStart(2, '0')}T12:00:00.000Z`,
        }),
      ),
    ];

    const html = renderDevicesSection({ devices });
    const rowMatches = html.match(/data-testid="push-device-row"/g) ?? [];
    expect(rowMatches).toHaveLength(6); // This device + 5 most recently active
    expect(html).toContain('data-testid="push-devices-show-all"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('Show all (7)');
  });

  it('renders empty state cleanly when no devices are signed up', () => {
    const html = renderDevicesSection({ devices: [], canSignUpCurrentBrowser: true, onSignUpCurrentBrowser: async () => {} });
    expect(html).toContain('data-testid="push-devices-empty"');
    expect(html).toContain('No devices are signed up yet');
    expect(html).toContain('Sign up this browser');
    expect(html).not.toContain('data-testid="push-devices-list"');
  });
});
