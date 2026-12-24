import { describe, expect, it, vi } from 'vitest';
import { resolveContextMenuEntries } from '../components/ui/context-menu-rules';
import type { CalendarResource } from './dates';
import {
  attendeeStatusLabel,
  buildEventResponseBody,
  calendarEventContextActions,
  calendarSlotContextActions,
  canDeleteEventImmediately,
  canStartEventAction,
  duplicateActionLabel,
  getCalendarEventActionRules,
  getDefaultCalendarID,
  getInvitationCalendars,
  getWritableCalendars,
  isCalendarEventReadOnly,
  needsRecurringResponseScope,
  resolveInvitationCalendarID,
  type CalendarEventMenuTarget,
} from './event-actions';

function makeCalendar(overrides: Partial<CalendarResource> = {}): CalendarResource {
  return {
    id: 'cal-1',
    slug: 'personal',
    name: 'Personal',
    color: '#2563eb',
    hidden: false,
    order: 0,
    read_only: false,
    dav_exposed: true,
    etag: 'etag-1',
    ...overrides,
  };
}

const writableCal = makeCalendar({ id: 'cal-w', name: 'Work', hidden: false, read_only: false });
const secondWritableCal = makeCalendar({ id: 'cal-p', name: 'Personal', hidden: false, read_only: false });
const syncedWritableCal = makeCalendar({
  id: 'cal-s',
  name: 'Google',
  hidden: false,
  read_only: false,
  sync_connection_id: 'scn-1',
});
const hiddenWritableCal = makeCalendar({ id: 'cal-h', name: 'Hidden', hidden: true, read_only: false });
const readOnlyCal = makeCalendar({ id: 'cal-ro', name: 'Holidays', hidden: false, read_only: true });

describe('calendar event action rules', () => {
  it('filters writable calendars and picks preferred default or falls back to first visible writable', () => {
    expect(getWritableCalendars([readOnlyCal, hiddenWritableCal, writableCal]).map((c) => c.id)).toEqual([
      'cal-h',
      'cal-w',
    ]);
    expect(getDefaultCalendarID([readOnlyCal, hiddenWritableCal, writableCal])).toBe('cal-w');
    expect(getDefaultCalendarID([readOnlyCal, hiddenWritableCal])).toBe('cal-h');
    expect(getDefaultCalendarID([readOnlyCal])).toBe('');

    // Preferred default calendar wins when writable (even if hidden or synced).
    const all = [readOnlyCal, writableCal, secondWritableCal, hiddenWritableCal, syncedWritableCal];
    expect(getDefaultCalendarID(all, 'cal-p')).toBe('cal-p');
    expect(getDefaultCalendarID(all, 'cal-h')).toBe('cal-h');
    expect(getDefaultCalendarID(all, 'cal-s')).toBe('cal-s');

    // Read-only, missing, or empty preferred calendar falls back quietly.
    expect(getDefaultCalendarID(all, 'cal-ro')).toBe('cal-w');
    expect(getDefaultCalendarID(all, 'cal-deleted')).toBe('cal-w');
    expect(getDefaultCalendarID(all, '')).toBe('cal-w');
  });

  it('resolves email invitation calendar with explicit pick > local default > last picked > first local', () => {
    const all = [readOnlyCal, syncedWritableCal, writableCal, secondWritableCal];
    expect(getInvitationCalendars(all).map((c) => c.id)).toEqual(['cal-w', 'cal-p']);

    // Default calendar wins over last picked when writable and local.
    expect(resolveInvitationCalendarID(all, { defaultID: 'cal-p', lastPickedID: 'cal-w' })).toBe('cal-p');
    // Explicit one-off pick wins over default and last picked.
    expect(resolveInvitationCalendarID(all, { picked: 'cal-w', defaultID: 'cal-p', lastPickedID: 'cal-p' })).toBe('cal-w');
    // Synced, read-only, or deleted default falls back quietly to last picked.
    expect(resolveInvitationCalendarID(all, { defaultID: 'cal-s', lastPickedID: 'cal-p' })).toBe('cal-p');
    expect(resolveInvitationCalendarID(all, { defaultID: 'cal-ro', lastPickedID: 'cal-p' })).toBe('cal-p');
    expect(resolveInvitationCalendarID(all, { defaultID: 'cal-deleted', lastPickedID: 'cal-p' })).toBe('cal-p');
    // Unusable default and unusable last picked fall back to first local writable calendar.
    expect(resolveInvitationCalendarID(all, { defaultID: 'cal-s', lastPickedID: 'cal-ro' })).toBe('cal-w');
    expect(resolveInvitationCalendarID([readOnlyCal, syncedWritableCal], { defaultID: 'cal-s' })).toBe('');
  });

  it('detects read-only events and computes duplicate labels consistently', () => {
    expect(isCalendarEventReadOnly('cal-w', [writableCal, readOnlyCal])).toBe(false);
    expect(isCalendarEventReadOnly('cal-ro', [writableCal, readOnlyCal])).toBe(true);
    expect(isCalendarEventReadOnly('missing', [writableCal])).toBe(true);

    expect(duplicateActionLabel({ readOnly: false, recurring: false }, 'dialog')).toBe('Duplicate event');
    expect(duplicateActionLabel({ readOnly: false, recurring: false }, 'short')).toBe('Duplicate');
    expect(duplicateActionLabel({ readOnly: false, recurring: true }, 'dialog')).toBe('Duplicate series');
    expect(duplicateActionLabel({ readOnly: false, recurring: true }, 'short')).toBe('Duplicate series');
    expect(duplicateActionLabel({ readOnly: true, recurring: false }, 'short')).toBe('Copy to Calendar');
    expect(duplicateActionLabel({ readOnly: true, recurring: true }, 'short')).toBe('Copy series to Calendar');
  });

  it('computes capabilities and meeting link metadata for writable, recurring, and read-only events', () => {
    const writable = getCalendarEventActionRules({
      event: { calendar_id: 'cal-w', recurring: false },
      calendars: [writableCal, hiddenWritableCal, readOnlyCal],
      linkSources: { conference_url: 'https://meet.google.com/abc-defg-hij' },
    });
    expect(writable.readOnly).toBe(false);
    expect(writable.canEdit).toBe(true);
    expect(writable.canDuplicate).toBe(true);
    expect(writable.canDelete).toBe(true);
    expect(writable.canMove).toBe(true);
    expect(writable.moveTargets.map((c) => c.id)).toEqual(['cal-h']);
    expect(writable.meetingLink?.href).toBe('https://meet.google.com/abc-defg-hij');
    expect(writable.joinHost).toBe('meet.google.com');

    const readOnlyWithWritable = getCalendarEventActionRules({
      event: { calendar_id: 'cal-ro', recurring: true },
      calendars: [writableCal, readOnlyCal],
    });
    expect(readOnlyWithWritable.readOnly).toBe(true);
    expect(readOnlyWithWritable.canEdit).toBe(false);
    expect(readOnlyWithWritable.canDelete).toBe(false);
    expect(readOnlyWithWritable.canDuplicate).toBe(true);
    expect(readOnlyWithWritable.duplicateShortLabel).toBe('Copy series to Calendar');
    expect(canStartEventAction('edit', readOnlyWithWritable)).toBe(false);
    expect(canStartEventAction('delete', readOnlyWithWritable)).toBe(false);
    expect(canStartEventAction('duplicate', readOnlyWithWritable)).toBe(true);

    const readOnlyOnly = getCalendarEventActionRules({
      event: { calendar_id: 'cal-ro', recurring: false },
      calendars: [readOnlyCal],
    });
    expect(readOnlyOnly.hasWritableCalendar).toBe(false);
    expect(readOnlyOnly.canDuplicate).toBe(false);
    expect(canStartEventAction('duplicate', readOnlyOnly)).toBe(false);
  });

  it('determines immediate-delete eligibility using has_guests, participation, and older-server fallback', () => {
    expect(canDeleteEventImmediately({ recurring: false, attendees: [] })).toBe(true);
    expect(canDeleteEventImmediately({ recurring: false, attendees: null })).toBe(true);
    expect(canDeleteEventImmediately({ recurring: false, attendees: [], following_task_count: 0 })).toBe(true);
    expect(canDeleteEventImmediately({ recurring: false, attendees: [], following_task_count: 1 })).toBe(false);
    expect(canDeleteEventImmediately({ recurring: true, attendees: [] })).toBe(false);
    // Older-server fallback (has_guests undefined): raw attendees block immediate delete.
    expect(canDeleteEventImmediately({ recurring: false, attendees: ['a@example.com'] })).toBe(false);
    // Synced solo Event with stored self attendee and provider participation="accepted": deletes immediately!
    expect(canDeleteEventImmediately({
      recurring: false,
      has_guests: false,
      participation: 'accepted',
      organizer: 'me@gmail.com',
      attendees: ['me@gmail.com'],
      attendee_statuses: [{ email: 'me@gmail.com', is_self: true, status: 'accepted' }],
    })).toBe(true);
    // 1-on-1 Received Invitation (has_guests=false, participation non-empty, external organizer): still confirms before delete!
    expect(canDeleteEventImmediately({
      recurring: false,
      has_guests: false,
      participation: 'accepted',
      organizer: 'ada@example.com',
      attendees: ['me@example.com'],
      attendee_statuses: [{ email: 'me@example.com', is_self: true, status: 'accepted' }],
    })).toBe(false);
    // Missing organizer with participation set still confirms before delete.
    expect(canDeleteEventImmediately({
      recurring: false,
      has_guests: false,
      participation: 'accepted',
      attendees: ['me@example.com'],
      attendee_statuses: [{ email: 'me@example.com', is_self: true, status: 'accepted' }],
    })).toBe(false);
    // Sent Invitation (has_guests=true, even on synced calendar with organizer=self): confirms before delete!
    expect(canDeleteEventImmediately({
      recurring: false,
      has_guests: true,
      participation: 'accepted',
      organizer: 'me@example.com',
      attendees: ['me@example.com', 'bob@example.com'],
      attendee_statuses: [
        { email: 'me@example.com', is_self: true, status: 'accepted' },
        { email: 'bob@example.com', is_self: false, status: 'needs_action' },
      ],
    })).toBe(false);
    // Partial older server with is_self flags but no has_guests field.
    expect(canDeleteEventImmediately({
      recurring: false,
      attendees: ['me@example.com'],
      attendee_statuses: [{ email: 'me@example.com', is_self: true, status: 'accepted' }],
    })).toBe(true);
  });

  it('resolves event context menu entries for writable, recurring, and read-only events', () => {
    const callbacks = {
      onOpen: vi.fn(),
      onEdit: vi.fn(),
      onDuplicate: vi.fn(),
      onAddToTasksNew: vi.fn(),
      onAddToTasksExisting: vi.fn(),
      onDelete: vi.fn(),
    };
    const makeTarget = (
      event: { calendar_id: string; recurring: boolean },
      calendars: readonly CalendarResource[],
      busy = false,
    ): CalendarEventMenuTarget => ({
      rules: getCalendarEventActionRules({ event, calendars, pending: busy }),
      busy,
      ...callbacks,
    });

    const writableEntries = resolveContextMenuEntries(calendarEventContextActions, {
      target: makeTarget({ calendar_id: 'cal-w', recurring: false }, [writableCal]),
      count: 1,
    });
    expect(writableEntries.map((e) => (e.kind === 'separator' ? '---' : e.label))).toEqual([
      'Open',
      'Edit',
      'Duplicate',
      '---',
      'Add to Tasks: New task',
      'Add to a task…',
      '---',
      'Move to Trash',
    ]);

    const recurringEntries = resolveContextMenuEntries(calendarEventContextActions, {
      target: makeTarget({ calendar_id: 'cal-w', recurring: true }, [writableCal]),
      count: 1,
    });
    expect(recurringEntries.map((e) => (e.kind === 'separator' ? '---' : e.label))).toEqual([
      'Open',
      'Edit',
      'Duplicate series',
      '---',
      'Add to Tasks: New task',
      'Add to a task…',
      '---',
      'Move to Trash',
    ]);

    const readOnlyEntries = resolveContextMenuEntries(calendarEventContextActions, {
      target: makeTarget({ calendar_id: 'cal-ro', recurring: false }, [writableCal, readOnlyCal]),
      count: 1,
    });
    expect(readOnlyEntries.map((e) => (e.kind === 'separator' ? '---' : e.label))).toEqual([
      'Open',
      'Copy to Calendar',
      '---',
      'Add to Tasks: New task',
      'Add to a task…',
    ]);

    const readOnlyNoWritable = resolveContextMenuEntries(calendarEventContextActions, {
      target: makeTarget({ calendar_id: 'cal-ro', recurring: false }, [readOnlyCal]),
      count: 1,
    });
    expect(readOnlyNoWritable.map((e) => (e.kind === 'separator' ? '---' : e.label))).toEqual([
      'Open',
      '---',
      'Add to Tasks: New task',
      'Add to a task…',
    ]);
  });

  it('resolves empty time slot context menu entries respecting writable-calendar guards', () => {
    const allowed = resolveContextMenuEntries(calendarSlotContextActions, {
      target: { canCreate: true, busy: false, onCreate: vi.fn() },
      count: 1,
    });
    expect(allowed.map((e) => (e.kind === 'separator' ? '---' : e.label))).toEqual(['New event']);

    const blocked = resolveContextMenuEntries(calendarSlotContextActions, {
      target: { canCreate: false, busy: false, onCreate: vi.fn() },
      count: 1,
    });
    expect(blocked).toEqual([]);
  });

  it('determines when RSVP requires the recurring scope prompt and builds response payloads', () => {
    expect(needsRecurringResponseScope({ recurring: false })).toBe(false);
    expect(needsRecurringResponseScope({ recurring: false }, '2027-03-16T10:00:00Z')).toBe(false);
    expect(needsRecurringResponseScope({ recurring: true })).toBe(false);
    expect(needsRecurringResponseScope({ recurring: true }, '')).toBe(false);
    expect(needsRecurringResponseScope({ recurring: true }, '2027-03-16T10:00:00Z')).toBe(true);

    expect(buildEventResponseBody('declined', 'occurrence', '2027-03-16T10:00:00Z')).toEqual({
      status: 'declined',
      scope: 'occurrence',
      recurrence_id: '2027-03-16T10:00:00Z',
    });
    // Series scope must omit recurrence_id so the backend accepts it.
    expect(buildEventResponseBody('accepted', 'series', '2027-03-16T10:00:00Z')).toEqual({
      status: 'accepted',
      scope: 'series',
    });
    expect(buildEventResponseBody('tentative')).toEqual({ status: 'tentative' });
    // Guard against occurrence scope without a recurrence_id.
    expect(buildEventResponseBody('declined', 'occurrence')).toEqual({ status: 'declined' });
  });

  it('formats per-attendee participation status badge labels', () => {
    expect(attendeeStatusLabel('accepted')).toBe('Accepted');
    expect(attendeeStatusLabel('tentative')).toBe('Maybe');
    expect(attendeeStatusLabel('declined')).toBe('Declined');
    expect(attendeeStatusLabel('needs_action')).toBe('Pending');
  });
});
