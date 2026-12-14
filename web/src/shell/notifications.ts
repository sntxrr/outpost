/*
 * Client-side aggregation, grouping, and per-device dismissal for the Workspace
 * Header Notification Bell. Reads existing API queries (storage usage, Mail
 * accounts, DAV/provider sync connections, Instance notices, and unacknowledged
 * Calendar reminders) with no backend notification table.
 */
import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { useInstanceUsage, warningCounts } from '../admin/storage-queries';
import { apiClient } from '../api/client';
import { instanceQuery, useCapabilities } from '../api/queries';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import {
  calendarReminderTarget,
  dismissCalendarReminder,
  useUnacknowledgedCalendarReminders,
  type CalendarReminderEntry,
} from '../calendar/reminder-toasts';
import {
  dismissTaskReminder,
  useUnacknowledgedTaskReminders,
  type TaskReminderEntry,
} from '../tasks/reminder-toasts';
import { mailAccountsKey, type MailAccount } from '../mail/accounts-query';
import { useOutbox, type OutboxEntry } from '../mail/outbox/outbox-query';
import { reconnectHash } from '../settings/mail-reconnect-hash';
import { useStorageUsage } from '../settings/storage-queries';
import { syncConnectionsKey, syncConnectionStatus } from '../settings/sync-queries';

type StorageUsage = components['schemas']['StorageUsage'];
type InstanceStorageUsage = components['schemas']['InstanceStorageUsage'];
type SyncConnection = components['schemas']['SyncConnectionResource'];

export type NotificationGroupId = 'mail' | 'calendar' | 'tasks' | 'sync' | 'storage' | 'admin';
export type NotificationTone = 'info' | 'warn' | 'error';

export type NotificationDestination =
  | { to: '/mail'; search: { view: 'outbox' } }
  | { to: '/calendar'; search: { date: string; view: 'agenda'; event: string; occurrence?: string } }
  | { to: '/tasks/$taskRef'; params: { taskRef: string } }
  | { to: '/settings/mail/$accountId'; params: { accountId: string }; hash?: string }
  | { to: '/settings/calendar-contacts/$connectionId'; params: { connectionId: string } }
  | { to: '/settings/storage' }
  | { to: '/admin/storage' }
  | { to: '/admin/system' };

export interface NotificationItem {
  id: string;
  revision: string;
  group: NotificationGroupId;
  tone: NotificationTone;
  title: string;
  detail: string;
  actionLabel: string;
  destination: NotificationDestination;
  testID?: string;
  calendarReminderKey?: string;
  taskReminderKey?: string;
  /** Defaults to true; false marks a persistent alert that cannot be dismissed. */
  dismissible?: boolean;
}

export function isNotificationDismissible(item: Pick<NotificationItem, 'dismissible'>): boolean {
  return item.dismissible !== false;
}

/**
 * Extensible notice descriptor for non-reminder entries in the Bell's Tasks
 * group (for example, detached event-following tasks whose event was deleted
 * externally in #602 / T11b-ui).
 */
export interface TaskNotificationNotice {
  id: string;
  revision: string;
  taskID: string;
  taskRef: string;
  title: string;
  detail: string;
  tone?: NotificationTone;
  actionLabel?: string;
  testID?: string;
}

export interface NotificationGroup {
  id: NotificationGroupId;
  label: string;
  items: NotificationItem[];
}

const groupOrder: readonly { id: NotificationGroupId; label: string }[] = [
  { id: 'mail', label: 'Mail approvals' },
  { id: 'calendar', label: 'Calendar reminders' },
  { id: 'tasks', label: 'Tasks' },
  { id: 'sync', label: 'Sync errors' },
  { id: 'storage', label: 'Storage' },
  { id: 'admin', label: 'Admin' },
];

function summarizeOutboxRecipients(entry: Pick<OutboxEntry, 'to' | 'cc' | 'bcc' | 'recipients'>): string {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (addr: string | undefined) => {
    const trimmed = addr?.trim() ?? '';
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push(trimmed);
  };
  for (const list of [entry.to, entry.cc, entry.bcc]) {
    for (const item of list ?? []) add(item.address);
  }
  for (const raw of entry.recipients ?? []) add(raw);
  if (ordered.length === 0) return '';
  if (ordered.length === 1) return `To ${ordered[0]}`;
  return `To ${ordered[0]} +${ordered.length - 1} more`;
}

export function buildMailApprovalNotifications(entries?: readonly OutboxEntry[]): NotificationItem[] {
  if (!entries?.length) return [];
  const items: NotificationItem[] = [];
  for (const entry of entries) {
    if (entry.status !== 'pending_approval') continue;
    const sourceLabel = entry.mcp_source_label?.trim()
      || (entry.mcp_source_kind === 'token'
        ? 'MCP Access Token'
        : entry.mcp_source_kind === 'connection'
          ? 'AI assistant'
          : '');
    const sourcePart = sourceLabel
      ? `Queued by ${sourceLabel}${entry.mcp_source_revoked ? ' (revoked)' : ''}`
      : 'Waiting for approval';
    const recipientsPart = summarizeOutboxRecipients(entry);
    const firstTimeCount = entry.first_time_recipients?.filter((r) => r.trim()).length ?? 0;
    const hasFirstTime = Boolean(entry.has_first_time_recipients) || firstTimeCount > 0;
    const parts = [sourcePart];
    if (recipientsPart) parts.push(recipientsPart);
    if (hasFirstTime) {
      parts.push(firstTimeCount > 1 ? `${firstTimeCount} first-time recipients` : 'First-time recipient');
    }
    items.push({
      id: `mail-approval:${entry.id}`,
      revision: `${entry.etag || entry.updated_at}:${entry.mcp_source_revoked ? 'revoked' : 'active'}`,
      group: 'mail',
      tone: 'warn',
      title: entry.subject?.trim() || '(no subject)',
      detail: parts.join(' · '),
      actionLabel: 'Review in Outbox',
      destination: { to: '/mail', search: { view: 'outbox' } },
      testID: `notification-mail-approval-${entry.id}`,
    });
  }
  return items;
}

export function buildWorkspaceStorageNotifications(usage?: StorageUsage): NotificationItem[] {
  if (!usage || (usage.status !== 'warning' && usage.status !== 'exceeded')) return [];
  const exceeded = usage.status === 'exceeded';
  return [{
    id: 'storage:workspace',
    revision: usage.status,
    group: 'storage',
    tone: exceeded ? 'error' : 'warn',
    title: exceeded ? 'Storage threshold reached' : 'Approaching storage threshold',
    detail: exceeded
      ? 'You’ve reached your storage threshold. You can continue uploading.'
      : 'You’re approaching your storage threshold. You can continue uploading.',
    actionLabel: 'Review storage',
    destination: { to: '/settings/storage' },
    testID: 'notification-workspace-storage',
  }];
}

export function buildAdminStorageNotifications(usage?: InstanceStorageUsage): NotificationItem[] {
  if (!usage) return [];
  const summary = warningCounts(usage.warning_workspaces, usage.exceeded_workspaces);
  if (!summary) return [];
  return [{
    id: 'storage:admin',
    revision: `${usage.warning_workspaces}:${usage.exceeded_workspaces}`,
    group: 'storage',
    tone: usage.exceeded_workspaces > 0 ? 'error' : 'warn',
    title: 'Workspace storage thresholds',
    detail: summary,
    actionLabel: 'Review Instance storage',
    destination: { to: '/admin/storage' },
    testID: 'notification-admin-storage',
  }];
}

export function buildAdminSystemNotifications(instance?: { insecure_http_warning?: boolean }): NotificationItem[] {
  if (!instance?.insecure_http_warning) return [];
  return [{
    id: 'admin:insecure-http',
    revision: 'insecure-http',
    group: 'admin',
    tone: 'warn',
    title: 'Insecure HTTP',
    detail: 'Outpost is using unencrypted HTTP on a non-loopback address. Configure an HTTPS public URL to protect credentials and sessions in transit.',
    actionLabel: 'System overview',
    destination: { to: '/admin/system' },
    testID: 'notification-insecure-http',
    dismissible: false,
  }];
}

export function buildMailSyncNotifications(accounts?: MailAccount[]): NotificationItem[] {
  if (!accounts?.length) return [];
  const items: NotificationItem[] = [];
  for (const account of accounts) {
    if (account.state !== 'reauthorization_required' && account.state !== 'error') continue;
    const reauth = account.state === 'reauthorization_required';
    const title = account.name && account.email && account.name !== account.email
      ? `${account.name} (${account.email})`
      : account.name || account.email;
    items.push({
      id: `mail:${account.id}`,
      revision: `${account.state}:${account.last_error ?? ''}`,
      group: 'sync',
      tone: 'error',
      title,
      detail: reauth
        ? (account.last_error || 'Sign-in failed. Sync is paused until you reconnect.')
        : (account.last_error || 'Mail account could not sync.'),
      actionLabel: reauth ? 'Reconnect' : 'Fix',
      destination: {
        to: '/settings/mail/$accountId',
        params: { accountId: account.id },
        hash: reauth ? reconnectHash(account.id) : undefined,
      },
      testID: `notification-mail-${account.id}`,
    });
  }
  return items;
}

export function buildSyncConnectionNotifications(connections?: SyncConnection[]): NotificationItem[] {
  if (!connections?.length) return [];
  const items: NotificationItem[] = [];
  for (const connection of connections) {
    if (connection.job_status === 'queued' || connection.job_status === 'running') continue;
    const broken = connection.state === 'reauthorization_required'
      || connection.state === 'error'
      || connection.state === 'empty_guard'
      || connection.job_status === 'failed';
    if (!broken) continue;
    const status = syncConnectionStatus(connection);
    items.push({
      id: `sync:${connection.id}`,
      revision: `${connection.state}:${connection.job_status ?? ''}:${connection.detail ?? ''}`,
      group: 'sync',
      tone: 'error',
      title: connection.name,
      detail: connection.detail ? `${status} · ${connection.detail}` : status,
      actionLabel: connection.state === 'reauthorization_required' ? 'Sign in again' : 'Fix',
      destination: {
        to: '/settings/calendar-contacts/$connectionId',
        params: { connectionId: connection.id },
      },
      testID: `notification-sync-${connection.id}`,
    });
  }
  return items;
}

export function buildCalendarReminderNotifications(reminders: readonly CalendarReminderEntry[]): NotificationItem[] {
  return reminders.map(({ reminder, key, due }) => ({
    id: `calendar:${key}`,
    revision: String(due),
    group: 'calendar',
    tone: 'info',
    title: reminder.summary || 'Untitled event',
    detail: 'Calendar reminder',
    actionLabel: 'Open event',
    destination: { to: '/calendar', search: calendarReminderTarget(reminder) },
    testID: `notification-calendar-${reminder.event_id}`,
    calendarReminderKey: key,
  }));
}

export function buildTaskReminderNotifications(reminders: readonly TaskReminderEntry[]): NotificationItem[] {
  return reminders.map(({ reminder, key, due }) => ({
    id: `task-reminder:${key}`,
    revision: String(due),
    group: 'tasks',
    tone: 'info',
    title: reminder.title.trim() || 'Untitled task',
    detail: reminder.parent_title ? `Task reminder · ${reminder.parent_title}` : 'Task reminder',
    actionLabel: 'Open task',
    destination: { to: '/tasks/$taskRef', params: { taskRef: reminder.ref } },
    testID: `notification-task-reminder-${reminder.task_id}`,
    taskReminderKey: key,
  }));
}

export function buildTaskNoticeNotifications(notices: readonly TaskNotificationNotice[]): NotificationItem[] {
  return notices.map((notice) => ({
    id: notice.id.startsWith('tasks:') ? notice.id : `tasks:${notice.id}`,
    revision: notice.revision,
    group: 'tasks',
    tone: notice.tone ?? 'warn',
    title: notice.title.trim() || 'Untitled task',
    detail: notice.detail,
    actionLabel: notice.actionLabel ?? 'Open task',
    destination: { to: '/tasks/$taskRef', params: { taskRef: notice.taskRef } },
    testID: notice.testID ?? `notification-task-${notice.taskID}`,
  }));
}

export interface TaskNotificationsSnapshot {
  notices: readonly TaskNotificationNotice[];
  loadedPrefixes: readonly string[];
}

const emptyTaskNoticesSnapshot: TaskNotificationsSnapshot = {
  notices: [],
  loadedPrefixes: [],
};
const taskNoticeSourcesByUser = new Map<string, Map<string, readonly TaskNotificationNotice[]>>();
const taskNoticeSnapshotCache = new Map<string, TaskNotificationsSnapshot>();
const taskNoticeListeners = new Set<() => void>();

function rebuildTaskNotificationsSnapshot(userID: string) {
  const bySource = taskNoticeSourcesByUser.get(userID);
  if (!bySource || bySource.size === 0) {
    taskNoticeSnapshotCache.set(userID, emptyTaskNoticesSnapshot);
    return;
  }
  const notices: TaskNotificationNotice[] = [];
  const loadedPrefixes: string[] = [];
  for (const [sourceID, entries] of bySource) {
    loadedPrefixes.push(`tasks:${sourceID}:`);
    notices.push(...entries);
  }
  taskNoticeSnapshotCache.set(userID, { notices, loadedPrefixes });
}

export function readTaskNotificationsSnapshot(userID: string): TaskNotificationsSnapshot {
  return taskNoticeSnapshotCache.get(userID) ?? emptyTaskNoticesSnapshot;
}

function normalizeTaskNoticeID(sourceID: string, rawID: string): string {
  const fullPrefix = `tasks:${sourceID}:`;
  if (rawID.startsWith(fullPrefix)) return rawID;
  const sourcePrefix = `${sourceID}:`;
  if (rawID.startsWith(sourcePrefix)) return `tasks:${rawID}`;
  if (rawID.startsWith('tasks:')) return `${fullPrefix}${rawID.slice('tasks:'.length)}`;
  return `${fullPrefix}${rawID}`;
}

/**
 * Publishes extensible non-reminder entries into the Bell's Tasks group under
 * `sourceID` (for example, `'event-deleted'` in #602 / T11b-ui). Normalizes
 * every entry's ID to `tasks:${sourceID}:...` so dismissals prune automatically
 * when the source clears. Publishing an empty list keeps `sourceID` marked
 * loaded so stale dismissals prune cleanly.
 */
export function publishTaskNotifications(
  userID: string,
  sourceID: string,
  notices: readonly TaskNotificationNotice[],
) {
  let bySource = taskNoticeSourcesByUser.get(userID);
  if (!bySource) {
    bySource = new Map();
    taskNoticeSourcesByUser.set(userID, bySource);
  }
  const normalized = notices.map((notice) => ({
    ...notice,
    id: normalizeTaskNoticeID(sourceID, notice.id),
  }));
  bySource.set(sourceID, normalized);
  rebuildTaskNotificationsSnapshot(userID);
  taskNoticeListeners.forEach((listener) => listener());
}

/** Unregisters a previously published Tasks notification source. */
export function clearTaskNotifications(userID: string, sourceID: string) {
  const bySource = taskNoticeSourcesByUser.get(userID);
  if (!bySource || !bySource.has(sourceID)) return;
  bySource.delete(sourceID);
  if (bySource.size === 0) taskNoticeSourcesByUser.delete(userID);
  rebuildTaskNotificationsSnapshot(userID);
  taskNoticeListeners.forEach((listener) => listener());
}

function useTaskNotificationsSnapshot(userID: string): TaskNotificationsSnapshot {
  return useSyncExternalStore(
    (listener) => {
      taskNoticeListeners.add(listener);
      return () => taskNoticeListeners.delete(listener);
    },
    () => readTaskNotificationsSnapshot(userID),
  );
}

export function filterDismissedNotifications(
  items: readonly NotificationItem[],
  dismissed: Readonly<Record<string, string>>,
): { active: NotificationItem[]; dismissedCount: number } {
  const active: NotificationItem[] = [];
  let dismissedCount = 0;
  for (const item of items) {
    if (
      isNotificationDismissible(item) &&
      !item.calendarReminderKey &&
      !item.taskReminderKey &&
      dismissed[item.id] === item.revision
    ) {
      dismissedCount++;
      continue;
    }
    active.push(item);
  }
  return { active, dismissedCount };
}

export function groupNotifications(items: readonly NotificationItem[]): NotificationGroup[] {
  const byGroup = new Map<NotificationGroupId, NotificationItem[]>();
  for (const item of items) {
    const bucket = byGroup.get(item.group);
    if (bucket) bucket.push(item);
    else byGroup.set(item.group, [item]);
  }
  const groups: NotificationGroup[] = [];
  for (const { id, label } of groupOrder) {
    const grouped = byGroup.get(id);
    if (grouped && grouped.length > 0) groups.push({ id, label, items: grouped });
  }
  return groups;
}

export function highestNotificationTone(items: readonly NotificationItem[]): NotificationTone | null {
  let tone: NotificationTone | null = null;
  for (const item of items) {
    if (item.tone === 'error') return 'error';
    if (item.tone === 'warn') tone = 'warn';
    else if (tone === null) tone = 'info';
  }
  return tone;
}

/**
 * Drops stale dismissal entries belonging to loaded sources whose alert cleared
 * (or changed revision), so a future recurrence surfaces again. Returns null
 * when nothing needs pruning.
 */
export function pruneDismissedForLoadedSources(
  dismissed: Readonly<Record<string, string>>,
  loadedPrefixes: readonly string[],
  currentItems: readonly NotificationItem[],
): Record<string, string> | null {
  if (loadedPrefixes.length === 0) return null;
  const activeByID = new Map<string, string>();
  for (const item of currentItems) {
    if (!isNotificationDismissible(item)) continue;
    activeByID.set(item.id, item.revision);
  }

  let changed = false;
  const next: Record<string, string> = {};
  for (const [id, rev] of Object.entries(dismissed)) {
    const ownedByLoaded = loadedPrefixes.some((prefix) => id === prefix || id.startsWith(prefix));
    if (ownedByLoaded && activeByID.get(id) !== rev) {
      changed = true;
      continue;
    }
    next[id] = rev;
  }
  return changed ? next : null;
}

// Per-device dismissed alerts store (localStorage with in-memory fallback).
const dismissedStoragePrefix = 'outpost.notifications.dismissed.';
const dismissedCache = new Map<string, Record<string, string>>();
const dismissedListeners = new Set<() => void>();
const emptyDismissed: Record<string, string> = {};

function storageKey(userID: string) {
  return dismissedStoragePrefix + userID;
}

function parseDismissed(raw: string | null): Record<string, string> {
  if (!raw) return emptyDismissed;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyDismissed;
    const clean: Record<string, string> = {};
    let hasEntries = false;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') {
        clean[key] = value;
        hasEntries = true;
      }
    }
    return hasEntries ? clean : emptyDismissed;
  } catch {
    return emptyDismissed;
  }
}

function readDismissed(userID: string): Record<string, string> {
  const cached = dismissedCache.get(userID);
  if (cached) return cached;
  let loaded = emptyDismissed;
  try {
    loaded = parseDismissed(localStorage.getItem(storageKey(userID)));
  } catch {
    loaded = emptyDismissed;
  }
  dismissedCache.set(userID, loaded);
  return loaded;
}

function writeDismissed(userID: string, next: Record<string, string>) {
  const value = Object.keys(next).length === 0 ? emptyDismissed : next;
  dismissedCache.set(userID, value);
  try {
    if (value === emptyDismissed) localStorage.removeItem(storageKey(userID));
    else localStorage.setItem(storageKey(userID), JSON.stringify(value));
  } catch {
    // In-memory cache still holds dismissals when storage is unavailable.
  }
  dismissedListeners.forEach((listener) => listener());
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === null) {
      dismissedCache.clear();
      dismissedListeners.forEach((listener) => listener());
      return;
    }
    if (!event.key.startsWith(dismissedStoragePrefix)) return;
    const userID = event.key.slice(dismissedStoragePrefix.length);
    dismissedCache.set(userID, parseDismissed(event.newValue));
    dismissedListeners.forEach((listener) => listener());
  });
}

function useDismissedNotifications(userID: string) {
  return useSyncExternalStore(
    (listener) => {
      dismissedListeners.add(listener);
      return () => dismissedListeners.delete(listener);
    },
    () => readDismissed(userID),
  );
}

export function readDismissedNotifications(userID: string): Readonly<Record<string, string>> {
  return readDismissed(userID);
}

export function dismissNotification(
  userID: string,
  item: Pick<NotificationItem, 'id' | 'revision' | 'calendarReminderKey' | 'taskReminderKey' | 'dismissible'>,
) {
  if (!isNotificationDismissible(item)) return;
  if (item.calendarReminderKey) {
    dismissCalendarReminder(userID, item.calendarReminderKey);
    return;
  }
  if (item.taskReminderKey) {
    dismissTaskReminder(userID, item.taskReminderKey);
    return;
  }
  const current = readDismissed(userID);
  if (current[item.id] === item.revision) return;
  writeDismissed(userID, { ...current, [item.id]: item.revision });
}

export function dismissAllNotifications(userID: string, items: readonly NotificationItem[]) {
  const next = { ...readDismissed(userID) };
  let changed = false;
  for (const item of items) {
    if (!isNotificationDismissible(item)) continue;
    if (item.calendarReminderKey) {
      dismissCalendarReminder(userID, item.calendarReminderKey);
      continue;
    }
    if (item.taskReminderKey) {
      dismissTaskReminder(userID, item.taskReminderKey);
      continue;
    }
    if (next[item.id] !== item.revision) {
      next[item.id] = item.revision;
      changed = true;
    }
  }
  if (changed) writeDismissed(userID, next);
}

export function restoreDismissedNotifications(userID: string) {
  if (Object.keys(readDismissed(userID)).length === 0) return;
  writeDismissed(userID, emptyDismissed);
}

function useOptionalMailAccounts(userID: string, enabled: boolean) {
  return useQuery({
    queryKey: mailAccountsKey(userID),
    enabled,
    queryFn: async ({ signal }) => {
      let after: string | undefined;
      const items: MailAccount[] = [];
      do {
        const page = requireData(
          await apiClient.GET('/api/v1/mail/accounts', { signal, params: { query: { after } } }),
        );
        items.push(...(page.items ?? []));
        after = page.next_cursor ?? undefined;
      } while (after);
      return items;
    },
  });
}

function useOptionalSyncConnections(userID: string, enabled: boolean) {
  return useQuery({
    queryKey: syncConnectionsKey(userID),
    enabled,
    queryFn: async ({ signal }) => {
      let after: string | undefined;
      const items: SyncConnection[] = [];
      do {
        const page = requireData(
          await apiClient.GET('/api/v1/sync/connections', { signal, params: { query: { after } } }),
        );
        items.push(...(page.items ?? []));
        after = page.next_cursor ?? undefined;
      } while (after);
      return items;
    },
    refetchInterval: ({ state }) => state.data?.some((c) => c.job_status === 'queued' || c.job_status === 'running') ? 2500 : false,
  });
}

export function useWorkspaceNotifications(userID: string, isAdmin: boolean) {
  const { data: capabilities } = useCapabilities(userID);
  const instance = useQuery({ ...instanceQuery, enabled: isAdmin });
  const workspaceStorage = useStorageUsage(userID);
  const adminStorage = useInstanceUsage(userID, isAdmin);
  const mailAccounts = useOptionalMailAccounts(userID, Boolean(capabilities?.features.mail));
  const mailOutbox = useOutbox(userID, Boolean(capabilities?.features.mail));
  const syncConnections = useOptionalSyncConnections(
    userID,
    Boolean(capabilities?.features.calendar || capabilities?.features.contacts),
  );
  const calendarReminders = useUnacknowledgedCalendarReminders(userID);
  const taskReminders = useUnacknowledgedTaskReminders(userID);
  const taskNotices = useTaskNotificationsSnapshot(userID);
  const dismissed = useDismissedNotifications(userID);

  const allItems = useMemo(() => [
    ...buildMailApprovalNotifications(mailOutbox.data),
    ...buildCalendarReminderNotifications(calendarReminders),
    ...buildTaskReminderNotifications(taskReminders),
    ...buildTaskNoticeNotifications(taskNotices.notices),
    ...buildMailSyncNotifications(mailAccounts.data),
    ...buildSyncConnectionNotifications(syncConnections.data),
    ...buildWorkspaceStorageNotifications(workspaceStorage.data),
    ...(isAdmin ? buildAdminStorageNotifications(adminStorage.data) : []),
    ...(isAdmin ? buildAdminSystemNotifications(instance.data) : []),
  ], [
    mailOutbox.data,
    calendarReminders,
    taskReminders,
    taskNotices.notices,
    mailAccounts.data,
    syncConnections.data,
    workspaceStorage.data,
    isAdmin,
    adminStorage.data,
    instance.data,
  ]);

  const loadedPrefixes = useMemo(() => {
    const prefixes: string[] = [...taskNotices.loadedPrefixes];
    if (workspaceStorage.isSuccess) prefixes.push('storage:workspace');
    if (isAdmin && adminStorage.isSuccess) prefixes.push('storage:admin');
    if (isAdmin && instance.isSuccess) prefixes.push('admin:insecure-http');
    if (mailAccounts.isSuccess) prefixes.push('mail:');
    if (mailOutbox.isSuccess) prefixes.push('mail-approval:');
    if (syncConnections.isSuccess) prefixes.push('sync:');
    return prefixes;
  }, [
    taskNotices.loadedPrefixes,
    workspaceStorage.isSuccess,
    isAdmin,
    adminStorage.isSuccess,
    instance.isSuccess,
    mailAccounts.isSuccess,
    mailOutbox.isSuccess,
    syncConnections.isSuccess,
  ]);

  useEffect(() => {
    const pruned = pruneDismissedForLoadedSources(dismissed, loadedPrefixes, allItems);
    if (pruned) writeDismissed(userID, pruned);
  }, [userID, dismissed, loadedPrefixes, allItems]);

  const { active, dismissedCount } = useMemo(
    () => filterDismissedNotifications(allItems, dismissed),
    [allItems, dismissed],
  );
  const dismissibleCount = useMemo(
    () => active.filter(isNotificationDismissible).length,
    [active],
  );
  const groups = useMemo(() => groupNotifications(active), [active]);
  const tone = useMemo(() => highestNotificationTone(active), [active]);

  return {
    items: active,
    groups,
    count: active.length,
    dismissibleCount,
    dismissedCount,
    tone,
    dismiss: (item: NotificationItem) => dismissNotification(userID, item),
    dismissAll: () => dismissAllNotifications(userID, active),
    restoreDismissed: () => restoreDismissedNotifications(userID),
  };
}
