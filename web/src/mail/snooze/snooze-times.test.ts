import { describe, expect, it } from 'vitest';
import { customWakeAt, customWakeDateTime, snoozePresets, wallClockParts, wallClockValue } from './snooze-times';

const NY = 'America/New_York';
const at = (iso: string) => new Date(iso);
const preset = (now: string, zone: string, id: string) =>
  snoozePresets(at(now), zone).find((p) => p.id === id)!;

describe('Later today', () => {
  it('wakes three hours later, rounded up to the hour in the User’s zone', () => {
    // 10:20 AM in New York.
    expect(preset('2026-12-02T15:20:00Z', NY, 'later_today').wakeAt?.toISOString()).toBe('2026-12-02T19:00:00.000Z');
  });

  it('rounds on the zone’s own hour when the zone is offset by half an hour', () => {
    // 10:10 AM in Kolkata (UTC+5:30) wakes at 2 PM there.
    expect(preset('2026-12-02T04:40:00Z', 'Asia/Kolkata', 'later_today').wakeAt?.toISOString()).toBe('2026-12-02T08:30:00.000Z');
  });

  it('is still offered at 6 PM, waking at 9 PM', () => {
    expect(preset('2026-12-02T23:00:00Z', NY, 'later_today').wakeAt?.toISOString()).toBe('2026-12-03T02:00:00.000Z');
  });

  it('is not offered after 6 PM, and says why', () => {
    const late = preset('2026-12-02T23:30:00Z', NY, 'later_today');
    expect(late.wakeAt).toBeNull();
    expect(late.note).toMatch(/6 PM/);
  });
});

describe('Tomorrow 9 AM', () => {
  it('is 9 AM on the next day in the User’s zone, across a daylight-saving change', () => {
    // 11 PM on Saturday 7 March 2026 (EST); clocks go forward that night.
    expect(preset('2026-03-08T04:00:00Z', NY, 'tomorrow').wakeAt?.toISOString()).toBe('2026-03-08T13:00:00.000Z');
  });

  it('follows the User’s zone, not UTC, for which day is tomorrow', () => {
    // 8 PM on 2 December in New York is already 3 December in UTC.
    expect(preset('2026-12-03T01:00:00Z', NY, 'tomorrow').wakeAt?.toISOString()).toBe('2026-12-03T14:00:00.000Z');
  });
});

describe('Next week', () => {
  it('is Monday 9 AM', () => {
    // Wednesday 2 December 2026.
    expect(preset('2026-12-02T15:00:00Z', NY, 'next_week').wakeAt?.toISOString()).toBe('2026-12-07T14:00:00.000Z');
  });

  it('is the following Monday when today is Monday', () => {
    expect(preset('2026-12-07T15:00:00Z', NY, 'next_week').wakeAt?.toISOString()).toBe('2026-12-14T14:00:00.000Z');
  });
});

describe('custom time', () => {
  it('reads the picker’s wall-clock value in the User’s zone', () => {
    expect(customWakeAt('2026-12-24T08:15', NY)?.toISOString()).toBe('2026-12-24T13:15:00.000Z');
  });

  it('takes the earlier of a repeated hour when clocks go back', () => {
    expect(customWakeAt('2026-11-01T01:30', NY)?.toISOString()).toBe('2026-11-01T05:30:00.000Z');
  });

  it('moves a skipped hour forward when clocks go forward', () => {
    expect(customWakeAt('2026-03-08T02:30', NY)?.toISOString()).toBe('2026-03-08T07:30:00.000Z');
  });

  // Auckland is UTC+12, so a ±12 hour look either side of the wall clock
  // lands on the same side of its clock change.
  it('takes the earlier of a repeated hour in a zone far ahead of UTC', () => {
    expect(customWakeAt('2026-04-05T02:30', 'Pacific/Auckland')?.toISOString()).toBe('2026-04-04T13:30:00.000Z');
  });

  it('moves a skipped hour forward in a zone far ahead of UTC', () => {
    expect(customWakeAt('2026-09-27T02:30', 'Pacific/Auckland')?.toISOString()).toBe('2026-09-26T14:30:00.000Z');
  });

  it('rejects a value that is not a date and time', () => {
    expect(customWakeAt('', NY)).toBeNull();
    expect(customWakeAt('tomorrow', NY)).toBeNull();
    expect(customWakeAt('2026-02-30T10:00', NY)).toBeNull();
  });

  it('supports optional seconds and split DatePicker/TimeCombobox parts', () => {
    expect(customWakeAt('2026-12-24T08:15:30', NY)?.toISOString()).toBe('2026-12-24T13:15:30.000Z');
    expect(customWakeDateTime('2026-12-24', '08:15', NY)?.toISOString()).toBe('2026-12-24T13:15:00.000Z');
    expect(customWakeDateTime('2026-12-24', '08:15:45', NY)?.toISOString()).toBe('2026-12-24T13:15:45.000Z');
    expect(customWakeDateTime('', '08:15', NY)).toBeNull();
    expect(customWakeDateTime('2026-12-24', '', NY)).toBeNull();
    expect(wallClockParts(at('2026-12-24T13:15:00Z'), NY)).toEqual({ date: '2026-12-24', time: '08:15' });
  });

  it('formats an instant as the picker’s wall-clock value', () => {
    expect(wallClockValue(at('2026-12-24T13:15:00Z'), NY)).toBe('2026-12-24T08:15');
  });
});
