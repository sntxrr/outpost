import type { SQLiteBindParams, SQLiteDatabase } from 'expo-sqlite';

import {
  INTAKE_ROOT_NAMESPACE,
  SHARED_METADATA_NAMESPACE,
  SHARED_TRANSFER_STAGING_NAMESPACE,
  isAndroidNoBackupPath,
  joinStoragePath,
  resolveAndroidNoBackupBaseDir,
  type StorageRootPaths,
} from './paths';
import {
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

export interface ExpoSqliteModuleLike {
  openDatabaseAsync(
    databaseName: string,
    options?: Record<string, unknown>,
    directory?: string,
  ): Promise<SQLiteDatabase>;
  deleteDatabaseAsync(databaseName: string, directory?: string): Promise<void>;
}

export interface CreateExpoSqliteDriverOptions {
  readonly sqliteModule?: ExpoSqliteModuleLike;
  readonly filesystem?: StorageFilesystem;
}

function fromFileUri(rawPath: string): string {
  if (!rawPath.startsWith('file://')) {
    return rawPath;
  }
  const withoutScheme = rawPath.slice('file://'.length);
  try {
    return decodeURIComponent(withoutScheme);
  } catch {
    return withoutScheme;
  }
}

function toFileUri(rawPath: string): string {
  if (rawPath.startsWith('file://')) {
    return rawPath;
  }
  const normalized = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  return `file://${normalized
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/')}`;
}

/**
 * Formats a path for the native Kotlin `NoBackupFileStore` without percent-encoding
 * literal `%` characters (e.g. `Report%20Q3.pdf`).
 */
function toNativeNoBackupUri(rawPath: string): string {
  if (rawPath.startsWith('file://')) {
    return rawPath;
  }
  const normalized = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  return `file://${normalized}`;
}

function splitDatabasePath(filePath: string): {
  readonly dirForFs: string;
  readonly dirForSqlite: string;
  readonly name: string;
} {
  const trimmed = filePath.replace(/\/+$/, '');
  const slashIndex = trimmed.lastIndexOf('/');
  if (slashIndex <= 0) {
    throw new Error(`SQLite database path must include a directory: ${filePath}`);
  }
  const rawDir = trimmed.slice(0, slashIndex);
  const name = trimmed.slice(slashIndex + 1);
  if (!name) {
    throw new Error(`SQLite database path must include a filename: ${filePath}`);
  }
  return {
    dirForFs: rawDir,
    dirForSqlite: fromFileUri(rawDir),
    name,
  };
}

function wrapExpoHandle(handle: SQLiteDatabase): SqliteQueryExecutor {
  return {
    async exec(sql: string): Promise<void> {
      await handle.execAsync(sql);
    },
    async run(sql: string, params?: readonly SqliteBindValue[]): Promise<SqliteRunResult> {
      const bindParams = (params ?? []) as unknown as SQLiteBindParams;
      const result = await handle.runAsync(sql, bindParams);
      return {
        changes: result.changes,
        lastInsertRowid: result.lastInsertRowId,
      };
    },
    async getFirst<T extends SqliteRow = SqliteRow>(
      sql: string,
      params?: readonly SqliteBindValue[],
    ): Promise<T | null> {
      const bindParams = (params ?? []) as unknown as SQLiteBindParams;
      const row = await handle.getFirstAsync<T>(sql, bindParams);
      return row ?? null;
    },
    async getAll<T extends SqliteRow = SqliteRow>(
      sql: string,
      params?: readonly SqliteBindValue[],
    ): Promise<T[]> {
      const bindParams = (params ?? []) as unknown as SQLiteBindParams;
      return handle.getAllAsync<T>(sql, bindParams);
    },
  };
}

class ExpoSqliteDatabaseAdapter implements SqliteDatabase {
  readonly path: string;
  private readonly raw: SQLiteDatabase;
  private readonly executor: SqliteQueryExecutor;
  private closed = false;
  private tail: Promise<void> = Promise.resolve();

  constructor(filePath: string, raw: SQLiteDatabase) {
    this.path = filePath;
    this.raw = raw;
    this.executor = wrapExpoHandle(raw);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error(`SQLite database is closed: ${this.path}`);
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.tail.then(operation, operation);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  exec(sql: string): Promise<void> {
    return this.enqueue(async () => {
      this.assertOpen();
      await this.executor.exec(sql);
    });
  }

  run(sql: string, params?: readonly SqliteBindValue[]): Promise<SqliteRunResult> {
    return this.enqueue(async () => {
      this.assertOpen();
      return this.executor.run(sql, params);
    });
  }

  getFirst<T extends SqliteRow = SqliteRow>(
    sql: string,
    params?: readonly SqliteBindValue[],
  ): Promise<T | null> {
    return this.enqueue(async () => {
      this.assertOpen();
      return this.executor.getFirst<T>(sql, params);
    });
  }

  getAll<T extends SqliteRow = SqliteRow>(
    sql: string,
    params?: readonly SqliteBindValue[],
  ): Promise<T[]> {
    return this.enqueue(async () => {
      this.assertOpen();
      return this.executor.getAll<T>(sql, params);
    });
  }

  transaction<T>(fn: (tx: SqliteTransaction) => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      this.assertOpen();
      // Execute transactions on this dedicated connection rather than expo-sqlite's
      // `withExclusiveTransactionAsync`, which opens a brand-new connection per
      // transaction without PRAGMA synchronous=FULL, foreign_keys=ON, or busy_timeout.
      // Because every operation on this adapter is serialized through `enqueue()`,
      // BEGIN IMMEDIATE on this handle provides exclusive write atomicity while
      // preserving all connection-level durability and lock PRAGMAs (ADR-0036).
      await this.raw.execAsync('BEGIN IMMEDIATE');
      try {
        const result = await fn(this.executor);
        await this.raw.execAsync('COMMIT');
        return result;
      } catch (error) {
        try {
          await this.raw.execAsync('ROLLBACK');
        } catch {
          // Preserve original error if SQLite already rolled back.
        }
        throw error;
      }
    });
  }

  close(): Promise<void> {
    return this.enqueue(async () => {
      if (this.closed) {
        return;
      }
      this.closed = true;
      await this.raw.closeAsync();
    });
  }
}

async function loadExpoSqliteModule(): Promise<ExpoSqliteModuleLike> {
  return import('expo-sqlite');
}

async function loadExpoFileSystemModule() {
  return import('expo-file-system');
}

interface OutpostAuthStoreNoBackupHelpers {
  readonly getAndroidNoBackupBaseDir?: () => Promise<string | null>;
  readonly ensureAndroidNoBackupDirectory?: (uri: string) => Promise<boolean>;
  readonly readAndroidNoBackupText?: (
    uri: string,
  ) => Promise<{ readonly handled: true; readonly value: string | null } | { readonly handled: false }>;
  readonly writeAndroidNoBackupText?: (uri: string, content: string) => Promise<boolean>;
  readonly readAndroidNoBackupBytes?: (
    uri: string,
  ) => Promise<
    { readonly handled: true; readonly value: Uint8Array | null } | { readonly handled: false }
  >;
  readonly writeAndroidNoBackupBytes?: (uri: string, bytes: Uint8Array) => Promise<boolean>;
  readonly androidNoBackupExists?: (
    uri: string,
  ) => Promise<{ readonly handled: true; readonly value: boolean } | { readonly handled: false }>;
  readonly removeAndroidNoBackupPath?: (uri: string) => Promise<boolean>;
  readonly removeAndroidNoBackupIfEmptyDir?: (uri: string) => Promise<boolean>;
  readonly clearAndroidNoBackupDirContents?: (uri: string) => Promise<boolean>;
  readonly getAndroidNoBackupSizeBytes?: (
    uri: string,
  ) => Promise<{ readonly handled: true; readonly value: number } | { readonly handled: false }>;
  readonly listAndroidNoBackupFiles?: (
    uri: string,
  ) => Promise<{ readonly handled: true; readonly value: string[] } | { readonly handled: false }>;
  readonly copyAndroidNoBackupFile?: (srcUri: string, destUri: string) => Promise<boolean>;
  readonly moveAndroidNoBackupFile?: (srcUri: string, destUri: string) => Promise<boolean>;
}

async function loadOutpostAuthStoreModule(): Promise<OutpostAuthStoreNoBackupHelpers> {
  if (typeof require === 'function') {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('../../modules/outpost-auth-store/src') as OutpostAuthStoreNoBackupHelpers;
  }
  return import('../../modules/outpost-auth-store/src');
}

export interface CreateExpoNoBackupRoutingOptions {
  /** Optional explicit Android `noBackupFilesDir` root URI for strict path matching. */
  readonly noBackupBaseDir?: string | null;
}

export function createExpoStorageFilesystem(
  options?: CreateExpoNoBackupRoutingOptions,
): StorageFilesystem {
  const isNoBackup = (targetUri: string): boolean =>
    isAndroidNoBackupPath(targetUri, options?.noBackupBaseDir);

  return {
    async ensureDir(dirPath: string): Promise<void> {
      if (isNoBackup(dirPath)) {
        const { ensureAndroidNoBackupDirectory } = await loadOutpostAuthStoreModule();
        if (typeof ensureAndroidNoBackupDirectory === 'function') {
          if (await ensureAndroidNoBackupDirectory(toNativeNoBackupUri(dirPath))) {
            return;
          }
        }
      }
      const { Directory } = await loadExpoFileSystemModule();
      const dir = new Directory(toFileUri(dirPath));
      if (!dir.exists) {
        dir.create({ intermediates: true, idempotent: true });
      }
    },

    async exists(targetPath: string): Promise<boolean> {
      if (isNoBackup(targetPath)) {
        const { androidNoBackupExists } = await loadOutpostAuthStoreModule();
        if (typeof androidNoBackupExists === 'function') {
          const result = await androidNoBackupExists(toNativeNoBackupUri(targetPath));
          if (result.handled) {
            return result.value;
          }
        }
      }
      const { Directory, File } = await loadExpoFileSystemModule();
      const uri = toFileUri(targetPath);
      return new File(uri).exists || new Directory(uri).exists;
    },

    async remove(targetPath: string): Promise<void> {
      if (isNoBackup(targetPath)) {
        const { removeAndroidNoBackupPath } = await loadOutpostAuthStoreModule();
        if (typeof removeAndroidNoBackupPath === 'function') {
          if (await removeAndroidNoBackupPath(toNativeNoBackupUri(targetPath))) {
            return;
          }
        }
      }
      const { Directory, File } = await loadExpoFileSystemModule();
      const uri = toFileUri(targetPath);
      const file = new File(uri);
      if (file.exists) {
        file.delete();
        return;
      }
      const dir = new Directory(uri);
      if (dir.exists) {
        dir.delete();
      }
    },

    async removeIfEmptyDir(dirPath: string): Promise<void> {
      if (isNoBackup(dirPath)) {
        const { removeAndroidNoBackupIfEmptyDir } = await loadOutpostAuthStoreModule();
        if (typeof removeAndroidNoBackupIfEmptyDir === 'function') {
          if (await removeAndroidNoBackupIfEmptyDir(toNativeNoBackupUri(dirPath))) {
            return;
          }
        }
      }
      const { Directory } = await loadExpoFileSystemModule();
      const dir = new Directory(toFileUri(dirPath));
      if (!dir.exists) {
        return;
      }
      if (dir.list().length === 0) {
        dir.delete();
      }
    },

    async clearDirContents(dirPath: string): Promise<void> {
      if (isNoBackup(dirPath)) {
        const { clearAndroidNoBackupDirContents } = await loadOutpostAuthStoreModule();
        if (typeof clearAndroidNoBackupDirContents === 'function') {
          if (await clearAndroidNoBackupDirContents(toNativeNoBackupUri(dirPath))) {
            return;
          }
        }
      }
      const { Directory } = await loadExpoFileSystemModule();
      const dir = new Directory(toFileUri(dirPath));
      if (!dir.exists) {
        dir.create({ intermediates: true, idempotent: true });
        return;
      }
      for (const entry of dir.list()) {
        if (entry.exists) {
          entry.delete();
        }
      }
    },

    async sizeBytes(targetPath: string): Promise<number> {
      if (isNoBackup(targetPath)) {
        const { getAndroidNoBackupSizeBytes } = await loadOutpostAuthStoreModule();
        if (typeof getAndroidNoBackupSizeBytes === 'function') {
          const result = await getAndroidNoBackupSizeBytes(toNativeNoBackupUri(targetPath));
          if (result.handled) {
            return result.value;
          }
        }
      }
      const { Directory, File } = await loadExpoFileSystemModule();
      const uri = toFileUri(targetPath);
      const file = new File(uri);
      if (file.exists) {
        return file.size ?? 0;
      }
      const dir = new Directory(uri);
      if (!dir.exists) {
        return 0;
      }
      const walk = (current: InstanceType<typeof Directory>): number => {
        let total = 0;
        for (const entry of current.list()) {
          if (entry instanceof Directory) {
            total += walk(entry);
          } else {
            total += entry.size ?? 0;
          }
        }
        return total;
      };
      return walk(dir);
    },

    async listFiles(dirPath: string): Promise<string[]> {
      if (isNoBackup(dirPath)) {
        const { listAndroidNoBackupFiles } = await loadOutpostAuthStoreModule();
        if (typeof listAndroidNoBackupFiles === 'function') {
          const result = await listAndroidNoBackupFiles(toNativeNoBackupUri(dirPath));
          if (result.handled) {
            return result.value;
          }
        }
      }
      const { Directory } = await loadExpoFileSystemModule();
      const rootDir = new Directory(toFileUri(dirPath));
      if (!rootDir.exists) {
        return [];
      }
      const out: string[] = [];
      const walk = (current: InstanceType<typeof Directory>, prefix: string): void => {
        for (const entry of current.list()) {
          const entryName =
            typeof (entry as { name?: unknown }).name === 'string' &&
            (entry as { name: string }).name.length > 0
              ? (entry as { name: string }).name
              : entry.uri.replace(/\/+$/u, '').split('/').pop() ?? '';
          if (!entryName) {
            continue;
          }
          const rel = prefix ? `${prefix}/${entryName}` : entryName;
          if (entry instanceof Directory) {
            walk(entry, rel);
          } else {
            out.push(rel);
          }
        }
      };
      walk(rootDir, '');
      return out;
    },

    async copyFile(srcPath: string, destPath: string): Promise<void> {
      if (isNoBackup(srcPath) || isNoBackup(destPath)) {
        const { copyAndroidNoBackupFile } = await loadOutpostAuthStoreModule();
        if (typeof copyAndroidNoBackupFile === 'function') {
          if (
            await copyAndroidNoBackupFile(
              toNativeNoBackupUri(srcPath),
              toNativeNoBackupUri(destPath),
            )
          ) {
            return;
          }
        }
      }

      const { Directory, File } = await loadExpoFileSystemModule();
      const srcUri = toFileUri(srcPath);
      const destUri = toFileUri(destPath);
      const trimmed = destPath.replace(/\/+$/, '');
      const slashIndex = trimmed.lastIndexOf('/');
      if (slashIndex > 0) {
        const parentDir = new Directory(toFileUri(trimmed.slice(0, slashIndex)));
        if (!parentDir.exists) {
          parentDir.create({ intermediates: true, idempotent: true });
        }
      }
      const dest = new File(destUri);
      if (dest.exists) {
        dest.delete();
      }
      new File(srcUri).copy(dest);
    },

    async moveFile(srcPath: string, destPath: string): Promise<void> {
      if (isNoBackup(srcPath) || isNoBackup(destPath)) {
        const { moveAndroidNoBackupFile } = await loadOutpostAuthStoreModule();
        if (typeof moveAndroidNoBackupFile === 'function') {
          if (
            await moveAndroidNoBackupFile(
              toNativeNoBackupUri(srcPath),
              toNativeNoBackupUri(destPath),
            )
          ) {
            return;
          }
        }
      }

      const { Directory, File } = await loadExpoFileSystemModule();
      const srcUri = toFileUri(srcPath);
      const destUri = toFileUri(destPath);
      const trimmed = destPath.replace(/\/+$/, '');
      const slashIndex = trimmed.lastIndexOf('/');
      if (slashIndex > 0) {
        const parentDir = new Directory(toFileUri(trimmed.slice(0, slashIndex)));
        if (!parentDir.exists) {
          parentDir.create({ intermediates: true, idempotent: true });
        }
      }
      const src = new File(srcUri);
      const dest = new File(destUri);
      if (dest.exists) {
        dest.delete();
      }
      try {
        src.move(dest);
      } catch {
        src.copy(dest);
        if (src.exists) {
          src.delete();
        }
      }
    },
  };
}

/**
 * Expo UTF-8 text file store backed by native Android `no_backup` helpers for
 * `noBackupFilesDir` paths and `expo-file-system` elsewhere.
 */
export function createExpoTextFileStore(
  options?: CreateExpoNoBackupRoutingOptions,
): TextFileStore {
  const isNoBackup = (targetPath: string): boolean =>
    isAndroidNoBackupPath(targetPath, options?.noBackupBaseDir);

  return {
    async readText(filePath: string): Promise<string | null> {
      if (isNoBackup(filePath)) {
        const { readAndroidNoBackupText } = await loadOutpostAuthStoreModule();
        if (typeof readAndroidNoBackupText === 'function') {
          const result = await readAndroidNoBackupText(toNativeNoBackupUri(filePath));
          if (result.handled) {
            return result.value;
          }
        }
      }
      const { File } = await loadExpoFileSystemModule();
      const file = new File(toFileUri(filePath));
      if (!file.exists) {
        return null;
      }
      return file.text();
    },

    async writeText(filePath: string, content: string): Promise<void> {
      if (isNoBackup(filePath)) {
        const { writeAndroidNoBackupText } = await loadOutpostAuthStoreModule();
        if (typeof writeAndroidNoBackupText === 'function') {
          if (await writeAndroidNoBackupText(toNativeNoBackupUri(filePath), content)) {
            return;
          }
        }
      }
      const { Directory, File } = await loadExpoFileSystemModule();
      const trimmed = filePath.replace(/\/+$/, '');
      const slashIndex = trimmed.lastIndexOf('/');
      if (slashIndex > 0) {
        const parentDir = new Directory(toFileUri(trimmed.slice(0, slashIndex)));
        if (!parentDir.exists) {
          parentDir.create({ intermediates: true, idempotent: true });
        }
      }
      const file = new File(toFileUri(filePath));
      file.write(content);
    },

    async deleteFile(filePath: string): Promise<void> {
      if (isNoBackup(filePath)) {
        const { removeAndroidNoBackupPath } = await loadOutpostAuthStoreModule();
        if (typeof removeAndroidNoBackupPath === 'function') {
          if (await removeAndroidNoBackupPath(toNativeNoBackupUri(filePath))) {
            return;
          }
        }
      }
      const { File } = await loadExpoFileSystemModule();
      const file = new File(toFileUri(filePath));
      if (file.exists) {
        file.delete();
      }
    },
  };
}

/**
 * Expo binary file store backed by native Android `no_backup` helpers for
 * `noBackupFilesDir` paths and `expo-file-system` elsewhere for durable unsent
 * attachment and inline-image bytes in the backup-excluded persistent tier.
 */
export function createExpoBinaryFileStore(
  options?: CreateExpoNoBackupRoutingOptions,
): BinaryFileStore {
  const isNoBackup = (targetPath: string): boolean =>
    isAndroidNoBackupPath(targetPath, options?.noBackupBaseDir);

  return {
    async readBytes(filePath: string): Promise<Uint8Array | null> {
      if (isNoBackup(filePath)) {
        const { readAndroidNoBackupBytes } = await loadOutpostAuthStoreModule();
        if (typeof readAndroidNoBackupBytes === 'function') {
          const result = await readAndroidNoBackupBytes(toNativeNoBackupUri(filePath));
          if (result.handled) {
            return result.value;
          }
        }
      }
      const { File } = await loadExpoFileSystemModule();
      const file = new File(toFileUri(filePath));
      if (!file.exists) {
        return null;
      }
      return file.bytes();
    },

    async writeBytes(filePath: string, bytes: Uint8Array): Promise<void> {
      if (isNoBackup(filePath)) {
        const { writeAndroidNoBackupBytes } = await loadOutpostAuthStoreModule();
        if (typeof writeAndroidNoBackupBytes === 'function') {
          if (await writeAndroidNoBackupBytes(toNativeNoBackupUri(filePath), bytes)) {
            return;
          }
        }
      }
      const { Directory, File } = await loadExpoFileSystemModule();
      const trimmed = filePath.replace(/\/+$/, '');
      const slashIndex = trimmed.lastIndexOf('/');
      if (slashIndex > 0) {
        const parentDir = new Directory(toFileUri(trimmed.slice(0, slashIndex)));
        if (!parentDir.exists) {
          parentDir.create({ intermediates: true, idempotent: true });
        }
      }
      const file = new File(toFileUri(filePath));
      file.write(bytes);
    },

    async deleteFile(filePath: string): Promise<void> {
      if (isNoBackup(filePath)) {
        const { removeAndroidNoBackupPath } = await loadOutpostAuthStoreModule();
        if (typeof removeAndroidNoBackupPath === 'function') {
          if (await removeAndroidNoBackupPath(toNativeNoBackupUri(filePath))) {
            return;
          }
        }
      }
      const { File } = await loadExpoFileSystemModule();
      const file = new File(toFileUri(filePath));
      if (file.exists) {
        file.delete();
      }
    },

    async exists(filePath: string): Promise<boolean> {
      if (isNoBackup(filePath)) {
        const { androidNoBackupExists } = await loadOutpostAuthStoreModule();
        if (typeof androidNoBackupExists === 'function') {
          const result = await androidNoBackupExists(toNativeNoBackupUri(filePath));
          if (result.handled) {
            return result.value;
          }
        }
      }
      const { File } = await loadExpoFileSystemModule();
      return new File(toFileUri(filePath)).exists;
    },
  };
}

export interface ExpoStoragePathsProvider {
  readonly document: { readonly uri: string };
  readonly cache: { readonly uri: string };
  readonly appleSharedContainers?: Readonly<Record<string, { readonly uri: string } | undefined>>;
}

function detectRuntimePlatform(): string {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const rn = require('react-native') as { readonly Platform?: { readonly OS?: string } };
    if (typeof rn.Platform?.OS === 'string') {
      return rn.Platform.OS;
    }
  } catch {
    // Pure Node environment without react-native.
  }
  return 'unknown';
}

/**
 * Resolves the default backup-excluded Expo storage roots:
 * - iOS: Documents for durable storage + SQLite, Caches for OS-clearable automatic
 *   cache, and the App Group shared container for extension hand-off, background
 *   transfer staging (`outpost-transfers`), and shared non-auth metadata (`outpost-shared-meta`).
 * - Android: `filesDir` for durable storage + SQLite, `cacheDir` for automatic cache,
 *   and `noBackupFilesDir` (`no_backup`) for durable hand-off, transfer staging,
 *   and shared metadata (never `cacheDir`, per ADR-0036).
 */
export async function getDefaultExpoStorageRoots(options?: {
  readonly appGroup?: string;
  readonly platform?: string;
  readonly pathsProvider?: ExpoStoragePathsProvider;
}): Promise<StorageRootPaths> {
  const paths = options?.pathsProvider ?? (await loadExpoFileSystemModule()).Paths;
  const platform = options?.platform ?? detectRuntimePlatform();

  let handoffBaseDir: string | null = null;
  if (platform === 'android') {
    let nativeNoBackupDir: string | null = null;
    const { getAndroidNoBackupBaseDir } = await loadOutpostAuthStoreModule();
    if (typeof getAndroidNoBackupBaseDir === 'function') {
      nativeNoBackupDir = await getAndroidNoBackupBaseDir().catch(() => null);
    }
    handoffBaseDir = nativeNoBackupDir ?? resolveAndroidNoBackupBaseDir(paths.document.uri);
  } else {
    const sharedContainers = paths.appleSharedContainers ?? {};
    const handoffContainer = options?.appGroup ? sharedContainers[options.appGroup] : undefined;
    handoffBaseDir = handoffContainer?.uri ?? null;
  }

  return {
    persistentBaseDir: paths.document.uri,
    cacheBaseDir: paths.cache.uri,
    handoffBaseDir,
    sharedTransferStagingDir: handoffBaseDir
      ? joinStoragePath(handoffBaseDir, SHARED_TRANSFER_STAGING_NAMESPACE)
      : null,
    sharedMetadataDir: handoffBaseDir
      ? joinStoragePath(handoffBaseDir, SHARED_METADATA_NAMESPACE)
      : null,
    intakeDir:
      platform === 'android' && handoffBaseDir
        ? joinStoragePath(handoffBaseDir, INTAKE_ROOT_NAMESPACE)
        : joinStoragePath(paths.document.uri, INTAKE_ROOT_NAMESPACE),
  };
}

function isDatabaseNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const code = 'code' in error ? String((error as { code?: unknown }).code ?? '') : '';
  const message = 'message' in error ? String((error as { message?: unknown }).message ?? '') : '';
  return (
    code === 'ENOENT' ||
    /not[\s_-]*found|does not exist|no such file/i.test(`${code} ${message}`)
  );
}

/**
 * Expo SQLite driver for iOS and Android devices backed by `expo-sqlite`
 * and `expo-file-system`.
 */
export function createExpoSqliteDriver(
  options: CreateExpoSqliteDriverOptions = {},
): SqliteDatabaseDriver {
  const filesystem = options.filesystem ?? createExpoStorageFilesystem();

  const getSqlite = async (): Promise<ExpoSqliteModuleLike> => {
    return options.sqliteModule ?? loadExpoSqliteModule();
  };

  return {
    async open(filePath: string): Promise<SqliteDatabase> {
      const { dirForFs, dirForSqlite, name } = splitDatabasePath(filePath);
      await filesystem.ensureDir(dirForFs);
      const sqlite = await getSqlite();
      // Open a dedicated connection (`useNewConnection: true`) so PRAGMA
      // synchronous=FULL, foreign_keys=ON, busy_timeout, and BEGIN IMMEDIATE
      // transactions stay isolated from any other caller in the process.
      const raw = await sqlite.openDatabaseAsync(name, { useNewConnection: true }, dirForSqlite);
      await raw.execAsync('PRAGMA busy_timeout = 5000');
      return new ExpoSqliteDatabaseAdapter(filePath, raw);
    },

    async deleteFile(filePath: string): Promise<void> {
      const { dirForSqlite, name } = splitDatabasePath(filePath);
      const sqlite = await getSqlite();
      try {
        await sqlite.deleteDatabaseAsync(name, dirForSqlite);
      } catch (error) {
        // Only ignore "not found" errors. If the database is still open or
        // deletion failed for another reason, propagate immediately and never
        // unlink -wal/-shm sidecars out from under a live connection.
        if (!isDatabaseNotFoundError(error)) {
          throw error;
        }
      }
      const sidecars = SQLITE_SIDECAR_SUFFIXES.map((suffix) => `${filePath}${suffix}`);
      await Promise.all(sidecars.map((sidecar) => filesystem.remove(sidecar)));
    },

    async fileSizeBytes(filePath: string): Promise<number> {
      const candidates = [
        filePath,
        ...SQLITE_SIDECAR_SUFFIXES.map((suffix) => `${filePath}${suffix}`),
      ];
      const sizes = await Promise.all(
        candidates.map((candidate) => filesystem.sizeBytes(candidate)),
      );
      return sizes.reduce((sum, bytes) => sum + bytes, 0);
    },
  };
}
