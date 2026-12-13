import { Popover as BasePopover } from '@base-ui/react/popover';
import { Calendar, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { addDays, type TimeFormat, type WeekStart } from '../../calendar/dates';
import { MiniMonth } from '../../components/ui/mini-month';
import { parseClockTime, startSuggestions } from '../../calendar/quick-time';
import { formatDueDate, formatTaskTime, minutesToHHMM } from '../api/format';
import { nextMondayISO } from './helpers';
import '../tasks.css';
import './dialog.css';

export { FollowDetachConfirmDialog, FollowLeadField } from './follow-fields';
export {
  reminderToSelectValue,
  selectValueToReminderInput,
  TaskReminderField,
  type DateReminderPreset,
  type ReminderSelectValue,
  type TaskReminderDefaults,
  type TimedReminderPreset,
} from './reminder-field';

export function Field({ label: text, children }: { label: string; children: ReactNode }) {
  return (
    <label className="task-field">
      <span className="task-field-label">{text}</span>
      {children}
    </label>
  );
}

export function TaskDatePickerField({
  label,
  value,
  today,
  weekStart,
  placeholder,
  disabled = false,
  allowClear = true,
  testID,
  clearTestID,
  portalContainer,
  onChange,
  footer,
}: {
  label: string;
  value: string;
  today: string;
  weekStart: WeekStart;
  placeholder: string;
  disabled?: boolean;
  allowClear?: boolean;
  testID: string;
  clearTestID: string;
  portalContainer: HTMLElement | null;
  onChange: (nextDate: string) => void;
  footer?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const labelID = useId();
  const valueID = useId();
  const display = value ? formatDueDate(value, today) : placeholder;

  return (
    <div className="task-field">
      <span id={labelID} className="task-field-label">
        {label}
      </span>
      <div className="task-date-control">
        <BasePopover.Root open={open} onOpenChange={setOpen}>
          <BasePopover.Trigger
            type="button"
            className="task-date-trigger"
            data-empty={!value || undefined}
            data-testid={testID}
            aria-labelledby={`${labelID} ${valueID}`}
            disabled={disabled}
          >
            <Calendar size={13} aria-hidden="true" />
            <span id={valueID}>{display}</span>
          </BasePopover.Trigger>
          <BasePopover.Portal container={portalContainer ?? undefined}>
            <BasePopover.Positioner
              className="popover-positioner"
              side="bottom"
              align="end"
              sideOffset={6}
              collisionPadding={8}
            >
              <BasePopover.Popup
                className="popover task-date-popover"
                aria-label={`Choose ${label.toLowerCase()}`}
                data-testid={`${testID}-popover`}
              >
                <div className="task-date-presets">
                  <button
                    type="button"
                    className="secondary-button task-date-preset-btn"
                    onClick={() => {
                      onChange(today);
                      setOpen(false);
                    }}
                  >
                    Today
                  </button>
                  <button
                    type="button"
                    className="secondary-button task-date-preset-btn"
                    onClick={() => {
                      onChange(addDays(today, 1));
                      setOpen(false);
                    }}
                  >
                    Tomorrow
                  </button>
                  <button
                    type="button"
                    className="secondary-button task-date-preset-btn"
                    onClick={() => {
                      onChange(nextMondayISO(today));
                      setOpen(false);
                    }}
                  >
                    Next week
                  </button>
                </div>
                <MiniMonth
                  date={value || today}
                  today={today}
                  weekStart={weekStart}
                  onDate={(day) => {
                    onChange(day);
                    setOpen(false);
                  }}
                />
                {value && allowClear && (
                  <button
                    type="button"
                    className="menu-item tasks-due-clear"
                    onClick={() => {
                      onChange('');
                      setOpen(false);
                    }}
                  >
                    Clear date
                  </button>
                )}
              </BasePopover.Popup>
            </BasePopover.Positioner>
          </BasePopover.Portal>
        </BasePopover.Root>
        {value && allowClear && !disabled && (
          <button
            type="button"
            className="task-inline-clear"
            aria-label={`Clear ${label.toLowerCase()}`}
            data-testid={clearTestID}
            onClick={() => onChange('')}
          >
            <X size={13} aria-hidden="true" />
          </button>
        )}
      </div>
      {footer}
    </div>
  );
}

export function TaskQuickTimeField({
  label,
  value,
  timeFormat,
  disabled = false,
  testID,
  clearTestID,
  onChange,
}: {
  label: string;
  value: string;
  timeFormat: TimeFormat;
  disabled?: boolean;
  testID: string;
  clearTestID: string;
  onChange: (nextHHMM: string) => void;
}) {
  const listID = useId();
  const errorID = useId();
  const options = useMemo(() => startSuggestions(timeFormat), [timeFormat]);
  const optionSet = useMemo(() => new Set(options.map((o) => o.value)), [options]);
  const shown = value ? formatTaskTime(value, timeFormat) : '';
  const [draft, setDraft] = useState<string | undefined>(undefined);
  const [error, setError] = useState('');
  const lastCommittedRef = useRef(value);

  useEffect(() => {
    lastCommittedRef.current = value;
    setDraft(undefined);
    setError('');
  }, [value]);

  const commit = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      setDraft(undefined);
      setError('');
      if (lastCommittedRef.current !== '') {
        lastCommittedRef.current = '';
        onChange('');
      }
      return;
    }
    const mins = parseClockTime(trimmed);
    if (mins === undefined || mins >= 24 * 60) {
      setDraft(raw);
      setError('Enter a valid time (for example 5pm or 17:00).');
      return;
    }
    const hhmm = minutesToHHMM(mins);
    setDraft(undefined);
    setError('');
    if (hhmm !== lastCommittedRef.current) {
      lastCommittedRef.current = hhmm;
      onChange(hhmm);
    }
  };

  const invalid =
    Boolean(error) ||
    (draft !== undefined &&
      draft.trim() !== '' &&
      ((parseClockTime(draft) ?? 1440) >= 1440));

  return (
    <div className="task-field">
      <label className="task-field-label" htmlFor={`${listID}-input`}>
        {label}
      </label>
      <div className="task-time-input-wrap">
        <input
          id={`${listID}-input`}
          type="text"
          list={listID}
          inputMode="text"
          autoComplete="off"
          enterKeyHint="done"
          placeholder={disabled ? 'Set a due date first' : 'Add time (e.g. 5pm)'}
          aria-label={label}
          aria-describedby={error ? errorID : undefined}
          data-testid={testID}
          disabled={disabled}
          value={draft ?? shown}
          aria-invalid={invalid || undefined}
          onChange={(event) => {
            const nextVal = event.currentTarget.value;
            setDraft(nextVal);
            setError('');
            if (optionSet.has(nextVal)) {
              const mins = parseClockTime(nextVal);
              if (mins !== undefined && mins < 24 * 60) {
                const hhmm = minutesToHHMM(mins);
                setDraft(undefined);
                if (hhmm !== lastCommittedRef.current) {
                  lastCommittedRef.current = hhmm;
                  onChange(hhmm);
                }
              }
            }
          }}
          onBlur={(event) => commit(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              commit(event.currentTarget.value);
              event.currentTarget.blur();
            } else if (event.key === 'Escape' && (draft !== undefined || error)) {
              event.preventDefault();
              event.stopPropagation();
              setDraft(undefined);
              setError('');
            }
          }}
        />
        {value && !disabled && (
          <button
            type="button"
            className="task-inline-clear"
            aria-label={`Clear ${label.toLowerCase()}`}
            data-testid={clearTestID}
            onClick={() => {
              setDraft(undefined);
              setError('');
              lastCommittedRef.current = '';
              onChange('');
            }}
          >
            <X size={13} aria-hidden="true" />
          </button>
        )}
      </div>
      {error && (
        <p id={errorID} className="inline-error" role="alert" data-testid={`${testID}-error`}>
          {error}
        </p>
      )}
      <datalist id={listID}>
        {options.map((opt) => (
          <option key={opt.value} value={opt.value} />
        ))}
      </datalist>
    </div>
  );
}
