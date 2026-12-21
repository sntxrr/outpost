import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { apiClient } from '../api/client';
import { useCapabilities } from '../api/queries';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { getBrowserTimeZone } from '../lib/date-time';
import { deviceName } from '../settings/devices';

export type PushSubscriptionItem = components['schemas']['Subscription'];
export type PushDevice = components['schemas']['PushDevice'];
export type PushDevicesResponse = components['schemas']['PushDevicesResponse'];
export type MobilePushDevicePatch = components['schemas']['PatchMobilePushDeviceInputBody'];
export type WebPushPillar = 'mail' | 'calendar';
export const NOTIFICATION_ICON_URL = '/icon-192.png';

// Server-side triggers (#544 for mail, #545 for calendar reminders) flip these
// on once they ship. Until a pillar's server trigger is active, open tabs keep
// showing in-tab desktop notifications so Users never lose notifications.
const serverPushTriggers: Record<WebPushPillar, boolean> = {
  mail: true,
  calendar: true,
};

const openNotificationTargets = new Map<string, number>();

interface TrackedTabNotification {
  notification: Notification;
  userID?: string;
  shownAt: number;
}

const trackedTabNotifications = new Map<string, Set<TrackedTabNotification>>();

/** Builds the service worker notification tag matching `/api/v1/push/notifications/{id}` for a Mail message. */
export function mailNotificationTag(messageID: string | null | undefined): string | null {
  const id = messageID?.trim();
  return id ? `outpost-mail-${id}` : null;
}

/** Builds the service worker notification tag matching `/api/v1/push/notifications/{id}` for a Mail Follow-up Reminder. */
export function mailFollowUpNotificationTag(followUpID: string | null | undefined): string | null {
  const id = followUpID?.trim();
  return id ? `outpost-mail-followup-${id}` : null;
}

/** Builds the service worker notification tag matching `/api/v1/push/notifications/{id}` for a Task. */
export function taskNotificationTag(taskID: string | null | undefined): string | null {
  const id = taskID?.trim();
  return id ? `outpost-task-${id}` : null;
}

/** Builds the open-target key for a Calendar event (scoped to an occurrence when recurring). */
export function calendarNotificationTarget(eventID: string | null | undefined, occurrence?: string | null): string | null {
  const id = eventID?.trim();
  if (!id) return null;
  const occ = occurrence?.trim();
  return occ ? `calendar:${id}:${occ}` : id;
}

/** Builds the service worker notification tag matching `/api/v1/push/notifications/{id}` for a Calendar event. */
export function calendarNotificationTag(eventID: string | null | undefined, occurrence?: string | null): string | null {
  const id = eventID?.trim();
  if (!id) return null;
  const occ = occurrence?.trim();
  return occ ? `outpost-calendar-${id}-${occ}` : `outpost-calendar-${id}`;
}

export type ParsedOSNotificationTag =
  | { kind: 'mail'; id: string }
  | { kind: 'mail_followup'; id: string }
  | { kind: 'calendar'; eventID: string; occurrence?: string }
  | { kind: 'task'; id: string };

const MAIL_TAG_RE = /^outpost-mail-(msg_[0-9a-z-]+)$/i;
const MAIL_FOLLOWUP_TAG_RE = /^outpost-mail-followup-(mfu_[0-9a-z-]+)$/i;
const TASK_TAG_RE = /^outpost-task-(tsk_[0-9a-z-]+)$/i;
const CALENDAR_UUID_TAG_RE = /^outpost-calendar-(evt_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-(.+))?$/i;
const CALENDAR_SIMPLE_TAG_RE = /^outpost-calendar-(evt_[^-]+)(?:-(.+))?$/i;

/** Parses a known Outpost OS notification tag into its resource kind and identifier. */
export function parseOSNotificationTag(tag: string | null | undefined): ParsedOSNotificationTag | null {
  const trimmed = tag?.trim() ?? '';
  if (!trimmed) return null;
  const mailMatch = MAIL_TAG_RE.exec(trimmed);
  if (mailMatch?.[1]) return { kind: 'mail', id: mailMatch[1] };
  const followupMatch = MAIL_FOLLOWUP_TAG_RE.exec(trimmed);
  if (followupMatch?.[1]) return { kind: 'mail_followup', id: followupMatch[1] };
  const taskMatch = TASK_TAG_RE.exec(trimmed);
  if (taskMatch?.[1]) return { kind: 'task', id: taskMatch[1] };
  const calUUIDMatch = CALENDAR_UUID_TAG_RE.exec(trimmed);
  if (calUUIDMatch?.[1]) {
    return calUUIDMatch[2]
      ? { kind: 'calendar', eventID: calUUIDMatch[1], occurrence: calUUIDMatch[2] }
      : { kind: 'calendar', eventID: calUUIDMatch[1] };
  }
  const calSimpleMatch = CALENDAR_SIMPLE_TAG_RE.exec(trimmed);
  if (calSimpleMatch?.[1]) {
    return calSimpleMatch[2]
      ? { kind: 'calendar', eventID: calSimpleMatch[1], occurrence: calSimpleMatch[2] }
      : { kind: 'calendar', eventID: calSimpleMatch[1] };
  }
  return null;
}

/** Tracks an in-tab Web Notification under its tag so cross-device dismiss/resolve can close it. */
export function trackTabNotification(
  tag: string | null | undefined,
  notification: Notification,
  userID?: string,
): () => void {
  const key = tag?.trim();
  if (!key) return () => {};
  let bucket = trackedTabNotifications.get(key);
  if (!bucket) {
    bucket = new Set();
    trackedTabNotifications.set(key, bucket);
  }
  const entry: TrackedTabNotification = { notification, userID, shownAt: Date.now() };
  bucket.add(entry);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const current = trackedTabNotifications.get(key);
    if (!current) return;
    current.delete(entry);
    if (current.size === 0) trackedTabNotifications.delete(key);
  };
  const prevOnClose = notification.onclose;
  notification.onclose = function (event) {
    release();
    prevOnClose?.call(this, event);
  };
  return release;
}

/** Closes any active in-tab Web Notifications matching `tags` (scoped to `userID` when provided). */
export function closeTabNotifications(tags: Iterable<string | null | undefined>, userID?: string): void {
  for (const raw of tags) {
    const tag = raw?.trim();
    if (!tag) continue;
    const bucket = trackedTabNotifications.get(tag);
    if (!bucket) continue;
    for (const entry of [...bucket]) {
      if (userID && entry.userID && entry.userID !== userID) continue;
      bucket.delete(entry);
      try {
        entry.notification.close();
      } catch {
        // Ignore close errors on already-closed notifications.
      }
    }
    if (bucket.size === 0) trackedTabNotifications.delete(tag);
  }
}

/**
 * Best-effort closes any active service worker notifications matching `tags`.
 * Used when a focused Outpost tab shows or dismisses a live Calendar/Task
 * reminder toast or receives a cross-device dismissal/resolution so the User
 * never sees stale or duplicate OS notifications.
 */
export async function closeServiceWorkerNotifications(
  tags: Iterable<string | null | undefined>,
  userID?: string,
): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  const uniqueTags = new Set<string>();
  for (const tag of tags) {
    const trimmed = tag?.trim();
    if (trimmed) uniqueTags.add(trimmed);
  }
  if (uniqueTags.size === 0) return;
  try {
    const registration = await navigator.serviceWorker.getRegistration('/');
    if (!registration || typeof registration.getNotifications !== 'function') return;
    await Promise.all([...uniqueTags].map(async (tag) => {
      const notifications = await registration.getNotifications({ tag });
      for (const n of notifications) {
        const ownerID = readNotificationUserID(n);
        if (userID && ownerID && ownerID !== userID) continue;
        n.close();
      }
    }));
  } catch {
    // Ignore when service workers are blocked or unsupported.
  }
}

/** Closes both tracked in-tab notifications and service worker notifications matching `tags`. */
export async function closeNotificationsByTags(
  tags: Iterable<string | null | undefined>,
  userID?: string,
): Promise<void> {
  const list = [...tags].map((t) => t?.trim()).filter((t): t is string => Boolean(t));
  if (list.length === 0) return;
  closeTabNotifications(list, userID);
  await closeServiceWorkerNotifications(list, userID);
}

/** Lists all currently open notifications owned by the active Outpost service worker. */
export async function listActiveServiceWorkerNotifications(): Promise<Notification[]> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return [];
  try {
    const registration = await navigator.serviceWorker.getRegistration('/');
    if (!registration || typeof registration.getNotifications !== 'function') return [];
    return await registration.getNotifications();
  } catch {
    return [];
  }
}

export type OSSweepKind = 'mail' | 'calendar' | 'task';

export interface SweepStaleOSNotificationsOptions {
  userID: string;
  /** Maps dismissed `notification_tag` -> latest dismissal timestamp in epoch ms. */
  dismissedAtByTag: ReadonlyMap<string, number>;
  kinds?: readonly OSSweepKind[];
}

function readNotificationData(n: Notification): Record<string, unknown> | null {
  const raw = (n as { data?: unknown }).data;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function readNotificationUserID(n: Notification): string {
  const data = readNotificationData(n);
  return typeof data?.user_id === 'string' ? data.user_id.trim() : '';
}

function readNotificationShownAt(n: Notification, fallbackShownAt?: number): number | null {
  const data = readNotificationData(n);
  if (typeof data?.shown_at === 'number' && Number.isFinite(data.shown_at) && data.shown_at > 0) {
    return data.shown_at;
  }
  const ts = (n as { timestamp?: unknown }).timestamp;
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
    return ts;
  }
  if (typeof fallbackShownAt === 'number' && Number.isFinite(fallbackShownAt) && fallbackShownAt > 0) {
    return fallbackShownAt;
  }
  return null;
}

interface SweepCandidate {
  notification: Notification;
  tag: string;
  shownAt: number | null;
  tabEntry?: TrackedTabNotification;
}

/**
 * Inspects open service worker and in-tab OS notifications belonging to `userID`
 * and closes any that were dismissed AFTER being shown or whose underlying
 * Mail message, Calendar event, or Task is already resolved. Uses the
 * side-effect-free `/api/v1/push/notifications/{id}` endpoint (never fetching
 * IMAP bodies or touching blobs) and makes zero network calls when no OS
 * notifications are open.
 */
export async function sweepStaleOSNotifications({
  userID,
  dismissedAtByTag,
  kinds,
}: SweepStaleOSNotificationsOptions): Promise<void> {
  const swNotifications = await listActiveServiceWorkerNotifications();
  const byTag = new Map<string, SweepCandidate[]>();
  const add = (candidate: SweepCandidate) => {
    const bucket = byTag.get(candidate.tag);
    if (bucket) bucket.push(candidate);
    else byTag.set(candidate.tag, [candidate]);
  };

  for (const n of swNotifications) {
    const tag = n.tag?.trim();
    if (!tag) continue;
    const ownerID = readNotificationUserID(n);
    if (ownerID && ownerID !== userID) continue;
    add({ notification: n, tag, shownAt: readNotificationShownAt(n) });
  }
  for (const [tag, bucket] of trackedTabNotifications) {
    for (const entry of bucket) {
      if (entry.userID && entry.userID !== userID) continue;
      add({
        notification: entry.notification,
        tag,
        shownAt: readNotificationShownAt(entry.notification, entry.shownAt),
        tabEntry: entry,
      });
    }
  }
  if (byTag.size === 0) return;

  const closeCandidate = (c: SweepCandidate) => {
    try {
      c.notification.close();
    } catch {
      // Ignore close errors.
    }
    if (c.tabEntry) {
      const bucket = trackedTabNotifications.get(c.tag);
      if (bucket) {
        bucket.delete(c.tabEntry);
        if (bucket.size === 0) trackedTabNotifications.delete(c.tag);
      }
    }
  };

  // 1. Close OS notifications dismissed AFTER they were shown so an older
  //    dismissal row never silently hides a newer alarm or rescheduled task.
  for (const [tag, candidates] of [...byTag]) {
    const dismissedAt = dismissedAtByTag.get(tag);
    if (dismissedAt === undefined) continue;
    const remaining: SweepCandidate[] = [];
    for (const c of candidates) {
      if (c.shownAt === null || dismissedAt >= c.shownAt) {
        closeCandidate(c);
      } else {
        remaining.push(c);
      }
    }
    if (remaining.length === 0) byTag.delete(tag);
    else byTag.set(tag, remaining);
  }
  if (byTag.size === 0) return;

  const allowKind = (k: OSSweepKind) => !kinds || kinds.includes(k);
  const checks = new Map<string, { type: 'mail' | 'mail_followup' | 'calendar_reminder' | 'task_reminder'; id: string; occurrence?: string; tags: string[] }>();

  for (const tag of byTag.keys()) {
    const parsed = parseOSNotificationTag(tag);
    if (!parsed) continue;
    if (parsed.kind === 'mail' && allowKind('mail')) {
      const key = `mail:${parsed.id}`;
      const existing = checks.get(key);
      if (existing) existing.tags.push(tag);
      else checks.set(key, { type: 'mail', id: parsed.id, tags: [tag] });
    } else if (parsed.kind === 'mail_followup' && allowKind('mail')) {
      const key = `mail_followup:${parsed.id}`;
      const existing = checks.get(key);
      if (existing) existing.tags.push(tag);
      else checks.set(key, { type: 'mail_followup', id: parsed.id, tags: [tag] });
    } else if (parsed.kind === 'task' && allowKind('task')) {
      const key = `task_reminder:${parsed.id}`;
      const existing = checks.get(key);
      if (existing) existing.tags.push(tag);
      else checks.set(key, { type: 'task_reminder', id: parsed.id, tags: [tag] });
    } else if (parsed.kind === 'calendar' && allowKind('calendar')) {
      const key = `calendar_reminder:${parsed.eventID}:${parsed.occurrence ?? ''}`;
      const existing = checks.get(key);
      if (existing) existing.tags.push(tag);
      else checks.set(key, { type: 'calendar_reminder', id: parsed.eventID, occurrence: parsed.occurrence, tags: [tag] });
    }
  }

  const jobs: Promise<void>[] = [];
  for (const check of checks.values()) {
    jobs.push((async () => {
      try {
        const res = await apiClient.GET('/api/v1/push/notifications/{id}', {
          params: {
            path: { id: check.id },
            query: {
              type: check.type,
              ...(check.occurrence ? { occurrence: check.occurrence } : {}),
            },
          },
        });
        if (res.response.status === 404 || res.data?.resolved === true) {
          for (const tag of check.tags) {
            const candidates = byTag.get(tag);
            if (!candidates) continue;
            byTag.delete(tag);
            for (const c of candidates) closeCandidate(c);
          }
        }
      } catch {
        // Keep notification open on transient network failures.
      }
    })());
  }

  if (jobs.length > 0) {
    await Promise.allSettled(jobs);
  }
}

export function registerOpenNotificationTarget(id: string | null | undefined): () => void {
  if (!id) return () => {};
  openNotificationTargets.set(id, (openNotificationTargets.get(id) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (openNotificationTargets.get(id) ?? 1) - 1;
    if (next <= 0) openNotificationTargets.delete(id);
    else openNotificationTargets.set(id, next);
  };
}

export function isOpenNotificationTarget(...ids: Array<string | null | undefined>): boolean {
  return ids.some((id) => Boolean(id && (openNotificationTargets.get(id) ?? 0) > 0));
}

export function useReportOpenNotificationTarget(id: string | null | undefined) {
  useEffect(() => registerOpenNotificationTarget(id), [id]);
}

let openTargetResponderRefs = 0;

function onOpenTargetCheckMessage(event: MessageEvent) {
  const data = event.data as { type?: string; id?: string; target_id?: string; occurrence?: string } | null;
  if (data?.type !== 'outpost:check-open-target') return;
  const port = event.ports?.[0];
  if (!port) return;
  const occ = typeof data.occurrence === 'string' ? data.occurrence.trim() : '';
  const open = occ
    ? isOpenNotificationTarget(
      calendarNotificationTarget(data.id, occ),
      calendarNotificationTarget(data.target_id, occ),
    )
    : isOpenNotificationTarget(data.id, data.target_id);
  port.postMessage({ open });
}

/**
 * Answers service worker queries asking whether this tab is currently showing
 * a notification's target message, conversation, Calendar event, or visible
 * Calendar reminder toast. Ref-counted so multiple pillar hosts can mount it
 * safely without replying twice on the same MessagePort.
 */
export function useRespondOpenNotificationTargets() {
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    if (openTargetResponderRefs === 0) {
      navigator.serviceWorker.addEventListener('message', onOpenTargetCheckMessage);
      navigator.serviceWorker.startMessages?.();
    }
    openTargetResponderRefs++;
    return () => {
      openTargetResponderRefs = Math.max(0, openTargetResponderRefs - 1);
      if (openTargetResponderRefs === 0) {
        navigator.serviceWorker.removeEventListener('message', onOpenTargetCheckMessage);
      }
    };
  }, []);
}

export function pushSubscriptionsQueryKey(userID: string) {
  return ['settings', 'push-subscriptions', userID] as const;
}

export function pushSubscriptionsQuery(userID: string) {
  return queryOptions({
    queryKey: pushSubscriptionsQueryKey(userID),
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/push/subscriptions', { signal })),
  });
}

export function pushDevicesQueryKey(userID: string) {
  return ['settings', 'push-devices', userID] as const;
}

export function pushDevicesQuery(userID: string) {
  return queryOptions({
    queryKey: pushDevicesQueryKey(userID),
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/push/devices', { signal })),
  });
}

/** Updates a registered mobile push device via PATCH /api/v1/push/mobile/devices/{id}. */
export async function updateMobilePushDevice(id: string, body: MobilePushDevicePatch) {
  return requireData(
    await apiClient.PATCH('/api/v1/push/mobile/devices/{id}', {
      params: { path: { id } },
      body,
    }),
  );
}

/**
 * Removes a signed-up browser subscription or registered mobile push device,
 * unsubscribing this browser's PushManager when removing the current browser.
 * Treats HTTP 404 as already removed so stale rows clear without an error.
 */
export async function removePushDevice(
  device: Pick<PushDevice, 'id' | 'kind' | 'current'>,
): Promise<void> {
  if (device.kind === 'browser') {
    const res = await apiClient.DELETE('/api/v1/push/subscriptions/{id}', {
      params: { path: { id: device.id } },
    });
    if (res.response.status !== 404) {
      checkResponse(res);
    }
    if (device.current) {
      await unsubscribeCurrentBrowser().catch(() => undefined);
    }
    return;
  }
  const res = await apiClient.DELETE('/api/v1/push/mobile/devices/{id}', {
    params: { path: { id: device.id } },
  });
  if (res.response.status !== 404) {
    checkResponse(res);
  }
}

/** True when this browser supports Service Workers, PushManager, and Web Notifications. */
export function isWebPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    window.isSecureContext &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    typeof window.Notification?.requestPermission === 'function'
  );
}

/**
 * Reports whether Web Push is active for this browser session and whether the
 * subscription check has settled (`ready`). Waiting for `ready` before firing
 * an in-tab desktop fallback avoids a race on reload where a tab fires a
 * duplicate `new Notification(...)` right before `/api/v1/push/subscriptions`
 * resolves.
 */
export function useWebPushState(userID: string, pillar: WebPushPillar): { active: boolean; ready: boolean } {
  const { data: capabilities, isPending: capabilitiesPending } = useCapabilities(userID);
  const enabled = serverPushTriggers[pillar] && capabilities?.features.web_push === true;
  const { data, isPending: subsPending } = useQuery({
    ...pushSubscriptionsQuery(userID),
    enabled,
  });
  const ready = !capabilitiesPending && (!enabled || !subsPending);
  const active = Boolean(enabled && data?.items?.some((item) => item.current));
  return { active, ready };
}

/**
 * True when Web Push is enabled on the Instance, the server trigger for pillar
 * is active, and this browser session has an active sign-up. While true, the
 * service worker owns desktop notifications so open tabs skip showing
 * duplicate `new Notification(...)` popups.
 */
export function useHasActiveWebPush(userID: string, pillar: WebPushPillar): boolean {
  return useWebPushState(userID, pillar).active;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Re-binds an already-registered browser PushSubscription to the current
 * session after a session expires and the User signs back in, so `current`
 * stays true and sign-out cleanup continues to work without requiring another
 * click in Settings. Never prompts for permission or subscribes a browser that
 * the User explicitly removed.
 */
export function useSyncWebPushSubscription(userID: string) {
  const queryClient = useQueryClient();
  const { data: capabilities } = useCapabilities(userID);
  const webPushEnabled = capabilities?.features.web_push === true;
  const { data } = useQuery({
    ...pushSubscriptionsQuery(userID),
    enabled: webPushEnabled,
  });
  const syncedRef = useRef<string | null>(null);

  useEffect(() => {
    const items = data?.items;
    if (!webPushEnabled || !items?.length || !isWebPushSupported()) return;
    if (Notification.permission !== 'granted') return;
    if (items.some((item) => item.current)) return;
    const key = userID + ':' + items.map((item) => item.id).join(',');
    if (syncedRef.current === key) return;
    syncedRef.current = key;

    let cancelled = false;
    void (async () => {
      try {
        const registration = await navigator.serviceWorker.getRegistration('/');
        const existing = await registration?.pushManager?.getSubscription();
        if (cancelled || !existing?.endpoint) return;
        const hash = await sha256Hex(existing.endpoint);
        if (cancelled || !items.some((item) => item.endpoint_hash === hash)) return;
        await subscribeCurrentBrowser();
        if (!cancelled) {
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: pushSubscriptionsQueryKey(userID) }),
            queryClient.invalidateQueries({ queryKey: pushDevicesQueryKey(userID) }),
          ]);
        }
      } catch {
        // Leave tab-open notifications unaffected if re-binding fails.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [data, queryClient, userID, webPushEnabled]);
}

export function urlBase64ToUint8Array(base64URL: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64URL.length % 4)) % 4);
  const base64 = (base64URL + padding).replace(/-/gu, '+').replace(/_/gu, '/');
  const raw = atob(base64);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

export function arrayBufferToBase64URL(buffer: ArrayBuffer | null): string {
  if (!buffer) return '';
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

/** Registers Outpost's minimal push service worker and waits until it is active. */
export async function registerPushServiceWorker(): Promise<ServiceWorkerRegistration> {
  const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  if (registration.active) return registration;
  const worker = registration.installing ?? registration.waiting;
  if (!worker) {
    throw new Error('Service workers are blocked in this browser.');
  }
  await new Promise<void>((resolve, reject) => {
    const onStateChange = () => {
      if (worker.state === 'activated') {
        worker.removeEventListener('statechange', onStateChange);
        resolve();
      } else if (worker.state === 'redundant') {
        worker.removeEventListener('statechange', onStateChange);
        reject(new Error('Could not activate the notification service worker.'));
      }
    };
    worker.addEventListener('statechange', onStateChange);
    onStateChange();
  });
  return registration;
}

/**
 * Signs this browser up with the Instance's VAPID public key and stores the
 * PushSubscription on the server.
 */
export async function subscribeCurrentBrowser(): Promise<PushSubscriptionItem> {
  const vapid = requireData(await apiClient.GET('/api/v1/push/vapid-key'));
  if (!vapid.enabled || !vapid.public_key) {
    throw new Error('Background notifications are turned off by your administrator.');
  }
  const registration = await registerPushServiceWorker();
  let subscription = await registration.pushManager.getSubscription();
  if (subscription) {
    const existingKey = arrayBufferToBase64URL(subscription.options?.applicationServerKey ?? null);
    if (existingKey && existingKey !== vapid.public_key) {
      await subscription.unsubscribe().catch(() => undefined);
      subscription = null;
    }
  }
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapid.public_key),
    });
  }
  const p256dh = arrayBufferToBase64URL(subscription.getKey('p256dh'));
  const auth = arrayBufferToBase64URL(subscription.getKey('auth'));
  if (!subscription.endpoint || !p256dh || !auth) {
    throw new Error('This browser did not return valid push encryption keys.');
  }
  // Record this browser's own IANA zone so multi-device fallback works when
  // `calendar_timezone` is left on "Browser auto-detect"; the server always
  // prioritizes `calendar_timezone` over subscription time zones when set.
  const browserTimezone = getBrowserTimeZone();
  return requireData(await apiClient.POST('/api/v1/push/subscriptions', {
    headers: browserTimezone ? { 'X-Outpost-Timezone': browserTimezone } : undefined,
    body: {
      endpoint: subscription.endpoint,
      p256dh,
      auth,
      device_label: deviceName(navigator.userAgent),
    },
  }));
}

/** Best-effort unsubscribe of this browser's PushManager subscription. */
export async function unsubscribeCurrentBrowser(): Promise<void> {
  if (!('serviceWorker' in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration('/');
  if (!registration?.pushManager) return;
  const subscription = await registration.pushManager.getSubscription();
  if (subscription) {
    await subscription.unsubscribe();
  }
}
