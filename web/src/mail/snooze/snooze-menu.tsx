import { AlarmClockOff, CalendarClock, Clock } from 'lucide-react';
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import {
  customWakeDateTime,
  formatWakeAt,
  snoozePresets,
  wallClockParts,
  type SnoozePreset,
} from './snooze-times';
import { DatePicker } from '../../components/ui/date-picker';
import { IconButton } from '../../components/ui/icon-button';
import { TimeCombobox } from '../../components/ui/time-combobox';
import { useDateTimePreferences } from '../../lib/date-time';
import './snooze.css';

interface SnoozeCustomFormProps {
  idPrefix: string;
  titleID: string;
  zone: string;
  today: string;
  date: string;
  time: string;
  error: string;
  onDateChange: (nextDate: string) => void;
  onTimeChange: (nextTime: string) => void;
  onTimeValidityChange: (valid: boolean) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

function SnoozeCustomForm({
  idPrefix,
  titleID,
  zone,
  today,
  date,
  time,
  error,
  onDateChange,
  onTimeChange,
  onTimeValidityChange,
  onSubmit,
  onCancel,
}: SnoozeCustomFormProps) {
  const dateTimePrefs = useDateTimePreferences();
  const describedBy = error ? `${idPrefix}-zone ${idPrefix}-error` : `${idPrefix}-zone`;

  return (
    <form
      method="dialog"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <h2 id={titleID}>Snooze until</h2>
      <div className="mail-snooze-fields">
        <div className="mail-snooze-field">
          <label id={`${idPrefix}-date-label`} htmlFor={`${idPrefix}-date`}>Date</label>
          <DatePicker
            id={`${idPrefix}-date`}
            label="Date"
            labelledBy={`${idPrefix}-date-label`}
            value={date}
            today={today}
            min={today}
            dateFormat={dateTimePrefs.dateFormat}
            weekStart={dateTimePrefs.weekStart}
            size="compact"
            invalid={Boolean(error)}
            describedBy={describedBy}
            testID="mail-snooze-custom-date"
            onChange={onDateChange}
          />
        </div>
        <div className="mail-snooze-field">
          <label htmlFor={`${idPrefix}-time`}>Time</label>
          <TimeCombobox
            id={`${idPrefix}-time`}
            popupLabel="Snooze time options"
            value={time}
            timeFormat={dateTimePrefs.timeFormat}
            stepMinutes={30}
            required
            size="compact"
            invalid={Boolean(error)}
            describedBy={describedBy}
            testID="mail-snooze-custom-time"
            onValidityChange={(valid) => onTimeValidityChange(valid)}
            onChange={onTimeChange}
          />
        </div>
      </div>
      <p id={`${idPrefix}-zone`} className="mail-snooze-zone">
        Times are in {zone.replaceAll('_', ' ')}.
      </p>
      <p id={`${idPrefix}-error`} className="mail-snooze-error" role="alert">
        {error}
      </p>
      <div className="mail-snooze-dialog-actions">
        <button type="button" className="secondary-button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary-button">
          Snooze
        </button>
      </div>
    </form>
  );
}

export interface SnoozeMenuHandle {
  /** Opens the menu with its first choice focused, as the B shortcut does. */
  open: () => void;
}

interface SnoozeMenuProps {
  /** "icon" in the bulk bar, "toolbar" in the reader. */
  variant: 'icon' | 'toolbar';
  /** The User's Snooze key, shown in the tooltip. */
  shortcut?: string;
  /** The User's time zone preference, in which the presets are worked out. */
  zone: string;
  /** The current wake time, when the rows are already snoozed. */
  snoozedUntil?: string;
  /** Offers Unsnooze, which brings the mail back to the Inbox now. */
  canUnsnooze?: boolean;
  pending?: boolean;
  onSnooze: (wakeAt: Date) => void;
  onUnsnooze?: () => void;
}

/**
 * The Snooze button and its menu: Later today, Tomorrow, Next week and a
 * custom time, each showing when the mail comes back.
 */
export const SnoozeMenu = forwardRef<SnoozeMenuHandle, SnoozeMenuProps>(function SnoozeMenu(
  { variant, shortcut, zone, snoozedUntil, canUnsnooze = false, pending = false, onSnooze, onUnsnooze },
  ref,
) {
  const menuID = useId();
  const triggerID = useId();
  const dateTimePrefs = useDateTimePreferences();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  // Worked out when the menu opens, so the times shown are current.
  const [presets, setPresets] = useState<SnoozePreset[]>(() => snoozePresets(new Date(), zone));
  const [customToday, setCustomToday] = useState(() => wallClockParts(new Date(), zone).date);
  const [customDate, setCustomDate] = useState('');
  const [customTime, setCustomTime] = useState('');
  const [customError, setCustomError] = useState('');
  const [customSession, setCustomSession] = useState(0);
  const customDateRef = useRef('');
  const customTimeRef = useRef('');
  const customTimeValidRef = useRef(true);
  const enterOnOpen = useRef(false);

  const items = () => Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);

  const open = useCallback(() => {
    const menu = menuRef.current;
    if (!menu || menu.matches(':popover-open')) {
      items()[0]?.focus();
      return;
    }
    enterOnOpen.current = true;
    triggerRef.current?.click();
  }, []);
  useImperativeHandle(ref, () => ({ open }), [open]);

  const close = () => {
    const menu = menuRef.current;
    if (menu?.matches(':popover-open')) menu.hidePopover();
  };

  const choose = (wakeAt: Date) => {
    close();
    triggerRef.current?.focus();
    onSnooze(wakeAt);
  };

  const openCustom = () => {
    close();
    const now = new Date();
    const start = presets.find((p) => p.id === 'tomorrow')?.wakeAt ?? new Date(now.getTime() + 60 * 60 * 1000);
    const initial = wallClockParts(snoozedUntil ? new Date(snoozedUntil) : start, zone);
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
    const wakeAt = customWakeDateTime(customDateRef.current, customTimeRef.current, zone);
    if (!wakeAt) {
      setCustomError('Pick a date and time.');
      return;
    }
    if (wakeAt.getTime() <= Date.now()) {
      setCustomError('Pick a time in the future.');
      return;
    }
    dialogRef.current?.close();
    onSnooze(wakeAt);
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const list = items();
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

  return (
    <>
      <IconButton
        ref={triggerRef}
        id={triggerID}
        icon={Clock}
        label="Snooze"
        shortcut={shortcut}
        aria-haspopup="menu"
        aria-expanded={expanded}
        aria-disabled={pending || undefined}
        popoverTarget={menuID}
        onClick={(event) => {
          if (pending) event.preventDefault();
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            open();
          }
        }}
        data-testid={`mail-snooze-${variant}`}
      />
      <div
        ref={menuRef}
        id={menuID}
        popover="auto"
        className="mail-snooze-menu"
        onBeforeToggle={(event) => {
          if (event.newState === 'open') setPresets(snoozePresets(new Date(), zone));
        }}
        onToggle={(event) => {
          const opened = event.newState === 'open';
          setExpanded(opened);
          if (opened && enterOnOpen.current) items()[0]?.focus();
          enterOnOpen.current = false;
        }}
      >
        <div role="menu" aria-labelledby={triggerID} onKeyDown={onMenuKeyDown}>
          {snoozedUntil ? (
            <p className="mail-snooze-current">Snoozed until {formatWakeAt(new Date(snoozedUntil), zone, dateTimePrefs)}</p>
          ) : (
            <p className="mail-snooze-current">Snooze until…</p>
          )}
          {presets.map((p) => (
            <button
              key={p.id}
              type="button"
              role="menuitem"
              className="mail-snooze-item"
              disabled={!p.wakeAt}
              onClick={() => p.wakeAt && choose(p.wakeAt)}
              onPointerMove={(event) => event.currentTarget.focus()}
            >
              <span>{p.label}</span>
              <small>{p.wakeAt ? formatWakeAt(p.wakeAt, zone, dateTimePrefs) : p.note}</small>
            </button>
          ))}
          <button
            type="button"
            role="menuitem"
            className="mail-snooze-item"
            onClick={openCustom}
            onPointerMove={(event) => event.currentTarget.focus()}
          >
            <span>
              <CalendarClock size={14} aria-hidden="true" /> Pick a date and time…
            </span>
          </button>
          {canUnsnooze && onUnsnooze ? (
            <button
              type="button"
              role="menuitem"
              className="mail-snooze-item"
              onClick={() => {
                close();
                triggerRef.current?.focus();
                onUnsnooze();
              }}
              onPointerMove={(event) => event.currentTarget.focus()}
            >
              <span>
                <AlarmClockOff size={14} aria-hidden="true" /> Unsnooze now
              </span>
            </button>
          ) : null}
        </div>
      </div>
      <dialog
        ref={dialogRef}
        className="mail-snooze-dialog"
        aria-labelledby={`${menuID}-custom`}
        onKeyDown={(event) => {
          if (event.key === 'Escape') event.stopPropagation();
        }}
        onClose={() => triggerRef.current?.focus()}
      >
        <SnoozeCustomForm
          key={customSession}
          idPrefix={menuID}
          titleID={`${menuID}-custom`}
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
          onCancel={() => dialogRef.current?.close()}
        />
      </dialog>
    </>
  );
});

/**
 * Standalone modal Snooze picker dialog used from the right-click context menu
 * (and keyboard shortcut when no toolbar Snooze trigger is mounted).
 */
export function SnoozePickerDialog({
  zone,
  snoozedUntil,
  canUnsnooze = false,
  onSnooze,
  onUnsnooze,
  onClose,
}: {
  zone: string;
  snoozedUntil?: string;
  canUnsnooze?: boolean;
  onSnooze: (wakeAt: Date) => void;
  onUnsnooze?: () => void;
  onClose: () => void;
}) {
  const titleID = useId();
  const dateTimePrefs = useDateTimePreferences();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [presets] = useState<SnoozePreset[]>(() => snoozePresets(new Date(), zone));
  const [showCustom, setShowCustom] = useState(false);
  const [customToday, setCustomToday] = useState(() => wallClockParts(new Date(), zone).date);
  const initialCustom = (() => {
    const now = new Date();
    const start = presets.find((p) => p.id === 'tomorrow')?.wakeAt ?? new Date(now.getTime() + 60 * 60 * 1000);
    return wallClockParts(snoozedUntil ? new Date(snoozedUntil) : start, zone);
  })();
  const [customDate, setCustomDate] = useState(initialCustom.date);
  const [customTime, setCustomTime] = useState(initialCustom.time);
  const [customError, setCustomError] = useState('');
  const customDateRef = useRef(initialCustom.date);
  const customTimeRef = useRef(initialCustom.time);
  const customTimeValidRef = useRef(true);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  const choose = (wakeAt: Date) => {
    dialogRef.current?.close();
    onSnooze(wakeAt);
  };

  const submitCustom = () => {
    if (!customTimeValidRef.current) return;
    const wakeAt = customWakeDateTime(customDateRef.current, customTimeRef.current, zone);
    if (!wakeAt) {
      setCustomError('Pick a date and time.');
      return;
    }
    if (wakeAt.getTime() <= Date.now()) {
      setCustomError('Pick a time in the future.');
      return;
    }
    choose(wakeAt);
  };

  return (
    <dialog
      ref={dialogRef}
      className="mail-snooze-dialog"
      aria-labelledby={titleID}
      data-testid="mail-snooze-dialog"
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClose={onClose}
    >
      {showCustom ? (
        <SnoozeCustomForm
          idPrefix={titleID}
          titleID={titleID}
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
          onCancel={onClose}
        />
      ) : (
        <div className="grid gap-1">
          <h2 id={titleID} className="mail-snooze-current">
            {snoozedUntil ? `Snoozed until ${formatWakeAt(new Date(snoozedUntil), zone, dateTimePrefs)}` : 'Snooze until…'}
          </h2>
          {presets.map((p) => (
            <button
              key={p.id}
              type="button"
              className="mail-snooze-item"
              disabled={!p.wakeAt}
              onClick={() => p.wakeAt && choose(p.wakeAt)}
            >
              <span>{p.label}</span>
              <small>{p.wakeAt ? formatWakeAt(p.wakeAt, zone, dateTimePrefs) : p.note}</small>
            </button>
          ))}
          <button
            type="button"
            className="mail-snooze-item"
            onClick={() => {
              const now = new Date();
              const start = presets.find((p) => p.id === 'tomorrow')?.wakeAt ?? new Date(now.getTime() + 60 * 60 * 1000);
              const next = wallClockParts(snoozedUntil ? new Date(snoozedUntil) : start, zone);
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
              <CalendarClock size={14} aria-hidden="true" /> Pick a date and time…
            </span>
          </button>
          {canUnsnooze && onUnsnooze && (
            <button
              type="button"
              className="mail-snooze-item"
              onClick={() => {
                dialogRef.current?.close();
                onUnsnooze();
              }}
            >
              <span>
                <AlarmClockOff size={14} aria-hidden="true" /> Unsnooze now
              </span>
            </button>
          )}
          <div className="mail-snooze-dialog-actions pt-2">
            <button type="button" className="secondary-button" onClick={onClose}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
