import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '@/auth';
import { openCacheDatabase } from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { runContactsBackgroundPrefetch } from '@/sync/contacts-background-prefetch';
import { ThemeProvider } from '@/theme';

import { ContactsScreen } from './ContactsScreen';
import { readCachedContactsPageFromDb } from './contacts-queries';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

describe('Unvisited Contacts tab offline instant-open (#1326)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-contacts-offline-open-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('opens an unvisited Contacts tab from cache.db while offline with Address Books, Groups, and contacts rendered and zero network calls', async () => {
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    const bgApiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/address-books') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                {
                  id: 'ab_personal',
                  name: 'Personal',
                  slug: 'personal',
                  color: '#3b82f6',
                  contact_count: 2,
                  dav_exposed: true,
                  photos_writable: true,
                  writable: true,
                },
              ],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        if (url === '/api/v1/address-books/{id}/groups') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                {
                  id: 'grp_team',
                  address_book_id: 'ab_personal',
                  name: 'Core Team',
                  member_count: 1,
                  etag: '"g1"',
                },
              ],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        if (url === '/api/v1/address-books/{id}/contacts/index') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              total_count: 2,
              sections: [
                { letter: 'A', count: 1, offset: 0, start_cursor: 'cur_a' },
                { letter: 'M', count: 1, offset: 1, start_cursor: 'cur_m' },
              ],
            },
          };
        }
        if (url === '/api/v1/address-books/{id}/contacts') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                {
                  id: 'cnt_ada',
                  address_book_id: 'ab_personal',
                  display_name: 'Ada Lovelace',
                  first_name: 'Ada',
                  last_name: 'Lovelace',
                  organization: 'Analytical Engine',
                  email: 'ada@example.test',
                  etag: '"e-ada"',
                },
                {
                  id: 'cnt_maya',
                  address_book_id: 'ab_personal',
                  display_name: 'Maya Lin',
                  first_name: 'Maya',
                  last_name: 'Lin',
                  organization: 'Studio',
                  email: 'maya@example.test',
                  etag: '"e-maya"',
                },
              ],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        throw new Error(`Unexpected background GET ${url}`);
      }),
    } as unknown as OutpostApiClient;

    // 1. Background refresh warms cache.db headlessly (Contacts tab never visited).
    const prefetchRes = await runContactsBackgroundPrefetch({
      apiClient: bgApiClient,
      cacheStore,
      hasUnifiedContacts: true,
      budget: 'full',
    });
    expect(prefetchRes.stoppedOnDiskFull).toBe(false);
    expect(prefetchRes.contactsCached).toBe(2);

    // 2. Open an unvisited ContactsScreen offline with a brand-new empty QueryClient.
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
            <ContactsScreen
              apiClient={offlineApiClient}
              cacheStore={cacheStore}
              capabilities={[MOBILE_CAPABILITIES.UNIFIED_CONTACTS]}
              isOffline
            />
          </QueryClientProvider>
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByText('Ada Lovelace')).toBeTruthy();
        expect(screen.getByText('Maya Lin')).toBeTruthy();
      });

      // Open drawer to verify Address Books and Contact Groups rendered from cache.db offline.
      fireEvent.press(screen.getByTestId('contacts-drawer-toggle'));
      await waitFor(() => {
        expect(screen.getByText('Core Team')).toBeTruthy();
        expect(screen.getAllByText('Personal').length).toBeGreaterThanOrEqual(1);
      });

      // Address Books, Groups, Index, and List all opened from cache.db with zero network hits.
      expect(offlineApiClient.GET).not.toHaveBeenCalled();

      // Offline A-Z rail cursor translation: server `cur_m` maps to section offset 1 (Maya Lin).
      const jumped = await readCachedContactsPageFromDb(cacheStore, {
        scope: { kind: 'book', bookId: 'ab_personal' },
        sort: 'first',
        cursor: 'cur_m',
      });
      expect(jumped.items.map((c) => c.id)).toEqual(['cnt_maya']);
    } finally {
      await view.unmount();
      offlineQueryClient.clear();
      await cacheStore.close();
    }
  });
});
