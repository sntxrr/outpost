import {
  recordQuerySeq,
  requireData,
  type OutpostApiClient,
} from '@outpost/api-client';
import { queryOptions, type QueryClient, type QueryKey } from '@tanstack/react-query';

import type { CalendarResource, ServerPreferences } from './types';

export const CALENDARS_QUERY_KEY = ['calendar', 'calendars'] as const;
export const PREFERENCES_QUERY_KEY = ['me', 'preferences'] as const;

export interface InviteCalendarPreferenceStore {
  read(): Promise<string | null>;
  write(calendarId: string): Promise<void>;
}

/** Simple in-memory store for remembering the user's chosen invite calendar locally. */
export function createMemoryInviteCalendarStore(
  initialId: string | null = null,
): InviteCalendarPreferenceStore {
  let current = initialId;
  return {
    async read() {
      return current;
    },
    async write(calendarId: string) {
      current = calendarId;
    },
  };
}

function compareCalendars(a: CalendarResource, b: CalendarResource): number {
  return a.order - b.order || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

/** True when a Calendar is hosted locally by Outpost and accepts local writes. */
export function isWritableLocalCalendar(calendar: CalendarResource): boolean {
  return !calendar.read_only && !calendar.sync_connection_id;
}

/** Filters Calendars to writable local ones, sorted by display order. */
export function filterWritableLocalCalendars(
  calendars: readonly CalendarResource[],
): CalendarResource[] {
  return calendars.filter(isWritableLocalCalendar).sort(compareCalendars);
}

/** Filters Calendars to all writable ones (local or synced), sorted by display order. */
export function filterWritableCalendars(
  calendars: readonly CalendarResource[],
): CalendarResource[] {
  return calendars.filter((calendar) => !calendar.read_only).sort(compareCalendars);
}

/**
 * Resolves the default writable local Calendar ID for invitations:
 * 1. Explicit `selectedId` (if eligible)
 * 2. Saved `mail_invite_calendar_id` (if eligible)
 * 3. Saved `calendar_default_id` (if eligible)
 * 4. First writable local Calendar in display order
 * 5. `null` when no writable local Calendar exists
 */
export function resolveDefaultInviteCalendarId(
  calendars: readonly CalendarResource[],
  options: {
    readonly selectedId?: string | null;
    readonly mailInviteCalendarId?: string | null;
    readonly calendarDefaultId?: string | null;
  } = {},
): string | null {
  const choices = filterWritableLocalCalendars(calendars);
  const candidates = [
    options.selectedId,
    options.mailInviteCalendarId,
    options.calendarDefaultId,
  ];
  for (const candidate of candidates) {
    if (candidate && choices.some((calendar) => calendar.id === candidate)) {
      return candidate;
    }
  }
  return choices[0]?.id ?? null;
}

/** Fetches all pages of `GET /api/v1/calendars`, sorted by display order. */
export async function fetchCalendars(
  apiClient: OutpostApiClient,
  options?: { readonly signal?: AbortSignal },
): Promise<CalendarResource[]> {
  const items: CalendarResource[] = [];
  let after: string | undefined;
  do {
    const result = await apiClient.GET('/api/v1/calendars', {
      signal: options?.signal,
      params: { query: { after } },
    });
    const page = requireData(result);
    if (page.items) {
      items.push(...page.items);
    }
    after = page.next_cursor ?? undefined;
  } while (after);
  return items.sort(compareCalendars);
}

/** Shared TanStack Query definition for `GET /api/v1/calendars`. */
export function calendarsQueryOptions(
  apiClient: OutpostApiClient,
  queryKey: QueryKey = CALENDARS_QUERY_KEY,
) {
  return queryOptions({
    queryKey,
    queryFn: ({ signal }) => fetchCalendars(apiClient, { signal }),
  });
}

export type PersistInviteCalendarResult =
  | {
      readonly status: 'ok';
      readonly calendarId: string;
      readonly preferences: ServerPreferences;
      readonly etag: string | null;
    }
  | {
      readonly status: 'local';
      readonly calendarId: string;
      readonly etag: null;
    }
  | {
      readonly status: 'error';
      readonly calendarId: string;
      readonly statusCode?: number;
      readonly message: string;
    };

function extractErrorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    if (typeof rec.detail === 'string' && rec.detail.trim()) return rec.detail.trim();
    if (typeof rec.title === 'string' && rec.title.trim()) return rec.title.trim();
  }
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

/**
 * Persists the user's chosen invitation Calendar (`mail_invite_calendar_id`)
 * to optional local storage and `PATCH /api/v1/me/preferences` (sending only
 * `mail_invite_calendar_id` and retrying once on `412 Precondition Failed`).
 */
export async function persistInviteCalendarChoice(options: {
  readonly calendarId: string;
  readonly apiClient?: OutpostApiClient | null;
  readonly ifMatch?: string | null;
  readonly queryClient?: QueryClient;
  readonly preferencesQueryKey?: QueryKey;
  readonly localStore?: InviteCalendarPreferenceStore | null;
}): Promise<PersistInviteCalendarResult> {
  const { calendarId, apiClient, ifMatch, queryClient, localStore } = options;
  const prefsKey = options.preferencesQueryKey ?? PREFERENCES_QUERY_KEY;

  if (localStore) {
    await localStore.write(calendarId).catch(() => undefined);
  }

  if (!apiClient) {
    return { status: 'local', calendarId, etag: null };
  }

  const cachedPrefs = queryClient?.getQueryData<ServerPreferences>(prefsKey);
  const initialEtag = ifMatch?.trim() || cachedPrefs?.etag?.trim() || null;

  const sendPatch = (etag: string | null) =>
    apiClient.PATCH('/api/v1/me/preferences', {
      ...(etag ? { params: { header: { 'If-Match': etag } } } : {}),
      body: { mail_invite_calendar_id: calendarId },
    });

  try {
    let result = await sendPatch(initialEtag);
    if (result.response.status === 412) {
      const latest = await apiClient.GET('/api/v1/me/preferences');
      const latestEtag =
        latest.data?.etag?.trim() || latest.response.headers.get('ETag')?.trim() || null;
      if (latest.response.ok && latestEtag) {
        result = await sendPatch(latestEtag);
      }
    }

    if (!result.response.ok || !result.data) {
      return {
        status: 'error',
        calendarId,
        statusCode: result.response.status,
        message: extractErrorMessage(
          result.error,
          `Could not save calendar choice (${result.response.status}).`,
        ),
      };
    }

    const etag =
      result.data.etag?.trim() || result.response.headers.get('ETag')?.trim() || null;

    if (queryClient) {
      queryClient.setQueryData(prefsKey, result.data);
      recordQuerySeq(result.response, { client: queryClient, queryKey: prefsKey });
    }

    return {
      status: 'ok',
      calendarId,
      preferences: result.data,
      etag,
    };
  } catch (error) {
    return {
      status: 'error',
      calendarId,
      message: extractErrorMessage(error, 'Could not reach Instance to save calendar choice.'),
    };
  }
}
