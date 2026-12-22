/**
 * Official Outpost mobile app identifiers, store links, and Android Chrome
 * `intent://` handoff helpers.
 */

export const IOS_APP_STORE_ID = '6850414235';
export const IOS_APP_STORE_URL = `https://apps.apple.com/app/id${IOS_APP_STORE_ID}`;
export const ANDROID_APP_PACKAGE = 'com.tumbleweedlabs.outpost';
export const MOBILE_APP_SCHEME = 'com.tumbleweedlabs.outpost';
export const ANDROID_PLAY_STORE_URL = `https://play.google.com/store/apps/details?id=${ANDROID_APP_PACKAGE}`;

export const ANDROID_HANDOFF_DISMISSED_KEY = 'outpost.android-handoff-dismissed';

const EXCLUDED_HANDOFF_PREFIXES = [
  '/s',
  '/setup',
  '/login',
  '/oauth',
  '/forgot-password',
  '/register',
  '/invite',
  '/reset',
] as const;

/** Reports whether the User-Agent string belongs to an Android mobile or tablet browser. */
export function isAndroidMobileBrowser(userAgent?: string): boolean {
  const ua = userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  if (!ua) return false;
  return /\bAndroid\b/i.test(ua) && !/\b(?:iPhone|iPad|iPod|Windows Phone)\b/i.test(ua);
}

/** Reports whether pathname is an authenticated Workspace route eligible for mobile-app handoff. */
export function isMobileHandoffPath(pathname: string): boolean {
  const clean = pathname.startsWith('/') ? pathname : `/${pathname}`;
  return !EXCLUDED_HANDOFF_PREFIXES.some(
    (prefix) => clean === prefix || clean.startsWith(`${prefix}/`),
  );
}

/**
 * Builds a Chrome Android `intent://` link targeting the exact Workspace item
 * in the native Outpost app, with Google Play as the safe browser fallback so
 * browsers never surface an unknown-scheme error when the app is not installed.
 */
export function buildAndroidIntentUrl({
  origin,
  pathAndQuery,
  fallbackUrl = ANDROID_PLAY_STORE_URL,
}: {
  origin: string;
  pathAndQuery: string;
  fallbackUrl?: string;
}): string {
  const normalizedOrigin = origin.replace(/\/+$/, '');
  const normalizedPath = pathAndQuery.startsWith('/') ? pathAndQuery : `/${pathAndQuery}`;
  const query = `instance=${encodeURIComponent(normalizedOrigin)}&path=${encodeURIComponent(normalizedPath)}`;
  return (
    `intent://open?${query}`
    + `#Intent;scheme=${MOBILE_APP_SCHEME};package=${ANDROID_APP_PACKAGE};`
    + `S.browser_fallback_url=${encodeURIComponent(fallbackUrl)};end`
  );
}

type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem'>;

function resolveLocalStorage(storage?: KeyValueStorage | null): KeyValueStorage | null {
  if (storage !== undefined) return storage;
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function isAndroidHandoffDismissed(storage?: KeyValueStorage | null): boolean {
  const store = resolveLocalStorage(storage);
  if (!store) return false;
  try {
    return store.getItem(ANDROID_HANDOFF_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function dismissAndroidHandoff(storage?: KeyValueStorage | null): void {
  const store = resolveLocalStorage(storage);
  if (!store) return;
  try {
    store.setItem(ANDROID_HANDOFF_DISMISSED_KEY, '1');
  } catch {
    // Ignore storage errors in restricted browsing modes.
  }
}
