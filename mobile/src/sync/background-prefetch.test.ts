import { QueryClient } from '@tanstack/react-query';

import { createDiskFullGuard } from '../storage/bulk-cache';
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
    // The Scratchpad has no query; it refreshes through its own session.
    [['scratchpad'], false],
    [['drive', 'list', 'root'], false],
  ])('%j -> %s', (key, expected) => {
    expect(isBackgroundPrefetchTarget(key, NOW)).toBe(expected);
  });
});

describe('runBackgroundReadPrefetch', () => {
  it('refreshes text targets (restored ones through fetch code), Inbox as one fresh page, then Scratchpad and Note text', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const calls: string[] = [];
    const inboxKey = ['mail', 'list', DEFAULT_INBOX_SELECTION_KEY, 'grouped', 'newest'];
    const calendarKey = ['calendar', 'occurrences', '2026-12-14', '2026-12-21', 'UTC'];
    try {
      // The User scrolled the Inbox to a second page.
      queryClient.setQueryData(inboxKey, {
        pages: [{ id: 'p0' }, { id: 'p1' }],
        pageParams: [undefined, 'p1'],
      });
      await queryClient.fetchQuery({
        queryKey: ['tasks', 'list', 'today', 'UTC'],
        queryFn: async () => {
          calls.push('tasks:screen');
          return ['fresh task'];
        },
      });
      await queryClient.fetchQuery({
        queryKey: ['drive', 'list', 'root'],
        queryFn: async () => {
          calls.push('drive');
          return [];
        },
      });
      // Restored from cache.db at launch: no screen has opened it in this run.
      queryClient.setQueryData(calendarKey, { items: ['old event'], incomplete: false });
      calls.length = 0;

      const order: string[] = [];
      const saved: unknown[] = [];
      const result = await runBackgroundReadPrefetch({
        queryClient,
        now: () => NOW,
        fetcherFor: (key) => {
          if (key[0] === 'mail') {
            return async () => {
              calls.push('inbox:fetcher');
              return { pages: [{ id: 'fresh' }], pageParams: [undefined] };
            };
          }
          if (key[0] === 'calendar') {
            return async () => {
              calls.push('calendar:fetcher');
              return { items: ['fresh event'], incomplete: false };
            };
          }
          if (key[0] === 'tasks') {
            return async () => {
              calls.push('tasks:fetcher');
              return [];
            };
          }
          return null;
        },
        onRefreshed: async (key) => {
          saved.push(key);
        },
        refreshScratchpad: async () => {
          order.push('scratchpad');
        },
        waitForNotesText: async () => {
          order.push('notes');
        },
      });

      // A screen that is wired up keeps using its own fetch; restored ones use the fetch code.
      expect(calls.sort()).toEqual(['calendar:fetcher', 'inbox:fetcher', 'tasks:screen']);
      expect(result.failedKeys).toEqual([]);
      expect(saved).toHaveLength(3);
      expect(queryClient.getQueryData(inboxKey)).toEqual({ pages: [{ id: 'fresh' }], pageParams: [undefined] });
      expect(queryClient.getQueryData(calendarKey)).toEqual({ items: ['fresh event'], incomplete: false });
      expect(queryClient.getQueryData(['tasks', 'list', 'today', 'UTC'])).toEqual(['fresh task']);
      expect(order).toEqual(['scratchpad', 'notes']);
    } finally {
      queryClient.clear();
    }
  });

  it('keeps every Inbox page when the fresh first page fails, reports it, and still refreshes the rest', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const inboxKey = ['mail', 'list', DEFAULT_INBOX_SELECTION_KEY, 'flat', 'default'];
    const tasksKey = ['tasks', 'list', 'upcoming', 'UTC'];
    const scrolled = { pages: [{ id: 'p0' }, { id: 'p1' }], pageParams: [undefined, 'p1'] };
    try {
      queryClient.setQueryData(inboxKey, scrolled);
      queryClient.setQueryData(tasksKey, ['old']);
      const result = await runBackgroundReadPrefetch({
        queryClient,
        now: () => NOW,
        fetcherFor: (key) =>
          key[0] === 'mail'
            ? async () => {
                throw new Error('503');
              }
            : async () => ['new'],
        refreshScratchpad: async () => {
          throw new Error('offline');
        },
      });

      expect(queryClient.getQueryData(inboxKey)).toEqual(scrolled);
      expect(queryClient.getQueryData(tasksKey)).toEqual(['new']);
      expect(result.failedKeys).toEqual([inboxKey, ['scratchpad']]);
      expect(result.refreshedKeys).toEqual([tasksKey]);
    } finally {
      queryClient.clear();
    }
  });

  it('reports a failing screen fetch instead of calling it refreshed', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    let fail = false;
    const key = ['tasks', 'list', 'all', 'UTC'];
    try {
      await queryClient.fetchQuery({
        queryKey: key,
        queryFn: async () => {
          if (fail) throw new Error('500');
          return ['kept'];
        },
      });
      fail = true;
      const result = await runBackgroundReadPrefetch({ queryClient, now: () => NOW });
      expect(result.failedKeys).toEqual([key]);
      expect(queryClient.getQueryData(key)).toEqual(['kept']);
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

  it('runs lightweight non-Mail targets before prefetchMail (even when Mail was never visited) and stops cleanly on disk-full', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const order: string[] = [];
    const observedBudgets: string[] = [];
    try {
      // Unvisited Mail tab: QueryClient has zero mail queries, only a tasks query.
      queryClient.setQueryData(['tasks', 'list', 'today', 'UTC'], ['old']);

      const shortResult = await runBackgroundReadPrefetch({
        queryClient,
        now: () => NOW,
        budget: 'short',
        prefetchMail: async ({ budget }) => {
          order.push('mail');
          observedBudgets.push(budget);
          return { stoppedOnDiskFull: false };
        },
        fetcherFor: () => async () => {
          order.push('tasks');
          return ['fresh'];
        },
        refreshScratchpad: async () => {
          order.push('scratchpad');
        },
      });
      expect(order).toEqual(['tasks', 'scratchpad', 'mail']);
      expect(observedBudgets).toEqual(['short']);
      expect(shortResult.stoppedOnDiskFull).toBe(false);
      expect(shortResult.failedKeys).toEqual([]);

      // Disk-full tripped on a cache save halts remaining steps (including prefetchMail) cleanly without failing.
      const mailSpy = jest.fn(async () => ({ stoppedOnDiskFull: false }));
      const scratchpadSpy = jest.fn(async () => undefined);
      const notesSpy = jest.fn(async () => undefined);
      const diskFullGuard = createDiskFullGuard();

      const fullResult = await runBackgroundReadPrefetch({
        queryClient,
        now: () => NOW,
        budget: 'full',
        diskFullGuard,
        fetcherFor: () => async () => ['fresh'],
        onRefreshed: async () => {
          throw Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
            code: 'SQLITE_FULL',
          });
        },
        prefetchMail: mailSpy,
        refreshScratchpad: scratchpadSpy,
        waitForNotesText: notesSpy,
      });

      expect(fullResult.stoppedOnDiskFull).toBe(true);
      expect(fullResult.failedKeys).toEqual([]);
      expect(mailSpy).not.toHaveBeenCalled();
      expect(scratchpadSpy).not.toHaveBeenCalled();
      expect(notesSpy).not.toHaveBeenCalled();
    } finally {
      queryClient.clear();
    }
  });

  it('runs Calendar, Contacts, and Tasks prefetchers before Mail even on an empty unvisited QueryClient and halts on disk-full (#1326)', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const order: string[] = [];
    const legacyFetcher = jest.fn(() => async () => []);

    try {
      // Seed visited legacy calendar/tasks keys to confirm they are not double-fetched
      // when dedicated pillar prefetchers are configured.
      queryClient.setQueryData(['calendar', 'occurrences', '2026-12-14', '2026-12-21', 'UTC'], {
        items: [],
        incomplete: false,
      });
      queryClient.setQueryData(['tasks', 'list', 'today', 'UTC'], []);

      const okRes = await runBackgroundReadPrefetch({
        queryClient,
        now: () => NOW,
        budget: 'full',
        fetcherFor: legacyFetcher,
        prefetchCalendar: async () => {
          order.push('calendar');
          return { stoppedOnDiskFull: false };
        },
        prefetchContacts: async () => {
          order.push('contacts');
          return { stoppedOnDiskFull: false };
        },
        prefetchTasks: async () => {
          order.push('tasks');
          return { stoppedOnDiskFull: false };
        },
        prefetchDrive: async () => {
          order.push('drive');
          return { stoppedOnDiskFull: false };
        },
        prefetchNotes: async () => {
          order.push('notes');
          return { stoppedOnDiskFull: false };
        },
        refreshScratchpad: async () => {
          order.push('scratchpad');
        },
        prefetchMail: async () => {
          order.push('mail');
          return { stoppedOnDiskFull: false };
        },
      });

      expect(order).toEqual(['calendar', 'contacts', 'tasks', 'drive', 'notes', 'scratchpad', 'mail']);
      expect(legacyFetcher).not.toHaveBeenCalled();
      expect(okRes.stoppedOnDiskFull).toBe(false);
      expect(okRes.failedKeys).toEqual([]);
      expect(okRes.refreshedKeys).toEqual([
        ['calendar'],
        ['contacts'],
        ['tasks'],
        ['drive'],
        ['notes'],
        ['mail'],
      ]);

      // Disk-full triggered during Calendar immediately halts Contacts, Tasks, Drive, Scratchpad, and Mail.
      const contactsSpy = jest.fn(async () => ({ stoppedOnDiskFull: false }));
      const tasksSpy = jest.fn(async () => ({ stoppedOnDiskFull: false }));
      const driveSpy = jest.fn(async () => ({ stoppedOnDiskFull: false }));
      const mailSpy = jest.fn(async () => ({ stoppedOnDiskFull: false }));
      const fullRes = await runBackgroundReadPrefetch({
        queryClient,
        now: () => NOW,
        budget: 'full',
        prefetchCalendar: async () => ({ stoppedOnDiskFull: true }),
        prefetchContacts: contactsSpy,
        prefetchTasks: tasksSpy,
        prefetchDrive: driveSpy,
        prefetchMail: mailSpy,
      });
      expect(fullRes.stoppedOnDiskFull).toBe(true);
      expect(fullRes.failedKeys).toEqual([]);
      expect(contactsSpy).not.toHaveBeenCalled();
      expect(tasksSpy).not.toHaveBeenCalled();
      expect(driveSpy).not.toHaveBeenCalled();
      expect(mailSpy).not.toHaveBeenCalled();
    } finally {
      queryClient.clear();
    }
  });
});
