import type { OutpostApiClient } from '@outpost/api-client';
import type { QueryClient } from '@tanstack/react-query';
import { useCallback, useLayoutEffect, useRef } from 'react';

import { enqueueContactDelete, type PendingChangesEngine } from '@/queue';
import type { CacheStore } from '@/storage';
import { showOfflineDeleteToast, showToast, showTrashToast } from '@/surfaces';

import {
  OFFLINE_CONTACTS_EDIT_MESSAGE,
  deleteContact,
  groupContactsByBook,
  invalidateContactsQueries,
  restoreContactsTrashItem,
  runBulkDelete,
  type ContactSummary,
} from './contacts-queries';

export interface LiveContactsConnection {
  readonly apiClient: OutpostApiClient | null;
  readonly isOffline: boolean;
}

/**
 * Returns a stable getter reading the latest `{ apiClient, isOffline }` without
 * writing to refs during render, so async Undo callbacks created while offline
 * see live reconnected state when invoked later.
 */
export function useLiveContactsConnection(
  apiClient: OutpostApiClient | null,
  isOffline: boolean,
): () => LiveContactsConnection {
  const ref = useRef<LiveContactsConnection>({ apiClient, isOffline });
  useLayoutEffect(() => {
    ref.current = { apiClient, isOffline };
  }, [apiClient, isOffline]);
  return useCallback(() => ref.current, []);
}

export interface ContactDeleteTarget {
  readonly id: string;
  readonly addressBookId: string;
  readonly displayName: string;
  readonly etag: string;
  readonly followingTasksAction?: 'keep' | 'delete';
}

function getContactsErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return fallback;
}

export interface ExecuteContactsRestoreOptions {
  /** Reads live connection state so Undo after reconnecting never uses a stale offline closure. */
  readonly getLiveConnection: () => LiveContactsConnection;
  readonly queryClient: QueryClient;
  readonly onRestored?: (restoredIds: readonly string[]) => void;
  readonly onError?: (error: unknown, fallback: string) => void;
}

/**
 * Restores one or more trashed contacts via `POST /api/v1/contacts/trash/{id}/restore`,
 * reading live online/client state so Undo callbacks registered while offline still
 * work cleanly after reconnecting.
 */
export async function executeContactsRestore(
  targets: readonly ContactDeleteTarget[],
  options: ExecuteContactsRestoreOptions,
): Promise<boolean> {
  if (targets.length === 0) {
    return false;
  }
  const { apiClient, isOffline } = options.getLiveConnection();
  const reportError =
    options.onError ??
    ((error: unknown, fallback: string) => {
      showToast({
        message: getContactsErrorMessage(error, fallback),
        tone: 'error',
      });
    });

  if (!apiClient || isOffline) {
    showToast({
      message: `${OFFLINE_CONTACTS_EDIT_MESSAGE}. Try again when you’re back online.`,
      tone: 'error',
    });
    return false;
  }

  const restoredIds: string[] = [];
  let firstError: unknown = null;

  for (const target of targets) {
    try {
      const restored = await restoreContactsTrashItem(apiClient, target.id);
      restoredIds.push(restored.id || target.id);
    } catch (error) {
      if (!firstError) {
        firstError = error;
      }
    }
  }

  if (restoredIds.length > 0) {
    options.onRestored?.(restoredIds);
  }
  await invalidateContactsQueries(options.queryClient);

  if (firstError) {
    reportError(firstError, 'Could not restore contact.');
    return false;
  }
  return true;
}

export interface ExecuteContactsDeleteOptions {
  readonly getLiveConnection: () => LiveContactsConnection;
  readonly queryClient: QueryClient;
  readonly cacheStore?: CacheStore | null;
  readonly queueEngine: PendingChangesEngine | null;
  readonly toastIdPrefix: string;
  readonly onBusyChange?: (busy: boolean) => void;
  /** Called immediately once delete is committed online or queued offline. */
  readonly onCommitted?: (deletedIds: readonly string[]) => void;
  /** Called when offline Undo cancels queued mutations before dispatch. */
  readonly onOfflineUndoCancelled?: (restoredIds: readonly string[]) => void;
  /** Called when online/reconnected Undo restores contacts from server Trash. */
  readonly onServerRestored?: (restoredIds: readonly string[]) => void;
  readonly onError?: (error: unknown, fallback: string) => void;
}

/**
 * Shared online + offline Move to Trash & Undo flow for ContactsScreen:
 * - Online single: calls `DELETE /api/v1/contacts/{id}` (with optional `following_tasks_action`),
 *   invokes `onCommitted` immediately, and displays `showTrashToast()` with live-ref `Undo`.
 * - Online bulk: calls `runBulkDelete`, invokes `onCommitted`, and displays `showTrashToast()`
 *   with live-ref `Undo`.
 * - Offline single/bulk: atomically enqueues `contacts.contact.delete` (rolling back partial
 *   enqueues on mid-batch failure), invokes `onCommitted`, and displays `showOfflineDeleteToast()`
 *   with cancel-by-ID `Undo` plus live-ref server restore on `onNeedsServerRestore`.
 */
export async function executeContactsDelete(
  targets: readonly ContactDeleteTarget[],
  options: ExecuteContactsDeleteOptions,
): Promise<boolean> {
  if (targets.length === 0) {
    return false;
  }
  const { apiClient, isOffline } = options.getLiveConnection();
  const reportError =
    options.onError ??
    ((error: unknown, fallback: string) => {
      showToast({
        message: getContactsErrorMessage(error, fallback),
        tone: 'error',
      });
    });

  const ids = targets.map((t) => t.id);
  const single = targets.length === 1 ? targets[0]! : null;
  const deletedTasksNote = single?.followingTasksAction === 'delete';
  const toastDetail = deletedTasksNote
    ? 'Undo restores only the contact; linked tasks stay in Tasks Trash.'
    : undefined;

  const restoreWithLiveConnection = (itemsToRestore: readonly ContactDeleteTarget[]) =>
    executeContactsRestore(itemsToRestore, {
      getLiveConnection: options.getLiveConnection,
      queryClient: options.queryClient,
      onRestored: options.onServerRestored,
      onError: reportError,
    });

  // --- Offline path ---------------------------------------------------------
  if (isOffline || !apiClient) {
    const { queueEngine } = options;
    if (!queueEngine) {
      showToast({
        message: `${OFFLINE_CONTACTS_EDIT_MESSAGE}. Try again when you’re back online.`,
        tone: 'error',
      });
      return false;
    }

    const queuedEntries: { readonly id: string; readonly target: ContactDeleteTarget }[] = [];
    options.onBusyChange?.(true);
    try {
      const targetByMutationId = new Map<string, ContactDeleteTarget>();
      const mutationIds: string[] = [];

      for (const target of targets) {
        const record = await enqueueContactDelete(queueEngine, {
          contactId: target.id,
          addressBookId: target.addressBookId,
          displayName: target.displayName,
          ifMatch: target.etag,
          followingTasksAction: target.followingTasksAction,
        });
        queuedEntries.push({ id: record.id, target });
        mutationIds.push(record.id);
        targetByMutationId.set(record.id, target);
      }

      options.onCommitted?.(ids);

      const toastId = `${options.toastIdPrefix}-offline-${ids.join(',')}`;
      const commonUndo = {
        id: toastId,
        detail: toastDetail,
        queueEngine,
        mutationIds,
        onCancelled: (cancelledResults: readonly { readonly id: string }[]) => {
          const restoredIds = cancelledResults
            .map((r) => targetByMutationId.get(r.id)?.id)
            .filter((id): id is string => Boolean(id));
          if (restoredIds.length > 0) {
            options.onOfflineUndoCancelled?.(restoredIds);
          }
        },
        onNeedsServerRestore: async (needsRestore: readonly { readonly id: string }[]) => {
          const itemsToRestore = needsRestore
            .map((r) => targetByMutationId.get(r.id))
            .filter((item): item is ContactDeleteTarget => Boolean(item));
          if (itemsToRestore.length > 0) {
            await restoreWithLiveConnection(itemsToRestore);
          }
        },
        onUndoError: (err: unknown) => {
          reportError(err, 'Could not undo.');
        },
      };

      if (single) {
        showOfflineDeleteToast({
          ...commonUndo,
          title: single.displayName,
          singularLabel: 'contact',
        });
      } else {
        showOfflineDeleteToast({
          ...commonUndo,
          count: targets.length,
          singularLabel: 'contact',
        });
      }
      return true;
    } catch (error) {
      if (queuedEntries.length > 0) {
        options.onOfflineUndoCancelled?.(queuedEntries.map((entry) => entry.target.id));
        await queueEngine
          .cancelItems(queuedEntries.map((entry) => entry.id))
          .catch(() => undefined);
      }
      reportError(error, 'Could not queue contact delete.');
      return false;
    } finally {
      options.onBusyChange?.(false);
    }
  }

  // --- Online path ----------------------------------------------------------
  options.onBusyChange?.(true);
  const succeededTargets: ContactDeleteTarget[] = [];
  let deleteError: unknown = null;
  try {
    if (single) {
      await deleteContact(
        apiClient,
        single.id,
        single.etag,
        single.followingTasksAction,
        options.cacheStore,
      );
      succeededTargets.push(single);
    } else {
      const targetById = new Map<string, ContactDeleteTarget>();
      const summaries: ContactSummary[] = targets.map((t) => {
        targetById.set(t.id, t);
        return {
          id: t.id,
          address_book_id: t.addressBookId,
          display_name: t.displayName,
          first_name: '',
          last_name: '',
          organization: '',
          email: '',
          phone: '',
          etag: t.etag,
        };
      });
      const byBook = groupContactsByBook(summaries);
      for (const [, bookItems] of byBook.entries()) {
        if (bookItems.length === 0) {
          continue;
        }
        try {
          await runBulkDelete(apiClient, bookItems, options.cacheStore);
          for (const item of bookItems) {
            const matched = targetById.get(item.id);
            if (matched) {
              succeededTargets.push(matched);
            }
          }
        } catch (err) {
          if (!deleteError) {
            deleteError = err;
          }
        }
      }
    }

    if (succeededTargets.length > 0) {
      const succeededIds = succeededTargets.map((t) => t.id);
      options.onCommitted?.(succeededIds);

      const remainingFailed = targets.length - succeededTargets.length;
      const partialDetail =
        remainingFailed > 0
          ? `Could not delete ${remainingFailed} other ${remainingFailed === 1 ? 'contact' : 'contacts'}.`
          : toastDetail;

      const toastId = `${options.toastIdPrefix}-${succeededIds.join(',')}`;
      if (succeededTargets.length === 1) {
        const only = succeededTargets[0]!;
        showTrashToast({
          id: toastId,
          title: only.displayName,
          singularLabel: 'contact',
          detail: partialDetail,
          onUndo: async () => {
            await restoreWithLiveConnection(succeededTargets);
          },
        });
      } else {
        showTrashToast({
          id: toastId,
          count: succeededTargets.length,
          singularLabel: 'contact',
          detail: partialDetail,
          onUndo: async () => {
            await restoreWithLiveConnection(succeededTargets);
          },
        });
      }
    }

    if (deleteError) {
      reportError(deleteError, 'Could not move contact to Trash.');
      if (succeededTargets.length > 0) {
        await invalidateContactsQueries(options.queryClient);
      }
      return false;
    }

    await invalidateContactsQueries(options.queryClient);
    return true;
  } catch (error) {
    reportError(error, 'Could not move contact to Trash.');
    return false;
  } finally {
    options.onBusyChange?.(false);
  }
}
