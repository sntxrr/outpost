import { useQueryClient } from '@tanstack/react-query';
import { ChevronRight } from 'lucide-react';
import { ActionError, useAction } from '../account/controls';
import { formatMediumDate, useDateTimePreferences } from '../lib/date-time';
import {
  deleteMailUnsubscribe,
  invalidateUnsubscribeQueries,
  syncUnsubscribeIntoCachedMessages,
  useMailUnsubscribes,
  type MailUnsubscribe,
} from '../mail/unsubscribe-api';
import { useHashTargetedDisclosure } from './hash-disclosure';

const UNSUBSCRIBED_LISTS_HASH = 'unsubscribed-lists';

function accountDisplayName(item: MailUnsubscribe): string {
  const name = item.account_name?.trim() ?? '';
  const email = item.account_email?.trim() ?? '';
  if (name && email && name !== email) return `${name} (${email})`;
  return name || email || 'Mail Account';
}

/**
 * Closed-by-default count disclosure listing per-Mail Account unsubscribed lists
 * under User Settings -> Mail -> Senders & lists. Auto-opens when targeted by
 * #unsubscribed-lists or Ctrl+K Settings search.
 */
export function MailUnsubscribedLists({ userID }: { userID: string }) {
  const unsubscribes = useMailUnsubscribes(userID);
  const items = unsubscribes.data ?? [];
  const [open, setOpen] = useHashTargetedDisclosure(UNSUBSCRIBED_LISTS_HASH);

  return (
    <details
      id={UNSUBSCRIBED_LISTS_HASH}
      className="mail-settings-disclosure"
      data-testid="mail-unsubscribed-lists"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="mail-settings-disclosure-summary">
        <ChevronRight size={15} className="mail-settings-disclosure-chevron" aria-hidden="true" />
        <span className="mail-settings-disclosure-title">Unsubscribed lists</span>
        <span className="mail-settings-disclosure-count" data-testid="mail-unsubscribed-lists-count">
          {unsubscribes.isSuccess ? items.length : '…'}
        </span>
      </summary>
      <div className="mail-settings-disclosure-body">
        <p className="muted settings-help">
          Lists you unsubscribed from in Outpost. If a list emails you again later, Outpost shows a notice on that
          message. Remove a list here if you resubscribed.
        </p>
        {unsubscribes.isPending && <p role="status">Loading unsubscribed lists…</p>}
        {unsubscribes.isError && <p role="alert" className="inline-error">Could not load unsubscribed lists.</p>}
        {unsubscribes.isSuccess && items.length === 0 && <p className="muted">No unsubscribed lists yet.</p>}
        {items.length > 0 && (
          <ul className="account-list" aria-label="Unsubscribed lists">
            {items.map((item) => (
              <UnsubscribedListRow key={item.id} userID={userID} item={item} />
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}

function UnsubscribedListRow({ userID, item }: { userID: string; item: MailUnsubscribe }) {
  const client = useQueryClient();
  const dateTimePrefs = useDateTimePreferences(userID);
  const action = useAction();

  const dateText =
    item.status === 'pending'
      ? 'Unsubscribing…'
      : `Unsubscribed ${formatMediumDate(item.unsubscribed_at || item.updated_at, dateTimePrefs)}`;

  return (
    <li className="account-list-item" data-testid="mail-unsubscribed-list">
      <div className="account-row">
        <div className="mail-unsubscribed-row-text">
          <strong>{item.display_label}</strong>
          <span className="muted mail-unsubscribed-meta">
            <span>{accountDisplayName(item)}</span>
            <span aria-hidden="true">·</span>
            <span>{dateText}</span>
          </span>
        </div>
        <div className="account-actions">
          <button
            type="button"
            className="secondary-button"
            disabled={action.pending}
            aria-label={`Remove ${item.display_label} from unsubscribed lists`}
            onClick={() =>
              void action.run(async () => {
                await deleteMailUnsubscribe(item.id);
                syncUnsubscribeIntoCachedMessages(client, userID, item.account_id, item.list_key, null);
                invalidateUnsubscribeQueries(client, userID);
              })
            }
          >
            Remove
          </button>
        </div>
      </div>
      <ActionError error={action.error} />
    </li>
  );
}
