/** @jest-environment node */
import {
  DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID,
  DEFAULT_DOCUMENTS_ROOT_ID,
  DEFAULT_DOCUMENTS_ROOT_TITLE,
  createMemoryDocumentsProviderBridge,
  createNativeDocumentsProviderBridge,
  isNativeOutpostDocumentsProviderAvailable,
} from './index';

describe('outpost-documents-provider TypeScript bridge', () => {
  it('toggles enabled state, notifies roots and documents, and clears state in memory bridge', async () => {
    const bridge = createMemoryDocumentsProviderBridge();
    expect(await bridge.isEnabled()).toBe(false);
    expect(bridge.getRootsNotificationCount()).toBe(0);

    expect(await bridge.setEnabled(true)).toBe(true);
    expect(await bridge.isEnabled()).toBe(true);
    expect(bridge.getRootsNotificationCount()).toBe(1);

    expect(await bridge.notifyRootsChanged()).toBe(true);
    expect(bridge.getRootsNotificationCount()).toBe(2);

    expect(await bridge.notifyDocumentsChanged()).toBe(true);
    expect(await bridge.notifyDocumentsChanged('itm_folder_1')).toBe(true);
    expect(bridge.getDocumentNotifications()).toEqual([
      DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID,
      'itm_folder_1',
    ]);

    expect(await bridge.setEnabled(false)).toBe(false);
    expect(await bridge.isEnabled()).toBe(false);
    expect(bridge.getRootsNotificationCount()).toBe(3);

    await bridge.clearState();
    expect(await bridge.isEnabled()).toBe(false);
    expect(bridge.getClearStateCount()).toBe(1);
    expect(bridge.getRootsNotificationCount()).toBe(4);
  });

  it('supports initialEnabled and reset in memory bridge', async () => {
    const bridge = createMemoryDocumentsProviderBridge({ initialEnabled: true });
    expect(DEFAULT_DOCUMENTS_ROOT_ID).toBe('outpost-drive');
    expect(DEFAULT_DOCUMENTS_ROOT_TITLE).toBe('Outpost Drive');
    expect(await bridge.isEnabled()).toBe(true);

    await bridge.notifyDocumentsChanged('itm_docs');
    bridge.reset();

    expect(await bridge.isEnabled()).toBe(false);
    expect(bridge.getRootsNotificationCount()).toBe(0);
    expect(bridge.getDocumentNotifications()).toEqual([]);
    expect(bridge.getClearStateCount()).toBe(0);
  });

  it('reports native module unavailable in Node/Jest and falls back safely on non-Android platforms', async () => {
    expect(isNativeOutpostDocumentsProviderAvailable()).toBe(false);
    const bridge = createNativeDocumentsProviderBridge();

    expect(await bridge.isEnabled()).toBe(false);
    expect(await bridge.notifyRootsChanged()).toBe(false);
    expect(await bridge.notifyDocumentsChanged('itm_folder_1')).toBe(false);
    expect(await bridge.listHeldTrashShareHolds?.()).toEqual([]);
    expect(await bridge.confirmPendingTrashShareHold?.('mut_1')).toBe(false);
    expect(await bridge.cancelPendingTrashShareHold?.('mut_1')).toBe(false);
    await expect(bridge.clearState()).resolves.toBeUndefined();
    await expect(bridge.setEnabled(true)).rejects.toThrow(/OutpostDocumentsProvider native module/);
    expect(await bridge.setEnabled(false)).toBe(false);
  });

  it('lists, confirms, and cancels held Trash Share Link items in memory bridge', async () => {
    const bridge = createMemoryDocumentsProviderBridge({
      initialEnabled: true,
      initialHeldTrashShareHolds: [
        {
          mutationId: 'mut_hold_1',
          documentId: 'itm_shared_1',
          fileName: 'shared.pdf',
          itemKind: 'file',
          observedActiveShareCount: 2,
          createdAtMs: 1_797_930_000_000,
        },
        {
          mutationId: 'mut_hold_2',
          documentId: 'itm_shared_2',
          fileName: 'deck.pdf',
          itemKind: 'file',
          observedActiveShareCount: 1,
          createdAtMs: 1_797_930_001_000,
        },
      ],
    });
    expect(await bridge.listHeldTrashShareHolds?.()).toHaveLength(2);
    expect(await bridge.confirmPendingTrashShareHold?.('mut_hold_1')).toBe(true);
    expect(await bridge.confirmPendingTrashShareHold?.('mut_hold_1')).toBe(false);
    expect(await bridge.cancelPendingTrashShareHold?.('mut_hold_2')).toBe(true);
    expect(await bridge.listHeldTrashShareHolds?.()).toEqual([]);
  });
});
