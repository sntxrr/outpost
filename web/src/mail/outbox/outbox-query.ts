import { useQuery } from '@tanstack/react-query';
import { apiClient } from '../../api/client';
import { requireData } from '../../api/result';
import type { components } from '../../api/schema';

export type OutboxEntry = components['schemas']['MailOutboxResource'];
export type OutboxAttachment = components['schemas']['MailOutboxAttachment'];

// Under ['mail', userID], so the mail change stream (mail_outbox SSE) refreshes
// it live as entries are staged, approved, held, retried, sent, or fail.
export const outboxKey = (userID: string) => ['mail', userID, 'outbox'] as const;

export function isPendingApproval(entry: Pick<OutboxEntry, 'status'>): boolean {
  return entry.status === 'pending_approval';
}

// The messages still waiting to leave: pending approval, held for Undo,
// retrying, or failed. Sent ones drop off the list.
export function useOutbox(userID: string, enabled = true) {
  return useQuery({
    queryKey: outboxKey(userID),
    enabled,
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/mail/outbox', { signal })).items ?? [],
  });
}
