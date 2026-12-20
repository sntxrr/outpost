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

import type { AutomaticFileCache } from '../storage/automatic-file-cache';
import { writeScopedCacheFile } from '../storage/scoped-cache-file';
import { MOBILE_PROTOCOL_HEADER, normalizeInstanceUrl } from './http';
import { useOptionalMobileRuntime } from './mobile-runtime-context';
import { useOptionalCoreRuntime } from './root-providers';
import { sha256Hex } from './sha256';

const MAX_MEMORY_CACHE_ENTRIES = 120;
const INLINE_DATA_URI_MAX_BYTES = 256 * 1024;
const MAX_SVG_BYTES = 512 * 1024;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export type ResolvedAuthorizedMedia =
  | { readonly kind: 'raster'; readonly uri: string }
  | { readonly kind: 'svg'; readonly xml: string };

const resolvedImageCache = new Map<string, ResolvedAuthorizedMedia>();
const inFlightImageFetches = new Map<string, Promise<ResolvedAuthorizedMedia | null>>();

let clearAllEpoch = 0;
const evictedKeyEpochs = new Map<string, number>();
const evictedPathEpochs = new Map<string, number>();
const cacheListeners = new Set<() => void>();

function notifyCacheListeners(): void {
  for (const listener of cacheListeners) {
    listener();
  }
}

function subscribeCacheEpoch(listener: () => void): () => void {
  cacheListeners.add(listener);
  return () => {
    cacheListeners.delete(listener);
  };
}

function extractUrlPathname(raw: string): string | null {
  try {
    if (raw.startsWith('/')) {
      return new URL(raw, 'https://outpost.invalid').pathname;
    }
    if (/^https?:\/\//i.test(raw)) {
      return new URL(raw).pathname;
    }
  } catch {
    return null;
  }
  return null;
}

function getEvictionVersionForUrl(url: string | null): number {
  if (!url) {
    return clearAllEpoch;
  }
  const exactEpoch = evictedKeyEpochs.get(url) ?? 0;
  const pathname = extractUrlPathname(url);
  const pathEpoch = pathname ? (evictedPathEpochs.get(pathname) ?? 0) : 0;
  return clearAllEpoch + exactEpoch + pathEpoch;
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

function setBoundedCache(key: string, value: ResolvedAuthorizedMedia): void {
  if (resolvedImageCache.has(key)) {
    resolvedImageCache.delete(key);
  }
  resolvedImageCache.set(key, value);
  while (resolvedImageCache.size > MAX_MEMORY_CACHE_ENTRIES) {
    const oldest = resolvedImageCache.keys().next().value;
    if (oldest === undefined) break;
    resolvedImageCache.delete(oldest);
  }
}

function matchesEvictionTarget(
  cachedKey: string,
  targetRaw: string,
  resolvedExactUrl: string | null,
): boolean {
  if (cachedKey === targetRaw || (resolvedExactUrl !== null && cachedKey === resolvedExactUrl)) {
    return true;
  }
  // Match relative API paths (e.g. "/api/v1/contacts/cnt_42/photo") against cached full URLs
  // across any Instance origin, including cache-busted query variants.
  try {
    const cachedParsed = new URL(cachedKey);
    if (targetRaw.startsWith('/')) {
      const targetUrl = new URL(targetRaw, 'https://outpost.invalid');
      if (targetUrl.search) {
        return cachedParsed.pathname === targetUrl.pathname && cachedParsed.search === targetUrl.search;
      }
      return cachedParsed.pathname === targetUrl.pathname;
    }
    if (resolvedExactUrl && /^https?:\/\//i.test(resolvedExactUrl)) {
      const targetParsed = new URL(resolvedExactUrl);
      if (cachedParsed.origin === targetParsed.origin && cachedParsed.pathname === targetParsed.pathname) {
        return !targetParsed.search || cachedParsed.search === targetParsed.search;
      }
    }
  } catch {
    // Ignore non-URL keys.
  }
  return false;
}

/**
 * Evicts a specific Contact photo or API image URL from the in-memory cache and
 * notifies mounted `AuthorizedImage` instances so updated photos re-fetch immediately.
 */
export function evictAuthorizedImageCache(
  uri: string | null | undefined,
  instanceUrl?: string | null,
): number {
  const trimmed = uri?.trim();
  if (!trimmed) {
    return 0;
  }
  const target = resolveAuthorizedImageTarget(trimmed, instanceUrl);
  const exactUrl = target?.url ?? null;
  let removed = 0;
  const evictedKeys = new Set<string>();

  for (const key of [...resolvedImageCache.keys()]) {
    if (matchesEvictionTarget(key, trimmed, exactUrl)) {
      resolvedImageCache.delete(key);
      evictedKeys.add(key);
      removed += 1;
    }
  }
  for (const key of [...inFlightImageFetches.keys()]) {
    if (matchesEvictionTarget(key, trimmed, exactUrl)) {
      inFlightImageFetches.delete(key);
      evictedKeys.add(key);
      removed += 1;
    }
  }

  // Bump per-key / per-pathname eviction version so ONLY AuthorizedImage instances
  // matching the evicted target re-fetch (unrelated failed avatars stay untouched).
  let notified = false;
  if (trimmed.startsWith('/')) {
    const pathname = extractUrlPathname(trimmed);
    if (pathname) {
      evictedPathEpochs.set(pathname, (evictedPathEpochs.get(pathname) ?? 0) + 1);
      notified = true;
    }
  } else {
    if (exactUrl) {
      evictedKeys.add(exactUrl);
    }
    for (const key of evictedKeys) {
      evictedKeyEpochs.set(key, (evictedKeyEpochs.get(key) ?? 0) + 1);
      notified = true;
    }
  }

  if (removed > 0 || notified) {
    notifyCacheListeners();
  }
  return removed;
}

/**
 * Subscribes to cache-eviction version ticks for a specific image URL so parent
 * avatars can clear latched failure state when a Contact photo is updated.
 */
export function useAuthorizedImageEvictionEpoch(
  uri: string | null | undefined,
  instanceUrl?: string | null,
): number {
  const coreRuntime = useOptionalCoreRuntime();
  const effectiveInstanceUrl =
    instanceUrl !== undefined
      ? instanceUrl
      : coreRuntime?.authSession.state.status === 'signed_in'
        ? coreRuntime.authSession.state.instanceUrl
        : null;
  const target = useMemo(
    () => resolveAuthorizedImageTarget(uri, effectiveInstanceUrl),
    [effectiveInstanceUrl, uri],
  );
  const targetUrl = target?.url ?? null;
  return useSyncExternalStore(
    subscribeCacheEpoch,
    () => getEvictionVersionForUrl(targetUrl),
    () => 0,
  );
}

/** Clears the in-memory authenticated image URI cache (called on sign-out / terminal wipe). */
export function clearAuthorizedImageCache(): void {
  const hadEntries =
    resolvedImageCache.size > 0 ||
    inFlightImageFetches.size > 0 ||
    evictedKeyEpochs.size > 0 ||
    evictedPathEpochs.size > 0;
  resolvedImageCache.clear();
  inFlightImageFetches.clear();
  evictedKeyEpochs.clear();
  evictedPathEpochs.clear();
  if (hadEntries) {
    clearAllEpoch += 1;
    notifyCacheListeners();
  }
}

export interface ResolvedImageTarget {
  readonly url: string;
  readonly requiresAuth: boolean;
}

/**
 * Resolves a contact photo / mail avatar / BIMI logo URL against the active
 * Outpost Instance origin and reports whether Bearer authentication is required.
 */
export function resolveAuthorizedImageTarget(
  rawUri: string | null | undefined,
  instanceUrl: string | null | undefined,
): ResolvedImageTarget | null {
  const trimmed = rawUri?.trim();
  if (!trimmed) {
    return null;
  }
  if (/^(?:data:|file:|blob:|content:|ph:)/iu.test(trimmed)) {
    return { url: trimmed, requiresAuth: false };
  }
  if (trimmed.startsWith('/')) {
    if (!instanceUrl) {
      return { url: trimmed, requiresAuth: true };
    }
    try {
      const origin = new URL(normalizeInstanceUrl(instanceUrl)).origin;
      return { url: `${origin}${trimmed}`, requiresAuth: true };
    } catch {
      return { url: trimmed, requiresAuth: true };
    }
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (instanceUrl) {
      const instanceOrigin = new URL(normalizeInstanceUrl(instanceUrl)).origin;
      if (parsed.origin === instanceOrigin && parsed.pathname.startsWith('/api/')) {
        return { url: parsed.toString(), requiresAuth: true };
      }
    }
    return { url: parsed.toString(), requiresAuth: false };
  } catch {
    return null;
  }
}

export interface UseAuthorizedImageUriOptions {
  readonly uri: string | null | undefined;
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: () => Promise<string | null>;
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
} {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();

  const instanceUrl =
    options.instanceUrl !== undefined
      ? options.instanceUrl
      : coreRuntime?.authSession.state.status === 'signed_in'
        ? coreRuntime.authSession.state.instanceUrl
        : null;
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
  const automaticCacheDir =
    options.automaticCacheDir !== undefined
      ? options.automaticCacheDir
      : mobileRuntime?.storage?.layout.automaticCacheDir ?? null;
  const automaticFileCache =
    options.automaticFileCache !== undefined
      ? options.automaticFileCache
      : mobileRuntime?.automaticFileCache ?? null;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const target = useMemo(
    () => resolveAuthorizedImageTarget(options.uri, instanceUrl),
    [options.uri, instanceUrl],
  );
  const targetUrl = target?.url ?? null;
  const epoch = useSyncExternalStore(
    subscribeCacheEpoch,
    () => getEvictionVersionForUrl(targetUrl),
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

  const cachedEntry = target?.requiresAuth ? resolvedImageCache.get(target.url) : undefined;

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

    const load = async (): Promise<ResolvedAuthorizedMedia | null> => {
      const existingFlight = inFlightImageFetches.get(urlToFetch);
      if (existingFlight) {
        return existingFlight;
      }

      const promise = (async (): Promise<ResolvedAuthorizedMedia | null> => {
        const urlHash = sha256Hex(urlToFetch).slice(0, 32);
        const diskCacheKey = `scoped:auth-images/${urlHash}`;
        const existingDiskEntry = automaticFileCache
          ? await automaticFileCache.get(diskCacheKey, { touch: false }).catch(() => null)
          : null;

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
            const media: ResolvedAuthorizedMedia = { kind: 'svg', xml: sanitized };
            setBoundedCache(urlToFetch, media);
            return media;
          }
          const media: ResolvedAuthorizedMedia = { kind: 'raster', uri: touched.absolutePath };
          setBoundedCache(urlToFetch, media);
          return media;
        };

        try {
          const token = await getAccessToken();
          const headers: Record<string, string> = {
            [MOBILE_PROTOCOL_HEADER]: '1',
          };
          if (token) {
            headers.Authorization = `Bearer ${token}`;
          }
          if (existingDiskEntry?.contentEtag) {
            headers['If-None-Match'] = existingDiskEntry.contentEtag;
          }
          const res = await fetchFn(urlToFetch, {
            method: 'GET',
            headers,
          });
          if (res.status === 304 && existingDiskEntry) {
            return resolveCachedDiskMedia();
          }
          if (!res.ok) {
            if (res.status === 404 && existingDiskEntry && automaticFileCache) {
              await automaticFileCache.remove(diskCacheKey).catch(() => undefined);
            }
            if (res.status >= 500 && existingDiskEntry) {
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
            const media: ResolvedAuthorizedMedia = { kind: 'svg', xml: sanitized };
            setBoundedCache(urlToFetch, media);
            return media;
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

          const media: ResolvedAuthorizedMedia = { kind: 'raster', uri: localUri };
          setBoundedCache(urlToFetch, media);
          return media;
        } catch {
          // Offline / transient network error: serve verified LRU disk copy when present.
          return resolveCachedDiskMedia();
        }
      })();

      inFlightImageFetches.set(urlToFetch, promise);
      try {
        return await promise;
      } finally {
        if (inFlightImageFetches.get(urlToFetch) === promise) {
          inFlightImageFetches.delete(urlToFetch);
        }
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
  }, [automaticCacheDir, automaticFileCache, epoch, fetchFn, getAccessToken, needsAsyncAuthFetch, target]);

  if (!target) {
    return { resolvedUri: null, svgXml: null, failed: false };
  }
  if (!target.requiresAuth) {
    if (inlineSvgResult) {
      return inlineSvgResult.xml
        ? { resolvedUri: null, svgXml: inlineSvgResult.xml, failed: false }
        : { resolvedUri: null, svgXml: null, failed: true };
    }
    return { resolvedUri: target.url, svgXml: null, failed: false };
  }
  if (cachedEntry) {
    return cachedEntry.kind === 'svg'
      ? { resolvedUri: null, svgXml: cachedEntry.xml, failed: false }
      : { resolvedUri: cachedEntry.uri, svgXml: null, failed: false };
  }
  if (!needsAsyncAuthFetch) {
    return { resolvedUri: target.url, svgXml: null, failed: false };
  }
  if (state.targetUrl === target.url && state.epoch === epoch) {
    if (!state.media) {
      return { resolvedUri: null, svgXml: null, failed: state.failed };
    }
    return state.media.kind === 'svg'
      ? { resolvedUri: null, svgXml: state.media.xml, failed: false }
      : { resolvedUri: state.media.uri, svgXml: null, failed: false };
  }
  return { resolvedUri: null, svgXml: null, failed: false };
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
  const { resolvedUri, svgXml, failed } = useAuthorizedImageUri({
    uri,
    instanceUrl,
    getAccessToken,
    automaticCacheDir,
    automaticFileCache,
    fetchImpl,
  });
  const [imageErrorUri, setImageErrorUri] = useState<string | null>(null);
  const [svgErrorXml, setSvgErrorXml] = useState<string | null>(null);
  const reportedSvgErrorRef = useRef<string | null>(null);

  const handleSvgError = useCallback(
    (failedXml: string, error: unknown) => {
      if (reportedSvgErrorRef.current === failedXml) {
        return;
      }
      reportedSvgErrorRef.current = failedXml;
      const notify = () => {
        setSvgErrorXml(failedXml);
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

  if (svgXml) {
    if (svgErrorXml === svgXml) {
      return <>{fallback}</>;
    }
    const flattened = StyleSheet.flatten(style) as ViewStyle | undefined;
    const fallbackNode = fallback !== null && fallback !== undefined ? <>{fallback}</> : undefined;
    return (
      <SvgXmlErrorBoundary
        xml={svgXml}
        fallback={fallback}
        onSvgError={(error) => handleSvgError(svgXml, error)}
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
            onError={(error) => handleSvgError(svgXml, error)}
          />
        </View>
      </SvgXmlErrorBoundary>
    );
  }

  if (!resolvedUri || imageErrorUri === resolvedUri) {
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
        setImageErrorUri(resolvedUri);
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
