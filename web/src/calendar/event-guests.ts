import type { components } from '../api/schema';

export type AttendeeStatusEntry = components['schemas']['AttendeeStatus'];

export interface EventGuestSummary {
  has_guests?: boolean;
  participation?: string;
  organizer?: string;
  attendees?: readonly string[] | null;
  attendee_statuses?: readonly AttendeeStatusEntry[] | null;
}

/** Case-insensitive self-address key matching backend selfAddressKey. */
export function selfAttendeeKey(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Reports whether the event or occurrence has at least one attendee other than
 * the User, preferring server-computed `has_guests` with a safe fallback for
 * older servers that omit `has_guests` / `is_self`.
 */
export function eventHasExternalGuests(event: EventGuestSummary): boolean {
  if (typeof event.has_guests === 'boolean') return event.has_guests;
  if (event.attendee_statuses && event.attendee_statuses.length > 0) {
    const hasSelfFlags = event.attendee_statuses.some((entry) => typeof entry.is_self === 'boolean');
    if (hasSelfFlags) {
      return event.attendee_statuses.some((entry) => !entry.is_self);
    }
    return true;
  }
  return (event.attendees?.length ?? 0) > 0;
}

/**
 * True when the event is a received invitation (someone else organized it and
 * the User has a participation status). On synced Google/CalDAV calendars, the
 * server also populates `participation: "accepted"` on the User's own solo
 * events and sent invitations because the provider lists the organizer as an
 * accepted attendee; checking that `organizer` is not self avoids misclassifying
 * the User's own synced events as received invitations. When `organizer` is
 * omitted, falls back to `Boolean(event.participation)`.
 */
export function isReceivedInvitation(
  event: EventGuestSummary,
  extraSelfEmails?: readonly string[],
): boolean {
  if (!event.participation) return false;
  const organizer = event.organizer ? selfAttendeeKey(event.organizer) : '';
  if (!organizer) return true;
  const selfKeys = selfEmailSet(event.attendee_statuses, extraSelfEmails);
  return !selfKeys.has(organizer);
}

/**
 * True for a solo Event (0 external guests and not a received invitation).
 * Checks both `has_guests` and `isReceivedInvitation` because a 1-on-1 received
 * invitation whose organizer is not listed as an attendee has `has_guests=false`
 * while `participation` is non-empty and `organizer` is external.
 */
export function isSoloCalendarEvent(
  event: EventGuestSummary,
  extraSelfEmails?: readonly string[],
): boolean {
  return !eventHasExternalGuests(event) && !isReceivedInvitation(event, extraSelfEmails);
}

/** Collects normalized case-insensitive self email keys from statuses and extra self addresses. */
export function selfEmailSet(
  attendeeStatuses?: readonly AttendeeStatusEntry[] | null,
  extraSelfEmails?: readonly string[],
): Set<string> {
  const keys = new Set<string>();
  for (const entry of attendeeStatuses ?? []) {
    if (entry.is_self) {
      const key = selfAttendeeKey(entry.email);
      if (key) keys.add(key);
    }
  }
  for (const email of extraSelfEmails ?? []) {
    const key = selfAttendeeKey(email);
    if (key) keys.add(key);
  }
  return keys;
}

/**
 * Splits stored `attendees` into editable external guests and preserved hidden
 * self ATTENDEE entries using server-computed `is_self` flags.
 */
export function splitEditableAttendees(
  attendees: readonly string[] | null | undefined,
  attendeeStatuses?: readonly AttendeeStatusEntry[] | null,
): { guests: string[]; hiddenSelf: string[] } {
  const selfKeys = selfEmailSet(attendeeStatuses);
  if (selfKeys.size === 0) {
    return { guests: [...(attendees ?? [])], hiddenSelf: [] };
  }
  const guests: string[] = [];
  const hiddenSelf: string[] = [];
  for (const email of attendees ?? []) {
    if (selfKeys.has(selfAttendeeKey(email))) {
      hiddenSelf.push(email);
    } else {
      guests.push(email);
    }
  }
  return { guests, hiddenSelf };
}
