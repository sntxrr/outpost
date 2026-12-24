import { Link } from '@tanstack/react-router';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Crown,
  Paperclip,
  Pin,
  RefreshCw,
  Star,
} from 'lucide-react';
import { Fragment, useMemo, useRef, type CSSProperties, type ReactNode, type RefObject } from 'react';
import type { SelectionController } from '../components/selection';
import { ContextMenu, ContextMenuActionList } from '../components/ui/context-menu';
import { IconButton } from '../components/ui/icon-button';
import { showToast } from '../components/ui/toast';
import { PillarBar, PillarBarLead } from '../shell/pillar-frame';
import { hasCanonicalOperator, toggleOperatorToken } from '../shell/search-operators';
import { useDateTimePreferences } from '../lib/date-time';
import type { useAddToTasksController } from '../tasks/add-to-tasks';
import { useAddMailToCalendar } from './add-to-calendar';
import { openReply } from './compose/reply';
import { openDraft, type ReplyKind } from './compose/store';
import type { FolderDialogState } from './folder-manage';
import { formatShortDate } from './format';
import { MailListEnd } from './list-end';
import type { MailListSectionKind } from './mail-list-groups';
import type { ListRow } from './mail-list-rows';
import { MailDensityMenu, MailLayoutPicker, type useMailDensity, type useMailLayout } from './reading-layout';
import {
  formatPOP3StorageBytes,
  resolveAccountPOP3TrashUsage,
  selectPOP3TrashWarningBanners,
} from './pop3-trash-usage';
import type { CreateRuleFromMessageRequest } from './rule-prefill';
import { useRowGestures } from './row-gestures';
import { MailFilterButton, MailSearchResults } from './search';
import { popoverFilters } from './search-query';
import { MailSenderAvatar, resolveSenderPhoto, useMailSenderPhotos } from './sender-avatar';
import { SnoozedUntil } from './snooze/snoozed-until';
import { availableActions, mailMessageContextActions, type MailContextMenuActions } from './triage';
import type { MailReadingController } from './use-mail-reading';
import type { MailTriageController } from './use-mail-triage';
import type { MailViewData } from './use-mail-view-data';
import { isMailViewOverrideTarget } from './views-api';
import {
  isAddressVIP,
  isRowVIPSender,
  resolveVIPTargetAddresses,
  useToggleMailVIP,
} from './vips-api';

interface MailListPaneProps {
  userID: string;
  phone: boolean;
  listPaneRef: RefObject<HTMLElement | null>;
  readerSolePane: boolean;
  selecting: boolean;
  mailboxesButton: ReactNode;
  filter: string;
  onFilterChange: (next: string) => void;
  readingLayout: ReturnType<typeof useMailLayout>;
  rowDensity: ReturnType<typeof useMailDensity>;
  view: MailViewData;
  rowSelection: SelectionController<ListRow>;
  reading: MailReadingController;
  triage: MailTriageController;
  mailTasks: ReturnType<typeof useAddToTasksController>;
  conversationToggleReadRef: RefObject<(() => void) | null>;
  onOpenFolderDialog: (state: FolderDialogState) => void;
  onToggleSection: (sectionKey: string) => void;
  onToggleAllDateSections: () => void;
  onCreateRule: (request: CreateRuleFromMessageRequest) => void;
  onPrintRow: (row: ListRow) => void;
  onOpenManageVIPs: () => void;
  ownAddresses: ReadonlySet<string>;
}

export function MailListPane({
  userID,
  phone,
  listPaneRef,
  readerSolePane,
  selecting,
  mailboxesButton,
  filter,
  onFilterChange,
  readingLayout,
  rowDensity,
  view,
  rowSelection,
  reading,
  triage,
  mailTasks,
  conversationToggleReadRef,
  onOpenFolderDialog,
  onToggleSection,
  onToggleAllDateSections,
  onCreateRule,
  onPrintRow,
  onOpenManageVIPs,
  ownAddresses,
}: MailListPaneProps) {
  const {
    listInteractive,
    listTitle,
    headingUnread,
    filterOnly,
    filtersOnList,
    syncPending,
    handleSyncAll,
    accounts,
    accountsByID,
    foldersByAccount,
    canEmptySelectedFolder,
    selectedFolder,
    search,
    listQuery,
    grouped,
    sections,
    dateSectionCount,
    allDateSectionsCollapsed,
    collapsedSectionKeys,
    hasLoadedRows,
    visibleRows,
    selectableRowsByID,
    grouping,
    showAccountTag,
    zone,
    selection,
    activeMailView,
    mailViewFiltersActive,
    mailVIPs,
    vipEmailSet,
  } = view;
  const density = rowDensity.density;
  const dateTimePrefs = useDateTimePreferences(userID);
  const selectedRows = rowSelection.selectedItems;
  const skipContextFinalFocusRef = useRef(false);
  const toggleVIP = useToggleMailVIP(userID);
  const isVIPView = !search.active && selection.kind === 'mail_view' && selection.id === 'vip';

  const senderPhotoTargets = useMemo(
    () => visibleRows.map((row) => ({ email: row.primarySender?.address, messageID: row.messageID })),
    [visibleRows],
  );
  // Pause automatic pagination while every date section is collapsed so
  // shrinking the list never pulls `MailListEnd` into view and triggers
  // background page loads of older mail.
  const pagedList = useMemo(
    () => (allDateSectionsCollapsed ? { ...listQuery, hasNextPage: false } : listQuery),
    [allDateSectionsCollapsed, listQuery],
  );
  const senderPhotos = useMailSenderPhotos(
    userID,
    senderPhotoTargets,
    density === 'comfortable' && listInteractive,
  );

  // Touch gestures on message rows: swipe left to archive on phones, long-press to enter touch multi-select mode.
  const rowGestures = useRowGestures({
    enabled: listInteractive,
    onSwipe: (id) => {
      const row = visibleRows.find((r) => r.id === id);
      if (row) triage.runAction('archive', [row], availableActions(row.folderRole ?? triage.actionScopeRole));
    },
    onLongPress: (id) => rowSelection.enterTouchMode(id),
  });

  const canSend = accounts.some((account) => account.has_smtp);
  const addMailToCalendar = useAddMailToCalendar();

  const pop3TrashBanners = useMemo(
    () =>
      search.active
        ? []
        : selectPOP3TrashWarningBanners({
            selection,
            selectedFolder,
            accounts,
            accountsByID,
            foldersByAccount,
          }),
    [search.active, selection, selectedFolder, accounts, accountsByID, foldersByAccount],
  );
  const selectedFolderPOP3Usage = useMemo(() => {
    if (!selectedFolder || (selectedFolder.role !== 'trash' && selectedFolder.role !== 'spam')) {
      return null;
    }
    const acct = accountsByID.get(selectedFolder.account_id);
    return resolveAccountPOP3TrashUsage(acct, foldersByAccount.get(selectedFolder.account_id) ?? [], selectedFolder);
  }, [selectedFolder, accountsByID, foldersByAccount]);
  const selectedFolderCoveredByPOP3Banner = Boolean(
    selectedFolder &&
      pop3TrashBanners.some(
        (banner) =>
          banner.account.id === selectedFolder.account_id &&
          ((selectedFolder.role === 'trash' && banner.canEmptyTrash) ||
            (selectedFolder.role === 'spam' && banner.canEmptySpam)),
      ),
  );

  function startContextReply(row: ListRow, kind: ReplyKind) {
    skipContextFinalFocusRef.current = true;
    void openReply({ id: row.messageID }, kind, row.id, () => reading.selectedMessageIDRef.current === row.id)
      .catch(() => showToast({ message: 'Could not start the reply. Try again.', tone: 'error' }));
  }

  function buildContextMenuTarget(row: ListRow, count: number): MailContextMenuActions {
    const rows = count > 1 && selectedRows.length > 0 ? selectedRows : [row];
    const allowed = triage.allowedActionsForRows(rows);
    const role = row.folderRole ?? triage.actionScopeRole;
    const isSingle = rows.length === 1 && !row.id.startsWith('drf_');
    const isNonDraftSingle = isSingle && role !== 'drafts';
    const isOpenSingle = rows.length === 1 && rows[0]?.id === reading.selectedSummary?.id;
    const taskTarget = {
      kind: 'email' as const,
      id: row.messageID,
      title: row.subject || '(No subject)',
    };
    const vipTargets = resolveVIPTargetAddresses(rows, triage.actionScopeRole, ownAddresses, vipEmailSet);
    const allVIP = vipTargets.length > 0 && vipTargets.every((addr) => isAddressVIP(vipEmailSet, addr));
    return {
      canSend,
      canReply: isNonDraftSingle,
      canAddToTasks: isNonDraftSingle,
      canAddToCalendar: isNonDraftSingle,
      canCreateRule: isNonDraftSingle,
      canPrint: isSingle,
      allPinned: rows.every((entry) => entry.isPinned),
      allFlagged: rows.every((entry) => entry.isFlagged),
      anyUnread: rows.some((entry) => !entry.isRead),
      allowed,
      canSnooze: triage.canSnooze(rows),
      canEditViews: triage.canEditMailViews(rows),
      canToggleVIP: vipTargets.length > 0,
      allVIP,
      currentMailViewName:
        !search.active && activeMailView && isMailViewOverrideTarget(activeMailView)
          ? activeMailView.name
          : undefined,
      pending: triage.anyActionPending || toggleVIP.isPending,
      onReply: () => startContextReply(row, 'reply'),
      onReplyAll: () => startContextReply(row, 'reply_all'),
      onForward: () => startContextReply(row, 'forward'),
      onArchive: () => triage.runAction('archive', rows, allowed),
      onMoveToInbox: () => triage.runAction('move_to_inbox', rows, allowed),
      onPin: () => triage.runAction(rows.every((entry) => entry.isPinned) ? 'unpin' : 'pin', rows, allowed),
      onFlag: () => triage.runAction(rows.every((entry) => entry.isFlagged) ? 'unflag' : 'flag', rows, allowed),
      onToggleRead: () => {
        if (isOpenSingle && reading.readingConversation && conversationToggleReadRef.current) {
          conversationToggleReadRef.current();
        } else if (isOpenSingle && (!grouping || search.active) && reading.activeMessage) {
          reading.handleToggleRead();
        } else {
          triage.runAction(rows.some((entry) => !entry.isRead) ? 'mark_read' : 'mark_unread', rows, allowed);
        }
      },
      onSnooze: () => {
        skipContextFinalFocusRef.current = true;
        triage.setSnoozeRows(rows);
      },
      onMove: () => {
        skipContextFinalFocusRef.current = true;
        triage.setMoveRows(rows);
      },
      onEditViews: () => {
        skipContextFinalFocusRef.current = true;
        triage.setViewsPickerRows(rows);
      },
      onToggleVIP:
        vipTargets.length > 0
          ? () => toggleVIP.mutate({ addresses: vipTargets, remove: allVIP })
          : undefined,
      onRemoveFromCurrentView:
        !search.active && activeMailView && isMailViewOverrideTarget(activeMailView)
          ? () => triage.runMailViewOverride(activeMailView, 'manual_remove', rows)
          : undefined,
      onAddToTasksNew: () => {
        skipContextFinalFocusRef.current = true;
        mailTasks.startNewTask(taskTarget);
      },
      onAddToTasksExisting: () => {
        skipContextFinalFocusRef.current = true;
        mailTasks.openExistingPicker(taskTarget);
      },
      onAddToCalendar: () => {
        skipContextFinalFocusRef.current = true;
        addMailToCalendar({
          id: row.messageID,
          subject: row.subject,
          from: row.primarySender,
          received_at: row.receivedAt,
        });
      },
      onCreateRule: () => {
        skipContextFinalFocusRef.current = true;
        onCreateRule({
          messageID: row.messageID,
          accountID: row.accountID,
          from: row.primarySender,
        });
      },
      onPrint: () => {
        onPrintRow(row);
      },
      onSpam: () => triage.runAction(allowed.has('not_spam') ? 'not_spam' : 'spam', rows, allowed),
      onTrash: () => triage.runAction('trash', rows, allowed),
      onDelete: () => {
        skipContextFinalFocusRef.current = true;
        triage.runAction('delete', rows, allowed);
      },
    };
  }

  return (
    <section ref={listPaneRef} tabIndex={-1} className="mail-list-pane" aria-label="Message list" data-testid="mail-list-pane">
      <PillarBar
        className="mail-list-header"
        replaced={selecting}
      >
        {!readerSolePane && !selecting && <PillarBarLead hideOnPhone />}
        {mailboxesButton}
        <div className="mail-list-title">
          <h2 className="mail-list-heading">{listTitle}</h2>
          {(!search.active || filtersOnList) && headingUnread > 0 && (
            <span className="mail-list-count">{headingUnread}<span className="sr-only"> unread</span></span>
          )}
        </div>
        <MailFilterButton value={filter} onChange={onFilterChange} />
        <MailLayoutPicker
          prefs={readingLayout}
          onChange={(next) => {
            // Switching to Full-width List shows the list, not the open message.
            if (next === 'list') {
              reading.closeReader();
            }
          }}
        />
        <MailDensityMenu prefs={rowDensity} />
        {dateSectionCount >= 2 && (
          <IconButton
            icon={allDateSectionsCollapsed ? ChevronsUpDown : ChevronsDownUp}
            label={allDateSectionsCollapsed ? 'Expand all date sections' : 'Collapse all date sections'}
            data-testid="mail-toggle-all-date-sections"
            onClick={onToggleAllDateSections}
          />
        )}
        <IconButton
          icon={RefreshCw}
          label="Sync now"
          className={syncPending ? 'mail-sync-button mail-spinning' : 'mail-sync-button'}
          disabled={syncPending || accounts.length === 0}
          onClick={handleSyncAll}
        />
      </PillarBar>

      {pop3TrashBanners.map((banner) => {
        const isExceeded = banner.level === 'exceeded';
        const isStrictlyOver = banner.usage.used_bytes > banner.usage.cap_bytes;
        const showAccountPrefix = selection.kind !== 'folder' && accounts.length > 1;
        const usedLabel = formatPOP3StorageBytes(banner.usage.used_bytes, banner.usage.cap_bytes);
        const capLabel = formatPOP3StorageBytes(banner.usage.cap_bytes);
        const dialogAccountName = showAccountPrefix ? banner.account.name : undefined;
        return (
          <div
            key={banner.account.id}
            className="mail-pop3-usage-banner"
            data-testid="mail-pop3-trash-usage-banner"
            data-severity={banner.level}
            data-account-id={banner.account.id}
            role={isExceeded ? 'alert' : 'status'}
          >
            <div className="mail-pop3-usage-copy">
              <AlertTriangle
                size={isExceeded ? 15 : 14}
                strokeWidth={1.75}
                className="mail-pop3-usage-icon"
                aria-hidden="true"
              />
              <div className="mail-pop3-usage-text">
                <span className="mail-pop3-usage-title">
                  {showAccountPrefix ? `${banner.account.name}: ` : ''}
                  {isExceeded
                    ? isStrictlyOver
                      ? `POP3 Trash & Spam over ${capLabel} (${usedLabel}, ${banner.percent}%)`
                      : `POP3 Trash & Spam limit reached (${usedLabel} of ${capLabel}, ${banner.percent}%)`
                    : `POP3 Trash & Spam using ${usedLabel} of ${capLabel} (${banner.percent}%)`}
                </span>
                <span className="mail-pop3-usage-detail">
                  {isExceeded
                    ? 'Outpost never auto-deletes POP3 mail or blocks moves. Empty Trash or Spam to free local space.'
                    : 'Outpost never auto-deletes POP3 mail. Empty Trash or Spam to free local space.'}
                </span>
              </div>
            </div>
            {(banner.canEmptyTrash || banner.canEmptySpam) && (
              <div className="mail-pop3-usage-actions">
                {banner.canEmptyTrash && banner.trashFolder && (
                  <button
                    type="button"
                    className={
                      isExceeded
                        ? 'primary-button mail-pop3-usage-empty-button'
                        : 'secondary-button mail-empty-folder-button'
                    }
                    data-tone={isExceeded ? 'danger' : undefined}
                    data-testid="mail-pop3-empty-trash"
                    aria-label={showAccountPrefix ? `Empty Trash for ${banner.account.name}` : undefined}
                    onClick={() =>
                      onOpenFolderDialog({ kind: 'empty', folder: banner.trashFolder!, accountName: dialogAccountName })
                    }
                  >
                    Empty Trash
                  </button>
                )}
                {banner.canEmptySpam && banner.spamFolder && (
                  <button
                    type="button"
                    className={
                      isExceeded
                        ? 'primary-button mail-pop3-usage-empty-button'
                        : 'secondary-button mail-empty-folder-button'
                    }
                    data-tone={isExceeded ? 'danger' : undefined}
                    data-testid="mail-pop3-empty-spam"
                    aria-label={showAccountPrefix ? `Empty Spam for ${banner.account.name}` : undefined}
                    onClick={() =>
                      onOpenFolderDialog({ kind: 'empty', folder: banner.spamFolder!, accountName: dialogAccountName })
                    }
                  >
                    Empty Spam
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}

      {canEmptySelectedFolder && selectedFolder && !selectedFolderCoveredByPOP3Banner && (
        <div className="mail-empty-folder-bar" data-testid="mail-empty-folder-bar">
          <span className="mail-empty-folder-summary">
            {selectedFolder.total_count === 1
              ? `1 message in ${selectedFolder.role === 'spam' ? 'Spam' : 'Trash'}`
              : `${selectedFolder.total_count} messages in ${selectedFolder.role === 'spam' ? 'Spam' : 'Trash'}`}
            {selectedFolderPOP3Usage
              ? ` · ${formatPOP3StorageBytes(selectedFolderPOP3Usage.used_bytes, selectedFolderPOP3Usage.cap_bytes)} of ${formatPOP3StorageBytes(selectedFolderPOP3Usage.cap_bytes)}`
              : ''}
          </span>
          <button
            type="button"
            className="secondary-button mail-empty-folder-button"
            onClick={() => onOpenFolderDialog({ kind: 'empty', folder: selectedFolder })}
          >
            {selectedFolder.role === 'spam' ? 'Empty Spam' : 'Empty Trash'}
          </button>
        </div>
      )}

      {!search.active && selection.kind === 'mail_view' && (
        <div
          className="mail-search-chips mail-view-filter-chips"
          role="group"
          aria-label="Mail view filters"
          data-testid="mail-view-filter-chips"
        >
          {popoverFilters.map(({ operator, label }) => {
            const active = hasCanonicalOperator(filter, operator, 'mail');
            return (
              <button
                key={operator}
                type="button"
                className="mail-search-chip"
                aria-pressed={active}
                onClick={() => onFilterChange(toggleOperatorToken(filter, operator, 'mail'))}
              >
                {label}
              </button>
            );
          })}
          {isVIPView && (
            <button
              type="button"
              className="secondary-button mail-vip-header-manage"
              data-testid="mail-vip-header-manage"
              onClick={onOpenManageVIPs}
            >
              <Crown size={13} strokeWidth={1.75} aria-hidden="true" />
              Manage VIPs
            </button>
          )}
        </div>
      )}

      {triage.actionError && (
        <div className="mail-sync-banner" role="alert" data-testid="mail-action-error">
          <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>{triage.actionError.message}</span>
        </div>
      )}

      {accounts.some((a) => a.state === 'reauthorization_required' || a.state === 'error') && (
        <div className="mail-sync-banner" role="alert">
          <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>
            {accounts.find((a) => a.last_error)?.last_error ?? 'A Mail Account could not sync.'}{' '}
            <Link to="/settings/mail">Mail settings</Link>
          </span>
        </div>
      )}

      <ContextMenu<ListRow>
        selection={{ selectedIds: rowSelection.selectedIds, setSingle: rowSelection.setSingle }}
        triggerClassName="mail-list-context"
        popupClassName="mail-context-menu"
        markTarget
        suppressTouch={phone}
        label={(state) => {
          if (!state) return 'Message actions';
          return state.count > 1
            ? `Actions for ${state.count} selected messages`
            : `Actions for ${state.target.subject || '(No subject)'}`;
        }}
        resolveTarget={(event) => {
          const target = event.target;
          const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
          const rowEl = el?.closest<HTMLElement>('li.mail-row-item[data-row-id]') ?? null;
          const id = rowEl?.dataset.rowId;
          if (!rowEl || !id || id.startsWith('drf_')) return null;
          const row = selectableRowsByID.get(id);
          return row ? { id, element: rowEl, target: row } : null;
        }}
        finalFocus={(state) => {
          if (skipContextFinalFocusRef.current) {
            skipContextFinalFocusRef.current = false;
            return false;
          }
          const button = state?.element.querySelector<HTMLElement>('.mail-message-row');
          return button?.isConnected ? button : true;
        }}
        renderMenu={(state) => (
          <ContextMenuActionList
            entries={mailMessageContextActions}
            context={{ target: buildContextMenuTarget(state.target, state.count), count: state.count }}
          />
        )}
      >
        {search.active ? (
          <MailSearchResults
            search={search}
            scope={filtersOnList ? 'list' : filterOnly ? 'all mail' : 'all'}
            selectedID={reading.selectedSummary?.id ?? null}
            selecting={selecting}
            density={density}
            showAccountTag={filtersOnList && showAccountTag}
            accountsByID={accountsByID}
            senderPhotos={senderPhotos}
            getRowProps={(hit) => {
              const row = selectableRowsByID.get(hit.id);
              if (!row) return {};
              const canSwipe =
                phone &&
                !rowSelection.touchMode &&
                availableActions(row.folderRole ?? triage.actionScopeRole).has('archive');
              return {
                ...rowSelection.getItemProps(row),
                ...rowGestures(row.id, canSwipe),
                'data-dragging': triage.dragRowIDs.has(row.id) ? 'true' : undefined,
                draggable: !phone,
                onDragStart: (e) => triage.startMailDrag(e, row),
                onDragEnd: triage.clearMailDrag,
              };
            }}
            onSelect={(id) => {
              // Keyboard Enter/Space (detail === 0) or Outpost drafts (drf_).
              if (id.startsWith('drf_')) {
                void openDraft(id).catch(() => undefined);
                return;
              }
              if (rowSelection.touchMode) rowSelection.select(id, 'toggle');
              else rowSelection.select(id, 'replace');
            }}
          />
        ) : listQuery.isPending ? (
          <div className="mail-list-empty" role="status">
            <p>Loading messages…</p>
          </div>
        ) : listQuery.isError && !listQuery.data ? (
          // Only with nothing loaded: when a later page fails, the
          // rows stay and the end of the list offers Try again.
          <div className="mail-list-empty" role="alert">
            <p>Could not load messages.</p>
          </div>
        ) : !hasLoadedRows ? (
          isVIPView && !mailViewFiltersActive ? (
            <div className="mail-list-empty mail-vip-empty" role="status" data-testid="mail-vip-empty">
              <div className="empty-state">
                <span className="empty-icon">
                  <Crown size={22} strokeWidth={1.5} aria-hidden="true" />
                </span>
                <h3>{mailVIPs.length === 0 ? 'No VIPs yet' : 'No messages from your VIPs yet'}</h3>
                <p>
                  {mailVIPs.length === 0
                    ? 'Add contacts or email addresses as VIPs to see their messages here.'
                    : 'Active emails from your VIP senders will appear here automatically.'}
                </p>
                <button
                  type="button"
                  className={mailVIPs.length === 0 ? 'primary-button' : 'secondary-button'}
                  data-testid="mail-vip-empty-manage"
                  onClick={onOpenManageVIPs}
                >
                  Manage VIPs
                </button>
              </div>
            </div>
          ) : (
            <div className="mail-list-empty" role="status">
              <p>
                {selection.kind === 'mail_view'
                  ? mailViewFiltersActive
                    ? 'No messages in this view match these filters.'
                    : 'No messages in this view yet.'
                  : 'No messages in this folder yet.'}
              </p>
            </div>
          )
        ) : (
          <div className="mail-message-list-scroll">
            <ul
              className="mail-message-list"
              role="list"
              data-density={density}
              data-selecting={selecting ? '' : undefined}
            >
              {(() => {
                const renderRow = (row: ListRow, sectionKind?: MailListSectionKind) => {
                  const isCurrent = reading.selectedSummary?.id === row.id;
                  const msgAccount = accountsByID.get(row.accountID);
                  const senderPhoto =
                    density === 'comfortable'
                      ? resolveSenderPhoto(senderPhotos, row.primarySender?.address, row.messageID)
                      : undefined;
                  const canSwipe =
                    phone &&
                    !rowSelection.touchMode &&
                    availableActions(row.folderRole ?? triage.actionScopeRole).has('archive');
                  const draftTimeMs = row.draftUpdatedAt ? Date.parse(row.draftUpdatedAt) : Number.NaN;
                  const receivedTimeMs = Date.parse(row.receivedAt);
                  const draftIsNewer =
                    row.hasDraft &&
                    Boolean(row.draftUpdatedAt) &&
                    (Number.isFinite(draftTimeMs) && Number.isFinite(receivedTimeMs)
                      ? draftTimeMs > receivedTimeMs
                      : (row.draftUpdatedAt ?? '') > row.receivedAt);
                  const displayTime = draftIsNewer ? row.draftUpdatedAt! : row.receivedAt;
                  const hasDraftSnippet = Boolean(row.hasDraft && row.draftSnippet);
                  const displaySnippet = hasDraftSnippet ? row.draftSnippet : row.snippet;
                  const draftIndicator = row.hasDraft ? (
                    <span className="mail-row-draft-indicator">
                      , {row.draftCount && row.draftCount > 1 ? `Draft (${row.draftCount})` : 'Draft'}
                    </span>
                  ) : null;
                  const rowMeta = (
                    <span className="mail-row-meta">
                      {row.isPinned && <Pin size={13} strokeWidth={1.75} className="mail-pin-icon" aria-label="Pinned" />}
                      {row.isFlagged && <Star size={13} strokeWidth={1.75} className="mail-flag-icon" aria-label="Starred" />}
                      {row.hasAttachments && <Paperclip size={13} strokeWidth={1.75} aria-label="Has attachment" />}
                      {row.snoozedUntil && <SnoozedUntil at={row.snoozedUntil} zone={zone} />}
                      <time dateTime={displayTime}>{formatShortDate(displayTime, dateTimePrefs)}</time>
                    </span>
                  );
                  const rowCount = row.count > 1 && (
                    <span className="mail-row-count" title={`${row.count} messages`}>
                      {row.count}
                    </span>
                  );
                  const rowIsVIP =
                    triage.actionScopeRole !== 'drafts' &&
                    triage.actionScopeRole !== 'sent' &&
                    isRowVIPSender(row, vipEmailSet);
                  const vipIndicator = rowIsVIP ? (
                    <Crown
                      size={12}
                      strokeWidth={1.75}
                      className="mail-vip-indicator"
                      data-testid="mail-vip-indicator"
                      aria-label="VIP sender"
                    />
                  ) : null;
                  return (
                    <li
                      key={row.id}
                      className="mail-row-item"
                      data-row-id={row.id}
                      data-section-kind={sectionKind}
                      data-dragging={triage.dragRowIDs.has(row.id) ? 'true' : undefined}
                      {...rowSelection.getItemProps(row)}
                      {...rowGestures(row.id, canSwipe)}
                      draggable={!phone}
                      onDragStart={(e) => {
                        // The row item is what drags: Chromium starts no drag from a
                        // button. Dragging a selected row moves every selected row.
                        triage.startMailDrag(e, row);
                      }}
                      onDragEnd={triage.clearMailDrag}
                    >
                      <button
                        type="button"
                        className="mail-message-row"
                        data-selection-row=""
                        data-message-id={row.messageID}
                        data-conversation-id={grouping ? row.id : undefined}
                        data-unread={row.isRead ? 'false' : 'true'}
                        data-pinned={row.isPinned ? 'true' : undefined}
                        data-has-draft={row.hasDraft ? 'true' : undefined}
                        aria-current={isCurrent ? 'true' : undefined}
                        onClick={() => {
                          // Mouse and touch clicks are handled in capture by rowSelection.getItemProps;
                          // keyboard Enter/Space arrives here with detail === 0.
                          if (rowSelection.touchMode) rowSelection.select(row.id, 'toggle');
                          else rowSelection.select(row.id, 'replace');
                        }}
                      >
                        {showAccountTag && msgAccount && (
                          <>
                            <span
                              className="mail-account-tag"
                              style={{ '--mail-account-color': msgAccount.color } as CSSProperties}
                              title={msgAccount.name}
                              aria-hidden="true"
                            />
                            <span className="sr-only">{msgAccount.name}, </span>
                          </>
                        )}
                        {density === 'comfortable' ? (
                          <>
                            <span className="mail-row-lead">
                              <MailSenderAvatar sender={row.primarySender} photo={senderPhoto} />
                            </span>
                            <span className="mail-row-body">
                              <span className="mail-row-top">
                                <span className="mail-row-sender">
                                  <span className="mail-row-sender-group">
                                    {vipIndicator}
                                    <span className="mail-row-senders">{row.senders}</span>
                                    {draftIndicator}
                                  </span>
                                  {rowCount}
                                </span>
                                {rowMeta}
                              </span>
                              <span className="mail-row-subject">{row.subject || '(No subject)'}</span>
                              {displaySnippet && (
                                <span className="mail-row-snippet" data-draft-snippet={hasDraftSnippet ? 'true' : undefined}>
                                  {displaySnippet}
                                </span>
                              )}
                            </span>
                          </>
                        ) : (
                          <>
                            <span className="mail-row-top">
                              <span className="mail-row-sender">
                                <span className="mail-row-sender-group">
                                  {vipIndicator}
                                  <span className="mail-row-senders">{row.senders}</span>
                                  {draftIndicator}
                                </span>
                                {rowCount}
                              </span>
                              {rowMeta}
                            </span>
                            <span className="mail-row-subject">{row.subject || '(No subject)'}</span>
                            {displaySnippet && (
                              <span className="mail-row-snippet" data-draft-snippet={hasDraftSnippet ? 'true' : undefined}>
                                {displaySnippet}
                              </span>
                            )}
                          </>
                        )}
                      </button>
                    </li>
                  );
                };

                if (!grouped) {
                  return visibleRows.map((row) => renderRow(row));
                }

                return sections.map((section) => {
                  const collapsed = collapsedSectionKeys.has(section.key);
                  return (
                    <Fragment key={section.key}>
                      <li
                        className="mail-group-header-item"
                        data-section-kind={section.kind}
                        data-section-key={section.key}
                        data-collapsed={collapsed ? 'true' : undefined}
                      >
                        <h3 className="mail-group-heading">
                          <button
                            type="button"
                            className="mail-group-toggle"
                            aria-expanded={!collapsed}
                            data-testid={`mail-group-toggle-${section.key}`}
                            onClick={() => onToggleSection(section.key)}
                          >
                            {collapsed ? (
                              <ChevronRight size={14} strokeWidth={1.75} className="mail-group-chevron" aria-hidden="true" />
                            ) : (
                              <ChevronDown size={14} strokeWidth={1.75} className="mail-group-chevron" aria-hidden="true" />
                            )}
                            {section.kind === 'pinned' && (
                              <Pin size={12} strokeWidth={1.75} className="mail-group-pin-icon" aria-hidden="true" />
                            )}
                            <span className="mail-group-label">{section.label}</span>
                          </button>
                        </h3>
                      </li>
                      {!collapsed && section.rows.map((row) => renderRow(row, section.kind))}
                    </Fragment>
                  );
                });
              })()}
            </ul>
            <MailListEnd
              list={pagedList}
              loading="Loading older mail…"
              end={!allDateSectionsCollapsed && (listQuery.data?.pages.length ?? 0) > 1 ? 'No more mail' : undefined}
            />
          </div>
        )}
      </ContextMenu>
    </section>
  );
}
