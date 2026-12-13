import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { components } from '../api/schema';
import { preferencesQuery } from '../api/queries';
import { resetDateTimePreferencesForTests, setDateTimePreferences } from '../lib/date-time';
import { TasksSettings } from './tasks';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
}));

afterEach(() => {
  resetDateTimePreferencesForTests();
});

function renderSettings(timeFormat: '12h' | '24h', reminderTime = '09:00'): string {
  const client = new QueryClient();
  client.setQueryData(preferencesQuery('user-1').queryKey, {
    etag: '"prefs-1"',
    calendar_time_format: timeFormat,
    tasks_auto_archive: '2w',
    tasks_default_timed_reminder: 'at_time',
    tasks_default_date_reminder: 'none',
    tasks_date_reminder_time: reminderTime,
  } as components['schemas']['Preferences']);
  setDateTimePreferences({ timeFormat });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <TasksSettings userID="user-1" />
    </QueryClientProvider>,
  );
}

describe('TasksSettings', () => {
  it('renders TimeCombobox instead of native type="time" and honors 12h and 24h display values', () => {
    const html12 = renderSettings('12h', '09:00');
    expect(html12).toContain('time-combobox-input');
    expect(html12).toContain('data-testid="tasks-date-reminder-time-input"');
    expect(html12).toContain('data-value="09:00"');
    expect(html12).toContain('data-time-format="12h"');
    expect(html12).toContain('value="9:00 AM"');
    expect(html12).toContain('aria-label="Toggle time of day for date-only reminders options"');
    expect(html12).not.toContain('type="time"');

    const html24 = renderSettings('24h', '14:30');
    expect(html24).toContain('data-value="14:30"');
    expect(html24).toContain('data-time-format="24h"');
    expect(html24).toContain('value="14:30"');
    expect(html24).not.toContain('type="time"');
  });
});
