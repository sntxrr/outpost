import { AlertTriangle, ChevronDown, ChevronRight, GripVertical } from 'lucide-react';
import { useMemo, useRef, useState, type DragEvent } from 'react';
import {
  MAIL_ACCOUNT_DRAG_TYPE,
  computeAccountReorder,
  isMailAccountDrag,
  moveAccountByStep,
  type AccountDropPlacement,
} from './account-order';
import { AccountReconnectHint } from './account-reconnect-hint';
import { useReorderMailAccounts, type MailAccount } from './api';
import type { FolderDialogState } from './folder-manage';
import { MailFolderTree } from './folder-tree';
import { evaluateFolderDrop, evaluateMailViewDrop, evaluateUnifiedDrop } from './mail-drag';
import type { ListRow } from './mail-list-rows';
import { OutboxNavItem } from './outbox/outbox-nav';
import { MailUnifiedNav, type MailSelection } from './unified-nav';
import type { MailTriageController } from './use-mail-triage';
import type { MailViewData } from './use-mail-view-data';
import { MailViewsNav } from './views-nav';

interface MailSidebarProps {
  userID: string;
  phone: boolean;
  outboxOpen: boolean;
  view: MailViewData;
  selectedRows: ListRow[];
  triage: MailTriageController;
  onSelectView: (next: MailSelection) => void;
  onSelectOutbox: () => void;
  onOpenFolderDialog: (state: FolderDialogState) => void;
}

export function MailSidebar({
  userID,
  phone,
  outboxOpen,
  view,
  selectedRows,
  triage,
  onSelectView,
  onSelectOutbox,
  onOpenFolderDialog,
}: MailSidebarProps) {
  const {
    selection,
    accounts,
    accountsByID,
    folders,
    foldersByAccount,
    allInboxesUnread,
    draftsCount,
    draftsAccountCounts,
    snoozedCount,
    followUpsDueCount,
    badgeMode,
    scheduledCount,
    mailViews,
    grouping,
  } = view;
  const searchActive = view.search.active;
  const reorderAccounts = useReorderMailAccounts(userID);
  const [expandedAccounts, setExpandedAccounts] = useState<Record<string, boolean>>({});
  const [dragAccountID, setDragAccountID] = useState<string | null>(null);
  const dragAccountIDRef = useRef<string | null>(null);
  const [accountDropTarget, setAccountDropTarget] = useState<{ accountID: string; placement: AccountDropPlacement } | null>(null);
  const accountDropTargetRef = useRef<{ accountID: string; placement: AccountDropPlacement } | null>(null);
  const accountDropDepthRef = useRef({ accountID: '', depth: 0 });
  const [accountOrderAnnouncement, setAccountOrderAnnouncement] = useState('');
  const accountIDs = useMemo(() => accounts.map((account) => account.id), [accounts]);
  const selectedAccountIDs = useMemo(() => [...new Set(selectedRows.map((row) => row.accountID))], [selectedRows]);
  const canReorderAccounts = !phone && accounts.length > 1;

  function updateAccountDropTarget(next: { accountID: string; placement: AccountDropPlacement } | null) {
    accountDropTargetRef.current = next;
    setAccountDropTarget((cur) => {
      if (cur === null && next === null) return cur;
      if (cur && next && cur.accountID === next.accountID && cur.placement === next.placement) return cur;
      return next;
    });
  }

  function startAccountDrag(e: DragEvent, account: MailAccount) {
    if (!canReorderAccounts) return;
    e.stopPropagation();
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(MAIL_ACCOUNT_DRAG_TYPE, account.id);
    e.dataTransfer.setData('text/plain', account.name);
    dragAccountIDRef.current = account.id;
    setDragAccountID(account.id);
  }

  function clearAccountDrag() {
    dragAccountIDRef.current = null;
    accountDropDepthRef.current = { accountID: '', depth: 0 };
    setDragAccountID(null);
    updateAccountDropTarget(null);
  }

  function commitAccountOrder(nextOrder: string[], movedAccountID: string) {
    const movedAccount = accountsByID.get(movedAccountID);
    if (movedAccount) {
      const position = nextOrder.indexOf(movedAccountID) + 1;
      setAccountOrderAnnouncement(`Moved ${movedAccount.name} to position ${position} of ${nextOrder.length}`);
    }
    reorderAccounts.mutate(nextOrder);
  }

  return (
    <div className="mail-sidebar" data-testid="mail-sidebar">
      <div className="mail-sidebar-primary">
        <MailUnifiedNav
          selected={
            outboxOpen
              ? null
              : selection.kind === 'scheduled'
                ? 'scheduled'
                : selection.kind === 'follow_ups'
                  ? 'follow_ups'
                  : selection.kind === 'unified'
                    ? selection.id
                    : null
          }
          unreadCount={allInboxesUnread}
          draftsCount={draftsCount}
          snoozedCount={snoozedCount}
          followUpsDueCount={followUpsDueCount}
          badgeMode={badgeMode}
          scheduledCount={scheduledCount}
          onSelect={(id) =>
            onSelectView(
              id === 'scheduled'
                ? { kind: 'scheduled' }
                : id === 'follow_ups'
                  ? { kind: 'follow_ups' }
                  : { kind: 'unified', id },
            )
          }
          drop={{
            dragging: triage.dragging,
            evaluate: (unifiedView) => evaluateUnifiedDrop(triage.currentDragContext(), unifiedView),
            onDrop: (unifiedView) => triage.applyDropVerdict(evaluateUnifiedDrop(triage.currentDragContext(), unifiedView)),
          }}
        />

        <OutboxNavItem userID={userID} active={outboxOpen} onSelect={onSelectOutbox} />
      </div>

      {accounts.length > 0 && (
        <MailViewsNav
          userID={userID}
          views={mailViews}
          selectedID={!outboxOpen && selection.kind === 'mail_view' ? selection.id : null}
          grouping={grouping}
          badgeMode={badgeMode}
          onSelect={(viewID) => onSelectView({ kind: 'mail_view', id: viewID })}
          drop={{
            dragging: triage.dragging,
            evaluate: (mailView) => evaluateMailViewDrop(triage.currentDragContext(), mailView),
            onDrop: (mailView) =>
              triage.applyDropVerdict(evaluateMailViewDrop(triage.currentDragContext(), mailView)),
          }}
        />
      )}

      {accounts.length > 0 && (
        <nav className="mail-nav-section" aria-label="Mail Accounts">
          <h2 className="mail-nav-heading">Accounts</h2>
          <span className="sr-only" role="status" aria-live="polite">
            {accountOrderAnnouncement}
          </span>
          {accounts.map((account) => {
            const acctFolders = foldersByAccount.get(account.id) ?? [];
            const activeFolderInAccount =
              selection.kind === 'folder' && acctFolders.some((f) => f.id === selection.id);
            const expanded = expandedAccounts[account.id] ?? activeFolderInAccount;
            const isAccountDragging = dragAccountID === account.id;
            const dropPlacement = accountDropTarget?.accountID === account.id ? accountDropTarget.placement : undefined;
            return (
              <div
                key={account.id}
                className="mail-account-group"
                data-account-id={account.id}
                data-account-dragging={isAccountDragging ? 'true' : undefined}
                data-account-drop={dropPlacement}
                onDragEnter={(e) => {
                  if (!canReorderAccounts || !isMailAccountDrag(e)) return;
                  const d = accountDropDepthRef.current;
                  accountDropDepthRef.current = {
                    accountID: account.id,
                    depth: d.accountID === account.id ? d.depth + 1 : 1,
                  };
                }}
                onDragOver={(e) => {
                  if (!canReorderAccounts || !isMailAccountDrag(e)) return;
                  const sourceID = dragAccountIDRef.current ?? dragAccountID ?? e.dataTransfer.getData(MAIL_ACCOUNT_DRAG_TYPE);
                  if (!sourceID) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const placement: AccountDropPlacement = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                  const next = computeAccountReorder(accountIDs, sourceID, account.id, placement);
                  if (!next) {
                    if (accountDropTargetRef.current?.accountID === account.id) updateAccountDropTarget(null);
                    return;
                  }
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  updateAccountDropTarget({ accountID: account.id, placement });
                }}
                onDragLeave={(e) => {
                  if (!isMailAccountDrag(e)) return;
                  if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
                  const d = accountDropDepthRef.current;
                  if (d.accountID === account.id && d.depth > 1) {
                    d.depth -= 1;
                    return;
                  }
                  if (d.accountID === account.id) accountDropDepthRef.current = { accountID: '', depth: 0 };
                  if (accountDropTargetRef.current?.accountID === account.id) updateAccountDropTarget(null);
                }}
                onDrop={(e) => {
                  if (!canReorderAccounts || !isMailAccountDrag(e)) return;
                  const sourceID = dragAccountIDRef.current ?? dragAccountID ?? e.dataTransfer.getData(MAIL_ACCOUNT_DRAG_TYPE);
                  const remembered = accountDropTargetRef.current?.accountID === account.id ? accountDropTargetRef.current.placement : undefined;
                  clearAccountDrag();
                  if (!sourceID) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const placement: AccountDropPlacement =
                    e.clientY === 0 && remembered
                      ? remembered
                      : e.clientY < rect.top + rect.height / 2
                        ? 'before'
                        : 'after';
                  const next = computeAccountReorder(accountIDs, sourceID, account.id, placement);
                  if (!next) return;
                  e.preventDefault();
                  commitAccountOrder(next, sourceID);
                }}
              >
                <button
                  type="button"
                  className="mail-account-toggle"
                  aria-expanded={expanded}
                  draggable={canReorderAccounts}
                  data-reorderable={canReorderAccounts ? 'true' : undefined}
                  onDragStart={(e) => startAccountDrag(e, account)}
                  onDragEnd={clearAccountDrag}
                  onKeyDown={(e) => {
                    if (accounts.length < 2 || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
                    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
                    const next = moveAccountByStep(accountIDs, account.id, e.key === 'ArrowUp' ? -1 : 1);
                    if (!next) return;
                    e.preventDefault();
                    commitAccountOrder(next, account.id);
                    requestAnimationFrame(() => {
                      const toggle = document.querySelector<HTMLElement>(
                        `.mail-account-group[data-account-id="${CSS.escape(account.id)}"] > .mail-account-toggle`,
                      );
                      toggle?.closest('.mail-account-group')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                      toggle?.focus({ preventScroll: true });
                    });
                  }}
                  onClick={() =>
                    setExpandedAccounts((prev) => ({
                      ...prev,
                      [account.id]: !(prev[account.id] ?? activeFolderInAccount),
                    }))
                  }
                >
                  {expanded ? (
                    <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
                  )}
                  <span className="mail-account-dot" style={{ background: account.color }} aria-hidden="true" />
                  <span className="mail-account-label">
                    <span>{account.name}</span>
                    <small>{account.email}</small>
                  </span>
                  {(account.state === 'error' || account.state === 'reauthorization_required') && (
                    <AlertTriangle
                      size={14}
                      strokeWidth={1.75}
                      className="mail-account-warn-icon"
                      aria-label={account.last_error || 'Sync error'}
                    />
                  )}
                  {canReorderAccounts && (
                    <GripVertical size={13} strokeWidth={1.75} className="mail-account-grip" aria-hidden="true" />
                  )}
                </button>
                <AccountReconnectHint account={account} />
                {expanded && (
                  <ul className="mail-nav-list">
                    {acctFolders.length === 0 ? (
                      <li className="mail-folder-syncing">
                        {account.state === 'reauthorization_required' ? 'Reconnect required' : 'Syncing Inbox…'}
                      </li>
                    ) : (
                      <MailFolderTree
                        folders={acctFolders}
                        selectedID={selection.kind === 'folder' ? selection.id : undefined}
                        onSelect={(id) => onSelectView({ kind: 'folder', id })}
                        manage={{
                          onNewFolder: (parent) => onOpenFolderDialog({ kind: 'create', accountID: account.id, parent }),
                          onRename: (folder) => onOpenFolderDialog({ kind: 'rename', folder }),
                          onDelete: (folder) => onOpenFolderDialog({ kind: 'delete', folder }),
                          onEmpty: (folder) => onOpenFolderDialog({ kind: 'empty', folder }),
                          draftsCount: draftsAccountCounts[account.id] ?? 0,
                          dragging: triage.dragging,
                          dragFromFolderID: !searchActive && selection.kind === 'folder' ? selection.id : undefined,
                          evaluateDrop: (folder) => evaluateFolderDrop(triage.currentDragContext(), folder, folders, accountsByID),
                          onDropRows: (folder) => triage.applyDropVerdict(evaluateFolderDrop(triage.currentDragContext(), folder, folders, accountsByID)),
                          checkedCount: selectedAccountIDs.length === 1 ? selectedRows.length : 0,
                          checkedAccountID: selectedAccountIDs.length === 1 ? selectedAccountIDs[0]! : null,
                          onMoveChecked: (folder) => {
                            const allowed = triage.allowedActionsForRows(selectedRows);
                            if ((folder.role === 'spam' || folder.role === 'trash') && allowed.has(folder.role)) {
                              triage.runAction(folder.role, selectedRows, allowed);
                            } else {
                              triage.runAction('move', selectedRows, undefined, folder.id);
                            }
                          },
                        }}
                      />
                    )}
                  </ul>
                )}
              </div>
            );
          })}
        </nav>
      )}
    </div>
  );
}
