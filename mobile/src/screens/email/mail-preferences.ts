import { useEffect, useMemo, useSyncExternalStore } from 'react';

import { useOptionalMobileRuntime } from '../../core/mobile-runtime-context';
import {
  buildStorageLayout,
  createExpoTextFileStore,
  joinStoragePath,
  type NormalizedStorageScope,
  type StorageLayout,
  type StorageRootPaths,
  type StorageScope,
  type TextFileStore,
} from '../../storage';

export type MailRowDensity = 'compact' | 'comfortable';

export interface MailPreferences {
  readonly rowDensity: MailRowDensity;
  readonly showAvatars: boolean;
}

export const MAIL_DISPLAY_PREFERENCES_FILENAME = 'outpost-mail-display-prefs.json';

export const DEFAULT_MAIL_PREFERENCES: MailPreferences = {
  rowDensity: 'comfortable',
  showAvatars: true,
};

const VALID_ROW_DENSITIES = new Set<string>(['compact', 'comfortable']);

export interface MailDisplayPreferencesStore {
  readonly filePath: string;
  readonly scope: NormalizedStorageScope;
  read(): Promise<MailPreferences | null>;
  write(prefs: MailPreferences): Promise<void>;
  clear(): Promise<void>;
}

function parseMailPreferencesJson(raw: string): MailPreferences | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    const rowDensity: MailRowDensity =
      typeof record.rowDensity === 'string' && VALID_ROW_DENSITIES.has(record.rowDensity)
        ? (record.rowDensity as MailRowDensity)
        : DEFAULT_MAIL_PREFERENCES.rowDensity;
    const showAvatars =
      typeof record.showAvatars === 'boolean'
        ? record.showAvatars
        : DEFAULT_MAIL_PREFERENCES.showAvatars;

    return { rowDensity, showAvatars };
  } catch {
    return null;
  }
}

/**
 * Per-Instance and per-User backup-excluded local store for mobile Mail display
 * preferences (`rowDensity` and `showAvatars`). Stored inside `persistentScopeDir`
 * so "Clear cache" keeps the user's preferences while sign-out (`wipeScope` /
 * `wipeAllMobileStorage`) deletes them completely. Never synced to server `mail_density`.
 */
export function createMailDisplayPreferencesStore(
  layoutOrConfig:
    | Pick<StorageLayout, 'persistentScopeDir' | 'scope'>
    | { readonly roots: StorageRootPaths; readonly scope: StorageScope },
  textFiles: TextFileStore = createExpoTextFileStore(),
): MailDisplayPreferencesStore {
  const resolved =
    'persistentScopeDir' in layoutOrConfig
      ? layoutOrConfig
      : buildStorageLayout(layoutOrConfig.roots, layoutOrConfig.scope);
  const filePath = joinStoragePath(
    resolved.persistentScopeDir,
    MAIL_DISPLAY_PREFERENCES_FILENAME,
  );

  return {
    filePath,
    scope: resolved.scope,
    async read(): Promise<MailPreferences | null> {
      const raw = await textFiles.readText(filePath);
      if (raw === null) {
        return null;
      }
      return parseMailPreferencesJson(raw);
    },
    async write(prefs: MailPreferences): Promise<void> {
      const normalized: MailPreferences = {
        rowDensity: VALID_ROW_DENSITIES.has(prefs.rowDensity)
          ? prefs.rowDensity
          : DEFAULT_MAIL_PREFERENCES.rowDensity,
        showAvatars: Boolean(prefs.showAvatars),
      };
      await textFiles.writeText(filePath, JSON.stringify(normalized));
    },
    async clear(): Promise<void> {
      await textFiles.deleteFile(filePath);
    },
  };
}

let currentPreferences: MailPreferences = DEFAULT_MAIL_PREFERENCES;
let boundStore: MailDisplayPreferencesStore | null = null;
let storeGeneration = 0;
let mutationSeq = 0;
let writeQueue: Promise<void> = Promise.resolve();
let defaultTextFileStore: TextFileStore | null = null;
const listeners = new Set<() => void>();

function getDefaultTextFileStore(): TextFileStore {
  if (!defaultTextFileStore) {
    defaultTextFileStore = createExpoTextFileStore();
  }
  return defaultTextFileStore;
}

/**
 * Allows integration tests to inject a `TextFileStore` used when `useMailPreferences`
 * automatically binds to `MobileRuntimeContext.storage`. Pass `null` to restore Expo default.
 */
export function setMailPreferencesTextFileStore(textFiles: TextFileStore | null): void {
  defaultTextFileStore = textFiles;
}

function notify(): void {
  for (const listener of [...listeners]) {
    if (listeners.has(listener)) {
      listener();
    }
  }
}

function enqueuePersist(targetStore: MailDisplayPreferencesStore | null, snapshot: MailPreferences): void {
  if (!targetStore) {
    return;
  }
  const gen = storeGeneration;
  writeQueue = writeQueue.then(async () => {
    if (gen !== storeGeneration) {
      return;
    }
    try {
      await targetStore.write(snapshot);
    } catch {
      // Best-effort local persistence; keep in-memory state responsive.
    }
  });
}

export function getMailPreferences(): MailPreferences {
  return currentPreferences;
}

export function setMailRowDensity(rowDensity: MailRowDensity): void {
  if (!VALID_ROW_DENSITIES.has(rowDensity) || currentPreferences.rowDensity === rowDensity) {
    return;
  }
  mutationSeq += 1;
  currentPreferences = {
    ...currentPreferences,
    rowDensity,
  };
  enqueuePersist(boundStore, currentPreferences);
  notify();
}

export function setShowMailAvatars(showAvatars: boolean): void {
  if (currentPreferences.showAvatars === showAvatars) {
    return;
  }
  mutationSeq += 1;
  currentPreferences = {
    ...currentPreferences,
    showAvatars,
  };
  enqueuePersist(boundStore, currentPreferences);
  notify();
}

/**
 * Binds `store` as the active per-Instance / per-User persistence target and hydrates
 * local display preferences from disk. Switching to a different scope resets to defaults
 * first so preferences never bleed across Instances or Users.
 */
export async function hydrateMailPreferences(
  store: MailDisplayPreferencesStore,
): Promise<MailPreferences> {
  const scopeChanged = boundStore?.filePath !== store.filePath;
  boundStore = store;
  if (scopeChanged) {
    storeGeneration += 1;
    mutationSeq += 1;
    currentPreferences = DEFAULT_MAIL_PREFERENCES;
    notify();
  }

  const readGeneration = storeGeneration;
  const readMutationSeq = mutationSeq;

  let persisted: MailPreferences | null = null;
  try {
    persisted = await store.read();
  } catch {
    persisted = null;
  }

  if (readGeneration !== storeGeneration || readMutationSeq !== mutationSeq) {
    return currentPreferences;
  }

  const next = persisted ?? DEFAULT_MAIL_PREFERENCES;
  if (
    next.rowDensity !== currentPreferences.rowDensity ||
    next.showAvatars !== currentPreferences.showAvatars
  ) {
    currentPreferences = next;
    notify();
  }
  return currentPreferences;
}

/**
 * Awaits all queued local file writes (useful for deterministic tests).
 */
export async function flushMailPreferencesWrites(): Promise<void> {
  await writeQueue;
}

/**
 * Resets in-memory preferences to defaults and detaches any bound local store.
 * Called on sign-out wipe (`onWipeComplete`) and in test teardown.
 */
export function resetMailPreferences(): void {
  storeGeneration += 1;
  mutationSeq += 1;
  boundStore = null;
  currentPreferences = DEFAULT_MAIL_PREFERENCES;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export interface UseMailPreferencesOptions {
  readonly store?: MailDisplayPreferencesStore | null;
}

export function useMailPreferences(
  options?: UseMailPreferencesOptions,
): MailPreferences & {
  readonly setRowDensity: (rowDensity: MailRowDensity) => void;
  readonly setShowAvatars: (showAvatars: boolean) => void;
} {
  const mobileRuntime = useOptionalMobileRuntime();
  const storageLayout = mobileRuntime?.storage?.layout ?? null;
  const explicitStore = options?.store;

  const autoStore = useMemo<MailDisplayPreferencesStore | null>(() => {
    if (explicitStore !== undefined) {
      return explicitStore;
    }
    if (!storageLayout) {
      return null;
    }
    return createMailDisplayPreferencesStore(storageLayout, getDefaultTextFileStore());
  }, [explicitStore, storageLayout]);

  useEffect(() => {
    if (!autoStore) {
      return;
    }
    void hydrateMailPreferences(autoStore);
  }, [autoStore]);

  const prefs = useSyncExternalStore(subscribe, getMailPreferences, getMailPreferences);
  return {
    ...prefs,
    setRowDensity: setMailRowDensity,
    setShowAvatars: setShowMailAvatars,
  };
}
