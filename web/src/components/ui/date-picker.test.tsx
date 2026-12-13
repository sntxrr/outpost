import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { resetDateTimePreferencesForTests, setDateTimePreferences } from '../../lib/date-time';
import {
  canClearDatePicker,
  DatePicker,
  DatePickerPanel,
  defaultDatePickerPresets,
  formatDatePickerValue,
  resolveDatePickerOpenChange,
  resolveDatePickerSelection,
} from './date-picker';

afterEach(() => {
  resetDateTimePreferencesForTests();
});

describe('formatDatePickerValue', () => {
  it('formats civil dates according to mdy, dmy, ymd, and auto preferences', () => {
    expect(formatDatePickerValue('2026-12-09', 'mdy', 'en-US')).toBe('Dec 9, 2026');
    expect(formatDatePickerValue('2026-12-09', 'dmy', 'en-US')).toBe('9 Dec 2026');
    expect(formatDatePickerValue('2026-12-09', 'ymd', 'en-US')).toBe('2026-12-09');
    expect(formatDatePickerValue('2026-12-09', 'auto', 'en-US')).toBe('Dec 9, 2026');
    expect(formatDatePickerValue('2026-12-09', 'auto', 'en-GB')).toBe('9 Dec 2026');
  });

  it('returns empty string for empty or invalid civil dates', () => {
    expect(formatDatePickerValue('', 'ymd')).toBe('');
    expect(formatDatePickerValue('2026-02-30', 'ymd')).toBe('');
    expect(formatDatePickerValue('invalid', 'mdy')).toBe('');
  });
});

describe('defaultDatePickerPresets', () => {
  it('computes Today, Tomorrow, and Next week (upcoming Monday) from today', () => {
    // 2026-12-09 is Wednesday -> Tomorrow is Thu Dec 10, Next week is Mon Dec 14.
    expect(defaultDatePickerPresets('2026-12-09')).toEqual([
      { id: 'today', label: 'Today', date: '2026-12-09' },
      { id: 'tomorrow', label: 'Tomorrow', date: '2026-12-10' },
      { id: 'next-week', label: 'Next week', date: '2026-12-14' },
    ]);

    // On a Monday, Next week advances 7 days to the following Monday.
    expect(defaultDatePickerPresets('2026-12-07')[2]).toEqual({
      id: 'next-week',
      label: 'Next week',
      date: '2026-12-14',
    });
  });
});

describe('DatePicker state transitions', () => {
  it('blocks opening when disabled or readOnly while still allowing close', () => {
    expect(resolveDatePickerOpenChange({ requestedOpen: true })).toBe(true);
    expect(resolveDatePickerOpenChange({ requestedOpen: false })).toBe(false);
    expect(resolveDatePickerOpenChange({ requestedOpen: true, disabled: true })).toBe(false);
    expect(resolveDatePickerOpenChange({ requestedOpen: true, readOnly: true })).toBe(false);
    expect(resolveDatePickerOpenChange({ requestedOpen: false, readOnly: true })).toBe(false);
  });

  it('accepts only valid in-range selections on editable controls', () => {
    expect(resolveDatePickerSelection({ candidate: '2026-12-15', min: '2026-12-10', max: '2026-12-20' })).toBe('2026-12-15');
    expect(resolveDatePickerSelection({ candidate: '2026-12-09', min: '2026-12-10', max: '2026-12-20' })).toBeNull();
    expect(resolveDatePickerSelection({ candidate: '2026-12-21', min: '2026-12-10', max: '2026-12-20' })).toBeNull();
    expect(resolveDatePickerSelection({ candidate: '2026-02-30' })).toBeNull();
    expect(resolveDatePickerSelection({ candidate: '2026-12-15', disabled: true })).toBeNull();
    expect(resolveDatePickerSelection({ candidate: '2026-12-15', readOnly: true })).toBeNull();
  });

  it('allows clearing only when allowClear is enabled, value is valid, and control is editable', () => {
    expect(canClearDatePicker({ value: '2026-12-15', allowClear: true })).toBe(true);
    expect(canClearDatePicker({ value: '2026-12-15', allowClear: false })).toBe(false);
    expect(canClearDatePicker({ value: '', allowClear: true })).toBe(false);
    expect(canClearDatePicker({ value: '2026-12-15', allowClear: true, disabled: true })).toBe(false);
    expect(canClearDatePicker({ value: '2026-12-15', allowClear: true, readOnly: true })).toBe(false);
  });
});

describe('DatePicker', () => {
  it('honors stored date_format preferences, includes value in accessible name, and exposes canonical data-value', () => {
    setDateTimePreferences({ dateFormat: 'dmy', weekStart: 'monday' });
    const dmyHtml = renderToStaticMarkup(
      <DatePicker value="2026-12-09" today="2026-12-09" label="Start date" testID="start-date" onChange={() => {}} />,
    );
    expect(dmyHtml).toContain('data-testid="start-date"');
    expect(dmyHtml).toContain('data-value="2026-12-09"');
    expect(dmyHtml).toContain('data-date-picker-id="');
    expect(dmyHtml).toContain('9 Dec 2026');
    expect(dmyHtml).toContain('date-picker-icon');
    // Accessible name announces both the field label and the chosen date.
    expect(dmyHtml).toContain('aria-label="Start date, 9 Dec 2026"');

    setDateTimePreferences({ dateFormat: 'ymd' });
    const ymdHtml = renderToStaticMarkup(
      <DatePicker value="2026-12-09" today="2026-12-09" label="Start date" onChange={() => {}} />,
    );
    expect(ymdHtml).toContain('aria-label="Start date, 2026-12-09"');

    setDateTimePreferences({ dateFormat: 'mdy' });
    const mdyHtml = renderToStaticMarkup(
      <DatePicker value="2026-12-09" today="2026-12-09" label="Start date" onChange={() => {}} />,
    );
    expect(mdyHtml).toContain('aria-label="Start date, Dec 9, 2026"');

    // Explicit prop overrides stored preference.
    const overrideHtml = renderToStaticMarkup(
      <DatePicker value="2026-12-09" today="2026-12-09" dateFormat="ymd" label="Start date" onChange={() => {}} />,
    );
    expect(overrideHtml).toContain('2026-12-09');
  });

  it('appends the displayed value span to labelledBy so screen readers announce the chosen date', () => {
    const html = renderToStaticMarkup(
      <DatePicker value="2026-12-09" today="2026-12-09" dateFormat="ymd" labelledBy="due-label" onChange={() => {}} />,
    );
    const valueIdMatch = html.match(/id="([^"]+)" class="date-picker-value"/);
    expect(valueIdMatch).not.toBeNull();
    expect(html).toContain(`aria-labelledby="due-label ${valueIdMatch![1]}"`);
    expect(html).not.toContain('aria-label=');
  });

  it('renders placeholder and marks trigger empty when value is unset', () => {
    const html = renderToStaticMarkup(
      <DatePicker value="" today="2026-12-09" placeholder="No due date" label="Due date" allowClear onChange={() => {}} />,
    );
    expect(html).toContain('data-empty="true"');
    expect(html).toContain('data-value=""');
    expect(html).toContain('No due date');
    expect(html).toContain('aria-label="Due date, No due date"');
    // Inline clear button does not render when value is empty.
    expect(html).not.toContain('date-picker-clear');
  });

  it('renders inline clear button only when allowClear is enabled, value is set, and control is editable', () => {
    const withClear = renderToStaticMarkup(
      <DatePicker
        value="2026-12-09"
        today="2026-12-09"
        label="Due date"
        allowClear
        clearTestID="clear-due"
        onChange={() => {}}
      />,
    );
    expect(withClear).toContain('data-testid="clear-due"');
    expect(withClear).toContain('aria-label="Clear due date"');

    const disabledHtml = renderToStaticMarkup(
      <DatePicker value="2026-12-09" today="2026-12-09" label="Due date" allowClear disabled onChange={() => {}} />,
    );
    expect(disabledHtml).toContain('disabled=""');
    expect(disabledHtml).not.toContain('date-picker-clear');

    const readOnlyHtml = renderToStaticMarkup(
      <DatePicker value="2026-12-09" today="2026-12-09" label="Due date" allowClear readOnly onChange={() => {}} />,
    );
    expect(readOnlyHtml).toContain('data-readonly="true"');
    expect(readOnlyHtml).toContain('aria-disabled="true"');
    expect(readOnlyHtml).not.toContain('disabled=""');
    expect(readOnlyHtml).not.toContain('date-picker-clear');
  });

  it('renders inline validation error linked via aria-describedby and aria-invalid', () => {
    const html = renderToStaticMarkup(
      <DatePicker
        value="2026-12-09"
        today="2026-12-09"
        label="End date"
        testID="end-date"
        describedBy="end-hint"
        error="End date must be on or after start date."
        onChange={() => {}}
      />,
    );
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('data-testid="end-date-error"');
    expect(html).toContain('End date must be on or after start date.');

    const errorIdMatch = html.match(/id="([^"]+)" class="date-picker-error"/);
    expect(errorIdMatch).not.toBeNull();
    expect(html).toContain(`aria-describedby="end-hint ${errorIdMatch![1]}"`);

    const invalidOnly = renderToStaticMarkup(
      <DatePicker value="2026-12-09" today="2026-12-09" label="End date" invalid onChange={() => {}} />,
    );
    expect(invalidOnly).toContain('aria-invalid="true"');
    expect(invalidOnly).not.toContain('role="alert"');
  });

  it('renders hidden form input when name is provided', () => {
    const html = renderToStaticMarkup(
      <DatePicker value="2026-12-09" today="2026-12-09" name="due_date" label="Due date" onChange={() => {}} />,
    );
    expect(html).toContain('type="hidden"');
    expect(html).toContain('name="due_date"');
    expect(html).toContain('value="2026-12-09"');
  });

  it('supports custom formatValue and size variants', () => {
    const html = renderToStaticMarkup(
      <DatePicker
        value="2026-12-09"
        today="2026-12-09"
        label="Due date"
        size="compact"
        formatValue={() => 'Today'}
        onChange={() => {}}
      />,
    );
    expect(html).toContain('data-size="compact"');
    expect(html).toContain('>Today<');
  });
});

describe('DatePickerPanel', () => {
  it('renders presets, respects weekStart, disables out-of-range presets/days, and renders clear action matching visible label', () => {
    const html = renderToStaticMarkup(
      <DatePickerPanel
        value="2026-12-10"
        today="2026-12-09"
        weekStart="monday"
        dateFormat="dmy"
        min="2026-12-10"
        max="2026-12-20"
        presets
        allowClear
        onSelect={() => {}}
        onClear={() => {}}
      />,
    );

    // Presets render: Today (Dec 9) is disabled because min is Dec 10; Tomorrow (Dec 10) is selected & enabled.
    expect(html).toMatch(/data-preset-date="2026-12-09"[^>]*disabled=""|disabled=""[^>]*data-preset-date="2026-12-09"/);
    expect(html).not.toMatch(/data-preset-date="2026-12-10"[^>]*disabled=""/);
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('>Today<');
    expect(html).toContain('>Tomorrow<');
    expect(html).toContain('>Next week<');

    // Monday weekStart puts Monday first in the table header.
    const firstWeekdayMatch = html.match(/<th scope="col" aria-label="([^"]+)">/);
    expect(firstWeekdayMatch?.[1]).toBe('Monday');

    // Out-of-range calendar days are disabled.
    expect(html).toMatch(/data-date="2026-12-09"[^>]*disabled=""/);
    expect(html).not.toMatch(/data-date="2026-12-10"[^>]*disabled=""/);
    expect(html).toMatch(/data-date="2026-12-21"[^>]*disabled=""/);

    // Clear action uses its visible text ("Clear date") with no conflicting aria-label.
    expect(html).toContain('<button type="button" class="menu-item date-picker-popover-clear">Clear date</button>');
  });

  it('supports custom preset lists with min/max bounds', () => {
    const html = renderToStaticMarkup(
      <DatePickerPanel
        value="2026-12-16"
        today="2026-12-09"
        weekStart="sunday"
        dateFormat="mdy"
        min="2026-12-12"
        max="2026-12-25"
        presets={[
          { id: 'in-2', label: 'In 2 days', date: '2026-12-11' },
          { id: 'in-7', label: 'In 7 days', date: '2026-12-16' },
          { id: 'in-30', label: 'In 30 days', date: '2027-01-08' },
        ]}
        onSelect={() => {}}
      />,
    );

    expect(html).toContain('>In 2 days<');
    expect(html).toContain('>In 7 days<');
    expect(html).toContain('>In 30 days<');
    expect(html).toMatch(/data-preset-date="2026-12-11"[^>]*disabled=""|disabled=""[^>]*data-preset-date="2026-12-11"/);
    expect(html).not.toMatch(/data-preset-date="2026-12-16"[^>]*disabled=""/);
    expect(html).toMatch(/data-preset-date="2027-01-08"[^>]*disabled=""|disabled=""[^>]*data-preset-date="2027-01-08"/);
  });

  it('omits presets and clear button when disabled or not configured', () => {
    const html = renderToStaticMarkup(
      <DatePickerPanel
        value=""
        today="2026-12-09"
        weekStart="sunday"
        dateFormat="mdy"
        onSelect={() => {}}
      />,
    );
    expect(html).not.toContain('date-picker-presets');
    expect(html).not.toContain('date-picker-popover-clear');
    const firstWeekdayMatch = html.match(/<th scope="col" aria-label="([^"]+)">/);
    expect(firstWeekdayMatch?.[1]).toBe('Sunday');
  });
});
