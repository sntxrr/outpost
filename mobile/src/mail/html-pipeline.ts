import { MOBILE_PROTOCOL_HEADER, normalizeInstanceUrl } from '../core/http';
import {
  containsRemoteImageProxyUrl,
  getCachedMailSafeHtml,
  runWithDiskFullGuard,
  saveCachedMailSafeHtml,
  type DiskFullGuard,
} from '../storage/bulk-cache';
import type { CacheStore } from '../storage/cache-db';

export { containsRemoteImageProxyUrl };

export const ALLOWED_LINK_SCHEMES = ['https', 'http', 'mailto', 'tel'] as const;
export type AllowedLinkScheme = (typeof ALLOWED_LINK_SCHEMES)[number];

export const ALLOWED_INLINE_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
] as const;
export type AllowedInlineImageMimeType = (typeof ALLOWED_INLINE_IMAGE_MIME_TYPES)[number];

const ALLOWED_INLINE_IMAGE_MIME_SET: ReadonlySet<string> = new Set(ALLOWED_INLINE_IMAGE_MIME_TYPES);

/**
 * 48 MiB raw binary inline-image budget per message (ADR-0034 / #1083).
 * Base64 encoding expands 48 MiB of raw raster bytes to ~64 MiB of `data:` URLs.
 */
export const MAX_INLINE_IMAGE_BUDGET_BYTES = 48 * 1024 * 1024;

export const REMOTE_IMAGE_PROXY_PATH = '/api/v1/mail/remote-image';
export const REMOTE_IMAGE_PROXY_PREFIX = `${REMOTE_IMAGE_PROXY_PATH}?`;

export const DEFAULT_BLOCKED_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src 'none'; " +
  "script-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; connect-src 'none'; " +
  "media-src 'none'; manifest-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'";

export interface MailInlineImageRef {
  readonly content_id: string;
  readonly url: string;
}

export interface MailMessageHtmlResource {
  readonly id: string;
  readonly html: string;
  readonly content_security_policy: string;
  readonly remote_content_blocked: boolean;
  readonly blocked_remote_count: number;
  readonly inline_images: readonly MailInlineImageRef[];
  readonly remote_images_loaded: boolean;
  readonly remote_image_count: number;
  readonly sender_address: string;
  readonly sender_always_loads: boolean;
}

export type MailHtmlFirewallMode = 'blocked' | 'proxy' | 'direct';

export type MailHtmlLinkAction = 'browser' | 'composer' | 'dialer';

export type ClassifiedLinkUrl =
  | {
      readonly allowed: true;
      readonly scheme: AllowedLinkScheme;
      readonly href: string;
      readonly action: MailHtmlLinkAction;
    }
  | {
      readonly allowed: false;
      readonly reason: string;
    };

export interface MailHtmlSecurityPolicy {
  readonly mode: MailHtmlFirewallMode;
  readonly allowedLinkSchemes: readonly AllowedLinkScheme[];
  readonly allowedProxyOrigin: string | null;
  readonly allowedProxyPath: string | null;
  readonly allowedProxyPrefix: string | null;
  readonly allowDirectImages: boolean;
  readonly iosContentRuleListJson: string;
}

export type FirewallResourceType =
  | 'document'
  | 'image'
  | 'script'
  | 'stylesheet'
  | 'font'
  | 'fetch'
  | 'frame'
  | 'media'
  | 'other';

export interface FirewallRequestCheck {
  readonly url: string;
  readonly method: string;
  readonly resourceType: FirewallResourceType;
  readonly isMainFrame: boolean;
}

export interface FirewallDecision {
  readonly allowed: boolean;
  readonly reason: string;
}

export interface PreparedMailHtml {
  readonly messageId: string;
  readonly html: string;
  readonly contentSecurityPolicy: string;
  readonly securityPolicy: MailHtmlSecurityPolicy;
  readonly remoteContentBlocked: boolean;
  readonly blockedRemoteCount: number;
  readonly remoteImagesLoaded: boolean;
  readonly remoteImageCount: number;
  readonly senderAddress: string;
  readonly senderAlwaysLoads: boolean;
  readonly inlineImagesEmbedded: number;
  readonly inlineImageBytesUsed: number;
}

const RASTER_DATA_URL_RE =
  /^data:image\/(png|jpeg|jpg|gif|webp|avif|bmp)(?:;[a-z0-9=._-]+)*;base64,[A-Za-z0-9+/=\s]*$/i;

/**
 * Classifies a link URL against the exact Outpost mail sanitizer scheme allowlist
 * (`https:`, `http:`, `mailto:`, `tel:` — matching `internal/mail/mailhtml/urls.go`).
 */
export function classifyLinkUrl(raw: string): ClassifiedLinkUrl {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { allowed: false, reason: 'empty' };
  }
  if (trimmed.startsWith('#')) {
    return { allowed: false, reason: 'fragment' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { allowed: false, reason: 'invalid_url' };
  }

  const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (scheme === 'http' || scheme === 'https') {
    if (!parsed.hostname) {
      return { allowed: false, reason: 'missing_host' };
    }
    if (parsed.username || parsed.password) {
      return { allowed: false, reason: 'userinfo_disallowed' };
    }
    return {
      allowed: true,
      scheme,
      href: parsed.toString(),
      action: 'browser',
    };
  }

  if (scheme === 'mailto' || scheme === 'tel') {
    const remainder = trimmed.slice(scheme.length + 1).trim();
    if (!remainder) {
      return { allowed: false, reason: 'empty_opaque_target' };
    }
    return {
      allowed: true,
      scheme,
      href: `${scheme}:${remainder}`,
      action: scheme === 'mailto' ? 'composer' : 'dialer',
    };
  }

  return { allowed: false, reason: `disallowed_scheme:${scheme}` };
}

function parseInstanceOrigin(instanceUrl: string): string {
  const normalized = normalizeInstanceUrl(instanceUrl);
  const parsed = new URL(normalized);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported Outpost instance URL protocol: ${parsed.protocol}`);
  }
  if (!parsed.host) {
    throw new Error('Outpost instance URL must include a host');
  }
  return parsed.origin;
}

function escapeWebKitRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractDirective(csp: string, directiveName: string): string | null {
  const target = directiveName.toLowerCase();
  for (const part of csp.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const spaceIdx = trimmed.search(/\s/);
    const name = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
    if (name === target) {
      return spaceIdx === -1 ? '' : trimmed.slice(spaceIdx).trim();
    }
  }
  return null;
}

function detectFirewallMode(serverCsp: string, remoteImagesLoaded: boolean): MailHtmlFirewallMode {
  if (!remoteImagesLoaded) {
    return 'blocked';
  }
  const imgSrc = extractDirective(serverCsp, 'img-src') ?? '';
  const tokens = imgSrc
    .split(/\s+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  if (tokens.includes("'self'")) {
    return 'proxy';
  }
  if (tokens.includes('https:') || tokens.includes('http:')) {
    return 'direct';
  }
  return 'blocked';
}

function buildIosContentRuleListJson(
  mode: MailHtmlFirewallMode,
  allowedProxyOrigin: string | null,
): string {
  // Block all network/file schemes by default using simple WebKit NFA-safe patterns.
  const rules: {
    trigger: Record<string, unknown>;
    action: { type: string };
  }[] = [
    { trigger: { 'url-filter': '^https?://.*' }, action: { type: 'block' } },
    { trigger: { 'url-filter': '^wss?://.*' }, action: { type: 'block' } },
    { trigger: { 'url-filter': '^ftp://.*' }, action: { type: 'block' } },
    { trigger: { 'url-filter': '^file://.*' }, action: { type: 'block' } },
    { trigger: { 'url-filter': '^blob:.*' }, action: { type: 'block' } },
  ];

  if (mode === 'proxy' && allowedProxyOrigin) {
    rules.push({
      trigger: {
        'url-filter': `^${escapeWebKitRegex(allowedProxyOrigin)}${escapeWebKitRegex(REMOTE_IMAGE_PROXY_PATH)}\\?.*`,
        'resource-type': ['image'],
      },
      action: { type: 'ignore-previous-rules' },
    });
  } else if (mode === 'direct') {
    rules.push({
      trigger: {
        'url-filter': '^https?://.*',
        'resource-type': ['image'],
      },
      action: { type: 'ignore-previous-rules' },
    });
  }

  return JSON.stringify(rules);
}

export interface CreateSecurityPolicyOptions {
  readonly serverCsp: string;
  readonly remoteImagesLoaded: boolean;
  readonly instanceUrl: string;
}

/**
 * Computes the single-source-of-truth native firewall policy & link allowlist
 * from the server's CSP and remote-image state.
 */
export function createMailHtmlSecurityPolicy(
  options: CreateSecurityPolicyOptions,
): MailHtmlSecurityPolicy {
  const mode = detectFirewallMode(options.serverCsp, options.remoteImagesLoaded);
  const origin = mode === 'proxy' ? parseInstanceOrigin(options.instanceUrl) : null;
  const allowedProxyPrefix = origin ? `${origin}${REMOTE_IMAGE_PROXY_PREFIX}` : null;

  return {
    mode,
    allowedLinkSchemes: [...ALLOWED_LINK_SCHEMES],
    allowedProxyOrigin: origin,
    allowedProxyPath: origin ? REMOTE_IMAGE_PROXY_PATH : null,
    allowedProxyPrefix,
    allowDirectImages: mode === 'direct',
    iosContentRuleListJson: buildIosContentRuleListJson(mode, origin),
  };
}

/**
 * Pure reference evaluator matching the native firewall rules enforced by
 * `WKContentRuleList` (iOS) and `shouldInterceptRequest` (Android).
 */
export function evaluateFirewallRequest(
  policy: MailHtmlSecurityPolicy,
  request: FirewallRequestCheck,
): FirewallDecision {
  const rawUrl = request.url.trim();
  if (!rawUrl) {
    return { allowed: false, reason: 'empty_url' };
  }

  if (rawUrl.toLowerCase() === 'about:blank' && request.isMainFrame) {
    return { allowed: true, reason: 'about_blank_main_frame' };
  }

  if (rawUrl.toLowerCase().startsWith('data:')) {
    if (!request.isMainFrame && request.resourceType === 'image' && RASTER_DATA_URL_RE.test(rawUrl)) {
      return { allowed: true, reason: 'inline_raster_data_url' };
    }
    return { allowed: false, reason: 'disallowed_data_url' };
  }

  if (request.isMainFrame) {
    return { allowed: false, reason: 'main_frame_navigation_blocked' };
  }

  if (request.method.toUpperCase() !== 'GET') {
    return { allowed: false, reason: 'non_get_method_blocked' };
  }

  if (request.resourceType !== 'image') {
    return { allowed: false, reason: `non_image_resource_blocked:${request.resourceType}` };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { allowed: false, reason: 'invalid_url' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { allowed: false, reason: `disallowed_scheme:${parsed.protocol}` };
  }

  if (policy.mode === 'blocked') {
    return { allowed: false, reason: 'remote_images_blocked' };
  }

  if (policy.mode === 'proxy') {
    if (
      policy.allowedProxyOrigin &&
      parsed.origin === policy.allowedProxyOrigin &&
      parsed.pathname === REMOTE_IMAGE_PROXY_PATH &&
      parsed.search.length > 1
    ) {
      return { allowed: true, reason: 'proxy_image_allowed' };
    }
    return { allowed: false, reason: 'proxy_url_mismatch' };
  }

  if (policy.mode === 'direct' && policy.allowDirectImages) {
    return { allowed: true, reason: 'direct_image_allowed' };
  }

  return { allowed: false, reason: 'default_deny' };
}

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function buildEffectiveCsp(policy: MailHtmlSecurityPolicy): string {
  if (policy.mode === 'proxy' && policy.allowedProxyOrigin) {
    return (
      `default-src 'none'; img-src data: ${policy.allowedProxyOrigin}; style-src 'unsafe-inline'; font-src 'none'; ` +
      "script-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; connect-src 'none'; " +
      "media-src 'none'; manifest-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'"
    );
  }
  if (policy.mode === 'direct') {
    return (
      "default-src 'none'; img-src data: https: http:; style-src 'unsafe-inline'; font-src 'none'; " +
      "script-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; connect-src 'none'; " +
      "media-src 'none'; manifest-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'"
    );
  }
  return DEFAULT_BLOCKED_CSP;
}

function replaceMetaCsp(html: string, effectiveCsp: string): string {
  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(effectiveCsp)}"/>`;
  const existingMetaRe = /<meta\s+http-equiv=(?:"|')Content-Security-Policy(?:"|')[^>]*>/i;
  if (existingMetaRe.test(html)) {
    return html.replace(existingMetaRe, metaTag);
  }
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (match) => `${match}${metaTag}`);
  }
  return `${metaTag}${html}`;
}

function ensureViewportMeta(html: string): string {
  if (/<meta\s+[^>]*name=(?:"|')viewport(?:"|')[^>]*>/i.test(html)) {
    return html;
  }
  const viewportTag = '<meta name="viewport" content="width=device-width"/>';
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (match) => `${match}${viewportTag}`);
  }
  return `${viewportTag}${html}`;
}

function rewriteProxyImageUrls(html: string, instanceOrigin: string): string {
  let out = html;
  for (const quote of ['"', '&#34;', "'", '&#39;']) {
    out = out.replaceAll(
      `${quote}${REMOTE_IMAGE_PROXY_PREFIX}`,
      `${quote}${instanceOrigin}${REMOTE_IMAGE_PROXY_PREFIX}`,
    );
  }
  out = out.replaceAll(
    `url(${REMOTE_IMAGE_PROXY_PREFIX}`,
    `url(${instanceOrigin}${REMOTE_IMAGE_PROXY_PREFIX}`,
  );
  return out;
}

export interface PrepareMailHtmlDocumentOptions {
  readonly instanceUrl: string;
  readonly inlineImagesEmbedded?: number;
  readonly inlineImageBytesUsed?: number;
}

/**
 * Finalizes sanitized HTML for `MailHtmlWebView`: computes firewall policy,
 * rewrites proxy-ON root-relative `/api/v1/mail/remote-image?...` URLs to
 * absolute `https://<instance-host>/api/v1/mail/remote-image?...`, and narrows
 * `<meta http-equiv="Content-Security-Policy">` to match.
 */
export function prepareMailHtmlDocument(
  doc: MailMessageHtmlResource,
  options: PrepareMailHtmlDocumentOptions,
): PreparedMailHtml {
  const securityPolicy = createMailHtmlSecurityPolicy({
    serverCsp: doc.content_security_policy,
    remoteImagesLoaded: doc.remote_images_loaded,
    instanceUrl: options.instanceUrl,
  });
  const effectiveCsp = buildEffectiveCsp(securityPolicy);
  let html = doc.html;
  if (securityPolicy.mode === 'proxy' && securityPolicy.allowedProxyOrigin) {
    html = rewriteProxyImageUrls(html, securityPolicy.allowedProxyOrigin);
  }
  html = ensureViewportMeta(html);
  html = replaceMetaCsp(html, effectiveCsp);

  return {
    messageId: doc.id,
    html,
    contentSecurityPolicy: effectiveCsp,
    securityPolicy,
    remoteContentBlocked: doc.remote_content_blocked,
    blockedRemoteCount: doc.blocked_remote_count,
    remoteImagesLoaded: doc.remote_images_loaded,
    remoteImageCount: doc.remote_image_count,
    senderAddress: doc.sender_address,
    senderAlwaysLoads: doc.sender_always_loads,
    inlineImagesEmbedded: options.inlineImagesEmbedded ?? 0,
    inlineImageBytesUsed: options.inlineImageBytesUsed ?? 0,
  };
}

// Base64 encoder that works identically in Hermes, React Native, and Node
// without relying on Node's `Buffer` or `btoa` binary-string limits on ~48 MiB images.
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function bytesToBase64(bytes: Uint8Array): string {
  const len = bytes.length;
  if (len === 0) return '';
  const chunks: string[] = [];
  // Chunk to keep intermediate string concatenation memory flat on large (~48 MiB) images.
  const chunkSize = 24_576; // multiple of 3 bytes
  for (let offset = 0; offset < len; offset += chunkSize) {
    const end = Math.min(len, offset + chunkSize);
    let out = '';
    for (let i = offset; i < end; i += 3) {
      const b0 = bytes[i] ?? 0;
      const hasB1 = i + 1 < end;
      const hasB2 = i + 2 < end;
      const b1 = hasB1 ? (bytes[i + 1] ?? 0) : 0;
      const b2 = hasB2 ? (bytes[i + 2] ?? 0) : 0;

      const triplet = (b0 << 16) | (b1 << 8) | b2;
      out += BASE64_ALPHABET[(triplet >> 18) & 0x3f] ?? '';
      out += BASE64_ALPHABET[(triplet >> 12) & 0x3f] ?? '';
      out += hasB1 ? (BASE64_ALPHABET[(triplet >> 6) & 0x3f] ?? '') : '=';
      out += hasB2 ? (BASE64_ALPHABET[triplet & 0x3f] ?? '') : '=';
    }
    chunks.push(out);
  }
  return chunks.join('');
}

function matchesAscii(bytes: Uint8Array, offset: number, ascii: string): boolean {
  if (bytes.length < offset + ascii.length) return false;
  for (let i = 0; i < ascii.length; i++) {
    if (bytes[offset + i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Magic-byte raster image MIME sniffer matching `internal/mail/message_html.go`.
 * Strictly allows only PNG, JPEG, GIF, WebP, AVIF, and BMP — never SVG or HTML.
 */
export function sniffRasterImageMime(bytes: Uint8Array): AllowedInlineImageMimeType | null {
  if (bytes.length >= 8) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    ) {
      return 'image/png';
    }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (matchesAscii(bytes, 0, 'GIF87a') || matchesAscii(bytes, 0, 'GIF89a')) {
    return 'image/gif';
  }
  if (bytes.length >= 12 && matchesAscii(bytes, 0, 'RIFF') && matchesAscii(bytes, 8, 'WEBP')) {
    return 'image/webp';
  }
  if (
    bytes.length >= 12 &&
    matchesAscii(bytes, 4, 'ftyp') &&
    (matchesAscii(bytes, 8, 'avif') || matchesAscii(bytes, 8, 'avis'))
  ) {
    return 'image/avif';
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image/bmp';
  }
  return null;
}

function normalizeDeclaredContentType(header: string | null): string {
  if (!header) return '';
  const semi = header.indexOf(';');
  return (semi === -1 ? header : header.slice(0, semi)).trim().toLowerCase();
}

function resolveSameOriginInlineUrl(rawUrl: string, instanceOrigin: string): string | null {
  try {
    const resolved = new URL(rawUrl, instanceOrigin);
    if (resolved.origin !== instanceOrigin) {
      return null;
    }
    return resolved.toString();
  } catch {
    return null;
  }
}

export interface FetchAndPrepareMailHtmlOptions {
  readonly instanceUrl: string;
  readonly messageId: string;
  readonly accessToken: string;
  readonly loadRemote?: boolean;
  readonly protocolRevision?: number;
  readonly maxInlineImageBytes?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Fetches `GET /api/v1/mail/messages/{id}/html` and each same-origin
 * `inline_images[i].url` using the User's OAuth Bearer token, enforces the
 * raster MIME allowlist (header + magic-byte sniffing, rejecting SVG/HTML) and
 * 48 MiB budget, substitutes `data:` URLs into the sanitized HTML, and computes
 * the native firewall policy — never exposing any Bearer token or cookie to the WebView.
 */
export async function fetchAndPrepareMailHtml(
  options: FetchAndPrepareMailHtmlOptions,
): Promise<PreparedMailHtml> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const instanceOrigin = parseInstanceOrigin(options.instanceUrl);
  const protocolRevision = options.protocolRevision ?? 1;
  const maxBytes = options.maxInlineImageBytes ?? MAX_INLINE_IMAGE_BUDGET_BYTES;

  const authHeaders: Record<string, string> = {
    Authorization: `Bearer ${options.accessToken}`,
    [MOBILE_PROTOCOL_HEADER]: String(protocolRevision),
    Accept: 'application/json',
  };

  const query = options.loadRemote ? '?load_remote=true' : '';
  const htmlUrl = `${instanceOrigin}/api/v1/mail/messages/${encodeURIComponent(options.messageId)}/html${query}`;
  const htmlResponse = await fetchFn(htmlUrl, {
    method: 'GET',
    headers: authHeaders,
    signal: options.signal,
  });

  if (!htmlResponse.ok) {
    throw new Error(`Failed to fetch message HTML (${htmlResponse.status})`);
  }

  const doc = (await htmlResponse.json()) as MailMessageHtmlResource;
  const inlineImages = doc.inline_images ?? [];

  let html = doc.html;
  let remainingBytes = maxBytes;
  let embeddedCount = 0;
  let usedBytes = 0;

  // Enforce the cumulative 48 MiB inline-image budget sequentially BEFORE decoding
  // and base64-encoding each image so peak memory never exceeds the budget.
  for (const img of inlineImages) {
    if (remainingBytes <= 0) {
      break;
    }
    const targetUrl = resolveSameOriginInlineUrl(img.url, instanceOrigin);
    if (!targetUrl) {
      continue;
    }

    // Count how many times this inline URL appears before fetching it so we can
    // enforce the remaining cumulative budget up front.
    let totalOccurrences = 0;
    for (const quote of ['"', '&#34;']) {
      const needle = `${quote}${img.url}${quote}`;
      totalOccurrences += html.split(needle).length - 1;
    }
    if (totalOccurrences === 0) {
      continue;
    }

    try {
      const res = await fetchFn(targetUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${options.accessToken}`,
          [MOBILE_PROTOCOL_HEADER]: String(protocolRevision),
        },
        signal: options.signal,
      });
      if (!res.ok) continue;

      const declaredMime = normalizeDeclaredContentType(res.headers.get('content-type'));
      if (declaredMime && !ALLOWED_INLINE_IMAGE_MIME_SET.has(declaredMime)) {
        continue;
      }

      const contentLengthHeader = res.headers.get('content-length');
      if (contentLengthHeader) {
        const declaredSize = Number.parseInt(contentLengthHeader, 10);
        if (Number.isFinite(declaredSize) && declaredSize > remainingBytes) {
          continue;
        }
      }

      const buffer = await res.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      if (bytes.byteLength === 0 || bytes.byteLength > remainingBytes) {
        continue;
      }

      const sniffedMime = sniffRasterImageMime(bytes);
      if (!sniffedMime || !ALLOWED_INLINE_IMAGE_MIME_SET.has(sniffedMime)) {
        continue;
      }

      // Verify at least one occurrence fits within remainingBytes before base64 encoding.
      let quoteFits = false;
      for (const quote of ['"', '&#34;']) {
        const needle = `${quote}${img.url}${quote}`;
        const occurrences = html.split(needle).length - 1;
        if (occurrences > 0 && occurrences * bytes.byteLength <= remainingBytes) {
          quoteFits = true;
          break;
        }
      }
      if (!quoteFits) {
        continue;
      }

      const dataUrl = `data:${sniffedMime};base64,${bytesToBase64(bytes)}`;
      let imageEmbedded = false;
      for (const quote of ['"', '&#34;']) {
        const needle = `${quote}${img.url}${quote}`;
        const parts = html.split(needle);
        const occurrences = parts.length - 1;
        if (occurrences === 0) continue;
        const cost = occurrences * bytes.byteLength;
        if (cost > remainingBytes) continue;
        remainingBytes -= cost;
        usedBytes += cost;
        html = parts.join(`${quote}${dataUrl}${quote}`);
        imageEmbedded = true;
      }
      if (imageEmbedded) {
        embeddedCount += 1;
      }
    } catch (err) {
      if (options.signal?.aborted) throw err;
    }
  }

  return prepareMailHtmlDocument(
    { ...doc, html },
    {
      instanceUrl: instanceOrigin,
      inlineImagesEmbedded: embeddedCount,
      inlineImageBytesUsed: usedBytes,
    },
  );
}

export interface MailHtmlCacheStorage {
  getValue<T = unknown>(key: string): Promise<T | null>;
  setValue<T = unknown>(key: string, value: T, updatedAt?: string): Promise<void>;
  deleteValue(key: string): Promise<void>;
  readonly withDatabase?: CacheStore['withDatabase'];
  readonly withTransaction?: CacheStore['withTransaction'];
}

export interface CreateMailHtmlOfflineCacheOptions {
  readonly diskFullGuard?: DiskFullGuard;
}

export interface MailHtmlOfflineCacheSaveOptions {
  readonly loadRemoteRequested?: boolean;
  readonly updatedAt?: string;
  readonly diskFullGuard?: DiskFullGuard;
}

export interface MailHtmlOfflineCache {
  keyFor(workspaceId: string, messageId: string): string;
  read(workspaceId: string, messageId: string): Promise<PreparedMailHtml | null>;
  save(
    workspaceId: string,
    doc: PreparedMailHtml,
    options?: MailHtmlOfflineCacheSaveOptions,
  ): Promise<boolean>;
  remove(workspaceId: string, messageId: string): Promise<void>;
}

export function mailHtmlCacheKey(workspaceId: string, messageId: string): string {
  return `mail:html:${workspaceId}:${messageId}`;
}

function isStrictlyBlockedOfflineDoc(doc: PreparedMailHtml | null | undefined): doc is PreparedMailHtml {
  if (!doc || typeof doc !== 'object') return false;
  if (doc.remoteImagesLoaded !== false) return false;
  if (!doc.securityPolicy || doc.securityPolicy.mode !== 'blocked') return false;
  if (typeof doc.html !== 'string' || typeof doc.messageId !== 'string') return false;
  if (containsRemoteImageProxyUrl(doc.html)) return false;
  return true;
}

function isBulkCacheCapable(storage: MailHtmlCacheStorage): storage is CacheStore {
  return (
    typeof storage.withDatabase === 'function' &&
    typeof storage.withTransaction === 'function'
  );
}

/**
 * Offline cache helper for prepared mail HTML.
 * Strictly persists ONLY `load_remote=false` documents (with inlined `cid:`
 * `data:` URLs and zero signed remote-image proxy URLs) so expiring 24-hour
 * signed remote-image proxy URLs or direct remote-image state are never
 * persisted across mounts/sessions (ADR-0034).
 *
 * When backed by a full `CacheStore`, reads and writes `mail_cached_messages.safe_html_json`
 * first (falling back to `key_value` when no indexed message row exists yet) and
 * degrades cleanly to `false` on disk-full errors without throwing.
 */
export function createMailHtmlOfflineCache(
  storage: MailHtmlCacheStorage,
  cacheOptions?: CreateMailHtmlOfflineCacheOptions,
): MailHtmlOfflineCache {
  return {
    keyFor: mailHtmlCacheKey,

    async read(workspaceId: string, messageId: string): Promise<PreparedMailHtml | null> {
      if (isBulkCacheCapable(storage)) {
        const indexed = await getCachedMailSafeHtml(storage, messageId).catch(() => null);
        if (isStrictlyBlockedOfflineDoc(indexed as PreparedMailHtml | null)) {
          return indexed as unknown as PreparedMailHtml;
        }
      }
      const stored = await storage.getValue<PreparedMailHtml>(
        mailHtmlCacheKey(workspaceId, messageId),
      );
      if (!isStrictlyBlockedOfflineDoc(stored)) {
        return null;
      }
      return stored;
    },

    async save(
      workspaceId: string,
      doc: PreparedMailHtml,
      options?: MailHtmlOfflineCacheSaveOptions,
    ): Promise<boolean> {
      if (options?.loadRemoteRequested === true) {
        return false;
      }
      if (!isStrictlyBlockedOfflineDoc(doc)) {
        return false;
      }
      const guard = options?.diskFullGuard ?? cacheOptions?.diskFullGuard;
      if (guard?.isDiskFull()) {
        return false;
      }
      if (isBulkCacheCapable(storage)) {
        const savedIndexed = await saveCachedMailSafeHtml(storage, doc.messageId, doc, {
          now: options?.updatedAt,
          diskFullGuard: guard,
        });
        if (savedIndexed) {
          return true;
        }
        if (guard?.isDiskFull()) {
          return false;
        }
      }
      const writeKv = async () => {
        await storage.setValue(mailHtmlCacheKey(workspaceId, doc.messageId), doc, options?.updatedAt);
        return true;
      };
      const outcome = guard
        ? await guard.run(writeKv)
        : await runWithDiskFullGuard(writeKv);
      return outcome.ok ? outcome.value : false;
    },

    async remove(workspaceId: string, messageId: string): Promise<void> {
      await storage.deleteValue(mailHtmlCacheKey(workspaceId, messageId));
    },
  };
}
