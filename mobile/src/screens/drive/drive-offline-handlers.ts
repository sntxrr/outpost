import { Alert } from 'react-native';

import { resetMonotonicProgress } from '@/surfaces';

import { registerDriveExtensions, type DriveAvailableOfflineEvent, type DriveExtensions } from './drive-extensions';
import { formatDriveSize, pluralize } from './drive-logic';
import type { DriveTransferManager, FolderOfflineSummaryCheck } from './drive-transfer-manager';

/** Shared monotonic progress key for Drive's inline `DriveTransfersIndicator` bar. */
export const DRIVE_TRANSFERS_INDICATOR_PROGRESS_KEY = 'drive-transfers-indicator';

/** Monotonic progress key for one Drive offline download job. */
export function driveDownloadProgressKey(jobId: string): string {
  return `drive-download:${jobId}`;
}

/** Monotonic progress key for one Drive upload job. */
export function driveUploadProgressKey(jobId: string): string {
  return `drive-upload:${jobId}`;
}

/** Monotonic progress key scoped to an Available Offline mark (file or folder). */
export function driveOfflineMarkProgressKey(itemId: string): string {
  return `drive-offline-mark:${itemId}`;
}

/**
 * Resets cached monotonic high-water progress for an Available Offline item or folder
 * and any associated download jobs, so re-marking or retrying starts cleanly from 0%.
 */
export function resetDriveOfflineItemProgress(
  manager: DriveTransferManager,
  itemId: string,
): void {
  resetMonotonicProgress(driveOfflineMarkProgressKey(itemId));
  const snapshot = manager.getSnapshot();
  for (const job of snapshot.downloads) {
    if (job.markItemId === itemId || job.itemId === itemId) {
      resetMonotonicProgress(driveDownloadProgressKey(job.id));
    }
  }
  resetMonotonicProgress(DRIVE_TRANSFERS_INDICATOR_PROGRESS_KEY);
}

/**
 * Available Offline download and cleanup handlers. Kept free of Drive's screen UI so the
 * app root can register them at startup without loading the Drive tab.
 */

export interface DriveOfflineConfirmRequest {
  readonly folderName: string;
  readonly check: FolderOfflineSummaryCheck;
}

/** Title, body and confirm label for the large-folder Available Offline prompt. */
export function describeOfflineConfirmRequest(request: DriveOfflineConfirmRequest): {
  readonly title: string;
  readonly body: string;
  readonly confirmLabel: string;
} {
  if (request.check.kind === 'summary') {
    const { summary } = request.check;
    return {
      title: `Download “${request.folderName}” offline?`,
      body: `This folder contains ${pluralize(summary.file_count, 'file', 'files')}${
        summary.folder_count > 0 ? ` in ${pluralize(summary.folder_count, 'folder', 'folders')}` : ''
      } totaling ${formatDriveSize(summary.total_bytes)}. Downloads run in the background and stay on this device until removed.`,
      confirmLabel: 'Download',
    };
  }
  return {
    title: `Download “${request.folderName}” without size check?`,
    body: `Could not check total folder size before downloading. ${request.check.message}`,
    confirmLabel: 'Download anyway',
  };
}

interface AvailableOfflineHandlerOptions {
  readonly getShowHidden: () => boolean;
  /** Asked before a large (or unmeasured) folder downloads. */
  readonly confirmFolder: (request: DriveOfflineConfirmRequest) => Promise<boolean>;
  readonly onError?: (error: unknown, fallback: string) => void;
}

/** Available Offline mark → download, unmark → cancel and delete orphaned copies. */
export function availableOfflineHandlers(
  manager: DriveTransferManager,
  options: AvailableOfflineHandlerOptions,
): Pick<DriveExtensions, 'confirmAvailableOffline' | 'onAvailableOfflineMarked' | 'onAvailableOfflineUnmarked'> {
  return {
    confirmAvailableOffline: async ({ item }: DriveAvailableOfflineEvent) => {
      if (item.kind !== 'folder') {
        return true;
      }
      const check = await manager.checkFolderOfflineSummary(item.id, { showHidden: options.getShowHidden() });
      if (check.kind === 'summary' && !check.requiresConfirmation) {
        return true;
      }
      return options.confirmFolder({ folderName: item.name, check });
    },
    onAvailableOfflineMarked: ({ item }) => {
      resetDriveOfflineItemProgress(manager, item.id);
      void manager
        .markAvailableOffline(item, { showHidden: options.getShowHidden() })
        .catch((error) => options.onError?.(error, 'Could not download for offline use.'));
    },
    onAvailableOfflineUnmarked: ({ itemId, orphanedLocalRelPaths }) => {
      resetDriveOfflineItemProgress(manager, itemId);
      void manager.cleanupUnmarkedOfflineItem(itemId, orphanedLocalRelPaths).catch(() => undefined);
    },
  };
}

function confirmFolderWithAlert(request: DriveOfflineConfirmRequest): Promise<boolean> {
  const copy = describeOfflineConfirmRequest(request);
  return new Promise((resolve) => {
    Alert.alert(
      copy.title,
      copy.body,
      [
        { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
        { text: copy.confirmLabel, onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

/**
 * App-wide Available Offline handling, registered for as long as the transfer manager
 * lives. Marking from anywhere (a Drive overlay opened from a link, Search, Notes)
 * downloads at once and unmarking cleans up, even before the Drive tab has opened.
 * Drive's own `DriveTransfersHost` overrides it with its in-app confirmation sheet.
 */
export function registerBackgroundAvailableOffline(
  manager: DriveTransferManager,
  options: {
    readonly getShowHidden?: () => boolean;
    readonly confirmFolder?: (request: DriveOfflineConfirmRequest) => Promise<boolean>;
  } = {},
): () => void {
  return registerDriveExtensions(
    availableOfflineHandlers(manager, {
      getShowHidden: options.getShowHidden ?? (() => false),
      confirmFolder: options.confirmFolder ?? confirmFolderWithAlert,
    }),
    { fallback: true },
  );
}
