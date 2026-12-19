import { newIdempotencyKey } from '@outpost/api-client';

import type { DurableStore } from './durable-db';
import { joinStoragePath, scopeDirectoryKey } from './paths';
import type { BinaryFileStore } from './types';

export const MAIL_STAGED_INLINE_PLACEHOLDER_PREFIX = 'outpost-staged://';

export const ALLOWED_INLINE_IMAGE_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
]);

const HEIC_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'image/heic',
  'image/heif',
  'image/heic-sequence',
  'image/heif-sequence',
]);

export type StagedAttachmentStatus = 'staged' | 'uploading' | 'uploaded' | 'failed';

export class DurableStagingPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DurableStagingPathError';
  }
}

export class UnsupportedInlineImageTypeError extends Error {
  readonly contentType: string;

  constructor(contentType: string, message?: string) {
    super(
      message ??
        `Unsupported inline image content type "${contentType}". Inline images must be JPEG, PNG, GIF, or WebP.`,
    );
    this.name = 'UnsupportedInlineImageTypeError';
    this.contentType = contentType;
  }
}

export interface StagedMailAttachmentRecord {
  readonly id: string;
  readonly draftLocalKey: string;
  readonly pendingChangeId: string | null;
  readonly placeholderId: string | null;
  /** Relative path strictly inside the backup-excluded `pendingUploadsDir`. */
  readonly localRelPath: string;
  /** Resolved path under `pendingUploadsDir` (never inside Android/iOS `cacheDir`). */
  readonly absolutePath: string;
  readonly filename: string;
  readonly contentType: string;
  readonly byteSize: number;
  readonly isInline: boolean;
  readonly width: number | null;
  readonly height: number | null;
  readonly serverDraftId: string | null;
  readonly serverAttachmentId: string | null;
  readonly serverContentUrl: string | null;
  readonly status: StagedAttachmentStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StageMailAttachmentInput {
  readonly id?: string;
  readonly draftLocalKey: string;
  readonly pendingChangeId?: string | null;
  /**
   * Local HTML `src` placeholder token (defaults to `outpost-staged://<id>` for
   * inline images) rewritten to the server's `content_url` once uploaded.
   */
  readonly placeholderId?: string | null;
  readonly filename: string;
  readonly contentType: string;
  readonly bytes: Uint8Array;
  readonly isInline: boolean;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly serverDraftId?: string | null;
}

export interface PendingMailDraftLink {
  readonly localDraftId: string;
  readonly serverDraftId: string | null;
  readonly etag: string | null;
  /**
   * `false` when the draft ID came from a replayed `POST /api/v1/mail/drafts`
   * (creation-time copy) or after a 412 conflict, requiring `GET /api/v1/mail/drafts/{id}`
   * before the next `PUT`.
   */
  readonly etagTrusted: boolean;
  readonly createDispatched: boolean;
  readonly createIdempotencyKey: string | null;
  readonly sendIdempotencyKey: string | null;
  readonly hasCalendarInvite: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertPendingMailDraftLinkInput {
  readonly localDraftId: string;
  readonly serverDraftId?: string | null;
  readonly etag?: string | null;
  readonly etagTrusted?: boolean;
  readonly createDispatched?: boolean;
  readonly createIdempotencyKey?: string | null;
  readonly sendIdempotencyKey?: string | null;
  readonly hasCalendarInvite?: boolean;
}

export interface CreateDurableMailStagingStoreOptions {
  readonly durableStore: DurableStore;
  readonly binaryFiles: BinaryFileStore;
  /**
   * Backup-excluded persistent uploads directory (`layout.pendingUploadsDir`).
   * Must reside inside the durable file tier and NEVER inside `automaticCacheDir`
   * or Android `cacheDir` (ADR-0036).
   */
  readonly pendingUploadsDir: string;
  readonly durableFilesDir?: string;
  readonly automaticCacheDir?: string;
  readonly now?: () => string;
}

export interface DurableMailStagingStore {
  readonly pendingUploadsDir: string;
  stageAttachment(input: StageMailAttachmentInput): Promise<StagedMailAttachmentRecord>;
  getStagedAttachment(id: string): Promise<StagedMailAttachmentRecord | null>;
  listStagedAttachmentsForDraft(draftLocalKey: string): Promise<StagedMailAttachmentRecord[]>;
  readStagedAttachmentBytes(id: string): Promise<Uint8Array | null>;
  markAttachmentUploading(
    id: string,
    serverDraftId: string,
  ): Promise<StagedMailAttachmentRecord | null>;
  markAttachmentUploaded(
    id: string,
    result: {
      readonly serverDraftId: string;
      readonly serverAttachmentId: string;
      readonly serverContentUrl: string;
      readonly deleteLocalBytes?: boolean;
    },
  ): Promise<StagedMailAttachmentRecord | null>;
  markAttachmentFailed(id: string): Promise<StagedMailAttachmentRecord | null>;
  deleteStagedAttachment(id: string): Promise<boolean>;
  deleteUploadedLocalBytesForDraft(draftLocalKey: string): Promise<void>;
  bindStagedAttachmentsToServerDraft(
    draftLocalKey: string,
    serverDraftId: string,
  ): Promise<number>;
  cleanupDraftStaging(
    draftLocalKey: string,
    options?: { readonly keepDraftLink?: boolean },
  ): Promise<void>;
  getDraftLink(localDraftId: string): Promise<PendingMailDraftLink | null>;
  getDraftLinkByServerId(serverDraftId: string): Promise<PendingMailDraftLink | null>;
  upsertDraftLink(input: UpsertPendingMailDraftLinkInput): Promise<PendingMailDraftLink>;
  deleteDraftLink(localDraftId: string): Promise<boolean>;
}

interface RawStagedAttachmentRow {
  readonly id: string;
  readonly draft_local_key: string;
  readonly pending_change_id: string | null;
  readonly placeholder_id: string | null;
  readonly local_rel_path: string;
  readonly filename: string;
  readonly content_type: string;
  readonly byte_size: number;
  readonly is_inline: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly server_draft_id: string | null;
  readonly server_attachment_id: string | null;
  readonly server_content_url: string | null;
  readonly status: StagedAttachmentStatus;
  readonly created_at: string;
  readonly updated_at: string;
  readonly [key: string]: unknown;
}

interface RawDraftLinkRow {
  readonly local_draft_id: string;
  readonly server_draft_id: string | null;
  readonly etag: string | null;
  readonly etag_trusted: number;
  readonly create_dispatched: number;
  readonly create_idempotency_key: string | null;
  readonly send_idempotency_key: string | null;
  readonly has_calendar_invite: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly [key: string]: unknown;
}

const STAGED_ATTACHMENT_COLUMNS = `
  id,
  draft_local_key,
  pending_change_id,
  placeholder_id,
  local_rel_path,
  filename,
  content_type,
  byte_size,
  is_inline,
  width,
  height,
  server_draft_id,
  server_attachment_id,
  server_content_url,
  status,
  created_at,
  updated_at
`;

const DRAFT_LINK_COLUMNS = `
  local_draft_id,
  server_draft_id,
  etag,
  etag_trusted,
  create_dispatched,
  create_idempotency_key,
  send_idempotency_key,
  has_calendar_invite,
  created_at,
  updated_at
`;

export function buildStagedInlinePlaceholder(stagedId: string): string {
  const trimmed = stagedId.trim();
  if (!trimmed) {
    throw new Error('Staged attachment ID must not be empty');
  }
  return `${MAIL_STAGED_INLINE_PLACEHOLDER_PREFIX}${trimmed}`;
}

function normalizePathForComparison(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function isSameOrChildPath(candidate: string, parent: string): boolean {
  const normCandidate = normalizePathForComparison(candidate);
  const normParent = normalizePathForComparison(parent);
  if (!normCandidate || !normParent) {
    return false;
  }
  return normCandidate === normParent || normCandidate.startsWith(`${normParent}/`);
}

function validateStagingRoot(options: CreateDurableMailStagingStoreOptions): string {
  const pendingUploadsDir = normalizePathForComparison(options.pendingUploadsDir);
  if (!pendingUploadsDir) {
    throw new DurableStagingPathError('Durable staging pendingUploadsDir must not be empty');
  }
  if (
    options.automaticCacheDir &&
    isSameOrChildPath(pendingUploadsDir, options.automaticCacheDir)
  ) {
    throw new DurableStagingPathError(
      'Durable mail attachment staging must reside in the backup-excluded persistent file tier, never in automaticCacheDir or Android cacheDir (ADR-0036)',
    );
  }
  if (
    options.durableFilesDir &&
    !isSameOrChildPath(pendingUploadsDir, options.durableFilesDir)
  ) {
    throw new DurableStagingPathError(
      'Durable mail attachment staging pendingUploadsDir must reside inside durableFilesDir (ADR-0036)',
    );
  }
  return pendingUploadsDir;
}

function validateSafeRelativePath(relPath: string): string {
  const trimmed = relPath.trim();
  if (
    !trimmed ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('file://') ||
    trimmed.includes('\\') ||
    trimmed.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    throw new DurableStagingPathError(`Invalid relative staged attachment path: ${relPath}`);
  }
  return trimmed;
}

function normalizeContentType(raw: string): string {
  return raw.split(';')[0]?.trim().toLowerCase() ?? '';
}

function sanitizeFileExtension(filename: string, contentType: string): string {
  const match = /\.([a-zA-Z0-9]{1,8})$/.exec(filename.trim());
  if (match) {
    return `.${match[1]!.toLowerCase()}`;
  }
  switch (contentType) {
    case 'image/jpeg':
      return '.jpg';
    case 'image/png':
      return '.png';
    case 'image/gif':
      return '.gif';
    case 'image/webp':
      return '.webp';
    default:
      return '.bin';
  }
}

function decodeStagedRow(
  row: RawStagedAttachmentRow,
  pendingUploadsDir: string,
): StagedMailAttachmentRecord {
  const relPath = validateSafeRelativePath(row.local_rel_path);
  return {
    id: row.id,
    draftLocalKey: row.draft_local_key,
    pendingChangeId: row.pending_change_id ?? null,
    placeholderId: row.placeholder_id ?? null,
    localRelPath: relPath,
    absolutePath: joinStoragePath(pendingUploadsDir, relPath),
    filename: row.filename,
    contentType: row.content_type,
    byteSize: Number(row.byte_size),
    isInline: Number(row.is_inline) === 1,
    width: row.width !== null && row.width !== undefined ? Number(row.width) : null,
    height: row.height !== null && row.height !== undefined ? Number(row.height) : null,
    serverDraftId: row.server_draft_id ?? null,
    serverAttachmentId: row.server_attachment_id ?? null,
    serverContentUrl: row.server_content_url ?? null,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function decodeDraftLinkRow(row: RawDraftLinkRow): PendingMailDraftLink {
  return {
    localDraftId: row.local_draft_id,
    serverDraftId: row.server_draft_id ?? null,
    etag: row.etag ?? null,
    etagTrusted: Number(row.etag_trusted) === 1,
    createDispatched: Number(row.create_dispatched) === 1,
    createIdempotencyKey: row.create_idempotency_key ?? null,
    sendIdempotencyKey: row.send_idempotency_key ?? null,
    hasCalendarInvite: Number(row.has_calendar_invite) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Durable attachment / inline-image staging and draft-link metadata store
 * backed by `durable.db` (migration 3: `0003_wave1_mail_pending_staging`) and
 * the backup-excluded persistent file tier (`layout.pendingUploadsDir`, ADR-0036).
 */
export function createDurableMailStagingStore(
  options: CreateDurableMailStagingStoreOptions,
): DurableMailStagingStore {
  const pendingUploadsDir = validateStagingRoot(options);
  const { durableStore, binaryFiles } = options;
  const now = options.now ?? (() => new Date().toISOString());

  async function stageAttachment(
    input: StageMailAttachmentInput,
  ): Promise<StagedMailAttachmentRecord> {
    const draftLocalKey = input.draftLocalKey.trim();
    if (!draftLocalKey) {
      throw new Error('stageAttachment requires a non-empty draftLocalKey');
    }
    const filename = input.filename.trim() || 'attachment';
    const contentType = normalizeContentType(input.contentType) || 'application/octet-stream';

    if (input.isInline) {
      if (HEIC_CONTENT_TYPES.has(contentType)) {
        throw new UnsupportedInlineImageTypeError(
          contentType,
          `Inline image "${filename}" (${contentType}) must be converted to JPEG before durable staging.`,
        );
      }
      if (!ALLOWED_INLINE_IMAGE_CONTENT_TYPES.has(contentType)) {
        throw new UnsupportedInlineImageTypeError(contentType);
      }
    }

    const id = input.id?.trim() || `stg_${newIdempotencyKey()}`;
    const placeholderId =
      input.placeholderId !== undefined
        ? input.placeholderId
        : input.isInline
          ? buildStagedInlinePlaceholder(id)
          : null;
    const draftBucket = scopeDirectoryKey('user', draftLocalKey).replace(/^user_/, 'drf_');
    const safeIdSegment = id.replace(/[^a-zA-Z0-9_-]/g, '_');
    const ext = sanitizeFileExtension(filename, contentType);
    const localRelPath = validateSafeRelativePath(
      `mail-attachments/${draftBucket}/${safeIdSegment}${ext}`,
    );
    const absolutePath = joinStoragePath(pendingUploadsDir, localRelPath);
    const timestamp = now();

    // Write unsent bytes durably to the backup-excluded persistent tier BEFORE
    // committing the SQLite metadata row so no DB row points at missing bytes.
    await binaryFiles.writeBytes(absolutePath, input.bytes);

    try {
      return await durableStore.db.transaction(async (tx) => {
        await tx.run(
          `INSERT INTO mail_staged_attachments (
            id,
            draft_local_key,
            pending_change_id,
            placeholder_id,
            local_rel_path,
            filename,
            content_type,
            byte_size,
            is_inline,
            width,
            height,
            server_draft_id,
            server_attachment_id,
            server_content_url,
            status,
            created_at,
            updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'staged', ?, ?)`,
          [
            id,
            draftLocalKey,
            input.pendingChangeId ?? null,
            placeholderId,
            localRelPath,
            filename,
            contentType,
            input.bytes.byteLength,
            input.isInline ? 1 : 0,
            input.width ?? null,
            input.height ?? null,
            input.serverDraftId ?? null,
            timestamp,
            timestamp,
          ],
        );

        const inserted = await tx.getFirst<RawStagedAttachmentRow>(
          `SELECT ${STAGED_ATTACHMENT_COLUMNS} FROM mail_staged_attachments WHERE id = ?`,
          [id],
        );
        if (!inserted) {
          throw new Error(`Failed to read inserted staged mail attachment: ${id}`);
        }
        return decodeStagedRow(inserted, pendingUploadsDir);
      });
    } catch (error) {
      await binaryFiles.deleteFile(absolutePath).catch(() => undefined);
      throw error;
    }
  }

  async function getStagedAttachment(id: string): Promise<StagedMailAttachmentRecord | null> {
    const row = await durableStore.db.getFirst<RawStagedAttachmentRow>(
      `SELECT ${STAGED_ATTACHMENT_COLUMNS} FROM mail_staged_attachments WHERE id = ?`,
      [id],
    );
    return row ? decodeStagedRow(row, pendingUploadsDir) : null;
  }

  async function listStagedAttachmentsForDraft(
    draftLocalKey: string,
  ): Promise<StagedMailAttachmentRecord[]> {
    const rows = await durableStore.db.getAll<RawStagedAttachmentRow>(
      `SELECT ${STAGED_ATTACHMENT_COLUMNS}
       FROM mail_staged_attachments
       WHERE draft_local_key = ?
       ORDER BY created_at ASC, id ASC`,
      [draftLocalKey],
    );
    return rows.map((row) => decodeStagedRow(row, pendingUploadsDir));
  }

  async function readStagedAttachmentBytes(id: string): Promise<Uint8Array | null> {
    const record = await getStagedAttachment(id);
    if (!record) {
      return null;
    }
    return binaryFiles.readBytes(record.absolutePath);
  }

  async function markAttachmentUploading(
    id: string,
    serverDraftId: string,
  ): Promise<StagedMailAttachmentRecord | null> {
    const timestamp = now();
    return durableStore.db.transaction(async (tx) => {
      const result = await tx.run(
        `UPDATE mail_staged_attachments
         SET status = 'uploading', server_draft_id = ?, updated_at = ?
         WHERE id = ?`,
        [serverDraftId, timestamp, id],
      );
      if (result.changes === 0) {
        return null;
      }
      const row = await tx.getFirst<RawStagedAttachmentRow>(
        `SELECT ${STAGED_ATTACHMENT_COLUMNS} FROM mail_staged_attachments WHERE id = ?`,
        [id],
      );
      return row ? decodeStagedRow(row, pendingUploadsDir) : null;
    });
  }

  async function markAttachmentUploaded(
    id: string,
    result: {
      readonly serverDraftId: string;
      readonly serverAttachmentId: string;
      readonly serverContentUrl: string;
      readonly deleteLocalBytes?: boolean;
    },
  ): Promise<StagedMailAttachmentRecord | null> {
    const timestamp = now();
    const updated = await durableStore.db.transaction(async (tx) => {
      const runRes = await tx.run(
        `UPDATE mail_staged_attachments
         SET status = 'uploaded',
             server_draft_id = ?,
             server_attachment_id = ?,
             server_content_url = ?,
             updated_at = ?
         WHERE id = ?`,
        [
          result.serverDraftId,
          result.serverAttachmentId,
          result.serverContentUrl,
          timestamp,
          id,
        ],
      );
      if (runRes.changes === 0) {
        return null;
      }
      const row = await tx.getFirst<RawStagedAttachmentRow>(
        `SELECT ${STAGED_ATTACHMENT_COLUMNS} FROM mail_staged_attachments WHERE id = ?`,
        [id],
      );
      return row ? decodeStagedRow(row, pendingUploadsDir) : null;
    });

    if (updated && result.deleteLocalBytes !== false) {
      // Server now owns the uploaded bytes; delete local copy while retaining
      // the placeholder -> serverContentUrl mapping until the draft sends/discards.
      await binaryFiles.deleteFile(updated.absolutePath).catch(() => undefined);
    }
    return updated;
  }

  async function markAttachmentFailed(id: string): Promise<StagedMailAttachmentRecord | null> {
    const timestamp = now();
    return durableStore.db.transaction(async (tx) => {
      const runRes = await tx.run(
        `UPDATE mail_staged_attachments
         SET status = 'failed', updated_at = ?
         WHERE id = ?`,
        [timestamp, id],
      );
      if (runRes.changes === 0) {
        return null;
      }
      const row = await tx.getFirst<RawStagedAttachmentRow>(
        `SELECT ${STAGED_ATTACHMENT_COLUMNS} FROM mail_staged_attachments WHERE id = ?`,
        [id],
      );
      return row ? decodeStagedRow(row, pendingUploadsDir) : null;
    });
  }

  async function deleteStagedAttachment(id: string): Promise<boolean> {
    const existing = await getStagedAttachment(id);
    if (!existing) {
      return false;
    }
    const deleted = await durableStore.db.transaction(async (tx) => {
      const res = await tx.run(`DELETE FROM mail_staged_attachments WHERE id = ?`, [id]);
      return res.changes > 0;
    });
    if (deleted) {
      await binaryFiles.deleteFile(existing.absolutePath).catch(() => undefined);
    }
    return deleted;
  }

  async function deleteUploadedLocalBytesForDraft(draftLocalKey: string): Promise<void> {
    const rows = await listStagedAttachmentsForDraft(draftLocalKey);
    for (const row of rows) {
      if (row.status === 'uploaded') {
        await binaryFiles.deleteFile(row.absolutePath).catch(() => undefined);
      }
    }
  }

  async function bindStagedAttachmentsToServerDraft(
    draftLocalKey: string,
    serverDraftId: string,
  ): Promise<number> {
    const timestamp = now();
    return durableStore.db.transaction(async (tx) => {
      const res = await tx.run(
        `UPDATE mail_staged_attachments
         SET server_draft_id = ?, updated_at = ?
         WHERE draft_local_key = ?`,
        [serverDraftId, timestamp, draftLocalKey],
      );
      return res.changes;
    });
  }

  async function cleanupDraftStaging(
    draftLocalKey: string,
    cleanupOptions: { readonly keepDraftLink?: boolean } = {},
  ): Promise<void> {
    const staged = await listStagedAttachmentsForDraft(draftLocalKey);
    await Promise.all(
      staged.map((record) => binaryFiles.deleteFile(record.absolutePath).catch(() => undefined)),
    );
    await durableStore.db.transaction(async (tx) => {
      await tx.run('DELETE FROM mail_staged_attachments WHERE draft_local_key = ?', [
        draftLocalKey,
      ]);
      if (!cleanupOptions.keepDraftLink) {
        await tx.run('DELETE FROM mail_pending_drafts WHERE local_draft_id = ?', [draftLocalKey]);
      }
    });
  }

  async function getDraftLink(localDraftId: string): Promise<PendingMailDraftLink | null> {
    const row = await durableStore.db.getFirst<RawDraftLinkRow>(
      `SELECT ${DRAFT_LINK_COLUMNS} FROM mail_pending_drafts WHERE local_draft_id = ?`,
      [localDraftId],
    );
    return row ? decodeDraftLinkRow(row) : null;
  }

  async function getDraftLinkByServerId(
    serverDraftId: string,
  ): Promise<PendingMailDraftLink | null> {
    const row = await durableStore.db.getFirst<RawDraftLinkRow>(
      `SELECT ${DRAFT_LINK_COLUMNS} FROM mail_pending_drafts WHERE server_draft_id = ?`,
      [serverDraftId],
    );
    return row ? decodeDraftLinkRow(row) : null;
  }

  async function upsertDraftLink(
    input: UpsertPendingMailDraftLinkInput,
  ): Promise<PendingMailDraftLink> {
    const localDraftId = input.localDraftId.trim();
    if (!localDraftId) {
      throw new Error('upsertDraftLink requires a non-empty localDraftId');
    }
    const timestamp = now();
    return durableStore.db.transaction(async (tx) => {
      const existing = await tx.getFirst<RawDraftLinkRow>(
        `SELECT ${DRAFT_LINK_COLUMNS} FROM mail_pending_drafts WHERE local_draft_id = ?`,
        [localDraftId],
      );

      if (!existing) {
        await tx.run(
          `INSERT INTO mail_pending_drafts (
            local_draft_id,
            server_draft_id,
            etag,
            etag_trusted,
            create_dispatched,
            create_idempotency_key,
            send_idempotency_key,
            has_calendar_invite,
            created_at,
            updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            localDraftId,
            input.serverDraftId ?? null,
            input.etag ?? null,
            input.etagTrusted ? 1 : 0,
            input.createDispatched ? 1 : 0,
            input.createIdempotencyKey ?? null,
            input.sendIdempotencyKey ?? null,
            input.hasCalendarInvite ? 1 : 0,
            timestamp,
            timestamp,
          ],
        );
      } else {
        const nextServerDraftId =
          input.serverDraftId !== undefined ? input.serverDraftId : existing.server_draft_id;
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
        const nextSendKey =
          input.sendIdempotencyKey !== undefined
            ? input.sendIdempotencyKey
            : existing.send_idempotency_key;
        const nextCalendarInvite =
          input.hasCalendarInvite !== undefined
            ? input.hasCalendarInvite
              ? 1
              : 0
            : Number(existing.has_calendar_invite);

        await tx.run(
          `UPDATE mail_pending_drafts
           SET server_draft_id = ?,
               etag = ?,
               etag_trusted = ?,
               create_dispatched = ?,
               create_idempotency_key = ?,
               send_idempotency_key = ?,
               has_calendar_invite = ?,
               updated_at = ?
           WHERE local_draft_id = ?`,
          [
            nextServerDraftId,
            nextEtag,
            nextEtagTrusted,
            nextCreateDispatched,
            nextCreateKey,
            nextSendKey,
            nextCalendarInvite,
            timestamp,
            localDraftId,
          ],
        );
      }

      const row = await tx.getFirst<RawDraftLinkRow>(
        `SELECT ${DRAFT_LINK_COLUMNS} FROM mail_pending_drafts WHERE local_draft_id = ?`,
        [localDraftId],
      );
      if (!row) {
        throw new Error(`Failed to read upserted mail_pending_drafts row: ${localDraftId}`);
      }
      return decodeDraftLinkRow(row);
    });
  }

  async function deleteDraftLink(localDraftId: string): Promise<boolean> {
    return durableStore.db.transaction(async (tx) => {
      const res = await tx.run('DELETE FROM mail_pending_drafts WHERE local_draft_id = ?', [
        localDraftId,
      ]);
      return res.changes > 0;
    });
  }

  return {
    pendingUploadsDir,
    stageAttachment,
    getStagedAttachment,
    listStagedAttachmentsForDraft,
    readStagedAttachmentBytes,
    markAttachmentUploading,
    markAttachmentUploaded,
    markAttachmentFailed,
    deleteStagedAttachment,
    deleteUploadedLocalBytesForDraft,
    bindStagedAttachmentsToServerDraft,
    cleanupDraftStaging,
    getDraftLink,
    getDraftLinkByServerId,
    upsertDraftLink,
    deleteDraftLink,
  };
}
