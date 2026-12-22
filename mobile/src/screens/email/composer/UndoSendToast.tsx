import { useEffect, useRef } from 'react';

import { closeToast, showToast } from '../../../surfaces';
import type { UndoSendToastState } from './types';

export const UNDO_SEND_TOAST_ID = 'mail-composer-undo-send';

export interface UndoSendToastProps {
  readonly toast: UndoSendToastState | null;
  readonly onUndo: () => void;
  readonly onDismiss: () => void;
}

/**
 * Bridge driving the global `ToastHost` (`showToast()` / `closeToast()`) for
 * Undo Send immediately after an online send when `mail_undo_send_seconds > 0`.
 * Updates the 1-second countdown in place via stable `id` without stacking or
 * rendering a separate floating toast overlay.
 */
export function UndoSendToast({ toast, onUndo, onDismiss }: UndoSendToastProps) {
  const onUndoRef = useRef(onUndo);
  const onDismissRef = useRef(onDismiss);
  const activeToastIdRef = useRef<string | null>(null);

  useEffect(() => {
    onUndoRef.current = onUndo;
  }, [onUndo]);

  useEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);

  const outboxId = toast?.outboxId ?? null;
  const secondsRemaining = toast?.secondsRemaining ?? null;
  const scheduledDeliverAt = toast?.scheduledDeliverAt ?? null;

  useEffect(() => {
    if (!outboxId || secondsRemaining === null) {
      if (activeToastIdRef.current) {
        const prevId = activeToastIdRef.current;
        activeToastIdRef.current = null;
        closeToast(prevId);
      }
      return;
    }

    const toastId = `${UNDO_SEND_TOAST_ID}:${outboxId}`;
    activeToastIdRef.current = toastId;
    const message = scheduledDeliverAt
      ? `Scheduled (${secondsRemaining}s)`
      : `Message sent · ${secondsRemaining}s`;

    showToast({
      id: toastId,
      message,
      duration: 0,
      action: {
        label: 'Undo',
        undo: true,
        run: () => onUndoRef.current(),
      },
      onClose: ({ acted }) => {
        if (activeToastIdRef.current === toastId) {
          activeToastIdRef.current = null;
        }
        if (!acted) {
          onDismissRef.current();
        }
      },
    });
  }, [outboxId, scheduledDeliverAt, secondsRemaining]);

  useEffect(() => {
    return () => {
      if (activeToastIdRef.current) {
        const prevId = activeToastIdRef.current;
        activeToastIdRef.current = null;
        closeToast(prevId);
      }
    };
  }, []);

  return null;
}
