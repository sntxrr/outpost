import { useCallback, useRef, useState, type PointerEvent, type RefObject } from 'react';
import { useOverlayDirtyGuard, useSheetSwipeDismiss } from '../components/ui/overlay-dirty-guard';
import { PHONE_OVERLAY_CLASSES, useOverlayHistory } from '../lib/overlay-history';
import { useIsPhone } from '../lib/phone';
import '../components/ui/dialog.css';

function isOutsideDialogBox(dialog: HTMLDialogElement, clientX: number, clientY: number): boolean {
  const rect = dialog.getBoundingClientRect();
  return clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom;
}

/**
 * Shared phone bottom-sheet controller for Settings native `<dialog>` modals:
 * applies the shared `.phone-overlay-sheet` presentation, router-safe Back
 * history, downward swipe-to-dismiss, dirty-guard protection, and dimmed
 * backdrop tap dismissal on phone viewports while leaving desktop unchanged.
 */
export function useSettingsNativeSheet({
  open,
  dialogRef,
  busy = false,
  dirty,
  onDismiss,
}: {
  open: boolean;
  dialogRef: RefObject<HTMLDialogElement | null>;
  busy?: boolean;
  dirty?: boolean;
  onDismiss: () => void;
}) {
  const isPhone = useIsPhone();
  const [dialogEl, setDialogEl] = useState<HTMLDialogElement | null>(null);
  const backdropDownRef = useRef(false);

  const setRef = useCallback(
    (node: HTMLDialogElement | null) => {
      dialogRef.current = node;
      setDialogEl(node);
    },
    [dialogRef],
  );

  const effectiveDirty = useOverlayDirtyGuard({
    open: open && isPhone,
    dirty: busy ? true : dirty,
    popupEl: dialogEl,
  });

  useOverlayHistory({
    open,
    onClose: () => {
      if (busy) return false;
      onDismiss();
    },
    nativeDialog: true,
  });

  useSheetSwipeDismiss({
    enabled: open && isPhone,
    dirty: effectiveDirty,
    popupEl: dialogEl,
    onDismiss: () => {
      if (!busy) onDismiss();
    },
  });

  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLDialogElement>) => {
      if (!isPhone || !open || busy || effectiveDirty) {
        backdropDownRef.current = false;
        return;
      }
      backdropDownRef.current =
        event.target === event.currentTarget &&
        isOutsideDialogBox(event.currentTarget, event.clientX, event.clientY);
    },
    [isPhone, open, busy, effectiveDirty],
  );

  const onPointerUp = useCallback(
    (event: PointerEvent<HTMLDialogElement>) => {
      const startedOnBackdrop = backdropDownRef.current;
      backdropDownRef.current = false;
      if (!startedOnBackdrop || !isPhone || !open || busy || effectiveDirty) return;
      if (
        event.target === event.currentTarget &&
        isOutsideDialogBox(event.currentTarget, event.clientX, event.clientY)
      ) {
        onDismiss();
      }
    },
    [isPhone, open, busy, effectiveDirty, onDismiss],
  );

  return {
    isPhone,
    sheetClass: isPhone ? PHONE_OVERLAY_CLASSES.sheet : '',
    handleClass: PHONE_OVERLAY_CLASSES.handle,
    ref: setRef,
    onPointerDown,
    onPointerUp,
  };
}
