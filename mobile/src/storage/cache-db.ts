import type { QueryKey } from '@tanstack/react-query';

import type { SqliteDatabase, SqliteDatabaseDriver } from './types';

export const CACHE_SCHEMA_VERSION = 1;

const REQUIRED_CACHE_TABLES = ['query_snapshots', 'sync_cursor', 'cache_values'] as const;

const CACHE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS query_snapshots (
  query_hash TEXT PRIMARY KEY,
  query_key_json TEXT NOT NULL,
  data_json TEXT NOT NULL,
  data_updated_at INTEGER NOT NULL,
  etag TEXT,
  latest_seq TEXT,
  persisted_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_query_snapshots_updated_at
  ON query_snapshots (data_updated_at DESC);

CREATE TABLE IF NOT EXISTS sync_cursor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_seq TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cache_values (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export interface QuerySnapshotRecord {
  readonly queryHash: string;
  readonly queryKey: QueryKey;
  readonly data: unknown;
  readonly dataUpdatedAt: number;
  readonly etag: string | null;
  readonly latestSeq: string | null;
  readonly persistedAt: string;
}

export interface SyncCursorRecord {
  readonly lastSeq: string;
  readonly updatedAt: string;
}

export interface OpenCacheDatabaseOptions {
  readonly dbPath: string;
  readonly driver: SqliteDatabaseDriver;
  /** Override schema version in tests to verify cache-only rebuild behavior. */
  readonly schemaVersion?: number;
  readonly now?: () => string;
}

export interface OpenCacheDatabaseResult {
  readonly store: CacheStore;
  readonly rebuilt: boolean;
  readonly previousSchemaVersion: number | null;
}

export interface CacheStore {
  readonly dbPath: string;
  readonly schemaVersion: number;
  saveQuerySnapshot(snapshot: QuerySnapshotRecord): Promise<void>;
  saveQuerySnapshots(snapshots: readonly QuerySnapshotRecord[]): Promise<void>;
  getQuerySnapshot(queryHash: string): Promise<QuerySnapshotRecord | null>;
  listQuerySnapshots(): Promise<QuerySnapshotRecord[]>;
  deleteQuerySnapshot(queryHash: string): Promise<void>;
  clearQuerySnapshots(): Promise<void>;
  getSyncCursor(): Promise<SyncCursorRecord | null>;
  setSyncCursor(lastSeq: string | bigint, updatedAt?: string): Promise<void>;
  clearSyncCursor(): Promise<void>;
  getValue<T = unknown>(key: string): Promise<T | null>;
  setValue<T = unknown>(key: string, value: T, updatedAt?: string): Promise<void>;
  deleteValue(key: string): Promise<void>;
  /** Deletes and recreates ONLY the cache DB file (preserving durable DB untouched). */
  rebuild(): Promise<void>;
  close(): Promise<void>;
}

interface RawQuerySnapshotRow {
  readonly query_hash: string;
  readonly query_key_json: string;
  readonly data_json: string;
  readonly data_updated_at: number;
  readonly etag: string | null;
  readonly latest_seq: string | null;
  readonly persisted_at: string;
  readonly [key: string]: unknown;
}

interface RawSyncCursorRow {
  readonly last_seq: string;
  readonly updated_at: string;
  readonly [key: string]: unknown;
}

interface RawCacheValueRow {
  readonly value_json: string;
  readonly [key: string]: unknown;
}

function validateSchemaVersion(version: number): number {
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`Cache schema version must be a positive integer (got ${version})`);
  }
  return version;
}

function normalizeSeqString(seq: string | bigint): string {
  if (typeof seq === 'bigint') {
    if (seq < 0n) {
      throw new Error(`Sync cursor sequence must be non-negative (got ${seq.toString()})`);
    }
    return seq.toString();
  }
  const trimmed = seq.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Sync cursor sequence must be a non-negative integer string (got ${seq})`);
  }
  return trimmed;
}

async function configureCachePragmas(db: SqliteDatabase): Promise<void> {
  await db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
}

async function readUserVersion(db: SqliteDatabase): Promise<number> {
  const row = await db.getFirst<{ user_version?: number }>('PRAGMA user_version');
  return typeof row?.user_version === 'number' ? row.user_version : 0;
}

async function listUserTables(db: SqliteDatabase): Promise<string[]> {
  const rows = await db.getAll<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
  );
  return rows.map((row) => row.name);
}

async function initializeFreshCacheSchema(
  db: SqliteDatabase,
  schemaVersion: number,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.exec(CACHE_SCHEMA_SQL);
    await tx.exec(`PRAGMA user_version = ${schemaVersion}`);
  });
}

function isSqliteCorruptionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as { code?: unknown; errcode?: unknown; message?: unknown };
  const code = String(err.code ?? '');
  const errcode = typeof err.errcode === 'number' ? err.errcode : null;
  const message = String(err.message ?? '');
  // SQLITE_CORRUPT (11) or SQLITE_NOTADB (26) (including extended codes masking to 11/26).
  if (errcode !== null && ((errcode & 0xff) === 11 || (errcode & 0xff) === 26)) {
    return true;
  }
  return (
    /SQLITE_CORRUPT|SQLITE_NOTADB/i.test(code) ||
    /file is not a database|database disk image is malformed|malformed|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(
      message,
    )
  );
}

async function openAndInitializeCacheHandle(
  dbPath: string,
  driver: SqliteDatabaseDriver,
  schemaVersion: number,
): Promise<{
  readonly db: SqliteDatabase;
  readonly rebuilt: boolean;
  readonly previousSchemaVersion: number | null;
}> {
  let db: SqliteDatabase | null = null;
  let previousSchemaVersion: number | null = null;
  let needsRebuild = false;

  try {
    db = await driver.open(dbPath);
    await configureCachePragmas(db);
    const currentVersion = await readUserVersion(db);
    const tables = await listUserTables(db);

    if (currentVersion === 0) {
      if (tables.length === 0) {
        await initializeFreshCacheSchema(db, schemaVersion);
        return { db, rebuilt: false, previousSchemaVersion: null };
      }
      // Unversioned pre-existing tables cannot be trusted; rebuild cleanly.
      previousSchemaVersion = 0;
      needsRebuild = true;
    } else if (currentVersion !== schemaVersion) {
      previousSchemaVersion = currentVersion;
      needsRebuild = true;
    } else {
      const tableSet = new Set(tables);
      const hasAllRequired = REQUIRED_CACHE_TABLES.every((table) => tableSet.has(table));
      if (!hasAllRequired) {
        previousSchemaVersion = currentVersion;
        needsRebuild = true;
      } else {
        return { db, rebuilt: false, previousSchemaVersion: null };
      }
    }
  } catch (error) {
    if (!isSqliteCorruptionError(error)) {
      if (db) {
        await db.close().catch(() => undefined);
      }
      throw error;
    }
    needsRebuild = true;
  }

  if (db) {
    try {
      await db.close();
    } catch {
      // Ignore close errors on corrupt handles before deleting the cache file.
    }
  }

  if (!needsRebuild) {
    throw new Error('Unreachable cache initialization state');
  }

  // ADR-0036: Delete ONLY the cache DB file (and its WAL/SHM sidecars), never migrating it.
  await driver.deleteFile(dbPath);
  const freshDb = await driver.open(dbPath);
  try {
    await configureCachePragmas(freshDb);
    await initializeFreshCacheSchema(freshDb, schemaVersion);
    return { db: freshDb, rebuilt: true, previousSchemaVersion };
  } catch (error) {
    await freshDb.close().catch(() => undefined);
    throw error;
  }
}

function decodeSnapshotRow(row: RawQuerySnapshotRow): QuerySnapshotRecord | null {
  try {
    const queryKey = JSON.parse(row.query_key_json) as QueryKey;
    const data = JSON.parse(row.data_json) as unknown;
    return {
      queryHash: row.query_hash,
      queryKey,
      data,
      dataUpdatedAt: Number(row.data_updated_at),
      etag: row.etag ?? null,
      latestSeq: row.latest_seq ?? null,
      persistedAt: row.persisted_at,
    };
  } catch {
    return null;
  }
}

class SqliteCacheStore implements CacheStore {
  readonly dbPath: string;
  readonly schemaVersion: number;
  private readonly driver: SqliteDatabaseDriver;
  private readonly now: () => string;
  private db: SqliteDatabase | null;
  private lifecycleTail: Promise<void> = Promise.resolve();

  constructor(
    dbPath: string,
    schemaVersion: number,
    driver: SqliteDatabaseDriver,
    db: SqliteDatabase,
    now: () => string,
  ) {
    this.dbPath = dbPath;
    this.schemaVersion = schemaVersion;
    this.driver = driver;
    this.db = db;
    this.now = now;
  }

  private runSerialized<T>(fn: (db: SqliteDatabase) => Promise<T>): Promise<T> {
    const run = this.lifecycleTail.then(async () => {
      if (!this.db) {
        throw new Error(`Cache database is closed: ${this.dbPath}`);
      }
      return fn(this.db);
    });
    this.lifecycleTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  saveQuerySnapshot(snapshot: QuerySnapshotRecord): Promise<void> {
    return this.saveQuerySnapshots([snapshot]);
  }

  saveQuerySnapshots(snapshots: readonly QuerySnapshotRecord[]): Promise<void> {
    if (snapshots.length === 0) {
      return Promise.resolve();
    }
    return this.runSerialized(async (db) => {
      await db.transaction(async (tx) => {
        for (const snapshot of snapshots) {
          const queryKeyJson = JSON.stringify(snapshot.queryKey);
          const dataJson = JSON.stringify(snapshot.data);
          if (dataJson === undefined) {
            continue;
          }
          await tx.run(
            `INSERT INTO query_snapshots (
              query_hash,
              query_key_json,
              data_json,
              data_updated_at,
              etag,
              latest_seq,
              persisted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(query_hash) DO UPDATE SET
              query_key_json = excluded.query_key_json,
              data_json = excluded.data_json,
              data_updated_at = excluded.data_updated_at,
              etag = excluded.etag,
              latest_seq = excluded.latest_seq,
              persisted_at = excluded.persisted_at`,
            [
              snapshot.queryHash,
              queryKeyJson,
              dataJson,
              snapshot.dataUpdatedAt,
              snapshot.etag,
              snapshot.latestSeq,
              snapshot.persistedAt,
            ],
          );
        }
      });
    });
  }

  getQuerySnapshot(queryHash: string): Promise<QuerySnapshotRecord | null> {
    return this.runSerialized(async (db) => {
      const row = await db.getFirst<RawQuerySnapshotRow>(
        `SELECT query_hash, query_key_json, data_json, data_updated_at, etag, latest_seq, persisted_at
         FROM query_snapshots
         WHERE query_hash = ?`,
        [queryHash],
      );
      if (!row) {
        return null;
      }
      return decodeSnapshotRow(row);
    });
  }

  listQuerySnapshots(): Promise<QuerySnapshotRecord[]> {
    return this.runSerialized(async (db) => {
      const rows = await db.getAll<RawQuerySnapshotRow>(
        `SELECT query_hash, query_key_json, data_json, data_updated_at, etag, latest_seq, persisted_at
         FROM query_snapshots
         ORDER BY data_updated_at DESC, query_hash ASC`,
      );
      const decoded: QuerySnapshotRecord[] = [];
      for (const row of rows) {
        const parsed = decodeSnapshotRow(row);
        if (parsed) {
          decoded.push(parsed);
        }
      }
      return decoded;
    });
  }

  deleteQuerySnapshot(queryHash: string): Promise<void> {
    return this.runSerialized(async (db) => {
      await db.run('DELETE FROM query_snapshots WHERE query_hash = ?', [queryHash]);
    });
  }

  clearQuerySnapshots(): Promise<void> {
    return this.runSerialized(async (db) => {
      await db.run('DELETE FROM query_snapshots');
    });
  }

  getSyncCursor(): Promise<SyncCursorRecord | null> {
    return this.runSerialized(async (db) => {
      const row = await db.getFirst<RawSyncCursorRow>(
        'SELECT last_seq, updated_at FROM sync_cursor WHERE id = 1',
      );
      if (!row) {
        return null;
      }
      return {
        lastSeq: row.last_seq,
        updatedAt: row.updated_at,
      };
    });
  }

  setSyncCursor(lastSeq: string | bigint, updatedAt?: string): Promise<void> {
    const normalized = normalizeSeqString(lastSeq);
    const timestamp = updatedAt ?? this.now();
    return this.runSerialized(async (db) => {
      await db.run(
        `INSERT INTO sync_cursor (id, last_seq, updated_at)
         VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           last_seq = excluded.last_seq,
           updated_at = excluded.updated_at`,
        [normalized, timestamp],
      );
    });
  }

  clearSyncCursor(): Promise<void> {
    return this.runSerialized(async (db) => {
      await db.run('DELETE FROM sync_cursor WHERE id = 1');
    });
  }

  getValue<T = unknown>(key: string): Promise<T | null> {
    return this.runSerialized(async (db) => {
      const row = await db.getFirst<RawCacheValueRow>(
        'SELECT value_json FROM cache_values WHERE key = ?',
        [key],
      );
      if (!row) {
        return null;
      }
      try {
        return JSON.parse(row.value_json) as T;
      } catch {
        return null;
      }
    });
  }

  setValue<T = unknown>(key: string, value: T, updatedAt?: string): Promise<void> {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      throw new Error(`Cache value for key "${key}" is not JSON-serializable`);
    }
    const timestamp = updatedAt ?? this.now();
    return this.runSerialized(async (db) => {
      await db.run(
        `INSERT INTO cache_values (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
        [key, serialized, timestamp],
      );
    });
  }

  deleteValue(key: string): Promise<void> {
    return this.runSerialized(async (db) => {
      await db.run('DELETE FROM cache_values WHERE key = ?', [key]);
    });
  }

  rebuild(): Promise<void> {
    const run = this.lifecycleTail.then(async () => {
      if (this.db) {
        const previous = this.db;
        // Close before clearing `this.db` or deleting files so a failed close
        // never wedges the store or unlinks WAL files under a live handle.
        await previous.close();
        this.db = null;
      }
      await this.driver.deleteFile(this.dbPath);
      const fresh = await this.driver.open(this.dbPath);
      try {
        await configureCachePragmas(fresh);
        await initializeFreshCacheSchema(fresh, this.schemaVersion);
        this.db = fresh;
      } catch (error) {
        await fresh.close().catch(() => undefined);
        throw error;
      }
    });
    this.lifecycleTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  close(): Promise<void> {
    const run = this.lifecycleTail.then(async () => {
      if (!this.db) {
        return;
      }
      const current = this.db;
      this.db = null;
      await current.close();
    });
    this.lifecycleTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

/**
 * Opens the disposable per-Instance/User cache SQLite database.
 * If the cache schema version changed (or the file is corrupt), deletes and
 * rebuilds ONLY the cache database without touching the durable database.
 */
export async function openCacheDatabase(
  options: OpenCacheDatabaseOptions,
): Promise<OpenCacheDatabaseResult> {
  const schemaVersion = validateSchemaVersion(options.schemaVersion ?? CACHE_SCHEMA_VERSION);
  const now = options.now ?? (() => new Date().toISOString());

  const { db, rebuilt, previousSchemaVersion } = await openAndInitializeCacheHandle(
    options.dbPath,
    options.driver,
    schemaVersion,
  );

  const store = new SqliteCacheStore(options.dbPath, schemaVersion, options.driver, db, now);
  return { store, rebuilt, previousSchemaVersion };
}
