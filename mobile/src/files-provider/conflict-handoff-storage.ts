import { joinStoragePath } from '../storage/paths';
import type { BinaryFileStore, StorageFilesystem, TextFileStore } from '../storage/types';
import {
  FILES_PROVIDER_CONFLICT_FILES_SUBDIR,
  FILES_PROVIDER_CONFLICTS_SUBDIR,
  parseFilesProviderConflictEnvelope,
  resolveFilesProviderConflictStagedFilePath,
  serializeFilesProviderConflictEnvelope,
  type FilesProviderConflictEnvelope,
  type ParseFilesProviderConflictResult,
} from './conflict-handoff-schema';

export interface FilesProviderConflictEntry {
  readonly filePath: string;
  readonly fileName: string;
  readonly parsed: ParseFilesProviderConflictResult;
}

export interface CreateFilesProviderConflictHandoffStoreOptions {
  /** Canonical backup-excluded conflict hand-off root (`outpost-files-provider-conflicts`). */
  readonly handoffRootDir: string;
  readonly filesystem: StorageFilesystem;
  readonly textFiles: TextFileStore;
  readonly binaryFiles?: BinaryFileStore;
}

export interface WriteFilesProviderConflictFiles {
  readonly localBytes?: Uint8Array;
  readonly serverBytes?: Uint8Array;
}

export const FILES_PROVIDER_CONFLICT_QUARANTINE_SUBDIR = 'quarantine';

export interface FilesProviderConflictHandoffStore {
  readonly handoffRootDir: string;
  readonly conflictsDir: string;
  readonly filesDir: string;
  readonly quarantineDir: string;
  writeConflict(
    envelope: FilesProviderConflictEnvelope,
    files?: WriteFilesProviderConflictFiles,
  ): Promise<string>;
  listConflictFiles(): Promise<FilesProviderConflictEntry[]>;
  readStagedBytes(relativePath: string): Promise<Uint8Array | null>;
  deleteConflictEntry(entry: FilesProviderConflictEntry): Promise<void>;
  quarantineConflictEntry(entry: FilesProviderConflictEntry, reason: string): Promise<string | null>;
  clearAll(): Promise<void>;
}

function conflictSortTimeMs(entry: FilesProviderConflictEntry): number {
  if (!entry.parsed.ok) {
    return Number.POSITIVE_INFINITY;
  }
  const ms = Date.parse(entry.parsed.envelope.createdAt);
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
}

function isConflictJsonRelPath(relPath: string): boolean {
  const normalized = relPath.replace(/^\/+/, '');
  if (!normalized.endsWith('.json')) {
    return false;
  }
  if (normalized.startsWith(`${FILES_PROVIDER_CONFLICT_FILES_SUBDIR}/`)) {
    return false;
  }
  if (normalized.startsWith(`${FILES_PROVIDER_CONFLICTS_SUBDIR}/`)) {
    const rest = normalized.slice(`${FILES_PROVIDER_CONFLICTS_SUBDIR}/`.length);
    return rest.length > 0 && !rest.includes('/');
  }
  return !normalized.includes('/');
}

/**
 * Backup-excluded file store backing the shared conflict hand-off channel between
 * native iOS `OutpostFileProvider` / Android `OutpostDocumentsProvider` and the main app.
 */
export function createFilesProviderConflictHandoffStore(
  options: CreateFilesProviderConflictHandoffStoreOptions,
): FilesProviderConflictHandoffStore {
  const { handoffRootDir, filesystem, textFiles, binaryFiles } = options;
  const conflictsDir = joinStoragePath(handoffRootDir, FILES_PROVIDER_CONFLICTS_SUBDIR);
  const filesDir = joinStoragePath(handoffRootDir, FILES_PROVIDER_CONFLICT_FILES_SUBDIR);
  const quarantineDir = joinStoragePath(handoffRootDir, FILES_PROVIDER_CONFLICT_QUARANTINE_SUBDIR);

  return {
    handoffRootDir,
    conflictsDir,
    filesDir,
    quarantineDir,

    async writeConflict(envelope, files) {
      const parsed = parseFilesProviderConflictEnvelope(envelope);
      if (!parsed.ok) {
        throw new Error(`Invalid Files-provider conflict envelope: ${parsed.reason}`);
      }
      const valid = parsed.envelope;

      if (files?.localBytes && valid.localVersion.relativePath) {
        if (!binaryFiles) {
          throw new Error('binaryFiles is required to write staged local conflict bytes');
        }
        const localAbs = resolveFilesProviderConflictStagedFilePath(
          handoffRootDir,
          valid.localVersion.relativePath,
          valid.conflictId,
        );
        if (!localAbs) {
          throw new Error('Invalid localVersion.relativePath');
        }
        await filesystem.ensureDir(joinStoragePath(filesDir, valid.conflictId));
        await binaryFiles.writeBytes(localAbs, files.localBytes);
      }

      if (files?.serverBytes && valid.serverVersion?.relativePath) {
        if (!binaryFiles) {
          throw new Error('binaryFiles is required to write staged server conflict bytes');
        }
        const serverAbs = resolveFilesProviderConflictStagedFilePath(
          handoffRootDir,
          valid.serverVersion.relativePath,
          valid.conflictId,
        );
        if (!serverAbs) {
          throw new Error('Invalid serverVersion.relativePath');
        }
        await filesystem.ensureDir(joinStoragePath(filesDir, valid.conflictId));
        await binaryFiles.writeBytes(serverAbs, files.serverBytes);
      }

      await filesystem.ensureDir(conflictsDir);
      const filePath = joinStoragePath(conflictsDir, `${valid.conflictId}.json`);
      const serialized = serializeFilesProviderConflictEnvelope(valid);
      // Atomic write contract: stage to `.json.tmp` and rename into place when supported
      // so the main app never observes a half-written JSON envelope.
      if (filesystem.moveFile) {
        const tmpPath = `${filePath}.tmp`;
        await textFiles.writeText(tmpPath, serialized);
        await filesystem.moveFile(tmpPath, filePath);
      } else {
        await textFiles.writeText(filePath, serialized);
      }
      return filePath;
    },

    async listConflictFiles() {
      const exists = await filesystem.exists(handoffRootDir);
      if (!exists || !filesystem.listFiles) {
        return [];
      }
      const allFiles = await filesystem.listFiles(handoffRootDir);
      const jsonRelPaths = allFiles.filter(isConflictJsonRelPath);
      const entries: FilesProviderConflictEntry[] = [];

      for (const relPath of jsonRelPaths) {
        const filePath = joinStoragePath(handoffRootDir, ...relPath.split('/'));
        const fileName = relPath.split('/').pop() ?? relPath;
        const raw = await textFiles.readText(filePath);
        if (raw === null) {
          continue;
        }
        entries.push({
          filePath,
          fileName,
          parsed: parseFilesProviderConflictEnvelope(raw),
        });
      }

      entries.sort((a, b) => {
        const delta = conflictSortTimeMs(a) - conflictSortTimeMs(b);
        if (delta !== 0) {
          return delta;
        }
        return a.fileName.localeCompare(b.fileName);
      });
      return entries;
    },

    async readStagedBytes(relativePath) {
      if (!binaryFiles) {
        return null;
      }
      const resolved = resolveFilesProviderConflictStagedFilePath(handoffRootDir, relativePath);
      if (!resolved) {
        return null;
      }
      return binaryFiles.readBytes(resolved);
    },

    async deleteConflictEntry(entry) {
      await textFiles.deleteFile(entry.filePath);
      if (entry.parsed.ok) {
        const env = entry.parsed.envelope;
        const localAbs = resolveFilesProviderConflictStagedFilePath(
          handoffRootDir,
          env.localVersion.relativePath,
          env.conflictId,
        );
        if (localAbs) {
          await filesystem.remove(localAbs).catch(() => undefined);
        }
        const serverAbs = resolveFilesProviderConflictStagedFilePath(
          handoffRootDir,
          env.serverVersion?.relativePath,
          env.conflictId,
        );
        if (serverAbs) {
          await filesystem.remove(serverAbs).catch(() => undefined);
        }
        await filesystem.remove(joinStoragePath(filesDir, env.conflictId)).catch(() => undefined);
      } else {
        const baseName = entry.fileName.replace(/\.json$/i, '');
        if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(baseName)) {
          await filesystem.remove(joinStoragePath(filesDir, baseName)).catch(() => undefined);
        }
      }
    },

    async quarantineConflictEntry(entry, reason) {
      await filesystem.ensureDir(quarantineDir);
      const safeName = entry.fileName.replace(/[^A-Za-z0-9._-]+/g, '_') || 'malformed.json';
      const destPath = joinStoragePath(quarantineDir, safeName);
      if (filesystem.moveFile) {
        await filesystem.moveFile(entry.filePath, destPath);
      } else {
        const raw = await textFiles.readText(entry.filePath);
        if (raw !== null) {
          await textFiles.writeText(destPath, raw);
        }
        await textFiles.deleteFile(entry.filePath);
      }
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn(
          `[outpost-files-provider] Quarantined unreadable conflict hand-off "${safeName}": ${reason}`,
        );
      }
      return destPath;
    },

    async clearAll() {
      await filesystem.remove(handoffRootDir);
    },
  };
}
