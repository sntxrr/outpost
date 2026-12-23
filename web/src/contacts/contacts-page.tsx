import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { checkResponse, requireData } from '../api/result';
import type { SelectionController } from '../components/selection';
import { SidebarSettingsLink } from '../components/ui/sidebar-settings-link';
import { SplitPane } from '../components/ui/split-pane';
import { showToast } from '../components/ui/toast';
import { useIsPhone } from '../lib/phone';
import { registerCreateHandlers, useCreateRegistry, type CreateActionSeed } from '../shell/create-actions';
import { PillarLayout } from '../shell/pillar-frame';
import { pillars } from '../shell/pillars';
import { splitName } from './add-contact-sheet';
import { AddressBookSidebar } from './address-book-sidebar';
import type { ContactDraftSession } from './contact-draft-store';
import type { ContactListHandle, ContactRevealTarget, ContactSort } from './contact-list';
import { useExportSelectedContacts, type ContactImportHandle } from './contact-transfer';
import { ContactsDetailPane } from './contacts-detail-pane';
import { ContactsDialogs } from './contacts-dialogs';
import { ContactsListPane } from './contacts-list-pane';
import { ContactsTrashDetailPane, ContactsTrashListPane } from './contacts-trash-view';
import type {
  BulkDialogState,
  ContactMeta,
  ContactOutput,
  ContactSummary,
  SelectedContact,
} from './contacts-types';
import { readInitialContactDraft, useContactDraftGuard } from './use-contact-draft-guard';
import { useContactsData } from './use-contacts-data';
import { useContactsDrag } from './use-contacts-drag';
import { useContactsMutations } from './use-contacts-mutations';
import { useContactsSelection, type PendingRevealSelection } from './use-contacts-selection';
import { useContactsShortcuts } from './use-contacts-shortcuts';
import { contactsIndexQueryKey } from './use-contacts-window';
import './contacts.css';

const pillar = pillars.find(({ path }) => path === '/contacts')!;

export function ContactsPage({ userID, contactID: routeContactID, trashBookID = '', onSelectContact, onSelectTrashBook, query, onQueryChange, allBooks, onAllBooksTaken, reveal = false, onRevealTaken, trashView = false, onTrashViewChange }: {
  userID: string; contactID: string; trashBookID?: string;
  onSelectContact: (contact: string) => void;
  onSelectTrashBook?: (bookID: string) => void;
  query: string; onQueryChange: (query: string) => void;
  /** A link asks the search to cover every Address Book. */
  allBooks?: boolean; onAllBooksTaken?: () => void;
  /** One-shot flag from universal search or deep links to follow the contact in the drawer and list. */
  reveal?: boolean; onRevealTaken?: () => void;
  trashView?: boolean; onTrashViewChange?: (inTrash: boolean, selectedID?: string, selectedBookID?: string) => void;
}) {
  const queryClient = useQueryClient();
  const contactsRoot = ['contacts', userID];
  // Contacts this page has just moved to Trash. The URL drops the open Contact
  // a render after the delete starts, and without this that render would mount
  // its card again and ask for the groups and linked tasks of a trashed ID.
  const [trashedIDs, setTrashedIDs] = useState<ReadonlySet<string>>(() => new Set());
  const markTrashed = useCallback((ids: readonly string[], trashed: boolean) => {
    setTrashedIDs((current) => {
      if (ids.every((id) => current.has(id) === trashed)) return current;
      const next = new Set(current);
      for (const id of ids) {
        if (trashed) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }, []);
  // Trashed Contacts currently being restored, permanently deleted, or emptied.
  // Disabling trashDetailQuery immediately prevents SSE or post-mutation
  // invalidations from refetching /api/v1/contacts/trash/{id} -> 404 before
  // the URL drops the selected Contact.
  const [exitedTrashIDs, setExitedTrashIDs] = useState<ReadonlySet<string>>(() => new Set());
  const markTrashExited = useCallback((ids: readonly string[], exited: boolean) => {
    setExitedTrashIDs((current) => {
      if (ids.every((id) => current.has(id) === exited)) return current;
      const next = new Set(current);
      for (const id of ids) {
        if (exited) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }, []);
  useEffect(() => {
    setTrashedIDs((current) => {
      if (current.size === 0) return current;
      if (routeContactID && current.has(routeContactID)) {
        return current.size === 1 ? current : new Set([routeContactID]);
      }
      return new Set();
    });
    setExitedTrashIDs((current) => {
      if (current.size === 0) return current;
      const keep = new Set<string>();
      if (routeContactID && current.has(routeContactID)) keep.add(routeContactID);
      if (trashBookID && current.has(trashBookID)) keep.add(trashBookID);
      if (keep.size === current.size) return current;
      return keep;
    });
  }, [routeContactID, trashBookID]);
  const showTrashPanes = trashView && !query.trim();
  const contactID = !showTrashPanes && trashedIDs.has(routeContactID) ? '' : routeContactID;
  const [initialDraft] = useState<ContactDraftSession | undefined>(() => readInitialContactDraft(userID, contactID));
  const [bookID, setBookID] = useState(() => initialDraft?.bookID ?? '');
  const [groupID, setGroupID] = useState('');
  const [coldRevealID, setColdRevealID] = useState(() => contactID || '');
  const [revealBookTarget, setRevealBookTarget] = useState<{ bookID: string; seq: number }>();
  const [revealTarget, setRevealTarget] = useState<ContactRevealTarget>();
  const [pendingRevealSelection, setPendingRevealSelection] = useState<PendingRevealSelection>();
  const [revealedID, setRevealedID] = useState('');
  const revealSeqRef = useRef(0);
  const revealTakenRef = useRef(onRevealTaken);
  revealTakenRef.current = onRevealTaken;
  const [bulkDialog, setBulkDialog] = useState<BulkDialogState>();
  const [groupDialogContacts, setGroupDialogContacts] = useState<SelectedContact[]>();
  const [mergeContacts, setMergeContacts] = useState<SelectedContact[]>();
  const [assignmentGroupID, setAssignmentGroupID] = useState('');
  const [sort, setSort] = useState<ContactSort>('first');
  const [searchShowing, setSearchShowing] = useState(false);
  const [newBookOpen, setNewBookOpen] = useState(false);
  const [newBookSeed, setNewBookSeed] = useState('');
  // A phone shows the list or the card full screen, and the Address Books in a sheet.
  const phone = useIsPhone();
  const [listsOpen, setListsOpen] = useState(false);

  const importerRef = useRef<ContactImportHandle>(null);
  const detailPaneRef = useRef<HTMLDivElement>(null);
  const listHandleRef = useRef<ContactListHandle>(null);
  const moreForSelectionRef = useRef<HTMLButtonElement>(null);
  const selectionRef = useRef<SelectionController<ContactSummary, ContactMeta> | null>(null);
  const selectedContactsRef = useRef<SelectedContact[]>([]);
  const selectRef = useRef<(id: string, book?: string) => void>(() => {});
  const recordLocalSaveRef = useRef<(savedCard: ContactOutput, etag: string) => void>(() => {});

  const data = useContactsData({ userID, contactID: showTrashPanes ? '' : contactID, bookID, groupID, sort, onSelectContact });
  const {
    books,
    addressBooks,
    detail,
    card,
    activeBook,
    readOnlySource,
    readOnlyCard,
    retryMoreBooks,
    list,
    rows,
    rowsByID,
  } = data;

  const draft = useContactDraftGuard({
    userID,
    contactID,
    activeBook,
    card,
    etag: detail.data?.etag ?? '',
    initialDraft,
    onSelectContact,
    setBookID,
  });

  const mutations = useContactsMutations({
    userID,
    activeBook,
    groupID,
    contactID,
    mode: draft.mode,
    restoredDraft: draft.restoredDraft,
    detailRefetch: detail.refetch,
    detailPaneRef,
    selectionRef,
    selectedContactsRef,
    selectRef,
    recordLocalSaveRef,
    guard: draft.guard,
    clearDraft: draft.clearDraft,
    setAssignmentGroupID,
    markTrashed,
  });
  const { save, bulk, merge, groupDrop, busy } = mutations;

  function select(id: string, book = activeBook) {
    if (draft.formDirtyRef.current) {
      draft.guard(() => select(id, book));
      return;
    }
    setColdRevealID('');
    setPendingRevealSelection(undefined);
    setRevealTarget(undefined);
    setRevealedID('');
    save.reset();
    setBookID(book);
    if (id) markTrashed([id], false);
    onSelectContact(id);
    draft.setRestoredDraft(undefined);
    draft.setSeedInitial(undefined);
    draft.setMode(undefined);
  }
  selectRef.current = select;

  // Strip a stray ?reveal=1 when contact_id is missing or malformed (filtered out by validateContactSearch).
  useEffect(() => {
    if (reveal && !contactID) {
      setColdRevealID('');
      revealTakenRef.current?.();
    }
  }, [reveal, contactID]);

  // Follow a universal-search, cross-pillar, or cold-load contact in the App Drawer and Contact list.
  const wantReveal = Boolean(contactID && (reveal || coldRevealID === contactID));
  const listJumpTo = list.jumpTo;
  const resetBulkRef = useRef(() => { bulk.reset(); merge.reset(); });
  resetBulkRef.current = () => { bulk.reset(); merge.reset(); };

  useEffect(() => {
    if (!wantReveal) return;
    if (detail.isError) {
      setColdRevealID('');
      revealTakenRef.current?.();
      return;
    }
    if (!detail.isSuccess || !card || card.id !== contactID) return;

    const controller = new AbortController();
    const targetBook = card.address_book_id;
    const seq = ++revealSeqRef.current;

    resetBulkRef.current();
    setBookID(targetBook);
    setGroupID('');
    setAssignmentGroupID('');
    setRevealBookTarget({ bookID: targetBook, seq });

    void (async () => {
      try {
        const idx = requireData(await apiClient.GET('/api/v1/address-books/{id}/contacts/index', {
          params: {
            path: { id: targetBook },
            query: { sort, contact_id: card.id },
          },
          signal: controller.signal,
        }));
        if (controller.signal.aborted) return;
        queryClient.setQueryData(contactsIndexQueryKey(userID, targetBook, sort, ''), {
          total_count: idx.total_count,
          sections: idx.sections,
        });
        if (idx.contact_jump) {
          listJumpTo(
            { offset: idx.contact_jump.offset, cursor: idx.contact_jump.cursor, contactID: card.id },
            { bookID: targetBook, groupID: '', sort },
          );
          setRevealTarget({ contactID: card.id, serverOffset: idx.contact_jump.offset, seq });
          setPendingRevealSelection({ contactID: card.id, bookID: targetBook, groupID: '' });
          setRevealedID(card.id);
        } else {
          setPendingRevealSelection(undefined);
          setRevealedID('');
        }
      } catch {
        // Leave the contact detail open even if the index jump request failed or was aborted.
      } finally {
        if (!controller.signal.aborted) {
          setColdRevealID('');
          revealTakenRef.current?.();
        }
      }
    })();

    return () => controller.abort();
  }, [wantReveal, contactID, detail.isError, detail.isSuccess, card, userID, sort, queryClient, listJumpTo]);

  const detailShown = !!(contactID || draft.mode);
  const listHidden = phone && detailShown;

  // Clear the temporary arrival highlight once the revealed row has rendered visibly on screen.
  const revealedRowVisible = Boolean(revealedID && !listHidden && rows.some((row) => row.id === revealedID));
  useEffect(() => {
    if (!revealedRowVisible) return;
    const timer = window.setTimeout(() => setRevealedID(''), 1600);
    return () => window.clearTimeout(timer);
  }, [revealedRowVisible, revealedID]);

  const handleRevealSelected = useCallback(() => setPendingRevealSelection(undefined), []);
  const handleRevealScrolled = useCallback((seq: number) => {
    setRevealTarget((prev) => (prev && prev.seq === seq ? undefined : prev));
  }, []);

  function selectGroup(id: string, book = activeBook) {
    if (draft.formDirtyRef.current) {
      draft.guard(() => selectGroup(id, book));
      return;
    }
    bulk.reset();
    merge.reset();
    setGroupID(id);
    selectionRef.current?.clear();
    setAssignmentGroupID('');
    select('', book);
  }

  function selectSearchHit(id: string, book: string, trashed?: boolean, addressBookTrashID?: string) {
    if (draft.formDirtyRef.current) {
      draft.guard(() => selectSearchHit(id, book, trashed, addressBookTrashID));
      return;
    }
    if (trashed) {
      bulk.reset();
      merge.reset();
      selectionRef.current?.clear();
      setAssignmentGroupID('');
      if (addressBookTrashID) {
        markTrashExited([addressBookTrashID], false);
        onTrashViewChange?.(true, undefined, addressBookTrashID);
      } else {
        markTrashExited([id], false);
        onTrashViewChange?.(true, id);
      }
      return;
    }
    if (trashView) {
      onTrashViewChange?.(false);
    }
    if (book !== activeBook) {
      bulk.reset();
      setGroupID('');
      selectionRef.current?.clear();
      setAssignmentGroupID('');
    }
    select(id, book);
  }

  const selectionResetKey = `${userID}|${activeBook}|${groupID}|${sort}|${searchShowing || Boolean(query.trim()) ? 'search' : 'list'}`;
  const resetBulkAndMerge = () => { bulk.reset(); merge.reset(); };

  const selectionState = useContactsSelection({
    rows,
    heldDeletes: data.heldDeletes,
    selectionResetKey,
    activeBook,
    groupID,
    contactID,
    searchShowing,
    assignmentGroupID,
    busy,
    list,
    pendingRevealSelection,
    onRevealSelected: handleRevealSelected,
    selectionRef,
    selectedContactsRef,
    onResetMutations: resetBulkAndMerge,
    onSelectContactRow: select,
  });
  recordLocalSaveRef.current = selectionState.recordLocalSave;
  const { selection, resolveSingleContact, selectedContacts, selectedIDs, selectAll, endSelection } = selectionState;

  // Back on a phone returns to where the list was. The page scrolls, so its
  // position is noted while the list shows and put back when the card closes,
  // unless a pending reveal is about to scroll the list to the revealed contact.
  const listScroll = useRef(0);
  const hasPendingRevealTargetRef = useRef(false);
  hasPendingRevealTargetRef.current = Boolean(revealTarget);
  useEffect(() => {
    if (!phone || detailShown) return;
    const note = () => { listScroll.current = window.scrollY; };
    window.addEventListener('scroll', note, { passive: true });
    return () => window.removeEventListener('scroll', note);
  }, [phone, detailShown]);
  const shownBefore = useRef(detailShown);
  const returnTo = useRef('');
  useLayoutEffect(() => {
    if (shownBefore.current === detailShown) return;
    shownBefore.current = detailShown;
    if (phone && (detailShown || !hasPendingRevealTargetRef.current)) {
      window.scrollTo({ top: detailShown ? 0 : listScroll.current });
    }
    // Back puts focus on the row that was open, without scrolling past it.
    if (!detailShown && returnTo.current) listHandleRef.current?.focus(returnTo.current);
    returnTo.current = '';
  }, [phone, detailShown]);

  function back() {
    if (draft.formDirtyRef.current) {
      draft.guard(() => back());
      return;
    }
    returnTo.current = contactID;
    setColdRevealID('');
    setPendingRevealSelection(undefined);
    save.reset();
    onSelectContact('');
    draft.setRestoredDraft(undefined);
    draft.setSeedInitial(undefined);
    draft.setMode(undefined);
  }

  async function reloadContact() {
    const latest = detail.isSuccess ? detail : await detail.refetch();
    if (!latest.isSuccess) return;
    draft.clearDraft();
    draft.bumpFormRevision();
    save.reset();
  }

  const exportSelected = useExportSelectedContacts(selectedIDs);
  // Merge and Copy open from the bar's menu; their dialogs hand focus back to it.
  const refocusMore = () => { requestAnimationFrame(() => moreForSelectionRef.current?.focus()); };

  const startNewContact = (seed?: CreateActionSeed) => {
    const seededName = seed?.title?.trim();
    draft.guard(() => {
      draft.clearDraft();
      save.reset();
      onSelectContact('');
      if (seededName) {
        const { first, last } = splitName(seededName);
        draft.setSeedInitial({ first_name: first, last_name: last });
        draft.bumpFormRevision();
      }
      draft.setMode('new');
    });
  };
  const newContact = () => startNewContact();

  const contactsCreateRef = useRef({
    newContact: (_seed?: CreateActionSeed) => {},
    newAddressBook: (_seed?: CreateActionSeed) => {},
  });
  contactsCreateRef.current = {
    newContact: (seed?: CreateActionSeed) => {
      if (readOnlySource || !activeBook || busy) return;
      if (draft.mode === 'new' && !seed?.title?.trim()) return;
      startNewContact(seed);
    },
    newAddressBook: (seed?: CreateActionSeed) => {
      if (!busy) {
        setNewBookSeed(seed?.title?.trim() ?? '');
        setNewBookOpen(true);
      }
    },
  };
  useEffect(() => registerCreateHandlers({
    'contacts.newContact': (seed) => contactsCreateRef.current.newContact(seed),
    'contacts.newAddressBook': (seed) => contactsCreateRef.current.newAddressBook(seed),
  }), []);
  useEffect(() => {
    useCreateRegistry.getState().setPillarAvailability('contacts', {
      'contacts.newContact': { disabled: readOnlySource || !activeBook || busy },
      'contacts.newAddressBook': { disabled: busy },
    });
  }, [readOnlySource, activeBook, busy]);
  useEffect(() => () => useCreateRegistry.getState().clearPillarAvailability('contacts'), []);

  const pendingCreate = useCreateRegistry((s) => s.pendingRequest);
  useEffect(() => {
    if (!pendingCreate || !books.isSuccess) return;
    if (pendingCreate.action === 'contacts.newContact') {
      useCreateRegistry.getState().clearPendingCreate(pendingCreate.id);
      contactsCreateRef.current.newContact(pendingCreate.seed);
    } else if (pendingCreate.action === 'contacts.newAddressBook') {
      useCreateRegistry.getState().clearPendingCreate(pendingCreate.id);
      contactsCreateRef.current.newAddressBook(pendingCreate.seed);
    }
  }, [pendingCreate, books.isSuccess]);

  const drag = useContactsDrag({
    phone,
    busy,
    activeBook,
    groupID,
    contactID,
    assignmentGroupID,
    selectionResetKey,
    addressBooks,
    rowsByID,
    selection,
    selectionRef,
    selectedContacts,
    resolveSingleContact,
    formDirtyRef: draft.formDirtyRef,
    guard: draft.guard,
    onResetBulk: bulk.reset,
    onBulkTransfer: (params) => bulk.mutate(params),
    onAddContactsToGroup: (params, options) => groupDrop.mutate(params, options),
  });

  const dialogPaused = Boolean(
    mergeContacts || bulkDialog || groupDialogContacts || draft.leaving || newBookOpen || drag.dropTransfer,
  );
  const { editContactShortcut } = useContactsShortcuts({
    userID,
    activeBook,
    contactID,
    mode: draft.mode,
    searchShowing,
    busy,
    dialogPaused,
    readOnlySource,
    readOnlyCard,
    hasCard: Boolean(card),
    assignmentGroupID,
    rows,
    selection,
    listHandleRef,
    onNewContact: newContact,
    onEditCard: () => draft.guard(() => { draft.clearDraft(); save.reset(); draft.setMode('edit', contactID); }),
    onSelectAll: selectAll,
    onEndSelection: endSelection,
    onResetMutations: resetBulkAndMerge,
  });

  const trashListQuery = useInfiniteQuery({
    queryKey: [...contactsRoot, 'trash'],
    enabled: showTrashPanes,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => requireData(await apiClient.GET('/api/v1/contacts/trash', {
      params: { query: { cursor: pageParam, limit: 50 } },
      signal,
    })),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });

  const trashBookListQuery = useInfiniteQuery({
    queryKey: [...contactsRoot, 'trash-books'],
    enabled: showTrashPanes,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => requireData(await apiClient.GET('/api/v1/contacts/trash/address-books', {
      params: { query: { cursor: pageParam, limit: 50 } },
      signal,
    })),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });

  const trashBookPageCount = trashBookListQuery.data?.pages.length ?? 0;
  const {
    hasNextPage: hasMoreTrashBooks,
    isFetching: trashBooksFetching,
    isError: trashBooksIsError,
    fetchNextPage: fetchNextTrashBooksPage,
  } = trashBookListQuery;
  useEffect(() => {
    if (showTrashPanes && hasMoreTrashBooks && !trashBooksFetching && !trashBooksIsError && trashBookPageCount < 20) {
      void fetchNextTrashBooksPage({ cancelRefetch: false });
    }
  }, [showTrashPanes, hasMoreTrashBooks, trashBooksFetching, trashBooksIsError, trashBookPageCount, fetchNextTrashBooksPage]);

  const trashItems = useMemo(
    () => trashListQuery.data?.pages.flatMap((page) => page.items ?? []) ?? [],
    [trashListQuery.data],
  );
  const trashBooks = useMemo(
    () => trashBookListQuery.data?.pages.flatMap((page) => page.items ?? []) ?? [],
    [trashBookListQuery.data],
  );
  const trashRetentionDays = trashListQuery.data?.pages[0]?.retention_days
    ?? trashBookListQuery.data?.pages[0]?.retention_days
    ?? 30;

  const trashDetailQuery = useQuery({
    queryKey: [...contactsRoot, 'trash', 'detail', contactID],
    enabled: showTrashPanes && Boolean(contactID) && !trashBookID && !exitedTrashIDs.has(contactID),
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/contacts/trash/{id}', {
      params: { path: { id: contactID } },
      signal,
    })),
  });

  const trashBookDetailQuery = useQuery({
    queryKey: [...contactsRoot, 'trash-books', 'detail', trashBookID],
    enabled: showTrashPanes && Boolean(trashBookID) && !exitedTrashIDs.has(trashBookID),
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/contacts/trash/address-books/{id}', {
      params: { path: { id: trashBookID } },
      signal,
    })),
  });

  const restoreTrashMutation = useMutation({
    mutationFn: async (id: string) => requireData(await apiClient.POST('/api/v1/contacts/trash/{id}/restore', {
      params: { path: { id } },
    })),
    onMutate: (id) => {
      markTrashExited([id], true);
    },
    onSuccess: async (restored) => {
      markTrashed([restored.id], false);
      if (contactID === restored.id) onSelectContact('');
      queryClient.removeQueries({ queryKey: [...contactsRoot, 'trash', 'detail', restored.id] });
      await queryClient.invalidateQueries({ queryKey: contactsRoot });
      showToast({ message: `Restored ${restored.display_name || restored.first_name || 'contact'}` });
    },
    onError: (failure, id) => {
      markTrashExited([id], false);
      showToast({
        message: 'Could not restore contact',
        detail: failure instanceof Error ? failure.message : undefined,
        tone: 'error',
      });
    },
  });

  const restoreTrashBookMutation = useMutation({
    mutationFn: async (id: string) => requireData(await apiClient.POST('/api/v1/contacts/trash/address-books/{id}/restore', {
      params: { path: { id } },
    })),
    onMutate: (id) => {
      markTrashExited([id], true);
    },
    onSuccess: async (restored, id) => {
      if (trashBookID === id) onSelectTrashBook?.('');
      queryClient.removeQueries({ queryKey: [...contactsRoot, 'trash-books', 'detail', id] });
      await queryClient.invalidateQueries({ queryKey: contactsRoot });
      showToast({ message: `Restored "${restored.address_book.name}"` });
    },
    onError: (failure, id) => {
      markTrashExited([id], false);
      showToast({
        message: 'Could not restore address book',
        detail: failure instanceof Error ? failure.message : undefined,
        tone: 'error',
      });
    },
  });

  const deleteTrashMutation = useMutation({
    mutationFn: async (id: string) => {
      checkResponse(await apiClient.DELETE('/api/v1/contacts/trash/{id}', {
        params: { path: { id } },
      }));
      return id;
    },
    onMutate: (id) => {
      markTrashExited([id], true);
    },
    onSuccess: async (deletedID) => {
      if (contactID === deletedID) onSelectContact('');
      queryClient.removeQueries({ queryKey: [...contactsRoot, 'trash', 'detail', deletedID] });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: [...contactsRoot, 'trash'] }),
        queryClient.invalidateQueries({ queryKey: [...contactsRoot, 'search'] }),
      ]);
      showToast({ message: 'Contact permanently deleted' });
    },
    onError: (failure, id) => {
      markTrashExited([id], false);
      showToast({
        message: 'Could not delete contact permanently',
        detail: failure instanceof Error ? failure.message : undefined,
        tone: 'error',
      });
    },
  });

  const deleteTrashBookMutation = useMutation({
    mutationFn: async (id: string) => {
      checkResponse(await apiClient.DELETE('/api/v1/contacts/trash/address-books/{id}', {
        params: { path: { id } },
      }));
      return id;
    },
    onMutate: (id) => {
      markTrashExited([id], true);
    },
    onSuccess: async (deletedID) => {
      if (trashBookID === deletedID) onSelectTrashBook?.('');
      queryClient.removeQueries({ queryKey: [...contactsRoot, 'trash-books', 'detail', deletedID] });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: [...contactsRoot, 'trash-books'] }),
        queryClient.invalidateQueries({ queryKey: [...contactsRoot, 'trash'] }),
        queryClient.invalidateQueries({ queryKey: [...contactsRoot, 'search'] }),
      ]);
      showToast({ message: 'Address book permanently deleted' });
    },
    onError: (failure, id) => {
      markTrashExited([id], false);
      showToast({
        message: 'Could not delete address book permanently',
        detail: failure instanceof Error ? failure.message : undefined,
        tone: 'error',
      });
    },
  });

  const emptyTrashMutation = useMutation({
    mutationFn: async () => requireData(await apiClient.POST('/api/v1/contacts/trash/empty', {})),
    onMutate: () => {
      const exited: string[] = [];
      if (showTrashPanes && contactID) exited.push(contactID);
      if (showTrashPanes && trashBookID) exited.push(trashBookID);
      if (exited.length > 0) markTrashExited(exited, true);
      return { exited };
    },
    onSuccess: async () => {
      onSelectContact('');
      onSelectTrashBook?.('');
      queryClient.removeQueries({ queryKey: [...contactsRoot, 'trash', 'detail'] });
      queryClient.removeQueries({ queryKey: [...contactsRoot, 'trash-books', 'detail'] });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: [...contactsRoot, 'trash'] }),
        queryClient.invalidateQueries({ queryKey: [...contactsRoot, 'trash-books'] }),
        queryClient.invalidateQueries({ queryKey: [...contactsRoot, 'search'] }),
      ]);
      showToast({ message: 'Contacts Trash emptied' });
    },
    onError: (failure, _vars, ctx) => {
      if (ctx?.exited?.length) markTrashExited(ctx.exited, false);
      showToast({
        message: 'Could not empty Contacts Trash',
        detail: failure instanceof Error ? failure.message : undefined,
        tone: 'error',
      });
    },
  });

  const settingsLink = (
    <SidebarSettingsLink to="/settings/calendar-contacts" label="Contacts settings" testID="contacts-settings-link" />
  );
  const sidebar = (
    <AddressBookSidebar userID={userID} books={addressBooks} activeBook={activeBook} groupID={groupID} trashActive={showTrashPanes} busy={busy}
      suppressContextTouch={phone}
      drop={phone ? undefined : drag.dropController}
      retryMoreBooks={retryMoreBooks}
      revealBookTarget={revealBookTarget}
      select={(id, book) => {
        setListsOpen(false);
        if (trashView) onTrashViewChange?.(false);
        selectGroup(id, book);
      }}
      selectTrash={() => {
        draft.guard(() => {
          setListsOpen(false);
          selection.clear();
          setAssignmentGroupID('');
          onTrashViewChange?.(true);
        });
      }}
      addMembers={(id) => {
        setListsOpen(false);
        if (trashView) onTrashViewChange?.(false);
        selectGroup('');
        setAssignmentGroupID(id);
      }}
      created={(id) => {
        setListsOpen(false);
        if (trashView) onTrashViewChange?.(false);
        selectGroup('', id);
      }}
      deleted={(id) => {
        if (id !== activeBook) return;
        selection.clear();
        setGroupID('');
        select('', '');
      }} />
  );

  const selectionBarActive = !showTrashPanes && selection.bulkActive && !assignmentGroupID && (!phone || !detailShown);
  const openBulkDialog = (dialog: BulkDialogState) => { bulk.reset(); setBulkDialog(dialog); };
  const openMergeDialog = (contacts: SelectedContact[]) => { resetBulkAndMerge(); setMergeContacts(contacts); };

  return (
    <PillarLayout
      pillar={pillar}
      barLayout="panes"
      sidebar={phone ? undefined : sidebar}
      sidebarFooter={phone ? undefined : settingsLink}
    >
      <div className="work-surface contacts-surface">
        <SplitPane
          className="contacts-panes"
          testID="contacts-split"
          orientation="vertical"
          storageKey="outpost.contacts.split"
          minPrimaryRem={14}
          minSecondaryRem={20}
          defaultSize="22rem"
          separatorLabel="Resize contact list"
          dataAttributes={{ 'data-detail': showTrashPanes ? Boolean(contactID || trashBookID) : detailShown }}
          primary={showTrashPanes ? (
            <ContactsTrashListPane
              items={trashItems}
              books={trashBooks}
              selectedID={contactID}
              selectedBookID={trashBookID}
              retentionDays={trashRetentionDays}
              phone={phone}
              loading={trashListQuery.isPending || trashBookListQuery.isPending}
              error={(trashListQuery.error instanceof Error ? trashListQuery.error : null)
                ?? (trashBookListQuery.error instanceof Error ? trashBookListQuery.error : null)}
              hasNextPage={Boolean(trashListQuery.hasNextPage || trashBookListQuery.hasNextPage)}
              hasMoreContacts={Boolean(trashListQuery.hasNextPage)}
              hasMoreBooks={Boolean(trashBookListQuery.hasNextPage)}
              fetchingNextPage={trashListQuery.isFetchingNextPage || trashBookListQuery.isFetchingNextPage}
              pendingEmptyTrash={emptyTrashMutation.isPending}
              busy={busy || restoreTrashMutation.isPending || deleteTrashMutation.isPending || restoreTrashBookMutation.isPending || deleteTrashBookMutation.isPending}
              onRetry={() => {
                void trashListQuery.refetch();
                void trashBookListQuery.refetch();
              }}
              onLoadMore={() => {
                if (trashListQuery.hasNextPage) void trashListQuery.fetchNextPage();
                if (trashBookListQuery.hasNextPage) void trashBookListQuery.fetchNextPage();
              }}
              onSelect={(id) => {
                markTrashExited([id], false);
                onSelectContact(id);
              }}
              onSelectBook={(id) => {
                markTrashExited([id], false);
                onSelectTrashBook?.(id);
              }}
              onOpenLists={() => setListsOpen(true)}
              onEmptyTrash={async () => { await emptyTrashMutation.mutateAsync(); }}
            />
          ) : (
            <ContactsListPane
              userID={userID}
              contactID={contactID}
              groupID={groupID}
              query={query}
              allBooks={allBooks}
              searchShowing={searchShowing}
              sort={sort}
              mode={draft.mode}
              phone={phone}
              selectionBarActive={selectionBarActive}
              assignmentGroupID={assignmentGroupID}
              data={data}
              mutations={mutations}
              selectionState={selectionState}
              drag={drag}
              exportPending={exportSelected.isPending}
              importerRef={importerRef}
              listHandleRef={listHandleRef}
              moreForSelectionRef={moreForSelectionRef}
              onQueryChange={onQueryChange}
              onAllBooksTaken={onAllBooksTaken}
              onSearchShowingChange={setSearchShowing}
              onSortChange={setSort}
              onOpenLists={() => setListsOpen(true)}
              onImported={(id) => selectGroup('', id)}
              onSelectSearchHit={selectSearchHit}
              onExportSelected={(ids) => exportSelected.mutate(ids)}
              onOpenBulkDialog={openBulkDialog}
              onOpenMergeDialog={openMergeDialog}
              onOpenGroupDialog={setGroupDialogContacts}
              onClearAssignmentGroup={() => setAssignmentGroupID('')}
              onNewContact={newContact}
              revealTarget={revealTarget}
              revealedID={revealedID}
              onRevealScrolled={handleRevealScrolled}
              listHidden={listHidden}
              onEditRow={(id) => draft.guard(() => {
                draft.clearDraft();
                save.reset();
                setBookID(activeBook);
                if (id) markTrashed([id], false);
                onSelectContact(id);
                draft.setMode('edit', id);
              })}
            />
          )}
          secondary={showTrashPanes ? (
            <ContactsTrashDetailPane
              detail={!trashBookID && contactID ? trashDetailQuery.data : undefined}
              bookDetail={trashBookID ? trashBookDetailQuery.data : undefined}
              loading={(Boolean(trashBookID) && trashBookDetailQuery.isPending)
                || (!trashBookID && Boolean(contactID) && trashDetailQuery.isPending)}
              error={(trashBookID && trashBookDetailQuery.error instanceof Error ? trashBookDetailQuery.error : null)
                ?? (!trashBookID && contactID && trashDetailQuery.error instanceof Error ? trashDetailQuery.error : null)}
              phone={phone}
              pendingRestore={restoreTrashMutation.isPending || restoreTrashBookMutation.isPending}
              pendingPermanentDelete={deleteTrashMutation.isPending || deleteTrashBookMutation.isPending}
              onBack={() => {
                onSelectContact('');
                onSelectTrashBook?.('');
              }}
              onRestore={(item) => { void restoreTrashMutation.mutate(item.id); }}
              onPermanentDelete={async (item) => { await deleteTrashMutation.mutateAsync(item.id); }}
              onRestoreBook={(item) => { void restoreTrashBookMutation.mutate(item.id); }}
              onPermanentDeleteBook={async (item) => { await deleteTrashBookMutation.mutateAsync(item.id); }}
            />
          ) : (
            <ContactsDetailPane
              userID={userID}
              contactID={contactID}
              phone={phone}
              data={data}
              draft={draft}
              mutations={mutations}
              editContactShortcut={editContactShortcut}
              detailPaneRef={detailPaneRef}
              onReloadContact={() => void reloadContact()}
              onBack={back}
              onMoveCard={(contact) => openBulkDialog({ action: 'move', contacts: [contact] })}
              onNewContact={newContact}
              onImport={() => importerRef.current?.open()}
            />
          )}
        />
        <ContactsDialogs
          userID={userID}
          phone={phone}
          data={data}
          draft={draft}
          mutations={mutations}
          drag={drag}
          mergeContacts={mergeContacts}
          bulkDialog={bulkDialog}
          groupDialogContacts={groupDialogContacts}
          newBookOpen={newBookOpen}
          newBookSeed={newBookSeed}
          listsOpen={listsOpen}
          sidebar={sidebar}
          settingsLink={settingsLink}
          onCloseMerge={(selectionChanged) => {
            setMergeContacts(undefined);
            refocusMore();
            if (selectionChanged) {
              selection.clear();
              void list.refetch();
            }
          }}
          onCloseBulkDialog={(fromMoreMenu) => {
            if (fromMoreMenu) refocusMore();
            setBulkDialog(undefined);
          }}
          onCloseGroupDialog={() => setGroupDialogContacts(undefined)}
          onCompleteGroupDialog={(assigned) => {
            for (const id of assigned) selection.deselect(id);
            setGroupDialogContacts(undefined);
          }}
          onCloseNewBook={() => { setNewBookOpen(false); setNewBookSeed(''); }}
          onSavedNewBook={(id) => {
            setNewBookOpen(false);
            setNewBookSeed('');
            setListsOpen(false);
            selectGroup('', id);
          }}
          onCloseLists={() => setListsOpen(false)}
        />
      </div>
    </PillarLayout>
  );
}
