import type { Query, QueryClient, QueryKey } from '@tanstack/react-query';

/**
 * Text-only read prefetch for the periodic background refresh (Spec #1132, #1158).
 *
 * It refreshes what the User sees first when they open the app, in each screen's
 * own query (same key, same data shape, saved to `cache.db` like any query):
 * - Mail: the default Inbox list (`unified:all_inboxes`), first page only.
 * - Calendar: loaded ranges that overlap today ±7 days.
 * - Tasks: the open-task lists (Today, Upcoming, All).
 * - Scratchpad: through its own session and `cache.db` copy (`refreshScratchpad`).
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
  return false;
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

/** Fetches fresh data for one target query, in the exact shape its screen stores. */
export type BackgroundPrefetchFetcher = (signal: AbortSignal | undefined) => Promise<unknown>;

export interface RunBackgroundReadPrefetchOptions {
  readonly queryClient: QueryClient;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  /**
   * Fetch code for a target query by key. Used for screens restored from
   * `cache.db` that have not been opened in this run (no fetch function yet), and
   * for the Inbox, so its single fresh first page replaces the list only once it
   * has arrived.
   */
  readonly fetcherFor?: (queryKey: QueryKey) => BackgroundPrefetchFetcher | null;
  /** Called after each target is refreshed, e.g. to save it to `cache.db` headless. */
  readonly onRefreshed?: (queryKey: QueryKey) => Promise<void>;
  /** Re-reads the Scratchpad (it keeps its own `cache.db` copy, outside the query cache). */
  readonly refreshScratchpad?: (signal: AbortSignal | undefined) => Promise<void>;
  /** Waits for changed Note text queued by the delta catch-up (500 MiB cap). */
  readonly waitForNotesText?: () => Promise<void>;
}

export interface BackgroundReadPrefetchResult {
  readonly refreshedKeys: readonly QueryKey[];
  /** Targets whose fetch failed; the rest still refreshed. `['scratchpad']` for the Scratchpad. */
  readonly failedKeys: readonly QueryKey[];
}

export async function runBackgroundReadPrefetch(
  options: RunBackgroundReadPrefetchOptions,
): Promise<BackgroundReadPrefetchResult> {
  const nowMs = (options.now ?? Date.now)();
  const { queryClient, signal } = options;

  const targets = queryClient
    .getQueryCache()
    .findAll({ predicate: (query: Query) => isBackgroundPrefetchTarget(query.queryKey, nowMs) });

  const refreshedKeys: QueryKey[] = [];
  const failedKeys: QueryKey[] = [];
  for (const query of targets) {
    if (signal?.aborted) {
      break;
    }
    const fetcher = options.fetcherFor?.(query.queryKey) ?? null;
    const hasScreenFetch = query.options.queryFn !== undefined;
    const infinite = isInfiniteData(query.state.data);
    try {
      if (fetcher && (infinite || !hasScreenFetch)) {
        const data = await fetcher(signal);
        if (signal?.aborted) {
          break;
        }
        queryClient.setQueryData(query.queryKey, data);
      } else if (hasScreenFetch && !infinite) {
        // The screen's own fetch, with everything it passes (names for search, etc.).
        await queryClient.refetchQueries(
          { queryKey: query.queryKey, exact: true, type: 'all' },
          { throwOnError: true },
        );
      } else {
        // A restored list we have no fetch code for: leave it as it is.
        continue;
      }
      refreshedKeys.push(query.queryKey);
      await options.onRefreshed?.(query.queryKey);
    } catch {
      if (signal?.aborted) {
        break;
      }
      failedKeys.push(query.queryKey);
    }
  }

  if (!signal?.aborted && options.refreshScratchpad) {
    try {
      await options.refreshScratchpad(signal);
    } catch {
      failedKeys.push(['scratchpad']);
    }
  }
  if (!signal?.aborted && options.waitForNotesText) {
    await options.waitForNotesText();
  }
  return { refreshedKeys, failedKeys };
}
