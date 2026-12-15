import { BookUser, Copy, Crown, PenSquare } from 'lucide-react';
import { createContext, Fragment, useContext, useMemo, useState, type ReactNode } from 'react';
import { LazyBoundary, lazyComponent } from '../../components/ui/lazy-boundary';
import { Menu, MenuItem, MenuTrigger } from '../../components/ui/menu';
import { openCompose } from '../compose/store';
import { formatRecipient } from '../compose/recipient-suggestions';
import { buildVIPEmailSet, isAddressVIP, useMailVIPs, useToggleMailVIP } from '../vips-api';
import './people.css';

const LazyAddContactSheet = lazyComponent(() =>
  import('../../contacts/add-contact-sheet').then((m) => ({ default: m.AddContactSheet })),
);

export type MailPersonAddress = { name?: string | null; address?: string | null };

type Person = { name: string; address: string };
const AddContact = createContext<((person: Person) => void) | null>(null);

// MailPersonScope opens the New contact form for the MailPerson buttons inside
// it, from outside them. A panel that lists people (the message details) wraps
// itself in one, so the form outlives the panel: onAdd closes the panel first,
// and nothing floats above the form's backdrop.
export function MailPersonScope({ userID, onAdd, children }: {
  userID: string;
  onAdd?: () => void;
  children: ReactNode;
}) {
  const [adding, setAdding] = useState<Person>();
  const add = (person: Person) => {
    onAdd?.();
    setAdding(person);
  };
  return (
    <AddContact.Provider value={add}>
      {children}
      {adding && (
        <LazyBoundary label="Add to Contacts" resetKey={adding} onError={() => setAdding(undefined)}>
          <LazyAddContactSheet userID={userID} name={adding.name} address={adding.address} close={() => setAdding(undefined)} />
        </LazyBoundary>
      )}
    </AddContact.Provider>
  );
}

// MailPerson shows one sender or recipient as a button. Its menu writes to
// them, copies the address, or saves them as a Contact.
export function MailPerson({ userID, person, children }: {
  userID: string;
  person: MailPersonAddress;
  children?: ReactNode;
}) {
  const scoped = useContext(AddContact);
  const [adding, setAdding] = useState(false);
  const address = person.address?.trim() ?? '';
  const name = person.name?.trim() ?? '';
  const vipsQuery = useMailVIPs(userID, address !== '');
  const toggleVIP = useToggleMailVIP(userID);
  const vipEmailSet = useMemo(() => buildVIPEmailSet(vipsQuery.data), [vipsQuery.data]);
  const isVIP = isAddressVIP(vipEmailSet, address);
  if (!address) return <>{children ?? name}</>;
  // The recipient lines read as before, Name <address>; the sender line
  // passes its own label.
  const label = children ?? (name ? `${name} <${address}>` : address);
  return (
    <>
      <Menu side="bottom" trigger={(
        <MenuTrigger className="mail-person" data-address={address}>
          {label}
        </MenuTrigger>
      )}>
        <MenuItem className="menu-item" onClick={() => openCompose({ to: [formatRecipient({ name, address })] })}>
          <PenSquare size={15} aria-hidden="true" />Write email
        </MenuItem>
        <MenuItem className="menu-item" onClick={() => void navigator.clipboard.writeText(address)}>
          <Copy size={15} aria-hidden="true" />Copy address
        </MenuItem>
        <MenuItem className="menu-item" onClick={() => scoped ? scoped({ name, address }) : setAdding(true)}>
          <BookUser size={15} aria-hidden="true" />Add to Contacts…
        </MenuItem>
        <MenuItem
          className="menu-item"
          disabled={toggleVIP.isPending}
          onClick={() => toggleVIP.mutate({ addresses: [address], remove: isVIP })}
        >
          <Crown size={15} aria-hidden="true" />
          {isVIP ? 'Remove from VIP' : 'Mark as VIP'}
        </MenuItem>
      </Menu>
      {adding && (
        <LazyBoundary label="Add to Contacts" resetKey={`${adding}:${address}`} onError={() => setAdding(false)}>
          <LazyAddContactSheet userID={userID} name={name} address={address} close={() => setAdding(false)} />
        </LazyBoundary>
      )}
    </>
  );
}

// MailPeople lists recipients as MailPerson buttons, after a label such as "To".
export function MailPeople({ userID, label, people }: {
  userID: string;
  label: string;
  people?: MailPersonAddress[] | null;
}) {
  if (!people?.length) return null;
  return (
    <span className="mail-people">
      {label}{' '}
      {people.map((person, index) => (
        <Fragment key={`${person.address ?? ''}-${index}`}>
          {index > 0 && ', '}
          <MailPerson userID={userID} person={person} />
        </Fragment>
      ))}
    </span>
  );
}
