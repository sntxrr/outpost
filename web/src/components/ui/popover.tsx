/*
 * Popover: a small panel anchored to a button or to a rectangle on screen.
 * It flips to the other side when there is no room, closes on Escape or a
 * click outside, and gives focus back to whatever opened it.
 *
 * Anchored to a trigger (uncontrolled):
 *
 *   <Popover label="Snooze until" trigger={<button type="button">Snooze</button>}>
 *     ...content...
 *   </Popover>
 *
 * Anchored to a rectangle, such as a calendar slot (controlled):
 *
 *   <Popover label="New event" open={!!slot} onOpenChange={(open) => !open && setSlot(null)}
 *     anchor={slot?.rect} side="right">...</Popover>
 *
 * `anchor` takes a DOMRect, an element, or a function returning either.
 * `onOpenChange` also gets why it changed ('escape-key', 'outside-press',
 * 'focus-out', ...), so a draft can be kept on a click away but not on Escape.
 * `label` names the panel for screen readers; `title` also shows it as a
 * heading. `close` is passed to a function child, for buttons inside:
 * `{(close) => <button onClick={close}>Done</button>}`. `testID` sets
 * `data-testid` on the panel. When opened inside a native modal `<dialog>`
 * or Base UI `.dialog` overlay, it portals into that dialog and promotes to
 * the top layer so pointer events and focus work outside modal inert subtrees
 * and dialog outside-press traps. On phone it keeps the same anchoring; use
 * Sheet for anything larger than a short form.
 */
import { Popover as BasePopover } from '@base-ui/react/popover';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactElement, type ReactNode, type RefObject } from 'react';
import './popover.css';

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

type Anchor = DOMRect | Element | (() => DOMRect | Element | null | undefined);

interface PopoverProps {
  label: string;
  title?: string;
  /** The button that opens it. Omit when anchoring to `anchor`. */
  trigger?: ReactElement;
  anchor?: Anchor | null;
  open?: boolean;
  onOpenChange?: (open: boolean, reason?: string, event?: Event) => void;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  /** Keeps the popover inside the viewport even when its anchor scrolls near or past an edge. */
  sticky?: boolean;
  /** Overrides Base UI's collision avoidance strategy (e.g. `{ side: 'flip', align: 'shift' }`). */
  collisionAvoidance?: ComponentProps<typeof BasePopover.Positioner>['collisionAvoidance'];
  /** Where focus goes when it opens. Defaults to the first focusable element. */
  initialFocus?: RefObject<HTMLElement | null>;
  /** Where focus returns when it closes. Defaults to the trigger, or what had focus before. */
  finalFocus?: RefObject<HTMLElement | null> | ((closeType: string) => void | boolean | HTMLElement | null);
  testID?: string;
  className?: string;
  /** Additional semantic data attributes spread onto the popup element. */
  popupProps?: Readonly<Record<`data-${string}`, string | undefined>>;
  children: ReactNode | ((close: () => void) => ReactNode);
}

function virtualAnchor(anchor: Anchor | null | undefined) {
  if (!anchor) return undefined;
  const resolve = () => {
    const value = typeof anchor === 'function' ? anchor() : anchor;
    return value instanceof Element ? value.getBoundingClientRect() : value ?? new DOMRect();
  };
  return { getBoundingClientRect: resolve };
}

export function Popover({
  label, title, trigger, anchor, open, onOpenChange, side = 'bottom', align = 'start',
  sticky, collisionAvoidance,
  initialFocus, finalFocus, testID, className, popupProps, children,
}: PopoverProps) {
  const [uncontrolled, setUncontrolled] = useState(false);
  const isOpen = open ?? uncontrolled;
  // Opened from a rectangle, there is no trigger to return focus to, so focus
  // goes back to whatever had it when the popover opened. It is read during
  // render, before the popup takes focus.
  const opener = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  if (isOpen && !wasOpen.current && !trigger) {
    opener.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
  }
  wasOpen.current = isOpen;
  const setOpen = (next: boolean, details?: { reason?: string; event?: Event }) => {
    if (open === undefined) setUncontrolled(next);
    onOpenChange?.(next, details?.reason, details?.event);
  };
  const triggerRef = useRef<HTMLElement | null>(null);
  const [portalEl, setPortalEl] = useState<HTMLDivElement | null>(null);
  const [inTopLayer, setInTopLayer] = useState(false);
  const [dialogContainer, setDialogContainer] = useState<HTMLElement | null>(null);

  const resolveAnchorElement = () =>
    triggerRef.current ??
    (anchor instanceof Element
      ? anchor
      : typeof anchor === 'function'
        ? (() => {
            const target = anchor();
            return target instanceof Element ? target : null;
          })()
        : null) ??
    opener.current;

  const findEnclosingDialog = (el: Element | null = resolveAnchorElement()): HTMLElement | null => {
    const dialog = el?.closest('dialog:modal, .dialog');
    return dialog instanceof HTMLElement ? dialog : null;
  };

  // Locate any enclosing native modal <dialog> or Base UI .dialog during render
  // when opening so the very first portal mount lands inside the dialog (avoiding
  // a redundant mount into document.body where modal inertness blocks initialFocus
  // or triggers dialog outside-press traps).
  const currentDialogContainer = (() => {
    if (!isOpen || typeof document === 'undefined') return dialogContainer;
    return findEnclosingDialog() ?? dialogContainer;
  })();

  // Keep dialogContainer synced across anchor/open transitions (e.g. controlled open on first mount).
  useIsomorphicLayoutEffect(() => {
    setDialogContainer(findEnclosingDialog());
  }, [anchor, isOpen]);

  useIsomorphicLayoutEffect(() => {
    if (!portalEl || typeof portalEl.showPopover !== 'function') {
      setInTopLayer(false);
      return;
    }
    const resolvedAnchor = resolveAnchorElement();
    const enclosingDialog = findEnclosingDialog(resolvedAnchor);
    if (enclosingDialog && !enclosingDialog.contains(portalEl)) {
      // Wait for the portal to re-mount inside the dialog before promoting to top layer.
      setInTopLayer(false);
      return;
    }
    // Promote ONLY when this Popover's own trigger/anchor sits inside an open
    // top-layer surface (such as the docked Compose <dialog popover="manual">),
    // a native modal <dialog>, or a .dialog overlay (z-index: 30), so ordinary
    // Popovers elsewhere in the app stay in the normal stacking context and never
    // cover their own nested Menus or Tooltips.
    if (!enclosingDialog && !resolvedAnchor?.closest(':popover-open')) {
      setInTopLayer(false);
      return;
    }
    portalEl.setAttribute('popover', 'manual');
    try {
      if (!portalEl.matches(':popover-open')) portalEl.showPopover();
    } catch {
      portalEl.removeAttribute('popover');
      setInTopLayer(false);
      return;
    }
    setInTopLayer(true);
    return () => {
      try {
        if (portalEl.matches(':popover-open')) portalEl.hidePopover();
      } catch {
        // Ignore if already disconnected.
      }
      portalEl.removeAttribute('popover');
      setInTopLayer(false);
    };
  }, [anchor, currentDialogContainer, isOpen, portalEl]);

  const positioned = useMemo(() => virtualAnchor(anchor), [anchor]);
  const close = () => setOpen(false, { reason: 'close-press' });
  return (
    <BasePopover.Root open={isOpen} onOpenChange={setOpen}>
      {trigger && <BasePopover.Trigger ref={(node: HTMLElement | null) => { triggerRef.current = node; }} render={trigger} />}
      <BasePopover.Portal ref={setPortalEl} container={currentDialogContainer ?? undefined}>
        <BasePopover.Positioner className="popover-positioner" side={side} align={align} sideOffset={6}
          sticky={sticky} collisionAvoidance={collisionAvoidance}
          positionMethod={inTopLayer ? 'fixed' : undefined} anchor={positioned} collisionPadding={8}>
          <BasePopover.Popup className={'popover' + (className ? ' ' + className : '')} aria-label={title ? undefined : label}
            data-testid={testID} {...popupProps} initialFocus={initialFocus}
            finalFocus={finalFocus ?? (trigger ? undefined : opener)}>
            {title && <BasePopover.Title className="popover-title">{title}</BasePopover.Title>}
            {typeof children === 'function' ? children(close) : children}
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}
