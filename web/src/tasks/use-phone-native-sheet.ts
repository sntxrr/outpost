import { useRef } from 'react';
import '../components/ui/dialog.css';
import {
  shouldBlockOverlayDismiss,
  useOverlayDirtyGuard,
  useSheetSwipeDismiss,
} from '../components/ui/overlay-dirty-guard';
import { useOverlayHistory } from '../lib/overlay-history';
import { useIsPhone } from '../lib/phone';

/**
 * Shared phone bottom-sheet controller for native modal `<dialog>` overlays in
 * Tasks (Snooze, Add-to-task picker, Browse Drive). Wires router-safe Back
 * history, downward swipe-to-dismiss, and dirty-guard protection so native
 * `<dialog>` sheets match shared `Dialog` / `Sheet` behavior on phones.
 */
export function usePhoneNativeSheet({
  open,
  dialogEl,
  dirty,
  onClose,
}: {
  open: boolean;
  dialogEl: HTMLDialogElement | null;
  dirty?: boolean;
  onClose: () => void;
}) {
  const isPhone = useIsPhone();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const effectiveDirty = useOverlayDirtyGuard({
    open: open && isPhone,
    dirty,
    popupEl: dialogEl,
  });

  useOverlayHistory({
    open,
    nativeDialog: true,
    onClose: () => {
      onCloseRef.current();
    },
  });

  useSheetSwipeDismiss({
    enabled: open && isPhone,
    dirty: effectiveDirty,
    popupEl: dialogEl,
    onDismiss: () => onCloseRef.current(),
  });

  const canBackdropDismiss = !shouldBlockOverlayDismiss({
    dirty: effectiveDirty,
    reason: 'outside-press',
    isPhoneSheet: isPhone,
  });

  return {
    isPhone,
    effectiveDirty,
    canBackdropDismiss,
  };
}
