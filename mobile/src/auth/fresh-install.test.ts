import type {
  NativeAuthStoreBridge,
  NativeCredentialReadResult,
  NativeSignInMarker,
} from '../../modules/outpost-auth-store/src/types';
import type { AuthCredentialRecord } from '../core/contracts';
import { runFreshInstallCheck } from './fresh-install';

interface StubBridgeState {
  installMarker: boolean;
  readResult: NativeCredentialReadResult;
  signInMarker: NativeSignInMarker;
  events: string[];
}

function createStubBridge(initial: Partial<StubBridgeState> = {}): {
  bridge: NativeAuthStoreBridge;
  state: StubBridgeState;
} {
  const state: StubBridgeState = {
    installMarker: initial.installMarker ?? false,
    readResult: initial.readResult ?? { status: 'empty' },
    signInMarker: initial.signInMarker ?? { signedIn: false },
    events: [],
  };

  const bridge: NativeAuthStoreBridge = {
    async readCredentials() {
      state.events.push('readCredentials');
      return state.readResult;
    },
    async saveCredentials(record) {
      state.events.push('saveCredentials');
      state.readResult = { status: 'ok', record };
      state.signInMarker = {
        signedIn: true,
        instanceUrl: record.instanceUrl,
        familyId: record.familyId,
      };
    },
    async clearCredentials() {
      state.events.push('clearCredentials');
      state.readResult = { status: 'empty' };
      state.signInMarker = { signedIn: false };
    },
    async refresh() {
      return { status: 'no_credentials' };
    },
    async getSignInMarker() {
      return state.signInMarker;
    },
    async hasInstallMarker() {
      state.events.push('hasInstallMarker');
      return state.installMarker;
    },
    async writeInstallMarker() {
      state.events.push('writeInstallMarker');
      state.installMarker = true;
    },
  };

  return { bridge, state };
}

const SAMPLE_RECORD: AuthCredentialRecord = {
  instanceUrl: 'https://outpost.example.com/',
  clientId: 'outpost-mobile',
  familyId: 'oaf_01TESTFAMILY',
  refreshToken: 'rt_leftover_secret_value',
  accessToken: 'at_expired_value',
  accessExpiresAt: '2026-01-01T00:00:00Z',
  pendingAttemptId: null,
};

describe('runFreshInstallCheck', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('clears leftover credentials and sign-in marker before best-effort POST /api/v1/oauth/revoke, then writes install marker', async () => {
    const { bridge, state } = createStubBridge({
      installMarker: false,
      readResult: { status: 'ok', record: SAMPLE_RECORD },
      signInMarker: {
        signedIn: true,
        instanceUrl: SAMPLE_RECORD.instanceUrl,
        familyId: SAMPLE_RECORD.familyId,
      },
    });

    const revokeCalls: {
      url: string;
      method: string;
      contentType: string | null;
      authorization: string | null;
      body: string;
    }[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      state.events.push('fetch:revoke');
      // Credentials must already be cleared locally before hitting the network.
      expect(state.readResult).toEqual({ status: 'empty' });
      expect(state.signInMarker.signedIn).toBe(false);

      const headers = new Headers(init?.headers);
      revokeCalls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        contentType: headers.get('Content-Type'),
        authorization: headers.get('Authorization'),
        body: String(init?.body ?? ''),
      });
      return new Response(null, { status: 200 });
    };

    const result = await runFreshInstallCheck({ bridge, fetchImpl });

    expect(result).toEqual({
      wasFreshInstall: true,
      cleanedUpLeftoverCredentials: true,
      revokeOutcome: 'revoked',
      leftoverInstanceUrl: SAMPLE_RECORD.instanceUrl,
      leftoverFamilyId: SAMPLE_RECORD.familyId,
    });
    expect(state.installMarker).toBe(true);
    expect(state.readResult).toEqual({ status: 'empty' });
    expect(state.signInMarker).toEqual({ signedIn: false });
    expect(state.events).toEqual([
      'hasInstallMarker',
      'readCredentials',
      'clearCredentials',
      'fetch:revoke',
      'writeInstallMarker',
    ]);
    expect(revokeCalls).toHaveLength(1);
    expect(revokeCalls[0]).toEqual({
      url: 'https://outpost.example.com/api/v1/oauth/revoke',
      method: 'POST',
      contentType: 'application/x-www-form-urlencoded',
      authorization: null,
      body: 'client_id=outpost-mobile&token=rt_leftover_secret_value',
    });
  });

  it('starts signed out and writes the install marker even when revoke fails offline', async () => {
    const { bridge, state } = createStubBridge({
      installMarker: false,
      readResult: { status: 'ok', record: SAMPLE_RECORD },
      signInMarker: { signedIn: true, instanceUrl: SAMPLE_RECORD.instanceUrl },
    });

    const fetchImpl: typeof fetch = async () => {
      throw new Error('Network unreachable');
    };

    const result = await runFreshInstallCheck({ bridge, fetchImpl });

    expect(result).toEqual({
      wasFreshInstall: true,
      cleanedUpLeftoverCredentials: true,
      revokeOutcome: 'failed',
      leftoverInstanceUrl: SAMPLE_RECORD.instanceUrl,
      leftoverFamilyId: SAMPLE_RECORD.familyId,
    });
    expect(state.readResult).toEqual({ status: 'empty' });
    expect(state.signInMarker.signedIn).toBe(false);
    expect(state.installMarker).toBe(true);
  });

  it('clears unreadable leftover credentials and writes install marker without attempting network revoke', async () => {
    const { bridge, state } = createStubBridge({
      installMarker: false,
      readResult: { status: 'unreadable', message: 'AEAD tag mismatch', code: 'decrypt_failed' },
      signInMarker: { signedIn: true },
    });

    const fetchMock = jest.fn();
    const result = await runFreshInstallCheck({
      bridge,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result).toEqual({
      wasFreshInstall: true,
      cleanedUpLeftoverCredentials: true,
      revokeOutcome: 'skipped',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.readResult).toEqual({ status: 'empty' });
    expect(state.signInMarker.signedIn).toBe(false);
    expect(state.installMarker).toBe(true);
  });

  it('refuses to send leftover refresh tokens over non-loopback cleartext http://', async () => {
    const { bridge, state } = createStubBridge({
      installMarker: false,
      readResult: {
        status: 'ok',
        record: { ...SAMPLE_RECORD, instanceUrl: 'http://insecure.example.com' },
      },
      signInMarker: { signedIn: true },
    });

    const fetchMock = jest.fn();
    const result = await runFreshInstallCheck({
      bridge,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result).toEqual({
      wasFreshInstall: true,
      cleanedUpLeftoverCredentials: true,
      revokeOutcome: 'skipped_invalid_url',
      leftoverInstanceUrl: 'http://insecure.example.com',
      leftoverFamilyId: SAMPLE_RECORD.familyId,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.readResult).toEqual({ status: 'empty' });
    expect(state.installMarker).toBe(true);
  });

  it('writes the install marker on clean first launch with no leftover credentials', async () => {
    const { bridge, state } = createStubBridge({
      installMarker: false,
      readResult: { status: 'empty' },
    });

    const fetchMock = jest.fn();
    const result = await runFreshInstallCheck({
      bridge,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result).toEqual({
      wasFreshInstall: true,
      cleanedUpLeftoverCredentials: false,
      revokeOutcome: 'skipped',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.installMarker).toBe(true);
  });

  it('is a no-op when the install marker is already present', async () => {
    const { bridge, state } = createStubBridge({
      installMarker: true,
      readResult: { status: 'ok', record: SAMPLE_RECORD },
      signInMarker: { signedIn: true, instanceUrl: SAMPLE_RECORD.instanceUrl },
    });

    const fetchMock = jest.fn();
    const result = await runFreshInstallCheck({
      bridge,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result).toEqual({
      wasFreshInstall: false,
      cleanedUpLeftoverCredentials: false,
      revokeOutcome: 'skipped',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.events).toEqual(['hasInstallMarker']);
    expect(state.readResult).toEqual({ status: 'ok', record: SAMPLE_RECORD });
  });

  it('bounds hung revoke requests with a timeout so fresh-install launch never hangs', async () => {
    jest.useFakeTimers();

    const { bridge, state } = createStubBridge({
      installMarker: false,
      readResult: { status: 'ok', record: SAMPLE_RECORD },
    });

    const fetchImpl: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new Error('Request aborted'));
        });
      });

    const checkPromise = runFreshInstallCheck({
      bridge,
      fetchImpl,
      revokeTimeoutMs: 3_000,
    });

    await jest.advanceTimersByTimeAsync(3_000);
    const result = await checkPromise;

    expect(result).toEqual({
      wasFreshInstall: true,
      cleanedUpLeftoverCredentials: true,
      revokeOutcome: 'failed',
      leftoverInstanceUrl: SAMPLE_RECORD.instanceUrl,
      leftoverFamilyId: SAMPLE_RECORD.familyId,
    });
    expect(state.installMarker).toBe(true);
  });

  it('defers cleanup without deleting or writing install marker when storage is temporarily locked', async () => {
    const { bridge, state } = createStubBridge({
      installMarker: false,
      readResult: {
        status: 'temporarily_unavailable',
        code: 'keychain_-25308',
        message: 'Keychain locked before first unlock',
      },
      signInMarker: { signedIn: true },
    });

    const fetchMock = jest.fn();
    const result = await runFreshInstallCheck({
      bridge,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result).toEqual({
      wasFreshInstall: true,
      cleanedUpLeftoverCredentials: false,
      revokeOutcome: 'skipped',
      deferred: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.installMarker).toBe(false);
    expect(state.signInMarker.signedIn).toBe(true);
  });
});
