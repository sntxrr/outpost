import { Ellipsis, FolderInput, Library, Trash2, X } from 'lucide-react';
import { useRef, useState, type RefObject } from 'react';
import { SelectionCount } from '../components/selection';
import { ContextMenu, ContextMenuActionList, defineContextMenuActions } from '../components/ui/context-menu';
import { IconButton, Tip } from '../components/ui/icon-button';
import { Menu, MenuItem, MenuLinkItem, MenuTrigger } from '../components/ui/menu';
import { formatBulkTrashToast } from '../components/ui/trash-toast';
import { formatRecipient } from '../mail/compose/recipient-suggestions';
import { openCompose } from '../mail/compose/store';
import { PillarBar, PillarBarLead } from '../shell/pillar-frame';
import { useAddToTasksController } from '../tasks/add-to-tasks';
import { contactCount } from './address-book-sidebar';
import { selectionLabel } from './contact-bulk-dialog';
import { RawVCardDialog } from './contact-card';
import { AddToGroupMenu, GroupAssignment } from './contact-groups';
import { ContactList, displayName, type ContactListHandle, type ContactRevealTarget, type ContactSort } from './contact-list';
import { ContactImport, type ContactImportHandle } from './contact-transfer';
import { EmptyContacts } from './contacts-detail-pane';
import { isStale, type BulkDialogState, type ContactSummary, type SelectedContact } from './contacts-types';
import { ContactSearch } from './search';
import type { ContactsData } from './use-contacts-data';
import type { ContactsDrag } from './use-contacts-drag';
import { formatBulkFailure, type ContactsMutations } from './use-contacts-mutations';
import type { ContactsSelection } from './use-contacts-selection';

interface ContactContextTarget {
  row: ContactSummary;
  writable: boolean;
  busy: boolean;
  noDestination: boolean;
  exportPending: boolean;
  inEditMode: boolean;
  onEdit: () => void;
  onEmail: () => void;
  onAddToTasksNew: () => void;
  onAddToTasksExisting: () => void;
  onAddToGroup: () => void;
  onMove: () => void;
  onCopy: () => void;
  onExport: () => void;
  onViewRawVCard: () => void;
  onMerge: () => void;
  onDelete: () => void;
}

const contactContextActions = defineContextMenuActions<ContactContextTarget>([
  {
    id: 'edit',
    label: 'Edit',
    scope: 'single',
    visible: ({ target }) => target.writable,
    disabled: ({ target }) => target.busy,
    onSelect: ({ target }) => target.onEdit(),
  },
  {
    id: 'email',
    label: 'Email',
    scope: 'single',
    visible: ({ target }) => Boolean(target.row.email?.includes('@')),
    disabled: ({ target }) => target.busy,
    onSelect: ({ target }) => target.onEmail(),
  },
  {
    id: 'add-to-tasks-new',
    label: 'Add to Tasks: New task',
    scope: 'single',
    separatorBefore: true,
    disabled: ({ target }) => target.busy,
    onSelect: ({ target }) => target.onAddToTasksNew(),
  },
  {
    id: 'add-to-tasks-existing',
    label: 'Add to a task…',
    scope: 'single',
    disabled: ({ target }) => target.busy,
    onSelect: ({ target }) => target.onAddToTasksExisting(),
  },
  {
    id: 'add-to-group',
    label: 'Add to group…',
    scope: 'batch',
    separatorBefore: true,
    visible: ({ target }) => target.writable,
    disabled: ({ target }) => target.busy,
    onSelect: ({ target }) => target.onAddToGroup(),
  },
  {
    id: 'move',
    label: 'Move to address book…',
    scope: 'batch',
    visible: ({ target }) => target.writable,
    disabled: ({ target }) => target.busy || target.noDestination,
    onSelect: ({ target }) => target.onMove(),
  },
  {
    id: 'copy',
    label: 'Copy to address book…',
    scope: 'batch',
    disabled: ({ target }) => target.busy || target.noDestination,
    onSelect: ({ target }) => target.onCopy(),
  },
  {
    id: 'export',
    label: 'Export vCard',
    scope: 'batch',
    disabled: ({ target }) => target.busy || target.exportPending,
    onSelect: ({ target }) => target.onExport(),
  },
  {
    id: 'view-vcard',
    label: 'View raw vCard',
    scope: 'single',
    disabled: ({ target }) => target.busy,
    onSelect: ({ target }) => target.onViewRawVCard(),
  },
  {
    id: 'merge',
    label: 'Merge…',
    scope: 'batch',
    visible: ({ target, count }) => target.writable && count >= 2,
    disabled: ({ target }) => target.busy || target.inEditMode,
    onSelect: ({ target }) => target.onMerge(),
  },
  {
    id: 'delete',
    label: 'Move to Trash',
    scope: 'batch',
    tone: 'danger',
    separatorBefore: true,
    visible: ({ target }) => target.writable,
    disabled: ({ target }) => target.busy,
    onSelect: ({ target }) => target.onDelete(),
  },
]);

export interface ContactsListPaneProps {
  userID: string;
  contactID: string;
  groupID: string;
  query: string;
  allBooks?: boolean;
  searchShowing: boolean;
  sort: ContactSort;
  mode: 'new' | 'edit' | undefined;
  phone: boolean;
  selectionBarActive: boolean;
  assignmentGroupID: string;
  data: ContactsData;
  mutations: ContactsMutations;
  selectionState: ContactsSelection;
  drag: ContactsDrag;
  exportPending: boolean;
  importerRef: RefObject<ContactImportHandle | null>;
  listHandleRef: RefObject<ContactListHandle | null>;
  moreForSelectionRef: RefObject<HTMLButtonElement | null>;
  onQueryChange: (query: string) => void;
  onAllBooksTaken?: () => void;
  onSearchShowingChange: (showing: boolean) => void;
  onSortChange: (sort: ContactSort) => void;
  onOpenLists: () => void;
  onImported: (bookID: string) => void;
  onSelectSearchHit: (id: string, book: string, trashed?: boolean, addressBookTrashID?: string) => void;
  onExportSelected: (ids: string[]) => void;
  onOpenBulkDialog: (dialog: BulkDialogState) => void;
  onOpenMergeDialog: (contacts: SelectedContact[]) => void;
  onOpenGroupDialog: (contacts: SelectedContact[]) => void;
  onClearAssignmentGroup: () => void;
  onNewContact: () => void;
  onEditRow: (id: string) => void;
  revealTarget?: ContactRevealTarget;
  revealedID?: string;
  onRevealScrolled?: (seq: number) => void;
  listHidden?: boolean;
}

export function ContactsListPane({
  userID,
  contactID,
  groupID,
  query,
  allBooks,
  searchShowing,
  sort,
  mode,
  phone,
  selectionBarActive,
  assignmentGroupID,
  data,
  mutations,
  selectionState,
  drag,
  exportPending,
  importerRef,
  listHandleRef,
  moreForSelectionRef,
  onQueryChange,
  onAllBooksTaken,
  onSearchShowingChange,
  onSortChange,
  onOpenLists,
  onImported,
  onSelectSearchHit,
  onExportSelected,
  onOpenBulkDialog,
  onOpenMergeDialog,
  onOpenGroupDialog,
  onClearAssignmentGroup,
  onNewContact,
  onEditRow,
  revealTarget,
  revealedID,
  onRevealScrolled,
  listHidden = false,
}: ContactsListPaneProps) {
  const {
    books,
    addressBooks,
    detail,
    activeBook,
    writableSource,
    readOnlySource,
    syncedSource,
    noDestination,
    heldDeletes,
    list,
    rows,
    rowsByID,
    shownCount,
    listName,
  } = data;
  const { save, bulk, merge, busy, changed, deleteContacts } = mutations;
  const {
    selection,
    resolveSingleContact,
    selectedContacts,
    selectedIDs,
    allSelected,
    selectAll,
    endSelection,
  } = selectionState;

  const groupScope = { userID, bookID: activeBook };
  const contactTasks = useAddToTasksController(userID, null);
  const [rawVCardID, setRawVCardID] = useState<string | null>(null);
  const skipContextFinalFocusRef = useRef(false);
  const error = books.error || list.error || detail.error || (changed || mode ? null : save.error);
  const bulkFailure = formatBulkFailure(bulk.error, bulk.variables?.action, bulk.variables?.contacts ?? selectedContacts);

  const moreMenu = (
    <Menu side="bottom" align="end" trigger={<MenuTrigger render={<IconButton icon={Ellipsis} label="More contact actions" disabled={busy} />} />}>
      <MenuItem className="menu-item" disabled={busy} onClick={() => importerRef.current?.open()}>
        {importerRef.current?.running ? 'View vCard import…' : 'Import vCard…'}
      </MenuItem>
      {activeBook && <MenuLinkItem className="menu-item" download
        href={groupID ? `/api/v1/contact-groups/${groupID}/export` : `/api/v1/address-books/${activeBook}/export`}>
        {groupID ? 'Export this group' : 'Export address book'}
      </MenuLinkItem>}
    </Menu>
  );

  function resolveContextContacts(row: ContactSummary, count: number): SelectedContact[] {
    if (count > 1 || (selection.isSelected(row.id) && selectedContacts.length > 0)) {
      return selectedContacts;
    }
    return [resolveSingleContact(row)];
  }

  function buildContactContextTarget(row: ContactSummary, count: number): ContactContextTarget {
    const targets = resolveContextContacts(row, count);
    const name = displayName(row);
    return {
      row,
      writable: Boolean(writableSource),
      busy,
      noDestination,
      exportPending,
      inEditMode: Boolean(mode),
      onEdit: () => {
        skipContextFinalFocusRef.current = true;
        onEditRow(row.id);
      },
      onEmail: () => {
        if (!row.email) return;
        skipContextFinalFocusRef.current = true;
        openCompose({ to: [formatRecipient({ name, address: row.email })] });
      },
      onAddToTasksNew: () => {
        skipContextFinalFocusRef.current = true;
        contactTasks.startNewTask({ kind: 'contact', id: row.id, title: name });
      },
      onAddToTasksExisting: () => {
        skipContextFinalFocusRef.current = true;
        contactTasks.openExistingPicker({ kind: 'contact', id: row.id, title: name });
      },
      onAddToGroup: () => {
        skipContextFinalFocusRef.current = true;
        onOpenGroupDialog(targets);
      },
      onMove: () => {
        skipContextFinalFocusRef.current = true;
        onOpenBulkDialog({ action: 'move', contacts: targets });
      },
      onCopy: () => {
        skipContextFinalFocusRef.current = true;
        onOpenBulkDialog({ action: 'copy', contacts: targets });
      },
      onExport: () => {
        onExportSelected(targets.map(({ id }) => id));
      },
      onViewRawVCard: () => {
        skipContextFinalFocusRef.current = true;
        setRawVCardID(row.id);
      },
      onMerge: () => {
        skipContextFinalFocusRef.current = true;
        onOpenMergeDialog(targets);
      },
      onDelete: () => {
        if (targets.length === 1) {
          deleteContacts(targets);
          return;
        }
        skipContextFinalFocusRef.current = true;
        onOpenBulkDialog({ action: 'delete', contacts: targets });
      },
    };
  }

  return (
    <section className="contacts-list" aria-label="Contact list">
      {selectionBarActive && (
        <PillarBar selecting overlay className="contact-bulk-bar" data-testid="contacts-bulk-bar">
          <PillarBarLead hideOnPhone />
          <SelectionCount count={selection.count} touchMode={selection.touchMode} onDone={endSelection} />
          <div className="contact-bulk-toolbar" role="toolbar" aria-label="Selected contacts">
            {writableSource && <AddToGroupMenu scope={groupScope} contactIDs={selectedIDs} disabled={busy}
              complete={() => selection.clear()} />}
            {writableSource && <IconButton icon={FolderInput} aria-label="Move to address book"
              label={noDestination ? 'Create another Address Book to move or copy Contacts.' : 'Move to address book'}
              disabled={busy || !selectedContacts.length} aria-disabled={noDestination || undefined}
              onClick={() => {
                if (noDestination) return;
                onOpenBulkDialog({ action: 'move', contacts: selectedContacts });
              }} />}
            {writableSource && <IconButton icon={Trash2} label="Move to Trash" tone="danger" disabled={busy || !selectedContacts.length}
              onClick={() => onOpenBulkDialog({ action: 'delete', contacts: selectedContacts })} />}
            <Menu side="bottom" align="end" trigger={<MenuTrigger render={<IconButton ref={moreForSelectionRef} icon={Ellipsis}
              label="More for selected contacts" disabled={busy} />} />}>
              <MenuItem className="menu-item" disabled={allSelected || list.isFetchingNextPage || list.isLoadingTop} onClick={() => void selectAll()}>Select all</MenuItem>
              <MenuItem className="menu-item" disabled={!selectedContacts.length || exportPending} onClick={() => onExportSelected(selectedIDs)}>
                Export vCard
              </MenuItem>
              <MenuItem className="menu-item" disabled={!selectedContacts.length || noDestination}
                onClick={() => onOpenBulkDialog({ action: 'copy', contacts: selectedContacts, fromMoreMenu: true })}>
                {noDestination ? 'Copy to address book (create another first)' : 'Copy to address book'}
              </MenuItem>
              {writableSource && selectedContacts.length >= 2 && <MenuItem className="menu-item" disabled={!!mode}
                onClick={() => onOpenMergeDialog(selectedContacts)}>Merge</MenuItem>}
            </Menu>
          </div>
          {!selection.touchMode && (
            <IconButton
              icon={X}
              label="Clear selection"
              className="pillar-bar-selection-clear"
              onClick={endSelection}
            />
          )}
        </PillarBar>
      )}
      <PillarBar className="contacts-list-bar" replaced={selectionBarActive}>
        <PillarBarLead hideOnPhone />
        {phone && (
          <Tip side="bottom" label="Address books and groups">
            <button type="button" className="contacts-lists-button" disabled={busy}
              aria-haspopup="dialog" onClick={onOpenLists}>
              <Library size={16} strokeWidth={1.5} aria-hidden="true" /><span>Lists</span>
            </button>
          </Tip>
        )}
        {listName && <span className="contacts-bar-title">{listName}</span>}
        <div className="pillar-bar-actions">
          {moreMenu}
        </div>
      </PillarBar>
      <div className="contacts-list-body">
        {error && <p role="alert">{error.message}</p>}
        {bulk.error && <p className="contact-bulk-feedback" role="alert">{bulkFailure}</p>}
        <p className="contact-bulk-feedback" role="status">
          {bulk.data && (bulk.variables?.destination
            ? `${bulk.variables.action === 'copy' ? 'Copied' : 'Moved'} ${selectionLabel(bulk.data.count)} to ${bulk.variables.destination.name}.`
            : `${formatBulkTrashToast(bulk.data.count, 'contact').message}.`)}
        </p>
        {merge.error && <p role="alert">{isStale(merge.error)
          ? 'A selected Contact changed. Select the current Contacts and try again.'
          : merge.error.message}</p>}
        {merge.data && <p role="status">Merged into {displayName(merge.data.card)}.</p>}
        <ContactImport
          handle={importerRef}
          userID={userID}
          books={addressBooks.filter(({ writable }) => writable)}
          activeBook={activeBook}
          imported={onImported}
        />
        <ContactSearch
          userID={userID}
          activeBook={activeBook}
          draft={query}
          books={addressBooks}
          setDraft={onQueryChange}
          allBooks={allBooks}
          onAllBooksTaken={onAllBooksTaken}
          selected={contactID}
          disabled={busy}
          canDrag={!phone}
          draggingIDs={drag.draggingIDs}
          onDragStart={drag.startSearchDrag}
          onDragEnd={drag.clearDrag}
          onSelect={onSelectSearchHit}
          onShowing={onSearchShowingChange}
        />
        {!searchShowing && activeBook && <>
          {readOnlySource && <p>This Address Book is read only. {syncedSource
            ? 'Its provider does not allow changes, or they are turned off in Settings.'
            : ''} To change a Contact, select it and copy it to another Address Book.</p>}
          <div className="contacts-list-meta">
            <span role="status">{shownCount !== undefined && contactCount(shownCount)}</span>
            {!selectionBarActive && !assignmentGroupID && (
              <select aria-label="Sort contacts" value={sort} disabled={busy}
                onChange={(e) => onSortChange(e.target.value === 'last' ? 'last' : 'first')}>
                <option value="first">By first name</option><option value="last">By last name</option>
              </select>
            )}
          </div>
          {assignmentGroupID && (
            <div className="contact-bulk-assignment">
              <p role="status">{selectedContacts.length ? `${selectedContacts.length} selected` : 'Select Contacts to add to the Group.'}</p>
              {writableSource && <GroupAssignment key={assignmentGroupID} scope={groupScope} contactIDs={selectedIDs} bulk disabled={busy}
                initialGroupID={assignmentGroupID} complete={(assigned) => {
                  for (const id of assigned) selection.deselect(id);
                  onClearAssignmentGroup();
                }} />}
              <button type="button" className="secondary-button" disabled={busy} onClick={() => {
                selection.clear();
                onClearAssignmentGroup();
              }}>Cancel</button>
            </div>
          )}
          {(list.hasIndex ? shownCount === 0 : list.isSuccess && rows.length === 0) && (groupID
            ? <p>No Contacts in this Group</p>
            : <EmptyContacts title="No contacts in this Address Book" create={readOnlySource ? undefined : onNewContact}
              importing={() => importerRef.current?.open()} disabled={busy} />)}
          <ContactList
            key={activeBook + sort + groupID}
            rows={rows}
            rawRows={list.rawRows}
            heldDeletes={heldDeletes}
            windowStartOffset={list.windowStartOffset}
            sections={list.hasIndex ? list.sections : undefined}
            totalCount={list.totalCount}
            hasNextPage={list.hasNextPage}
            hasPreviousPage={list.hasPreviousPage}
            isFetchingNextPage={list.isFetchingNextPage}
            isFetchingPreviousPage={list.isFetchingPreviousPage}
            isLoadingWindow={list.isPending}
            isRefetching={list.isRefetching}
            nextError={list.nextError}
            previousError={list.previousError}
            onLoadNext={() => void list.fetchNextPage()}
            onLoadPrevious={() => void list.fetchPreviousPage()}
            onJumpTo={list.jumpTo}
            revealTarget={revealTarget}
            revealedID={revealedID}
            onRevealScrolled={onRevealScrolled}
            listHidden={listHidden}
            sort={sort}
            selected={contactID}
            disabled={busy || list.isRefetching}
            selection={selection}
            assignmentMode={Boolean(assignmentGroupID)}
            canDrag={!phone}
            draggingIDs={drag.draggingIDs}
            onDragStart={drag.startListDrag}
            onDragEnd={drag.clearDrag}
            handle={listHandleRef}
            pageScroll={phone}
            wrapList={(listNode) => (
              <ContextMenu<ContactSummary>
                selection={{ selectedIds: selection.selectedIds, setSingle: selection.setSingle }}
                triggerClassName="contacts-list-context"
                markTarget
                suppressTouch={phone}
                label={(state) => {
                  if (!state) return 'Contact actions';
                  return state.count > 1
                    ? `Actions for ${state.count} selected contacts`
                    : `Actions for ${displayName(state.target)}`;
                }}
                resolveTarget={(event) => {
                  const target = event.target;
                  const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
                  const rowEl = el?.closest<HTMLElement>('li[data-contact-id]') ?? null;
                  const id = rowEl?.dataset.contactId;
                  if (!rowEl || !id) return null;
                  const row = rowsByID.get(id);
                  return row ? { id, element: rowEl, target: row } : null;
                }}
                finalFocus={(state) => {
                  if (skipContextFinalFocusRef.current) {
                    skipContextFinalFocusRef.current = false;
                    return false;
                  }
                  const button = state?.element.querySelector<HTMLElement>('[data-selection-row]');
                  return button?.isConnected ? button : true;
                }}
                renderMenu={(state) => (
                  <ContextMenuActionList
                    entries={contactContextActions}
                    context={{ target: buildContactContextTarget(state.target, state.count), count: state.count }}
                  />
                )}
              >
                {listNode}
              </ContextMenu>
            )}
          />
        </>}
        {!searchShowing && books.isSuccess && !activeBook && !contactID && <p>Create an Address Book to add Contacts.</p>}
      </div>
      {rawVCardID && <RawVCardDialog userID={userID} contactID={rawVCardID} close={() => setRawVCardID(null)} />}
    </section>
  );
}
