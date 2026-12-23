import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import {
  createDiskFullGuard,
  getCachedMailConversation,
  getCachedMailMessage,
  getCachedMailSafeHtml,
  listCachedMailConversations,
  openCacheDatabase,
  upsertCachedMailConversations,
  upsertCachedMailMessages,
} from '../storage';
import { createNodeSqliteDriver } from '../storage/node-sqlite-adapter';
import { MAIL_QUERY_KEYS } from '../screens/email/mail-queries';
import { DEFAULT_INBOX_SELECTION_KEY } from './background-prefetch';
import {
  createBackgroundPrefetchFetchers,
  createMailBackgroundPrefetchRunner,
} from './background-prefetch-fetchers';
import {
  DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS,
  MOBILE_MAIL_PREFETCH_MAX_DAYS,
  resolveMobileMailPrefetchCutoffMs,
  resolveMobileMailPrefetchWindowDays,
} from './mail-background-prefetch';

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
