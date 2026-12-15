import { AlertTriangle } from 'lucide-react';
import { useMemo } from 'react';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { Dialog } from '../components/ui/dialog';
import { showToast } from '../components/ui/toast';
import {
  type MailFolder,
  type MailRule,
  type MailRuleRunResult,
  useMailFolders,
  useRunMailRule,
} from './api';
import { summarizeMailRuleActions } from './rule-summary';
import './rule-dialog.css';

export interface MailRuleRunPreview {
  rule: MailRule;
  result: MailRuleRunResult;
}

export interface MailRuleRunDialogProps {
  userID: string;
  preview: MailRuleRunPreview;
  /** Optional already-loaded folders list; falls back to `useMailFolders`. */
  folders?: readonly MailFolder[];
  close: () => void;
  /** Optional live-region callback for Settings screen readers. */
  onAnnounce?: (message: string) => void;
}

export function formatMailRuleRunMatchSummary(result: Pick<MailRuleRunResult, 'matched_count' | 'truncated'>): string {
  if (result.truncated) {
    if (result.matched_count === 0) {
      return '0 of the newest 2,000 Inbox messages match this rule. Older Inbox messages may still match.';
    }
    return `Matches ${result.matched_count} of the newest 2,000 Inbox messages.`;
  }
  if (result.matched_count === 0) {
    return 'No current Inbox messages match this rule.';
  }
  return `This rule matches ${result.matched_count} ${result.matched_count === 1 ? 'message' : 'messages'} currently in Inbox.`;
}

export function formatMailRuleRunAppliedSummary(
  ruleName: string,
  applied: Pick<MailRuleRunResult, 'applied_count' | 'skipped_count' | 'background'>,
): { message: string; detail?: string } {
  if (applied.background) {
    return {
      message: `Running "${ruleName}" on Inbox in the background…`,
      detail: 'You’ll be notified in the bell when it finishes.',
    };
  }
  const word = applied.applied_count === 1 ? 'message' : 'messages';
  const message =
    applied.skipped_count > 0
      ? `Applied "${ruleName}" to ${applied.applied_count} ${word} (${applied.skipped_count} skipped)`
      : `Applied "${ruleName}" to ${applied.applied_count} ${word}`;
  return { message };
}

/**
 * Shared dry_run preview and confirmation dialog for running a Mail Rule on
 * existing Inbox messages, used by both Mail ("Create rule…") and User
 * Settings → Mail → Rules (Create, Edit, and "Run now").
 */
export function MailRuleRunDialog({
  userID,
  preview,
  folders: providedFolders,
  close,
  onAnnounce,
}: MailRuleRunDialogProps) {
  const foldersQuery = useMailFolders(userID);
  const applyRunMutation = useRunMailRule(userID);

  const folders = providedFolders ?? foldersQuery.data ?? [];
  const foldersByID = useMemo(() => {
    const map = new Map<string, MailFolder>();
    for (const folder of folders) map.set(folder.id, folder);
    return map;
  }, [folders]);

  const { rule, result } = preview;
  const hasMailingListCond = rule.conditions.some((c) => c.field === 'mailing_list');
  const hasBodyCond = rule.conditions.some((c) => c.field === 'body');
  const actionSummary = summarizeMailRuleActions(rule.actions, foldersByID);
  const showActions = result.matched_count > 0 || result.truncated;

  const previewBody = (
    <div className="mail-rule-run-preview">
      <p className="mail-rule-run-summary" data-testid="mail-rule-run-match-count">
        {formatMailRuleRunMatchSummary(result)}
      </p>
      {showActions && actionSummary && (
        <p className="mail-rule-run-detail" data-testid="mail-rule-run-actions">
          Actions: {actionSummary}.
        </p>
      )}
      {result.truncated && (
        <p className="mail-rule-run-note" data-testid="mail-rule-run-truncated">
          Your Inbox has more than 2,000 messages. Confirming will process all matching Inbox
          messages in the background and notify you in the bell when finished.
        </p>
      )}
      {hasMailingListCond && (
        <p className="mail-rule-run-note" data-testid="mail-rule-run-list-note">
          Mailing list conditions match newly synced mail and messages whose headers have been
          hydrated.
        </p>
      )}
      {hasBodyCond && (
        <p className="mail-rule-run-note" data-testid="mail-rule-run-body-note">
          Body conditions only match messages whose bodies have been downloaded locally.
        </p>
      )}
      {rule.missing_folder && (
        <p className="mail-rule-run-warning" data-testid="mail-rule-run-missing-folder">
          <AlertTriangle size={14} aria-hidden="true" />
          This rule’s destination folder is missing, so its move action will be skipped.
        </p>
      )}
      {showActions && (
        <p className="mail-rule-run-note" data-testid="mail-rule-run-no-undo">
          Changes apply directly to matching messages and can’t be undone in bulk.
        </p>
      )}
    </div>
  );

  if (result.matched_count === 0 && !result.truncated) {
    return (
      <Dialog
        title={`Run "${rule.name}" now`}
        testID="mail-rule-run-dialog"
        close={close}
      >
        <div className="mail-rule-run-empty-body">
          {previewBody}
          <div className="confirm-dialog-actions">
            <button type="button" className="primary-button" onClick={close}>
              Close
            </button>
          </div>
        </div>
      </Dialog>
    );
  }

  const confirmLabel = result.truncated
    ? 'Run in background'
    : result.matched_count === 1
      ? 'Apply to 1 message'
      : `Apply to ${result.matched_count} messages`;

  return (
    <ConfirmDialog
      title={`Run "${rule.name}" now?`}
      testID="mail-rule-run-dialog"
      message={previewBody}
      confirmLabel={confirmLabel}
      pending={applyRunMutation.isPending}
      error={applyRunMutation.error?.message}
      close={() => {
        applyRunMutation.reset();
        close();
      }}
      onConfirm={() => {
        applyRunMutation.mutate(
          { id: rule.id, dryRun: false },
          {
            onSuccess: (applied) => {
              close();
              const toast = formatMailRuleRunAppliedSummary(rule.name, applied);
              onAnnounce?.(toast.message);
              showToast(toast);
            },
          },
        );
      }}
    />
  );
}
