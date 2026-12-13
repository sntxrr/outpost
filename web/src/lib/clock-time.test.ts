import { describe, expect, it } from 'vitest';
import {
  buildClockTimeOptions,
  clockTimeToMinutes,
  clockTimeToSeconds,
  DAY_MINUTES,
  durationLabel,
  endSuggestions,
  findNearestOptionIndex,
  formatClockTimeValue,
  formatNextDayMidnight,
  hasNonZeroSeconds,
  minutesToClockTime,
  nextWholeHourRange,
  normalizeClockTimeValue,
  parseClockTime,
  parseClockTimeParts,
  parseClockTimeValue,
  startSuggestions,
  wallTime,
} from './clock-time';

describe('clock-time parsing', () => {
  it('parses 12h, 24h, compact, and seconds inputs cleanly', () => {
    expect(parseClockTime('13:00')).toBe(780);
    expect(parseClockTime('1pm')).toBe(780);
    expect(parseClockTime('1:30 PM')).toBe(810);
    expect(parseClockTime('12:15 a.m.')).toBe(15);
    expect(parseClockTime('12:15 p.m.')).toBe(735);
    expect(parseClockTime('12 pm')).toBe(720);
    expect(parseClockTime('12 am')).toBe(0);
    expect(parseClockTime('0930')).toBe(570);
    expect(parseClockTime('930')).toBe(570);
    expect(parseClockTime('9')).toBe(540);
    expect(parseClockTime('0:00')).toBe(0);
    expect(parseClockTime('00:00')).toBe(0);
    expect(parseClockTime('23:59')).toBe(1439);
    expect(parseClockTime('24:00')).toBe(DAY_MINUTES);
    expect(parseClockTime('14h30')).toBe(870);
    expect(parseClockTime('9.30')).toBe(570);
    expect(parseClockTime('1.30pm')).toBe(810);
    expect(parseClockTime('12.30')).toBe(750);
    expect(parseClockTimeValue('9.30')).toBe('09:30');
    expect(parseClockTimeValue('1.30pm')).toBe('13:30');

    expect(parseClockTimeParts('14:30:15')).toEqual({ hours: 14, minutes: 30, seconds: 15 });
    expect(parseClockTimeParts('2:30:45 PM')).toEqual({ hours: 14, minutes: 30, seconds: 45 });
    expect(parseClockTimeParts('12:00:05 am')).toEqual({ hours: 0, minutes: 0, seconds: 5 });
    expect(parseClockTimeParts('09:15:00')).toEqual({ hours: 9, minutes: 15, seconds: 0 });
  });

  it('rejects invalid strings and enforces allowMidnightEnd for 24:00 and (+1 day) labels', () => {
    for (const bad of [
      '',
      '   ',
      'noon',
      'abc',
      '25:00',
      '24:01',
      '24:00:01',
      '13pm',
      '13 am',
      '0 am',
      '0 pm',
      '9:75',
      '9:30:60',
      '1.5',
      '9:30 AM (+1 day)',
      '01:00 (+1 day)',
    ]) {
      expect(parseClockTime(bad), `expected ${JSON.stringify(bad)} to be rejected`).toBeUndefined();
      expect(parseClockTimeParts(bad), `expected parts for ${JSON.stringify(bad)} to be rejected`).toBeUndefined();
    }

    // Start times reject 24:00 and (+1 day) midnight labels.
    expect(parseClockTime('24:00', { allowMidnightEnd: false })).toBeUndefined();
    expect(parseClockTime('24:00:00', { allowMidnightEnd: false })).toBeUndefined();
    expect(parseClockTime('12:00 AM (+1 day)', { allowMidnightEnd: false })).toBeUndefined();
    expect(parseClockTime('00:00 (+1 day)', { allowMidnightEnd: false })).toBeUndefined();
    expect(parseClockTimeValue('24:00', { allowMidnightEnd: false })).toBeUndefined();

    // End times accept 24:00 and (+1 day) midnight labels.
    expect(parseClockTime('24:00', { allowMidnightEnd: true })).toBe(1440);
    expect(parseClockTime('12:00 AM (+1 day)', { allowMidnightEnd: true })).toBe(1440);
    expect(parseClockTime('00:00 (+1 day)', { allowMidnightEnd: true })).toBe(1440);
    expect(parseClockTimeValue('12:00 AM (+1 day)', { allowMidnightEnd: true })).toBe('24:00');
    expect(parseClockTimeValue('00:00 (+1 day)', { allowMidnightEnd: true })).toBe('24:00');
  });

  it('resolves context-aware 12h shorthand using referenceMinutes while keeping 24h and explicit meridiems exact', () => {
    // Afternoon shorthand: "4:30" after 2:00 PM (840) -> 4:30 PM (990).
    expect(parseClockTime('4:30', { timeFormat: '12h', referenceMinutes: 840 })).toBe(990);
    expect(parseClockTime('4', { timeFormat: '12h', referenceMinutes: 840 })).toBe(960);
    expect(parseClockTimeValue('4:30', { timeFormat: '12h', referenceMinutes: 840 })).toBe('16:30');

    // Afternoon reference with an earlier afternoon hour stays in PM (1:30 after 2:00 PM -> 1:30 PM, not 1:30 AM).
    expect(parseClockTime('1:30', { timeFormat: '12h', referenceMinutes: 840 })).toBe(810);

    // Morning reference: "11:30" after 10:00 AM stays AM; "1:30" after 10:00 AM resolves to 1:30 PM.
    expect(parseClockTime('11:30', { timeFormat: '12h', referenceMinutes: 600 })).toBe(690);
    expect(parseClockTime('1:30', { timeFormat: '12h', referenceMinutes: 600 })).toBe(810);

    // Noon & midnight transitions around 12:xx.
    expect(parseClockTime('12:30', { timeFormat: '12h', referenceMinutes: 15 })).toBe(30); // 12:15 AM -> 12:30 AM
    expect(parseClockTime('12:00', { timeFormat: '12h', referenceMinutes: 690 })).toBe(720); // 11:30 AM -> 12:00 PM
    expect(parseClockTime('12:30', { timeFormat: '12h', referenceMinutes: 690 })).toBe(750); // 11:30 AM -> 12:30 PM
    expect(parseClockTime('12:30', { timeFormat: '12h', referenceMinutes: 720 })).toBe(750); // 12:00 PM -> 12:30 PM
    expect(parseClockTime('12:00', { timeFormat: '12h', referenceMinutes: 1380, allowMidnightEnd: true })).toBe(1440); // 11:00 PM -> midnight (+1 day)
    expect(parseClockTime('12:00', { timeFormat: '12h', referenceMinutes: 1380, allowMidnightEnd: false })).toBe(720);

    // Explicit AM/PM always wins over referenceMinutes.
    expect(parseClockTime('4:30 AM', { timeFormat: '12h', referenceMinutes: 840 })).toBe(270);
    expect(parseClockTime('11:00 PM', { timeFormat: '12h', referenceMinutes: 600 })).toBe(1380);

    // Leading-zero 24h notation and explicit 24h mode never shift to PM.
    expect(parseClockTime('04:30', { timeFormat: '12h', referenceMinutes: 840 })).toBe(270);
    expect(parseClockTime('4:30', { timeFormat: '24h', referenceMinutes: 840 })).toBe(270);
  });
});

describe('HH:MM[:SS] value model and formatting', () => {
  it('preserves seconds only when non-zero and strips :00 cleanly', () => {
    expect(normalizeClockTimeValue('09:30')).toBe('09:30');
    expect(normalizeClockTimeValue('09:30:00')).toBe('09:30');
    expect(normalizeClockTimeValue('09:30:15')).toBe('09:30:15');
    expect(normalizeClockTimeValue('00:00:00')).toBe('00:00');
    expect(normalizeClockTimeValue('00:00:01')).toBe('00:00:01');
    expect(normalizeClockTimeValue('24:00')).toBe('');
    expect(normalizeClockTimeValue('24:00', { allowMidnightEnd: true })).toBe('24:00');
    expect(normalizeClockTimeValue('24:00:00', { allowMidnightEnd: true })).toBe('24:00');
    expect(normalizeClockTimeValue('24:00:01', { allowMidnightEnd: true })).toBe('');
    expect(normalizeClockTimeValue('')).toBe('');
    expect(normalizeClockTimeValue('invalid')).toBe('');

    expect(parseClockTimeValue('2:30:00 PM')).toBe('14:30');
    expect(parseClockTimeValue('2:30:15 PM')).toBe('14:30:15');
    expect(parseClockTimeValue('09:05:30')).toBe('09:05:30');
    expect(parseClockTimeValue('09:05:00')).toBe('09:05');

    expect(hasNonZeroSeconds('')).toBe(false);
    expect(hasNonZeroSeconds('09:30')).toBe(false);
    expect(hasNonZeroSeconds('09:30:00')).toBe(false);
    expect(hasNonZeroSeconds('2027-03-16T09:30:00')).toBe(false);
    expect(hasNonZeroSeconds('09:30:15')).toBe(true);
    expect(hasNonZeroSeconds('2027-03-16T09:30:15')).toBe(true);
  });

  it('formats 12h and 24h values, displaying seconds only when non-zero and (+1 day) for 24:00', () => {
    expect(formatClockTimeValue('09:30', '12h', { locale: 'en-US' })).toBe('9:30 AM');
    expect(formatClockTimeValue('09:30', '24h', { locale: 'en-US' })).toBe('09:30');
    expect(formatClockTimeValue('09:30:00', '12h', { locale: 'en-US' })).toBe('9:30 AM');
    expect(formatClockTimeValue('09:30:15', '12h', { locale: 'en-US' })).toBe('9:30:15 AM');
    expect(formatClockTimeValue('14:05:30', '24h', { locale: 'en-US' })).toBe('14:05:30');
    expect(formatClockTimeValue('24:00', '12h', { allowMidnightEnd: true, locale: 'en-US' })).toBe('12:00 AM (+1 day)');
    expect(formatClockTimeValue('24:00', '24h', { allowMidnightEnd: true, locale: 'en-US' })).toBe('00:00 (+1 day)');
    expect(formatClockTimeValue('24:00', '12h', { allowMidnightEnd: false, locale: 'en-US' })).toBe('');
    expect(formatNextDayMidnight('12h', 'en-US')).toBe('12:00 AM (+1 day)');
    expect(formatNextDayMidnight('24h', 'en-US')).toBe('00:00 (+1 day)');
  });

  it('converts between minutes, seconds, and canonical HH:MM[:SS]', () => {
    expect(minutesToClockTime(0)).toBe('00:00');
    expect(minutesToClockTime(870)).toBe('14:30');
    expect(minutesToClockTime(1440)).toBe('');
    expect(minutesToClockTime(1440, { allowMidnightEnd: true })).toBe('24:00');

    expect(clockTimeToMinutes('14:30')).toBe(870);
    expect(clockTimeToMinutes('14:30:45')).toBe(870);
    expect(clockTimeToMinutes('24:00')).toBeUndefined();
    expect(clockTimeToMinutes('24:00', { allowMidnightEnd: true })).toBe(1440);

    expect(clockTimeToSeconds('14:30:45')).toBe(14 * 3600 + 30 * 60 + 45);
    expect(clockTimeToSeconds('24:00', { allowMidnightEnd: true })).toBe(86400);
  });
});

describe('clock-time option builders and helpers', () => {
  it('builds 30-minute and 15-minute full-day option lists with no seconds', () => {
    const halfHour = buildClockTimeOptions({ format: '12h', stepMinutes: 30, locale: 'en-US' });
    expect(halfHour).toHaveLength(48);
    expect(halfHour[0]).toEqual({ value: '00:00', minutes: 0, display: '12:00 AM' });
    expect(halfHour[28]).toEqual({ value: '14:00', minutes: 840, display: '2:00 PM' });
    expect(halfHour[47]).toEqual({ value: '23:30', minutes: 1410, display: '11:30 PM' });

    const quarterHour = buildClockTimeOptions({ format: '24h', stepMinutes: 15, locale: 'en-US' });
    expect(quarterHour).toHaveLength(96);
    expect(quarterHour[0]).toEqual({ value: '00:00', minutes: 0, display: '00:00' });
    expect(quarterHour[95]).toEqual({ value: '23:45', minutes: 1425, display: '23:45' });
  });

  it('builds end-time options with duration labels and next-day midnight (+1 day)', () => {
    const end12 = buildClockTimeOptions({
      format: '12h',
      stepMinutes: 15,
      referenceMinutes: 1380, // 11:00 PM
      showDuration: true,
      allowMidnightEnd: true,
      locale: 'en-US',
    });
    expect(end12).toEqual([
      { value: '23:15', minutes: 1395, display: '11:15 PM', duration: '15 min' },
      { value: '23:30', minutes: 1410, display: '11:30 PM', duration: '30 min' },
      { value: '23:45', minutes: 1425, display: '11:45 PM', duration: '45 min' },
      { value: '24:00', minutes: 1440, display: '12:00 AM (+1 day)', duration: '1 hr', nextDay: true },
    ]);

    const end24 = buildClockTimeOptions({
      format: '24h',
      stepMinutes: 15,
      referenceMinutes: 1410, // 23:30
      showDuration: true,
      allowMidnightEnd: true,
      locale: 'en-US',
    });
    expect(end24).toEqual([
      { value: '23:45', minutes: 1425, display: '23:45', duration: '15 min' },
      { value: '24:00', minutes: 1440, display: '00:00 (+1 day)', duration: '30 min', nextDay: true },
    ]);
  });

  it('appends next-day midnight cleanly even when referenceMinutes is not aligned to stepMinutes', () => {
    const endUnaligned = buildClockTimeOptions({
      format: '24h',
      stepMinutes: 15,
      referenceMinutes: 1420, // 23:40
      showDuration: true,
      allowMidnightEnd: true,
      locale: 'en-US',
    });
    expect(endUnaligned).toEqual([
      { value: '23:55', minutes: 1435, display: '23:55', duration: '15 min' },
      { value: '24:00', minutes: 1440, display: '00:00 (+1 day)', duration: '20 min', nextDay: true },
    ]);
  });

  it('finds exact or nearest option index for auto-scroll including values with non-zero seconds', () => {
    const options = buildClockTimeOptions({ format: '24h', stepMinutes: 30, locale: 'en-US' });
    expect(findNearestOptionIndex(options, '14:00')).toBe(28);
    expect(findNearestOptionIndex(options, '14:10:45')).toBe(28);
    expect(findNearestOptionIndex(options, '14:20')).toBe(29);
    expect(findNearestOptionIndex(options, '')).toBe(-1);
  });

  it('keeps backwards-compatible durationLabel, startSuggestions, endSuggestions, wallTime, and nextWholeHourRange', () => {
    expect(durationLabel(15)).toBe('15 min');
    expect(durationLabel(60)).toBe('1 hr');
    expect(durationLabel(90)).toBe('1 hr 30 min');

    expect(startSuggestions('24h')).toHaveLength(48);
    expect(endSuggestions(675, '24h')[0]).toEqual({ value: '11:30', label: '15 min' });
    expect(endSuggestions(1410, '24h').map((o) => o.value)).toEqual(['23:45', '00:00']);

    expect(wallTime('2027-03-16', 675)).toBe('2027-03-16T11:15:00');
    expect(wallTime('2027-03-16', 1440)).toBe('2027-03-17T00:00:00');

    const utcWall = (d: Date) => d.toISOString().slice(0, 19);
    expect(nextWholeHourRange(new Date('2027-03-16T13:29:27Z'), utcWall)).toEqual({
      start: '2027-03-16T14:00:00',
      end: '2027-03-16T15:00:00',
    });
  });
});
