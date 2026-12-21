import type { components, OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientContext, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { useContext } from 'react';

import { useOptionalCoreRuntime } from '@/core';

export type InstanceFeatures = Omit<components['schemas']['FeaturesStruct'], 'mobile_push'> & {
  /**
   * True when this Instance has mobile push enabled and enrolled with a Push Relay.
   * Absent on servers predating Wave 4 (`mobile_push` capability).
   */
  readonly mobile_push?: boolean;
};

export type MeCapabilities = Omit<components['schemas']['CapabilityOutputBody'], 'features'> & {
  readonly features: InstanceFeatures;
};

export type InstanceLimits = components['schemas']['LimitsStruct'];

/**
 * Returns `true` only when `GET /api/v1/me/capabilities` explicitly advertises
 * `features.mobile_push === true`. Older servers omitting the field evaluate to `false`.
 */
export function isMobilePushEnabled(
  capabilities: Pick<MeCapabilities, 'features'> | null | undefined,
): boolean {
  return capabilities?.features?.mobile_push === true;
}

/** Shared TanStack key for `GET /api/v1/me/capabilities` (Admin feature toggles and limits). */
export const ME_CAPABILITIES_QUERY_KEY = ['me', 'capabilities'] as const;

/** Used only outside a QueryClientProvider: every query stays disabled, so nothing fetches. */
const INERT_QUERY_CLIENT = new QueryClient({
  defaultOptions: { queries: { enabled: false, retry: false, gcTime: 0 } },
});

export async function fetchMeCapabilities(
  apiClient: OutpostApiClient,
  signal?: AbortSignal,
): Promise<MeCapabilities> {
  const result = await apiClient.GET('/api/v1/me/capabilities', { signal });
  if (!result.response.ok || !result.data) {
    throw new Error(`Capabilities request failed (${result.response.status})`);
  }
  return result.data;
}

export interface UseMeCapabilitiesQueryOptions {
  /** Explicit client (tests, previews). Defaults to the signed-in runtime client. */
  readonly apiClient?: OutpostApiClient | null;
  readonly enabled?: boolean;
}

/**
 * `GET /api/v1/me/capabilities`: the Instance's Admin feature toggles (`features`),
 * limits such as `share_max_lifetime_hours`, and named capabilities. Shared by every
 * screen that needs an Admin ceiling, so it is fetched once per session.
 */
export function useMeCapabilitiesQuery(
  options: UseMeCapabilitiesQueryOptions = {},
): UseQueryResult<MeCapabilities, Error> {
  const runtime = useOptionalCoreRuntime();
  const apiClient = options.apiClient !== undefined ? options.apiClient : (runtime?.apiClient ?? null);
  const signedIn = !runtime || runtime.authSession.state.status === 'signed_in';
  // Screens rendered outside a QueryClientProvider (isolated previews) get an inert query.
  const hasQueryClient = useContext(QueryClientContext) !== undefined;
  return useQuery<MeCapabilities, Error>(
    {
      queryKey: ME_CAPABILITIES_QUERY_KEY,
      enabled: hasQueryClient && signedIn && apiClient !== null && (options.enabled ?? true),
      staleTime: 5 * 60_000,
      queryFn: ({ signal }) => {
        if (!apiClient) {
          return Promise.reject(new Error('Not signed in'));
        }
        return fetchMeCapabilities(apiClient, signal);
      },
    },
    hasQueryClient ? undefined : INERT_QUERY_CLIENT,
  );
}
