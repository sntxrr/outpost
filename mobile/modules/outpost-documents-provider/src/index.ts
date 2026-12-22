import { requireOptionalNativeModule } from 'expo-modules-core';

import {
  DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID,
  type NativeDocumentsProviderBridge,
} from './types';

interface RawOutpostDocumentsProviderNativeModule {
  setEnabled(enabled: boolean): Promise<boolean>;
  isEnabled(): Promise<boolean>;
  notifyRootsChanged(): Promise<boolean>;
  notifyDocumentsChanged(parentDocumentId: string | null): Promise<boolean>;
  clearState(): Promise<void>;
}

function getNativeModule(): RawOutpostDocumentsProviderNativeModule | null {
  return requireOptionalNativeModule<RawOutpostDocumentsProviderNativeModule>(
    'OutpostDocumentsProvider',
  );
}

export function isNativeOutpostDocumentsProviderAvailable(): boolean {
  return getNativeModule() !== null;
}

/**
 * Default Expo native module bridge for Outpost's Android `DocumentsProvider`.
 * Safe no-op / false fallback on non-Android platforms (iOS, web, Jest) for reads,
 * notifications, disable, and teardown; throws on `setEnabled(true)` when native
 * Android support is unavailable.
 */
export function createNativeDocumentsProviderBridge(): NativeDocumentsProviderBridge {
  return {
    async setEnabled(enabled: boolean): Promise<boolean> {
      const mod = getNativeModule();
      if (!mod) {
        if (!enabled) {
          return false;
        }
        throw new Error(
          'OutpostDocumentsProvider native module is unavailable on this platform. Inject a NativeDocumentsProviderBridge in tests or guard with isNativeOutpostDocumentsProviderAvailable().',
        );
      }
      return Boolean(await mod.setEnabled(Boolean(enabled)));
    },

    async isEnabled(): Promise<boolean> {
      const mod = getNativeModule();
      if (!mod) {
        return false;
      }
      return Boolean(await mod.isEnabled());
    },

    async notifyRootsChanged(): Promise<boolean> {
      const mod = getNativeModule();
      if (!mod) {
        return false;
      }
      return Boolean(await mod.notifyRootsChanged());
    },

    async notifyDocumentsChanged(parentDocumentId?: string): Promise<boolean> {
      const mod = getNativeModule();
      if (!mod) {
        return false;
      }
      const normalized = parentDocumentId?.trim() || DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID;
      return Boolean(await mod.notifyDocumentsChanged(normalized));
    },

    async clearState(): Promise<void> {
      const mod = getNativeModule();
      if (!mod) {
        return;
      }
      await mod.clearState();
    },
  };
}

export { createMemoryDocumentsProviderBridge } from './memory-bridge';
export type {
  MemoryDocumentsProviderBridge,
  MemoryDocumentsProviderBridgeOptions,
} from './memory-bridge';
export {
  DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID,
  DEFAULT_DOCUMENTS_ROOT_ID,
  DEFAULT_DOCUMENTS_ROOT_TITLE,
} from './types';
export type { NativeDocumentsProviderBridge } from './types';
