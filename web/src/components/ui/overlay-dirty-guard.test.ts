import { describe, expect, it, vi } from 'vitest';
import {
  attachDirtyDetectionListeners,
  computeSwipeDismissOffset,
  isAccidentalDismissReason,
  resolveOverlayDirtyState,
  shouldBlockOverlayDismiss,
  shouldCommitSwipeDismiss,
  shouldIgnoreDirtyTarget,
} from './overlay-dirty-guard';

describe('overlay-dirty-guard', () => {
  it('blocks stray outside-press and swipe-down only on dirty phone sheets while allowing explicit close', () => {
    expect(isAccidentalDismissReason('outside-press')).toBe(true);
    expect(isAccidentalDismissReason('swipe-down')).toBe(true);
    expect(isAccidentalDismissReason('close-press')).toBe(false);
    expect(isAccidentalDismissReason('escape-key')).toBe(false);
    expect(isAccidentalDismissReason('back')).toBe(false);

    // Dirty phone sheet blocks outside-press and swipe-down.
    expect(shouldBlockOverlayDismiss({ dirty: true, reason: 'outside-press', isPhoneSheet: true })).toBe(true);
    expect(shouldBlockOverlayDismiss({ dirty: true, reason: 'swipe-down', isPhoneSheet: true })).toBe(true);

    // Explicit Close/Cancel, Escape, and Back still bypass the accidental-dismiss guard.
    expect(shouldBlockOverlayDismiss({ dirty: true, reason: 'close-press', isPhoneSheet: true })).toBe(false);
    expect(shouldBlockOverlayDismiss({ dirty: true, reason: 'escape-key', isPhoneSheet: true })).toBe(false);
    expect(shouldBlockOverlayDismiss({ dirty: true, reason: 'back', isPhoneSheet: true })).toBe(false);

    // Clean phone sheet allows outside-press and swipe-down.
    expect(shouldBlockOverlayDismiss({ dirty: false, reason: 'outside-press', isPhoneSheet: true })).toBe(false);
    expect(shouldBlockOverlayDismiss({ dirty: false, reason: 'swipe-down', isPhoneSheet: true })).toBe(false);

    // Non-phone-sheet overlays (desktop dialogs/sheets or phone full-screen pages) are not gated by sheet dirty guard.
    expect(shouldBlockOverlayDismiss({ dirty: true, reason: 'outside-press', isPhoneSheet: false })).toBe(false);
  });

  it('lets an explicit dirty boolean override automatic input/change detection', () => {
    // Default (undefined) uses detected state.
    expect(resolveOverlayDirtyState(undefined, false)).toBe(false);
    expect(resolveOverlayDirtyState(undefined, true)).toBe(true);

    // Explicit false allows a search/filter sheet to stay dismissible after typing.
    expect(resolveOverlayDirtyState(false, true)).toBe(false);

    // Explicit true protects custom non-input editors without native input/change events.
    expect(resolveOverlayDirtyState(true, false)).toBe(true);
  });

  it('detects input and change events on a sheet container and cleans up listeners on detach', () => {
    const target = new EventTarget();
    const onDirty = vi.fn();
    const detach = attachDirtyDetectionListeners(target, onDirty);

    target.dispatchEvent(new Event('input'));
    expect(onDirty).toHaveBeenCalledTimes(1);

    target.dispatchEvent(new Event('change'));
    expect(onDirty).toHaveBeenCalledTimes(2);

    // Non-edit events do not mark dirty.
    target.dispatchEvent(new Event('click'));
    expect(onDirty).toHaveBeenCalledTimes(2);

    detach();
    target.dispatchEvent(new Event('input'));
    target.dispatchEvent(new Event('change'));
    expect(onDirty).toHaveBeenCalledTimes(2);
  });

  it('ignores search/filter inputs and data-dirty-ignore controls in default dirty detection', () => {
    const searchInput = { type: 'search', getAttribute: (n: string) => (n === 'type' ? 'search' : null) } as unknown as EventTarget;
    const searchbox = { getAttribute: (n: string) => (n === 'role' ? 'searchbox' : null) } as unknown as EventTarget;
    const optedOut = { getAttribute: (n: string) => (n === 'data-dirty-ignore' ? '' : null) } as unknown as EventTarget;
    const nestedInOptOut = {
      type: 'text',
      getAttribute: () => null,
      closest: (sel: string) => (sel.includes('data-dirty-ignore') ? {} : null),
    } as unknown as EventTarget;
    const normalInput = { type: 'text', getAttribute: () => null, closest: () => null } as unknown as EventTarget;

    expect(shouldIgnoreDirtyTarget(searchInput)).toBe(true);
    expect(shouldIgnoreDirtyTarget(searchbox)).toBe(true);
    expect(shouldIgnoreDirtyTarget(optedOut)).toBe(true);
    expect(shouldIgnoreDirtyTarget(nestedInOptOut)).toBe(true);
    expect(shouldIgnoreDirtyTarget(normalInput)).toBe(false);

    // Verify attachDirtyDetectionListeners skips ignored targets and fires for normal inputs.
    const listeners = new Map<string, Set<EventListener>>();
    const container = {
      addEventListener(type: string, fn: EventListener) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: EventListener) {
        listeners.get(type)?.delete(fn);
      },
    };
    const emit = (type: string, target: EventTarget) => {
      for (const fn of listeners.get(type) ?? []) fn({ target } as Event);
    };

    const onDirty = vi.fn();
    const detach = attachDirtyDetectionListeners(container, onDirty);
    emit('input', searchInput);
    emit('change', searchbox);
    emit('input', optedOut);
    emit('input', nestedInOptOut);
    expect(onDirty).not.toHaveBeenCalled();

    emit('input', normalInput);
    expect(onDirty).toHaveBeenCalledTimes(1);
    detach();
  });

  it('computes swipe-down drag offsets with dirty resistance and reduced-motion respect', () => {
    // Clean sheet tracks finger 1:1.
    expect(computeSwipeDismissOffset({ deltaY: 80, dirty: false, reducedMotion: false })).toBe(80);
    expect(computeSwipeDismissOffset({ deltaY: -20, dirty: false, reducedMotion: false })).toBe(0);

    // Dirty sheet applies capped rubber-band resistance.
    expect(computeSwipeDismissOffset({ deltaY: 100, dirty: true, reducedMotion: false })).toBe(15);
    expect(computeSwipeDismissOffset({ deltaY: 400, dirty: true, reducedMotion: false })).toBe(24);

    // Reduced motion keeps visual translation at 0.
    expect(computeSwipeDismissOffset({ deltaY: 120, dirty: false, reducedMotion: false })).toBe(120);
    expect(computeSwipeDismissOffset({ deltaY: 120, dirty: false, reducedMotion: true })).toBe(0);
    expect(computeSwipeDismissOffset({ deltaY: 120, dirty: true, reducedMotion: true })).toBe(0);
  });

  it('commits downward swipe dismissal only when clean and past distance or flick threshold', () => {
    // Dirty sheet never dismisses on swipe regardless of distance or velocity.
    expect(shouldCommitSwipeDismiss({ deltaY: 260, velocityPxPerMs: 2.0, sheetHeight: 320, dirty: true })).toBe(false);

    // Short slow drag does not dismiss.
    expect(shouldCommitSwipeDismiss({ deltaY: 30, velocityPxPerMs: 0.1, sheetHeight: 320, dirty: false })).toBe(false);

    // Distance past 25% of sheet height (80px for 320px sheet) dismisses.
    expect(shouldCommitSwipeDismiss({ deltaY: 85, velocityPxPerMs: 0.1, sheetHeight: 320, dirty: false })).toBe(true);

    // Fast downward flick past 36px dismisses even below distance threshold.
    expect(shouldCommitSwipeDismiss({ deltaY: 42, velocityPxPerMs: 0.6, sheetHeight: 400, dirty: false })).toBe(true);
  });
});
