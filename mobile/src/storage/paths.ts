import { sha256Hex } from '../core/sha256';

/**
 * Per-Instance and per-User backup-excluded path layout (ADR-0036).
 *
 * Every database file, durable file tier, automatic cache tier, and hand-off
 * folder is deterministically scoped by normalized Instance origin and User ID
 * so cache clears and full device wipes are exact and isolated.
 */

export const STORAGE_ROOT_NAMESPACE = 'outpost-storage';
export const HANDOFF_ROOT_NAMESPACE = 'outpost-handoff';
export const FILES_PROVIDER_CONFLICT_HANDOFF_NAMESPACE = 'outpost-files-provider-conflicts';
export const INTAKE_ROOT_NAMESPACE = 'outpost-intake';
export const SHARED_TRANSFER_STAGING_NAMESPACE = 'outpost-transfers';
export const SHARED_METADATA_NAMESPACE = 'outpost-shared-meta';
export const ANDROID_NO_BACKUP_DIRNAME = 'no_backup';
export const CACHE_DB_FILENAME = 'cache.db';
export const DURABLE_DB_FILENAME = 'durable.db';

export interface StorageScope {
  readonly instanceUrl: string;
  readonly userId: string;
}

export interface NormalizedStorageScope {
  readonly instanceUrl: string;
  readonly instanceKey: string;
  readonly userId: string;
  readonly userKey: string;
}

export interface StorageRootPaths {
  /**
   * App-private, OS-protected directory excluded from iCloud/Android backups
   * (on Expo: `Paths.document.uri`, excluded by `OutpostBackupExclusion.swift`
   * and Android `backup_rules.xml` / `data_extraction_rules.xml`).
   * Holds SQLite databases and the durable file tier (`available-offline`, `pending-uploads`).
   */
  readonly persistentBaseDir: string;
  /**
   * App-private cache directory that the OS may purge under disk pressure
   * (on Expo: `Paths.cache.uri`). Holds ONLY the automatic file cache tier
   * (thumbnails, previews, opened attachments — never SQLite or unsent bytes).
   */
  readonly cacheBaseDir: string;
  /**
   * Optional shared hand-off container root (e.g. iOS App Group folder, or
   * Android `noBackupFilesDir`, both excluded from backups). Falls back
   * to a scoped folder inside `persistentBaseDir` when omitted.
   */
  readonly handoffBaseDir?: string | null;
  /**
   * Optional shared background-transfer staging root (e.g. iOS App Group
   * `outpost-transfers` or Android `no_backup/outpost-transfers`). Defaults to
   * `<handoffBaseDir>/outpost-transfers` when `handoffBaseDir` is present.
   */
  readonly sharedTransferStagingDir?: string | null;
  /**
   * Optional shared non-auth metadata root (e.g. iOS App Group `outpost-shared-meta`
   * or Android `no_backup/outpost-shared-meta`). Defaults to
   * `<handoffBaseDir>/outpost-shared-meta` when `handoffBaseDir` is present.
   */
  readonly sharedMetadataDir?: string | null;
  /**
   * Optional durable backup-excluded intake root for OS-opened `.ics` / `.vcf` files
   * and active import job recovery (#1240). Defaults to `<persistentBaseDir>/outpost-intake`
   * on iOS (or when `handoffBaseDir` is absent) and Android `no_backup/outpost-intake`.
   */
  readonly intakeDir?: string | null;
}

export interface StorageLayout {
  readonly scope: NormalizedStorageScope;
  readonly persistentInstanceDir: string;
  readonly cacheInstanceDir: string;
  readonly handoffInstanceDir: string | null;
  readonly persistentScopeDir: string;
  readonly cacheScopeDir: string;
  readonly dbDir: string;
  readonly cacheDbPath: string;
  readonly durableDbPath: string;
  readonly automaticCacheDir: string;
  readonly durableFilesDir: string;
  readonly availableOfflineDir: string;
  readonly pendingUploadsDir: string;
  /** Backup-excluded staging for resumable (tus) Drive uploads, inside `durableFilesDir`. */
  readonly tusStagingDir: string;
  readonly handoffDir: string;
  readonly backupExcluded: true;
}

export interface StorageNamespaceRoots {
  readonly persistentNamespaceDir: string;
  readonly cacheNamespaceDir: string;
  readonly handoffNamespaceDir: string | null;
  readonly filesProviderConflictHandoffDir: string;
  readonly sharedTransferStagingDir: string | null;
  readonly sharedMetadataDir: string | null;
  readonly intakeNamespaceDir: string;
}

/**
 * Resolves Android's backup-excluded `no_backup` directory from `Paths.document.uri`
 * (which points to `<dataDir>/files`). Falls back to `persistentBaseDir` if it does
 * not have a parent directory.
 */
export function resolveAndroidNoBackupBaseDir(persistentBaseDir: string): string {
  const normalized = stripTrailingSlashes(persistentBaseDir);
  const slashIdx = normalized.lastIndexOf('/');
  if (slashIdx > 0) {
    const parent = normalized.slice(0, slashIdx);
    if (parent && parent !== 'file:/' && parent !== 'file://') {
      return joinStoragePath(parent, ANDROID_NO_BACKUP_DIRNAME);
    }
  }
  return normalized;
}

const NON_NO_BACKUP_PARENT_SEGMENTS = new Set([
  'files',
  'cache',
  'Documents',
  'Caches',
  'Library',
  STORAGE_ROOT_NAMESPACE,
]);

function normalizeLocalPosixPath(rawPath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    return null;
  }
  let withoutScheme = trimmed;
  if (trimmed.startsWith('file://')) {
    withoutScheme = trimmed.slice('file://'.length);
    try {
      withoutScheme = decodeURIComponent(withoutScheme);
    } catch {
      // Keep raw path when percent-encoding is malformed.
    }
  } else if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) {
    return null;
  }

  const resolved: string[] = [];
  for (const segment of withoutScheme.split('/')) {
    if (!segment || segment === '.') {
      continue;
    }
    if (segment === '..') {
      if (resolved.length > 0) {
        resolved.pop();
      }
      continue;
    }
    resolved.push(segment);
  }
  const normalized = `/${resolved.join('/')}`;
  return normalized.replace(/^\/data\/data\/([^/]+)(\/|$)/, '/data/user/0/$1$2');
}

/**
 * Returns true when `rawPath` resides inside Android's `noBackupFilesDir` (`no_backup`).
 * When `noBackupBaseDir` is supplied, matches strictly inside that directory; otherwise
 * requires a canonical `no_backup` path segment that is not nested inside `files`,
 * `cache`, `Documents`, `Caches`, `Library`, or `outpost-storage`.
 */
export function isAndroidNoBackupPath(
  rawPath: string,
  noBackupBaseDir?: string | null,
): boolean {
  const normalized = normalizeLocalPosixPath(rawPath);
  if (!normalized) {
    return false;
  }
  if (noBackupBaseDir && noBackupBaseDir.trim()) {
    const normalizedBase = normalizeLocalPosixPath(noBackupBaseDir);
    if (!normalizedBase) {
      return false;
    }
    return normalized === normalizedBase || normalized.startsWith(`${normalizedBase}/`);
  }
  const segments = normalized.split('/').filter(Boolean);
  const noBackupIndex = segments.indexOf(ANDROID_NO_BACKUP_DIRNAME);
  if (noBackupIndex < 0) {
    return false;
  }
  for (let i = 0; i < noBackupIndex; i += 1) {
    if (NON_NO_BACKUP_PARENT_SEGMENTS.has(segments[i]!)) {
      return false;
    }
  }
  return true;
}

function stripTrailingSlashes(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('Storage root directory path must not be empty');
  }
  if (trimmed === '/' || trimmed === 'file:///') {
    return trimmed;
  }
  return trimmed.replace(/\/+$/, '');
}

export function joinStoragePath(base: string, ...segments: readonly string[]): string {
  let result = stripTrailingSlashes(base);
  for (const segment of segments) {
    const clean = segment.replace(/^\/+|\/+$/g, '');
    if (!clean) {
      continue;
    }
    if (result.endsWith('/')) {
      result += clean;
    } else {
      result += `/${clean}`;
    }
  }
  return result;
}

/**
 * Normalizes an Outpost Instance URL to its canonical lowercase `https://host[:port]` origin.
 *
 * Outpost Instances are strictly origin-scoped (sub-path hosting is not supported),
 * so pasting any URL on an Instance (e.g. `https://outpost.example.com/app/mail`)
 * resolves to that Instance's canonical origin. Refuses non-HTTPS schemes (ADR-0035).
 */
export function normalizeInstanceOrigin(instanceUrl: string): string {
  const trimmed = instanceUrl.trim();
  if (!trimmed) {
    throw new Error('Storage scope requires a non-empty instanceUrl');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid storage scope instanceUrl: ${instanceUrl}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Storage scope instanceUrl must use https:// (got ${parsed.protocol})`);
  }
  const hostname = parsed.hostname.toLowerCase();
  const port = parsed.port && parsed.port !== '443' ? `:${parsed.port}` : '';
  return `https://${hostname}${port}`;
}

export function scopeDirectoryKey(prefix: 'inst' | 'user', rawValue: string): string {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    throw new Error(`Storage scope ${prefix} identifier must not be empty`);
  }
  return `${prefix}_${sha256Hex(trimmed).slice(0, 32)}`;
}

export function normalizeStorageScope(scope: StorageScope): NormalizedStorageScope {
  const normalizedInstanceUrl = normalizeInstanceOrigin(scope.instanceUrl);
  const trimmedUserId = scope.userId.trim();
  if (!trimmedUserId) {
    throw new Error('Storage scope requires a non-empty userId');
  }
  return {
    instanceUrl: normalizedInstanceUrl,
    instanceKey: scopeDirectoryKey('inst', normalizedInstanceUrl),
    userId: trimmedUserId,
    userKey: scopeDirectoryKey('user', trimmedUserId),
  };
}

export function resolveStorageNamespaceRoots(roots: StorageRootPaths): StorageNamespaceRoots {
  const persistentBase = stripTrailingSlashes(roots.persistentBaseDir);
  const cacheBase = stripTrailingSlashes(roots.cacheBaseDir);
  const handoffBase = roots.handoffBaseDir?.trim()
    ? stripTrailingSlashes(roots.handoffBaseDir)
    : null;
  const sharedTransferStagingDir = roots.sharedTransferStagingDir?.trim()
    ? stripTrailingSlashes(roots.sharedTransferStagingDir)
    : handoffBase
      ? joinStoragePath(handoffBase, SHARED_TRANSFER_STAGING_NAMESPACE)
      : null;
  const sharedMetadataDir = roots.sharedMetadataDir?.trim()
    ? stripTrailingSlashes(roots.sharedMetadataDir)
    : handoffBase
      ? joinStoragePath(handoffBase, SHARED_METADATA_NAMESPACE)
      : null;
  const intakeNamespaceDir = roots.intakeDir?.trim()
    ? stripTrailingSlashes(roots.intakeDir)
    : joinStoragePath(persistentBase, INTAKE_ROOT_NAMESPACE);
  const filesProviderConflictHandoffDir = handoffBase
    ? joinStoragePath(handoffBase, FILES_PROVIDER_CONFLICT_HANDOFF_NAMESPACE)
    : joinStoragePath(persistentBase, FILES_PROVIDER_CONFLICT_HANDOFF_NAMESPACE);

  return {
    persistentNamespaceDir: joinStoragePath(persistentBase, STORAGE_ROOT_NAMESPACE),
    cacheNamespaceDir: joinStoragePath(cacheBase, STORAGE_ROOT_NAMESPACE),
    handoffNamespaceDir: handoffBase ? joinStoragePath(handoffBase, HANDOFF_ROOT_NAMESPACE) : null,
    filesProviderConflictHandoffDir,
    sharedTransferStagingDir,
    sharedMetadataDir,
    intakeNamespaceDir,
  };
}

/**
 * Computes the complete per-Instance / per-User backup-excluded path layout.
 */
export function buildStorageLayout(
  roots: StorageRootPaths,
  scope: StorageScope,
): StorageLayout {
  const normalizedScope = normalizeStorageScope(scope);
  const namespaces = resolveStorageNamespaceRoots(roots);

  const persistentInstanceDir = joinStoragePath(
    namespaces.persistentNamespaceDir,
    normalizedScope.instanceKey,
  );
  const cacheInstanceDir = joinStoragePath(
    namespaces.cacheNamespaceDir,
    normalizedScope.instanceKey,
  );
  const handoffInstanceDir = namespaces.handoffNamespaceDir
    ? joinStoragePath(namespaces.handoffNamespaceDir, normalizedScope.instanceKey)
    : null;

  const persistentScopeDir = joinStoragePath(persistentInstanceDir, normalizedScope.userKey);
  const cacheScopeDir = joinStoragePath(cacheInstanceDir, normalizedScope.userKey);
  const dbDir = joinStoragePath(persistentScopeDir, 'db');
  const durableFilesDir = joinStoragePath(persistentScopeDir, 'durable-files');
  const handoffDir = handoffInstanceDir
    ? joinStoragePath(handoffInstanceDir, normalizedScope.userKey)
    : joinStoragePath(persistentScopeDir, 'handoff');

  return {
    scope: normalizedScope,
    persistentInstanceDir,
    cacheInstanceDir,
    handoffInstanceDir,
    persistentScopeDir,
    cacheScopeDir,
    dbDir,
    cacheDbPath: joinStoragePath(dbDir, CACHE_DB_FILENAME),
    durableDbPath: joinStoragePath(dbDir, DURABLE_DB_FILENAME),
    automaticCacheDir: joinStoragePath(cacheScopeDir, 'automatic-cache'),
    durableFilesDir,
    availableOfflineDir: joinStoragePath(durableFilesDir, 'available-offline'),
    pendingUploadsDir: joinStoragePath(durableFilesDir, 'pending-uploads'),
    tusStagingDir: joinStoragePath(durableFilesDir, 'tus-staging'),
    handoffDir,
    backupExcluded: true,
  };
}
