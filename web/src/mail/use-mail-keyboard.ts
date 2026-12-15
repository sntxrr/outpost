import { useEffect, useMemo, useRef, type RefObject } from 'react';
import type { SelectionController } from '../components/selection';
import { useFixedKeys, type FixedKeyResult } from '../shortcuts/fixed-keys';
import { configuredShortcuts, type ShortcutActionId } from '../shortcuts/registry';
import { useShortcuts } from '../shortcuts/use-shortcuts';
import type { FollowUpControlHandle } from './follow-up-control';
import type { ListRow } from './mail-list-rows';
import type { ShortcutBindings } from './thread-bar';
import type { MailReadingController } from './use-mail-reading';
import type { MailTriageController } from './use-mail-triage';
import type { MailViewData } from './use-mail-view-data';

const MAIL_KEY_BLOCK_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="menu"]',
  '[role="dialog"]',
  'dialog[open]',
  '[popover]:popover-open',
  '[data-workbench]',
  '.compose-sheet',
  '.mail-composer-mount',
  '.mail-reading-pane',
].join(', ');

function isMailListKeyContext(target: EventTarget | null): boolean {
  if (!target || !(target instanceof Element)) return true;
  return !target.closest(MAIL_KEY_BLOCK_SELECTOR);
}

function hasOpenOverlay(): boolean {
  if (document.querySelector('[popover]:popover-open, dialog[open]')) return true;
  for (const el of document.querySelectorAll<HTMLElement>('[role="menu"], [role="listbox"]')) {
    if (el.checkVisibility()) return true;
  }
  return false;
}

const TRIAGE_SHORTCUT_IDS = new Set<ShortcutActionId>([
  'mail.next',
  'mail.previous',
  'mail.archive',
  'mail.trash',
  'mail.flag',
  'mail.toggleRead',
  'mail.select',
  'mail.move',
  'mail.snooze',
  'mail.views',
  'mail.followUp',
]);

export function useMailShortcutBindings(shortcuts: Record<string, string> | undefined): ShortcutBindings {
  return useMemo<ShortcutBindings>(
    () => Object.fromEntries(configuredShortcuts(shortcuts).map(({ id, binding }) => [id, binding])),
    [shortcuts],
  );
}

interface UseMailKeyboardOptions {
  listKeyActive: boolean;
  shortcutsDisabled: boolean;
  listPaneRef: RefObject<HTMLElement | null>;
  view: MailViewData;
  rowSelection: SelectionController<ListRow>;
  reading: MailReadingController;
  triage: MailTriageController;
  conversationToggleReadRef: RefObject<(() => void) | null>;
  followUpControlRef: RefObject<FollowUpControlHandle | null>;
  onOpenFollowUpForRow: (row: ListRow) => void;
  openRowFromList: (row: ListRow) => void;
}

export function useMailKeyboard({
  listKeyActive,
  shortcutsDisabled,
  listPaneRef,
  view,
  rowSelection,
  reading,
  triage,
  conversationToggleReadRef,
  followUpControlRef,
  onOpenFollowUpForRow,
  openRowFromList,
}: UseMailKeyboardOptions) {
  const { visibleRows, selectableRows, selectableRowsByID, grouping } = view;
  const searchActive = view.search.active;
  const selectedRows = rowSelection.selectedItems;
  const selecting = rowSelection.bulkActive;
  const { selectedMessageID, selectedSummary, readingConversation, activeMessage } = reading;
  const { selectedRow, bulkSnoozeRef, readerSnoozeRef } = triage;

  function focusListRow(id: string) {
    const rowEl = listPaneRef.current?.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(id)}"]`);
    if (!rowEl) return;
    rowEl.querySelector<HTMLElement>('.mail-message-row')?.focus({ preventScroll: true });
    rowEl.scrollIntoView({ block: 'nearest' });
  }

  function moveOpenRow(step: 1 | -1) {
    if (visibleRows.length === 0) return;
    const index = visibleRows.findIndex((row) => row.id === selectedMessageID);
    const target = index < 0 ? visibleRows[0] : visibleRows[index + step];
    if (!target) return;
    reading.handleSelectMessage(target.id, true);
    if (!selecting && !target.id.startsWith('drf_')) rowSelection.setSingle(target.id);
    requestAnimationFrame(() => focusListRow(target.id));
  }

  function handleMailListKey(
    event: KeyboardEvent,
    targetEl: HTMLElement | null,
    fromShortcutCard = false,
  ): FixedKeyResult {
    if (!listKeyActive || visibleRows.length === 0) return false;
    if (!isMailListKeyContext(targetEl)) return false;

    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      const focusedID = targetEl?.closest<HTMLElement>('[data-row-id]')?.dataset.rowId;
      const currentID = focusedID ?? selectedMessageID ?? rowSelection.anchor;
      const currentIndex = currentID ? visibleRows.findIndex((row) => row.id === currentID) : -1;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const nextIndex =
        currentIndex < 0 ? 0 : Math.max(0, Math.min(visibleRows.length - 1, currentIndex + step));
      const targetRow = visibleRows[nextIndex];
      if (!targetRow) return 'keep-focus';

      if (event.shiftKey) {
        if (!targetRow.id.startsWith('drf_')) rowSelection.select(targetRow.id, 'range');
      } else if (targetRow.id.startsWith('drf_')) {
        openRowFromList(targetRow);
      } else if (
        targetRow.id !== selectedMessageID ||
        !rowSelection.isSelected(targetRow.id) ||
        rowSelection.count !== 1
      ) {
        rowSelection.select(targetRow.id, 'replace');
      }
      focusListRow(targetRow.id);
      return 'keep-focus';
    }

    if (
      event.key.toLowerCase() === 'a' &&
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey
    ) {
      if (selectableRows.length === 0) return false;
      event.preventDefault();
      rowSelection.selectAll(true);
      return 'restore-focus';
    }

    if (
      fromShortcutCard &&
      event.key === 'Enter' &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey
    ) {
      const focusedID = targetEl?.closest<HTMLElement>('[data-row-id]')?.dataset.rowId;
      const targetRow =
        (focusedID ? visibleRows.find((row) => row.id === focusedID) : undefined) ??
        selectedRows[0] ??
        selectedRow ??
        visibleRows[0];
      if (!targetRow) return false;
      event.preventDefault();
      if (targetRow.id.startsWith('drf_')) openRowFromList(targetRow);
      else rowSelection.select(targetRow.id, 'replace');
      focusListRow(targetRow.id);
      return 'keep-focus';
    }

    return false;
  }

  useFixedKeys('Email', (event, { opener }) => handleMailListKey(event, opener, true), listKeyActive);

  const listKeyHandlerRef = useRef({
    handleMailListKey,
    clearSelection: rowSelection.clear,
    canClearOnEscape: rowSelection.bulkActive || rowSelection.touchMode,
  });
  listKeyHandlerRef.current = {
    handleMailListKey,
    clearSelection: rowSelection.clear,
    canClearOnEscape: rowSelection.bulkActive || rowSelection.touchMode,
  };

  useEffect(() => {
    if (!listKeyActive) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return;
      const targetEl = event.target instanceof HTMLElement ? event.target : null;
      if (
        event.key === 'Escape' &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        listKeyHandlerRef.current.canClearOnEscape &&
        isMailListKeyContext(targetEl) &&
        !hasOpenOverlay()
      ) {
        event.preventDefault();
        listKeyHandlerRef.current.clearSelection();
        return;
      }
      listKeyHandlerRef.current.handleMailListKey(event, targetEl, false);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [listKeyActive]);

  const emailShortcuts = useMemo(
    () => configuredShortcuts(view.shortcuts).filter(({ id }) => TRIAGE_SHORTCUT_IDS.has(id)),
    [view.shortcuts],
  );

  useShortcuts((action: ShortcutActionId) => {
    const active = document.activeElement;
    if (active instanceof Element && active.closest('[data-workbench], .compose-sheet, .mail-composer-mount')) return;
    if (
      action === 'mail.trash' &&
      (!active || active === document.body || active === document.documentElement) &&
      document.querySelector('.compose-sheet:not([data-view="minimized"])')
    ) {
      return;
    }
    if (view.followUpsOpen && action !== 'mail.followUp') return;
    const rows = triage.actionTargets();
    switch (action) {
      case 'mail.next': moveOpenRow(1); break;
      case 'mail.previous': moveOpenRow(-1); break;
      case 'mail.archive': triage.runAction('archive', rows); break;
      case 'mail.trash': {
        if (!searchActive && (view.selectedFolderRole === 'trash' || view.selectedFolderRole === 'spam')) break;
        const activeFolderRole = activeMessage
          ? view.folders.find((f) => f.id === activeMessage.folder_id)?.role
          : undefined;
        const trashableRows = rows.filter((row) => {
          const role = row.folderRole ?? (row.id === activeMessage?.id ? activeFolderRole : undefined);
          return role !== 'trash' && role !== 'spam';
        });
        if (trashableRows.length > 0) triage.runAction('trash', trashableRows);
        break;
      }
      case 'mail.flag': triage.runAction(rows.every((row) => row.isFlagged) ? 'unflag' : 'flag', rows); break;
      case 'mail.toggleRead': {
        const isOpenSingle =
          !selecting &&
          (selectedRows.length === 0 || (selectedRows.length === 1 && selectedRows[0]?.id === selectedSummary?.id));
        if (isOpenSingle && readingConversation && conversationToggleReadRef.current) conversationToggleReadRef.current();
        else if (isOpenSingle && (!grouping || searchActive) && activeMessage) reading.handleToggleRead();
        else triage.runAction(rows.some((row) => !row.isRead) ? 'mark_read' : 'mark_unread', rows);
        break;
      }
      case 'mail.select': {
        const focusedID = document.activeElement instanceof Element
          ? document.activeElement.closest<HTMLElement>('[data-row-id]')?.dataset.rowId
          : undefined;
        const targetID = focusedID ?? selectedRow?.id ?? rowSelection.anchor;
        if (targetID && selectableRowsByID.has(targetID)) rowSelection.select(targetID, 'toggle');
        break;
      }
      case 'mail.move': triage.openMovePicker(); break;
      case 'mail.views': triage.openViewsPicker(rows); break;
      case 'mail.snooze':
        if (selecting) bulkSnoozeRef.current?.open();
        else if (readerSnoozeRef.current && (selectedRows.length === 0 || selectedRows[0]?.id === selectedSummary?.id)) {
          readerSnoozeRef.current.open();
        } else if (triage.canSnooze(rows)) {
          triage.setSnoozeRows(rows);
        }
        break;
      case 'mail.followUp': {
        if (selecting) break;
        const targetsOpenReader =
          selectedSummary !== null &&
          (selectedRows.length === 0 || (selectedRows.length === 1 && selectedRows[0]?.id === selectedSummary.id));
        if (targetsOpenReader) {
          followUpControlRef.current?.open();
          break;
        }
        if (view.followUpsOpen || rows.length !== 1) break;
        onOpenFollowUpForRow(rows[0]!);
        break;
      }
    }
  }, shortcutsDisabled, emailShortcuts);
}
