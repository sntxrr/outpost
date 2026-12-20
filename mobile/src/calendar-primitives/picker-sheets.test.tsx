import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider } from '../theme';
import { CalendarDatePickerModal, CalendarTimePickerModal } from './DateTimePickerModal';
import { TimeZonePicker } from './TimeZonePicker';
import { WritableCalendarPicker } from './WritableCalendarPicker';
import type { CalendarResource } from './types';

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

const CALENDARS: CalendarResource[] = [
  {
    id: 'cal_work',
    name: 'Work',
    color: '#2563eb',
    read_only: false,
    sort_order: 0,
  } as unknown as CalendarResource,
];

describe('calendar-primitives pickers on SwipeDismissSheet', () => {
  it('opens the time zone picker as a swipe-dismiss sheet and closes it from the backdrop', async () => {
    await renderWithProviders(<TimeZonePicker deviceTimezone="UTC" onChange={jest.fn()} />);

    await fireEvent.press(screen.getByTestId('timezone-picker-trigger'));
    expect(screen.getByTestId('timezone-picker-modal-grab-handle')).toBeTruthy();
    expect(screen.queryByTestId('timezone-picker-close')).toBeNull();

    await fireEvent.press(screen.getByTestId('timezone-picker-modal-backdrop'));
    expect(screen.queryByTestId('timezone-picker-sheet')).toBeNull();
  });

  it('opens the writable calendar picker as a swipe-dismiss sheet and picks a calendar', async () => {
    const onChange = jest.fn();
    await renderWithProviders(
      <WritableCalendarPicker calendars={CALENDARS} value="cal_work" onChange={onChange} persistChoice={false} />,
    );

    await fireEvent.press(screen.getByTestId('writable-calendar-picker-trigger'));
    expect(screen.getByTestId('writable-calendar-picker-modal-grab-handle')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('writable-calendar-picker-option-cal_work'));
    expect(onChange).toHaveBeenCalledWith('cal_work', expect.objectContaining({ id: 'cal_work' }));
    expect(screen.queryByTestId('writable-calendar-picker-sheet')).toBeNull();
  });

  it('dismisses the date picker sheet from the backdrop and picks a day', async () => {
    const onClose = jest.fn();
    const onSelect = jest.fn();
    const { rerender } = await renderWithProviders(
      <CalendarDatePickerModal visible title="Start date" value="2026-12-20" onSelect={onSelect} onClose={onClose} />,
    );
    expect(screen.getByTestId('calendar-date-picker-modal-grab-handle')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('calendar-date-picker-modal-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(1);

    await rerender(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialMode="light">
          <CalendarDatePickerModal visible title="Start date" value="2026-12-20" onSelect={onSelect} onClose={onClose} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );
    await fireEvent.press(screen.getByTestId('calendar-date-picker-modal-day-2026-12-24'));
    expect(onSelect).toHaveBeenCalledWith('2026-12-24');
  });

  it('dismisses the time picker sheet from the backdrop', async () => {
    const onClose = jest.fn();
    await renderWithProviders(
      <CalendarTimePickerModal visible title="Start time" value="09:00" onSelect={jest.fn()} onClose={onClose} />,
    );
    expect(screen.getByTestId('calendar-time-picker-modal-grab-handle')).toBeTruthy();
    expect(screen.getByTestId('calendar-time-picker-modal-slot-09:00')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('calendar-time-picker-modal-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
