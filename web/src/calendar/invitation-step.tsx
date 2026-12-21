import { useId } from 'react';
import { useMailAccounts } from '../mail/accounts-query';
import { cannotSendReason, identityLabel, useMailIdentities, useOwnName, type MailIdentity } from '../mail/identities';
import { attendeeKey, selfAttendeeKey } from './attendees';
import './invitations.css';

// Who an event change emails, by message: new attendees get an invitation,
// attendees who stay get an update when something they would care about
// changed, and removed attendees get a cancellation. Deleting the event
// cancels it for everyone. The server works out the same groups when it
// sends; this list is what the User is asked about.
export interface InvitationPlan {
  invite: string[];
  update: string[];
  cancel: string[];
}

export function invitationPlan(before: string[], after: string[], { changed, deleting }: { changed: boolean; deleting: boolean }): InvitationPlan {
  if (deleting) return { invite: [], update: [], cancel: before };
  const had = new Set(before.map(attendeeKey));
  const has = new Set(after.map(attendeeKey));
  return {
    invite: after.filter((email) => !had.has(attendeeKey(email))),
    update: changed ? after.filter((email) => had.has(attendeeKey(email))) : [],
    cancel: before.filter((email) => !has.has(attendeeKey(email))),
  };
}

export function planIsEmpty(plan: InvitationPlan) {
  return plan.invite.length + plan.update.length + plan.cancel.length === 0;
}

// The identities a Calendar invitation can be sent from: those of accounts
// that send mail and are not paused. An event that already names its
// organizer goes out from that address only, since attendees turn away
// updates from any other. senders is undefined until they load, and failed
// says they couldn't.
export function useInvitationSenders(userID: string, organizer?: string): { senders?: MailIdentity[]; ownEmails?: string[]; failed: boolean } {
  const accounts = useMailAccounts(userID);
  const identities = useMailIdentities(userID);
  const ownEmails = identities.data?.map(({ email }) => email);
  if (!accounts.data || !identities.data) return { ownEmails, failed: accounts.isError || identities.isError };
  const sending = new Set(accounts.data.filter((account) => cannotSendReason(account) === '').map(({ id }) => id));
  const senders = identities.data.filter(({ account_id }) => sending.has(account_id));
  return {
    senders: organizer ? senders.filter(({ email }) => selfAttendeeKey(email) === selfAttendeeKey(organizer)) : senders,
    ownEmails,
    failed: false,
  };
}

// The default From for an invitation: the first account's primary address.
export function defaultSender(senders: MailIdentity[]) {
  return senders.find(({ is_primary }) => is_primary) ?? senders[0];
}

// Everyone a plan emails: the server sends to these and nobody else.
export function planRecipients(plan: InvitationPlan) {
  return [...plan.invite, ...plan.update, ...plan.cancel];
}

function Recipients({ label, emails }: { label: string; emails: string[] }) {
  if (emails.length === 0) return null;
  return <><dt>{label}</dt><dd>{emails.join(', ')}</dd></>;
}

// The question asked before an event with attendees is saved or deleted:
// email them, and from which address. "Don't send" still saves the event.
export function InvitationStep({ plan, senders, failed, senderID, onSender }: {
  plan: InvitationPlan;
  senders?: MailIdentity[];
  failed: boolean;
  senderID: string;
  onSender: (id: string) => void;
}) {
  const id = useId();
  const ownName = useOwnName();
  return (
    <div className="calendar-invitation-step">
      <p>Outpost can email the attendees so the event shows up in their own calendars.</p>
      <dl className="calendar-invitation-recipients">
        <Recipients label="Invitation" emails={plan.invite} />
        <Recipients label="Update" emails={plan.update} />
        <Recipients label="Cancellation" emails={plan.cancel} />
      </dl>
      {!senders ? <p role="status">{failed ? "Couldn't load your sending addresses. Save without emailing, or go back and try again."
        : 'Loading your sending addresses…'}</p>
        : senders.length === 0 ? <p role="status">None of your Mail Accounts can send from the address that invited these attendees.</p>
          : <>
            <label htmlFor={id}>Send from</label>
            {senders.length === 1 && senders[0]
              ? <output id={id}>{identityLabel(senders[0], ownName)}</output>
              : <select id={id} value={senderID} onChange={(change) => onSender(change.currentTarget.value)}>
                {senders.map((sender) => <option key={sender.id} value={sender.id}>{identityLabel(sender, ownName)}</option>)}
              </select>}
          </>}
    </div>
  );
}

// Shown in the editor when the event has attendees but no Mail Account can
// send: the event saves as usual and nobody is emailed.
export function NoSenderNotice() {
  return <small className="calendar-invitation-notice" role="note">
    No Mail Account can send mail, so attendees won't be emailed. Add one in Settings → Mail.
  </small>;
}
