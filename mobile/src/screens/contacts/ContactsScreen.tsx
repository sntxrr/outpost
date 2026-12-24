import type { OutpostApiClient } from '@outpost/api-client';
import { useQueryClient } from '@tanstack/react-query';
import * as Sharing from 'expo-sharing';
import * as WebBrowser from 'expo-web-browser';
import { ContactRound, Trash2 } from 'lucide-react-native';
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { FlatList, Linking, StyleSheet, Text, View } from 'react-native';

import { hasCapability, MOBILE_CAPABILITIES, type CapabilitySource } from '@/auth';
import {
  useOptionalCoreRuntime,
  useOptionalMobileRuntime,
  usePullToRefresh,
} from '@/core';
import { useResponsiveLayout } from '@/layout';
import {
  AppDrawer,
  AppDrawerTitleTrigger,
  ShellHeaderNewButton,
  openComposer,
  resolveAppDrawerMode,
  useIsShellRouteActive,
  useOpenInAppTarget,
  useShellHeaderSlot,
  useShellRouteReselect,
  type ComposerRecipient,
  type ShellHeaderSlotConfig,
} from '@/navigation';
import { CONTACTS_PENDING_ACTIONS, type PendingChangesEngine } from '@/queue';
import { AddToTasksSheet } from '@/screens/tasks/AddToTasksSheet';
import { recordRecentOpenedItem, type CacheStore } from '@/storage';
import {
  removeScopedCacheFile,
  writeScopedCacheFile,
} from '@/storage/scoped-cache-file';
import { setTabFocused } from '@/sync';
import {
  ActionSheet,
  ConfirmSheet,
  TwoPaneLayout,
  showToast,
  showTrashToast,
  type ActionSheetAction,
} from '@/surfaces';
import { useTheme } from '@/theme';

import { openUnifiedSearch } from '../search/search-bus';

import {
  ContactCalendarHandoffSheet,
  type ContactCalendarHandoffSeed,
} from './ContactCalendarHandoffSheet';
import { ContactDetailPane, registerContactsOverlayRenderer } from './ContactDetailPane';
import { ContactEditorSheet, type CroppedContactPhoto } from './ContactEditorSheet';
import { ContactsDrawerContent } from './ContactsDrawerContent';
import { ContactsListPane } from './ContactsListPane';
import { ContactsTrashView } from './ContactsTrashView';
import {
  CACHE_CONTACTS_CURSOR_PREFIX,
  OFFLINE_CONTACTS_EDIT_MESSAGE,
  addContactMailVIP,
  buildPhoneSmsUrl,
  buildPhoneTelUrl,
  buildWebCalendarContactsSettingsUrl,
  contactsQueryKeys,
  copyOrMoveSingleContact,
  createAddressBook,
  createContactGroup,
  deleteAddressBook,
  deleteAddressBookTrashItem,
  deleteContactGroup,
  deleteContactsTrashItem,
  emptyContactsTrash,
  exportContactsVCard,
  fetchAddressBookTrashDetail,
  fetchContactDetail,
  fetchGroupMemberRecipients,
  findContactMailVIP,
  formatContactDisplayName,
  getContactsSyncIssues,
  invalidateContactsQueries,
  isCacheContactsCursor,
  isSyncedAddressBook,
  isValidEmailAddress,
  removeContactMailVIP,
  renameContactGroup,
  resolveDefaultContactsScope,
  resolveDefaultWritableBookId,
  restoreAddressBookTrashItem,
  restoreContactsTrashItem,
  runBulkAddToGroup,
  runBulkCopyOrMove,
  supportsAddressBookTrash,
  updateAddressBook,
  useAddressBooksQuery,
  useAddressBookTrashQuery,
  useAllContactGroupsQuery,
  useContactsIndexQuery,
  useContactsListQuery,
  useContactsTrashQuery,
  useMailAccountsQuery,
  useMailVIPsQuery,
  useSyncConnectionsQuery,
  type AddressBook,
  type AddressBookTrashSummaryResource,
  type ContactDetail,
  type ContactDetailResult,
  type ContactIndexSection,
  type ContactSort,
  type ContactSummary,
  type ContactsScope,
  type ContactsTrashSummaryResource,
  type GroupSummary,
  type MailVIPListResponse,
} from './contacts-queries';
import {
  executeContactsDelete,
  useLiveContactsConnection,
  type ContactDeleteTarget,
} from './contacts-trash-actions';

const EMPTY_BOOKS: readonly AddressBook[] = [];
const EMPTY_GROUPS_BY_BOOK: Readonly<Record<string, readonly GroupSummary[]>> = {};
const EMPTY_SECTIONS: readonly ContactIndexSection[] = [];
const EMPTY_CONTACTS: readonly ContactSummary[] = [];
const EMPTY_TRASH_ITEMS: readonly ContactsTrashSummaryResource[] = [];
const EMPTY_TRASH_BOOKS: readonly AddressBookTrashSummaryResource[] = [];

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
  /** Optional `PendingChangesEngine` override for offline deletes (defaults to `MobileRuntime.queueEngine`). */
  readonly queueEngine?: PendingChangesEngine | null;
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
  /** Injectable multi-contact `.vcf` exporter for bulk Export action. */
  readonly exportBatchVCard?: (contacts: readonly ContactSummary[]) => Promise<void>;
  /** Injectable photo picker/cropper for Contact editor tests. */
  readonly pickAndCropPhoto?: () => Promise<CroppedContactPhoto | null>;
  /** Optional handler invoked when tapping `"Show all in Mail"` in Recent Mail. */
  readonly onShowAllInMail?: (searchQuery: string) => void;
  /** Extension seam for custom Contact detail pane. */
  readonly renderDetailPane?: (props: ContactsDetailSlotProps) => React.ReactNode;
  /** Extension seam for custom Contacts Trash view. */
  readonly renderTrashView?: (props: {
    readonly items: readonly ContactsTrashSummaryResource[];
    readonly books: readonly AddressBookTrashSummaryResource[];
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

function sanitizeVCardBundleFilename(contacts: readonly ContactSummary[]): string {
  if (contacts.length === 1) {
    const single = contacts[0]!;
    const name = formatContactDisplayName(single, 'first');
    const slug = name
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '');
    return `${slug || single.id}.vcf`;
  }
  return `contacts-${contacts.length}.vcf`;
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

export function ContactsScreen({
  apiClient: apiClientProp,
  capabilities: capabilitiesProp,
  instanceUrl: instanceUrlProp,
  cacheStore: cacheStoreProp,
  queueEngine: queueEngineProp,
  isOffline: isOfflineProp,
  openUrl,
  openWebBrowser = defaultOpenWebBrowser,
  copyToClipboard,
  exportVCard,
  exportBatchVCard,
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
  const { colors, spacing, typography } = theme;

  const apiClient = apiClientProp !== undefined ? apiClientProp : (coreRuntime?.apiClient ?? null);
  const isOffline =
    isOfflineProp !== undefined
      ? isOfflineProp
      : coreRuntime?.reachability.status === 'offline';
  const queueEngine =
    queueEngineProp !== undefined ? queueEngineProp : (mobileRuntime?.queueEngine ?? null);
  const automaticCacheDir = mobileRuntime?.storage?.layout.automaticCacheDir;
  const automaticFileCache = mobileRuntime?.automaticFileCache;
  const getLiveConnection = useLiveContactsConnection(apiClient, isOffline);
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
  const hasAddressBookTrash = supportsAddressBookTrash(capabilities);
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
  const [bulkSyncedDeleteTargets, setBulkSyncedDeleteTargets] = useState<
    readonly ContactDeleteTarget[] | null
  >(null);
  const [calendarHandoffSeed, setCalendarHandoffSeed] =
    useState<ContactCalendarHandoffSeed | null>(null);
  const [bulkAddToTasksTarget, setBulkAddToTasksTarget] = useState<{
    readonly id: string;
    readonly title: string;
  } | null>(null);
  const [settlingOfflineDeleteIds, setSettlingOfflineDeleteIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const releaseSettlingIds = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) {
      return;
    }
    setSettlingOfflineDeleteIds((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const id of ids) {
        if (next.delete(id)) {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const readActiveOfflineDeleteIds = useCallback(
    (snapshot: ReturnType<PendingChangesEngine['getSnapshot']> | null): Set<string> => {
      const ids = new Set<string>();
      if (!snapshot) {
        return ids;
      }
      for (const item of snapshot.items) {
        if (
          item.action === CONTACTS_PENDING_ACTIONS.CONTACT_DELETE &&
          item.status !== 'failed' &&
          item.status !== 'conflict' &&
          item.entityId
        ) {
          ids.add(item.entityId);
        }
      }
      return ids;
    },
    [],
  );

  const subscribeQueue = useCallback(
    (listener: () => void) => (queueEngine ? queueEngine.subscribe(listener) : () => undefined),
    [queueEngine],
  );
  const getQueueSnapshot = useCallback(
    () => (queueEngine ? queueEngine.getSnapshot() : null),
    [queueEngine],
  );
  const queueSnapshot = useSyncExternalStore(
    subscribeQueue,
    getQueueSnapshot,
    () => null,
  );

  const pendingOfflineDeleteIds = useMemo<ReadonlySet<string>>(
    () => readActiveOfflineDeleteIds(queueSnapshot),
    [queueSnapshot, readActiveOfflineDeleteIds],
  );

  const hiddenDeleteIds = useMemo<ReadonlySet<string>>(() => {
    if (settlingOfflineDeleteIds.size === 0) {
      return pendingOfflineDeleteIds;
    }
    if (pendingOfflineDeleteIds.size === 0) {
      return settlingOfflineDeleteIds;
    }
    const merged = new Set<string>(pendingOfflineDeleteIds);
    for (const id of settlingOfflineDeleteIds) {
      merged.add(id);
    }
    return merged;
  }, [pendingOfflineDeleteIds, settlingOfflineDeleteIds]);

  const undoneOfflineDeleteIdsRef = useRef<Set<string>>(new Set());

  // Mirror Drive's settling pattern inside the external queue subscription so:
  // 1) A failed or conflicted queued delete reappears immediately in the list.
  // 2) A drained delete stays hidden while `invalidateContactsQueries` refetches,
  //    preventing deleted contacts from flashing back briefly on reconnect.
  // 3) An Undo cancel releases immediately with zero refetch lag.
  useEffect(() => {
    if (!queueEngine) {
      return;
    }
    let prevActiveIds = readActiveOfflineDeleteIds(queueEngine.getSnapshot());
    let prevLastDrainAt = queueEngine.getSnapshot().lastDrainAt;

    return queueEngine.subscribe(() => {
      const nextSnap = queueEngine.getSnapshot();
      const nextActiveIds = readActiveOfflineDeleteIds(nextSnap);
      const nextLastDrainAt = nextSnap.lastDrainAt;

      const failedOrConflicted = new Set<string>();
      for (const item of nextSnap.items) {
        if (
          item.action === CONTACTS_PENDING_ACTIONS.CONTACT_DELETE &&
          (item.status === 'failed' || item.status === 'conflict') &&
          item.entityId
        ) {
          failedOrConflicted.add(item.entityId);
        }
      }

      const drainedIds: string[] = [];
      for (const id of prevActiveIds) {
        if (nextActiveIds.has(id)) {
          continue;
        }
        if (failedOrConflicted.has(id)) {
          continue;
        }
        if (undoneOfflineDeleteIdsRef.current.delete(id)) {
          continue;
        }
        drainedIds.push(id);
      }

      const drainedOnServer = nextLastDrainAt !== prevLastDrainAt;
      prevActiveIds = nextActiveIds;
      prevLastDrainAt = nextLastDrainAt;

      if (drainedIds.length === 0) {
        return;
      }
      if (!drainedOnServer && getLiveConnection().isOffline) {
        return;
      }

      setSettlingOfflineDeleteIds((prev) => {
        const next = new Set(prev);
        for (const id of drainedIds) {
          next.add(id);
        }
        return next;
      });
      void invalidateContactsQueries(queryClient).finally(() => {
        releaseSettlingIds(drainedIds);
      });
    });
  }, [getLiveConnection, queryClient, queueEngine, readActiveOfflineDeleteIds, releaseSettlingIds]);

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

  const booksQuery = useAddressBooksQuery(apiClient, { cacheStore, isOffline });
  const books = booksQuery.data ?? EMPTY_BOOKS;

  const groupsQuery = useAllContactGroupsQuery(apiClient, books, { cacheStore, isOffline });
  const groupsByBook = groupsQuery.data ?? EMPTY_GROUPS_BY_BOOK;

  const syncConnectionsQuery = useSyncConnectionsQuery(apiClient, !isOffline);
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

  const indexQuery = useContactsIndexQuery(apiClient, effectiveScope, sort, {
    cacheStore,
    isOffline,
  });
  const listQuery = useContactsListQuery(
    apiClient,
    effectiveScope,
    sort,
    anchorCursor,
    cacheStore,
    { isOffline },
  );
  const trashQuery = useContactsTrashQuery(apiClient, apiClient !== null && !isOffline);
  const trashBooksQuery = useAddressBookTrashQuery(
    apiClient,
    capabilities,
    apiClient !== null && !isOffline,
  );

  const contacts = useMemo<readonly ContactSummary[]>(() => {
    if (!listQuery.data?.pages) {
      return EMPTY_CONTACTS;
    }
    const merged: ContactSummary[] = [];
    const seen = new Set<string>();
    for (const page of listQuery.data.pages) {
      for (const item of page.items) {
        if (!seen.has(item.id) && !hiddenDeleteIds.has(item.id)) {
          seen.add(item.id);
          merged.push(item);
        }
      }
    }
    return merged;
  }, [hiddenDeleteIds, listQuery.data]);

  const sections = indexQuery.data?.sections ?? EMPTY_SECTIONS;
  const totalCount = indexQuery.data?.total_count ?? contacts.length;
  const trashItems = trashQuery.data?.items ?? EMPTY_TRASH_ITEMS;
  const trashBooks = hasAddressBookTrash
    ? (trashBooksQuery.data?.items ?? EMPTY_TRASH_BOOKS)
    : EMPTY_TRASH_BOOKS;
  const trashRetentionDays =
    trashQuery.data?.retention_days ?? trashBooksQuery.data?.retention_days ?? 30;
  const totalTrashCount = trashItems.length + trashBooks.length;
  const trashLoadError = trashQuery.error
    ? getErrorMessage(trashQuery.error)
    : hasAddressBookTrash && trashBooksQuery.error
      ? getErrorMessage(trashBooksQuery.error)
      : null;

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
      <ShellHeaderNewButton
        testID="contacts-new-button"
        disabled={!canCreateContact}
        onPress={handleOpenCreateEditor}
        accessibilityLabel="New contact"
      />
    ),
    [canCreateContact, handleOpenCreateEditor],
  );

  const headerSlot = useMemo<ShellHeaderSlotConfig>(
    () => ({
      title: (
        <AppDrawerTitleTrigger
          testID="contacts-drawer-toggle"
          title={scopeTitle}
          open={drawerOpen}
          onPress={handleToggleDrawer}
          accessibilityLabel={`Contacts: ${scopeTitle}`}
        />
      ),
      rightActions: newContactButton,
      hasAttachedStrip: false,
    }),
    [drawerOpen, handleToggleDrawer, newContactButton, scopeTitle],
  );

  const inShellHeader = useShellHeaderSlot('contacts', headerSlot);

  const isRouteActive = useIsShellRouteActive('contacts');
  useEffect(() => {
    setTabFocused('contacts', isRouteActive);
    return () => {
      setTabFocused('contacts', false);
    };
  }, [isRouteActive]);
  const [prevRouteActive, setPrevRouteActive] = useState(isRouteActive);
  if (prevRouteActive !== isRouteActive) {
    setPrevRouteActive(isRouteActive);
    if (!isRouteActive && drawerMode === 'overlay') {
      setDrawerOpen(false);
    }
  }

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
      setAnchorCursor(
        isOffline ? `${CACHE_CONTACTS_CURSOR_PREFIX}${section.offset}` : section.start_cursor,
      );
    },
    [anchorCursor, contacts.length, isOffline],
  );

  // Translate local `cache:<offset>` anchor cursors back to server cursors on reconnect.
  const [prevOfflineForCursor, setPrevOfflineForCursor] = useState(isOffline);
  if (prevOfflineForCursor !== isOffline) {
    setPrevOfflineForCursor(isOffline);
    if (!isOffline && isCacheContactsCursor(anchorCursor)) {
      const offset = Number.parseInt(
        anchorCursor!.slice(CACHE_CONTACTS_CURSOR_PREFIX.length),
        10,
      );
      const matched = Number.isFinite(offset)
        ? indexQuery.data?.sections.find(
            (s) => s.offset === offset && !isCacheContactsCursor(s.start_cursor),
          )
        : undefined;
      setAnchorCursor(matched?.start_cursor ?? null);
    } else if (isOffline && anchorCursor && !isCacheContactsCursor(anchorCursor)) {
      const matched = indexQuery.data?.sections.find((s) => s.start_cursor === anchorCursor);
      if (matched) {
        setAnchorCursor(`${CACHE_CONTACTS_CURSOR_PREFIX}${matched.offset}`);
      }
    }
  }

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

  const handleSelectAllContacts = useCallback(() => {
    setSelectionMode(true);
    setSelectedIds(new Set(contacts.map((c) => c.id)));
  }, [contacts]);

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
      const deletedBook = booksById.get(bookId);
      setMutationBusy(true);
      setDrawerError(null);
      try {
        await deleteAddressBook(apiClient, bookId, cacheStore);
        if (selectedContact?.address_book_id === bookId) {
          setDetailOpen(false);
          setSelectedContactId(null);
        }
        setSelectionMode(false);
        setSelectedIds(new Set());
        await invalidateContactsQueries(queryClient);
        if (hasAddressBookTrash) {
          showTrashToast({
            id: `contacts-book-delete-${bookId}`,
            title: deletedBook?.name,
            singularLabel: 'address book',
            onUndo: async () => {
              const live = getLiveConnection();
              if (!live.apiClient || live.isOffline) {
                showToast({
                  message: `${OFFLINE_CONTACTS_EDIT_MESSAGE}. Try again when you’re back online.`,
                  tone: 'error',
                });
                return;
              }
              try {
                const restored = await restoreAddressBookTrashItem(live.apiClient, bookId);
                await invalidateContactsQueries(queryClient);
                showToast({ message: `Restored "${restored.address_book.name}"` });
              } catch (err) {
                showToast({
                  message: getErrorMessage(err),
                  tone: 'error',
                });
              }
            },
          });
        } else {
          showToast({
            message: deletedBook?.name
              ? `Deleted "${deletedBook.name}" permanently`
              : 'Address book deleted permanently',
          });
        }
      } catch (err) {
        setDrawerError(getErrorMessage(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [
      apiClient,
      booksById,
      cacheStore,
      getLiveConnection,
      hasAddressBookTrash,
      queryClient,
      selectedContact,
    ],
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

  const singleSelectedContact =
    selectionMode && selectedContactObjects.length === 1 ? selectedContactObjects[0]! : null;
  const singleBulkMailAccountsQuery = useMailAccountsQuery(
    apiClient,
    !isOffline && singleSelectedContact !== null,
  );
  const singleBulkMailVipsQuery = useMailVIPsQuery(
    apiClient,
    !isOffline && singleSelectedContact !== null,
  );
  const singleBulkShowMailVip =
    (singleBulkMailAccountsQuery.data?.length ?? 0) > 0 &&
    singleBulkMailVipsQuery.data !== undefined;
  const singleBulkMailVipItems = singleBulkMailVipsQuery.data?.items;
  const singleBulkActiveVip = useMemo(
    () =>
      singleSelectedContact
        ? findContactMailVIP(singleBulkMailVipItems, singleSelectedContact.id)
        : undefined,
    [singleBulkMailVipItems, singleSelectedContact],
  );

  const handleCallSingleContact = useCallback(
    (contact: ContactSummary) => {
      const uri = contact.phone ? buildPhoneTelUrl(contact.phone) : null;
      if (!uri) {
        return;
      }
      const launcher = openUrl ?? ((url: string) => Linking.openURL(url));
      void launcher(uri).catch(() => undefined);
    },
    [openUrl],
  );

  const handleMessageSingleContact = useCallback(
    (contact: ContactSummary) => {
      const uri = contact.phone ? buildPhoneSmsUrl(contact.phone) : null;
      if (!uri) {
        return;
      }
      const launcher = openUrl ?? ((url: string) => Linking.openURL(url));
      void launcher(uri).catch(() => undefined);
    },
    [openUrl],
  );

  const handleEmailSingleContact = useCallback(
    (contact: ContactSummary) => {
      const email = contact.email?.trim() ?? '';
      if (!isValidEmailAddress(email)) {
        return;
      }
      const name = formatContactDisplayName(contact, 'first');
      openComposer({
        mode: 'new',
        to: [name && name !== email ? { email, name } : { email }],
        source: 'contacts',
      });
    },
    [],
  );

  const handleEditSingleContact = useCallback(
    async (contact: ContactSummary) => {
      if (!apiClient || isOffline) {
        showToast({ message: OFFLINE_CONTACTS_EDIT_MESSAGE, tone: 'error' });
        return;
      }
      setMutationBusy(true);
      try {
        const cached = queryClient.getQueryData<ContactDetailResult>(
          contactsQueryKeys.detail(contact.id),
        );
        const detail =
          cached ?? (await fetchContactDetail(apiClient, contact.id, cacheStore));
        setSelectionMode(false);
        setSelectedIds(new Set());
        setEditorState({ mode: 'edit', contact: detail.card, etag: detail.etag });
      } catch (err) {
        const message = getErrorMessage(err);
        setDrawerError(message);
        showToast({ message, tone: 'error' });
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, cacheStore, isOffline, queryClient],
  );

  const handleAddToTasksSingleContact = useCallback((contact: ContactSummary) => {
    setSelectionMode(false);
    setSelectedIds(new Set());
    setBulkAddToTasksTarget({
      id: contact.id,
      title: formatContactDisplayName(contact, 'first'),
    });
  }, []);

  const handleAddToCalendarSingleContact = useCallback((contact: ContactSummary) => {
    setSelectionMode(false);
    setSelectedIds(new Set());
    setCalendarHandoffSeed({
      displayName: formatContactDisplayName(contact, 'first'),
      email: contact.email ?? null,
    });
  }, []);

  const handleToggleMailVipSingleContact = useCallback(
    async (contact: ContactSummary) => {
      if (!apiClient || isOffline) {
        showToast({ message: OFFLINE_CONTACTS_EDIT_MESSAGE, tone: 'error' });
        return;
      }
      setMutationBusy(true);
      try {
        const existingVip = findContactMailVIP(singleBulkMailVipItems, contact.id);
        if (existingVip) {
          await removeContactMailVIP(apiClient, existingVip.id);
          queryClient.setQueryData<MailVIPListResponse>(
            contactsQueryKeys.mailVips(),
            (prev) => {
              if (!prev) return prev;
              const items = prev.items.filter((v) => v.id !== existingVip.id);
              return { items, resolved_emails: items.flatMap((v) => v.emails) };
            },
          );
          showToast({ message: 'Removed from Mail VIP' });
        } else {
          const created = await addContactMailVIP(apiClient, contact.id);
          if (created) {
            queryClient.setQueryData<MailVIPListResponse>(
              contactsQueryKeys.mailVips(),
              (prev) => {
                if (!prev) return { items: [created], resolved_emails: created.emails };
                if (prev.items.some((v) => v.id === created.id)) return prev;
                const items = [created, ...prev.items];
                return { items, resolved_emails: items.flatMap((v) => v.emails) };
              },
            );
          }
          showToast({ message: 'Marked as Mail VIP' });
        }
        await queryClient.invalidateQueries({ queryKey: contactsQueryKeys.mailVips() });
      } catch (err) {
        const message = getErrorMessage(err);
        setDrawerError(message);
        showToast({ message, tone: 'error' });
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, isOffline, queryClient, singleBulkMailVipItems],
  );

  const handleEmailSelectedContacts = useCallback((selected: readonly ContactSummary[]) => {
    const recipients: ComposerRecipient[] = [];
    const seen = new Set<string>();
    for (const contact of selected) {
      const email = contact.email?.trim() ?? '';
      if (!isValidEmailAddress(email)) {
        continue;
      }
      const key = email.toLowerCase();
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const name = formatContactDisplayName(contact, 'first');
      recipients.push(name && name !== email ? { email, name } : { email });
    }
    if (recipients.length === 0) {
      showToast({ message: 'Selected contacts have no email addresses', tone: 'error' });
      return;
    }
    openComposer({
      mode: 'new',
      to: recipients,
      source: 'contacts',
    });
  }, []);

  const handleExportSelectedVCard = useCallback(
    async (selected: readonly ContactSummary[]) => {
      if (selected.length === 0) {
        return;
      }
      setMutationBusy(true);
      setDrawerError(null);
      let tempFilename: string | null = null;
      let tempFile: Awaited<ReturnType<typeof writeScopedCacheFile>>['file'] = null;
      try {
        if (selected.length === 1 && exportVCard) {
          const only = selected[0]!;
          await exportVCard(only.id, formatContactDisplayName(only, 'first'));
          return;
        }
        if (exportBatchVCard) {
          await exportBatchVCard(selected);
          return;
        }
        if (!apiClient || isOffline) {
          showToast({ message: OFFLINE_CONTACTS_EDIT_MESSAGE, tone: 'error' });
          return;
        }
        const vcardText = await exportContactsVCard(
          apiClient,
          selected.map((c) => c.id),
        );
        tempFilename = sanitizeVCardBundleFilename(selected);
        const written = await writeScopedCacheFile({
          automaticCache: automaticFileCache,
          automaticCacheDir,
          subDir: 'exports',
          filename: tempFilename,
          bytes: new TextEncoder().encode(vcardText),
          mimeType: 'text/vcard',
        });
        tempFile = written.file;
        const available = await Sharing.isAvailableAsync();
        if (available) {
          await Sharing.shareAsync(written.uri, {
            mimeType: 'text/vcard',
            UTI: 'public.vcard',
            dialogTitle:
              selected.length === 1
                ? `Export ${formatContactDisplayName(selected[0]!, 'first')}`
                : `Export ${selected.length} contacts`,
          });
        } else {
          showToast({ message: 'Sharing is unavailable on this device.', tone: 'error' });
        }
      } catch (err) {
        const message = getErrorMessage(err);
        setDrawerError(message);
        showToast({ message, tone: 'error' });
      } finally {
        if (tempFilename) {
          await removeScopedCacheFile({
            automaticCache: automaticFileCache,
            subDir: 'exports',
            filename: tempFilename,
            file: tempFile,
          }).catch(() => undefined);
        }
        setMutationBusy(false);
      }
    },
    [
      apiClient,
      automaticCacheDir,
      automaticFileCache,
      exportBatchVCard,
      exportVCard,
      isOffline,
    ],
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
        const message = getErrorMessage(err);
        setDrawerError(message);
        showToast({ message, tone: 'error' });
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
        const message = getErrorMessage(err);
        setDrawerError(message);
        showToast({ message, tone: 'error' });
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
        const message = getErrorMessage(err);
        setDrawerError(message);
        showToast({ message, tone: 'error' });
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, isOffline, queryClient, selectedContactObjects],
  );

  const commitBulkDeleteTargets = useCallback(
    async (targets: readonly ContactDeleteTarget[]) => {
      if (targets.length === 0) {
        return;
      }
      setBulkSyncedDeleteTargets(null);
      setDrawerError(null);
      await executeContactsDelete(targets, {
        getLiveConnection,
        queryClient,
        cacheStore,
        queueEngine,
        toastIdPrefix: 'contacts-bulk-delete',
        onBusyChange: setMutationBusy,
        onCommitted: (deletedIds) => {
          setSelectionMode(false);
          setSelectedIds(new Set());
          if (selectedContactId && deletedIds.includes(selectedContactId)) {
            setDetailOpen(false);
            setSelectedContactId(null);
          }
        },
        onOfflineUndoCancelled: (restoredIds) => {
          for (const id of restoredIds) {
            undoneOfflineDeleteIdsRef.current.add(id);
          }
          releaseSettlingIds(restoredIds);
        },
        onServerRestored: (restoredIds) => {
          releaseSettlingIds(restoredIds);
        },
        onError: (err) => {
          const message = getErrorMessage(err);
          setDrawerError(message);
          showToast({ message, tone: 'error' });
        },
      });
    },
    [
      cacheStore,
      getLiveConnection,
      queryClient,
      queueEngine,
      releaseSettlingIds,
      selectedContactId,
    ],
  );

  const handleBulkDelete = useCallback(async () => {
    if (selectedContactObjects.length === 0) {
      return;
    }
    const targets: ContactDeleteTarget[] = selectedContactObjects.map((c) => ({
      id: c.id,
      addressBookId: c.address_book_id,
      displayName: formatContactDisplayName(c, 'first'),
      etag: c.etag,
    }));
    const hasSynced = selectedContactObjects.some((c) => {
      const book = booksById.get(c.address_book_id);
      return book ? isSyncedAddressBook(book) : false;
    });
    if (hasSynced) {
      setBulkSyncedDeleteTargets(targets);
      return;
    }
    await commitBulkDeleteTargets(targets);
  }, [booksById, commitBulkDeleteTargets, selectedContactObjects]);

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
      setDeletePrompt(null);
      setDrawerError(null);
      const target: ContactDeleteTarget = {
        id: detail.id,
        addressBookId: detail.address_book_id,
        displayName: formatContactDisplayName(detail, 'first'),
        etag,
        followingTasksAction,
      };
      await executeContactsDelete([target], {
        getLiveConnection,
        queryClient,
        cacheStore,
        queueEngine,
        toastIdPrefix: 'contacts-delete',
        onBusyChange: setMutationBusy,
        onCommitted: (deletedIds) => {
          setDetailOpen(false);
          if (selectedContactId && deletedIds.includes(selectedContactId)) {
            setSelectedContactId(null);
          }
        },
        onOfflineUndoCancelled: (restoredIds) => {
          for (const id of restoredIds) {
            undoneOfflineDeleteIdsRef.current.add(id);
          }
          releaseSettlingIds(restoredIds);
        },
        onServerRestored: (restoredIds) => {
          releaseSettlingIds(restoredIds);
          if (restoredIds[0]) {
            setSelectedContactId(restoredIds[0]);
          }
        },
        onError: (err) => {
          const message = getErrorMessage(err);
          setDrawerError(message);
          showToast({ message, tone: 'error' });
        },
      });
    },
    [
      cacheStore,
      getLiveConnection,
      queryClient,
      queueEngine,
      releaseSettlingIds,
      selectedContactId,
    ],
  );

  const handleRequestDeleteContact = useCallback(
    (detail: ContactDetail, etag: string, book: AddressBook | undefined) => {
      if (isOffline && !queueEngine) {
        showToast({ message: OFFLINE_CONTACTS_EDIT_MESSAGE, tone: 'error' });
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
    [executeSingleDelete, isOffline, queueEngine],
  );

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

  const handleRestoreTrashBook = useCallback(
    async (trashBookId: string) => {
      if (!apiClient || isOffline || !hasAddressBookTrash) {
        return;
      }
      setMutationBusy(true);
      setTrashError(null);
      try {
        const restored = await restoreAddressBookTrashItem(apiClient, trashBookId);
        await invalidateContactsQueries(queryClient);
        showToast({ message: `Restored "${restored.address_book.name}"` });
      } catch (err) {
        setTrashError(getErrorMessage(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, hasAddressBookTrash, isOffline, queryClient],
  );

  const handleDeleteTrashBook = useCallback(
    async (trashBookId: string) => {
      if (!apiClient || isOffline || !hasAddressBookTrash) {
        return;
      }
      setMutationBusy(true);
      setTrashError(null);
      try {
        await deleteAddressBookTrashItem(apiClient, trashBookId);
        await invalidateContactsQueries(queryClient);
        showToast({ message: 'Address book permanently deleted' });
      } catch (err) {
        setTrashError(getErrorMessage(err));
      } finally {
        setMutationBusy(false);
      }
    },
    [apiClient, hasAddressBookTrash, isOffline, queryClient],
  );

  const handleLoadTrashBookDetail = useCallback(
    async (trashBookId: string) => {
      if (!apiClient) {
        throw new Error('Not connected to Outpost.');
      }
      return fetchAddressBookTrashDetail(apiClient, trashBookId);
    },
    [apiClient],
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

  const handleRetryTrashLoad = useCallback(async () => {
    const tasks: Promise<unknown>[] = [trashQuery.refetch()];
    if (hasAddressBookTrash) {
      tasks.push(trashBooksQuery.refetch());
    }
    await Promise.all(tasks);
  }, [hasAddressBookTrash, trashBooksQuery, trashQuery]);

  const trashPane = renderTrashView ? (
    renderTrashView({
      items: trashItems,
      books: trashBooks,
      retentionDays: trashRetentionDays,
      isLoading: trashQuery.isLoading || (hasAddressBookTrash && trashBooksQuery.isLoading),
    })
  ) : (
    <ContactsTrashView
      items={trashItems}
      books={trashBooks}
      supportsAddressBookTrash={hasAddressBookTrash}
      retentionDays={trashRetentionDays}
      isLoading={trashQuery.isLoading || (hasAddressBookTrash && trashBooksQuery.isLoading)}
      isOffline={isOffline}
      busy={mutationBusy}
      errorMessage={trashError}
      loadErrorMessage={trashLoadError}
      refreshControl={refreshControl}
      onRetry={handleRetryTrashLoad}
      onRestore={handleRestoreTrashItem}
      onDeletePermanent={handleDeleteTrashItem}
      onRestoreBook={hasAddressBookTrash ? handleRestoreTrashBook : undefined}
      onDeletePermanentBook={hasAddressBookTrash ? handleDeleteTrashBook : undefined}
      onLoadBookDetail={hasAddressBookTrash && apiClient ? handleLoadTrashBookDetail : undefined}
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
        onSelectAllContacts={handleSelectAllContacts}
        onClearSelection={handleClearSelection}
        activeLetter={activeLetter}
        isJumped={anchorCursor !== null}
        onJumpToLetter={handleJumpToLetter}
        onJumpToTop={handleJumpToTop}
        onEndReached={handleEndReached}
        hasMoreContacts={Boolean(listQuery.hasNextPage)}
        isLoading={booksQuery.isLoading || listQuery.isLoading}
        isFetchingNextPage={listQuery.isFetchingNextPage}
        refreshControl={refreshControl}
        syncBanner={syncBanner}
        showInlineSyncBanner={!drawerOpen}
        onOpenSyncSettings={handleOpenSyncSettings}
        bulkBusy={mutationBusy}
        isOffline={isOffline}
        canDeleteOffline={Boolean(queueEngine)}
        showMailVip={singleBulkShowMailVip}
        singleSelectedIsVip={Boolean(singleBulkActiveVip)}
        onCallSingle={handleCallSingleContact}
        onMessageSingle={handleMessageSingleContact}
        onEmailSingle={handleEmailSingleContact}
        onEditSingle={handleEditSingleContact}
        onAddToTasksSingle={handleAddToTasksSingleContact}
        onAddToCalendarSingle={handleAddToCalendarSingleContact}
        onToggleMailVipSingle={handleToggleMailVipSingleContact}
        onEmailSelected={handleEmailSelectedContacts}
        onExportVCard={handleExportSelectedVCard}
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
        canDeleteOffline={Boolean(queueEngine)}
        onEdit={(detail, etag) => setEditorState({ mode: 'edit', contact: detail, etag })}
        onAddToCalendar={(detail, primaryEmail) =>
          setCalendarHandoffSeed({
            displayName: formatContactDisplayName(detail, 'first'),
            email: primaryEmail,
          })
        }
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
      trashCount={totalTrashCount}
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
          <View style={styles.standaloneTitleSlot}>
            <AppDrawerTitleTrigger
              testID="contacts-drawer-toggle"
              title={scopeTitle}
              open={drawerOpen}
              onPress={handleToggleDrawer}
              accessibilityLabel={`Contacts: ${scopeTitle}`}
            />
          </View>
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

      {/* Contact Create / Edit multi-detent SwipeDismissSheet */}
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

      {/* Contacts -> Calendar quick handoff opening Calendar's unified multi-detent sheet */}
      <ContactCalendarHandoffSheet
        contact={calendarHandoffSeed}
        apiClient={apiClient}
        cacheStore={cacheStore}
        instanceUrl={instanceUrl}
        isOffline={isOffline}
        onClose={() => setCalendarHandoffSeed(null)}
      />

      {/* Single-selection tray Add to Tasks handoff */}
      {bulkAddToTasksTarget ? (
        <AddToTasksSheet
          visible
          target={{
            kind: 'contact',
            id: bulkAddToTasksTarget.id,
            title: bulkAddToTasksTarget.title,
          }}
          apiClient={apiClient}
          cacheStore={cacheStore}
          isOffline={isOffline}
          onClose={() => setBulkAddToTasksTarget(null)}
        />
      ) : null}

      {/* 3-way birthday-task delete confirmation via shared ActionSheet */}
      <ActionSheet
        visible={deletePrompt?.kind === 'following_tasks'}
        title={
          deletePrompt
            ? `Move ${formatContactDisplayName(deletePrompt.contact, 'first')} to Trash?`
            : undefined
        }
        subtitle={
          deletePrompt?.kind === 'following_tasks'
            ? [
                deletePrompt.followingTaskCount === 1
                  ? '1 task follows this contact’s birthday. Deleted tasks move to Trash.'
                  : `${deletePrompt.followingTaskCount} tasks follow this contact’s birthday. Deleted tasks move to Trash.`,
                deletePrompt.isSynced
                  ? 'This contact is in a synced Address Book and will also be deleted from the connected provider on the next sync.'
                  : null,
              ]
                .filter(Boolean)
                .join(' ')
            : undefined
        }
        showCancel
        onDismiss={() => setDeletePrompt(null)}
        testID="contact-delete-following"
        sheetTestID="contact-delete-following-dialog"
        actions={
          deletePrompt?.kind === 'following_tasks'
            ? [
                {
                  id: 'keep',
                  testID: 'contact-delete-following-keep',
                  label: 'Move only the contact to Trash',
                  disabled: mutationBusy,
                  onPress: () => {
                    void executeSingleDelete(deletePrompt.contact, deletePrompt.etag, 'keep');
                  },
                },
                {
                  id: 'delete',
                  testID: 'contact-delete-following-delete',
                  label:
                    deletePrompt.followingTaskCount === 1
                      ? 'Move contact and task to Trash'
                      : `Move contact and ${deletePrompt.followingTaskCount} tasks to Trash`,
                  icon: Trash2,
                  destructive: true,
                  disabled: mutationBusy,
                  onPress: () => {
                    void executeSingleDelete(deletePrompt.contact, deletePrompt.etag, 'delete');
                  },
                },
              ] satisfies ActionSheetAction[]
            : []
        }
      />

      {/* Synced-book upstream-delete warning via shared ConfirmSheet */}
      <ConfirmSheet
        visible={deletePrompt?.kind === 'synced_book'}
        destructive
        title={
          deletePrompt
            ? `Move ${formatContactDisplayName(deletePrompt.contact, 'first')} to Trash?`
            : 'Move contact to Trash?'
        }
        message="This contact is in a synced Address Book. Moving it to Trash here will also delete it from the connected provider on the next sync."
        confirmLabel="Move to Trash"
        cancelLabel="Cancel"
        busy={mutationBusy}
        onConfirm={() => {
          if (deletePrompt) {
            void executeSingleDelete(deletePrompt.contact, deletePrompt.etag);
          }
        }}
        onDismiss={() => setDeletePrompt(null)}
        testID="contact-delete-synced"
        sheetTestID="contact-delete-synced-dialog"
      />

      {/* Bulk synced-book upstream-delete warning via shared ConfirmSheet */}
      <ConfirmSheet
        visible={bulkSyncedDeleteTargets !== null}
        destructive
        title={
          bulkSyncedDeleteTargets && bulkSyncedDeleteTargets.length === 1
            ? `Move ${bulkSyncedDeleteTargets[0]!.displayName} to Trash?`
            : `Move ${bulkSyncedDeleteTargets?.length ?? 0} contacts to Trash?`
        }
        message="Your selection includes contacts in a synced Address Book. Moving them to Trash here will also delete them from the connected provider on the next sync."
        confirmLabel="Move to Trash"
        cancelLabel="Cancel"
        busy={mutationBusy}
        onConfirm={() => {
          if (bulkSyncedDeleteTargets) {
            void commitBulkDeleteTargets(bulkSyncedDeleteTargets);
          }
        }}
        onDismiss={() => setBulkSyncedDeleteTargets(null)}
        testID="contacts-bulk-delete-synced"
        sheetTestID="contacts-bulk-delete-synced-dialog"
      />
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
  standaloneTitleSlot: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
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
});
