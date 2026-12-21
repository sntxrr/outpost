import { breakpoints } from '@outpost/design-tokens';
import Constants from 'expo-constants';
import * as Crypto from 'expo-crypto';
import * as Device from 'expo-device';
import * as WebBrowser from 'expo-web-browser';
import { Dimensions, Platform } from 'react-native';

import identityManifest from '../../identity.manifest.json';
import { DEFAULT_MOBILE_PROTOCOL_REVISION } from '../../modules/outpost-auth-store/src/types';
import type {
  AppTooOldDetails,
  AuthCredentialRecord,
  OutpostRuntimeIdentity,
} from '../core/contracts';
import { MOBILE_PROTOCOL_HEADER, parseAppTooOld } from '../core/http';
import {
  INSECURE_HTTP_EXPLANATION,
  isUntrustedCertificateError,
  normalizeInstanceAddress,
} from './discovery';
import type { OutpostAuthStore, SignedInSessionMetadata } from './store';

export const DEFAULT_OAUTH_EXCHANGE_TIMEOUT_MS = 15_000;

const MAX_DEVICE_NAME_BYTES = 128;
const MAX_DEVICE_PLATFORM_BYTES = 32;
const MAX_APP_VERSION_BYTES = 64;

const BASE64URL_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export interface OAuthIdentityConfig {
  readonly variant: 'production' | 'development';
  readonly clientId: string;
  readonly scopes: readonly string[];
  readonly scheme: string;
  readonly redirectUri: string;
}

export interface MobileDeviceMetadata {
  readonly deviceName: string;
  readonly devicePlatform: string;
  readonly appVersion: string;
}

export type AuthSessionBrowserResult =
  | { readonly type: 'success'; readonly url: string }
  | { readonly type: 'cancel' | 'dismiss' | 'opened' | 'locked' };

export type OpenAuthSessionFn = (
  url: string,
  redirectUrl: string,
  options?: WebBrowser.AuthSessionOpenOptions,
) => Promise<AuthSessionBrowserResult>;

export interface BuildOAuthAuthorizeUrlParams {
  readonly instanceUrl: string;
  readonly identity: OAuthIdentityConfig;
  readonly state: string;
  readonly codeChallenge: string;
  readonly protocolRevision?: number;
  readonly deviceName?: string;
  readonly devicePlatform?: string;
  readonly appVersion?: string;
}

export interface SignInWithBrowserOAuthOptions {
  readonly instanceUrl: string;
  readonly store: OutpostAuthStore;
  readonly identity?: OAuthIdentityConfig;
  readonly protocolRevision?: number;
  readonly deviceMetadata?: Partial<MobileDeviceMetadata>;
  readonly sessionMetadata?: SignedInSessionMetadata;
  /**
   * Expected RFC 9207 issuer advertised by the server (e.g. `discovery.meta.issuer`).
   * Defaults to normalized `instanceUrl`.
   */
  readonly expectedIssuer?: string;
  /**
   * Whether the RFC 9207 `iss` callback parameter is required (defaults to `true`,
   * matching Outpost's `authorization_response_iss_parameter_supported: true`).
   */
  readonly requireIssuer?: boolean;
  readonly openAuthSessionImpl?: OpenAuthSessionFn;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly getRandomBytesImpl?: (byteCount: number) => Promise<Uint8Array>;
}

export type BrowserOAuthResult =
  | {
      readonly status: 'signed_in';
      readonly record: AuthCredentialRecord;
    }
  | {
      readonly status: 'cancelled';
      readonly reason: 'dismissed' | 'access_denied';
      readonly message: string;
    }
  | ({
      readonly status: 'app_too_old';
      readonly message: string;
    } & AppTooOldDetails)
  | {
      readonly status: 'error';
      readonly code:
        | 'insecure_http'
        | 'invalid_url'
        | 'browser_locked'
        | 'invalid_callback'
        | 'state_mismatch'
        | 'issuer_mismatch'
        | 'missing_code'
        | 'untrusted_cert'
        | 'unreachable'
        | 'oauth_error'
        | 'malformed_token_response';
      readonly message: string;
      readonly httpStatus?: number;
      readonly oauthError?: string;
      readonly cause?: unknown;
    };

function utf8ByteLengthOfCodePoint(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

function isControlOrFormatChar(codePoint: number): boolean {
  if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) {
    return true;
  }
  // Zero-width and directional formatting characters (Unicode Cf subset)
  if (
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2060 && codePoint <= 0x206f) ||
    codePoint === 0xfeff ||
    codePoint === 0x00ad
  ) {
    return true;
  }
  return false;
}

function isWhitespaceChar(char: string): boolean {
  return /\s/.test(char);
}

function sanitizeBoundedUtf8(raw: string | null | undefined, maxBytes: number): string {
  if (!raw) {
    return '';
  }
  let result = '';
  let byteCount = 0;
  let pendingSpace = false;

  for (const ch of raw) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) {
      continue;
    }
    if (isWhitespaceChar(ch)) {
      if (result.length > 0) {
        pendingSpace = true;
      }
      continue;
    }
    if (isControlOrFormatChar(cp)) {
      continue;
    }
    const charBytes = utf8ByteLengthOfCodePoint(cp);
    const needed = charBytes + (pendingSpace ? 1 : 0);
    if (byteCount + needed > maxBytes) {
      break;
    }
    if (pendingSpace) {
      result += ' ';
      byteCount += 1;
      pendingSpace = false;
    }
    result += ch;
    byteCount += charBytes;
  }

  return result;
}

/**
 * Mirrors server `SanitizeOAuthDeviceName`: strips control/format characters,
 * collapses whitespace, trims, and bounds to at most 128 UTF-8 bytes.
 */
export function sanitizeDeviceName(raw: string | null | undefined): string {
  return sanitizeBoundedUtf8(raw, MAX_DEVICE_NAME_BYTES);
}

/**
 * Mirrors server `SanitizeOAuthDevicePlatform`: lowercase ASCII `[a-z0-9_-]`
 * bounded to 32 bytes.
 */
export function sanitizeDevicePlatform(raw: string | null | undefined): string {
  const cleaned = sanitizeBoundedUtf8(raw, MAX_DEVICE_PLATFORM_BYTES).toLowerCase();
  if (!cleaned) {
    return '';
  }
  return /^[a-z0-9_-]+$/.test(cleaned) ? cleaned : '';
}

/**
 * Mirrors server `SanitizeOAuthAppVersion`: sanitized UTF-8 bounded to 64 bytes.
 */
export function sanitizeAppVersion(raw: string | null | undefined): string {
  return sanitizeBoundedUtf8(raw, MAX_APP_VERSION_BYTES);
}

/**
 * Resolves the active `outpost-mobile` OAuth identity from Expo runtime config
 * (`extra.outpostIdentity`) or directly from `mobile/identity.manifest.json`.
 */
export function getOAuthIdentityConfig(
  explicitVariant?: 'production' | 'development',
): OAuthIdentityConfig {
  if (!explicitVariant) {
    const runtimeIdentity = Constants.expoConfig?.extra?.outpostIdentity as
      | OutpostRuntimeIdentity
      | undefined;
    if (
      runtimeIdentity?.oauth?.clientId &&
      runtimeIdentity.oauth.redirectUri &&
      Array.isArray(runtimeIdentity.oauth.scopes)
    ) {
      return {
        variant: runtimeIdentity.variant,
        clientId: runtimeIdentity.oauth.clientId,
        scopes: [...runtimeIdentity.oauth.scopes],
        scheme: runtimeIdentity.oauth.scheme,
        redirectUri: runtimeIdentity.oauth.redirectUri,
      };
    }
  }

  const variant: 'production' | 'development' =
    explicitVariant ?? (process.env.APP_VARIANT === 'production' ? 'production' : 'development');
  const variantConfig = identityManifest.variants[variant];

  return {
    variant,
    clientId: identityManifest.oauth.clientId,
    scopes: [...identityManifest.oauth.scopes],
    scheme: variantConfig.oauth.scheme,
    redirectUri: variantConfig.oauth.redirectUri,
  };
}

const GENERIC_ANDROID_DEVICE_NAME_RE =
  /^(?:sdk_(?:g?phone|tablet|google_phone|atv)|gphone|aosp_|generic_|emu\d|emulator|ranchu|goldfish|vbox\d|android\s+sdk\s+built\s+for)/i;

/**
 * Returns `true` when `name` is an Android emulator or generic AOSP board
 * codename (such as `sdk_gphone64_arm64`) that should not be shown to users
 * in OAuth consent or Signed-in devices.
 */
export function isGenericAndroidDeviceName(name: string | null | undefined): boolean {
  const cleaned = sanitizeDeviceName(name);
  if (!cleaned) {
    return false;
  }
  return GENERIC_ANDROID_DEVICE_NAME_RE.test(cleaned);
}

/**
 * Returns `true` when the current device is a tablet (using `expo-device`'s
 * `DeviceType` when available, falling back to window short side >= 600pt).
 */
export function isTabletDevice(): boolean {
  if (Device.deviceType === Device.DeviceType.TABLET) {
    return true;
  }
  if (Device.deviceType === Device.DeviceType.PHONE) {
    return false;
  }
  const win = Dimensions.get('window');
  const shortSide = Math.min(win.width, win.height);
  return Number.isFinite(shortSide) && shortSide >= breakpoints.phoneShortSideMax;
}

/**
 * Collects sanitized device name, platform, and app version for OAuth authorize,
 * token exchange, refresh, and Mobile Pairing exchange requests.
 */
export function getDefaultDeviceMetadata(
  overrides: Partial<MobileDeviceMetadata> = {},
): MobileDeviceMetadata {
  const rawPlatform =
    overrides.devicePlatform ??
    (Platform.OS === 'ios' || Platform.OS === 'android' ? Platform.OS : 'mobile');
  const devicePlatform = sanitizeDevicePlatform(rawPlatform);
  const tablet = isTabletDevice();

  const fallbackName =
    devicePlatform === 'ios'
      ? tablet
        ? 'iPad'
        : 'iPhone'
      : devicePlatform === 'android'
        ? tablet
          ? 'Android Tablet'
          : 'Android Phone'
        : 'Outpost Mobile';

  let deviceName = '';
  if (overrides.deviceName !== undefined) {
    deviceName = sanitizeDeviceName(overrides.deviceName);
  } else {
    const candidates = [Device.deviceName, Device.modelName];
    for (const candidate of candidates) {
      const cleaned = sanitizeDeviceName(candidate);
      if (!cleaned) {
        continue;
      }
      if (devicePlatform === 'android' && isGenericAndroidDeviceName(cleaned)) {
        continue;
      }
      deviceName = cleaned;
      break;
    }
  }
  if (!deviceName) {
    deviceName = fallbackName;
  }

  const rawVersion = overrides.appVersion ?? Constants.expoConfig?.version ?? '0.1.0';
  const appVersion = sanitizeAppVersion(rawVersion);

  return {
    deviceName,
    devicePlatform,
    appVersion,
  };
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? bytes[i + 1]! : 0;
    const b2 = hasB2 ? bytes[i + 2]! : 0;

    out += BASE64URL_ALPHABET[b0 >> 2];
    out += BASE64URL_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    if (hasB1) {
      out += BASE64URL_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)];
    }
    if (hasB2) {
      out += BASE64URL_ALPHABET[b2 & 0x3f];
    }
  }
  return out;
}

async function generateRandomBytes(
  byteCount: number,
  customImpl?: (count: number) => Promise<Uint8Array>,
): Promise<Uint8Array> {
  if (customImpl) {
    return customImpl(byteCount);
  }
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const bytes = new Uint8Array(byteCount);
    globalThis.crypto.getRandomValues(bytes);
    return bytes;
  }
  if (typeof Crypto.getRandomBytesAsync === 'function') {
    return Crypto.getRandomBytesAsync(byteCount);
  }
  throw new Error('No cryptographically secure random byte generator is available.');
}

async function sha256Bytes(asciiInput: string): Promise<Uint8Array> {
  const encoded = new Uint8Array(asciiInput.length);
  for (let i = 0; i < asciiInput.length; i += 1) {
    encoded[i] = asciiInput.charCodeAt(i) & 0xff;
  }

  if (typeof globalThis.crypto?.subtle?.digest === 'function') {
    const buf = await globalThis.crypto.subtle.digest('SHA-256', encoded);
    return new Uint8Array(buf);
  }
  if (typeof Crypto.digest === 'function') {
    const buf = await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, encoded);
    return new Uint8Array(buf);
  }
  throw new Error('No SHA-256 implementation is available for PKCE.');
}

/**
 * Generates a high-entropy 43-character RFC 7636 PKCE verifier (32 random bytes -> base64url).
 */
export async function generatePkceVerifier(
  getRandomBytesImpl?: (byteCount: number) => Promise<Uint8Array>,
): Promise<string> {
  const bytes = await generateRandomBytes(32, getRandomBytesImpl);
  return bytesToBase64Url(bytes);
}

/**
 * Generates a high-entropy 43-character OAuth `state` nonce.
 */
export async function generateOAuthState(
  getRandomBytesImpl?: (byteCount: number) => Promise<Uint8Array>,
): Promise<string> {
  const bytes = await generateRandomBytes(32, getRandomBytesImpl);
  return bytesToBase64Url(bytes);
}

/**
 * Computes the RFC 7636 `S256` code challenge (`BASE64URL-NO-PADDING(SHA256(verifier))`).
 */
export async function createPkceChallenge(codeVerifier: string): Promise<string> {
  const digest = await sha256Bytes(codeVerifier);
  return bytesToBase64Url(digest);
}

/**
 * Builds the HTTPS `/api/v1/oauth/authorize` URL for `outpost-mobile`.
 */
export function buildOAuthAuthorizeUrl({
  instanceUrl,
  identity,
  state,
  codeChallenge,
  protocolRevision = DEFAULT_MOBILE_PROTOCOL_REVISION,
  deviceName,
  devicePlatform,
  appVersion,
}: BuildOAuthAuthorizeUrlParams): string {
  const normalized = normalizeInstanceAddress(instanceUrl);
  if (!normalized.ok) {
    throw new Error(normalized.message);
  }

  const url = new URL(`${normalized.normalizedUrl}/api/v1/oauth/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', identity.clientId);
  url.searchParams.set('redirect_uri', identity.redirectUri);
  url.searchParams.set('scope', identity.scopes.join(' '));
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('mobile_protocol_revision', String(protocolRevision));

  const cleanName = sanitizeDeviceName(deviceName);
  const cleanPlatform = sanitizeDevicePlatform(devicePlatform);
  const cleanVersion = sanitizeAppVersion(appVersion);

  if (cleanName) {
    url.searchParams.set('device_name', cleanName);
  }
  if (cleanPlatform) {
    url.searchParams.set('device_platform', cleanPlatform);
  }
  if (cleanVersion) {
    url.searchParams.set('app_version', cleanVersion);
  }

  return url.toString();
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

function normalizeIssuerForComparison(raw: string): string | null {
  const normalized = normalizeInstanceAddress(raw);
  if (!normalized.ok) {
    return null;
  }
  return normalized.normalizedUrl;
}

function parseCallbackUrl(callbackUrl: string, expectedRedirectUri: string): URL | null {
  try {
    const parsedCallback = new URL(callbackUrl);
    const parsedExpected = new URL(expectedRedirectUri);
    if (parsedCallback.protocol.toLowerCase() !== parsedExpected.protocol.toLowerCase()) {
      return null;
    }
    if (parsedCallback.host.toLowerCase() !== parsedExpected.host.toLowerCase()) {
      return null;
    }
    if (parsedCallback.pathname !== parsedExpected.pathname) {
      return null;
    }
    return parsedCallback;
  } catch {
    return null;
  }
}

/**
 * Runs the system-browser Authorization Code + PKCE (`S256`) flow via
 * `ASWebAuthenticationSession` (iOS) / Android Custom Tabs (`expo-web-browser`),
 * verifies `state` (and RFC 9207 `iss` when present), exchanges the authorization code
 * over HTTPS, and persists the resulting tokens via `OutpostAuthStore`.
 */
export async function signInWithBrowserOAuth(
  options: SignInWithBrowserOAuthOptions,
): Promise<BrowserOAuthResult> {
  const normalized = normalizeInstanceAddress(options.instanceUrl);
  if (!normalized.ok) {
    return {
      status: 'error',
      code: normalized.kind === 'insecure_http' ? 'insecure_http' : 'invalid_url',
      message:
        normalized.kind === 'insecure_http' ? INSECURE_HTTP_EXPLANATION : normalized.message,
    };
  }

  const instanceUrl = normalized.normalizedUrl;
  const identity = options.identity ?? getOAuthIdentityConfig();
  const protocolRevision = options.protocolRevision ?? DEFAULT_MOBILE_PROTOCOL_REVISION;
  const deviceMeta = getDefaultDeviceMetadata(options.deviceMetadata);
  const openAuthSession: OpenAuthSessionFn =
    options.openAuthSessionImpl ?? WebBrowser.openAuthSessionAsync;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_OAUTH_EXCHANGE_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());

  const [codeVerifier, state] = await Promise.all([
    generatePkceVerifier(options.getRandomBytesImpl),
    generateOAuthState(options.getRandomBytesImpl),
  ]);
  const codeChallenge = await createPkceChallenge(codeVerifier);

  const authorizeUrl = buildOAuthAuthorizeUrl({
    instanceUrl,
    identity,
    state,
    codeChallenge,
    protocolRevision,
    deviceName: deviceMeta.deviceName,
    devicePlatform: deviceMeta.devicePlatform,
    appVersion: deviceMeta.appVersion,
  });

  const browserResult = await openAuthSession(authorizeUrl, identity.redirectUri, {
    preferEphemeralSession: false,
  });

  if (browserResult.type === 'cancel' || browserResult.type === 'dismiss') {
    return {
      status: 'cancelled',
      reason: 'dismissed',
      message: 'Sign-in was cancelled.',
    };
  }

  if (browserResult.type === 'locked') {
    return {
      status: 'error',
      code: 'browser_locked',
      message: 'Another sign-in browser window is already open. Close it and try again.',
    };
  }

  if (browserResult.type !== 'success') {
    return {
      status: 'cancelled',
      reason: 'dismissed',
      message: 'Sign-in was cancelled.',
    };
  }

  const parsedCallback = parseCallbackUrl(browserResult.url, identity.redirectUri);
  if (!parsedCallback) {
    return {
      status: 'error',
      code: 'invalid_callback',
      message: 'Received an unexpected sign-in redirect URL.',
    };
  }

  const returnedState = parsedCallback.searchParams.get('state') ?? '';
  if (!returnedState || returnedState !== state) {
    return {
      status: 'error',
      code: 'state_mismatch',
      message: 'Sign-in response did not match this request. Please try signing in again.',
    };
  }

  const requireIssuer = options.requireIssuer ?? true;
  const returnedIssuer = parsedCallback.searchParams.get('iss');
  const hasReturnedIssuer = returnedIssuer !== null && returnedIssuer.trim().length > 0;
  if (requireIssuer && !hasReturnedIssuer) {
    return {
      status: 'error',
      code: 'issuer_mismatch',
      message: 'Sign-in response was missing the required Instance issuer. Please try again.',
    };
  }
  if (hasReturnedIssuer) {
    const expectedIssuer = normalizeIssuerForComparison(options.expectedIssuer ?? instanceUrl);
    const normalizedReturnedIssuer = normalizeIssuerForComparison(returnedIssuer);
    if (!expectedIssuer || !normalizedReturnedIssuer || normalizedReturnedIssuer !== expectedIssuer) {
      return {
        status: 'error',
        code: 'issuer_mismatch',
        message: 'Sign-in response came from a different Instance address. Please try again.',
      };
    }
  }

  const redirectError = parsedCallback.searchParams.get('error');
  if (redirectError) {
    const errorDescription = parsedCallback.searchParams.get('error_description') ?? undefined;
    if (redirectError === 'app_too_old') {
      const rawMinRev = parsedCallback.searchParams.get('min_mobile_protocol_revision');
      const parsedMinRev = rawMinRev ? Number.parseInt(rawMinRev, 10) : Number.NaN;
      return {
        status: 'app_too_old',
        ...(Number.isFinite(parsedMinRev) ? { minMobileProtocolRevision: parsedMinRev } : {}),
        message:
          errorDescription ||
          'This version of the Outpost app is too old for this Instance. Update Outpost from the App Store or Google Play to continue.',
      };
    }
    if (redirectError === 'access_denied') {
      return {
        status: 'cancelled',
        reason: 'access_denied',
        message: 'Sign-in was cancelled.',
      };
    }
    return {
      status: 'error',
      code: 'oauth_error',
      oauthError: redirectError,
      message: errorDescription || `Sign-in failed (${redirectError}).`,
    };
  }

  const code = parsedCallback.searchParams.get('code')?.trim() ?? '';
  if (!code) {
    return {
      status: 'error',
      code: 'missing_code',
      message: 'Sign-in completed without an authorization code. Please try again.',
    };
  }

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: identity.clientId,
    code,
    redirect_uri: identity.redirectUri,
    code_verifier: codeVerifier,
  });
  if (deviceMeta.deviceName) {
    form.set('device_name', deviceMeta.deviceName);
  }
  if (deviceMeta.devicePlatform) {
    form.set('device_platform', deviceMeta.devicePlatform);
  }
  if (deviceMeta.appVersion) {
    form.set('app_version', deviceMeta.appVersion);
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
    response = await fetchImpl(`${instanceUrl}/api/v1/oauth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        [MOBILE_PROTOCOL_HEADER]: String(protocolRevision),
      },
      body: form.toString(),
      signal: controller.signal,
    });
  } catch (error) {
    if (isUntrustedCertificateError(error)) {
      return {
        status: 'error',
        code: 'untrusted_cert',
        message: 'This Instance’s HTTPS certificate is not trusted by this device.',
        cause: error,
      };
    }
    return {
      status: 'error',
      code: 'unreachable',
      message: 'Could not reach the Instance to finish signing in. Check your connection and try again.',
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
    typeof parsed?.error === 'string'
      ? parsed.error
      : typeof parsed?.code === 'string'
        ? parsed.code
        : undefined;

  if (response.status === 426 || errorCode === 'app_too_old') {
    return {
      status: 'app_too_old',
      ...parseAppTooOld(parsed),
      message:
        typeof parsed?.error_description === 'string'
          ? parsed.error_description
          : 'This version of the Outpost app is too old for this Instance. Update Outpost from the App Store or Google Play to continue.',
    };
  }

  if (!response.ok) {
    return {
      status: 'error',
      code: 'oauth_error',
      httpStatus: response.status,
      ...(errorCode ? { oauthError: errorCode } : {}),
      message:
        typeof parsed?.error_description === 'string'
          ? parsed.error_description
          : `Could not complete sign-in (HTTP ${response.status}).`,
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
      code: 'malformed_token_response',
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

  await options.store.setSignedInCredentials(record, options.sessionMetadata);

  return {
    status: 'signed_in',
    record,
  };
}
