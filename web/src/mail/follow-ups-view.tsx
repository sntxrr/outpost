import { AlarmClock, Check, Clock, Reply, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useDateTimePreferences } from '../lib/date-time';
import { PillarBar } from '../shell/pillar-frame';
import type { MailAccount } from './api';
import { fromAddress } from './compose/drafts';
import { openReply } from './compose/reply';
import { openCompose } from './compose/store';
import { FollowUpRescheduleMenu } from './follow-up-control';
import {
  useCancelMailFollowUp,
  useCompleteMailFollowUp,
  useMailFollowUps,
  useRescheduleMailFollowUp,
  type MailFollowUp,
} from './follow-ups-api';
import { formatFollowUpTime } from './follow-ups-times';
import { formatAddressDisplay } from './format';
import './follow-ups-view.css';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.';
}

function formatRecipients(item: MailFollowUp): string {
  const names = (item.to ?? []).map((person) => formatAddressDisplay(person)).filter(Boolean);
  return names.length > 0 ? `To ${names.join(', ')}` : 'No recipients';
}

function FollowUpRow({
  userID,
  item,
  account,
  showAccount,
  canSend,
  zone,
  selected,
  onOpen,
}: {
  userID: string;
  item: MailFollowUp;
  account?: MailAccount;
  showAccount: boolean;
  canSend: boolean;
  zone: string;
  selected: boolean;
  onOpen: (item: MailFollowUp) => void;
}) {
  const dateTimePrefs = useDateTimePreferences(userID);
  const reschedule = useRescheduleMailFollowUp(userID);
  const complete = useCompleteMailFollowUp(userID);
  const cancel = useCancelMailFollowUp(userID);
  const [replyOpening, setReplyOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isDue = item.status === 'due';
  const busy = reschedule.isPending || complete.isPending || cancel.isPending || replyOpening;
  const canOpen = Boolean(item.thread_id || item.sent_message_id);

  const runAction = async (action: () => Promise<unknown>) => {
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const handleReply = () => {
    if (!canSend || busy) return;
    setError(null);
    setReplyOpening(true);
    const openPromise = item.sent_message_id
      ? openReply(
          { id: item.sent_message_id },
          'reply',
          item.thread_id || item.sent_message_id,
          () => false,
          dateTimePrefs.timezone,
        )
      : openCompose(
          {
            accountID: item.account_id,
            to: (item.to ?? []).map(fromAddress),
            subject: item.subject && !/^re:/i.test(item.subject) ? `Re: ${item.subject}` : (item.subject || ''),
          },
          'docked',
        );
    void openPromise
      .catch((err) => {
        setError(errorText(err));
      })
      .finally(() => {
        setReplyOpening(false);
      });
  };

  const timeLabel = formatFollowUpTime(new Date(item.remind_at), zone, dateTimePrefs);

  return (
    <li
      className="follow-up-row"
      data-testid="mail-follow-up-row"
      data-follow-up-id={item.id}
      data-status={item.status}
      data-selected={selected ? 'true' : undefined}
    >
      <div className="follow-up-row-main">
        <button
          type="button"
          className="follow-up-row-open"
          disabled={!canOpen}
          onClick={() => onOpen(item)}
        >
          <div className="follow-up-row-top">
            {showAccount && account && (
              <span
                className="mail-account-dot"
                style={{ background: account.color }}
                title={account.name}
                aria-hidden="true"
              />
            )}
            <span className="follow-up-row-to">{formatRecipients(item)}</span>
            <span className="follow-up-row-when" data-status={item.status}>
              {isDue ? (
                <AlarmClock size={12} aria-hidden="true" />
              ) : (
                <Clock size={12} aria-hidden="true" />
              )}
              <time dateTime={item.remind_at}>
                {isDue ? `Due ${timeLabel}` : `Waiting · ${timeLabel}`}
              </time>
            </span>
          </div>
          <span className="follow-up-row-subject">{item.subject || '(no subject)'}</span>
          {item.snippet && <span className="follow-up-row-snippet">{item.snippet}</span>}
        </button>
        {error && (
          <span className="follow-up-row-error" role="alert">
            {error}
          </span>
        )}
      </div>
      <div className="follow-up-row-actions">
        {isDue && (
          <button
            type="button"
            className="primary-button follow-up-reply-btn"
            data-testid="mail-follow-up-reply"
            disabled={!canSend || busy}
            title={!canSend ? 'This Mail Account cannot send mail' : undefined}
            onClick={handleReply}
          >
            <Reply size={14} aria-hidden="true" />
            <span>Reply</span>
          </button>
        )}
        <FollowUpRescheduleMenu
          userID={userID}
          zone={zone}
          currentRemindAt={item.remind_at}
          disabled={busy}
          onSelectTime={(remindAt) =>
            void runAction(() => reschedule.mutateAsync({ followUpID: item.id, remindAt }))
          }
        />
        <button
          type="button"
          className="secondary-button"
          data-testid="mail-follow-up-done"
          disabled={busy}
          onClick={() => void runAction(() => complete.mutateAsync(item.id))}
        >
          <Check size={14} aria-hidden="true" />
          <span>Done</span>
        </button>
        {!isDue && (
          <button
            type="button"
            className="secondary-button follow-up-cancel-btn"
            data-testid="mail-follow-up-row-cancel"
            disabled={busy}
            onClick={() => void runAction(() => cancel.mutateAsync(item.id))}
          >
            <X size={14} aria-hidden="true" />
            <span>Cancel</span>
          </button>
        )}
      </div>
    </li>
  );
}

function FollowUpGroupSection({
  userID,
  kind,
  items,
  accountsByID,
  showMultipleAccounts,
  zone,
  selectedTargetID,
  onOpenItem,
}: {
  userID: string;
  kind: 'due' | 'waiting';
  items: readonly MailFollowUp[];
  accountsByID: ReadonlyMap<string, MailAccount>;
  showMultipleAccounts: boolean;
  zone: string;
  selectedTargetID: string | null;
  onOpenItem: (item: MailFollowUp) => void;
}) {
  if (items.length === 0) return null;
  const headingID = `follow-ups-${kind}-heading`;
  const title = kind === 'due' ? 'Due' : 'Waiting';
  return (
    <section
      className="follow-ups-group"
      aria-labelledby={headingID}
      data-testid={`mail-follow-ups-${kind}`}
    >
      <div className="follow-ups-group-header">
        <h3
          id={headingID}
          className="follow-ups-group-title"
          data-status={kind === 'due' ? 'due' : undefined}
        >
          {title}
        </h3>
        <span className="follow-ups-group-count" data-testid={`mail-follow-ups-${kind}-count`}>
          {items.length}
        </span>
      </div>
      <ul className="follow-ups-list">
        {items.map((item) => {
          const account = accountsByID.get(item.account_id);
          const isSelected =
            selectedTargetID !== null &&
            (selectedTargetID === item.thread_id || selectedTargetID === item.sent_message_id);
          return (
            <FollowUpRow
              key={item.id}
              userID={userID}
              item={item}
              account={account}
              showAccount={showMultipleAccounts}
              canSend={Boolean(account?.has_smtp)}
              zone={zone}
              selected={isSelected}
              onOpen={onOpenItem}
            />
          );
        })}
      </ul>
    </section>
  );
}

/**
 * Dedicated Follow-ups view grouping active Follow-up Reminders into Due
 * (one-click Reply, Reschedule, Done) and Waiting (Reschedule, Done, Cancel).
 */
export function FollowUpsView({
  userID,
  accounts,
  zone,
  selectedTargetID,
  onOpenItem,
  mailboxes,
  lead,
}: {
  userID: string;
  accounts: MailAccount[];
  zone: string;
  selectedTargetID: string | null;
  onOpenItem: (item: MailFollowUp) => void;
  /** On a phone, the way back to the mailboxes, at the start of the header. */
  mailboxes?: ReactNode;
  /** Pillar bar lead shown when the sidebar is closed on desktop. */
  lead?: ReactNode;
}) {
  const query = useMailFollowUps(userID);
  const due = query.data?.due ?? [];
  const waiting = query.data?.waiting ?? [];
  const totalCount = due.length + waiting.length;
  const accountsByID = new Map(accounts.map((a) => [a.id, a]));
  const showMultipleAccounts = accounts.length > 1;

  return (
    <section
      className="mail-list-pane follow-ups-pane"
      aria-label="Follow-ups"
      data-testid="mail-follow-ups-view"
    >
      <PillarBar className="mail-list-header">
        {lead}
        {mailboxes}
        <div className="mail-list-title">
          <h2>Follow-ups</h2>
          <span className="mail-list-count" data-testid="mail-follow-ups-total-count">
            {totalCount > 0 ? totalCount : ''}
          </span>
        </div>
      </PillarBar>
      <div className="follow-ups-scroll">
        {query.isPending ? (
          <div className="mail-list-empty" role="status">
            <p>Loading follow-up reminders…</p>
          </div>
        ) : query.isError && !query.data ? (
          <div className="mail-list-empty" role="alert">
            <p>Could not load follow-up reminders.</p>
          </div>
        ) : totalCount === 0 ? (
          <div className="mail-list-empty" data-testid="mail-follow-ups-empty">
            <AlarmClock size={20} aria-hidden="true" />
            <p>No follow-up reminders.</p>
            <p className="follow-ups-empty-hint">
              Set a reminder on any sent message to check back if nobody replies.
            </p>
          </div>
        ) : (
          <>
            <FollowUpGroupSection
              userID={userID}
              kind="due"
              items={due}
              accountsByID={accountsByID}
              showMultipleAccounts={showMultipleAccounts}
              zone={zone}
              selectedTargetID={selectedTargetID}
              onOpenItem={onOpenItem}
            />
            <FollowUpGroupSection
              userID={userID}
              kind="waiting"
              items={waiting}
              accountsByID={accountsByID}
              showMultipleAccounts={showMultipleAccounts}
              zone={zone}
              selectedTargetID={selectedTargetID}
              onOpenItem={onOpenItem}
            />
          </>
        )}
      </div>
    </section>
  );
}
