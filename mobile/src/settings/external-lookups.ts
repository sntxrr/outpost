import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientContext, useQuery } from '@tanstack/react-query';
import { useContext } from 'react';

import { MOBILE_CAPABILITIES, normalizeCapabilities, type CapabilitySource } from '@/auth/capabilities';
import { PREFERENCES_QUERY_KEY } from '@/calendar-primitives/calendars';
import type { ServerPreferences } from '@/calendar-primitives/types';
import { useOptionalCoreRuntime } from '@/core';

import { useMeCapabilitiesQuery, type InstanceFeatures } from './me-capabilities';

/**
 * Why optional external lookups are on or off:
 * - `enabled`: both the User and the Admin allow them.
 * - `user_opted_out`: the User turned off "Allow optional external lookups".
 * - `admin_disabled`: the Admin turned them off for the whole Instance.
 * - `unknown`: this server supports the setting but it has not loaded yet, so we
 *   stay off rather than make a call the User may have opted out of.
 */
export type ExternalLookupsReason = 'enabled' | 'user_opted_out' | 'admin_disabled' | 'unknown';

export interface ExternalLookupsState {
  readonly enabled: boolean;
  readonly reason: ExternalLookupsReason;
  /** `false` on older servers without `external_lookups_preference` (nothing to toggle). */
  readonly preferenceSupported: boolean;
  /** The User's own synced choice (`true` when unset or unsupported). */
  readonly userEnabled: boolean;
  /** The Admin ceiling (`features.external_lookups`); `true` when the server does not report it. */
  readonly adminAllowed: boolean;
}

export interface ResolveExternalLookupsInput {
  /** Named server capabilities (ADR-0037). */
  readonly capabilities: CapabilitySource;
  /** `features` from `GET /api/v1/me/capabilities`; `undefined` while loading or unavailable. */
  readonly features: Partial<Pick<InstanceFeatures, 'external_lookups'>> | null | undefined;
  /** `GET /api/v1/me/preferences`; `undefined` while loading or unavailable. */
  readonly preferences: Partial<Pick<ServerPreferences, 'external_lookups_enabled'>> | null | undefined;
}

/**
 * Combines the User's synced `external_lookups_enabled` preference with the Admin
 * `features.external_lookups` ceiling. Either one turning it off wins.
 *
 * - A saved opt-out wins as soon as it is known.
 * - An older server without the `external_lookups_preference` capability has no
 *   setting at all, so lookups stay on (the shipped default). While the capability
 *   list itself is unknown (`null`/`undefined`), lookups stay off.
 * - A newer server whose preference or features have not loaded yet resolves to
 *   `unknown` (off): a User who opted out never gets an external call while the
 *   app is still finding that out.
 */
export function resolveExternalLookups(input: ResolveExternalLookupsInput): ExternalLookupsState {
  const preferenceSupported = normalizeCapabilities(input.capabilities).includes(
    MOBILE_CAPABILITIES.EXTERNAL_LOOKUPS_PREFERENCE,
  );
  const adminAllowed = input.features?.external_lookups !== false;
  const userEnabled = input.preferences?.external_lookups_enabled !== false;

  if (!adminAllowed) {
    return { enabled: false, reason: 'admin_disabled', preferenceSupported, userEnabled, adminAllowed };
  }
  // A saved opt-out always wins, even before the capability list has loaded.
  if (!userEnabled) {
    return { enabled: false, reason: 'user_opted_out', preferenceSupported, userEnabled, adminAllowed };
  }
  if (input.capabilities == null) {
    // We don't yet know whether this server has the setting: stay off until we do.
    return { enabled: false, reason: 'unknown', preferenceSupported, userEnabled, adminAllowed };
  }
  if (!preferenceSupported) {
    return { enabled: true, reason: 'enabled', preferenceSupported, userEnabled: true, adminAllowed };
  }
  if (!input.preferences || !input.features) {
    return { enabled: false, reason: 'unknown', preferenceSupported, userEnabled, adminAllowed };
  }
  return { enabled: true, reason: 'enabled', preferenceSupported, userEnabled, adminAllowed };
}

const INERT_QUERY_CLIENT = new QueryClient({
  defaultOptions: { queries: { enabled: false, retry: false, gcTime: 0 } },
});

export interface UseExternalLookupsOptions {
  /** Explicit client (tests, previews). Defaults to the signed-in runtime client. */
  readonly apiClient?: OutpostApiClient | null;
  /** Explicit named capabilities. Defaults to the signed-in session's capabilities. */
  readonly capabilities?: CapabilitySource;
}

/**
 * Full external-lookups state for Settings (why it is off, whether the toggle exists).
 * Shares the `['me','preferences']` and `['me','capabilities']` caches with the rest of the app.
 */
export function useExternalLookupsState(options: UseExternalLookupsOptions = {}): ExternalLookupsState {
  const runtime = useOptionalCoreRuntime();
  const apiClient = options.apiClient !== undefined ? options.apiClient : (runtime?.apiClient ?? null);
  const sessionState = runtime?.authSession.state;
  const signedIn = !runtime || sessionState?.status === 'signed_in';
  const sessionCapabilities = sessionState?.status === 'signed_in' ? sessionState.capabilities : undefined;
  const hasQueryClient = useContext(QueryClientContext) !== undefined;

  const capabilitiesQuery = useMeCapabilitiesQuery({ apiClient });
  const capabilities =
    options.capabilities !== undefined
      ? options.capabilities
      : (capabilitiesQuery.data?.capabilities ?? sessionCapabilities);

  const preferencesQuery = useQuery<ServerPreferences | null>(
    {
      queryKey: PREFERENCES_QUERY_KEY,
      enabled: hasQueryClient && signedIn && apiClient !== null,
      staleTime: 30_000,
      queryFn: async ({ signal }) => {
        if (!apiClient) {
          return null;
        }
        const res = await apiClient.GET('/api/v1/me/preferences', { signal });
        if (!res.response.ok) {
          throw new Error(`Preferences request failed (${res.response.status})`);
        }
        return res.data ?? null;
      },
    },
    hasQueryClient ? undefined : INERT_QUERY_CLIENT,
  );

  return resolveExternalLookups({
    capabilities,
    features: capabilitiesQuery.data?.features,
    preferences: preferencesQuery.data ?? undefined,
  });
}

/**
 * `true` when optional external lookups and handoffs (such as opening a Calendar
 * event location in Maps) are allowed by both the User and the Admin.
 */
export function useExternalLookupsEnabled(options: UseExternalLookupsOptions = {}): boolean {
  return useExternalLookupsState(options).enabled;
}
