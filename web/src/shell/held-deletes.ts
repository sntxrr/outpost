/*
 * Shell-owned Held-Delete Coordinator.
 *
 * Pillars hold destructive deletes behind an Undo toast so the item disappears
 * immediately while the server request waits until the toast closes without
 * Undo. This coordinator owns the single page-lifecycle seam across all
 * Pillars:
 * - Normal toast close (without Undo): runs the adapter's async `commit()`.
 * - Sign-out (`flush(): Promise<void>`): flushes every waiting held delete
 *   asynchronously (and awaits any already in-flight commits) before the
 *   session is revoked, closing their Undo toasts without blocking sign-out on
 *   post-delete UI query reloads.
 * - Page unload (`flushSync()` on `pagehide`): dispatches every unsent held
 *   delete synchronously via keepalive, guarded by a `WeakSet` so an entry can
 *   never be sent twice across back-forward-cache transitions.
 * - Back-forward-cache restore (`pageshow` with `persisted: true`): closes
 *   stale Undo toasts for deletes already sent on `pagehide` and settles them
 *   (calling `onCommitted` or `onError` when `commitSync()` returned a promise)
 *   without re-sending the delete.
 */
import {
  closeToast,
  showToast,
  type ToastOptions,
  type ToastTitleParts,
} from '../components/ui/toast';

export interface HeldDeleteToastHost {
  show: (options: ToastOptions) => string;
  close: (id: string) => void;
}

export interface HeldDeleteWindowTarget {
  addEventListener(type: 'pagehide', listener: () => void): void;
  addEventListener(type: 'pageshow', listener: (event: { persisted: boolean }) => void): void;
  removeEventListener(type: 'pagehide', listener: () => void): void;
  removeEventListener(type: 'pageshow', listener: (event: { persisted: boolean }) => void): void;
}

export interface HeldDeleteOptions {
  /** Optional stable toast ID. */
  id?: string;
  /** Undo toast message. */
  message: string;
  /** Optional structured single-line truncation parts for quoted item titles. */
  titleParts?: ToastTitleParts;
  /** Optional secondary Undo toast detail line. */
  detail?: string;
  /**
   * Asynchronous commit called when the Undo toast closes without Undo or
   * during explicit `flush()` (sign-out).
   */
  commit: () => Promise<unknown>;
  /**
   * Synchronous keepalive dispatch called during `pagehide` (`flushSync()`).
   * May return the underlying keepalive promise so a back-forward-cache
   * restore (`pageshow`) can distinguish success from failure.
   */
  commitSync: () => Promise<unknown> | void;
  /** Called when the user triggers Undo before the delete has been sent. */
  onUndo?: () => void;
  /**
   * Called after `commit()` succeeds on normal toast close, or after a
   * back-forward-cache `pageshow` closes the toast of a `flushSync()` delete
   * that succeeded (or returned void).
   */
  onCommitted?: () => Promise<void> | void;
  /**
   * Called after `commit()` succeeds during `flush()` (sign-out) to release
   * local held state without waiting on UI refetches that sign-out will discard.
   * Defaults to nothing if omitted.
   */
  onFlushed?: () => void;
  /** Called when `commit()` rejects, or when a `commitSync()` promise rejects after bfcache restore. */
  onError?: (error: unknown) => Promise<void> | void;
}

export interface HeldDeleteCoordinator {
  /** Holds a delete behind an Undo toast and registers it for sign-out and unload flushing. */
  hold: (options: HeldDeleteOptions) => string;
  /**
   * Asynchronously flushes all waiting held deletes (closing their open Undo
   * toasts) and waits for their delete requests (plus any already in-flight
   * delete requests) to finish. Never blocks on post-commit UI reloads and
   * never rejects.
   */
  flush: () => Promise<void>;
  /**
   * Synchronously dispatches all unsent held deletes via keepalive (called on
   * `pagehide`). Deduplicates via a `WeakSet` so no entry is ever sent twice.
   */
  flushSync: () => void;
  /** Removes the coordinator's window lifecycle listeners. */
  dispose: () => void;
}

const defaultToastHost: HeldDeleteToastHost = {
  show: showToast,
  close: (id) => closeToast(id),
};

export function createHeldDeleteCoordinator(deps?: {
  toasts?: HeldDeleteToastHost;
  target?: HeldDeleteWindowTarget;
}): HeldDeleteCoordinator {
  const toastHost = deps?.toasts ?? defaultToastHost;
  const target: HeldDeleteWindowTarget | undefined = deps && 'target' in deps
    ? deps.target
    : typeof window !== 'undefined'
      ? window
      : undefined;

  const active = new Set<HeldDeleteOptions>();
  // Entries already dispatched (async or sync), so nothing sends one twice
  // across pagehide / bfcache pageshow / sign-out flush / late toast close.
  const sent = new WeakSet<HeldDeleteOptions>();
  // Entries dispatched synchronously on pagehide whose post-commit UI reload
  // still needs to run if the page returns from bfcache.
  const sentSync = new WeakSet<HeldDeleteOptions>();
  const syncResults = new WeakMap<HeldDeleteOptions, Promise<unknown>>();
  const settledAfterSync = new WeakSet<HeldDeleteOptions>();
  // Open Undo toast ID for each held entry so bfcache pageshow and sign-out
  // flush can close stale toasts.
  const openToasts = new Map<HeldDeleteOptions, string>();
  // In-flight delete requests only (excluding post-commit UI reloads) so
  // sign-out waits for server deletes without blocking on query refetches.
  const inFlightCommits = new Set<Promise<unknown>>();

  function trackCommit(promise: Promise<unknown>): Promise<void> {
    const settled = promise.then(() => undefined, () => undefined);
    inFlightCommits.add(settled);
    void settled.finally(() => {
      inFlightCommits.delete(settled);
    });
    return settled;
  }

  function runAsyncCommit(entry: HeldDeleteOptions, flushing: boolean): Promise<void> {
    sent.add(entry);
    active.delete(entry);
    if (flushing) {
      const toastID = openToasts.get(entry);
      if (toastID !== undefined) {
        openToasts.delete(entry);
        toastHost.close(toastID);
      }
    }
    let commitResult: Promise<unknown>;
    try {
      commitResult = Promise.resolve(entry.commit());
    } catch (error: unknown) {
      commitResult = Promise.reject(error);
    }
    const tracked = trackCommit(commitResult);
    void commitResult
      .then(
        async () => {
          if (flushing) {
            entry.onFlushed?.();
          } else {
            await entry.onCommitted?.();
          }
        },
        async (error: unknown) => {
          await entry.onError?.(error);
        },
      )
      .catch(() => {});
    return tracked;
  }

  function flushSync(): void {
    for (const entry of [...active]) {
      if (sent.has(entry)) continue;
      sent.add(entry);
      sentSync.add(entry);
      active.delete(entry);
      try {
        const result = entry.commitSync();
        if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
          const promise = Promise.resolve(result);
          // Prevent unhandled rejection if the page never returns from bfcache.
          promise.catch(() => {});
          syncResults.set(entry, promise);
        }
      } catch {
        // One failing keepalive adapter must not prevent other held deletes
        // from flushing during pagehide.
      }
    }
  }

  async function flush(): Promise<void> {
    const waiting = [...active].filter((entry) => !sent.has(entry));
    const started = waiting.map((entry) => runAsyncCommit(entry, true));
    await Promise.allSettled([...inFlightCommits, ...started]);
  }

  function onPageHide(): void {
    flushSync();
  }

  function onPageShow(event: { persisted: boolean }): void {
    if (!event.persisted) return;
    for (const [entry, toastID] of [...openToasts.entries()]) {
      if (sent.has(entry)) {
        toastHost.close(toastID);
      }
    }
  }

  if (target) {
    target.addEventListener('pagehide', onPageHide);
    target.addEventListener('pageshow', onPageShow);
  }

  return {
    hold(entry) {
      active.add(entry);
      let undone = false;
      const toastID = toastHost.show({
        id: entry.id,
        message: entry.message,
        ...(entry.titleParts ? { titleParts: entry.titleParts } : {}),
        ...(entry.detail ? { detail: entry.detail } : {}),
        action: {
          label: 'Undo',
          run: () => {
            if (undone || sent.has(entry)) return;
            undone = true;
            active.delete(entry);
            openToasts.delete(entry);
            entry.onUndo?.();
          },
        },
        onClose: ({ acted }) => {
          openToasts.delete(entry);
          if (undone) return;
          // A delete already dispatched on pagehide or sign-out cannot be undone.
          if (acted && !sent.has(entry)) {
            undone = true;
            active.delete(entry);
            entry.onUndo?.();
            return;
          }
          if (sentSync.has(entry)) {
            active.delete(entry);
            if (!settledAfterSync.has(entry)) {
              settledAfterSync.add(entry);
              const syncPromise = syncResults.get(entry);
              void (syncPromise ?? Promise.resolve())
                .then(
                  async () => {
                    await entry.onCommitted?.();
                  },
                  async (error: unknown) => {
                    await entry.onError?.(error);
                  },
                )
                .catch(() => {});
            }
            return;
          }
          if (sent.has(entry)) return;
          void runAsyncCommit(entry, false);
        },
      });
      if (active.has(entry) || sentSync.has(entry)) {
        openToasts.set(entry, toastID);
      }
      return toastID;
    },
    flush,
    flushSync,
    dispose() {
      if (target) {
        target.removeEventListener('pagehide', onPageHide);
        target.removeEventListener('pageshow', onPageShow);
      }
    },
  };
}

export const heldDeleteCoordinator = createHeldDeleteCoordinator();

/** Flushes all waiting and in-flight held deletes across Pillars before sign-out. */
export function flushHeldDeletes(): Promise<void> {
  return heldDeleteCoordinator.flush();
}

/** Synchronously flushes all unsent held deletes via keepalive. */
export function flushHeldDeletesSync(): void {
  heldDeleteCoordinator.flushSync();
}
