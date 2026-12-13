import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { resetDateTimePreferencesForTests } from '../lib/date-time';
import { ShareLinkCustomExpiryFields } from './shares';

afterEach(() => {
  resetDateTimePreferencesForTests();
});

describe('ShareLinkCustomExpiryFields', () => {
  it('honors dateFormat and timeFormat preferences and emits DatePicker and TimeCombobox controls', () => {
    const html24Dmy = renderToStaticMarkup(
      <ShareLinkCustomExpiryFields
        value={{ date: '2027-01-15', time: '14:30' }}
        timezone="UTC"
        dateFormat="dmy"
        timeFormat="24h"
        weekStart="monday"
        dateTestID="share-expiry-date"
        timeTestID="share-expiry-time"
        onChange={() => {}}
      />,
    );

    expect(html24Dmy).toContain('<legend>Custom expiration</legend>');
    expect(html24Dmy).toContain('data-testid="share-expiry-date"');
    expect(html24Dmy).toContain('data-value="2027-01-15"');
    expect(html24Dmy).toContain('15 Jan 2027');
    expect(html24Dmy).toContain('data-testid="share-expiry-time"');
    expect(html24Dmy).toContain('data-value="14:30"');
    expect(html24Dmy).toContain('data-time-format="24h"');
    expect(html24Dmy).toContain('value="14:30"');
    expect(html24Dmy).not.toContain('type="datetime-local"');

    const html12Ymd = renderToStaticMarkup(
      <ShareLinkCustomExpiryFields
        value={{ date: '2027-01-15', time: '14:30' }}
        timezone="UTC"
        dateFormat="ymd"
        timeFormat="12h"
        weekStart="sunday"
        onChange={() => {}}
      />,
    );

    expect(html12Ymd).toContain('2027-01-15');
    expect(html12Ymd).toContain('data-time-format="12h"');
    expect(html12Ymd).toContain('2:30 PM');
  });

  it('links role="alert" error and aria-invalid to only the failing field(s)', () => {
    const dateErrorHtml = renderToStaticMarkup(
      <ShareLinkCustomExpiryFields
        value={{ date: '', time: '14:30' }}
        timezone="UTC"
        dateFormat="mdy"
        timeFormat="12h"
        weekStart="sunday"
        error="Choose an expiration date."
        invalidField="date"
        dateTestID="share-expiry-date"
        timeTestID="share-expiry-time"
        onChange={() => {}}
      />,
    );

    expect(dateErrorHtml).toContain('role="alert">Choose an expiration date.</p>');
    const dateButton = dateErrorHtml.match(/<button[^>]*data-testid="share-expiry-date"[^>]*>/)?.[0] ?? '';
    const timeInput = dateErrorHtml.match(/<input[^>]*data-testid="share-expiry-time"[^>]*>/)?.[0] ?? '';
    expect(dateButton).toContain('aria-invalid="true"');
    expect(dateButton).toContain('aria-describedby=');
    expect(timeInput).not.toContain('aria-invalid="true"');
    expect(timeInput).not.toContain('aria-describedby=');

    const timeErrorHtml = renderToStaticMarkup(
      <ShareLinkCustomExpiryFields
        value={{ date: '2027-01-15', time: '' }}
        timezone="UTC"
        dateFormat="mdy"
        timeFormat="12h"
        weekStart="sunday"
        error="Choose an expiration time."
        invalidField="time"
        dateTestID="share-expiry-date"
        timeTestID="share-expiry-time"
        onChange={() => {}}
      />,
    );

    const dateButton2 = timeErrorHtml.match(/<button[^>]*data-testid="share-expiry-date"[^>]*>/)?.[0] ?? '';
    const timeInput2 = timeErrorHtml.match(/<input[^>]*data-testid="share-expiry-time"[^>]*>/)?.[0] ?? '';
    expect(dateButton2).not.toContain('aria-invalid="true"');
    expect(dateButton2).not.toContain('aria-describedby=');
    expect(timeInput2).toContain('aria-invalid="true"');
    expect(timeInput2).toContain('aria-describedby=');
  });
});
