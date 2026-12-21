import { QueryClient } from '@tanstack/react-query';

import {
  DEFAULT_INBOX_SELECTION_KEY,
  isBackgroundPrefetchTarget,
  runBackgroundReadPrefetch,
} from './background-prefetch';

const NOW = Date.parse('2026-12-20T12:00:00.000Z');

describe('isBackgroundPrefetchTarget', () => {
  it.each([
    [['mail', 'list', DEFAULT_INBOX_SELECTION_KEY, 'grouped', 'newest'], true],
    [['mail', 'list', 'folder:fld_archive', 'grouped', 'newest'], false],
    [['mail', 'message-html', 'msg_1', 'blocked'], false],
    [['calendar', 'occurrences', '2026-12-14T00:00:00Z', '2026-12-21T00:00:00Z', 'UTC'], true],
    [['calendar', 'occurrences', '2026-12-26T00:00:00Z', '2027-01-02T00:00:00Z', 'UTC'], true],
    [['calendar', 'occurrences', '2027-02-01T00:00:00Z', '2027-02-08T00:00:00Z', 'UTC'], false],
    [['calendar', 'event', 'evt_1', ''], false],
    [['tasks', 'list', 'today', 'UTC'], true],
    [['tasks', 'paged', 'archive', 'UTC', 50], false],
    [['scratchpad'], true],
    [['drive', 'list', 'root'], false],
  ])('%j -> %s', (key, expected) => {
    expect(isBackgroundPrefetchTarget(key, NOW)).toBe(expected);
  });
});

describe('runBackgroundReadPrefetch', () => {
  it('refetches only text targets, Inbox as a single first page, and then waits for Note text', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const calls: string[] = [];
    const inboxKey = ['mail', 'list', DEFAULT_INBOX_SELECTION_KEY, 'grouped', 'newest'];
    try {
      await queryClient.fetchInfiniteQuery({
        queryKey: inboxKey,
        initialPageParam: 'p0',
        getNextPageParam: (last: { next: string | null }) => last.next ?? undefined,
        queryFn: async ({ pageParam }) => {
          calls.push(`inbox:${String(pageParam)}`);
          return { id: pageParam, next: pageParam === 'p0' ? 'p1' : null };
        },
      });
      // The User scrolled to a second page.
      queryClient.setQueryData(inboxKey, {
        pages: [
          { id: 'p0', next: 'p1' },
          { id: 'p1', next: null },
        ],
        pageParams: ['p0', 'p1'],
      });
      await queryClient.fetchQuery({
        queryKey: ['tasks', 'list', 'today', 'UTC'],
        queryFn: async () => {
          calls.push('tasks');
          return [];
        },
      });
      await queryClient.fetchQuery({
        queryKey: ['drive', 'list', 'root'],
        queryFn: async () => {
          calls.push('drive');
          return [];
        },
      });
      // A snapshot restored from cache.db has no fetch function yet and is skipped.
      queryClient.setQueryData(['calendar', 'occurrences', '2026-12-14T00:00:00Z', '2026-12-21T00:00:00Z', 'UTC'], []);
      calls.length = 0;

      const order: string[] = [];
      const result = await runBackgroundReadPrefetch({
        queryClient,
        now: () => NOW,
        waitForNotesText: async () => {
          order.push(`notes-after:${calls.length}`);
        },
      });

      expect(calls.sort()).toEqual(['inbox:p0', 'tasks']);
      expect(result.refreshedKeys).toHaveLength(2);
      const inbox = queryClient.getQueryData<{ pages: unknown[]; pageParams: unknown[] }>(inboxKey);
      expect(inbox?.pages).toHaveLength(1);
      expect(inbox?.pageParams).toEqual(['p0']);
      expect(order).toEqual(['notes-after:2']);
    } finally {
      queryClient.clear();
    }
  });

  it('fetches nothing once the OS has ended the task', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const controller = new AbortController();
    const calls: string[] = [];
    try {
      for (const view of ['today', 'upcoming']) {
        await queryClient.fetchQuery({
          queryKey: ['tasks', 'list', view, 'UTC'],
          queryFn: async () => {
            calls.push(view);
            controller.abort();
            return [];
          },
        });
      }
      calls.length = 0;
      const notesWaited = jest.fn(async () => undefined);
      await runBackgroundReadPrefetch({
        queryClient,
        signal: controller.signal,
        now: () => NOW,
        waitForNotesText: notesWaited,
      });
      expect(calls).toEqual([]);
      expect(notesWaited).not.toHaveBeenCalled();
    } finally {
      queryClient.clear();
    }
  });
});
