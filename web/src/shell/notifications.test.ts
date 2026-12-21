import { describe, expect, it } from 'vitest';
import type { components } from '../api/schema';
import type { MailAccount } from '../mail/api';
import type { OutboxEntry } from '../mail/outbox/outbox-query';
import type { MailRuleRun } from '../mail/rule-runs-query';
import {
  ADMIN_MOBILE_PUSH_NOTICE_PREFIX,
  buildAdminMobilePushNotifications,
  buildAdminStorageNotifications,
  buildAdminSystemNotifications,
  buildCalendarReminderNotifications,
  buildMailApprovalNotifications,
  buildMailFollowUpNotifications,
  buildMailRuleRunNotifications,
  buildMailSyncNotifications,
  buildNotificationDismissalInputs,
  buildSyncConnectionNotifications,
  buildTaskNoticeNotifications,
  buildTaskReminderNotifications,
  buildWorkspaceStorageNotifications,
  clearTaskNotifications,
  filterDismissedNotifications,
  groupNotifications,
  highestNotificationTone,
  isNotificationDismissible,
  publishTaskNotifications,
  readTaskNotificationsSnapshot,
  staleDismissedIDsForLoadedSources,
  type NotificationItem,
  type TaskNotificationNotice,
} from './notifications';

type StorageUsage = components['schemas']['StorageUsage'];
type InstanceStorageUsage = components['schemas']['InstanceStorageUsage'];
type SyncConnection = components['schemas']['SyncConnectionResource'];

function makeMailAccount(overrides: Partial<MailAccount> = {}): MailAccount {
  return {
    id: 'acc_1',
    name: 'Work',
    email: 'work@example.test',
    color: '#2563eb',
    provider: 'custom',
    auth_kind: 'password',
    imap_host: 'imap.example.test',
    imap_port: 993,
    imap_security: 'tls',
    imap_username: 'work@example.test',
    has_smtp: true,
    state: 'ready',
    include_in_all_inboxes: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  } as MailAccount;
}

function makeSyncConnection(overrides: Partial<SyncConnection> = {}): SyncConnection {
  return {
    id: 'conn_1',
    kind: 'caldav',
    calendar_id: '',
    name: 'Fastmail',
    origin: 'https://caldav.fastmail.com',
    state: 'ready',
    refreshable: true,
    ...overrides,
  };
}

function makeOutboxEntry(overrides: Partial<OutboxEntry> = {}): OutboxEntry {
  return {
    id: 'obx_1',
    account_id: 'acc_1',
    draft_id: '',
    message_id: 'msg-1@example.test',
    subject: 'Quarterly update',
    recipients: ['alice@example.test'],
    status: 'pending_approval',
    attempts: 0,
    sent_copy: 'pending',
    calendar_event_state: 'none',
    deliver_at: '2026-12-14T00:00:00Z',
    created_at: '2026-12-13T23:55:00Z',
    updated_at: '2026-12-13T23:55:00Z',
    etag: '"obx_1-1"',
    ...overrides,
  };
}

describe('workspace notification builders', () => {
  it('builds Mail approval notifications only for pending_approval Outbox rows with Outbox deep-link', () => {
    const entries: OutboxEntry[] = [
      makeOutboxEntry({ id: 'obx_queued', status: 'queued' }),
      makeOutboxEntry({ id: 'obx_failed', status: 'failed' }),
      makeOutboxEntry({
        id: 'obx_wait',
        status: 'pending_approval',
        subject: 'Send proposal',
        mcp_source_kind: 'connection',
        mcp_source_label: 'Claude Desktop',
        to: [{ name: 'Alice', address: 'alice@example.test' }],
        cc: [{ address: 'bob@example.test' }],
        recipients: ['alice@example.test', 'bob@example.test'],
        first_time_recipients: ['bob@example.test'],
        has_first_time_recipients: true,
        etag: '"obx_wait-1"',
      }),
      makeOutboxEntry({
        id: 'obx_revoked',
        status: 'pending_approval',
        subject: '',
        mcp_source_kind: 'token',
        mcp_source_label: 'Old Bot',
        mcp_source_revoked: true,
        recipients: ['team@example.test'],
        etag: '"obx_revoked-2"',
      }),
    ];

    const items = buildMailApprovalNotifications(entries);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: 'mail-approval:obx_wait',
      revision: '"obx_wait-1":active',
      group: 'mail',
      tone: 'warn',
      title: 'Send proposal',
      detail: 'Queued by Claude Desktop · To alice@example.test +1 more · First-time recipient',
      actionLabel: 'Review in Outbox',
      destination: { to: '/mail', search: { view: 'outbox' } },
      testID: 'notification-mail-approval-obx_wait',
    });
    expect(items[1]).toMatchObject({
      id: 'mail-approval:obx_revoked',
      revision: '"obx_revoked-2":revoked',
      group: 'mail',
      tone: 'warn',
      title: '(no subject)',
      detail: 'Queued by Old Bot (revoked) · To team@example.test',
      destination: { to: '/mail', search: { view: 'outbox' } },
    });
  });

  it('builds workspace storage warnings for warning and exceeded statuses only', () => {
    const base: StorageUsage = {
      total_bytes: 900_000,
      threshold_bytes: 1_000_000,
      status: 'normal',
      categories: [],
    };
    expect(buildWorkspaceStorageNotifications(base)).toEqual([]);
    expect(buildWorkspaceStorageNotifications({ ...base, status: 'unlimited' })).toEqual([]);

    const warn = buildWorkspaceStorageNotifications({ ...base, status: 'warning' });
    expect(warn).toHaveLength(1);
    expect(warn[0]).toMatchObject({
      id: 'storage:workspace',
      revision: 'warning',
      group: 'storage',
      tone: 'warn',
      destination: { to: '/settings/storage' },
    });

    const exceeded = buildWorkspaceStorageNotifications({ ...base, status: 'exceeded' });
    expect(exceeded).toHaveLength(1);
    expect(exceeded[0]).toMatchObject({
      id: 'storage:workspace',
      revision: 'exceeded',
      tone: 'error',
    });
  });

  it('builds admin storage notifications with escalation-sensitive revisions', () => {
    const base: InstanceStorageUsage = {
      total_bytes: 2_000_000,
      warning_workspaces: 0,
      exceeded_workspaces: 0,
      categories: [],
    };
    expect(buildAdminStorageNotifications(base)).toEqual([]);

    const approaching = buildAdminStorageNotifications({ ...base, warning_workspaces: 1 });
    expect(approaching[0]).toMatchObject({
      id: 'storage:admin',
      revision: '1:0',
      tone: 'warn',
      detail: '1 approaching',
      destination: { to: '/admin/storage' },
    });

    const mixed = buildAdminStorageNotifications({ ...base, warning_workspaces: 1, exceeded_workspaces: 2 });
    expect(mixed[0]).toMatchObject({
      id: 'storage:admin',
      revision: '1:2',
      tone: 'error',
      detail: '1 approaching · 2 reached',
    });
  });

  it('builds non-dismissible admin insecure HTTP notices', () => {
    expect(buildAdminSystemNotifications({ insecure_http_warning: false })).toEqual([]);
    const items = buildAdminSystemNotifications({ insecure_http_warning: true });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'admin:insecure-http',
      group: 'admin',
      tone: 'warn',
      title: 'Insecure HTTP',
      destination: { to: '/admin/system' },
      dismissible: false,
    });
    expect(items[0]!.detail).toContain('next release');
    expect(items[0]!.detail).toContain('OUTPOST_PUBLIC_URL');
    expect(items[0]!.detail).toContain('OUTPOST_TRUSTED_PROXIES');
    expect(items[0]!.detail).toContain('OUTPOST_HTTPS_ENFORCEMENT=enforce');
    expect(isNotificationDismissible(items[0]!)).toBe(false);
  });

  it('builds Mail reconnect and error alerts with direct reconnect hash links', () => {
    const accounts = [
      makeMailAccount({ id: 'acc_ok', state: 'ready' }),
      makeMailAccount({
        id: 'acc_reauth',
        name: 'Personal',
        email: 'me@example.test',
        state: 'reauthorization_required',
        last_error: 'Authentication failed',
      }),
      makeMailAccount({
        id: 'acc_err',
        name: 'work@example.test',
        email: 'work@example.test',
        state: 'error',
        last_error: 'IMAP server timed out',
      }),
    ];
    const items = buildMailSyncNotifications(accounts);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: 'mail:acc_reauth',
      group: 'sync',
      tone: 'error',
      title: 'Personal (me@example.test)',
      actionLabel: 'Reconnect',
      destination: {
        to: '/settings/mail/$accountId',
        params: { accountId: 'acc_reauth' },
        hash: 'reconnect-acc_reauth',
      },
    });
    expect(items[1]).toMatchObject({
      id: 'mail:acc_err',
      title: 'work@example.test',
      actionLabel: 'Fix',
      destination: {
        to: '/settings/mail/$accountId',
        params: { accountId: 'acc_err' },
        hash: undefined,
      },
    });
  });

  it('builds DAV/provider sync error alerts and skips actively syncing connections', () => {
    const connections = [
      makeSyncConnection({ id: 'c_ok', state: 'ready' }),
      makeSyncConnection({ id: 'c_running', state: 'error', job_status: 'running' }),
      makeSyncConnection({
        id: 'c_reauth',
        name: 'Google Calendar',
        state: 'reauthorization_required',
        detail: 'Token revoked',
      }),
      makeSyncConnection({
        id: 'c_fail',
        name: 'Team Feed',
        kind: 'ical_feed',
        state: 'error',
        job_status: 'failed',
        detail: 'HTTP 503',
      }),
    ];
    const items = buildSyncConnectionNotifications(connections);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: 'sync:c_reauth',
      group: 'sync',
      title: 'Google Calendar',
      actionLabel: 'Sign in again',
      detail: 'Reauthorize to resume sync · Token revoked',
      destination: { to: '/settings/calendar-contacts/$connectionId', params: { connectionId: 'c_reauth' } },
    });
    expect(items[1]).toMatchObject({
      id: 'sync:c_fail',
      title: 'Team Feed',
      actionLabel: 'Fix',
      detail: 'Sync failed · HTTP 503',
    });
  });

  it('builds unacknowledged Calendar reminder alerts linked to the due occurrence', () => {
    const items = buildCalendarReminderNotifications([
      {
        key: '["evt_1","2027-03-10T10:00:00Z","2027-03-10T09:45:00Z"]',
        due: Date.parse('2027-03-10T09:45:00Z'),
        reminder: {
          event_id: 'evt_1',
          recurrence_id: '2027-03-10T10:00:00Z',
          summary: 'Standup',
          date: '2027-03-10',
          due_at: ['2027-03-10T09:45:00Z'],
        } as components['schemas']['CalendarReminderResource'],
      },
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      group: 'calendar',
      tone: 'info',
      title: 'Standup',
      calendarReminderKey: '["evt_1","2027-03-10T10:00:00Z","2027-03-10T09:45:00Z"]',
      destination: {
        to: '/calendar',
        search: { date: '2027-03-10', view: 'agenda', event: 'evt_1', occurrence: '2027-03-10T10:00:00Z' },
      },
    });
  });

  it('builds unacknowledged Task reminder alerts with Open task destination and subtask parent detail', () => {
    const items = buildTaskReminderNotifications([
      {
        key: '["tsk_1","2027-03-10T10:00:00Z"]',
        due: Date.parse('2027-03-10T10:00:00Z'),
        reminder: {
          task_id: 'tsk_1',
          ref: 'T-12',
          title: 'Send quarterly deck',
          due_date: '2027-03-10',
          due_time: '10:00',
          due_at: '2027-03-10T10:00:00Z',
          url: '/tasks/T-12',
        },
      },
      {
        key: '["tsk_2","2027-03-10T10:05:00Z"]',
        due: Date.parse('2027-03-10T10:05:00Z'),
        reminder: {
          task_id: 'tsk_2',
          ref: 'T-13',
          title: '',
          parent_id: 'tsk_1',
          parent_title: 'Send quarterly deck',
          due_date: '2027-03-10',
          due_at: '2027-03-10T10:05:00Z',
          url: '/tasks/T-13',
        },
      },
    ]);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: 'task-reminder:["tsk_1","2027-03-10T10:00:00Z"]',
      group: 'tasks',
      tone: 'info',
      title: 'Send quarterly deck',
      detail: 'Task reminder',
      actionLabel: 'Open task',
      taskReminderKey: '["tsk_1","2027-03-10T10:00:00Z"]',
      destination: { to: '/tasks/$taskRef', params: { taskRef: 'T-12' } },
      testID: 'notification-task-reminder-tsk_1',
    });
    expect(items[1]).toMatchObject({
      group: 'tasks',
      title: 'Untitled task',
      detail: 'Task reminder · Send quarterly deck',
      actionLabel: 'Open task',
      destination: { to: '/tasks/$taskRef', params: { taskRef: 'T-13' } },
    });
  });

  it('builds extensible Tasks group notices (e.g. detached event-following tasks for #602)', () => {
    const notices: TaskNotificationNotice[] = [
      {
        id: 'event-deleted:tsk_9',
        revision: 'v3',
        taskID: 'tsk_9',
        taskRef: 'T-09',
        title: 'Prepare board slides',
        detail: 'Its event was deleted',
      },
    ];
    const items = buildTaskNoticeNotifications(notices);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'tasks:event-deleted:tsk_9',
      revision: 'v3',
      group: 'tasks',
      tone: 'warn',
      title: 'Prepare board slides',
      detail: 'Its event was deleted',
      actionLabel: 'Open task',
      destination: { to: '/tasks/$taskRef', params: { taskRef: 'T-09' } },
      testID: 'notification-task-tsk_9',
    });
  });

  it('publishes and clears extensible Tasks group notices per user and source', () => {
    const userID = 'usr_task_slot_test';
    clearTaskNotifications(userID, 'event-deleted');
    expect(readTaskNotificationsSnapshot(userID)).toEqual({ notices: [], loadedPrefixes: [] });

    publishTaskNotifications(userID, 'event-deleted', [
      {
        id: 'tsk_22',
        revision: '2',
        taskID: 'tsk_22',
        taskRef: 'T-22',
        title: 'Buy flowers',
        detail: 'Its event was deleted',
      },
      {
        id: 'event-deleted:tsk_23',
        revision: '1',
        taskID: 'tsk_23',
        taskRef: 'T-23',
        title: 'Book venue',
        detail: 'Its event was deleted',
      },
    ]);
    const snapshot = readTaskNotificationsSnapshot(userID);
    expect(snapshot).toEqual({
      notices: [
        expect.objectContaining({
          id: 'tasks:event-deleted:tsk_22',
          taskRef: 'T-22',
          detail: 'Its event was deleted',
        }),
        expect.objectContaining({
          id: 'tasks:event-deleted:tsk_23',
          taskRef: 'T-23',
          detail: 'Its event was deleted',
        }),
      ],
      loadedPrefixes: ['tasks:event-deleted:'],
    });

    // Publishing empty list clears notices while keeping the source registered.
    publishTaskNotifications(userID, 'event-deleted', []);
    const afterClear = readTaskNotificationsSnapshot(userID);
    expect(afterClear).toEqual({
      notices: [],
      loadedPrefixes: ['tasks:event-deleted:'],
    });

    clearTaskNotifications(userID, 'event-deleted');
    expect(readTaskNotificationsSnapshot(userID)).toEqual({ notices: [], loadedPrefixes: [] });
  });
});

describe('notification filtering, grouping, tone, and dismissal pruning', () => {
  const sampleItems: NotificationItem[] = [
    {
      id: 'admin:insecure-http',
      revision: 'insecure-http',
      group: 'admin',
      tone: 'warn',
      title: 'Insecure HTTP',
      detail: 'Use HTTPS',
      actionLabel: 'System overview',
      destination: { to: '/admin/system' },
      dismissible: false,
    },
    {
      id: 'storage:workspace',
      revision: 'warning',
      group: 'storage',
      tone: 'warn',
      title: 'Approaching storage threshold',
      detail: 'Near limit',
      actionLabel: 'Review storage',
      destination: { to: '/settings/storage' },
    },
    {
      id: 'mail:acc_1',
      revision: 'reauthorization_required:Bad pass',
      group: 'sync',
      tone: 'error',
      title: 'Work',
      detail: 'Bad pass',
      actionLabel: 'Reconnect',
      destination: { to: '/settings/mail/$accountId', params: { accountId: 'acc_1' }, hash: 'reconnect-acc_1' },
    },
    {
      id: 'calendar:k1',
      revision: '123',
      group: 'calendar',
      tone: 'info',
      title: 'Design sync',
      detail: 'Calendar reminder',
      actionLabel: 'Open event',
      destination: { to: '/calendar', search: { date: '2027-03-10', view: 'agenda', event: 'e1' } },
      calendarReminderKey: 'k1',
    },
    {
      id: 'task-reminder:tk1',
      revision: '456',
      group: 'tasks',
      tone: 'info',
      title: 'Submit invoice',
      detail: 'Task reminder',
      actionLabel: 'Open task',
      destination: { to: '/tasks/$taskRef', params: { taskRef: 'T-04' } },
      taskReminderKey: 'tk1',
    },
    {
      id: 'tasks:event-deleted:tsk_9',
      revision: 'v1',
      group: 'tasks',
      tone: 'warn',
      title: 'Prep meeting notes',
      detail: 'Its event was deleted',
      actionLabel: 'Open task',
      destination: { to: '/tasks/$taskRef', params: { taskRef: 'T-09' } },
    },
  ];

  it('orders groups cleanly: Mail, Calendar reminders, Tasks, Sync errors, Storage, Admin', () => {
    const mailApproval: NotificationItem = {
      id: 'mail-approval:obx_1',
      revision: '"obx_1-1":active',
      group: 'mail',
      tone: 'warn',
      title: 'Approve email',
      detail: 'Queued by Claude Desktop · To alice@example.test',
      actionLabel: 'Review in Outbox',
      destination: { to: '/mail', search: { view: 'outbox' } },
    };
    const groups = groupNotifications([...sampleItems, mailApproval]);
    expect(groups.map((g) => [g.id, g.label])).toEqual([
      ['mail', 'Mail'],
      ['calendar', 'Calendar reminders'],
      ['tasks', 'Tasks'],
      ['sync', 'Sync errors'],
      ['storage', 'Storage'],
      ['admin', 'Admin'],
    ]);
  });

  it('filters dismissed items matching the same revision, excludes reminders from restorable Bell notices, ignores non-dismissible items, and resurfaces escalated items', () => {
    const dismissed = {
      'admin:insecure-http': 'insecure-http',
      'storage:workspace': 'warning',
      'mail:acc_1': 'error:old error',
      'task-reminder:tk1': '456',
      'tasks:event-deleted:tsk_9': 'v1',
    };
    const { active, dismissedCount, restorableIDs } = filterDismissedNotifications(sampleItems, dismissed);
    expect(dismissedCount).toBe(2);
    expect(restorableIDs).toEqual(['storage:workspace', 'tasks:event-deleted:tsk_9']);
    expect(active.map((i) => i.id)).toEqual([
      'admin:insecure-http',
      'mail:acc_1',
      'calendar:k1',
    ]);
  });

  it('excludes non-dismissible items when building server dismissal upsert payloads and preserves notification tags', () => {
    const insecureHTTP = sampleItems[0]!;
    const workspaceStorage = sampleItems[1]!;
    const calendarItem: NotificationItem = {
      ...sampleItems[3]!,
      notificationTag: 'outpost-calendar-e1',
    };

    expect(buildNotificationDismissalInputs([insecureHTTP])).toEqual([]);
    expect(buildNotificationDismissalInputs([insecureHTTP, workspaceStorage, calendarItem])).toEqual([
      { item_id: 'storage:workspace', revision: 'warning' },
      { item_id: 'calendar:k1', revision: '123', notification_tag: 'outpost-calendar-e1' },
    ]);
  });

  it('computes the highest attention tone across active alerts', () => {
    expect(highestNotificationTone([])).toBeNull();
    expect(highestNotificationTone([sampleItems[3]!])).toBe('info');
    expect(highestNotificationTone([sampleItems[3]!, sampleItems[1]!])).toBe('warn');
    expect(highestNotificationTone(sampleItems)).toBe('error');
  });

  it('prunes cleared state-based Bell dismissals only when loaded data is newer, and never prunes event items or revision changes', () => {
    const t0 = Date.parse('2026-12-15T12:00:00Z');
    const t1 = Date.parse('2026-12-15T12:00:05Z');
    const t2 = Date.parse('2026-12-15T12:00:10Z');
    const dismissals = [
      { item_id: 'storage:workspace', dismissed_at: '2026-12-15T12:00:05Z' },
      { item_id: 'mail:acc_old', dismissed_at: '2026-12-15T12:00:05Z' },
      { item_id: 'mail-follow-up:mfu_1', dismissed_at: '2026-12-15T12:00:05Z' },
      { item_id: 'mail-approval:mob_1', dismissed_at: '2026-12-15T12:00:05Z' },
      { item_id: 'mail-rule-run:mrr_1', dismissed_at: '2026-12-15T12:00:05Z' },
      { item_id: 'calendar:["evt_1","","2027-03-10T09:45:00Z"]', dismissed_at: '2026-12-15T12:00:05Z' },
      { item_id: 'task-reminder:["tsk_1","2027-03-10T10:00:00Z"]', dismissed_at: '2026-12-15T12:00:05Z' },
    ];
    // Storage cleared and freshly loaded after dismissal -> only storage:workspace is pruned; event items stay untouched.
    expect(
      staleDismissedIDsForLoadedSources(
        dismissals,
        [{ prefix: 'storage:workspace', updatedAt: t2 }],
        [],
      ),
    ).toEqual(['storage:workspace']);
    // Stale source cache (fetched BEFORE another device's dismissal) must NOT delete that dismissal.
    expect(
      staleDismissedIDsForLoadedSources(
        dismissals,
        [{ prefix: 'storage:workspace', updatedAt: t0 }],
        [],
      ),
    ).toEqual([]);
    // Exact timestamp match (same-second fetch after dismissal) is safe to prune.
    expect(
      staleDismissedIDsForLoadedSources(
        dismissals,
        [{ prefix: 'storage:workspace', updatedAt: t1 }],
        [],
      ),
    ).toEqual(['storage:workspace']);
    // When storage:workspace is still active (even at an escalated revision), do not delete the dismissal row;
    // revision mismatch resurfaces via filterDismissedNotifications without racing a newer dismissal on another device.
    expect(
      staleDismissedIDsForLoadedSources(
        dismissals,
        [{ prefix: 'storage:workspace', updatedAt: t2 }],
        [sampleItems[1]!],
      ),
    ).toEqual([]);
    expect(
      staleDismissedIDsForLoadedSources(
        dismissals,
        [{ prefix: 'storage:workspace', updatedAt: t2 }],
        [{ ...sampleItems[1]!, revision: 'exceeded' }],
      ),
    ).toEqual([]);
  });

  it('builds dismissible Mail group notifications for completed and failed background rule runs', () => {
    const runs: MailRuleRun[] = [
      {
        id: 'mrr_01',
        rule_id: 'mrl_01',
        rule_name: 'File receipts',
        dest_folder_id: 'mfl_00000000-0000-7000-8000-000000000001',
        dest_folder_name: 'Receipts',
        status: 'completed',
        applied_count: 248,
        skipped_count: 2,
        completed_at: '2026-12-15T12:00:00Z',
        created_at: '2026-12-15T11:59:00Z',
      },
      {
        id: 'mrr_02',
        rule_name: 'Archive newsletters',
        status: 'completed',
        applied_count: 1,
        skipped_count: 0,
        completed_at: '2026-12-15T12:01:00Z',
        created_at: '2026-12-15T12:00:00Z',
      },
      {
        id: 'mrr_03',
        rule_name: 'Zero matches',
        status: 'completed',
        applied_count: 0,
        skipped_count: 0,
        completed_at: '2026-12-15T12:02:00Z',
        created_at: '2026-12-15T12:01:00Z',
      },
      {
        id: 'mrr_04',
        rule_name: 'Broken rule',
        dest_folder_id: 'mfl_00000000-0000-7000-8000-000000000001',
        dest_folder_name: 'Receipts',
        status: 'failed',
        applied_count: 200,
        skipped_count: 0,
        completed_at: '2026-12-15T12:03:00Z',
        created_at: '2026-12-15T12:02:00Z',
      },
    ];

    const items = buildMailRuleRunNotifications(runs);
    expect(items).toHaveLength(4);
    expect(items[0]).toMatchObject({
      id: 'mail-rule-run:mrr_01',
      revision: 'completed:2026-12-15T12:00:00Z',
      group: 'mail',
      tone: 'info',
      title: 'Rule "File receipts" finished',
      detail: 'Applied to 248 messages (2 skipped)',
      actionLabel: 'Open Receipts',
      destination: { to: '/mail', search: { folder: 'mfl_00000000-0000-7000-8000-000000000001' } },
      testID: 'notification-mail-rule-run-mrr_01',
    });
    expect(isNotificationDismissible(items[0]!)).toBe(true);
    expect(items[1]).toMatchObject({
      id: 'mail-rule-run:mrr_02',
      group: 'mail',
      tone: 'info',
      detail: 'Applied to 1 message',
      actionLabel: 'View rules',
      destination: { to: '/settings/mail', hash: 'mail-rules' },
    });
    expect(items[2]).toMatchObject({
      id: 'mail-rule-run:mrr_03',
      detail: 'No Inbox messages matched.',
      destination: { to: '/settings/mail', hash: 'mail-rules' },
    });
    expect(items[3]).toMatchObject({
      id: 'mail-rule-run:mrr_04',
      group: 'mail',
      tone: 'error',
      title: 'Rule "Broken rule" failed',
      detail: 'Stopped after applying to 200 messages. Run again from Rules if needed.',
      actionLabel: 'View rules',
      destination: { to: '/settings/mail', hash: 'mail-rules' },
    });
  });

  it('builds due Follow-up Reminder entries in the Mail group with Follow-ups deep-link and OS notification tag', () => {
    const dueItems: components['schemas']['MailFollowUpResource'][] = [
      {
        id: 'mfu_01',
        account_id: 'mac_1',
        thread_id: 'thr_1',
        sent_message_id: 'msg_1',
        remind_at: '2026-12-16T14:00:00Z',
        status: 'due',
        subject: 'Q4 contract review',
        to: [{ name: 'Alex Rivera', address: 'alex@partner.example' }],
        created_at: '2026-12-14T14:00:00Z',
        updated_at: '2026-12-16T14:00:00Z',
      },
      {
        id: 'mfu_pending',
        account_id: 'mac_1',
        thread_id: 'thr_2',
        sent_message_id: 'msg_2',
        remind_at: '2026-12-20T14:00:00Z',
        status: 'pending',
        subject: 'Still waiting',
        to: [{ address: 'bob@partner.example' }],
        created_at: '2026-12-14T14:00:00Z',
        updated_at: '2026-12-14T14:00:00Z',
      },
    ];

    const grouped = buildMailFollowUpNotifications(dueItems, true);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]).toMatchObject({
      id: 'mail-follow-up:mfu_01',
      revision: '2026-12-16T14:00:00Z:due',
      group: 'mail',
      tone: 'info',
      title: 'Q4 contract review',
      detail: 'Follow-up due · No reply from Alex Rivera',
      actionLabel: 'Open follow-up',
      destination: { to: '/mail', search: { view: 'follow_ups', message: 'thr_1' } },
      testID: 'notification-mail-follow-up-mfu_01',
      notificationTag: 'outpost-mail-followup-mfu_01',
    });

    const ungrouped = buildMailFollowUpNotifications(dueItems, false);
    expect(ungrouped[0]?.destination).toEqual({
      to: '/mail',
      search: { view: 'follow_ups', message: 'msg_1' },
    });

    expect(buildNotificationDismissalInputs(grouped)).toEqual([
      {
        item_id: 'mail-follow-up:mfu_01',
        revision: '2026-12-16T14:00:00Z:due',
        notification_tag: 'outpost-mail-followup-mfu_01',
      },
    ]);
  });

  it('builds non-dismissible revoked alert and revision-dismissible plain-text operator notices for Admin mobile push', () => {
    expect(buildAdminMobilePushNotifications(undefined)).toEqual([]);
    expect(buildAdminMobilePushNotifications({
      status: 'disabled',
      managed_by_config: false,
      locked: false,
      contact_email: '',
      contact_email_locked: false,
      using_custom_relay: false,
      notices: [],
    })).toEqual([]);

    const revoked = buildAdminMobilePushNotifications({
      status: 'revoked',
      managed_by_config: false,
      locked: false,
      contact_email: 'ops@example.test',
      contact_email_locked: false,
      using_custom_relay: false,
      relay_instance_id: 'rly_123',
      revoked_at: '2026-12-20T18:00:00Z',
      revoked_reason: 'Repeated rate-limit violations <script>alert(1)</script>.',
      notices: [],
    });
    expect(revoked).toHaveLength(1);
    expect(revoked[0]).toMatchObject({
      id: 'admin:mobile-push-revoked',
      group: 'admin',
      tone: 'error',
      title: 'Mobile push access revoked',
      destination: { to: '/admin/general', hash: 'mobile-push' },
      testID: 'notification-admin-mobile-push-revoked',
      dismissible: false,
    });
    expect(revoked[0]!.detail).toContain('Repeated rate-limit violations <script>alert(1)</script>.');
    expect(isNotificationDismissible(revoked[0]!)).toBe(false);
    expect(buildNotificationDismissalInputs(revoked)).toEqual([]);

    // Generic relay wire text does not repeat itself awkwardly in the Bell detail.
    const genericRevoked = buildAdminMobilePushNotifications({
      status: 'revoked',
      managed_by_config: false,
      locked: false,
      contact_email: '',
      contact_email_locked: false,
      using_custom_relay: false,
      relay_instance_id: 'rly_123',
      revoked_at: '2026-12-20T18:00:00Z',
      revoked_reason: 'instance has been revoked',
      notices: [],
    });
    expect(genericRevoked[0]!.detail).toBe(
      'Mobile push access was revoked by the Push Relay. Delivery retries are halted.',
    );

    // Even if a dismissal map contains the ID, non-dismissible items stay active.
    const filteredRevoked = filterDismissedNotifications(revoked, {
      'admin:mobile-push-revoked': revoked[0]!.revision,
    });
    expect(filteredRevoked.active).toHaveLength(1);
    expect(filteredRevoked.dismissedCount).toBe(0);

    // Operator notices are dismissible by revision, capped at 5, skip empty text,
    // and keep both item_id (<= 256 bytes) and revision (<= 512 bytes) within server limits.
    const longUnicodeText = '⚠️'.repeat(250); // 500 UTF-16 code units, >1000 UTF-8 bytes
    const longUnicodeID = '📢'.repeat(80); // 80 emojis = 320 UTF-8 bytes (> 256-byte item_id cap)
    const noticedV1 = buildAdminMobilePushNotifications({
      status: 'enabled',
      managed_by_config: false,
      locked: false,
      contact_email: '',
      contact_email_locked: false,
      using_custom_relay: false,
      relay_instance_id: 'rly_123',
      notices: [
        { id: 'n-1', text: 'Maintenance <b>window</b> at 03:00 UTC.', published_at: '2026-12-20T01:00:00Z' },
        { id: longUnicodeID, text: longUnicodeText, published_at: '2026-12-20T01:05:00Z' },
        { id: 'n-blank', text: '   ', published_at: '2026-12-20T01:06:00Z' },
        { id: 'n-3', text: 'Notice 3', published_at: '2026-12-20T01:07:00Z' },
        { id: 'n-4', text: 'Notice 4', published_at: '2026-12-20T01:08:00Z' },
        { id: 'n-5', text: 'Notice 5', published_at: '2026-12-20T01:09:00Z' },
        { id: 'n-6', text: 'Notice 6 should be capped', published_at: '2026-12-20T01:10:00Z' },
      ],
    });
    expect(noticedV1).toHaveLength(5);
    expect(noticedV1[0]!.id).toBe(`${ADMIN_MOBILE_PUSH_NOTICE_PREFIX}n-1`);
    expect(noticedV1[1]!.id.startsWith(`${ADMIN_MOBILE_PUSH_NOTICE_PREFIX}h:`)).toBe(true);
    expect(new TextEncoder().encode(noticedV1[1]!.id).length).toBeLessThanOrEqual(256);
    expect(new TextEncoder().encode(noticedV1[1]!.revision).length).toBeLessThanOrEqual(512);
    expect(noticedV1.slice(2).map((n) => n.id)).toEqual([
      `${ADMIN_MOBILE_PUSH_NOTICE_PREFIX}n-3`,
      `${ADMIN_MOBILE_PUSH_NOTICE_PREFIX}n-4`,
      `${ADMIN_MOBILE_PUSH_NOTICE_PREFIX}n-5`,
    ]);
    expect(noticedV1[0]).toMatchObject({
      id: `${ADMIN_MOBILE_PUSH_NOTICE_PREFIX}n-1`,
      group: 'admin',
      tone: 'info',
      title: 'Push Relay notice',
      detail: 'Maintenance <b>window</b> at 03:00 UTC.',
      destination: { to: '/admin/general', hash: 'mobile-push' },
      testID: 'notification-admin-mobile-push-notice-n-1',
    });
    expect(isNotificationDismissible(noticedV1[0]!)).toBe(true);

    // Dismissing v1 hides it, while a new revision for the same notice ID resurfaces it.
    const dismissedV1 = { [noticedV1[0]!.id]: noticedV1[0]!.revision };
    expect(filterDismissedNotifications([noticedV1[0]!], dismissedV1).active).toEqual([]);
    const noticedV2 = buildAdminMobilePushNotifications({
      status: 'enabled',
      managed_by_config: false,
      locked: false,
      contact_email: '',
      contact_email_locked: false,
      using_custom_relay: false,
      relay_instance_id: 'rly_123',
      notices: [
        { id: 'n-1', text: 'Updated maintenance window at 04:00 UTC.', published_at: '2026-12-20T02:00:00Z' },
      ],
    });
    expect(noticedV2[0]!.revision).not.toBe(noticedV1[0]!.revision);
    expect(filterDismissedNotifications(noticedV2, dismissedV1).active).toHaveLength(1);

    // Retired operator notices prune stale dismissals using the shared prefix constant.
    expect(
      staleDismissedIDsForLoadedSources(
        [{ item_id: noticedV1[0]!.id, dismissed_at: '2026-12-20T01:05:00Z' }],
        [{ prefix: ADMIN_MOBILE_PUSH_NOTICE_PREFIX, updatedAt: Date.parse('2026-12-20T03:00:00Z') }],
        [],
      ),
    ).toEqual([noticedV1[0]!.id]);
  });
});
