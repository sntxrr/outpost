import type { OutpostApiClient } from '@outpost/api-client';

import { DEFAULT_INBOX_SELECTION_KEY } from './background-prefetch';
import { createBackgroundPrefetchFetchers } from './background-prefetch-fetchers';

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
