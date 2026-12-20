import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { AppState, Text, type AppStateStatus } from 'react-native';

import {
  invalidateQueriesForChanges,
  invalidateQueriesForOperationalEvent,
} from '../sync/invalidation';
import {
  SHELL_BADGE_QUERY_KEYS,
  computeMailInboxUnreadCount,
  computeTasksDueCountFromCounts,
  formatShellBadge,
  formatShellBadgeAccessibilityLabel,
  msUntilNextLocalMidnight,
  resolveShellBadgeMode,
  todayDateKeyForBadges,
  useShellBadgeCounts,
  type UseShellBadgeCountsOptions,
} from './badge-counts';

describe('badge-counts pure helpers', () => {
  describe('resolveShellBadgeMode', () => {
    it('honors badge_mode and falls back to legacy aliases and server default dot', () => {
      expect(resolveShellBadgeMode({ badge_mode: 'count' })).toBe('count');
      expect(resolveShellBadgeMode({ badge_mode: 'dot' })).toBe('dot');
      expect(resolveShellBadgeMode({ badge_mode: 'off' })).toBe('off');
      expect(resolveShellBadgeMode({ mail_badge_mode: 'count' })).toBe('count');
      expect(resolveShellBadgeMode({ tasks_badge_mode: 'off' })).toBe('off');
      expect(resolveShellBadgeMode({})).toBe('dot');
      expect(resolveShellBadgeMode(null)).toBe('dot');
      expect(resolveShellBadgeMode(undefined)).toBe('dot');
      expect(
        resolveShellBadgeMode({
          badge_mode: 'invalid' as unknown as 'dot',
          mail_badge_mode: 'count',
        }),
      ).toBe('count');
    });
  });

  describe('computeMailInboxUnreadCount', () => {
    const accounts = [
      { id: 'mac_work', include_in_all_inboxes: true },
      { id: 'mac_personal', include_in_all_inboxes: true },
      { id: 'mac_archive_only', include_in_all_inboxes: false },
    ];

    const folders = [
      { id: 'mfl_1', account_id: 'mac_work', role: 'inbox', unread_count: 7 },
      { id: 'mfl_2', account_id: 'mac_work', role: 'archive', unread_count: 42 },
      { id: 'mfl_3', account_id: 'mac_personal', role: 'inbox', unread_count: 5 },
      { id: 'mfl_4', account_id: 'mac_personal', role: 'spam', unread_count: 99 },
      { id: 'mfl_5', account_id: 'mac_archive_only', role: 'inbox', unread_count: 13 },
    ];

    it('sums unread Inbox counts only across accounts included in All Inboxes', () => {
      expect(computeMailInboxUnreadCount(folders, accounts)).toBe(12);
    });

    it('returns 0 when an empty account list is explicitly provided', () => {
      expect(computeMailInboxUnreadCount(folders, [])).toBe(0);
    });

    it('sums all Inbox folders when accounts metadata is omitted', () => {
      expect(computeMailInboxUnreadCount(folders)).toBe(25);
    });

    it('clamps negative and non-finite folder unread counts to 0', () => {
      expect(
        computeMailInboxUnreadCount(
          [
            { account_id: 'mac_work', role: 'inbox', unread_count: -4 },
            { account_id: 'mac_work', role: 'inbox', unread_count: Number.NaN },
            { account_id: 'mac_work', role: 'INBOX', unread_count: 3.9 },
          ],
          accounts,
        ),
      ).toBe(3);
    });
  });

  describe('computeTasksDueCountFromCounts', () => {
    it('reads authoritative today_count from /api/v1/tasks/counts and falls back to due_today_count + overdue_count', () => {
      expect(
        computeTasksDueCountFromCounts({
          today_count: 6,
          due_today_count: 2,
          overdue_count: 4,
          upcoming_count: 9,
        }),
      ).toBe(6);

      expect(
        computeTasksDueCountFromCounts({
          due_today_count: 3,
          overdue_count: 5,
        }),
      ).toBe(8);

      expect(computeTasksDueCountFromCounts({ today_count: -2 })).toBe(0);
      expect(computeTasksDueCountFromCounts(null)).toBe(0);
    });
  });

  describe('formatShellBadge & formatShellBadgeAccessibilityLabel', () => {
    it('formats dot, count (with 99+ cap), off, and zero states identically to web', () => {
      expect(formatShellBadge(0, 'dot')).toEqual({ kind: 'none' });
      expect(formatShellBadge(0, 'count')).toEqual({ kind: 'none' });
      expect(formatShellBadge(-5, 'count')).toEqual({ kind: 'none' });
      expect(formatShellBadge(5, 'off')).toEqual({ kind: 'none' });

      expect(formatShellBadge(1, 'dot')).toEqual({ kind: 'dot' });
      expect(formatShellBadge(150, 'dot')).toEqual({ kind: 'dot' });

      expect(formatShellBadge(1, 'count')).toEqual({ kind: 'count', count: 1, label: '1' });
      expect(formatShellBadge(99, 'count')).toEqual({ kind: 'count', count: 99, label: '99' });
      expect(formatShellBadge(100, 'count')).toEqual({ kind: 'count', count: 100, label: '99+' });
      expect(formatShellBadge(420, 'count')).toEqual({ kind: 'count', count: 420, label: '99+' });
    });

    it('builds accessible labels for Mail, Tasks, and Workbench across all badge modes', () => {
      expect(formatShellBadgeAccessibilityLabel('Email', 'mail', 0, 'count')).toBe('Email');
      expect(formatShellBadgeAccessibilityLabel('Email', 'mail', 5, 'off')).toBe('Email');
      expect(formatShellBadgeAccessibilityLabel('Email', 'mail', 5, 'dot')).toBe(
        'Email, unread mail',
      );
      expect(formatShellBadgeAccessibilityLabel('Email', 'mail', 5, 'count')).toBe(
        'Email, 5 unread',
      );

      expect(formatShellBadgeAccessibilityLabel('Tasks', 'tasks', 0, 'count')).toBe('Tasks');
      expect(formatShellBadgeAccessibilityLabel('Tasks', 'tasks', 4, 'off')).toBe('Tasks');
      expect(formatShellBadgeAccessibilityLabel('Tasks', 'tasks', 4, 'dot')).toBe(
        'Tasks, tasks due today',
      );
      expect(formatShellBadgeAccessibilityLabel('Tasks', 'tasks', 4, 'count')).toBe(
        'Tasks, 4 due today',
      );

      expect(formatShellBadgeAccessibilityLabel('Workbench', 'workbench', 0, 'count')).toBe(
        'Workbench',
      );
      expect(formatShellBadgeAccessibilityLabel('Workbench', 'workbench', 1, 'count')).toBe(
        'Workbench, 1 task due today',
      );
      expect(formatShellBadgeAccessibilityLabel('Workbench', 'workbench', 3, 'count')).toBe(
        'Workbench, 3 tasks due today',
      );
      expect(formatShellBadgeAccessibilityLabel('Workbench', 'workbench', 3, 'dot')).toBe(
        'Workbench, tasks due today',
      );
      expect(formatShellBadgeAccessibilityLabel('Workbench', 'workbench', 3, 'off')).toBe(
        'Workbench',
      );
    });
  });

  describe('msUntilNextLocalMidnight & todayDateKeyForBadges', () => {
    it('computes milliseconds until 00:00:01 of the next calendar day in standard and DST transitions', () => {
      const lateUtc = new Date('2026-12-20T23:59:30.000Z');
      expect(todayDateKeyForBadges(lateUtc, 'UTC')).toBe('2026-12-20');
      expect(msUntilNextLocalMidnight(lateUtc, 'UTC')).toBe(31_000);

      const afterMidnightUtc = new Date(
        lateUtc.getTime() + msUntilNextLocalMidnight(lateUtc, 'UTC'),
      );
      expect(todayDateKeyForBadges(afterMidnightUtc, 'UTC')).toBe('2026-12-21');

      // DST spring-forward day in America/New_York (2026-03-08 is a 23-hour day)
      const springMorning = new Date('2026-03-08T05:30:00.000Z');
      const springDelay = msUntilNextLocalMidnight(springMorning, 'America/New_York');
      const springTarget = new Date(springMorning.getTime() + springDelay);
      expect(todayDateKeyForBadges(springMorning, 'America/New_York')).toBe('2026-03-08');
      expect(todayDateKeyForBadges(springTarget, 'America/New_York')).toBe('2026-03-09');
      expect(springDelay).toBe((22 * 3600 + 30 * 60 + 1) * 1000);

      // DST fall-back day in America/New_York (2026-11-01 is a 25-hour day)
      const fallMorning = new Date('2026-11-01T04:30:00.000Z');
      const fallDelay = msUntilNextLocalMidnight(fallMorning, 'America/New_York');
      const fallTarget = new Date(fallMorning.getTime() + fallDelay);
      expect(todayDateKeyForBadges(fallMorning, 'America/New_York')).toBe('2026-11-01');
      expect(todayDateKeyForBadges(fallTarget, 'America/New_York')).toBe('2026-11-02');
      expect(fallDelay).toBe((24 * 3600 + 30 * 60 + 1) * 1000);
    });
  });
});

function BadgeProbe(props: UseShellBadgeCountsOptions) {
  const counts = useShellBadgeCounts(props);
  return React.createElement(
    Text,
    { testID: 'badge-probe' },
    `${counts.mode}|${counts.mailUnread}|${counts.tasksDue}|${counts.today}`,
  );
}

describe('useShellBadgeCounts hook, sync invalidation & local midnight rollover', () => {
  afterEach(async () => {
    await cleanup();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('roots query keys under ["mail", ...], ["tasks", ...], and ["me", "preferences"]', () => {
    expect(SHELL_BADGE_QUERY_KEYS.preferences).toEqual(['me', 'preferences']);
    expect(SHELL_BADGE_QUERY_KEYS.mailAccounts[0]).toBe('mail');
    expect(SHELL_BADGE_QUERY_KEYS.mailFolders[0]).toBe('mail');
    expect(SHELL_BADGE_QUERY_KEYS.taskCounts('UTC')).toEqual(['tasks', 'counts', 'UTC']);
  });

  it('returns empty defaults safely without throwing when rendered outside QueryClientProvider', async () => {
    await render(
      React.createElement(BadgeProbe, {
        now: () => new Date('2026-12-20T12:00:00Z'),
        timeZone: 'UTC',
      }),
    );
    expect(screen.getByTestId('badge-probe').props.children).toBe('dot|0|0|2026-12-20');
  });

  it('loads live preferences, Mail unread Inbox count, and Tasks due count and refreshes on SSE/delta invalidations', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    let badgeMode: 'count' | 'dot' | 'off' = 'count';
    let inboxUnread = 4;
    let tasksToday = 3;

    const apiClient = {
      GET: jest.fn(async (path: string) => {
        if (path === '/api/v1/me/preferences') {
          return {
            response: { status: 200, ok: true },
            data: { badge_mode: badgeMode, calendar_timezone: 'UTC' },
          };
        }
        if (path === '/api/v1/mail/accounts') {
          return {
            response: { status: 200, ok: true },
            data: {
              items: [
                { id: 'mac_1', include_in_all_inboxes: true },
                { id: 'mac_2', include_in_all_inboxes: false },
              ],
            },
          };
        }
        if (path === '/api/v1/mail/folders') {
          return {
            response: { status: 200, ok: true },
            data: {
              items: [
                { id: 'mfl_1', account_id: 'mac_1', role: 'inbox', unread_count: inboxUnread },
                { id: 'mfl_2', account_id: 'mac_1', role: 'archive', unread_count: 20 },
                { id: 'mfl_3', account_id: 'mac_2', role: 'inbox', unread_count: 9 },
              ],
            },
          };
        }
        if (path === '/api/v1/tasks/counts') {
          return {
            response: { status: 200, ok: true },
            data: {
              today_count: tasksToday,
              due_today_count: tasksToday,
              overdue_count: 0,
              upcoming_count: 2,
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      }),
    } as unknown as OutpostApiClient;

    try {
      await render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(BadgeProbe, {
            apiClient,
            now: () => new Date('2026-12-20T12:00:00Z'),
            timeZone: 'UTC',
          }),
        ),
      );

      await waitFor(() => {
        expect(screen.getByTestId('badge-probe').props.children).toBe('count|4|3|2026-12-20');
      });

      // SSE mail.counts_updated refreshes Mail unread automatically via ['mail'] invalidation.
      inboxUnread = 11;
      await act(async () => {
        invalidateQueriesForOperationalEvent(queryClient, 'mail.counts_updated', null);
      });
      await waitFor(() => {
        expect(screen.getByTestId('badge-probe').props.children).toBe('count|11|3|2026-12-20');
      });

      // Delta sync task change refreshes Tasks due count via ['tasks'] invalidation.
      tasksToday = 7;
      await act(async () => {
        await invalidateQueriesForChanges(queryClient, [
          {
            seq: 10,
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_1',
            op: 'upsert',
            changed_at: '2026-12-20T12:01:00Z',
          },
        ]);
      });
      await waitFor(() => {
        expect(screen.getByTestId('badge-probe').props.children).toBe('count|11|7|2026-12-20');
      });

      // Delta sync preference change updates badge_mode via ['me', 'preferences'] invalidation.
      badgeMode = 'dot';
      await act(async () => {
        await invalidateQueriesForChanges(queryClient, [
          {
            seq: 11,
            pillar: 'settings',
            resource_type: 'preferences',
            resource_id: 'usr_1',
            op: 'upsert',
            changed_at: '2026-12-20T12:02:00Z',
          },
        ]);
      });
      await waitFor(() => {
        expect(screen.getByTestId('badge-probe').props.children).toBe('dot|11|7|2026-12-20');
      });
    } finally {
      await cleanup();
      queryClient.clear();
    }
  });

  it('skips mail and task badge queries when synced badge_mode is off', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const getSpy = jest.fn(async (path: string) => {
      if (path === '/api/v1/me/preferences') {
        return {
          response: { status: 200, ok: true },
          data: { badge_mode: 'off', calendar_timezone: 'UTC' },
        };
      }
      return { response: { status: 200, ok: true }, data: { items: [] } };
    });

    const apiClient = { GET: getSpy } as unknown as OutpostApiClient;

    try {
      await render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(BadgeProbe, {
            apiClient,
            now: () => new Date('2026-12-20T12:00:00Z'),
            timeZone: 'UTC',
          }),
        ),
      );

      await waitFor(() => {
        expect(screen.getByTestId('badge-probe').props.children).toBe('off|0|0|2026-12-20');
      });

      const calledPaths = getSpy.mock.calls.map((call) => call[0]);
      expect(calledPaths).toContain('/api/v1/me/preferences');
      expect(calledPaths).not.toContain('/api/v1/mail/folders');
      expect(calledPaths).not.toContain('/api/v1/tasks/counts');
    } finally {
      await cleanup();
      queryClient.clear();
    }
  });

  it('keeps mailUnread at 0 when /api/v1/mail/accounts fails so excluded accounts never leak into the badge', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const apiClient = {
      GET: jest.fn(async (path: string) => {
        if (path === '/api/v1/me/preferences') {
          return {
            response: { status: 200, ok: true },
            data: { badge_mode: 'count', calendar_timezone: 'UTC' },
          };
        }
        if (path === '/api/v1/mail/accounts') {
          return { response: { status: 500, ok: false }, error: { status: 500 } };
        }
        if (path === '/api/v1/mail/folders') {
          return {
            response: { status: 200, ok: true },
            data: {
              items: [{ id: 'mfl_excluded', account_id: 'mac_excluded', role: 'inbox', unread_count: 19 }],
            },
          };
        }
        if (path === '/api/v1/tasks/counts') {
          return {
            response: { status: 200, ok: true },
            data: { today_count: 3, due_today_count: 3, overdue_count: 0, upcoming_count: 0 },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      }),
    } as unknown as OutpostApiClient;

    try {
      await render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(BadgeProbe, {
            apiClient,
            now: () => new Date('2026-12-20T12:00:00Z'),
            timeZone: 'UTC',
          }),
        ),
      );

      await waitFor(() => {
        expect(screen.getByTestId('badge-probe').props.children).toBe('count|0|3|2026-12-20');
      });
    } finally {
      await cleanup();
      queryClient.clear();
    }
  });

  it('rolls over automatically at local midnight via cleaned-up timer and refreshes on AppState active', async () => {
    jest.useFakeTimers();
    const startMs = new Date('2026-12-20T23:59:55.000Z').getTime();
    jest.setSystemTime(startMs);

    let appStateListener: ((state: AppStateStatus) => void) | null = null;
    const removeListener = jest.fn();
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, handler) => {
      appStateListener = handler;
      return { remove: removeListener };
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    let tasksDueCount = 2;
    let taskCountCalls = 0;

    const apiClient = {
      GET: jest.fn(async (path: string) => {
        if (path === '/api/v1/me/preferences') {
          return {
            response: { status: 200, ok: true },
            data: { badge_mode: 'count', calendar_timezone: 'UTC' },
          };
        }
        if (path === '/api/v1/mail/accounts') {
          return {
            response: { status: 200, ok: true },
            data: { items: [{ id: 'mac_1', include_in_all_inboxes: true }] },
          };
        }
        if (path === '/api/v1/mail/folders') {
          return {
            response: { status: 200, ok: true },
            data: {
              items: [{ id: 'mfl_1', account_id: 'mac_1', role: 'inbox', unread_count: 1 }],
            },
          };
        }
        if (path === '/api/v1/tasks/counts') {
          taskCountCalls += 1;
          return {
            response: { status: 200, ok: true },
            data: {
              today_count: tasksDueCount,
              due_today_count: tasksDueCount,
              overdue_count: 0,
              upcoming_count: 0,
            },
          };
        }
        return { response: { status: 404, ok: false }, error: { status: 404 } };
      }),
    } as unknown as OutpostApiClient;

    try {
      const view = await render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(BadgeProbe, {
            apiClient,
            now: () => new Date(Date.now()),
            timeZone: 'UTC',
          }),
        ),
      );

      await waitFor(() => {
        expect(screen.getByTestId('badge-probe').props.children).toBe('count|1|2|2026-12-20');
      });
      const callsBeforeMidnight = taskCountCalls;

      // Advance fake clock 6 seconds across local midnight (23:59:55 -> 00:00:01).
      tasksDueCount = 5;
      await act(async () => {
        jest.advanceTimersByTime(6_000);
      });

      await waitFor(() => {
        expect(screen.getByTestId('badge-probe').props.children).toBe('count|1|5|2026-12-21');
      });
      expect(taskCountCalls).toBeGreaterThan(callsBeforeMidnight);

      // Simulate device waking from sleep across another midnight via AppState 'active'.
      tasksDueCount = 8;
      jest.setSystemTime(new Date('2026-12-22T08:00:00.000Z').getTime());
      await act(async () => {
        appStateListener?.('active');
      });

      await waitFor(() => {
        expect(screen.getByTestId('badge-probe').props.children).toBe('count|1|8|2026-12-22');
      });

      // Unmount cleans up timer and AppState subscription (zero post-unmount refetches!).
      const clearTimeoutSpy = jest.spyOn(globalThis, 'clearTimeout');
      const callsBeforeUnmount = taskCountCalls;
      await view.unmount();
      queryClient.clear();
      expect(clearTimeoutSpy).toHaveBeenCalled();
      expect(removeListener).toHaveBeenCalled();

      await act(async () => {
        jest.advanceTimersByTime(48 * 60 * 60 * 1000);
      });
      expect(taskCountCalls).toBe(callsBeforeUnmount);
    } finally {
      await cleanup();
      queryClient.clear();
    }
  });
});
