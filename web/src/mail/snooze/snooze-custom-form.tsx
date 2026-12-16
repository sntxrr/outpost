import { DatePicker } from '../../components/ui/date-picker';
import { TimeCombobox } from '../../components/ui/time-combobox';
import { useDateTimePreferences } from '../../lib/date-time';

export interface SnoozeCustomFormProps {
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

export function SnoozeCustomForm({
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
