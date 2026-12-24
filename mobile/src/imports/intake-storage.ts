import {
  clearNativeDurableIntake,
  copyAndroidContentUriToDurableIntake,
  readAndroidNoBackupText,
  type NativeCopiedIntakeFile,
} from '../../modules/outpost-auth-store/src';
import { isAndroidNoBackupPath, joinStoragePath } from '../storage/paths';
import type { StorageFilesystem, TextFileStore } from '../storage/types';
import {
  MAX_ICS_IMPORT_BYTES,
  MAX_VCF_IMPORT_BYTES,
  classifyImportContent,
  classifyImportFilename,
  type ImportFileKind,
} from './import-api';

export const OUTPOST_INTAKE_SCHEME = 'outpost-intake';
const INTAKE_META_SUFFIX = '.intake.json';
const ACTIVE_JOB_PREFIX = 'job-';
const ACTIVE_JOB_SUFFIX = '.job.json';

export interface IntakeScope {
  readonly instanceUrl?: string | null;
  readonly userId?: string | null;
}

export interface StagedIntakeFileRecord {
  readonly id: string;
  readonly kind: ImportFileKind;
  readonly filePath: string;
  readonly originalName: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly instanceUrl?: string | null;
  readonly userId?: string | null;
  readonly createdAt: string;
}

export interface ActiveImportJobRecord {
  readonly jobId: string;
  readonly kind: 'ics' | 'vcf' | 'webcal';
  readonly label: string;
  readonly url?: string;
  readonly intakeId?: string;
  readonly instanceUrl?: string | null;
  readonly userId?: string | null;
  readonly startedAt: string;
}

export interface CreateDurableIntakeStoreOptions {
  /** Backup-excluded durable intake folder (e.g. `<persistentBaseDir>/outpost-intake` or Android `no_backup/outpost-intake`). */
  readonly intakeDir: string;
  readonly filesystem: StorageFilesystem;
  readonly textFiles: TextFileStore;
  /** Optional UTF-8 file reader override for incoming iOS `file://` URLs. */
  readonly readSourceText?: (uri: string) => Promise<string | null>;
  /** Optional native Android `ContentResolver` copier override. */
  readonly nativeCopyContentUri?: (uri: string) => Promise<NativeCopiedIntakeFile | null>;
  readonly generateId?: () => string;
  readonly now?: () => string;
}

export interface DurableIntakeStore {
  readonly intakeDir: string;
  stageIncomingUri(uri: string, scope?: IntakeScope): Promise<StagedIntakeFileRecord>;
  getStagedRecord(id: string): Promise<StagedIntakeFileRecord | null>;
  listPendingIntakeFiles(scope?: IntakeScope): Promise<StagedIntakeFileRecord[]>;
  readStagedContent(record: Pick<StagedIntakeFileRecord, 'filePath'>): Promise<string | null>;
  deleteStagedRecord(id: string): Promise<void>;
  saveActiveImportJob(record: ActiveImportJobRecord): Promise<void>;
  listActiveImportJobs(scope?: IntakeScope): Promise<ActiveImportJobRecord[]>;
  deleteActiveImportJob(jobId: string): Promise<void>;
  clearAll(): Promise<void>;
}

function defaultGenerateId(): string {
  const random = Math.random().toString(36).slice(2, 10);
  return `intake_${Date.now().toString(36)}_${random}`;
}

function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '');
  return cleaned || defaultGenerateId();
}

function utf8ByteCount(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).byteLength;
  }
  return text.length;
}

function extractFilenameFromUri(uri: string, fallbackKind: ImportFileKind): string {
  const withoutQuery = uri.split('?', 1)[0]?.split('#', 1)[0] ?? '';
  const rawLeaf = withoutQuery.split('/').pop() ?? '';
  let decoded = rawLeaf;
  try {
    decoded = decodeURIComponent(rawLeaf);
  } catch {
    decoded = rawLeaf;
  }
  const safe = decoded.replace(/[\\/\r\n\0]/g, '').trim();
  if (!safe || safe === '.' || safe === '..') {
    return fallbackKind === 'ics' ? 'calendar.ics' : 'contacts.vcf';
  }
  return safe;
}

function toFileUri(rawPath: string): string {
  if (rawPath.startsWith('file://')) {
    return rawPath;
  }
  return `file://${rawPath.startsWith('/') ? '' : '/'}${rawPath}`;
}

async function defaultReadSourceText(
  uri: string,
  textFiles?: TextFileStore,
): Promise<string | null> {
  const fileUri = toFileUri(uri);
  if (isAndroidNoBackupPath(fileUri)) {
    const nativeRead = await readAndroidNoBackupText(fileUri);
    if (nativeRead.handled) {
      return nativeRead.value;
    }
    if (textFiles) {
      return textFiles.readText(fileUri);
    }
    return null;
  }
  const { File } = await import('expo-file-system');
  const file = new File(fileUri);
  if (!file.exists) {
    return null;
  }
  return file.text();
}

function matchesScope(
  record: { readonly instanceUrl?: string | null; readonly userId?: string | null },
  scope?: IntakeScope,
): boolean {
  if (!scope) {
    return true;
  }
  if (scope.instanceUrl && record.instanceUrl && record.instanceUrl !== scope.instanceUrl) {
    return false;
  }
  if (scope.userId && record.userId && record.userId !== scope.userId) {
    return false;
  }
  return true;
}

function parseStagedRecord(raw: string): StagedIntakeFileRecord | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.id !== 'string' ||
      (obj.kind !== 'ics' && obj.kind !== 'vcf') ||
      typeof obj.filePath !== 'string' ||
      typeof obj.originalName !== 'string' ||
      typeof obj.mimeType !== 'string' ||
      typeof obj.sizeBytes !== 'number' ||
      typeof obj.createdAt !== 'string'
    ) {
      return null;
    }
    return {
      id: obj.id,
      kind: obj.kind,
      filePath: obj.filePath,
      originalName: obj.originalName,
      mimeType: obj.mimeType,
      sizeBytes: obj.sizeBytes,
      ...(typeof obj.instanceUrl === 'string' ? { instanceUrl: obj.instanceUrl } : {}),
      ...(typeof obj.userId === 'string' ? { userId: obj.userId } : {}),
      createdAt: obj.createdAt,
    };
  } catch {
    return null;
  }
}

function parseActiveJobRecord(raw: string): ActiveImportJobRecord | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.jobId !== 'string' ||
      (obj.kind !== 'ics' && obj.kind !== 'vcf' && obj.kind !== 'webcal') ||
      typeof obj.label !== 'string' ||
      typeof obj.startedAt !== 'string'
    ) {
      return null;
    }
    return {
      jobId: obj.jobId,
      kind: obj.kind,
      label: obj.label,
      ...(typeof obj.url === 'string' ? { url: obj.url } : {}),
      ...(typeof obj.intakeId === 'string' ? { intakeId: obj.intakeId } : {}),
      ...(typeof obj.instanceUrl === 'string' ? { instanceUrl: obj.instanceUrl } : {}),
      ...(typeof obj.userId === 'string' ? { userId: obj.userId } : {}),
      startedAt: obj.startedAt,
    };
  } catch {
    return null;
  }
}

export function buildDurableIntakeUri(id: string): string {
  return `${OUTPOST_INTAKE_SCHEME}://${encodeURIComponent(id)}`;
}

export function parseDurableIntakeUri(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  const prefix = `${OUTPOST_INTAKE_SCHEME}://`;
  if (!trimmed.toLowerCase().startsWith(prefix)) {
    return null;
  }
  const rest = trimmed.slice(prefix.length).split(/[/?#]/, 1)[0] ?? '';
  if (!rest) {
    return null;
  }
  try {
    return decodeURIComponent(rest);
  } catch {
    return rest;
  }
}

/**
 * Durable backup-excluded intake store for opened `.ics` / `.vcf` files and
 * in-flight `202 Accepted` import jobs (#1240):
 * - Copies iOS `file://` (since `supportsOpeningDocumentsInPlace` stays `false`)
 *   and Android `content://` (via native ContentResolver stream reader) into
 *   Outpost's durable intake folder immediately so files survive OS kills while
 *   App Lock is active.
 * - Persists active `job_id` records for app-closed recovery.
 * - Wiped completely on sign-out / terminal revocation.
 */
export function createDurableIntakeStore(
  options: CreateDurableIntakeStoreOptions,
): DurableIntakeStore {
  const {
    intakeDir,
    filesystem,
    textFiles,
    readSourceText = (uri: string) => defaultReadSourceText(uri, textFiles),
    nativeCopyContentUri = copyAndroidContentUriToDurableIntake,
    generateId = defaultGenerateId,
    now = () => new Date().toISOString(),
  } = options;

  const metaPathFor = (id: string) =>
    joinStoragePath(intakeDir, `${sanitizeId(id)}${INTAKE_META_SUFFIX}`);
  const jobPathFor = (jobId: string) =>
    joinStoragePath(intakeDir, `${ACTIVE_JOB_PREFIX}${sanitizeId(jobId)}${ACTIVE_JOB_SUFFIX}`);

  return {
    intakeDir,

    async stageIncomingUri(uri: string, scope?: IntakeScope): Promise<StagedIntakeFileRecord> {
      const trimmed = uri.trim();
      if (!trimmed) {
        throw new Error('Import URI must not be empty.');
      }

      const existingId = parseDurableIntakeUri(trimmed);
      if (existingId) {
        const existing = await this.getStagedRecord(existingId);
        if (existing) {
          return existing;
        }
        throw new Error('Staged import file is no longer available.');
      }

      await filesystem.ensureDir(intakeDir);

      // Android content:// URIs must be streamed natively through ContentResolver
      // before the Activity's temporary URI read permission expires.
      if (trimmed.toLowerCase().startsWith('content://')) {
        const copied = await nativeCopyContentUri(trimmed);
        if (!copied) {
          throw new Error('Could not read the selected file on this device.');
        }
        const record: StagedIntakeFileRecord = {
          id: copied.id,
          kind: copied.kind,
          filePath: copied.fileUri || toFileUri(copied.filePath),
          originalName: copied.originalName,
          mimeType: copied.mimeType,
          sizeBytes: copied.sizeBytes,
          ...(scope?.instanceUrl ? { instanceUrl: scope.instanceUrl } : {}),
          ...(scope?.userId ? { userId: scope.userId } : {}),
          createdAt: now(),
        };
        await textFiles.writeText(metaPathFor(record.id), JSON.stringify(record));
        return record;
      }

      // iOS file:// (or local file path): copy into durable intake folder immediately.
      const text = await readSourceText(trimmed);
      if (text === null || text.length === 0) {
        throw new Error('The selected import file is empty or unreadable.');
      }

      const kind = classifyImportFilename(trimmed) ?? classifyImportContent(text);
      if (!kind) {
        throw new Error('Unsupported import file type. Expected a .ics or .vcf file.');
      }

      const sizeBytes = utf8ByteCount(text);
      const maxBytes = kind === 'ics' ? MAX_ICS_IMPORT_BYTES : MAX_VCF_IMPORT_BYTES;
      if (sizeBytes > maxBytes) {
        throw new Error(
          kind === 'ics'
            ? 'Choose an iCalendar file of 5 MiB or less.'
            : 'Choose a vCard file of 25 MiB or less.',
        );
      }

      const id = sanitizeId(generateId());
      const destFilePath = joinStoragePath(intakeDir, `${id}.${kind}`);
      await textFiles.writeText(destFilePath, text);

      const record: StagedIntakeFileRecord = {
        id,
        kind,
        filePath: destFilePath,
        originalName: extractFilenameFromUri(trimmed, kind),
        mimeType: kind === 'ics' ? 'text/calendar' : 'text/vcard',
        sizeBytes,
        ...(scope?.instanceUrl ? { instanceUrl: scope.instanceUrl } : {}),
        ...(scope?.userId ? { userId: scope.userId } : {}),
        createdAt: now(),
      };
      await textFiles.writeText(metaPathFor(id), JSON.stringify(record));
      return record;
    },

    async getStagedRecord(id: string): Promise<StagedIntakeFileRecord | null> {
      const raw = await textFiles.readText(metaPathFor(id));
      if (!raw) {
        return null;
      }
      return parseStagedRecord(raw);
    },

    async listPendingIntakeFiles(scope?: IntakeScope): Promise<StagedIntakeFileRecord[]> {
      if (!filesystem.listFiles) {
        return [];
      }
      const files = await filesystem.listFiles(intakeDir);
      const records: StagedIntakeFileRecord[] = [];
      for (const rel of files) {
        if (!rel.endsWith(INTAKE_META_SUFFIX)) {
          continue;
        }
        const raw = await textFiles.readText(joinStoragePath(intakeDir, rel));
        if (!raw) {
          continue;
        }
        const parsed = parseStagedRecord(raw);
        if (parsed && matchesScope(parsed, scope)) {
          records.push(parsed);
        }
      }
      return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },

    async readStagedContent(
      record: Pick<StagedIntakeFileRecord, 'filePath'>,
    ): Promise<string | null> {
      return textFiles.readText(record.filePath);
    },

    async deleteStagedRecord(id: string): Promise<void> {
      const existing = await this.getStagedRecord(id);
      if (existing) {
        await textFiles.deleteFile(existing.filePath).catch(() => undefined);
      }
      await textFiles.deleteFile(metaPathFor(id)).catch(() => undefined);
    },

    async saveActiveImportJob(record: ActiveImportJobRecord): Promise<void> {
      await filesystem.ensureDir(intakeDir);
      await textFiles.writeText(jobPathFor(record.jobId), JSON.stringify(record));
    },

    async listActiveImportJobs(scope?: IntakeScope): Promise<ActiveImportJobRecord[]> {
      if (!filesystem.listFiles) {
        return [];
      }
      const files = await filesystem.listFiles(intakeDir);
      const jobs: ActiveImportJobRecord[] = [];
      for (const rel of files) {
        if (!rel.endsWith(ACTIVE_JOB_SUFFIX)) {
          continue;
        }
        const raw = await textFiles.readText(joinStoragePath(intakeDir, rel));
        if (!raw) {
          continue;
        }
        const parsed = parseActiveJobRecord(raw);
        if (parsed && matchesScope(parsed, scope)) {
          jobs.push(parsed);
        }
      }
      return jobs.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    },

    async deleteActiveImportJob(jobId: string): Promise<void> {
      await textFiles.deleteFile(jobPathFor(jobId)).catch(() => undefined);
    },

    async clearAll(): Promise<void> {
      await filesystem.remove(intakeDir).catch(() => undefined);
      await clearNativeDurableIntake().catch(() => undefined);
    },
  };
}
