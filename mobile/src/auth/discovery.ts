import { createCapabilityGate, normalizeCapabilities, type CapabilityGate } from './capabilities';
import {
  DEFAULT_APP_PROTOCOL_POLICY,
  evaluateProtocolCompatibility,
  type AppProtocolPolicy,
  type ProtocolCompatibilityResult,
} from './compatibility';

export const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;

export const INSECURE_HTTP_EXPLANATION =
  'Outpost requires a secure HTTPS address (https://) so your password and data are never sent unencrypted over the network.';

export type SignInRefusedReason = 'https_required' | 'untrusted_proxy' | 'public_url_not_https';

export type NormalizeInstanceAddressResult =
  | {
      readonly ok: true;
      readonly normalizedUrl: string;
      readonly host: string;
    }
  | {
      readonly ok: false;
      readonly kind: 'insecure_http' | 'invalid_url';
      readonly message: string;
    };

export interface DiscoveredInstanceMeta {
  readonly instanceName: string;
  readonly serverVersion: string;
  readonly apiVersion: string;
  readonly mobileProtocolRevision: number;
  readonly minMobileProtocolRevision: number;
  readonly warnMobileProtocolRevision: number;
  readonly capabilities: readonly string[];
  readonly initialized: boolean;
  readonly loginModes: readonly string[];
  readonly oidcAvailable: boolean;
  readonly oidcDisplayName?: string;
  /** Canonical HTTPS issuer advertised by this Instance's OAuth metadata (RFC 9207). */
  readonly issuer: string;
  readonly oauth: {
    readonly authorizationEndpoint: string;
    readonly tokenEndpoint: string;
    readonly revocationEndpoint: string;
  };
  readonly signInRefusedReason?: SignInRefusedReason;
  readonly httpsUrl?: string;
}

export type InstanceDiscoveryResult =
  | {
      readonly status: 'insecure_http';
      readonly input: string;
      readonly instanceUrl?: string;
      readonly refusedReason?: SignInRefusedReason;
      readonly suggestedHttpsUrl?: string;
      readonly message: string;
    }
  | {
      readonly status: 'invalid_url';
      readonly input: string;
      readonly message: string;
    }
  | {
      readonly status: 'unreachable';
      readonly instanceUrl: string;
      readonly message: string;
      readonly cause?: unknown;
    }
  | {
      readonly status: 'untrusted_cert';
      readonly instanceUrl: string;
      readonly message: string;
      readonly cause?: unknown;
    }
  | {
      readonly status: 'not_outpost';
      readonly instanceUrl: string;
      readonly message: string;
    }
  | {
      readonly status: 'server_too_old';
      readonly instanceUrl: string;
      readonly meta: DiscoveredInstanceMeta;
      readonly compatibility: ProtocolCompatibilityResult;
      readonly requiredServerVersion: string;
      readonly serverVersion: string;
      readonly message: string;
    }
  | {
      readonly status: 'app_too_old';
      readonly instanceUrl: string;
      readonly meta?: DiscoveredInstanceMeta;
      readonly compatibility?: ProtocolCompatibilityResult;
      readonly minMobileProtocolRevision?: number;
      readonly serverVersion?: string;
      readonly message: string;
    }
  | {
      readonly status: 'ready';
      readonly instanceUrl: string;
      readonly meta: DiscoveredInstanceMeta;
      readonly compatibility: ProtocolCompatibilityResult;
      readonly capabilities: CapabilityGate;
    };

export interface DiscoverInstanceOptions {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly policy?: AppProtocolPolicy;
}

const EXPLICIT_SCHEME_WITH_SLASHES = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//;
const EXPLICIT_SCHEME_NO_SLASHES = /^([a-zA-Z][a-zA-Z0-9+.-]*):(?!\d+(?:\/|$))/;
const OAUTH_AUTHORIZE_SUFFIX = '/api/v1/oauth/authorize';

/**
 * Accepts a host, host:port, or URL, normalizes to `https://` without trailing
 * slashes, and explicitly refuses `http://` with a plain-English explanation (ADR-0035).
 */
export function normalizeInstanceAddress(rawInput: string): NormalizeInstanceAddressResult {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return {
      ok: false,
      kind: 'invalid_url',
      message: 'Enter your Outpost Instance address (for example, outpost.example.com).',
    };
  }

  if (/\s/.test(trimmed)) {
    return {
      ok: false,
      kind: 'invalid_url',
      message: 'Enter a valid HTTPS host or URL without spaces.',
    };
  }

  let candidate = trimmed;
  const schemeWithSlashes = EXPLICIT_SCHEME_WITH_SLASHES.exec(trimmed);
  if (schemeWithSlashes) {
    const scheme = schemeWithSlashes[1]!.toLowerCase();
    if (scheme === 'http') {
      return {
        ok: false,
        kind: 'insecure_http',
        message: INSECURE_HTTP_EXPLANATION,
      };
    }
    if (scheme !== 'https') {
      return {
        ok: false,
        kind: 'invalid_url',
        message: 'Only secure HTTPS (https://) Instance addresses are supported.',
      };
    }
  } else {
    const bareScheme = EXPLICIT_SCHEME_NO_SLASHES.exec(trimmed);
    if (bareScheme) {
      const scheme = bareScheme[1]!.toLowerCase();
      if (scheme === 'http') {
        return {
          ok: false,
          kind: 'insecure_http',
          message: INSECURE_HTTP_EXPLANATION,
        };
      }
      return {
        ok: false,
        kind: 'invalid_url',
        message: 'Only secure HTTPS (https://) Instance addresses are supported.',
      };
    }
    candidate = `https://${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return {
      ok: false,
      kind: 'invalid_url',
      message: 'Enter a valid HTTPS host or URL (for example, outpost.example.com).',
    };
  }

  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      kind: 'insecure_http',
      message: INSECURE_HTTP_EXPLANATION,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      kind: 'invalid_url',
      message: 'Do not include a username or password in the Instance address.',
    };
  }

  if (parsed.search || parsed.hash) {
    return {
      ok: false,
      kind: 'invalid_url',
      message: 'Enter only your Instance address without query parameters or fragments.',
    };
  }

  if (!parsed.hostname || parsed.hostname.includes('..')) {
    return {
      ok: false,
      kind: 'invalid_url',
      message: 'Enter a valid HTTPS host or URL (for example, outpost.example.com).',
    };
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  const normalizedUrl = `${parsed.origin}${normalizedPath}`;

  return {
    ok: true,
    normalizedUrl,
    host: parsed.host,
  };
}

const TLS_CERT_ERROR_PATTERNS: readonly RegExp[] = [
  /untrusted\s+cert/i,
  /certificate/i,
  /certpathvalidatorexception/i,
  /sslhandshakeexception/i,
  /sslpeerunverifiedexception/i,
  /trust\s+anchor/i,
  /self[-_\s]?signed/i,
  /unable_to_verify_leaf_signature/i,
  /depth_zero_self_signed_cert/i,
  /self_signed_cert_in_chain/i,
  /cert_has_expired/i,
  /cert_not_yet_valid/i,
  /err_tls_cert/i,
  /hostname[_\s-]?mismatch/i,
  /nsurlerrorservercertificate/i,
  /kcfstreamerrordomainssl/i,
  /sec_error_/i,
  /\b-120[1-6]\b/,
];

function collectErrorStrings(error: unknown, seen = new Set<unknown>()): string[] {
  if (!error || seen.has(error)) {
    return [];
  }
  seen.add(error);
  if (typeof error === 'string') {
    return [error];
  }
  if (typeof error !== 'object') {
    return [];
  }

  const out: string[] = [];
  const rec = error as Record<string, unknown>;
  for (const key of ['name', 'message', 'code', 'domain', 'reason']) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      out.push(val);
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      out.push(String(val));
    }
  }
  if ('cause' in rec && rec.cause !== undefined) {
    out.push(...collectErrorStrings(rec.cause, seen));
  }
  return out;
}

/**
 * Classifies whether a thrown fetch/TLS error represents an untrusted HTTPS
 * certificate (self-signed, expired, unknown CA, or hostname mismatch).
 */
export function isUntrustedCertificateError(error: unknown): boolean {
  const details = collectErrorStrings(error);
  if (details.length === 0) {
    return false;
  }
  return details.some((text) => TLS_CERT_ERROR_PATTERNS.some((pattern) => pattern.test(text)));
}

function parseJsonObject(rawText: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function parseNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 0;
  }
  const floored = Math.floor(value);
  return floored >= 0 ? floored : 0;
}

type EndpointValidationResult =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly insecureHttp: boolean };

function validateAdvertisedHttpsUrl(raw: string): EndpointValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, insecureHttp: false };
  }
  const normalized = normalizeInstanceAddress(trimmed);
  if (!normalized.ok) {
    return { ok: false, insecureHttp: normalized.kind === 'insecure_http' };
  }
  if (!trimmed.toLowerCase().startsWith('https://')) {
    return { ok: false, insecureHttp: false };
  }
  return { ok: true, url: normalized.normalizedUrl };
}

function deriveIssuerFromAuthorizeEndpoint(
  authorizeEndpoint: string,
  fallbackInstanceUrl: string,
): string {
  if (authorizeEndpoint.endsWith(OAUTH_AUTHORIZE_SUFFIX)) {
    const derived = authorizeEndpoint.slice(0, -OAUTH_AUTHORIZE_SUFFIX.length);
    if (derived) {
      return derived;
    }
  }
  return fallbackInstanceUrl;
}

type ParseMetaOutcome =
  | { readonly kind: 'ok'; readonly meta: DiscoveredInstanceMeta }
  | { readonly kind: 'not_outpost' }
  | {
      readonly kind: 'insecure_http';
      readonly refusedReason: SignInRefusedReason;
      readonly suggestedHttpsUrl?: string;
      readonly message: string;
    };

function parseOutpostMeta(
  body: Record<string, unknown>,
  instanceUrl: string,
): ParseMetaOutcome {
  const instanceName = typeof body.instance_name === 'string' ? body.instance_name.trim() : '';
  const serverVersion = typeof body.server_version === 'string' ? body.server_version.trim() : '';
  const apiVersion = typeof body.api_version === 'string' ? body.api_version.trim() : '';

  const oauthRaw =
    typeof body.oauth === 'object' && body.oauth !== null && !Array.isArray(body.oauth)
      ? (body.oauth as Record<string, unknown>)
      : null;

  const rawAuthorizationEndpoint =
    typeof oauthRaw?.authorization_endpoint === 'string'
      ? oauthRaw.authorization_endpoint.trim()
      : '';
  const rawTokenEndpoint =
    typeof oauthRaw?.token_endpoint === 'string' ? oauthRaw.token_endpoint.trim() : '';
  const rawRevocationEndpoint =
    typeof oauthRaw?.revocation_endpoint === 'string' ? oauthRaw.revocation_endpoint.trim() : '';

  if (
    !instanceName ||
    !serverVersion ||
    !apiVersion ||
    !rawAuthorizationEndpoint ||
    !rawTokenEndpoint
  ) {
    return { kind: 'not_outpost' };
  }

  const refusedRaw = body.sign_in_refused_reason;
  const signInRefusedReason: SignInRefusedReason | undefined =
    refusedRaw === 'https_required' ||
    refusedRaw === 'untrusted_proxy' ||
    refusedRaw === 'public_url_not_https'
      ? refusedRaw
      : undefined;

  const rawHttpsUrl = typeof body.https_url === 'string' ? body.https_url.trim() : '';
  const validHttpsUrl = rawHttpsUrl ? validateAdvertisedHttpsUrl(rawHttpsUrl) : null;
  const suggestedHttpsUrl = validHttpsUrl?.ok ? validHttpsUrl.url : undefined;

  if (signInRefusedReason) {
    const message =
      signInRefusedReason === 'public_url_not_https'
        ? 'This Instance refuses sign-in because its public URL is not configured for HTTPS (https://). Ask your Admin to update OUTPOST_PUBLIC_URL.'
        : signInRefusedReason === 'untrusted_proxy'
          ? 'This Instance refuses sign-in because its reverse proxy is not configured as trusted for HTTPS. Ask your Admin to check OUTPOST_TRUSTED_PROXIES.'
          : suggestedHttpsUrl
            ? `This Instance requires HTTPS. Connect using ${suggestedHttpsUrl} instead.`
            : INSECURE_HTTP_EXPLANATION;
    return {
      kind: 'insecure_http',
      refusedReason: signInRefusedReason,
      ...(suggestedHttpsUrl ? { suggestedHttpsUrl } : {}),
      message,
    };
  }

  const validAuth = validateAdvertisedHttpsUrl(rawAuthorizationEndpoint);
  const validToken = validateAdvertisedHttpsUrl(rawTokenEndpoint);
  const validRevoke = rawRevocationEndpoint
    ? validateAdvertisedHttpsUrl(rawRevocationEndpoint)
    : null;

  if (
    (validAuth.ok === false && validAuth.insecureHttp) ||
    (validToken.ok === false && validToken.insecureHttp) ||
    (validRevoke && validRevoke.ok === false && validRevoke.insecureHttp)
  ) {
    return {
      kind: 'insecure_http',
      refusedReason: 'public_url_not_https',
      ...(suggestedHttpsUrl ? { suggestedHttpsUrl } : {}),
      message:
        'This Instance advertises plain HTTP OAuth endpoints. Ask your Admin to configure OUTPOST_PUBLIC_URL with https:// before signing in on mobile.',
    };
  }

  if (!validAuth.ok || !validToken.ok || (validRevoke && !validRevoke.ok)) {
    return { kind: 'not_outpost' };
  }

  const oidcRaw =
    typeof body.oidc === 'object' && body.oidc !== null && !Array.isArray(body.oidc)
      ? (body.oidc as Record<string, unknown>)
      : null;

  const loginModes = Array.isArray(body.login_modes)
    ? body.login_modes.filter((mode): mode is string => typeof mode === 'string' && mode.length > 0)
    : [];

  return {
    kind: 'ok',
    meta: {
      instanceName,
      serverVersion,
      apiVersion,
      mobileProtocolRevision: parseNonNegativeInt(body.mobile_protocol_revision),
      minMobileProtocolRevision: parseNonNegativeInt(body.min_mobile_protocol_revision),
      warnMobileProtocolRevision: parseNonNegativeInt(body.warn_mobile_protocol_revision),
      capabilities: normalizeCapabilities(
        Array.isArray(body.capabilities) ? (body.capabilities as string[]) : [],
      ),
      initialized: typeof body.initialized === 'boolean' ? body.initialized : true,
      loginModes,
      oidcAvailable: oidcRaw?.available === true,
      ...(typeof oidcRaw?.display_name === 'string' && oidcRaw.display_name.trim().length > 0
        ? { oidcDisplayName: oidcRaw.display_name.trim() }
        : {}),
      issuer: deriveIssuerFromAuthorizeEndpoint(validAuth.url, instanceUrl),
      oauth: {
        authorizationEndpoint: validAuth.url,
        tokenEndpoint: validToken.url,
        revocationEndpoint: validRevoke?.ok ? validRevoke.url : `${instanceUrl}/api/v1/oauth/revoke`,
      },
      ...(suggestedHttpsUrl ? { httpsUrl: suggestedHttpsUrl } : {}),
    },
  };
}

/**
 * Probes an Outpost Instance's `GET /api/v1/meta` over HTTPS and classifies it into
 * `insecure_http`, `invalid_url`, `unreachable`, `untrusted_cert`, `not_outpost`,
 * `server_too_old`, `app_too_old`, or `ready`.
 */
export async function discoverInstance(
  rawInput: string,
  options: DiscoverInstanceOptions = {},
): Promise<InstanceDiscoveryResult> {
  const normalized = normalizeInstanceAddress(rawInput);
  if (!normalized.ok) {
    return {
      status: normalized.kind,
      input: rawInput,
      message: normalized.message,
    };
  }

  const { normalizedUrl } = normalized;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  const policy = options.policy ?? DEFAULT_APP_PROTOCOL_POLICY;

  const controller = new AbortController();
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          controller.abort();
        }, timeoutMs)
      : null;

  let response: Response;
  try {
    response = await fetchImpl(`${normalizedUrl}/api/v1/meta`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-Outpost-Mobile-Protocol': String(policy.protocolRevision),
      },
      signal: controller.signal,
    });
  } catch (error) {
    if (isUntrustedCertificateError(error)) {
      return {
        status: 'untrusted_cert',
        instanceUrl: normalizedUrl,
        message:
          'This Instance’s HTTPS certificate is not trusted by this device. Install your custom CA certificate on this device or check the server’s TLS configuration.',
        cause: error,
      };
    }
    return {
      status: 'unreachable',
      instanceUrl: normalizedUrl,
      message:
        'Could not reach this Instance. Check the address and your network connection, then try again.',
      cause: error,
    };
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }

  const bodyText = await response.text().catch(() => '');
  const parsed = parseJsonObject(bodyText);

  const errorCode =
    typeof parsed?.code === 'string'
      ? parsed.code
      : typeof parsed?.error === 'string'
        ? parsed.error
        : undefined;

  if (response.status === 426 || errorCode === 'app_too_old') {
    const minRev =
      typeof parsed?.min_mobile_protocol_revision === 'number'
        ? parsed.min_mobile_protocol_revision
        : undefined;
    const serverVersion =
      typeof parsed?.server_version === 'string' ? parsed.server_version : undefined;
    return {
      status: 'app_too_old',
      instanceUrl: normalizedUrl,
      ...(minRev !== undefined ? { minMobileProtocolRevision: minRev } : {}),
      ...(serverVersion ? { serverVersion } : {}),
      message:
        'This version of the Outpost app is too old for this Instance. Update Outpost from the App Store or Google Play to continue.',
    };
  }

  if (response.status === 502 || response.status === 503 || response.status === 504) {
    return {
      status: 'unreachable',
      instanceUrl: normalizedUrl,
      message:
        'This Instance is temporarily unavailable. Wait a moment and try connecting again.',
    };
  }

  if (!response.ok || !parsed) {
    return {
      status: 'not_outpost',
      instanceUrl: normalizedUrl,
      message:
        'This address did not respond like an Outpost Instance. Double-check the URL and try again.',
    };
  }

  const metaOutcome = parseOutpostMeta(parsed, normalizedUrl);
  if (metaOutcome.kind === 'not_outpost') {
    return {
      status: 'not_outpost',
      instanceUrl: normalizedUrl,
      message:
        'This address did not respond like an Outpost Instance. Double-check the URL and try again.',
    };
  }

  if (metaOutcome.kind === 'insecure_http') {
    return {
      status: 'insecure_http',
      input: rawInput,
      instanceUrl: normalizedUrl,
      refusedReason: metaOutcome.refusedReason,
      ...(metaOutcome.suggestedHttpsUrl
        ? { suggestedHttpsUrl: metaOutcome.suggestedHttpsUrl }
        : {}),
      message: metaOutcome.message,
    };
  }

  const { meta } = metaOutcome;

  const compatibility = evaluateProtocolCompatibility(
    {
      mobileProtocolRevision: meta.mobileProtocolRevision,
      minMobileProtocolRevision: meta.minMobileProtocolRevision,
      warnMobileProtocolRevision: meta.warnMobileProtocolRevision,
      serverVersion: meta.serverVersion,
    },
    policy,
  );

  if (compatibility.status === 'server_too_old') {
    return {
      status: 'server_too_old',
      instanceUrl: normalizedUrl,
      meta,
      compatibility,
      requiredServerVersion: compatibility.minRequiredServerVersion,
      serverVersion: meta.serverVersion,
      message: `This Instance is running Outpost ${meta.serverVersion}, which is too old for this app. Ask your Admin to update to Outpost ${compatibility.minRequiredServerVersion} or later.`,
    };
  }

  if (compatibility.status === 'app_too_old') {
    return {
      status: 'app_too_old',
      instanceUrl: normalizedUrl,
      meta,
      compatibility,
      minMobileProtocolRevision: compatibility.minMobileProtocolRevision,
      serverVersion: meta.serverVersion,
      message:
        'This version of the Outpost app is too old for this Instance. Update Outpost from the App Store or Google Play to continue.',
    };
  }

  return {
    status: 'ready',
    instanceUrl: normalizedUrl,
    meta,
    compatibility,
    capabilities: createCapabilityGate(meta.capabilities),
  };
}
