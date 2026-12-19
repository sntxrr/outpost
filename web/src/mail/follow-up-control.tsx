import { AlarmClock, CalendarClock, Check, X } from 'lucide-react';
import {
  forwardRef,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { IconButton } from '../components/ui/icon-button';
import { showToast } from '../components/ui/toast';
import { useDateTimePreferences } from '../lib/date-time';
import { useIsPhone } from '../lib/phone';
import { useMailMessage } from './api';
import {
  useCancelMailFollowUp,
  useCompleteMailFollowUp,
  useCreateMailFollowUp,
  useRescheduleMailFollowUp,
  type MailActiveFollowUp,
} from './follow-ups-api';
import {
  customFollowUpDateTime,
  defaultFollowUpCustomParts,
  followUpPresets,
  formatFollowUpTime,
  wallClockParts,
  type FollowUpPreset,
} from './follow-ups-times';
import { PHONE_OVERLAY_CLASSES, usePhoneNativeDialog } from '../components/ui/use-phone-native-dialog';

const FollowUpCustomForm = lazy(() =>
  import('./follow-up-custom-form').then((mod) => ({ default: mod.FollowUpCustomForm })),
);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.';
}

export interface FollowUpControlHandle {
  /** Opens the follow-up popover menu with its first choice focused (used by the H shortcut). */
  open: () => void;
}

/** Shared preset menu, keyboard navigation, and custom date/time dialog state. */
function useFollowUpMenuState({
  zone,
  currentRemindAt,
  onSelectTime,
}: {
  zone: string;
  currentRemindAt?: string;
  onSelectTime: (remindAt: Date) => void;
}) {
  const menuID = useId();
  const triggerID = useId();
  const isPhone = useIsPhone();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [phoneMenuOpen, setPhoneMenuOpen] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [presets, setPresets] = useState<FollowUpPreset[]>(() => followUpPresets(new Date()));
  const [customToday, setCustomToday] = useState(() => wallClockParts(new Date(), zone).date);
  const [customDate, setCustomDate] = useState('');
  const [customTime, setCustomTime] = useState('');
  const [customError, setCustomError] = useState('');
  const [customSession, setCustomSession] = useState(0);
  const customDateRef = useRef('');
  const customTimeRef = useRef('');
  const customTimeValidRef = useRef(true);
  const enterOnOpen = useRef(false);

  const phoneMenuModal = usePhoneNativeDialog({
    open: phoneMenuOpen,
    dirty: false,
    onClose: () => {
      setPhoneMenuOpen(false);
      setExpanded(false);
      triggerRef.current?.focus();
    },
  });

  const customModal = usePhoneNativeDialog({
    open: customOpen,
    desktopLightDismiss: false,
    onClose: () => {
      setCustomOpen(false);
      triggerRef.current?.focus();
    },
  });

  const items = useCallback(() => {
    const host = isPhone ? phoneMenuModal.dialogRef.current : menuRef.current;
    return Array.from(host?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
  }, [isPhone, phoneMenuModal.dialogRef]);

  const openPhoneMenu = useCallback(() => {
    setPresets(followUpPresets(new Date()));
    setPhoneMenuOpen(true);
    setExpanded(true);
    const dialog = phoneMenuModal.dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, [phoneMenuModal.dialogRef]);

  const open = useCallback(() => {
    if (isPhone) {
      if (phoneMenuModal.dialogRef.current?.open) {
        items()[0]?.focus();
        return;
      }
      openPhoneMenu();
      return;
    }
    const menu = menuRef.current;
    if (!menu || menu.matches(':popover-open')) {
      items()[0]?.focus();
      return;
    }
    enterOnOpen.current = true;
    triggerRef.current?.click();
  }, [isPhone, items, openPhoneMenu, phoneMenuModal.dialogRef]);

  const close = useCallback(() => {
    if (phoneMenuModal.dialogRef.current?.open) {
      phoneMenuModal.closeDialog();
    }
    const menu = menuRef.current;
    if (menu?.matches(':popover-open')) menu.hidePopover();
  }, [phoneMenuModal]);

  const choose = useCallback(
    (remindAt: Date) => {
      close();
      triggerRef.current?.focus();
      onSelectTime(remindAt);
    },
    [close, onSelectTime],
  );

  const openCustom = useCallback(() => {
    close();
    const now = new Date();
    const initial = defaultFollowUpCustomParts(now, zone, currentRemindAt);
    setCustomToday(wallClockParts(now, zone).date);
    customDateRef.current = initial.date;
    customTimeRef.current = initial.time;
    customTimeValidRef.current = true;
    setCustomDate(initial.date);
    setCustomTime(initial.time);
    setCustomError('');
    setCustomSession((n) => n + 1);
    setCustomOpen(true);
    customModal.dialogRef.current?.showModal();
  }, [close, currentRemindAt, customModal.dialogRef, zone]);

  const submitCustom = useCallback(() => {
    if (!customTimeValidRef.current) return;
    const remindAt = customFollowUpDateTime(customDateRef.current, customTimeRef.current, zone);
    if (!remindAt) {
      setCustomError('Pick a date and time.');
      return;
    }
    if (remindAt.getTime() <= Date.now()) {
      setCustomError('Pick a follow-up time in the future.');
      return;
    }
    customModal.closeDialog();
    onSelectTime(remindAt);
  }, [customModal, onSelectTime, zone]);

  const onMenuKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const list = items();
      if (list.length === 0) return;
      const at = list.indexOf(document.activeElement as HTMLButtonElement);
      let next = -1;
      if (event.key === 'ArrowDown') next = (at + 1) % list.length;
      else if (event.key === 'ArrowUp') next = (at - 1 + list.length) % list.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = list.length - 1;
      else if (event.key === 'Tab') close();
      if (next >= 0) {
        event.preventDefault();
        list[next]?.focus();
      }
    },
    [close, items],
  );

  return {
    menuID,
    triggerID,
    isPhone,
    triggerRef,
    menuRef,
    phoneMenuModal,
    customModal,
    expanded,
    presets,
    customToday,
    customDate,
    customTime,
    customError,
    customSession,
    open,
    openPhoneMenu,
    close,
    choose,
    openCustom,
    submitCustom,
    onMenuKeyDown,
    onBeforeToggle: (newState: string) => {
      if (newState === 'open') setPresets(followUpPresets(new Date()));
    },
    onToggle: (newState: string) => {
      const opened = newState === 'open';
      setExpanded(opened);
      if (opened && enterOnOpen.current) items()[0]?.focus();
      enterOnOpen.current = false;
    },
    onDateChange: (nextDate: string) => {
      customDateRef.current = nextDate;
      setCustomDate(nextDate);
      setCustomError('');
    },
    onTimeChange: (nextTime: string) => {
      customTimeRef.current = nextTime;
      setCustomTime(nextTime);
      setCustomError('');
    },
    onTimeValidityChange: (valid: boolean) => {
      customTimeValidRef.current = valid;
      if (!valid) setCustomError('');
    },
  };
}

interface FollowUpRescheduleMenuProps {
  userID: string;
  zone: string;
  currentRemindAt?: string;
  disabled?: boolean;
  label?: string;
  testID?: string;
  onSelectTime: (remindAt: Date) => void;
}

/**
 * Compact Reschedule button + popover menu used inside the Follow-ups view
 * (Due and Waiting rows). Offers 2 days, 3 days, 1 week, and Pick date & time…
 * defaulting to 9:00 AM in the User's timezone.
 */
export function FollowUpRescheduleMenu({
  userID,
  zone,
  currentRemindAt,
  disabled = false,
  label = 'Reschedule',
  testID = 'mail-follow-up-reschedule',
  onSelectTime,
}: FollowUpRescheduleMenuProps) {
  const dateTimePrefs = useDateTimePreferences(userID);
  const menu = useFollowUpMenuState({ zone, currentRemindAt, onSelectTime });

  const menuItemsContent = (
    <div role="menu" aria-labelledby={menu.triggerID} onKeyDown={menu.onMenuKeyDown}>
      <p className="mail-follow-up-heading">Reschedule follow-up…</p>
      {menu.presets.map((preset) => (
        <button
          key={preset.id}
          type="button"
          role="menuitem"
          className="mail-follow-up-item"
          onClick={() => menu.choose(preset.remindAt)}
          onPointerMove={(event) => event.currentTarget.focus()}
        >
          <span>{preset.label}</span>
          <small>{formatFollowUpTime(preset.remindAt, zone, dateTimePrefs)}</small>
        </button>
      ))}
      <button
        type="button"
        role="menuitem"
        className="mail-follow-up-item"
        onClick={menu.openCustom}
        onPointerMove={(event) => event.currentTarget.focus()}
      >
        <span>
          <CalendarClock size={14} aria-hidden="true" /> Pick date &amp; time…
        </span>
      </button>
    </div>
  );

  return (
    <>
      <button
        ref={menu.triggerRef}
        id={menu.triggerID}
        type="button"
        className="secondary-button"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={menu.expanded}
        popoverTarget={menu.isPhone ? undefined : menu.menuID}
        data-testid={testID}
        onClick={(event) => {
          if (disabled) {
            event.preventDefault();
            return;
          }
          if (menu.isPhone) {
            event.preventDefault();
            menu.openPhoneMenu();
          }
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            menu.open();
          }
        }}
      >
        <CalendarClock size={14} aria-hidden="true" />
        <span>{label}</span>
      </button>
      {!menu.isPhone && (
        <div
          ref={menu.menuRef}
          id={menu.menuID}
          popover="auto"
          className="mail-follow-up-menu"
          data-testid="mail-follow-up-menu"
          onBeforeToggle={(event) => menu.onBeforeToggle(event.newState)}
          onToggle={(event) => menu.onToggle(event.newState)}
        >
          {menuItemsContent}
        </div>
      )}
      {menu.isPhone && (
        <dialog
          {...menu.phoneMenuModal.dialogProps}
          className={`mail-follow-up-dialog mail-follow-up-sheet ${PHONE_OVERLAY_CLASSES.sheet}`}
          aria-label="Reschedule follow-up"
          data-testid="mail-follow-up-menu"
          onKeyDown={(event) => {
            if (event.key === 'Escape') event.stopPropagation();
          }}
        >
          <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" />
          <div className="mail-follow-up-sheet-body">{menuItemsContent}</div>
          <div className="mail-follow-up-sheet-footer">
            <button type="button" className="secondary-button mail-follow-up-sheet-cancel" onClick={menu.close}>
              Cancel
            </button>
          </div>
        </dialog>
      )}
      <dialog
        {...menu.customModal.dialogProps}
        className={`mail-follow-up-dialog ${PHONE_OVERLAY_CLASSES.sheet}`}
        aria-labelledby={`${menu.menuID}-custom`}
        data-testid="mail-follow-up-custom-dialog"
        onKeyDown={(event) => {
          if (event.key === 'Escape') event.stopPropagation();
        }}
      >
        <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" />
        {menu.customSession > 0 && (
          <Suspense fallback={null}>
            <FollowUpCustomForm
              key={menu.customSession}
              userID={userID}
              idPrefix={menu.menuID}
              titleID={`${menu.menuID}-custom`}
              heading="Reschedule follow-up"
              submitLabel="Reschedule"
              zone={zone}
              today={menu.customToday}
              date={menu.customDate}
              time={menu.customTime}
              error={menu.customError}
              onDateChange={menu.onDateChange}
              onTimeChange={menu.onTimeChange}
              onTimeValidityChange={menu.onTimeValidityChange}
              onSubmit={menu.submitCustom}
              onCancel={menu.customModal.closeDialog}
            />
          </Suspense>
        )}
      </dialog>
    </>
  );
}

interface MailFollowUpControlProps {
  userID: string;
  messageID: string;
  followUp?: MailActiveFollowUp | null;
  zone: string;
  shortcut?: string;
}

/**
 * Retroactive clock action (when no reminder is set) or clickable clock pill
 * (when a pending/due Follow-up Reminder is active) rendered on already-sent
 * messages in Sent and conversation threads across IMAP and POP3.
 */
export const MailFollowUpControl = forwardRef<FollowUpControlHandle, MailFollowUpControlProps>(
  function MailFollowUpControl({ userID, messageID, followUp, zone, shortcut }, ref) {
    const dateTimePrefs = useDateTimePreferences(userID);
    const createFollowUp = useCreateMailFollowUp(userID);
    const rescheduleFollowUp = useRescheduleMailFollowUp(userID);
    const completeFollowUp = useCompleteMailFollowUp(userID);
    const cancelFollowUp = useCancelMailFollowUp(userID);

    const busy =
      createFollowUp.isPending ||
      rescheduleFollowUp.isPending ||
      completeFollowUp.isPending ||
      cancelFollowUp.isPending;

    const handlePickTime = useCallback(
      (remindAt: Date) => {
        if (followUp) {
          void rescheduleFollowUp
            .mutateAsync({ followUpID: followUp.id, remindAt })
            .then(() => {
              showToast({
                tone: 'neutral',
                message: `Follow-up rescheduled for ${formatFollowUpTime(remindAt, zone, dateTimePrefs)}`,
              });
            })
            .catch((err) => {
              showToast({ tone: 'error', message: errorMessage(err) });
            });
        } else {
          void createFollowUp
            .mutateAsync({ messageID, remindAt })
            .then(() => {
              showToast({
                tone: 'neutral',
                message: `Follow-up reminder set for ${formatFollowUpTime(remindAt, zone, dateTimePrefs)}`,
              });
            })
            .catch((err) => {
              showToast({ tone: 'error', message: errorMessage(err) });
            });
        }
      },
      [createFollowUp, dateTimePrefs, followUp, messageID, rescheduleFollowUp, zone],
    );

    const menu = useFollowUpMenuState({
      zone,
      currentRemindAt: followUp?.remind_at,
      onSelectTime: handlePickTime,
    });

    useImperativeHandle(ref, () => ({ open: menu.open }), [menu.open]);

    const handleMarkDone = () => {
      if (!followUp) return;
      menu.close();
      menu.triggerRef.current?.focus();
      void completeFollowUp
        .mutateAsync(followUp.id)
        .then(() => {
          showToast({ tone: 'neutral', message: 'Follow-up marked done' });
        })
        .catch((err) => {
          showToast({ tone: 'error', message: errorMessage(err) });
        });
    };

    const handleCancel = () => {
      if (!followUp) return;
      menu.close();
      menu.triggerRef.current?.focus();
      void cancelFollowUp
        .mutateAsync(followUp.id)
        .then(() => {
          showToast({ tone: 'neutral', message: 'Follow-up reminder cancelled' });
        })
        .catch((err) => {
          showToast({ tone: 'error', message: errorMessage(err) });
        });
    };

    const activeTimeLabel = followUp
      ? formatFollowUpTime(new Date(followUp.remind_at), zone, dateTimePrefs)
      : '';

    const menuItemsContent = (
      <div role="menu" aria-labelledby={menu.triggerID} onKeyDown={menu.onMenuKeyDown}>
        {followUp ? (
          <>
            <p className="mail-follow-up-heading">
              {followUp.status === 'due'
                ? `Follow-up due · ${activeTimeLabel}`
                : `Follow up · ${activeTimeLabel}`}
            </p>
            <p className="mail-follow-up-subheading">Reschedule</p>
          </>
        ) : (
          <p className="mail-follow-up-heading">Follow up if no reply…</p>
        )}
        {menu.presets.map((preset) => (
          <button
            key={preset.id}
            type="button"
            role="menuitem"
            className="mail-follow-up-item"
            onClick={() => menu.choose(preset.remindAt)}
            onPointerMove={(event) => event.currentTarget.focus()}
          >
            <span>{preset.label}</span>
            <small>{formatFollowUpTime(preset.remindAt, zone, dateTimePrefs)}</small>
          </button>
        ))}
        <button
          type="button"
          role="menuitem"
          className="mail-follow-up-item"
          onClick={menu.openCustom}
          onPointerMove={(event) => event.currentTarget.focus()}
        >
          <span>
            <CalendarClock size={14} aria-hidden="true" /> Pick date &amp; time…
          </span>
        </button>
        {followUp && (
          <>
            <hr className="mail-follow-up-divider" />
            <button
              type="button"
              role="menuitem"
              className="mail-follow-up-item"
              data-testid="mail-follow-up-mark-done"
              onClick={handleMarkDone}
              onPointerMove={(event) => event.currentTarget.focus()}
            >
              <span>
                <Check size={14} aria-hidden="true" /> Mark done
              </span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="mail-follow-up-item mail-follow-up-item-danger"
              data-testid="mail-follow-up-cancel"
              onClick={handleCancel}
              onPointerMove={(event) => event.currentTarget.focus()}
            >
              <span>
                <X size={14} aria-hidden="true" /> Cancel
              </span>
            </button>
          </>
        )}
      </div>
    );

    return (
      <>
        {followUp ? (
          <button
            ref={menu.triggerRef}
            id={menu.triggerID}
            type="button"
            className="mail-follow-up-pill"
            data-testid="mail-follow-up-pill"
            data-status={followUp.status}
            data-follow-up-id={followUp.id}
            aria-haspopup="menu"
            aria-expanded={menu.expanded}
            aria-disabled={busy || undefined}
            popoverTarget={menu.isPhone ? undefined : menu.menuID}
            title={
              followUp.status === 'due'
                ? `Follow-up due (${activeTimeLabel})`
                : `Follow up if no reply by ${activeTimeLabel}`
            }
            onClick={(event) => {
              if (busy) {
                event.preventDefault();
                return;
              }
              if (menu.isPhone) {
                event.preventDefault();
                menu.openPhoneMenu();
              }
            }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                menu.open();
              }
            }}
          >
            <AlarmClock size={13} strokeWidth={1.75} aria-hidden="true" />
            <span>{followUp.status === 'due' ? 'Follow-up due' : `Follow up ${activeTimeLabel}`}</span>
          </button>
        ) : (
          <IconButton
            ref={menu.triggerRef}
            id={menu.triggerID}
            icon={AlarmClock}
            label="Follow up if no reply"
            shortcut={shortcut}
            aria-haspopup="menu"
            aria-expanded={menu.expanded}
            aria-disabled={busy || undefined}
            popoverTarget={menu.isPhone ? undefined : menu.menuID}
            data-testid="mail-follow-up-trigger"
            onClick={(event) => {
              if (busy) {
                event.preventDefault();
                return;
              }
              if (menu.isPhone) {
                event.preventDefault();
                menu.openPhoneMenu();
              }
            }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                menu.open();
              }
            }}
          />
        )}

        {!menu.isPhone && (
          <div
            ref={menu.menuRef}
            id={menu.menuID}
            popover="auto"
            className="mail-follow-up-menu"
            data-testid="mail-follow-up-menu"
            onBeforeToggle={(event) => menu.onBeforeToggle(event.newState)}
            onToggle={(event) => menu.onToggle(event.newState)}
          >
            {menuItemsContent}
          </div>
        )}

        {menu.isPhone && (
          <dialog
            {...menu.phoneMenuModal.dialogProps}
            className={`mail-follow-up-dialog mail-follow-up-sheet ${PHONE_OVERLAY_CLASSES.sheet}`}
            aria-label="Follow up if no reply"
            data-testid="mail-follow-up-menu"
            onKeyDown={(event) => {
              if (event.key === 'Escape') event.stopPropagation();
            }}
          >
            <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" />
            <div className="mail-follow-up-sheet-body">{menuItemsContent}</div>
            <div className="mail-follow-up-sheet-footer">
              <button type="button" className="secondary-button mail-follow-up-sheet-cancel" onClick={menu.close}>
                Cancel
              </button>
            </div>
          </dialog>
        )}

        <dialog
          {...menu.customModal.dialogProps}
          className={`mail-follow-up-dialog ${PHONE_OVERLAY_CLASSES.sheet}`}
          aria-labelledby={`${menu.menuID}-custom`}
          data-testid="mail-follow-up-custom-dialog"
          onKeyDown={(event) => {
            if (event.key === 'Escape') event.stopPropagation();
          }}
        >
          <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" />
          {menu.customSession > 0 && (
            <Suspense fallback={null}>
              <FollowUpCustomForm
                key={menu.customSession}
                userID={userID}
                idPrefix={menu.menuID}
                titleID={`${menu.menuID}-custom`}
                heading={followUp ? 'Reschedule follow-up' : 'Follow up if no reply'}
                submitLabel={followUp ? 'Reschedule' : 'Set reminder'}
                zone={zone}
                today={menu.customToday}
                date={menu.customDate}
                time={menu.customTime}
                error={menu.customError}
                onDateChange={menu.onDateChange}
                onTimeChange={menu.onTimeChange}
                onTimeValidityChange={menu.onTimeValidityChange}
                onSubmit={menu.submitCustom}
                onCancel={menu.customModal.closeDialog}
              />
            </Suspense>
          )}
        </dialog>
      </>
    );
  },
);

/**
 * Standalone modal Follow-up picker dialog used when the H shortcut is invoked
 * on a selected sent message row without a mounted reader trigger (e.g. in
 * Full-width List layout). Reads any active reminder on that sent message so
 * existing reminders show Reschedule, Mark done, and Cancel accurately.
 */
export function FollowUpPickerDialog({
  userID,
  messageID,
  initialFollowUp,
  zone,
  onClose,
}: {
  userID: string;
  messageID: string;
  initialFollowUp?: MailActiveFollowUp | null;
  zone: string;
  onClose: () => void;
}) {
  const titleID = useId();
  const dateTimePrefs = useDateTimePreferences(userID);
  const messageQuery = useMailMessage(userID, messageID);
  const activeFollowUp = messageQuery.data?.follow_up ?? initialFollowUp ?? null;
  const createFollowUp = useCreateMailFollowUp(userID);
  const rescheduleFollowUp = useRescheduleMailFollowUp(userID);
  const completeFollowUp = useCompleteMailFollowUp(userID);
  const cancelFollowUp = useCancelMailFollowUp(userID);
  const busy =
    createFollowUp.isPending ||
    rescheduleFollowUp.isPending ||
    completeFollowUp.isPending ||
    cancelFollowUp.isPending;

  const [presets] = useState<FollowUpPreset[]>(() => followUpPresets(new Date()));
  const [showCustom, setShowCustom] = useState(false);
  const [customToday, setCustomToday] = useState(() => wallClockParts(new Date(), zone).date);
  const initialCustom = defaultFollowUpCustomParts(new Date(), zone, activeFollowUp?.remind_at);
  const [customDate, setCustomDate] = useState(initialCustom.date);
  const [customTime, setCustomTime] = useState(initialCustom.time);
  const [customError, setCustomError] = useState('');
  const customDateRef = useRef(initialCustom.date);
  const customTimeRef = useRef(initialCustom.time);
  const customTimeValidRef = useRef(true);

  const modal = usePhoneNativeDialog({
    open: true,
    dirty: showCustom ? undefined : false,
    busy,
    desktopLightDismiss: false,
    onClose,
  });

  useEffect(() => {
    const dialog = modal.dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, [modal.dialogRef]);

  const choose = (remindAt: Date) => {
    modal.closeDialog();
    if (activeFollowUp) {
      void rescheduleFollowUp
        .mutateAsync({ followUpID: activeFollowUp.id, remindAt })
        .then(() => {
          showToast({
            tone: 'neutral',
            message: `Follow-up rescheduled for ${formatFollowUpTime(remindAt, zone, dateTimePrefs)}`,
          });
        })
        .catch((err) => {
          showToast({ tone: 'error', message: errorMessage(err) });
        });
    } else {
      void createFollowUp
        .mutateAsync({ messageID, remindAt })
        .then(() => {
          showToast({
            tone: 'neutral',
            message: `Follow-up reminder set for ${formatFollowUpTime(remindAt, zone, dateTimePrefs)}`,
          });
        })
        .catch((err) => {
          showToast({ tone: 'error', message: errorMessage(err) });
        });
    }
  };

  const handleMarkDone = () => {
    if (!activeFollowUp) return;
    modal.closeDialog();
    void completeFollowUp
      .mutateAsync(activeFollowUp.id)
      .then(() => {
        showToast({ tone: 'neutral', message: 'Follow-up marked done' });
      })
      .catch((err) => {
        showToast({ tone: 'error', message: errorMessage(err) });
      });
  };

  const handleCancel = () => {
    if (!activeFollowUp) return;
    modal.closeDialog();
    void cancelFollowUp
      .mutateAsync(activeFollowUp.id)
      .then(() => {
        showToast({ tone: 'neutral', message: 'Follow-up reminder cancelled' });
      })
      .catch((err) => {
        showToast({ tone: 'error', message: errorMessage(err) });
      });
  };

  const submitCustom = () => {
    if (!customTimeValidRef.current) return;
    const remindAt = customFollowUpDateTime(customDateRef.current, customTimeRef.current, zone);
    if (!remindAt) {
      setCustomError('Pick a date and time.');
      return;
    }
    if (remindAt.getTime() <= Date.now()) {
      setCustomError('Pick a follow-up time in the future.');
      return;
    }
    choose(remindAt);
  };

  const activeTimeLabel = activeFollowUp
    ? formatFollowUpTime(new Date(activeFollowUp.remind_at), zone, dateTimePrefs)
    : '';

  return (
    <dialog
      {...modal.dialogProps}
      className={`mail-follow-up-dialog ${PHONE_OVERLAY_CLASSES.sheet}`}
      aria-labelledby={titleID}
      data-testid="mail-follow-up-dialog"
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) modal.closeDialog();
      }}
    >
      <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" />
      {showCustom ? (
        <Suspense fallback={null}>
          <FollowUpCustomForm
            userID={userID}
            idPrefix={titleID}
            titleID={titleID}
            heading={activeFollowUp ? 'Reschedule follow-up' : 'Follow up if no reply'}
            submitLabel={activeFollowUp ? 'Reschedule' : 'Set reminder'}
            zone={zone}
            today={customToday}
            date={customDate}
            time={customTime}
            error={customError}
            onDateChange={(nextDate) => {
              customDateRef.current = nextDate;
              setCustomDate(nextDate);
              setCustomError('');
            }}
            onTimeChange={(nextTime) => {
              customTimeRef.current = nextTime;
              setCustomTime(nextTime);
              setCustomError('');
            }}
            onTimeValidityChange={(valid) => {
              customTimeValidRef.current = valid;
              if (!valid) setCustomError('');
            }}
            onSubmit={submitCustom}
            onCancel={modal.closeDialog}
          />
        </Suspense>
      ) : (
        <div className="mail-follow-up-dialog-list">
          <h2 id={titleID} className="mail-follow-up-heading">
            {activeFollowUp
              ? activeFollowUp.status === 'due'
                ? `Follow-up due · ${activeTimeLabel}`
                : `Follow up · ${activeTimeLabel}`
              : 'Follow up if no reply…'}
          </h2>
          {activeFollowUp && <p className="mail-follow-up-subheading">Reschedule</p>}
          {presets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="mail-follow-up-item"
              disabled={busy}
              onClick={() => choose(preset.remindAt)}
            >
              <span>{preset.label}</span>
              <small>{formatFollowUpTime(preset.remindAt, zone, dateTimePrefs)}</small>
            </button>
          ))}
          <button
            type="button"
            className="mail-follow-up-item"
            disabled={busy}
            onClick={() => {
              const now = new Date();
              const next = defaultFollowUpCustomParts(now, zone, activeFollowUp?.remind_at);
              setCustomToday(wallClockParts(now, zone).date);
              customDateRef.current = next.date;
              customTimeRef.current = next.time;
              customTimeValidRef.current = true;
              setCustomDate(next.date);
              setCustomTime(next.time);
              setCustomError('');
              setShowCustom(true);
            }}
          >
            <span>
              <CalendarClock size={14} aria-hidden="true" /> Pick date &amp; time…
            </span>
          </button>
          {activeFollowUp && (
            <>
              <hr className="mail-follow-up-divider" />
              <button
                type="button"
                className="mail-follow-up-item"
                data-testid="mail-follow-up-mark-done"
                disabled={busy}
                onClick={handleMarkDone}
              >
                <span>
                  <Check size={14} aria-hidden="true" /> Mark done
                </span>
              </button>
              <button
                type="button"
                className="mail-follow-up-item mail-follow-up-item-danger"
                data-testid="mail-follow-up-cancel"
                disabled={busy}
                onClick={handleCancel}
              >
                <span>
                  <X size={14} aria-hidden="true" /> Cancel
                </span>
              </button>
            </>
          )}
          <div className="mail-follow-up-dialog-actions mail-follow-up-dialog-actions-spaced">
            <button type="button" className="secondary-button" onClick={modal.closeDialog}>
              Close
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
