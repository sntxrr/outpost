import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  checkResponse,
  createOutpostClient,
  newIdempotencyKey,
  requireData,
} from '@outpost/api-client';

import { hasCapability, MOBILE_CAPABILITIES } from '../../src/auth/capabilities';
import {
  deleteCalendarCollectionTrashItem,
  deleteLocalCalendar,
  fetchCalendarCollectionTrashDetail,
  fetchCalendarCollectionTrashListIfSupported,
  mergeCalendarTrashEntries,
  resolveRecurringDeleteScopeCopy,
  restoreCalendarCollectionTrashItem,
  supportsCalendarTrash,
} from '../../src/screens/calendar/calendar-collection-trash';
import { startTestOutpostServer, type TestOutpostServer } from './harness';

async function fetchMetaCapabilities(server: TestOutpostServer): Promise<readonly string[]> {
  const res = await fetch(`${server.baseUrl}/api/v1/meta`);
  assert.equal(res.status, 200, `GET /api/v1/meta failed (${res.status})`);
  const meta = (await res.json()) as { capabilities?: string[] };
  return meta.capabilities ?? [];
}

describe('Mobile Calendar bundle + recurring partial Trash & ADR-0037 capability gating (#1323)', () => {
  it('verifies recurring occurrence/following Trash, re-attach & fallback restore, and local Calendar bundle Trash when calendar_trash is advertised', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    t.after(async () => {
      await server.stop();
    });

    const metaCaps = await fetchMetaCapabilities(server);
    if (!hasCapability(metaCaps, MOBILE_CAPABILITIES.CALENDAR_TRASH)) {
      t.skip(
        'Server does not advertise calendar_trash capability (ADR-0037 older-server floor compatibility)',
      );
      return;
    }

    const session = await server.bootstrapMobileSession({
      email: 'calendar-trash@example.test',
      username: 'calendartrash',
    });

    const meCaps = requireData(await session.apiClient.GET('/api/v1/me/capabilities'));
    assert.ok(
      hasCapability(meCaps.capabilities, MOBILE_CAPABILITIES.CALENDAR_TRASH),
      'GET /api/v1/me/capabilities must advertise calendar_trash identically to /api/v1/meta',
    );
    assert.deepEqual([...metaCaps].sort(), [...meCaps.capabilities].sort());
    assert.equal(supportsCalendarTrash(meCaps.capabilities), true);

    const recurringCopy = resolveRecurringDeleteScopeCopy(meCaps.capabilities, 30);
    assert.equal(recurringCopy.partialScopesMoveToTrash, true);
    assert.equal(recurringCopy.title, 'Move repeating event to Trash');
    assert.doesNotMatch(recurringCopy.subtitle, /permanent/i);

    // 1. Create a local Calendar and a 5-occurrence recurring Event.
    const cal = requireData(
      await session.apiClient.POST('/api/v1/calendars', {
        headers: { 'Idempotency-Key': newIdempotencyKey() },
        body: { name: 'Team Projects', color: '#8b5cf6' },
      }),
    );

    const series = requireData(
      await session.apiClient.POST('/api/v1/calendar/events', {
        headers: { 'Idempotency-Key': newIdempotencyKey() },
        body: {
          calendar_id: cal.id,
          summary: 'Weekly Sync',
          start: '2027-03-15T10:00:00',
          end: '2027-03-15T11:00:00',
          timezone: 'UTC',
          recurrence: { frequency: 'weekly', count: 5 },
        },
      }),
    );

    // 2. Delete a single occurrence ("This event only") -> allocates unique Trash ID and keeps parent live.
    const delOccRes = await session.apiClient.DELETE('/api/v1/calendar/events/{id}', {
      params: {
        path: { id: series.id },
        header: { 'If-Match': series.etag },
        query: { scope: 'occurrence', recurrence_id: '2027-03-22T10:00:00Z' },
      },
    });
    checkResponse(delOccRes);
    const occTrashId = delOccRes.response.headers.get('X-Outpost-Trash-Id')?.trim() ?? '';
    assert.ok(
      occTrashId && occTrashId !== series.id,
      `Expected unique partial Trash ID != ${series.id}, got ${occTrashId}`,
    );

    // 3. Delete "This and following events" starting Apr 5 -> allocates a second unique Trash ID.
    const refreshedSeries = requireData(
      await session.apiClient.GET('/api/v1/calendar/events/{id}', {
        params: { path: { id: series.id } },
      }),
    );
    const delFollowRes = await session.apiClient.DELETE('/api/v1/calendar/events/{id}', {
      params: {
        path: { id: series.id },
        header: { 'If-Match': refreshedSeries.etag },
        query: { scope: 'following', recurrence_id: '2027-04-05T10:00:00Z' },
      },
    });
    checkResponse(delFollowRes);
    const followTrashId = delFollowRes.response.headers.get('X-Outpost-Trash-Id')?.trim() ?? '';
    assert.ok(
      followTrashId && followTrashId !== series.id && followTrashId !== occTrashId,
      `Expected distinct following Trash ID, got ${followTrashId}`,
    );

    // Both partial entries coexist in Calendar Trash with accurate trash_kind metadata.
    const trashList = requireData(await session.apiClient.GET('/api/v1/calendar/trash'));
    const occTrash = (trashList.items ?? []).find((it) => it.id === occTrashId);
    const followTrash = (trashList.items ?? []).find((it) => it.id === followTrashId);
    assert.ok(occTrash, 'Expected single-occurrence Trash item in /api/v1/calendar/trash');
    assert.equal(occTrash.trash_kind, 'occurrence');
    assert.equal(occTrash.parent_event_id, series.id);
    assert.ok(followTrash, 'Expected following-tail Trash item in /api/v1/calendar/trash');
    assert.equal(followTrash.trash_kind, 'following');
    assert.equal(followTrash.parent_event_id, series.id);
    assert.equal(followTrash.recurring, true);

    // 4. Restore the following tail first -> re-attaches into parent restoring COUNT=5.
    const restoredFollow = requireData(
      await session.apiClient.POST('/api/v1/calendar/trash/{id}/restore', {
        params: { path: { id: followTrashId } },
      }),
    );
    assert.equal(restoredFollow.id, series.id);

    // 5. Restore the single occurrence -> now parent matches original shape again and re-attaches cleanly!
    const restoredOcc = requireData(
      await session.apiClient.POST('/api/v1/calendar/trash/{id}/restore', {
        params: { path: { id: occTrashId } },
      }),
    );
    assert.equal(restoredOcc.id, series.id);

    const occPage = requireData(
      await session.apiClient.GET('/api/v1/calendar/occurrences', {
        params: { query: { start: '2027-03-01', end: '2027-05-01', timezone: 'UTC' } },
      }),
    );
    const liveCount = (occPage.items ?? []).filter((it) => it.id === series.id).length;
    assert.equal(liveCount, 5, 'Expected all 5 occurrences restored back into the parent series');

    // 6. Local Calendar bundle Trash: delete, preview detail, merge, atomic restore, permanent delete.
    await deleteLocalCalendar(session.apiClient, cal.id);
    const trashedCals = await fetchCalendarCollectionTrashListIfSupported(
      session.apiClient,
      meCaps.capabilities,
    );
    const bundle = (trashedCals.items ?? []).find((c) => c.id === cal.id);
    assert.ok(bundle, 'Expected deleted local Calendar in /api/v1/calendar/trash/calendars');
    assert.equal(bundle.event_count, 1);

    const detail = await fetchCalendarCollectionTrashDetail(session.apiClient, cal.id);
    assert.equal(detail.events.length, 1);
    assert.equal(detail.events[0]?.id, series.id);

    const merged = mergeCalendarTrashEntries([], trashedCals.items ?? []);
    assert.ok(merged.some((e) => e.kind === 'calendar' && e.id === cal.id));

    const restoredBundle = await restoreCalendarCollectionTrashItem(session.apiClient, cal.id);
    assert.equal(restoredBundle.calendar.name, 'Team Projects');
    assert.equal(restoredBundle.restored_events, 1);

    await deleteLocalCalendar(session.apiClient, restoredBundle.calendar.id);
    await deleteCalendarCollectionTrashItem(session.apiClient, restoredBundle.calendar.id);
    const trashedAfterPurge = await fetchCalendarCollectionTrashListIfSupported(
      session.apiClient,
      meCaps.capabilities,
    );
    assert.equal(
      (trashedAfterPurge.items ?? []).some((c) => c.id === restoredBundle.calendar.id),
      false,
    );
  });

  it('keeps honest permanent-delete caveat for partial scopes and skips /api/v1/calendar/trash/calendars when calendar_trash is absent (ADR-0037 older Instance)', async (t) => {
    const server = await startTestOutpostServer({ signal: t.signal });
    t.after(async () => {
      await server.stop();
    });

    const session = await server.bootstrapMobileSession({
      email: 'calendar-trash-legacy@example.test',
      username: 'calendartrashlegacy',
    });

    const meCaps = requireData(await session.apiClient.GET('/api/v1/me/capabilities'));
    const olderInstanceCaps = meCaps.capabilities.filter(
      (cap) => cap !== MOBILE_CAPABILITIES.CALENDAR_TRASH,
    );

    assert.equal(supportsCalendarTrash(olderInstanceCaps), false);

    const legacyCopy = resolveRecurringDeleteScopeCopy(olderInstanceCaps, 30);
    assert.equal(legacyCopy.partialScopesMoveToTrash, false);
    assert.equal(legacyCopy.title, 'Delete repeating event');
    assert.match(legacyCopy.subtitle, /permanently/i);
    assert.match(legacyCopy.subtitle, /All events/i);

    const requestedPaths: string[] = [];
    const countingFetch: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      requestedPaths.push(url.pathname);
      return fetch(input, init);
    };
    const countingClient = createOutpostClient({
      baseUrl: server.baseUrl,
      auth: { mode: 'bearer', getAccessToken: async () => session.accessToken },
      fetch: countingFetch,
    });

    const emptyCals = await fetchCalendarCollectionTrashListIfSupported(
      countingClient,
      olderInstanceCaps,
    );
    assert.deepEqual(emptyCals.items, []);
    assert.equal(
      requestedPaths.some((p) => p.startsWith('/api/v1/calendar/trash/calendars')),
      false,
      'Must never request /api/v1/calendar/trash/calendars when calendar_trash is absent',
    );

    // Baseline Calendar Trash list continues working cleanly without hitting bundle endpoints.
    const soloTrash = requireData(await countingClient.GET('/api/v1/calendar/trash'));
    assert.ok(Array.isArray(soloTrash.items));
    checkResponse(await countingClient.GET('/api/v1/calendars'));
    assert.equal(
      requestedPaths.some((p) => p.startsWith('/api/v1/calendar/trash/calendars')),
      false,
    );
  });
});
