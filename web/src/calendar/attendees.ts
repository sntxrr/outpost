import type { components } from '../api/schema';
import {
  isReceivedInvitation,
  selfAttendeeKey,
  type AttendeeStatusEntry,
  type EventGuestSummary,
} from './event-guests';

export {
  eventHasExternalGuests,
  isReceivedInvitation,
  isSoloCalendarEvent,
  selfAttendeeKey,
  selfEmailSet,
  splitEditableAttendees,
  type AttendeeStatusEntry,
  type EventGuestSummary,
} from './event-guests';

type ContactHit = Pick<components['schemas']['ContactSearchHit'], 'id' | 'address_book' | 'emails' | 'name_highlight' | 'photo_url'> & {
  organization?: string;
};

function normalizeForMatch(value: string): string {
  return value.normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLowerCase();
}

// filterMatchingAttendeeHits narrows carried-over Contact hits against the
// current input while a newer Contacts search is in flight, so autoHighlight
// and Enter never pick a stale non-matching Contact from an earlier keystroke.
export function filterMatchingAttendeeHits<T extends ContactHit>(text: string, hits: T[]): T[] {
  const words = normalizeForMatch(text).trim().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return [];
  const matched: T[] = [];
  for (const hit of hits) {
    const base = normalizeForMatch(`${hit.name_highlight.text} ${hit.organization ?? ''}`);
    if (words.every((word) => base.includes(word))) {
      matched.push(hit);
      continue;
    }
    const matchingEmails = hit.emails.filter((email) => {
      const haystack = `${base} ${normalizeForMatch(email)}`;
      return words.every((word) => haystack.includes(word));
    });
    if (matchingEmails.length > 0) {
      matched.push({ ...hit, emails: matchingEmails });
    }
  }
  return matched;
}

export type AttendeeOption = {
  key: string;
  email: string;
  name?: string;
  addressBook?: string;
  contactID?: string;
  photoURL?: string;
};

// The server decides which addresses are valid. This only spots typed text
// that looks like one address so it can be offered as is.
const addressPattern = /^[^\s@,;<>"]+@[^\s@,;<>"]+$/;

export function splitAddresses(text: string) {
  return text.split(/[,;\n]/).map((part) => part.trim()).filter(Boolean);
}

export type ReadOnlyGuestList =
  | { kind: 'none' }
  | { kind: 'statuses'; items: AttendeeStatusEntry[] }
  | { kind: 'addresses'; items: string[] };

/** Matches the server: the domain is case-insensitive, the mailbox may not be. */
export function attendeeKey(email: string) {
  const at = email.lastIndexOf('@') + 1;
  return email.slice(0, at) + email.slice(at).toLowerCase();
}

/**
 * Computes the read-only guest list for Event details:
 * - Solo Events hide self completely (never falling back to raw attendees).
 * - Sent Invitations hide self and show only external guests.
 * - Received Invitations keep all attendees including self so the User's RSVP
 *   status badge remains visible.
 * - Older servers without `has_guests` / `attendee_statuses` fall back cleanly.
 */
export function resolveReadOnlyGuestList(
  event?: EventGuestSummary,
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
    return { kind: 'addresses', items: [...fallbackAttendees] };
  }
  return { kind: 'none' };
}

/**
 * Re-combines editable guest addresses with preserved hidden self ATTENDEE
 * lines for PATCH payloads so stored self RSVPs/parameters are never dropped,
 * preserving the original ATTENDEE order when `originalOrder` is supplied.
 */
export function mergeAttendeesForPatch(
  guests: readonly string[],
  hiddenSelf: readonly string[],
  originalOrder?: readonly string[] | null,
): string[] {
  if (hiddenSelf.length === 0) return addAttendees([], [...guests]);
  const hiddenByKey = new Map<string, string>();
  for (const email of hiddenSelf) {
    const key = selfAttendeeKey(email);
    if (key && !hiddenByKey.has(key)) hiddenByKey.set(key, email);
  }
  const wantedGuests = new Set(guests.map(attendeeKey));
  const merged: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (email: string) => {
    const key = attendeeKey(email);
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(email);
  };
  for (const email of originalOrder ?? []) {
    const selfMatch = hiddenByKey.get(selfAttendeeKey(email));
    if (selfMatch) {
      pushUnique(selfMatch);
    } else if (wantedGuests.has(attendeeKey(email))) {
      pushUnique(email);
    }
  }
  for (const email of hiddenSelf) {
    pushUnique(email);
  }
  for (const email of guests) {
    if (hiddenByKey.has(selfAttendeeKey(email))) continue;
    pushUnique(email);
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

export function addAttendees(chosen: string[], emails: string[], excludedSelf: readonly string[] = []) {
  const next = [...chosen];
  const seen = new Set(chosen.map(attendeeKey));
  const excludedKeys = new Set(excludedSelf.map(selfAttendeeKey).filter(Boolean));
  for (const email of emails) {
    if (excludedKeys.has(selfAttendeeKey(email))) continue;
    const key = attendeeKey(email);
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(email);
  }
  return next;
}

export function attendeeOptions(
  text: string,
  chosen: string[],
  hits: ContactHit[],
  excludedSelf: readonly string[] = [],
): AttendeeOption[] {
  const typed = text.trim();
  if (!typed) return [];
  const seen = new Set(chosen.map(attendeeKey));
  const excludedKeys = new Set(excludedSelf.map(selfAttendeeKey).filter(Boolean));
  const options: AttendeeOption[] = [];
  if (
    addressPattern.test(typed)
    && !seen.has(attendeeKey(typed))
    && !excludedKeys.has(selfAttendeeKey(typed))
  ) {
    seen.add(attendeeKey(typed));
    options.push({ key: 'typed:' + typed, email: typed });
  }
  for (const hit of hits) {
    for (const email of hit.emails) {
      if (excludedKeys.has(selfAttendeeKey(email))) continue;
      const key = attendeeKey(email);
      if (seen.has(key)) continue;
      seen.add(key);
      options.push({
        key: hit.id + ':' + email,
        email,
        name: hit.name_highlight.text,
        addressBook: hit.address_book,
        contactID: hit.id,
        photoURL: hit.photo_url,
      });
    }
  }
  return options;
}
