import {
  checkResponse,
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';

import {
  hasCapability,
  MOBILE_CAPABILITIES,
  type CapabilitySource,
} from '../../auth/capabilities';

export type CalendarCollectionTrashSummaryResource =
  components['schemas']['CalendarCollectionTrashSummaryResource'];
export type CalendarCollectionTrashDetailResource =
  components['schemas']['CalendarCollectionTrashDetailResource'];
export type CalendarCollectionTrashListBody =
  components['schemas']['CalendarCollectionTrashListBody'];
export type CalendarCollectionTrashRestoreOutputBody =
  components['schemas']['CalendarCollectionTrashRestoreOutputBody'];
export type CalendarTrashItemSchema = components['schemas']['CalendarTrashItemResource'];

export type CalendarTrashEntry =
  | {
      readonly kind: 'calendar';
      readonly deletedAt: string;
      readonly id: string;
      readonly calendar: CalendarCollectionTrashSummaryResource;
    }
  | {
      readonly kind: 'event';
      readonly deletedAt: string;
      readonly id: string;
      readonly event: CalendarTrashItemSchema;
    };

/**
 * Returns true when the connected Instance advertises `calendar_trash`
 * (ADR-0037), meaning local Calendar deletion (`DELETE /api/v1/calendars/{id}`),
 * trashed local Calendar bundle endpoints, and recurring partial
 * (`occurrence`/`following`) Calendar Trash are available.
 */
export function supportsCalendarTrash(capabilities: CapabilitySource): boolean {
  return hasCapability(capabilities, MOBILE_CAPABILITIES.CALENDAR_TRASH);
}

export interface RecurringDeleteScopeCopy {
  readonly title: string;
  readonly subtitle: string;
  readonly occurrenceLabel: string;
  readonly followingLabel: string;
  readonly seriesLabel: string;
  readonly partialScopesMoveToTrash: boolean;
}

/**
 * Resolves the recurring Event scope-delete sheet copy based on server
 * capabilities (ADR-0037). Servers advertising `calendar_trash` move all three
 * scopes (`occurrence`, `following`, `series`) to 30-day Calendar Trash; older
 * Instances only trash `series` and remove `occurrence`/`following` immediately.
 */
export function resolveRecurringDeleteScopeCopy(
  capabilities: CapabilitySource,
  retentionDays = 30,
): RecurringDeleteScopeCopy {
  if (supportsCalendarTrash(capabilities)) {
    return {
      title: 'Move repeating event to Trash',
      subtitle: `Deleted occurrences stay in Calendar Trash for ${retentionDays} days.`,
      occurrenceLabel: 'This event only',
      followingLabel: 'This and following events',
      seriesLabel: 'All events',
      partialScopesMoveToTrash: true,
    };
  }
  return {
    title: 'Delete repeating event',
    subtitle:
      'Deleting “This event only” or “This and following events” removes them permanently on this server. “All events” moves the series to Trash.',
    occurrenceLabel: 'This event only',
    followingLabel: 'This and following events',
    seriesLabel: 'All events',
    partialScopesMoveToTrash: false,
  };
}

/**
 * Merges trashed local Calendar bundles and individually-trashed events into
 * one newest-deleted-first list (breaking equal-timestamp ties with Calendar
 * bundles first, then descending ID, matching Web's Calendar Trash list).
 *
 * When `hasMoreEvents` is true and at least one event is loaded, Calendar
 * bundles strictly older than the oldest loaded event are held back until
 * later event pages load so the list never inserts older events above already
 * rendered bundles while scrolling.
 */
export function mergeCalendarTrashEntries(
  events: readonly CalendarTrashItemSchema[],
  calendars: readonly CalendarCollectionTrashSummaryResource[],
  options?: { readonly hasMoreEvents?: boolean },
): CalendarTrashEntry[] {
  const oldestLoadedEventDeletedAt =
    options?.hasMoreEvents && events.length > 0
      ? events.reduce(
          (oldest, item) => (item.deleted_at < oldest ? item.deleted_at : oldest),
          events[0]!.deleted_at,
        )
      : '';
  const visibleCalendars = oldestLoadedEventDeletedAt
    ? calendars.filter((calendar) => calendar.deleted_at >= oldestLoadedEventDeletedAt)
    : calendars;
  const combined: CalendarTrashEntry[] = [
    ...visibleCalendars.map(
      (calendar): CalendarTrashEntry => ({
        kind: 'calendar',
        deletedAt: calendar.deleted_at,
        id: calendar.id,
        calendar,
      }),
    ),
    ...events.map(
      (event): CalendarTrashEntry => ({
        kind: 'event',
        deletedAt: event.deleted_at,
        id: event.id,
        event,
      }),
    ),
  ];
  combined.sort((a, b) => {
    if (a.deletedAt !== b.deletedAt) {
      return a.deletedAt > b.deletedAt ? -1 : 1;
    }
    if (a.kind !== b.kind) {
      return a.kind === 'calendar' ? -1 : 1;
    }
    return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
  });
  return combined;
}

/** Moves a local Calendar and its events to recoverable 30-day Calendar Trash. */
export async function deleteLocalCalendar(
  apiClient: OutpostApiClient,
  calendarId: string,
  options?: { readonly ifMatch?: string },
): Promise<void> {
  const res = await apiClient.DELETE('/api/v1/calendars/{id}', {
    params: {
      path: { id: calendarId },
      ...(options?.ifMatch ? { header: { 'If-Match': options.ifMatch } } : {}),
    },
  });
  checkResponse(res);
}

export async function fetchCalendarCollectionTrashList(
  apiClient: OutpostApiClient,
): Promise<CalendarCollectionTrashListBody> {
  const allItems: CalendarCollectionTrashSummaryResource[] = [];
  const seenIds = new Set<string>();
  let retentionDays = 30;
  let cursor: string | undefined;

  for (let page = 0; page < 50; page += 1) {
    const res = await apiClient.GET('/api/v1/calendar/trash/calendars', {
      params: { query: { limit: 100, ...(cursor ? { cursor } : {}) } },
    });
    const data = requireData(res);
    retentionDays = data.retention_days ?? retentionDays;
    for (const item of data.items ?? []) {
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        allItems.push(item);
      }
    }
    if (!data.has_more || !data.next_cursor || data.next_cursor === cursor) {
      break;
    }
    cursor = data.next_cursor;
  }

  return {
    items: allItems,
    has_more: false,
    next_cursor: null,
    retention_days: retentionDays,
  };
}

/**
 * Fetches trashed local Calendar bundles only when the server advertises
 * `calendar_trash`; returns an empty list with zero network calls against older
 * Instances (ADR-0037).
 */
export async function fetchCalendarCollectionTrashListIfSupported(
  apiClient: OutpostApiClient,
  capabilities: CapabilitySource,
): Promise<CalendarCollectionTrashListBody> {
  if (!supportsCalendarTrash(capabilities)) {
    return {
      items: [],
      has_more: false,
      next_cursor: null,
      retention_days: 30,
    };
  }
  return fetchCalendarCollectionTrashList(apiClient);
}

export async function fetchCalendarCollectionTrashDetail(
  apiClient: OutpostApiClient,
  trashCalendarId: string,
): Promise<CalendarCollectionTrashDetailResource> {
  const res = await apiClient.GET('/api/v1/calendar/trash/calendars/{id}', {
    params: { path: { id: trashCalendarId } },
  });
  return requireData(res);
}

export async function restoreCalendarCollectionTrashItem(
  apiClient: OutpostApiClient,
  trashCalendarId: string,
): Promise<CalendarCollectionTrashRestoreOutputBody> {
  const res = await apiClient.POST('/api/v1/calendar/trash/calendars/{id}/restore', {
    params: { path: { id: trashCalendarId } },
  });
  return requireData(res);
}

export async function deleteCalendarCollectionTrashItem(
  apiClient: OutpostApiClient,
  trashCalendarId: string,
): Promise<void> {
  const res = await apiClient.DELETE('/api/v1/calendar/trash/calendars/{id}', {
    params: { path: { id: trashCalendarId } },
  });
  checkResponse(res);
}
