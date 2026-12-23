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
} from 'lucide-react-native';
import React, { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { CapabilitySource } from '@/auth/capabilities';
import {
  CALENDARS_QUERY_KEY,
  fetchCalendars,
  type CalendarDateTimePreferences,
  type CalendarResource,
} from '@/calendar-primitives';
import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { useBottomChromeInset, useResponsiveLayout } from '@/layout';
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
import { AddToTasksSheet } from '@/screens/tasks/AddToTasksSheet';
import { LinkedTasksSection } from '@/screens/tasks/LinkedTasksSection';
import {
  prepareMailAddToCalendarSeed,
  type MailCalendarQuickSeed,
} from '@/screens/tasks/cross-app-helpers';
import type { CacheStore } from '@/storage';
import {
  ActionSheet,
  ConfirmSheet,
  SwipeDismissSheet,
  SwipeDismissSheetScrollView,
  showOfflineDeleteToast,
  showToast,
  showTrashToast,
  type ActionSheetAction,
} from '@/surfaces';
import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

import type { MailMarkReadDelay } from '../settings/mail-settings-service';
import { MessageReaderCard } from './MessageReaderCard';
import { PersonActionSheet } from './PersonActionSheet';
import {
  EMPTY_SENDER_PHOTOS,
  normalizeSenderPhotoRecord,
  buildSenderPhotoBatchKey,
  buildSnoozePresets,
  canOverrideMailView,
  executeMailTriageAction,
  fetchMailConversation,
  fetchMailMessageDetail,
  folderDisplayLabel,
  formatMailActionToastLabel,
  invalidateMailSenderPhotos,
  lookupSenderPhotosForTargets,
  MAIL_QUERY_KEYS,
  normalizeSenderEmail,
  resolveRowAvatar,
  undoKindForMailAction,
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
  type SenderPhotoRecord,
  type SenderPhotoTarget,
} from './mail-queries';

/** Tablet dwell delay before auto-marking an unread selection read when `mail_mark_read_delay === 'short_pause'`. */
export const SHORT_PAUSE_READ_DELAY_MS = 1500;

const LazyCalendarCreateEventSheet = React.lazy(async () => {
  try {
    const mod = await import('@/screens/calendar/CalendarCreateEventSheet');
    return { default: mod.CalendarCreateEventSheet };
  } catch {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('@/screens/calendar/CalendarCreateEventSheet') as typeof import('@/screens/calendar/CalendarCreateEventSheet');
    return { default: mod.CalendarCreateEventSheet };
  }
});

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function buildPrintableHtml(params: {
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
  readonly senderPhotos?: SenderPhotoRecord;
  readonly folderId?: string;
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
  readonly onOpenExternalUrl?: (url: string) => Promise<void> | void;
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
  folderId: explicitFolderId,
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
  onOpenExternalUrl,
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
  const bottomChromeInset = useBottomChromeInset();
  const { theme, colorScheme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, typography } = theme;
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

  // Fetch conversation in grouped mode (reads indexed cache.db offline so unvisited threads open instantaneously)
  const conversationQuery = useQuery<MailConversation | null>({
    queryKey: MAIL_QUERY_KEYS.conversation(targetThreadId),
    networkMode: 'always',
    refetchOnReconnect: true,
    enabled:
      mode === 'grouped' &&
      Boolean(targetThreadId) &&
      (Boolean(apiClient) || Boolean(cacheStore)),
    staleTime: 20_000,
    queryFn: async ({ signal }) => {
      if (!targetThreadId) {
        return null;
      }
      const result = await fetchMailConversation(apiClient, {
        threadId: targetThreadId,
        signal,
        cacheStore,
        isOffline,
        includeTrash: folderRole === 'trash' || folderRole === 'spam',
        onNotFound: () => {
          onOverlayStatus?.({
            status: 'deleted',
            message: 'This conversation is no longer available.',
          });
        },
      });
      if (!result && isOffline) {
        return queryClient.getQueryData<MailConversation | null>(
          MAIL_QUERY_KEYS.conversation(targetThreadId),
        ) ?? null;
      }
      return result;
    },
  });

  // Fetch single message in flat mode (reads indexed cache.db offline)
  const flatMessageQuery = useQuery<MailMessageDetail | null>({
    queryKey: MAIL_QUERY_KEYS.message(targetMessageId),
    networkMode: 'always',
    refetchOnReconnect: true,
    enabled:
      mode === 'flat' &&
      Boolean(targetMessageId) &&
      (Boolean(apiClient) || Boolean(cacheStore)),
    staleTime: 20_000,
    queryFn: async ({ signal }) => {
      if (!targetMessageId) {
        return null;
      }
      const result = await fetchMailMessageDetail(apiClient, {
        messageId: targetMessageId,
        signal,
        cacheStore,
        isOffline,
        onNotFound: () => {
          onOverlayStatus?.({
            status: 'deleted',
            message: 'This message is no longer available.',
          });
        },
      });
      if (!result && isOffline) {
        return queryClient.getQueryData<MailMessageDetail | null>(
          MAIL_QUERY_KEYS.message(targetMessageId),
        ) ?? null;
      }
      return result;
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
    explicitFolderId ??
    newestMessage?.folder_id ??
    flatMessageQuery.data?.folder_id ??
    item?.folderId ??
    '';
  const resolvedFolderRole = useMemo(() => {
    if (folderRole) {
      return folderRole;
    }
    return folders.find((f) => f.id === activeFolderId)?.role || undefined;
  }, [activeFolderId, folderRole, folders]);
  const deleteScopeFolderId = useMemo(() => {
    if (explicitFolderId) {
      return explicitFolderId;
    }
    if (resolvedFolderRole === 'trash' || resolvedFolderRole === 'spam') {
      const matchedFolder = folders.find(
        (f) =>
          f.role === resolvedFolderRole &&
          (!activeAccountId || f.account_id === activeAccountId),
      );
      if (matchedFolder) {
        return matchedFolder.id;
      }
      const hiddenRoleFolderIds = new Set(
        folders.filter((f) => f.role === 'trash' || f.role === 'spam').map((f) => f.id),
      );
      const hiddenMsgFolder = threadMessages.find(
        (m) => m.folder_id && hiddenRoleFolderIds.has(m.folder_id),
      )?.folder_id;
      if (hiddenMsgFolder) {
        return hiddenMsgFolder;
      }
    }
    return activeFolderId || undefined;
  }, [activeAccountId, activeFolderId, explicitFolderId, folders, resolvedFolderRole, threadMessages]);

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

  const ownCalendarEmails = useMemo(() => {
    const out: string[] = [];
    for (const acc of accounts) {
      if (acc.email) {
        out.push(acc.email);
      }
    }
    const profileEmail = mobileRuntime?.userProfile?.email;
    if (profileEmail) {
      out.push(profileEmail);
    }
    return out;
  }, [accounts, mobileRuntime?.userProfile?.email]);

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

  const threadSenderPhotosQuery = useQuery<SenderPhotoRecord>({
    queryKey: MAIL_QUERY_KEYS.senderPhotos(threadPhotoKey),
    enabled: Boolean(apiClient) && !isOffline && threadPhotoKey.length > 0,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
    queryFn: async ({ signal }) => {
      if (!apiClient) {
        return EMPTY_SENDER_PHOTOS;
      }
      return lookupSenderPhotosForTargets(apiClient, threadPhotoTargets, signal);
    },
  });

  const mergedSenderPhotos = useMemo<SenderPhotoRecord>(() => {
    // Older builds cached these lookups as a `Map`; read either shape safely.
    const fetched = normalizeSenderPhotoRecord(threadSenderPhotosQuery.data);
    const provided = normalizeSenderPhotoRecord(providedSenderPhotos);
    const hasProvided = Object.keys(provided).length > 0;
    const hasFetched = Object.keys(fetched).length > 0;
    if (!hasProvided) {
      return hasFetched ? fetched : EMPTY_SENDER_PHOTOS;
    }
    if (!hasFetched) {
      return provided;
    }
    return {
      ...provided,
      ...fetched,
    };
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

  const [permanentDeletePrompt, setPermanentDeletePrompt] = useState<{
    readonly messageIds: readonly string[];
    readonly conversationIds: readonly string[];
    readonly folderId?: string;
    readonly extra?: {
      readonly destinationFolderId?: string;
      readonly wakeAt?: string;
      readonly suppressToast?: boolean;
    };
  } | null>(null);
  const [permanentDeleteBusy, setPermanentDeleteBusy] = useState(false);
  const manualUnreadScopeRef = useRef<string | null>(null);
  const autoMarkedScopeRef = useRef<string | null>(null);
  const liveConnectionRef = useRef<{
    readonly apiClient: OutpostApiClient | null;
    readonly isOffline: boolean;
  }>({ apiClient, isOffline });
  useLayoutEffect(() => {
    liveConnectionRef.current = { apiClient, isOffline };
  }, [apiClient, isOffline]);
  const getLiveConnection = useCallback(() => liveConnectionRef.current, []);

  // Triage execution helper (delegates to parent `onTriageAction` if provided, else executes directly)
  const runTriage = useCallback(
    async (
      actionKind: MailTriageActionKind,
      extra?: {
        readonly destinationFolderId?: string;
        readonly wakeAt?: string;
        readonly suppressToast?: boolean;
        readonly skipDeleteConfirm?: boolean;
        readonly snapshotMessageIds?: readonly string[];
        readonly snapshotConversationIds?: readonly string[];
        readonly snapshotFolderId?: string;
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
      if (
        actionKind === 'delete' &&
        !extra?.skipDeleteConfirm &&
        !isOffline &&
        apiClient
      ) {
        const useConversationDelete =
          mode === 'grouped' && Boolean(targetThreadId) && Boolean(deleteScopeFolderId);
        setPermanentDeletePrompt({
          messageIds: useConversationDelete ? [] : [...activeMessageIds],
          conversationIds: useConversationDelete ? [targetThreadId] : [],
          folderId: useConversationDelete ? deleteScopeFolderId : undefined,
          extra,
        });
        return;
      }
      const messageIdsSnapshot = extra?.snapshotMessageIds
        ? [...extra.snapshotMessageIds]
        : [...activeMessageIds];
      const conversationIdsSnapshot = extra?.snapshotConversationIds
        ? [...extra.snapshotConversationIds]
        : [];
      const res = await executeMailTriageAction({
        actionKind,
        messageIds: messageIdsSnapshot,
        ...(conversationIdsSnapshot.length > 0
          ? {
              conversationIds: conversationIdsSnapshot,
              folderId: extra?.snapshotFolderId,
            }
          : {}),
        destinationFolderId: extra?.destinationFolderId,
        wakeAt: extra?.wakeAt,
        displayLabel: subject,
        isOffline,
        queueEngine,
        apiClient,
      });
      if (res.status === 'error' || res.status === 'offline_blocked') {
        showToast({ message: res.message, tone: 'error' });
        return;
      }

      const removingActions = new Set<MailTriageActionKind>([
        'archive',
        'trash',
        'delete',
        'spam',
        'not_spam',
        'move_to_inbox',
        'move',
        'snooze',
      ]);
      if (removingActions.has(actionKind)) {
        onClose?.();
      }

      const undoKind = undoKindForMailAction(actionKind);
      const runLiveRestore = async () => {
        if (!undoKind) {
          return;
        }
        const { apiClient: liveClient, isOffline: liveOffline } = getLiveConnection();
        if (!liveClient || liveOffline) {
          showToast({
            message: 'Connect to undo — this change is already syncing.',
            tone: 'error',
          });
          return;
        }
        const undoRes = await executeMailTriageAction({
          actionKind: undoKind,
          messageIds: messageIdsSnapshot,
          displayLabel: subject,
          isOffline: false,
          queueEngine: null,
          apiClient: liveClient,
        });
        if (undoRes.status === 'error' || undoRes.status === 'offline_blocked') {
          showToast({ message: undoRes.message, tone: 'error' });
          return;
        }
        void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
      };

      if (!extra?.suppressToast) {
        const singularLabel = mode === 'grouped' ? 'conversation' : 'message';
        const toastId = `mail-reader-${actionKind}-${messageIdsSnapshot.join(',')}`;
        if (actionKind === 'trash') {
          if (isOffline && res.status === 'queued' && queueEngine) {
            showOfflineDeleteToast({
              id: toastId,
              title: subject,
              singularLabel,
              queueEngine,
              mutationIds: res.record.id,
              onCancelled: () => {
                void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
              },
              onNeedsServerRestore: async () => {
                await runLiveRestore();
              },
              onUndoError: () => {
                showToast({ message: 'Could not undo.', tone: 'error' });
              },
            });
          } else {
            showTrashToast({
              id: toastId,
              title: subject,
              singularLabel,
              onUndo: async () => {
                if (res.status === 'queued' && queueEngine) {
                  const cancelRes = await queueEngine.cancelItem(res.record.id);
                  if (cancelRes.status === 'cancelled') {
                    void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
                    return;
                  }
                }
                await runLiveRestore();
              },
            });
          }
        } else if (res.status === 'queued' && isOffline && queueEngine) {
          showToast({
            id: toastId,
            message: `${formatMailActionToastLabel(actionKind, 1)} · Offline`,
            action: {
              label: 'Undo',
              undo: true,
              run: async () => {
                const cancelRes = await queueEngine.cancelItem(res.record.id);
                if (cancelRes.status === 'cancelled') {
                  void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
                  return;
                }
                if (cancelRes.status === 'error') {
                  showToast({ message: 'Could not undo.', tone: 'error' });
                  return;
                }
                await runLiveRestore();
              },
            },
          });
        } else {
          showToast({
            id: toastId,
            message: formatMailActionToastLabel(actionKind, 1),
            action: undoKind
              ? {
                  label: 'Undo',
                  undo: true,
                  run: async () => {
                    if (res.status === 'queued' && queueEngine) {
                      const cancelRes = await queueEngine.cancelItem(res.record.id);
                      if (cancelRes.status === 'cancelled') {
                        void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
                        return;
                      }
                    }
                    await runLiveRestore();
                  },
                }
              : undefined,
          });
        }
      }
      void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.root });
    },
    [
      activeMessageIds,
      apiClient,
      deleteScopeFolderId,
      getLiveConnection,
      isOffline,
      mode,
      onClose,
      onTriageAction,
      queryClient,
      queueEngine,
      selectionScopeKey,
      subject,
      targetThreadId,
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
    const seed = await prepareMailAddToCalendarSeed({
      apiClient,
      isOffline,
      messageId: primaryMessageId,
      subject,
      senderName: primarySender?.name,
      senderAddress: primarySender?.address,
      timezone: dateTimePrefs?.timezone,
    });
    setCalendarQuickSeed(seed);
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
      showToast({ message: 'Could not start printing.', tone: 'error' });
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
      if (primarySenderIsVip) {
        if (!primarySenderVipId) {
          showToast({
            message: 'Could not find VIP entry to remove.',
            tone: 'error',
          });
          void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.vips });
          return;
        }
        const res = await apiClient.DELETE('/api/v1/mail/vips/{id}', {
          params: { path: { id: primarySenderVipId } },
        });
        if (!res.response?.ok) {
          showToast({ message: 'Could not update Mail VIP.', tone: 'error' });
          return;
        }
        showToast({ message: 'Removed from Mail VIP.' });
      } else {
        const res = await apiClient.POST('/api/v1/mail/vips', {
          body: { email_address: normalizeSenderEmail(primarySenderEmail) },
        });
        if (!res.response?.ok) {
          showToast({ message: 'Could not update Mail VIP.', tone: 'error' });
          return;
        }
        showToast({ message: 'Marked as Mail VIP.' });
      }
      void queryClient.invalidateQueries({ queryKey: MAIL_QUERY_KEYS.vips });
    } catch {
      showToast({ message: 'Could not update Mail VIP.', tone: 'error' });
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
      ? { kind: 'delete', label: 'Delete permanently', onlineOnly: true }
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
  // Styled to match BottomTabBar's calm neutral palette with safe-area clearance.
  // When rendered inline inside an enclosing host that already consumes `insets.bottom`
  // (e.g. `OverlayDetailHost`), omit `insets.bottom` so bottom padding is never doubled.
  const renderPhoneThumbBar = useCallback(
    (bottomSafeArea: number) => {
      const deleteDisabled = primaryTrashAction.onlineOnly && isOffline;
      return (
        <View
          testID="email-reader-phone-bar"
          style={[
            styles.phoneBar,
            {
              backgroundColor: colors.bgRail,
              borderTopColor: colors.borderHairline,
              paddingBottom: computePhoneBottomBarPaddingBottom(bottomSafeArea),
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
              {primaryTrashAction.kind === 'delete' ? 'Delete permanently' : 'Trash'}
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
    },
    [
      colors.bgHover,
      colors.bgRail,
      colors.borderHairline,
      colors.textSecondary,
      handleCompose,
      isOffline,
      primaryArchiveAction.kind,
      primaryArchiveAction.label,
      primaryTrashAction.kind,
      primaryTrashAction.label,
      primaryTrashAction.onlineOnly,
      radii.sm,
      runTriage,
      typography.caption,
    ],
  );

  const shellPhoneThumbBar = useMemo(
    () => (isPhone && registerPhoneBottomBar ? renderPhoneThumbBar(insets.bottom) : null),
    [insets.bottom, isPhone, registerPhoneBottomBar, renderPhoneThumbBar],
  );

  const inAppShell = useShellPhoneBottomBar('email', shellPhoneThumbBar);
  const showInlinePhoneBar = isPhone && (!registerPhoneBottomBar || !inAppShell);
  const inlineBottomSafeArea = bottomChromeInset.consumesBottomSafeArea ? 0 : insets.bottom;
  const inlinePhoneThumbBar = useMemo(
    () => (showInlinePhoneBar ? renderPhoneThumbBar(inlineBottomSafeArea) : null),
    [inlineBottomSafeArea, renderPhoneThumbBar, showInlinePhoneBar],
  );

  // Tablet top reading-pane adaptive action toolbar
  const tabletToolbar = !isPhone ? (
    <View
      testID="email-reader-tablet-toolbar"
      style={[
        styles.tabletToolbar,
        {
          backgroundColor: colors.bgCanvas,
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

  const moreSheetActions: readonly ActionSheetAction[] = [
    {
      id: 'reply-all',
      label: 'Reply all',
      icon: ReplyAll,
      testID: 'email-reader-more-reply-all',
      onPress: () => handleCompose('reply_all'),
    },
    {
      id: 'forward',
      label: 'Forward',
      icon: Forward,
      testID: 'email-reader-more-forward',
      onPress: () => handleCompose('forward'),
    },
    ...(primaryMessageId
      ? [
          {
            id: 'add-to-tasks',
            label: 'Add to Tasks',
            icon: ListPlus,
            testID: 'email-reader-more-add-to-tasks',
            onPress: () => setAddToTasksOpen(true),
          },
          {
            id: 'add-to-calendar',
            label: 'Add to calendar',
            icon: CalendarPlus,
            testID: 'email-reader-more-add-to-calendar',
            onPress: () => void handleAddToCalendar(),
          },
        ]
      : []),
    {
      id: 'move',
      label: 'Move to folder…',
      icon: FolderInput,
      testID: 'email-reader-more-move',
      onPress: () => setMoveOpen(true),
    },
    ...(overrideableViews.length > 0 && onApplyViewOverride
      ? [
          {
            id: 'views',
            label: 'Mail Views…',
            icon: Layers,
            testID: 'email-reader-more-views',
            onPress: () => setViewsOpen(true),
          },
        ]
      : []),
    ...(primarySenderEmail
      ? [
          {
            id: 'vip',
            label: primarySenderIsVip ? 'Remove from VIP' : 'Mark as VIP',
            disabled: isOffline,
            detail: isOffline ? 'Needs connection' : undefined,
            renderIcon: ({ size }: { readonly size: number }) => (
              <Crown
                size={size}
                color={primarySenderIsVip ? colors.statusWarn : colors.textSecondary}
                strokeWidth={1.85}
              />
            ),
            testID: 'email-reader-more-vip',
            onPress: () => void handleTogglePrimaryVip(),
          },
        ]
      : []),
    {
      id: 'pin',
      label: isPinned ? 'Unpin' : 'Pin',
      icon: Pin,
      testID: 'email-reader-more-pin',
      onPress: () => void runTriage(isPinned ? 'unpin' : 'pin'),
    },
    {
      id: 'star',
      label: isFlagged ? 'Unstar' : 'Star',
      icon: Star,
      testID: 'email-reader-more-star',
      onPress: () => void runTriage(isFlagged ? 'unstar' : 'star'),
    },
    {
      id: 'read',
      label: isUnread ? 'Mark read' : 'Mark unread',
      icon: isUnread ? MailOpen : Mail,
      testID: 'email-reader-more-read',
      onPress: () => void runTriage(isUnread ? 'mark_read' : 'mark_unread'),
    },
    {
      id: 'spam',
      label: resolvedFolderRole === 'spam' ? 'Not spam' : 'Report spam',
      icon: ShieldAlert,
      testID: 'email-reader-more-spam',
      onPress: () => void runTriage(resolvedFolderRole === 'spam' ? 'not_spam' : 'spam'),
    },
    {
      id: 'print',
      label: 'Print',
      icon: Printer,
      testID: 'email-reader-more-print',
      onPress: () => void handlePrint(),
    },
  ];

  const snoozeSheetActions: readonly ActionSheetAction[] = snoozePresets.map((preset) => ({
    id: preset.id,
    label: preset.label,
    detail: preset.subtitle,
    icon: Clock,
    testID: `email-reader-snooze-${preset.id}`,
    onPress: () => void runTriage('snooze', { wakeAt: preset.wakeAt }),
  }));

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

        {/* Wave 2 interactive inline-checkbox Linked Tasks (#1126) */}
        {activeMessageIds.length > 0 ? (
          <LinkedTasksSection
            testID="email-reader-linked-tasks"
            kind="email"
            targetIds={activeMessageIds}
            primaryTargetId={primaryMessageId}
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
                onOpenExternalUrl={onOpenExternalUrl}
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

      {inlinePhoneThumbBar}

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
        getAccessToken={getAccessToken}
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
      <ActionSheet
        visible={moreOpen}
        title="More actions"
        actions={moreSheetActions}
        onDismiss={() => setMoreOpen(false)}
        backdropAccessibilityLabel="Close more actions"
        tabletMaxWidth={400}
        testID="email-reader-more-sheet"
      />

      {/* Snooze preset sheet */}
      <ActionSheet
        visible={snoozeOpen}
        title="Snooze until"
        actions={snoozeSheetActions}
        onDismiss={() => setSnoozeOpen(false)}
        backdropAccessibilityLabel="Close snooze picker"
        tabletMaxWidth={380}
        testID="email-reader-snooze-sheet"
      />

      {/* Move to folder sheet with Suggested & Recent folders */}
      <SwipeDismissSheet
        visible={moveOpen}
        onDismiss={() => setMoveOpen(false)}
        testID="email-reader-move-sheet"
        backdropAccessibilityLabel="Close move picker"
        tabletMaxWidth={400}
      >
        <View style={[styles.modalHeader, { paddingHorizontal: spacing.md, paddingTop: spacing.xs }]}>
          <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
            Move to folder
          </Text>
        </View>
        <SwipeDismissSheetScrollView
          contentContainerStyle={[styles.sheetList, { paddingHorizontal: spacing.md }]}
        >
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
        </SwipeDismissSheetScrollView>
      </SwipeDismissSheet>

      {/* Mail Views manual override sheet (excludes VIP, which is sender-managed) */}
      <SwipeDismissSheet
        visible={viewsOpen}
        onDismiss={() => setViewsOpen(false)}
        testID="email-reader-views-sheet"
        backdropAccessibilityLabel="Close Mail Views"
        tabletMaxWidth={400}
      >
        <Text
          style={[
            typography.bodyMedium,
            { color: colors.textPrimary, marginBottom: 4, paddingHorizontal: spacing.md, paddingTop: spacing.xs },
          ]}
        >
          Mail Views
        </Text>
        <SwipeDismissSheetScrollView
          contentContainerStyle={[styles.sheetList, { paddingHorizontal: spacing.md }]}
        >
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
        </SwipeDismissSheetScrollView>
      </SwipeDismissSheet>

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

      {/* Unified multi-detent Calendar Quick-Create <-> Full Editor sheet (shared with Calendar) */}
      {calendarQuickSeed !== null ? (
        <Suspense fallback={null}>
          <LazyCalendarCreateEventSheet
            visible
            initialSummary={calendarQuickSeed.summary}
            initialAllDay={calendarQuickSeed.allDay}
            initialDate={calendarQuickSeed.date}
            initialEndDate={calendarQuickSeed.endDate}
            initialStartTime={calendarQuickSeed.startTime}
            initialEndTime={calendarQuickSeed.endTime}
            initialLocation={calendarQuickSeed.location}
            initialUrl={calendarQuickSeed.url}
            initialLinkedEmail={calendarQuickSeed.linkedEmail ?? null}
            defaultCalendarId={calendarDefaultId}
            calendars={effectiveCalendars}
            dateTimePrefs={dateTimePrefs}
            deviceTimeZone={calendarQuickSeed.timezone}
            apiClient={apiClient}
            cacheStore={cacheStore}
            instanceUrl={instanceUrl}
            queueEngine={queueEngine}
            wave2StagingStore={mobileRuntime?.wave2StagingStore ?? null}
            isOffline={isOffline}
            ownEmails={ownCalendarEmails}
            onSaved={({ queuedOffline }) => {
              showToast({
                message: queuedOffline
                  ? 'Event saved offline — will sync when connected.'
                  : 'Added to Calendar.',
              });
            }}
            onClose={() => setCalendarQuickSeed(null)}
          />
        </Suspense>
      ) : null}

      <ConfirmSheet
        visible={permanentDeletePrompt !== null}
        destructive
        title={
          mode === 'grouped'
            ? 'Delete conversation permanently?'
            : 'Delete message permanently?'
        }
        message={
          mode === 'grouped'
            ? 'This conversation will be permanently deleted. This cannot be undone.'
            : 'This message will be permanently deleted. This cannot be undone.'
        }
        confirmLabel="Delete permanently"
        cancelLabel="Cancel"
        busy={permanentDeleteBusy}
        confirmDisabled={isOffline}
        onConfirm={async () => {
          if (!permanentDeletePrompt) {
            return;
          }
          const prompt = permanentDeletePrompt;
          setPermanentDeleteBusy(true);
          try {
            await runTriage('delete', {
              ...prompt.extra,
              skipDeleteConfirm: true,
              snapshotMessageIds: prompt.messageIds,
              snapshotConversationIds: prompt.conversationIds,
              snapshotFolderId: prompt.folderId,
            });
          } catch (err) {
            showToast({
              message:
                err instanceof Error && err.message.trim()
                  ? err.message.trim()
                  : 'Could not delete permanently.',
              tone: 'error',
            });
          } finally {
            setPermanentDeleteBusy(false);
            setPermanentDeletePrompt(null);
          }
        }}
        onDismiss={() => {
          if (permanentDeleteBusy) {
            return;
          }
          setPermanentDeletePrompt(null);
        }}
        testID="email-reader-permanent-delete-confirm"
        sheetTestID="email-reader-permanent-delete-confirm-dialog"
        backdropAccessibilityLabel="Close permanent delete confirmation"
        tabletMaxWidth={380}
      />
    </View>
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
  sheetList: {
    gap: 4,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 4,
  },
  modalRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 10,
    justifyContent: 'center',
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
