import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { ActionError, useAction } from '../account/controls';
import { apiClient } from '../api/client';
import { checkResponse, requireData } from '../api/result';
import type { MailAccount } from '../mail/api';
import { useSettingsNativeSheet } from './native-sheet';
import './mail-remove.css';

/**
 * The Remove account button on a Mail Account in Settings → Mail. It opens a
 * confirmation that lists what is deleted from Outpost and says the mailbox
 * at the provider is left alone.
 */
export function MailRemoveAccount({ userID, account, onRemoved }: {
  userID: string;
  account: MailAccount;
  onRemoved: (removed: MailAccount) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const headingID = useId();
  const descriptionID = useId();
  const action = useAction();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const sheet = useSettingsNativeSheet({
    open,
    dialogRef: dialog,
    busy: action.pending,
    onDismiss: () => {
      if (!action.pending) dialog.current?.close();
    },
  });
  const pop3 = account.protocol === 'pop3';
  const previewKey = ['mail', userID, 'removal-preview', account.id] as const;
  const preview = useQuery({
    queryKey: previewKey,
    enabled: open,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    queryFn: async ({ signal }) =>
      requireData(
        await apiClient.GET('/api/v1/mail/accounts/{id}/removal-preview', {
          signal,
          params: { path: { id: account.id } },
        }),
      ),
  });
  const upcomingOrganizedEvents = open && !preview.isError ? (preview.data?.upcoming_organized_events ?? 0) : 0;

  return (
    <div className="mail-remove">
      <button
        type="button"
        className="secondary-button mail-remove-open"
        onClick={() => {
          action.clearError();
          setOpen(true);
          dialog.current?.showModal();
          // React's autoFocus runs on mount, not when the dialog opens, so the
          // safe choice gets focus here.
          cancel.current?.focus();
        }}
      >
        <Trash2 size={15} aria-hidden="true" />
        Remove account
      </button>
      <dialog
        ref={sheet.ref}
        className={sheet.sheetClass ? `mail-remove-dialog ${sheet.sheetClass}` : 'mail-remove-dialog'}
        aria-labelledby={headingID}
        aria-describedby={descriptionID}
        data-testid={`mail-remove-${account.id}`}
        onPointerDown={sheet.onPointerDown}
        onPointerUp={sheet.onPointerUp}
        onClose={() => {
          setOpen(false);
          client.removeQueries({ queryKey: previewKey, exact: true });
        }}
        onCancel={(event) => {
          if (action.pending) event.preventDefault();
        }}
      >
        {sheet.isPhone && <div className={sheet.handleClass} aria-hidden="true" />}
        <h1 id={headingID}>Remove {account.name}?</h1>
        <div id={descriptionID} className="mail-remove-body">
          <p>
            Outpost stops syncing <strong>{account.email}</strong> and deletes everything it keeps for this account:
          </p>
          <ul>
            <li>the copy of your mail stored in Outpost, and its search index</li>
            <li>drafts, mail waiting in the Outbox, and scheduled sends</li>
            <li>snoozes and the From addresses for this account</li>
            <li>the saved password or sign-in</li>
          </ul>
          <p>
            Your mailbox at <strong>{account.imap_host}</strong> is not touched.
            {pop3
              ? ' Mail still on that server stays there.'
              : ' Nothing is deleted or moved there.'}{' '}
            You can add the account again later.
          </p>
          {pop3 && account.pop3 && account.pop3.retention !== 'keep' && (
            <p>
              This account deletes mail from the server after Outpost downloads it, so that mail is only in Outpost now.
              Removing the account deletes it for good.
            </p>
          )}
          <div className="mail-remove-events" aria-live="polite">
            {upcomingOrganizedEvents > 0 && (
              <p>
                {upcomingOrganizedEvents === 1
                  ? 'You organize 1 upcoming event from this account. After you remove it, Outpost can no longer send its guests updates or cancellations.'
                  : `You organize ${upcomingOrganizedEvents} upcoming events from this account. After you remove it, Outpost can no longer send their guests updates or cancellations.`}
              </p>
            )}
          </div>
        </div>
        <form
          method="dialog"
          onSubmit={(event) => {
            event.preventDefault();
            void action.run(async () => {
              checkResponse(
                await apiClient.DELETE('/api/v1/mail/accounts/{id}', { params: { path: { id: account.id } } }),
              );
              setOpen(false);
              client.removeQueries({ queryKey: previewKey, exact: true });
              dialog.current?.close();
              onRemoved(account);
              await client.invalidateQueries({ queryKey: ['mail', userID] });
            });
          }}
        >
          <ActionError error={action.error} />
          <div className="account-actions">
            <button type="submit" className="mail-remove-confirm" disabled={action.pending}>
              {action.pending ? 'Removing…' : 'Remove account'}
            </button>
            <button
              type="button"
              ref={cancel}
              className="secondary-button"
              disabled={action.pending}
              onClick={() => dialog.current?.close()}
            >
              Cancel
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
