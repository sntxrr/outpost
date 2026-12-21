import { randomUUID } from 'node:crypto';
import { copyFile as fsCopyFile, lstat, mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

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

function toNodePath(targetPath: string): string {
  if (targetPath.startsWith('file://')) {
    return fileURLToPath(targetPath);
  }
  return targetPath;
}

function normalizeRow<T extends SqliteRow>(row: unknown): T {
  return Object.assign({}, row) as T;
}

function toNodeParams(params?: readonly SqliteBindValue[]): SQLInputValue[] {
  if (!params || params.length === 0) {
    return [];
  }
  return params as SQLInputValue[];
}

function createRawExecutor(raw: DatabaseSync): SqliteQueryExecutor {
  return {
    async exec(sql: string): Promise<void> {
      raw.exec(sql);
    },
    async run(sql: string, params?: readonly SqliteBindValue[]): Promise<SqliteRunResult> {
      const result = raw.prepare(sql).run(...toNodeParams(params));
      return {
        changes: Number(result.changes),
        lastInsertRowid: result.lastInsertRowid,
      };
    },
    async getFirst<T extends SqliteRow = SqliteRow>(
      sql: string,
      params?: readonly SqliteBindValue[],
    ): Promise<T | null> {
      const row = raw.prepare(sql).get(...toNodeParams(params));
      return row === undefined ? null : normalizeRow<T>(row);
    },
    async getAll<T extends SqliteRow = SqliteRow>(
      sql: string,
      params?: readonly SqliteBindValue[],
    ): Promise<T[]> {
      const rows = raw.prepare(sql).all(...toNodeParams(params));
      return rows.map((row) => normalizeRow<T>(row));
    },
  };
}

class NodeSqliteDatabase implements SqliteDatabase {
  readonly path: string;
  private readonly raw: DatabaseSync;
  private readonly rawExecutor: SqliteQueryExecutor;
  private closed = false;
  private tail: Promise<void> = Promise.resolve();

  constructor(filePath: string, raw: DatabaseSync) {
    this.path = filePath;
    this.raw = raw;
    this.rawExecutor = createRawExecutor(raw);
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
      await this.rawExecutor.exec(sql);
    });
  }

  run(sql: string, params?: readonly SqliteBindValue[]): Promise<SqliteRunResult> {
    return this.enqueue(async () => {
      this.assertOpen();
      return this.rawExecutor.run(sql, params);
    });
  }

  getFirst<T extends SqliteRow = SqliteRow>(
    sql: string,
    params?: readonly SqliteBindValue[],
  ): Promise<T | null> {
    return this.enqueue(async () => {
      this.assertOpen();
      return this.rawExecutor.getFirst<T>(sql, params);
    });
  }

  getAll<T extends SqliteRow = SqliteRow>(
    sql: string,
    params?: readonly SqliteBindValue[],
  ): Promise<T[]> {
    return this.enqueue(async () => {
      this.assertOpen();
      return this.rawExecutor.getAll<T>(sql, params);
    });
  }

  transaction<T>(fn: (tx: SqliteTransaction) => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      this.assertOpen();
      this.raw.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(this.rawExecutor);
        this.raw.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          this.raw.exec('ROLLBACK');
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
      this.raw.close();
    });
  }
}

async function safeFileSize(fsPath: string): Promise<number> {
  try {
    const info = await stat(fsPath);
    return info.isFile() ? info.size : 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return 0;
    }
    throw error;
  }
}

/**
 * Node.js SQLite driver backed by built-in `node:sqlite` (`DatabaseSync`).
 * Used by Node integration tests and Jest unit tests.
 */
export function createNodeSqliteDriver(): SqliteDatabaseDriver {
  return {
    async open(filePath: string): Promise<SqliteDatabase> {
      const fsPath = toNodePath(filePath);
      if (fsPath !== ':memory:') {
        await mkdir(path.dirname(fsPath), { recursive: true });
      }
      const raw = new DatabaseSync(fsPath);
      raw.exec('PRAGMA busy_timeout = 5000');
      return new NodeSqliteDatabase(fsPath, raw);
    },

    async deleteFile(filePath: string): Promise<void> {
      const fsPath = toNodePath(filePath);
      if (fsPath === ':memory:') {
        return;
      }
      const candidates = [fsPath, ...SQLITE_SIDECAR_SUFFIXES.map((suffix) => `${fsPath}${suffix}`)];
      await Promise.all(candidates.map((candidate) => rm(candidate, { force: true })));
    },

    async fileSizeBytes(filePath: string): Promise<number> {
      const fsPath = toNodePath(filePath);
      if (fsPath === ':memory:') {
        return 0;
      }
      const candidates = [fsPath, ...SQLITE_SIDECAR_SUFFIXES.map((suffix) => `${fsPath}${suffix}`)];
      const sizes = await Promise.all(candidates.map((candidate) => safeFileSize(candidate)));
      return sizes.reduce((sum, bytes) => sum + bytes, 0);
    },
  };
}

async function recursiveSizeBytes(fsPath: string): Promise<number> {
  let info;
  try {
    info = await lstat(fsPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return 0;
    }
    throw error;
  }
  if (info.isFile()) {
    return info.size;
  }
  if (!info.isDirectory()) {
    return 0;
  }
  const entries = await readdir(fsPath);
  let total = 0;
  for (const entry of entries) {
    total += await recursiveSizeBytes(path.join(fsPath, entry));
  }
  return total;
}

async function recursiveListFiles(baseDir: string, prefix = ''): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(prefix ? path.join(baseDir, prefix) : baseDir, {
      withFileTypes: true,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return [];
    }
    throw error;
  }
  const files: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await recursiveListFiles(baseDir, rel)));
    } else if (entry.isFile()) {
      files.push(rel);
    }
  }
  return files;
}

export function createNodeStorageFilesystem(): StorageFilesystem {
  return {
    async ensureDir(dirPath: string): Promise<void> {
      await mkdir(toNodePath(dirPath), { recursive: true });
    },

    async exists(targetPath: string): Promise<boolean> {
      try {
        await lstat(toNodePath(targetPath));
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return false;
        }
        throw error;
      }
    },

    async remove(targetPath: string): Promise<void> {
      await rm(toNodePath(targetPath), { recursive: true, force: true });
    },

    async removeIfEmptyDir(dirPath: string): Promise<void> {
      try {
        await rmdir(toNodePath(dirPath));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' || code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOTDIR') {
          return;
        }
        throw error;
      }
    },

    async clearDirContents(dirPath: string): Promise<void> {
      const fsPath = toNodePath(dirPath);
      await mkdir(fsPath, { recursive: true });
      const entries = await readdir(fsPath);
      await Promise.all(
        entries.map((entry) => rm(path.join(fsPath, entry), { recursive: true, force: true })),
      );
    },

    async sizeBytes(targetPath: string): Promise<number> {
      return recursiveSizeBytes(toNodePath(targetPath));
    },

    async listFiles(dirPath: string): Promise<string[]> {
      return recursiveListFiles(toNodePath(dirPath));
    },

    async copyFile(srcPath: string, destPath: string): Promise<void> {
      const src = toNodePath(srcPath);
      const dest = toNodePath(destPath);
      await mkdir(path.dirname(dest), { recursive: true });
      await fsCopyFile(src, dest);
    },

    async moveFile(srcPath: string, destPath: string): Promise<void> {
      const src = toNodePath(srcPath);
      const dest = toNodePath(destPath);
      await mkdir(path.dirname(dest), { recursive: true });
      try {
        await rename(src, dest);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EXDEV') {
          await fsCopyFile(src, dest);
          await rm(src, { force: true });
          return;
        }
        throw error;
      }
    },
  };
}

/**
 * Atomic Node.js UTF-8 text file store (temp file + rename) for integration
 * and Jest tests covering crash-resilient wipe markers and pre-first-paint caches.
 */
export function createNodeTextFileStore(): TextFileStore {
  return {
    async readText(filePath: string): Promise<string | null> {
      try {
        return await readFile(toNodePath(filePath), 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return null;
        }
        throw error;
      }
    },

    async writeText(filePath: string, content: string): Promise<void> {
      const fsPath = toNodePath(filePath);
      const dir = path.dirname(fsPath);
      await mkdir(dir, { recursive: true });
      const tempPath = `${fsPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(tempPath, content, 'utf8');
        await rename(tempPath, fsPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        throw error;
      }
    },

    async deleteFile(filePath: string): Promise<void> {
      await rm(toNodePath(filePath), { force: true });
    },
  };
}

/**
 * Atomic Node.js binary file store (temp file + rename) for durable attachment
 * and inline-image staging in Jest and Node integration tests.
 */
export function createNodeBinaryFileStore(): BinaryFileStore {
  return {
    async readBytes(filePath: string): Promise<Uint8Array | null> {
      try {
        const buffer = await readFile(toNodePath(filePath));
        return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return null;
        }
        throw error;
      }
    },

    async writeBytes(filePath: string, bytes: Uint8Array): Promise<void> {
      const fsPath = toNodePath(filePath);
      const dir = path.dirname(fsPath);
      await mkdir(dir, { recursive: true });
      const tempPath = `${fsPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(tempPath, bytes);
        await rename(tempPath, fsPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        throw error;
      }
    },

    async deleteFile(filePath: string): Promise<void> {
      await rm(toNodePath(filePath), { force: true });
    },

    async exists(filePath: string): Promise<boolean> {
      try {
        const info = await lstat(toNodePath(filePath));
        return info.isFile();
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return false;
        }
        throw error;
      }
    },
  };
}
