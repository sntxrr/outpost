import { useId, useState } from 'react';
import type { components } from '../api/schema';
import { DatePicker } from '../components/ui/date-picker';

export type RecurrenceRule = components['schemas']['RecurrenceRule'];
type Frequency = Exclude<RecurrenceRule['frequency'], 'none'>;
type Preset = Frequency | 'none' | 'weekdays' | 'ordinal' | 'custom' | 'preserve';
type EndMode = 'never' | 'date' | 'count';

const weekdays = [
  ['MO', 'Monday'], ['TU', 'Tuesday'], ['WE', 'Wednesday'], ['TH', 'Thursday'],
  ['FR', 'Friday'], ['SA', 'Saturday'], ['SU', 'Sunday'],
] as const;
const workweek = weekdays.slice(0, 5).map(([code]) => code);
const unit = { daily: 'days', weekly: 'weeks', monthly: 'months', yearly: 'years' };

function initialPreset(rule?: RecurrenceRule): Preset {
  if (!rule || rule.frequency === 'none') return 'none';
  if ((rule.interval ?? 1) > 1) return 'custom';
  if (rule.weekdays?.length) {
    return rule.frequency === 'weekly' && rule.weekdays.length === workweek.length &&
      workweek.every(day => rule.weekdays?.includes(day)) ? 'weekdays' : 'custom';
  }
  if (rule.frequency === 'monthly' && rule.monthly_by === 'weekday') return 'ordinal';
  return rule.frequency;
}

export function RecurrenceEditor({ original, advancedSummary, preserveLabel = 'Keep imported schedule', start, onChange }: {
  original?: RecurrenceRule;
  advancedSummary?: string;
  preserveLabel?: string;
  start: string;
  onChange: (rule?: RecurrenceRule) => void;
}) {
  const id = useId();
  const untilId = `${id}-until`;
  const untilLabelId = `${id}-until-label`;
  const [preset, setPreset] = useState<Preset>(() => advancedSummary ? 'preserve' : initialPreset(original));
  const [customUnit, setCustomUnit] = useState<Frequency>(() =>
    original && original.frequency !== 'none' ? original.frequency : 'weekly');
  const [interval, setInterval] = useState(original?.interval || 1);
  const [days, setDays] = useState(original?.weekdays ?? []);
  const [monthlyBy, setMonthlyBy] = useState(original?.monthly_by ?? 'date');
  const [endMode, setEndMode] = useState<EndMode>(() => original?.count ? 'count' : original?.until ? 'date' : 'never');
  const [count, setCount] = useState(original?.count || 10);
  const [until, setUntil] = useState(original?.until);
  const startDate = start.slice(0, 10);
  const lastDate = until ?? startDate;
  const untilInvalid = Boolean(
    preset !== 'none' && preset !== 'preserve' && endMode === 'date' && startDate && lastDate && lastDate < startDate,
  );

  function update(change: {
    preset?: Preset; customUnit?: Frequency; interval?: number; days?: string[];
    monthlyBy?: RecurrenceRule['monthly_by']; endMode?: EndMode; count?: number; until?: string;
  }) {
    const choice = change.preset ?? preset;
    if (choice === 'preserve') {
      onChange(undefined);
      return;
    }
    if (choice === 'none') {
      onChange({ frequency: 'none' });
      return;
    }
    const custom = choice === 'custom';
    const frequency = custom ? change.customUnit ?? customUnit
      : choice === 'weekdays' ? 'weekly' : choice === 'ordinal' ? 'monthly' : choice;
    const selectedDays = choice === 'weekdays' ? workweek : change.days ?? days;
    const end = change.endMode ?? endMode;
    onChange({
      frequency,
      ...(custom ? { interval: change.interval ?? interval } : {}),
      ...(choice === 'weekdays' || (custom && (frequency === 'daily' || frequency === 'weekly')) ? { weekdays: selectedDays } : {}),
      ...(frequency === 'monthly' ? { monthly_by: choice === 'ordinal' ? 'weekday' : custom ? change.monthlyBy ?? monthlyBy : 'date' } : {}),
      ...(end === 'count' ? { count: change.count ?? count } : {}),
      ...(end === 'date' ? { until: change.until ?? lastDate } : {}),
    });
  }

  return (
    <fieldset className="calendar-event-recurrence">
      <legend>Recurrence</legend>
      <label>Repeat<select value={preset} aria-describedby={advancedSummary ? id : undefined}
        onChange={event => {
          const choice = event.currentTarget.value as Preset;
          setPreset(choice);
          // Commit the default date to this draft; subsequent start edits
          // must not silently move the selected end date.
          if (endMode === 'date' && until === undefined) setUntil(lastDate);
          update({ preset: choice });
        }}>
        {advancedSummary && <option value="preserve">{preserveLabel}</option>}
        <option value="none">Does not repeat</option>
        <option value="daily">Daily</option>
        <option value="weekdays">Weekdays (Monday–Friday)</option>
        <option value="weekly">Weekly</option>
        <option value="monthly">Monthly on the same date</option>
        <option value="ordinal">Monthly on the same ordinal weekday</option>
        <option value="yearly">Yearly</option>
        <option value="custom">Custom</option>
      </select></label>
      {advancedSummary && <small id={id}>{preset === 'preserve'
        ? `${advancedSummary}. Replace the imported schedule to change its start or time zone.`
        : 'Saving replaces the imported recurrence and removes its exceptions.'}</small>}
      {preset === 'custom' && <>
        <div className="calendar-event-times">
          <label>Repeat every<input type="number" required min={1} max={999} value={interval || ''}
            onChange={event => { const value = Number(event.currentTarget.value); setInterval(value); update({ interval: value }); }} /></label>
          <label>Repeat unit<select value={customUnit} onChange={event => {
            const value = event.currentTarget.value as Frequency;
            setCustomUnit(value);
            update({ customUnit: value });
          }}>
            {Object.entries(unit).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
        </div>
        {(customUnit === 'weekly' || customUnit === 'daily') && (
          <fieldset className="calendar-event-weekdays">
            <legend>Repeat days</legend>
            {weekdays.map(([code, label]) => (
              <label key={code} className="calendar-event-all-day"><input type="checkbox" checked={days.includes(code)}
                onChange={event => {
                  const next = weekdays.map(([day]) => day).filter(day => day === code ? event.currentTarget.checked : days.includes(day));
                  setDays(next);
                  update({ days: next });
                }} />{label}</label>
            ))}
          </fieldset>
        )}
        {customUnit === 'monthly' && <label>Repeat by<select value={monthlyBy} onChange={event => {
          const value = event.currentTarget.value === 'weekday' ? 'weekday' : 'date';
          setMonthlyBy(value);
          update({ monthlyBy: value });
        }}>
          <option value="date">Day of the month</option>
          <option value="weekday">Ordinal weekday</option>
        </select></label>}
      </>}
      {preset !== 'none' && preset !== 'preserve' && (
        <div className="calendar-event-times">
          <label>Repeat ends<select value={endMode} onChange={event => {
            const value = event.currentTarget.value as EndMode;
            setEndMode(value);
            if (value === 'date' && until === undefined) setUntil(lastDate);
            update({ endMode: value });
          }}>
            <option value="never">Never</option>
            <option value="date">On date</option>
            <option value="count">After a number of occurrences</option>
          </select></label>
          {endMode === 'date' && (
            <div className="calendar-field grid min-w-0 gap-1">
              <label id={untilLabelId} htmlFor={untilId}>Last repeat date</label>
              <DatePicker
                id={untilId}
                labelledBy={untilLabelId}
                popoverLabel="Choose last repeat date"
                min={startDate || undefined}
                value={lastDate}
                invalid={untilInvalid}
                error={untilInvalid ? 'Last repeat date must be on or after the start date.' : undefined}
                size="compact"
                testID="calendar-recurrence-until"
                onChange={(nextDate) => {
                  if (!nextDate) return;
                  setUntil(nextDate);
                  update({ until: nextDate });
                }}
              />
            </div>
          )}
          {endMode === 'count' && <label>Occurrence count<input type="number" required min={1} max={10000} value={count || ''}
            onChange={event => { const value = Number(event.currentTarget.value); setCount(value); update({ count: value }); }} /></label>}
        </div>
      )}
    </fieldset>
  );
}
