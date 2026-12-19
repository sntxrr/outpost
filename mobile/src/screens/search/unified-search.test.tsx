import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import {
  AppShell,
  ShellTabScene,
  dispatchHardwareKeyShortcut,
  type ShellRouteId,
} from '@/navigation';
import {
  listRecentOpenedItems,
  listRecentSearches,
  openCacheDatabase,
  recordRecentOpenedItem,
  recordRecentSearch,
  upsertContactSearchItems,
  upsertMailSearchItems,
  type CacheStore,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { ThemeProvider, type ResolvedColorMode, type SurfaceStyle } from '@/theme';

import type { AddressBook, GroupSummary, MailAccountResource } from '../contacts';
import { UnifiedSearchHost } from './UnifiedSearchHost';
import { UnifiedSearchScreen } from './UnifiedSearchScreen';

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => true),
}));

jest.mock('expo-sharing', () => ({
  isAvailableAsync: jest.fn(async () => true),
  shareAsync: jest.fn(async () => undefined),
}));

jest.mock('expo-print', () => ({
  printAsync: jest.fn(async () => undefined),
}));

jest.mock('expo-file-system', () => {
  const MockFile = jest.fn().mockImplementation((...parts: unknown[]) => ({
    uri: `file:///cache/${parts.map(String).join('/')}`,
  }));
  (MockFile as unknown as Record<string, unknown>).downloadFileAsync = jest.fn(
    async (_url: string, destination: { uri?: string }) => ({
      uri: destination?.uri ?? 'file:///cache/downloaded.pdf',
    }),
  );
  (MockFile as unknown as Record<string, unknown>).canPreview = jest.fn(async () => true);
  (MockFile as unknown as Record<string, unknown>).preview = jest.fn(async () => undefined);
  return {
    File: MockFile,
    Paths: { cache: 'file:///cache' },
  };
});

function createTestQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false, gcTime: 0 },
    },
  });
}

function setViewport(width: number, height: number) {
  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });
  return {
    frame: { x: 0, y: 0, width, height },
    insets: { top: 20, right: 0, bottom: 20, left: 0 },
  };
}

const TEST_ACCOUNTS: readonly MailAccountResource[] = [
  {
    id: 'acc_work',
    name: 'Work',
    email: 'maya@studio.test',
    provider: 'generic',
    color: '#3b82f6',
    enabled: true,
  } as unknown as MailAccountResource,
];

const TEST_BOOKS: readonly AddressBook[] = [
  {
    id: 'book_work',
    name: 'Work Directory',
    slug: 'work-directory',
    color: '#10b981',
    dav_exposed: true,
    writable: true,
    photos_writable: true,
    contact_count: 10,
  },
  {
    id: 'book_personal',
    name: 'Personal',
    slug: 'personal',
    color: '#f59e0b',
    dav_exposed: true,
    writable: true,
    photos_writable: true,
    contact_count: 4,
  },
];

const TEST_GROUPS_BY_BOOK: Readonly<Record<string, readonly GroupSummary[]>> = {
  book_work: [
    { id: 'grp_design', name: 'Design Team', member_count: 3 } as GroupSummary,
  ],
  book_personal: [
    { id: 'grp_family', name: 'Family', member_count: 2 } as GroupSummary,
  ],
};

function makeMailHit(index: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `msg_${index}`,
    thread_id: `thr_${index}`,
    account_id: 'acc_work',
    folder_id: 'mfl_inbox',
    folder_name: 'Inbox',
    folder_role: 'inbox',
    etag: `etag_msg_${index}`,
    subject: `Invoice #${index}`,
    subject_highlight: {
      text: `Invoice #${index}`,
      spans: [{ start: 0, end: 7 }],
    },
    from: { name: 'Alice Chen', address: 'alice@studio.test' },
    to: [{ name: 'Maya Lin', address: 'maya@studio.test' }],
    snippet: `Quarterly invoice #${index} attached`,
    excerpt: {
      text: `Quarterly invoice #${index} attached`,
      spans: [{ start: 10, end: 17 }],
    },
    has_attachments: index % 2 === 1,
    has_html: false,
    is_answered: false,
    is_draft: false,
    is_flagged: index === 1,
    is_pinned: false,
    is_read: index % 2 === 0,
    received_at: `2026-12-19T12:0${index}:00Z`,
    sort_at: `2026-12-19T12:0${index}:00Z`,
    size_bytes: 2048,
    uid: 100 + index,
    ...overrides,
  };
}

function makeContactHit(index: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `cnt_${index}`,
    address_book_id: index % 2 === 0 ? 'book_personal' : 'book_work',
    address_book: index % 2 === 0 ? 'Personal' : 'Work Directory',
    emails: [`person${index}@studio.test`],
    name_highlight: {
      text: `Alice Contact ${index}`,
      spans: [{ start: 0, end: 5 }],
    },
    organization: index % 2 === 0 ? 'Friends' : 'Acme Studio',
    snippet: {
      text: `person${index}@studio.test`,
      spans: [],
    },
    ...overrides,
  };
}

function createEmptyApiClient(): OutpostApiClient {
  return {
    GET: jest.fn(async (url: string) => {
      if (url === '/api/v1/mail/accounts') {
        return { data: { accounts: [] }, response: new Response(null, { status: 200 }) };
      }
      if (url === '/api/v1/address-books') {
        return { data: { address_books: [] }, response: new Response(null, { status: 200 }) };
      }
      return {
        data: { items: [], has_more: false, next_cursor: null, total_count: 0 },
        response: new Response(null, { status: 200 }),
      };
    }),
    POST: jest.fn(async () => ({
      data: {
        accounts: [],
        matched: 0,
        hydrated: 0,
        already_local: 0,
        limit: 50,
        limited: false,
      },
      response: new Response(null, { status: 200 }),
    })),
  } as unknown as OutpostApiClient;
}

function createRichSearchApiClient() {
  const getCalls: { url: string; query?: Record<string, unknown> }[] = [];
  const postCalls: { url: string; body?: Record<string, unknown> }[] = [];
  let remoteHydrated = false;

  const client = {
    GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, unknown>; path?: Record<string, string> } }) => {
      const query = opts?.params?.query;
      getCalls.push({ url, query });

      if (url === '/api/v1/mail/accounts') {
        return { data: { accounts: TEST_ACCOUNTS }, response: new Response(null, { status: 200 }) };
      }
      if (url === '/api/v1/address-books') {
        return { data: { address_books: TEST_BOOKS }, response: new Response(null, { status: 200 }) };
      }
      if (url === '/api/v1/address-books/{id}/groups') {
        const bookId = opts?.params?.path?.id ?? '';
        return {
          data: { groups: TEST_GROUPS_BY_BOOK[bookId] ?? [] },
          response: new Response(null, { status: 200 }),
        };
      }
      if (url === '/api/v1/mail/search') {
        const q = String(query?.q ?? '');
        const limit = Number(query?.limit ?? 25);
        // Include 6 hits including one silent Semantic Search hit (empty spans)
        const baseHits = [
          makeMailHit(1),
          makeMailHit(2),
          makeMailHit(3),
          makeMailHit(4),
          makeMailHit(5),
          makeMailHit(6, {
            subject: 'Vendor Billing Summary',
            subject_highlight: { text: 'Vendor Billing Summary', spans: [] },
            excerpt: { text: 'Quarterly vendor statement for studio equipment', spans: [] },
          }),
        ];
        if (remoteHydrated) {
          baseHits.unshift(
            makeMailHit(99, {
              subject: 'Archived 2024 Invoice from IMAP',
              subject_highlight: {
                text: 'Archived 2024 Invoice from IMAP',
                spans: [{ start: 14, end: 21 }],
              },
            }),
          );
        }
        let filtered = baseHits;
        if (q.includes('is:unread')) {
          filtered = filtered.filter((m) => !m.is_read);
        }
        if (q.includes('is:flagged')) {
          filtered = filtered.filter((m) => m.is_flagged);
        }
        if (q.includes('has:attachments') || q.includes('has:attachment')) {
          filtered = filtered.filter((m) => m.has_attachments);
        }
        const sliced = filtered.slice(0, limit);
        return {
          data: {
            items: sliced,
            has_more: filtered.length > limit,
            next_cursor: filtered.length > limit ? 'mail_cursor_2' : null,
            total_count: filtered.length,
          },
          response: new Response(null, { status: 200 }),
        };
      }
      if (url === '/api/v1/contacts/search') {
        const limit = Number(query?.limit ?? 25);
        const bookId = query?.address_book_id ? String(query.address_book_id) : null;
        const groupId = query?.group_id ? String(query.group_id) : null;
        let hits = [
          makeContactHit(1),
          makeContactHit(2),
          makeContactHit(3),
          makeContactHit(4),
          makeContactHit(5),
          makeContactHit(6),
        ];
        if (bookId) {
          hits = hits.filter((c) => c.address_book_id === bookId);
        }
        if (groupId === 'grp_design') {
          hits = hits.filter((c) => c.id === 'cnt_1' || c.id === 'cnt_3');
        }
        const sliced = hits.slice(0, limit);
        return {
          data: {
            items: sliced,
            has_more: hits.length > limit,
            next_cursor: hits.length > limit ? 'cnt_cursor_2' : null,
            total_count: hits.length,
          },
          response: new Response(null, { status: 200 }),
        };
      }
      if (url === '/api/v1/mail/messages/{id}') {
        const msgId = opts?.params?.path?.id ?? 'msg_1';
        return {
          data: {
            id: msgId,
            thread_id: 'thr_1',
            account_id: 'acc_work',
            folder_id: 'mfl_inbox',
            folder_role: 'inbox',
            subject: `Detail Subject for ${msgId}`,
            from: { name: 'Alice Chen', address: 'alice@studio.test' },
            to: [{ name: 'Maya Lin', address: 'maya@studio.test' }],
            cc: [],
            bcc: [],
            received_at: '2026-12-19T12:01:00Z',
            sort_at: '2026-12-19T12:01:00Z',
            is_read: true,
            is_flagged: false,
            is_pinned: false,
            is_draft: false,
            is_answered: false,
            has_html: false,
            has_attachments: false,
            body_text: `Full body content for ${msgId}`,
            attachments: [],
            etag: 'etag_detail',
          },
          response: new Response(null, { status: 200 }),
        };
      }
      if (url === '/api/v1/contacts/{id}') {
        const contactId = opts?.params?.path?.id ?? 'cnt_1';
        return {
          data: {
            id: contactId,
            address_book_id: 'book_work',
            display_name: `Alice Contact Detail (${contactId})`,
            first_name: 'Alice',
            last_name: 'Contact',
            organization: 'Acme Studio',
            email: 'alice@studio.test',
            phone: '+1 415-555-0192',
            details: [
              { id: 'f_email', kind: 'EMAIL', label: 'WORK', value: 'alice@studio.test' },
              { id: 'f_tel', kind: 'TEL', label: 'MOBILE', value: '+1 415-555-0192' },
            ],
            etag: 'etag_cnt_1',
          },
          response: new Response(null, {
            status: 200,
            headers: { ETag: '"etag_cnt_1"' },
          }),
        };
      }
      if (url === '/api/v1/contacts/{id}/memberships') {
        return { data: { group_ids: ['grp_design'], categories: [] }, response: new Response(null, { status: 200 }) };
      }
      if (url === '/api/v1/mail/vips') {
        return { data: { vips: [] }, response: new Response(null, { status: 200 }) };
      }
      if (url === '/api/v1/tasks') {
        return { data: { items: [] }, response: new Response(null, { status: 200 }) };
      }
      return {
        data: { items: [], has_more: false, next_cursor: null, total_count: 0 },
        response: new Response(null, { status: 200 }),
      };
    }),
    POST: jest.fn(async (url: string, opts?: { body?: Record<string, unknown> }) => {
      postCalls.push({ url, body: opts?.body });
      if (url === '/api/v1/mail/search/remote') {
        remoteHydrated = true;
        return {
          data: {
            accounts: [
              {
                account_id: 'acc_work',
                account_name: 'Work',
                matched: 1,
                hydrated: 1,
                status: 'searched',
              },
            ],
            matched: 1,
            hydrated: 1,
            already_local: 0,
            limit: 50,
            limited: false,
          },
          response: new Response(null, { status: 200 }),
        };
      }
      return { data: {}, response: new Response(null, { status: 200 }) };
    }),
  } as unknown as OutpostApiClient;

  return { client, getCalls, postCalls };
}

describe('Wave 1 Unified Search (#1096)', () => {
  let tempDir: string;
  let cacheStore: CacheStore;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-unified-search-'));
    const opened = await openCacheDatabase({
      driver: createNodeSqliteDriver(),
      dbPath: path.join(tempDir, 'cache.db'),
    });
    cacheStore = opened.store;
  });

  afterEach(async () => {
    await cleanup();
    jest.restoreAllMocks();
    await cacheStore.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('opens from ShellHeader search button and tablet Cmd+K, defaults to active App scope, and shows only All/Email/Contacts chips', async () => {
    const initialMetrics = setViewport(1024, 768);
    const qc = createTestQueryClient();
    const apiClient = createEmptyApiClient();

    function ShellHarness() {
      const [activeRoute, setActiveRoute] = React.useState<ShellRouteId>('email');
      return (
        <AppShell
          activeRoute={activeRoute}
          onNavigate={setActiveRoute}
          overlayHost={
            <UnifiedSearchHost
              apiClient={apiClient}
              cacheStore={cacheStore}
              debounceMs={0}
            />
          }
        >
          <View>
            <Text testID="active-route-label">{activeRoute}</Text>
          </View>
        </AppShell>
      );
    }

    await render(
      <QueryClientProvider client={qc}>
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="inset">
            <ShellHarness />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    // 1. From Email tab: tapping ShellHeader search icon opens Unified Search scoped to Email.
    await fireEvent.press(screen.getByTestId('shell-header-search-button'));
    expect(screen.getByTestId('unified-search-screen')).toBeTruthy();
    expect(screen.getByTestId('unified-search-scope-email').props.accessibilityState?.selected).toBe(
      true,
    );

    // Only shipped Wave 1 scopes (All, Email, Contacts) appear in the scope chip row.
    expect(screen.getByTestId('unified-search-scope-all')).toBeTruthy();
    expect(screen.getByTestId('unified-search-scope-email')).toBeTruthy();
    expect(screen.getByTestId('unified-search-scope-contacts')).toBeTruthy();
    expect(screen.queryByTestId('unified-search-scope-calendar')).toBeNull();
    expect(screen.queryByTestId('unified-search-scope-tasks')).toBeNull();
    expect(screen.queryByTestId('unified-search-scope-drive')).toBeNull();
    expect(screen.queryByTestId('unified-search-scope-notes')).toBeNull();

    // Switching scope chips updates selection immediately.
    await fireEvent.press(screen.getByTestId('unified-search-scope-contacts'));
    expect(
      screen.getByTestId('unified-search-scope-contacts').props.accessibilityState?.selected,
    ).toBe(true);

    // Close Unified Search.
    await fireEvent.press(screen.getByTestId('unified-search-close-button'));
    expect(screen.queryByTestId('unified-search-screen')).toBeNull();

    // 2. From Contacts tab: Cmd+K opens Unified Search scoped to Contacts.
    await fireEvent.press(screen.getByTestId('nav-rail-contacts'));
    await act(async () => {
      dispatchHardwareKeyShortcut({ key: 'k', metaKey: true });
    });
    expect(screen.getByTestId('unified-search-screen')).toBeTruthy();
    expect(
      screen.getByTestId('unified-search-scope-contacts').props.accessibilityState?.selected,
    ).toBe(true);
    await fireEvent.press(screen.getByTestId('unified-search-close-button'));

    // 3. From placeholder Tasks tab: Ctrl+K opens Unified Search scoped to All.
    await fireEvent.press(screen.getByTestId('nav-rail-tasks'));
    await act(async () => {
      dispatchHardwareKeyShortcut({ key: 'k', ctrlKey: true });
    });
    expect(screen.getByTestId('unified-search-screen')).toBeTruthy();
    expect(screen.getByTestId('unified-search-scope-all').props.accessibilityState?.selected).toBe(
      true,
    );
  });

  it('shows recent searches (up to 6) and recently opened items (up to 15) before typing, clears both via Clear, and omits commands / Go to / > / create:', async () => {
    const initialMetrics = setViewport(390, 844);
    const qc = createTestQueryClient();
    const apiClient = createEmptyApiClient();

    for (let i = 1; i <= 8; i += 1) {
      await recordRecentSearch(cacheStore, {
        query: `recent query ${i}`,
        scope: i % 2 === 0 ? 'contacts' : 'mail',
        searchedAt: `2026-12-19T10:${String(i).padStart(2, '0')}:00.000Z`,
      });
    }
    for (let i = 1; i <= 18; i += 1) {
      await recordRecentOpenedItem(cacheStore, {
        pillar: i % 2 === 0 ? 'contacts' : 'mail',
        itemId: i % 2 === 0 ? `cnt_${i}` : `msg_${i}`,
        title: `Opened Item ${i}`,
        subtitle: i % 2 === 0 ? 'Acme Corp' : 'sender@example.com',
        openedAt: `2026-12-19T11:${String(i).padStart(2, '0')}:00.000Z`,
      });
    }

    await render(
      <QueryClientProvider client={qc}>
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
            <UnifiedSearchScreen
              initialScope="all"
              apiClient={apiClient}
              cacheStore={cacheStore}
              debounceMs={0}
              onClose={jest.fn()}
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getAllByTestId(/^unified-search-recent-query-/)).toHaveLength(6);
      expect(screen.getAllByTestId(/^unified-search-recent-item-/)).toHaveLength(15);
    });

    expect(screen.getByText('recent query 8')).toBeTruthy();
    expect(screen.queryByText('recent query 1')).toBeNull();
    expect(screen.getByText('Opened Item 18')).toBeTruthy();
    expect(screen.queryByText('Opened Item 1')).toBeNull();

    // Explicitly NO command palette entries ("Go to", ">", "create:").
    expect(screen.queryByText(/Go to/i)).toBeNull();
    expect(screen.queryByText(/create:/i)).toBeNull();
    expect(screen.queryByText(/^>/)).toBeNull();

    // Clear button atomically clears both recent searches and recently opened items.
    await fireEvent.press(screen.getByTestId('unified-search-clear-recent'));
    await waitFor(() => {
      expect(screen.queryAllByTestId(/^unified-search-recent-query-/)).toHaveLength(0);
      expect(screen.queryAllByTestId(/^unified-search-recent-item-/)).toHaveLength(0);
    });
    expect(await listRecentSearches(cacheStore)).toEqual([]);
    expect(await listRecentOpenedItems(cacheStore)).toEqual([]);
  });

  it('fans out online Email + Contacts search in parallel (top 5 per App + See all, silent Semantic Search), applies per-scope filters and typed operators, and runs remote IMAP search', async () => {
    const initialMetrics = setViewport(390, 844);
    const qc = createTestQueryClient();
    const { client, getCalls, postCalls } = createRichSearchApiClient();

    await render(
      <QueryClientProvider client={qc}>
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
            <UnifiedSearchScreen
              initialScope="all"
              apiClient={client}
              cacheStore={cacheStore}
              accounts={TEST_ACCOUNTS}
              addressBooks={TEST_BOOKS}
              groupsByBook={TEST_GROUPS_BY_BOOK}
              timezone="America/Los_Angeles"
              debounceMs={0}
              onClose={jest.fn()}
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    // Type a query in "All" scope -> parallel fan-out to /api/v1/mail/search and /api/v1/contacts/search (limit 5 each).
    await fireEvent.changeText(screen.getByTestId('unified-search-input'), 'invoice');

    await waitFor(() => {
      expect(screen.getAllByTestId(/^unified-search-mail-hit-/)).toHaveLength(5);
      expect(screen.getAllByTestId(/^unified-search-contact-hit-/)).toHaveLength(5);
    });

    expect(
      getCalls.some((c) => c.url === '/api/v1/mail/search' && c.query?.q === 'invoice' && c.query?.limit === 5),
    ).toBe(true);
    expect(
      getCalls.some(
        (c) => c.url === '/api/v1/contacts/search' && c.query?.q === 'invoice' && c.query?.limit === 5,
      ),
    ).toBe(true);

    // "See all in Email" and "See all in Contacts" appear in All scope.
    expect(screen.getByTestId('unified-search-see-all-email')).toBeTruthy();
    expect(screen.getByTestId('unified-search-see-all-contacts')).toBeTruthy();

    // Tapping "See all in Email" switches to Email scope with query intact, showing full results (including silent semantic hit #6 with zero semantic badge/toggle).
    await fireEvent.press(screen.getByTestId('unified-search-see-all-email'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-mail-hit-msg_6')).toBeTruthy();
    });
    expect(screen.getByText('Vendor Billing Summary')).toBeTruthy();
    expect(screen.queryByText(/semantic/i)).toBeNull();

    // Email filter chips (Unread, Starred, Has attachment) + typed operator `from:alice`.
    await fireEvent.changeText(
      screen.getByTestId('unified-search-input'),
      'from:alice invoice',
    );
    await fireEvent.press(screen.getByTestId('unified-search-filter-unread'));
    await fireEvent.press(screen.getByTestId('unified-search-filter-starred'));
    await fireEvent.press(screen.getByTestId('unified-search-filter-has-attachment'));

    await waitFor(() => {
      expect(
        getCalls.some(
          (c) =>
            c.url === '/api/v1/mail/search' &&
            c.query?.q === 'from:alice invoice is:unread is:flagged has:attachments',
        ),
      ).toBe(true);
    });
    expect(screen.getAllByTestId(/^unified-search-mail-hit-/)).toHaveLength(1);
    expect(screen.getByTestId('unified-search-mail-hit-msg_1')).toBeTruthy();

    // "Search older mail on server" button at the bottom of Email results invokes POST /api/v1/mail/search/remote and refreshes results!
    await fireEvent.press(screen.getByTestId('unified-search-filter-unread'));
    await fireEvent.press(screen.getByTestId('unified-search-filter-starred'));
    await fireEvent.press(screen.getByTestId('unified-search-filter-has-attachment'));

    await fireEvent.press(screen.getByTestId('unified-search-remote-mail-button'));
    await waitFor(() => {
      expect(
        postCalls.some(
          (c) =>
            c.url === '/api/v1/mail/search/remote' &&
            c.body?.q === 'from:alice invoice' &&
            c.body?.timezone === 'America/Los_Angeles',
        ),
      ).toBe(true);
      expect(screen.getByTestId('unified-search-mail-hit-msg_99')).toBeTruthy();
    });
    expect(screen.getByTestId('unified-search-remote-mail-status')).toBeTruthy();

    // Switch to Contacts scope and apply Address Book + Contact Group filter chips.
    await fireEvent.press(screen.getByTestId('unified-search-scope-contacts'));
    await fireEvent.changeText(screen.getByTestId('unified-search-input'), 'alice');

    await fireEvent.press(screen.getByTestId('unified-search-filter-address-book'));
    await fireEvent.press(screen.getByTestId('unified-search-book-option-book_work'));

    await fireEvent.press(screen.getByTestId('unified-search-filter-contact-group'));
    await fireEvent.press(screen.getByTestId('unified-search-group-option-grp_design'));

    await waitFor(() => {
      expect(
        getCalls.some(
          (c) =>
            c.url === '/api/v1/contacts/search' &&
            c.query?.q === 'alice' &&
            c.query?.address_book_id === 'book_work' &&
            c.query?.group_id === 'grp_design',
        ),
      ).toBe(true);
      expect(screen.getAllByTestId(/^unified-search-contact-hit-/)).toHaveLength(2);
    });
  });

  it('queries #1087 on-device FTS5 index offline under "Offline: results from this device" banner with scope and filter support', async () => {
    const initialMetrics = setViewport(390, 844);
    const qc = createTestQueryClient();
    const { client, getCalls } = createRichSearchApiClient();

    await upsertMailSearchItems(cacheStore, [
      {
        messageId: 'msg_off_1',
        threadId: 'thr_off_1',
        accountId: 'acc_work',
        folderId: 'mfl_inbox',
        subject: 'Quarterly Budget Receipt',
        senderName: 'Alice Chen',
        senderAddress: 'alice@studio.test',
        snippet: 'PDF budget attached',
        date: '2026-12-19T09:00:00Z',
        isRead: false,
        isStarred: true,
        hasAttachments: true,
      },
      {
        messageId: 'msg_off_2',
        threadId: 'thr_off_2',
        accountId: 'acc_work',
        folderId: 'mfl_inbox',
        subject: 'Budget Draft Notes',
        senderName: 'Bob Smith',
        senderAddress: 'bob@studio.test',
        snippet: 'Draft notes without attachment',
        date: '2026-12-18T09:00:00Z',
        isRead: true,
        isStarred: false,
        hasAttachments: false,
      },
    ]);
    await upsertContactSearchItems(cacheStore, [
      {
        contactId: 'cnt_off_1',
        addressBookId: 'book_work',
        groupIds: ['grp_design'],
        displayName: 'Budget Coordinator',
        organization: 'Acme Finance',
        emails: ['budget@acme.test'],
        phones: ['+1 415-555-0144'],
      },
      {
        contactId: 'cnt_off_2',
        addressBookId: 'book_personal',
        groupIds: ['grp_family'],
        displayName: 'Personal Budget Planner',
        organization: 'Home',
        emails: ['home@example.test'],
        phones: [],
      },
    ]);

    await render(
      <QueryClientProvider client={qc}>
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
            <UnifiedSearchScreen
              initialScope="all"
              apiClient={client}
              cacheStore={cacheStore}
              accounts={TEST_ACCOUNTS}
              addressBooks={TEST_BOOKS}
              groupsByBook={TEST_GROUPS_BY_BOOK}
              isOffline
              debounceMs={0}
              onClose={jest.fn()}
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId('unified-search-offline-banner')).toBeTruthy();
    expect(screen.getByText('Offline: results from this device')).toBeTruthy();

    await fireEvent.changeText(screen.getByTestId('unified-search-input'), 'budget');

    await waitFor(() => {
      expect(screen.getByTestId('unified-search-mail-hit-msg_off_1')).toBeTruthy();
      expect(screen.getByTestId('unified-search-mail-hit-msg_off_2')).toBeTruthy();
      expect(screen.getByTestId('unified-search-contact-hit-cnt_off_1')).toBeTruthy();
      expect(screen.getByTestId('unified-search-contact-hit-cnt_off_2')).toBeTruthy();
    });

    // Zero online search requests were issued while offline.
    expect(
      getCalls.some((c) => c.url === '/api/v1/mail/search' || c.url === '/api/v1/contacts/search'),
    ).toBe(false);

    // Email scope + Unread/Starred/Has attachment filters narrow offline FTS5 hits cleanly, and remote IMAP button is omitted offline.
    await fireEvent.press(screen.getByTestId('unified-search-scope-email'));
    await fireEvent.press(screen.getByTestId('unified-search-filter-unread'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-mail-hit-msg_off_1')).toBeTruthy();
      expect(screen.queryByTestId('unified-search-mail-hit-msg_off_2')).toBeNull();
    });
    expect(screen.queryByTestId('unified-search-remote-mail-button')).toBeNull();

    // Contacts scope + Address Book filter narrows offline FTS5 Contacts hits cleanly.
    await fireEvent.press(screen.getByTestId('unified-search-scope-contacts'));
    await fireEvent.press(screen.getByTestId('unified-search-filter-address-book'));
    await fireEvent.press(screen.getByTestId('unified-search-book-option-book_work'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-contact-hit-cnt_off_1')).toBeTruthy();
      expect(screen.queryByTestId('unified-search-contact-hit-cnt_off_2')).toBeNull();
    });
  });

  it('records tapped results in recent_opened_items and preserves query & filters on phone Back from Email/Contact detail', async () => {
    const initialMetrics = setViewport(390, 844);
    const qc = createTestQueryClient();
    const { client } = createRichSearchApiClient();

    await render(
      <QueryClientProvider client={qc}>
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
            <UnifiedSearchScreen
              initialScope="all"
              apiClient={client}
              cacheStore={cacheStore}
              accounts={TEST_ACCOUNTS}
              addressBooks={TEST_BOOKS}
              groupsByBook={TEST_GROUPS_BY_BOOK}
              debounceMs={0}
              onClose={jest.fn()}
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await fireEvent.changeText(screen.getByTestId('unified-search-input'), 'invoice');
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-mail-hit-msg_1')).toBeTruthy();
      expect(screen.getByTestId('unified-search-contact-hit-cnt_1')).toBeTruthy();
    });

    // Tap Email result -> opens EmailThreadView on phone and records in recent_opened_items.
    await fireEvent.press(screen.getByTestId('unified-search-mail-hit-msg_1'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-email-detail')).toBeTruthy();
    });

    // Back returns to results with exact query intact!
    await fireEvent.press(screen.getByTestId('unified-search-two-pane-back-button'));
    expect(screen.getByTestId('unified-search-input').props.value).toBe('invoice');
    expect(screen.getByTestId('unified-search-mail-hit-msg_1')).toBeTruthy();

    // Tap Contact result -> opens ContactDetailPane on phone and records in recent_opened_items.
    await fireEvent.press(screen.getByTestId('unified-search-contact-hit-cnt_1'));
    await waitFor(() => {
      expect(screen.getByTestId('contact-detail-pane')).toBeTruthy();
      expect(screen.getByText('+1 415-555-0192')).toBeTruthy();
    });

    // Back returns to results with query still intact!
    await fireEvent.press(screen.getByTestId('unified-search-two-pane-back-button'));
    expect(screen.getByTestId('unified-search-input').props.value).toBe('invoice');

    // Both tapped items were recorded in #1087 recent_opened_items.
    await waitFor(async () => {
      const opened = await listRecentOpenedItems(cacheStore);
      expect(opened.map((entry) => `${entry.pillar}:${entry.itemId}`)).toEqual([
        'contacts:cnt_1',
        'mail:msg_1',
      ]);
    });
  });

  it.each<[SurfaceStyle, ResolvedColorMode]>([
    ['inset', 'light'],
    ['inset', 'dark'],
    ['hybrid', 'light'],
    ['hybrid', 'dark'],
    ['flat', 'light'],
    ['flat', 'dark'],
  ])(
    'renders tablet 2-pane Unified Search (results left + EmailThreadView / ContactDetailPane right) in %s surface (%s mode)',
    async (surface, mode) => {
      const initialMetrics = setViewport(1024, 768);
      const qc = createTestQueryClient();
      const { client } = createRichSearchApiClient();

      await render(
        <QueryClientProvider client={qc}>
          <SafeAreaProvider initialMetrics={initialMetrics}>
            <ThemeProvider initialPaletteId="graphite" initialMode={mode} initialSurface={surface}>
              <UnifiedSearchScreen
                initialScope="all"
                apiClient={client}
                cacheStore={cacheStore}
                accounts={TEST_ACCOUNTS}
                addressBooks={TEST_BOOKS}
                groupsByBook={TEST_GROUPS_BY_BOOK}
                debounceMs={0}
                onClose={jest.fn()}
              />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      // Both panes are mounted side-by-side on 1024pt tablet, honoring Light & Dark theme chrome.
      const rootStyle = StyleSheet.flatten(screen.getByTestId('unified-search-screen').props.style);
      expect(typeof rootStyle.backgroundColor).toBe('string');
      if (mode === 'dark') {
        expect(rootStyle.backgroundColor).not.toBe('#ffffff');
      }
      const listPane = screen.getByTestId('unified-search-two-pane-list-pane');
      const detailPane = screen.getByTestId('unified-search-two-pane-detail-pane');
      expect(listPane).toBeTruthy();
      expect(detailPane).toBeTruthy();

      // Search & tap Email result -> results remain visible left while EmailThreadView renders right.
      await fireEvent.changeText(screen.getByTestId('unified-search-input'), 'invoice');
      await waitFor(() => {
        expect(screen.getByTestId('unified-search-mail-hit-msg_1')).toBeTruthy();
        expect(screen.getByTestId('unified-search-contact-hit-cnt_1')).toBeTruthy();
      });

      await fireEvent.press(screen.getByTestId('unified-search-mail-hit-msg_1'));
      await waitFor(() => {
        expect(screen.getByTestId('unified-search-email-detail')).toBeTruthy();
      });
      expect(screen.getByTestId('unified-search-mail-hit-msg_1')).toBeTruthy();

      // Tap Contact result -> ContactDetailPane renders right while results stay left.
      await fireEvent.press(screen.getByTestId('unified-search-contact-hit-cnt_1'));
      await waitFor(() => {
        expect(screen.getByTestId('contact-detail-pane')).toBeTruthy();
        expect(screen.getByText('+1 415-555-0192')).toBeTruthy();
      });
      expect(screen.getByTestId('unified-search-input').props.value).toBe('invoice');
    },
  );

  it('preserves #1082 inactive-tab zero re-render guarantees while UnifiedSearchHost opens and closes', async () => {
    const initialMetrics = setViewport(390, 844);
    const qc = createTestQueryClient();
    const apiClient = createEmptyApiClient();
    const renderCounts = { email: 0, contacts: 0, tasks: 0 };

    const TrackedTab = React.memo(function TrackedTab({
      route,
    }: {
      readonly route: 'email' | 'contacts' | 'tasks';
    }) {
      renderCounts[route] += 1;
      return <Text testID={`search-perf-tab-${route}`}>{route}</Text>;
    });

    const stableHost = (
      <UnifiedSearchHost apiClient={apiClient} cacheStore={cacheStore} debounceMs={0} />
    );

    function Harness() {
      const [activeRoute, setActiveRoute] = React.useState<ShellRouteId>('email');
      return (
        <AppShell activeRoute={activeRoute} onNavigate={setActiveRoute} overlayHost={stableHost}>
          <View style={{ flex: 1, display: activeRoute === 'email' ? 'flex' : 'none' }}>
            <ShellTabScene isActive={activeRoute === 'email'}>
              <TrackedTab route="email" />
            </ShellTabScene>
          </View>
          <View style={{ flex: 1, display: activeRoute === 'contacts' ? 'flex' : 'none' }}>
            <ShellTabScene isActive={activeRoute === 'contacts'}>
              <TrackedTab route="contacts" />
            </ShellTabScene>
          </View>
          <View style={{ flex: 1, display: activeRoute === 'tasks' ? 'flex' : 'none' }}>
            <ShellTabScene isActive={activeRoute === 'tasks'}>
              <TrackedTab route="tasks" />
            </ShellTabScene>
          </View>
        </AppShell>
      );
    }

    await render(
      <QueryClientProvider client={qc}>
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
            <Harness />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    expect(renderCounts).toEqual({ email: 1, contacts: 1, tasks: 1 });

    // Opening and closing Unified Search must cause zero tab re-renders.
    await fireEvent.press(screen.getByTestId('shell-header-search-button'));
    expect(screen.getByTestId('unified-search-screen')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('unified-search-close-button'));
    expect(screen.queryByTestId('unified-search-screen')).toBeNull();
    expect(renderCounts).toEqual({ email: 1, contacts: 1, tasks: 1 });

    // Switching tabs Email -> Contacts -> Tasks causes zero inactive-tab re-renders.
    await fireEvent.press(screen.getByTestId('nav-tab-contacts'));
    await fireEvent.press(screen.getByTestId('nav-tab-tasks'));
    expect(renderCounts).toEqual({ email: 1, contacts: 1, tasks: 1 });
  });
});
