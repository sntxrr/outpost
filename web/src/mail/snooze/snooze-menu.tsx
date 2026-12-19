import { AlarmClockOff, CalendarClock, Clock } from 'lucide-react';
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
import {
  customWakeDateTime,
  formatWakeAt,
  snoozePresets,
  wallClockParts,
  type SnoozePreset,
} from './snooze-times';
import { IconButton } from '../../components/ui/icon-button';
import { useDateTimePreferences } from '../../lib/date-time';
import { useIsPhone } from '../../lib/phone';
import { PHONE_OVERLAY_CLASSES, usePhoneNativeDialog } from '../../components/ui/use-phone-native-dialog';
import './snooze.css';

const SnoozeCustomForm = lazy(() =>
  import('./snooze-custom-form').then((mod) => ({ default: mod.SnoozeCustomForm })),
);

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
  const isPhone = useIsPhone();
  const dateTimePrefs = useDateTimePreferences();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [phoneMenuOpen, setPhoneMenuOpen] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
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

  const items = () => {
    const host = isPhone ? phoneMenuModal.dialogRef.current : menuRef.current;
    return Array.from(host?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
  };

  const openPhoneMenu = useCallback(() => {
    setPresets(snoozePresets(new Date(), zone));
    setPhoneMenuOpen(true);
    setExpanded(true);
    const dialog = phoneMenuModal.dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, [phoneMenuModal.dialogRef, zone]);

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
  }, [isPhone, openPhoneMenu, phoneMenuModal.dialogRef]);
  useImperativeHandle(ref, () => ({ open }), [open]);

  const close = () => {
    if (phoneMenuModal.dialogRef.current?.open) {
      phoneMenuModal.closeDialog();
    }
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
    setCustomOpen(true);
    customModal.dialogRef.current?.showModal();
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
    customModal.closeDialog();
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

  const menuItemsContent = (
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
  );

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
        popoverTarget={isPhone ? undefined : menuID}
        onClick={(event) => {
          if (pending) {
            event.preventDefault();
            return;
          }
          if (isPhone) {
            event.preventDefault();
            openPhoneMenu();
          }
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            open();
          }
        }}
        data-testid={`mail-snooze-${variant}`}
      />
      {!isPhone && (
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
          {menuItemsContent}
        </div>
      )}
      {isPhone && (
        <dialog
          {...phoneMenuModal.dialogProps}
          className={`mail-snooze-dialog mail-snooze-sheet ${PHONE_OVERLAY_CLASSES.sheet}`}
          aria-label="Snooze"
          data-testid="mail-snooze-sheet"
          onKeyDown={(event) => {
            if (event.key === 'Escape') event.stopPropagation();
          }}
        >
          <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" data-testid="mail-snooze-sheet-handle" />
          <div className="mail-snooze-sheet-body">{menuItemsContent}</div>
          <div className="mail-snooze-sheet-footer">
            <button type="button" className="secondary-button mail-snooze-sheet-cancel" onClick={close}>
              Cancel
            </button>
          </div>
        </dialog>
      )}
      <dialog
        {...customModal.dialogProps}
        className={`mail-snooze-dialog ${PHONE_OVERLAY_CLASSES.sheet}`}
        aria-labelledby={`${menuID}-custom`}
        onKeyDown={(event) => {
          if (event.key === 'Escape') event.stopPropagation();
        }}
      >
        <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" />
        {customSession > 0 && (
          <Suspense fallback={null}>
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
              onCancel={customModal.closeDialog}
            />
          </Suspense>
        )}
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

  const modal = usePhoneNativeDialog({
    open: true,
    dirty: showCustom ? undefined : false,
    desktopLightDismiss: false,
    onClose,
  });

  useEffect(() => {
    const dialog = modal.dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, [modal.dialogRef]);

  const choose = (wakeAt: Date) => {
    modal.closeDialog();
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
      {...modal.dialogProps}
      className={`mail-snooze-dialog ${PHONE_OVERLAY_CLASSES.sheet}`}
      aria-labelledby={titleID}
      data-testid="mail-snooze-dialog"
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
      onCancel={(event) => {
        event.preventDefault();
        modal.closeDialog();
      }}
    >
      <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" data-testid="mail-snooze-dialog-handle" />
      {showCustom ? (
        <Suspense fallback={null}>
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
            onCancel={modal.closeDialog}
          />
        </Suspense>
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
                modal.closeDialog();
                onUnsnooze();
              }}
            >
              <span>
                <AlarmClockOff size={14} aria-hidden="true" /> Unsnooze now
              </span>
            </button>
          )}
          <div className="mail-snooze-dialog-actions pt-2">
            <button type="button" className="secondary-button" onClick={modal.closeDialog}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
