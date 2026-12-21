import React, { createContext, useContext, useMemo } from 'react';

import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { createDurableAvailableOfflineStore } from '@/storage';

import { expoPreviewFileOps, type DrivePreviewEnv } from './drive-file-source';

const DrivePreviewEnvContext = createContext<DrivePreviewEnv | null>(null);

/** Overrides the preview environment (tests, Storybook-style harnesses). */
export function DrivePreviewEnvProvider({
  value,
  children,
}: {
  readonly value: DrivePreviewEnv;
  readonly children: React.ReactNode;
}) {
  return <DrivePreviewEnvContext.Provider value={value}>{children}</DrivePreviewEnvContext.Provider>;
}

const noToken = async (): Promise<string | null> => null;

/**
 * Everything a preview needs to find bytes: the signed-in instance and token, the `2 GiB`
 * LRU cache and the `Available Offline` inventory in `durable.db`.
 */
export function useDrivePreviewEnv(): DrivePreviewEnv {
  const override = useContext(DrivePreviewEnvContext);
  const core = useOptionalCoreRuntime();
  const mobile = useOptionalMobileRuntime();
  const instanceUrl = core?.authSession.state.status === 'signed_in' ? core.authSession.state.instanceUrl : null;
  const authSession = core?.authSession ?? null;
  const storage = mobile?.storage ?? null;
  const automaticFileCache = mobile?.automaticFileCache ?? null;

  return useMemo<DrivePreviewEnv>(() => {
    if (override) return override;
    return {
      instanceUrl,
      getAccessToken: authSession ? async () => (await authSession.getAccessToken()) ?? null : noToken,
      automaticFileCache,
      automaticCacheDir: storage?.layout.automaticCacheDir ?? null,
      availableOfflineDir: storage?.layout.availableOfflineDir ?? null,
      offlineFiles: storage ? createDurableAvailableOfflineStore({ durableStore: storage.durable }) : null,
      fetchImpl: (input, init) => globalThis.fetch(input, init),
      fileOps: expoPreviewFileOps,
    };
  }, [authSession, automaticFileCache, instanceUrl, override, storage]);
}
