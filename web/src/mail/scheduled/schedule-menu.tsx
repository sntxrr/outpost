import { CalendarClock, ChevronDown } from 'lucide-react';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { DatePicker } from '../../components/ui/date-picker';
import { TimeCombobox } from '../../components/ui/time-combobox';
import { useDateTimePreferences } from '../../lib/date-time';
import {
  customZonedDateTime,
  formatScheduledTime,
  timePresets,
  wallClockParts,
  type TimePreset,
} from '../time-presets';
import './scheduled.css';

interface ScheduleMenuProps {
  /** "split" on the composer's Send button, "reschedule" on a Scheduled view row. */
  variant: 'split' | 'reschedule';
  /** The User's time zone preference, in which the presets and custom picker work. */
  zone: string;
  /** The current scheduled time when rescheduling an existing entry. */
  currentDeliverAt?: string;
  disabled?: boolean;
  openMenuRef?: RefObject<(() => void) | null>;
  onSchedule: (deliverAt: Date) => void;
}

/**
 * Popover menu + custom date/time dialog for picking when a message should send.
 * Reuses the same Later today / Tomorrow / Next week / custom time logic as Snooze.
 */
export function ScheduleMenu({
  variant,
  zone,
  currentDeliverAt,
  disabled = false,
  openMenuRef,
  onSchedule,
}: ScheduleMenuProps) {
  const menuID = useId();
  const triggerID = useId();
  const dateTimePrefs = useDateTimePreferences();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [presets, setPresets] = useState<TimePreset[]>(() => timePresets(new Date(), zone));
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

  const items = () =>
    Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);

  const close = () => {
    const menu = menuRef.current;
    if (menu?.matches(':popover-open')) menu.hidePopover();
  };

  const openFromKeyboard = () => {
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

  const choose = (deliverAt: Date) => {
    close();
    triggerRef.current?.focus();
    onSchedule(deliverAt);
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
    dialogRef.current?.showModal();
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
    dialogRef.current?.close();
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

  const isSplit = variant === 'split';
  const dialogTitle = isSplit ? 'Schedule send' : 'Reschedule send';
  const submitLabel = isSplit ? 'Schedule send' : 'Reschedule';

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
        popoverTarget={menuID}
        onClick={(event) => {
          if (disabled) event.preventDefault();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && menuRef.current?.matches(':popover-open')) {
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
      <div
        ref={menuRef}
        id={menuID}
        popover="auto"
        className="mail-schedule-menu"
        data-placement={isSplit ? 'above' : undefined}
        onBeforeToggle={(event) => {
          if (event.newState === 'open') setPresets(timePresets(new Date(), zone));
        }}
        onToggle={(event) => {
          const opened = event.newState === 'open';
          setExpanded(opened);
          if (opened && enterOnOpen.current) items()[0]?.focus();
          enterOnOpen.current = false;
        }}
      >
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
        </div>
      </div>
      <dialog
        ref={dialogRef}
        className="mail-schedule-dialog"
        aria-labelledby={`${menuID}-custom`}
        onKeyDown={(event) => {
          if (event.key === 'Escape') event.stopPropagation();
        }}
        onClose={() => {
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
        }}
      >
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
            <button type="button" className="secondary-button" onClick={() => dialogRef.current?.close()}>
              Cancel
            </button>
            <button type="submit" className="primary-button">
              {submitLabel}
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}
