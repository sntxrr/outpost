/*
 * ConfirmDialog: asks before an action goes ahead.
 *
 *   {confirming && (
 *     <ConfirmDialog title="Delete this folder?" confirmLabel="Delete folder" destructive
 *       message="Its 12 files move to Trash."
 *       onConfirm={() => remove.mutate()} pending={remove.isPending} error={remove.error?.message}
 *       close={() => setConfirming(false)} />
 *   )}
 *
 * For actions that cannot be undone, `typeToConfirm` adds a field: the
 * confirm button stays disabled until the person types that exact text (for
 * example the account's name). `destructive` makes the confirm button red,
 * and focus starts on Cancel (or the field) instead of the confirm button.
 *
 * `onConfirm` may return a promise; the dialog stays open while it runs and
 * closes when it resolves. Keep it open yourself instead by passing
 * `pending` and `error` from a mutation and closing in its onSuccess.
 * Mount it while it is open, as with Dialog.
 */
import { AlertDialog } from '@base-ui/react/alert-dialog';
import { useId, useRef, useState, type ReactNode } from 'react';
import './dialog.css';
import { useOverlayFinalFocus, type OverlayFinalFocus } from './overlay-focus';
import './confirm-dialog.css';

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
  /** Where focus returns when the confirmation closes. */
  finalFocus?: OverlayFinalFocus;
}

export function ConfirmDialog({
  title, message, confirmLabel, cancelLabel = 'Cancel', destructive = false, typeToConfirm,
  onConfirm, close, pending = false, error, testID = 'confirm-dialog', finalFocus,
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
    <AlertDialog.Root open onOpenChange={(open) => { if (!open && !busy) close(); }}>
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="dialog-backdrop" />
        <AlertDialog.Popup ref={popupRef} className="dialog confirm-dialog" data-testid={testID}
          initialFocus={typeToConfirm !== undefined ? field : destructive ? cancel : undefined}
          finalFocus={resolvedFinalFocus}>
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
