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
 * Shared phone controller for native modal `<dialog>` overlays in Calendar
 * (`EventDialog` pages/sheets and `CalendarImportDialog`).
 *
 * - Always wires router-safe Back history (`useOverlayHistory`) while open on phone.
 * - When `isSheet` is true, also enables downward swipe-to-dismiss, backdrop
 *   tap dismissal, and dirty-guard protection matching shared `Dialog`/`Sheet`.
 * - When `isSheet` is false (full-screen phone page), backdrop and swipe
 *   dismissals stay disabled.
 */
export function useCalendarPhoneNativeOverlay({
  open,
  dialogEl,
  isSheet = true,
  dirty,
  onBack,
  onSwipeDismiss,
}: {
  open: boolean;
  dialogEl: HTMLDialogElement | null;
  isSheet?: boolean;
  dirty?: boolean;
  onBack: () => boolean | void;
  onSwipeDismiss?: () => boolean | void;
}) {
  const isPhone = useIsPhone();
  const isPhoneSheet = isPhone && isSheet;
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const onSwipeRef = useRef(onSwipeDismiss ?? onBack);
  onSwipeRef.current = onSwipeDismiss ?? onBack;

  const effectiveDirty = useOverlayDirtyGuard({
    open: open && isPhoneSheet,
    dirty,
    popupEl: dialogEl,
  });

  useOverlayHistory({
    open,
    nativeDialog: true,
    onClose: () => onBackRef.current(),
  });

  useSheetSwipeDismiss({
    enabled: open && isPhoneSheet,
    dirty: effectiveDirty,
    popupEl: dialogEl,
    onDismiss: () => {
      onSwipeRef.current();
    },
  });

  const canBackdropDismiss =
    isPhoneSheet &&
    !shouldBlockOverlayDismiss({
      dirty: effectiveDirty,
      reason: 'outside-press',
      isPhoneSheet: true,
    });

  return {
    isPhone,
    isPhoneSheet,
    effectiveDirty,
    canBackdropDismiss,
  };
}
