import { DatePicker } from '../components/ui/date-picker';
import { TimeCombobox } from '../components/ui/time-combobox';
import { useDateTimePreferences } from '../lib/date-time';

export interface FollowUpCustomFormProps {
  userID: string;
  idPrefix: string;
  titleID: string;
  heading: string;
  submitLabel: string;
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

export function FollowUpCustomForm({
  userID,
  idPrefix,
  titleID,
  heading,
  submitLabel,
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
}: FollowUpCustomFormProps) {
  const dateTimePrefs = useDateTimePreferences(userID);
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
      <h2 id={titleID}>{heading}</h2>
      <div className="mail-follow-up-fields">
        <div className="mail-follow-up-field">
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
            testID="mail-follow-up-custom-date"
            onChange={onDateChange}
          />
        </div>
        <div className="mail-follow-up-field">
          <label htmlFor={`${idPrefix}-time`}>Time</label>
          <TimeCombobox
            id={`${idPrefix}-time`}
            popupLabel="Follow-up time options"
            value={time}
            timeFormat={dateTimePrefs.timeFormat}
            stepMinutes={30}
            required
            size="compact"
            invalid={Boolean(error)}
            describedBy={describedBy}
            testID="mail-follow-up-custom-time"
            onValidityChange={onTimeValidityChange}
            onChange={onTimeChange}
          />
        </div>
      </div>
      <p id={`${idPrefix}-zone`} className="mail-follow-up-zone">
        Times are in {zone.replaceAll('_', ' ')}.
      </p>
      <p id={`${idPrefix}-error`} className="mail-follow-up-error" role="alert">
        {error}
      </p>
      <div className="mail-follow-up-dialog-actions">
        <button type="button" className="secondary-button" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary-button">
          {submitLabel}
        </button>
      </div>
    </form>
  );
}
