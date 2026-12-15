import { useQuery } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';

export type MailRuleRun = components['schemas']['MailRuleRunResource'];

export const mailRuleRunsPath = '/api/v1/mail/rules/runs' as const;
export const mailRuleRunsKey = (userID: string) => ['mail', userID, 'rule-runs'] as const;

export function useMailRuleRuns(userID: string, enabled = true) {
  return useQuery({
    queryKey: mailRuleRunsKey(userID),
    enabled,
    queryFn: async ({ signal }) => {
      const data = requireData(await apiClient.GET(mailRuleRunsPath, { signal }));
      return data.items ?? [];
    },
  });
}
