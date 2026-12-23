import type { DurableStore, EnqueuePendingChangeInput } from './durable-db';

export type DrivePendingItemKind = 'file' | 'folder';

export type DriveConflictSource =
  | 'in_app'
  | 'ios_file_provider'
  | 'android_documents_provider';

export type DriveConflictKind =
  | 'version_conflict'
  | 'edit_vs_remote_delete'
  | 'name_collision'
  | 'move_conflict'
  | 'trash_conflict';

export type DriveLastModifiedSource =
  | 'drive'
  | 'mobile'
  | 'desktop'
  | 'web'
  | 'mcp'
  | 'server'
  | 'external';

/**
 * Local-to-server ID mapping and chained `write_etag` record for offline Drive
 * mutations (`durable.db` v7 `drive_pending_links`).
 *
 * - Offline-created folders and files receive temporary `local_drv_…` IDs that remap
 *   to server `fld_…` / `itm_…` IDs as soon as their create replays.
 * - Server-origin items touched offline get a row keyed by their server ID so every
 *   completed mutation chains its newly returned `write_etag` into subsequent queued
 *   mutations on that item.
 */
export interface PendingDriveLink {
  readonly localId: string;
  readonly serverId: string | null;
  readonly kind: DrivePendingItemKind;
  readonly parentId: string | null;
  readonly name: string | null;
  readonly writeEtag: string | null;
  readonly contentSha256: string | null;
  readonly etagTrusted: boolean;
  readonly createDispatched: boolean;
  readonly createIdempotencyKey: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertPendingDriveLinkInput {
  readonly localId: string;
  readonly serverId?: string | null;
  readonly kind?: DrivePendingItemKind;
  readonly parentId?: string | null;
  readonly name?: string | null;
  readonly writeEtag?: string | null;
  readonly contentSha256?: string | null;
  readonly etagTrusted?: boolean;
  readonly createDispatched?: boolean;
  readonly createIdempotencyKey?: string | null;
}

/**
 * First-class durable Drive Sync Conflict snapshot (`durable.db` v7 `drive_conflicts`),
 * shared by in-app mobile Drive and conflicts handed off from native iOS/Android
 * Files providers (ADR-0036, ADR-0039).
 */
export interface DriveConflictSnapshot {
  readonly pendingChangeId: string;
  readonly conflictId: string;
  readonly source: DriveConflictSource;
  readonly conflictKind: DriveConflictKind;
  readonly itemId: string;
  readonly itemKind: DrivePendingItemKind;
  readonly itemName: string;
  readonly itemPath: string | null;
  readonly parentId: string | null;
  readonly mimeType: string | null;
  readonly localRelPath: string | null;
  readonly localContentText: string | null;
  readonly localContentSha256: string | null;
  readonly localByteSize: number | null;
  readonly localModifiedAt: string | null;
  readonly localDeviceName: string | null;
  readonly serverRelPath: string | null;
  readonly serverContentText: string | null;
  readonly serverContentSha256: string | null;
  readonly serverByteSize: number | null;
  readonly serverWriteEtag: string | null;
  readonly serverModifiedAt: string | null;
  readonly serverModifiedDeviceName: string | null;
  readonly serverModifiedSource: DriveLastModifiedSource | null;
  readonly detectedAt: string;
  readonly updatedAt: string;
}

export interface SaveDriveConflictInput {
  readonly pendingChangeId: string;
  readonly conflictId: string;
  readonly source: DriveConflictSource;
  readonly conflictKind: DriveConflictKind;
  readonly itemId: string;
  readonly itemKind: DrivePendingItemKind;
  readonly itemName: string;
  readonly itemPath?: string | null;
  readonly parentId?: string | null;
  readonly mimeType?: string | null;
  readonly localRelPath?: string | null;
  readonly localContentText?: string | null;
  readonly localContentSha256?: string | null;
  readonly localByteSize?: number | null;
  readonly localModifiedAt?: string | null;
  readonly localDeviceName?: string | null;
  readonly serverRelPath?: string | null;
  readonly serverContentText?: string | null;
  readonly serverContentSha256?: string | null;
  readonly serverByteSize?: number | null;
  readonly serverWriteEtag?: string | null;
  readonly serverModifiedAt?: string | null;
  readonly serverModifiedDeviceName?: string | null;
  readonly serverModifiedSource?: DriveLastModifiedSource | null;
}

export interface DurableDriveStagingStore {
  getLink(localId: string): Promise<PendingDriveLink | null>;
  getLinkByServerId(serverId: string): Promise<PendingDriveLink | null>;
  listLinksByServerId(serverId: string): Promise<PendingDriveLink[]>;
  resolveServerId(localId: string): Promise<string | null>;
  listLinks(): Promise<PendingDriveLink[]>;
  upsertLink(input: UpsertPendingDriveLinkInput): Promise<PendingDriveLink>;
  deleteLink(localId: string): Promise<boolean>;
  deleteLinksByServerId(serverId: string): Promise<number>;

  saveConflict(input: SaveDriveConflictInput): Promise<DriveConflictSnapshot>;
  /**
   * Atomically persists (or repairs) both a `pending_changes` conflict row and its
   * matching `drive_conflicts` snapshot inside a single SQLite transaction so a
   * mid-ingestion crash can never leave half of a Files-provider conflict behind.
   */
  saveIngestedConflictAtomically(input: {
    readonly pendingChange: EnqueuePendingChangeInput & {
      readonly lastError: string | null;
      readonly lastErrorCode: string | null;
    };
    readonly conflict: SaveDriveConflictInput;
  }): Promise<DriveConflictSnapshot>;
  getConflictByPendingChangeId(pendingChangeId: string): Promise<DriveConflictSnapshot | null>;
  getConflictByConflictId(conflictId: string): Promise<DriveConflictSnapshot | null>;
  listConflicts(): Promise<DriveConflictSnapshot[]>;
  deleteConflictByPendingChangeId(pendingChangeId: string): Promise<boolean>;
  deleteConflictsForItem(itemId: string): Promise<number>;
}

export interface CreateDurableDriveStagingStoreOptions {
  readonly durableStore: DurableStore;
  readonly now?: () => string;
}

interface RawDriveLinkRow {
  readonly local_id: string;
  readonly server_id: string | null;
  readonly kind: DrivePendingItemKind;
  readonly parent_id: string | null;
  readonly name: string | null;
  readonly write_etag: string | null;
  readonly content_sha256: string | null;
  readonly etag_trusted: number;
  readonly create_dispatched: number;
  readonly create_idempotency_key: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly [key: string]: unknown;
}

interface RawDriveConflictRow {
  readonly pending_change_id: string;
  readonly conflict_id: string;
  readonly source: DriveConflictSource;
  readonly conflict_kind: DriveConflictKind;
  readonly item_id: string;
  readonly item_kind: DrivePendingItemKind;
  readonly item_name: string;
  readonly item_path: string | null;
  readonly parent_id: string | null;
  readonly mime_type: string | null;
  readonly local_rel_path: string | null;
  readonly local_content_text: string | null;
  readonly local_content_sha256: string | null;
  readonly local_byte_size: number | null;
  readonly local_modified_at: string | null;
  readonly local_device_name: string | null;
  readonly server_rel_path: string | null;
  readonly server_content_text: string | null;
  readonly server_content_sha256: string | null;
  readonly server_byte_size: number | null;
  readonly server_write_etag: string | null;
  readonly server_modified_at: string | null;
  readonly server_modified_device_name: string | null;
  readonly server_modified_source: string | null;
  readonly detected_at: string;
  readonly updated_at: string;
  readonly [key: string]: unknown;
}

const DRIVE_LINK_COLUMNS = `
  local_id, server_id, kind, parent_id, name, write_etag, content_sha256,
  etag_trusted, create_dispatched, create_idempotency_key, created_at, updated_at
`;

const DRIVE_CONFLICT_COLUMNS = `
  pending_change_id, conflict_id, source, conflict_kind, item_id, item_kind,
  item_name, item_path, parent_id, mime_type,
  local_rel_path, local_content_text, local_content_sha256, local_byte_size,
  local_modified_at, local_device_name,
  server_rel_path, server_content_text, server_content_sha256, server_byte_size,
  server_write_etag, server_modified_at, server_modified_device_name,
  server_modified_source, detected_at, updated_at
`;

const VALID_MODIFIED_SOURCES = new Set<DriveLastModifiedSource>([
  'drive',
  'mobile',
  'desktop',
  'web',
  'mcp',
  'server',
  'external',
]);

function normalizeModifiedSource(value: string | null | undefined): DriveLastModifiedSource | null {
  if (!value) {
    return null;
  }
  const normalized = value.trim().toLowerCase() as DriveLastModifiedSource;
  return VALID_MODIFIED_SOURCES.has(normalized) ? normalized : null;
}

function decodeDriveLink(row: RawDriveLinkRow): PendingDriveLink {
  return {
    localId: row.local_id,
    serverId: row.server_id ?? null,
    kind: row.kind,
    parentId: row.parent_id ?? null,
    name: row.name ?? null,
    writeEtag: row.write_etag ?? null,
    contentSha256: row.content_sha256 ?? null,
    etagTrusted: Number(row.etag_trusted) === 1,
    createDispatched: Number(row.create_dispatched) === 1,
    createIdempotencyKey: row.create_idempotency_key ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function decodeDriveConflict(row: RawDriveConflictRow): DriveConflictSnapshot {
  return {
    pendingChangeId: row.pending_change_id,
    conflictId: row.conflict_id,
    source: row.source,
    conflictKind: row.conflict_kind,
    itemId: row.item_id,
    itemKind: row.item_kind,
    itemName: row.item_name,
    itemPath: row.item_path ?? null,
    parentId: row.parent_id ?? null,
    mimeType: row.mime_type ?? null,
    localRelPath: row.local_rel_path ?? null,
    localContentText: row.local_content_text ?? null,
    localContentSha256: row.local_content_sha256 ?? null,
    localByteSize: row.local_byte_size !== null ? Number(row.local_byte_size) : null,
    localModifiedAt: row.local_modified_at ?? null,
    localDeviceName: row.local_device_name ?? null,
    serverRelPath: row.server_rel_path ?? null,
    serverContentText: row.server_content_text ?? null,
    serverContentSha256: row.server_content_sha256 ?? null,
    serverByteSize: row.server_byte_size !== null ? Number(row.server_byte_size) : null,
    serverWriteEtag: row.server_write_etag ?? null,
    serverModifiedAt: row.server_modified_at ?? null,
    serverModifiedDeviceName: row.server_modified_device_name ?? null,
    serverModifiedSource: normalizeModifiedSource(row.server_modified_source),
    detectedAt: row.detected_at,
    updatedAt: row.updated_at,
  };
}

function requireNonEmpty(value: string | null | undefined, label: string): string {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) {
    throw new Error(`${label} must not be empty`);
  }
  return trimmed;
}

function boolFlag(next: boolean | undefined, existing: number | undefined): number {
  if (next !== undefined) {
    return next ? 1 : 0;
  }
  return Number(existing ?? 0);
}

/**
 * Durable Drive staging store backed by `durable.db` migration 7
 * (`0007_drive_unified_offline_and_conflicts`).
 */
export function createDurableDriveStagingStore(
  options: CreateDurableDriveStagingStoreOptions,
): DurableDriveStagingStore {
  const { durableStore } = options;
  const now = options.now ?? (() => new Date().toISOString());
  const db = durableStore.db;

  async function getLink(localId: string): Promise<PendingDriveLink | null> {
    const clean = localId.trim();
    if (!clean) {
      return null;
    }
    const row = await db.getFirst<RawDriveLinkRow>(
      `SELECT ${DRIVE_LINK_COLUMNS} FROM drive_pending_links WHERE local_id = ?`,
      [clean],
    );
    return row ? decodeDriveLink(row) : null;
  }

  async function getLinkByServerId(serverId: string): Promise<PendingDriveLink | null> {
    const clean = serverId.trim();
    if (!clean) {
      return null;
    }
    const row = await db.getFirst<RawDriveLinkRow>(
      `SELECT ${DRIVE_LINK_COLUMNS}
       FROM drive_pending_links
       WHERE server_id = ?
       ORDER BY updated_at DESC, local_id ASC
       LIMIT 1`,
      [clean],
    );
    return row ? decodeDriveLink(row) : null;
  }

  async function listLinksByServerId(serverId: string): Promise<PendingDriveLink[]> {
    const clean = serverId.trim();
    if (!clean) {
      return [];
    }
    const rows = await db.getAll<RawDriveLinkRow>(
      `SELECT ${DRIVE_LINK_COLUMNS}
       FROM drive_pending_links
       WHERE server_id = ?
       ORDER BY updated_at DESC, local_id ASC`,
      [clean],
    );
    return rows.map(decodeDriveLink);
  }

  async function upsertLink(input: UpsertPendingDriveLinkInput): Promise<PendingDriveLink> {
    const localId = requireNonEmpty(input.localId, 'upsertLink localId');
    const timestamp = now();
    return db.transaction(async (tx) => {
      const existing = await tx.getFirst<RawDriveLinkRow>(
        `SELECT ${DRIVE_LINK_COLUMNS} FROM drive_pending_links WHERE local_id = ?`,
        [localId],
      );
      if (!existing) {
        await tx.run(
          `INSERT INTO drive_pending_links (${DRIVE_LINK_COLUMNS})
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            localId,
            input.serverId ?? null,
            input.kind ?? 'file',
            input.parentId ?? null,
            input.name ?? null,
            input.writeEtag ?? null,
            input.contentSha256 ?? null,
            input.etagTrusted ? 1 : 0,
            input.createDispatched ? 1 : 0,
            input.createIdempotencyKey ?? null,
            timestamp,
            timestamp,
          ],
        );
      } else {
        await tx.run(
          `UPDATE drive_pending_links
           SET server_id = ?, kind = ?, parent_id = ?, name = ?,
               write_etag = ?, content_sha256 = ?, etag_trusted = ?,
               create_dispatched = ?, create_idempotency_key = ?, updated_at = ?
           WHERE local_id = ?`,
          [
            input.serverId !== undefined ? input.serverId : existing.server_id,
            input.kind ?? existing.kind,
            input.parentId !== undefined ? input.parentId : existing.parent_id,
            input.name !== undefined ? input.name : existing.name,
            input.writeEtag !== undefined ? input.writeEtag : existing.write_etag,
            input.contentSha256 !== undefined ? input.contentSha256 : existing.content_sha256,
            boolFlag(input.etagTrusted, existing.etag_trusted),
            boolFlag(input.createDispatched, existing.create_dispatched),
            input.createIdempotencyKey !== undefined
              ? input.createIdempotencyKey
              : existing.create_idempotency_key,
            timestamp,
            localId,
          ],
        );
      }
      const row = await tx.getFirst<RawDriveLinkRow>(
        `SELECT ${DRIVE_LINK_COLUMNS} FROM drive_pending_links WHERE local_id = ?`,
        [localId],
      );
      if (!row) {
        throw new Error(`Failed to read upserted drive_pending_links row: ${localId}`);
      }
      return decodeDriveLink(row);
    });
  }

  async function upsertConflictInTx(
    tx: Pick<typeof db, 'getFirst' | 'run'>,
    input: SaveDriveConflictInput,
    timestamp: string,
  ): Promise<DriveConflictSnapshot> {
    const pendingChangeId = requireNonEmpty(input.pendingChangeId, 'saveConflict pendingChangeId');
    const conflictId = requireNonEmpty(input.conflictId, 'saveConflict conflictId');
    const itemId = requireNonEmpty(input.itemId, 'saveConflict itemId');
    const itemName = requireNonEmpty(input.itemName, 'saveConflict itemName');
    const existing = await tx.getFirst<RawDriveConflictRow>(
      `SELECT ${DRIVE_CONFLICT_COLUMNS} FROM drive_conflicts WHERE pending_change_id = ?`,
      [pendingChangeId],
    );
    await tx.run(
      `INSERT INTO drive_conflicts (${DRIVE_CONFLICT_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (pending_change_id) DO UPDATE SET
         conflict_id = excluded.conflict_id,
         source = excluded.source,
         conflict_kind = excluded.conflict_kind,
         item_id = excluded.item_id,
         item_kind = excluded.item_kind,
         item_name = excluded.item_name,
         item_path = excluded.item_path,
         parent_id = excluded.parent_id,
         mime_type = excluded.mime_type,
         local_rel_path = excluded.local_rel_path,
         local_content_text = excluded.local_content_text,
         local_content_sha256 = excluded.local_content_sha256,
         local_byte_size = excluded.local_byte_size,
         local_modified_at = excluded.local_modified_at,
         local_device_name = excluded.local_device_name,
         server_rel_path = excluded.server_rel_path,
         server_content_text = excluded.server_content_text,
         server_content_sha256 = excluded.server_content_sha256,
         server_byte_size = excluded.server_byte_size,
         server_write_etag = excluded.server_write_etag,
         server_modified_at = excluded.server_modified_at,
         server_modified_device_name = excluded.server_modified_device_name,
         server_modified_source = excluded.server_modified_source,
         updated_at = excluded.updated_at`,
      [
        pendingChangeId,
        conflictId,
        input.source,
        input.conflictKind,
        itemId,
        input.itemKind,
        itemName,
        input.itemPath !== undefined ? input.itemPath : (existing?.item_path ?? null),
        input.parentId !== undefined ? input.parentId : (existing?.parent_id ?? null),
        input.mimeType !== undefined ? input.mimeType : (existing?.mime_type ?? null),
        input.localRelPath !== undefined ? input.localRelPath : (existing?.local_rel_path ?? null),
        input.localContentText !== undefined
          ? input.localContentText
          : (existing?.local_content_text ?? null),
        input.localContentSha256 !== undefined
          ? input.localContentSha256
          : (existing?.local_content_sha256 ?? null),
        input.localByteSize !== undefined
          ? input.localByteSize
          : (existing?.local_byte_size ?? null),
        input.localModifiedAt !== undefined
          ? input.localModifiedAt
          : (existing?.local_modified_at ?? null),
        input.localDeviceName !== undefined
          ? input.localDeviceName
          : (existing?.local_device_name ?? null),
        input.serverRelPath !== undefined
          ? input.serverRelPath
          : (existing?.server_rel_path ?? null),
        input.serverContentText !== undefined
          ? input.serverContentText
          : (existing?.server_content_text ?? null),
        input.serverContentSha256 !== undefined
          ? input.serverContentSha256
          : (existing?.server_content_sha256 ?? null),
        input.serverByteSize !== undefined
          ? input.serverByteSize
          : (existing?.server_byte_size ?? null),
        input.serverWriteEtag !== undefined
          ? input.serverWriteEtag
          : (existing?.server_write_etag ?? null),
        input.serverModifiedAt !== undefined
          ? input.serverModifiedAt
          : (existing?.server_modified_at ?? null),
        input.serverModifiedDeviceName !== undefined
          ? input.serverModifiedDeviceName
          : (existing?.server_modified_device_name ?? null),
        normalizeModifiedSource(
          input.serverModifiedSource !== undefined
            ? input.serverModifiedSource
            : existing?.server_modified_source,
        ),
        existing?.detected_at ?? timestamp,
        timestamp,
      ],
    );
    const row = await tx.getFirst<RawDriveConflictRow>(
      `SELECT ${DRIVE_CONFLICT_COLUMNS} FROM drive_conflicts WHERE pending_change_id = ?`,
      [pendingChangeId],
    );
    if (!row) {
      throw new Error(`Failed to read saved drive_conflicts row: ${pendingChangeId}`);
    }
    return decodeDriveConflict(row);
  }

  async function saveConflict(input: SaveDriveConflictInput): Promise<DriveConflictSnapshot> {
    const timestamp = now();
    return db.transaction(async (tx) => upsertConflictInTx(tx, input, timestamp));
  }

  async function saveIngestedConflictAtomically(input: {
    readonly pendingChange: EnqueuePendingChangeInput & {
      readonly lastError: string | null;
      readonly lastErrorCode: string | null;
    };
    readonly conflict: SaveDriveConflictInput;
  }): Promise<DriveConflictSnapshot> {
    const timestamp = now();
    const pc = input.pendingChange;
    const createdAt = pc.createdAt ?? timestamp;
    const payloadJson = JSON.stringify(pc.payload === undefined ? null : pc.payload);
    const dependsOnJson = JSON.stringify(pc.dependsOnIds ?? []);
    return db.transaction(async (tx) => {
      const existingPc = await tx.getFirst<{ readonly id: string }>(
        'SELECT id FROM pending_changes WHERE id = ?',
        [pc.id],
      );
      if (!existingPc) {
        if (durableStore.schemaVersion >= 7) {
          await tx.run(
            `INSERT INTO pending_changes (
               id, item_key, entity_type, entity_id, action, payload_json,
               idempotency_key, if_match, depends_on_json, status, attempt_count,
               last_error, last_error_code, last_attempt_at, next_retry_at,
               display_label, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, NULL, ?, ?, ?)`,
            [
              pc.id,
              pc.itemKey,
              pc.entityType,
              pc.entityId,
              pc.action,
              payloadJson,
              pc.idempotencyKey,
              pc.ifMatch ?? null,
              dependsOnJson,
              pc.status ?? 'conflict',
              pc.lastError,
              pc.lastErrorCode,
              pc.displayLabel ?? null,
              createdAt,
              timestamp,
            ],
          );
        } else {
          await tx.run(
            `INSERT INTO pending_changes (
               id, item_key, entity_type, entity_id, action, payload_json,
               idempotency_key, if_match, status, attempt_count,
               last_error, last_error_code, last_attempt_at, next_retry_at,
               display_label, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, NULL, ?, ?, ?)`,
            [
              pc.id,
              pc.itemKey,
              pc.entityType,
              pc.entityId,
              pc.action,
              payloadJson,
              pc.idempotencyKey,
              pc.ifMatch ?? null,
              pc.status ?? 'conflict',
              pc.lastError,
              pc.lastErrorCode,
              pc.displayLabel ?? null,
              createdAt,
              timestamp,
            ],
          );
        }
      } else {
        await tx.run(
          `UPDATE pending_changes
           SET last_error = COALESCE(last_error, ?),
               last_error_code = COALESCE(last_error_code, ?),
               updated_at = ?
           WHERE id = ?`,
          [pc.lastError, pc.lastErrorCode, timestamp, pc.id],
        );
      }
      return upsertConflictInTx(tx, input.conflict, timestamp);
    });
  }

  return {
    getLink,
    getLinkByServerId,
    listLinksByServerId,
    async resolveServerId(localId) {
      const clean = localId.trim();
      if (!clean) {
        return null;
      }
      const link = await getLink(clean);
      return link?.serverId ?? null;
    },
    async listLinks() {
      const rows = await db.getAll<RawDriveLinkRow>(
        `SELECT ${DRIVE_LINK_COLUMNS} FROM drive_pending_links ORDER BY created_at ASC, local_id ASC`,
      );
      return rows.map(decodeDriveLink);
    },
    upsertLink,
    async deleteLink(localId) {
      const clean = localId.trim();
      if (!clean) {
        return false;
      }
      const res = await db.run('DELETE FROM drive_pending_links WHERE local_id = ?', [clean]);
      return res.changes > 0;
    },
    async deleteLinksByServerId(serverId) {
      const clean = serverId.trim();
      if (!clean) {
        return 0;
      }
      const res = await db.run('DELETE FROM drive_pending_links WHERE server_id = ?', [clean]);
      return res.changes;
    },
    saveConflict,
    saveIngestedConflictAtomically,
    async getConflictByPendingChangeId(pendingChangeId) {
      const clean = pendingChangeId.trim();
      if (!clean) {
        return null;
      }
      const row = await db.getFirst<RawDriveConflictRow>(
        `SELECT ${DRIVE_CONFLICT_COLUMNS} FROM drive_conflicts WHERE pending_change_id = ?`,
        [clean],
      );
      return row ? decodeDriveConflict(row) : null;
    },
    async getConflictByConflictId(conflictId) {
      const clean = conflictId.trim();
      if (!clean) {
        return null;
      }
      const row = await db.getFirst<RawDriveConflictRow>(
        `SELECT ${DRIVE_CONFLICT_COLUMNS} FROM drive_conflicts WHERE conflict_id = ?`,
        [clean],
      );
      return row ? decodeDriveConflict(row) : null;
    },
    async listConflicts() {
      const rows = await db.getAll<RawDriveConflictRow>(
        `SELECT ${DRIVE_CONFLICT_COLUMNS} FROM drive_conflicts ORDER BY detected_at DESC, pending_change_id ASC`,
      );
      return rows.map(decodeDriveConflict);
    },
    async deleteConflictByPendingChangeId(pendingChangeId) {
      const clean = pendingChangeId.trim();
      if (!clean) {
        return false;
      }
      const res = await db.run('DELETE FROM drive_conflicts WHERE pending_change_id = ?', [clean]);
      return res.changes > 0;
    },
    async deleteConflictsForItem(itemId) {
      const clean = itemId.trim();
      if (!clean) {
        return 0;
      }
      const res = await db.run('DELETE FROM drive_conflicts WHERE item_id = ?', [clean]);
      return res.changes;
    },
  };
}
