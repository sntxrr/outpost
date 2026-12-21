import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import { Camera, FileUp, Image as ImageIcon } from 'lucide-react-native';
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import {
  DriveCollisionPromptSheet,
  DriveOfflineConfirmSheet,
  DriveTransfersIndicator,
  DriveTransfersSheet,
  type DriveOfflineConfirmRequest,
} from './DriveTransfersSheet';
import { registerDriveExtensions } from './drive-extensions';
import { NEEDS_CONNECTION } from './drive-logic';
import type { DriveTransferManager } from './drive-transfer-manager';

export interface PickedDriveUploadAsset {
  readonly uri: string;
  readonly name: string;
  readonly size?: number;
  readonly mimeType?: string | null;
}

export interface DriveUploadPickers {
  readonly captureCamera?: () => Promise<readonly PickedDriveUploadAsset[]>;
  readonly pickLibrary?: () => Promise<readonly PickedDriveUploadAsset[]>;
  readonly pickDocuments?: () => Promise<readonly PickedDriveUploadAsset[]>;
}

function assetNameFromUri(uri: string, fallback: string): string {
  const clean = uri.split('?')[0]?.split('#')[0] ?? '';
  const seg = clean.split('/').filter(Boolean).at(-1);
  return seg && seg.trim() ? decodeURIComponent(seg.trim()) : fallback;
}

async function defaultCaptureCamera(): Promise<readonly PickedDriveUploadAsset[]> {
  const perm = await ImagePicker.requestCameraPermissionsAsync();
  if (!perm.granted) {
    return [];
  }
  const result = await ImagePicker.launchCameraAsync({
    mediaTypes: ['images', 'videos'],
    quality: 1,
  });
  if (result.canceled || !result.assets?.length) {
    return [];
  }
  return result.assets.map((asset, index) => ({
    uri: asset.uri,
    name: asset.fileName?.trim() || assetNameFromUri(asset.uri, `Capture-${index + 1}.jpg`),
    ...(typeof asset.fileSize === 'number' && asset.fileSize > 0 ? { size: asset.fileSize } : {}),
    mimeType: asset.mimeType ?? null,
  }));
}

async function defaultPickLibrary(): Promise<readonly PickedDriveUploadAsset[]> {
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images', 'videos'],
    allowsMultipleSelection: true,
    quality: 1,
  });
  if (result.canceled || !result.assets?.length) {
    return [];
  }
  return result.assets.map((asset, index) => ({
    uri: asset.uri,
    name: asset.fileName?.trim() || assetNameFromUri(asset.uri, `Photo-${index + 1}.jpg`),
    ...(typeof asset.fileSize === 'number' && asset.fileSize > 0 ? { size: asset.fileSize } : {}),
    mimeType: asset.mimeType ?? null,
  }));
}

async function defaultPickDocuments(): Promise<readonly PickedDriveUploadAsset[]> {
  const result = await DocumentPicker.getDocumentAsync({
    multiple: true,
    copyToCacheDirectory: true,
  });
  if (result.canceled || !result.assets?.length) {
    return [];
  }
  return result.assets.map((asset, index) => ({
    uri: asset.uri,
    name: asset.name?.trim() || assetNameFromUri(asset.uri, `File-${index + 1}`),
    ...(typeof asset.size === 'number' && asset.size > 0 ? { size: asset.size } : {}),
    mimeType: asset.mimeType ?? null,
  }));
}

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
  const [transfersOpen, setTransfersOpen] = useState(false);
  const [confirmRequest, setConfirmRequest] = useState<DriveOfflineConfirmRequest | null>(null);
  const [dismissedCollisionId, setDismissedCollisionId] = useState<string | null>(null);
  const confirmResolverRef = useRef<((accepted: boolean) => void) | null>(null);
  const showHiddenRef = useRef(showHidden);
  const pickersRef = useRef(pickers);
  const onErrorRef = useRef(onError);

  useEffect(() => {
    showHiddenRef.current = showHidden;
    pickersRef.current = pickers;
    onErrorRef.current = onError;
  }, [onError, pickers, showHidden]);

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
    ) => {
      try {
        const assets = await runPicker();
        for (const asset of assets) {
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
      newMenuEntries: ({ folderId, isOffline }) => [
        {
          key: 'camera',
          label: 'Take photo or video',
          icon: (color) => <Camera size={18} color={color} />,
          disabled: isOffline,
          hint: isOffline ? NEEDS_CONNECTION : undefined,
          onPress: () => {
            void enqueuePicked(
              pickersRef.current?.captureCamera ?? defaultCaptureCamera,
              folderId,
            );
          },
        },
        {
          key: 'photo-library',
          label: 'Photo library',
          icon: (color) => <ImageIcon size={18} color={color} />,
          disabled: isOffline,
          hint: isOffline ? NEEDS_CONNECTION : undefined,
          onPress: () => {
            void enqueuePicked(
              pickersRef.current?.pickLibrary ?? defaultPickLibrary,
              folderId,
            );
          },
        },
        {
          key: 'browse-files',
          label: 'Browse files',
          icon: (color) => <FileUp size={18} color={color} />,
          disabled: isOffline,
          hint: isOffline ? NEEDS_CONNECTION : undefined,
          onPress: () => {
            void enqueuePicked(
              pickersRef.current?.pickDocuments ?? defaultPickDocuments,
              folderId,
            );
          },
        },
      ],
      confirmAvailableOffline: async ({ item }) => {
        if (item.kind !== 'folder') {
          return true;
        }
        const check = await manager.checkFolderOfflineSummary(item.id, {
          showHidden: showHiddenRef.current,
        });
        if (check.kind === 'summary' && !check.requiresConfirmation) {
          return true;
        }
        return new Promise<boolean>((resolve) => {
          confirmResolverRef.current?.(false);
          confirmResolverRef.current = resolve;
          setConfirmRequest({ folderName: item.name, check });
        });
      },
      onAvailableOfflineMarked: ({ item }) => {
        void manager
          .markAvailableOffline(item, { showHidden: showHiddenRef.current })
          .catch((error) => onErrorRef.current?.(error, 'Could not download for offline use.'));
      },
      onAvailableOfflineUnmarked: ({ itemId, orphanedLocalRelPaths }) => {
        void manager
          .cleanupUnmarkedOfflineItem(itemId, orphanedLocalRelPaths)
          .catch(() => undefined);
      },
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
