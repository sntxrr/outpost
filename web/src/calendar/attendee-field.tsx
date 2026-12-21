import { Combobox } from '@base-ui/react/combobox';
import { skipToken, useQuery } from '@tanstack/react-query';
import { X } from 'lucide-react';
import { useId, useState } from 'react';
import { ContactAvatar, contactAvatarLook } from '../components/ui/contact-avatar';
import { searchContactsRequest } from '../contacts/search';
import { addAttendees, attendeeKey, attendeeOptions, filterMatchingAttendeeHits, splitAddresses } from './attendees';

const suggestionLimit = 8;

type ContactSearchItems = NonNullable<Awaited<ReturnType<typeof searchContactsRequest>>['items']>;
const emptyHits: ContactSearchItems = [];
type LastHits = {
  userID: string;
  items: ContactSearchItems;
};

/**
 * Attendee chips with Contacts suggestions. Typed text that is not yet a chip
 * stays in `text`, so saving the event still includes it.
 */
export function AttendeeField({ userID, attendees, excludedSelf = [], text, setAttendees, setText }: {
  userID: string;
  attendees: string[];
  excludedSelf?: readonly string[];
  text: string;
  setAttendees: (update: (current: string[]) => string[]) => void;
  setText: (text: string) => void;
}) {
  const id = useId();
  const q = text.trim();
  const [dismissed, setDismissed] = useState(false);
  const [last, setLast] = useState<LastHits | null>(null);
  const results = useQuery({
    queryKey: ['contacts', userID, 'search', 'attendees', q],
    queryFn: q !== ''
      ? ({ signal }) => searchContactsRequest({ q, has_email: true, limit: suggestionLimit }, signal)
      : skipToken,
    staleTime: 30_000,
  });

  let hits: ContactSearchItems = [];
  if (q === '' || results.isError) {
    if (last !== null) setLast(null);
  } else if (results.data !== undefined) {
    const freshItems = results.data.items ?? emptyHits;
    if (last === null || last.userID !== userID || last.items !== freshItems) {
      setLast({ userID, items: freshItems });
    }
    hits = freshItems;
  } else if (last !== null && last.userID !== userID) {
    setLast(null);
  } else if (last !== null) {
    // Keep matching Contacts from the previous keystroke visible while the
    // newer query loads, dropping non-matches so autoHighlight never picks a
    // stale Contact on Enter.
    hits = filterMatchingAttendeeHits(text, last.items);
  }

  const options = attendeeOptions(text, attendees, hits, excludedSelf);
  const byEmail = new Map(options.map((option) => [option.email, option]));
  const open = !dismissed && options.length > 0;
  const visibleOptions = open ? options : [];

  function changeText(value: string) {
    setDismissed(false);
    const parts = value.split(/[,;\n]/);
    // A pasted or typed separator finishes every address before it.
    const rest = parts.pop() ?? '';
    if (parts.length) setAttendees((current) => addAttendees(current, splitAddresses(parts.join(',')), excludedSelf));
    setText(parts.length ? rest.trimStart() : value);
  }

  return (
    <div className="calendar-attendees">
      <label htmlFor={id + '-input'}>Add attendee</label>
      <Combobox.Root items={visibleOptions.map((option) => option.email)} filter={null} inline multiple autoHighlight
        open={open} onOpenChange={(next) => { if (!next) setDismissed(true); }}
        value={attendees} isItemEqualToValue={(item: string, value: string) => attendeeKey(item) === attendeeKey(value)}
        onValueChange={(next: string[]) => {
          setAttendees(() => addAttendees([], next, excludedSelf));
          setText('');
        }}
        inputValue={text} onInputValueChange={(value, details) => {
          if (details.reason !== 'input-clear') changeText(value);
        }}>
        {attendees.length > 0 && <ul className="calendar-attendee-list" aria-label="Attendees">
          {attendees.map((email) => (
            <li key={attendeeKey(email)}>
              <bdi>{email}</bdi>
              <button type="button" aria-label={'Remove ' + email}
                onClick={() => setAttendees((current) => current.filter((value) => value !== email))}>
                <X size={14} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>}
        <Combobox.Input id={id + '-input'} spellCheck={false} autoComplete="off" aria-describedby={id + '-hint'}
          onFocus={() => setDismissed(false)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) {
              if (event.key === 'Enter') event.preventBaseUIHandler();
              return;
            }
            // Do not submit the event form while the user is still typing a
            // partial attendee query that has no matching suggestion yet.
            if (event.key === 'Enter' && !open && q !== '') {
              event.preventDefault();
              return;
            }
            // Keep Escape inside the field while suggestions are showing.
            if (event.key === 'Escape' && open) {
              event.preventDefault();
              event.stopPropagation();
              setDismissed(true);
            }
          }} />
        <small id={id + '-hint'}>Search Contacts by name or address, or type an email address. Separate several with commas.</small>
        <Combobox.List className="calendar-attendee-suggestions">
          {(email: string) => {
            const option = byEmail.get(email);
            return (
              <Combobox.Item key={email} value={email} className="calendar-attendee-suggestion">
                {option?.name ? (
                  <span className="calendar-attendee-suggestion-row">
                    <ContactAvatar
                      src={option.photoURL}
                      size={28}
                      {...contactAvatarLook(option.contactID ?? email, option.name)}
                    />
                    <span className="calendar-attendee-suggestion-text">
                      <bdi>{option.name}</bdi>
                      <small><bdi>{email}</bdi>{option.addressBook && <> · <bdi>{option.addressBook}</bdi></>}</small>
                    </span>
                  </span>
                ) : <bdi>Add {email}</bdi>}
              </Combobox.Item>
            );
          }}
        </Combobox.List>
        {q !== '' && results.isError && <p role="alert">Could not search Contacts.</p>}
      </Combobox.Root>
    </div>
  );
}
