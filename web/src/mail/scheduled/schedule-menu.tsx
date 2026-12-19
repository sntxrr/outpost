import { CalendarClock, Check, ChevronDown, Clock, X } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { DatePicker } from '../../components/ui/date-picker';
import { TimeCombobox } from '../../components/ui/time-combobox';
import { useDateTimePreferences } from '../../lib/date-time';
import { useIsPhone } from '../../lib/phone';
import type { MailFollowUpSpec } from '../compose/drafts';
import {
  customFollowUpDateTime,
  defaultFollowUpCustomParts,
  followUpPresets,
  formatFollowUpTime,
  type FollowUpPreset,
} from '../follow-ups-times';
import {
  customZonedDateTime,
  formatScheduledTime,
  timePresets,
  wallClockParts,
  type TimePreset,
} from '../time-presets';
import { PHONE_OVERLAY_CLASSES, usePhoneNativeDialog } from '../../components/ui/use-phone-native-dialog';
import './scheduled.css';

export interface FollowUpCustomPromptOptions {
  /** Minimum timestamp the picked follow-up must strictly follow (e.g., Scheduled Send deliver_at). */
  minAfter?: Date;
  /** Optional explanation shown in the dialog (e.g., why the previously armed date must move). */
  reason?: string;
  /** Called with the updated follow-up spec (or null if cleared) instead of the default onFollowUpChange. */
  onConfirm?: (spec: MailFollowUpSpec | null) => void;
}

interface ScheduleMenuProps {
  /** "split" on the composer's Send button, "reschedule" on a Scheduled view row. */
  variant: 'split' | 'reschedule';
  /** The User's time zone preference, in which the presets and custom picker work. */
  zone: string;
  /** The current scheduled time when rescheduling an existing entry. */
  currentDeliverAt?: string;
  /** Currently armed Follow-up Reminder on the open draft (Compose split button only). */
  followUp?: MailFollowUpSpec | null;
  disabled?: boolean;
  openMenuRef?: RefObject<(() => void) | null>;
  openFollowUpCustomRef?: RefObject<((options?: FollowUpCustomPromptOptions) => void) | null>;
  onSchedule: (deliverAt: Date) => void;
  onFollowUpChange?: (spec: MailFollowUpSpec | null) => void;
}

/**
 * Popover menu + custom date/time dialogs for picking when a message should
 * send and (in Compose's split button) arming an opt-in Follow-up Reminder.
 */
export function ScheduleMenu({
  variant,
  zone,
  currentDeliverAt,
  followUp = null,
  disabled = false,
  openMenuRef,
  openFollowUpCustomRef,
  onSchedule,
  onFollowUpChange,
}: ScheduleMenuProps) {
  const menuID = useId();
  const triggerID = useId();
  const isPhone = useIsPhone();
  const dateTimePrefs = useDateTimePreferences();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [phoneMenuOpen, setPhoneMenuOpen] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [fuCustomOpen, setFuCustomOpen] = useState(false);
  const [presets, setPresets] = useState<TimePreset[]>(() => timePresets(new Date(), zone));
  const [fuPresets, setFuPresets] = useState<FollowUpPreset[]>(() => followUpPresets(new Date()));
  const [customToday, setCustomToday] = useState(() => wallClockParts(new Date(), zone).date);
  const [customDate, setCustomDate] = useState('');
  const [customTime, setCustomTime] = useState('');
  const [customError, setCustomError] = useState('');
  const [customSession, setCustomSession] = useState(0);
  const customDateRef = useRef('');
  const customTimeRef = useRef('');
  const customTimeValidRef = useRef(true);
  const enterOnOpen = useRef(false);
  const submittedCustomRef = useRef(false);

  const [fuCustomMinDate, setFuCustomMinDate] = useState(() => wallClockParts(new Date(), zone).date);
  const [fuCustomDate, setFuCustomDate] = useState('');
  const [fuCustomTime, setFuCustomTime] = useState('');
  const [fuCustomError, setFuCustomError] = useState('');
  const [fuCustomReason, setFuCustomReason] = useState('');
  const [fuCustomMinAfter, setFuCustomMinAfter] = useState<Date | null>(null);
  const [fuCustomSession, setFuCustomSession] = useState(0);
  const fuCustomDateRef = useRef('');
  const fuCustomTimeRef = useRef('');
  const fuCustomTimeValidRef = useRef(true);
  const fuConfirmCallbackRef = useRef<((spec: MailFollowUpSpec | null) => void) | null>(null);
  const fuSubmittedRef = useRef(false);

  const isSplit = variant === 'split';
  const dialogTitle = isSplit ? 'Schedule send' : 'Reschedule send';
  const submitLabel = isSplit ? 'Schedule send' : 'Reschedule';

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
      const submitted = submittedCustomRef.current;
      submittedCustomRef.current = false;
      if (!submitted || !isSplit) {
        triggerRef.current?.focus();
        return;
      }
      // If submitCustom triggered a hard validation error (leaving the composer
      // open without pausing on Send checks), restore focus to the schedule trigger
      // instead of letting dialog.close() drop focus on document.body.
      queueMicrotask(() => {
        if (
          triggerRef.current?.isConnected &&
          (!document.activeElement || document.activeElement === document.body)
        ) {
          triggerRef.current.focus();
        }
      });
    },
  });

  const followUpModal = usePhoneNativeDialog({
    open: fuCustomOpen,
    desktopLightDismiss: false,
    onClose: () => {
      setFuCustomOpen(false);
      const submitted = fuSubmittedRef.current;
      fuSubmittedRef.current = false;
      fuConfirmCallbackRef.current = null;
      if (!submitted) {
        triggerRef.current?.focus();
      }
    },
  });

  const items = () => {
    const host = isPhone ? phoneMenuModal.dialogRef.current : menuRef.current;
    return Array.from(host?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
  };

  const openPhoneMenu = useCallback(() => {
    const now = new Date();
    setPresets(timePresets(now, zone));
    setFuPresets(followUpPresets(now));
    setPhoneMenuOpen(true);
    setExpanded(true);
    const dialog = phoneMenuModal.dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, [phoneMenuModal.dialogRef, zone]);

  const close = () => {
    if (phoneMenuModal.dialogRef.current?.open) {
      phoneMenuModal.closeDialog();
    }
    const menu = menuRef.current;
    if (menu?.matches(':popover-open')) menu.hidePopover();
  };

  const openFromKeyboard = () => {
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
  };

  useEffect(() => {
    if (!openMenuRef) return undefined;
    openMenuRef.current = openFromKeyboard;
    return () => {
      openMenuRef.current = null;
    };
  });

  const openFollowUpCustom = (options?: FollowUpCustomPromptOptions) => {
    close();
    const now = new Date();
    const base = options?.minAfter && options.minAfter.getTime() > now.getTime() ? options.minAfter : now;
    const initial = defaultFollowUpCustomParts(
      base,
      zone,
      options?.minAfter ? null : followUp?.remind_at ?? null,
    );
    setFuCustomMinDate(wallClockParts(base, zone).date);
    fuCustomDateRef.current = initial.date;
    fuCustomTimeRef.current = initial.time;
    fuCustomTimeValidRef.current = true;
    setFuCustomDate(initial.date);
    setFuCustomTime(initial.time);
    setFuCustomError('');
    setFuCustomReason(options?.reason ?? '');
    setFuCustomMinAfter(options?.minAfter ?? null);
    fuConfirmCallbackRef.current = options?.onConfirm ?? null;
    setFuCustomSession((n) => n + 1);
    setFuCustomOpen(true);
    followUpModal.dialogRef.current?.showModal();
  };

  useEffect(() => {
    if (!openFollowUpCustomRef) return undefined;
    openFollowUpCustomRef.current = openFollowUpCustom;
    return () => {
      openFollowUpCustomRef.current = null;
    };
  });

  const choose = (deliverAt: Date) => {
    close();
    triggerRef.current?.focus();
    onSchedule(deliverAt);
  };

  const chooseFollowUp = (spec: MailFollowUpSpec | null) => {
    close();
    triggerRef.current?.focus();
    onFollowUpChange?.(spec);
  };

  const submitFollowUpCustom = () => {
    if (!fuCustomTimeValidRef.current) return;
    const remindAt = customFollowUpDateTime(fuCustomDateRef.current, fuCustomTimeRef.current, zone);
    if (!remindAt) {
      setFuCustomError('Pick a date and time.');
      return;
    }
    if (fuCustomMinAfter && remindAt.getTime() <= fuCustomMinAfter.getTime()) {
      setFuCustomError('Pick a follow-up time after the scheduled send time.');
      return;
    }
    if (remindAt.getTime() <= Date.now()) {
      setFuCustomError('Pick a time in the future.');
      return;
    }
    const spec: MailFollowUpSpec = { remind_at: remindAt.toISOString() };
    const callback = fuConfirmCallbackRef.current;
    fuConfirmCallbackRef.current = null;
    fuSubmittedRef.current = true;
    followUpModal.closeDialog();
    if (callback) {
      callback(spec);
    } else {
      onFollowUpChange?.(spec);
    }
  };

  const clearFollowUpFromPrompt = () => {
    const callback = fuConfirmCallbackRef.current;
    fuConfirmCallbackRef.current = null;
    fuSubmittedRef.current = true;
    followUpModal.closeDialog();
    if (callback) {
      callback(null);
    } else {
      onFollowUpChange?.(null);
    }
  };

  const openCustom = () => {
    close();
    const now = new Date();
    const start = presets.find((p) => p.id === 'tomorrow')?.at ?? new Date(now.getTime() + 60 * 60 * 1000);
    const initial = wallClockParts(currentDeliverAt ? new Date(currentDeliverAt) : start, zone);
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
  };

  const submitCustom = () => {
    if (!customTimeValidRef.current) return;
    const deliverAt = customZonedDateTime(customDateRef.current, customTimeRef.current, zone);
    if (!deliverAt) {
      setCustomError('Pick a date and time.');
      return;
    }
    if (deliverAt.getTime() <= Date.now()) {
      setCustomError('Pick a time in the future.');
      return;
    }
    submittedCustomRef.current = true;
    customModal.closeDialog();
    onSchedule(deliverAt);
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      triggerRef.current?.focus();
      return;
    }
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
  };

  const menuItemsContent = (
    <div role="menu" aria-labelledby={triggerID} onKeyDown={onMenuKeyDown}>
      <p className="mail-schedule-heading">
        {currentDeliverAt
          ? `Scheduled for ${formatScheduledTime(new Date(currentDeliverAt), zone, dateTimePrefs)}`
          : 'Schedule send…'}
      </p>
      {presets.map((p) => (
        <button
          key={p.id}
          type="button"
          role="menuitem"
          className="mail-schedule-item"
          disabled={!p.at}
          onClick={() => p.at && choose(p.at)}
          onPointerMove={(event) => event.currentTarget.focus()}
        >
          <span>{p.label}</span>
          <small>{p.at ? formatScheduledTime(p.at, zone, dateTimePrefs) : p.note}</small>
        </button>
      ))}
      <button
        type="button"
        role="menuitem"
        className="mail-schedule-item"
        onClick={openCustom}
        onPointerMove={(event) => event.currentTarget.focus()}
      >
        <span>
          <CalendarClock size={14} aria-hidden="true" /> Pick a date and time…
        </span>
      </button>
      {isSplit && onFollowUpChange && (
        <>
          <hr aria-hidden="true" className="mail-schedule-sep" />
          <p className="mail-schedule-heading">Follow up if no reply…</p>
          {fuPresets.map((p) => {
            const active = followUp?.preset === p.id;
            return (
              <button
                key={p.id}
                type="button"
                role="menuitem"
                className={`mail-schedule-item${active ? ' mail-schedule-item-active' : ''}`}
                data-testid={`compose-follow-up-preset-${p.id}`}
                onClick={() => chooseFollowUp({ preset: p.id })}
                onPointerMove={(event) => event.currentTarget.focus()}
              >
                <span>
                  {active ? <Check size={14} aria-hidden="true" /> : <Clock size={14} aria-hidden="true" />}
                  {p.label}
                </span>
                <small>{formatFollowUpTime(p.remindAt, zone, dateTimePrefs)}</small>
              </button>
            );
          })}
          <button
            type="button"
            role="menuitem"
            className={`mail-schedule-item${followUp?.remind_at ? ' mail-schedule-item-active' : ''}`}
            data-testid="compose-follow-up-custom"
            onClick={() => openFollowUpCustom()}
            onPointerMove={(event) => event.currentTarget.focus()}
          >
            <span>
              <Clock size={14} aria-hidden="true" /> Pick date &amp; time…
            </span>
          </button>
          {followUp && (
            <button
              type="button"
              role="menuitem"
              className="mail-schedule-item mail-schedule-item-danger"
              data-testid="compose-follow-up-clear"
              onClick={() => chooseFollowUp(null)}
              onPointerMove={(event) => event.currentTarget.focus()}
            >
              <span>
                <X size={14} aria-hidden="true" /> Remove follow-up
              </span>
            </button>
          )}
        </>
      )}
    </div>
  );

  return (
    <>
      <button
        ref={triggerRef}
        id={triggerID}
        type="button"
        className={isSplit ? 'primary-button compose-send-split-toggle' : 'secondary-button'}
        aria-label={isSplit ? 'Schedule send' : undefined}
        title={isSplit ? 'Schedule send' : undefined}
        aria-haspopup="menu"
        aria-expanded={expanded}
        disabled={disabled}
        popoverTarget={isPhone ? undefined : menuID}
        onClick={(event) => {
          if (disabled) {
            event.preventDefault();
            return;
          }
          if (isPhone) {
            event.preventDefault();
            openPhoneMenu();
          }
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && (menuRef.current?.matches(':popover-open') || phoneMenuModal.dialogRef.current?.open)) {
            event.preventDefault();
            event.stopPropagation();
            close();
            return;
          }
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            openFromKeyboard();
          }
        }}
        data-testid={isSplit ? 'compose-schedule-send' : 'mail-scheduled-reschedule'}
      >
        {isSplit ? (
          <ChevronDown size={15} aria-hidden="true" />
        ) : (
          <>
            <CalendarClock size={14} aria-hidden="true" />
            <span>Reschedule</span>
          </>
        )}
      </button>
      {!isPhone && (
        <div
          ref={menuRef}
          id={menuID}
          popover="auto"
          className="mail-schedule-menu"
          data-placement={isSplit ? 'above' : undefined}
          onBeforeToggle={(event) => {
            if (event.newState === 'open') {
              const now = new Date();
              setPresets(timePresets(now, zone));
              setFuPresets(followUpPresets(now));
            }
          }}
          onToggle={(event) => {
            const opened = event.newState === 'open';
            setExpanded(opened);
            if (opened && enterOnOpen.current) items()[0]?.focus();
            enterOnOpen.current = false;
          }}
        >
          {menuItemsContent}
        </div>
      )}
      {isPhone && (
        <dialog
          {...phoneMenuModal.dialogProps}
          className={`mail-schedule-dialog mail-schedule-sheet ${PHONE_OVERLAY_CLASSES.sheet}`}
          aria-label={dialogTitle}
          data-testid="mail-schedule-sheet"
          onKeyDown={(event) => {
            if (event.key === 'Escape') event.stopPropagation();
          }}
        >
          <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" data-testid="mail-schedule-sheet-handle" />
          <div className="mail-schedule-sheet-body">{menuItemsContent}</div>
          <div className="mail-schedule-sheet-footer">
            <button type="button" className="secondary-button mail-schedule-sheet-cancel" onClick={close}>
              Cancel
            </button>
          </div>
        </dialog>
      )}
      <dialog
        {...customModal.dialogProps}
        className={`mail-schedule-dialog ${PHONE_OVERLAY_CLASSES.sheet}`}
        aria-labelledby={`${menuID}-custom`}
        onKeyDown={(event) => {
          if (event.key === 'Escape') event.stopPropagation();
        }}
      >
        <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" />
        <form
          key={customSession}
          method="dialog"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            submitCustom();
          }}
        >
          <h2 id={`${menuID}-custom`}>{dialogTitle}</h2>
          <div className="mail-schedule-fields">
            <div className="mail-schedule-field">
              <label id={`${menuID}-date-label`} htmlFor={`${menuID}-date`}>Date</label>
              <DatePicker
                id={`${menuID}-date`}
                label="Date"
                labelledBy={`${menuID}-date-label`}
                value={customDate}
                today={customToday}
                min={customToday}
                dateFormat={dateTimePrefs.dateFormat}
                weekStart={dateTimePrefs.weekStart}
                size="compact"
                invalid={Boolean(customError)}
                describedBy={customError ? `${menuID}-zone ${menuID}-error` : `${menuID}-zone`}
                testID="mail-schedule-custom-date"
                onChange={(nextDate) => {
                  customDateRef.current = nextDate;
                  setCustomDate(nextDate);
                  setCustomError('');
                }}
              />
            </div>
            <div className="mail-schedule-field">
              <label htmlFor={`${menuID}-time`}>Time</label>
              <TimeCombobox
                id={`${menuID}-time`}
                popupLabel="Schedule time options"
                value={customTime}
                timeFormat={dateTimePrefs.timeFormat}
                stepMinutes={30}
                required
                size="compact"
                invalid={Boolean(customError)}
                describedBy={customError ? `${menuID}-zone ${menuID}-error` : `${menuID}-zone`}
                testID="mail-schedule-custom-time"
                onValidityChange={(valid) => {
                  customTimeValidRef.current = valid;
                  if (!valid) setCustomError('');
                }}
                onChange={(nextTime) => {
                  customTimeRef.current = nextTime;
                  setCustomTime(nextTime);
                  setCustomError('');
                }}
              />
            </div>
          </div>
          <p id={`${menuID}-zone`} className="mail-schedule-zone">
            Times are in {zone.replaceAll('_', ' ')}.
          </p>
          <p id={`${menuID}-error`} className="mail-schedule-error" role="alert">
            {customError}
          </p>
          <div className="mail-schedule-dialog-actions">
            <button type="button" className="secondary-button" onClick={customModal.closeDialog}>
              Cancel
            </button>
            <button type="submit" className="primary-button">
              {submitLabel}
            </button>
          </div>
        </form>
      </dialog>
      {isSplit && onFollowUpChange && (
        <dialog
          {...followUpModal.dialogProps}
          className={`mail-schedule-dialog ${PHONE_OVERLAY_CLASSES.sheet}`}
          data-testid="compose-follow-up-dialog"
          aria-labelledby={`${menuID}-fu-custom`}
          onKeyDown={(event) => {
            if (event.key === 'Escape') event.stopPropagation();
          }}
        >
          <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" />
          <form
            key={fuCustomSession}
            method="dialog"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              submitFollowUpCustom();
            }}
          >
            <h2 id={`${menuID}-fu-custom`}>Follow up if no reply</h2>
            {fuCustomReason && (
              <p className="mail-schedule-reason" role="status" data-testid="compose-follow-up-dialog-reason">
                {fuCustomReason}
              </p>
            )}
            <div className="mail-schedule-fields">
              <div className="mail-schedule-field">
                <label id={`${menuID}-fu-date-label`} htmlFor={`${menuID}-fu-date`}>Date</label>
                <DatePicker
                  id={`${menuID}-fu-date`}
                  label="Date"
                  labelledBy={`${menuID}-fu-date-label`}
                  value={fuCustomDate}
                  today={fuCustomMinDate}
                  min={fuCustomMinDate}
                  dateFormat={dateTimePrefs.dateFormat}
                  weekStart={dateTimePrefs.weekStart}
                  size="compact"
                  invalid={Boolean(fuCustomError)}
                  describedBy={fuCustomError ? `${menuID}-fu-zone ${menuID}-fu-error` : `${menuID}-fu-zone`}
                  testID="compose-follow-up-custom-date"
                  onChange={(nextDate) => {
                    fuCustomDateRef.current = nextDate;
                    setFuCustomDate(nextDate);
                    setFuCustomError('');
                  }}
                />
              </div>
              <div className="mail-schedule-field">
                <label htmlFor={`${menuID}-fu-time`}>Time</label>
                <TimeCombobox
                  id={`${menuID}-fu-time`}
                  popupLabel="Follow-up time options"
                  value={fuCustomTime}
                  timeFormat={dateTimePrefs.timeFormat}
                  stepMinutes={30}
                  required
                  size="compact"
                  invalid={Boolean(fuCustomError)}
                  describedBy={fuCustomError ? `${menuID}-fu-zone ${menuID}-fu-error` : `${menuID}-fu-zone`}
                  testID="compose-follow-up-custom-time"
                  onValidityChange={(valid) => {
                    fuCustomTimeValidRef.current = valid;
                    if (!valid) setFuCustomError('');
                  }}
                  onChange={(nextTime) => {
                    fuCustomTimeRef.current = nextTime;
                    setFuCustomTime(nextTime);
                    setFuCustomError('');
                  }}
                />
              </div>
            </div>
            <p id={`${menuID}-fu-zone`} className="mail-schedule-zone">
              Times are in {zone.replaceAll('_', ' ')}.
            </p>
            <p id={`${menuID}-fu-error`} className="mail-schedule-error" role="alert">
              {fuCustomError}
            </p>
            <div className="mail-schedule-dialog-actions">
              {(fuCustomMinAfter || fuCustomReason) && (
                <button
                  type="button"
                  className="secondary-button"
                  data-testid="compose-follow-up-clear-and-continue"
                  onClick={clearFollowUpFromPrompt}
                >
                  Clear follow-up
                </button>
              )}
              <button type="button" className="secondary-button" onClick={followUpModal.closeDialog}>
                Cancel
              </button>
              <button type="submit" className="primary-button" data-testid="compose-follow-up-submit">
                {fuCustomMinAfter ? 'Update & schedule' : fuCustomReason ? 'Update & send' : 'Set follow-up'}
              </button>
            </div>
          </form>
        </dialog>
      )}
    </>
  );
}
