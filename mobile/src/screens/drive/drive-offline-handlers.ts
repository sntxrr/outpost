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

/**
 * Resets cached monotonic high-water progress for an Available Offline item or folder
 * and any associated download jobs, so re-marking or retrying starts cleanly from 0%.
 */
export function resetDriveOfflineItemProgress(
  manager: DriveTransferManager,
  itemId: string,
): void {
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

interface PendingOfflineConfirmEntry {
  readonly request: DriveOfflineConfirmRequest;
  readonly resolve: (accepted: boolean) => void;
}

export interface PendingOfflineConfirmSnapshot {
  readonly request: DriveOfflineConfirmRequest | null;
  readonly activeHostId: string | null;
}

let pendingOfflineConfirm: PendingOfflineConfirmEntry | null = null;
let offlineConfirmHostStack: readonly string[] = [];
let offlineConfirmSnapshot: PendingOfflineConfirmSnapshot = {
  request: null,
  activeHostId: null,
};
const offlineConfirmListeners = new Set<() => void>();

function emitOfflineConfirmChange(): void {
  offlineConfirmSnapshot = {
    request: pendingOfflineConfirm?.request ?? null,
    activeHostId: offlineConfirmHostStack.at(-1) ?? null,
  };
  for (const listener of [...offlineConfirmListeners]) {
    listener();
  }
}

/**
 * Registers a UI host (such as `DriveOfflineConfirmHost`) capable of presenting
 * large-folder Available Offline confirmations through shared `ConfirmSheet`.
 * Tracks a LIFO stack so only the topmost mounted host renders the modal when
 * overlays are stacked.
 */
export function registerOfflineConfirmHost(hostId: string): () => void {
  offlineConfirmHostStack = [...offlineConfirmHostStack.filter((id) => id !== hostId), hostId];
  emitOfflineConfirmChange();
  return () => {
    offlineConfirmHostStack = offlineConfirmHostStack.filter((id) => id !== hostId);
    if (offlineConfirmHostStack.length === 0 && pendingOfflineConfirm) {
      const active = pendingOfflineConfirm;
      pendingOfflineConfirm = null;
      emitOfflineConfirmChange();
      active.resolve(false);
      return;
    }
    emitOfflineConfirmChange();
  };
}

export function subscribePendingOfflineConfirm(listener: () => void): () => void {
  offlineConfirmListeners.add(listener);
  return () => {
    offlineConfirmListeners.delete(listener);
  };
}

export function getPendingOfflineConfirmSnapshot(): PendingOfflineConfirmSnapshot {
  return offlineConfirmSnapshot;
}

export function getPendingOfflineConfirm(): DriveOfflineConfirmRequest | null {
  return offlineConfirmSnapshot.request;
}

export function settlePendingOfflineConfirm(accepted: boolean): void {
  const active = pendingOfflineConfirm;
  if (!active) {
    return;
  }
  pendingOfflineConfirm = null;
  emitOfflineConfirmChange();
  active.resolve(accepted);
}

/**
 * Prompts via the topmost mounted `DriveOfflineConfirmHost` (`ConfirmSheet`), never `Alert.alert`.
 * Fails closed (`false`) when no UI host is mounted so large downloads never proceed
 * unconfirmed and callers never hang.
 */
export function requestBackgroundOfflineConfirm(
  request: DriveOfflineConfirmRequest,
): Promise<boolean> {
  if (offlineConfirmHostStack.length === 0) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    if (pendingOfflineConfirm) {
      pendingOfflineConfirm.resolve(false);
    }
    pendingOfflineConfirm = { request, resolve };
    emitOfflineConfirmChange();
  });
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

/**
 * App-wide Available Offline handling, registered for as long as the transfer manager
 * lives. Marking from anywhere (a Drive overlay opened from a link, Search, Notes)
 * downloads at once and unmarking cleans up, even before the Drive tab has opened.
 * Drive's own `DriveTransfersHost` overrides it with its in-app `ConfirmSheet`.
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
      confirmFolder: options.confirmFolder ?? requestBackgroundOfflineConfirm,
    }),
    { fallback: true },
  );
}
