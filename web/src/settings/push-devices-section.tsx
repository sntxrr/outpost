/*
 * User Settings -> Notifications: Unified "Devices signed up for notifications"
 * section supporting browsers, iPhones/iPads, and Android phones.
 *
 * Screen-first prototype built on the real component and route so #1181 can
 * wire GET /api/v1/push/devices, PATCH /api/v1/push/mobile/devices/{id}, and
 * DELETE /api/v1/push/mobile/devices/{id} without rewriting the UI.
 */
import { useQueryClient } from '@tanstack/react-query';
import { BellOff, ChevronDown, ChevronUp, Monitor, Smartphone, Tablet } from 'lucide-react';
import { useId, useState } from 'react';
import { ActionError, useAction } from '../account/controls';
import { apiClient } from '../api/client';
import { checkResponse } from '../api/result';
import type { components } from '../api/schema';
import { RelativeTime } from '../components/ui/relative-time';
import { showToast } from '../components/ui/toast';
import {
  pushSubscriptionsQueryKey,
  unsubscribeCurrentBrowser,
} from '../notifications/web-push';

export type PushDeviceKind = 'browser' | 'ios' | 'android';
export type PushDeviceRegistrationState = 'pending' | 'active' | 'needs_reregister';

export interface PushDeviceItem {
  id: string;
  kind: PushDeviceKind;
  device_label: string;
  current: boolean;
  enabled: boolean;
  registration_state?: PushDeviceRegistrationState;
  os_notifications_enabled?: boolean;
  created_at: string;
  last_seen_at?: string | null;
  last_push_at?: string | null;
  /** Internal marker distinguishing real browser subscriptions from prototype fixtures. */
  isPrototypePlaceholder?: boolean;
}

export interface PushDevicesSectionProps {
  userID: string;
  webPushEnabled: boolean;
  mobilePushEnabled?: boolean;
  mobilePushRevoked?: boolean;
  canSignUpCurrentBrowser: boolean;
  signingUpCurrentBrowser?: boolean;
  onSignUpCurrentBrowser?: () => Promise<void>;
  /** Existing browser Web Push subscriptions from GET /api/v1/push/subscriptions. */
  browserSubscriptions?: components['schemas']['Subscription'][];
  /** Unified devices from GET /api/v1/push/devices once wired by #1181. */
  devices?: PushDeviceItem[];
  isPending?: boolean;
  error?: Error | null;
  /** Live toggle handler for mobile devices once wired by #1181. */
  onToggleMobileDevice?: (device: PushDeviceItem, enabled: boolean) => Promise<void>;
  /** Live remove handler once wired by #1181. */
  onRemoveDevice?: (device: PushDeviceItem) => Promise<void>;
}

/** Maximum number of non-current devices shown before the "Show all" toggle. */
export const VISIBLE_OTHER_DEVICES_LIMIT = 5;

/** Converts an existing browser PushSubscription record into the unified device shape. */
export function browserSubscriptionToPushDevice(
  sub: components['schemas']['Subscription'],
): PushDeviceItem {
  return {
    id: sub.id,
    kind: 'browser',
    device_label: sub.device_label,
    current: Boolean(sub.current),
    enabled: true,
    created_at: sub.created_at,
    last_seen_at: sub.last_used_at ?? null,
    last_push_at: sub.last_used_at ?? null,
  };
}

function activityEpochMs(device: PushDeviceItem): number {
  const raw = device.last_push_at || device.last_seen_at || device.created_at;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function createdEpochMs(device: PushDeviceItem): number {
  const parsed = Date.parse(device.created_at);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Pins "This device" first, then orders all other devices by most recently
 * active (last push -> last seen -> added) descending, with deterministic
 * tie-breakers.
 */
export function sortPushDevices(items: readonly PushDeviceItem[]): PushDeviceItem[] {
  return [...items].sort((a, b) => {
    if (a.current !== b.current) return a.current ? -1 : 1;
    const activityDiff = activityEpochMs(b) - activityEpochMs(a);
    if (activityDiff !== 0) return activityDiff;
    const createdDiff = createdEpochMs(b) - createdEpochMs(a);
    if (createdDiff !== 0) return createdDiff;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Partitions sorted devices into the initial visible slice ("This device"
 * pinned first + 5 most recently active other devices) and any hidden overflow.
 */
export function partitionPushDevices(
  items: readonly PushDeviceItem[],
  showAll: boolean,
  otherLimit = VISIBLE_OTHER_DEVICES_LIMIT,
): {
  sorted: PushDeviceItem[];
  visible: PushDeviceItem[];
  hiddenCount: number;
} {
  const sorted = sortPushDevices(items);
  if (showAll) {
    return { sorted, visible: sorted, hiddenCount: 0 };
  }
  const current = sorted.filter((item) => item.current);
  const others = sorted.filter((item) => !item.current);
  const visible = [...current, ...others.slice(0, otherLimit)];
  return {
    sorted,
    visible,
    hiddenCount: Math.max(0, sorted.length - visible.length),
  };
}

/** Human-readable platform tag matching browsers, iPhones, iPads, and Android phones. */
export function formatPushDevicePlatform(device: Pick<PushDeviceItem, 'kind' | 'device_label'>): string {
  if (device.kind === 'browser') return 'Browser';
  if (device.kind === 'android') return 'Android';
  if (/\bipad\b/i.test(device.device_label)) return 'iPad';
  if (/\biphone\b/i.test(device.device_label)) return 'iPhone';
  return 'iOS';
}

function isMobileDevice(device: Pick<PushDeviceItem, 'kind'>): boolean {
  return device.kind === 'ios' || device.kind === 'android';
}

function deviceIconFor(device: Pick<PushDeviceItem, 'kind' | 'device_label'>) {
  if (device.kind === 'browser') return Monitor;
  if (device.kind === 'ios' && /\bipad\b/i.test(device.device_label)) return Tablet;
  return Smartphone;
}

function mobileStatusNote(device: PushDeviceItem): string | null {
  if (!isMobileDevice(device)) return null;
  if (!device.enabled) return 'Paused on this device';
  if (device.os_notifications_enabled === false) return 'System notifications turned off on device';
  if (device.registration_state === 'pending') return 'Finishing push setup…';
  if (device.registration_state === 'needs_reregister') return 'Reconnects next time app opens';
  return null;
}

type PrototypeDataset = 'sample' | 'sample_with_current' | 'empty';

function buildPrototypeDevices(includeCurrentBrowser: boolean): PushDeviceItem[] {
  const now = Date.now();
  const min = 60_000;
  const hour = 60 * min;
  const day = 24 * hour;
  const items: PushDeviceItem[] = [
    {
      id: 'proto-ios-iphone',
      kind: 'ios',
      device_label: 'Maya’s iPhone 16 Pro',
      current: false,
      enabled: true,
      registration_state: 'active',
      os_notifications_enabled: true,
      created_at: new Date(now - 28 * day).toISOString(),
      last_seen_at: new Date(now - 4 * min).toISOString(),
      last_push_at: new Date(now - 4 * min).toISOString(),
      isPrototypePlaceholder: true,
    },
    {
      id: 'proto-android-pixel',
      kind: 'android',
      device_label: 'Pixel 9 Pro',
      current: false,
      enabled: true,
      registration_state: 'active',
      os_notifications_enabled: true,
      created_at: new Date(now - 19 * day).toISOString(),
      last_seen_at: new Date(now - 42 * min).toISOString(),
      last_push_at: new Date(now - 42 * min).toISOString(),
      isPrototypePlaceholder: true,
    },
    {
      id: 'proto-ios-ipad',
      kind: 'ios',
      device_label: 'iPad Air',
      current: false,
      enabled: false,
      registration_state: 'active',
      os_notifications_enabled: true,
      created_at: new Date(now - 45 * day).toISOString(),
      last_seen_at: new Date(now - 3 * hour).toISOString(),
      last_push_at: new Date(now - 6 * hour).toISOString(),
      isPrototypePlaceholder: true,
    },
    {
      id: 'proto-browser-work',
      kind: 'browser',
      device_label: 'Chrome on macOS (Work)',
      current: false,
      enabled: true,
      created_at: new Date(now - 35 * day).toISOString(),
      last_seen_at: new Date(now - 9 * hour).toISOString(),
      last_push_at: new Date(now - 9 * hour).toISOString(),
      isPrototypePlaceholder: true,
    },
    {
      id: 'proto-android-galaxy',
      kind: 'android',
      device_label: 'Galaxy S24',
      current: false,
      enabled: true,
      registration_state: 'active',
      os_notifications_enabled: false,
      created_at: new Date(now - 52 * day).toISOString(),
      last_seen_at: new Date(now - 2 * day).toISOString(),
      last_push_at: new Date(now - 3 * day).toISOString(),
      isPrototypePlaceholder: true,
    },
    {
      id: 'proto-browser-home',
      kind: 'browser',
      device_label: 'Brave on Linux',
      current: false,
      enabled: true,
      created_at: new Date(now - 61 * day).toISOString(),
      last_seen_at: new Date(now - 5 * day).toISOString(),
      last_push_at: new Date(now - 5 * day).toISOString(),
      isPrototypePlaceholder: true,
    },
  ];

  if (includeCurrentBrowser) {
    items.unshift({
      id: 'proto-browser-current',
      kind: 'browser',
      device_label: 'Chrome on macOS',
      current: true,
      enabled: true,
      created_at: new Date(now - 12 * day).toISOString(),
      last_seen_at: new Date(now - 2 * min).toISOString(),
      last_push_at: new Date(now - 15 * min).toISOString(),
      isPrototypePlaceholder: true,
    });
  }

  return items;
}

export function PushDevicesSection({
  userID,
  webPushEnabled,
  mobilePushEnabled = true,
  mobilePushRevoked = false,
  canSignUpCurrentBrowser,
  signingUpCurrentBrowser = false,
  onSignUpCurrentBrowser,
  browserSubscriptions = [],
  devices: controlledDevices,
  isPending = false,
  error = null,
  onToggleMobileDevice,
  onRemoveDevice,
}: PushDevicesSectionProps) {
  const queryClient = useQueryClient();
  const action = useAction();
  const listID = useId();
  const [showAll, setShowAll] = useState(false);

  const isPrototype = controlledDevices === undefined;
  const [prototypeDataset, setPrototypeDataset] = useState<PrototypeDataset>('sample');
  const [prototypePlaceholders, setPrototypePlaceholders] = useState<PushDeviceItem[]>(() =>
    buildPrototypeDevices(false),
  );
  const [pendingDeviceID, setPendingDeviceID] = useState<string | null>(null);

  const realBrowserDevices = browserSubscriptions.map(browserSubscriptionToPushDevice);
  const hasRealCurrent = realBrowserDevices.some((item) => item.current);

  const effectiveDevices: PushDeviceItem[] = isPrototype
    ? prototypeDataset === 'empty'
      ? []
      : [
          ...realBrowserDevices,
          ...prototypePlaceholders.filter((item) => !(hasRealCurrent && item.current)),
        ]
    : controlledDevices;

  const { sorted, visible, hiddenCount } = partitionPushDevices(effectiveDevices, showAll);
  const anyPushEnabled = webPushEnabled || (mobilePushEnabled && !mobilePushRevoked);

  if (!anyPushEnabled && sorted.length === 0 && !isPrototype) return null;

  const switchPrototypeDataset = (next: PrototypeDataset) => {
    setPrototypeDataset(next);
    setShowAll(false);
    if (next === 'sample') setPrototypePlaceholders(buildPrototypeDevices(false));
    if (next === 'sample_with_current') setPrototypePlaceholders(buildPrototypeDevices(true));
  };

  const handleToggleMobile = (device: PushDeviceItem, nextEnabled: boolean) => {
    setPendingDeviceID(device.id);
    void action.run(async () => {
      try {
        if (onToggleMobileDevice && !device.isPrototypePlaceholder) {
          await onToggleMobileDevice(device, nextEnabled);
        } else {
          setPrototypePlaceholders((prev) =>
            prev.map((item) => (item.id === device.id ? { ...item, enabled: nextEnabled } : item)),
          );
        }
        showToast({
          message: nextEnabled
            ? `Notifications turned on for ${device.device_label}`
            : `Notifications paused on ${device.device_label}`,
        });
      } finally {
        setPendingDeviceID(null);
      }
    });
  };

  const handleRemove = (device: PushDeviceItem) => {
    setPendingDeviceID(device.id);
    void action.run(async () => {
      try {
        if (device.isPrototypePlaceholder) {
          setPrototypePlaceholders((prev) => prev.filter((item) => item.id !== device.id));
          showToast({ message: 'Device removed' });
          return;
        }
        if (onRemoveDevice) {
          await onRemoveDevice(device);
        } else if (device.kind === 'browser') {
          checkResponse(
            await apiClient.DELETE('/api/v1/push/subscriptions/{id}', {
              params: { path: { id: device.id } },
            }),
          );
          if (device.current) {
            await unsubscribeCurrentBrowser().catch(() => undefined);
          }
          await queryClient.invalidateQueries({ queryKey: pushSubscriptionsQueryKey(userID) });
        }
        showToast({ message: device.kind === 'browser' ? 'Browser removed' : 'Device removed' });
      } finally {
        setPendingDeviceID(null);
      }
    });
  };

  const handleSignUpBrowser = () => {
    if (!onSignUpCurrentBrowser) return;
    void action.run(async () => {
      await onSignUpCurrentBrowser();
    });
  };

  return (
    <section
      id="push-devices"
      className="settings-group notification-settings push-devices-section"
      aria-labelledby="push-devices-title"
      data-testid="push-devices-section"
    >
      <div className="settings-group-header">
        <h2 id="push-devices-title">Devices signed up for notifications</h2>
        {canSignUpCurrentBrowser && onSignUpCurrentBrowser && (
          <button
            type="button"
            className="secondary-button"
            disabled={action.pending || signingUpCurrentBrowser}
            onClick={handleSignUpBrowser}
          >
            Sign up this browser
          </button>
        )}
      </div>

      <p className="muted">
        {anyPushEnabled
          ? 'Browsers, iPhones, iPads, and Android phones signed up for background notifications. Signing out removes a device automatically; inactive devices are pruned after 90 days.'
          : 'Background push notifications are currently turned off by your administrator. You can still remove signed-up devices below.'}
      </p>

      {error && <p role="alert">Could not load signed-up devices.</p>}
      <ActionError error={action.error} />

      {!isPending && sorted.length === 0 && (
        <p className="muted" data-testid="push-devices-empty">
          No devices are signed up yet. Turn on a notification switch above to sign this browser up, or sign in on the Outpost mobile app.
        </p>
      )}

      {visible.length > 0 && (
        <ul id={listID} className="account-list push-devices-list" data-testid="push-devices-list">
          {visible.map((device) => {
            const DeviceIcon = deviceIconFor(device);
            const platformLabel = formatPushDevicePlatform(device);
            const mobile = isMobileDevice(device);
            const statusNote = mobileStatusNote(device);
            const rowBusy = action.pending && pendingDeviceID === device.id;

            return (
              <li
                key={device.id}
                className="account-row push-device-row"
                data-testid="push-device-row"
                data-kind={device.kind}
                data-current={device.current || undefined}
                data-paused={mobile && !device.enabled ? 'true' : undefined}
              >
                <div className="push-device-info">
                  <span className="push-device-icon" data-kind={device.kind} aria-hidden="true">
                    <DeviceIcon size={16} />
                  </span>
                  <div className="push-device-text">
                    <div className="push-device-title">
                      <strong>{device.device_label}</strong>
                      <span
                        className="push-device-kind"
                        data-kind={device.kind}
                        data-testid="push-device-kind"
                      >
                        {platformLabel}
                      </span>
                      {device.current && (
                        <span className="push-device-current" data-testid="push-device-current">
                          This device
                        </span>
                      )}
                    </div>
                    <p className="muted push-device-meta">
                      Added <RelativeTime value={device.created_at} midSentence />
                      {device.last_push_at && (
                        <>
                          {' '}
                          · Last push <RelativeTime value={device.last_push_at} midSentence />
                        </>
                      )}
                    </p>
                    {statusNote && (
                      <p
                        className="push-device-status"
                        data-tone={device.os_notifications_enabled === false ? 'warn' : 'muted'}
                        data-testid="push-device-status"
                      >
                        {device.os_notifications_enabled === false && (
                          <BellOff size={13} aria-hidden="true" />
                        )}
                        <span>{statusNote}</span>
                      </p>
                    )}
                  </div>
                </div>

                <div className="push-device-actions">
                  {mobile && (
                    <label className="push-device-switch-wrap">
                      <input
                        type="checkbox"
                        role="switch"
                        className="ui-switch"
                        checked={device.enabled}
                        disabled={action.pending}
                        aria-busy={rowBusy || undefined}
                        aria-label={`Notifications on ${device.device_label}`}
                        data-testid="push-device-mobile-switch"
                        onChange={(event) => handleToggleMobile(device, event.currentTarget.checked)}
                      />
                    </label>
                  )}
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={action.pending}
                    aria-label={`Remove ${device.device_label}`}
                    data-testid="push-device-remove-button"
                    onClick={() => handleRemove(device)}
                  >
                    Remove
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {(hiddenCount > 0 || (showAll && sorted.length > VISIBLE_OTHER_DEVICES_LIMIT)) && (
        <div className="push-devices-footer">
          <button
            type="button"
            className="secondary-button push-devices-toggle"
            aria-expanded={showAll}
            aria-controls={listID}
            data-testid="push-devices-show-all"
            onClick={() => setShowAll((prev) => !prev)}
          >
            {showAll ? (
              <>
                <ChevronUp size={15} aria-hidden="true" />
                Show fewer
              </>
            ) : (
              <>
                <ChevronDown size={15} aria-hidden="true" />
                Show all ({sorted.length})
              </>
            )}
          </button>
        </div>
      )}

      {isPrototype && (
        <details className="push-devices-preview" data-testid="push-devices-prototype-preview">
          <summary>Prototype preview: switch device list</summary>
          <div
            className="push-devices-preview-buttons"
            role="group"
            aria-label="Preview notification device datasets"
          >
            {(
              [
                ['sample', 'Unified sample devices'],
                ['sample_with_current', 'With “This device” pinned'],
                ['empty', 'Empty state'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className="secondary-button push-devices-preview-button"
                aria-pressed={prototypeDataset === key}
                onClick={() => switchPrototypeDataset(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </details>
      )}
    </section>
  );
}
