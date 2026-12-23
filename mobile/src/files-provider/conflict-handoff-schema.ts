import type {
  DriveConflictKind,
  DriveLastModifiedSource,
  DrivePendingItemKind,
} from '../storage/durable-drive-staging';
import {
  FILES_PROVIDER_CONFLICT_HANDOFF_NAMESPACE,
  joinStoragePath,
  normalizeInstanceOrigin,
  resolveStorageNamespaceRoots,
  type StorageRootPaths,
} from '../storage/paths';

/**
 * Versioned unique-ID Files-provider conflict hand-off JSON contract shared across:
 * - Main app (`mobile/src/files-provider/`, TypeScript — #1287)
 * - iOS File Provider (`OutpostFileProvider`, Swift — #1289)
 * - Android DocumentsProvider (`OutpostDocumentsProvider`, Kotlin — #1290)
 *
 * ## Directory layout (backup-excluded, ADR-0036)
 * - iOS: `<AppGroupContainer>/outpost-files-provider-conflicts/`
 * - Android: `<context.noBackupFilesDir>/outpost-files-provider-conflicts/`
 * - Fallback (tests / Expo Go without shared container):
 *   `<persistentBaseDir>/outpost-files-provider-conflicts/`
 *
 * Inside `<conflictHandoffRoot>`:
 * - `conflicts/<conflictId>.json` — one atomic UTF-8 JSON envelope per conflict.
 *   Native providers MUST write to `conflicts/<conflictId>.json.tmp` and atomically
 *   rename to `conflicts/<conflictId>.json`. Non-`.json` files are ignored.
 * - `files/<conflictId>/local-<sanitizedFileName>` — durable copy of the User's
 *   local conflicted bytes (referenced by `localVersion.relativePath`).
 * - `files/<conflictId>/server-<sanitizedFileName>` — optional read-only copy of
 *   the server's bytes (referenced by `serverVersion.relativePath`).
 *
 * ## Cross-account & wipe invariants (ADR-0036)
 * - Native Files providers NEVER open `durable.db` or `cache.db`.
 * - Every envelope is stamped with canonical `instanceUrl` (`https://` origin),
 *   `userId`, `createdAt` (ISO-8601 UTC), and `idempotencyKey` (UUID).
 * - On foreground ingestion, envelopes whose `(instanceUrl, userId)` do not match
 *   the active signed-in account are immediately discarded along with staged files.
 * - On sign-out or terminal revocation, the entire `<conflictHandoffRoot>` directory
 *   is wiped by `wipeAllMobileStorage`.
 */

export const FILES_PROVIDER_CONFLICT_SCHEMA_VERSION = 1 as const;
export const FILES_PROVIDER_CONFLICTS_SUBDIR = 'conflicts';
export const FILES_PROVIDER_CONFLICT_FILES_SUBDIR = 'files';

export type FilesProviderConflictSource =
  | 'ios_file_provider'
  | 'android_documents_provider';

export type FilesProviderMutationKind =
  | 'file_create'
  | 'file_edit'
  | 'folder_create'
  | 'item_rename'
  | 'item_move'
  | 'item_trash';

export interface FilesProviderConflictLocalVersion {
  /** Path relative to `<conflictHandoffRoot>` (e.g. `files/<conflictId>/local-report.pdf`). */
  readonly relativePath?: string | null;
  /** Optional UTF-8 preview/body for text or Markdown files. */
  readonly contentText?: string | null;
  /** Lowercase hex SHA-256 of the local file bytes when available. */
  readonly contentSha256?: string | null;
  readonly byteSize?: number | null;
  /** ISO-8601 UTC timestamp when the local edit occurred. */
  readonly modifiedAt: string;
  readonly deviceName?: string | null;
  /** Strong ETag (`"..."`) the local edit was originally based on. */
  readonly baseWriteEtag?: string | null;
}

export interface FilesProviderConflictServerVersion {
  /** Optional read-only server bytes relative to `<conflictHandoffRoot>`. */
  readonly relativePath?: string | null;
  /** Optional UTF-8 preview/body for text or Markdown files. */
  readonly contentText?: string | null;
  readonly contentSha256?: string | null;
  readonly byteSize?: number | null;
  /** Latest server strong `write_etag` used if the User chooses Keep mine. */
  readonly writeEtag?: string | null;
  /** ISO-8601 UTC timestamp of the server version. */
  readonly modifiedAt?: string | null;
  /** Server `last_modified_device_name` attribution. */
  readonly lastModifiedDeviceName?: string | null;
  /** Server `last_modified_source` attribution. */
  readonly lastModifiedSource?: DriveLastModifiedSource | null;
}

export interface FilesProviderConflictEnvelope {
  readonly schemaVersion: typeof FILES_PROVIDER_CONFLICT_SCHEMA_VERSION;
  readonly conflictId: string;
  readonly instanceUrl: string;
  readonly userId: string;
  readonly source: FilesProviderConflictSource;
  readonly conflictKind: DriveConflictKind;
  readonly mutationKind: FilesProviderMutationKind;
  readonly itemId: string;
  readonly itemKind: DrivePendingItemKind;
  readonly itemName: string;
  readonly itemPath?: string | null;
  readonly parentId?: string | null;
  readonly destinationId?: string | null;
  readonly previousName?: string | null;
  readonly mimeType?: string | null;
  readonly idempotencyKey: string;
  readonly createdAt: string;
  readonly localVersion: FilesProviderConflictLocalVersion;
  readonly serverVersion?: FilesProviderConflictServerVersion | null;
}

export type ParseFilesProviderConflictResult =
  | { readonly ok: true; readonly envelope: FilesProviderConflictEnvelope }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly unsupportedNewerSchemaVersion?: boolean;
    };

const VALID_SOURCES = new Set<FilesProviderConflictSource>([
  'ios_file_provider',
  'android_documents_provider',
]);

const VALID_CONFLICT_KINDS = new Set<DriveConflictKind>([
  'version_conflict',
  'edit_vs_remote_delete',
  'name_collision',
  'move_conflict',
  'trash_conflict',
]);

const VALID_MUTATION_KINDS = new Set<FilesProviderMutationKind>([
  'file_create',
  'file_edit',
  'folder_create',
  'item_rename',
  'item_move',
  'item_trash',
]);

const VALID_MODIFIED_SOURCES = new Set<DriveLastModifiedSource>([
  'drive',
  'mobile',
  'desktop',
  'web',
  'mcp',
  'server',
  'external',
]);

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  return value.trim().length > 0 ? value.trim() : null;
}

function asOptionalRawString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asOptionalNonNegInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Math.floor(value);
}

function isValidIsoTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

/**
 * Resolves the canonical backup-excluded root directory for Files-provider conflict
 * hand-off files (`<handoffBaseDir>/outpost-files-provider-conflicts` or fallback
 * `<persistentBaseDir>/outpost-files-provider-conflicts`).
 */
export function resolveFilesProviderConflictHandoffRoot(roots: StorageRootPaths): string {
  return resolveStorageNamespaceRoots(roots).filesProviderConflictHandoffDir;
}

/**
 * Validates and resolves a relative staged file path strictly inside
 * `<conflictHandoffRoot>/files/` (and inside `files/<expectedConflictId>/` when
 * `expectedConflictId` is provided), blocking `..`, absolute paths, or escapes.
 */
export function resolveFilesProviderConflictStagedFilePath(
  handoffRootDir: string,
  relativePath: string | null | undefined,
  expectedConflictId?: string | null,
): string | null {
  const raw = relativePath?.trim();
  if (!raw) {
    return null;
  }
  if (raw.startsWith('/') || raw.startsWith('\\') || raw.includes('://')) {
    return null;
  }
  const normalized = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = normalized.split('/');
  if (
    segments.length < 2 ||
    segments[0] !== FILES_PROVIDER_CONFLICT_FILES_SUBDIR ||
    segments.some((seg) => !seg || seg === '.' || seg === '..')
  ) {
    return null;
  }
  if (expectedConflictId) {
    if (segments.length < 3 || segments[1] !== expectedConflictId) {
      return null;
    }
  }
  return joinStoragePath(handoffRootDir, ...segments);
}

export function parseFilesProviderConflictEnvelope(
  raw: unknown,
): ParseFilesProviderConflictResult {
  let obj: Record<string, unknown> | null;
  if (typeof raw === 'string') {
    try {
      obj = asObject(JSON.parse(raw));
    } catch {
      return { ok: false, reason: 'Invalid JSON payload' };
    }
  } else {
    obj = asObject(raw);
  }
  if (!obj) {
    return { ok: false, reason: 'Envelope must be a JSON object' };
  }
  if (obj.schemaVersion !== FILES_PROVIDER_CONFLICT_SCHEMA_VERSION) {
    const isNewer =
      typeof obj.schemaVersion === 'number' &&
      Number.isFinite(obj.schemaVersion) &&
      obj.schemaVersion > FILES_PROVIDER_CONFLICT_SCHEMA_VERSION;
    return {
      ok: false,
      reason: `Unsupported schemaVersion: ${String(obj.schemaVersion)}`,
      ...(isNewer ? { unsupportedNewerSchemaVersion: true } : {}),
    };
  }

  const conflictId = asNonEmptyString(obj.conflictId);
  if (!conflictId || !SAFE_ID_RE.test(conflictId)) {
    return { ok: false, reason: 'Invalid or missing conflictId' };
  }

  const rawInstanceUrl = asNonEmptyString(obj.instanceUrl);
  if (!rawInstanceUrl) {
    return { ok: false, reason: 'Missing instanceUrl' };
  }
  let instanceUrl: string;
  try {
    instanceUrl = normalizeInstanceOrigin(rawInstanceUrl);
  } catch {
    return { ok: false, reason: 'instanceUrl must be a valid https:// origin' };
  }

  const userId = asNonEmptyString(obj.userId);
  if (!userId) {
    return { ok: false, reason: 'Missing userId' };
  }

  const source = asNonEmptyString(obj.source) as FilesProviderConflictSource | null;
  if (!source || !VALID_SOURCES.has(source)) {
    return { ok: false, reason: `Unsupported source: ${String(obj.source)}` };
  }

  const conflictKind = asNonEmptyString(obj.conflictKind) as DriveConflictKind | null;
  if (!conflictKind || !VALID_CONFLICT_KINDS.has(conflictKind)) {
    return { ok: false, reason: `Unsupported conflictKind: ${String(obj.conflictKind)}` };
  }

  const mutationKind = asNonEmptyString(obj.mutationKind) as FilesProviderMutationKind | null;
  if (!mutationKind || !VALID_MUTATION_KINDS.has(mutationKind)) {
    return { ok: false, reason: `Unsupported mutationKind: ${String(obj.mutationKind)}` };
  }

  const itemId = asNonEmptyString(obj.itemId);
  const itemName = asNonEmptyString(obj.itemName);
  const itemKind = obj.itemKind === 'folder' ? 'folder' : obj.itemKind === 'file' ? 'file' : null;
  if (!itemId || !itemName || !itemKind) {
    return { ok: false, reason: 'Missing itemId, itemKind, or itemName' };
  }

  const idempotencyKey = asNonEmptyString(obj.idempotencyKey);
  const createdAt = asNonEmptyString(obj.createdAt);
  if (!idempotencyKey || !createdAt || !isValidIsoTimestamp(createdAt)) {
    return { ok: false, reason: 'Missing or invalid idempotencyKey / createdAt' };
  }

  const rawLocal = asObject(obj.localVersion);
  if (!rawLocal) {
    return { ok: false, reason: 'Missing localVersion object' };
  }
  const localModifiedAt = asNonEmptyString(rawLocal.modifiedAt);
  if (!localModifiedAt || !isValidIsoTimestamp(localModifiedAt)) {
    return { ok: false, reason: 'localVersion.modifiedAt must be an ISO-8601 timestamp' };
  }
  const localRelPath = asOptionalString(rawLocal.relativePath);
  if (
    localRelPath &&
    !resolveFilesProviderConflictStagedFilePath('/root', localRelPath, conflictId)
  ) {
    return {
      ok: false,
      reason: `localVersion.relativePath must stay inside files/${conflictId}/`,
    };
  }

  const localVersion: FilesProviderConflictLocalVersion = {
    relativePath: localRelPath,
    contentText: asOptionalRawString(rawLocal.contentText),
    contentSha256: asOptionalString(rawLocal.contentSha256)?.toLowerCase() ?? null,
    byteSize: asOptionalNonNegInt(rawLocal.byteSize),
    modifiedAt: localModifiedAt,
    deviceName: asOptionalString(rawLocal.deviceName),
    baseWriteEtag: asOptionalString(rawLocal.baseWriteEtag),
  };

  let serverVersion: FilesProviderConflictServerVersion | null = null;
  if (obj.serverVersion !== undefined && obj.serverVersion !== null) {
    const rawServer = asObject(obj.serverVersion);
    if (!rawServer) {
      return { ok: false, reason: 'serverVersion must be an object when present' };
    }
    const serverRelPath = asOptionalString(rawServer.relativePath);
    if (
      serverRelPath &&
      !resolveFilesProviderConflictStagedFilePath('/root', serverRelPath, conflictId)
    ) {
      return {
        ok: false,
        reason: `serverVersion.relativePath must stay inside files/${conflictId}/`,
      };
    }
    const serverModifiedAt = asOptionalString(rawServer.modifiedAt);
    if (serverModifiedAt && !isValidIsoTimestamp(serverModifiedAt)) {
      return { ok: false, reason: 'serverVersion.modifiedAt must be an ISO-8601 timestamp' };
    }
    const rawModSource = asOptionalString(rawServer.lastModifiedSource)?.toLowerCase() as
      | DriveLastModifiedSource
      | undefined;
    serverVersion = {
      relativePath: serverRelPath,
      contentText: asOptionalRawString(rawServer.contentText),
      contentSha256: asOptionalString(rawServer.contentSha256)?.toLowerCase() ?? null,
      byteSize: asOptionalNonNegInt(rawServer.byteSize),
      writeEtag: asOptionalString(rawServer.writeEtag),
      modifiedAt: serverModifiedAt,
      lastModifiedDeviceName: asOptionalString(rawServer.lastModifiedDeviceName),
      lastModifiedSource:
        rawModSource && VALID_MODIFIED_SOURCES.has(rawModSource) ? rawModSource : null,
    };
  }

  return {
    ok: true,
    envelope: {
      schemaVersion: FILES_PROVIDER_CONFLICT_SCHEMA_VERSION,
      conflictId,
      instanceUrl,
      userId,
      source,
      conflictKind,
      mutationKind,
      itemId,
      itemKind,
      itemName,
      itemPath: asOptionalString(obj.itemPath),
      parentId: asOptionalString(obj.parentId),
      destinationId: asOptionalString(obj.destinationId),
      previousName: asOptionalString(obj.previousName),
      mimeType: asOptionalString(obj.mimeType),
      idempotencyKey,
      createdAt,
      localVersion,
      serverVersion,
    },
  };
}

export function serializeFilesProviderConflictEnvelope(
  envelope: FilesProviderConflictEnvelope,
): string {
  return JSON.stringify(envelope);
}

export { FILES_PROVIDER_CONFLICT_HANDOFF_NAMESPACE };
