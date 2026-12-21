import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react-native';
import React from 'react';

import { MOBILE_CAPABILITIES } from '@/auth/capabilities';

import {
  resolveExternalLookups,
  useExternalLookupsEnabled,
  useExternalLookupsState,
} from './external-lookups';

const NEW_SERVER = [MOBILE_CAPABILITIES.EXTERNAL_LOOKUPS_PREFERENCE];

describe('resolveExternalLookups', () => {
  it('is on when both the User and the Admin allow it', () => {
    expect(
      resolveExternalLookups({
        capabilities: NEW_SERVER,
        features: { external_lookups: true },
        preferences: { external_lookups_enabled: true },
      }),
    ).toMatchObject({ enabled: true, reason: 'enabled', preferenceSupported: true });
  });

  it('turns off when the User opts out, even though the Admin allows it', () => {
    expect(
      resolveExternalLookups({
        capabilities: NEW_SERVER,
        features: { external_lookups: true },
        preferences: { external_lookups_enabled: false },
      }),
    ).toMatchObject({ enabled: false, reason: 'user_opted_out', userEnabled: false });
  });

  it('turns off for everyone when the Admin ceiling is off, whatever the User chose', () => {
    expect(
      resolveExternalLookups({
        capabilities: NEW_SERVER,
        features: { external_lookups: false },
        preferences: { external_lookups_enabled: true },
      }),
    ).toMatchObject({ enabled: false, reason: 'admin_disabled', adminAllowed: false });
  });

  it('stays on for an older server that has no external_lookups_preference', () => {
    expect(
      resolveExternalLookups({ capabilities: ['mobile_oauth'], features: {}, preferences: {} }),
    ).toMatchObject({ enabled: true, reason: 'enabled', preferenceSupported: false });
    // Nothing loaded yet on an older server still means the shipped default (on).
    expect(
      resolveExternalLookups({ capabilities: [], features: undefined, preferences: undefined }).enabled,
    ).toBe(true);
  });

  it('honours a saved opt-out and stays off while the capability list is unknown', () => {
    expect(
      resolveExternalLookups({
        capabilities: undefined,
        features: undefined,
        preferences: { external_lookups_enabled: false },
      }),
    ).toMatchObject({ enabled: false, reason: 'user_opted_out' });
    expect(
      resolveExternalLookups({ capabilities: null, features: undefined, preferences: undefined }),
    ).toMatchObject({ enabled: false, reason: 'unknown' });
  });

  it('stays off on a newer server until both the preference and the ceiling have loaded', () => {
    expect(
      resolveExternalLookups({
        capabilities: NEW_SERVER,
        features: undefined,
        preferences: { external_lookups_enabled: true },
      }),
    ).toMatchObject({ enabled: false, reason: 'unknown' });
    expect(
      resolveExternalLookups({
        capabilities: NEW_SERVER,
        features: { external_lookups: true },
        preferences: undefined,
      }),
    ).toMatchObject({ enabled: false, reason: 'unknown' });
  });
});

function fakeApi(responses: Record<string, unknown>): OutpostApiClient {
  return {
    GET: jest.fn(async (path: string) => {
      if (!(path in responses)) {
        return { response: new Response(null, { status: 404 }), data: undefined };
      }
      return { response: new Response(null, { status: 200 }), data: responses[path] };
    }),
  } as unknown as OutpostApiClient;
}

function wrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

describe('useExternalLookupsEnabled', () => {
  it('reads the synced preference and the Admin ceiling from the server', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const apiClient = fakeApi({
      '/api/v1/me/capabilities': {
        capabilities: NEW_SERVER,
        features: { external_lookups: true },
        limits: {},
        drive: {},
      },
      '/api/v1/me/preferences': { external_lookups_enabled: false },
    });

    const { result } = await renderHook(() => useExternalLookupsState({ apiClient }), {
      wrapper: wrapper(client),
    });
    await waitFor(() => expect(result.current.reason).toBe('user_opted_out'));
    expect(result.current.enabled).toBe(false);
  });

  it('is on once a newer server reports both allowed', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    const apiClient = fakeApi({
      '/api/v1/me/capabilities': {
        capabilities: NEW_SERVER,
        features: { external_lookups: true },
        limits: {},
        drive: {},
      },
      '/api/v1/me/preferences': { external_lookups_enabled: true },
    });

    const { result } = await renderHook(() => useExternalLookupsEnabled({ apiClient }), {
      wrapper: wrapper(client),
    });
    await waitFor(() => expect(result.current).toBe(true));
  });
});
