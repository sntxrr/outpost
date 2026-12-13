import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { monthDays } from '../../lib/civil-date';
import {
  browsingForTodayMonth,
  isoWeekNumber,
  MiniMonth,
  resolveMiniMonthKeyNav,
  resolveMiniMonthTabbable,
} from './mini-month';

describe('isoWeekNumber', () => {
  it('computes ISO-8601 week numbers across year boundaries', () => {
    // 2025-12-29 is Monday of ISO week 1 of 2026.
    expect(isoWeekNumber('2025-12-29')).toBe(1);
    expect(isoWeekNumber('2026-01-01')).toBe(1);
    // 2026 has 53 ISO weeks (starts on Thursday).
    expect(isoWeekNumber('2026-12-31')).toBe(53);
    expect(isoWeekNumber('2027-01-03')).toBe(53);
    expect(isoWeekNumber('2027-01-04')).toBe(1);
  });
});

describe('resolveMiniMonthKeyNav', () => {
  const days = monthDays('2026-12-15', 'sunday');

  it('navigates arrows, Home/End, PageUp/PageDown, and Shift+PageUp/PageDown', () => {
    expect(resolveMiniMonthKeyNav({ day: '2026-12-15', key: 'ArrowLeft', days })).toBe('2026-12-14');
    expect(resolveMiniMonthKeyNav({ day: '2026-12-15', key: 'ArrowRight', days })).toBe('2026-12-16');
    expect(resolveMiniMonthKeyNav({ day: '2026-12-15', key: 'ArrowUp', days })).toBe('2026-12-08');
    expect(resolveMiniMonthKeyNav({ day: '2026-12-15', key: 'ArrowDown', days })).toBe('2026-12-22');
    // 2026-12-15 is Tuesday; Sunday-start week runs 2026-12-13..2026-12-19.
    expect(resolveMiniMonthKeyNav({ day: '2026-12-15', key: 'Home', days })).toBe('2026-12-13');
    expect(resolveMiniMonthKeyNav({ day: '2026-12-15', key: 'End', days })).toBe('2026-12-19');
    expect(resolveMiniMonthKeyNav({ day: '2026-12-15', key: 'PageUp', days })).toBe('2026-11-15');
    expect(resolveMiniMonthKeyNav({ day: '2026-12-15', key: 'PageDown', days })).toBe('2027-01-15');
    expect(resolveMiniMonthKeyNav({ day: '2026-12-15', key: 'PageUp', shiftKey: true, days })).toBe('2025-12-15');
    expect(resolveMiniMonthKeyNav({ day: '2026-12-15', key: 'PageDown', shiftKey: true, days })).toBe('2027-12-15');
    // Ignores modified arrow keys and non-navigation keys.
    expect(resolveMiniMonthKeyNav({ day: '2026-12-15', key: 'ArrowRight', ctrlKey: true, days })).toBeUndefined();
    expect(resolveMiniMonthKeyNav({ day: '2026-12-15', key: 'Enter', days })).toBeUndefined();
  });

  it('clamps keyboard moves at min and max bounds and returns undefined when already at a bound', () => {
    expect(
      resolveMiniMonthKeyNav({
        day: '2026-12-12',
        key: 'ArrowUp',
        days,
        min: '2026-12-10',
        max: '2026-12-20',
      }),
    ).toBe('2026-12-10');
    expect(
      resolveMiniMonthKeyNav({
        day: '2026-12-10',
        key: 'ArrowLeft',
        days,
        min: '2026-12-10',
        max: '2026-12-20',
      }),
    ).toBeUndefined();
    expect(
      resolveMiniMonthKeyNav({
        day: '2026-12-18',
        key: 'PageDown',
        days,
        min: '2026-12-10',
        max: '2026-12-20',
      }),
    ).toBe('2026-12-20');
    expect(
      resolveMiniMonthKeyNav({
        day: '2026-12-20',
        key: 'End',
        days,
        min: '2026-12-10',
        max: '2026-12-20',
      }),
    ).toBeUndefined();
    // Inverted range yields no valid target.
    expect(
      resolveMiniMonthKeyNav({
        day: '2026-12-15',
        key: 'ArrowRight',
        days,
        min: '2026-12-20',
        max: '2026-12-10',
      }),
    ).toBeUndefined();
  });
});

describe('resolveMiniMonthTabbable', () => {
  it('skips disabled focused/selected/today dates and lands on the first enabled in-month cell', () => {
    const days = monthDays('2026-12-15', 'sunday');
    expect(
      resolveMiniMonthTabbable({
        days,
        monthPrefix: '2026-12',
        first: '2026-12-01',
        focused: '2026-12-05',
        selected: '2026-12-08',
        today: '2026-12-09',
        min: '2026-12-10',
        max: '2026-12-20',
      }),
    ).toBe('2026-12-10');
  });
});

describe('MiniMonth', () => {
  it('assigns unique heading IDs via useId when two MiniMonths mount simultaneously', () => {
    const html = renderToStaticMarkup(
      <div>
        <MiniMonth date="2026-12-07" today="2026-12-07" weekStart="sunday" onDate={() => {}} />
        <MiniMonth date="2026-12-07" today="2026-12-07" weekStart="monday" onDate={() => {}} />
      </div>,
    );

    const headingIds = [...html.matchAll(/<strong id="([^"]+)"/g)].map((m) => m[1]);
    const labelledBy = [...html.matchAll(/aria-labelledby="([^"]+)"/g)].map((m) => m[1]);

    expect(headingIds).toHaveLength(2);
    expect(labelledBy).toEqual(headingIds);
    expect(headingIds[0]).not.toBe(headingIds[1]);
    expect(headingIds).not.toContain('calendar-mini-heading');
  });

  it('omits the ISO week-number column by default and exposes data-month', () => {
    const html = renderToStaticMarkup(
      <MiniMonth date="2026-12-07" today="2026-12-07" weekStart="sunday" onDate={() => {}} />,
    );

    expect(html).not.toContain('calendar-mini-week');
    expect(html).not.toContain('data-week-numbers');
    expect(html).toContain('data-month="2026-12"');
    expect(html).toContain('data-date="2026-12-07"');
    expect(html).toContain('aria-current="date"');
  });

  it('renders ISO week numbers and week-number attribute when showWeekNumbers is enabled', () => {
    const sundayHtml = renderToStaticMarkup(
      <MiniMonth date="2026-12-07" today="2026-12-07" weekStart="sunday" showWeekNumbers onDate={() => {}} />,
    );
    expect(sundayHtml).toContain('data-week-numbers="true"');
    expect(sundayHtml).toContain('<th scope="col" class="calendar-mini-week-head" aria-label="Week">W</th>');
    // Dec 2026 spans ISO weeks 49, 50, 51, 52, 53.
    const sundayWeeks = [...sundayHtml.matchAll(/<th scope="row" class="calendar-mini-week" aria-label="Week (\d+)">\1<\/th>/g)].map((m) => Number(m[1]));
    expect(sundayWeeks).toEqual([49, 50, 51, 52, 53]);

    const mondayHtml = renderToStaticMarkup(
      <MiniMonth date="2026-12-07" today="2026-12-07" weekStart="monday" showWeekNumbers onDate={() => {}} />,
    );
    const mondayWeeks = [...mondayHtml.matchAll(/<th scope="row" class="calendar-mini-week" aria-label="Week (\d+)">\1<\/th>/g)].map((m) => Number(m[1]));
    expect(mondayWeeks).toEqual([49, 50, 51, 52, 53]);
  });

  it('renders a Today button between previous and next month controls only when showTodayButton is enabled', () => {
    const defaultHtml = renderToStaticMarkup(
      <MiniMonth date="2026-12-07" today="2026-12-07" weekStart="sunday" onDate={() => {}} />,
    );
    expect(defaultHtml).not.toContain('calendar-mini-today');

    const withTodayHtml = renderToStaticMarkup(
      <MiniMonth date="2026-12-07" today="2026-12-07" weekStart="sunday" showWeekNumbers showTodayButton onDate={() => {}} />,
    );
    const prevIdx = withTodayHtml.indexOf('Previous month in date picker');
    const todayIdx = withTodayHtml.indexOf('>Today</button>');
    const nextIdx = withTodayHtml.indexOf('Next month in date picker');
    expect(prevIdx).toBeGreaterThan(-1);
    expect(todayIdx).toBeGreaterThan(prevIdx);
    expect(nextIdx).toBeGreaterThan(todayIdx);
  });

  it('disables out-of-range days and month navigation beyond min/max bounds', () => {
    const html = renderToStaticMarkup(
      <MiniMonth
        date="2026-12-15"
        today="2026-12-15"
        weekStart="sunday"
        min="2026-12-10"
        max="2026-12-20"
        onDate={() => {}}
      />,
    );

    expect(html).toMatch(/data-date="2026-12-09"[^>]*disabled=""/);
    expect(html).not.toMatch(/data-date="2026-12-10"[^>]*disabled=""/);
    expect(html).not.toMatch(/data-date="2026-12-20"[^>]*disabled=""/);
    expect(html).toMatch(/data-date="2026-12-21"[^>]*disabled=""/);
    expect(html).toMatch(/aria-label="Previous month in date picker"[^>]*disabled=""|disabled=""[^>]*aria-label="Previous month in date picker"/);
    expect(html).toMatch(/aria-label="Next month in date picker"[^>]*disabled=""|disabled=""[^>]*aria-label="Next month in date picker"/);
  });

  it('leaves every cell unselected when date is empty and anchors to min when today is before min', () => {
    const html = renderToStaticMarkup(
      <MiniMonth
        date=""
        today="2026-12-01"
        min="2027-02-10"
        weekStart="monday"
        onDate={() => {}}
      />,
    );

    expect(html).toContain('data-month="2027-02"');
    expect(html).not.toContain('aria-selected="true"');
    // First enabled in-month day (2027-02-10) receives tabIndex=0.
    expect(html).toMatch(/data-date="2027-02-10"[^>]*tabindex="0"/);
  });

  it('computes today-month reset state cleanly whether selected date is in today month or another month', () => {
    expect(browsingForTodayMonth('2026-12-07', '2026-12-07')).toBeUndefined();
    expect(browsingForTodayMonth('2026-12-20', '2026-12-07')).toBeUndefined();
    expect(browsingForTodayMonth('2027-02-14', '2026-12-07')).toEqual({
      anchor: '2027-02-14',
      month: '2026-12-07',
    });
  });
});
