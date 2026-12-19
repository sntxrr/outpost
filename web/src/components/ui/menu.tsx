import { Menu as BaseMenu } from '@base-ui/react/menu';
import { useCallback, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import './dialog.css';
import './menu.css';
import { hasFocusMovedOutsideOverlay } from './overlay-focus';
import { stripFloatingPositionerProps, usePhoneOverlay } from './overlay-top-layer';

export { stripFloatingPositionerProps };

/** Resolves effective open state for `Menu`, supporting both controlled and uncontrolled usage. */
export function resolveMenuOpenState(controlledOpen: boolean | undefined, uncontrolledOpen: boolean): boolean {
  return controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
}

/** Shared phone bottom-sheet chrome for `Menu` and `ContextMenu`. */
export function PhoneMenuSheetBody({
  children,
  onCancel,
  handleTestID,
}: {
  children: ReactNode;
  onCancel: () => void;
  handleTestID?: string;
}) {
  return (
    <>
      <div className="phone-sheet-handle" aria-hidden="true" data-testid={handleTestID} />
      <div className="menu-sheet-list" role="presentation">{children}</div>
      <div className="menu-sheet-footer" role="presentation">
        <button type="button" className="secondary-button menu-sheet-cancel" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </>
  );
}

function resolveAnchorElement(
  anchor: ComponentProps<typeof BaseMenu.Positioner>['anchor'],
  fallback: Element | null,
): Element | null {
  if (anchor instanceof Element) return anchor;
  if (anchor && typeof anchor === 'object' && 'current' in anchor && anchor.current instanceof Element) {
    return anchor.current;
  }
  return fallback;
}

export function Menu({
  trigger,
  children,
  side = 'right',
  align = 'end',
  sideOffset = 8,
  anchor,
  open,
  onOpenChange,
  label,
  finalFocus,
  popupProps,
  history = true,
}: {
  trigger: ReactNode;
  children: ReactNode;
  side?: 'right' | 'bottom' | 'top';
  align?: 'start' | 'center' | 'end';
  /** The gap in pixels between the popup and what it is placed against. */
  sideOffset?: number;
  /** What the popup is placed against, when not its trigger, such as the row a ⋯ acts on (Base UI's `anchor`). */
  anchor?: ComponentProps<typeof BaseMenu.Positioner>['anchor'];
  /** Controlled open state. Omit to let the menu manage its own open state. */
  open?: boolean;
  /** Runs as the menu opens or closes, before its items render. */
  onOpenChange?: (open: boolean) => void;
  /** The popup's accessible name, when the trigger's own name does not fit it. */
  label?: string;
  /** Where focus goes as the menu closes, when not back to its trigger (Base UI's `finalFocus`). */
  finalFocus?: ComponentProps<typeof BaseMenu.Popup>['finalFocus'];
  /** Additional semantic data attributes spread onto the menu popup element. */
  popupProps?: Readonly<Record<`data-${string}`, string | undefined>>;
  /** Push/pop a router-safe phone Back history entry while open (default `true`). */
  history?: boolean;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isOpen = resolveMenuOpenState(open, uncontrolledOpen);
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;
  const triggerAnchorRef = useRef<Element | null>(null);

  const setOpen = useCallback(
    (next: boolean) => {
      if (!next) triggerAnchorRef.current = null;
      if (open === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [open, onOpenChange],
  );

  const closeMenu = useCallback(() => {
    if (isOpenRef.current) setOpen(false);
  }, [setOpen]);

  const { isPhone, setPopupEl, portalRef, portalContainer, inTopLayer, onPopupKeyDown } = usePhoneOverlay({
    open: isOpen,
    onBack: closeMenu,
    onSwipeDismiss: closeMenu,
    dirty: false,
    history,
    resolveAnchor: () => resolveAnchorElement(anchor, triggerAnchorRef.current),
    anchorKey: anchor,
  });

  const popupRef = useRef<HTMLDivElement | null>(null);
  const setCombinedPopupRef = useCallback(
    (node: HTMLDivElement | null) => {
      popupRef.current = node;
      setPopupEl(node);
    },
    [setPopupEl],
  );
  const finalFocusRef = useRef(finalFocus);
  finalFocusRef.current = finalFocus;
  const resolvedFinalFocus = useCallback(
    (closeType: Parameters<Extract<NonNullable<ComponentProps<typeof BaseMenu.Popup>['finalFocus']>, (...args: never[]) => unknown>>[0]) => {
      // If a closing phone sheet's exit transition finishes after focus has
      // already moved to another control or newly opened menu/dialog, do not
      // yank focus back to the old trigger.
      if (hasFocusMovedOutsideOverlay(popupRef.current)) {
        return false;
      }
      const explicit = finalFocusRef.current;
      if (typeof explicit === 'function') return explicit(closeType);
      if (explicit && typeof explicit === 'object' && 'current' in explicit) {
        return explicit.current ?? false;
      }
      return explicit ?? true;
    },
    [],
  );

  const testID = popupProps?.['data-testid'];

  return (
    <BaseMenu.Root
      open={isOpen}
      onOpenChange={(next, details) => {
        if (next) {
          const fromTrigger = details?.trigger instanceof Element ? details.trigger : null;
          const fromEvent = details?.event?.target instanceof Element ? details.event.target : null;
          triggerAnchorRef.current = fromTrigger ?? fromEvent;
        }
        setOpen(next);
      }}
    >
      {trigger}
      <BaseMenu.Portal ref={portalRef} container={portalContainer}>
        {isPhone && isOpen && <div className="dialog-backdrop" role="presentation" aria-hidden="true" />}
        <BaseMenu.Positioner
          side={side}
          sideOffset={sideOffset}
          align={align}
          anchor={anchor}
          disableAnchorTracking={isPhone}
          positionMethod={isPhone ? undefined : (inTopLayer ? 'fixed' : undefined)}
          className={isPhone ? 'menu-sheet-positioner' : 'menu-positioner'}
          render={isPhone ? (p) => <div {...stripFloatingPositionerProps(p, isOpen)} /> : undefined}
        >
          <BaseMenu.Popup
            ref={setCombinedPopupRef}
            className={isPhone ? 'menu-popup phone-overlay-sheet' : 'menu-popup'}
            data-phone-form={isPhone ? 'sheet' : undefined}
            aria-label={label}
            finalFocus={resolvedFinalFocus}
            onKeyDown={onPopupKeyDown}
            {...popupProps}
          >
            {isPhone ? (
              <PhoneMenuSheetBody onCancel={closeMenu} handleTestID={testID ? `${testID}-handle` : undefined}>
                {children}
              </PhoneMenuSheetBody>
            ) : (
              children
            )}
          </BaseMenu.Popup>
        </BaseMenu.Positioner>
      </BaseMenu.Portal>
    </BaseMenu.Root>
  );
}

export const MenuTrigger = BaseMenu.Trigger;
export const MenuItem = BaseMenu.Item;
/** A menu item that is a link, such as a download. The menu closes on click. */
export function MenuLinkItem({ closeOnClick = true, ...props }: ComponentProps<typeof BaseMenu.LinkItem>) {
  return <BaseMenu.LinkItem closeOnClick={closeOnClick} {...props} />;
}
/** A menu item that turns a setting on or off; pair it with MenuCheckboxIndicator. */
export const MenuCheckboxItem = BaseMenu.CheckboxItem;
export const MenuCheckboxIndicator = BaseMenu.CheckboxItemIndicator;
export const MenuSeparator = BaseMenu.Separator;
/** One choice of several, such as a layout; pair each item with MenuRadioIndicator. */
export const MenuRadioGroup = BaseMenu.RadioGroup;
export const MenuRadioItem = BaseMenu.RadioItem;
export const MenuRadioIndicator = BaseMenu.RadioItemIndicator;
