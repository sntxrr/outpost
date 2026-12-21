import { useQuery } from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';

export type AdminMobilePushStatus = components['schemas']['AdminStatus'];
export type AdminMobilePushNotice = components['schemas']['Notice'];

export const adminMobilePushEndpoint = '/api/v1/admin/mobile-push' as const;

export function adminMobilePushKey(userID: string) {
  return ['admin', 'mobile-push', userID] as const;
}

export function useAdminMobilePush(
  userID: string,
  enabled = true,
  options?: { refetchInterval?: number | false | ((query: { state: { error: Error | null } }) => number | false) },
) {
  return useQuery({
    queryKey: adminMobilePushKey(userID),
    enabled: enabled && Boolean(userID),
    queryFn: async ({ signal }) => requireData(await apiClient.GET(adminMobilePushEndpoint, { signal })),
    refetchInterval: options?.refetchInterval ?? false,
  });
}
