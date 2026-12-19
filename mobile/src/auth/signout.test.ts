import { createMemoryAuthStoreBridge } from '../../modules/outpost-auth-store/src/memory-bridge';
import type {
  AuthCredentialRecord,
  TerminalWipeCoordinator,
  TerminalWipeEvent,
} from '../core/contracts';
import {
  classifyAuthResponseSignal,
  classifySseAuthEvent,
  createAuthSignOutController,
  resumePendingWipeIfNeeded,
  type WipeInProgressMarkerStore,
} from './signout';
import { createAuthStore } from './store';

const BASE_TIME_MS = Date.parse('2026-12-19T12:00:00.000Z');

function makeRecord(overrides: Partial<AuthCredentialRecord> = {}): AuthCredentialRecord {
  return {
    instanceUrl: 'https://outpost.example.com',
    clientId: 'outpost-mobile',
    familyId: 'oaf_01SIGNOUT',
    refreshToken: 'rt_current_secret',
    accessToken: 'at_expired_or_current',
    accessExpiresAt: new Date(BASE_TIME_MS - 60_000).toISOString(), // expired 1 min ago
    pendingAttemptId: null,
    ...overrides,
  };
}

function createMockWipeCoordinator(options: { failFirst?: boolean } = {}) {
  const events: TerminalWipeEvent[] = [];
  let shouldFail = options.failFirst ?? false;
  const coordinator: TerminalWipeCoordinator = {
    triggerWipe: async (event) => {
      events.push(event);
      if (shouldFail) {
        shouldFail = false;
        throw new Error('simulated crash mid-wipe');
      }
    },
    registerParticipant: () => () => undefined,
  };
  return { coordinator, events };
}

function createMemoryMarkerStore(): WipeInProgressMarkerStore & {
  peek(): TerminalWipeEvent | null;
  history: string[];
} {
  let current: TerminalWipeEvent | null = null;
  const history: string[] = [];
  return {
    history,
    peek: () => current,
    read: async () => current,
    write: async (event) => {
      current = event;
      history.push(`write:${event.reason}`);
    },
    clear: async () => {
      current = null;
      history.push('clear');
    },
  };
}

describe('token-error classification', () => {
  it('classifies 426 / app_too_old, 401 access expiry, transient failures, and definitive revocations strictly', () => {
    expect(classifyAuthResponseSignal({ status: 426 })).toBe('app_too_old');
    expect(classifyAuthResponseSignal({ status: 400, errorCode: 'app_too_old' })).toBe(
      'app_too_old',
    );
    expect(classifyAuthResponseSignal({ status: 401 })).toBe('access_token_expired');
    expect(classifyAuthResponseSignal({ isNetworkError: true })).toBe('transient');
    expect(classifyAuthResponseSignal({ isTemporarilyUnavailable: true })).toBe('transient');
    expect(
      classifyAuthResponseSignal({ status: 503, errorCode: 'temporarily_unavailable' }),
    ).toBe('transient');
    expect(classifyAuthResponseSignal({ status: 429 })).toBe('transient');
    expect(classifyAuthResponseSignal({ status: 500 })).toBe('transient');
    expect(
      classifyAuthResponseSignal({ origin: 'refresh', status: 400, errorCode: 'invalid_grant' }),
    ).toBe('definitive_revocation');
    // Non-refresh API responses carrying invalid_grant must NEVER trigger a wipe!
    expect(
      classifyAuthResponseSignal({ origin: 'api', status: 400, errorCode: 'invalid_grant' }),
    ).toBe('ok');
    expect(classifyAuthResponseSignal({ errorCode: 'auth.revoked' })).toBe(
      'definitive_revocation',
    );
    expect(classifyAuthResponseSignal({ isUnreadableCredentials: true })).toBe(
      'unreadable_credentials',
    );
  });

  it('classifies SSE auth.revoked as definitive revocation and auth.expired as routine expiry', () => {
    expect(classifySseAuthEvent('auth.revoked')).toBe('definitive_revocation');
    expect(classifySseAuthEvent('auth.expired')).toBe('access_token_expired');
    expect(classifySseAuthEvent('item.changed')).toBe('ignore');
  });
});

describe('AuthSignOutController wipe trigger routing', () => {
  it('refreshes on routine 15-minute access expiry (HTTP 401) without wiping local data', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          access_token: 'at_refreshed_15m',
          refresh_token: 'rt_rotated_1',
          token_type: 'Bearer',
          expires_in: 900,
          family_id: 'oaf_01SIGNOUT',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      fetchImpl,
      now: () => BASE_TIME_MS,
    });
    const store = createAuthStore({ bridge, fetchImpl, now: () => BASE_TIME_MS });
    await store.initialize();

    const { coordinator, events } = createMockWipeCoordinator();
    const controller = createAuthSignOutController({
      store,
      wipeCoordinator: coordinator,
    });

    const outcome = await controller.handleApiAuthFailure(
      { status: 401 },
      { staleAccessToken: 'at_expired_or_current' },
    );

    expect(outcome).toEqual({
      action: 'retry_with_token',
      accessToken: 'at_refreshed_15m',
      accessExpiresAt: new Date(BASE_TIME_MS + 900 * 1000).toISOString(),
      wiped: false,
    });
    expect(events).toEqual([]);
    expect(store.state.status).toBe('signed_in');
    expect(bridge.peekRecord()?.accessToken).toBe('at_refreshed_15m');
  });

  it('retries without wiping on transient network failures or temporarily_unavailable', async () => {
    const fetchFails: typeof fetch = async () => {
      throw new TypeError('Network request failed');
    };
    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      fetchImpl: fetchFails,
      now: () => BASE_TIME_MS,
    });
    const store = createAuthStore({ bridge, fetchImpl: fetchFails, now: () => BASE_TIME_MS });
    await store.initialize();

    const { coordinator, events } = createMockWipeCoordinator();
    const controller = createAuthSignOutController({ store, wipeCoordinator: coordinator });

    const directTransient = await controller.handleApiAuthFailure({
      status: 503,
      errorCode: 'temporarily_unavailable',
    });
    expect(directTransient.action).toBe('retry_later');
    expect(directTransient.wiped).toBe(false);

    // 401 followed by offline network failure during refresh -> still no wipe!
    const refreshTransient = await controller.handleApiAuthFailure({ status: 401 });
    expect(refreshTransient.action).toBe('retry_later');
    expect(refreshTransient.wiped).toBe(false);

    // Locked-device Keychain temporarily_unavailable -> still no wipe!
    const lockedDevice = await controller.handleApiAuthFailure({
      isTemporarilyUnavailable: true,
    });
    expect(lockedDevice.action).toBe('retry_later');
    expect(lockedDevice.wiped).toBe(false);

    expect(events).toEqual([]);
    expect(store.state.status).toBe('signed_in');
    expect(bridge.peekRecord()).not.toBeNull();
  });

  it('routes app_too_old (426 or refresh app_too_old) to update state without revoking or wiping', async () => {
    const fetchAppTooOld: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: 'app_too_old',
          min_mobile_protocol_revision: 4,
          server_version: '2.0.0',
        }),
        { status: 426, headers: { 'Content-Type': 'application/json' } },
      );

    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      fetchImpl: fetchAppTooOld,
      now: () => BASE_TIME_MS,
    });
    const store = createAuthStore({ bridge, fetchImpl: fetchAppTooOld, now: () => BASE_TIME_MS });
    await store.initialize();

    const { coordinator, events } = createMockWipeCoordinator();
    const controller = createAuthSignOutController({ store, wipeCoordinator: coordinator });

    // Direct 426 from an API call
    const direct426 = await controller.handleApiAuthFailure({
      status: 426,
      errorCode: 'app_too_old',
      minMobileProtocolRevision: 4,
      serverVersion: '2.0.0',
    });
    expect(direct426).toEqual({
      action: 'app_too_old',
      minMobileProtocolRevision: 4,
      serverVersion: '2.0.0',
      wiped: false,
    });
    expect(store.state).toEqual({
      status: 'app_too_old',
      instanceUrl: 'https://outpost.example.com',
      minMobileProtocolRevision: 4,
      serverVersion: '2.0.0',
    });
    expect(events).toEqual([]);
    expect(bridge.peekRecord()).toEqual(makeRecord());
    expect(await bridge.getSignInMarker()).toMatchObject({ signedIn: true });

    // 401 -> refresh returns 426 app_too_old -> still no wipe!
    const viaRefresh = await controller.handleApiAuthFailure({ status: 401 });
    expect(viaRefresh.action).toBe('app_too_old');
    expect(viaRefresh.wiped).toBe(false);
    expect(events).toEqual([]);
    expect(bridge.peekRecord()?.refreshToken).toBe('rt_current_secret');
  });

  it('triggers full wipe immediately on definitive refresh rejection (invalid_grant)', async () => {
    const fetchRejected: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: 'invalid_grant',
          error_description: 'refresh token revoked',
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );

    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      fetchImpl: fetchRejected,
      now: () => BASE_TIME_MS,
    });
    const store = createAuthStore({ bridge, fetchImpl: fetchRejected, now: () => BASE_TIME_MS });
    await store.initialize();

    const { coordinator, events } = createMockWipeCoordinator();
    const markerStore = createMemoryMarkerStore();
    const controller = createAuthSignOutController({
      store,
      wipeCoordinator: coordinator,
      markerStore,
    });

    const outcome = await controller.handleApiAuthFailure({ status: 401 });

    expect(outcome).toEqual({
      action: 'wiped',
      reason: 'refresh_rejected',
      wiped: true,
    });
    expect(store.state).toEqual({ status: 'signed_out', reason: 'refresh_rejected' });
    expect(bridge.peekRecord()).toBeNull();
    expect(await bridge.getSignInMarker()).toEqual({ signedIn: false });
    expect(events).toEqual([
      {
        reason: 'refresh_rejected',
        instanceUrl: 'https://outpost.example.com',
        familyId: 'oaf_01SIGNOUT',
      },
    ]);
    expect(markerStore.history).toEqual(['write:refresh_rejected', 'clear']);
    expect(markerStore.peek()).toBeNull();
  });

  it('triggers full wipe immediately on SSE auth.revoked and refreshes without wipe on auth.expired', async () => {
    const fetchRefreshOk: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          access_token: 'at_from_sse_expired',
          refresh_token: 'rt_from_sse_expired',
          token_type: 'Bearer',
          expires_in: 900,
          family_id: 'oaf_01SIGNOUT',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      fetchImpl: fetchRefreshOk,
      now: () => BASE_TIME_MS,
    });
    const store = createAuthStore({ bridge, fetchImpl: fetchRefreshOk, now: () => BASE_TIME_MS });
    await store.initialize();

    const { coordinator, events } = createMockWipeCoordinator();
    const controller = createAuthSignOutController({ store, wipeCoordinator: coordinator });

    const expiredOutcome = await controller.handleSseEvent('auth.expired');
    expect(expiredOutcome.action).toBe('retry_with_token');
    expect(expiredOutcome.wiped).toBe(false);
    expect(events).toEqual([]);

    const revokedOutcome = await controller.handleSseEvent('auth.revoked');
    expect(revokedOutcome).toEqual({
      action: 'wiped',
      reason: 'auth_revoked',
      wiped: true,
    });
    expect(store.state).toEqual({ status: 'signed_out', reason: 'auth_revoked' });
    expect(bridge.peekRecord()).toBeNull();
    expect(events).toEqual([
      {
        reason: 'auth_revoked',
        instanceUrl: 'https://outpost.example.com',
        familyId: 'oaf_01SIGNOUT',
      },
    ]);
  });

  it('completes local sign-out with an expired access token even when offline, attempting best-effort /api/v1/oauth/revoke with the refresh token', async () => {
    const revokeCalls: { url: string; body: string }[] = [];
    const offlineFetch: typeof fetch = async (input, init) => {
      revokeCalls.push({ url: String(input), body: String(init?.body ?? '') });
      throw new TypeError('Offline');
    };

    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord({
        accessExpiresAt: new Date(BASE_TIME_MS - 3_600_000).toISOString(), // expired 1 hour ago
        refreshToken: 'rt_offline_signout',
      }),
      fetchImpl: offlineFetch,
      now: () => BASE_TIME_MS,
    });
    const store = createAuthStore({
      bridge,
      fetchImpl: offlineFetch,
      now: () => BASE_TIME_MS,
    });
    await store.initialize();

    const { coordinator, events } = createMockWipeCoordinator();
    const controller = createAuthSignOutController({ store, wipeCoordinator: coordinator });

    const outcome = await controller.signOut();

    expect(outcome).toEqual({
      action: 'wiped',
      reason: 'user_sign_out',
      wiped: true,
    });
    expect(revokeCalls).toEqual([
      {
        url: 'https://outpost.example.com/api/v1/oauth/revoke',
        body: 'client_id=outpost-mobile&token=rt_offline_signout',
      },
    ]);
    expect(bridge.peekRecord()).toBeNull();
    expect(await bridge.getSignInMarker()).toEqual({ signedIn: false });
    expect(store.state).toEqual({ status: 'signed_out', reason: 'user_sign_out' });
    expect(events).toEqual([
      {
        reason: 'user_sign_out',
        instanceUrl: 'https://outpost.example.com',
        familyId: 'oaf_01SIGNOUT',
      },
    ]);
  });

  it('persists the wipe-in-progress marker BEFORE clearing credentials or calling /api/v1/oauth/revoke', async () => {
    const timeline: string[] = [];
    const fetchImpl: typeof fetch = async () => {
      timeline.push('network_revoke');
      return new Response(null, { status: 200 });
    };

    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      fetchImpl,
      now: () => BASE_TIME_MS,
    });
    const origClear = bridge.clearCredentials.bind(bridge);
    bridge.clearCredentials = async () => {
      timeline.push('clear_credentials');
      await origClear();
    };

    const store = createAuthStore({ bridge, fetchImpl, now: () => BASE_TIME_MS });
    await store.initialize();

    const coordinator: TerminalWipeCoordinator = {
      triggerWipe: async () => {
        timeline.push('trigger_wipe');
      },
      registerParticipant: () => () => undefined,
    };
    const markerStore: WipeInProgressMarkerStore = {
      read: async () => null,
      write: async () => {
        timeline.push('write_marker');
      },
      clear: async () => {
        timeline.push('clear_marker');
      },
    };

    const controller = createAuthSignOutController({
      store,
      wipeCoordinator: coordinator,
      markerStore,
    });

    await controller.signOut();

    expect(timeline).toEqual([
      'write_marker',
      'clear_credentials',
      'network_revoke',
      'trigger_wipe',
      'clear_marker',
    ]);
  });

  it('preserves wipe-in-progress marker on crash mid-wipe and resumes wipe on next launch', async () => {
    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      now: () => BASE_TIME_MS,
    });
    const store = createAuthStore({ bridge, now: () => BASE_TIME_MS });
    await store.initialize();

    const { coordinator, events } = createMockWipeCoordinator({ failFirst: true });
    const markerStore = createMemoryMarkerStore();
    const controller = createAuthSignOutController({
      store,
      wipeCoordinator: coordinator,
      markerStore,
    });

    await expect(controller.handleSseEvent('auth.revoked')).rejects.toThrow(
      'simulated crash mid-wipe',
    );
    // Marker stays persisted after crash!
    expect(markerStore.peek()).toEqual({
      reason: 'auth_revoked',
      instanceUrl: 'https://outpost.example.com',
      familyId: 'oaf_01SIGNOUT',
    });

    // On next launch, resumePendingWipeIfNeeded re-runs wipe and clears the marker
    const resumed = await resumePendingWipeIfNeeded({
      wipeCoordinator: coordinator,
      markerStore,
    });
    expect(resumed).toBe(true);
    expect(markerStore.peek()).toBeNull();
    expect(events).toHaveLength(2);
  });
});
