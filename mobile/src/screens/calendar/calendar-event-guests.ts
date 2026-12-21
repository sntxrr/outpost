import type { components } from '@outpost/api-client';

import type { CalendarSyncConnection } from './calendar-projection';
import type { CalendarSendingIdentity } from './calendar-queries';

export type AttendeeStatusEntry = components['schemas']['AttendeeStatus'];

export interface EventGuestSummary {
  readonly has_guests?: boolean;
  readonly participation?: string;
  readonly organizer?: string;
  readonly attendees?: readonly string[] | null;
  readonly attendee_statuses?: readonly AttendeeStatusEntry[] | null;
}

export type ReadOnlyGuestList =
  | { readonly kind: 'none' }
  | { readonly kind: 'statuses'; readonly items: readonly AttendeeStatusEntry[] }
  | { readonly kind: 'addresses'; readonly items: readonly string[] };

const SIMPLE_EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+$/;

/** Case-insensitive self-address key matching backend `selfAddressKey` and web `event-guests.ts`. */
export function selfAttendeeKey(email: string): string {
  return email.trim().toLowerCase();
}

/** Matches backend attendee comparison: domain is case-insensitive, mailbox preserves case. */
export function attendeeKey(email: string): string {
  const trimmed = email.trim();
  const at = trimmed.lastIndexOf('@') + 1;
  return at > 0 ? trimmed.slice(0, at) + trimmed.slice(at).toLowerCase() : trimmed.toLowerCase();
}

/** Collects normalized case-insensitive self email keys from `attendee_statuses` and extra own emails. */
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
 * Collects the User's own Calendar/Mail addresses from Workspace Sending Identities
 * and synced Calendar connection account labels (when email-shaped).
 */
export function collectOwnCalendarEmails(
  sendingIdentities?: readonly Pick<CalendarSendingIdentity, 'email'>[] | null,
  syncConnections?: readonly Pick<CalendarSyncConnection, 'account_label'>[] | null,
): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw?: string | null) => {
    const trimmed = raw?.trim() ?? '';
    if (!trimmed || !SIMPLE_EMAIL_RE.test(trimmed)) return;
    const key = selfAttendeeKey(trimmed);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  for (const identity of sendingIdentities ?? []) {
    push(identity.email);
  }
  for (const conn of syncConnections ?? []) {
    push(conn.account_label);
  }
  return out;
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
 * True when the event is a Received Invitation (someone else organized it and
 * the User has a participation status). On synced Google/CalDAV calendars, the
 * server also sets `participation: "accepted"` on the User's own solo events and
 * Sent Invitations because the provider lists the organizer as an accepted
 * attendee; checking that `organizer` is not self avoids misclassifying the
 * User's own synced events as Received Invitations. When `organizer` is omitted,
 * falls back to `Boolean(event.participation)`.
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
 * True for a solo Event (0 external guests and not a Received Invitation).
 * Checks both `has_guests` and `isReceivedInvitation` so a 1-on-1 Received
 * Invitation whose external organizer is not in `attendees` (`has_guests=false`,
 * `participation` set) stays a Received Invitation.
 */
export function isSoloCalendarEvent(
  event: EventGuestSummary,
  extraSelfEmails?: readonly string[],
): boolean {
  return !eventHasExternalGuests(event) && !isReceivedInvitation(event, extraSelfEmails);
}

/**
 * Solo Events with no external guests, no received-invitation participation, and
 * no following Tasks delete immediately straight to Trash with Undo.
 */
export function canDeleteEventImmediately(
  event: EventGuestSummary & {
    readonly recurring?: boolean;
    readonly following_task_count?: number;
  },
  extraSelfEmails?: readonly string[],
): boolean {
  return (
    !event.recurring &&
    isSoloCalendarEvent(event, extraSelfEmails) &&
    !(event.following_task_count && event.following_task_count > 0)
  );
}

/**
 * Splits stored `attendees` into editable external guests and preserved hidden
 * self `ATTENDEE` entries using server-computed `is_self` flags.
 */
export function splitEditableAttendees(
  attendees: readonly string[] | null | undefined,
  attendeeStatuses?: readonly AttendeeStatusEntry[] | null,
): { readonly guests: string[]; readonly hiddenSelf: string[] } {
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

/**
 * Re-combines editable external guest addresses with preserved hidden self
 * `ATTENDEE` entries for PATCH payloads so stored self RSVPs/parameters are
 * never dropped, preserving original wire order when `originalOrder` is supplied.
 */
export function mergeAttendeesForPatch(
  guests: readonly string[],
  hiddenSelf: readonly string[],
  originalOrder?: readonly string[] | null,
): string[] {
  const pushUnique = (target: string[], seen: Set<string>, email: string) => {
    const trimmed = email.trim();
    if (!trimmed) return;
    const key = attendeeKey(trimmed);
    if (seen.has(key)) return;
    seen.add(key);
    target.push(trimmed);
  };

  if (hiddenSelf.length === 0) {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const email of guests) {
      pushUnique(out, seen, email);
    }
    return out;
  }

  const hiddenByKey = new Map<string, string>();
  for (const email of hiddenSelf) {
    const key = selfAttendeeKey(email);
    if (key && !hiddenByKey.has(key)) hiddenByKey.set(key, email);
  }
  const wantedGuests = new Set(guests.map(attendeeKey));
  const merged: string[] = [];
  const seen = new Set<string>();

  for (const email of originalOrder ?? []) {
    const selfMatch = hiddenByKey.get(selfAttendeeKey(email));
    if (selfMatch) {
      pushUnique(merged, seen, selfMatch);
    } else if (wantedGuests.has(attendeeKey(email))) {
      pushUnique(merged, seen, email);
    }
  }
  for (const email of hiddenSelf) {
    pushUnique(merged, seen, email);
  }
  for (const email of guests) {
    if (hiddenByKey.has(selfAttendeeKey(email))) continue;
    pushUnique(merged, seen, email);
  }
  return merged;
}

/** Returns only addresses that do not match any known self email case-insensitively. */
export function filterExternalAttendees(
  addresses: readonly string[],
  selfEmails: Iterable<string>,
): string[] {
  const selfKeys = new Set<string>();
  for (const email of selfEmails) {
    const key = selfAttendeeKey(email);
    if (key) selfKeys.add(key);
  }
  if (selfKeys.size === 0) return [...addresses];
  return addresses.filter((email) => !selfKeys.has(selfAttendeeKey(email)));
}

/**
 * Extracts external attendee email addresses (never self) for outbound
 * notifications, Email guests composer recipients, and cancel prompts.
 */
export function extractExternalAttendeeEmails(
  event?: EventGuestSummary | null,
  extraSelfEmails?: readonly string[],
): string[] {
  if (!event || !eventHasExternalGuests(event)) {
    return [];
  }
  const selfKeys = selfEmailSet(event.attendee_statuses, extraSelfEmails);
  if (event.attendee_statuses && event.attendee_statuses.length > 0) {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of event.attendee_statuses) {
      if (entry.is_self) continue;
      const key = selfAttendeeKey(entry.email);
      if (!key || selfKeys.has(key) || seen.has(key)) continue;
      seen.add(key);
      out.push(entry.email);
    }
    if (out.length > 0) return out;
  }
  return filterExternalAttendees(event.attendees ?? [], selfKeys);
}

export interface EmailGuestRecipient {
  readonly email: string;
  readonly name?: string;
}

/**
 * Extracts email recipients for the `"Email guests"` action:
 * - Includes all external attendees (excluding self, preserving display names).
 * - On Received Invitations (including 1-on-1 invites where `has_guests === false`),
 *   also includes the external `organizer` so the User can email the organizer.
 */
export function extractEmailGuestsRecipients(
  event?: EventGuestSummary | null,
  extraSelfEmails?: readonly string[],
): EmailGuestRecipient[] {
  if (!event) return [];
  const selfKeys = selfEmailSet(event.attendee_statuses, extraSelfEmails);
  const nameByKey = new Map<string, string>();
  for (const entry of event.attendee_statuses ?? []) {
    if (entry.name?.trim()) {
      nameByKey.set(selfAttendeeKey(entry.email), entry.name.trim());
    }
  }
  const seen = new Set<string>();
  const out: EmailGuestRecipient[] = [];
  const push = (email?: string | null) => {
    const trimmed = email?.trim() ?? '';
    if (!trimmed) return;
    const key = selfAttendeeKey(trimmed);
    if (!key || selfKeys.has(key) || seen.has(key)) return;
    seen.add(key);
    const name = nameByKey.get(key);
    out.push(name ? { email: trimmed, name } : { email: trimmed });
  };

  for (const email of extractExternalAttendeeEmails(event, extraSelfEmails)) {
    push(email);
  }
  if (isReceivedInvitation(event, extraSelfEmails) && event.organizer) {
    push(event.organizer);
  }
  return out;
}

/**
 * Computes the read-only guest list for Event details:
 * - Solo Events hide self completely (never falling back to raw `attendees`).
 * - Sent Invitations hide self and show only external guests.
 * - Received Invitations keep all attendees including self so the User's RSVP
 *   status badge remains visible.
 * - Older servers without `has_guests` / `attendee_statuses` fall back cleanly.
 */
export function resolveReadOnlyGuestList(
  event?: EventGuestSummary | null,
  fallbackAttendees?: readonly string[] | null,
  extraSelfEmails?: readonly string[],
): ReadOnlyGuestList {
  const received = event ? isReceivedInvitation(event, extraSelfEmails) : false;
  if (event?.attendee_statuses && event.attendee_statuses.length > 0) {
    const items = received
      ? [...event.attendee_statuses]
      : event.attendee_statuses.filter((entry) => !entry.is_self);
    return items.length > 0 ? { kind: 'statuses', items } : { kind: 'none' };
  }
  if (event && event.has_guests === false && !received) {
    return { kind: 'none' };
  }
  if (fallbackAttendees && fallbackAttendees.length > 0) {
    const selfKeys = selfEmailSet(event?.attendee_statuses, extraSelfEmails);
    const filtered = received
      ? [...fallbackAttendees]
      : filterExternalAttendees(fallbackAttendees, selfKeys);
    return filtered.length > 0 ? { kind: 'addresses', items: filtered } : { kind: 'none' };
  }
  return { kind: 'none' };
}
