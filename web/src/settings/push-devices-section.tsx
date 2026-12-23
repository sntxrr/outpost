/*
 * User Settings -> Notifications: Unified "Devices signed up for notifications"
 * section backed by GET /api/v1/push/devices, supporting browsers, iPhones,
 * iPads, and Android phones with per-device mobile push toggles and removal.
 */
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { BellOff, ChevronDown, ChevronUp, Monitor, Smartphone, Tablet } from 'lucide-react';
import { useId, useState } from 'react';
import { ActionError, useAction } from '../account/controls';
import { RelativeTime } from '../components/ui/relative-time';
import { showToast } from '../components/ui/toast';
import {
  pushDevicesQueryKey,
  pushSubscriptionsQueryKey,
  removePushDevice,
  updateMobilePushDevice,
  type PushDevicesResponse,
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
}

export interface PushDevicesSectionProps {
  userID: string;
  webPushEnabled: boolean;
  mobilePushEnabled?: boolean;
  mobilePushRevoked?: boolean;
  canSignUpCurrentBrowser: boolean;
  signingUpCurrentBrowser?: boolean;
  onSignUpCurrentBrowser?: () => Promise<void>;
  /** Unified devices from GET /api/v1/push/devices. */
  devices: PushDeviceItem[];
  isPending?: boolean;
  error?: Error | null;
  /** Optional custom toggle handler (defaults to PATCH /api/v1/push/mobile/devices/{id}). */
  onToggleMobileDevice?: (device: PushDeviceItem, enabled: boolean) => Promise<void>;
  /** Optional custom remove handler (defaults to DELETE /api/v1/push/mobile/devices/{id} or /subscriptions/{id}). */
  onRemoveDevice?: (device: PushDeviceItem) => Promise<void>;
}

/** Maximum number of non-current devices shown before the "Show all" toggle. */
export const VISIBLE_OTHER_DEVICES_LIMIT = 5;

function parseEpochMs(raw: string | null | undefined): number {
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function activityEpochMs(device: PushDeviceItem): number {
  return Math.max(
    parseEpochMs(device.last_push_at),
    parseEpochMs(device.last_seen_at),
    parseEpochMs(device.created_at),
  );
}

function createdEpochMs(device: PushDeviceItem): number {
  return parseEpochMs(device.created_at);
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
  hasOverflow: boolean;
} {
  const sorted = sortPushDevices(items);
  const current = sorted.filter((item) => item.current);
  const others = sorted.filter((item) => !item.current);
  const hasOverflow = others.length > otherLimit;
  if (showAll) {
    return { sorted, visible: sorted, hiddenCount: 0, hasOverflow };
  }
  const visible = [...current, ...others.slice(0, otherLimit)];
  return {
    sorted,
    visible,
    hiddenCount: Math.max(0, sorted.length - visible.length),
    hasOverflow,
  };
}

/** Human-readable platform tag matching browsers, iPhones, iPads, and Android phones. */
export function formatPushDevicePlatform(
  device: Pick<PushDeviceItem, 'kind' | 'device_label'>,
): string {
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

export type PushDeviceAttentionPillKind =
  | 'pending'
  | 'needs_reregister'
  | 'system_alerts_off'
  | 'paused';

export type PushDeviceAttentionPillTone = 'warn' | 'err' | 'muted';

export interface PushDeviceAttentionPill {
  kind: PushDeviceAttentionPillKind;
  label: string;
  tone: PushDeviceAttentionPillTone;
}

/**
 * Returns every independent attention pill for a mobile device so `Paused`
 * never masks `Pending`, `Needs re-register`, or `System alerts off`.
 */
export function getPushDeviceAttentionPills(
  device: Pick<PushDeviceItem, 'kind' | 'enabled' | 'registration_state' | 'os_notifications_enabled'>,
  effectiveEnabled = device.enabled,
): PushDeviceAttentionPill[] {
  if (!isMobileDevice(device)) return [];
  const pills: PushDeviceAttentionPill[] = [];
  if (device.registration_state === 'pending') {
    pills.push({ kind: 'pending', label: 'Pending', tone: 'warn' });
  }
  if (device.registration_state === 'needs_reregister') {
    pills.push({ kind: 'needs_reregister', label: 'Needs re-register', tone: 'err' });
  }
  if (device.os_notifications_enabled === false) {
    pills.push({ kind: 'system_alerts_off', label: 'System alerts off', tone: 'warn' });
  }
  if (!effectiveEnabled) {
    pills.push({ kind: 'paused', label: 'Paused', tone: 'muted' });
  }
  return pills;
}

interface MobileStatusNote {
  text: string;
  tone: 'warn' | 'muted';
  showBellOff: boolean;
}

function mobileStatusNote(
  device: PushDeviceItem,
  effectiveEnabled = device.enabled,
): MobileStatusNote | null {
  if (!isMobileDevice(device)) return null;
  if (device.registration_state === 'needs_reregister') {
    return { text: 'Reconnects next time app opens', tone: 'muted', showBellOff: false };
  }
  if (device.os_notifications_enabled === false) {
    return {
      text: 'System notifications turned off on device',
      tone: 'warn',
      showBellOff: true,
    };
  }
  if (device.registration_state === 'pending') {
    return { text: 'Finishing push setup…', tone: 'muted', showBellOff: false };
  }
  if (!effectiveEnabled) {
    return { text: 'Notifications paused', tone: 'muted', showBellOff: false };
  }
  return null;
}

/**
 * Toggles mobile push delivery for one registered mobile device via
 * PATCH /api/v1/push/mobile/devices/{id} and synchronizes the push devices cache.
 */
export async function toggleMobilePushDevice(
  queryClient: QueryClient,
  userID: string,
  device: Pick<PushDeviceItem, 'id'>,
  enabled: boolean,
) {
  const devicesKey = pushDevicesQueryKey(userID);
  try {
    const updated = await updateMobilePushDevice(device.id, { enabled });
    queryClient.setQueryData<PushDevicesResponse>(devicesKey, (prev) =>
      prev
        ? {
            ...prev,
            items: prev.items.map((item) =>
              item.id === device.id
                ? {
                    ...item,
                    enabled: updated.enabled,
                    os_notifications_enabled: updated.os_notifications_enabled,
                    device_label: updated.device_label,
                    timezone: updated.timezone,
                    last_seen_at: updated.last_seen_at,
                    last_push_at: updated.last_push_at,
                    registration_state: updated.registration_state,
                  }
                : item,
            ),
          }
        : prev,
    );
    await queryClient.invalidateQueries({ queryKey: devicesKey });
    return updated;
  } catch (err) {
    void queryClient.invalidateQueries({ queryKey: devicesKey });
    throw err;
  }
}

/**
 * Removes a browser subscription or registered mobile device via the live API
 * and synchronizes both push-device and browser-subscription query caches.
 */
export async function deletePushDevice(
  queryClient: QueryClient,
  userID: string,
  device: Pick<PushDeviceItem, 'id' | 'kind' | 'current'>,
): Promise<void> {
  const devicesKey = pushDevicesQueryKey(userID);
  const subsKey = pushSubscriptionsQueryKey(userID);
  try {
    await removePushDevice(device);
    queryClient.setQueryData<PushDevicesResponse>(devicesKey, (prev) =>
      prev ? { ...prev, items: prev.items.filter((item) => item.id !== device.id) } : prev,
    );
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: devicesKey }),
      ...(device.kind === 'browser'
        ? [queryClient.invalidateQueries({ queryKey: subsKey })]
        : []),
    ]);
  } catch (err) {
    void queryClient.invalidateQueries({ queryKey: devicesKey });
    if (device.kind === 'browser') {
      void queryClient.invalidateQueries({ queryKey: subsKey });
    }
    throw err;
  }
}

export function PushDevicesSection({
  userID,
  webPushEnabled,
  mobilePushEnabled = false,
  mobilePushRevoked = false,
  canSignUpCurrentBrowser,
  signingUpCurrentBrowser = false,
  onSignUpCurrentBrowser,
  devices,
  isPending = false,
  error = null,
  onToggleMobileDevice,
  onRemoveDevice,
}: PushDevicesSectionProps) {
  const queryClient = useQueryClient();
  const action = useAction();
  const listID = useId();
  const [showAll, setShowAll] = useState(false);
  const [pendingDeviceID, setPendingDeviceID] = useState<string | null>(null);
  const [actionTargetID, setActionTargetID] = useState<string | null>(null);
  const [draftEnabledByID, setDraftEnabledByID] = useState<Record<string, boolean>>({});

  const { sorted, visible, hasOverflow } = partitionPushDevices(devices, showAll);
  const anyPushEnabled = webPushEnabled || (mobilePushEnabled && !mobilePushRevoked);

  if (!anyPushEnabled && sorted.length === 0 && !error) return null;

  const hasRowScopedError = Boolean(
    action.error && actionTargetID && visible.some((item) => item.id === actionTargetID),
  );

  const handleToggleMobile = (device: PushDeviceItem, nextEnabled: boolean) => {
    setActionTargetID(device.id);
    setPendingDeviceID(device.id);
    setDraftEnabledByID((prev) => ({ ...prev, [device.id]: nextEnabled }));
    void action.run(async () => {
      try {
        if (onToggleMobileDevice) {
          await onToggleMobileDevice(device, nextEnabled);
        } else {
          await toggleMobilePushDevice(queryClient, userID, device, nextEnabled);
        }
        showToast({
          message: nextEnabled
            ? `Notifications turned on for ${device.device_label}`
            : `Notifications paused on ${device.device_label}`,
        });
      } finally {
        setPendingDeviceID(null);
        setDraftEnabledByID((prev) => {
          const next = { ...prev };
          delete next[device.id];
          return next;
        });
      }
    });
  };

  const handleRemove = (device: PushDeviceItem) => {
    setActionTargetID(device.id);
    setPendingDeviceID(device.id);
    void action.run(async () => {
      try {
        if (onRemoveDevice) {
          await onRemoveDevice(device);
        } else {
          await deletePushDevice(queryClient, userID, device);
        }
        showToast({ message: device.kind === 'browser' ? 'Browser removed' : 'Device removed' });
      } finally {
        setPendingDeviceID(null);
      }
    });
  };

  const handleSignUpBrowser = () => {
    if (!onSignUpCurrentBrowser) return;
    setActionTargetID(null);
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
          : mobilePushRevoked
            ? 'Background push notifications are currently unavailable on this server. You can still remove signed-up devices below.'
            : 'Background push notifications are currently turned off by your administrator. You can still remove signed-up devices below.'}
      </p>

      {error && <p role="alert">Could not load signed-up devices.</p>}
      {!hasRowScopedError && <ActionError error={action.error} />}

      {!isPending && !error && sorted.length === 0 && (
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
            const effectiveEnabled = draftEnabledByID[device.id] ?? device.enabled;
            const attentionPills = getPushDeviceAttentionPills(device, effectiveEnabled);
            const statusNote = mobileStatusNote(device, effectiveEnabled);
            const rowBusy = action.pending && pendingDeviceID === device.id;
            const rowError = actionTargetID === device.id ? action.error : null;

            return (
              <li
                key={device.id}
                className="account-row push-device-row"
                data-testid="push-device-row"
                data-device-id={device.id}
                data-kind={device.kind}
                data-current={device.current || undefined}
                data-paused={mobile && !effectiveEnabled ? 'true' : undefined}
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
                      {attentionPills.map((pill) => (
                        <span
                          key={pill.kind}
                          className="push-device-pill"
                          data-pill={pill.kind}
                          data-tone={pill.tone}
                          data-testid="push-device-pill"
                        >
                          {pill.label}
                        </span>
                      ))}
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
                        data-tone={statusNote.tone}
                        data-testid="push-device-status"
                      >
                        {statusNote.showBellOff && <BellOff size={13} aria-hidden="true" />}
                        <span>{statusNote.text}</span>
                      </p>
                    )}
                    {rowError && <ActionError error={rowError} />}
                  </div>
                </div>

                <div className="push-device-actions">
                  {mobile && (
                    <label className="push-device-switch-wrap">
                      <input
                        type="checkbox"
                        role="switch"
                        className="ui-switch"
                        checked={effectiveEnabled}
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

      {hasOverflow && (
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
    </section>
  );
}
