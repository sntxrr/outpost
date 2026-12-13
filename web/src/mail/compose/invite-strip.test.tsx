import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { CalendarResource } from '../../calendar/dates';
import { resetDateTimePreferencesForTests, setDateTimePreferences } from '../../lib/date-time';
import { InviteStrip } from './invite-strip';

function renderWithQuery(node: React.ReactNode) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>,
  );
}

const localCal: CalendarResource = {
  id: 'cal_local',
  name: 'Personal',
  slug: 'personal',
  color: '#2563eb',
  order: 0,
  hidden: false,
  read_only: false,
  dav_exposed: true,
  etag: '"cal_local-1"',
};

afterEach(() => {
  resetDateTimePreferencesForTests();
});

describe('InviteStrip date/time controls', () => {
  it('renders shared DatePicker and TimeCombobox in timed mode and honors date_format, 24h, and non-zero seconds', () => {
    setDateTimePreferences({ dateFormat: 'dmy', timeFormat: '24h', weekStart: 'monday' });
    const html = renderWithQuery(
      <InviteStrip
        invite={{
          calendar_id: 'cal_local',
          start: '2027-02-10T10:15:30',
          end: '2027-02-10T11:45:45',
          all_day: false,
          timezone: 'America/New_York',
        }}
        calendars={[localCal]}
        calendarsState="ready"
        defaultTimezone="America/New_York"
        recurrenceKey={0}
        onChange={() => {}}
        onRemove={() => {}}
      />,
    );

    expect(html).not.toContain('type="datetime-local"');
    expect(html).toContain('data-testid="compose-invite-start-date"');
    expect(html).toContain('data-testid="compose-invite-start-time"');
    expect(html).toContain('data-testid="compose-invite-end-date"');
    expect(html).toContain('data-testid="compose-invite-end-time"');
    expect(html).toContain('data-value="2027-02-10"');
    expect(html).toContain('10 Feb 2027');
    expect(html).toContain('data-value="10:15:30"');
    expect(html).toContain('data-value="11:45:45"');
    expect(html).toContain('value="10:15:30"');
    expect(html).toContain('value="11:45:45"');
    expect(html).toContain('data-time-format="24h"');
  });

  it('omits zero seconds and formats 12h clock times cleanly', () => {
    setDateTimePreferences({ dateFormat: 'ymd', timeFormat: '12h' });
    const html = renderWithQuery(
      <InviteStrip
        invite={{
          calendar_id: 'cal_local',
          start: '2027-05-14T13:00:00',
          end: '2027-05-14T14:30:00',
          all_day: false,
          timezone: 'America/New_York',
        }}
        calendars={[localCal]}
        calendarsState="ready"
        defaultTimezone="America/New_York"
        recurrenceKey={0}
        onChange={() => {}}
        onRemove={() => {}}
      />,
    );

    expect(html).toContain('2027-05-14');
    expect(html).toContain('data-value="13:00"');
    expect(html).toContain('data-value="14:30"');
    expect(html).toContain('value="1:00 PM"');
    expect(html).toContain('value="2:30 PM"');
    expect(html).not.toContain('13:00:00');
  });

  it('renders only shared DatePickers in all-day mode with exclusive-end hint', () => {
    setDateTimePreferences({ dateFormat: 'mdy' });
    const html = renderWithQuery(
      <InviteStrip
        invite={{
          calendar_id: 'cal_local',
          start: '2027-05-14',
          end: '2027-05-16',
          all_day: true,
        }}
        calendars={[localCal]}
        calendarsState="ready"
        defaultTimezone="America/New_York"
        recurrenceKey={0}
        onChange={() => {}}
        onRemove={() => {}}
      />,
    );

    expect(html).not.toContain('type="datetime-local"');
    expect(html).toContain('data-testid="compose-invite-start-date"');
    expect(html).toContain('data-testid="compose-invite-end-date"');
    expect(html).not.toContain('data-testid="compose-invite-start-time"');
    expect(html).not.toContain('data-testid="compose-invite-end-time"');
    expect(html).toContain('May 14, 2027');
    expect(html).toContain('May 16, 2027');
    expect(html).toContain('The end date is the first day after the event.');
  });
});
