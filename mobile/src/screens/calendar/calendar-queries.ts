import {
  checkResponse,
  isAPIError,
  newIdempotencyKey,
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';
import {
  onlineManager,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
  type UseInfiniteQueryResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';

import type { CapabilitySource } from '@/auth/capabilities';
import {
  addCivilDays,
  fetchCalendars,
  isValidCivilDate,
  wallClockToInstant,
  type CalendarResource,
  type ServerPreferences,
} from '@/calendar-primitives';
import { isAbortError, useOptionalMobileRuntime } from '@/core';
import {
  EMPTY_SENDER_PHOTOS,
  lookupMailSenderPhotosBatch,
  type SenderPhotoRecord,
} from '@/screens/email';
import {
  buildStorageLayout,
  createExpoTextFileStore,
  getCachedCalendarEvent,
  joinStoragePath,
  listCachedCalendarOccurrences,
  replaceCachedCalendarOccurrencesInRange,
  runWithDiskFullGuard,
  upsertCachedCalendarEvents,
  upsertCachedCalendarOccurrences,
  upsertCalendarOccurrences,
  upsertTasksFromResources,
  type CacheStore,
  type CalendarCachedOccurrenceInput,
  type DiskFullGuard,
  type NormalizedStorageScope,
  type SqliteRow,
  type StorageLayout,
  type StorageRootPaths,
  type StorageScope,
  type TextFileStore,
} from '@/storage';
import {
  runUpstreamSyncAndWaitForJobs,
  type MobileSyncEngine,
  type UpstreamSyncJobsResult,
} from '@/sync';

import {
  CALENDAR_COLOR_PALETTE,
  DEFAULT_CALENDAR_COLOR,
  filterOccurrencesForRange,
  isCalendarViewMode,
  resolveCalendarViewForLayout,
  type BirthdayOccurrence,
  type CalendarEventResource,
  type CalendarSyncConnection,
  type CalendarTaskResource,
  type CalendarTrashItemResource,
  type CalendarViewMode,
} from './calendar-projection';

import { CALENDAR_QUERY_KEYS } from './query-keys';
import {
  fetchCalendarCollectionTrashListIfSupported,
  supportsCalendarTrash,
  type CalendarCollectionTrashListBody,
} from './calendar-collection-trash';

export {
  deleteCalendarCollectionTrashItem,
  deleteLocalCalendar,
  fetchCalendarCollectionTrashDetail,
  fetchCalendarCollectionTrashList,
  fetchCalendarCollectionTrashListIfSupported,
  mergeCalendarTrashEntries,
  resolveRecurringDeleteScopeCopy,
  restoreCalendarCollectionTrashItem,
  supportsCalendarTrash,
  type CalendarCollectionTrashDetailResource,
  type CalendarCollectionTrashListBody,
  type CalendarCollectionTrashRestoreOutputBody,
  type CalendarCollectionTrashSummaryResource,
  type CalendarTrashEntry,
  type RecurringDeleteScopeCopy,
} from './calendar-collection-trash';

export { CALENDAR_QUERY_KEYS };

export type CalendarEventDocument = components['schemas']['CalendarEventDocument'];
export type CalendarAttendeeStatus = components['schemas']['AttendeeStatus'];
export type CalendarCreateEventBody = components['schemas']['CreateCalendarEventInputBody'];
export type CalendarEditEventBody = components['schemas']['EditCalendarEventRequest'];
export type CalendarCounterEventBody = components['schemas']['CounterCalendarEventRequest'];
export type CalendarRespondEventBody = components['schemas']['RespondToCalendarEventRequest'];
export type CalendarEventEditScope = 'series' | 'occurrence' | 'following';
export type CalendarEventResponseScope = 'series' | 'occurrence';
export type CalendarFollowingTasksDeleteAction = 'keep' | 'delete';

export interface LiveCalendarConnection {
  readonly apiClient: OutpostApiClient | null;
  readonly isOffline: boolean;
}

/**
 * Returns a stable getter reading the latest `{ apiClient, isOffline }` without
 * writing to refs during render, so async Undo callbacks created while offline
 * see live reconnected state when invoked later.
 */
export function useLiveCalendarConnection(
  apiClient: OutpostApiClient | null,
  isOffline: boolean,
): () => LiveCalendarConnection {
  const ref = useRef<LiveCalendarConnection>({ apiClient, isOffline });
  useLayoutEffect(() => {
    ref.current = { apiClient, isOffline };
  }, [apiClient, isOffline]);
  return useCallback(() => ref.current, []);
}

export interface CalendarSendingIdentity {
  readonly id: string;
  readonly accountId: string;
  readonly email: string;
  readonly displayName?: string;
  readonly isPrimary: boolean;
}

/** Max days per `/api/v1/calendar/occurrences` request (API limit is 93). */
const MAX_OCCURRENCE_CHUNK_DAYS = 90;
/** Max inclusive span per `/api/v1/calendar/birthdays` request (API limit is 61 days after `from`). */
const MAX_BIRTHDAY_CHUNK_DAYS = 60;
const CALENDAR_TASKS_PAGE_LIMIT = 200;

export interface CalendarOccurrencesRangeResult {
  readonly items: readonly CalendarEventResource[];
  readonly incomplete: boolean;
}

export interface FetchCalendarOccurrencesRangeOptions {
  /** Inclusive start civil date (`YYYY-MM-DD`). */
  readonly start: string;
  /** Exclusive end civil date (`YYYY-MM-DD`). */
  readonly end: string;
  /** IANA timezone in which range bounds are interpreted. */
  readonly timezone: string;
  readonly signal?: AbortSignal;
  /** Optional cache.db store hydrated with fetched occurrences for offline FTS5 search. */
  readonly cacheStore?: CacheStore | null;
  readonly calendarNameById?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
}

function buildOccurrenceChunks(
  start: string,
  end: string,
): readonly { readonly start: string; readonly end: string }[] {
  if (!isValidCivilDate(start) || !isValidCivilDate(end) || start >= end) {
    return [];
  }
  const chunks: { readonly start: string; readonly end: string }[] = [];
  let cursor = start;
  while (cursor < end) {
    const candidateEnd = addCivilDays(cursor, MAX_OCCURRENCE_CHUNK_DAYS);
    const chunkEnd = candidateEnd && candidateEnd < end ? candidateEnd : end;
    chunks.push({ start: cursor, end: chunkEnd });
    if (chunkEnd === end) {
      break;
    }
    cursor = chunkEnd;
  }
  return chunks;
}

function buildBirthdayChunks(
  from: string,
  to: string,
): readonly { readonly from: string; readonly to: string }[] {
  if (!isValidCivilDate(from) || !isValidCivilDate(to) || from > to) {
    return [];
  }
  const chunks: { readonly from: string; readonly to: string }[] = [];
  let cursor = from;
  while (cursor <= to) {
    const candidateTo = addCivilDays(cursor, MAX_BIRTHDAY_CHUNK_DAYS);
    const chunkTo = candidateTo && candidateTo < to ? candidateTo : to;
    chunks.push({ from: cursor, to: chunkTo });
    if (chunkTo === to) {
      break;
    }
    cursor = addCivilDays(chunkTo, 1);
  }
  return chunks;
}

/**
 * Fetches all Calendar event occurrences across `[start, end)` in chunks respecting
 * the API's 93-day window limit, paginates every chunk, deduplicates occurrences,
 * and hydrates `cache.db`'s FTS5 `calendar_search_items` table.
 */
export async function fetchCalendarOccurrencesRange(
  apiClient: OutpostApiClient,
  options: FetchCalendarOccurrencesRangeOptions,
): Promise<CalendarOccurrencesRangeResult> {
  const chunks = buildOccurrenceChunks(options.start, options.end);
  if (chunks.length === 0) {
    return { items: [], incomplete: false };
  }

  const seen = new Set<string>();
  const items: CalendarEventResource[] = [];
  let incomplete = false;

  for (const chunk of chunks) {
    let after: string | undefined;
    do {
      const result = await apiClient.GET('/api/v1/calendar/occurrences', {
        signal: options.signal,
        params: {
          query: {
            start: chunk.start,
            end: chunk.end,
            timezone: options.timezone,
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
    } while (after);
  }

  if (options.cacheStore) {
    if (typeof options.cacheStore.withTransaction === 'function') {
      const mapped = items.map((item) => toCalendarCachedOccurrenceInput(item, options.timezone));
      if (!incomplete && !options.signal?.aborted) {
        const utcStartMs = Date.parse(`${options.start}T00:00:00.000Z`);
        const utcEndMs = Date.parse(`${options.end}T00:00:00.000Z`);
        let zonedStartMs = utcStartMs;
        let zonedEndMs = utcEndMs;
        try {
          const zs = wallClockToInstant(`${options.start}T00:00:00`, options.timezone);
          const ze = wallClockToInstant(`${options.end}T00:00:00`, options.timezone);
          if (Number.isFinite(zs)) zonedStartMs = zs;
          if (Number.isFinite(ze)) zonedEndMs = ze;
        } catch {
          // Fallback to UTC bounds on invalid timezone.
        }
        const safeStartMs = Math.max(utcStartMs, zonedStartMs);
        const safeEndMs = Math.min(utcEndMs, zonedEndMs);
        const rangeStartMs = safeEndMs > safeStartMs ? safeStartMs : utcStartMs;
        const rangeEndMs = safeEndMs > safeStartMs ? safeEndMs : utcEndMs;
        await runWithDiskFullGuard(() =>
          replaceCachedCalendarOccurrencesInRange(options.cacheStore!, mapped, {
            rangeStartMs,
            rangeEndMs,
            priority: 'background',
          }),
        ).catch(() => undefined);
      } else if (mapped.length > 0) {
        await runWithDiskFullGuard(() =>
          upsertCachedCalendarOccurrences(options.cacheStore!, mapped, {
            priority: 'background',
          }),
        ).catch(() => undefined);
      }
    }
    if (items.length > 0) {
      await upsertCalendarOccurrences(options.cacheStore, items, {
        calendarNameById: options.calendarNameById,
      }).catch(() => undefined);
    }
  }

  return { items, incomplete };
}

export interface FetchBirthdayOccurrencesRangeOptions {
  /** Inclusive first civil date (`YYYY-MM-DD`). */
  readonly from: string;
  /** Inclusive last civil date (`YYYY-MM-DD`). */
  readonly to: string;
  readonly signal?: AbortSignal;
}

/**
 * Fetches read-only Birthdays Calendar occurrences across `[from, to]` in <= 60-day
 * chunks, always following `next_cursor` even when a page returns empty items.
 */
export async function fetchBirthdayOccurrencesRange(
  apiClient: OutpostApiClient,
  options: FetchBirthdayOccurrencesRangeOptions,
): Promise<readonly BirthdayOccurrence[]> {
  const chunks = buildBirthdayChunks(options.from, options.to);
  if (chunks.length === 0) {
    return [];
  }

  const seen = new Set<string>();
  const items: BirthdayOccurrence[] = [];

  for (const chunk of chunks) {
    let after: string | undefined;
    do {
      const result = await apiClient.GET('/api/v1/calendar/birthdays', {
        signal: options.signal,
        params: {
          query: {
            from: chunk.from,
            to: chunk.to,
            ...(after ? { after } : {}),
          },
        },
      });
      const page = requireData(result);
      for (const item of page.items ?? []) {
        const dedupeKey = `${item.contact_id}::${item.date}`;
        if (!seen.has(dedupeKey)) {
          seen.add(dedupeKey);
          items.push(item);
        }
      }
      after = page.next_cursor ?? undefined;
    } while (after);
  }

  return items;
}

export interface FetchCalendarTasksRangeOptions {
  /** Inclusive `due_from` civil date (`YYYY-MM-DD`). */
  readonly from: string;
  /** Inclusive `due_to` civil date (`YYYY-MM-DD`). */
  readonly to: string;
  /** Viewer timezone for due-date interpretation. */
  readonly timezone: string;
  readonly signal?: AbortSignal;
  /** Optional cache.db store hydrated with fetched Tasks for offline FTS5 search. */
  readonly cacheStore?: CacheStore | null;
}

/**
 * Fetches Tasks due within `[from, to]` for the `Tasks calendar` projection and
 * hydrates `cache.db`'s FTS5 `tasks_search_items` table.
 */
export async function fetchCalendarTasksRange(
  apiClient: OutpostApiClient,
  options: FetchCalendarTasksRangeOptions,
): Promise<readonly CalendarTaskResource[]> {
  if (!isValidCivilDate(options.from) || !isValidCivilDate(options.to) || options.from > options.to) {
    return [];
  }

  const seen = new Set<string>();
  const items: CalendarTaskResource[] = [];
  let after: string | undefined;

  for (;;) {
    const result = await apiClient.GET('/api/v1/tasks', {
      signal: options.signal,
      params: {
        query: {
          due_from: options.from,
          due_to: options.to,
          timezone: options.timezone,
          limit: CALENDAR_TASKS_PAGE_LIMIT,
          ...(after ? { after } : {}),
        },
      },
    });
    const page = requireData(result);
    for (const item of page.items ?? []) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        items.push(item);
      }
    }
    if (!page.has_more || !page.next_cursor) {
      break;
    }
    after = page.next_cursor;
  }

  if (options.cacheStore && items.length > 0) {
    await upsertTasksFromResources(options.cacheStore, items).catch(() => undefined);
  }

  return items;
}

/**
 * Checks off or unchecks a `Tasks calendar` item in place via `/api/v1/tasks/{id}/complete`
 * or `/uncomplete` with an `Idempotency-Key` and optimistic ETag precondition.
 */
export async function toggleCalendarTaskCompletion(
  apiClient: OutpostApiClient,
  options: {
    readonly task: Pick<CalendarTaskResource, 'id' | 'etag'>;
    readonly nextDone: boolean;
    readonly timezone: string;
    readonly idempotencyKey?: string;
  },
): Promise<void> {
  const key = options.idempotencyKey ?? newIdempotencyKey();
  const headers: { 'Idempotency-Key': string; 'If-Match'?: string } = {
    'Idempotency-Key': key,
    ...(options.task.etag ? { 'If-Match': options.task.etag } : {}),
  };

  if (options.nextDone) {
    const result = await apiClient.POST('/api/v1/tasks/{id}/complete', {
      params: {
        path: { id: options.task.id },
        query: { timezone: options.timezone },
        header: headers,
      },
    });
    requireData(result);
    return;
  }

  const result = await apiClient.POST('/api/v1/tasks/{id}/uncomplete', {
    params: {
      path: { id: options.task.id },
      query: { timezone: options.timezone },
      header: headers,
    },
    body: {},
  });
  requireData(result);
}

/**
 * Snoozes a `Tasks calendar` item to a new due date (and optional floating clock time)
 * via `POST /api/v1/tasks/{id}/snooze` without altering its recurrence rule or `scheduled_due_date`.
 */
export async function snoozeCalendarTask(
  apiClient: OutpostApiClient,
  options: {
    readonly task: Pick<CalendarTaskResource, 'id' | 'etag'>;
    readonly dueDate: string;
    readonly dueTime?: string;
    readonly timezone: string;
    readonly idempotencyKey?: string;
  },
): Promise<CalendarTaskResource> {
  const key = options.idempotencyKey ?? newIdempotencyKey();
  const headers: { 'Idempotency-Key': string; 'If-Match'?: string } = {
    'Idempotency-Key': key,
    ...(options.task.etag ? { 'If-Match': options.task.etag } : {}),
  };
  const body: { due_date: string; due_time?: string } = {
    due_date: options.dueDate,
    ...(options.dueTime !== undefined ? { due_time: options.dueTime } : {}),
  };
  const result = await apiClient.POST('/api/v1/tasks/{id}/snooze', {
    params: {
      path: { id: options.task.id },
      query: { timezone: options.timezone },
      header: headers,
    },
    body,
  });
  return requireData(result);
}

/** Fetches synced user preferences (`/api/v1/me/preferences`). */
export async function fetchCalendarPreferences(
  apiClient: OutpostApiClient,
  options?: { readonly signal?: AbortSignal },
): Promise<ServerPreferences> {
  const result = await apiClient.GET('/api/v1/me/preferences', {
    signal: options?.signal,
  });
  return requireData(result);
}

/** Creates a local Outpost calendar (`POST /api/v1/calendars`) with `Idempotency-Key`. */
export async function createLocalCalendar(
  apiClient: OutpostApiClient,
  input: {
    readonly name: string;
    readonly color?: string;
    readonly idempotencyKey?: string;
  },
): Promise<CalendarResource> {
  const name = input.name.trim();
  const body = {
    name,
    ...(input.color ? { color: input.color } : {}),
  };
  const result = await apiClient.POST('/api/v1/calendars', {
    body,
    params: {
      header: {
        'Idempotency-Key': input.idempotencyKey ?? newIdempotencyKey(),
      },
    },
  });
  return requireData(result);
}

/** Updates a Calendar's display name, color, visibility, or DAV exposure (`PATCH /api/v1/calendars/{id}` with `If-Match`). */
export async function updateCalendar(
  apiClient: OutpostApiClient,
  calendar: Pick<CalendarResource, 'id' | 'etag'>,
  patch: {
    readonly name?: string;
    readonly color?: string;
    readonly hidden?: boolean;
    readonly dav_exposed?: boolean;
  },
): Promise<CalendarResource> {
  const result = await apiClient.PATCH('/api/v1/calendars/{id}', {
    body: patch,
    params: {
      path: { id: calendar.id },
      header: calendar.etag ? { 'If-Match': calendar.etag } : {},
    },
  });
  return requireData(result);
}

/** Updates Birthdays or `Tasks calendar` visibility on `/api/v1/me/preferences` with `If-Match`. */
export async function patchCalendarBuiltInVisibility(
  apiClient: OutpostApiClient,
  prefs: Pick<ServerPreferences, 'etag'>,
  patch: {
    readonly calendar_birthdays_visible?: boolean;
    readonly calendar_tasks_visible?: boolean;
  },
): Promise<ServerPreferences> {
  const result = await apiClient.PATCH('/api/v1/me/preferences', {
    body: patch,
    params: {
      header: prefs.etag ? { 'If-Match': prefs.etag } : {},
    },
  });
  return requireData(result);
}

/** Lists Calendar Sync Connections (`/api/v1/sync/connections`) across pages. */
export async function fetchCalendarSyncConnections(
  apiClient: OutpostApiClient,
  options?: { readonly signal?: AbortSignal },
): Promise<readonly CalendarSyncConnection[]> {
  const items: CalendarSyncConnection[] = [];
  const seen = new Set<string>();
  let after: string | undefined;

  for (;;) {
    const result = await apiClient.GET('/api/v1/sync/connections', {
      signal: options?.signal,
      params: {
        query: {
          limit: 100,
          ...(after ? { after } : {}),
        },
      },
    });
    const page = requireData(result);
    for (const item of page.items ?? []) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        items.push(item);
      }
    }
    if (!page.has_more || !page.next_cursor) {
      break;
    }
    after = page.next_cursor;
  }

  return items;
}

export interface CalendarTrashPageResult {
  readonly items: readonly CalendarTrashItemResource[];
  readonly retentionDays: number;
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
}

/** Lists one page of Calendar Trash (`/api/v1/calendar/trash`). */
export async function fetchCalendarTrashPage(
  apiClient: OutpostApiClient,
  options?: { readonly cursor?: string; readonly limit?: number; readonly signal?: AbortSignal },
): Promise<CalendarTrashPageResult> {
  const result = await apiClient.GET('/api/v1/calendar/trash', {
    signal: options?.signal,
    params: {
      query: {
        limit: options?.limit ?? 50,
        ...(options?.cursor ? { cursor: options.cursor } : {}),
      },
    },
  });
  const body = requireData(result);
  return {
    items: body.items ?? [],
    retentionDays: body.retention_days ?? 30,
    hasMore: Boolean(body.has_more),
    nextCursor: body.next_cursor ?? null,
  };
}

/** Restores a trashed Calendar event (`POST /api/v1/calendar/trash/{id}/restore`). */
export async function restoreCalendarTrashItem(
  apiClient: OutpostApiClient,
  eventId: string,
): Promise<void> {
  const result = await apiClient.POST('/api/v1/calendar/trash/{id}/restore', {
    params: { path: { id: eventId } },
  });
  requireData(result);
}

/** Permanently deletes a trashed Calendar event (`DELETE /api/v1/calendar/trash/{id}`). */
export async function deleteCalendarTrashItem(
  apiClient: OutpostApiClient,
  eventId: string,
): Promise<void> {
  const result = await apiClient.DELETE('/api/v1/calendar/trash/{id}', {
    params: { path: { id: eventId } },
  });
  checkResponse(result);
}

/** Empties Calendar Trash (`POST /api/v1/calendar/trash/empty`). */
export async function emptyCalendarTrash(apiClient: OutpostApiClient): Promise<void> {
  const result = await apiClient.POST('/api/v1/calendar/trash/empty', {});
  requireData(result);
}

/** Fetches the full `CalendarEventDocument` (`GET /api/v1/calendar/events/{id}`). */
export async function fetchCalendarEventDetail(
  apiClient: OutpostApiClient,
  eventId: string,
  options?: {
    readonly recurrenceId?: string | null;
    readonly signal?: AbortSignal;
    readonly cacheStore?: CacheStore | null;
  },
): Promise<CalendarEventDocument> {
  const result = await apiClient.GET('/api/v1/calendar/events/{id}', {
    signal: options?.signal,
    params: {
      path: { id: eventId },
      ...(options?.recurrenceId ? { query: { recurrence_id: options.recurrenceId } } : {}),
    },
  });
  const doc = requireData(result);
  if (options?.cacheStore && typeof options.cacheStore.withTransaction === 'function') {
    await runWithDiskFullGuard(() =>
      upsertCachedCalendarEvents(
        options.cacheStore!,
        [
          {
            eventId: doc.id,
            recurrenceId: options.recurrenceId ?? doc.recurrence_id ?? '',
            calendarId: doc.calendar_id,
            payload: doc,
            etag: doc.etag || null,
          },
        ],
        { priority: 'background' },
      ),
    ).catch(() => undefined);
  }
  return doc;
}

/** Creates a Calendar event online (`POST /api/v1/calendar/events`) with `Idempotency-Key`. */
export async function createCalendarEvent(
  apiClient: OutpostApiClient,
  body: CalendarCreateEventBody,
  options?: {
    readonly idempotencyKey?: string;
    readonly sendInvitationsFrom?: string;
    readonly sendInvitationsTo?: readonly string[];
  },
): Promise<CalendarEventDocument> {
  const result = await apiClient.POST('/api/v1/calendar/events', {
    body,
    params: {
      header: {
        'Idempotency-Key': options?.idempotencyKey ?? newIdempotencyKey(),
      },
      ...(options?.sendInvitationsFrom
        ? {
            query: {
              send_invitations_from: options.sendInvitationsFrom,
              ...(options.sendInvitationsTo && options.sendInvitationsTo.length > 0
                ? { send_invitations_to: [...options.sendInvitationsTo] }
                : {}),
            },
          }
        : {}),
    },
  });
  return requireData(result);
}

/** Edits a Calendar event online (`PATCH /api/v1/calendar/events/{id}`) with `If-Match`. */
export async function editCalendarEvent(
  apiClient: OutpostApiClient,
  eventId: string,
  body: CalendarEditEventBody,
  options?: {
    readonly ifMatch?: string | null;
    readonly scope?: CalendarEventEditScope;
    readonly recurrenceId?: string | null;
    readonly sendInvitationsFrom?: string;
    readonly sendInvitationsTo?: readonly string[];
  },
): Promise<CalendarEventDocument> {
  const query: {
    scope?: CalendarEventEditScope;
    recurrence_id?: string;
    send_invitations_from?: string;
    send_invitations_to?: string[];
  } = {};
  if (options?.scope) query.scope = options.scope;
  if (options?.recurrenceId && options.scope && options.scope !== 'series') {
    query.recurrence_id = options.recurrenceId;
  }
  if (options?.sendInvitationsFrom) {
    query.send_invitations_from = options.sendInvitationsFrom;
    if (options.sendInvitationsTo && options.sendInvitationsTo.length > 0) {
      query.send_invitations_to = [...options.sendInvitationsTo];
    }
  }
  const result = await apiClient.PATCH('/api/v1/calendar/events/{id}', {
    body,
    params: {
      path: { id: eventId },
      header: options?.ifMatch ? { 'If-Match': options.ifMatch } : {},
      ...(Object.keys(query).length > 0 ? { query } : {}),
    },
  });
  return requireData(result);
}

/** Deletes a Calendar event online (`DELETE /api/v1/calendar/events/{id}`). */
export async function deleteCalendarEvent(
  apiClient: OutpostApiClient,
  eventId: string,
  options?: {
    readonly ifMatch?: string | null;
    readonly scope?: CalendarEventEditScope;
    readonly recurrenceId?: string | null;
    readonly followingTasksAction?: CalendarFollowingTasksDeleteAction;
    readonly sendInvitationsFrom?: string;
    readonly sendInvitationsTo?: readonly string[];
  },
): Promise<{ readonly trashId: string | null }> {
  const query: {
    scope?: CalendarEventEditScope;
    recurrence_id?: string;
    following_tasks_action?: CalendarFollowingTasksDeleteAction;
    send_invitations_from?: string;
    send_invitations_to?: string[];
  } = {};
  if (options?.scope) query.scope = options.scope;
  if (options?.recurrenceId && options.scope && options.scope !== 'series') {
    query.recurrence_id = options.recurrenceId;
  }
  if (options?.followingTasksAction) {
    query.following_tasks_action = options.followingTasksAction;
  }
  if (options?.sendInvitationsFrom) {
    query.send_invitations_from = options.sendInvitationsFrom;
    if (options.sendInvitationsTo && options.sendInvitationsTo.length > 0) {
      query.send_invitations_to = [...options.sendInvitationsTo];
    }
  }
  const result = await apiClient.DELETE('/api/v1/calendar/events/{id}', {
    params: {
      path: { id: eventId },
      header: options?.ifMatch ? { 'If-Match': options.ifMatch } : {},
      ...(Object.keys(query).length > 0 ? { query } : {}),
    },
  });
  checkResponse(result);
  const trashId = result.response?.headers?.get?.('X-Outpost-Trash-Id')?.trim() || null;
  return { trashId };
}

/** Answers a Calendar invitation online (`POST /api/v1/calendar/events/{id}/response`). */
export async function respondToCalendarEvent(
  apiClient: OutpostApiClient,
  eventId: string,
  body: CalendarRespondEventBody,
  options?: {
    readonly ifMatch?: string | null;
    readonly idempotencyKey?: string;
  },
): Promise<CalendarEventDocument> {
  const header: { 'If-Match'?: string; 'Idempotency-Key'?: string } = {};
  if (options?.ifMatch) header['If-Match'] = options.ifMatch;
  if (options?.idempotencyKey) header['Idempotency-Key'] = options.idempotencyKey;
  const result = await apiClient.POST('/api/v1/calendar/events/{id}/response', {
    body,
    params: {
      path: { id: eventId },
      ...(Object.keys(header).length > 0 ? { header } : {}),
    },
  });
  return requireData(result);
}

/** Proposes a new time for a Calendar invitation online (`POST /api/v1/calendar/events/{id}/counter`). */
export async function counterCalendarEvent(
  apiClient: OutpostApiClient,
  eventId: string,
  body: CalendarCounterEventBody,
  options?: { readonly ifMatch?: string | null },
): Promise<CalendarEventDocument> {
  const result = await apiClient.POST('/api/v1/calendar/events/{id}/counter', {
    body,
    params: {
      path: { id: eventId },
      header: options?.ifMatch ? { 'If-Match': options.ifMatch } : {},
    },
  });
  return requireData(result);
}

/** Duplicates an event or series into a target writable Calendar (`POST /api/v1/calendar/events/{id}/duplicate`). */
export async function duplicateCalendarEvent(
  apiClient: OutpostApiClient,
  eventId: string,
  calendarId: string,
  options?: { readonly ifMatch?: string | null; readonly idempotencyKey?: string },
): Promise<CalendarEventDocument> {
  const header: { 'If-Match'?: string; 'Idempotency-Key': string } = {
    'Idempotency-Key': options?.idempotencyKey ?? newIdempotencyKey(),
    ...(options?.ifMatch ? { 'If-Match': options.ifMatch } : {}),
  };
  const result = await apiClient.POST('/api/v1/calendar/events/{id}/duplicate', {
    body: { calendar_id: calendarId },
    params: {
      path: { id: eventId },
      header,
    },
  });
  return requireData(result);
}

/** Downloads an event or series as canonical `.ics` text (`GET /api/v1/calendar/events/{id}/export`). */
export async function exportCalendarEventIcs(
  apiClient: OutpostApiClient,
  eventId: string,
): Promise<string> {
  const result = await apiClient.GET('/api/v1/calendar/events/{id}/export', {
    params: { path: { id: eventId } },
    parseAs: 'text',
  });
  checkResponse(result);
  if (typeof result.data === 'string' && result.data.trim().length > 0) {
    return result.data;
  }
  return result.response.text();
}

/**
 * Looks up Contact photos for Calendar event organizer & attendees via Wave 1's
 * `lookupMailSenderPhotosBatch` (`/api/v1/mail/sender-photos`).
 */
export async function fetchCalendarAttendeePhotos(
  apiClient: OutpostApiClient,
  addresses: readonly string[],
  signal?: AbortSignal,
): Promise<SenderPhotoRecord> {
  const seen = new Set<string>();
  const batchItems: { readonly from: { readonly address: string }; readonly latestMessageId: string }[] = [];
  for (const raw of addresses) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    batchItems.push({
      from: { address: trimmed },
      latestMessageId: '',
    });
  }
  if (batchItems.length === 0) {
    return EMPTY_SENDER_PHOTOS;
  }
  return lookupMailSenderPhotosBatch(apiClient, batchItems, signal);
}

function normalizeOrganizerEmailKey(email: string): string {
  const trimmed = email.trim();
  const at = trimmed.lastIndexOf('@') + 1;
  return at > 0 ? trimmed.slice(0, at) + trimmed.slice(at).toLowerCase() : trimmed.toLowerCase();
}

/**
 * Filters sendable Mail Identities for emailing Calendar invitations.
 * When `organizer` is present on an existing event, only identities matching
 * that organizer address are eligible (web parity with `useInvitationSenders`).
 */
export function filterSendingIdentitiesForOrganizer(
  identities: readonly CalendarSendingIdentity[],
  organizer?: string | null,
): readonly CalendarSendingIdentity[] {
  const trimmed = organizer?.trim();
  if (!trimmed) {
    return identities;
  }
  const targetKey = normalizeOrganizerEmailKey(trimmed);
  return identities.filter(
    (identity) => normalizeOrganizerEmailKey(identity.email) === targetKey,
  );
}

/** Fetches active Mail Sending Identities capable of emailing Calendar invitations. */
export async function fetchCalendarSendingIdentities(
  apiClient: OutpostApiClient,
  signal?: AbortSignal,
): Promise<readonly CalendarSendingIdentity[]> {
  try {
    const [accountsRes, identitiesRes] = await Promise.all([
      apiClient.GET('/api/v1/mail/accounts', { signal }),
      apiClient.GET('/api/v1/mail/identities', { signal }),
    ]);
    const accounts = accountsRes.response.ok ? (accountsRes.data?.items ?? []) : [];
    const identities = identitiesRes.response.ok ? (identitiesRes.data?.items ?? []) : [];
    const sendableAccountIds = new Set(
      accounts
        .filter((acc) => acc.has_smtp && acc.state === 'ready')
        .map((acc) => acc.id),
    );
    if (sendableAccountIds.size === 0) {
      return [];
    }
    return identities
      .filter((identity) => sendableAccountIds.has(identity.account_id))
      .map((identity) => ({
        id: identity.id,
        accountId: identity.account_id,
        email: identity.email,
        displayName: identity.display_name,
        isPrimary: Boolean(identity.is_primary),
      }));
  } catch {
    return [];
  }
}

export function useCalendarEventDetailQuery(
  apiClient: OutpostApiClient | null,
  eventId: string | null | undefined,
  options?: {
    readonly recurrenceId?: string | null;
    readonly enabled?: boolean;
    readonly cacheStore?: CacheStore | null;
    readonly isOffline?: boolean;
  },
): UseQueryResult<CalendarEventDocument, Error> {
  const cacheStore = options?.cacheStore ?? null;
  const explicitOffline = Boolean(options?.isOffline);
  const enabled =
    (Boolean(apiClient) || Boolean(cacheStore)) &&
    Boolean(eventId) &&
    (options?.enabled ?? true);

  return useQuery({
    queryKey: CALENDAR_QUERY_KEYS.eventDetail(eventId ?? '', options?.recurrenceId),
    enabled,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    queryFn: async ({ signal }) => {
      const readCachedDetail = async (): Promise<CalendarEventDocument | null> => {
        if (!cacheStore || typeof cacheStore.withDatabase !== 'function') {
          return null;
        }
        const exact = await getCachedCalendarEvent<CalendarEventDocument>(
          cacheStore,
          eventId!,
          options?.recurrenceId ?? '',
        ).catch(() => null);
        if (exact?.payload) {
          return exact.payload;
        }
        if (options?.recurrenceId) {
          const master = await getCachedCalendarEvent<CalendarEventDocument>(
            cacheStore,
            eventId!,
            '',
          ).catch(() => null);
          if (master?.payload) {
            return master.payload;
          }
        }
        return null;
      };

      const offline = isEffectivelyOffline(explicitOffline);
      if (offline || !apiClient) {
        const cached = await readCachedDetail();
        if (cached) {
          return cached;
        }
        throw new Error('Event details are not available offline.');
      }

      try {
        return await fetchCalendarEventDetail(apiClient, eventId!, {
          recurrenceId: options?.recurrenceId,
          signal,
          cacheStore,
        });
      } catch (err) {
        if (isCalendarNetworkFallbackError(err, explicitOffline)) {
          const cached = await readCachedDetail();
          if (cached) {
            return cached;
          }
        }
        throw err;
      }
    },
  });
}

export function useCalendarAttendeePhotosQuery(
  apiClient: OutpostApiClient | null,
  addresses: readonly string[],
  enabled = true,
): UseQueryResult<SenderPhotoRecord, Error> {
  const normalized = useMemo(() => {
    const unique = Array.from(
      new Set(
        addresses
          .map((addr) => addr.trim().toLowerCase())
          .filter((addr) => addr.length > 0),
      ),
    ).sort();
    return unique;
  }, [addresses]);
  const key = normalized.join('|');
  return useQuery({
    queryKey: CALENDAR_QUERY_KEYS.attendeePhotos(key),
    enabled: Boolean(apiClient) && enabled && normalized.length > 0,
    queryFn: ({ signal }) => fetchCalendarAttendeePhotos(apiClient!, normalized, signal),
  });
}

export function useCalendarSendingIdentitiesQuery(
  apiClient: OutpostApiClient | null,
  enabled = true,
): UseQueryResult<readonly CalendarSendingIdentity[], Error> {
  return useQuery({
    queryKey: CALENDAR_QUERY_KEYS.sendingIdentities,
    enabled: Boolean(apiClient) && enabled,
    queryFn: ({ signal }) => fetchCalendarSendingIdentities(apiClient!, signal),
  });
}

function isEffectivelyOffline(explicitOffline?: boolean): boolean {
  return Boolean(explicitOffline) || !onlineManager.isOnline();
}

function isCalendarNetworkFallbackError(error: unknown, explicitOffline?: boolean): boolean {
  if (isEffectivelyOffline(explicitOffline)) {
    return true;
  }
  return !isAPIError(error) && !isAbortError(error);
}

function occurrenceDedupeKey(item: Pick<CalendarEventResource, 'id' | 'recurrence_id' | 'start'>): string {
  return `${item.id}::${item.recurrence_id ?? ''}::${item.start}`;
}

/**
 * Merges primary and secondary occurrence lists, deduplicating by
 * `(id, recurrence_id, start)` while preserving richer primary items first.
 */
export function mergeCalendarOccurrences(
  primary: readonly CalendarEventResource[],
  secondary: readonly CalendarEventResource[],
): readonly CalendarEventResource[] {
  if (secondary.length === 0) {
    return primary;
  }
  if (primary.length === 0) {
    return secondary;
  }
  const seen = new Set<string>();
  const out: CalendarEventResource[] = [];
  for (const item of primary) {
    const key = occurrenceDedupeKey(item);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  for (const item of secondary) {
    const key = occurrenceDedupeKey(item);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

/**
 * Scans TanStack `QueryClient` for cached `['calendar', 'occurrences', cachedStart, cachedEnd, ...]`
 * windows overlapping `[start, end)` and filters/deduplicates occurrences for the requested range.
 * Returns `null` when no overlapping cached window covers the range.
 */
export function collectOverlappingCachedOccurrences(
  queryClient: QueryClient,
  options: {
    readonly start: string;
    readonly end: string;
    readonly timezone: string;
  },
): CalendarOccurrencesRangeResult | null {
  const { start, end, timezone } = options;
  if (!isValidCivilDate(start) || !isValidCivilDate(end) || start >= end) {
    return null;
  }
  const entries = queryClient.getQueriesData<CalendarOccurrencesRangeResult>({
    queryKey: CALENDAR_QUERY_KEYS.occurrencesRoot,
  });
  let fullyCovered = false;
  const rawCollected: CalendarEventResource[] = [];

  for (const [key, data] of entries) {
    if (!data || !Array.isArray(key) || key.length < 4) {
      continue;
    }
    const cachedStart = typeof key[2] === 'string' ? key[2] : '';
    const cachedEnd = typeof key[3] === 'string' ? key[3] : '';
    if (!isValidCivilDate(cachedStart) || !isValidCivilDate(cachedEnd)) {
      continue;
    }
    if (cachedStart >= end || cachedEnd <= start) {
      continue;
    }
    if (cachedStart <= start && cachedEnd >= end) {
      fullyCovered = true;
    }
    if (Array.isArray(data.items) && data.items.length > 0) {
      rawCollected.push(...data.items);
    }
  }

  const filtered = filterOccurrencesForRange(rawCollected, start, end, timezone);
  if (filtered.length > 0) {
    return { items: filtered, incomplete: false };
  }
  return fullyCovered ? { items: [], incomplete: false } : null;
}

/**
 * Scans TanStack `QueryClient` for cached `['calendar-birthdays', cachedFrom, cachedTo]`
 * windows overlapping `[from, to]`.
 */
export function collectOverlappingCachedBirthdays(
  queryClient: QueryClient,
  options: { readonly from: string; readonly to: string },
): readonly BirthdayOccurrence[] | null {
  const { from, to } = options;
  if (!isValidCivilDate(from) || !isValidCivilDate(to) || from > to) {
    return null;
  }
  const entries = queryClient.getQueriesData<readonly BirthdayOccurrence[]>({
    queryKey: CALENDAR_QUERY_KEYS.birthdaysRoot,
  });
  let fullyCovered = false;
  const seen = new Set<string>();
  const matched: BirthdayOccurrence[] = [];

  for (const [key, data] of entries) {
    if (!Array.isArray(data) || !Array.isArray(key) || key.length < 3) {
      continue;
    }
    const cachedFrom = typeof key[1] === 'string' ? key[1] : '';
    const cachedTo = typeof key[2] === 'string' ? key[2] : '';
    if (!isValidCivilDate(cachedFrom) || !isValidCivilDate(cachedTo)) {
      continue;
    }
    if (cachedFrom > to || cachedTo < from) {
      continue;
    }
    if (cachedFrom <= from && cachedTo >= to) {
      fullyCovered = true;
    }
    for (const item of data) {
      if (item.date >= from && item.date <= to) {
        const dedupeKey = `${item.contact_id}::${item.date}`;
        if (!seen.has(dedupeKey)) {
          seen.add(dedupeKey);
          matched.push(item);
        }
      }
    }
  }

  if (matched.length > 0) {
    return matched;
  }
  return fullyCovered ? [] : null;
}

/**
 * Scans TanStack `QueryClient` for cached `['tasks', 'calendar', cachedFrom, cachedTo, ...]`
 * windows overlapping `[from, to]`.
 */
export function collectOverlappingCachedTasks(
  queryClient: QueryClient,
  options: { readonly from: string; readonly to: string },
): readonly CalendarTaskResource[] | null {
  const { from, to } = options;
  if (!isValidCivilDate(from) || !isValidCivilDate(to) || from > to) {
    return null;
  }
  const entries = queryClient.getQueriesData<readonly CalendarTaskResource[]>({
    queryKey: ['tasks', 'calendar'],
  });
  let fullyCovered = false;
  const seen = new Set<string>();
  const matched: CalendarTaskResource[] = [];

  const taskMatchesRange = (task: CalendarTaskResource): boolean => {
    if (task.due_date && task.due_date >= from && task.due_date <= to) {
      return true;
    }
    return Boolean(
      task.subtasks?.some((sub) => sub.due_date && sub.due_date >= from && sub.due_date <= to),
    );
  };

  for (const [key, data] of entries) {
    if (!Array.isArray(data) || !Array.isArray(key) || key.length < 4) {
      continue;
    }
    const cachedFrom = typeof key[2] === 'string' ? key[2] : '';
    const cachedTo = typeof key[3] === 'string' ? key[3] : '';
    if (!isValidCivilDate(cachedFrom) || !isValidCivilDate(cachedTo)) {
      continue;
    }
    if (cachedFrom > to || cachedTo < from) {
      continue;
    }
    if (cachedFrom <= from && cachedTo >= to) {
      fullyCovered = true;
    }
    for (const task of data) {
      if (!seen.has(task.id) && taskMatchesRange(task)) {
        seen.add(task.id);
        matched.push(task);
      }
    }
  }

  if (matched.length > 0) {
    return matched;
  }
  return fullyCovered ? [] : null;
}

interface RawCachedCalendarRow extends SqliteRow {
  readonly calendar_id: string;
  readonly calendar_name: string;
}

export const CALENDAR_CACHED_CALENDARS_KEY = 'calendar:cached:calendars';
const CALENDAR_DAY_MS = 24 * 60 * 60 * 1000;

interface CachedCalendarsEnvelope {
  readonly calendars: readonly CalendarResource[];
  readonly cachedAt: string;
}

/**
 * Persists the full `CalendarResource[]` list into `cache_values` so an unvisited
 * Calendar tab opens with real colors, visibility, and read-only flags while offline.
 * Returns `false` if halted by a disk-full error.
 */
export async function writeCachedCalendarsToDb(
  cacheStore: CacheStore,
  calendars: readonly CalendarResource[],
  options?: { readonly diskFullGuard?: DiskFullGuard; readonly now?: string },
): Promise<boolean> {
  if (typeof cacheStore.setValue !== 'function') {
    return true;
  }
  const now = options?.now ?? new Date().toISOString();
  const payload: CachedCalendarsEnvelope = { calendars, cachedAt: now };
  const write = () => cacheStore.setValue(CALENDAR_CACHED_CALENDARS_KEY, payload, now);
  if (options?.diskFullGuard) {
    const res = await options.diskFullGuard.run(write);
    return res.ok;
  }
  const res = await runWithDiskFullGuard(write);
  return res.ok;
}

/**
 * Converts a live `CalendarEventResource` into a `calendar_cached_occurrences`
 * bulk-cache row with deterministic epoch-ms bounds for range indexing.
 */
export function toCalendarCachedOccurrenceInput(
  item: CalendarEventResource,
  timezone: string,
): CalendarCachedOccurrenceInput {
  const rawStart = item.start.trim();
  const rawEnd = item.end.trim();
  const allDay = isValidCivilDate(rawStart);

  let startMs: number;
  let endMs: number;
  if (allDay) {
    startMs = Date.parse(`${rawStart}T00:00:00.000Z`);
    endMs = isValidCivilDate(rawEnd)
      ? Date.parse(`${rawEnd}T00:00:00.000Z`)
      : startMs + CALENDAR_DAY_MS;
  } else if (ZONED_TIMESTAMP_SUFFIX_RE.test(rawStart)) {
    startMs = Date.parse(rawStart);
    endMs = ZONED_TIMESTAMP_SUFFIX_RE.test(rawEnd) ? Date.parse(rawEnd) : startMs + 1;
  } else {
    const zone = item.start_zone?.trim() || timezone;
    let parsedStart = Number.NaN;
    let parsedEnd = Number.NaN;
    try {
      parsedStart = wallClockToInstant(rawStart, zone);
      parsedEnd = rawEnd ? wallClockToInstant(rawEnd, zone) : Number.NaN;
    } catch {
      parsedStart = Number.NaN;
      parsedEnd = Number.NaN;
    }
    startMs = Number.isFinite(parsedStart) ? parsedStart : Date.parse(`${rawStart}Z`);
    endMs = Number.isFinite(parsedEnd)
      ? parsedEnd
      : rawEnd
        ? Date.parse(`${rawEnd}Z`)
        : startMs + 1;
  }

  const safeStartMs = Number.isFinite(startMs) ? Math.floor(startMs) : 0;
  const safeEndMs =
    Number.isFinite(endMs) && endMs > safeStartMs ? Math.floor(endMs) : safeStartMs + 1;

  return {
    eventId: item.id,
    recurrenceId: item.recurrence_id ?? '',
    calendarId: item.calendar_id,
    startIso: rawStart,
    endIso: rawEnd || rawStart,
    startMs: safeStartMs,
    endMs: safeEndMs,
    allDay,
    payload: item,
    etag: item.etag || null,
  };
}

/**
 * Reads cached Calendars from `cache.db`: prefers the full-fidelity list persisted
 * in `cache_values` (`calendar:cached:calendars`), falling back to distinct calendars
 * observed in `calendar_search_items` for legacy/partial caches.
 */
export async function readCachedCalendarsFromDb(
  cacheStore: CacheStore,
): Promise<readonly CalendarResource[]> {
  if (typeof cacheStore.getValue === 'function') {
    const stored = await cacheStore
      .getValue<CachedCalendarsEnvelope | readonly CalendarResource[]>(
        CALENDAR_CACHED_CALENDARS_KEY,
      )
      .catch(() => null);
    if (Array.isArray(stored)) {
      return stored;
    }
    if (stored && typeof stored === 'object' && 'calendars' in stored && Array.isArray(stored.calendars)) {
      return stored.calendars;
    }
  }

  return cacheStore.withDatabase(async (db) => {
    const rows = await db.getAll<RawCachedCalendarRow>(
      `SELECT calendar_id, MAX(calendar_name) AS calendar_name
       FROM calendar_search_items
       WHERE calendar_id <> ''
       GROUP BY calendar_id
       ORDER BY calendar_name ASC, calendar_id ASC`,
    );
    return rows.map((row, idx) => ({
      id: row.calendar_id,
      name: row.calendar_name.trim() || 'Calendar',
      slug: row.calendar_id,
      color:
        CALENDAR_COLOR_PALETTE[idx % CALENDAR_COLOR_PALETTE.length]?.color ??
        DEFAULT_CALENDAR_COLOR,
      order: idx,
      hidden: false,
      read_only: false,
      dav_exposed: false,
      etag: '',
    }));
  });
}

interface RawCachedOccurrenceRow extends SqliteRow {
  readonly event_id: string;
  readonly recurrence_id: string;
  readonly calendar_id: string;
  readonly summary: string;
  readonly location: string;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly wall_start: string;
  readonly wall_end: string;
  readonly timezone: string;
  readonly all_day: number;
  readonly recurring: number;
  readonly etag: string | null;
}

const ZONED_TIMESTAMP_SUFFIX_RE = /(Z|[+-]\d{2}:?\d{2})$/i;

/**
 * Reads persisted Calendar occurrences from `cache.db`: prefers full-fidelity
 * indexed rows in `calendar_cached_occurrences` (`#1326`), merged with legacy
 * `calendar_search_items` rows, using a ±2-day SQL pre-filter (covering all UTC
 * offsets and multi-day spans) and filtering cleanly to `[start, end)` in `timezone`.
 */
export async function readCachedOccurrencesFromDb(
  cacheStore: CacheStore,
  options: {
    readonly start: string;
    readonly end: string;
    readonly timezone: string;
  },
): Promise<CalendarOccurrencesRangeResult> {
  if (
    !isValidCivilDate(options.start) ||
    !isValidCivilDate(options.end) ||
    options.start >= options.end
  ) {
    return { items: [], incomplete: false };
  }
  const sqlStart = addCivilDays(options.start, -2);
  const sqlEnd = addCivilDays(options.end, 2);

  let bulkItems: readonly CalendarEventResource[] = [];
  if (typeof cacheStore.withDatabase === 'function') {
    const startMs = Date.parse(`${sqlStart}T00:00:00.000Z`);
    const endMs = Date.parse(`${sqlEnd}T00:00:00.000Z`);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      const bulkRecords = await listCachedCalendarOccurrences<CalendarEventResource>(cacheStore, {
        startMs,
        endMs,
      }).catch(() => []);
      if (bulkRecords.length > 0) {
        bulkItems = filterOccurrencesForRange(
          bulkRecords.map((rec) => rec.payload),
          options.start,
          options.end,
          options.timezone,
        );
      }
    }
  }

  const rows = await cacheStore.withDatabase((db) =>
    db.getAll<RawCachedOccurrenceRow>(
      `SELECT
        event_id,
        recurrence_id,
        calendar_id,
        summary,
        location,
        starts_at,
        ends_at,
        wall_start,
        wall_end,
        timezone,
        all_day,
        recurring,
        etag
       FROM calendar_search_items
       WHERE (starts_at <> '' OR wall_start <> '')
         AND (
           (starts_at <> '' AND substr(starts_at, 1, 10) < ? AND (ends_at = '' OR substr(ends_at, 1, 10) >= ?))
           OR (wall_start <> '' AND substr(wall_start, 1, 10) < ? AND (wall_end = '' OR substr(wall_end, 1, 10) >= ?))
         )
       ORDER BY starts_at ASC, event_id ASC`,
      [sqlEnd, sqlStart, sqlEnd, sqlStart],
    ),
  );

  // If a recurring series has both a cached master row (recurrence_id = '') and concrete
  // occurrence rows (recurrence_id <> ''), omit the master row so the series start date
  // never renders twice offline.
  const recurringEventsWithInstances = new Set<string>();
  for (const row of rows) {
    if (row.recurring === 1 && row.recurrence_id.trim() !== '') {
      recurringEventsWithInstances.add(row.event_id);
    }
  }

  const mapped: CalendarEventResource[] = [];
  for (const row of rows) {
    if (
      row.recurring === 1 &&
      row.recurrence_id.trim() === '' &&
      recurringEventsWithInstances.has(row.event_id)
    ) {
      continue;
    }
    const isAllDay = row.all_day === 1 || isValidCivilDate(row.starts_at.trim());
    const start = isAllDay
      ? isValidCivilDate(row.wall_start.slice(0, 10))
        ? row.wall_start.slice(0, 10)
        : row.starts_at.slice(0, 10)
      : row.starts_at.trim() || row.wall_start.trim();
    if (!start) {
      continue;
    }
    const end = isAllDay
      ? isValidCivilDate(row.wall_end.slice(0, 10))
        ? row.wall_end.slice(0, 10)
        : isValidCivilDate(row.ends_at.slice(0, 10))
          ? row.ends_at.slice(0, 10)
          : addCivilDays(start, 1)
      : row.ends_at.trim() || row.wall_end.trim() || start;

    // Only attach `start_zone` for floating/unresolved starts so zoned UTC instants
    // do not show spurious "Event time zone" notes offline when details were cached.
    const includeStartZone =
      Boolean(row.timezone) && !isAllDay && !ZONED_TIMESTAMP_SUFFIX_RE.test(start);

    mapped.push({
      id: row.event_id,
      calendar_id: row.calendar_id,
      summary: row.summary,
      start,
      end,
      ...(includeStartZone ? { start_zone: row.timezone } : {}),
      ...(row.recurrence_id ? { recurrence_id: row.recurrence_id } : {}),
      editable_start: true,
      recurring: row.recurring === 1,
      etag: row.etag ?? '',
      ...(row.location
        ? {
            occurrence_details: {
              location: row.location,
              alarm_offsets: null,
              attendees: null,
              availability: 'busy' as const,
              other_alarms: 0,
              wall_start: row.wall_start || start,
            },
          }
        : {}),
    });
  }

  const fromSearch = filterOccurrencesForRange(mapped, options.start, options.end, options.timezone);
  return {
    items: mergeCalendarOccurrences(bulkItems, fromSearch),
    incomplete: false,
  };
}

interface RawCachedTaskRow extends SqliteRow {
  readonly task_id: string;
  readonly task_number: number;
  readonly task_ref: string;
  readonly parent_id: string | null;
  readonly parent_title: string;
  readonly column_id: string;
  readonly title: string;
  readonly description: string;
  readonly priority: string;
  readonly due_date: string | null;
  readonly due_time: string | null;
  readonly return_date: string | null;
  readonly completed_at: string | null;
  readonly archived_at: string | null;
  readonly deleted_at: string | null;
  readonly has_recurrence: number;
  readonly etag: string | null;
  readonly updated_at: string;
}

/**
 * Reads persisted Tasks due in `[from, to]` from `cache.db`'s `tasks_search_items`
 * table for offline `Tasks calendar` fallback.
 */
export async function readCachedCalendarTasksFromDb(
  cacheStore: CacheStore,
  options: { readonly from: string; readonly to: string },
): Promise<readonly CalendarTaskResource[]> {
  if (!isValidCivilDate(options.from) || !isValidCivilDate(options.to) || options.from > options.to) {
    return [];
  }
  const rows = await cacheStore.withDatabase((db) =>
    db.getAll<RawCachedTaskRow>(
      `SELECT
        task_id,
        task_number,
        task_ref,
        parent_id,
        parent_title,
        column_id,
        title,
        description,
        priority,
        due_date,
        due_time,
        return_date,
        completed_at,
        archived_at,
        deleted_at,
        has_recurrence,
        etag,
        updated_at
       FROM tasks_search_items
       WHERE due_date IS NOT NULL
         AND due_date >= ?
         AND due_date <= ?
         AND deleted_at IS NULL
         AND archived_at IS NULL
       ORDER BY due_date ASC, task_id ASC`,
      [options.from, options.to],
    ),
  );

  return rows.map((row) => ({
    id: row.task_id,
    task_number: row.task_number,
    ref: row.task_ref || row.task_id,
    ...(row.parent_id ? { parent_id: row.parent_id } : {}),
    ...(row.parent_title ? { parent_title: row.parent_title } : {}),
    column_id: row.column_id,
    title: row.title,
    description: row.description,
    priority: (row.priority || 'none') as CalendarTaskResource['priority'],
    ...(row.due_date ? { due_date: row.due_date } : {}),
    ...(row.due_time ? { due_time: row.due_time } : {}),
    ...(row.return_date ? { return_date: row.return_date } : {}),
    ...(row.completed_at ? { completed_at: row.completed_at } : {}),
    position: 'a0',
    has_recurrence: row.has_recurrence === 1,
    created_at: row.updated_at || '',
    updated_at: row.updated_at || '',
    version: 1,
    etag: row.etag ?? '',
  }));
}

export function useCalendarSyncConnectionsQuery(
  apiClient: OutpostApiClient | null,
  enabledOrOptions:
    | boolean
    | {
        readonly enabled?: boolean;
        readonly isOffline?: boolean;
        readonly cacheStore?: CacheStore | null;
      } = true,
): UseQueryResult<readonly CalendarSyncConnection[], Error> {
  const queryClient = useQueryClient();
  const enabled = typeof enabledOrOptions === 'boolean' ? enabledOrOptions : (enabledOrOptions.enabled ?? true);
  const explicitOffline = typeof enabledOrOptions === 'boolean' ? false : Boolean(enabledOrOptions.isOffline);
  const cacheStore = typeof enabledOrOptions === 'boolean' ? null : (enabledOrOptions.cacheStore ?? null);
  return useQuery({
    queryKey: CALENDAR_QUERY_KEYS.syncConnections,
    enabled: Boolean(apiClient) && enabled,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    queryFn: async ({ signal }) => {
      const cached = queryClient.getQueryData<readonly CalendarSyncConnection[]>(
        CALENDAR_QUERY_KEYS.syncConnections,
      );
      if (isEffectivelyOffline(explicitOffline) && (cached !== undefined || Boolean(cacheStore))) {
        return cached ?? [];
      }
      try {
        return await fetchCalendarSyncConnections(apiClient!, { signal });
      } catch (err) {
        if (isCalendarNetworkFallbackError(err, explicitOffline)) {
          return cached ?? [];
        }
        throw err;
      }
    },
  });
}

export function useCalendarTrashQuery(
  apiClient: OutpostApiClient | null,
  enabled = true,
): UseInfiniteQueryResult<InfiniteData<CalendarTrashPageResult, string | undefined>, Error> {
  return useInfiniteQuery({
    queryKey: CALENDAR_QUERY_KEYS.trash,
    enabled: Boolean(apiClient) && enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      fetchCalendarTrashPage(apiClient!, { cursor: pageParam, signal }),
    getNextPageParam: (page) => (page.hasMore && page.nextCursor ? page.nextCursor : undefined),
  });
}

export function useCalendarCollectionTrashQuery(
  apiClient: OutpostApiClient | null,
  capabilities: CapabilitySource,
  enabled = true,
): UseQueryResult<CalendarCollectionTrashListBody, Error> {
  const supported = supportsCalendarTrash(capabilities);
  return useQuery({
    queryKey: [...CALENDAR_QUERY_KEYS.calendarTrash, supported ? 'enabled' : 'disabled'],
    enabled: Boolean(apiClient) && enabled && supported,
    queryFn: () => fetchCalendarCollectionTrashListIfSupported(apiClient!, capabilities),
  });
}

export interface UseCalendarCalendarsQueryOptions {
  readonly enabled?: boolean;
  readonly isOffline?: boolean;
  readonly cacheStore?: CacheStore | null;
}

export function useCalendarCalendarsQuery(
  apiClient: OutpostApiClient | null,
  enabledOrOptions: boolean | UseCalendarCalendarsQueryOptions = true,
): UseQueryResult<readonly CalendarResource[], Error> {
  const queryClient = useQueryClient();
  const enabled =
    typeof enabledOrOptions === 'boolean' ? enabledOrOptions : (enabledOrOptions.enabled ?? true);
  const explicitOffline =
    typeof enabledOrOptions === 'boolean' ? false : Boolean(enabledOrOptions.isOffline);
  const cacheStore =
    typeof enabledOrOptions === 'boolean' ? null : (enabledOrOptions.cacheStore ?? null);

  return useQuery({
    queryKey: CALENDAR_QUERY_KEYS.calendars,
    enabled: (Boolean(apiClient) || Boolean(cacheStore)) && enabled,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    queryFn: async ({ signal }) => {
      const cached = queryClient.getQueryData<readonly CalendarResource[]>(
        CALENDAR_QUERY_KEYS.calendars,
      );
      const offline = isEffectivelyOffline(explicitOffline);
      if (offline) {
        if (cached && cached.length > 0) {
          return cached;
        }
        if (cacheStore) {
          const fromDb = await readCachedCalendarsFromDb(cacheStore).catch(() => []);
          if (fromDb.length > 0) {
            return fromDb;
          }
          return cached ?? [];
        }
      }
      if (!apiClient) {
        if (cacheStore) {
          return readCachedCalendarsFromDb(cacheStore).catch(() => cached ?? []);
        }
        return cached ?? [];
      }
      try {
        const calendars = await fetchCalendars(apiClient, { signal });
        if (cacheStore) {
          await writeCachedCalendarsToDb(cacheStore, calendars).catch(() => undefined);
        }
        return calendars;
      } catch (err) {
        if (isCalendarNetworkFallbackError(err, explicitOffline)) {
          if (cached && cached.length > 0) {
            return cached;
          }
          if (cacheStore) {
            const fromDb = await readCachedCalendarsFromDb(cacheStore).catch(() => []);
            if (fromDb.length > 0) {
              return fromDb;
            }
          }
          if (offline) {
            return cached ?? [];
          }
        }
        throw err;
      }
    },
  });
}

export function useCalendarPreferencesQuery(
  apiClient: OutpostApiClient | null,
  enabledOrOptions:
    | boolean
    | {
        readonly enabled?: boolean;
        readonly isOffline?: boolean;
        readonly cacheStore?: CacheStore | null;
      } = true,
): UseQueryResult<ServerPreferences, Error> {
  const queryClient = useQueryClient();
  const enabled =
    typeof enabledOrOptions === 'boolean' ? enabledOrOptions : (enabledOrOptions.enabled ?? true);
  const explicitOffline =
    typeof enabledOrOptions === 'boolean' ? false : Boolean(enabledOrOptions.isOffline);
  const cacheStore =
    typeof enabledOrOptions === 'boolean' ? null : (enabledOrOptions.cacheStore ?? null);

  return useQuery({
    queryKey: CALENDAR_QUERY_KEYS.preferences,
    enabled: Boolean(apiClient) && enabled && !(explicitOffline && Boolean(cacheStore)),
    networkMode: 'always',
    refetchOnReconnect: 'always',
    queryFn: async ({ signal }) => {
      const cached = queryClient.getQueryData<ServerPreferences>(CALENDAR_QUERY_KEYS.preferences);
      if (isEffectivelyOffline(explicitOffline) && cached !== undefined) {
        return cached;
      }
      try {
        return await fetchCalendarPreferences(apiClient!, { signal });
      } catch (err) {
        if (isCalendarNetworkFallbackError(err, explicitOffline) && cached !== undefined) {
          return cached;
        }
        throw err;
      }
    },
  });
}

export function useCalendarOccurrencesQuery(
  apiClient: OutpostApiClient | null,
  options: {
    readonly start: string;
    readonly end: string;
    readonly timezone: string;
    readonly cacheStore?: CacheStore | null;
    readonly calendarNameById?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
    readonly isOffline?: boolean;
    readonly enabled?: boolean;
  },
): UseQueryResult<CalendarOccurrencesRangeResult, Error> {
  const queryClient = useQueryClient();
  const {
    start,
    end,
    timezone,
    cacheStore,
    calendarNameById,
    isOffline = false,
    enabled = true,
  } = options;

  return useQuery({
    queryKey: CALENDAR_QUERY_KEYS.occurrences(start, end, timezone),
    enabled:
      (Boolean(apiClient) || Boolean(cacheStore) || Boolean(isOffline)) &&
      enabled &&
      isValidCivilDate(start) &&
      isValidCivilDate(end) &&
      start < end,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    placeholderData: (previousData) =>
      collectOverlappingCachedOccurrences(queryClient, { start, end, timezone }) ?? previousData,
    queryFn: async ({ signal }) => {
      const readOfflineFallback = async (): Promise<CalendarOccurrencesRangeResult | null> => {
        const overlapping = collectOverlappingCachedOccurrences(queryClient, {
          start,
          end,
          timezone,
        });
        const fromDb = cacheStore
          ? await readCachedOccurrencesFromDb(cacheStore, { start, end, timezone }).catch(
              () => null,
            )
          : null;
        if (!overlapping && !fromDb) {
          return null;
        }
        const merged = mergeCalendarOccurrences(overlapping?.items ?? [], fromDb?.items ?? []);
        if (merged.length > 0) {
          return { items: merged, incomplete: false };
        }
        return overlapping ?? fromDb;
      };

      const offline = isEffectivelyOffline(isOffline);
      if (offline) {
        const fallback = await readOfflineFallback();
        if (fallback && (fallback.items.length > 0 || Boolean(cacheStore) || !apiClient)) {
          return fallback;
        }
        if (!apiClient) {
          return { items: [], incomplete: false };
        }
        try {
          return await fetchCalendarOccurrencesRange(apiClient, {
            start,
            end,
            timezone,
            signal,
            cacheStore,
            calendarNameById,
          });
        } catch {
          return fallback ?? { items: [], incomplete: false };
        }
      }

      if (!apiClient) {
        return (await readOfflineFallback()) ?? { items: [], incomplete: false };
      }

      try {
        return await fetchCalendarOccurrencesRange(apiClient, {
          start,
          end,
          timezone,
          signal,
          cacheStore,
          calendarNameById,
        });
      } catch (err) {
        if (isCalendarNetworkFallbackError(err, isOffline)) {
          const fallback = await readOfflineFallback();
          if (fallback && (fallback.items.length > 0 || Boolean(cacheStore))) {
            return fallback;
          }
        }
        throw err;
      }
    },
  });
}

export function useCalendarBirthdaysQuery(
  apiClient: OutpostApiClient | null,
  options: {
    readonly from: string;
    readonly to: string;
    readonly cacheStore?: CacheStore | null;
    readonly isOffline?: boolean;
    readonly enabled?: boolean;
  },
): UseQueryResult<readonly BirthdayOccurrence[], Error> {
  const queryClient = useQueryClient();
  const { from, to, cacheStore, isOffline = false, enabled = true } = options;

  return useQuery({
    queryKey: CALENDAR_QUERY_KEYS.birthdays(from, to),
    enabled:
      (Boolean(apiClient) || Boolean(isOffline)) &&
      enabled &&
      isValidCivilDate(from) &&
      isValidCivilDate(to) &&
      from <= to,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    placeholderData: (previousData) =>
      collectOverlappingCachedBirthdays(queryClient, { from, to }) ?? previousData,
    queryFn: async ({ signal }) => {
      const offline = isEffectivelyOffline(isOffline);
      const overlapping = collectOverlappingCachedBirthdays(queryClient, { from, to });
      if (offline) {
        if (overlapping && (overlapping.length > 0 || !apiClient)) {
          return overlapping;
        }
        if (cacheStore || !apiClient) {
          return overlapping ?? [];
        }
        try {
          return await fetchBirthdayOccurrencesRange(apiClient, { from, to, signal });
        } catch {
          return overlapping ?? [];
        }
      }
      if (!apiClient) {
        return overlapping ?? [];
      }
      return fetchBirthdayOccurrencesRange(apiClient, { from, to, signal });
    },
  });
}

export function useCalendarTasksQuery(
  apiClient: OutpostApiClient | null,
  options: {
    readonly from: string;
    readonly to: string;
    readonly timezone: string;
    readonly cacheStore?: CacheStore | null;
    readonly isOffline?: boolean;
    readonly enabled?: boolean;
  },
): UseQueryResult<readonly CalendarTaskResource[], Error> {
  const queryClient = useQueryClient();
  const { from, to, timezone, cacheStore, isOffline = false, enabled = true } = options;

  return useQuery({
    queryKey: CALENDAR_QUERY_KEYS.tasks(from, to, timezone),
    enabled:
      (Boolean(apiClient) || Boolean(cacheStore) || Boolean(isOffline)) &&
      enabled &&
      isValidCivilDate(from) &&
      isValidCivilDate(to) &&
      from <= to,
    networkMode: 'always',
    refetchOnReconnect: 'always',
    placeholderData: (previousData) =>
      collectOverlappingCachedTasks(queryClient, { from, to }) ?? previousData,
    queryFn: async ({ signal }) => {
      const readOfflineTasksFallback = async (): Promise<readonly CalendarTaskResource[] | null> => {
        const overlapping = collectOverlappingCachedTasks(queryClient, { from, to });
        const fromDb = cacheStore
          ? await readCachedCalendarTasksFromDb(cacheStore, { from, to }).catch(() => null)
          : null;
        if (!overlapping && !fromDb) {
          return null;
        }
        const seen = new Set<string>();
        const merged: CalendarTaskResource[] = [];
        for (const task of overlapping ?? []) {
          if (!seen.has(task.id)) {
            seen.add(task.id);
            merged.push(task);
          }
        }
        for (const task of fromDb ?? []) {
          if (!seen.has(task.id)) {
            seen.add(task.id);
            merged.push(task);
          }
        }
        if (merged.length > 0) {
          return merged;
        }
        return overlapping ?? fromDb;
      };

      const offline = isEffectivelyOffline(isOffline);
      if (offline) {
        const fallback = await readOfflineTasksFallback();
        if (fallback && (fallback.length > 0 || Boolean(cacheStore) || !apiClient)) {
          return fallback;
        }
        if (!apiClient) {
          return [];
        }
        try {
          return await fetchCalendarTasksRange(apiClient, {
            from,
            to,
            timezone,
            signal,
            cacheStore,
          });
        } catch {
          return fallback ?? [];
        }
      }

      if (!apiClient) {
        return (await readOfflineTasksFallback()) ?? [];
      }

      return fetchCalendarTasksRange(apiClient, {
        from,
        to,
        timezone,
        signal,
        cacheStore,
      });
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Per-device remembered Calendar view store                                  */
/* -------------------------------------------------------------------------- */

export interface CalendarViewPreferences {
  readonly phoneView: CalendarViewMode;
  readonly tabletView: CalendarViewMode;
}

export const CALENDAR_VIEW_PREFERENCES_FILENAME = 'outpost-calendar-view-prefs.json';

export const DEFAULT_CALENDAR_VIEW_PREFERENCES: CalendarViewPreferences = {
  phoneView: 'agenda',
  tabletView: 'week',
};

export interface CalendarViewPreferencesStore {
  readonly filePath: string;
  readonly scope: NormalizedStorageScope;
  read(): Promise<CalendarViewPreferences | null>;
  write(prefs: CalendarViewPreferences): Promise<void>;
  clear(): Promise<void>;
}

function parseCalendarViewPreferencesJson(raw: string): CalendarViewPreferences | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    const phoneView = isCalendarViewMode(rec.phoneView)
      ? resolveCalendarViewForLayout(rec.phoneView, false)
      : DEFAULT_CALENDAR_VIEW_PREFERENCES.phoneView;
    const tabletView = isCalendarViewMode(rec.tabletView)
      ? resolveCalendarViewForLayout(rec.tabletView, true)
      : DEFAULT_CALENDAR_VIEW_PREFERENCES.tabletView;
    return { phoneView, tabletView };
  } catch {
    return null;
  }
}

export function createCalendarViewPreferencesStore(
  layoutOrConfig:
    | Pick<StorageLayout, 'persistentScopeDir' | 'scope'>
    | { readonly roots: StorageRootPaths; readonly scope: StorageScope },
  textFiles: TextFileStore = createExpoTextFileStore(),
): CalendarViewPreferencesStore {
  const resolved =
    'persistentScopeDir' in layoutOrConfig
      ? layoutOrConfig
      : buildStorageLayout(layoutOrConfig.roots, layoutOrConfig.scope);
  const filePath = joinStoragePath(
    resolved.persistentScopeDir,
    CALENDAR_VIEW_PREFERENCES_FILENAME,
  );

  return {
    filePath,
    scope: resolved.scope,
    async read(): Promise<CalendarViewPreferences | null> {
      const raw = await textFiles.readText(filePath);
      if (raw === null) {
        return null;
      }
      return parseCalendarViewPreferencesJson(raw);
    },
    async write(prefs: CalendarViewPreferences): Promise<void> {
      const normalized: CalendarViewPreferences = {
        phoneView: resolveCalendarViewForLayout(prefs.phoneView, false),
        tabletView: resolveCalendarViewForLayout(prefs.tabletView, true),
      };
      await textFiles.writeText(filePath, JSON.stringify(normalized));
    },
    async clear(): Promise<void> {
      await textFiles.deleteFile(filePath);
    },
  };
}

let currentViewPrefs: CalendarViewPreferences = DEFAULT_CALENDAR_VIEW_PREFERENCES;
let boundViewStore: CalendarViewPreferencesStore | null = null;
let viewStoreGeneration = 0;
let viewMutationSeq = 0;
let viewWriteQueue: Promise<void> = Promise.resolve();
let defaultViewTextFiles: TextFileStore | null = null;
const viewPrefListeners = new Set<() => void>();

function getDefaultViewTextFiles(): TextFileStore {
  if (!defaultViewTextFiles) {
    defaultViewTextFiles = createExpoTextFileStore();
  }
  return defaultViewTextFiles;
}

export function setCalendarViewPreferencesTextFileStore(textFiles: TextFileStore | null): void {
  defaultViewTextFiles = textFiles;
}

function notifyViewPrefListeners(): void {
  for (const listener of [...viewPrefListeners]) {
    if (viewPrefListeners.has(listener)) {
      listener();
    }
  }
}

function enqueueViewPrefsPersist(
  targetStore: CalendarViewPreferencesStore | null,
  snapshot: CalendarViewPreferences,
): void {
  if (!targetStore) {
    return;
  }
  const gen = viewStoreGeneration;
  viewWriteQueue = viewWriteQueue.then(async () => {
    if (gen !== viewStoreGeneration) {
      return;
    }
    try {
      await targetStore.write(snapshot);
    } catch {
      // Best-effort local persistence.
    }
  });
}

export function getCalendarViewPreferences(): CalendarViewPreferences {
  return currentViewPrefs;
}

export function setRememberedCalendarView(isTablet: boolean, view: CalendarViewMode): void {
  const normalized = resolveCalendarViewForLayout(view, isTablet);
  if (isTablet) {
    if (currentViewPrefs.tabletView === normalized) return;
    viewMutationSeq += 1;
    currentViewPrefs = { ...currentViewPrefs, tabletView: normalized };
  } else {
    if (currentViewPrefs.phoneView === normalized) return;
    viewMutationSeq += 1;
    currentViewPrefs = { ...currentViewPrefs, phoneView: normalized };
  }
  enqueueViewPrefsPersist(boundViewStore, currentViewPrefs);
  notifyViewPrefListeners();
}

export async function hydrateCalendarViewPreferences(
  store: CalendarViewPreferencesStore,
): Promise<CalendarViewPreferences> {
  const scopeChanged = boundViewStore?.filePath !== store.filePath;
  boundViewStore = store;
  if (scopeChanged) {
    viewStoreGeneration += 1;
    viewMutationSeq += 1;
    currentViewPrefs = DEFAULT_CALENDAR_VIEW_PREFERENCES;
    notifyViewPrefListeners();
  }

  const readGen = viewStoreGeneration;
  const readSeq = viewMutationSeq;
  let persisted: CalendarViewPreferences | null = null;
  try {
    persisted = await store.read();
  } catch {
    persisted = null;
  }
  if (readGen !== viewStoreGeneration || readSeq !== viewMutationSeq) {
    return currentViewPrefs;
  }
  const next = persisted ?? DEFAULT_CALENDAR_VIEW_PREFERENCES;
  if (
    next.phoneView !== currentViewPrefs.phoneView ||
    next.tabletView !== currentViewPrefs.tabletView
  ) {
    currentViewPrefs = next;
    notifyViewPrefListeners();
  }
  return currentViewPrefs;
}

export async function flushCalendarViewPreferencesWrites(): Promise<void> {
  await viewWriteQueue;
}

export function resetCalendarViewPreferences(): void {
  viewStoreGeneration += 1;
  viewMutationSeq += 1;
  boundViewStore = null;
  currentViewPrefs = DEFAULT_CALENDAR_VIEW_PREFERENCES;
  notifyViewPrefListeners();
}

function subscribeViewPrefs(listener: () => void): () => void {
  viewPrefListeners.add(listener);
  return () => {
    viewPrefListeners.delete(listener);
  };
}

export function useCalendarViewPreference(
  isTablet: boolean,
  options?: { readonly store?: CalendarViewPreferencesStore | null },
): {
  readonly view: CalendarViewMode;
  readonly setView: (next: CalendarViewMode) => void;
} {
  const mobileRuntime = useOptionalMobileRuntime();
  const storageLayout = mobileRuntime?.storage?.layout ?? null;
  const explicitStore = options?.store;

  const autoStore = useMemo<CalendarViewPreferencesStore | null>(() => {
    if (explicitStore !== undefined) {
      return explicitStore;
    }
    if (!storageLayout) {
      return null;
    }
    return createCalendarViewPreferencesStore(storageLayout, getDefaultViewTextFiles());
  }, [explicitStore, storageLayout]);

  useEffect(() => {
    if (!autoStore) {
      return;
    }
    void hydrateCalendarViewPreferences(autoStore);
  }, [autoStore]);

  const prefs = useSyncExternalStore(
    subscribeViewPrefs,
    getCalendarViewPreferences,
    getCalendarViewPreferences,
  );

  const view = isTablet ? prefs.tabletView : prefs.phoneView;
  return {
    view,
    setView: (next: CalendarViewMode) => setRememberedCalendarView(isTablet, next),
  };
}

const REFRESHABLE_CALENDAR_CONNECTION_KINDS: ReadonlySet<string> = new Set([
  'ical_feed',
  'caldav',
  'google',
]);

/**
 * Returns true when a Sync Connection is a refreshable calendar-bearing
 * connection (`ical_feed`, `caldav`, `google`) whose state is not
 * `reauthorization_required`.
 */
export function isRefreshableCalendarConnection(
  connection: CalendarSyncConnection,
  calendarConnectionIds?: ReadonlySet<string>,
): boolean {
  if (!connection.refreshable) {
    return false;
  }
  if (connection.state === 'reauthorization_required') {
    return false;
  }
  if (!REFRESHABLE_CALENDAR_CONNECTION_KINDS.has(connection.kind)) {
    return false;
  }
  if (connection.kind === 'ical_feed') {
    return true;
  }
  if (connection.calendar_id.trim().length > 0) {
    return true;
  }
  if (calendarConnectionIds?.has(connection.id)) {
    return true;
  }
  const collections = connection.collections;
  if (Array.isArray(collections) && collections.length > 0) {
    return collections.some(
      (collection) =>
        collection.pillar === 'calendar' ||
        Boolean(collection.calendar_id && collection.calendar_id.trim().length > 0),
    );
  }
  return true;
}

/**
 * Filters Sync Connections down to every unique refreshable calendar-bearing
 * connection eligible for `POST /api/v1/sync/connections/{id}/refresh`.
 */
export function selectRefreshableCalendarConnections(
  connections: readonly CalendarSyncConnection[],
  calendars?: readonly CalendarResource[],
): readonly CalendarSyncConnection[] {
  const calendarConnectionIds = new Set<string>();
  for (const cal of calendars ?? []) {
    if (cal.sync_connection_id) {
      calendarConnectionIds.add(cal.sync_connection_id);
    }
  }
  const selected: CalendarSyncConnection[] = [];
  const seen = new Set<string>();
  for (const conn of connections) {
    if (seen.has(conn.id)) {
      continue;
    }
    if (isRefreshableCalendarConnection(conn, calendarConnectionIds)) {
      seen.add(conn.id);
      selected.push(conn);
    }
  }
  return selected;
}

export interface TriggerCalendarUpstreamSyncOptions {
  readonly apiClient: OutpostApiClient | null;
  readonly isOffline: boolean;
  readonly connections: readonly CalendarSyncConnection[];
  readonly calendars?: readonly CalendarResource[];
  readonly syncEngine: Pick<
    MobileSyncEngine,
    'getSnapshot' | 'subscribe' | 'subscribeEvents'
  > | null;
  readonly maxWaitMs: number;
  readonly signal?: AbortSignal;
}

/**
 * Triggers upstream Calendar sync (`POST /api/v1/sync/connections/{id}/refresh`,
 * `202 Accepted` `{ job_id }`) for every refreshable calendar-bearing connection
 * whose state is not `reauthorization_required`. Subscribes to SSE `job.updated`
 * strictly before issuing any POST and degrades non-fatally on offline,
 * per-connection, and `409` Conflict errors.
 */
export async function triggerCalendarUpstreamSync(
  options: TriggerCalendarUpstreamSyncOptions,
): Promise<UpstreamSyncJobsResult> {
  const { apiClient, isOffline, connections, calendars, syncEngine, maxWaitMs, signal } =
    options;
  if (isOffline || !apiClient || signal?.aborted) {
    return { enqueuedJobIds: [], completedJobIds: [], timedOut: false };
  }

  const targets = selectRefreshableCalendarConnections(connections, calendars);
  if (targets.length === 0) {
    return { enqueuedJobIds: [], completedJobIds: [], timedOut: false };
  }

  return runUpstreamSyncAndWaitForJobs({
    syncEngine,
    maxWaitMs,
    signal,
    enqueue: async (enqueueSignal) => {
      const settled = await Promise.allSettled(
        targets.map(async (conn) => {
          const res = await apiClient.POST('/api/v1/sync/connections/{id}/refresh', {
            params: { path: { id: conn.id } },
            signal: enqueueSignal,
          });
          if (res.response.ok && typeof res.data?.job_id === 'string' && res.data.job_id.trim()) {
            return res.data.job_id.trim();
          }
          return null;
        }),
      );
      const jobIds: string[] = [];
      for (const entry of settled) {
        if (entry.status === 'fulfilled' && entry.value) {
          jobIds.push(entry.value);
        }
      }
      return jobIds;
    },
  });
}
