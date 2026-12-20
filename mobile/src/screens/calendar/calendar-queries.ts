import {
  checkResponse,
  newIdempotencyKey,
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';
import {
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
  type InfiniteData,
  type UseInfiniteQueryResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import { useEffect, useMemo, useSyncExternalStore } from 'react';

import {
  addCivilDays,
  CALENDARS_QUERY_KEY,
  fetchCalendars,
  isValidCivilDate,
  PREFERENCES_QUERY_KEY,
  type CalendarResource,
  type ServerPreferences,
} from '@/calendar-primitives';
import { useOptionalMobileRuntime } from '@/core';
import {
  lookupMailSenderPhotosBatch,
  type SenderPhoto,
} from '@/screens/email';
import {
  buildStorageLayout,
  createExpoTextFileStore,
  joinStoragePath,
  upsertCalendarOccurrences,
  upsertTasksFromResources,
  type CacheStore,
  type NormalizedStorageScope,
  type StorageLayout,
  type StorageRootPaths,
  type StorageScope,
  type TextFileStore,
} from '@/storage';

import {
  isCalendarViewMode,
  resolveCalendarViewForLayout,
  type BirthdayOccurrence,
  type CalendarEventResource,
  type CalendarSyncConnection,
  type CalendarTaskResource,
  type CalendarTrashItemResource,
  type CalendarViewMode,
} from './calendar-projection';

/**
 * TanStack Query keys rooted under `['calendar', ...]`, `['calendar-birthdays', ...]`,
 * and `['tasks', ...]` so `mobile/src/sync/invalidation.ts` refreshes them automatically
 * on SSE `item.changed` and `/api/v1/sync/changes` delta catch-up.
 */
export const CALENDAR_QUERY_KEYS = {
  root: ['calendar'] as const,
  calendars: CALENDARS_QUERY_KEY,
  syncConnections: ['calendar', 'sync-connections'] as const,
  trash: ['calendar', 'trash'] as const,
  eventDetail: (eventId: string, recurrenceId?: string | null) =>
    ['calendar', 'event', eventId, recurrenceId ?? ''] as const,
  attendeePhotos: (addressesKey: string) =>
    ['calendar', 'attendee-photos', addressesKey] as const,
  sendingIdentities: ['calendar', 'sending-identities'] as const,
  occurrences: (start: string, end: string, timezone: string) =>
    ['calendar', 'occurrences', start, end, timezone] as const,
  birthdaysRoot: ['calendar-birthdays'] as const,
  birthdays: (from: string, to: string) => ['calendar-birthdays', from, to] as const,
  tasksRoot: ['tasks'] as const,
  tasks: (from: string, to: string, timezone: string) =>
    ['tasks', 'calendar', from, to, timezone] as const,
  preferences: PREFERENCES_QUERY_KEY,
} as const;

export type CalendarEventDocument = components['schemas']['CalendarEventDocument'];
export type CalendarAttendeeStatus = components['schemas']['AttendeeStatus'];
export type CalendarCreateEventBody = components['schemas']['CreateCalendarEventInputBody'];
export type CalendarEditEventBody = components['schemas']['EditCalendarEventRequest'];
export type CalendarCounterEventBody = components['schemas']['CounterCalendarEventRequest'];
export type CalendarRespondEventBody = components['schemas']['RespondToCalendarEventRequest'];
export type CalendarEventEditScope = 'series' | 'occurrence' | 'following';
export type CalendarEventResponseScope = 'series' | 'occurrence';
export type CalendarFollowingTasksDeleteAction = 'keep' | 'delete';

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

  if (options.cacheStore && items.length > 0) {
    await upsertCalendarOccurrences(options.cacheStore, items, {
      calendarNameById: options.calendarNameById,
    }).catch(() => undefined);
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
  options?: { readonly recurrenceId?: string | null; readonly signal?: AbortSignal },
): Promise<CalendarEventDocument> {
  const result = await apiClient.GET('/api/v1/calendar/events/{id}', {
    signal: options?.signal,
    params: {
      path: { id: eventId },
      ...(options?.recurrenceId ? { query: { recurrence_id: options.recurrenceId } } : {}),
    },
  });
  return requireData(result);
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
): Promise<void> {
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

/**
 * Looks up Contact photos for Calendar event organizer & attendees via Wave 1's
 * `lookupMailSenderPhotosBatch` (`/api/v1/mail/sender-photos`).
 */
export async function fetchCalendarAttendeePhotos(
  apiClient: OutpostApiClient,
  addresses: readonly string[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, SenderPhoto>> {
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
    return new Map();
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
  options?: { readonly recurrenceId?: string | null; readonly enabled?: boolean },
): UseQueryResult<CalendarEventDocument, Error> {
  const enabled = Boolean(apiClient && eventId) && (options?.enabled ?? true);
  return useQuery({
    queryKey: CALENDAR_QUERY_KEYS.eventDetail(eventId ?? '', options?.recurrenceId),
    enabled,
    queryFn: ({ signal }) =>
      fetchCalendarEventDetail(apiClient!, eventId!, {
        recurrenceId: options?.recurrenceId,
        signal,
      }),
  });
}

export function useCalendarAttendeePhotosQuery(
  apiClient: OutpostApiClient | null,
  addresses: readonly string[],
  enabled = true,
): UseQueryResult<ReadonlyMap<string, SenderPhoto>, Error> {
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

export function useCalendarSyncConnectionsQuery(
  apiClient: OutpostApiClient | null,
  enabled = true,
): UseQueryResult<readonly CalendarSyncConnection[], Error> {
  return useQuery({
    queryKey: CALENDAR_QUERY_KEYS.syncConnections,
    enabled: Boolean(apiClient) && enabled,
    queryFn: ({ signal }) => fetchCalendarSyncConnections(apiClient!, { signal }),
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

export function useCalendarCalendarsQuery(
  apiClient: OutpostApiClient | null,
  enabled = true,
): UseQueryResult<readonly CalendarResource[], Error> {
  return useQuery({
    queryKey: CALENDAR_QUERY_KEYS.calendars,
    enabled: Boolean(apiClient) && enabled,
    queryFn: ({ signal }) => fetchCalendars(apiClient!, { signal }),
  });
}

export function useCalendarPreferencesQuery(
  apiClient: OutpostApiClient | null,
  enabled = true,
): UseQueryResult<ServerPreferences, Error> {
  return useQuery({
    queryKey: CALENDAR_QUERY_KEYS.preferences,
    enabled: Boolean(apiClient) && enabled,
    queryFn: ({ signal }) => fetchCalendarPreferences(apiClient!, { signal }),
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
    readonly enabled?: boolean;
  },
): UseQueryResult<CalendarOccurrencesRangeResult, Error> {
  const { start, end, timezone, cacheStore, calendarNameById, enabled = true } = options;
  return useQuery({
    queryKey: CALENDAR_QUERY_KEYS.occurrences(start, end, timezone),
    enabled: Boolean(apiClient) && enabled && isValidCivilDate(start) && isValidCivilDate(end) && start < end,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      fetchCalendarOccurrencesRange(apiClient!, {
        start,
        end,
        timezone,
        signal,
        cacheStore,
        calendarNameById,
      }),
  });
}

export function useCalendarBirthdaysQuery(
  apiClient: OutpostApiClient | null,
  options: {
    readonly from: string;
    readonly to: string;
    readonly enabled?: boolean;
  },
): UseQueryResult<readonly BirthdayOccurrence[], Error> {
  const { from, to, enabled = true } = options;
  return useQuery({
    queryKey: CALENDAR_QUERY_KEYS.birthdays(from, to),
    enabled: Boolean(apiClient) && enabled && isValidCivilDate(from) && isValidCivilDate(to) && from <= to,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => fetchBirthdayOccurrencesRange(apiClient!, { from, to, signal }),
  });
}

export function useCalendarTasksQuery(
  apiClient: OutpostApiClient | null,
  options: {
    readonly from: string;
    readonly to: string;
    readonly timezone: string;
    readonly cacheStore?: CacheStore | null;
    readonly enabled?: boolean;
  },
): UseQueryResult<readonly CalendarTaskResource[], Error> {
  const { from, to, timezone, cacheStore, enabled = true } = options;
  return useQuery({
    queryKey: CALENDAR_QUERY_KEYS.tasks(from, to, timezone),
    enabled: Boolean(apiClient) && enabled && isValidCivilDate(from) && isValidCivilDate(to) && from <= to,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) =>
      fetchCalendarTasksRange(apiClient!, {
        from,
        to,
        timezone,
        signal,
        cacheStore,
      }),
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
