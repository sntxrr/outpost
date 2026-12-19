import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type SyntheticEvent,
} from 'react';
import '../components/ui/dialog.css';
import {
  shouldBlockOverlayDismiss,
  useOverlayDirtyGuard,
  useSheetSwipeDismiss,
} from '../components/ui/overlay-dirty-guard';
import { PHONE_OVERLAY_CLASSES, useOverlayHistory } from '../lib/overlay-history';
import { useIsPhone } from '../lib/phone';

export { PHONE_OVERLAY_CLASSES };

export interface UsePhoneNativeDialogOptions {
  /** Whether the native `<dialog>` is currently open. */
  open: boolean;
  /** Called once when the dialog closes (Back, swipe-down, outside tap, Escape, or Close button). */
  onClose: () => void;
  /**
   * Explicit dirty-guard override for phone bottom sheets. Omit for automatic
   * `input`/`change` detection inside the dialog (which ignores search inputs
   * and `[data-dirty-ignore]`). Pass `false` for read-only pickers and menus.
   */
  dirty?: boolean;
  /** Prevent outside-tap, swipe-down, Escape, and Back while an irreversible mutation is in flight. */
  busy?: boolean;
  /** Push/pop a router-safe phone Back history entry while open (default `true`). */
  history?: boolean;
  /** Whether clicking the backdrop dismisses the dialog on tablet/desktop (default `true`). */
  desktopLightDismiss?: boolean;
}

function isOutsideRect(clientX: number, clientY: number, rect: DOMRect): boolean {
  return clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom;
}

/**
 * Shared phone bottom-sheet controller for Mail's native `<dialog>` overlays.
 * Wires `useOverlayHistory` (nativeDialog mode), `useOverlayDirtyGuard`,
 * `useSheetSwipeDismiss`, and bounding-rect backdrop light-dismiss while
 * leaving tablet/desktop modal `<dialog>` presentation untouched.
 */
export function usePhoneNativeDialog({
  open,
  onClose,
  dirty,
  busy = false,
  history = true,
  desktopLightDismiss = true,
}: UsePhoneNativeDialogOptions) {
  const isPhone = useIsPhone();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [dialogEl, setDialogEl] = useState<HTMLDialogElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const pointerDownOutsideRef = useRef(false);
  const closedByHookRef = useRef(false);

  useEffect(() => {
    if (open) {
      closedByHookRef.current = false;
      pointerDownOutsideRef.current = false;
    }
  }, [open]);

  const setDialogRef = useCallback((node: HTMLDialogElement | null) => {
    dialogRef.current = node;
    setDialogEl(node);
  }, []);

  const effectiveDirty = useOverlayDirtyGuard({
    open: open && isPhone,
    dirty,
    popupEl: dialogEl,
  });

  const dismiss = useCallback(() => {
    if (busyRef.current) return false;
    closedByHookRef.current = true;
    const dialog = dialogRef.current;
    if (dialog?.open) {
      dialog.close();
    }
    onCloseRef.current();
  }, []);

  useOverlayHistory({
    open,
    onClose: dismiss,
    enabled: history,
    nativeDialog: true,
  });

  useSheetSwipeDismiss({
    enabled: open && isPhone,
    dirty: effectiveDirty,
    popupEl: dialogEl,
    onDismiss: () => {
      dismiss();
    },
  });

  const closeDialog = useCallback(() => {
    const dialog = dialogRef.current;
    if (dialog?.open) {
      dialog.close();
    } else if (!closedByHookRef.current) {
      closedByHookRef.current = true;
      onCloseRef.current();
    }
  }, []);

  const handleClose = useCallback(() => {
    if (closedByHookRef.current) {
      closedByHookRef.current = false;
      return;
    }
    onCloseRef.current();
  }, []);

  const handleCancel = useCallback((event: SyntheticEvent<HTMLDialogElement>) => {
    if (busyRef.current) {
      event.preventDefault();
    }
  }, []);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDialogElement>) => {
      const dialog = dialogRef.current;
      if (!dialog || event.target !== dialog || !dialog.open) {
        pointerDownOutsideRef.current = false;
        return;
      }
      pointerDownOutsideRef.current = isOutsideRect(
        event.clientX,
        event.clientY,
        dialog.getBoundingClientRect(),
      );
    },
    [],
  );

  const handlePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDialogElement>) => {
      const startedOutside = pointerDownOutsideRef.current;
      pointerDownOutsideRef.current = false;
      const dialog = dialogRef.current;
      if (!startedOutside || !dialog || event.target !== dialog || !dialog.open) return;
      if (!isOutsideRect(event.clientX, event.clientY, dialog.getBoundingClientRect())) return;
      if (busyRef.current) return;
      if (!isPhone && !desktopLightDismiss) return;
      if (shouldBlockOverlayDismiss({ dirty: effectiveDirty, reason: 'outside-press', isPhoneSheet: isPhone })) {
        return;
      }
      dismiss();
    },
    [desktopLightDismiss, dismiss, effectiveDirty, isPhone],
  );

  const closedby: 'any' | 'none' | 'closerequest' = busy
    ? 'none'
    : isPhone
      ? 'closerequest'
      : desktopLightDismiss
        ? 'any'
        : 'closerequest';

  return {
    isPhone,
    dialogRef,
    setDialogRef,
    effectiveDirty,
    closeDialog,
    dialogProps: {
      ref: setDialogRef,
      closedby,
      'data-phone-form': isPhone ? ('sheet' as const) : undefined,
      onCancel: handleCancel,
      onClose: handleClose,
      onPointerDown: handlePointerDown,
      onPointerUp: handlePointerUp,
    },
  };
}
