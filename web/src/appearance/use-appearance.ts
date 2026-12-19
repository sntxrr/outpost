import { useEffect } from 'react';
import { isPhoneViewport, PHONE_MEDIA_QUERY } from '../lib/phone';
import { syncDocumentFavicon } from './favicon';
import { appearanceKey, bootstrapAppearance, schemeQuery, themeIDs, type Appearance } from './theme';

let currentValue: string | null = null;

function matchesSystemDark(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(schemeQuery).matches
    : false;
}

function applyCurrentAppearance() {
  if (typeof document === 'undefined') return;
  bootstrapAppearance(
    document.documentElement,
    () => currentValue,
    matchesSystemDark(),
    themeIDs,
    isPhoneViewport(),
  );
  syncDocumentFavicon(document.documentElement);
}

export function readAppliedAppearance(): Appearance {
  let raw = currentValue;
  try {
    const stored = localStorage.getItem(appearanceKey);
    if (stored !== null) raw = stored;
  } catch {
    // Keep the in-memory preference when storage is inaccessible.
  }
  return bootstrapAppearance({ dataset: {} }, () => raw, false, themeIDs);
}

export function applyAppearance(appearance: Record<keyof Appearance, string>) {
  // Always persist only the normalized saved Surface preference (never "phone").
  const saved = bootstrapAppearance({ dataset: {} }, () => JSON.stringify(appearance), false, themeIDs);
  currentValue = JSON.stringify(saved);
  try {
    localStorage.setItem(appearanceKey, currentValue);
  } catch {
    // Apply the current preference even when caching is disabled.
  }
  applyCurrentAppearance();
}

export function attachAppearanceListeners(): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const scheme = window.matchMedia(schemeQuery);
  const phone = window.matchMedia(PHONE_MEDIA_QUERY);
  function readCache() {
    try {
      currentValue = localStorage.getItem(appearanceKey);
    } catch {
      // Keep the current preference when storage is inaccessible.
    }
    applyCurrentAppearance();
  }
  function onStorageChange(event: StorageEvent) {
    if (event.key === null || event.key === appearanceKey) readCache();
  }
  scheme.addEventListener('change', applyCurrentAppearance);
  phone.addEventListener('change', applyCurrentAppearance);
  window.addEventListener('storage', onStorageChange);
  readCache();
  return () => {
    scheme.removeEventListener('change', applyCurrentAppearance);
    phone.removeEventListener('change', applyCurrentAppearance);
    window.removeEventListener('storage', onStorageChange);
  };
}

export function useAppearance() {
  useEffect(() => attachAppearanceListeners(), []);
}
