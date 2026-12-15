import { lazy, Suspense, type ReactNode, type RefObject } from 'react';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { showToast } from '../components/ui/toast';
import { FolderDialog, MoveFolderPicker, type FolderDialogState } from './folder-manage';
import { rowNoun, sharedFolderRole } from './mail-list-rows';
import { usePrefetchMailMoveRecents } from './move-suggestions-api';
import type { MailRuleInitialDraft } from './rule-dialog';
import type { MailRuleRunPreview } from './rule-run-dialog';
import { SnoozePickerDialog } from './snooze/snooze-menu';
import { MailSourceDialog } from './source-dialog';
import type { MailReadingController } from './use-mail-reading';
import type { MailTriageController } from './use-mail-triage';
import type { MailViewData } from './use-mail-view-data';
import { MailViewsPickerDialog } from './views-picker';
import { ManageVIPsDialog } from './vips-dialog';

const MailRuleDialog = lazy(() =>
  import('./rule-dialog').then((mod) => ({ default: mod.MailRuleDialog })),
);

const MailRuleRunDialog = lazy(() =>
  import('./rule-run-dialog').then((mod) => ({ default: mod.MailRuleRunDialog })),
);

interface MailDialogsProps {
  userID: string;
  view: MailViewData;
  reading: MailReadingController;
  triage: MailTriageController;
  taskPickerDialog: ReactNode;
  folderDialog: FolderDialogState | null;
  onCloseFolderDialog: () => void;
  manageVIPsOpen: boolean;
  onCloseManageVIPs: () => void;
  ruleDialog: { key: number; initial: MailRuleInitialDraft } | null;
  onCloseRuleDialog: () => void;
  ruleRunPreview: MailRuleRunPreview | null;
  onOpenRuleRunPreview: (preview: MailRuleRunPreview) => void;
  onCloseRuleRunPreview: () => void;
  listPaneRef: RefObject<HTMLElement | null>;
  onClearSelectionAndReader: () => void;
}

export function MailDialogs({
  userID,
  view,
  reading,
  triage,
  taskPickerDialog,
  folderDialog,
  onCloseFolderDialog,
  manageVIPsOpen,
  onCloseManageVIPs,
  ruleDialog,
  onCloseRuleDialog,
  ruleRunPreview,
  onOpenRuleRunPreview,
  onCloseRuleRunPreview,
  listPaneRef,
  onClearSelectionAndReader,
}: MailDialogsProps) {
  const { accounts, folders, selection, zone, mailViews, includeTrash } = view;
  const searchActive = view.search.active;
  const { sourceTarget, sourceOpen, closeSource } = reading;
  const { moveRows, viewsPickerRows, snoozeRows, inSnoozed, confirmDelete } = triage;

  usePrefetchMailMoveRecents(
    userID,
    accounts.map((account) => account.id),
  );

  return (
    <>
      {sourceTarget && (
        <MailSourceDialog
          userID={userID}
          messageID={sourceTarget.messageID}
          subject={sourceTarget.subject}
          open={sourceOpen}
          onClose={closeSource}
        />
      )}
      {taskPickerDialog}
      {folderDialog && (
        <FolderDialog
          userID={userID}
          state={folderDialog}
          folders={folders}
          draftsAccountCounts={view.draftsAccountCounts}
          onEmptied={(emptied) => {
            if (selection.kind === 'folder' && selection.id === emptied.id) {
              onClearSelectionAndReader();
              // When the in-view Empty button unmounts, return focus to the
              // active folder item (or the list pane on compact screens) so
              // focus does not drop to <body>.
              requestAnimationFrame(() => {
                const active = document.activeElement;
                if (!active || active === document.body) {
                  const folderBtn = document.querySelector<HTMLElement>(
                    `.mail-folder-row[data-folder-id="${CSS.escape(emptied.id)}"] button.mail-nav-item`,
                  );
                  if (folderBtn && folderBtn.offsetParent !== null) {
                    folderBtn.focus();
                  } else {
                    listPaneRef.current?.focus();
                  }
                }
              });
            }
          }}
          onClose={onCloseFolderDialog}
        />
      )}
      {moveRows && (
        <MoveFolderPicker
          userID={userID}
          folders={folders}
          accountIDs={[...new Set(moveRows.map((row) => row.accountID))]}
          rowIDs={moveRows.map((row) => row.id)}
          count={moveRows.length}
          excludeFolderID={!searchActive && selection.kind === 'folder' ? selection.id : undefined}
          excludeRole={sharedFolderRole(moveRows)}
          onMove={(folder) => triage.runAction('move', moveRows, undefined, folder.id)}
          onClose={() => triage.setMoveRows(null)}
        />
      )}
      {viewsPickerRows && (
        <MailViewsPickerDialog
          userID={userID}
          views={mailViews}
          rows={viewsPickerRows}
          activeMailViewID={!searchActive && selection.kind === 'mail_view' ? selection.id : undefined}
          includeTrash={includeTrash}
          onApply={(targetView, action) => triage.runMailViewOverride(targetView, action, viewsPickerRows)}
          onClose={() => triage.setViewsPickerRows(null)}
        />
      )}
      {manageVIPsOpen && (
        <ManageVIPsDialog
          userID={userID}
          onClose={onCloseManageVIPs}
        />
      )}
      {snoozeRows && (
        <SnoozePickerDialog
          zone={zone}
          snoozedUntil={snoozeRows.length === 1 ? snoozeRows[0]?.snoozedUntil : undefined}
          canUnsnooze={inSnoozed}
          onSnooze={(wakeAt) => {
            triage.runSnooze(snoozeRows, wakeAt);
            triage.setSnoozeRows(null);
          }}
          onUnsnooze={() => {
            triage.runUnsnooze(snoozeRows);
            triage.setSnoozeRows(null);
          }}
          onClose={() => triage.setSnoozeRows(null)}
        />
      )}
      {confirmDelete && (
        <ConfirmDialog
          title="Delete forever?"
          message={`${confirmDelete.rows.length === 1 ? `This ${rowNoun(confirmDelete.rows)} is` : `These ${confirmDelete.rows.length} ${rowNoun(confirmDelete.rows)}s are`} deleted for good. You can’t undo this.`}
          confirmLabel="Delete forever"
          destructive
          testID="mail-delete-confirm"
          onConfirm={() => {
            triage.runAction('delete', confirmDelete.rows, confirmDelete.allowed, undefined, true);
            triage.setConfirmDelete(null);
          }}
          close={() => triage.setConfirmDelete(null)}
        />
      )}
      {ruleDialog && (
        <Suspense fallback={null}>
          <MailRuleDialog
            key={ruleDialog.key}
            userID={userID}
            initial={ruleDialog.initial}
            close={onCloseRuleDialog}
            onSaved={(created) => {
              showToast({ message: `Created rule "${created.name}"` });
            }}
            onRunPreview={(created, result) => {
              onOpenRuleRunPreview({ rule: created, result });
            }}
          />
        </Suspense>
      )}
      {ruleRunPreview && (
        <Suspense fallback={null}>
          <MailRuleRunDialog
            userID={userID}
            preview={ruleRunPreview}
            folders={folders}
            close={onCloseRuleRunPreview}
          />
        </Suspense>
      )}
    </>
  );
}
