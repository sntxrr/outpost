import { Camera, FileUp, Image as ImageIcon } from 'lucide-react-native';
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { enqueueDriveFileCreate } from '@/queue';
import { createExpoBinaryFileStore, createExpoStorageFilesystem } from '@/storage';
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
          if (isOfflineNow && queueEngine && durableStore && pendingUploadsDir) {
            const binaryFiles = createExpoBinaryFileStore();
            const filesystem = createExpoStorageFilesystem();
            const bytes = await binaryFiles.readBytes(asset.uri);
            if (bytes) {
              await enqueueDriveFileCreate(
                queueEngine,
                durableStore,
                {
                  name: asset.name,
                  parentId: folderId,
                  mimeType: asset.mimeType ?? null,
                  bytes,
                  binaryFiles,
                  filesystem,
                  pendingUploadsDir,
                },
                driveStagingStore,
              );
              showToast({ message: `Queued “${asset.name}” · Offline` });
              continue;
            }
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
