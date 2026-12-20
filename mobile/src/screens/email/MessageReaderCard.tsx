import type { OutpostApiClient } from '@outpost/api-client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as WebBrowser from 'expo-web-browser';
import {
  AlarmClock,
  ChevronDown,
  ChevronUp,
  Crown,
  Forward,
  Image as ImageIcon,
  MailX,
  Paperclip,
  Reply,
  ReplyAll,
  WifiOff,
  X,
} from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Linking, Modal, Pressable, StyleSheet, Text, View } from 'react-native';

import type { CapabilitySource } from '@/auth/capabilities';
import type { CalendarDateTimePreferences, CalendarResource } from '@/calendar-primitives';
import {
  MailHtmlReader,
  createMailHtmlOfflineCache,
  fetchAndPrepareMailHtml,
  prepareMailHtmlDocument,
  type MailMessageHtmlResource,
  type PreparedMailHtml,
} from '@/mail';
import { openComposer, parseMailtoUrl } from '@/navigation';
import type { PendingChangesEngine } from '@/queue';
import type { CacheStore } from '@/storage';
import { PersonAvatar, shadowTokenToStyle } from '@/surfaces';
import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

import { AttachmentBar } from './AttachmentBar';
import { InviteCard } from './InviteCard';
import {
  MAIL_QUERY_KEYS,
  formatEmailTimestamp,
  invalidateMailSenderPhotos,
  normalizeSenderEmail,
  resolveRowAvatar,
  type MailActiveFollowUp,
  type MailAddress,
  type MailConversationMessage,
  type MailInvitation,
  type MailMessageDetail,
  type MailMessageUnsubscribe,
  type SenderPhoto,
} from './mail-queries';

const UNSUBSCRIBE_UNDO_DELAY_MS = 5000;
const DAY_MS = 86_400_000;

// Session-only banner dismissals (never persisted to disk or server).
const sessionDismissedUnsubscribes = new Set<string>();

/** Resets session-only unsubscribe banner dismissals (for unit tests / sign-out). */
export function resetSessionDismissedUnsubscribes(): void {
  sessionDismissedUnsubscribes.clear();
}

function isValidHttpsUrl(raw?: string): boolean {
  if (!raw) {
    return false;
  }
  try {
    return new URL(raw).protocol === 'https:';
  } catch {
    return false;
  }
}

function formatFullDate(iso?: string): string {
  if (!iso) {
    return '';
  }
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return iso;
  }
  return d.toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatShortDate(iso?: string): string {
  if (!iso) {
    return '';
  }
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return iso;
  }
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function buildFollowUpPresets(now?: Date): readonly {
  readonly id: '2d' | '3d' | '1w';
  readonly label: string;
  readonly remindAtIso: string;
}[] {
  const baseMs = (now ?? new Date()).getTime();
  return [
    { id: '2d', label: 'In 2 days', remindAtIso: new Date(baseMs + 2 * DAY_MS).toISOString() },
    { id: '3d', label: 'In 3 days', remindAtIso: new Date(baseMs + 3 * DAY_MS).toISOString() },
    { id: '1w', label: 'In 1 week', remindAtIso: new Date(baseMs + 7 * DAY_MS).toISOString() },
  ];
}

function addressDisplay(addr: MailAddress): string {
  return addr.name?.trim() ? `${addr.name.trim()} <${addr.address}>` : addr.address;
}

export interface MessageReaderCardProps {
  readonly messageId: string;
  readonly summary?: MailConversationMessage | MailMessageDetail;
  readonly initialDetail?: MailMessageDetail;
  readonly initialInvitation?: MailInvitation | null;
  readonly expanded: boolean;
  readonly onToggleExpand?: () => void;
  readonly isSent?: boolean;
  readonly accountLabel?: string;
  readonly calendars?: readonly CalendarResource[];
  readonly mailInviteCalendarId?: string | null;
  readonly calendarDefaultId?: string | null;
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  readonly vipEmails?: ReadonlySet<string>;
  readonly senderPhotos?: ReadonlyMap<string, SenderPhoto>;
  readonly apiClient?: OutpostApiClient | null;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly cacheStore?: CacheStore | null;
  readonly workspaceId?: string;
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: () => Promise<string | null>;
  readonly capabilities?: CapabilitySource;
  readonly isOffline?: boolean;
  readonly onPressPerson?: (person: MailAddress) => void;
  readonly onFollowUpChanged?: () => void;
  readonly onOpenExternalUrl?: (url: string) => Promise<void> | void;
  readonly onPreparedHtmlChange?: (messageId: string, html: string | null) => void;
  readonly fetchImpl?: typeof fetch;
  readonly now?: Date;
  readonly testID?: string;
}

/**
 * Unified single-message reader card mounted identically inside grouped
 * conversations and flat single-message mode:
 * - Zero nested vertical scrollbars (`MailHtmlReader` uses `scrollable={false}`)
 * - Transparent `"Loading message…"` hydration for mail older than Local-Copy Window
 * - Compact 1-line Remote Images bar (`Load images` / `Always allow sender`) or
 *   `"Offline — remote images unavailable"` when disconnected
 * - Tappable sender/recipient addresses -> `PersonActionSheet` + expandable Message details
 * - Inline list Unsubscribe (`POST` with 5s Undo -> `mailto:` -> `https://`) +
 *   `"You unsubscribed from this list on <date>"` banner (`I resubscribed` / session Dismiss)
 * - Incoming `.ics` `InviteCard` using `#1086` Calendar primitives
 * - Sent-mail `Follow-up Reminder` pill (arm / reschedule / mark done / cancel)
 * - Per-attachment `AttachmentBar` (native Preview / OS Share; no Save to Drive / `.zip`)
 */
export function MessageReaderCard({
  messageId,
  summary,
  initialDetail,
  initialInvitation,
  expanded,
  onToggleExpand,
  isSent = false,
  accountLabel,
  calendars,
  mailInviteCalendarId,
  calendarDefaultId,
  dateTimePrefs,
  vipEmails,
  senderPhotos,
  apiClient,
  queueEngine,
  cacheStore,
  workspaceId = 'default',
  instanceUrl,
  getAccessToken,
  capabilities,
  isOffline = false,
  onPressPerson,
  onFollowUpChanged,
  onOpenExternalUrl,
  onPreparedHtmlChange,
  fetchImpl,
  now,
  testID,
}: MessageReaderCardProps) {
  const { theme, colorScheme, effectiveSurface } = useTheme();
  const { colors, radii, shadows, spacing, typography } = theme;
  const isDark = colorScheme === 'dark';
  const queryClient = useQueryClient();

  const [detailsOpen, setDetailsOpen] = useState(false);
  const [loadRemote, setLoadRemote] = useState(false);
  const [allowingSender, setAllowingSender] = useState(false);
  const [remoteError, setRemoteError] = useState<string | null>(null);

  // Unsubscribe state
  const [unsubOverride, setUnsubOverride] = useState<{
    readonly messageId: string;
    readonly patch: Partial<MailMessageUnsubscribe>;
  } | null>(null);
  const [pendingUndoMethod, setPendingUndoMethod] = useState<'one_click_post' | 'mailto' | null>(
    null,
  );
  const [unsubBusy, setUnsubBusy] = useState(false);
  const [unsubFeedback, setUnsubFeedback] = useState<string | null>(null);
  const [dismissTick, setDismissTick] = useState(0);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Follow-up state
  const [followUpMenuOpen, setFollowUpMenuOpen] = useState(false);
  const [followUpOverride, setFollowUpOverride] = useState<{
    readonly messageId: string;
    readonly value: MailActiveFollowUp | null;
  } | null>(null);
  const [followUpBusy, setFollowUpBusy] = useState(false);
  const [followUpError, setFollowUpError] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      if (undoTimerRef.current) {
        clearTimeout(undoTimerRef.current);
        undoTimerRef.current = null;
      }
    };
  }, []);

  const offlineHtmlCache = useMemo(
    () => (cacheStore ? createMailHtmlOfflineCache(cacheStore) : null),
    [cacheStore],
  );

  // Fetch full message detail when expanded (unless preloaded via initialDetail)
  const detailQuery = useQuery({
    queryKey: MAIL_QUERY_KEYS.message(messageId),
    enabled: expanded && !initialDetail && Boolean(apiClient),
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return null;
      }
      const res = await apiClient.GET('/api/v1/mail/messages/{id}', {
        signal,
        params: { path: { id: messageId } },
      });
      return res.response.ok && res.data ? res.data : null;
    },
  });

  const detail: MailMessageDetail | null = initialDetail ?? detailQuery.data ?? null;

  // Fetch prepared HTML document (respecting offline load_remote=false cache contract)
  const hasHtml = detail?.has_html ?? summary?.has_html ?? false;
  const effectiveLoadRemote = !isOffline && loadRemote;
  const htmlQuery = useQuery<PreparedMailHtml | null>({
    queryKey: MAIL_QUERY_KEYS.messageHtml(messageId, effectiveLoadRemote),
    enabled: expanded && hasHtml && (Boolean(apiClient) || Boolean(offlineHtmlCache)),
    staleTime: effectiveLoadRemote ? 60_000 : 300_000,
    queryFn: async ({ signal }) => {
      if (isOffline) {
        if (offlineHtmlCache) {
          return offlineHtmlCache.read(workspaceId, messageId);
        }
        return null;
      }

      const resolvedInstanceUrl = instanceUrl || 'https://outpost.local';
      let prepared: PreparedMailHtml | null = null;

      if (instanceUrl && getAccessToken) {
        const token = await getAccessToken();
        if (token) {
          try {
            prepared = await fetchAndPrepareMailHtml({
              instanceUrl,
              messageId,
              accessToken: token,
              loadRemote: effectiveLoadRemote,
              signal,
              fetchImpl,
            });
          } catch {
            // Fall through to apiClient below if direct fetch unavailable in test environments.
            prepared = null;
          }
        }
      }

      if (!prepared && apiClient) {
        const res = await apiClient.GET('/api/v1/mail/messages/{id}/html', {
          signal,
          params: {
            path: { id: messageId },
            query: effectiveLoadRemote ? { load_remote: true } : undefined,
          },
        });
        if (res.response.ok && res.data) {
          const rawDoc = res.data as unknown as MailMessageHtmlResource;
          prepared = prepareMailHtmlDocument(
            {
              ...rawDoc,
              inline_images: rawDoc.inline_images ?? [],
            },
            { instanceUrl: resolvedInstanceUrl },
          );
        }
      }

      // ADR-0034: strictly cache ONLY load_remote=false prepared HTML.
      if (prepared && offlineHtmlCache && !effectiveLoadRemote) {
        await offlineHtmlCache.save(workspaceId, prepared, {
          loadRemoteRequested: false,
        });
      }
      return prepared;
    },
  });

  const preparedHtml = htmlQuery.data ?? null;

  useEffect(() => {
    onPreparedHtmlChange?.(messageId, preparedHtml?.html ?? null);
  }, [messageId, onPreparedHtmlChange, preparedHtml?.html]);

  // Fetch incoming .ics invitation (identical in grouped & flat modes)
  const invitationQuery = useQuery<MailInvitation | null>({
    queryKey: MAIL_QUERY_KEYS.invitation(messageId),
    enabled: expanded && initialInvitation === undefined && Boolean(apiClient) && !isOffline,
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return null;
      }
      const res = await apiClient.GET('/api/v1/mail/messages/{id}/invitation', {
        signal,
        params: { path: { id: messageId } },
      });
      return res.response.ok && res.data?.invitation ? res.data.invitation : null;
    },
  });

  const invitation = initialInvitation !== undefined ? initialInvitation : (invitationQuery.data ?? null);

  // Derived message fields
  const fromAddress = detail?.from ?? summary?.from ?? null;
  const toList = useMemo(() => detail?.to ?? summary?.to ?? [], [detail?.to, summary?.to]);
  const ccList = useMemo(() => detail?.cc ?? [], [detail?.cc]);
  const bccList = useMemo(() => detail?.bcc ?? [], [detail?.bcc]);
  const replyToList = useMemo(() => detail?.reply_to ?? [], [detail?.reply_to]);
  const subject = detail?.subject ?? summary?.subject ?? '(No subject)';
  const receivedAt = detail?.received_at ?? summary?.received_at ?? '';
  const snippet = detail?.snippet ?? summary?.snippet ?? '';
  const accountId = detail?.account_id ?? summary?.account_id ?? '';
  const threadId = detail?.thread_id ?? summary?.thread_id ?? '';
  const hasAttachments = detail?.has_attachments ?? summary?.has_attachments ?? false;

  const senderName = fromAddress?.name?.trim() || fromAddress?.address || '(Unknown sender)';
  const senderEmail = fromAddress?.address ?? '';
  const isSenderVip = Boolean(
    vipEmails && senderEmail && vipEmails.has(normalizeSenderEmail(senderEmail)),
  );
  const resolvedAvatar = useMemo(
    () =>
      resolveRowAvatar({
        sender: fromAddress,
        messageId,
        photos: senderPhotos,
        instanceUrl,
        isDark,
      }),
    [fromAddress, instanceUrl, isDark, messageId, senderPhotos],
  );
  const avatarPhotoUrl =
    resolvedAvatar.kind === 'contact' || resolvedAvatar.kind === 'bimi'
      ? resolvedAvatar.url
      : null;
  const avatarPhotoSource = resolvedAvatar.kind === 'bimi' ? 'bimi' : 'contact';

  // Effective Follow-up Reminder
  const activeFollowUp: MailActiveFollowUp | null =
    followUpOverride && followUpOverride.messageId === messageId
      ? followUpOverride.value
      : (detail?.follow_up ?? null);
  const showFollowUpControl =
    isSent ||
    Boolean((summary as MailConversationMessage | undefined)?.is_sent) ||
    Boolean(activeFollowUp);

  // Effective Unsubscribe state
  const baseUnsub: MailMessageUnsubscribe | null = detail?.unsubscribe ?? null;
  const effectiveUnsub: MailMessageUnsubscribe | null = useMemo(() => {
    if (!baseUnsub) {
      return null;
    }
    if (unsubOverride && unsubOverride.messageId === messageId) {
      return { ...baseUnsub, ...unsubOverride.patch };
    }
    return baseUnsub;
  }, [baseUnsub, messageId, unsubOverride]);

  const unsubDismissKey = effectiveUnsub
    ? `${effectiveUnsub.list_key || effectiveUnsub.unsubscribe_id || messageId}`
    : '';
  const isUnsubBannerDismissed = useMemo(
    () => Boolean(unsubDismissKey && sessionDismissedUnsubscribes.has(unsubDismissKey)),
    // dismissTick intentionally triggers re-check after session dismissal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dismissTick, unsubDismissKey],
  );

  const showUnsubscribedBanner = Boolean(
    effectiveUnsub &&
      (effectiveUnsub.previously_unsubscribed || effectiveUnsub.status === 'completed') &&
      !isUnsubBannerDismissed,
  );
  const showUnsubscribeButton = Boolean(
    effectiveUnsub &&
      effectiveUnsub.mode !== 'none' &&
      effectiveUnsub.status !== 'completed' &&
      !effectiveUnsub.previously_unsubscribed &&
      !pendingUndoMethod,
  );

  const openExternal = useCallback(
    async (url: string) => {
      if (onOpenExternalUrl) {
        await onOpenExternalUrl(url);
        return;
      }
      try {
        await WebBrowser.openBrowserAsync(url);
      } catch {
        await Linking.openURL(url);
      }
    },
    [onOpenExternalUrl],
  );

  const handleComposeReply = useCallback(
    (mode: 'reply' | 'reply_all' | 'forward') => {
      const replyTarget = replyToList[0] ?? fromAddress;
      const prefix = mode === 'forward' ? 'Fwd:' : 'Re:';
      const normalizedSubject =
        mode === 'forward'
          ? /^fwd:/i.test(subject)
            ? subject
            : `${prefix} ${subject}`
          : /^re:/i.test(subject)
            ? subject
            : `${prefix} ${subject}`;

      openComposer({
        mode,
        accountId: accountId || undefined,
        messageId,
        threadId: threadId || undefined,
        to:
          mode !== 'forward' && replyTarget?.address
            ? [{ email: replyTarget.address, ...(replyTarget.name ? { name: replyTarget.name } : {}) }]
            : undefined,
        cc:
          mode === 'reply_all' && ccList.length > 0
            ? ccList.map((c) => ({ email: c.address, ...(c.name ? { name: c.name } : {}) }))
            : undefined,
        subject: normalizedSubject,
        source: 'email',
      });
    },
    [accountId, ccList, fromAddress, messageId, replyToList, subject, threadId],
  );

  const handleAlwaysAllowSender = useCallback(async () => {
    const targetAddr = (preparedHtml?.senderAddress || senderEmail).trim().toLowerCase();
    if (!targetAddr || isOffline || allowingSender) {
      return;
    }
    setAllowingSender(true);
    setRemoteError(null);
    try {
      if (apiClient) {
        const res = await apiClient.POST('/api/v1/mail/remote-image-senders', {
          body: { address: targetAddr },
        });
        if (!res.response.ok) {
          setRemoteError('Could not save allowed sender.');
          return;
        }
      }
      setLoadRemote(true);
      void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.remoteImageSenders });
      void invalidateMailSenderPhotos(queryClient);
    } catch {
      setRemoteError('Could not save allowed sender.');
    } finally {
      setAllowingSender(false);
    }
  }, [allowingSender, apiClient, isOffline, preparedHtml?.senderAddress, queryClient, senderEmail]);

  const handleTriggerUnsubscribe = useCallback(async () => {
    if (!effectiveUnsub || isOffline || unsubBusy) {
      return;
    }
    setUnsubFeedback(null);

    if (effectiveUnsub.mode === 'external_https') {
      const targetUrl = effectiveUnsub.external_url;
      if (!isValidHttpsUrl(targetUrl)) {
        setUnsubFeedback('Unsubscribe link is invalid.');
        return;
      }
      setUnsubBusy(true);
      try {
        await openExternal(targetUrl!);
        if (apiClient) {
          const res = await apiClient.POST('/api/v1/mail/unsubscribes', {
            body: { message_id: messageId },
          });
          if (res.response.ok && res.data) {
            setUnsubOverride({
              messageId,
              patch: {
                status: 'completed',
                previously_unsubscribed: true,
                unsubscribe_id: res.data.id,
                unsubscribed_at: res.data.unsubscribed_at ?? new Date().toISOString(),
              },
            });
          }
        }
      } finally {
        setUnsubBusy(false);
      }
      return;
    }

    const method: 'one_click_post' | 'mailto' =
      effectiveUnsub.mode === 'mailto' ? 'mailto' : 'one_click_post';
    if (!apiClient) {
      return;
    }
    setUnsubBusy(true);
    try {
      const res = await apiClient.POST('/api/v1/mail/messages/{id}/unsubscribe', {
        params: { path: { id: messageId } },
        body: { method },
      });
      if (!res.response.ok) {
        setUnsubFeedback('Could not start unsubscribe.');
        return;
      }
      setPendingUndoMethod(method);
      if (undoTimerRef.current) {
        clearTimeout(undoTimerRef.current);
      }
      undoTimerRef.current = setTimeout(() => {
        undoTimerRef.current = null;
        setPendingUndoMethod(null);
        void apiClient
          .POST('/api/v1/mail/messages/{id}/unsubscribe/now', {
            params: { path: { id: messageId } },
          })
          .then((nowRes) => {
            setUnsubOverride({
              messageId,
              patch: {
                status: 'completed',
                previously_unsubscribed: true,
                unsubscribe_id: nowRes.data?.id ?? res.data?.id,
                unsubscribed_at:
                  nowRes.data?.unsubscribed_at ?? new Date().toISOString(),
              },
            });
          })
          .catch(() => {
            setUnsubFeedback('Unsubscribe finished with an error.');
          });
      }, UNSUBSCRIBE_UNDO_DELAY_MS);
    } catch {
      setUnsubFeedback('Could not start unsubscribe.');
    } finally {
      setUnsubBusy(false);
    }
  }, [apiClient, effectiveUnsub, isOffline, messageId, openExternal, unsubBusy]);

  const handleUndoUnsubscribe = useCallback(async () => {
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    setPendingUndoMethod(null);
    if (!apiClient) {
      return;
    }
    setUnsubBusy(true);
    try {
      await apiClient.DELETE('/api/v1/mail/messages/{id}/unsubscribe', {
        params: { path: { id: messageId } },
      });
      setUnsubFeedback('Unsubscribe undone.');
    } catch {
      setUnsubFeedback('Could not undo unsubscribe.');
    } finally {
      setUnsubBusy(false);
    }
  }, [apiClient, messageId]);

  const activeUnsubscribeId = effectiveUnsub?.unsubscribe_id;

  const handleResubscribed = useCallback(async () => {
    if (isOffline || unsubBusy || !apiClient || !activeUnsubscribeId) {
      return;
    }
    setUnsubBusy(true);
    try {
      const res = await apiClient.DELETE('/api/v1/mail/unsubscribes/{id}', {
        params: { path: { id: activeUnsubscribeId } },
      });
      if (res.response.ok) {
        setUnsubOverride({
          messageId,
          patch: {
            previously_unsubscribed: false,
            status: '',
            unsubscribe_id: undefined,
            unsubscribed_at: undefined,
          },
        });
        setUnsubFeedback('Marked as resubscribed.');
      }
    } catch {
      setUnsubFeedback('Could not clear unsubscribe record.');
    } finally {
      setUnsubBusy(false);
    }
  }, [activeUnsubscribeId, apiClient, isOffline, messageId, unsubBusy]);

  const handleDismissUnsubBanner = useCallback(() => {
    if (!unsubDismissKey) {
      return;
    }
    sessionDismissedUnsubscribes.add(unsubDismissKey);
    setDismissTick((n) => n + 1);
  }, [unsubDismissKey]);

  // Follow-up mutations
  const followUpPresets = useMemo(() => buildFollowUpPresets(now), [now]);

  const handleArmOrRescheduleFollowUp = useCallback(
    async (remindAtIso: string) => {
      if (isOffline || followUpBusy || !apiClient) {
        return;
      }
      setFollowUpBusy(true);
      setFollowUpError(null);
      try {
        if (activeFollowUp) {
          const res = await apiClient.PATCH('/api/v1/mail/follow-ups/{id}', {
            params: { path: { id: activeFollowUp.id } },
            body: { remind_at: remindAtIso },
          });
          if (res.response.ok && res.data) {
            setFollowUpOverride({
              messageId,
              value: {
                id: res.data.id,
                remind_at: res.data.remind_at,
                status: res.data.status === 'due' ? 'due' : 'pending',
                sent_message_id: res.data.sent_message_id,
                thread_id: res.data.thread_id,
              },
            });
            setFollowUpMenuOpen(false);
            onFollowUpChanged?.();
          } else {
            setFollowUpError('Could not reschedule follow-up.');
          }
        } else {
          const res = await apiClient.POST('/api/v1/mail/follow-ups', {
            body: { message_id: messageId, remind_at: remindAtIso },
          });
          if (res.response.ok && res.data) {
            setFollowUpOverride({
              messageId,
              value: {
                id: res.data.id,
                remind_at: res.data.remind_at,
                status: res.data.status === 'due' ? 'due' : 'pending',
                sent_message_id: res.data.sent_message_id,
                thread_id: res.data.thread_id,
              },
            });
            setFollowUpMenuOpen(false);
            onFollowUpChanged?.();
          } else {
            setFollowUpError('Could not arm follow-up.');
          }
        }
      } catch {
        setFollowUpError('Could not update follow-up.');
      } finally {
        setFollowUpBusy(false);
      }
    },
    [activeFollowUp, apiClient, followUpBusy, isOffline, messageId, onFollowUpChanged],
  );

  const handleMarkFollowUpDone = useCallback(async () => {
    if (!activeFollowUp || isOffline || followUpBusy || !apiClient) {
      return;
    }
    setFollowUpBusy(true);
    setFollowUpError(null);
    try {
      const res = await apiClient.POST('/api/v1/mail/follow-ups/{id}/done', {
        params: { path: { id: activeFollowUp.id } },
      });
      if (res.response.ok) {
        setFollowUpOverride({ messageId, value: null });
        setFollowUpMenuOpen(false);
        onFollowUpChanged?.();
      }
    } catch {
      setFollowUpError('Could not mark follow-up done.');
    } finally {
      setFollowUpBusy(false);
    }
  }, [activeFollowUp, apiClient, followUpBusy, isOffline, messageId, onFollowUpChanged]);

  const handleCancelFollowUp = useCallback(async () => {
    if (!activeFollowUp || isOffline || followUpBusy || !apiClient) {
      return;
    }
    setFollowUpBusy(true);
    setFollowUpError(null);
    try {
      const res = await apiClient.DELETE('/api/v1/mail/follow-ups/{id}', {
        params: { path: { id: activeFollowUp.id } },
      });
      if (res.response.ok) {
        setFollowUpOverride({ messageId, value: null });
        setFollowUpMenuOpen(false);
        onFollowUpChanged?.();
      }
    } catch {
      setFollowUpError('Could not cancel follow-up.');
    } finally {
      setFollowUpBusy(false);
    }
  }, [activeFollowUp, apiClient, followUpBusy, isOffline, messageId, onFollowUpChanged]);

  const cardSurfaceStyle =
    effectiveSurface === 'inset'
      ? {
          backgroundColor: colors.bgElevated,
          borderColor: colors.borderHairline,
          borderRadius: radii.md,
          borderWidth: 1,
        }
      : effectiveSurface === 'hybrid'
        ? {
            backgroundColor: colors.bgCanvas,
            borderColor: colors.borderHairline,
            borderRadius: radii.sm,
            borderWidth: 1,
          }
        : {
            backgroundColor: colors.bgCanvas,
            borderColor: colors.borderHairline,
            borderRadius: radii.none,
            borderBottomWidth: 1,
          };

  // Collapsed header card (older read messages in grouped threads)
  if (!expanded) {
    return (
      <Pressable
        testID={testID ?? `message-card-collapsed-${messageId}`}
        onPress={onToggleExpand}
        accessibilityRole="button"
        accessibilityLabel={`Expand message from ${senderName}`}
        style={({ pressed }) => [
          styles.collapsedCard,
          cardSurfaceStyle,
          { paddingHorizontal: spacing.md, paddingVertical: spacing.sm + 2 },
          pressed && { backgroundColor: colors.bgHover },
        ]}
      >
        <PersonAvatar
          testID={`message-collapsed-avatar-${messageId}`}
          imageTestID={`message-collapsed-avatar-image-${messageId}`}
          initialsTestID={`message-collapsed-avatar-initials-${messageId}`}
          name={fromAddress?.name}
          email={fromAddress?.address}
          initials={resolvedAvatar.kind === 'initials' ? resolvedAvatar.initials : undefined}
          photoUrl={avatarPhotoUrl}
          photoSource={avatarPhotoSource}
          instanceUrl={instanceUrl}
          getAccessToken={getAccessToken}
          fetchImpl={fetchImpl}
          size={30}
        />
        <View style={styles.collapsedBody}>
          <View style={styles.collapsedTopRow}>
            <Text
              numberOfLines={1}
              style={[typography.bodyMedium, { color: colors.textPrimary, flex: 1 }]}
            >
              {senderName}
            </Text>
            {hasAttachments ? (
              <Paperclip size={13} color={colors.textMuted} strokeWidth={1.85} />
            ) : null}
            <Text style={[typography.monoSmall, { color: colors.textMuted }]}>
              {formatEmailTimestamp(receivedAt, now)}
            </Text>
          </View>
          <Text
            numberOfLines={1}
            style={[typography.secondary, { color: colors.textSecondary }]}
          >
            {snippet || '(Empty message)'}
          </Text>
        </View>
      </Pressable>
    );
  }

  const isHydratingBody =
    (!initialDetail && detailQuery.isPending) ||
    detail?.body_fetched === false ||
    (hasHtml && !preparedHtml && htmlQuery.isPending && !isOffline);

  const showRemoteBlockedOnline = Boolean(
    !isOffline &&
      preparedHtml &&
      !preparedHtml.remoteImagesLoaded &&
      (preparedHtml.remoteContentBlocked || preparedHtml.remoteImageCount > 0),
  );
  const showRemoteOfflineNotice = Boolean(
    isOffline &&
      (hasHtml ||
        preparedHtml?.remoteContentBlocked ||
        (preparedHtml?.remoteImageCount ?? 0) > 0),
  );

  return (
    <View
      testID={testID ?? `message-card-${messageId}`}
      style={[
        styles.expandedCard,
        cardSurfaceStyle,
        { padding: spacing.md },
      ]}
    >
      {/* Sender / recipients header */}
      <View style={styles.headerRow}>
        <Pressable
          testID={`message-sender-press-${messageId}`}
          onPress={() => {
            if (fromAddress) {
              onPressPerson?.(fromAddress);
            }
          }}
          accessibilityRole="button"
          accessibilityLabel={`Sender ${senderName}`}
          style={styles.senderPressArea}
        >
          <PersonAvatar
            testID={`message-avatar-${messageId}`}
            imageTestID={`message-avatar-image-${messageId}`}
            initialsTestID={`message-avatar-initials-${messageId}`}
            name={fromAddress?.name}
            email={fromAddress?.address}
            initials={resolvedAvatar.kind === 'initials' ? resolvedAvatar.initials : undefined}
            photoUrl={avatarPhotoUrl}
            photoSource={avatarPhotoSource}
            instanceUrl={instanceUrl}
            getAccessToken={getAccessToken}
            fetchImpl={fetchImpl}
            size={36}
          />
          <View style={styles.senderMeta}>
            <View style={styles.senderNameRow}>
              <Text
                numberOfLines={1}
                style={[typography.bodyMedium, { color: colors.textPrimary, flexShrink: 1 }]}
              >
                {senderName}
              </Text>
              {isSenderVip ? (
                <Crown
                  size={14}
                  color={colors.statusWarn}
                  strokeWidth={2}
                  accessibilityLabel="Mail VIP"
                />
              ) : null}
            </View>
            {senderEmail && senderEmail !== senderName ? (
              <Text
                numberOfLines={1}
                style={[typography.caption, { color: colors.textMuted }]}
              >
                {senderEmail}
              </Text>
            ) : null}
            {toList.length > 0 ? (
              <Text
                numberOfLines={1}
                style={[typography.caption, { color: colors.textSecondary }]}
              >
                To {toList.map((t) => t.name?.trim() || t.address).join(', ')}
              </Text>
            ) : null}
          </View>
        </Pressable>

        <View style={styles.headerRight}>
          <Text style={[typography.monoSmall, { color: colors.textMuted }]}>
            {formatEmailTimestamp(receivedAt, now)}
          </Text>
          <View style={styles.headerActionIcons}>
            <Pressable
              testID="message-details-toggle"
              onPress={() => setDetailsOpen((prev) => !prev)}
              accessibilityRole="button"
              accessibilityLabel={detailsOpen ? 'Hide message details' : 'Show message details'}
              accessibilityState={{ expanded: detailsOpen }}
              style={({ pressed }) => [
                styles.detailsChip,
                {
                  borderColor: colors.borderHairline,
                  borderRadius: radii.sm,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textSecondary }]}>Details</Text>
              {detailsOpen ? (
                <ChevronUp size={13} color={colors.textMuted} strokeWidth={1.85} />
              ) : (
                <ChevronDown size={13} color={colors.textMuted} strokeWidth={1.85} />
              )}
            </Pressable>
            {onToggleExpand ? (
              <Pressable
                testID={`message-collapse-${messageId}`}
                onPress={onToggleExpand}
                accessibilityRole="button"
                accessibilityLabel="Collapse message"
                style={({ pressed }) => [
                  styles.iconBtn,
                  { borderRadius: radii.sm },
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <ChevronUp size={16} color={colors.textMuted} strokeWidth={1.85} />
              </Pressable>
            ) : null}
          </View>
        </View>
      </View>

      {/* Expandable Message details sheet */}
      {detailsOpen ? (
        <View
          testID="message-details-sheet"
          style={[
            styles.detailsSheet,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
              padding: spacing.sm,
            },
          ]}
        >
          {fromAddress ? (
            <DetailAddressRow
              label="From"
              addresses={[fromAddress]}
              onPressPerson={onPressPerson}
            />
          ) : null}
          {replyToList.length > 0 ? (
            <DetailAddressRow
              label="Reply-To"
              addresses={replyToList}
              onPressPerson={onPressPerson}
            />
          ) : null}
          {toList.length > 0 ? (
            <DetailAddressRow label="To" addresses={toList} onPressPerson={onPressPerson} />
          ) : null}
          {ccList.length > 0 ? (
            <DetailAddressRow label="Cc" addresses={ccList} onPressPerson={onPressPerson} />
          ) : null}
          {bccList.length > 0 ? (
            <DetailAddressRow label="Bcc" addresses={bccList} onPressPerson={onPressPerson} />
          ) : null}
          {receivedAt ? (
            <View style={styles.detailRow}>
              <Text style={[typography.caption, styles.detailLabel, { color: colors.textMuted }]}>
                Date
              </Text>
              <Text style={[typography.caption, { color: colors.textPrimary, flex: 1 }]}>
                {formatFullDate(receivedAt)}
              </Text>
            </View>
          ) : null}
          {accountLabel ? (
            <View style={styles.detailRow}>
              <Text style={[typography.caption, styles.detailLabel, { color: colors.textMuted }]}>
                Account
              </Text>
              <Text style={[typography.caption, { color: colors.textPrimary, flex: 1 }]}>
                {accountLabel}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Sent-mail Follow-up Reminder pill & Unsubscribe inline control */}
      {showFollowUpControl || showUnsubscribeButton ? (
        <View style={styles.metaPillsRow}>
          {showFollowUpControl ? (
            <Pressable
              testID="message-followup-pill"
              disabled={isOffline || followUpBusy}
              onPress={() => setFollowUpMenuOpen(true)}
              accessibilityRole="button"
              accessibilityState={{ disabled: isOffline || followUpBusy }}
              style={({ pressed }) => [
                styles.pillButton,
                {
                  borderColor:
                    activeFollowUp?.status === 'due'
                      ? colors.statusWarn
                      : activeFollowUp
                        ? colors.accent
                        : colors.borderHairline,
                  backgroundColor:
                    activeFollowUp?.status === 'due'
                      ? colors.bgSubtle
                      : activeFollowUp
                        ? colors.accentSoft
                        : pressed
                          ? colors.bgHover
                          : colors.bgSubtle,
                  borderRadius: radii.pill,
                  opacity: isOffline ? 0.5 : 1,
                },
              ]}
            >
              <AlarmClock
                size={13}
                color={
                  activeFollowUp?.status === 'due'
                    ? colors.statusWarn
                    : activeFollowUp
                      ? colors.accentText
                      : colors.textSecondary
                }
                strokeWidth={1.9}
              />
              <Text
                style={[
                  typography.caption,
                  {
                    color:
                      activeFollowUp?.status === 'due'
                        ? colors.statusWarn
                        : activeFollowUp
                          ? colors.accentText
                          : colors.textPrimary,
                    fontWeight: '600',
                  },
                ]}
              >
                {activeFollowUp
                  ? activeFollowUp.status === 'due'
                    ? `Follow-up due · ${formatShortDate(activeFollowUp.remind_at)}`
                    : `Follow up · ${formatShortDate(activeFollowUp.remind_at)}`
                  : 'Follow-up'}
              </Text>
            </Pressable>
          ) : null}

          {showUnsubscribeButton ? (
            <Pressable
              testID="message-unsubscribe-button"
              disabled={isOffline || unsubBusy}
              onPress={() => void handleTriggerUnsubscribe()}
              accessibilityRole="button"
              accessibilityState={{ disabled: isOffline || unsubBusy }}
              style={({ pressed }) => [
                styles.pillButton,
                {
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  borderRadius: radii.pill,
                  opacity: isOffline ? 0.5 : 1,
                },
              ]}
            >
              <MailX size={13} color={colors.textSecondary} strokeWidth={1.85} />
              <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '500' }]}>
                Unsubscribe
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {/* 5-second Undo bar after Unsubscribe POST/mailto */}
      {pendingUndoMethod ? (
        <View
          testID="unsubscribe-undo-bar"
          style={[
            styles.inlineBar,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
            },
          ]}
        >
          <Text
            numberOfLines={1}
            style={[typography.caption, { color: colors.textPrimary, flex: 1 }]}
          >
            Unsubscribing from {effectiveUnsub?.display_label || senderName}…
          </Text>
          <Pressable
            testID="unsubscribe-undo-button"
            onPress={() => void handleUndoUnsubscribe()}
            accessibilityRole="button"
            style={styles.inlineBarAction}
          >
            <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
              Undo
            </Text>
          </Pressable>
        </View>
      ) : null}

      {/* Persistent "You unsubscribed from this list on <date>" banner */}
      {showUnsubscribedBanner ? (
        <View
          testID="unsubscribe-banner"
          style={[
            styles.inlineBar,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
            },
          ]}
        >
          <MailX size={14} color={colors.textMuted} strokeWidth={1.85} />
          <Text style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}>
            You unsubscribed from this list on{' '}
            {formatShortDate(effectiveUnsub?.unsubscribed_at) || 'a previous date'}.
          </Text>
          {effectiveUnsub?.unsubscribe_id ? (
            <Pressable
              testID="unsubscribe-resubscribed"
              disabled={isOffline || unsubBusy}
              onPress={() => void handleResubscribed()}
              accessibilityRole="button"
              style={styles.inlineBarAction}
            >
              <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                I resubscribed
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            testID="unsubscribe-dismiss"
            onPress={handleDismissUnsubBanner}
            accessibilityRole="button"
            accessibilityLabel="Dismiss unsubscribe banner"
            style={styles.inlineBarAction}
          >
            <X size={14} color={colors.textMuted} strokeWidth={1.85} />
          </Pressable>
        </View>
      ) : null}

      {unsubFeedback ? (
        <Text style={[typography.caption, { color: colors.textSecondary }]}>{unsubFeedback}</Text>
      ) : null}

      {/* Compact 1-line Remote Images bar (or offline notice) */}
      {showRemoteOfflineNotice ? (
        <View
          testID="remote-images-offline-bar"
          style={[
            styles.inlineBar,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
            },
          ]}
        >
          <WifiOff size={14} color={colors.textMuted} strokeWidth={1.85} />
          <Text
            numberOfLines={1}
            style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}
          >
            Offline — remote images unavailable
          </Text>
        </View>
      ) : showRemoteBlockedOnline ? (
        <View
          testID="remote-images-bar"
          style={[
            styles.inlineBar,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
            },
          ]}
        >
          <ImageIcon size={14} color={colors.textMuted} strokeWidth={1.85} />
          <Text
            numberOfLines={1}
            style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}
          >
            Remote images blocked
          </Text>
          <Pressable
            testID="remote-images-load"
            onPress={() => setLoadRemote(true)}
            accessibilityRole="button"
            style={styles.inlineBarAction}
          >
            <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
              Load images
            </Text>
          </Pressable>
          <Pressable
            testID="remote-images-always-allow"
            disabled={allowingSender}
            onPress={() => void handleAlwaysAllowSender()}
            accessibilityRole="button"
            style={styles.inlineBarAction}
          >
            <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
              Always allow sender
            </Text>
          </Pressable>
        </View>
      ) : null}

      {remoteError ? (
        <Text style={[typography.caption, { color: colors.statusErr }]}>{remoteError}</Text>
      ) : null}

      {/* Incoming .ics Calendar Invite Card (identical in grouped and flat modes) */}
      {invitation ? (
        <InviteCard
          messageId={messageId}
          invitation={invitation}
          apiClient={apiClient}
          queueEngine={queueEngine}
          calendars={calendars}
          mailInviteCalendarId={mailInviteCalendarId}
          calendarDefaultId={calendarDefaultId}
          dateTimePrefs={dateTimePrefs}
          capabilities={capabilities}
          isOffline={isOffline}
        />
      ) : null}

      {/* Message Body: Transparent hydration -> MailHtmlReader (scrollable=false) or plain text */}
      {isHydratingBody ? (
        <View testID="message-loading-hydration" style={styles.loadingHydration}>
          <Text style={[typography.secondary, { color: colors.textMuted }]}>
            Loading message…
          </Text>
        </View>
      ) : hasHtml && preparedHtml ? (
        <MailHtmlReader
          document={preparedHtml}
          subject={subject}
          onOpenExternalUrl={(url) => void openExternal(url)}
          onComposeMailto={(url) => {
            const seed = parseMailtoUrl(url);
            if (seed) {
              openComposer(seed);
            }
          }}
        />
      ) : detail?.text_body ? (
        <Text
          testID="message-plain-text-body"
          selectable
          style={[typography.body, styles.plainTextBody, { color: colors.textPrimary }]}
        >
          {detail.text_body}
        </Text>
      ) : isOffline ? (
        <Text
          testID="message-offline-body-unavailable"
          style={[typography.secondary, { color: colors.textMuted }]}
        >
          Offline — connect to load this message body.
        </Text>
      ) : (
        <Text style={[typography.secondary, { color: colors.textSecondary }]}>
          {snippet || '(Empty message)'}
        </Text>
      )}

      {/* Attachments bar (native Preview + OS Share; no Save to Drive / .zip) */}
      {detail?.attachments && detail.attachments.length > 0 ? (
        <AttachmentBar
          messageId={messageId}
          attachments={detail.attachments}
          instanceUrl={instanceUrl}
          getAccessToken={getAccessToken}
          isOffline={isOffline}
        />
      ) : null}

      {/* Inline per-message Reply / Reply All / Forward actions */}
      <View
        style={[
          styles.inlineReplyRow,
          { borderTopColor: colors.borderHairline, paddingTop: spacing.sm },
        ]}
      >
        <Pressable
          testID="message-inline-reply"
          onPress={() => handleComposeReply('reply')}
          accessibilityRole="button"
          style={({ pressed }) => [
            styles.replyActionBtn,
            {
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
              backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
            },
          ]}
        >
          <Reply size={14} color={colors.accentText} strokeWidth={1.9} />
          <Text style={[typography.caption, { color: colors.textPrimary }]}>Reply</Text>
        </Pressable>

        <Pressable
          testID="message-inline-reply-all"
          onPress={() => handleComposeReply('reply_all')}
          accessibilityRole="button"
          style={({ pressed }) => [
            styles.replyActionBtn,
            {
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
              backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
            },
          ]}
        >
          <ReplyAll size={14} color={colors.accentText} strokeWidth={1.9} />
          <Text style={[typography.caption, { color: colors.textPrimary }]}>Reply all</Text>
        </Pressable>

        <Pressable
          testID="message-inline-forward"
          onPress={() => handleComposeReply('forward')}
          accessibilityRole="button"
          style={({ pressed }) => [
            styles.replyActionBtn,
            {
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
              backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
            },
          ]}
        >
          <Forward size={14} color={colors.accentText} strokeWidth={1.9} />
          <Text style={[typography.caption, { color: colors.textPrimary }]}>Forward</Text>
        </Pressable>
      </View>

      {/* Follow-up Reminder sheet (arm / reschedule / mark done / cancel) */}
      <Modal
        visible={followUpMenuOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setFollowUpMenuOpen(false)}
      >
        <View testID="followup-sheet" style={styles.modalRoot}>
          <Pressable
            onPress={() => setFollowUpMenuOpen(false)}
            accessibilityRole="button"
            accessibilityLabel="Close follow-up menu"
            style={[styles.modalBackdrop, { backgroundColor: colors.overlayScrim }]}
          />
          <View
            style={[
              styles.modalCard,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderHairline,
                borderRadius: radii.lg,
                padding: spacing.lg,
              },
              shadowTokenToStyle(shadows.shadowOverlay),
            ]}
          >
            <Text style={[typography.heading, { color: colors.textPrimary }]}>
              {activeFollowUp ? 'Follow-up Reminder' : 'Set Follow-up Reminder'}
            </Text>
            <Text style={[typography.caption, { color: colors.textMuted }]}>
              {activeFollowUp
                ? `Currently scheduled for ${formatFullDate(activeFollowUp.remind_at)}.`
                : 'Choose when to follow up if no one replies.'}
            </Text>

            {followUpPresets.map((preset) => (
              <Pressable
                key={preset.id}
                testID={`followup-preset-${preset.id}`}
                disabled={followUpBusy}
                onPress={() => void handleArmOrRescheduleFollowUp(preset.remindAtIso)}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.modalRow,
                  { borderRadius: radii.sm },
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <Text style={[typography.body, { color: colors.textPrimary }]}>
                  {activeFollowUp ? `Reschedule · ${preset.label}` : preset.label}
                </Text>
              </Pressable>
            ))}

            {activeFollowUp ? (
              <>
                <Pressable
                  testID="followup-mark-done"
                  disabled={followUpBusy}
                  onPress={() => void handleMarkFollowUpDone()}
                  accessibilityRole="button"
                  style={({ pressed }) => [
                    styles.modalRow,
                    { borderRadius: radii.sm },
                    pressed && { backgroundColor: colors.bgHover },
                  ]}
                >
                  <Text style={[typography.body, { color: colors.accentText, fontWeight: '600' }]}>
                    Mark done
                  </Text>
                </Pressable>
                <Pressable
                  testID="followup-cancel"
                  disabled={followUpBusy}
                  onPress={() => void handleCancelFollowUp()}
                  accessibilityRole="button"
                  style={({ pressed }) => [
                    styles.modalRow,
                    { borderRadius: radii.sm },
                    pressed && { backgroundColor: colors.bgHover },
                  ]}
                >
                  <Text style={[typography.body, { color: colors.statusErr }]}>
                    Cancel reminder
                  </Text>
                </Pressable>
              </>
            ) : null}

            {followUpError ? (
              <Text style={[typography.caption, { color: colors.statusErr }]}>{followUpError}</Text>
            ) : null}
          </View>
        </View>
      </Modal>
    </View>
  );
}

function DetailAddressRow({
  label,
  addresses,
  onPressPerson,
}: {
  readonly label: string;
  readonly addresses: readonly MailAddress[];
  readonly onPressPerson?: (person: MailAddress) => void;
}) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;

  return (
    <View style={styles.detailRow}>
      <Text style={[typography.caption, styles.detailLabel, { color: colors.textMuted }]}>
        {label}
      </Text>
      <View style={styles.detailAddressesWrap}>
        {addresses.map((addr, idx) => (
          <Pressable
            key={`${addr.address}:${idx}`}
            testID={`message-detail-address-${addr.address}`}
            onPress={() => onPressPerson?.(addr)}
            accessibilityRole="button"
            accessibilityLabel={`${label} ${addressDisplay(addr)}`}
            style={({ pressed }) => [
              styles.addressChip,
              {
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
                backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
              },
            ]}
          >
            <Text style={[typography.caption, { color: colors.accentText }]}>
              {addr.address}
            </Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  collapsedCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  collapsedBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  collapsedTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  expandedCard: {
    gap: 10,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  senderPressArea: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  senderMeta: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  senderNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  headerRight: {
    alignItems: 'flex-end',
    gap: 4,
  },
  headerActionIcons: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  detailsChip: {
    borderWidth: 1,
    paddingHorizontal: 7,
    paddingVertical: 3,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  iconBtn: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  detailsSheet: {
    borderWidth: 1,
    gap: 6,
  },
  detailRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  detailLabel: {
    width: 58,
    fontWeight: '600',
  },
  detailAddressesWrap: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 4,
  },
  addressChip: {
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  metaPillsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  pillButton: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 5,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 30,
  },
  inlineBar: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 7,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  inlineBarAction: {
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  loadingHydration: {
    paddingVertical: 16,
    alignItems: 'center',
  },
  plainTextBody: {
    lineHeight: 22,
  },
  inlineReplyRow: {
    borderTopWidth: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 4,
  },
  replyActionBtn: {
    minHeight: Math.min(36, designChromeMetrics.touchTargetMin),
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  modalRoot: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  modalBackdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  modalCard: {
    width: '100%',
    maxWidth: 360,
    borderWidth: 1,
    gap: 8,
  },
  modalRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 10,
    justifyContent: 'center',
  },
});
