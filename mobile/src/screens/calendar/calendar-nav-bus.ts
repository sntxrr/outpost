import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';

import { isValidCivilDate } from '@/calendar-primitives';

import { isCalendarViewMode, type CalendarViewMode } from './calendar-projection';

export type CalendarNavigationSource =
  | 'workbench-mini-calendar'
  | 'overlay-link'
  | 'search'
  | 'other';

export interface CalendarNavigationTarget {
  /** Target civil date (`YYYY-MM-DD`). */
  readonly date: string;
  /** Optional Calendar view to switch into upon arrival. */
  readonly view?: CalendarViewMode;
  /** Optional event ID to focus/open after navigating. */
  readonly eventId?: string;
  /** Optional occurrence recurrence_id when focusing a recurring instance. */
  readonly recurrenceId?: string;
  readonly source?: CalendarNavigationSource;
}

export interface CalendarNavigationRequest extends CalendarNavigationTarget {
  readonly seq: number;
}

type CalendarNavigationListener = (request: CalendarNavigationRequest) => void;

let currentRequest: CalendarNavigationRequest | null = null;
let nextSeq = 1;
const snapshotListeners = new Set<() => void>();
const imperativeListeners = new Set<CalendarNavigationListener>();

function notifySnapshotListeners(): void {
  for (const listener of [...snapshotListeners]) {
    if (snapshotListeners.has(listener)) {
      listener();
    }
  }
}

/**
 * Requests Calendar to jump directly to `target.date` (and optional view/event).
 * Consumed by `CalendarScreen` so tablet `Workbench`'s Mini Calendar and cross-App
 * links can navigate Calendar without coupling files.
 */
export function requestCalendarNavigation(
  target: CalendarNavigationTarget,
): CalendarNavigationRequest | null {
  const date = typeof target.date === 'string' ? target.date.trim() : '';
  if (!isValidCivilDate(date)) {
    return null;
  }

  const request: CalendarNavigationRequest = {
    seq: nextSeq++,
    date,
    ...(target.view && isCalendarViewMode(target.view) ? { view: target.view } : {}),
    ...(target.eventId?.trim() ? { eventId: target.eventId.trim() } : {}),
    ...(target.recurrenceId?.trim() ? { recurrenceId: target.recurrenceId.trim() } : {}),
    ...(target.source ? { source: target.source } : {}),
  };

  if (imperativeListeners.size > 0) {
    currentRequest = null;
    for (const listener of [...imperativeListeners]) {
      if (imperativeListeners.has(listener)) {
        listener(request);
      }
    }
    notifySnapshotListeners();
    return request;
  }

  currentRequest = request;
  notifySnapshotListeners();
  return request;
}

/**
 * Convenience helper for `Workbench`'s Mini Calendar to jump Calendar directly
 * to any civil date (`YYYY-MM-DD`).
 */
export function jumpCalendarToDate(
  date: string,
  options?: {
    readonly view?: CalendarViewMode;
    readonly source?: CalendarNavigationSource;
  },
): CalendarNavigationRequest | null {
  return requestCalendarNavigation({
    date,
    view: options?.view,
    source: options?.source ?? 'workbench-mini-calendar',
  });
}

/** Marks any pending Calendar navigation request up to `seq` as consumed. */
export function consumeCalendarNavigationRequest(seq: number): void {
  if (currentRequest && currentRequest.seq <= seq) {
    currentRequest = null;
    notifySnapshotListeners();
  }
}

/** Atomically reads and clears any pending unconsumed Calendar navigation request. */
export function takePendingCalendarNavigationRequest(): CalendarNavigationRequest | null {
  if (!currentRequest) {
    return null;
  }
  const pending = currentRequest;
  currentRequest = null;
  notifySnapshotListeners();
  return pending;
}

/**
 * Subscribes to live Calendar navigation requests. While at least one listener is
 * attached, requests deliver directly without leaving stale pending state.
 */
export function subscribeCalendarNavigationRequests(
  listener: CalendarNavigationListener,
): () => void {
  imperativeListeners.add(listener);
  return () => {
    imperativeListeners.delete(listener);
  };
}

/** Clears any queued Calendar navigation request (used when resetting session state or in test teardown). */
export function resetCalendarNavigationBus(): void {
  if (currentRequest === null) {
    return;
  }
  currentRequest = null;
  notifySnapshotListeners();
}

function subscribeSnapshot(listener: () => void): () => void {
  snapshotListeners.add(listener);
  return () => {
    snapshotListeners.delete(listener);
  };
}

function getSnapshot(): CalendarNavigationRequest | null {
  return currentRequest;
}

export function useCalendarNavigationRequest(): CalendarNavigationRequest | null {
  return useSyncExternalStore(subscribeSnapshot, getSnapshot, getSnapshot);
}

/**
 * Host hook mounted by `CalendarScreen`: immediately drains any pending date jump
 * queued before Calendar mounted, then delivers every subsequent jump live.
 */
export function useCalendarNavigationListener(
  onNavigate: (request: CalendarNavigationRequest) => void,
): void {
  const callbackRef = useRef(onNavigate);

  useLayoutEffect(() => {
    callbackRef.current = onNavigate;
  }, [onNavigate]);

  useEffect(() => {
    const unsubscribe = subscribeCalendarNavigationRequests((request) => {
      callbackRef.current(request);
    });
    const pending = takePendingCalendarNavigationRequest();
    if (pending) {
      callbackRef.current(pending);
    }
    return unsubscribe;
  }, []);
}
