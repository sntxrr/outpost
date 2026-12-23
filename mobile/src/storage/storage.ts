import {
  CACHE_SCHEMA_VERSION,
  openCacheDatabase,
  type CacheStore,
} from './cache-db';
import {
  DURABLE_MIGRATIONS,
  type DurableMigration,
} from './durable-migrations';
import {
  openDurableDatabase,
  type DurableStore,
} from './durable-db';
import {
  buildStorageLayout,
  resolveStorageNamespaceRoots,
  type StorageLayout,
  type StorageRootPaths,
  type StorageScope,
} from './paths';
import type { SqliteDatabaseDriver, StorageFilesystem } from './types';

export interface DurableThenCacheOptions<TDurable, TCache> {
  /**
   * Executes and commits the durable mutation FIRST (to `durable.db` under
   * WAL + `synchronous=FULL`). If this throws, `writeCache` is never called.
   */
  readonly writeDurable: (durable: DurableStore) => Promise<TDurable>;
  /**
   * Optional seam invoked strictly after `writeDurable` commits and before
   * `writeCache` runs (used in crash-resilience tests to simulate process kill
   * between durable commit and cache update).
   */
  readonly onAfterDurableCommit?: (durableResult: TDurable) => void | Promise<void>;
  /**
   * Updates cache projections (`cache.db` / query snapshots) AFTER the durable
   * write has already committed.
   */
  readonly writeCache: (cache: CacheStore, durableResult: TDurable) => Promise<TCache>;
}

export interface DurableThenCacheResult<TDurable, TCache> {
  readonly durableResult: TDurable;
  readonly cacheResult: TCache;
}

/**
 * Thrown when `writeDurableThenCache` has ALREADY durably committed to `durable.db`,
 * but the subsequent cache projection failed or was interrupted. Callers can inspect
 * `durableResult` knowing the user's pending change is safely persisted on disk.
 */
export class CacheProjectionError<TDurable = unknown> extends Error {
  readonly durableResult: TDurable;

  constructor(durableResult: TDurable, cause: unknown) {
    super('Durable mutation committed, but cache projection failed', { cause });
    this.name = 'CacheProjectionError';
    this.durableResult = durableResult;
  }
}

export interface StorageUsageBytes {
  readonly cacheDbBytes: number;
  readonly automaticCacheBytes: number;
  readonly totalCacheBytes: number;
  readonly durableDbBytes: number;
  readonly durableFilesBytes: number;
  readonly handoffBytes: number;
  readonly totalBytes: number;
}

export interface OpenMobileStorageOptions {
  readonly roots: StorageRootPaths;
  readonly scope: StorageScope;
  readonly driver: SqliteDatabaseDriver;
  readonly filesystem: StorageFilesystem;
  readonly cacheSchemaVersion?: number;
  readonly durableMigrations?: readonly DurableMigration[];
  readonly now?: () => string;
}

export interface MobileStorage {
  readonly layout: StorageLayout;
  readonly durable: DurableStore;
  readonly cache: CacheStore;
  readonly cacheRebuiltOnOpen: boolean;
  readonly previousCacheSchemaVersion: number | null;
  writeDurableThenCache<TDurable, TCache>(
    options: DurableThenCacheOptions<TDurable, TCache>,
  ): Promise<DurableThenCacheResult<TDurable, TCache>>;
  /**
   * Rebuilds `cache.db` and clears `automatic-cache/` on disk (e.g. on 410 sync
   * cursor expiry); `durable.db` and `available-offline/` stay untouched.
   */
  rebuildCache(): Promise<void>;
  /** Subscribes to post-rebuild notifications (e.g. to trigger offline note re-hydration). */
  onCacheRebuild(listener: () => void): () => void;
  /** Rebuilds `cache.db` AND clears the automatic file cache tier without signing out or touching durable storage. */
  clearCache(): Promise<void>;
  /** Computes current on-device byte usage across cache, durable DB, file tiers, and handoff folder. */
  getStorageUsage(): Promise<StorageUsageBytes>;
  /** Closes both databases and removes all databases, file tiers, and handoff files for this scope. */
  wipeScope(): Promise<void>;
  close(): Promise<void>;
}

export async function writeDurableThenCache<TDurable, TCache>(
  durable: DurableStore,
  cache: CacheStore,
  options: DurableThenCacheOptions<TDurable, TCache>,
): Promise<DurableThenCacheResult<TDurable, TCache>> {
  const durableResult = await options.writeDurable(durable);

  try {
    if (options.onAfterDurableCommit) {
      await options.onAfterDurableCommit(durableResult);
    }
    const cacheResult = await options.writeCache(cache, durableResult);
    return { durableResult, cacheResult };
  } catch (error) {
    throw new CacheProjectionError(durableResult, error);
  }
}

/**
 * Opens the scoped two-file SQLite storage (durable DB + disposable cache DB)
 * and ensures all backup-excluded directories and file tiers exist.
 */
export async function openMobileStorage(
  options: OpenMobileStorageOptions,
): Promise<MobileStorage> {
  const layout = buildStorageLayout(options.roots, options.scope);
  const { driver, filesystem } = options;

  await Promise.all([
    filesystem.ensureDir(layout.dbDir),
    filesystem.ensureDir(layout.automaticCacheDir),
    filesystem.ensureDir(layout.availableOfflineDir),
    filesystem.ensureDir(layout.pendingUploadsDir),
    filesystem.ensureDir(layout.tusStagingDir),
    filesystem.ensureDir(layout.handoffDir),
  ]);

  const durable = await openDurableDatabase({
    dbPath: layout.durableDbPath,
    driver,
    migrations: options.durableMigrations ?? DURABLE_MIGRATIONS,
    now: options.now,
  });

  let cacheResult;
  try {
    cacheResult = await openCacheDatabase({
      dbPath: layout.cacheDbPath,
      driver,
      schemaVersion: options.cacheSchemaVersion ?? CACHE_SCHEMA_VERSION,
      now: options.now,
      onBeforeRebuildReopen: () => filesystem.clearDirContents(layout.automaticCacheDir),
    });
  } catch (error) {
    await durable.close().catch(() => undefined);
    throw error;
  }

  const { store: cache, rebuilt: cacheRebuiltOnOpen, previousSchemaVersion } = cacheResult;

  const close = async (): Promise<void> => {
    const errors: unknown[] = [];
    try {
      await cache.close();
    } catch (error) {
      errors.push(error);
    }
    try {
      await durable.close();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, 'Multiple errors occurred while closing mobile storage');
    }
  };

  return {
    layout,
    durable,
    cache,
    cacheRebuiltOnOpen,
    previousCacheSchemaVersion: previousSchemaVersion,

    writeDurableThenCache<TDurable, TCache>(
      writeOptions: DurableThenCacheOptions<TDurable, TCache>,
    ): Promise<DurableThenCacheResult<TDurable, TCache>> {
      return writeDurableThenCache(durable, cache, writeOptions);
    },

    async rebuildCache(): Promise<void> {
      await cache.rebuild();
    },

    onCacheRebuild(listener: () => void): () => void {
      return cache.onRebuild(listener);
    },

    async clearCache(): Promise<void> {
      await cache.rebuild();
    },

    async getStorageUsage(): Promise<StorageUsageBytes> {
      const [cacheDbBytes, automaticCacheBytes, durableDbBytes, durableFilesBytes, handoffBytes] =
        await Promise.all([
          driver.fileSizeBytes(layout.cacheDbPath),
          filesystem.sizeBytes(layout.automaticCacheDir),
          driver.fileSizeBytes(layout.durableDbPath),
          filesystem.sizeBytes(layout.durableFilesDir),
          filesystem.sizeBytes(layout.handoffDir),
        ]);
      const totalCacheBytes = cacheDbBytes + automaticCacheBytes;
      const totalBytes = totalCacheBytes + durableDbBytes + durableFilesBytes + handoffBytes;
      return {
        cacheDbBytes,
        automaticCacheBytes,
        totalCacheBytes,
        durableDbBytes,
        durableFilesBytes,
        handoffBytes,
        totalBytes,
      };
    },

    async wipeScope(): Promise<void> {
      const errors: unknown[] = [];

      // Close both DB handles best-effort — never abort deleting on-device user
      // data during sign-out or terminal revocation if a close call fails.
      try {
        await close();
      } catch (error) {
        errors.push(error);
      }

      const dbDeleteResults = await Promise.allSettled([
        driver.deleteFile(layout.cacheDbPath),
        driver.deleteFile(layout.durableDbPath),
      ]);
      for (const result of dbDeleteResults) {
        if (result.status === 'rejected') {
          errors.push(result.reason);
        }
      }

      const dirDeleteResults = await Promise.allSettled([
        filesystem.remove(layout.persistentScopeDir),
        filesystem.remove(layout.cacheScopeDir),
        filesystem.remove(layout.handoffDir),
      ]);
      for (const result of dirDeleteResults) {
        if (result.status === 'rejected') {
          errors.push(result.reason);
        }
      }

      // Clean up empty parent `inst_<hash>` directories so wiping the last User
      // on an Instance leaves no Instance identifier folders behind.
      const emptyDirCandidates = [layout.persistentInstanceDir, layout.cacheInstanceDir];
      if (layout.handoffInstanceDir) {
        emptyDirCandidates.push(layout.handoffInstanceDir);
      }
      const pruneResults = await Promise.allSettled(
        emptyDirCandidates.map((dir) => filesystem.removeIfEmptyDir(dir)),
      );
      for (const result of pruneResults) {
        if (result.status === 'rejected') {
          errors.push(result.reason);
        }
      }

      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, 'Multiple errors occurred while wiping mobile storage');
      }
    },

    close,
  };
}

/**
 * Erases all Outpost on-device storage namespaces (every Instance/User SQLite
 * file, both file tiers, and hand-off folder). Used during terminal device wipe
 * when the signed-in scope is unknown (e.g. unreadable credentials or fresh install).
 */
export async function wipeAllMobileStorage(
  roots: StorageRootPaths,
  filesystem: StorageFilesystem,
): Promise<void> {
  const namespaces = resolveStorageNamespaceRoots(roots);
  const targets = [
    namespaces.persistentNamespaceDir,
    namespaces.cacheNamespaceDir,
    namespaces.intakeNamespaceDir,
    namespaces.filesProviderConflictHandoffDir,
  ];
  if (namespaces.handoffNamespaceDir) {
    targets.push(namespaces.handoffNamespaceDir);
  }
  if (namespaces.sharedTransferStagingDir) {
    targets.push(namespaces.sharedTransferStagingDir);
  }
  if (namespaces.sharedMetadataDir) {
    targets.push(namespaces.sharedMetadataDir);
  }
  await Promise.all([...new Set(targets)].map((target) => filesystem.remove(target)));
}
