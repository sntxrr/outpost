import {
  paletteIds,
  type ModePreference,
  type PaletteId,
  type SurfaceStyle,
} from '@outpost/design-tokens';
import type { QueryClient } from '@tanstack/react-query';

import type {
  TerminalWipeCoordinator,
  TerminalWipeEvent,
  TerminalWipeReason,
} from '../core/contracts';
import {
  joinStoragePath,
  resolveStorageNamespaceRoots,
  wipeAllMobileStorage,
  type MobileStorage,
  type QueryCachePersistenceHandle,
  type StorageFilesystem,
  type StorageRootPaths,
  type TextFileStore,
} from '../storage';
import {
  resumePendingWipeIfNeeded,
  type WipeInProgressMarkerStore,
} from './signout';
import type { OutpostAuthStore } from './store';

export const WIPE_IN_PROGRESS_FILENAME = 'outpost-wipe-in-progress.json';
export const PRE_FIRST_PAINT_APPEARANCE_FILENAME = 'outpost-appearance-cache.json';
export const SESSION_METADATA_FILENAME = 'outpost-session-meta.json';
export const USER_PHOTO_CACHE_FILENAME = 'outpost-user-photo.json';

const VALID_WIPE_REASONS = new Set<TerminalWipeReason>([
  'user_sign_out',
  'refresh_rejected',
  'auth_revoked',
  'unreadable_credentials',
  'fresh_install',
]);

const VALID_PALETTE_IDS = new Set<string>(paletteIds);
const VALID_MODES = new Set<string>(['system', 'light', 'dark']);
const VALID_SURFACES = new Set<string>(['inset', 'hybrid', 'flat']);

export interface PreFirstPaintAppearanceSnapshot {
  readonly paletteId: PaletteId;
  readonly mode: ModePreference;
  /**
   * Saved desktop Surface style preference preserved untouched for server sync
   * (#1032). Never shown or edited on mobile.
   */
  readonly desktopSurface?: SurfaceStyle;
  readonly etag?: string | null;
  /** True when the user picked a local change offline that has not yet been PATCHed to the server. */
  readonly pendingSync?: boolean;
  /**
   * Whether mobile Appearance (palette & light/dark mode) syncs with the user's Outpost account
   * across web and mobile. Defaults to `true` when omitted.
   */
  readonly syncWithAccount?: boolean;
}

export interface PreFirstPaintAppearanceStore {
  readonly filePath: string;
  read(): Promise<PreFirstPaintAppearanceSnapshot | null>;
  write(snapshot: PreFirstPaintAppearanceSnapshot): Promise<void>;
  clear(): Promise<void>;
}

export interface CachedSessionMetadata {
  readonly instanceUrl: string;
  readonly familyId: string;
  readonly userId: string;
  readonly email?: string;
  readonly displayName?: string;
  readonly isAdmin?: boolean;
  readonly photoEtag?: string | null;
}

export interface SessionMetadataStore {
  readonly filePath: string;
  read(): Promise<CachedSessionMetadata | null>;
  write(meta: CachedSessionMetadata): Promise<void>;
  clear(): Promise<void>;
}

export interface CachedUserPhoto {
  readonly etag: string;
  readonly dataUri: string;
}

export interface UserPhotoCacheStore {
  readonly filePath: string;
  read(): Promise<CachedUserPhoto | null>;
  write(photo: CachedUserPhoto): Promise<void>;
  clear(): Promise<void>;
}

/**
 * In-memory `TextFileStore` for unit tests and environments without local disk.
 */
export function createMemoryTextFileStore(): TextFileStore {
  const files = new Map<string, string>();
  return {
    async readText(filePath: string): Promise<string | null> {
      return files.get(filePath) ?? null;
    },
    async writeText(filePath: string, content: string): Promise<void> {
      files.set(filePath, content);
    },
    async deleteFile(filePath: string): Promise<void> {
      files.delete(filePath);
    },
  };
}

function parseWipeEventJson(raw: string): TerminalWipeEvent | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const reason =
      typeof obj.reason === 'string' && VALID_WIPE_REASONS.has(obj.reason as TerminalWipeReason)
        ? (obj.reason as TerminalWipeReason)
        : 'user_sign_out';
    const coalescedReasons = Array.isArray(obj.coalescedReasons)
      ? obj.coalescedReasons.filter(
          (item): item is TerminalWipeReason =>
            typeof item === 'string' && VALID_WIPE_REASONS.has(item as TerminalWipeReason),
        )
      : undefined;

    return {
      reason,
      ...(coalescedReasons && coalescedReasons.length > 0 ? { coalescedReasons } : {}),
      ...(typeof obj.instanceUrl === 'string' ? { instanceUrl: obj.instanceUrl } : {}),
      ...(typeof obj.familyId === 'string' ? { familyId: obj.familyId } : {}),
    };
  } catch {
    // If the marker file exists on disk with corrupted contents, treat it as a
    // pending wipe so a torn write during a crash never skips cleanup.
    return { reason: 'user_sign_out' };
  }
}

/**
 * Durable SQLite-free wipe-in-progress marker stored directly under
 * `roots.persistentBaseDir` (sibling to `outpost-storage/` so `wipeAllMobileStorage`
 * never removes the marker before every wipe stage finishes cleanly).
 */
export function createFileWipeInProgressMarkerStore(
  roots: StorageRootPaths,
  textFiles: TextFileStore,
): WipeInProgressMarkerStore & { readonly filePath: string } {
  const filePath = joinStoragePath(roots.persistentBaseDir, WIPE_IN_PROGRESS_FILENAME);

  return {
    filePath,
    async read(): Promise<TerminalWipeEvent | null> {
      const raw = await textFiles.readText(filePath);
      if (raw === null) {
        return null;
      }
      return parseWipeEventJson(raw);
    },
    async write(event: TerminalWipeEvent): Promise<void> {
      await textFiles.writeText(filePath, JSON.stringify(event));
    },
    async clear(): Promise<void> {
      await textFiles.deleteFile(filePath);
    },
  };
}

function parsePreFirstPaintAppearanceJson(raw: string): PreFirstPaintAppearanceSnapshot | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.paletteId !== 'string' ||
      !VALID_PALETTE_IDS.has(obj.paletteId) ||
      typeof obj.mode !== 'string' ||
      !VALID_MODES.has(obj.mode)
    ) {
      return null;
    }
    const desktopSurface =
      typeof obj.desktopSurface === 'string' && VALID_SURFACES.has(obj.desktopSurface)
        ? (obj.desktopSurface as SurfaceStyle)
        : undefined;
    const etag =
      typeof obj.etag === 'string' ? obj.etag : obj.etag === null ? null : undefined;
    const pendingSync = typeof obj.pendingSync === 'boolean' ? obj.pendingSync : undefined;
    const syncWithAccount =
      typeof obj.syncWithAccount === 'boolean' ? obj.syncWithAccount : undefined;

    return {
      paletteId: obj.paletteId as PaletteId,
      mode: obj.mode as ModePreference,
      ...(desktopSurface !== undefined ? { desktopSurface } : {}),
      ...(etag !== undefined ? { etag } : {}),
      ...(pendingSync !== undefined ? { pendingSync } : {}),
      ...(syncWithAccount !== undefined ? { syncWithAccount } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * App-private backup-excluded pre-first-paint Appearance preference cache.
 * Applied on launch before first paint and deleted on full device wipe.
 */
export function createPreFirstPaintAppearanceStore(
  roots: StorageRootPaths,
  textFiles: TextFileStore,
): PreFirstPaintAppearanceStore {
  const filePath = joinStoragePath(roots.persistentBaseDir, PRE_FIRST_PAINT_APPEARANCE_FILENAME);

  return {
    filePath,
    async read(): Promise<PreFirstPaintAppearanceSnapshot | null> {
      const raw = await textFiles.readText(filePath);
      if (raw === null) {
        return null;
      }
      return parsePreFirstPaintAppearanceJson(raw);
    },
    async write(snapshot: PreFirstPaintAppearanceSnapshot): Promise<void> {
      if (!VALID_PALETTE_IDS.has(snapshot.paletteId) || !VALID_MODES.has(snapshot.mode)) {
        return;
      }
      await textFiles.writeText(filePath, JSON.stringify(snapshot));
    },
    async clear(): Promise<void> {
      await textFiles.deleteFile(filePath);
    },
  };
}

function parseSessionMetadataJson(raw: string): CachedSessionMetadata | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.instanceUrl !== 'string' ||
      !obj.instanceUrl.trim() ||
      typeof obj.familyId !== 'string' ||
      !obj.familyId.trim() ||
      typeof obj.userId !== 'string' ||
      !obj.userId.trim()
    ) {
      return null;
    }
    return {
      instanceUrl: obj.instanceUrl.trim(),
      familyId: obj.familyId.trim(),
      userId: obj.userId.trim(),
      ...(typeof obj.email === 'string' ? { email: obj.email } : {}),
      ...(typeof obj.displayName === 'string' ? { displayName: obj.displayName } : {}),
      ...(typeof obj.isAdmin === 'boolean' ? { isAdmin: obj.isAdmin } : {}),
      ...(typeof obj.photoEtag === 'string' ? { photoEtag: obj.photoEtag } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Small app-private session metadata cache (`userId`, profile summary) so
 * cold launches while offline can open the exact per-User SQLite databases
 * and hydrate TanStack Query before any network request completes.
 * Always deleted on full device wipe.
 */
export function createSessionMetadataStore(
  roots: StorageRootPaths,
  textFiles: TextFileStore,
): SessionMetadataStore {
  const filePath = joinStoragePath(roots.persistentBaseDir, SESSION_METADATA_FILENAME);

  return {
    filePath,
    async read(): Promise<CachedSessionMetadata | null> {
      const raw = await textFiles.readText(filePath);
      if (raw === null) {
        return null;
      }
      return parseSessionMetadataJson(raw);
    },
    async write(meta: CachedSessionMetadata): Promise<void> {
      await textFiles.writeText(filePath, JSON.stringify(meta));
    },
    async clear(): Promise<void> {
      await textFiles.deleteFile(filePath);
    },
  };
}

function parseUserPhotoJson(raw: string): CachedUserPhoto | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.etag !== 'string' ||
      !obj.etag.trim() ||
      typeof obj.dataUri !== 'string' ||
      !obj.dataUri.startsWith('data:image/')
    ) {
      return null;
    }
    return {
      etag: obj.etag.trim(),
      dataUri: obj.dataUri,
    };
  } catch {
    return null;
  }
}

/**
 * App-private backup-excluded local copy of the signed-in User's profile photo
 * so `UserAvatar` stays crisp offline and on cold launches without network access.
 * Always deleted on full device wipe.
 */
export function createUserPhotoCacheStore(
  roots: StorageRootPaths,
  textFiles: TextFileStore,
): UserPhotoCacheStore {
  const filePath = joinStoragePath(roots.persistentBaseDir, USER_PHOTO_CACHE_FILENAME);

  return {
    filePath,
    async read(): Promise<CachedUserPhoto | null> {
      const raw = await textFiles.readText(filePath);
      if (raw === null) {
        return null;
      }
      return parseUserPhotoJson(raw);
    },
    async write(photo: CachedUserPhoto): Promise<void> {
      await textFiles.writeText(filePath, JSON.stringify(photo));
    },
    async clear(): Promise<void> {
      await textFiles.deleteFile(filePath);
    },
  };
}

export interface RegisterDeviceWipeParticipantsOptions {
  readonly wipeCoordinator: TerminalWipeCoordinator;
  readonly roots: StorageRootPaths;
  readonly filesystem: StorageFilesystem;
  readonly getAuthStore?: () => OutpostAuthStore | null | undefined;
  readonly getActiveStorage?: () => MobileStorage | null | undefined;
  readonly clearActiveStorageRef?: () => void;
  readonly getQueryPersistence?: () => QueryCachePersistenceHandle | null | undefined;
  readonly getQueryClient?: () => QueryClient | null | undefined;
  /** Stops live sync and Pending Changes engines before storage files are removed. */
  readonly stopEngines?: () => void | Promise<void>;
  /**
   * Cancels active native `outpost-tus` background uploads and downloads on sign-out
   * or revocation. Defaults to calling `outpost-tus`'s `cancelAllTransfers()`.
   */
  readonly cancelNativeTransfers?: () => void | Promise<unknown>;
  /** Unregisters scheduled OS background tasks (e.g. background queued-mail send) on sign-out/wipe. */
  readonly unregisterBackgroundTasks?: () => void | Promise<void>;
  /** Cancels all scheduled & presented local notifications (e.g. ~2h waiting-mail and local reminders) on sign-out/wipe. */
  readonly cancelPendingNotifications?: () => void | Promise<void>;
  /** Clears all delivered OS notifications, resets the OS badge to 0, and cancels native hydration work (#1182). */
  readonly clearNotificationsAndBadge?: () => void | Promise<void>;
  /** Wipes the hardware-backed ECDSA P-256 device push keypair and pending challenge context (#1182). */
  readonly wipeDevicePushKey?: () => void | Promise<void>;
  /**
   * Extra folders that hold a copy of the User's file bytes outside the Outpost storage
   * namespaces, such as the native transfer module's background upload/download staging
   * (iOS background `URLSession`, Android WorkManager). Each is removed completely on
   * sign-out and revocation. Native transfers themselves are cancelled by `stopEngines`.
   */
  readonly getTransferStagingDirs?: () => readonly string[] | Promise<readonly string[]>;
  /**
   * Clears native durable `.ics` / `.vcf` intake storage on sign-out / revocation (#1240).
   * Defaults to calling `outpost-auth-store`'s `clearNativeDurableIntake()`.
   */
  readonly clearDurableIntake?: () => void | Promise<void>;
  /**
   * Clears the native Share hand-off directory (`outpost-handoff/`) on iOS App Group
   * and Android `noBackupFilesDir` during sign-out / revocation (#1241).
   * Defaults to calling `outpost-auth-store`'s `clearNativeShareHandoff()`.
   */
  readonly clearShareHandoff?: () => void | Promise<void>;
  /**
   * Tears down native iOS File Provider (`removeAllDomains()` + `clearState()`) and
   * Android DocumentsProvider (`setEnabled(false)` + `clearState()` + `notifyRootsChanged()`)
   * immediately on sign-out or revocation (#1246).
   */
  readonly teardownFilesProvider?: () => void | Promise<void>;
  readonly appearanceCacheStore?: PreFirstPaintAppearanceStore | null;
  readonly sessionMetadataStore?: SessionMetadataStore | null;
  readonly userPhotoCacheStore?: UserPhotoCacheStore | null;
  readonly onResetTheme?: () => void;
  readonly onWipeComplete?: (event: TerminalWipeEvent) => void | Promise<void>;
}

/**
 * Lazily invokes `outpost-tus`'s `cancelAllTransfers()` so background uploads and
 * downloads stop immediately on sign-out/revocation while keeping `wipe.ts` safe
 * to import in Node.js integration tests where `expo-modules-core` is absent.
 */
async function cancelDefaultOutpostTusTransfers(): Promise<void> {
  let cancelAllTransfers: (() => Promise<unknown>) | undefined;
  try {
    if (typeof require === 'function') {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require('../../modules/outpost-tus/src') as {
        readonly cancelAllTransfers?: () => Promise<unknown>;
      };
      cancelAllTransfers = mod.cancelAllTransfers;
    } else {
      const mod = await import('../../modules/outpost-tus/src');
      cancelAllTransfers = mod.cancelAllTransfers;
    }
  } catch {
    // Module cannot load in pure Node.js runtimes without expo-modules-core.
    return;
  }
  if (typeof cancelAllTransfers === 'function') {
    await cancelAllTransfers();
  }
}

/**
 * Lazily invokes `outpost-auth-store`'s `clearNativeDurableIntake()` so Android's
 * `noBackupFilesDir/outpost-intake` folder is wiped cleanly on sign-out/revocation
 * while keeping `wipe.ts` safe to import in Node.js integration tests.
 */
async function clearDefaultNativeDurableIntake(): Promise<void> {
  let clearFn: (() => Promise<void>) | undefined;
  try {
    if (typeof require === 'function') {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require('../../modules/outpost-auth-store/src') as {
        readonly clearNativeDurableIntake?: () => Promise<void>;
      };
      clearFn = mod.clearNativeDurableIntake;
    } else {
      const mod = await import('../../modules/outpost-auth-store/src');
      clearFn = mod.clearNativeDurableIntake;
    }
  } catch {
    return;
  }
  if (typeof clearFn === 'function') {
    await clearFn();
  }
}

async function clearDefaultNativeShareHandoff(): Promise<void> {
  let clearFn: (() => Promise<void>) | undefined;
  try {
    if (typeof require === 'function') {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require('../../modules/outpost-auth-store/src') as {
        readonly clearNativeShareHandoff?: () => Promise<void>;
      };
      clearFn = mod.clearNativeShareHandoff;
    } else {
      const mod = await import('../../modules/outpost-auth-store/src');
      clearFn = mod.clearNativeShareHandoff;
    }
  } catch {
    return;
  }
  if (typeof clearFn === 'function') {
    await clearFn();
  }
}

/**
 * Lazily tears down native iOS `OutpostFileProvider` (`removeAllDomains()` +
 * `clearState()`) and Android `OutpostDocumentsProvider` (`setEnabled(false)` +
 * `clearState()` + `notifyRootsChanged()`) while remaining safe to import in
 * pure Node.js tests where `expo-modules-core` is absent (#1246).
 */
async function teardownDefaultNativeFilesProvider(): Promise<void> {
  const errors: unknown[] = [];

  try {
    let iosMod:
      | {
          readonly isNativeOutpostFileProviderAvailable?: () => boolean;
          readonly createNativeFileProviderBridge?: () => {
            removeAllDomains(): Promise<number>;
            clearState(): Promise<void>;
          };
        }
      | undefined;
    try {
      if (typeof require === 'function') {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        iosMod = require('../../modules/outpost-file-provider/src');
      } else {
        iosMod = await import('../../modules/outpost-file-provider/src');
      }
    } catch {
      iosMod = undefined;
    }

    if (
      iosMod &&
      typeof iosMod.isNativeOutpostFileProviderAvailable === 'function' &&
      iosMod.isNativeOutpostFileProviderAvailable() &&
      typeof iosMod.createNativeFileProviderBridge === 'function'
    ) {
      const bridge = iosMod.createNativeFileProviderBridge();
      try {
        await bridge.removeAllDomains();
      } catch (error) {
        errors.push(error);
      }
      try {
        await bridge.clearState();
      } catch (error) {
        errors.push(error);
      }
    }
  } catch (error) {
    errors.push(error);
  }

  try {
    let androidMod:
      | {
          readonly isNativeOutpostDocumentsProviderAvailable?: () => boolean;
          readonly createNativeDocumentsProviderBridge?: () => {
            setEnabled(enabled: boolean): Promise<boolean>;
            clearState(): Promise<void>;
            notifyRootsChanged(): Promise<boolean>;
          };
        }
      | undefined;
    try {
      if (typeof require === 'function') {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        androidMod = require('../../modules/outpost-documents-provider/src');
      } else {
        androidMod = await import('../../modules/outpost-documents-provider/src');
      }
    } catch {
      androidMod = undefined;
    }

    if (
      androidMod &&
      typeof androidMod.isNativeOutpostDocumentsProviderAvailable === 'function' &&
      androidMod.isNativeOutpostDocumentsProviderAvailable() &&
      typeof androidMod.createNativeDocumentsProviderBridge === 'function'
    ) {
      const bridge = androidMod.createNativeDocumentsProviderBridge();
      try {
        await bridge.setEnabled(false);
      } catch (error) {
        errors.push(error);
      }
      try {
        await bridge.clearState();
      } catch (error) {
        errors.push(error);
      }
      try {
        await bridge.notifyRootsChanged();
      } catch (error) {
        errors.push(error);
      }
    }
  } catch (error) {
    errors.push(error);
  }

  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, 'Multiple errors during native Files provider teardown');
  }
}

/**
 * Registers all four ordered terminal-wipe stages on `TerminalWipeCoordinator`:
 * 1. `credentials`: stop live sync/queue engines, clear Keychain/Keystore & shared sign-in marker.
 * 2. `storage`: dispose query persistence, remove the file tiers that hold the User's bytes
 *    (`automatic-cache/`, `available-offline/`, `pending-uploads/`, `tus-staging/`, plus any
 *    native transfer staging from `getTransferStagingDirs`), wipe the active `MobileStorage`
 *    scope, AND wipe all remaining Outpost storage namespaces (both SQLite DBs, both file
 *    tiers, hand-off folder).
 * 3. `cache`: cancel & clear in-memory `QueryClient`, delete pre-first-paint appearance cache
 *    and cached session metadata.
 * 4. `cleanup`: reset UI theme and notify sign-in transition callback.
 *
 * Returns an unregister function that detaches all four participants cleanly.
 */
export function registerDeviceWipeParticipants(
  options: RegisterDeviceWipeParticipantsOptions,
): () => void {
  const {
    wipeCoordinator,
    roots,
    filesystem,
    getAuthStore,
    getActiveStorage,
    clearActiveStorageRef,
    getQueryPersistence,
    getQueryClient,
    stopEngines,
    cancelNativeTransfers = cancelDefaultOutpostTusTransfers,
    unregisterBackgroundTasks,
    cancelPendingNotifications,
    clearNotificationsAndBadge,
    wipeDevicePushKey,
    getTransferStagingDirs,
    clearDurableIntake = clearDefaultNativeDurableIntake,
    clearShareHandoff = clearDefaultNativeShareHandoff,
    teardownFilesProvider = teardownDefaultNativeFilesProvider,
    appearanceCacheStore,
    sessionMetadataStore,
    userPhotoCacheStore,
    onResetTheme,
    onWipeComplete,
  } = options;

  const unregCredentials = wipeCoordinator.registerParticipant(
    'device-wipe:credentials',
    async () => {
      const errors: unknown[] = [];
      const authStore = getAuthStore?.();
      authStore?.clearAccessTokenCache?.();
      if (stopEngines) {
        try {
          await stopEngines();
        } catch (error) {
          errors.push(error);
        }
      }
      if (cancelNativeTransfers) {
        try {
          await cancelNativeTransfers();
        } catch (error) {
          errors.push(error);
        }
      }
      if (unregisterBackgroundTasks) {
        try {
          await unregisterBackgroundTasks();
        } catch (error) {
          errors.push(error);
        }
      }
      if (authStore) {
        try {
          await authStore.clearLocalCredentials();
        } catch (error) {
          errors.push(error);
        }
      }
      if (teardownFilesProvider) {
        try {
          await teardownFilesProvider();
        } catch (error) {
          errors.push(error);
        }
      }
      if (wipeDevicePushKey) {
        try {
          await wipeDevicePushKey();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, 'Multiple errors during credentials wipe stage');
      }
    },
    { stage: 'credentials' },
  );

  const unregStorage = wipeCoordinator.registerParticipant(
    'device-wipe:storage',
    async () => {
      const errors: unknown[] = [];

      const persistence = getQueryPersistence?.();
      if (persistence) {
        try {
          await persistence.dispose();
        } catch (error) {
          errors.push(error);
        }
      }

      const storage = getActiveStorage?.();
      clearActiveStorageRef?.();
      if (storage) {
        // The file tiers that hold the User's bytes go first and one by one, so a
        // failure deleting one (or the DB files) never leaves the others behind.
        for (const dir of [
          storage.layout.automaticCacheDir,
          storage.layout.availableOfflineDir,
          storage.layout.pendingUploadsDir,
          storage.layout.tusStagingDir,
        ]) {
          try {
            await filesystem.remove(dir);
          } catch (error) {
            errors.push(error);
          }
        }
        try {
          await storage.wipeScope();
        } catch (error) {
          errors.push(error);
        }
      }

      if (getTransferStagingDirs) {
        try {
          for (const dir of await getTransferStagingDirs()) {
            if (dir.trim()) {
              try {
                await filesystem.remove(dir);
              } catch (error) {
                errors.push(error);
              }
            }
          }
        } catch (error) {
          errors.push(error);
        }
      }

      // Erase every Outpost storage namespace (persistent DBs + durable files,
      // automatic cache tier, durable intake folder, and App Group hand-off folder)
      // so no stale scope or partially wiped leftover survives even when storage was not open.
      try {
        await wipeAllMobileStorage(roots, filesystem);
      } catch (error) {
        errors.push(error);
      }

      if (clearDurableIntake) {
        try {
          await clearDurableIntake();
        } catch (error) {
          errors.push(error);
        }
      }

      if (clearShareHandoff) {
        try {
          await clearShareHandoff();
        } catch (error) {
          errors.push(error);
        }
      }

      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, 'Multiple errors during storage wipe stage');
      }
    },
    { stage: 'storage' },
  );

  const unregCache = wipeCoordinator.registerParticipant(
    'device-wipe:cache',
    async () => {
      const errors: unknown[] = [];

      const queryClient = getQueryClient?.();
      if (queryClient) {
        try {
          await queryClient.cancelQueries();
          queryClient.clear();
        } catch (error) {
          errors.push(error);
        }
      }

      if (appearanceCacheStore) {
        try {
          await appearanceCacheStore.clear();
        } catch (error) {
          errors.push(error);
        }
      }

      if (sessionMetadataStore) {
        try {
          await sessionMetadataStore.clear();
        } catch (error) {
          errors.push(error);
        }
      }

      if (userPhotoCacheStore) {
        try {
          await userPhotoCacheStore.clear();
        } catch (error) {
          errors.push(error);
        }
      }

      if (cancelPendingNotifications) {
        try {
          await cancelPendingNotifications();
        } catch (error) {
          errors.push(error);
        }
      }

      if (clearNotificationsAndBadge) {
        try {
          await clearNotificationsAndBadge();
        } catch (error) {
          errors.push(error);
        }
      }

      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, 'Multiple errors during cache wipe stage');
      }
    },
    { stage: 'cache' },
  );

  const unregCleanup = wipeCoordinator.registerParticipant(
    'device-wipe:cleanup',
    async (event) => {
      onResetTheme?.();
      await onWipeComplete?.(event);
    },
    { stage: 'cleanup' },
  );

  return () => {
    unregCredentials();
    unregStorage();
    unregCache();
    unregCleanup();
  };
}

/**
 * Detects whether any local Outpost data (SQLite/file-tier namespaces, hand-off
 * namespace, cached session metadata, or pre-first-paint Appearance copy) exists
 * on disk. Used on cold boot when Keychain/Keystore is empty (e.g. another process
 * such as `OutpostAuthRefreshHelper` revoked and cleared credentials while the
 * main app was closed) so no orphaned data remains on the device (ADR-0036).
 */
export async function hasLeftoverLocalData(
  roots: StorageRootPaths,
  filesystem: StorageFilesystem,
  textFiles: TextFileStore,
): Promise<boolean> {
  const namespaces = resolveStorageNamespaceRoots(roots);
  const dirChecks = [
    filesystem.exists(namespaces.persistentNamespaceDir),
    filesystem.exists(namespaces.cacheNamespaceDir),
    filesystem.exists(namespaces.intakeNamespaceDir),
  ];
  if (namespaces.handoffNamespaceDir) {
    dirChecks.push(filesystem.exists(namespaces.handoffNamespaceDir));
  }
  if (namespaces.sharedTransferStagingDir) {
    dirChecks.push(filesystem.exists(namespaces.sharedTransferStagingDir));
  }
  if (namespaces.sharedMetadataDir) {
    dirChecks.push(filesystem.exists(namespaces.sharedMetadataDir));
  }
  const dirResults = await Promise.all(dirChecks);
  if (dirResults.some(Boolean)) {
    return true;
  }

  const [sessionMetaRaw, appearanceRaw, photoRaw] = await Promise.all([
    textFiles.readText(joinStoragePath(roots.persistentBaseDir, SESSION_METADATA_FILENAME)),
    textFiles.readText(
      joinStoragePath(roots.persistentBaseDir, PRE_FIRST_PAINT_APPEARANCE_FILENAME),
    ),
    textFiles.readText(joinStoragePath(roots.persistentBaseDir, USER_PHOTO_CACHE_FILENAME)),
  ]);
  return sessionMetaRaw !== null || appearanceRaw !== null || photoRaw !== null;
}

export interface RunStartupWipeRecoveryOptions {
  readonly wipeCoordinator: TerminalWipeCoordinator;
  readonly markerStore: WipeInProgressMarkerStore;
}

/**
 * Startup crash-recovery entry point (ADR-0036): detects any unfinished durable
 * wipe-in-progress marker written before a crash/kill and completes the full
 * device wipe before signed-in UI or SQLite databases mount.
 */
export async function runStartupWipeRecovery({
  wipeCoordinator,
  markerStore,
}: RunStartupWipeRecoveryOptions): Promise<boolean> {
  return resumePendingWipeIfNeeded({
    wipeCoordinator,
    markerStore,
  });
}
