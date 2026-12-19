import { useCallback, useRef, type RefObject } from 'react';

export type OverlayFinalFocus =
  | boolean
  | RefObject<HTMLElement | null>
  | ((closeType: string) => void | boolean | HTMLElement | null);

export interface CapturedOverlayOpener {
  opener: HTMLElement | null;
  menuTrigger: HTMLElement | null;
  containers: HTMLElement[];
}

const MENU_SELECTOR = '[role="menu"], .menu-popup';
const CONTAINER_SELECTOR = '[role="dialog"], [role="alertdialog"], section, nav, article, [role="region"], [role="list"], table, main';
const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not(:disabled)',
  'input:not(:disabled):not([type="hidden"])',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

let pendingMenuReturnTarget: HTMLElement | null = null;
let pendingMenuClearFrame = 0;

function isHTMLElement(value: unknown): value is HTMLElement {
  if (!value || typeof value !== 'object') return false;
  if (typeof HTMLElement !== 'undefined') return value instanceof HTMLElement;
  return 'isConnected' in value && typeof (value as { focus?: unknown }).focus === 'function';
}

function escapeSelectorValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

/**
 * Records the surviving return target for an open menu that does not have a
 * button trigger linked via `aria-controls` (such as a right-click ContextMenu).
 * When an item in that menu opens a Dialog, Sheet, or ConfirmDialog in the same
 * turn, the overlay captures this target as its menu fallback.
 */
export function rememberOverlayMenuTarget(element: HTMLElement | null) {
  pendingMenuReturnTarget = element;
  if (typeof cancelAnimationFrame === 'function' && pendingMenuClearFrame) {
    cancelAnimationFrame(pendingMenuClearFrame);
    pendingMenuClearFrame = 0;
  }
}

/**
 * Releases a previously remembered menu target on the next animation frame so
 * overlays mounted in the same event batch can still capture it.
 */
export function releaseOverlayMenuTarget(element?: HTMLElement | null) {
  if (element !== undefined && pendingMenuReturnTarget !== element) return;
  if (typeof requestAnimationFrame !== 'function') {
    pendingMenuReturnTarget = null;
    return;
  }
  if (pendingMenuClearFrame) cancelAnimationFrame(pendingMenuClearFrame);
  pendingMenuClearFrame = requestAnimationFrame(() => {
    pendingMenuClearFrame = 0;
    if (element === undefined || pendingMenuReturnTarget === element) {
      pendingMenuReturnTarget = null;
    }
  });
}

function findTriggerForMenu(menu: HTMLElement): HTMLElement | null {
  const doc = menu.ownerDocument;
  if (!doc) return null;
  if (menu.id) {
    const controller = doc.querySelector<HTMLElement>(`[aria-controls="${escapeSelectorValue(menu.id)}"]`);
    if (isHTMLElement(controller) && !menu.contains(controller)) return controller;
  }
  const labelledBy = menu.getAttribute('aria-labelledby');
  if (labelledBy) {
    for (const id of labelledBy.trim().split(/\s+/)) {
      if (!id) continue;
      const labelEl = doc.getElementById(id);
      if (isHTMLElement(labelEl) && !menu.contains(labelEl)) return labelEl;
    }
  }
  return null;
}

/**
 * Walks up from a focused element inside a menu (including nested submenus) to
 * locate the menu's trigger control outside the menu popup.
 */
export function findMenuTrigger(element: HTMLElement | null): HTMLElement | null {
  let current = element;
  const visited = new Set<HTMLElement>();
  let trigger: HTMLElement | null = null;
  while (current) {
    const menu = current.closest<HTMLElement>(MENU_SELECTOR);
    if (!menu || visited.has(menu)) break;
    visited.add(menu);
    const candidate = findTriggerForMenu(menu);
    if (!candidate) break;
    trigger = candidate;
    current = candidate;
  }
  if (trigger) return trigger;
  if (element?.closest(MENU_SELECTOR) && pendingMenuReturnTarget) {
    return pendingMenuReturnTarget;
  }
  return null;
}

function collectContainers(anchor: HTMLElement | null, doc: Document): HTMLElement[] {
  const containers: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  const add = (el: HTMLElement | null | undefined) => {
    if (!isHTMLElement(el) || seen.has(el)) return;
    seen.add(el);
    containers.push(el);
  };

  let cursor: HTMLElement | null = anchor;
  while (cursor) {
    const container: HTMLElement | null = cursor.closest<HTMLElement>(CONTAINER_SELECTOR);
    if (!container) break;
    add(container);
    cursor = container.parentElement;
  }

  add(doc.getElementById('workspace-main') ?? doc.querySelector<HTMLElement>('main'));
  return containers;
}

export function isSurvivingFocusTarget(el: HTMLElement | null | undefined): el is HTMLElement {
  if (!isHTMLElement(el) || !el.isConnected) return false;
  const doc = el.ownerDocument;
  if (doc && (el === doc.body || el === doc.documentElement)) return false;
  if (el.closest('[hidden], [inert]')) return false;
  if (typeof el.matches === 'function' && el.matches(':disabled')) return false;
  if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
  return true;
}

function findFirstFocusableIn(container: HTMLElement): HTMLElement | null {
  const candidates = container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  for (const candidate of candidates) {
    if (!isSurvivingFocusTarget(candidate)) continue;
    const nestedDialog = candidate.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]');
    if (nestedDialog && nestedDialog !== container) continue;
    return candidate;
  }
  return null;
}

export function captureOverlayOpener(
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): CapturedOverlayOpener {
  if (!doc) return { opener: null, menuTrigger: null, containers: [] };
  const active = doc.activeElement;
  const opener =
    isHTMLElement(active) && active !== doc.body && active !== doc.documentElement
      ? active
      : null;
  const menuTrigger = findMenuTrigger(opener);
  // Walk containers from the menu trigger when available because portaled menus
  // live directly under document.body rather than inside the triggering list.
  const containers = collectContainers(menuTrigger ?? opener, doc);
  return { opener, menuTrigger, containers };
}

export function resolveOverlayFinalFocus(
  captured: CapturedOverlayOpener,
  finalFocus: OverlayFinalFocus | undefined,
  closeType: string,
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): boolean | HTMLElement | null {
  if (finalFocus === false) return false;

  if (typeof finalFocus === 'function') {
    const result = finalFocus(closeType);
    if (result === false || result === undefined) return false;
    if (isHTMLElement(result)) {
      if (isSurvivingFocusTarget(result)) return result;
    }
  } else if (finalFocus && typeof finalFocus === 'object' && 'current' in finalFocus) {
    if (isSurvivingFocusTarget(finalFocus.current)) return finalFocus.current;
  }

  if (isSurvivingFocusTarget(captured.opener)) return captured.opener;
  if (isSurvivingFocusTarget(captured.menuTrigger)) return captured.menuTrigger;

  for (const container of captured.containers) {
    if (!container.isConnected) continue;
    const focusable = findFirstFocusableIn(container);
    if (focusable) return focusable;
    if (container.tabIndex >= 0 || container.getAttribute('tabindex') === '-1') {
      return container;
    }
  }

  const main = doc?.getElementById('workspace-main') ?? doc?.querySelector<HTMLElement>('main');
  if (isHTMLElement(main) && main.isConnected) {
    return findFirstFocusableIn(main) ?? main;
  }

  return true;
}

/**
 * Returns true when focus has already moved to another surviving element outside
 * the closing overlay popup (for example, when a phone bottom sheet finishes its
 * closing animation after the user has already tapped another control or opened
 * a new menu/dialog).
 */
export function hasFocusMovedOutsideOverlay(
  popup: HTMLElement | null,
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): boolean {
  if (!doc) return false;
  const active = doc.activeElement;
  return (
    isHTMLElement(active) &&
    active.isConnected &&
    active !== doc.body &&
    active !== doc.documentElement &&
    (!popup || !popup.contains(active))
  );
}

/**
 * Captures the element that opened a conditionally mounted Dialog, Sheet, or
 * ConfirmDialog before React commits (and before `autoFocus` moves focus), then
 * resolves a surviving focus target at close time so focus never drops to
 * `document.body`.
 */
export function useOverlayFinalFocus(finalFocus?: OverlayFinalFocus) {
  const popupRef = useRef<HTMLDivElement | null>(null);
  const capturedRef = useRef<CapturedOverlayOpener | null>(null);
  if (capturedRef.current === null) {
    capturedRef.current = captureOverlayOpener();
  }
  const finalFocusRef = useRef(finalFocus);
  finalFocusRef.current = finalFocus;

  const resolvedFinalFocus = useCallback((closeType: string): boolean | HTMLElement | null => {
    const explicit = finalFocusRef.current;
    if (explicit === undefined && hasFocusMovedOutsideOverlay(popupRef.current)) {
      return false;
    }
    return resolveOverlayFinalFocus(capturedRef.current!, explicit, closeType);
  }, []);

  return { popupRef, finalFocus: resolvedFinalFocus };
}
