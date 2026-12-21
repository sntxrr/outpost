import type { DurableStore } from './durable-db';
import type { SqliteBindValue } from './types';

/**
 * Durable Drive upload queue over `durable.db` v5 (`upload_jobs`, ADR-0036).
 * Tracks both simple foreground uploads (`<=5 MiB`) and native `outpost-tus`
 * background uploads (`>5 MiB`), including Wi-Fi holds, `409` collision prompts
 * with `WriteETag`, and 24-hour `tus` session recovery.
 */

export type UploadJobStatus =
  | 'queued'
  | 'uploading'
  | 'paused'
  | 'waiting_wifi'
  | 'collision'
  | 'needs_retry'
  | 'cancelled'
  | 'failed'
  | 'completed';

export type UploadJobTier = 'simple' | 'tus';

export type UploadJobCollisionPolicy = 'create_only' | 'keep_both' | 'replace';

export const ACTIVE_UPLOAD_JOB_STATUSES: readonly UploadJobStatus[] = [
  'queued',
  'uploading',
  'paused',
  'waiting_wifi',
  'collision',
  'needs_retry',
];

export interface UploadJob {
  readonly id: string;
  readonly localRelPath: string;
  readonly targetParentId: string | null;
  readonly filename: string;
  readonly mimeType: string | null;
  readonly byteSize: number;
  readonly bytesUploaded: number;
  readonly tusUploadUrl: string | null;
  readonly idempotencyKey: string;
  readonly status: UploadJobStatus;
  readonly tier: UploadJobTier;
  readonly collisionPolicy: UploadJobCollisionPolicy;
  readonly ifMatch: string | null;
  readonly interactive: boolean;
  readonly targetItemId: string | null;
  readonly attemptCount: number;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EnqueueUploadJobInput {
  readonly id: string;
  readonly localRelPath: string;
  readonly targetParentId?: string | null;
  readonly filename: string;
  readonly mimeType?: string | null;
  readonly byteSize: number;
  readonly idempotencyKey: string;
  readonly tier: UploadJobTier;
  readonly status?: UploadJobStatus;
  readonly collisionPolicy?: UploadJobCollisionPolicy;
  readonly ifMatch?: string | null;
  readonly interactive?: boolean;
}

export interface UpdateUploadJobPatch {
  readonly status?: UploadJobStatus;
  readonly bytesUploaded?: number;
  readonly tusUploadUrl?: string | null;
  readonly idempotencyKey?: string;
  readonly collisionPolicy?: UploadJobCollisionPolicy;
  readonly ifMatch?: string | null;
  readonly targetItemId?: string | null;
  readonly attemptCount?: number;
  readonly lastError?: string | null;
}

export interface DurableUploadJobsStore {
  enqueueUploadJob(input: EnqueueUploadJobInput): Promise<UploadJob>;
  getUploadJob(id: string): Promise<UploadJob | null>;
  listUploadJobs(filter?: {
    readonly status?: UploadJobStatus | readonly UploadJobStatus[];
  }): Promise<UploadJob[]>;
  updateUploadJob(id: string, patch: UpdateUploadJobPatch): Promise<UploadJob | null>;
  removeUploadJob(id: string): Promise<boolean>;
}

export interface CreateDurableUploadJobsStoreOptions {
  readonly durableStore: DurableStore;
  readonly now?: () => string;
}

interface RawUploadJobRow {
  readonly id: string;
  readonly local_rel_path: string;
  readonly target_parent_id: string | null;
  readonly filename: string;
  readonly mime_type: string | null;
  readonly byte_size: number;
  readonly bytes_uploaded: number;
  readonly tus_upload_url: string | null;
  readonly idempotency_key: string;
  readonly status: UploadJobStatus;
  readonly tier: UploadJobTier;
  readonly collision_policy: UploadJobCollisionPolicy;
  readonly if_match: string | null;
  readonly interactive: number;
  readonly target_item_id: string | null;
  readonly attempt_count: number;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly [key: string]: unknown;
}

const UPLOAD_JOB_COLUMNS = `
  id, local_rel_path, target_parent_id, filename, mime_type, byte_size, bytes_uploaded,
  tus_upload_url, idempotency_key, status, tier, collision_policy, if_match, interactive,
  target_item_id, attempt_count, last_error, created_at, updated_at
`;

function decodeUploadJob(row: RawUploadJobRow): UploadJob {
  return {
    id: row.id,
    localRelPath: row.local_rel_path,
    targetParentId: row.target_parent_id ?? null,
    filename: row.filename,
    mimeType: row.mime_type ?? null,
    byteSize: Number(row.byte_size),
    bytesUploaded: Number(row.bytes_uploaded),
    tusUploadUrl: row.tus_upload_url ?? null,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    tier: row.tier,
    collisionPolicy: row.collision_policy,
    ifMatch: row.if_match ?? null,
    interactive: Number(row.interactive) === 1,
    targetItemId: row.target_item_id ?? null,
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

function requireByteCount(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer (got ${value})`);
  }
  return value;
}

export function createDurableUploadJobsStore(
  options: CreateDurableUploadJobsStoreOptions,
): DurableUploadJobsStore {
  const db = options.durableStore.db;
  const now = options.now ?? (() => new Date().toISOString());

  async function getUploadJob(id: string): Promise<UploadJob | null> {
    const row = await db.getFirst<RawUploadJobRow>(
      `SELECT ${UPLOAD_JOB_COLUMNS} FROM upload_jobs WHERE id = ?`,
      [id.trim()],
    );
    return row ? decodeUploadJob(row) : null;
  }

  return {
    async enqueueUploadJob(input) {
      const id = requireNonEmpty(input.id, 'enqueueUploadJob id');
      const localRelPath = requireNonEmpty(input.localRelPath, 'enqueueUploadJob localRelPath');
      const filename = requireNonEmpty(input.filename, 'enqueueUploadJob filename');
      const idempotencyKey = requireNonEmpty(input.idempotencyKey, 'enqueueUploadJob idempotencyKey');
      const byteSize = requireByteCount(input.byteSize, 'enqueueUploadJob byteSize');
      const timestamp = now();
      const interactive = input.interactive === false ? 0 : 1;
      const collisionPolicy =
        input.collisionPolicy ?? (interactive === 1 ? 'create_only' : 'keep_both');

      return db.transaction(async (tx) => {
        await tx.run(
          `INSERT INTO upload_jobs (${UPLOAD_JOB_COLUMNS})
           VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?)`,
          [
            id,
            localRelPath,
            input.targetParentId ?? null,
            filename,
            input.mimeType ?? null,
            byteSize,
            idempotencyKey,
            input.status ?? 'queued',
            input.tier,
            collisionPolicy,
            input.ifMatch ?? null,
            interactive,
            timestamp,
            timestamp,
          ],
        );
        const row = await tx.getFirst<RawUploadJobRow>(
          `SELECT ${UPLOAD_JOB_COLUMNS} FROM upload_jobs WHERE id = ?`,
          [id],
        );
        if (!row) {
          throw new Error(`Failed to read inserted upload_jobs row: ${id}`);
        }
        return decodeUploadJob(row);
      });
    },

    getUploadJob,

    async listUploadJobs(filter = {}) {
      const statuses =
        filter.status === undefined
          ? null
          : Array.isArray(filter.status)
            ? (filter.status as readonly UploadJobStatus[])
            : [filter.status as UploadJobStatus];
      if (statuses && statuses.length === 0) {
        return [];
      }
      const where = statuses ? `WHERE status IN (${statuses.map(() => '?').join(', ')})` : '';
      const rows = await db.getAll<RawUploadJobRow>(
        `SELECT ${UPLOAD_JOB_COLUMNS} FROM upload_jobs ${where} ORDER BY created_at ASC, id ASC`,
        statuses ?? [],
      );
      return rows.map(decodeUploadJob);
    },

    async updateUploadJob(id, patch) {
      const assignments: string[] = [];
      const params: SqliteBindValue[] = [];
      if (patch.status !== undefined) {
        assignments.push('status = ?');
        params.push(patch.status);
      }
      if (patch.bytesUploaded !== undefined) {
        assignments.push('bytes_uploaded = ?');
        params.push(requireByteCount(patch.bytesUploaded, 'updateUploadJob bytesUploaded'));
      }
      if (patch.tusUploadUrl !== undefined) {
        assignments.push('tus_upload_url = ?');
        params.push(patch.tusUploadUrl);
      }
      if (patch.idempotencyKey !== undefined) {
        assignments.push('idempotency_key = ?');
        params.push(requireNonEmpty(patch.idempotencyKey, 'updateUploadJob idempotencyKey'));
      }
      if (patch.collisionPolicy !== undefined) {
        assignments.push('collision_policy = ?');
        params.push(patch.collisionPolicy);
      }
      if (patch.ifMatch !== undefined) {
        assignments.push('if_match = ?');
        params.push(patch.ifMatch);
      }
      if (patch.targetItemId !== undefined) {
        assignments.push('target_item_id = ?');
        params.push(patch.targetItemId);
      }
      if (patch.attemptCount !== undefined) {
        assignments.push('attempt_count = ?');
        params.push(patch.attemptCount);
      }
      if (patch.lastError !== undefined) {
        assignments.push('last_error = ?');
        params.push(patch.lastError);
      }
      assignments.push('updated_at = ?');
      params.push(now(), id.trim());
      const res = await db.run(
        `UPDATE upload_jobs SET ${assignments.join(', ')} WHERE id = ?`,
        params,
      );
      return res.changes > 0 ? getUploadJob(id) : null;
    },

    async removeUploadJob(id) {
      const res = await db.run('DELETE FROM upload_jobs WHERE id = ?', [id.trim()]);
      return res.changes > 0;
    },
  };
}
