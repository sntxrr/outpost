import { ContextMenu as BaseContextMenu } from '@base-ui/react/context-menu';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  isTouchContextEvent,
  resolveContextMenuEntries,
  resolveContextSelection,
  shouldAllowNativeContextMenu,
  type ContextMenuActionContext,
  type ContextMenuEntry,
  type ContextMenuSelection,
} from './context-menu-rules';
import './dialog.css';
import { MenuItem, MenuSeparator, PhoneMenuSheetBody } from './menu';
import './menu.css';
import { hasFocusMovedOutsideOverlay, releaseOverlayMenuTarget, rememberOverlayMenuTarget } from './overlay-focus';
import { stripFloatingPositionerProps, usePhoneOverlay } from './overlay-top-layer';

export {
  defineContextMenuActions,
  isNativeContextMenuTarget,
  isTouchContextEvent,
  NATIVE_CONTEXT_MENU_SELECTOR,
  resolveContextMenuEntries,
  resolveContextSelection,
  resolveEventElement,
  shouldAllowNativeContextMenu,
  type ContextMenuActionContext,
  type ContextMenuActionEntry,
  type ContextMenuElementLike,
  type ContextMenuEntry,
  type ContextMenuEventLike,
  type ContextMenuNodeLike,
  type ContextMenuScope,
  type ContextMenuSelection,
  type ContextMenuSeparatorEntry,
  type ContextSelectionDecision,
  type ResolvedContextMenuAction,
  type ResolvedContextMenuEntry,
  type ResolvedContextMenuSeparator,
} from './context-menu-rules';

export interface ResolvedContextTarget<TTarget> {
  /** Stable identifier of the right-clicked item (matched against `selection.selectedIds`). */
  id: string;
  /** The item's row/card DOM element (used for `data-menu-target` and `focusSelector`). */
  element: HTMLElement;
  /** Target payload passed to `actions`, `renderMenu`, and `label`. */
  target: TTarget;
}

export interface ContextMenuOpenState<TTarget> {
  id: string;
  element: HTMLElement;
  target: TTarget;
  count: number;
}

export interface ContextMenuProps<TTarget> {
  /**
   * Resolves the right-clicked DOM element into an item target. Returning
   * `null` or `undefined` lets the browser's native menu through.
   */
  resolveTarget: (event: Event) => ResolvedContextTarget<TTarget> | null | undefined;
  /**
   * Optional shared selection controller slice. Right-clicking an unselected
   * item selects it before opening; right-clicking an already-selected item
   * keeps the existing selection intact.
   */
  selection?: ContextMenuSelection;
  /** Declarative action table (or factory) rendered as menu items. */
  actions?:
    | readonly ContextMenuEntry<NoInfer<TTarget>>[]
    | ((state: ContextMenuOpenState<NoInfer<TTarget>>) => readonly ContextMenuEntry<NoInfer<TTarget>>[]);
  /** Optional heading rendered above `actions`. */
  renderHeader?: (state: ContextMenuOpenState<NoInfer<TTarget>>) => ReactNode;
  /** Custom menu body when a caller renders its own menu items (e.g. Drive's `contextActions`). */
  renderMenu?: (state: ContextMenuOpenState<NoInfer<TTarget>>) => ReactNode;
  /** Accessible name for the popup menu (`aria-label`). */
  label: string | ((state: ContextMenuOpenState<NoInfer<TTarget>> | undefined) => string);
  /** Class name applied to the `ContextMenu.Trigger` wrapper. */
  triggerClassName?: string;
  /** Extra class name appended to `ContextMenu.Popup` alongside `menu-popup`. */
  popupClassName?: string;
  /** Gap in pixels between the pointer anchor and popup. Defaults to 4. */
  sideOffset?: number;
  /** Minimum distance in pixels from viewport edges. Defaults to 8. */
  collisionPadding?: number;
  /** Marks the right-clicked target element with `data-menu-target` while the menu is open. */
  markTarget?: boolean;
  /** Selector inside the target element to return focus to on close when no custom `finalFocus` overrides it. */
  focusSelector?: string;
  /** Custom focus restoration on close; receives the most recently opened target state. */
  finalFocus?: (state: ContextMenuOpenState<NoInfer<TTarget>> | undefined) => boolean | HTMLElement | null;
  /** Disable opening Outpost's context menu (lets the browser's native menu through). */
  disabled?: boolean;
  /** Suppress opening on touch/compact surfaces (e.g. when touch long-press owns selection). */
  suppressTouch?: boolean;
  /** Cancel Base UI's built-in touch long-press events. Defaults to `true` when `selection` is provided. */
  ignoreTouchEvents?: boolean;
  /** Extra CSS selector for regions inside this trigger that must keep the native browser menu. */
  extraNativeSelector?: string;
  /** Optional lifecycle callback when the menu opens or closes. */
  onOpenChange?: (open: boolean, state: ContextMenuOpenState<NoInfer<TTarget>> | undefined) => void;
  children: ReactNode;
}

/**
 * Tracks `contextmenu` events claimed by an inner `<ContextMenu>` so an
 * enclosing `<ContextMenu>` lets them bubble to React's root handler.
 */
const claimedContextMenuEvents = new WeakSet<Event>();

/**
 * Renders a Pillar's declarative `ContextMenuEntry` table inside either a
 * `<ContextMenu>` or a `<Menu>` (e.g. a row's `⋯` button), ensuring both
 * surfaces share the exact same rules, labels, and action handlers.
 */
export function ContextMenuActionList<TTarget>({
  entries,
  context,
}: {
  entries: readonly ContextMenuEntry<TTarget>[];
  context: ContextMenuActionContext<TTarget>;
}) {
  const resolved = resolveContextMenuEntries(entries, context);
  return (
    <>
      {resolved.map((entry) =>
        entry.kind === 'separator' ? (
          <MenuSeparator key={entry.id} className="menu-separator" />
        ) : (
          <MenuItem
            key={entry.id}
            className="menu-item"
            disabled={entry.disabled}
            data-tone={entry.tone === 'danger' ? 'danger' : undefined}
            onClick={() => entry.onSelect(context)}
          >
            {entry.label}
          </MenuItem>
        ),
      )}
    </>
  );
}

/**
 * Shared selection-aware right-click menu wrapper built over Base UI's
 * ContextMenu.
 *
 * - Escape hatch: `Shift`+right-click and editable text fields, CodeMirror
 *   editors, and message/note bodies stop propagation before Base UI sees the
 *   event, leaving `defaultPrevented` false so the browser's native menu opens.
 * - Selection-aware: right-clicking an unselected item selects it before
 *   opening; right-clicking an already-selected item preserves multi-selection.
 * - Touch-safe: cancels Base UI's built-in touch long-press when selection
 *   owns touch multi-select mode.
 */
export function ContextMenu<TTarget>({
  resolveTarget,
  selection,
  actions,
  renderHeader,
  renderMenu,
  label,
  triggerClassName,
  popupClassName,
  sideOffset = 4,
  collisionPadding = 8,
  markTarget = false,
  focusSelector,
  finalFocus,
  disabled = false,
  suppressTouch = false,
  ignoreTouchEvents,
  extraNativeSelector,
  onOpenChange,
  children,
}: ContextMenuProps<TTarget>) {
  const [isOpen, setIsOpen] = useState(false);
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;
  const [triggerEl, setTriggerEl] = useState<HTMLElement | null>(null);
  const [activeState, setActiveState] = useState<ContextMenuOpenState<TTarget>>();
  const lastOpenStateRef = useRef<ContextMenuOpenState<TTarget> | undefined>(undefined);
  const markedElementRef = useRef<HTMLElement | null>(null);
  const menuReturnTargetRef = useRef<HTMLElement | null>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const effectiveIgnoreTouch = ignoreTouchEvents ?? Boolean(selection);

  const latestRef = useRef({
    resolveTarget,
    selection,
    actions,
    renderMenu,
    disabled,
    suppressTouch,
    ignoreTouchEvents: effectiveIgnoreTouch,
    extraNativeSelector,
  });
  latestRef.current = {
    resolveTarget,
    selection,
    actions,
    renderMenu,
    disabled,
    suppressTouch,
    ignoreTouchEvents: effectiveIgnoreTouch,
    extraNativeSelector,
  };

  function clearMarkedElement() {
    markedElementRef.current?.removeAttribute('data-menu-target');
    markedElementRef.current = null;
  }

  const closeMenu = useCallback(() => {
    if (!isOpenRef.current) return;
    clearMarkedElement();
    releaseOverlayMenuTarget(menuReturnTargetRef.current);
    menuReturnTargetRef.current = null;
    setIsOpen(false);
    onOpenChangeRef.current?.(false, lastOpenStateRef.current);
  }, []);

  const { isPhone, setPopupEl, portalRef, portalContainer, inTopLayer, onPopupKeyDown } = usePhoneOverlay({
    open: isOpen,
    onBack: closeMenu,
    onSwipeDismiss: closeMenu,
    dirty: false,
    resolveAnchor: () => activeState?.element ?? triggerEl,
    anchorKey: activeState?.element ?? triggerEl,
  });

  const popupRef = useRef<HTMLDivElement | null>(null);
  const setCombinedPopupRef = useCallback(
    (node: HTMLDivElement | null) => {
      popupRef.current = node;
      setPopupEl(node);
    },
    [setPopupEl],
  );

  useEffect(() => () => {
    clearMarkedElement();
    releaseOverlayMenuTarget(menuReturnTargetRef.current);
    menuReturnTargetRef.current = null;
  }, []);

  useEffect(() => {
    if (!triggerEl) return;

    function allowNativeOrDelegate(event: MouseEvent) {
      const hasAncestorTrigger = Boolean(triggerEl!.parentElement?.closest('[data-outpost-context-menu]'));
      if (!hasAncestorTrigger) {
        event.stopPropagation();
      }
    }

    function handleNativeContextMenu(event: MouseEvent) {
      // An inner Outpost context menu already claimed this event; let it reach React's root.
      if (claimedContextMenuEvents.has(event)) return;

      const latest = latestRef.current;

      // Stop propagation (without preventDefault) on Shift+right-click and editable/body
      // targets so Base UI's React handler and document contextmenu listener never run.
      if (shouldAllowNativeContextMenu(event, { extraNativeSelector: latest.extraNativeSelector })) {
        event.stopPropagation();
        return;
      }

      if (latest.disabled || latest.suppressTouch || (latest.ignoreTouchEvents && isTouchContextEvent(event))) {
        allowNativeOrDelegate(event);
        return;
      }

      const resolved = latest.resolveTarget(event);
      if (!resolved) {
        allowNativeOrDelegate(event);
        return;
      }

      if (latest.actions && !latest.renderMenu) {
        const count = latest.selection
          ? resolveContextSelection(resolved.id, latest.selection.selectedIds).effectiveCount
          : 1;
        const target = resolved.target;
        const openState: ContextMenuOpenState<TTarget> = {
          id: resolved.id,
          element: resolved.element,
          target,
          count,
        };
        const rawEntries = typeof latest.actions === 'function' ? latest.actions(openState) : latest.actions;
        if (resolveContextMenuEntries(rawEntries, { target, count }).length === 0) {
          allowNativeOrDelegate(event);
          return;
        }
      }

      claimedContextMenuEvents.add(event);
    }

    triggerEl.addEventListener('contextmenu', handleNativeContextMenu);
    return () => triggerEl.removeEventListener('contextmenu', handleNativeContextMenu);
  }, [triggerEl]);

  const effectiveCount = activeState && selection && selection.selectedIds.has(activeState.id)
    ? selection.selectedIds.size
    : activeState?.count ?? 1;

  const liveState: ContextMenuOpenState<TTarget> | undefined = activeState
    ? { ...activeState, count: effectiveCount }
    : undefined;

  const popupLabel = typeof label === 'function' ? label(liveState) : label;

  function renderPopupContent() {
    if (!liveState) return null;
    if (renderMenu) return renderMenu(liveState);
    if (!actions) return null;
    const entries = typeof actions === 'function' ? actions(liveState) : actions;
    return (
      <>
        {renderHeader?.(liveState)}
        <ContextMenuActionList
          entries={entries}
          context={{ target: liveState.target, count: liveState.count }}
        />
      </>
    );
  }

  const basePopupClass = popupClassName ? `menu-popup ${popupClassName}` : 'menu-popup';

  return (
    <BaseContextMenu.Root
      open={isOpen}
      disabled={disabled}
      onOpenChange={(open, details) => {
        if (!open) {
          closeMenu();
          return;
        }
        clearMarkedElement();

        if (
          suppressTouch ||
          (effectiveIgnoreTouch && isTouchContextEvent(details.event)) ||
          shouldAllowNativeContextMenu(details.event, { extraNativeSelector })
        ) {
          details.cancel();
          return;
        }

        const resolved = resolveTarget(details.event);
        if (!resolved) {
          details.cancel();
          return;
        }

        let count = 1;
        if (selection) {
          const decision = resolveContextSelection(resolved.id, selection.selectedIds);
          count = decision.effectiveCount;
          if (decision.action === 'select-single') {
            selection.setSingle(resolved.id);
          }
        }

        const target = resolved.target;
        const nextState: ContextMenuOpenState<TTarget> = {
          id: resolved.id,
          element: resolved.element,
          target,
          count,
        };

        if (actions && !renderMenu) {
          const rawEntries = typeof actions === 'function' ? actions(nextState) : actions;
          if (resolveContextMenuEntries(rawEntries, { target, count }).length === 0) {
            details.cancel();
            return;
          }
        }

        if (markTarget) {
          markedElementRef.current = resolved.element;
          resolved.element.setAttribute('data-menu-target', '');
        }

        const returnTarget = (focusSelector ? resolved.element.querySelector<HTMLElement>(focusSelector) : null) ?? resolved.element;
        menuReturnTargetRef.current = returnTarget;
        rememberOverlayMenuTarget(returnTarget);

        lastOpenStateRef.current = nextState;
        setActiveState(nextState);
        setIsOpen(true);
        onOpenChange?.(true, nextState);
      }}
    >
      <BaseContextMenu.Trigger
        ref={setTriggerEl}
        data-outpost-context-menu=""
        className={triggerClassName}
      >
        {children}
      </BaseContextMenu.Trigger>
      <BaseContextMenu.Portal ref={portalRef} container={portalContainer}>
        {isPhone && isOpen && <div className="dialog-backdrop" role="presentation" aria-hidden="true" />}
        <BaseContextMenu.Positioner
          className={isPhone ? 'menu-sheet-positioner' : 'menu-positioner'}
          sideOffset={sideOffset}
          collisionPadding={collisionPadding}
          disableAnchorTracking={isPhone}
          positionMethod={isPhone ? undefined : (inTopLayer ? 'fixed' : undefined)}
          render={
            isPhone
              ? (positionerProps) => <div {...stripFloatingPositionerProps(positionerProps, isOpen)} />
              : undefined
          }
        >
          <BaseContextMenu.Popup
            ref={setCombinedPopupRef}
            className={isPhone ? `${basePopupClass} phone-overlay-sheet` : basePopupClass}
            data-phone-form={isPhone ? 'sheet' : undefined}
            aria-label={popupLabel}
            finalFocus={() => {
              if (hasFocusMovedOutsideOverlay(popupRef.current)) return false;
              const state = lastOpenStateRef.current;
              if (finalFocus) return finalFocus(state);
              if (focusSelector && state) {
                const target = state.element.querySelector<HTMLElement>(focusSelector);
                if (target?.isConnected) return target;
              }
              return true;
            }}
            onKeyDown={onPopupKeyDown}
          >
            {isPhone ? (
              <PhoneMenuSheetBody onCancel={closeMenu}>{renderPopupContent()}</PhoneMenuSheetBody>
            ) : (
              renderPopupContent()
            )}
          </BaseContextMenu.Popup>
        </BaseContextMenu.Positioner>
      </BaseContextMenu.Portal>
    </BaseContextMenu.Root>
  );
}
