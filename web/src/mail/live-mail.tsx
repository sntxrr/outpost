import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useRef } from 'react';
import { apiClient } from '../api/client';
import { preferencesQuery } from '../api/queries';
import { requireData } from '../api/result';
import {
  NOTIFICATION_ICON_URL,
  trackTabNotification,
  useHasActiveWebPush,
  useRespondOpenNotificationTargets,
} from '../notifications/web-push';
import { useMailAccounts } from './accounts-query';
import { type MailMessageSummary, useMailFolders } from './api';
import { useMailShellSlots } from './shell-slots';
import { allInboxesUnread } from './unified-nav';

/**
 * Keeps the Email rail badge, the tab title count and new-mail desktop
 * notifications live on every page while an Outpost tab is open. The unread
 * count comes from the folder list, which the server keeps current by
 * pushing `mail.counts_updated` whenever new mail arrives.
 */
export function MailLiveHost({ userID }: { userID: string }) {
  const accountsQuery = useMailAccounts(userID);
  const foldersQuery = useMailFolders(userID);
  const { data: prefs } = useQuery(preferencesQuery(userID));

  const accounts = accountsQuery.data;
  const folders = foldersQuery.data;
  const unread = useMemo(
    () => (accounts && folders ? allInboxesUnread(accounts, folders) : undefined),
    [accounts, folders],
  );
  const badgeMode = prefs?.badge_mode ?? 'dot';
  // Which accounts feed All Inboxes. When this changes, mail already in an
  // account that joins is not new, so notifications start over from it.
  const allInboxesAccounts = useMemo(
    () => (accounts ?? []).filter((a) => a.include_in_all_inboxes).map((a) => a.id).sort().join(','),
    [accounts],
  );
  const hasAuthWarning = useMemo(
    () => (accounts ?? []).some((a) => a.state === 'reauthorization_required'),
    [accounts],
  );

  useEffect(() => {
    useMailShellSlots.getState().setRailBadge({
      unreadCount: unread ?? 0,
      badgeMode,
      hasAuthWarning,
      titleUnreadCount: prefs?.mail_tab_title_count ? (unread ?? 0) : 0,
    });
  }, [unread, badgeMode, hasAuthWarning, prefs?.mail_tab_title_count]);

  useRespondOpenNotificationTargets();
  const hasActiveWebPush = useHasActiveWebPush(userID, 'mail');

  useNewMailNotifications({
    userID,
    ready: unread !== undefined,
    revision: foldersQuery.dataUpdatedAt,
    scope: allInboxesAccounts,
    enabled: prefs?.mail_desktop_notifications === true && !hasActiveWebPush,
    grouping: prefs?.mail_conversation_grouping ?? true,
  });
  return null;
}

/** The tab title with the unread count in front when the User turned it on. */
export function mailTabTitle(title: string, unread: number): string {
  if (unread <= 0) return title;
  return `(${unread > 999 ? '999+' : unread}) ${title}`;
}

// How many separate notifications one batch of new mail may show. More than
// this becomes a single "N new messages" notification.
const maxSeparateNotifications = 3;
// How far back to look for new mail each time folder counts update.
export const NEWEST_MAIL_WINDOW = 20;

/**
 * Reads the newest messages in All Inboxes strictly by arrival order
 * (`sort: 'newest'`), so pinned mail filling the first page never masks new
 * arrivals from desktop notifications.
 */
export async function fetchNewestAllInboxes(limit = NEWEST_MAIL_WINDOW): Promise<MailMessageSummary[]> {
  const page = requireData(
    await apiClient.GET('/api/v1/mail/messages', {
      params: { query: { view: 'all_inboxes', limit, sort: 'newest' } },
    }),
  );
  return page.items ?? [];
}

/**
 * Shows a desktop notification for each new unread message in All Inboxes
 * while the tab is open. It never asks for permission: the User grants it
 * from Settings → Notifications. Each time folder counts update it reads the
 * newest messages and notifies for unread ones it has not seen before. The
 * first read only remembers what is already there.
 */
function useNewMailNotifications({
  userID,
  ready,
  revision,
  scope,
  enabled,
  grouping,
}: {
  userID: string;
  ready: boolean;
  revision: number;
  scope: string;
  enabled: boolean;
  grouping: boolean;
}) {
  const navigate = useNavigate();
  // Messages this tab already knows about, and the newest arrival time among
  // them. Null until the first read after notifications turn on.
  const known = useRef<{ userID: string; scope: string; ids: Set<string>; floor: string; truncated: boolean } | null>(null);
  const active = useRef({ enabled: false, userID: '', grouping: true });
  active.current = { enabled, userID, grouping };
  const queue = useRef(Promise.resolve());

  useEffect(() => () => {
    active.current = { enabled: false, userID: '', grouping: true };
  }, []);

  useEffect(() => {
    if (!enabled) {
      known.current = null;
      return;
    }
    if (known.current && (known.current.userID !== userID || known.current.scope !== scope)) {
      known.current = null;
    }
    if (!ready) return;
    const runUserID = userID;
    const runScope = scope;
    queue.current = queue.current.then(async () => {
      if (!active.current.enabled || active.current.userID !== runUserID) return;
      let items: MailMessageSummary[];
      try {
        items = await fetchNewestAllInboxes(NEWEST_MAIL_WINDOW);
      } catch {
        return;
      }
      if (!active.current.enabled || active.current.userID !== runUserID) return;
      const seen = known.current?.userID === runUserID && known.current.scope === runScope ? known.current : null;
      const newest = items.reduce((max, m) => (m.received_at > max ? m.received_at : max), seen?.floor ?? '');
      const truncated = items.length >= NEWEST_MAIL_WINDOW;
      if (!seen) {
        known.current = { userID: runUserID, scope: runScope, ids: new Set(items.map((m) => m.id)), floor: newest, truncated };
        return;
      }
      // When the inbox holds more than NEWEST_MAIL_WINDOW messages, only mail that
      // arrived after what this tab already saw counts as new, so an old unread
      // message that slides into the window after a delete never shows as new.
      const fresh = items.filter((m) =>
        !m.is_read && !seen.ids.has(m.id) && (!seen.truncated || m.received_at >= seen.floor),
      );
      for (const m of items) seen.ids.add(m.id);
      seen.floor = newest;
      seen.truncated = seen.truncated || truncated;
      if (fresh.length === 0) return;
      if (!window.isSecureContext || window.Notification?.permission !== 'granted') return;
      const open = (targetID?: string) => {
        window.focus();
        void navigate({ to: '/mail', search: targetID ? { message: targetID } : {} });
      };
      const target = (m: MailMessageSummary) => (active.current.grouping && m.thread_id ? m.thread_id : m.id);
      if (fresh.length > maxSeparateNotifications) {
        // A full window of new mail may hide more behind it, so say so.
        const count = fresh.length >= NEWEST_MAIL_WINDOW ? `${NEWEST_MAIL_WINDOW}+` : String(fresh.length);
        // When every message is in one conversation, the click opens it.
        const targets = new Set(fresh.map(target));
        const only = targets.size === 1 ? [...targets][0] : undefined;
        showNotification(`${count} new messages`, 'New mail in All Inboxes', `outpost-mail-${runUserID}-batch`, () => open(only), runUserID);
        return;
      }
      for (const m of fresh.reverse()) {
        const targetID = target(m);
        showNotification(senderName(m), m.subject || '(no subject)', `outpost-mail-${m.id}`, () => open(targetID), runUserID);
      }
    });
  }, [enabled, ready, revision, scope, userID, navigate]);
}

function senderName(m: MailMessageSummary): string {
  return m.from?.name || m.from?.address || 'New message';
}

function showNotification(title: string, body: string, tag: string, onOpen: () => void, userID: string) {
  try {
    const notification = new Notification(title, { body, icon: NOTIFICATION_ICON_URL, tag });
    trackTabNotification(tag, notification, userID);
    notification.onclick = (event) => {
      event.preventDefault();
      notification.close();
      onOpen();
    };
  } catch {
    // Some browsers expose the API but cannot construct tab notifications.
  }
}
