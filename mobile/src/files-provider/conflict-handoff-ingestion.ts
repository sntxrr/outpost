import { sha256Hex, sha256HexBytes } from '../core/sha256';
import {
  DRIVE_PENDING_ACTIONS,
  DRIVE_QUEUE_ERROR_CODES,
  driveItemQueueKey,
  formatDriveAttributionLabel,
  type DriveFileCreatePayload,
  type DriveFileEditPayload,
  type DriveFolderCreatePayload,
  type DriveItemMovePayload,
  type DriveItemRenamePayload,
  type DriveItemTrashPayload,
  type DrivePendingAction,
} from '../queue/drive-replay-rules';
import type { PendingChangesEngine } from '../queue/engine';
import type { DurableStore } from '../storage/durable-db';
import type {
  DriveConflictKind,
  DurableDriveStagingStore,
} from '../storage/durable-drive-staging';
import { joinStoragePath, normalizeInstanceOrigin } from '../storage/paths';
import type { BinaryFileStore, StorageFilesystem } from '../storage/types';
import type {
  FilesProviderConflictEnvelope,
  FilesProviderMutationKind,
} from './conflict-handoff-schema';
import type { FilesProviderConflictHandoffStore } from './conflict-handoff-storage';

export interface ActiveFilesProviderAccount {
  readonly instanceUrl: string;
  readonly userId: string;
}

export interface FilesProviderConflictIngestionResult {
  readonly ingested: number;
  readonly deduplicated: number;
  readonly mismatchedDiscarded: number;
  readonly invalidDiscarded: number;
  readonly deferredNewerSchema: number;
  readonly failed: number;
}

export interface CreateFilesProviderConflictIngestorOptions {
  readonly store: FilesProviderConflictHandoffStore;
  readonly durableStore: DurableStore;
  readonly driveStagingStore: DurableDriveStagingStore;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly binaryFiles?: BinaryFileStore;
  readonly filesystem?: StorageFilesystem;
  /** App-private backup-excluded `pendingUploadsDir` for durable staged conflict copies. */
  readonly pendingUploadsDir?: string;
}

export interface FilesProviderConflictIngestor {
  ingestForAccount(
    account: ActiveFilesProviderAccount,
  ): Promise<FilesProviderConflictIngestionResult>;
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[/\\:*?"<>|\x00-\x1f]/g, '_')
    .replace(/^\.+/, '');
  return cleaned.slice(0, 120) || 'file';
}

function mapMutationKindToAction(kind: FilesProviderMutationKind): DrivePendingAction {
  switch (kind) {
    case 'file_create':
      return DRIVE_PENDING_ACTIONS.FILE_CREATE;
    case 'file_edit':
      return DRIVE_PENDING_ACTIONS.FILE_EDIT;
    case 'folder_create':
      return DRIVE_PENDING_ACTIONS.FOLDER_CREATE;
    case 'item_rename':
      return DRIVE_PENDING_ACTIONS.ITEM_RENAME;
    case 'item_move':
      return DRIVE_PENDING_ACTIONS.ITEM_MOVE;
    case 'item_trash':
      return DRIVE_PENDING_ACTIONS.ITEM_TRASH;
  }
}

function mapConflictKindToErrorCode(kind: DriveConflictKind): string {
  switch (kind) {
    case 'version_conflict':
      return DRIVE_QUEUE_ERROR_CODES.VERSION_CONFLICT;
    case 'edit_vs_remote_delete':
      return DRIVE_QUEUE_ERROR_CODES.EDIT_VS_REMOTE_DELETE;
    case 'name_collision':
      return DRIVE_QUEUE_ERROR_CODES.NAME_COLLISION;
    case 'move_conflict':
      return DRIVE_QUEUE_ERROR_CODES.MOVE_CONFLICT;
    case 'trash_conflict':
      return DRIVE_QUEUE_ERROR_CODES.TRASH_CONFLICT;
  }
}

function buildPendingPayloadForEnvelope(
  env: FilesProviderConflictEnvelope,
  stagedLocalRelPath: string | null,
  localSha256: string,
  localByteSize: number,
): unknown {
  switch (env.mutationKind) {
    case 'file_create': {
      const payload: DriveFileCreatePayload = {
        localItemId: env.itemId,
        name: env.itemName,
        parentId: env.parentId ?? null,
        mimeType: env.mimeType ?? null,
        byteSize: localByteSize,
        contentSha256: localSha256,
        localRelPath: stagedLocalRelPath,
        inlineTextContent: stagedLocalRelPath ? null : (env.localVersion.contentText ?? null),
        localModifiedAt: env.localVersion.modifiedAt,
        localDeviceName: env.localVersion.deviceName ?? null,
        collisionPolicy: 'create_only',
      };
      return payload;
    }
    case 'file_edit': {
      const payload: DriveFileEditPayload = {
        itemId: env.itemId,
        name: env.itemName,
        parentId: env.parentId ?? null,
        mimeType: env.mimeType ?? null,
        byteSize: localByteSize,
        contentSha256: localSha256,
        localRelPath: stagedLocalRelPath,
        inlineTextContent: stagedLocalRelPath ? null : (env.localVersion.contentText ?? null),
        baseWriteEtag: env.localVersion.baseWriteEtag ?? null,
        localModifiedAt: env.localVersion.modifiedAt,
        localDeviceName: env.localVersion.deviceName ?? null,
      };
      return payload;
    }
    case 'folder_create': {
      const payload: DriveFolderCreatePayload = {
        localFolderId: env.itemId,
        name: env.itemName,
        parentId: env.parentId ?? null,
        localModifiedAt: env.localVersion.modifiedAt,
        localDeviceName: env.localVersion.deviceName ?? null,
      };
      return payload;
    }
    case 'item_rename': {
      const payload: DriveItemRenamePayload = {
        itemId: env.itemId,
        kind: env.itemKind,
        name: env.itemName,
        previousName: env.previousName ?? env.itemName,
        parentId: env.parentId ?? null,
        expectedWriteEtag: env.localVersion.baseWriteEtag ?? null,
        localModifiedAt: env.localVersion.modifiedAt,
        localDeviceName: env.localVersion.deviceName ?? null,
      };
      return payload;
    }
    case 'item_move': {
      const payload: DriveItemMovePayload = {
        itemId: env.itemId,
        kind: env.itemKind,
        name: env.itemName,
        sourceParentId: env.parentId ?? null,
        destinationId: env.destinationId ?? null,
        expectedWriteEtag: env.localVersion.baseWriteEtag ?? null,
        localModifiedAt: env.localVersion.modifiedAt,
        localDeviceName: env.localVersion.deviceName ?? null,
      };
      return payload;
    }
    case 'item_trash': {
      const payload: DriveItemTrashPayload = {
        itemId: env.itemId,
        name: env.itemName,
        kind: env.itemKind,
        confirmedActiveShareCount: 0,
        expectedWriteEtag: env.localVersion.baseWriteEtag ?? null,
        localModifiedAt: env.localVersion.modifiedAt,
        localDeviceName: env.localVersion.deviceName ?? null,
      };
      return payload;
    }
  }
}

function buildDisplayLabel(env: FilesProviderConflictEnvelope): string {
  switch (env.mutationKind) {
    case 'file_create':
      return `Upload “${env.itemName}”`;
    case 'file_edit':
      return `Save “${env.itemName}”`;
    case 'folder_create':
      return `Create folder “${env.itemName}”`;
    case 'item_rename':
      return `Rename “${env.previousName ?? env.itemName}” to “${env.itemName}”`;
    case 'item_move':
      return `Move “${env.itemName}”`;
    case 'item_trash':
      return `Move “${env.itemName}” to Trash`;
  }
}

function buildConflictErrorMessage(env: FilesProviderConflictEnvelope): string {
  if (env.conflictKind === 'edit_vs_remote_delete') {
    return `“${env.itemName}” was deleted on the server while edited in the Files app.`;
  }
  const attribution = env.serverVersion
    ? formatDriveAttributionLabel(
        env.serverVersion.lastModifiedDeviceName,
        env.serverVersion.lastModifiedSource,
      )
    : null;
  if (env.conflictKind === 'name_collision') {
    return `Another item named “${env.itemName}” already exists on the server.`;
  }
  if (env.conflictKind === 'trash_conflict') {
    return attribution
      ? `“${env.itemName}” was updated on ${attribution} while deleted offline in the Files app.`
      : `“${env.itemName}” was updated on the server while deleted offline in the Files app.`;
  }
  return attribution
    ? `“${env.itemName}” was modified on ${attribution}.`
    : `“${env.itemName}” changed on another device.`;
}

/**
 * Ingests conflict envelopes staged by iOS `OutpostFileProvider` (#1289) and
 * Android `OutpostDocumentsProvider` (#1290) into the app's durable `Pending Changes`
 * and `drive_conflicts` tables so they surface first-class in `SyncIssuesSheet`.
 */
export function createFilesProviderConflictIngestor(
  options: CreateFilesProviderConflictIngestorOptions,
): FilesProviderConflictIngestor {
  const {
    store,
    durableStore,
    driveStagingStore,
    queueEngine,
    binaryFiles,
    filesystem,
    pendingUploadsDir,
  } = options;

  let inFlightChain: Promise<void> = Promise.resolve();
  const processedConflictIdsByAccount = new Map<string, Set<string>>();

  async function runIngestForAccount(
    account: ActiveFilesProviderAccount,
  ): Promise<FilesProviderConflictIngestionResult> {
    const expectedOrigin = normalizeInstanceOrigin(account.instanceUrl);
    const expectedUserId = account.userId.trim();
    const accountKey = `${expectedOrigin}|${expectedUserId}`;
    let processedConflictIds = processedConflictIdsByAccount.get(accountKey);
    if (!processedConflictIds) {
      processedConflictIds = new Set<string>();
      processedConflictIdsByAccount.set(accountKey, processedConflictIds);
    }
    const entries = await store.listConflictFiles();

    let ingested = 0;
    let deduplicated = 0;
    let mismatchedDiscarded = 0;
    let invalidDiscarded = 0;
    let deferredNewerSchema = 0;
    let failed = 0;

    for (const entry of entries) {
      if (!entry.parsed.ok) {
        // Leave newer schemaVersion entries untouched on disk so an app update can
        // ingest them; quarantine malformed/corrupt entries instead of dropping them.
        if (entry.parsed.unsupportedNewerSchemaVersion) {
          deferredNewerSchema += 1;
          continue;
        }
        await store
          .quarantineConflictEntry(entry, entry.parsed.reason)
          .catch(() => undefined);
        invalidDiscarded += 1;
        continue;
      }

      const env = entry.parsed.envelope;
      if (env.instanceUrl !== expectedOrigin || env.userId !== expectedUserId) {
        await store.deleteConflictEntry(entry).catch(() => undefined);
        mismatchedDiscarded += 1;
        continue;
      }

      try {
        const pendingChangeId = `chg_fp_${env.conflictId}`;
        const existingConflict = await driveStagingStore.getConflictByConflictId(env.conflictId);
        const existingPending = await durableStore.getPendingChangeById(pendingChangeId);
        if ((existingConflict && existingPending) || processedConflictIds.has(env.conflictId)) {
          await store.deleteConflictEntry(entry);
          deduplicated += 1;
          continue;
        }

        let stagedLocalRelPath: string | null = null;
        let stagedServerRelPath: string | null = null;
        let localBytes: Uint8Array | null = null;
        let serverBytes: Uint8Array | null = null;

        if (env.localVersion.relativePath) {
          localBytes = await store.readStagedBytes(env.localVersion.relativePath);
          if (!localBytes) {
            // Never stage an empty conflict or delete the hand-off entry when the
            // user's staged bytes cannot be read.
            failed += 1;
            continue;
          }
          const actualLocalSha = sha256HexBytes(localBytes);
          if (
            env.localVersion.contentSha256 &&
            actualLocalSha !== env.localVersion.contentSha256.toLowerCase()
          ) {
            failed += 1;
            continue;
          }
          if (binaryFiles && pendingUploadsDir) {
            const rel = `drive-conflicts/${env.conflictId}/local-${sanitizeSegment(env.itemName)}`;
            if (filesystem) {
              await filesystem.ensureDir(
                joinStoragePath(pendingUploadsDir, 'drive-conflicts', env.conflictId),
              );
            }
            await binaryFiles.writeBytes(joinStoragePath(pendingUploadsDir, rel), localBytes);
            stagedLocalRelPath = rel;
          }
        }

        if (env.serverVersion?.relativePath) {
          serverBytes = await store.readStagedBytes(env.serverVersion.relativePath);
          if (serverBytes && binaryFiles && pendingUploadsDir) {
            const rel = `drive-conflicts/${env.conflictId}/server-${sanitizeSegment(env.itemName)}`;
            if (filesystem) {
              await filesystem.ensureDir(
                joinStoragePath(pendingUploadsDir, 'drive-conflicts', env.conflictId),
              );
            }
            await binaryFiles.writeBytes(joinStoragePath(pendingUploadsDir, rel), serverBytes);
            stagedServerRelPath = rel;
          }
        }

        const localByteSize =
          env.localVersion.byteSize ??
          localBytes?.byteLength ??
          (typeof env.localVersion.contentText === 'string'
            ? new TextEncoder().encode(env.localVersion.contentText).byteLength
            : 0);
        const localSha256 =
          env.localVersion.contentSha256 ??
          (localBytes
            ? sha256HexBytes(localBytes)
            : typeof env.localVersion.contentText === 'string'
              ? sha256Hex(env.localVersion.contentText)
              : '');

        const action = mapMutationKindToAction(env.mutationKind);
        const payload = buildPendingPayloadForEnvelope(
          env,
          stagedLocalRelPath,
          localSha256,
          localByteSize,
        );

        // Commit both pending_changes and drive_conflicts inside a single SQLite
        // transaction (also repairing any half-written record left by an earlier crash).
        await driveStagingStore.saveIngestedConflictAtomically({
          pendingChange: {
            id: pendingChangeId,
            itemKey: driveItemQueueKey(env.itemId),
            entityType: 'drive',
            entityId: env.itemId,
            action,
            payload,
            idempotencyKey: env.idempotencyKey,
            ifMatch: env.localVersion.baseWriteEtag ?? null,
            status: 'conflict',
            displayLabel: buildDisplayLabel(env),
            createdAt: env.createdAt,
            lastError: buildConflictErrorMessage(env),
            lastErrorCode: mapConflictKindToErrorCode(env.conflictKind),
          },
          conflict: {
            pendingChangeId,
            conflictId: env.conflictId,
            source: env.source,
            conflictKind: env.conflictKind,
            itemId: env.itemId,
            itemKind: env.itemKind,
            itemName: env.itemName,
            itemPath: env.itemPath ?? null,
            parentId: env.parentId ?? null,
            mimeType: env.mimeType ?? null,
            localRelPath: stagedLocalRelPath,
            localContentText: env.localVersion.contentText ?? null,
            localContentSha256: localSha256 || null,
            localByteSize,
            localModifiedAt: env.localVersion.modifiedAt,
            localDeviceName: env.localVersion.deviceName ?? null,
            serverRelPath: stagedServerRelPath,
            serverContentText: env.serverVersion?.contentText ?? null,
            serverContentSha256: env.serverVersion?.contentSha256 ?? null,
            serverByteSize:
              env.serverVersion?.byteSize ?? serverBytes?.byteLength ?? null,
            serverWriteEtag: env.serverVersion?.writeEtag ?? null,
            serverModifiedAt: env.serverVersion?.modifiedAt ?? null,
            serverModifiedDeviceName: env.serverVersion?.lastModifiedDeviceName ?? null,
            serverModifiedSource: env.serverVersion?.lastModifiedSource ?? null,
          },
        });

        // Mark processed in-memory right after SQLite commit so even if the file
        // delete fails, a subsequent run won't resurrect a resolved conflict.
        processedConflictIds.add(env.conflictId);
        // Delete from shared hand-off container ONLY AFTER durable SQLite commit succeeds.
        await store.deleteConflictEntry(entry);
        ingested += 1;
      } catch {
        failed += 1;
      }
    }

    if (ingested > 0 && queueEngine) {
      await queueEngine.refreshSnapshot().catch(() => undefined);
    }

    return {
      ingested,
      deduplicated,
      mismatchedDiscarded,
      invalidDiscarded,
      deferredNewerSchema,
      failed,
    };
  }

  return {
    ingestForAccount(account) {
      const run = inFlightChain.then(() => runIngestForAccount(account));
      inFlightChain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}
