import {
  DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID,
  type HeldDocumentsTrashShareHold,
  type NativeDocumentsProviderBridge,
} from './types';

export interface MemoryDocumentsProviderBridgeOptions {
  readonly initialEnabled?: boolean;
  readonly initialHeldTrashShareHolds?: readonly HeldDocumentsTrashShareHold[];
}

export interface MemoryDocumentsProviderBridge extends NativeDocumentsProviderBridge {
  /** Number of times `notifyRootsChanged` (directly or via `setEnabled`/`clearState`) fired. */
  getRootsNotificationCount(): number;
  /** Recorded parent document IDs passed to `notifyDocumentsChanged`. */
  getDocumentNotifications(): readonly string[];
  /** Number of times `clearState()` has been invoked. */
  getClearStateCount(): number;
  /** Resets all recorded state and notifications. */
  reset(): void;
}

/**
 * Pure TypeScript in-memory implementation of `NativeDocumentsProviderBridge` for Jest
 * and Node integration tests (#1245 / #1246).
 */
export function createMemoryDocumentsProviderBridge(
  options: MemoryDocumentsProviderBridgeOptions = {},
): MemoryDocumentsProviderBridge {
  let enabled = Boolean(options.initialEnabled);
  let rootsNotificationCount = 0;
  const documentNotifications: string[] = [];
  let clearStateCount = 0;
  const heldTrashHolds = new Map<string, HeldDocumentsTrashShareHold>(
    (options.initialHeldTrashShareHolds ?? []).map((h) => [h.mutationId, h]),
  );

  return {
    async setEnabled(nextEnabled: boolean): Promise<boolean> {
      enabled = Boolean(nextEnabled);
      rootsNotificationCount += 1;
      return enabled;
    },

    async isEnabled(): Promise<boolean> {
      return enabled;
    },

    async notifyRootsChanged(): Promise<boolean> {
      rootsNotificationCount += 1;
      return true;
    },

    async notifyDocumentsChanged(parentDocumentId?: string): Promise<boolean> {
      const normalized = parentDocumentId?.trim() || DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID;
      documentNotifications.push(normalized);
      return true;
    },

    async clearState(): Promise<void> {
      enabled = false;
      heldTrashHolds.clear();
      clearStateCount += 1;
      rootsNotificationCount += 1;
    },

    async listHeldTrashShareHolds(): Promise<readonly HeldDocumentsTrashShareHold[]> {
      return [...heldTrashHolds.values()];
    },

    async confirmPendingTrashShareHold(mutationId: string): Promise<boolean> {
      return heldTrashHolds.delete(mutationId);
    },

    async cancelPendingTrashShareHold(mutationId: string): Promise<boolean> {
      return heldTrashHolds.delete(mutationId);
    },

    getRootsNotificationCount(): number {
      return rootsNotificationCount;
    },

    getDocumentNotifications(): readonly string[] {
      return [...documentNotifications];
    },

    getClearStateCount(): number {
      return clearStateCount;
    },

    reset(): void {
      enabled = false;
      heldTrashHolds.clear();
      rootsNotificationCount = 0;
      documentNotifications.length = 0;
      clearStateCount = 0;
    },
  };
}
