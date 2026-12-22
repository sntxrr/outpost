import type { ImportSheetRequest } from '../imports/import-bus';
import type { DurableIntakeStore } from '../imports/intake-storage';
import type { ComposerSeed, ComposerSeedAttachment } from '../navigation/composer-bus';
import {
  OUTPOST_LINK_SCHEMES,
  buildOutpostOpenUrl,
} from '../navigation/link-router';
import {
  LOCAL_NOTE_ID_PREFIX,
  enqueueNoteCreate,
  enqueueScratchpadAppend,
  enqueueTaskCreate,
  type PendingChangesEngine,
} from '../queue';
import { LOCAL_TASK_ID_PREFIX } from '../queue/waiting-on-key';
import type { DriveTransferManager } from '../screens/drive/drive-transfer-manager';
import type {
  DurableNotesStagingStore,
  DurableStore,
  DurableUploadJobsStore,
  DurableWave2StagingStore,
  StorageFilesystem,
} from '../storage';
import { joinStoragePath, normalizeInstanceOrigin } from '../storage/paths';
import {
  resolveStagedFileEntryPath,
  type ShareHandoffCapture,
  type ShareHandoffStagedFile,
} from './schema';
import type { ShareHandoffCaptureEntry, ShareHandoffStore } from './storage';

export interface ActiveShareHandoffScope {
  readonly instanceUrl: string;
  readonly userId: string;
}

export interface ShareHandoffIngestionResult {
  readonly skippedReason?: 'locked' | 'signed_out' | 'not_ready';
  readonly ingested: number;
  readonly crossAccountDiscarded: number;
  readonly corruptDiscarded: number;
  readonly unsupportedSkipped: number;
  readonly failed: number;
}

export interface CreateShareHandoffIngestorOptions {
  readonly store: ShareHandoffStore;
  readonly filesystem: StorageFilesystem;
  /** Durable backup-excluded app folder used to copy shared Mail attachments before deleting handoff files. */
  readonly pendingUploadsDir?: string | null;
  readonly getPendingUploadsDir?: () => string | null | undefined;
  readonly getActiveScope: () => ActiveShareHandoffScope | null | undefined;
  /** App Lock predicate (#1239): captures stay safely on disk while locked. */
  readonly isLocked: () => boolean;
  readonly getDurableStore: () => DurableStore | null | undefined;
  readonly getQueueEngine: () => PendingChangesEngine | null | undefined;
  readonly getNotesStagingStore: () => DurableNotesStagingStore | null | undefined;
  readonly getWave2StagingStore: () => DurableWave2StagingStore | null | undefined;
  readonly getUploadJobsStore: () => DurableUploadJobsStore | null | undefined;
  readonly getDriveTransferManager: () => DriveTransferManager | null | undefined;
  readonly getIntakeStore: () => DurableIntakeStore | null | undefined;
  readonly openComposer: (seed: ComposerSeed) => void | Promise<void>;
  readonly openWorkspaceUrl: (url: string) => void | Promise<void>;
  readonly openImportSheet: (request: ImportSheetRequest) => void | Promise<void>;
  /** Optional link scheme override for promoted `open_workspace_url` deep links. */
  readonly linkScheme?: string;
  /** Called after a Share Sheet Drive upload capture commits so `lastUsedFolderId` stays in sync. */
  readonly onDriveUploadFolderUsed?: (
    parentId: string | null,
    scope: ActiveShareHandoffScope,
  ) => void | Promise<void>;
  readonly onCaptureIngested?: (capture: ShareHandoffCapture) => void;
  readonly onError?: (error: unknown, entry: ShareHandoffCaptureEntry) => void;
}

export interface ShareHandoffIngestor {
  ingestPendingCaptures(): Promise<ShareHandoffIngestionResult>;
  scheduleIngest(): void;
}

function toFileUri(filePath: string): string {
  if (filePath.startsWith('file://')) {
    return filePath;
  }
  return `file://${filePath.startsWith('/') ? '' : '/'}${filePath}`;
}

function sanitizeFileLeaf(name: string): string {
  const cleaned = name.replace(/[\\/\r\n\0]/g, '_').trim();
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'attachment.bin';
}

function capturePendingChangeId(captureId: string): string {
  return `share_cap_${captureId}`;
}

function captureUploadJobId(captureId: string, index: number, total: number): string {
  return total === 1 ? `share_upl_${captureId}` : `share_upl_${captureId}_${index}`;
}

function isOutpostSchemeUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return OUTPOST_LINK_SCHEMES.some((scheme) => lower.startsWith(`${scheme}://`));
}

function stripFragment(rawPath: string): string {
  const hashIdx = rawPath.indexOf('#');
  return hashIdx >= 0 ? rawPath.slice(0, hashIdx) : rawPath;
}

function resolveOpenWorkspaceDeepLink(
  capture: Extract<ShareHandoffCapture, { readonly kind: 'open_workspace_url' }>,
  linkScheme?: string,
): string {
  const rawUrl = capture.payload.url.trim();
  if (isOutpostSchemeUrl(rawUrl)) {
    return rawUrl;
  }

  let parsedOrigin: string | null = null;
  let fallbackPath: string | null = null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      parsedOrigin = parsed.origin;
      fallbackPath = `${parsed.pathname}${parsed.search}`;
    }
  } catch {
    // Fall back to explicit path below if rawUrl isn't an absolute URL.
  }

  const explicitPath = capture.payload.path?.trim();
  const resolvedPath =
    explicitPath && explicitPath.startsWith('/')
      ? stripFragment(explicitPath)
      : fallbackPath && fallbackPath.startsWith('/')
        ? stripFragment(fallbackPath)
        : null;

  if (!resolvedPath) {
    return rawUrl;
  }

  return buildOutpostOpenUrl(resolvedPath, {
    instanceUrl: parsedOrigin ?? capture.instanceUrl,
    ...(linkScheme ? { scheme: linkScheme } : {}),
  });
}

/**
 * Foreground Share hand-off ingestor (#1241, ADR-0036):
 * - Runs ONLY when signed in AND App Lock is unlocked (captures remain durably on disk while locked).
 * - Immediately discards any capture stamped for a different `(instanceUrl, userId)`.
 * - Idempotently commits captures to `Pending Changes` / `upload_jobs` / Mail composer /
 *   promoted URL open / shared import sheets (`import-bus`).
 * - Deletes each hand-off capture JSON + staged files ONLY AFTER durable SQLite commit or hand-off.
 */
export function createShareHandoffIngestor(
  options: CreateShareHandoffIngestorOptions,
): ShareHandoffIngestor {
  let inFlight: Promise<ShareHandoffIngestionResult> | null = null;
  let rerunRequested = false;

  async function resolveUploadFilePath(file: ShareHandoffStagedFile): Promise<string> {
    const resolved = resolveStagedFileEntryPath(options.store.handoffRootDir, file);
    if (!resolved) {
      throw new Error(`Invalid staged share file path for "${file.fileName}".`);
    }
    if (!(await options.filesystem.exists(resolved))) {
      throw new Error(`Staged share file not found on disk: "${file.fileName}".`);
    }
    return resolved;
  }

  async function ingestSingleCapture(
    capture: ShareHandoffCapture,
    activeScope: { readonly instanceUrl: string; readonly userId: string },
  ): Promise<boolean> {
    const durableStore = options.getDurableStore();
    const queueEngine = options.getQueueEngine();
    const notesStaging = options.getNotesStagingStore();
    const wave2Staging = options.getWave2StagingStore();
    const uploadJobsStore = options.getUploadJobsStore();
    const driveTransferManager = options.getDriveTransferManager();
    const intakeStore = options.getIntakeStore();

    switch (capture.kind) {
      case 'scratchpad_append': {
        if (!durableStore || !queueEngine) {
          return false;
        }
        const rowId = capturePendingChangeId(capture.captureId);
        const existing = await durableStore.getPendingChangeById(rowId);
        if (!existing) {
          await enqueueScratchpadAppend(queueEngine, {
            id: rowId,
            idempotencyKey: capture.idempotencyKey,
            text: capture.payload.text,
            capturedAt: capture.createdAt,
            captureId: capture.captureId,
          });
        }
        return true;
      }

      case 'new_note': {
        if (!durableStore || !queueEngine || !notesStaging) {
          return false;
        }
        const rowId = capturePendingChangeId(capture.captureId);
        const existing = await durableStore.getPendingChangeById(rowId);
        if (!existing) {
          await enqueueNoteCreate(queueEngine, notesStaging, {
            id: rowId,
            localNoteId: `${LOCAL_NOTE_ID_PREFIX}share_${capture.captureId}`,
            idempotencyKey: capture.idempotencyKey,
            title: capture.payload.title ?? undefined,
            content: capture.payload.content,
            parentId: capture.payload.parentId ?? undefined,
          });
        }
        return true;
      }

      case 'quick_task': {
        if (!durableStore || !queueEngine || !wave2Staging) {
          return false;
        }
        const rowId = capturePendingChangeId(capture.captureId);
        const existing = await durableStore.getPendingChangeById(rowId);
        if (!existing) {
          await enqueueTaskCreate(queueEngine, wave2Staging, {
            id: rowId,
            localTaskId: `${LOCAL_TASK_ID_PREFIX}share_${capture.captureId}`,
            idempotencyKey: capture.idempotencyKey,
            task: {
              title: capture.payload.title,
              ...(capture.payload.description ? { description: capture.payload.description } : {}),
              ...(capture.payload.columnId ? { column_id: capture.payload.columnId } : {}),
            },
          });
        }
        return true;
      }

      case 'drive_upload': {
        if (!uploadJobsStore || !driveTransferManager) {
          return false;
        }
        if (capture.payload.nativeTransferIds && capture.payload.nativeTransferIds.length > 0) {
          await driveTransferManager.reconcileNativeTransfers();
        }
        const files = capture.payload.files;
        for (let i = 0; i < files.length; i += 1) {
          const file = files[i]!;
          const jobId = captureUploadJobId(capture.captureId, i, files.length);
          const existing = await uploadJobsStore.getUploadJob(jobId);
          if (existing) {
            continue;
          }
          const sourcePath = await resolveUploadFilePath(file);
          const measuredSize =
            typeof file.byteSize === 'number' && file.byteSize > 0
              ? file.byteSize
              : await options.filesystem.sizeBytes(sourcePath);
          await driveTransferManager.enqueueUpload({
            id: jobId,
            ...(files.length === 1 ? { idempotencyKey: capture.idempotencyKey } : {}),
            sourceUri: toFileUri(sourcePath),
            fileName: file.fileName,
            mimeType: file.mimeType ?? null,
            byteSize: measuredSize,
            parentId: capture.payload.parentId ?? null,
            // Unattended Share Sheet uploads default to `collision=keep_both` (Spec #1231).
            interactive: false,
          });
        }
        await options.onDriveUploadFolderUsed?.(capture.payload.parentId ?? null, activeScope);
        return true;
      }

      case 'mail_compose': {
        const files = capture.payload.files ?? [];
        const seedAttachments: ComposerSeedAttachment[] = [];
        if (files.length > 0) {
          const pendingUploadsDir =
            options.getPendingUploadsDir?.() ?? options.pendingUploadsDir ?? null;
          if (!pendingUploadsDir) {
            return false;
          }
          const mailDestDir = joinStoragePath(
            pendingUploadsDir,
            'share-mail',
            capture.captureId,
          );
          await options.filesystem.ensureDir(mailDestDir);
          for (let i = 0; i < files.length; i += 1) {
            const file = files[i]!;
            const sourcePath = await resolveUploadFilePath(file);
            const destPath = joinStoragePath(
              mailDestDir,
              `${i}_${sanitizeFileLeaf(file.fileName)}`,
            );
            if (!options.filesystem.copyFile) {
              throw new Error('Filesystem does not support copyFile for Mail share attachments.');
            }
            await options.filesystem.copyFile(sourcePath, destPath);
            const sizeBytes =
              typeof file.byteSize === 'number' && file.byteSize > 0
                ? file.byteSize
                : await options.filesystem.sizeBytes(destPath);
            seedAttachments.push({
              uri: toFileUri(destPath),
              filename: file.fileName,
              mimeType: file.mimeType ?? 'application/octet-stream',
              sizeBytes,
            });
          }
        }
        await options.openComposer({
          mode: 'new',
          source: 'share',
          ...(capture.payload.to && capture.payload.to.length > 0
            ? { to: capture.payload.to.map((email) => ({ email })) }
            : {}),
          ...(capture.payload.subject ? { subject: capture.payload.subject } : {}),
          ...(capture.payload.body !== undefined && capture.payload.body !== null
            ? { body: capture.payload.body }
            : {}),
          ...(seedAttachments.length > 0 ? { attachments: seedAttachments } : {}),
        });
        return true;
      }

      case 'open_workspace_url': {
        const canonicalDeepLink = resolveOpenWorkspaceDeepLink(capture, options.linkScheme);
        await options.openWorkspaceUrl(canonicalDeepLink);
        return true;
      }

      case 'webcal_subscribe': {
        await options.openImportSheet({
          kind: 'webcal',
          url: capture.payload.url,
          ...(capture.payload.initialName ? { initialName: capture.payload.initialName } : {}),
        });
        return true;
      }

      case 'import_ics':
      case 'import_vcf': {
        if (!intakeStore) {
          return false;
        }
        const sourcePath = await resolveUploadFilePath(capture.payload.file);
        const staged = await intakeStore.stageIncomingUri(toFileUri(sourcePath), {
          instanceUrl: activeScope.instanceUrl,
          userId: activeScope.userId,
        });
        await options.openImportSheet({
          kind: capture.kind === 'import_ics' ? 'ics' : 'vcf',
          originalName: capture.payload.file.fileName || staged.originalName,
          intakeId: staged.id,
          filePath: staged.filePath,
        });
        return true;
      }
    }
  }

  async function runSinglePass(): Promise<ShareHandoffIngestionResult> {
    if (options.isLocked()) {
      return {
        skippedReason: 'locked',
        ingested: 0,
        crossAccountDiscarded: 0,
        corruptDiscarded: 0,
        unsupportedSkipped: 0,
        failed: 0,
      };
    }

    const rawScope = options.getActiveScope();
    if (!rawScope?.instanceUrl?.trim() || !rawScope?.userId?.trim()) {
      return {
        skippedReason: 'signed_out',
        ingested: 0,
        crossAccountDiscarded: 0,
        corruptDiscarded: 0,
        unsupportedSkipped: 0,
        failed: 0,
      };
    }

    let activeScope: { readonly instanceUrl: string; readonly userId: string };
    try {
      activeScope = {
        instanceUrl: normalizeInstanceOrigin(rawScope.instanceUrl),
        userId: rawScope.userId.trim(),
      };
    } catch {
      return {
        skippedReason: 'signed_out',
        ingested: 0,
        crossAccountDiscarded: 0,
        corruptDiscarded: 0,
        unsupportedSkipped: 0,
        failed: 0,
      };
    }

    const entries = await options.store.listCaptureFiles();
    let ingested = 0;
    let crossAccountDiscarded = 0;
    let corruptDiscarded = 0;
    let unsupportedSkipped = 0;
    let failed = 0;

    for (const entry of entries) {
      // Re-check App Lock before each capture in case the device locked mid-pass.
      if (options.isLocked()) {
        break;
      }

      if (!entry.parsed.ok) {
        if (entry.parsed.reason === 'unsupported_version') {
          unsupportedSkipped += 1;
          continue;
        }
        await options.store.deleteCaptureEntry(entry).catch(() => undefined);
        corruptDiscarded += 1;
        continue;
      }

      const capture = entry.parsed.capture;
      const sameAccount =
        capture.instanceUrl === activeScope.instanceUrl &&
        capture.userId === activeScope.userId;

      if (!sameAccount) {
        await options.store.deleteCaptureEntry(entry).catch(() => undefined);
        crossAccountDiscarded += 1;
        continue;
      }

      try {
        const committed = await ingestSingleCapture(capture, activeScope);
        if (!committed) {
          // Runtime dependency not ready yet — keep capture safely on disk for next pass.
          continue;
        }
        // Delete hand-off capture JSON + staged files ONLY AFTER durable commit/hand-off!
        await options.store.deleteCaptureEntry(entry);
        ingested += 1;
        options.onCaptureIngested?.(capture);
      } catch (error) {
        failed += 1;
        options.onError?.(error, entry);
      }
    }

    return {
      ingested,
      crossAccountDiscarded,
      corruptDiscarded,
      unsupportedSkipped,
      failed,
    };
  }

  async function ingestPendingCaptures(): Promise<ShareHandoffIngestionResult> {
    if (inFlight) {
      rerunRequested = true;
      return inFlight;
    }

    const execute = (async () => {
      let lastResult = await runSinglePass();
      while (rerunRequested) {
        rerunRequested = false;
        const followUp = await runSinglePass();
        lastResult = {
          ...(followUp.skippedReason ? { skippedReason: followUp.skippedReason } : {}),
          ingested: lastResult.ingested + followUp.ingested,
          crossAccountDiscarded:
            lastResult.crossAccountDiscarded + followUp.crossAccountDiscarded,
          corruptDiscarded: lastResult.corruptDiscarded + followUp.corruptDiscarded,
          unsupportedSkipped: lastResult.unsupportedSkipped + followUp.unsupportedSkipped,
          failed: lastResult.failed + followUp.failed,
        };
      }
      return lastResult;
    })().finally(() => {
      inFlight = null;
    });

    inFlight = execute;
    return execute;
  }

  return {
    ingestPendingCaptures,
    scheduleIngest() {
      void ingestPendingCaptures().catch(() => undefined);
    },
  };
}
