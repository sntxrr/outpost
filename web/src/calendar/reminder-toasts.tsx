import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import {
  dismissalsToRevisionMap,
  notificationDismissalsQuery,
  upsertNotificationDismissals,
} from '../notifications/dismissals';
import {
  NOTIFICATION_ICON_URL,
  calendarNotificationTag,
  calendarNotificationTarget,
  closeNotificationsByTags,
  closeServiceWorkerNotifications,
  registerOpenNotificationTarget,
  trackTabNotification,
  useRespondOpenNotificationTargets,
  useWebPushState,
} from '../notifications/web-push';
import './reminder-toasts.css';

type Reminder = components['schemas']['CalendarReminderResource'];
export interface CalendarReminderEntry {
  reminder: Reminder;
  key: string;
  due: number;
}
type Toast = CalendarReminderEntry;
const pollInterval = 15_000;
const overlap = 2 * 60_000;
const maxCatchUp = 60 * 60_000;

const emptyReminders: readonly CalendarReminderEntry[] = [];
const activeRemindersByUser = new Map<string, readonly CalendarReminderEntry[]>();
const clearLocalHandlersByUser = new Map<string, (key: string) => void>();
const reminderListeners = new Set<() => void>();

export function calendarReminderDismissalID(key: string): string {
  return `calendar:${key}`;
}

function publishActiveReminders(userID: string, entries: readonly CalendarReminderEntry[]) {
  activeRemindersByUser.set(userID, entries.length === 0 ? emptyReminders : entries);
  reminderListeners.forEach((listener) => listener());
}

/** Live list of unacknowledged due Calendar reminders for the Workspace Header Notification Bell. */
export function useUnacknowledgedCalendarReminders(userID: string): readonly CalendarReminderEntry[] {
  return useSyncExternalStore(
    (listener) => {
      reminderListeners.add(listener);
      return () => reminderListeners.delete(listener);
    },
    () => activeRemindersByUser.get(userID) ?? emptyReminders,
  );
}

/**
 * Clears a Calendar reminder from the local live toast tray and Bell snapshot
 * immediately (persistence is handled by `upsertNotificationDismissals`).
 */
export function clearCalendarReminderLocal(userID: string, key: string) {
  const handler = clearLocalHandlersByUser.get(userID);
  if (handler) {
    handler(key);
    return;
  }
  const current = activeRemindersByUser.get(userID) ?? emptyReminders;
  const target = current.find((entry) => entry.key === key);
  if (target) {
    void closeNotificationsByTags([calendarNotificationTag(target.reminder.event_id, target.reminder.recurrence_id)], userID);
  }
  publishActiveReminders(userID, current.filter((entry) => entry.key !== key));
}

export function calendarReminderTarget(reminder: Reminder) {
  return { date: reminder.date, view: 'agenda' as const, event: reminder.event_id, occurrence: reminder.recurrence_id };
}

function title(reminder: Reminder) {
  return reminder.summary || 'Untitled event';
}

// Per-browser reload & new-tab catch-up only (stores key -> due timestamp; never stores dismissals).
function readSeenReminders(key: string): Map<string, number> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (!Array.isArray(parsed)) return new Map();
    const out = new Map<string, number>();
    for (const entry of parsed) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'number') {
        out.set(entry[0], entry[1]);
      }
    }
    return out;
  } catch {
    return new Map();
  }
}

function writeSeenReminders(key: string, seen: Map<string, number>) {
  try {
    if (seen.size === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify([...seen]));
  } catch {
    // In-memory state is still available when localStorage is disabled.
  }
}

function reminderBlocked() {
  return document.querySelector('dialog:modal, dialog[open][data-draft-editor], .calendar-editor') !== null;
}

export function CalendarReminderToasts({ userID, timezone, desktop }: {
  userID: string;
  timezone: string;
  desktop: boolean;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  useRespondOpenNotificationTargets();
  const webPush = useWebPushState(userID, 'calendar');
  const inTabDesktop = desktop && webPush.ready && !webPush.active;
  const seenStorageKey = 'outpost.calendar.reminder-seen.' + userID;
  const [seen] = useState(() => readSeenReminders(seenStorageKey));
  const presented = useRef(new Set<string>());
  const pendingDesktop = useRef<Toast[]>([]);
  const [active, setActive] = useState<Toast[]>([]);
  const activeRef = useRef<Toast[]>(active);
  activeRef.current = active;
  const [blockedByModal, setBlockedByModal] = useState(false);
  const tray = useRef<HTMLElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const lastCheck = useRef<number | undefined>(undefined);
  const notifications = useRef(new Map<string, Notification>());

  const dismissalsQuery = useQuery(notificationDismissalsQuery(userID));
  const dismissalsReady = dismissalsQuery.data !== undefined;
  const dismissedMap = useMemo(
    () => dismissalsToRevisionMap(dismissalsQuery.data),
    [dismissalsQuery.data],
  );
  const dismissedMapRef = useRef(dismissedMap);
  dismissedMapRef.current = dismissedMap;

  const { data } = useQuery({
    queryKey: ['calendar', userID, 'reminders', timezone],
    refetchInterval: pollInterval,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: 'always',
    queryFn: async ({ signal }) => {
      const now = Date.now();
      // Overlap polls to cover newly written events, catch up after a reload or
      // suspended tab, and reconcile active reminders if the event is edited/deleted.
      let from = Math.min(lastCheck.current ?? now, now) - overlap;
      for (const due of seen.values()) {
        from = Math.min(from, due - 1);
      }
      const since = Math.max(now - maxCatchUp, Math.min(from, now - 1000));
      const toasts: Toast[] = [];
      let after: string | undefined;
      do {
        const page = requireData(await apiClient.GET('/api/v1/calendar/reminders', {
          signal, params: { query: { from: new Date(since).toISOString(), through: new Date(now).toISOString(), timezone, after } },
        }));
        for (const reminder of page.items ?? []) {
          for (const at of reminder.due_at ?? []) {
            const key = JSON.stringify([reminder.event_id, reminder.recurrence_id, at]);
            toasts.push({ reminder, key, due: Date.parse(at) });
          }
        }
        after = page.next_cursor ?? undefined;
      } while (after);
      lastCheck.current = now;
      return { toasts: toasts.sort((a, b) => a.due - b.due), since, through: now };
    },
  });

  const clearLocal = useCallback((key: string, restoreFocus = false) => {
    const target = activeRef.current.find((toast) => toast.key === key);
    const tag = target ? calendarNotificationTag(target.reminder.event_id, target.reminder.recurrence_id) : null;
    if (seen.delete(key)) {
      writeSeenReminders(seenStorageKey, seen);
    }
    presented.current.delete(key);
    pendingDesktop.current = pendingDesktop.current.filter((toast) => toast.key !== key);
    setActive((current) => {
      const next = current.filter((toast) => toast.key !== key);
      activeRef.current = next;
      return next;
    });
    notifications.current.get(key)?.close();
    notifications.current.delete(key);
    if (tag) {
      void closeNotificationsByTags([tag], userID);
    }
    if (restoreFocus) {
      requestAnimationFrame(() => {
        const next = tray.current?.querySelector('a');
        const previous = returnFocus.current;
        (next ?? (previous?.isConnected ? previous : document.getElementById('workspace-main')))?.focus();
      });
    }
    return { target, tag };
  }, [seen, seenStorageKey, userID]);

  const dismiss = useCallback((key: string, restoreFocus = false) => {
    const due = activeRef.current.find((toast) => toast.key === key)?.due ?? seen.get(key);
    const { tag } = clearLocal(key, restoreFocus);
    if (due !== undefined) {
      void upsertNotificationDismissals(queryClient, userID, [{
        item_id: calendarReminderDismissalID(key),
        revision: String(due),
        ...(tag ? { notification_tag: tag } : {}),
      }]);
    }
  }, [clearLocal, queryClient, seen, userID]);

  useEffect(() => {
    clearLocalHandlersByUser.set(userID, (key) => { clearLocal(key); });
    return () => {
      clearLocalHandlersByUser.delete(userID);
    };
  }, [userID, clearLocal]);

  useEffect(() => {
    publishActiveReminders(userID, active);
  }, [userID, active]);

  useEffect(() => () => {
    publishActiveReminders(userID, emptyReminders);
  }, [userID]);

  // Immediately clear any live Calendar reminder toasts dismissed on another
  // device (or via Bell Dismiss all) and close their OS notifications.
  useEffect(() => {
    if (!dismissalsReady) return;
    let seenChanged = false;
    const clearedKeys = new Set<string>();
    const tagsToClose: string[] = [];
    const kept: Toast[] = [];
    for (const existing of activeRef.current) {
      const isDismissed = dismissedMap[calendarReminderDismissalID(existing.key)] === String(existing.due);
      if (isDismissed) {
        clearedKeys.add(existing.key);
        presented.current.delete(existing.key);
        if (seen.delete(existing.key)) seenChanged = true;
        notifications.current.get(existing.key)?.close();
        notifications.current.delete(existing.key);
        const tag = calendarNotificationTag(existing.reminder.event_id, existing.reminder.recurrence_id);
        if (tag) tagsToClose.push(tag);
        continue;
      }
      kept.push(existing);
    }
    for (const [key, due] of [...seen]) {
      if (dismissedMap[calendarReminderDismissalID(key)] === String(due)) {
        seen.delete(key);
        presented.current.delete(key);
        seenChanged = true;
      }
    }
    if (seenChanged) writeSeenReminders(seenStorageKey, seen);
    if (clearedKeys.size > 0) {
      pendingDesktop.current = pendingDesktop.current.filter((t) => !clearedKeys.has(t.key));
      activeRef.current = kept;
      setActive(kept);
    }
    if (tagsToClose.length > 0) {
      void closeNotificationsByTags(tagsToClose, userID);
    }
  }, [dismissalsReady, dismissedMap, seen, seenStorageKey, userID]);

  useEffect(() => {
    if (!data || !dismissalsReady) return;
    const { toasts, since, through } = data;
    const cutoff = Date.now() - maxCatchUp;
    const fresh: Toast[] = [];
    const desktopAlerts: Toast[] = [];
    const byKey = new Map<string, Toast>();
    for (const toast of toasts) {
      byKey.set(toast.key, toast);
    }
    let seenChanged = false;
    for (const [key, due] of seen) {
      if (due >= cutoff) continue;
      seen.delete(key);
      presented.current.delete(key);
      seenChanged = true;
    }
    for (const toast of toasts) {
      const { key, due } = toast;
      const isDismissed = dismissedMap[calendarReminderDismissalID(key)] === String(due);
      if (due < cutoff || isDismissed || presented.current.has(key)) continue;
      if (!seen.has(key)) {
        seen.set(key, due);
        desktopAlerts.push(toast);
        seenChanged = true;
      }
      fresh.push(toast);
      presented.current.add(key);
    }

    // Reconcile already-visible toasts whose due_at falls inside this poll
    // window: clear them automatically if the event was deleted, moved, or had
    // its alarm removed, and refresh edited summaries.
    const clearedKeys = new Set<string>();
    const current = activeRef.current;
    let activeChanged = fresh.length > 0;
    const kept: Toast[] = [];
    for (const existing of current) {
      const latest = byKey.get(existing.key);
      if (latest) {
        if (latest.reminder.summary !== existing.reminder.summary || latest.reminder.date !== existing.reminder.date) {
          kept.push(latest);
          activeChanged = true;
        } else {
          kept.push(existing);
        }
        continue;
      }
      if (existing.due > since && existing.due <= through) {
        clearedKeys.add(existing.key);
        presented.current.delete(existing.key);
        if (seen.delete(existing.key)) seenChanged = true;
        notifications.current.get(existing.key)?.close();
        notifications.current.delete(existing.key);
        void closeNotificationsByTags([calendarNotificationTag(existing.reminder.event_id, existing.reminder.recurrence_id)], userID);
        activeChanged = true;
        continue;
      }
      kept.push(existing);
    }
    if (clearedKeys.size > 0) {
      pendingDesktop.current = pendingDesktop.current.filter((t) => !clearedKeys.has(t.key));
    }
    if (seenChanged) writeSeenReminders(seenStorageKey, seen);
    if (activeChanged) {
      const nextActive = [...kept, ...fresh];
      activeRef.current = nextActive;
      setActive(nextActive);
    }

    if (desktopAlerts.length) {
      if (!webPush.ready) {
        pendingDesktop.current.push(...desktopAlerts);
        return;
      }
      if (!inTabDesktop) {
        pendingDesktop.current = [];
        return;
      }
    }
    if (!webPush.ready) return;
    const toShow = pendingDesktop.current.length
      ? [...pendingDesktop.current, ...desktopAlerts]
      : desktopAlerts;
    pendingDesktop.current = [];
    if (!inTabDesktop || toShow.length === 0 || !window.isSecureContext || window.Notification?.permission !== 'granted') return;
    for (const { reminder, key, due } of toShow) {
      if (dismissedMapRef.current[calendarReminderDismissalID(key)] === String(due)) continue;
      try {
        const tag = calendarNotificationTag(reminder.event_id, reminder.recurrence_id);
        const notification = new Notification(title(reminder), {
          body: 'Calendar reminder',
          icon: NOTIFICATION_ICON_URL,
          tag: tag ?? undefined,
        });
        notification.onclose = () => notifications.current.delete(key);
        trackTabNotification(tag, notification, userID);
        notification.onclick = (event) => {
          event.preventDefault();
          window.focus();
          // Leave the in-app reminder available once the current editor closes.
          if (reminderBlocked()) return;
          dismiss(key);
          void navigate({ to: '/calendar', search: calendarReminderTarget(reminder) });
        };
        notifications.current.set(key, notification);
      } catch {
        // Some browsers expose the API but cannot construct tab notifications.
      }
    }
  }, [data, dismissalsReady, dismissedMap, inTabDesktop, webPush.ready, dismiss, navigate, seen, seenStorageKey]);

  // Report visible in-tab reminder toasts as open notification targets so the
  // service worker skips showing a duplicate system notification while a
  // focused Outpost tab is already presenting that reminder toast. When a push
  // arrived shortly before the tab's poll, also close the matching service
  // worker notification once the toast is visible in a focused tab.
  useEffect(() => {
    if (blockedByModal || active.length === 0) return;
    const releases = active.map(({ reminder }) =>
      registerOpenNotificationTarget(calendarNotificationTarget(reminder.event_id, reminder.recurrence_id)),
    );
    const closeVisiblePushes = () => {
      if (!webPush.active || !document.hasFocus()) return;
      void closeServiceWorkerNotifications(
        active.map(({ reminder }) => calendarNotificationTag(reminder.event_id, reminder.recurrence_id)),
      );
    };
    closeVisiblePushes();
    window.addEventListener('focus', closeVisiblePushes);
    return () => {
      window.removeEventListener('focus', closeVisiblePushes);
      for (const release of releases) release();
    };
  }, [active, blockedByModal, webPush.active]);

  useEffect(() => {
    const shown = notifications.current;
    return () => {
      shown.forEach((notification) => notification.close());
      shown.clear();
    };
  }, [inTabDesktop]);

  const hasToasts = active.length > 0;
  useLayoutEffect(() => {
    const element = tray.current;
    if (!element || !hasToasts) return;
    const root = document.documentElement;
    const syncOffset = () => {
      if (element.matches(':popover-open') && !element.hidden) {
        const rect = element.getBoundingClientRect();
        if (rect.height > 0) {
          root.style.setProperty('--calendar-tray-offset', `${Math.ceil(rect.height + 8)}px`);
          return;
        }
      }
      root.style.removeProperty('--calendar-tray-offset');
    };
    const resizeObserver = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(syncOffset)
      : null;
    resizeObserver?.observe(element);
    element.addEventListener('toggle', syncOffset);
    function sync() {
      const blocked = reminderBlocked();
      setBlockedByModal(blocked);
      if (element?.showPopover) {
        if (blocked) element.hidePopover();
        else if (!element.matches(':popover-open')) element.showPopover();
      }
      syncOffset();
    }
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] });
    return () => {
      observer.disconnect();
      resizeObserver?.disconnect();
      element.removeEventListener('toggle', syncOffset);
      root.style.removeProperty('--calendar-tray-offset');
      element.hidePopover?.();
    };
  }, [hasToasts]);

  return (
    <>
      <div role="status" className="sr-only">
        {!blockedByModal && active.map(({ reminder, key }) => <div key={key}>Calendar reminder. {title(reminder)}. Actions available.</div>)}
      </div>
      <section ref={tray} popover="manual" hidden={!hasToasts || blockedByModal} aria-label="Due Calendar reminders"
        className="calendar-reminder-tray" onFocusCapture={(event) => {
          if (event.relatedTarget instanceof HTMLElement && !event.currentTarget.contains(event.relatedTarget)) {
            returnFocus.current = event.relatedTarget;
          }
        }}>
        {active.map(({ reminder, key }) => (
          <div key={key} className="calendar-reminder-toast">
            <div>
              <p>Calendar reminder</p>
              <Link to="/calendar" search={calendarReminderTarget(reminder)} onClick={(event) => {
                if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) dismiss(key);
              }}>{title(reminder)}</Link>
            </div>
            <button type="button" className="icon-button" aria-label={'Dismiss reminder for ' + title(reminder)}
              onClick={() => dismiss(key, true)}><X size={16} aria-hidden="true" /></button>
          </div>
        ))}
      </section>
    </>
  );
}
