import { useEffect, useLayoutEffect, useRef, useState, type HTMLAttributes } from 'react';
import { useOverlayHistory } from '../../lib/overlay-history';
import { useIsPhone } from '../../lib/phone';
import { useOverlayDirtyGuard, useSheetSwipeDismiss } from './overlay-dirty-guard';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

/**
 * Strips Floating UI's inline positioning styles from a Base UI `Positioner`
 * render prop on phone so the bottom sheet renders cleanly via CSS without
 * fighting inline `transform` / `top` / `left` positioning.
 */
export function stripFloatingPositionerProps<T extends HTMLAttributes<HTMLDivElement>>(
  props: T,
  open: boolean,
): Omit<T, 'style'> & { style?: HTMLAttributes<HTMLDivElement>['style'] } {
  const { style: _floatingStyle, ...rest } = props;
  return open ? rest : { ...rest, style: { pointerEvents: 'none' } };
}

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

export interface UseOverlayPortalTopLayerOptions {
  open: boolean;
  resolveAnchor?: () => Element | null | undefined;
  anchorKey?: unknown;
  modalOnly?: boolean;
}

/**
 * Shared portal top-layer hook for overlays. Resolves enclosing native modal
 * `<dialog>`, Base UI `.dialog`, or `:popover-open` surfaces whenever `open`
 * transitions true and promotes the portal into the browser top layer.
 */
export function useOverlayPortalTopLayer({
  open,
  resolveAnchor,
  anchorKey,
  modalOnly = false,
}: UseOverlayPortalTopLayerOptions) {
  const openerRef = useRef<Element | null>(null);
  const wasOpenRef = useRef(false);
  if (open && !wasOpenRef.current && typeof document !== 'undefined') {
    const active = document.activeElement instanceof Element ? document.activeElement : null;
    openerRef.current = active && active !== document.body && active !== document.documentElement ? active : null;
  }
  wasOpenRef.current = open;

  const [portalEl, setPortalEl] = useState<HTMLDivElement | null>(null);
  const [inTopLayer, setInTopLayer] = useState(false);
  const [dialogContainer, setDialogContainer] = useState<HTMLElement | null>(null);

  const getAnchor = () => resolveAnchor?.() ?? openerRef.current;

  const resolveContainer = (anchorEl: Element | null = getAnchor()): HTMLElement | null =>
    modalOnly ? findActiveModalDialog(anchorEl) : (findEnclosingDialog(anchorEl) ?? findActiveModalDialog(anchorEl));

  const currentDialogContainer =
    open && typeof document !== 'undefined' ? (resolveContainer() ?? dialogContainer) : dialogContainer;

  useIsomorphicLayoutEffect(() => {
    setDialogContainer(open ? resolveContainer() : null);
  }, [open, anchorKey]);

  useIsomorphicLayoutEffect(() => {
    if (!open || !portalEl) {
      setInTopLayer(false);
      return;
    }
    const anchorEl = getAnchor();
    const enclosingDialog = resolveContainer(anchorEl);
    if (enclosingDialog && !enclosingDialog.contains(portalEl)) {
      setInTopLayer(false);
      return;
    }
    if (!enclosingDialog && !anchorEl?.closest(':popover-open')) {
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
  }, [open, anchorKey, currentDialogContainer, portalEl]);

  const inModalDialog =
    typeof HTMLDialogElement !== 'undefined' && currentDialogContainer instanceof HTMLDialogElement;

  return {
    portalRef: setPortalEl,
    portalContainer: currentDialogContainer ?? undefined,
    inModalDialog,
    inTopLayer,
  };
}

export function useModalOverlayTopLayer() {
  return useOverlayPortalTopLayer({ open: true, modalOnly: true });
}

export interface UsePhoneOverlayOptions extends UseOverlayPortalTopLayerOptions {
  onBack: () => boolean | void;
  onSwipeDismiss: () => void;
  dirty?: boolean;
  isSheet?: boolean;
  history?: boolean;
}

/**
 * Shared phone overlay controller combining phone detection, top-layer portal
 * promotion, dirty-guard detection, router-safe Back history, downward swipe
 * dismissal, and Escape suppression inside modal dialogs / phone overlays.
 */
export function usePhoneOverlay({
  open,
  onBack,
  onSwipeDismiss,
  dirty,
  isSheet = true,
  history = true,
  resolveAnchor,
  anchorKey,
  modalOnly = false,
}: UsePhoneOverlayOptions) {
  const isPhone = useIsPhone();
  const [popupEl, setPopupEl] = useState<HTMLDivElement | null>(null);
  const topLayer = useOverlayPortalTopLayer({ open, resolveAnchor, anchorKey, modalOnly });
  const isPhoneSheet = isPhone && isSheet;
  const effectiveDirty = useOverlayDirtyGuard({ open: open && isPhoneSheet, dirty, popupEl });

  useOverlayHistory({
    open,
    onClose: onBack,
    enabled: history,
    inModalDialog: topLayer.inModalDialog,
  });

  useSheetSwipeDismiss({
    enabled: open && isPhoneSheet,
    dirty: effectiveDirty,
    popupEl,
    onDismiss: onSwipeDismiss,
  });

  const onPopupKeyDown = (event: { key: string; preventDefault: () => void }) => {
    if ((topLayer.inModalDialog || isPhone) && event.key === 'Escape') {
      event.preventDefault();
    }
  };

  return {
    isPhone,
    isPhoneSheet,
    popupEl,
    setPopupEl,
    effectiveDirty,
    onPopupKeyDown,
    ...topLayer,
  };
}
