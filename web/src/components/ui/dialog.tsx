import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import { ArrowLeft, X } from 'lucide-react';
import { useCallback, useState, type ReactNode, type RefObject } from 'react';
import { useOverlayHistory } from '../../lib/overlay-history';
import { useIsPhone } from '../../lib/phone';
import { shouldBlockOverlayDismiss, useOverlayDirtyGuard, useSheetSwipeDismiss } from './overlay-dirty-guard';
import { useOverlayFinalFocus, type OverlayFinalFocus } from './overlay-focus';
import { useModalOverlayTopLayer } from './overlay-top-layer';
import './dialog.css';

export type PhoneOverlayForm = 'sheet' | 'page';

interface DialogProps {
  title: string;
  testID: string;
  close: (reason?: string) => boolean | void;
  variant?: 'account';
  /** Phone layout form: bottom sheet (default) or full-screen page. */
  phoneForm?: PhoneOverlayForm;
  /** Primary action shown in the phone `page` top bar (trailing slot). */
  primaryAction?: ReactNode;
  /** Leading action in the header (overrides the phone `page` back arrow when provided). */
  leading?: ReactNode;
  /** Trailing action in the header (overrides the close button / primaryAction when provided). */
  trailing?: ReactNode;
  /** Explicit dirty-guard override for phone sheets. Omit to listen for `input`/`change` inside the sheet. */
  dirty?: boolean;
  /** Push/pop a router-safe phone Back history entry while open (default `true`). */
  history?: boolean;
  initialFocus?: RefObject<HTMLElement | null>;
  finalFocus?: OverlayFinalFocus;
  children: ReactNode;
}

export function Dialog({
  title,
  testID,
  close,
  variant,
  phoneForm = 'sheet',
  primaryAction,
  leading,
  trailing,
  dirty,
  history = true,
  initialFocus,
  finalFocus,
  children,
}: DialogProps) {
  const isPhone = useIsPhone();
  const isPhoneSheet = isPhone && phoneForm === 'sheet';
  const isPhonePage = isPhone && phoneForm === 'page';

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

  const defaultCloseButton = (
    <BaseDialog.Close className="icon-button" aria-label="Close dialog">
      <X aria-hidden="true" size={17} />
    </BaseDialog.Close>
  );

  const headerLeading = isPhonePage
    ? (leading ?? (
      <BaseDialog.Close className="icon-button phone-page-back" aria-label="Back">
        <ArrowLeft aria-hidden="true" size={18} />
      </BaseDialog.Close>
    ))
    : leading;

  const headerTrailing = isPhonePage
    ? (trailing ?? primaryAction ?? null)
    : (trailing ?? defaultCloseButton);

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
        <BaseDialog.Backdrop className="dialog-backdrop" />
        <BaseDialog.Popup
          ref={setCombinedPopupRef}
          className="dialog"
          data-variant={variant}
          data-phone-form={phoneForm}
          data-testid={testID}
          initialFocus={initialFocus}
          finalFocus={resolvedFinalFocus}
          onKeyDown={(event) => {
            if ((inModalDialog || isPhone) && event.key === 'Escape') {
              event.preventDefault();
            }
          }}
        >
          {phoneForm === 'sheet' && (
            <div className="phone-sheet-handle" aria-hidden="true" data-testid={`${testID}-handle`} />
          )}
          <div className="dialog-heading">
            {headerLeading}
            <BaseDialog.Title>{title}</BaseDialog.Title>
            {headerTrailing}
          </div>
          {variant === 'account' ? <div className="account-dialog-content">{children}</div> : children}
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}
