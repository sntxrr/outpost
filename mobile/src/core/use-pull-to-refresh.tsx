import * as Haptics from 'expo-haptics';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshControl } from 'react-native';

import { useTheme } from '../theme';
import { useOptionalMobileRuntime } from './mobile-runtime-context';

export const DEFAULT_PULL_TO_REFRESH_TIMEOUT_MS = 8_000;

export interface UsePullToRefreshOptions {
  /** Optional screen-specific refresh work run alongside the Workspace sync engine. */
  readonly onRefresh?: () => void | Promise<void>;
  /** Accessibility/test identifier for the RefreshControl. */
  readonly testID?: string;
  /**
   * Hard upper bound (ms) before pull-to-refresh settles even if a screen's
   * `onRefresh`, queue flush, or sync catch-up hangs (default 8000ms).
   */
  readonly safetyTimeoutMs?: number;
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
 * Bounded by a hard safety timeout so `refreshing` can never hang permanently.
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
  const safetyTimeoutMs = Math.max(
    1,
    Math.floor(options?.safetyTimeoutMs ?? DEFAULT_PULL_TO_REFRESH_TIMEOUT_MS),
  );
  const activeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeCleanupRef.current?.();
      activeCleanupRef.current = null;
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

    const cleanups: (() => void)[] = [];
    let overallSettled = false;
    let resolveOverallGuard!: () => void;
    const overallGuardPromise = new Promise<void>((resolve) => {
      resolveOverallGuard = resolve;
    });

    const settleOverall = () => {
      if (overallSettled) {
        return;
      }
      overallSettled = true;
      for (const cleanup of cleanups.splice(0, cleanups.length)) {
        try {
          cleanup();
        } catch {
          // Ignore cleanup errors during teardown.
        }
      }
      if (activeCleanupRef.current === settleOverall) {
        activeCleanupRef.current = null;
      }
      resolveOverallGuard();
    };
    activeCleanupRef.current = settleOverall;

    const overallTimer = setTimeout(settleOverall, safetyTimeoutMs);
    cleanups.push(() => clearTimeout(overallTimer));

    try {
      const tasks: Promise<unknown>[] = [];

      // Trigger sync FIRST so reachability/delta catch-up wakes up immediately,
      // even if a screen's custom refresh callback throws or rejects.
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
              unsubscribe?.();
              unsubscribe = null;
              resolve();
            };
            cleanups.push(finish);

            unsubscribe = syncEngine.subscribe((snapshot) => {
              if (snapshot.sseState === 'catching_up') {
                sawCatchUp = true;
                return;
              }
              // Once catch-up transitions out of `catching_up` (including to
              // `connecting` while SSE opens), delta sync is done.
              if (
                sawCatchUp ||
                snapshot.sseState === 'connecting' ||
                snapshot.sseState === 'connected' ||
                snapshot.sseState === 'reconnecting' ||
                snapshot.sseState === 'background_paused' ||
                snapshot.sseState === 'stopped' ||
                snapshot.sseState === 'revoked' ||
                snapshot.sseState === 'blocked_app_too_old'
              ) {
                finish();
              }
            });

            const before = syncEngine.getSnapshot();
            try {
              syncEngine.triggerSyncNow();
            } catch {
              finish();
              return;
            }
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

      const queueEngine = mobileRuntime?.queueEngine ?? null;
      if (queueEngine) {
        tasks.push(
          Promise.resolve()
            .then(() => queueEngine.flush({ ignoreBackoff: true }))
            .catch(() => undefined),
        );
      }

      const custom = onRefreshRef.current;
      if (custom) {
        tasks.push(
          Promise.resolve()
            .then(() => custom())
            .catch(() => undefined),
        );
      }

      if (tasks.length > 0) {
        await Promise.race([
          Promise.all(tasks).then(() => undefined),
          overallGuardPromise,
        ]);
      }
    } finally {
      settleOverall();
      inFlightRef.current = false;
      if (mountedRef.current) {
        setRefreshing(false);
      }
    }
  }, [mobileRuntime?.queueEngine, mobileRuntime?.syncEngine, safetyTimeoutMs]);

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
