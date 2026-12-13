import { queryOptions, useQuery } from '@tanstack/react-query';
import { apiClient } from './client';
import { requireData } from './result';
import type { components } from './schema';

export type SharedTag = components['schemas']['SharedTag'];

export const sharedTagsKey = (userID: string, prefix: string, limit: number) =>
  ['tags', userID, 'shared', prefix, limit] as const;

export async function fetchSharedTags(
  prefix = '',
  limit = 8,
  signal?: AbortSignal,
): Promise<SharedTag[]> {
  const data = requireData(
    await apiClient.GET('/api/v1/tags', {
      signal,
      params: {
        query: {
          ...(prefix ? { prefix } : {}),
          limit,
        },
      },
    }),
  );
  return data.items ?? [];
}

export function sharedTagsQuery(userID: string, prefix = '', limit = 8) {
  return queryOptions({
    queryKey: sharedTagsKey(userID, prefix, limit),
    staleTime: 10_000,
    queryFn: ({ signal }) => fetchSharedTags(prefix, limit, signal),
  });
}

export function useSharedTags(
  userID: string,
  prefix = '',
  options?: { enabled?: boolean; limit?: number },
) {
  const limit = options?.limit ?? 8;
  return useQuery({
    ...sharedTagsQuery(userID, prefix, limit),
    enabled: options?.enabled ?? true,
  });
}
