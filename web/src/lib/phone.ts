import { useSyncExternalStore } from 'react';

/**
 * Shared phone viewport condition: any window under 768px wide, or a touch
 * screen under 500px tall (a phone held sideways). Matches CSS `@media` rules
 * and the pre-paint appearance bootstrap script.
 */
export const PHONE_MEDIA_QUERY = '(width < 768px), ((height < 500px) and (pointer: coarse))';

/** Synchronously reports whether the current viewport matches the phone condition. */
export function isPhoneViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(PHONE_MEDIA_QUERY).matches;
}

/** Subscribes to live phone viewport transitions (resize and rotation). */
export function subscribePhoneViewport(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const media = window.matchMedia(PHONE_MEDIA_QUERY);
  media.addEventListener('change', listener);
  return () => media.removeEventListener('change', listener);
}

/** React hook returning whether the current viewport matches the phone condition. */
export function useIsPhone(): boolean {
  return useSyncExternalStore(subscribePhoneViewport, isPhoneViewport, () => false);
}
