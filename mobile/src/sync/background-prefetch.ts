import type { Query, QueryClient, QueryKey } from '@tanstack/react-query';

import {
  createDiskFullGuard,
  isDiskFullError,
  type DiskFullGuard,
} from '../storage/bulk-cache';

/**
 * Background read prefetch runner (Spec #1132, #1158, #1276, #1322, #1326).
 *
 * Refreshes cached data across mobile Apps during OS background wakeups:
 * - Calendar: delegates to `prefetchCalendar` (calendars list + ±1 year occurrences
 *   into indexed `calendar_cached_occurrences` / `cache_values`, even when unvisited).
 * - Contacts: delegates to `prefetchContacts` (`Address Book`s, `Contact Group`s,
 *   and contact list metadata into `contacts_cached_items` / `cache_values`, even when unvisited).
 * - Tasks: delegates to `prefetchTasks` (`Stage`s, Today, Upcoming, All Tasks
 *   `view=board`, and Archive page 1 into `cache_values` + FTS5, even when unvisited).
 * - Drive: delegates to `prefetchDrive` (full folder tree metadata via `recursive=true`
 *   when `drive_recursive_list` is advertised or capped-concurrency BFS fallback, plus
 *   separate Recent & Starred queries into `drive_cached_items` / `cache_values`, never
 *   downloading file bytes beyond `Available Offline`).
 * - Scratchpad: through its own session and `cache.db` copy (`refreshScratchpad`).
 * - Notes: changed Note text arrives through the offline Notes hydrator (500 MiB cap).
 * - Mail: delegates to `prefetchMail` last so multi-month Mail backfill never starves
 *   other Apps when the OS ends the background wakeup.
 *
 * Stops cleanly on disk-full errors without crashing or breaking the app.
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

export type BackgroundPrefetchBudget = 'short' | 'full';

export interface PrefetchPillarContext {
  readonly signal?: AbortSignal;
  readonly budget: BackgroundPrefetchBudget;
  readonly diskFullGuard: DiskFullGuard;
  readonly nowMs: number;
}

export interface PrefetchPillarOutcome {
  readonly stoppedOnDiskFull?: boolean;
  readonly failedSteps?: readonly string[];
}

export type PrefetchMailContext = PrefetchPillarContext;
export type PrefetchMailOutcome = PrefetchPillarOutcome;

export interface RunBackgroundReadPrefetchOptions {
  readonly queryClient: QueryClient;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly budget?: BackgroundPrefetchBudget;
  readonly diskFullGuard?: DiskFullGuard;
  /**
   * Calendar background prefetch (calendars list + ±1y occurrences in `cache.db`),
   * running even when the Calendar tab was never visited (#1326).
   */
  readonly prefetchCalendar?: (
    ctx: PrefetchPillarContext,
  ) => Promise<PrefetchPillarOutcome | void>;
  /**
   * Contacts background prefetch (`Address Book`s, `Contact Group`s, and contact
   * list metadata in `cache.db`), running even when Contacts was never visited (#1326).
   */
  readonly prefetchContacts?: (
    ctx: PrefetchPillarContext,
  ) => Promise<PrefetchPillarOutcome | void>;
  /**
   * Tasks background prefetch (`Stage`s, Today, Upcoming, All Tasks `view=board`,
   * and archived Tasks `view=archive` page 1), running even when Tasks was never visited (#1326).
   */
  readonly prefetchTasks?: (
    ctx: PrefetchPillarContext,
  ) => Promise<PrefetchPillarOutcome | void>;
  /**
   * Drive full-tree metadata background prefetch (`drive_recursive_list` + delta replay
   * or capped-concurrency BFS fallback, plus Recent & Starred), running even when Drive
   * was never visited (#1327). Never downloads file bytes beyond `Available Offline`.
   */
  readonly prefetchDrive?: (
    ctx: PrefetchPillarContext,
  ) => Promise<PrefetchPillarOutcome | void>;
  /**
   * Notes background prefetch (folder tree, Notes list page 1, tags, `Scratchpad`,
   * and offline Markdown bodies up to the 500 MiB least-recently-opened cap),
   * running even when Notes was never visited (#1331).
   */
  readonly prefetchNotes?: (
    ctx: PrefetchPillarContext,
  ) => Promise<PrefetchPillarOutcome | void>;
  /**
   * All-account Mail background prefetch (folders, counts, newest Inbox, and
   * up to 1-year JSON + `load_remote=false` safe HTML in `cache.db`), running
   * even when the Mail tab was never visited in this session (#1322).
   */
  readonly prefetchMail?: (
    ctx: PrefetchMailContext,
  ) => Promise<PrefetchMailOutcome | void>;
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
  /** `true` when prefetch halted early because the device ran out of storage (`SQLITE_FULL` / `ENOSPC`). */
  readonly stoppedOnDiskFull: boolean;
}

export async function runBackgroundReadPrefetch(
  options: RunBackgroundReadPrefetchOptions,
): Promise<BackgroundReadPrefetchResult> {
  const nowMs = (options.now ?? Date.now)();
  const budget: BackgroundPrefetchBudget = options.budget ?? 'full';
  const diskFullGuard: DiskFullGuard = options.diskFullGuard ?? createDiskFullGuard();
  const { queryClient, signal } = options;

  const refreshedKeys: QueryKey[] = [];
  const failedKeys: QueryKey[] = [];
  let stoppedOnDiskFull = diskFullGuard.isDiskFull();

  if (signal?.aborted || stoppedOnDiskFull) {
    return { refreshedKeys, failedKeys, stoppedOnDiskFull };
  }

  // Run fast non-Mail targets (Calendar, Contacts, Tasks, Scratchpad, Notes text)
  // BEFORE multi-month Mail backfill so a long Mail backfill can never starve
  // other Apps when the OS ends the background wakeup.
  const targets = queryClient
    .getQueryCache()
    .findAll({
      predicate: (query: Query) => {
        if (options.prefetchMail && query.queryKey[0] === 'mail') {
          return false;
        }
        if (options.prefetchCalendar && query.queryKey[0] === 'calendar') {
          return false;
        }
        if (options.prefetchTasks && query.queryKey[0] === 'tasks') {
          return false;
        }
        if (options.prefetchDrive && query.queryKey[0] === 'drive') {
          return false;
        }
        return isBackgroundPrefetchTarget(query.queryKey, nowMs);
      },
    });

  for (const query of targets) {
    if (signal?.aborted || stoppedOnDiskFull || diskFullGuard.isDiskFull()) {
      stoppedOnDiskFull = stoppedOnDiskFull || diskFullGuard.isDiskFull();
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
      if (options.onRefreshed) {
        const saved = await diskFullGuard.run(() => options.onRefreshed!(query.queryKey));
        if (!saved.ok) {
          stoppedOnDiskFull = true;
          break;
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        stoppedOnDiskFull = true;
        break;
      }
      if (signal?.aborted) {
        break;
      }
      failedKeys.push(query.queryKey);
    }
  }

  const runPillarPrefetch = async (
    pillarKey: string,
    runner: ((ctx: PrefetchPillarContext) => Promise<PrefetchPillarOutcome | void>) | undefined,
  ): Promise<void> => {
    if (!runner || signal?.aborted || stoppedOnDiskFull || diskFullGuard.isDiskFull()) {
      stoppedOnDiskFull = stoppedOnDiskFull || diskFullGuard.isDiskFull();
      return;
    }
    try {
      const outcome = await runner({
        signal,
        budget,
        diskFullGuard,
        nowMs,
      });
      if (outcome?.stoppedOnDiskFull || diskFullGuard.isDiskFull()) {
        stoppedOnDiskFull = true;
      } else if (outcome?.failedSteps && outcome.failedSteps.length > 0) {
        failedKeys.push([pillarKey]);
      } else if (!signal?.aborted) {
        refreshedKeys.push([pillarKey]);
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        stoppedOnDiskFull = true;
      } else if (!signal?.aborted) {
        failedKeys.push([pillarKey]);
      }
    }
  };

  await runPillarPrefetch('calendar', options.prefetchCalendar);
  await runPillarPrefetch('contacts', options.prefetchContacts);
  await runPillarPrefetch('tasks', options.prefetchTasks);
  await runPillarPrefetch('drive', options.prefetchDrive);
  await runPillarPrefetch('notes', options.prefetchNotes);

  if (!signal?.aborted && !stoppedOnDiskFull && options.refreshScratchpad) {
    try {
      await options.refreshScratchpad(signal);
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        stoppedOnDiskFull = true;
      } else {
        failedKeys.push(['scratchpad']);
      }
    }
  }
  if (!signal?.aborted && !stoppedOnDiskFull && options.waitForNotesText) {
    try {
      await options.waitForNotesText();
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        stoppedOnDiskFull = true;
      } else {
        throw error;
      }
    }
  }

  await runPillarPrefetch('mail', options.prefetchMail);

  return { refreshedKeys, failedKeys, stoppedOnDiskFull };
}
