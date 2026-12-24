import type { OutpostApiClient } from '@outpost/api-client';

import { MOBILE_CAPABILITIES } from '@/auth/capabilities';

import {
  deleteCalendarCollectionTrashItem,
  deleteLocalCalendar,
  fetchCalendarCollectionTrashDetail,
  fetchCalendarCollectionTrashListIfSupported,
  mergeCalendarTrashEntries,
  resolveRecurringDeleteScopeCopy,
  restoreCalendarCollectionTrashItem,
  supportsCalendarTrash,
  type CalendarCollectionTrashSummaryResource,
  type CalendarTrashItemSchema,
} from './calendar-collection-trash';

function okResponse<T>(data: T, status = 200) {
  return {
    data,
    error: undefined,
    response: new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  };
}

function noContentResponse() {
  return {
    data: undefined,
    error: undefined,
    response: new Response(null, { status: 204 }),
  };
}

describe('calendar-collection-trash helpers (ADR-0037)', () => {
  it('gates local Calendar Trash strictly on calendar_trash capability', () => {
    expect(supportsCalendarTrash([MOBILE_CAPABILITIES.CALENDAR_TRASH])).toBe(true);
    expect(supportsCalendarTrash([MOBILE_CAPABILITIES.MOBILE_OAUTH])).toBe(false);
    expect(supportsCalendarTrash(undefined)).toBe(false);
    expect(supportsCalendarTrash(null)).toBe(false);
  });

  it('capability-gates recurring scope-delete Trash copy against calendar_trash (ADR-0037)', () => {
    const modern = resolveRecurringDeleteScopeCopy([MOBILE_CAPABILITIES.CALENDAR_TRASH]);
    expect(modern.partialScopesMoveToTrash).toBe(true);
    expect(modern.title).toBe('Move repeating event to Trash');
    expect(modern.subtitle).toMatch(/Calendar Trash for 30 days/i);
    expect(modern.subtitle).not.toMatch(/permanent/i);
    expect(modern.occurrenceLabel).toBe('This event only');
    expect(modern.followingLabel).toBe('This and following events');
    expect(modern.seriesLabel).toBe('All events');

    const legacy = resolveRecurringDeleteScopeCopy([MOBILE_CAPABILITIES.MOBILE_OAUTH]);
    expect(legacy.partialScopesMoveToTrash).toBe(false);
    expect(legacy.title).toBe('Delete repeating event');
    expect(legacy.subtitle).toMatch(/permanently/i);
    expect(legacy.subtitle).toMatch(/All events/i);
  });

  it('merges trashed Calendar bundles and events newest-deleted first with bundles winning timestamp ties', () => {
    const calA: CalendarCollectionTrashSummaryResource = {
      id: 'cal_a',
      name: 'Projects',
      slug: 'projects',
      color: '#2563eb',
      hidden: false,
      dav_exposed: true,
      event_count: 3,
      deleted_at: '2027-03-18T12:00:00Z',
    };
    const evtTie: CalendarTrashItemSchema = {
      id: 'evt_z',
      calendar_id: 'cal_personal',
      calendar_name: 'Personal',
      calendar_color: '#10b981',
      summary: 'Tie Event',
      starts_at: '2027-03-19T09:00:00Z',
      deleted_at: '2027-03-18T12:00:00Z',
    };
    const evtNewer: CalendarTrashItemSchema = {
      id: 'evt_new',
      calendar_id: '',
      calendar_name: 'Projects',
      calendar_color: '#2563eb',
      summary: 'Newer Solo Event',
      starts_at: '2027-03-20T09:00:00Z',
      deleted_at: '2027-03-19T12:00:00Z',
    };

    const merged = mergeCalendarTrashEntries([evtTie, evtNewer], [calA]);
    expect(merged.map((e) => `${e.kind}:${e.id}`)).toEqual([
      'event:evt_new',
      'calendar:cal_a',
      'event:evt_z',
    ]);

    const calOlder: CalendarCollectionTrashSummaryResource = {
      ...calA,
      id: 'cal_older',
      name: 'Archived',
      deleted_at: '2027-03-17T12:00:00Z',
    };
    const heldBack = mergeCalendarTrashEntries([evtTie, evtNewer], [calA, calOlder], {
      hasMoreEvents: true,
    });
    expect(heldBack.map((e) => `${e.kind}:${e.id}`)).toEqual([
      'event:evt_new',
      'calendar:cal_a',
      'event:evt_z',
    ]);
    const allShown = mergeCalendarTrashEntries([evtTie, evtNewer], [calA, calOlder], {
      hasMoreEvents: false,
    });
    expect(allShown.map((e) => `${e.kind}:${e.id}`)).toEqual([
      'event:evt_new',
      'calendar:cal_a',
      'event:evt_z',
      'calendar:cal_older',
    ]);
  });

  it('makes zero network calls to /api/v1/calendar/trash/calendars when calendar_trash is absent', async () => {
    const getMock = jest.fn();
    const client = { GET: getMock } as unknown as OutpostApiClient;

    const result = await fetchCalendarCollectionTrashListIfSupported(client, [
      MOBILE_CAPABILITIES.MOBILE_OAUTH,
    ]);

    expect(result).toEqual({
      items: [],
      has_more: false,
      next_cursor: null,
      retention_days: 30,
    });
    expect(getMock).not.toHaveBeenCalled();
  });

  it('calls local Calendar delete, bundle list/detail, atomic restore, and permanent delete when supported', async () => {
    const getMock = jest.fn(async (path: string) => {
      if (path === '/api/v1/calendar/trash/calendars') {
        return okResponse({
          items: [
            {
              id: 'cal_1',
              name: 'Projects',
              slug: 'projects',
              color: '#2563eb',
              hidden: false,
              dav_exposed: true,
              event_count: 1,
              deleted_at: '2027-03-18T12:00:00Z',
            },
          ],
          has_more: false,
          next_cursor: null,
          retention_days: 30,
        });
      }
      if (path === '/api/v1/calendar/trash/calendars/{id}') {
        return okResponse({
          id: 'cal_1',
          name: 'Projects',
          slug: 'projects',
          color: '#2563eb',
          hidden: false,
          dav_exposed: true,
          event_count: 1,
          deleted_at: '2027-03-18T12:00:00Z',
          events: [
            {
              id: 'evt_1',
              calendar_id: '',
              calendar_name: 'Projects',
              calendar_color: '#2563eb',
              calendar_trash_id: 'cal_1',
              summary: 'Kickoff',
              starts_at: '2027-03-20T09:00:00Z',
              deleted_at: '2027-03-18T12:00:00Z',
            },
          ],
        });
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    const postMock = jest.fn(async () =>
      okResponse({
        calendar: {
          id: 'cal_restored',
          name: 'Projects',
          slug: 'projects',
          color: '#2563eb',
          hidden: false,
          read_only: false,
          dav_exposed: true,
          order: 0,
          etag: '"cal_restored-1"',
        },
        restored_events: 1,
      }),
    );
    const deleteMock = jest.fn(async () => noContentResponse());
    const client = {
      GET: getMock,
      POST: postMock,
      DELETE: deleteMock,
    } as unknown as OutpostApiClient;

    await deleteLocalCalendar(client, 'cal_1', { ifMatch: '"cal_1-2"' });
    expect(deleteMock).toHaveBeenCalledWith('/api/v1/calendars/{id}', {
      params: { path: { id: 'cal_1' }, header: { 'If-Match': '"cal_1-2"' } },
    });

    const list = await fetchCalendarCollectionTrashListIfSupported(client, [
      MOBILE_CAPABILITIES.CALENDAR_TRASH,
    ]);
    expect(list.items).toHaveLength(1);
    expect(list.items?.[0]?.name).toBe('Projects');

    const detail = await fetchCalendarCollectionTrashDetail(client, 'cal_1');
    expect(detail.events).toHaveLength(1);
    expect(detail.events[0]?.summary).toBe('Kickoff');

    const restored = await restoreCalendarCollectionTrashItem(client, 'cal_1');
    expect(restored.calendar.id).toBe('cal_restored');
    expect(restored.restored_events).toBe(1);

    await deleteCalendarCollectionTrashItem(client, 'cal_1');
    expect(deleteMock).toHaveBeenCalledWith('/api/v1/calendar/trash/calendars/{id}', {
      params: { path: { id: 'cal_1' } },
    });
  });
});
