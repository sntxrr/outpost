import { File, FileMode } from 'expo-file-system';
import { Camera, FileUp, Image as ImageIcon } from 'lucide-react-native';
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { createSha256Hasher, sha256HexBytes } from '@/core/sha256';
import { enqueueDriveFileCreate, newLocalDriveFileId } from '@/queue';
import {
  createExpoBinaryFileStore,
  createExpoStorageFilesystem,
  joinStoragePath,
  type StorageFilesystem,
} from '@/storage';
import { showToast } from '@/surfaces';

import {
  DriveCollisionPromptSheet,
  DriveOfflineConfirmSheet,
  DriveTransfersIndicator,
  DriveTransfersSheet,
  type DriveOfflineConfirmRequest,
} from './DriveTransfersSheet';
import {
  defaultCaptureCamera,
  defaultPickDocuments,
  defaultPickLibrary,
  type DriveUploadPickers,
  type PickedDriveUploadAsset,
} from './device-upload-pickers';
import { registerDriveExtensions } from './drive-extensions';
import { availableOfflineHandlers } from './drive-offline-handlers';
import { NEEDS_CONNECTION } from './drive-logic';
import type { DriveTransferManager } from './drive-transfer-manager';

export type { DriveUploadPickers, PickedDriveUploadAsset } from './device-upload-pickers';
export { registerBackgroundAvailableOffline } from './drive-offline-handlers';

export interface DriveTransfersHostProps {
  readonly manager: DriveTransferManager;
  readonly showHidden: boolean;
  readonly pickers?: DriveUploadPickers;
  readonly onError?: (error: unknown, fallback: string) => void;
}

/**
 * Registers Drive's T22 extensions (`+ New` upload entries, inline `TransfersIndicator`,
 * `1 GiB` folder summary confirmation, and `Available Offline` mark/unmark hooks) and
 * renders the unified Transfers sheet, offline confirmation sheet, and collision sheet.
 */
const HASH_CHUNK_BYTES = 1024 * 1024;

function sanitizeOfflineFileSegment(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[/\\:*?"<>|\x00-\x1f]/g, '_')
    .replace(/^\.+/, '');
  return cleaned.slice(0, 120) || 'file';
}

async function stageAssetNativelyAndHash(
  sourceUri: string,
  destPath: string,
  filesystem: StorageFilesystem,
): Promise<{ readonly byteSize: number; readonly contentSha256: string } | null> {
  if (!filesystem.copyFile) {
    return null;
  }
  await filesystem.copyFile(sourceUri, destPath);
  try {
    const fileUri = destPath.startsWith('/') ? `file://${destPath}` : destPath;
    const file = new File(fileUri);
    const handle = file.open(FileMode.ReadOnly);
    try {
      const hasher = createSha256Hasher();
      let total = 0;
      const totalSize = typeof handle.size === 'number' ? handle.size : null;
      while (totalSize === null || total < totalSize) {
        const remaining = totalSize === null ? HASH_CHUNK_BYTES : Math.min(HASH_CHUNK_BYTES, totalSize - total);
        if (remaining <= 0) {
          break;
        }
        const chunk = await handle.readBytes(remaining);
        if (!chunk || chunk.byteLength === 0) {
          break;
        }
        hasher.update(chunk);
        total += chunk.byteLength;
      }
      return { byteSize: total, contentSha256: hasher.digestHex() };
    } finally {
      handle.close();
    }
  } catch {
    const fallbackBytes = await createExpoBinaryFileStore().readBytes(destPath);
    if (!fallbackBytes) {
      await filesystem.remove(destPath).catch(() => undefined);
      return null;
    }
    return {
      byteSize: fallbackBytes.byteLength,
      contentSha256: sha256HexBytes(fallbackBytes),
    };
  }
}

export function DriveTransfersHost({
  manager,
  showHidden,
  pickers,
  onError,
}: DriveTransfersHostProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const coreRuntimeRef = useRef(coreRuntime);
  const mobileRuntimeRef = useRef(mobileRuntime);
  const [transfersOpen, setTransfersOpen] = useState(false);
  const [confirmRequest, setConfirmRequest] = useState<DriveOfflineConfirmRequest | null>(null);
  const [dismissedCollisionId, setDismissedCollisionId] = useState<string | null>(null);
  const confirmResolverRef = useRef<((accepted: boolean) => void) | null>(null);
  const showHiddenRef = useRef(showHidden);
  const pickersRef = useRef(pickers);
  const onErrorRef = useRef(onError);

  useEffect(() => {
    coreRuntimeRef.current = coreRuntime;
    mobileRuntimeRef.current = mobileRuntime;
    showHiddenRef.current = showHidden;
    pickersRef.current = pickers;
    onErrorRef.current = onError;
  }, [coreRuntime, mobileRuntime, onError, pickers, showHidden]);

  const snapshot = useSyncExternalStore(
    (listener) => manager.subscribe(listener),
    () => manager.getSnapshot(),
    () => manager.getSnapshot(),
  );

  // Surface the first interactive 409 upload collision automatically so the user can pick Keep both / Replace.
  const activeCollision =
    snapshot.uploads.find(
      (job) =>
        job.status === 'collision' &&
        job.interactive &&
        job.id !== dismissedCollisionId,
    ) ?? null;

  useEffect(() => {
    void manager.reconcileNativeTransfers().catch(() => undefined);

    const enqueuePicked = async (
      runPicker: () => Promise<readonly PickedDriveUploadAsset[]>,
      folderId: string | null,
      isOfflineNow: boolean,
    ) => {
      try {
        const assets = await runPicker();
        if (assets.length > 0) {
          const authState = coreRuntimeRef.current?.authSession.state;
          const publisher = mobileRuntimeRef.current?.driveFolderSnapshotPublisher;
          const userId =
            mobileRuntimeRef.current?.storage?.layout.scope.userId ??
            (authState?.status === 'signed_in' ? authState.userId : null);
          if (publisher && authState?.status === 'signed_in' && userId) {
            void publisher
              .recordLastUsedFolderId({ instanceUrl: authState.instanceUrl, userId }, folderId)
              .catch(() => undefined);
          }
        }
        const queueEngine = mobileRuntimeRef.current?.queueEngine ?? null;
        const durableStore = mobileRuntimeRef.current?.storage?.durable ?? null;
        const pendingUploadsDir =
          mobileRuntimeRef.current?.storage?.layout.pendingUploadsDir ?? undefined;
        const driveStagingStore = mobileRuntimeRef.current?.driveStagingStore ?? undefined;

        for (const asset of assets) {
          if (isOfflineNow) {
            if (!queueEngine || !durableStore || !pendingUploadsDir) {
              onErrorRef.current?.(
                new Error(`${NEEDS_CONNECTION}. Try again when you’re back online.`),
                'Could not queue offline upload.',
              );
              continue;
            }
            const binaryFiles = createExpoBinaryFileStore();
            const filesystem = createExpoStorageFilesystem();
            const localItemId = newLocalDriveFileId();
            const rel = `drive-pending/${localItemId}/${sanitizeOfflineFileSegment(asset.name)}`;
            const dir = joinStoragePath(pendingUploadsDir, 'drive-pending', localItemId);
            const destPath = joinStoragePath(pendingUploadsDir, rel);
            await filesystem.ensureDir(dir);

            let staged = await stageAssetNativelyAndHash(asset.uri, destPath, filesystem).catch(
              () => null,
            );
            if (!staged) {
              const bytes = await binaryFiles.readBytes(asset.uri);
              if (!bytes) {
                await filesystem.remove(dir).catch(() => undefined);
                onErrorRef.current?.(
                  new Error(`Could not read “${asset.name}” for offline upload.`),
                  'Could not queue offline upload.',
                );
                continue;
              }
              await binaryFiles.writeBytes(destPath, bytes);
              staged = {
                byteSize: bytes.byteLength,
                contentSha256: sha256HexBytes(bytes),
              };
            }

            await enqueueDriveFileCreate(
              queueEngine,
              durableStore,
              {
                localItemId,
                name: asset.name,
                parentId: folderId,
                mimeType: asset.mimeType ?? null,
                localRelPath: rel,
                byteSize: staged.byteSize,
                contentSha256: staged.contentSha256,
              },
              driveStagingStore,
            );
            showToast({ message: `Queued “${asset.name}” · Offline` });
            continue;
          }
          await manager.enqueueUpload({
            sourceUri: asset.uri,
            fileName: asset.name,
            byteSize: asset.size,
            mimeType: asset.mimeType ?? null,
            parentId: folderId,
            interactive: true,
          });
        }
      } catch (error) {
        onErrorRef.current?.(error, 'Could not start upload.');
      }
    };

    const Indicator: React.ComponentType<{ readonly folderId: string | null }> = () => (
      <DriveTransfersIndicator manager={manager} onPress={() => setTransfersOpen(true)} />
    );

    const unregister = registerDriveExtensions({
      TransfersIndicator: Indicator,
      newMenuEntries: ({ folderId, isOffline }) => {
        const canQueueOfflineUpload = Boolean(
          mobileRuntimeRef.current?.queueEngine &&
            mobileRuntimeRef.current?.storage?.durable &&
            mobileRuntimeRef.current?.storage?.layout.pendingUploadsDir,
        );
        const disabledOffline = isOffline && !canQueueOfflineUpload;
        const offlineHint = disabledOffline ? NEEDS_CONNECTION : undefined;
        return [
          {
            key: 'camera',
            label: 'Take photo or video',
            icon: (color) => <Camera size={18} color={color} />,
            disabled: disabledOffline,
            hint: offlineHint,
            onPress: () => {
              void enqueuePicked(
                pickersRef.current?.captureCamera ?? defaultCaptureCamera,
                folderId,
                isOffline,
              );
            },
          },
          {
            key: 'photo-library',
            label: 'Photo library',
            icon: (color) => <ImageIcon size={18} color={color} />,
            disabled: disabledOffline,
            hint: offlineHint,
            onPress: () => {
              void enqueuePicked(
                pickersRef.current?.pickLibrary ?? defaultPickLibrary,
                folderId,
                isOffline,
              );
            },
          },
          {
            key: 'browse-files',
            label: 'Browse files',
            icon: (color) => <FileUp size={18} color={color} />,
            disabled: disabledOffline,
            hint: offlineHint,
            onPress: () => {
              void enqueuePicked(
                pickersRef.current?.pickDocuments ?? defaultPickDocuments,
                folderId,
                isOffline,
              );
            },
          },
        ];
      },
      ...availableOfflineHandlers(manager, {
        getShowHidden: () => showHiddenRef.current,
        confirmFolder: (request) =>
          new Promise<boolean>((resolve) => {
            confirmResolverRef.current?.(false);
            confirmResolverRef.current = resolve;
            setConfirmRequest(request);
          }),
        onError: (error, fallback) => onErrorRef.current?.(error, fallback),
      }),
    });

    return () => {
      confirmResolverRef.current?.(false);
      confirmResolverRef.current = null;
      unregister();
    };
  }, [manager]);

  const settleConfirm = (accepted: boolean) => {
    const resolve = confirmResolverRef.current;
    confirmResolverRef.current = null;
    setConfirmRequest(null);
    resolve?.(accepted);
  };

  return (
    <>
      <DriveTransfersSheet
        visible={transfersOpen}
        manager={manager}
        onDismiss={() => setTransfersOpen(false)}
      />
      <DriveOfflineConfirmSheet
        request={confirmRequest}
        onConfirm={() => settleConfirm(true)}
        onCancel={() => settleConfirm(false)}
      />
      <DriveCollisionPromptSheet
        job={activeCollision}
        onKeepBoth={() => {
          if (activeCollision) {
            setDismissedCollisionId(null);
            void manager.resolveUploadCollision(activeCollision.id, 'keep_both');
          }
        }}
        onReplace={() => {
          if (activeCollision) {
            setDismissedCollisionId(null);
            void manager.resolveUploadCollision(activeCollision.id, 'replace');
          }
        }}
        onDismiss={() => {
          // Swiping away hides the sheet without destroying the upload; user can resolve it in Transfers.
          if (activeCollision) {
            setDismissedCollisionId(activeCollision.id);
          }
        }}
        onCancel={() => {
          if (activeCollision) {
            setDismissedCollisionId(activeCollision.id);
            void manager.cancelUpload(activeCollision.id);
          }
        }}
      />
    </>
  );
}
