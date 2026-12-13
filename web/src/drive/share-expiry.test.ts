import { afterEach, describe, expect, it } from 'vitest';
import { resetDateTimePreferencesForTests, setDateTimePreferences } from '../lib/date-time';
import {
  EMPTY_CUSTOM_EXPIRY,
  resolveExpiryISO,
  splitExpiryValue,
} from './share-expiry';

afterEach(() => {
  resetDateTimePreferencesForTests();
});

describe('splitExpiryValue', () => {
  it('returns empty date and time when iso is missing or invalid', () => {
    expect(splitExpiryValue(undefined, 'UTC')).toEqual(EMPTY_CUSTOM_EXPIRY);
    expect(splitExpiryValue('', 'UTC')).toEqual(EMPTY_CUSTOM_EXPIRY);
    expect(splitExpiryValue('not-a-date', 'UTC')).toEqual(EMPTY_CUSTOM_EXPIRY);
  });

  it('projects an instant into the requested timezone and omits zero seconds', () => {
    expect(splitExpiryValue('2027-01-15T19:30:00Z', 'America/New_York')).toEqual({
      date: '2027-01-15',
      time: '14:30',
    });
    expect(splitExpiryValue('2027-01-15T23:00:00Z', 'Asia/Tokyo')).toEqual({
      date: '2027-01-16',
      time: '08:00',
    });
  });

  it('preserves non-zero seconds when present on an existing expiry', () => {
    expect(splitExpiryValue('2027-01-15T14:30:45Z', 'UTC')).toEqual({
      date: '2027-01-15',
      time: '14:30:45',
    });
  });
});

describe('resolveExpiryISO', () => {
  const fixedNow = Date.parse('2027-01-15T15:00:00Z'); // 10:00 AM in America/New_York (EST, UTC-5)

  it('resolves non-custom presets relative to now', () => {
    expect(resolveExpiryISO('never', EMPTY_CUSTOM_EXPIRY, 'UTC', fixedNow)).toEqual({});
    expect(resolveExpiryISO('1h', EMPTY_CUSTOM_EXPIRY, 'UTC', fixedNow)).toEqual({
      iso: '2027-01-15T16:00:00.000Z',
    });
    expect(resolveExpiryISO('24h', EMPTY_CUSTOM_EXPIRY, 'UTC', fixedNow)).toEqual({
      iso: '2027-01-16T15:00:00.000Z',
    });
    expect(resolveExpiryISO('7d', EMPTY_CUSTOM_EXPIRY, 'UTC', fixedNow)).toEqual({
      iso: '2027-01-22T15:00:00.000Z',
    });
    expect(resolveExpiryISO('30d', EMPTY_CUSTOM_EXPIRY, 'UTC', fixedNow)).toEqual({
      iso: '2027-02-14T15:00:00.000Z',
    });
  });

  it('rejects missing date, missing time, or both with targeted invalidField', () => {
    expect(resolveExpiryISO('custom', { date: '', time: '' }, 'UTC', fixedNow)).toEqual({
      error: 'Choose an expiration date and time.',
      invalidField: 'both',
    });
    expect(resolveExpiryISO('custom', { date: '', time: '14:30' }, 'UTC', fixedNow)).toEqual({
      error: 'Choose an expiration date.',
      invalidField: 'date',
    });
    expect(resolveExpiryISO('custom', { date: '2027-01-16', time: '' }, 'UTC', fixedNow)).toEqual({
      error: 'Choose an expiration time.',
      invalidField: 'time',
    });
  });

  it('rejects invalid civil dates and invalid or 24:00 clock times', () => {
    expect(resolveExpiryISO('custom', { date: '2027-02-30', time: '14:30' }, 'UTC', fixedNow)).toEqual({
      error: 'Choose a valid expiration date.',
      invalidField: 'date',
    });
    expect(resolveExpiryISO('custom', { date: '2027-01-16', time: '24:00' }, 'UTC', fixedNow)).toEqual({
      error: 'Choose a valid expiration time.',
      invalidField: 'time',
    });
    expect(resolveExpiryISO('custom', { date: '2027-01-16', time: '99:99' }, 'UTC', fixedNow)).toEqual({
      error: 'Choose a valid expiration time.',
      invalidField: 'time',
    });
  });

  it('rejects past and equal custom timestamps and marks date vs both appropriately', () => {
    // Earlier date than today in America/New_York (2027-01-15).
    expect(resolveExpiryISO('custom', { date: '2027-01-14', time: '23:00' }, 'America/New_York', fixedNow)).toEqual({
      error: 'Choose an expiration date and time in the future.',
      invalidField: 'date',
    });
    // Same day, earlier or exact current time (10:00 AM EST === 15:00Z).
    expect(resolveExpiryISO('custom', { date: '2027-01-15', time: '10:00' }, 'America/New_York', fixedNow)).toEqual({
      error: 'Choose an expiration date and time in the future.',
      invalidField: 'both',
    });
    expect(resolveExpiryISO('custom', { date: '2027-01-15', time: '09:30' }, 'America/New_York', fixedNow)).toEqual({
      error: 'Choose an expiration date and time in the future.',
      invalidField: 'both',
    });
  });

  it('resolves valid future custom date and time in the configured or explicit timezone', () => {
    expect(resolveExpiryISO('custom', { date: '2027-01-15', time: '10:30' }, 'America/New_York', fixedNow)).toEqual({
      iso: '2027-01-15T15:30:00.000Z',
    });

    // Preserves non-zero seconds.
    expect(resolveExpiryISO('custom', { date: '2027-01-15', time: '10:00:30' }, 'America/New_York', fixedNow)).toEqual({
      iso: '2027-01-15T15:00:30.000Z',
    });

    // Respects stored timezone preference when explicit timezone is omitted.
    setDateTimePreferences({ timezone: 'Asia/Tokyo' });
    expect(resolveExpiryISO('custom', { date: '2027-01-16', time: '09:00' }, undefined, fixedNow)).toEqual({
      iso: '2027-01-16T00:00:00.000Z',
    });

    // Handles DST offset accurately (July in America/Los_Angeles is PDT, UTC-7).
    expect(resolveExpiryISO('custom', { date: '2027-07-10', time: '09:30' }, 'America/Los_Angeles', fixedNow)).toEqual({
      iso: '2027-07-10T16:30:00.000Z',
    });

    // Spring-forward DST gap moves forward past the transition in both negative and positive UTC offsets.
    expect(resolveExpiryISO('custom', { date: '2027-03-14', time: '02:30' }, 'America/New_York', fixedNow)).toEqual({
      iso: '2027-03-14T07:30:00.000Z', // 03:30 EDT
    });
    expect(resolveExpiryISO('custom', { date: '2027-03-28', time: '02:30' }, 'Europe/Berlin', fixedNow)).toEqual({
      iso: '2027-03-28T01:30:00.000Z', // 03:30 CEST
    });

    // Autumn fall-back repeated hour resolves to the earlier occurrence (EDT, UTC-4).
    expect(resolveExpiryISO('custom', { date: '2027-11-07', time: '01:30' }, 'America/New_York', fixedNow)).toEqual({
      iso: '2027-11-07T05:30:00.000Z',
    });
  });
});
