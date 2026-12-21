import { describe, expect, it } from 'vitest';
import {
  addAttendees,
  attendeeOptions,
  eventHasExternalGuests,
  filterExternalAttendees,
  filterMatchingAttendeeHits,
  isReceivedInvitation,
  isSoloCalendarEvent,
  mergeAttendeesForPatch,
  resolveReadOnlyGuestList,
  splitAddresses,
  splitEditableAttendees,
} from './attendees';

const hit = (id: string, name: string, emails: string[], organization = '', photo_url?: string) => ({
  id, address_book_id: 'book', address_book: 'Personal', organization, emails,
  name_highlight: { text: name, spans: [] },
  ...(photo_url ? { photo_url } : {}),
});

it('splits pasted address lists on commas, semicolons and line breaks', () => {
  expect(splitAddresses(' ada@example.test,\nlin@example.test ; ;grace@example.test ')).toEqual([
    'ada@example.test', 'lin@example.test', 'grace@example.test',
  ]);
});

it('adds new addresses once, treating the domain as case-insensitive', () => {
  expect(addAttendees(['ada@example.test'], ['ada@EXAMPLE.test', 'Ada@example.test', 'lin@example.test', 'lin@example.test']))
    .toEqual(['ada@example.test', 'Ada@example.test', 'lin@example.test']);
});

it('offers the typed address first, then each unchosen Contact address', () => {
  const options = attendeeOptions('ada@home.test', ['lin@work.test'], [
    hit('c1', 'Ada Lovelace', ['ada@work.test', 'ada@HOME.test']),
    hit('c2', 'Lin Park', ['lin@work.test']),
  ]);
  expect(options.map(({ key, email, name }) => ({ key, email, name }))).toEqual([
    { key: 'typed:ada@home.test', email: 'ada@home.test', name: undefined },
    { key: 'c1:ada@work.test', email: 'ada@work.test', name: 'Ada Lovelace' },
  ]);
});

it('offers only Contact addresses when the text is not an address', () => {
  const options = attendeeOptions('ada', [], [hit('c1', 'Ada Lovelace', ['ada@work.test'])]);
  expect(options.map(({ email }) => email)).toEqual(['ada@work.test']);
  expect(attendeeOptions('  ', [], [hit('c1', 'Ada', ['ada@work.test'])])).toEqual([]);
});

it('does not offer a typed address already chosen', () => {
  expect(attendeeOptions('ada@WORK.test', ['ada@work.test'], [])).toEqual([]);
});

it('filters carried-over Contact hits against the current text without stale non-matches', () => {
  const hits = [
    hit('c1', 'Daniel Contact', ['daniel@corp.example', 'dan.home@other.example']),
    hit('c2', 'Élodie Laurent', ['elodie@accent.example'], 'Aster Labs'),
  ];
  // Empty input drops all carried-over hits.
  expect(filterMatchingAttendeeHits('  ', hits)).toEqual([]);
  // Non-matching extra characters drop stale Contacts.
  expect(filterMatchingAttendeeHits('danz', hits)).toEqual([]);
  // Diacritic-insensitive name and organization matching work.
  expect(filterMatchingAttendeeHits('elodie aster', hits).map((item) => item.id)).toEqual(['c2']);
  // Email-specific typing narrows a multi-email Contact to only matching addresses.
  expect(filterMatchingAttendeeHits('dan.home', hits)).toEqual([
    hit('c1', 'Daniel Contact', ['dan.home@other.example']),
  ]);
});

it('carries contactID and photoURL onto Contact attendee options when photo_url is present', () => {
  const options = attendeeOptions('ada', [], [
    hit('c1', 'Ada Lovelace', ['ada@work.test'], '', '/api/v1/contacts/c1/photo?v=1'),
    hit('c2', 'Alan Turing', ['alan@work.test']),
  ]);
  expect(options).toEqual([
    {
      key: 'c1:ada@work.test',
      email: 'ada@work.test',
      name: 'Ada Lovelace',
      addressBook: 'Personal',
      contactID: 'c1',
      photoURL: '/api/v1/contacts/c1/photo?v=1',
    },
    {
      key: 'c2:alan@work.test',
      email: 'alan@work.test',
      name: 'Alan Turing',
      addressBook: 'Personal',
      contactID: 'c2',
      photoURL: undefined,
    },
  ]);
});

describe('Event vs Invitation classification and hidden self ATTENDEE handling', () => {
  it('classifies solo Events, Sent Invitations, Received Invitations (including 1-on-1), and older-server payloads', () => {
    // Solo synced event where provider lists the organizer as an accepted attendee
    // (server populates participation="accepted" alongside organizer=self, is_self=true, has_guests=false).
    const soloSynced = {
      has_guests: false,
      participation: 'accepted' as const,
      organizer: 'alice.sync@gmail.com',
      attendees: ['Alice.Sync@Gmail.COM'],
      attendee_statuses: [{ email: 'Alice.Sync@Gmail.COM', is_self: true, status: 'accepted' as const }],
    };
    expect(eventHasExternalGuests(soloSynced)).toBe(false);
    expect(isReceivedInvitation(soloSynced)).toBe(false);
    expect(isSoloCalendarEvent(soloSynced)).toBe(true);

    // Synced solo event whose organizer matches a Workspace Sending Identity alias passed via extraSelfEmails.
    const soloSyncedAlias = {
      has_guests: false,
      participation: 'accepted' as const,
      organizer: 'alice@example.test',
      attendees: ['alice.sync@gmail.com'],
      attendee_statuses: [{ email: 'alice.sync@gmail.com', is_self: true, status: 'accepted' as const }],
    };
    expect(isReceivedInvitation(soloSyncedAlias, ['Alice@Example.Test'])).toBe(false);
    expect(isSoloCalendarEvent(soloSyncedAlias, ['Alice@Example.Test'])).toBe(true);

    // 1-on-1 received invitation where organizer is not listed as an attendee:
    // has_guests is false while participation is non-empty and organizer is external -> NOT a solo Event.
    const oneOnOneReceived = {
      has_guests: false,
      participation: 'accepted' as const,
      organizer: 'ada@example.org',
      attendees: ['alice@example.test'],
      attendee_statuses: [{ email: 'alice@example.test', is_self: true, status: 'accepted' as const }],
    };
    expect(eventHasExternalGuests(oneOnOneReceived)).toBe(false);
    expect(isReceivedInvitation(oneOnOneReceived)).toBe(true);
    expect(isSoloCalendarEvent(oneOnOneReceived)).toBe(false);

    // Missing organizer falls back to Boolean(participation).
    expect(isReceivedInvitation({ has_guests: false, participation: 'needs_action' })).toBe(true);
    expect(isSoloCalendarEvent({ has_guests: false, participation: 'needs_action' })).toBe(false);

    // Synced Sent Invitation: organizer is self, provider still sets participation="accepted", has_guests=true.
    const sentInvite = {
      has_guests: true,
      participation: 'accepted' as const,
      organizer: 'alice@example.test',
      attendees: ['alice@example.test', 'bob@example.org'],
      attendee_statuses: [
        { email: 'alice@example.test', is_self: true, status: 'accepted' as const },
        { email: 'bob@example.org', is_self: false, status: 'needs_action' as const },
      ],
    };
    expect(eventHasExternalGuests(sentInvite)).toBe(true);
    expect(isReceivedInvitation(sentInvite)).toBe(false);
    expect(isSoloCalendarEvent(sentInvite)).toBe(false);

    // Older server fallback (has_guests undefined, no is_self): falls back to raw attendees.
    expect(eventHasExternalGuests({ attendees: [] })).toBe(false);
    expect(isSoloCalendarEvent({ attendees: [] })).toBe(true);
    expect(eventHasExternalGuests({ attendees: ['bob@example.org'] })).toBe(true);
    expect(isSoloCalendarEvent({ attendees: ['bob@example.org'] })).toBe(false);
    expect(isSoloCalendarEvent({ attendees: [], participation: 'tentative' })).toBe(false);

    // Partial older server with is_self on attendee_statuses but has_guests omitted.
    expect(eventHasExternalGuests({
      attendees: ['alice@example.test'],
      attendee_statuses: [{ email: 'alice@example.test', is_self: true, status: 'accepted' }],
    })).toBe(false);
    expect(eventHasExternalGuests({
      attendees: ['alice@example.test', 'bob@example.org'],
      attendee_statuses: [
        { email: 'alice@example.test', is_self: true, status: 'accepted' },
        { email: 'bob@example.org', is_self: false, status: 'needs_action' },
      ],
    })).toBe(true);
  });

  it('hides self in read-only guest lists on solo Events and Sent Invitations, while preserving self on Received Invitations', () => {
    // Solo synced event (even with participation="accepted" from provider) hides self and does NOT fall through.
    expect(resolveReadOnlyGuestList({
      has_guests: false,
      participation: 'accepted',
      organizer: 'alice.sync@gmail.com',
      attendees: ['Alice.Sync@Gmail.COM'],
      attendee_statuses: [{ email: 'Alice.Sync@Gmail.COM', is_self: true, status: 'accepted' }],
    }, ['Alice.Sync@Gmail.COM'])).toEqual({ kind: 'none' });

    // Loading solo event (selection has has_guests=false, statuses not loaded yet) never flashes fallback attendees.
    expect(resolveReadOnlyGuestList({
      has_guests: false,
    }, ['Alice.Sync@Gmail.COM'])).toEqual({ kind: 'none' });

    // Synced Sent Invitation (organizer=self, participation="accepted") hides self and shows only external guests.
    expect(resolveReadOnlyGuestList({
      has_guests: true,
      participation: 'accepted',
      organizer: 'alice.sync@gmail.com',
      attendees: ['Alice.Sync@Gmail.COM', 'bob@example.org'],
      attendee_statuses: [
        { email: 'Alice.Sync@Gmail.COM', is_self: true, status: 'accepted' },
        { email: 'bob@example.org', is_self: false, status: 'tentative' },
      ],
    }, ['Alice.Sync@Gmail.COM', 'bob@example.org'])).toEqual({
      kind: 'statuses',
      items: [{ email: 'bob@example.org', is_self: false, status: 'tentative' }],
    });

    // Received Invitation (group, external organizer) keeps self so the User's RSVP status stays visible.
    expect(resolveReadOnlyGuestList({
      has_guests: true,
      participation: 'accepted',
      organizer: 'ada@example.org',
      attendee_statuses: [
        { email: 'ada@example.org', is_self: false, status: 'accepted' },
        { email: 'alice@example.test', is_self: true, status: 'accepted' },
      ],
    })).toEqual({
      kind: 'statuses',
      items: [
        { email: 'ada@example.org', is_self: false, status: 'accepted' },
        { email: 'alice@example.test', is_self: true, status: 'accepted' },
      ],
    });

    // 1-on-1 Received Invitation (has_guests=false, participation non-empty, external organizer) keeps self.
    expect(resolveReadOnlyGuestList({
      has_guests: false,
      participation: 'declined',
      organizer: 'ada@example.org',
      attendee_statuses: [{ email: 'alice@example.test', is_self: true, status: 'declined' }],
    })).toEqual({
      kind: 'statuses',
      items: [{ email: 'alice@example.test', is_self: true, status: 'declined' }],
    });

    // Older server fallback without attendee_statuses or has_guests still shows raw attendees.
    expect(resolveReadOnlyGuestList({}, ['bob@example.org'])).toEqual({
      kind: 'addresses',
      items: ['bob@example.org'],
    });
  });

  it('splits hidden self attendees for editing and preserves exact self ATTENDEE lines on PATCH promote and revert', () => {
    const statuses = [
      { email: 'Alice.Sync@Gmail.COM', is_self: true, status: 'accepted' as const },
      { email: 'bob@example.org', is_self: false, status: 'needs_action' as const },
    ];

    // Solo event: editable guests empty, hiddenSelf preserved.
    const soloSplit = splitEditableAttendees(['Alice.Sync@Gmail.COM'], [statuses[0]!]);
    expect(soloSplit).toEqual({ guests: [], hiddenSelf: ['Alice.Sync@Gmail.COM'] });

    // Promote Event -> Sent Invitation: adds Bob while preserving hidden self verbatim.
    expect(mergeAttendeesForPatch(['bob@example.org'], soloSplit.hiddenSelf)).toEqual([
      'Alice.Sync@Gmail.COM',
      'bob@example.org',
    ]);

    // Sent Invitation: editable guests has Bob only, hiddenSelf has Alice.
    const inviteSplit = splitEditableAttendees(['Alice.Sync@Gmail.COM', 'bob@example.org'], statuses);
    expect(inviteSplit).toEqual({ guests: ['bob@example.org'], hiddenSelf: ['Alice.Sync@Gmail.COM'] });

    // Revert Sent Invitation -> Event: removing Bob keeps hidden self so stored RSVP is never dropped.
    expect(mergeAttendeesForPatch([], inviteSplit.hiddenSelf)).toEqual(['Alice.Sync@Gmail.COM']);

    // Typing a different-cased copy of hidden self does not create duplicate ATTENDEE entries.
    expect(mergeAttendeesForPatch(['alice.sync@gmail.com', 'cy@example.org'], ['Alice.Sync@Gmail.COM'])).toEqual([
      'Alice.Sync@Gmail.COM',
      'cy@example.org',
    ]);

    // Preserves original self-line position when originalOrder is supplied.
    expect(mergeAttendeesForPatch(
      ['bob@example.org', 'cy@example.org'],
      ['Alice.Sync@Gmail.COM'],
      ['bob@example.org', 'Alice.Sync@Gmail.COM'],
    )).toEqual([
      'bob@example.org',
      'Alice.Sync@Gmail.COM',
      'cy@example.org',
    ]);

    // Older server without is_self keeps all attendees editable.
    expect(splitEditableAttendees(['bob@example.org'], [{ email: 'bob@example.org', status: 'needs_action' }])).toEqual({
      guests: ['bob@example.org'],
      hiddenSelf: [],
    });
  });

  it('excludes hidden self addresses case-insensitively from attendeeOptions and filterExternalAttendees', () => {
    const options = attendeeOptions('alice.sync@gmail.com', [], [
      hit('c1', 'Alice Sync', ['Alice.Sync@Gmail.COM', 'alice.work@example.org']),
    ], ['Alice.Sync@Gmail.COM']);
    expect(options.map((option) => option.email)).toEqual(['alice.work@example.org']);

    expect(filterExternalAttendees(
      ['Alice.Sync@Gmail.COM', 'bob@example.org', 'ALICE@example.test'],
      ['alice.sync@gmail.com', 'alice@example.test'],
    )).toEqual(['bob@example.org']);
  });
});
