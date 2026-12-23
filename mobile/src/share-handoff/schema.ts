import {
  HANDOFF_ROOT_NAMESPACE,
  joinStoragePath,
  normalizeInstanceOrigin,
  resolveStorageNamespaceRoots,
  type StorageRootPaths,
} from '../storage/paths';

/**
 * Versioned unique-ID Share hand-off JSON contract shared across:
 * - Main app (`mobile/src/share-handoff/`, TypeScript)
 * - iOS Share Extension (`OutpostShareExtension`, Swift — #1242)
 * - Android Share Activity (`OutpostShareActivity`, Kotlin — #1243)
 *
 * ## Directory layout (backup-excluded, ADR-0036)
 * - iOS: `<AppGroupContainer>/outpost-handoff/`
 * - Android: `<context.noBackupFilesDir>/outpost-handoff/` (`<dataDir>/no_backup/outpost-handoff/`)
 * - Fallback (tests / Expo Go without shared container): `<persistentBaseDir>/outpost-handoff/`
 *
 * Inside `<handoffRoot>`:
 * - `captures/<captureId>.json` — one atomic UTF-8 JSON capture per Share invocation.
 *   Native extensions MUST write to `captures/<captureId>.json.tmp` and atomically rename
 *   to `captures/<captureId>.json`. Any file not ending in `.json` (such as `.tmp`) is ignored.
 * - `files/<captureId>/<sanitizedFileName>` — durable copies of shared binary/text files
 *   referenced by `relativePath` (`"files/<captureId>/<sanitizedFileName>"`).
 *
 * ## Cross-account & wipe invariants
 * - Every capture is stamped with `instanceUrl` (canonical `https://` origin), `userId`,
 *   `createdAt` (ISO-8601 UTC), and `idempotencyKey` (UUID).
 * - On foreground ingestion, captures whose `(instanceUrl, userId)` do not match the active
 *   signed-in account are immediately discarded along with their staged files.
 * - On sign-out / terminal revocation, the entire `<handoffRoot>` directory is removed.
 */
export const SHARE_HANDOFF_SCHEMA_VERSION = 1 as const;
export const SHARE_HANDOFF_CAPTURES_SUBDIR = 'captures';
export const SHARE_HANDOFF_FILES_SUBDIR = 'files';

export type ShareHandoffSourcePlatform = 'ios' | 'android';

export interface ShareHandoffStagedFile {
  /**
   * Path relative to `<handoffRoot>` (e.g. `files/<captureId>/photo.jpg`).
   * Preferred over `filePath` for portability across iOS App Group and Android `no_backup`.
   */
  readonly relativePath?: string | null;
  /** Optional absolute path or `file://` URI fallback (must reside inside `<handoffRoot>`). */
  readonly filePath?: string | null;
  readonly fileName: string;
  readonly mimeType?: string | null;
  readonly byteSize?: number | null;
}

export interface ShareHandoffDriveUploadPayload {
  readonly files: readonly ShareHandoffStagedFile[];
  readonly parentId?: string | null;
  /** Optional `outpost-tus` transfer IDs already started in the background by the extension. */
  readonly nativeTransferIds?: readonly string[];
}

export interface ShareHandoffScratchpadAppendPayload {
  /** Non-empty UTF-8 Markdown text to append via `POST /api/v1/notes/scratchpad/append`. */
  readonly text: string;
  readonly sourceUrl?: string | null;
}

export interface ShareHandoffNewNotePayload {
  readonly title?: string | null;
  readonly content: string;
  readonly parentId?: string | null;
}

export interface ShareHandoffQuickTaskPayload {
  readonly title: string;
  readonly description?: string | null;
  /** Optional stage/column ID; omitted creates the Task in the Inbox `Stage`. */
  readonly columnId?: string | null;
}

export interface ShareHandoffMailComposePayload {
  readonly subject?: string | null;
  readonly body?: string | null;
  readonly to?: readonly string[];
  readonly files?: readonly ShareHandoffStagedFile[];
}

export interface ShareHandoffOpenWorkspaceUrlPayload {
  /** Promoted Workspace URL (`https://<instance>/...` or `com.tumbleweedlabs.outpost://open?...`). */
  readonly url: string;
  readonly path?: string | null;
}

export interface ShareHandoffWebcalSubscribePayload {
  readonly url: string;
  readonly initialName?: string | null;
}

export interface ShareHandoffImportFilePayload {
  readonly file: ShareHandoffStagedFile;
}

export interface ShareHandoffEnvelopeBase {
  readonly schemaVersion: typeof SHARE_HANDOFF_SCHEMA_VERSION;
  readonly captureId: string;
  readonly instanceUrl: string;
  readonly userId: string;
  readonly createdAt: string;
  readonly idempotencyKey: string;
  readonly sourcePlatform?: ShareHandoffSourcePlatform;
}

export type ShareHandoffCapture =
  | (ShareHandoffEnvelopeBase & {
      readonly kind: 'drive_upload';
      readonly payload: ShareHandoffDriveUploadPayload;
    })
  | (ShareHandoffEnvelopeBase & {
      readonly kind: 'scratchpad_append';
      readonly payload: ShareHandoffScratchpadAppendPayload;
    })
  | (ShareHandoffEnvelopeBase & {
      readonly kind: 'new_note';
      readonly payload: ShareHandoffNewNotePayload;
    })
  | (ShareHandoffEnvelopeBase & {
      readonly kind: 'quick_task';
      readonly payload: ShareHandoffQuickTaskPayload;
    })
  | (ShareHandoffEnvelopeBase & {
      readonly kind: 'mail_compose';
      readonly payload: ShareHandoffMailComposePayload;
    })
  | (ShareHandoffEnvelopeBase & {
      readonly kind: 'open_workspace_url';
      readonly payload: ShareHandoffOpenWorkspaceUrlPayload;
    })
  | (ShareHandoffEnvelopeBase & {
      readonly kind: 'webcal_subscribe';
      readonly payload: ShareHandoffWebcalSubscribePayload;
    })
  | (ShareHandoffEnvelopeBase & {
      readonly kind: 'import_ics';
      readonly payload: ShareHandoffImportFilePayload;
    })
  | (ShareHandoffEnvelopeBase & {
      readonly kind: 'import_vcf';
      readonly payload: ShareHandoffImportFilePayload;
    });

export type ShareHandoffKind = ShareHandoffCapture['kind'];

export type ParseShareHandoffResult =
  | { readonly ok: true; readonly capture: ShareHandoffCapture }
  | {
      readonly ok: false;
      readonly reason: 'invalid_json' | 'unsupported_version' | 'invalid_schema';
      readonly message: string;
    };

const SAFE_CAPTURE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isSafeRelativeSubpath(relativePath: string): boolean {
  if (!relativePath || relativePath.includes('\0') || relativePath.includes('\\')) {
    return false;
  }
  if (relativePath.startsWith('/') || /^[a-zA-Z]:/.test(relativePath)) {
    return false;
  }
  const segments = relativePath.split('/');
  if (segments.length === 0) {
    return false;
  }
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      return false;
    }
  }
  return true;
}

function stripFileScheme(raw: string): string {
  if (!raw.startsWith('file://')) {
    return raw;
  }
  const withoutScheme = raw.slice('file://'.length);
  try {
    return decodeURIComponent(withoutScheme);
  } catch {
    return withoutScheme;
  }
}

/**
 * Resolves the canonical backup-excluded Share hand-off root directory:
 * - When `roots.handoffBaseDir` is present (iOS App Group / Android `no_backup`):
 *   `<handoffBaseDir>/outpost-handoff`
 * - Fallback when `handoffBaseDir` is absent:
 *   `<persistentBaseDir>/outpost-handoff`
 */
export function resolveShareHandoffRootDir(roots: StorageRootPaths): string {
  const namespaces = resolveStorageNamespaceRoots(roots);
  if (namespaces.handoffNamespaceDir) {
    return namespaces.handoffNamespaceDir;
  }
  return joinStoragePath(roots.persistentBaseDir, HANDOFF_ROOT_NAMESPACE);
}

/**
 * Safely resolves a staged file path relative to `handoffRootDir`, refusing any
 * path traversal (`..`, absolute paths, backslashes, or null bytes).
 */
export function resolveStagedHandoffFilePath(
  handoffRootDir: string,
  relativePath: string,
): string | null {
  const trimmed = relativePath.trim();
  if (!isSafeRelativeSubpath(trimmed)) {
    return null;
  }
  return joinStoragePath(handoffRootDir, ...trimmed.split('/'));
}

function canonicalizeAndroidUserZeroAlias(posixPath: string): string {
  return posixPath.replace(/^\/data\/data\/([^/]+)(\/|$)/, '/data/user/0/$1$2');
}

/**
 * Resolves a `ShareHandoffStagedFile` to an absolute file path strictly contained
 * inside `handoffRootDir`. Returns `null` if the path escapes `handoffRootDir`.
 */
export function resolveStagedFileEntryPath(
  handoffRootDir: string,
  file: ShareHandoffStagedFile,
): string | null {
  if (typeof file.relativePath === 'string' && file.relativePath.trim()) {
    return resolveStagedHandoffFilePath(handoffRootDir, file.relativePath);
  }
  if (typeof file.filePath === 'string' && file.filePath.trim()) {
    const normalizedRoot = canonicalizeAndroidUserZeroAlias(
      stripFileScheme(handoffRootDir).replace(/\/+$/, ''),
    );
    const candidate = canonicalizeAndroidUserZeroAlias(stripFileScheme(file.filePath.trim()));
    if (
      !candidate.includes('\0') &&
      !candidate.split('/').includes('..') &&
      candidate.startsWith(`${normalizedRoot}/`)
    ) {
      const relativeSuffix = candidate.slice(normalizedRoot.length + 1);
      return resolveStagedHandoffFilePath(handoffRootDir, relativeSuffix);
    }
  }
  return null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function optionalString(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseStagedFile(raw: unknown): ShareHandoffStagedFile | null {
  const obj = asObject(raw);
  if (!obj) return null;
  const fileName = nonEmptyString(obj.fileName);
  if (!fileName || fileName.includes('\0') || fileName.includes('/') || fileName.includes('\\')) {
    return null;
  }

  const relativePath = optionalString(obj.relativePath);
  const filePath = optionalString(obj.filePath);
  if (relativePath !== undefined && relativePath !== null && !isSafeRelativeSubpath(relativePath)) {
    return null;
  }
  if (!relativePath && !filePath) {
    return null;
  }

  const mimeType = optionalString(obj.mimeType);
  let byteSize: number | null | undefined;
  if (obj.byteSize !== undefined) {
    if (obj.byteSize === null) {
      byteSize = null;
    } else if (typeof obj.byteSize === 'number' && Number.isFinite(obj.byteSize) && obj.byteSize >= 0) {
      byteSize = Math.floor(obj.byteSize);
    } else {
      return null;
    }
  }

  return {
    ...(relativePath !== undefined ? { relativePath } : {}),
    ...(filePath !== undefined ? { filePath } : {}),
    fileName,
    ...(mimeType !== undefined ? { mimeType } : {}),
    ...(byteSize !== undefined ? { byteSize } : {}),
  };
}

function parseStagedFileList(raw: unknown): ShareHandoffStagedFile[] | null {
  if (!Array.isArray(raw)) return null;
  const out: ShareHandoffStagedFile[] = [];
  for (const item of raw) {
    const parsed = parseStagedFile(item);
    if (!parsed) return null;
    out.push(parsed);
  }
  return out;
}

function isValidIsoTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

export function parseShareHandoffCapture(rawInput: string | unknown): ParseShareHandoffResult {
  let raw: unknown;
  if (typeof rawInput === 'string') {
    try {
      raw = JSON.parse(rawInput);
    } catch {
      return { ok: false, reason: 'invalid_json', message: 'Capture JSON could not be parsed.' };
    }
  } else {
    raw = rawInput;
  }

  const obj = asObject(raw);
  if (!obj) {
    return { ok: false, reason: 'invalid_schema', message: 'Capture payload must be a JSON object.' };
  }

  if (typeof obj.schemaVersion !== 'number' || !Number.isInteger(obj.schemaVersion)) {
    return { ok: false, reason: 'invalid_schema', message: 'Capture schemaVersion must be an integer.' };
  }
  if (obj.schemaVersion !== SHARE_HANDOFF_SCHEMA_VERSION) {
    return {
      ok: false,
      reason: 'unsupported_version',
      message: `Unsupported share hand-off schemaVersion: ${obj.schemaVersion}`,
    };
  }

  const captureId = nonEmptyString(obj.captureId);
  if (!captureId || !SAFE_CAPTURE_ID_RE.test(captureId)) {
    return { ok: false, reason: 'invalid_schema', message: 'Capture captureId is missing or unsafe.' };
  }

  const rawInstanceUrl = nonEmptyString(obj.instanceUrl);
  if (!rawInstanceUrl) {
    return { ok: false, reason: 'invalid_schema', message: 'Capture instanceUrl is required.' };
  }
  let instanceUrl: string;
  try {
    instanceUrl = normalizeInstanceOrigin(rawInstanceUrl);
  } catch (error) {
    return {
      ok: false,
      reason: 'invalid_schema',
      message: error instanceof Error ? error.message : 'Capture instanceUrl is invalid.',
    };
  }

  const userId = nonEmptyString(obj.userId);
  if (!userId) {
    return { ok: false, reason: 'invalid_schema', message: 'Capture userId is required.' };
  }

  const createdAt = nonEmptyString(obj.createdAt);
  if (!createdAt || !isValidIsoTimestamp(createdAt)) {
    return { ok: false, reason: 'invalid_schema', message: 'Capture createdAt must be a valid ISO timestamp.' };
  }

  const idempotencyKey = nonEmptyString(obj.idempotencyKey);
  if (!idempotencyKey) {
    return { ok: false, reason: 'invalid_schema', message: 'Capture idempotencyKey is required.' };
  }

  let sourcePlatform: ShareHandoffSourcePlatform | undefined;
  if (obj.sourcePlatform !== undefined) {
    if (obj.sourcePlatform !== 'ios' && obj.sourcePlatform !== 'android') {
      return { ok: false, reason: 'invalid_schema', message: 'Capture sourcePlatform must be ios or android.' };
    }
    sourcePlatform = obj.sourcePlatform;
  }

  const payloadObj = asObject(obj.payload);
  if (!payloadObj) {
    return { ok: false, reason: 'invalid_schema', message: 'Capture payload must be a JSON object.' };
  }

  const base: ShareHandoffEnvelopeBase = {
    schemaVersion: SHARE_HANDOFF_SCHEMA_VERSION,
    captureId,
    instanceUrl,
    userId,
    createdAt,
    idempotencyKey,
    ...(sourcePlatform ? { sourcePlatform } : {}),
  };

  switch (obj.kind) {
    case 'drive_upload': {
      const files = parseStagedFileList(payloadObj.files);
      const nativeTransferIds = Array.isArray(payloadObj.nativeTransferIds)
        ? payloadObj.nativeTransferIds
            .map((id) => nonEmptyString(id))
            .filter((id): id is string => id !== null)
        : undefined;
      if (!files || (files.length === 0 && (!nativeTransferIds || nativeTransferIds.length === 0))) {
        return {
          ok: false,
          reason: 'invalid_schema',
          message: 'drive_upload requires at least one staged file or nativeTransferId.',
        };
      }
      const parentId = optionalString(payloadObj.parentId);
      return {
        ok: true,
        capture: {
          ...base,
          kind: 'drive_upload',
          payload: {
            files,
            ...(parentId !== undefined ? { parentId } : {}),
            ...(nativeTransferIds && nativeTransferIds.length > 0 ? { nativeTransferIds } : {}),
          },
        },
      };
    }

    case 'scratchpad_append': {
      const text = typeof payloadObj.text === 'string' ? payloadObj.text : '';
      if (!text.trim()) {
        return {
          ok: false,
          reason: 'invalid_schema',
          message: 'scratchpad_append requires non-empty text.',
        };
      }
      const sourceUrl = optionalString(payloadObj.sourceUrl);
      return {
        ok: true,
        capture: {
          ...base,
          kind: 'scratchpad_append',
          payload: {
            text,
            ...(sourceUrl !== undefined ? { sourceUrl } : {}),
          },
        },
      };
    }

    case 'new_note': {
      if (typeof payloadObj.content !== 'string') {
        return {
          ok: false,
          reason: 'invalid_schema',
          message: 'new_note requires string content.',
        };
      }
      const title = optionalString(payloadObj.title);
      const parentId = optionalString(payloadObj.parentId);
      if (!payloadObj.content.trim() && !title) {
        return {
          ok: false,
          reason: 'invalid_schema',
          message: 'new_note requires a title or non-empty content.',
        };
      }
      return {
        ok: true,
        capture: {
          ...base,
          kind: 'new_note',
          payload: {
            ...(title !== undefined ? { title } : {}),
            content: payloadObj.content,
            ...(parentId !== undefined ? { parentId } : {}),
          },
        },
      };
    }

    case 'quick_task': {
      const title = nonEmptyString(payloadObj.title);
      if (!title) {
        return {
          ok: false,
          reason: 'invalid_schema',
          message: 'quick_task requires a non-empty title.',
        };
      }
      const description = optionalString(payloadObj.description);
      const columnId = optionalString(payloadObj.columnId);
      return {
        ok: true,
        capture: {
          ...base,
          kind: 'quick_task',
          payload: {
            title,
            ...(description !== undefined ? { description } : {}),
            ...(columnId !== undefined ? { columnId } : {}),
          },
        },
      };
    }

    case 'mail_compose': {
      const subject = optionalString(payloadObj.subject);
      const body = typeof payloadObj.body === 'string' ? payloadObj.body : payloadObj.body === null ? null : undefined;
      const to = Array.isArray(payloadObj.to)
        ? payloadObj.to
            .map((addr) => nonEmptyString(addr))
            .filter((addr): addr is string => addr !== null)
        : undefined;
      const files =
        payloadObj.files !== undefined ? parseStagedFileList(payloadObj.files) : undefined;
      if (payloadObj.files !== undefined && files === null) {
        return {
          ok: false,
          reason: 'invalid_schema',
          message: 'mail_compose files contains an invalid file entry.',
        };
      }
      return {
        ok: true,
        capture: {
          ...base,
          kind: 'mail_compose',
          payload: {
            ...(subject !== undefined ? { subject } : {}),
            ...(body !== undefined ? { body } : {}),
            ...(to && to.length > 0 ? { to } : {}),
            ...(files && files.length > 0 ? { files } : {}),
          },
        },
      };
    }

    case 'open_workspace_url': {
      const url = nonEmptyString(payloadObj.url);
      if (!url) {
        return {
          ok: false,
          reason: 'invalid_schema',
          message: 'open_workspace_url requires a non-empty url.',
        };
      }
      const pathValue = optionalString(payloadObj.path);
      return {
        ok: true,
        capture: {
          ...base,
          kind: 'open_workspace_url',
          payload: {
            url,
            ...(pathValue !== undefined ? { path: pathValue } : {}),
          },
        },
      };
    }

    case 'webcal_subscribe': {
      const url = nonEmptyString(payloadObj.url);
      if (!url || !/^webcals?:\/\//i.test(url)) {
        return {
          ok: false,
          reason: 'invalid_schema',
          message: 'webcal_subscribe requires a webcal:// or webcals:// url.',
        };
      }
      const initialName = optionalString(payloadObj.initialName);
      return {
        ok: true,
        capture: {
          ...base,
          kind: 'webcal_subscribe',
          payload: {
            url,
            ...(initialName !== undefined ? { initialName } : {}),
          },
        },
      };
    }

    case 'import_ics':
    case 'import_vcf': {
      const file = parseStagedFile(payloadObj.file);
      if (!file) {
        return {
          ok: false,
          reason: 'invalid_schema',
          message: `${obj.kind} requires a valid staged file.`,
        };
      }
      return {
        ok: true,
        capture: {
          ...base,
          kind: obj.kind,
          payload: { file },
        },
      };
    }

    default:
      return {
        ok: false,
        reason: 'invalid_schema',
        message: `Unknown share hand-off kind: ${String(obj.kind)}`,
      };
  }
}

export function serializeShareHandoffCapture(capture: ShareHandoffCapture): string {
  const normalized: ShareHandoffCapture = {
    ...capture,
    instanceUrl: normalizeInstanceOrigin(capture.instanceUrl),
    userId: capture.userId.trim(),
    captureId: capture.captureId.trim(),
    idempotencyKey: capture.idempotencyKey.trim(),
  };
  return JSON.stringify(normalized);
}

/** Extracts all staged file references from a parsed capture (if any). */
export function listCaptureStagedFiles(capture: ShareHandoffCapture): readonly ShareHandoffStagedFile[] {
  switch (capture.kind) {
    case 'drive_upload':
      return capture.payload.files;
    case 'mail_compose':
      return capture.payload.files ?? [];
    case 'import_ics':
    case 'import_vcf':
      return [capture.payload.file];
    default:
      return [];
  }
}
