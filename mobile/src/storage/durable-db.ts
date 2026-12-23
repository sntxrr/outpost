import {
  DURABLE_MIGRATIONS,
  runDurableMigrations,
  type AppliedMigrationRecord,
  type DurableMigration,
} from './durable-migrations';
import type { SqliteBindValue, SqliteDatabase, SqliteDatabaseDriver } from './types';

export type PendingChangeStatus =
  | 'pending'
  | 'in_flight'
  | 'failed'
  | 'conflict'
  | 'waiting_user';

export interface PendingChangeRecord {
  readonly seq: number;
  readonly id: string;
  readonly itemKey: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly action: string;
  readonly payload: unknown;
  readonly idempotencyKey: string;
  readonly ifMatch: string | null;
  /** Optional causal dependency IDs (`pending_changes.id`) that must succeed before this row replays. */
  readonly dependsOnIds: readonly string[];
  readonly status: PendingChangeStatus;
  readonly attemptCount: number;
  readonly lastError: string | null;
  readonly lastErrorCode: string | null;
  readonly lastAttemptAt: string | null;
  readonly nextRetryAt: string | null;
  readonly displayLabel: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EnqueuePendingChangeInput {
  readonly id: string;
  readonly itemKey: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly action: string;
  readonly payload: unknown;
  readonly idempotencyKey: string;
  readonly ifMatch?: string | null;
  readonly dependsOnIds?: readonly string[];
  readonly status?: PendingChangeStatus;
  readonly displayLabel?: string | null;
  readonly createdAt?: string;
}

export interface UpdatePendingChangePatch {
  readonly status?: PendingChangeStatus;
  readonly payload?: unknown;
  readonly idempotencyKey?: string;
  readonly ifMatch?: string | null;
  readonly dependsOnIds?: readonly string[];
  readonly attemptCount?: number;
  readonly lastError?: string | null;
  readonly lastErrorCode?: string | null;
  readonly lastAttemptAt?: string | null;
  readonly nextRetryAt?: string | null;
  readonly displayLabel?: string | null;
  readonly updatedAt?: string;
}

export interface ListPendingChangesFilter {
  readonly status?: PendingChangeStatus | readonly PendingChangeStatus[];
  readonly itemKey?: string;
  readonly entityType?: string;
  readonly limit?: number;
}

export interface OpenDurableDatabaseOptions {
  readonly dbPath: string;
  readonly driver: SqliteDatabaseDriver;
  readonly migrations?: readonly DurableMigration[];
  readonly now?: () => string;
}

export interface DurableStore {
  readonly dbPath: string;
  readonly schemaVersion: number;
  readonly db: SqliteDatabase;
  enqueuePendingChange(input: EnqueuePendingChangeInput): Promise<PendingChangeRecord>;
  getPendingChangeById(id: string): Promise<PendingChangeRecord | null>;
  listPendingChanges(filter?: ListPendingChangesFilter): Promise<PendingChangeRecord[]>;
  listPendingChangesForItem(itemKey: string): Promise<PendingChangeRecord[]>;
  updatePendingChange(
    id: string,
    patch: UpdatePendingChangePatch,
  ): Promise<PendingChangeRecord | null>;
  removePendingChange(id: string): Promise<boolean>;
  countPendingChanges(status?: PendingChangeStatus): Promise<number>;
  getAppliedMigrations(): Promise<AppliedMigrationRecord[]>;
  close(): Promise<void>;
}

interface RawPendingChangeRow {
  readonly seq: number;
  readonly id: string;
  readonly item_key: string;
  readonly entity_type: string;
  readonly entity_id: string;
  readonly action: string;
  readonly payload_json: string;
  readonly idempotency_key: string;
  readonly if_match: string | null;
  readonly depends_on_json?: string | null;
  readonly status: PendingChangeStatus;
  readonly attempt_count: number;
  readonly last_error: string | null;
  readonly last_error_code: string | null;
  readonly last_attempt_at: string | null;
  readonly next_retry_at: string | null;
  readonly display_label: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly [key: string]: unknown;
}

const PENDING_CHANGE_COLUMNS_LEGACY = `
  seq,
  id,
  item_key,
  entity_type,
  entity_id,
  action,
  payload_json,
  idempotency_key,
  if_match,
  status,
  attempt_count,
  last_error,
  last_error_code,
  last_attempt_at,
  next_retry_at,
  display_label,
  created_at,
  updated_at
`;

const PENDING_CHANGE_COLUMNS_V7 = `
  seq,
  id,
  item_key,
  entity_type,
  entity_id,
  action,
  payload_json,
  idempotency_key,
  if_match,
  depends_on_json,
  status,
  attempt_count,
  last_error,
  last_error_code,
  last_attempt_at,
  next_retry_at,
  display_label,
  created_at,
  updated_at
`;

function normalizeDependsOnIds(raw: readonly string[] | undefined): readonly string[] {
  if (!raw || raw.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const id of raw) {
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

function decodeDependsOnIds(raw: string | null | undefined): readonly string[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return normalizeDependsOnIds(
      parsed.filter((entry): entry is string => typeof entry === 'string'),
    );
  } catch {
    return [];
  }
}

function decodePendingChangeRow(row: RawPendingChangeRow): PendingChangeRecord {
  return {
    seq: Number(row.seq),
    id: row.id,
    itemKey: row.item_key,
    entityType: row.entity_type,
    entityId: row.entity_id,
    action: row.action,
    payload: JSON.parse(row.payload_json) as unknown,
    idempotencyKey: row.idempotency_key,
    ifMatch: row.if_match ?? null,
    dependsOnIds: decodeDependsOnIds(row.depends_on_json),
    status: row.status,
    attemptCount: Number(row.attempt_count),
    lastError: row.last_error ?? null,
    lastErrorCode: row.last_error_code ?? null,
    lastAttemptAt: row.last_attempt_at ?? null,
    nextRetryAt: row.next_retry_at ?? null,
    displayLabel: row.display_label ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function serializePayload(payload: unknown): string {
  const json = JSON.stringify(payload);
  if (json === undefined) {
    throw new Error('Pending change payload must be JSON-serializable');
  }
  return json;
}

class SqliteDurableStore implements DurableStore {
  readonly dbPath: string;
  readonly schemaVersion: number;
  readonly db: SqliteDatabase;
  private readonly now: () => string;
  private readonly supportsDependsOn: boolean;
  private readonly pendingChangeColumns: string;

  constructor(dbPath: string, schemaVersion: number, db: SqliteDatabase, now: () => string) {
    this.dbPath = dbPath;
    this.schemaVersion = schemaVersion;
    this.db = db;
    this.now = now;
    this.supportsDependsOn = schemaVersion >= 7;
    this.pendingChangeColumns = this.supportsDependsOn
      ? PENDING_CHANGE_COLUMNS_V7
      : PENDING_CHANGE_COLUMNS_LEGACY;
  }

  async enqueuePendingChange(input: EnqueuePendingChangeInput): Promise<PendingChangeRecord> {
    const timestamp = input.createdAt ?? this.now();
    const payloadJson = serializePayload(input.payload);
    const dependsOnJson = JSON.stringify(normalizeDependsOnIds(input.dependsOnIds));
    const status: PendingChangeStatus = input.status ?? 'pending';

    return this.db.transaction(async (tx) => {
      if (this.supportsDependsOn) {
        await tx.run(
          `INSERT INTO pending_changes (
            id,
            item_key,
            entity_type,
            entity_id,
            action,
            payload_json,
            idempotency_key,
            if_match,
            depends_on_json,
            status,
            attempt_count,
            last_error,
            last_error_code,
            last_attempt_at,
            next_retry_at,
            display_label,
            created_at,
            updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, NULL, ?, ?, ?)`,
          [
            input.id,
            input.itemKey,
            input.entityType,
            input.entityId,
            input.action,
            payloadJson,
            input.idempotencyKey,
            input.ifMatch ?? null,
            dependsOnJson,
            status,
            input.displayLabel ?? null,
            timestamp,
            timestamp,
          ],
        );
      } else {
        await tx.run(
          `INSERT INTO pending_changes (
            id,
            item_key,
            entity_type,
            entity_id,
            action,
            payload_json,
            idempotency_key,
            if_match,
            status,
            attempt_count,
            last_error,
            last_error_code,
            last_attempt_at,
            next_retry_at,
            display_label,
            created_at,
            updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, NULL, ?, ?, ?)`,
          [
            input.id,
            input.itemKey,
            input.entityType,
            input.entityId,
            input.action,
            payloadJson,
            input.idempotencyKey,
            input.ifMatch ?? null,
            status,
            input.displayLabel ?? null,
            timestamp,
            timestamp,
          ],
        );
      }

      const inserted = await tx.getFirst<RawPendingChangeRow>(
        `SELECT ${this.pendingChangeColumns} FROM pending_changes WHERE id = ?`,
        [input.id],
      );
      if (!inserted) {
        throw new Error(`Failed to read inserted pending change: ${input.id}`);
      }
      return decodePendingChangeRow(inserted);
    });
  }

  async getPendingChangeById(id: string): Promise<PendingChangeRecord | null> {
    const row = await this.db.getFirst<RawPendingChangeRow>(
      `SELECT ${this.pendingChangeColumns} FROM pending_changes WHERE id = ?`,
      [id],
    );
    return row ? decodePendingChangeRow(row) : null;
  }

  async listPendingChanges(filter: ListPendingChangesFilter = {}): Promise<PendingChangeRecord[]> {
    const clauses: string[] = [];
    const params: SqliteBindValue[] = [];

    if (filter.status !== undefined) {
      if (Array.isArray(filter.status)) {
        if (filter.status.length === 0) {
          return [];
        }
        clauses.push(`status IN (${filter.status.map(() => '?').join(', ')})`);
        params.push(...filter.status);
      } else {
        clauses.push('status = ?');
        params.push(filter.status as PendingChangeStatus);
      }
    }

    if (filter.itemKey !== undefined) {
      clauses.push('item_key = ?');
      params.push(filter.itemKey);
    }

    if (filter.entityType !== undefined) {
      clauses.push('entity_type = ?');
      params.push(filter.entityType);
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    let limitClause = '';
    if (filter.limit !== undefined) {
      if (!Number.isInteger(filter.limit) || filter.limit < 0) {
        throw new Error(`Pending changes limit must be a non-negative integer (got ${filter.limit})`);
      }
      limitClause = ' LIMIT ?';
      params.push(filter.limit);
    }

    const rows = await this.db.getAll<RawPendingChangeRow>(
      `SELECT ${this.pendingChangeColumns}
       FROM pending_changes
       ${whereClause}
       ORDER BY seq ASC${limitClause}`,
      params,
    );
    return rows.map(decodePendingChangeRow);
  }

  listPendingChangesForItem(itemKey: string): Promise<PendingChangeRecord[]> {
    return this.listPendingChanges({ itemKey });
  }

  async updatePendingChange(
    id: string,
    patch: UpdatePendingChangePatch,
  ): Promise<PendingChangeRecord | null> {
    const assignments: string[] = [];
    const params: SqliteBindValue[] = [];

    if (patch.status !== undefined) {
      assignments.push('status = ?');
      params.push(patch.status);
    }
    if (patch.payload !== undefined) {
      assignments.push('payload_json = ?');
      params.push(serializePayload(patch.payload));
    }
    if (patch.idempotencyKey !== undefined) {
      assignments.push('idempotency_key = ?');
      params.push(patch.idempotencyKey);
    }
    if (patch.ifMatch !== undefined) {
      assignments.push('if_match = ?');
      params.push(patch.ifMatch);
    }
    if (patch.dependsOnIds !== undefined && this.supportsDependsOn) {
      assignments.push('depends_on_json = ?');
      params.push(JSON.stringify(normalizeDependsOnIds(patch.dependsOnIds)));
    }
    if (patch.attemptCount !== undefined) {
      assignments.push('attempt_count = ?');
      params.push(patch.attemptCount);
    }
    if (patch.lastError !== undefined) {
      assignments.push('last_error = ?');
      params.push(patch.lastError);
    }
    if (patch.lastErrorCode !== undefined) {
      assignments.push('last_error_code = ?');
      params.push(patch.lastErrorCode);
    }
    if (patch.lastAttemptAt !== undefined) {
      assignments.push('last_attempt_at = ?');
      params.push(patch.lastAttemptAt);
    }
    if (patch.nextRetryAt !== undefined) {
      assignments.push('next_retry_at = ?');
      params.push(patch.nextRetryAt);
    }
    if (patch.displayLabel !== undefined) {
      assignments.push('display_label = ?');
      params.push(patch.displayLabel);
    }

    assignments.push('updated_at = ?');
    params.push(patch.updatedAt ?? this.now());
    params.push(id);

    return this.db.transaction(async (tx) => {
      const result = await tx.run(
        `UPDATE pending_changes SET ${assignments.join(', ')} WHERE id = ?`,
        params,
      );
      if (result.changes === 0) {
        return null;
      }
      const updated = await tx.getFirst<RawPendingChangeRow>(
        `SELECT ${this.pendingChangeColumns} FROM pending_changes WHERE id = ?`,
        [id],
      );
      return updated ? decodePendingChangeRow(updated) : null;
    });
  }

  async removePendingChange(id: string): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      const result = await tx.run('DELETE FROM pending_changes WHERE id = ?', [id]);
      return result.changes > 0;
    });
  }

  async countPendingChanges(status?: PendingChangeStatus): Promise<number> {
    const row =
      status !== undefined
        ? await this.db.getFirst<{ count: number }>(
            'SELECT COUNT(*) AS count FROM pending_changes WHERE status = ?',
            [status],
          )
        : await this.db.getFirst<{ count: number }>(
            'SELECT COUNT(*) AS count FROM pending_changes',
          );
    return Number(row?.count ?? 0);
  }

  async getAppliedMigrations(): Promise<AppliedMigrationRecord[]> {
    const rows = await this.db.getAll<{ version: number; name: string; applied_at: string }>(
      'SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC',
    );
    return rows.map((row) => ({
      version: Number(row.version),
      name: row.name,
      appliedAt: row.applied_at,
    }));
  }

  close(): Promise<void> {
    return this.db.close();
  }
}

/**
 * Opens the durable per-Instance/User SQLite database with WAL + FULL synchronous
 * durability and applies forward-only versioned migrations (ADR-0036).
 */
export async function openDurableDatabase(
  options: OpenDurableDatabaseOptions,
): Promise<DurableStore> {
  const now = options.now ?? (() => new Date().toISOString());
  const db = await options.driver.open(options.dbPath);

  try {
    // ADR-0036: Durable DB holds unsent Pending Changes that exist nowhere else.
    // WAL + synchronous=FULL guarantees committed mutations survive process kills.
    await db.exec(
      'PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;',
    );
    const schemaVersion = await runDurableMigrations(db, {
      migrations: options.migrations ?? DURABLE_MIGRATIONS,
      now,
    });
    return new SqliteDurableStore(options.dbPath, schemaVersion, db, now);
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error;
  }
}
