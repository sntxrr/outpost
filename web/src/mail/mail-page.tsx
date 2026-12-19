import { useQueryClient } from '@tanstack/react-query';
import { Link, useLocation } from '@tanstack/react-router';
import { ChevronLeft, Mail } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import { useSelectionController } from '../components/selection';
import { LazyBoundary, lazyComponent } from '../components/ui/lazy-boundary';
import { SidebarSettingsLink } from '../components/ui/sidebar-settings-link';
import { useIsPhone } from '../lib/phone';
import { PillarBar, PillarBarLead, PillarLayout } from '../shell/pillar-frame';
import { pillars } from '../shell/pillars';
import { useAddToTasksController } from '../tasks/add-to-tasks';
import { mailConversationKey, mailMessageKey, type MailMessageDetail } from './api';
import { openDraft } from './compose/store';
import type { FolderDialogState } from './folder-manage';
import { FollowUpPickerDialog, type FollowUpControlHandle } from './follow-up-control';
import {
  newestEligibleSentMessageID,
  type MailActiveFollowUp,
  type MailFollowUp,
} from './follow-ups-api';
import { MailDialogs } from './mail-dialogs';
import type { MailListSort } from './mail-list-groups';
import { MailListPane } from './mail-list-pane';
import type { ListRow } from './mail-list-rows';
import { MailReadingPane } from './mail-reading-pane';
import { MailSidebar } from './mail-sidebar';
import { useMailDensity, useMailLayout } from './reading-layout';
import { MailReadingSplit } from './reading-split';
import type { MailRuleInitialDraft } from './rule-dialog';
import { buildMailRuleDraftFromMessage, type CreateRuleFromMessageRequest } from './rule-prefill';
import type { MailRuleRunPreview } from './rule-run-dialog';
import type { MailPhoneScreen, MailSearchLink } from './search';
import type { MailRouteView } from './search-query';
import { MailBulkBar } from './triage';
import {
  getSavedMailView,
  getSessionMailSelection,
  rememberMailView,
  setSessionMailSelection,
  type MailSelection,
} from './unified-nav';
import { useMailKeyboard, useMailShortcutBindings } from './use-mail-keyboard';
import { useMailPhoneScreen } from './use-mail-phone-screen';
import { useMailReading } from './use-mail-reading';
import { useMailTriage } from './use-mail-triage';
import { useMailViewData } from './use-mail-view-data';
import { isMailViewOverrideTarget } from './views-api';
import { useMailIdentities } from './identities';
import { isAddressVIP, resolveVIPTargetAddresses, useToggleMailVIP } from './vips-api';
import './mail.css';

const mailPillar = pillars.find(({ path }) => path === '/mail')!;

const LazyOutboxView = lazyComponent(() =>
  import('./outbox/outbox-view').then((m) => ({ default: m.OutboxView })),
);

const LazyDraftsView = lazyComponent(() =>
  import('./drafts/drafts-view').then((m) => ({ default: m.DraftsView })),
);

const LazyScheduledView = lazyComponent(() =>
  import('./scheduled/scheduled-view').then((m) => ({ default: m.ScheduledView })),
);

const LazyFollowUpsView = lazyComponent(() =>
  import('./follow-ups-view').then((m) => ({ default: m.FollowUpsView })),
);

export function MailPage({
  userID,
  query: filter,
  onQueryChange: setFilter,
  openMessageID,
  onMessageOpened,
  openFolderID,
  onFolderOpened,
  openMailViewID,
  onMailViewOpened,
  phoneScreen,
  sort,
  onPhoneScreen,
}: {
  userID: string;
  /** Optional folder ID deep-link from the address bar (`?folder=mfl_...`). */
  openFolderID?: string;
  /** Clears `?folder=` after MailPage selects the target folder. */
  onFolderOpened?: () => void;
  /** Optional Mail View ID deep-link from the address bar (`?mail_view=...`). */
  openMailViewID?: string;
  /** Clears `?mail_view=` after MailPage selects the target Mail View. */
  onMailViewOpened?: () => void;
  /** The view or phone screen from the address bar (`?view=`). */
  phoneScreen?: MailRouteView;
  /** Optional list ordering override (`newest` keeps pinned rows inline chronologically). */
  sort?: MailListSort;
  /** Shows a phone screen as a new history entry, or leaves one. */
  onPhoneScreen: (screen: MailPhoneScreen | undefined, how: 'push' | 'replace' | 'back') => void;
} & MailSearchLink) {
  const location = useLocation();
  const historyKey = location.state.__TSR_key ?? location.state.key ?? 'default';
  const viewCacheKey = `${userID}:${historyKey}`;
  const restored = getSavedMailView(viewCacheKey);

  // On a phone viewport Mail shows one screen at a time: mailboxes, list, message.
  const phone = useIsPhone();
  // null until the User picks a view in this session, so fresh arrivals open
  // on the configured startup inbox while returning within the session keeps
  // what the User picked.
  const [pickedSelection, setSelection] = useState<MailSelection | null>(
    () =>
      openFolderID
        ? { kind: 'folder', id: openFolderID }
        : openMailViewID
          ? { kind: 'mail_view', id: openMailViewID }
          : phoneScreen === 'follow_ups'
            ? { kind: 'follow_ups' }
            : restored !== undefined
              ? restored.selection
              : getSessionMailSelection(userID),
  );
  const queryClient = useQueryClient();
  const mailTasks = useAddToTasksController(userID, null);
  const [outboxOpen, setOutboxOpen] = useState(
    () => !openFolderID && !openMailViewID && (phoneScreen === 'outbox' || (restored?.outboxOpen ?? false)),
  );
  const [folderDialog, setFolderDialog] = useState<FolderDialogState | null>(null);
  const [manageVIPsOpen, setManageVIPsOpen] = useState(false);
  const [ruleDialog, setRuleDialog] = useState<{ key: number; initial: MailRuleInitialDraft } | null>(null);
  const [ruleRunPreview, setRuleRunPreview] = useState<MailRuleRunPreview | null>(null);
  const [followUpDialogTarget, setFollowUpDialogTarget] = useState<{
    messageID: string;
    followUp?: MailActiveFollowUp | null;
  } | null>(null);
  const [pendingPrintRowID, setPendingPrintRowID] = useState<string | null>(null);
  const ruleDialogSeqRef = useRef(0);
  const followUpRowSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const listPaneRef = useRef<HTMLElement>(null);
  const conversationToggleReadRef = useRef<(() => void) | null>(null);
  const followUpControlRef = useRef<FollowUpControlHandle | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const readingLayout = useMailLayout(userID);
  const rowDensity = useMailDensity(userID);
  const view = useMailViewData({ userID, pickedSelection, filter, outboxOpen, sort });
  const identities = useMailIdentities(userID).data;
  const ownAddresses = useMemo(() => {
    const own = new Set<string>();
    for (const account of view.accounts) if (account.email) own.add(account.email.trim().toLowerCase());
    for (const identity of identities ?? []) if (identity.email) own.add(identity.email.trim().toLowerCase());
    return own;
  }, [view.accounts, identities]);
  const toggleVIP = useToggleMailVIP(userID);

  const reading = useMailReading({
    userID,
    initialSelectedMessageID: restored?.selectedMessageID ?? null,
    openMessageID,
    onMessageOpened,
    visibleRows: view.visibleRows,
    folders: view.folders,
    grouping: view.grouping,
    markReadDelay: view.markReadDelay,
    defaultViewKey: view.defaultViewKey,
  });

  useEffect(() => {
    if (!openFolderID) return;
    const next: MailSelection = { kind: 'folder', id: openFolderID };
    setSelection(next);
    setSessionMailSelection(userID, next);
    setOutboxOpen(false);
    if (filter) setFilter('');
    onFolderOpened?.();
  }, [openFolderID, userID, filter, setFilter, onFolderOpened]);

  const handledMailViewIDRef = useRef<string | null>(null);
  const { closeReader } = reading;

  useEffect(() => {
    if (!openMailViewID) {
      handledMailViewIDRef.current = null;
      return;
    }
    if (handledMailViewIDRef.current === openMailViewID) return;
    handledMailViewIDRef.current = openMailViewID;
    const next: MailSelection = { kind: 'mail_view', id: openMailViewID };
    setSelection(next);
    setSessionMailSelection(userID, next);
    setOutboxOpen(false);
    closeReader(true);
    if (filter) setFilter('');
    onMailViewOpened?.();
  }, [openMailViewID, userID, filter, setFilter, closeReader, onMailViewOpened]);

  useEffect(() => {
    rememberMailView(viewCacheKey, { selection: pickedSelection, selectedMessageID: reading.selectedMessageID, outboxOpen });
  }, [viewCacheKey, pickedSelection, reading.selectedMessageID, outboxOpen]);

  useEffect(() => {
    if (pendingPrintRowID && reading.selectedMessageID !== pendingPrintRowID) {
      setPendingPrintRowID(null);
    }
  }, [pendingPrintRowID, reading.selectedMessageID]);

  function openRowFromList(row: ListRow) {
    if (row.id.startsWith('drf_')) {
      void openDraft(row.id).catch(() => undefined);
      return;
    }
    reading.handleSelectMessage(row.id);
    if (view.search.active) reading.setPinnedMessageID(row.id);
  }

  function handlePrintRow(row: ListRow) {
    if (row.id !== reading.selectedSummary?.id) {
      openRowFromList(row);
    }
    setPendingPrintRowID(row.id);
  }

  function handleCreateRuleFromMessage(req: CreateRuleFromMessageRequest) {
    const seq = ++ruleDialogSeqRef.current;
    if (req.listID !== undefined) {
      setRuleDialog({ key: seq, initial: buildMailRuleDraftFromMessage(req) });
      return;
    }
    const cached = queryClient.getQueryData<MailMessageDetail>(mailMessageKey(userID, req.messageID));
    if (cached) {
      setRuleDialog({
        key: seq,
        initial: buildMailRuleDraftFromMessage({
          accountID: cached.account_id || req.accountID,
          from: cached.from ?? req.from,
          listID: cached.list_id ?? '',
        }),
      });
      return;
    }
    void queryClient
      .fetchQuery({
        queryKey: mailMessageKey(userID, req.messageID),
        queryFn: async ({ signal }) =>
          requireData(
            await apiClient.GET('/api/v1/mail/messages/{id}', {
              signal,
              params: { path: { id: req.messageID } },
            }),
          ),
      })
      .then((detail) => {
        if (!mountedRef.current || ruleDialogSeqRef.current !== seq) return;
        setRuleDialog({
          key: seq,
          initial: buildMailRuleDraftFromMessage({
            accountID: detail.account_id || req.accountID,
            from: detail.from ?? req.from,
            listID: detail.list_id ?? '',
          }),
        });
      })
      .catch(() => {
        if (!mountedRef.current || ruleDialogSeqRef.current !== seq) return;
        setRuleDialog({
          key: seq,
          initial: buildMailRuleDraftFromMessage(req),
        });
      });
  }

  const rowSelection = useSelectionController<ListRow>({
    items: view.selectableRows,
    getKey: (row) => row.id,
    resetKey: view.selectionScopeKey,
    enabled: view.listInteractive,
    onPlainSelect: openRowFromList,
    onOpen: openRowFromList,
    focusSelector: '.mail-message-row',
    // Touch long-press is coordinated by useRowGestures so swipes and scroll-cancel share one gesture tracker.
    longPress: false,
  });

  // Sync restored or ?message=-opened single item into the shared selection highlight.
  const syncedInitialRef = useRef(false);
  useEffect(() => {
    if (syncedInitialRef.current) return;
    syncedInitialRef.current = true;
    if (restored?.selectedMessageID) rowSelection.setSingle(restored.selectedMessageID);
  }, [restored?.selectedMessageID, rowSelection]);
  useEffect(() => {
    if (openMessageID) rowSelection.setSingle(openMessageID);
  }, [openMessageID, rowSelection]);

  // Keep rows hidden inside collapsed sections out of selection state so
  // re-expanding never resurrects stale selections and keyboard/bulk triage
  // never targets hidden messages. If the currently open row moves into a
  // different collapsed section (e.g. clicking Pin while Pinned is collapsed,
  // or Unpin while Today is collapsed), expand that destination section so the
  // reading pane stays open instead of closing unexpectedly.
  const openSectionKey = reading.selectedMessageID
    ? view.sections.find((s) => s.rows.some((r) => r.id === reading.selectedMessageID))?.key ?? null
    : null;
  const prevOpenSectionRef = useRef<{
    scopeKey: string;
    messageID: string | null;
    sectionKey: string | null;
  }>({
    scopeKey: view.selectionScopeKey,
    messageID: reading.selectedMessageID,
    sectionKey: openSectionKey,
  });

  function handleToggleSection(sectionKey: string) {
    const { nowCollapsed, rowIDs } = view.toggleSection(sectionKey);
    if (nowCollapsed) {
      for (const id of rowIDs) rowSelection.deselect(id);
    }
  }

  function handleToggleAllDateSections() {
    if (view.allDateSectionsCollapsed) {
      view.expandAllDateSections();
      return;
    }
    const { rowIDs } = view.collapseAllDateSections();
    for (const id of rowIDs) rowSelection.deselect(id);
  }
  useLayoutEffect(() => {
    const prev = prevOpenSectionRef.current;
    const movedOpenIntoCollapsed =
      prev.scopeKey === view.selectionScopeKey &&
      prev.messageID !== null &&
      prev.messageID === reading.selectedMessageID &&
      prev.sectionKey !== null &&
      openSectionKey !== null &&
      prev.sectionKey !== openSectionKey &&
      view.collapsedSectionKeys.has(openSectionKey);
    prevOpenSectionRef.current = {
      scopeKey: view.selectionScopeKey,
      messageID: reading.selectedMessageID,
      sectionKey: openSectionKey,
    };
    if (movedOpenIntoCollapsed && openSectionKey !== null) {
      view.expandSection(openSectionKey);
      return;
    }
    if (view.collapsedRowIDs.size === 0 || rowSelection.selectedIds.size === 0) return;
    for (const id of rowSelection.selectedIds) {
      if (view.collapsedRowIDs.has(id)) rowSelection.deselect(id);
    }
  }, [
    openSectionKey,
    reading.selectedMessageID,
    rowSelection,
    view,
    view.collapsedRowIDs,
    view.collapsedSectionKeys,
    view.selectionScopeKey,
  ]);

  const shortcutBindings = useMailShortcutBindings(view.shortcuts);
  const selectedRows = rowSelection.selectedItems;
  const selecting = rowSelection.bulkActive;

  const triage = useMailTriage({
    userID,
    selection: view.selection,
    selectedFolderRole: view.selectedFolderRole,
    searchActive: view.search.active,
    selectionScopeKey: view.selectionScopeKey,
    folders: view.folders,
    visibleRows: view.visibleRows,
    rowSelection,
    selectedMessageID: reading.selectedMessageID,
    pinnedMessageID: reading.pinnedMessageID,
    setPinnedMessageID: reading.setPinnedMessageID,
    selectedSummary: reading.selectedSummary,
    readingConversation: reading.readingConversation,
    activeMessage: reading.activeMessage,
    handleSelectMessage: reading.handleSelectMessage,
    zone: view.zone,
    shortcutBindings,
  });

  function handleOpenFollowUpForRow(row: ListRow) {
    if (row.id.startsWith('drf_')) return;
    if (row.folderRole === 'trash' || row.folderRole === 'spam' || row.folderRole === 'drafts') return;
    const seq = ++followUpRowSeqRef.current;
    if (row.id.startsWith('thr_')) {
      const folderRolesByID = new Map(view.folders.map((f) => [f.id, f.role ?? '']));
      void queryClient
        .fetchQuery({
          queryKey: mailConversationKey(userID, row.id, view.includeTrash),
          queryFn: async ({ signal }) =>
            requireData(
              await apiClient.GET('/api/v1/mail/conversations/{id}', {
                signal,
                params: {
                  path: { id: row.id },
                  query: view.includeTrash ? { include_trash: true } : undefined,
                },
              }),
            ),
        })
        .then((conv) => {
          if (!mountedRef.current || followUpRowSeqRef.current !== seq) return;
          const sentMsgID = newestEligibleSentMessageID(conv.messages ?? [], folderRolesByID);
          if (!sentMsgID) return;
          setFollowUpDialogTarget({ messageID: sentMsgID, followUp: conv.follow_up ?? null });
        })
        .catch(() => undefined);
      return;
    }
    const inSentScope =
      row.folderRole === 'sent' ||
      (!view.search.active &&
        (view.selectedFolderRole === 'sent' ||
          (view.selection.kind === 'unified' && view.selection.id === 'sent')));
    if (!inSentScope) return;
    setFollowUpDialogTarget({ messageID: row.messageID, followUp: null });
  }

  const listKeyActive =
    view.accounts.length > 0 &&
    view.listInteractive &&
    folderDialog === null &&
    !manageVIPsOpen &&
    ruleDialog === null &&
    ruleRunPreview === null &&
    followUpDialogTarget === null &&
    triage.moveRows === null &&
    triage.viewsPickerRows === null &&
    triage.snoozeRows === null &&
    triage.confirmDelete === null &&
    !reading.sourceOpen;

  const isReading = reading.selectedSummary !== null;

  useMailKeyboard({
    listKeyActive,
    shortcutsDisabled:
      outboxOpen ||
      (view.followUpsOpen && !isReading) ||
      view.scheduledOpen ||
      view.draftsOpen ||
      folderDialog !== null ||
      manageVIPsOpen ||
      ruleDialog !== null ||
      ruleRunPreview !== null ||
      followUpDialogTarget !== null ||
      triage.moveRows !== null ||
      triage.viewsPickerRows !== null ||
      triage.snoozeRows !== null,
    listPaneRef,
    view,
    rowSelection,
    reading,
    triage,
    conversationToggleReadRef,
    followUpControlRef,
    onOpenFollowUpForRow: handleOpenFollowUpForRow,
    openRowFromList,
  });

  const routePhoneScreen: MailPhoneScreen | undefined =
    phoneScreen === 'mailboxes' || phoneScreen === 'message' ? phoneScreen : undefined;
  const { screen, showPhoneScreen, leavePhoneScreen } = useMailPhoneScreen({
    phone,
    phoneScreen: routePhoneScreen,
    onPhoneScreen,
    isReading,
    onCloseMessage: () => reading.closeReader(),
  });

  // Direct deep-link to Mail Outbox (`/mail?view=outbox`) or Follow-ups
  // (`/mail?view=follow_ups`), including when Mail is already mounted (e.g.
  // Command Palette jump or Notification Bell).
  // Deferred clearing mirrors `pendingClearSearchRef`: when leaving the phone
  // Mailboxes overlay via `history.back()`, the pop can land on `?view=outbox`
  // or `?view=follow_ups` from before; we replace it with `undefined` instead
  // of reopening that view.
  const pendingClearRouteViewRef = useRef(false);
  const lastRouteViewRef = useRef<MailRouteView | undefined>(undefined);
  useEffect(() => {
    const prev = lastRouteViewRef.current;
    lastRouteViewRef.current = phoneScreen;
    if (pendingClearRouteViewRef.current && routePhoneScreen !== 'mailboxes') {
      pendingClearRouteViewRef.current = false;
      if (phoneScreen === 'outbox' || phoneScreen === 'follow_ups') onPhoneScreen(undefined, 'replace');
      return;
    }
    if (phoneScreen === 'outbox' && prev !== 'outbox' && prev !== 'mailboxes' && prev !== 'message') {
      setOutboxOpen(true);
      reading.closeReader(true);
      if (filter.trim() !== '') setFilter('');
      return;
    }
    if (phoneScreen === 'follow_ups' && prev !== 'follow_ups' && prev !== 'mailboxes' && prev !== 'message') {
      const next: MailSelection = { kind: 'follow_ups' };
      setOutboxOpen(false);
      setSelection(next);
      setSessionMailSelection(userID, next);
      if (!openMessageID) reading.closeReader(true);
      if (filter.trim() !== '') setFilter('');
    }
  }, [phoneScreen, routePhoneScreen, filter, setFilter, reading, onPhoneScreen, userID, openMessageID]);

  // Searching replaces the Outbox or Follow-ups view; drop `?view=outbox` /
  // `?view=follow_ups` so opening a phone search result (`?view=message`) and
  // pressing Back returns to search results rather than reopening that view.
  useEffect(() => {
    if (view.search.active && (phoneScreen === 'outbox' || phoneScreen === 'follow_ups')) {
      onPhoneScreen(undefined, 'replace');
    }
  }, [view.search.active, phoneScreen, onPhoneScreen]);

  // On phones the Mailboxes overlay is its own history entry (`?view=mailboxes`),
  // so leaving it calls `history.back()`. Defer clearing `?q=` until that pop
  // settles so the back navigation does not restore the previous query.
  const pendingClearSearchRef = useRef(false);
  useEffect(() => {
    if (!pendingClearSearchRef.current || routePhoneScreen === 'mailboxes') return;
    pendingClearSearchRef.current = false;
    if (filter.trim() !== '') setFilter('');
  }, [routePhoneScreen, filter, setFilter]);

  function clearActiveSearch() {
    if (filter.trim() === '') return;
    if (routePhoneScreen === 'mailboxes') {
      pendingClearSearchRef.current = true;
      return;
    }
    setFilter('');
  }

  function selectView(next: MailSelection) {
    clearActiveSearch();
    if (routePhoneScreen === 'mailboxes') {
      pendingClearRouteViewRef.current = true;
      leavePhoneScreen('mailboxes');
    } else if (phoneScreen === 'outbox' || (phoneScreen === 'follow_ups' && next.kind !== 'follow_ups')) {
      onPhoneScreen(undefined, 'replace');
    }
    setOutboxOpen(false);
    setSessionMailSelection(userID, next);
    setSelection(next);
    reading.closeReader(true);
  }

  function selectOutbox() {
    clearActiveSearch();
    pendingClearRouteViewRef.current = false;
    if (phoneScreen === 'follow_ups') onPhoneScreen(undefined, 'replace');
    leavePhoneScreen('mailboxes');
    setOutboxOpen(true);
  }

  function openFollowUpItem(item: MailFollowUp) {
    const targetID =
      view.grouping && item.thread_id
        ? item.thread_id
        : item.sent_message_id || item.thread_id;
    if (!targetID) return;
    reading.handleSelectMessage(targetID);
    reading.setPinnedMessageID(targetID);
  }

  const mailboxesButton = (
    <button type="button" className="mail-mailboxes-button" onClick={() => showPhoneScreen('mailboxes')}>
      <ChevronLeft size={20} aria-hidden="true" />
      <span>Mailboxes</span>
    </button>
  );
  const readerSolePane = readingLayout.layout === 'list' && isReading;
  const readerBarReplaced = selecting && readingLayout.layout === 'right_split' && !phone;

  const bulkVIPTargets = useMemo(
    () => resolveVIPTargetAddresses(selectedRows, triage.actionScopeRole, ownAddresses, view.vipEmailSet),
    [selectedRows, triage.actionScopeRole, ownAddresses, view.vipEmailSet],
  );
  const bulkAllVIP =
    bulkVIPTargets.length > 0 && bulkVIPTargets.every((addr) => isAddressVIP(view.vipEmailSet, addr));

  return (
    <PillarLayout
      pillar={mailPillar}
      barLayout="panes"
      sidebarFooter={<SidebarSettingsLink to="/settings/mail" label="Mail settings" testID="mail-settings-link" />}
      sidebar={
        <MailSidebar
          userID={userID}
          phone={phone}
          outboxOpen={outboxOpen}
          view={view}
          selectedRows={selectedRows}
          triage={triage}
          onSelectView={selectView}
          onSelectOutbox={selectOutbox}
          onOpenFolderDialog={setFolderDialog}
        />
      }
    >
      <div
        className="work-surface mail-surface"
        data-testid="mail-surface"
        data-mail-screen={screen}
        data-selecting={selecting ? '' : undefined}
      >
        {view.accountsLoaded && view.accounts.length === 0 ? (
          <>
            <PillarBar className="mail-empty-bar">
              <PillarBarLead hideOnPhone divider={false} />
            </PillarBar>
            <div className="mail-empty-onboarding" data-testid="mail-no-accounts">
              <div className="empty-state">
                <span className="empty-icon">
                  <Mail size={24} strokeWidth={1.5} aria-hidden="true" />
                </span>
                <h2>Connect a Mail Account</h2>
                <p>Connect an IMAP Mail Account in Settings to read your Inbox here.</p>
                <Link to="/settings/mail" className="primary-button">
                  Open Mail settings
                </Link>
              </div>
            </div>
          </>
        ) : outboxOpen && !view.search.active ? (
          <LazyBoundary label="Outbox">
            <LazyOutboxView userID={userID} mailboxes={mailboxesButton} lead={<PillarBarLead hideOnPhone />} />
          </LazyBoundary>
        ) : view.scheduledOpen ? (
          <LazyBoundary label="Scheduled">
            <LazyScheduledView userID={userID} accounts={view.accounts} zone={view.zone} mailboxes={mailboxesButton} lead={<PillarBarLead hideOnPhone />} />
          </LazyBoundary>
        ) : view.draftsOpen ? (
          <LazyBoundary label="Drafts">
            <LazyDraftsView
              userID={userID}
              accounts={view.accounts}
              title={view.headingLabel}
              phone={phone}
              mailboxes={mailboxesButton}
              lead={<PillarBarLead hideOnPhone />}
              accountID={view.selectedFolder?.account_id}
              folder={view.selectedFolder}
              syncPending={view.syncPending}
              shortcuts={view.shortcuts}
              onSync={view.selectedFolder ? view.handleSyncAll : undefined}
              onEmptyFolder={(folder) => setFolderDialog({ kind: 'empty', folder })}
            />
          </LazyBoundary>
        ) : (
          <>
            {selecting && (!phone || screen === 'list') && (
              <MailBulkBar
                count={selectedRows.length}
                touchMode={rowSelection.touchMode}
                leading={<PillarBarLead hideOnPhone />}
                available={triage.bulkActions}
                pinned={selectedRows.every((row) => row.isPinned)}
                flagged={selectedRows.every((row) => row.isFlagged)}
                unread={selectedRows.some((row) => !row.isRead)}
                pending={triage.mailActionPending || toggleVIP.isPending}
                shortcuts={shortcutBindings}
                onAction={(action) => triage.runAction(action, selectedRows, triage.bulkActions)}
                onClear={rowSelection.clear}
                onMove={triage.openMovePicker}
                onMailViews={
                  triage.canEditMailViews(selectedRows)
                    ? () => triage.setViewsPickerRows(selectedRows)
                    : undefined
                }
                mailViewsPlacement="inline"
                vipAction={
                  bulkVIPTargets.length > 0
                    ? {
                        isVIP: bulkAllVIP,
                        onToggle: () => {
                          toggleVIP.mutate({ addresses: bulkVIPTargets, remove: bulkAllVIP });
                          rowSelection.clear();
                        },
                      }
                    : undefined
                }
                vipPlacement="inline"
                removeFromView={
                  !view.search.active &&
                  view.activeMailView &&
                  isMailViewOverrideTarget(view.activeMailView) &&
                  triage.canEditMailViews(selectedRows)
                    ? {
                        name: view.activeMailView.name,
                        onRemove: () => triage.runMailViewOverride(view.activeMailView!, 'manual_remove', selectedRows),
                      }
                    : undefined
                }
                snooze={triage.snoozeMenu('icon', selectedRows)}
              />
            )}
            <MailReadingSplit
              layout={readingLayout.layout}
              reading={isReading}
              list={
                view.followUpsOpen ? (
                  <LazyBoundary label="Follow-ups">
                    <LazyFollowUpsView
                      userID={userID}
                      accounts={view.accounts}
                      zone={view.zone}
                      selectedTargetID={reading.selectedMessageID}
                      onOpenItem={openFollowUpItem}
                      mailboxes={mailboxesButton}
                      lead={<PillarBarLead hideOnPhone />}
                    />
                  </LazyBoundary>
                ) : (
                  <MailListPane
                    userID={userID}
                    phone={phone}
                    listPaneRef={listPaneRef}
                    readerSolePane={readerSolePane}
                    selecting={selecting}
                    mailboxesButton={mailboxesButton}
                    filter={filter}
                    onFilterChange={setFilter}
                    readingLayout={readingLayout}
                    rowDensity={rowDensity}
                    view={view}
                    rowSelection={rowSelection}
                    reading={reading}
                    triage={triage}
                    mailTasks={mailTasks}
                    conversationToggleReadRef={conversationToggleReadRef}
                    onOpenFolderDialog={setFolderDialog}
                    onToggleSection={handleToggleSection}
                    onToggleAllDateSections={handleToggleAllDateSections}
                    onCreateRule={handleCreateRuleFromMessage}
                    onPrintRow={handlePrintRow}
                    onOpenManageVIPs={() => setManageVIPsOpen(true)}
                    ownAddresses={ownAddresses}
                  />
                )
              }
              reader={
                <MailReadingPane
                  userID={userID}
                  phone={phone}
                  readerSolePane={readerSolePane}
                  selecting={selecting}
                  readerBarReplaced={readerBarReplaced}
                  shortcutBindings={shortcutBindings}
                  mailTasks={mailTasks}
                  conversationToggleReadRef={conversationToggleReadRef}
                  followUpControlRef={followUpControlRef}
                  view={view}
                  reading={reading}
                  triage={triage}
                  pendingPrintRowID={pendingPrintRowID}
                  onPrintHandled={() => setPendingPrintRowID(null)}
                  onCreateRule={handleCreateRuleFromMessage}
                />
              }
            />
          </>
        )}
      </div>

      <MailDialogs
        userID={userID}
        view={view}
        reading={reading}
        triage={triage}
        taskPickerDialog={mailTasks.pickerDialog}
        folderDialog={folderDialog}
        onCloseFolderDialog={() => setFolderDialog(null)}
        manageVIPsOpen={manageVIPsOpen}
        onCloseManageVIPs={() => setManageVIPsOpen(false)}
        ruleDialog={ruleDialog}
        onCloseRuleDialog={() => setRuleDialog(null)}
        ruleRunPreview={ruleRunPreview}
        onOpenRuleRunPreview={(preview) => setRuleRunPreview(preview)}
        onCloseRuleRunPreview={() => setRuleRunPreview(null)}
        listPaneRef={listPaneRef}
        onClearSelectionAndReader={() => {
          rowSelection.clear();
          reading.closeReader();
        }}
      />
      {followUpDialogTarget && (
        <FollowUpPickerDialog
          userID={userID}
          messageID={followUpDialogTarget.messageID}
          initialFollowUp={followUpDialogTarget.followUp}
          zone={view.zone}
          onClose={() => setFollowUpDialogTarget(null)}
        />
      )}
    </PillarLayout>
  );
}
