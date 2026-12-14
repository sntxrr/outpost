import { AlertTriangle, CircleAlert, Clock, FileEdit, Loader2, Paperclip, Send, ShieldAlert, Trash2 } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { PillarBar } from '../../shell/pillar-frame';
import {
  approveOutbox,
  describeOutboxError,
  discardOutboxEntry,
  formatOutboxAddress,
  formatOutboxAddressList,
  formatOutboxBodyPreview,
  formatOutboxBytes,
  formatOutboxSource,
  getFirstTimeRecipients,
  isPendingApproval,
  outboxKey,
  retrySend,
  sendNow,
  undoAndReopen,
  useOutbox,
  type OutboxEntry,
} from './outbox';
import './outbox.css';

// A failed entry's error says when the server may have taken it anyway
// ("check Sent"), so the line never claims the message did not go out.
function stateLine(entry: OutboxEntry): { icon: ReactNode; text: string } {
  if (entry.status === 'failed' && entry.smtp_accepted_at) {
    // The mail server took it, so it went out. The text is fixed here, so
    // entries that failed before this wording existed read the same.
    return {
      icon: <CircleAlert size={14} aria-hidden="true" />,
      text: 'Sent, but not saved to Sent. Use Retry to finish saving it, or Discard to remove this entry.',
    };
  }
  if (entry.status === 'failed') {
    return { icon: <CircleAlert size={14} aria-hidden="true" />, text: `Couldn't send. ${entry.last_error ?? ''}`.trim() };
  }
  if (entry.status === 'sending') {
    return { icon: <Loader2 size={14} className="outbox-spin" aria-hidden="true" />, text: 'Sending…' };
  }
  if (entry.last_error) {
    return {
      icon: <Clock size={14} aria-hidden="true" />,
      text: `Trying again soon. ${entry.last_error}`,
    };
  }
  return { icon: <Clock size={14} aria-hidden="true" />, text: 'Waiting to send.' };
}

type PendingAction = 'approve' | 'edit' | 'discard' | null;

function PendingApprovalRow({ userID, entry }: { userID: string; entry: OutboxEntry }) {
  const queryClient = useQueryClient();
  const [pendingAction, setPendingAction] = useState<PendingAction>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = pendingAction !== null;

  const source = formatOutboxSource(entry);
  const firstTime = getFirstTimeRecipients(entry);
  const fromText = formatOutboxAddress(entry.from);
  const replyToText = formatOutboxAddressList(entry.reply_to);
  const toText = formatOutboxAddressList(entry.to)
    || ((!entry.cc?.length && !entry.bcc?.length) ? (entry.recipients ?? []).join(', ') : '');
  const ccText = formatOutboxAddressList(entry.cc);
  const bccText = formatOutboxAddressList(entry.bcc);
  const bodyPreview = formatOutboxBodyPreview(entry);
  const attachments = entry.attachments ?? [];

  const run = async (which: Exclude<PendingAction, null>, action: () => Promise<unknown>, invalidateDrafts = false) => {
    setPendingAction(which);
    setError(null);
    try {
      await action();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: outboxKey(userID) }),
        ...(invalidateDrafts ? [queryClient.invalidateQueries({ queryKey: ['mail', userID, 'drafts-view'] })] : []),
      ]);
    } catch (err) {
      const info = describeOutboxError(err);
      setError(info.message);
      if (info.stale) {
        void queryClient.invalidateQueries({ queryKey: outboxKey(userID) });
      }
    } finally {
      setPendingAction(null);
    }
  };

  return (
    <li className="outbox-row outbox-row-approval" data-status={entry.status} data-testid="mail-outbox-row">
      <div className="outbox-approval-card">
        <div className="outbox-approval-header">
          <span className="outbox-approval-badge" data-testid="mail-outbox-approval-badge">
            <ShieldAlert size={13} strokeWidth={1.75} aria-hidden="true" />
            <span>Waiting for approval</span>
          </span>
          {source && (
            <span
              className="outbox-source"
              data-testid="mail-outbox-source"
              data-revoked={source.revoked ? '' : undefined}
            >
              {source.text}
              {source.revoked && <span className="outbox-source-revoked"> (revoked)</span>}
            </span>
          )}
        </div>

        <h3 className="outbox-approval-subject">{entry.subject || '(no subject)'}</h3>

        {firstTime.hasWarning && (
          <div className="outbox-warning-banner" role="note" data-testid="mail-outbox-first-time-warning">
            <AlertTriangle size={15} strokeWidth={1.75} aria-hidden="true" />
            <div className="outbox-warning-text">
              <strong>
                {firstTime.addresses.length > 1
                  ? `First-time recipients (${firstTime.addresses.length})`
                  : 'First-time recipient'}
              </strong>
              <span>
                {firstTime.addresses.length > 0
                  ? `You haven’t emailed ${firstTime.addresses.join(', ')} before. Double-check before approving.`
                  : 'One or more recipients haven’t been emailed before. Double-check before approving.'}
              </span>
            </div>
          </div>
        )}

        <dl className="outbox-envelope" data-testid="mail-outbox-envelope">
          {fromText && (
            <div className="outbox-envelope-row">
              <dt>From</dt>
              <dd>{fromText}</dd>
            </div>
          )}
          {replyToText && (
            <div className="outbox-envelope-row">
              <dt>Reply-To</dt>
              <dd>{replyToText}</dd>
            </div>
          )}
          {toText && (
            <div className="outbox-envelope-row">
              <dt>To</dt>
              <dd>{toText}</dd>
            </div>
          )}
          {ccText && (
            <div className="outbox-envelope-row">
              <dt>Cc</dt>
              <dd>{ccText}</dd>
            </div>
          )}
          {bccText && (
            <div className="outbox-envelope-row">
              <dt>Bcc</dt>
              <dd>{bccText}</dd>
            </div>
          )}
        </dl>

        <div className="outbox-body" data-testid="mail-outbox-body">
          {bodyPreview.text ? (
            <pre className="outbox-body-text">{bodyPreview.text}</pre>
          ) : bodyPreview.htmlOnlyFallback ? (
            <p className="outbox-body-empty">
              Plain-text preview unavailable. Choose Edit as draft to inspect the full message before sending.
            </p>
          ) : (
            <p className="outbox-body-empty">(Empty message)</p>
          )}
        </div>

        {attachments.length > 0 && (
          <div className="outbox-attachments" data-testid="mail-outbox-attachments">
            <div className="outbox-attachments-heading">
              <Paperclip size={13} strokeWidth={1.75} aria-hidden="true" />
              <span>
                {attachments.length === 1 ? '1 attachment' : `${attachments.length} attachments`}
              </span>
            </div>
            <ul className="outbox-attachment-list">
              {attachments.map((att, index) => (
                <li key={`${att.filename}-${att.content_type}-${index}`} className="outbox-attachment-chip">
                  <span className="outbox-attachment-name">{att.filename || 'Unnamed attachment'}</span>
                  <span className="outbox-attachment-meta">
                    {formatOutboxBytes(att.size_bytes)}
                    {att.content_type ? ` · ${att.content_type}` : ''}
                    {att.inline ? ' · inline' : ''}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {error && (
          <div className="outbox-row-error" role="alert" data-testid="mail-outbox-state">
            <CircleAlert size={14} aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        <div className="outbox-row-actions outbox-approval-actions">
          <button
            type="button"
            className="primary-button outbox-action-btn"
            disabled={busy || !entry.etag}
            data-testid="mail-outbox-approve"
            onClick={() => void run('approve', () => approveOutbox(entry.id, entry.etag))}
          >
            <Send size={14} aria-hidden="true" />
            <span>{pendingAction === 'approve' ? 'Approving…' : 'Approve & Send'}</span>
          </button>
          {!entry.calendar && !entry.smtp_accepted_at && (
            <button
              type="button"
              className="secondary-button outbox-action-btn"
              disabled={busy}
              data-testid="mail-outbox-edit-draft"
              onClick={() => void run('edit', () => undoAndReopen(entry.id), true)}
            >
              <FileEdit size={14} aria-hidden="true" />
              <span>{pendingAction === 'edit' ? 'Opening draft…' : 'Edit as draft'}</span>
            </button>
          )}
          <button
            type="button"
            className="secondary-button outbox-action-btn outbox-discard-btn"
            disabled={busy}
            data-testid="mail-outbox-discard"
            onClick={() => void run('discard', () => discardOutboxEntry(entry.id))}
          >
            <Trash2 size={14} aria-hidden="true" />
            <span>{pendingAction === 'discard' ? 'Discarding…' : 'Discard'}</span>
          </button>
        </div>
      </div>
    </li>
  );
}

function OutboxRow({ userID, entry }: { userID: string; entry: OutboxEntry }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { icon, text } = stateLine(entry);

  const run = async (action: () => Promise<unknown>, invalidateDrafts = false) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: outboxKey(userID) }),
        ...(invalidateDrafts ? [queryClient.invalidateQueries({ queryKey: ['mail', userID, 'drafts-view'] })] : []),
      ]);
    } catch (err) {
      const info = describeOutboxError(err);
      setError(info.message);
      if (info.stale) {
        void queryClient.invalidateQueries({ queryKey: outboxKey(userID) });
      }
    } finally {
      setBusy(false);
    }
  };

  const editAsDraft = () => void run(() => undoAndReopen(entry.id), true);

  const canChange = entry.status === 'queued' || entry.status === 'failed';
  const recipients = (entry.recipients ?? []).join(', ');
  return (
    <li className="outbox-row" data-status={entry.status} data-testid="mail-outbox-row">
      <div className="outbox-row-main">
        <span className="outbox-row-subject">{entry.subject || '(no subject)'}</span>
        <span className="outbox-row-to">To {recipients}</span>
        <span className="outbox-row-state" data-testid="mail-outbox-state">
          {icon}
          <span>{error ?? text}</span>
        </span>
      </div>
      {canChange && (
        <div className="outbox-row-actions">
          {entry.status === 'failed' ? (
            <button type="button" className="secondary-button" disabled={busy} onClick={() => void run(() => retrySend(entry.id))}>
              Retry
            </button>
          ) : (
            <button type="button" className="secondary-button" disabled={busy} onClick={() => void run(() => sendNow(entry.id))}>
              Send now
            </button>
          )}
          {/* Not for an email the mail server already took: it was sent. */}
          {!entry.calendar && !entry.smtp_accepted_at && (
            <button type="button" className="secondary-button" disabled={busy} onClick={editAsDraft}>
              Edit as draft
            </button>
          )}
          <button type="button" className="secondary-button" disabled={busy} onClick={() => void run(() => discardOutboxEntry(entry.id))}>
            Discard
          </button>
        </div>
      )}
    </li>
  );
}

// The Outbox fills the work surface with the messages still waiting to
// leave. Assistant-staged pending_approval messages show full previews and
// require explicit Approve & Send, Edit as draft, or Discard; failed ones
// stay here until the User retries, edits or discards them.
export function OutboxView({ userID, mailboxes, lead }: { userID: string; mailboxes?: ReactNode; lead?: ReactNode }) {
  const entries = useOutbox(userID).data ?? [];
  return (
    <section className="mail-list-pane outbox-pane" aria-label="Outbox" data-testid="mail-outbox">
      <PillarBar className="mail-list-header">
        {lead}
        {mailboxes}
        <div className="mail-list-title">
          <h2>Outbox</h2>
          <span className="mail-list-count">{entries.length}</span>
        </div>
      </PillarBar>
      <div className="outbox-scroll">
        {entries.length === 0 ? (
          <div className="mail-list-empty">
            <Send size={20} aria-hidden="true" />
            <p>Nothing is waiting to send.</p>
          </div>
        ) : (
          <ul className="outbox-list">
            {entries.map((entry) =>
              isPendingApproval(entry) ? (
                <PendingApprovalRow key={entry.id} userID={userID} entry={entry} />
              ) : (
                <OutboxRow key={entry.id} userID={userID} entry={entry} />
              ),
            )}
          </ul>
        )}
      </div>
    </section>
  );
}
