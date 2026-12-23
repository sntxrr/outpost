import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import { MOBILE_CAPABILITIES } from '../auth/capabilities';
import {
  createDiskFullGuard,
  getCachedCalendarEvent,
  getCachedContact,
  getCachedDriveBreadcrumbs,
  getCachedDriveItem,
  getCachedMailConversation,
  getCachedMailMessage,
  getCachedMailSafeHtml,
  listCachedCalendarOccurrences,
  listCachedContacts,
  listCachedDriveChildren,
  listCachedMailConversations,
  openCacheDatabase,
  upsertCachedCalendarOccurrences,
  upsertCachedContacts,
  upsertCachedDriveItems,
  upsertCachedMailConversations,
  upsertCachedMailMessages,
} from '../storage';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import {
  fetchCalendarOccurrencesRange,
  readCachedCalendarsFromDb,
  readCachedOccurrencesFromDb,
} from '../screens/calendar/calendar-queries';
import {
  readCachedAddressBooksFromDb,
  readCachedContactGroupsFromDb,
  readCachedContactsIndexFromDb,
} from '../screens/contacts/contacts-queries';
import {
  driveQueryKeys,
  readCachedDriveListingFromDb,
  readCachedDriveListingWithMetaFromDb,
  readCachedDriveViewListingFromDb,
} from '../screens/drive/drive-queries';
import type { DriveItem } from '../screens/drive/drive-logic';
import { MAIL_QUERY_KEYS } from '../screens/email/mail-queries';
import {
  DEFAULT_PAGED_TASKS_LIMIT,
  TASKS_QUERY_KEYS,
  readCachedArchivedTasksPage1FromDb,
  readCachedTaskStagesFromDb,
  readCachedTasksForViewFromDb,
} from '../screens/tasks/tasks-queries';
import { DEFAULT_INBOX_SELECTION_KEY } from './background-prefetch';
import {
  createBackgroundPrefetchFetchers,
  createCalendarBackgroundPrefetchRunner,
  createContactsBackgroundPrefetchRunner,
  createDriveBackgroundPrefetchRunner,
  createMailBackgroundPrefetchRunner,
  createNotesBackgroundPrefetchRunner,
  createTasksBackgroundPrefetchRunner,
} from './background-prefetch-fetchers';
import { runNotesBackgroundPrefetch } from './notes-background-prefetch';
import {
  CALENDAR_PREFETCH_FUTURE_DAYS,
  CALENDAR_PREFETCH_PAST_DAYS,
  reconcileCalendarBulkCacheForSyncChanges,
  resolveCalendarPrefetchRange,
  runCalendarBackgroundPrefetch,
} from './calendar-background-prefetch';
import {
  reconcileContactsBulkCacheForSyncChanges,
  runContactsBackgroundPrefetch,
} from './contacts-background-prefetch';
import {
  reconcileDriveBulkCacheForSyncChanges,
  runDriveBackgroundPrefetch,
} from './drive-background-prefetch';
import {
  createInactiveTabInvalidationRegistry,
  invalidateQueriesForChanges,
  resetTabFocusState,
  setTabFocused,
} from './invalidation';
import {
  DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS,
  MOBILE_MAIL_PREFETCH_MAX_DAYS,
  resolveMobileMailPrefetchCutoffMs,
  resolveMobileMailPrefetchWindowDays,
  runPushNewMailPrefetch,
} from './mail-background-prefetch';
import {
  reconcileTasksCacheForSyncChanges,
  runTasksBackgroundPrefetch,
} from './tasks-background-prefetch';

function createFakeApiClient() {
  const calls: { url: string; query: Record<string, unknown> }[] = [];
  const apiClient = {
    GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
      calls.push({ url, query: opts?.params?.query ?? {} });
      const body =
        url === '/api/v1/tasks'
          ? { items: [{ id: 'tsk_1', title: 'Check the ferry timetable' }], has_more: false, next_cursor: null }
          : url === '/api/v1/calendar/occurrences'
            ? { items: [], has_more: false, next_cursor: null }
            : { items: [], has_more: false, next_cursor: null };
      return { data: body, response: new Response(null, { status: 200 }) };
    }),
  } as unknown as OutpostApiClient;
  return { apiClient, calls };
}

describe('createBackgroundPrefetchFetchers', () => {
  it('refetches the All Inboxes list as one fresh page in the shape the Inbox stores', async () => {
    const { apiClient, calls } = createFakeApiClient();
    const fetcherFor = createBackgroundPrefetchFetchers({ apiClient });

    const grouped = fetcherFor(['mail', 'list', DEFAULT_INBOX_SELECTION_KEY, 'grouped', 'default']);
    const flat = fetcherFor(['mail', 'list', DEFAULT_INBOX_SELECTION_KEY, 'flat', 'newest']);
    expect(grouped).not.toBeNull();
    expect(flat).not.toBeNull();

    await expect(grouped!(undefined)).resolves.toEqual({
      pages: [{ items: [], nextCursor: null, hasMore: false, totalCount: 0 }],
      pageParams: [undefined],
    });
    await flat!(undefined);
    expect(calls).toEqual([
      { url: '/api/v1/mail/conversations', query: expect.objectContaining({ view: 'all_inboxes' }) },
      { url: '/api/v1/mail/messages', query: expect.objectContaining({ view: 'all_inboxes', sort: 'newest' }) },
    ]);
    expect(calls[0]?.query).not.toHaveProperty('cursor');
  });

  it('refetches Calendar ranges and open Task lists with the parameters in their keys', async () => {
    const { apiClient, calls } = createFakeApiClient();
    const fetcherFor = createBackgroundPrefetchFetchers({ apiClient });

    await fetcherFor(['calendar', 'occurrences', '2026-12-14', '2026-12-21', 'Asia/Tokyo'])!(undefined);
    const tasks = await fetcherFor(['tasks', 'list', 'all', 'Europe/Oslo', 'travel'])!(undefined);

    expect(calls[0]).toEqual({
      url: '/api/v1/calendar/occurrences',
      query: expect.objectContaining({ timezone: 'Asia/Tokyo' }),
    });
    expect(calls[1]).toEqual({
      url: '/api/v1/tasks',
      query: expect.objectContaining({ view: 'board', timezone: 'Europe/Oslo', tag: ['travel'] }),
    });
    expect(tasks).toEqual([{ id: 'tsk_1', title: 'Check the ferry timetable' }]);
  });

  it('has no fetch code for anything else, including other mailboxes and malformed keys', () => {
    const { apiClient } = createFakeApiClient();
    const fetcherFor = createBackgroundPrefetchFetchers({ apiClient });
    expect(fetcherFor(['mail', 'list', 'folder:mfl_archive', 'grouped', 'default'])).toBeNull();
    expect(fetcherFor(['mail', 'list', DEFAULT_INBOX_SELECTION_KEY, 'grouped', 'oldest'])).toBeNull();
    expect(fetcherFor(['tasks', 'paged', 'archive', 'UTC', 50])).toBeNull();
    expect(fetcherFor(['calendar', 'occurrences', 20261214])).toBeNull();
    expect(fetcherFor(['drive', 'list', 'root'])).toBeNull();
  });
});

describe('Mail background prefetch (1-year cap, short vs full budget, safe HTML, disk-full guard)', () => {
  const NOW = Date.parse('2026-12-20T12:00:00.000Z');
  const DAY_MS = 24 * 60 * 60 * 1000;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mail-prefetch-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('respects each account Local-Copy Window (default 90d) and caps "all" accounts at 1 year max', () => {
    expect(DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS).toBe(90);
    expect(MOBILE_MAIL_PREFETCH_MAX_DAYS).toBe(365);
    expect(resolveMobileMailPrefetchWindowDays('30d')).toBe(30);
    expect(resolveMobileMailPrefetchWindowDays('90d')).toBe(90);
    expect(resolveMobileMailPrefetchWindowDays(undefined)).toBe(90);
    expect(resolveMobileMailPrefetchWindowDays('1y')).toBe(365);
    expect(resolveMobileMailPrefetchWindowDays('all')).toBe(365);
    expect(resolveMobileMailPrefetchCutoffMs('30d', NOW)).toBe(NOW - 30 * DAY_MS);
    expect(resolveMobileMailPrefetchCutoffMs('all', NOW)).toBe(NOW - 365 * DAY_MS);
  });

  it('short daytime bursts refresh folders, counts, and newest Inbox mail without crawling Archive backfill', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'short.db'),
      driver,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    const requestedUrls: string[] = [];
    const apiClient = {
      GET: jest.fn(async (url: string, opts?: { params?: { path?: Record<string, string>; query?: Record<string, unknown> } }) => {
        const folderId = opts?.params?.query?.folder_id;
        const id = opts?.params?.path?.id;
        requestedUrls.push(`${url}${id ? `:${id}` : ''}${folderId ? `?folder=${String(folderId)}` : ''}`);

        if (url === '/api/v1/mail/accounts') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                {
                  id: 'acc_1',
                  email: 'alex@example.com',
                  include_in_all_inboxes: true,
                  local_copy_window: '90d',
                  state: 'connected',
                },
              ],
            },
          };
        }
        if (url === '/api/v1/mail/folders') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                { id: 'fld_inbox', account_id: 'acc_1', role: 'inbox', display_name: 'Inbox', selectable: true, unread_count: 2, total_count: 10 },
                { id: 'fld_archive', account_id: 'acc_1', role: 'archive', display_name: 'Archive', selectable: true, unread_count: 0, total_count: 200 },
              ],
            },
          };
        }
        if (url === '/api/v1/mail/views') {
          return { response: new Response(null, { status: 200 }), data: { items: [] } };
        }
        if (url === '/api/v1/mail/follow-ups/counts') {
          return { response: new Response(null, { status: 200 }), data: { due_count: 1, waiting_count: 2 } };
        }
        if (url === '/api/v1/mail/snoozes/counts') {
          return { response: new Response(null, { status: 200 }), data: { conversation_count: 0, message_count: 0 } };
        }
        if (url === '/api/v1/mail/vips') {
          return { response: new Response(null, { status: 200 }), data: { items: [], resolved_emails: [] } };
        }
        if (url === '/api/v1/mail/conversations') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                {
                  id: 'thr_new',
                  account_id: 'acc_1',
                  latest_message_id: 'msg_new',
                  subject: 'Fresh daytime message',
                  snippet: 'Hello',
                  latest_at: '2026-12-20T11:30:00.000Z',
                  sort_at: '2026-12-20T11:30:00.000Z',
                  is_read: false,
                  is_flagged: false,
                  is_pinned: false,
                  has_attachments: true,
                  message_count: 1,
                  unread_count: 1,
                },
              ],
              has_more: true,
              next_cursor: 'cur_page_2',
            },
          };
        }
        if (url === '/api/v1/mail/conversations/{id}') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id: 'thr_new',
              account_id: 'acc_1',
              subject: 'Fresh daytime message',
              drafts: [],
              messages: [
                {
                  id: 'msg_new',
                  thread_id: 'thr_new',
                  account_id: 'acc_1',
                  folder_id: 'fld_inbox',
                  etag: 'etag_new',
                  subject: 'Fresh daytime message',
                  snippet: 'Hello',
                  received_at: '2026-12-20T11:30:00.000Z',
                  sort_at: '2026-12-20T11:30:00.000Z',
                  is_read: false,
                  is_flagged: false,
                  is_pinned: false,
                  is_answered: false,
                  is_draft: false,
                  is_sent: false,
                  has_attachments: true,
                  has_html: true,
                  size_bytes: 1024,
                  uid: 1,
                  copy_ids: ['msg_new'],
                },
              ],
            },
          };
        }
        if (url === '/api/v1/mail/messages/{id}') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id: 'msg_new',
              thread_id: 'thr_new',
              account_id: 'acc_1',
              folder_id: 'fld_inbox',
              etag: 'etag_new',
              subject: 'Fresh daytime message',
              snippet: 'Hello',
              body_text: 'Plain body',
              body_fetched: true,
              received_at: '2026-12-20T11:30:00.000Z',
              is_read: false,
              is_flagged: false,
              is_pinned: false,
              is_answered: false,
              is_draft: false,
              has_attachments: true,
              has_html: true,
              attachments: [{ id: 'att_1', filename: 'report.pdf', size_bytes: 50000, content_type: 'application/pdf' }],
            },
          };
        }
        if (url === '/api/v1/mail/messages/{id}/html') {
          expect(opts?.params?.query?.load_remote).not.toBe(true);
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id: 'msg_new',
              html: '<!DOCTYPE html><html><head></head><body><p>Safe daytime HTML</p></body></html>',
              content_security_policy: "default-src 'none'; img-src data:; script-src 'none'",
              remote_content_blocked: true,
              blocked_remote_count: 1,
              inline_images: [],
              remote_images_loaded: false,
              remote_image_count: 1,
              sender_address: 'sender@example.com',
              sender_always_loads: false,
            },
          };
        }
        return { response: new Response(null, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    try {
      const persistedKeys: unknown[] = [];
      const runMailPrefetch = createMailBackgroundPrefetchRunner({
        apiClient,
        cacheStore: store,
        queryClient,
        instanceUrl: 'https://mail.outpost.test',
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });

      const result = await runMailPrefetch({
        budget: 'short',
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });

      expect(result.stoppedOnDiskFull).toBe(false);
      // Unvisited Mail tab metadata & Inbox page 1 seeded into QueryClient + persisted.
      expect(queryClient.getQueryData(MAIL_QUERY_KEYS.folders)).toHaveLength(2);
      expect(queryClient.getQueryData(MAIL_QUERY_KEYS.followUpCounts)).toEqual({
        due_count: 1,
        waiting_count: 2,
      });
      expect(
        queryClient.getQueryData(MAIL_QUERY_KEYS.list(DEFAULT_INBOX_SELECTION_KEY, true, 'default')),
      ).toBeDefined();
      expect(persistedKeys.length).toBeGreaterThanOrEqual(3);

      // Newest conversation JSON, message JSON, and safe HTML cached in indexed bulk tables.
      expect((await getCachedMailConversation(store, 'thr_new'))?.detail).toBeTruthy();
      expect((await getCachedMailMessage(store, 'msg_new'))?.detail).toBeTruthy();
      expect((await getCachedMailSafeHtml(store, 'msg_new'))?.html).toContain('Safe daytime HTML');

      // Short burst did NOT crawl Archive folder or download attachments.
      expect(requestedUrls.some((u) => u.includes('folder=fld_archive'))).toBe(false);
      expect(requestedUrls.some((u) => u.includes('attachments'))).toBe(false);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('full backfill walks folders up to each account Local-Copy Window (capped at 1y for "all"), refuses remote-proxy HTML, prunes out-of-window rows, and resumes after abort', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'full.db'),
      driver,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    // Seed an out-of-window cached row (> 1 year old) to verify pruning.
    await upsertCachedMailConversations(store, [
      {
        threadId: 'thr_ancient',
        accountId: 'acc_all',
        primaryFolderId: 'fld_all_archive',
        folderIds: ['fld_all_archive'],
        subject: '2024 receipt',
        latestAt: '2024-06-01T10:00:00.000Z',
        summary: { id: 'thr_ancient' },
      },
    ]);
    await upsertCachedMailMessages(store, [
      {
        messageId: 'msg_ancient',
        threadId: 'thr_ancient',
        accountId: 'acc_all',
        folderId: 'fld_all_archive',
        dateIso: '2024-06-01T10:00:00.000Z',
      },
    ]);

    const recentIso = new Date(NOW - 5 * DAY_MS).toISOString();
    const withinYearIso = new Date(NOW - 200 * DAY_MS).toISOString();
    const overYearIso = new Date(NOW - 400 * DAY_MS).toISOString();
    const over30dIso = new Date(NOW - 45 * DAY_MS).toISOString();

    const makeConvSummary = (id: string, accountId: string, msgId: string, latestAt: string, isPinned = false) => ({
      id,
      account_id: accountId,
      latest_message_id: msgId,
      subject: `Subject ${id}`,
      snippet: `Snippet ${id}`,
      latest_at: latestAt,
      sort_at: latestAt,
      is_read: false,
      is_flagged: false,
      is_pinned: isPinned,
      has_attachments: false,
      message_count: 1,
      unread_count: 1,
    });

    const convDetails: Record<string, { accountId: string; folderId: string; msgId: string; dateIso: string; unsafeHtml?: boolean }> = {
      thr_all_1: { accountId: 'acc_all', folderId: 'fld_all_inbox', msgId: 'msg_all_1', dateIso: recentIso },
      thr_all_2: { accountId: 'acc_all', folderId: 'fld_all_archive', msgId: 'msg_all_2', dateIso: withinYearIso, unsafeHtml: true },
      thr_30d_1: { accountId: 'acc_30d', folderId: 'fld_30d_inbox', msgId: 'msg_30d_1', dateIso: recentIso },
    };

    const apiClient = {
      GET: jest.fn(async (url: string, opts?: { params?: { path?: Record<string, string>; query?: Record<string, unknown> } }) => {
        if (url === '/api/v1/mail/accounts') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                { id: 'acc_all', email: 'all@example.com', include_in_all_inboxes: true, local_copy_window: 'all', state: 'connected' },
                { id: 'acc_30d', email: 'short@example.com', include_in_all_inboxes: true, local_copy_window: '30d', state: 'connected' },
              ],
            },
          };
        }
        if (url === '/api/v1/mail/folders') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                { id: 'fld_all_inbox', account_id: 'acc_all', role: 'inbox', display_name: 'Inbox', selectable: true, unread_count: 1, total_count: 1 },
                { id: 'fld_all_archive', account_id: 'acc_all', role: 'archive', display_name: 'Archive', selectable: true, unread_count: 0, total_count: 2 },
                { id: 'fld_30d_inbox', account_id: 'acc_30d', role: 'inbox', display_name: 'Inbox', selectable: true, unread_count: 1, total_count: 2 },
              ],
            },
          };
        }
        if (url === '/api/v1/mail/views') {
          return { response: new Response(null, { status: 200 }), data: { items: [] } };
        }
        if (url === '/api/v1/mail/follow-ups/counts') {
          return { response: new Response(null, { status: 200 }), data: { due_count: 0, waiting_count: 0 } };
        }
        if (url === '/api/v1/mail/snoozes/counts') {
          return { response: new Response(null, { status: 200 }), data: { conversation_count: 0, message_count: 0 } };
        }
        if (url === '/api/v1/mail/vips') {
          return { response: new Response(null, { status: 200 }), data: { items: [], resolved_emails: [] } };
        }
        if (url === '/api/v1/mail/conversations') {
          const folderId = opts?.params?.query?.folder_id;
          const cursor = opts?.params?.query?.cursor;
          if (!folderId) {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  makeConvSummary('thr_all_1', 'acc_all', 'msg_all_1', recentIso),
                  makeConvSummary('thr_30d_1', 'acc_30d', 'msg_30d_1', recentIso),
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (folderId === 'fld_all_inbox') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  // Old pinned item at top must NOT prematurely halt pagination!
                  makeConvSummary('thr_pinned_old', 'acc_all', 'msg_pinned_old', overYearIso, true),
                  makeConvSummary('thr_all_1', 'acc_all', 'msg_all_1', recentIso),
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (folderId === 'fld_all_archive') {
            if (!cursor) {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [makeConvSummary('thr_all_2', 'acc_all', 'msg_all_2', withinYearIso)],
                  has_more: true,
                  next_cursor: 'cur_archive_p2',
                },
              };
            }
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [makeConvSummary('thr_over_year', 'acc_all', 'msg_over_year', overYearIso)],
                has_more: true,
                next_cursor: 'cur_archive_p3_should_not_fetch',
              },
            };
          }
          if (folderId === 'fld_30d_inbox') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  makeConvSummary('thr_30d_1', 'acc_30d', 'msg_30d_1', recentIso),
                  makeConvSummary('thr_30d_too_old', 'acc_30d', 'msg_30d_too_old', over30dIso),
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
        }
        if (url === '/api/v1/mail/conversations/{id}') {
          const id = opts?.params?.path?.id ?? '';
          const meta = convDetails[id];
          if (!meta) return { response: new Response(null, { status: 404 }) };
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id,
              account_id: meta.accountId,
              subject: `Subject ${id}`,
              drafts: [],
              messages: [
                {
                  id: meta.msgId,
                  thread_id: id,
                  account_id: meta.accountId,
                  folder_id: meta.folderId,
                  etag: `etag_${meta.msgId}`,
                  subject: `Subject ${id}`,
                  snippet: `Snippet ${id}`,
                  received_at: meta.dateIso,
                  sort_at: meta.dateIso,
                  is_read: false,
                  is_flagged: false,
                  is_pinned: false,
                  is_answered: false,
                  is_draft: false,
                  is_sent: false,
                  has_attachments: false,
                  has_html: true,
                  size_bytes: 512,
                  uid: 1,
                  copy_ids: [meta.msgId],
                },
              ],
            },
          };
        }
        if (url === '/api/v1/mail/messages/{id}') {
          const id = opts?.params?.path?.id ?? '';
          const entry = Object.entries(convDetails).find(([, v]) => v.msgId === id);
          if (!entry) return { response: new Response(null, { status: 404 }) };
          const [thrId, meta] = entry;
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id,
              thread_id: thrId,
              account_id: meta.accountId,
              folder_id: meta.folderId,
              etag: `etag_${id}`,
              subject: `Subject ${thrId}`,
              snippet: `Snippet ${thrId}`,
              body_text: `Body ${id}`,
              body_fetched: true,
              received_at: meta.dateIso,
              is_read: false,
              is_flagged: false,
              is_pinned: false,
              is_answered: false,
              is_draft: false,
              has_attachments: false,
              has_html: true,
              attachments: [],
            },
          };
        }
        if (url === '/api/v1/mail/messages/{id}/html') {
          const id = opts?.params?.path?.id ?? '';
          const entry = Object.values(convDetails).find((v) => v.msgId === id);
          if (entry?.unsafeHtml) {
            // Simulate sender_always_loads=true returning signed proxy URLs: MUST NOT be persisted!
            return {
              response: new Response(null, { status: 200 }),
              data: {
                id,
                html: '<!DOCTYPE html><html><body><img src="/api/v1/mail/remote-image?u=https://x.test/a.png&amp;sig=signed24h"/></body></html>',
                content_security_policy: "default-src 'none'; img-src data: 'self'; script-src 'none'",
                remote_content_blocked: false,
                blocked_remote_count: 0,
                inline_images: [],
                remote_images_loaded: true,
                remote_image_count: 1,
                sender_address: 'trusted@example.com',
                sender_always_loads: true,
              },
            };
          }
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id,
              html: `<!DOCTYPE html><html><head></head><body><p>Safe ${id}</p></body></html>`,
              content_security_policy: "default-src 'none'; img-src data:; script-src 'none'",
              remote_content_blocked: true,
              blocked_remote_count: 0,
              inline_images: [],
              remote_images_loaded: false,
              remote_image_count: 0,
              sender_address: 'sender@example.com',
              sender_always_loads: false,
            },
          };
        }
        return { response: new Response(null, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    try {
      const runMailPrefetch = createMailBackgroundPrefetchRunner({
        apiClient,
        cacheStore: store,
        queryClient,
        instanceUrl: 'https://mail.outpost.test',
      });

      const result = await runMailPrefetch({
        budget: 'full',
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });

      expect(result.stoppedOnDiskFull).toBe(false);
      // Out-of-window ancient row pruned.
      expect(await getCachedMailConversation(store, 'thr_ancient')).toBeNull();
      expect(await getCachedMailMessage(store, 'msg_ancient')).toBeNull();

      // In-window conversations & messages cached across Inbox and Archive.
      expect((await getCachedMailConversation(store, 'thr_all_1'))?.detail).toBeTruthy();
      expect((await getCachedMailConversation(store, 'thr_all_2'))?.detail).toBeTruthy();
      expect((await getCachedMailConversation(store, 'thr_30d_1'))?.detail).toBeTruthy();
      expect((await listCachedMailConversations(store, { folderId: 'fld_all_archive' })).map((c) => c.threadId)).toEqual(['thr_all_2']);

      // Strictly stopped at 1y cap for "all" account and 30d window for "30d" account.
      expect(await getCachedMailConversation(store, 'thr_over_year')).toBeNull();
      expect(await getCachedMailConversation(store, 'thr_30d_too_old')).toBeNull();

      // Safe blocked HTML persisted for msg_all_1 & msg_30d_1; signed proxy HTML refused for msg_all_2!
      expect((await getCachedMailSafeHtml(store, 'msg_all_1'))?.html).toContain('Safe msg_all_1');
      expect((await getCachedMailSafeHtml(store, 'msg_30d_1'))?.html).toContain('Safe msg_30d_1');
      expect(await getCachedMailSafeHtml(store, 'msg_all_2')).toBeNull();
      expect(result.skippedUnsafeHtmlCount).toBe(1);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('stops cleanly on SQLITE_FULL without throwing or breaking the app', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'disk-full.db'),
      driver,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    const failingStore = {
      ...store,
      withTransaction: jest.fn(async () => {
        throw Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
          code: 'SQLITE_FULL',
        });
      }),
    } as typeof store;

    const apiClient = {
      GET: jest.fn(async (url: string) => {
        if (url === '/api/v1/mail/accounts') {
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [{ id: 'acc_1', email: 'a@example.com', include_in_all_inboxes: true, local_copy_window: '90d', state: 'connected' }] },
          };
        }
        if (url === '/api/v1/mail/folders') {
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [{ id: 'fld_inbox', account_id: 'acc_1', role: 'inbox', display_name: 'Inbox', selectable: true, unread_count: 1, total_count: 1 }] },
          };
        }
        if (url === '/api/v1/mail/conversations') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                {
                  id: 'thr_1',
                  account_id: 'acc_1',
                  latest_message_id: 'msg_1',
                  subject: 'Disk full test',
                  snippet: 'Hi',
                  latest_at: '2026-12-20T11:00:00.000Z',
                  sort_at: '2026-12-20T11:00:00.000Z',
                  is_read: false,
                  is_flagged: false,
                  is_pinned: false,
                  has_attachments: false,
                  message_count: 1,
                  unread_count: 1,
                },
              ],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        return { response: new Response(null, { status: 200 }), data: { items: [] } };
      }),
    } as unknown as OutpostApiClient;

    try {
      const diskFullGuard = createDiskFullGuard();
      const runMailPrefetch = createMailBackgroundPrefetchRunner({
        apiClient,
        cacheStore: failingStore,
        queryClient,
        instanceUrl: 'https://mail.outpost.test',
      });

      const result = await runMailPrefetch({
        budget: 'full',
        nowMs: NOW,
        diskFullGuard,
      });

      expect(result.stoppedOnDiskFull).toBe(true);
      expect(diskFullGuard.isDiskFull()).toBe(true);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('resumes multi-page full backfill across wakeups from the saved deep cursor without overwriting it on head scan, picks up new replies, removes archived threads, and handles resurfaced old sort_at threads', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'resume-and-edge-cases.db'),
      driver,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    const recentIso = new Date(NOW - 2 * DAY_MS).toISOString();
    const midIso = new Date(NOW - 20 * DAY_MS).toISOString();
    const olderIso = new Date(NOW - 40 * DAY_MS).toISOString();
    const ancientIso = new Date(NOW - 500 * DAY_MS).toISOString();

    // Pre-cache:
    // 1. thr_reply with only msg_r1 (so wakeup must detect new reply msg_r2!)
    // 2. thr_archived_away in fld_inbox (no longer in Inbox on server -> must drop fld_inbox link!)
    await upsertCachedMailConversations(store, [
      {
        threadId: 'thr_reply',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox'],
        subject: 'Ongoing thread',
        latestAt: midIso,
        summary: { id: 'thr_reply', latest_message_id: 'msg_r1', message_count: 1 },
        detail: {
          id: 'thr_reply',
          account_id: 'acc_1',
          subject: 'Ongoing thread',
          drafts: [],
          messages: [{ id: 'msg_r1', thread_id: 'thr_reply', account_id: 'acc_1', folder_id: 'fld_inbox', received_at: midIso }],
        },
      },
      {
        threadId: 'thr_archived_away',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox'],
        subject: 'Archived on Web',
        latestAt: recentIso,
        summary: { id: 'thr_archived_away', latest_message_id: 'msg_arch' },
      },
    ]);

    const controller1 = new AbortController();
    let abortedOnce = false;
    const observedArchiveCursors: (string | undefined)[] = [];

    const makeConvSummary = (
      id: string,
      msgId: string,
      latestAt: string,
      opts?: { sortAt?: string; messageCount?: number },
    ) => ({
      id,
      account_id: 'acc_1',
      latest_message_id: msgId,
      subject: id,
      snippet: id,
      latest_at: latestAt,
      sort_at: opts?.sortAt ?? latestAt,
      is_read: true,
      is_flagged: false,
      is_pinned: false,
      has_attachments: false,
      message_count: opts?.messageCount ?? 1,
      unread_count: 0,
    });

    const apiClient = {
      GET: jest.fn(async (url: string, opts?: { params?: { path?: Record<string, string>; query?: Record<string, unknown> } }) => {
        if (url === '/api/v1/mail/accounts') {
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [{ id: 'acc_1', email: 'a@example.com', include_in_all_inboxes: true, local_copy_window: '90d', state: 'connected' }] },
          };
        }
        if (url === '/api/v1/mail/folders') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                { id: 'fld_inbox', account_id: 'acc_1', role: 'inbox', display_name: 'Inbox', selectable: true, unread_count: 0, total_count: 1 },
                { id: 'fld_archive', account_id: 'acc_1', role: 'archive', display_name: 'Archive', selectable: true, unread_count: 0, total_count: 3 },
              ],
            },
          };
        }
        if (url === '/api/v1/mail/conversations') {
          const folderId = opts?.params?.query?.folder_id;
          const cursor = opts?.params?.query?.cursor as string | undefined;
          if (!folderId) {
            return { response: new Response(null, { status: 200 }), data: { items: [], has_more: false, next_cursor: null } };
          }
          if (folderId === 'fld_inbox') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  // New reply msg_r2 arrived on cached thread thr_reply!
                  makeConvSummary('thr_reply', 'msg_r2', recentIso, { messageCount: 2 }),
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (folderId === 'fld_archive') {
            observedArchiveCursors.push(cursor);
            if (!cursor) {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [
                    // Old resurfaced/draft-bumped thread with ancient latest_at but recent sort_at MUST NOT cut off pagination!
                    makeConvSummary('thr_resurfaced', 'msg_resurfaced', ancientIso, { sortAt: recentIso }),
                    makeConvSummary('thr_p1', 'msg_p1', recentIso),
                  ],
                  has_more: true,
                  next_cursor: 'cur_page_2',
                },
              };
            }
            if (cursor === 'cur_page_2') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [makeConvSummary('thr_p2', 'msg_p2', midIso)],
                  has_more: true,
                  next_cursor: 'cur_page_3',
                },
              };
            }
            if (cursor === 'cur_page_3') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [makeConvSummary('thr_p3', 'msg_p3', olderIso)],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
          }
        }
        if (url === '/api/v1/mail/conversations/{id}') {
          const id = opts?.params?.path?.id ?? '';
          if (id === 'thr_p2' && !abortedOnce) {
            // Abort AFTER page 1 persisted cur_page_2 and while hydrating page 2!
            abortedOnce = true;
            controller1.abort();
          }
          if (id === 'thr_reply') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                id: 'thr_reply',
                account_id: 'acc_1',
                subject: 'Ongoing thread',
                drafts: [],
                messages: [
                  { id: 'msg_r2', thread_id: 'thr_reply', account_id: 'acc_1', folder_id: 'fld_inbox', etag: 'e_r2', subject: 'Re: Ongoing thread', snippet: 'New reply', received_at: recentIso, sort_at: recentIso, is_read: false, is_flagged: false, is_pinned: false, is_answered: false, is_draft: false, is_sent: false, has_attachments: false, has_html: false, size_bytes: 100, uid: 2, copy_ids: ['msg_r2'] },
                  { id: 'msg_r1', thread_id: 'thr_reply', account_id: 'acc_1', folder_id: 'fld_inbox', etag: 'e_r1', subject: 'Ongoing thread', snippet: 'First', received_at: midIso, sort_at: midIso, is_read: true, is_flagged: false, is_pinned: false, is_answered: false, is_draft: false, is_sent: false, has_attachments: false, has_html: false, size_bytes: 100, uid: 1, copy_ids: ['msg_r1'] },
                ],
              },
            };
          }
          const msgId = `msg_${id.replace(/^thr_/, '')}`;
          const dt = id === 'thr_p3' ? olderIso : id === 'thr_p2' ? midIso : recentIso;
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id,
              account_id: 'acc_1',
              subject: id,
              drafts: [],
              messages: [
                {
                  id: msgId,
                  thread_id: id,
                  account_id: 'acc_1',
                  folder_id: 'fld_archive',
                  etag: `e_${msgId}`,
                  subject: id,
                  snippet: id,
                  received_at: dt,
                  sort_at: dt,
                  is_read: true,
                  is_flagged: false,
                  is_pinned: false,
                  is_answered: false,
                  is_draft: false,
                  is_sent: false,
                  has_attachments: false,
                  has_html: false,
                  size_bytes: 100,
                  uid: 1,
                  copy_ids: [msgId],
                },
              ],
            },
          };
        }
        if (url === '/api/v1/mail/messages/{id}') {
          const id = opts?.params?.path?.id ?? '';
          const thrId = id === 'msg_r1' || id === 'msg_r2' ? 'thr_reply' : `thr_${id.replace(/^msg_/, '')}`;
          const folderId = thrId === 'thr_reply' ? 'fld_inbox' : 'fld_archive';
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id,
              thread_id: thrId,
              account_id: 'acc_1',
              folder_id: folderId,
              etag: `e_${id}`,
              subject: thrId,
              snippet: thrId,
              body_text: `Body ${id}`,
              body_fetched: true,
              received_at: recentIso,
              is_read: true,
              is_flagged: false,
              is_pinned: false,
              is_answered: false,
              is_draft: false,
              has_attachments: false,
              has_html: false,
              attachments: [],
            },
          };
        }
        return { response: new Response(null, { status: 200 }), data: { items: [] } };
      }),
    } as unknown as OutpostApiClient;

    try {
      const runMailPrefetch = createMailBackgroundPrefetchRunner({
        apiClient,
        cacheStore: store,
        queryClient,
        instanceUrl: 'https://mail.outpost.test',
      });

      // Wakeup 1:
      // - Picks up new reply msg_r2 on cached thr_reply
      // - Removes archived thr_archived_away from fld_inbox
      // - Does NOT stop on old resurfaced thread thr_resurfaced, persists cur_page_2, then aborts on page 2.
      const first = await runMailPrefetch({
        budget: 'full',
        signal: controller1.signal,
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });
      expect(first.aborted).toBe(true);

      // Finding #3: cached thread picked up new reply msg_r2!
      const updatedReply = await getCachedMailConversation<{ id: string }, { messages: { id: string }[] }>(store, 'thr_reply');
      expect(updatedReply?.detail?.messages.map((m) => m.id)).toEqual(['msg_r2', 'msg_r1']);
      expect(await getCachedMailMessage(store, 'msg_r2')).not.toBeNull();

      // Finding #6: archived thread was removed from fld_inbox!
      expect(
        (await listCachedMailConversations(store, { folderId: 'fld_inbox' })).map((c) => c.threadId),
      ).toEqual(['thr_reply']);

      // Finding #8 & #17: cur_page_2 was saved before abort, and page 3 hasn't been cached yet.
      const savedState = await store.getValue<{ resumeCursor: string | null }>('mail:prefetch:folder:fld_archive');
      expect(savedState?.resumeCursor).toBe('cur_page_2');
      expect(await getCachedMailConversation(store, 'thr_p3')).toBeNull();

      // Wakeup 2: head scan stops on already-cached page 1 without overwriting cur_page_2,
      // then resumes at cur_page_2 -> cur_page_3 and completes backfill!
      const cursorsBeforeSecond = observedArchiveCursors.length;
      const second = await runMailPrefetch({
        budget: 'full',
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });
      expect(second.aborted).toBe(false);
      expect(await getCachedMailConversation(store, 'thr_p3')).not.toBeNull();
      const secondRunCursors = observedArchiveCursors.slice(cursorsBeforeSecond);
      expect(secondRunCursors).toEqual([undefined, 'cur_page_2', 'cur_page_3']);

      const completedState = await store.getValue<{ resumeCursor: string | null; completedWindowDays: number | null }>('mail:prefetch:folder:fld_archive');
      expect(completedState?.resumeCursor).toBeNull();
      expect(completedState?.completedWindowDays).toBe(90);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });
});

describe('Calendar (±1y), Contacts, and Tasks background prefetch (#1326)', () => {
  const NOW = Date.parse('2026-12-20T12:00:00.000Z');
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-cct-prefetch-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('Calendar: prefetches calendars list and ±1y occurrences, never evicts past events once cached, supports on-demand beyond window, and reconciles deletes', async () => {
    const range = resolveCalendarPrefetchRange(NOW, 'UTC', 'full');
    expect(CALENDAR_PREFETCH_PAST_DAYS).toBe(365);
    expect(CALENDAR_PREFETCH_FUTURE_DAYS).toBe(365);
    expect(range.start).toBe('2025-12-20');
    expect(range.end).toBe('2027-12-21');

    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'calendar.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      // Seed an older past event (2 years ago) that must NEVER be evicted by ±1y refresh.
      await upsertCachedCalendarOccurrences(store, [
        {
          eventId: 'evt_old_past',
          calendarId: 'cal_work',
          startIso: '2024-06-10T10:00:00Z',
          endIso: '2024-06-10T11:00:00Z',
          payload: {
            id: 'evt_old_past',
            calendar_id: 'cal_work',
            summary: 'Historical Milestone 2024',
            start: '2024-06-10T10:00:00Z',
            end: '2024-06-10T11:00:00Z',
            editable_start: true,
            recurring: false,
            etag: '"past-1"',
          },
          etag: '"past-1"',
        },
      ]);

      const requestedChunks: { start: string; end: string }[] = [];
      const apiClient = {
        GET: jest.fn(async (url: string, opts?: { params?: { path?: { id?: string }; query?: Record<string, string> } }) => {
          if (url === '/api/v1/calendars') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'cal_work',
                    name: 'Work',
                    slug: 'work',
                    color: '#3b82f6',
                    order: 0,
                    hidden: false,
                    read_only: false,
                    dav_exposed: true,
                    etag: '"c1"',
                  },
                ],
              },
            };
          }
          if (url === '/api/v1/calendar/occurrences') {
            const start = opts?.params?.query?.start ?? '';
            const end = opts?.params?.query?.end ?? '';
            requestedChunks.push({ start, end });
            const items = [];
            if (start <= '2026-01-15' && end > '2026-01-15') {
              items.push({
                id: 'evt_past_in_window',
                calendar_id: 'cal_work',
                summary: 'Q1 Kickoff',
                start: '2026-01-15T09:00:00Z',
                end: '2026-01-15T10:00:00Z',
                editable_start: true,
                recurring: false,
                etag: '"e-q1"',
              });
            }
            if (start <= '2027-11-10' && end > '2027-11-10') {
              items.push({
                id: 'evt_future_in_window',
                calendar_id: 'cal_work',
                summary: 'Annual Summit 2027',
                start: '2027-11-10T14:00:00Z',
                end: '2027-11-10T15:00:00Z',
                editable_start: true,
                recurring: false,
                etag: '"e-2027"',
              });
            }
            if (start <= '2029-03-05' && end > '2029-03-05') {
              items.push({
                id: 'evt_beyond_window',
                calendar_id: 'cal_work',
                summary: 'Far Future 2029',
                start: '2029-03-05T10:00:00Z',
                end: '2029-03-05T11:00:00Z',
                editable_start: true,
                recurring: false,
                etag: '"e-2029"',
              });
            }
            return {
              response: new Response(null, { status: 200 }),
              data: { items, incomplete: false, next_cursor: null },
            };
          }
          if (url === '/api/v1/calendar/events/{id}') {
            const id = opts?.params?.path?.id ?? '';
            return {
              response: new Response(null, { status: 200 }),
              data: {
                id,
                calendar_id: 'cal_work',
                summary: 'Updated Summit',
                start: '2027-11-10T14:00:00Z',
                end: '2027-11-10T15:00:00Z',
                etag: '"e-2027-v2"',
              },
            };
          }
          throw new Error(`Unexpected GET ${url}`);
        }),
      } as unknown as OutpostApiClient;

      const runner = createCalendarBackgroundPrefetchRunner({
        apiClient,
        cacheStore: store,
        queryClient,
        timezone: 'UTC',
      });
      const res = await runner({
        budget: 'full',
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });

      expect(res.stoppedOnDiskFull).toBe(false);
      expect(res.failedSteps).toEqual([]);
      expect(res.calendarsCount).toBe(1);
      expect(requestedChunks[0]?.start).toBe('2025-12-20');
      expect(requestedChunks[requestedChunks.length - 1]?.end).toBe('2027-12-21');

      // Full-fidelity calendars list + both ±1y events are cached in cache.db.
      const cachedCalendars = await readCachedCalendarsFromDb(store);
      expect(cachedCalendars.map((c) => c.name)).toEqual(['Work']);

      const q1 = await readCachedOccurrencesFromDb(store, {
        start: '2026-01-01',
        end: '2026-02-01',
        timezone: 'UTC',
      });
      expect(q1.items.map((e) => e.summary)).toEqual(['Q1 Kickoff']);

      const nextYear = await readCachedOccurrencesFromDb(store, {
        start: '2027-11-01',
        end: '2027-12-01',
        timezone: 'UTC',
      });
      expect(nextYear.items.map((e) => e.summary)).toEqual(['Annual Summit 2027']);

      // Past event from 2024 was NEVER evicted!
      const historical = await readCachedOccurrencesFromDb(store, {
        start: '2024-06-01',
        end: '2024-07-01',
        timezone: 'UTC',
      });
      expect(historical.items.map((e) => e.summary)).toEqual(['Historical Milestone 2024']);

      // Beyond-window range fetches on demand and persists into calendar_cached_occurrences.
      await fetchCalendarOccurrencesRange(apiClient, {
        start: '2029-03-01',
        end: '2029-03-31',
        timezone: 'UTC',
        cacheStore: store,
      });
      const beyond = await readCachedOccurrencesFromDb(store, {
        start: '2029-03-01',
        end: '2029-03-31',
        timezone: 'UTC',
      });
      expect(beyond.items.map((e) => e.summary)).toEqual(['Far Future 2029']);

      // Short quiet delta refresh caches targeted event detail into calendar_cached_events.
      const deltaRes = await runCalendarBackgroundPrefetch({
        apiClient,
        cacheStore: store,
        queryClient,
        timezone: 'UTC',
        budget: 'short',
        now: () => NOW,
        targetEventIds: ['evt_future_in_window'],
      });
      expect(deltaRes.eventsHydrated).toBe(1);
      expect((await getCachedCalendarEvent(store, 'evt_future_in_window'))?.etag).toBe(
        '"e-2027-v2"',
      );

      // Delete tombstone reconciler evicts deleted events and calendars immediately.
      await reconcileCalendarBulkCacheForSyncChanges(store, [
        { seq: 1, pillar: 'calendar', resource_type: 'event', resource_id: 'evt_future_in_window', op: 'delete' },
      ]);
      expect(await getCachedCalendarEvent(store, 'evt_future_in_window')).toBeNull();
      const afterDel = await listCachedCalendarOccurrences(store, {
        startMs: Date.parse('2027-11-01T00:00:00Z'),
        endMs: Date.parse('2027-12-01T00:00:00Z'),
      });
      expect(afterDel).toHaveLength(0);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('Contacts: prefetches Address Books, Contact Groups, A-Z index, list metadata, and group memberships; stops cleanly on disk-full', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'contacts.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      const apiClient = {
        GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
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
                    id: 'grp_family',
                    address_book_id: 'ab_personal',
                    name: 'Family',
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
                  { letter: 'G', count: 1, offset: 1, start_cursor: 'cur_g' },
                ],
              },
            };
          }
          if (url === '/api/v1/address-books/{id}/contacts') {
            const groupId = opts?.params?.query?.group_id;
            const ada = {
              id: 'cnt_ada',
              address_book_id: 'ab_personal',
              display_name: 'Ada Lovelace',
              first_name: 'Ada',
              last_name: 'Lovelace',
              organization: 'Analytical Engine',
              email: 'ada@example.test',
              etag: '"c-ada"',
            };
            const grace = {
              id: 'cnt_grace',
              address_book_id: 'ab_personal',
              display_name: 'Grace Hopper',
              first_name: 'Grace',
              last_name: 'Hopper',
              organization: 'Navy',
              email: 'grace@example.test',
              etag: '"c-grace"',
            };
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: groupId === 'grp_family' ? [ada] : [ada, grace],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          throw new Error(`Unexpected GET ${url}`);
        }),
      } as unknown as OutpostApiClient;

      const runner = createContactsBackgroundPrefetchRunner({
        apiClient,
        cacheStore: store,
        queryClient,
        hasUnifiedContacts: true,
      });
      const res = await runner({
        budget: 'full',
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });

      expect(res.stoppedOnDiskFull).toBe(false);
      expect(res.failedSteps).toEqual([]);
      expect(res.booksCount).toBe(1);
      expect(res.groupsCount).toBe(1);
      expect(res.contactsCached).toBe(2);

      expect((await readCachedAddressBooksFromDb(store)).map((b) => b.name)).toEqual(['Personal']);
      expect((await readCachedContactGroupsFromDb(store)).ab_personal?.map((g) => g.name)).toEqual([
        'Family',
      ]);
      expect(
        (
          await readCachedContactsIndexFromDb(store, {
            scope: { kind: 'book', bookId: 'ab_personal' },
            sort: 'first',
          })
        ).total_count,
      ).toBe(2);
      expect(
        (await listCachedContacts(store, { groupId: 'grp_family' })).map((c) => c.contactId),
      ).toEqual(['cnt_ada']);

      // Reconcile delete tombstone removes contact immediately.
      await reconcileContactsBulkCacheForSyncChanges(store, [
        { seq: 10, pillar: 'contacts', resource_type: 'contact', resource_id: 'cnt_grace', op: 'delete' },
      ]);
      expect(await getCachedContact(store, 'cnt_grace')).toBeNull();
      expect(await getCachedContact(store, 'cnt_ada')).not.toBeNull();

      // Disk-full guard trips cleanly without throwing.
      const tripped = createDiskFullGuard();
      await tripped.run(async () => {
        throw Object.assign(new Error('SQLITE_FULL'), { code: 'SQLITE_FULL' });
      });
      const halted = await runContactsBackgroundPrefetch({
        apiClient,
        cacheStore: store,
        diskFullGuard: tripped,
      });
      expect(halted.stoppedOnDiskFull).toBe(true);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('Tasks: prefetches Stages, Today, Upcoming, All Tasks (view=board), and Archive page 1 only; reconciles deletes and halts on disk-full', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'tasks.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      const requestedViews: string[] = [];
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

      const apiClient = {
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
                  {
                    id: 'col_done',
                    name: 'Done',
                    position: 'a1',
                    role: 'done',
                    task_count: 0,
                    created_at: '2026-12-01T00:00:00Z',
                    updated_at: '2026-12-01T00:00:00Z',
                    etag: '"s2"',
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
              data: { items: [{ tag: 'home', count: 1 }] },
            };
          }
          if (url === '/api/v1/tasks') {
            const view = String(opts?.params?.query?.view ?? '');
            const after = opts?.params?.query?.after;
            requestedViews.push(`${view}${after ? ':p2' : ''}`);
            if (view === 'today') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [makeTask('t_today', 'Buy coffee beans', { due_date: '2026-12-20' })],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }
            if (view === 'upcoming') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [makeTask('t_upcoming', 'Renew passport', { due_date: '2026-12-24' })],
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
                    makeTask('t_today', 'Buy coffee beans', { due_date: '2026-12-20' }),
                    makeTask('t_upcoming', 'Renew passport', { due_date: '2026-12-24' }),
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
                    makeTask('t_archived', 'Filed taxes', {
                      completed_at: '2026-12-18T10:00:00Z',
                      archived_at: '2026-12-19T10:00:00Z',
                    }),
                  ],
                  // Even when has_more is true, prefetch fetches page 1 ONLY!
                  has_more: true,
                  next_cursor: 'cur_archive_p2',
                },
              };
            }
          }
          throw new Error(`Unexpected GET ${url}`);
        }),
      } as unknown as OutpostApiClient;

      const runner = createTasksBackgroundPrefetchRunner({
        apiClient,
        cacheStore: store,
        queryClient,
        timezone: 'UTC',
      });
      const res = await runner({
        budget: 'full',
        nowMs: NOW,
        diskFullGuard: createDiskFullGuard(),
      });

      expect(res.stoppedOnDiskFull).toBe(false);
      expect(res.failedSteps).toEqual([]);
      expect(res.stagesCount).toBe(2);
      expect(res.todayCount).toBe(1);
      expect(res.upcomingCount).toBe(1);
      expect(res.allCount).toBe(2);
      expect(res.archiveCount).toBe(1);
      // Verify exact API views requested (including board + archive page 1 ONLY, never archive:p2).
      expect(requestedViews).toEqual(['today', 'upcoming', 'board', 'archive']);

      expect((await readCachedTaskStagesFromDb(store)).map((s) => s.name)).toEqual([
        'Inbox',
        'Done',
      ]);
      expect((await readCachedTasksForViewFromDb(store, 'today')).map((t) => t.title)).toEqual([
        'Buy coffee beans',
      ]);
      expect((await readCachedTasksForViewFromDb(store, 'upcoming')).map((t) => t.title)).toEqual([
        'Renew passport',
      ]);
      expect((await readCachedTasksForViewFromDb(store, 'all')).map((t) => t.id)).toEqual([
        't_today',
        't_upcoming',
      ]);
      expect((await readCachedArchivedTasksPage1FromDb(store)).items?.map((t) => t.title)).toEqual([
        'Filed taxes',
      ]);
      expect(
        queryClient.getQueryData(
          TASKS_QUERY_KEYS.paged('archive', 'UTC', DEFAULT_PAGED_TASKS_LIMIT),
        ),
      ).toBeDefined();

      // Reconcile delete tombstone removes deleted task from cached lists immediately.
      await reconcileTasksCacheForSyncChanges(store, [
        { seq: 20, pillar: 'tasks', resource_type: 'task', resource_id: 't_today', op: 'delete' },
      ]);
      expect((await readCachedTasksForViewFromDb(store, 'today')).map((t) => t.id)).toEqual([]);
      expect((await readCachedTasksForViewFromDb(store, 'all')).map((t) => t.id)).toEqual([
        't_upcoming',
      ]);

      // Disk-full halts cleanly without throwing.
      const fullStore = {
        ...store,
        setValue: jest.fn(async () => {
          throw Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
            code: 'SQLITE_FULL',
          });
        }),
      };
      const diskFullRes = await runTasksBackgroundPrefetch({
        apiClient,
        cacheStore: fullStore,
        timezone: 'UTC',
      });
      expect(diskFullRes.stoppedOnDiskFull).toBe(true);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('guards critic edge cases: preserves cached groups on failure/abort, skips reconcile at page cap & for concurrent contacts, evicts rescheduled events, widens on recurring series delta, and prunes nested subtasks', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'edge-cases.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      // 1. Contacts: failed or aborted groups fetch preserves cached groups and records failure.
      let failGroups = false;
      let abortGroups = false;
      const groupsController = new AbortController();
      const contactsApi = {
        GET: jest.fn(async (url: string) => {
          if (url === '/api/v1/address-books') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'ab_1',
                    name: 'Personal',
                    slug: 'personal',
                    color: '#3b82f6',
                    contact_count: 1,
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
            if (abortGroups) {
              groupsController.abort();
              throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
            }
            if (failGroups) {
              return { response: new Response(null, { status: 500 }), data: undefined, error: { message: 'boom' } };
            }
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'grp_keep',
                    address_book_id: 'ab_1',
                    name: 'VIPs',
                    member_count: 0,
                    etag: '"g1"',
                  },
                ],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (url === '/api/v1/address-books/{id}/contacts/index') {
            return { response: new Response(null, { status: 200 }), data: { total_count: 1, sections: [] } };
          }
          if (url === '/api/v1/address-books/{id}/contacts') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'cnt_p1',
                    address_book_id: 'ab_1',
                    display_name: 'Page One',
                    first_name: 'Page',
                    last_name: 'One',
                    organization: '',
                    email: 'p1@example.test',
                    etag: '"e1"',
                  },
                ],
                has_more: true,
                next_cursor: 'cur_page_2',
              },
            };
          }
          throw new Error(`Unexpected GET ${url}`);
        }),
      } as unknown as OutpostApiClient;

      // Seed existing beyond-cap contact + concurrently created contact.
      await upsertCachedContacts(
        store,
        [
          {
            contactId: 'cnt_beyond_cap',
            addressBookId: 'ab_1',
            displayName: 'Beyond Cap',
            firstName: 'Beyond',
            lastName: 'Cap',
            summary: { id: 'cnt_beyond_cap', address_book_id: 'ab_1', display_name: 'Beyond Cap', etag: '"e2"' },
            etag: '"e2"',
          },
        ],
        { now: '2026-12-20T11:00:00.000Z' },
      );

      // Run with maxPagesPerScope = 1 while has_more: true -> must NOT delete cnt_beyond_cap!
      const capRes = await runContactsBackgroundPrefetch({
        apiClient: contactsApi,
        cacheStore: store,
        queryClient,
        hasUnifiedContacts: false,
        budget: 'full',
        maxPagesPerScope: 1,
        now: () => NOW,
      });
      expect((await readCachedContactGroupsFromDb(store)).ab_1?.map((g) => g.name)).toEqual(['VIPs']);
      expect(await getCachedContact(store, 'cnt_beyond_cap')).not.toBeNull();
      expect(capRes.contactsCached).toBe(1);

      // Failed groups fetch preserves cached 'VIPs' group and records 'groups' failure.
      failGroups = true;
      const failGroupRes = await runContactsBackgroundPrefetch({
        apiClient: contactsApi,
        cacheStore: store,
        hasUnifiedContacts: false,
        budget: 'short',
        now: () => NOW,
      });
      expect(failGroupRes.failedSteps).toContain('groups');
      expect((await readCachedContactGroupsFromDb(store)).ab_1?.map((g) => g.name)).toEqual(['VIPs']);

      // Aborted groups fetch also preserves cached 'VIPs' group.
      failGroups = false;
      abortGroups = true;
      await runContactsBackgroundPrefetch({
        apiClient: contactsApi,
        cacheStore: store,
        hasUnifiedContacts: false,
        budget: 'short',
        signal: groupsController.signal,
        now: () => NOW,
      });
      expect((await readCachedContactGroupsFromDb(store)).ab_1?.map((g) => g.name)).toEqual(['VIPs']);

      // 2. Calendar: rescheduled event clears old-time occurrence via foreground fetch & delta upsert.
      await upsertCachedCalendarOccurrences(store, [
        {
          eventId: 'evt_move',
          calendarId: 'cal_work',
          startIso: '2026-12-22T10:00:00Z',
          endIso: '2026-12-22T11:00:00Z',
          payload: {
            id: 'evt_move',
            calendar_id: 'cal_work',
            summary: 'Moved Meeting',
            start: '2026-12-22T10:00:00Z',
            end: '2026-12-22T11:00:00Z',
            editable_start: true,
            recurring: false,
            etag: '"v1"',
          },
          etag: '"v1"',
        },
      ]);

      // Delta upsert with new etag immediately evicts stale v1 occurrence.
      await reconcileCalendarBulkCacheForSyncChanges(store, [
        {
          seq: 5,
          pillar: 'calendar',
          resource_type: 'event',
          resource_id: 'evt_move',
          parent_id: 'cal_work',
          etag: '"v2"',
          op: 'upsert',
        },
      ]);
      const afterMoveDelta = await readCachedOccurrencesFromDb(store, {
        start: '2026-12-22',
        end: '2026-12-23',
        timezone: 'UTC',
      });
      expect(afterMoveDelta.items).toHaveLength(0);

      // Foreground fetchCalendarOccurrencesRange replaces range so rescheduled events don't duplicate.
      await upsertCachedCalendarOccurrences(store, [
        {
          eventId: 'evt_fg',
          calendarId: 'cal_work',
          startIso: '2029-05-05T10:00:00Z',
          endIso: '2029-05-05T11:00:00Z',
          payload: {
            id: 'evt_fg',
            calendar_id: 'cal_work',
            summary: 'Old Slot',
            start: '2029-05-05T10:00:00Z',
            end: '2029-05-05T11:00:00Z',
            editable_start: true,
            recurring: false,
            etag: '"fg-1"',
          },
          etag: '"fg-1"',
        },
      ]);
      const calApi = {
        GET: jest.fn(async (url: string) => {
          if (url === '/api/v1/calendars') {
            return { response: new Response(null, { status: 200 }), data: { items: [] } };
          }
          if (url === '/api/v1/calendar/occurrences') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'evt_fg',
                    calendar_id: 'cal_work',
                    summary: 'New Slot',
                    start: '2029-05-06T10:00:00Z',
                    end: '2029-05-06T11:00:00Z',
                    editable_start: true,
                    recurring: false,
                    etag: '"fg-2"',
                  },
                ],
                incomplete: false,
                next_cursor: null,
              },
            };
          }
          if (url === '/api/v1/calendar/events/{id}') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                id: 'evt_series',
                calendar_id: 'cal_work',
                summary: 'Weekly Standup',
                start: '2024-01-01T09:00:00Z',
                end: '2024-01-01T09:30:00Z',
                recurrence: { frequency: 'weekly', interval: 1 },
                etag: '"ser-2"',
              },
            };
          }
          throw new Error(`Unexpected GET ${url}`);
        }),
      } as unknown as OutpostApiClient;

      await fetchCalendarOccurrencesRange(calApi, {
        start: '2029-05-01',
        end: '2029-05-15',
        timezone: 'UTC',
        cacheStore: store,
      });
      const fgMay = await readCachedOccurrencesFromDb(store, {
        start: '2029-05-01',
        end: '2029-05-15',
        timezone: 'UTC',
      });
      expect(fgMay.items.map((i) => i.start)).toEqual(['2029-05-06T10:00:00Z']);

      // Recurring series changed during short delta widens to full ±1y window.
      const widened = await runCalendarBackgroundPrefetch({
        apiClient: calApi,
        cacheStore: store,
        timezone: 'UTC',
        budget: 'short',
        now: () => NOW,
        targetEventIds: ['evt_series'],
      });
      expect(widened.rangeStart).toBe('2025-12-20');
      expect(widened.rangeEnd).toBe('2027-12-21');

      // 3. Tasks: deleting a nested subtask removes it from cached parent subtasks.
      await store.setValue('tasks:cached:view:all', {
        timezone: 'UTC',
        items: [
          {
            id: 't_parent',
            title: 'Parent',
            subtasks: [
              { id: 't_sub_drop', title: 'Removed Sub' },
              { id: 't_sub_keep', title: 'Kept Sub' },
            ],
          },
        ],
        cachedAt: new Date(NOW).toISOString(),
      });
      await reconcileTasksCacheForSyncChanges(store, [
        { seq: 99, pillar: 'tasks', resource_type: 'task', resource_id: 't_sub_drop', op: 'delete' },
      ]);
      const afterSubPrune = await readCachedTasksForViewFromDb(store, 'all');
      expect(afterSubPrune[0]?.subtasks?.map((s) => s.id)).toEqual(['t_sub_keep']);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });
});

describe('Drive full-tree background prefetch & delta sync (#1327)', () => {
  let tempDir: string;

  beforeEach(async () => {
    resetTabFocusState();
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-drive-prefetch-'));
  });

  afterEach(async () => {
    resetTabFocusState();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('uses GET /api/v1/drive/items?recursive=true when drive_recursive_list is advertised, replays /api/v1/sync/changes?since=<page1_seq>&pillars=drive, derives folder counts locally, and fetches Recent & Starred separately', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      const requestedUrls: string[] = [];
      const recursiveQueries: Record<string, unknown>[] = [];
      const syncChangeQueries: Record<string, unknown>[] = [];

      // Recursive pages omit item_count and has_subfolders per #1284.
      const page1Items: DriveItem[] = [
        {
          id: 'itm_01_fld_projects',
          kind: 'folder',
          name: 'Projects',
          path: 'Projects',
          hidden: false,
          starred: false,
          size_bytes: 0,
        },
        {
          id: 'itm_02_fld_2026',
          parent_id: 'itm_01_fld_projects',
          kind: 'folder',
          name: '2026',
          path: 'Projects/2026',
          hidden: false,
          starred: true,
          size_bytes: 0,
        },
        {
          id: 'itm_03_stale_child',
          parent_id: 'itm_01_fld_projects',
          kind: 'file',
          name: 'OldName.txt',
          path: 'Projects/OldName.txt',
          hidden: false,
          starred: false,
          size_bytes: 512,
          modified_at: '2026-12-19T10:00:00Z',
        },
      ];
      const page2Items: DriveItem[] = [
        {
          id: 'itm_04_spec',
          parent_id: 'itm_02_fld_2026',
          kind: 'file',
          name: 'Spec.pdf',
          path: 'Projects/2026/Spec.pdf',
          hidden: false,
          starred: true,
          size_bytes: 4096,
          modified_at: '2026-12-20T09:00:00Z',
        },
        {
          id: 'itm_05_hidden',
          parent_id: 'itm_01_fld_projects',
          kind: 'file',
          name: '.env',
          path: 'Projects/.env',
          hidden: true,
          starred: false,
          size_bytes: 128,
          modified_at: '2026-12-18T08:00:00Z',
        },
        {
          id: 'itm_06_trashed_midpage',
          parent_id: 'itm_02_fld_2026',
          kind: 'file',
          name: 'Gone.txt',
          path: 'Projects/2026/Gone.txt',
          hidden: false,
          starred: false,
          size_bytes: 64,
          modified_at: '2026-12-17T08:00:00Z',
        },
      ];

      // Post-rename / mid-pagination live state for items replayed via /api/v1/sync/changes.
      const liveItemsById = new Map<string, DriveItem>([
        [
          'itm_03_stale_child',
          {
            id: 'itm_03_stale_child',
            parent_id: 'itm_02_fld_2026',
            kind: 'file',
            name: 'RenamedMoved.md',
            path: 'Projects/2026/RenamedMoved.md',
            hidden: false,
            starred: false,
            size_bytes: 1024,
            modified_at: '2026-12-20T11:00:00Z',
          },
        ],
        [
          'itm_07_added_midpage',
          {
            id: 'itm_07_added_midpage',
            kind: 'file',
            name: 'RootReadme.md',
            path: 'RootReadme.md',
            hidden: false,
            starred: false,
            size_bytes: 256,
            modified_at: '2026-12-20T11:30:00Z',
          },
        ],
      ]);

      const apiClient = {
        GET: jest.fn(
          async (
            url: string,
            opts?: { params?: { query?: Record<string, unknown>; path?: Record<string, string> } },
          ) => {
            requestedUrls.push(url);
            const q = opts?.params?.query ?? {};

            if (url === '/api/v1/drive/items' && q.recursive === true) {
              recursiveQueries.push({ ...q });
              // Enforce #1284's strict query contract.
              expect(q).not.toHaveProperty('parent_id');
              expect(q).not.toHaveProperty('view');
              expect(q).not.toHaveProperty('folders_only');
              expect(q).not.toHaveProperty('sort');
              expect(q).not.toHaveProperty('order');

              if (!q.cursor) {
                return {
                  response: new Response(null, {
                    status: 200,
                    headers: { 'X-Outpost-Latest-Seq': '42' },
                  }),
                  data: {
                    items: page1Items,
                    breadcrumbs: [],
                    has_more: true,
                    next_cursor: 'rec_cur_2',
                  },
                };
              }
              expect(q.cursor).toBe('rec_cur_2');
              return {
                response: new Response(null, {
                  status: 200,
                  headers: { 'X-Outpost-Latest-Seq': '45' },
                }),
                data: {
                  items: page2Items,
                  breadcrumbs: [],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }

            if (url === '/api/v1/sync/changes') {
              syncChangeQueries.push({ ...q });
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [
                    {
                      seq: 43,
                      pillar: 'drive',
                      resource_type: 'item',
                      resource_id: 'itm_03_stale_child',
                      op: 'upsert',
                    },
                    {
                      seq: 44,
                      pillar: 'drive',
                      resource_type: 'item',
                      resource_id: 'itm_06_trashed_midpage',
                      op: 'delete',
                    },
                    {
                      seq: 45,
                      pillar: 'drive',
                      resource_type: 'item',
                      resource_id: 'itm_07_added_midpage',
                      op: 'upsert',
                    },
                    {
                      seq: 46,
                      pillar: 'drive',
                      resource_type: 'item',
                      resource_id: 'itm_08_deleted_before_fetch',
                      op: 'upsert',
                    },
                  ],
                  latest_seq: 46,
                  has_more: false,
                },
              };
            }

            if (url === '/api/v1/drive/items/{id}') {
              const id = opts?.params?.path?.id ?? '';
              const live = liveItemsById.get(id);
              if (!live) {
                return {
                  response: new Response(null, { status: 404 }),
                  error: { detail: 'Not found' },
                };
              }
              return {
                response: new Response(null, { status: 200 }),
                data: live,
              };
            }

            if (url === '/api/v1/drive/items' && q.view === 'recent') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [liveItemsById.get('itm_07_added_midpage')!, page2Items[0]!],
                  breadcrumbs: [],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }

            if (url === '/api/v1/drive/items' && q.view === 'starred') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [page1Items[1]!, page2Items[0]!],
                  breadcrumbs: [],
                  has_more: false,
                  next_cursor: null,
                },
              };
            }

            if (url === '/api/v1/drive/tags') {
              return {
                response: new Response(null, { status: 200 }),
                data: { items: [{ path: 'work', count: 2 }] },
              };
            }

            throw new Error(`Unexpected GET ${url} ${JSON.stringify(q)}`);
          },
        ),
      } as unknown as OutpostApiClient;

      const persistedKeys: unknown[] = [];
      const runner = createDriveBackgroundPrefetchRunner({
        apiClient,
        cacheStore: store,
        queryClient,
        capabilities: [MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST],
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });

      const res = await runner({
        budget: 'full',
        diskFullGuard: createDiskFullGuard(),
        nowMs: Date.parse('2026-12-20T12:00:00Z'),
      });

      expect(res.strategy).toBe('recursive');
      expect(res.treeComplete).toBe(true);
      expect(res.recursivePagesFetched).toBe(2);
      expect(res.deltaChangesReplayed).toBe(4);
      expect(res.recentCount).toBe(2);
      expect(res.starredCount).toBe(2);
      expect(res.tagsCount).toBe(1);
      expect(res.stoppedOnDiskFull).toBe(false);
      expect(res.failedSteps).toEqual([]);

      // Zero file-byte download calls.
      expect(requestedUrls.some((u) => u.includes('download'))).toBe(false);
      // Delta replay started from page 1's X-Outpost-Latest-Seq (42) with pillars=drive.
      expect(syncChangeQueries).toEqual([{ since: 42, pillars: 'drive', limit: 200 }]);
      expect(recursiveQueries).toHaveLength(2);

      // Reconciled tree reflects mid-pagination move/rename, add, and delete!
      expect(await getCachedDriveItem(store, 'itm_06_trashed_midpage')).toBeNull();
      expect((await getCachedDriveItem<DriveItem>(store, 'itm_03_stale_child'))?.path).toBe(
        'Projects/2026/RenamedMoved.md',
      );
      expect((await getCachedDriveItem<DriveItem>(store, 'itm_07_added_midpage'))?.name).toBe(
        'RootReadme.md',
      );

      // Derived per-folder counts & breadcrumbs work offline without server summary subqueries.
      const rootListing = await readCachedDriveListingFromDb(store, {
        view: 'folder',
        folderId: null,
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      expect(rootListing.items?.map((i) => i.name)).toEqual(['Projects', 'RootReadme.md']);
      // Projects contains only `2026` visible (hidden `.env` excluded, `OldName.txt` moved into 2026).
      expect(rootListing.items?.[0]?.item_count).toBe(1);
      expect(rootListing.items?.[0]?.has_subfolders).toBe(true);

      // With showHidden: true, Projects count includes `.env`.
      const rootWithHidden = await readCachedDriveListingFromDb(store, {
        view: 'folder',
        folderId: null,
        sort: 'name',
        order: 'asc',
        showHidden: true,
      });
      expect(rootWithHidden.items?.[0]?.item_count).toBe(2);

      // Unvisited nested folder `2026` has exact breadcrumbs and locally sorted children.
      const nestedBySize = await readCachedDriveListingFromDb(store, {
        view: 'folder',
        folderId: 'itm_02_fld_2026',
        sort: 'size',
        order: 'desc',
        showHidden: false,
      });
      expect(nestedBySize.breadcrumbs).toEqual([
        { id: 'itm_01_fld_projects', name: 'Projects', hidden: false },
        { id: 'itm_02_fld_2026', name: '2026', hidden: false },
      ]);
      expect(nestedBySize.items?.map((i) => i.name)).toEqual(['Spec.pdf', 'RenamedMoved.md']);

      // Recent and Starred were fetched separately and persisted.
      const cachedRecent = await readCachedDriveViewListingFromDb(store, 'recent', false);
      expect(cachedRecent?.map((i) => i.id)).toEqual(['itm_07_added_midpage', 'itm_04_spec']);
      const cachedStarred = await readCachedDriveViewListingFromDb(store, 'starred', false);
      expect(cachedStarred?.map((i) => i.id)).toEqual(['itm_02_fld_2026', 'itm_04_spec']);

      expect(queryClient.getQueryData(driveQueryKeys.tags)).toEqual([{ path: 'work', count: 2 }]);
      expect(persistedKeys.length).toBeGreaterThanOrEqual(4);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('falls back to capped-concurrency BFS folder listing when drive_recursive_list is absent and never exceeds bfsConcurrency', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      // Tree: root -> 5 folders (f1..f5) -> f1 has child subfolder f1a -> file deep.txt
      const folderContents = new Map<string, DriveItem[]>([
        [
          '',
          ['f1', 'f2', 'f3', 'f4', 'f5'].map((id) => ({
            id,
            kind: 'folder' as const,
            name: `Folder-${id}`,
            path: `Folder-${id}`,
            hidden: false,
            starred: false,
            size_bytes: 0,
            item_count: 1,
            has_subfolders: id === 'f1',
          })),
        ],
        [
          'f1',
          [
            {
              id: 'f1a',
              parent_id: 'f1',
              kind: 'folder',
              name: 'NestedA',
              path: 'Folder-f1/NestedA',
              hidden: false,
              starred: false,
              size_bytes: 0,
            },
          ],
        ],
        [
          'f1a',
          [
            {
              id: 'fil_deep',
              parent_id: 'f1a',
              kind: 'file',
              name: 'DeepNotes.md',
              path: 'Folder-f1/NestedA/DeepNotes.md',
              hidden: false,
              starred: true,
              size_bytes: 500,
              modified_at: '2026-12-20T10:00:00Z',
            },
          ],
        ],
        [
          'f2',
          [
            {
              id: 'fil_f2',
              parent_id: 'f2',
              kind: 'file',
              name: 'Budget.csv',
              path: 'Folder-f2/Budget.csv',
              hidden: false,
              starred: false,
              size_bytes: 300,
              modified_at: '2026-12-19T10:00:00Z',
            },
          ],
        ],
        ['f3', []],
        ['f4', []],
        // f5 simulates a subfolder deleted mid-walk (404) — should not fail the walk.
      ]);

      let inFlight = 0;
      let peakInFlight = 0;
      const pendingResolvers: (() => void)[] = [];

      const apiClient = {
        GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
          const q = opts?.params?.query ?? {};
          expect(q.recursive).toBeUndefined();

          if (url === '/api/v1/drive/items' && q.view === 'folder') {
            const parentId = typeof q.parent_id === 'string' ? q.parent_id : '';
            inFlight += 1;
            peakInFlight = Math.max(peakInFlight, inFlight);
            // Hold sibling folders f1 & f2 until both BFS workers overlap deterministically (zero timers).
            if (parentId === 'f1' || parentId === 'f2') {
              await new Promise<void>((resolve) => {
                pendingResolvers.push(resolve);
                if (pendingResolvers.length >= 2) {
                  while (pendingResolvers.length > 0) {
                    pendingResolvers.shift()!();
                  }
                }
              });
            } else {
              await Promise.resolve();
            }
            inFlight -= 1;

            if (parentId === 'f5') {
              return {
                response: new Response(null, { status: 404 }),
                error: { detail: 'Folder not found' },
              };
            }
            return {
              response: new Response(null, {
                status: 200,
                headers: { 'X-Outpost-Latest-Seq': '20' },
              }),
              data: {
                items: folderContents.get(parentId) ?? [],
                breadcrumbs: [],
                has_more: false,
                next_cursor: null,
              },
            };
          }

          if (url === '/api/v1/sync/changes') {
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], latest_seq: 20, has_more: false },
            };
          }

          if (url === '/api/v1/drive/items' && q.view === 'recent') {
            return {
              response: new Response(null, { status: 200 }),
              data: { items: folderContents.get('f1a') ?? [], breadcrumbs: [], has_more: false, next_cursor: null },
            };
          }
          if (url === '/api/v1/drive/items' && q.view === 'starred') {
            return {
              response: new Response(null, { status: 200 }),
              data: { items: folderContents.get('f1a') ?? [], breadcrumbs: [], has_more: false, next_cursor: null },
            };
          }
          if (url === '/api/v1/drive/tags') {
            return { response: new Response(null, { status: 200 }), data: { items: [] } };
          }
          throw new Error(`Unexpected GET ${url}`);
        }),
      } as unknown as OutpostApiClient;

      const res = await runDriveBackgroundPrefetch({
        apiClient,
        cacheStore: store,
        capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH], // no drive_recursive_list
        bfsConcurrency: 2,
        budget: 'full',
      });

      expect(res.strategy).toBe('bfs');
      expect(res.treeComplete).toBe(true);
      expect(res.failedSteps).toEqual([]);
      expect(res.stoppedOnDiskFull).toBe(false);
      // Strictly capped at bfsConcurrency = 2, and exercised parallel workers.
      expect(peakInFlight).toBe(2);
      expect(res.foldersVisited).toBe(7); // root + f1..f5 + f1a

      // Deep nested file and its full breadcrumb trail are cached; 404 folder f5 was removed.
      expect(await getCachedDriveItem(store, 'fil_deep')).not.toBeNull();
      expect(await getCachedDriveItem(store, 'f5')).toBeNull();
      expect(await getCachedDriveBreadcrumbs(store, 'f1a')).toEqual([
        { id: 'f1', name: 'Folder-f1', path: 'Folder-f1' },
        { id: 'f1a', name: 'NestedA', path: 'Folder-f1/NestedA' },
      ]);

      // Partial BFS capped by maxBfsFolders persists a checkpoint so the next run
      // resumes and completes the remaining folders instead of restarting from root.
      const visitedInResumeTest: string[] = [];
      const resumeApi = {
        GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
          const q = opts?.params?.query ?? {};
          if (url === '/api/v1/drive/items' && q.view === 'folder') {
            const parentId = typeof q.parent_id === 'string' ? q.parent_id : '';
            visitedInResumeTest.push(parentId || 'root');
            return {
              response: new Response(null, {
                status: 200,
                headers: { 'X-Outpost-Latest-Seq': '30' },
              }),
              data: {
                items: parentId === 'f5' ? [] : (folderContents.get(parentId) ?? []),
                breadcrumbs: [],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (url === '/api/v1/sync/changes') {
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], latest_seq: 30, has_more: false },
            };
          }
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
          };
        }),
      } as unknown as OutpostApiClient;

      const pass1 = await runDriveBackgroundPrefetch({
        apiClient: resumeApi,
        cacheStore: store,
        capabilities: [],
        bfsConcurrency: 1,
        maxBfsFolders: 3,
      });
      expect(pass1.treeComplete).toBe(false);
      expect(pass1.foldersVisited).toBe(3);
      expect(visitedInResumeTest).toEqual(['root', 'f1', 'f2']);
      // Previously cached deep file is still preserved during partial pass.
      expect(await getCachedDriveItem(store, 'fil_deep')).not.toBeNull();

      visitedInResumeTest.length = 0;
      const pass2 = await runDriveBackgroundPrefetch({
        apiClient: resumeApi,
        cacheStore: store,
        capabilities: [],
        bfsConcurrency: 1,
        maxBfsFolders: 10,
      });
      expect(pass2.treeComplete).toBe(true);
      expect(pass2.failedSteps).toEqual([]);
      // Resumed directly at the remaining unvisited folders without re-visiting root/f1/f2!
      expect(visitedInResumeTest).not.toContain('root');
      expect(visitedInResumeTest).toContain('f3');
      expect(visitedInResumeTest).toContain('f1a');
      expect(await getCachedDriveItem(store, 'fil_deep')).not.toBeNull();
    } finally {
      await store.close();
    }
  });

  it('saves incremental progress on abort, reconciles BFS mid-walk moves via delta replay, serializes overlapping runs, avoids re-listing on small deltas, and never marks unlisted folders empty', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    try {
      // 1. Unlisted folder in an incomplete cache must NOT report hasCachedData=true ("empty"),
      // and partial child rows must NOT override a server-provided item_count.
      await upsertCachedDriveItems(store, [
        {
          itemId: 'fld_big',
          parentId: null,
          kind: 'folder',
          name: 'BigFolder',
          path: 'BigFolder',
          item: {
            id: 'fld_big',
            kind: 'folder',
            name: 'BigFolder',
            path: 'BigFolder',
            hidden: false,
            starred: false,
            size_bytes: 0,
            item_count: 200,
            has_subfolders: true,
          },
        },
        {
          itemId: 'fld_unlisted',
          parentId: null,
          kind: 'folder',
          name: 'NeverOpened',
          path: 'NeverOpened',
          item: {
            id: 'fld_unlisted',
            kind: 'folder',
            name: 'NeverOpened',
            path: 'NeverOpened',
            hidden: false,
            starred: false,
            size_bytes: 0,
            item_count: 15,
          },
        },
        {
          itemId: 'fil_partial_one',
          parentId: 'fld_big',
          kind: 'file',
          name: 'One.txt',
          path: 'BigFolder/One.txt',
          item: {
            id: 'fil_partial_one',
            parent_id: 'fld_big',
            kind: 'file',
            name: 'One.txt',
            path: 'BigFolder/One.txt',
            hidden: false,
            starred: false,
            size_bytes: 10,
          },
        },
      ]);

      const unlistedMeta = await readCachedDriveListingWithMetaFromDb(store, {
        view: 'folder',
        folderId: 'fld_unlisted',
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      expect(unlistedMeta.hasCachedData).toBe(false);

      const partialRoot = await readCachedDriveListingFromDb(store, {
        view: 'folder',
        folderId: null,
        sort: 'name',
        order: 'asc',
        showHidden: false,
      });
      // Incomplete tree preserves server item_count (200), never replacing with partial child count (1).
      expect(partialRoot.items?.find((i) => i.id === 'fld_big')?.item_count).toBe(200);

      // 2. Aborted run still persists Recent, Starred, and page 1 fetched before abort.
      const abortCtrl = new AbortController();
      const abortApi = {
        GET: jest.fn(async (url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
          const q = opts?.params?.query ?? {};
          if (url === '/api/v1/drive/items' && q.view === 'recent') {
            return {
              response: new Response(null, { status: 200 }),
              data: {
                items: [
                  {
                    id: 'fil_recent_abort',
                    kind: 'file',
                    name: 'RecentBeforeAbort.txt',
                    path: 'RecentBeforeAbort.txt',
                    hidden: false,
                    starred: false,
                    size_bytes: 20,
                  },
                ],
                breadcrumbs: [],
                has_more: false,
                next_cursor: null,
              },
            };
          }
          if (url === '/api/v1/drive/items' && q.view === 'starred') {
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
            };
          }
          if (url === '/api/v1/drive/items' && q.recursive === true) {
            if (!q.cursor) {
              abortCtrl.abort();
              return {
                response: new Response(null, { status: 200, headers: { 'X-Outpost-Latest-Seq': '50' } }),
                data: {
                  items: [
                    {
                      id: 'fil_page1_saved',
                      kind: 'file',
                      name: 'Page1Saved.txt',
                      path: 'Page1Saved.txt',
                      hidden: false,
                      starred: false,
                      size_bytes: 30,
                    },
                  ],
                  breadcrumbs: [],
                  has_more: true,
                  next_cursor: 'cur_page2',
                },
              };
            }
            throw new Error('Should not fetch page 2 after abort');
          }
          return { response: new Response(null, { status: 200 }), data: { items: [] } };
        }),
      } as unknown as OutpostApiClient;

      const abortedRes = await runDriveBackgroundPrefetch({
        apiClient: abortApi,
        cacheStore: store,
        capabilities: [MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST],
        signal: abortCtrl.signal,
      });
      expect(abortedRes.treeComplete).toBe(false);
      expect(abortedRes.recentCount).toBe(1);
      expect(await getCachedDriveItem(store, 'fil_page1_saved')).not.toBeNull();
      expect((await readCachedDriveViewListingFromDb(store, 'recent', false))?.map((i) => i.id)).toEqual([
        'fil_recent_abort',
      ]);

      // 3. BFS fallback catches a file moved from unvisited folder B into already-visited folder A
      // via X-Outpost-Latest-Seq + /api/v1/sync/changes, preserves concurrent foreground writes
      // newer than startedAt, and never resurrects an item deleted mid-run.
      const runStartMs = Date.parse('2026-12-20T12:00:00.000Z');
      const movedItem: DriveItem = {
        id: 'fil_moved_bfs',
        parent_id: 'fld_a',
        kind: 'file',
        name: 'MovedMidWalk.txt',
        path: 'A/MovedMidWalk.txt',
        hidden: false,
        starred: false,
        size_bytes: 99,
      };
      const deletedMidRunItem: DriveItem = {
        id: 'fil_deleted_midrun',
        parent_id: 'fld_b',
        kind: 'file',
        name: 'DeletedMidRun.txt',
        path: 'B/DeletedMidRun.txt',
        hidden: false,
        starred: false,
        size_bytes: 11,
      };

      const bfsMoveApi = {
        GET: jest.fn(
          async (
            url: string,
            opts?: { params?: { query?: Record<string, unknown>; path?: Record<string, string> } },
          ) => {
            const q = opts?.params?.query ?? {};
            if (url === '/api/v1/drive/items' && q.view === 'folder') {
              const parentId = typeof q.parent_id === 'string' ? q.parent_id : '';
              if (!parentId) {
                return {
                  response: new Response(null, { status: 200, headers: { 'X-Outpost-Latest-Seq': '60' } }),
                  data: {
                    items: [
                      { id: 'fld_a', kind: 'folder', name: 'A', path: 'A', hidden: false, starred: false, size_bytes: 0 },
                      { id: 'fld_b', kind: 'folder', name: 'B', path: 'B', hidden: false, starred: false, size_bytes: 0 },
                    ],
                    breadcrumbs: [],
                    has_more: false,
                    next_cursor: null,
                  },
                };
              }
              if (parentId === 'fld_a') {
                // Simulate a newer foreground write + a mid-run delete while BFS is running.
                await upsertCachedDriveItems(
                  store,
                  [
                    {
                      itemId: 'fil_fg_newer',
                      parentId: null,
                      kind: 'file',
                      name: 'NewForeground.txt',
                      path: 'NewForeground.txt',
                      item: {
                        id: 'fil_fg_newer',
                        kind: 'file',
                        name: 'NewForeground.txt',
                        path: 'NewForeground.txt',
                        hidden: false,
                        starred: false,
                        size_bytes: 42,
                      },
                    },
                  ],
                  { now: '2026-12-20T12:00:05.000Z' },
                );
                await reconcileDriveBulkCacheForSyncChanges(store, [
                  { seq: 62, pillar: 'drive', resource_type: 'item', resource_id: 'fil_deleted_midrun', op: 'delete' },
                ]);
                return {
                  response: new Response(null, { status: 200, headers: { 'X-Outpost-Latest-Seq': '60' } }),
                  data: { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
                };
              }
              if (parentId === 'fld_b') {
                // `fil_moved_bfs` already moved out of B into A before B was visited!
                return {
                  response: new Response(null, { status: 200, headers: { 'X-Outpost-Latest-Seq': '61' } }),
                  data: { items: [deletedMidRunItem], breadcrumbs: [], has_more: false, next_cursor: null },
                };
              }
            }
            if (url === '/api/v1/sync/changes') {
              return {
                response: new Response(null, { status: 200 }),
                data: {
                  items: [{ seq: 61, pillar: 'drive', resource_type: 'item', resource_id: 'fil_moved_bfs', op: 'upsert' }],
                  latest_seq: 61,
                  has_more: false,
                },
              };
            }
            if (url === '/api/v1/drive/items/{id}' && opts?.params?.path?.id === 'fil_moved_bfs') {
              return { response: new Response(null, { status: 200 }), data: movedItem };
            }
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
            };
          },
        ),
      } as unknown as OutpostApiClient;

      const [bfsRes1, bfsRes2] = await Promise.all([
        runDriveBackgroundPrefetch({
          apiClient: bfsMoveApi,
          cacheStore: store,
          capabilities: [],
          bfsConcurrency: 1,
          now: () => runStartMs,
        }),
        runDriveBackgroundPrefetch({
          apiClient: bfsMoveApi,
          cacheStore: store,
          capabilities: [],
          bfsConcurrency: 1,
          now: () => runStartMs + 1000,
        }),
      ]);
      expect(bfsRes1.treeComplete).toBe(true);
      expect(bfsRes1.deltaChangesReplayed).toBe(1);
      expect(bfsRes2.treeComplete).toBe(true);
      // Moved file caught by BFS delta replay; foreground write preserved; mid-run delete not resurrected!
      expect((await getCachedDriveItem<DriveItem>(store, 'fil_moved_bfs'))?.parentId).toBe('fld_a');
      expect(await getCachedDriveItem(store, 'fil_fg_newer')).not.toBeNull();
      expect(await getCachedDriveItem(store, 'fil_deleted_midrun')).toBeNull();

      // 4. Short-budget quiet delta on a complete tree fetches ONLY targetItemIds (no tree re-list!).
      const incrementalCalls: string[] = [];
      const incrementalApi = {
        GET: jest.fn(
          async (
            url: string,
            opts?: { params?: { query?: Record<string, unknown>; path?: Record<string, string> } },
          ) => {
            const q = opts?.params?.query ?? {};
            incrementalCalls.push(`${url}?${JSON.stringify(q)}`);
            if (url === '/api/v1/drive/items/{id}' && opts?.params?.path?.id === 'fil_moved_bfs') {
              return {
                response: new Response(null, { status: 200 }),
                data: { ...movedItem, name: 'RenamedIncrementally.txt', path: 'A/RenamedIncrementally.txt' },
              };
            }
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], breadcrumbs: [], has_more: false, next_cursor: null },
            };
          },
        ),
      } as unknown as OutpostApiClient;

      const incRes = await runDriveBackgroundPrefetch({
        apiClient: incrementalApi,
        cacheStore: store,
        capabilities: [MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST],
        budget: 'short',
        targetItemIds: ['fil_moved_bfs'],
      });
      expect(incRes.strategy).toBe('incremental');
      expect(incRes.recursivePagesFetched).toBe(0);
      expect(incRes.foldersVisited).toBe(0);
      expect(incrementalCalls.some((c) => c.includes('"recursive":true'))).toBe(false);
      expect((await getCachedDriveItem<DriveItem>(store, 'fil_moved_bfs'))?.name).toBe(
        'RenamedIncrementally.txt',
      );
    } finally {
      await store.close();
    }
  });

  it('reconciles Drive delete tombstones across drive_cached_items and Recent/Starred, respects diskFullGuard, and coalesces quiet inactive-tab refreshes', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      await upsertCachedDriveItems(store, [
        {
          itemId: 'fld_alpha',
          parentId: null,
          kind: 'folder',
          name: 'Alpha',
          path: 'Alpha',
          item: { id: 'fld_alpha', kind: 'folder', name: 'Alpha', path: 'Alpha', hidden: false, starred: false, size_bytes: 0 },
        },
        {
          itemId: 'fld_sub',
          parentId: 'fld_alpha',
          kind: 'folder',
          name: 'Sub',
          path: 'Alpha/Sub',
          item: { id: 'fld_sub', parent_id: 'fld_alpha', kind: 'folder', name: 'Sub', path: 'Alpha/Sub', hidden: false, starred: false, size_bytes: 0 },
        },
        {
          itemId: 'fil_grandchild',
          parentId: 'fld_sub',
          kind: 'file',
          name: 'Grandchild.pdf',
          path: 'Alpha/Sub/Grandchild.pdf',
          starred: true,
          item: { id: 'fil_grandchild', parent_id: 'fld_sub', kind: 'file', name: 'Grandchild.pdf', path: 'Alpha/Sub/Grandchild.pdf', hidden: false, starred: true, size_bytes: 100 },
        },
        {
          itemId: 'fil_keep',
          parentId: null,
          kind: 'file',
          name: 'Keep.txt',
          path: 'Keep.txt',
          starred: true,
          item: { id: 'fil_keep', kind: 'file', name: 'Keep.txt', path: 'Keep.txt', hidden: false, starred: true, size_bytes: 50 },
        },
      ]);
      await store.setValue('drive:cached:view:starred:visible', {
        items: [
          { id: 'fil_grandchild', parent_id: 'fld_sub', kind: 'file', name: 'Grandchild.pdf', path: 'Alpha/Sub/Grandchild.pdf', hidden: false, starred: true, size_bytes: 100 },
          { id: 'fil_keep', kind: 'file', name: 'Keep.txt', path: 'Keep.txt', hidden: false, starred: true, size_bytes: 50 },
        ],
        cachedAt: '2026-12-20T00:00:00Z',
      });

      // Deleting parent folder `fld_alpha` deletes nested grandchildren AND prunes Starred snapshot.
      await reconcileDriveBulkCacheForSyncChanges(store, [
        { seq: 10, pillar: 'drive', resource_type: 'item', resource_id: 'fld_alpha', op: 'delete' },
      ]);
      expect(await getCachedDriveItem(store, 'fld_alpha')).toBeNull();
      expect(await getCachedDriveItem(store, 'fil_grandchild')).toBeNull();
      expect(await getCachedDriveItem(store, 'fil_keep')).not.toBeNull();
      expect((await readCachedDriveViewListingFromDb(store, 'starred', false))?.map((i) => i.id)).toEqual(['fil_keep']);

      // Pre-tripped diskFullGuard stops cleanly without modifying or deleting cached rows.
      const trippedGuard = createDiskFullGuard();
      await trippedGuard.run(async () => {
        throw Object.assign(new Error('SQLITE_FULL: database or disk is full'), { errcode: 13 });
      });
      const apiStub = { GET: jest.fn() } as unknown as OutpostApiClient;
      const fullOutcome = await runDriveBackgroundPrefetch({
        apiClient: apiStub,
        cacheStore: store,
        capabilities: [MOBILE_CAPABILITIES.DRIVE_RECURSIVE_LIST],
        diskFullGuard: trippedGuard,
      });
      expect(fullOutcome.stoppedOnDiskFull).toBe(true);
      expect(apiStub.GET).not.toHaveBeenCalled();
      expect((await listCachedDriveChildren(store, { parentId: null })).map((r) => r.itemId)).toEqual(['fil_keep']);

      // Quiet inactive-tab registry coalesces Drive deltas when Drive is inactive and skips when active.
      const refreshSpy = jest.fn(async () => undefined);
      const inactiveReg = createInactiveTabInvalidationRegistry({
        pillars: {
          drive: {
            reconcile: async (change) => {
              const rt = change.resource_type.trim().toLowerCase();
              if (rt === 'storage' || rt === 'trash_item') {
                return false;
              }
              if (change.op === 'delete') {
                await reconcileDriveBulkCacheForSyncChanges(store, [change]);
              }
            },
            refresh: refreshSpy,
          },
        },
      });

      // Focused Drive tab skips quiet refresh.
      setTabFocused('drive', true);
      await invalidateQueriesForChanges(
        queryClient,
        [{ seq: 11, pillar: 'drive', resource_type: 'item', resource_id: 'fil_keep', op: 'upsert' }],
        inactiveReg.registry,
      );
      await inactiveReg.waitForIdle('drive');
      expect(refreshSpy).not.toHaveBeenCalled();

      // Inactive Drive tab ignores storage-only deltas and refreshes once for coalesced item deltas.
      setTabFocused('drive', false);
      await invalidateQueriesForChanges(
        queryClient,
        [{ seq: 12, pillar: 'drive', resource_type: 'storage', resource_id: 'ws_1', op: 'upsert' }],
        inactiveReg.registry,
      );
      await inactiveReg.waitForIdle('drive');
      expect(refreshSpy).not.toHaveBeenCalled();

      await invalidateQueriesForChanges(
        queryClient,
        [
          { seq: 13, pillar: 'drive', resource_type: 'item', resource_id: 'fil_a', op: 'upsert' },
          { seq: 14, pillar: 'drive', resource_type: 'item', resource_id: 'fil_b', op: 'upsert' },
        ],
        inactiveReg.registry,
      );
      await inactiveReg.waitForIdle('drive');
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      inactiveReg.dispose();
    } finally {
      queryClient.clear();
      await store.close();
    }
  });
});

describe('runPushNewMailPrefetch (#1333)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-push-mail-wake-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('resolves opaque reference, syncs Inbox list, and caches target message JSON, conversation JSON, and safe load_remote=false HTML without remote proxy URLs', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const persistedKeys: (readonly unknown[])[] = [];
    const seenRequests: { readonly route: string; readonly params?: unknown }[] = [];

    const apiClient = {
      GET: jest.fn(async (route: string, opts?: { params?: Record<string, unknown> }) => {
        seenRequests.push({ route, params: opts?.params });
        if (route === '/api/v1/push/notifications/{id}') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              type: 'mail',
              event_type: 'mail',
              id: 'msg_push_1',
              reference: 'prf_newmail_001',
              collapse_id: 'op_newmail_001',
              target_kind: 'mail_message',
              target_id: 'msg_push_1',
              title: 'Alice Chen',
              body: 'Updated itinerary',
              url: '/mail?message=msg_push_1',
              tag: 'outpost-mail-msg_push_1',
              resolved: false,
            },
          };
        }
        if (route === '/api/v1/mail/folders') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                {
                  id: 'fld_inbox',
                  account_id: 'acc_1',
                  role: 'inbox',
                  display_name: 'Inbox',
                  selectable: true,
                  unread_count: 1,
                  total_count: 1,
                },
              ],
            },
          };
        }
        if (route === '/api/v1/mail/conversations') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                {
                  id: 'thr_push_1',
                  account_id: 'acc_1',
                  latest_message_id: 'msg_push_1',
                  subject: 'Updated itinerary',
                  snippet: 'Flight leaves at 9am',
                  latest_at: '2026-12-23T10:15:00Z',
                  sort_at: '2026-12-23T10:15:00Z',
                  is_read: false,
                  is_flagged: false,
                  is_pinned: false,
                  has_attachments: false,
                  message_count: 1,
                  unread_count: 1,
                },
              ],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        if (route === '/api/v1/mail/messages/{id}') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id: 'msg_push_1',
              thread_id: 'thr_push_1',
              account_id: 'acc_1',
              folder_id: 'fld_inbox',
              subject: 'Updated itinerary',
              text_body: 'Flight leaves at 9am',
              received_at: '2026-12-23T10:15:00Z',
              is_read: false,
              is_flagged: false,
              has_html: true,
              etag: 'etag_msg_1',
            },
          };
        }
        if (route === '/api/v1/mail/messages/{id}/html') {
          const loadRemote = (opts?.params as { query?: { load_remote?: boolean } })?.query?.load_remote;
          expect(loadRemote).toBe(false);
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id: 'msg_push_1',
              html: '<!DOCTYPE html><html><head></head><body><p>Flight leaves at <strong>9am</strong>.</p></body></html>',
              content_security_policy: "default-src 'none'; img-src data:; script-src 'none'",
              remote_content_blocked: true,
              blocked_remote_count: 1,
              inline_images: [],
              remote_images_loaded: false,
              remote_image_count: 1,
              sender_address: 'alice@example.com',
              sender_always_loads: false,
            },
          };
        }
        if (route === '/api/v1/mail/conversations/{id}') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id: 'thr_push_1',
              account_id: 'acc_1',
              subject: 'Updated itinerary',
              messages: [
                {
                  id: 'msg_push_1',
                  thread_id: 'thr_push_1',
                  account_id: 'acc_1',
                  folder_id: 'fld_inbox',
                  subject: 'Updated itinerary',
                  snippet: 'Flight leaves at 9am',
                  received_at: '2026-12-23T10:15:00Z',
                  is_read: false,
                  is_flagged: false,
                  has_html: true,
                },
              ],
            },
          };
        }
        return { response: new Response(null, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    try {
      const result = await runPushNewMailPrefetch({
        reference: 'prf_newmail_001',
        apiClient,
        cacheStore: store,
        queryClient,
        instanceUrl: 'https://mail.example.test',
        onPersistQueryKey: async (key) => {
          persistedKeys.push(key);
        },
      });

      expect(result.status).toBe('completed');
      expect(result.resolvedMessageId).toBe('msg_push_1');
      expect(result.resolvedThreadId).toBe('thr_push_1');
      expect(result.inboxSynced).toBe(true);
      expect(result.messagesCached).toBeGreaterThanOrEqual(1);
      expect(result.conversationsCached).toBeGreaterThanOrEqual(1);
      expect(result.safeHtmlCached).toBe(1);
      expect(result.skippedUnsafeHtmlCount).toBe(0);

      // Verify reference resolution endpoint was called first.
      expect(seenRequests[0]).toEqual({
        route: '/api/v1/push/notifications/{id}',
        params: { path: { id: 'prf_newmail_001' }, query: { type: 'mail' } },
      });

      // Verify cache.db holds the Inbox list conversation, full message JSON, conversation JSON, and safe HTML.
      const cachedMsg = await getCachedMailMessage(store, 'msg_push_1');
      expect(cachedMsg?.detail).toMatchObject({ id: 'msg_push_1', text_body: 'Flight leaves at 9am' });
      const cachedConv = await getCachedMailConversation(store, 'thr_push_1');
      expect(cachedConv?.detail).toMatchObject({ id: 'thr_push_1', subject: 'Updated itinerary' });
      const cachedHtml = await getCachedMailSafeHtml(store, 'msg_push_1');
      expect(cachedHtml).not.toBeNull();
      expect(cachedHtml?.remoteImagesLoaded).toBe(false);
      expect(cachedHtml?.html).toContain('Flight leaves at');

      // Verify QueryClient + compact launch snapshots were updated.
      expect(queryClient.getQueryData(MAIL_QUERY_KEYS.message('msg_push_1'))).toMatchObject({
        id: 'msg_push_1',
      });
      expect(queryClient.getQueryData(MAIL_QUERY_KEYS.conversation('thr_push_1'))).toMatchObject({
        id: 'thr_push_1',
      });
      expect(persistedKeys).toContainEqual(
        MAIL_QUERY_KEYS.list(DEFAULT_INBOX_SELECTION_KEY, true, 'default'),
      );
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('never persists unsafe HTML carrying signed remote-image proxy URLs (ADR-0034) and defers when foreground becomes active', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache-unsafe.db'),
      driver: createNodeSqliteDriver(),
    });

    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/push/notifications/{id}') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              type: 'mail',
              event_type: 'mail',
              id: 'msg_proxy_1',
              target_kind: 'mail_message',
              target_id: 'msg_proxy_1',
              url: '/mail?message=msg_proxy_1',
              resolved: false,
            },
          };
        }
        if (route === '/api/v1/mail/folders') {
          return { response: new Response(null, { status: 200 }), data: { items: [] } };
        }
        if (route === '/api/v1/mail/conversations') {
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [], has_more: false, next_cursor: null },
          };
        }
        if (route === '/api/v1/mail/messages/{id}') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id: 'msg_proxy_1',
              thread_id: 'thr_proxy_1',
              account_id: 'acc_1',
              folder_id: 'fld_inbox',
              subject: 'Allowed sender newsletter',
              received_at: '2026-12-23T10:20:00Z',
              is_read: false,
              is_flagged: false,
              has_html: true,
            },
          };
        }
        if (route === '/api/v1/mail/messages/{id}/html') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id: 'msg_proxy_1',
              html: '<!DOCTYPE html><html><body><img src="/api/v1/mail/remote-image?sig=signed-url-never-cache"/></body></html>',
              content_security_policy: "default-src 'none'; img-src data: 'self'; script-src 'none'",
              remote_content_blocked: false,
              blocked_remote_count: 0,
              inline_images: [],
              remote_images_loaded: true,
              remote_image_count: 1,
              sender_address: 'news@example.com',
              sender_always_loads: true,
            },
          };
        }
        if (route === '/api/v1/mail/conversations/{id}') {
          return {
            response: new Response(null, { status: 200 }),
            data: { id: 'thr_proxy_1', account_id: 'acc_1', subject: 'Allowed sender newsletter', messages: [] },
          };
        }
        return { response: new Response(null, { status: 404 }) };
      }),
    } as unknown as OutpostApiClient;

    try {
      const unsafeResult = await runPushNewMailPrefetch({
        reference: 'prf_unsafe_html',
        apiClient,
        cacheStore: store,
        instanceUrl: 'https://mail.example.test',
      });
      expect(unsafeResult.status).toBe('completed');
      expect(unsafeResult.safeHtmlCached).toBe(0);
      expect(unsafeResult.skippedUnsafeHtmlCount).toBe(1);
      expect(await getCachedMailSafeHtml(store, 'msg_proxy_1')).toBeNull();

      // Immediate foreground deferral skips all network/DB calls.
      const fgApi = { GET: jest.fn() } as unknown as OutpostApiClient;
      const fgResult = await runPushNewMailPrefetch({
        reference: 'prf_fg_defer',
        apiClient: fgApi,
        cacheStore: store,
        isForeground: () => true,
      });
      expect(fgResult.status).toBe('deferred_foreground');
      expect(fgApi.GET).not.toHaveBeenCalled();

      // 404 push reference still syncs the Inbox list before returning not_found,
      // and never collapses a multi-page scrolled Inbox already loaded in QueryClient.
      const scrolledQueryClient = new QueryClient({
        defaultOptions: { queries: { retry: false, gcTime: Infinity } },
      });
      const inboxKey = MAIL_QUERY_KEYS.list(DEFAULT_INBOX_SELECTION_KEY, true, 'default');
      scrolledQueryClient.setQueryData(inboxKey, {
        pages: [
          { items: [], nextCursor: 'cur_2', hasMore: true, totalCount: 50 },
          { items: [], nextCursor: null, hasMore: false, totalCount: 25 },
        ],
        pageParams: [undefined, 'cur_2'],
      });
      const notFoundApi = {
        GET: jest.fn(async (route: string) => {
          if (route === '/api/v1/push/notifications/{id}') {
            return { response: new Response(null, { status: 404 }) };
          }
          if (route === '/api/v1/mail/folders') {
            return { response: new Response(null, { status: 200 }), data: { items: [] } };
          }
          if (route === '/api/v1/mail/conversations') {
            return {
              response: new Response(null, { status: 200 }),
              data: { items: [], has_more: false, next_cursor: null },
            };
          }
          return { response: new Response(null, { status: 404 }) };
        }),
      } as unknown as OutpostApiClient;

      try {
        const notFoundRes = await runPushNewMailPrefetch({
          reference: 'prf_expired_404',
          apiClient: notFoundApi,
          cacheStore: store,
          queryClient: scrolledQueryClient,
        });
        expect(notFoundRes.status).toBe('not_found');
        expect(notFoundRes.inboxSynced).toBe(true);
        // Multi-page scrolled Inbox stays intact (2 pages) instead of resetting to 1 page.
        const afterPages = scrolledQueryClient.getQueryData<{ readonly pages: readonly unknown[] }>(
          inboxKey,
        );
        expect(afterPages?.pages).toHaveLength(2);
      } finally {
        scrolledQueryClient.clear();
      }
    } finally {
      await store.close();
    }
  });
});

describe('Notes background & quiet inactive-tab prefetch (#1331)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-notes-bg-prefetch-'));
  });

  afterEach(async () => {
    resetTabFocusState();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('caches Notes folder tree, list page 1, tags, Scratchpad, and Markdown bodies even when unvisited, and stops cleanly on disk-full', async () => {
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const persistedKeys: unknown[][] = [];

    const apiClient = {
      GET: jest.fn(async (route: string) => {
        if (route === '/api/v1/notes/folders') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [{ id: 'fld_notes', name: 'Notes', path: 'Notes' }],
              note_counts: [{ folder_id: 'fld_notes', count: 1 }],
              pinned_count: 1,
            },
          };
        }
        if (route === '/api/v1/drive/items') {
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [], next_cursor: null },
          };
        }
        if (route === '/api/v1/notes') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                {
                  id: 'nte_bg_1',
                  title: 'Prefetched Note',
                  name: 'Prefetched Note.md',
                  path: 'Notes/Prefetched Note.md',
                  rel_path: 'Prefetched Note.md',
                  parent_id: 'fld_notes',
                  note_folder_id: 'fld_notes',
                  pinned: true,
                  modified_at: '2026-12-23T10:00:00Z',
                  preview_markdown: 'Body line',
                  size_bytes: 9,
                },
              ],
              has_more: false,
              next_cursor: null,
            },
          };
        }
        if (route === '/api/v1/notes/tags') {
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [{ path: 'work', count: 1 }] },
          };
        }
        if (route === '/api/v1/notes/scratchpad') {
          return {
            response: new Response(null, { status: 200 }),
            data: { content: 'Warm scratchpad', etag: '"sp1"', updated_at: '2026-12-23T10:00:00Z' },
          };
        }
        throw new Error(`Unexpected GET ${route}`);
      }),
      POST: jest.fn(async (route: string) => {
        if (route === '/api/v1/notes/batch') {
          return {
            response: new Response(null, { status: 200 }),
            data: {
              items: [
                {
                  id: 'nte_bg_1',
                  title: 'Prefetched Note',
                  name: 'Prefetched Note.md',
                  path: 'Notes/Prefetched Note.md',
                  rel_path: 'Prefetched Note.md',
                  parent_id: 'fld_notes',
                  note_folder_id: 'fld_notes',
                  in_note_folder: true,
                  pinned: true,
                  tags: ['work'],
                  headings: [],
                  content: 'Body line',
                  etag: '"nb1"',
                  modified_at: '2026-12-23T10:00:00Z',
                  size_bytes: 9,
                },
              ],
              missing_ids: [],
              truncated_ids: [],
            },
          };
        }
        throw new Error(`Unexpected POST ${route}`);
      }),
    } as unknown as OutpostApiClient;

    try {
      const runner = createNotesBackgroundPrefetchRunner({
        apiClient,
        cacheStore: store,
        queryClient,
        capabilities: [MOBILE_CAPABILITIES.NOTES_BATCH_CONTENT],
        onPersistQueryKey: async (key) => {
          persistedKeys.push([...key]);
        },
      });
      const outcome = await runner({
        budget: 'full',
        diskFullGuard: createDiskFullGuard(),
        nowMs: Date.parse('2026-12-23T10:00:00Z'),
      });
      expect(outcome.stoppedOnDiskFull).toBe(false);
      expect(outcome.failedSteps).toEqual([]);
      expect(outcome.foldersCount).toBe(1);
      expect(outcome.notesCount).toBe(1);
      expect(outcome.tagsCount).toBe(1);
      expect(outcome.scratchpadRefreshed).toBe(true);
      expect(outcome.hydratedNoteIds).toEqual(['nte_bg_1']);

      // Folders snapshot, Scratchpad cache, and offline note body all landed in cache.db.
      expect(await store.getValue('notes.folders_snapshot')).toMatchObject({
        items: [{ id: 'fld_notes', name: 'Notes', path: 'Notes' }],
      });
      expect(await store.getValue('notes.scratchpad.document')).toMatchObject({
        content: 'Warm scratchpad',
        etag: '"sp1"',
      });
      expect(persistedKeys.length).toBeGreaterThanOrEqual(4);

      // Short budget (iOS BGAppRefreshTask) still hydrates changed Note bodies (M4),
      // and never shrinks an already-loaded multi-page list in QueryClient (L6).
      const listKey = ['notes', 'list', 'all', 'modified', [], false] as const;
      queryClient.setQueryData(listKey, {
        pages: [{ items: [], has_more: true, next_cursor: 'c1' }, { items: [], has_more: false }],
        pageParams: [undefined, 'c1'],
      });
      const shortOutcome = await runner({
        budget: 'short',
        diskFullGuard: createDiskFullGuard(),
        nowMs: Date.parse('2026-12-23T10:05:00Z'),
      });
      expect(shortOutcome.stoppedOnDiskFull).toBe(false);
      expect(shortOutcome.failedSteps).toEqual([]);
      const cachedListAfterShort = queryClient.getQueryData<{ pages: unknown[] }>(listKey);
      expect(cachedListAfterShort?.pages).toHaveLength(2);

      // Pre-tripped diskFullGuard stops cleanly with zero network calls.
      const trippedGuard = createDiskFullGuard();
      await trippedGuard.run(async () => {
        throw Object.assign(new Error('SQLITE_FULL: database or disk is full'), { errcode: 13 });
      });
      const apiStub = { GET: jest.fn(), POST: jest.fn() } as unknown as OutpostApiClient;
      const diskFullRes = await runNotesBackgroundPrefetch({
        apiClient: apiStub,
        cacheStore: store,
        diskFullGuard: trippedGuard,
      });
      expect(diskFullRes.stoppedOnDiskFull).toBe(true);
      expect(apiStub.GET).not.toHaveBeenCalled();

      // Quiet inactive-tab invalidation skips when Notes is focused and runs once when inactive.
      const notesRefreshSpy = jest.fn(async () => undefined);
      const inactiveReg = createInactiveTabInvalidationRegistry({
        pillars: { notes: { refresh: notesRefreshSpy } },
      });
      setTabFocused('notes', true);
      await invalidateQueriesForChanges(
        queryClient,
        [{ seq: 20, pillar: 'notes', resource_type: 'note_metadata', resource_id: 'nte_bg_1', op: 'upsert' }],
        inactiveReg.registry,
      );
      await inactiveReg.waitForIdle('notes');
      expect(notesRefreshSpy).not.toHaveBeenCalled();

      setTabFocused('notes', false);
      await invalidateQueriesForChanges(
        queryClient,
        [
          { seq: 21, pillar: 'notes', resource_type: 'note_metadata', resource_id: 'nte_bg_1', op: 'upsert' },
          { seq: 22, pillar: 'notes', resource_type: 'scratchpad', resource_id: 'scratchpad', op: 'upsert' },
        ],
        inactiveReg.registry,
      );
      await inactiveReg.waitForIdle('notes');
      expect(notesRefreshSpy).toHaveBeenCalledTimes(1);
      inactiveReg.dispose();
    } finally {
      queryClient.clear();
      await store.close();
    }
  });
});
