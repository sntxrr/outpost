/*
 * Calendar adapter for the Shell Held-Delete Coordinator.
 *
 * A deleted event leaves the grid at once, while the request waits for the
 * Undo toast to close. Undo puts back the very same event (same ID, UID, and
 * exceptions) so synced devices never see it go. Sign-out and page unload are
 * coordinated by the Shell Held-Delete Coordinator (`shell/held-deletes.ts`).
 *
 * Calendar plugs its sequential ETag-chaining delete queue into the
 * coordinator so two occurrences of one recurring series deleted close
 * together execute in turn and refresh the series ETag between deletes.
 */
import { useSyncExternalStore } from 'react';
import { apiClient } from '../api/client';
import { checkResponse } from '../api/result';
import { showToast } from '../components/ui/toast';
import { formatSeriesTrashToast, formatSingleTrashToast } from '../components/ui/trash-toast';
import { heldDeleteCoordinator, type HeldDeleteCoordinator } from '../shell/held-deletes';
import type { CalendarEvent } from './dates';
import type { RecurrenceScope } from './event-mutation';

export type PendingDelete = {
  id: string;
  etag: string;
  /** Event title shown in Trash/Undo toast notices. */
  title?: string;
  /** Present when only part of a series goes. */
  scope?: RecurrenceScope;
  recurrenceID?: string;
  sendFrom?: string;
  sendTo?: string[];
  /** Present when the User chose whether to keep or delete tasks following the event. */
  followingTasksAction?: 'keep' | 'delete';
};

export interface CalendarDeleteTransport {
  getEventETag: (id: string) => Promise<string | undefined>;
  deleteEvent: (item: PendingDelete, etag: string) => Promise<string | void>;
  deleteEventKeepalive: (item: PendingDelete) => void;
}

export interface CalendarDeleteQueue {
  send: (item: PendingDelete) => Promise<string | undefined>;
  sendKeepalive: (item: PendingDelete) => void;
}

let pending: PendingDelete[] = [];
const listeners = new Set<() => void>();

function set(next: PendingDelete[]) {
  pending = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The deletes waiting on their toasts, for hiding their events. */
export function usePendingDeletes() {
  return useSyncExternalStore(subscribe, () => pending, () => pending);
}

/** Whether a listed occurrence belongs to a delete that is waiting. */
export function deletePending(deletes: readonly PendingDelete[], item: Pick<CalendarEvent, 'id' | 'recurrence_id'>) {
  return deletes.some(({ id, scope, recurrenceID }) => {
    if (id !== item.id) return false;
    if (!scope || scope === 'series' || !recurrenceID) return true;
    if (!item.recurrence_id) return false;
    // Recurrence IDs of one series share a format, so they sort by time.
    return scope === 'occurrence' ? item.recurrence_id === recurrenceID : item.recurrence_id >= recurrenceID;
  });
}

export function calendarDeleteQuery({ scope, recurrenceID, sendFrom, sendTo, followingTasksAction }: PendingDelete) {
  return {
    ...(scope ? { scope } : {}),
    ...(scope && scope !== 'series' && recurrenceID ? { recurrence_id: recurrenceID } : {}),
    ...(sendFrom ? { send_invitations_from: sendFrom, send_invitations_to: sendTo ?? [] } : {}),
    ...(followingTasksAction ? { following_tasks_action: followingTasksAction } : {}),
  };
}

export function calendarDeleteURL(item: PendingDelete): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(calendarDeleteQuery(item))) {
    for (const part of Array.isArray(value) ? value : [value]) search.append(key, part);
  }
  return '/api/v1/calendar/events/' + encodeURIComponent(item.id) + (search.size ? '?' + search : '');
}

const defaultTransport: CalendarDeleteTransport = {
  async getEventETag(id) {
    const current = await apiClient.GET('/api/v1/calendar/events/{id}', { params: { path: { id } } });
    return current.data?.etag;
  },
  async deleteEvent(item, etag) {
    const res = await apiClient.DELETE('/api/v1/calendar/events/{id}', {
      params: { path: { id: item.id }, query: calendarDeleteQuery(item), header: { 'If-Match': etag } },
    });
    checkResponse(res);
    return res.response.headers.get('X-Outpost-Trash-Id')?.trim() || undefined;
  },
  deleteEventKeepalive(item) {
    void fetch(calendarDeleteURL(item), {
      method: 'DELETE',
      keepalive: true,
      credentials: 'same-origin',
      headers: { 'If-Match': item.etag },
    }).catch(() => {});
  },
};

/*
 * Creates Calendar's sequential ETag-chaining delete queue. Two occurrences of
 * one series deleted close together both hold the series version they saw; the
 * second goes after the first and uses the version the first one left, so it is
 * not refused as a conflicting edit.
 */
export function createCalendarDeleteQueue(
  transport: CalendarDeleteTransport = defaultTransport,
): CalendarDeleteQueue {
  const queues = new Map<string, Promise<boolean>>();

  function send(item: PendingDelete): Promise<string | undefined> {
    const before = queues.get(item.id);
    const request = (async (): Promise<string | undefined> => {
      let etag = item.etag;
      if (before && await before) {
        const currentETag = await transport.getEventETag(item.id);
        if (currentETag) etag = currentETag;
      }
      const trashID = await transport.deleteEvent(item, etag);
      return trashID || undefined;
    })();
    const done = request.then(() => true, () => false);
    queues.set(item.id, done);
    void done.then(() => {
      if (queues.get(item.id) === done) queues.delete(item.id);
    });
    return request;
  }

  // Synchronous pagehide unload deletes fire with keepalive and cannot await
  // intermediate ETag refreshes across chained recurring occurrences.
  function sendKeepalive(item: PendingDelete): void {
    transport.deleteEventKeepalive(item);
  }

  return { send, sendKeepalive };
}

const calendarDeleteQueue = createCalendarDeleteQueue();

/**
 * Optimistically hides the deleted event/occurrence immediately, serializes
 * overlapping deletes on the same recurring series through the ETag-chaining
 * queue (returning `X-Outpost-Trash-Id` when present), and removes the pending
 * entry only after `settled` refreshes the Calendar queries.
 */
export async function sendCalendarDeleteImmediate(
  item: PendingDelete,
  settled: () => Promise<void> | void,
  queue: CalendarDeleteQueue = calendarDeleteQueue,
): Promise<string | undefined> {
  set([...pending, item]);
  try {
    return await queue.send(item);
  } finally {
    try {
      await settled();
    } finally {
      set(pending.filter((entry) => entry !== item));
    }
  }
}

/**
 * Hides the event and offers Undo via the Shell Held-Delete Coordinator; the
 * delete is sent when the toast closes, on sign-out, or on page unload.
 * `settled` runs after the server has it, to reload the Calendar.
 */
export function deleteWithUndo(
  item: PendingDelete,
  settled: () => Promise<void> | void,
  coordinator: HeldDeleteCoordinator = heldDeleteCoordinator,
  queue: CalendarDeleteQueue = calendarDeleteQueue,
) {
  set([...pending, item]);
  const removePending = () => set(pending.filter((entry) => entry !== item));
  const finish = async () => {
    try {
      // Reload before showing it again, so a deleted event never flashes back.
      await settled();
    } finally {
      removePending();
    }
  };
  const sendsCancellations = Boolean(item.sendFrom && item.sendTo?.length);
  const trashCopy = item.scope === 'series'
    ? formatSeriesTrashToast(item.title)
    : formatSingleTrashToast(item.title, 'event');
  const detail = sendsCancellations
    ? (item.followingTasksAction === 'delete'
      ? 'Cancellation emails send and linked tasks move to Tasks Trash when this closes.'
      : 'Cancellation emails send when this closes.')
    : undefined;
  coordinator.hold({
    message: trashCopy.message,
    ...(trashCopy.titleParts ? { titleParts: trashCopy.titleParts } : {}),
    ...(detail ? { detail } : {}),
    commit: async () => { await queue.send(item); },
    commitSync: () => queue.sendKeepalive(item),
    onUndo: removePending,
    onCommitted: finish,
    onFlushed: removePending,
    onError: async (failure) => {
      showToast({
        message: 'Could not delete the event',
        detail: failure instanceof Error ? failure.message : undefined,
        tone: 'error',
      });
      await finish();
    },
  });
}
