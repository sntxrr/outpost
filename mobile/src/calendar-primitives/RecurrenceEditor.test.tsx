import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider } from '../theme';
import { RecurrenceEditor } from './RecurrenceEditor';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 20, right: 0, bottom: 20, left: 0 },
};

function renderWithProviders(ui: React.ReactElement) {
  return render(
    <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
      <ThemeProvider initialMode="light">{ui}</ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('calendar-primitives/RecurrenceEditor', () => {
  it('starts with Does not repeat and builds a weekly multi-weekday rule with interval and occurrence count', async () => {
    const onChange = jest.fn();
    // 2026-06-15 is a Monday
    await renderWithProviders(
      <RecurrenceEditor
        start="2026-06-15T09:00:00"
        weekStart="monday"
        onChange={onChange}
      />,
    );

    expect(screen.getByTestId('recurrence-editor-summary')).toHaveTextContent('Does not repeat');

    // Select Weekly -> automatically includes start weekday (MO)
    await fireEvent.press(screen.getByTestId('recurrence-editor-freq-weekly'));
    expect(onChange).toHaveBeenLastCalledWith({
      frequency: 'weekly',
      weekdays: ['MO'],
    });
    expect(screen.getByTestId('recurrence-editor-summary')).toHaveTextContent(
      'Every week on Mon',
    );

    // Increment interval to 2 weeks
    await fireEvent.press(screen.getByTestId('recurrence-editor-interval-inc'));
    expect(onChange).toHaveBeenLastCalledWith({
      frequency: 'weekly',
      interval: 2,
      weekdays: ['MO'],
    });

    // Add Wednesday and Friday
    await fireEvent.press(screen.getByTestId('recurrence-editor-weekday-WE'));
    await fireEvent.press(screen.getByTestId('recurrence-editor-weekday-FR'));
    expect(onChange).toHaveBeenLastCalledWith({
      frequency: 'weekly',
      interval: 2,
      weekdays: ['MO', 'WE', 'FR'],
    });

    // End after count -> defaults to 10, then decrement to 9
    await fireEvent.press(screen.getByTestId('recurrence-editor-end-count'));
    expect(onChange).toHaveBeenLastCalledWith({
      frequency: 'weekly',
      interval: 2,
      weekdays: ['MO', 'WE', 'FR'],
      count: 10,
    });

    await fireEvent.press(screen.getByTestId('recurrence-editor-count-dec'));
    expect(onChange).toHaveBeenLastCalledWith({
      frequency: 'weekly',
      interval: 2,
      weekdays: ['MO', 'WE', 'FR'],
      count: 9,
    });
    expect(screen.getByTestId('recurrence-editor-summary')).toHaveTextContent(
      'Every 2 weeks on Mon, Wed, Fri · 9 occurrences',
    );
  });

  it('supports monthly date/weekday modes, yearly, end-by-date validation, and clearing back to none', async () => {
    const onChange = jest.fn();
    await renderWithProviders(
      <RecurrenceEditor
        start="2026-06-15"
        dateFormat="mdy"
        locale="en-US"
        onChange={onChange}
      />,
    );

    // Monthly -> ordinal weekday
    await fireEvent.press(screen.getByTestId('recurrence-editor-freq-monthly'));
    await fireEvent.press(screen.getByTestId('recurrence-editor-monthly-weekday'));
    expect(onChange).toHaveBeenLastCalledWith({
      frequency: 'monthly',
      monthly_by: 'weekday',
    });
    expect(screen.getByTestId('recurrence-editor-summary')).toHaveTextContent(
      'Every month on the same ordinal weekday',
    );

    // End on date -> enters valid date after start
    await fireEvent.press(screen.getByTestId('recurrence-editor-end-date'));
    await fireEvent.changeText(screen.getByTestId('recurrence-editor-until-input'), '2026-12-31');
    expect(onChange).toHaveBeenLastCalledWith({
      frequency: 'monthly',
      monthly_by: 'weekday',
      until: '2026-12-31',
    });
    expect(screen.queryByTestId('recurrence-editor-error')).toBeNull();
    expect(screen.getByTestId('recurrence-editor-summary')).toHaveTextContent(
      'Every month on the same ordinal weekday · through Dec 31, 2026',
    );

    // Invalid until date before start shows inline validation error
    await fireEvent.changeText(screen.getByTestId('recurrence-editor-until-input'), '2026-06-01');
    expect(screen.getByTestId('recurrence-editor-error')).toBeTruthy();

    // Switch to yearly + never
    await fireEvent.press(screen.getByTestId('recurrence-editor-freq-yearly'));
    await fireEvent.press(screen.getByTestId('recurrence-editor-end-never'));
    expect(onChange).toHaveBeenLastCalledWith({ frequency: 'yearly' });

    // Clear back to none
    await fireEvent.press(screen.getByTestId('recurrence-editor-freq-none'));
    expect(onChange).toHaveBeenLastCalledWith({ frequency: 'none' });
    expect(screen.getByTestId('recurrence-editor-summary')).toHaveTextContent('Does not repeat');
  });

  it('orders weekday toggles according to calendar_week_start (sunday vs monday)', async () => {
    await renderWithProviders(
      <RecurrenceEditor
        value={{ frequency: 'weekly', weekdays: ['MO'] }}
        start="2026-06-15"
        weekStart="monday"
        onChange={jest.fn()}
      />,
    );

    const checkboxes = screen.getAllByRole('checkbox');
    expect(checkboxes.map((el) => el.props.accessibilityLabel)).toEqual([
      'Monday',
      'Tuesday',
      'Wednesday',
      'Thursday',
      'Friday',
      'Saturday',
      'Sunday',
    ]);
  });

  it('supports compact collapsible toggle mode', async () => {
    await renderWithProviders(
      <RecurrenceEditor
        value={{ frequency: 'daily', interval: 2 }}
        start="2026-06-15"
        collapsible
        defaultExpanded={false}
        onChange={jest.fn()}
      />,
    );

    expect(screen.getByTestId('recurrence-editor-summary')).toHaveTextContent('Every 2 days');
    expect(screen.queryByTestId('recurrence-editor-freq-daily')).toBeNull();

    await fireEvent.press(screen.getByTestId('recurrence-editor-toggle'));
    expect(screen.getByTestId('recurrence-editor-freq-daily')).toBeTruthy();
  });
});
