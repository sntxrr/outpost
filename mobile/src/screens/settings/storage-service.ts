import type { QueryClient } from '@tanstack/react-query';

import {
  createDurableAvailableOfflineStore,
  getOfflineNotesStorageBytes,
  type MobileStorage,
  type StorageUsageBytes,
} from '../../storage';
import { AVAILABLE_OFFLINE_MARKS_QUERY_KEY } from '../drive/drive-offline';
import type { DriveTransferManager } from '../drive/drive-transfer-manager';

const KB = 1024;
const MB = 1024 * KB;
const GB = 1024 * MB;

/**
 * Formats an on-device byte size into calm human-readable units.
 */
export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  if (bytes < KB) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < MB) {
    return `${(bytes / KB).toFixed(1)} KB`;
  }
  if (bytes < GB) {
    return `${(bytes / MB).toFixed(1)} MB`;
  }
  return `${(bytes / GB).toFixed(2)} GB`;
}

export interface ClearRebuildableCacheOptions {
  readonly storage: MobileStorage;
  readonly queryClient?: QueryClient | null;
}

export interface ClearRebuildableCacheResult {
  readonly usageAfter: StorageUsageBytes;
}

/**
 * Clears ONLY rebuildable cache data (`cache.db` + automatic file cache tier)
 * and marks active TanStack Query entries stale without signing out and without
 * touching `durable.db`, durable files (`available-offline` / `pending-uploads`),
 * or stored credentials (ADR-0036).
 */
export async function clearRebuildableCache({
  storage,
  queryClient,
}: ClearRebuildableCacheOptions): Promise<ClearRebuildableCacheResult> {
  await storage.clearCache();
  if (queryClient) {
    void queryClient.invalidateQueries();
  }
  const usageAfter = await storage.getStorageUsage();
  return { usageAfter };
}

/**
 * What Settings -> Storage shows, one line per kind of data:
 * - `automaticCacheBytes`: rebuildable copies (`cache.db` + automatic file cache),
 *   not counting the Notes offline text that also lives in `cache.db`.
 * - `notesOfflineBytes`: Notes text kept for offline reading and search (500 MiB cap).
 * - `availableOfflineBytes`: Drive files and folders the User marked `Available Offline`.
 * - `totalBytes`: everything Outpost keeps on this device for this account.
 */
export interface StorageBreakdown {
  readonly automaticCacheBytes: number;
  readonly notesOfflineBytes: number;
  readonly notesOfflineCount: number;
  readonly availableOfflineBytes: number;
  readonly availableOfflineItemCount: number;
  readonly totalBytes: number;
}

export async function loadStorageBreakdown(storage: MobileStorage): Promise<StorageBreakdown> {
  const offlineStore = createDurableAvailableOfflineStore({ durableStore: storage.durable });
  const [usage, notes, availableOfflineBytes, marks] = await Promise.all([
    storage.getStorageUsage(),
    getOfflineNotesStorageBytes(storage.cache),
    offlineStore.totalOfflineBytes(),
    offlineStore.listMarks(),
  ]);
  return {
    automaticCacheBytes: Math.max(0, usage.totalCacheBytes - notes.totalBytes),
    notesOfflineBytes: notes.totalBytes,
    notesOfflineCount: notes.noteCount,
    availableOfflineBytes,
    availableOfflineItemCount: marks.length,
    totalBytes: usage.totalBytes,
  };
}

export interface RemoveAllOfflineCopiesOptions {
  readonly storage: MobileStorage;
  /** Removes each mark, cancels its downloads and deletes its files. */
  readonly driveTransferManager: Pick<DriveTransferManager, 'unmarkAvailableOffline'>;
  readonly queryClient?: QueryClient | null;
}

export interface RemoveAllOfflineCopiesResult {
  readonly removedCount: number;
  readonly breakdownAfter: StorageBreakdown;
}

/**
 * Removes every `Available Offline` mark and its downloaded files. The files stay
 * in Drive on the Instance; only the copies on this device go. Pending Changes and
 * queued uploads are never touched.
 */
export async function removeAllOfflineCopies({
  storage,
  driveTransferManager,
  queryClient,
}: RemoveAllOfflineCopiesOptions): Promise<RemoveAllOfflineCopiesResult> {
  const offlineStore = createDurableAvailableOfflineStore({ durableStore: storage.durable });
  const marks = await offlineStore.listMarks();
  let removedCount = 0;
  for (const mark of marks) {
    await driveTransferManager.unmarkAvailableOffline(mark.itemId);
    removedCount += 1;
  }
  if (queryClient) {
    void queryClient.invalidateQueries({ queryKey: AVAILABLE_OFFLINE_MARKS_QUERY_KEY });
  }
  return { removedCount, breakdownAfter: await loadStorageBreakdown(storage) };
}
