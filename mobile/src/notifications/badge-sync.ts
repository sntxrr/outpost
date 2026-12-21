import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClientContext, type QueryClient } from '@tanstack/react-query';
import { useContext, useEffect, useMemo, useRef } from 'react';
import { AppState } from 'react-native';

import {
  createNativeOutpostPushBridge,
  type OutpostPushBridge,
} from '../../modules/outpost-push/src';
import { useOptionalCoreRuntime } from '../core';
import {
  SHELL_BADGE_QUERY_KEYS,
  useShellBadgeCounts,
  type ShellBadgeMode,
  type ShellBadgeSnapshot,
} from '../navigation/badge-counts';

function clampNonNegativeInt(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

/**
 * Maps Outpost Workspace badge state to the OS home-screen badge count:
 * - `count`: exact `mailUnread + tasksDue` integer on iOS.
 * - `dot` / `off`: `0` on the iOS home screen (in-app dots and Android launcher
 *   notification dots stay independent of the numeric iOS badge).
 */
export function computeOsBadgeCount(
  snapshot: Pick<ShellBadgeSnapshot, 'mode' | 'mailUnread' | 'tasksDue'>,
): number {
  if (snapshot.mode !== 'count') {
    return 0;
  }
  return clampNonNegativeInt(snapshot.mailUnread) + clampNonNegativeInt(snapshot.tasksDue);
}

export interface BadgeSyncControllerOptions {
  readonly pushBridge?: Pick<OutpostPushBridge, 'isAvailable' | 'setBadgeCount'>;
}

export interface BadgeSyncController {
  sync(
    snapshot: Pick<ShellBadgeSnapshot, 'mode' | 'mailUnread' | 'tasksDue'>,
    options?: { readonly force?: boolean },
  ): Promise<boolean>;
  getLastAppliedCount(): number | null;
  reset(): void;
}

/**
 * Deduplicated bridge pushing computed OS badge counts to native `outpost-push.setBadgeCount`.
 */
export function createBadgeSyncController(
  options: BadgeSyncControllerOptions = {},
): BadgeSyncController {
  const pushBridge = options.pushBridge ?? createNativeOutpostPushBridge();
  let lastAppliedCount: number | null = null;

  return {
    async sync(snapshot, syncOptions): Promise<boolean> {
      if (!pushBridge.isAvailable()) {
        return false;
      }
      const nextCount = computeOsBadgeCount(snapshot);
      if (!syncOptions?.force && lastAppliedCount === nextCount) {
        return true;
      }
      try {
        const applied = await pushBridge.setBadgeCount(nextCount);
        lastAppliedCount = nextCount;
        return applied;
      } catch {
        return false;
      }
    },

    getLastAppliedCount(): number | null {
      return lastAppliedCount;
    },

    reset(): void {
      lastAppliedCount = null;
    },
  };
}

function isQueryPendingWithoutData(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
): boolean {
  const state = queryClient.getQueryState(queryKey);
  return Boolean(state && state.data === undefined && state.status === 'pending');
}

export interface UseOsBadgeSyncOptions {
  readonly pushBridge?: Pick<OutpostPushBridge, 'isAvailable' | 'setBadgeCount'>;
  readonly enabled?: boolean;
  /** Optional explicit snapshot override (bypasses `useShellBadgeCounts` queries). */
  readonly counts?: ShellBadgeSnapshot;
  readonly apiClient?: OutpostApiClient | null;
  readonly now?: () => Date;
  readonly timeZone?: string;
}

export interface UseOsBadgeSyncResult {
  readonly targetCount: number;
  readonly mode: ShellBadgeMode;
  readonly mailUnread: number;
  readonly tasksDue: number;
}

/**
 * Connects `useShellBadgeCounts` (`badge_mode`, `mailUnread + tasksDue`) to native
 * `outpost-push.setBadgeCount`. Avoids flashing `0` while initial badge queries are
 * still loading on cold launch.
 */
export function useOsBadgeSync(options: UseOsBadgeSyncOptions = {}): UseOsBadgeSyncResult {
  const queryClient = useContext(QueryClientContext);
  const coreRuntime = useOptionalCoreRuntime();

  const resolvedBridge = useMemo(
    () => options.pushBridge ?? createNativeOutpostPushBridge(),
    [options.pushBridge],
  );

  const isSignedIn = !coreRuntime || coreRuntime.authSession.state.status === 'signed_in';
  const enabled = (options.enabled ?? true) && isSignedIn && resolvedBridge.isAvailable();
  const useLiveCounts = options.counts === undefined;

  const liveCounts = useShellBadgeCounts({
    enabled: enabled && useLiveCounts,
    apiClient: options.apiClient,
    now: options.now,
    timeZone: options.timeZone,
  });

  const activeCounts: ShellBadgeSnapshot = options.counts ?? liveCounts;
  const targetCount = computeOsBadgeCount(activeCounts);

  const controller = useMemo(
    () => createBadgeSyncController({ pushBridge: resolvedBridge }),
    [resolvedBridge],
  );

  // Reset deduplication cache whenever sign-out/disable occurs so re-signing in
  // always applies the fresh badge count cleanly.
  useEffect(() => {
    if (!enabled) {
      controller.reset();
    }
  }, [controller, enabled]);

  const initialQueriesPending = (() => {
    if (!useLiveCounts || !queryClient) {
      return false;
    }
    if (isQueryPendingWithoutData(queryClient, SHELL_BADGE_QUERY_KEYS.preferences)) {
      return true;
    }
    if (activeCounts.mode === 'count') {
      return (
        isQueryPendingWithoutData(queryClient, SHELL_BADGE_QUERY_KEYS.mailAccounts) ||
        isQueryPendingWithoutData(queryClient, SHELL_BADGE_QUERY_KEYS.mailFolders) ||
        isQueryPendingWithoutData(
          queryClient,
          SHELL_BADGE_QUERY_KEYS.taskCounts(liveCounts.timeZone),
        )
      );
    }
    return false;
  })();

  const latestCountsRef = useRef<ShellBadgeSnapshot>(activeCounts);
  useEffect(() => {
    latestCountsRef.current = activeCounts;
  }, [activeCounts]);

  useEffect(() => {
    if (!enabled || initialQueriesPending) {
      return;
    }
    void controller.sync({
      mode: activeCounts.mode,
      mailUnread: activeCounts.mailUnread,
      tasksDue: activeCounts.tasksDue,
    });
  }, [
    activeCounts.mailUnread,
    activeCounts.mode,
    activeCounts.tasksDue,
    controller,
    enabled,
    initialQueriesPending,
  ]);

  // Force-reconcile on foreground resume so native background badge changes
  // (APNs badge payloads or native delivered-notification sweeps) never leave
  // a stale OS badge when JS counts have not changed.
  useEffect(() => {
    if (!enabled) {
      return;
    }
    const forceResync = () => {
      if (initialQueriesPending) {
        return;
      }
      const cur = latestCountsRef.current;
      void controller.sync(
        {
          mode: cur.mode,
          mailUnread: cur.mailUnread,
          tasksDue: cur.tasksDue,
        },
        { force: true },
      );
    };

    if (coreRuntime?.foregroundLifecycle) {
      return coreRuntime.foregroundLifecycle.subscribe((next) => {
        if (next === 'foreground') {
          forceResync();
        }
      });
    }

    const sub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        forceResync();
      }
    });
    return () => {
      sub.remove();
    };
  }, [controller, coreRuntime?.foregroundLifecycle, enabled, initialQueriesPending]);

  return {
    targetCount,
    mode: activeCounts.mode,
    mailUnread: activeCounts.mailUnread,
    tasksDue: activeCounts.tasksDue,
  };
}

export type OsBadgeSyncBridgeProps = UseOsBadgeSyncOptions;

/** Zero-render bridge component mounted inside `RootProviders` to sync OS badges. */
export function OsBadgeSyncBridge(props: OsBadgeSyncBridgeProps): null {
  useOsBadgeSync(props);
  return null;
}
