import { describe, expect, it } from 'vitest';
import { createCalendarClock } from './dates';
import {
  applyQuickStartChange,
  durationLabel,
  endSuggestions,
  formatClockTimeValue,
  formatNextDayMidnight,
  nextWholeHourRange,
  parseClockTime,
  resolveQuickEndChange,
  validateQuickTiming,
  wallTime,
} from './quick-time';

describe('quick create times', () => {
  it('reads typed times', () => {
    expect(parseClockTime('13:00')).toBe(780);
    expect(parseClockTime('1pm')).toBe(780);
    expect(parseClockTime('1:30 PM')).toBe(810);
    expect(parseClockTime('12:15 a.m.')).toBe(15);
    expect(parseClockTime('12 pm')).toBe(720);
    expect(parseClockTime('0930')).toBe(570);
    expect(parseClockTime('9')).toBe(540);
    expect(parseClockTime('24:00')).toBe(1440);
    for (const bad of ['', 'noon', '25:00', '13pm', '9:75', '0 am']) expect(parseClockTime(bad)).toBeUndefined();
  });

  it('labels end suggestions with the length', () => {
    expect(durationLabel(45)).toBe('45 min');
    expect(durationLabel(60)).toBe('1 hr');
    expect(durationLabel(90)).toBe('1 hr 30 min');
    const options = endSuggestions(675, '24h');
    expect(options[0]).toEqual({ value: '11:30', label: '15 min' });
    expect(options[3]).toEqual({ value: '12:15', label: '1 hr' });
    expect(endSuggestions(1410, '24h').map(({ value }) => value)).toEqual(['23:45', '00:00']);
  });

  it('writes wall times, with the end of the day on the next day', () => {
    expect(wallTime('2027-03-16', 675)).toBe('2027-03-16T11:15:00');
    expect(wallTime('2027-03-16', 1440)).toBe('2027-03-17T00:00:00');
  });

  it('computes the next whole hour with a 1-hour duration across midnight, year boundaries, and DST changes', () => {
    const utc = createCalendarClock('UTC').wallClock;
    expect(nextWholeHourRange(new Date('2027-03-16T13:29:27Z'), utc)).toEqual({
      start: '2027-03-16T14:00:00',
      end: '2027-03-16T15:00:00',
    });
    expect(nextWholeHourRange(new Date('2027-03-16T13:00:00Z'), utc)).toEqual({
      start: '2027-03-16T14:00:00',
      end: '2027-03-16T15:00:00',
    });
    expect(nextWholeHourRange(new Date('2027-03-16T22:45:00Z'), utc)).toEqual({
      start: '2027-03-16T23:00:00',
      end: '2027-03-17T00:00:00',
    });
    expect(nextWholeHourRange(new Date('2027-03-16T23:15:00Z'), utc)).toEqual({
      start: '2027-03-17T00:00:00',
      end: '2027-03-17T01:00:00',
    });
    expect(nextWholeHourRange(new Date('2026-12-31T23:59:59.500Z'), utc)).toEqual({
      start: '2027-01-01T00:00:00',
      end: '2027-01-01T01:00:00',
    });

    // Spring-forward in America/New_York (2027-03-14 01:30 EST -> 03:00 EDT; 02:00 does not exist).
    const ny = createCalendarClock('America/New_York').wallClock;
    expect(nextWholeHourRange(new Date('2027-03-14T06:30:00Z'), ny)).toEqual({
      start: '2027-03-14T03:00:00',
      end: '2027-03-14T04:00:00',
    });

    // Half-hour offset timezone (Asia/Kolkata, UTC+05:30): 13:20 IST -> 14:00 to 15:00 IST.
    const ist = createCalendarClock('Asia/Kolkata').wallClock;
    expect(nextWholeHourRange(new Date('2027-03-16T07:50:00Z'), ist)).toEqual({
      start: '2027-03-16T14:00:00',
      end: '2027-03-16T15:00:00',
    });
  });

  it('tracks desired duration separately from midnight clamping across late-night Start moves', () => {
    const desiredDuration = 60;
    // 10:00 PM -> 11:00 PM (1 hr)
    expect(applyQuickStartChange(22 * 60, desiredDuration)).toEqual({ start: 22 * 60, end: 23 * 60 });
    // 11:30 PM -> clamped to 24:00 (30 min visible, desiredDuration stays 60)
    expect(applyQuickStartChange(23 * 60 + 30, desiredDuration)).toEqual({ start: 23 * 60 + 30, end: 1440 });
    // 11:45 PM -> clamped to 24:00 (15 min visible, desiredDuration stays 60)
    expect(applyQuickStartChange(23 * 60 + 45, desiredDuration)).toEqual({ start: 23 * 60 + 45, end: 1440 });
    // Moving back to 8:00 PM restores the full 1-hour duration (8:00 PM -> 9:00 PM)
    expect(applyQuickStartChange(20 * 60, desiredDuration)).toEqual({ start: 20 * 60, end: 21 * 60 });
    // Custom 90-minute duration also survives midnight clamping
    expect(applyQuickStartChange(23 * 60, 90)).toEqual({ start: 23 * 60, end: 1440 });
    expect(applyQuickStartChange(19 * 60, 90)).toEqual({ start: 19 * 60, end: 20 * 60 + 30 });
    // 11:59 PM is accepted without silently clamping down to 11:45 PM
    expect(applyQuickStartChange(23 * 60 + 59, 60)).toEqual({ start: 23 * 60 + 59, end: 1440 });
  });

  it('rejects 24:00 as a Start time and labels midnight End as (+1 day)', () => {
    expect(applyQuickStartChange(1440, 60)).toBeUndefined();
    expect(applyQuickStartChange(-15, 60)).toBeUndefined();
    expect(parseClockTime('24:00', { allowMidnightEnd: false })).toBeUndefined();
    expect(parseClockTime('12:00 AM (+1 day)', { allowMidnightEnd: false })).toBeUndefined();
    expect(parseClockTime('24:00', { allowMidnightEnd: true })).toBe(1440);
    expect(formatNextDayMidnight('12h')).toBe('12:00 AM (+1 day)');
    expect(formatNextDayMidnight('24h')).toBe('00:00 (+1 day)');
    expect(formatClockTimeValue('24:00', '12h', { allowMidnightEnd: true })).toBe('12:00 AM (+1 day)');
    expect(formatClockTimeValue('24:00', '24h', { allowMidnightEnd: true })).toBe('00:00 (+1 day)');
  });

  it('resolves midnight End on late-night events and validates Start/End ordering', () => {
    // Midnight (0) after a positive start maps to next-day midnight (1440).
    expect(resolveQuickEndChange(0, 23 * 60)).toBe(1440);
    // Midnight (0) when start is already 0 stays 0 so validation flags End <= Start.
    expect(resolveQuickEndChange(0, 0)).toBe(0);
    // Earlier End values are preserved rather than silently dropped so validation catches them.
    expect(resolveQuickEndChange(9 * 60, 10 * 60)).toBe(9 * 60);

    expect(validateQuickTiming({ start: 10 * 60, end: 11 * 60, allDay: false })).toBeUndefined();
    expect(validateQuickTiming({ start: 23 * 60 + 30, end: 1440, allDay: false })).toBeUndefined();
    expect(validateQuickTiming({ start: 10 * 60, end: 10 * 60, allDay: false })).toEqual({
      field: 'end',
      message: 'End time must be after start time.',
    });
    expect(validateQuickTiming({ start: 10 * 60, end: 9 * 60, allDay: false })).toEqual({
      field: 'end',
      message: 'End time must be after start time.',
    });
    expect(validateQuickTiming({ start: 1440, end: 1440, allDay: false })).toEqual({
      field: 'start',
      message: 'Start time must be before midnight.',
    });
    // All-day drafts ignore timed clock bounds.
    expect(validateQuickTiming({ start: 10 * 60, end: 9 * 60, allDay: true })).toBeUndefined();
  });
});
