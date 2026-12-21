import { useId, useRef } from 'react';
import {
  ALARM_UNITS,
  ALARM_UNIT_MAX,
  alarmUnitWord,
  changeAlarmUnit,
  type AlarmDraft,
  type AlarmUnit,
} from './alarm-units';

export {
  ALARM_UNITS,
  ALARM_UNIT_MAX,
  ALARM_UNIT_MINUTES,
  alarmDraftToMinutes,
  changeAlarmUnit,
  formatAlarmOffset,
  minutesToAlarmValue,
  type AlarmDraft,
  type AlarmUnit,
} from './alarm-units';

export function AlarmEditor({ alarms, otherAlarms, onChange }: {
  alarms: AlarmDraft[];
  otherAlarms: number;
  onChange: (alarms: AlarmDraft[]) => void;
}) {
  const id = useId();
  const nextKey = useRef(-1);
  return (
    <fieldset className="calendar-alarm-fields">
      <legend>Reminders</legend>
      {alarms.map((alarm, index) => {
        const valueID = `${id}-amount-${alarm.key}`;
        const unitID = `${id}-unit-${alarm.key}`;
        const parsed = Number(alarm.value);
        const amount = Number.isFinite(parsed) ? parsed : 0;
        const max = ALARM_UNIT_MAX[alarm.unit];
        return (
          <div className="calendar-alarm-row" key={alarm.key}>
            <label htmlFor={valueID} className="calendar-alarm-amount">
              <span>Before start<span className="sr-only"> (reminder {index + 1})</span></span>
              <input
                id={valueID}
                type="number"
                inputMode="numeric"
                name="alarm_offset"
                required
                min={0}
                max={max}
                step={1}
                value={alarm.value}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  onChange(alarms.map((row) => row.key === alarm.key ? { ...row, value } : row));
                }}
              />
            </label>
            <label htmlFor={unitID} className="calendar-alarm-unit">
              <span>Unit<span className="sr-only"> (reminder {index + 1})</span></span>
              <select
                id={unitID}
                name="alarm_unit"
                value={alarm.unit}
                onChange={(event) => {
                  const unit = event.currentTarget.value as AlarmUnit;
                  onChange(alarms.map((row) => row.key === alarm.key ? changeAlarmUnit(row, unit) : row));
                }}
              >
                {ALARM_UNITS.map((unit) => (
                  <option key={unit} value={unit}>{alarmUnitWord(unit, amount)}</option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="secondary-button"
              aria-label={'Remove reminder ' + (index + 1)}
              onClick={() => onChange(alarms.filter((row) => row.key !== alarm.key))}
            >
              Remove
            </button>
          </div>
        );
      })}
      {otherAlarms > 0 && <small>{otherAlarms === 1 ? '1 additional native reminder is' : otherAlarms + ' additional native reminders are'} preserved in this event.</small>}
      <button
        type="button"
        className="secondary-button"
        onClick={() => onChange([...alarms, { key: nextKey.current--, value: '15', unit: 'minutes' }])}
      >
        Add reminder
      </button>
    </fieldset>
  );
}
