import { createMemoryAuthStoreBridge } from '../../modules/outpost-auth-store/src/memory-bridge';
import type { AppProtocolPolicy } from './compatibility';
import {
  isPairingPayloadExpired,
  parseMobilePairingPayload,
  redeemMobilePairingQr,
} from './pairing';
import { createAuthStore } from './store';

const BASE_TIME_MS = Date.parse('2026-12-19T12:00:00.000Z');
const FUTURE_EXPIRES_AT = new Date(BASE_TIME_MS + 90 * 1000).toISOString();
const PAST_EXPIRES_AT = new Date(BASE_TIME_MS - 1_000).toISOString();

function makeQrJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    instance_url: 'https://outpost.example.com',
    code: 'op_pair_singleuse_0123456789abcdef',
    expires_at: FUTURE_EXPIRES_AT,
    ...overrides,
  });
}

function makeMetaResponse(overrides: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      instance_name: 'Birklid Family Outpost',
      server_version: '1.1.0',
      api_version: '1',
      min_client_api_version: '1',
      mobile_protocol_revision: 1,
      min_mobile_protocol_revision: 1,
      warn_mobile_protocol_revision: 1,
      capabilities: ['mobile_oauth', 'mobile_pairing', 'unified_devices'],
      initialized: true,
      login_modes: ['built_in'],
      forgot_password_enabled: false,
      registration_mode: 'invite_only',
      oidc: { available: false },
      oauth: {
        authorization_endpoint: 'https://outpost.example.com/api/v1/oauth/authorize',
        token_endpoint: 'https://outpost.example.com/api/v1/oauth/token',
        revocation_endpoint: 'https://outpost.example.com/api/v1/oauth/revoke',
      },
      insecure_http_warning: false,
      ...overrides,
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('parseMobilePairingPayload', () => {
  it('parses a valid version 1 Mobile Pairing JSON payload over https://', () => {
    const result = parseMobilePairingPayload(makeQrJson(), { now: () => BASE_TIME_MS });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload).toEqual({
        version: 1,
        instanceUrl: 'https://outpost.example.com',
        code: 'op_pair_singleuse_0123456789abcdef',
        expiresAt: FUTURE_EXPIRES_AT,
        expiresAtMs: Date.parse(FUTURE_EXPIRES_AT),
      });
      expect(isPairingPayloadExpired(result.payload, BASE_TIME_MS)).toBe(false);
    }
  });

  it('refuses http:// instance_url in QR payloads with a clear HTTPS explanation', () => {
    const result = parseMobilePairingPayload(
      makeQrJson({ instance_url: 'http://outpost.example.com' }),
      { now: () => BASE_TIME_MS },
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('insecure_http');
      expect(result.message).toMatch(/https/i);
    }
  });

  it('rejects OS-routed URLs, deep links, invalid JSON, unsupported versions, and malformed fields', () => {
    const invalidInputs = [
      'https://outpost.example.com/pair?code=abc',
      'com.tumbleweedlabs.outpost:/pair?code=abc',
      'not-json',
      '[]',
      makeQrJson({ version: 2 }),
      makeQrJson({ version: '1' }),
      makeQrJson({ code: '' }),
      makeQrJson({ code: 'has spaces inside' }),
      makeQrJson({ code: 'a'.repeat(257) }),
      makeQrJson({ expires_at: 'not-a-timestamp' }),
      makeQrJson({ instance_url: 'ftp://outpost.example.com' }),
    ];

    for (const raw of invalidInputs) {
      const result = parseMobilePairingPayload(raw, { now: () => BASE_TIME_MS });
      expect(result.ok).toBe(false);
    }
  });

  it('lets the server decide expiry by default (clock-skew safe) and supports opt-in local expiry check', () => {
    const defaultResult = parseMobilePairingPayload(makeQrJson({ expires_at: PAST_EXPIRES_AT }), {
      now: () => BASE_TIME_MS,
    });
    expect(defaultResult.ok).toBe(true);
    if (defaultResult.ok) {
      expect(isPairingPayloadExpired(defaultResult.payload, BASE_TIME_MS)).toBe(true);
    }

    const strictLocalResult = parseMobilePairingPayload(
      makeQrJson({ expires_at: PAST_EXPIRES_AT }),
      { now: () => BASE_TIME_MS, checkLocalExpiry: true },
    );
    expect(strictLocalResult.ok).toBe(false);
    if (!strictLocalResult.ok) {
      expect(strictLocalResult.reason).toBe('expired');
      expect(strictLocalResult.message).toMatch(/expired/i);
    }
  });
});

describe('redeemMobilePairingQr', () => {
  it('checks /api/v1/meta first, redeems directly over HTTPS, and saves tokens plus capabilities via store.ts', async () => {
    const bridge = createMemoryAuthStoreBridge({ initialInstallMarker: true, now: () => BASE_TIME_MS });
    const store = createAuthStore({ bridge, now: () => BASE_TIME_MS });

    const requests: { url: string; method: string; headers: Record<string, string>; body?: Record<string, unknown> }[] =
      [];

    const result = await redeemMobilePairingQr({
      rawQrData: makeQrJson(),
      store,
      now: () => BASE_TIME_MS,
      deviceMetadata: {
        deviceName: 'Pixel 9',
        devicePlatform: 'android',
        appVersion: '0.1.0',
      },
      fetchImpl: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const headers = Object.fromEntries(new Headers(init?.headers).entries());
        if (url.endsWith('/api/v1/meta')) {
          requests.push({ url, method, headers });
          return makeMetaResponse({ warn_mobile_protocol_revision: 2 });
        }
        requests.push({
          url,
          method,
          headers,
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        });
        return new Response(
          JSON.stringify({
            access_token: 'at_paired_1',
            refresh_token: 'rt_paired_1',
            token_type: 'Bearer',
            expires_in: 900,
            scope: 'workspace:read workspace:write offline_access',
            family_id: 'oaf_01PAIRED',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    expect(result.status).toBe('signed_in');
    expect(requests).toHaveLength(2);
    expect(requests[0]?.url).toBe('https://outpost.example.com/api/v1/meta');
    expect(requests[1]?.url).toBe('https://outpost.example.com/api/v1/auth/mobile-pairing/exchange');
    expect(requests[1]?.headers['x-outpost-mobile-protocol']).toBe('1');
    expect(requests[1]?.body).toEqual({
      code: 'op_pair_singleuse_0123456789abcdef',
      device_name: 'Pixel 9',
      device_platform: 'android',
      app_version: '0.1.0',
      mobile_protocol_revision: 1,
    });

    expect(bridge.peekRecord()).toEqual({
      instanceUrl: 'https://outpost.example.com',
      clientId: 'outpost-mobile',
      familyId: 'oaf_01PAIRED',
      refreshToken: 'rt_paired_1',
      accessToken: 'at_paired_1',
      accessExpiresAt: new Date(BASE_TIME_MS + 900 * 1000).toISOString(),
      pendingAttemptId: null,
    });
    expect(store.state).toEqual({
      status: 'signed_in',
      instanceUrl: 'https://outpost.example.com',
      familyId: 'oaf_01PAIRED',
      protocolStatus: 'warn_app_update_soon',
      capabilities: ['mobile_oauth', 'mobile_pairing', 'unified_devices'],
    });
  });

  it('stops at server_too_old during pre-redemption /api/v1/meta check without consuming the pairing code', async () => {
    const bridge = createMemoryAuthStoreBridge({ initialInstallMarker: true, now: () => BASE_TIME_MS });
    const store = createAuthStore({ bridge, now: () => BASE_TIME_MS });
    const requestedUrls: string[] = [];

    const policy: AppProtocolPolicy = {
      protocolRevision: 3,
      minServerProtocolRevision: 2,
      warnServerProtocolRevision: 3,
      minRequiredServerVersion: '1.3.0',
    };

    const result = await redeemMobilePairingQr({
      rawQrData: makeQrJson(),
      store,
      protocolPolicy: policy,
      now: () => BASE_TIME_MS,
      fetchImpl: async (input) => {
        requestedUrls.push(String(input));
        return makeMetaResponse({
          server_version: '1.1.0',
          mobile_protocol_revision: 1,
          min_mobile_protocol_revision: 1,
          warn_mobile_protocol_revision: 1,
        });
      },
    });

    expect(result.status).toBe('server_too_old');
    if (result.status === 'server_too_old') {
      expect(result.requiredServerVersion).toBe('1.3.0');
      expect(result.serverVersion).toBe('1.1.0');
    }
    expect(requestedUrls).toEqual(['https://outpost.example.com/api/v1/meta']);
    expect(bridge.peekRecord()).toBeNull();
  });

  it('refuses http:// QR payloads without making any network request', async () => {
    const bridge = createMemoryAuthStoreBridge({ initialInstallMarker: true, now: () => BASE_TIME_MS });
    const store = createAuthStore({ bridge, now: () => BASE_TIME_MS });
    const fetchMock = jest.fn();

    const result = await redeemMobilePairingQr({
      rawQrData: makeQrJson({ instance_url: 'http://outpost.example.com' }),
      store,
      now: () => BASE_TIME_MS,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result.status).toBe('invalid_payload');
    if (result.status === 'invalid_payload') {
      expect(result.reason).toBe('insecure_http');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns app_too_old on HTTP 426 without wiping stored data', async () => {
    const bridge = createMemoryAuthStoreBridge({ initialInstallMarker: true, now: () => BASE_TIME_MS });
    const store = createAuthStore({ bridge, now: () => BASE_TIME_MS });

    const result = await redeemMobilePairingQr({
      rawQrData: makeQrJson(),
      store,
      now: () => BASE_TIME_MS,
      fetchImpl: async (input) => {
        if (String(input).endsWith('/api/v1/meta')) {
          return makeMetaResponse();
        }
        return new Response(
          JSON.stringify({
            code: 'app_too_old',
            detail: 'mobile app protocol revision is no longer supported; please update the app',
            min_mobile_protocol_revision: 3,
          }),
          { status: 426, headers: { 'Content-Type': 'application/problem+json' } },
        );
      },
    });

    expect(result.status).toBe('app_too_old');
    if (result.status === 'app_too_old') {
      expect(result.minMobileProtocolRevision).toBe(3);
    }
  });

  it('distinguishes invalid/expired codes, rate limits, untrusted certificates, and unreachable servers', async () => {
    const bridge = createMemoryAuthStoreBridge({ initialInstallMarker: true, now: () => BASE_TIME_MS });
    const store = createAuthStore({ bridge, now: () => BASE_TIME_MS });

    const expired = await redeemMobilePairingQr({
      rawQrData: makeQrJson(),
      store,
      now: () => BASE_TIME_MS,
      fetchImpl: async (input) => {
        if (String(input).endsWith('/api/v1/meta')) {
          return makeMetaResponse();
        }
        return new Response(JSON.stringify({ code: 'invalid_pairing_code', detail: 'expired' }), {
          status: 401,
        });
      },
    });
    expect(expired.status).toBe('invalid_or_expired');

    const rateLimited = await redeemMobilePairingQr({
      rawQrData: makeQrJson(),
      store,
      now: () => BASE_TIME_MS,
      fetchImpl: async (input) => {
        if (String(input).endsWith('/api/v1/meta')) {
          return makeMetaResponse();
        }
        return new Response(JSON.stringify({ code: 'rate_limited' }), {
          status: 429,
          headers: { 'Retry-After': '30' },
        });
      },
    });
    expect(rateLimited.status).toBe('rate_limited');
    if (rateLimited.status === 'rate_limited') {
      expect(rateLimited.retryAfterSeconds).toBe(30);
    }

    const untrusted = await redeemMobilePairingQr({
      rawQrData: makeQrJson(),
      store,
      now: () => BASE_TIME_MS,
      fetchImpl: async () => {
        throw Object.assign(new Error('self-signed certificate'), {
          code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
        });
      },
    });
    expect(untrusted.status).toBe('untrusted_cert');

    const unreachable = await redeemMobilePairingQr({
      rawQrData: makeQrJson(),
      store,
      now: () => BASE_TIME_MS,
      fetchImpl: async () => {
        throw new TypeError('Network request failed');
      },
    });
    expect(unreachable.status).toBe('unreachable');
  });
});
