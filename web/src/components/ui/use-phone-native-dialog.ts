import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SyntheticEvent,
} from 'react';
import './dialog.css';
import {
  shouldBlockOverlayDismiss,
  useOverlayDirtyGuard,
  useSheetSwipeDismiss,
} from './overlay-dirty-guard';
import { PHONE_OVERLAY_CLASSES, useOverlayHistory } from '../../lib/overlay-history';
import { useIsPhone } from '../../lib/phone';

export { PHONE_OVERLAY_CLASSES };

export type PhoneNativeDialogForm = 'sheet' | 'page';

export interface UsePhoneNativeDialogOptions {
  /** Whether the native `<dialog>` is currently open. */
  open: boolean;
  /** Called once when the dialog closes (Back, swipe-down, outside tap, Escape, or Close/Cancel button). */
  onClose: () => boolean | void;
  /** Phone presentation form (default `'sheet'`). `'page'` disables swipe and backdrop tap dismiss. */
  phoneForm?: PhoneNativeDialogForm;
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
  /** Whether clicking the backdrop dismisses the dialog on tablet/desktop (default `false`). */
  desktopLightDismiss?: boolean;
  /** Explicit `closedby` attribute override for `<dialog>`. */
  closedby?: 'any' | 'none' | 'closerequest';
  /** Optional external `<dialog>` ref synchronized alongside the internal ref. */
  dialogRef?: RefObject<HTMLDialogElement | null>;
  /**
   * Optional custom Back handler (e.g. for full-screen editors that auto-save
   * or open a follow-up step and return `false` to keep the dialog open).
   * When omitted, Back invokes the hook's `dismiss` flow.
   */
  onBack?: () => boolean | void;
  /**
   * Optional custom downward swipe handler for phone sheets. Defaults to the
   * hook's `dismiss` flow.
   */
  onSwipeDismiss?: () => boolean | void;
  /** Optional predicate to ignore backdrop pointer events on specific targets. */
  shouldIgnoreBackdropEvent?: (event: ReactPointerEvent<HTMLDialogElement>) => boolean;
  /**
   * Automatically call `dialog.close()` before invoking `onClose` on backdrop/swipe/Back
   * dismissal (default `true`). Set `false` when the caller manages `<dialog>` open/close
   * transitions itself (for example, multi-step dialogs where dismiss may step back a mode).
   */
  autoCloseOnDismiss?: boolean;
}

function isOutsideRect(clientX: number, clientY: number, rect: DOMRect): boolean {
  return clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom;
}

function hasOpenNestedOverlay(dialog: HTMLDialogElement): boolean {
  try {
    if (dialog.querySelector(':popover-open, dialog[open]')) return true;
  } catch {
    // Ignore when :popover-open is unsupported in test environments.
  }
  return Boolean(dialog.querySelector('[role="menu"][data-open], [role="listbox"][data-open]'));
}

/**
 * Shared phone controller for native `<dialog>` overlays across Mail, Contacts,
 * Tasks, Calendar, Settings, and Admin.
 *
 * Wires router-safe Back history (`useOverlayHistory({ nativeDialog: true })`),
 * dirty-guard protection (`useOverlayDirtyGuard`), downward swipe-to-dismiss
 * (`useSheetSwipeDismiss`), busy-state blocking (re-arming Back cleanly),
 * nested `<dialog>` / popover event isolation, and bounding-rect backdrop tap
 * dismissal while leaving tablet/desktop presentation untouched.
 */
export function usePhoneNativeDialog({
  open,
  onClose,
  phoneForm = 'sheet',
  dirty,
  busy = false,
  history = true,
  desktopLightDismiss = false,
  closedby,
  dialogRef: externalDialogRef,
  onBack,
  onSwipeDismiss,
  shouldIgnoreBackdropEvent,
  autoCloseOnDismiss = true,
}: UsePhoneNativeDialogOptions) {
  const isPhone = useIsPhone();
  const isPhoneSheet = isPhone && phoneForm === 'sheet';
  const internalDialogRef = useRef<HTMLDialogElement | null>(null);
  const activeDialogRef = externalDialogRef ?? internalDialogRef;
  const [dialogEl, setDialogEl] = useState<HTMLDialogElement | null>(null);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const onSwipeDismissRef = useRef(onSwipeDismiss);
  onSwipeDismissRef.current = onSwipeDismiss;
  const shouldIgnoreBackdropRef = useRef(shouldIgnoreBackdropEvent);
  shouldIgnoreBackdropRef.current = shouldIgnoreBackdropEvent;

  const busyRef = useRef(busy);
  busyRef.current = busy;
  const mountedRef = useRef(true);
  const pointerDownOutsideRef = useRef(false);
  const closedByHookRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (open) {
      closedByHookRef.current = false;
      pointerDownOutsideRef.current = false;
    }
  }, [open]);

  const setDialogRef = useCallback(
    (node: HTMLDialogElement | null) => {
      activeDialogRef.current = node;
      setDialogEl(node);
    },
    [activeDialogRef],
  );

  const effectiveDirty = useOverlayDirtyGuard({
    open: open && isPhoneSheet,
    dirty,
    popupEl: dialogEl,
  });

  const dismiss = useCallback(() => {
    if (busyRef.current) return false;
    if (autoCloseOnDismiss) {
      const dialog = activeDialogRef.current;
      if (dialog?.open) {
        closedByHookRef.current = true;
        dialog.close();
      }
    }
    return onCloseRef.current();
  }, [activeDialogRef, autoCloseOnDismiss]);

  useOverlayHistory({
    open,
    onClose: () => {
      if (busyRef.current) return false;
      if (onBackRef.current) return onBackRef.current();
      return dismiss();
    },
    enabled: history,
    nativeDialog: true,
  });

  useSheetSwipeDismiss({
    enabled: open && isPhoneSheet,
    dirty: busy || effectiveDirty,
    popupEl: dialogEl,
    onDismiss: () => {
      if (busyRef.current) return;
      if (onSwipeDismissRef.current) {
        onSwipeDismissRef.current();
        return;
      }
      dismiss();
    },
  });

  const closeDialog = useCallback(() => {
    const dialog = activeDialogRef.current;
    if (dialog?.open) {
      closedByHookRef.current = true;
      dialog.close();
      onCloseRef.current();
    } else if (!closedByHookRef.current) {
      onCloseRef.current();
    }
  }, [activeDialogRef]);

  const handleClose = useCallback(
    (event: SyntheticEvent<HTMLDialogElement>) => {
      if (event.target !== event.currentTarget) return;
      event.stopPropagation();
      const dialog = activeDialogRef.current;
      if (!mountedRef.current || dialog?.open) return;
      if (closedByHookRef.current) {
        closedByHookRef.current = false;
        return;
      }
      if (busyRef.current) {
        if (dialog && typeof dialog.showModal === 'function') {
          dialog.showModal();
        }
        return;
      }
      onCloseRef.current();
    },
    [activeDialogRef],
  );

  const handleCancel = useCallback((event: SyntheticEvent<HTMLDialogElement>) => {
    if (event.target !== event.currentTarget) return;
    event.stopPropagation();
    if (busyRef.current) {
      event.preventDefault();
    }
  }, []);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDialogElement>) => {
      const dialog = activeDialogRef.current;
      if (
        !dialog ||
        event.target !== dialog ||
        !dialog.open ||
        busyRef.current ||
        hasOpenNestedOverlay(dialog) ||
        shouldIgnoreBackdropRef.current?.(event)
      ) {
        pointerDownOutsideRef.current = false;
        return;
      }
      pointerDownOutsideRef.current = isOutsideRect(
        event.clientX,
        event.clientY,
        dialog.getBoundingClientRect(),
      );
    },
    [activeDialogRef],
  );

  const handlePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDialogElement>) => {
      const startedOutside = pointerDownOutsideRef.current;
      pointerDownOutsideRef.current = false;
      const dialog = activeDialogRef.current;
      if (
        !startedOutside ||
        !dialog ||
        event.target !== dialog ||
        !dialog.open ||
        busyRef.current ||
        shouldIgnoreBackdropRef.current?.(event)
      ) {
        return;
      }
      if (!isOutsideRect(event.clientX, event.clientY, dialog.getBoundingClientRect())) return;
      if (isPhone) {
        if (
          !isPhoneSheet ||
          shouldBlockOverlayDismiss({ dirty: effectiveDirty, reason: 'outside-press', isPhoneSheet: true })
        ) {
          return;
        }
      } else if (!desktopLightDismiss) {
        return;
      }
      dismiss();
    },
    [activeDialogRef, desktopLightDismiss, dismiss, effectiveDirty, isPhone, isPhoneSheet],
  );

  const canBackdropDismiss =
    !busy &&
    (isPhone
      ? isPhoneSheet &&
        !shouldBlockOverlayDismiss({ dirty: effectiveDirty, reason: 'outside-press', isPhoneSheet: true })
      : desktopLightDismiss);

  const resolvedClosedBy: 'any' | 'none' | 'closerequest' =
    closedby ?? (busy ? 'none' : isPhone ? 'closerequest' : desktopLightDismiss ? 'any' : 'closerequest');

  return {
    isPhone,
    isPhoneSheet,
    dialogRef: activeDialogRef,
    dialogEl,
    setDialogRef,
    effectiveDirty,
    canBackdropDismiss,
    sheetClass: isPhone ? (phoneForm === 'page' ? PHONE_OVERLAY_CLASSES.page : PHONE_OVERLAY_CLASSES.sheet) : '',
    handleClass: PHONE_OVERLAY_CLASSES.handle,
    closeDialog,
    dialogProps: {
      ref: setDialogRef,
      closedby: resolvedClosedBy,
      'data-phone-form': isPhone ? phoneForm : undefined,
      onCancel: handleCancel,
      onClose: handleClose,
      onPointerDown: handlePointerDown,
      onPointerUp: handlePointerUp,
    },
  };
}
