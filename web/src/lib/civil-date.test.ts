import { afterEach, describe, expect, it } from 'vitest';
import {
  addDays,
  addMonths,
  civilDate,
  civilKey,
  firstOfWeek,
  formatDate,
  isDateInRange,
  isValidCivilDate,
  isoWeekNumber,
  monthDays,
  nextMonday,
} from './civil-date';
import { resetDateTimePreferencesForTests, setDateTimePreferences } from './date-time';

afterEach(() => {
  resetDateTimePreferencesForTests();
});

describe('isValidCivilDate', () => {
  it('accepts valid YYYY-MM-DD civil dates including leap days and boundary years', () => {
    expect(isValidCivilDate('2026-12-09')).toBe(true);
    expect(isValidCivilDate('2024-02-29')).toBe(true);
    expect(isValidCivilDate('2000-02-29')).toBe(true);
    expect(isValidCivilDate('0001-01-01')).toBe(true);
    expect(isValidCivilDate('9999-12-31')).toBe(true);
  });

  it('rejects impossible calendar dates, non-ISO strings, and non-strings', () => {
    expect(isValidCivilDate('')).toBe(false);
    expect(isValidCivilDate('2026-02-29')).toBe(false);
    expect(isValidCivilDate('1900-02-29')).toBe(false);
    expect(isValidCivilDate('2026-04-31')).toBe(false);
    expect(isValidCivilDate('2026-13-01')).toBe(false);
    expect(isValidCivilDate('2026-00-10')).toBe(false);
    expect(isValidCivilDate('2026-01-00')).toBe(false);
    expect(isValidCivilDate('0000-01-01')).toBe(false);
    expect(isValidCivilDate('2026-1-5')).toBe(false);
    expect(isValidCivilDate('2026-12-09T00:00:00Z')).toBe(false);
    expect(isValidCivilDate(null)).toBe(false);
    expect(isValidCivilDate(undefined)).toBe(false);
    expect(isValidCivilDate(20261209)).toBe(false);
  });
});

describe('civilDate and civilKey', () => {
  it('round-trips civil dates at UTC midnight and clamps out-of-range years', () => {
    expect(civilKey(civilDate('2026-07-04'))).toBe('2026-07-04');
    expect(civilDate('0005-03-01').getUTCFullYear()).toBe(5);
    expect(civilKey(civilDate('0005-03-01'))).toBe('0005-03-01');

    const beforeEpoch = new Date(0);
    beforeEpoch.setUTCFullYear(0, 11, 31);
    expect(civilKey(beforeEpoch)).toBe('0001-01-01');

    const afterMax = new Date(0);
    afterMax.setUTCFullYear(10000, 0, 1);
    expect(civilKey(afterMax)).toBe('9999-12-31');
  });
});

describe('addDays and addMonths', () => {
  it('steps across month, leap-year, and year boundaries without DST drift', () => {
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDays('2024-02-28', 2)).toBe('2024-03-01');
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01');
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31');
    expect(addDays('2026-03-08', 1)).toBe('2026-03-09');
    expect(addDays('0001-01-01', -5)).toBe('0001-01-01');
    expect(addDays('9999-12-31', 5)).toBe('9999-12-31');
  });

  it('clamps end-of-month dates cleanly when adding or subtracting months', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2024-01-31', 1)).toBe('2024-02-29');
    expect(addMonths('2026-03-31', -1)).toBe('2026-02-28');
    expect(addMonths('2026-05-31', -1)).toBe('2026-04-30');
    expect(addMonths('2026-12-15', 1)).toBe('2027-01-15');
    expect(addMonths('2026-01-15', -1)).toBe('2025-12-15');
    expect(addMonths('2024-02-29', 12)).toBe('2025-02-28');
  });
});

describe('firstOfWeek and monthDays', () => {
  it('computes the start of week for both sunday and monday preferences', () => {
    // 2026-12-09 is Wednesday; 2026-12-06 is Sunday; 2026-12-07 is Monday.
    expect(firstOfWeek('2026-12-09', 'sunday')).toBe('2026-12-06');
    expect(firstOfWeek('2026-12-09', 'monday')).toBe('2026-12-07');
    expect(firstOfWeek('2026-12-06', 'sunday')).toBe('2026-12-06');
    expect(firstOfWeek('2026-12-06', 'monday')).toBe('2026-11-30');
    expect(firstOfWeek('2026-12-07', 'monday')).toBe('2026-12-07');
  });

  it('returns complete 7-day weeks covering the month for sunday and monday starts', () => {
    const sun = monthDays('2026-12-15', 'sunday');
    expect(sun.length % 7).toBe(0);
    expect(sun[0]).toBe('2026-11-29');
    expect(sun[sun.length - 1]).toBe('2027-01-02');
    expect(sun).toContain('2026-12-01');
    expect(sun).toContain('2026-12-31');

    const mon = monthDays('2026-12-15', 'monday');
    expect(mon.length % 7).toBe(0);
    expect(mon[0]).toBe('2026-11-30');
    expect(mon[mon.length - 1]).toBe('2027-01-03');
  });

  it('handles February exact-4-week months without extra trailing rows', () => {
    // Feb 2026 starts on Sunday Feb 1 and ends on Saturday Feb 28 (exact 28 days on Sunday start).
    const sunFeb = monthDays('2026-02-10', 'sunday');
    expect(sunFeb).toHaveLength(28);
    expect(sunFeb[0]).toBe('2026-02-01');
    expect(sunFeb[27]).toBe('2026-02-28');

    // On Monday start, Feb 1 is Sunday so it belongs to the preceding week starting Jan 26.
    const monFeb = monthDays('2026-02-10', 'monday');
    expect(monFeb).toHaveLength(35);
    expect(monFeb[0]).toBe('2026-01-26');
    expect(monFeb[34]).toBe('2026-03-01');
  });
});

describe('isoWeekNumber and nextMonday', () => {
  it('computes ISO-8601 week numbers across year boundaries', () => {
    expect(isoWeekNumber('2025-12-29')).toBe(1);
    expect(isoWeekNumber('2026-01-01')).toBe(1);
    expect(isoWeekNumber('2026-12-31')).toBe(53);
    expect(isoWeekNumber('2027-01-03')).toBe(53);
    expect(isoWeekNumber('2027-01-04')).toBe(1);
  });

  it('advances any weekday to the upcoming Monday (1..7 days ahead)', () => {
    // 2026-12-07 is Monday -> next Monday is 2026-12-14 (+7).
    expect(nextMonday('2026-12-07')).toBe('2026-12-14');
    // 2026-12-06 is Sunday -> next Monday is 2026-12-07 (+1).
    expect(nextMonday('2026-12-06')).toBe('2026-12-07');
    // 2026-12-09 is Wednesday -> next Monday is 2026-12-14 (+5).
    expect(nextMonday('2026-12-09')).toBe('2026-12-14');
    // 2026-12-12 is Saturday -> next Monday is 2026-12-14 (+2).
    expect(nextMonday('2026-12-12')).toBe('2026-12-14');
  });
});

describe('isDateInRange', () => {
  it('enforces inclusive min and max civil date bounds', () => {
    expect(isDateInRange('2026-05-10', '2026-05-10', '2026-05-20')).toBe(true);
    expect(isDateInRange('2026-05-20', '2026-05-10', '2026-05-20')).toBe(true);
    expect(isDateInRange('2026-05-09', '2026-05-10', '2026-05-20')).toBe(false);
    expect(isDateInRange('2026-05-21', '2026-05-10', '2026-05-20')).toBe(false);
    expect(isDateInRange('2026-05-09', undefined, '2026-05-20')).toBe(true);
    expect(isDateInRange('2026-05-21', '2026-05-10', undefined)).toBe(true);
    expect(isDateInRange('not-a-date', '2026-05-10', '2026-05-20')).toBe(false);
  });
});

describe('formatDate', () => {
  it('honors explicit and stored date_format preferences across styles', () => {
    expect(formatDate('2026-12-09', { dateStyle: 'short' }, 'mdy')).toBe('12/09/2026');
    expect(formatDate('2026-12-09', { dateStyle: 'short' }, 'dmy')).toBe('09/12/2026');
    expect(formatDate('2026-12-09', { dateStyle: 'short' }, 'ymd')).toBe('2026-12-09');
    expect(formatDate('2026-12-09', { dateStyle: 'medium' }, 'mdy')).toContain('Dec 9, 2026');
    expect(formatDate('2026-12-09', { dateStyle: 'medium' }, 'dmy')).toContain('9 Dec 2026');
    expect(formatDate('2026-12-09', { dateStyle: 'medium' }, 'ymd')).toBe('2026-12-09');
    expect(formatDate('2026-12-09', { dateStyle: 'full' }, 'ymd')).toMatch(/2026-12-09$/);

    setDateTimePreferences({ dateFormat: 'dmy' });
    expect(formatDate('2026-12-09', { dateStyle: 'short' })).toBe('09/12/2026');
    expect(formatDate('2026-12-09', { month: 'long', year: 'numeric' })).toMatch(/2026/);
  });
});
