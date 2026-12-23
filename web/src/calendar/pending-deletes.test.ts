import { describe, expect, it, vi } from 'vitest';
import type { ToastOptions } from '../components/ui/toast';
import {
  createHeldDeleteCoordinator,
  type HeldDeleteToastHost,
  type HeldDeleteWindowTarget,
} from '../shell/held-deletes';
import {
  calendarDeleteQuery,
  calendarDeleteURL,
  createCalendarDeleteQueue,
  deletePending,
  deleteWithUndo,
  sendCalendarDeleteImmediate,
  type CalendarDeleteTransport,
  type PendingDelete,
} from './pending-deletes';

function createDeferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Calendar ETag-chaining delete queue', () => {
  it('sends a single delete with its original ETag without fetching a fresh ETag', async () => {
    const getEventETag = vi.fn<CalendarDeleteTransport['getEventETag']>(async () => '"fresh"');
    const deleteEvent = vi.fn<CalendarDeleteTransport['deleteEvent']>(async () => undefined);
    const deleteEventKeepalive = vi.fn<CalendarDeleteTransport['deleteEventKeepalive']>();

    const queue = createCalendarDeleteQueue({ getEventETag, deleteEvent, deleteEventKeepalive });
    const item: PendingDelete = { id: 'evt-1', etag: '"v1"' };

    await queue.send(item);

    expect(getEventETag).not.toHaveBeenCalled();
    expect(deleteEvent).toHaveBeenCalledWith(item, '"v1"');

    queue.sendKeepalive(item);
    expect(deleteEventKeepalive).toHaveBeenCalledWith(item);
  });

  it('serializes overlapping deletes on the same series and chains fresh ETags across three deletes', async () => {
    const log: string[] = [];
    const firstDelete = createDeferred();
    const secondDeleteStarted = createDeferred();
    const secondDelete = createDeferred();
    let currentETag = '"v1"';

    const getEventETag = vi.fn<CalendarDeleteTransport['getEventETag']>(async (id) => {
      log.push(`get:${id}->${currentETag}`);
      return currentETag;
    });

    const deleteEvent = vi.fn<CalendarDeleteTransport['deleteEvent']>(async (item, etag) => {
      log.push(`delete:${item.recurrenceID}:${etag}`);
      if (item.recurrenceID === '2027-03-15') {
        await firstDelete.promise;
        currentETag = '"v2"';
      } else if (item.recurrenceID === '2027-03-16') {
        secondDeleteStarted.resolve();
        await secondDelete.promise;
        currentETag = '"v3"';
      }
    });

    const queue = createCalendarDeleteQueue({
      getEventETag,
      deleteEvent,
      deleteEventKeepalive: vi.fn(),
    });

    const occ1: PendingDelete = { id: 'series-1', etag: '"v1"', scope: 'occurrence', recurrenceID: '2027-03-15' };
    const occ2: PendingDelete = { id: 'series-1', etag: '"v1"', scope: 'occurrence', recurrenceID: '2027-03-16' };
    const occ3: PendingDelete = { id: 'series-1', etag: '"v1"', scope: 'occurrence', recurrenceID: '2027-03-17' };

    const p1 = queue.send(occ1);
    const p2 = queue.send(occ2);
    const p3 = queue.send(occ3);

    // Only the first delete has started; the second and third are queued behind it.
    expect(log).toEqual(['delete:2027-03-15:"v1"']);

    firstDelete.resolve();
    await p1;
    await secondDeleteStarted.promise;
    expect(log).toEqual([
      'delete:2027-03-15:"v1"',
      'get:series-1->"v2"',
      'delete:2027-03-16:"v2"',
    ]);

    secondDelete.resolve();
    await Promise.all([p2, p3]);

    expect(log).toEqual([
      'delete:2027-03-15:"v1"',
      'get:series-1->"v2"',
      'delete:2027-03-16:"v2"',
      'get:series-1->"v3"',
      'delete:2027-03-17:"v3"',
    ]);
    expect(getEventETag).toHaveBeenCalledTimes(2);

    // Once the queue drains, a later delete on the same event starts fresh without calling getEventETag.
    await queue.send({ id: 'series-1', etag: '"v4"', scope: 'series' });
    expect(getEventETag).toHaveBeenCalledTimes(2);
    expect(deleteEvent).toHaveBeenLastCalledWith({ id: 'series-1', etag: '"v4"', scope: 'series' }, '"v4"');
  });

  it('keeps the original ETag and skips getEventETag when the preceding delete in the series fails', async () => {
    const firstDelete = createDeferred();
    const getEventETag = vi.fn<CalendarDeleteTransport['getEventETag']>(async () => '"v2"');
    const deleteEvent = vi.fn<CalendarDeleteTransport['deleteEvent']>(async (item) => {
      if (item.recurrenceID === '2027-03-15') {
        await firstDelete.promise;
        throw new Error('500 failed');
      }
    });

    const queue = createCalendarDeleteQueue({
      getEventETag,
      deleteEvent,
      deleteEventKeepalive: vi.fn(),
    });

    const p1 = queue.send({ id: 'series-1', etag: '"v1"', scope: 'occurrence', recurrenceID: '2027-03-15' });
    const p2 = queue.send({ id: 'series-1', etag: '"v1"', scope: 'occurrence', recurrenceID: '2027-03-16' });

    firstDelete.resolve();
    await expect(p1).rejects.toThrow('500 failed');
    await expect(p2).resolves.toBeUndefined();

    expect(getEventETag).not.toHaveBeenCalled();
    expect(deleteEvent).toHaveBeenNthCalledWith(
      2,
      { id: 'series-1', etag: '"v1"', scope: 'occurrence', recurrenceID: '2027-03-16' },
      '"v1"',
    );
  });

  it('runs deletes for distinct events in parallel without blocking each other', async () => {
    const gateA = createDeferred();
    const started: string[] = [];

    const deleteEvent = vi.fn<CalendarDeleteTransport['deleteEvent']>(async (item) => {
      started.push(item.id);
      if (item.id === 'evt-a') await gateA.promise;
    });

    const queue = createCalendarDeleteQueue({
      getEventETag: vi.fn(async () => '"unused"'),
      deleteEvent,
      deleteEventKeepalive: vi.fn(),
    });

    const pA = queue.send({ id: 'evt-a', etag: '"a1"' });
    const pB = queue.send({ id: 'evt-b', etag: '"b1"' });

    await pB;
    expect(started).toEqual(['evt-a', 'evt-b']);

    gateA.resolve();
    await pA;
  });

  it('plugs into HeldDeleteCoordinator so sign-out flush chains ETags and pagehide uses keepalive', async () => {
    let nextID = 0;
    const openToasts = new Map<string, ToastOptions>();
    const toasts: HeldDeleteToastHost = {
      show(options) {
        const id = options.id ?? `cal-toast-${++nextID}`;
        openToasts.set(id, options);
        return id;
      },
      close(id) {
        const toast = openToasts.get(id);
        if (!toast) return;
        openToasts.delete(id);
        toast.onClose?.({ acted: false });
      },
    };
    const pageHide = new Set<() => void>();
    const pageShow = new Set<(event: { persisted: boolean }) => void>();
    const target: HeldDeleteWindowTarget = {
      addEventListener(type: 'pagehide' | 'pageshow', fn: unknown) {
        if (type === 'pagehide') pageHide.add(fn as () => void);
        else pageShow.add(fn as (event: { persisted: boolean }) => void);
      },
      removeEventListener(type: 'pagehide' | 'pageshow', fn: unknown) {
        if (type === 'pagehide') pageHide.delete(fn as () => void);
        else pageShow.delete(fn as (event: { persisted: boolean }) => void);
      },
    };

    const coordinator = createHeldDeleteCoordinator({ toasts, target });
    const usedETags: string[] = [];
    const keepalives: PendingDelete[] = [];
    let serverETag = '"v1"';
    const queue = createCalendarDeleteQueue({
      getEventETag: async () => serverETag,
      deleteEvent: async (_item, etag) => {
        usedETags.push(etag);
        serverETag = '"v2"';
      },
      deleteEventKeepalive: (item) => keepalives.push(item),
    });

    const settled = vi.fn();
    deleteWithUndo({ id: 'series-x', etag: '"v1"', scope: 'occurrence', recurrenceID: '2027-04-01' }, settled, coordinator, queue);
    deleteWithUndo({ id: 'series-x', etag: '"v1"', scope: 'occurrence', recurrenceID: '2027-04-02' }, settled, coordinator, queue);

    await coordinator.flush();
    expect(usedETags).toEqual(['"v1"', '"v2"']);
    // Sign-out flush clears pending state without triggering unnecessary Calendar query reloads.
    expect(settled).not.toHaveBeenCalled();
    expect(openToasts.size).toBe(0);

    // Separate delete flushed synchronously via pagehide + bfcache pageshow cleanup.
    const settledAfterPageHide = vi.fn();
    const keepaliveItem: PendingDelete = { id: 'evt-k', etag: '"k1"' };
    deleteWithUndo(keepaliveItem, settledAfterPageHide, coordinator, queue);
    for (const fn of pageHide) fn();
    expect(keepalives).toEqual([keepaliveItem]);
    for (const fn of pageShow) fn({ persisted: true });
    await Promise.resolve();
    expect(settledAfterPageHide).toHaveBeenCalledTimes(1);
    expect(keepalives).toHaveLength(1);

    coordinator.dispose();
  });

  it('builds delete query params, URLs, and pending-delete occurrence matching accurately', () => {
    const occ: PendingDelete = {
      id: 'evt/1',
      etag: '"e1"',
      scope: 'occurrence',
      recurrenceID: '2027-03-16T10:00:00Z',
      sendFrom: 'acc_1',
      sendTo: ['a@example.test', 'b@example.test'],
    };
    expect(calendarDeleteQuery(occ)).toEqual({
      scope: 'occurrence',
      recurrence_id: '2027-03-16T10:00:00Z',
      send_invitations_from: 'acc_1',
      send_invitations_to: ['a@example.test', 'b@example.test'],
    });
    expect(calendarDeleteURL(occ)).toBe(
      '/api/v1/calendar/events/evt%2F1?scope=occurrence&recurrence_id=2027-03-16T10%3A00%3A00Z&send_invitations_from=acc_1&send_invitations_to=a%40example.test&send_invitations_to=b%40example.test',
    );

    expect(deletePending([occ], { id: 'evt/1', recurrence_id: '2027-03-16T10:00:00Z' })).toBe(true);
    expect(deletePending([occ], { id: 'evt/1', recurrence_id: '2027-03-17T10:00:00Z' })).toBe(false);

    const following: PendingDelete = { id: 'evt/1', etag: '"e1"', scope: 'following', recurrenceID: '2027-03-16' };
    expect(deletePending([following], { id: 'evt/1', recurrence_id: '2027-03-15' })).toBe(false);
    expect(deletePending([following], { id: 'evt/1', recurrence_id: '2027-03-16' })).toBe(true);
    expect(deletePending([following], { id: 'evt/1', recurrence_id: '2027-03-18' })).toBe(true);

    const withKeep: PendingDelete = { id: 'evt-2', etag: '"e2"', followingTasksAction: 'keep' };
    expect(calendarDeleteQuery(withKeep)).toEqual({ following_tasks_action: 'keep' });
    expect(calendarDeleteURL(withKeep)).toBe('/api/v1/calendar/events/evt-2?following_tasks_action=keep');

    const withDelete: PendingDelete = { id: 'evt-3', etag: '"e3"', scope: 'series', followingTasksAction: 'delete' };
    expect(calendarDeleteQuery(withDelete)).toEqual({ scope: 'series', following_tasks_action: 'delete' });
    expect(calendarDeleteURL(withDelete)).toBe('/api/v1/calendar/events/evt-3?scope=series&following_tasks_action=delete');
  });

  it('holds cancellation deletes behind Undo with Trash copy so Undo prevents sending cancellation emails', async () => {
    const shown: ToastOptions[] = [];
    const coordinator = createHeldDeleteCoordinator({
      toasts: {
        show: (opts) => {
          shown.push(opts);
          return `t-${shown.length}`;
        },
        close: () => {},
      },
      target: undefined,
    });
    const deleteEvent = vi.fn(async () => {});
    const queue = createCalendarDeleteQueue({
      getEventETag: async () => undefined,
      deleteEvent,
      deleteEventKeepalive: () => {},
    });

    deleteWithUndo(
      { id: 'evt-cancel', etag: '"c1"', title: 'Design review', sendFrom: 'acc_1', sendTo: ['guest@example.test'] },
      () => {},
      coordinator,
      queue,
    );

    expect(shown).toHaveLength(1);
    expect(shown[0]!.message).toBe('Moved "Design review" to Trash');
    expect(shown[0]!.titleParts).toEqual({
      prefix: 'Moved "',
      truncate: 'Design review',
      suffix: '" to Trash',
    });
    expect(shown[0]!.detail).toBe('Cancellation emails send when this closes.');
    expect(deleteEvent).not.toHaveBeenCalled();

    shown[0]!.action?.run();
    shown[0]!.onClose?.({ acted: true });
    await Promise.resolve();
    expect(deleteEvent).not.toHaveBeenCalled();

    deleteWithUndo(
      { id: 'series-cancel', etag: '"s1"', title: 'Weekly sync', scope: 'series', sendFrom: 'acc_1', sendTo: ['guest@example.test'] },
      () => {},
      coordinator,
      queue,
    );
    expect(shown).toHaveLength(2);
    expect(shown[1]!.message).toBe('Moved "Weekly sync" series to Trash');
    expect(shown[1]!.titleParts).toEqual({
      prefix: 'Moved "',
      truncate: 'Weekly sync',
      suffix: '" series to Trash',
    });

    coordinator.dispose();
  });

  it('sendCalendarDeleteImmediate chains ETags and returns distinct X-Outpost-Trash-Id values for overlapping occurrence deletes', async () => {
    const firstGate = createDeferred();
    let etag = '"v1"';
    const seenETags: string[] = [];
    const queue = createCalendarDeleteQueue({
      getEventETag: async () => etag,
      deleteEvent: async (item, reqETag) => {
        seenETags.push(reqETag);
        if (item.recurrenceID === '2027-03-16') {
          await firstGate.promise;
          etag = '"v2"';
          return 'evt_trash_1';
        }
        etag = '"v3"';
        return 'evt_trash_2';
      },
      deleteEventKeepalive: () => {},
    });

    const p1 = sendCalendarDeleteImmediate(
      { id: 'series-fast', etag: '"v1"', scope: 'occurrence', recurrenceID: '2027-03-16' },
      async () => {},
      queue,
    );
    const p2 = sendCalendarDeleteImmediate(
      { id: 'series-fast', etag: '"v1"', scope: 'occurrence', recurrenceID: '2027-03-17' },
      async () => {},
      queue,
    );

    firstGate.resolve();
    const [id1, id2] = await Promise.all([p1, p2]);
    expect(seenETags).toEqual(['"v1"', '"v2"']);
    expect([id1, id2]).toEqual(['evt_trash_1', 'evt_trash_2']);
  });
});
