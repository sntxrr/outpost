/*
 * Sheet: a panel for a longer task than a dialog holds (an editor, a details
 * view, a filter form). On desktop it slides in from the end edge at full
 * height; on phone it rises from the bottom, or fills the screen with
 * `size="full"`. It is a modal dialog: focus stays inside, Escape and the
 * close button call `close`, and focus returns to what opened it.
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
 * Cancel and Save; `trailing` takes the close button's place. With only
 * `trailing`, the title sits at the start.
 *
 * `close` gets why it closed ('escape-key', 'outside-press', 'close-press'),
 * so a draft can be kept on a tap outside but not on Escape.
 */
import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import { X } from 'lucide-react';
import type { ReactNode, RefObject } from 'react';
import { useOverlayFinalFocus, type OverlayFinalFocus } from './overlay-focus';
import './sheet.css';

interface SheetProps {
  title: string;
  testID: string;
  close: (reason?: string) => void;
  children: ReactNode;
  footer?: ReactNode;
  /** Phone layout: rise from the bottom (default) or fill the screen. */
  size?: 'auto' | 'full';
  width?: 'narrow' | 'medium' | 'wide';
  initialFocus?: RefObject<HTMLElement | null>;
  /** Where focus returns. A function returning false leaves focus to the caller. */
  finalFocus?: OverlayFinalFocus;
  leading?: ReactNode;
  trailing?: ReactNode;
}

export function Sheet({ title, testID, close, children, footer, size = 'auto', width = 'medium', initialFocus, finalFocus, leading, trailing }: SheetProps) {
  const { popupRef, finalFocus: resolvedFinalFocus } = useOverlayFinalFocus(finalFocus);
  return (
    <BaseDialog.Root open onOpenChange={(open, details) => { if (!open) close(details?.reason); }}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className="dialog-backdrop sheet-backdrop" />
        {/* .dialog keeps app shortcuts paused while the sheet is open. */}
        <BaseDialog.Popup ref={popupRef} className="dialog sheet" data-size={size} data-width={width} data-testid={testID}
          initialFocus={initialFocus} finalFocus={resolvedFinalFocus}>
          <div className="dialog-heading" data-actions={leading || trailing ? '' : undefined}>
            {leading}
            <BaseDialog.Title>{title}</BaseDialog.Title>
            {trailing ?? <BaseDialog.Close className="icon-button" aria-label="Close"><X aria-hidden="true" size={17} /></BaseDialog.Close>}
          </div>
          <div className="sheet-body">{children}</div>
          {footer && <div className="sheet-footer">{footer}</div>}
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}
