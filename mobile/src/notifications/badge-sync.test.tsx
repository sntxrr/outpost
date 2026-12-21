import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { AppState } from 'react-native';

import { createMemoryOutpostPushBridge } from '../../modules/outpost-push/src';
import { SHELL_BADGE_QUERY_KEYS, type ShellBadgeMode } from '../navigation/badge-counts';
import {
  computeOsBadgeCount,
  createBadgeSyncController,
  OsBadgeSyncBridge,
} from './badge-sync';

function createFakeBadgeApiClient(options: {
  readonly badgeMode: ShellBadgeMode;
  readonly mailUnread: number;
  readonly excludedUnread?: number;
  readonly tasksDue: number;
}): OutpostApiClient {
  return {
    GET: jest.fn(async (routePath: string) => {
      if (routePath === '/api/v1/me/preferences') {
        return {
          response: { ok: true, status: 200 },
          data: {
            badge_mode: options.badgeMode,
            calendar_timezone: 'UTC',
          },
        };
      }
      if (routePath === '/api/v1/mail/accounts') {
        return {
          response: { ok: true, status: 200 },
          data: {
            items: [
              { id: 'acc_primary', include_in_all_inboxes: true },
              { id: 'acc_muted', include_in_all_inboxes: false },
            ],
          },
        };
      }
      if (routePath === '/api/v1/mail/folders') {
        return {
          response: { ok: true, status: 200 },
          data: {
            items: [
              { account_id: 'acc_primary', role: 'inbox', unread_count: options.mailUnread },
              {
                account_id: 'acc_muted',
                role: 'inbox',
                unread_count: options.excludedUnread ?? 9,
              },
              { account_id: 'acc_primary', role: 'sent', unread_count: 5 },
            ],
          },
        };
      }
      if (routePath === '/api/v1/tasks/counts') {
        return {
          response: { ok: true, status: 200 },
          data: {
            today_count: options.tasksDue,
            due_today_count: options.tasksDue,
            overdue_count: 0,
          },
        };
      }
      throw new Error(`Unexpected GET ${routePath}`);
    }),
  } as unknown as OutpostApiClient;
}

describe('OS home-screen badge sync (#1182)', () => {
  it('computes exact mailUnread + tasksDue for Count mode and 0 for Dot and Off modes', () => {
    expect(computeOsBadgeCount({ mode: 'count', mailUnread: 7, tasksDue: 3 })).toBe(10);
    expect(computeOsBadgeCount({ mode: 'count', mailUnread: 0, tasksDue: 0 })).toBe(0);
    expect(computeOsBadgeCount({ mode: 'count', mailUnread: -2, tasksDue: 4.9 })).toBe(4);
    expect(computeOsBadgeCount({ mode: 'dot', mailUnread: 7, tasksDue: 3 })).toBe(0);
    expect(computeOsBadgeCount({ mode: 'off', mailUnread: 7, tasksDue: 3 })).toBe(0);
  });

  it('deduplicates repeated identical counts and supports forced re-sync on controller', async () => {
    const pushBridge = createMemoryOutpostPushBridge();
    const setBadgeSpy = jest.spyOn(pushBridge, 'setBadgeCount');
    const controller = createBadgeSyncController({ pushBridge });

    await controller.sync({ mode: 'count', mailUnread: 2, tasksDue: 3 });
    await controller.sync({ mode: 'count', mailUnread: 4, tasksDue: 1 }); // same total (5)
    expect(setBadgeSpy).toHaveBeenCalledTimes(1);
    expect(setBadgeSpy).toHaveBeenLastCalledWith(5);
    expect(pushBridge.getBadgeCountSnapshot()).toBe(5);

    await controller.sync({ mode: 'dot', mailUnread: 4, tasksDue: 1 });
    expect(setBadgeSpy).toHaveBeenCalledTimes(2);
    expect(setBadgeSpy).toHaveBeenLastCalledWith(0);
    expect(pushBridge.getBadgeCountSnapshot()).toBe(0);

    await controller.sync({ mode: 'dot', mailUnread: 4, tasksDue: 1 }, { force: true });
    expect(setBadgeSpy).toHaveBeenCalledTimes(3);
  });

  it('connects useShellBadgeCounts to native setBadgeCount for Count, Dot, and Off modes', async () => {
    const pushBridge = createMemoryOutpostPushBridge({ initialBadgeCount: 99 });
    const setBadgeSpy = jest.spyOn(pushBridge, 'setBadgeCount');
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const countApi = createFakeBadgeApiClient({
      badgeMode: 'count',
      mailUnread: 6,
      excludedUnread: 12,
      tasksDue: 4,
    });

    const rendered = await render(
      <QueryClientProvider client={queryClient}>
        <OsBadgeSyncBridge pushBridge={pushBridge} apiClient={countApi} timeZone="UTC" />
      </QueryClientProvider>,
    );

    // Count mode sets exact mailUnread (6, excluding muted account) + tasksDue (4) = 10
    await waitFor(() => {
      expect(pushBridge.getBadgeCountSnapshot()).toBe(10);
    });
    // Must not have flashed 0 while initial queries were still in flight.
    expect(setBadgeSpy).toHaveBeenCalledWith(10);
    expect(setBadgeSpy).not.toHaveBeenCalledWith(0);

    // Switching Workspace badge_mode to Dot resets iOS home screen badge to 0.
    const dotApi = createFakeBadgeApiClient({
      badgeMode: 'dot',
      mailUnread: 6,
      tasksDue: 4,
    });
    queryClient.setQueryData(SHELL_BADGE_QUERY_KEYS.preferences, {
      badge_mode: 'dot',
      calendar_timezone: 'UTC',
    });
    await rendered.rerender(
      <QueryClientProvider client={queryClient}>
        <OsBadgeSyncBridge pushBridge={pushBridge} apiClient={dotApi} timeZone="UTC" />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(pushBridge.getBadgeCountSnapshot()).toBe(0);
    });

    // Switching back to Count with updated unread count updates native badge again.
    queryClient.setQueryData(SHELL_BADGE_QUERY_KEYS.preferences, {
      badge_mode: 'count',
      calendar_timezone: 'UTC',
    });
    queryClient.setQueryData(SHELL_BADGE_QUERY_KEYS.taskCounts('UTC'), {
      today_count: 2,
    });
    await rendered.rerender(
      <QueryClientProvider client={queryClient}>
        <OsBadgeSyncBridge pushBridge={pushBridge} apiClient={countApi} timeZone="UTC" />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(pushBridge.getBadgeCountSnapshot()).toBe(8);
    });

    // Switching to Off resets badge to 0.
    queryClient.setQueryData(SHELL_BADGE_QUERY_KEYS.preferences, {
      badge_mode: 'off',
      calendar_timezone: 'UTC',
    });
    await waitFor(() => {
      expect(pushBridge.getBadgeCountSnapshot()).toBe(0);
    });

    await rendered.unmount();
    queryClient.clear();
  });

  it('does not call setBadgeCount when disabled (signed out)', async () => {
    const pushBridge = createMemoryOutpostPushBridge({ initialBadgeCount: 0 });
    const setBadgeSpy = jest.spyOn(pushBridge, 'setBadgeCount');
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const rendered = await render(
      <QueryClientProvider client={queryClient}>
        <OsBadgeSyncBridge
          pushBridge={pushBridge}
          enabled={false}
          counts={{ mode: 'count', mailUnread: 5, tasksDue: 2 }}
        />
      </QueryClientProvider>,
    );

    expect(setBadgeSpy).not.toHaveBeenCalled();

    await rendered.unmount();
    queryClient.clear();
  });

  it('forces OS badge reconciliation on foreground resume even when JS counts did not change (L2)', async () => {
    let appStateListener: ((state: string) => void) | null = null;
    const addListenerSpy = jest
      .spyOn(AppState, 'addEventListener')
      .mockImplementation((_type, listener) => {
        appStateListener = listener as (state: string) => void;
        return { remove: jest.fn() };
      });

    try {
      const pushBridge = createMemoryOutpostPushBridge();
      const setBadgeSpy = jest.spyOn(pushBridge, 'setBadgeCount');
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: 0 } },
      });

      const rendered = await render(
        <QueryClientProvider client={queryClient}>
          <OsBadgeSyncBridge
            pushBridge={pushBridge}
            counts={{ mode: 'count', mailUnread: 3, tasksDue: 2 }}
          />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(setBadgeSpy).toHaveBeenCalledTimes(1);
        expect(pushBridge.getBadgeCountSnapshot()).toBe(5);
      });

      // Simulate native background APNs payload mutating the OS badge while app was backgrounded.
      await pushBridge.setBadgeCount(9);
      setBadgeSpy.mockClear();

      await act(async () => {
        appStateListener?.('active');
      });

      await waitFor(() => {
        expect(setBadgeSpy).toHaveBeenCalledWith(5);
        expect(pushBridge.getBadgeCountSnapshot()).toBe(5);
      });

      await rendered.unmount();
      queryClient.clear();
    } finally {
      addListenerSpy.mockRestore();
    }
  });
});
