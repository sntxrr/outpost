export const DEFAULT_FILE_PROVIDER_DOMAIN_ID = 'outpost-drive';
export const DEFAULT_FILE_PROVIDER_DISPLAY_NAME = 'Outpost Drive';

export interface FileProviderDomainInfo {
  readonly id: string;
  readonly displayName: string;
}

export type FileProviderSignalContainer = 'workingSet' | 'rootContainer' | (string & {});

export interface RegisterFileProviderDomainOptions {
  readonly domainId?: string;
  readonly displayName?: string;
}

export interface SignalFileProviderEnumeratorOptions {
  readonly domainId?: string;
  readonly containerIdentifier?: FileProviderSignalContainer;
}

/**
 * Typed bridge for managing Outpost's iOS File Provider domain (`OutpostFileProvider`)
 * from the main React Native app (#1244 / #1246).
 */
export interface NativeFileProviderBridge {
  /** Registers (or updates) the Outpost Drive `NSFileProviderDomain` in Apple Files. */
  registerDomain(options?: RegisterFileProviderDomainOptions): Promise<FileProviderDomainInfo>;
  /**
   * Removes the specified `NSFileProviderDomain` with `mode: .removeAll` and clears
   * App Group provider state. Returns `true` if the domain existed and was removed.
   */
  removeDomain(domainId?: string): Promise<boolean>;
  /**
   * Removes every registered Outpost `NSFileProviderDomain` with `mode: .removeAll`
   * and clears App Group provider state (used on sign-out / terminal wipe).
   * Returns the number of domains removed.
   */
  removeAllDomains(): Promise<number>;
  /** Lists currently registered `NSFileProviderDomain` entries. */
  listDomains(): Promise<readonly FileProviderDomainInfo[]>;
  /**
   * Signals Apple Files to refresh an enumerator (defaults to `.workingSet`) after
   * main-app Drive mutations or delta sync updates. Returns `false` if the domain is
   * not currently registered.
   */
  signalEnumerator(options?: SignalFileProviderEnumeratorOptions): Promise<boolean>;
  /** Clears backup-excluded App Group provider state (`write-etags.json` and `pending-saves/`). */
  clearState(): Promise<void>;
}
