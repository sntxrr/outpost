import { requireOptionalNativeModule } from 'expo-modules-core';

import {
  DEFAULT_FILE_PROVIDER_DISPLAY_NAME,
  DEFAULT_FILE_PROVIDER_DOMAIN_ID,
  type FileProviderDomainInfo,
  type NativeFileProviderBridge,
  type RegisterFileProviderDomainOptions,
  type SignalFileProviderEnumeratorOptions,
} from './types';

interface RawOutpostFileProviderNativeModule {
  registerDomain(domainId: string, displayName: string): Promise<Record<string, unknown>>;
  removeDomain(domainId: string): Promise<boolean>;
  removeAllDomains(): Promise<number>;
  listDomains(): Promise<Record<string, unknown>[]>;
  signalEnumerator(domainId: string, containerIdentifier: string | null): Promise<boolean>;
  clearState(): Promise<void>;
}

function getNativeModule(): RawOutpostFileProviderNativeModule | null {
  return requireOptionalNativeModule<RawOutpostFileProviderNativeModule>('OutpostFileProvider');
}

function parseDomainInfo(raw: unknown): FileProviderDomainInfo | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || !obj.id.trim() || typeof obj.displayName !== 'string' || !obj.displayName.trim()) {
    return null;
  }
  return {
    id: obj.id.trim(),
    displayName: obj.displayName.trim(),
  };
}

export function isNativeOutpostFileProviderAvailable(): boolean {
  return getNativeModule() !== null;
}

/**
 * Default Expo native module bridge for Outpost's iOS File Provider extension.
 * Safe no-op / empty fallback on non-iOS platforms (Android, web, Jest) when the
 * native Apple module is absent.
 */
export function createNativeFileProviderBridge(): NativeFileProviderBridge {
  return {
    async registerDomain(
      options: RegisterFileProviderDomainOptions = {},
    ): Promise<FileProviderDomainInfo> {
      const domainId = options.domainId?.trim() || DEFAULT_FILE_PROVIDER_DOMAIN_ID;
      const displayName = options.displayName?.trim() || DEFAULT_FILE_PROVIDER_DISPLAY_NAME;
      const mod = getNativeModule();
      if (!mod) {
        throw new Error(
          'OutpostFileProvider native module is unavailable on this platform. Inject a NativeFileProviderBridge in tests or guard with isNativeOutpostFileProviderAvailable().',
        );
      }
      const raw = await mod.registerDomain(domainId, displayName);
      return parseDomainInfo(raw) ?? { id: domainId, displayName };
    },

    async removeDomain(domainId: string = DEFAULT_FILE_PROVIDER_DOMAIN_ID): Promise<boolean> {
      const mod = getNativeModule();
      if (!mod) {
        return false;
      }
      return Boolean(await mod.removeDomain(domainId.trim() || DEFAULT_FILE_PROVIDER_DOMAIN_ID));
    },

    async removeAllDomains(): Promise<number> {
      const mod = getNativeModule();
      if (!mod) {
        return 0;
      }
      const count = await mod.removeAllDomains();
      return typeof count === 'number' && Number.isFinite(count) ? count : 0;
    },

    async listDomains(): Promise<readonly FileProviderDomainInfo[]> {
      const mod = getNativeModule();
      if (!mod) {
        return [];
      }
      const rawList = await mod.listDomains();
      if (!Array.isArray(rawList)) {
        return [];
      }
      return rawList.map(parseDomainInfo).filter((item): item is FileProviderDomainInfo => item !== null);
    },

    async signalEnumerator(
      options: SignalFileProviderEnumeratorOptions = {},
    ): Promise<boolean> {
      const mod = getNativeModule();
      if (!mod) {
        return false;
      }
      const domainId = options.domainId?.trim() || DEFAULT_FILE_PROVIDER_DOMAIN_ID;
      const container = options.containerIdentifier?.trim() || 'workingSet';
      return Boolean(await mod.signalEnumerator(domainId, container));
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

export { createMemoryFileProviderBridge } from './memory-bridge';
export type {
  MemoryFileProviderBridge,
  MemoryFileProviderBridgeOptions,
  MemoryFileProviderSignalEvent,
} from './memory-bridge';
export {
  DEFAULT_FILE_PROVIDER_DISPLAY_NAME,
  DEFAULT_FILE_PROVIDER_DOMAIN_ID,
} from './types';
export type {
  FileProviderDomainInfo,
  FileProviderSignalContainer,
  NativeFileProviderBridge,
  RegisterFileProviderDomainOptions,
  SignalFileProviderEnumeratorOptions,
} from './types';
