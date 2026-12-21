import type { Query, QueryClient, QueryKey } from '@tanstack/react-query';

/**
 * Text-only read prefetch for the periodic background refresh (Spec #1132, #1158).
 *
 * It refreshes what the User sees first when they open the app, using each
 * screen's own query (same key, same fetch code, same `cache.db` persistence):
 * - Mail: the default Inbox list (`unified:all_inboxes`), first page only.
 * - Calendar: loaded ranges that overlap today ±7 days.
 * - Tasks: the open-task lists (Today, Upcoming, All).
 * - Scratchpad: its query, when one is loaded.
 * Changed Note text arrives separately through the offline Notes hydrator
 * (500 MiB cap), which the caller waits on. Attachments, images and HTML bodies
 * are never fetched here.
 */

export const BACKGROUND_PREFETCH_DAYS = 7;
export const DEFAULT_INBOX_SELECTION_KEY = 'unified:all_inboxes';
const OPEN_TASK_VIEWS: ReadonlySet<string> = new Set(['today', 'upcoming', 'all']);
const DAY_MS = 24 * 60 * 60 * 1000;

function overlapsWindow(start: unknown, end: unknown, nowMs: number): boolean {
  if (typeof start !== 'string' || typeof end !== 'string') {
    return false;
  }
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return false;
  }
  const windowStart = nowMs - BACKGROUND_PREFETCH_DAYS * DAY_MS;
  const windowEnd = nowMs + (BACKGROUND_PREFETCH_DAYS + 1) * DAY_MS;
  return startMs < windowEnd && endMs > windowStart;
}

/** `true` when a query key is one of the text-only background prefetch targets. */
export function isBackgroundPrefetchTarget(queryKey: QueryKey, nowMs: number): boolean {
  const [root, kind, a, b] = queryKey as readonly unknown[];
  if (root === 'mail') {
    return kind === 'list' && a === DEFAULT_INBOX_SELECTION_KEY;
  }
  if (root === 'calendar') {
    return kind === 'occurrences' && overlapsWindow(a, b, nowMs);
  }
  if (root === 'tasks') {
    return kind === 'list' && typeof a === 'string' && OPEN_TASK_VIEWS.has(a);
  }
  return root === 'scratchpad';
}

interface InfiniteLike {
  readonly pages: readonly unknown[];
  readonly pageParams: readonly unknown[];
}

function isInfiniteData(data: unknown): data is InfiniteLike {
  return (
    data !== null &&
    typeof data === 'object' &&
    Array.isArray((data as InfiniteLike).pages) &&
    Array.isArray((data as InfiniteLike).pageParams)
  );
}

export interface RunBackgroundReadPrefetchOptions {
  readonly queryClient: QueryClient;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  /** Waits for changed Note text queued by the delta catch-up (500 MiB cap). */
  readonly waitForNotesText?: () => Promise<void>;
}

export interface BackgroundReadPrefetchResult {
  readonly refreshedKeys: readonly QueryKey[];
}

export async function runBackgroundReadPrefetch(
  options: RunBackgroundReadPrefetchOptions,
): Promise<BackgroundReadPrefetchResult> {
  const nowMs = (options.now ?? Date.now)();
  const { queryClient, signal } = options;

  // Only queries a screen has wired up carry their fetch function; a snapshot
  // restored from cache.db without one is left alone rather than put into error.
  const targets = queryClient
    .getQueryCache()
    .findAll({
      predicate: (query: Query) =>
        query.options.queryFn !== undefined && isBackgroundPrefetchTarget(query.queryKey, nowMs),
    });

  const refreshedKeys: QueryKey[] = [];
  for (const query of targets) {
    if (signal?.aborted) {
      break;
    }
    const data = query.state.data;
    if (isInfiniteData(data) && data.pages.length > 1) {
      // First page only: drop the rest so the refetch fetches one page.
      queryClient.setQueryData(query.queryKey, {
        pages: data.pages.slice(0, 1),
        pageParams: data.pageParams.slice(0, 1),
      });
    }
    await queryClient.refetchQueries({ queryKey: query.queryKey, exact: true, type: 'all' });
    refreshedKeys.push(query.queryKey);
  }

  if (!signal?.aborted && options.waitForNotesText) {
    await options.waitForNotesText();
  }
  return { refreshedKeys };
}
