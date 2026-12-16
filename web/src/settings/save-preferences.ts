import type { QueryClient } from '@tanstack/react-query';
import { preferencesQuery } from '../api/queries';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { recordQuerySeq } from '../api/query-seq';

type PreferenceResult = { response: Response; data?: components['schemas']['Preferences']; error?: unknown };

export async function savePreferences(queryClient: QueryClient, userID: string, result: PreferenceResult, conflictMessage: string) {
  const { queryKey } = preferencesQuery(userID);
  if (result.response.status === 412) {
    await queryClient.invalidateQueries({ queryKey });
    throw new Error(conflictMessage);
  }
  const preferences = requireData(result);
  await queryClient.cancelQueries({ queryKey });
  queryClient.setQueryData(queryKey, preferences);
  recordQuerySeq(result.response, { client: queryClient, queryKey });
  return preferences;
}
