import type { OutpostApiClient } from '@outpost/api-client';
import type { QueryClient } from '@tanstack/react-query';
import { useCallback, useLayoutEffect, useRef } from 'react';

import type { CapabilitySource } from '@/auth/capabilities';
import {
  canQueueOfflineDriveStructuralMutation,
  driveItemQueueKey,
  enqueueDriveItemTrash,
  getDriveMutationPreconditionsNotice,
  isLocalDriveId,
  type PendingChangesEngine,
} from '@/queue';
import type { DurableDriveStagingStore, DurableStore } from '@/storage';
import {
  checkTrashImpact,
  confirmTrashImpactWarning,
  formatTrashImpactWarning,
  getCachedActiveShareCount,
  shareLinksQueryKeys,
  type TrashImpactWarning,
} from '@/shares';
import { showOfflineDeleteToast, showToast, showTrashToast } from '@/surfaces';

import { NEEDS_CONNECTION, selectionLabel, type DriveItem } from './drive-logic';
import {
  driveErrorMessage,
  invalidateDriveQueries,
  restoreDriveTrashItem,
  trashDriveItems,
} from './drive-queries';

export interface LiveDriveConnection {
  readonly apiClient: OutpostApiClient | null;
  readonly isOffline: boolean;
}

/**
 * Returns a stable getter reading the latest `{ apiClient, isOffline }` without
 * writing to refs during render, so async Undo callbacks created while offline
 * see live reconnected state when invoked later.
 */
export function useLiveDriveConnection(
  apiClient: OutpostApiClient | null,
  isOffline: boolean,
): () => LiveDriveConnection {
  const ref = useRef<LiveDriveConnection>({ apiClient, isOffline });
  useLayoutEffect(() => {
    ref.current = { apiClient, isOffline };
  }, [apiClient, isOffline]);
  return useCallback(() => ref.current, []);
}

export interface ExecuteDriveRestoreOptions {
  /** Reads the live connection state so Undo after reconnecting never uses a stale offline closure. */
  readonly getLiveConnection: () => LiveDriveConnection;
  readonly queryClient: QueryClient;
  readonly onTrackJob?: (jobId: string) => void;
  readonly onBeforeRestore?: (ids: readonly string[]) => void;
  readonly onError?: (error: unknown, fallback: string) => void;
}

async function refreshDriveAndShares(queryClient: QueryClient): Promise<void> {
  await Promise.all([
    invalidateDriveQueries(queryClient),
    queryClient.invalidateQueries({ queryKey: shareLinksQueryKeys.all }),
  ]);
}

/**
 * Restores one or more trashed Drive items via `POST /api/v1/drive/trash/{id}/restore`,
 * reading live online/client state so Undo callbacks registered while offline still
 * work cleanly after reconnecting.
 */
export async function executeDriveRestoreItems(
  restored: readonly DriveItem[],
  options: ExecuteDriveRestoreOptions,
): Promise<boolean> {
  if (restored.length === 0) {
    return false;
  }
  const { apiClient, isOffline } = options.getLiveConnection();
  const reportError =
    options.onError ??
    ((error: unknown, fallback: string) => {
      showToast({ message: driveErrorMessage(error, fallback), tone: 'error' });
    });
  if (!apiClient || isOffline) {
    showToast({ message: `${NEEDS_CONNECTION}. Try again when you’re back online.`, tone: 'error' });
    return false;
  }
  options.onBeforeRestore?.(restored.map((item) => item.id));
  let trackedJob = false;
  try {
    for (const item of restored) {
      const result = await restoreDriveTrashItem(apiClient, item.id);
      if (result.kind === 'job') {
        if (options.onTrackJob) {
          options.onTrackJob(result.jobId);
        } else {
          trackedJob = true;
        }
      }
    }
    if (trackedJob) {
      showToast({
        message: `Restoring ${selectionLabel(restored)}…`,
      });
    }
    return true;
  } catch (error) {
    reportError(error, 'Could not undo.');
    return false;
  } finally {
    await refreshDriveAndShares(options.queryClient);
  }
}

export interface ExecuteDriveMoveToTrashOptions {
  readonly getLiveConnection: () => LiveDriveConnection;
  readonly queryClient: QueryClient;
  readonly queueEngine: PendingChangesEngine | null;
  readonly durableStore?: DurableStore | null;
  readonly driveStagingStore?: DurableDriveStagingStore | null;
  /** Optional server capabilities used to gate offline structural Trash on `drive_mutation_preconditions`. */
  readonly capabilities?: CapabilitySource;
  readonly toastIdPrefix: string;
  readonly confirmTrashImpact?: (warning: TrashImpactWarning) => Promise<boolean>;
  readonly onTrackJob?: (jobId: string) => void;
  readonly onBusyChange?: (busy: boolean) => void;
  /** Called right after items are trashed/queued so callers clear selection, details, and preview. */
  readonly onCommitted?: (trashedIds: readonly string[]) => void;
  /** Called when Trash is cancelled, declined, or fails, or when Undo restores rows. */
  readonly onResetRows?: (ids: readonly string[]) => void;
  /** Called before local cancel-by-ID Undo finishes so settling filters don't hide undone items. */
  readonly onOfflineUndoCancelled?: (restoredIds: readonly string[]) => void;
  readonly onError?: (error: unknown, fallback: string) => void;
}

/**
 * Shared online + offline Move to Trash & Undo flow for DriveScreen and DriveOverlayPreview:
 * - Online: checks `/drive/trash/impact`, prompts on active Share Links, posts `/drive/trash`,
 *   tracks S3 `202` jobs, or displays `showTrashToast()` with live-ref `Undo`.
 * - Offline: checks cached Share Link counts, enqueues `drive.item.trash` atomically (rolling
 *   back partial enqueues on mid-batch failure), and displays `showOfflineDeleteToast()` with
 *   cancel-by-ID `Undo` plus live-ref server restore if a mutation already dispatched.
 */
export async function executeDriveMoveToTrash(
  targets: readonly DriveItem[],
  options: ExecuteDriveMoveToTrashOptions,
): Promise<boolean> {
  if (targets.length === 0) {
    return false;
  }
  const { apiClient, isOffline } = options.getLiveConnection();
  const confirmImpact = options.confirmTrashImpact ?? confirmTrashImpactWarning;
  const reportError =
    options.onError ??
    ((error: unknown, fallback: string) => {
      showToast({ message: driveErrorMessage(error, fallback), tone: 'error' });
    });

  const ids = targets.map((item) => item.id);
  const cachedCounts = ids.map((id) => getCachedActiveShareCount(options.queryClient, id));
  const cachedActiveShareCount = cachedCounts.some((count) => count !== null)
    ? cachedCounts.reduce<number>((sum, count) => sum + (count ?? 0), 0)
    : null;

  const restoreWithLiveConnection = (itemsToRestore: readonly DriveItem[]) =>
    executeDriveRestoreItems(itemsToRestore, {
      getLiveConnection: options.getLiveConnection,
      queryClient: options.queryClient,
      onTrackJob: options.onTrackJob,
      onBeforeRestore: options.onResetRows,
      onError: reportError,
    });

  const queueItems = options.queueEngine?.getSnapshot().items ?? [];
  const hasLocalOrPendingTarget = targets.some(
    (target) =>
      isLocalDriveId(target.id) ||
      queueItems.some(
        (row) => row.entityType === 'drive' && row.itemKey === driveItemQueueKey(target.id),
      ),
  );

  // --- Offline / pending-local path -----------------------------------------
  if (isOffline || !apiClient || hasLocalOrPendingTarget) {
    if (
      options.capabilities !== undefined &&
      !canQueueOfflineDriveStructuralMutation(options.capabilities)
    ) {
      showToast({ message: getDriveMutationPreconditionsNotice(), tone: 'error' });
      options.onResetRows?.(ids);
      return false;
    }
    const { queueEngine } = options;
    if (!queueEngine) {
      showToast({ message: `${NEEDS_CONNECTION}. Try again when you’re back online.`, tone: 'error' });
      options.onResetRows?.(ids);
      return false;
    }
    const queuedEntries: { readonly id: string; readonly item: DriveItem }[] = [];
    try {
      const check = await checkTrashImpact({
        apiClient: null,
        itemIds: ids,
        cachedActiveShareCount,
      });
      const warning = formatTrashImpactWarning(check, selectionLabel(targets));
      if (warning && !(await confirmImpact(warning))) {
        options.onResetRows?.(ids);
        return false;
      }
      options.onBusyChange?.(true);
      const itemByMutationId = new Map<string, DriveItem>();
      const mutationIds: string[] = [];
      for (const target of targets) {
        const perItemShares = getCachedActiveShareCount(options.queryClient, target.id) ?? 0;
        const record = await enqueueDriveItemTrash(
          queueEngine,
          {
            itemId: target.id,
            name: target.name,
            kind: target.kind,
            parentId: target.parent_id ?? null,
            knownActiveShareCount: perItemShares,
            confirmRevokeShares: Boolean(warning),
            expectedWriteEtag: target.write_etag ?? null,
            baseContentSha256: target.content_sha256 ?? null,
            ...(options.capabilities !== undefined ? { capabilities: options.capabilities } : {}),
          },
          options.durableStore ?? undefined,
          options.driveStagingStore ?? undefined,
        );
        queuedEntries.push({ id: record.id, item: target });
        mutationIds.push(record.id);
        itemByMutationId.set(record.id, target);
      }

      options.onCommitted?.(ids);

      const toastId = `${options.toastIdPrefix}-offline-${ids.join(',')}`;
      const commonUndo = {
        id: toastId,
        queueEngine,
        mutationIds,
        onCancelled: (cancelledResults: readonly { readonly id: string }[]) => {
          const restoredIds = cancelledResults
            .map((r) => itemByMutationId.get(r.id)?.id)
            .filter((id): id is string => Boolean(id));
          options.onOfflineUndoCancelled?.(restoredIds);
          options.onResetRows?.(restoredIds);
        },
        onNeedsServerRestore: async (needsRestore: readonly { readonly id: string }[]) => {
          const itemsToRestore = needsRestore
            .map((r) => itemByMutationId.get(r.id))
            .filter((item): item is DriveItem => Boolean(item));
          if (itemsToRestore.length > 0) {
            await restoreWithLiveConnection(itemsToRestore);
          }
        },
        onUndoError: (err: unknown) => {
          reportError(err, 'Could not undo.');
        },
      };

      if (targets.length === 1) {
        showOfflineDeleteToast({
          ...commonUndo,
          title: targets[0]!.name,
          singularLabel: 'item',
        });
      } else {
        showOfflineDeleteToast({
          ...commonUndo,
          count: targets.length,
          singularLabel: 'item',
        });
      }
      return true;
    } catch (error) {
      // Roll back any mutations already enqueued earlier in a bulk batch so no item is stranded hidden without Undo.
      if (queuedEntries.length > 0) {
        options.onOfflineUndoCancelled?.(queuedEntries.map((entry) => entry.item.id));
        await queueEngine
          .cancelItems(queuedEntries.map((entry) => entry.id))
          .catch(() => undefined);
      }
      reportError(error, 'Could not queue move to Trash.');
      options.onResetRows?.(ids);
      return false;
    } finally {
      options.onBusyChange?.(false);
    }
  }

  // --- Online path ----------------------------------------------------------
  try {
    const check = await checkTrashImpact({ apiClient, itemIds: ids, cachedActiveShareCount });
    if (check.kind === 'gone') {
      showToast({ message: check.message, tone: 'error' });
      options.onResetRows?.(ids);
      await refreshDriveAndShares(options.queryClient);
      return false;
    }
    const warning = formatTrashImpactWarning(check, selectionLabel(targets));
    if (warning && !(await confirmImpact(warning))) {
      options.onResetRows?.(ids);
      return false;
    }
    options.onBusyChange?.(true);
    const result = await trashDriveItems(apiClient, ids);
    options.onCommitted?.(ids);
    if (result.kind === 'job') {
      if (options.onTrackJob) {
        options.onTrackJob(result.jobId);
      } else {
        showToast({ message: `Moving ${selectionLabel(targets)} to Trash…` });
      }
    } else {
      const toastId = `${options.toastIdPrefix}-${ids.join(',')}`;
      if (targets.length === 1) {
        showTrashToast({
          id: toastId,
          title: targets[0]!.name,
          singularLabel: 'item',
          onUndo: async () => {
            await restoreWithLiveConnection(targets);
          },
        });
      } else {
        showTrashToast({
          id: toastId,
          count: targets.length,
          singularLabel: 'item',
          onUndo: async () => {
            await restoreWithLiveConnection(targets);
          },
        });
      }
    }
    return true;
  } catch (error) {
    reportError(error, 'Could not move to Trash.');
    options.onResetRows?.(ids);
    return false;
  } finally {
    options.onBusyChange?.(false);
    await refreshDriveAndShares(options.queryClient);
  }
}
