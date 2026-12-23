import { lazy, Suspense, type ReactNode, type RefObject } from 'react';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { showToast } from '../components/ui/toast';
import type { FolderDialogState } from './folder-manage-api';
import { rowNoun, sharedFolderRole } from './mail-list-rows';
import { usePrefetchMailMoveRecents } from './move-suggestions-api';
import type { MailRuleInitialDraft } from './rule-dialog';
import type { MailRuleRunPreview } from './rule-run-dialog';
import { SnoozePickerDialog } from './snooze/snooze-menu';
import type { MailReadingController } from './use-mail-reading';
import type { MailTriageController } from './use-mail-triage';
import type { MailViewData } from './use-mail-view-data';

const FolderDialog = lazy(() =>
  import('./folder-manage').then((mod) => ({ default: mod.FolderDialog })),
);

const MoveFolderPicker = lazy(() =>
  import('./folder-manage').then((mod) => ({ default: mod.MoveFolderPicker })),
);

const MailSourceDialog = lazy(() =>
  import('./source-dialog').then((mod) => ({ default: mod.MailSourceDialog })),
);

const MailViewsPickerDialog = lazy(() =>
  import('./views-picker').then((mod) => ({ default: mod.MailViewsPickerDialog })),
);

const ManageVIPsDialog = lazy(() =>
  import('./vips-dialog').then((mod) => ({ default: mod.ManageVIPsDialog })),
);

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
  const { moveRows, viewsPickerRows, snoozeRows, inSnoozed, confirmDelete, confirmCreateArchive, createArchivePending } = triage;

  usePrefetchMailMoveRecents(
    userID,
    accounts.map((account) => account.id),
  );

  return (
    <>
      {sourceTarget && (
        <Suspense fallback={null}>
          <MailSourceDialog
            userID={userID}
            messageID={sourceTarget.messageID}
            subject={sourceTarget.subject}
            open={sourceOpen}
            onClose={closeSource}
          />
        </Suspense>
      )}
      {taskPickerDialog}
      {folderDialog && (
        <Suspense fallback={null}>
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
        </Suspense>
      )}
      {moveRows && (
        <Suspense fallback={null}>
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
        </Suspense>
      )}
      {viewsPickerRows && (
        <Suspense fallback={null}>
          <MailViewsPickerDialog
            userID={userID}
            views={mailViews}
            rows={viewsPickerRows}
            activeMailViewID={!searchActive && selection.kind === 'mail_view' ? selection.id : undefined}
            includeTrash={includeTrash}
            onApply={(targetView, action) => triage.runMailViewOverride(targetView, action, viewsPickerRows)}
            onClose={() => triage.setViewsPickerRows(null)}
          />
        </Suspense>
      )}
      {manageVIPsOpen && (
        <Suspense fallback={null}>
          <ManageVIPsDialog
            userID={userID}
            onClose={onCloseManageVIPs}
          />
        </Suspense>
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
      {confirmCreateArchive && (
        <ConfirmDialog
          title="Create Archive folder?"
          message={`${confirmCreateArchive.missingAccountIDs
            .map((id) => {
              const acct = accounts.find((a) => a.id === id);
              return acct?.name || acct?.email || 'This account';
            })
            .join(', ')} doesn’t have an Archive folder yet. Create “Archive” and archive ${
            confirmCreateArchive.rows.length === 1
              ? `this ${rowNoun(confirmCreateArchive.rows)}`
              : `these ${confirmCreateArchive.rows.length} ${rowNoun(confirmCreateArchive.rows)}s`
          } now?`}
          confirmLabel={createArchivePending ? 'Creating…' : 'Create Archive'}
          testID="mail-create-archive-confirm"
          onConfirm={() => {
            void triage.confirmCreateArchiveAndRun();
          }}
          close={() => {
            if (!createArchivePending) triage.setConfirmCreateArchive(null);
          }}
        />
      )}
      {confirmDelete && (
        <ConfirmDialog
          title="Delete permanently?"
          message={`${confirmDelete.rows.length === 1 ? `This ${rowNoun(confirmDelete.rows)} is` : `These ${confirmDelete.rows.length} ${rowNoun(confirmDelete.rows)}s are`} deleted for good. You can’t undo this.`}
          confirmLabel="Delete permanently"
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
