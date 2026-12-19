import { useCallback, useEffect, useRef } from 'react';
import { useIsPhone } from './phone';

/**
 * History state key storing the active phone overlay stack (bottom -> top)
 * inside TanStack Router history entries without mutating URLs or corrupting
 * `__TSR_index`.
 */
export const OVERLAY_HISTORY_STATE_KEY = '__outpostOverlayStack';

/**
 * Shared phone overlay class names (styled in `web/src/components/ui/dialog.css`)
 * so native `<dialog>` overlays across features can opt into the exact same
 * phone bottom-sheet and full-screen page presentation as `Dialog` and `Sheet`.
 * Native `<dialog>` consumers should also import `components/ui/dialog.css`.
 */
export const PHONE_OVERLAY_CLASSES = {
  sheet: 'phone-overlay-sheet',
  page: 'phone-overlay-page',
  handle: 'phone-sheet-handle',
  pageBar: 'phone-page-bar',
} as const;

export interface OverlayHistoryState {
  __TSR_index?: number;
  __TSR_key?: string;
  key?: string;
  [key: string]: unknown;
}

export interface OverlayHistoryLocation {
  href: string;
  pathname: string;
  search: string;
  hash: string;
  state: OverlayHistoryState;
}

export interface OverlayHistoryBlockerArgs {
  currentLocation: OverlayHistoryLocation;
  nextLocation: OverlayHistoryLocation;
  action: string;
}

export interface OverlayHistoryBlocker {
  blockerFn: (args: OverlayHistoryBlockerArgs) => boolean | Promise<boolean>;
  enableBeforeUnload?: boolean | (() => boolean);
}

export interface OverlayRouterHistory {
  readonly location: OverlayHistoryLocation;
  subscribe: (
    cb: (event: { location: OverlayHistoryLocation; action: { type: string } }) => void,
  ) => () => void;
  push: (
    path: string,
    state?: Record<string, unknown>,
    navigateOpts?: { ignoreBlocker?: boolean },
  ) => void;
  replace: (
    path: string,
    state?: Record<string, unknown>,
    navigateOpts?: { ignoreBlocker?: boolean },
  ) => void;
  back: (navigateOpts?: { ignoreBlocker?: boolean }) => void;
  go: (index: number, navigateOpts?: { ignoreBlocker?: boolean }) => void;
  block: (blocker: OverlayHistoryBlocker) => () => void;
  flush?: () => void;
}

export interface OverlayRouterBinding {
  history?: OverlayRouterHistory | null;
  load?: (opts?: Record<string, unknown>) => Promise<void>;
  updateLatestLocation?: () => void;
}

export interface OverlayHistoryHandle {
  readonly id: string;
  /** Programmatically close this overlay and pop its history entry without re-invoking `onClose`. */
  close: () => void;
  /**
   * Detach this overlay because an action is navigating away. Cancels stepping
   * back and marks the overlay's history entry to be replaced by the upcoming
   * navigation.
   */
  closeForNavigation: () => void;
  /**
   * Re-arms this overlay's Back history entry if it was popped by Back while
   * the overlay stayed open (for example, when a form refused to close).
   * Idempotent: no-op if already armed or detached.
   */
  rearm: () => void;
}

export interface OverlayHistoryManager {
  push: (onClose: () => boolean | void) => OverlayHistoryHandle;
  readonly depth: number;
  destroy: () => void;
}

interface LiveOverlayEntry {
  id: string;
  href: string;
  onClose: () => boolean | void;
  closed: boolean;
  /** True only when popped by browser Back (eligible for post-commit `rearm()`). */
  poppedByBack: boolean;
}

/** Reads the overlay ID stack stored on a history state object. */
export function readOverlayHistoryStack(state: unknown): string[] {
  if (!state || typeof state !== 'object') return [];
  const raw = (state as Record<string, unknown>)[OVERLAY_HISTORY_STATE_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string');
}

/**
 * Returns true when transitioning between two history locations with the exact
 * same href where at least one side is an overlay entry. Such transitions must
 * neither trigger route blockers (e.g. Contacts/Notes dirty blockers) nor
 * trigger full route reloads or scroll resets.
 */
export function isOverlayOnlyTransition(
  from: Pick<OverlayHistoryLocation, 'href' | 'state'> | null | undefined,
  to: Pick<OverlayHistoryLocation, 'href' | 'state'> | null | undefined,
): boolean {
  if (!from || !to) return false;
  if (from.href !== to.href) return false;
  return readOverlayHistoryStack(from.state).length > 0 || readOverlayHistoryStack(to.state).length > 0;
}

function stripInternalState(state: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!state || typeof state !== 'object') return {};
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(state)) {
    if (key === '__TSR_index' || key === '__TSR_key' || key === 'key' || key === OVERLAY_HISTORY_STATE_KEY) {
      continue;
    }
    next[key] = value;
  }
  return next;
}

function withOverlayStack(
  state: Record<string, unknown> | undefined,
  stack: readonly string[],
): Record<string, unknown> {
  const base = stripInternalState(state);
  if (stack.length > 0) {
    base[OVERLAY_HISTORY_STATE_KEY] = [...stack];
  }
  return base;
}

let overlaySequence = 0;
function nextOverlayID(): string {
  overlaySequence += 1;
  return `outpost-overlay-${overlaySequence}`;
}

export function createOverlayHistoryManager(router: OverlayRouterBinding): OverlayHistoryManager {
  const { history } = router;
  if (!history) {
    return {
      push: () => ({ id: nextOverlayID(), close: () => {}, closeForNavigation: () => {}, rearm: () => {} }),
      get depth() {
        return 0;
      },
      destroy: () => {},
    };
  }
  const rawPush = history.push.bind(history);
  const rawReplace = history.replace.bind(history);
  const rawBack = history.back.bind(history);
  const rawGo = history.go.bind(history);
  const rawBlock = history.block.bind(history);
  const baseLoad = router.load ? router.load.bind(router) : undefined;

  const liveStack: LiveOverlayEntry[] = [];
  let internalHistoryOp = false;
  /** Number of programmatic `rawBack`/`rawGo` calls still awaiting browser `popstate`. */
  let inFlightInternalBacks = 0;
  /** Number of contiguous overlay entries currently stacked above the base route entry. */
  let sessionOverlayDepth = 0;
  let pendingPopCount = 0;
  let pendingPopScheduled = false;
  let replaceableOverlayEntry = false;
  let navigationReplacingOverlay = false;
  let lastLocation: OverlayHistoryLocation = history.location;
  let suppressedLoadKey: string | null = null;
  let destroyed = false;

  const markSuppressedLoad = (location: OverlayHistoryLocation) => {
    const key = location.state?.__TSR_key ?? location.state?.key;
    suppressedLoadKey = typeof key === 'string' ? key : '__suppressed__';
  };

  const runInternal = (fn: () => void) => {
    internalHistoryOp = true;
    try {
      fn();
    } finally {
      internalHistoryOp = false;
    }
  };

  const detachLiveOverlays = () => {
    while (liveStack.length > 0) {
      const entry = liveStack.pop()!;
      entry.closed = true;
      entry.poppedByBack = false;
    }
  };

  const flushPendingPops = () => {
    pendingPopScheduled = false;
    if (destroyed || pendingPopCount <= 0) return;
    // Wait for any already-dispatched browser back()/go() to settle before
    // issuing another step so concurrent popstates never race new overlays.
    if (inFlightInternalBacks > 0) return;
    const steps = pendingPopCount;
    pendingPopCount = 0;

    const currentIds = readOverlayHistoryStack(history.location.state);
    if (currentIds.length === 0) return;

    // Never step back past still-live overlays. When all live overlays are
    // gone, pop all contiguous overlay entries back to the base route entry
    // (including any orphaned lower-overlay slots left behind when a lower
    // overlay closed before an upper one).
    const maxSteps =
      liveStack.length === 0
        ? Math.max(sessionOverlayDepth, currentIds.length)
        : Math.max(0, currentIds.length - liveStack.length);
    const currentIndex =
      typeof history.location.state?.__TSR_index === 'number'
        ? history.location.state.__TSR_index
        : undefined;
    const excess = Math.min(
      steps,
      maxSteps,
      currentIndex !== undefined ? Math.max(0, currentIndex) : maxSteps,
    );
    if (excess <= 0) {
      if (liveStack.length === 0 && currentIds.length > 0 && currentIndex === 0) {
        sessionOverlayDepth = 0;
        runInternal(() => {
          rawReplace(history.location.href, stripInternalState(history.location.state), {
            ignoreBlocker: true,
          });
          history.flush?.();
        });
      }
      return;
    }

    inFlightInternalBacks += 1;
    runInternal(() => {
      if (excess === 1) {
        rawBack({ ignoreBlocker: true });
      } else {
        rawGo(-excess, { ignoreBlocker: true });
      }
    });
  };

  const schedulePendingPop = () => {
    if (pendingPopScheduled) return;
    pendingPopScheduled = true;
    queueMicrotask(flushPendingPops);
  };

  // Wrap `history.block` so overlay-only transitions (same href, pushing or
  // popping overlay state) never invoke Contacts/Notes route blockers, and so
  // if a real navigation that was replacing an overlay entry gets blocked, we
  // clear `navigationReplacingOverlay`.
  history.block = (blocker) => rawBlock({
    ...blocker,
    blockerFn: (args) => {
      if (isOverlayOnlyTransition(args.currentLocation, args.nextLocation)) {
        return false;
      }
      const result = blocker.blockerFn(args);
      if (result && typeof (result as Promise<boolean>).then === 'function') {
        return (result as Promise<boolean>).then((blocked) => {
          if (blocked) navigationReplacingOverlay = false;
          return blocked;
        });
      }
      if (result) {
        navigationReplacingOverlay = false;
      }
      return result;
    },
  });

  // Wrap `history.push` so navigating away while an overlay is open (or while a
  // programmatic close / closeForNavigation is pending) replaces the overlay
  // entry rather than leaving a stale overlay entry or stepping back.
  history.push = (path, state, navigateOpts) => {
    if (internalHistoryOp) {
      rawPush(path, state, navigateOpts);
      return;
    }
    const currentIds = readOverlayHistoryStack(history.location.state);
    const hasOverlayEntryOnTop =
      currentIds.length > 0 &&
      (liveStack.length > 0 || pendingPopCount > 0 || replaceableOverlayEntry);

    if (hasOverlayEntryOnTop) {
      // Cancel pending programmatic back so it does not undo the navigation;
      // mark `navigationReplacingOverlay` while async route blockers resolve
      // so an overlay unmounting in the same tick does not schedule `back()`.
      pendingPopCount = 0;
      replaceableOverlayEntry = false;
      navigationReplacingOverlay = true;
      const cleanState = stripInternalState(state);
      rawReplace(path, cleanState, navigateOpts);
      return;
    }

    replaceableOverlayEntry = false;
    rawPush(path, state, navigateOpts);
  };

  // Wrap `history.replace` so same-URL state updates preserve active overlay
  // markers while URL-changing replacements (e.g. saving a contact and
  // selecting `?contact=id` via `replace: true`) replace the overlay entry
  // cleanly so unmounting the overlay does not step back and undo them.
  history.replace = (path, state, navigateOpts) => {
    if (internalHistoryOp) {
      rawReplace(path, state, navigateOpts);
      return;
    }
    if (replaceableOverlayEntry || pendingPopCount > 0) {
      pendingPopCount = 0;
      replaceableOverlayEntry = false;
      navigationReplacingOverlay = true;
      rawReplace(path, stripInternalState(state), navigateOpts);
      return;
    }
    if (liveStack.length > 0) {
      if (path !== history.location.href) {
        navigationReplacingOverlay = true;
        rawReplace(path, stripInternalState(state), navigateOpts);
        return;
      }
      const nextStack = liveStack.map((entry) => entry.id);
      rawReplace(path, withOverlayStack(state, nextStack), navigateOpts);
      return;
    }
    rawReplace(path, state, navigateOpts);
  };

  if (router.load && baseLoad) {
    router.load = async (opts?: Record<string, unknown>) => {
      if (opts && 'action' in opts && suppressedLoadKey !== null) {
        const loc = (opts as { location?: OverlayHistoryLocation }).location ?? history.location;
        const key = loc.state?.__TSR_key ?? loc.state?.key;
        if (suppressedLoadKey === '__suppressed__' || key === suppressedLoadKey) {
          suppressedLoadKey = null;
          router.updateLatestLocation?.();
          return;
        }
      }
      suppressedLoadKey = null;
      return baseLoad(opts);
    };
  }

  const repushEntry = (entry: LiveOverlayEntry) => {
    if (destroyed || liveStack.includes(entry)) return;
    entry.closed = false;
    entry.poppedByBack = false;
    const href = history.location.href;
    entry.href = href;
    liveStack.push(entry);
    sessionOverlayDepth += 1;
    const nextState = withOverlayStack(
      history.location.state,
      liveStack.map((item) => item.id),
    );
    runInternal(() => {
      rawPush(href, nextState, { ignoreBlocker: true });
      history.flush?.();
    });
  };

  const unsubscribe = history.subscribe(({ location, action }) => {
    const prevLocation = lastLocation;
    lastLocation = location;

    const activeIds = new Set(readOverlayHistoryStack(location.state));
    const prevIndex = typeof prevLocation.state?.__TSR_index === 'number' ? prevLocation.state.__TSR_index : undefined;
    const nextIndex = typeof location.state?.__TSR_index === 'number' ? location.state.__TSR_index : undefined;

    if (internalHistoryOp) {
      if (action.type === 'BACK' || action.type === 'GO') {
        inFlightInternalBacks = Math.max(0, inFlightInternalBacks - 1);
        if (activeIds.size === 0) {
          sessionOverlayDepth = 0;
        } else if (prevIndex !== undefined && nextIndex !== undefined && nextIndex < prevIndex) {
          sessionOverlayDepth = Math.max(activeIds.size, sessionOverlayDepth - (prevIndex - nextIndex));
        }
      }
      if (isOverlayOnlyTransition(prevLocation, location)) {
        markSuppressedLoad(location);
      }
      return;
    }

    const overlayOnly = isOverlayOnlyTransition(prevLocation, location);
    if (overlayOnly) {
      markSuppressedLoad(location);
    }

    if (action.type === 'PUSH' || action.type === 'REPLACE') {
      navigationReplacingOverlay = false;
      // A navigation committed and replaced/advanced past overlay entries:
      // detach any overlays no longer present without invoking Back callbacks.
      for (let i = liveStack.length - 1; i >= 0; i -= 1) {
        const entry = liveStack[i]!;
        if (!activeIds.has(entry.id)) {
          liveStack.splice(i, 1);
          entry.closed = true;
          entry.poppedByBack = false;
        }
      }
      if (activeIds.size === 0) {
        replaceableOverlayEntry = false;
        sessionOverlayDepth = 0;
      }
      return;
    }

    // Async browser settlement of our own programmatic `rawBack`/`rawGo`:
    // never treat it as a user Back press, and restore any overlay that opened
    // while the browser back navigation was in flight.
    if ((action.type === 'BACK' || action.type === 'GO') && inFlightInternalBacks > 0) {
      inFlightInternalBacks -= 1;
      if (activeIds.size === 0) {
        sessionOverlayDepth = 0;
        replaceableOverlayEntry = false;
      } else if (prevIndex !== undefined && nextIndex !== undefined && nextIndex < prevIndex) {
        sessionOverlayDepth = Math.max(activeIds.size, sessionOverlayDepth - (prevIndex - nextIndex));
      }

      if (liveStack.length > 0 && liveStack.every((entry) => entry.href === location.href)) {
        const desiredIds = liveStack.map((entry) => entry.id);
        const matchesLive =
          activeIds.size === desiredIds.length && desiredIds.every((id) => activeIds.has(id));
        if (!matchesLive) {
          const nextState = withOverlayStack(location.state, desiredIds);
          if (activeIds.size > 0) {
            sessionOverlayDepth = Math.max(sessionOverlayDepth, desiredIds.length);
            runInternal(() => {
              rawReplace(location.href, nextState, { ignoreBlocker: true });
              history.flush?.();
            });
          } else {
            sessionOverlayDepth += 1;
            runInternal(() => {
              rawPush(location.href, nextState, { ignoreBlocker: true });
              history.flush?.();
            });
          }
        }
      } else if (liveStack.length === 0 && activeIds.size > 0) {
        pendingPopCount = Math.max(pendingPopCount, sessionOverlayDepth > 0 ? sessionOverlayDepth : activeIds.size);
        schedulePendingPop();
      } else if (pendingPopCount > 0) {
        schedulePendingPop();
      }
      return;
    }

    // Track remaining contiguous overlay entries above base after BACK/GO/FORWARD.
    if (activeIds.size === 0) {
      sessionOverlayDepth = 0;
      replaceableOverlayEntry = false;
    } else if (prevIndex !== undefined && nextIndex !== undefined && nextIndex < prevIndex) {
      sessionOverlayDepth = Math.max(0, sessionOverlayDepth - (prevIndex - nextIndex));
    }

    // Reconcile live stack against the target location's overlay stack (LIFO).
    const popped: LiveOverlayEntry[] = [];
    for (let i = liveStack.length - 1; i >= 0; i -= 1) {
      const entry = liveStack[i]!;
      if (!activeIds.has(entry.id)) {
        liveStack.splice(i, 1);
        entry.closed = true;
        entry.poppedByBack = true;
        popped.push(entry);
      }
    }

    // Invoke callbacks in LIFO order (topmost popped overlay first). If a
    // callback explicitly returns `false` (e.g. an invalid form staying open),
    // re-arm its overlay history entry immediately.
    for (const entry of popped) {
      const result = entry.onClose();
      if (result === false) {
        repushEntry(entry);
      }
    }

    // If stepping back left us on an orphaned overlay entry with no live
    // overlays remaining (e.g. a lower overlay closed programmatically before
    // the upper overlay was dismissed with Back, or Back from another route
    // landed on an old depth >= 2 overlay entry), skip past it cleanly so the
    // next Back press leaves the screen normally.
    if (
      (action.type === 'BACK' || action.type === 'GO') &&
      liveStack.length === 0 &&
      activeIds.size > 0
    ) {
      pendingPopCount = Math.max(pendingPopCount, sessionOverlayDepth > 0 ? sessionOverlayDepth : activeIds.size);
      schedulePendingPop();
    }
  });

  const push = (onClose: () => boolean | void): OverlayHistoryHandle => {
    const id = nextOverlayID();
    const href = history.location.href;
    const entry: LiveOverlayEntry = { id, href, onClose, closed: false, poppedByBack: false };

    const currentIds = readOverlayHistoryStack(history.location.state);
    const canReusePendingSlot = pendingPopCount > 0 && currentIds.length > liveStack.length;
    const canReuseReplaceableSlot = replaceableOverlayEntry && currentIds.length > liveStack.length;

    liveStack.push(entry);
    const nextState = withOverlayStack(
      history.location.state,
      liveStack.map((item) => item.id),
    );

    if (canReusePendingSlot) {
      pendingPopCount = Math.max(0, pendingPopCount - 1);
      replaceableOverlayEntry = false;
      runInternal(() => {
        rawReplace(href, nextState, { ignoreBlocker: true });
        history.flush?.();
      });
    } else if (canReuseReplaceableSlot) {
      replaceableOverlayEntry = false;
      runInternal(() => {
        rawReplace(href, nextState, { ignoreBlocker: true });
        history.flush?.();
      });
    } else {
      replaceableOverlayEntry = false;
      sessionOverlayDepth += 1;
      runInternal(() => {
        rawPush(href, nextState, { ignoreBlocker: true });
        history.flush?.();
      });
    }

    const close = () => {
      if (entry.closed || destroyed) return;
      entry.closed = true;
      entry.poppedByBack = false;
      const idx = liveStack.indexOf(entry);
      const wasTop = idx === liveStack.length - 1;
      if (idx !== -1) {
        liveStack.splice(idx, 1);
      }
      if (navigationReplacingOverlay) {
        return;
      }

      const ids = readOverlayHistoryStack(history.location.state);
      if (!ids.includes(entry.id)) return;

      // If a lower overlay closes programmatically while an upper overlay is
      // still open, stepping back would pop the upper overlay's entry and
      // falsely close it. Replace the top history entry's overlay list in
      // place instead; any orphaned slot below is skipped once the upper
      // overlay closes.
      if (!wasTop && liveStack.length > 0) {
        const nextIds = liveStack.map((item) => item.id);
        runInternal(() => {
          rawReplace(history.location.href, withOverlayStack(history.location.state, nextIds), {
            ignoreBlocker: true,
          });
          history.flush?.();
        });
        return;
      }

      if (liveStack.length === 0) {
        pendingPopCount = Math.max(pendingPopCount + 1, sessionOverlayDepth);
      } else {
        pendingPopCount += 1;
      }
      schedulePendingPop();
    };

    const closeForNavigation = () => {
      if (entry.closed || destroyed) return;
      entry.closed = true;
      entry.poppedByBack = false;
      const idx = liveStack.indexOf(entry);
      if (idx !== -1) {
        liveStack.splice(idx, 1);
      }
      const ids = readOverlayHistoryStack(history.location.state);
      if (ids.includes(entry.id)) {
        replaceableOverlayEntry = true;
      }
    };

    const rearm = () => {
      if (destroyed || !entry.poppedByBack || liveStack.includes(entry)) return;
      repushEntry(entry);
    };

    return { id, close, closeForNavigation, rearm };
  };

  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    unsubscribe();
    detachLiveOverlays();
    sessionOverlayDepth = 0;
    inFlightInternalBacks = 0;
    pendingPopCount = 0;
    replaceableOverlayEntry = false;
    navigationReplacingOverlay = false;
    history.push = rawPush;
    history.replace = rawReplace;
    history.block = rawBlock;
    if (baseLoad) {
      router.load = baseLoad;
    }
  };

  return {
    push,
    get depth() {
      return liveStack.length;
    },
    destroy,
  };
}

let activeManager: OverlayHistoryManager | null = null;
let boundRouter: OverlayRouterBinding | null = null;

/**
 * Binds the application's TanStack Router instance so phone overlays push and
 * pop through `router.history` instead of raw `window.history.pushState`.
 */
export function bindOverlayRouter(router: OverlayRouterBinding): OverlayHistoryManager {
  if (boundRouter === router && activeManager) {
    return activeManager;
  }
  activeManager?.destroy();
  boundRouter = router;
  activeManager = createOverlayHistoryManager(router);
  return activeManager;
}

/** Test-only helper to unbind the global overlay history manager. */
export function resetOverlayHistoryForTests(): void {
  activeManager?.destroy();
  activeManager = null;
  boundRouter = null;
}

/** Pushes an overlay onto the bound router's history stack (or returns a no-op handle if unbound). */
export function pushOverlayHistory(onClose: () => boolean | void): OverlayHistoryHandle {
  if (!activeManager) {
    return {
      id: nextOverlayID(),
      close: () => {},
      closeForNavigation: () => {},
      rearm: () => {},
    };
  }
  return activeManager.push(onClose);
}

interface BrowserCloseWatcher extends EventTarget {
  destroy: () => void;
}

type BrowserCloseWatcherCtor = new () => BrowserCloseWatcher;

function isAndroidBrowser(): boolean {
  return typeof navigator !== 'undefined' && /\bAndroid\b/i.test(navigator.userAgent);
}

export interface UseOverlayHistoryOptions {
  /** Whether the overlay is currently open. */
  open: boolean;
  /**
   * Called when browser Back or Android Back closes this overlay.
   * Return `false` to immediately keep the overlay open and re-arm its Back
   * entry; if the caller returns `undefined` and keeps the overlay mounted
   * (`open` stays `true`), `useOverlayHistory` also re-arms automatically on
   * the next frame so a subsequent Back still targets this overlay.
   */
  onClose: () => boolean | void;
  /** Activate only on phone viewports (default `true`). */
  phoneOnly?: boolean;
  /**
   * Disable history integration (e.g. for route-backed sheets). Default `true`.
   *
   * Note: URL-changing route navigations (`push` or URL-changing `replace`)
   * intentionally replace the active overlay entry so navigation actions inside
   * overlays never leave stale entries or step back on unmount. Overlays meant
   * to persist across route changes should remount or opt out via `enabled`.
   */
  enabled?: boolean;
  /**
   * Set `true` for native modal `<dialog>` elements opened via `showModal()`,
   * which already own a browser CloseWatcher on Android Chrome.
   */
  nativeDialog?: boolean;
  /**
   * Set `true` when this non-native overlay is rendered inside an open native
   * modal `<dialog>`, so its CloseWatcher sits above the parent dialog's.
   */
  inModalDialog?: boolean;
}

export interface UseOverlayHistoryResult {
  close: () => void;
  closeForNavigation: () => void;
}

/**
 * Wires any React overlay (shared `Dialog`, `Sheet`, or feature native `<dialog>`)
 * into router-safe Back history. On Android Chrome, coordinates non-native
 * overlays with `CloseWatcher` so one Back press closes exactly one layer with
 * no stale history entry left behind.
 */
export function useOverlayHistory({
  open,
  onClose,
  phoneOnly = true,
  enabled = true,
  nativeDialog = false,
  inModalDialog = false,
}: UseOverlayHistoryOptions): UseOverlayHistoryResult {
  const isPhone = useIsPhone();
  const active = open && enabled && (!phoneOnly || isPhone);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const handleRef = useRef<OverlayHistoryHandle | null>(null);
  const destroyWatcherRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!active) return;

    let stillMounted = true;
    let rearmCancel: (() => void) | null = null;
    let watcher: BrowserCloseWatcher | null = null;
    let closedViaEffect = false;

    const cancelPendingRearm = () => {
      rearmCancel?.();
      rearmCancel = null;
    };

    const schedulePostCommitRearm = (target: OverlayHistoryHandle) => {
      cancelPendingRearm();
      if (typeof requestAnimationFrame === 'function') {
        const frame = requestAnimationFrame(() => {
          rearmCancel = null;
          if (stillMounted && !closedViaEffect && handleRef.current === target) {
            target.rearm();
          }
        });
        rearmCancel = () => cancelAnimationFrame(frame);
      } else {
        let cancelled = false;
        rearmCancel = () => {
          cancelled = true;
        };
        queueMicrotask(() => {
          rearmCancel = null;
          if (!cancelled && stillMounted && !closedViaEffect && handleRef.current === target) {
            target.rearm();
          }
        });
      }
    };

    const handle = pushOverlayHistory(() => {
      if (closedViaEffect) return;
      const result = onCloseRef.current();
      if (result === false) return false;
      // Callers that refuse to close without returning `false` (e.g.
      // `if (!pending) setOpen(false)`) stay mounted after React commits;
      // re-arm the Back entry if we are still active on the next frame.
      schedulePostCommitRearm(handle);
      return result;
    });
    handleRef.current = handle;

    const destroyWatcher = () => {
      if (!watcher) return;
      const current = watcher;
      watcher = null;
      current.removeEventListener('cancel', onWatcherCancel);
      try {
        current.destroy();
      } catch {
        // Ignore if already destroyed by the browser.
      }
    };

    const onWatcherCancel = (event: Event) => {
      if (closedViaEffect || !stillMounted) return;
      const result = onCloseRef.current();
      if (result === false) {
        if (event.cancelable) event.preventDefault();
        return;
      }
      // If the caller keeps the overlay open without returning `false`,
      // preserve the Back history entry unless it unmounts on commit.
      if (event.cancelable) {
        // Prevent browser from silently destroying the watcher while we check
        // whether the caller actually closes; cleanup destroys it on unmount.
        event.preventDefault();
      }
      const prevHandle = handle;
      schedulePostCommitRearm(prevHandle);
      // Do not double-close if the overlay closes synchronously via React unmount:
      // unmount cleanup calls `handle.close()`. If it closed synchronously before
      // unmount via another path, `closedViaEffect` guards against re-entry.
      if (!stillMounted) {
        handle.close();
      }
    };

    if (!nativeDialog && typeof window !== 'undefined' && (isAndroidBrowser() || inModalDialog)) {
      const CloseWatcherCtor = (window as unknown as { CloseWatcher?: BrowserCloseWatcherCtor }).CloseWatcher;
      if (typeof CloseWatcherCtor === 'function') {
        try {
          watcher = new CloseWatcherCtor();
          watcher.addEventListener('cancel', onWatcherCancel);
        } catch {
          watcher = null;
        }
      }
    }
    destroyWatcherRef.current = destroyWatcher;

    return () => {
      stillMounted = false;
      closedViaEffect = true;
      cancelPendingRearm();
      destroyWatcher();
      if (destroyWatcherRef.current === destroyWatcher) {
        destroyWatcherRef.current = null;
      }
      if (handleRef.current === handle) {
        handleRef.current = null;
      }
      handle.close();
    };
  }, [active, nativeDialog, inModalDialog]);

  const close = useCallback(() => {
    destroyWatcherRef.current?.();
    handleRef.current?.close();
  }, []);

  const closeForNavigation = useCallback(() => {
    destroyWatcherRef.current?.();
    handleRef.current?.closeForNavigation();
  }, []);

  return { close, closeForNavigation };
}
