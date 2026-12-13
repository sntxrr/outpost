import { describe, expect, it } from 'vitest';
import {
  combineWallDateTime,
  splitWallDateTime,
  updateTimedEndDate,
  updateTimedEndTime,
  updateTimedStartDate,
  updateTimedStartTime,
} from './wall-fields';

describe('wall-fields HH:MM[:SS] helpers', () => {
  it('splits empty, date-only, zero-second, and non-zero-second wall times accurately', () => {
    expect(splitWallDateTime('')).toEqual({ date: '', time: '' });
    expect(splitWallDateTime('2027-03-14')).toEqual({ date: '2027-03-14', time: '' });
    expect(splitWallDateTime('2027-03-14T09:30')).toEqual({ date: '2027-03-14', time: '09:30' });
    expect(splitWallDateTime('2027-03-14T09:30:00')).toEqual({ date: '2027-03-14', time: '09:30' });
    expect(splitWallDateTime('2027-03-14T09:30:15')).toEqual({ date: '2027-03-14', time: '09:30:15' });
    expect(splitWallDateTime('not-a-date')).toEqual({ date: '', time: '' });
    expect(splitWallDateTime('2027-02-30T09:00:00')).toEqual({ date: '', time: '' });
  });

  it('combines civil date and HH:MM[:SS] or 24:00 into API wall-clock values', () => {
    expect(combineWallDateTime('2027-03-14', '09:30')).toBe('2027-03-14T09:30:00');
    expect(combineWallDateTime('2027-03-14', '09:30:15')).toBe('2027-03-14T09:30:15');
    expect(combineWallDateTime('2027-03-14', '24:00', { allowMidnightEnd: true })).toBe('2027-03-15T00:00:00');
    expect(combineWallDateTime('2027-03-14', '24:00')).toBe('');
    expect(combineWallDateTime('', '09:30')).toBe('');
    expect(combineWallDateTime('2027-03-14', '')).toBe('');
  });

  it('preserves non-zero seconds when changing Start date and defaults missing Start time to 09:00', () => {
    expect(updateTimedStartDate('2027-03-15', '2027-03-14T09:30:15')).toBe('2027-03-15T09:30:15');
    expect(updateTimedStartDate('2027-03-15', '2027-03-14T09:30:00')).toBe('2027-03-15T09:30:00');
    expect(updateTimedStartDate('2027-03-15', '')).toBe('2027-03-15T09:00:00');
    expect(updateTimedStartDate('', '2027-03-14T09:30:00')).toBe('');

    expect(updateTimedStartTime('14:15', '2027-03-14T09:30:15', '2027-03-10')).toBe('2027-03-14T14:15:00');
    expect(updateTimedStartTime('14:15:45', '2027-03-14T09:30:00', '2027-03-10')).toBe('2027-03-14T14:15:45');
    expect(updateTimedStartTime('14:15', '', '2027-03-10')).toBe('2027-03-10T14:15:00');
  });

  it('handles empty End cleanly without inventing seconds, while preserving existing non-zero seconds', () => {
    // Clearing End date or time produces empty string.
    expect(updateTimedEndDate('', '2027-03-14T10:30:00', '2027-03-14T09:30:00')).toBe('');
    expect(updateTimedEndTime('', '2027-03-14T10:30:00', '2027-03-14T09:30:00', '2027-03-14')).toBe('');

    // Picking End date when End was empty picks a clean HH:MM:00 default (never copying non-zero seconds from Start).
    expect(updateTimedEndDate('2027-03-14', '', '2027-03-14T09:30:15')).toBe('2027-03-14T10:30:00');
    expect(updateTimedEndDate('2027-03-15', '', '2027-03-14T09:30:15')).toBe('2027-03-15T09:30:00');
    expect(updateTimedEndDate('2027-03-14', '', '2027-03-14T23:30:00')).toBe('2027-03-14T23:59:00');
    expect(updateTimedEndDate('2027-03-14', '', '')).toBe('2027-03-14T10:00:00');

    // Changing End date on an imported event preserves its non-zero seconds.
    expect(updateTimedEndDate('2027-03-15', '2027-03-14T10:45:30', '2027-03-14T09:30:00')).toBe('2027-03-15T10:45:30');

    // Picking End time when End was empty adopts Start's date (or fallback) and supports 24:00 next-day midnight.
    expect(updateTimedEndTime('11:00', '', '2027-03-14T09:30:00', '2027-03-10')).toBe('2027-03-14T11:00:00');
    expect(updateTimedEndTime('24:00', '2027-03-14T23:30:00', '2027-03-14T23:00:00', '2027-03-14')).toBe('2027-03-15T00:00:00');
    expect(updateTimedEndTime('11:00:20', '2027-03-15T10:00:00', '2027-03-14T09:30:00', '2027-03-14')).toBe('2027-03-15T11:00:20');
  });
});
