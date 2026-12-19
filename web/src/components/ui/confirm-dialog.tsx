import { AlertDialog } from '@base-ui/react/alert-dialog';
import { useCallback, useId, useRef, useState, type ReactNode } from 'react';
import './confirm-dialog.css';
import './dialog.css';
import { shouldBlockOverlayDismiss, type OverlayCloseReason } from './overlay-dirty-guard';
import { useOverlayFinalFocus, type OverlayFinalFocus } from './overlay-focus';
import { usePhoneOverlay } from './overlay-top-layer';

/**
 * Resolves the explicit dirty-guard override for ConfirmDialog:
 * - While `busy`, always `true` (blocks stray swipe/outside-tap).
 * - When `typeToConfirm` is enabled, `true` iff the user has typed into the field.
 * - Otherwise `undefined`, allowing default `input`/`change` detection if custom content has inputs.
 */
export function resolveConfirmDirtyState(options: {
  busy: boolean;
  typeToConfirm?: string;
  typed: string;
}): boolean | undefined {
  if (options.busy) return true;
  if (options.typeToConfirm !== undefined) return options.typed.length > 0;
  return undefined;
}

/**
 * Returns whether ConfirmDialog may dismiss for a given reason.
 * Never dismisses while `busy`, and blocks stray outside-press / swipe-down
 * on a dirty phone sheet while allowing explicit Cancel, Escape, and Back.
 */
export function canDismissConfirmDialog(options: {
  busy: boolean;
  dirty: boolean;
  reason: OverlayCloseReason;
  isPhone: boolean;
}): boolean {
  if (options.busy) return false;
  if (shouldBlockOverlayDismiss({ dirty: options.dirty, reason: options.reason, isPhoneSheet: options.isPhone })) {
    return false;
  }
  return true;
}

interface ConfirmDialogProps {
  title: string;
  message?: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  destructive?: boolean;
  /** Text the person must type before the confirm button works. */
  typeToConfirm?: string;
  onConfirm: () => void | Promise<unknown>;
  close: () => void;
  pending?: boolean;
  error?: string;
  testID?: string;
  /** Push/pop a router-safe phone Back history entry while open (default `true`). */
  history?: boolean;
  /** Where focus returns when the confirmation closes. */
  finalFocus?: OverlayFinalFocus;
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  cancelLabel = 'Cancel',
  destructive = false,
  typeToConfirm,
  onConfirm,
  close,
  pending = false,
  error,
  testID = 'confirm-dialog',
  history = true,
  finalFocus,
}: ConfirmDialogProps) {
  const { popupRef, finalFocus: resolvedFinalFocus } = useOverlayFinalFocus(finalFocus);
  const [typed, setTyped] = useState('');
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState<string>();
  const cancel = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const fieldID = useId();
  const busy = pending || running;
  const matches = typeToConfirm === undefined || typed === typeToConfirm;

  const busyRef = useRef(busy);
  busyRef.current = busy;
  const dirtyRef = useRef(false);
  const closeRef = useRef(close);
  closeRef.current = close;

  const { isPhone, setPopupEl, portalRef, portalContainer, effectiveDirty, onPopupKeyDown } = usePhoneOverlay({
    open: true,
    dirty: resolveConfirmDirtyState({ busy, typeToConfirm, typed }),
    history,
    modalOnly: true,
    onBack: () => {
      if (!canDismissConfirmDialog({ busy: busyRef.current, dirty: dirtyRef.current, reason: 'back', isPhone: true })) {
        return false;
      }
      closeRef.current();
    },
    onSwipeDismiss: () => {
      if (canDismissConfirmDialog({ busy: busyRef.current, dirty: dirtyRef.current, reason: 'swipe-down', isPhone: true })) {
        closeRef.current();
      }
    },
  });
  dirtyRef.current = effectiveDirty;

  const setCombinedPopupRef = useCallback(
    (node: HTMLDivElement | null) => {
      popupRef.current = node;
      setPopupEl(node);
    },
    [popupRef, setPopupEl],
  );

  async function confirm() {
    if (!matches || busy) return;
    setFailure(undefined);
    const result = onConfirm();
    if (!(result instanceof Promise)) return;
    setRunning(true);
    try {
      await result;
      close();
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : 'Something went wrong. Try again.');
    } finally {
      setRunning(false);
    }
  }

  const shownError = error ?? failure;
  return (
    <AlertDialog.Root
      open
      onOpenChange={(open, details) => {
        if (!open && canDismissConfirmDialog({ busy, dirty: effectiveDirty, reason: details?.reason, isPhone })) {
          close();
        }
      }}
    >
      <AlertDialog.Portal ref={portalRef} container={portalContainer}>
        <AlertDialog.Backdrop
          className="dialog-backdrop"
          onClick={
            isPhone
              ? (event) => {
                  if (
                    event.target === event.currentTarget &&
                    canDismissConfirmDialog({ busy, dirty: effectiveDirty, reason: 'outside-press', isPhone: true })
                  ) {
                    close();
                  }
                }
              : undefined
          }
        />
        <AlertDialog.Popup
          ref={setCombinedPopupRef}
          className="dialog confirm-dialog"
          data-phone-form="sheet"
          data-testid={testID}
          initialFocus={typeToConfirm !== undefined ? field : destructive ? cancel : undefined}
          finalFocus={resolvedFinalFocus}
          onKeyDown={onPopupKeyDown}
        >
          <div className="phone-sheet-handle" aria-hidden="true" data-testid={`${testID}-handle`} />
          <form className="confirm-dialog-body" onSubmit={(event) => { event.preventDefault(); void confirm(); }}>
            <AlertDialog.Title className="confirm-dialog-title">{title}</AlertDialog.Title>
            {message && <AlertDialog.Description className="confirm-dialog-message" render={<div />}>{message}</AlertDialog.Description>}
            {typeToConfirm !== undefined && (
              <div className="account-field">
                <label htmlFor={fieldID}>Type <strong>{typeToConfirm}</strong> to confirm</label>
                <input ref={field} id={fieldID} value={typed} autoComplete="off" spellCheck={false}
                  onChange={(event) => setTyped(event.target.value)} />
              </div>
            )}
            {shownError && <p className="inline-error" role="alert">{shownError}</p>}
            <div className="confirm-dialog-actions">
              <AlertDialog.Close ref={cancel} className="secondary-button" disabled={busy}>{cancelLabel}</AlertDialog.Close>
              <button type="submit" className="primary-button" data-tone={destructive ? 'danger' : undefined}
                disabled={!matches || busy} aria-busy={busy || undefined}>
                {confirmLabel}
              </button>
            </div>
          </form>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
