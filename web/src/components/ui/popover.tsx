import { Popover as BasePopover } from '@base-ui/react/popover';
import { X } from 'lucide-react';
import { useCallback, useMemo, useRef, useState, type ComponentProps, type ReactElement, type ReactNode, type RefObject } from 'react';
import './dialog.css';
import { shouldBlockOverlayDismiss } from './overlay-dirty-guard';
import { stripFloatingPositionerProps, usePhoneOverlay } from './overlay-top-layer';
import './popover.css';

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
  /** Explicit dirty-guard override for phone sheets. Omit to listen for `input`/`change` inside the sheet. */
  dirty?: boolean;
  /** Push/pop a router-safe phone Back history entry while open (default `true`). */
  history?: boolean;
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
  label,
  title,
  trigger,
  anchor,
  open,
  onOpenChange,
  side = 'bottom',
  align = 'start',
  sticky,
  collisionAvoidance,
  initialFocus,
  finalFocus,
  testID,
  className,
  popupProps,
  dirty,
  history = true,
  children,
}: PopoverProps) {
  const [uncontrolled, setUncontrolled] = useState(false);
  const isOpen = open ?? uncontrolled;
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;

  const opener = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  if (isOpen && !wasOpen.current && !trigger && typeof document !== 'undefined') {
    opener.current =
      document.activeElement instanceof HTMLElement && document.activeElement !== document.body
        ? document.activeElement
        : null;
  }
  wasOpen.current = isOpen;

  const setOpen = useCallback(
    (next: boolean, details?: { reason?: string; event?: Event }) => {
      if (open === undefined) setUncontrolled(next);
      onOpenChange?.(next, details?.reason, details?.event);
    },
    [open, onOpenChange],
  );

  const triggerRef = useRef<HTMLElement | null>(null);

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

  const { isPhone, setPopupEl, portalRef, portalContainer, inTopLayer, effectiveDirty, onPopupKeyDown } = usePhoneOverlay({
    open: isOpen,
    onBack: () => { if (isOpenRef.current) setOpen(false, { reason: 'back' }); },
    onSwipeDismiss: () => { if (isOpenRef.current) setOpen(false, { reason: 'swipe-down' }); },
    dirty,
    history,
    resolveAnchor: resolveAnchorElement,
    anchorKey: anchor,
  });

  const positioned = useMemo(() => virtualAnchor(anchor), [anchor]);
  const close = useCallback(() => setOpen(false, { reason: 'close-press' }), [setOpen]);
  const content = typeof children === 'function' ? children(close) : children;

  return (
    <BasePopover.Root
      open={isOpen}
      modal={isPhone}
      onOpenChange={(next, details) => {
        if (!next && shouldBlockOverlayDismiss({ dirty: effectiveDirty, reason: details?.reason, isPhoneSheet: isPhone })) {
          details?.cancel();
          return;
        }
        setOpen(next, details);
      }}
    >
      {trigger && (
        <BasePopover.Trigger
          ref={(node: HTMLElement | null) => { triggerRef.current = node; }}
          render={trigger}
        />
      )}
      <BasePopover.Portal ref={portalRef} container={portalContainer}>
        {isPhone && isOpen && <div className="dialog-backdrop" role="presentation" aria-hidden="true" />}
        <BasePopover.Positioner
          className={isPhone ? 'popover-sheet-positioner' : 'popover-positioner'}
          side={side}
          align={align}
          sideOffset={6}
          sticky={sticky}
          collisionAvoidance={collisionAvoidance}
          disableAnchorTracking={isPhone}
          positionMethod={isPhone ? undefined : (inTopLayer ? 'fixed' : undefined)}
          anchor={isPhone ? undefined : positioned}
          collisionPadding={8}
          render={isPhone ? (p) => <div {...stripFloatingPositionerProps(p, isOpen)} /> : undefined}
        >
          <BasePopover.Popup
            ref={setPopupEl}
            className={(isPhone ? 'dialog popover phone-overlay-sheet' : 'popover') + (className ? ' ' + className : '')}
            data-phone-form={isPhone ? 'sheet' : undefined}
            aria-label={title ? undefined : label}
            data-testid={testID}
            {...popupProps}
            initialFocus={initialFocus}
            finalFocus={finalFocus ?? (trigger ? undefined : opener)}
            onKeyDown={onPopupKeyDown}
          >
            {isPhone ? (
              <>
                <div className="phone-sheet-handle" aria-hidden="true" data-testid={testID ? `${testID}-handle` : undefined} />
                {title && (
                  <div className="dialog-heading popover-sheet-header">
                    <BasePopover.Title className="popover-title">{title}</BasePopover.Title>
                    <button type="button" className="icon-button" aria-label={`Close ${title}`} onClick={close}>
                      <X aria-hidden="true" size={17} />
                    </button>
                  </div>
                )}
                <div className="popover-sheet-body">{content}</div>
              </>
            ) : (
              <>
                {title && <BasePopover.Title className="popover-title">{title}</BasePopover.Title>}
                {content}
              </>
            )}
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}
