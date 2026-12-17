import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { MailX, X } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { components } from '../api/schema';
import { closeToast, showToast } from '../components/ui/toast';
import { formatMediumDate, useDateTimePreferences } from '../lib/date-time';
import {
  deleteMailUnsubscribe,
  executeMessageUnsubscribe,
  fetchMailMessageDetail,
  invalidateUnsubscribeQueries,
  mailMessageDetailPrefixKey,
  recordManualWebUnsubscribe,
  subscribeMailUnsubscribeEvents,
  syncUnsubscribeIntoCachedMessages,
  undoMessageUnsubscribe,
  type MailMessageUnsubscribe,
  type MailUnsubscribe,
} from './unsubscribe-api';
import './unsubscribe.css';

type MailMessageDetail = components['schemas']['MailMessageDetail'];

const DEFAULT_UNDO_TOAST_MS = 5000;
const MIN_UNDO_TOAST_MS = 1000;
const MAX_UNDO_TOAST_MS = 60_000;
const PENDING_ENTRY_TTL_MS = 15 * 60_000;

interface PendingUnsubscribeEntry {
  userID: string;
  unsubscribeID: string;
  messageID: string;
  accountID: string;
  listKey: string;
  displayLabel: string;
  method: MailUnsubscribe['method'];
  queryClient: QueryClient;
  expiresAt: number;
}

const pendingUnsubscribes = new Map<string, PendingUnsubscribeEntry>();
let stopPendingEventSubscription: (() => void) | null = null;

// Session-only banner dismissals (never persisted to localStorage or server).
const dismissedBanners = new Set<string>();
const dismissedListeners = new Set<() => void>();
let dismissedSnapshot = 0;

function emitDismissedChange() {
  dismissedSnapshot += 1;
  for (const listener of [...dismissedListeners]) {
    if (dismissedListeners.has(listener)) listener();
  }
}

function subscribeDismissed(listener: () => void): () => void {
  dismissedListeners.add(listener);
  return () => {
    dismissedListeners.delete(listener);
  };
}

function dismissBannerForSession(key: string) {
  if (dismissedBanners.has(key)) return;
  dismissedBanners.add(key);
  emitDismissedChange();
}

function clearDismissedForRecord(userID: string, unsubscribeID?: string) {
  if (!unsubscribeID) return;
  const suffix = `:${unsubscribeID}`;
  const prefix = `${userID}:`;
  let changed = false;
  for (const key of [...dismissedBanners]) {
    if (key.startsWith(prefix) && key.endsWith(suffix)) {
      dismissedBanners.delete(key);
      changed = true;
    }
  }
  if (changed) emitDismissedChange();
}

/** Resets in-memory unsubscribe state (intended for unit tests). */
export function resetUnsubscribeClientState(): void {
  pendingUnsubscribes.clear();
  stopPendingEventSubscription?.();
  stopPendingEventSubscription = null;
  dismissedBanners.clear();
  emitDismissedChange();
}

export function isValidHTTPSURL(raw?: string): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Opens an external `https://` unsubscribe link in a new tab with both
 * `noopener noreferrer` and `referrerPolicy="no-referrer"` so no Referer
 * header or `window.opener` leaks to the remote sender.
 */
export function openReferrerFreeTab(url: string): boolean {
  if (!isValidHTTPSURL(url)) return false;
  const parsed = new URL(url);
  const anchor = document.createElement('a');
  anchor.href = parsed.href;
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';
  anchor.referrerPolicy = 'no-referrer';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
  }
  return true;
}

export function computeUndoToastDurationMs(holdUntil?: string, nowMs = Date.now()): number {
  if (!holdUntil) return DEFAULT_UNDO_TOAST_MS;
  const targetMs = Date.parse(holdUntil);
  if (Number.isNaN(targetMs)) return DEFAULT_UNDO_TOAST_MS;
  const remaining = Math.round(targetMs - nowMs);
  if (remaining <= MIN_UNDO_TOAST_MS) return MIN_UNDO_TOAST_MS;
  return Math.min(remaining, MAX_UNDO_TOAST_MS);
}

function unsubscribeLabel(message: MailMessageDetail): string {
  return (
    message.unsubscribe?.display_label?.trim() ||
    message.from?.name?.trim() ||
    message.from?.address?.trim() ||
    'this list'
  );
}

function unsubscribeToastID(unsubscribeID: string): string {
  return `mail-unsubscribe:${unsubscribeID}`;
}

function unsubscribeErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function pruneStalePendingEntries(nowMs = Date.now()) {
  for (const [id, entry] of pendingUnsubscribes) {
    if (nowMs > entry.expiresAt) {
      pendingUnsubscribes.delete(id);
    }
  }
  if (pendingUnsubscribes.size === 0 && stopPendingEventSubscription) {
    stopPendingEventSubscription();
    stopPendingEventSubscription = null;
  }
}

function ensurePendingEventSubscription() {
  if (stopPendingEventSubscription || pendingUnsubscribes.size === 0) return;
  stopPendingEventSubscription = subscribeMailUnsubscribeEvents(({ userID, resourceID }) => {
    pruneStalePendingEntries();
    const candidates = [...pendingUnsubscribes.values()].filter(
      (entry) => entry.userID === userID && (!resourceID || entry.unsubscribeID === resourceID),
    );
    for (const entry of candidates) {
      // If a reader still observes this message detail query, its refetch will
      // handle failure/completion via MailUnsubscribeControl. Only fetch in the
      // background when the user navigated away from the message.
      const cached = entry.queryClient.getQueryCache().find({
        queryKey: [...mailMessageDetailPrefixKey(userID), entry.messageID],
        exact: true,
      });
      if (cached && cached.getObserversCount() > 0) continue;

      void fetchMailMessageDetail(entry.messageID)
        .then((detail) => {
          entry.queryClient.setQueryData([...mailMessageDetailPrefixKey(userID), detail.id], detail);
          handleObservedUnsubscribeStatus(userID, detail, entry.queryClient);
        })
        .catch(() => {
          // Message may have been deleted or moved away; nothing to surface.
        });
    }
  });
}

function trackPendingUnsubscribe(
  entry: Omit<PendingUnsubscribeEntry, 'expiresAt'>,
  holdUntil?: string,
) {
  const nowMs = Date.now();
  pruneStalePendingEntries(nowMs);
  const holdMs = holdUntil ? Date.parse(holdUntil) : Number.NaN;
  const anchorMs = !Number.isNaN(holdMs) && holdMs > nowMs ? holdMs : nowMs;
  pendingUnsubscribes.set(entry.unsubscribeID, {
    ...entry,
    expiresAt: anchorMs + PENDING_ENTRY_TTL_MS,
  });
  ensurePendingEventSubscription();
}

function untrackPendingUnsubscribe(unsubscribeID: string): PendingUnsubscribeEntry | undefined {
  const existing = pendingUnsubscribes.get(unsubscribeID);
  if (existing) {
    pendingUnsubscribes.delete(unsubscribeID);
  }
  if (pendingUnsubscribes.size === 0 && stopPendingEventSubscription) {
    stopPendingEventSubscription();
    stopPendingEventSubscription = null;
  }
  return existing;
}

function showFailureFallbackToast(
  userID: string,
  message: MailMessageDetail,
  queryClient: QueryClient,
  failedMethod?: MailMessageUnsubscribe['method'],
) {
  const unsub = message.unsubscribe;
  if (!unsub) return;
  const label = unsubscribeLabel(message);
  const toastID = `mail-unsubscribe-failed:${unsub.unsubscribe_id ?? message.id}`;

  let action: { label: string; run: () => void } | undefined;
  if (failedMethod !== 'mailto' && unsub.can_fallback_mailto) {
    action = {
      label: 'Send unsubscribe email',
      run: () => {
        void runServerUnsubscribe(userID, message, queryClient, 'mailto');
      },
    };
  } else if (isValidHTTPSURL(unsub.external_url)) {
    const fallbackURL = unsub.external_url!;
    action = {
      label: 'Open unsubscribe page',
      run: () => {
        openExternalUnsubscribe(userID, message, fallbackURL, queryClient);
      },
    };
  }

  const prefix = failedMethod === 'mailto'
    ? "Couldn't send unsubscribe email for "
    : "Couldn't unsubscribe from ";

  showToast({
    id: toastID,
    tone: 'error',
    // Keep interactive fallback buttons exposed in the accessibility tree
    // (Base UI sets aria-hidden="true" on unfocused priority="high" roots).
    priority: action ? 'low' : 'high',
    duration: 0,
    message: `${prefix}${label}`,
    titleParts: { prefix, truncate: label, suffix: '' },
    detail: unsub.last_error || undefined,
    action,
  });
}

function handleObservedUnsubscribeStatus(
  userID: string,
  message: MailMessageDetail,
  queryClient: QueryClient,
) {
  const unsub = message.unsubscribe;
  const unsubscribeID = unsub?.unsubscribe_id;
  if (!unsub || !unsubscribeID) return;
  const pending = pendingUnsubscribes.get(unsubscribeID);
  if (!pending || pending.userID !== userID) return;

  if (unsub.status === 'completed') {
    untrackPendingUnsubscribe(unsubscribeID);
    closeToast(unsubscribeToastID(unsubscribeID));
    return;
  }
  if (unsub.status === 'failed') {
    const consumed = untrackPendingUnsubscribe(unsubscribeID);
    if (!consumed) return;
    closeToast(unsubscribeToastID(unsubscribeID));
    showFailureFallbackToast(userID, message, queryClient, consumed.method);
  }
}

async function runUndoUnsubscribe(
  userID: string,
  message: MailMessageDetail,
  record: MailUnsubscribe,
  queryClient: QueryClient,
) {
  const label = record.display_label?.trim() || unsubscribeLabel(message);
  try {
    await undoMessageUnsubscribe(message.id);
    untrackPendingUnsubscribe(record.id);
    syncUnsubscribeIntoCachedMessages(queryClient, userID, message.account_id, record.list_key, null);
    invalidateUnsubscribeQueries(queryClient, userID);
    showToast({
      id: unsubscribeToastID(record.id),
      message: `Cancelled unsubscribe from ${label}`,
      titleParts: { prefix: 'Cancelled unsubscribe from ', truncate: label, suffix: '' },
    });
  } catch (error) {
    // Keep tracking on error (e.g. 409 already sent) so an async failure still
    // surfaces its manual fallback toast.
    invalidateUnsubscribeQueries(queryClient, userID);
    showToast({
      tone: 'error',
      message: unsubscribeErrorMessage(error, 'Could not undo unsubscribe.'),
    });
  }
}

async function runRecordManualWeb(
  userID: string,
  message: MailMessageDetail,
  queryClient: QueryClient,
) {
  const label = unsubscribeLabel(message);
  try {
    const record = await recordManualWebUnsubscribe(message.id);
    syncUnsubscribeIntoCachedMessages(queryClient, userID, message.account_id, record.list_key, record);
    invalidateUnsubscribeQueries(queryClient, userID);
    showToast({
      message: `Marked ${label} as unsubscribed`,
      titleParts: { prefix: 'Marked ', truncate: label, suffix: ' as unsubscribed' },
    });
  } catch (error) {
    showToast({
      tone: 'error',
      message: unsubscribeErrorMessage(error, 'Could not mark this list as unsubscribed.'),
    });
  }
}

function openExternalUnsubscribe(
  userID: string,
  message: MailMessageDetail,
  url: string,
  queryClient: QueryClient,
) {
  if (!openReferrerFreeTab(url)) {
    showToast({
      tone: 'error',
      message: 'Could not open this unsubscribe link.',
    });
    return;
  }
  const label = unsubscribeLabel(message);
  const target = message.unsubscribe?.target;
  const listKey = message.unsubscribe?.list_key || message.id;
  showToast({
    id: `mail-unsubscribe-external:${message.account_id}:${listKey}`,
    duration: 0,
    message: `Opened unsubscribe page for ${label}`,
    titleParts: { prefix: 'Opened unsubscribe page for ', truncate: label, suffix: '' },
    detail: target ? `Opened ${target} in a new tab.` : undefined,
    action: {
      label: 'Mark as unsubscribed',
      run: () => {
        void runRecordManualWeb(userID, message, queryClient);
      },
    },
  });
}

async function runServerUnsubscribe(
  userID: string,
  message: MailMessageDetail,
  queryClient: QueryClient,
  methodOverride?: 'one_click_post' | 'mailto',
) {
  try {
    const record = await executeMessageUnsubscribe(message.id, methodOverride);
    const label = record.display_label?.trim() || unsubscribeLabel(message);

    syncUnsubscribeIntoCachedMessages(queryClient, userID, message.account_id, record.list_key, record);
    invalidateUnsubscribeQueries(queryClient, userID);

    if (record.status === 'pending') {
      trackPendingUnsubscribe(
        {
          userID,
          unsubscribeID: record.id,
          messageID: message.id,
          accountID: message.account_id,
          listKey: record.list_key,
          displayLabel: label,
          method: record.method,
          queryClient,
        },
        record.hold_until,
      );

      const detail =
        record.method === 'mailto'
          ? record.target
            ? `Sending unsubscribe email to ${record.target}`
            : 'Sending unsubscribe email'
          : record.target
            ? `Sending one-click request to ${record.target}`
            : undefined;

      showToast({
        id: unsubscribeToastID(record.id),
        duration: computeUndoToastDurationMs(record.hold_until),
        message: `Unsubscribing from ${label}`,
        titleParts: { prefix: 'Unsubscribing from ', truncate: label, suffix: '' },
        detail,
        action: {
          label: 'Undo',
          undo: true,
          run: () => {
            void runUndoUnsubscribe(userID, message, record, queryClient);
          },
        },
      });
    }
  } catch (error) {
    showToast({
      tone: 'error',
      message: unsubscribeErrorMessage(error, 'Could not unsubscribe from this list.'),
    });
  }
}

function unsubscribeButtonTitle(unsub: MailMessageUnsubscribe): string {
  if (unsub.status === 'failed') {
    return unsub.last_error
      ? `Last attempt failed (${unsub.last_error}) — click to try again`
      : 'Last attempt failed — click to try again';
  }
  const label = unsub.display_label?.trim();
  if (unsub.mode === 'external_https') {
    return unsub.target ? `Open unsubscribe page on ${unsub.target}` : 'Open unsubscribe page in a new tab';
  }
  if (unsub.mode === 'mailto') {
    return unsub.target ? `Send unsubscribe email to ${unsub.target}` : 'Send unsubscribe email';
  }
  return label ? `Unsubscribe from ${label}` : 'Unsubscribe from this list';
}

/**
 * Quiet header control rendered beside the sender metadata in both single-message
 * and expanded conversation views. Acts immediately with no confirmation dialog
 * and never archives or moves mail. Keeps one `<button>` element mounted across
 * actionable, pending, and completed states (`aria-disabled="true"` when non-
 * interactive) so keyboard focus stays in place after clicking Unsubscribe.
 */
export function MailUnsubscribeControl({
  userID,
  message,
}: {
  userID: string;
  message: MailMessageDetail;
}) {
  const queryClient = useQueryClient();
  const dateTimePrefs = useDateTimePreferences(userID);
  const [submitting, setSubmitting] = useState(false);
  const unsub = message.unsubscribe;

  useEffect(() => {
    handleObservedUnsubscribeStatus(userID, message, queryClient);
  }, [
    userID,
    message,
    message.unsubscribe?.unsubscribe_id,
    message.unsubscribe?.status,
    queryClient,
  ]);

  if (!unsub) return null;

  const isCompleted = unsub.status === 'completed';
  const isPending = unsub.status === 'pending';
  const hasActionableMode =
    unsub.mode === 'one_click_post' ||
    unsub.mode === 'mailto' ||
    unsub.mode === 'external_https';
  if (!isCompleted && !isPending && !hasActionableMode) return null;

  const isStatusOnly = isCompleted || isPending;
  const completedTitle =
    isCompleted && unsub.unsubscribed_at
      ? `Unsubscribed on ${formatMediumDate(unsub.unsubscribed_at, dateTimePrefs)}`
      : 'Unsubscribed';

  async function handleClick() {
    if (isStatusOnly || submitting || !unsub) return;
    if (unsub.mode === 'external_https') {
      if (unsub.external_url) {
        openExternalUnsubscribe(userID, message, unsub.external_url, queryClient);
      }
      return;
    }
    setSubmitting(true);
    try {
      await runServerUnsubscribe(userID, message, queryClient);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <span className="mail-unsubscribe-slot">
      <button
        type="button"
        className={isStatusOnly ? 'mail-unsubscribe-status' : 'mail-unsubscribe-btn'}
        data-testid={isStatusOnly ? 'mail-unsubscribed-status' : 'mail-unsubscribe-btn'}
        data-status={isCompleted ? 'completed' : isPending ? 'pending' : undefined}
        data-unsubscribe-mode={isStatusOnly ? undefined : unsub.mode}
        aria-disabled={isStatusOnly || submitting ? 'true' : undefined}
        aria-label={isCompleted ? completedTitle : undefined}
        title={isCompleted ? completedTitle : isPending ? 'Unsubscribing…' : unsubscribeButtonTitle(unsub)}
        onClick={() => void handleClick()}
      >
        {isCompleted ? 'Unsubscribed' : isPending ? 'Unsubscribing…' : 'Unsubscribe'}
      </button>
    </span>
  );
}

/**
 * Lean post-unsubscribe banner shown above the message body ONLY when a
 * `completed` unsubscribe record exists for `(mail_account_id, list_key)` and
 * this message arrived after `unsubscribed_at`.
 */
export function MailUnsubscribedBanner({
  userID,
  message,
}: {
  userID: string;
  message: MailMessageDetail;
}) {
  const queryClient = useQueryClient();
  const dateTimePrefs = useDateTimePreferences(userID);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState('');
  useSyncExternalStore(subscribeDismissed, () => dismissedSnapshot, () => dismissedSnapshot);

  const unsub = message.unsubscribe;
  if (!unsub || unsub.status !== 'completed' || !unsub.previously_unsubscribed) {
    return null;
  }

  const bannerKey = `${userID}:${message.id}:${unsub.unsubscribe_id ?? unsub.unsubscribed_at ?? ''}`;
  if (dismissedBanners.has(bannerKey)) {
    return null;
  }

  const formattedDate = unsub.unsubscribed_at
    ? formatMediumDate(unsub.unsubscribed_at, dateTimePrefs)
    : '';
  const summary = formattedDate
    ? `You unsubscribed from this list on ${formattedDate}.`
    : 'You unsubscribed from this list.';

  async function handleResubscribed() {
    if (clearing || !unsub?.unsubscribe_id) return;
    setClearing(true);
    setError('');
    try {
      await deleteMailUnsubscribe(unsub.unsubscribe_id);
      clearDismissedForRecord(userID, unsub.unsubscribe_id);
      if (unsub.list_key) {
        syncUnsubscribeIntoCachedMessages(queryClient, userID, message.account_id, unsub.list_key, null);
      }
      invalidateUnsubscribeQueries(queryClient, userID);
    } catch (err) {
      setError(unsubscribeErrorMessage(err, 'Could not update your unsubscribe status. Try again.'));
    } finally {
      setClearing(false);
    }
  }

  return (
    <div className="mail-unsubscribed-banner" data-testid="mail-unsubscribed-banner">
      <p role="status" className="mail-unsubscribed-banner-text">
        <MailX size={15} aria-hidden="true" />
        <span>{summary}</span>
      </p>
      <div className="mail-unsubscribed-banner-actions">
        {unsub.unsubscribe_id && (
          <button
            type="button"
            className="text-button mail-unsubscribed-banner-action"
            data-testid="mail-resubscribed-btn"
            disabled={clearing}
            onClick={() => void handleResubscribed()}
          >
            I resubscribed
          </button>
        )}
        <button
          type="button"
          className="icon-button mail-unsubscribed-banner-dismiss"
          data-testid="mail-unsubscribed-dismiss-btn"
          aria-label="Dismiss"
          title="Dismiss for this session"
          disabled={clearing}
          onClick={() => dismissBannerForSession(bannerKey)}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      {error && (
        <p role="alert" className="inline-error mail-unsubscribed-banner-error">
          {error}
        </p>
      )}
    </div>
  );
}
