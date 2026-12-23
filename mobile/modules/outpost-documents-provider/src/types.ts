export const DEFAULT_DOCUMENTS_ROOT_ID = 'outpost-drive';
export const DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID = 'root';
export const DEFAULT_DOCUMENTS_ROOT_TITLE = 'Outpost Drive';

export interface HeldDocumentsTrashShareHold {
  readonly mutationId: string;
  readonly documentId: string;
  readonly fileName: string;
  readonly itemKind: string;
  readonly observedActiveShareCount: number;
  readonly createdAtMs: number;
}

/**
 * Typed bridge for managing Outpost's Android Storage Access Framework provider
 * (`OutpostDocumentsProvider`) from the main React Native app (#1245 / #1246 / #1290).
 */
export interface NativeDocumentsProviderBridge {
  /**
   * Enables or disables exposing Outpost Drive in Android's native Files app and
   * SAF document pickers, notifying `buildRootsUri` immediately.
   * Returns the updated enabled state.
   */
  setEnabled(enabled: boolean): Promise<boolean>;
  /** Returns whether Outpost Drive is currently enabled in Android Files. */
  isEnabled(): Promise<boolean>;
  /** Notifies Android `ContentResolver` that `buildRootsUri` changed. */
  notifyRootsChanged(): Promise<boolean>;
  /**
   * Notifies Android `ContentResolver` that child documents under `parentDocumentId`
   * (defaulting to `'root'`) changed so open Files views refresh cleanly.
   */
  notifyDocumentsChanged(parentDocumentId?: string): Promise<boolean>;
  /**
   * Cancels pending provider uploads, wipes backup-excluded provider state
   * (`<noBackupFilesDir>/outpost-documents-provider/`), disables the root, and
   * notifies `buildRootsUri` (used on sign-out / terminal wipe).
   */
  clearState(): Promise<void>;
  /** Lists offline Trash mutations held due to active Share Links (ADR-0039). */
  listHeldTrashShareHolds?(): Promise<readonly HeldDocumentsTrashShareHold[]>;
  /** Confirms revoking active Share Links for a held offline Trash mutation. */
  confirmPendingTrashShareHold?(mutationId: string): Promise<boolean>;
  /** Cancels a held offline Trash mutation so the shared item stays intact. */
  cancelPendingTrashShareHold?(mutationId: string): Promise<boolean>;
}
