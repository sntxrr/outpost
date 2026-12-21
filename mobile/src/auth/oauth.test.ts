import { createHash } from 'node:crypto';

import * as Device from 'expo-device';
import { Dimensions, Platform } from 'react-native';

import { createMemoryAuthStoreBridge } from '../../modules/outpost-auth-store/src/memory-bridge';
import {
  buildOAuthAuthorizeUrl,
  createPkceChallenge,
  getDefaultDeviceMetadata,
  getOAuthIdentityConfig,
  isGenericAndroidDeviceName,
  sanitizeDeviceName,
  signInWithBrowserOAuth,
} from './oauth';
import { createAuthStore } from './store';

const BASE_TIME_MS = Date.parse('2026-12-19T12:00:00.000Z');

describe('OAuth identity, PKCE, and device metadata', () => {
  it('loads client_id, scopes, and dev/prod redirect URIs from mobile/identity.manifest.json', () => {
    const dev = getOAuthIdentityConfig('development');
    expect(dev.clientId).toBe('outpost-mobile');
    expect(dev.scopes).toEqual(['workspace:read', 'workspace:write', 'offline_access']);
    expect(dev.redirectUri).toBe('com.tumbleweedlabs.outpost.dev:/oauth/callback');
    expect(dev.scopes).not.toContain('admin');
    expect(dev.scopes).not.toContain('dav');

    const prod = getOAuthIdentityConfig('production');
    expect(prod.clientId).toBe('outpost-mobile');
    expect(prod.redirectUri).toBe('com.tumbleweedlabs.outpost:/oauth/callback');
  });

  it('sanitizes device_name by stripping control characters, collapsing whitespace, and bounding UTF-8 bytes', () => {
    expect(sanitizeDeviceName('  Andrew’s\u0000\n\t  iPhone\u200B  16 Pro  ')).toBe(
      'Andrew’s iPhone 16 Pro',
    );
    const oversized = 'A'.repeat(200);
    expect(Buffer.byteLength(sanitizeDeviceName(oversized), 'utf8')).toBeLessThanOrEqual(128);
  });

  it('computes a valid RFC 7636 S256 PKCE code challenge (43-char base64url SHA-256)', async () => {
    const verifier = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~';
    const expectedChallenge = createHash('sha256')
      .update(verifier, 'ascii')
      .digest('base64url');

    const challenge = await createPkceChallenge(verifier);
    expect(challenge).toBe(expectedChallenge);
    expect(challenge).toHaveLength(43);
  });

  it('builds an HTTPS /api/v1/oauth/authorize URL carrying PKCE, protocol revision, and sanitized device metadata', () => {
    const identity = getOAuthIdentityConfig('development');
    const url = buildOAuthAuthorizeUrl({
      instanceUrl: 'https://outpost.example.com/',
      identity,
      state: 'state_abc123',
      codeChallenge: 'challenge_xyz789',
      protocolRevision: 1,
      deviceName: 'Pixel\n9 Pro',
      devicePlatform: 'Android',
      appVersion: '0.1.0',
    });

    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe('https://outpost.example.com/api/v1/oauth/authorize');
    expect(parsed.searchParams.get('response_type')).toBe('code');
    expect(parsed.searchParams.get('client_id')).toBe('outpost-mobile');
    expect(parsed.searchParams.get('redirect_uri')).toBe(
      'com.tumbleweedlabs.outpost.dev:/oauth/callback',
    );
    expect(parsed.searchParams.get('scope')).toBe('workspace:read workspace:write offline_access');
    expect(parsed.searchParams.get('state')).toBe('state_abc123');
    expect(parsed.searchParams.get('code_challenge')).toBe('challenge_xyz789');
    expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
    expect(parsed.searchParams.get('mobile_protocol_revision')).toBe('1');
    expect(parsed.searchParams.get('device_name')).toBe('Pixel 9 Pro');
    expect(parsed.searchParams.get('device_platform')).toBe('android');
    expect(parsed.searchParams.get('app_version')).toBe('0.1.0');
  });

  it('replaces generic Android emulator names like sdk_gphone64_arm64 with readable model or form-factor names', () => {
    expect(isGenericAndroidDeviceName('sdk_gphone64_arm64')).toBe(true);
    expect(isGenericAndroidDeviceName('sdk_tablet_x86_64')).toBe(true);
    expect(isGenericAndroidDeviceName('gphone64_arm64')).toBe(true);
    expect(isGenericAndroidDeviceName('Pixel Tablet')).toBe(false);
    expect(isGenericAndroidDeviceName('Pixel 9 Pro')).toBe(false);

    const originalOS = Platform.OS;
    const mutableDevice = Device as {
      deviceName: string | null;
      modelName: string | null;
      deviceType: Device.DeviceType | null;
    };
    const origDeviceName = mutableDevice.deviceName;
    const origModelName = mutableDevice.modelName;
    const origDeviceType = mutableDevice.deviceType;
    const dimSpy = jest.spyOn(Dimensions, 'get');

    try {
      Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });

      // Raw emulator codename in both deviceName and modelName on tablet -> "Android Tablet".
      mutableDevice.deviceName = 'sdk_gphone64_arm64';
      mutableDevice.modelName = 'sdk_gphone64_arm64';
      mutableDevice.deviceType = Device.DeviceType.TABLET;
      expect(getDefaultDeviceMetadata().deviceName).toBe('Android Tablet');

      // Unknown deviceType falls back to window short side >= 600pt for tablet detection.
      mutableDevice.deviceType = null;
      dimSpy.mockReturnValue({ width: 1280, height: 800, scale: 2, fontScale: 1 });
      expect(getDefaultDeviceMetadata().deviceName).toBe('Android Tablet');

      // Phone emulator -> "Android Phone".
      mutableDevice.deviceType = Device.DeviceType.PHONE;
      expect(getDefaultDeviceMetadata().deviceName).toBe('Android Phone');

      // Readable modelName wins when deviceName is a raw emulator codename.
      mutableDevice.deviceName = 'sdk_gphone64_arm64';
      mutableDevice.modelName = 'Pixel Tablet';
      mutableDevice.deviceType = Device.DeviceType.TABLET;
      expect(getDefaultDeviceMetadata().deviceName).toBe('Pixel Tablet');

      // Real user-facing Android deviceName passes through untouched.
      mutableDevice.deviceName = "Maya's Pixel 9";
      mutableDevice.modelName = 'Pixel 9';
      mutableDevice.deviceType = Device.DeviceType.PHONE;
      expect(getDefaultDeviceMetadata().deviceName).toBe("Maya's Pixel 9");

      // iOS tablet fallback uses "iPad".
      Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
      mutableDevice.deviceName = null;
      mutableDevice.modelName = null;
      mutableDevice.deviceType = Device.DeviceType.TABLET;
      expect(getDefaultDeviceMetadata().deviceName).toBe('iPad');
    } finally {
      Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS });
      mutableDevice.deviceName = origDeviceName;
      mutableDevice.modelName = origModelName;
      mutableDevice.deviceType = origDeviceType;
      dimSpy.mockRestore();
    }
  });
});

describe('signInWithBrowserOAuth', () => {
  it('refuses http:// Instance URLs without opening the browser or sending requests', async () => {
    const bridge = createMemoryAuthStoreBridge({ initialInstallMarker: true, now: () => BASE_TIME_MS });
    const store = createAuthStore({ bridge, now: () => BASE_TIME_MS });
    const openAuthSession = jest.fn();
    const fetchMock = jest.fn();

    const result = await signInWithBrowserOAuth({
      instanceUrl: 'http://outpost.example.com',
      store,
      openAuthSessionImpl: openAuthSession,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.code).toBe('insecure_http');
    }
    expect(openAuthSession).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('completes Authorization Code + PKCE, verifies state, exchanges the code, and saves credentials via store.ts', async () => {
    const bridge = createMemoryAuthStoreBridge({ initialInstallMarker: true, now: () => BASE_TIME_MS });
    const store = createAuthStore({ bridge, now: () => BASE_TIME_MS });
    const identity = getOAuthIdentityConfig('development');

    let capturedAuthorizeUrl = '';
    const tokenRequests: { url: string; headers: Record<string, string>; body: URLSearchParams }[] = [];

    const result = await signInWithBrowserOAuth({
      instanceUrl: 'https://outpost.example.com',
      store,
      identity,
      now: () => BASE_TIME_MS,
      deviceMetadata: {
        deviceName: 'iPhone 16 Pro',
        devicePlatform: 'ios',
        appVersion: '0.1.0',
      },
      sessionMetadata: {
        capabilities: ['mobile_oauth', 'mobile_pairing'],
        protocolStatus: 'compatible',
      },
      openAuthSessionImpl: async (authorizeUrl, redirectUri) => {
        capturedAuthorizeUrl = authorizeUrl;
        const parsedAuth = new URL(authorizeUrl);
        const state = parsedAuth.searchParams.get('state') ?? '';
        expect(redirectUri).toBe('com.tumbleweedlabs.outpost.dev:/oauth/callback');
        return {
          type: 'success',
          url: `${redirectUri}?code=code_valid_12345&state=${encodeURIComponent(state)}&iss=${encodeURIComponent('https://outpost.example.com')}`,
        };
      },
      fetchImpl: async (input, init) => {
        const body = new URLSearchParams(String(init?.body ?? ''));
        tokenRequests.push({
          url: String(input),
          headers: Object.fromEntries(new Headers(init?.headers).entries()),
          body,
        });
        return new Response(
          JSON.stringify({
            access_token: 'at_fresh_pkce',
            refresh_token: 'rt_fresh_pkce',
            token_type: 'Bearer',
            expires_in: 900,
            scope: 'workspace:read workspace:write offline_access',
            family_id: 'oaf_01PKCE',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    expect(result.status).toBe('signed_in');
    expect(tokenRequests).toHaveLength(1);
    const req = tokenRequests[0]!;
    expect(req.url).toBe('https://outpost.example.com/api/v1/oauth/token');
    expect(req.headers['x-outpost-mobile-protocol']).toBe('1');
    expect(req.body.get('grant_type')).toBe('authorization_code');
    expect(req.body.get('client_id')).toBe('outpost-mobile');
    expect(req.body.get('code')).toBe('code_valid_12345');
    expect(req.body.get('redirect_uri')).toBe('com.tumbleweedlabs.outpost.dev:/oauth/callback');
    expect(req.body.get('device_name')).toBe('iPhone 16 Pro');
    expect(req.body.get('device_platform')).toBe('ios');
    expect(req.body.get('app_version')).toBe('0.1.0');

    // Verify PKCE verifier matches the challenge sent on /authorize
    const sentChallenge = new URL(capturedAuthorizeUrl).searchParams.get('code_challenge');
    const sentVerifier = req.body.get('code_verifier') ?? '';
    expect(await createPkceChallenge(sentVerifier)).toBe(sentChallenge);

    // Credentials persisted via OutpostAuthStore
    expect(bridge.peekRecord()).toEqual({
      instanceUrl: 'https://outpost.example.com',
      clientId: 'outpost-mobile',
      familyId: 'oaf_01PKCE',
      refreshToken: 'rt_fresh_pkce',
      accessToken: 'at_fresh_pkce',
      accessExpiresAt: new Date(BASE_TIME_MS + 900 * 1000).toISOString(),
      pendingAttemptId: null,
    });
    expect(store.state).toEqual({
      status: 'signed_in',
      instanceUrl: 'https://outpost.example.com',
      familyId: 'oaf_01PKCE',
      protocolStatus: 'compatible',
      capabilities: ['mobile_oauth', 'mobile_pairing'],
    });
  });

  it('rejects callback redirects with a mismatched OAuth state parameter without calling /token', async () => {
    const bridge = createMemoryAuthStoreBridge({ initialInstallMarker: true, now: () => BASE_TIME_MS });
    const store = createAuthStore({ bridge, now: () => BASE_TIME_MS });
    const fetchMock = jest.fn();

    const result = await signInWithBrowserOAuth({
      instanceUrl: 'https://outpost.example.com',
      store,
      identity: getOAuthIdentityConfig('development'),
      openAuthSessionImpl: async (_url, redirectUri) => ({
        type: 'success',
        url: `${redirectUri}?code=stolen_code&state=wrong_state`,
      }),
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result.status).toBe('error');
    if (result.status === 'error') {
      expect(result.code).toBe('state_mismatch');
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(bridge.peekRecord()).toBeNull();
  });

  it('rejects callback redirects with a missing or mismatched RFC 9207 iss parameter and honors advertised expectedIssuer', async () => {
    const bridge = createMemoryAuthStoreBridge({ initialInstallMarker: true, now: () => BASE_TIME_MS });
    const store = createAuthStore({ bridge, now: () => BASE_TIME_MS });
    const fetchMock = jest.fn();

    const mismatched = await signInWithBrowserOAuth({
      instanceUrl: 'https://outpost.example.com',
      store,
      identity: getOAuthIdentityConfig('development'),
      openAuthSessionImpl: async (authorizeUrl, redirectUri) => {
        const state = new URL(authorizeUrl).searchParams.get('state') ?? '';
        return {
          type: 'success',
          url: `${redirectUri}?code=code_123&state=${encodeURIComponent(state)}&iss=${encodeURIComponent('https://evil.example.com')}`,
        };
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(mismatched.status).toBe('error');
    if (mismatched.status === 'error') {
      expect(mismatched.code).toBe('issuer_mismatch');
    }

    // Missing iss MUST also be rejected (RFC 9207)
    const missingIss = await signInWithBrowserOAuth({
      instanceUrl: 'https://outpost.example.com',
      store,
      identity: getOAuthIdentityConfig('development'),
      openAuthSessionImpl: async (authorizeUrl, redirectUri) => {
        const state = new URL(authorizeUrl).searchParams.get('state') ?? '';
        return {
          type: 'success',
          url: `${redirectUri}?code=code_123&state=${encodeURIComponent(state)}`,
        };
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(missingIss.status).toBe('error');
    if (missingIss.status === 'error') {
      expect(missingIss.code).toBe('issuer_mismatch');
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // Alias host matches expectedIssuer advertised by /api/v1/meta
    const aliasResult = await signInWithBrowserOAuth({
      instanceUrl: 'https://mac.tailnet.ts.net:5200',
      expectedIssuer: 'https://outpost.example.com',
      store,
      identity: getOAuthIdentityConfig('development'),
      now: () => BASE_TIME_MS,
      openAuthSessionImpl: async (authorizeUrl, redirectUri) => {
        const state = new URL(authorizeUrl).searchParams.get('state') ?? '';
        return {
          type: 'success',
          url: `${redirectUri}?code=code_alias&state=${encodeURIComponent(state)}&iss=${encodeURIComponent('https://outpost.example.com')}`,
        };
      },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            access_token: 'at_alias',
            refresh_token: 'rt_alias',
            token_type: 'Bearer',
            expires_in: 900,
            family_id: 'oaf_01ALIAS',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    expect(aliasResult.status).toBe('signed_in');
  });

  it('handles user cancellation from browser dismissal and from access_denied redirect', async () => {
    const bridge = createMemoryAuthStoreBridge({ initialInstallMarker: true, now: () => BASE_TIME_MS });
    const store = createAuthStore({ bridge, now: () => BASE_TIME_MS });

    const dismissed = await signInWithBrowserOAuth({
      instanceUrl: 'https://outpost.example.com',
      store,
      identity: getOAuthIdentityConfig('development'),
      openAuthSessionImpl: async () => ({ type: 'cancel' }),
    });
    expect(dismissed.status).toBe('cancelled');

    const denied = await signInWithBrowserOAuth({
      instanceUrl: 'https://outpost.example.com',
      store,
      identity: getOAuthIdentityConfig('development'),
      openAuthSessionImpl: async (authorizeUrl, redirectUri) => {
        const state = new URL(authorizeUrl).searchParams.get('state') ?? '';
        return {
          type: 'success',
          url: `${redirectUri}?error=access_denied&state=${encodeURIComponent(state)}&iss=${encodeURIComponent('https://outpost.example.com')}`,
        };
      },
    });
    expect(denied.status).toBe('cancelled');
  });

  it('surfaces app_too_old from redirect or token exchange without wiping credentials', async () => {
    const bridge = createMemoryAuthStoreBridge({ initialInstallMarker: true, now: () => BASE_TIME_MS });
    const store = createAuthStore({ bridge, now: () => BASE_TIME_MS });

    const fromRedirect = await signInWithBrowserOAuth({
      instanceUrl: 'https://outpost.example.com',
      store,
      identity: getOAuthIdentityConfig('development'),
      openAuthSessionImpl: async (authorizeUrl, redirectUri) => {
        const state = new URL(authorizeUrl).searchParams.get('state') ?? '';
        return {
          type: 'success',
          url: `${redirectUri}?error=app_too_old&min_mobile_protocol_revision=4&state=${encodeURIComponent(state)}&iss=${encodeURIComponent('https://outpost.example.com')}`,
        };
      },
    });
    expect(fromRedirect.status).toBe('app_too_old');
    if (fromRedirect.status === 'app_too_old') {
      expect(fromRedirect.minMobileProtocolRevision).toBe(4);
    }

    const fromToken = await signInWithBrowserOAuth({
      instanceUrl: 'https://outpost.example.com',
      store,
      identity: getOAuthIdentityConfig('development'),
      openAuthSessionImpl: async (authorizeUrl, redirectUri) => {
        const state = new URL(authorizeUrl).searchParams.get('state') ?? '';
        return {
          type: 'success',
          url: `${redirectUri}?code=code_123&state=${encodeURIComponent(state)}&iss=${encodeURIComponent('https://outpost.example.com')}`,
        };
      },
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            error: 'app_too_old',
            min_mobile_protocol_revision: 5,
          }),
          { status: 426, headers: { 'Content-Type': 'application/json' } },
        ),
    });
    expect(fromToken.status).toBe('app_too_old');
    if (fromToken.status === 'app_too_old') {
      expect(fromToken.minMobileProtocolRevision).toBe(5);
    }
  });
});
