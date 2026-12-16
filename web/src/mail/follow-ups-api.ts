import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { checkResponse, requireData } from '../api/result';
import type { components } from '../api/schema';
import { closeNotificationsByTags, mailFollowUpNotificationTag } from '../notifications/web-push';
import { mailMessageDetailPrefixKey } from './unsubscribe-api';

export type MailFollowUp = components['schemas']['MailFollowUpResource'];
export type MailFollowUpList = components['schemas']['MailFollowUpListResponse'];
export type MailFollowUpCounts = components['schemas']['MailFollowUpCounts'];
export type MailActiveFollowUp = components['schemas']['MailActiveFollowUp'];

export const mailFollowUpsPath = '/api/v1/mail/follow-ups' as const;
export const mailFollowUpCountsPath = '/api/v1/mail/follow-ups/counts' as const;

export const mailFollowUpsPrefixKey = (userID: string) => ['mail', userID, 'follow-ups'] as const;
export const mailFollowUpsKey = (userID: string, accountID = '') =>
  ['mail', userID, 'follow-ups', 'list', accountID] as const;
export const mailFollowUpCountsKey = (userID: string, accountID = '') =>
  ['mail', userID, 'follow-ups', 'counts', accountID] as const;

const mailConversationPrefixKey = (userID: string) => ['mail', userID, 'conversation'] as const;

/** Parses a `mail.counts_updated.follow_ups` SSE payload if structurally valid. */
export function parseMailFollowUpCounts(raw: unknown): MailFollowUpCounts | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  const dueCount = candidate.due_count;
  const waitingCount = candidate.waiting_count;
  if (
    typeof dueCount !== 'number' ||
    typeof waitingCount !== 'number' ||
    !Number.isFinite(dueCount) ||
    !Number.isFinite(waitingCount) ||
    dueCount < 0 ||
    waitingCount < 0
  ) {
    return null;
  }
  return {
    due_count: Math.trunc(dueCount),
    waiting_count: Math.trunc(waitingCount),
  };
}

/**
 * Patches cached Workspace-wide Follow-up counts in place from
 * `mail.counts_updated.follow_ups` without cancelling active message lists.
 */
export function applyMailFollowUpCounts(
  queryClient: QueryClient,
  userID: string,
  raw: unknown,
): boolean {
  const counts = parseMailFollowUpCounts(raw);
  if (!counts) return false;
  queryClient.setQueryData<MailFollowUpCounts>(mailFollowUpCountsKey(userID), counts);
  return true;
}

/**
 * Invalidates follow-up queries and cached open conversation/message detail
 * views without cancelling or refetching active message lists.
 */
export function invalidateFollowUpQueries(queryClient: QueryClient, userID: string): void {
  void queryClient.invalidateQueries({ queryKey: mailFollowUpsPrefixKey(userID) });
  void queryClient.invalidateQueries({ queryKey: mailConversationPrefixKey(userID) });
  void queryClient.invalidateQueries({ queryKey: mailMessageDetailPrefixKey(userID) });
}

export function useMailFollowUps(userID: string, enabled = true, accountID = '') {
  return useQuery({
    queryKey: mailFollowUpsKey(userID, accountID),
    enabled,
    queryFn: async ({ signal }) =>
      requireData(
        await apiClient.GET(mailFollowUpsPath, {
          signal,
          params: accountID ? { query: { account_id: accountID } } : undefined,
        }),
      ),
  });
}

export function useMailFollowUpCounts(userID: string, enabled = true, accountID = '') {
  return useQuery({
    queryKey: mailFollowUpCountsKey(userID, accountID),
    enabled,
    queryFn: async ({ signal }) =>
      requireData(
        await apiClient.GET(mailFollowUpCountsPath, {
          signal,
          params: accountID ? { query: { account_id: accountID } } : undefined,
        }),
      ),
  });
}

export async function createMailFollowUp(messageID: string, remindAt: Date): Promise<MailFollowUp> {
  return requireData(
    await apiClient.POST(mailFollowUpsPath, {
      body: {
        message_id: messageID,
        remind_at: remindAt.toISOString(),
      },
    }),
  );
}

export async function rescheduleMailFollowUp(followUpID: string, remindAt: Date): Promise<MailFollowUp> {
  return requireData(
    await apiClient.PATCH('/api/v1/mail/follow-ups/{id}', {
      params: { path: { id: followUpID } },
      body: {
        remind_at: remindAt.toISOString(),
      },
    }),
  );
}

export async function completeMailFollowUp(followUpID: string): Promise<MailFollowUp> {
  return requireData(
    await apiClient.POST('/api/v1/mail/follow-ups/{id}/done', {
      params: { path: { id: followUpID } },
    }),
  );
}

export async function cancelMailFollowUp(followUpID: string): Promise<void> {
  checkResponse(
    await apiClient.DELETE('/api/v1/mail/follow-ups/{id}', {
      params: { path: { id: followUpID } },
    }),
  );
}

export function useCreateMailFollowUp(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ messageID, remindAt }: { messageID: string; remindAt: Date }) =>
      createMailFollowUp(messageID, remindAt),
    onSuccess: () => invalidateFollowUpQueries(queryClient, userID),
  });
}

export function useRescheduleMailFollowUp(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ followUpID, remindAt }: { followUpID: string; remindAt: Date }) =>
      rescheduleMailFollowUp(followUpID, remindAt),
    onSuccess: (_data, { followUpID }) => {
      invalidateFollowUpQueries(queryClient, userID);
      void closeNotificationsByTags([mailFollowUpNotificationTag(followUpID)], userID);
    },
  });
}

export function useCompleteMailFollowUp(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (followUpID: string) => completeMailFollowUp(followUpID),
    onSuccess: (_data, followUpID) => {
      invalidateFollowUpQueries(queryClient, userID);
      void closeNotificationsByTags([mailFollowUpNotificationTag(followUpID)], userID);
    },
  });
}

export function useCancelMailFollowUp(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (followUpID: string) => cancelMailFollowUp(followUpID),
    onSuccess: (_data, followUpID) => {
      invalidateFollowUpQueries(queryClient, userID);
      void closeNotificationsByTags([mailFollowUpNotificationTag(followUpID)], userID);
    },
  });
}

const EXCLUDED_FOLLOW_UP_ROLES = new Set(['drafts', 'trash', 'spam']);

/**
 * Mirrors backend CreateFollowUp eligibility: already-sent non-draft messages
 * outside Drafts, Trash, and Spam (either in Sent, server-flagged `is_sent`,
 * or authored from one of the Workspace's own Mail Account / Sending Identity
 * addresses).
 */
export function isSentMessageEligibleForFollowUp(options: {
  isDraft?: boolean;
  isSent?: boolean;
  folderRole?: string;
  fromAddress?: string;
  ownAddresses?: ReadonlySet<string>;
}): boolean {
  const { isDraft, isSent, folderRole, fromAddress, ownAddresses } = options;
  if (isDraft) return false;
  if (folderRole && EXCLUDED_FOLLOW_UP_ROLES.has(folderRole)) return false;
  if (isSent === true || folderRole === 'sent') return true;
  const normalizedFrom = fromAddress?.trim().toLowerCase() ?? '';
  if (normalizedFrom && ownAddresses?.has(normalizedFrom)) return true;
  return false;
}

/**
 * Picks which sent message in a newest-first conversation owns the active
 * follow-up pill: the message matching `sent_message_id` (or its `copy_ids`),
 * falling back to the newest eligible sent message when `sent_message_id` is
 * empty or no longer in the displayed list.
 */
export function followUpOwnerMessageID(
  messages: readonly { id: string; copy_ids?: string[] | null; is_sent?: boolean; is_draft?: boolean }[],
  followUp: MailActiveFollowUp | null | undefined,
): string | null {
  if (!followUp) return null;
  if (followUp.sent_message_id) {
    const exact = messages.find(
      (m) => !m.is_draft && (m.id === followUp.sent_message_id || (m.copy_ids ?? []).includes(followUp.sent_message_id!)),
    );
    if (exact) return exact.id;
  }
  const newestSent = messages.find((m) => !m.is_draft && Boolean(m.is_sent));
  return newestSent?.id ?? null;
}

/**
 * Picks the newest eligible sent message in a newest-first conversation for
 * Follow-up Reminder actions (e.g. pressing `h` on a conversation row or a
 * thread whose sent message is collapsed), or `null` when none exists.
 */
export function newestEligibleSentMessageID(
  messages: readonly { id: string; folder_id: string; is_sent?: boolean; is_draft?: boolean }[],
  folderRolesByID: ReadonlyMap<string, string>,
): string | null {
  for (const m of messages) {
    if (
      isSentMessageEligibleForFollowUp({
        isDraft: m.is_draft,
        isSent: m.is_sent,
        folderRole: folderRolesByID.get(m.folder_id),
      })
    ) {
      return m.id;
    }
  }
  return null;
}
