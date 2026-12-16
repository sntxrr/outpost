import { ChevronDown } from 'lucide-react';
import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { Popover } from '../components/ui/popover';
import { useDateTimePreferences } from '../lib/date-time';
import { useMailAccounts } from './accounts-query';
import type { MailAccount, MailAddress } from './api';
import { formatAddressDisplay, formatFullDate, formatShortDate } from './format';
import { useMailIdentities } from './identities';
import { MailPerson, MailPersonScope } from './people/mail-person';
import './message-header.css';

// What the header needs from a message, open on its own or in a conversation.
export interface HeaderMessage {
  account_id: string;
  from?: MailAddress;
  from_list?: MailAddress[] | null;
  to?: MailAddress[] | null;
  cc?: MailAddress[] | null;
  bcc?: MailAddress[] | null;
  reply_to?: MailAddress[] | null;
  sent_at?: string;
  received_at: string;
}

function senders(message: HeaderMessage): MailAddress[] {
  if (message.from_list?.length) return message.from_list;
  return message.from ? [message.from] : [];
}

function sameAddress(a?: string | null, b?: string | null) {
  return !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
}

// The User's own addresses: every account's, and every address it sends as.
function useOwnAddresses(userID: string) {
  const accounts = useMailAccounts(userID).data;
  const identities = useMailIdentities(userID).data;
  return useMemo(() => {
    const own = new Set<string>();
    for (const account of accounts ?? []) if (account.email) own.add(account.email.trim().toLowerCase());
    for (const identity of identities ?? []) if (identity.email) own.add(identity.email.trim().toLowerCase());
    return own;
  }, [accounts, identities]);
}

/**
 * An address that, when cut short, loses the end of its local part and keeps
 * the @domain, which says more about who wrote.
 */
export function SenderAddress({ address }: { address: string }) {
  const at = address.lastIndexOf('@');
  if (at <= 0) return <span className="mail-sender-address" title={address}>{address}</span>;
  return (
    <span className="mail-sender-address" title={address}>
      <span className="mail-sender-local">{address.slice(0, at)}</span>
      <span className="mail-sender-domain">{address.slice(at)}</span>
    </span>
  );
}

/**
 * The first header line: who sent it, by name, with the address always beside
 * it so a borrowed name can't pass for someone the User knows. The name opens
 * the person menu (write, copy, add to Contacts).
 */
export function MessageSender({ userID, message }: { userID: string; message: HeaderMessage }) {
  const dateTimePrefs = useDateTimePreferences(userID);
  const from = senders(message);
  const when = message.sent_at || message.received_at;
  return (
    <div className="mail-header-sender">
      <span className="mail-header-from">
        {from.length === 0 && <strong>Unknown sender</strong>}
        {from.map((person, index) => (
          <Fragment key={`${person.address}-${index}`}>
            {index > 0 && ', '}
            <SenderName userID={userID} person={person} />
          </Fragment>
        ))}
      </span>
      <time className="mail-header-time" dateTime={when} title={formatFullDate(when, dateTimePrefs)}>
        {formatShortDate(when, dateTimePrefs)}
      </time>
    </div>
  );
}

function SenderName({ userID, person }: { userID: string; person: MailAddress }) {
  const name = person.name?.trim() ?? '';
  const address = person.address?.trim() ?? '';
  const showAddress = address !== '' && !sameAddress(name, address);
  return (
    <>
      <strong className="mail-header-name">
        <MailPerson userID={userID} person={person}>{formatAddressDisplay(person)}</MailPerson>
      </strong>
      {showAddress && name && <SenderAddress address={address} />}
    </>
  );
}

/**
 * The second header line: "to me", or who it went to, by name. It opens the
 * details: every address, Cc, Bcc, Reply-To, the full date and, when the
 * User has more than one account in view, the account that received it.
 */
export function MessageRecipients({
  userID, message, account, trailing,
}: {
  userID: string;
  message: HeaderMessage;
  /** The receiving account, named when Mail shows more than one. */
  account?: MailAccount | null;
  /** Optional inline control beside the recipient metadata (e.g. Unsubscribe). */
  trailing?: ReactNode;
}) {
  const own = useOwnAddresses(userID);
  const dateTimePrefs = useDateTimePreferences(userID);
  const label = (person: MailAddress) =>
    own.has(person.address?.trim().toLowerCase() ?? '') ? 'me' : formatAddressDisplay(person);
  const names = (people?: MailAddress[] | null) => (people ?? []).map(label).join(', ');
  const parts = [
    names(message.to) && `to ${names(message.to)}`,
    names(message.cc) && `cc ${names(message.cc)}`,
    names(message.bcc) && `bcc ${names(message.bcc)}`,
  ].filter(Boolean);
  const summary = parts.join(' · ') || 'No recipients listed';
  const when = message.sent_at || message.received_at;
  const from = senders(message);
  const replyTo = (message.reply_to ?? []).filter((person) => !from.some((sender) => sameAddress(sender.address, person.address)));
  const [open, setOpen] = useState(false);

  return (
    <MailPersonScope userID={userID} onAdd={() => setOpen(false)}>
    <div className="mail-header-recipients">
      <Popover
        label="Message details"
        open={open}
        onOpenChange={setOpen}
        testID="mail-message-details"
        className="mail-details-popover"
        trigger={(
          <button type="button" className="mail-recipients-trigger" title="Show details">
            <span className="mail-recipients-text">{summary}</span>
            <ChevronDown size={13} aria-hidden="true" />
          </button>
        )}
      >
        <dl className="mail-details">
          <DetailRow userID={userID} label="From" people={from} />
          <DetailRow userID={userID} label="Reply to" people={replyTo} />
          <DetailRow userID={userID} label="To" people={message.to} />
          <DetailRow userID={userID} label="Cc" people={message.cc} />
          <DetailRow userID={userID} label="Bcc" people={message.bcc} />
          <dt>Date</dt>
          <dd><time dateTime={when}>{formatFullDate(when, dateTimePrefs)}</time></dd>
          {account && (
            <>
              <dt>Account</dt>
              <dd>{account.name}{account.email && account.email !== account.name ? ` (${account.email})` : ''}</dd>
            </>
          )}
        </dl>
      </Popover>
      {account && (
        <span className="mail-account-pill">
          <span className="mail-account-dot" style={{ background: account.color }} aria-hidden="true" />
          <span>{account.name}</span>
        </span>
      )}
      {trailing}
    </div>
    </MailPersonScope>
  );
}

function DetailRow({ userID, label, people }: { userID: string; label: string; people?: MailAddress[] | null }) {
  if (!people?.length) return null;
  return (
    <>
      <dt>{label}</dt>
      <dd>
        <ul className="mail-details-people">
          {people.map((person, index) => (
            <li key={`${person.address}-${index}`}><MailPerson userID={userID} person={person} /></li>
          ))}
        </ul>
      </dd>
    </>
  );
}
