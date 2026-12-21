import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  Image,
  StyleSheet,
  View,
  type ImageProps,
  type ImageStyle,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { parse as parseSvgXml, SvgXml } from 'react-native-svg';

import { DEFAULT_MOBILE_PROTOCOL_REVISION } from '../../modules/outpost-auth-store/src/types';
import type { AutomaticFileCache } from '../storage/automatic-file-cache';
import { writeScopedCacheFile } from '../storage/scoped-cache-file';
import {
  clearAuthorizedImageAuthRefreshSuppressed,
  clearAuthorizedImageCache as clearAuthorizedImageCacheImpl,
  clearInFlightAuthorizedImageFetch,
  evictAuthorizedImageCache as evictAuthorizedImageCacheImpl,
  getBoundedAuthorizedImageCache,
  getEvictionOnlyVersionForUrl,
  getInFlightAuthorizedImageFetch,
  getRetryVersionForUrl,
  markAuthorizedImageAuthRefreshSuppressed,
  notifyAuthorizedImageAuthRefreshed as notifyAuthorizedImageAuthRefreshedImpl,
  resolveAuthorizedImageTarget as resolveAuthorizedImageTargetImpl,
  setBoundedAuthorizedImageCache,
  setInFlightAuthorizedImageFetch,
  subscribeAuthorizedImageCacheEpoch,
  type ResolvedAuthorizedMedia,
  type ResolvedImageTarget,
} from './authorized-image-cache';
import type { AuthSessionState, RefreshTokenResult } from './contracts';
import { MOBILE_PROTOCOL_HEADER } from './http';
import { useOptionalMobileRuntime } from './mobile-runtime-context';
import { useOptionalCoreRuntime } from './root-providers';
import { sha256Hex } from './sha256';

const INLINE_DATA_URI_MAX_BYTES = 256 * 1024;
const MAX_SVG_BYTES = 512 * 1024;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export type { ResolvedAuthorizedMedia, ResolvedImageTarget };

function getAuthSessionInstanceUrl(state: AuthSessionState | undefined): string | null {
  if (state?.status === 'signed_in' || state?.status === 'app_too_old') {
    return state.instanceUrl;
  }
  return null;
}

function releaseUnreadResponseBody(res: Response | null | undefined): void {
  if (!res || res.bodyUsed) {
    return;
  }
  const body = res.body as { cancel?: () => Promise<unknown> | unknown } | null | undefined;
  if (body && typeof body.cancel === 'function') {
    void Promise.resolve(body.cancel()).catch(() => undefined);
  }
}

function encodeBytesBase64(bytes: Uint8Array): string {
  let out = '';
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const a = bytes[i] ?? 0;
    const b = i + 1 < len ? (bytes[i + 1] ?? 0) : 0;
    const c = i + 2 < len ? (bytes[i + 2] ?? 0) : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += BASE64_ALPHABET[(triple >> 18) & 63];
    out += BASE64_ALPHABET[(triple >> 12) & 63];
    out += i + 1 < len ? BASE64_ALPHABET[(triple >> 6) & 63] : '=';
    out += i + 2 < len ? BASE64_ALPHABET[triple & 63] : '=';
  }
  return out;
}

function decodeBase64ToBytes(encoded: string): Uint8Array | null {
  const clean = encoded.replace(/\s+/g, '');
  if (!clean || clean.length % 4 === 1) {
    return null;
  }
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = BASE64_ALPHABET.indexOf(clean[i] ?? '');
    const c1 = BASE64_ALPHABET.indexOf(clean[i + 1] ?? '');
    const ch2 = clean[i + 2];
    const ch3 = clean[i + 3];
    const c2 = ch2 === '=' || ch2 === undefined ? -1 : BASE64_ALPHABET.indexOf(ch2);
    const c3 = ch3 === '=' || ch3 === undefined ? -1 : BASE64_ALPHABET.indexOf(ch3);
    if (c0 < 0 || c1 < 0 || (ch2 !== '=' && ch2 !== undefined && c2 < 0) || (ch3 !== '=' && ch3 !== undefined && c3 < 0)) {
      return null;
    }
    const triple = (c0 << 18) | (c1 << 12) | ((c2 >= 0 ? c2 : 0) << 6) | (c3 >= 0 ? c3 : 0);
    out.push((triple >> 16) & 0xff);
    if (c2 >= 0) out.push((triple >> 8) & 0xff);
    if (c3 >= 0) out.push(triple & 0xff);
  }
  return new Uint8Array(out);
}

function decodeLatin1Bytes(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += String.fromCharCode(bytes[i] ?? 0);
  }
  return out;
}

function decodeUtf8Bytes(bytes: Uint8Array): string {
  if (typeof TextDecoder !== 'undefined') {
    return new TextDecoder('utf-8').decode(bytes);
  }
  return decodeLatin1Bytes(bytes);
}

function encodeUtf8Bytes(text: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text);
  }
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        bytes.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f),
        );
        i += 1;
        continue;
      }
      bytes.push(0xef, 0xbf, 0xbd);
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(bytes);
}

const SVG_NON_VISUAL_TAGS = new Set([
  'defs',
  'title',
  'desc',
  'metadata',
  'style',
  'lineargradient',
  'radialgradient',
  'clippath',
  'mask',
  'pattern',
  'symbol',
  'filter',
  'marker',
]);

function hasDrawableSvgContent(node: {
  readonly tag?: unknown;
  readonly children?: readonly unknown[];
}): boolean {
  const children = Array.isArray(node.children) ? node.children : [];
  for (const child of children) {
    if (!child || typeof child !== 'object') {
      continue;
    }
    const el = child as { readonly tag?: unknown; readonly children?: readonly unknown[] };
    const tag = typeof el.tag === 'string' ? el.tag.toLowerCase() : '';
    if (!tag || SVG_NON_VISUAL_TAGS.has(tag)) {
      continue;
    }
    if (tag === 'g' || tag === 'a' || tag === 'switch' || tag === 'svg') {
      if (hasDrawableSvgContent(el)) {
        return true;
      }
      continue;
    }
    return true;
  }
  return false;
}

function isLatin1Declared(bytes: Uint8Array, rawContentType?: string | null): boolean {
  if (rawContentType && /charset\s*=\s*["']?(?:iso-?8859-1|latin-?1|windows-1252)\b/i.test(rawContentType)) {
    return true;
  }
  // Inspect ASCII prefix for <?xml ... encoding="iso-8859-1"?> (e.g. apple.com BIMI logos).
  const prefixLen = Math.min(bytes.length, 256);
  let prefix = '';
  for (let i = 0; i < prefixLen; i += 1) {
    prefix += String.fromCharCode(bytes[i] ?? 0);
  }
  return /<\?xml[^>]*encoding\s*=\s*["'](?:iso-?8859-1|latin-?1|windows-1252)["']/i.test(prefix);
}

function decodeSvgBytes(bytes: Uint8Array, rawContentType?: string | null): string {
  if (isLatin1Declared(bytes, rawContentType)) {
    return decodeLatin1Bytes(bytes);
  }
  return decodeUtf8Bytes(bytes);
}

function isSvgContentType(contentType: string): boolean {
  return contentType.includes('image/svg+xml');
}

/**
 * Sanitizes and validates an SVG XML payload before rendering via `SvgXml`:
 * - Strips BOM, XML prolog, DOCTYPE, and comments; rejects entity declarations.
 * - Removes dangerous elements (`<script>`, `<foreignObject>`, embedded objects/media)
 *   and inline event-handler attributes / `javascript:` URLs.
 * - Synthesizes `viewBox` from numeric `width`/`height` when missing so logos scale
 *   crisply inside circular avatar containers.
 * - Verifies parseability via `react-native-svg`'s `parse()` with a root `<svg>` tag.
 */
export function sanitizeSvgXml(rawXml: string): string | null {
  if (!rawXml || rawXml.length > MAX_SVG_BYTES) {
    return null;
  }
  let xml = rawXml.replace(/^\uFEFF/, '').trim();
  if (!xml) {
    return null;
  }
  if (/<!ENTITY\b/i.test(xml)) {
    return null;
  }

  xml = xml
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();

  // Strip potentially unsafe elements (paired and self-closing).
  xml = xml
    .replace(
      /<\s*(script|foreignObject|iframe|object|embed|audio|video)\b[\s\S]*?<\s*\/\s*\1\s*>/gi,
      '',
    )
    .replace(/<\s*(script|foreignObject|iframe|object|embed|audio|video)\b[^>]*\/\s*>/gi, '');

  // Strip inline event handlers (onload=..., onclick=..., etc.) and javascript: hrefs.
  xml = xml
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(
      /\s+(?:xlink:)?href\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*')/gi,
      '',
    )
    .trim();

  if (!/^<svg\b/i.test(xml)) {
    return null;
  }

  // Synthesize viewBox when an SVG provides only numeric width/height so SvgXml scales cleanly.
  xml = xml.replace(/^<svg\b([^>]*)>/i, (full, attrs: string) => {
    if (/\bviewBox\s*=/i.test(attrs)) {
      return full;
    }
    const wMatch = /\bwidth\s*=\s*["']\s*([0-9]+(?:\.[0-9]+)?)(?:px)?\s*["']/i.exec(attrs);
    const hMatch = /\bheight\s*=\s*["']\s*([0-9]+(?:\.[0-9]+)?)(?:px)?\s*["']/i.exec(attrs);
    if (!wMatch || !hMatch) {
      return full;
    }
    const w = Number(wMatch[1]);
    const h = Number(hMatch[1]);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
      return full;
    }
    return `<svg${attrs} viewBox="0 0 ${w} ${h}">`;
  });

  try {
    let hasDrawable = false;
    const ast = parseSvgXml(xml, (root) => {
      hasDrawable = hasDrawableSvgContent(root);
      return root;
    });
    if (!ast || ast.tag.toLowerCase() !== 'svg' || !hasDrawable) {
      return null;
    }
    return xml;
  } catch {
    return null;
  }
}

function decodeSvgDataUri(uri: string): string | null {
  const match = /^data:image\/svg\+xml([^,]*),([\s\S]*)$/i.exec(uri.trim());
  if (!match) {
    return null;
  }
  const meta = (match[1] ?? '').toLowerCase();
  const payload = match[2] ?? '';
  try {
    if (meta.includes(';base64')) {
      const bytes = decodeBase64ToBytes(payload);
      if (!bytes) {
        return null;
      }
      return sanitizeSvgXml(decodeUtf8Bytes(bytes));
    }
    return sanitizeSvgXml(decodeURIComponent(payload));
  } catch {
    return null;
  }
}

function extensionForMime(mime: string): string {
  if (mime.includes('png')) return '.png';
  if (mime.includes('webp')) return '.webp';
  if (mime.includes('gif')) return '.gif';
  if (mime.includes('svg')) return '.svg';
  return '.jpg';
}

/**
 * Evicts a specific Contact photo or API image URL from the in-memory cache and
 * notifies mounted `AuthorizedImage` instances so updated photos re-fetch immediately.
 */
export function evictAuthorizedImageCache(
  uri: string | null | undefined,
  instanceUrl?: string | null,
): number {
  return evictAuthorizedImageCacheImpl(uri, instanceUrl);
}

/**
 * Notifies mounted `AuthorizedImage` / `PersonAvatar` instances that a fresh
 * access token was obtained (or auth recovered), clearing latched failure states
 * so failed images retry without re-fetching already-cached healthy images.
 */
export function notifyAuthorizedImageAuthRefreshed(): void {
  notifyAuthorizedImageAuthRefreshedImpl();
}

/**
 * Subscribes to cache-eviction and auth-refresh version ticks for a specific
 * image URL so parent avatars clear latched failure state when a Contact photo
 * is updated or auth refreshes.
 */
export function useAuthorizedImageEvictionEpoch(
  uri: string | null | undefined,
  instanceUrl?: string | null,
): number {
  const coreRuntime = useOptionalCoreRuntime();
  const effectiveInstanceUrl =
    instanceUrl !== undefined
      ? instanceUrl
      : getAuthSessionInstanceUrl(coreRuntime?.authSession.state);
  const target = useMemo(
    () => resolveAuthorizedImageTarget(uri, effectiveInstanceUrl),
    [effectiveInstanceUrl, uri],
  );
  const targetUrl = target?.url ?? null;
  return useSyncExternalStore(
    subscribeAuthorizedImageCacheEpoch,
    () => getRetryVersionForUrl(targetUrl),
    () => 0,
  );
}

/** Clears the in-memory authenticated image URI cache (called on sign-out / terminal wipe). */
export function clearAuthorizedImageCache(): void {
  clearAuthorizedImageCacheImpl();
}

/**
 * Resolves a contact photo / mail avatar / BIMI logo URL against the active
 * Outpost Instance origin and reports whether Bearer authentication is required.
 */
export function resolveAuthorizedImageTarget(
  rawUri: string | null | undefined,
  instanceUrl: string | null | undefined,
): ResolvedImageTarget | null {
  return resolveAuthorizedImageTargetImpl(rawUri, instanceUrl);
}

export interface UseAuthorizedImageUriOptions {
  readonly uri: string | null | undefined;
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: () => Promise<string | null>;
  readonly refreshSession?: () => Promise<RefreshTokenResult>;
  readonly automaticCacheDir?: string | null;
  readonly automaticFileCache?: AutomaticFileCache | null;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Resolves and fetches Bearer-protected Outpost API images (contact photos,
 * sender avatars, BIMI logos) into:
 * - native sanitized SVG XML strings (`svgXml`) when `image/svg+xml` is returned
 * - memory `data:` URIs (for small raster images) or Outpost's wipe-scoped
 *   `automaticCacheDir` (for larger photos), avoiding 401s from React Native's
 *   unauthenticated `<Image>` loader and keeping all bytes within ADR-0036's wipe scope.
 */
export function useAuthorizedImageUri(options: UseAuthorizedImageUriOptions): {
  readonly resolvedUri: string | null;
  readonly svgXml: string | null;
  readonly failed: boolean;
  readonly epoch: number;
} {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();

  const instanceUrl =
    options.instanceUrl !== undefined
      ? options.instanceUrl
      : getAuthSessionInstanceUrl(coreRuntime?.authSession.state);
  const explicitGetAccessToken = options.getAccessToken;
  const getAccessToken = useMemo(() => {
    if (explicitGetAccessToken) {
      return explicitGetAccessToken;
    }
    if (coreRuntime) {
      return () => coreRuntime.authSession.getAccessToken();
    }
    return undefined;
  }, [coreRuntime, explicitGetAccessToken]);
  const explicitRefreshSession = options.refreshSession;
  const signOutController = mobileRuntime?.signOutController ?? null;
  const refreshTokenOn401 = useCallback(
    async (staleAccessToken: string | null): Promise<string | null> => {
      if (explicitRefreshSession) {
        try {
          const result = await explicitRefreshSession();
          return result.status === 'ok' ? result.accessToken : null;
        } catch {
          return null;
        }
      }
      if (signOutController) {
        try {
          const outcome = await signOutController.handleApiAuthFailure(
            { origin: 'api', status: 401 },
            { staleAccessToken },
          );
          return outcome.action === 'retry_with_token' ? outcome.accessToken : null;
        } catch {
          return null;
        }
      }
      if (coreRuntime?.authSession.refreshSession) {
        try {
          const result = await coreRuntime.authSession.refreshSession();
          return result.status === 'ok' ? result.accessToken : null;
        } catch {
          return null;
        }
      }
      return null;
    },
    [coreRuntime, explicitRefreshSession, signOutController],
  );
  const automaticCacheDir =
    options.automaticCacheDir !== undefined
      ? options.automaticCacheDir
      : mobileRuntime?.storage?.layout.automaticCacheDir ?? null;
  const automaticFileCache =
    options.automaticFileCache !== undefined
      ? options.automaticFileCache
      : mobileRuntime?.automaticFileCache ?? null;
  const runtimeApiFetch = mobileRuntime?.apiFetch ?? null;
  const usedRuntimeApiFetch = !options.fetchImpl && Boolean(runtimeApiFetch);
  const fetchFn = options.fetchImpl ?? runtimeApiFetch ?? globalThis.fetch;

  const target = useMemo(
    () => resolveAuthorizedImageTarget(options.uri, instanceUrl),
    [options.uri, instanceUrl],
  );
  const targetUrl = target?.url ?? null;
  const epoch = useSyncExternalStore(
    subscribeAuthorizedImageCacheEpoch,
    () => getRetryVersionForUrl(targetUrl),
    () => 0,
  );

  const inlineSvgResult = useMemo(() => {
    if (!target || target.requiresAuth || !/^data:image\/svg\+xml/i.test(target.url)) {
      return null;
    }
    return {
      xml: decodeSvgDataUri(target.url),
    };
  }, [target]);

  const cachedEntry = target?.requiresAuth
    ? getBoundedAuthorizedImageCache(target.url)
    : undefined;

  const needsAsyncAuthFetch = Boolean(
    target &&
      target.requiresAuth &&
      !cachedEntry &&
      getAccessToken &&
      typeof fetchFn === 'function' &&
      /^https?:\/\//iu.test(target.url),
  );

  const [state, setState] = useState<{
    readonly targetUrl: string | null;
    readonly epoch: number;
    readonly media: ResolvedAuthorizedMedia | null;
    readonly failed: boolean;
  }>({
    targetUrl: null,
    epoch: -1,
    media: null,
    failed: false,
  });

  useEffect(() => {
    if (!needsAsyncAuthFetch || !target || !getAccessToken || typeof fetchFn !== 'function') {
      return;
    }

    let cancelled = false;
    const urlToFetch = target.url;
    const fetchEpoch = epoch;
    const startEvictionVersion = getEvictionOnlyVersionForUrl(urlToFetch);

    const load = async (): Promise<ResolvedAuthorizedMedia | null> => {
      const existingFlight = getInFlightAuthorizedImageFetch(urlToFetch);
      if (existingFlight) {
        return existingFlight;
      }

      const promise = (async (): Promise<ResolvedAuthorizedMedia | null> => {
        const urlHash = sha256Hex(urlToFetch).slice(0, 32);
        const diskCacheKey = `scoped:auth-images/${urlHash}`;
        const existingDiskEntry = automaticFileCache
          ? await automaticFileCache.get(diskCacheKey, { touch: false }).catch(() => null)
          : null;

        const cacheIfCurrent = (media: ResolvedAuthorizedMedia): ResolvedAuthorizedMedia => {
          if (getEvictionOnlyVersionForUrl(urlToFetch) === startEvictionVersion) {
            clearAuthorizedImageAuthRefreshSuppressed(urlToFetch);
            setBoundedAuthorizedImageCache(urlToFetch, media);
          }
          return media;
        };

        const resolveCachedDiskMedia = async (): Promise<ResolvedAuthorizedMedia | null> => {
          if (!existingDiskEntry || !automaticFileCache) {
            return null;
          }
          const touched =
            (await automaticFileCache.get(diskCacheKey, { touch: true }).catch(() => null)) ??
            existingDiskEntry;
          if (touched.mimeType && isSvgContentType(touched.mimeType)) {
            const cachedBytes = await automaticFileCache
              .readBytes(diskCacheKey, { touch: false })
              .catch(() => null);
            if (!cachedBytes || cachedBytes.byteLength === 0 || cachedBytes.byteLength > MAX_SVG_BYTES) {
              return null;
            }
            const sanitized = sanitizeSvgXml(decodeSvgBytes(cachedBytes, touched.mimeType));
            if (!sanitized) {
              return null;
            }
            return cacheIfCurrent({ kind: 'svg', xml: sanitized });
          }
          return cacheIfCurrent({ kind: 'raster', uri: touched.absolutePath });
        };

        try {
          const attemptFetch = async (bearerToken: string | null): Promise<Response> => {
            const headers: Record<string, string> = {};
            if (!usedRuntimeApiFetch) {
              headers[MOBILE_PROTOCOL_HEADER] = String(DEFAULT_MOBILE_PROTOCOL_REVISION);
            }
            if (bearerToken) {
              headers.Authorization = `Bearer ${bearerToken}`;
            }
            if (existingDiskEntry?.contentEtag) {
              headers['If-None-Match'] = existingDiskEntry.contentEtag;
            }
            return fetchFn(urlToFetch, {
              method: 'GET',
              headers,
            });
          };

          const token = (await getAccessToken()) ?? null;
          let res = await attemptFetch(token);
          // `runtimeApiFetch` (`createRuntimeApiFetch`) already handles one 401 refresh + retry.
          let attempted401Refresh = usedRuntimeApiFetch;

          if (res.status === 401 && !usedRuntimeApiFetch) {
            releaseUnreadResponseBody(res);
            const refreshedToken = await refreshTokenOn401(token);
            if (refreshedToken) {
              attempted401Refresh = true;
              notifyAuthorizedImageAuthRefreshed();
              res = await attemptFetch(refreshedToken);
            }
          }

          if (res.status === 304 && existingDiskEntry) {
            releaseUnreadResponseBody(res);
            return resolveCachedDiskMedia();
          }
          if (!res.ok) {
            releaseUnreadResponseBody(res);
            if (res.status === 404) {
              if (getEvictionOnlyVersionForUrl(urlToFetch) === startEvictionVersion) {
                markAuthorizedImageAuthRefreshSuppressed(urlToFetch);
              }
              if (existingDiskEntry && automaticFileCache) {
                await automaticFileCache.remove(diskCacheKey).catch(() => undefined);
              }
            } else if (res.status === 401) {
              // Suppress further auth-refresh retries when a 401 persisted even
              // after refreshing the token so multiple 401 images cannot ping-pong.
              if (
                attempted401Refresh &&
                getEvictionOnlyVersionForUrl(urlToFetch) === startEvictionVersion
              ) {
                markAuthorizedImageAuthRefreshSuppressed(urlToFetch);
              }
              if (existingDiskEntry) {
                return resolveCachedDiskMedia();
              }
            } else if ((res.status === 426 || res.status >= 500) && existingDiskEntry) {
              return resolveCachedDiskMedia();
            }
            return null;
          }
          const rawContentType = res.headers.get('content-type');
          const contentType =
            rawContentType?.split(';')[0]?.trim().toLowerCase() || 'image/jpeg';
          const buffer = await res.arrayBuffer();
          const bytes = new Uint8Array(buffer);
          if (bytes.byteLength === 0) {
            return null;
          }

          if (isSvgContentType(contentType)) {
            if (bytes.byteLength > MAX_SVG_BYTES) {
              return null;
            }
            const rawXml = decodeSvgBytes(bytes, rawContentType);
            const sanitized = sanitizeSvgXml(rawXml);
            if (!sanitized) {
              return null;
            }
            if (automaticFileCache) {
              const sanitizedBytes = encodeUtf8Bytes(sanitized);
              await writeScopedCacheFile({
                automaticCache: automaticFileCache,
                automaticCacheDir,
                subDir: 'auth-images',
                filename: `${urlHash}.svg`,
                cacheKey: diskCacheKey,
                bytes: sanitizedBytes,
                contentEtag: res.headers.get('etag'),
                mimeType: 'image/svg+xml',
              }).catch(() => undefined);
            }
            return cacheIfCurrent({ kind: 'svg', xml: sanitized });
          }

          let localUri: string;
          if (bytes.byteLength <= INLINE_DATA_URI_MAX_BYTES) {
            localUri = `data:${contentType};base64,${encodeBytesBase64(bytes)}`;
          } else {
            const filename = `${urlHash}${extensionForMime(contentType)}`;
            const written = await writeScopedCacheFile({
              automaticCache: automaticFileCache,
              automaticCacheDir,
              subDir: 'auth-images',
              filename,
              cacheKey: diskCacheKey,
              bytes,
              contentEtag: res.headers.get('etag'),
              mimeType: contentType,
            });
            localUri = written.uri;
          }

          return cacheIfCurrent({ kind: 'raster', uri: localUri });
        } catch {
          // Offline / transient network error: serve verified LRU disk copy when present.
          return resolveCachedDiskMedia();
        }
      })();

      setInFlightAuthorizedImageFetch(urlToFetch, promise);
      try {
        return await promise;
      } finally {
        clearInFlightAuthorizedImageFetch(urlToFetch, promise);
      }
    };

    void load().then((resolved) => {
      if (cancelled) return;
      if (resolved) {
        setState({ targetUrl: urlToFetch, epoch: fetchEpoch, media: resolved, failed: false });
      } else {
        setState({ targetUrl: urlToFetch, epoch: fetchEpoch, media: null, failed: true });
      }
    });

    return () => {
      cancelled = true;
    };
  }, [
    automaticCacheDir,
    automaticFileCache,
    epoch,
    fetchFn,
    getAccessToken,
    needsAsyncAuthFetch,
    refreshTokenOn401,
    target,
    usedRuntimeApiFetch,
  ]);

  if (!target) {
    return { resolvedUri: null, svgXml: null, failed: false, epoch };
  }
  if (!target.requiresAuth) {
    if (inlineSvgResult) {
      return inlineSvgResult.xml
        ? { resolvedUri: null, svgXml: inlineSvgResult.xml, failed: false, epoch }
        : { resolvedUri: null, svgXml: null, failed: true, epoch };
    }
    return { resolvedUri: target.url, svgXml: null, failed: false, epoch };
  }
  if (cachedEntry) {
    return cachedEntry.kind === 'svg'
      ? { resolvedUri: null, svgXml: cachedEntry.xml, failed: false, epoch }
      : { resolvedUri: cachedEntry.uri, svgXml: null, failed: false, epoch };
  }
  if (!needsAsyncAuthFetch) {
    // Wait silently while auth/instanceUrl is unavailable rather than handing
    // an unauthenticated `/api/...` URL to RN `<Image>` and latching failure.
    return { resolvedUri: null, svgXml: null, failed: false, epoch };
  }
  if (state.targetUrl === target.url && state.epoch === epoch) {
    if (!state.media) {
      return { resolvedUri: null, svgXml: null, failed: state.failed, epoch };
    }
    return state.media.kind === 'svg'
      ? { resolvedUri: null, svgXml: state.media.xml, failed: false, epoch }
      : { resolvedUri: state.media.uri, svgXml: null, failed: false, epoch };
  }
  return { resolvedUri: null, svgXml: null, failed: false, epoch };
}

interface SvgXmlErrorBoundaryProps {
  readonly xml: string;
  readonly fallback: React.ReactNode;
  readonly onSvgError: (error: unknown) => void;
  readonly children: React.ReactNode;
}

interface SvgXmlErrorBoundaryState {
  readonly hasError: boolean;
  readonly xml: string;
}

class SvgXmlErrorBoundary extends React.Component<
  SvgXmlErrorBoundaryProps,
  SvgXmlErrorBoundaryState
> {
  override state: SvgXmlErrorBoundaryState = {
    hasError: false,
    xml: this.props.xml,
  };

  static getDerivedStateFromProps(
    props: SvgXmlErrorBoundaryProps,
    state: SvgXmlErrorBoundaryState,
  ): SvgXmlErrorBoundaryState | null {
    if (props.xml !== state.xml) {
      return { hasError: false, xml: props.xml };
    }
    return null;
  }

  static getDerivedStateFromError(): Pick<SvgXmlErrorBoundaryState, 'hasError'> {
    return { hasError: true };
  }

  override componentDidCatch(error: unknown): void {
    this.props.onSvgError(error);
  }

  override render(): React.ReactNode {
    if (this.state.hasError) {
      return <>{this.props.fallback}</>;
    }
    return this.props.children;
  }
}

export interface AuthorizedImageProps extends Omit<ImageProps, 'source'> {
  readonly uri: string | null | undefined;
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: () => Promise<string | null>;
  readonly refreshSession?: () => Promise<RefreshTokenResult>;
  readonly automaticCacheDir?: string | null;
  readonly automaticFileCache?: AutomaticFileCache | null;
  readonly fetchImpl?: typeof fetch;
  readonly style?: StyleProp<ImageStyle>;
  readonly fallback?: React.ReactNode;
}

/**
 * Drop-in `<Image>` wrapper that transparently authenticates same-origin and
 * relative `/api/v1/...` Outpost image URLs with the active Bearer token,
 * renders `image/svg+xml` responses (such as verified BIMI logos) natively via
 * `SvgXml` from `react-native-svg`, and renders `fallback` (or `null`) while
 * loading or on fetch/decode/render failure.
 */
export function AuthorizedImage({
  uri,
  instanceUrl,
  getAccessToken,
  refreshSession,
  automaticCacheDir,
  automaticFileCache,
  fetchImpl,
  fallback = null,
  onError,
  style,
  testID,
  accessibilityLabel,
  ...rest
}: AuthorizedImageProps) {
  const { resolvedUri, svgXml, failed, epoch } = useAuthorizedImageUri({
    uri,
    instanceUrl,
    getAccessToken,
    refreshSession,
    automaticCacheDir,
    automaticFileCache,
    fetchImpl,
  });
  const [imageErrorKey, setImageErrorKey] = useState<string | null>(null);
  const [svgErrorKey, setSvgErrorKey] = useState<string | null>(null);
  const reportedSvgErrorRef = useRef<string | null>(null);

  const currentImageKey = resolvedUri ? `${epoch}:${resolvedUri}` : null;
  const currentSvgKey = svgXml ? `${epoch}:${svgXml}` : null;

  const handleSvgError = useCallback(
    (failedSvgKey: string, error: unknown) => {
      if (reportedSvgErrorRef.current === failedSvgKey) {
        return;
      }
      reportedSvgErrorRef.current = failedSvgKey;
      const notify = () => {
        setSvgErrorKey(failedSvgKey);
        onError?.({
          nativeEvent: {
            error: error instanceof Error ? error.message : String(error),
          },
        } as Parameters<NonNullable<ImageProps['onError']>>[0]);
      };
      if (typeof queueMicrotask === 'function') {
        queueMicrotask(notify);
      } else {
        void Promise.resolve().then(notify);
      }
    },
    [onError],
  );

  useEffect(() => {
    if (!failed || !uri) {
      return;
    }
    onError?.({
      nativeEvent: {
        error: 'AuthorizedImage failed to load media',
      },
    } as Parameters<NonNullable<ImageProps['onError']>>[0]);
  }, [failed, onError, uri]);

  if (failed) {
    return <>{fallback}</>;
  }

  if (svgXml && currentSvgKey) {
    if (svgErrorKey === currentSvgKey) {
      return <>{fallback}</>;
    }
    const flattened = StyleSheet.flatten(style) as ViewStyle | undefined;
    const fallbackNode = fallback !== null && fallback !== undefined ? <>{fallback}</> : undefined;
    return (
      <SvgXmlErrorBoundary
        xml={svgXml}
        fallback={fallback}
        onSvgError={(error) => handleSvgError(currentSvgKey, error)}
      >
        <View style={[styles.svgContainer, flattened]}>
          <SvgXml
            xml={svgXml}
            override={{
              testID,
              width: '100%',
              height: '100%',
              accessible: Boolean(accessibilityLabel),
              accessibilityLabel,
            }}
            fallback={fallbackNode}
            onError={(error) => handleSvgError(currentSvgKey, error)}
          />
        </View>
      </SvgXmlErrorBoundary>
    );
  }

  if (!resolvedUri || !currentImageKey || imageErrorKey === currentImageKey) {
    return <>{fallback}</>;
  }

  return (
    <Image
      {...rest}
      testID={testID}
      accessibilityLabel={accessibilityLabel}
      style={style}
      source={{ uri: resolvedUri }}
      onError={(event) => {
        setImageErrorKey(currentImageKey);
        onError?.(event);
      }}
    />
  );
}

const styles = StyleSheet.create({
  svgContainer: {
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
