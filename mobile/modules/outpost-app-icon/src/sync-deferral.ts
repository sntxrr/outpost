import { useEffect, useSyncExternalStore } from 'react';

const activeDeferrals = new Set<symbol>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) {
    if (listeners.has(listener)) {
      listener();
    }
  }
}

export function isAppIconSyncDeferred(): boolean {
  return activeDeferrals.size > 0;
}

export function subscribeAppIconSyncDeferral(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function acquireAppIconSyncDeferral(): () => void {
  const token = Symbol('app-icon-sync-deferral');
  const wasDeferred = activeDeferrals.size > 0;
  activeDeferrals.add(token);
  if (!wasDeferred) {
    notify();
  }
  return () => {
    if (activeDeferrals.delete(token) && activeDeferrals.size === 0) {
      notify();
    }
  };
}

export function resetAppIconSyncDeferralsForTests(): void {
  const hadAny = activeDeferrals.size > 0;
  activeDeferrals.clear();
  if (hadAny) {
    notify();
  }
}

/**
 * Defers automatic iOS Home Screen icon changes while `active` is true (e.g.
 * while the User is actively browsing palettes on Appearance or toggling mode
 * in the User Menu popover), so iOS shows its system icon-changed alert at most
 * once when the User leaves Appearance or closes the menu.
 */
export function useDeferAppIconSync(active: boolean): void {
  useEffect(() => {
    if (!active) {
      return;
    }
    return acquireAppIconSyncDeferral();
  }, [active]);
}

export function useIsAppIconSyncDeferred(): boolean {
  return useSyncExternalStore(
    subscribeAppIconSyncDeferral,
    isAppIconSyncDeferred,
    isAppIconSyncDeferred,
  );
}
