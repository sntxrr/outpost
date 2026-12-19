import { useQueryClient } from '@tanstack/react-query';
import { Check, PauseCircle } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { ActionError, useAction } from '../account/controls';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import { SwitchRow } from '../components/ui/switch-row';
import type { MailAccount } from '../mail/api';
import { mailAccountsKey } from '../mail/accounts-query';
import { useSettingsNativeSheet } from './native-sheet';
import './mail-search-all.css';

export type MailSearchArchive = NonNullable<MailAccount['search_archive']>;
export type MailSearchArchiveStatus = MailSearchArchive['status'];
export type SearchArchiveBar =
  | { kind: 'none' }
  | { kind: 'indeterminate' }
  | { kind: 'determinate'; value: number; max: number };

export interface SearchArchiveView {
  visible: boolean;
  status: MailSearchArchiveStatus;
  tone: 'active' | 'warn' | 'ok' | 'neutral';
  label: string;
  detail: string;
  /** State-transition announcement only (no per-message counts) so screen readers do not chatter. */
  announcement: string;
  bar: SearchArchiveBar;
}

function formatMessageCount(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? 'message' : 'messages'}`;
}

/**
 * Pure presentation helper mapping `search_all_mail` and read-only
 * `search_archive` state to live progress copy, polite state announcement,
 * and progress-bar state.
 */
export function getSearchArchiveView(
  searchAllMail: boolean,
  archive?: MailAccount['search_archive'],
): SearchArchiveView {
  const status: MailSearchArchiveStatus = archive?.status ?? 'idle';
  const totalCount = Math.max(0, archive?.total_count ?? 0);
  const indexedCount = Math.max(0, archive?.indexed_count ?? 0);
  const clampedIndexed = totalCount > 0 ? Math.min(indexedCount, totalCount) : 0;

  if (status === 'purging') {
    if (searchAllMail) {
      return {
        visible: true,
        status: 'purging',
        tone: 'neutral',
        label: 'Finishing cleanup before indexing starts…',
        detail: 'Indexing will begin automatically as soon as cleanup finishes.',
        announcement: 'Finishing cleanup before indexing starts.',
        bar: { kind: 'indeterminate' },
      };
    }
    return {
      visible: true,
      status: 'purging',
      tone: 'neutral',
      label: 'Removing archived search text…',
      detail: 'Older message headers and recent local copies stay intact.',
      announcement: 'Removing archived search text.',
      bar: { kind: 'indeterminate' },
    };
  }

  if (!searchAllMail) {
    return {
      visible: false,
      status: 'idle',
      tone: 'neutral',
      label: '',
      detail: '',
      announcement: '',
      bar: { kind: 'none' },
    };
  }

  switch (status) {
    case 'running':
      if (totalCount > 0) {
        return {
          visible: true,
          status: 'running',
          tone: 'active',
          label: `Indexing older mail (${clampedIndexed.toLocaleString()} of ${formatMessageCount(totalCount)})`,
          detail: 'Full-text and semantic search update as messages finish indexing.',
          announcement: 'Indexing older mail.',
          bar: { kind: 'determinate', value: clampedIndexed, max: totalCount },
        };
      }
      return {
        visible: true,
        status: 'running',
        tone: 'active',
        label: 'Indexing older mail…',
        detail: 'Checking for older messages to index.',
        announcement: 'Indexing older mail.',
        bar: { kind: 'indeterminate' },
      };

    case 'paused':
      if (totalCount > 0) {
        return {
          visible: true,
          status: 'paused',
          tone: 'warn',
          label: `Paused for today (${clampedIndexed.toLocaleString()} of ${formatMessageCount(totalCount)} indexed)`,
          detail: 'Daily download limit reached. Indexing resumes automatically tomorrow.',
          announcement: 'Indexing older mail paused for today.',
          bar: { kind: 'determinate', value: clampedIndexed, max: totalCount },
        };
      }
      return {
        visible: true,
        status: 'paused',
        tone: 'warn',
        label: 'Paused for today',
        detail: 'Daily download limit reached. Indexing resumes automatically tomorrow.',
        announcement: 'Indexing older mail paused for today.',
        bar: { kind: 'none' },
      };

    case 'completed':
      if (totalCount > 0) {
        return {
          visible: true,
          status: 'completed',
          tone: 'ok',
          label:
            clampedIndexed >= totalCount
              ? `All older mail indexed (${formatMessageCount(totalCount)})`
              : `${clampedIndexed.toLocaleString()} of ${formatMessageCount(totalCount)} older messages indexed`,
          detail: 'Older messages are ready for full-text and semantic search.',
          announcement: 'All older mail is searchable.',
          bar: { kind: 'none' },
        };
      }
      return {
        visible: true,
        status: 'completed',
        tone: 'ok',
        label: 'All older mail is searchable',
        detail: 'Older messages will be indexed automatically as needed.',
        announcement: 'All older mail is searchable.',
        bar: { kind: 'none' },
      };

    case 'idle':
      return {
        visible: true,
        status: 'idle',
        tone: 'neutral',
        label: 'Waiting to index older mail…',
        detail: 'Indexing starts in the background without storing full messages on disk.',
        announcement: 'Waiting to index older mail.',
        bar: { kind: 'indeterminate' },
      };
  }
}

/**
 * Replaces one updated Mail Account in the React Query cache so sibling
 * Settings controls immediately see its new ETag and `search_archive` state.
 */
export function patchAccountInCache(
  accounts: MailAccount[] | undefined,
  updated: MailAccount,
): MailAccount[] | undefined {
  if (!accounts) return accounts;
  return accounts.map((item) => (item.id === updated.id ? updated : item));
}

/**
 * Lets the User opt one IMAP Mail Account into full-history plain-text and
 * semantic search indexing without storing full older messages on disk.
 * Turning it off confirms before purging archived text and vectors.
 */
export function MailSearchAll({ userID, account }: { userID: string; account: MailAccount }) {
  const client = useQueryClient();
  const action = useAction();
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const dialogHeadingID = useId();
  const dialogDescID = useId();
  const progressLabelID = useId();
  // Holds the optimistic switch position while enabling; null follows saved state.
  const [enabling, setEnabling] = useState<boolean | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [saves, setSaves] = useState(0);

  if (account.protocol === 'pop3') return null;

  const checked = enabling ?? account.search_all_mail;
  const view = getSearchArchiveView(account.search_all_mail, account.search_archive);

  async function patchSearchAllMail(next: boolean): Promise<MailAccount> {
    try {
      const updated = requireData(
        await apiClient.PATCH('/api/v1/mail/accounts/{id}', {
          params: { path: { id: account.id }, header: { 'If-Match': account.etag } },
          body: { search_all_mail: next },
        }),
      );
      client.setQueryData<MailAccount[]>(mailAccountsKey(userID), (accounts) =>
        patchAccountInCache(accounts, updated),
      );
      return updated;
    } catch (error) {
      if (error instanceof APIError && error.status === 412) {
        await client.invalidateQueries({ queryKey: mailAccountsKey(userID) });
      }
      throw error;
    }
  }

  function handleToggle(next: boolean) {
    if (!next) {
      action.clearError();
      setConfirmOpen(true);
      dialog.current?.showModal();
      // React's autoFocus runs on mount, not on showModal(), so the safe choice
      // gets focus here every time the dialog opens.
      cancel.current?.focus();
      return;
    }

    action.clearError();
    setEnabling(true);
    void action.run(async () => {
      try {
        await patchSearchAllMail(true);
        await client.invalidateQueries({ queryKey: mailAccountsKey(userID) });
        setSaves((count) => count + 1);
      } finally {
        setEnabling(null);
      }
    });
  }

  function closeDialog() {
    if (action.pending) return;
    dialog.current?.close();
  }

  const sheet = useSettingsNativeSheet({
    open: confirmOpen,
    dialogRef: dialog,
    busy: action.pending,
    onDismiss: closeDialog,
  });

  return (
    <div className="mail-search-all" data-testid={`mail-search-all-${account.id}`}>
      <SwitchRow
        label="Make all mail searchable"
        description={
          <>
            Outpost indexes plain text for older messages so full-text and semantic search find them without storing
            full messages on disk.
          </>
        }
        checked={checked}
        busy={action.pending}
        saved={saves}
        onChange={handleToggle}
      />

      <p
        className="sr-only"
        role="status"
        aria-live="polite"
        data-testid={`mail-search-all-live-${account.id}`}
      >
        {view.announcement}
      </p>

      {view.visible && (
        <div
          className="mail-search-all-progress"
          data-testid={`mail-search-all-progress-${account.id}`}
          data-status={view.status}
          data-tone={view.tone}
        >
          <div className="mail-search-all-status-line">
            {view.tone === 'ok' && <Check size={14} aria-hidden="true" />}
            {view.tone === 'warn' && <PauseCircle size={14} aria-hidden="true" />}
            <span id={progressLabelID}>{view.label}</span>
          </div>
          {view.bar.kind === 'determinate' && (
            <progress
              className="mail-search-all-bar"
              value={view.bar.value}
              max={view.bar.max}
              aria-labelledby={progressLabelID}
            />
          )}
          {view.bar.kind === 'indeterminate' && (
            <progress className="mail-search-all-bar" aria-labelledby={progressLabelID} />
          )}
          {view.detail && <p className="mail-search-all-detail muted">{view.detail}</p>}
        </div>
      )}

      {!confirmOpen && <ActionError error={action.error} />}

      <dialog
        ref={sheet.ref}
        className={sheet.sheetClass ? `mail-search-all-dialog ${sheet.sheetClass}` : 'mail-search-all-dialog'}
        aria-labelledby={dialogHeadingID}
        aria-describedby={dialogDescID}
        data-testid={`mail-search-all-confirm-${account.id}`}
        onPointerDown={sheet.onPointerDown}
        onPointerUp={sheet.onPointerUp}
        onClose={() => {
          if (dialog.current) dialog.current.returnValue = '';
          setConfirmOpen(false);
          action.clearError();
        }}
        onCancel={(event) => {
          if (action.pending) event.preventDefault();
        }}
      >
        {sheet.isPhone && <div className={sheet.handleClass} aria-hidden="true" />}
        <h1 id={dialogHeadingID}>Turn off Make all mail searchable?</h1>
        <div id={dialogDescID} className="mail-search-all-dialog-body">
          <p>
            Outpost will remove archived plain text and semantic search entries for older messages in{' '}
            <strong>{account.name}</strong>.
          </p>
          <p>
            Message headers, folders, and recent local copies stay intact, and your mailbox at the provider is not
            touched. You can turn this back on anytime.
          </p>
        </div>
        <form
          method="dialog"
          onSubmit={(event) => {
            event.preventDefault();
            void action.run(async () => {
              await patchSearchAllMail(false);
              if (dialog.current) dialog.current.returnValue = 'turn-off';
              dialog.current?.close();
              setSaves((count) => count + 1);
              await client.invalidateQueries({ queryKey: mailAccountsKey(userID) });
            });
          }}
        >
          {confirmOpen && <ActionError error={action.error} />}
          <div className="account-actions">
            <button
              type="submit"
              className="primary-button"
              data-tone="danger"
              disabled={action.pending}
            >
              {action.pending ? 'Turning off…' : 'Turn off'}
            </button>
            <button
              type="button"
              ref={cancel}
              className="secondary-button"
              disabled={action.pending}
              onClick={closeDialog}
            >
              Cancel
            </button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
