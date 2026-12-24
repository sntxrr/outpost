import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { openCacheDatabase } from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { runTasksBackgroundPrefetch } from '@/sync/tasks-background-prefetch';
import { ThemeProvider } from '@/theme';

import { TasksScreen } from './TasksScreen';
import { resetTasksListPreferences } from './tasks-queries';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

describe('Unvisited Tasks tab offline instant-open (#1326)', () => {
  let tempDir: string;

  beforeEach(async () => {
    resetTasksListPreferences();
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-tasks-offline-open-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('opens an unvisited Tasks tab from cache.db while offline across Today, All Tasks, and Archive with zero network calls', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    const fixedNow = () => new Date('2026-12-20T12:00:00.000Z');
    const makeTask = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
      id,
      task_number: 1,
      ref: `T-${id}`,
      column_id: 'col_inbox',
      title,
      description: '',
      priority: 'none',
      position: 'a0',
      has_recurrence: false,
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-20T00:00:00Z',
      version: 1,
      etag: `"e-${id}"`,
      ...extra,
    });

    const bgApiClient = {
      GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
        if (url === '/api/v1/tasks/columns') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                {
                  id: 'col_inbox',
                  name: 'Inbox',
                  position: 'a0',
                  role: 'inbox',
                  task_count: 2,
                  created_at: '2026-12-01T00:00:00Z',
                  updated_at: '2026-12-01T00:00:00Z',
                  etag: '"s1"',
                },
              ],
            },
          };
        }
        if (url === '/api/v1/tasks/counts') {
          return {
            response: new Response(null, { status: 200 }),
            data: { today: 1, upcoming: 1, all: 2, archive: 1, trash: 0 },
          };
        }
        if (url === '/api/v1/tasks/tags') {
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [] },
          };
        }
        if (url === '/api/v1/tasks') {
          const view = String(opts?.params?.query?.view ?? '');
          if (view === 'today') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [makeTask('t_today', 'Prefetched Today Task', { due_date: '2026-12-20' })],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (view === 'upcoming') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  makeTask('t_upcoming', 'Prefetched Upcoming Task', {
                    start_date: '2026-12-23',
                    due_date: '2026-12-25',
                  }),
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (view === 'board') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  makeTask('t_today', 'Prefetched Today Task', { due_date: '2026-12-20' }),
                  makeTask('t_upcoming', 'Prefetched Upcoming Task', {
                    start_date: '2026-12-23',
                    due_date: '2026-12-25',
                  }),
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (view === 'archive') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  makeTask('t_archived', 'Prefetched Archived Task', {
                    completed_at: '2026-12-18T10:00:00Z',
                    archived_at: '2026-12-19T10:00:00Z',
                  }),
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
        }
        throw new Error(`Unexpected background GET ${url}`);
      }),
    } as unknown as OutpostApiClient;

    // 1. Background refresh warms cache.db headlessly (Tasks tab never visited).
    const prefetchRes = await runTasksBackgroundPrefetch({
      apiClient: bgApiClient,
      cacheStore,
      timezone: 'UTC',
      budget: 'full',
      now: () => fixedNow().getTime(),
    });
    expect(prefetchRes.stoppedOnDiskFull).toBe(false);
    expect(prefetchRes.failedSteps).toEqual([]);

    const offlineApiClient = {
      GET: jest.fn(async (url: string) => {
        throw new Error(`Network must not be called while offline: ${url}`);
      }),
    } as unknown as OutpostApiClient;

    // 2. Unvisited TasksScreen on Today opens from cache.db offline with zero network calls.
    const todayQC = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const todayView = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <QueryClientProvider client={todayQC}>
            <TasksScreen
              apiClient={offlineApiClient}
              cacheStore={cacheStore}
              isOffline
              timezone="UTC"
              now={fixedNow}
              initialView="today"
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    try {
      await waitFor(() => {
        expect(screen.getByText('Prefetched Today Task')).toBeTruthy();
      });
    } finally {
      await todayView.unmount();
      todayQC.clear();
    }

    // 3. Unvisited TasksScreen on Upcoming opens from cache.db offline with zero network calls.
    const upcomingQC = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const upcomingView = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <QueryClientProvider client={upcomingQC}>
            <TasksScreen
              apiClient={offlineApiClient}
              cacheStore={cacheStore}
              isOffline
              timezone="UTC"
              now={fixedNow}
              initialView="upcoming"
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    try {
      await waitFor(() => {
        expect(screen.getByText('Prefetched Upcoming Task')).toBeTruthy();
      });
    } finally {
      await upcomingView.unmount();
      upcomingQC.clear();
    }

    // 4. Unvisited TasksScreen on All Tasks opens Stages + view=board tasks offline with zero network calls.
    const allQC = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const allView = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <QueryClientProvider client={allQC}>
            <TasksScreen
              apiClient={offlineApiClient}
              cacheStore={cacheStore}
              isOffline
              timezone="UTC"
              now={fixedNow}
              initialView="all"
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    try {
      await waitFor(() => {
        expect(screen.getByText('Prefetched Today Task')).toBeTruthy();
        expect(screen.getByText('Prefetched Upcoming Task')).toBeTruthy();
      });
    } finally {
      await allView.unmount();
      allQC.clear();
    }

    // 5. Unvisited TasksScreen on Archive opens cached page 1 offline with zero network calls.
    const archiveQC = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const archiveView = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <QueryClientProvider client={archiveQC}>
            <TasksScreen
              apiClient={offlineApiClient}
              cacheStore={cacheStore}
              isOffline
              timezone="UTC"
              now={fixedNow}
              initialView="archive"
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    try {
      await waitFor(() => {
        expect(screen.getByText('Prefetched Archived Task')).toBeTruthy();
      });
      expect(offlineApiClient.GET).not.toHaveBeenCalled();
    } finally {
      await archiveView.unmount();
      archiveQC.clear();
    }

    // 6. Network failure while `isOffline` is false still falls back to cache.db.
    const networkFailClient = {
      GET: jest.fn(async () => {
        throw new TypeError('Network request failed');
      }),
    } as unknown as OutpostApiClient;
    const fallbackQC = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const fallbackView = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <QueryClientProvider client={fallbackQC}>
            <TasksScreen
              apiClient={networkFailClient}
              cacheStore={cacheStore}
              isOffline={false}
              timezone="UTC"
              now={fixedNow}
              initialView="today"
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    try {
      await waitFor(() => {
        expect(screen.getByText('Prefetched Today Task')).toBeTruthy();
      });
    } finally {
      await fallbackView.unmount();
      fallbackQC.clear();
      await cacheStore.close();
    }
  });
});
