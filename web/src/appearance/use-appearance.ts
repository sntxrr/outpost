import { useEffect, useSyncExternalStore } from 'react';
import { isPhoneViewport, PHONE_MEDIA_QUERY } from '../lib/phone';
import { syncDocumentFavicon } from './favicon';
import {
  appearanceKey,
  appearanceSyncKey,
  bootstrapAppearance,
  schemeQuery,
  themeIDs,
  type Appearance,
} from './theme';

let currentValue: string | null = null;
let currentSyncEnabled: boolean | null = null;
let cachedAppearanceSnapshot: { raw: string | null; value: Appearance } | null = null;

const appearanceListeners = new Set<() => void>();
const syncListeners = new Set<() => void>();

function notifyListeners(set: Set<() => void>) {
  for (const listener of [...set]) {
    if (set.has(listener)) listener();
  }
}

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

function readRawAppearance(): string | null {
  let raw = currentValue;
  try {
    const stored = localStorage.getItem(appearanceKey);
    if (stored !== null) raw = stored;
  } catch {
    // Keep the in-memory preference when storage is inaccessible.
  }
  return raw;
}

export function readAppliedAppearance(): Appearance {
  const raw = readRawAppearance();
  if (cachedAppearanceSnapshot && cachedAppearanceSnapshot.raw === raw) {
    return cachedAppearanceSnapshot.value;
  }
  const value = bootstrapAppearance({ dataset: {} }, () => raw, false, themeIDs);
  cachedAppearanceSnapshot = { raw, value };
  return value;
}

export function isAppearanceSyncEnabled(): boolean {
  try {
    const stored = localStorage.getItem(appearanceSyncKey);
    if (stored === '0') return false;
    if (stored === '1') return true;
  } catch {
    // Fall back to in-memory state when storage is inaccessible.
  }
  return currentSyncEnabled ?? true;
}

export function setAppearanceSyncEnabled(enabled: boolean) {
  currentSyncEnabled = enabled;
  try {
    if (enabled) {
      localStorage.removeItem(appearanceSyncKey);
    } else {
      localStorage.setItem(appearanceSyncKey, '0');
    }
  } catch {
    // Keep the in-memory preference even when caching is disabled.
  }
  notifyListeners(syncListeners);
}

export function subscribeAppearanceSync(listener: () => void): () => void {
  syncListeners.add(listener);
  return () => {
    syncListeners.delete(listener);
  };
}

export function subscribeAppliedAppearance(listener: () => void): () => void {
  appearanceListeners.add(listener);
  return () => {
    appearanceListeners.delete(listener);
  };
}

export function useAppearanceSyncEnabled(): boolean {
  return useSyncExternalStore(
    subscribeAppearanceSync,
    isAppearanceSyncEnabled,
    () => true,
  );
}

export function useAppliedAppearance(): Appearance {
  return useSyncExternalStore(
    subscribeAppliedAppearance,
    readAppliedAppearance,
    readAppliedAppearance,
  );
}

export function applyAppearance(appearance: Record<keyof Appearance, string>) {
  // Always persist only the normalized saved Surface preference (never "phone").
  const saved = bootstrapAppearance({ dataset: {} }, () => JSON.stringify(appearance), false, themeIDs);
  currentValue = JSON.stringify(saved);
  cachedAppearanceSnapshot = { raw: currentValue, value: saved };
  try {
    localStorage.setItem(appearanceKey, currentValue);
  } catch {
    // Apply the current preference even when caching is disabled.
  }
  applyCurrentAppearance();
  notifyListeners(appearanceListeners);
}

/**
 * Applies Appearance preferences fetched from the server.
 * When the user has opted out of syncing across devices on this browser,
 * preserves this browser's local `theme` and `mode` and only applies `surface`.
 */
export function applyServerAppearance(appearance: Record<keyof Appearance, string>) {
  if (!isAppearanceSyncEnabled()) {
    const local = readAppliedAppearance();
    applyAppearance({
      theme: local.theme,
      mode: local.mode,
      surface: appearance.surface,
    });
    return;
  }
  applyAppearance(appearance);
}

export function attachAppearanceListeners(): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const scheme = window.matchMedia(schemeQuery);
  const phone = window.matchMedia(PHONE_MEDIA_QUERY);
  function readCache() {
    try {
      currentValue = localStorage.getItem(appearanceKey);
    } catch {
      // Keep the in-memory preference when storage is inaccessible.
    }
    cachedAppearanceSnapshot = null;
    applyCurrentAppearance();
    notifyListeners(appearanceListeners);
  }
  function onStorageChange(event: StorageEvent) {
    if (event.key === null || event.key === appearanceKey) readCache();
    if (event.key === null || event.key === appearanceSyncKey) {
      currentSyncEnabled = null;
      notifyListeners(syncListeners);
    }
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
