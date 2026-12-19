import type { OutpostApiClient } from '@outpost/api-client';
import { useQueryClient } from '@tanstack/react-query';
import * as WebBrowser from 'expo-web-browser';
import { AlertTriangle, ContactRound, Plus, RotateCcw, X } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, Linking, Pressable, StyleSheet, Text, View } from 'react-native';

import { hasCapability, MOBILE_CAPABILITIES, type CapabilitySource } from '@/auth';
import {
  useOptionalCoreRuntime,
  useOptionalMobileRuntime,
  usePullToRefresh,
} from '@/core';
import { useResponsiveLayout } from '@/layout';
import {
  AppDrawer,
  AppDrawerToggleButton,
  openComposer,
  resolveAppDrawerMode,
  useOpenInAppTarget,
  useShellHeaderSlot,
  useShellRouteReselect,
  type ShellHeaderSlotConfig,
} from '@/navigation';
import { recordRecentOpenedItem, type CacheStore } from '@/storage';
import { TwoPaneLayout } from '@/surfaces';
import { useTheme } from '@/theme';

import { openUnifiedSearch } from '../search/search-bus';

import { ContactDetailPane, registerContactsOverlayRenderer } from './ContactDetailPane';
import { ContactEditorSheet, type CroppedContactPhoto } from './ContactEditorSheet';
import { ContactsDrawerContent } from './ContactsDrawerContent';
import { ContactsListPane } from './ContactsListPane';
import { ContactsTrashView } from './ContactsTrashView';
import {
  buildWebCalendarContactsSettingsUrl,
  copyOrMoveSingleContact,
  createAddressBook,
  createContactGroup,
  deleteAddressBook,
  deleteContact,
  deleteContactGroup,
  deleteContactsTrashItem,
  emptyContactsTrash,
  fetchGroupMemberRecipients,
  formatContactDisplayName,
  getContactsSyncIssues,
  invalidateContactsQueries,
  isSyncedAddressBook,
  renameContactGroup,
  resolveDefaultContactsScope,
  resolveDefaultWritableBookId,
  restoreContactsTrashItem,
  runBulkAddToGroup,
  runBulkCopyOrMove,
  runBulkDelete,
  updateAddressBook,
  useAddressBooksQuery,
  useAllContactGroupsQuery,
  useContactsIndexQuery,
  useContactsListQuery,
  useContactsTrashQuery,
  useSyncConnectionsQuery,
  type AddressBook,
  type ContactDetail,
  type ContactIndexSection,
  type ContactSort,
  type ContactSummary,
  type ContactsScope,
  type ContactsTrashSummaryResource,
  type GroupSummary,
} from './contacts-queries';

const EMPTY_BOOKS: readonly AddressBook[] = [];
const EMPTY_GROUPS_BY_BOOK: Readonly<Record<string, readonly GroupSummary[]>> = {};
const EMPTY_SECTIONS: readonly ContactIndexSection[] = [];
const EMPTY_CONTACTS: readonly ContactSummary[] = [];
const EMPTY_TRASH_ITEMS: readonly ContactsTrashSummaryResource[] = [];

export interface ContactsDetailSlotProps {
  readonly contact: ContactSummary;
  readonly book: AddressBook | undefined;
  readonly books: readonly AddressBook[];
  readonly onBack: () => void;
}

export interface ContactsScreenProps {
  /** Optional API client override for tests (defaults to `CoreRuntime.apiClient`). */
  readonly apiClient?: OutpostApiClient | null;
  /** Optional server capabilities override (defaults to signed-in session capabilities). */
  readonly capabilities?: CapabilitySource;
  /** Optional Instance base URL override (defaults to signed-in session `instanceUrl`). */
  readonly instanceUrl?: string | null;
  /** Optional SQLite CacheStore override for FTS5 indexing (defaults to `MobileRuntime.storage.cache`). */
  readonly cacheStore?: CacheStore | null;
  /** Explicit offline override for tests (defaults to `CoreRuntime.reachability.status === 'offline'`). */
  readonly isOffline?: boolean;
  /** Injectable URL opener for `tel:`, `sms:`, and Maps links. */
  readonly openUrl?: (url: string) => Promise<void>;
  /** Injectable system-browser opener for Sync Conflict banner & Contact URLs. */
  readonly openWebBrowser?: (url: string) => Promise<void>;
  /** Injectable clipboard writer for Contact field Copy actions. */
  readonly copyToClipboard?: (text: string) => Promise<void>;
  /** Injectable `.vcf` exporter for Contact detail Export action. */
  readonly exportVCard?: (contactId: string, displayName: string) => Promise<void>;
  /** Injectable photo picker/cropper for Contact editor tests. */
  readonly pickAndCropPhoto?: () => Promise<CroppedContactPhoto | null>;
  /** Optional handler invoked when tapping `"Show all in Mail"` in Recent Mail. */
  readonly onShowAllInMail?: (searchQuery: string) => void;
  /** Extension seam for custom Contact detail pane. */
  readonly renderDetailPane?: (props: ContactsDetailSlotProps) => React.ReactNode;
  /** Extension seam for custom Contacts Trash view. */
  readonly renderTrashView?: (props: {
    readonly items: readonly ContactsTrashSummaryResource[];
    readonly retentionDays: number;
    readonly isLoading: boolean;
  }) => React.ReactNode;
}

async function defaultOpenWebBrowser(url: string): Promise<void> {
  try {
    await WebBrowser.openBrowserAsync(url);
  } catch {
    await Linking.openURL(url);
  }
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return 'Request failed. Please try again.';
}

/**
 * Outpost Mobile Wave 1 Contacts directory screen (#1094):
 * - Virtualized `FlatList` unified `"All Contacts"` directory (defaulting when 2+ books
 *   exist and `unified_contacts` is advertised, falling back cleanly to per-book list)
 * - Right-edge scrubbable `A–Z #` rail with haptic ticks, First/Last sort toggle,
 *   3 px `AddressBook.color` bars & read-only locks
 * - Shared `AppDrawer` with local vs. synced Address Book actions (color-only on synced books,
 *   gated on `address_book_colors`), Contact Group CRUD + `"Email group"` (`Bcc:`),
 *   Workspace Trash (30-day retention), and non-blocking Sync Conflict banner
 * - Mixed-book multi-select bulk bar (Copy, Move, Add to Group, Delete; no Contact Merge)
 * - SQLite FTS5 indexing on query hydration, pull-to-refresh, and tablet 2-pane framing
 *   across all 3 Surface styles (Light & Dark)
 */
type ContactEditorState =
  | { readonly mode: 'create' }
  | { readonly mode: 'edit'; readonly contact: ContactDetail; readonly etag: string };

interface PendingDeletePrompt {
  readonly kind: 'following_tasks' | 'synced_book';
  readonly contact: ContactDetail;
  readonly etag: string;
  readonly isSynced: boolean;
  readonly followingTaskCount: number;
}

interface SingleDeleteUndoToast {
  readonly contactId: string;
  readonly displayName: string;
  readonly deletedTasksNote: boolean;
}

export function ContactsScreen({
  apiClient: apiClientProp,
  capabilities: capabilitiesProp,
  instanceUrl: instanceUrlProp,
  cacheStore: cacheStoreProp,
  isOffline: isOfflineProp,
  openUrl,
  openWebBrowser = defaultOpenWebBrowser,
  copyToClipboard,
  exportVCard,
  pickAndCropPhoto,
  onShowAllInMail,
  renderDetailPane,
  renderTrashView,
}: ContactsScreenProps = {}) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useQueryClient();
  const layout = useResponsiveLayout();
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const apiClient = apiClientProp !== undefined ? apiClientProp : (coreRuntime?.apiClient ?? null);
  const isOffline =
    isOfflineProp !== undefined
      ? isOfflineProp
      : coreRuntime?.reachability.status === 'offline';
  const sessionCapabilities =
    coreRuntime?.authSession.state.status === 'signed_in'
      ? coreRuntime.authSession.state.capabilities
      : undefined;
  const capabilities = capabilitiesProp !== undefined ? capabilitiesProp : sessionCapabilities;
  const sessionInstanceUrl =
    coreRuntime?.authSession.state.status === 'signed_in'
      ? coreRuntime.authSession.state.instanceUrl
      : null;
  const instanceUrl = instanceUrlProp !== undefined ? instanceUrlProp : sessionInstanceUrl;
  const cacheStore =
    cacheStoreProp !== undefined ? cacheStoreProp : (mobileRuntime?.storage?.cache ?? null);

  const hasUnifiedContacts = hasCapability(capabilities, MOBILE_CAPABILITIES.UNIFIED_CONTACTS);
  const drawerMode = resolveAppDrawerMode(layout.windowWidth, layout.isPhone);

  const [drawerOpenByMode, setDrawerOpenByMode] = useState<
    Partial<Record<'overlay' | 'persistent', boolean>>
  >({});
  const drawerOpen = drawerOpenByMode[drawerMode] ?? drawerMode === 'persistent';
  const setDrawerOpen = useCallback(
    (next: boolean) => {
      setDrawerOpenByMode((prev) => ({ ...prev, [drawerMode]: next }));
    },
    [drawerMode],
  );

  const [userScope, setUserScope] = useState<ContactsScope | null>(null);
  const [sort, setSort] = useState<ContactSort>('first');
  const [anchorCursor, setAnchorCursor] = useState<string | null>(null);
  const [activeLetter, setActiveLetter] = useState<string | null>(null);
  const [selectedContactId, setSelectedContactId] = useState<string | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);

  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [mutationBusy, setMutationBusy] = useState(false);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [trashError, setTrashError] = useState<string | null>(null);
  const [editorState, setEditorState] = useState<ContactEditorState | null>(null);
  const [deletePrompt, setDeletePrompt] = useState<PendingDeletePrompt | null>(null);
  const [undoToast, setUndoToast] = useState<SingleDeleteUndoToast | null>(null);

  const flatListRef = useRef<FlatList<ContactSummary> | null>(null);

  const handleShowAllInMail = useCallback(
    (searchQuery: string) => {
      if (onShowAllInMail) {
        onShowAllInMail(searchQuery);
        return;
      }
      openUnifiedSearch({ scope: 'email', query: searchQuery });
    },
    [onShowAllInMail],
  );

  // Register ContactDetailPane with #1085 OverlayDetailHost for in-app `/contacts/:id` links.
  useEffect(() => {
    return registerContactsOverlayRenderer({
      getApiClient: () => apiClient,
      getCacheStore: () => cacheStore,
      onShowAllInMail: handleShowAllInMail,
    });
  }, [apiClient, cacheStore, handleShowAllInMail]);

  // Promote `"Open in Contacts"` from #1085 OverlayDetailHost directly to the target contact.
  useOpenInAppTarget('contacts', (target) => {
    if (target.kind === 'contact') {
      setSelectedContactId(target.id);
      setDetailOpen(true);
    }
  });

  const booksQuery = useAddressBooksQuery(apiClient);
  const books = booksQuery.data ?? EMPTY_BOOKS;

  const groupsQuery = useAllContactGroupsQuery(apiClient, books);
  const groupsByBook = groupsQuery.data ?? EMPTY_GROUPS_BY_BOOK;

  const syncConnectionsQuery = useSyncConnectionsQuery(apiClient);
  const syncConnections = useMemo(
    () => syncConnectionsQuery.data ?? [],
    [syncConnectionsQuery.data],
  );

  const booksById = useMemo(() => {
    const map = new Map<string, AddressBook>();
    for (const book of books) {
      map.set(book.id, book);
    }
    return map;
  }, [books]);

  const defaultScope = useMemo(
    () => resolveDefaultContactsScope(books, hasUnifiedContacts),
    [books, hasUnifiedContacts],
  );

  const effectiveScope = useMemo<ContactsScope | null>(() => {
    if (!userScope) {
      return defaultScope;
    }
    if (userScope.kind === 'all') {
      return hasUnifiedContacts ? userScope : defaultScope;
    }
    if (userScope.kind === 'trash') {
      return userScope;
    }
    if (userScope.kind === 'book') {
      return booksById.has(userScope.bookId) ? userScope : defaultScope;
    }
    if (userScope.kind === 'group') {
      const bookGroups = groupsByBook[userScope.bookId] ?? [];
      if (booksById.has(userScope.bookId) && bookGroups.some((g) => g.id === userScope.groupId)) {
        return userScope;
      }
      return defaultScope;
    }
    return defaultScope;
  }, [booksById, defaultScope, groupsByBook, hasUnifiedContacts, userScope]);

  const indexQuery = useContactsIndexQuery(apiClient, effectiveScope, sort);
  const listQuery = useContactsListQuery(
    apiClient,
    effectiveScope,
    sort,
    anchorCursor,
    cacheStore,
  );
  const trashQuery = useContactsTrashQuery(apiClient, apiClient !== null);

  const contacts = useMemo<readonly ContactSummary[]>(() => {
    if (!listQuery.data?.pages) {
      return EMPTY_CONTACTS;
    }
    const merged: ContactSummary[] = [];
    const seen = new Set<string>();
    for (const page of listQuery.data.pages) {
      for (const item of page.items) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          merged.push(item);
        }
      }
    }
    return merged;
  }, [listQuery.data]);

  const sections = indexQuery.data?.sections ?? EMPTY_SECTIONS;
  const totalCount = indexQuery.data?.total_count ?? contacts.length;
  const trashItems = trashQuery.data?.items ?? EMPTY_TRASH_ITEMS;
  const trashRetentionDays = trashQuery.data?.retention_days ?? 30;

  const syncBanner = useMemo(
    () => getContactsSyncIssues(syncConnections, books),
    [books, syncConnections],
  );

  const selectedContact = useMemo(() => {
    if (selectedContactId) {
      return contacts.find((c) => c.id === selectedContactId) ?? null;
    }
    return contacts[0] ?? null;
  }, [contacts, selectedContactId]);

  const activeDetailContactId = selectedContactId ?? contacts[0]?.id ?? null;

  const scopeTitle = useMemo(() => {
    if (!effectiveScope || effectiveScope.kind === 'all') {
      return 'All Contacts';
    }
    if (effectiveScope.kind === 'trash') {
      return 'Trash';
    }
    if (effectiveScope.kind === 'book') {
      return booksById.get(effectiveScope.bookId)?.name ?? 'Contacts';
    }
    const group = (groupsByBook[effectiveScope.bookId] ?? []).find(
      (g) => g.id === effectiveScope.groupId,
    );
    return group?.name ?? 'Group';
  }, [booksById, effectiveScope, groupsByBook]);

  const handleToggleDrawer = useCallback(() => {
    setDrawerOpen(!drawerOpen);
  }, [drawerOpen, setDrawerOpen]);

  const defaultWritableBookId = useMemo(
    () => resolveDefaultWritableBookId(books, effectiveScope),
    [books, effectiveScope],
  );
  const canCreateContact = Boolean(defaultWritableBookId) && !isOffline;

  const handleOpenCreateEditor = useCallback(() => {
    if (!canCreateContact) {
      return;
    }
    setEditorState({ mode: 'create' });
  }, [canCreateContact]);

  const newContactButton = useMemo(
    () => (
      <Pressable
        testID="contacts-new-button"
        disabled={!canCreateContact}
        onPress={handleOpenCreateEditor}
        accessibilityRole="button"
        accessibilityLabel="New contact"
        accessibilityState={{ disabled: !canCreateContact }}
        style={({ pressed }) => [
          styles.newContactBtn,
          {
            borderRadius: radii.sm,
            borderColor: colors.borderHairline,
            backgroundColor: pressed ? colors.bgHover : colors.accent,
            opacity: canCreateContact ? 1 : 0.45,
          },
        ]}
      >
        <Plus size={14} color={colors.accentFg} strokeWidth={2.2} />
        <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
          New
        </Text>
      </Pressable>
    ),
    [
      canCreateContact,
      colors.accent,
      colors.accentFg,
      colors.bgHover,
      colors.borderHairline,
      handleOpenCreateEditor,
      radii.sm,
      typography.caption,
    ],
  );

  const headerSlot = useMemo<ShellHeaderSlotConfig>(
    () => ({
      title: (
        <View style={styles.headerTitleCluster}>
          <AppDrawerToggleButton
            testID="contacts-drawer-toggle"
            open={drawerOpen}
            onPress={handleToggleDrawer}
            accessibilityLabel={drawerOpen ? 'Close Contacts drawer' : 'Open Contacts drawer'}
          />
          <Text
            testID="contacts-scope-title"
            numberOfLines={1}
            style={[
              layout.isCompactLandscape ? typography.heading : typography.title,
              styles.headerTitleText,
              { color: colors.textPrimary },
            ]}
          >
            {scopeTitle}
          </Text>
        </View>
      ),
      rightActions: newContactButton,
      hasAttachedStrip: false,
    }),
    [
      colors.textPrimary,
      drawerOpen,
      handleToggleDrawer,
      layout.isCompactLandscape,
      newContactButton,
      scopeTitle,
      typography.heading,
      typography.title,
    ],
  );

  const inShellHeader = useShellHeaderSlot('contacts', headerSlot);

  const handleReselect = useCallback(() => {
    setDetailOpen(false);
    setAnchorCursor(null);
    setActiveLetter(null);
    flatListRef.current?.scrollToOffset({ offset: 0, animated: true });
  }, []);
  useShellRouteReselect('contacts', handleReselect);

  const handleSelectScope = useCallback(
    (nextScope: ContactsScope) => {
      setUserScope(nextScope);
      setAnchorCursor(null);
      setActiveLetter(null);
      setSelectionMode(false);
      setSelectedIds(new Set());
      setDetailOpen(false);
      setDrawerError(null);
      if (drawerMode === 'overlay') {
        setDrawerOpen(false);
      }
    },
    [drawerMode, setDrawerOpen],
  );

  const handleToggleSort = useCallback(() => {
    setSort((prev) => (prev === 'first' ? 'last' : 'first'));
    setAnchorCursor(null);
    setActiveLetter(null);
  }, []);

  const handleJumpToLetter = useCallback(
    (letter: string, section: ContactIndexSection) => {
      setActiveLetter(letter);
      if (anchorCursor === null && section.offset < contacts.length) {
        flatListRef.current?.scrollToIndex({
          index: section.offset,
          animated: false,
        });
        return;
      }
      setAnchorCursor(section.start_cursor);
    },
    [anchorCursor, contacts.length],
  );

  const handleJumpToTop = useCallback(() => {
    setAnchorCursor(null);
    setActiveLetter(null);
    flatListRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, []);

  const handleSelectContact = useCallback(
    (contact: ContactSummary) => {
      setSelectedContactId(contact.id);
      setDetailOpen(true);
      if (cacheStore) {
        void recordRecentOpenedItem(cacheStore, {
          pillar: 'contacts',
          itemId: contact.id,
          route: `/contacts/${encodeURIComponent(contact.id)}`,
          title: formatContactDisplayName(contact, sort),
          subtitle: contact.email || contact.organization || '',
        }).catch(() => undefined);
      }
    },
    [cacheStore, sort],
  );

  const handleToggleSelectionMode = useCallback(() => {
    setSelectionMode((prev) => {
      if (prev) {
        setSelectedIds(new Set());
      }
      return !prev;
    });
  }, []);

  const handleToggleSelectContact = useCallback((contact: ContactSummary) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(contact.id)) {
        next.delete(contact.id);
      } else {
        next.add(contact.id);
      }
      return next;
    });
  }, []);

  const handleEnterSelectionWithContact = useCallback((contact: ContactSummary) => {
    setSelectionMode(true);
    setSelectedIds(new Set([contact.id]));
  }, []);

  const handleClearSelection = useCallback(() => {
    setSelectionMode(false);
    setSelectedIds(new Set());
  }, []);

  const handleOpenSyncSettings = useCallback(() => {
    const url = buildWebCalendarContactsSettingsUrl(instanceUrl);
    if (!url) {
      return;
    }
    void openWebBrowser(url).catch(() => undefined);
  }, [instanceUrl, openWebBrowser]);

  const handleCreateBook = useCallback(
    async (input: { readonly name: string; readonly color?: string }) => {
      if (!apiClient) {
        return;
      }
      setMutationBusy(true);
      setDrawerError(null);
      try {
        await createAddressBook(apiClient, input);
        await invalidateContactsQueries(queryClient);
      } catch (err) {
        setDrawerError(getErrorMessage(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, queryClient],
  );

  const handleUpdateBook = useCallback(
    async (bookId: string, input: { readonly name?: string; readonly color?: string }) => {
      if (!apiClient) {
        return;
      }
      setMutationBusy(true);
      setDrawerError(null);
      try {
        await updateAddressBook(apiClient, bookId, input);
        await invalidateContactsQueries(queryClient);
      } catch (err) {
        setDrawerError(getErrorMessage(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, queryClient],
  );

  const handleDeleteBook = useCallback(
    async (bookId: string) => {
      if (!apiClient) {
        return;
      }
      setMutationBusy(true);
      setDrawerError(null);
      try {
        await deleteAddressBook(apiClient, bookId);
        await invalidateContactsQueries(queryClient);
      } catch (err) {
        setDrawerError(getErrorMessage(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, queryClient],
  );

  const handleCreateGroup = useCallback(
    async (bookId: string, name: string) => {
      if (!apiClient) {
        return;
      }
      setMutationBusy(true);
      setDrawerError(null);
      try {
        await createContactGroup(apiClient, bookId, name);
        await invalidateContactsQueries(queryClient);
      } catch (err) {
        setDrawerError(getErrorMessage(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, queryClient],
  );

  const handleRenameGroup = useCallback(
    async (group: GroupSummary, name: string) => {
      if (!apiClient) {
        return;
      }
      setMutationBusy(true);
      setDrawerError(null);
      try {
        await renameContactGroup(apiClient, group.id, group.etag, name);
        await invalidateContactsQueries(queryClient);
      } catch (err) {
        setDrawerError(getErrorMessage(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, queryClient],
  );

  const handleDeleteGroup = useCallback(
    async (group: GroupSummary) => {
      if (!apiClient) {
        return;
      }
      setMutationBusy(true);
      setDrawerError(null);
      try {
        await deleteContactGroup(apiClient, group.id, group.etag);
        await invalidateContactsQueries(queryClient);
      } catch (err) {
        setDrawerError(getErrorMessage(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, queryClient],
  );

  const handleEmailGroup = useCallback(
    async (group: GroupSummary) => {
      if (!apiClient) {
        return;
      }
      setMutationBusy(true);
      setDrawerError(null);
      try {
        const recipients = await fetchGroupMemberRecipients(
          apiClient,
          group.address_book_id,
          group.id,
        );
        openComposer({
          mode: 'new',
          bcc: recipients,
          source: 'contacts-group',
        });
      } catch (err) {
        setDrawerError(getErrorMessage(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient],
  );

  const selectedContactObjects = useMemo(
    () => contacts.filter((c) => selectedIds.has(c.id)),
    [contacts, selectedIds],
  );

  const handleBulkCopyToBook = useCallback(
    async (destinationBookId: string) => {
      if (!apiClient || isOffline || selectedContactObjects.length === 0) {
        return;
      }
      setMutationBusy(true);
      setDrawerError(null);
      try {
        await runBulkCopyOrMove(apiClient, 'copy', selectedContactObjects, destinationBookId);
        setSelectionMode(false);
        setSelectedIds(new Set());
        await invalidateContactsQueries(queryClient);
      } catch (err) {
        setDrawerError(getErrorMessage(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, isOffline, queryClient, selectedContactObjects],
  );

  const handleBulkMoveToBook = useCallback(
    async (destinationBookId: string) => {
      if (!apiClient || isOffline || selectedContactObjects.length === 0) {
        return;
      }
      setMutationBusy(true);
      setDrawerError(null);
      try {
        await runBulkCopyOrMove(apiClient, 'move', selectedContactObjects, destinationBookId);
        setSelectionMode(false);
        setSelectedIds(new Set());
        await invalidateContactsQueries(queryClient);
      } catch (err) {
        setDrawerError(getErrorMessage(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, isOffline, queryClient, selectedContactObjects],
  );

  const handleBulkAddToGroup = useCallback(
    async (group: GroupSummary) => {
      if (!apiClient || isOffline || selectedContactObjects.length === 0) {
        return;
      }
      setMutationBusy(true);
      setDrawerError(null);
      try {
        await runBulkAddToGroup(
          apiClient,
          group,
          selectedContactObjects.map((c) => c.id),
        );
        setSelectionMode(false);
        setSelectedIds(new Set());
        await invalidateContactsQueries(queryClient);
      } catch (err) {
        setDrawerError(getErrorMessage(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, isOffline, queryClient, selectedContactObjects],
  );

  const handleBulkDelete = useCallback(async () => {
    if (!apiClient || isOffline || selectedContactObjects.length === 0) {
      return;
    }
    setMutationBusy(true);
    setDrawerError(null);
    try {
      await runBulkDelete(apiClient, selectedContactObjects, cacheStore);
      setSelectionMode(false);
      setSelectedIds(new Set());
      await invalidateContactsQueries(queryClient);
    } catch (err) {
      setDrawerError(getErrorMessage(err));
    } finally {
      setMutationBusy(false);
    }
  }, [apiClient, cacheStore, isOffline, queryClient, selectedContactObjects]);

  const { refreshControl } = usePullToRefresh({
    testID: 'contacts-refresh-control',
    onRefresh: () => invalidateContactsQueries(queryClient),
  });

  const handleEndReached = useCallback(() => {
    if (listQuery.hasNextPage && !listQuery.isFetchingNextPage) {
      void listQuery.fetchNextPage();
    }
  }, [listQuery]);

  const executeSingleDelete = useCallback(
    async (
      detail: ContactDetail,
      etag: string,
      followingTasksAction?: 'keep' | 'delete',
    ) => {
      if (!apiClient || isOffline) {
        return;
      }
      setMutationBusy(true);
      setDeletePrompt(null);
      try {
        await deleteContact(apiClient, detail.id, etag, followingTasksAction, cacheStore);
        setDetailOpen(false);
        if (selectedContactId === detail.id) {
          setSelectedContactId(null);
        }
        setUndoToast({
          contactId: detail.id,
          displayName: formatContactDisplayName(detail, 'first'),
          deletedTasksNote: followingTasksAction === 'delete',
        });
        await invalidateContactsQueries(queryClient);
      } catch (err) {
        setDrawerError(getErrorMessage(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, cacheStore, isOffline, queryClient, selectedContactId],
  );

  const handleRequestDeleteContact = useCallback(
    (detail: ContactDetail, etag: string, book: AddressBook | undefined) => {
      if (isOffline) {
        return;
      }
      const followingCount = detail.following_task_count ?? 0;
      const synced = book ? isSyncedAddressBook(book) : false;
      if (followingCount > 0) {
        setDeletePrompt({
          kind: 'following_tasks',
          contact: detail,
          etag,
          isSynced: synced,
          followingTaskCount: followingCount,
        });
        return;
      }
      if (synced) {
        setDeletePrompt({
          kind: 'synced_book',
          contact: detail,
          etag,
          isSynced: true,
          followingTaskCount: 0,
        });
        return;
      }
      void executeSingleDelete(detail, etag);
    },
    [executeSingleDelete, isOffline],
  );

  const handleUndoSingleDelete = useCallback(async () => {
    if (!apiClient || !undoToast || isOffline) {
      return;
    }
    const targetId = undoToast.contactId;
    setUndoToast(null);
    setMutationBusy(true);
    try {
      const restored = await restoreContactsTrashItem(apiClient, targetId);
      setSelectedContactId(restored.id || targetId);
      await invalidateContactsQueries(queryClient);
    } catch (err) {
      setDrawerError(getErrorMessage(err));
    } finally {
      setMutationBusy(false);
    }
  }, [apiClient, isOffline, queryClient, undoToast]);

  const handleCopySingleContact = useCallback(
    async (detail: ContactDetail, etag: string, destinationBookId: string) => {
      if (!apiClient || isOffline) {
        return;
      }
      setMutationBusy(true);
      try {
        await copyOrMoveSingleContact(
          apiClient,
          'copy',
          detail.address_book_id,
          { id: detail.id, etag },
          destinationBookId,
        );
        await invalidateContactsQueries(queryClient);
      } catch (err) {
        setDrawerError(getErrorMessage(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, isOffline, queryClient],
  );

  const handleMoveSingleContact = useCallback(
    async (detail: ContactDetail, etag: string, destinationBookId: string) => {
      if (!apiClient || isOffline) {
        return;
      }
      setMutationBusy(true);
      try {
        await copyOrMoveSingleContact(
          apiClient,
          'move',
          detail.address_book_id,
          { id: detail.id, etag },
          destinationBookId,
        );
        await invalidateContactsQueries(queryClient);
      } catch (err) {
        setDrawerError(getErrorMessage(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, isOffline, queryClient],
  );

  const handleRestoreTrashItem = useCallback(
    async (trashId: string) => {
      if (!apiClient || isOffline) {
        return;
      }
      setMutationBusy(true);
      setTrashError(null);
      try {
        await restoreContactsTrashItem(apiClient, trashId);
        await invalidateContactsQueries(queryClient);
      } catch (err) {
        setTrashError(getErrorMessage(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, isOffline, queryClient],
  );

  const handleDeleteTrashItem = useCallback(
    async (trashId: string) => {
      if (!apiClient || isOffline) {
        return;
      }
      setMutationBusy(true);
      setTrashError(null);
      try {
        await deleteContactsTrashItem(apiClient, trashId);
        await invalidateContactsQueries(queryClient);
      } catch (err) {
        setTrashError(getErrorMessage(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, isOffline, queryClient],
  );

  const handleEmptyTrash = useCallback(async () => {
    if (!apiClient || isOffline) {
      return;
    }
    setMutationBusy(true);
    setTrashError(null);
    try {
      await emptyContactsTrash(apiClient);
      await invalidateContactsQueries(queryClient);
    } catch (err) {
      setTrashError(getErrorMessage(err));
    } finally {
      setMutationBusy(false);
    }
  }, [apiClient, isOffline, queryClient]);

  const handleEditorSaved = useCallback(
    async (saved: ContactDetail) => {
      setEditorState(null);
      setSelectedContactId(saved.id);
      setDetailOpen(true);
      await invalidateContactsQueries(queryClient);
    },
    [queryClient],
  );

  const trashPane = renderTrashView ? (
    renderTrashView({
      items: trashItems,
      retentionDays: trashRetentionDays,
      isLoading: trashQuery.isLoading,
    })
  ) : (
    <ContactsTrashView
      items={trashItems}
      retentionDays={trashRetentionDays}
      isLoading={trashQuery.isLoading}
      isOffline={isOffline}
      busy={mutationBusy}
      errorMessage={trashError}
      refreshControl={refreshControl}
      onRestore={handleRestoreTrashItem}
      onDeletePermanent={handleDeleteTrashItem}
      onEmptyTrash={handleEmptyTrash}
    />
  );

  const listPane =
    effectiveScope?.kind === 'trash' ? (
      trashPane
    ) : (
      <ContactsListPane
        contacts={contacts}
        books={books}
        groupsByBook={groupsByBook}
        sections={sections}
        totalCount={totalCount}
        sort={sort}
        onToggleSort={handleToggleSort}
        showBookColorBar={effectiveScope?.kind === 'all'}
        selectedContactId={selectedContact?.id ?? null}
        onSelectContact={handleSelectContact}
        selectionMode={selectionMode}
        selectedIds={selectedIds}
        onToggleSelectionMode={handleToggleSelectionMode}
        onToggleSelectContact={handleToggleSelectContact}
        onEnterSelectionWithContact={handleEnterSelectionWithContact}
        onClearSelection={handleClearSelection}
        activeLetter={activeLetter}
        isJumped={anchorCursor !== null}
        onJumpToLetter={handleJumpToLetter}
        onJumpToTop={handleJumpToTop}
        onEndReached={handleEndReached}
        isLoading={booksQuery.isLoading || listQuery.isLoading}
        isFetchingNextPage={listQuery.isFetchingNextPage}
        refreshControl={refreshControl}
        syncBanner={syncBanner}
        showInlineSyncBanner={!drawerOpen}
        onOpenSyncSettings={handleOpenSyncSettings}
        bulkBusy={mutationBusy}
        onBulkCopyToBook={handleBulkCopyToBook}
        onBulkMoveToBook={handleBulkMoveToBook}
        onBulkAddToGroup={handleBulkAddToGroup}
        onBulkDelete={handleBulkDelete}
        flatListRef={flatListRef}
      />
    );

  const emptyDetail = (
    <View testID="contacts-empty-detail" style={[styles.emptyDetail, { padding: spacing.xxl }]}>
      <ContactRound size={26} color={colors.textMuted} strokeWidth={1.6} />
      <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
        Select a contact
      </Text>
      <Text style={[typography.secondary, styles.emptyCopy, { color: colors.textSecondary }]}>
        Choose a person from the directory to view their details.
      </Text>
    </View>
  );

  const detailPane = (() => {
    if (effectiveScope?.kind === 'trash' || !activeDetailContactId) {
      return emptyDetail;
    }
    const book = selectedContact ? booksById.get(selectedContact.address_book_id) : undefined;
    if (renderDetailPane && selectedContact) {
      return renderDetailPane({
        contact: selectedContact,
        book,
        books,
        onBack: () => setDetailOpen(false),
      });
    }
    return (
      <ContactDetailPane
        contactId={activeDetailContactId}
        summary={selectedContact ?? undefined}
        book={book}
        books={books}
        groupsByBook={groupsByBook}
        apiClient={apiClient}
        cacheStore={cacheStore}
        isOffline={isOffline}
        busy={mutationBusy}
        onEdit={(detail, etag) => setEditorState({ mode: 'edit', contact: detail, etag })}
        onDelete={handleRequestDeleteContact}
        onCopyToBook={handleCopySingleContact}
        onMoveToBook={handleMoveSingleContact}
        onShowAllInMail={handleShowAllInMail}
        openUrl={openUrl}
        openWebBrowser={openWebBrowser}
        copyToClipboard={copyToClipboard}
        exportVCard={exportVCard}
      />
    );
  })();

  const drawerContent = (
    <ContactsDrawerContent
      books={books}
      groupsByBook={groupsByBook}
      scope={effectiveScope}
      capabilities={capabilities}
      trashCount={trashItems.length}
      trashRetentionDays={trashRetentionDays}
      syncBanner={syncBanner}
      busy={mutationBusy}
      isOffline={isOffline}
      errorMessage={drawerError}
      onSelectScope={handleSelectScope}
      onCreateBook={handleCreateBook}
      onUpdateBook={handleUpdateBook}
      onDeleteBook={handleDeleteBook}
      onCreateGroup={handleCreateGroup}
      onRenameGroup={handleRenameGroup}
      onDeleteGroup={handleDeleteGroup}
      onEmailGroup={handleEmailGroup}
      onOpenSyncSettings={handleOpenSyncSettings}
    />
  );

  return (
    <View testID="contacts-screen" style={styles.root}>
      {!inShellHeader ? (
        <View
          testID="contacts-standalone-header"
          style={[
            styles.standaloneHeader,
            {
              backgroundColor: colors.bgChrome,
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: spacing.sm,
            },
          ]}
        >
          <AppDrawerToggleButton
            testID="contacts-drawer-toggle"
            open={drawerOpen}
            onPress={handleToggleDrawer}
            accessibilityLabel={drawerOpen ? 'Close Contacts drawer' : 'Open Contacts drawer'}
          />
          <Text
            testID="contacts-scope-title"
            numberOfLines={1}
            style={[typography.heading, styles.headerTitleText, { color: colors.textPrimary }]}
          >
            {scopeTitle}
          </Text>
          {newContactButton}
        </View>
      ) : null}

      <AppDrawer
        testID="contacts-app-drawer"
        title="Contacts"
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        drawerContent={drawerContent}
      >
        <TwoPaneLayout
          testID="contacts-two-pane"
          listPane={listPane}
          detailPane={detailPane}
          emptyDetail={emptyDetail}
          hasSelection={effectiveScope?.kind !== 'trash' && Boolean(activeDetailContactId)}
          isDetailOpen={detailOpen}
          onBack={() => setDetailOpen(false)}
          backLabel={scopeTitle}
        />
      </AppDrawer>

      {/* Contact Create / Edit modal sheet */}
      {editorState ? (
        <ContactEditorSheet
          mode={editorState.mode}
          contact={editorState.mode === 'edit' ? editorState.contact : undefined}
          etag={editorState.mode === 'edit' ? editorState.etag : undefined}
          books={books}
          defaultBookId={defaultWritableBookId}
          apiClient={apiClient}
          cacheStore={cacheStore}
          isOffline={isOffline}
          pickAndCropPhoto={pickAndCropPhoto}
          onSaved={(saved) => void handleEditorSaved(saved)}
          onClose={() => setEditorState(null)}
        />
      ) : null}

      {/* 3-way birthday-task delete confirmation OR synced-book upstream warning */}
      {deletePrompt ? (
        <View
          testID={
            deletePrompt.kind === 'following_tasks'
              ? 'contact-delete-following-dialog'
              : 'contact-delete-synced-dialog'
          }
          accessibilityViewIsModal
          style={styles.dialogBackdrop}
        >
          <View
            style={[
              styles.dialogCard,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderStrong,
                borderRadius: radii.lg,
                padding: spacing.lg,
                gap: spacing.md,
              },
            ]}
          >
            <View style={styles.dialogTitleRow}>
              <AlertTriangle size={18} color={colors.statusWarn} strokeWidth={2} />
              <Text style={[typography.heading, { color: colors.textPrimary, flex: 1 }]}>
                {`Delete ${formatContactDisplayName(deletePrompt.contact, 'first')}?`}
              </Text>
            </View>

            {deletePrompt.kind === 'following_tasks' ? (
              <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                {deletePrompt.followingTaskCount === 1
                  ? '1 task follows this contact’s birthday. Deleted tasks move to Trash.'
                  : `${deletePrompt.followingTaskCount} tasks follow this contact’s birthday. Deleted tasks move to Trash.`}
              </Text>
            ) : null}

            {deletePrompt.isSynced ? (
              <Text style={[typography.secondary, { color: colors.statusWarn }]}>
                This contact is in a synced Address Book. Deleting it here will also delete it from
                the connected provider on the next sync.
              </Text>
            ) : null}

            {deletePrompt.kind === 'following_tasks' ? (
              <View style={styles.dialogActions}>
                <Pressable
                  testID="contact-delete-following-cancel"
                  onPress={() => setDeletePrompt(null)}
                  accessibilityRole="button"
                  accessibilityLabel="Cancel"
                  style={[
                    styles.dialogBtn,
                    {
                      borderRadius: radii.sm,
                      borderColor: colors.borderHairline,
                      backgroundColor: colors.bgSubtle,
                    },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.textPrimary }]}>Cancel</Text>
                </Pressable>
                <Pressable
                  testID="contact-delete-following-keep"
                  disabled={mutationBusy}
                  onPress={() =>
                    void executeSingleDelete(deletePrompt.contact, deletePrompt.etag, 'keep')
                  }
                  accessibilityRole="button"
                  accessibilityLabel="Delete contact only"
                  style={[
                    styles.dialogBtn,
                    {
                      borderRadius: radii.sm,
                      borderColor: colors.borderStrong,
                      backgroundColor: colors.bgSubtle,
                    },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
                    Delete contact only
                  </Text>
                </Pressable>
                <Pressable
                  testID="contact-delete-following-delete"
                  disabled={mutationBusy}
                  onPress={() =>
                    void executeSingleDelete(deletePrompt.contact, deletePrompt.etag, 'delete')
                  }
                  accessibilityRole="button"
                  accessibilityLabel="Delete contact and tasks"
                  style={[
                    styles.dialogBtn,
                    {
                      borderRadius: radii.sm,
                      borderColor: colors.statusErr,
                      backgroundColor: colors.statusErr,
                    },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
                    {deletePrompt.followingTaskCount === 1
                      ? 'Delete contact & task'
                      : `Delete contact & ${deletePrompt.followingTaskCount} tasks`}
                  </Text>
                </Pressable>
              </View>
            ) : (
              <View style={styles.dialogActions}>
                <Pressable
                  testID="contact-delete-synced-cancel"
                  onPress={() => setDeletePrompt(null)}
                  accessibilityRole="button"
                  accessibilityLabel="Cancel"
                  style={[
                    styles.dialogBtn,
                    {
                      borderRadius: radii.sm,
                      borderColor: colors.borderHairline,
                      backgroundColor: colors.bgSubtle,
                    },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.textPrimary }]}>Cancel</Text>
                </Pressable>
                <Pressable
                  testID="contact-delete-synced-confirm"
                  disabled={mutationBusy}
                  onPress={() => void executeSingleDelete(deletePrompt.contact, deletePrompt.etag)}
                  accessibilityRole="button"
                  accessibilityLabel="Delete contact"
                  style={[
                    styles.dialogBtn,
                    {
                      borderRadius: radii.sm,
                      borderColor: colors.statusErr,
                      backgroundColor: colors.statusErr,
                    },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
                    Delete
                  </Text>
                </Pressable>
              </View>
            )}
          </View>
        </View>
      ) : null}

      {/* Single-delete Undo toast */}
      {undoToast ? (
        <View
          testID="contact-delete-undo-toast"
          style={[
            styles.undoToast,
            {
              backgroundColor: colors.bgElevated,
              borderColor: colors.borderStrong,
              borderRadius: radii.md,
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.sm,
            },
          ]}
        >
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={[typography.secondary, { color: colors.textPrimary }]}>
              {`Moved ${undoToast.displayName} to Trash`}
            </Text>
            {undoToast.deletedTasksNote ? (
              <Text style={[typography.caption, { color: colors.textMuted }]}>
                Undo restores only the contact; linked tasks stay in Tasks Trash.
              </Text>
            ) : null}
          </View>
          <Pressable
            testID="contact-delete-undo-button"
            disabled={isOffline || mutationBusy}
            onPress={() => void handleUndoSingleDelete()}
            accessibilityRole="button"
            accessibilityLabel="Undo delete"
            style={[
              styles.undoBtn,
              {
                borderRadius: radii.sm,
                backgroundColor: colors.selectionBg,
                borderColor: colors.selectionBorder,
              },
            ]}
          >
            <RotateCcw size={13} color={colors.accentText} strokeWidth={2} />
            <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
              Undo
            </Text>
          </Pressable>
          <Pressable
            testID="contact-delete-undo-dismiss"
            onPress={() => setUndoToast(null)}
            accessibilityRole="button"
            accessibilityLabel="Dismiss"
          >
            <X size={15} color={colors.textMuted} />
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  standaloneHeader: {
    height: 48,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  headerTitleCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  headerTitleText: {
    flex: 1,
    minWidth: 0,
  },
  newContactBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
    minHeight: 32,
  },
  emptyDetail: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  emptyCopy: {
    textAlign: 'center',
  },
  dialogBackdrop: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 60,
    backgroundColor: 'rgba(0,0,0,0.45)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  dialogCard: {
    width: '100%',
    maxWidth: 420,
    borderWidth: 1,
  },
  dialogTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  dialogActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    gap: 8,
  },
  dialogBtn: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  undoToast: {
    position: 'absolute',
    left: 16,
    right: 16,
    bottom: 16,
    zIndex: 55,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  undoBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
});
