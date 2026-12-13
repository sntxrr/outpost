import { useId, type ReactNode } from 'react';
import type { WeekStart } from '../../lib/date-time';
import { DatePicker } from '../../components/ui/date-picker';
import { formatDueDate } from '../api/format';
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
  onChange: (nextDate: string) => void;
  footer?: ReactNode;
}) {
  const labelID = useId();

  return (
    <div className="task-field">
      <span id={labelID} className="task-field-label">
        {label}
      </span>
      <DatePicker
        value={value}
        onChange={onChange}
        today={today}
        weekStart={weekStart}
        placeholder={placeholder}
        formatValue={(date, { dateFormat, today: resolvedToday }) =>
          formatDueDate(date, resolvedToday, { dateFormat })
        }
        presets
        allowClear={allowClear}
        clearLabel={`Clear ${label.toLowerCase()}`}
        clearTestID={clearTestID}
        popoverLabel={`Choose ${label.toLowerCase()}`}
        labelledBy={labelID}
        disabled={disabled}
        size="compact"
        align="end"
        testID={testID}
      />
      {footer}
    </div>
  );
}
