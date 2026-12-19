import {
  formatRecurrenceSummary,
  normalizeRecurrenceRule,
  parseApiRecurrenceRule,
  parseRRuleToRecurrenceRule,
  serializeRecurrenceRuleToApi,
  serializeRecurrenceRuleToRRule,
  validateRecurrenceRule,
  weekdayCodeForDate,
} from './recurrence';
import type { RecurrenceRule } from './types';

describe('calendar-primitives/recurrence', () => {
  describe('normalization and API serialization/parsing round-trips', () => {
    it('round-trips every Outpost /api/v1 RecurrenceRule shape cleanly', () => {
      const rules: RecurrenceRule[] = [
        { frequency: 'none' },
        { frequency: 'daily' },
        { frequency: 'daily', interval: 3, count: 12 },
        { frequency: 'weekly', interval: 2, weekdays: ['MO', 'WE', 'FR'], until: '2026-12-31' },
        { frequency: 'monthly', monthly_by: 'date' },
        { frequency: 'monthly', interval: 2, monthly_by: 'weekday', count: 6 },
        { frequency: 'yearly', until: '2030-06-15' },
      ];

      for (const rule of rules) {
        const serialized = serializeRecurrenceRuleToApi(rule, { includeNone: true });
        expect(serialized).toBeDefined();
        const parsed = parseApiRecurrenceRule(serialized);
        expect(parsed).toEqual(normalizeRecurrenceRule(rule));
      }
    });

    it('omits none by default for optional invite payloads and strips default interval=1', () => {
      expect(serializeRecurrenceRuleToApi({ frequency: 'none' })).toBeUndefined();
      expect(serializeRecurrenceRuleToApi({ frequency: 'weekly', interval: 1 })).toEqual({
        frequency: 'weekly',
      });
      expect(
        normalizeRecurrenceRule({
          frequency: 'monthly',
          interval: 1,
          weekdays: ['MO'],
          monthly_by: 'weekday',
        }),
      ).toEqual({
        frequency: 'monthly',
        monthly_by: 'weekday',
      });
    });

    it('rejects malformed API objects cleanly when parsing', () => {
      expect(parseApiRecurrenceRule(null)).toBeNull();
      expect(parseApiRecurrenceRule({})).toBeNull();
      expect(parseApiRecurrenceRule({ frequency: 'hourly' })).toBeNull();
      expect(parseApiRecurrenceRule({ frequency: 'weekly', count: 5, until: '2026-12-31' })).toBeNull();
      expect(parseApiRecurrenceRule({ frequency: 'weekly', weekdays: ['XX'] })).toBeNull();
      expect(parseApiRecurrenceRule({ frequency: 'daily', interval: 1000 })).toBeNull();
    });
  });

  describe('RFC 5545 RRULE serialization and parsing round-trips', () => {
    it('serializes and parses RRULE strings across daily, weekly, monthly, yearly, count, and until', () => {
      const weekly: RecurrenceRule = {
        frequency: 'weekly',
        interval: 2,
        weekdays: ['MO', 'WE', 'FR'],
        count: 10,
      };
      const weeklyRRule = serializeRecurrenceRuleToRRule(weekly);
      expect(weeklyRRule).toBe('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR;COUNT=10');
      expect(parseRRuleToRecurrenceRule(weeklyRRule)).toEqual(weekly);
      expect(parseRRuleToRecurrenceRule(`RRULE:${weeklyRRule}`)).toEqual(weekly);

      const untilRule: RecurrenceRule = {
        frequency: 'daily',
        until: '2026-12-31',
      };
      const untilRRule = serializeRecurrenceRuleToRRule(untilRule);
      expect(untilRRule).toBe('FREQ=DAILY;UNTIL=20261231');
      expect(parseRRuleToRecurrenceRule(untilRRule)).toEqual(untilRule);

      // Timed UNTIL (YYYYMMDDTHHMMSSZ) parses back to YYYY-MM-DD
      expect(parseRRuleToRecurrenceRule('FREQ=YEARLY;UNTIL=20280615T235959Z')).toEqual({
        frequency: 'yearly',
        until: '2028-06-15',
      });

      // Monthly ordinal weekday round-trip with start date (2026-06-15 is 3rd Monday)
      const monthlyWeekday: RecurrenceRule = {
        frequency: 'monthly',
        monthly_by: 'weekday',
      };
      const monthlyRRule = serializeRecurrenceRuleToRRule(monthlyWeekday, '2026-06-15');
      expect(monthlyRRule).toBe('FREQ=MONTHLY;BYDAY=3MO');
      expect(parseRRuleToRecurrenceRule(monthlyRRule)).toEqual(monthlyWeekday);

      expect(serializeRecurrenceRuleToRRule({ frequency: 'none' })).toBe('');
      expect(parseRRuleToRecurrenceRule('')).toEqual({ frequency: 'none' });
    });

    it('returns null for unsupported advanced RRULE features instead of silently losing them', () => {
      expect(parseRRuleToRecurrenceRule('FREQ=HOURLY;INTERVAL=2')).toBeNull();
      expect(parseRRuleToRecurrenceRule('FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1')).toBeNull();
      expect(parseRRuleToRecurrenceRule('FREQ=WEEKLY;COUNT=5;UNTIL=20261231')).toBeNull();
    });
  });

  describe('validation against Outpost /api/v1 recurrence contract', () => {
    it('validates interval, count, mutual exclusion, until >= start, and start weekday membership', () => {
      expect(validateRecurrenceRule({ frequency: 'none' }).valid).toBe(true);
      expect(
        validateRecurrenceRule(
          { frequency: 'weekly', interval: 2, weekdays: ['MO', 'WE'], until: '2026-07-01' },
          '2026-06-15', // Monday
        ).valid,
      ).toBe(true);

      // Interval out of bounds
      expect(validateRecurrenceRule({ frequency: 'daily', interval: 0 }).valid).toBe(false);
      expect(validateRecurrenceRule({ frequency: 'daily', interval: 1000 }).valid).toBe(false);

      // Count out of bounds
      expect(validateRecurrenceRule({ frequency: 'daily', count: 0 }).valid).toBe(false);
      expect(validateRecurrenceRule({ frequency: 'daily', count: 10001 }).valid).toBe(false);

      // Count and until mutually exclusive
      expect(
        validateRecurrenceRule({ frequency: 'daily', count: 5, until: '2026-12-31' }).valid,
      ).toBe(false);

      // Until before start
      const untilBeforeStart = validateRecurrenceRule(
        { frequency: 'daily', until: '2026-06-10' },
        '2026-06-15T09:00:00',
      );
      expect(untilBeforeStart.valid).toBe(false);

      // Start date not on selected weekdays
      const missingStartWeekday = validateRecurrenceRule(
        { frequency: 'weekly', weekdays: ['TU', 'TH'] },
        '2026-06-15', // Monday
      );
      expect(missingStartWeekday.valid).toBe(false);

      expect(weekdayCodeForDate('2026-06-15')).toBe('MO');
      expect(weekdayCodeForDate('2026-06-14T09:00:00')).toBe('SU');
    });
  });

  describe('human-readable summary', () => {
    it('formats summaries matching Outpost /api/v1 conventions', () => {
      expect(formatRecurrenceSummary(undefined)).toBe('Does not repeat');
      expect(formatRecurrenceSummary({ frequency: 'none' })).toBe('Does not repeat');
      expect(formatRecurrenceSummary({ frequency: 'daily' })).toBe('Every day');
      expect(formatRecurrenceSummary({ frequency: 'daily', interval: 3 })).toBe('Every 3 days');
      expect(
        formatRecurrenceSummary({
          frequency: 'weekly',
          interval: 2,
          weekdays: ['MO', 'WE', 'FR'],
          count: 10,
        }),
      ).toBe('Every 2 weeks on Mon, Wed, Fri · 10 occurrences');
      expect(
        formatRecurrenceSummary({
          frequency: 'weekly',
          count: 1,
        }),
      ).toBe('Every week · 1 occurrence');
      expect(
        formatRecurrenceSummary({
          frequency: 'monthly',
          monthly_by: 'date',
          until: '2026-12-31',
        }),
      ).toBe('Every month on the same date · through 2026-12-31');
      expect(
        formatRecurrenceSummary(
          {
            frequency: 'monthly',
            interval: 2,
            monthly_by: 'weekday',
            until: '2026-12-31',
          },
          { dateFormat: 'mdy', locale: 'en-US' },
        ),
      ).toBe('Every 2 months on the same ordinal weekday · through Dec 31, 2026');
      expect(formatRecurrenceSummary({ frequency: 'yearly' })).toBe('Every year');
    });
  });
});
