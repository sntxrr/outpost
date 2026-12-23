import { newIdempotencyKey } from '@outpost/api-client';

import {
  MOBILE_CAPABILITIES,
  formatCapabilityGateMessage,
  hasCapability,
  type CapabilitySource,
} from '../auth/capabilities';
import { sha256Hex, sha256HexBytes } from '../core/sha256';
import type { DurableStore, PendingChangeRecord } from '../storage/durable-db';
import {
  createDurableDriveStagingStore,
  type DriveConflictKind,
  type DriveConflictSnapshot,
  type DriveLastModifiedSource,
  type DurableDriveStagingStore,
} from '../storage/durable-drive-staging';
import { joinStoragePath } from '../storage/paths';
import { evictDriveSearchItems, upsertDriveSearchItems } from '../storage/search-index';
import type { BinaryFileStore, StorageFilesystem } from '../storage/types';
import type { PendingChangesEngine } from './engine';
import { classifyHttpReplayResponse } from './registry';
import type {
  PendingActionReplayRule,
  PendingChangesRegistry,
  PendingReplayContext,
  PendingReplayOutcome,
} from './types';

/**
 * Written replay rules for unified offline Drive mutations (ADR-0036, ADR-0038, ADR-0039):
 *
 * - Queues offline file creates, file edits, folder creates, renames, moves, and
 *   Trash-only deletes (`POST /api/v1/drive/trash`, never permanent purge).
 * - Replays in causal dependency order: parent folder creates before children,
 *   waiting on S3 `202 Accepted` `job_id`s before dependent steps run, chaining each
 *   completed step's `write_etag` into subsequent queued mutations on that item, and
 *   never blocking independent folders/subtrees behind one conflicted item.
 * - Preserves `POST /api/v1/drive/trash/impact` active Share Link holds on reconnect.
 * - On `412 version_conflict` / `409` collision / `404` edit-vs-remote-delete,
 *   compares `content_sha256` (or remote bytes when absent) to self-heal identical
 *   edits, and stages genuine conflicts in `drive_conflicts` with timestamps and
 *   device attribution (`last_modified_device_name` / `last_modified_source`) for
 *   first-class Keep mine / Keep the server's / Keep both resolution.
 * - Gates structural offline mutations (rename, move, Trash) on the named
 *   `drive_mutation_preconditions` capability against older Outpost Instances (ADR-0037).
 */

export const DRIVE_JOB_POLL_MS = 1_000;
/** Backwards-compatible alias for the S3 Drive job poll interval. */
export const DRIVE_TRASH_JOB_POLL_MS = DRIVE_JOB_POLL_MS;
export const DRIVE_DEFAULT_SIMPLE_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;
export const DRIVE_DEFAULT_TUS_CHUNK_BYTES = 4 * 1024 * 1024;
export const DRIVE_CONFLICT_TEXT_PREVIEW_MAX_BYTES = 512 * 1024;

export const LOCAL_DRIVE_ID_PREFIX = 'local_drv_';
export const LOCAL_DRIVE_FOLDER_ID_PREFIX = 'local_drv_fld_';
export const LOCAL_DRIVE_FILE_ID_PREFIX = 'local_drv_file_';

export const DRIVE_PENDING_ACTIONS = {
  FOLDER_CREATE: 'drive.folder.create',
  FILE_CREATE: 'drive.file.create',
  FILE_EDIT: 'drive.file.edit',
  ITEM_RENAME: 'drive.item.rename',
  ITEM_MOVE: 'drive.item.move',
  ITEM_TRASH: 'drive.item.trash',
} as const;

export type DrivePendingAction =
  (typeof DRIVE_PENDING_ACTIONS)[keyof typeof DRIVE_PENDING_ACTIONS];

/**
 * Drive actions that stay strictly online-only (never queued in Pending Changes).
 * Permanent Trash purge is explicitly excluded from offline writes (ADR-0039).
 */
export const ONLINE_ONLY_DRIVE_ACTIONS: readonly string[] = [
  'drive.trash.delete_forever',
  'drive.trash.empty',
  'drive.trash.restore',
  'drive.item.copy',
] as const;

const ONLINE_ONLY_DRIVE_ACTION_SET: ReadonlySet<string> = new Set(ONLINE_ONLY_DRIVE_ACTIONS);

export const DRIVE_QUEUE_ERROR_CODES = {
  DELETE_ACTIVE_SHARE_HOLD: 'drive_delete_active_share_hold',
  DELETE_JOB_PENDING: 'drive_delete_job_pending',
  DELETE_JOB_FAILED: 'drive_delete_job_failed',
  JOB_PENDING: 'drive_job_pending',
  JOB_FAILED: 'drive_job_failed',
  INVALID_DRIVE_RESPONSE: 'invalid_drive_response',
  PARENT_NOT_CREATED: 'drive_parent_not_created',
  ITEM_NOT_CREATED: 'drive_item_not_created',
  STAGED_FILE_MISSING: 'drive_staged_file_missing',
  VERSION_CONFLICT: 'drive_version_conflict',
  EDIT_VS_REMOTE_DELETE: 'drive_edit_vs_remote_delete',
  NAME_COLLISION: 'drive_name_collision',
  MOVE_CONFLICT: 'drive_move_conflict',
  TRASH_CONFLICT: 'drive_trash_conflict',
  CAPABILITY_REQUIRED_MUTATION_PRECONDITIONS: `capability_required:${MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS}`,
} as const;

export class OnlineOnlyDriveActionError extends Error {
  readonly action: string;

  constructor(action: string) {
    super(`Drive action "${action}" requires a connection and cannot be queued offline.`);
    this.name = 'OnlineOnlyDriveActionError';
    this.action = action;
  }
}

export class DriveTrashShareWarningRequiredError extends Error {
  readonly activeShareCount: number;

  constructor(activeShareCount: number) {
    super(
      `Moving this item to Trash revokes ${activeShareCount} active Share Link${
        activeShareCount === 1 ? '' : 's'
      }. Confirm with the User before queueing.`,
    );
    this.name = 'DriveTrashShareWarningRequiredError';
    this.activeShareCount = activeShareCount;
  }
}

export class DriveCapabilityRequiredError extends Error {
  readonly capability: string;

  constructor(capability: string = MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS) {
    super(formatCapabilityGateMessage(capability));
    this.name = 'DriveCapabilityRequiredError';
    this.capability = capability;
  }
}

export function isOnlineOnlyDriveAction(action: string): boolean {
  return ONLINE_ONLY_DRIVE_ACTION_SET.has(action.trim());
}

export function assertDriveActionQueueable(action: string): void {
  if (isOnlineOnlyDriveAction(action)) {
    throw new OnlineOnlyDriveActionError(action.trim());
  }
}

export function isLocalDriveId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.trim().startsWith(LOCAL_DRIVE_ID_PREFIX);
}

export function newLocalDriveFolderId(): string {
  return `${LOCAL_DRIVE_FOLDER_ID_PREFIX}${newIdempotencyKey()}`;
}

export function newLocalDriveFileId(): string {
  return `${LOCAL_DRIVE_FILE_ID_PREFIX}${newIdempotencyKey()}`;
}

export function driveItemQueueKey(itemId: string): string {
  return `drive:${itemId}`;
}

export function driveTrashNeedsShareWarning(
  knownActiveShareCount: number | null | undefined,
): boolean {
  return (knownActiveShareCount ?? 0) > 0;
}

/**
 * Returns `true` when the connected Outpost Instance advertises
 * `drive_mutation_preconditions` (ADR-0037, ADR-0039) so offline structural
 * Drive mutations (rename, move, Trash delete) can safely carry `If-Match` /
 * `expected_write_etag` and `Idempotency-Key`.
 */
export function canQueueOfflineDriveStructuralMutation(
  capabilities: CapabilitySource,
): boolean {
  return hasCapability(capabilities, MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS);
}

export function getDriveMutationPreconditionsNotice(): string {
  return formatCapabilityGateMessage(MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS);
}

/**
 * Formats the canonical ADR-0039 conflict copy name for **Keep both**:
 * `<name> (Conflict from <device> <YYYY-MM-DD>).<ext>` (or without `.<ext>` for
 * folders / extensionless filenames).
 */
export function formatDriveConflictCopyName(
  itemName: string,
  deviceName?: string | null,
  isoTimestamp?: string | null,
): string {
  const cleanName = itemName.trim() || 'Untitled';
  const sanitizedDevice =
    (deviceName ?? '')
      .replace(/[/\\:*?"<>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || 'This device';
  const parsed = isoTimestamp ? new Date(isoTimestamp) : new Date();
  const datePart = Number.isNaN(parsed.getTime())
    ? new Date().toISOString().slice(0, 10)
    : parsed.toISOString().slice(0, 10);
  const suffix = ` (Conflict from ${sanitizedDevice} ${datePart})`;

  const dot = cleanName.lastIndexOf('.');
  if (dot > 0 && dot < cleanName.length - 1) {
    return `${cleanName.slice(0, dot)}${suffix}${cleanName.slice(dot)}`;
  }
  return `${cleanName}${suffix}`;
}

const SOURCE_LABELS: Readonly<Record<DriveLastModifiedSource, string>> = {
  drive: 'Outpost Drive',
  mobile: 'Outpost Mobile',
  desktop: 'Outpost Desktop',
  web: 'Web',
  mcp: 'MCP client',
  server: 'Outpost server',
  external: 'External change',
};

/**
 * Formats a concise, human-readable attribution label from server
 * `last_modified_device_name` and `last_modified_source`.
 */
export function formatDriveAttributionLabel(
  deviceName: string | null | undefined,
  source: DriveLastModifiedSource | null | undefined,
): string {
  const cleanDevice = deviceName?.trim() ?? '';
  const sourceLabel = source ? SOURCE_LABELS[source] : null;
  if (cleanDevice && sourceLabel) {
    if (cleanDevice.toLowerCase() === sourceLabel.toLowerCase()) {
      return cleanDevice;
    }
    return `${cleanDevice} (${sourceLabel})`;
  }
  if (cleanDevice) {
    return cleanDevice;
  }
  if (sourceLabel) {
    return sourceLabel;
  }
  return 'Another device';
}

// -----------------------------------------------------------------------------
// Payloads
// -----------------------------------------------------------------------------

export interface DriveFolderCreatePayload {
  readonly localFolderId: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly localModifiedAt: string;
  readonly localDeviceName?: string | null;
  readonly reuseExisting?: boolean;
  readonly conflictCopyRename?: boolean;
}

export interface DriveFileCreatePayload {
  readonly localItemId: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly mimeType?: string | null;
  readonly byteSize: number;
  readonly contentSha256: string;
  /** Durable path relative to `pendingUploadsDir` (or absolute path inside durable files). */
  readonly localRelPath?: string | null;
  /** UTF-8 text payload for inline creates (e.g. `.md` / `.txt` files). */
  readonly inlineTextContent?: string | null;
  readonly localModifiedAt: string;
  readonly localDeviceName?: string | null;
  readonly collisionPolicy?: 'create_only' | 'replace' | 'keep_both';
  readonly tusUploadUrl?: string | null;
  readonly forceOverwrite?: boolean;
}

export interface DriveFileEditPayload {
  readonly itemId: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly mimeType?: string | null;
  readonly byteSize: number;
  readonly contentSha256: string;
  readonly localRelPath?: string | null;
  readonly inlineTextContent?: string | null;
  readonly baseWriteEtag?: string | null;
  readonly localModifiedAt: string;
  readonly localDeviceName?: string | null;
  readonly tusUploadUrl?: string | null;
  readonly forceOverwrite?: boolean;
  /** Set by Keep mine on `edit_vs_remote_delete` so the edit recreates the file. */
  readonly recreateIfDeleted?: boolean;
}

export interface DriveItemRenamePayload {
  readonly itemId: string;
  readonly kind: 'file' | 'folder';
  readonly name: string;
  readonly previousName: string;
  readonly parentId?: string | null;
  readonly expectedWriteEtag?: string | null;
  readonly localModifiedAt: string;
  readonly localDeviceName?: string | null;
  readonly renameJobId?: string;
  readonly forceOverwrite?: boolean;
}

export interface DriveItemMovePayload {
  readonly itemId: string;
  readonly kind: 'file' | 'folder';
  readonly name: string;
  readonly sourceParentId?: string | null;
  readonly destinationId: string | null;
  readonly expectedWriteEtag?: string | null;
  readonly localModifiedAt: string;
  readonly localDeviceName?: string | null;
  readonly moveJobId?: string;
  readonly forceOverwrite?: boolean;
}

export interface DriveItemTrashPayload {
  readonly itemId: string;
  readonly name: string;
  readonly kind: 'file' | 'folder';
  /** Active Share Links the User already confirmed revoking when deleting offline. */
  readonly confirmedActiveShareCount: number;
  /** Active Share Links the server reported when the delete was held on reconnect. */
  readonly observedActiveShareCount?: number;
  /** Optional strong `write_etag` precondition checked by `POST /api/v1/drive/trash`. */
  readonly expectedWriteEtag?: string | null;
  readonly localModifiedAt?: string;
  readonly localDeviceName?: string | null;
  readonly forceOverwrite?: boolean;
  /** Durable S3 job ID from a `202 Accepted` Trash response, polled until it finishes. */
  readonly trashJobId?: string;
}

export interface DriveReplayRulesDeps {
  readonly durableStore: DurableStore;
  /** Optional staging store (defaults to a store opened over `durableStore`). */
  readonly driveStagingStore?: DurableDriveStagingStore;
  /** Optional capability source used to gate structural mutations on older Instances (ADR-0037). */
  readonly getCapabilities?: () => CapabilitySource;
  /** Optional binary file store for reading staged offline payloads & saving server conflict copies. */
  readonly binaryFiles?: BinaryFileStore;
  /** Optional filesystem for ensuring/removing staging directories. */
  readonly filesystem?: StorageFilesystem;
  /** Backup-excluded durable directory for staged offline uploads and conflict copies. */
  readonly pendingUploadsDir?: string;
  /** Max simple-upload payload size before switching to `tus` v1.0 (default 5 MiB). */
  readonly maxSimpleUploadBytes?: number;
  /** Chunk size for `tus` v1.0 uploads (default 4 MiB). */
  readonly tusChunkBytes?: number;
  /** Optional current device name stamped onto conflict copies & local conflict versions. */
  readonly getLocalDeviceName?: () => string | null | undefined;
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

const NOT_FOUND_STATUSES = new Set([404, 410]);
const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asTrimmedString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isStrongETag(value: string | null | undefined): value is string {
  if (!value) {
    return false;
  }
  const trimmed = value.trim();
  return trimmed.length >= 3 && trimmed.startsWith('"') && trimmed.endsWith('"') && !trimmed.startsWith('W/');
}

function encodeBase64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_CHARS[(triple >> 18) & 63]!;
    out += BASE64_CHARS[(triple >> 12) & 63]!;
    out += has1 ? BASE64_CHARS[(triple >> 6) & 63]! : '=';
    out += has2 ? BASE64_CHARS[triple & 63]! : '=';
  }
  return out;
}

function buildTusUploadMetadata(fields: Readonly<Record<string, string | null | undefined>>): string {
  const entries: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value !== null && value !== undefined && value.length > 0) {
      entries.push(`${key} ${encodeBase64Utf8(value)}`);
    }
  }
  return entries.join(',');
}

function isLikelyTextMimeOrName(mimeType: string | null | undefined, fileName: string): boolean {
  const mime = (mimeType ?? '').trim().toLowerCase();
  if (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/javascript' ||
    mime === 'application/x-yaml' ||
    mime === 'application/yaml'
  ) {
    return true;
  }
  const lower = fileName.trim().toLowerCase();
  return /\.(md|markdown|txt|csv|tsv|json|ya?ml|toml|xml|html?|css|js|ts|tsx|jsx|go|rs|py|sh|ini|cfg|log)$/.test(
    lower,
  );
}

function decodeUtf8IfPreviewable(
  bytes: Uint8Array,
  mimeType: string | null | undefined,
  fileName: string,
): string | null {
  if (bytes.byteLength > DRIVE_CONFLICT_TEXT_PREVIEW_MAX_BYTES) {
    return null;
  }
  if (!isLikelyTextMimeOrName(mimeType, fileName)) {
    return null;
  }
  try {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

function sanitizeFileSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[/\\:*?"<>|\x00-\x1f]/g, '_')
    .replace(/^\.+/, '');
  return cleaned.slice(0, 120) || 'file';
}

interface RemoteDriveItemInfo {
  readonly id: string;
  readonly kind: 'file' | 'folder';
  readonly name: string;
  readonly path: string | null;
  readonly parentId: string | null;
  readonly mimeType: string | null;
  readonly sizeBytes: number | null;
  readonly writeEtag: string | null;
  readonly contentSha256: string | null;
  readonly modifiedAt: string | null;
  readonly lastModifiedDeviceName: string | null;
  readonly lastModifiedSource: DriveLastModifiedSource | null;
}

const VALID_SOURCES = new Set<DriveLastModifiedSource>([
  'drive',
  'mobile',
  'desktop',
  'web',
  'mcp',
  'server',
  'external',
]);

function parseRemoteDriveItem(raw: unknown): RemoteDriveItemInfo | null {
  const rec = asRecord(raw);
  if (!rec) {
    return null;
  }
  const id = asTrimmedString(rec.id);
  const name = asTrimmedString(rec.name);
  if (!id || !name) {
    return null;
  }
  const rawSource = asTrimmedString(rec.last_modified_source)?.toLowerCase() as
    | DriveLastModifiedSource
    | undefined;
  const source = rawSource && VALID_SOURCES.has(rawSource) ? rawSource : null;
  const kind = rec.kind === 'folder' ? 'folder' : 'file';
  return {
    id,
    kind,
    name,
    path: asTrimmedString(rec.path),
    parentId: asTrimmedString(rec.parent_id),
    mimeType: asTrimmedString(rec.mime_type),
    sizeBytes: typeof rec.size_bytes === 'number' && Number.isFinite(rec.size_bytes) ? rec.size_bytes : null,
    writeEtag: asTrimmedString(rec.write_etag) ?? asTrimmedString(rec.etag),
    contentSha256: asTrimmedString(rec.content_sha256)?.toLowerCase() ?? null,
    modifiedAt: asTrimmedString(rec.modified_at),
    lastModifiedDeviceName: asTrimmedString(rec.last_modified_device_name),
    lastModifiedSource: source,
  };
}

function extractWriteEtagFromResponse(data: unknown, etagHeader: string | null): string | null {
  const rec = asRecord(data);
  const fromBody =
    asTrimmedString(rec?.write_etag) ??
    asTrimmedString(asRecord(rec?.item)?.write_etag) ??
    asTrimmedString(rec?.etag);
  if (isStrongETag(fromBody)) {
    return fromBody;
  }
  if (isStrongETag(etagHeader)) {
    return etagHeader.trim();
  }
  return null;
}

function extractContentSha256FromResponse(data: unknown): string | null {
  const rec = asRecord(data);
  const sha =
    asTrimmedString(rec?.content_sha256) ?? asTrimmedString(asRecord(rec?.item)?.content_sha256);
  return sha ? sha.toLowerCase() : null;
}

async function fetchRemoteDriveItem(
  ctx: PendingReplayContext<unknown>,
  itemId: string,
): Promise<RemoteDriveItemInfo | null> {
  try {
    const res = await ctx.sendRequest(
      `/api/v1/drive/items/${encodeURIComponent(itemId)}?show_hidden=true`,
      {
        method: 'GET',
        includeIdempotencyKey: false,
        includeIfMatch: false,
      },
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    const body = (await res.json()) as unknown;
    return parseRemoteDriveItem(body);
  } catch {
    return null;
  }
}

async function findRemoteItemByNameInParent(
  ctx: PendingReplayContext<unknown>,
  parentId: string | null,
  name: string,
): Promise<RemoteDriveItemInfo | null> {
  try {
    const params = new URLSearchParams({ show_hidden: 'true', limit: '200' });
    if (parentId) {
      params.set('parent_id', parentId);
    }
    let cursor: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      if (cursor) {
        params.set('cursor', cursor);
      }
      const res = await ctx.sendRequest(`/api/v1/drive/items?${params.toString()}`, {
        method: 'GET',
        includeIdempotencyKey: false,
        includeIfMatch: false,
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return null;
      }
      const body = asRecord(await res.json());
      const items = Array.isArray(body?.items) ? body.items : [];
      for (const entry of items) {
        const parsed = parseRemoteDriveItem(entry);
        if (parsed && parsed.name === name) {
          return parsed;
        }
      }
      if (!body?.has_more || typeof body.next_cursor !== 'string' || !body.next_cursor) {
        break;
      }
      cursor = body.next_cursor;
    }
  } catch {
    return null;
  }
  return null;
}

async function downloadRemoteBytes(
  ctx: PendingReplayContext<unknown>,
  itemId: string,
): Promise<Uint8Array | null> {
  try {
    const res = await ctx.sendRequest(
      `/api/v1/drive/items/${encodeURIComponent(itemId)}/download`,
      {
        method: 'GET',
        includeIdempotencyKey: false,
        includeIfMatch: false,
        headers: { Accept: '*/*' },
      },
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    return new Uint8Array(await res.arrayBuffer());
  } catch {
    return null;
  }
}

async function findPendingCreateDependencyId(
  durableStore: DurableStore,
  localItemId: string | null | undefined,
): Promise<string | null> {
  if (!isLocalDriveId(localItemId)) {
    return null;
  }
  const rows = await durableStore.listPendingChangesForItem(driveItemQueueKey(localItemId!));
  const createRow = rows.find(
    (row) =>
      row.action === DRIVE_PENDING_ACTIONS.FOLDER_CREATE ||
      row.action === DRIVE_PENDING_ACTIONS.FILE_CREATE,
  );
  return createRow?.id ?? null;
}

function mergeDependsOnIds(
  explicit: readonly string[] | undefined,
  discovered: readonly (string | null | undefined)[],
): readonly string[] | undefined {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of [...(explicit ?? []), ...discovered]) {
    const clean = id?.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out.length > 0 ? out : undefined;
}

// -----------------------------------------------------------------------------
// Enqueue helpers
// -----------------------------------------------------------------------------

export interface EnqueueDriveFolderCreateInput {
  readonly name: string;
  readonly parentId?: string | null;
  readonly localFolderId?: string;
  readonly localDeviceName?: string | null;
  readonly localModifiedAt?: string;
  readonly reuseExisting?: boolean;
  readonly dependsOnIds?: readonly string[];
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => Promise<void> | void;
}

export interface EnqueueDriveFolderCreateResult {
  readonly localFolderId: string;
  readonly record: PendingChangeRecord;
}

export async function enqueueDriveFolderCreate(
  engine: PendingChangesEngine,
  durableStore: DurableStore,
  input: EnqueueDriveFolderCreateInput,
  driveStagingStore?: DurableDriveStagingStore,
): Promise<EnqueueDriveFolderCreateResult> {
  const name = input.name.trim();
  if (!name) {
    throw new Error('enqueueDriveFolderCreate requires a non-empty folder name.');
  }
  const localFolderId = input.localFolderId?.trim() || newLocalDriveFolderId();
  const parentId = input.parentId?.trim() || null;
  const parentDepId = await findPendingCreateDependencyId(durableStore, parentId);
  const staging = driveStagingStore ?? createDurableDriveStagingStore({ durableStore });
  const idempotencyKey = newIdempotencyKey();
  const localModifiedAt = input.localModifiedAt ?? new Date().toISOString();

  await staging.upsertLink({
    localId: localFolderId,
    kind: 'folder',
    parentId,
    name,
    createDispatched: false,
    createIdempotencyKey: idempotencyKey,
  });

  const record = await engine.enqueue<DriveFolderCreatePayload>({
    itemKey: driveItemQueueKey(localFolderId),
    entityType: 'drive',
    entityId: localFolderId,
    action: DRIVE_PENDING_ACTIONS.FOLDER_CREATE,
    idempotencyKey,
    dependsOnIds: mergeDependsOnIds(input.dependsOnIds, [parentDepId]),
    payload: {
      localFolderId,
      name,
      parentId,
      localModifiedAt,
      ...(input.localDeviceName ? { localDeviceName: input.localDeviceName } : {}),
      ...(input.reuseExisting ? { reuseExisting: true } : {}),
    },
    displayLabel: `Create folder “${name}”`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });

  return { localFolderId, record };
}

export interface EnqueueDriveFileCreateInput {
  readonly name: string;
  readonly parentId?: string | null;
  readonly localItemId?: string;
  readonly mimeType?: string | null;
  /** Raw bytes (either `bytes`, `textContent`, or an already-staged `localRelPath` + `contentSha256` + `byteSize`). */
  readonly bytes?: Uint8Array;
  readonly textContent?: string;
  readonly localRelPath?: string | null;
  readonly byteSize?: number;
  readonly contentSha256?: string;
  readonly localDeviceName?: string | null;
  readonly localModifiedAt?: string;
  readonly collisionPolicy?: 'create_only' | 'replace' | 'keep_both';
  readonly dependsOnIds?: readonly string[];
  readonly binaryFiles?: BinaryFileStore;
  readonly filesystem?: StorageFilesystem;
  readonly pendingUploadsDir?: string;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => Promise<void> | void;
}

export interface EnqueueDriveFileCreateResult {
  readonly localItemId: string;
  readonly contentSha256: string;
  readonly record: PendingChangeRecord;
}

export async function enqueueDriveFileCreate(
  engine: PendingChangesEngine,
  durableStore: DurableStore,
  input: EnqueueDriveFileCreateInput,
  driveStagingStore?: DurableDriveStagingStore,
): Promise<EnqueueDriveFileCreateResult> {
  const name = input.name.trim();
  if (!name) {
    throw new Error('enqueueDriveFileCreate requires a non-empty file name.');
  }
  const localItemId = input.localItemId?.trim() || newLocalDriveFileId();
  const parentId = input.parentId?.trim() || null;
  const parentDepId = await findPendingCreateDependencyId(durableStore, parentId);
  const staging = driveStagingStore ?? createDurableDriveStagingStore({ durableStore });
  const idempotencyKey = newIdempotencyKey();
  const localModifiedAt = input.localModifiedAt ?? new Date().toISOString();

  let localRelPath = input.localRelPath?.trim() || null;
  let inlineTextContent: string | null = null;
  let byteSize = input.byteSize ?? 0;
  let contentSha256 = input.contentSha256?.trim().toLowerCase() ?? '';

  if (input.bytes) {
    byteSize = input.bytes.byteLength;
    contentSha256 = contentSha256 || sha256HexBytes(input.bytes);
    if (input.binaryFiles && input.pendingUploadsDir) {
      const rel = `drive-pending/${localItemId}/${sanitizeFileSegment(name)}`;
      const fullPath = joinStoragePath(input.pendingUploadsDir, rel);
      if (input.filesystem) {
        await input.filesystem.ensureDir(
          joinStoragePath(input.pendingUploadsDir, 'drive-pending', localItemId),
        );
      }
      await input.binaryFiles.writeBytes(fullPath, input.bytes);
      localRelPath = rel;
    }
    const textPreview = decodeUtf8IfPreviewable(input.bytes, input.mimeType, name);
    if (textPreview !== null && !localRelPath) {
      inlineTextContent = textPreview;
    }
  } else if (typeof input.textContent === 'string') {
    const encoded = new TextEncoder().encode(input.textContent);
    byteSize = encoded.byteLength;
    contentSha256 = contentSha256 || sha256Hex(input.textContent);
    inlineTextContent = input.textContent;
  }

  if (!contentSha256) {
    throw new Error('enqueueDriveFileCreate requires bytes, textContent, or contentSha256.');
  }

  await staging.upsertLink({
    localId: localItemId,
    kind: 'file',
    parentId,
    name,
    contentSha256,
    createDispatched: false,
    createIdempotencyKey: idempotencyKey,
  });

  const record = await engine.enqueue<DriveFileCreatePayload>({
    itemKey: driveItemQueueKey(localItemId),
    entityType: 'drive',
    entityId: localItemId,
    action: DRIVE_PENDING_ACTIONS.FILE_CREATE,
    idempotencyKey,
    dependsOnIds: mergeDependsOnIds(input.dependsOnIds, [parentDepId]),
    payload: {
      localItemId,
      name,
      parentId,
      ...(input.mimeType ? { mimeType: input.mimeType } : {}),
      byteSize,
      contentSha256,
      ...(localRelPath ? { localRelPath } : {}),
      ...(inlineTextContent !== null ? { inlineTextContent } : {}),
      localModifiedAt,
      ...(input.localDeviceName ? { localDeviceName: input.localDeviceName } : {}),
      collisionPolicy: input.collisionPolicy ?? 'create_only',
    },
    displayLabel: `Upload “${name}”`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });

  return { localItemId, contentSha256, record };
}

export interface EnqueueDriveFileEditInput {
  readonly itemId: string;
  readonly name: string;
  readonly parentId?: string | null;
  readonly mimeType?: string | null;
  readonly bytes?: Uint8Array;
  readonly textContent?: string;
  readonly localRelPath?: string | null;
  readonly byteSize?: number;
  readonly contentSha256?: string;
  readonly baseWriteEtag?: string | null;
  readonly localDeviceName?: string | null;
  readonly localModifiedAt?: string;
  readonly dependsOnIds?: readonly string[];
  readonly binaryFiles?: BinaryFileStore;
  readonly filesystem?: StorageFilesystem;
  readonly pendingUploadsDir?: string;
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => Promise<void> | void;
}

export async function enqueueDriveFileEdit(
  engine: PendingChangesEngine,
  durableStore: DurableStore,
  input: EnqueueDriveFileEditInput,
  driveStagingStore?: DurableDriveStagingStore,
): Promise<PendingChangeRecord> {
  const itemId = input.itemId.trim();
  if (!itemId) {
    throw new Error('enqueueDriveFileEdit requires a non-empty itemId.');
  }
  const name = input.name.trim() || 'File';
  const parentId = input.parentId?.trim() || null;
  const parentDepId = await findPendingCreateDependencyId(durableStore, parentId);
  const staging = driveStagingStore ?? createDurableDriveStagingStore({ durableStore });
  const localModifiedAt = input.localModifiedAt ?? new Date().toISOString();
  const editKey = newIdempotencyKey();

  let localRelPath = input.localRelPath?.trim() || null;
  let inlineTextContent: string | null = null;
  let byteSize = input.byteSize ?? 0;
  let contentSha256 = input.contentSha256?.trim().toLowerCase() ?? '';

  if (input.bytes) {
    byteSize = input.bytes.byteLength;
    contentSha256 = contentSha256 || sha256HexBytes(input.bytes);
    if (input.binaryFiles && input.pendingUploadsDir) {
      const rel = `drive-pending/${itemId}/${editKey}-${sanitizeFileSegment(name)}`;
      const fullPath = joinStoragePath(input.pendingUploadsDir, rel);
      if (input.filesystem) {
        await input.filesystem.ensureDir(
          joinStoragePath(input.pendingUploadsDir, 'drive-pending', itemId),
        );
      }
      await input.binaryFiles.writeBytes(fullPath, input.bytes);
      localRelPath = rel;
    }
    const textPreview = decodeUtf8IfPreviewable(input.bytes, input.mimeType, name);
    if (textPreview !== null && !localRelPath) {
      inlineTextContent = textPreview;
    }
  } else if (typeof input.textContent === 'string') {
    const encoded = new TextEncoder().encode(input.textContent);
    byteSize = encoded.byteLength;
    contentSha256 = contentSha256 || sha256Hex(input.textContent);
    inlineTextContent = input.textContent;
  }

  if (!contentSha256) {
    throw new Error('enqueueDriveFileEdit requires bytes, textContent, or contentSha256.');
  }

  const baseWriteEtag = isStrongETag(input.baseWriteEtag) ? input.baseWriteEtag.trim() : null;
  const existingLink = await staging.getLink(itemId);
  if (!existingLink && !isLocalDriveId(itemId)) {
    await staging.upsertLink({
      localId: itemId,
      serverId: itemId,
      kind: 'file',
      parentId,
      name,
      writeEtag: baseWriteEtag,
      etagTrusted: Boolean(baseWriteEtag),
    });
  }

  return engine.enqueue<DriveFileEditPayload>({
    itemKey: driveItemQueueKey(itemId),
    entityType: 'drive',
    entityId: itemId,
    action: DRIVE_PENDING_ACTIONS.FILE_EDIT,
    idempotencyKey: editKey,
    ifMatch: baseWriteEtag,
    dependsOnIds: mergeDependsOnIds(input.dependsOnIds, [parentDepId]),
    payload: {
      itemId,
      name,
      parentId,
      ...(input.mimeType ? { mimeType: input.mimeType } : {}),
      byteSize,
      contentSha256,
      ...(localRelPath ? { localRelPath } : {}),
      ...(inlineTextContent !== null ? { inlineTextContent } : {}),
      ...(baseWriteEtag ? { baseWriteEtag } : {}),
      localModifiedAt,
      ...(input.localDeviceName ? { localDeviceName: input.localDeviceName } : {}),
    },
    displayLabel: `Save “${name}”`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueDriveItemRenameInput {
  readonly itemId: string;
  readonly kind: 'file' | 'folder';
  readonly name: string;
  readonly previousName: string;
  readonly parentId?: string | null;
  readonly expectedWriteEtag?: string | null;
  readonly localDeviceName?: string | null;
  readonly localModifiedAt?: string;
  readonly capabilities?: CapabilitySource;
  readonly dependsOnIds?: readonly string[];
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => Promise<void> | void;
}

export async function enqueueDriveItemRename(
  engine: PendingChangesEngine,
  input: EnqueueDriveItemRenameInput,
  durableStore?: DurableStore,
): Promise<PendingChangeRecord> {
  const itemId = input.itemId.trim();
  const name = input.name.trim();
  if (!itemId || !name) {
    throw new Error('enqueueDriveItemRename requires non-empty itemId and name.');
  }
  if (
    input.capabilities !== undefined &&
    !canQueueOfflineDriveStructuralMutation(input.capabilities)
  ) {
    throw new DriveCapabilityRequiredError(MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS);
  }
  const expectedWriteEtag = isStrongETag(input.expectedWriteEtag)
    ? input.expectedWriteEtag.trim()
    : null;
  const parentDepId =
    durableStore && input.parentId
      ? await findPendingCreateDependencyId(durableStore, input.parentId)
      : null;

  return engine.enqueue<DriveItemRenamePayload>({
    itemKey: driveItemQueueKey(itemId),
    entityType: 'drive',
    entityId: itemId,
    action: DRIVE_PENDING_ACTIONS.ITEM_RENAME,
    ifMatch: expectedWriteEtag,
    dependsOnIds: mergeDependsOnIds(input.dependsOnIds, [parentDepId]),
    payload: {
      itemId,
      kind: input.kind,
      name,
      previousName: input.previousName.trim() || name,
      ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
      ...(expectedWriteEtag ? { expectedWriteEtag } : {}),
      localModifiedAt: input.localModifiedAt ?? new Date().toISOString(),
      ...(input.localDeviceName ? { localDeviceName: input.localDeviceName } : {}),
    },
    displayLabel: `Rename “${input.previousName.trim() || name}” to “${name}”`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueDriveItemMoveInput {
  readonly itemId: string;
  readonly kind: 'file' | 'folder';
  readonly name: string;
  readonly sourceParentId?: string | null;
  readonly destinationId: string | null;
  readonly expectedWriteEtag?: string | null;
  readonly localDeviceName?: string | null;
  readonly localModifiedAt?: string;
  readonly capabilities?: CapabilitySource;
  readonly dependsOnIds?: readonly string[];
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => Promise<void> | void;
}

export async function enqueueDriveItemMove(
  engine: PendingChangesEngine,
  durableStore: DurableStore,
  input: EnqueueDriveItemMoveInput,
): Promise<PendingChangeRecord> {
  const itemId = input.itemId.trim();
  if (!itemId) {
    throw new Error('enqueueDriveItemMove requires a non-empty itemId.');
  }
  if (
    input.capabilities !== undefined &&
    !canQueueOfflineDriveStructuralMutation(input.capabilities)
  ) {
    throw new DriveCapabilityRequiredError(MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS);
  }
  const destinationId = input.destinationId?.trim() || null;
  const destinationDepId = await findPendingCreateDependencyId(durableStore, destinationId);
  const expectedWriteEtag = isStrongETag(input.expectedWriteEtag)
    ? input.expectedWriteEtag.trim()
    : null;
  const name = input.name.trim() || (input.kind === 'folder' ? 'Folder' : 'File');

  return engine.enqueue<DriveItemMovePayload>({
    itemKey: driveItemQueueKey(itemId),
    entityType: 'drive',
    entityId: itemId,
    action: DRIVE_PENDING_ACTIONS.ITEM_MOVE,
    ifMatch: expectedWriteEtag,
    dependsOnIds: mergeDependsOnIds(input.dependsOnIds, [destinationDepId]),
    payload: {
      itemId,
      kind: input.kind,
      name,
      ...(input.sourceParentId !== undefined ? { sourceParentId: input.sourceParentId } : {}),
      destinationId,
      ...(expectedWriteEtag ? { expectedWriteEtag } : {}),
      localModifiedAt: input.localModifiedAt ?? new Date().toISOString(),
      ...(input.localDeviceName ? { localDeviceName: input.localDeviceName } : {}),
    },
    displayLabel: `Move “${name}”`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

export interface EnqueueDriveItemTrashInput {
  readonly itemId: string;
  readonly name: string;
  readonly kind: 'file' | 'folder';
  readonly knownActiveShareCount?: number;
  readonly confirmRevokeShares?: boolean;
  readonly expectedWriteEtag?: string | null;
  readonly localDeviceName?: string | null;
  readonly localModifiedAt?: string;
  readonly capabilities?: CapabilitySource;
  readonly dependsOnIds?: readonly string[];
  readonly onAfterDurableCommit?: (record: PendingChangeRecord) => Promise<void> | void;
}

export async function enqueueDriveItemTrash(
  engine: PendingChangesEngine,
  input: EnqueueDriveItemTrashInput,
): Promise<PendingChangeRecord> {
  const itemId = input.itemId.trim();
  if (!itemId) {
    throw new Error('enqueueDriveItemTrash requires a non-empty itemId.');
  }
  if (
    input.capabilities !== undefined &&
    !canQueueOfflineDriveStructuralMutation(input.capabilities)
  ) {
    throw new DriveCapabilityRequiredError(MOBILE_CAPABILITIES.DRIVE_MUTATION_PRECONDITIONS);
  }
  const known = Math.max(0, Math.floor(input.knownActiveShareCount ?? 0));
  if (driveTrashNeedsShareWarning(known) && input.confirmRevokeShares !== true) {
    throw new DriveTrashShareWarningRequiredError(known);
  }
  const name = input.name.trim() || (input.kind === 'folder' ? 'Folder' : 'File');
  const expectedWriteEtag = isStrongETag(input.expectedWriteEtag)
    ? input.expectedWriteEtag.trim()
    : null;
  return engine.enqueue<DriveItemTrashPayload>({
    itemKey: driveItemQueueKey(itemId),
    entityType: 'drive',
    entityId: itemId,
    action: DRIVE_PENDING_ACTIONS.ITEM_TRASH,
    ifMatch: expectedWriteEtag,
    dependsOnIds: input.dependsOnIds,
    payload: {
      itemId,
      name,
      kind: input.kind,
      confirmedActiveShareCount: known,
      ...(expectedWriteEtag ? { expectedWriteEtag } : {}),
      localModifiedAt: input.localModifiedAt ?? new Date().toISOString(),
      ...(input.localDeviceName ? { localDeviceName: input.localDeviceName } : {}),
    },
    displayLabel: `Move “${name}” to Trash`,
    onAfterDurableCommit: input.onAfterDurableCommit,
  });
}

// -----------------------------------------------------------------------------
// Replay Rule Registration
// -----------------------------------------------------------------------------

export function registerDriveReplayRules(
  registry: PendingChangesRegistry,
  deps: DriveReplayRulesDeps,
): () => void {
  const { durableStore, binaryFiles, filesystem, pendingUploadsDir } = deps;
  const staging = deps.driveStagingStore ?? createDurableDriveStagingStore({ durableStore });
  const maxSimpleUploadBytes =
    deps.maxSimpleUploadBytes ?? DRIVE_DEFAULT_SIMPLE_UPLOAD_MAX_BYTES;
  const tusChunkBytes = Math.max(
    256 * 1024,
    deps.tusChunkBytes ?? DRIVE_DEFAULT_TUS_CHUNK_BYTES,
  );

  function checkStructuralCapability(): PendingReplayOutcome | null {
    if (!deps.getCapabilities) {
      return null;
    }
    const capabilities = deps.getCapabilities();
    if (
      capabilities !== undefined &&
      !canQueueOfflineDriveStructuralMutation(capabilities)
    ) {
      return {
        kind: 'waiting_user',
        code: DRIVE_QUEUE_ERROR_CODES.CAPABILITY_REQUIRED_MUTATION_PRECONDITIONS,
        message: getDriveMutationPreconditionsNotice(),
      };
    }
    return null;
  }

  async function resolveParentServerId(
    rawParentId: string | null | undefined,
  ): Promise<{ readonly ok: true; readonly parentId: string | null } | { readonly ok: false }> {
    const clean = rawParentId?.trim() || null;
    if (!clean) {
      return { ok: true, parentId: null };
    }
    if (!isLocalDriveId(clean)) {
      return { ok: true, parentId: clean };
    }
    const resolved = await staging.resolveServerId(clean);
    if (!resolved) {
      return { ok: false };
    }
    return { ok: true, parentId: resolved };
  }

  async function resolveItemServerId(
    rawItemId: string,
  ): Promise<{ readonly ok: true; readonly serverId: string } | { readonly ok: false }> {
    const clean = rawItemId.trim();
    if (!clean) {
      return { ok: false };
    }
    if (!isLocalDriveId(clean)) {
      return { ok: true, serverId: clean };
    }
    const resolved = await staging.resolveServerId(clean);
    if (!resolved) {
      return { ok: false };
    }
    return { ok: true, serverId: resolved };
  }

  async function resolveChainedWriteEtag(
    itemId: string,
    serverId: string,
    fallbackEtag: string | null | undefined,
    forceOverwrite?: boolean,
  ): Promise<string | null> {
    if (forceOverwrite) {
      return isStrongETag(fallbackEtag) ? fallbackEtag.trim() : null;
    }
    const byLocal = await staging.getLink(itemId);
    if (byLocal?.etagTrusted && isStrongETag(byLocal.writeEtag)) {
      return byLocal.writeEtag.trim();
    }
    if (serverId !== itemId) {
      const byServer = await staging.getLinkByServerId(serverId);
      if (byServer?.etagTrusted && isStrongETag(byServer.writeEtag)) {
        return byServer.writeEtag.trim();
      }
    }
    return isStrongETag(fallbackEtag) ? fallbackEtag.trim() : null;
  }

  async function recordChainedItemState(options: {
    readonly localId: string;
    readonly serverId: string;
    readonly kind: 'file' | 'folder';
    readonly parentId?: string | null;
    readonly name?: string | null;
    readonly writeEtag?: string | null;
    readonly contentSha256?: string | null;
  }): Promise<void> {
    const cleanEtag = isStrongETag(options.writeEtag) ? options.writeEtag.trim() : null;
    const existingByServer = await staging.getLinkByServerId(options.serverId);
    const targetLocalId = existingByServer?.localId ?? options.localId;
    await staging.upsertLink({
      localId: targetLocalId,
      serverId: options.serverId,
      kind: options.kind,
      ...(options.parentId !== undefined ? { parentId: options.parentId } : {}),
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(cleanEtag !== null ? { writeEtag: cleanEtag, etagTrusted: true } : {}),
      ...(options.contentSha256 !== undefined ? { contentSha256: options.contentSha256 } : {}),
    });
  }

  async function readStagedUploadBytes(payload: {
    readonly localRelPath?: string | null;
    readonly inlineTextContent?: string | null;
  }): Promise<Uint8Array | null> {
    if (payload.localRelPath && binaryFiles) {
      const fullPath =
        pendingUploadsDir && !payload.localRelPath.startsWith('/') && !payload.localRelPath.startsWith('file://')
          ? joinStoragePath(pendingUploadsDir, payload.localRelPath)
          : payload.localRelPath;
      const bytes = await binaryFiles.readBytes(fullPath);
      if (bytes) {
        return bytes;
      }
    }
    if (typeof payload.inlineTextContent === 'string') {
      return new TextEncoder().encode(payload.inlineTextContent);
    }
    return null;
  }

  async function saveReadOnlyServerCopy(
    conflictId: string,
    fileName: string,
    bytes: Uint8Array,
  ): Promise<string | null> {
    if (!binaryFiles || !pendingUploadsDir) {
      return null;
    }
    const rel = `drive-conflicts/${conflictId}/server-${sanitizeFileSegment(fileName)}`;
    const dir = joinStoragePath(pendingUploadsDir, 'drive-conflicts', conflictId);
    const fullPath = joinStoragePath(pendingUploadsDir, rel);
    if (filesystem) {
      await filesystem.ensureDir(dir);
    }
    await binaryFiles.writeBytes(fullPath, bytes);
    return rel;
  }

  async function uploadBytesToServer(
    ctx: PendingReplayContext<unknown>,
    options: {
      readonly fileName: string;
      readonly parentId: string | null;
      readonly bytes: Uint8Array;
      readonly collision: 'create_only' | 'replace' | 'keep_both';
      readonly ifMatch: string | null;
      readonly tusUploadUrl?: string | null;
      readonly onTusUploadUrl?: (url: string | null) => Promise<void>;
    },
  ): Promise<PendingReplayOutcome> {
    const useTus =
      Boolean(options.tusUploadUrl) || options.bytes.byteLength > maxSimpleUploadBytes;

    if (!useTus) {
      const params = new URLSearchParams({ name: options.fileName });
      if (options.parentId) {
        params.set('parent_id', options.parentId);
      }
      if (options.collision === 'replace' || options.collision === 'keep_both') {
        params.set('collision', options.collision);
      }
      const headers: Record<string, string> = {
        'Content-Type': 'application/octet-stream',
      };
      if (options.collision === 'replace' && isStrongETag(options.ifMatch)) {
        headers['If-Match'] = options.ifMatch.trim();
      }
      const response = await ctx.sendRequest(`/api/v1/drive/items/upload?${params.toString()}`, {
        method: 'POST',
        headers,
        body: options.bytes as unknown as BodyInit,
        includeIdempotencyKey: true,
        includeIfMatch: false,
      });
      return classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
    }

    // Resumable tus v1.0 upload path for files larger than simple upload cap.
    let uploadUrl = options.tusUploadUrl?.trim() || null;
    let offset = 0;

    if (!uploadUrl) {
      const metadata = buildTusUploadMetadata({
        filename: options.fileName,
        parent_id: options.parentId,
        collision: options.collision === 'create_only' ? null : options.collision,
      });
      const createHeaders: Record<string, string> = {
        'Tus-Resumable': '1.0.0',
        'Upload-Length': String(options.bytes.byteLength),
        'Upload-Metadata': metadata,
      };
      if (options.collision === 'replace' && isStrongETag(options.ifMatch)) {
        createHeaders['If-Match'] = options.ifMatch.trim();
      }
      const createRes = await ctx.sendRequest('/api/v1/uploads', {
        method: 'POST',
        headers: createHeaders,
        includeIdempotencyKey: true,
        includeIfMatch: false,
      });
      if (createRes.status !== 201 && createRes.status !== 200) {
        return classifyHttpReplayResponse(createRes, { nowMs: ctx.nowMs() });
      }
      const location = createRes.headers.get('location')?.trim() ?? '';
      await createRes.body?.cancel().catch(() => undefined);
      if (!location) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.INVALID_DRIVE_RESPONSE,
          message: 'Resumable upload session returned no Location header.',
        };
      }
      uploadUrl = /^https?:\/\//i.test(location)
        ? location
        : `${ctx.instanceUrl}${location.startsWith('/') ? location : `/${location}`}`;
      await options.onTusUploadUrl?.(uploadUrl);
    } else {
      const headRes = await ctx.sendRequest(uploadUrl, {
        method: 'HEAD',
        headers: { 'Tus-Resumable': '1.0.0' },
        includeIdempotencyKey: false,
        includeIfMatch: false,
      });
      if (headRes.status === 404 || headRes.status === 410) {
        await headRes.body?.cancel().catch(() => undefined);
        await options.onTusUploadUrl?.(null);
        return {
          kind: 'retryable',
          code: 'tus_session_expired',
          message: 'Upload session expired; restarting upload.',
          retryAfterMs: 0,
          affectsReachability: false,
        };
      }
      if (!headRes.ok) {
        return classifyHttpReplayResponse(headRes, { nowMs: ctx.nowMs() });
      }
      const parsedOffset = Number(headRes.headers.get('upload-offset') ?? '0');
      offset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;
      await headRes.body?.cancel().catch(() => undefined);
    }

    let lastResponseBody: unknown;
    let lastEtag: string | null = null;
    while (offset < options.bytes.byteLength || options.bytes.byteLength === 0) {
      const end = Math.min(options.bytes.byteLength, offset + tusChunkBytes);
      const chunk = options.bytes.subarray(offset, end);
      const patchRes = await ctx.sendRequest(uploadUrl, {
        method: 'PATCH',
        headers: {
          'Tus-Resumable': '1.0.0',
          'Upload-Offset': String(offset),
          'Content-Type': 'application/offset+octet-stream',
        },
        body: chunk as unknown as BodyInit,
        includeIdempotencyKey: false,
        includeIfMatch: false,
      });
      if (!patchRes.ok) {
        return classifyHttpReplayResponse(patchRes, { nowMs: ctx.nowMs() });
      }
      const nextOffset = Number(patchRes.headers.get('upload-offset') ?? String(end));
      lastEtag = patchRes.headers.get('etag');
      const classified = await classifyHttpReplayResponse(patchRes, { nowMs: ctx.nowMs() });
      if (classified.kind !== 'succeeded') {
        return classified;
      }
      lastResponseBody = classified.data;
      if (classified.etag) {
        lastEtag = classified.etag;
      }
      offset = Number.isFinite(nextOffset) ? nextOffset : end;
      if (options.bytes.byteLength === 0) {
        break;
      }
    }

    return {
      kind: 'succeeded',
      statusCode: 200,
      data: lastResponseBody,
      etag: lastEtag,
    };
  }

  async function pollDriveS3Job(
    ctx: PendingReplayContext<unknown>,
    jobId: string,
    options: {
      readonly pendingCode: string;
      readonly pendingMessage: string;
      readonly failedCode: string;
      readonly failedFallbackMessage: string;
      readonly clearJobId: () => Promise<void>;
      readonly onSucceeded?: () => Promise<void>;
    },
  ): Promise<PendingReplayOutcome> {
    const response = await ctx.sendRequest(`/api/v1/jobs/${encodeURIComponent(jobId)}`, {
      method: 'GET',
      includeIdempotencyKey: false,
      includeIfMatch: false,
    });
    if (NOT_FOUND_STATUSES.has(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      await options.clearJobId();
      return {
        kind: 'retryable',
        code: options.pendingCode,
        message: options.pendingMessage,
        retryAfterMs: 0,
        affectsReachability: false,
      };
    }
    const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
    if (outcome.kind !== 'succeeded') {
      return outcome;
    }
    const job = asRecord(outcome.data) ?? {};
    const status = typeof job.status === 'string' ? job.status : '';
    if (status === 'succeeded') {
      if (options.onSucceeded) {
        await options.onSucceeded();
      }
      return { kind: 'succeeded', statusCode: 200, data: job };
    }
    if (status === 'failed' || status === 'cancelled') {
      await options.clearJobId();
      return {
        kind: 'permanent_failed',
        code: options.failedCode,
        message:
          (typeof job.last_error === 'string' && job.last_error.trim()) ||
          options.failedFallbackMessage,
      };
    }
    return {
      kind: 'retryable',
      code: options.pendingCode,
      message: options.pendingMessage,
      retryAfterMs: DRIVE_JOB_POLL_MS,
      affectsReachability: false,
    };
  }

  async function stageFileConflictOrSelfHeal(
    ctx: PendingReplayContext<unknown>,
    options: {
      readonly conflictKind: DriveConflictKind;
      readonly localId: string;
      readonly serverItem: RemoteDriveItemInfo | null;
      readonly itemName: string;
      readonly parentId: string | null;
      readonly mimeType?: string | null;
      readonly localBytes: Uint8Array | null;
      readonly localRelPath?: string | null;
      readonly localContentText?: string | null;
      readonly localContentSha256: string;
      readonly localByteSize: number;
      readonly localModifiedAt: string;
      readonly localDeviceName?: string | null;
      readonly statusCode: number;
      readonly conflictCode: string;
      readonly fallbackMessage: string;
    },
  ): Promise<PendingReplayOutcome> {
    const remote = options.serverItem;

    // 1. Self-heal identical edits using content_sha256 first, falling back to
    //    downloading remote bytes and hashing when content_sha256 is absent.
    let remoteBytes: Uint8Array | null = null;
    let remoteSha = remote?.contentSha256 ?? null;

    if (remote && remote.kind === 'file') {
      if (remoteSha && remoteSha === options.localContentSha256) {
        await recordChainedItemState({
          localId: options.localId,
          serverId: remote.id,
          kind: 'file',
          parentId: remote.parentId ?? options.parentId,
          name: remote.name,
          writeEtag: remote.writeEtag,
          contentSha256: remoteSha,
        });
        return { kind: 'succeeded', statusCode: 200, data: remote, etag: remote.writeEtag };
      }

      if (!remoteSha) {
        remoteBytes = await downloadRemoteBytes(ctx, remote.id);
        if (remoteBytes) {
          remoteSha = sha256HexBytes(remoteBytes);
          if (remoteSha === options.localContentSha256) {
            await recordChainedItemState({
              localId: options.localId,
              serverId: remote.id,
              kind: 'file',
              parentId: remote.parentId ?? options.parentId,
              name: remote.name,
              writeEtag: remote.writeEtag,
              contentSha256: remoteSha,
            });
            return { kind: 'succeeded', statusCode: 200, data: remote, etag: remote.writeEtag };
          }
        }
      }
    }

    // 2. Genuine divergence: fetch remote bytes (if not already downloaded) so the
    //    User can compare both versions read-only in Sync Issues.
    if (remote && remote.kind === 'file' && !remoteBytes) {
      remoteBytes = await downloadRemoteBytes(ctx, remote.id);
      if (remoteBytes && !remoteSha) {
        remoteSha = sha256HexBytes(remoteBytes);
      }
    }

    const conflictId = `cnf_${newIdempotencyKey()}`;
    let serverRelPath: string | null = null;
    let serverContentText: string | null = null;
    if (remote && remoteBytes) {
      serverContentText = decodeUtf8IfPreviewable(
        remoteBytes,
        remote.mimeType ?? options.mimeType,
        remote.name,
      );
      serverRelPath = await saveReadOnlyServerCopy(conflictId, remote.name, remoteBytes);
    }

    const localText =
      options.localContentText ??
      (options.localBytes
        ? decodeUtf8IfPreviewable(options.localBytes, options.mimeType, options.itemName)
        : null);

    await staging.upsertLink({
      localId: options.localId,
      ...(remote ? { serverId: remote.id } : {}),
      kind: 'file',
      etagTrusted: false,
    });

    await staging.saveConflict({
      pendingChangeId: ctx.record.id,
      conflictId,
      source: 'in_app',
      conflictKind: options.conflictKind,
      itemId: remote?.id ?? options.localId,
      itemKind: 'file',
      itemName: options.itemName,
      itemPath: remote?.path ?? null,
      parentId: remote?.parentId ?? options.parentId,
      mimeType: remote?.mimeType ?? options.mimeType ?? null,
      localRelPath: options.localRelPath ?? null,
      localContentText: localText,
      localContentSha256: options.localContentSha256,
      localByteSize: options.localByteSize,
      localModifiedAt: options.localModifiedAt,
      localDeviceName: options.localDeviceName ?? deps.getLocalDeviceName?.() ?? null,
      serverRelPath,
      serverContentText,
      serverContentSha256: remoteSha,
      serverByteSize: remote?.sizeBytes ?? remoteBytes?.byteLength ?? null,
      serverWriteEtag: remote?.writeEtag ?? null,
      serverModifiedAt: remote?.modifiedAt ?? null,
      serverModifiedDeviceName: remote?.lastModifiedDeviceName ?? null,
      serverModifiedSource: remote?.lastModifiedSource ?? null,
    });

    const attribution = remote
      ? formatDriveAttributionLabel(remote.lastModifiedDeviceName, remote.lastModifiedSource)
      : null;
    const message =
      options.conflictKind === 'edit_vs_remote_delete'
        ? `“${options.itemName}” was deleted on the server while you edited it offline.`
        : attribution
          ? `“${options.itemName}” was modified on ${attribution}.`
          : options.fallbackMessage;

    return {
      kind: 'conflict',
      statusCode: options.statusCode,
      code: options.conflictCode,
      message,
      currentEtag: remote?.writeEtag ?? null,
    };
  }

  async function stageStructuralConflict(
    ctx: PendingReplayContext<unknown>,
    options: {
      readonly conflictKind: DriveConflictKind;
      readonly itemId: string;
      readonly itemKind: 'file' | 'folder';
      readonly itemName: string;
      readonly parentId?: string | null;
      readonly localModifiedAt?: string | null;
      readonly localDeviceName?: string | null;
      readonly remote: RemoteDriveItemInfo | null;
      readonly statusCode: number;
      readonly code: string;
      readonly message: string;
    },
  ): Promise<PendingReplayOutcome> {
    const conflictId = `cnf_${newIdempotencyKey()}`;
    await staging.saveConflict({
      pendingChangeId: ctx.record.id,
      conflictId,
      source: 'in_app',
      conflictKind: options.conflictKind,
      itemId: options.remote?.id ?? options.itemId,
      itemKind: options.itemKind,
      itemName: options.itemName,
      itemPath: options.remote?.path ?? null,
      parentId: options.remote?.parentId ?? options.parentId ?? null,
      mimeType: options.remote?.mimeType ?? null,
      localModifiedAt: options.localModifiedAt ?? null,
      localDeviceName: options.localDeviceName ?? deps.getLocalDeviceName?.() ?? null,
      serverWriteEtag: options.remote?.writeEtag ?? null,
      serverContentSha256: options.remote?.contentSha256 ?? null,
      serverByteSize: options.remote?.sizeBytes ?? null,
      serverModifiedAt: options.remote?.modifiedAt ?? null,
      serverModifiedDeviceName: options.remote?.lastModifiedDeviceName ?? null,
      serverModifiedSource: options.remote?.lastModifiedSource ?? null,
    });
    return {
      kind: 'conflict',
      statusCode: options.statusCode,
      code: options.code,
      message: options.message,
      currentEtag: options.remote?.writeEtag ?? null,
    };
  }

  // 1. Folder Create ----------------------------------------------------------
  const folderCreateRule: PendingActionReplayRule<DriveFolderCreatePayload> = {
    action: DRIVE_PENDING_ACTIONS.FOLDER_CREATE,
    description:
      'Creates a Drive folder via POST /api/v1/drive/items/folders with Idempotency-Key and maps local_drv_fld_ IDs to server IDs for dependent child operations.',
    lateReplayPolicy:
      'Resolves local parent folder IDs before creating. Retries adopt an existing folder if the previous attempt already created it; genuine collisions stage a conflict in Sync Issues.',
    conflictPolicy:
      '409 name collision stages a Sync Issue so the User can Keep mine (merge/reuse), Keep the server’s, or Keep both.',
    execute: async (ctx) => {
      const payload = ctx.record.payload;
      if (!payload?.localFolderId?.trim() || !payload.name?.trim()) {
        return {
          kind: 'permanent_failed',
          code: 'validation_failed',
          message: 'drive.folder.create requires localFolderId and name.',
        };
      }
      const parentResolved = await resolveParentServerId(payload.parentId);
      if (!parentResolved.ok) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.PARENT_NOT_CREATED,
          message: `Parent folder for “${payload.name}” was not created on the server.`,
        };
      }
      const existingLink = await staging.getLink(payload.localFolderId);
      if (existingLink?.serverId) {
        return { kind: 'succeeded', statusCode: 200, data: { id: existingLink.serverId } };
      }

      const wasDispatched = Boolean(existingLink?.createDispatched);
      await staging.upsertLink({
        localId: payload.localFolderId,
        kind: 'folder',
        parentId: parentResolved.parentId,
        name: payload.name,
        createDispatched: true,
        createIdempotencyKey: ctx.record.idempotencyKey,
      });

      const response = await ctx.sendRequest('/api/v1/drive/items/folders', {
        method: 'POST',
        includeIdempotencyKey: true,
        includeIfMatch: false,
        jsonBody: {
          name: payload.name.trim(),
          ...(parentResolved.parentId ? { parent_id: parentResolved.parentId } : {}),
          ...(payload.reuseExisting || wasDispatched ? { reuse_existing: true } : {}),
        },
      });
      const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
      if (outcome.kind === 'succeeded') {
        const created = parseRemoteDriveItem(outcome.data);
        const serverId = created?.id ?? asTrimmedString(asRecord(outcome.data)?.id);
        if (!serverId) {
          return {
            kind: 'permanent_failed',
            code: DRIVE_QUEUE_ERROR_CODES.INVALID_DRIVE_RESPONSE,
            message: 'Server created the folder but returned no folder ID.',
          };
        }
        await recordChainedItemState({
          localId: payload.localFolderId,
          serverId,
          kind: 'folder',
          parentId: parentResolved.parentId,
          name: created?.name ?? payload.name.trim(),
        });
        return outcome;
      }

      if (outcome.kind === 'conflict' && outcome.statusCode === 409) {
        const remote = await findRemoteItemByNameInParent(
          ctx,
          parentResolved.parentId,
          payload.name.trim(),
        );
        if (remote && remote.kind === 'folder' && (wasDispatched || payload.reuseExisting)) {
          await recordChainedItemState({
            localId: payload.localFolderId,
            serverId: remote.id,
            kind: 'folder',
            parentId: parentResolved.parentId,
            name: remote.name,
          });
          return { kind: 'succeeded', statusCode: 200, data: remote };
        }
        return stageStructuralConflict(ctx, {
          conflictKind: 'name_collision',
          itemId: payload.localFolderId,
          itemKind: 'folder',
          itemName: payload.name.trim(),
          parentId: parentResolved.parentId,
          localModifiedAt: payload.localModifiedAt,
          localDeviceName: payload.localDeviceName,
          remote,
          statusCode: 409,
          code: DRIVE_QUEUE_ERROR_CODES.NAME_COLLISION,
          message: `An item named “${payload.name.trim()}” already exists in this folder.`,
        });
      }
      return outcome;
    },
    onSuccessCache: async (cache, record, data) => {
      const created = parseRemoteDriveItem(data);
      if (created) {
        await upsertDriveSearchItems(cache, [
          {
            itemId: created.id,
            parentId: created.parentId,
            kind: 'folder',
            name: created.name,
            path: created.path ?? created.name,
            sizeBytes: 0,
            starred: false,
            hidden: false,
            tags: [],
            modifiedAt: created.modifiedAt ?? record.updatedAt,
          },
        ]).catch(() => undefined);
      }
    },
  };

  // 2. File Create ------------------------------------------------------------
  const fileCreateRule: PendingActionReplayRule<DriveFileCreatePayload> = {
    action: DRIVE_PENDING_ACTIONS.FILE_CREATE,
    description:
      'Uploads an offline-created Drive file via POST /api/v1/drive/items/upload (or tus v1.0 for large files) after its parent folder exists, chaining server ID and write_etag.',
    lateReplayPolicy:
      'Resolves local parent folder IDs before uploading. On 409 reconnect name collision, compares content_sha256 (or remote bytes) to self-heal identical files.',
    conflictPolicy:
      'Genuine 409 name collision stages a Drive conflict with both versions’ timestamps, attribution, and Keep mine / Keep the server’s / Keep both.',
    execute: async (ctx) => {
      const persisted = await durableStore.getPendingChangeById(ctx.record.id);
      const payload = (persisted?.payload as DriveFileCreatePayload | null) ?? ctx.record.payload;
      if (!payload?.localItemId?.trim() || !payload.name?.trim()) {
        return {
          kind: 'permanent_failed',
          code: 'validation_failed',
          message: 'drive.file.create requires localItemId and name.',
        };
      }
      const parentResolved = await resolveParentServerId(payload.parentId);
      if (!parentResolved.ok) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.PARENT_NOT_CREATED,
          message: `Parent folder for “${payload.name}” was not created on the server.`,
        };
      }
      const bytes = await readStagedUploadBytes(payload);
      if (!bytes) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.STAGED_FILE_MISSING,
          message: `The offline copy of “${payload.name}” is no longer available on this device.`,
        };
      }

      const collision = payload.collisionPolicy ?? 'create_only';
      const outcome = await uploadBytesToServer(ctx, {
        fileName: payload.name.trim(),
        parentId: parentResolved.parentId,
        bytes,
        collision,
        ifMatch: collision === 'replace' ? ctx.record.ifMatch : null,
        tusUploadUrl: payload.tusUploadUrl,
        onTusUploadUrl: async (url) => {
          await durableStore.updatePendingChange(ctx.record.id, {
            payload: { ...payload, tusUploadUrl: url },
          });
        },
      });

      if (outcome.kind === 'succeeded') {
        const created = parseRemoteDriveItem(outcome.data);
        const serverId = created?.id ?? asTrimmedString(asRecord(outcome.data)?.id);
        const writeEtag =
          created?.writeEtag ?? extractWriteEtagFromResponse(outcome.data, outcome.etag ?? null);
        const contentSha256 =
          created?.contentSha256 ??
          extractContentSha256FromResponse(outcome.data) ??
          payload.contentSha256;
        if (serverId) {
          await recordChainedItemState({
            localId: payload.localItemId,
            serverId,
            kind: 'file',
            parentId: created?.parentId ?? parentResolved.parentId,
            name: created?.name ?? payload.name.trim(),
            writeEtag,
            contentSha256,
          });
        }
        return outcome;
      }

      if (outcome.kind === 'conflict' && (outcome.statusCode === 409 || outcome.statusCode === 412)) {
        const remote = await findRemoteItemByNameInParent(
          ctx,
          parentResolved.parentId,
          payload.name.trim(),
        );
        return stageFileConflictOrSelfHeal(ctx, {
          conflictKind: outcome.statusCode === 412 ? 'version_conflict' : 'name_collision',
          localId: payload.localItemId,
          serverItem: remote,
          itemName: payload.name.trim(),
          parentId: parentResolved.parentId,
          mimeType: payload.mimeType,
          localBytes: bytes,
          localRelPath: payload.localRelPath,
          localContentText: payload.inlineTextContent,
          localContentSha256: payload.contentSha256,
          localByteSize: bytes.byteLength,
          localModifiedAt: payload.localModifiedAt,
          localDeviceName: payload.localDeviceName,
          statusCode: outcome.statusCode,
          conflictCode:
            outcome.statusCode === 412
              ? DRIVE_QUEUE_ERROR_CODES.VERSION_CONFLICT
              : DRIVE_QUEUE_ERROR_CODES.NAME_COLLISION,
          fallbackMessage: `“${payload.name.trim()}” already exists on the server.`,
        });
      }

      return outcome;
    },
  };

  // 3. File Edit --------------------------------------------------------------
  const fileEditRule: PendingActionReplayRule<DriveFileEditPayload> = {
    action: DRIVE_PENDING_ACTIONS.FILE_EDIT,
    description:
      'Saves offline edits to an existing Drive file with If-Match (chained write_etag) and Idempotency-Key.',
    lateReplayPolicy:
      'Chains the latest write_etag from prior queued steps on the same item. On 412 version_conflict, compares content_sha256 (or remote bytes) to self-heal identical edits.',
    conflictPolicy:
      'Genuine 412 version_conflict or 404 edit-vs-remote-delete stages a first-class conflict in Sync Issues with timestamps, attribution, open-to-compare, and Keep mine / Keep the server’s / Keep both.',
    execute: async (ctx) => {
      const persisted = await durableStore.getPendingChangeById(ctx.record.id);
      const payload = (persisted?.payload as DriveFileEditPayload | null) ?? ctx.record.payload;
      if (!payload?.itemId?.trim() || !payload.name?.trim()) {
        return {
          kind: 'permanent_failed',
          code: 'validation_failed',
          message: 'drive.file.edit requires itemId and name.',
        };
      }
      const itemResolved = await resolveItemServerId(payload.itemId);
      if (!itemResolved.ok) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.ITEM_NOT_CREATED,
          message: `“${payload.name}” was not created on the server yet.`,
        };
      }
      const serverId = itemResolved.serverId;
      const parentResolved = await resolveParentServerId(payload.parentId);
      if (!parentResolved.ok) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.PARENT_NOT_CREATED,
          message: `Parent folder for “${payload.name}” was not created on the server.`,
        };
      }
      const bytes = await readStagedUploadBytes(payload);
      if (!bytes) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.STAGED_FILE_MISSING,
          message: `The offline copy of “${payload.name}” is no longer available on this device.`,
        };
      }

      // Check whether the target file still exists on the server before replacing
      // (unless the User already resolved edit_vs_remote_delete with Keep mine).
      let currentName = payload.name.trim();
      let currentParentId = parentResolved.parentId;
      const link = await staging.getLink(payload.itemId);
      if (link?.name) {
        currentName = link.name;
      }
      if (link?.parentId !== undefined && link.parentId !== null && !isLocalDriveId(link.parentId)) {
        currentParentId = link.parentId;
      }

      if (!payload.recreateIfDeleted) {
        const probeRes = await ctx.sendRequest(
          `/api/v1/drive/items/${encodeURIComponent(serverId)}?show_hidden=true`,
          {
            method: 'GET',
            includeIdempotencyKey: false,
            includeIfMatch: false,
          },
        );
        if (NOT_FOUND_STATUSES.has(probeRes.status)) {
          await probeRes.body?.cancel().catch(() => undefined);
          return stageFileConflictOrSelfHeal(ctx, {
            conflictKind: 'edit_vs_remote_delete',
            localId: payload.itemId,
            serverItem: null,
            itemName: currentName,
            parentId: currentParentId,
            mimeType: payload.mimeType,
            localBytes: bytes,
            localRelPath: payload.localRelPath,
            localContentText: payload.inlineTextContent,
            localContentSha256: payload.contentSha256,
            localByteSize: bytes.byteLength,
            localModifiedAt: payload.localModifiedAt,
            localDeviceName: payload.localDeviceName,
            statusCode: 404,
            conflictCode: DRIVE_QUEUE_ERROR_CODES.EDIT_VS_REMOTE_DELETE,
            fallbackMessage: `“${currentName}” was deleted on the server while you edited it offline.`,
          });
        }
        if (probeRes.ok) {
          const probeItem = parseRemoteDriveItem(await probeRes.json().catch(() => null));
          if (probeItem) {
            currentName = probeItem.name;
            currentParentId = probeItem.parentId;
          }
        } else {
          await probeRes.body?.cancel().catch(() => undefined);
        }
      }

      const writeEtag = await resolveChainedWriteEtag(
        payload.itemId,
        serverId,
        ctx.record.ifMatch ?? payload.baseWriteEtag,
        payload.forceOverwrite,
      );

      const collision: 'create_only' | 'replace' = payload.recreateIfDeleted
        ? 'create_only'
        : 'replace';
      const outcome = await uploadBytesToServer(ctx, {
        fileName: currentName,
        parentId: currentParentId,
        bytes,
        collision,
        ifMatch: collision === 'replace' ? writeEtag : null,
        tusUploadUrl: payload.tusUploadUrl,
        onTusUploadUrl: async (url) => {
          await durableStore.updatePendingChange(ctx.record.id, {
            payload: { ...payload, tusUploadUrl: url },
          });
        },
      });

      if (outcome.kind === 'succeeded') {
        const updated = parseRemoteDriveItem(outcome.data);
        const nextWriteEtag =
          updated?.writeEtag ?? extractWriteEtagFromResponse(outcome.data, outcome.etag ?? null);
        const nextSha =
          updated?.contentSha256 ??
          extractContentSha256FromResponse(outcome.data) ??
          payload.contentSha256;
        await recordChainedItemState({
          localId: payload.itemId,
          serverId: updated?.id ?? serverId,
          kind: 'file',
          parentId: updated?.parentId ?? currentParentId,
          name: updated?.name ?? currentName,
          writeEtag: nextWriteEtag,
          contentSha256: nextSha,
        });
        return outcome;
      }

      if (outcome.kind === 'conflict' && (outcome.statusCode === 412 || outcome.statusCode === 409)) {
        const remote =
          (await fetchRemoteDriveItem(ctx, serverId)) ??
          (await findRemoteItemByNameInParent(ctx, currentParentId, currentName));
        return stageFileConflictOrSelfHeal(ctx, {
          conflictKind: outcome.statusCode === 412 ? 'version_conflict' : 'name_collision',
          localId: payload.itemId,
          serverItem: remote,
          itemName: currentName,
          parentId: currentParentId,
          mimeType: payload.mimeType,
          localBytes: bytes,
          localRelPath: payload.localRelPath,
          localContentText: payload.inlineTextContent,
          localContentSha256: payload.contentSha256,
          localByteSize: bytes.byteLength,
          localModifiedAt: payload.localModifiedAt,
          localDeviceName: payload.localDeviceName,
          statusCode: outcome.statusCode,
          conflictCode:
            outcome.statusCode === 412
              ? DRIVE_QUEUE_ERROR_CODES.VERSION_CONFLICT
              : DRIVE_QUEUE_ERROR_CODES.NAME_COLLISION,
          fallbackMessage: `“${currentName}” changed on another device while you were offline.`,
        });
      }

      return outcome;
    },
  };

  // 4. Item Rename ------------------------------------------------------------
  const itemRenameRule: PendingActionReplayRule<DriveItemRenamePayload> = {
    action: DRIVE_PENDING_ACTIONS.ITEM_RENAME,
    description:
      'Renames a Drive item via PATCH /api/v1/drive/items/{id} with If-Match (chained write_etag) and Idempotency-Key, following S3 202 jobs durably.',
    lateReplayPolicy:
      'Substitutes resolved server IDs and chains the newly returned write_etag into subsequent queued steps on the item. Gated on drive_mutation_preconditions against older servers.',
    conflictPolicy:
      '412 version_conflict, 409 name collision, or 404 remote delete stages a Sync Issue with device attribution for Keep mine / Keep the server’s / Keep both.',
    execute: async (ctx) => {
      const capHold = checkStructuralCapability();
      if (capHold) {
        return capHold;
      }
      const persisted = await durableStore.getPendingChangeById(ctx.record.id);
      const current = (persisted?.payload as DriveItemRenamePayload | null) ?? ctx.record.payload;
      if (!current?.itemId?.trim() || !current.name?.trim()) {
        return {
          kind: 'permanent_failed',
          code: 'validation_failed',
          message: 'drive.item.rename requires itemId and name.',
        };
      }
      const itemResolved = await resolveItemServerId(current.itemId);
      if (!itemResolved.ok) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.ITEM_NOT_CREATED,
          message: `“${current.previousName}” was not created on the server yet.`,
        };
      }
      const serverId = itemResolved.serverId;

      const persistPayload = async (next: DriveItemRenamePayload) => {
        await durableStore.updatePendingChange(ctx.record.id, { payload: next });
      };

      const refreshChainedAfterS3Job = async () => {
        const refreshed = await fetchRemoteDriveItem(ctx, serverId);
        await recordChainedItemState({
          localId: current.itemId,
          serverId,
          kind: current.kind,
          parentId: refreshed?.parentId ?? current.parentId ?? null,
          name: refreshed?.name ?? current.name.trim(),
          writeEtag: refreshed?.writeEtag ?? null,
          contentSha256: refreshed?.contentSha256 ?? null,
        });
      };

      if (current.renameJobId) {
        return pollDriveS3Job(ctx, current.renameJobId, {
          pendingCode: DRIVE_QUEUE_ERROR_CODES.JOB_PENDING,
          pendingMessage: `Renaming “${current.previousName}”…`,
          failedCode: DRIVE_QUEUE_ERROR_CODES.JOB_FAILED,
          failedFallbackMessage: `Renaming “${current.previousName}” failed on the server.`,
          clearJobId: async () => {
            const { renameJobId: _gone, ...rest } = current;
            await persistPayload(rest);
          },
          onSucceeded: refreshChainedAfterS3Job,
        });
      }

      const writeEtag =
        current.kind === 'file'
          ? await resolveChainedWriteEtag(
              current.itemId,
              serverId,
              ctx.record.ifMatch ?? current.expectedWriteEtag,
              current.forceOverwrite,
            )
          : null;

      const headers: Record<string, string> = {};
      if (isStrongETag(writeEtag)) {
        headers['If-Match'] = writeEtag.trim();
      }

      const response = await ctx.sendRequest(
        `/api/v1/drive/items/${encodeURIComponent(serverId)}`,
        {
          method: 'PATCH',
          headers,
          includeIdempotencyKey: true,
          includeIfMatch: false,
          jsonBody: { name: current.name.trim() },
        },
      );

      if (NOT_FOUND_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        return stageStructuralConflict(ctx, {
          conflictKind: 'edit_vs_remote_delete',
          itemId: serverId,
          itemKind: current.kind,
          itemName: current.name.trim(),
          parentId: current.parentId,
          localModifiedAt: current.localModifiedAt,
          localDeviceName: current.localDeviceName,
          remote: null,
          statusCode: response.status,
          code: DRIVE_QUEUE_ERROR_CODES.EDIT_VS_REMOTE_DELETE,
          message: `“${current.previousName}” was deleted on the server while you were offline.`,
        });
      }

      const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
      if (outcome.kind === 'succeeded') {
        if (response.status === 202) {
          const jobId = asTrimmedString(asRecord(outcome.data)?.job_id);
          if (!jobId) {
            return {
              kind: 'permanent_failed',
              code: DRIVE_QUEUE_ERROR_CODES.INVALID_DRIVE_RESPONSE,
              message: 'Server accepted the rename but returned no job to follow.',
            };
          }
          await persistPayload({ ...current, renameJobId: jobId });
          return pollDriveS3Job(ctx, jobId, {
            pendingCode: DRIVE_QUEUE_ERROR_CODES.JOB_PENDING,
            pendingMessage: `Renaming “${current.previousName}”…`,
            failedCode: DRIVE_QUEUE_ERROR_CODES.JOB_FAILED,
            failedFallbackMessage: `Renaming “${current.previousName}” failed on the server.`,
            clearJobId: async () => {
              const { renameJobId: _gone, ...rest } = current;
              await persistPayload(rest);
            },
            onSucceeded: refreshChainedAfterS3Job,
          });
        }
        const renamed = parseRemoteDriveItem(outcome.data);
        const nextWriteEtag =
          renamed?.writeEtag ?? extractWriteEtagFromResponse(outcome.data, outcome.etag ?? null);
        await recordChainedItemState({
          localId: current.itemId,
          serverId,
          kind: current.kind,
          parentId: renamed?.parentId ?? current.parentId ?? null,
          name: renamed?.name ?? current.name.trim(),
          writeEtag: nextWriteEtag,
          contentSha256: renamed?.contentSha256 ?? null,
        });
        return outcome;
      }

      if (outcome.kind === 'conflict' && (outcome.statusCode === 412 || outcome.statusCode === 409)) {
        const remote = await fetchRemoteDriveItem(ctx, serverId);
        const conflictKind: DriveConflictKind =
          outcome.statusCode === 409 ? 'name_collision' : 'version_conflict';
        const attribution = remote
          ? formatDriveAttributionLabel(remote.lastModifiedDeviceName, remote.lastModifiedSource)
          : null;
        return stageStructuralConflict(ctx, {
          conflictKind,
          itemId: serverId,
          itemKind: current.kind,
          itemName: current.name.trim(),
          parentId: remote?.parentId ?? current.parentId,
          localModifiedAt: current.localModifiedAt,
          localDeviceName: current.localDeviceName,
          remote,
          statusCode: outcome.statusCode,
          code:
            outcome.statusCode === 409
              ? DRIVE_QUEUE_ERROR_CODES.NAME_COLLISION
              : DRIVE_QUEUE_ERROR_CODES.VERSION_CONFLICT,
          message:
            outcome.statusCode === 409
              ? `Another item named “${current.name.trim()}” already exists in this folder.`
              : attribution
                ? `“${current.previousName}” was modified on ${attribution} before your rename synced.`
                : `“${current.previousName}” changed on the server before your rename synced.`,
        });
      }

      return outcome;
    },
  };

  // 5. Item Move --------------------------------------------------------------
  const itemMoveRule: PendingActionReplayRule<DriveItemMovePayload> = {
    action: DRIVE_PENDING_ACTIONS.ITEM_MOVE,
    description:
      'Moves a Drive item via POST /api/v1/drive/items/transfer with expected_write_etag and Idempotency-Key, waiting on S3 202 jobs before dependent steps run.',
    lateReplayPolicy:
      'Substitutes resolved server IDs for both itemId and destinationId and chains the updated write_etag into subsequent queued steps. Gated on drive_mutation_preconditions.',
    conflictPolicy:
      '412 version_conflict, 409 name collision, or 404 remote delete stages a Sync Issue with device attribution.',
    execute: async (ctx) => {
      const capHold = checkStructuralCapability();
      if (capHold) {
        return capHold;
      }
      const persisted = await durableStore.getPendingChangeById(ctx.record.id);
      const current = (persisted?.payload as DriveItemMovePayload | null) ?? ctx.record.payload;
      if (!current?.itemId?.trim()) {
        return {
          kind: 'permanent_failed',
          code: 'validation_failed',
          message: 'drive.item.move requires itemId.',
        };
      }
      const itemResolved = await resolveItemServerId(current.itemId);
      if (!itemResolved.ok) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.ITEM_NOT_CREATED,
          message: `“${current.name}” was not created on the server yet.`,
        };
      }
      const serverId = itemResolved.serverId;

      const destResolved = await resolveParentServerId(current.destinationId);
      if (!destResolved.ok) {
        return {
          kind: 'permanent_failed',
          code: DRIVE_QUEUE_ERROR_CODES.PARENT_NOT_CREATED,
          message: `Destination folder for “${current.name}” was not created on the server.`,
        };
      }

      const persistPayload = async (next: DriveItemMovePayload) => {
        await durableStore.updatePendingChange(ctx.record.id, { payload: next });
      };

      const refreshChainedAfterS3Job = async () => {
        const refreshed = await fetchRemoteDriveItem(ctx, serverId);
        await recordChainedItemState({
          localId: current.itemId,
          serverId,
          kind: current.kind,
          parentId: refreshed?.parentId ?? destResolved.parentId,
          name: refreshed?.name ?? current.name,
          writeEtag: refreshed?.writeEtag ?? null,
          contentSha256: refreshed?.contentSha256 ?? null,
        });
      };

      if (current.moveJobId) {
        return pollDriveS3Job(ctx, current.moveJobId, {
          pendingCode: DRIVE_QUEUE_ERROR_CODES.JOB_PENDING,
          pendingMessage: `Moving “${current.name}”…`,
          failedCode: DRIVE_QUEUE_ERROR_CODES.JOB_FAILED,
          failedFallbackMessage: `Moving “${current.name}” failed on the server.`,
          clearJobId: async () => {
            const { moveJobId: _gone, ...rest } = current;
            await persistPayload(rest);
          },
          onSucceeded: refreshChainedAfterS3Job,
        });
      }

      const writeEtag =
        current.kind === 'file'
          ? await resolveChainedWriteEtag(
              current.itemId,
              serverId,
              ctx.record.ifMatch ?? current.expectedWriteEtag,
              current.forceOverwrite,
            )
          : null;

      const body: Record<string, unknown> = {
        operation: 'move',
        item_ids: [serverId],
        ...(destResolved.parentId ? { destination_id: destResolved.parentId } : {}),
        ...(isStrongETag(writeEtag)
          ? { expected_write_etag: { [serverId]: writeEtag.trim() } }
          : {}),
      };

      const response = await ctx.sendRequest('/api/v1/drive/items/transfer', {
        method: 'POST',
        includeIdempotencyKey: true,
        includeIfMatch: false,
        jsonBody: body,
      });

      if (NOT_FOUND_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        return stageStructuralConflict(ctx, {
          conflictKind: 'edit_vs_remote_delete',
          itemId: serverId,
          itemKind: current.kind,
          itemName: current.name,
          parentId: destResolved.parentId,
          localModifiedAt: current.localModifiedAt,
          localDeviceName: current.localDeviceName,
          remote: null,
          statusCode: response.status,
          code: DRIVE_QUEUE_ERROR_CODES.EDIT_VS_REMOTE_DELETE,
          message: `“${current.name}” or its destination folder was deleted on the server while you were offline.`,
        });
      }

      const outcome = await classifyHttpReplayResponse(response, { nowMs: ctx.nowMs() });
      if (outcome.kind === 'succeeded') {
        if (response.status === 202) {
          const jobId = asTrimmedString(asRecord(outcome.data)?.job_id);
          if (!jobId) {
            return {
              kind: 'permanent_failed',
              code: DRIVE_QUEUE_ERROR_CODES.INVALID_DRIVE_RESPONSE,
              message: 'Server accepted the move but returned no job to follow.',
            };
          }
          await persistPayload({ ...current, moveJobId: jobId });
          return pollDriveS3Job(ctx, jobId, {
            pendingCode: DRIVE_QUEUE_ERROR_CODES.JOB_PENDING,
            pendingMessage: `Moving “${current.name}”…`,
            failedCode: DRIVE_QUEUE_ERROR_CODES.JOB_FAILED,
            failedFallbackMessage: `Moving “${current.name}” failed on the server.`,
            clearJobId: async () => {
              const { moveJobId: _gone, ...rest } = current;
              await persistPayload(rest);
            },
            onSucceeded: refreshChainedAfterS3Job,
          });
        }
        const items = Array.isArray(asRecord(outcome.data)?.items)
          ? (asRecord(outcome.data)!.items as unknown[])
          : [];
        const moved =
          items.map(parseRemoteDriveItem).find((item) => item?.id === serverId) ??
          (items.length === 1 ? parseRemoteDriveItem(items[0]) : null);
        await recordChainedItemState({
          localId: current.itemId,
          serverId,
          kind: current.kind,
          parentId: moved?.parentId ?? destResolved.parentId,
          name: moved?.name ?? current.name,
          writeEtag: moved?.writeEtag ?? null,
          contentSha256: moved?.contentSha256 ?? null,
        });
        return outcome;
      }

      if (outcome.kind === 'conflict' && (outcome.statusCode === 412 || outcome.statusCode === 409)) {
        const remote = await fetchRemoteDriveItem(ctx, serverId);
        const attribution = remote
          ? formatDriveAttributionLabel(remote.lastModifiedDeviceName, remote.lastModifiedSource)
          : null;
        return stageStructuralConflict(ctx, {
          conflictKind: outcome.statusCode === 409 ? 'name_collision' : 'move_conflict',
          itemId: serverId,
          itemKind: current.kind,
          itemName: current.name,
          parentId: destResolved.parentId,
          localModifiedAt: current.localModifiedAt,
          localDeviceName: current.localDeviceName,
          remote,
          statusCode: outcome.statusCode,
          code:
            outcome.statusCode === 409
              ? DRIVE_QUEUE_ERROR_CODES.NAME_COLLISION
              : DRIVE_QUEUE_ERROR_CODES.MOVE_CONFLICT,
          message:
            outcome.statusCode === 409
              ? `Another item named “${current.name}” already exists in the destination folder.`
              : attribution
                ? `“${current.name}” was modified on ${attribution} before your move synced.`
                : `“${current.name}” changed on the server before your move synced.`,
        });
      }

      return outcome;
    },
  };

  // 6. Item Trash (Trash-only delete; never permanent delete) -----------------
  const trashRule: PendingActionReplayRule<DriveItemTrashPayload> = {
    action: DRIVE_PENDING_ACTIONS.ITEM_TRASH,
    description:
      'Moves a Drive file or folder to Trash via POST /api/v1/drive/trash (with expected_write_etag and Idempotency-Key) after re-checking POST /api/v1/drive/trash/impact on reconnect.',
    lateReplayPolicy:
      'Re-checks /api/v1/drive/trash/impact before trashing so Share Links created while offline are never silently revoked. Follows S3 202 jobs durably without double-POSTing.',
    conflictPolicy:
      'New active Share Links hold in waiting_user with Delete anyway or Keep item. 412 version_conflict holds in Sync Issues with device attribution so another device’s newer edit is never silently trashed. 404/410 completes quietly as already deleted.',
    execute: async (ctx): Promise<PendingReplayOutcome> => {
      const capHold = checkStructuralCapability();
      if (capHold) {
        return capHold;
      }
      const fallbackPayload = ctx.record.payload;
      if (!fallbackPayload?.itemId?.trim()) {
        return {
          kind: 'permanent_failed',
          code: 'validation_failed',
          message: 'drive.item.trash requires a valid itemId.',
        };
      }

      const persisted = await durableStore.getPendingChangeById(ctx.record.id);
      const current = persisted
        ? ((persisted.payload as DriveItemTrashPayload | null) ?? fallbackPayload)
        : fallbackPayload;

      const itemResolved = await resolveItemServerId(current.itemId);
      if (!itemResolved.ok) {
        // An offline-created item whose create was never sent/discarded needs no server delete.
        return { kind: 'succeeded', statusCode: 204, data: { alreadyDeleted: true } };
      }
      const serverId = itemResolved.serverId;

      const persistPayload = async (next: DriveItemTrashPayload) => {
        await durableStore.updatePendingChange(ctx.record.id, { payload: next });
      };

      if (current.trashJobId) {
        return pollDriveS3Job(ctx, current.trashJobId, {
          pendingCode: DRIVE_QUEUE_ERROR_CODES.DELETE_JOB_PENDING,
          pendingMessage: 'Moving this item to Trash…',
          failedCode: DRIVE_QUEUE_ERROR_CODES.DELETE_JOB_FAILED,
          failedFallbackMessage: 'Moving this item to Trash failed on the server.',
          clearJobId: async () => {
            const { trashJobId: _done, ...rest } = current;
            await persistPayload(rest);
          },
        });
      }

      const impactResponse = await ctx.sendRequest('/api/v1/drive/trash/impact', {
        method: 'POST',
        includeIdempotencyKey: false,
        includeIfMatch: false,
        jsonBody: { item_ids: [serverId] },
      });
      if (NOT_FOUND_STATUSES.has(impactResponse.status)) {
        await impactResponse.body?.cancel().catch(() => undefined);
        return {
          kind: 'succeeded',
          statusCode: impactResponse.status,
          data: { alreadyDeleted: true },
        };
      }
      const impact = await classifyHttpReplayResponse(impactResponse, { nowMs: ctx.nowMs() });
      if (impact.kind !== 'succeeded') {
        return impact;
      }
      const activeShares = Number(asRecord(impact.data)?.active_share_count ?? 0);
      if (activeShares > (current.confirmedActiveShareCount ?? 0)) {
        await persistPayload({
          ...current,
          observedActiveShareCount: activeShares,
        });
        return {
          kind: 'waiting_user',
          code: DRIVE_QUEUE_ERROR_CODES.DELETE_ACTIVE_SHARE_HOLD,
          message: `This item now has ${activeShares} active Share Link${
            activeShares === 1 ? '' : 's'
          }. Moving it to Trash stops ${activeShares === 1 ? 'that link' : 'those links'} from working.`,
        };
      }

      const writeEtag =
        current.kind === 'file'
          ? await resolveChainedWriteEtag(
              current.itemId,
              serverId,
              ctx.record.ifMatch ?? current.expectedWriteEtag,
              current.forceOverwrite,
            )
          : null;

      const trashBody: Record<string, unknown> = {
        item_ids: [serverId],
        ...(isStrongETag(writeEtag)
          ? { expected_write_etag: { [serverId]: writeEtag.trim() } }
          : {}),
      };

      const trashResponse = await ctx.sendRequest('/api/v1/drive/trash', {
        method: 'POST',
        includeIdempotencyKey: true,
        includeIfMatch: false,
        jsonBody: trashBody,
      });
      if (NOT_FOUND_STATUSES.has(trashResponse.status)) {
        await trashResponse.body?.cancel().catch(() => undefined);
        return {
          kind: 'succeeded',
          statusCode: trashResponse.status,
          data: { alreadyDeleted: true },
        };
      }
      const trashed = await classifyHttpReplayResponse(trashResponse, { nowMs: ctx.nowMs() });
      if (trashed.kind === 'conflict' && trashed.statusCode === 412) {
        const remote = await fetchRemoteDriveItem(ctx, serverId);
        const attribution = remote
          ? formatDriveAttributionLabel(remote.lastModifiedDeviceName, remote.lastModifiedSource)
          : null;
        return stageStructuralConflict(ctx, {
          conflictKind: 'trash_conflict',
          itemId: serverId,
          itemKind: current.kind,
          itemName: current.name,
          parentId: remote?.parentId ?? null,
          localModifiedAt: current.localModifiedAt ?? null,
          localDeviceName: current.localDeviceName ?? null,
          remote,
          statusCode: 412,
          code: DRIVE_QUEUE_ERROR_CODES.TRASH_CONFLICT,
          message: attribution
            ? `“${current.name}” was updated on ${attribution} while you deleted it offline.`
            : `“${current.name}” was updated on the server while you deleted it offline.`,
        });
      }
      if (trashed.kind !== 'succeeded') {
        return trashed;
      }
      if (trashResponse.status === 202) {
        const jobId = asTrimmedString(asRecord(trashed.data)?.job_id);
        if (!jobId) {
          return {
            kind: 'permanent_failed',
            code: DRIVE_QUEUE_ERROR_CODES.INVALID_DRIVE_RESPONSE,
            message: 'The server accepted the delete but returned no job to follow.',
          };
        }
        await persistPayload({ ...current, trashJobId: jobId });
        return pollDriveS3Job(ctx, jobId, {
          pendingCode: DRIVE_QUEUE_ERROR_CODES.DELETE_JOB_PENDING,
          pendingMessage: 'Moving this item to Trash…',
          failedCode: DRIVE_QUEUE_ERROR_CODES.DELETE_JOB_FAILED,
          failedFallbackMessage: 'Moving this item to Trash failed on the server.',
          clearJobId: async () => {
            const { trashJobId: _done, ...rest } = current;
            await persistPayload(rest);
          },
        });
      }
      return trashed;
    },
    onSuccessCache: async (cache, record) => {
      const itemId = record.payload?.itemId?.trim() || record.entityId;
      if (itemId) {
        await evictDriveSearchItems(cache, [itemId]).catch(() => undefined);
      }
    },
  };

  const unregisters = [
    registry.register(folderCreateRule as PendingActionReplayRule<unknown>),
    registry.register(fileCreateRule as PendingActionReplayRule<unknown>),
    registry.register(fileEditRule as PendingActionReplayRule<unknown>),
    registry.register(itemRenameRule as PendingActionReplayRule<unknown>),
    registry.register(itemMoveRule as PendingActionReplayRule<unknown>),
    registry.register(trashRule as PendingActionReplayRule<unknown>),
  ];
  return () => {
    for (const off of unregisters) {
      off();
    }
  };
}

// -----------------------------------------------------------------------------
// Share-Link hold & First-Class Conflict Resolvers
// -----------------------------------------------------------------------------

export async function confirmDriveTrashRevokesShares(
  engine: PendingChangesEngine,
  pendingChangeId: string,
): Promise<PendingChangeRecord | null> {
  const snapshot = await engine.refreshSnapshot();
  const item = snapshot.items.find((row) => row.id === pendingChangeId);
  if (!item || item.action !== DRIVE_PENDING_ACTIONS.ITEM_TRASH) {
    return null;
  }
  const payload = (item.payload ?? {}) as DriveItemTrashPayload;
  const confirmed = Math.max(
    payload.confirmedActiveShareCount ?? 0,
    payload.observedActiveShareCount ?? 1,
  );
  return engine.retryItem(item.id, {
    payload: {
      ...payload,
      confirmedActiveShareCount: confirmed,
    },
  });
}

export function isHeldDriveTrashShareItem(record: PendingChangeRecord): boolean {
  return (
    record.status === 'waiting_user' &&
    record.action === DRIVE_PENDING_ACTIONS.ITEM_TRASH &&
    record.lastErrorCode === DRIVE_QUEUE_ERROR_CODES.DELETE_ACTIVE_SHARE_HOLD
  );
}

export function isDriveConflictRecord(record: PendingChangeRecord): boolean {
  if (record.status !== 'conflict' || record.entityType !== 'drive') {
    return false;
  }
  return Object.values(DRIVE_PENDING_ACTIONS).includes(record.action as DrivePendingAction);
}

/**
 * Resolves a staged Drive conflict with **Keep mine**:
 * updates the pending mutation to overwrite / proceed using the latest
 * `serverWriteEtag` (or recreate if deleted on the server) and clears the
 * conflict snapshot so the queue replays immediately.
 */
export async function resolveDriveConflictKeepMine(
  engine: PendingChangesEngine,
  driveStagingStore: DurableDriveStagingStore,
  pendingChangeId: string,
): Promise<PendingChangeRecord | null> {
  const snapshot = await engine.refreshSnapshot();
  const record = snapshot.items.find((row) => row.id === pendingChangeId);
  if (!record) {
    return null;
  }
  const conflict = await driveStagingStore.getConflictByPendingChangeId(pendingChangeId);
  const serverEtag = conflict?.serverWriteEtag ?? null;

  let nextPayload: unknown = record.payload;
  let nextIfMatch: string | null = serverEtag;

  switch (record.action) {
    case DRIVE_PENDING_ACTIONS.FILE_EDIT: {
      const payload = (record.payload ?? {}) as DriveFileEditPayload;
      const recreate = conflict?.conflictKind === 'edit_vs_remote_delete';
      nextPayload = {
        ...payload,
        forceOverwrite: true,
        ...(recreate ? { recreateIfDeleted: true } : {}),
        tusUploadUrl: null,
      };
      nextIfMatch = recreate ? null : serverEtag;
      break;
    }
    case DRIVE_PENDING_ACTIONS.FILE_CREATE: {
      const payload = (record.payload ?? {}) as DriveFileCreatePayload;
      nextPayload = {
        ...payload,
        collisionPolicy: 'replace',
        forceOverwrite: true,
        tusUploadUrl: null,
      };
      nextIfMatch = serverEtag;
      break;
    }
    case DRIVE_PENDING_ACTIONS.FOLDER_CREATE: {
      const payload = (record.payload ?? {}) as DriveFolderCreatePayload;
      nextPayload = {
        ...payload,
        reuseExisting: true,
      };
      nextIfMatch = null;
      break;
    }
    case DRIVE_PENDING_ACTIONS.ITEM_RENAME: {
      const payload = (record.payload ?? {}) as DriveItemRenamePayload;
      nextPayload = {
        ...payload,
        expectedWriteEtag: serverEtag,
        forceOverwrite: true,
      };
      nextIfMatch = serverEtag;
      break;
    }
    case DRIVE_PENDING_ACTIONS.ITEM_MOVE: {
      const payload = (record.payload ?? {}) as DriveItemMovePayload;
      nextPayload = {
        ...payload,
        expectedWriteEtag: serverEtag,
        forceOverwrite: true,
      };
      nextIfMatch = serverEtag;
      break;
    }
    case DRIVE_PENDING_ACTIONS.ITEM_TRASH: {
      const payload = (record.payload ?? {}) as DriveItemTrashPayload;
      nextPayload = {
        ...payload,
        expectedWriteEtag: serverEtag,
        forceOverwrite: true,
      };
      nextIfMatch = serverEtag;
      break;
    }
  }

  const updated = await engine.retryItem(pendingChangeId, {
    ifMatch: nextIfMatch,
    payload: nextPayload,
  });
  await driveStagingStore.deleteConflictByPendingChangeId(pendingChangeId);
  return updated;
}

export interface ResolveDriveConflictKeepServerResult {
  readonly itemId: string;
  readonly serverWriteEtag: string | null;
  readonly serverContentText: string | null;
  readonly serverRelPath: string | null;
}

/**
 * Resolves a staged Drive conflict with **Keep the server's**:
 * discards the local conflicted mutation, cleans up the conflict snapshot, and
 * records the server's latest `write_etag` so subsequent edits start cleanly.
 */
export async function resolveDriveConflictKeepServer(
  engine: PendingChangesEngine,
  driveStagingStore: DurableDriveStagingStore,
  pendingChangeId: string,
  options?: {
    readonly filesystem?: StorageFilesystem;
    readonly pendingUploadsDir?: string;
  },
): Promise<ResolveDriveConflictKeepServerResult | null> {
  const conflict = await driveStagingStore.getConflictByPendingChangeId(pendingChangeId);
  if (conflict?.serverWriteEtag && conflict.itemKind === 'file') {
    await driveStagingStore.upsertLink({
      localId: conflict.itemId,
      serverId: conflict.itemId,
      kind: 'file',
      parentId: conflict.parentId,
      name: conflict.itemName,
      writeEtag: conflict.serverWriteEtag,
      contentSha256: conflict.serverContentSha256,
      etagTrusted: true,
    });
  }
  await driveStagingStore.deleteConflictByPendingChangeId(pendingChangeId);
  await engine.discardItem(pendingChangeId);

  if (options?.filesystem && options.pendingUploadsDir && conflict) {
    const conflictDir = joinStoragePath(
      options.pendingUploadsDir,
      'drive-conflicts',
      conflict.conflictId,
    );
    await options.filesystem.remove(conflictDir).catch(() => undefined);
  }

  if (!conflict) {
    return null;
  }
  return {
    itemId: conflict.itemId,
    serverWriteEtag: conflict.serverWriteEtag,
    serverContentText: conflict.serverContentText,
    serverRelPath: conflict.serverRelPath,
  };
}

export interface ResolveDriveConflictKeepBothOptions {
  readonly durableStore: DurableStore;
  readonly localDeviceName?: string | null;
  readonly nowIso?: string;
  readonly binaryFiles?: BinaryFileStore;
  readonly filesystem?: StorageFilesystem;
  readonly pendingUploadsDir?: string;
}

export interface ResolveDriveConflictKeepBothResult {
  readonly conflictCopyName: string;
  readonly replacementRecord: PendingChangeRecord;
}

/**
 * Resolves a staged Drive conflict with **Keep both** (ADR-0039):
 * leaves the server's version untouched at the original path and saves the User's
 * local version as `<name> (Conflict from <device> <YYYY-MM-DD>).<ext>`, enqueuing
 * the new copy durably BEFORE discarding the original conflicted row so no work can
 * ever be lost on crash.
 */
export async function resolveDriveConflictKeepBoth(
  engine: PendingChangesEngine,
  driveStagingStore: DurableDriveStagingStore,
  pendingChangeId: string,
  options: ResolveDriveConflictKeepBothOptions,
): Promise<ResolveDriveConflictKeepBothResult | null> {
  const snapshot = await engine.refreshSnapshot();
  const record = snapshot.items.find((row) => row.id === pendingChangeId);
  if (!record) {
    return null;
  }
  const conflict = await driveStagingStore.getConflictByPendingChangeId(pendingChangeId);
  const deviceLabel =
    options.localDeviceName ?? conflict?.localDeviceName ?? 'This device';
  const dateIso =
    options.nowIso ?? conflict?.localModifiedAt ?? new Date().toISOString();

  if (
    record.action === DRIVE_PENDING_ACTIONS.FILE_EDIT ||
    record.action === DRIVE_PENDING_ACTIONS.FILE_CREATE
  ) {
    const payload = record.payload as DriveFileEditPayload | DriveFileCreatePayload;
    const baseName = conflict?.itemName ?? payload.name;
    const conflictCopyName = formatDriveConflictCopyName(baseName, deviceLabel, dateIso);
    const parentId = conflict?.parentId ?? payload.parentId ?? null;

    const created = await enqueueDriveFileCreate(
      engine,
      options.durableStore,
      {
        name: conflictCopyName,
        parentId,
        mimeType: conflict?.mimeType ?? payload.mimeType ?? null,
        localRelPath: conflict?.localRelPath ?? payload.localRelPath ?? null,
        ...(typeof payload.inlineTextContent === 'string'
          ? { textContent: payload.inlineTextContent }
          : conflict?.localContentText !== null && conflict?.localContentText !== undefined && !conflict.localRelPath
            ? { textContent: conflict.localContentText }
            : {}),
        byteSize: conflict?.localByteSize ?? payload.byteSize,
        contentSha256: conflict?.localContentSha256 ?? payload.contentSha256,
        localDeviceName: deviceLabel,
        localModifiedAt: dateIso,
        collisionPolicy: 'keep_both',
        binaryFiles: options.binaryFiles,
        filesystem: options.filesystem,
        pendingUploadsDir: options.pendingUploadsDir,
      },
      driveStagingStore,
    );

    await driveStagingStore.deleteConflictByPendingChangeId(pendingChangeId);
    await engine.discardItem(pendingChangeId);
    return {
      conflictCopyName,
      replacementRecord: created.record,
    };
  }

  if (record.action === DRIVE_PENDING_ACTIONS.FOLDER_CREATE) {
    const payload = record.payload as DriveFolderCreatePayload;
    const conflictCopyName = formatDriveConflictCopyName(
      conflict?.itemName ?? payload.name,
      deviceLabel,
      dateIso,
    );
    const updated = await engine.retryItem(pendingChangeId, {
      payload: {
        ...payload,
        name: conflictCopyName,
        conflictCopyRename: true,
      },
    });
    await driveStagingStore.deleteConflictByPendingChangeId(pendingChangeId);
    if (!updated) {
      return null;
    }
    return {
      conflictCopyName,
      replacementRecord: updated,
    };
  }

  if (record.action === DRIVE_PENDING_ACTIONS.ITEM_RENAME) {
    const payload = record.payload as DriveItemRenamePayload;
    const conflictCopyName = formatDriveConflictCopyName(
      payload.name,
      deviceLabel,
      dateIso,
    );
    const updated = await engine.retryItem(pendingChangeId, {
      ifMatch: conflict?.serverWriteEtag ?? null,
      payload: {
        ...payload,
        name: conflictCopyName,
        expectedWriteEtag: conflict?.serverWriteEtag ?? null,
        forceOverwrite: true,
      },
    });
    await driveStagingStore.deleteConflictByPendingChangeId(pendingChangeId);
    if (!updated) {
      return null;
    }
    return {
      conflictCopyName,
      replacementRecord: updated,
    };
  }

  return null;
}

export function getDriveConflictSnapshotFromRecord(
  conflictsByPendingId: Readonly<Record<string, DriveConflictSnapshot>>,
  record: PendingChangeRecord,
): DriveConflictSnapshot | null {
  return conflictsByPendingId[record.id] ?? null;
}
