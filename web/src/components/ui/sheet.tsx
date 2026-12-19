/*
 * Sheet: a panel for a longer task than a dialog holds (an editor, a details
 * view, a filter form). On desktop it slides in from the end edge at full
 * height; on phone it rises from the bottom (`phoneForm="sheet"`), or fills
 * the screen as a full-screen page (`phoneForm="page"` / `size="full"`). It is
 * a modal dialog: focus stays inside, Escape, phone Back, and the close button
 * call `close`, and focus returns to what opened it.
 *
 *   {editing && (
 *     <Sheet title="Edit contact" testID="contact-sheet" close={() => setEditing(false)}
 *       footer={<button className="primary-button" form="contact-form">Save</button>}>
 *       <form id="contact-form">...</form>
 *     </Sheet>
 *   )}
 *
 * Mount it while it is open, as with Dialog. The body scrolls; `footer` stays
 * pinned at the bottom. `width` sets the desktop width ('narrow' 24rem,
 * 'medium' 32rem by default, 'wide' 44rem).
 *
 * `leading` and `trailing` put actions in the header, as a phone form's
 * Cancel and Save; `trailing` takes the close button's place. On phone `page`
 * form, a back arrow is provided automatically when `leading` is omitted, and
 * `primaryAction` fills the trailing slot when `trailing` is omitted.
 *
 * `close` gets why it closed ('escape-key', 'outside-press', 'close-press',
 * 'swipe-down', 'back'), so a draft can be kept on a tap outside but not on
 * Escape. On phone `sheet` form, a built-in dirty guard blocks stray outside
 * taps and downward swipes once typing occurs (overridable via `dirty`).
 */
import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import { ArrowLeft, X } from 'lucide-react';
import { useCallback, useState, type ReactNode, type RefObject } from 'react';
import { useOverlayHistory } from '../../lib/overlay-history';
import { useIsPhone } from '../../lib/phone';
import type { PhoneOverlayForm } from './dialog';
import './dialog.css';
import { shouldBlockOverlayDismiss, useOverlayDirtyGuard, useSheetSwipeDismiss } from './overlay-dirty-guard';
import { useOverlayFinalFocus, type OverlayFinalFocus } from './overlay-focus';
import { useModalOverlayTopLayer } from './overlay-top-layer';
import './sheet.css';

interface SheetProps {
  title: string;
  testID: string;
  close: (reason?: string) => boolean | void;
  children: ReactNode;
  footer?: ReactNode;
  /** Phone layout: rise from the bottom (default) or fill the screen. */
  size?: 'auto' | 'full';
  /** Phone layout form: bottom sheet ('sheet') or full-screen page ('page'). Defaults to 'page' when `size="full"`. */
  phoneForm?: PhoneOverlayForm;
  /** Primary action shown in the phone `page` top bar when `trailing` is omitted. */
  primaryAction?: ReactNode;
  /** Explicit dirty-guard override for phone sheets. Omit to listen for `input`/`change` inside the sheet. */
  dirty?: boolean;
  /** Push/pop a router-safe phone Back history entry while open (default `true`). */
  history?: boolean;
  width?: 'narrow' | 'medium' | 'wide';
  initialFocus?: RefObject<HTMLElement | null>;
  /** Where focus returns. A function returning false leaves focus to the caller. */
  finalFocus?: OverlayFinalFocus;
  leading?: ReactNode;
  trailing?: ReactNode;
}

export function Sheet({
  title,
  testID,
  close,
  children,
  footer,
  size = 'auto',
  phoneForm,
  primaryAction,
  dirty,
  history = true,
  width = 'medium',
  initialFocus,
  finalFocus,
  leading,
  trailing,
}: SheetProps) {
  const resolvedPhoneForm: PhoneOverlayForm = phoneForm ?? (size === 'full' ? 'page' : 'sheet');
  const isPhone = useIsPhone();
  const isPhoneSheet = isPhone && resolvedPhoneForm === 'sheet';
  const isPhonePage = isPhone && resolvedPhoneForm === 'page';

  const { popupRef, finalFocus: resolvedFinalFocus } = useOverlayFinalFocus(finalFocus);
  const [popupEl, setPopupEl] = useState<HTMLDivElement | null>(null);
  const setCombinedPopupRef = useCallback(
    (node: HTMLDivElement | null) => {
      popupRef.current = node;
      setPopupEl(node);
    },
    [popupRef],
  );

  const { portalRef, portalContainer, inModalDialog } = useModalOverlayTopLayer();
  const effectiveDirty = useOverlayDirtyGuard({ open: true, dirty, popupEl });

  useOverlayHistory({
    open: true,
    onClose: () => close('back'),
    enabled: history,
    inModalDialog,
  });

  useSheetSwipeDismiss({
    enabled: isPhoneSheet,
    dirty: effectiveDirty,
    popupEl,
    onDismiss: () => close('swipe-down'),
  });

  const headerLeading = isPhonePage
    ? (leading ?? (
      <BaseDialog.Close className="icon-button phone-page-back" aria-label="Back">
        <ArrowLeft aria-hidden="true" size={18} />
      </BaseDialog.Close>
    ))
    : leading;

  const headerTrailing = isPhonePage
    ? (trailing ?? primaryAction ?? null)
    : (trailing ?? (
      <BaseDialog.Close className="icon-button" aria-label="Close">
        <X aria-hidden="true" size={17} />
      </BaseDialog.Close>
    ));

  const hasActions = Boolean(headerLeading || trailing || (isPhonePage && primaryAction));

  return (
    <BaseDialog.Root
      open
      disablePointerDismissal={isPhonePage || (isPhoneSheet && effectiveDirty)}
      onOpenChange={(open, details) => {
        if (!open) {
          if (shouldBlockOverlayDismiss({ dirty: effectiveDirty, reason: details?.reason, isPhoneSheet })) {
            details?.cancel();
            return;
          }
          close(details?.reason);
        }
      }}
    >
      <BaseDialog.Portal ref={portalRef} container={portalContainer}>
        <BaseDialog.Backdrop className="dialog-backdrop sheet-backdrop" />
        {/* .dialog keeps app shortcuts paused while the sheet is open. */}
        <BaseDialog.Popup
          ref={setCombinedPopupRef}
          className="dialog sheet"
          data-size={size}
          data-phone-form={resolvedPhoneForm}
          data-width={width}
          data-testid={testID}
          initialFocus={initialFocus}
          finalFocus={resolvedFinalFocus}
          onKeyDown={(event) => {
            if ((inModalDialog || isPhone) && event.key === 'Escape') {
              event.preventDefault();
            }
          }}
        >
          {resolvedPhoneForm === 'sheet' && (
            <div className="phone-sheet-handle" aria-hidden="true" data-testid={`${testID}-handle`} />
          )}
          <div className="dialog-heading" data-actions={hasActions ? '' : undefined}>
            {headerLeading}
            <BaseDialog.Title>{title}</BaseDialog.Title>
            {headerTrailing}
          </div>
          <div className="sheet-body">{children}</div>
          {footer && <div className="sheet-footer">{footer}</div>}
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}
