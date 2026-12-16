import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef, useState, type DragEvent } from 'react';
import type { SelectionController } from '../components/selection';
import { closeToast, showToast } from '../components/ui/toast';
import { useMailRules, type MailFolder, type MailMessageDetail } from './api';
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
import { movingActions, useMailAction, type MailMessageAction } from './triage-api';
import { claimMoves, formatMailMoveToast, restoreUndoPoint, stillUndoable, undoMoves, type MailMoveToast, type MovedMessage } from './undo';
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
  const [confirmDelete, setConfirmDelete] = useState<ConfirmDeleteState | null>(null);
  // The list on screen now, so an Undo that comes later restores the selection
  // and the open message only to the list they were in.
  const scopeKeyRef = useRef(selectionScopeKey);
  scopeKeyRef.current = selectionScopeKey;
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

  /** The selected rows, or the open row when nothing is selected. */
  function actionTargets(): ListRow[] {
    if (selectedRows.length > 0) return selectedRows;
    if (selectedRow) return [selectedRow];
    if (selectedSummary && activeMessage && activeMessage.id === selectedSummary.id) {
      return [messageRow(activeMessage)];
    }
    return [];
  }

  function undoPoint(ids: string[]): UndoPoint {
    return {
      scopeKey: selectionScopeKey,
      open: selectedMessageID && ids.includes(selectedMessageID) ? selectedMessageID : null,
      selected: selectedRows.map((row) => row.id),
      touchMode: rowSelection.touchMode,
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
    const fromSnoozed = moved.some((m) => folders.find((f) => f.id === m.from_folder_id)?.role === 'snoozed');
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
    restoreUndoPoint(before, scopeKeyRef.current, isStackedViewport(), {
      clearSelection: rowSelection.clear,
      enterTouchMode: rowSelection.enterTouchMode,
      toggleSelection: (id) => rowSelection.select(id, 'toggle'),
      setSingleSelection: rowSelection.setSingle,
      openPassively: (id) => handleSelectMessage(id, true),
    });
  }

  /**
   * Archive, trash, snooze and the other moves open the next message in the
   * list, unread until the User acts on it. On a phone they go back to the
   * list instead: nothing opens there by itself.
   */
  function leaveRows(ids: string[]) {
    const gone = new Set(ids);
    let nextID: string | null = null;
    if (selectedMessageID && gone.has(selectedMessageID)) {
      const index = visibleRows.findIndex((row) => row.id === selectedMessageID);
      const next = isStackedViewport()
        ? undefined
        : visibleRows.slice(index + 1).find((row) => !gone.has(row.id)) ??
          visibleRows.slice(0, Math.max(index, 0)).reverse().find((row) => !gone.has(row.id));
      nextID = next?.id ?? null;
      handleSelectMessage(nextID, true);
      if (pinnedMessageID && gone.has(pinnedMessageID)) setPinnedMessageID(null);
    }
    const remainingSelected = selectedRows.filter((row) => !gone.has(row.id));
    if (remainingSelected.length === 0) {
      if (nextID) rowSelection.setSingle(nextID);
      else rowSelection.clear();
    } else {
      for (const id of ids) rowSelection.deselect(id);
    }
  }

  function runAction(
    action: MailMessageAction,
    rows: ListRow[] = actionTargets(),
    allowed: ReadonlySet<MailMessageAction> = rows.length === 1 && rows[0]?.id === selectedSummary?.id && !selecting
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
    const ids = rows.map((row) => row.id);
    const before = undoPoint(ids);
    const destination = action === 'move' ? folders.find((f) => f.id === destinationFolderID) : undefined;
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
    if (movingActions.has(action)) {
      if (staysInMixedList) {
        if (selecting) rowSelection.clear();
      } else {
        leaveRows(ids);
      }
    }
    mailAction.mutateAsync({
      action,
      rowIDs: ids,
      folderID: !searchActive && selection.kind === 'folder' ? selection.id : undefined,
      view: !searchActive
        ? selection.kind === 'unified'
          ? selection.id
          : selection.kind === 'mail_view'
            ? 'all_mail'
            : undefined
        : undefined,
      mailViewID: !searchActive && selection.kind === 'mail_view' ? selection.id : undefined,
      staysInMailView,
      destinationFolderID,
    }).then((result) => {
      if (action === 'delete' || !movingActions.has(action)) return;
      const destination = action === 'move' ? folders.find((f) => f.id === destinationFolderID) : undefined;
      offerUndo(
        result.moved,
        before,
        formatMailMoveToast(action, rows, result.moved, destination ? folderLabel(destination) : undefined),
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
