import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData, type QueryClient } from '@tanstack/react-query';
import { Bell, Calendar, Crown, Filter, Newspaper, ShoppingBag, type LucideIcon } from 'lucide-react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';

export type MailViewResource = components['schemas']['MailViewResource'];
export type MailViewCounts = components['schemas']['MailViewCounts'];
export type MailViewOverrideResult = components['schemas']['MailViewOverrideResult'];
export type MailViewOverridePreviousState = components['schemas']['MailViewOverridePreviousState'];
export type MailPurchaseSenderFeedbackPreviousState = components['schemas']['MailPurchaseSenderFeedbackPreviousState'];
export type UndoViewOverrideItem = components['schemas']['UndoViewOverrideItem'];
export type ResetPurchasesLearningResult = components['schemas']['ResetPurchasesLearningResult'];
export type MailViewOverrideAction = 'manual_add' | 'manual_remove' | 'clear';
export type MailViewBadgeMode = 'count' | 'dot' | 'off';

export interface MailViewListFilter {
  accountID?: string;
  unread?: boolean;
  starred?: boolean;
  hasAttachment?: boolean;
  limit?: number;
}

export const mailViewsPath = '/api/v1/mail/views' as const;

export const mailViewsPrefixKey = (userID: string) => ['mail', userID, 'views'] as const;
export const mailViewsKey = (userID: string, includeHidden = false) =>
  ['mail', userID, 'views', 'list', includeHidden ? 'all' : 'enabled'] as const;
export const mailViewMessagesPrefixKey = (userID: string, viewID?: string) =>
  viewID
    ? (['mail', userID, 'views', 'messages', viewID] as const)
    : (['mail', userID, 'views', 'messages'] as const);
export const mailViewConversationsPrefixKey = (userID: string, viewID?: string) =>
  viewID
    ? (['mail', userID, 'views', 'conversations', viewID] as const)
    : (['mail', userID, 'views', 'conversations'] as const);

export const mailViewMessagesKey = (userID: string, viewID: string, filter: MailViewListFilter) =>
  [
    'mail',
    userID,
    'views',
    'messages',
    viewID,
    filter.accountID ?? '',
    filter.unread ? 'unread' : '',
    filter.starred ? 'starred' : '',
    filter.hasAttachment ? 'attachment' : '',
  ] as const;

export const mailViewConversationsKey = (userID: string, viewID: string, filter: MailViewListFilter) =>
  [
    'mail',
    userID,
    'views',
    'conversations',
    viewID,
    filter.accountID ?? '',
    filter.unread ? 'unread' : '',
    filter.starred ? 'starred' : '',
    filter.hasAttachment ? 'attachment' : '',
  ] as const;

const mailConversationPrefixKey = (userID: string) => ['mail', userID, 'conversation'] as const;
const mailMessageDetailPrefixKey = (userID: string) => ['mail', userID, 'message'] as const;

const EXCLUDED_MAIL_VIEW_ROLES = new Set(['trash', 'spam', 'drafts', 'sent']);

/**
 * True when a Mail View accepts manual per-message/conversation overrides and
 * copy drag-and-drop. VIP is sender-managed (never per-message droppable).
 */
export function isMailViewOverrideTarget(view: Pick<MailViewResource, 'id' | 'supports_overrides'>): boolean {
  return Boolean(view.supports_overrides) && view.id !== 'vip';
}

/**
 * True when a folder role can participate in incoming/rule Mail View overrides
 * (active non-Trash/Spam/Drafts/Sent mail; undefined allows mixed-folder threads).
 */
export function isFolderRoleEligibleForMailViews(folderRole: string | undefined): boolean {
  return !folderRole || !EXCLUDED_MAIL_VIEW_ROLES.has(folderRole);
}

/** Icon for a Built-in or Rule-backed Mail View, used in the sidebar and Cmd/Ctrl+K. */
export function mailViewIcon(view: Pick<MailViewResource, 'id' | 'kind'>): LucideIcon {
  if (view.kind === 'rule') return Filter;
  switch (view.id) {
    case 'vip':
      return Crown;
    case 'invites':
      return Calendar;
    case 'notifications':
      return Bell;
    case 'newsletters':
      return Newspaper;
    case 'purchases':
      return ShoppingBag;
    default:
      return Filter;
  }
}

/** Human-readable description for Built-in Mail Views in User Settings -> Mail -> Mail views. */
export function mailViewDescription(viewID: string): string {
  switch (viewID) {
    case 'vip':
      return 'Messages from your VIP senders.';
    case 'invites':
      return 'Calendar invitations and event updates.';
    case 'notifications':
      return 'Automated alerts, security notices, and account updates.';
    case 'newsletters':
      return 'Mailing lists, digests, and subscriptions.';
    case 'purchases':
      return 'Receipts, invoices, order confirmations, and deliveries.';
    default:
      return 'Filtered mail view.';
  }
}

export type MailViewNavBadge =
  | { kind: 'none' }
  | { kind: 'dot'; ariaLabel: string }
  | { kind: 'count'; text: string; ariaLabel: string };

/**
 * Computes the App Drawer unread indicator for one Mail View, honoring Workspace
 * `badge_mode` (`dot`, `count`, or `off`) without touching the Navigation Rail
 * badge or browser tab title.
 */
export function mailViewNavBadge(
  unreadCount: number,
  badgeMode: MailViewBadgeMode,
): MailViewNavBadge {
  if (unreadCount <= 0 || badgeMode === 'off') return { kind: 'none' };
  const ariaLabel = `${unreadCount} unread`;
  if (badgeMode === 'dot') return { kind: 'dot', ariaLabel };
  return { kind: 'count', text: unreadCount > 99 ? '99+' : String(unreadCount), ariaLabel };
}

/** Returns the unread count for a Mail View matching the user's conversation grouping preference. */
export function mailViewUnreadCount(
  view: Pick<MailViewResource, 'unread_messages' | 'unread_conversations'>,
  grouping: boolean,
): number {
  return grouping ? view.unread_conversations : view.unread_messages;
}

/** Parses `mail.counts_updated.views` SSE payload items if structurally valid. */
export function parseMailViewCounts(raw: unknown): MailViewCounts[] | null {
  if (!Array.isArray(raw)) return null;
  const out: MailViewCounts[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const candidate = item as Record<string, unknown>;
    const viewID = candidate.view_id;
    const unreadMessages = candidate.unread_messages;
    const unreadConversations = candidate.unread_conversations;
    if (
      typeof viewID !== 'string' ||
      !viewID ||
      typeof unreadMessages !== 'number' ||
      typeof unreadConversations !== 'number' ||
      !Number.isFinite(unreadMessages) ||
      !Number.isFinite(unreadConversations) ||
      unreadMessages < 0 ||
      unreadConversations < 0
    ) {
      continue;
    }
    out.push({
      view_id: viewID,
      unread_messages: Math.trunc(unreadMessages),
      unread_conversations: Math.trunc(unreadConversations),
    });
  }
  return out.length > 0 ? out : null;
}

/**
 * Patches cached Mail Views unread counts in place from `mail.counts_updated.views`
 * without cancelling active message lists or triggering a refetch.
 */
export function applyMailViewCounts(
  queryClient: QueryClient,
  userID: string,
  raw: unknown,
): boolean {
  const counts = parseMailViewCounts(raw);
  if (!counts) return false;
  const byID = new Map(counts.map((c) => [c.view_id, c]));
  for (const includeHidden of [false, true] as const) {
    queryClient.setQueryData<MailViewResource[]>(mailViewsKey(userID, includeHidden), (existing) => {
      if (!existing) return existing;
      let changed = false;
      const next = existing.map((view) => {
        const update = byID.get(view.id);
        if (!update) return view;
        if (
          view.unread_messages === update.unread_messages &&
          view.unread_conversations === update.unread_conversations
        ) {
          return view;
        }
        changed = true;
        return {
          ...view,
          unread_messages: update.unread_messages,
          unread_conversations: update.unread_conversations,
        };
      });
      return changed ? next : existing;
    });
  }
  return true;
}

/**
 * Targeted invalidation for `item.changed` (`resource_type: 'mail_view'`) and
 * manual override writes. Refreshes the views list, the targeted view's message/
 * conversation lists, and open detail queries without cancelling active Inbox or
 * folder message lists.
 */
export function invalidateMailViewQueries(
  queryClient: QueryClient,
  userID: string,
  viewID?: string,
): void {
  void queryClient.invalidateQueries({ queryKey: mailViewsKey(userID, false) });
  void queryClient.invalidateQueries({ queryKey: mailViewsKey(userID, true) });
  void queryClient.invalidateQueries({ queryKey: mailViewMessagesPrefixKey(userID, viewID) });
  void queryClient.invalidateQueries({ queryKey: mailViewConversationsPrefixKey(userID, viewID) });
  void queryClient.invalidateQueries({ queryKey: mailConversationPrefixKey(userID) });
  void queryClient.invalidateQueries({ queryKey: mailMessageDetailPrefixKey(userID) });
}

export function useMailViews(
  userID: string,
  options: { includeHidden?: boolean; enabled?: boolean } = {},
) {
  const includeHidden = options.includeHidden ?? false;
  const enabled = options.enabled ?? true;
  return useQuery({
    queryKey: mailViewsKey(userID, includeHidden),
    enabled,
    queryFn: async ({ signal }) => {
      const data = requireData(
        await apiClient.GET(mailViewsPath, {
          signal,
          params: includeHidden ? { query: { include_hidden: true } } : undefined,
        }),
      );
      return data.items ?? [];
    },
  });
}

export function useMailViewMessages(
  userID: string,
  viewID: string | null,
  filter: MailViewListFilter,
  enabled = true,
) {
  const limit = filter.limit ?? 50;
  return useInfiniteQuery({
    queryKey: mailViewMessagesKey(userID, viewID ?? '', filter),
    enabled: enabled && Boolean(viewID),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ signal, pageParam }) =>
      requireData(
        await apiClient.GET('/api/v1/mail/views/{id}/messages', {
          signal,
          params: {
            path: { id: viewID! },
            query: {
              account_id: filter.accountID || undefined,
              unread: filter.unread || undefined,
              starred: filter.starred || undefined,
              has_attachment: filter.hasAttachment || undefined,
              cursor: pageParam,
              limit,
            },
          },
        }),
      ),
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
  });
}

export function useMailViewConversations(
  userID: string,
  viewID: string | null,
  filter: MailViewListFilter,
  enabled = true,
) {
  const limit = filter.limit ?? 50;
  return useInfiniteQuery({
    queryKey: mailViewConversationsKey(userID, viewID ?? '', filter),
    enabled: enabled && Boolean(viewID),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ signal, pageParam }) =>
      requireData(
        await apiClient.GET('/api/v1/mail/views/{id}/conversations', {
          signal,
          params: {
            path: { id: viewID! },
            query: {
              account_id: filter.accountID || undefined,
              unread: filter.unread || undefined,
              starred: filter.starred || undefined,
              has_attachment: filter.hasAttachment || undefined,
              cursor: pageParam,
              limit,
            },
          },
        }),
      ),
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
  });
}

export interface ApplyMailViewOverrideRequest {
  viewID: string;
  action: MailViewOverrideAction;
  /** Row IDs: `thr_...` for conversations, `msg_...` for single messages. */
  rowIDs: string[];
}

const MAX_OVERRIDE_IDS = 200;

type Page = { items?: { id: string }[] | null };

export class MailViewOverridePartialError extends Error {
  readonly partialPrevious: MailViewOverridePreviousState[];
  readonly partialSenderFeedback: MailPurchaseSenderFeedbackPreviousState[];

  constructor(
    cause: unknown,
    partialPrevious: MailViewOverridePreviousState[],
    partialSenderFeedback: MailPurchaseSenderFeedbackPreviousState[] = [],
  ) {
    super(cause instanceof Error ? cause.message : 'Some items could not be updated.');
    this.name = 'MailViewOverridePartialError';
    this.partialPrevious = partialPrevious;
    this.partialSenderFeedback = partialSenderFeedback;
  }
}

export async function applyMailViewOverrideRequest(
  req: ApplyMailViewOverrideRequest,
): Promise<MailViewOverrideResult> {
  const allMessageIDs: string[] = [];
  const allPrevious: MailViewOverridePreviousState[] = [];
  const earliestSenderFeedback = new Map<string, MailPurchaseSenderFeedbackPreviousState>();
  const learnedSenders = new Set<string>();
  for (let start = 0; start < req.rowIDs.length; start += MAX_OVERRIDE_IDS) {
    const batch = req.rowIDs.slice(start, start + MAX_OVERRIDE_IDS);
    const conversationIDs = batch.filter((id) => id.startsWith('thr_'));
    const messageIDs = batch.filter((id) => !id.startsWith('thr_'));
    const skipLearningSenders = learnedSenders.size > 0 ? Array.from(learnedSenders).slice(0, 1000) : undefined;
    try {
      const result = requireData(
        await apiClient.POST('/api/v1/mail/views/{id}/overrides', {
          params: { path: { id: req.viewID } },
          body: {
            action: req.action,
            message_ids: messageIDs.length ? messageIDs : undefined,
            conversation_ids: conversationIDs.length ? conversationIDs : undefined,
            skip_learning_senders: skipLearningSenders,
          },
        }),
      );
      allMessageIDs.push(...(result.message_ids ?? []));
      allPrevious.push(...(result.previous ?? []));
      for (const fb of result.sender_feedback_previous ?? []) {
        learnedSenders.add(fb.sender_address);
        if (!earliestSenderFeedback.has(fb.sender_address)) {
          earliestSenderFeedback.set(fb.sender_address, fb);
        }
      }
    } catch (error) {
      if (allPrevious.length > 0) {
        throw new MailViewOverridePartialError(error, allPrevious, Array.from(earliestSenderFeedback.values()));
      }
      throw error;
    }
  }
  const senderFeedbackPrevious = Array.from(earliestSenderFeedback.values());
  return {
    view_id: req.viewID,
    action: req.action,
    message_ids: allMessageIDs,
    previous: allPrevious,
    sender_feedback_previous: senderFeedbackPrevious.length > 0 ? senderFeedbackPrevious : undefined,
  };
}

export async function undoMailViewOverrideRequest(
  viewID: string,
  items: readonly UndoViewOverrideItem[],
  senderFeedback?: readonly MailPurchaseSenderFeedbackPreviousState[],
): Promise<MailViewOverrideResult> {
  const allMessageIDs: string[] = [];
  const allPrevious: MailViewOverridePreviousState[] = [];
  const pendingFeedback = new Map<string, MailPurchaseSenderFeedbackPreviousState>();
  for (const fb of senderFeedback ?? []) {
    pendingFeedback.set(fb.sender_address, fb);
  }
  for (let start = 0; start < items.length; start += MAX_OVERRIDE_IDS) {
    const batch = items.slice(start, start + MAX_OVERRIDE_IDS);
    const batchFeedback = pendingFeedback.size > 0 ? Array.from(pendingFeedback.values()).slice(0, MAX_OVERRIDE_IDS) : undefined;
    const result = requireData(
      await apiClient.POST('/api/v1/mail/views/{id}/overrides/undo', {
        params: { path: { id: viewID } },
        body: {
          items: batch,
          sender_feedback: batchFeedback,
        },
      }),
    );
    allMessageIDs.push(...(result.message_ids ?? []));
    allPrevious.push(...(result.previous ?? []));
    for (const restored of result.sender_feedback_previous ?? []) {
      pendingFeedback.delete(restored.sender_address);
    }
  }
  return {
    view_id: viewID,
    action: 'undo',
    message_ids: allMessageIDs,
    previous: allPrevious,
  };
}

export function useApplyMailViewOverride(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: applyMailViewOverrideRequest,
    onMutate: async (req) => {
      if (req.action !== 'manual_remove') return undefined;
      const gone = new Set(req.rowIDs);
      const snapshots: Array<[readonly unknown[], InfiniteData<Page> | undefined]> = [];
      for (const prefix of [
        mailViewConversationsPrefixKey(userID, req.viewID),
        mailViewMessagesPrefixKey(userID, req.viewID),
      ]) {
        await queryClient.cancelQueries({ queryKey: prefix });
        snapshots.push(...queryClient.getQueriesData<InfiniteData<Page>>({ queryKey: prefix }));
        queryClient.setQueriesData<InfiniteData<Page>>({ queryKey: prefix }, (data) =>
          data
            ? {
                ...data,
                pages: data.pages.map((p) => ({
                  ...p,
                  items: (p.items ?? []).filter((it) => !gone.has(it.id)),
                })),
              }
            : data,
        );
      }
      return { snapshots };
    },
    onError: (_error, _req, context) => {
      if (!context?.snapshots) return;
      for (const [queryKey, data] of context.snapshots) {
        queryClient.setQueryData(queryKey, data);
      }
    },
    onSettled: (_data, _error, req) => {
      invalidateMailViewQueries(queryClient, userID, req.viewID);
      if (req.viewID === 'purchases') {
        invalidateMailViewQueries(queryClient, userID, 'notifications');
      }
    },
  });
}

export function useUndoMailViewOverride(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      viewID,
      items,
      senderFeedback,
    }: {
      viewID: string;
      items: readonly UndoViewOverrideItem[];
      senderFeedback?: readonly MailPurchaseSenderFeedbackPreviousState[];
    }) => undoMailViewOverrideRequest(viewID, items, senderFeedback),
    onSettled: (_data, _error, req) => {
      invalidateMailViewQueries(queryClient, userID, req.viewID);
      if (req.viewID === 'purchases') {
        invalidateMailViewQueries(queryClient, userID, 'notifications');
      }
    },
  });
}

export function useResetPurchasesLearning(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (): Promise<ResetPurchasesLearningResult> =>
      requireData(await apiClient.POST('/api/v1/mail/purchases/reset-learning')),
    onSuccess: () => {
      invalidateMailViewQueries(queryClient, userID, 'purchases');
      invalidateMailViewQueries(queryClient, userID, 'notifications');
    },
  });
}
