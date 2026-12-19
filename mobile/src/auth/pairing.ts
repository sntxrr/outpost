import { DEFAULT_MOBILE_PROTOCOL_REVISION } from '../../modules/outpost-auth-store/src/types';
import type { AuthCredentialRecord } from '../core/contracts';
import type { AppProtocolPolicy } from './compatibility';
import {
  INSECURE_HTTP_EXPLANATION,
  discoverInstance,
  isUntrustedCertificateError,
  normalizeInstanceAddress,
  type DiscoverInstanceOptions,
  type InstanceDiscoveryResult,
} from './discovery';
import {
  getDefaultDeviceMetadata,
  getOAuthIdentityConfig,
  type MobileDeviceMetadata,
  type OAuthIdentityConfig,
} from './oauth';
import type { OutpostAuthStore, SignedInProtocolStatus, SignedInSessionMetadata } from './store';

export const SUPPORTED_MOBILE_PAIRING_VERSION = 1;
export const DEFAULT_PAIRING_EXCHANGE_TIMEOUT_MS = 10_000;
const MAX_PAIRING_CODE_LENGTH = 256;

export interface ParsedMobilePairingPayload {
  readonly version: 1;
  readonly instanceUrl: string;
  readonly code: string;
  readonly expiresAt: string;
  readonly expiresAtMs: number;
}

export type PairingPayloadParseFailureReason =
  | 'not_json'
  | 'unsupported_version'
  | 'insecure_http'
  | 'invalid_instance_url'
  | 'invalid_code'
  | 'invalid_expires_at'
  | 'expired';

export type ParseMobilePairingPayloadResult =
  | {
      readonly ok: true;
      readonly payload: ParsedMobilePairingPayload;
    }
  | {
      readonly ok: false;
      readonly reason: PairingPayloadParseFailureReason;
      readonly message: string;
    };

export interface ParseMobilePairingPayloadOptions {
  readonly now?: () => number;
  /**
   * When `true`, rejects payloads whose `expires_at` is in the past according to
   * the local device clock. Defaults to `false` so minor phone clock skew never
   * blocks a valid 2-minute code — the server remains authoritative on expiry.
   */
  readonly checkLocalExpiry?: boolean;
}

function hasDisallowedCodeChars(code: string): boolean {
  for (let i = 0; i < code.length; i += 1) {
    const cp = code.charCodeAt(i);
    if (cp <= 0x20 || cp === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Advisory helper indicating whether a parsed pairing payload's timestamp is in
 * the past relative to `nowMs`.
 */
export function isPairingPayloadExpired(
  payload: Pick<ParsedMobilePairingPayload, 'expiresAtMs'>,
  nowMs: number,
): boolean {
  return payload.expiresAtMs <= nowMs;
}

/**
 * Parses and validates the versioned Mobile Pairing QR JSON payload emitted by
 * Outpost's web User Settings -> Security -> "Connect mobile app" (#1037 / #1040).
 *
 * Strictly requires plain JSON (rejecting OS-routed URLs/deep links) and `https://`
 * Instance URLs only.
 */
export function parseMobilePairingPayload(
  rawQrData: string,
  options: ParseMobilePairingPayloadOptions = {},
): ParseMobilePairingPayloadResult {
  const trimmed = rawQrData.trim();
  if (!trimmed || !trimmed.startsWith('{')) {
    return {
      ok: false,
      reason: 'not_json',
      message:
        'That QR code is not an Outpost Mobile Pairing code. Open User Settings → Security → Connect mobile app on the web to show a pairing QR code.',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      reason: 'not_json',
      message:
        'That QR code could not be read as an Outpost Mobile Pairing code. Try scanning it again.',
    };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      reason: 'not_json',
      message: 'That QR code is not a valid Outpost Mobile Pairing payload.',
    };
  }

  const record = parsed as Record<string, unknown>;

  if (record.version !== SUPPORTED_MOBILE_PAIRING_VERSION) {
    return {
      ok: false,
      reason: 'unsupported_version',
      message:
        'This Mobile Pairing QR code uses a version this app does not understand. Update Outpost and try again.',
    };
  }

  if (typeof record.instance_url !== 'string') {
    return {
      ok: false,
      reason: 'invalid_instance_url',
      message: 'This Mobile Pairing QR code is missing a valid HTTPS Instance address.',
    };
  }

  const normalizedUrl = normalizeInstanceAddress(record.instance_url);
  if (!normalizedUrl.ok) {
    if (normalizedUrl.kind === 'insecure_http') {
      return {
        ok: false,
        reason: 'insecure_http',
        message: INSECURE_HTTP_EXPLANATION,
      };
    }
    return {
      ok: false,
      reason: 'invalid_instance_url',
      message: 'This Mobile Pairing QR code does not contain a valid HTTPS Instance address.',
    };
  }

  // Require an explicit https:// scheme inside the QR payload (never bare hostnames).
  if (!record.instance_url.trim().toLowerCase().startsWith('https://')) {
    return {
      ok: false,
      reason: 'invalid_instance_url',
      message: 'This Mobile Pairing QR code must specify a full https:// Instance address.',
    };
  }

  const code = typeof record.code === 'string' ? record.code.trim() : '';
  if (!code || code.length > MAX_PAIRING_CODE_LENGTH || hasDisallowedCodeChars(code)) {
    return {
      ok: false,
      reason: 'invalid_code',
      message: 'This Mobile Pairing QR code contains an invalid pairing code.',
    };
  }

  const expiresAt = typeof record.expires_at === 'string' ? record.expires_at.trim() : '';
  const expiresAtMs = Date.parse(expiresAt);
  if (!expiresAt || !Number.isFinite(expiresAtMs)) {
    return {
      ok: false,
      reason: 'invalid_expires_at',
      message: 'This Mobile Pairing QR code is missing a valid expiration time.',
    };
  }

  const now = options.now ?? (() => Date.now());
  if (options.checkLocalExpiry === true && isPairingPayloadExpired({ expiresAtMs }, now())) {
    return {
      ok: false,
      reason: 'expired',
      message:
        'This Mobile Pairing QR code has expired. Generate a fresh code in User Settings → Security on the web.',
    };
  }

  return {
    ok: true,
    payload: {
      version: 1,
      instanceUrl: normalizedUrl.normalizedUrl,
      code,
      expiresAt,
      expiresAtMs,
    },
  };
}

export interface RedeemMobilePairingOptions {
  readonly store: OutpostAuthStore;
  readonly identity?: OAuthIdentityConfig;
  readonly protocolRevision?: number;
  readonly protocolPolicy?: AppProtocolPolicy;
  readonly deviceMetadata?: Partial<MobileDeviceMetadata>;
  readonly sessionMetadata?: SignedInSessionMetadata;
  readonly fetchImpl?: typeof fetch;
  readonly discoverImpl?: (
    rawInput: string,
    options?: DiscoverInstanceOptions,
  ) => Promise<InstanceDiscoveryResult>;
  /**
   * Skips the pre-redemption `GET /api/v1/meta` check only when the caller has
   * already verified compatibility & capabilities for this exact `instanceUrl`.
   */
  readonly skipDiscovery?: boolean;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

export interface RedeemMobilePairingQrOptions extends RedeemMobilePairingOptions {
  readonly rawQrData: string;
  readonly checkLocalExpiry?: boolean;
}

export type MobilePairingExchangeResult =
  | {
      readonly status: 'signed_in';
      readonly instanceUrl: string;
      readonly record: AuthCredentialRecord;
    }
  | {
      readonly status: 'invalid_payload';
      readonly reason: PairingPayloadParseFailureReason;
      readonly message: string;
    }
  | {
      readonly status: 'server_too_old';
      readonly instanceUrl: string;
      readonly requiredServerVersion: string;
      readonly serverVersion: string;
      readonly message: string;
    }
  | {
      readonly status: 'app_too_old';
      readonly instanceUrl: string;
      readonly minMobileProtocolRevision?: number;
      readonly serverVersion?: string;
      readonly message: string;
    }
  | {
      readonly status: 'invalid_or_expired';
      readonly instanceUrl: string;
      readonly httpStatus: number;
      readonly code?: string;
      readonly message: string;
    }
  | {
      readonly status: 'rate_limited';
      readonly instanceUrl: string;
      readonly retryAfterSeconds?: number;
      readonly message: string;
    }
  | {
      readonly status: 'untrusted_cert';
      readonly instanceUrl: string;
      readonly message: string;
      readonly cause?: unknown;
    }
  | {
      readonly status: 'unreachable';
      readonly instanceUrl: string;
      readonly message: string;
      readonly cause?: unknown;
    }
  | {
      readonly status: 'error';
      readonly instanceUrl: string;
      readonly httpStatus?: number;
      readonly code?: string;
      readonly message: string;
    };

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

/**
 * Redeems a validated Mobile Pairing payload directly over HTTPS via
 * `POST /api/v1/auth/mobile-pairing/exchange` (never via OS-routed links).
 *
 * Probes `GET /api/v1/meta` first (unless `skipDiscovery: true`) so `server_too_old`,
 * `app_too_old`, HTTPS policy, and named capabilities are enforced before consuming
 * the single-use pairing code and stored with the new session.
 */
export async function redeemMobilePairingPayload(
  payload: ParsedMobilePairingPayload,
  options: RedeemMobilePairingOptions,
): Promise<MobilePairingExchangeResult> {
  const normalized = normalizeInstanceAddress(payload.instanceUrl);
  if (!normalized.ok) {
    return {
      status: 'invalid_payload',
      reason: normalized.kind === 'insecure_http' ? 'insecure_http' : 'invalid_instance_url',
      message: normalized.message,
    };
  }

  const instanceUrl = normalized.normalizedUrl;
  const identity = options.identity ?? getOAuthIdentityConfig();
  const protocolRevision =
    options.protocolRevision ??
    options.protocolPolicy?.protocolRevision ??
    DEFAULT_MOBILE_PROTOCOL_REVISION;
  const deviceMeta = getDefaultDeviceMetadata(options.deviceMetadata);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const discoverImpl = options.discoverImpl ?? discoverInstance;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PAIRING_EXCHANGE_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());

  let mergedMetadata: SignedInSessionMetadata = options.sessionMetadata ?? {};

  if (!options.skipDiscovery) {
    const discovery = await discoverImpl(instanceUrl, {
      fetchImpl,
      timeoutMs,
      policy: options.protocolPolicy,
    });

    switch (discovery.status) {
      case 'server_too_old':
        return {
          status: 'server_too_old',
          instanceUrl,
          requiredServerVersion: discovery.requiredServerVersion,
          serverVersion: discovery.serverVersion,
          message: discovery.message,
        };
      case 'app_too_old':
        return {
          status: 'app_too_old',
          instanceUrl,
          ...(discovery.minMobileProtocolRevision !== undefined
            ? { minMobileProtocolRevision: discovery.minMobileProtocolRevision }
            : {}),
          ...(discovery.serverVersion ? { serverVersion: discovery.serverVersion } : {}),
          message: discovery.message,
        };
      case 'untrusted_cert':
        return {
          status: 'untrusted_cert',
          instanceUrl,
          message: discovery.message,
          cause: discovery.cause,
        };
      case 'unreachable':
        return {
          status: 'unreachable',
          instanceUrl,
          message: discovery.message,
          cause: discovery.cause,
        };
      case 'insecure_http':
        return {
          status: 'invalid_payload',
          reason: 'insecure_http',
          message: discovery.message,
        };
      case 'invalid_url':
        return {
          status: 'invalid_payload',
          reason: 'invalid_instance_url',
          message: discovery.message,
        };
      case 'not_outpost':
        return {
          status: 'error',
          instanceUrl,
          code: 'not_outpost',
          message: discovery.message,
        };
      case 'ready': {
        if (!discovery.capabilities.canUseMobilePairing()) {
          return {
            status: 'error',
            instanceUrl,
            code: 'mobile_pairing_unsupported',
            message: 'This Instance does not advertise Mobile Pairing support.',
          };
        }
        const protocolStatus: SignedInProtocolStatus =
          discovery.compatibility.status === 'server_too_old' ||
          discovery.compatibility.status === 'app_too_old'
            ? 'compatible'
            : discovery.compatibility.status;
        mergedMetadata = {
          ...mergedMetadata,
          protocolStatus,
          capabilities: discovery.meta.capabilities,
        };
        break;
      }
    }
  }

  const controller = new AbortController();
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          controller.abort();
        }, timeoutMs)
      : null;

  const requestStartedMs = now();
  let response: Response;
  try {
    response = await fetchImpl(`${instanceUrl}/api/v1/auth/mobile-pairing/exchange`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Outpost-Mobile-Protocol': String(protocolRevision),
      },
      body: JSON.stringify({
        code: payload.code,
        ...(deviceMeta.deviceName ? { device_name: deviceMeta.deviceName } : {}),
        ...(deviceMeta.devicePlatform ? { device_platform: deviceMeta.devicePlatform } : {}),
        ...(deviceMeta.appVersion ? { app_version: deviceMeta.appVersion } : {}),
        mobile_protocol_revision: protocolRevision,
      }),
      signal: controller.signal,
    });
  } catch (error) {
    if (isUntrustedCertificateError(error)) {
      return {
        status: 'untrusted_cert',
        instanceUrl,
        message:
          'This Instance’s HTTPS certificate is not trusted by this device. Install your custom CA certificate on this device or check the server’s TLS configuration.',
        cause: error,
      };
    }
    return {
      status: 'unreachable',
      instanceUrl,
      message:
        'Could not reach this Instance to redeem the pairing code. Check your connection and try again.',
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
      instanceUrl,
      ...(minRev !== undefined ? { minMobileProtocolRevision: minRev } : {}),
      ...(serverVersion ? { serverVersion } : {}),
      message:
        typeof parsed?.detail === 'string'
          ? parsed.detail
          : 'This version of the Outpost app is too old for this Instance. Update Outpost from the App Store or Google Play to continue.',
    };
  }

  if (response.status === 429) {
    const retryAfterHeader = response.headers.get('Retry-After');
    const retryAfterSeconds = retryAfterHeader
      ? Number.parseInt(retryAfterHeader, 10)
      : Number.NaN;
    return {
      status: 'rate_limited',
      instanceUrl,
      ...(Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
        ? { retryAfterSeconds }
        : {}),
      message: 'Too many pairing attempts. Wait a moment before scanning a new QR code.',
    };
  }

  if (
    response.status === 400 ||
    response.status === 401 ||
    response.status === 403 ||
    response.status === 422
  ) {
    return {
      status: 'invalid_or_expired',
      instanceUrl,
      httpStatus: response.status,
      ...(errorCode ? { code: errorCode } : {}),
      message:
        'That pairing code is no longer valid. It may have expired or already been used — generate a fresh code in User Settings → Security on the web.',
    };
  }

  if (!response.ok) {
    return {
      status: 'error',
      instanceUrl,
      httpStatus: response.status,
      ...(errorCode ? { code: errorCode } : {}),
      message: `Could not complete Mobile Pairing (HTTP ${response.status}). Please try again.`,
    };
  }

  const accessToken =
    typeof parsed?.access_token === 'string' ? parsed.access_token.trim() : '';
  const refreshToken =
    typeof parsed?.refresh_token === 'string' ? parsed.refresh_token.trim() : '';
  const familyId = typeof parsed?.family_id === 'string' ? parsed.family_id.trim() : '';
  const expiresIn =
    typeof parsed?.expires_in === 'number' &&
    Number.isFinite(parsed.expires_in) &&
    parsed.expires_in > 0
      ? parsed.expires_in
      : null;

  if (!accessToken || !refreshToken || !familyId || expiresIn === null) {
    return {
      status: 'error',
      instanceUrl,
      httpStatus: response.status,
      message: 'The Instance returned an incomplete sign-in token response.',
    };
  }

  const record: AuthCredentialRecord = {
    instanceUrl,
    clientId: identity.clientId,
    familyId,
    refreshToken,
    accessToken,
    accessExpiresAt: new Date(requestStartedMs + expiresIn * 1000).toISOString(),
    pendingAttemptId: null,
  };

  await options.store.setSignedInCredentials(record, mergedMetadata);

  return {
    status: 'signed_in',
    instanceUrl,
    record,
  };
}

/**
 * Convenience entry point: validates a raw scanned QR string and redeems it
 * directly over HTTPS after verifying Instance compatibility via `/api/v1/meta`.
 */
export async function redeemMobilePairingQr(
  options: RedeemMobilePairingQrOptions,
): Promise<MobilePairingExchangeResult> {
  const parsed = parseMobilePairingPayload(options.rawQrData, {
    now: options.now,
    checkLocalExpiry: options.checkLocalExpiry,
  });

  if (!parsed.ok) {
    return {
      status: 'invalid_payload',
      reason: parsed.reason,
      message: parsed.message,
    };
  }

  return redeemMobilePairingPayload(parsed.payload, options);
}
