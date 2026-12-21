import { sha256Hex } from '../core/sha256';
import type { CacheStore } from './cache-db';
import { joinStoragePath } from './paths';
import type { BinaryFileStore, SqliteTransaction, StorageFilesystem } from './types';

/** Default bounded ceiling for the shared automatic file cache tier (2 GiB, ADR-0036). */
export const DEFAULT_AUTOMATIC_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024;

export interface AutomaticCacheEntry {
  readonly cacheKey: string;
  readonly contentEtag: string;
  readonly category: string;
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly mimeType: string | null;
  readonly sizeBytes: number;
  readonly lastAccessedMs: number;
  readonly accessSeq: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PutAutomaticCacheFileInput {
  readonly cacheKey: string;
  readonly bytes: Uint8Array;
  readonly contentEtag?: string | null;
  readonly category?: string;
  /**
   * Optional relative path under `automaticCacheDir` (e.g. `auth-images/abc.jpg`).
   * Derived deterministically from `category` + `sha256(cacheKey)` when omitted.
   */
  readonly relativePath?: string;
  readonly mimeType?: string | null;
  readonly extension?: string;
}

export interface PutAutomaticCacheFileResult {
  readonly entry: AutomaticCacheEntry;
  readonly evictedKeys: readonly string[];
}

export interface RegisterAutomaticCacheFileInput {
  readonly cacheKey: string;
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly contentEtag?: string | null;
  readonly category?: string;
  readonly mimeType?: string | null;
}

export interface GetAutomaticCacheFileOptions {
  /** When set, returns `null` if the cached entry's `contentEtag` does not match. */
  readonly expectedContentEtag?: string | null;
  /** Updates LRU recency when `true` (default `true`). */
  readonly touch?: boolean;
}

export interface FetchOrRevalidateCacheFileInput {
  readonly cacheKey: string;
  readonly url: string;
  readonly category?: string;
  readonly relativePath?: string;
  readonly extension?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  /**
   * When set and equal to the cached entry's `contentEtag` (and the backing file
   * exists on disk), returns a local `hit` immediately without a network call.
   */
  readonly expectedContentEtag?: string | null;
}

export type FetchOrRevalidateCacheFileResult =
  | {
      readonly status: 'hit' | 'revalidated' | 'downloaded';
      readonly entry: AutomaticCacheEntry;
      readonly httpStatus?: number;
      readonly evictedKeys: readonly string[];
    }
  | {
      readonly status: 'not_found' | 'error';
      readonly httpStatus: number;
    };

export interface AutomaticCacheReconcileResult {
  readonly removedOrphanFiles: number;
  readonly prunedMissingRows: number;
  readonly evictedKeys: readonly string[];
}

export interface AutomaticCacheUsage {
  readonly totalBytes: number;
  readonly entryCount: number;
  readonly maxBytes: number;
}

export interface CreateAutomaticFileCacheOptions {
  readonly cacheStore: CacheStore;
  readonly automaticCacheDir: string;
  readonly filesystem: StorageFilesystem;
  readonly binaryFiles: BinaryFileStore;
  /** Maximum total cached file bytes before oldest-accessed eviction (default 2 GiB). */
  readonly maxBytes?: number;
  readonly nowMs?: () => number;
  readonly nowIso?: () => string;
  /** Optional observer notified whenever entries are evicted or cleared so in-memory URI caches stay fresh. */
  readonly onEvict?: (evictedKeys: readonly string[]) => void;
}

export interface AutomaticFileCache {
  readonly automaticCacheDir: string;
  readonly maxBytes: number;
  put(input: PutAutomaticCacheFileInput): Promise<PutAutomaticCacheFileResult>;
  registerExistingFile(
    input: RegisterAutomaticCacheFileInput,
  ): Promise<PutAutomaticCacheFileResult>;
  get(cacheKey: string, options?: GetAutomaticCacheFileOptions): Promise<AutomaticCacheEntry | null>;
  getByContentEtag(
    contentEtag: string,
    options?: { readonly category?: string; readonly touch?: boolean },
  ): Promise<AutomaticCacheEntry | null>;
  readBytes(cacheKey: string, options?: GetAutomaticCacheFileOptions): Promise<Uint8Array | null>;
  fetchOrRevalidate(
    input: FetchOrRevalidateCacheFileInput,
  ): Promise<FetchOrRevalidateCacheFileResult>;
  remove(cacheKey: string): Promise<boolean>;
  removeByPrefix(cacheKeyPrefix: string): Promise<number>;
  removeByCategory(category: string): Promise<number>;
  reconcile(): Promise<AutomaticCacheReconcileResult>;
  getUsage(): Promise<AutomaticCacheUsage>;
  clear(): Promise<void>;
}

interface RawAutomaticCacheRow {
  readonly cache_key: string;
  readonly content_etag: string;
  readonly category: string;
  readonly relative_path: string;
  readonly mime_type: string | null;
  readonly size_bytes: number;
  readonly last_accessed_ms: number;
  readonly access_seq: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly [key: string]: unknown;
}

function normalizeMaxBytes(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_AUTOMATIC_CACHE_MAX_BYTES;
  }
  return Math.max(1, Math.floor(raw));
}

function normalizeCategory(raw: string | undefined): string {
  const cleaned = (raw ?? 'general')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  return cleaned || 'general';
}

function normalizeExtension(raw: string | undefined): string {
  if (!raw) {
    return '';
  }
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]+/gu, '');
  if (!cleaned) {
    return '';
  }
  return cleaned.startsWith('.') ? cleaned : `.${cleaned}`;
}

export function normalizeAutomaticCacheRelativePath(rawRelativePath: string): string {
  const normalized = rawRelativePath.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
  if (!normalized) {
    throw new Error('Automatic cache relativePath must not be empty');
  }
  const segments = normalized.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw new Error(`Invalid automatic cache relativePath: ${rawRelativePath}`);
    }
  }
  return segments.join('/');
}

function deriveRelativePath(
  cacheKey: string,
  category: string,
  extension?: string,
): string {
  const ext = normalizeExtension(extension);
  return `${category}/${sha256Hex(cacheKey).slice(0, 32)}${ext}`;
}

function rowToEntry(
  row: RawAutomaticCacheRow,
  automaticCacheDir: string,
): AutomaticCacheEntry {
  return {
    cacheKey: row.cache_key,
    contentEtag: row.content_etag,
    category: row.category,
    relativePath: row.relative_path,
    absolutePath: joinStoragePath(automaticCacheDir, row.relative_path),
    mimeType: row.mime_type ?? null,
    sizeBytes: Number(row.size_bytes),
    lastAccessedMs: Number(row.last_accessed_ms),
    accessSeq: Number(row.access_seq),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function nextAccessSeqTx(tx: SqliteTransaction): Promise<number> {
  const row = await tx.getFirst<{ next_seq: number }>(
    'SELECT COALESCE(MAX(access_seq), 0) + 1 AS next_seq FROM automatic_cache_entries',
  );
  return Number(row?.next_seq ?? 1);
}

async function evictToBudgetTx(
  tx: SqliteTransaction,
  maxBytes: number,
  protectedCacheKey?: string,
): Promise<{
  readonly evictedKeys: string[];
  readonly evictedRelativePaths: string[];
}> {
  const totalRow = await tx.getFirst<{ total: number }>(
    'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM automatic_cache_entries',
  );
  let totalBytes = Number(totalRow?.total ?? 0);
  if (totalBytes <= maxBytes) {
    return { evictedKeys: [], evictedRelativePaths: [] };
  }

  const candidates = await tx.getAll<{
    cache_key: string;
    relative_path: string;
    size_bytes: number;
  }>(
    `SELECT cache_key, relative_path, size_bytes
     FROM automatic_cache_entries
     ORDER BY last_accessed_ms ASC, access_seq ASC, cache_key ASC`,
  );

  const evictedKeys: string[] = [];
  const evictedRelativePaths: string[] = [];

  for (const candidate of candidates) {
    if (totalBytes <= maxBytes) {
      break;
    }
    if (protectedCacheKey && candidate.cache_key === protectedCacheKey) {
      continue;
    }
    await tx.run('DELETE FROM automatic_cache_entries WHERE cache_key = ?', [
      candidate.cache_key,
    ]);
    totalBytes = Math.max(0, totalBytes - Number(candidate.size_bytes));
    evictedKeys.push(candidate.cache_key);
    evictedRelativePaths.push(candidate.relative_path);
  }

  return { evictedKeys, evictedRelativePaths };
}

/**
 * Bounded `2 GiB` LRU automatic file cache manager backed by `cache.db`'s
 * `automatic_cache_entries` table and `<automaticCacheDir>` on disk.
 *
 * Shared by Drive thumbnails/previews/opened files, `AuthorizedImage`, and
 * `scoped-cache-file` callers so every automatic asset lives under one bounded,
 * orphan-free cap with `If-None-Match` `304` revalidation.
 */
export function createAutomaticFileCache(
  options: CreateAutomaticFileCacheOptions,
): AutomaticFileCache {
  const { cacheStore, automaticCacheDir, filesystem, binaryFiles, onEvict } = options;
  const maxBytes = normalizeMaxBytes(options.maxBytes);
  const nowMs = options.nowMs ?? (() => Date.now());
  const nowIso = options.nowIso ?? (() => new Date(nowMs()).toISOString());

  // Serialize disk+SQLite mutations (`put`, `registerExistingFile`, `remove*`,
  // `reconcile`, `clear`) so `reconcile()` can never race with a concurrent `put()`.
  let opTail: Promise<void> = Promise.resolve();
  function runSerialized<T>(task: () => Promise<T>): Promise<T> {
    const next = opTail.then(task, task);
    opTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function notifyEvicted(evictedKeys: readonly string[]): void {
    if (!onEvict || evictedKeys.length === 0) {
      return;
    }
    try {
      onEvict(evictedKeys);
    } catch {
      // Never fail a cache write/reconcile due to an observer error.
    }
  }

  async function deleteRelativePathsBestEffort(relativePaths: readonly string[]): Promise<void> {
    if (relativePaths.length === 0) {
      return;
    }
    await Promise.all(
      relativePaths.map((rel) =>
        binaryFiles
          .deleteFile(joinStoragePath(automaticCacheDir, rel))
          .catch(() => filesystem.remove(joinStoragePath(automaticCacheDir, rel)).catch(() => undefined)),
      ),
    );
  }

  async function upsertEntryAndEnforceCap(params: {
    readonly cacheKey: string;
    readonly contentEtag: string;
    readonly category: string;
    readonly relativePath: string;
    readonly mimeType: string | null;
    readonly sizeBytes: number;
  }): Promise<PutAutomaticCacheFileResult> {
    const accessedMs = Math.floor(nowMs());
    const timestamp = nowIso();

    const txResult = await cacheStore.withTransaction(async (tx) => {
      const existing = await tx.getFirst<{ relative_path: string; created_at: string }>(
        'SELECT relative_path, created_at FROM automatic_cache_entries WHERE cache_key = ?',
        [params.cacheKey],
      );

      // If another key previously pointed to the same relative path, drop its stale row.
      await tx.run(
        'DELETE FROM automatic_cache_entries WHERE relative_path = ? AND cache_key <> ?',
        [params.relativePath, params.cacheKey],
      );

      const accessSeq = await nextAccessSeqTx(tx);
      const createdAt = existing?.created_at ?? timestamp;

      await tx.run(
        `INSERT INTO automatic_cache_entries (
          cache_key,
          content_etag,
          category,
          relative_path,
          mime_type,
          size_bytes,
          last_accessed_ms,
          access_seq,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
          content_etag = excluded.content_etag,
          category = excluded.category,
          relative_path = excluded.relative_path,
          mime_type = excluded.mime_type,
          size_bytes = excluded.size_bytes,
          last_accessed_ms = excluded.last_accessed_ms,
          access_seq = excluded.access_seq,
          updated_at = excluded.updated_at`,
        [
          params.cacheKey,
          params.contentEtag,
          params.category,
          params.relativePath,
          params.mimeType,
          Math.max(0, Math.floor(params.sizeBytes)),
          accessedMs,
          accessSeq,
          createdAt,
          timestamp,
        ],
      );

      const { evictedKeys, evictedRelativePaths } = await evictToBudgetTx(
        tx,
        maxBytes,
        params.cacheKey,
      );

      const row = await tx.getFirst<RawAutomaticCacheRow>(
        `SELECT cache_key, content_etag, category, relative_path, mime_type,
                size_bytes, last_accessed_ms, access_seq, created_at, updated_at
         FROM automatic_cache_entries
         WHERE cache_key = ?`,
        [params.cacheKey],
      );
      if (!row) {
        throw new Error(`Failed to read upserted automatic cache entry: ${params.cacheKey}`);
      }

      const stalePaths: string[] = [...evictedRelativePaths];
      if (existing && existing.relative_path !== params.relativePath) {
        stalePaths.push(existing.relative_path);
      }

      return {
        entry: rowToEntry(row, automaticCacheDir),
        evictedKeys,
        stalePaths,
      };
    });

    await deleteRelativePathsBestEffort(txResult.stalePaths);
    notifyEvicted(txResult.evictedKeys);

    return {
      entry: txResult.entry,
      evictedKeys: txResult.evictedKeys,
    };
  }

  async function touchEntry(
    cacheKey: string,
    updatedEtag?: string | null,
  ): Promise<AutomaticCacheEntry | null> {
    const accessedMs = Math.floor(nowMs());
    const timestamp = nowIso();
    return cacheStore.withTransaction(async (tx) => {
      const accessSeq = await nextAccessSeqTx(tx);
      if (updatedEtag !== undefined && updatedEtag !== null && updatedEtag.trim().length > 0) {
        await tx.run(
          `UPDATE automatic_cache_entries
           SET last_accessed_ms = ?, access_seq = ?, updated_at = ?, content_etag = ?
           WHERE cache_key = ?`,
          [accessedMs, accessSeq, timestamp, updatedEtag.trim(), cacheKey],
        );
      } else {
        await tx.run(
          `UPDATE automatic_cache_entries
           SET last_accessed_ms = ?, access_seq = ?, updated_at = ?
           WHERE cache_key = ?`,
          [accessedMs, accessSeq, timestamp, cacheKey],
        );
      }
      const row = await tx.getFirst<RawAutomaticCacheRow>(
        `SELECT cache_key, content_etag, category, relative_path, mime_type,
                size_bytes, last_accessed_ms, access_seq, created_at, updated_at
         FROM automatic_cache_entries
         WHERE cache_key = ?`,
        [cacheKey],
      );
      return row ? rowToEntry(row, automaticCacheDir) : null;
    });
  }

  async function get(
    cacheKey: string,
    getOptions?: GetAutomaticCacheFileOptions,
  ): Promise<AutomaticCacheEntry | null> {
    const trimmedKey = cacheKey.trim();
    if (!trimmedKey) {
      return null;
    }

    const row = await cacheStore.withDatabase((db) =>
      db.getFirst<RawAutomaticCacheRow>(
        `SELECT cache_key, content_etag, category, relative_path, mime_type,
                size_bytes, last_accessed_ms, access_seq, created_at, updated_at
         FROM automatic_cache_entries
         WHERE cache_key = ?`,
        [trimmedKey],
      ),
    );
    if (!row) {
      return null;
    }

    const absolutePath = joinStoragePath(automaticCacheDir, row.relative_path);
    const existsOnDisk = await binaryFiles.exists(absolutePath);
    if (!existsOnDisk) {
      await cacheStore.withDatabase((db) =>
        db.run('DELETE FROM automatic_cache_entries WHERE cache_key = ?', [trimmedKey]),
      );
      return null;
    }

    const expectedEtag = getOptions?.expectedContentEtag?.trim();
    if (expectedEtag && row.content_etag !== expectedEtag) {
      return null;
    }

    if (getOptions?.touch !== false) {
      return touchEntry(trimmedKey);
    }
    return rowToEntry(row, automaticCacheDir);
  }

  function put(input: PutAutomaticCacheFileInput): Promise<PutAutomaticCacheFileResult> {
    return runSerialized(async () => {
      const cacheKey = input.cacheKey.trim();
      if (!cacheKey) {
        throw new Error('Automatic cache put requires a non-empty cacheKey');
      }
      const category = normalizeCategory(input.category);
      const relativePath = input.relativePath
        ? normalizeAutomaticCacheRelativePath(input.relativePath)
        : deriveRelativePath(cacheKey, category, input.extension);
      const absolutePath = joinStoragePath(automaticCacheDir, relativePath);

      await binaryFiles.writeBytes(absolutePath, input.bytes);

      return upsertEntryAndEnforceCap({
        cacheKey,
        contentEtag: (input.contentEtag ?? '').trim(),
        category,
        relativePath,
        mimeType: input.mimeType?.trim() || null,
        sizeBytes: input.bytes.byteLength,
      });
    });
  }

  function registerExistingFile(
    input: RegisterAutomaticCacheFileInput,
  ): Promise<PutAutomaticCacheFileResult> {
    return runSerialized(async () => {
      const cacheKey = input.cacheKey.trim();
      if (!cacheKey) {
        throw new Error('Automatic cache registerExistingFile requires a non-empty cacheKey');
      }
      const category = normalizeCategory(input.category);
      const relativePath = normalizeAutomaticCacheRelativePath(input.relativePath);
      return upsertEntryAndEnforceCap({
        cacheKey,
        contentEtag: (input.contentEtag ?? '').trim(),
        category,
        relativePath,
        mimeType: input.mimeType?.trim() || null,
        sizeBytes: input.sizeBytes,
      });
    });
  }

  async function getByContentEtag(
    contentEtag: string,
    lookupOptions?: { readonly category?: string; readonly touch?: boolean },
  ): Promise<AutomaticCacheEntry | null> {
    const trimmedEtag = contentEtag.trim();
    if (!trimmedEtag) {
      return null;
    }
    const category = lookupOptions?.category ? normalizeCategory(lookupOptions.category) : null;
    const rows = await cacheStore.withDatabase((db) =>
      category
        ? db.getAll<RawAutomaticCacheRow>(
            `SELECT cache_key, content_etag, category, relative_path, mime_type,
                    size_bytes, last_accessed_ms, access_seq, created_at, updated_at
             FROM automatic_cache_entries
             WHERE content_etag = ? AND category = ?
             ORDER BY last_accessed_ms DESC, access_seq DESC`,
            [trimmedEtag, category],
          )
        : db.getAll<RawAutomaticCacheRow>(
            `SELECT cache_key, content_etag, category, relative_path, mime_type,
                    size_bytes, last_accessed_ms, access_seq, created_at, updated_at
             FROM automatic_cache_entries
             WHERE content_etag = ?
             ORDER BY last_accessed_ms DESC, access_seq DESC`,
            [trimmedEtag],
          ),
    );

    for (const row of rows) {
      const absPath = joinStoragePath(automaticCacheDir, row.relative_path);
      if (await binaryFiles.exists(absPath)) {
        if (lookupOptions?.touch !== false) {
          return touchEntry(row.cache_key);
        }
        return rowToEntry(row, automaticCacheDir);
      }
      await cacheStore.withDatabase((db) =>
        db.run('DELETE FROM automatic_cache_entries WHERE cache_key = ?', [row.cache_key]),
      );
    }
    return null;
  }

  async function readBytes(
    cacheKey: string,
    getOptions?: GetAutomaticCacheFileOptions,
  ): Promise<Uint8Array | null> {
    const entry = await get(cacheKey, getOptions);
    if (!entry) {
      return null;
    }
    return binaryFiles.readBytes(entry.absolutePath);
  }

  function remove(cacheKey: string): Promise<boolean> {
    return runSerialized(async () => {
      const trimmedKey = cacheKey.trim();
      if (!trimmedKey) {
        return false;
      }
      const deletedPath = await cacheStore.withTransaction(async (tx) => {
        const row = await tx.getFirst<{ relative_path: string }>(
          'SELECT relative_path FROM automatic_cache_entries WHERE cache_key = ?',
          [trimmedKey],
        );
        if (!row) {
          return null;
        }
        await tx.run('DELETE FROM automatic_cache_entries WHERE cache_key = ?', [trimmedKey]);
        return row.relative_path;
      });
      if (!deletedPath) {
        return false;
      }
      await deleteRelativePathsBestEffort([deletedPath]);
      notifyEvicted([trimmedKey]);
      return true;
    });
  }

  function removeByPrefix(cacheKeyPrefix: string): Promise<number> {
    return runSerialized(async () => {
      const prefix = cacheKeyPrefix.trim();
      if (!prefix) {
        return 0;
      }
      const escaped = prefix.replace(/[\\%_]/gu, '\\$&');
      const removed = await cacheStore.withTransaction(async (tx) => {
        const rows = await tx.getAll<{ cache_key: string; relative_path: string }>(
          "SELECT cache_key, relative_path FROM automatic_cache_entries WHERE cache_key LIKE ? ESCAPE '\\'",
          [`${escaped}%`],
        );
        if (rows.length === 0) {
          return { keys: [] as string[], paths: [] as string[] };
        }
        await tx.run(
          "DELETE FROM automatic_cache_entries WHERE cache_key LIKE ? ESCAPE '\\'",
          [`${escaped}%`],
        );
        return {
          keys: rows.map((r) => r.cache_key),
          paths: rows.map((r) => r.relative_path),
        };
      });
      await deleteRelativePathsBestEffort(removed.paths);
      notifyEvicted(removed.keys);
      return removed.paths.length;
    });
  }

  function removeByCategory(category: string): Promise<number> {
    return runSerialized(async () => {
      const normalized = normalizeCategory(category);
      const removed = await cacheStore.withTransaction(async (tx) => {
        const rows = await tx.getAll<{ cache_key: string; relative_path: string }>(
          'SELECT cache_key, relative_path FROM automatic_cache_entries WHERE category = ?',
          [normalized],
        );
        if (rows.length === 0) {
          return { keys: [] as string[], paths: [] as string[] };
        }
        await tx.run('DELETE FROM automatic_cache_entries WHERE category = ?', [normalized]);
        return {
          keys: rows.map((r) => r.cache_key),
          paths: rows.map((r) => r.relative_path),
        };
      });
      await deleteRelativePathsBestEffort(removed.paths);
      notifyEvicted(removed.keys);
      return removed.paths.length;
    });
  }

  async function fetchOrRevalidate(
    input: FetchOrRevalidateCacheFileInput,
  ): Promise<FetchOrRevalidateCacheFileResult> {
    const cacheKey = input.cacheKey.trim();
    if (!cacheKey) {
      throw new Error('Automatic cache fetchOrRevalidate requires a non-empty cacheKey');
    }

    const existing = await get(cacheKey, { touch: false });
    const expectedEtag = input.expectedContentEtag?.trim();
    if (existing && expectedEtag && existing.contentEtag === expectedEtag) {
      const touched = (await touchEntry(cacheKey)) ?? existing;
      return {
        status: 'hit',
        entry: touched,
        evictedKeys: [],
      };
    }

    const fetchFn = input.fetchImpl ?? globalThis.fetch;
    const headers: Record<string, string> = { ...(input.headers ?? {}) };
    if (existing && existing.contentEtag) {
      headers['If-None-Match'] = existing.contentEtag;
    }

    const response = await fetchFn(input.url, {
      method: 'GET',
      headers,
      signal: input.signal,
    });

    if (response.status === 304 && existing) {
      const refreshedEtag = response.headers.get('etag')?.trim() || undefined;
      const touched = (await touchEntry(cacheKey, refreshedEtag)) ?? existing;
      return {
        status: 'revalidated',
        entry: touched,
        httpStatus: 304,
        evictedKeys: [],
      };
    }

    if (response.status === 404) {
      if (existing) {
        await remove(cacheKey);
      }
      return { status: 'not_found', httpStatus: 404 };
    }

    if (!response.ok) {
      return { status: 'error', httpStatus: response.status };
    }

    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const responseEtag = response.headers.get('etag')?.trim() || expectedEtag || '';
    const mimeType =
      response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() || null;

    const stored = await put({
      cacheKey,
      bytes,
      contentEtag: responseEtag,
      category: input.category,
      relativePath: input.relativePath,
      extension: input.extension,
      mimeType,
    });

    return {
      status: 'downloaded',
      entry: stored.entry,
      httpStatus: response.status,
      evictedKeys: stored.evictedKeys,
    };
  }

  function reconcile(): Promise<AutomaticCacheReconcileResult> {
    return runSerialized(async () => {
      const rows = await cacheStore.withDatabase((db) =>
        db.getAll<{ cache_key: string; relative_path: string }>(
          'SELECT cache_key, relative_path FROM automatic_cache_entries',
        ),
      );

      const missingKeys: string[] = [];
      const trackedPaths = new Set<string>();
      for (const row of rows) {
        const absPath = joinStoragePath(automaticCacheDir, row.relative_path);
        if (await binaryFiles.exists(absPath)) {
          trackedPaths.add(row.relative_path);
        } else {
          missingKeys.push(row.cache_key);
        }
      }

      const { evictedKeys, evictedRelativePaths } = await cacheStore.withTransaction(async (tx) => {
        for (const missingKey of missingKeys) {
          await tx.run('DELETE FROM automatic_cache_entries WHERE cache_key = ?', [missingKey]);
        }
        return evictToBudgetTx(tx, maxBytes);
      });

      for (const evictedRel of evictedRelativePaths) {
        trackedPaths.delete(evictedRel);
      }
      await deleteRelativePathsBestEffort(evictedRelativePaths);
      notifyEvicted([...missingKeys, ...evictedKeys]);

      let removedOrphanFiles = 0;
      if (typeof filesystem.listFiles === 'function') {
        const diskFiles = await filesystem.listFiles(automaticCacheDir);
        const orphans = diskFiles.filter((rel) => !trackedPaths.has(rel));
        if (orphans.length > 0) {
          await deleteRelativePathsBestEffort(orphans);
          removedOrphanFiles = orphans.length;
        }
      }

      return {
        removedOrphanFiles,
        prunedMissingRows: missingKeys.length,
        evictedKeys,
      };
    });
  }

  async function getUsage(): Promise<AutomaticCacheUsage> {
    const row = await cacheStore.withDatabase((db) =>
      db.getFirst<{ total_bytes: number; entry_count: number }>(
        `SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes,
                COUNT(*) AS entry_count
         FROM automatic_cache_entries`,
      ),
    );
    return {
      totalBytes: Number(row?.total_bytes ?? 0),
      entryCount: Number(row?.entry_count ?? 0),
      maxBytes,
    };
  }

  function clear(): Promise<void> {
    return runSerialized(async () => {
      const existingKeys = await cacheStore.withDatabase((db) =>
        db.getAll<{ cache_key: string }>('SELECT cache_key FROM automatic_cache_entries'),
      );
      await cacheStore.withDatabase((db) => db.run('DELETE FROM automatic_cache_entries'));
      await filesystem.clearDirContents(automaticCacheDir);
      notifyEvicted(existingKeys.map((r) => r.cache_key));
    });
  }

  return {
    automaticCacheDir,
    maxBytes,
    put,
    registerExistingFile,
    get,
    getByContentEtag,
    readBytes,
    fetchOrRevalidate,
    remove,
    removeByPrefix,
    removeByCategory,
    reconcile,
    getUsage,
    clear,
  };
}
