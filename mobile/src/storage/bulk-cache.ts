import type { CacheOperationPriority, CacheStore } from './cache-db';
import type { SqliteBindValue, SqliteTransaction } from './types';

/**
 * Indexed on-demand bulk cache helpers (`cache.db` schema v5, ADR-0036 / #1313).
 *
 * Background refresh and quiet inactive-tab prefetch write multi-month / full-tree
 * datasets here instead of inflating `query_snapshots`, so cold launches stay fast
 * and RAM stays flat even on large accounts.
 */

export const DEFAULT_BULK_CACHE_CHUNK_SIZE = 50;

// -----------------------------------------------------------------------------
// Disk-full guard helpers
// -----------------------------------------------------------------------------

const SQLITE_FULL_CODE = 13;
const DISK_FULL_MESSAGE_RE =
  /SQLITE_FULL|SQLiteFullException|database or disk is full|no space left on device|disk quota exceeded|out of space|ENOSPC|EDQUOT/i;
const DISK_FULL_CODES = new Set(['SQLITE_FULL', 'ENOSPC', 'EDQUOT']);

/**
 * Returns `true` when `error` (or any nested `cause`) represents a disk-full
 * or storage-quota failure (`SQLITE_FULL`, `ENOSPC`, `EDQUOT`, iOS
 * `NSFileWriteOutOfSpaceError`, Android `SQLiteFullException`).
 */
export function isDiskFullError(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;
  let depth = 0;

  while (current !== null && current !== undefined && depth < 8) {
    if (visited.has(current)) {
      return false;
    }
    visited.add(current);
    depth += 1;

    if (typeof current === 'string') {
      if (DISK_FULL_MESSAGE_RE.test(current)) {
        return true;
      }
      return false;
    }

    if (typeof current !== 'object') {
      return false;
    }

    const record = current as {
      readonly code?: unknown;
      readonly errcode?: unknown;
      readonly errno?: unknown;
      readonly name?: unknown;
      readonly message?: unknown;
      readonly cause?: unknown;
    };

    if (
      typeof record.errcode === 'number' &&
      Number.isFinite(record.errcode) &&
      (record.errcode & 0xff) === SQLITE_FULL_CODE
    ) {
      return true;
    }

    if (typeof record.code === 'string' && DISK_FULL_CODES.has(record.code.toUpperCase())) {
      return true;
    }
    if (typeof record.code === 'number' && (record.code === 640 || record.code === SQLITE_FULL_CODE)) {
      return true;
    }

    if (typeof record.name === 'string' && DISK_FULL_MESSAGE_RE.test(record.name)) {
      return true;
    }

    if (typeof record.message === 'string' && DISK_FULL_MESSAGE_RE.test(record.message)) {
      return true;
    }

    current = record.cause;
  }

  return false;
}

export interface DiskFullGuardOptions {
  readonly onDiskFull?: (error: unknown) => void;
}

export type DiskFullGuardResult<T> =
  | {
      readonly ok: true;
      readonly diskFull: false;
      readonly skipped?: false;
      readonly value: T;
    }
  | {
      readonly ok: false;
      readonly diskFull: true;
      readonly skipped?: boolean;
      readonly error: unknown;
    };

/**
 * Runs a single cache write operation and converts disk-full errors into a
 * clean non-throwing `{ ok: false, diskFull: true }` outcome so background
 * prefetch stops gracefully without crashing or breaking foreground UX.
 * Non-disk-full errors are rethrown untouched.
 */
export async function runWithDiskFullGuard<T>(
  operation: () => Promise<T>,
  options?: DiskFullGuardOptions,
): Promise<DiskFullGuardResult<T>> {
  try {
    const value = await operation();
    return { ok: true, diskFull: false, value };
  } catch (error) {
    if (isDiskFullError(error)) {
      options?.onDiskFull?.(error);
      return { ok: false, diskFull: true, error };
    }
    throw error;
  }
}

export interface DiskFullGuard {
  /** `true` once any guarded write in this run encountered a disk-full error. */
  isDiskFull(): boolean;
  /** The first disk-full error observed by this guard, or `null`. */
  error(): unknown | null;
  /**
   * Executes `operation()` unless the guard is already tripped, in which case
   * it short-circuits immediately with `{ ok: false, diskFull: true, skipped: true }`.
   */
  run<T>(operation: () => Promise<T>): Promise<DiskFullGuardResult<T>>;
  /** Resets the tripped state for a new prefetch run. */
  reset(): void;
}

/**
 * Creates a stateful disk-full guard shared across a multi-step background
 * prefetch run so the first `SQLITE_FULL` / `ENOSPC` immediately halts all
 * remaining bulk cache writes cleanly.
 */
export function createDiskFullGuard(options?: DiskFullGuardOptions): DiskFullGuard {
  let tripped = false;
  let lastError: unknown = null;

  return {
    isDiskFull: () => tripped,
    error: () => lastError,
    async run<T>(operation: () => Promise<T>): Promise<DiskFullGuardResult<T>> {
      if (tripped) {
        return { ok: false, diskFull: true, skipped: true, error: lastError };
      }
      const result = await runWithDiskFullGuard(operation, {
        onDiskFull: (err) => {
          tripped = true;
          lastError = err;
          options?.onDiskFull?.(err);
        },
      });
      return result;
    },
    reset() {
      tripped = false;
      lastError = null;
    },
  };
}

export interface BulkWriteOptions {
  readonly priority?: CacheOperationPriority;
  readonly diskFullGuard?: DiskFullGuard;
  readonly now?: string;
  readonly chunkSize?: number;
}

export interface BulkWriteResult {
  readonly writtenCount: number;
  readonly stoppedOnDiskFull: boolean;
}

// -----------------------------------------------------------------------------
// Shared internal helpers
// -----------------------------------------------------------------------------

function parseTimestampMs(raw: string | null | undefined): number {
  if (!raw) {
    return 0;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function safeJsonParse<T>(raw: string | null | undefined): T | null {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  const parsed = safeJsonParse<unknown>(raw);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((entry): entry is string => typeof entry === 'string');
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeChunkSize(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_BULK_CACHE_CHUNK_SIZE;
  }
  return Math.max(1, Math.floor(raw));
}

let syncGenerationCounter = 0;

function nextSyncGeneration(cachedAt: string): string {
  syncGenerationCounter += 1;
  return `${cachedAt}#${syncGenerationCounter}`;
}

function normalizeOptionalLimit(raw: number | undefined): number | null {
  if (raw === undefined || !Number.isFinite(raw)) {
    return null;
  }
  return Math.max(1, Math.floor(raw));
}

function normalizeLimit(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.max(1, Math.floor(raw));
}

function normalizeOffset(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return 0;
  }
  return Math.max(0, Math.floor(raw));
}

async function runChunkedBulkWrite<T>(
  cache: CacheStore,
  items: readonly T[],
  options: BulkWriteOptions | undefined,
  writeChunk: (tx: SqliteTransaction, chunk: readonly T[]) => Promise<number>,
): Promise<BulkWriteResult> {
  if (items.length === 0) {
    return {
      writtenCount: 0,
      stoppedOnDiskFull: options?.diskFullGuard?.isDiskFull() ?? false,
    };
  }
  if (options?.diskFullGuard?.isDiskFull()) {
    return { writtenCount: 0, stoppedOnDiskFull: true };
  }

  const chunkSize = normalizeChunkSize(options?.chunkSize);
  const priority: CacheOperationPriority = options?.priority ?? 'background';
  let writtenCount = 0;

  for (let offset = 0; offset < items.length; offset += chunkSize) {
    if (options?.diskFullGuard?.isDiskFull()) {
      return { writtenCount, stoppedOnDiskFull: true };
    }
    const chunk = items.slice(offset, offset + chunkSize);
    const executeChunk = () =>
      cache.withTransaction((tx) => writeChunk(tx, chunk), { priority });

    if (options?.diskFullGuard) {
      const res = await options.diskFullGuard.run(executeChunk);
      if (!res.ok) {
        return { writtenCount, stoppedOnDiskFull: true };
      }
      writtenCount += res.value;
    } else {
      writtenCount += await executeChunk();
    }
  }

  return { writtenCount, stoppedOnDiskFull: false };
}

// -----------------------------------------------------------------------------
// Mail bulk cache (`mail_cached_conversations` & `mail_cached_messages`)
// -----------------------------------------------------------------------------

/**
 * Minimal structural shape of a prepared safe offline Mail HTML document
 * (`PreparedMailHtml` with `load_remote=false` / `securityPolicy.mode === 'blocked'`).
 */
export interface CachedSafeMailHtmlDocument {
  readonly messageId: string;
  readonly html: string;
  readonly remoteImagesLoaded: false;
  readonly securityPolicy: {
    readonly mode: 'blocked';
    readonly [key: string]: unknown;
  };
  readonly [key: string]: unknown;
}

export const REMOTE_IMAGE_PROXY_URL_RE =
  /\/api\/v1\/mail\/(?:remote-image|image-proxy)(?:\?|["'\s)&>]|$)/i;

/**
 * Returns `true` when HTML contains any Outpost signed remote-image proxy URL
 * (`/api/v1/mail/remote-image?...` or legacy `/api/v1/mail/image-proxy?...`),
 * which must NEVER be persisted into `cache.db` (ADR-0034).
 */
export function containsRemoteImageProxyUrl(html: string): boolean {
  return REMOTE_IMAGE_PROXY_URL_RE.test(html);
}

/**
 * Enforces ADR-0034: only strictly blocked (`load_remote=false`) sanitized HTML
 * documents without any signed remote-image proxy URLs may ever be persisted
 * into `cache.db`, preventing signed 24-hour remote-image proxy URLs from being
 * stored on disk.
 */
export function isSafeBlockedMailHtmlDocument(
  doc: unknown,
): doc is CachedSafeMailHtmlDocument {
  if (!doc || typeof doc !== 'object') {
    return false;
  }
  const candidate = doc as Record<string, unknown>;
  if (candidate.remoteImagesLoaded !== false) {
    return false;
  }
  if (typeof candidate.html !== 'string' || typeof candidate.messageId !== 'string') {
    return false;
  }
  if (containsRemoteImageProxyUrl(candidate.html)) {
    return false;
  }
  const policy = candidate.securityPolicy;
  if (!policy || typeof policy !== 'object') {
    return false;
  }
  return (policy as Record<string, unknown>).mode === 'blocked';
}

export interface MailCachedConversationInput {
  readonly threadId: string;
  readonly accountId: string;
  readonly primaryFolderId?: string | null;
  readonly folderIds?: readonly string[];
  /**
   * When `true`, merges `folderIds` / `primaryFolderId` with any folders already
   * recorded for this thread instead of replacing them (used during multi-folder
   * background backfill so threads present in multiple folders retain every link).
   */
  readonly mergeFolderIds?: boolean;
  readonly subject?: string | null;
  readonly latestAt?: string | null;
  readonly latestAtMs?: number;
  readonly isRead?: boolean;
  readonly isFlagged?: boolean;
  readonly summary?: unknown;
  readonly detail?: unknown;
}

export interface MailCachedConversationRecord<TSummary = unknown, TDetail = unknown> {
  readonly threadId: string;
  readonly accountId: string;
  readonly primaryFolderId: string;
  readonly folderIds: readonly string[];
  readonly subject: string;
  readonly latestAt: string;
  readonly latestAtMs: number;
  readonly isRead: boolean;
  readonly isFlagged: boolean;
  readonly summary: TSummary | null;
  readonly detail: TDetail | null;
  readonly cachedAt: string;
}

export interface ListCachedMailConversationsOptions {
  readonly accountId?: string;
  readonly folderId?: string;
  readonly folderIds?: readonly string[];
  readonly excludeFolderIds?: readonly string[];
  readonly isFlagged?: boolean;
  readonly beforeMs?: number;
  readonly limit?: number;
  readonly offset?: number;
}

interface RawMailCachedConversationRow {
  readonly thread_id: string;
  readonly account_id: string;
  readonly primary_folder_id: string;
  readonly folder_ids_json: string;
  readonly subject: string;
  readonly latest_at: string;
  readonly latest_at_ms: number;
  readonly is_read: number;
  readonly is_flagged: number;
  readonly summary_json: string | null;
  readonly detail_json: string | null;
  readonly cached_at: string;
  readonly [key: string]: unknown;
}

function mapMailConversationRow<TSummary, TDetail>(
  row: RawMailCachedConversationRow,
): MailCachedConversationRecord<TSummary, TDetail> {
  return {
    threadId: row.thread_id,
    accountId: row.account_id,
    primaryFolderId: row.primary_folder_id,
    folderIds: parseJsonStringArray(row.folder_ids_json),
    subject: row.subject,
    latestAt: row.latest_at,
    latestAtMs: Number(row.latest_at_ms),
    isRead: row.is_read === 1,
    isFlagged: row.is_flagged === 1,
    summary: safeJsonParse<TSummary>(row.summary_json),
    detail: safeJsonParse<TDetail>(row.detail_json),
    cachedAt: row.cached_at,
  };
}

/**
 * Upserts Mail conversation summaries and/or full conversation details into
 * `mail_cached_conversations`. When `detail` is omitted on an update, any
 * previously cached `detail_json` is preserved; similarly when `summary` is
 * omitted, any previously cached `summary_json` is preserved.
 */
export async function upsertCachedMailConversations(
  cache: CacheStore,
  items: readonly MailCachedConversationInput[],
  options?: BulkWriteOptions,
): Promise<BulkWriteResult> {
  const cachedAt = options?.now ?? new Date().toISOString();

  return runChunkedBulkWrite(cache, items, options, async (tx, chunk) => {
    let count = 0;
    for (const item of chunk) {
      const threadId = item.threadId.trim();
      const accountId = item.accountId.trim();
      if (!threadId || !accountId) {
        continue;
      }
      const primaryFolderId = (item.primaryFolderId ?? '').trim();
      const inputFolderIds = dedupeStrings([
        ...(primaryFolderId ? [primaryFolderId] : []),
        ...(item.folderIds ?? []),
      ]);
      let folderIds = inputFolderIds;
      const hasFolderUpdate = item.folderIds !== undefined || primaryFolderId.length > 0;
      if (item.mergeFolderIds && hasFolderUpdate) {
        const existingFoldersRow = await tx.getFirst<{ readonly folder_ids_json: string }>(
          'SELECT folder_ids_json FROM mail_cached_conversations WHERE thread_id = ?',
          [threadId],
        );
        const existingFolderIds = parseJsonStringArray(existingFoldersRow?.folder_ids_json);
        folderIds = dedupeStrings([...existingFolderIds, ...inputFolderIds]);
      }
      const latestAt = (item.latestAt ?? '').trim();
      const latestAtMs =
        item.latestAtMs !== undefined && Number.isFinite(item.latestAtMs)
          ? Math.floor(item.latestAtMs)
          : parseTimestampMs(latestAt);
      const summaryJson = item.summary !== undefined ? JSON.stringify(item.summary) : null;
      const detailJson = item.detail !== undefined ? JSON.stringify(item.detail) : null;

      const hasIsRead = item.isRead !== undefined;
      const hasIsFlagged = item.isFlagged !== undefined;

      await tx.run(
        `INSERT INTO mail_cached_conversations (
          thread_id,
          account_id,
          primary_folder_id,
          folder_ids_json,
          subject,
          latest_at,
          latest_at_ms,
          is_read,
          is_flagged,
          summary_json,
          detail_json,
          cached_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(thread_id) DO UPDATE SET
          account_id = excluded.account_id,
          primary_folder_id = CASE
            WHEN excluded.primary_folder_id <> '' THEN excluded.primary_folder_id
            ELSE mail_cached_conversations.primary_folder_id
          END,
          folder_ids_json = CASE
            WHEN ? = 1 THEN excluded.folder_ids_json
            ELSE mail_cached_conversations.folder_ids_json
          END,
          subject = CASE
            WHEN excluded.subject <> '' THEN excluded.subject
            ELSE mail_cached_conversations.subject
          END,
          latest_at = CASE
            WHEN excluded.latest_at <> '' THEN excluded.latest_at
            ELSE mail_cached_conversations.latest_at
          END,
          latest_at_ms = CASE
            WHEN excluded.latest_at_ms > 0 THEN excluded.latest_at_ms
            ELSE mail_cached_conversations.latest_at_ms
          END,
          is_read = CASE
            WHEN ? = 1 THEN excluded.is_read
            ELSE mail_cached_conversations.is_read
          END,
          is_flagged = CASE
            WHEN ? = 1 THEN excluded.is_flagged
            ELSE mail_cached_conversations.is_flagged
          END,
          summary_json = COALESCE(excluded.summary_json, mail_cached_conversations.summary_json),
          detail_json = COALESCE(excluded.detail_json, mail_cached_conversations.detail_json),
          cached_at = excluded.cached_at`,
        [
          threadId,
          accountId,
          primaryFolderId,
          JSON.stringify(folderIds),
          (item.subject ?? '').trim(),
          latestAt,
          latestAtMs,
          item.isRead ? 1 : 0,
          item.isFlagged ? 1 : 0,
          summaryJson,
          detailJson,
          cachedAt,
          hasFolderUpdate ? 1 : 0,
          hasIsRead ? 1 : 0,
          hasIsFlagged ? 1 : 0,
        ],
      );

      if (hasFolderUpdate) {
        const effectiveRow = await tx.getFirst<{
          readonly account_id: string;
          readonly latest_at_ms: number;
        }>(
          'SELECT account_id, latest_at_ms FROM mail_cached_conversations WHERE thread_id = ?',
          [threadId],
        );
        const effectiveAccountId = effectiveRow?.account_id ?? accountId;
        const effectiveLatestMs = Number(effectiveRow?.latest_at_ms ?? latestAtMs);
        await tx.run('DELETE FROM mail_cached_conversation_folders WHERE thread_id = ?', [
          threadId,
        ]);
        for (const folderId of folderIds) {
          await tx.run(
            `INSERT INTO mail_cached_conversation_folders (
              thread_id,
              folder_id,
              account_id,
              latest_at_ms
            ) VALUES (?, ?, ?, ?)
            ON CONFLICT(thread_id, folder_id) DO UPDATE SET
              account_id = excluded.account_id,
              latest_at_ms = excluded.latest_at_ms`,
            [threadId, folderId, effectiveAccountId, effectiveLatestMs],
          );
        }
      } else if (latestAtMs > 0) {
        await tx.run(
          `UPDATE mail_cached_conversation_folders
           SET account_id = ?, latest_at_ms = ?
           WHERE thread_id = ?`,
          [accountId, latestAtMs, threadId],
        );
      }
      count += 1;
    }
    return count;
  });
}

export async function getCachedMailConversation<TSummary = unknown, TDetail = unknown>(
  cache: CacheStore,
  threadId: string,
): Promise<MailCachedConversationRecord<TSummary, TDetail> | null> {
  const trimmed = threadId.trim();
  if (!trimmed) {
    return null;
  }
  return cache.withDatabase(async (db) => {
    const row = await db.getFirst<RawMailCachedConversationRow>(
      `SELECT thread_id, account_id, primary_folder_id, folder_ids_json, subject,
              latest_at, latest_at_ms, is_read, is_flagged, summary_json, detail_json, cached_at
       FROM mail_cached_conversations
       WHERE thread_id = ?`,
      [trimmed],
    );
    return row ? mapMailConversationRow<TSummary, TDetail>(row) : null;
  });
}

export async function listCachedMailConversations<TSummary = unknown, TDetail = unknown>(
  cache: CacheStore,
  options?: ListCachedMailConversationsOptions,
): Promise<MailCachedConversationRecord<TSummary, TDetail>[]> {
  const includeFolderIds = dedupeStrings([
    ...(options?.folderId ? [options.folderId] : []),
    ...(options?.folderIds ?? []),
  ]);
  const excludeFolderIds = dedupeStrings(options?.excludeFolderIds ?? []);
  const accountIdFilter = options?.accountId?.trim() || null;
  const isFlaggedFilter = options?.isFlagged;
  const beforeMsFilter =
    options?.beforeMs !== undefined && Number.isFinite(options.beforeMs)
      ? Math.floor(options.beforeMs)
      : null;
  const limit = normalizeLimit(options?.limit, 100);
  const offset = normalizeOffset(options?.offset);

  return cache.withDatabase(async (db) => {
    if (includeFolderIds.length === 1) {
      const whereClauses: string[] = ['cf.folder_id = ?'];
      const params: SqliteBindValue[] = [includeFolderIds[0]!];
      if (accountIdFilter) {
        whereClauses.push('cf.account_id = ?');
        params.push(accountIdFilter);
      }
      if (isFlaggedFilter !== undefined) {
        whereClauses.push('c.is_flagged = ?');
        params.push(isFlaggedFilter ? 1 : 0);
      }
      if (beforeMsFilter !== null) {
        whereClauses.push('cf.latest_at_ms < ?');
        params.push(beforeMsFilter);
      }
      params.push(limit, offset);
      const rows = await db.getAll<RawMailCachedConversationRow>(
        `SELECT c.thread_id, c.account_id, c.primary_folder_id, c.folder_ids_json, c.subject,
                c.latest_at, c.latest_at_ms, c.is_read, c.is_flagged,
                c.summary_json, c.detail_json, c.cached_at
         FROM mail_cached_conversation_folders cf
         JOIN mail_cached_conversations c ON c.thread_id = cf.thread_id
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY cf.latest_at_ms DESC, cf.thread_id ASC
         LIMIT ? OFFSET ?`,
        params,
      );
      return rows.map((row) => mapMailConversationRow<TSummary, TDetail>(row));
    }

    if (includeFolderIds.length > 1) {
      const placeholders = includeFolderIds.map(() => '?').join(', ');
      const whereClauses: string[] = [`cf.folder_id IN (${placeholders})`];
      const params: SqliteBindValue[] = [...includeFolderIds];
      if (accountIdFilter) {
        whereClauses.push('cf.account_id = ?');
        params.push(accountIdFilter);
      }
      if (isFlaggedFilter !== undefined) {
        whereClauses.push('c.is_flagged = ?');
        params.push(isFlaggedFilter ? 1 : 0);
      }
      if (beforeMsFilter !== null) {
        whereClauses.push('c.latest_at_ms < ?');
        params.push(beforeMsFilter);
      }
      params.push(limit, offset);
      const rows = await db.getAll<RawMailCachedConversationRow>(
        `SELECT DISTINCT c.thread_id, c.account_id, c.primary_folder_id, c.folder_ids_json, c.subject,
                c.latest_at, c.latest_at_ms, c.is_read, c.is_flagged,
                c.summary_json, c.detail_json, c.cached_at
         FROM mail_cached_conversation_folders cf
         JOIN mail_cached_conversations c ON c.thread_id = cf.thread_id
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY c.latest_at_ms DESC, c.thread_id ASC
         LIMIT ? OFFSET ?`,
        params,
      );
      return rows.map((row) => mapMailConversationRow<TSummary, TDetail>(row));
    }

    const whereClauses: string[] = [];
    const params: SqliteBindValue[] = [];
    if (accountIdFilter) {
      whereClauses.push('c.account_id = ?');
      params.push(accountIdFilter);
    }
    if (isFlaggedFilter !== undefined) {
      whereClauses.push('c.is_flagged = ?');
      params.push(isFlaggedFilter ? 1 : 0);
    }
    if (excludeFolderIds.length > 0) {
      const placeholders = excludeFolderIds.map(() => '?').join(', ');
      whereClauses.push(
        `(c.primary_folder_id NOT IN (${placeholders}) OR EXISTS (SELECT 1 FROM mail_cached_conversation_folders ok WHERE ok.thread_id = c.thread_id AND ok.folder_id NOT IN (${placeholders})))`,
      );
      params.push(...excludeFolderIds, ...excludeFolderIds);
    }
    if (beforeMsFilter !== null) {
      whereClauses.push('c.latest_at_ms < ?');
      params.push(beforeMsFilter);
    }
    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    params.push(limit, offset);

    const rows = await db.getAll<RawMailCachedConversationRow>(
      `SELECT c.thread_id, c.account_id, c.primary_folder_id, c.folder_ids_json, c.subject,
              c.latest_at, c.latest_at_ms, c.is_read, c.is_flagged,
              c.summary_json, c.detail_json, c.cached_at
       FROM mail_cached_conversations c
       ${whereSql}
       ORDER BY c.latest_at_ms DESC, c.thread_id ASC
       LIMIT ? OFFSET ?`,
      params,
    );
    return rows.map((row) => mapMailConversationRow<TSummary, TDetail>(row));
  });
}

export async function deleteCachedMailConversations(
  cache: CacheStore,
  threadIds: readonly string[],
): Promise<number> {
  const ids = dedupeStrings(threadIds);
  if (ids.length === 0) {
    return 0;
  }
  return cache.withTransaction(async (tx) => {
    let deleted = 0;
    for (const id of ids) {
      await tx.run('DELETE FROM mail_cached_conversation_folders WHERE thread_id = ?', [id]);
      const res = await tx.run('DELETE FROM mail_cached_conversations WHERE thread_id = ?', [id]);
      deleted += res.changes;
    }
    return deleted;
  });
}

export async function deleteCachedMailConversationsByAccount(
  cache: CacheStore,
  accountId: string,
): Promise<number> {
  const trimmed = accountId.trim();
  if (!trimmed) {
    return 0;
  }
  return cache.withTransaction(async (tx) => {
    await tx.run('DELETE FROM mail_cached_conversation_folders WHERE account_id = ?', [trimmed]);
    const res = await tx.run('DELETE FROM mail_cached_conversations WHERE account_id = ?', [
      trimmed,
    ]);
    return res.changes;
  });
}

/**
 * Removes a deleted folder from cached conversation folder links. Conversations
 * that belonged solely to `folderId` are deleted; multi-folder conversations
 * retain their remaining folder links.
 */
export async function deleteCachedMailConversationsByFolder(
  cache: CacheStore,
  folderId: string,
): Promise<number> {
  const trimmed = folderId.trim();
  if (!trimmed) {
    return 0;
  }
  return cache.withTransaction(async (tx) => {
    const affected = await tx.getAll<{ readonly thread_id: string }>(
      `SELECT thread_id FROM mail_cached_conversation_folders WHERE folder_id = ?
       UNION
       SELECT thread_id FROM mail_cached_conversations WHERE primary_folder_id = ?`,
      [trimmed, trimmed],
    );
    await tx.run('DELETE FROM mail_cached_conversation_folders WHERE folder_id = ?', [trimmed]);
    let deleted = 0;
    for (const row of affected) {
      const remaining = await tx.getAll<{ readonly folder_id: string }>(
        'SELECT folder_id FROM mail_cached_conversation_folders WHERE thread_id = ? ORDER BY folder_id ASC',
        [row.thread_id],
      );
      if (remaining.length === 0) {
        const res = await tx.run('DELETE FROM mail_cached_conversations WHERE thread_id = ?', [
          row.thread_id,
        ]);
        deleted += res.changes;
      } else {
        const remainingIds = remaining.map((r) => r.folder_id);
        await tx.run(
          `UPDATE mail_cached_conversations
           SET primary_folder_id = CASE WHEN primary_folder_id = ? THEN ? ELSE primary_folder_id END,
               folder_ids_json = ?
           WHERE thread_id = ?`,
          [trimmed, remainingIds[0] ?? '', JSON.stringify(remainingIds), row.thread_id],
        );
      }
    }
    return deleted;
  });
}

/**
 * Reconciles cached folder memberships for `folderId` across a scanned timestamp
 * range (`latest_at_ms >= minLatestAtMs`, or all links when `minLatestAtMs` is null):
 * any previously cached thread in `folderId` within that range that is NOT in
 * `observedThreadIds` has moved out of `folderId` (archived, moved, or trashed)
 * and has its link to `folderId` removed.
 */
export async function reconcileCachedMailFolderLinks(
  cache: CacheStore,
  folderId: string,
  observedThreadIds: readonly string[],
  options?: {
    readonly minLatestAtMs?: number | null;
    readonly priority?: CacheOperationPriority;
    readonly diskFullGuard?: DiskFullGuard;
  },
): Promise<{ readonly removedLinks: number; readonly stoppedOnDiskFull: boolean }> {
  const trimmed = folderId.trim();
  if (!trimmed) {
    return { removedLinks: 0, stoppedOnDiskFull: false };
  }
  if (options?.diskFullGuard?.isDiskFull()) {
    return { removedLinks: 0, stoppedOnDiskFull: true };
  }

  const keepSet = new Set(dedupeStrings(observedThreadIds));
  const minMs =
    options?.minLatestAtMs !== undefined &&
    options.minLatestAtMs !== null &&
    Number.isFinite(options.minLatestAtMs)
      ? Math.floor(options.minLatestAtMs)
      : null;

  const runTx = () =>
    cache.withTransaction(
      async (tx) => {
        const existingRows =
          minMs !== null
            ? await tx.getAll<{ readonly thread_id: string }>(
                `SELECT thread_id FROM mail_cached_conversation_folders
                 WHERE folder_id = ? AND latest_at_ms >= ?`,
                [trimmed, minMs],
              )
            : await tx.getAll<{ readonly thread_id: string }>(
                'SELECT thread_id FROM mail_cached_conversation_folders WHERE folder_id = ?',
                [trimmed],
              );

        const staleThreadIds = existingRows
          .map((row) => row.thread_id)
          .filter((id) => !keepSet.has(id));
        if (staleThreadIds.length === 0) {
          return 0;
        }

        for (const threadId of staleThreadIds) {
          await tx.run(
            'DELETE FROM mail_cached_conversation_folders WHERE thread_id = ? AND folder_id = ?',
            [threadId, trimmed],
          );
          const remaining = await tx.getAll<{ readonly folder_id: string }>(
            'SELECT folder_id FROM mail_cached_conversation_folders WHERE thread_id = ? ORDER BY folder_id ASC',
            [threadId],
          );
          if (remaining.length === 0) {
            await tx.run(
              `UPDATE mail_cached_conversations
               SET primary_folder_id = CASE WHEN primary_folder_id = ? THEN '' ELSE primary_folder_id END,
                   folder_ids_json = '[]'
               WHERE thread_id = ?`,
              [trimmed, threadId],
            );
          } else {
            const remainingIds = remaining.map((r) => r.folder_id);
            await tx.run(
              `UPDATE mail_cached_conversations
               SET primary_folder_id = CASE WHEN primary_folder_id = ? THEN ? ELSE primary_folder_id END,
                   folder_ids_json = ?
               WHERE thread_id = ?`,
              [trimmed, remainingIds[0] ?? '', JSON.stringify(remainingIds), threadId],
            );
          }
        }
        return staleThreadIds.length;
      },
      { priority: options?.priority ?? 'background' },
    );

  if (options?.diskFullGuard) {
    const guarded = await options.diskFullGuard.run(runTx);
    return guarded.ok
      ? { removedLinks: guarded.value, stoppedOnDiskFull: false }
      : { removedLinks: 0, stoppedOnDiskFull: true };
  }
  return { removedLinks: await runTx(), stoppedOnDiskFull: false };
}

export interface MailCachedMessageInput {
  readonly messageId: string;
  readonly threadId: string;
  readonly accountId: string;
  readonly folderId: string;
  readonly dateIso?: string | null;
  readonly dateMs?: number;
  readonly isRead?: boolean;
  readonly isFlagged?: boolean;
  readonly summary?: unknown;
  readonly detail?: unknown;
  /** Strictly `load_remote=false` (`securityPolicy.mode === 'blocked'`) HTML document. */
  readonly safeHtml?: CachedSafeMailHtmlDocument | null;
}

export interface MailCachedMessageRecord<TSummary = unknown, TDetail = unknown> {
  readonly messageId: string;
  readonly threadId: string;
  readonly accountId: string;
  readonly folderId: string;
  readonly dateIso: string;
  readonly dateMs: number;
  readonly isRead: boolean;
  readonly isFlagged: boolean;
  readonly summary: TSummary | null;
  readonly detail: TDetail | null;
  readonly safeHtml: CachedSafeMailHtmlDocument | null;
  readonly cachedAt: string;
}

export interface ListCachedMailMessagesOptions {
  readonly accountId?: string;
  readonly folderId?: string;
  readonly folderIds?: readonly string[];
  readonly excludeFolderIds?: readonly string[];
  readonly threadId?: string;
  readonly isFlagged?: boolean;
  readonly beforeMs?: number;
  readonly order?: 'asc' | 'desc';
  readonly limit?: number;
  readonly offset?: number;
}

interface RawMailCachedMessageRow {
  readonly message_id: string;
  readonly thread_id: string;
  readonly account_id: string;
  readonly folder_id: string;
  readonly date_iso: string;
  readonly date_ms: number;
  readonly is_read: number;
  readonly is_flagged: number;
  readonly summary_json: string | null;
  readonly detail_json: string | null;
  readonly safe_html_json: string | null;
  readonly cached_at: string;
  readonly [key: string]: unknown;
}

function mapMailMessageRow<TSummary, TDetail>(
  row: RawMailCachedMessageRow,
): MailCachedMessageRecord<TSummary, TDetail> {
  const parsedHtml = safeJsonParse<unknown>(row.safe_html_json);
  return {
    messageId: row.message_id,
    threadId: row.thread_id,
    accountId: row.account_id,
    folderId: row.folder_id,
    dateIso: row.date_iso,
    dateMs: Number(row.date_ms),
    isRead: row.is_read === 1,
    isFlagged: row.is_flagged === 1,
    summary: safeJsonParse<TSummary>(row.summary_json),
    detail: safeJsonParse<TDetail>(row.detail_json),
    safeHtml: isSafeBlockedMailHtmlDocument(parsedHtml) ? parsedHtml : null,
    cachedAt: row.cached_at,
  };
}

/**
 * Upserts Mail messages (summary, detail, and/or strictly `load_remote=false` safe HTML)
 * into `mail_cached_messages`. Any non-blocked HTML document is rejected/dropped
 * so signed remote-image proxy URLs are never written to `cache.db` (ADR-0034).
 */
export async function upsertCachedMailMessages(
  cache: CacheStore,
  items: readonly MailCachedMessageInput[],
  options?: BulkWriteOptions,
): Promise<BulkWriteResult> {
  const cachedAt = options?.now ?? new Date().toISOString();

  return runChunkedBulkWrite(cache, items, options, async (tx, chunk) => {
    let count = 0;
    for (const item of chunk) {
      const messageId = item.messageId.trim();
      const threadId = item.threadId.trim();
      const accountId = item.accountId.trim();
      const folderId = item.folderId.trim();
      if (!messageId || !threadId || !accountId || !folderId) {
        continue;
      }
      const dateIso = (item.dateIso ?? '').trim();
      const dateMs =
        item.dateMs !== undefined && Number.isFinite(item.dateMs)
          ? Math.floor(item.dateMs)
          : parseTimestampMs(dateIso);
      const summaryJson = item.summary !== undefined ? JSON.stringify(item.summary) : null;
      const detailJson = item.detail !== undefined ? JSON.stringify(item.detail) : null;
      const hasIsRead = item.isRead !== undefined;
      const hasIsFlagged = item.isFlagged !== undefined;
      const clearSafeHtml = item.safeHtml === null;
      const safeHtmlJson =
        item.safeHtml !== undefined &&
        item.safeHtml !== null &&
        isSafeBlockedMailHtmlDocument(item.safeHtml) &&
        item.safeHtml.messageId.trim() === messageId
          ? JSON.stringify(item.safeHtml)
          : null;

      await tx.run(
        `INSERT INTO mail_cached_messages (
          message_id,
          thread_id,
          account_id,
          folder_id,
          date_iso,
          date_ms,
          is_read,
          is_flagged,
          summary_json,
          detail_json,
          safe_html_json,
          cached_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(message_id) DO UPDATE SET
          thread_id = excluded.thread_id,
          account_id = excluded.account_id,
          folder_id = excluded.folder_id,
          date_iso = CASE
            WHEN excluded.date_iso <> '' THEN excluded.date_iso
            ELSE mail_cached_messages.date_iso
          END,
          date_ms = CASE
            WHEN excluded.date_ms > 0 THEN excluded.date_ms
            ELSE mail_cached_messages.date_ms
          END,
          is_read = CASE
            WHEN ? = 1 THEN excluded.is_read
            ELSE mail_cached_messages.is_read
          END,
          is_flagged = CASE
            WHEN ? = 1 THEN excluded.is_flagged
            ELSE mail_cached_messages.is_flagged
          END,
          summary_json = COALESCE(excluded.summary_json, mail_cached_messages.summary_json),
          detail_json = COALESCE(excluded.detail_json, mail_cached_messages.detail_json),
          safe_html_json = CASE
            WHEN ? = 1 THEN NULL
            ELSE COALESCE(excluded.safe_html_json, mail_cached_messages.safe_html_json)
          END,
          cached_at = excluded.cached_at`,
        [
          messageId,
          threadId,
          accountId,
          folderId,
          dateIso,
          dateMs,
          item.isRead ? 1 : 0,
          item.isFlagged ? 1 : 0,
          summaryJson,
          detailJson,
          safeHtmlJson,
          cachedAt,
          hasIsRead ? 1 : 0,
          hasIsFlagged ? 1 : 0,
          clearSafeHtml ? 1 : 0,
        ],
      );
      count += 1;
    }
    return count;
  });
}

/**
 * Updates ONLY `safe_html_json` on an existing `mail_cached_messages` row,
 * strictly enforcing `load_remote=false` (`securityPolicy.mode === 'blocked'`).
 * Returns `false` if the document is not blocked-safe, if the row does not exist,
 * or if a disk-full error halted the write.
 */
export async function saveCachedMailSafeHtml(
  cache: CacheStore,
  messageId: string,
  doc: unknown,
  options?: Pick<BulkWriteOptions, 'priority' | 'diskFullGuard' | 'now'>,
): Promise<boolean> {
  const trimmed = messageId.trim();
  if (!trimmed || !isSafeBlockedMailHtmlDocument(doc) || doc.messageId.trim() !== trimmed) {
    return false;
  }
  const cachedAt = options?.now ?? new Date().toISOString();
  const priority: CacheOperationPriority = options?.priority ?? 'background';
  const payload = JSON.stringify(doc);

  const runUpdate = () =>
    cache.withTransaction(
      async (tx) => {
        const res = await tx.run(
          `UPDATE mail_cached_messages
           SET safe_html_json = ?, cached_at = ?
           WHERE message_id = ?`,
          [payload, cachedAt, trimmed],
        );
        return res.changes > 0;
      },
      { priority },
    );

  if (options?.diskFullGuard) {
    const guarded = await options.diskFullGuard.run(runUpdate);
    return guarded.ok ? guarded.value : false;
  }
  return runUpdate();
}

export async function getCachedMailMessage<TSummary = unknown, TDetail = unknown>(
  cache: CacheStore,
  messageId: string,
): Promise<MailCachedMessageRecord<TSummary, TDetail> | null> {
  const trimmed = messageId.trim();
  if (!trimmed) {
    return null;
  }
  return cache.withDatabase(async (db) => {
    const row = await db.getFirst<RawMailCachedMessageRow>(
      `SELECT message_id, thread_id, account_id, folder_id, date_iso, date_ms,
              is_read, is_flagged, summary_json, detail_json, safe_html_json, cached_at
       FROM mail_cached_messages
       WHERE message_id = ?`,
      [trimmed],
    );
    return row ? mapMailMessageRow<TSummary, TDetail>(row) : null;
  });
}

export async function getCachedMailSafeHtml(
  cache: CacheStore,
  messageId: string,
): Promise<CachedSafeMailHtmlDocument | null> {
  const trimmed = messageId.trim();
  if (!trimmed) {
    return null;
  }
  return cache.withDatabase(async (db) => {
    const row = await db.getFirst<{ readonly safe_html_json: string | null }>(
      'SELECT safe_html_json FROM mail_cached_messages WHERE message_id = ?',
      [trimmed],
    );
    const parsed = safeJsonParse<unknown>(row?.safe_html_json);
    return isSafeBlockedMailHtmlDocument(parsed) ? parsed : null;
  });
}

export async function listCachedMailMessages<TSummary = unknown, TDetail = unknown>(
  cache: CacheStore,
  options?: ListCachedMailMessagesOptions,
): Promise<MailCachedMessageRecord<TSummary, TDetail>[]> {
  const whereClauses: string[] = [];
  const params: SqliteBindValue[] = [];

  if (options?.accountId?.trim()) {
    whereClauses.push('account_id = ?');
    params.push(options.accountId.trim());
  }
  const includeFolderIds = dedupeStrings([
    ...(options?.folderId ? [options.folderId] : []),
    ...(options?.folderIds ?? []),
  ]);
  if (includeFolderIds.length === 1) {
    whereClauses.push('folder_id = ?');
    params.push(includeFolderIds[0]!);
  } else if (includeFolderIds.length > 1) {
    whereClauses.push(`folder_id IN (${includeFolderIds.map(() => '?').join(', ')})`);
    params.push(...includeFolderIds);
  }
  const excludeFolderIds = dedupeStrings(options?.excludeFolderIds ?? []);
  if (excludeFolderIds.length > 0) {
    whereClauses.push(`folder_id NOT IN (${excludeFolderIds.map(() => '?').join(', ')})`);
    params.push(...excludeFolderIds);
  }
  if (options?.threadId?.trim()) {
    whereClauses.push('thread_id = ?');
    params.push(options.threadId.trim());
  }
  if (options?.isFlagged !== undefined) {
    whereClauses.push('is_flagged = ?');
    params.push(options.isFlagged ? 1 : 0);
  }
  if (options?.beforeMs !== undefined && Number.isFinite(options.beforeMs)) {
    whereClauses.push('date_ms < ?');
    params.push(Math.floor(options.beforeMs));
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  const direction = options?.order === 'asc' ? 'ASC' : 'DESC';
  const limit = normalizeLimit(options?.limit, 100);
  const offset = normalizeOffset(options?.offset);
  params.push(limit, offset);

  return cache.withDatabase(async (db) => {
    const rows = await db.getAll<RawMailCachedMessageRow>(
      `SELECT message_id, thread_id, account_id, folder_id, date_iso, date_ms,
              is_read, is_flagged, summary_json, detail_json, safe_html_json, cached_at
       FROM mail_cached_messages
       ${whereSql}
       ORDER BY date_ms ${direction}, message_id ASC
       LIMIT ? OFFSET ?`,
      params,
    );
    return rows.map((row) => mapMailMessageRow<TSummary, TDetail>(row));
  });
}

export async function deleteCachedMailMessages(
  cache: CacheStore,
  messageIds: readonly string[],
): Promise<number> {
  const ids = dedupeStrings(messageIds);
  if (ids.length === 0) {
    return 0;
  }
  return cache.withTransaction(async (tx) => {
    let deleted = 0;
    for (const id of ids) {
      const res = await tx.run('DELETE FROM mail_cached_messages WHERE message_id = ?', [id]);
      deleted += res.changes;
    }
    return deleted;
  });
}

export async function deleteCachedMailMessagesByAccount(
  cache: CacheStore,
  accountId: string,
): Promise<number> {
  const trimmed = accountId.trim();
  if (!trimmed) {
    return 0;
  }
  return cache.withTransaction(async (tx) => {
    const res = await tx.run('DELETE FROM mail_cached_messages WHERE account_id = ?', [trimmed]);
    return res.changes;
  });
}

export async function deleteCachedMailMessagesByFolder(
  cache: CacheStore,
  folderId: string,
): Promise<number> {
  const trimmed = folderId.trim();
  if (!trimmed) {
    return 0;
  }
  return cache.withTransaction(async (tx) => {
    const res = await tx.run('DELETE FROM mail_cached_messages WHERE folder_id = ?', [trimmed]);
    return res.changes;
  });
}

export async function deleteCachedMailMessagesByThread(
  cache: CacheStore,
  threadId: string,
): Promise<number> {
  const trimmed = threadId.trim();
  if (!trimmed) {
    return 0;
  }
  return cache.withTransaction(async (tx) => {
    const res = await tx.run('DELETE FROM mail_cached_messages WHERE thread_id = ?', [trimmed]);
    return res.changes;
  });
}

/**
 * Prunes cached Mail messages & conversations for an account strictly older
 * than `cutoffMs` (e.g. enforcing the 1-year mobile cap or a narrower account
 * Local-Copy Window).
 */
export async function pruneCachedMailBefore(
  cache: CacheStore,
  accountId: string,
  cutoffMs: number,
): Promise<{ readonly deletedMessages: number; readonly deletedConversations: number }> {
  const trimmed = accountId.trim();
  if (!trimmed || !Number.isFinite(cutoffMs)) {
    return { deletedMessages: 0, deletedConversations: 0 };
  }
  const cutoff = Math.floor(cutoffMs);
  return cache.withTransaction(
    async (tx) => {
      const msgRes = await tx.run(
        'DELETE FROM mail_cached_messages WHERE account_id = ? AND date_ms > 0 AND date_ms < ?',
        [trimmed, cutoff],
      );
      await tx.run(
        `DELETE FROM mail_cached_conversation_folders
         WHERE thread_id IN (
           SELECT thread_id FROM mail_cached_conversations
           WHERE account_id = ? AND latest_at_ms > 0 AND latest_at_ms < ?
         )`,
        [trimmed, cutoff],
      );
      const convRes = await tx.run(
        'DELETE FROM mail_cached_conversations WHERE account_id = ? AND latest_at_ms > 0 AND latest_at_ms < ?',
        [trimmed, cutoff],
      );
      return {
        deletedMessages: msgRes.changes,
        deletedConversations: convRes.changes,
      };
    },
    { priority: 'background' },
  );
}

// -----------------------------------------------------------------------------
// Calendar bulk cache (`calendar_cached_occurrences` & `calendar_cached_events`)
// -----------------------------------------------------------------------------

export interface CalendarCachedOccurrenceInput {
  readonly eventId: string;
  readonly recurrenceId?: string | null;
  readonly calendarId: string;
  readonly startIso: string;
  readonly endIso: string;
  readonly startMs?: number;
  readonly endMs?: number;
  readonly allDay?: boolean;
  readonly payload: unknown;
  readonly etag?: string | null;
}

export interface CalendarCachedOccurrenceRecord<TPayload = unknown> {
  readonly occurrenceKey: string;
  readonly eventId: string;
  readonly recurrenceId: string;
  readonly calendarId: string;
  readonly startIso: string;
  readonly endIso: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly allDay: boolean;
  readonly payload: TPayload;
  readonly etag: string | null;
  readonly cachedAt: string;
}

export interface ListCachedCalendarOccurrencesOptions {
  readonly startMs: number;
  readonly endMs: number;
  readonly calendarIds?: readonly string[];
}

export interface ReplaceCachedCalendarOccurrencesOptions extends BulkWriteOptions {
  readonly rangeStartMs: number;
  readonly rangeEndMs: number;
  readonly calendarId?: string;
}

interface RawCalendarCachedOccurrenceRow {
  readonly occurrence_key: string;
  readonly event_id: string;
  readonly recurrence_id: string;
  readonly calendar_id: string;
  readonly start_iso: string;
  readonly end_iso: string;
  readonly start_ms: number;
  readonly end_ms: number;
  readonly all_day: number;
  readonly payload_json: string;
  readonly etag: string | null;
  readonly cached_at: string;
  readonly [key: string]: unknown;
}

export function buildCalendarOccurrenceCacheKey(input: {
  readonly calendarId: string;
  readonly eventId: string;
  readonly recurrenceId?: string | null;
  readonly startIso: string;
}): string {
  return `${input.calendarId.trim()}|${input.eventId.trim()}|${(input.recurrenceId ?? '').trim()}|${input.startIso.trim()}`;
}

function mapCalendarOccurrenceRow<TPayload>(
  row: RawCalendarCachedOccurrenceRow,
): CalendarCachedOccurrenceRecord<TPayload> | null {
  const payload = safeJsonParse<TPayload>(row.payload_json);
  if (payload === null) {
    return null;
  }
  return {
    occurrenceKey: row.occurrence_key,
    eventId: row.event_id,
    recurrenceId: row.recurrence_id,
    calendarId: row.calendar_id,
    startIso: row.start_iso,
    endIso: row.end_iso,
    startMs: Number(row.start_ms),
    endMs: Number(row.end_ms),
    allDay: row.all_day === 1,
    payload,
    etag: row.etag ?? null,
    cachedAt: row.cached_at,
  };
}

async function upsertCalendarOccurrencesTx(
  tx: SqliteTransaction,
  items: readonly CalendarCachedOccurrenceInput[],
  cachedAt: string,
  syncGeneration: string,
): Promise<number> {
  let count = 0;
  for (const item of items) {
    const eventId = item.eventId.trim();
    const calendarId = item.calendarId.trim();
    const startIso = item.startIso.trim();
    const endIso = item.endIso.trim() || startIso;
    if (!eventId || !calendarId || !startIso) {
      continue;
    }
    const recurrenceId = (item.recurrenceId ?? '').trim();
    const startMs =
      item.startMs !== undefined && Number.isFinite(item.startMs)
        ? Math.floor(item.startMs)
        : parseTimestampMs(startIso);
    const rawEndMs =
      item.endMs !== undefined && Number.isFinite(item.endMs)
        ? Math.floor(item.endMs)
        : parseTimestampMs(endIso);
    const endMs = rawEndMs > startMs ? rawEndMs : startMs + 1;
    const key = buildCalendarOccurrenceCacheKey({ calendarId, eventId, recurrenceId, startIso });

    await tx.run(
      `INSERT INTO calendar_cached_occurrences (
        occurrence_key,
        event_id,
        recurrence_id,
        calendar_id,
        start_iso,
        end_iso,
        start_ms,
        end_ms,
        all_day,
        payload_json,
        etag,
        sync_generation,
        cached_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(occurrence_key) DO UPDATE SET
        end_iso = excluded.end_iso,
        start_ms = excluded.start_ms,
        end_ms = excluded.end_ms,
        all_day = excluded.all_day,
        payload_json = excluded.payload_json,
        etag = excluded.etag,
        sync_generation = excluded.sync_generation,
        cached_at = excluded.cached_at`,
      [
        key,
        eventId,
        recurrenceId,
        calendarId,
        startIso,
        endIso,
        startMs,
        endMs,
        item.allDay ? 1 : 0,
        JSON.stringify(item.payload),
        item.etag ?? null,
        syncGeneration,
        cachedAt,
      ],
    );
    count += 1;
  }
  return count;
}

export async function upsertCachedCalendarOccurrences(
  cache: CacheStore,
  items: readonly CalendarCachedOccurrenceInput[],
  options?: BulkWriteOptions & { readonly syncGeneration?: string },
): Promise<BulkWriteResult> {
  const cachedAt = options?.now ?? new Date().toISOString();
  const syncGeneration = options?.syncGeneration?.trim() || nextSyncGeneration(cachedAt);

  return runChunkedBulkWrite(cache, items, options, (tx, chunk) =>
    upsertCalendarOccurrencesTx(tx, chunk, cachedAt, syncGeneration),
  );
}

/**
 * Deletes stale cached Calendar occurrences overlapping `[rangeStartMs, rangeEndMs)`
 * whose `sync_generation` does not match `keepSyncGeneration`.
 */
export async function sweepStaleCachedCalendarOccurrencesInRange(
  cache: CacheStore,
  options: {
    readonly rangeStartMs: number;
    readonly rangeEndMs: number;
    readonly keepSyncGeneration: string;
    readonly calendarId?: string;
    readonly priority?: CacheOperationPriority;
    readonly diskFullGuard?: DiskFullGuard;
  },
): Promise<{ readonly deletedCount: number; readonly stoppedOnDiskFull: boolean }> {
  if (options.diskFullGuard?.isDiskFull()) {
    return { deletedCount: 0, stoppedOnDiskFull: true };
  }
  const rangeStart = Math.floor(options.rangeStartMs);
  const rangeEnd = Math.floor(options.rangeEndMs);
  const keepGen = options.keepSyncGeneration.trim();
  if (!keepGen || rangeEnd <= rangeStart) {
    return { deletedCount: 0, stoppedOnDiskFull: false };
  }
  const priority: CacheOperationPriority = options.priority ?? 'background';
  const calendarIdFilter = options.calendarId?.trim() || null;

  const runSweep = () =>
    cache.withTransaction(
      async (tx) => {
        const res = calendarIdFilter
          ? await tx.run(
              `DELETE FROM calendar_cached_occurrences
               WHERE calendar_id = ? AND start_ms < ? AND end_ms > ? AND sync_generation <> ?`,
              [calendarIdFilter, rangeEnd, rangeStart, keepGen],
            )
          : await tx.run(
              `DELETE FROM calendar_cached_occurrences
               WHERE start_ms < ? AND end_ms > ? AND sync_generation <> ?`,
              [rangeEnd, rangeStart, keepGen],
            );
        return res.changes;
      },
      { priority },
    );

  if (options.diskFullGuard) {
    const guarded = await options.diskFullGuard.run(runSweep);
    return guarded.ok
      ? { deletedCount: guarded.value, stoppedOnDiskFull: false }
      : { deletedCount: 0, stoppedOnDiskFull: true };
  }
  return { deletedCount: await runSweep(), stoppedOnDiskFull: false };
}

/**
 * Evicts stale cached Calendar occurrence and event-detail rows for `eventId`
 * after an `upsert` delta: removes rows belonging to a previous calendar when
 * `calendarId` changed, and removes rows whose cached `etag` differs from `etag`.
 */
export async function pruneStaleCachedCalendarEvent(
  cache: CacheStore,
  eventId: string,
  options: {
    readonly calendarId?: string | null;
    readonly etag?: string | null;
    readonly priority?: CacheOperationPriority;
    readonly diskFullGuard?: DiskFullGuard;
  },
): Promise<{ readonly deletedCount: number; readonly stoppedOnDiskFull: boolean }> {
  const trimmedId = eventId.trim();
  const calendarId = (options.calendarId ?? '').trim();
  const etag = (options.etag ?? '').trim();
  if (!trimmedId || (!calendarId && !etag)) {
    return { deletedCount: 0, stoppedOnDiskFull: false };
  }
  if (options.diskFullGuard?.isDiskFull()) {
    return { deletedCount: 0, stoppedOnDiskFull: true };
  }

  const runTx = () =>
    cache.withTransaction(
      async (tx) => {
        let deleted = 0;
        if (calendarId) {
          const r1 = await tx.run(
            'DELETE FROM calendar_cached_occurrences WHERE event_id = ? AND calendar_id <> ?',
            [trimmedId, calendarId],
          );
          const r2 = await tx.run(
            'DELETE FROM calendar_cached_events WHERE event_id = ? AND calendar_id <> ?',
            [trimmedId, calendarId],
          );
          deleted += r1.changes + r2.changes;
        }
        if (etag) {
          const r3 = await tx.run(
            "DELETE FROM calendar_cached_occurrences WHERE event_id = ? AND COALESCE(etag, '') <> ?",
            [trimmedId, etag],
          );
          const r4 = await tx.run(
            "DELETE FROM calendar_cached_events WHERE event_id = ? AND COALESCE(etag, '') <> ?",
            [trimmedId, etag],
          );
          deleted += r3.changes + r4.changes;
        }
        return deleted;
      },
      { priority: options.priority ?? 'background' },
    );

  if (options.diskFullGuard) {
    const guarded = await options.diskFullGuard.run(runTx);
    return guarded.ok
      ? { deletedCount: guarded.value, stoppedOnDiskFull: false }
      : { deletedCount: 0, stoppedOnDiskFull: true };
  }
  return { deletedCount: await runTx(), stoppedOnDiskFull: false };
}

/**
 * Replaces cached Calendar occurrences overlapping `[rangeStartMs, rangeEndMs)`
 * using chunked generation-marker writes so foreground reads interleave cleanly
 * between chunks, deleted multi-day events overlapping the range are removed,
 * mid-refresh disk-full errors never wipe prior cached rows, and older past
 * events ending at or before `rangeStartMs` are NEVER evicted (ADR-0036).
 */
export async function replaceCachedCalendarOccurrencesInRange(
  cache: CacheStore,
  items: readonly CalendarCachedOccurrenceInput[],
  options: ReplaceCachedCalendarOccurrencesOptions,
): Promise<BulkWriteResult> {
  if (options.diskFullGuard?.isDiskFull()) {
    return { writtenCount: 0, stoppedOnDiskFull: true };
  }
  const rangeStart = Math.floor(options.rangeStartMs);
  const rangeEnd = Math.floor(options.rangeEndMs);
  const cachedAt = options.now ?? new Date().toISOString();
  const syncGeneration = nextSyncGeneration(cachedAt);
  const priority: CacheOperationPriority = options.priority ?? 'background';
  const calendarIdFilter = options.calendarId?.trim() || null;

  const upsertRes = await runChunkedBulkWrite(cache, items, options, (tx, chunk) =>
    upsertCalendarOccurrencesTx(tx, chunk, cachedAt, syncGeneration),
  );
  if (upsertRes.stoppedOnDiskFull) {
    return upsertRes;
  }

  const runSweep = () =>
    cache.withTransaction(
      async (tx) => {
        if (calendarIdFilter) {
          await tx.run(
            `DELETE FROM calendar_cached_occurrences
             WHERE calendar_id = ? AND start_ms < ? AND end_ms > ? AND sync_generation <> ?`,
            [calendarIdFilter, rangeEnd, rangeStart, syncGeneration],
          );
        } else {
          await tx.run(
            `DELETE FROM calendar_cached_occurrences
             WHERE start_ms < ? AND end_ms > ? AND sync_generation <> ?`,
            [rangeEnd, rangeStart, syncGeneration],
          );
        }
      },
      { priority },
    );

  if (options.diskFullGuard) {
    const guarded = await options.diskFullGuard.run(runSweep);
    if (!guarded.ok) {
      return { writtenCount: upsertRes.writtenCount, stoppedOnDiskFull: true };
    }
  } else {
    await runSweep();
  }

  return upsertRes;
}

/**
 * Lists every cached Calendar occurrence overlapping `[startMs, endMs)`.
 */
export async function listCachedCalendarOccurrences<TPayload = unknown>(
  cache: CacheStore,
  options: ListCachedCalendarOccurrencesOptions,
): Promise<CalendarCachedOccurrenceRecord<TPayload>[]> {
  const startMs = Math.floor(options.startMs);
  const endMs = Math.floor(options.endMs);
  const params: SqliteBindValue[] = [endMs, startMs];
  let calendarFilterSql = '';

  if (options.calendarIds !== undefined) {
    const ids = dedupeStrings(options.calendarIds);
    if (ids.length === 0) {
      return [];
    }
    calendarFilterSql = ` AND calendar_id IN (${ids.map(() => '?').join(', ')})`;
    params.push(...ids);
  }

  return cache.withDatabase(async (db) => {
    const rows = await db.getAll<RawCalendarCachedOccurrenceRow>(
      `SELECT occurrence_key, event_id, recurrence_id, calendar_id,
              start_iso, end_iso, start_ms, end_ms, all_day,
              payload_json, etag, cached_at
       FROM calendar_cached_occurrences
       WHERE start_ms < ? AND end_ms > ?${calendarFilterSql}
       ORDER BY start_ms ASC, event_id ASC, recurrence_id ASC`,
      params,
    );
    const out: CalendarCachedOccurrenceRecord<TPayload>[] = [];
    for (const row of rows) {
      const mapped = mapCalendarOccurrenceRow<TPayload>(row);
      if (mapped) {
        out.push(mapped);
      }
    }
    return out;
  });
}

export async function deleteCachedCalendarOccurrencesByEvent(
  cache: CacheStore,
  eventId: string,
  recurrenceId?: string | null,
): Promise<number> {
  const trimmed = eventId.trim();
  if (!trimmed) {
    return 0;
  }
  return cache.withTransaction(async (tx) => {
    if (recurrenceId !== undefined && recurrenceId !== null) {
      const res = await tx.run(
        'DELETE FROM calendar_cached_occurrences WHERE event_id = ? AND recurrence_id = ?',
        [trimmed, recurrenceId.trim()],
      );
      return res.changes;
    }
    const res = await tx.run('DELETE FROM calendar_cached_occurrences WHERE event_id = ?', [
      trimmed,
    ]);
    return res.changes;
  });
}

export async function deleteCachedCalendarOccurrencesByCalendar(
  cache: CacheStore,
  calendarId: string,
): Promise<number> {
  const trimmed = calendarId.trim();
  if (!trimmed) {
    return 0;
  }
  return cache.withTransaction(async (tx) => {
    const res = await tx.run('DELETE FROM calendar_cached_occurrences WHERE calendar_id = ?', [
      trimmed,
    ]);
    return res.changes;
  });
}

export interface CalendarCachedEventInput {
  readonly eventId: string;
  readonly recurrenceId?: string | null;
  readonly calendarId: string;
  readonly payload: unknown;
  readonly etag?: string | null;
}

export interface CalendarCachedEventRecord<TPayload = unknown> {
  readonly eventId: string;
  readonly recurrenceId: string;
  readonly calendarId: string;
  readonly payload: TPayload;
  readonly etag: string | null;
  readonly cachedAt: string;
}

interface RawCalendarCachedEventRow {
  readonly event_id: string;
  readonly recurrence_id: string;
  readonly calendar_id: string;
  readonly payload_json: string;
  readonly etag: string | null;
  readonly cached_at: string;
  readonly [key: string]: unknown;
}

export async function upsertCachedCalendarEvents(
  cache: CacheStore,
  items: readonly CalendarCachedEventInput[],
  options?: BulkWriteOptions,
): Promise<BulkWriteResult> {
  const cachedAt = options?.now ?? new Date().toISOString();

  return runChunkedBulkWrite(cache, items, options, async (tx, chunk) => {
    let count = 0;
    for (const item of chunk) {
      const eventId = item.eventId.trim();
      const calendarId = item.calendarId.trim();
      if (!eventId || !calendarId) {
        continue;
      }
      const recurrenceId = (item.recurrenceId ?? '').trim();
      await tx.run(
        `INSERT INTO calendar_cached_events (
          event_id,
          recurrence_id,
          calendar_id,
          payload_json,
          etag,
          cached_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(event_id, recurrence_id) DO UPDATE SET
          calendar_id = excluded.calendar_id,
          payload_json = excluded.payload_json,
          etag = excluded.etag,
          cached_at = excluded.cached_at`,
        [
          eventId,
          recurrenceId,
          calendarId,
          JSON.stringify(item.payload),
          item.etag ?? null,
          cachedAt,
        ],
      );
      count += 1;
    }
    return count;
  });
}

export async function getCachedCalendarEvent<TPayload = unknown>(
  cache: CacheStore,
  eventId: string,
  recurrenceId?: string | null,
): Promise<CalendarCachedEventRecord<TPayload> | null> {
  const trimmed = eventId.trim();
  if (!trimmed) {
    return null;
  }
  const recId = (recurrenceId ?? '').trim();
  return cache.withDatabase(async (db) => {
    const row = await db.getFirst<RawCalendarCachedEventRow>(
      `SELECT event_id, recurrence_id, calendar_id, payload_json, etag, cached_at
       FROM calendar_cached_events
       WHERE event_id = ? AND recurrence_id = ?`,
      [trimmed, recId],
    );
    if (!row) {
      return null;
    }
    const payload = safeJsonParse<TPayload>(row.payload_json);
    if (payload === null) {
      return null;
    }
    return {
      eventId: row.event_id,
      recurrenceId: row.recurrence_id,
      calendarId: row.calendar_id,
      payload,
      etag: row.etag ?? null,
      cachedAt: row.cached_at,
    };
  });
}

export async function deleteCachedCalendarEvent(
  cache: CacheStore,
  eventId: string,
  recurrenceId?: string | null,
): Promise<number> {
  const trimmed = eventId.trim();
  if (!trimmed) {
    return 0;
  }
  return cache.withTransaction(async (tx) => {
    if (recurrenceId !== undefined && recurrenceId !== null) {
      const res = await tx.run(
        'DELETE FROM calendar_cached_events WHERE event_id = ? AND recurrence_id = ?',
        [trimmed, recurrenceId.trim()],
      );
      return res.changes;
    }
    const res = await tx.run('DELETE FROM calendar_cached_events WHERE event_id = ?', [trimmed]);
    return res.changes;
  });
}

export async function deleteCachedCalendarEventsByCalendar(
  cache: CacheStore,
  calendarId: string,
): Promise<number> {
  const trimmed = calendarId.trim();
  if (!trimmed) {
    return 0;
  }
  return cache.withTransaction(async (tx) => {
    const res = await tx.run('DELETE FROM calendar_cached_events WHERE calendar_id = ?', [trimmed]);
    return res.changes;
  });
}

// -----------------------------------------------------------------------------
// Contacts bulk cache (`contacts_cached_items`)
// -----------------------------------------------------------------------------

export interface ContactCachedItemInput {
  readonly contactId: string;
  readonly addressBookId: string;
  readonly displayName?: string | null;
  readonly firstName?: string | null;
  readonly lastName?: string | null;
  readonly groupIds?: readonly string[];
  readonly summary: unknown;
  readonly detail?: unknown;
  readonly etag?: string | null;
}

export interface ContactCachedItemRecord<TSummary = unknown, TDetail = unknown> {
  readonly contactId: string;
  readonly addressBookId: string;
  readonly displayName: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly groupIds: readonly string[];
  readonly summary: TSummary;
  readonly detail: TDetail | null;
  readonly etag: string | null;
  readonly cachedAt: string;
}

export interface ListCachedContactsOptions {
  readonly addressBookId?: string;
  readonly groupId?: string;
  readonly sort?: 'first' | 'last';
  readonly limit?: number;
  readonly offset?: number;
}

interface RawContactCachedRow {
  readonly contact_id: string;
  readonly address_book_id: string;
  readonly display_name: string;
  readonly first_name: string;
  readonly last_name: string;
  readonly group_ids_json: string;
  readonly summary_json: string;
  readonly detail_json: string | null;
  readonly etag: string | null;
  readonly cached_at: string;
  readonly [key: string]: unknown;
}

function buildContactSortKeys(
  displayName: string,
  firstName: string,
  lastName: string,
): { readonly sortFirst: string; readonly sortLast: string } {
  const firstPrimary = (firstName || displayName || lastName).toLowerCase();
  const firstSecondary = (lastName || displayName).toLowerCase();
  const lastPrimary = (lastName || displayName || firstName).toLowerCase();
  const lastSecondary = (firstName || displayName).toLowerCase();
  return {
    sortFirst: `${firstPrimary}\u0000${firstSecondary}`,
    sortLast: `${lastPrimary}\u0000${lastSecondary}`,
  };
}

function mapContactCachedRow<TSummary, TDetail>(
  row: RawContactCachedRow,
): ContactCachedItemRecord<TSummary, TDetail> | null {
  const summary = safeJsonParse<TSummary>(row.summary_json);
  if (summary === null) {
    return null;
  }
  return {
    contactId: row.contact_id,
    addressBookId: row.address_book_id,
    displayName: row.display_name,
    firstName: row.first_name,
    lastName: row.last_name,
    groupIds: parseJsonStringArray(row.group_ids_json),
    summary,
    detail: safeJsonParse<TDetail>(row.detail_json),
    etag: row.etag ?? null,
    cachedAt: row.cached_at,
  };
}

/**
 * Upserts Contact summary and/or detail records into `contacts_cached_items`.
 * When `detail` is omitted, an existing `detail_json` is preserved ONLY if the
 * contact's `etag` is unchanged (or new `etag` is null), so stale details are
 * never served after a remote contact edit.
 */
export async function upsertCachedContacts(
  cache: CacheStore,
  items: readonly ContactCachedItemInput[],
  options?: BulkWriteOptions,
): Promise<BulkWriteResult> {
  const cachedAt = options?.now ?? new Date().toISOString();

  return runChunkedBulkWrite(cache, items, options, async (tx, chunk) => {
    let count = 0;
    for (const item of chunk) {
      const contactId = item.contactId.trim();
      const addressBookId = item.addressBookId.trim();
      if (!contactId || !addressBookId) {
        continue;
      }
      const displayName = (item.displayName ?? '').trim();
      const firstName = (item.firstName ?? '').trim();
      const lastName = (item.lastName ?? '').trim();
      const { sortFirst, sortLast } = buildContactSortKeys(displayName, firstName, lastName);
      const groupIds = dedupeStrings(item.groupIds ?? []);
      const hasExplicitGroups = item.groupIds !== undefined;
      const detailJson = item.detail !== undefined ? JSON.stringify(item.detail) : null;

      await tx.run(
        `INSERT INTO contacts_cached_items (
          contact_id,
          address_book_id,
          display_name,
          first_name,
          last_name,
          sort_first,
          sort_last,
          group_ids_json,
          summary_json,
          detail_json,
          etag,
          cached_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(contact_id) DO UPDATE SET
          address_book_id = excluded.address_book_id,
          display_name = excluded.display_name,
          first_name = excluded.first_name,
          last_name = excluded.last_name,
          sort_first = excluded.sort_first,
          sort_last = excluded.sort_last,
          group_ids_json = CASE
            WHEN ? = 1 THEN excluded.group_ids_json
            ELSE contacts_cached_items.group_ids_json
          END,
          summary_json = excluded.summary_json,
          detail_json = CASE
            WHEN excluded.detail_json IS NOT NULL THEN excluded.detail_json
            WHEN excluded.etag IS NOT NULL
              AND contacts_cached_items.etag IS NOT NULL
              AND excluded.etag = contacts_cached_items.etag
            THEN contacts_cached_items.detail_json
            ELSE NULL
          END,
          etag = excluded.etag,
          cached_at = excluded.cached_at`,
        [
          contactId,
          addressBookId,
          displayName,
          firstName,
          lastName,
          sortFirst,
          sortLast,
          JSON.stringify(groupIds),
          JSON.stringify(item.summary),
          detailJson,
          item.etag ?? null,
          cachedAt,
          hasExplicitGroups ? 1 : 0,
        ],
      );
      count += 1;
    }
    return count;
  });
}

export async function getCachedContact<TSummary = unknown, TDetail = unknown>(
  cache: CacheStore,
  contactId: string,
): Promise<ContactCachedItemRecord<TSummary, TDetail> | null> {
  const trimmed = contactId.trim();
  if (!trimmed) {
    return null;
  }
  return cache.withDatabase(async (db) => {
    const row = await db.getFirst<RawContactCachedRow>(
      `SELECT contact_id, address_book_id, display_name, first_name, last_name,
              group_ids_json, summary_json, detail_json, etag, cached_at
       FROM contacts_cached_items
       WHERE contact_id = ?`,
      [trimmed],
    );
    return row ? mapContactCachedRow<TSummary, TDetail>(row) : null;
  });
}

export async function listCachedContacts<TSummary = unknown, TDetail = unknown>(
  cache: CacheStore,
  options?: ListCachedContactsOptions,
): Promise<ContactCachedItemRecord<TSummary, TDetail>[]> {
  const whereClauses: string[] = [];
  const params: SqliteBindValue[] = [];

  if (options?.addressBookId?.trim()) {
    whereClauses.push('address_book_id = ?');
    params.push(options.addressBookId.trim());
  }
  const groupIdFilter = options?.groupId?.trim() || null;
  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  const sortCol = options?.sort === 'last' ? 'sort_last' : 'sort_first';
  const limit = normalizeOptionalLimit(options?.limit);
  const offset = normalizeOffset(options?.offset);

  return cache.withDatabase(async (db) => {
    if (!groupIdFilter) {
      const limitSql = limit !== null ? 'LIMIT ? OFFSET ?' : '';
      const queryParams = limit !== null ? [...params, limit, offset] : params;
      const rows = await db.getAll<RawContactCachedRow>(
        `SELECT contact_id, address_book_id, display_name, first_name, last_name,
                group_ids_json, summary_json, detail_json, etag, cached_at
         FROM contacts_cached_items
         ${whereSql}
         ORDER BY ${sortCol} ASC, contact_id ASC
         ${limitSql}`,
        queryParams,
      );
      const out: ContactCachedItemRecord<TSummary, TDetail>[] = [];
      for (const row of rows) {
        const mapped = mapContactCachedRow<TSummary, TDetail>(row);
        if (mapped) {
          out.push(mapped);
        }
      }
      return out;
    }

    const rows = await db.getAll<RawContactCachedRow>(
      `SELECT contact_id, address_book_id, display_name, first_name, last_name,
              group_ids_json, summary_json, detail_json, etag, cached_at
       FROM contacts_cached_items
       ${whereSql}
       ORDER BY ${sortCol} ASC, contact_id ASC`,
      params,
    );
    const matched: ContactCachedItemRecord<TSummary, TDetail>[] = [];
    let matchedCount = 0;
    for (const row of rows) {
      const groups = parseJsonStringArray(row.group_ids_json);
      if (!groups.includes(groupIdFilter)) {
        continue;
      }
      if (matchedCount < offset) {
        matchedCount += 1;
        continue;
      }
      if (limit !== null && matched.length >= limit) {
        break;
      }
      const mapped = mapContactCachedRow<TSummary, TDetail>(row);
      if (mapped) {
        matched.push(mapped);
        matchedCount += 1;
      }
    }
    return matched;
  });
}

export async function countCachedContacts(
  cache: CacheStore,
  addressBookId?: string,
): Promise<number> {
  return cache.withDatabase(async (db) => {
    const trimmed = addressBookId?.trim();
    const row = trimmed
      ? await db.getFirst<{ count: number }>(
          'SELECT COUNT(*) AS count FROM contacts_cached_items WHERE address_book_id = ?',
          [trimmed],
        )
      : await db.getFirst<{ count: number }>(
          'SELECT COUNT(*) AS count FROM contacts_cached_items',
        );
    return Number(row?.count ?? 0);
  });
}

export async function deleteCachedContacts(
  cache: CacheStore,
  contactIds: readonly string[],
): Promise<number> {
  const ids = dedupeStrings(contactIds);
  if (ids.length === 0) {
    return 0;
  }
  return cache.withTransaction(async (tx) => {
    let deleted = 0;
    for (const id of ids) {
      const res = await tx.run('DELETE FROM contacts_cached_items WHERE contact_id = ?', [id]);
      deleted += res.changes;
    }
    return deleted;
  });
}

export async function deleteCachedContactsByAddressBook(
  cache: CacheStore,
  addressBookId: string,
): Promise<number> {
  const trimmed = addressBookId.trim();
  if (!trimmed) {
    return 0;
  }
  return cache.withTransaction(async (tx) => {
    const res = await tx.run('DELETE FROM contacts_cached_items WHERE address_book_id = ?', [
      trimmed,
    ]);
    return res.changes;
  });
}

/**
 * Removes cached contacts not present in `observedContactIds` (optionally scoped
 * to one `addressBookId`), stopping cleanly on disk-full errors.
 */
export async function reconcileCachedContacts(
  cache: CacheStore,
  observedContactIds: readonly string[],
  options?: {
    readonly addressBookId?: string;
    /** When set, only removes stale rows whose `cached_at <= onlyAtOrBeforeCachedAt`, preserving contacts created mid-prefetch. */
    readonly onlyAtOrBeforeCachedAt?: string;
    readonly priority?: CacheOperationPriority;
    readonly diskFullGuard?: DiskFullGuard;
  },
): Promise<{ readonly deletedCount: number; readonly stoppedOnDiskFull: boolean }> {
  if (options?.diskFullGuard?.isDiskFull()) {
    return { deletedCount: 0, stoppedOnDiskFull: true };
  }
  const keepSet = new Set(dedupeStrings(observedContactIds));
  const bookId = options?.addressBookId?.trim() || null;
  const cutoffIso = options?.onlyAtOrBeforeCachedAt?.trim() || null;

  const runTx = () =>
    cache.withTransaction(
      async (tx) => {
        const whereClauses: string[] = [];
        const params: SqliteBindValue[] = [];
        if (bookId) {
          whereClauses.push('address_book_id = ?');
          params.push(bookId);
        }
        if (cutoffIso) {
          whereClauses.push('cached_at <= ?');
          params.push(cutoffIso);
        }
        const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
        const existingRows = await tx.getAll<{ readonly contact_id: string }>(
          `SELECT contact_id FROM contacts_cached_items ${whereSql}`,
          params,
        );

        let deleted = 0;
        for (const row of existingRows) {
          if (!keepSet.has(row.contact_id)) {
            const res = await tx.run('DELETE FROM contacts_cached_items WHERE contact_id = ?', [
              row.contact_id,
            ]);
            deleted += res.changes;
          }
        }
        return deleted;
      },
      { priority: options?.priority ?? 'background' },
    );

  if (options?.diskFullGuard) {
    const guarded = await options.diskFullGuard.run(runTx);
    return guarded.ok
      ? { deletedCount: guarded.value, stoppedOnDiskFull: false }
      : { deletedCount: 0, stoppedOnDiskFull: true };
  }
  return { deletedCount: await runTx(), stoppedOnDiskFull: false };
}

/**
 * Strips a deleted `groupId` from `group_ids_json` across `contacts_cached_items`.
 */
export async function removeGroupFromCachedContacts(
  cache: CacheStore,
  groupId: string,
  options?: {
    readonly priority?: CacheOperationPriority;
    readonly diskFullGuard?: DiskFullGuard;
  },
): Promise<{ readonly updatedCount: number; readonly stoppedOnDiskFull: boolean }> {
  const trimmed = groupId.trim();
  if (!trimmed) {
    return { updatedCount: 0, stoppedOnDiskFull: false };
  }
  if (options?.diskFullGuard?.isDiskFull()) {
    return { updatedCount: 0, stoppedOnDiskFull: true };
  }

  const runTx = () =>
    cache.withTransaction(
      async (tx) => {
        const rows = await tx.getAll<{
          readonly contact_id: string;
          readonly group_ids_json: string;
        }>("SELECT contact_id, group_ids_json FROM contacts_cached_items WHERE group_ids_json <> '[]'");
        let updated = 0;
        for (const row of rows) {
          const existing = parseJsonStringArray(row.group_ids_json);
          if (!existing.includes(trimmed)) {
            continue;
          }
          const next = existing.filter((id) => id !== trimmed);
          await tx.run(
            'UPDATE contacts_cached_items SET group_ids_json = ? WHERE contact_id = ?',
            [JSON.stringify(next), row.contact_id],
          );
          updated += 1;
        }
        return updated;
      },
      { priority: options?.priority ?? 'background' },
    );

  if (options?.diskFullGuard) {
    const guarded = await options.diskFullGuard.run(runTx);
    return guarded.ok
      ? { updatedCount: guarded.value, stoppedOnDiskFull: false }
      : { updatedCount: 0, stoppedOnDiskFull: true };
  }
  return { updatedCount: await runTx(), stoppedOnDiskFull: false };
}

/**
 * Reconciles membership of `groupId` across cached contacts (optionally scoped
 * to `addressBookId`) so filtering by Contact Group works offline.
 */
export async function setCachedContactGroupMembers(
  cache: CacheStore,
  groupId: string,
  memberContactIds: readonly string[],
  options?: {
    readonly addressBookId?: string;
    readonly priority?: CacheOperationPriority;
    readonly diskFullGuard?: DiskFullGuard;
  },
): Promise<{ readonly updatedCount: number; readonly stoppedOnDiskFull: boolean }> {
  const trimmedGroup = groupId.trim();
  if (!trimmedGroup) {
    return { updatedCount: 0, stoppedOnDiskFull: false };
  }
  if (options?.diskFullGuard?.isDiskFull()) {
    return { updatedCount: 0, stoppedOnDiskFull: true };
  }

  const memberSet = new Set(dedupeStrings(memberContactIds));
  const bookId = options?.addressBookId?.trim() || null;

  const runTx = () =>
    cache.withTransaction(
      async (tx) => {
        const rows = bookId
          ? await tx.getAll<{ readonly contact_id: string; readonly group_ids_json: string }>(
              'SELECT contact_id, group_ids_json FROM contacts_cached_items WHERE address_book_id = ?',
              [bookId],
            )
          : await tx.getAll<{ readonly contact_id: string; readonly group_ids_json: string }>(
              'SELECT contact_id, group_ids_json FROM contacts_cached_items',
            );

        let updated = 0;
        for (const row of rows) {
          const existing = parseJsonStringArray(row.group_ids_json);
          const hasGroup = existing.includes(trimmedGroup);
          const shouldHave = memberSet.has(row.contact_id);
          if (hasGroup === shouldHave) {
            continue;
          }
          const next = shouldHave
            ? dedupeStrings([...existing, trimmedGroup])
            : existing.filter((id) => id !== trimmedGroup);
          await tx.run(
            'UPDATE contacts_cached_items SET group_ids_json = ? WHERE contact_id = ?',
            [JSON.stringify(next), row.contact_id],
          );
          updated += 1;
        }
        return updated;
      },
      { priority: options?.priority ?? 'background' },
    );

  if (options?.diskFullGuard) {
    const guarded = await options.diskFullGuard.run(runTx);
    return guarded.ok
      ? { updatedCount: guarded.value, stoppedOnDiskFull: false }
      : { updatedCount: 0, stoppedOnDiskFull: true };
  }
  return { updatedCount: await runTx(), stoppedOnDiskFull: false };
}

// -----------------------------------------------------------------------------
// Drive bulk metadata cache (`drive_cached_items`)
// -----------------------------------------------------------------------------

export type DriveCachedSort = 'name' | 'modified' | 'size' | 'type';
export type DriveCachedOrder = 'asc' | 'desc';

export interface DriveCachedItemInput {
  readonly itemId: string;
  readonly parentId?: string | null;
  readonly kind: 'file' | 'folder';
  readonly name: string;
  readonly path: string;
  readonly mimeType?: string | null;
  readonly sizeBytes?: number;
  readonly starred?: boolean;
  readonly hidden?: boolean;
  readonly modifiedAt?: string | null;
  readonly modifiedMs?: number;
  readonly etag?: string | null;
  readonly writeEtag?: string | null;
  readonly item: unknown;
}

export interface DriveCachedItemRecord<TItem = unknown> {
  readonly itemId: string;
  readonly parentId: string | null;
  readonly kind: 'file' | 'folder';
  readonly name: string;
  readonly path: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly starred: boolean;
  readonly hidden: boolean;
  readonly modifiedAt: string;
  readonly modifiedMs: number;
  readonly etag: string | null;
  readonly writeEtag: string | null;
  readonly item: TItem;
  readonly cachedAt: string;
}

export interface ListCachedDriveChildrenOptions {
  readonly parentId?: string | null;
  readonly showHidden?: boolean;
  readonly foldersOnly?: boolean;
  readonly sort?: DriveCachedSort;
  readonly order?: DriveCachedOrder;
  readonly limit?: number;
  readonly offset?: number;
}

export interface DriveCachedFolderStats {
  readonly folderId: string;
  readonly itemCount: number;
  readonly hasSubfolders: boolean;
  readonly latestModifiedMs: number;
}

export interface DriveCachedBreadcrumb {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

interface RawDriveCachedRow {
  readonly item_id: string;
  readonly parent_id: string;
  readonly kind: 'file' | 'folder';
  readonly name: string;
  readonly path: string;
  readonly mime_type: string;
  readonly size_bytes: number;
  readonly starred: number;
  readonly hidden: number;
  readonly modified_at: string;
  readonly modified_ms: number;
  readonly etag: string | null;
  readonly write_etag: string | null;
  readonly item_json: string;
  readonly cached_at: string;
  readonly [key: string]: unknown;
}

function mapDriveCachedRow<TItem>(row: RawDriveCachedRow): DriveCachedItemRecord<TItem> | null {
  const item = safeJsonParse<TItem>(row.item_json);
  if (item === null) {
    return null;
  }
  return {
    itemId: row.item_id,
    parentId: row.parent_id ? row.parent_id : null,
    kind: row.kind,
    name: row.name,
    path: row.path,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    starred: row.starred === 1,
    hidden: row.hidden === 1,
    modifiedAt: row.modified_at,
    modifiedMs: Number(row.modified_ms),
    etag: row.etag ?? null,
    writeEtag: row.write_etag ?? null,
    item,
    cachedAt: row.cached_at,
  };
}

function driveOrderBySql(sort: DriveCachedSort, order: DriveCachedOrder): string {
  const dir = order === 'desc' ? 'DESC' : 'ASC';
  // Folders always appear before files in folder listings, matching Drive UX.
  const folderFirst = `CASE WHEN kind = 'folder' THEN 0 ELSE 1 END ASC`;
  switch (sort) {
    case 'modified':
      return `${folderFirst}, modified_ms ${dir}, name_lower ASC, item_id ASC`;
    case 'size':
      return `${folderFirst}, size_bytes ${dir}, name_lower ASC, item_id ASC`;
    case 'type':
      return `${folderFirst}, mime_type ${dir}, name_lower ASC, item_id ASC`;
    case 'name':
    default:
      return `${folderFirst}, name_lower ${dir}, item_id ASC`;
  }
}

async function upsertDriveItemsTx(
  tx: SqliteTransaction,
  items: readonly DriveCachedItemInput[],
  cachedAt: string,
  syncGeneration: string,
): Promise<number> {
  let count = 0;
  for (const entry of items) {
    const itemId = entry.itemId.trim();
    if (!itemId) {
      continue;
    }
    const parentId = (entry.parentId ?? '').trim();
    const name = entry.name.trim();
    const modifiedAt = (entry.modifiedAt ?? '').trim();
    const modifiedMs =
      entry.modifiedMs !== undefined && Number.isFinite(entry.modifiedMs)
        ? Math.floor(entry.modifiedMs)
        : parseTimestampMs(modifiedAt);
    const sizeBytes =
      entry.sizeBytes !== undefined && Number.isFinite(entry.sizeBytes)
        ? Math.max(0, Math.floor(entry.sizeBytes))
        : 0;

    await tx.run(
      `INSERT INTO drive_cached_items (
        item_id,
        parent_id,
        kind,
        name,
        name_lower,
        path,
        mime_type,
        size_bytes,
        starred,
        hidden,
        modified_at,
        modified_ms,
        etag,
        write_etag,
        sync_generation,
        item_json,
        cached_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(item_id) DO UPDATE SET
        parent_id = excluded.parent_id,
        kind = excluded.kind,
        name = excluded.name,
        name_lower = excluded.name_lower,
        path = excluded.path,
        mime_type = excluded.mime_type,
        size_bytes = excluded.size_bytes,
        starred = excluded.starred,
        hidden = excluded.hidden,
        modified_at = excluded.modified_at,
        modified_ms = excluded.modified_ms,
        etag = excluded.etag,
        write_etag = excluded.write_etag,
        sync_generation = excluded.sync_generation,
        item_json = excluded.item_json,
        cached_at = excluded.cached_at`,
      [
        itemId,
        parentId,
        entry.kind === 'folder' ? 'folder' : 'file',
        name,
        name.toLowerCase(),
        entry.path.trim(),
        (entry.mimeType ?? '').trim().toLowerCase(),
        sizeBytes,
        entry.starred ? 1 : 0,
        entry.hidden ? 1 : 0,
        modifiedAt,
        modifiedMs,
        entry.etag ?? null,
        entry.writeEtag ?? null,
        syncGeneration,
        JSON.stringify(entry.item),
        cachedAt,
      ],
    );
    count += 1;
  }
  return count;
}

export async function upsertCachedDriveItems(
  cache: CacheStore,
  items: readonly DriveCachedItemInput[],
  options?: BulkWriteOptions,
): Promise<BulkWriteResult> {
  const cachedAt = options?.now ?? new Date().toISOString();
  const syncGeneration = nextSyncGeneration(cachedAt);
  return runChunkedBulkWrite(cache, items, options, (tx, chunk) =>
    upsertDriveItemsTx(tx, chunk, cachedAt, syncGeneration),
  );
}

/**
 * Replaces the entire Drive metadata tree using chunked generation-marker writes
 * so foreground reads interleave cleanly between chunks and a mid-refresh
 * disk-full error never deletes the previously cached tree.
 */
export async function replaceCachedDriveTree(
  cache: CacheStore,
  items: readonly DriveCachedItemInput[],
  options?: BulkWriteOptions,
): Promise<BulkWriteResult> {
  if (options?.diskFullGuard?.isDiskFull()) {
    return { writtenCount: 0, stoppedOnDiskFull: true };
  }
  const cachedAt = options?.now ?? new Date().toISOString();
  const syncGeneration = nextSyncGeneration(cachedAt);
  const priority: CacheOperationPriority = options?.priority ?? 'background';

  const upsertRes = await runChunkedBulkWrite(cache, items, options, (tx, chunk) =>
    upsertDriveItemsTx(tx, chunk, cachedAt, syncGeneration),
  );
  if (upsertRes.stoppedOnDiskFull) {
    return upsertRes;
  }

  const runSweep = () =>
    cache.withTransaction(
      async (tx) => {
        await tx.run('DELETE FROM drive_cached_items WHERE sync_generation <> ?', [syncGeneration]);
      },
      { priority },
    );

  if (options?.diskFullGuard) {
    const guarded = await options.diskFullGuard.run(runSweep);
    if (!guarded.ok) {
      return { writtenCount: upsertRes.writtenCount, stoppedOnDiskFull: true };
    }
  } else {
    await runSweep();
  }

  return upsertRes;
}

export async function getCachedDriveItem<TItem = unknown>(
  cache: CacheStore,
  itemId: string,
): Promise<DriveCachedItemRecord<TItem> | null> {
  const trimmed = itemId.trim();
  if (!trimmed) {
    return null;
  }
  return cache.withDatabase(async (db) => {
    const row = await db.getFirst<RawDriveCachedRow>(
      `SELECT item_id, parent_id, kind, name, path, mime_type, size_bytes,
              starred, hidden, modified_at, modified_ms, etag, write_etag,
              item_json, cached_at
       FROM drive_cached_items
       WHERE item_id = ?`,
      [trimmed],
    );
    return row ? mapDriveCachedRow<TItem>(row) : null;
  });
}

export async function listCachedDriveChildren<TItem = unknown>(
  cache: CacheStore,
  options?: ListCachedDriveChildrenOptions,
): Promise<DriveCachedItemRecord<TItem>[]> {
  const parentId = (options?.parentId ?? '').trim();
  const whereClauses: string[] = ['parent_id = ?'];
  const params: SqliteBindValue[] = [parentId];

  if (!options?.showHidden) {
    whereClauses.push('hidden = 0');
  }
  if (options?.foldersOnly) {
    whereClauses.push("kind = 'folder'");
  }

  const orderBy = driveOrderBySql(options?.sort ?? 'name', options?.order ?? 'asc');
  const limit = normalizeOptionalLimit(options?.limit);
  const offset = normalizeOffset(options?.offset);
  const limitSql = limit !== null ? 'LIMIT ? OFFSET ?' : '';
  if (limit !== null) {
    params.push(limit, offset);
  }

  return cache.withDatabase(async (db) => {
    const rows = await db.getAll<RawDriveCachedRow>(
      `SELECT item_id, parent_id, kind, name, path, mime_type, size_bytes,
              starred, hidden, modified_at, modified_ms, etag, write_etag,
              item_json, cached_at
       FROM drive_cached_items
       WHERE ${whereClauses.join(' AND ')}
       ORDER BY ${orderBy}
       ${limitSql}`,
      params,
    );
    const out: DriveCachedItemRecord<TItem>[] = [];
    for (const row of rows) {
      const mapped = mapDriveCachedRow<TItem>(row);
      if (mapped) {
        out.push(mapped);
      }
    }
    return out;
  });
}

export async function listCachedDriveStarred<TItem = unknown>(
  cache: CacheStore,
  options?: {
    readonly showHidden?: boolean;
    readonly sort?: DriveCachedSort;
    readonly order?: DriveCachedOrder;
    readonly limit?: number;
    readonly offset?: number;
  },
): Promise<DriveCachedItemRecord<TItem>[]> {
  const whereClauses: string[] = ['starred = 1'];
  if (!options?.showHidden) {
    whereClauses.push('hidden = 0');
  }
  const orderBy = driveOrderBySql(options?.sort ?? 'name', options?.order ?? 'asc');
  const limit = normalizeOptionalLimit(options?.limit);
  const offset = normalizeOffset(options?.offset);
  const limitSql = limit !== null ? 'LIMIT ? OFFSET ?' : '';
  const params: SqliteBindValue[] = limit !== null ? [limit, offset] : [];

  return cache.withDatabase(async (db) => {
    const rows = await db.getAll<RawDriveCachedRow>(
      `SELECT item_id, parent_id, kind, name, path, mime_type, size_bytes,
              starred, hidden, modified_at, modified_ms, etag, write_etag,
              item_json, cached_at
       FROM drive_cached_items
       WHERE ${whereClauses.join(' AND ')}
       ORDER BY ${orderBy}
       ${limitSql}`,
      params,
    );
    const out: DriveCachedItemRecord<TItem>[] = [];
    for (const row of rows) {
      const mapped = mapDriveCachedRow<TItem>(row);
      if (mapped) {
        out.push(mapped);
      }
    }
    return out;
  });
}

export async function listCachedDriveRecent<TItem = unknown>(
  cache: CacheStore,
  options?: {
    readonly showHidden?: boolean;
    readonly limit?: number;
    readonly offset?: number;
  },
): Promise<DriveCachedItemRecord<TItem>[]> {
  const whereClauses: string[] = ["kind = 'file'"];
  if (!options?.showHidden) {
    whereClauses.push('hidden = 0');
  }
  const limit = normalizeOptionalLimit(options?.limit);
  const offset = normalizeOffset(options?.offset);
  const limitSql = limit !== null ? 'LIMIT ? OFFSET ?' : '';
  const params: SqliteBindValue[] = limit !== null ? [limit, offset] : [];

  return cache.withDatabase(async (db) => {
    const rows = await db.getAll<RawDriveCachedRow>(
      `SELECT item_id, parent_id, kind, name, path, mime_type, size_bytes,
              starred, hidden, modified_at, modified_ms, etag, write_etag,
              item_json, cached_at
       FROM drive_cached_items
       WHERE ${whereClauses.join(' AND ')}
       ORDER BY modified_ms DESC, item_id ASC
       ${limitSql}`,
      params,
    );
    const out: DriveCachedItemRecord<TItem>[] = [];
    for (const row of rows) {
      const mapped = mapDriveCachedRow<TItem>(row);
      if (mapped) {
        out.push(mapped);
      }
    }
    return out;
  });
}

/**
 * Walks `parent_id` pointers in `drive_cached_items` to build root-to-folder
 * breadcrumbs for instant offline folder navigation.
 */
export async function getCachedDriveBreadcrumbs(
  cache: CacheStore,
  folderId: string | null,
): Promise<DriveCachedBreadcrumb[]> {
  const startId = folderId?.trim();
  if (!startId) {
    return [];
  }
  return cache.withDatabase(async (db) => {
    const trail: DriveCachedBreadcrumb[] = [];
    const seen = new Set<string>();
    let currentId: string | null = startId;

    while (currentId && !seen.has(currentId) && trail.length < 64) {
      seen.add(currentId);
      const lookupId: string = currentId;
      const row = await db.getFirst<{
        readonly item_id: string;
        readonly parent_id: string;
        readonly name: string;
        readonly path: string;
      }>(
        'SELECT item_id, parent_id, name, path FROM drive_cached_items WHERE item_id = ?',
        [lookupId],
      );
      if (!row) {
        // Missing ancestor in a partial cache — never return a misleading
        // partial trail that looks anchored at Drive root.
        return [];
      }
      trail.push({ id: row.item_id, name: row.name, path: row.path });
      currentId = row.parent_id ? row.parent_id : null;
    }

    if (currentId !== null) {
      return [];
    }

    trail.reverse();
    return trail;
  });
}

/**
 * Derives per-folder `itemCount`, `hasSubfolders`, and `latestModifiedMs` from
 * `drive_cached_items`, matching `#1284`'s `recursive=true` contract where the
 * client computes direct-child counts from the cached tree.
 */
export async function getCachedDriveFolderStats(
  cache: CacheStore,
  folderIds: readonly string[],
  options?: { readonly showHidden?: boolean },
): Promise<ReadonlyMap<string, DriveCachedFolderStats>> {
  const ids = dedupeStrings(folderIds);
  if (ids.length === 0) {
    return new Map();
  }
  const hiddenClause = options?.showHidden ? '' : ' AND hidden = 0';

  return cache.withDatabase(async (db) => {
    const rows = await db.getAll<{
      readonly parent_id: string;
      readonly item_count: number;
      readonly subfolder_count: number;
      readonly latest_modified_ms: number;
    }>(
      `SELECT parent_id,
              COUNT(*) AS item_count,
              SUM(CASE WHEN kind = 'folder' THEN 1 ELSE 0 END) AS subfolder_count,
              COALESCE(MAX(modified_ms), 0) AS latest_modified_ms
       FROM drive_cached_items
       WHERE parent_id IN (${ids.map(() => '?').join(', ')})${hiddenClause}
       GROUP BY parent_id`,
      ids,
    );
    const stats = new Map<string, DriveCachedFolderStats>();
    for (const id of ids) {
      stats.set(id, {
        folderId: id,
        itemCount: 0,
        hasSubfolders: false,
        latestModifiedMs: 0,
      });
    }
    for (const row of rows) {
      stats.set(row.parent_id, {
        folderId: row.parent_id,
        itemCount: Number(row.item_count),
        hasSubfolders: Number(row.subfolder_count) > 0,
        latestModifiedMs: Number(row.latest_modified_ms),
      });
    }
    return stats;
  });
}

export async function deleteCachedDriveItems(
  cache: CacheStore,
  itemIds: readonly string[],
): Promise<number> {
  const ids = dedupeStrings(itemIds);
  if (ids.length === 0) {
    return 0;
  }
  return cache.withTransaction(async (tx) => {
    let deleted = 0;
    for (const id of ids) {
      const res = await tx.run('DELETE FROM drive_cached_items WHERE item_id = ?', [id]);
      deleted += res.changes;
    }
    return deleted;
  });
}

/**
 * Reconciles `drive_cached_items` after a completed full-tree sync, deleting rows
 * absent from `observedItemIds`. When `onlyAtOrBeforeCachedAt` is supplied, rows
 * written concurrently after the sync started (`cached_at > onlyAtOrBeforeCachedAt`)
 * are preserved untouched. Returns every deleted `item_id` so callers can also evict
 * swept items from `drive_search_items` FTS5.
 */
export async function reconcileCachedDriveTree(
  cache: CacheStore,
  observedItemIds: readonly string[],
  options?: {
    readonly onlyAtOrBeforeCachedAt?: string;
    readonly priority?: CacheOperationPriority;
    readonly diskFullGuard?: DiskFullGuard;
  },
): Promise<{
  readonly deletedCount: number;
  readonly deletedIds: readonly string[];
  readonly stoppedOnDiskFull: boolean;
}> {
  if (options?.diskFullGuard?.isDiskFull()) {
    return { deletedCount: 0, deletedIds: [], stoppedOnDiskFull: true };
  }
  const keepSet = new Set(dedupeStrings(observedItemIds));
  const cutoffIso = options?.onlyAtOrBeforeCachedAt?.trim() || null;

  const runTx = () =>
    cache.withTransaction(
      async (tx) => {
        const existingRows = cutoffIso
          ? await tx.getAll<{ readonly item_id: string }>(
              'SELECT item_id FROM drive_cached_items WHERE cached_at <= ?',
              [cutoffIso],
            )
          : await tx.getAll<{ readonly item_id: string }>(
              'SELECT item_id FROM drive_cached_items',
            );

        const deletedIds: string[] = [];
        let deletedCount = 0;
        for (const row of existingRows) {
          if (!keepSet.has(row.item_id)) {
            const res = await tx.run('DELETE FROM drive_cached_items WHERE item_id = ?', [
              row.item_id,
            ]);
            if (res.changes > 0) {
              deletedCount += res.changes;
              deletedIds.push(row.item_id);
            }
          }
        }
        return { deletedCount, deletedIds };
      },
      { priority: options?.priority ?? 'background' },
    );

  if (options?.diskFullGuard) {
    const guarded = await options.diskFullGuard.run(runTx);
    return guarded.ok
      ? { ...guarded.value, stoppedOnDiskFull: false }
      : { deletedCount: 0, deletedIds: [], stoppedOnDiskFull: true };
  }
  const res = await runTx();
  return { ...res, stoppedOnDiskFull: false };
}

/**
 * Deletes a Drive item and every descendant nested under it (by `parent_id` or
 * normalized path prefix) when a folder is deleted or moved to Trash.
 */
export async function deleteCachedDriveSubtree(
  cache: CacheStore,
  itemId: string,
  pathPrefix?: string | null,
): Promise<number> {
  const trimmedId = itemId.trim();
  if (!trimmedId) {
    return 0;
  }
  return cache.withTransaction(async (tx) => {
    let resolvedPath = (pathPrefix ?? '').trim().replace(/\/+$/u, '');
    if (!resolvedPath) {
      const existing = await tx.getFirst<{ readonly path: string }>(
        'SELECT path FROM drive_cached_items WHERE item_id = ?',
        [trimmedId],
      );
      resolvedPath = (existing?.path ?? '').trim().replace(/\/+$/u, '');
    }

    if (resolvedPath) {
      const prefixWithSlash = `${resolvedPath}/`;
      const res = await tx.run(
        `DELETE FROM drive_cached_items
         WHERE item_id = ?
            OR parent_id = ?
            OR substr(path, 1, length(?)) = ?`,
        [trimmedId, trimmedId, prefixWithSlash, prefixWithSlash],
      );
      return res.changes;
    }

    // Folder row is absent and no pathPrefix was supplied: walk descendants via
    // `parent_id` BFS so nested grandchildren are still cleaned up.
    const toDelete = new Set<string>([trimmedId]);
    let frontier: string[] = [trimmedId];
    while (frontier.length > 0) {
      const children = await tx.getAll<{ readonly item_id: string }>(
        `SELECT item_id FROM drive_cached_items WHERE parent_id IN (${frontier.map(() => '?').join(', ')})`,
        frontier,
      );
      const nextFrontier: string[] = [];
      for (const child of children) {
        if (!toDelete.has(child.item_id)) {
          toDelete.add(child.item_id);
          nextFrontier.push(child.item_id);
        }
      }
      frontier = nextFrontier;
    }

    let totalDeleted = 0;
    for (const id of toDelete) {
      const res = await tx.run('DELETE FROM drive_cached_items WHERE item_id = ?', [id]);
      totalDeleted += res.changes;
    }
    return totalDeleted;
  });
}
