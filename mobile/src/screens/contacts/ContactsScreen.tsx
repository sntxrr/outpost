import type { OutpostApiClient } from '@outpost/api-client';
import { useQueryClient } from '@tanstack/react-query';
import * as WebBrowser from 'expo-web-browser';
import { ContactRound, Lock, Mail, Phone, Trash2 } from 'lucide-react-native';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { FlatList, Linking, StyleSheet, Text, View, type ListRenderItemInfo } from 'react-native';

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
  useShellHeaderSlot,
  useShellRouteReselect,
  type ShellHeaderSlotConfig,
} from '@/navigation';
import type { CacheStore } from '@/storage';
import { TwoPaneLayout } from '@/surfaces';
import { useTheme } from '@/theme';

import { ContactsDrawerContent } from './ContactsDrawerContent';
import { ContactsListPane } from './ContactsListPane';
import {
  buildWebCalendarContactsSettingsUrl,
  createAddressBook,
  createContactGroup,
  deleteAddressBook,
  deleteContactGroup,
  fetchGroupMemberRecipients,
  formatContactDisplayName,
  getContactInitials,
  getContactsSyncIssues,
  invalidateContactsQueries,
  renameContactGroup,
  resolveDefaultContactsScope,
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
  /** Injectable system-browser opener for Sync Conflict banner tests. */
  readonly openWebBrowser?: (url: string) => Promise<void>;
  /** Extension seam for #1095 full Contact detail pane. */
  readonly renderDetailPane?: (props: ContactsDetailSlotProps) => React.ReactNode;
  /** Extension seam for #1095 full Contacts Trash view. */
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
export function ContactsScreen({
  apiClient: apiClientProp,
  capabilities: capabilitiesProp,
  instanceUrl: instanceUrlProp,
  cacheStore: cacheStoreProp,
  openWebBrowser = defaultOpenWebBrowser,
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
  const drawerMode = resolveAppDrawerMode(layout.windowWidth);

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

  const flatListRef = useRef<FlatList<ContactSummary> | null>(null);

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
    if (contacts.length === 0) {
      return null;
    }
    if (selectedContactId) {
      const exact = contacts.find((c) => c.id === selectedContactId);
      if (exact) {
        return exact;
      }
    }
    return contacts[0] ?? null;
  }, [contacts, selectedContactId]);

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
      hasAttachedStrip: false,
    }),
    [
      colors.textPrimary,
      drawerOpen,
      handleToggleDrawer,
      layout.isCompactLandscape,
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

  const handleSelectContact = useCallback((contact: ContactSummary) => {
    setSelectedContactId(contact.id);
    setDetailOpen(true);
  }, []);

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
      if (!apiClient || selectedContactObjects.length === 0) {
        return;
      }
      setMutationBusy(true);
      try {
        await runBulkCopyOrMove(apiClient, 'copy', selectedContactObjects, destinationBookId);
        setSelectionMode(false);
        setSelectedIds(new Set());
        await invalidateContactsQueries(queryClient);
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, queryClient, selectedContactObjects],
  );

  const handleBulkMoveToBook = useCallback(
    async (destinationBookId: string) => {
      if (!apiClient || selectedContactObjects.length === 0) {
        return;
      }
      setMutationBusy(true);
      try {
        await runBulkCopyOrMove(apiClient, 'move', selectedContactObjects, destinationBookId);
        setSelectionMode(false);
        setSelectedIds(new Set());
        await invalidateContactsQueries(queryClient);
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, queryClient, selectedContactObjects],
  );

  const handleBulkAddToGroup = useCallback(
    async (group: GroupSummary) => {
      if (!apiClient || selectedContactObjects.length === 0) {
        return;
      }
      setMutationBusy(true);
      try {
        await runBulkAddToGroup(
          apiClient,
          group,
          selectedContactObjects.map((c) => c.id),
        );
        setSelectionMode(false);
        setSelectedIds(new Set());
        await invalidateContactsQueries(queryClient);
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, queryClient, selectedContactObjects],
  );

  const handleBulkDelete = useCallback(async () => {
    if (!apiClient || selectedContactObjects.length === 0) {
      return;
    }
    setMutationBusy(true);
    try {
      await runBulkDelete(apiClient, selectedContactObjects);
      setSelectionMode(false);
      setSelectedIds(new Set());
      await invalidateContactsQueries(queryClient);
    } finally {
      setMutationBusy(false);
    }
  }, [apiClient, queryClient, selectedContactObjects]);

  const { refreshControl } = usePullToRefresh({
    testID: 'contacts-refresh-control',
    onRefresh: () => invalidateContactsQueries(queryClient),
  });

  const handleEndReached = useCallback(() => {
    if (listQuery.hasNextPage && !listQuery.isFetchingNextPage) {
      void listQuery.fetchNextPage();
    }
  }, [listQuery]);

  const renderTrashItem = useCallback(
    ({ item }: ListRenderItemInfo<ContactsTrashSummaryResource>) => (
      <View
        testID={`contacts-trash-row-${item.id}`}
        style={[styles.trashRow, { borderBottomColor: colors.borderHairline }]}
      >
        <View style={styles.trashRowText}>
          <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
            {item.display_name}
          </Text>
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            {item.organization
              ? `${item.organization} · ${item.address_book_name}`
              : item.address_book_name}
          </Text>
        </View>
      </View>
    ),
    [colors.borderHairline, colors.textPrimary, colors.textSecondary, typography.bodyMedium, typography.caption],
  );

  const trashPane = renderTrashView ? (
    renderTrashView({
      items: trashItems,
      retentionDays: trashRetentionDays,
      isLoading: trashQuery.isLoading,
    })
  ) : (
    <View testID="contacts-trash-view" style={styles.trashPane}>
      <View
        style={[
          styles.trashRetentionBanner,
          {
            backgroundColor: colors.bgSubtle,
            borderBottomColor: colors.borderHairline,
            paddingHorizontal: spacing.md,
            paddingVertical: spacing.sm,
          },
        ]}
      >
        <Trash2 size={15} color={colors.textMuted} strokeWidth={1.85} />
        <Text style={[typography.caption, { color: colors.textSecondary }]}>
          {`Trashed contacts are kept for ${trashRetentionDays} days before permanent removal.`}
        </Text>
      </View>
      <FlatList
        testID="contacts-trash-list"
        data={trashItems}
        keyExtractor={(item) => item.id}
        renderItem={renderTrashItem}
        refreshControl={refreshControl}
        ListEmptyComponent={
          <View style={styles.emptyDetail}>
            <Trash2 size={26} color={colors.textMuted} strokeWidth={1.6} />
            <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
              Trash is empty
            </Text>
          </View>
        }
      />
    </View>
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
    if (effectiveScope?.kind === 'trash' || !selectedContact) {
      return emptyDetail;
    }
    const book = booksById.get(selectedContact.address_book_id);
    if (renderDetailPane) {
      return renderDetailPane({
        contact: selectedContact,
        book,
        books,
        onBack: () => setDetailOpen(false),
      });
    }
    const displayName = formatContactDisplayName(selectedContact, 'first');
    return (
      <View
        testID="contacts-detail-preview"
        style={[styles.detailPreview, { padding: spacing.xl, gap: spacing.md }]}
      >
        <View style={styles.detailHeader}>
          <View
            style={[
              styles.detailAvatar,
              { backgroundColor: colors.bgSubtle, borderColor: colors.borderHairline },
            ]}
          >
            <Text style={[typography.heading, { color: colors.textSecondary }]}>
              {getContactInitials(selectedContact)}
            </Text>
          </View>
          <View style={styles.detailTitleCol}>
            <Text style={[typography.title, { color: colors.textPrimary }]}>{displayName}</Text>
            {selectedContact.organization ? (
              <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                {selectedContact.organization}
              </Text>
            ) : null}
            {book ? (
              <View style={styles.bookBadgeRow}>
                <View style={[styles.bookBadgeDot, { backgroundColor: book.color }]} />
                <Text style={[typography.caption, { color: colors.textMuted }]}>{book.name}</Text>
                {!book.writable ? (
                  <Lock size={11} color={colors.textMuted} strokeWidth={1.9} />
                ) : null}
              </View>
            ) : null}
          </View>
        </View>

        {selectedContact.email ? (
          <View
            style={[
              styles.detailField,
              {
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
                backgroundColor: colors.bgElevated,
              },
            ]}
          >
            <Mail size={15} color={colors.textSecondary} />
            <Text style={[typography.secondary, { color: colors.textPrimary }]}>
              {selectedContact.email}
            </Text>
          </View>
        ) : null}

        {selectedContact.phone ? (
          <View
            style={[
              styles.detailField,
              {
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
                backgroundColor: colors.bgElevated,
              },
            ]}
          >
            <Phone size={15} color={colors.textSecondary} />
            <Text style={[typography.secondary, { color: colors.textPrimary }]}>
              {selectedContact.phone}
            </Text>
          </View>
        ) : null}
      </View>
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
          hasSelection={effectiveScope?.kind !== 'trash' && Boolean(selectedContact)}
          isDetailOpen={detailOpen}
          onBack={() => setDetailOpen(false)}
          backLabel={scopeTitle}
        />
      </AppDrawer>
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
  trashPane: {
    flex: 1,
    minHeight: 0,
  },
  trashRetentionBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderBottomWidth: 1,
  },
  trashRow: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  trashRowText: {
    gap: 2,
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
  detailPreview: {
    flex: 1,
  },
  detailHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  detailAvatar: {
    width: 52,
    height: 52,
    borderRadius: 26,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  detailTitleCol: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  bookBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 2,
  },
  bookBadgeDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  detailField: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
});
