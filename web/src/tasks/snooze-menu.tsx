import { Menu as BaseMenu } from '@base-ui/react/menu';
import { CalendarClock, ChevronRight, X } from 'lucide-react';
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from 'react';
import { addDays, addMonths, type TimeFormat, type WeekStart } from '../calendar/dates';
import { MiniMonth } from '../components/ui/mini-month';
import { parseClockTime, startSuggestions } from '../calendar/quick-time';
import {
  formatWeekdayDate,
  getDateTimePreferences,
  subscribeDateTimePreferences,
  toWallClock,
  type DateFormat,
} from '../lib/date-time';
import { formatTaskTime, hhmmToMinutes, minutesToHHMM } from './api/format';
import type { Task } from './api/types';
import './dialog/dialog.css';
import './tasks.css';

export type TaskSnoozePresetID =
  | 'later_today'
  | 'tomorrow'
  | 'in_3_days'
  | 'next_week'
  | 'in_2_weeks'
  | 'next_month';

export interface TaskSnoozePreset {
  id: TaskSnoozePresetID;
  label: string;
  dueDate: string | null;
  /** Defined only when this preset explicitly changes due_time (e.g. Later today). */
  dueTime?: string;
  hint: string;
  disabled?: boolean;
}

const LATER_TODAY_LAST_HOUR = 21;

function nextMondayDate(todayISO: string): string {
  const [y, m, d] = todayISO.split('-').map(Number);
  if (!y || !m || !d) return addDays(todayISO, 7);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  // Always 1..7 days ahead so on a Monday it lands on the Monday after.
  const toMonday = ((8 - weekday) % 7) || 7;
  return addDays(todayISO, toMonday);
}

function localTimeParts(now: Date, timeZone: string): { date: string; hour: number; minute: number; second: number } {
  const wall = toWallClock(now, { timezone: timeZone });
  if (wall) {
    return {
      date: wall.slice(0, 10),
      hour: Number(wall.slice(11, 13)),
      minute: Number(wall.slice(14, 16)),
      second: Number(wall.slice(17, 19)),
    };
  }
  return {
    date: now.toISOString().slice(0, 10),
    hour: now.getUTCHours(),
    minute: now.getUTCMinutes(),
    second: now.getUTCSeconds(),
  };
}

function formatPresetHint(
  isoDate: string,
  dueTime: string | undefined,
  timeFormat: TimeFormat,
  dateFormat?: DateFormat,
): string {
  const datePart = formatWeekdayDate(
    isoDate,
    dateFormat ? { dateFormat } : undefined,
    { weekday: 'short', month: 'short' },
  );
  if (!dueTime) return datePart;
  return `${datePart}, ${formatTaskTime(dueTime, timeFormat)}`;
}

/**
 * Builds the Snooze preset options for a Task in the User's timezone:
 * Later today (only when timed), Tomorrow, In 3 days, Next week (Monday),
 * In 2 weeks, and Next month.
 */
export function buildTaskSnoozePresets({
  today,
  now = new Date(),
  timezone,
  timeFormat = '12h',
  dateFormat,
  taskDueDate,
  taskDueTime,
}: {
  today: string;
  now?: Date;
  timezone: string;
  timeFormat?: TimeFormat;
  dateFormat?: DateFormat;
  taskDueDate?: string;
  taskDueTime?: string;
}): TaskSnoozePreset[] {
  const presets: TaskSnoozePreset[] = [];

  if (taskDueTime) {
    const localNow = localTimeParts(now, timezone);
    const localLater = localTimeParts(new Date(now.getTime() + 3 * 60 * 60 * 1000), timezone);
    const roundUp = localLater.minute > 0 || localLater.second > 0 ? 1 : 0;
    const baseHour = localLater.hour + roundUp;
    const sameDay = localLater.date === localNow.date && localNow.date === today;
    const pastEveningCutoff = !sameDay || baseHour > LATER_TODAY_LAST_HOUR;

    let targetHour = baseHour;
    if (!pastEveningCutoff && taskDueDate === today) {
      const taskMins = hhmmToMinutes(taskDueTime);
      if (taskMins !== undefined && targetHour * 60 <= taskMins) {
        targetHour = Math.floor(taskMins / 60) + 1;
      }
    }

    if (!pastEveningCutoff && targetHour <= LATER_TODAY_LAST_HOUR) {
      const hhmm = minutesToHHMM(targetHour * 60);
      presets.push({
        id: 'later_today',
        label: 'Later today',
        dueDate: today,
        dueTime: hhmm,
        hint: formatTaskTime(hhmm, timeFormat),
      });
    } else {
      presets.push({
        id: 'later_today',
        label: 'Later today',
        dueDate: null,
        hint: pastEveningCutoff
          ? `Not offered after ${formatTaskTime('18:00', timeFormat)}`
          : 'Due late today',
        disabled: true,
      });
    }
  }

  const tomorrow = addDays(today, 1);
  const in3Days = addDays(today, 3);
  const nextWeek = nextMondayDate(today);
  const in2Weeks = addDays(today, 14);
  const nextMonth = addMonths(today, 1);

  presets.push(
    {
      id: 'tomorrow',
      label: 'Tomorrow',
      dueDate: tomorrow,
      hint: formatPresetHint(tomorrow, taskDueTime, timeFormat, dateFormat),
    },
    {
      id: 'in_3_days',
      label: 'In 3 days',
      dueDate: in3Days,
      hint: formatPresetHint(in3Days, taskDueTime, timeFormat, dateFormat),
    },
    {
      id: 'next_week',
      label: 'Next week',
      dueDate: nextWeek,
      hint: formatPresetHint(nextWeek, taskDueTime, timeFormat, dateFormat),
    },
    {
      id: 'in_2_weeks',
      label: 'In 2 weeks',
      dueDate: in2Weeks,
      hint: formatPresetHint(in2Weeks, taskDueTime, timeFormat, dateFormat),
    },
    {
      id: 'next_month',
      label: 'Next month',
      dueDate: nextMonth,
      hint: formatPresetHint(nextMonth, taskDueTime, timeFormat, dateFormat),
    },
  );

  return presets;
}

export interface TaskSnoozeSubmenuProps {
  task: Task;
  today: string;
  timezone: string;
  timeFormat: TimeFormat;
  portalContainer?: HTMLElement | null;
  onSnooze: (dueDate: string, dueTime?: string) => void;
  onPickDate: () => void;
}

/**
 * Shared `Snooze ▸` submenu rendered inside both the Card/row right-click menu
 * and the Task dialog `⋯` menu.
 */
export function TaskSnoozeSubmenu({
  task,
  today,
  timezone,
  timeFormat,
  portalContainer,
  onSnooze,
  onPickDate,
}: TaskSnoozeSubmenuProps) {
  const { dateFormat } = useSyncExternalStore(
    subscribeDateTimePreferences,
    getDateTimePreferences,
    getDateTimePreferences,
  );
  const presets = useMemo(
    () =>
      buildTaskSnoozePresets({
        today,
        timezone,
        timeFormat,
        dateFormat,
        taskDueDate: task.due_date,
        taskDueTime: task.due_time,
      }),
    [dateFormat, task.due_date, task.due_time, timeFormat, timezone, today],
  );

  return (
    <BaseMenu.SubmenuRoot>
      <BaseMenu.SubmenuTrigger
        className="menu-item tasks-submenu-trigger"
        data-testid="tasks-snooze-submenu-trigger"
      >
        <span>Snooze</span>
        <ChevronRight size={14} aria-hidden="true" />
      </BaseMenu.SubmenuTrigger>
      <BaseMenu.Portal container={portalContainer ?? undefined}>
        <BaseMenu.Positioner side="right" align="start" sideOffset={4} className="menu-positioner">
          <BaseMenu.Popup
            className="menu-popup tasks-snooze-submenu"
            aria-label="Snooze until"
            data-testid="tasks-snooze-submenu"
          >
            {presets.map((preset) => (
              <BaseMenu.Item
                key={preset.id}
                className="menu-item tasks-snooze-menu-item"
                disabled={preset.disabled || !preset.dueDate}
                data-testid={`tasks-snooze-preset-${preset.id}`}
                onClick={() => {
                  if (preset.dueDate) {
                    onSnooze(preset.dueDate, preset.dueTime);
                  }
                }}
              >
                <span>{preset.label}</span>
                <span className="tasks-snooze-hint">{preset.hint}</span>
              </BaseMenu.Item>
            ))}
            <BaseMenu.Separator className="menu-separator" />
            <BaseMenu.Item
              className="menu-item"
              data-testid="tasks-snooze-pick-date"
              onClick={onPickDate}
            >
              <CalendarClock size={14} aria-hidden="true" />
              <span>Pick a date…</span>
            </BaseMenu.Item>
          </BaseMenu.Popup>
        </BaseMenu.Positioner>
      </BaseMenu.Portal>
    </BaseMenu.SubmenuRoot>
  );
}

export interface TaskSnoozeDialogProps {
  task: Task;
  initialMode: 'presets' | 'custom';
  today: string;
  timezone: string;
  weekStart: WeekStart;
  timeFormat: TimeFormat;
  pending?: boolean;
  onSnooze: (dueDate: string, dueTime?: string) => void;
  onClose: () => void;
}

/**
 * Modal Snooze picker opened by pressing `b` (presets list) or choosing
 * "Pick a date…" (MiniMonth + quick time entry). Uses native `<dialog>.showModal()`
 * so it stacks cleanly above both the Board and an open Task dialog.
 */
export function TaskSnoozeDialog({
  task,
  initialMode,
  today,
  timezone,
  weekStart,
  timeFormat,
  pending = false,
  onSnooze,
  onClose,
}: TaskSnoozeDialogProps) {
  const titleID = useId();
  const timeListID = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const pressedOutsideRef = useRef(false);

  const [mode, setMode] = useState<'presets' | 'custom'>(initialMode);
  const [pickedDate, setPickedDate] = useState<string>(() => task.due_date || addDays(today, 1));
  const [timeText, setTimeText] = useState<string>(() =>
    task.due_time ? formatTaskTime(task.due_time, timeFormat) : '',
  );
  const [timeError, setTimeError] = useState('');

  const { dateFormat } = useSyncExternalStore(
    subscribeDateTimePreferences,
    getDateTimePreferences,
    getDateTimePreferences,
  );
  const presets = useMemo(
    () =>
      buildTaskSnoozePresets({
        today,
        timezone,
        timeFormat,
        dateFormat,
        taskDueDate: task.due_date,
        taskDueTime: task.due_time,
      }),
    [dateFormat, task.due_date, task.due_time, timeFormat, timezone, today],
  );
  const timeOptions = useMemo(() => startSuggestions(timeFormat), [timeFormat]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
    }
  }, []);

  useEffect(() => {
    if (mode !== 'presets') return;
    const firstEnabled = listRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)');
    firstEnabled?.focus();
  }, [mode]);

  const handlePresetListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(
      listRef.current?.querySelectorAll<HTMLButtonElement>('[data-snooze-option]:not(:disabled)') ?? [],
    );
    if (buttons.length === 0) return;
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    if (event.key === 'ArrowDown' || event.key === 'j') next = (idx + 1) % buttons.length;
    else if (event.key === 'ArrowUp' || event.key === 'k') next = (idx - 1 + buttons.length) % buttons.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = buttons.length - 1;
    if (next >= 0) {
      event.preventDefault();
      buttons[next]?.focus();
    }
  };

  const submitCustom = () => {
    if (!pickedDate) return;
    const trimmed = timeText.trim();
    if (!trimmed) {
      // Explicit empty string clears time if the task had one; undefined preserves undated.
      onSnooze(pickedDate, task.due_time ? '' : undefined);
      onClose();
      return;
    }
    const mins = parseClockTime(trimmed);
    if (mins === undefined || mins >= 24 * 60) {
      setTimeError('Enter a valid time (for example 9:00 AM or 17:00).');
      return;
    }
    onSnooze(pickedDate, minutesToHHMM(mins));
    onClose();
  };

  const isOutside = (event: React.PointerEvent<HTMLDialogElement>, dialog: HTMLDialogElement) => {
    const rect = dialog.getBoundingClientRect();
    return (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    );
  };

  return (
    <dialog
      ref={dialogRef}
      className="task-snooze-dialog"
      data-testid="task-snooze-dialog"
      aria-labelledby={titleID}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onPointerDown={(event) => {
        pressedOutsideRef.current =
          event.target === event.currentTarget && isOutside(event, event.currentTarget);
      }}
      onPointerUp={(event) => {
        const wasOutside = pressedOutsideRef.current;
        pressedOutsideRef.current = false;
        if (wasOutside && event.target === event.currentTarget && isOutside(event, event.currentTarget)) {
          onClose();
        }
      }}
    >
      <div className="task-snooze-dialog-inner">
        <header className="task-snooze-dialog-header">
          <h2 id={titleID}>
            {mode === 'presets' ? `Snooze ${task.ref}` : `Snooze ${task.ref} until`}
          </h2>
          <button
            type="button"
            className="icon-button"
            aria-label="Close"
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        {mode === 'presets' ? (
          <div
            ref={listRef}
            className="task-snooze-presets"
            onKeyDown={handlePresetListKeyDown}
          >
            {presets.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="task-snooze-option"
                data-snooze-option=""
                data-testid={`task-snooze-dialog-${preset.id}`}
                disabled={pending || preset.disabled || !preset.dueDate}
                onClick={() => {
                  if (!preset.dueDate) return;
                  onSnooze(preset.dueDate, preset.dueTime);
                  onClose();
                }}
              >
                <span>{preset.label}</span>
                <span className="tasks-snooze-hint">{preset.hint}</span>
              </button>
            ))}
            <button
              type="button"
              className="task-snooze-option"
              data-snooze-option=""
              data-testid="task-snooze-dialog-pick-date"
              disabled={pending}
              onClick={() => {
                setTimeError('');
                setMode('custom');
              }}
            >
              <span className="task-snooze-pick-label">
                <CalendarClock size={14} aria-hidden="true" />
                Pick a date…
              </span>
            </button>
          </div>
        ) : (
          <form
            className="task-snooze-custom"
            onSubmit={(event) => {
              event.preventDefault();
              submitCustom();
            }}
          >
            <MiniMonth
              date={pickedDate}
              today={today}
              weekStart={weekStart}
              onDate={setPickedDate}
            />
            <div className="task-snooze-time-row">
              <label className="task-field">
                <span className="task-field-label">Time (optional)</span>
                <div className="task-time-input-wrap">
                  <input
                    type="text"
                    list={timeListID}
                    inputMode="text"
                    autoComplete="off"
                    placeholder="No time"
                    aria-label="Snooze time"
                    data-testid="task-snooze-custom-time"
                    value={timeText}
                    aria-invalid={timeError ? true : undefined}
                    onChange={(event) => {
                      setTimeText(event.target.value);
                      setTimeError('');
                    }}
                  />
                  {timeText && (
                    <button
                      type="button"
                      className="task-inline-clear"
                      aria-label="Clear time"
                      onClick={() => {
                        setTimeText('');
                        setTimeError('');
                      }}
                    >
                      <X size={13} aria-hidden="true" />
                    </button>
                  )}
                </div>
                <datalist id={timeListID}>
                  {timeOptions.map((opt) => (
                    <option key={opt.value} value={opt.value} />
                  ))}
                </datalist>
              </label>
              {timeError && (
                <p className="inline-error" role="alert">
                  {timeError}
                </p>
              )}
              <p className="task-snooze-zone">
                Times are in {timezone.replaceAll('_', ' ')}.
              </p>
            </div>
            <div className="task-snooze-actions">
              {initialMode === 'presets' && (
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => setMode('presets')}
                >
                  Back
                </button>
              )}
              <button
                type="button"
                className="secondary-button"
                onClick={onClose}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="primary-button"
                data-testid="task-snooze-custom-submit"
                disabled={pending || !pickedDate}
              >
                Snooze
              </button>
            </div>
          </form>
        )}
      </div>
    </dialog>
  );
}
