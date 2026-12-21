import { expect, it } from 'vitest';
import { addAttendees, attendeeOptions, filterMatchingAttendeeHits, splitAddresses } from './attendees';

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
