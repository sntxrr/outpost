import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';

import {
  CALENDARS_QUERY_KEY,
  createMemoryInviteCalendarStore,
  fetchCalendars,
  filterWritableCalendars,
  filterWritableLocalCalendars,
  isWritableLocalCalendar,
  persistInviteCalendarChoice,
  resolveDefaultInviteCalendarId,
} from './calendars';
import type { CalendarResource } from './types';

function makeCalendar(overrides: Partial<CalendarResource> = {}): CalendarResource {
  return {
    id: 'cal_personal',
    name: 'Personal',
    slug: 'personal',
    color: '#3b82f6',
    hidden: false,
    dav_exposed: true,
    read_only: false,
    order: 0,
    etag: '"cal-1"',
    ...overrides,
  };
}

function makeResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
    clone() {
      return this;
    },
  } as unknown as Response;
}

describe('calendar-primitives/calendars', () => {
  describe('filtering and default selection', () => {
    const localPrimary = makeCalendar({ id: 'cal_local_1', name: 'Personal', order: 2 });
    const localWork = makeCalendar({ id: 'cal_local_2', name: 'Work', color: '#10b981', order: 1 });
    const syncedWritable = makeCalendar({
      id: 'cal_synced',
      name: 'Google',
      order: 0,
      sync_connection_id: 'scn_google',
    });
    const readOnlySub = makeCalendar({
      id: 'cal_ro',
      name: 'Holidays',
      order: 0,
      read_only: true,
    });
    const syncedReadOnly = makeCalendar({
      id: 'cal_synced_ro',
      name: 'Team Shared',
      order: 3,
      read_only: true,
      sync_connection_id: 'scn_caldav',
    });

    const all = [localPrimary, syncedWritable, readOnlySub, localWork, syncedReadOnly];

    it('identifies and filters writable local calendars sorted by order', () => {
      expect(isWritableLocalCalendar(localPrimary)).toBe(true);
      expect(isWritableLocalCalendar(syncedWritable)).toBe(false);
      expect(isWritableLocalCalendar(readOnlySub)).toBe(false);

      const writableLocal = filterWritableLocalCalendars(all);
      expect(writableLocal.map((c) => c.id)).toEqual(['cal_local_2', 'cal_local_1']);

      const allWritable = filterWritableCalendars(all);
      expect(allWritable.map((c) => c.id)).toEqual(['cal_synced', 'cal_local_2', 'cal_local_1']);
    });

    it('defaults to mail_invite_calendar_id when writable & local, otherwise falls back to first writable local', () => {
      // Explicit selectedId wins when eligible
      expect(
        resolveDefaultInviteCalendarId(all, {
          selectedId: 'cal_local_1',
          mailInviteCalendarId: 'cal_local_2',
        }),
      ).toBe('cal_local_1');

      // mail_invite_calendar_id wins when no explicit selection
      expect(
        resolveDefaultInviteCalendarId(all, {
          mailInviteCalendarId: 'cal_local_1',
        }),
      ).toBe('cal_local_1');

      // Synced or read-only mail_invite_calendar_id is ignored in favor of first writable local
      expect(
        resolveDefaultInviteCalendarId(all, {
          mailInviteCalendarId: 'cal_synced',
        }),
      ).toBe('cal_local_2');
      expect(
        resolveDefaultInviteCalendarId(all, {
          mailInviteCalendarId: 'cal_ro',
        }),
      ).toBe('cal_local_2');

      // Empty when no writable local calendar exists
      expect(resolveDefaultInviteCalendarId([syncedWritable, readOnlySub])).toBeNull();
    });
  });

  describe('GET /api/v1/calendars pagination and persistence', () => {
    it('fetches all pages from GET /api/v1/calendars and sorts by display order', async () => {
      const getMock = jest
        .fn()
        .mockResolvedValueOnce({
          data: {
            items: [makeCalendar({ id: 'cal_b', name: 'B', order: 5 })],
            next_cursor: 'cursor-2',
          },
          response: makeResponse(200, {}),
        })
        .mockResolvedValueOnce({
          data: {
            items: [makeCalendar({ id: 'cal_a', name: 'A', order: 1 })],
            next_cursor: null,
          },
          response: makeResponse(200, {}),
        });

      const apiClient = { GET: getMock } as unknown as OutpostApiClient;
      const result = await fetchCalendars(apiClient);

      expect(CALENDARS_QUERY_KEY).toEqual(['calendar', 'calendars']);
      expect(getMock).toHaveBeenCalledTimes(2);
      expect(getMock).toHaveBeenNthCalledWith(1, '/api/v1/calendars', {
        signal: undefined,
        params: { query: { after: undefined } },
      });
      expect(getMock).toHaveBeenNthCalledWith(2, '/api/v1/calendars', {
        signal: undefined,
        params: { query: { after: 'cursor-2' } },
      });
      expect(result.map((c) => c.id)).toEqual(['cal_a', 'cal_b']);
    });

    it('persists mail_invite_calendar_id via PATCH /api/v1/me/preferences and retries once on 412', async () => {
      const queryClient = new QueryClient();
      const localStore = createMemoryInviteCalendarStore();

      const patchMock = jest
        .fn()
        .mockResolvedValueOnce({
          data: undefined,
          error: { title: 'Precondition Failed' },
          response: makeResponse(412, {}),
        })
        .mockResolvedValueOnce({
          data: { mail_invite_calendar_id: 'cal_work', etag: '"prefs-v3"' },
          response: makeResponse(200, {}, { ETag: '"prefs-v3"' }),
        });

      const getMock = jest.fn().mockResolvedValueOnce({
        data: { mail_invite_calendar_id: 'cal_old', etag: '"prefs-v2"' },
        response: makeResponse(200, {}, { ETag: '"prefs-v2"' }),
      });

      const apiClient = {
        GET: getMock,
        PATCH: patchMock,
      } as unknown as OutpostApiClient;

      const result = await persistInviteCalendarChoice({
        calendarId: 'cal_work',
        apiClient,
        ifMatch: '"prefs-v1"',
        queryClient,
        localStore,
      });

      expect(result.status).toBe('ok');
      expect(result.calendarId).toBe('cal_work');
      expect(await localStore.read()).toBe('cal_work');
      expect(patchMock).toHaveBeenCalledTimes(2);
      expect(patchMock).toHaveBeenNthCalledWith(1, '/api/v1/me/preferences', {
        params: { header: { 'If-Match': '"prefs-v1"' } },
        body: { mail_invite_calendar_id: 'cal_work' },
      });
      expect(patchMock).toHaveBeenNthCalledWith(2, '/api/v1/me/preferences', {
        params: { header: { 'If-Match': '"prefs-v2"' } },
        body: { mail_invite_calendar_id: 'cal_work' },
      });
      expect(queryClient.getQueryData(['me', 'preferences'])).toEqual({
        mail_invite_calendar_id: 'cal_work',
        etag: '"prefs-v3"',
      });
      queryClient.clear();
    });

    it('persists locally when no apiClient is provided', async () => {
      const localStore = createMemoryInviteCalendarStore();
      const result = await persistInviteCalendarChoice({
        calendarId: 'cal_local',
        localStore,
      });
      expect(result).toEqual({ status: 'local', calendarId: 'cal_local', etag: null });
      expect(await localStore.read()).toBe('cal_local');
    });
  });
});
