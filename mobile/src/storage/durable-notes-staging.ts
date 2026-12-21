import type { DurableStore } from './durable-db';

/**
 * Local-to-server link for a Note touched by offline `Pending Changes`
 * (`durable.db` v5 `note_pending_links`).
 *
 * A Note created offline gets a temporary `local_note_…` ID that is remapped to
 * the server `itm_…` ID once its create replays. Server-origin Notes edited
 * offline get a row keyed by their own server ID, so the last ETag the device
 * wrote stays available to later queued saves on the same Note.
 */
export interface PendingNoteLink {
  readonly localId: string;
  readonly serverId: string | null;
  readonly etag: string | null;
  /**
   * `false` after a create replayed more than once (the response may be a
   * replayed copy) or after a `412`, signalling the next write to re-read the
   * Note before sending `If-Match`.
   */
  readonly etagTrusted: boolean;
  readonly createDispatched: boolean;
  readonly createIdempotencyKey: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertPendingNoteLinkInput {
  readonly localId: string;
  readonly serverId?: string | null;
  readonly etag?: string | null;
  readonly etagTrusted?: boolean;
  readonly createDispatched?: boolean;
  readonly createIdempotencyKey?: string | null;
}

export type NoteConflictTargetKind = 'note' | 'scratchpad';

/**
 * Two-version snapshot kept whenever an offline Note or `Scratchpad` save hits
 * `412 Precondition Failed` (ADR-0036). Both versions survive app restarts until
 * the User picks Reload latest, Save as Conflict Copy / Save local copy as Note,
 * Overwrite, or Copy unsaved text.
 */
export interface NoteConflictSnapshot {
  readonly pendingChangeId: string;
  readonly targetKind: NoteConflictTargetKind;
  /** Server Note ID (`null` for the `Scratchpad`). */
  readonly noteId: string | null;
  readonly title: string | null;
  readonly baseEtag: string | null;
  readonly serverEtag: string | null;
  readonly localContent: string;
  readonly serverContent: string;
  readonly baseContent: string | null;
  readonly detectedAt: string;
  readonly updatedAt: string;
}

export interface SaveNoteConflictInput {
  readonly pendingChangeId: string;
  readonly targetKind: NoteConflictTargetKind;
  readonly noteId?: string | null;
  readonly title?: string | null;
  readonly baseEtag?: string | null;
  readonly serverEtag?: string | null;
  readonly localContent: string;
  readonly serverContent: string;
  readonly baseContent?: string | null;
}

export interface DurableNotesStagingStore {
  getLink(localId: string): Promise<PendingNoteLink | null>;
  getLinkByServerId(serverId: string): Promise<PendingNoteLink | null>;
  resolveServerId(localId: string): Promise<string | null>;
  listLinks(): Promise<PendingNoteLink[]>;
  upsertLink(input: UpsertPendingNoteLinkInput): Promise<PendingNoteLink>;
  deleteLink(localId: string): Promise<boolean>;

  saveConflict(input: SaveNoteConflictInput): Promise<NoteConflictSnapshot>;
  getConflictByPendingChangeId(pendingChangeId: string): Promise<NoteConflictSnapshot | null>;
  listConflicts(): Promise<NoteConflictSnapshot[]>;
  deleteConflictByPendingChangeId(pendingChangeId: string): Promise<boolean>;
  deleteConflictsForNote(noteId: string): Promise<number>;
}

export interface CreateDurableNotesStagingStoreOptions {
  readonly durableStore: DurableStore;
  readonly now?: () => string;
}

interface RawLinkRow {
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

interface RawConflictRow {
  readonly pending_change_id: string;
  readonly target_kind: NoteConflictTargetKind;
  readonly note_id: string | null;
  readonly title: string | null;
  readonly base_etag: string | null;
  readonly server_etag: string | null;
  readonly local_content: string;
  readonly server_content: string;
  readonly base_content: string | null;
  readonly detected_at: string;
  readonly updated_at: string;
  readonly [key: string]: unknown;
}

const LINK_COLUMNS = `
  local_id, server_id, etag, etag_trusted, create_dispatched,
  create_idempotency_key, created_at, updated_at
`;

const CONFLICT_COLUMNS = `
  pending_change_id, target_kind, note_id, title, base_etag, server_etag,
  local_content, server_content, base_content, detected_at, updated_at
`;

function decodeLink(row: RawLinkRow): PendingNoteLink {
  return {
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

function decodeConflict(row: RawConflictRow): NoteConflictSnapshot {
  return {
    pendingChangeId: row.pending_change_id,
    targetKind: row.target_kind,
    noteId: row.note_id ?? null,
    title: row.title ?? null,
    baseEtag: row.base_etag ?? null,
    serverEtag: row.server_etag ?? null,
    localContent: row.local_content,
    serverContent: row.server_content,
    baseContent: row.base_content ?? null,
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
 * Durable Notes staging store backed by `durable.db` migration 5
 * (`0005_wave3_notes_drive_offline`).
 */
export function createDurableNotesStagingStore(
  options: CreateDurableNotesStagingStoreOptions,
): DurableNotesStagingStore {
  const { durableStore } = options;
  const now = options.now ?? (() => new Date().toISOString());
  const db = durableStore.db;

  async function getLink(localId: string): Promise<PendingNoteLink | null> {
    const clean = localId.trim();
    if (!clean) {
      return null;
    }
    const row = await db.getFirst<RawLinkRow>(
      `SELECT ${LINK_COLUMNS} FROM note_pending_links WHERE local_id = ?`,
      [clean],
    );
    return row ? decodeLink(row) : null;
  }

  async function getLinkByServerId(serverId: string): Promise<PendingNoteLink | null> {
    const clean = serverId.trim();
    if (!clean) {
      return null;
    }
    const row = await db.getFirst<RawLinkRow>(
      `SELECT ${LINK_COLUMNS} FROM note_pending_links WHERE server_id = ?`,
      [clean],
    );
    return row ? decodeLink(row) : null;
  }

  async function upsertLink(input: UpsertPendingNoteLinkInput): Promise<PendingNoteLink> {
    const localId = requireNonEmpty(input.localId, 'upsertLink localId');
    const timestamp = now();
    return db.transaction(async (tx) => {
      const existing = await tx.getFirst<RawLinkRow>(
        `SELECT ${LINK_COLUMNS} FROM note_pending_links WHERE local_id = ?`,
        [localId],
      );
      if (!existing) {
        await tx.run(
          `INSERT INTO note_pending_links (${LINK_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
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
        await tx.run(
          `UPDATE note_pending_links
           SET server_id = ?, etag = ?, etag_trusted = ?, create_dispatched = ?,
               create_idempotency_key = ?, updated_at = ?
           WHERE local_id = ?`,
          [
            input.serverId !== undefined ? input.serverId : existing.server_id,
            input.etag !== undefined ? input.etag : existing.etag,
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
      const row = await tx.getFirst<RawLinkRow>(
        `SELECT ${LINK_COLUMNS} FROM note_pending_links WHERE local_id = ?`,
        [localId],
      );
      if (!row) {
        throw new Error(`Failed to read upserted note_pending_links row: ${localId}`);
      }
      return decodeLink(row);
    });
  }

  async function saveConflict(input: SaveNoteConflictInput): Promise<NoteConflictSnapshot> {
    const pendingChangeId = requireNonEmpty(input.pendingChangeId, 'saveConflict pendingChangeId');
    const noteId =
      input.targetKind === 'note' ? requireNonEmpty(input.noteId, 'saveConflict noteId') : null;
    const timestamp = now();
    return db.transaction(async (tx) => {
      const existing = await tx.getFirst<RawConflictRow>(
        `SELECT ${CONFLICT_COLUMNS} FROM note_conflicts WHERE pending_change_id = ?`,
        [pendingChangeId],
      );
      await tx.run(
        `INSERT INTO note_conflicts (${CONFLICT_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (pending_change_id) DO UPDATE SET
           target_kind = excluded.target_kind,
           note_id = excluded.note_id,
           title = excluded.title,
           base_etag = excluded.base_etag,
           server_etag = excluded.server_etag,
           local_content = excluded.local_content,
           server_content = excluded.server_content,
           base_content = excluded.base_content,
           updated_at = excluded.updated_at`,
        [
          pendingChangeId,
          input.targetKind,
          noteId,
          input.title ?? existing?.title ?? null,
          input.baseEtag ?? existing?.base_etag ?? null,
          input.serverEtag ?? null,
          input.localContent,
          input.serverContent,
          input.baseContent !== undefined ? input.baseContent : (existing?.base_content ?? null),
          existing?.detected_at ?? timestamp,
          timestamp,
        ],
      );
      const row = await tx.getFirst<RawConflictRow>(
        `SELECT ${CONFLICT_COLUMNS} FROM note_conflicts WHERE pending_change_id = ?`,
        [pendingChangeId],
      );
      if (!row) {
        throw new Error(`Failed to read saved note_conflicts row: ${pendingChangeId}`);
      }
      return decodeConflict(row);
    });
  }

  return {
    getLink,
    getLinkByServerId,
    async resolveServerId(localId) {
      return (await getLink(localId))?.serverId ?? null;
    },
    async listLinks() {
      const rows = await db.getAll<RawLinkRow>(
        `SELECT ${LINK_COLUMNS} FROM note_pending_links ORDER BY created_at ASC, local_id ASC`,
      );
      return rows.map(decodeLink);
    },
    upsertLink,
    async deleteLink(localId) {
      const clean = localId.trim();
      if (!clean) {
        return false;
      }
      const res = await db.run('DELETE FROM note_pending_links WHERE local_id = ?', [clean]);
      return res.changes > 0;
    },
    saveConflict,
    async getConflictByPendingChangeId(pendingChangeId) {
      const clean = pendingChangeId.trim();
      if (!clean) {
        return null;
      }
      const row = await db.getFirst<RawConflictRow>(
        `SELECT ${CONFLICT_COLUMNS} FROM note_conflicts WHERE pending_change_id = ?`,
        [clean],
      );
      return row ? decodeConflict(row) : null;
    },
    async listConflicts() {
      const rows = await db.getAll<RawConflictRow>(
        `SELECT ${CONFLICT_COLUMNS} FROM note_conflicts ORDER BY detected_at DESC, pending_change_id ASC`,
      );
      return rows.map(decodeConflict);
    },
    async deleteConflictByPendingChangeId(pendingChangeId) {
      const clean = pendingChangeId.trim();
      if (!clean) {
        return false;
      }
      const res = await db.run('DELETE FROM note_conflicts WHERE pending_change_id = ?', [clean]);
      return res.changes > 0;
    },
    async deleteConflictsForNote(noteId) {
      const clean = noteId.trim();
      if (!clean) {
        return 0;
      }
      const res = await db.run('DELETE FROM note_conflicts WHERE note_id = ?', [clean]);
      return res.changes;
    },
  };
}
