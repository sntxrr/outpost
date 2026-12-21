import { normalizeInstanceUrl } from './http';

const MAX_MEMORY_CACHE_ENTRIES = 120;

export type ResolvedAuthorizedMedia =
  | { readonly kind: 'raster'; readonly uri: string }
  | { readonly kind: 'svg'; readonly xml: string };

export interface ResolvedImageTarget {
  readonly url: string;
  readonly requiresAuth: boolean;
}

const resolvedImageCache = new Map<string, ResolvedAuthorizedMedia>();
const inFlightImageFetches = new Map<string, Promise<ResolvedAuthorizedMedia | null>>();
/**
 * URLs that should NOT auto-retry on routine `notifyAuthorizedImageAuthRefreshed()`
 * ticks (permanent 404s and 401s that persisted even after a token refresh),
 * preventing ping-pong refresh loops across multiple unauthorized images.
 * Cleared on explicit `evictAuthorizedImageCache` or `clearAuthorizedImageCache`.
 */
const authRefreshSuppressedAtEpoch = new Map<string, number>();

/**
 * Single strictly monotonic epoch counter (never resets on clear) so stamped
 * eviction, auth-refresh, and sign-out versions can never collide or repeat.
 */
let nextEpoch = 1;
let clearAllEpoch = 0;
let authRefreshEpoch = 0;
const evictedKeyEpochs = new Map<string, number>();
const evictedPathEpochs = new Map<string, number>();
const cacheListeners = new Set<() => void>();

function notifyCacheListeners(): void {
  for (const listener of cacheListeners) {
    listener();
  }
}

export function subscribeAuthorizedImageCacheEpoch(listener: () => void): () => void {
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

/**
 * Eviction-only version for a URL (excludes `authRefreshEpoch`), used to detect
 * mid-flight evictions so stale bytes never overwrite newly evicted entries.
 */
export function getEvictionOnlyVersionForUrl(url: string | null): number {
  if (!url) {
    return clearAllEpoch;
  }
  const exactEpoch = evictedKeyEpochs.get(url) ?? 0;
  const pathname = extractUrlPathname(url);
  const pathEpoch = pathname ? (evictedPathEpochs.get(pathname) ?? 0) : 0;
  return Math.max(clearAllEpoch, exactEpoch, pathEpoch);
}

/**
 * Combined retry/eviction epoch for a URL. Includes `authRefreshEpoch` for
 * retryable failures so failed image latches clear when a fresh access token is
 * minted, while permanent 404s and post-refresh 401s wait for explicit cache
 * eviction (e.g. Contact photo upload or Contacts SSE change) or cache clear.
 */
export function getRetryVersionForUrl(url: string | null): number {
  const evictionVersion = getEvictionOnlyVersionForUrl(url);
  if (url) {
    const suppressedEpoch = authRefreshSuppressedAtEpoch.get(url);
    if (suppressedEpoch !== undefined) {
      return Math.max(evictionVersion, suppressedEpoch);
    }
  }
  return Math.max(evictionVersion, authRefreshEpoch);
}

export function markAuthorizedImageAuthRefreshSuppressed(url: string): void {
  const frozenEpoch = getRetryVersionForUrl(url);
  if (authRefreshSuppressedAtEpoch.has(url)) {
    authRefreshSuppressedAtEpoch.delete(url);
  }
  authRefreshSuppressedAtEpoch.set(url, frozenEpoch);
  while (authRefreshSuppressedAtEpoch.size > MAX_MEMORY_CACHE_ENTRIES) {
    const oldest = authRefreshSuppressedAtEpoch.keys().next().value;
    if (oldest === undefined) break;
    authRefreshSuppressedAtEpoch.delete(oldest);
  }
}

export function clearAuthorizedImageAuthRefreshSuppressed(url: string): void {
  authRefreshSuppressedAtEpoch.delete(url);
}

export function getBoundedAuthorizedImageCache(key: string): ResolvedAuthorizedMedia | undefined {
  return resolvedImageCache.get(key);
}

export function setBoundedAuthorizedImageCache(
  key: string,
  value: ResolvedAuthorizedMedia,
): void {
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

export function getInFlightAuthorizedImageFetch(
  key: string,
): Promise<ResolvedAuthorizedMedia | null> | undefined {
  return inFlightImageFetches.get(key);
}

export function setInFlightAuthorizedImageFetch(
  key: string,
  promise: Promise<ResolvedAuthorizedMedia | null>,
): void {
  inFlightImageFetches.set(key, promise);
}

export function clearInFlightAuthorizedImageFetch(
  key: string,
  promise: Promise<ResolvedAuthorizedMedia | null>,
): void {
  if (inFlightImageFetches.get(key) === promise) {
    inFlightImageFetches.delete(key);
  }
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
  for (const key of [...authRefreshSuppressedAtEpoch.keys()]) {
    if (matchesEvictionTarget(key, trimmed, exactUrl)) {
      authRefreshSuppressedAtEpoch.delete(key);
      evictedKeys.add(key);
    }
  }

  // Stamp a strictly monotonic per-key / per-pathname eviction epoch so ONLY
  // AuthorizedImage instances matching the evicted target re-fetch.
  let notified = false;
  if (trimmed.startsWith('/')) {
    const pathname = extractUrlPathname(trimmed);
    if (pathname) {
      evictedPathEpochs.set(pathname, nextEpoch++);
      notified = true;
    }
  } else {
    if (exactUrl) {
      evictedKeys.add(exactUrl);
    }
    if (evictedKeys.size > 0) {
      const stamp = nextEpoch++;
      for (const key of evictedKeys) {
        evictedKeyEpochs.set(key, stamp);
      }
      notified = true;
    }
  }

  if (removed > 0 || notified) {
    notifyCacheListeners();
  }
  return removed;
}

/**
 * Notifies mounted `AuthorizedImage` / `PersonAvatar` instances that a fresh
 * access token was obtained (or auth recovered), clearing retryable failure
 * latches without re-fetching already-cached healthy images or suppressed URLs.
 */
export function notifyAuthorizedImageAuthRefreshed(): void {
  authRefreshEpoch = nextEpoch++;
  notifyCacheListeners();
}

/** Clears the in-memory authenticated image URI cache (called on sign-out / terminal wipe). */
export function clearAuthorizedImageCache(): void {
  const hadState =
    resolvedImageCache.size > 0 ||
    inFlightImageFetches.size > 0 ||
    authRefreshSuppressedAtEpoch.size > 0 ||
    evictedKeyEpochs.size > 0 ||
    evictedPathEpochs.size > 0 ||
    authRefreshEpoch > clearAllEpoch;
  resolvedImageCache.clear();
  inFlightImageFetches.clear();
  authRefreshSuppressedAtEpoch.clear();
  evictedKeyEpochs.clear();
  evictedPathEpochs.clear();
  if (hadState) {
    clearAllEpoch = nextEpoch++;
    notifyCacheListeners();
  }
}
