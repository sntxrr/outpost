/**
 * Portable storage API + Expo/RN adapter entrypoint.
 *
 * Node.js tests (`mobile/tests/integration/*`, Jest storage tests) import the
 * `node:sqlite` driver directly from `./node-sqlite-adapter` so React Native /
 * Metro bundles never reference Node built-in modules.
 */
export {
  CACHE_SCHEMA_VERSION,
  openCacheDatabase,
  type CacheStore,
  type OpenCacheDatabaseOptions,
  type OpenCacheDatabaseResult,
  type QuerySnapshotRecord,
  type SyncCursorRecord,
} from './cache-db';
export {
  openDurableDatabase,
  type DurableStore,
  type EnqueuePendingChangeInput,
  type ListPendingChangesFilter,
  type OpenDurableDatabaseOptions,
  type PendingChangeRecord,
  type PendingChangeStatus,
  type UpdatePendingChangePatch,
} from './durable-db';
export {
  CURRENT_DURABLE_SCHEMA_VERSION,
  DURABLE_MIGRATIONS,
  DurableStorageMigrationError,
  runDurableMigrations,
  type AppliedMigrationRecord,
  type DurableMigration,
} from './durable-migrations';
export {
  ALLOWED_INLINE_IMAGE_CONTENT_TYPES,
  DurableStagingPathError,
  MAIL_STAGED_INLINE_PLACEHOLDER_PREFIX,
  UnsupportedInlineImageTypeError,
  buildStagedInlinePlaceholder,
  createDurableMailStagingStore,
  type CreateDurableMailStagingStoreOptions,
  type DurableMailStagingStore,
  type PendingMailDraftLink,
  type StageMailAttachmentInput,
  type StagedAttachmentStatus,
  type StagedMailAttachmentRecord,
  type UpsertPendingMailDraftLinkInput,
} from './durable-staging';
export {
  createExpoBinaryFileStore,
  createExpoSqliteDriver,
  createExpoStorageFilesystem,
  createExpoTextFileStore,
  getDefaultExpoStorageRoots,
  type CreateExpoSqliteDriverOptions,
  type ExpoSqliteModuleLike,
} from './expo-sqlite-adapter';
export {
  CACHE_DB_FILENAME,
  DURABLE_DB_FILENAME,
  HANDOFF_ROOT_NAMESPACE,
  STORAGE_ROOT_NAMESPACE,
  buildStorageLayout,
  joinStoragePath,
  normalizeInstanceOrigin,
  normalizeStorageScope,
  resolveStorageNamespaceRoots,
  scopeDirectoryKey,
  type NormalizedStorageScope,
  type StorageLayout,
  type StorageNamespaceRoots,
  type StorageRootPaths,
  type StorageScope,
} from './paths';
export {
  attachQueryCachePersistence,
  hydrateQueryClientFromCache,
  persistQueryToCache,
  type HydrateQueryCacheResult,
  type PersistQueryOptions,
  type QueryCachePersistenceHandle,
  type QueryCachePersistenceOptions,
} from './query-persistence';
export {
  CacheProjectionError,
  openMobileStorage,
  wipeAllMobileStorage,
  writeDurableThenCache,
  type DurableThenCacheOptions,
  type DurableThenCacheResult,
  type MobileStorage,
  type OpenMobileStorageOptions,
  type StorageUsageBytes,
} from './storage';
export {
  SQLITE_SIDECAR_SUFFIXES,
  type BinaryFileStore,
  type SqliteBindValue,
  type SqliteDatabase,
  type SqliteDatabaseDriver,
  type SqliteQueryExecutor,
  type SqliteRow,
  type SqliteRunResult,
  type SqliteTransaction,
  type StorageFilesystem,
  type TextFileStore,
} from './types';
