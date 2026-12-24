import * as Haptics from 'expo-haptics';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshControl } from 'react-native';

import type { MobileSyncEngine } from '../sync';
import { useTheme } from '../theme';
import { useOptionalMobileRuntime } from './mobile-runtime-context';

/** Default overall pull-to-refresh budget (~12s total across all 4 sequential steps). */
export const DEFAULT_PULL_TO_REFRESH_TIMEOUT_MS = 12_000;
/** Default cap (ms) on waiting for step 1 (`Pending Changes` flush) before continuing. */
export const DEFAULT_QUEUE_FLUSH_WAIT_MS = 3_000;
/** Default bounded upstream sync wait cap (~6–8s) before proceeding to delta catch-up and refetch. */
export const DEFAULT_UPSTREAM_SYNC_WAIT_MS = 7_000;
/** Budget reserved for steps 3 & 4 (delta catch-up + active query refetch) when computing upstream budget. */
export const DEFAULT_PULL_TO_REFRESH_TAIL_RESERVE_MS = 3_000;

export interface PullToRefreshUpstreamSyncContext {
  /** Aborted when the upstream wait cap, overall budget, or component unmount fires. */
  readonly signal: AbortSignal;
  /** Remaining milliseconds in the upstream sync budget (capped by overall remaining budget minus tail reserve). */
  readonly maxWaitMs: number;
  /** Live `MobileSyncEngine` when signed in (exposes `subscribeEvents` for `job.updated`). */
  readonly syncEngine: MobileSyncEngine | null;
}

export interface UsePullToRefreshOptions {
  /**
   * Optional screen-specific refresh work (step 4: invalidate and await active
   * query refetches before dismissing the spinner). Backward-compatible across
   * all non-Email/Calendar screens (Drive, Tasks, Contacts, Notes, Settings).
   */
  readonly onRefresh?: () => void | Promise<void>;
  /**
   * Optional step-2 upstream sync work (e.g. Mail IMAP account sync or external
   * Calendar connection refresh) executed strictly after Pending Changes flush
   * and before delta catch-up and query refetch. Bounded by `upstreamTimeoutMs`.
   */
  readonly onUpstreamSync?: (
    context: PullToRefreshUpstreamSyncContext,
  ) => void | Promise<void>;
  /** Accessibility/test identifier for the RefreshControl. */
  readonly testID?: string;
  /**
   * Hard upper bound (ms) before pull-to-refresh settles even if queue flush,
   * upstream sync, delta catch-up, or query refetch hangs (default 12000ms).
   */
  readonly safetyTimeoutMs?: number;
  /**
   * Bounded wait cap (ms) for step 1 (`Pending Changes` flush) so a slow offline
   * queue item keeps draining in the background instead of starving steps 2–4
   * (default 3000ms).
   */
  readonly flushTimeoutMs?: number;
  /**
   * Bounded cap (ms) for step 2 (`onUpstreamSync`) before moving on to delta
   * catch-up and query refetch (default 7000ms).
   */
  readonly upstreamTimeoutMs?: number;
}

export interface PullToRefreshResult {
  readonly refreshing: boolean;
  readonly onRefresh: () => Promise<void>;
  readonly refreshControl: React.ReactElement;
}

function runNonFatal(fn: () => unknown): Promise<void> {
  return (async () => {
    try {
      await fn();
    } catch {
      // Pull-to-refresh steps degrade non-fatally so subsequent steps still run.
    }
  })();
}

/**
 * Shared sequential pull-to-refresh hook for Outpost mobile screens (Email,
 * Calendar, Tasks, Contacts, Notes, Drive, Settings).
 *
 * Sequences every screen under an explicit overall budget (~12s total, ~3s flush
 * cap, ~7s bounded upstream wait, ~3s tail reserve for catch-up + query refetch):
 *   1. Flush `Pending Changes` (`ignoreBackoff: true`), capped so queued uploads
 *      continue in the background instead of starving subsequent steps.
 *   2. Trigger optional upstream sync (`onUpstreamSync`, bounded by `upstreamTimeoutMs`
 *      and remaining overall budget minus tail reserve).
 *   3. Run an awaitable delta catch-up on `MobileSyncEngine` (`catchUpNow`) without
 *      tearing down a healthy foreground SSE stream (full reconnect reserved for
 *      disconnected/stale recovery).
 *   4. Invalidate and await active query refetches (`onRefresh`) before dismissing
 *      the spinner (and still kick off `onRefresh` non-blocking if the overall
 *      budget expired while still mounted).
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
  const onUpstreamSyncRef = useRef(options?.onUpstreamSync);
  const safetyTimeoutMs = Math.max(
    1,
    Math.floor(options?.safetyTimeoutMs ?? DEFAULT_PULL_TO_REFRESH_TIMEOUT_MS),
  );
  const flushTimeoutMs = Math.max(
    1,
    Math.floor(options?.flushTimeoutMs ?? DEFAULT_QUEUE_FLUSH_WAIT_MS),
  );
  const upstreamTimeoutMs = Math.max(
    1,
    Math.floor(options?.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_SYNC_WAIT_MS),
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
    onUpstreamSyncRef.current = options?.onUpstreamSync;
  }, [options?.onRefresh, options?.onUpstreamSync]);

  const onRefresh = useCallback(async () => {
    if (inFlightRef.current) {
      return;
    }
    inFlightRef.current = true;
    setRefreshing(true);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);

    const startedAt = Date.now();
    const overallController = new AbortController();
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
      overallController.abort();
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

    const remainingOverallMs = () => Math.max(0, safetyTimeoutMs - (Date.now() - startedAt));
    const isStopped = () => overallSettled || overallController.signal.aborted;
    const raceWithOverall = (work: Promise<void>) =>
      Promise.race([work, overallGuardPromise]);
    const tailReserveMs = Math.min(
      DEFAULT_PULL_TO_REFRESH_TAIL_RESERVE_MS,
      Math.floor(safetyTimeoutMs / 4),
    );

    const queueEngine = mobileRuntime?.queueEngine ?? null;
    const syncEngine = mobileRuntime?.syncEngine ?? null;
    let refetchStarted = false;

    try {
      // Step 1: Flush Pending Changes (`ignoreBackoff: true`), capped so slow
      // queued uploads continue draining in the background instead of starving steps 2–4.
      if (queueEngine && !isStopped()) {
        const flushBudgetMs = Math.min(
          flushTimeoutMs,
          Math.max(1, remainingOverallMs() - tailReserveMs),
        );
        let resolveFlushGuard!: () => void;
        const flushGuard = new Promise<void>((resolve) => {
          resolveFlushGuard = resolve;
        });
        const flushTimer = setTimeout(resolveFlushGuard, flushBudgetMs);
        try {
          await Promise.race([
            runNonFatal(() => queueEngine.flush({ ignoreBackoff: true })),
            flushGuard,
            overallGuardPromise,
          ]);
        } finally {
          clearTimeout(flushTimer);
        }
      }

      // Step 2: Optional upstream sync (e.g. Email IMAP / Calendar connections) under bounded cap,
      // always reserving time for step 3 (catch-up) and step 4 (active query refetch).
      const upstreamSync = onUpstreamSyncRef.current;
      if (upstreamSync && !isStopped()) {
        const availableForUpstream = Math.max(0, remainingOverallMs() - tailReserveMs);
        const budgetMs = Math.min(upstreamTimeoutMs, availableForUpstream);
        if (budgetMs > 0) {
          const upstreamController = new AbortController();
          const onOverallAbort = () => upstreamController.abort();
          overallController.signal.addEventListener('abort', onOverallAbort, { once: true });

          let resolveUpstreamGuard!: () => void;
          const upstreamGuard = new Promise<void>((resolve) => {
            resolveUpstreamGuard = resolve;
          });
          const upstreamTimer = setTimeout(() => {
            upstreamController.abort();
            resolveUpstreamGuard();
          }, budgetMs);

          try {
            await Promise.race([
              runNonFatal(() =>
                upstreamSync({
                  signal: upstreamController.signal,
                  maxWaitMs: budgetMs,
                  syncEngine,
                }),
              ),
              upstreamGuard,
              overallGuardPromise,
            ]);
          } finally {
            clearTimeout(upstreamTimer);
            overallController.signal.removeEventListener('abort', onOverallAbort);
            upstreamController.abort();
          }
        }
      }

      // Step 3: Awaitable delta catch-up without tearing down a healthy foreground SSE stream.
      // `overallController.signal` bounds wait time cleanly without overriding the engine's
      // standard request timeout on background reconnect recovery.
      if (syncEngine && !isStopped()) {
        await raceWithOverall(
          runNonFatal(() =>
            syncEngine.catchUpNow({
              signal: overallController.signal,
            }),
          ),
        );
      }

      // Step 4: Invalidate and await active query refetches before dismissing the spinner.
      const custom = onRefreshRef.current;
      if (custom && !isStopped()) {
        refetchStarted = true;
        await raceWithOverall(runNonFatal(() => custom()));
      } else if (custom && !refetchStarted && mountedRef.current) {
        // Overall budget ran out before step 4 started: still kick off query invalidation
        // non-blocking so the screen refreshes in the background rather than silently skipping it.
        refetchStarted = true;
        void runNonFatal(() => custom());
      }
    } finally {
      settleOverall();
      inFlightRef.current = false;
      if (mountedRef.current) {
        setRefreshing(false);
      }
    }
  }, [
    flushTimeoutMs,
    mobileRuntime?.queueEngine,
    mobileRuntime?.syncEngine,
    safetyTimeoutMs,
    upstreamTimeoutMs,
  ]);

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
