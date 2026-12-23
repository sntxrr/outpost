import { createMemoryAuthStoreBridge } from '../../modules/outpost-auth-store/src/memory-bridge';
import type { AuthCredentialRecord, TerminalWipeEvent } from '../core/contracts';
import {
  AUTH_LOCK_TIMEOUT_ERROR_CODE,
  UNREADABLE_CREDENTIALS_MESSAGE,
  createAuthStore,
  isUnreadableCredentialsState,
} from './store';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const BASE_TIME_MS = Date.parse('2026-12-19T12:00:00.000Z');

function makeRecord(overrides: Partial<AuthCredentialRecord> = {}): AuthCredentialRecord {
  return {
    instanceUrl: 'https://outpost.example.com',
    clientId: 'outpost-mobile',
    familyId: 'oaf_01FAMILY',
    refreshToken: 'rt_initial',
    accessToken: 'at_initial',
    accessExpiresAt: new Date(BASE_TIME_MS + 15 * 60 * 1000).toISOString(),
    pendingAttemptId: null,
    ...overrides,
  };
}

describe('OutpostAuthStore', () => {
  it('hydrates signed-in state from stored credentials and updates subscribers', async () => {
    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      now: () => BASE_TIME_MS,
    });
    const store = createAuthStore({
      bridge,
      now: () => BASE_TIME_MS,
    });

    const states: string[] = [];
    const unsubscribe = store.subscribe((next) => {
      states.push(next.status);
    });

    expect(store.state).toEqual({ status: 'loading' });
    const initialized = await store.initialize();
    unsubscribe();

    expect(initialized).toEqual({
      status: 'signed_in',
      instanceUrl: 'https://outpost.example.com',
      familyId: 'oaf_01FAMILY',
      protocolStatus: 'compatible',
      capabilities: [],
    });
    expect(store.state).toEqual(initialized);
    expect(states).toEqual(['signed_in']);
    expect(await store.getSignInMarker()).toMatchObject({
      signedIn: true,
      instanceUrl: 'https://outpost.example.com',
      familyId: 'oaf_01FAMILY',
    });
  });

  it('falls back cleanly to "please sign in again" and triggers wipe when stored credentials are unreadable', async () => {
    const wipeEvents: TerminalWipeEvent[] = [];
    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialUnreadableError: {
        message: 'KeyStore key permanently invalidated',
        code: 'key_invalidated',
      },
      initialSignInMarker: { signedIn: true, instanceUrl: 'https://outpost.example.com' },
      now: () => BASE_TIME_MS,
    });

    const store = createAuthStore({
      bridge,
      now: () => BASE_TIME_MS,
      onTerminalWipe: async (event) => {
        wipeEvents.push(event);
      },
    });

    const state = await store.initialize();

    expect(state).toEqual({
      status: 'signed_out',
      reason: 'unreadable_credentials',
    });
    expect(isUnreadableCredentialsState(state)).toBe(true);
    expect(UNREADABLE_CREDENTIALS_MESSAGE).toMatch(/sign in again/i);
    expect(await bridge.getSignInMarker()).toEqual({ signedIn: false });
    expect(await bridge.readCredentials()).toEqual({ status: 'empty' });
    expect(wipeEvents).toEqual([{ reason: 'unreadable_credentials' }]);
  });

  it('runs fresh-install cleanup on initialize when install marker is missing and notifies wipe participants', async () => {
    const revokeBodies: string[] = [];
    const wipeEvents: TerminalWipeEvent[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      revokeBodies.push(String(init?.body ?? ''));
      return new Response(null, { status: 200 });
    };

    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: false,
      initialRecord: makeRecord({ refreshToken: 'rt_from_old_install' }),
      fetchImpl,
      now: () => BASE_TIME_MS,
    });

    const store = createAuthStore({
      bridge,
      fetchImpl,
      now: () => BASE_TIME_MS,
      onTerminalWipe: async (event) => {
        wipeEvents.push(event);
      },
    });

    const state = await store.initialize();

    expect(state).toEqual({ status: 'signed_out', reason: 'fresh_install' });
    expect(await bridge.hasInstallMarker()).toBe(true);
    expect(await bridge.readCredentials()).toEqual({ status: 'empty' });
    expect(await bridge.getSignInMarker()).toEqual({ signedIn: false });
    expect(revokeBodies).toEqual(['client_id=outpost-mobile&token=rt_from_old_install']);
    expect(wipeEvents).toEqual([
      {
        reason: 'fresh_install',
        instanceUrl: 'https://outpost.example.com',
        familyId: 'oaf_01FAMILY',
      },
    ]);
  });

  it('returns cached access token without network when unexpired and refreshes automatically when expired', async () => {
    let clockMs = BASE_TIME_MS;
    const tokenRequests: { url: string; body: string; protocol: string | null }[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      tokenRequests.push({
        url: String(input),
        body: String(init?.body ?? ''),
        protocol: headers.get('X-Outpost-Mobile-Protocol'),
      });
      return new Response(
        JSON.stringify({
          token_type: 'Bearer',
          access_token: 'at_refreshed_1',
          refresh_token: 'rt_refreshed_1',
          expires_in: 900,
          family_id: 'oaf_01FAMILY',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      fetchImpl,
      now: () => clockMs,
      generateAttemptId: () => 'attempt-uuid-1',
    });

    const store = createAuthStore({
      bridge,
      fetchImpl,
      now: () => clockMs,
      protocolRevision: 1,
    });
    await store.initialize();

    // Unexpired (15m remaining) -> no network refresh.
    expect(await store.getAccessToken()).toBe('at_initial');
    expect(tokenRequests).toHaveLength(0);

    // Advance into expiry leeway (14m30s elapsed, 30s remaining < 60s leeway).
    clockMs = BASE_TIME_MS + 14 * 60 * 1000 + 30 * 1000;
    expect(await store.getAccessToken()).toBe('at_refreshed_1');
    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0]).toEqual({
      url: 'https://outpost.example.com/api/v1/oauth/token',
      protocol: '1',
      body: 'grant_type=refresh_token&client_id=outpost-mobile&refresh_token=rt_initial&attempt_id=attempt-uuid-1',
    });

    // pending_attempt_id is cleared after storing the new tokens.
    expect(bridge.peekRecord()).toEqual({
      instanceUrl: 'https://outpost.example.com',
      clientId: 'outpost-mobile',
      familyId: 'oaf_01FAMILY',
      refreshToken: 'rt_refreshed_1',
      accessToken: 'at_refreshed_1',
      accessExpiresAt: new Date(clockMs + 900 * 1000).toISOString(),
      pendingAttemptId: null,
    });
  });

  it('persists pending_attempt_id before HTTP refresh, preserves it on transient failure, and reuses it on retry', async () => {
    let clockMs = BASE_TIME_MS + 20 * 60 * 1000; // access token expired
    let persistedBeforeSend: string | null = null;
    const seenAttemptIds: string[] = [];
    let attemptCounter = 0;

    let failNext = true;
    const fetchImpl: typeof fetch = async (_input, init) => {
      const params = new URLSearchParams(String(init?.body ?? ''));
      seenAttemptIds.push(params.get('attempt_id') ?? '');

      if (failNext) {
        failNext = false;
        return new Response(JSON.stringify({ error: 'server_error' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(
        JSON.stringify({
          token_type: 'Bearer',
          access_token: 'at_recovered',
          refresh_token: 'rt_recovered',
          expires_in: 900,
          family_id: 'oaf_01FAMILY',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const wipeEvents: TerminalWipeEvent[] = [];
    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      fetchImpl,
      now: () => clockMs,
      generateAttemptId: () => `attempt-${++attemptCounter}`,
      onBeforeRefreshRequest: (rec) => {
        persistedBeforeSend = rec.pendingAttemptId;
      },
    });

    const store = createAuthStore({
      bridge,
      fetchImpl,
      now: () => clockMs,
      onTerminalWipe: async (event) => {
        wipeEvents.push(event);
      },
    });
    await store.initialize();

    const first = await store.refreshSession();
    expect(first.status).toBe('transient_error');
    expect(persistedBeforeSend).toBe('attempt-1');
    // Transient failure must NOT wipe, sign out, or clear pending_attempt_id.
    expect(store.state.status).toBe('signed_in');
    expect(wipeEvents).toHaveLength(0);
    expect(bridge.peekRecord()?.pendingAttemptId).toBe('attempt-1');
    expect(bridge.peekRecord()?.refreshToken).toBe('rt_initial');

    // Retry 2 hours later -> MUST reuse the exact same pending_attempt_id!
    clockMs += 2 * 60 * 60 * 1000;
    const second = await store.refreshSession();
    expect(second).toEqual({
      status: 'ok',
      accessToken: 'at_recovered',
      accessExpiresAt: new Date(clockMs + 900 * 1000).toISOString(),
    });
    expect(seenAttemptIds).toEqual(['attempt-1', 'attempt-1']);
    expect(attemptCounter).toBe(1);
    expect(bridge.peekRecord()?.pendingAttemptId).toBeNull();
    expect(bridge.peekRecord()?.refreshToken).toBe('rt_recovered');
  });

  it('completes a crashed pending refresh even when stored accessExpiresAt appears unexpired', async () => {
    const seenAttemptIds: string[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      const params = new URLSearchParams(String(init?.body ?? ''));
      seenAttemptIds.push(params.get('attempt_id') ?? '');
      return new Response(
        JSON.stringify({
          token_type: 'Bearer',
          access_token: 'at_from_retry_envelope',
          refresh_token: 'rt_from_retry_envelope',
          expires_in: 900,
          family_id: 'oaf_01FAMILY',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord({
        // Still unexpired locally, but a prior process persisted pendingAttemptId and crashed!
        pendingAttemptId: 'crashed-attempt-77',
      }),
      fetchImpl,
      now: () => BASE_TIME_MS,
    });

    const store = createAuthStore({ bridge, fetchImpl, now: () => BASE_TIME_MS });
    await store.initialize();

    const token = await store.getAccessToken();
    expect(token).toBe('at_from_retry_envelope');
    expect(seenAttemptIds).toEqual(['crashed-attempt-77']);
    expect(bridge.peekRecord()?.pendingAttemptId).toBeNull();
  });

  it('serializes concurrent refreshes so only one token rotation hits the server', async () => {
    const expiredClockMs = BASE_TIME_MS + 20 * 60 * 1000;
    const firstRequestStarted = createDeferred<void>();
    const releaseFirstResponse = createDeferred<Response>();
    let httpCalls = 0;

    const fetchImpl: typeof fetch = async () => {
      httpCalls += 1;
      firstRequestStarted.resolve();
      return releaseFirstResponse.promise;
    };

    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      fetchImpl,
      now: () => expiredClockMs,
      generateAttemptId: () => 'concurrent-attempt-1',
    });

    const store = createAuthStore({ bridge, fetchImpl, now: () => expiredClockMs });
    await store.initialize();

    const p1 = store.refreshSession({ force: true, staleAccessToken: 'at_initial' });
    await firstRequestStarted.promise;

    // Second concurrent caller arrives while first refresh is in flight.
    const p2 = store.refreshSession({ force: true, staleAccessToken: 'at_initial' });

    releaseFirstResponse.resolve(
      new Response(
        JSON.stringify({
          token_type: 'Bearer',
          access_token: 'at_rotated_once',
          refresh_token: 'rt_rotated_once',
          expires_in: 900,
          family_id: 'oaf_01FAMILY',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(httpCalls).toBe(1);
    expect(r1).toEqual({
      status: 'ok',
      accessToken: 'at_rotated_once',
      accessExpiresAt: new Date(expiredClockMs + 900 * 1000).toISOString(),
    });
    expect(r2).toEqual(r1);
  });

  it('preserves credentials, pending_attempt_id, and sign-in marker without wiping on app_too_old', async () => {
    const expiredClockMs = BASE_TIME_MS + 20 * 60 * 1000;
    const wipeEvents: TerminalWipeEvent[] = [];

    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: 'app_too_old',
          error_description: 'mobile app protocol revision is no longer supported',
          min_mobile_protocol_revision: 3,
        }),
        { status: 426, headers: { 'Content-Type': 'application/json' } },
      );

    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      fetchImpl,
      now: () => expiredClockMs,
      generateAttemptId: () => 'attempt-kept-on-app-too-old',
    });

    const store = createAuthStore({
      bridge,
      fetchImpl,
      now: () => expiredClockMs,
      onTerminalWipe: async (event) => {
        wipeEvents.push(event);
      },
    });
    await store.initialize();

    const result = await store.refreshSession();

    expect(result).toEqual({
      status: 'app_too_old',
      minMobileProtocolRevision: 3,
      serverVersion: undefined,
    });
    expect(store.state).toEqual({
      status: 'app_too_old',
      instanceUrl: 'https://outpost.example.com',
      minMobileProtocolRevision: 3,
      serverVersion: undefined,
    });
    expect(wipeEvents).toHaveLength(0);
    expect(bridge.peekRecord()?.refreshToken).toBe('rt_initial');
    expect(bridge.peekRecord()?.pendingAttemptId).toBe('attempt-kept-on-app-too-old');
    expect((await bridge.getSignInMarker()).signedIn).toBe(true);
  });

  it('clears credentials, clears sign-in marker, and triggers wipe on definitive invalid_grant rejection', async () => {
    const expiredClockMs = BASE_TIME_MS + 20 * 60 * 1000;
    const wipeEvents: TerminalWipeEvent[] = [];

    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'invalid_grant' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });

    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      fetchImpl,
      now: () => expiredClockMs,
    });

    const store = createAuthStore({
      bridge,
      fetchImpl,
      now: () => expiredClockMs,
      onTerminalWipe: async (event) => {
        wipeEvents.push(event);
      },
    });
    await store.initialize();

    const result = await store.refreshSession();

    expect(result.status).toBe('terminal_rejected');
    if (result.status === 'terminal_rejected') {
      expect(result.reason).toBe('refresh_rejected');
    }
    expect(store.state).toEqual({
      status: 'signed_out',
      reason: 'refresh_rejected',
    });
    expect(bridge.peekRecord()).toBeNull();
    expect(await bridge.getSignInMarker()).toEqual({ signedIn: false });
    expect(wipeEvents).toEqual([
      {
        reason: 'refresh_rejected',
        instanceUrl: 'https://outpost.example.com',
        familyId: 'oaf_01FAMILY',
      },
    ]);
  });

  it('signs out cleanly with an expired access token and offline network, calling revoke with refresh token', async () => {
    const expiredClockMs = BASE_TIME_MS + 60 * 60 * 1000; // access expired 45m ago
    const wipeEvents: TerminalWipeEvent[] = [];
    const revokeCalls: string[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      revokeCalls.push(`${String(input)}|${String(init?.body ?? '')}`);
      throw new Error('Offline');
    };

    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord({ refreshToken: 'rt_to_revoke' }),
      fetchImpl,
      now: () => expiredClockMs,
    });

    const store = createAuthStore({
      bridge,
      fetchImpl,
      now: () => expiredClockMs,
      onTerminalWipe: async (event) => {
        wipeEvents.push(event);
      },
    });
    await store.initialize();

    await store.signOut();

    expect(store.state).toEqual({ status: 'signed_out', reason: 'user_sign_out' });
    expect(bridge.peekRecord()).toBeNull();
    expect(await bridge.getSignInMarker()).toEqual({ signedIn: false });
    expect(revokeCalls).toEqual([
      'https://outpost.example.com/api/v1/oauth/revoke|client_id=outpost-mobile&token=rt_to_revoke',
    ]);
    expect(wipeEvents).toEqual([
      {
        reason: 'user_sign_out',
        instanceUrl: 'https://outpost.example.com',
        familyId: 'oaf_01FAMILY',
      },
    ]);
  });

  it('writes credentials and shared sign-in marker on setSignedInCredentials', async () => {
    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      now: () => BASE_TIME_MS,
    });
    const store = createAuthStore({ bridge, now: () => BASE_TIME_MS });
    await store.initialize();
    expect(store.state).toEqual({ status: 'signed_out', reason: 'initial' });

    await store.setSignedInCredentials(makeRecord({ familyId: 'oaf_NEW' }), {
      userId: 'usr_123',
      isAdmin: true,
      protocolStatus: 'warn_server_update_soon',
      capabilities: ['mobile_oauth', 'mobile_pairing'],
    });

    expect(store.state).toEqual({
      status: 'signed_in',
      instanceUrl: 'https://outpost.example.com',
      familyId: 'oaf_NEW',
      userId: 'usr_123',
      isAdmin: true,
      protocolStatus: 'warn_server_update_soon',
      capabilities: ['mobile_oauth', 'mobile_pairing'],
    });
    expect(await bridge.getSignInMarker()).toMatchObject({
      signedIn: true,
      instanceUrl: 'https://outpost.example.com',
      familyId: 'oaf_NEW',
    });
  });

  it('does not wipe credentials on temporary Keychain lock (-25308) or bridge exceptions and never hangs in loading', async () => {
    const wipeEvents: TerminalWipeEvent[] = [];
    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      initialTemporarilyUnavailableError: {
        message: 'Keychain locked before first unlock',
        code: 'keychain_-25308',
      },
      now: () => BASE_TIME_MS,
    });

    const store = createAuthStore({
      bridge,
      now: () => BASE_TIME_MS,
      onTerminalWipe: async (event) => {
        wipeEvents.push(event);
      },
    });

    const bootState = await store.initialize();
    expect(bootState).toEqual({ status: 'signed_out', reason: 'initial' });
    expect(wipeEvents).toHaveLength(0);
    // Stored credentials remain untouched for when the device unlocks.
    expect(bridge.peekRecord()?.refreshToken).toBe('rt_initial');

    // Once unlocked, initialize hydrates cleanly and a subsequent transient lock during
    // getAccessToken returns null without wiping or signing out.
    bridge.clearTemporarilyUnavailable();
    expect((await store.initialize()).status).toBe('signed_in');

    bridge.simulateTemporarilyUnavailable();
    expect(await store.getAccessToken()).toBeNull();
    expect(store.state.status).toBe('signed_in');
    expect(wipeEvents).toHaveLength(0);
    expect(bridge.peekRecord()?.refreshToken).toBe('rt_initial');
  });

  it('recovers out of loading state without wiping if fresh-install check throws during initialize', async () => {
    const wipeEvents: TerminalWipeEvent[] = [];
    const baseBridge = createMemoryAuthStoreBridge({
      initialInstallMarker: false,
      initialRecord: makeRecord(),
      now: () => BASE_TIME_MS,
    });
    const throwingBridge = {
      ...baseBridge,
      async hasInstallMarker(): Promise<boolean> {
        throw new Error('Disk temporarily unavailable');
      },
    };

    const store = createAuthStore({
      bridge: throwingBridge,
      now: () => BASE_TIME_MS,
      onTerminalWipe: async (event) => {
        wipeEvents.push(event);
      },
    });

    const state = await store.initialize();
    expect(state).toEqual({ status: 'signed_out', reason: 'initial' });
    expect(wipeEvents).toHaveLength(0);
    expect(baseBridge.peekRecord()?.refreshToken).toBe('rt_initial');
  });

  it('triggers terminal wipe when another process clears credentials while signed in', async () => {
    const wipeEvents: TerminalWipeEvent[] = [];
    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      now: () => BASE_TIME_MS,
    });

    const store = createAuthStore({
      bridge,
      now: () => BASE_TIME_MS,
      onTerminalWipe: async (event) => {
        wipeEvents.push(event);
      },
    });
    await store.initialize();
    expect(store.state.status).toBe('signed_in');

    // Simulate helper/extension hitting invalid_grant and clearing Keychain + marker.
    await bridge.clearCredentials();

    const result = await store.refreshSession({ force: true });
    expect(result.status).toBe('terminal_rejected');
    if (result.status === 'terminal_rejected') {
      expect(result.reason).toBe('auth_revoked');
    }
    expect(store.state).toEqual({ status: 'signed_out', reason: 'auth_revoked' });
    expect(wipeEvents).toEqual([
      {
        reason: 'auth_revoked',
        instanceUrl: 'https://outpost.example.com',
        familyId: 'oaf_01FAMILY',
      },
    ]);
  });

  it('a refresh with lockTimeoutMs skips with lock_timeout while another refresh holds the lock, and never sends a second request', async () => {
    const clockMs = BASE_TIME_MS + 60 * 60 * 1000; // access token expired
    const firstRequestStarted = createDeferred<void>();
    const releaseFirstRequest = createDeferred<void>();
    let requests = 0;
    const fetchImpl = (async () => {
      requests += 1;
      firstRequestStarted.resolve();
      await releaseFirstRequest.promise;
      return new Response(
        JSON.stringify({
          token_type: 'Bearer',
          access_token: 'at_rotated',
          refresh_token: 'rt_rotated',
          expires_in: 900,
          family_id: 'oaf_01FAMILY',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      fetchImpl,
      now: () => clockMs,
    });
    const refreshSpy = jest.spyOn(bridge, 'refresh');
    const store = createAuthStore({ bridge, fetchImpl, now: () => clockMs });
    await store.initialize();

    // The foreground app is mid-refresh and holds the lock.
    const foreground = store.refreshSession({ force: true });
    await firstRequestStarted.promise;

    const background = await store.refreshSession({ force: false, lockTimeoutMs: 20 });
    expect(background).toMatchObject({
      status: 'transient_error',
      errorCode: AUTH_LOCK_TIMEOUT_ERROR_CODE,
    });
    expect(refreshSpy).toHaveBeenLastCalledWith(expect.objectContaining({ lockTimeoutMs: 20 }));
    // Skipping never signs out.
    expect(store.state.status).toBe('signed_in');

    releaseFirstRequest.resolve();
    await expect(foreground).resolves.toMatchObject({ status: 'ok', accessToken: 'at_rotated' });
    expect(requests).toBe(1);

    // Once the lock is free, a bounded refresh goes through normally.
    await expect(store.refreshSession({ force: false, lockTimeoutMs: 20 })).resolves.toMatchObject({
      status: 'ok',
      accessToken: 'at_rotated',
    });
    expect(refreshSpy.mock.calls[0]?.[0]).not.toHaveProperty('lockTimeoutMs');
  });
  it('a default lock limit bounds refreshes that pass no limit of their own (401 retries), and clearing it waits again', async () => {
    const clockMs = BASE_TIME_MS + 60 * 60 * 1000; // access token expired
    const firstRequestStarted = createDeferred<void>();
    const releaseFirstRequest = createDeferred<void>();
    const fetchImpl = (async () => {
      firstRequestStarted.resolve();
      await releaseFirstRequest.promise;
      return new Response(
        JSON.stringify({
          token_type: 'Bearer',
          access_token: 'at_rotated',
          refresh_token: 'rt_rotated',
          expires_in: 900,
          family_id: 'oaf_01FAMILY',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;
    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      fetchImpl,
      now: () => clockMs,
    });
    const refreshSpy = jest.spyOn(bridge, 'refresh');
    const store = createAuthStore({ bridge, fetchImpl, now: () => clockMs });
    await store.initialize();

    const foreground = store.refreshSession({ force: true });
    await firstRequestStarted.promise;

    // A background wakeup sets the limit; a 401 retry's refresh gives up instead of waiting.
    store.setDefaultLockTimeout?.(() => 20);
    await expect(store.refreshSession({ force: true, staleAccessToken: 'at_old' })).resolves.toMatchObject({
      status: 'transient_error',
      errorCode: AUTH_LOCK_TIMEOUT_ERROR_CODE,
    });
    expect(refreshSpy).toHaveBeenLastCalledWith(expect.objectContaining({ lockTimeoutMs: 20 }));
    expect(store.state.status).toBe('signed_in');

    store.setDefaultLockTimeout?.(null);
    releaseFirstRequest.resolve();
    await expect(foreground).resolves.toMatchObject({ status: 'ok' });
    await expect(store.refreshSession({ force: false })).resolves.toMatchObject({
      status: 'ok',
      accessToken: 'at_rotated',
    });
    expect(refreshSpy.mock.calls.at(-1)?.[0]).not.toHaveProperty('lockTimeoutMs');
  });

  it('coalesces concurrent getAccessToken calls into a single native readCredentials call', async () => {
    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      now: () => BASE_TIME_MS,
    });
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let gateReads = false;
    let nativeReadCalls = 0;
    const wrappedBridge = {
      ...bridge,
      async readCredentials() {
        nativeReadCalls += 1;
        if (gateReads) {
          await readGate;
        }
        return bridge.readCredentials();
      },
    };
    const store = createAuthStore({ bridge: wrappedBridge, now: () => BASE_TIME_MS });
    await store.initialize();
    nativeReadCalls = 0;
    gateReads = true;

    const pending = Promise.all(Array.from({ length: 20 }, () => store.getAccessToken()));
    releaseRead();
    const tokens = await pending;

    expect(tokens).toEqual(Array(20).fill('at_initial'));
    expect(nativeReadCalls).toBe(1);
  });

  it('propagates userId into the shared sign-in marker on sign-in and session metadata updates', async () => {
    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      now: () => BASE_TIME_MS,
    });
    const store = createAuthStore({ bridge, now: () => BASE_TIME_MS });
    await store.initialize();

    await store.setSignedInCredentials(makeRecord({ familyId: 'oaf_UID' }), {
      userId: 'usr_initial',
    });
    expect(await bridge.getSignInMarker()).toMatchObject({
      signedIn: true,
      familyId: 'oaf_UID',
      userId: 'usr_initial',
    });

    store.updateSessionMetadata({ userId: 'usr_updated' });
    await Promise.resolve();
    expect(await bridge.getSignInMarker()).toMatchObject({
      signedIn: true,
      familyId: 'oaf_UID',
      userId: 'usr_updated',
    });
  });

  it('mirrors server capabilities (including drive_write_etag) into SharedMetadataStorage on login, metadata updates, and cold boot', async () => {
    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      now: () => BASE_TIME_MS,
    });
    const store = createAuthStore({ bridge, now: () => BASE_TIME_MS });
    await store.initialize();

    await store.setSignedInCredentials(makeRecord({ familyId: 'oaf_CAPS' }), {
      userId: 'usr_caps',
      capabilities: ['scratchpad_append', 'drive_write_etag'],
      serverVersion: '1.0.5',
    });

    expect(await bridge.getSharedCapabilities?.()).toMatchObject({
      instanceUrl: 'https://outpost.example.com',
      capabilities: ['drive_write_etag', 'scratchpad_append'],
      serverVersion: '1.0.5',
    });

    // Updating capabilities (including downgrading to an older server without drive_write_etag)
    // refreshes the mirrored snapshot immediately for native extensions.
    store.updateSessionMetadata({
      capabilities: ['mobile_push'],
      serverVersion: '1.0.4',
    });
    await Promise.resolve();

    expect(await store.getSharedCapabilities?.()).toMatchObject({
      instanceUrl: 'https://outpost.example.com',
      capabilities: ['mobile_push'],
      serverVersion: '1.0.4',
    });

    // Cold launch offline hydrates cached capabilities for the matching Instance.
    const coldStore = createAuthStore({ bridge, now: () => BASE_TIME_MS });
    const booted = await coldStore.initialize();
    expect(booted).toMatchObject({
      status: 'signed_in',
      instanceUrl: 'https://outpost.example.com',
      capabilities: ['mobile_push'],
    });

    // Sign-out wipes mirrored capabilities.
    await coldStore.signOut();
    expect(await bridge.getSharedCapabilities?.()).toBeNull();
  });

  it('ignores mirrored capabilities from a different Instance on cold launch', async () => {
    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord({ instanceUrl: 'https://outpost.example.com' }),
      now: () => BASE_TIME_MS,
    });
    await bridge.setSharedCapabilities?.({
      instanceUrl: 'https://other.example.com',
      capabilities: ['drive_write_etag'],
      serverVersion: '1.0.5',
      updatedAt: new Date(BASE_TIME_MS).toISOString(),
    });

    const store = createAuthStore({ bridge, now: () => BASE_TIME_MS });
    const booted = await store.initialize();
    expect(booted).toMatchObject({
      status: 'signed_in',
      instanceUrl: 'https://outpost.example.com',
      capabilities: [],
    });
  });

  it('reuses a fresh in-memory access token across sequential calls and clears on TTL, expiry, and foreground cache invalidation (#1311)', async () => {
    let clockMs = BASE_TIME_MS;
    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord({
        accessToken: 'at_cached_1',
        accessExpiresAt: new Date(BASE_TIME_MS + 15 * 60 * 1000).toISOString(),
      }),
      now: () => clockMs,
    });
    let nativeReadCalls = 0;
    const wrappedBridge = {
      ...bridge,
      async readCredentials() {
        nativeReadCalls += 1;
        return bridge.readCredentials();
      },
    };
    const store = createAuthStore({
      bridge: wrappedBridge,
      now: () => clockMs,
      accessTokenCacheTtlMs: 30_000,
    });
    await store.initialize();
    nativeReadCalls = 0;

    // First call reads native storage and populates the in-memory access-token cache.
    expect(await store.getAccessToken()).toBe('at_cached_1');
    expect(nativeReadCalls).toBe(1);

    // Sequential calls within TTL reuse the cached access token without KeyStore IPC.
    clockMs += 10_000;
    expect(await store.getAccessToken()).toBe('at_cached_1');
    clockMs += 10_000;
    expect(await store.getAccessToken()).toBe('at_cached_1');
    expect(nativeReadCalls).toBe(1);

    // Foreground resume clears the cache immediately so extension rotations take effect right away.
    await bridge.saveCredentials(
      makeRecord({
        accessToken: 'at_rotated_by_extension',
        accessExpiresAt: new Date(BASE_TIME_MS + 15 * 60 * 1000).toISOString(),
      }),
    );
    store.clearAccessTokenCache();
    expect(await store.getAccessToken()).toBe('at_rotated_by_extension');
    expect(nativeReadCalls).toBe(2);

    // After the short-lived cache TTL elapses, the cache clears and re-reads native storage.
    clockMs += 30_000;
    expect(await store.getAccessToken()).toBe('at_rotated_by_extension');
    expect(nativeReadCalls).toBe(3);

    // Entering the access-token expiry leeway clears the cache immediately even within TTL.
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          token_type: 'Bearer',
          access_token: 'at_after_expiry_refresh',
          refresh_token: 'rt_after_expiry_refresh',
          expires_in: 900,
          family_id: 'oaf_01FAMILY',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    const expiringBridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord({
        accessToken: 'at_expiring_2',
        accessExpiresAt: new Date(BASE_TIME_MS + 70_000).toISOString(),
      }),
      fetchImpl,
      now: () => clockMs,
    });
    let expiringReads = 0;
    const wrappedExpiringBridge = {
      ...expiringBridge,
      async readCredentials() {
        expiringReads += 1;
        return expiringBridge.readCredentials();
      },
    };
    clockMs = BASE_TIME_MS;
    const expiringStore = createAuthStore({
      bridge: wrappedExpiringBridge,
      fetchImpl,
      now: () => clockMs,
      accessTokenCacheTtlMs: 30_000,
    });
    await expiringStore.initialize();
    expiringReads = 0;

    expect(await expiringStore.getAccessToken()).toBe('at_expiring_2');
    expect(expiringReads).toBe(1);

    clockMs = BASE_TIME_MS + 15_000; // within 30s TTL, but 55s left < 60s leeway
    expect(await expiringStore.getAccessToken()).toBe('at_after_expiry_refresh');
    expect(expiringReads).toBe(2);
  });

  it('never caches refreshToken and never reads from or populates cache while pendingAttemptId is non-empty (#1311)', async () => {
    let clockMs = BASE_TIME_MS;
    let failRefresh = true;
    const seenAttemptIds: string[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      const params = new URLSearchParams(String(init?.body ?? ''));
      seenAttemptIds.push(params.get('attempt_id') ?? '');
      if (failRefresh) {
        return new Response(JSON.stringify({ error: 'server_error' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          token_type: 'Bearer',
          access_token: 'at_recovered_pending',
          refresh_token: 'rt_recovered_pending',
          expires_in: 900,
          family_id: 'oaf_01FAMILY',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord({
        accessToken: 'at_with_pending',
        accessExpiresAt: new Date(BASE_TIME_MS + 15 * 60 * 1000).toISOString(),
        pendingAttemptId: 'pending-attempt-99',
      }),
      fetchImpl,
      now: () => clockMs,
    });
    let nativeReadCalls = 0;
    const wrappedBridge = {
      ...bridge,
      async readCredentials() {
        nativeReadCalls += 1;
        return bridge.readCredentials();
      },
    };
    const store = createAuthStore({
      bridge: wrappedBridge,
      fetchImpl,
      now: () => clockMs,
      accessTokenCacheTtlMs: 30_000,
    });
    await store.initialize();
    nativeReadCalls = 0;

    // While pendingAttemptId is non-empty, getAccessToken never populates cache and retries refresh.
    expect(await store.getAccessToken()).toBeNull();
    expect(await store.getAccessToken()).toBeNull();
    expect(nativeReadCalls).toBe(2);
    expect(seenAttemptIds).toEqual(['pending-attempt-99', 'pending-attempt-99']);

    // Once the pending refresh succeeds, subsequent sequential calls populate & hit the cache.
    failRefresh = false;
    expect(await store.getAccessToken()).toBe('at_recovered_pending');
    expect(nativeReadCalls).toBe(3);

    // Next call reads native once to confirm pendingAttemptId is cleared and populates cache.
    expect(await store.getAccessToken()).toBe('at_recovered_pending');
    expect(nativeReadCalls).toBe(4);
    expect(await store.getAccessToken()).toBe('at_recovered_pending');
    expect(nativeReadCalls).toBe(4);

    // refreshToken is never cached: signOut reads the live stored refreshToken from native storage.
    const revokeBodies: string[] = [];
    const revokeFetch: typeof fetch = async (_input, init) => {
      revokeBodies.push(String(init?.body ?? ''));
      return new Response(null, { status: 200 });
    };
    const signOutBridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord({ refreshToken: 'rt_original', accessToken: 'at_cached' }),
      fetchImpl: revokeFetch,
      now: () => clockMs,
    });
    const signOutStore = createAuthStore({
      bridge: signOutBridge,
      fetchImpl: revokeFetch,
      now: () => clockMs,
    });
    await signOutStore.initialize();
    expect(await signOutStore.getAccessToken()).toBe('at_cached');
    // Update stored refreshToken out-of-band; signOut must read fresh refreshToken from native storage.
    await signOutBridge.saveCredentials(
      makeRecord({ refreshToken: 'rt_rotated_elsewhere', accessToken: 'at_cached' }),
    );
    await signOutStore.signOut();
    expect(revokeBodies).toEqual(['client_id=outpost-mobile&token=rt_rotated_elsewhere']);
    // After sign-out, cache is cleared immediately.
    expect(await signOutStore.getAccessToken()).toBeNull();
  });

  it('clears the in-memory access-token cache on refresh, wipe, unreadable recovery, and mid-flight invalidation (#1311)', async () => {
    let clockMs = BASE_TIME_MS;
    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord({ accessToken: 'at_v1' }),
      now: () => clockMs,
    });
    let nativeReadCalls = 0;
    let gateRead: ReturnType<typeof createDeferred<void>> | null = null;
    const wrappedBridge = {
      ...bridge,
      async readCredentials() {
        nativeReadCalls += 1;
        if (gateRead) {
          await gateRead.promise;
        }
        return bridge.readCredentials();
      },
    };
    const wipeEvents: TerminalWipeEvent[] = [];
    const store = createAuthStore({
      bridge: wrappedBridge,
      now: () => clockMs,
      onTerminalWipe: async (event) => {
        wipeEvents.push(event);
      },
    });
    await store.initialize();
    nativeReadCalls = 0;

    // Populate cache.
    expect(await store.getAccessToken()).toBe('at_v1');
    expect(nativeReadCalls).toBe(1);

    // Token refresh clears the cache immediately (even when force: false returns the same token).
    expect((await store.refreshSession({ force: false })).status).toBe('ok');
    expect(await store.getAccessToken()).toBe('at_v1');
    expect(nativeReadCalls).toBe(2);

    // clearLocalCredentials (used during device wipe) clears the cache immediately.
    await store.clearLocalCredentials();
    expect(await store.getAccessToken()).toBeNull();
    expect(nativeReadCalls).toBe(3);

    // Re-sign-in and test mid-flight invalidation does not repopulate stale token into cache.
    await store.setSignedInCredentials(makeRecord({ accessToken: 'at_before_resume' }));
    nativeReadCalls = 0;
    gateRead = createDeferred<void>();
    const inFlight = store.getAccessToken();
    // Simulate foreground resume clearing cache while readCredentials is in flight.
    store.clearAccessTokenCache();
    gateRead.resolve();
    gateRead = null;
    await inFlight;
    // Because cache was invalidated mid-flight, the stale read did NOT populate cache.
    expect(await store.getAccessToken()).toBe('at_before_resume');
    expect(nativeReadCalls).toBe(2);

    // Unreadable credential recovery clears cache and triggers wipe.
    store.clearAccessTokenCache();
    bridge.simulateUnreadable('Key permanently invalidated', 'key_permanently_invalidated');
    expect(await store.getAccessToken()).toBeNull();
    expect(store.state).toEqual({ status: 'signed_out', reason: 'unreadable_credentials' });
    expect(wipeEvents.at(-1)?.reason).toBe('unreadable_credentials');
  });

  it('treats transient Android KeyStore/Keymaster unavailability as non-destructive without wiping (#1311)', async () => {
    const wipeEvents: TerminalWipeEvent[] = [];
    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord({ accessToken: 'at_android_ok' }),
      now: () => BASE_TIME_MS,
    });
    const store = createAuthStore({
      bridge,
      now: () => BASE_TIME_MS,
      onTerminalWipe: async (event) => {
        wipeEvents.push(event);
      },
    });
    await store.initialize();

    bridge.simulateTemporarilyUnavailable(
      'Android Keystore provider temporarily unavailable',
      'keystore_provider_unavailable',
    );
    expect(await store.getAccessToken()).toBeNull();
    expect(store.state.status).toBe('signed_in');
    expect(wipeEvents).toHaveLength(0);
    expect(bridge.peekRecord()?.refreshToken).toBe('rt_initial');

    // Recovery after transient KeyStore HAL error succeeds without re-sign-in.
    bridge.clearTemporarilyUnavailable();
    expect(await store.getAccessToken()).toBe('at_android_ok');
    expect(store.state.status).toBe('signed_in');
    expect(wipeEvents).toHaveLength(0);
  });

  it('never leaves an old access token cached across concurrent signOut, revocation, re-sign-in, or delayed refresh (#1311)', async () => {
    let clockMs = BASE_TIME_MS;

    // 1. signOut holding onBeforeClearCredentials open while getAccessToken runs.
    const beforeClearGate = createDeferred<void>();
    const signOutBridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord({ accessToken: 'at_old_signout' }),
      now: () => clockMs,
    });
    const signOutStore = createAuthStore({
      bridge: signOutBridge,
      now: () => clockMs,
      onBeforeClearCredentials: async () => {
        await beforeClearGate.promise;
      },
    });
    await signOutStore.initialize();
    const pendingSignOut = signOutStore.signOut();
    // Concurrent getAccessToken during the gap reads the old record before clearCredentials runs.
    await signOutStore.getAccessToken();
    beforeClearGate.resolve();
    await pendingSignOut;
    expect(await signOutStore.getAccessToken()).toBeNull();

    // 2. handleExternalRevocation holding onBeforeClearCredentials open while getAccessToken runs.
    const revokeGate = createDeferred<void>();
    const revokeBridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord({ accessToken: 'at_old_revoked' }),
      now: () => clockMs,
    });
    const revokeStore = createAuthStore({
      bridge: revokeBridge,
      now: () => clockMs,
      onBeforeClearCredentials: async () => {
        await revokeGate.promise;
      },
    });
    await revokeStore.initialize();
    const pendingRevoke = revokeStore.handleExternalRevocation('auth_revoked');
    await revokeStore.getAccessToken();
    revokeGate.resolve();
    await pendingRevoke;
    expect(await revokeStore.getAccessToken()).toBeNull();

    // 3. setSignedInCredentials (Instance A -> Instance B) holding onBeforeSaveCredentials open.
    const beforeSaveGate = createDeferred<void>();
    const switchBridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord({
        instanceUrl: 'https://instance-a.example.com',
        accessToken: 'at_instance_a',
      }),
      now: () => clockMs,
    });
    const switchStore = createAuthStore({
      bridge: switchBridge,
      now: () => clockMs,
      onBeforeSaveCredentials: async () => {
        await beforeSaveGate.promise;
      },
    });
    await switchStore.initialize();
    const pendingSwitch = switchStore.setSignedInCredentials(
      makeRecord({
        instanceUrl: 'https://instance-b.example.com',
        familyId: 'oaf_INSTANCE_B',
        accessToken: 'at_instance_b',
      }),
    );
    // Concurrent getAccessToken during onBeforeSaveCredentials must NOT leave Instance A's token cached.
    await switchStore.getAccessToken();
    beforeSaveGate.resolve();
    await pendingSwitch;
    expect(await switchStore.getAccessToken()).toBe('at_instance_b');

    // 4. Delayed bridge.refresh where a concurrent getAccessToken wins readCredentials first.
    const refreshStartGate = createDeferred<void>();
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          token_type: 'Bearer',
          access_token: 'at_rotated_new',
          refresh_token: 'rt_rotated_new',
          expires_in: 900,
          family_id: 'oaf_01FAMILY',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    const raceBridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord({ accessToken: 'at_pre_rotation' }),
      fetchImpl,
      now: () => clockMs,
    });
    const delayedRefreshBridge = {
      ...raceBridge,
      async refresh(opts?: Parameters<typeof raceBridge.refresh>[0]) {
        await refreshStartGate.promise;
        return raceBridge.refresh(opts);
      },
    };
    const raceStore = createAuthStore({
      bridge: delayedRefreshBridge,
      fetchImpl,
      now: () => clockMs,
    });
    await raceStore.initialize();

    const pendingRefresh = raceStore.refreshSession({ force: true, staleAccessToken: 'at_pre_rotation' });
    // Read wins before bridge.refresh takes the native lock -> sees pre-rotation token, must NOT cache it.
    expect(await raceStore.getAccessToken()).toBe('at_pre_rotation');
    refreshStartGate.resolve();
    expect(await pendingRefresh).toMatchObject({ status: 'ok', accessToken: 'at_rotated_new' });
    // After refresh completes, getAccessToken MUST return the rotated token, never the pre-rotation one.
    expect(await raceStore.getAccessToken()).toBe('at_rotated_new');
  });

  it('coalesces concurrent getAccessToken callers arriving mid-refresh into a single refresh (#1311)', async () => {
    const expiredClockMs = BASE_TIME_MS + 20 * 60 * 1000;
    const refreshStarted = createDeferred<void>();
    const releaseRefresh = createDeferred<Response>();
    let httpCalls = 0;

    const fetchImpl: typeof fetch = async () => {
      httpCalls += 1;
      refreshStarted.resolve();
      return releaseRefresh.promise;
    };

    const bridge = createMemoryAuthStoreBridge({
      initialInstallMarker: true,
      initialRecord: makeRecord(),
      fetchImpl,
      now: () => expiredClockMs,
    });
    let nativeReadCalls = 0;
    const wrappedBridge = {
      ...bridge,
      async readCredentials() {
        nativeReadCalls += 1;
        return bridge.readCredentials();
      },
    };
    const store = createAuthStore({
      bridge: wrappedBridge,
      fetchImpl,
      now: () => expiredClockMs,
    });
    await store.initialize();
    nativeReadCalls = 0;

    const p1 = store.getAccessToken();
    await refreshStarted.promise;

    // Additional callers arriving mid-refresh share the same in-flight promise.
    const p2 = store.getAccessToken();
    const p3 = store.getAccessToken();

    releaseRefresh.resolve(
      new Response(
        JSON.stringify({
          token_type: 'Bearer',
          access_token: 'at_shared_refresh',
          refresh_token: 'rt_shared_refresh',
          expires_in: 900,
          family_id: 'oaf_01FAMILY',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const results = await Promise.all([p1, p2, p3]);
    expect(results).toEqual(['at_shared_refresh', 'at_shared_refresh', 'at_shared_refresh']);
    expect(nativeReadCalls).toBe(1);
    expect(httpCalls).toBe(1);
  });
});
