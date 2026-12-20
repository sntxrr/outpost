import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import type { SelectionController } from '../components/selection';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import { closeToast, showToast } from '../components/ui/toast';
import { getMailActionQueue, type MailScopeSnapshot } from './action-queue';
import { mailFolderRolesKey, mailFoldersKey, useMailRules, type MailFolder, type MailMessageDetail } from './api';
import { MAIL_ROWS_DRAG_TYPE } from './folder-manage-api';
import { folderLabel } from './folder-tree';
import {
  resolveDraggedMailRows,
  type MailDragContext,
  type MailDropVerdict,
} from './mail-drag';
import { messageRow, type ListRow, type UndoPoint } from './mail-list-rows';
import { isStackedViewport } from './reading-split';
import { snoozeAllowed, useMailSnooze, useMailUnsnooze } from './snooze/snooze-api';
import { SnoozeMenu, type SnoozeMenuHandle } from './snooze/snooze-menu';
import { formatWakeAt } from './snooze/snooze-times';
import type { ShortcutBindings } from './thread-bar';
import { availableActions } from './triage';
import {
  isQueuedMoveAction,
  movingActions,
  useMailAction,
  type MailActionRequest,
  type MailMessageAction,
  type QueuedMoveAction,
} from './triage-api';
import {
  claimMoves,
  formatMailMoveFailureToast,
  formatMailMoveToast,
  formatOptimisticMailMoveToast,
  restoreUndoPoint,
  stillUndoable,
  undoMoves,
  type MailMoveToast,
  type MovedMessage,
} from './undo';
import type { MailSelection } from './unified-nav';
import {
  isFolderRoleEligibleForMailViews,
  mailViewKeepsMovedRows,
  MailViewOverridePartialError,
  useApplyMailViewOverride,
  useUndoMailViewOverride,
  type MailPurchaseSenderFeedbackPreviousState,
  type MailViewOverrideAction,
  type MailViewOverridePreviousState,
  type MailViewResource,
} from './views-api';

export interface ConfirmDeleteState {
  rows: ListRow[];
  allowed: ReadonlySet<MailMessageAction>;
}

export interface ConfirmCreateArchiveState {
  rows: ListRow[];
  allowed: ReadonlySet<MailMessageAction>;
  missingAccountIDs: string[];
}

interface UseMailTriageOptions {
  userID: string;
  selection: MailSelection;
  selectedFolderRole: string | undefined;
  searchActive: boolean;
  selectionScopeKey: string;
  folders: MailFolder[];
  visibleRows: ListRow[];
  rowSelection: SelectionController<ListRow>;
  selectedMessageID: string | null;
  pinnedMessageID: string | null;
  setPinnedMessageID: (id: string | null) => void;
  selectedSummary: Pick<ListRow, 'id'> | null;
  readingConversation: boolean;
  activeMessage: MailMessageDetail | null;
  handleSelectMessage: (id: string | null, passive?: boolean) => void;
  zone: string;
  shortcutBindings: ShortcutBindings;
}

export function useMailTriage({
  userID,
  selection,
  selectedFolderRole,
  searchActive,
  selectionScopeKey,
  folders,
  visibleRows,
  rowSelection,
  selectedMessageID,
  pinnedMessageID,
  setPinnedMessageID,
  selectedSummary,
  readingConversation,
  activeMessage,
  handleSelectMessage,
  zone,
  shortcutBindings,
}: UseMailTriageOptions) {
  // Triage: shared selection controller, the actions this folder or view offers, and the action runner.
  const actionScopeRole =
    searchActive ||
    selection.kind === 'scheduled' ||
    selection.kind === 'follow_ups' ||
    selection.kind === 'mail_view'
      ? undefined
      : selection.kind === 'folder'
        ? (selectedFolderRole ?? '')
        : selection.id === 'all_inboxes'
          ? 'inbox'
          : selection.id === 'drafts' || selection.id === 'sent' || selection.id === 'snoozed'
            ? selection.id
            : undefined;
  const actions = useMemo(() => availableActions(actionScopeRole), [actionScopeRole]);

  const mailAction = useMailAction(userID);
  // A Rule-backed view keeps rows moved into the folder its rule files mail
  // into, so its rule's actions decide whether moved rows stay on screen.
  const mailRules = useMailRules(userID, selection.kind === 'mail_view' && selection.id.startsWith('mrl_'));
  const applyViewOverride = useApplyMailViewOverride(userID);
  const undoViewOverride = useUndoMailViewOverride(userID);
  const queryClient = useQueryClient();
  const actionQueue = getMailActionQueue(queryClient, userID);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const foldersRef = useRef(folders);
  foldersRef.current = folders;
  const [confirmDelete, setConfirmDelete] = useState<ConfirmDeleteState | null>(null);
  const [confirmCreateArchive, setConfirmCreateArchive] = useState<ConfirmCreateArchiveState | null>(null);
  const [createArchivePending, setCreateArchivePending] = useState(false);
  // The list on screen now, so an Undo that comes later restores the selection
  // and the open message only to the list they were in.
  const scopeKeyRef = useRef(selectionScopeKey);
  scopeKeyRef.current = selectionScopeKey;
  const currentScope: MailScopeSnapshot = {
    selection,
    selectedFolderRole,
    searchActive,
    scopeKey: selectionScopeKey,
  };
  const currentScopeRef = useRef(currentScope);
  currentScopeRef.current = currentScope;
  const [moveRows, setMoveRows] = useState<ListRow[] | null>(null);
  const [viewsPickerRows, setViewsPickerRows] = useState<ListRow[] | null>(null);
  const [snoozeRows, setSnoozeRows] = useState<ListRow[] | null>(null);
  const [dragRows, setDragRows] = useState<ListRow[] | null>(null);
  const dragRowsRef = useRef<ListRow[] | null>(null);
  const dragRowIDs = useMemo(() => new Set((dragRows ?? []).map((row) => row.id)), [dragRows]);

  const selectedRow = useMemo(
    () => visibleRows.find((row) => row.id === selectedMessageID) ?? null,
    [visibleRows, selectedMessageID],
  );
  const activeMessageFolder = activeMessage
    ? folders.find((f) => f.id === activeMessage.folder_id)
    : undefined;
  const activeMessageFolderRole = activeMessageFolder ? (activeMessageFolder.role ?? '') : undefined;
  const readerActions = useMemo(() => {
    if (readingConversation) {
      // The conversation reader has its own read toggle, which also keeps the
      // conversation from being marked read again after the delay.
      const base = selectedRow ? allowedActionsForRows([selectedRow]) : actions;
      const withoutRead = new Set(base);
      withoutRead.delete('mark_read');
      withoutRead.delete('mark_unread');
      return withoutRead;
    }
    const role = activeMessageFolderRole ?? selectedRow?.folderRole ?? actionScopeRole;
    return availableActions(role);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readingConversation, actions, activeMessageFolderRole, selectedRow, actionScopeRole]);

  const selectedRows = rowSelection.selectedItems;
  const selecting = rowSelection.bulkActive;

  function allowedActionsForRows(rows: ListRow[]): ReadonlySet<MailMessageAction> {
    if (actionScopeRole !== undefined || rows.length === 0) return actions;
    const knownRoles = rows.map((row) => row.folderRole);
    if (knownRoles.every((role): role is string => role !== undefined)) {
      const roles = new Set(knownRoles);
      if (roles.size === 1) {
        const [onlyRole] = roles;
        return availableActions(onlyRole);
      }
      if (knownRoles.every((role) => role === 'trash' || role === 'spam')) {
        const mixed = new Set<MailMessageAction>(['mark_read', 'mark_unread', 'flag', 'unflag', 'pin', 'unpin', 'trash', 'delete']);
        if (knownRoles.some((role) => role === 'trash')) mixed.add('move_to_inbox');
        return mixed;
      }
      const base = new Set(actions);
      if (!knownRoles.some((role) => role === 'trash' || role === 'archive' || role === '')) {
        base.delete('move_to_inbox');
      }
      if (!knownRoles.some((role) => role !== 'archive' && role !== 'sent' && role !== 'drafts' && role !== 'spam')) {
        base.delete('archive');
      }
      if (!knownRoles.some((role) => role !== 'spam' && role !== 'sent' && role !== 'drafts')) {
        base.delete('spam');
      }
      return base;
    }
    if (rows.every((row) => row.canMoveToInbox !== undefined)) {
      if (rows.some((row) => row.canMoveToInbox)) return actions;
      const next = new Set(actions);
      next.delete('move_to_inbox');
      return next;
    }
    return actions;
  }

  const bulkActions = useMemo(
    () => allowedActionsForRows(selectedRows),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [actionScopeRole, actions, selectedRows],
  );

  const restoreTargetsRef = useRef({
    clearSelection: rowSelection.clear,
    enterTouchMode: rowSelection.enterTouchMode,
    toggleSelection: (id: string) => rowSelection.select(id, 'toggle'),
    setSingleSelection: rowSelection.setSingle,
    openPassively: (id: string) => handleSelectMessage(id, true),
  });
  restoreTargetsRef.current = {
    clearSelection: rowSelection.clear,
    enterTouchMode: rowSelection.enterTouchMode,
    toggleSelection: (id: string) => rowSelection.select(id, 'toggle'),
    setSingleSelection: rowSelection.setSingle,
    openPassively: (id: string) => handleSelectMessage(id, true),
  };

  // Tracks the live list/selection synchronously across rapid keystrokes that
  // arrive before React commits the state updates from `leaveRows`.
  const liveTargetRef = useRef({
    visibleRows,
    selectedRows,
    selectedRow,
    selectedMessageID,
    pinnedMessageID,
    selecting,
    selectedSummary,
    activeMessage,
    touchMode: rowSelection.touchMode,
  });
  liveTargetRef.current = {
    visibleRows,
    selectedRows,
    selectedRow,
    selectedMessageID,
    pinnedMessageID,
    selecting,
    selectedSummary,
    activeMessage,
    touchMode: rowSelection.touchMode,
  };

  /** The selected rows, or the open row when nothing is selected. */
  function actionTargets(): ListRow[] {
    const live = liveTargetRef.current;
    const scope = currentScopeRef.current;
    const notHidden = (row: ListRow) => !actionQueue.isRowHiddenInScope(row.id, scope);
    const liveSelected = live.selectedRows.filter(notHidden);
    if (liveSelected.length > 0) return liveSelected;
    if (live.selectedRow && notHidden(live.selectedRow)) return [live.selectedRow];
    if (
      live.selectedSummary &&
      live.activeMessage &&
      live.activeMessage.id === live.selectedSummary.id &&
      !actionQueue.isRowHiddenInScope(live.activeMessage.id, scope)
    ) {
      return [messageRow(live.activeMessage)];
    }
    return [];
  }

  function undoPoint(ids: string[]): UndoPoint {
    const live = liveTargetRef.current;
    return {
      scopeKey: scopeKeyRef.current,
      open: live.selectedMessageID && ids.includes(live.selectedMessageID) ? live.selectedMessageID : null,
      selected: live.selectedRows.map((row) => row.id),
      touchMode: live.touchMode,
    };
  }

  /**
   * "Archived 1 conversation · Undo". Undo also works with Z and Ctrl+Z.
   * Conversations are counted as the User picked them; single messages as
   * the ones that moved, since a search can pick mail already there.
   */
  function offerUndo(
    moved: MovedMessage[],
    before: UndoPoint,
    notice: MailMoveToast,
    options: { snoozed?: boolean; undoable?: boolean } = {},
  ) {
    if (moved.length === 0) return;
    const token = claimMoves(moved);
    // Mail that left Snoozed can't be put back there by a move: its wake
    // time is gone.
    const fromSnoozed = moved.some((m) => foldersRef.current.find((f) => f.id === m.from_folder_id)?.role === 'snoozed');
    if (fromSnoozed || options.undoable === false) {
      showToast({ message: notice.message, titleParts: notice.titleParts });
      return;
    }
    showToast({
      message: notice.message,
      titleParts: notice.titleParts,
      action: { label: 'Undo', run: () => void runUndo(token, moved, before, options.snoozed ?? false) },
    });
  }

  async function runUndo(token: number, all: MovedMessage[], before: UndoPoint, snoozed: boolean) {
    const moved = stillUndoable(token, all);
    if (moved.length === 0) {
      showToast({ message: 'That mail has moved again since, so there’s nothing to undo' });
      return;
    }
    // The undo may wait for the move to reach the mail server first.
    const pending = showToast({ message: 'Undoing…', duration: 0 });
    try {
      await undoMoves(queryClient, userID, moved, snoozed);
    } catch (error) {
      showToast({ id: pending, message: 'Couldn’t undo that', detail: error instanceof Error ? error.message : undefined, tone: 'error' });
      return;
    }
    closeToast(pending);
    if (!mountedRef.current) return;
    restoreUndoPoint(before, scopeKeyRef.current, isStackedViewport(), restoreTargetsRef.current);
  }

  async function runQueuedUndo(entryID: number) {
    let pendingToastID: string | undefined;
    await actionQueue.undo(entryID, {
      onBeforeServerUndo: () => {
        pendingToastID = showToast({ message: 'Undoing…', duration: 0 });
      },
      onRestored: (before) => {
        if (pendingToastID) closeToast(pendingToastID);
        if (!mountedRef.current) return;
        restoreUndoPoint(before, scopeKeyRef.current, isStackedViewport(), restoreTargetsRef.current);
      },
      onAlreadySuperseded: () => {
        if (pendingToastID) closeToast(pendingToastID);
        showToast({ message: 'That mail has moved again since, so there’s nothing to undo' });
      },
      onError: (error) => {
        showToast({
          id: pendingToastID,
          message: 'Couldn’t undo that',
          detail: error instanceof Error ? error.message : undefined,
          tone: 'error',
        });
      },
    });
  }

  /**
   * Archive, trash, snooze and the other moves open the next message in the
   * list, unread until the User acts on it. On a phone they go back to the
   * list instead: nothing opens there by itself.
   */
  function leaveRows(ids: string[], removeFromLiveVisible = true) {
    const live = liveTargetRef.current;
    const scope = currentScopeRef.current;
    const gone = new Set(ids);
    const availableRow = (row: ListRow) => !gone.has(row.id) && !actionQueue.isRowHiddenInScope(row.id, scope);
    let nextID: string | null = null;
    if (live.selectedMessageID && gone.has(live.selectedMessageID)) {
      const index = live.visibleRows.findIndex((row) => row.id === live.selectedMessageID);
      const next = isStackedViewport()
        ? undefined
        : live.visibleRows.slice(index + 1).find(availableRow) ??
          live.visibleRows.slice(0, Math.max(index, 0)).reverse().find(availableRow);
      nextID = next?.id ?? null;
      handleSelectMessage(nextID, true);
      if (live.pinnedMessageID && gone.has(live.pinnedMessageID)) setPinnedMessageID(null);
    }
    const remainingSelected = live.selectedRows.filter(availableRow);
    if (remainingSelected.length === 0) {
      if (nextID) rowSelection.setSingle(nextID);
      else rowSelection.clear();
    } else {
      for (const id of ids) rowSelection.deselect(id);
    }

    const nextVisibleRows = removeFromLiveVisible
      ? live.visibleRows.filter(availableRow)
      : live.visibleRows;
    const nextOpenID =
      live.selectedMessageID && gone.has(live.selectedMessageID)
        ? nextID
        : live.selectedMessageID;
    const nextPinnedID =
      live.pinnedMessageID && gone.has(live.pinnedMessageID) ? null : live.pinnedMessageID;
    const nextSelectedRow = nextOpenID
      ? nextVisibleRows.find((row) => row.id === nextOpenID) ?? null
      : null;
    const nextSelectedRows =
      remainingSelected.length === 0
        ? (nextSelectedRow ? [nextSelectedRow] : [])
        : remainingSelected;
    liveTargetRef.current = {
      ...live,
      visibleRows: nextVisibleRows,
      selectedMessageID: nextOpenID,
      pinnedMessageID: nextPinnedID,
      selectedRow: nextSelectedRow,
      selectedRows: nextSelectedRows,
      selectedSummary:
        nextSelectedRow ??
        (nextOpenID !== null && nextOpenID === nextPinnedID ? { id: nextOpenID } : null),
      selecting: nextSelectedRows.length >= 2 || (live.touchMode && nextSelectedRows.length > 0),
    };
  }

  function enqueueQueuedMove(params: {
    action: QueuedMoveAction;
    rows: ListRow[];
    request: MailActionRequest;
    keepInActiveList: boolean;
    removesFromViews: boolean;
    destinationFolderRole?: string;
    destinationLabel?: string;
    sourceScopeKey: string;
    before: UndoPoint;
    undoable: boolean;
  }) {
    const optimisticNotice = formatOptimisticMailMoveToast(
      params.action,
      params.rows,
      params.destinationLabel,
    );
    let entryID = 0;
    const toastID = showToast({
      message: optimisticNotice.message,
      titleParts: optimisticNotice.titleParts,
      action: params.undoable
        ? {
            label: 'Undo',
            run: () => {
              if (entryID > 0) void runQueuedUndo(entryID);
            },
          }
        : undefined,
    });

    const entry = actionQueue.enqueue({
      action: params.action,
      rows: params.rows,
      request: params.request,
      keepInActiveList: params.keepInActiveList,
      removesFromViews: params.removesFromViews,
      destinationFolderRole: params.destinationFolderRole,
      destinationLabel: params.destinationLabel,
      sourceScopeKey: params.sourceScopeKey,
      before: params.before,
      toastID,
      onSucceeded: (doneEntry, result) => {
        if (result.moved.length === 0) {
          closeToast(doneEntry.toastID);
          return;
        }
        const serverFromSnoozed = result.moved.some(
          (m) => foldersRef.current.find((f) => f.id === m.from_folder_id)?.role === 'snoozed',
        );
        const serverNotice = formatMailMoveToast(
          doneEntry.action,
          doneEntry.rows,
          result.moved,
          doneEntry.destinationLabel,
        );
        if (
          serverNotice.message !== optimisticNotice.message ||
          (serverFromSnoozed && params.undoable)
        ) {
          showToast({
            id: doneEntry.toastID,
            message: serverNotice.message,
            titleParts: serverNotice.titleParts,
            action:
              !serverFromSnoozed && params.undoable
                ? { label: 'Undo', run: () => void runQueuedUndo(doneEntry.id) }
                : undefined,
          });
        }
      },
      onFailed: (failedEntry, error) => {
        closeToast(failedEntry.toastID);
        if (
          mountedRef.current &&
          failedEntry.before.scopeKey === scopeKeyRef.current &&
          liveTargetRef.current.selectedMessageID === null &&
          !isStackedViewport() &&
          failedEntry.before.open
        ) {
          restoreUndoPoint(failedEntry.before, scopeKeyRef.current, false, restoreTargetsRef.current);
        }
        const failureNotice = formatMailMoveFailureToast(
          failedEntry.action,
          failedEntry.rows,
          failedEntry.destinationLabel,
        );
        showToast({
          tone: 'error',
          message: failureNotice.message,
          titleParts: failureNotice.titleParts,
          detail: error instanceof Error ? error.message : undefined,
          action: {
            label: 'Retry',
            run: () => {
              const retryIDs = [...failedEntry.rowIDs];
              const sameScope = mountedRef.current && scopeKeyRef.current === failedEntry.before.scopeKey;
              const retryBefore = sameScope ? undoPoint(retryIDs) : failedEntry.before;
              if (sameScope && !failedEntry.keepInActiveList) {
                leaveRows(retryIDs);
              }
              enqueueQueuedMove({
                action: failedEntry.action,
                rows: [...failedEntry.rows],
                request: failedEntry.request,
                keepInActiveList: failedEntry.keepInActiveList,
                removesFromViews: failedEntry.removesFromViews,
                destinationFolderRole: failedEntry.destinationFolderRole,
                destinationLabel: failedEntry.destinationLabel,
                sourceScopeKey: failedEntry.sourceScopeKey,
                before: retryBefore,
                undoable: params.undoable,
              });
            },
          },
        });
      },
    });
    entryID = entry.id;
  }

  function runAction(
    action: MailMessageAction,
    rows: ListRow[] = actionTargets(),
    allowed: ReadonlySet<MailMessageAction> = rows.length === 1 && rows[0]?.id === liveTargetRef.current.selectedSummary?.id && !liveTargetRef.current.selecting
      ? readerActions
      : allowedActionsForRows(rows),
    destinationFolderID?: string,
    confirmed = false,
  ) {
    // A move to a folder the User chose goes through the same action and job.
    if (rows.length === 0 || (action === 'move' ? !destinationFolderID : !allowed.has(action))) return;
    // Deleting for good can't be undone, so it asks first.
    if (action === 'delete' && !confirmed) {
      setConfirmDelete({ rows, allowed });
      return;
    }
    // Archiving in an account without a selectable Archive folder offers to create it first.
    if (action === 'archive' && !confirmed && foldersRef.current.length > 0) {
      const missingAccountIDs = [
        ...new Set(
          rows
            .map((row) => row.accountID)
            .filter((acctID) => {
              if (!acctID) return false;
              const acctFolders = foldersRef.current.filter((f) => f.account_id === acctID);
              // Only prompt once this account's folders have synced.
              return acctFolders.length > 0 && !acctFolders.some((f) => f.role === 'archive' && f.selectable);
            }),
        ),
      ];
      if (missingAccountIDs.length > 0) {
        setConfirmCreateArchive({ rows, allowed, missingAccountIDs });
        return;
      }
    }
    const scope = currentScopeRef.current;
    const effectiveRows = isQueuedMoveAction(action)
      ? rows.filter((row) => !actionQueue.isRowHiddenInScope(row.id, scope))
      : rows;
    if (effectiveRows.length === 0) return;

    const ids = effectiveRows.map((row) => row.id);
    const before = undoPoint(ids);
    const destination = action === 'move' ? foldersRef.current.find((f) => f.id === destinationFolderID) : undefined;
    const destinationFolderRole = destination ? (destination.role ?? '') : undefined;
    const movesToTrashOrSpam =
      action === 'move' && (destinationFolderRole === 'trash' || destinationFolderRole === 'spam');
    const staysInMailView =
      selection.kind === 'mail_view' &&
      mailViewKeepsMovedRows(
        selection.id,
        action,
        destination,
        mailRules.data?.find((r) => r.id === selection.id)?.actions,
      );
    const staysInMixedList =
      !searchActive &&
      ((selection.kind === 'unified' &&
        (selection.id === 'all_mail' || selection.id === 'flagged') &&
        action === 'move_to_inbox') ||
        staysInMailView);
    const viewParam = !searchActive
      ? selection.kind === 'unified'
        ? selection.id
        : selection.kind === 'mail_view'
          ? 'all_mail'
          : undefined
      : undefined;
    const folderIDParam = !searchActive && selection.kind === 'folder' ? selection.id : undefined;
    const mailViewIDParam = !searchActive && selection.kind === 'mail_view' ? selection.id : undefined;
    const keepInActiveList = mailViewIDParam
      ? Boolean(staysInMailView)
      : (action === 'archive' ||
          action === 'move_to_inbox' ||
          (action === 'move' && !movesToTrashOrSpam)) &&
        (viewParam === 'all_mail' || viewParam === 'flagged');
    const removesFromViews =
      action === 'trash' ||
      action === 'spam' ||
      action === 'delete' ||
      movesToTrashOrSpam ||
      Boolean(mailViewIDParam);
    const request: MailActionRequest = {
      action,
      rowIDs: ids,
      folderID: folderIDParam,
      view: viewParam,
      mailViewID: mailViewIDParam,
      staysInMailView,
      destinationFolderID,
    };

    if (movingActions.has(action)) {
      if (staysInMixedList) {
        if (liveTargetRef.current.selecting) rowSelection.clear();
      } else {
        leaveRows(ids, !keepInActiveList);
      }
    }

    if (isQueuedMoveAction(action)) {
      const fromSnoozed =
        actionScopeRole === 'snoozed' ||
        effectiveRows.some((row) => row.folderRole === 'snoozed');
      enqueueQueuedMove({
        action,
        rows: effectiveRows,
        request,
        keepInActiveList,
        removesFromViews,
        destinationFolderRole,
        destinationLabel: destination ? folderLabel(destination) : undefined,
        sourceScopeKey: scope.scopeKey,
        before,
        undoable: !fromSnoozed,
      });
      return;
    }

    mailAction.mutateAsync(request).then((result) => {
      if (action === 'delete' || !movingActions.has(action)) return;
      offerUndo(
        result.moved,
        before,
        formatMailMoveToast(action, effectiveRows, result.moved, destination ? folderLabel(destination) : undefined),
      );
    }, () => {});
  }

  // Snooze: the rows leave the list now and come back to the Inbox at the chosen time.
  const mailSnooze = useMailSnooze(userID);
  const mailUnsnooze = useMailUnsnooze(userID);
  const bulkSnoozeRef = useRef<SnoozeMenuHandle>(null);
  const readerSnoozeRef = useRef<SnoozeMenuHandle>(null);
  const inSnoozed = actionScopeRole === 'snoozed';

  function canSnooze(rows: ListRow[]) {
    return rows.length > 0 && rows.every((row) => snoozeAllowed(row.folderRole ?? actionScopeRole));
  }

  function runSnooze(rows: ListRow[], wakeAt: Date) {
    if (!canSnooze(rows)) return;
    const ids = rows.map((row) => row.id);
    // Mail already snoozed only gets a new time, so it stays in the list.
    const before = undoPoint(ids);
    if (!rows.every((row) => (row.folderRole ?? actionScopeRole) === 'snoozed')) leaveRows(ids);
    mailSnooze.mutateAsync({
      rowIDs: ids,
      wakeAt,
      folderID: !searchActive && selection.kind === 'folder' ? selection.id : undefined,
      view: !searchActive
        ? selection.kind === 'unified'
          ? selection.id
          : selection.kind === 'mail_view'
            ? 'all_mail'
            : undefined
        : undefined,
    }).then((result) => {
      // Waking a conversation wakes all of it, so Undo is offered only when
      // none of it was snoozed already.
      const moved = new Set(result.moved.map((m) => m.message_id));
      const undoable = result.snoozed.every((id) => moved.has(id));
      offerUndo(result.moved, before, formatMailMoveToast('snooze', rows, result.moved, formatWakeAt(wakeAt, zone)), {
        snoozed: true,
        undoable,
      });
    }, () => {});
  }

  function runUnsnooze(rows: ListRow[]) {
    const ids = rows.map((row) => row.id);
    leaveRows(ids);
    mailUnsnooze.mutate(ids);
  }

  function snoozeMenu(variant: 'icon' | 'toolbar', rows: ListRow[]) {
    if (!canSnooze(rows)) return null;
    return (
      <SnoozeMenu
        ref={variant === 'icon' ? bulkSnoozeRef : readerSnoozeRef}
        variant={variant}
        shortcut={shortcutBindings['mail.snooze']}
        zone={zone}
        snoozedUntil={rows.length === 1 ? rows[0]?.snoozedUntil : undefined}
        canUnsnooze={inSnoozed}
        pending={mailSnooze.isPending || mailUnsnooze.isPending}
        onSnooze={(wakeAt) => runSnooze(rows, wakeAt)}
        onUnsnooze={() => runUnsnooze(rows)}
      />
    );
  }

  function openMovePicker() {
    const rows = actionTargets();
    if (rows.length > 0) setMoveRows(rows);
  }

  function canEditMailViews(rows: readonly ListRow[]): boolean {
    if (rows.length === 0) return false;
    // Rows listed in a Mail View are in its folder scope, which for a
    // Rule-backed view can include the rule's own folder; the server checks.
    const inMailView = !searchActive && selection.kind === 'mail_view';
    return rows.every((row) => {
      if (row.id.startsWith('drf_')) return false;
      if (inMailView) return true;
      const role =
        row.folderRole ??
        (row.id === activeMessage?.id ? activeMessageFolderRole : undefined) ??
        actionScopeRole;
      return isFolderRoleEligibleForMailViews(role);
    });
  }

  function openViewsPicker(rows: ListRow[] = actionTargets()) {
    if (canEditMailViews(rows)) setViewsPickerRows(rows);
  }

  async function runUndoMailViewOverride(
    view: Pick<MailViewResource, 'id' | 'name'>,
    previous: readonly MailViewOverridePreviousState[],
    before: UndoPoint,
    senderFeedback?: readonly MailPurchaseSenderFeedbackPreviousState[],
  ) {
    if (previous.length === 0) return;
    const pending = showToast({ message: 'Undoing…', duration: 0 });
    try {
      await undoViewOverride.mutateAsync({ viewID: view.id, items: previous, senderFeedback });
    } catch (error) {
      showToast({
        id: pending,
        message: 'Couldn’t undo that',
        detail: error instanceof Error ? error.message : undefined,
        tone: 'error',
      });
      return;
    }
    closeToast(pending);
    restoreUndoPoint(before, scopeKeyRef.current, isStackedViewport(), {
      clearSelection: rowSelection.clear,
      enterTouchMode: rowSelection.enterTouchMode,
      toggleSelection: (id) => rowSelection.select(id, 'toggle'),
      setSingleSelection: rowSelection.setSingle,
      openPassively: (id) => handleSelectMessage(id, true),
    });
  }

  function runMailViewOverride(
    view: Pick<MailViewResource, 'id' | 'name'>,
    action: MailViewOverrideAction,
    rows: ListRow[] = actionTargets(),
  ) {
    if (!canEditMailViews(rows)) return;
    const ids = rows.map((row) => row.id);
    const before = undoPoint(ids);
    const leavesCurrentView =
      action === 'manual_remove' &&
      !searchActive &&
      selection.kind === 'mail_view' &&
      selection.id === view.id;
    if (leavesCurrentView) {
      leaveRows(ids);
    } else if (selecting) {
      rowSelection.clear();
    }
    const noun = rows.every((r) => r.id.startsWith('thr_')) ? 'conversation' : 'message';
    const countLabel = rows.length === 1 ? '' : ` ${rows.length} ${noun}s`;
    applyViewOverride
      .mutateAsync({ viewID: view.id, action, rowIDs: ids })
      .then((result) => {
        const message =
          action === 'manual_remove'
            ? `Removed${countLabel} from ${view.name}`
            : action === 'manual_add'
              ? `Added${countLabel} to ${view.name}`
              : `Reset ${view.name} override`;
        if (result.previous.length > 0) {
          showToast({
            message,
            action: {
              label: 'Undo',
              run: () => void runUndoMailViewOverride(view, result.previous, before, result.sender_feedback_previous ?? undefined),
            },
          });
        } else {
          showToast({ message });
        }
      })
      .catch((error) => {
        if (error instanceof MailViewOverridePartialError && error.partialPrevious.length > 0) {
          showToast({
            tone: 'error',
            message: `Only part of ${view.name} was updated`,
            detail: error.message,
            action: {
              label: 'Undo',
              run: () => void runUndoMailViewOverride(view, error.partialPrevious, before, error.partialSenderFeedback),
            },
          });
          return;
        }
        showToast({
          tone: 'error',
          message: `Couldn’t update ${view.name}`,
          detail: error instanceof Error ? error.message : undefined,
        });
      });
  }

  function startMailDrag(e: DragEvent, row: ListRow) {
    const rows = resolveDraggedMailRows(row, rowSelection.isSelected(row.id), selectedRows);
    e.dataTransfer.effectAllowed = 'copyMove';
    e.dataTransfer.setData(MAIL_ROWS_DRAG_TYPE, rows.map((r) => r.id).join(','));
    e.dataTransfer.setData('text/plain', rows.length === 1 ? row.subject || '(No subject)' : `${rows.length} messages`);
    dragRowsRef.current = rows;
    setDragRows(rows);
  }

  function clearMailDrag() {
    dragRowsRef.current = null;
    setDragRows(null);
  }

  function allowedActionsForDrag(rows: ListRow[]): ReadonlySet<MailMessageAction> {
    if (rows.length === 1 && rows[0]?.id === selectedSummary?.id && !selecting && !readingConversation) {
      return readerActions;
    }
    return allowedActionsForRows(rows);
  }

  function currentDragContext(): MailDragContext {
    const rows = dragRowsRef.current ?? dragRows ?? [];
    return {
      rows,
      fromFolderID: !searchActive && selection.kind === 'folder' ? selection.id : undefined,
      fromFolderRole: !searchActive && selection.kind === 'folder' ? selectedFolderRole : undefined,
      fromUnifiedView: !searchActive
        ? selection.kind === 'scheduled'
          ? 'scheduled'
          : selection.kind === 'follow_ups'
            ? 'follow_ups'
            : selection.kind === 'unified'
              ? selection.id
              : undefined
        : undefined,
      fromMailViewID: !searchActive && selection.kind === 'mail_view' ? selection.id : undefined,
      fromSearch: searchActive,
      allowedActions: allowedActionsForDrag(rows),
    };
  }

  function applyDropVerdict(verdict: MailDropVerdict) {
    const rows = dragRowsRef.current ?? dragRows;
    clearMailDrag();
    if (!rows || rows.length === 0 || verdict.status === 'noop') return;
    if (verdict.status === 'invalid') {
      showToast({ tone: 'error', message: verdict.message, detail: verdict.detail });
      return;
    }
    if (verdict.action === 'move') {
      runAction('move', rows, undefined, verdict.folder.id);
    } else if (verdict.action === 'view_add') {
      runMailViewOverride(verdict.view, 'manual_add', rows);
    } else {
      runAction(verdict.action, rows, allowedActionsForDrag(rows));
    }
  }

  async function confirmCreateArchiveAndRun() {
    if (!confirmCreateArchive || createArchivePending) return;
    setCreateArchivePending(true);
    try {
      const { rows, allowed, missingAccountIDs } = confirmCreateArchive;
      for (const accountID of missingAccountIDs) {
        let targetFolder = foldersRef.current.find(
          (f) =>
            f.account_id === accountID &&
            !f.parent_id &&
            f.selectable &&
            f.display_name.trim().toLowerCase() === 'archive',
        );
        if (!targetFolder) {
          targetFolder = requireData(
            await apiClient.POST('/api/v1/mail/folders', {
              body: { account_id: accountID, name: 'Archive' },
            }),
          );
        }
        const rolesData = requireData(
          await apiClient.GET('/api/v1/mail/accounts/{id}/folder-roles', {
            params: { path: { id: accountID } },
          }),
        );
        const existingOverrides = (rolesData.items ?? [])
          .filter((item) => item.overridden && item.role !== 'archive')
          .map((item) => ({
            role: item.role,
            folder_id: item.folder_id ?? '',
          }));
        const updatedRoles = requireData(
          await apiClient.PUT('/api/v1/mail/accounts/{id}/folder-roles', {
            params: { path: { id: accountID } },
            body: {
              overrides: [
                ...existingOverrides,
                { role: 'archive' as const, folder_id: targetFolder.id },
              ],
            },
          }),
        );
        queryClient.setQueryData(mailFolderRolesKey(userID, accountID), updatedRoles.items ?? []);
      }
      await queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) });
      setConfirmCreateArchive(null);
      runAction('archive', rows, allowed, undefined, true);
    } catch (err) {
      showToast({
        tone: 'error',
        message: 'Could not create Archive folder',
        detail: err instanceof Error ? err.message : undefined,
      });
      setConfirmCreateArchive(null);
    } finally {
      setCreateArchivePending(false);
    }
  }

  const actionError = mailAction.error ?? mailSnooze.error ?? mailUnsnooze.error;
  const anyActionPending =
    mailAction.isPending ||
    mailSnooze.isPending ||
    mailUnsnooze.isPending ||
    applyViewOverride.isPending ||
    undoViewOverride.isPending;

  return {
    actionScopeRole,
    selectedRow,
    readerActions,
    bulkActions,
    allowedActionsForRows,
    actionTargets,
    runAction,
    mailActionPending: mailAction.isPending,
    anyActionPending,
    actionError,
    confirmDelete,
    setConfirmDelete,
    confirmCreateArchive,
    setConfirmCreateArchive,
    createArchivePending,
    confirmCreateArchiveAndRun,
    moveRows,
    setMoveRows,
    openMovePicker,
    viewsPickerRows,
    setViewsPickerRows,
    canEditMailViews,
    openViewsPicker,
    runMailViewOverride,
    snoozeRows,
    setSnoozeRows,
    bulkSnoozeRef,
    readerSnoozeRef,
    inSnoozed,
    canSnooze,
    runSnooze,
    runUnsnooze,
    snoozeMenu,
    dragging: dragRows !== null,
    dragRowIDs,
    startMailDrag,
    clearMailDrag,
    currentDragContext,
    applyDropVerdict,
  };
}

export type MailTriageController = ReturnType<typeof useMailTriage>;
