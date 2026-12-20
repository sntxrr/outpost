import type { DurableStore } from './durable-db';

export type Wave2PendingEntityType = 'calendar_event' | 'task';

export interface PendingWave2EntityLink {
  readonly entityType: Wave2PendingEntityType;
  readonly localId: string;
  readonly serverId: string | null;
  readonly etag: string | null;
  /**
   * `false` when the server ID came from a replayed create (creation-time copy)
   * or after a 412 conflict, signalling callers to fetch a fresh ETag via `GET`
   * before issuing a conditional `PATCH`/`DELETE`.
   */
  readonly etagTrusted: boolean;
  readonly createDispatched: boolean;
  readonly createIdempotencyKey: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertPendingWave2EntityLinkInput {
  readonly entityType: Wave2PendingEntityType;
  readonly localId: string;
  readonly serverId?: string | null;
  readonly etag?: string | null;
  readonly etagTrusted?: boolean;
  readonly createDispatched?: boolean;
  readonly createIdempotencyKey?: string | null;
}

/**
 * Durable snapshot preserved whenever an offline `Task` Markdown `description`
 * edit hits `412 Precondition Failed` (ADR-0036 / #1117 / #1124).
 *
 * Keeps both the User's typed offline prose (`localDescription`) and the latest
 * server prose (`serverDescription`) across app kills/restarts until the User
 * resolves the conflict via Reload latest, Overwrite, or Copy unsaved text.
 */
export interface TaskDescriptionConflictSnapshot {
  readonly taskId: string;
  readonly pendingChangeId: string;
  readonly baseEtag: string | null;
  readonly serverEtag: string | null;
  readonly localDescription: string;
  readonly serverDescription: string;
  readonly baseDescription: string | null;
  readonly detectedAt: string;
  readonly updatedAt: string;
}

export interface SaveTaskDescriptionConflictInput {
  readonly taskId: string;
  readonly pendingChangeId: string;
  readonly baseEtag?: string | null;
  readonly serverEtag?: string | null;
  readonly localDescription: string;
  readonly serverDescription: string;
  readonly baseDescription?: string | null;
}

export interface CreateDurableWave2StagingStoreOptions {
  readonly durableStore: DurableStore;
  readonly now?: () => string;
}

export interface DurableWave2StagingStore {
  getEntityLink(
    entityType: Wave2PendingEntityType,
    localId: string,
  ): Promise<PendingWave2EntityLink | null>;
  getEntityLinkByServerId(
    entityType: Wave2PendingEntityType,
    serverId: string,
  ): Promise<PendingWave2EntityLink | null>;
  resolveServerId(
    entityType: Wave2PendingEntityType,
    localId: string,
  ): Promise<string | null>;
  listEntityLinks(entityType?: Wave2PendingEntityType): Promise<PendingWave2EntityLink[]>;
  upsertEntityLink(input: UpsertPendingWave2EntityLinkInput): Promise<PendingWave2EntityLink>;
  deleteEntityLink(entityType: Wave2PendingEntityType, localId: string): Promise<boolean>;

  saveTaskDescriptionConflict(
    input: SaveTaskDescriptionConflictInput,
  ): Promise<TaskDescriptionConflictSnapshot>;
  getTaskDescriptionConflict(taskId: string): Promise<TaskDescriptionConflictSnapshot | null>;
  getTaskDescriptionConflictByPendingChangeId(
    pendingChangeId: string,
  ): Promise<TaskDescriptionConflictSnapshot | null>;
  listTaskDescriptionConflicts(): Promise<TaskDescriptionConflictSnapshot[]>;
  deleteTaskDescriptionConflict(taskId: string): Promise<boolean>;
  deleteTaskDescriptionConflictByPendingChangeId(pendingChangeId: string): Promise<boolean>;
}

interface RawEntityLinkRow {
  readonly entity_type: Wave2PendingEntityType;
  readonly local_id: string;
  readonly server_id: string | null;
  readonly etag: string | null;
  readonly etag_trusted: number;
  readonly create_dispatched: number;
  readonly create_idempotency_key: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly [key: string]: unknown;
}

interface RawTaskDescriptionConflictRow {
  readonly task_id: string;
  readonly pending_change_id: string;
  readonly base_etag: string | null;
  readonly server_etag: string | null;
  readonly local_description: string;
  readonly server_description: string;
  readonly base_description: string | null;
  readonly detected_at: string;
  readonly updated_at: string;
  readonly [key: string]: unknown;
}

const ENTITY_LINK_COLUMNS = `
  entity_type,
  local_id,
  server_id,
  etag,
  etag_trusted,
  create_dispatched,
  create_idempotency_key,
  created_at,
  updated_at
`;

const TASK_CONFLICT_COLUMNS = `
  task_id,
  pending_change_id,
  base_etag,
  server_etag,
  local_description,
  server_description,
  base_description,
  detected_at,
  updated_at
`;

function decodeEntityLinkRow(row: RawEntityLinkRow): PendingWave2EntityLink {
  return {
    entityType: row.entity_type,
    localId: row.local_id,
    serverId: row.server_id ?? null,
    etag: row.etag ?? null,
    etagTrusted: Number(row.etag_trusted) === 1,
    createDispatched: Number(row.create_dispatched) === 1,
    createIdempotencyKey: row.create_idempotency_key ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function decodeTaskConflictRow(row: RawTaskDescriptionConflictRow): TaskDescriptionConflictSnapshot {
  return {
    taskId: row.task_id,
    pendingChangeId: row.pending_change_id,
    baseEtag: row.base_etag ?? null,
    serverEtag: row.server_etag ?? null,
    localDescription: row.local_description,
    serverDescription: row.server_description,
    baseDescription: row.base_description ?? null,
    detectedAt: row.detected_at,
    updatedAt: row.updated_at,
  };
}

function assertNonEmpty(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label} must not be empty`);
  }
  return trimmed;
}

/**
 * Durable Wave 2 staging store backed by `durable.db` migration 4
 * (`0004_wave2_calendar_tasks_pending`):
 * - Local-to-server ID + ETag links for offline Calendar events and Tasks
 * - Preserved `Task` Markdown `description` `412` conflict snapshots (ADR-0036)
 */
export function createDurableWave2StagingStore(
  options: CreateDurableWave2StagingStoreOptions,
): DurableWave2StagingStore {
  const { durableStore } = options;
  const now = options.now ?? (() => new Date().toISOString());

  async function getEntityLink(
    entityType: Wave2PendingEntityType,
    localId: string,
  ): Promise<PendingWave2EntityLink | null> {
    const cleanLocalId = localId.trim();
    if (!cleanLocalId) {
      return null;
    }
    const row = await durableStore.db.getFirst<RawEntityLinkRow>(
      `SELECT ${ENTITY_LINK_COLUMNS}
       FROM wave2_pending_entity_links
       WHERE entity_type = ? AND local_id = ?`,
      [entityType, cleanLocalId],
    );
    return row ? decodeEntityLinkRow(row) : null;
  }

  async function getEntityLinkByServerId(
    entityType: Wave2PendingEntityType,
    serverId: string,
  ): Promise<PendingWave2EntityLink | null> {
    const cleanServerId = serverId.trim();
    if (!cleanServerId) {
      return null;
    }
    const row = await durableStore.db.getFirst<RawEntityLinkRow>(
      `SELECT ${ENTITY_LINK_COLUMNS}
       FROM wave2_pending_entity_links
       WHERE entity_type = ? AND server_id = ?`,
      [entityType, cleanServerId],
    );
    return row ? decodeEntityLinkRow(row) : null;
  }

  async function resolveServerId(
    entityType: Wave2PendingEntityType,
    localId: string,
  ): Promise<string | null> {
    const link = await getEntityLink(entityType, localId);
    return link?.serverId ?? null;
  }

  async function listEntityLinks(
    entityType?: Wave2PendingEntityType,
  ): Promise<PendingWave2EntityLink[]> {
    const rows = entityType
      ? await durableStore.db.getAll<RawEntityLinkRow>(
          `SELECT ${ENTITY_LINK_COLUMNS}
           FROM wave2_pending_entity_links
           WHERE entity_type = ?
           ORDER BY created_at ASC, local_id ASC`,
          [entityType],
        )
      : await durableStore.db.getAll<RawEntityLinkRow>(
          `SELECT ${ENTITY_LINK_COLUMNS}
           FROM wave2_pending_entity_links
           ORDER BY entity_type ASC, created_at ASC, local_id ASC`,
        );
    return rows.map(decodeEntityLinkRow);
  }

  async function upsertEntityLink(
    input: UpsertPendingWave2EntityLinkInput,
  ): Promise<PendingWave2EntityLink> {
    const localId = assertNonEmpty(input.localId, 'upsertEntityLink localId');
    const timestamp = now();

    return durableStore.db.transaction(async (tx) => {
      const existing = await tx.getFirst<RawEntityLinkRow>(
        `SELECT ${ENTITY_LINK_COLUMNS}
         FROM wave2_pending_entity_links
         WHERE entity_type = ? AND local_id = ?`,
        [input.entityType, localId],
      );

      if (!existing) {
        await tx.run(
          `INSERT INTO wave2_pending_entity_links (
            entity_type,
            local_id,
            server_id,
            etag,
            etag_trusted,
            create_dispatched,
            create_idempotency_key,
            created_at,
            updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            input.entityType,
            localId,
            input.serverId ?? null,
            input.etag ?? null,
            input.etagTrusted ? 1 : 0,
            input.createDispatched ? 1 : 0,
            input.createIdempotencyKey ?? null,
            timestamp,
            timestamp,
          ],
        );
      } else {
        const nextServerId =
          input.serverId !== undefined ? input.serverId : existing.server_id;
        const nextEtag = input.etag !== undefined ? input.etag : existing.etag;
        const nextEtagTrusted =
          input.etagTrusted !== undefined
            ? input.etagTrusted
              ? 1
              : 0
            : Number(existing.etag_trusted);
        const nextCreateDispatched =
          input.createDispatched !== undefined
            ? input.createDispatched
              ? 1
              : 0
            : Number(existing.create_dispatched);
        const nextCreateKey =
          input.createIdempotencyKey !== undefined
            ? input.createIdempotencyKey
            : existing.create_idempotency_key;

        await tx.run(
          `UPDATE wave2_pending_entity_links
           SET server_id = ?,
               etag = ?,
               etag_trusted = ?,
               create_dispatched = ?,
               create_idempotency_key = ?,
               updated_at = ?
           WHERE entity_type = ? AND local_id = ?`,
          [
            nextServerId,
            nextEtag,
            nextEtagTrusted,
            nextCreateDispatched,
            nextCreateKey,
            timestamp,
            input.entityType,
            localId,
          ],
        );
      }

      const row = await tx.getFirst<RawEntityLinkRow>(
        `SELECT ${ENTITY_LINK_COLUMNS}
         FROM wave2_pending_entity_links
         WHERE entity_type = ? AND local_id = ?`,
        [input.entityType, localId],
      );
      if (!row) {
        throw new Error(
          `Failed to read upserted wave2_pending_entity_links row: ${input.entityType}:${localId}`,
        );
      }
      return decodeEntityLinkRow(row);
    });
  }

  async function deleteEntityLink(
    entityType: Wave2PendingEntityType,
    localId: string,
  ): Promise<boolean> {
    const cleanLocalId = localId.trim();
    if (!cleanLocalId) {
      return false;
    }
    return durableStore.db.transaction(async (tx) => {
      const res = await tx.run(
        `DELETE FROM wave2_pending_entity_links
         WHERE entity_type = ? AND local_id = ?`,
        [entityType, cleanLocalId],
      );
      return res.changes > 0;
    });
  }

  async function saveTaskDescriptionConflict(
    input: SaveTaskDescriptionConflictInput,
  ): Promise<TaskDescriptionConflictSnapshot> {
    const taskId = assertNonEmpty(input.taskId, 'saveTaskDescriptionConflict taskId');
    const pendingChangeId = assertNonEmpty(
      input.pendingChangeId,
      'saveTaskDescriptionConflict pendingChangeId',
    );
    const timestamp = now();

    return durableStore.db.transaction(async (tx) => {
      const existing = await tx.getFirst<RawTaskDescriptionConflictRow>(
        `SELECT ${TASK_CONFLICT_COLUMNS}
         FROM task_description_conflicts
         WHERE task_id = ?`,
        [taskId],
      );

      if (!existing) {
        await tx.run(
          `INSERT INTO task_description_conflicts (
            task_id,
            pending_change_id,
            base_etag,
            server_etag,
            local_description,
            server_description,
            base_description,
            detected_at,
            updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            taskId,
            pendingChangeId,
            input.baseEtag ?? null,
            input.serverEtag ?? null,
            input.localDescription,
            input.serverDescription,
            input.baseDescription ?? null,
            timestamp,
            timestamp,
          ],
        );
      } else {
        await tx.run(
          `UPDATE task_description_conflicts
           SET pending_change_id = ?,
               base_etag = ?,
               server_etag = ?,
               local_description = ?,
               server_description = ?,
               base_description = ?,
               updated_at = ?
           WHERE task_id = ?`,
          [
            pendingChangeId,
            input.baseEtag !== undefined ? input.baseEtag : existing.base_etag,
            input.serverEtag !== undefined ? input.serverEtag : existing.server_etag,
            input.localDescription,
            input.serverDescription,
            input.baseDescription !== undefined
              ? input.baseDescription
              : existing.base_description,
            timestamp,
            taskId,
          ],
        );
      }

      const row = await tx.getFirst<RawTaskDescriptionConflictRow>(
        `SELECT ${TASK_CONFLICT_COLUMNS}
         FROM task_description_conflicts
         WHERE task_id = ?`,
        [taskId],
      );
      if (!row) {
        throw new Error(`Failed to read saved task_description_conflicts row: ${taskId}`);
      }
      return decodeTaskConflictRow(row);
    });
  }

  async function getTaskDescriptionConflict(
    taskId: string,
  ): Promise<TaskDescriptionConflictSnapshot | null> {
    const cleanTaskId = taskId.trim();
    if (!cleanTaskId) {
      return null;
    }
    const row = await durableStore.db.getFirst<RawTaskDescriptionConflictRow>(
      `SELECT ${TASK_CONFLICT_COLUMNS}
       FROM task_description_conflicts
       WHERE task_id = ?`,
      [cleanTaskId],
    );
    return row ? decodeTaskConflictRow(row) : null;
  }

  async function getTaskDescriptionConflictByPendingChangeId(
    pendingChangeId: string,
  ): Promise<TaskDescriptionConflictSnapshot | null> {
    const cleanId = pendingChangeId.trim();
    if (!cleanId) {
      return null;
    }
    const row = await durableStore.db.getFirst<RawTaskDescriptionConflictRow>(
      `SELECT ${TASK_CONFLICT_COLUMNS}
       FROM task_description_conflicts
       WHERE pending_change_id = ?`,
      [cleanId],
    );
    return row ? decodeTaskConflictRow(row) : null;
  }

  async function listTaskDescriptionConflicts(): Promise<TaskDescriptionConflictSnapshot[]> {
    const rows = await durableStore.db.getAll<RawTaskDescriptionConflictRow>(
      `SELECT ${TASK_CONFLICT_COLUMNS}
       FROM task_description_conflicts
       ORDER BY detected_at DESC, task_id ASC`,
    );
    return rows.map(decodeTaskConflictRow);
  }

  async function deleteTaskDescriptionConflict(taskId: string): Promise<boolean> {
    const cleanTaskId = taskId.trim();
    if (!cleanTaskId) {
      return false;
    }
    return durableStore.db.transaction(async (tx) => {
      const res = await tx.run(
        'DELETE FROM task_description_conflicts WHERE task_id = ?',
        [cleanTaskId],
      );
      return res.changes > 0;
    });
  }

  async function deleteTaskDescriptionConflictByPendingChangeId(
    pendingChangeId: string,
  ): Promise<boolean> {
    const cleanId = pendingChangeId.trim();
    if (!cleanId) {
      return false;
    }
    return durableStore.db.transaction(async (tx) => {
      const res = await tx.run(
        'DELETE FROM task_description_conflicts WHERE pending_change_id = ?',
        [cleanId],
      );
      return res.changes > 0;
    });
  }

  return {
    getEntityLink,
    getEntityLinkByServerId,
    resolveServerId,
    listEntityLinks,
    upsertEntityLink,
    deleteEntityLink,
    saveTaskDescriptionConflict,
    getTaskDescriptionConflict,
    getTaskDescriptionConflictByPendingChangeId,
    listTaskDescriptionConflicts,
    deleteTaskDescriptionConflict,
    deleteTaskDescriptionConflictByPendingChangeId,
  };
}
