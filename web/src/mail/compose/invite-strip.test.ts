import { describe, expect, it } from 'vitest';
import type { CalendarResource } from '../../calendar/dates';
import {
  combineInviteWallDateTime,
  defaultCalendarInvite,
  formatInviteSummary,
  hasFilledInviteDetails,
  shiftInviteStart,
  splitInviteWallDateTime,
  toggleInviteAllDay,
  validateCalendarInviteForSend,
  validateConferenceURL,
} from './invite-strip';
import type { MailDraftCalendarInvite } from './drafts';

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

describe('invite-strip helpers', () => {
  it('creates a default next-whole-hour timed invite with 1 hour duration', () => {
    const invite = defaultCalendarInvite({
      calendarID: 'cal_local',
      timezone: 'America/New_York',
      now: new Date('2026-12-10T15:20:00Z'), // 10:20 EST
    });
    expect(invite).toEqual({
      calendar_id: 'cal_local',
      start: '2026-12-10T11:00:00',
      end: '2026-12-10T12:00:00',
      all_day: false,
      timezone: 'America/New_York',
    });
  });

  it('preserves Start -> End duration auto-shift for timed and all-day invites', () => {
    const timed: MailDraftCalendarInvite = {
      calendar_id: 'cal_local',
      start: '2026-12-10T09:00:00',
      end: '2026-12-10T10:30:00',
      all_day: false,
      timezone: 'America/New_York',
    };
    const shiftedTimed = shiftInviteStart(timed, '2026-12-10T13:15');
    expect(shiftedTimed.start).toBe('2026-12-10T13:15:00');
    expect(shiftedTimed.end).toBe('2026-12-10T14:45:00');

    const allDay: MailDraftCalendarInvite = {
      calendar_id: 'cal_local',
      start: '2026-12-10',
      end: '2026-12-13',
      all_day: true,
    };
    const shiftedAllDay = shiftInviteStart(allDay, '2026-12-20');
    expect(shiftedAllDay.start).toBe('2026-12-20');
    expect(shiftedAllDay.end).toBe('2026-12-23');
  });

  it('toggles all-day cleanly without losing a valid timezone when returning to timed', () => {
    const timed: MailDraftCalendarInvite = {
      calendar_id: 'cal_local',
      start: '2026-12-10T14:00:00',
      end: '2026-12-10T15:00:00',
      all_day: false,
      timezone: 'America/New_York',
    };
    const allDay = toggleInviteAllDay(timed, true, 'America/New_York');
    expect(allDay.all_day).toBe(true);
    expect(allDay.start).toBe('2026-12-10');
    expect(allDay.end).toBe('2026-12-11');
    expect(allDay.timezone).toBe('');

    const backToTimed = toggleInviteAllDay(allDay, false, 'America/New_York');
    expect(backToTimed.all_day).toBe(false);
    expect(backToTimed.start).toBe('2026-12-10T09:00:00');
    expect(backToTimed.end).toBe('2026-12-10T10:00:00');
    expect(backToTimed.timezone).toBe('America/New_York');

    const restoredTimed = toggleInviteAllDay(allDay, false, 'America/New_York', new Date('2026-12-10T12:00:00Z'), {
      startTime: '14:00:00',
      endTime: '15:30:00',
      timezone: 'America/Chicago',
    });
    expect(restoredTimed.all_day).toBe(false);
    expect(restoredTimed.start).toBe('2026-12-10T14:00:00');
    expect(restoredTimed.end).toBe('2026-12-10T15:30:00');
    expect(restoredTimed.timezone).toBe('America/Chicago');
  });

  it('detects filled invite details for removal confirmation', () => {
    const baseline = defaultCalendarInvite({
      calendarID: 'cal_local',
      timezone: 'America/New_York',
      now: new Date('2026-12-10T15:20:00Z'),
    });
    expect(hasFilledInviteDetails(baseline, baseline)).toBe(false);
    expect(hasFilledInviteDetails({ ...baseline, location: 'Conf Room' }, baseline)).toBe(true);
    expect(hasFilledInviteDetails({ ...baseline, conference_url: 'https://meet.example/1' }, baseline)).toBe(true);
    expect(hasFilledInviteDetails({ ...baseline, recurrence: { frequency: 'weekly' } }, baseline)).toBe(true);
    expect(hasFilledInviteDetails({ ...baseline, start: '2026-12-10T12:00:00' }, baseline)).toBe(true);
    expect(hasFilledInviteDetails(baseline, null)).toBe(true);
  });

  it('validates conference_url strictly', () => {
    expect(validateConferenceURL('')).toBeNull();
    expect(validateConferenceURL('https://meet.example/room-1')).toBeNull();
    expect(validateConferenceURL('http://meet.example/room-1')).toBeNull();
    expect(validateConferenceURL('javascript:alert(1)')).toBeTruthy();
    expect(validateConferenceURL('https://user:pass@meet.example/room')).toBeTruthy();
    expect(validateConferenceURL('not-a-url')).toBeTruthy();
  });

  it('validates invite send rules (recipients, local calendar, timing, URL, recurrence)', () => {
    const base: MailDraftCalendarInvite = {
      calendar_id: 'cal_local',
      start: '2026-12-10T11:00:00',
      end: '2026-12-10T12:00:00',
      all_day: false,
      timezone: 'America/New_York',
    };
    const validCtx = {
      to: ['samira@studio.example'],
      cc: [],
      localWritableCalendars: [localCal],
      calendarsState: 'ready' as const,
    };

    expect(validateCalendarInviteForSend(base, validCtx)).toBeNull();
    // Cc alone is valid (optional attendee), Bcc alone is rejected.
    expect(validateCalendarInviteForSend(base, { ...validCtx, to: [], cc: ['opt@studio.example'] })).toBeNull();
    expect(validateCalendarInviteForSend(base, { ...validCtx, to: [], cc: [] })).toContain('To or Cc');

    // No local writable calendar (when calendars loaded successfully).
    expect(validateCalendarInviteForSend(base, { ...validCtx, localWritableCalendars: [] })).toContain('No local writable calendar');

    // Failed calendar fetch preserves existing saved calendar_id and shows load error when blank.
    expect(validateCalendarInviteForSend(base, { ...validCtx, localWritableCalendars: [], calendarsState: 'error' })).toBeNull();
    expect(
      validateCalendarInviteForSend({ ...base, calendar_id: '' }, { ...validCtx, localWritableCalendars: [], calendarsState: 'error' }),
    ).toContain('Could not load calendars');

    // Invalid time range.
    expect(validateCalendarInviteForSend({ ...base, end: '2026-12-10T10:00:00' }, validCtx)).toContain('end time must be after');
    expect(validateCalendarInviteForSend({ ...base, all_day: true, start: '2026-12-10', end: '2026-12-10' }, validCtx)).toContain('end date must be after');

    // Missing timezone on timed invite.
    expect(validateCalendarInviteForSend({ ...base, timezone: '' }, validCtx)).toContain('time zone');

    // Invalid conference URL.
    expect(validateCalendarInviteForSend({ ...base, conference_url: 'ftp://bad.example' }, validCtx)).toContain('http:// or https://');

    // Recurrence until before start.
    expect(
      validateCalendarInviteForSend(
        { ...base, recurrence: { frequency: 'daily', until: '2026-12-09' } },
        validCtx,
      ),
    ).toContain('Last repeat date');
  });

  it('formats compact invite summaries', () => {
    expect(
      formatInviteSummary(
        { start: '2026-12-10T11:00:00', end: '2026-12-10T12:00:00', all_day: false },
        'Work',
        '24h',
      ),
    ).toContain('Work');
    expect(
      formatInviteSummary(
        { start: '2026-12-10T11:00:15', end: '2026-12-10T12:00:45', all_day: false },
        'Work',
        '24h',
      ),
    ).toContain('11:00:15–12:00:45');
    expect(
      formatInviteSummary({ start: '2026-12-10', end: '2026-12-11', all_day: true }, 'Personal'),
    ).toContain('All day');
  });

  it('splits and combines invite wall-clock values while preserving non-zero seconds and rolling 24:00 to next day', () => {
    expect(splitInviteWallDateTime('2027-02-10T10:15:00')).toEqual({ date: '2027-02-10', time: '10:15' });
    expect(splitInviteWallDateTime('2027-02-10T10:15:30')).toEqual({ date: '2027-02-10', time: '10:15:30' });
    expect(splitInviteWallDateTime('2027-02-10')).toEqual({ date: '2027-02-10', time: '' });
    expect(splitInviteWallDateTime('')).toEqual({ date: '', time: '' });

    expect(combineInviteWallDateTime('2027-02-10', '10:15')).toBe('2027-02-10T10:15:00');
    expect(combineInviteWallDateTime('2027-02-10', '10:15:30')).toBe('2027-02-10T10:15:30');
    expect(combineInviteWallDateTime('2027-02-10', '24:00')).toBe('2027-02-11T00:00:00');
    expect(combineInviteWallDateTime('2027-02-10', '', '09:00')).toBe('2027-02-10T09:00:00');
    expect(combineInviteWallDateTime('', '10:15')).toBe('');

    const withSeconds: MailDraftCalendarInvite = {
      calendar_id: 'cal_local',
      start: '2027-02-10T10:15:30',
      end: '2027-02-10T11:45:45',
      all_day: false,
      timezone: 'America/New_York',
    };
    const shiftedDate = shiftInviteStart(withSeconds, combineInviteWallDateTime('2027-02-12', '10:15:30'));
    expect(shiftedDate.start).toBe('2027-02-12T10:15:30');
    expect(shiftedDate.end).toBe('2027-02-12T11:45:45');
  });
});
