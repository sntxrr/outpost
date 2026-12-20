import React, { useEffect, useMemo, useState } from 'react';
import { Image, type ImageProps, type ImageStyle, type StyleProp } from 'react-native';

import { resolveScopedCacheTargetFile } from '../storage/scoped-cache-file';
import { MOBILE_PROTOCOL_HEADER, normalizeInstanceUrl } from './http';
import { useOptionalMobileRuntime } from './mobile-runtime-context';
import { useOptionalCoreRuntime } from './root-providers';
import { sha256Hex } from './sha256';

const MAX_MEMORY_CACHE_ENTRIES = 120;
const INLINE_DATA_URI_MAX_BYTES = 256 * 1024;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const resolvedImageCache = new Map<string, string>();
const inFlightImageFetches = new Map<string, Promise<string | null>>();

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

function extensionForMime(mime: string): string {
  if (mime.includes('png')) return '.png';
  if (mime.includes('webp')) return '.webp';
  if (mime.includes('gif')) return '.gif';
  if (mime.includes('svg')) return '.svg';
  return '.jpg';
}

function setBoundedCache(key: string, value: string): void {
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

/** Clears the in-memory authenticated image URI cache (called on sign-out / terminal wipe). */
export function clearAuthorizedImageCache(): void {
  resolvedImageCache.clear();
  inFlightImageFetches.clear();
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
  readonly fetchImpl?: typeof fetch;
}

/**
 * Resolves and fetches Bearer-protected Outpost API images (contact photos,
 * sender avatars, BIMI logos) into memory `data:` URIs (for small images) or
 * Outpost's wipe-scoped `automaticCacheDir` (for larger photos), avoiding 401s
 * from React Native's unauthenticated `<Image>` loader and keeping all bytes
 * strictly within ADR-0036's wipe scope.
 */
export function useAuthorizedImageUri(options: UseAuthorizedImageUriOptions): {
  readonly resolvedUri: string | null;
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
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const target = useMemo(
    () => resolveAuthorizedImageTarget(options.uri, instanceUrl),
    [options.uri, instanceUrl],
  );

  const needsAsyncAuthFetch = Boolean(
    target &&
      target.requiresAuth &&
      !resolvedImageCache.get(target.url) &&
      getAccessToken &&
      typeof fetchFn === 'function' &&
      /^https?:\/\//iu.test(target.url),
  );

  const [state, setState] = useState<{
    readonly targetUrl: string | null;
    readonly resolvedUri: string | null;
    readonly failed: boolean;
  }>({
    targetUrl: null,
    resolvedUri: null,
    failed: false,
  });

  useEffect(() => {
    if (!needsAsyncAuthFetch || !target || !getAccessToken || typeof fetchFn !== 'function') {
      return;
    }

    let cancelled = false;
    const urlToFetch = target.url;

    const load = async (): Promise<string | null> => {
      const existingFlight = inFlightImageFetches.get(urlToFetch);
      if (existingFlight) {
        return existingFlight;
      }

      const promise = (async (): Promise<string | null> => {
        try {
          const token = await getAccessToken();
          const headers: Record<string, string> = {
            [MOBILE_PROTOCOL_HEADER]: '1',
          };
          if (token) {
            headers.Authorization = `Bearer ${token}`;
          }
          const res = await fetchFn(urlToFetch, {
            method: 'GET',
            headers,
          });
          if (!res.ok) {
            return null;
          }
          const contentType =
            res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || 'image/jpeg';
          const buffer = await res.arrayBuffer();
          const bytes = new Uint8Array(buffer);
          if (bytes.byteLength === 0) {
            return null;
          }

          let localUri: string;
          if (bytes.byteLength <= INLINE_DATA_URI_MAX_BYTES) {
            localUri = `data:${contentType};base64,${encodeBytesBase64(bytes)}`;
          } else {
            const filename = `${sha256Hex(urlToFetch).slice(0, 32)}${extensionForMime(contentType)}`;
            const file = resolveScopedCacheTargetFile(automaticCacheDir, 'auth-images', filename);
            file.write(bytes);
            localUri = file.uri;
          }

          setBoundedCache(urlToFetch, localUri);
          return localUri;
        } catch {
          return null;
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
        setState({ targetUrl: urlToFetch, resolvedUri: resolved, failed: false });
      } else {
        setState({ targetUrl: urlToFetch, resolvedUri: null, failed: true });
      }
    });

    return () => {
      cancelled = true;
    };
  }, [automaticCacheDir, fetchFn, getAccessToken, needsAsyncAuthFetch, target]);

  if (!target) {
    return { resolvedUri: null, failed: false };
  }
  if (!target.requiresAuth) {
    return { resolvedUri: target.url, failed: false };
  }
  const cached = resolvedImageCache.get(target.url);
  if (cached) {
    return { resolvedUri: cached, failed: false };
  }
  if (!needsAsyncAuthFetch) {
    return { resolvedUri: target.url, failed: false };
  }
  if (state.targetUrl === target.url) {
    return { resolvedUri: state.resolvedUri, failed: state.failed };
  }
  return { resolvedUri: null, failed: false };
}

export interface AuthorizedImageProps extends Omit<ImageProps, 'source'> {
  readonly uri: string | null | undefined;
  readonly instanceUrl?: string | null;
  readonly getAccessToken?: () => Promise<string | null>;
  readonly automaticCacheDir?: string | null;
  readonly fetchImpl?: typeof fetch;
  readonly style?: StyleProp<ImageStyle>;
  readonly fallback?: React.ReactNode;
}

/**
 * Drop-in `<Image>` wrapper that transparently authenticates same-origin and
 * relative `/api/v1/...` Outpost image URLs with the active Bearer token and
 * renders `fallback` (or `null`) while loading or on fetch/decode failure.
 */
export function AuthorizedImage({
  uri,
  instanceUrl,
  getAccessToken,
  automaticCacheDir,
  fetchImpl,
  fallback = null,
  onError,
  ...rest
}: AuthorizedImageProps) {
  const { resolvedUri, failed } = useAuthorizedImageUri({
    uri,
    instanceUrl,
    getAccessToken,
    automaticCacheDir,
    fetchImpl,
  });
  const [imageErrorUri, setImageErrorUri] = useState<string | null>(null);

  if (!resolvedUri || failed || imageErrorUri === resolvedUri) {
    return <>{fallback}</>;
  }

  return (
    <Image
      {...rest}
      source={{ uri: resolvedUri }}
      onError={(event) => {
        setImageErrorUri(resolvedUri);
        onError?.(event);
      }}
    />
  );
}
