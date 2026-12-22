import {
  DEFAULT_FILE_PROVIDER_DISPLAY_NAME,
  DEFAULT_FILE_PROVIDER_DOMAIN_ID,
  type FileProviderDomainInfo,
  type FileProviderSignalContainer,
  type NativeFileProviderBridge,
  type RegisterFileProviderDomainOptions,
  type SignalFileProviderEnumeratorOptions,
} from './types';

export interface MemoryFileProviderSignalEvent {
  readonly domainId: string;
  readonly containerIdentifier: FileProviderSignalContainer;
}

export interface MemoryFileProviderBridgeOptions {
  readonly initialDomains?: readonly FileProviderDomainInfo[];
}

export interface MemoryFileProviderBridge extends NativeFileProviderBridge {
  /** Recorded enumerator signals (for Settings toggle & sync integration tests in #1246). */
  getSignals(): readonly MemoryFileProviderSignalEvent[];
  /** Number of times `clearState()` (directly or via domain removal) has been invoked. */
  getClearStateCount(): number;
  /** Resets all recorded state and events. */
  reset(): void;
}

/**
 * Pure TypeScript in-memory implementation of `NativeFileProviderBridge` for Jest
 * and Node integration tests (#1244 / #1246).
 */
export function createMemoryFileProviderBridge(
  options: MemoryFileProviderBridgeOptions = {},
): MemoryFileProviderBridge {
  const domains = new Map<string, FileProviderDomainInfo>();
  const signals: MemoryFileProviderSignalEvent[] = [];
  let clearStateCount = 0;

  for (const domain of options.initialDomains ?? []) {
    domains.set(domain.id, { id: domain.id, displayName: domain.displayName });
  }

  return {
    async registerDomain(
      regOptions: RegisterFileProviderDomainOptions = {},
    ): Promise<FileProviderDomainInfo> {
      const id = regOptions.domainId?.trim() || DEFAULT_FILE_PROVIDER_DOMAIN_ID;
      const displayName = regOptions.displayName?.trim() || DEFAULT_FILE_PROVIDER_DISPLAY_NAME;
      const entry: FileProviderDomainInfo = { id, displayName };
      domains.set(id, entry);
      return entry;
    },

    async removeDomain(domainId: string = DEFAULT_FILE_PROVIDER_DOMAIN_ID): Promise<boolean> {
      const id = domainId.trim() || DEFAULT_FILE_PROVIDER_DOMAIN_ID;
      clearStateCount += 1;
      return domains.delete(id);
    },

    async removeAllDomains(): Promise<number> {
      const count = domains.size;
      domains.clear();
      clearStateCount += 1;
      return count;
    },

    async listDomains(): Promise<readonly FileProviderDomainInfo[]> {
      return [...domains.values()].map((d) => ({ ...d }));
    },

    async signalEnumerator(
      sigOptions: SignalFileProviderEnumeratorOptions = {},
    ): Promise<boolean> {
      const domainId = sigOptions.domainId?.trim() || DEFAULT_FILE_PROVIDER_DOMAIN_ID;
      if (!domains.has(domainId)) {
        return false;
      }
      const containerIdentifier: FileProviderSignalContainer =
        sigOptions.containerIdentifier?.trim() || 'workingSet';
      signals.push({ domainId, containerIdentifier });
      return true;
    },

    async clearState(): Promise<void> {
      clearStateCount += 1;
    },

    getSignals(): readonly MemoryFileProviderSignalEvent[] {
      return [...signals];
    },

    getClearStateCount(): number {
      return clearStateCount;
    },

    reset(): void {
      domains.clear();
      signals.length = 0;
      clearStateCount = 0;
    },
  };
}
