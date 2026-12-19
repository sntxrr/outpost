import { useEffect, useLayoutEffect, useRef, useState } from 'react';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

/** Finds the nearest enclosing native modal `<dialog>` or Base UI `.dialog` overlay. */
export function findEnclosingDialog(el: Element | null | undefined): HTMLElement | null {
  if (!el) return null;
  const dialog = el.closest('dialog:modal, .dialog');
  return dialog instanceof HTMLElement ? dialog : null;
}

/**
 * Finds the active native modal `<dialog>` that would mark the rest of the
 * document inert. Prefers the dialog containing `anchor`, falling back to the
 * topmost open `dialog:modal` in document order.
 */
export function findActiveModalDialog(
  anchor?: Element | null,
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): HTMLDialogElement | null {
  if (!doc) return null;
  const fromAnchor = anchor?.closest('dialog:modal');
  if (fromAnchor instanceof HTMLDialogElement) return fromAnchor;
  const active = doc.activeElement instanceof Element ? doc.activeElement.closest('dialog:modal') : null;
  if (active instanceof HTMLDialogElement) return active;
  // When focus is outside any modal dialog (e.g. an async callback opened an
  // overlay while a modal `<dialog>` is open), fall back to the last open
  // `dialog:modal` in document order because the rest of the document is inert.
  const modals = doc.querySelectorAll('dialog:modal');
  const last = modals.length > 0 ? modals[modals.length - 1] : null;
  return last instanceof HTMLDialogElement ? last : null;
}

/**
 * Promotes a portal container element into the browser top layer via
 * `popover="manual"` + `showPopover()`, returning a cleanup function that
 * hides the popover and removes the attribute safely.
 */
export function promotePortalToTopLayer(portalEl: HTMLElement): (() => void) | null {
  if (typeof portalEl.showPopover !== 'function') return null;
  portalEl.setAttribute('popover', 'manual');
  try {
    if (!portalEl.matches(':popover-open')) portalEl.showPopover();
  } catch {
    portalEl.removeAttribute('popover');
    return null;
  }
  return () => {
    try {
      if (portalEl.matches(':popover-open')) portalEl.hidePopover();
    } catch {
      // Ignore if already disconnected.
    }
    portalEl.removeAttribute('popover');
  };
}

/**
 * React hook for conditionally mounted overlays (`Dialog`, `Sheet`). Captures
 * any open native modal `<dialog>` (or `:popover-open` top-layer surface such
 * as docked Compose) on mount so the overlay's Base UI portal renders inside
 * the modal `<dialog>` and promotes to the top layer — keeping pointer events
 * and focus usable above modal inert subtrees.
 */
export function useModalOverlayTopLayer() {
  const capturedRef = useRef<{ modalDialog: HTMLDialogElement | null; inOpenPopover: boolean } | null>(null);
  if (capturedRef.current === null) {
    if (typeof document !== 'undefined') {
      const active = document.activeElement instanceof Element ? document.activeElement : null;
      const modalDialog = findActiveModalDialog(active, document);
      const inOpenPopover = Boolean(!modalDialog && active?.closest(':popover-open'));
      capturedRef.current = { modalDialog, inOpenPopover };
    } else {
      capturedRef.current = { modalDialog: null, inOpenPopover: false };
    }
  }

  const { modalDialog, inOpenPopover } = capturedRef.current;
  const [portalEl, setPortalEl] = useState<HTMLDivElement | null>(null);
  const [inTopLayer, setInTopLayer] = useState(false);

  useIsomorphicLayoutEffect(() => {
    if (!portalEl) {
      setInTopLayer(false);
      return;
    }
    if (!modalDialog && !inOpenPopover) {
      setInTopLayer(false);
      return;
    }
    if (modalDialog && !modalDialog.contains(portalEl)) {
      setInTopLayer(false);
      return;
    }
    const cleanup = promotePortalToTopLayer(portalEl);
    if (!cleanup) {
      setInTopLayer(false);
      return;
    }
    setInTopLayer(true);
    return () => {
      cleanup();
      setInTopLayer(false);
    };
  }, [portalEl, modalDialog, inOpenPopover]);

  return {
    portalRef: setPortalEl,
    portalContainer: modalDialog ?? undefined,
    inModalDialog: modalDialog !== null,
    inTopLayer,
  };
}
