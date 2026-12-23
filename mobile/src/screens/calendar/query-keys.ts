import {
  CALENDARS_QUERY_KEY,
  PREFERENCES_QUERY_KEY,
} from '../../calendar-primitives/calendars';
import { TASKS_QUERY_KEYS } from '../tasks/query-keys';

/**
 * TanStack Query keys rooted under `['calendar', ...]`, `['calendar-birthdays', ...]`,
 * and `['tasks', ...]` so `mobile/src/sync/invalidation.ts` refreshes them automatically
 * on SSE `item.changed` and `/api/v1/sync/changes` delta catch-up.
 *
 * Kept free of React Native / Expo imports so navigation/link-router and Node
 * tests can reference canonical query keys without circular dependencies.
 */
export const CALENDAR_QUERY_KEYS = {
  root: ['calendar'] as const,
  calendars: CALENDARS_QUERY_KEY,
  syncConnections: ['calendar', 'sync-connections'] as const,
  trash: ['calendar', 'trash'] as const,
  calendarTrash: ['calendar', 'calendar-trash'] as const,
  eventDetailRoot: (eventId: string) => ['calendar', 'event', eventId] as const,
  eventDetail: (eventId: string, recurrenceId?: string | null) =>
    ['calendar', 'event', eventId, recurrenceId ?? ''] as const,
  attendeePhotos: (addressesKey: string) =>
    ['calendar', 'attendee-photos', addressesKey] as const,
  sendingIdentities: ['calendar', 'sending-identities'] as const,
  occurrencesRoot: ['calendar', 'occurrences'] as const,
  occurrences: (start: string, end: string, timezone: string) =>
    ['calendar', 'occurrences', start, end, timezone] as const,
  birthdaysRoot: ['calendar-birthdays'] as const,
  birthdays: (from: string, to: string) => ['calendar-birthdays', from, to] as const,
  tasksRoot: TASKS_QUERY_KEYS.root,
  tasks: (from: string, to: string, timezone: string) =>
    ['tasks', 'calendar', from, to, timezone] as const,
  preferences: PREFERENCES_QUERY_KEY,
} as const;
