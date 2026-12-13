import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import { X } from 'lucide-react';
import type { ReactNode } from 'react';
import { useOverlayFinalFocus, type OverlayFinalFocus } from './overlay-focus';

interface DialogProps {
  title: string;
  testID: string;
  close: () => void;
  variant?: 'account';
  initialFocus?: React.RefObject<HTMLElement | null>;
  finalFocus?: OverlayFinalFocus;
  children: ReactNode;
}

export function Dialog({ title, testID, close, variant, initialFocus, finalFocus, children }: DialogProps) {
  const { popupRef, finalFocus: resolvedFinalFocus } = useOverlayFinalFocus(finalFocus);
  return (
    <BaseDialog.Root open onOpenChange={(open) => { if (!open) close(); }}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className="dialog-backdrop" />
        <BaseDialog.Popup ref={popupRef} className="dialog" data-variant={variant} data-testid={testID} initialFocus={initialFocus} finalFocus={resolvedFinalFocus}>
          <div className="dialog-heading">
            <BaseDialog.Title>{title}</BaseDialog.Title>
            <BaseDialog.Close className="icon-button" aria-label="Close dialog"><X aria-hidden="true" size={17} /></BaseDialog.Close>
          </div>
          {variant === 'account' ? <div className="account-dialog-content">{children}</div> : children}
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}
