import type { AppProtocolPolicy } from './compatibility';
import {
  DEFAULT_DISCOVERY_TIMEOUT_MS,
  discoverInstance,
  normalizeInstanceAddress,
} from './discovery';

function makeMetaJson(overrides: Record<string, unknown> = {}) {
  return {
    instance_name: 'Birklid Family Outpost',
    server_version: '1.1.0',
    api_version: '1',
    min_client_api_version: '1',
    mobile_protocol_revision: 1,
    min_mobile_protocol_revision: 1,
    warn_mobile_protocol_revision: 1,
    capabilities: [
      'mobile_oauth',
      'mobile_pairing',
      'mobile_refresh_retry_72h',
      'unified_devices',
    ],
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
  };
}

describe('normalizeInstanceAddress', () => {
  it('normalizes bare hosts, ports, Tailscale Serve addresses, and https URLs', () => {
    expect(normalizeInstanceAddress('outpost.example.com')).toEqual({
      ok: true,
      normalizedUrl: 'https://outpost.example.com',
      host: 'outpost.example.com',
    });

    expect(normalizeInstanceAddress('  mac.tailnet.ts.net:5200/  ')).toEqual({
      ok: true,
      normalizedUrl: 'https://mac.tailnet.ts.net:5200',
      host: 'mac.tailnet.ts.net:5200',
    });

    expect(normalizeInstanceAddress('HTTPS://Outpost.Example.COM/workspace///')).toEqual({
      ok: true,
      normalizedUrl: 'https://outpost.example.com/workspace',
      host: 'outpost.example.com',
    });
  });

  it('explicitly refuses http:// addresses with a plain-English explanation', () => {
    for (const raw of [
      'http://outpost.example.com',
      'HTTP://192.168.1.20:8080',
      'http://localhost:8080',
      'http:outpost.example.com',
    ]) {
      const result = normalizeInstanceAddress(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('insecure_http');
        expect(result.message).toMatch(/https/i);
      }
    }
  });

  it('rejects empty inputs, unsupported schemes, embedded credentials, and query/hash fragments', () => {
    for (const raw of [
      '',
      '   ',
      'ftp://outpost.example.com',
      'javascript:alert(1)',
      'https://user:pass@outpost.example.com',
      'https://outpost.example.com?foo=bar',
      'https://outpost.example.com#section',
      'not a host at all',
    ]) {
      const result = normalizeInstanceAddress(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.kind).toBe('invalid_url');
      }
    }
  });
});

describe('discoverInstance', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('refuses http:// immediately without sending any network request', async () => {
    const fetchMock = jest.fn();

    const result = await discoverInstance('http://outpost.example.com', {
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result.status).toBe('insecure_http');
    if (result.status === 'insecure_http') {
      expect(result.message).toMatch(/https/i);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns ready with parsed metadata, compatibility, and named capabilities for a compatible Instance', async () => {
    const requestedUrls: string[] = [];
    const requestedHeaders: Record<string, string>[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      requestedUrls.push(String(input));
      requestedHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()));
      return new Response(JSON.stringify(makeMetaJson()), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const result = await discoverInstance('outpost.example.com/', { fetchImpl });

    expect(requestedUrls).toEqual(['https://outpost.example.com/api/v1/meta']);
    expect(requestedHeaders[0]?.['x-outpost-mobile-protocol']).toBe('1');
    expect(result.status).toBe('ready');
    if (result.status === 'ready') {
      expect(result.instanceUrl).toBe('https://outpost.example.com');
      expect(result.meta.instanceName).toBe('Birklid Family Outpost');
      expect(result.meta.serverVersion).toBe('1.1.0');
      expect(result.compatibility.status).toBe('compatible');
      expect(result.capabilities.canUseBrowserOAuth()).toBe(true);
      expect(result.capabilities.canUseMobilePairing()).toBe(true);
    }
  });

  it('distinguishes unreachable on network errors and on AbortController timeout with fake timers', async () => {
    jest.useFakeTimers();

    const fetchNeverResolves: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const abortErr = new Error('The operation was aborted.');
          abortErr.name = 'AbortError';
          reject(abortErr);
        });
      });

    const pending = discoverInstance('outpost.example.com', {
      fetchImpl: fetchNeverResolves,
      timeoutMs: DEFAULT_DISCOVERY_TIMEOUT_MS,
    });

    jest.advanceTimersByTime(DEFAULT_DISCOVERY_TIMEOUT_MS);
    const timeoutResult = await pending;

    expect(timeoutResult.status).toBe('unreachable');
    if (timeoutResult.status === 'unreachable') {
      expect(timeoutResult.message).toMatch(/reach/i);
    }

    const dnsFailure: typeof fetch = async () => {
      throw new TypeError('Network request failed');
    };
    const dnsResult = await discoverInstance('outpost.example.com', { fetchImpl: dnsFailure });
    expect(dnsResult.status).toBe('unreachable');
  });

  it('distinguishes untrusted_cert when TLS certificate verification fails', async () => {
    const tlsErrors = [
      Object.assign(new Error('self-signed certificate in certificate chain'), {
        code: 'SELF_SIGNED_CERT_IN_CHAIN',
      }),
      new Error(
        'javax.net.ssl.SSLHandshakeException: java.security.cert.CertPathValidatorException: Trust anchor for certification path not found.',
      ),
      new Error('The certificate for this server is invalid. (NSURLErrorServerCertificateUntrusted)'),
      new Error('Request failed', {
        cause: Object.assign(new Error('unable to verify the first certificate'), {
          code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
        }),
      }),
    ];

    for (const err of tlsErrors) {
      const fetchImpl: typeof fetch = async () => {
        throw err;
      };
      const result = await discoverInstance('selfsigned.example.com', { fetchImpl });
      expect(result.status).toBe('untrusted_cert');
      if (result.status === 'untrusted_cert') {
        expect(result.message).toMatch(/certificate/i);
      }
    }
  });

  it('distinguishes not_outpost on non-JSON responses, 404s, or JSON missing Outpost meta fields', async () => {
    const htmlFetch: typeof fetch = async () =>
      new Response('<html><body>Not Outpost</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    expect((await discoverInstance('example.com', { fetchImpl: htmlFetch })).status).toBe(
      'not_outpost',
    );

    const notFoundFetch: typeof fetch = async () => new Response('Not Found', { status: 404 });
    expect((await discoverInstance('example.com', { fetchImpl: notFoundFetch })).status).toBe(
      'not_outpost',
    );

    const unrelatedJsonFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ status: 'ok', version: '3.0.0' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    expect((await discoverInstance('example.com', { fetchImpl: unrelatedJsonFetch })).status).toBe(
      'not_outpost',
    );
  });

  it('distinguishes server_too_old and names the required minimum Outpost server version', async () => {
    // 1. Pre-Wave-0 Outpost server (no mobile_protocol_revision field)
    const legacyOutpostFetch: typeof fetch = async () => {
      const legacy = makeMetaJson({ server_version: '1.0.2' });
      delete (legacy as Record<string, unknown>).mobile_protocol_revision;
      delete (legacy as Record<string, unknown>).min_mobile_protocol_revision;
      delete (legacy as Record<string, unknown>).warn_mobile_protocol_revision;
      delete (legacy as Record<string, unknown>).capabilities;
      return new Response(JSON.stringify(legacy), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const policy: AppProtocolPolicy = {
      protocolRevision: 3,
      minServerProtocolRevision: 2,
      warnServerProtocolRevision: 3,
      minRequiredServerVersion: '1.3.0',
    };

    const legacyResult = await discoverInstance('old.example.com', {
      fetchImpl: legacyOutpostFetch,
      policy,
    });
    expect(legacyResult.status).toBe('server_too_old');
    if (legacyResult.status === 'server_too_old') {
      expect(legacyResult.requiredServerVersion).toBe('1.3.0');
      expect(legacyResult.serverVersion).toBe('1.0.2');
      expect(legacyResult.message).toContain('1.3.0');
    }

    // 2. Server with revision below app's minimum
    const oldRevFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify(
          makeMetaJson({
            server_version: '1.1.0',
            mobile_protocol_revision: 1,
            min_mobile_protocol_revision: 1,
            warn_mobile_protocol_revision: 1,
          }),
        ),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const oldRevResult = await discoverInstance('oldrev.example.com', {
      fetchImpl: oldRevFetch,
      policy,
    });
    expect(oldRevResult.status).toBe('server_too_old');
    if (oldRevResult.status === 'server_too_old') {
      expect(oldRevResult.requiredServerVersion).toBe('1.3.0');
      expect(oldRevResult.message).toContain('1.3.0');
    }
  });

  it('distinguishes app_too_old from /api/v1/meta revisions and from HTTP 426 responses', async () => {
    const policy: AppProtocolPolicy = {
      protocolRevision: 1,
      minServerProtocolRevision: 1,
      warnServerProtocolRevision: 1,
      minRequiredServerVersion: '1.1.0',
    };

    const newerServerFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify(
          makeMetaJson({
            server_version: '2.0.0',
            mobile_protocol_revision: 4,
            min_mobile_protocol_revision: 2,
            warn_mobile_protocol_revision: 3,
          }),
        ),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const metaResult = await discoverInstance('new.example.com', {
      fetchImpl: newerServerFetch,
      policy,
    });
    expect(metaResult.status).toBe('app_too_old');
    if (metaResult.status === 'app_too_old') {
      expect(metaResult.minMobileProtocolRevision).toBe(2);
      expect(metaResult.serverVersion).toBe('2.0.0');
    }

    const upgradeRequiredFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          code: 'app_too_old',
          detail: 'mobile app protocol revision is no longer supported; please update the app',
          min_mobile_protocol_revision: 3,
        }),
        { status: 426, headers: { 'Content-Type': 'application/problem+json' } },
      );

    const status426Result = await discoverInstance('new.example.com', {
      fetchImpl: upgradeRequiredFetch,
      policy,
    });
    expect(status426Result.status).toBe('app_too_old');
    if (status426Result.status === 'app_too_old') {
      expect(status426Result.minMobileProtocolRevision).toBe(3);
    }
  });

  it('refuses Instances whose /api/v1/meta reports sign_in_refused_reason or plain-HTTP OAuth endpoints, preserving refusedReason and https_url', async () => {
    const fetchPublicUrlNotHttps: typeof fetch = async () =>
      new Response(
        JSON.stringify(
          makeMetaJson({
            sign_in_refused_reason: 'public_url_not_https',
          }),
        ),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const result = await discoverInstance('misconfigured.example.com', {
      fetchImpl: fetchPublicUrlNotHttps,
    });
    expect(result.status).toBe('insecure_http');
    if (result.status === 'insecure_http') {
      expect(result.refusedReason).toBe('public_url_not_https');
      expect(result.message).toMatch(/HTTPS/i);
    }

    const fetchUntrustedProxy: typeof fetch = async () =>
      new Response(
        JSON.stringify(
          makeMetaJson({
            sign_in_refused_reason: 'untrusted_proxy',
            https_url: 'https://canonical.example.com/',
          }),
        ),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const proxyResult = await discoverInstance('proxy.example.com', {
      fetchImpl: fetchUntrustedProxy,
    });
    expect(proxyResult.status).toBe('insecure_http');
    if (proxyResult.status === 'insecure_http') {
      expect(proxyResult.refusedReason).toBe('untrusted_proxy');
      expect(proxyResult.suggestedHttpsUrl).toBe('https://canonical.example.com');
    }

    const fetchHttpOAuthEndpoints: typeof fetch = async () =>
      new Response(
        JSON.stringify(
          makeMetaJson({
            oauth: {
              authorization_endpoint: 'http://outpost.example.com/api/v1/oauth/authorize',
              token_endpoint: 'http://outpost.example.com/api/v1/oauth/token',
              revocation_endpoint: 'http://outpost.example.com/api/v1/oauth/revoke',
            },
          }),
        ),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const httpOAuthResult = await discoverInstance('outpost.example.com', {
      fetchImpl: fetchHttpOAuthEndpoints,
    });
    expect(httpOAuthResult.status).toBe('insecure_http');
  });

  it('derives the canonical RFC 9207 issuer from advertised HTTPS OAuth metadata', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify(
          makeMetaJson({
            oauth: {
              authorization_endpoint: 'https://canonical.example.com/api/v1/oauth/authorize',
              token_endpoint: 'https://canonical.example.com/api/v1/oauth/token',
              revocation_endpoint: 'https://canonical.example.com/api/v1/oauth/revoke',
            },
          }),
        ),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const result = await discoverInstance('mac.tailnet.ts.net:5200', { fetchImpl });
    expect(result.status).toBe('ready');
    if (result.status === 'ready') {
      expect(result.meta.issuer).toBe('https://canonical.example.com');
    }
  });
});
