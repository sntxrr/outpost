import { joinStoragePath } from '../storage/paths';
import type { StorageFilesystem, TextFileStore } from '../storage/types';
import {
  SHARE_HANDOFF_CAPTURES_SUBDIR,
  SHARE_HANDOFF_FILES_SUBDIR,
  listCaptureStagedFiles,
  parseShareHandoffCapture,
  resolveStagedFileEntryPath,
  serializeShareHandoffCapture,
  type ParseShareHandoffResult,
  type ShareHandoffCapture,
} from './schema';

export interface ShareHandoffCaptureEntry {
  readonly filePath: string;
  readonly fileName: string;
  readonly parsed: ParseShareHandoffResult;
}

export interface CreateShareHandoffStoreOptions {
  /** Canonical backup-excluded hand-off root (`<handoffBaseDir>/outpost-handoff`). */
  readonly handoffRootDir: string;
  readonly filesystem: StorageFilesystem;
  readonly textFiles: TextFileStore;
}

export interface ShareHandoffStore {
  readonly handoffRootDir: string;
  readonly capturesDir: string;
  readonly filesDir: string;
  writeCapture(capture: ShareHandoffCapture): Promise<string>;
  listCaptureFiles(): Promise<ShareHandoffCaptureEntry[]>;
  deleteCaptureEntry(entry: ShareHandoffCaptureEntry): Promise<void>;
  clearAll(): Promise<void>;
}

function captureSortTimeMs(entry: ShareHandoffCaptureEntry): number {
  if (!entry.parsed.ok) {
    return Number.POSITIVE_INFINITY;
  }
  const ms = Date.parse(entry.parsed.capture.createdAt);
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
}

function isCaptureJsonRelPath(relPath: string): boolean {
  const normalized = relPath.replace(/^\/+/, '');
  if (!normalized.endsWith('.json')) {
    return false;
  }
  // Ignore files inside `files/<captureId>/` (staged user files may themselves be `.json`!).
  if (normalized.startsWith(`${SHARE_HANDOFF_FILES_SUBDIR}/`)) {
    return false;
  }
  // Accept `captures/<id>.json` (canonical) and top-level `<id>.json` (legacy/fallback).
  if (normalized.startsWith(`${SHARE_HANDOFF_CAPTURES_SUBDIR}/`)) {
    const rest = normalized.slice(`${SHARE_HANDOFF_CAPTURES_SUBDIR}/`.length);
    return rest.length > 0 && !rest.includes('/');
  }
  return !normalized.includes('/');
}

/**
 * Durable file store for versioned unique-ID Share hand-off capture JSON files
 * and their staged payload files under `<handoffRoot>/captures/` and `<handoffRoot>/files/`.
 */
export function createShareHandoffStore(
  options: CreateShareHandoffStoreOptions,
): ShareHandoffStore {
  const { handoffRootDir, filesystem, textFiles } = options;
  const capturesDir = joinStoragePath(handoffRootDir, SHARE_HANDOFF_CAPTURES_SUBDIR);
  const filesDir = joinStoragePath(handoffRootDir, SHARE_HANDOFF_FILES_SUBDIR);

  return {
    handoffRootDir,
    capturesDir,
    filesDir,

    async writeCapture(capture: ShareHandoffCapture): Promise<string> {
      const parsed = parseShareHandoffCapture(capture);
      if (!parsed.ok) {
        throw new Error(`Invalid share hand-off capture: ${parsed.message}`);
      }
      await filesystem.ensureDir(capturesDir);
      const filePath = joinStoragePath(capturesDir, `${parsed.capture.captureId}.json`);
      await textFiles.writeText(filePath, serializeShareHandoffCapture(parsed.capture));
      return filePath;
    },

    async listCaptureFiles(): Promise<ShareHandoffCaptureEntry[]> {
      const rootExists = await filesystem.exists(handoffRootDir);
      if (!rootExists) {
        return [];
      }
      if (!filesystem.listFiles) {
        return [];
      }
      const allFiles = await filesystem.listFiles(handoffRootDir);
      const captureRelPaths = allFiles.filter(isCaptureJsonRelPath);
      const entries: ShareHandoffCaptureEntry[] = [];

      for (const relPath of captureRelPaths) {
        const filePath = joinStoragePath(handoffRootDir, ...relPath.split('/'));
        const fileName = relPath.split('/').pop() ?? relPath;
        const raw = await textFiles.readText(filePath);
        if (raw === null) {
          continue;
        }
        entries.push({
          filePath,
          fileName,
          parsed: parseShareHandoffCapture(raw),
        });
      }

      entries.sort((a, b) => {
        const delta = captureSortTimeMs(a) - captureSortTimeMs(b);
        if (delta !== 0) {
          return delta;
        }
        return a.fileName.localeCompare(b.fileName);
      });
      return entries;
    },

    async deleteCaptureEntry(entry: ShareHandoffCaptureEntry): Promise<void> {
      await textFiles.deleteFile(entry.filePath);
      if (entry.parsed.ok) {
        const capture = entry.parsed.capture;
        for (const staged of listCaptureStagedFiles(capture)) {
          const resolved = resolveStagedFileEntryPath(handoffRootDir, staged);
          if (resolved) {
            await filesystem.remove(resolved).catch(() => undefined);
          }
        }
        const captureFilesDir = joinStoragePath(filesDir, capture.captureId);
        await filesystem.remove(captureFilesDir).catch(() => undefined);
      } else {
        const baseName = entry.fileName.replace(/\.json$/i, '');
        if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(baseName)) {
          const captureFilesDir = joinStoragePath(filesDir, baseName);
          await filesystem.remove(captureFilesDir).catch(() => undefined);
        }
      }
    },

    async clearAll(): Promise<void> {
      await filesystem.remove(handoffRootDir);
    },
  };
}
