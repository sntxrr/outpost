import { createMemoryHistory } from '@tanstack/history';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bindOverlayRouter,
  createOverlayHistoryManager,
  isOverlayOnlyTransition,
  OVERLAY_HISTORY_STATE_KEY,
  pushOverlayHistory,
  readOverlayHistoryStack,
  resetOverlayHistoryForTests,
  type OverlayRouterBinding,
  type OverlayRouterHistory,
} from './overlay-history';

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(resolve));
}

function createHarness(initialEntries: string[] = ['/mail', '/notes/note-1']) {
  const history = createMemoryHistory({
    initialEntries,
    initialIndex: initialEntries.length - 1,
  });
  const baseLoad = vi.fn(async () => {});
  const updateLatestLocation = vi.fn();

  const routerHistory = history as unknown as OverlayRouterHistory;
  const router: OverlayRouterBinding = {
    history: routerHistory,
    load: baseLoad,
    updateLatestLocation,
  };

  const manager = createOverlayHistoryManager(router);
  // Mirror TanStack Router's Transitioner subscribing `router.load` after router creation.
  const unsubRouterLoad = routerHistory.subscribe((event) => {
    void router.load?.(event as unknown as Record<string, unknown>);
  });

  return {
    history,
    routerHistory,
    router,
    manager,
    baseLoad,
    updateLatestLocation,
    cleanup() {
      unsubRouterLoad();
      manager.destroy();
    },
  };
}

afterEach(() => {
  resetOverlayHistoryForTests();
});

describe('overlay-history', () => {
  it('pushes and pops phone overlays via router.history while keeping __TSR_index intact', () => {
    const h = createHarness(['/mail', '/ui-kit/sheet?tab=1#top']);
    try {
      const startIndex = h.history.location.state.__TSR_index;
      expect(startIndex).toBe(1);

      const onClose = vi.fn();
      const handle = h.manager.push(onClose);

      expect(h.history.location.href).toBe('/ui-kit/sheet?tab=1#top');
      expect(h.history.location.state.__TSR_index).toBe(2);
      expect(readOverlayHistoryStack(h.history.location.state)).toEqual([handle.id]);
      expect(h.manager.depth).toBe(1);

      // Browser Back pops the overlay without leaving /ui-kit/sheet.
      h.history.back();
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(h.history.location.href).toBe('/ui-kit/sheet?tab=1#top');
      expect(h.history.location.state.__TSR_index).toBe(1);
      expect(readOverlayHistoryStack(h.history.location.state)).toEqual([]);
      expect(h.manager.depth).toBe(0);

      // Calling close() after Back already closed it is a no-op (no duplicate close or extra back).
      handle.close();
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(h.history.location.href).toBe('/ui-kit/sheet?tab=1#top');
      expect(h.history.location.state.__TSR_index).toBe(1);

      // A second Back navigates to the previous route cleanly.
      h.history.back();
      expect(h.history.location.href).toBe('/mail');
      expect(h.history.location.state.__TSR_index).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  it('pops stacked overlays in LIFO order on Back', () => {
    const h = createHarness(['/mail', '/ui-kit/sheet']);
    try {
      const closed: string[] = [];
      const pageHandle = h.manager.push(() => { closed.push('page'); });
      const sheetHandle = h.manager.push(() => { closed.push('sheet'); });

      expect(h.history.location.state.__TSR_index).toBe(3);
      expect(readOverlayHistoryStack(h.history.location.state)).toEqual([pageHandle.id, sheetHandle.id]);

      // First Back closes the top sheet only.
      h.history.back();
      expect(closed).toEqual(['sheet']);
      expect(h.history.location.state.__TSR_index).toBe(2);
      expect(readOverlayHistoryStack(h.history.location.state)).toEqual([pageHandle.id]);
      expect(h.manager.depth).toBe(1);

      // Second Back closes the page underneath.
      h.history.back();
      expect(closed).toEqual(['sheet', 'page']);
      expect(h.history.location.state.__TSR_index).toBe(1);
      expect(readOverlayHistoryStack(h.history.location.state)).toEqual([]);
      expect(h.manager.depth).toBe(0);

      // Third Back leaves /ui-kit/sheet for /mail.
      h.history.back();
      expect(h.history.location.href).toBe('/mail');
      expect(h.history.location.state.__TSR_index).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  it('pops history entry on programmatic close without firing a duplicate onClose', async () => {
    const h = createHarness(['/mail', '/ui-kit/sheet']);
    try {
      const onClose = vi.fn();
      const handle = h.manager.push(onClose);
      expect(h.history.location.state.__TSR_index).toBe(2);

      handle.close();
      await flushMicrotasks();

      expect(onClose).not.toHaveBeenCalled();
      expect(h.history.location.href).toBe('/ui-kit/sheet');
      expect(h.history.location.state.__TSR_index).toBe(1);
      expect(readOverlayHistoryStack(h.history.location.state)).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  it('reuses the overlay entry via replace when one overlay closes and another opens in the same tick', async () => {
    const h = createHarness(['/mail', '/drive']);
    try {
      const menuClose = vi.fn();
      const dialogClose = vi.fn();

      const menu = h.manager.push(menuClose);
      expect(h.history.location.state.__TSR_index).toBe(2);

      // Menu item closes menu and opens confirmation dialog in the same tick.
      menu.close();
      const confirm = h.manager.push(dialogClose);
      await flushMicrotasks();

      expect(menuClose).not.toHaveBeenCalled();
      expect(dialogClose).not.toHaveBeenCalled();
      expect(h.history.location.state.__TSR_index).toBe(2);
      expect(readOverlayHistoryStack(h.history.location.state)).toEqual([confirm.id]);

      // One Back closes the confirm dialog and returns straight to /drive.
      h.history.back();
      expect(dialogClose).toHaveBeenCalledTimes(1);
      expect(menuClose).not.toHaveBeenCalled();
      expect(h.history.location.state.__TSR_index).toBe(1);
      expect(h.history.location.href).toBe('/drive');
    } finally {
      h.cleanup();
    }
  });

  it('replaces the overlay entry instead of stepping back when closing via navigation', async () => {
    const h = createHarness(['/mail', '/drive']);
    try {
      const onClose = vi.fn();
      const handle = h.manager.push(onClose);
      expect(h.history.location.state.__TSR_index).toBe(2);

      // Case A: close() and push('/settings') in the same tick (e.g. clicking a Link in a Sheet).
      handle.close();
      h.history.push('/settings');
      await flushMicrotasks();

      expect(onClose).not.toHaveBeenCalled();
      expect(h.history.location.href).toBe('/settings');
      expect(h.history.location.state.__TSR_index).toBe(2);
      expect(readOverlayHistoryStack(h.history.location.state)).toEqual([]);

      // Back from /settings goes directly to /drive (index 1), not a stale overlay entry.
      h.history.back();
      expect(h.history.location.href).toBe('/drive');
      expect(h.history.location.state.__TSR_index).toBe(1);

      // Case B: explicit closeForNavigation() followed by an async navigation.
      const handle2 = h.manager.push(onClose);
      expect(h.history.location.state.__TSR_index).toBe(2);
      handle2.closeForNavigation();
      await flushMicrotasks();
      // Did NOT step back before the navigation ran.
      expect(h.history.location.state.__TSR_index).toBe(2);

      h.history.push('/tasks');
      expect(h.history.location.href).toBe('/tasks');
      expect(h.history.location.state.__TSR_index).toBe(2);
      expect(readOverlayHistoryStack(h.history.location.state)).toEqual([]);

      h.history.back();
      expect(h.history.location.href).toBe('/drive');
      expect(h.history.location.state.__TSR_index).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  it('replaces the overlay entry when navigation happens before overlay unmount', async () => {
    const h = createHarness(['/mail', '/drive']);
    try {
      const onClose = vi.fn();
      const handle = h.manager.push(onClose);

      // Link click navigates first, then Sheet unmounts and calls handle.close().
      h.history.push('/drive?view=trash');
      handle.close();
      await flushMicrotasks();

      expect(onClose).not.toHaveBeenCalled();
      expect(h.history.location.href).toBe('/drive?view=trash');
      expect(h.history.location.state.__TSR_index).toBe(2);
      expect(readOverlayHistoryStack(h.history.location.state)).toEqual([]);

      // Stepping back returns directly to /drive.
      h.history.back();
      expect(h.history.location.href).toBe('/drive');
      expect(h.history.location.state.__TSR_index).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  it('does not undo a replace navigation (such as selecting a newly saved contact) when the overlay unmounts', async () => {
    const h = createHarness(['/mail', '/contacts']);
    try {
      const onClose = vi.fn();
      const handle = h.manager.push(onClose);
      expect(h.history.location.state.__TSR_index).toBe(2);

      // Saving a contact calls navigate({ search: { contact: 'c1' }, replace: true })
      // and then closes/unmounts the form sheet while an async useBlocker is registered.
      vi.stubGlobal('document', {});
      const unblock = h.routerHistory.block({
        blockerFn: async () => {
          await Promise.resolve();
          return false;
        },
      });
      try {
        h.history.replace('/contacts?contact=c1');
        handle.close();
        await flushMicrotasks();
        await flushMicrotasks();
        await flushMicrotasks();

        expect(onClose).not.toHaveBeenCalled();
        expect(h.history.location.href).toBe('/contacts?contact=c1');
        expect(h.history.location.state.__TSR_index).toBe(2);
        expect(readOverlayHistoryStack(h.history.location.state)).toEqual([]);
      } finally {
        unblock();
        vi.unstubAllGlobals();
      }
    } finally {
      h.cleanup();
    }
  });

  it('suppresses route reloads on overlay push/pop while allowing real navigations and manual loads', async () => {
    const h = createHarness(['/mail', '/notes/note-1']);
    try {
      const handle = h.manager.push(() => {});
      expect(h.baseLoad).not.toHaveBeenCalled();
      expect(h.updateLatestLocation).toHaveBeenCalledTimes(1);

      // Programmatic close suppresses load too.
      handle.close();
      await flushMicrotasks();
      expect(h.baseLoad).not.toHaveBeenCalled();
      expect(h.updateLatestLocation).toHaveBeenCalledTimes(2);

      // Back pop suppresses load too.
      const onClose = vi.fn();
      h.manager.push(onClose);
      expect(h.baseLoad).not.toHaveBeenCalled();
      h.history.back();
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(h.baseLoad).not.toHaveBeenCalled();

      // Real navigation triggers router.load normally.
      h.history.push('/calendar');
      expect(h.baseLoad).toHaveBeenCalledTimes(1);

      // Non-action manual router.load (e.g. router.invalidate) runs normally.
      await h.router.load?.({ sync: true });
      expect(h.baseLoad).toHaveBeenCalledTimes(2);
    } finally {
      h.cleanup();
    }
  });

  it('keeps Contacts/Notes route blockers healthy: skipped for overlay Back, active for real navigation', async () => {
    const h = createHarness(['/mail', '/notes/note-1']);
    try {
      // Simulate a Notes dirty blocker (like note-editor-pane.tsx) that blocks any real navigation.
      let dirtyNote = true;
      const blockerCalls = vi.fn(() => dirtyNote);
      // `@tanstack/history` only invokes blockers when `document` exists.
      vi.stubGlobal('document', {});
      const unblock = h.routerHistory.block({
        blockerFn: blockerCalls,
      });

      const onClose = vi.fn();
      h.manager.push(onClose);
      expect(blockerCalls).not.toHaveBeenCalled();

      // Pressing Back closes the overlay without invoking the dirty note blocker!
      // Test the wrapped blocker directly (createMemoryHistory skips blockers on back(),
      // while createBrowserHistory calls blockerFn on popstate).
      const blockers = (h.history as unknown as { _getBlockers: () => Array<{ blockerFn: (args: unknown) => boolean }> })._getBlockers();
      expect(blockers).toHaveLength(1);
      const overlayLoc = h.history.location;
      const baseLoc = {
        ...overlayLoc,
        state: { __TSR_index: 1, __TSR_key: 'base', key: 'base' },
      };
      expect(blockers[0]!.blockerFn({ currentLocation: overlayLoc, nextLocation: baseLoc, action: 'BACK' })).toBe(false);
      expect(blockerCalls).not.toHaveBeenCalled();

      // Navigating to a different route while the overlay is open STILL invokes the blocker and stays blocked.
      h.history.push('/calendar');
      await flushMicrotasks();
      expect(blockerCalls).toHaveBeenCalledTimes(1);
      expect(h.history.location.href).toBe('/notes/note-1');
      expect(h.manager.depth).toBe(1);

      // Real Back after overlay closes still invokes the blocker.
      h.history.back();
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(
        blockers[0]!.blockerFn({
          currentLocation: baseLoc,
          nextLocation: { ...baseLoc, href: '/mail', pathname: '/mail' },
          action: 'BACK',
        }),
      ).toBe(true);
      expect(blockerCalls).toHaveBeenCalledTimes(2);

      dirtyNote = false;
      h.history.push('/calendar');
      await flushMicrotasks();
      expect(h.history.location.href).toBe('/calendar');

      unblock();
    } finally {
      vi.unstubAllGlobals();
      h.cleanup();
    }
  });

  it('re-arms the overlay entry when onClose returns false', () => {
    const h = createHarness(['/mail', '/calendar']);
    try {
      let allowClose = false;
      const onClose = vi.fn(() => allowClose);
      h.manager.push(onClose);
      expect(h.history.location.state.__TSR_index).toBe(2);

      // First Back is rejected (e.g. validation error on full-screen editor).
      h.history.back();
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(h.manager.depth).toBe(1);
      expect(h.history.location.href).toBe('/calendar');
      expect(h.history.location.state.__TSR_index).toBe(2);

      // Second Back succeeds once valid.
      allowClose = true;
      h.history.back();
      expect(onClose).toHaveBeenCalledTimes(2);
      expect(h.manager.depth).toBe(0);
      expect(h.history.location.state.__TSR_index).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  it('re-arms via handle.rearm() when a caller returns undefined and stays open', async () => {
    const h = createHarness(['/mail', '/calendar']);
    try {
      let stayOpen = true;
      let handle: ReturnType<typeof h.manager.push>;
      const onClose = vi.fn(() => {
        if (stayOpen) {
          // Simulates useOverlayHistory's post-commit re-arm when a caller
          // returns `undefined` without closing/unmounting the dialog.
          queueMicrotask(() => handle.rearm());
        }
      });
      handle = h.manager.push(onClose);
      expect(h.history.location.state.__TSR_index).toBe(2);

      // First Back pops, caller stays mounted returning undefined, post-commit rearm re-pushes.
      h.history.back();
      expect(onClose).toHaveBeenCalledTimes(1);
      await flushMicrotasks();
      expect(h.manager.depth).toBe(1);
      expect(h.history.location.href).toBe('/calendar');
      expect(h.history.location.state.__TSR_index).toBe(2);

      // Second Back still targets the overlay rather than leaving /calendar.
      stayOpen = false;
      h.history.back();
      expect(onClose).toHaveBeenCalledTimes(2);
      expect(h.manager.depth).toBe(0);
      expect(h.history.location.href).toBe('/calendar');
      expect(h.history.location.state.__TSR_index).toBe(1);

      // Third Back leaves /calendar cleanly.
      h.history.back();
      expect(h.history.location.href).toBe('/mail');
    } finally {
      h.cleanup();
    }
  });

  it('does not falsely close an upper overlay when a lower overlay closes under async popstate', async () => {
    // Build an async-notifying wrapper around createMemoryHistory to mirror
    // createBrowserHistory's async `popstate` delivery on back()/go().
    const mem = createMemoryHistory({
      initialEntries: ['/mail', '/ui-kit/sheet'],
      initialIndex: 1,
    });
    const asyncListeners = new Set<(event: { location: typeof mem.location; action: { type: string } }) => void>();
    const pendingPops: Array<() => void> = [];
    const flushAsyncPops = async () => {
      await flushMicrotasks();
      while (pendingPops.length > 0) {
        const next = pendingPops.shift()!;
        next();
        await flushMicrotasks();
      }
    };

    const asyncHistory: OverlayRouterHistory = {
      get location() {
        return mem.location as unknown as OverlayRouterHistory['location'];
      },
      subscribe(cb) {
        asyncListeners.add(cb as (event: { location: typeof mem.location; action: { type: string } }) => void);
        return () => {
          asyncListeners.delete(cb as (event: { location: typeof mem.location; action: { type: string } }) => void);
        };
      },
      push(path, state, opts) {
        mem.push(path, state, opts);
        const event = { location: mem.location, action: { type: 'PUSH' } };
        for (const cb of [...asyncListeners]) cb(event);
      },
      replace(path, state, opts) {
        mem.replace(path, state, opts);
        const event = { location: mem.location, action: { type: 'REPLACE' } };
        for (const cb of [...asyncListeners]) cb(event);
      },
      back(opts) {
        pendingPops.push(() => {
          mem.back(opts);
          const event = { location: mem.location, action: { type: 'BACK' } };
          for (const cb of [...asyncListeners]) cb(event);
        });
      },
      go(index, opts) {
        pendingPops.push(() => {
          mem.go(index, opts);
          const event = { location: mem.location, action: { type: 'GO' } };
          for (const cb of [...asyncListeners]) cb(event);
        });
      },
      block(blocker) {
        return mem.block(blocker as unknown as Parameters<typeof mem.block>[0]);
      },
    };

    const manager = createOverlayHistoryManager({ history: asyncHistory });
    try {
      // Case 1: Lower A closes while upper B stays open, then user presses Back to close B.
      const closeA = vi.fn();
      const closeB = vi.fn();
      const handleA = manager.push(closeA);
      const handleB = manager.push(closeB);
      expect(manager.depth).toBe(2);
      expect(asyncHistory.location.state.__TSR_index).toBe(3);

      // Closing lower overlay A keeps upper overlay B open and does NOT invoke closeB.
      handleA.close();
      await flushAsyncPops();
      expect(closeA).not.toHaveBeenCalled();
      expect(closeB).not.toHaveBeenCalled();
      expect(manager.depth).toBe(1);
      expect(readOverlayHistoryStack(asyncHistory.location.state)).toEqual([handleB.id]);

      // One Back closes upper overlay B and skips past the orphaned slot to base index 1.
      asyncHistory.back();
      await flushAsyncPops();
      expect(closeB).toHaveBeenCalledTimes(1);
      expect(closeA).not.toHaveBeenCalled();
      expect(manager.depth).toBe(0);
      expect(asyncHistory.location.href).toBe('/ui-kit/sheet');
      expect(asyncHistory.location.state.__TSR_index).toBe(1);
      expect(readOverlayHistoryStack(asyncHistory.location.state)).toEqual([]);

      // Case 2: Lower C closes while upper D stays open, then D closes programmatically.
      const closeC = vi.fn();
      const closeD = vi.fn();
      const handleC = manager.push(closeC);
      const handleD = manager.push(closeD);
      handleC.close();
      await flushAsyncPops();
      expect(closeD).not.toHaveBeenCalled();
      expect(manager.depth).toBe(1);

      handleD.close();
      await flushAsyncPops();
      expect(closeC).not.toHaveBeenCalled();
      expect(closeD).not.toHaveBeenCalled();
      expect(manager.depth).toBe(0);
      expect(asyncHistory.location.href).toBe('/ui-kit/sheet');
      expect(asyncHistory.location.state.__TSR_index).toBe(1);
      expect(readOverlayHistoryStack(asyncHistory.location.state)).toEqual([]);

      // Case 3: A new overlay opens while a prior programmatic close()'s async
      // browser back() is still in flight; the delayed popstate must NOT close
      // the new overlay, and subsequent Back + reopen stay clean.
      const closeE = vi.fn();
      const closeF = vi.fn();
      const closeG = vi.fn();
      const handleE = manager.push(closeE);
      handleE.close();
      // Let flushPendingPops() queue rawBack(), but do NOT settle its popstate yet.
      await flushMicrotasks();

      const handleF = manager.push(closeF);
      // Delayed popstate from handleE.close() now arrives while handleF is open.
      await flushAsyncPops();
      expect(closeE).not.toHaveBeenCalled();
      expect(closeF).not.toHaveBeenCalled();
      expect(manager.depth).toBe(1);
      expect(readOverlayHistoryStack(asyncHistory.location.state)).toEqual([handleF.id]);
      expect(asyncHistory.location.state.__TSR_index).toBe(2);

      // User Back closes handleF cleanly and returns to base index 1.
      asyncHistory.back();
      await flushAsyncPops();
      expect(closeF).toHaveBeenCalledTimes(1);
      expect(manager.depth).toBe(0);
      expect(asyncHistory.location.state.__TSR_index).toBe(1);
      expect(readOverlayHistoryStack(asyncHistory.location.state)).toEqual([]);

      // Reopening a fresh overlay (e.g. Folder options menu) stays open.
      const handleG = manager.push(closeG);
      await flushAsyncPops();
      expect(closeG).not.toHaveBeenCalled();
      expect(manager.depth).toBe(1);
      expect(readOverlayHistoryStack(asyncHistory.location.state)).toEqual([handleG.id]);
      handleG.close();
      await flushAsyncPops();
      expect(manager.depth).toBe(0);
      expect(asyncHistory.location.state.__TSR_index).toBe(1);
    } finally {
      manager.destroy();
    }
  });

  it('falls back safely when no router is bound and supports bindOverlayRouter', () => {
    const noopHandle = pushOverlayHistory(() => {});
    expect(() => noopHandle.close()).not.toThrow();
    expect(() => noopHandle.closeForNavigation()).not.toThrow();

    // Node/SSR router with undefined history binds cleanly as a no-op.
    const nodeManager = bindOverlayRouter({ history: undefined });
    expect(nodeManager.depth).toBe(0);
    const nodeHandle = nodeManager.push(() => {});
    expect(() => nodeHandle.close()).not.toThrow();
    expect(() => nodeManager.destroy()).not.toThrow();

    const history = createMemoryHistory({ initialEntries: ['/ui-kit'] });
    const manager = bindOverlayRouter({ history: history as unknown as OverlayRouterHistory });
    const onClose = vi.fn();
    pushOverlayHistory(onClose);
    expect(manager.depth).toBe(1);
    history.back();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(manager.depth).toBe(0);
  });

  it('identifies overlay-only transitions accurately', () => {
    const base = { href: '/notes/1', state: { __TSR_index: 1 } };
    const overlay = { href: '/notes/1', state: { __TSR_index: 2, [OVERLAY_HISTORY_STATE_KEY]: ['ov-1'] } };
    const other = { href: '/mail', state: { __TSR_index: 0 } };

    expect(isOverlayOnlyTransition(base, overlay)).toBe(true);
    expect(isOverlayOnlyTransition(overlay, base)).toBe(true);
    expect(isOverlayOnlyTransition(base, base)).toBe(false);
    expect(isOverlayOnlyTransition(overlay, other)).toBe(false);
  });
});
