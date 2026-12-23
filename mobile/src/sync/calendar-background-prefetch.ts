import type { OutpostApiClient } from '@outpost/api-client';
import { requireData } from '@outpost/api-client';
import type { QueryClient, QueryKey } from '@tanstack/react-query';

import {
  addCivilDays,
  fetchCalendars,
  getDeviceTimeZone,
  isValidCivilDate,
  resolveTimeZone,
  wallClockToInstant,
  type CalendarResource,
} from '../calendar-primitives';
import {
  filterOccurrencesForRange,
  type CalendarEventResource,
} from '../screens/calendar/calendar-projection';
import {
  CALENDAR_QUERY_KEYS,
  fetchCalendarEventDetail,
  readCachedCalendarsFromDb,
  toCalendarCachedOccurrenceInput,
  writeCachedCalendarsToDb,
  type CalendarOccurrencesRangeResult,
} from '../screens/calendar/calendar-queries';
import { todayDateKeyInTimeZone } from '../screens/tasks/types';
import {
  createDiskFullGuard,
  deleteCachedCalendarEvent,
  deleteCachedCalendarEventsByCalendar,
  deleteCachedCalendarOccurrencesByCalendar,
  deleteCachedCalendarOccurrencesByEvent,
  isDiskFullError,
  pruneStaleCachedCalendarEvent,
  replaceCachedCalendarOccurrencesInRange,
  runWithDiskFullGuard,
  sweepStaleCachedCalendarOccurrencesInRange,
  upsertCachedCalendarEvents,
  upsertCachedCalendarOccurrences,
  type DiskFullGuard,
} from '../storage/bulk-cache';
import type { CacheStore } from '../storage/cache-db';
import { upsertCalendarOccurrences } from '../storage/search-index';
import type { SyncChangeItem } from './types';

/** Full Calendar background prefetch spans 1 year back and 1 year ahead (#1326). */
export const CALENDAR_PREFETCH_PAST_DAYS = 365;
export const CALENDAR_PREFETCH_FUTURE_DAYS = 365;
/** Short daytime `BGAppRefreshTask` / quiet delta burst covers the near window. */
export const CALENDAR_SHORT_BUDGET_PAST_DAYS = 45;
export const CALENDAR_SHORT_BUDGET_FUTURE_DAYS = 45;
/** Max days per `/api/v1/calendar/occurrences` request (API limit is 93). */
const CALENDAR_PREFETCH_CHUNK_DAYS = 90;
const MAX_DELTA_EVENT_DETAIL_FETCHES = 10;
const ME_PREFERENCES_QUERY_KEY = ['me', 'preferences'] as const;

let calendarRunGenerationCounter = 0;

function nextCalendarRunGeneration(nowIso: string): string {
  calendarRunGenerationCounter += 1;
  return `cal:${nowIso}#${calendarRunGenerationCounter}`;
}

export type CalendarPrefetchBudget = 'short' | 'full';

export interface CalendarPrefetchRange {
  readonly today: string;
  /** Inclusive civil date (`YYYY-MM-DD`). */
  readonly start: string;
  /** Exclusive civil date (`YYYY-MM-DD`). */
  readonly end: string;
  readonly timezone: string;
}

export function resolveCalendarPrefetchTimezone(
  queryClient: QueryClient | undefined,
  explicitTimezone?: string | null,
): string {
  if (explicitTimezone && explicitTimezone.trim()) {
    return resolveTimeZone(explicitTimezone);
  }
  const prefs = queryClient?.getQueryData<{ readonly calendar_timezone?: string | null }>(
    ME_PREFERENCES_QUERY_KEY,
  );
  return resolveTimeZone(prefs?.calendar_timezone ?? getDeviceTimeZone());
}

/**
 * Resolves the inclusive-start / exclusive-end civil date window for Calendar
 * prefetch: ±1 year (`[-365d, +366d)`) on `'full'` budget, or near window
 * (`[-45d, +46d)`) on `'short'` daytime bursts.
 */
export function resolveCalendarPrefetchRange(
  nowMs: number,
  timezone: string,
  budget: CalendarPrefetchBudget = 'full',
): CalendarPrefetchRange {
  const tz = resolveTimeZone(timezone);
  const today = todayDateKeyInTimeZone(tz, new Date(nowMs));
  const pastDays =
    budget === 'short' ? CALENDAR_SHORT_BUDGET_PAST_DAYS : CALENDAR_PREFETCH_PAST_DAYS;
  const futureDays =
    budget === 'short' ? CALENDAR_SHORT_BUDGET_FUTURE_DAYS : CALENDAR_PREFETCH_FUTURE_DAYS;
  return {
    today,
    start: addCivilDays(today, -pastDays),
    // Exclusive end = today + futureDays + 1 so events on `today + futureDays` are included.
    end: addCivilDays(today, futureDays + 1),
    timezone: tz,
  };
}

function buildChunks(
  start: string,
  end: string,
): readonly { readonly start: string; readonly end: string }[] {
  if (!isValidCivilDate(start) || !isValidCivilDate(end) || start >= end) {
    return [];
  }
  const chunks: { readonly start: string; readonly end: string }[] = [];
  let cursor = start;
  while (cursor < end) {
    const candidateEnd = addCivilDays(cursor, CALENDAR_PREFETCH_CHUNK_DAYS);
    const chunkEnd = candidateEnd && candidateEnd < end ? candidateEnd : end;
    chunks.push({ start: cursor, end: chunkEnd });
    if (chunkEnd === end) {
      break;
    }
    cursor = chunkEnd;
  }
  return chunks;
}

function safeWallClockToInstantMs(wall: string, timezone: string, fallbackMs: number): number {
  try {
    const ms = wallClockToInstant(wall, timezone);
    return Number.isFinite(ms) ? ms : fallbackMs;
  } catch {
    return fallbackMs;
  }
}

function resolveOuterSweepBoundsMs(
  start: string,
  end: string,
  timezone: string,
): { readonly rangeStartMs: number; readonly rangeEndMs: number } {
  const utcStartMs = Date.parse(`${start}T00:00:00.000Z`);
  const utcEndMs = Date.parse(`${end}T00:00:00.000Z`);
  const zonedStartMs = safeWallClockToInstantMs(`${start}T00:00:00`, timezone, utcStartMs);
  const zonedEndMs = safeWallClockToInstantMs(`${end}T00:00:00`, timezone, utcEndMs);
  // Clamp inward ONLY on the outermost window edges so neither UTC-midnight all-day
  // events nor UTC±14 zoned events from strictly outside `[start, end)` are evicted.
  const rangeStartMs = Math.max(utcStartMs, zonedStartMs);
  const rangeEndMs = Math.min(utcEndMs, zonedEndMs);
  return rangeEndMs > rangeStartMs
    ? { rangeStartMs, rangeEndMs }
    : { rangeStartMs: utcStartMs, rangeEndMs: utcEndMs };
}

async function fetchOccurrencesChunk(
  apiClient: OutpostApiClient,
  chunk: { readonly start: string; readonly end: string },
  timezone: string,
  signal: AbortSignal | undefined,
): Promise<{ readonly items: CalendarEventResource[]; readonly incomplete: boolean }> {
  const seen = new Set<string>();
  const items: CalendarEventResource[] = [];
  let incomplete = false;
  let after: string | undefined;

  do {
    const result = await apiClient.GET('/api/v1/calendar/occurrences', {
      signal,
      params: {
        query: {
          start: chunk.start,
          end: chunk.end,
          timezone,
          ...(after ? { after } : {}),
        },
      },
    });
    const page = requireData(result);
    incomplete ||= Boolean(page.incomplete);
    for (const item of page.items ?? []) {
      const dedupeKey = `${item.id}::${item.recurrence_id ?? ''}::${item.start}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        items.push(item);
      }
    }
    after = page.next_cursor ?? undefined;
  } while (after && !signal?.aborted);

  return { items, incomplete };
}

export interface RunCalendarBackgroundPrefetchOptions {
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  readonly queryClient?: QueryClient;
  readonly timezone?: string | null;
  readonly budget?: CalendarPrefetchBudget;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  /** Optional changed event IDs from foreground delta catch-up to refresh directly. */
  readonly targetEventIds?: readonly string[];
}

export interface CalendarBackgroundPrefetchResult {
  readonly calendarsCount: number;
  readonly occurrencesCached: number;
  readonly eventsHydrated: number;
  readonly rangeStart: string;
  readonly rangeEnd: string;
  readonly stoppedOnDiskFull: boolean;
  readonly failedSteps: readonly string[];
}

/**
 * Prefetches the calendars list plus occurrences across ±1 year (on `'full'` budget)
 * or the active near window (on `'short'` budget) into `cache.db`'s indexed
 * `calendar_cached_occurrences` table and `cache_values`, even when the Calendar
 * tab has never been visited. Never evicts past events once cached, sweeps stale
 * rows across the full completed range without interior chunk-boundary gaps, and
 * halts cleanly on disk-full (`SQLITE_FULL` / `ENOSPC`) errors.
 */
export async function runCalendarBackgroundPrefetch(
  options: RunCalendarBackgroundPrefetchOptions,
): Promise<CalendarBackgroundPrefetchResult> {
  const { apiClient, cacheStore, queryClient, signal, onPersistQueryKey } = options;
  const nowMs = (options.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const requestedBudget: CalendarPrefetchBudget = options.budget ?? 'full';
  const diskFullGuard = options.diskFullGuard ?? createDiskFullGuard();
  const timezone = resolveCalendarPrefetchTimezone(queryClient, options.timezone);

  const allUniqueTargetEventIds = Array.from(
    new Set(
      (options.targetEventIds ?? [])
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  );
  // If more than MAX_DELTA_EVENT_DETAIL_FETCHES events changed in a quiet foreground
  // delta batch, widen to the full ±1y window so changes beyond the first 10 are never missed.
  const effectiveBudget: CalendarPrefetchBudget =
    requestedBudget === 'short' && allUniqueTargetEventIds.length > MAX_DELTA_EVENT_DETAIL_FETCHES
      ? 'full'
      : requestedBudget;

  let range = resolveCalendarPrefetchRange(nowMs, timezone, effectiveBudget);
  const fullRange = resolveCalendarPrefetchRange(nowMs, timezone, 'full');

  const failedSteps: string[] = [];
  let calendarsCount = 0;
  let occurrencesCached = 0;
  let eventsHydrated = 0;

  const makeResult = (stoppedOnDiskFull: boolean): CalendarBackgroundPrefetchResult => ({
    calendarsCount,
    occurrencesCached,
    eventsHydrated,
    rangeStart: range.start,
    rangeEnd: range.end,
    stoppedOnDiskFull,
    failedSteps,
  });

  if (signal?.aborted || diskFullGuard.isDiskFull()) {
    return makeResult(diskFullGuard.isDiskFull());
  }

  const calendarNameById = new Map<string, string>();
  let calendars: readonly CalendarResource[] = [];

  try {
    calendars = await fetchCalendars(apiClient, { signal });
    calendarsCount = calendars.length;
    for (const cal of calendars) {
      calendarNameById.set(cal.id, cal.name);
    }
    const saved = await writeCachedCalendarsToDb(cacheStore, calendars, {
      diskFullGuard,
      now: nowIso,
    });
    if (!saved) {
      return makeResult(true);
    }
    if (queryClient && !signal?.aborted) {
      queryClient.setQueryData(CALENDAR_QUERY_KEYS.calendars, calendars);
      if (onPersistQueryKey) {
        const persisted = await diskFullGuard.run(() =>
          onPersistQueryKey(CALENDAR_QUERY_KEYS.calendars),
        );
        if (!persisted.ok) {
          return makeResult(true);
        }
      }
    }
  } catch (error) {
    if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
      return makeResult(true);
    }
    if (!signal?.aborted) {
      failedSteps.push('calendars');
    }
  }

  const runWindowRange = async (
    targetRange: CalendarPrefetchRange,
  ): Promise<{
    readonly items: CalendarEventResource[];
    readonly stoppedOnDiskFull: boolean;
    readonly completedAllChunks: boolean;
  }> => {
    const runGeneration = nextCalendarRunGeneration(nowIso);
    const collected: CalendarEventResource[] = [];
    const chunks = buildChunks(targetRange.start, targetRange.end);
    let completedAllChunks = true;
    let anyIncomplete = false;

    for (const chunk of chunks) {
      if (signal?.aborted || diskFullGuard.isDiskFull()) {
        completedAllChunks = false;
        break;
      }
      try {
        const chunkRes = await fetchOccurrencesChunk(apiClient, chunk, timezone, signal);
        if (signal?.aborted) {
          completedAllChunks = false;
          break;
        }
        anyIncomplete ||= chunkRes.incomplete;
        const mapped = chunkRes.items.map((item) =>
          toCalendarCachedOccurrenceInput(item, timezone),
        );
        const writeRes = await upsertCachedCalendarOccurrences(cacheStore, mapped, {
          priority: 'background',
          diskFullGuard,
          now: nowIso,
          syncGeneration: runGeneration,
        });
        if (writeRes.stoppedOnDiskFull || diskFullGuard.isDiskFull()) {
          occurrencesCached += writeRes.writtenCount;
          return { items: collected, stoppedOnDiskFull: true, completedAllChunks: false };
        }
        occurrencesCached += writeRes.writtenCount;
        collected.push(...chunkRes.items);

        if (chunkRes.items.length > 0) {
          const ftsRes = await diskFullGuard.run(() =>
            upsertCalendarOccurrences(cacheStore, chunkRes.items, { calendarNameById }),
          );
          if (!ftsRes.ok) {
            return { items: collected, stoppedOnDiskFull: true, completedAllChunks: false };
          }
        }
      } catch (error) {
        if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
          return { items: collected, stoppedOnDiskFull: true, completedAllChunks: false };
        }
        completedAllChunks = false;
        if (!signal?.aborted) {
          failedSteps.push(`occurrences:${chunk.start}:${chunk.end}`);
        }
      }
    }

    // Sweep stale rows once across the full completed range so interior chunk
    // boundaries never leave gaps while outer past/future boundaries stay safe.
    if (completedAllChunks && !anyIncomplete && !signal?.aborted && !diskFullGuard.isDiskFull()) {
      const { rangeStartMs, rangeEndMs } = resolveOuterSweepBoundsMs(
        targetRange.start,
        targetRange.end,
        timezone,
      );
      const sweepRes = await sweepStaleCachedCalendarOccurrencesInRange(cacheStore, {
        rangeStartMs,
        rangeEndMs,
        keepSyncGeneration: runGeneration,
        priority: 'background',
        diskFullGuard,
      });
      if (sweepRes.stoppedOnDiskFull) {
        return { items: collected, stoppedOnDiskFull: true, completedAllChunks: false };
      }
    }

    return { items: collected, stoppedOnDiskFull: false, completedAllChunks };
  };

  let initialRun = await runWindowRange(range);
  if (initialRun.stoppedOnDiskFull) {
    return makeResult(true);
  }
  let allPrefetchedOccurrences = initialRun.items;

  // Refresh specific changed events from quiet foreground deltas into `calendar_cached_events`.
  const uniqueTargetEventIds = allUniqueTargetEventIds.slice(0, MAX_DELTA_EVENT_DETAIL_FETCHES);
  const extraChunkStarts = new Set<string>();
  let recurringSeriesChangedOutsideFull = false;

  for (const eventId of uniqueTargetEventIds) {
    if (signal?.aborted || diskFullGuard.isDiskFull()) {
      break;
    }
    try {
      const detail = await fetchCalendarEventDetail(apiClient, eventId, { signal });
      if (signal?.aborted) {
        break;
      }
      const writeRes = await upsertCachedCalendarEvents(
        cacheStore,
        [
          {
            eventId: detail.id,
            recurrenceId: detail.recurrence_id ?? '',
            calendarId: detail.calendar_id,
            payload: detail,
            etag: detail.etag || null,
          },
        ],
        { priority: 'background', diskFullGuard, now: nowIso },
      );
      if (writeRes.stoppedOnDiskFull || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      eventsHydrated += writeRes.writtenCount;
      if (queryClient) {
        queryClient.setQueryData(
          CALENDAR_QUERY_KEYS.eventDetail(detail.id, detail.recurrence_id ?? ''),
          detail,
        );
      }

      const isRecurringSeries = Boolean(detail.recurrence);
      if (isRecurringSeries && effectiveBudget === 'short') {
        recurringSeriesChangedOutsideFull = true;
      } else {
        const eventDay = detail.start?.slice(0, 10) ?? '';
        if (
          isValidCivilDate(eventDay) &&
          (eventDay < range.start || eventDay >= range.end) &&
          eventDay >= fullRange.start &&
          eventDay < fullRange.end
        ) {
          extraChunkStarts.add(eventDay);
        }
      }
    } catch (error) {
      if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
        return makeResult(true);
      }
      // Best-effort delta event detail refresh; deleted or inaccessible events are ignored.
    }
  }

  // If a recurring series changed during a short delta pass, widen to full ±1y so
  // occurrences outside the near window (for an old master start date) stay fresh.
  if (recurringSeriesChangedOutsideFull && !signal?.aborted && !diskFullGuard.isDiskFull()) {
    range = fullRange;
    initialRun = await runWindowRange(fullRange);
    if (initialRun.stoppedOnDiskFull) {
      return makeResult(true);
    }
    allPrefetchedOccurrences = initialRun.items;
  } else {
    for (const eventDay of extraChunkStarts) {
      if (signal?.aborted || diskFullGuard.isDiskFull()) {
        break;
      }
      const candidateStart = addCivilDays(eventDay, -15);
      const chunkStart = candidateStart < fullRange.start ? fullRange.start : candidateStart;
      const candidateEnd = addCivilDays(chunkStart, CALENDAR_PREFETCH_CHUNK_DAYS);
      const chunkEnd = candidateEnd > fullRange.end ? fullRange.end : candidateEnd;
      try {
        const chunkRes = await fetchOccurrencesChunk(
          apiClient,
          { start: chunkStart, end: chunkEnd },
          timezone,
          signal,
        );
        if (signal?.aborted) {
          break;
        }
        const mapped = chunkRes.items.map((item) =>
          toCalendarCachedOccurrenceInput(item, timezone),
        );
        const { rangeStartMs, rangeEndMs } = resolveOuterSweepBoundsMs(
          chunkStart,
          chunkEnd,
          timezone,
        );
        const writeRes = await replaceCachedCalendarOccurrencesInRange(cacheStore, mapped, {
          rangeStartMs,
          rangeEndMs,
          priority: 'background',
          diskFullGuard,
          now: nowIso,
        });
        if (writeRes.stoppedOnDiskFull || diskFullGuard.isDiskFull()) {
          occurrencesCached += writeRes.writtenCount;
          return makeResult(true);
        }
        occurrencesCached += writeRes.writtenCount;
        if (chunkRes.items.length > 0) {
          const ftsRes = await diskFullGuard.run(() =>
            upsertCalendarOccurrences(cacheStore, chunkRes.items, { calendarNameById }),
          );
          if (!ftsRes.ok) {
            return makeResult(true);
          }
        }
      } catch (error) {
        if (isDiskFullError(error) || diskFullGuard.isDiskFull()) {
          return makeResult(true);
        }
        if (!signal?.aborted) {
          failedSteps.push(`occurrences:${chunkStart}:${chunkEnd}`);
        }
      }
    }
  }

  // Update any already-cached active QueryClient occurrence windows covered by this pass.
  if (
    queryClient &&
    !signal?.aborted &&
    !diskFullGuard.isDiskFull() &&
    initialRun.completedAllChunks &&
    failedSteps.length === 0
  ) {
    const cachedQueries = queryClient.getQueriesData<CalendarOccurrencesRangeResult>({
      queryKey: CALENDAR_QUERY_KEYS.occurrencesRoot,
    });
    for (const [key] of cachedQueries) {
      if (!Array.isArray(key) || key.length < 5) {
        continue;
      }
      const qStart = typeof key[2] === 'string' ? key[2] : '';
      const qEnd = typeof key[3] === 'string' ? key[3] : '';
      const qTz = typeof key[4] === 'string' ? key[4] : timezone;
      if (
        !isValidCivilDate(qStart) ||
        !isValidCivilDate(qEnd) ||
        qStart < range.start ||
        qEnd > range.end
      ) {
        continue;
      }
      const filtered = filterOccurrencesForRange(allPrefetchedOccurrences, qStart, qEnd, qTz);
      queryClient.setQueryData<CalendarOccurrencesRangeResult>(key, {
        items: filtered,
        incomplete: false,
      });
      if (onPersistQueryKey) {
        const persisted = await diskFullGuard.run(() => onPersistQueryKey(key));
        if (!persisted.ok) {
          return makeResult(true);
        }
      }
    }
  }

  return makeResult(diskFullGuard.isDiskFull());
}

/**
 * Reconciles `calendar` delete tombstones AND `upsert` edits/moves from
 * `/api/v1/sync/changes` or SSE `item.changed` against `calendar_cached_occurrences`,
 * `calendar_cached_events`, and cached calendars metadata. Evicts old-time rows for
 * rescheduled/moved events immediately so stale copies never show offline.
 * Stops cleanly on disk-full errors without throwing.
 */
export async function reconcileCalendarBulkCacheForSyncChanges(
  cacheStore: CacheStore,
  changes: readonly SyncChangeItem[],
): Promise<void> {
  if (typeof cacheStore.withTransaction !== 'function') {
    return;
  }
  const deletedCalendarIds = new Set<string>();
  for (const change of changes) {
    if (change.pillar.trim().toLowerCase() !== 'calendar') {
      continue;
    }
    const op = change.op.trim().toLowerCase();
    const id = change.resource_id.trim();
    if (!id) {
      continue;
    }
    const resourceType = change.resource_type.trim().toLowerCase();

    if (op === 'delete') {
      if (resourceType === 'event' || resourceType === 'calendar_event') {
        await runWithDiskFullGuard(() =>
          deleteCachedCalendarOccurrencesByEvent(cacheStore, id),
        ).catch(() => undefined);
        await runWithDiskFullGuard(() => deleteCachedCalendarEvent(cacheStore, id)).catch(
          () => undefined,
        );
      } else if (resourceType === 'calendar') {
        deletedCalendarIds.add(id);
        await runWithDiskFullGuard(() =>
          deleteCachedCalendarOccurrencesByCalendar(cacheStore, id),
        ).catch(() => undefined);
        await runWithDiskFullGuard(() =>
          deleteCachedCalendarEventsByCalendar(cacheStore, id),
        ).catch(() => undefined);
      }
    } else if (
      op === 'upsert' &&
      (resourceType === 'event' || resourceType === 'calendar_event')
    ) {
      const parentId = (change.parent_id ?? '').trim();
      const etag = (change.etag ?? '').trim();
      if (parentId || etag) {
        await pruneStaleCachedCalendarEvent(cacheStore, id, {
          calendarId: parentId || null,
          etag: etag || null,
        }).catch(() => undefined);
      }
    }
  }

  if (deletedCalendarIds.size > 0) {
    const cachedCalendars = await readCachedCalendarsFromDb(cacheStore).catch(() => []);
    const remaining = cachedCalendars.filter((cal) => !deletedCalendarIds.has(cal.id));
    if (remaining.length !== cachedCalendars.length) {
      await writeCachedCalendarsToDb(cacheStore, remaining).catch(() => undefined);
    }
  }
}
