import { useQuery } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';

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
