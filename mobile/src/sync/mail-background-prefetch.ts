import { recordQuerySeq, type OutpostApiClient } from '@outpost/api-client';
import type { InfiniteData, QueryClient, QueryKey } from '@tanstack/react-query';

import type { AppTooOldDetails } from '../core/contracts';
import { parseAppTooOldResponse } from '../core/http';
import {
  fetchAndPrepareMailHtml,
  prepareMailHtmlDocument,
  type MailMessageHtmlResource,
  type PreparedMailHtml,
} from '../mail/html-pipeline';
import { resolvePushTargetFields } from '../navigation/link-router';
import {
  MAIL_QUERY_KEYS,
  fetchMailListPage,
  hydrateMailListIntoSearchIndex,
  type MailAccountResource,
  type MailConversation,
  type MailConversationSummary,
  type MailFolderResource,
  type MailListPageResult,
  type MailListSort,
  type MailMessageDetail,
} from '../screens/email/mail-queries';
import {
  containsRemoteImageProxyUrl,
  createDiskFullGuard,
  deleteCachedMailConversations,
  deleteCachedMailMessages,
  deleteCachedMailMessagesByThread,
  getCachedMailConversation,
  getCachedMailMessage,
  isSafeBlockedMailHtmlDocument,
  pruneCachedMailBefore,
  reconcileCachedMailFolderLinks,
  saveCachedMailSafeHtml,
  upsertCachedMailConversations,
  upsertCachedMailMessages,
  type CachedSafeMailHtmlDocument,
  type DiskFullGuard,
  type MailCachedConversationInput,
  type MailCachedConversationRecord,
  type MailCachedMessageInput,
} from '../storage/bulk-cache';
import type { CacheStore } from '../storage/cache-db';

const DAY_MS = 24 * 60 * 60 * 1000;
const ME_PREFERENCES_QUERY_KEY = ['me', 'preferences'] as const;
const DEFAULT_INBOX_KEY = 'unified:all_inboxes';

/** Default server Local-Copy Window when an account omits `local_copy_window` (`90d`). */
export const DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS = 90;
/** Hard 1-year mobile prefetch ceiling even when an account's server window is `"all"`. */
export const MOBILE_MAIL_PREFETCH_MAX_DAYS = 365;
/** Page size for folder backfill pagination (no artificial total count or byte cap). */
export const MAIL_PREFETCH_PAGE_SIZE = 50;
/**
 * Daytime `BGAppRefreshTask` (~30s) pacing limits for hydrating newest thread/message
 * details & safe HTML. Not an account cap: `BGProcessingTask` / `PeriodicWorkRequest`
 * (`budget: 'full'`) backfills the entire Local-Copy Window (up to 1 year) over time.
 */
export const SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT = 15;
export const SHORT_BUDGET_NEWEST_MESSAGE_LIMIT = 25;

export type MailPrefetchBudget = 'short' | 'full';

const FOLDER_PRIORITY_ORDER: readonly string[] = [
  'inbox',
  'sent',
  'drafts',
  'snoozed',
  'archive',
];

const LOW_PRIORITY_ROLES: ReadonlySet<string> = new Set(['trash', 'spam']);

interface FolderBackfillState {
  readonly resumeCursor: string | null;
  readonly completedWindowDays: number | null;
  readonly updatedAt: string;
}

function folderBackfillStateKey(folderId: string): string {
  return `mail:prefetch:folder:${folderId.trim()}`;
}

/**
 * Resolves the mobile Mail prefetch window (in days) for an account's server
 * `local_copy_window` (`30d`, `90d`, `1y`, `all`), defaulting to `90d` and
 * strictly capping `"all"` accounts at 1 year (`365` days) on the phone.
 */
export function resolveMobileMailPrefetchWindowDays(
  localCopyWindow?: string | null,
): number {
  const normalized = (localCopyWindow ?? '').trim().toLowerCase();
  switch (normalized) {
    case '30d':
      return 30;
    case '90d':
      return 90;
    case '1y':
    case 'all':
      return MOBILE_MAIL_PREFETCH_MAX_DAYS;
    default:
      return DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS;
  }
}

/**
 * Returns the inclusive oldest epoch-ms timestamp that mobile Mail prefetch
 * caches for an account at `nowMs`. Older mail loads on demand when scrolled or opened.
 */
export function resolveMobileMailPrefetchCutoffMs(
  localCopyWindow: string | null | undefined,
  nowMs: number,
): number {
  const days = resolveMobileMailPrefetchWindowDays(localCopyWindow);
  return Math.max(0, Math.floor(nowMs) - days * DAY_MS);
}

function parseTimestampMs(raw: string | null | undefined): number {
  if (!raw) {
    return 0;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function folderPriorityRank(folder: MailFolderResource): number {
  const role = (folder.role ?? '').trim().toLowerCase();
  const idx = FOLDER_PRIORITY_ORDER.indexOf(role);
  if (idx >= 0) {
    return idx;
  }
  if (LOW_PRIORITY_ROLES.has(role)) {
    return role === 'trash' ? 100 : 101;
  }
  return 50;
}

function sortFoldersForBackfill(folders: readonly MailFolderResource[]): MailFolderResource[] {
  return folders
    .filter((folder) => folder.selectable)
    .slice()
    .sort((a, b) => {
      const rankDiff = folderPriorityRank(a) - folderPriorityRank(b);
      if (rankDiff !== 0) {
        return rankDiff;
      }
      return a.display_name.localeCompare(b.display_name, undefined, { sensitivity: 'base' });
    });
}

function resolveGroupingPreference(
  queryClient: QueryClient | undefined,
  explicit: boolean | undefined,
): boolean {
  if (explicit !== undefined) {
    return explicit;
  }
  const prefs = queryClient?.getQueryData<{ readonly mail_conversation_grouping?: boolean }>(
    ME_PREFERENCES_QUERY_KEY,
  );
  if (prefs && typeof prefs.mail_conversation_grouping === 'boolean') {
    return prefs.mail_conversation_grouping;
  }
  return true;
}

function conversationToCacheInput(
  conv: MailConversationSummary,
  folderId: string,
  mergeFolderIds: boolean,
): MailCachedConversationInput {
  const latestMs = parseTimestampMs(conv.latest_at);
  const sortMs = parseTimestampMs(conv.sort_at);
  const effectiveLatestAtMs = Math.max(latestMs, sortMs);
  const latestAt =
    sortMs > latestMs && conv.sort_at ? conv.sort_at : conv.latest_at || conv.sort_at || '';
  return {
    threadId: conv.id,
    accountId: conv.account_id,
    primaryFolderId: folderId || undefined,
    folderIds: folderId ? [folderId] : undefined,
    mergeFolderIds,
    subject: conv.subject || '',
    latestAt,
    latestAtMs: effectiveLatestAtMs,
    isRead: conv.is_read,
    isFlagged: conv.is_flagged,
    summary: conv,
  };
}

function isConversationCacheUpToDate(
  cached: MailCachedConversationRecord<MailConversationSummary, MailConversation> | null,
  summary: MailConversationSummary,
): boolean {
  if (!cached || !cached.detail) {
    return false;
  }
  const detailMsgs = cached.detail.messages ?? [];
  if (
    summary.latest_message_id &&
    !detailMsgs.some((m) => m.id === summary.latest_message_id)
  ) {
    return false;
  }
  if (
    typeof summary.message_count === 'number' &&
    summary.message_count > detailMsgs.length
  ) {
    return false;
  }
  const incomingLatestMs = parseTimestampMs(summary.latest_at || summary.sort_at);
  if (incomingLatestMs > 0 && incomingLatestMs > cached.latestAtMs) {
    return false;
  }
  if (
    summary.latest_message_id &&
    cached.summary?.latest_message_id &&
    summary.latest_message_id !== cached.summary.latest_message_id
  ) {
    return false;
  }
  return true;
}

export interface RunMailBackgroundPrefetchOptions {
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  readonly queryClient?: QueryClient;
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: () =>
    | Promise<string | null | undefined>
    | string
    | null
    | undefined;
  readonly fetchImpl?: typeof fetch;
  readonly protocolRevision?: number;
  readonly budget?: MailPrefetchBudget;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly isGrouped?: boolean;
  /** Optional targeted thread IDs to refresh immediately (e.g. from foreground delta catch-up). */
  readonly targetThreadIds?: readonly string[];
  /** Optional targeted message IDs to refresh immediately (e.g. from foreground delta catch-up). */
  readonly targetMessageIds?: readonly string[];
  /** Persists updated compact launch query keys (e.g. headless `query_snapshots`). */
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
}

export interface MailBackgroundPrefetchResult {
  readonly budget: MailPrefetchBudget;
  readonly accountsProcessed: number;
  readonly foldersScanned: number;
  readonly conversationsCached: number;
  readonly messagesCached: number;
  readonly safeHtmlCached: number;
  readonly skippedUnsafeHtmlCount: number;
  readonly prunedConversations: number;
  readonly prunedMessages: number;
  readonly stoppedOnDiskFull: boolean;
  readonly aborted: boolean;
  readonly failedSteps: readonly string[];
}

interface FolderScanEntry {
  readonly account: MailAccountResource;
  readonly folder: MailFolderResource;
  readonly windowDays: number;
  readonly cutoffMs: number;
}

/**
 * Background and quiet inactive-tab Mail prefetch (Spec #1276, #1322, ADR-0034, ADR-0036).
 *
 * Strictly silent (never posts local notifications), respects each account's server
 * `Local-Copy Window` (default `90d`) capped at 1 year max on mobile even for `"all"`
 * accounts with no artificial byte/message-count ceiling, never downloads attachments,
 * stores only strictly blocked (`load_remote=false`) safe HTML (never persisting signed
 * remote-image proxy URLs), and halts cleanly on disk-full errors without throwing.
 */
export async function runMailBackgroundPrefetch(
  options: RunMailBackgroundPrefetchOptions,
): Promise<MailBackgroundPrefetchResult> {
  const {
    apiClient,
    cacheStore,
    queryClient,
    instanceUrl,
    getAccessToken,
    fetchImpl,
    protocolRevision,
    signal,
    onPersistQueryKey,
  } = options;
  const budget: MailPrefetchBudget = options.budget ?? 'full';
  const nowMs = (options.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const diskFullGuard: DiskFullGuard = options.diskFullGuard ?? createDiskFullGuard();
  const failedSteps: string[] = [];

  let accountsProcessed = 0;
  let foldersScanned = 0;
  let conversationsCached = 0;
  let messagesCached = 0;
  let safeHtmlCached = 0;
  let skippedUnsafeHtmlCount = 0;
  let prunedConversations = 0;
  let prunedMessages = 0;

  const shouldStop = (): boolean => Boolean(signal?.aborted) || diskFullGuard.isDiskFull();

  const makeResult = (): MailBackgroundPrefetchResult => ({
    budget,
    accountsProcessed,
    foldersScanned,
    conversationsCached,
    messagesCached,
    safeHtmlCached,
    skippedUnsafeHtmlCount,
    prunedConversations,
    prunedMessages,
    stoppedOnDiskFull: diskFullGuard.isDiskFull(),
    aborted: Boolean(signal?.aborted),
    failedSteps,
  });

  const setAndPersistQuery = async (queryKey: QueryKey, data: unknown): Promise<void> => {
    if (!queryClient || shouldStop()) {
      return;
    }
    queryClient.setQueryData(queryKey, data);
    if (onPersistQueryKey) {
      await diskFullGuard.run(() => onPersistQueryKey(queryKey));
    }
  };

  const readFolderState = async (folderId: string): Promise<FolderBackfillState | null> => {
    try {
      const raw = await cacheStore.getValue<FolderBackfillState>(folderBackfillStateKey(folderId));
      if (!raw || typeof raw !== 'object') {
        return null;
      }
      return {
        resumeCursor:
          typeof raw.resumeCursor === 'string' && raw.resumeCursor ? raw.resumeCursor : null,
        completedWindowDays:
          typeof raw.completedWindowDays === 'number' && Number.isFinite(raw.completedWindowDays)
            ? raw.completedWindowDays
            : null,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
      };
    } catch {
      return null;
    }
  };

  const writeFolderState = async (folderId: string, state: FolderBackfillState): Promise<void> => {
    if (shouldStop()) {
      return;
    }
    await diskFullGuard.run(() =>
      cacheStore.setValue(folderBackfillStateKey(folderId), state, nowIso),
    );
  };

  const fetchSafeBlockedHtmlForMessage = async (
    messageId: string,
  ): Promise<{ readonly doc: PreparedMailHtml | null; readonly transientError: boolean }> => {
    if (shouldStop()) {
      return { doc: null, transientError: false };
    }
    const resolvedInstanceUrl = instanceUrl?.trim() || 'https://outpost.local';
    let prepared: PreparedMailHtml | null = null;

    if (instanceUrl && getAccessToken) {
      const token = await Promise.resolve(getAccessToken()).catch(() => null);
      if (token && !shouldStop()) {
        try {
          prepared = await fetchAndPrepareMailHtml({
            instanceUrl,
            messageId,
            accessToken: token,
            loadRemote: false,
            protocolRevision,
            signal,
            fetchImpl,
          });
        } catch {
          if (signal?.aborted) {
            return { doc: null, transientError: false };
          }
          prepared = null;
        }
      }
    }

    if (!prepared && !shouldStop()) {
      const res = await apiClient.GET('/api/v1/mail/messages/{id}/html', {
        params: {
          path: { id: messageId },
          query: { load_remote: false },
        },
        signal,
      });
      if (shouldStop()) {
        return { doc: null, transientError: false };
      }
      if (!res.response.ok || !res.data) {
        // 404 means the message has no HTML part (not an error); 5xx/other is transient.
        return { doc: null, transientError: res.response.status !== 404 };
      }
      const rawDoc = res.data as unknown as MailMessageHtmlResource;
      prepared = prepareMailHtmlDocument(
        {
          ...rawDoc,
          inline_images: rawDoc.inline_images ?? [],
        },
        { instanceUrl: resolvedInstanceUrl },
      );
    }

    if (!prepared) {
      return { doc: null, transientError: false };
    }

    // ADR-0034 hard invariant: NEVER persist remote-loaded HTML or signed proxy URLs
    // (including when a server's allowed-sender list returned remote_images_loaded: true).
    if (
      prepared.remoteImagesLoaded !== false ||
      prepared.securityPolicy.mode !== 'blocked' ||
      containsRemoteImageProxyUrl(prepared.html) ||
      !isSafeBlockedMailHtmlDocument(prepared)
    ) {
      skippedUnsafeHtmlCount += 1;
      return { doc: null, transientError: false };
    }

    return { doc: prepared, transientError: false };
  };

  let hydratedMessageDetailsCount = 0;

  const hydrateMessageDetailAndHtml = async (
    messageId: string,
    knownMeta: {
      readonly threadId?: string;
      readonly accountId?: string;
      readonly folderId?: string;
      readonly dateIso?: string;
      readonly etag?: string;
      readonly hasHtml?: boolean;
      readonly forceRefresh?: boolean;
      readonly respectShortLimit?: boolean;
    },
    accountCutoffMs: number | null,
  ): Promise<{ readonly threadId: string | null; readonly hadError: boolean }> => {
    if (shouldStop()) {
      return { threadId: knownMeta.threadId ?? null, hadError: false };
    }
    const respectShortLimit = knownMeta.respectShortLimit !== false;
    if (
      budget === 'short' &&
      respectShortLimit &&
      hydratedMessageDetailsCount >= SHORT_BUDGET_NEWEST_MESSAGE_LIMIT
    ) {
      return { threadId: knownMeta.threadId ?? null, hadError: false };
    }

    const existing = await getCachedMailMessage<unknown, MailMessageDetail>(
      cacheStore,
      messageId,
    ).catch(() => null);
    const knownEtag = (knownMeta.etag ?? '').trim();
    const existingEtag = (existing?.detail?.etag ?? '').trim();
    const etagChanged = Boolean(knownEtag && existingEtag && knownEtag !== existingEtag);
    const needsDetail = Boolean(knownMeta.forceRefresh) || !existing?.detail || etagChanged;
    const knownHasHtml = knownMeta.hasHtml ?? existing?.detail?.has_html;

    let effectiveDetail: MailMessageDetail | null = existing?.detail ?? null;
    let resolvedThreadId: string | null =
      effectiveDetail?.thread_id || existing?.threadId || knownMeta.threadId || null;
    let hadError = false;
    let detailEtagChanged = etagChanged;

    if (needsDetail) {
      try {
        const res = await apiClient.GET('/api/v1/mail/messages/{id}', {
          params: { path: { id: messageId } },
          signal,
        });
        if (shouldStop()) {
          return { threadId: resolvedThreadId, hadError };
        }
        if (res.response.status === 404) {
          await diskFullGuard.run(() => deleteCachedMailMessages(cacheStore, [messageId]));
          return { threadId: resolvedThreadId, hadError: false };
        }
        if (res.response.ok && res.data) {
          if (existingEtag && res.data.etag && res.data.etag !== existingEtag) {
            detailEtagChanged = true;
          }
          effectiveDetail = res.data;
          resolvedThreadId = res.data.thread_id || resolvedThreadId;
          const dateMs = parseTimestampMs(res.data.received_at);
          if (accountCutoffMs !== null && dateMs > 0 && dateMs < accountCutoffMs) {
            return { threadId: resolvedThreadId, hadError: false };
          }
          const msgInput: MailCachedMessageInput = {
            messageId: res.data.id,
            threadId: res.data.thread_id || knownMeta.threadId || '',
            accountId: res.data.account_id || knownMeta.accountId || '',
            folderId: res.data.folder_id || knownMeta.folderId || '',
            dateIso: res.data.received_at,
            dateMs,
            isRead: res.data.is_read,
            isFlagged: res.data.is_flagged,
            detail: res.data,
          };
          const writeRes = await upsertCachedMailMessages(cacheStore, [msgInput], {
            priority: 'background',
            diskFullGuard,
            now: nowIso,
          });
          if (writeRes.stoppedOnDiskFull) {
            return { threadId: resolvedThreadId, hadError };
          }
          messagesCached += writeRes.writtenCount;
          hydratedMessageDetailsCount += 1;
        } else {
          hadError = true;
        }
      } catch {
        if (shouldStop()) {
          return { threadId: resolvedThreadId, hadError };
        }
        hadError = true;
      }
    }

    const hasHtml = effectiveDetail?.has_html ?? knownHasHtml ?? false;
    const needsHtml =
      hasHtml && (!existing?.safeHtml || detailEtagChanged || Boolean(knownMeta.forceRefresh));
    if (!needsHtml || shouldStop()) {
      return { threadId: resolvedThreadId, hadError };
    }

    try {
      const htmlRes = await fetchSafeBlockedHtmlForMessage(messageId);
      if (htmlRes.transientError) {
        hadError = true;
      }
      if (!htmlRes.doc || shouldStop()) {
        return { threadId: resolvedThreadId, hadError };
      }
      const saved = await saveCachedMailSafeHtml(
        cacheStore,
        messageId,
        htmlRes.doc as unknown as CachedSafeMailHtmlDocument,
        { priority: 'background', diskFullGuard, now: nowIso },
      );
      if (saved) {
        safeHtmlCached += 1;
      }
    } catch {
      if (shouldStop()) {
        return { threadId: resolvedThreadId, hadError };
      }
      hadError = true;
    }

    return { threadId: resolvedThreadId, hadError };
  };

  const hydratedThreadIds = new Set<string>();

  const hydrateConversationDetail = async (
    threadId: string,
    summary: MailConversationSummary | null,
    accountCutoffMs: number | null,
    opts?: {
      readonly existingBeforeUpsert?: MailCachedConversationRecord<
        MailConversationSummary,
        MailConversation
      > | null;
      readonly forceRefresh?: boolean;
      readonly respectShortLimit?: boolean;
    },
  ): Promise<boolean> => {
    if (shouldStop() || (!opts?.forceRefresh && hydratedThreadIds.has(threadId))) {
      return false;
    }
    const respectShortLimit = opts?.respectShortLimit !== false;
    if (
      budget === 'short' &&
      respectShortLimit &&
      hydratedThreadIds.size >= SHORT_BUDGET_NEWEST_CONVERSATION_LIMIT
    ) {
      return false;
    }

    const existing =
      opts?.existingBeforeUpsert !== undefined
        ? opts.existingBeforeUpsert
        : await getCachedMailConversation<MailConversationSummary, MailConversation>(
            cacheStore,
            threadId,
          ).catch(() => null);

    let hadError = false;

    if (!opts?.forceRefresh && summary && isConversationCacheUpToDate(existing, summary)) {
      // Conversation JSON is current, but check if any in-window message still needs detail/safe HTML.
      const existingMsgs = existing?.detail?.messages ?? [];
      for (const msg of existingMsgs) {
        if (shouldStop()) {
          return hadError;
        }
        const msgMs = parseTimestampMs(msg.received_at);
        if (accountCutoffMs !== null && msgMs > 0 && msgMs < accountCutoffMs) {
          continue;
        }
        const msgOutcome = await hydrateMessageDetailAndHtml(
          msg.id,
          {
            threadId: msg.thread_id || threadId,
            accountId: msg.account_id,
            folderId: msg.folder_id,
            dateIso: msg.received_at,
            etag: msg.etag,
            hasHtml: msg.has_html,
            respectShortLimit,
          },
          accountCutoffMs,
        );
        if (msgOutcome.hadError) {
          hadError = true;
        }
      }
      hydratedThreadIds.add(threadId);
      return hadError;
    }

    try {
      const res = await apiClient.GET('/api/v1/mail/conversations/{id}', {
        params: { path: { id: threadId } },
        signal,
      });
      if (shouldStop()) {
        return hadError;
      }
      if (res.response.status === 404) {
        await diskFullGuard.run(() => deleteCachedMailConversations(cacheStore, [threadId]));
        await diskFullGuard.run(() => deleteCachedMailMessagesByThread(cacheStore, threadId));
        return false;
      }
      if (!res.response.ok || !res.data) {
        return true;
      }
      const conv = res.data;
      const convMessages = conv.messages ?? [];
      // Authoritative full conversation response replaces folder links so archived,
      // moved, or trashed threads immediately drop stale Inbox folder memberships.
      const convFolderIds = Array.from(
        new Set(
          convMessages
            .map((m) => m.folder_id)
            .filter((fid): fid is string => Boolean(fid && fid.trim())),
        ),
      );
      const newestMsg = convMessages[0];

      const summaryLatestMs = parseTimestampMs(summary?.latest_at);
      const summarySortMs = parseTimestampMs(summary?.sort_at);
      const effectiveLatestAt =
        summarySortMs > summaryLatestMs && summary?.sort_at
          ? summary.sort_at
          : summary?.latest_at || newestMsg?.received_at || undefined;

      const convWrite = await upsertCachedMailConversations(
        cacheStore,
        [
          {
            threadId: conv.id,
            accountId: conv.account_id,
            primaryFolderId: convFolderIds[0] ?? '',
            folderIds: convFolderIds,
            mergeFolderIds: false,
            subject: conv.subject || summary?.subject || '',
            latestAt: effectiveLatestAt,
            isRead:
              summary?.is_read ??
              (convMessages.length > 0 ? convMessages.every((m) => m.is_read) : undefined),
            isFlagged:
              summary?.is_flagged ??
              (convMessages.length > 0 ? convMessages.some((m) => m.is_flagged) : undefined),
            ...(summary ? { summary } : {}),
            detail: conv,
          },
        ],
        { priority: 'background', diskFullGuard, now: nowIso },
      );
      if (convWrite.stoppedOnDiskFull) {
        return hadError;
      }
      hydratedThreadIds.add(threadId);
      conversationsCached += convWrite.writtenCount;

      const inWindowMessages = convMessages.filter((msg) => {
        if (accountCutoffMs === null) {
          return true;
        }
        const msgMs = parseTimestampMs(msg.received_at);
        return msgMs === 0 || msgMs >= accountCutoffMs;
      });

      if (inWindowMessages.length > 0 && !shouldStop()) {
        const msgInputs: MailCachedMessageInput[] = inWindowMessages.map((msg) => ({
          messageId: msg.id,
          threadId: msg.thread_id || conv.id,
          accountId: msg.account_id || conv.account_id,
          folderId: msg.folder_id,
          dateIso: msg.received_at,
          dateMs: parseTimestampMs(msg.received_at),
          isRead: msg.is_read,
          isFlagged: msg.is_flagged,
          summary: msg,
        }));
        const msgWrite = await upsertCachedMailMessages(cacheStore, msgInputs, {
          priority: 'background',
          diskFullGuard,
          now: nowIso,
        });
        if (msgWrite.stoppedOnDiskFull) {
          return hadError;
        }
        messagesCached += msgWrite.writtenCount;

        for (const msg of inWindowMessages) {
          if (shouldStop()) {
            return hadError;
          }
          const msgOutcome = await hydrateMessageDetailAndHtml(
            msg.id,
            {
              threadId: msg.thread_id || conv.id,
              accountId: msg.account_id || conv.account_id,
              folderId: msg.folder_id,
              dateIso: msg.received_at,
              etag: msg.etag,
              hasHtml: msg.has_html,
              respectShortLimit,
            },
            accountCutoffMs,
          );
          if (msgOutcome.hadError) {
            hadError = true;
          }
        }
      }
    } catch {
      if (shouldStop()) {
        return hadError;
      }
      hadError = true;
    }

    return hadError;
  };

  if (shouldStop()) {
    return makeResult();
  }

  // 1. Always refresh Mail metadata & counts (accounts, folders, views, VIPs, follow-up & snooze counts)
  //    in BOTH 'short' and 'full' budgets — even when the Mail tab has never been visited.
  let accounts: MailAccountResource[] = [];
  let folders: MailFolderResource[] = [];

  try {
    const accountsRes = await apiClient.GET('/api/v1/mail/accounts', { signal });
    if (shouldStop()) return makeResult();
    if (accountsRes.response.ok && accountsRes.data?.items) {
      accounts = accountsRes.data.items;
      await setAndPersistQuery(MAIL_QUERY_KEYS.accounts, accounts);
    } else if (!accountsRes.response.ok) {
      failedSteps.push('mail:accounts');
    }
  } catch {
    if (shouldStop()) return makeResult();
    failedSteps.push('mail:accounts');
  }

  if (shouldStop()) return makeResult();

  try {
    const foldersRes = await apiClient.GET('/api/v1/mail/folders', { signal });
    if (shouldStop()) return makeResult();
    if (foldersRes.response.ok && foldersRes.data?.items) {
      folders = foldersRes.data.items;
      await setAndPersistQuery(MAIL_QUERY_KEYS.folders, folders);
    } else if (!foldersRes.response.ok) {
      failedSteps.push('mail:folders');
    }
  } catch {
    if (shouldStop()) return makeResult();
    failedSteps.push('mail:folders');
  }

  if (shouldStop()) return makeResult();

  // Best-effort parallel refresh of Mail Views, VIPs, Follow-up counts, and Snooze counts.
  await Promise.all([
    apiClient
      .GET('/api/v1/mail/views', { signal })
      .then(async (res) => {
        if (!shouldStop() && res.response.ok && res.data?.items) {
          await setAndPersistQuery(MAIL_QUERY_KEYS.views, res.data.items);
        }
      })
      .catch(() => undefined),
    apiClient
      .GET('/api/v1/mail/follow-ups/counts', { signal })
      .then(async (res) => {
        if (!shouldStop() && res.response.ok && res.data) {
          await setAndPersistQuery(MAIL_QUERY_KEYS.followUpCounts, res.data);
        }
      })
      .catch(() => undefined),
    apiClient
      .GET('/api/v1/mail/snoozes/counts', { signal })
      .then(async (res) => {
        if (!shouldStop() && res.response.ok && res.data) {
          await setAndPersistQuery(MAIL_QUERY_KEYS.snoozeCounts, res.data);
        }
      })
      .catch(() => undefined),
    apiClient
      .GET('/api/v1/mail/vips', { signal })
      .then(async (res) => {
        if (!shouldStop() && res.response.ok && res.data) {
          await setAndPersistQuery(MAIL_QUERY_KEYS.vips, res.data);
        }
      })
      .catch(() => undefined),
  ]);

  if (shouldStop()) return makeResult();

  const cutoffByAccountId = new Map<string, number>();
  const windowDaysByAccountId = new Map<string, number>();
  for (const account of accounts) {
    windowDaysByAccountId.set(
      account.id,
      resolveMobileMailPrefetchWindowDays(account.local_copy_window),
    );
    cutoffByAccountId.set(
      account.id,
      resolveMobileMailPrefetchCutoffMs(account.local_copy_window, nowMs),
    );
  }

  // 2. Refresh compact launch Inbox (`unified:all_inboxes`) page 1 even if unvisited.
  const grouping = resolveGroupingPreference(queryClient, options.isGrouped);
  const existingInboxKeys: QueryKey[] = queryClient
    ? queryClient
        .getQueryCache()
        .findAll({
          predicate: (q) => {
            const [root, kind, sel] = q.queryKey as readonly unknown[];
            return root === 'mail' && kind === 'list' && sel === DEFAULT_INBOX_KEY;
          },
        })
        .map((q) => q.queryKey)
    : [];

  const targetInboxKeys: QueryKey[] =
    existingInboxKeys.length > 0
      ? existingInboxKeys
      : [MAIL_QUERY_KEYS.list(DEFAULT_INBOX_KEY, grouping, 'default')];

  for (const inboxKey of targetInboxKeys) {
    if (shouldStop()) return makeResult();
    const [, , , modeRaw, sortRaw] = inboxKey as readonly unknown[];
    const keyGrouping = modeRaw === 'flat' ? false : true;
    const keySort: MailListSort = sortRaw === 'newest' ? 'newest' : 'default';
    try {
      const page = await fetchMailListPage(apiClient, {
        selection: { kind: 'unified', id: 'all_inboxes' },
        grouping: keyGrouping,
        sort: keySort,
        signal,
        // Pass cacheStore: null here so FTS/bulk writes run strictly under diskFullGuard below.
        cacheStore: null,
        queryClient,
      });
      if (shouldStop()) return makeResult();
      const infiniteData: InfiniteData<MailListPageResult, string | undefined> = {
        pages: [page],
        pageParams: [undefined],
      };
      await setAndPersistQuery(inboxKey, infiniteData);
    } catch {
      if (shouldStop()) return makeResult();
      failedSteps.push('mail:all_inboxes');
    }
  }

  if (shouldStop()) return makeResult();

  // 3. Targeted delta items (e.g. quiet foreground inactive-tab catch-up for specific changed IDs).
  //    Force-refresh each changed message AND its parent conversation so replies, flags,
  //    moves, and deletes propagate cleanly into mail_cached_conversations & mail_cached_messages.
  const threadsToForceRefresh = new Set<string>();
  for (const rawThreadId of options.targetThreadIds ?? []) {
    const trimmed = rawThreadId.trim();
    if (trimmed) {
      threadsToForceRefresh.add(trimmed);
    }
  }
  for (const rawMessageId of options.targetMessageIds ?? []) {
    if (shouldStop()) return makeResult();
    const trimmed = rawMessageId.trim();
    if (!trimmed) continue;
    const msgOutcome = await hydrateMessageDetailAndHtml(
      trimmed,
      { forceRefresh: true, respectShortLimit: false },
      null,
    );
    if (msgOutcome.threadId) {
      threadsToForceRefresh.add(msgOutcome.threadId);
    }
  }
  for (const threadId of threadsToForceRefresh) {
    if (shouldStop()) return makeResult();
    await hydrateConversationDetail(threadId, null, null, {
      forceRefresh: true,
      respectShortLimit: false,
    });
  }

  if (shouldStop() || accounts.length === 0) {
    return makeResult();
  }

  // 4. Prune out-of-window rows on full backfill runs so narrowed Local-Copy Windows stay bounded.
  if (budget === 'full') {
    for (const account of accounts) {
      if (shouldStop()) return makeResult();
      const cutoffMs = cutoffByAccountId.get(account.id)!;
      const pruned = await diskFullGuard.run(() =>
        pruneCachedMailBefore(cacheStore, account.id, cutoffMs),
      );
      if (!pruned.ok) {
        return makeResult();
      }
      prunedConversations += pruned.value.deletedConversations;
      prunedMessages += pruned.value.deletedMessages;
    }
  }

  // 5. Folder scan & conversation/message/safe-HTML backfill.
  //    Process EVERY account's Inbox folder(s) first (fair multi-account ordering)
  //    before scanning non-Inbox folders across accounts.
  const foldersByAccount = new Map<string, MailFolderResource[]>();
  for (const folder of folders) {
    const list = foldersByAccount.get(folder.account_id) ?? [];
    list.push(folder);
    foldersByAccount.set(folder.account_id, list);
  }

  const inboxEntries: FolderScanEntry[] = [];
  const otherFolderEntries: FolderScanEntry[] = [];
  for (const account of accounts) {
    accountsProcessed += 1;
    const windowDays =
      windowDaysByAccountId.get(account.id) ?? DEFAULT_MOBILE_MAIL_LOCAL_COPY_WINDOW_DAYS;
    const cutoffMs =
      cutoffByAccountId.get(account.id) ??
      resolveMobileMailPrefetchCutoffMs(account.local_copy_window, nowMs);
    const accountFolders = sortFoldersForBackfill(foldersByAccount.get(account.id) ?? []);
    for (const folder of accountFolders) {
      const entry: FolderScanEntry = { account, folder, windowDays, cutoffMs };
      if ((folder.role ?? '').trim().toLowerCase() === 'inbox') {
        inboxEntries.push(entry);
      } else if (budget === 'full') {
        otherFolderEntries.push(entry);
      }
    }
  }

  const orderedEntries: FolderScanEntry[] =
    budget === 'short' ? inboxEntries : [...inboxEntries, ...otherFolderEntries];

  for (const { folder, windowDays, cutoffMs } of orderedEntries) {
    if (shouldStop()) return makeResult();
    foldersScanned += 1;

    const priorState = budget === 'full' ? await readFolderState(folder.id) : null;
    const windowExpanded =
      priorState?.completedWindowDays !== null &&
      priorState?.completedWindowDays !== undefined &&
      windowDays > priorState.completedWindowDays;
    const alreadyBackfilledForWindow =
      budget === 'full' &&
      !windowExpanded &&
      priorState?.completedWindowDays !== null &&
      priorState?.completedWindowDays !== undefined &&
      priorState.completedWindowDays >= windowDays &&
      !priorState.resumeCursor;

    const scanPagesFromCursor = async (
      initialCursor: string | undefined,
      maxPages: number | null,
      stopOnKnownCachedPage: boolean,
      persistCursor: boolean,
      reconcileHeadRange: boolean,
      stopAtCursor?: string | null,
    ): Promise<{
      readonly reachedEnd: boolean;
      readonly reachedFolderEnd: boolean;
      readonly nextCursor: string | null;
      readonly hadErrors: boolean;
    }> => {
      let cursor: string | undefined = initialCursor;
      let pagesRead = 0;
      let hadErrors = false;
      const observedThreadIds: string[] = [];
      let minScannedNonPinnedLatestMs: number | null = null;
      let reachedEnd = false;
      let reachedFolderEnd = false;

      while (!shouldStop()) {
        if (maxPages !== null && pagesRead >= maxPages) {
          break;
        }

        let res;
        try {
          res = await apiClient.GET('/api/v1/mail/conversations', {
            params: {
              query: {
                folder_id: folder.id,
                ...(cursor ? { cursor } : {}),
                limit: MAIL_PREFETCH_PAGE_SIZE,
              },
            },
            signal,
          });
        } catch {
          if (shouldStop()) {
            return { reachedEnd: false, reachedFolderEnd: false, nextCursor: cursor ?? null, hadErrors: true };
          }
          failedSteps.push(`mail:folder:${folder.id}`);
          return { reachedEnd: false, reachedFolderEnd: false, nextCursor: cursor ?? null, hadErrors: true };
        }

        if (shouldStop()) {
          return { reachedEnd: false, reachedFolderEnd: false, nextCursor: cursor ?? null, hadErrors };
        }

        if (!res.response.ok || !res.data) {
          failedSteps.push(`mail:folder:${folder.id}`);
          return { reachedEnd: false, reachedFolderEnd: false, nextCursor: cursor ?? null, hadErrors: true };
        }

        pagesRead += 1;
        const items = res.data.items ?? [];
        const inWindowItems: MailConversationSummary[] = [];
        let sawNonPinnedOlderThanCutoff = false;

        for (const item of items) {
          observedThreadIds.push(item.id);
          const latestMs = parseTimestampMs(item.latest_at);
          // Server lists are ordered by `sort_at` (which reflects snooze resurfacing or
          // linked drafts). Use `sort_at` for the pagination stop check so an old
          // resurfaced thread near page 1 never prematurely halts backfill of newer mail!
          const sortMs = parseTimestampMs(item.sort_at || item.latest_at);
          const effectiveMs = Math.max(latestMs, sortMs);
          if (!item.is_pinned && effectiveMs > 0) {
            minScannedNonPinnedLatestMs =
              minScannedNonPinnedLatestMs === null
                ? effectiveMs
                : Math.min(minScannedNonPinnedLatestMs, effectiveMs);
          }

          if (sortMs > 0 && sortMs < cutoffMs) {
            if (!item.is_pinned) {
              sawNonPinnedOlderThanCutoff = true;
            }
          }

          if (effectiveMs > 0 && effectiveMs < cutoffMs) {
            continue;
          }
          inWindowItems.push(item);
        }

        if (inWindowItems.length > 0) {
          // Snapshot existing cached rows BEFORE upserting summaries so new replies on
          // already-cached threads are accurately detected against prior `detail`!
          const existingByThreadId = new Map<
            string,
            MailCachedConversationRecord<MailConversationSummary, MailConversation> | null
          >();
          let allNonPinnedAlreadyUpToDate = stopOnKnownCachedPage;
          for (const item of inWindowItems) {
            const existing = await getCachedMailConversation<
              MailConversationSummary,
              MailConversation
            >(cacheStore, item.id).catch(() => null);
            existingByThreadId.set(item.id, existing);
            if (!item.is_pinned && !isConversationCacheUpToDate(existing, item)) {
              allNonPinnedAlreadyUpToDate = false;
            }
          }

          const cacheInputs = inWindowItems.map((conv) =>
            conversationToCacheInput(conv, folder.id, true),
          );
          const writeRes = await upsertCachedMailConversations(cacheStore, cacheInputs, {
            priority: 'background',
            diskFullGuard,
            now: nowIso,
          });
          if (writeRes.stoppedOnDiskFull) {
            return { reachedEnd: false, reachedFolderEnd: false, nextCursor: cursor ?? null, hadErrors };
          }
          conversationsCached += writeRes.writtenCount;

          const searchRes = await diskFullGuard.run(() =>
            hydrateMailListIntoSearchIndex(cacheStore, {
              mode: 'grouped',
              folderId: folder.id,
              conversations: inWindowItems,
            }),
          );
          if (!searchRes.ok) {
            return { reachedEnd: false, reachedFolderEnd: false, nextCursor: cursor ?? null, hadErrors };
          }

          for (const item of inWindowItems) {
            if (shouldStop()) {
              return { reachedEnd: false, reachedFolderEnd: false, nextCursor: cursor ?? null, hadErrors };
            }
            const itemHadError = await hydrateConversationDetail(item.id, item, cutoffMs, {
              existingBeforeUpsert: existingByThreadId.get(item.id) ?? null,
            });
            if (itemHadError) {
              hadErrors = true;
            }
          }

          if (
            stopOnKnownCachedPage &&
            allNonPinnedAlreadyUpToDate &&
            inWindowItems.some((item) => !item.is_pinned)
          ) {
            reachedEnd = true;
            break;
          }
        }

        const hasMore = Boolean(res.data.has_more && res.data.next_cursor);
        const nextCursor = hasMore ? (res.data.next_cursor ?? null) : null;

        if (sawNonPinnedOlderThanCutoff || !hasMore || !nextCursor) {
          reachedEnd = true;
          reachedFolderEnd = true;
          if (!hasMore) {
            minScannedNonPinnedLatestMs = null;
          }
          break;
        }

        if (stopAtCursor && nextCursor === stopAtCursor) {
          cursor = nextCursor;
          break;
        }

        cursor = nextCursor;
        if (persistCursor && budget === 'full') {
          await writeFolderState(folder.id, {
            resumeCursor: cursor,
            completedWindowDays: priorState?.completedWindowDays ?? null,
            updatedAt: nowIso,
          });
        }
      }

      // Reconcile folder links across the contiguous head range we just scanned from page 1
      // so threads archived, moved, or trashed elsewhere drop their stale folder link!
      if (reconcileHeadRange && !shouldStop() && !hadErrors && pagesRead > 0) {
        await reconcileCachedMailFolderLinks(cacheStore, folder.id, observedThreadIds, {
          minLatestAtMs: minScannedNonPinnedLatestMs,
          priority: 'background',
          diskFullGuard,
        });
      }

      return {
        reachedEnd,
        reachedFolderEnd,
        nextCursor: reachedEnd ? null : (cursor ?? null),
        hadErrors,
      };
    };

    if (budget === 'short') {
      await scanPagesFromCursor(undefined, 1, false, false, true);
      continue;
    }

    // Full budget:
    if (priorState?.resumeCursor && !windowExpanded) {
      // 1. Catch up new head items from page 1 until reaching already-cached mail or the
      //    saved deep cursor (without capping at 1 page and WITHOUT overwriting `resumeCursor`!).
      const headOutcome = await scanPagesFromCursor(
        undefined,
        null,
        true,
        false,
        true,
        priorState.resumeCursor,
      );
      if (shouldStop()) return makeResult();

      if (headOutcome.reachedFolderEnd) {
        if (!headOutcome.hadErrors) {
          await writeFolderState(folder.id, {
            resumeCursor: null,
            completedWindowDays: windowDays,
            updatedAt: nowIso,
          });
        }
        continue;
      }

      // 2. Continue backfilling from the saved deep cursor where the prior run left off.
      const resumeOutcome = await scanPagesFromCursor(
        priorState.resumeCursor,
        null,
        false,
        true,
        false,
      );
      if (shouldStop()) return makeResult();

      const combinedErrors = headOutcome.hadErrors || resumeOutcome.hadErrors;
      if (resumeOutcome.reachedEnd && !combinedErrors) {
        await writeFolderState(folder.id, {
          resumeCursor: null,
          completedWindowDays: windowDays,
          updatedAt: nowIso,
        });
      } else if (resumeOutcome.nextCursor) {
        await writeFolderState(folder.id, {
          resumeCursor: resumeOutcome.nextCursor,
          completedWindowDays: priorState.completedWindowDays,
          updatedAt: nowIso,
        });
      }
      continue;
    }

    // Fresh or expanded-window full scan (or incremental steady-state head sync).
    const scanOutcome = await scanPagesFromCursor(
      undefined,
      null,
      alreadyBackfilledForWindow,
      true,
      true,
    );
    if (shouldStop()) return makeResult();

    if (scanOutcome.reachedEnd && !scanOutcome.hadErrors) {
      await writeFolderState(folder.id, {
        resumeCursor: null,
        completedWindowDays: windowDays,
        updatedAt: nowIso,
      });
    } else if (scanOutcome.nextCursor) {
      await writeFolderState(folder.id, {
        resumeCursor: scanOutcome.nextCursor,
        completedWindowDays: priorState?.completedWindowDays ?? null,
        updatedAt: nowIso,
      });
    }
  }

  return makeResult();
}

export interface RunPushNewMailPrefetchOptions {
  readonly reference: string;
  readonly apiClient: OutpostApiClient;
  readonly cacheStore: CacheStore;
  readonly queryClient?: QueryClient;
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: () =>
    | Promise<string | null | undefined>
    | string
    | null
    | undefined;
  readonly fetchImpl?: typeof fetch;
  readonly protocolRevision?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly diskFullGuard?: DiskFullGuard;
  readonly isGrouped?: boolean;
  /** When `true`, the app is open in the foreground; stop cleanly and defer to foreground sync. */
  readonly isForeground?: () => boolean;
  /** Persists updated compact launch query keys (e.g. headless `query_snapshots`). */
  readonly onPersistQueryKey?: (queryKey: QueryKey) => Promise<void>;
  /** Invoked on HTTP 426 `app_too_old` (preserving local data untouched per ADR-0037). */
  readonly onAppTooOld?: (details: AppTooOldDetails) => void;
}

export type PushNewMailPrefetchStatus =
  | 'completed'
  | 'deferred_foreground'
  | 'not_found'
  | 'unauthorized'
  | 'app_too_old'
  | 'disk_full'
  | 'aborted'
  | 'failed';

export interface PushNewMailPrefetchResult {
  readonly status: PushNewMailPrefetchStatus;
  readonly reference: string;
  readonly resolvedMessageId: string | null;
  readonly resolvedThreadId: string | null;
  readonly notificationResolved: boolean;
  readonly inboxSynced: boolean;
  readonly conversationsCached: number;
  readonly messagesCached: number;
  readonly safeHtmlCached: number;
  readonly skippedUnsafeHtmlCount: number;
  readonly stoppedOnDiskFull: boolean;
  readonly aborted: boolean;
  readonly failedSteps: readonly string[];
}

/**
 * Lightweight background new-mail push wake prefetch (Spec #1276, #1333, ADR-0026, ADR-0034, ADR-0036):
 * 1. Resolves the opaque push `reference` via `GET /api/v1/push/notifications/{reference}`
 *    to identify the notified message/thread.
 * 2. Syncs the Inbox list (`unified:all_inboxes` + folder metadata) into `cache.db` (and `QueryClient` if provided).
 * 3. Prefetches the notified message's JSON, parent conversation JSON, and strictly blocked
 *    safe `load_remote=false` HTML into `cache.db` (never persisting signed remote-image proxy URLs
 *    and never downloading attachments).
 * 4. Defers immediately to foreground sync if the app is open or returns to the foreground mid-wake.
 */
export async function runPushNewMailPrefetch(
  options: RunPushNewMailPrefetchOptions,
): Promise<PushNewMailPrefetchResult> {
  const {
    apiClient,
    cacheStore,
    queryClient,
    instanceUrl,
    getAccessToken,
    fetchImpl,
    protocolRevision,
    signal,
    isForeground,
    onPersistQueryKey,
    onAppTooOld,
  } = options;
  const reference = options.reference.trim();
  const nowMs = (options.now ?? Date.now)();
  const nowIso = new Date(nowMs).toISOString();
  const diskFullGuard: DiskFullGuard = options.diskFullGuard ?? createDiskFullGuard();
  const failedSteps: string[] = [];

  let resolvedMessageId: string | null = null;
  let resolvedThreadId: string | null = null;
  let notificationResolved = false;
  let referenceNotFound = false;
  let inboxSynced = false;
  let conversationsCached = 0;
  let messagesCached = 0;
  let safeHtmlCached = 0;
  let skippedUnsafeHtmlCount = 0;

  const isForegroundActive = (): boolean => Boolean(isForeground?.());
  const shouldStop = (): boolean =>
    Boolean(signal?.aborted) || diskFullGuard.isDiskFull() || isForegroundActive();

  const makeResult = (overrideStatus?: PushNewMailPrefetchStatus): PushNewMailPrefetchResult => {
    const status: PushNewMailPrefetchStatus =
      overrideStatus ??
      (isForegroundActive()
        ? 'deferred_foreground'
        : signal?.aborted
          ? 'aborted'
          : diskFullGuard.isDiskFull()
            ? 'disk_full'
            : failedSteps.length > 0
              ? 'failed'
              : 'completed');
    return {
      status,
      reference,
      resolvedMessageId,
      resolvedThreadId,
      notificationResolved,
      inboxSynced,
      conversationsCached,
      messagesCached,
      safeHtmlCached,
      skippedUnsafeHtmlCount,
      stoppedOnDiskFull: diskFullGuard.isDiskFull(),
      aborted: Boolean(signal?.aborted),
      failedSteps,
    };
  };

  if (!reference || /[\s\r\n#?/]/.test(reference)) {
    return makeResult('not_found');
  }
  if (shouldStop()) {
    return makeResult();
  }

  const setAndPersistQuery = async (queryKey: QueryKey, data: unknown): Promise<void> => {
    if (!queryClient || shouldStop()) {
      return;
    }
    queryClient.setQueryData(queryKey, data);
    if (onPersistQueryKey) {
      await diskFullGuard.run(() => onPersistQueryKey(queryKey));
    }
  };

  const fetchSafeBlockedHtml = async (
    messageId: string,
  ): Promise<{ readonly doc: PreparedMailHtml | null; readonly transientError: boolean }> => {
    if (shouldStop()) {
      return { doc: null, transientError: false };
    }
    const resolvedInstanceUrl = instanceUrl?.trim() || 'https://outpost.local';
    let prepared: PreparedMailHtml | null = null;

    if (instanceUrl && getAccessToken) {
      const token = await Promise.resolve(getAccessToken()).catch(() => null);
      if (token && !shouldStop()) {
        try {
          prepared = await fetchAndPrepareMailHtml({
            instanceUrl,
            messageId,
            accessToken: token,
            loadRemote: false,
            protocolRevision,
            signal,
            fetchImpl,
          });
        } catch {
          if (shouldStop()) {
            return { doc: null, transientError: false };
          }
          prepared = null;
        }
      }
    }

    if (!prepared && !shouldStop()) {
      const res = await apiClient.GET('/api/v1/mail/messages/{id}/html', {
        params: {
          path: { id: messageId },
          query: { load_remote: false },
        },
        signal,
      });
      if (shouldStop()) {
        return { doc: null, transientError: false };
      }
      if (!res.response.ok || !res.data) {
        return { doc: null, transientError: res.response.status !== 404 };
      }
      const rawDoc = res.data as unknown as MailMessageHtmlResource;
      prepared = prepareMailHtmlDocument(
        {
          ...rawDoc,
          inline_images: rawDoc.inline_images ?? [],
        },
        { instanceUrl: resolvedInstanceUrl },
      );
    }

    if (!prepared) {
      return { doc: null, transientError: false };
    }

    // ADR-0034 hard invariant: NEVER persist remote-loaded HTML or signed remote-image proxy URLs.
    if (
      prepared.remoteImagesLoaded !== false ||
      prepared.securityPolicy.mode !== 'blocked' ||
      containsRemoteImageProxyUrl(prepared.html) ||
      !isSafeBlockedMailHtmlDocument(prepared)
    ) {
      skippedUnsafeHtmlCount += 1;
      return { doc: null, transientError: false };
    }

    return { doc: prepared, transientError: false };
  };

  // 1. Resolve opaque push reference to identify the notified message or thread.
  try {
    const refRes = await apiClient.GET('/api/v1/push/notifications/{id}', {
      params: {
        path: { id: reference },
        query: { type: 'mail' },
      },
      signal,
    });
    if (shouldStop()) {
      return makeResult();
    }
    if (refRes.response.status === 426) {
      const details = await parseAppTooOldResponse(refRes.response);
      onAppTooOld?.(details);
      return makeResult('app_too_old');
    }
    if (refRes.response.status === 401) {
      return makeResult('unauthorized');
    }
    if (refRes.response.status === 404 || refRes.response.status === 410) {
      // Push still signaled new mail even if the ref expired/was pruned; keep
      // going to refresh the Inbox list, then report `not_found`.
      referenceNotFound = true;
    } else if (!refRes.response.ok || !refRes.data) {
      failedSteps.push('push:reference');
      return makeResult('failed');
    } else {
      const detail = refRes.data;
      notificationResolved = Boolean(detail.resolved);
      const resolvedTarget = resolvePushTargetFields({
        url: detail.url,
        target_kind: detail.target_kind,
        target_id: detail.target_id,
        event_type: detail.event_type ?? detail.type ?? 'mail',
      });
      if (resolvedTarget?.kind === 'email-message') {
        resolvedMessageId = resolvedTarget.id;
      } else if (resolvedTarget?.kind === 'email-thread') {
        resolvedThreadId = resolvedTarget.id;
      } else if (typeof detail.id === 'string' && detail.id.trim()) {
        const fallbackId = detail.id.trim();
        if (fallbackId.startsWith('thr_')) {
          resolvedThreadId = fallbackId;
        } else {
          resolvedMessageId = fallbackId;
        }
      }
    }
  } catch {
    if (shouldStop()) {
      return makeResult();
    }
    failedSteps.push('push:reference');
    return makeResult('failed');
  }

  if (shouldStop()) {
    return makeResult();
  }

  // 2. Sync Inbox list + folder counts into cache.db (and QueryClient when mounted).
  try {
    const foldersRes = await apiClient.GET('/api/v1/mail/folders', { signal });
    if (shouldStop()) {
      return makeResult();
    }
    if (foldersRes.response.ok && foldersRes.data?.items) {
      await setAndPersistQuery(MAIL_QUERY_KEYS.folders, foldersRes.data.items);
    }
  } catch {
    if (shouldStop()) {
      return makeResult();
    }
    // Folder metadata refresh is best-effort and never blocks Inbox/message prefetch.
  }

  if (shouldStop()) {
    return makeResult();
  }

  const grouping = resolveGroupingPreference(queryClient, options.isGrouped);
  const existingInboxKeys: QueryKey[] = queryClient
    ? queryClient
        .getQueryCache()
        .findAll({
          predicate: (q) => {
            const [root, kind, sel] = q.queryKey as readonly unknown[];
            return root === 'mail' && kind === 'list' && sel === DEFAULT_INBOX_KEY;
          },
        })
        .map((q) => q.queryKey)
    : [];
  const targetInboxKeys: QueryKey[] =
    existingInboxKeys.length > 0
      ? existingInboxKeys
      : [MAIL_QUERY_KEYS.list(DEFAULT_INBOX_KEY, grouping, 'default')];

  for (const inboxKey of targetInboxKeys) {
    if (shouldStop()) {
      return makeResult();
    }
    const [, , , modeRaw, sortRaw] = inboxKey as readonly unknown[];
    const keyGrouping = modeRaw === 'flat' ? false : true;
    const keySort: MailListSort = sortRaw === 'newest' ? 'newest' : 'default';
    try {
      const pageRes = await diskFullGuard.run(() =>
        fetchMailListPage(apiClient, {
          selection: { kind: 'unified', id: 'all_inboxes' },
          grouping: keyGrouping,
          sort: keySort,
          signal,
          cacheStore,
          queryClient,
        }),
      );
      if (!pageRes.ok || shouldStop()) {
        return makeResult();
      }
      inboxSynced = true;
      const existingInbox = queryClient?.getQueryData<
        InfiniteData<MailListPageResult, string | undefined>
      >(inboxKey);
      if (existingInbox && existingInbox.pages.length > 1) {
        // User scrolled past page 1 before backgrounding: preserve their loaded
        // pages in memory (marking stale for next focus) while page 1 is already
        // persisted into cache.db above.
        void queryClient?.invalidateQueries({
          queryKey: inboxKey,
          exact: true,
          refetchType: 'none',
        });
      } else {
        const infiniteData: InfiniteData<MailListPageResult, string | undefined> = {
          pages: [pageRes.value],
          pageParams: [undefined],
        };
        await setAndPersistQuery(inboxKey, infiniteData);
      }
    } catch {
      if (shouldStop()) {
        return makeResult();
      }
      failedSteps.push('mail:all_inboxes');
    }
  }

  if (shouldStop()) {
    return makeResult();
  }
  if (referenceNotFound) {
    return makeResult('not_found');
  }
  if (notificationResolved) {
    return makeResult();
  }

  // 3. Prefetch target message JSON, parent conversation JSON, and safe load_remote=false HTML.
  const prefetchMessageAndSafeHtml = async (messageId: string): Promise<string | null> => {
    if (shouldStop()) {
      return null;
    }
    let detail: MailMessageDetail | null = null;
    try {
      const msgRes = await apiClient.GET('/api/v1/mail/messages/{id}', {
        params: { path: { id: messageId } },
        signal,
      });
      if (shouldStop()) {
        return null;
      }
      if (msgRes.response.status === 404) {
        await diskFullGuard.run(() => deleteCachedMailMessages(cacheStore, [messageId]));
        return null;
      }
      if (msgRes.response.ok && msgRes.data) {
        detail = msgRes.data;
        const msgWrite = await upsertCachedMailMessages(
          cacheStore,
          [
            {
              messageId: detail.id,
              threadId: detail.thread_id || resolvedThreadId || '',
              accountId: detail.account_id || '',
              folderId: detail.folder_id || '',
              dateIso: detail.received_at,
              dateMs: parseTimestampMs(detail.received_at),
              isRead: detail.is_read,
              isFlagged: detail.is_flagged,
              detail,
            },
          ],
          { priority: 'background', diskFullGuard, now: nowIso },
        );
        if (msgWrite.stoppedOnDiskFull) {
          return detail.thread_id || null;
        }
        messagesCached += msgWrite.writtenCount;
        if (queryClient && !shouldStop()) {
          const msgKey = MAIL_QUERY_KEYS.message(detail.id);
          queryClient.setQueryData(msgKey, detail);
          if (typeof msgRes.response?.headers?.get === 'function') {
            recordQuerySeq(msgRes.response, { client: queryClient, queryKey: msgKey });
          }
        }
      } else {
        failedSteps.push(`mail:message:${messageId}`);
      }
    } catch {
      if (shouldStop()) {
        return null;
      }
      failedSteps.push(`mail:message:${messageId}`);
    }

    if (shouldStop()) {
      return detail?.thread_id || null;
    }

    const shouldFetchHtml = detail ? Boolean(detail.has_html) : true;
    if (shouldFetchHtml) {
      try {
        const htmlRes = await fetchSafeBlockedHtml(messageId);
        if (htmlRes.transientError) {
          failedSteps.push(`mail:html:${messageId}`);
        } else if (htmlRes.doc && !shouldStop()) {
          const saved = await saveCachedMailSafeHtml(
            cacheStore,
            messageId,
            htmlRes.doc as unknown as CachedSafeMailHtmlDocument,
            { priority: 'background', diskFullGuard, now: nowIso },
          );
          if (saved) {
            safeHtmlCached += 1;
            if (queryClient && !shouldStop()) {
              queryClient.setQueryData(MAIL_QUERY_KEYS.messageHtml(messageId, false), htmlRes.doc);
            }
          }
        }
      } catch {
        if (shouldStop()) {
          return detail?.thread_id || null;
        }
        failedSteps.push(`mail:html:${messageId}`);
      }
    }

    return detail?.thread_id || null;
  };

  const prefetchConversation = async (threadId: string): Promise<MailConversation | null> => {
    if (shouldStop()) {
      return null;
    }
    try {
      const convRes = await apiClient.GET('/api/v1/mail/conversations/{id}', {
        params: { path: { id: threadId } },
        signal,
      });
      if (shouldStop()) {
        return null;
      }
      if (convRes.response.status === 404) {
        await diskFullGuard.run(() => deleteCachedMailConversations(cacheStore, [threadId]));
        await diskFullGuard.run(() => deleteCachedMailMessagesByThread(cacheStore, threadId));
        return null;
      }
      if (!convRes.response.ok || !convRes.data) {
        failedSteps.push(`mail:conversation:${threadId}`);
        return null;
      }
      const conv = convRes.data;
      const convMessages = conv.messages ?? [];
      const convFolderIds = Array.from(
        new Set(
          convMessages
            .map((m) => m.folder_id)
            .filter((fid): fid is string => Boolean(fid && fid.trim())),
        ),
      );
      const newestMsg = convMessages.reduce<NonNullable<MailConversation['messages']>[number] | null>(
        (best, cur) => {
          if (!best) return cur;
          return parseTimestampMs(cur.received_at) >= parseTimestampMs(best.received_at)
            ? cur
            : best;
        },
        null,
      );
      const convWrite = await upsertCachedMailConversations(
        cacheStore,
        [
          {
            threadId: conv.id,
            accountId: conv.account_id,
            primaryFolderId: convFolderIds[0] ?? '',
            folderIds: convFolderIds,
            mergeFolderIds: false,
            subject: conv.subject || '',
            latestAt: newestMsg?.received_at || undefined,
            isRead:
              convMessages.length > 0 ? convMessages.every((m) => m.is_read) : undefined,
            isFlagged:
              convMessages.length > 0 ? convMessages.some((m) => m.is_flagged) : undefined,
            detail: conv,
          },
        ],
        { priority: 'background', diskFullGuard, now: nowIso },
      );
      if (convWrite.stoppedOnDiskFull) {
        return conv;
      }
      conversationsCached += convWrite.writtenCount;
      if (queryClient && !shouldStop()) {
        const convKey = MAIL_QUERY_KEYS.conversation(conv.id);
        queryClient.setQueryData(convKey, conv);
        if (typeof convRes.response?.headers?.get === 'function') {
          recordQuerySeq(convRes.response, { client: queryClient, queryKey: convKey });
        }
      }
      return conv;
    } catch {
      if (shouldStop()) {
        return null;
      }
      failedSteps.push(`mail:conversation:${threadId}`);
      return null;
    }
  };

  if (resolvedMessageId) {
    const discoveredThreadId = await prefetchMessageAndSafeHtml(resolvedMessageId);
    const threadToPrefetch = discoveredThreadId || resolvedThreadId;
    if (threadToPrefetch) {
      resolvedThreadId = threadToPrefetch;
      if (!shouldStop()) {
        await prefetchConversation(threadToPrefetch);
      }
    }
  } else if (resolvedThreadId) {
    const conv = await prefetchConversation(resolvedThreadId);
    const convMessages = conv?.messages ?? [];
    const newestMsg = convMessages.reduce<NonNullable<MailConversation['messages']>[number] | null>(
      (best, cur) => {
        if (!best) return cur;
        return parseTimestampMs(cur.received_at) >= parseTimestampMs(best.received_at)
          ? cur
          : best;
      },
      null,
    );
    if (newestMsg?.id && !shouldStop()) {
      resolvedMessageId = newestMsg.id;
      await prefetchMessageAndSafeHtml(newestMsg.id);
    }
  }

  return makeResult();
}
