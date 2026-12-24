import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { CalendarResource } from '@/calendar-primitives';
import { openCacheDatabase } from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { runCalendarBackgroundPrefetch } from '@/sync/calendar-background-prefetch';
import { ThemeProvider } from '@/theme';

import { CalendarScreen } from './CalendarScreen';
import { resetCalendarViewPreferences } from './calendar-queries';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

describe('Unvisited Calendar tab offline instant-open (#1326)', () => {
  let tempDir: string;

  beforeEach(async () => {
    resetCalendarViewPreferences();
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-cal-offline-open-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('opens an unvisited Calendar tab from cache.db while offline with zero network calls', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    const fixedNow = new Date('2026-12-20T12:00:00.000Z');
    const workCal: CalendarResource = {
      id: 'cal_work',
      name: 'Work Schedule',
      slug: 'work',
      color: '#3b82f6',
      order: 0,
      hidden: false,
      read_only: false,
      dav_exposed: true,
      etag: '"c1"',
    };

    const bgApiClient = {
      GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, string> } }) => {
        if (url === '/api/v1/calendars') {
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [workCal] },
          };
        }
        if (url === '/api/v1/calendar/occurrences') {
          const start = opts?.params?.query?.start ?? '';
          const end = opts?.params?.query?.end ?? '';
          const items =
            start <= '2026-12-20' && end > '2026-12-20'
              ? [
                  {
                    id: 'evt_prefetched_today',
                    calendar_id: 'cal_work',
                    summary: 'Prefetched Board Review',
                    start: '2026-12-20T15:00:00Z',
                    end: '2026-12-20T16:00:00Z',
                    editable_start: true,
                    recurring: false,
                    etag: '"e-prefetched"',
                  },
                ]
              : [];
          return {
            response: new Response(null, { status: 200 }),
            data: { items, incomplete: false, next_cursor: null },
          };
        }
        throw new Error(`Unexpected background GET ${url}`);
      }),
    } as unknown as OutpostApiClient;

    // 1. Background refresh warms cache.db headlessly (no Calendar screen ever mounted).
    const prefetchRes = await runCalendarBackgroundPrefetch({
      apiClient: bgApiClient,
      cacheStore,
      timezone: 'UTC',
      budget: 'full',
      now: () => fixedNow.getTime(),
    });
    expect(prefetchRes.stoppedOnDiskFull).toBe(false);
    expect(prefetchRes.failedSteps).toEqual([]);

    // 2. Open an unvisited CalendarScreen offline with a brand-new empty QueryClient.
    const offlineQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const offlineApiClient = {
      GET: jest.fn(async (url: string) => {
        throw new Error(`Network must not be called while offline: ${url}`);
      }),
    } as unknown as OutpostApiClient;

    const view = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <QueryClientProvider client={offlineQueryClient}>
            <CalendarScreen
              apiClient={offlineApiClient}
              cacheStore={cacheStore}
              isOffline
              now={fixedNow}
              deviceTimeZone="UTC"
              initialView="agenda"
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByText('Prefetched Board Review')).toBeTruthy();
      });
      expect(offlineApiClient.GET).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
      offlineQueryClient.clear();
    }

    // 3. Even when `isOffline` is false (e.g. cold boot before reachability marks offline),
    // a network error falls back cleanly to cache.db AND refreshes on reconnect.
    let networkOnline = false;
    const flakyApiClient = {
      GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, string> } }) => {
        if (!networkOnline) {
          throw new TypeError('Network request failed');
        }
        if (url === '/api/v1/calendars') {
          return { response: new Response(null, { status: 200 }), data: { items: [workCal] } };
        }
        if (url === '/api/v1/calendar/occurrences') {
          const start = opts?.params?.query?.start ?? '';
          const end = opts?.params?.query?.end ?? '';
          const items =
            start <= '2026-12-20' && end > '2026-12-20'
              ? [
                  {
                    id: 'evt_reconnected',
                    calendar_id: 'cal_work',
                    summary: 'Fresh After Reconnect',
                    start: '2026-12-20T15:00:00Z',
                    end: '2026-12-20T16:00:00Z',
                    editable_start: true,
                    recurring: false,
                    etag: '"e-fresh"',
                  },
                ]
              : [];
          return {
            response: new Response(null, { status: 200 }),
            data: { items, incomplete: false, next_cursor: null },
          };
        }
        return { response: new Response(null, { status: 200 }), data: { items: [] } };
      }),
    } as unknown as OutpostApiClient;

    const reconnectQC = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const reconnectView = await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <QueryClientProvider client={reconnectQC}>
            <CalendarScreen
              apiClient={flakyApiClient}
              cacheStore={cacheStore}
              isOffline={false}
              now={fixedNow}
              deviceTimeZone="UTC"
              initialView="agenda"
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByText('Prefetched Board Review')).toBeTruthy();
      });

      // Reconnect triggers automatic refetch despite networkMode: 'always'.
      networkOnline = true;
      await act(async () => {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      });

      await waitFor(() => {
        expect(screen.getByText('Fresh After Reconnect')).toBeTruthy();
      });
    } finally {
      onlineManager.setOnline(true);
      await reconnectView.unmount();
      reconnectQC.clear();
      await cacheStore.close();
    }
  });
});
