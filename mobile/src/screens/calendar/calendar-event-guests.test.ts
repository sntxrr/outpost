import type { CalendarSyncConnection } from './calendar-projection';
import type { CalendarSendingIdentity } from './calendar-queries';
import {
  attendeeKey,
  canDeleteEventImmediately,
  collectOwnCalendarEmails,
  eventHasExternalGuests,
  extractEmailGuestsRecipients,
  extractExternalAttendeeEmails,
  filterExternalAttendees,
  isReceivedInvitation,
  isSoloCalendarEvent,
  mergeAttendeesForPatch,
  resolveReadOnlyGuestList,
  selfAttendeeKey,
  selfEmailSet,
  splitEditableAttendees,
} from './calendar-event-guests';

describe('calendar-event-guests (Event <-> Invitation lifecycle)', () => {
  describe('eventHasExternalGuests', () => {
    it('prefers server-computed has_guests when present', () => {
      expect(
        eventHasExternalGuests({
          has_guests: false,
          attendees: ['me@gmail.com'],
          attendee_statuses: [{ email: 'me@gmail.com', is_self: true, status: 'accepted' }],
        }),
      ).toBe(false);

      expect(
        eventHasExternalGuests({
          has_guests: true,
          attendees: ['me@gmail.com', 'bob@example.org'],
          attendee_statuses: [
            { email: 'me@gmail.com', is_self: true, status: 'accepted' },
            { email: 'bob@example.org', is_self: false, status: 'needs_action' },
          ],
        }),
      ).toBe(true);
    });

    it('falls back to is_self flags when has_guests is omitted', () => {
      expect(
        eventHasExternalGuests({
          attendees: ['me@gmail.com'],
          attendee_statuses: [{ email: 'me@gmail.com', is_self: true, status: 'accepted' }],
        }),
      ).toBe(false);

      expect(
        eventHasExternalGuests({
          attendees: ['me@gmail.com', 'bob@example.org'],
          attendee_statuses: [
            { email: 'me@gmail.com', is_self: true, status: 'accepted' },
            { email: 'bob@example.org', is_self: false, status: 'accepted' },
          ],
        }),
      ).toBe(true);
    });

    it('falls back to raw attendees on older servers without has_guests or is_self', () => {
      expect(
        eventHasExternalGuests({
          attendees: ['bob@example.org'],
          attendee_statuses: [{ email: 'bob@example.org', status: 'needs_action' }],
        }),
      ).toBe(true);

      expect(eventHasExternalGuests({ attendees: ['bob@example.org'] })).toBe(true);
      expect(eventHasExternalGuests({ attendees: [] })).toBe(false);
      expect(eventHasExternalGuests({})).toBe(false);
    });
  });

  describe('isReceivedInvitation & isSoloCalendarEvent', () => {
    it('treats a synced Google/CalDAV solo event (has_guests=false, participation="accepted", organizer=self) as a solo Event, not a Received Invitation', () => {
      const syncedSoloEvent = {
        has_guests: false,
        participation: 'accepted' as const,
        organizer: 'Alice.Sync@Gmail.COM',
        attendees: ['alice.sync@gmail.com'],
        attendee_statuses: [
          { email: 'alice.sync@gmail.com', is_self: true, status: 'accepted' as const },
        ],
      };

      expect(isReceivedInvitation(syncedSoloEvent)).toBe(false);
      expect(isSoloCalendarEvent(syncedSoloEvent)).toBe(true);
      expect(canDeleteEventImmediately({ ...syncedSoloEvent, recurring: false })).toBe(true);
    });

    it('matches organizer against extraSelfEmails case-insensitively even when attendee_statuses is absent', () => {
      const syncedSoloNoStatuses = {
        has_guests: false,
        participation: 'accepted' as const,
        organizer: 'MAYA@OUTPOST.TEST',
        attendees: [],
      };

      expect(isReceivedInvitation(syncedSoloNoStatuses, ['maya@outpost.test'])).toBe(false);
      expect(isSoloCalendarEvent(syncedSoloNoStatuses, ['maya@outpost.test'])).toBe(true);
    });

    it('keeps a 1-on-1 Received Invitation (has_guests=false, participation set, external organizer) as a Received Invitation', () => {
      const oneOnOneInvite = {
        has_guests: false,
        participation: 'accepted' as const,
        organizer: 'boss@external.org',
        attendees: ['me@gmail.com'],
        attendee_statuses: [
          { email: 'me@gmail.com', is_self: true, status: 'accepted' as const },
        ],
      };

      expect(eventHasExternalGuests(oneOnOneInvite)).toBe(false);
      expect(isReceivedInvitation(oneOnOneInvite, ['me@gmail.com'])).toBe(true);
      expect(isSoloCalendarEvent(oneOnOneInvite, ['me@gmail.com'])).toBe(false);
      expect(canDeleteEventImmediately({ ...oneOnOneInvite, recurring: false }, ['me@gmail.com'])).toBe(
        false,
      );
    });

    it('falls back to Boolean(participation) when organizer is omitted', () => {
      const noOrganizerInvite = {
        has_guests: false,
        participation: 'needs_action' as const,
      };
      expect(isReceivedInvitation(noOrganizerInvite)).toBe(true);
      expect(isSoloCalendarEvent(noOrganizerInvite)).toBe(false);
    });

    it('treats a Sent Invitation (has_guests=true, organizer=self) as neither received nor solo', () => {
      const sentInvite = {
        has_guests: true,
        participation: 'accepted' as const,
        organizer: 'me@gmail.com',
        attendees: ['me@gmail.com', 'bob@example.org'],
        attendee_statuses: [
          { email: 'me@gmail.com', is_self: true, status: 'accepted' as const },
          { email: 'bob@example.org', is_self: false, status: 'needs_action' as const },
        ],
      };

      expect(isReceivedInvitation(sentInvite)).toBe(false);
      expect(isSoloCalendarEvent(sentInvite)).toBe(false);
      expect(canDeleteEventImmediately({ ...sentInvite, recurring: false })).toBe(false);
    });
  });

  describe('splitEditableAttendees & mergeAttendeesForPatch', () => {
    it('splits hidden self ATTENDEE lines out of editable guests and preserves wire order on PATCH', () => {
      const statuses = [
        { email: 'Alice.Sync@Gmail.COM', is_self: true, status: 'accepted' as const },
        { email: 'bob@example.org', is_self: false, status: 'needs_action' as const },
      ];
      const originalWire = ['bob@example.org', 'Alice.Sync@Gmail.COM'];

      const split = splitEditableAttendees(originalWire, statuses);
      expect(split).toEqual({
        guests: ['bob@example.org'],
        hiddenSelf: ['Alice.Sync@Gmail.COM'],
      });

      // Promoting solo -> sent invitation preserves self in original position
      expect(
        mergeAttendeesForPatch(['carol@example.org'], ['Alice.Sync@Gmail.COM'], ['Alice.Sync@Gmail.COM']),
      ).toEqual(['Alice.Sync@Gmail.COM', 'carol@example.org']);

      // Editing sent invitation preserves original order
      expect(
        mergeAttendeesForPatch(['bob@example.org', 'carol@example.org'], split.hiddenSelf, originalWire),
      ).toEqual(['bob@example.org', 'Alice.Sync@Gmail.COM', 'carol@example.org']);

      // Reverting sent invitation -> solo event still preserves hidden self ATTENDEE line
      expect(mergeAttendeesForPatch([], split.hiddenSelf, originalWire)).toEqual([
        'Alice.Sync@Gmail.COM',
      ]);
    });
  });

  describe('resolveReadOnlyGuestList & filterExternalAttendees', () => {
    it('hides self on solo Events and Sent Invitations, keeps self on Received Invitations', () => {
      const solo = {
        has_guests: false,
        participation: 'accepted' as const,
        organizer: 'me@gmail.com',
        attendees: ['me@gmail.com'],
        attendee_statuses: [{ email: 'me@gmail.com', is_self: true, status: 'accepted' as const }],
      };
      expect(resolveReadOnlyGuestList(solo, solo.attendees)).toEqual({ kind: 'none' });

      const sent = {
        has_guests: true,
        participation: 'accepted' as const,
        organizer: 'me@gmail.com',
        attendees: ['me@gmail.com', 'bob@example.org'],
        attendee_statuses: [
          { email: 'me@gmail.com', is_self: true, status: 'accepted' as const },
          { email: 'bob@example.org', is_self: false, status: 'tentative' as const },
        ],
      };
      expect(resolveReadOnlyGuestList(sent, sent.attendees)).toEqual({
        kind: 'statuses',
        items: [{ email: 'bob@example.org', is_self: false, status: 'tentative' }],
      });

      const received = {
        has_guests: false,
        participation: 'accepted' as const,
        organizer: 'boss@external.org',
        attendees: ['me@gmail.com'],
        attendee_statuses: [{ email: 'me@gmail.com', is_self: true, status: 'accepted' as const }],
      };
      expect(resolveReadOnlyGuestList(received, received.attendees)).toEqual({
        kind: 'statuses',
        items: [{ email: 'me@gmail.com', is_self: true, status: 'accepted' }],
      });
    });

    it('extracts and filters only external attendee emails (never self)', () => {
      const doc = {
        has_guests: true,
        attendees: ['Me@Gmail.com', 'bob@example.org'],
        attendee_statuses: [
          { email: 'Me@Gmail.com', is_self: true, status: 'accepted' as const },
          { email: 'bob@example.org', is_self: false, status: 'needs_action' as const },
        ],
      };
      expect(extractExternalAttendeeEmails(doc)).toEqual(['bob@example.org']);
      expect(filterExternalAttendees(['ME@gmail.com', 'bob@example.org'], ['me@gmail.com'])).toEqual([
        'bob@example.org',
      ]);
      expect(selfAttendeeKey('  Alice@Example.COM ')).toBe('alice@example.com');
      expect(attendeeKey('Alice@Example.COM')).toBe('Alice@example.com');
      expect(Array.from(selfEmailSet(doc.attendee_statuses, ['extra@work.test']))).toEqual([
        'me@gmail.com',
        'extra@work.test',
      ]);
    });

    it('collects own calendar emails from sending identities and synced connections', () => {
      const identities: CalendarSendingIdentity[] = [
        { id: 'id_1', accountId: 'acc_1', email: 'Maya@Outpost.Test', isPrimary: true },
      ];
      const connections: Pick<CalendarSyncConnection, 'account_label'>[] = [
        { account_label: 'maya.sync@gmail.com' },
        { account_label: 'Work CalDAV Server' },
      ];
      expect(collectOwnCalendarEmails(identities, connections)).toEqual([
        'Maya@Outpost.Test',
        'maya.sync@gmail.com',
      ]);
    });

    it('includes external organizer in Email guests recipients for 1-on-1 Received Invitations and excludes self', () => {
      const oneOnOneInvite = {
        has_guests: false,
        participation: 'accepted' as const,
        organizer: 'boss@external.org',
        attendees: ['me@gmail.com'],
        attendee_statuses: [
          { email: 'me@gmail.com', name: 'Me', is_self: true, status: 'accepted' as const },
        ],
      };
      expect(extractEmailGuestsRecipients(oneOnOneInvite, ['me@gmail.com'])).toEqual([
        { email: 'boss@external.org' },
      ]);

      // Solo synced event has zero Email guests recipients
      const soloSynced = {
        has_guests: false,
        participation: 'accepted' as const,
        organizer: 'me@gmail.com',
        attendees: ['me@gmail.com'],
        attendee_statuses: [
          { email: 'me@gmail.com', name: 'Me', is_self: true, status: 'accepted' as const },
        ],
      };
      expect(extractEmailGuestsRecipients(soloSynced, ['me@gmail.com'])).toEqual([]);
    });
  });
});
