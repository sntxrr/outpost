import { Platform } from 'react-native';

import {
  createNativeDocumentsProviderBridge,
  DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID,
  isNativeOutpostDocumentsProviderAvailable,
  type NativeDocumentsProviderBridge,
} from '../../modules/outpost-documents-provider/src';
import {
  createNativeFileProviderBridge,
  DEFAULT_FILE_PROVIDER_DISPLAY_NAME,
  DEFAULT_FILE_PROVIDER_DOMAIN_ID,
  isNativeOutpostFileProviderAvailable,
  type NativeFileProviderBridge,
} from '../../modules/outpost-file-provider/src';
import {
  DEVICE_SETTING_KEYS,
  type DeviceSettingsStore,
} from '../storage/device-settings-store';
import type { SyncChangeItem } from '../sync/types';

export type FilesProviderPlatform = 'ios' | 'android' | 'unsupported';

export interface FilesProviderSnapshot {
  readonly platform: FilesProviderPlatform;
  readonly supported: boolean;
  readonly hydrated: boolean;
  readonly enabled: boolean;
  readonly updating: boolean;
  readonly lastError: string | null;
}

export interface SetFilesProviderEnabledResult {
  readonly ok: boolean;
  readonly error?: string;
}

export interface CreateFilesProviderControllerOptions {
  /** Platform override for tests (defaults to `Platform.OS`). */
  readonly platform?: FilesProviderPlatform;
  /** Optional iOS `OutpostFileProvider` native bridge override. */
  readonly fileProvider?: NativeFileProviderBridge | null;
  /** Optional Android `OutpostDocumentsProvider` native bridge override. */
  readonly documentsProvider?: NativeDocumentsProviderBridge | null;
  /** iOS `NSFileProviderDomain` identifier (defaults to `'outpost-drive'`). */
  readonly domainId?: string;
  /** iOS `NSFileProviderDomain` display name (defaults to `'Outpost Drive'`). */
  readonly displayName?: string;
}

export interface FilesProviderController {
  getSnapshot(): FilesProviderSnapshot;
  subscribe(listener: () => void): () => void;
  isEnabled(): boolean;
  /**
   * Loads the persisted per-device `"Drive in Files app"` preference from `durable.db`
   * and reconciles the native iOS/Android provider registration on startup when signed in.
   */
  hydrateFromSettings(settingsStore: DeviceSettingsStore | null): Promise<FilesProviderSnapshot>;
  /**
   * Enables or disables native Files app integration and persists the choice per device.
   */
  setEnabled(
    nextEnabled: boolean,
    settingsStore: DeviceSettingsStore | null,
  ): Promise<SetFilesProviderEnabledResult>;
  /**
   * Signals native Files (`signalEnumerator(for: .workingSet)` on iOS,
   * `notifyDocumentsChanged(parentDocumentId)` on Android) when Drive SSE or delta sync
   * commits Drive changes while the provider is enabled. Coalesces synchronous bursts.
   */
  notifyDriveChanges(changes?: readonly SyncChangeItem[]): Promise<boolean>;
  /**
   * Immediately tears down native Files app access on sign-out or revocation:
   * - iOS: `removeAllDomains()` + `clearState()`
   * - Android: `setEnabled(false)` + `clearState()` + `notifyRootsChanged()`
   */
  teardown(): Promise<void>;
}

export interface TeardownNativeFilesProvidersOptions {
  readonly platform?: FilesProviderPlatform;
  readonly fileProvider?: NativeFileProviderBridge | null;
  readonly documentsProvider?: NativeDocumentsProviderBridge | null;
}

export function resolveDefaultFilesProviderPlatform(): FilesProviderPlatform {
  if (Platform.OS === 'ios') {
    return 'ios';
  }
  if (Platform.OS === 'android') {
    return 'android';
  }
  return 'unsupported';
}

/**
 * Returns true when a sync change can affect files or folders exposed in Drive
 * (Drive items and Drive-backed Markdown Notes, excluding Scratchpad and Note pins).
 */
export function isFilesProviderDriveSyncChange(
  change: Pick<SyncChangeItem, 'pillar' | 'resource_type'>,
): boolean {
  const pillar = change.pillar.trim().toLowerCase();
  if (pillar === 'drive') {
    return true;
  }
  if (pillar !== 'notes') {
    return false;
  }
  const resourceType = change.resource_type.trim().toLowerCase();
  return resourceType !== 'scratchpad' && resourceType !== 'note_pin';
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim().length > 0
    ? error.message.trim()
    : fallback;
}

/**
 * Performs immediate native Files provider teardown for sign-out / revocation / wipe:
 * - iOS: `removeAllDomains()` + `clearState()`
 * - Android: `setEnabled(false)` + `clearState()` + `notifyRootsChanged()`
 *
 * Every step executes even if an earlier step throws, aggregating any errors.
 */
export async function teardownNativeFilesProviders(
  options: TeardownNativeFilesProvidersOptions = {},
): Promise<void> {
  const platform = options.platform ?? resolveDefaultFilesProviderPlatform();
  const errors: unknown[] = [];

  if (platform === 'ios') {
    const bridge =
      options.fileProvider !== undefined
        ? options.fileProvider
        : isNativeOutpostFileProviderAvailable()
          ? createNativeFileProviderBridge()
          : null;
    if (bridge) {
      try {
        await bridge.removeAllDomains();
      } catch (error) {
        errors.push(error);
      }
      try {
        await bridge.clearState();
      } catch (error) {
        errors.push(error);
      }
    }
  } else if (platform === 'android') {
    const bridge =
      options.documentsProvider !== undefined
        ? options.documentsProvider
        : isNativeOutpostDocumentsProviderAvailable()
          ? createNativeDocumentsProviderBridge()
          : null;
    if (bridge) {
      try {
        await bridge.setEnabled(false);
      } catch (error) {
        errors.push(error);
      }
      try {
        await bridge.clearState();
      } catch (error) {
        errors.push(error);
      }
      try {
        await bridge.notifyRootsChanged();
      } catch (error) {
        errors.push(error);
      }
    }
  }

  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, 'Multiple errors during Files provider teardown');
  }
}

export function createFilesProviderController(
  options: CreateFilesProviderControllerOptions = {},
): FilesProviderController {
  const platform = options.platform ?? resolveDefaultFilesProviderPlatform();
  const domainId = options.domainId?.trim() || DEFAULT_FILE_PROVIDER_DOMAIN_ID;
  const displayName = options.displayName?.trim() || DEFAULT_FILE_PROVIDER_DISPLAY_NAME;

  const fileProvider: NativeFileProviderBridge | null =
    platform === 'ios'
      ? options.fileProvider !== undefined
        ? options.fileProvider
        : isNativeOutpostFileProviderAvailable()
          ? createNativeFileProviderBridge()
          : null
      : null;

  const documentsProvider: NativeDocumentsProviderBridge | null =
    platform === 'android'
      ? options.documentsProvider !== undefined
        ? options.documentsProvider
        : isNativeOutpostDocumentsProviderAvailable()
          ? createNativeDocumentsProviderBridge()
          : null
      : null;

  const supported =
    (platform === 'ios' && fileProvider !== null) ||
    (platform === 'android' && documentsProvider !== null);

  let state: FilesProviderSnapshot = {
    platform,
    supported,
    hydrated: false,
    enabled: false,
    updating: false,
    lastError: null,
  };

  const listeners = new Set<() => void>();

  // Pending microtask batch for coalescing synchronous Drive change notifications.
  let pendingBatch: {
    hasExplicitTrigger: boolean;
    parentIds: Set<string>;
    promise: Promise<boolean>;
  } | null = null;

  function emit(): void {
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function setState(patch: Partial<FilesProviderSnapshot>): FilesProviderSnapshot {
    state = { ...state, ...patch };
    emit();
    return state;
  }

  async function applyNativeEnabled(nextEnabled: boolean): Promise<void> {
    if (platform === 'ios' && fileProvider) {
      if (nextEnabled) {
        await fileProvider.registerDomain({ domainId, displayName });
      } else {
        await fileProvider.removeDomain(domainId);
        await fileProvider.clearState();
      }
      return;
    }

    if (platform === 'android' && documentsProvider) {
      if (nextEnabled) {
        await documentsProvider.setEnabled(true);
      } else {
        await documentsProvider.setEnabled(false);
        await documentsProvider.clearState();
        await documentsProvider.notifyRootsChanged();
      }
    }
  }

  async function flushPendingDriveSignals(
    parentIds: ReadonlySet<string>,
  ): Promise<boolean> {
    if (!state.enabled || !supported) {
      return false;
    }

    try {
      if (platform === 'ios' && fileProvider) {
        return await fileProvider.signalEnumerator({
          domainId,
          containerIdentifier: 'workingSet',
        });
      }

      if (platform === 'android' && documentsProvider) {
        const targets =
          parentIds.size > 0
            ? [...parentIds]
            : [DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID];
        let signaled = false;
        for (const parentId of targets) {
          const ok = await documentsProvider.notifyDocumentsChanged(parentId);
          if (ok) {
            signaled = true;
          }
        }
        return signaled;
      }
    } catch {
      return false;
    }

    return false;
  }

  return {
    getSnapshot: () => state,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    isEnabled: () => state.enabled,

    async hydrateFromSettings(settingsStore): Promise<FilesProviderSnapshot> {
      let savedEnabled = false;
      if (settingsStore) {
        try {
          savedEnabled = await settingsStore.getBoolean(
            DEVICE_SETTING_KEYS.driveInFilesApp,
            false,
          );
        } catch {
          savedEnabled = false;
        }
      }

      if (!supported) {
        return setState({
          hydrated: true,
          enabled: false,
          updating: false,
          lastError: null,
        });
      }

      try {
        if (savedEnabled) {
          await applyNativeEnabled(true);
        } else if (platform === 'ios' && fileProvider) {
          const domains = await fileProvider.listDomains();
          if (domains.some((domain) => domain.id === domainId)) {
            await applyNativeEnabled(false);
          }
        } else if (platform === 'android' && documentsProvider) {
          const currentlyEnabled = await documentsProvider.isEnabled();
          if (currentlyEnabled) {
            await applyNativeEnabled(false);
          }
        }

        return setState({
          hydrated: true,
          enabled: savedEnabled,
          updating: false,
          lastError: null,
        });
      } catch (error) {
        return setState({
          hydrated: true,
          enabled: savedEnabled,
          updating: false,
          lastError: errorMessage(
            error,
            'Could not sync Drive with the Files app on this device.',
          ),
        });
      }
    },

    async setEnabled(nextEnabled, settingsStore): Promise<SetFilesProviderEnabledResult> {
      if (!supported) {
        const message = 'Files app integration is not available on this device.';
        setState({ lastError: message, hydrated: true, updating: false });
        return { ok: false, error: message };
      }

      const previousEnabled = state.enabled;
      setState({ updating: true, lastError: null });

      try {
        await applyNativeEnabled(nextEnabled);
      } catch (error) {
        const message = errorMessage(
          error,
          nextEnabled
            ? 'Could not enable Drive in the Files app.'
            : 'Could not disable Drive in the Files app.',
        );
        setState({
          enabled: previousEnabled,
          hydrated: true,
          updating: false,
          lastError: message,
        });
        return { ok: false, error: message };
      }

      if (settingsStore) {
        try {
          await settingsStore.setBoolean(DEVICE_SETTING_KEYS.driveInFilesApp, nextEnabled);
        } catch (error) {
          // Best-effort revert so native Files state never drifts from device settings.
          await applyNativeEnabled(previousEnabled).catch(() => undefined);
          const message = errorMessage(error, 'Could not save this setting.');
          setState({
            enabled: previousEnabled,
            hydrated: true,
            updating: false,
            lastError: message,
          });
          return { ok: false, error: message };
        }
      }

      setState({
        enabled: nextEnabled,
        hydrated: true,
        updating: false,
        lastError: null,
      });
      return { ok: true };
    },

    async notifyDriveChanges(changes): Promise<boolean> {
      if (!state.enabled || !supported) {
        return false;
      }

      const parentIdsToAdd: string[] = [];
      if (changes === undefined) {
        parentIdsToAdd.push(DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID);
      } else {
        const matching = changes.filter(isFilesProviderDriveSyncChange);
        if (matching.length === 0) {
          return false;
        }
        for (const change of matching) {
          const parentId = change.parent_id?.trim() || DEFAULT_DOCUMENTS_ROOT_DOCUMENT_ID;
          parentIdsToAdd.push(parentId);
        }
      }

      if (!pendingBatch) {
        const batchParentIds = new Set<string>(parentIdsToAdd);
        const batchPromise = Promise.resolve().then(async () => {
          const current = pendingBatch;
          pendingBatch = null;
          return flushPendingDriveSignals(current?.parentIds ?? batchParentIds);
        });
        pendingBatch = {
          hasExplicitTrigger: changes === undefined,
          parentIds: batchParentIds,
          promise: batchPromise,
        };
      } else {
        for (const parentId of parentIdsToAdd) {
          pendingBatch.parentIds.add(parentId);
        }
      }

      return pendingBatch.promise;
    },

    async teardown(): Promise<void> {
      pendingBatch = null;
      setState({
        enabled: false,
        hydrated: false,
        updating: false,
        lastError: null,
      });

      await teardownNativeFilesProviders({
        platform,
        fileProvider,
        documentsProvider,
      });
    },
  };
}
