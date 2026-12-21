/*
 * Client-side aggregation, grouping, and server-synced dismissal for the
 * Workspace Header Notification Bell. Reads existing API queries (storage usage,
 * Mail accounts, Mail outbox, DAV/provider sync connections, Instance notices,
 * and unacknowledged Calendar/Task reminders) and backs dismissals with
 * `/api/v1/me/notifications/dismissals`.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useAdminMobilePush, type AdminMobilePushStatus } from '../admin/mobile-push-queries';
import { useInstanceUsage, warningCounts } from '../admin/storage-queries';
import { apiClient } from '../api/client';
import { instanceQuery, preferencesQuery, useCapabilities } from '../api/queries';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import {
  calendarReminderTarget,
  clearCalendarReminderLocal,
  useUnacknowledgedCalendarReminders,
  type CalendarReminderEntry,
} from '../calendar/reminder-toasts';
import {
  clearTaskReminderLocal,
  useUnacknowledgedTaskReminders,
  type TaskReminderEntry,
} from '../tasks/reminder-toasts';
import { mailAccountsKey, type MailAccount } from '../mail/accounts-query';
import { useMailFollowUps, type MailFollowUp } from '../mail/follow-ups-query';
import { useOutbox, type OutboxEntry } from '../mail/outbox/outbox-query';
import { useMailRuleRuns, type MailRuleRun } from '../mail/rule-runs-query';
import {
  deleteNotificationDismissals,
  dismissalsToRevisionMap,
  notificationDismissalsQuery,
  upsertNotificationDismissals,
  type NotificationDismissal,
  type NotificationDismissalInput,
} from '../notifications/dismissals';
import { calendarNotificationTag, mailFollowUpNotificationTag, taskNotificationTag } from '../notifications/web-push';
import { reconnectHash } from '../settings/mail-reconnect-hash';
import { useStorageUsage } from '../settings/storage-queries';
import { syncConnectionsKey, syncConnectionStatus } from '../settings/sync-queries';

type StorageUsage = components['schemas']['StorageUsage'];
type InstanceStorageUsage = components['schemas']['InstanceStorageUsage'];
type SyncConnection = components['schemas']['SyncConnectionResource'];

export type NotificationGroupId = 'mail' | 'calendar' | 'tasks' | 'sync' | 'storage' | 'admin';
export type NotificationTone = 'info' | 'warn' | 'error';

export type NotificationDestination =
  | { to: '/mail'; search: { view?: 'outbox' | 'follow_ups'; message?: string; folder?: string } }
  | { to: '/calendar'; search: { date: string; view: 'agenda'; event: string; occurrence?: string } }
  | { to: '/tasks/$taskRef'; params: { taskRef: string } }
  | { to: '/settings/mail'; hash?: string }
  | { to: '/settings/mail/$accountId'; params: { accountId: string }; hash?: string }
  | { to: '/settings/calendar-contacts/$connectionId'; params: { connectionId: string } }
  | { to: '/settings/storage' }
  | { to: '/admin/general'; hash?: string }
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
  /** Optional OS/service worker notification tag closed across devices on dismiss. */
  notificationTag?: string;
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
  { id: 'mail', label: 'Mail' },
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

export function buildMailFollowUpNotifications(
  dueItems?: readonly MailFollowUp[],
  grouping = true,
): NotificationItem[] {
  if (!dueItems?.length) return [];
  const items: NotificationItem[] = [];
  for (const item of dueItems) {
    if (item.status !== 'due') continue;
    const recipients = (item.to ?? [])
      .map((person) => person.name?.trim() || person.address?.trim() || '')
      .filter(Boolean);
    const recipientSummary = recipients.length === 0
      ? ''
      : recipients.length === 1
        ? recipients[0]!
        : `${recipients[0]} +${recipients.length - 1} more`;
    const targetID = grouping && item.thread_id
      ? item.thread_id
      : item.sent_message_id || item.thread_id || undefined;
    items.push({
      id: `mail-follow-up:${item.id}`,
      revision: `${item.remind_at}:${item.status}`,
      group: 'mail',
      tone: 'info',
      title: item.subject?.trim() || '(no subject)',
      detail: recipientSummary ? `Follow-up due · No reply from ${recipientSummary}` : 'Follow-up due · No reply yet',
      actionLabel: 'Open follow-up',
      destination: {
        to: '/mail',
        search: targetID ? { view: 'follow_ups', message: targetID } : { view: 'follow_ups' },
      },
      testID: `notification-mail-follow-up-${item.id}`,
      notificationTag: mailFollowUpNotificationTag(item.id) ?? undefined,
    });
  }
  return items;
}

export function buildMailRuleRunNotifications(runs?: readonly MailRuleRun[]): NotificationItem[] {
  if (!runs?.length) return [];
  const items: NotificationItem[] = [];
  for (const run of runs) {
    if (run.status !== 'completed' && run.status !== 'failed') continue;
    const failed = run.status === 'failed';
    const word = run.applied_count === 1 ? 'message' : 'messages';
    const detail = failed
      ? (run.applied_count > 0
        ? `Stopped after applying to ${run.applied_count} ${word}. Run again from Rules if needed.`
        : 'Could not finish running on Inbox. Try running it again from Rules.')
      : run.applied_count === 0 && run.skipped_count === 0
        ? 'No Inbox messages matched.'
        : run.skipped_count > 0
          ? `Applied to ${run.applied_count} ${word} (${run.skipped_count} skipped)`
          : `Applied to ${run.applied_count} ${word}`;

    const hasMoveDest = !failed && Boolean(run.dest_folder_id);
    const destination: NotificationDestination = hasMoveDest
      ? { to: '/mail', search: { folder: run.dest_folder_id } }
      : { to: '/settings/mail', hash: 'mail-rules' };
    const actionLabel = hasMoveDest
      ? (run.dest_folder_name ? `Open ${run.dest_folder_name}` : 'Open folder')
      : 'View rules';

    items.push({
      id: `mail-rule-run:${run.id}`,
      revision: `${run.status}:${run.completed_at}`,
      group: 'mail',
      tone: failed ? 'error' : 'info',
      title: failed ? `Rule "${run.rule_name}" failed` : `Rule "${run.rule_name}" finished`,
      detail,
      actionLabel,
      destination,
      testID: `notification-mail-rule-run-${run.id}`,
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

export const ADMIN_MOBILE_PUSH_NOTICE_PREFIX = 'admin:mobile-push-notice:' as const;

const MAX_ADMIN_MOBILE_PUSH_NOTICES = 5;
const MAX_NOTIFICATION_DISMISSAL_ID_BYTES = 256;
const GENERIC_REVOKED_REASON_PATTERN =
  /^(?:instance has been revoked|instance access was revoked by the push relay)\.?$/i;

/** Deterministic compact hex fingerprint for plain-text notice revisions and long IDs. */
function noticeTextFingerprint(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

function adminMobilePushNoticeItemID(rawID: string): string {
  const candidate = `${ADMIN_MOBILE_PUSH_NOTICE_PREFIX}${rawID}`;
  if (new TextEncoder().encode(candidate).length <= MAX_NOTIFICATION_DISMISSAL_ID_BYTES) {
    return candidate;
  }
  return `${ADMIN_MOBILE_PUSH_NOTICE_PREFIX}h:${noticeTextFingerprint(rawID)}`;
}

/** Filters out generic relay revocation wire text that merely repeats the headline. */
export function specificMobilePushRevokedReason(rawReason?: string | null): string | null {
  const trimmed = rawReason?.trim() ?? '';
  if (!trimmed || GENERIC_REVOKED_REASON_PATTERN.test(trimmed)) return null;
  return trimmed;
}

export function buildAdminMobilePushNotifications(status?: AdminMobilePushStatus): NotificationItem[] {
  if (!status) return [];
  const items: NotificationItem[] = [];

  if (status.status === 'revoked') {
    const reason = specificMobilePushRevokedReason(status.revoked_reason);
    items.push({
      id: 'admin:mobile-push-revoked',
      revision: status.revoked_at ? `revoked:${status.revoked_at}` : 'revoked',
      group: 'admin',
      tone: 'error',
      title: 'Mobile push access revoked',
      detail: reason
        ? `Mobile push access was revoked by the Push Relay. ${reason}`
        : 'Mobile push access was revoked by the Push Relay. Delivery retries are halted.',
      actionLabel: 'Review mobile push',
      destination: { to: '/admin/general', hash: 'mobile-push' },
      testID: 'notification-admin-mobile-push-revoked',
      dismissible: false,
    });
  }

  let addedNotices = 0;
  for (const notice of status.notices ?? []) {
    if (addedNotices >= MAX_ADMIN_MOBILE_PUSH_NOTICES) break;
    const id = typeof notice.id === 'string' ? notice.id.trim() : '';
    const text = typeof notice.text === 'string' ? notice.text.trim() : '';
    if (!id || !text) continue;
    const publishedAt = typeof notice.published_at === 'string' ? notice.published_at.trim() : '';
    items.push({
      id: adminMobilePushNoticeItemID(id),
      revision: `${publishedAt}:${noticeTextFingerprint(text)}`,
      group: 'admin',
      tone: 'info',
      title: 'Push Relay notice',
      detail: text,
      actionLabel: 'View in General',
      destination: { to: '/admin/general', hash: 'mobile-push' },
      testID: `notification-admin-mobile-push-notice-${id}`,
    });
    addedNotices++;
  }

  return items;
}

export function buildAdminSystemNotifications(instance?: { insecure_http_warning?: boolean }): NotificationItem[] {
  if (!instance?.insecure_http_warning) return [];
  return [{
    id: 'admin:insecure-http',
    revision: 'insecure-http',
    group: 'admin',
    tone: 'warn',
    title: 'Insecure HTTP',
    detail: 'The next release of Outpost will refuse plain-HTTP sign-in. Set OUTPOST_PUBLIC_URL to https:// behind a TLS reverse proxy with OUTPOST_TRUSTED_PROXIES (or direct TLS), or test early with OUTPOST_HTTPS_ENFORCEMENT=enforce.',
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
    notificationTag: calendarNotificationTag(reminder.event_id, reminder.recurrence_id) ?? undefined,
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
    notificationTag: taskNotificationTag(reminder.task_id) ?? undefined,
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
): { active: NotificationItem[]; dismissedCount: number; restorableIDs: string[] } {
  const active: NotificationItem[] = [];
  const restorableIDs: string[] = [];
  for (const item of items) {
    if (isNotificationDismissible(item) && dismissed[item.id] === item.revision) {
      if (!item.calendarReminderKey && !item.taskReminderKey) {
        restorableIDs.push(item.id);
      }
      continue;
    }
    active.push(item);
  }
  return { active, dismissedCount: restorableIDs.length, restorableIDs };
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

/** Converts dismissible Notification Bell items into server dismissal upsert inputs. */
export function buildNotificationDismissalInputs(
  items: readonly Pick<NotificationItem, 'id' | 'revision' | 'notificationTag' | 'dismissible'>[],
): NotificationDismissalInput[] {
  const out: NotificationDismissalInput[] = [];
  for (const item of items) {
    if (!isNotificationDismissible(item)) continue;
    out.push({
      item_id: item.id,
      revision: item.revision,
      ...(item.notificationTag ? { notification_tag: item.notificationTag } : {}),
    });
  }
  return out;
}

export interface LoadedBellSource {
  readonly prefix: string;
  readonly updatedAt: number;
}

/**
 * Returns dismissed item IDs belonging to loaded state-based Bell sources
 * (storage/sync alerts) whose alert genuinely cleared after the dismissal was
 * recorded, so a future recurrence with the same revision surfaces again cleanly.
 *
 * Event-scoped items (Follow-up Reminders, Mail approvals, Mail rule runs,
 * Calendar/Task reminders, Task notices) are never client-pruned so a stale
 * device cannot undo a fresh dismissal made on another device. Revision
 * mismatches are also never pruned here because `filterDismissedNotifications`
 * already resurfaces changed revisions without risking clobbering a newer
 * dismissal from another device.
 */
export function staleDismissedIDsForLoadedSources(
  dismissals: readonly Pick<NotificationDismissal, 'item_id' | 'dismissed_at'>[],
  loadedSources: readonly LoadedBellSource[],
  currentItems: readonly NotificationItem[],
): string[] {
  if (loadedSources.length === 0 || dismissals.length === 0) return [];
  const activeIDs = new Set<string>();
  for (const item of currentItems) {
    if (!isNotificationDismissible(item)) continue;
    activeIDs.add(item.id);
  }
  const stale: string[] = [];
  for (const row of dismissals) {
    if (activeIDs.has(row.item_id)) continue;
    const source = loadedSources.find(
      (entry) => row.item_id === entry.prefix || row.item_id.startsWith(entry.prefix),
    );
    if (!source) continue;
    const dismissedAt = Date.parse(row.dismissed_at);
    if (Number.isFinite(dismissedAt) && source.updatedAt < dismissedAt) {
      continue;
    }
    stale.push(row.item_id);
  }
  return stale;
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
  const queryClient = useQueryClient();
  const { data: capabilities } = useCapabilities(userID);
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const instance = useQuery({ ...instanceQuery, enabled: isAdmin });
  const workspaceStorage = useStorageUsage(userID);
  const adminStorage = useInstanceUsage(userID, isAdmin);
  const adminMobilePush = useAdminMobilePush(userID, isAdmin, {
    refetchInterval: ({ state }) => (state.error ? false : 60_000),
  });
  const mailAccounts = useOptionalMailAccounts(userID, Boolean(capabilities?.features.mail));
  const mailOutbox = useOutbox(userID, Boolean(capabilities?.features.mail));
  const mailFollowUps = useMailFollowUps(userID, Boolean(capabilities?.features.mail));
  const mailRuleRuns = useMailRuleRuns(userID, Boolean(capabilities?.features.mail));
  const mailGrouping = prefs?.mail_conversation_grouping ?? true;
  const syncConnections = useOptionalSyncConnections(
    userID,
    Boolean(capabilities?.features.calendar || capabilities?.features.contacts),
  );
  const calendarReminders = useUnacknowledgedCalendarReminders(userID);
  const taskReminders = useUnacknowledgedTaskReminders(userID);
  const taskNotices = useTaskNotificationsSnapshot(userID);
  const dismissalsQuery = useQuery(notificationDismissalsQuery(userID));
  const dismissalsReady = dismissalsQuery.data !== undefined;
  const dismissed = useMemo(
    () => dismissalsToRevisionMap(dismissalsQuery.data),
    [dismissalsQuery.data],
  );
  const prunedKeysRef = useRef(new Set<string>());

  useEffect(() => {
    prunedKeysRef.current.clear();
  }, [userID]);

  const allItems = useMemo(() => [
    ...buildMailApprovalNotifications(mailOutbox.data),
    ...buildMailFollowUpNotifications(mailFollowUps.data?.due, mailGrouping),
    ...buildMailRuleRunNotifications(mailRuleRuns.data),
    ...buildCalendarReminderNotifications(calendarReminders),
    ...buildTaskReminderNotifications(taskReminders),
    ...buildTaskNoticeNotifications(taskNotices.notices),
    ...buildMailSyncNotifications(mailAccounts.data),
    ...buildSyncConnectionNotifications(syncConnections.data),
    ...buildWorkspaceStorageNotifications(workspaceStorage.data),
    ...(isAdmin ? buildAdminStorageNotifications(adminStorage.data) : []),
    ...(isAdmin ? buildAdminSystemNotifications(instance.data) : []),
    ...(isAdmin ? buildAdminMobilePushNotifications(adminMobilePush.data) : []),
  ], [
    mailOutbox.data,
    mailFollowUps.data?.due,
    mailGrouping,
    mailRuleRuns.data,
    calendarReminders,
    taskReminders,
    taskNotices.notices,
    mailAccounts.data,
    syncConnections.data,
    workspaceStorage.data,
    isAdmin,
    adminStorage.data,
    instance.data,
    adminMobilePush.data,
  ]);

  const loadedStateSources = useMemo<LoadedBellSource[]>(() => {
    const sources: LoadedBellSource[] = [];
    if (workspaceStorage.isSuccess && workspaceStorage.dataUpdatedAt > 0) {
      sources.push({ prefix: 'storage:workspace', updatedAt: workspaceStorage.dataUpdatedAt });
    }
    if (isAdmin && adminStorage.isSuccess && adminStorage.dataUpdatedAt > 0) {
      sources.push({ prefix: 'storage:admin', updatedAt: adminStorage.dataUpdatedAt });
    }
    if (isAdmin && adminMobilePush.isSuccess && adminMobilePush.dataUpdatedAt > 0) {
      sources.push({ prefix: ADMIN_MOBILE_PUSH_NOTICE_PREFIX, updatedAt: adminMobilePush.dataUpdatedAt });
    }
    if (mailAccounts.isSuccess && mailAccounts.dataUpdatedAt > 0) {
      sources.push({ prefix: 'mail:', updatedAt: mailAccounts.dataUpdatedAt });
    }
    if (syncConnections.isSuccess && syncConnections.dataUpdatedAt > 0) {
      sources.push({ prefix: 'sync:', updatedAt: syncConnections.dataUpdatedAt });
    }
    return sources;
  }, [
    workspaceStorage.isSuccess,
    workspaceStorage.dataUpdatedAt,
    isAdmin,
    adminStorage.isSuccess,
    adminStorage.dataUpdatedAt,
    adminMobilePush.isSuccess,
    adminMobilePush.dataUpdatedAt,
    mailAccounts.isSuccess,
    mailAccounts.dataUpdatedAt,
    syncConnections.isSuccess,
    syncConnections.dataUpdatedAt,
  ]);

  useEffect(() => {
    if (!dismissalsQuery.isSuccess || !dismissalsQuery.data) return;
    const stale = staleDismissedIDsForLoadedSources(dismissalsQuery.data, loadedStateSources, allItems);
    const toPrune = stale.filter((id) => {
      const token = `${id}\0${dismissed[id] ?? ''}`;
      if (prunedKeysRef.current.has(token)) return false;
      prunedKeysRef.current.add(token);
      return true;
    });
    if (toPrune.length > 0) {
      void deleteNotificationDismissals(queryClient, userID, toPrune);
    }
  }, [allItems, dismissed, dismissalsQuery.data, dismissalsQuery.isSuccess, loadedStateSources, queryClient, userID]);

  const { active, dismissedCount, restorableIDs } = useMemo(() => {
    if (!dismissalsReady) {
      return {
        active: allItems.filter((item) => !isNotificationDismissible(item)),
        dismissedCount: 0,
        restorableIDs: [] as string[],
      };
    }
    return filterDismissedNotifications(allItems, dismissed);
  }, [allItems, dismissed, dismissalsReady]);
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
    dismiss: (item: NotificationItem) => {
      if (!isNotificationDismissible(item)) return;
      if (item.calendarReminderKey) {
        clearCalendarReminderLocal(userID, item.calendarReminderKey);
      } else if (item.taskReminderKey) {
        clearTaskReminderLocal(userID, item.taskReminderKey);
      }
      void upsertNotificationDismissals(queryClient, userID, buildNotificationDismissalInputs([item]));
    },
    dismissAll: () => {
      const inputs = buildNotificationDismissalInputs(active);
      if (inputs.length === 0) return;
      for (const item of active) {
        if (!isNotificationDismissible(item)) continue;
        if (item.calendarReminderKey) clearCalendarReminderLocal(userID, item.calendarReminderKey);
        else if (item.taskReminderKey) clearTaskReminderLocal(userID, item.taskReminderKey);
      }
      void upsertNotificationDismissals(queryClient, userID, inputs);
    },
    restoreDismissed: () => {
      if (restorableIDs.length === 0) return;
      void deleteNotificationDismissals(queryClient, userID, restorableIDs);
    },
  };
}
