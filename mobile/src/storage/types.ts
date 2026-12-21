/**
 * Narrow SQLite & filesystem abstractions shared across Expo/RN (on-device)
 * and Node (`node:sqlite` in integration & unit tests).
 *
 * Kept free of platform-specific imports so every storage module stays portable.
 */

export type SqliteBindValue = null | number | bigint | string | Uint8Array;

export type SqliteRow = Record<string, unknown>;

export interface SqliteRunResult {
  readonly changes: number;
  readonly lastInsertRowid: number | bigint;
}

export interface SqliteQueryExecutor {
  exec(sql: string): Promise<void>;
  run(sql: string, params?: readonly SqliteBindValue[]): Promise<SqliteRunResult>;
  getFirst<T extends SqliteRow = SqliteRow>(
    sql: string,
    params?: readonly SqliteBindValue[],
  ): Promise<T | null>;
  getAll<T extends SqliteRow = SqliteRow>(
    sql: string,
    params?: readonly SqliteBindValue[],
  ): Promise<T[]>;
}

export type SqliteTransaction = SqliteQueryExecutor;

export interface SqliteDatabase extends SqliteQueryExecutor {
  readonly path: string;
  /**
   * Executes `fn` inside an exclusive SQLite transaction, committing when `fn`
   * resolves and rolling back on any thrown error. Callers MUST execute SQL
   * through the passed `tx` handle rather than the outer `SqliteDatabase`.
   */
  transaction<T>(fn: (tx: SqliteTransaction) => Promise<T>): Promise<T>;
  /** Idempotently closes the underlying database connection. */
  close(): Promise<void>;
}

export interface SqliteDatabaseDriver {
  /** Ensures the parent directory exists and opens the SQLite database file. */
  open(filePath: string): Promise<SqliteDatabase>;
  /** Deletes the SQLite file along with any `-wal`, `-shm`, and `-journal` sidecars. */
  deleteFile(filePath: string): Promise<void>;
  /** Returns total bytes occupied by the SQLite file and its WAL/SHM/journal sidecars (0 if missing). */
  fileSizeBytes(filePath: string): Promise<number>;
}

export interface StorageFilesystem {
  ensureDir(dirPath: string): Promise<void>;
  exists(targetPath: string): Promise<boolean>;
  /** Recursively removes a file or directory (no-op if missing). */
  remove(targetPath: string): Promise<void>;
  /** Removes a directory ONLY if it exists and is empty (no-op if missing or non-empty). */
  removeIfEmptyDir(dirPath: string): Promise<void>;
  /** Removes all files and subdirectories inside `dirPath` while keeping `dirPath` intact. */
  clearDirContents(dirPath: string): Promise<void>;
  /** Returns total size in bytes of a file or directory tree (0 if missing). */
  sizeBytes(targetPath: string): Promise<number>;
  /**
   * Lists relative POSIX paths of all regular files recursively under `dirPath`
   * (empty array if `dirPath` is missing). Optional for backwards-compatibility
   * with minimal test doubles; implemented by both Node and Expo adapters.
   */
  listFiles?(dirPath: string): Promise<string[]>;
  /** OS-level file copy without loading bytes into JS memory. */
  copyFile?(srcPath: string, destPath: string): Promise<void>;
  /** OS-level file move (or copy+unlink across volumes) without loading bytes into JS memory. */
  moveFile?(srcPath: string, destPath: string): Promise<void>;
}

/**
 * Small portable UTF-8 file store used for SQLite-free metadata files that must
 * survive or outlive database wipes (such as the durable wipe-in-progress marker
 * and pre-first-paint Appearance preference cache).
 */
export interface TextFileStore {
  readText(filePath: string): Promise<string | null>;
  writeText(filePath: string, content: string): Promise<void>;
  deleteFile(filePath: string): Promise<void>;
}

/**
 * Portable binary file store used by durable attachment / inline-image staging
 * so unsent bytes live in the backup-excluded persistent tier across Expo/RN
 * and Node.js integration tests without importing `node:fs` in mobile bundles.
 */
export interface BinaryFileStore {
  readBytes(filePath: string): Promise<Uint8Array | null>;
  writeBytes(filePath: string, bytes: Uint8Array): Promise<void>;
  deleteFile(filePath: string): Promise<void>;
  exists(filePath: string): Promise<boolean>;
}

export const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;
