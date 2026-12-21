import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ALARM_UNIT_MAX,
  AlarmEditor,
  alarmDraftToMinutes,
  changeAlarmUnit,
  formatAlarmOffset,
  minutesToAlarmValue,
  type AlarmDraft,
} from './alarm-editor';

describe('Calendar reminder unit math and formatting', () => {
  it('chooses the cleanest exact unit on load within per-unit caps', () => {
    expect(minutesToAlarmValue(43200)).toEqual({ value: '30', unit: 'days' });
    expect(minutesToAlarmValue(40320)).toEqual({ value: '4', unit: 'weeks' });
    expect(minutesToAlarmValue(20160)).toEqual({ value: '2', unit: 'weeks' });
    expect(minutesToAlarmValue(10080)).toEqual({ value: '1', unit: 'weeks' });
    expect(minutesToAlarmValue(2880)).toEqual({ value: '2', unit: 'days' });
    expect(minutesToAlarmValue(1440)).toEqual({ value: '1', unit: 'days' });
    expect(minutesToAlarmValue(1500)).toEqual({ value: '25', unit: 'hours' });
    expect(minutesToAlarmValue(120)).toEqual({ value: '2', unit: 'hours' });
    expect(minutesToAlarmValue(60)).toEqual({ value: '1', unit: 'hours' });
    expect(minutesToAlarmValue(90)).toEqual({ value: '90', unit: 'minutes' });
    expect(minutesToAlarmValue(15)).toEqual({ value: '15', unit: 'minutes' });
    expect(minutesToAlarmValue(0)).toEqual({ value: '0', unit: 'minutes' });
  });

  it('converts unit drafts back to minutes and enforces exact per-unit caps', () => {
    expect(ALARM_UNIT_MAX).toEqual({
      minutes: 43200,
      hours: 720,
      days: 30,
      weeks: 4,
    });
    expect(alarmDraftToMinutes({ value: '0', unit: 'minutes' })).toBe(0);
    expect(alarmDraftToMinutes({ value: '15', unit: 'minutes' })).toBe(15);
    expect(alarmDraftToMinutes({ value: '1', unit: 'hours' })).toBe(60);
    expect(alarmDraftToMinutes({ value: '720', unit: 'hours' })).toBe(43200);
    expect(alarmDraftToMinutes({ value: '1', unit: 'days' })).toBe(1440);
    expect(alarmDraftToMinutes({ value: '30', unit: 'days' })).toBe(43200);
    expect(alarmDraftToMinutes({ value: '1', unit: 'weeks' })).toBe(10080);
    expect(alarmDraftToMinutes({ value: '4', unit: 'weeks' })).toBe(40320);
  });

  it('clamps oversized values when switching to a smaller-cap unit without clobbering blank or in-range values', () => {
    const base: AlarmDraft = { key: 1, value: '15', unit: 'minutes' };
    expect(changeAlarmUnit(base, 'hours')).toEqual({ key: 1, value: '15', unit: 'hours' });
    expect(changeAlarmUnit(base, 'days')).toEqual({ key: 1, value: '15', unit: 'days' });
    expect(changeAlarmUnit(base, 'weeks')).toEqual({ key: 1, value: '4', unit: 'weeks' });
    expect(changeAlarmUnit({ key: 1, value: '2', unit: 'days' }, 'weeks')).toEqual({ key: 1, value: '2', unit: 'weeks' });
    expect(changeAlarmUnit({ key: 1, value: '60', unit: 'hours' }, 'days')).toEqual({ key: 1, value: '30', unit: 'days' });
    expect(changeAlarmUnit({ key: 1, value: '1000', unit: 'minutes' }, 'hours')).toEqual({ key: 1, value: '720', unit: 'hours' });
    expect(changeAlarmUnit({ key: 1, value: '', unit: 'minutes' }, 'weeks')).toEqual({ key: 1, value: '', unit: 'weeks' });
  });

  it('formats read-only reminder offsets in the cleanest unit', () => {
    expect(formatAlarmOffset(0)).toBe('At start');
    expect(formatAlarmOffset(1)).toBe('1 minute before start');
    expect(formatAlarmOffset(15)).toBe('15 minutes before start');
    expect(formatAlarmOffset(60)).toBe('1 hour before start');
    expect(formatAlarmOffset(120)).toBe('2 hours before start');
    expect(formatAlarmOffset(1440)).toBe('1 day before start');
    expect(formatAlarmOffset(43200)).toBe('30 days before start');
    expect(formatAlarmOffset(10080)).toBe('1 week before start');
    expect(formatAlarmOffset(40320)).toBe('4 weeks before start');
  });

  it('renders numeric input with exact per-unit max constraint and unit selector options', () => {
    const html = renderToStaticMarkup(
      <AlarmEditor
        alarms={[
          { key: 1, position: 1, value: '1', unit: 'weeks' },
          { key: 2, position: 2, value: '30', unit: 'days' },
        ]}
        otherAlarms={1}
        onChange={() => {}}
      />,
    );

    expect(html).toContain('max="4"');
    expect(html).toContain('max="30"');
    expect(html).toContain('value="weeks"');
    expect(html).toContain('value="days"');
    expect(html).toContain('value="hours"');
    expect(html).toContain('value="minutes"');
    // Singular vs plural unit labels match the numeric amount.
    expect(html).toContain('>week<');
    expect(html).toContain('>days<');
    expect(html).toContain('1 additional native reminder is preserved in this event.');
  });
});
