import type { QueryClient } from '@tanstack/react-query';

import type { MobileStorage, StorageUsageBytes } from '../../storage';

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
