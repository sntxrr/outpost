import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, FileText, Loader2, RefreshCw, Trash2, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { SelectionCount, useSelectionController } from '../../components/selection';
import { ConfirmDialog } from '../../components/ui/confirm-dialog';
import { ContextMenu, ContextMenuActionList, defineContextMenuActions } from '../../components/ui/context-menu';
import { IconButton } from '../../components/ui/icon-button';
import { ListEnd } from '../../components/ui/list-end';
import { useDateTimePreferences, type DateTimePrefsInput } from '../../lib/date-time';
import { PillarBar } from '../../shell/pillar-frame';
import { configuredShortcuts, type ShortcutActionId } from '../../shortcuts/registry';
import { useShortcuts } from '../../shortcuts/use-shortcuts';
import { mailFoldersKey, type MailAccount, type MailFolder } from '../api';
import { openDraft, useCompose } from '../compose/store';
import { formatAddressDisplay, formatShortDate } from '../format';
import { openRemoteDraft, useDiscardMailDrafts, useDraftsView, type DraftsViewItem } from './drafts';
import './drafts.css';

const DRAFTS_KEY_BLOCK_SELECTOR = [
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
].join(', ');

function isDraftsKeyContext(target: EventTarget | null): boolean {
  if (!target || !(target instanceof Element)) return true;
  return !target.closest(DRAFTS_KEY_BLOCK_SELECTOR);
}

function hasOpenOverlay(): boolean {
  if (
    document.querySelector(
      'dialog[open]:not(.compose-sheet), [role="dialog"]:not(.compose-sheet), [role="alertdialog"], [popover="auto"]:popover-open',
    )
  ) {
    return true;
  }
  for (const el of document.querySelectorAll<HTMLElement>('[role="menu"], [role="listbox"]')) {
    if (el.checkVisibility()) return true;
  }
  return false;
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.';
}

export interface DraftRowMenuTarget {
  pending: boolean;
  onOpen: () => void;
  onDiscard: () => void;
}

export const draftRowContextActions = defineContextMenuActions<DraftRowMenuTarget>([
  {
    id: 'open',
    label: 'Open draft',
    scope: 'single',
    onSelect: ({ target }) => target.onOpen(),
  },
  {
    id: 'discard',
    label: ({ count }) => (count > 1 ? `Discard ${count} drafts` : 'Discard'),
    scope: 'batch',
    tone: 'danger',
    separatorBefore: true,
    disabled: ({ target }) => target.pending,
    onSelect: ({ target }) => target.onDiscard(),
  },
]);

function DraftRow({
  item,
  account,
  showAccount,
  dateTimePrefs,
  opening,
  error,
  touchMode,
  itemProps,
  onToggle,
  onOpen,
}: {
  item: DraftsViewItem;
  account?: MailAccount;
  showAccount: boolean;
  dateTimePrefs: DateTimePrefsInput;
  opening: boolean;
  error?: string;
  touchMode: boolean;
  itemProps: ReturnType<typeof useSelectionController<DraftsViewItem>>['getItemProps'] extends (arg: DraftsViewItem) => infer R ? R : never;
  onToggle: (id: string) => void;
  onOpen: (item: DraftsViewItem) => void;
}) {
  const to = (item.to ?? []).map((a) => formatAddressDisplay(a)).join(', ');
  return (
    <li
      className="drafts-row"
      data-testid="mail-draft-row"
      data-row-id={item.id}
      data-kind={item.kind}
      {...itemProps}
    >
      <button
        type="button"
        className="drafts-row-button"
        data-selection-row=""
        disabled={opening}
        onClick={() => {
          // Mouse and touch clicks are handled in capture by selection.getItemProps;
          // keyboard Enter/Space arrives here with detail === 0.
          if (touchMode) onToggle(item.id);
          else onOpen(item);
        }}
      >
        <span className="drafts-row-top">
          {showAccount && account && (
            <span className="mail-account-dot" style={{ background: account.color }} title={account.name} aria-hidden="true" />
          )}
          <span className="drafts-row-to">{to ? `To ${to}` : 'No recipients'}</span>
          <time className="drafts-row-date" dateTime={item.date}>{formatShortDate(item.date, dateTimePrefs)}</time>
        </span>
        <span className="drafts-row-subject">{item.subject || '(no subject)'}</span>
        {(error || item.snippet) && (
          <span className="drafts-row-snippet" data-error={error ? '' : undefined}>
            {opening ? <Loader2 size={12} className="outbox-spin" aria-hidden="true" /> : null}
            {error ?? item.snippet}
          </span>
        )}
      </button>
    </li>
  );
}

// The Drafts view fills the work surface in place of the list and reader:
// every unsent draft, whether Outpost stored it or another mail app left it
// in the provider's Drafts folder. Opening one continues it in the composer.
const DRAFTS_NAV_SHORTCUT_IDS = new Set<ShortcutActionId>(['mail.next', 'mail.previous']);

export function DraftsView({
  userID,
  accounts,
  accountID,
  folder,
  title,
  phone = false,
  mailboxes,
  lead,
  syncPending = false,
  shortcuts,
  onSync,
  onEmptyFolder,
}: {
  userID: string;
  accounts: MailAccount[];
  accountID?: string;
  /** The mailbox's Drafts folder when viewing one account's Drafts. */
  folder?: MailFolder;
  title: string;
  phone?: boolean;
  /** On a phone, the way back to the mailboxes, at the start of the header. */
  mailboxes?: ReactNode;
  /** Pillar bar lead shown when the sidebar is closed on desktop. */
  lead?: ReactNode;
  syncPending?: boolean;
  shortcuts?: Record<string, string>;
  onSync?: () => void;
  onEmptyFolder?: (folder: MailFolder) => void;
}) {
  const paneRef = useRef<HTMLElement>(null);
  const skipContextFinalFocusRef = useRef(false);
  const openingIDRef = useRef<string | null>(null);
  const [openingID, setOpeningID] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmEmpty, setConfirmEmpty] = useState(false);

  const queryClient = useQueryClient();
  const dateTimePrefs = useDateTimePreferences(userID);
  const query = useDraftsView(userID, accountID);
  const discard = useDiscardMailDrafts(userID);
  const pages = query.data?.pages ?? [];
  const items = useMemo(() => pages.flatMap((page) => page.items ?? []), [pages]);
  const itemsByID = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
  const total = pages[0]?.total_count;
  const draftCount = total ?? items.length;
  const byID = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);

  const open = useCallback(async (item: DraftsViewItem) => {
    if (openingIDRef.current === item.id) return;
    const compose = useCompose.getState();
    const alreadyOpen =
      (item.kind === 'draft' && (compose.activeDraftID ?? compose.session?.seed.draft?.id) === item.id) ||
      (item.kind === 'message' && compose.session?.seed.sourceDraftMessageID === item.id);
    if (alreadyOpen) {
      compose.setView('docked');
      return;
    }
    openingIDRef.current = item.id;
    setOpeningID(item.id);
    setRowErrors((prev) => {
      if (!(item.id in prev)) return prev;
      const next = { ...prev };
      delete next[item.id];
      return next;
    });
    try {
      if (item.kind === 'draft') {
        await openDraft(item.id);
      } else {
        await openRemoteDraft(item.id);
        void queryClient.invalidateQueries({ queryKey: ['mail', userID, 'drafts-view'] });
        void queryClient.invalidateQueries({ queryKey: mailFoldersKey(userID) });
      }
    } catch (err) {
      const msg = errorText(err);
      setRowErrors((prev) => ({ ...prev, [item.id]: msg }));
    } finally {
      if (openingIDRef.current === item.id) openingIDRef.current = null;
      setOpeningID((cur) => (cur === item.id ? null : cur));
    }
  }, [queryClient, userID]);

  const selection = useSelectionController<DraftsViewItem>({
    items,
    getKey: (item) => item.id,
    resetKey: accountID ?? 'all',
    enabled: true,
    onPlainSelect: (item) => void open(item),
    onOpen: (item) => void open(item),
    focusSelector: '.drafts-row-button',
    longPress: true,
  });

  const selectedItems = selection.selectedItems;
  const selecting = selection.bulkActive;

  useEffect(() => {
    if (items.length === 0 && (selection.hasSelection || selection.touchMode)) {
      selection.clear();
    }
  }, [items.length, selection]);

  const focusRow = useCallback((id: string) => {
    const rowEl = paneRef.current?.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(id)}"]`);
    if (!rowEl) return;
    rowEl.querySelector<HTMLElement>('.drafts-row-button')?.focus({ preventScroll: true });
    rowEl.scrollIntoView({ block: 'nearest' });
  }, []);

  const handleDiscard = useCallback(
    async (targets: DraftsViewItem[]) => {
      if (targets.length === 0 || discard.isPending) return;
      const targetSet = new Set(targets.map((t) => t.id));
      const firstRemovedIndex = items.findIndex((item) => targetSet.has(item.id));
      const remaining = items.filter((item) => !targetSet.has(item.id));
      const nextFocusID =
        remaining.length === 0
          ? null
          : (remaining[Math.min(Math.max(firstRemovedIndex, 0), remaining.length - 1)]?.id ?? null);

      const compose = useCompose.getState();
      const promotedMessageID = compose.session?.seed.sourceDraftMessageID ?? null;
      const promotedDraftID = compose.activeDraftID ?? compose.session?.seed.draft?.id ?? null;
      const draftIDSet = new Set<string>();
      const messageIDs: string[] = [];
      for (const t of targets) {
        if (t.kind === 'draft') {
          draftIDSet.add(t.id);
        } else if (promotedMessageID === t.id && promotedDraftID) {
          draftIDSet.add(promotedDraftID);
        } else {
          messageIDs.push(t.id);
        }
      }
      const draftIDs = [...draftIDSet];
      setActionError(null);
      try {
        await discard.mutateAsync({ draftIDs, messageIDs });
        selection.clear();
        requestAnimationFrame(() => {
          if (nextFocusID) focusRow(nextFocusID);
          else paneRef.current?.focus({ preventScroll: true });
        });
      } catch (err) {
        setActionError(errorText(err));
      }
    },
    [discard, focusRow, items, selection],
  );

  const stepSelection = useCallback(
    (step: 1 | -1, extendRange: boolean, targetEl: HTMLElement | null) => {
      if (items.length === 0) return;
      const focusedID = targetEl?.closest<HTMLElement>('[data-row-id]')?.dataset.rowId;
      const currentID = focusedID ?? selection.anchor ?? selectedItems[0]?.id;
      const currentIndex = currentID ? items.findIndex((item) => item.id === currentID) : -1;
      const nextIndex =
        currentIndex < 0
          ? step > 0
            ? 0
            : items.length - 1
          : Math.max(0, Math.min(items.length - 1, currentIndex + step));
      const nextItem = items[nextIndex];
      if (!nextItem) return;
      if (extendRange) {
        selection.select(nextItem.id, 'range');
      } else {
        selection.setSingle(nextItem.id);
      }
      focusRow(nextItem.id);
    },
    [focusRow, items, selectedItems, selection],
  );

  const navShortcuts = useMemo(
    () => configuredShortcuts(shortcuts).filter(({ id }) => DRAFTS_NAV_SHORTCUT_IDS.has(id)),
    [shortcuts],
  );
  useShortcuts(
    (action: ShortcutActionId) => {
      if (confirmEmpty || hasOpenOverlay()) return;
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (!isDraftsKeyContext(active)) return;
      if (action === 'mail.next') stepSelection(1, false, active);
      else if (action === 'mail.previous') stepSelection(-1, false, active);
    },
    confirmEmpty,
    navShortcuts,
  );

  const keyStateRef = useRef({
    items,
    selection,
    selectedItems,
    confirmEmpty,
    open,
    handleDiscard,
    stepSelection,
  });
  keyStateRef.current = {
    items,
    selection,
    selectedItems,
    confirmEmpty,
    open,
    handleDiscard,
    stepSelection,
  };

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return;
      const state = keyStateRef.current;
      if (state.confirmEmpty || hasOpenOverlay()) return;
      const targetEl = event.target instanceof HTMLElement ? event.target : null;
      if (!isDraftsKeyContext(targetEl)) return;

      const noMod = !event.altKey && !event.ctrlKey && !event.metaKey;

      if (event.key === 'Escape' && noMod && !event.shiftKey) {
        if (state.selection.hasSelection || state.selection.touchMode) {
          event.preventDefault();
          state.selection.clear();
        }
        return;
      }

      if (state.items.length === 0) return;

      if (event.key.toLowerCase() === 'a' && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
        event.preventDefault();
        state.selection.selectAll(true);
        return;
      }

      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && noMod) {
        event.preventDefault();
        state.stepSelection(event.key === 'ArrowDown' ? 1 : -1, event.shiftKey, targetEl);
        return;
      }

      if (event.key === 'Enter' && noMod && !event.shiftKey) {
        if (targetEl?.closest('button:not(.drafts-row-button), a[href]')) return;
        const focusedID = targetEl?.closest<HTMLElement>('[data-row-id]')?.dataset.rowId;
        const target =
          (focusedID ? state.items.find((item) => item.id === focusedID) : undefined) ??
          state.selectedItems[0];
        if (!target) return;
        event.preventDefault();
        if (state.selection.touchMode) {
          state.selection.select(target.id, 'toggle');
        } else {
          void state.open(target);
        }
        return;
      }

      if ((event.key === 'Delete' || event.key === 'Backspace') && noMod && !event.shiftKey) {
        if (event.repeat) return;
        if (targetEl?.closest('button:not(.drafts-row-button), a[href]')) return;
        const focusedID = targetEl?.closest<HTMLElement>('[data-row-id]')?.dataset.rowId;
        const targets =
          state.selectedItems.length > 0
            ? state.selectedItems
            : focusedID
              ? state.items.filter((item) => item.id === focusedID)
              : [];
        if (targets.length === 0) return;
        event.preventDefault();
        void state.handleDiscard(targets);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  function handleRequestEmpty() {
    if (folder && onEmptyFolder) {
      onEmptyFolder(folder);
      return;
    }
    setConfirmEmpty(true);
  }

  function buildContextMenuTarget(item: DraftsViewItem, count: number): DraftRowMenuTarget {
    const targets = count > 1 && selectedItems.length > 0 ? selectedItems : [item];
    return {
      pending: discard.isPending,
      onOpen: () => {
        skipContextFinalFocusRef.current = true;
        void open(item);
      },
      onDiscard: () => {
        skipContextFinalFocusRef.current = true;
        void handleDiscard(targets);
      },
    };
  }

  return (
    <section
      ref={paneRef}
      tabIndex={-1}
      className="mail-list-pane drafts-pane"
      aria-label={title}
      data-testid="mail-drafts-view"
      data-selecting={selecting ? '' : undefined}
    >
      {selecting ? (
        <PillarBar selecting className="mail-bulk-bar drafts-bulk-bar" data-testid="mail-drafts-bulk-bar">
          {lead}
          <SelectionCount count={selectedItems.length} touchMode={selection.touchMode} onDone={selection.clear} />
          <div className="drafts-bulk-actions" role="toolbar" aria-label="Selected drafts">
            <button
              type="button"
              className="secondary-button drafts-bulk-btn drafts-bulk-discard"
              data-danger="true"
              disabled={discard.isPending}
              onClick={() => void handleDiscard(selectedItems)}
            >
              <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>Discard selected</span>
            </button>
            <button
              type="button"
              className="secondary-button drafts-bulk-btn"
              disabled={items.length === 0 || selectedItems.length >= items.length}
              onClick={() => selection.selectAll(true, selection.touchMode ? { touchMode: true } : undefined)}
            >
              Select all
            </button>
          </div>
          {!selection.touchMode && (
            <IconButton
              icon={X}
              label="Clear selection"
              className="pillar-bar-selection-clear"
              onClick={selection.clear}
            />
          )}
        </PillarBar>
      ) : (
        <PillarBar className="mail-list-header">
          {lead}
          {mailboxes}
          <div className="mail-list-title">
            <h2 className="mail-list-heading">{title}</h2>
            <span className="mail-list-count" data-testid="mail-drafts-count">{total ?? ''}</span>
          </div>
          {draftCount > 0 && (
            <button
              type="button"
              className="secondary-button drafts-empty-button"
              data-testid="mail-empty-drafts-button"
              disabled={discard.isPending}
              onClick={handleRequestEmpty}
            >
              Empty Drafts
            </button>
          )}
          {accountID && onSync && (
            <IconButton
              icon={RefreshCw}
              label="Sync now"
              className={syncPending ? 'mail-sync-button mail-spinning' : 'mail-sync-button'}
              disabled={syncPending}
              onClick={onSync}
            />
          )}
        </PillarBar>
      )}

      {actionError && (
        <div className="mail-sync-banner" role="alert" data-testid="mail-drafts-action-error">
          <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>{actionError}</span>
        </div>
      )}

      <ContextMenu<DraftsViewItem>
        selection={{ selectedIds: selection.selectedIds, setSingle: selection.setSingle }}
        triggerClassName="drafts-scroll"
        popupClassName="mail-context-menu"
        markTarget
        suppressTouch={phone}
        label={(state) => {
          if (!state) return 'Draft actions';
          return state.count > 1
            ? `Actions for ${state.count} selected drafts`
            : `Actions for ${state.target.subject || '(no subject)'}`;
        }}
        resolveTarget={(event) => {
          const target = event.target;
          const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
          const rowEl = el?.closest<HTMLElement>('li.drafts-row[data-row-id]') ?? null;
          const id = rowEl?.dataset.rowId;
          if (!rowEl || !id) return null;
          const item = itemsByID.get(id);
          return item ? { id, element: rowEl, target: item } : null;
        }}
        finalFocus={(state) => {
          if (skipContextFinalFocusRef.current) {
            skipContextFinalFocusRef.current = false;
            return false;
          }
          const button = state?.element.querySelector<HTMLElement>('.drafts-row-button');
          return button?.isConnected ? button : true;
        }}
        renderMenu={(state) => (
          <ContextMenuActionList
            entries={draftRowContextActions}
            context={{ target: buildContextMenuTarget(state.target, state.count), count: state.count }}
          />
        )}
      >
        {query.isError && !query.data ? (
          <div className="mail-list-empty" role="alert">
            <p>Could not load drafts.</p>
          </div>
        ) : query.isSuccess && items.length === 0 && !query.hasNextPage ? (
          <div className="mail-list-empty">
            <FileText size={20} aria-hidden="true" />
            <p>No drafts.</p>
          </div>
        ) : (
          <>
            <ul className="drafts-list" role="list" data-selecting={selecting ? '' : undefined}>
              {items.map((item) => (
                <DraftRow
                  key={item.id}
                  item={item}
                  account={byID.get(item.account_id)}
                  showAccount={!accountID && accounts.length > 1}
                  dateTimePrefs={dateTimePrefs}
                  opening={openingID === item.id}
                  error={rowErrors[item.id]}
                  touchMode={selection.touchMode}
                  itemProps={selection.getItemProps(item)}
                  onToggle={(id) => selection.select(id, 'toggle')}
                  onOpen={(draft) => void open(draft)}
                />
              ))}
            </ul>
            <ListEnd
              list={query}
              loading="Loading more drafts…"
              error="More drafts could not be loaded."
              end={pages.length > 1 ? 'No more drafts' : undefined}
              testID="mail-drafts-list-end"
            />
          </>
        )}
      </ContextMenu>

      {confirmEmpty && (
        <ConfirmDialog
          title="Empty Drafts?"
          message={`Permanently discard ${draftCount === 1 ? '1 draft' : `all ${draftCount} drafts`}? This can’t be undone.`}
          confirmLabel="Empty Drafts"
          destructive
          testID="mail-empty-drafts-confirm"
          onConfirm={async () => {
            await discard.mutateAsync({ all: true, accountID });
            selection.clear();
          }}
          close={() => setConfirmEmpty(false)}
        />
      )}
    </section>
  );
}
