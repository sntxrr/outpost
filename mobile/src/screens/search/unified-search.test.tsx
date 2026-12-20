import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { clearAuthorizedImageCache } from '@/core';
import {
  AppShell,
  OverlayDetailHost,
  ShellTabScene,
  dispatchHardwareKeyShortcut,
  getOverlayDetailStack,
  registerOverlayDetailRenderer,
  resetLinkRouter,
  type ShellRouteId,
} from '@/navigation';
import {
  listRecentOpenedItems,
  listRecentSearches,
  openCacheDatabase,
  recordRecentOpenedItem,
  recordRecentSearch,
  upsertCalendarSearchItems,
  upsertContactSearchItems,
  upsertMailSearchItems,
  upsertTaskSearchItems,
  type CacheStore,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { TagPillList } from '@/tags';
import {
  ThemeProvider,
  getPaletteTokens,
  type ResolvedColorMode,
  type SurfaceStyle,
} from '@/theme';

import type { AddressBook, GroupSummary, MailAccountResource } from '../contacts';
import { resetUnifiedSearchBus } from './search-bus';
import type { SearchCalendarResource, SearchTaskStageResource } from './search-query';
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

function setViewport(
  width: number,
  height: number,
  insets: { top: number; right: number; bottom: number; left: number } = {
    top: 20,
    right: 0,
    bottom: 20,
    left: 0,
  },
) {
  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });
  return {
    frame: { x: 0, y: 0, width, height },
    insets,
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

const TEST_CALENDARS: readonly SearchCalendarResource[] = [
  {
    id: 'cal_work',
    name: 'Work Calendar',
    slug: 'work',
    color: '#2563eb',
    dav_exposed: true,
    hidden: false,
    order: 0,
    read_only: false,
    etag: '"c1"',
  },
  {
    id: 'cal_personal',
    name: 'Personal Calendar',
    slug: 'personal',
    color: '#16a34a',
    dav_exposed: true,
    hidden: false,
    order: 1,
    read_only: false,
    etag: '"c2"',
  },
];

const TEST_STAGES: readonly SearchTaskStageResource[] = [
  {
    id: 'col_inbox',
    name: 'Inbox',
    role: 'inbox',
    position: '10',
    task_count: 3,
    etag: '"s1"',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  },
  {
    id: 'col_done',
    name: 'Done',
    role: 'done',
    position: '90',
    task_count: 1,
    etag: '"s2"',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  },
];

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
    from: {
      name: index === 2 ? 'Acme Billing' : 'Alice Chen',
      address: index === 2 ? 'billing@acme.example' : 'alice@studio.test',
    },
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
    emails: [index === 1 ? 'alice@studio.test' : `person${index}@studio.test`],
    name_highlight: {
      text: `Alice Contact ${index}`,
      spans: [{ start: 0, end: 5 }],
    },
    organization: index % 2 === 0 ? 'Friends' : 'Acme Studio',
    snippet: {
      text: index === 1 ? 'alice@studio.test' : `person${index}@studio.test`,
      spans: [],
    },
    ...overrides,
  };
}

function makeCalendarHit(index: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `evt_${index}`,
    calendar_id: index % 2 === 0 ? 'cal_personal' : 'cal_work',
    calendar: index % 2 === 0 ? 'Personal Calendar' : 'Work Calendar',
    start: `2026-12-2${Math.min(index, 9)}T14:00:00Z`,
    summary_highlight: {
      text: `Invoice Review #${index}`,
      spans: [{ start: 0, end: 7 }],
    },
    snippet: {
      text: `Conference Room ${index}`,
      spans: [],
    },
    ...(index === 1 ? { recurrence_id: '2026-12-21T14:00:00Z' } : {}),
    ...overrides,
  };
}

function makeTaskHit(index: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `tsk_${index}`,
    task_number: 10 + index,
    ref: `T-${10 + index}`,
    column_id: index === 4 ? 'col_done' : 'col_inbox',
    column_name: index === 4 ? 'Done' : 'Inbox',
    column_role: index === 4 ? 'done' : 'inbox',
    title: `Invoice Task #${index}`,
    title_highlight: {
      text: `Invoice Task #${index}`,
      spans: [{ start: 0, end: 7 }],
    },
    excerpt: {
      text: `Follow up on invoice #${index}`,
      spans: [{ start: 13, end: 20 }],
    },
    priority: index === 1 ? 'high' : 'medium',
    due_date: index === 1 ? '2026-12-17' : index === 2 ? '2026-12-10' : undefined,
    due_time: index === 1 ? '15:00' : undefined,
    has_recurrence: index === 3,
    is_done: index === 4,
    completed_at: index === 4 ? '2026-12-16T09:00:00Z' : undefined,
    tags: index === 1 ? ['release', 'billing'] : ['release'],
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
      if (url === '/api/v1/calendars') {
        return {
          data: { items: [], has_more: false, next_cursor: null },
          response: new Response(null, { status: 200 }),
        };
      }
      if (url === '/api/v1/tasks/columns') {
        return { data: { items: [] }, response: new Response(null, { status: 200 }) };
      }
      return {
        data: { items: [], has_more: false, next_cursor: null, total_count: 0 },
        response: new Response(null, { status: 200 }),
      };
    }),
    POST: jest.fn(async (url: string) => {
      if (url === '/api/v1/mail/sender-photos') {
        return { data: { items: [] }, response: new Response(null, { status: 200 }) };
      }
      return {
        data: {
          accounts: [],
          matched: 0,
          hydrated: 0,
          already_local: 0,
          limit: 50,
          limited: false,
        },
        response: new Response(null, { status: 200 }),
      };
    }),
  } as unknown as OutpostApiClient;
}

function createRichSearchApiClient(options?: {
  readonly failCalendar?: boolean;
  readonly calendarIncomplete?: boolean;
  readonly calendarHasMore?: boolean;
  readonly failCalendarLoadMore?: boolean;
  readonly tasksHasMore?: boolean;
  readonly failTasksLoadMore?: boolean;
  readonly calendarTimezone?: string;
}) {
  const getCalls: { url: string; query?: Record<string, unknown> }[] = [];
  const postCalls: { url: string; body?: Record<string, unknown> }[] = [];
  let remoteHydrated = false;

  const client = {
    GET: jest.fn(
      async (
        url: string,
        opts?: { params?: { query?: Record<string, unknown>; path?: Record<string, string> } },
      ) => {
        const query = opts?.params?.query;
        getCalls.push({ url, query });

        if (url === '/api/v1/mail/accounts') {
          return { data: { accounts: TEST_ACCOUNTS }, response: new Response(null, { status: 200 }) };
        }
        if (url === '/api/v1/address-books') {
          return {
            data: { address_books: TEST_BOOKS },
            response: new Response(null, { status: 200 }),
          };
        }
        if (url === '/api/v1/address-books/{id}/groups') {
          const bookId = opts?.params?.path?.id ?? '';
          return {
            data: { groups: TEST_GROUPS_BY_BOOK[bookId] ?? [] },
            response: new Response(null, { status: 200 }),
          };
        }
        if (url === '/api/v1/calendars') {
          return {
            data: { items: TEST_CALENDARS, has_more: false, next_cursor: null },
            response: new Response(null, { status: 200 }),
          };
        }
        if (url === '/api/v1/tasks/columns') {
          return { data: { items: TEST_STAGES }, response: new Response(null, { status: 200 }) };
        }
        if (url === '/api/v1/me/preferences') {
          return {
            data: {
              calendar_timezone: options?.calendarTimezone ?? 'America/Los_Angeles',
              calendar_week_start: 'monday',
              etag: '"pref_1"',
            },
            response: new Response(null, { status: 200 }),
          };
        }
        if (url === '/api/v1/mail/search') {
          const q = String(query?.q ?? '');
          const limit = Number(query?.limit ?? 25);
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
        if (url === '/api/v1/calendar/search') {
          if (options?.failCalendar) {
            throw new Error('Calendar search temporarily unavailable');
          }
          if (query?.cursor && options?.failCalendarLoadMore) {
            throw new Error('Calendar pagination failed');
          }
          const limit = Number(query?.limit ?? 25);
          const calId = query?.calendar_id ? String(query.calendar_id) : null;
          let hits = [
            makeCalendarHit(1),
            makeCalendarHit(2),
            makeCalendarHit(3),
            makeCalendarHit(4),
            makeCalendarHit(5),
            makeCalendarHit(6),
          ];
          if (calId) {
            hits = hits.filter((e) => e.calendar_id === calId);
          }
          const sliced = hits.slice(0, limit);
          const hasMore = Boolean(options?.calendarHasMore) || hits.length > limit;
          return {
            data: {
              items: sliced,
              has_more: hasMore,
              next_cursor: hasMore ? 'cal_cursor_2' : null,
              incomplete: Boolean(options?.calendarIncomplete),
            },
            response: new Response(null, { status: 200 }),
          };
        }
        if (url === '/api/v1/tasks/search') {
          if (query?.cursor && options?.failTasksLoadMore) {
            throw new Error('Tasks pagination failed');
          }
          const q = String(query?.q ?? '');
          const limit = Number(query?.limit ?? 25);
          let hits = [
            makeTaskHit(1),
            makeTaskHit(2),
            makeTaskHit(3),
            makeTaskHit(4),
            makeTaskHit(5),
            makeTaskHit(6),
          ];
          if (q.includes('priority:high')) {
            hits = hits.filter((t) => t.priority === 'high');
          }
          if (q.includes('is:done')) {
            hits = hits.filter((t) => t.is_done);
          }
          if (q.includes('is:recurring')) {
            hits = hits.filter((t) => t.has_recurrence);
          }
          const sliced = hits.slice(0, limit);
          const hasMore = Boolean(options?.tasksHasMore) || hits.length > limit;
          return {
            data: {
              items: sliced,
              has_more: hasMore,
              next_cursor: hasMore ? 'tsk_cursor_2' : null,
              total_count: hits.length,
            },
            response: new Response(null, { status: 200 }),
          };
        }
        if (url === '/api/v1/calendar/events/{id}') {
          const eventId = opts?.params?.path?.id ?? 'evt_1';
          return {
            data: {
              id: eventId,
              calendar_id: 'cal_work',
              summary: `Calendar Detail Event (${eventId})`,
              location: 'Studio Boardroom',
              description: 'Review Q4 roadmap',
              start: '2026-12-21T14:00:00Z',
              end: '2026-12-21T15:00:00Z',
              availability: 'busy',
              wall_start: '2026-12-21T14:00:00',
              wall_end: '2026-12-21T15:00:00',
              editable_start: true,
              recurring: false,
              etag: '"evt_etag_1"',
              icalendar: '',
              alarm_offsets: null,
              other_alarms: 0,
              attendees: null,
              can_counter: false,
            },
            response: new Response(null, { status: 200 }),
          };
        }
        if (url === '/api/v1/tasks/{id}') {
          const taskId = opts?.params?.path?.id ?? 'T-11';
          return {
            data: {
              id: 'tsk_1',
              task_number: 11,
              ref: 'T-11',
              column_id: 'col_inbox',
              title: `Task Detail Preview (${taskId})`,
              description: 'Confirm invoice line items',
              priority: 'high',
              position: '10',
              due_date: '2026-12-17',
              has_recurrence: false,
              tags: ['release'],
              created_at: '2026-12-10T00:00:00Z',
              updated_at: '2026-12-17T00:00:00Z',
              version: 1,
              etag: '"tsk_etag_1"',
            },
            response: new Response(null, { status: 200 }),
          };
        }
        if (url === '/api/v1/tasks/linked') {
          return { data: { items: [] }, response: new Response(null, { status: 200 }) };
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
          return {
            data: { group_ids: ['grp_design'], categories: [] },
            response: new Response(null, { status: 200 }),
          };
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
      },
    ),
    POST: jest.fn(async (url: string, opts?: { body?: Record<string, unknown> }) => {
      postCalls.push({ url, body: opts?.body });
      if (url === '/api/v1/mail/sender-photos') {
        return {
          data: {
            items: [
              {
                email: 'alice@studio.test',
                source: 'contact',
                contact_id: 'cnt_1',
                photo_url: '/api/v1/contacts/cnt_1/photo',
              },
              {
                email: 'billing@acme.example',
                message_id: 'msg_2',
                source: 'bimi',
                photo_url: '/api/v1/mail/messages/msg_2/bimi-logo',
              },
            ],
          },
          response: new Response(null, { status: 200 }),
        };
      }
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

describe('Wave 2 Unified Search (#1127)', () => {
  let tempDir: string;
  let cacheStore: CacheStore;

  beforeEach(async () => {
    clearAuthorizedImageCache();
    resetLinkRouter();
    resetUnifiedSearchBus();
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-unified-search-'));
    const opened = await openCacheDatabase({
      driver: createNodeSqliteDriver(),
      dbPath: path.join(tempDir, 'cache.db'),
    });
    cacheStore = opened.store;
  });

  afterEach(async () => {
    await cleanup();
    resetLinkRouter();
    resetUnifiedSearchBus();
    jest.restoreAllMocks();
    await cacheStore.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('opens from ShellHeader and Cmd+K/Ctrl+K defaulting to current App (Email, Contacts, Calendar, Tasks; All on unbuilt Apps), widens to All in one tap, and supports #tag launches scoped to All', async () => {
    const initialMetrics = setViewport(1024, 768);
    const qc = createTestQueryClient();
    const { client, getCalls } = createRichSearchApiClient();

    function ShellHarness() {
      const [activeRoute, setActiveRoute] = React.useState<ShellRouteId>('calendar');
      return (
        <AppShell
          activeRoute={activeRoute}
          onNavigate={setActiveRoute}
          overlayHost={
            <UnifiedSearchHost
              apiClient={client}
              cacheStore={cacheStore}
              debounceMs={0}
            />
          }
        >
          <View>
            <Text testID="active-route-label">{activeRoute}</Text>
            <TagPillList tags={['release']} testID="harness-tag-pills" />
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

    // 1. From Calendar tab -> defaults to Calendar scope, showing All/Email/Contacts/Calendar/Tasks (and omitting Drive/Notes).
    await fireEvent.press(screen.getByTestId('shell-header-search-button'));
    expect(screen.getByTestId('unified-search-screen')).toBeTruthy();
    expect(
      screen.getByTestId('unified-search-scope-calendar').props.accessibilityState?.selected,
    ).toBe(true);
    expect(screen.getByTestId('unified-search-scope-all')).toBeTruthy();
    expect(screen.getByTestId('unified-search-scope-email')).toBeTruthy();
    expect(screen.getByTestId('unified-search-scope-contacts')).toBeTruthy();
    expect(screen.getByTestId('unified-search-scope-calendar')).toBeTruthy();
    expect(screen.getByTestId('unified-search-scope-tasks')).toBeTruthy();
    expect(screen.queryByTestId('unified-search-scope-drive')).toBeNull();
    expect(screen.queryByTestId('unified-search-scope-notes')).toBeNull();

    // Widen to All in one chip tap preserving typed text
    await fireEvent.changeText(screen.getByTestId('unified-search-input'), 'invoice');
    await fireEvent.press(screen.getByTestId('unified-search-scope-all'));
    expect(screen.getByTestId('unified-search-scope-all').props.accessibilityState?.selected).toBe(
      true,
    );
    expect(screen.getByTestId('unified-search-input').props.value).toBe('invoice');
    await fireEvent.press(screen.getByTestId('unified-search-close-button'));

    // 2. From Tasks tab -> Cmd+K defaults to Tasks scope.
    await fireEvent.press(screen.getByTestId('nav-rail-tasks'));
    await act(async () => {
      dispatchHardwareKeyShortcut({ key: 'k', metaKey: true });
    });
    expect(
      screen.getByTestId('unified-search-scope-tasks').props.accessibilityState?.selected,
    ).toBe(true);
    await fireEvent.press(screen.getByTestId('unified-search-close-button'));

    // 3. From unbuilt Notes tab -> Ctrl+K falls back to All scope.
    await fireEvent.press(screen.getByTestId('nav-rail-notes'));
    await act(async () => {
      dispatchHardwareKeyShortcut({ key: 'k', ctrlKey: true });
    });
    expect(screen.getByTestId('unified-search-scope-all').props.accessibilityState?.selected).toBe(
      true,
    );
    await fireEvent.press(screen.getByTestId('unified-search-close-button'));

    // 4. Tapping a #tag pill in TagPillList launches Unified Search scoped to All with `#release` passed to Tasks & Calendar!
    await fireEvent.press(screen.getByTestId('harness-tag-pills-pill-release'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-screen')).toBeTruthy();
      expect(
        screen.getByTestId('unified-search-scope-all').props.accessibilityState?.selected,
      ).toBe(true);
      expect(screen.getByTestId('unified-search-input').props.value).toBe('#release');
      expect(
        getCalls.some((c) => c.url === '/api/v1/tasks/search' && c.query?.q === '#release'),
      ).toBe(true);
      expect(
        getCalls.some((c) => c.url === '/api/v1/calendar/search' && c.query?.q === '#release'),
      ).toBe(true);
    });
  });

  it('shows recent searches (up to 6) and recently opened items (up to 15) before typing, clears both via Clear, and omits commands / Go to / > / create:', async () => {
    const initialMetrics = setViewport(390, 844);
    const qc = createTestQueryClient();
    const apiClient = createEmptyApiClient();

    for (let i = 1; i <= 8; i += 1) {
      await recordRecentSearch(cacheStore, {
        query: `recent query ${i}`,
        scope: i % 4 === 0 ? 'tasks' : i % 3 === 0 ? 'calendar' : i % 2 === 0 ? 'contacts' : 'mail',
        searchedAt: `2026-12-19T10:${String(i).padStart(2, '0')}:00.000Z`,
      });
    }
    for (let i = 1; i <= 18; i += 1) {
      const pillar =
        i % 4 === 0 ? 'tasks' : i % 3 === 0 ? 'calendar' : i % 2 === 0 ? 'contacts' : 'mail';
      await recordRecentOpenedItem(cacheStore, {
        pillar,
        itemId: `${pillar}_${i}`,
        title: `Opened Item ${i}`,
        subtitle: pillar === 'tasks' ? 'Inbox' : pillar === 'calendar' ? 'Work Calendar' : 'Acme Corp',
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

  it('fans out online Email, Contacts, Calendar, and Tasks in parallel, exercises every Calendar & Tasks filter chip, survives partial App failures, and runs remote IMAP search', async () => {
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
              calendars={TEST_CALENDARS}
              taskStages={TEST_STAGES}
              timezone="America/Los_Angeles"
              today="2026-12-17"
              debounceMs={0}
              onClose={jest.fn()}
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    // Parallel fan-out across all 4 shipped Apps (limit 5 each in All scope)
    await fireEvent.changeText(screen.getByTestId('unified-search-input'), 'invoice');

    await waitFor(() => {
      expect(screen.getAllByTestId(/^unified-search-mail-hit-/)).toHaveLength(5);
      expect(screen.getAllByTestId(/^unified-search-contact-hit-/)).toHaveLength(5);
      expect(screen.getAllByTestId(/^unified-search-calendar-hit-/)).toHaveLength(5);
      expect(screen.getAllByTestId(/^unified-search-task-hit-/)).toHaveLength(5);
    });

    expect(screen.getByTestId('unified-search-see-all-email')).toBeTruthy();
    expect(screen.getByTestId('unified-search-see-all-contacts')).toBeTruthy();
    expect(screen.getByTestId('unified-search-see-all-calendar')).toBeTruthy();
    expect(screen.getByTestId('unified-search-see-all-tasks')).toBeTruthy();

    // See all in Calendar -> exercises Calendar picker + all 6 date range chips (Any time, Today, This week, Next 30 days, Past 30 days, Custom)
    await fireEvent.press(screen.getByTestId('unified-search-see-all-calendar'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-calendar-hit-evt_6')).toBeTruthy();
    });

    // Clear query text to verify Calendar chip-only filter search works online!
    await fireEvent.changeText(screen.getByTestId('unified-search-input'), '');
    await fireEvent.press(screen.getByTestId('unified-search-filter-calendar'));
    await fireEvent.press(screen.getByTestId('unified-search-calendar-option-cal_work'));
    await waitFor(() => {
      expect(
        getCalls.some(
          (c) => c.url === '/api/v1/calendar/search' && c.query?.calendar_id === 'cal_work',
        ),
      ).toBe(true);
    });

    // Cycle every Calendar date range preset chip
    await fireEvent.press(screen.getByTestId('unified-search-filter-cal-range-today'));
    await waitFor(() => {
      expect(
        getCalls.some(
          (c) =>
            c.url === '/api/v1/calendar/search' &&
            c.query?.start === '2026-12-17' &&
            c.query?.end === '2026-12-18',
        ),
      ).toBe(true);
    });

    await fireEvent.press(screen.getByTestId('unified-search-filter-cal-range-this_week'));
    await waitFor(() => {
      expect(
        getCalls.some(
          (c) =>
            c.url === '/api/v1/calendar/search' &&
            c.query?.start === '2026-12-14' &&
            c.query?.end === '2026-12-21',
        ),
      ).toBe(true);
    });

    await fireEvent.press(screen.getByTestId('unified-search-filter-cal-range-next_30_days'));
    await waitFor(() => {
      expect(
        getCalls.some(
          (c) =>
            c.url === '/api/v1/calendar/search' &&
            c.query?.start === '2026-12-17' &&
            c.query?.end === '2027-01-16',
        ),
      ).toBe(true);
    });

    await fireEvent.press(screen.getByTestId('unified-search-filter-cal-range-past_30_days'));
    await waitFor(() => {
      expect(
        getCalls.some(
          (c) =>
            c.url === '/api/v1/calendar/search' &&
            c.query?.start === '2026-11-18' &&
            c.query?.end === '2026-12-18',
        ),
      ).toBe(true);
    });

    await fireEvent.press(screen.getByTestId('unified-search-filter-cal-range-custom'));
    // SF6: Use native CalendarDatePickerModal for custom start & end dates (inverted range shows validation error).
    await fireEvent.press(screen.getByTestId('unified-search-cal-custom-start-button'));
    await fireEvent.press(screen.getByTestId('unified-search-cal-date-picker-modal-day-2026-12-20'));
    await fireEvent.press(screen.getByTestId('unified-search-cal-custom-end-button'));
    await fireEvent.press(screen.getByTestId('unified-search-cal-date-picker-modal-day-2026-12-10'));
    expect(screen.getByTestId('unified-search-cal-range-error')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('unified-search-cal-custom-start-button'));
    await fireEvent.press(screen.getByTestId('unified-search-cal-date-picker-modal-day-2026-12-01'));
    await waitFor(() => {
      expect(screen.queryByTestId('unified-search-cal-range-error')).toBeNull();
      expect(
        getCalls.some(
          (c) =>
            c.url === '/api/v1/calendar/search' &&
            c.query?.start === '2026-12-01' &&
            c.query?.end === '2026-12-11',
        ),
      ).toBe(true);
    });

    await fireEvent.press(screen.getByTestId('unified-search-filter-cal-range-any'));

    // Switch to Tasks scope and exercise EVERY Tasks filter chip (all 9!) with empty text (chip-only search)
    await fireEvent.press(screen.getByTestId('unified-search-scope-tasks'));

    const taskChipExpectations = [
      ['unified-search-filter-task-due-today', 'due:today'],
      ['unified-search-filter-task-overdue', 'due:overdue'],
      ['unified-search-filter-task-high-priority', 'priority:high'],
      ['unified-search-filter-task-open', 'is:open'],
      ['unified-search-filter-task-done', 'is:done'],
      ['unified-search-filter-task-blocked', 'is:blocked'],
      ['unified-search-filter-task-recurring', 'is:recurring'],
      ['unified-search-filter-task-archive', 'in:archive'],
      ['unified-search-filter-task-trash', 'in:trash'],
    ] as const;

    for (const [chipTestId, expectedToken] of taskChipExpectations) {
      await fireEvent.press(screen.getByTestId(chipTestId));
      await waitFor(() => {
        expect(
          getCalls.some(
            (c) =>
              c.url === '/api/v1/tasks/search' &&
              String(c.query?.q ?? '').includes(expectedToken),
          ),
        ).toBe(true);
      });
      // Toggle off to keep each check clean
      await fireEvent.press(screen.getByTestId(chipTestId));
    }

    // Email scope: silent Semantic Search hit #6 + remote IMAP search still works
    await fireEvent.press(screen.getByTestId('unified-search-scope-email'));
    await fireEvent.changeText(screen.getByTestId('unified-search-input'), 'from:alice invoice');
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-mail-hit-msg_6')).toBeTruthy();
    });
    expect(screen.getByText('Vendor Billing Summary')).toBeTruthy();
    expect(screen.queryByText(/semantic/i)).toBeNull();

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
  });

  it('survives partial per-App online failures via Promise.allSettled while showing surviving App sections', async () => {
    const initialMetrics = setViewport(390, 844);
    const qc = createTestQueryClient();
    const { client } = createRichSearchApiClient({ failCalendar: true });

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
              calendars={TEST_CALENDARS}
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
      expect(screen.getByTestId('unified-search-task-hit-tsk_1')).toBeTruthy();
      expect(screen.getByTestId('unified-search-section-error-calendar')).toBeTruthy();
    });
  });

  it('honors user calendar_timezone from /api/v1/me/preferences, surfaces Calendar incomplete notice, and displays inline errors when Load more fails', async () => {
    const initialMetrics = setViewport(390, 844);
    const qc = createTestQueryClient();
    const { client, getCalls } = createRichSearchApiClient({
      calendarTimezone: 'Asia/Tokyo',
      calendarIncomplete: true,
      calendarHasMore: true,
      failCalendarLoadMore: true,
      tasksHasMore: true,
      failTasksLoadMore: true,
    });

    await render(
      <QueryClientProvider client={qc}>
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
            <UnifiedSearchScreen
              initialScope="calendar"
              apiClient={client}
              cacheStore={cacheStore}
              calendars={TEST_CALENDARS}
              debounceMs={0}
              onClose={jest.fn()}
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    // SF3: Wait for /api/v1/me/preferences to resolve Asia/Tokyo, then search Calendar
    await waitFor(() => {
      expect(getCalls.some((c) => c.url === '/api/v1/me/preferences')).toBe(true);
    });

    await fireEvent.changeText(screen.getByTestId('unified-search-input'), 'invoice');

    await waitFor(() => {
      expect(
        getCalls.some(
          (c) => c.url === '/api/v1/calendar/search' && c.query?.timezone === 'Asia/Tokyo',
        ),
      ).toBe(true);
      // SF5: Calendar `incomplete: true` surfaces calm truncation notice
      expect(screen.getByTestId('unified-search-calendar-incomplete-notice')).toBeTruthy();
      expect(
        screen.getByText(
          'Some recurring results were truncated — narrow the date range to see more.',
        ),
      ).toBeTruthy();
      expect(screen.getByTestId('unified-search-load-more-calendar')).toBeTruthy();
    });

    // SF4: Failed Calendar "Load more" surfaces inline error instead of unhandled rejection
    await fireEvent.press(screen.getByTestId('unified-search-load-more-calendar'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-load-more-error-calendar')).toBeTruthy();
      expect(screen.getByText('Calendar pagination failed')).toBeTruthy();
    });

    // SF4: Failed Tasks "Load more" also surfaces inline error cleanly
    await fireEvent.press(screen.getByTestId('unified-search-scope-tasks'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-load-more-tasks')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('unified-search-load-more-tasks'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-load-more-error-tasks')).toBeTruthy();
      expect(screen.getByText('Tasks pagination failed')).toBeTruthy();
    });
  });

  it('renders PersonAvatar Contact photos and verified BIMI SVG logos in Email and Contacts search rows via chunked /api/v1/mail/sender-photos', async () => {
    const initialMetrics = setViewport(390, 844);
    const qc = createTestQueryClient();
    const { client, postCalls } = createRichSearchApiClient();

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const bimiSvgBytes = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#0ea5e9"/></svg>',
    );
    const avatarFetch = jest.fn(async (input: string) => {
      if (input.includes('/bimi-logo')) {
        return {
          ok: true,
          headers: {
            get: (name: string) => (name.toLowerCase() === 'content-type' ? 'image/svg+xml' : null),
          },
          arrayBuffer: async () => bimiSvgBytes.buffer,
        };
      }
      return {
        ok: true,
        headers: {
          get: (name: string) => (name.toLowerCase() === 'content-type' ? 'image/png' : null),
        },
        arrayBuffer: async () => pngBytes.buffer,
      };
    }) as unknown as typeof fetch;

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
              instanceUrl="https://outpost.example.test"
              getAccessToken={async () => 'tok-test'}
              fetchImpl={avatarFetch}
              debounceMs={0}
              onClose={jest.fn()}
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await fireEvent.changeText(screen.getByTestId('unified-search-input'), 'invoice');

    await waitFor(() => {
      expect(postCalls.some((c) => c.url === '/api/v1/mail/sender-photos')).toBe(true);
      // Email row 1 (Alice Chen): Contact photo PNG rendered inside PersonAvatar
      const mailContactImg = screen.getByTestId('unified-search-mail-avatar-image-msg_1');
      expect(mailContactImg.props.source).toEqual({ uri: 'data:image/png;base64,iVBORw==' });

      // Email row 2 (Acme Billing): Verified BIMI SVG rendered via SvgXml inside PersonAvatar
      const mailBimiSvg = screen.getByTestId('unified-search-mail-avatar-image-msg_2');
      expect(mailBimiSvg.type).toBe('RNSVGSvgView');

      // Contacts row 1 (Alice Contact 1): Contact photo PNG rendered inside PersonAvatar
      const contactPhotoImg = screen.getByTestId('unified-search-contact-avatar-image-cnt_1');
      expect(contactPhotoImg.props.source).toEqual({ uri: 'data:image/png;base64,iVBORw==' });

      // Contacts row 2 (no photo): deterministic initials fallback inside PersonAvatar
      expect(screen.getByTestId('unified-search-contact-avatar-initials-cnt_2')).toBeTruthy();
    });

    // Cached search sender-photos query data must be a plain JSON-serializable record (never a JS Map).
    const cachedPhotoQueries = qc.getQueriesData<Record<string, unknown>>({
      queryKey: ['unified-search', 'sender-photos'],
    });
    expect(cachedPhotoQueries.length).toBeGreaterThan(0);
    const cachedRecord = cachedPhotoQueries[0]?.[1];
    expect(cachedRecord).toBeDefined();
    expect(cachedRecord instanceof Map).toBe(false);
    expect(JSON.parse(JSON.stringify(cachedRecord))).toEqual(cachedRecord);
    expect(Object.keys(cachedRecord ?? {}).length).toBeGreaterThan(0);
  });

  it('queries cache.db v3 FTS5 offline across Email, Contacts, Calendar, and Tasks under "Offline: results from this device" including chip-only filter searches', async () => {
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
    ]);
    await upsertCalendarSearchItems(cacheStore, [
      {
        eventId: 'evt_off_1',
        calendarId: 'cal_work',
        calendarName: 'Work Calendar',
        summary: 'Budget Planning Meeting',
        location: 'Room A',
        start: '2026-12-17T16:00:00Z',
        end: '2026-12-17T17:00:00Z',
      },
      {
        eventId: 'evt_off_2',
        calendarId: 'cal_personal',
        calendarName: 'Personal Calendar',
        summary: 'Dentist Appointment',
        start: '2026-12-28T11:00:00Z',
        end: '2026-12-28T12:00:00Z',
      },
    ]);
    await upsertTaskSearchItems(cacheStore, [
      {
        taskId: 'tsk_off_1',
        taskNumber: 21,
        ref: 'T-21',
        columnId: 'col_inbox',
        columnName: 'Inbox',
        title: 'Finalize Budget Deck',
        priority: 'high',
        dueDate: '2026-12-17',
        isBlocked: true,
        hasRecurrence: false,
        tags: ['finance'],
      },
      {
        taskId: 'tsk_off_2',
        taskNumber: 22,
        ref: 'T-22',
        columnId: 'col_inbox',
        columnName: 'Inbox',
        title: 'Archived Old Budget',
        priority: 'low',
        archivedAt: '2026-11-15T10:00:00Z',
        hasRecurrence: false,
        isBlocked: false,
        tags: ['finance'],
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
              today="2026-12-17"
              timezone="UTC"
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
      expect(screen.getByTestId('unified-search-contact-hit-cnt_off_1')).toBeTruthy();
      expect(screen.getByTestId('unified-search-calendar-hit-evt_off_1')).toBeTruthy();
      expect(screen.getByTestId('unified-search-task-hit-tsk_off_1')).toBeTruthy();
    });

    // Zero online search requests were issued while offline.
    expect(
      getCalls.some(
        (c) =>
          c.url === '/api/v1/mail/search' ||
          c.url === '/api/v1/contacts/search' ||
          c.url === '/api/v1/calendar/search' ||
          c.url === '/api/v1/tasks/search',
      ),
    ).toBe(false);

    // Offline chip-only filter search with EMPTY query text in Calendar scope (Today chip + N7 offline Calendar picker populated from cache.db!)
    await fireEvent.press(screen.getByTestId('unified-search-scope-calendar'));
    await fireEvent.changeText(screen.getByTestId('unified-search-input'), '');
    await fireEvent.press(screen.getByTestId('unified-search-filter-calendar'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-calendar-option-cal_personal')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('unified-search-calendar-option-cal_personal'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-calendar-hit-evt_off_2')).toBeTruthy();
      expect(screen.queryByTestId('unified-search-calendar-hit-evt_off_1')).toBeNull();
    });
    await fireEvent.press(screen.getByTestId('unified-search-filter-calendar'));
    await fireEvent.press(screen.getByTestId('unified-search-calendar-option-all'));
    await fireEvent.press(screen.getByTestId('unified-search-filter-cal-range-today'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-calendar-hit-evt_off_1')).toBeTruthy();
      expect(screen.queryByTestId('unified-search-calendar-hit-evt_off_2')).toBeNull();
    });

    // Offline chip-only filter search with EMPTY query text in Tasks scope (Archive chip + Blocked chip)
    await fireEvent.press(screen.getByTestId('unified-search-scope-tasks'));
    await fireEvent.press(screen.getByTestId('unified-search-filter-task-archive'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-task-hit-tsk_off_2')).toBeTruthy();
      expect(screen.queryByTestId('unified-search-task-hit-tsk_off_1')).toBeNull();
    });

    await fireEvent.press(screen.getByTestId('unified-search-filter-task-archive'));
    await fireEvent.press(screen.getByTestId('unified-search-filter-task-blocked'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-task-hit-tsk_off_1')).toBeTruthy();
      expect(screen.queryByTestId('unified-search-task-hit-tsk_off_2')).toBeNull();
    });
  });

  it('opens Calendar & Task results on phones via #1125 openInAppLink overlay stack and closes Unified Search cleanly, while preserving Email/Contact 1-pane Back', async () => {
    const initialMetrics = setViewport(390, 844);
    const qc = createTestQueryClient();
    const { client } = createRichSearchApiClient();
    const onClose = jest.fn();

    registerOverlayDetailRenderer('calendar-event', ({ target }) => (
      <Text testID={`phone-cal-overlay-${target.id}`}>{`${target.id}|${target.occurrence ?? ''}|${target.date ?? ''}`}</Text>
    ));
    registerOverlayDetailRenderer('task', ({ target }) => (
      <Text testID={`phone-task-overlay-${target.id}`}>{`Overlay Task ${target.id}`}</Text>
    ));

    await render(
      <QueryClientProvider client={qc}>
        <SafeAreaProvider initialMetrics={initialMetrics}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
            <View style={{ flex: 1 }}>
              <UnifiedSearchScreen
                initialScope="all"
                apiClient={client}
                cacheStore={cacheStore}
                accounts={TEST_ACCOUNTS}
                addressBooks={TEST_BOOKS}
                groupsByBook={TEST_GROUPS_BY_BOOK}
                calendars={TEST_CALENDARS}
                debounceMs={0}
                onClose={onClose}
              />
              <OverlayDetailHost />
            </View>
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await fireEvent.changeText(screen.getByTestId('unified-search-input'), 'invoice');
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-mail-hit-msg_1')).toBeTruthy();
      expect(
        screen.getByTestId('unified-search-calendar-hit-evt_1-2026-12-21T14:00:00Z'),
      ).toBeTruthy();
      expect(screen.getByTestId('unified-search-task-hit-tsk_1')).toBeTruthy();
    });

    // Tapping Email opens inline 1-pane detail and Back preserves query.
    await fireEvent.press(screen.getByTestId('unified-search-mail-hit-msg_1'));
    await waitFor(() => {
      expect(screen.getByTestId('unified-search-email-detail')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('unified-search-two-pane-back-button'));
    expect(screen.getByTestId('unified-search-input').props.value).toBe('invoice');

    // Tapping Calendar event on phone pushes #1125 overlay with id, recurrenceId, date & closes Unified Search!
    await fireEvent.press(
      screen.getByTestId('unified-search-calendar-hit-evt_1-2026-12-21T14:00:00Z'),
    );
    await waitFor(() => {
      expect(screen.getByTestId('phone-cal-overlay-evt_1')).toBeTruthy();
    });
    expect(getOverlayDetailStack().at(-1)?.target).toMatchObject({
      kind: 'calendar-event',
      id: 'evt_1',
      occurrence: '2026-12-21T14:00:00Z',
      date: '2026-12-21',
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Unwind the Calendar overlay before tapping the Task result in Unified Search.
    await fireEvent.press(screen.getByTestId('overlay-detail-back-button'));
    expect(screen.queryByTestId('phone-cal-overlay-evt_1')).toBeNull();

    // Tapping Task on phone pushes #1125 overlay with ref/id & closes Unified Search!
    await fireEvent.press(screen.getByTestId('unified-search-task-hit-tsk_1'));
    await waitFor(() => {
      expect(screen.getByTestId('phone-task-overlay-T-11')).toBeTruthy();
    });
    expect(getOverlayDetailStack().at(-1)?.target).toMatchObject({
      kind: 'task',
      id: 'T-11',
    });
    expect(onClose).toHaveBeenCalledTimes(2);

    // All opened items were recorded in recent_opened_items.
    await waitFor(async () => {
      const opened = await listRecentOpenedItems(cacheStore);
      expect(opened.map((entry) => `${entry.pillar}:${entry.itemId}`)).toEqual([
        'tasks:tsk_1',
        'calendar:evt_1',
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
    'renders tablet 2-pane Unified Search with concrete per-style visual diffs and lazy CalendarEventDetailPane / TaskDetailPane previews in %s surface (%s mode)',
    async (surface, mode) => {
      const initialMetrics = setViewport(1024, 768);
      const qc = createTestQueryClient();
      const { client } = createRichSearchApiClient();
      const expectedColors = getPaletteTokens('graphite', mode).colors;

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
                calendars={TEST_CALENDARS}
                taskStages={TEST_STAGES}
                debounceMs={0}
                onClose={jest.fn()}
              />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      const rootStyle = StyleSheet.flatten(screen.getByTestId('unified-search-screen').props.style);
      expect(rootStyle.backgroundColor).toBe(expectedColors.bgChrome);

      const twoPaneStyle = StyleSheet.flatten(
        screen.getByTestId('unified-search-two-pane').props.style,
      );
      const listPaneStyle = StyleSheet.flatten(
        screen.getByTestId('unified-search-two-pane-list-pane').props.style,
      );
      const detailPaneStyle = StyleSheet.flatten(
        screen.getByTestId('unified-search-two-pane-detail-pane').props.style,
      );

      // Concrete per-style visual diffs across all 3 tablet Surface styles!
      if (surface === 'inset') {
        expect(twoPaneStyle.padding).toBe(12);
        expect(twoPaneStyle.gap).toBe(12);
        expect(listPaneStyle.borderRadius).toBe(10);
        expect(detailPaneStyle.borderRadius).toBe(10);
        expect(screen.queryByTestId('unified-search-two-pane-divider')).toBeNull();
      } else if (surface === 'hybrid') {
        expect(twoPaneStyle.padding).toBe(12);
        expect(screen.getByTestId('unified-search-two-pane-divider')).toBeTruthy();
        const hybridSheet = StyleSheet.flatten(
          screen.getByTestId('unified-search-hybrid-sheet').props.style,
        );
        expect(hybridSheet.borderRadius).toBe(10);
        expect(hybridSheet.borderWidth).toBe(1);
      } else {
        expect(twoPaneStyle.padding ?? 0).toBe(0);
        expect(listPaneStyle.backgroundColor).toBe(expectedColors.bgSidebar);
        expect(detailPaneStyle.backgroundColor).toBe(expectedColors.bgCanvas);
        expect(screen.getByTestId('unified-search-two-pane-divider')).toBeTruthy();
      }

      // Search & verify lazy inline 2-pane previews for Email, Contacts, Calendar, and Tasks!
      await fireEvent.changeText(screen.getByTestId('unified-search-input'), 'invoice');
      await waitFor(() => {
        expect(screen.getByTestId('unified-search-mail-hit-msg_1')).toBeTruthy();
        expect(screen.getByTestId('unified-search-contact-hit-cnt_1')).toBeTruthy();
        expect(
          screen.getByTestId('unified-search-calendar-hit-evt_1-2026-12-21T14:00:00Z'),
        ).toBeTruthy();
        expect(screen.getByTestId('unified-search-task-hit-tsk_1')).toBeTruthy();
      });

      // Row card styling distinguishes inset vs hybrid/flat
      const mailRowStyle = StyleSheet.flatten(
        screen.getByTestId('unified-search-mail-hit-msg_1').props.style,
      );
      if (surface === 'inset') {
        expect(mailRowStyle.borderWidth).toBe(1);
        expect(mailRowStyle.borderRadius).toBe(8);
      } else {
        expect(mailRowStyle.borderWidth ?? 0).toBe(0);
      }

      // Calendar inline 2-pane preview (lazy-loaded CalendarEventDetailPane)
      await fireEvent.press(
        screen.getByTestId('unified-search-calendar-hit-evt_1-2026-12-21T14:00:00Z'),
      );
      await waitFor(() => {
        expect(screen.getByText('Calendar Detail Event (evt_1)')).toBeTruthy();
      });
      expect(
        screen.getByTestId('unified-search-calendar-hit-evt_1-2026-12-21T14:00:00Z'),
      ).toBeTruthy();

      // Task inline 2-pane preview (lazy-loaded TaskDetailPane)
      await fireEvent.press(screen.getByTestId('unified-search-task-hit-tsk_1'));
      await waitFor(() => {
        expect(screen.getByTestId('unified-search-task-detail')).toBeTruthy();
      });
      expect(screen.getByTestId('unified-search-input').props.value).toBe('invoice');

      // Contact inline 2-pane preview
      await fireEvent.press(screen.getByTestId('unified-search-contact-hit-cnt_1'));
      await waitFor(() => {
        expect(screen.getByTestId('contact-detail-pane')).toBeTruthy();
      });
    },
  );

  it.each<{
    readonly label: string;
    readonly width: number;
    readonly height: number;
    readonly insets: { top: number; right: number; bottom: number; left: number };
    readonly surface: SurfaceStyle;
    readonly mode: ResolvedColorMode;
  }>([
    {
      label: 'upright phone light (inset ignored)',
      width: 390,
      height: 844,
      insets: { top: 47, right: 0, bottom: 34, left: 0 },
      surface: 'inset',
      mode: 'light',
    },
    {
      label: 'sideways phone dark (hybrid ignored, left/right notch insets)',
      width: 844,
      height: 390,
      insets: { top: 0, right: 47, bottom: 21, left: 47 },
      surface: 'hybrid',
      mode: 'dark',
    },
  ])(
    'renders single Phone look with all four safe-area insets for $label',
    async ({ width, height, insets, surface, mode }) => {
      const initialMetrics = setViewport(width, height, insets);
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
                debounceMs={0}
                onClose={jest.fn()}
              />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      const rootStyle = StyleSheet.flatten(screen.getByTestId('unified-search-screen').props.style);
      expect(rootStyle.paddingTop).toBe(insets.top);
      expect(rootStyle.paddingBottom).toBe(insets.bottom);
      expect(rootStyle.paddingLeft).toBe(insets.left);
      expect(rootStyle.paddingRight).toBe(insets.right);

      // Phone look stays single-pane (even at 844x390 sideways!) with no tablet divider or inset margin
      expect(screen.queryByTestId('unified-search-two-pane-divider')).toBeNull();
      expect(screen.queryByTestId('unified-search-hybrid-sheet')).toBeNull();
      expect(screen.getByTestId('unified-search-two-pane-list-pane')).toBeTruthy();
      expect(screen.queryByTestId('unified-search-two-pane-detail-pane')).toBeNull();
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
