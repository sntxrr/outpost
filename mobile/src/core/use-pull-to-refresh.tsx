import * as Haptics from 'expo-haptics';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshControl } from 'react-native';

import { useTheme } from '../theme';
import { useOptionalMobileRuntime } from './mobile-runtime-context';

export interface UsePullToRefreshOptions {
  /** Optional screen-specific refresh work run alongside the Workspace sync engine. */
  readonly onRefresh?: () => void | Promise<void>;
  /** Accessibility/test identifier for the RefreshControl. */
  readonly testID?: string;
}

export interface PullToRefreshResult {
  readonly refreshing: boolean;
  readonly onRefresh: () => Promise<void>;
  readonly refreshControl: React.ReactElement;
}

/**
 * Shared pull-to-refresh hook for Outpost mobile list screens (Email, Tasks,
 * Notes, Calendar, Contacts, Drive, Settings).
 *
 * Triggers `MobileSyncEngine.triggerSyncNow()` (plus any pending-changes flush
 * and optional screen-specific refresh handler) and awaits catch-up completion
 * via the sync engine's state transitions, styled with the active theme's accent.
 */
export function usePullToRefresh(
  options?: UsePullToRefreshOptions,
): PullToRefreshResult {
  const mobileRuntime = useOptionalMobileRuntime();
  const { theme } = useTheme();
  const [refreshing, setRefreshing] = useState(false);

  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const onRefreshRef = useRef(options?.onRefresh);
  const activeSyncCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeSyncCleanupRef.current?.();
      activeSyncCleanupRef.current = null;
    };
  }, []);

  useEffect(() => {
    onRefreshRef.current = options?.onRefresh;
  }, [options?.onRefresh]);

  const onRefresh = useCallback(async () => {
    if (inFlightRef.current) {
      return;
    }
    inFlightRef.current = true;
    setRefreshing(true);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);

    try {
      const tasks: Promise<unknown>[] = [];

      const custom = onRefreshRef.current;
      if (custom) {
        tasks.push(Promise.resolve(custom()).catch(() => undefined));
      }

      const queueEngine = mobileRuntime?.queueEngine ?? null;
      if (queueEngine) {
        tasks.push(queueEngine.flush({ ignoreBackoff: true }).catch(() => undefined));
      }

      const syncEngine = mobileRuntime?.syncEngine ?? null;
      if (syncEngine) {
        tasks.push(
          new Promise<void>((resolve) => {
            let sawCatchUp = false;
            let settled = false;
            let unsubscribe: (() => void) | null = null;
            const finish = () => {
              if (settled) {
                return;
              }
              settled = true;
              clearTimeout(safetyTimer);
              unsubscribe?.();
              if (activeSyncCleanupRef.current === finish) {
                activeSyncCleanupRef.current = null;
              }
              resolve();
            };
            activeSyncCleanupRef.current = finish;

            const safetyTimer = setTimeout(finish, 8000);
            unsubscribe = syncEngine.subscribe((snapshot) => {
              if (snapshot.sseState === 'catching_up') {
                sawCatchUp = true;
                return;
              }
              if (
                sawCatchUp ||
                snapshot.sseState === 'connected' ||
                snapshot.sseState === 'reconnecting' ||
                snapshot.sseState === 'stopped' ||
                snapshot.sseState === 'revoked' ||
                snapshot.sseState === 'blocked_app_too_old'
              ) {
                finish();
              }
            });

            const before = syncEngine.getSnapshot();
            syncEngine.triggerSyncNow();
            const after = syncEngine.getSnapshot();
            if (after.sseState === 'catching_up') {
              sawCatchUp = true;
            } else if (
              after === before &&
              (after.sseState === 'idle' ||
                after.sseState === 'background_paused' ||
                after.sseState === 'stopped' ||
                after.sseState === 'revoked' ||
                after.sseState === 'blocked_app_too_old')
            ) {
              finish();
            }
          }),
        );
      }

      await Promise.all(tasks);
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) {
        setRefreshing(false);
      }
    }
  }, [mobileRuntime?.queueEngine, mobileRuntime?.syncEngine]);

  const refreshControl = useMemo(
    () => (
      <RefreshControl
        testID={options?.testID}
        refreshing={refreshing}
        onRefresh={() => void onRefresh()}
        tintColor={theme.colors.accent}
        colors={[theme.colors.accent]}
        progressBackgroundColor={theme.colors.bgElevated}
      />
    ),
    [
      onRefresh,
      options?.testID,
      refreshing,
      theme.colors.accent,
      theme.colors.bgElevated,
    ],
  );

  return {
    refreshing,
    onRefresh,
    refreshControl,
  };
}
