import { describe, expect, it } from 'vitest';
import type { components } from '../api/schema';
import type { MailAccount } from '../mail/api';
import type { OutboxEntry } from '../mail/outbox/outbox-query';
import {
  buildAdminStorageNotifications,
  buildAdminSystemNotifications,
  buildCalendarReminderNotifications,
  buildMailApprovalNotifications,
  buildMailSyncNotifications,
  buildSyncConnectionNotifications,
  buildTaskNoticeNotifications,
  buildTaskReminderNotifications,
  buildWorkspaceStorageNotifications,
  clearTaskNotifications,
  dismissAllNotifications,
  dismissNotification,
  filterDismissedNotifications,
  groupNotifications,
  highestNotificationTone,
  isNotificationDismissible,
  pruneDismissedForLoadedSources,
  publishTaskNotifications,
  readDismissedNotifications,
  readTaskNotificationsSnapshot,
  restoreDismissedNotifications,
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
      destination: { to: '/admin/system' },
      dismissible: false,
    });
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

    // Publishing empty list keeps the source marked loaded so stale dismissals prune.
    publishTaskNotifications(userID, 'event-deleted', []);
    const afterClear = readTaskNotificationsSnapshot(userID);
    expect(afterClear).toEqual({
      notices: [],
      loadedPrefixes: ['tasks:event-deleted:'],
    });
    expect(
      pruneDismissedForLoadedSources(
        { 'tasks:event-deleted:tsk_22': '2', 'admin:insecure-http': 'insecure-http' },
        afterClear.loadedPrefixes,
        [],
      ),
    ).toEqual({ 'admin:insecure-http': 'insecure-http' });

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

  it('orders groups cleanly: Mail approvals, Calendar reminders, Tasks, Sync errors, Storage, Admin', () => {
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
      ['mail', 'Mail approvals'],
      ['calendar', 'Calendar reminders'],
      ['tasks', 'Tasks'],
      ['sync', 'Sync errors'],
      ['storage', 'Storage'],
      ['admin', 'Admin'],
    ]);
  });

  it('filters dismissed items matching the same revision, ignores stale dismissals for non-dismissible items, and resurfaces escalated items', () => {
    const dismissed = {
      'admin:insecure-http': 'insecure-http',
      'storage:workspace': 'warning',
      'mail:acc_1': 'error:old error',
      'task-reminder:tk1': '456',
      'tasks:event-deleted:tsk_9': 'v1',
    };
    const { active, dismissedCount } = filterDismissedNotifications(sampleItems, dismissed);
    expect(dismissedCount).toBe(2);
    expect(active.map((i) => i.id)).toEqual([
      'admin:insecure-http',
      'mail:acc_1',
      'calendar:k1',
      'task-reminder:tk1',
    ]);
  });

  it('refuses to dismiss non-dismissible notifications individually or via dismissAll', () => {
    const userID = 'usr_non_dismissible_test';
    restoreDismissedNotifications(userID);
    const insecureHTTP = sampleItems[0]!;
    const workspaceStorage = sampleItems[1]!;

    dismissNotification(userID, insecureHTTP);
    expect(readDismissedNotifications(userID)).toEqual({});

    dismissAllNotifications(userID, [insecureHTTP, workspaceStorage]);
    expect(readDismissedNotifications(userID)).toEqual({
      'storage:workspace': 'warning',
    });

    const { active, dismissedCount } = filterDismissedNotifications(
      [insecureHTTP, workspaceStorage],
      readDismissedNotifications(userID),
    );
    expect(dismissedCount).toBe(1);
    expect(active.map((item) => item.id)).toEqual(['admin:insecure-http']);

    restoreDismissedNotifications(userID);
    expect(readDismissedNotifications(userID)).toEqual({});
  });

  it('computes the highest attention tone across active alerts', () => {
    expect(highestNotificationTone([])).toBeNull();
    expect(highestNotificationTone([sampleItems[3]!])).toBe('info');
    expect(highestNotificationTone([sampleItems[3]!, sampleItems[1]!])).toBe('warn');
    expect(highestNotificationTone(sampleItems)).toBe('error');
  });

  it('prunes dismissed entries for cleared sources and legacy dismissals of non-dismissible alerts', () => {
    const dismissed = {
      'storage:workspace': 'warning',
      'mail:acc_old': 'error:offline',
      'admin:insecure-http': 'insecure-http',
    };
    // Only storage loaded (and cleared); mail/admin not loaded yet so their dismissals stay intact.
    const afterStorageLoaded = pruneDismissedForLoadedSources(dismissed, ['storage:workspace'], []);
    expect(afterStorageLoaded).toEqual({
      'mail:acc_old': 'error:offline',
      'admin:insecure-http': 'insecure-http',
    });

    // If a dismissible alert is still active with the same revision, nothing is pruned.
    expect(
      pruneDismissedForLoadedSources(
        { 'storage:workspace': 'warning' },
        ['storage:workspace'],
        [sampleItems[1]!],
      ),
    ).toBeNull();

    // A stale saved dismissal for a non-dismissible alert is pruned once its source loads.
    expect(
      pruneDismissedForLoadedSources(
        { 'admin:insecure-http': 'insecure-http' },
        ['admin:insecure-http'],
        [sampleItems[0]!],
      ),
    ).toEqual({});

    // Clearing mail-approval dismissals does not prune unrelated mail: sync dismissals, and vice versa.
    expect(
      pruneDismissedForLoadedSources(
        {
          'mail-approval:obx_done': '"obx_done-1":active',
          'mail:acc_1': 'error:timeout',
        },
        ['mail-approval:'],
        [],
      ),
    ).toEqual({ 'mail:acc_1': 'error:timeout' });
  });
});
