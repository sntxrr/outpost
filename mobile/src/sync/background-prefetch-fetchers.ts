import type { OutpostApiClient } from '@outpost/api-client';
import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';

import { fetchCalendarOccurrencesRange } from '../screens/calendar/calendar-queries';
import {
  fetchMailListPage,
  type MailListPageResult,
  type MailListSort,
} from '../screens/email/mail-queries';
import { fetchTasksForView } from '../screens/tasks/tasks-queries';
import type { CacheStore } from '../storage/cache-db';

import {
  DEFAULT_INBOX_SELECTION_KEY,
  type BackgroundPrefetchFetcher,
  type PrefetchMailContext,
} from './background-prefetch';
import {
  runMailBackgroundPrefetch,
  type MailBackgroundPrefetchResult,
} from './mail-background-prefetch';

/**
 * Fetch code for each background prefetch target, matched by query key, calling
 * the same fetch functions the screens use so the data lands in the shape they
 * read. Kept apart from `background-prefetch.ts` so the runner stays free of
 * screen imports.
 */
export interface BackgroundPrefetchFetcherDeps {
  readonly apiClient: OutpostApiClient;
  readonly cacheStore?: CacheStore | null;
  readonly queryClient?: QueryClient;
}

const MAIL_SORTS: ReadonlySet<string> = new Set<MailListSort>(['default', 'newest']);
const TASK_VIEWS: ReadonlySet<string> = new Set(['all', 'today', 'upcoming']);

export function createBackgroundPrefetchFetchers(
  deps: BackgroundPrefetchFetcherDeps,
): (queryKey: QueryKey) => BackgroundPrefetchFetcher | null {
  const { apiClient, cacheStore, queryClient } = deps;
  return (queryKey) => {
    const [root, kind, a, b, c, ...rest] = queryKey as readonly unknown[];

    if (root === 'mail' && kind === 'list' && a === DEFAULT_INBOX_SELECTION_KEY) {
      if ((b !== 'grouped' && b !== 'flat') || typeof c !== 'string' || !MAIL_SORTS.has(c)) {
        return null;
      }
      const grouping = b === 'grouped';
      const sort = c as MailListSort;
      return async (signal) => {
        const page = await fetchMailListPage(apiClient, {
          selection: { kind: 'unified', id: 'all_inboxes' },
          grouping,
          sort,
          signal,
          cacheStore,
          queryClient,
        });
        const data: InfiniteData<MailListPageResult, string | undefined> = {
          pages: [page],
          pageParams: [undefined],
        };
        return data;
      };
    }

    if (root === 'calendar' && kind === 'occurrences') {
      if (typeof a !== 'string' || typeof b !== 'string' || typeof c !== 'string') {
        return null;
      }
      return (signal) =>
        fetchCalendarOccurrencesRange(apiClient, { start: a, end: b, timezone: c, signal, cacheStore });
    }

    if (root === 'tasks' && kind === 'list') {
      if (typeof a !== 'string' || !TASK_VIEWS.has(a) || typeof b !== 'string') {
        return null;
      }
      const tags = [c, ...rest].filter((tag): tag is string => typeof tag === 'string');
      const view = a as 'all' | 'today' | 'upcoming';
      return (signal) => fetchTasksForView(apiClient, { view, timezone: b, tags, signal, cacheStore });
    }

    return null;
  };
}

export interface CreateMailBackgroundPrefetchRunnerDeps {
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  readonly queryClient?: QueryClient;
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: () =>
    | Promise<string | null | undefined>
    | string
    | null
    | undefined;
  readonly fetchImpl?: typeof fetch;
  readonly protocolRevision?: number;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
}

/**
 * Builds the `prefetchMail` runner passed to `runBackgroundReadPrefetch`,
 * keeping screen/mail imports isolated from `background-prefetch.ts`.
 */
export function createMailBackgroundPrefetchRunner(
  deps: CreateMailBackgroundPrefetchRunnerDeps,
): (ctx: PrefetchMailContext) => Promise<MailBackgroundPrefetchResult> {
  return (ctx) =>
    runMailBackgroundPrefetch({
      apiClient: deps.apiClient,
      cacheStore: deps.cacheStore,
      queryClient: deps.queryClient,
      instanceUrl: deps.instanceUrl,
      getAccessToken: deps.getAccessToken,
      fetchImpl: deps.fetchImpl,
      protocolRevision: deps.protocolRevision,
      budget: ctx.budget,
      signal: ctx.signal,
      now: () => ctx.nowMs,
      diskFullGuard: ctx.diskFullGuard,
      onPersistQueryKey: deps.onPersistQueryKey,
    });
}
