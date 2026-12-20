import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { MailDraftCalendarInvite } from '@/calendar-primitives';
import { ThemeProvider } from '@/theme';

import { InviteStrip } from './InviteStrip';

const INITIAL_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 47, right: 0, bottom: 34, left: 0 },
};

describe('InviteStrip date and time pickers', () => {
  it('renders interactive date and time picker buttons instead of raw text inputs and updates start/end', async () => {
    const onChange = jest.fn();
    const invite: MailDraftCalendarInvite = {
      all_day: false,
      start: '2026-12-21T14:00:00',
      end: '2026-12-21T15:00:00',
      timezone: 'America/Los_Angeles',
    };

    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <InviteStrip
            value={invite}
            onChange={onChange}
            onRemove={jest.fn()}
            isOffline={false}
            calendars={[]}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    // No raw text input for start/end dates or times
    expect(screen.queryByTestId('composer-invite-start-input')).toBeNull();
    expect(screen.queryByTestId('composer-invite-end-input')).toBeNull();

    // Open Start Date picker and pick 2026-12-22
    await fireEvent.press(screen.getByTestId('composer-invite-start-date-button'));
    expect(screen.getByTestId('composer-invite-date-picker-modal')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('composer-invite-date-picker-modal-day-2026-12-22'));

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        start: '2026-12-22T14:00:00',
        end: '2026-12-22T15:00:00',
      }),
    );

    // Open Start Time picker and pick 16:30
    await fireEvent.press(screen.getByTestId('composer-invite-start-time-button'));
    expect(screen.getByTestId('composer-invite-time-picker-modal')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('composer-invite-time-picker-modal-slot-16:30'));

    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        start: '2026-12-21T16:30:00',
        end: '2026-12-21T17:30:00',
      }),
    );
  });

  it('hides time picker buttons for all-day invites while keeping date pickers active', async () => {
    const onChange = jest.fn();
    const invite: MailDraftCalendarInvite = {
      all_day: true,
      start: '2026-12-21',
      end: '2026-12-22',
    };

    await render(
      <SafeAreaProvider initialMetrics={INITIAL_METRICS}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <InviteStrip
            value={invite}
            onChange={onChange}
            onRemove={jest.fn()}
            isOffline={false}
            calendars={[]}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('composer-invite-start-date-button')).toBeTruthy();
    expect(screen.getByTestId('composer-invite-end-date-button')).toBeTruthy();
    expect(screen.queryByTestId('composer-invite-start-time-button')).toBeNull();
    expect(screen.queryByTestId('composer-invite-end-time-button')).toBeNull();
  });
});
