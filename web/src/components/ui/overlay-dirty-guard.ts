import { useEffect, useRef, useState } from 'react';

export type OverlayCloseReason =
  | 'outside-press'
  | 'swipe-down'
  | 'close-press'
  | 'escape-key'
  | 'back'
  | string
  | undefined;

const SWIPE_ACTIVATE_PX = 8;

/** Returns true for stray/accidental dismiss gestures that should be blocked when a phone sheet has unsaved edits. */
export function isAccidentalDismissReason(reason: OverlayCloseReason): boolean {
  return reason === 'outside-press' || reason === 'swipe-down';
}

/** Resolves effective dirty state, letting an explicit `dirty` boolean override automatic `input`/`change` detection. */
export function resolveOverlayDirtyState(explicitDirty: boolean | undefined, detectedDirty: boolean): boolean {
  return explicitDirty !== undefined ? explicitDirty : detectedDirty;
}

/**
 * Prevents a phone bottom sheet with unsaved edits from closing on stray
 * outside backdrop taps or downward swipes while keeping explicit Close/Cancel,
 * Escape, and Back working.
 */
export function shouldBlockOverlayDismiss(options: {
  dirty: boolean;
  reason: OverlayCloseReason;
  isPhoneSheet: boolean;
}): boolean {
  return options.isPhoneSheet && options.dirty && isAccidentalDismissReason(options.reason);
}

/** Computes the visual Y drag offset (px) for a downward swipe gesture. */
export function computeSwipeDismissOffset(options: {
  deltaY: number;
  dirty: boolean;
  reducedMotion: boolean;
}): number {
  if (options.reducedMotion || options.deltaY <= 0) return 0;
  if (options.dirty) {
    // Gentle rubber-band resistance signals the sheet is protected from stray swipes.
    return Math.min(24, Math.round(options.deltaY * 0.15));
  }
  return Math.round(options.deltaY);
}

/** Returns true when a completed downward swipe should dismiss the sheet. */
export function shouldCommitSwipeDismiss(options: {
  deltaY: number;
  velocityPxPerMs: number;
  sheetHeight: number;
  dirty: boolean;
}): boolean {
  if (options.dirty || options.deltaY <= 0) return false;
  const height = options.sheetHeight > 0 ? options.sheetHeight : 320;
  const distanceThreshold = Math.max(56, Math.min(112, height * 0.25));
  return options.deltaY >= distanceThreshold || (options.deltaY >= 36 && options.velocityPxPerMs >= 0.45);
}

interface EventTargetLike {
  addEventListener: (type: string, listener: EventListener) => void;
  removeEventListener: (type: string, listener: EventListener) => void;
}

interface DirtyTargetCandidate {
  type?: unknown;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

/**
 * Returns true for search/filter controls (`input[type="search"]`,
 * `[role="searchbox"]`) or explicitly opted-out controls (`[data-dirty-ignore]`)
 * that should not mark a phone sheet as having unsaved edits.
 */
export function shouldIgnoreDirtyTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const candidate = target as DirtyTargetCandidate;
  if (candidate.type === 'search') return true;
  if (candidate.getAttribute?.('type') === 'search') return true;
  if (candidate.getAttribute?.('role') === 'searchbox') return true;
  if (candidate.getAttribute?.('data-dirty-ignore') !== null && candidate.getAttribute?.('data-dirty-ignore') !== undefined) {
    return true;
  }
  if (typeof candidate.closest === 'function') {
    if (candidate.closest('[data-dirty-ignore], input[type="search"], [role="searchbox"]')) {
      return true;
    }
  }
  return false;
}

/**
 * Attaches default dirty-guard detection (`input` and `change` events) to a
 * sheet container element and invokes `onDirty` when any editable form control
 * inside emits an edit event (ignoring search/filter inputs and `[data-dirty-ignore]`).
 */
export function attachDirtyDetectionListeners(
  element: EventTargetLike,
  onDirty: () => void,
): () => void {
  const handleEdit: EventListener = (event) => {
    if (shouldIgnoreDirtyTarget(event.target)) return;
    onDirty();
  };
  element.addEventListener('input', handleEdit);
  element.addEventListener('change', handleEdit);
  return () => {
    element.removeEventListener('input', handleEdit);
    element.removeEventListener('change', handleEdit);
  };
}

/**
 * Tracks whether a phone sheet has unsaved typing. Listens for `input`/`change`
 * inside `popupEl` by default (resetting when closed/reopened), unless an
 * explicit `dirty` boolean override is supplied.
 */
export function useOverlayDirtyGuard(options: {
  open: boolean;
  dirty?: boolean;
  popupEl: HTMLElement | null;
}): boolean {
  const { open, dirty, popupEl } = options;
  const [detectedDirty, setDetectedDirty] = useState(false);

  useEffect(() => {
    if (!open) {
      setDetectedDirty(false);
      return;
    }
    if (dirty !== undefined || !popupEl) return;
    return attachDirtyDetectionListeners(popupEl, () => {
      setDetectedDirty(true);
    });
  }, [open, dirty, popupEl]);

  return resolveOverlayDirtyState(dirty, open ? detectedDirty : false);
}

function isEditableControl(target: Element): boolean {
  return Boolean(
    target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="slider"]'),
  );
}

function hasScrolledAncestor(target: Element, boundary: HTMLElement): boolean {
  let cursor: HTMLElement | null = target instanceof HTMLElement ? target : target.parentElement;
  while (cursor && cursor !== boundary) {
    if (cursor.scrollTop > 0) return true;
    cursor = cursor.parentElement;
  }
  return boundary.scrollTop > 0;
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Enables downward swipe-to-dismiss on a phone bottom sheet. Works with touch
 * and mouse pointer gestures, cooperates with scrolled sheet bodies, respects
 * `prefers-reduced-motion`, and resists/blocks dismissal when `dirty` is true.
 */
export function useSheetSwipeDismiss(options: {
  enabled: boolean;
  dirty: boolean;
  popupEl: HTMLElement | null;
  onDismiss: () => void;
}) {
  const { enabled, dirty, popupEl, onDismiss } = options;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    if (!enabled || !popupEl) return;

    let pointerId: number | null = null;
    let startX = 0;
    let startY = 0;
    let startTime = 0;
    let lastY = 0;
    let lastTime = 0;
    let dragging = false;

    const resetDrag = () => {
      if (dragging && pointerId !== null) {
        try {
          if (popupEl.hasPointerCapture?.(pointerId)) {
            popupEl.releasePointerCapture(pointerId);
          }
        } catch {
          // Ignore if capture was already released.
        }
      }
      pointerId = null;
      dragging = false;
      delete popupEl.dataset.dragging;
      popupEl.style.removeProperty('--sheet-drag-y');
    };

    const onPointerDown = (event: PointerEvent) => {
      if (pointerId !== null) return;
      if (event.button !== 0 && event.pointerType === 'mouse') return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;

      const onHandleOrHeading = Boolean(target.closest('.phone-sheet-handle, .dialog-heading'));
      if (!onHandleOrHeading) {
        if (isEditableControl(target)) return;
        if (hasScrolledAncestor(target, popupEl)) return;
      }

      pointerId = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      lastY = event.clientY;
      startTime = event.timeStamp || Date.now();
      lastTime = startTime;
      dragging = false;
    };

    const onPointerMove = (event: PointerEvent) => {
      if (pointerId !== event.pointerId) return;
      const deltaX = event.clientX - startX;
      const deltaY = event.clientY - startY;

      if (!dragging) {
        if (Math.abs(deltaX) > SWIPE_ACTIVATE_PX && Math.abs(deltaX) >= Math.abs(deltaY)) {
          // Horizontal gesture: abort swipe tracking.
          resetDrag();
          return;
        }
        if (deltaY < -SWIPE_ACTIVATE_PX) {
          // Upward scroll gesture: abort swipe tracking.
          resetDrag();
          return;
        }
        if (deltaY < SWIPE_ACTIVATE_PX) return;

        dragging = true;
        popupEl.dataset.dragging = 'true';
        try {
          popupEl.setPointerCapture?.(event.pointerId);
        } catch {
          // Synthetic pointer events in tests may not have active browser capture.
        }
      }

      lastY = event.clientY;
      lastTime = event.timeStamp || Date.now();

      const offset = computeSwipeDismissOffset({
        deltaY,
        dirty: dirtyRef.current,
        reducedMotion: prefersReducedMotion(),
      });
      popupEl.style.setProperty('--sheet-drag-y', `${offset}px`);
    };

    const onPointerUp = (event: PointerEvent) => {
      if (pointerId !== event.pointerId) return;
      const wasDragging = dragging;
      const deltaY = event.clientY - startY;
      const endTime = event.timeStamp || Date.now();
      const elapsed = Math.max(1, endTime - startTime);
      const recentElapsed = Math.max(1, endTime - lastTime);
      const instantVelocity = (event.clientY - lastY) / recentElapsed;
      const averageVelocity = deltaY / elapsed;
      const velocityPxPerMs = Math.max(instantVelocity, averageVelocity);
      const sheetHeight = popupEl.getBoundingClientRect().height;

      resetDrag();

      if (
        wasDragging &&
        shouldCommitSwipeDismiss({
          deltaY,
          velocityPxPerMs,
          sheetHeight,
          dirty: dirtyRef.current,
        })
      ) {
        onDismissRef.current();
      }
    };

    const onPointerCancel = (event: PointerEvent) => {
      if (pointerId !== event.pointerId) return;
      resetDrag();
    };

    popupEl.addEventListener('pointerdown', onPointerDown);
    popupEl.addEventListener('pointermove', onPointerMove);
    popupEl.addEventListener('pointerup', onPointerUp);
    popupEl.addEventListener('pointercancel', onPointerCancel);

    return () => {
      resetDrag();
      popupEl.removeEventListener('pointerdown', onPointerDown);
      popupEl.removeEventListener('pointermove', onPointerMove);
      popupEl.removeEventListener('pointerup', onPointerUp);
      popupEl.removeEventListener('pointercancel', onPointerCancel);
    };
  }, [enabled, popupEl]);
}
