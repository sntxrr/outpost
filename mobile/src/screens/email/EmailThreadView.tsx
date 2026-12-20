import type { OutpostApiClient } from '@outpost/api-client';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Print from 'expo-print';
import {
  Archive,
  ArchiveRestore,
  CalendarPlus,
  Clock,
  Crown,
  Ellipsis,
  FolderInput,
  Forward,
  Layers,
  ListPlus,
  Mail,
  MailOpen,
  Pin,
  Printer,
  Reply,
  ReplyAll,
  ShieldAlert,
  ShieldCheck,
  Star,
  Trash2,
  X,
} from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { CapabilitySource } from '@/auth/capabilities';
import {
  CALENDARS_QUERY_KEY,
  allDayExclusiveEndToInclusive,
  fetchCalendars,
  getDeviceTimeZone,
  splitWallDateTime,
  type CalendarDateTimePreferences,
  type CalendarResource,
} from '@/calendar-primitives';
import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { useResponsiveLayout } from '@/layout';
import {
  PHONE_BOTTOM_BAR_PADDING_TOP,
  PHONE_BOTTOM_BAR_SLOT_MIN_HEIGHT,
  computePhoneBottomBarPaddingBottom,
  openComposer,
  registerOverlayDetailRenderer,
  useShellPhoneBottomBar,
  type OverlayTargetResolution,
} from '@/navigation';
import type { PendingChangesEngine } from '@/queue';
import {
  CalendarEventEditorSheet,
  CalendarQuickCreateSheet,
  type CalendarEventEditorDraft,
  type CalendarLinkedEmailSeed,
} from '@/screens/calendar';
import { AddToTasksSheet, LinkedTasksSection } from '@/screens/tasks';
import type { CacheStore } from '@/storage';
import { shadowTokenToStyle } from '@/surfaces';
import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

import type { MailMarkReadDelay } from '../settings/mail-settings-service';
import { MessageReaderCard } from './MessageReaderCard';
import { PersonActionSheet } from './PersonActionSheet';
import {
  buildSenderPhotoBatchKey,
  buildSnoozePresets,
  canOverrideMailView,
  executeMailTriageAction,
  folderDisplayLabel,
  invalidateMailSenderPhotos,
  lookupSenderPhotosForTargets,
  MAIL_QUERY_KEYS,
  normalizeSenderEmail,
  resolveRowAvatar,
  type EmailListItem,
  type MailAccountResource,
  type MailAddress,
  type MailConversation,
  type MailConversationMessage,
  type MailFolderResource,
  type MailFolderSuggestionsResponse,
  type MailMessageDetail,
  type MailTriageActionKind,
  type MailViewResource,
  type SenderPhoto,
  type SenderPhotoTarget,
} from './mail-queries';

/** Tablet dwell delay before auto-marking an unread selection read when `mail_mark_read_delay === 'short_pause'`. */
export const SHORT_PAUSE_READ_DELAY_MS = 1500;

interface MailCalendarQuickSeed {
  readonly summary: string;
  readonly allDay?: boolean;
  readonly date?: string;
  readonly endDate?: string;
  readonly startTime?: string;
  readonly endTime?: string;
  readonly timezone?: string;
  readonly location?: string;
  readonly url?: string;
  readonly linkedEmail?: CalendarLinkedEmailSeed | null;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function buildPrintableHtml(params: {
  readonly subject: string;
  readonly from: MailAddress | null;
  readonly receivedAt: string;
  readonly bodyHtml?: string | null;
  readonly bodyText?: string | null;
}): string {
  const sender = params.from?.name
    ? `${params.from.name} <${params.from.address}>`
    : (params.from?.address ?? '');
  const bodySection = params.bodyHtml
    ? params.bodyHtml
    : `<pre style="white-space:pre-wrap;font-family:sans-serif;">${escapeHtml(params.bodyText || '')}</pre>`;

  return (
    '<!DOCTYPE html><html><head><meta charset="utf-8"/>' +
    `<title>${escapeHtml(params.subject)}</title>` +
    '<style>body{font-family:-apple-system,BlinkMacSystemFont,sans-serif;padding:16px;color:#111;}' +
    'h1{font-size:18px;margin:0 0 8px;}' +
    '.meta{font-size:13px;color:#555;margin-bottom:16px;border-bottom:1px solid #ddd;padding-bottom:8px;}</style>' +
    '</head><body>' +
    `<h1>${escapeHtml(params.subject)}</h1>` +
    `<div class="meta"><div><strong>From:</strong> ${escapeHtml(sender)}</div>` +
    (params.receivedAt ? `<div><strong>Date:</strong> ${escapeHtml(params.receivedAt)}</div>` : '') +
    '</div>' +
    bodySection +
    '</body></html>'
  );
}

export interface EmailThreadViewProps {
  readonly mode: 'grouped' | 'flat';
  readonly threadId?: string;
  readonly messageId?: string;
  readonly item?: EmailListItem;
  readonly senderPhotos?: ReadonlyMap<string, SenderPhoto>;
  readonly folderRole?: string;
  readonly accounts?: readonly MailAccountResource[];
  readonly folders?: readonly MailFolderResource[];
  readonly views?: readonly MailViewResource[];
  readonly calendars?: readonly CalendarResource[];
  readonly mailInviteCalendarId?: string | null;
  readonly calendarDefaultId?: string | null;
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  readonly markReadDelay?: MailMarkReadDelay;
  /** True when mounted as the active Phone Email detail inside `EmailScreen` so it claims `#1085`'s bottom-bar slot. */
  readonly registerPhoneBottomBar?: boolean;
  readonly isOverlay?: boolean;
  readonly apiClient?: OutpostApiClient | null;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly cacheStore?: CacheStore | null;
  readonly workspaceId?: string;
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: () => Promise<string | null>;
  readonly capabilities?: CapabilitySource;
  readonly isOffline?: boolean;
  readonly onTriageAction?: (
    actionKind: MailTriageActionKind,
    extra?: {
      readonly destinationFolderId?: string;
      readonly wakeAt?: string;
      readonly messageIds?: readonly string[];
      readonly suppressToast?: boolean;
    },
  ) => Promise<void> | void;
  readonly onApplyViewOverride?: (
    viewId: string,
    action: 'manual_add' | 'manual_remove',
    messageIds: readonly string[],
  ) => Promise<void> | void;
  readonly onPrint?: (html: string) => Promise<void> | void;
  readonly onOverlayStatus?: (resolution: OverlayTargetResolution) => void;
  readonly onClose?: () => void;
  readonly now?: Date;
  readonly testID?: string;
}

/**
 * Unified single-scroll Email reader mounted identically in:
 * - Grouped conversation mode (`mode="grouped"`)
 * - Flat single-message mode (`mode="flat"`)
 * - `#1085` `OverlayDetailHost` (`email-thread` and `email-message` in-app links)
 *
 * Uses a single outer `ScrollView` (zero nested vertical scrollbars), adapts
 * between Phone 5-slot thumb bar (`useShellPhoneBottomBar`) and Tablet top
 * reading toolbar across all 3 Surface styles (Light & Dark), and enforces
 * phone vs. tablet `mail_mark_read_delay` timing.
 */
export function EmailThreadView({
  mode,
  threadId,
  messageId,
  item,
  senderPhotos: providedSenderPhotos,
  folderRole,
  accounts = [],
  folders = [],
  views = [],
  calendars: providedCalendars,
  mailInviteCalendarId,
  calendarDefaultId,
  dateTimePrefs,
  markReadDelay = 'short_pause',
  registerPhoneBottomBar = false,
  isOverlay = false,
  apiClient: explicitApiClient,
  queueEngine: explicitQueueEngine,
  cacheStore: explicitCacheStore,
  workspaceId: explicitWorkspaceId,
  instanceUrl: explicitInstanceUrl,
  getAccessToken: explicitGetAccessToken,
  capabilities: explicitCapabilities,
  isOffline: explicitIsOffline,
  onTriageAction,
  onApplyViewOverride,
  onPrint,
  onOverlayStatus,
  onClose,
  now,
  testID = 'email-thread-view',
}: EmailThreadViewProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme, colorScheme, effectiveSurface } = useTheme();
  const { colors, radii, shadows, spacing, typography } = theme;
  const isDark = colorScheme === 'dark';
  const queryClient = useQueryClient();

  const apiClient =
    explicitApiClient !== undefined ? explicitApiClient : (coreRuntime?.apiClient ?? null);
  const queueEngine =
    explicitQueueEngine !== undefined
      ? explicitQueueEngine
      : (mobileRuntime?.queueEngine ?? null);
  const cacheStore =
    explicitCacheStore !== undefined
      ? explicitCacheStore
      : (mobileRuntime?.storage?.cache ?? null);
  const isOffline =
    explicitIsOffline !== undefined
      ? explicitIsOffline
      : coreRuntime?.reachability.status === 'offline';

  const authState = coreRuntime?.authSession.state;
  const instanceUrl =
    explicitInstanceUrl !== undefined
      ? explicitInstanceUrl
      : authState?.status === 'signed_in' || authState?.status === 'app_too_old'
        ? authState.instanceUrl
        : null;
  const workspaceId =
    explicitWorkspaceId ??
    (authState?.status === 'signed_in' && authState.userId ? authState.userId : 'default');
  const capabilities =
    explicitCapabilities !== undefined
      ? explicitCapabilities
      : authState?.status === 'signed_in'
        ? authState.capabilities
        : undefined;
  const authSession = coreRuntime?.authSession;
  const getAccessToken = useCallback(async (): Promise<string | null> => {
    if (explicitGetAccessToken) {
      return explicitGetAccessToken();
    }
    if (authSession?.getAccessToken) {
      const tok = await authSession.getAccessToken();
      return tok ?? null;
    }
    return null;
  }, [authSession, explicitGetAccessToken]);

  const isPhone = layout.isPhone || layout.windowWidth < 768;
  const targetThreadId = mode === 'grouped' ? (threadId ?? item?.threadId ?? item?.id ?? '') : '';
  const targetMessageId = messageId ?? item?.latestMessageId ?? (mode === 'flat' ? (item?.id ?? '') : '');
  const selectionScopeKey = `${mode}:${targetThreadId || targetMessageId}`;

  // Fetch conversation in grouped mode
  const conversationQuery = useQuery<MailConversation | null>({
    queryKey: MAIL_QUERY_KEYS.conversation(targetThreadId),
    enabled: mode === 'grouped' && Boolean(targetThreadId) && Boolean(apiClient),
    staleTime: 20_000,
    queryFn: async ({ signal }) => {
      if (!apiClient || !targetThreadId) {
        return null;
      }
      const res = await apiClient.GET('/api/v1/mail/conversations/{id}', {
        signal,
        params: { path: { id: targetThreadId } },
      });
      if (!res.response.ok) {
        if (res.response.status === 404) {
          onOverlayStatus?.({ status: 'deleted', message: 'This conversation is no longer available.' });
        }
        return null;
      }
      return res.data ?? null;
    },
  });

  // Fetch single message in flat mode
  const flatMessageQuery = useQuery<MailMessageDetail | null>({
    queryKey: MAIL_QUERY_KEYS.message(targetMessageId),
    enabled: mode === 'flat' && Boolean(targetMessageId) && Boolean(apiClient),
    staleTime: 20_000,
    queryFn: async ({ signal }) => {
      if (!apiClient || !targetMessageId) {
        return null;
      }
      const res = await apiClient.GET('/api/v1/mail/messages/{id}', {
        signal,
        params: { path: { id: targetMessageId } },
      });
      if (!res.response.ok) {
        if (res.response.status === 404) {
          onOverlayStatus?.({ status: 'deleted', message: 'This message is no longer available.' });
        }
        return null;
      }
      return res.data ?? null;
    },
  });

  // VIP list query
  const vipsQuery = useQuery({
    queryKey: MAIL_QUERY_KEYS.vips,
    enabled: Boolean(apiClient),
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return { items: [], resolved_emails: [] };
      }
      const res = await apiClient.GET('/api/v1/mail/vips', { signal });
      return res.response.ok && res.data ? res.data : { items: [], resolved_emails: [] };
    },
  });

  const vipEmails = useMemo(() => {
    const set = new Set<string>();
    for (const addr of vipsQuery.data?.resolved_emails ?? []) {
      const norm = normalizeSenderEmail(addr);
      if (norm) {
        set.add(norm);
      }
    }
    for (const entry of vipsQuery.data?.items ?? []) {
      const norm = normalizeSenderEmail(entry.email_address);
      if (norm) {
        set.add(norm);
      }
    }
    return set;
  }, [vipsQuery.data]);

  const findVipIdForEmail = useCallback(
    (email?: string | null): string | null => {
      const norm = normalizeSenderEmail(email);
      if (!norm) {
        return null;
      }
      const match = (vipsQuery.data?.items ?? []).find(
        (vip) =>
          normalizeSenderEmail(vip.email_address) === norm ||
          (vip.emails ?? []).some((e) => normalizeSenderEmail(e) === norm),
      );
      return match?.id ?? null;
    },
    [vipsQuery.data?.items],
  );

  // Calendars for InviteCard when not preloaded
  const calendarsQuery = useQuery({
    queryKey: CALENDARS_QUERY_KEY,
    enabled: providedCalendars === undefined && Boolean(apiClient) && !isOffline,
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return [];
      }
      return fetchCalendars(apiClient, { signal });
    },
  });
  const effectiveCalendars = providedCalendars ?? calendarsQuery.data ?? [];

  // Normalized ordered messages list (identical card pipeline for grouped & flat)
  const threadMessages = useMemo<readonly (MailConversationMessage | MailMessageDetail)[]>(() => {
    if (mode === 'grouped') {
      const convMsgs = conversationQuery.data?.messages ?? [];
      if (convMsgs.length > 0) {
        return convMsgs;
      }
      if (item && targetMessageId) {
        return [
          {
            id: targetMessageId,
            thread_id: targetThreadId || item.threadId,
            account_id: item.accountId,
            folder_id: item.folderId,
            etag: '',
            uid: 0,
            subject: item.subject,
            snippet: item.snippet,
            from: item.from ?? undefined,
            to: null,
            received_at: item.receivedAt,
            sort_at: item.sortAt,
            size_bytes: 0,
            is_read: item.isRead,
            is_flagged: item.isFlagged,
            is_pinned: item.isPinned,
            is_answered: false,
            is_draft: false,
            is_sent: folderRole === 'sent',
            has_attachments: item.hasAttachments,
            has_html: false,
            copy_ids: [...item.messageIds],
          },
        ];
      }
      return [];
    }

    if (flatMessageQuery.data) {
      return [flatMessageQuery.data];
    }
    if (item && targetMessageId) {
      return [
        {
          id: targetMessageId,
          thread_id: item.threadId,
          account_id: item.accountId,
          folder_id: item.folderId,
          etag: '',
          uid: 0,
          subject: item.subject,
          snippet: item.snippet,
          from: item.from ?? undefined,
          to: null,
          received_at: item.receivedAt,
          sort_at: item.sortAt,
          size_bytes: 0,
          is_read: item.isRead,
          is_flagged: item.isFlagged,
          is_pinned: item.isPinned,
          is_answered: false,
          is_draft: false,
          is_sent: folderRole === 'sent',
          has_attachments: item.hasAttachments,
          has_html: false,
          copy_ids: [...item.messageIds],
        },
      ];
    }
    return [];
  }, [conversationQuery.data?.messages, flatMessageQuery.data, folderRole, item, mode, targetMessageId, targetThreadId]);

  const newestMessage = threadMessages[threadMessages.length - 1] ?? null;
  const activeMessageIds = useMemo<readonly string[]>(() => {
    if (threadMessages.length > 0) {
      return threadMessages.map((m) => m.id);
    }
    if (item && item.messageIds.length > 0) {
      return item.messageIds;
    }
    return targetMessageId ? [targetMessageId] : [];
  }, [item, targetMessageId, threadMessages]);

  const primaryMessageId = newestMessage?.id ?? targetMessageId;
  const activeAccountId =
    conversationQuery.data?.account_id ??
    flatMessageQuery.data?.account_id ??
    newestMessage?.account_id ??
    item?.accountId ??
    '';
  const activeFolderId =
    newestMessage?.folder_id ?? flatMessageQuery.data?.folder_id ?? item?.folderId ?? '';
  const resolvedFolderRole = useMemo(() => {
    if (folderRole) {
      return folderRole;
    }
    return folders.find((f) => f.id === activeFolderId)?.role || undefined;
  }, [activeFolderId, folderRole, folders]);

  const accountLabel = useMemo(() => {
    const acc = accounts.find((a) => a.id === activeAccountId);
    if (!acc) {
      return undefined;
    }
    return acc.name && acc.name !== acc.email ? `${acc.name} (${acc.email})` : acc.email;
  }, [accounts, activeAccountId]);

  const subject =
    conversationQuery.data?.subject ??
    flatMessageQuery.data?.subject ??
    newestMessage?.subject ??
    item?.subject ??
    '(No subject)';

  const primarySender = newestMessage?.from ?? item?.from ?? null;
  const isUnread = useMemo(() => {
    if (item) {
      return !item.isRead;
    }
    return threadMessages.some((m) => !m.is_read);
  }, [item, threadMessages]);
  const isPinned = item ? item.isPinned : threadMessages.some((m) => m.is_pinned);
  const isFlagged = item ? item.isFlagged : threadMessages.some((m) => m.is_flagged);

  // Per-message expansion state (grouped mode collapses older read messages; newest + unread expanded)
  const [scopedExpandedOverrides, setScopedExpandedOverrides] = useState<{
    readonly scopeKey: string;
    readonly map: Readonly<Record<string, boolean>>;
  }>(() => ({ scopeKey: '', map: {} }));

  const isMessageExpanded = useCallback(
    (msg: MailConversationMessage | MailMessageDetail, index: number, total: number): boolean => {
      if (mode === 'flat' || total <= 1) {
        return true;
      }
      if (
        scopedExpandedOverrides.scopeKey === selectionScopeKey &&
        msg.id in scopedExpandedOverrides.map
      ) {
        return Boolean(scopedExpandedOverrides.map[msg.id]);
      }
      // Expand newest message and any unread messages by default; collapse older read messages.
      return index === total - 1 || !msg.is_read;
    },
    [mode, scopedExpandedOverrides, selectionScopeKey],
  );

  const toggleMessageExpanded = useCallback(
    (msgId: string, currentlyExpanded: boolean) => {
      setScopedExpandedOverrides((prev) => {
        const base = prev.scopeKey === selectionScopeKey ? prev.map : {};
        return {
          scopeKey: selectionScopeKey,
          map: { ...base, [msgId]: !currentlyExpanded },
        };
      });
    },
    [selectionScopeKey],
  );

  // Track rendered HTML per message for Print (`expo-print`)
  const preparedHtmlMapRef = useRef<Record<string, string | null>>({});
  const handlePreparedHtmlChange = useCallback((msgId: string, html: string | null) => {
    preparedHtmlMapRef.current[msgId] = html;
  }, []);

  // Modals / sheets state
  const [activePerson, setActivePerson] = useState<MailAddress | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [viewsOpen, setViewsOpen] = useState(false);
  const [addToTasksOpen, setAddToTasksOpen] = useState(false);
  const [calendarQuickSeed, setCalendarQuickSeed] = useState<MailCalendarQuickSeed | null>(null);
  const [calendarEditorDraft, setCalendarEditorDraft] = useState<CalendarEventEditorDraft | null>(
    null,
  );
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);

  // Fetch Contact photos & verified BIMI logos for all messages and people in this thread
  const threadPhotoTargets = useMemo<readonly SenderPhotoTarget[]>(() => {
    const targets: SenderPhotoTarget[] = [];
    for (const msg of threadMessages) {
      targets.push({
        email: msg.from?.address,
        messageId: msg.id,
      });
      for (const recipient of msg.to ?? []) {
        targets.push({ email: recipient.address });
      }
      const detailMsg = msg as MailMessageDetail;
      for (const recipient of detailMsg.cc ?? []) {
        targets.push({ email: recipient.address });
      }
      for (const recipient of detailMsg.bcc ?? []) {
        targets.push({ email: recipient.address });
      }
      for (const recipient of detailMsg.reply_to ?? []) {
        targets.push({ email: recipient.address });
      }
    }
    return targets;
  }, [threadMessages]);

  const threadPhotoKey = useMemo(
    () => buildSenderPhotoBatchKey(threadPhotoTargets),
    [threadPhotoTargets],
  );

  const threadSenderPhotosQuery = useQuery<ReadonlyMap<string, SenderPhoto>>({
    queryKey: MAIL_QUERY_KEYS.senderPhotos(threadPhotoKey),
    enabled: Boolean(apiClient) && !isOffline && threadPhotoKey.length > 0,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return new Map();
      }
      return lookupSenderPhotosForTargets(apiClient, threadPhotoTargets, signal);
    },
  });

  const mergedSenderPhotos = useMemo<ReadonlyMap<string, SenderPhoto>>(() => {
    const fetched = threadSenderPhotosQuery.data;
    if (!providedSenderPhotos || providedSenderPhotos.size === 0) {
      return fetched ?? new Map();
    }
    if (!fetched || fetched.size === 0) {
      return providedSenderPhotos;
    }
    const merged = new Map(providedSenderPhotos);
    for (const [key, photo] of fetched) {
      merged.set(key, photo);
    }
    return merged;
  }, [providedSenderPhotos, threadSenderPhotosQuery.data]);

  const activePersonAvatar = useMemo(() => {
    if (!activePerson) {
      return null;
    }
    const matchingMsg = threadMessages.find(
      (m) =>
        normalizeSenderEmail(m.from?.address) === normalizeSenderEmail(activePerson.address),
    );
    return resolveRowAvatar({
      sender: activePerson,
      messageId: matchingMsg?.id,
      photos: mergedSenderPhotos,
      instanceUrl,
      isDark,
    });
  }, [activePerson, instanceUrl, isDark, mergedSenderPhotos, threadMessages]);

  // Folder suggestions (Suggested + Recent) for Move to folder sheet
  const suggestionsKey = `${activeAccountId}:${activeMessageIds.join(',')}`;
  const folderSuggestionsQuery = useQuery<MailFolderSuggestionsResponse>({
    queryKey: MAIL_QUERY_KEYS.folderSuggestions(suggestionsKey),
    enabled: moveOpen && Boolean(apiClient) && !isOffline && Boolean(activeAccountId),
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      if (!apiClient || !activeAccountId) {
        return { suggested: [], recent: [] };
      }
      const res = await apiClient.POST('/api/v1/mail/folders/suggestions', {
        signal,
        body: {
          account_id: activeAccountId,
          message_ids: [...activeMessageIds],
          ...(activeFolderId ? { source_folder_id: activeFolderId } : {}),
        },
      });
      return res.response.ok && res.data ? res.data : { suggested: [], recent: [] };
    },
  });

  // Triage execution helper (delegates to parent `onTriageAction` if provided, else executes directly)
  const manualUnreadScopeRef = useRef<string | null>(null);
  const autoMarkedScopeRef = useRef<string | null>(null);

  const runTriage = useCallback(
    async (
      actionKind: MailTriageActionKind,
      extra?: {
        readonly destinationFolderId?: string;
        readonly wakeAt?: string;
        readonly suppressToast?: boolean;
      },
    ) => {
      if (actionKind === 'mark_unread') {
        manualUnreadScopeRef.current = selectionScopeKey;
      }
      if (onTriageAction) {
        await onTriageAction(actionKind, {
          ...extra,
          messageIds: activeMessageIds,
        });
        return;
      }
      const res = await executeMailTriageAction({
        actionKind,
        messageIds: activeMessageIds,
        destinationFolderId: extra?.destinationFolderId,
        wakeAt: extra?.wakeAt,
        displayLabel: subject,
        isOffline,
        queueEngine,
        apiClient,
      });
      if (res.status === 'error' || res.status === 'offline_blocked') {
        setActionFeedback(res.message);
      } else if (res.status === 'queued' && isOffline) {
        setActionFeedback('Saved offline — will sync when connected.');
      }
      void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
    },
    [
      activeMessageIds,
      apiClient,
      isOffline,
      onTriageAction,
      queryClient,
      queueEngine,
      selectionScopeKey,
      subject,
    ],
  );

  // Mark-read timing:
  // - Phone (<768pt): mark read immediately when opened unless `mail_mark_read_delay === 'manual'`.
  // - Tablet (>=768pt): full `mail_mark_read_delay` dwell (`immediate` / `short_pause` 1500ms / `manual`).
  useEffect(() => {
    if (!isUnread || activeMessageIds.length === 0) {
      return;
    }
    if (markReadDelay === 'manual') {
      return;
    }
    if (
      manualUnreadScopeRef.current === selectionScopeKey ||
      autoMarkedScopeRef.current === selectionScopeKey
    ) {
      return;
    }

    if (isPhone || markReadDelay === 'immediate') {
      let cancelled = false;
      autoMarkedScopeRef.current = selectionScopeKey;
      void Promise.resolve().then(() => {
        if (!cancelled && manualUnreadScopeRef.current !== selectionScopeKey) {
          void runTriage('mark_read', { suppressToast: true });
        }
      });
      return () => {
        cancelled = true;
      };
    }

    // Tablet short_pause dwell
    const timer = setTimeout(() => {
      if (manualUnreadScopeRef.current === selectionScopeKey) {
        return;
      }
      autoMarkedScopeRef.current = selectionScopeKey;
      void runTriage('mark_read', { suppressToast: true });
    }, SHORT_PAUSE_READ_DELAY_MS);

    return () => {
      clearTimeout(timer);
    };
  }, [activeMessageIds.length, isPhone, isUnread, markReadDelay, runTriage, selectionScopeKey]);

  const handleCompose = useCallback(
    (composeMode: 'reply' | 'reply_all' | 'forward') => {
      const prefix = composeMode === 'forward' ? 'Fwd:' : 'Re:';
      const normalizedSubject =
        composeMode === 'forward'
          ? /^fwd:/i.test(subject)
            ? subject
            : `${prefix} ${subject}`
          : /^re:/i.test(subject)
            ? subject
            : `${prefix} ${subject}`;
      openComposer({
        mode: composeMode,
        accountId: activeAccountId || undefined,
        messageId: primaryMessageId || undefined,
        threadId: targetThreadId || undefined,
        to:
          composeMode !== 'forward' && primarySender?.address
            ? [
                {
                  email: primarySender.address,
                  ...(primarySender.name ? { name: primarySender.name } : {}),
                },
              ]
            : undefined,
        subject: normalizedSubject,
        source: 'email',
      });
    },
    [activeAccountId, primaryMessageId, primarySender, subject, targetThreadId],
  );

  const handleAddToCalendar = useCallback(async () => {
    setMoreOpen(false);
    const cleanSubject = subject.trim() || '(No subject)';
    const senderLabel = primarySender?.name?.trim() || primarySender?.address?.trim() || undefined;
    const linkedEmail: CalendarLinkedEmailSeed | null = primaryMessageId
      ? {
          messageId: primaryMessageId,
          subject: cleanSubject,
          ...(senderLabel ? { sender: senderLabel } : {}),
        }
      : null;
    const prefTimezone = dateTimePrefs?.timezone || getDeviceTimeZone();

    let suggestion:
      | {
          readonly start?: string;
          readonly end?: string;
          readonly all_day?: boolean;
          readonly timezone?: string;
          readonly location?: string;
          readonly url?: string;
        }
      | undefined;

    if (apiClient && !isOffline && primaryMessageId) {
      try {
        const res = await apiClient.GET('/api/v1/mail/messages/{id}/calendar-suggestion', {
          params: {
            path: { id: primaryMessageId },
            query: prefTimezone ? { timezone: prefTimezone } : undefined,
          },
        });
        if (res.response.ok && res.data) {
          suggestion = res.data;
        }
      } catch {
        // Graceful fallback to basic subject + private linkedEmail seed.
      }
    }

    const startRaw = suggestion?.start?.trim();
    const endRaw = suggestion?.end?.trim();
    const isAllDay = Boolean(startRaw && suggestion?.all_day);
    let date: string | undefined;
    let endDate: string | undefined;
    let startTime: string | undefined;
    let endTime: string | undefined;

    if (startRaw) {
      if (isAllDay || startRaw.length === 10) {
        date = startRaw.slice(0, 10);
        endDate = endRaw ? allDayExclusiveEndToInclusive(endRaw.slice(0, 10)) || date : date;
      } else {
        const startParts = splitWallDateTime(startRaw);
        date = startParts.date || undefined;
        startTime = startParts.time ? startParts.time.slice(0, 5) : undefined;
        if (endRaw) {
          const endParts = splitWallDateTime(endRaw);
          endDate = endParts.date || date;
          endTime = endParts.time ? endParts.time.slice(0, 5) : undefined;
        }
      }
    }

    setCalendarQuickSeed({
      summary: cleanSubject,
      allDay: isAllDay,
      date,
      endDate,
      startTime,
      endTime,
      timezone: !isAllDay ? suggestion?.timezone?.trim() || prefTimezone : prefTimezone,
      location: suggestion?.location?.trim() || undefined,
      url: suggestion?.url?.trim() || undefined,
      linkedEmail,
    });
  }, [apiClient, dateTimePrefs?.timezone, isOffline, primaryMessageId, primarySender, subject]);

  const handlePrint = useCallback(async () => {
    setMoreOpen(false);
    const html = buildPrintableHtml({
      subject,
      from: primarySender,
      receivedAt: newestMessage?.received_at ?? item?.receivedAt ?? '',
      bodyHtml: primaryMessageId ? preparedHtmlMapRef.current[primaryMessageId] : null,
      bodyText:
        (newestMessage as MailMessageDetail | undefined)?.text_body ??
        newestMessage?.snippet ??
        item?.snippet ??
        '',
    });
    try {
      if (onPrint) {
        await onPrint(html);
      } else {
        await Print.printAsync({ html });
      }
    } catch {
      setActionFeedback('Could not start printing.');
    }
  }, [item?.receivedAt, item?.snippet, newestMessage, onPrint, primaryMessageId, primarySender, subject]);

  const primarySenderEmail = primarySender?.address ?? '';
  const primarySenderIsVip = Boolean(
    primarySenderEmail && vipEmails.has(normalizeSenderEmail(primarySenderEmail)),
  );
  const primarySenderVipId = findVipIdForEmail(primarySenderEmail);

  const handleTogglePrimaryVip = useCallback(async () => {
    setMoreOpen(false);
    if (!primarySenderEmail || isOffline || !apiClient) {
      return;
    }
    try {
      if (primarySenderIsVip && primarySenderVipId) {
        await apiClient.DELETE('/api/v1/mail/vips/{id}', {
          params: { path: { id: primarySenderVipId } },
        });
      } else if (!primarySenderIsVip) {
        await apiClient.POST('/api/v1/mail/vips', {
          body: { email_address: normalizeSenderEmail(primarySenderEmail) },
        });
      }
      void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.vips });
    } catch {
      setActionFeedback('Could not update Mail VIP.');
    }
  }, [apiClient, isOffline, primarySenderEmail, primarySenderIsVip, primarySenderVipId, queryClient]);

  // Contextual slot 1 & slot 2 actions
  const primaryArchiveAction: {
    readonly kind: MailTriageActionKind;
    readonly label: string;
  } =
    resolvedFolderRole === 'spam'
      ? { kind: 'not_spam', label: 'Not spam' }
      : resolvedFolderRole === 'trash' || resolvedFolderRole === 'archive'
        ? { kind: 'move_to_inbox', label: 'Inbox' }
        : { kind: 'archive', label: 'Archive' };

  const primaryTrashAction: {
    readonly kind: MailTriageActionKind;
    readonly label: string;
    readonly onlineOnly: boolean;
  } =
    resolvedFolderRole === 'trash' || resolvedFolderRole === 'spam'
      ? { kind: 'delete', label: 'Delete forever', onlineOnly: true }
      : { kind: 'trash', label: 'Trash', onlineOnly: false };

  const snoozePresets = useMemo(() => buildSnoozePresets(now), [now]);
  const overrideableViews = useMemo(
    () => views.filter((v) => canOverrideMailView(v)),
    [views],
  );
  const accountFolders = useMemo(
    () =>
      folders.filter(
        (f) => (!activeAccountId || f.account_id === activeAccountId) && f.id !== activeFolderId,
      ),
    [activeAccountId, activeFolderId, folders],
  );

  // Build Phone 5-slot thumb bar (Archive/contextual · Trash/Delete forever · Snooze · Reply · More)
  // Styled to match BottomTabBar's calm neutral palette with full safe-area bottom & corner clearance.
  const phoneThumbBar = useMemo(() => {
    const deleteDisabled = primaryTrashAction.onlineOnly && isOffline;
    return (
      <View
        testID="email-reader-phone-bar"
        style={[
          styles.phoneBar,
          {
            backgroundColor: colors.bgRail,
            borderTopColor: colors.borderHairline,
            paddingBottom: computePhoneBottomBarPaddingBottom(insets.bottom),
            paddingHorizontal: 14,
          },
        ]}
      >
        <Pressable
          testID="email-reader-slot-archive"
          onPress={() => void runTriage(primaryArchiveAction.kind)}
          accessibilityRole="button"
          accessibilityLabel={primaryArchiveAction.label}
          style={({ pressed }) => [
            styles.phoneSlot,
            {
              borderRadius: radii.sm,
              backgroundColor: pressed ? colors.bgHover : 'transparent',
            },
          ]}
        >
          {primaryArchiveAction.kind === 'not_spam' ? (
            <ShieldCheck size={19} color={colors.textSecondary} strokeWidth={1.8} />
          ) : primaryArchiveAction.kind === 'move_to_inbox' ? (
            <ArchiveRestore size={19} color={colors.textSecondary} strokeWidth={1.8} />
          ) : (
            <Archive size={19} color={colors.textSecondary} strokeWidth={1.8} />
          )}
          <Text numberOfLines={1} style={[typography.caption, { color: colors.textSecondary }]}>
            {primaryArchiveAction.label}
          </Text>
        </Pressable>

        <Pressable
          testID="email-reader-slot-trash"
          disabled={deleteDisabled}
          onPress={() => void runTriage(primaryTrashAction.kind)}
          accessibilityRole="button"
          accessibilityState={{ disabled: deleteDisabled }}
          accessibilityLabel={primaryTrashAction.label}
          style={({ pressed }) => [
            styles.phoneSlot,
            {
              borderRadius: radii.sm,
              opacity: deleteDisabled ? 0.4 : 1,
              backgroundColor: pressed && !deleteDisabled ? colors.bgHover : 'transparent',
            },
          ]}
        >
          <Trash2 size={19} color={colors.textSecondary} strokeWidth={1.8} />
          <Text numberOfLines={1} style={[typography.caption, { color: colors.textSecondary }]}>
            {primaryTrashAction.kind === 'delete' ? 'Delete' : 'Trash'}
          </Text>
        </Pressable>

        <Pressable
          testID="email-reader-slot-snooze"
          onPress={() => setSnoozeOpen(true)}
          accessibilityRole="button"
          accessibilityLabel="Snooze"
          style={({ pressed }) => [
            styles.phoneSlot,
            {
              borderRadius: radii.sm,
              backgroundColor: pressed ? colors.bgHover : 'transparent',
            },
          ]}
        >
          <Clock size={19} color={colors.textSecondary} strokeWidth={1.8} />
          <Text numberOfLines={1} style={[typography.caption, { color: colors.textSecondary }]}>
            Snooze
          </Text>
        </Pressable>

        <Pressable
          testID="email-reader-slot-reply"
          onPress={() => handleCompose('reply')}
          accessibilityRole="button"
          accessibilityLabel="Reply"
          style={({ pressed }) => [
            styles.phoneSlot,
            {
              borderRadius: radii.sm,
              backgroundColor: pressed ? colors.bgHover : 'transparent',
            },
          ]}
        >
          <Reply size={19} color={colors.textSecondary} strokeWidth={1.8} />
          <Text numberOfLines={1} style={[typography.caption, { color: colors.textSecondary }]}>
            Reply
          </Text>
        </Pressable>

        <Pressable
          testID="email-reader-slot-more"
          onPress={() => setMoreOpen(true)}
          accessibilityRole="button"
          accessibilityLabel="More actions"
          style={({ pressed }) => [
            styles.phoneSlot,
            {
              borderRadius: radii.sm,
              backgroundColor: pressed ? colors.bgHover : 'transparent',
            },
          ]}
        >
          <Ellipsis size={19} color={colors.textSecondary} strokeWidth={1.8} />
          <Text numberOfLines={1} style={[typography.caption, { color: colors.textSecondary }]}>
            More
          </Text>
        </Pressable>
      </View>
    );
  }, [
    colors.bgHover,
    colors.bgRail,
    colors.borderHairline,
    colors.textSecondary,
    handleCompose,
    insets.bottom,
    isOffline,
    primaryArchiveAction.kind,
    primaryArchiveAction.label,
    primaryTrashAction.kind,
    primaryTrashAction.label,
    primaryTrashAction.onlineOnly,
    radii.sm,
    runTriage,
    typography.caption,
  ]);

  const inAppShell = useShellPhoneBottomBar(
    'email',
    isPhone && registerPhoneBottomBar ? phoneThumbBar : null,
  );
  const showInlinePhoneBar = isPhone && (!registerPhoneBottomBar || !inAppShell);

  // Tablet top reading-pane adaptive action toolbar
  const tabletToolbar = !isPhone ? (
    <View
      testID="email-reader-tablet-toolbar"
      style={[
        styles.tabletToolbar,
        {
          backgroundColor:
            effectiveSurface === 'inset' ? colors.bgElevated : colors.bgCanvas,
          borderBottomColor: colors.borderHairline,
          paddingHorizontal: spacing.md,
        },
      ]}
    >
      <View style={styles.toolbarGroup}>
        <Pressable
          testID="email-reader-toolbar-archive"
          onPress={() => void runTriage(primaryArchiveAction.kind)}
          accessibilityRole="button"
          accessibilityLabel={primaryArchiveAction.label}
          style={({ pressed }) => [
            styles.toolbarBtn,
            { borderRadius: effectiveSurface === 'flat' ? radii.none : radii.sm },
            pressed && { backgroundColor: colors.bgHover },
          ]}
        >
          {primaryArchiveAction.kind === 'not_spam' ? (
            <ShieldCheck size={16} color={colors.textPrimary} strokeWidth={1.85} />
          ) : primaryArchiveAction.kind === 'move_to_inbox' ? (
            <ArchiveRestore size={16} color={colors.textPrimary} strokeWidth={1.85} />
          ) : (
            <Archive size={16} color={colors.textPrimary} strokeWidth={1.85} />
          )}
          <Text style={[typography.caption, { color: colors.textPrimary }]}>
            {primaryArchiveAction.label}
          </Text>
        </Pressable>

        <Pressable
          testID="email-reader-toolbar-trash"
          disabled={primaryTrashAction.onlineOnly && isOffline}
          onPress={() => void runTriage(primaryTrashAction.kind)}
          accessibilityRole="button"
          accessibilityState={{ disabled: primaryTrashAction.onlineOnly && isOffline }}
          accessibilityLabel={primaryTrashAction.label}
          style={({ pressed }) => [
            styles.toolbarBtn,
            {
              borderRadius: effectiveSurface === 'flat' ? radii.none : radii.sm,
              opacity: primaryTrashAction.onlineOnly && isOffline ? 0.4 : 1,
            },
            pressed && { backgroundColor: colors.bgHover },
          ]}
        >
          <Trash2 size={16} color={colors.statusErr} strokeWidth={1.85} />
          <Text style={[typography.caption, { color: colors.statusErr }]}>
            {primaryTrashAction.label}
          </Text>
        </Pressable>

        <Pressable
          testID="email-reader-toolbar-snooze"
          onPress={() => setSnoozeOpen(true)}
          accessibilityRole="button"
          accessibilityLabel="Snooze"
          style={({ pressed }) => [
            styles.toolbarBtn,
            { borderRadius: effectiveSurface === 'flat' ? radii.none : radii.sm },
            pressed && { backgroundColor: colors.bgHover },
          ]}
        >
          <Clock size={16} color={colors.textPrimary} strokeWidth={1.85} />
        </Pressable>

        <Pressable
          testID="email-reader-toolbar-read"
          onPress={() => void runTriage(isUnread ? 'mark_read' : 'mark_unread')}
          accessibilityRole="button"
          accessibilityLabel={isUnread ? 'Mark read' : 'Mark unread'}
          style={({ pressed }) => [
            styles.toolbarBtn,
            { borderRadius: effectiveSurface === 'flat' ? radii.none : radii.sm },
            pressed && { backgroundColor: colors.bgHover },
          ]}
        >
          {isUnread ? (
            <MailOpen size={16} color={colors.textPrimary} strokeWidth={1.85} />
          ) : (
            <Mail size={16} color={colors.textPrimary} strokeWidth={1.85} />
          )}
        </Pressable>

        <Pressable
          testID="email-reader-toolbar-star"
          onPress={() => void runTriage(isFlagged ? 'unstar' : 'star')}
          accessibilityRole="button"
          accessibilityLabel={isFlagged ? 'Unstar' : 'Star'}
          style={({ pressed }) => [
            styles.toolbarBtn,
            { borderRadius: effectiveSurface === 'flat' ? radii.none : radii.sm },
            pressed && { backgroundColor: colors.bgHover },
          ]}
        >
          <Star
            size={16}
            color={isFlagged ? colors.statusWarn : colors.textPrimary}
            fill={isFlagged ? colors.statusWarn : 'none'}
            strokeWidth={1.85}
          />
        </Pressable>

        <Pressable
          testID="email-reader-toolbar-pin"
          onPress={() => void runTriage(isPinned ? 'unpin' : 'pin')}
          accessibilityRole="button"
          accessibilityLabel={isPinned ? 'Unpin' : 'Pin'}
          style={({ pressed }) => [
            styles.toolbarBtn,
            { borderRadius: effectiveSurface === 'flat' ? radii.none : radii.sm },
            pressed && { backgroundColor: colors.bgHover },
          ]}
        >
          <Pin size={16} color={isPinned ? colors.accentText : colors.textPrimary} strokeWidth={1.85} />
        </Pressable>

        {primaryMessageId ? (
          <Pressable
            testID="email-reader-toolbar-add-to-tasks"
            onPress={() => setAddToTasksOpen(true)}
            accessibilityRole="button"
            accessibilityLabel="Add to Tasks"
            style={({ pressed }) => [
              styles.toolbarBtn,
              { borderRadius: effectiveSurface === 'flat' ? radii.none : radii.sm },
              pressed && { backgroundColor: colors.bgHover },
            ]}
          >
            <ListPlus size={16} color={colors.textPrimary} strokeWidth={1.85} />
          </Pressable>
        ) : null}

        {primaryMessageId ? (
          <Pressable
            testID="email-reader-toolbar-add-to-calendar"
            onPress={() => void handleAddToCalendar()}
            accessibilityRole="button"
            accessibilityLabel="Add to calendar"
            style={({ pressed }) => [
              styles.toolbarBtn,
              { borderRadius: effectiveSurface === 'flat' ? radii.none : radii.sm },
              pressed && { backgroundColor: colors.bgHover },
            ]}
          >
            <CalendarPlus size={16} color={colors.textPrimary} strokeWidth={1.85} />
          </Pressable>
        ) : null}
      </View>

      <View style={styles.toolbarGroup}>
        <Pressable
          testID="email-reader-toolbar-reply"
          onPress={() => handleCompose('reply')}
          accessibilityRole="button"
          accessibilityLabel="Reply"
          style={({ pressed }) => [
            styles.toolbarBtn,
            { borderRadius: effectiveSurface === 'flat' ? radii.none : radii.sm },
            pressed && { backgroundColor: colors.bgHover },
          ]}
        >
          <Reply size={16} color={colors.accentText} strokeWidth={1.9} />
          <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
            Reply
          </Text>
        </Pressable>

        <Pressable
          testID="email-reader-toolbar-more"
          onPress={() => setMoreOpen(true)}
          accessibilityRole="button"
          accessibilityLabel="More actions"
          style={({ pressed }) => [
            styles.toolbarBtn,
            { borderRadius: effectiveSurface === 'flat' ? radii.none : radii.sm },
            pressed && { backgroundColor: colors.bgHover },
          ]}
        >
          <Ellipsis size={16} color={colors.textPrimary} strokeWidth={1.85} />
        </Pressable>
      </View>
    </View>
  ) : null;

  const isLoadingThread =
    (mode === 'grouped' && conversationQuery.isPending && threadMessages.length === 0) ||
    (mode === 'flat' && flatMessageQuery.isPending && threadMessages.length === 0);

  const suggestedFolderEntries = useMemo(() => {
    const map = new Map(folders.map((f) => [f.id, f]));
    return (folderSuggestionsQuery.data?.suggested ?? [])
      .map((s) => ({ folder: map.get(s.folder_id), reason: s.reason }))
      .filter((entry): entry is { folder: MailFolderResource; reason: typeof entry.reason } =>
        Boolean(entry.folder),
      );
  }, [folderSuggestionsQuery.data?.suggested, folders]);

  const recentFolderEntries = useMemo(() => {
    const map = new Map(folders.map((f) => [f.id, f]));
    const suggestedIds = new Set(suggestedFolderEntries.map((s) => s.folder.id));
    return (folderSuggestionsQuery.data?.recent ?? [])
      .filter((id) => !suggestedIds.has(id))
      .map((id) => map.get(id))
      .filter((f): f is MailFolderResource => Boolean(f));
  }, [folderSuggestionsQuery.data?.recent, folders, suggestedFolderEntries]);

  return (
    <View
      testID={testID}
      style={[
        styles.root,
        { backgroundColor: colors.bgCanvas },
      ]}
    >
      {tabletToolbar}

      <ScrollView
        testID="email-reader-scroll"
        style={styles.scroll}
        contentContainerStyle={[
          styles.scrollContent,
          {
            padding: spacing.md,
            gap: effectiveSurface === 'flat' ? 0 : spacing.sm,
          },
        ]}
      >
        {/* Thread / Message Subject Header */}
        <View style={styles.subjectHeader}>
          <Text
            testID="email-reader-subject"
            style={[typography.heading, { color: colors.textPrimary, flex: 1 }]}
          >
            {subject}
          </Text>
          {mode === 'grouped' && threadMessages.length > 1 ? (
            <View
              style={[
                styles.countPill,
                {
                  backgroundColor: colors.bgSubtle,
                  borderColor: colors.borderHairline,
                  borderRadius: radii.pill,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                {threadMessages.length}
              </Text>
            </View>
          ) : null}
        </View>

        {actionFeedback ? (
          <Text
            testID="email-reader-feedback"
            style={[typography.caption, { color: colors.textSecondary }]}
          >
            {actionFeedback}
          </Text>
        ) : null}

        {/* Wave 2 interactive inline-checkbox Linked Tasks (#1126) */}
        {activeMessageIds.length > 0 ? (
          <LinkedTasksSection
            testID="email-reader-linked-tasks"
            kind="email"
            targetIds={activeMessageIds}
            dateTimePrefs={dateTimePrefs}
            apiClient={apiClient}
            cacheStore={cacheStore}
            queueEngine={queueEngine}
            stagingStore={mobileRuntime?.wave2StagingStore ?? null}
            isOffline={isOffline}
          />
        ) : null}

        {/* Loading hydration state for thread/message */}
        {isLoadingThread ? (
          <View testID="email-reader-loading" style={styles.loadingWrap}>
            <Text style={[typography.secondary, { color: colors.textMuted }]}>
              Loading message…
            </Text>
          </View>
        ) : (
          threadMessages.map((msg, idx) => {
            const expanded = isMessageExpanded(msg, idx, threadMessages.length);
            const isSentMsg =
              Boolean((msg as MailConversationMessage).is_sent) ||
              resolvedFolderRole === 'sent';
            const preloadedDetail =
              mode === 'flat' && flatMessageQuery.data?.id === msg.id
                ? flatMessageQuery.data
                : undefined;

            return (
              <MessageReaderCard
                key={msg.id}
                messageId={msg.id}
                summary={msg}
                initialDetail={preloadedDetail}
                expanded={expanded}
                onToggleExpand={
                  mode === 'grouped' && threadMessages.length > 1
                    ? () => toggleMessageExpanded(msg.id, expanded)
                    : undefined
                }
                isSent={isSentMsg}
                accountLabel={accountLabel}
                calendars={effectiveCalendars}
                mailInviteCalendarId={mailInviteCalendarId}
                calendarDefaultId={calendarDefaultId}
                dateTimePrefs={dateTimePrefs}
                vipEmails={vipEmails}
                senderPhotos={mergedSenderPhotos}
                apiClient={apiClient}
                queueEngine={queueEngine}
                cacheStore={cacheStore}
                workspaceId={workspaceId}
                instanceUrl={instanceUrl}
                getAccessToken={getAccessToken}
                capabilities={capabilities}
                isOffline={isOffline}
                onPressPerson={setActivePerson}
                onFollowUpChanged={() => {
                  void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.followUps });
                  void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.followUpCounts });
                }}
                onPreparedHtmlChange={handlePreparedHtmlChange}
                now={now}
              />
            );
          })
        )}

        {isOverlay && onClose ? (
          <View style={styles.overlayFooterSpacer} />
        ) : null}
      </ScrollView>

      {showInlinePhoneBar ? phoneThumbBar : null}

      {/* PersonActionSheet (Email via #1085 composer bus, Copy, Add to Contacts, Mail VIP) */}
      <PersonActionSheet
        visible={activePerson !== null}
        person={activePerson}
        photoUrl={
          activePersonAvatar &&
          (activePersonAvatar.kind === 'contact' || activePersonAvatar.kind === 'bimi')
            ? activePersonAvatar.url
            : null
        }
        photoSource={activePersonAvatar?.kind === 'bimi' ? 'bimi' : 'contact'}
        instanceUrl={instanceUrl}
        isVip={Boolean(
          activePerson?.address && vipEmails.has(normalizeSenderEmail(activePerson.address)),
        )}
        vipId={findVipIdForEmail(activePerson?.address)}
        isOffline={isOffline}
        apiClient={apiClient}
        onClose={() => setActivePerson(null)}
        onContactAdded={() => {
          void invalidateMailSenderPhotos(queryClient);
        }}
        onVipChanged={() => {
          void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.vips });
        }}
      />

      {/* More (`⋯`) overflow action sheet */}
      <Modal
        visible={moreOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setMoreOpen(false)}
      >
        <View testID="email-reader-more-sheet" style={styles.modalRoot}>
          <Pressable
            onPress={() => setMoreOpen(false)}
            accessibilityRole="button"
            accessibilityLabel="Close more actions"
            style={[styles.modalBackdrop, { backgroundColor: colors.overlayScrim }]}
          />
          <View
            style={[
              styles.modalCard,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderHairline,
                borderRadius: radii.lg,
                padding: spacing.md,
              },
              shadowTokenToStyle(shadows.shadowOverlay),
            ]}
          >
            <View style={styles.modalHeader}>
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                More actions
              </Text>
              <Pressable
                onPress={() => setMoreOpen(false)}
                accessibilityRole="button"
                accessibilityLabel="Close"
                style={styles.modalCloseBtn}
              >
                <X size={18} color={colors.textMuted} strokeWidth={1.85} />
              </Pressable>
            </View>

            <OverflowItem
              testID="email-reader-more-reply-all"
              icon={<ReplyAll size={16} color={colors.textPrimary} strokeWidth={1.85} />}
              label="Reply all"
              onPress={() => {
                setMoreOpen(false);
                handleCompose('reply_all');
              }}
            />
            <OverflowItem
              testID="email-reader-more-forward"
              icon={<Forward size={16} color={colors.textPrimary} strokeWidth={1.85} />}
              label="Forward"
              onPress={() => {
                setMoreOpen(false);
                handleCompose('forward');
              }}
            />
            {primaryMessageId ? (
              <OverflowItem
                testID="email-reader-more-add-to-tasks"
                icon={<ListPlus size={16} color={colors.textPrimary} strokeWidth={1.85} />}
                label="Add to Tasks"
                onPress={() => {
                  setMoreOpen(false);
                  setAddToTasksOpen(true);
                }}
              />
            ) : null}
            {primaryMessageId ? (
              <OverflowItem
                testID="email-reader-more-add-to-calendar"
                icon={<CalendarPlus size={16} color={colors.textPrimary} strokeWidth={1.85} />}
                label="Add to calendar"
                onPress={() => void handleAddToCalendar()}
              />
            ) : null}
            <OverflowItem
              testID="email-reader-more-move"
              icon={<FolderInput size={16} color={colors.textPrimary} strokeWidth={1.85} />}
              label="Move to folder…"
              onPress={() => {
                setMoreOpen(false);
                setMoveOpen(true);
              }}
            />
            {overrideableViews.length > 0 && onApplyViewOverride ? (
              <OverflowItem
                testID="email-reader-more-views"
                icon={<Layers size={16} color={colors.textPrimary} strokeWidth={1.85} />}
                label="Mail Views…"
                onPress={() => {
                  setMoreOpen(false);
                  setViewsOpen(true);
                }}
              />
            ) : null}
            {primarySenderEmail ? (
              <OverflowItem
                testID="email-reader-more-vip"
                disabled={isOffline}
                icon={
                  <Crown
                    size={16}
                    color={primarySenderIsVip ? colors.statusWarn : colors.textPrimary}
                    strokeWidth={1.85}
                  />
                }
                label={primarySenderIsVip ? 'Remove from VIP' : 'Mark as VIP'}
                onPress={() => void handleTogglePrimaryVip()}
              />
            ) : null}
            <OverflowItem
              testID="email-reader-more-pin"
              icon={<Pin size={16} color={colors.textPrimary} strokeWidth={1.85} />}
              label={isPinned ? 'Unpin' : 'Pin'}
              onPress={() => {
                setMoreOpen(false);
                void runTriage(isPinned ? 'unpin' : 'pin');
              }}
            />
            <OverflowItem
              testID="email-reader-more-star"
              icon={<Star size={16} color={colors.textPrimary} strokeWidth={1.85} />}
              label={isFlagged ? 'Unstar' : 'Star'}
              onPress={() => {
                setMoreOpen(false);
                void runTriage(isFlagged ? 'unstar' : 'star');
              }}
            />
            <OverflowItem
              testID="email-reader-more-read"
              icon={
                isUnread ? (
                  <MailOpen size={16} color={colors.textPrimary} strokeWidth={1.85} />
                ) : (
                  <Mail size={16} color={colors.textPrimary} strokeWidth={1.85} />
                )
              }
              label={isUnread ? 'Mark read' : 'Mark unread'}
              onPress={() => {
                setMoreOpen(false);
                void runTriage(isUnread ? 'mark_read' : 'mark_unread');
              }}
            />
            <OverflowItem
              testID="email-reader-more-spam"
              icon={<ShieldAlert size={16} color={colors.textPrimary} strokeWidth={1.85} />}
              label={resolvedFolderRole === 'spam' ? 'Not spam' : 'Report spam'}
              onPress={() => {
                setMoreOpen(false);
                void runTriage(resolvedFolderRole === 'spam' ? 'not_spam' : 'spam');
              }}
            />
            <OverflowItem
              testID="email-reader-more-print"
              icon={<Printer size={16} color={colors.textPrimary} strokeWidth={1.85} />}
              label="Print"
              onPress={() => void handlePrint()}
            />
          </View>
        </View>
      </Modal>

      {/* Snooze preset modal */}
      <Modal
        visible={snoozeOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setSnoozeOpen(false)}
      >
        <View testID="email-reader-snooze-sheet" style={styles.modalRoot}>
          <Pressable
            onPress={() => setSnoozeOpen(false)}
            accessibilityRole="button"
            accessibilityLabel="Close snooze picker"
            style={[styles.modalBackdrop, { backgroundColor: colors.overlayScrim }]}
          />
          <View
            style={[
              styles.modalCard,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderHairline,
                borderRadius: radii.lg,
                padding: spacing.md,
              },
              shadowTokenToStyle(shadows.shadowOverlay),
            ]}
          >
            <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
              Snooze until
            </Text>
            {snoozePresets.map((preset) => (
              <Pressable
                key={preset.id}
                testID={`email-reader-snooze-${preset.id}`}
                onPress={() => {
                  setSnoozeOpen(false);
                  void runTriage('snooze', { wakeAt: preset.wakeAt });
                }}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.modalRow,
                  { borderRadius: radii.sm },
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <Text style={[typography.body, { color: colors.textPrimary }]}>
                  {preset.label}
                </Text>
              </Pressable>
            ))}
          </View>
        </View>
      </Modal>

      {/* Move to folder modal with Suggested & Recent folders */}
      <Modal
        visible={moveOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setMoveOpen(false)}
      >
        <View testID="email-reader-move-sheet" style={styles.modalRoot}>
          <Pressable
            onPress={() => setMoveOpen(false)}
            accessibilityRole="button"
            accessibilityLabel="Close move picker"
            style={[styles.modalBackdrop, { backgroundColor: colors.overlayScrim }]}
          />
          <View
            style={[
              styles.modalCard,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderHairline,
                borderRadius: radii.lg,
                padding: spacing.md,
              },
              shadowTokenToStyle(shadows.shadowOverlay),
            ]}
          >
            <View style={styles.modalHeader}>
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                Move to folder
              </Text>
              <Pressable
                testID="email-reader-move-close"
                onPress={() => setMoveOpen(false)}
                accessibilityRole="button"
                accessibilityLabel="Close"
                style={styles.modalCloseBtn}
              >
                <X size={18} color={colors.textMuted} strokeWidth={1.85} />
              </Pressable>
            </View>

            {suggestedFolderEntries.length > 0 ? (
              <View style={styles.folderGroup}>
                <Text style={[typography.caption, { color: colors.textMuted, fontWeight: '600' }]}>
                  Suggested
                </Text>
                {suggestedFolderEntries.map(({ folder }) => (
                  <Pressable
                    key={`sug:${folder.id}`}
                    testID={`email-reader-move-suggested-${folder.id}`}
                    onPress={() => {
                      setMoveOpen(false);
                      void runTriage('move', { destinationFolderId: folder.id });
                    }}
                    accessibilityRole="button"
                    style={({ pressed }) => [
                      styles.modalRow,
                      { borderRadius: radii.sm },
                      pressed && { backgroundColor: colors.bgHover },
                    ]}
                  >
                    <Text style={[typography.body, { color: colors.textPrimary }]}>
                      {folderDisplayLabel(folder)}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null}

            {recentFolderEntries.length > 0 ? (
              <View style={styles.folderGroup}>
                <Text style={[typography.caption, { color: colors.textMuted, fontWeight: '600' }]}>
                  Recent
                </Text>
                {recentFolderEntries.map((folder) => (
                  <Pressable
                    key={`rec:${folder.id}`}
                    testID={`email-reader-move-recent-${folder.id}`}
                    onPress={() => {
                      setMoveOpen(false);
                      void runTriage('move', { destinationFolderId: folder.id });
                    }}
                    accessibilityRole="button"
                    style={({ pressed }) => [
                      styles.modalRow,
                      { borderRadius: radii.sm },
                      pressed && { backgroundColor: colors.bgHover },
                    ]}
                  >
                    <Text style={[typography.body, { color: colors.textPrimary }]}>
                      {folderDisplayLabel(folder)}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null}

            <View style={styles.folderGroup}>
              <Text style={[typography.caption, { color: colors.textMuted, fontWeight: '600' }]}>
                All folders
              </Text>
              {accountFolders.map((folder) => (
                <Pressable
                  key={folder.id}
                  testID={`email-reader-move-folder-${folder.id}`}
                  onPress={() => {
                    setMoveOpen(false);
                    void runTriage('move', { destinationFolderId: folder.id });
                  }}
                  accessibilityRole="button"
                  style={({ pressed }) => [
                    styles.modalRow,
                    { borderRadius: radii.sm },
                    pressed && { backgroundColor: colors.bgHover },
                  ]}
                >
                  <Text style={[typography.body, { color: colors.textPrimary }]}>
                    {folderDisplayLabel(folder)}
                  </Text>
                </Pressable>
              ))}
            </View>
          </View>
        </View>
      </Modal>

      {/* Mail Views manual override modal (excludes VIP, which is sender-managed) */}
      <Modal
        visible={viewsOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setViewsOpen(false)}
      >
        <View testID="email-reader-views-sheet" style={styles.modalRoot}>
          <Pressable
            onPress={() => setViewsOpen(false)}
            accessibilityRole="button"
            accessibilityLabel="Close Mail Views"
            style={[styles.modalBackdrop, { backgroundColor: colors.overlayScrim }]}
          />
          <View
            style={[
              styles.modalCard,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderHairline,
                borderRadius: radii.lg,
                padding: spacing.md,
              },
              shadowTokenToStyle(shadows.shadowOverlay),
            ]}
          >
            <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
              Mail Views
            </Text>
            {overrideableViews.map((view) => (
              <View key={view.id} style={styles.viewRow}>
                <Text style={[typography.body, { color: colors.textPrimary, flex: 1 }]}>
                  {view.name}
                </Text>
                <Pressable
                  testID={`email-reader-view-add-${view.id}`}
                  onPress={() => {
                    setViewsOpen(false);
                    void onApplyViewOverride?.(view.id, 'manual_add', activeMessageIds);
                  }}
                  accessibilityRole="button"
                  style={[
                    styles.viewChip,
                    { borderColor: colors.borderHairline, borderRadius: radii.sm },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.accentText }]}>Add</Text>
                </Pressable>
                <Pressable
                  testID={`email-reader-view-remove-${view.id}`}
                  onPress={() => {
                    setViewsOpen(false);
                    void onApplyViewOverride?.(view.id, 'manual_remove', activeMessageIds);
                  }}
                  accessibilityRole="button"
                  style={[
                    styles.viewChip,
                    { borderColor: colors.borderHairline, borderRadius: radii.sm },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.textSecondary }]}>Remove</Text>
                </Pressable>
              </View>
            ))}
          </View>
        </View>
      </Modal>

      {/* Wave 2 "Add to Tasks" sheet (#1126) */}
      {primaryMessageId ? (
        <AddToTasksSheet
          visible={addToTasksOpen}
          target={{ kind: 'email', id: primaryMessageId, title: subject }}
          dateTimePrefs={dateTimePrefs}
          apiClient={apiClient}
          cacheStore={cacheStore}
          queueEngine={queueEngine}
          stagingStore={mobileRuntime?.wave2StagingStore ?? null}
          isOffline={isOffline}
          onClose={() => setAddToTasksOpen(false)}
        />
      ) : null}

      {/* Wave 2 "Add to calendar" Quick-Create & Full Editor sheets (#1126) */}
      <CalendarQuickCreateSheet
        visible={calendarQuickSeed !== null}
        initialSummary={calendarQuickSeed?.summary}
        initialAllDay={calendarQuickSeed?.allDay}
        initialDate={calendarQuickSeed?.date}
        initialEndDate={calendarQuickSeed?.endDate}
        initialStartTime={calendarQuickSeed?.startTime}
        initialEndTime={calendarQuickSeed?.endTime}
        initialLocation={calendarQuickSeed?.location}
        initialUrl={calendarQuickSeed?.url}
        initialLinkedEmail={calendarQuickSeed?.linkedEmail ?? null}
        defaultCalendarId={calendarDefaultId}
        calendars={effectiveCalendars}
        dateTimePrefs={dateTimePrefs}
        deviceTimeZone={calendarQuickSeed?.timezone}
        apiClient={apiClient}
        queueEngine={queueEngine}
        wave2StagingStore={mobileRuntime?.wave2StagingStore ?? null}
        isOffline={isOffline}
        onMoreOptions={(draft) => {
          setCalendarQuickSeed(null);
          setCalendarEditorDraft(draft);
        }}
        onSaved={({ queuedOffline }) => {
          setActionFeedback(
            queuedOffline
              ? 'Event saved offline — will sync when connected.'
              : 'Added to Calendar.',
          );
        }}
        onClose={() => setCalendarQuickSeed(null)}
      />

      <CalendarEventEditorSheet
        visible={calendarEditorDraft !== null}
        mode="create"
        initialDraft={calendarEditorDraft}
        calendars={effectiveCalendars}
        defaultCalendarId={calendarDefaultId}
        dateTimePrefs={dateTimePrefs}
        deviceTimeZone={calendarEditorDraft?.timezone}
        apiClient={apiClient}
        queueEngine={queueEngine}
        wave2StagingStore={mobileRuntime?.wave2StagingStore ?? null}
        isOffline={isOffline}
        onSaved={({ queuedOffline }) => {
          setActionFeedback(
            queuedOffline
              ? 'Event saved offline — will sync when connected.'
              : 'Added to Calendar.',
          );
        }}
        onClose={() => setCalendarEditorDraft(null)}
      />
    </View>
  );
}

function OverflowItem({
  testID,
  icon,
  label,
  disabled = false,
  onPress,
}: {
  readonly testID: string;
  readonly icon: React.ReactNode;
  readonly label: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;
  return (
    <Pressable
      testID={testID}
      disabled={disabled}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      style={({ pressed }) => [
        styles.modalRow,
        styles.overflowRow,
        { borderRadius: radii.sm, opacity: disabled ? 0.45 : 1 },
        pressed && !disabled && { backgroundColor: colors.bgHover },
      ]}
    >
      {icon}
      <Text style={[typography.body, { color: colors.textPrimary }]}>{label}</Text>
    </Pressable>
  );
}

export interface RegisterEmailOverlayDetailOptions {
  readonly apiClient?: OutpostApiClient | null;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly cacheStore?: CacheStore | null;
  readonly instanceUrl?: string | null;
  readonly isOffline?: boolean;
}

/**
 * Registers the unified `EmailThreadView` reader with `#1085`'s
 * `OverlayDetailHost` for both `'email-thread'` and `'email-message'` in-app links.
 */
export function registerEmailOverlayDetailRenderers(
  options: RegisterEmailOverlayDetailOptions = {},
): () => void {
  const unregisterThread = registerOverlayDetailRenderer(
    'email-thread',
    ({ target, onUpdateStatus, onClose }) => (
      <EmailThreadView
        mode="grouped"
        threadId={target.id}
        isOverlay
        registerPhoneBottomBar={false}
        apiClient={options.apiClient}
        queueEngine={options.queueEngine}
        cacheStore={options.cacheStore}
        instanceUrl={options.instanceUrl}
        isOffline={options.isOffline}
        onOverlayStatus={onUpdateStatus}
        onClose={onClose}
      />
    ),
  );

  const unregisterMessage = registerOverlayDetailRenderer(
    'email-message',
    ({ target, onUpdateStatus, onClose }) => (
      <EmailThreadView
        mode="flat"
        messageId={target.id}
        isOverlay
        registerPhoneBottomBar={false}
        apiClient={options.apiClient}
        queueEngine={options.queueEngine}
        cacheStore={options.cacheStore}
        instanceUrl={options.instanceUrl}
        isOffline={options.isOffline}
        onOverlayStatus={onUpdateStatus}
        onClose={onClose}
      />
    ),
  );

  return () => {
    unregisterThread();
    unregisterMessage();
  };
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingBottom: 24,
  },
  subjectHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 4,
  },
  countPill: {
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  linkedTasksWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginBottom: 4,
  },
  loadingWrap: {
    paddingVertical: 24,
    alignItems: 'center',
  },
  overlayFooterSpacer: {
    height: 16,
  },
  tabletToolbar: {
    minHeight: 46,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  toolbarGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  toolbarBtn: {
    minHeight: 34,
    minWidth: 34,
    paddingHorizontal: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  phoneBar: {
    borderTopWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    paddingTop: PHONE_BOTTOM_BAR_PADDING_TOP,
    gap: 2,
  },
  phoneSlot: {
    flex: 1,
    minHeight: PHONE_BOTTOM_BAR_SLOT_MIN_HEIGHT,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    paddingVertical: 4,
    paddingHorizontal: 2,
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
    maxWidth: 380,
    borderWidth: 1,
    gap: 4,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  modalCloseBtn: {
    minWidth: 36,
    minHeight: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 10,
    justifyContent: 'center',
  },
  overflowRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-start',
    gap: 10,
  },
  folderGroup: {
    gap: 2,
    marginTop: 6,
  },
  viewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 6,
  },
  viewChip: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
});
