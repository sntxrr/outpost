import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { ThemeProvider } from '../theme';
import { TimeZonePicker } from './TimeZonePicker';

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

describe('calendar-primitives/TimeZonePicker', () => {
  it('defaults to device timezone when value is omitted and opens sections with device, common, and all IANA zones', async () => {
    const onChange = jest.fn();
    await renderWithProviders(
      <TimeZonePicker deviceTimezone="America/Chicago" onChange={onChange} />,
    );

    const trigger = screen.getByTestId('timezone-picker-trigger');
    expect(trigger).toHaveTextContent(/America\/Chicago/);
    expect(trigger).toHaveTextContent(/Chicago/);

    await fireEvent.press(trigger);

    expect(screen.getByTestId('timezone-picker-section-device')).toBeTruthy();
    expect(screen.getByTestId('timezone-picker-option-America/Chicago')).toBeTruthy();
    expect(screen.getByTestId('timezone-picker-section-common')).toBeTruthy();
    expect(screen.getByTestId('timezone-picker-option-UTC')).toBeTruthy();
  });

  it('searches by city, regional name, or IANA ID and selects a timezone', async () => {
    const onChange = jest.fn();
    await renderWithProviders(
      <TimeZonePicker
        value="America/New_York"
        deviceTimezone="America/New_York"
        onChange={onChange}
      />,
    );

    await fireEvent.press(screen.getByTestId('timezone-picker-trigger'));

    // Search by city (migrated onto SingleLineSearchInput with centered alignment props)
    const search = screen.getByTestId('timezone-picker-search');
    const searchStyle = StyleSheet.flatten(search.props.style);
    expect(search.props.multiline).toBe(false);
    expect(searchStyle.lineHeight).toBeUndefined();
    expect(searchStyle.paddingTop).toBe(0);
    expect(searchStyle.paddingBottom).toBe(0);
    expect(searchStyle.alignSelf).toBe('center');
    await fireEvent.changeText(search, 'Tokyo');

    const tokyoRow = screen.getByTestId('timezone-picker-option-Asia/Tokyo');
    expect(tokyoRow).toBeTruthy();
    expect(screen.queryByTestId('timezone-picker-option-America/New_York')).toBeNull();

    // Select Tokyo -> calls onChange and closes sheet
    await fireEvent.press(tokyoRow);
    expect(onChange).toHaveBeenCalledWith('Asia/Tokyo');
    expect(screen.queryByTestId('timezone-picker-sheet')).toBeNull();
  });

  it('shows empty state on unmatched query and restores sections on clear', async () => {
    await renderWithProviders(
      <TimeZonePicker
        value="UTC"
        deviceTimezone="UTC"
        onChange={jest.fn()}
      />,
    );

    await fireEvent.press(screen.getByTestId('timezone-picker-trigger'));
    await fireEvent.changeText(screen.getByTestId('timezone-picker-search'), 'Atlantis/LostCity');

    expect(screen.getByTestId('timezone-picker-empty')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('timezone-picker-search-clear'));
    expect(screen.getByTestId('timezone-picker-section-device')).toBeTruthy();
  });
});
