import {
  addCivilDays,
  addCivilMonths,
  allDayExclusiveEndToInclusive,
  allDayInclusiveEndToExclusive,
  calendarDateTimePrefsFromServer,
  combineWallDateTime,
  diffCivilDays,
  firstOfWeek,
  formatEventRange,
  formatWallDate,
  formatWallDateTimeLabel,
  formatWallTime,
  getOrderedWeekdays,
  isValidCivilDate,
  monthGridDays,
  nextWholeHourWallRange,
  parseClockTime,
  parseUserDateInput,
  parseWallDateTime,
  shiftEndForStartChange,
  splitWallDateTime,
  toggleAllDayWindow,
  validateAllDayRange,
  validateTimedRange,
  weekdayOfCivilDate,
} from './wall-clock';

describe('calendar-primitives/wall-clock', () => {
  describe('preferences extraction', () => {
    it('extracts defaults and server preferences cleanly', () => {
      expect(calendarDateTimePrefsFromServer(undefined)).toEqual({
        timezone: '',
        timeFormat: '12h',
        weekStart: 'sunday',
        dateFormat: 'auto',
      });

      expect(
        calendarDateTimePrefsFromServer({
          calendar_timezone: 'Europe/Berlin',
          calendar_time_format: '24h',
          calendar_week_start: 'monday',
          date_format: 'dmy',
        }),
      ).toEqual({
        timezone: 'Europe/Berlin',
        timeFormat: '24h',
        weekStart: 'monday',
        dateFormat: 'dmy',
      });
    });
  });

  describe('civil dates and week-start handling', () => {
    it('validates civil dates including leap years and rejects invalid dates', () => {
      expect(isValidCivilDate('2024-02-29')).toBe(true);
      expect(isValidCivilDate('2025-02-29')).toBe(false);
      expect(isValidCivilDate('2026-04-31')).toBe(false);
      expect(isValidCivilDate('2026-13-01')).toBe(false);
      expect(isValidCivilDate('2026-06-15T10:00:00')).toBe(false);
      expect(isValidCivilDate('')).toBe(false);
    });

    it('performs civil day and month arithmetic without timezone drift', () => {
      expect(addCivilDays('2026-03-07', 2)).toBe('2026-03-09');
      expect(addCivilDays('2024-02-28', 1)).toBe('2024-02-29');
      expect(addCivilDays('2026-01-01', -1)).toBe('2025-12-31');
      expect(addCivilMonths('2026-01-31', 1)).toBe('2026-02-28');
      expect(addCivilMonths('2024-01-31', 1)).toBe('2024-02-29');
      expect(diffCivilDays('2026-03-07', '2026-03-10')).toBe(3);
      expect(diffCivilDays('2026-03-10', '2026-03-07')).toBe(-3);
      expect(weekdayOfCivilDate('2026-06-15')).toBe(1); // Monday
      expect(weekdayOfCivilDate('2026-06-14')).toBe(0); // Sunday
    });

    it('respects calendar_week_start (sunday vs monday) for firstOfWeek, ordered weekdays, and month grids', () => {
      // 2026-06-17 is a Wednesday
      expect(firstOfWeek('2026-06-17', 'sunday')).toBe('2026-06-14');
      expect(firstOfWeek('2026-06-17', 'monday')).toBe('2026-06-15');
      // 2026-06-14 is a Sunday
      expect(firstOfWeek('2026-06-14', 'sunday')).toBe('2026-06-14');
      expect(firstOfWeek('2026-06-14', 'monday')).toBe('2026-06-08');

      expect(getOrderedWeekdays('sunday').map((d) => d.code)).toEqual([
        'SU',
        'MO',
        'TU',
        'WE',
        'TH',
        'FR',
        'SA',
      ]);
      expect(getOrderedWeekdays('monday').map((d) => d.code)).toEqual([
        'MO',
        'TU',
        'WE',
        'TH',
        'FR',
        'SA',
        'SU',
      ]);

      const sunGrid = monthGridDays('2026-06-15', 'sunday');
      const monGrid = monthGridDays('2026-06-15', 'monday');
      expect(sunGrid.length % 7).toBe(0);
      expect(monGrid.length % 7).toBe(0);
      expect(sunGrid[0]).toBe('2026-05-31'); // June 1, 2026 is Monday -> Sunday start pulls May 31
      expect(monGrid[0]).toBe('2026-06-01');
    });
  });

  describe('date and time formatting across 12h/24h, mdy/dmy/ymd/auto, and DST', () => {
    it('formats dates across mdy, dmy, ymd, and auto', () => {
      const date = '2026-12-09';
      expect(formatWallDate(date, { dateFormat: 'mdy', locale: 'en-US' }, 'numeric')).toBe(
        '12/09/2026',
      );
      expect(formatWallDate(date, { dateFormat: 'dmy', locale: 'en-US' }, 'numeric')).toBe(
        '09/12/2026',
      );
      expect(formatWallDate(date, { dateFormat: 'ymd', locale: 'en-US' }, 'numeric')).toBe(
        '2026-12-09',
      );
      expect(formatWallDate(date, { dateFormat: 'auto', locale: 'en-US' }, 'numeric')).toBe(
        '12/09/2026',
      );

      expect(formatWallDate(date, { dateFormat: 'mdy', locale: 'en-US' }, 'short')).toBe('Dec 9');
      expect(formatWallDate(date, { dateFormat: 'dmy', locale: 'en-US' }, 'short')).toBe('9 Dec');
      expect(formatWallDate(date, { dateFormat: 'ymd', locale: 'en-US' }, 'short')).toBe(
        '2026-12-09',
      );

      expect(formatWallDate(date, { dateFormat: 'mdy', locale: 'en-US' }, 'medium')).toBe(
        'Dec 9, 2026',
      );
      expect(formatWallDate(date, { dateFormat: 'dmy', locale: 'en-US' }, 'medium')).toBe(
        '9 Dec 2026',
      );
      expect(formatWallDate(date, { dateFormat: 'ymd', locale: 'en-US' }, 'medium')).toBe(
        '2026-12-09',
      );

      expect(formatWallDate(date, { dateFormat: 'mdy', locale: 'en-US' }, 'long')).toBe(
        'December 9, 2026',
      );
      expect(formatWallDate(date, { dateFormat: 'dmy', locale: 'en-US' }, 'long')).toBe(
        '9 December 2026',
      );
      expect(formatWallDate(date, { dateFormat: 'ymd', locale: 'en-US' }, 'long')).toBe(
        '2026-12-09',
      );
    });

    it('formats wall-clock times and UTC instants across 12h and 24h including DST shifts', () => {
      // Floating wall-clock strings stay unshifted regardless of timezone
      expect(
        formatWallTime('2026-06-15T14:30:00', {
          timeFormat: '12h',
          timezone: 'Asia/Tokyo',
          locale: 'en-US',
        }),
      ).toBe('2:30 PM');
      expect(
        formatWallTime('2026-06-15T14:30:00', {
          timeFormat: '24h',
          timezone: 'Asia/Tokyo',
          locale: 'en-US',
        }),
      ).toBe('14:30');
      expect(
        formatWallTime('2026-06-15T00:05:00', {
          timeFormat: '24h',
          locale: 'en-US',
        }),
      ).toBe('00:05');

      // Zoned UTC instant projected across NY spring-forward DST boundary:
      // 2026-03-08T06:30:00Z = 01:30 EST; 2026-03-08T07:30:00Z = 03:30 EDT
      expect(
        formatWallTime('2026-03-08T06:30:00Z', {
          timeFormat: '12h',
          timezone: 'America/New_York',
          locale: 'en-US',
        }),
      ).toBe('1:30 AM');
      expect(
        formatWallTime('2026-03-08T07:30:00Z', {
          timeFormat: '12h',
          timezone: 'America/New_York',
          locale: 'en-US',
        }),
      ).toBe('3:30 AM');
      expect(
        formatWallTime('2026-03-08T07:30:00Z', {
          timeFormat: '24h',
          timezone: 'America/New_York',
          locale: 'en-US',
        }),
      ).toBe('03:30');
    });

    it('formats combined date-time labels respecting both date_format and calendar_time_format', () => {
      expect(
        formatWallDateTimeLabel('2026-12-09T14:30:00', {
          dateFormat: 'mdy',
          timeFormat: '12h',
          locale: 'en-US',
        }),
      ).toBe('Dec 9, 2026, 2:30 PM');
      expect(
        formatWallDateTimeLabel('2026-12-09T14:30:00', {
          dateFormat: 'dmy',
          timeFormat: '24h',
          locale: 'en-US',
        }),
      ).toBe('9 Dec 2026, 14:30');
      expect(
        formatWallDateTimeLabel('2026-12-09T14:30:00', {
          dateFormat: 'ymd',
          timeFormat: '24h',
          locale: 'en-US',
        }),
      ).toBe('2026-12-09, 14:30');
    });

    it('formats single-day all-day, multi-day all-day (exclusive end), and timed event ranges', () => {
      const singleAllDay = formatEventRange('2026-06-10', '2026-06-11', {
        allDay: true,
        prefs: { dateFormat: 'mdy', timeFormat: '12h', locale: 'en-US' },
      });
      expect(singleAllDay.dateLabel).toBe('Jun 10, 2026');
      expect(singleAllDay.timeLabel).toBe('All day');
      expect(singleAllDay.summary).toBe('Jun 10, 2026 · All day');

      const multiAllDay = formatEventRange('2026-06-10', '2026-06-13', {
        allDay: true,
        prefs: { dateFormat: 'dmy', timeFormat: '24h', locale: 'en-US' },
      });
      expect(multiAllDay.dateLabel).toBe('10 Jun 2026 – 12 Jun 2026');
      expect(multiAllDay.timeLabel).toBe('All day');

      const timedSameDay = formatEventRange('2026-06-10T09:00:00', '2026-06-10T10:30:00', {
        allDay: false,
        prefs: { dateFormat: 'ymd', timeFormat: '24h', locale: 'en-US' },
      });
      expect(timedSameDay.summary).toBe('2026-06-10 · 09:00 – 10:30');
    });
  });

  describe('parsing wall-clock strings, clock inputs, and user dates', () => {
    it('parses and splits/combines wall-clock date-time values', () => {
      expect(parseWallDateTime('2026-06-15T09:30')).toEqual({
        year: 2026,
        month: 6,
        day: 15,
        hour: 9,
        minute: 30,
        second: 0,
      });
      expect(parseWallDateTime('2026-06-15T25:00:00')).toBeNull();
      expect(parseWallDateTime('2026-02-30T10:00:00')).toBeNull();

      expect(splitWallDateTime('2026-06-15T09:30:00')).toEqual({
        date: '2026-06-15',
        time: '09:30',
      });
      expect(splitWallDateTime('2026-06-15T09:30:45')).toEqual({
        date: '2026-06-15',
        time: '09:30:45',
      });
      expect(splitWallDateTime('2026-06-15')).toEqual({
        date: '2026-06-15',
        time: '',
      });

      expect(combineWallDateTime('2026-06-15', '09:30')).toBe('2026-06-15T09:30:00');
      expect(combineWallDateTime('2026-06-15', '24:00')).toBe('2026-06-16T00:00:00');
    });

    it('parses 12h and 24h clock strings', () => {
      expect(parseClockTime('14:30')).toEqual({ hour: 14, minute: 30, second: 0 });
      expect(parseClockTime('2:30 PM')).toEqual({ hour: 14, minute: 30, second: 0 });
      expect(parseClockTime('12:00 AM')).toEqual({ hour: 0, minute: 0, second: 0 });
      expect(parseClockTime('12:15 pm')).toEqual({ hour: 12, minute: 15, second: 0 });
      expect(parseClockTime('9am')).toEqual({ hour: 9, minute: 0, second: 0 });
      expect(parseClockTime('25:00')).toBeNull();
      expect(parseClockTime('13:00 PM')).toBeNull();
    });

    it('parses user-typed dates according to date_format and ISO fallback', () => {
      expect(parseUserDateInput('12/09/2026', 'mdy')).toBe('2026-12-09');
      expect(parseUserDateInput('09/12/2026', 'dmy')).toBe('2026-12-09');
      expect(parseUserDateInput('2026-12-09', 'ymd')).toBe('2026-12-09');
      expect(parseUserDateInput('2026-12-09', 'mdy')).toBe('2026-12-09');
      expect(parseUserDateInput('31/02/2026', 'dmy')).toBeNull();
    });
  });

  describe('all-day exclusive-end handling and range validation', () => {
    it('converts between exclusive API end and inclusive UI end dates', () => {
      expect(allDayExclusiveEndToInclusive('2026-06-11')).toBe('2026-06-10');
      expect(allDayInclusiveEndToExclusive('2026-06-10')).toBe('2026-06-11');
      expect(allDayExclusiveEndToInclusive('2026-03-01')).toBe('2026-02-28');
      expect(allDayExclusiveEndToInclusive('not-a-date')).toBe('');
    });

    it('validates all-day ranges in exclusive and inclusive modes', () => {
      expect(validateAllDayRange('2026-06-10', '2026-06-11')).toEqual({
        valid: true,
        days: 1,
        start: '2026-06-10',
        exclusiveEnd: '2026-06-11',
        inclusiveEnd: '2026-06-10',
      });
      // Exclusive end equal to start is invalid (0-day event)
      expect(validateAllDayRange('2026-06-10', '2026-06-10').valid).toBe(false);
      // Inclusive end equal to start is a valid 1-day event
      expect(validateAllDayRange('2026-06-10', '2026-06-10', { endInclusive: true })).toEqual({
        valid: true,
        days: 1,
        start: '2026-06-10',
        exclusiveEnd: '2026-06-11',
        inclusiveEnd: '2026-06-10',
      });
      // End before start is invalid
      expect(validateAllDayRange('2026-06-12', '2026-06-10', { endInclusive: true }).valid).toBe(
        false,
      );
      expect(validateAllDayRange('2026-02-30', '2026-03-02').valid).toBe(false);
    });

    it('validates timed ranges and preserves duration on start shift and all-day round-trip', () => {
      expect(validateTimedRange('2026-06-10T09:00:00', '2026-06-10T10:00:00', 'America/New_York')).toEqual({
        valid: true,
        durationMs: 3_600_000,
      });
      expect(validateTimedRange('2026-06-10T10:00:00', '2026-06-10T09:00:00', 'America/New_York').valid).toBe(false);
      expect(validateTimedRange('2026-06-10T10:00:00', '2026-06-10T10:00:00').valid).toBe(false);

      // Shift timed event start preserves 90-minute duration
      expect(
        shiftEndForStartChange('2026-06-10T09:00:00', '2026-06-10T10:30:00', '2026-06-10T13:00:00', false),
      ).toBe('2026-06-10T14:30:00');
      // Shift all-day start preserves 3-day span
      expect(shiftEndForStartChange('2026-06-10', '2026-06-13', '2026-06-20', true)).toBe(
        '2026-06-23',
      );

      // Toggle timed -> all-day -> timed preserves prior clock times and timezone
      const toAllDay = toggleAllDayWindow(
        {
          start: '2026-06-10T14:15:00',
          end: '2026-06-10T15:45:00',
          allDay: false,
          timezone: 'America/New_York',
        },
        true,
        'UTC',
      );
      expect(toAllDay.allDay).toBe(true);
      expect(toAllDay.start).toBe('2026-06-10');
      expect(toAllDay.end).toBe('2026-06-11');

      const backToTimed = toggleAllDayWindow(
        {
          start: toAllDay.start,
          end: toAllDay.end,
          allDay: true,
          timezone: toAllDay.timezone,
        },
        false,
        'UTC',
        toAllDay.remembered,
      );
      expect(backToTimed.allDay).toBe(false);
      expect(backToTimed.start).toBe('2026-06-10T14:15:00');
      expect(backToTimed.end).toBe('2026-06-10T15:45:00');
      expect(backToTimed.timezone).toBe('America/New_York');
    });

    it('computes next whole-hour 1-hour range in the given timezone', () => {
      // 2026-06-15T13:20:00Z = 09:20 EDT in America/New_York -> next whole hour is 10:00-11:00
      expect(
        nextWholeHourWallRange(new Date('2026-06-15T13:20:00Z'), 'America/New_York'),
      ).toEqual({
        start: '2026-06-15T10:00:00',
        end: '2026-06-15T11:00:00',
        timezone: 'America/New_York',
      });
    });
  });
});
