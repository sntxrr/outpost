import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { resetDateTimePreferencesForTests, setDateTimePreferences } from '../lib/date-time';
import type { CalendarResource } from './dates';
import { CounterProposalForm } from './counter-proposal-form';
import { QuickEventForm, type CreateDraft } from './quick-create';
import { RecurrenceEditor } from './recurrence-editor';

const sampleCalendar: CalendarResource = {
  id: 'cal-1',
  name: 'Personal',
  slug: 'personal',
  color: '#2563eb',
  dav_exposed: true,
  hidden: false,
  order: 0,
  read_only: false,
  etag: '"cal-1"',
};

afterEach(() => {
  resetDateTimePreferencesForTests();
});

describe('Calendar DatePicker and TimeCombobox rollout markup', () => {
  it('renders QuickEventForm with shared DatePicker and TimeCombobox and no native date input or datalist', () => {
    setDateTimePreferences({ dateFormat: 'dmy', timeFormat: '24h', weekStart: 'monday' });
    const draft: CreateDraft = {
      day: '2027-03-18',
      start: 9 * 60 + 30,
      end: 1440,
      allDay: false,
      summary: 'Late sync',
      calendar_id: 'cal-1',
    };
    const html = renderToStaticMarkup(
      <QuickEventForm
        draft={draft}
        calendars={[sampleCalendar]}
        format="24h"
        pending={false}
        error=""
        label="New event"
        titleRef={{ current: null }}
        pickDay
        onChange={() => {}}
        onSubmit={() => {}}
        onMore={() => {}}
      />,
    );

    expect(html).not.toContain('type="date"');
    expect(html).not.toContain('<datalist');
    expect(html).toContain('data-testid="calendar-quick-date"');
    expect(html).toContain('data-value="2027-03-18"');
    expect(html).toContain('18 Mar 2027');
    expect(html).toContain('data-testid="calendar-quick-start"');
    expect(html).toContain('data-value="09:30"');
    expect(html).toContain('data-testid="calendar-quick-end"');
    expect(html).toContain('data-value="24:00"');
    expect(html).toContain('00:00 (+1 day)');
  });

  it('renders CounterProposalForm with DatePicker and TimeCombobox, omitting zero seconds and preserving non-zero seconds', () => {
    setDateTimePreferences({ dateFormat: 'ymd', timeFormat: '24h', weekStart: 'monday' });
    const zeroSecHtml = renderToStaticMarkup(
      <CounterProposalForm
        source={{ start: '2030-01-15T10:00:00Z', end: '2030-01-15T11:30:00Z', allDay: false }}
        timezone="UTC"
        onSubmit={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(zeroSecHtml).not.toContain('type="datetime-local"');
    expect(zeroSecHtml).not.toContain('type="date"');
    expect(zeroSecHtml).toContain('data-testid="counter-proposal-start-date"');
    expect(zeroSecHtml).toContain('data-testid="counter-proposal-start-time"');
    expect(zeroSecHtml).toContain('data-testid="counter-proposal-end-date"');
    expect(zeroSecHtml).toContain('data-testid="counter-proposal-end-time"');
    expect(zeroSecHtml).toContain('value="10:00"');
    expect(zeroSecHtml).toContain('value="11:30"');
    expect(zeroSecHtml).not.toContain('10:00:00');
    expect(zeroSecHtml).not.toContain('11:30:00');

    const nonZeroSecHtml = renderToStaticMarkup(
      <CounterProposalForm
        source={{ start: '2030-01-15T10:00:15Z', end: '2030-01-15T11:30:45Z', allDay: false }}
        timezone="UTC"
        onSubmit={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(nonZeroSecHtml).toContain('data-value="10:00:15"');
    expect(nonZeroSecHtml).toContain('value="10:00:15"');
    expect(nonZeroSecHtml).toContain('data-value="11:30:45"');
    expect(nonZeroSecHtml).toContain('value="11:30:45"');

    // All-day counter-proposal renders only DatePickers.
    const allDayHtml = renderToStaticMarkup(
      <CounterProposalForm
        source={{ start: '2030-05-10', end: '2030-05-12', allDay: true }}
        timezone="UTC"
        onSubmit={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(allDayHtml).toContain('data-testid="counter-proposal-start-date"');
    expect(allDayHtml).toContain('data-testid="counter-proposal-end-date"');
    expect(allDayHtml).not.toContain('data-testid="counter-proposal-start-time"');
    expect(allDayHtml).not.toContain('type="date"');
  });

  it('renders RecurrenceEditor last repeat date with shared DatePicker honoring date_format', () => {
    setDateTimePreferences({ dateFormat: 'dmy', weekStart: 'monday' });
    const html = renderToStaticMarkup(
      <RecurrenceEditor
        original={{ frequency: 'weekly', until: '2027-04-01' }}
        start="2027-03-14T09:00:00"
        onChange={() => {}}
      />,
    );
    expect(html).not.toContain('type="date"');
    expect(html).toContain('Last repeat date');
    expect(html).toContain('data-testid="calendar-recurrence-until"');
    expect(html).toContain('data-value="2027-04-01"');
    expect(html).toContain('1 Apr 2027');
    expect(html).not.toContain('aria-invalid="true"');

    // Marks Last repeat date invalid with an inline alert when earlier than start.
    const invalidHtml = renderToStaticMarkup(
      <RecurrenceEditor
        original={{ frequency: 'weekly', until: '2027-03-10' }}
        start="2027-03-14T09:00:00"
        onChange={() => {}}
      />,
    );
    expect(invalidHtml).toContain('aria-invalid="true"');
    expect(invalidHtml).toContain('Last repeat date must be on or after the start date.');
  });
});
