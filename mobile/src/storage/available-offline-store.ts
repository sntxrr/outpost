import type { DurableStore } from './durable-db';
import type { SqliteBindValue, SqliteQueryExecutor } from './types';

/**
 * Durable `Available Offline` store over `durable.db` (ADR-0036):
 * - `available_offline_marks`: the files and folders the User marked (v2)
 * - `available_offline_files`: the per-file inventory under each mark (v5)
 * - `download_jobs`: the OS-background download queue behind Transfers (v5)
 *
 * Marks and their bytes live in the durable tier, so clearing the automatic
 * cache or rebuilding `cache.db` never removes them. Only the User (or a full
 * sign-out wipe) does.
 */

export type AvailableOfflineItemKind = 'file' | 'folder';

export type AvailableOfflineFileSyncStatus =
  'pending' | 'downloading' | 'synced' | 'stale' | 'failed';

export type DownloadJobStatus =
  | 'queued'
  | 'downloading'
  | 'paused'
  | 'waiting_wifi'
  | 'needs_retry'
  | 'cancelled'
  | 'failed'
  | 'completed';

/** Download job statuses that still own the item (at most one per item). */
export const ACTIVE_DOWNLOAD_JOB_STATUSES: readonly DownloadJobStatus[] = [
  'queued',
  'downloading',
  'paused',
  'waiting_wifi',
  'needs_retry',
];

export interface AvailableOfflineMark {
  readonly itemId: string;
  readonly itemKind: AvailableOfflineItemKind;
  readonly localRelPath: string | null;
  readonly etag: string | null;
  readonly markedAt: string;
  readonly syncedAt: string | null;
}

export interface UpsertAvailableOfflineMarkInput {
  readonly itemId: string;
  readonly itemKind: AvailableOfflineItemKind;
  readonly localRelPath?: string | null;
  readonly etag?: string | null;
}

export interface AvailableOfflineFile {
  readonly markItemId: string;
  readonly itemId: string;
  readonly localRelPath: string;
  readonly contentEtag: string | null;
  readonly byteSize: number;
  readonly syncStatus: AvailableOfflineFileSyncStatus;
  readonly updatedAt: string;
}

export interface UpsertAvailableOfflineFileInput {
  readonly markItemId: string;
  readonly itemId: string;
  readonly localRelPath: string;
  readonly contentEtag?: string | null;
  readonly byteSize?: number;
  readonly syncStatus?: AvailableOfflineFileSyncStatus;
}

export interface DownloadJob {
  readonly id: string;
  readonly markItemId: string;
  readonly itemId: string;
  readonly localRelPath: string;
  readonly contentEtag: string | null;
  readonly byteSize: number;
  readonly bytesDownloaded: number;
  readonly status: DownloadJobStatus;
  readonly nativeTaskId: string | null;
  readonly attemptCount: number;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EnqueueDownloadJobInput {
  readonly id: string;
  readonly markItemId: string;
  readonly itemId: string;
  readonly localRelPath: string;
  readonly contentEtag?: string | null;
  readonly byteSize?: number;
  readonly status?: Extract<DownloadJobStatus, 'queued' | 'waiting_wifi'>;
}

export interface UpdateDownloadJobPatch {
  readonly status?: DownloadJobStatus;
  readonly bytesDownloaded?: number;
  readonly nativeTaskId?: string | null;
  readonly attemptCount?: number;
  readonly lastError?: string | null;
  readonly contentEtag?: string | null;
}

export interface RemoveAvailableOfflineMarkResult {
  readonly removed: boolean;
  /**
   * Local paths whose bytes no other mark still covers. The caller deletes
   * these files; paths still covered by an overlapping mark are kept.
   */
  readonly orphanedLocalRelPaths: readonly string[];
}

export interface DurableAvailableOfflineStore {
  upsertMark(input: UpsertAvailableOfflineMarkInput): Promise<AvailableOfflineMark>;
  getMark(itemId: string): Promise<AvailableOfflineMark | null>;
  listMarks(): Promise<AvailableOfflineMark[]>;
  markSynced(itemId: string, options?: { readonly etag?: string | null }): Promise<boolean>;
  removeMark(itemId: string): Promise<RemoveAvailableOfflineMarkResult>;
  /** `true` when the item is marked itself or sits under any marked folder. */
  isAvailableOffline(itemId: string): Promise<boolean>;

  upsertFile(input: UpsertAvailableOfflineFileInput): Promise<AvailableOfflineFile>;
  listFiles(markItemId?: string): Promise<AvailableOfflineFile[]>;
  listFilesForItem(itemId: string): Promise<AvailableOfflineFile[]>;
  /** Removes one file from one mark (e.g. moved out of a marked folder). */
  removeFile(markItemId: string, itemId: string): Promise<RemoveAvailableOfflineMarkResult>;
  totalOfflineBytes(): Promise<number>;

  /** Returns the existing live job for the item instead of queueing a duplicate. */
  enqueueDownloadJob(input: EnqueueDownloadJobInput): Promise<DownloadJob>;
  getDownloadJob(id: string): Promise<DownloadJob | null>;
  getActiveDownloadJobForItem(itemId: string): Promise<DownloadJob | null>;
  listDownloadJobs(filter?: {
    readonly status?: DownloadJobStatus | readonly DownloadJobStatus[];
  }): Promise<DownloadJob[]>;
  updateDownloadJob(id: string, patch: UpdateDownloadJobPatch): Promise<DownloadJob | null>;
  removeDownloadJob(id: string): Promise<boolean>;
}

export interface CreateDurableAvailableOfflineStoreOptions {
  readonly durableStore: DurableStore;
  readonly now?: () => string;
}

interface RawMarkRow {
  readonly item_id: string;
  readonly item_kind: AvailableOfflineItemKind;
  readonly local_rel_path: string | null;
  readonly etag: string | null;
  readonly marked_at: string;
  readonly synced_at: string | null;
  readonly [key: string]: unknown;
}

interface RawFileRow {
  readonly mark_item_id: string;
  readonly item_id: string;
  readonly local_rel_path: string;
  readonly content_etag: string | null;
  readonly byte_size: number;
  readonly sync_status: AvailableOfflineFileSyncStatus;
  readonly updated_at: string;
  readonly [key: string]: unknown;
}

interface RawDownloadJobRow {
  readonly id: string;
  readonly mark_item_id: string;
  readonly item_id: string;
  readonly local_rel_path: string;
  readonly content_etag: string | null;
  readonly byte_size: number;
  readonly bytes_downloaded: number;
  readonly status: DownloadJobStatus;
  readonly native_task_id: string | null;
  readonly attempt_count: number;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly [key: string]: unknown;
}

const MARK_COLUMNS = 'item_id, item_kind, local_rel_path, etag, marked_at, synced_at';
const FILE_COLUMNS =
  'mark_item_id, item_id, local_rel_path, content_etag, byte_size, sync_status, updated_at';
const JOB_COLUMNS = `
  id, mark_item_id, item_id, local_rel_path, content_etag, byte_size, bytes_downloaded,
  status, native_task_id, attempt_count, last_error, created_at, updated_at
`;
const ACTIVE_STATUS_SQL = ACTIVE_DOWNLOAD_JOB_STATUSES.map((status) => `'${status}'`).join(', ');

function decodeMark(row: RawMarkRow): AvailableOfflineMark {
  return {
    itemId: row.item_id,
    itemKind: row.item_kind,
    localRelPath: row.local_rel_path ?? null,
    etag: row.etag ?? null,
    markedAt: row.marked_at,
    syncedAt: row.synced_at ?? null,
  };
}

function decodeFile(row: RawFileRow): AvailableOfflineFile {
  return {
    markItemId: row.mark_item_id,
    itemId: row.item_id,
    localRelPath: row.local_rel_path,
    contentEtag: row.content_etag ?? null,
    byteSize: Number(row.byte_size),
    syncStatus: row.sync_status,
    updatedAt: row.updated_at,
  };
}

function decodeJob(row: RawDownloadJobRow): DownloadJob {
  return {
    id: row.id,
    markItemId: row.mark_item_id,
    itemId: row.item_id,
    localRelPath: row.local_rel_path,
    contentEtag: row.content_etag ?? null,
    byteSize: Number(row.byte_size),
    bytesDownloaded: Number(row.bytes_downloaded),
    status: row.status,
    nativeTaskId: row.native_task_id ?? null,
    attemptCount: Number(row.attempt_count),
    lastError: row.last_error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function requireNonEmpty(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label} must not be empty`);
  }
  return trimmed;
}

function requireByteCount(value: number | undefined, label: string): number {
  const bytes = value ?? 0;
  if (!Number.isInteger(bytes) || bytes < 0) {
    throw new Error(`${label} must be a non-negative integer (got ${bytes})`);
  }
  return bytes;
}

/**
 * Of the given candidate files, returns the local paths no remaining
 * `available_offline_files` row still points at.
 */
/**
 * Overlapping marks share one live download per item. Before `leavingMarkItemId` stops
 * covering an item, hand its active download to another mark that still covers the item,
 * so the file keeps downloading. Jobs with no surviving mark are left for the caller.
 */
async function rehomeActiveDownloadJobs(
  tx: SqliteQueryExecutor,
  leavingMarkItemId: string,
  itemId: string | null,
  timestamp: string,
): Promise<void> {
  const jobs = await tx.getAll<{ id: string; item_id: string }>(
    `SELECT id, item_id FROM download_jobs
     WHERE mark_item_id = ? AND status IN (${ACTIVE_STATUS_SQL})${itemId === null ? '' : ' AND item_id = ?'}`,
    itemId === null ? [leavingMarkItemId] : [leavingMarkItemId, itemId],
  );
  for (const job of jobs) {
    const survivor = await tx.getFirst<{ mark_item_id: string }>(
      `SELECT mark_item_id FROM available_offline_files
       WHERE item_id = ? AND mark_item_id <> ?
       UNION ALL
       SELECT item_id AS mark_item_id FROM available_offline_marks
       WHERE item_id = ? AND item_id <> ?
       LIMIT 1`,
      [job.item_id, leavingMarkItemId, job.item_id, leavingMarkItemId],
    );
    if (survivor) {
      await tx.run('UPDATE download_jobs SET mark_item_id = ?, updated_at = ? WHERE id = ?', [
        survivor.mark_item_id,
        timestamp,
        job.id,
      ]);
    }
  }
}

async function findOrphanedPaths(
  tx: SqliteQueryExecutor,
  candidates: readonly RawFileRow[],
  extraPaths: readonly (string | null)[] = [],
): Promise<string[]> {
  const orphaned = new Set<string>();
  const paths = [...candidates.map((row) => row.local_rel_path), ...extraPaths].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  for (const localPath of paths) {
    const stillUsed = await tx.getFirst<{ found: number }>(
      `SELECT 1 AS found FROM available_offline_files WHERE local_rel_path = ?
       UNION ALL
       SELECT 1 AS found FROM available_offline_marks WHERE local_rel_path = ?
       LIMIT 1`,
      [localPath, localPath],
    );
    if (!stillUsed) {
      orphaned.add(localPath);
    }
  }
  return [...orphaned].sort();
}

export function createDurableAvailableOfflineStore(
  options: CreateDurableAvailableOfflineStoreOptions,
): DurableAvailableOfflineStore {
  const db = options.durableStore.db;
  const now = options.now ?? (() => new Date().toISOString());

  async function getMark(itemId: string): Promise<AvailableOfflineMark | null> {
    const row = await db.getFirst<RawMarkRow>(
      `SELECT ${MARK_COLUMNS} FROM available_offline_marks WHERE item_id = ?`,
      [itemId.trim()],
    );
    return row ? decodeMark(row) : null;
  }

  async function getDownloadJob(id: string): Promise<DownloadJob | null> {
    const row = await db.getFirst<RawDownloadJobRow>(
      `SELECT ${JOB_COLUMNS} FROM download_jobs WHERE id = ?`,
      [id.trim()],
    );
    return row ? decodeJob(row) : null;
  }

  async function getActiveDownloadJobForItem(itemId: string): Promise<DownloadJob | null> {
    const row = await db.getFirst<RawDownloadJobRow>(
      `SELECT ${JOB_COLUMNS} FROM download_jobs
       WHERE item_id = ? AND status IN (${ACTIVE_STATUS_SQL})`,
      [itemId.trim()],
    );
    return row ? decodeJob(row) : null;
  }

  return {
    async upsertMark(input) {
      const itemId = requireNonEmpty(input.itemId, 'upsertMark itemId');
      const timestamp = now();
      return db.transaction(async (tx) => {
        await tx.run(
          `INSERT INTO available_offline_marks (${MARK_COLUMNS})
           VALUES (?, ?, ?, ?, ?, NULL)
           ON CONFLICT (item_id) DO UPDATE SET
             item_kind = excluded.item_kind,
             local_rel_path = COALESCE(excluded.local_rel_path, available_offline_marks.local_rel_path),
             etag = COALESCE(excluded.etag, available_offline_marks.etag)`,
          [itemId, input.itemKind, input.localRelPath ?? null, input.etag ?? null, timestamp],
        );
        const row = await tx.getFirst<RawMarkRow>(
          `SELECT ${MARK_COLUMNS} FROM available_offline_marks WHERE item_id = ?`,
          [itemId],
        );
        if (!row) {
          throw new Error(`Failed to read upserted available_offline_marks row: ${itemId}`);
        }
        return decodeMark(row);
      });
    },

    getMark,

    async listMarks() {
      const rows = await db.getAll<RawMarkRow>(
        `SELECT ${MARK_COLUMNS} FROM available_offline_marks ORDER BY marked_at ASC, item_id ASC`,
      );
      return rows.map(decodeMark);
    },

    async markSynced(itemId, opts = {}) {
      const res = await db.run(
        `UPDATE available_offline_marks
         SET synced_at = ?, etag = COALESCE(?, etag)
         WHERE item_id = ?`,
        [now(), opts.etag ?? null, itemId.trim()],
      );
      return res.changes > 0;
    },

    async removeMark(itemId) {
      const clean = itemId.trim();
      return db.transaction(async (tx) => {
        const mark = await tx.getFirst<RawMarkRow>(
          `SELECT ${MARK_COLUMNS} FROM available_offline_marks WHERE item_id = ?`,
          [clean],
        );
        if (!mark) {
          return { removed: false, orphanedLocalRelPaths: [] };
        }
        const files = await tx.getAll<RawFileRow>(
          `SELECT ${FILE_COLUMNS} FROM available_offline_files WHERE mark_item_id = ?`,
          [clean],
        );
        // Downloads another mark still needs move to that mark; ON DELETE CASCADE then
        // removes this mark's inventory rows and its remaining download jobs.
        await rehomeActiveDownloadJobs(tx, clean, null, now());
        await tx.run('DELETE FROM available_offline_marks WHERE item_id = ?', [clean]);
        return {
          removed: true,
          orphanedLocalRelPaths: await findOrphanedPaths(tx, files, [mark.local_rel_path]),
        };
      });
    },

    async isAvailableOffline(itemId) {
      const clean = itemId.trim();
      const row = await db.getFirst<{ found: number }>(
        `SELECT 1 AS found FROM available_offline_marks WHERE item_id = ?
         UNION ALL
         SELECT 1 AS found FROM available_offline_files WHERE item_id = ?
         LIMIT 1`,
        [clean, clean],
      );
      return row !== null;
    },

    async upsertFile(input) {
      const markItemId = requireNonEmpty(input.markItemId, 'upsertFile markItemId');
      const itemId = requireNonEmpty(input.itemId, 'upsertFile itemId');
      const localRelPath = requireNonEmpty(input.localRelPath, 'upsertFile localRelPath');
      const byteSize = requireByteCount(input.byteSize, 'upsertFile byteSize');
      const timestamp = now();
      return db.transaction(async (tx) => {
        await tx.run(
          `INSERT INTO available_offline_files (${FILE_COLUMNS})
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (mark_item_id, item_id) DO UPDATE SET
             local_rel_path = excluded.local_rel_path,
             content_etag = excluded.content_etag,
             byte_size = excluded.byte_size,
             sync_status = excluded.sync_status,
             updated_at = excluded.updated_at`,
          [
            markItemId,
            itemId,
            localRelPath,
            input.contentEtag ?? null,
            byteSize,
            input.syncStatus ?? 'pending',
            timestamp,
          ],
        );
        const row = await tx.getFirst<RawFileRow>(
          `SELECT ${FILE_COLUMNS} FROM available_offline_files WHERE mark_item_id = ? AND item_id = ?`,
          [markItemId, itemId],
        );
        if (!row) {
          throw new Error(`Failed to read upserted available_offline_files row: ${itemId}`);
        }
        return decodeFile(row);
      });
    },

    async listFiles(markItemId) {
      const rows = markItemId
        ? await db.getAll<RawFileRow>(
            `SELECT ${FILE_COLUMNS} FROM available_offline_files
             WHERE mark_item_id = ? ORDER BY local_rel_path ASC`,
            [markItemId.trim()],
          )
        : await db.getAll<RawFileRow>(
            `SELECT ${FILE_COLUMNS} FROM available_offline_files
             ORDER BY mark_item_id ASC, local_rel_path ASC`,
          );
      return rows.map(decodeFile);
    },

    async listFilesForItem(itemId) {
      const rows = await db.getAll<RawFileRow>(
        `SELECT ${FILE_COLUMNS} FROM available_offline_files
         WHERE item_id = ? ORDER BY mark_item_id ASC`,
        [itemId.trim()],
      );
      return rows.map(decodeFile);
    },

    async removeFile(markItemId, itemId) {
      return db.transaction(async (tx) => {
        const row = await tx.getFirst<RawFileRow>(
          `SELECT ${FILE_COLUMNS} FROM available_offline_files WHERE mark_item_id = ? AND item_id = ?`,
          [markItemId.trim(), itemId.trim()],
        );
        if (!row) {
          return { removed: false, orphanedLocalRelPaths: [] };
        }
        await tx.run('DELETE FROM available_offline_files WHERE mark_item_id = ? AND item_id = ?', [
          row.mark_item_id,
          row.item_id,
        ]);
        const timestamp = now();
        await rehomeActiveDownloadJobs(tx, row.mark_item_id, row.item_id, timestamp);
        await tx.run(
          `UPDATE download_jobs SET status = 'cancelled', updated_at = ?
           WHERE mark_item_id = ? AND item_id = ? AND status IN (${ACTIVE_STATUS_SQL})`,
          [timestamp, row.mark_item_id, row.item_id],
        );
        return {
          removed: true,
          orphanedLocalRelPaths: await findOrphanedPaths(tx, [row]),
        };
      });
    },

    async totalOfflineBytes() {
      // A file under overlapping marks is stored once on disk, so count each path once.
      // Stale files keep their old bytes on disk until the refresh replaces them.
      const row = await db.getFirst<{ total: number | null }>(
        `SELECT SUM(byte_size) AS total FROM (
           SELECT local_rel_path, MAX(byte_size) AS byte_size
           FROM available_offline_files
           WHERE sync_status IN ('synced', 'stale')
           GROUP BY local_rel_path
         )`,
      );
      return Number(row?.total ?? 0);
    },

    async enqueueDownloadJob(input) {
      const id = requireNonEmpty(input.id, 'enqueueDownloadJob id');
      const markItemId = requireNonEmpty(input.markItemId, 'enqueueDownloadJob markItemId');
      const itemId = requireNonEmpty(input.itemId, 'enqueueDownloadJob itemId');
      const localRelPath = requireNonEmpty(input.localRelPath, 'enqueueDownloadJob localRelPath');
      const byteSize = requireByteCount(input.byteSize, 'enqueueDownloadJob byteSize');
      const timestamp = now();
      return db.transaction(async (tx) => {
        const active = await tx.getFirst<RawDownloadJobRow>(
          `SELECT ${JOB_COLUMNS} FROM download_jobs
           WHERE item_id = ? AND status IN (${ACTIVE_STATUS_SQL})`,
          [itemId],
        );
        if (active) {
          return decodeJob(active);
        }
        await tx.run(
          `INSERT INTO download_jobs (${JOB_COLUMNS})
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL, 0, NULL, ?, ?)`,
          [
            id,
            markItemId,
            itemId,
            localRelPath,
            input.contentEtag ?? null,
            byteSize,
            input.status ?? 'queued',
            timestamp,
            timestamp,
          ],
        );
        const row = await tx.getFirst<RawDownloadJobRow>(
          `SELECT ${JOB_COLUMNS} FROM download_jobs WHERE id = ?`,
          [id],
        );
        if (!row) {
          throw new Error(`Failed to read inserted download_jobs row: ${id}`);
        }
        return decodeJob(row);
      });
    },

    getDownloadJob,
    getActiveDownloadJobForItem,

    async listDownloadJobs(filter = {}) {
      const statuses =
        filter.status === undefined
          ? null
          : Array.isArray(filter.status)
            ? (filter.status as readonly DownloadJobStatus[])
            : [filter.status as DownloadJobStatus];
      if (statuses && statuses.length === 0) {
        return [];
      }
      const where = statuses ? `WHERE status IN (${statuses.map(() => '?').join(', ')})` : '';
      const rows = await db.getAll<RawDownloadJobRow>(
        `SELECT ${JOB_COLUMNS} FROM download_jobs ${where} ORDER BY created_at ASC, id ASC`,
        statuses ?? [],
      );
      return rows.map(decodeJob);
    },

    async updateDownloadJob(id, patch) {
      const assignments: string[] = [];
      const params: SqliteBindValue[] = [];
      if (patch.status !== undefined) {
        assignments.push('status = ?');
        params.push(patch.status);
      }
      if (patch.bytesDownloaded !== undefined) {
        assignments.push('bytes_downloaded = ?');
        params.push(requireByteCount(patch.bytesDownloaded, 'updateDownloadJob bytesDownloaded'));
      }
      if (patch.nativeTaskId !== undefined) {
        assignments.push('native_task_id = ?');
        params.push(patch.nativeTaskId);
      }
      if (patch.attemptCount !== undefined) {
        assignments.push('attempt_count = ?');
        params.push(patch.attemptCount);
      }
      if (patch.lastError !== undefined) {
        assignments.push('last_error = ?');
        params.push(patch.lastError);
      }
      if (patch.contentEtag !== undefined) {
        assignments.push('content_etag = ?');
        params.push(patch.contentEtag);
      }
      assignments.push('updated_at = ?');
      params.push(now(), id.trim());
      const res = await db.run(
        `UPDATE download_jobs SET ${assignments.join(', ')} WHERE id = ?`,
        params,
      );
      return res.changes > 0 ? getDownloadJob(id) : null;
    },

    async removeDownloadJob(id) {
      const res = await db.run('DELETE FROM download_jobs WHERE id = ?', [id.trim()]);
      return res.changes > 0;
    },
  };
}
