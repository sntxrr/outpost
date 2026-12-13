import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { resetDateTimePreferencesForTests, setDateTimePreferences } from '../../lib/date-time';
import { normalizeTaskClockTime } from '../api/format';
import { TaskDatePickerField } from './fields';

afterEach(() => {
  resetDateTimePreferencesForTests();
});

describe('normalizeTaskClockTime', () => {
  it('normalizes HH:MM and strips seconds while rejecting invalid or 24:00 values', () => {
    expect(normalizeTaskClockTime('09:30')).toBe('09:30');
    expect(normalizeTaskClockTime('17:45:15')).toBe('17:45');
    expect(normalizeTaskClockTime('00:00:00')).toBe('00:00');
    expect(normalizeTaskClockTime('24:00')).toBe('');
    expect(normalizeTaskClockTime('')).toBe('');
    expect(normalizeTaskClockTime('9:30')).toBe('');
  });
});

describe('TaskDatePickerField', () => {
  it('wraps shared DatePicker, preserves Tasks relative/formatted labels, exposes data-value, and respects date_format', () => {
    setDateTimePreferences({ dateFormat: 'dmy', weekStart: 'monday' });

    const relativeHtml = renderToStaticMarkup(
      <TaskDatePickerField
        label="Due date"
        value="2026-12-09"
        today="2026-12-09"
        weekStart="monday"
        placeholder="No due date"
        testID="task-dialog-due-date"
        clearTestID="task-dialog-due-date-clear"
        onChange={() => {}}
      />,
    );
    expect(relativeHtml).toContain('class="date-picker"');
    expect(relativeHtml).toContain('data-size="compact"');
    expect(relativeHtml).toContain('data-testid="task-dialog-due-date"');
    expect(relativeHtml).toContain('data-value="2026-12-09"');
    expect(relativeHtml).toContain('data-date-picker-id="');
    expect(relativeHtml).toContain('>Today<');
    expect(relativeHtml).toContain('data-testid="task-dialog-due-date-clear"');
    expect(relativeHtml).toContain('aria-label="Clear due date"');

    const dmyHtml = renderToStaticMarkup(
      <TaskDatePickerField
        label="Due date"
        value="2026-12-18"
        today="2026-12-09"
        weekStart="monday"
        placeholder="No due date"
        testID="task-dialog-due-date"
        clearTestID="task-dialog-due-date-clear"
        onChange={() => {}}
      />,
    );
    expect(dmyHtml).toContain('>18 Dec<');

    setDateTimePreferences({ dateFormat: 'ymd' });
    const ymdHtml = renderToStaticMarkup(
      <TaskDatePickerField
        label="Due date"
        value="2026-12-18"
        today="2026-12-09"
        weekStart="sunday"
        placeholder="No due date"
        testID="task-dialog-due-date"
        clearTestID="task-dialog-due-date-clear"
        onChange={() => {}}
      />,
    );
    expect(ymdHtml).toContain('>2026-12-18<');
  });

  it('hides inline clear when allowClear is false or control is disabled, and renders footer', () => {
    const noClearHtml = renderToStaticMarkup(
      <TaskDatePickerField
        label="Due date"
        value="2026-12-18"
        today="2026-12-09"
        weekStart="sunday"
        placeholder="No due date"
        allowClear={false}
        testID="task-dialog-due-date"
        clearTestID="task-dialog-due-date-clear"
        onChange={() => {}}
        footer={<span data-testid="footer-note">Scheduled note</span>}
      />,
    );
    expect(noClearHtml).not.toContain('task-dialog-due-date-clear');
    expect(noClearHtml).toContain('data-testid="footer-note"');

    const disabledHtml = renderToStaticMarkup(
      <TaskDatePickerField
        label="Due date"
        value="2026-12-18"
        today="2026-12-09"
        weekStart="sunday"
        placeholder="No due date"
        disabled
        testID="task-dialog-due-date"
        clearTestID="task-dialog-due-date-clear"
        onChange={() => {}}
      />,
    );
    expect(disabledHtml).toContain('disabled=""');
    expect(disabledHtml).not.toContain('task-dialog-due-date-clear');
  });
});
