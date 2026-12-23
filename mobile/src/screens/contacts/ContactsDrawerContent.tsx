import {
  AlertTriangle,
  Check,
  ExternalLink,
  Lock,
  Mail,
  MoreHorizontal,
  Palette,
  Pencil,
  Plus,
  Trash2,
  Users,
  X,
} from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { hasCapability, MOBILE_CAPABILITIES, type CapabilitySource } from '@/auth';
import { CapabilityGateNotice } from '@/core';
import { ConfirmSheet } from '@/surfaces';
import { useTheme } from '@/theme';

import {
  ADDRESS_BOOK_COLOR_PRESETS,
  isSyncedAddressBook,
  resolveLocalAddressBookDeleteCopy,
  type AddressBook,
  type ContactsScope,
  type ContactsSyncBannerInfo,
  type GroupSummary,
} from './contacts-queries';

type BookFormState =
  | { readonly mode: 'create'; readonly name: string; readonly color: string }
  | { readonly mode: 'edit-local'; readonly book: AddressBook; readonly name: string; readonly color: string }
  | { readonly mode: 'edit-synced-color'; readonly book: AddressBook; readonly color: string }
  | null;

type GroupFormState =
  | { readonly mode: 'create'; readonly bookId: string; readonly name: string }
  | { readonly mode: 'rename'; readonly group: GroupSummary; readonly name: string }
  | { readonly mode: 'confirm-delete'; readonly group: GroupSummary }
  | null;

export interface ContactsDrawerContentProps {
  readonly books: readonly AddressBook[];
  readonly groupsByBook: Readonly<Record<string, readonly GroupSummary[]>>;
  readonly scope: ContactsScope | null;
  readonly capabilities?: CapabilitySource;
  readonly trashCount?: number;
  readonly trashRetentionDays?: number;
  readonly syncBanner: ContactsSyncBannerInfo | null;
  readonly busy?: boolean;
  readonly isOffline?: boolean;
  readonly errorMessage?: string | null;
  readonly onSelectScope: (scope: ContactsScope) => void;
  readonly onCreateBook: (input: { readonly name: string; readonly color?: string }) => void | Promise<void>;
  readonly onUpdateBook: (
    bookId: string,
    input: { readonly name?: string; readonly color?: string },
  ) => void | Promise<void>;
  readonly onDeleteBook: (bookId: string) => void | Promise<void>;
  readonly onCreateGroup: (bookId: string, name: string) => void | Promise<void>;
  readonly onRenameGroup: (group: GroupSummary, name: string) => void | Promise<void>;
  readonly onDeleteGroup: (group: GroupSummary) => void | Promise<void>;
  readonly onEmailGroup: (group: GroupSummary) => void | Promise<void>;
  readonly onOpenSyncSettings: () => void;
  readonly testID?: string;
}

/**
 * Contacts App Drawer sidebar content (#1094):
 * - Non-blocking Sync Conflict / connection-error banner linking to web Settings -> Calendar & Contacts
 * - "All Contacts" unified entry (or capability notice when server lacks `unified_contacts`)
 * - Address Books with color swatches:
 *   - Local books: Create, Rename & color, Delete
 *   - Synced books: Color-only editing gated on `address_book_colors` (Rename & Delete hidden)
 * - Contact Groups: Create, Rename, Delete (on writable books), and "Email group" (`Bcc:` via composer bus)
 * - Workspace-wide Trash entry (30-day retention)
 */
export function ContactsDrawerContent({
  books,
  groupsByBook,
  scope,
  capabilities,
  trashCount = 0,
  trashRetentionDays = 30,
  syncBanner,
  busy = false,
  isOffline = false,
  errorMessage = null,
  onSelectScope,
  onCreateBook,
  onUpdateBook,
  onDeleteBook,
  onCreateGroup,
  onRenameGroup,
  onDeleteGroup,
  onEmailGroup,
  onOpenSyncSettings,
  testID = 'contacts-drawer-content',
}: ContactsDrawerContentProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const hasUnifiedContacts = hasCapability(capabilities, MOBILE_CAPABILITIES.UNIFIED_CONTACTS);
  const hasAddressBookColors = hasCapability(capabilities, MOBILE_CAPABILITIES.ADDRESS_BOOK_COLORS);

  const [expandedBookActionsId, setExpandedBookActionsId] = useState<string | null>(null);
  const [expandedGroupActionsId, setExpandedGroupActionsId] = useState<string | null>(null);
  const [bookForm, setBookForm] = useState<BookFormState>(null);
  const [pendingDeleteBook, setPendingDeleteBook] = useState<AddressBook | null>(null);
  const [groupForm, setGroupForm] = useState<GroupFormState>(null);

  const booksById = useMemo(() => {
    const map = new Map<string, AddressBook>();
    for (const book of books) {
      map.set(book.id, book);
    }
    return map;
  }, [books]);

  const writableBooks = useMemo(() => books.filter((b) => b.writable), [books]);

  const totalContactCount = useMemo(
    () => books.reduce((sum, book) => sum + (book.contact_count ?? 0), 0),
    [books],
  );

  const allGroups = useMemo(() => {
    const list: GroupSummary[] = [];
    for (const book of books) {
      const bookGroups = groupsByBook[book.id] ?? [];
      for (const group of bookGroups) {
        list.push(group);
      }
    }
    return list;
  }, [books, groupsByBook]);

  const handleSaveBookForm = async () => {
    if (!bookForm || busy || isOffline) {
      return;
    }
    if (bookForm.mode === 'create') {
      const trimmed = bookForm.name.trim();
      if (!trimmed) {
        return;
      }
      await onCreateBook({
        name: trimmed,
        ...(hasAddressBookColors ? { color: bookForm.color } : {}),
      });
      setBookForm(null);
      return;
    }
    if (bookForm.mode === 'edit-local') {
      const trimmed = bookForm.name.trim();
      if (!trimmed) {
        return;
      }
      await onUpdateBook(bookForm.book.id, {
        name: trimmed,
        ...(hasAddressBookColors ? { color: bookForm.color } : {}),
      });
      setBookForm(null);
      setExpandedBookActionsId(null);
      return;
    }
    if (bookForm.mode === 'edit-synced-color') {
      await onUpdateBook(bookForm.book.id, { color: bookForm.color });
      setBookForm(null);
      setExpandedBookActionsId(null);
    }
  };

  const handleConfirmDeleteBook = async () => {
    if (!pendingDeleteBook || busy || isOffline) {
      return;
    }
    const targetId = pendingDeleteBook.id;
    setPendingDeleteBook(null);
    setExpandedBookActionsId(null);
    await onDeleteBook(targetId);
  };

  const pendingDeleteBookCopy = pendingDeleteBook
    ? resolveLocalAddressBookDeleteCopy(pendingDeleteBook.name, capabilities, trashRetentionDays)
    : null;

  const handleSaveGroupForm = async () => {
    if (!groupForm || busy || isOffline) {
      return;
    }
    if (groupForm.mode === 'create') {
      const trimmed = groupForm.name.trim();
      if (!trimmed) {
        return;
      }
      await onCreateGroup(groupForm.bookId, trimmed);
      setGroupForm(null);
      return;
    }
    if (groupForm.mode === 'rename') {
      const trimmed = groupForm.name.trim();
      if (!trimmed) {
        return;
      }
      await onRenameGroup(groupForm.group, trimmed);
      setGroupForm(null);
      setExpandedGroupActionsId(null);
      return;
    }
    if (groupForm.mode === 'confirm-delete') {
      await onDeleteGroup(groupForm.group);
      setGroupForm(null);
      setExpandedGroupActionsId(null);
    }
  };

  const defaultWritableBookId = useMemo(() => {
    if (scope && (scope.kind === 'book' || scope.kind === 'group')) {
      const activeBook = booksById.get(scope.bookId);
      if (activeBook?.writable) {
        return activeBook.id;
      }
    }
    return writableBooks[0]?.id ?? '';
  }, [booksById, scope, writableBooks]);

  return (
    <ScrollView
      testID={testID}
      style={styles.scroll}
      contentContainerStyle={[styles.content, { padding: spacing.md, gap: spacing.md }]}
      showsVerticalScrollIndicator={false}
    >
      {syncBanner ? (
        <View
          testID="contacts-drawer-sync-banner"
          style={[
            styles.syncBanner,
            {
              backgroundColor: colors.waitingSurface,
              borderColor: colors.statusWarn,
              borderRadius: radii.sm,
              padding: spacing.sm,
            },
          ]}
        >
          <View style={styles.syncBannerHeader}>
            <AlertTriangle size={15} color={colors.statusWarn} strokeWidth={2} />
            <Text
              style={[typography.bodyMedium, styles.syncBannerTitle, { color: colors.textPrimary }]}
            >
              {syncBanner.headline}
            </Text>
          </View>
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            {syncBanner.detail}
          </Text>
          <Pressable
            testID="contacts-drawer-sync-banner-action"
            onPress={onOpenSyncSettings}
            accessibilityRole="link"
            accessibilityLabel="Open Calendar & Contacts settings in browser"
            style={({ pressed }) => [
              styles.syncBannerAction,
              {
                borderRadius: radii.xs,
                borderColor: colors.borderStrong,
                backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
              },
            ]}
          >
            <Text style={[typography.caption, { color: colors.accentText }]}>
              Settings → Calendar &amp; Contacts
            </Text>
            <ExternalLink size={12} color={colors.accentText} strokeWidth={2} />
          </Pressable>
        </View>
      ) : null}

      {errorMessage ? (
        <View
          testID="contacts-drawer-error"
          style={[
            styles.errorBanner,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.statusErr,
              borderRadius: radii.sm,
            },
          ]}
        >
          <Text style={[typography.caption, { color: colors.statusErr }]}>{errorMessage}</Text>
        </View>
      ) : null}

      {/* Unified All Contacts entry */}
      {hasUnifiedContacts ? (
        <Pressable
          testID="drawer-all-contacts"
          onPress={() => onSelectScope({ kind: 'all' })}
          accessibilityRole="button"
          accessibilityLabel={`All Contacts, ${totalContactCount} contacts`}
          accessibilityState={{ selected: scope?.kind === 'all' }}
          style={({ pressed }) => [
            styles.navRow,
            {
              borderRadius: radii.sm,
              backgroundColor:
                scope?.kind === 'all'
                  ? colors.selectionBg
                  : pressed
                    ? colors.bgHover
                    : 'transparent',
            },
          ]}
        >
          <Users
            size={16}
            color={scope?.kind === 'all' ? colors.accentText : colors.textSecondary}
            strokeWidth={1.85}
          />
          <Text
            numberOfLines={1}
            style={[
              typography.bodyMedium,
              styles.rowLabel,
              { color: scope?.kind === 'all' ? colors.accentText : colors.textPrimary },
            ]}
          >
            All Contacts
          </Text>
          <Text style={[typography.caption, { color: colors.textMuted }]}>
            {totalContactCount}
          </Text>
        </Pressable>
      ) : books.length >= 2 ? (
        <CapabilityGateNotice
          testID="drawer-all-contacts-gate"
          capability={MOBILE_CAPABILITIES.UNIFIED_CONTACTS}
          capabilities={capabilities}
          featureLabel="All Contacts"
          variant="inline"
        />
      ) : null}

      {/* Address Books section */}
      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <Text style={[typography.caption, styles.sectionTitle, { color: colors.textMuted }]}>
            ADDRESS BOOKS
          </Text>
          <Pressable
            testID="drawer-create-book-button"
            onPress={() =>
              setBookForm({
                mode: 'create',
                name: '',
                color: ADDRESS_BOOK_COLOR_PRESETS[books.length % ADDRESS_BOOK_COLOR_PRESETS.length]!,
              })
            }
            accessibilityRole="button"
            accessibilityLabel="New Address Book"
            style={({ pressed }) => [
              styles.sectionAction,
              {
                borderRadius: radii.xs,
                backgroundColor: pressed ? colors.bgHover : 'transparent',
              },
            ]}
          >
            <Plus size={14} color={colors.accentText} strokeWidth={2} />
            <Text style={[typography.caption, { color: colors.accentText }]}>New</Text>
          </Pressable>
        </View>

        {bookForm ? (
          <View
            testID="drawer-book-form"
            style={[
              styles.inlineForm,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderStrong,
                borderRadius: radii.sm,
                padding: spacing.sm,
              },
            ]}
          >
            <View style={styles.formHeader}>
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                {bookForm.mode === 'create'
                  ? 'New Address Book'
                  : bookForm.mode === 'edit-local'
                    ? 'Edit Address Book'
                    : `Color for ${bookForm.book.name}`}
              </Text>
              <Pressable
                testID="drawer-book-form-cancel"
                onPress={() => setBookForm(null)}
                accessibilityRole="button"
                accessibilityLabel="Cancel"
                hitSlop={8}
              >
                <X size={15} color={colors.textMuted} />
              </Pressable>
            </View>

            {bookForm.mode === 'create' || bookForm.mode === 'edit-local' ? (
              <TextInput
                testID="drawer-book-name-input"
                value={bookForm.name}
                onChangeText={(text) =>
                  setBookForm((prev) =>
                    prev && (prev.mode === 'create' || prev.mode === 'edit-local')
                      ? { ...prev, name: text }
                      : prev,
                  )
                }
                placeholder="Address Book name"
                placeholderTextColor={colors.textMuted}
                style={[
                  styles.textInput,
                  typography.secondary,
                  {
                    color: colors.textPrimary,
                    backgroundColor: colors.bgCanvas,
                    borderColor: colors.borderHairline,
                    borderRadius: radii.xs,
                  },
                ]}
              />
            ) : null}

            {hasAddressBookColors ? (
              <View style={styles.swatchRow}>
                {ADDRESS_BOOK_COLOR_PRESETS.map((hex) => {
                  const selected = bookForm.color.toLowerCase() === hex.toLowerCase();
                  return (
                    <Pressable
                      key={hex}
                      testID={`drawer-color-swatch-${hex}`}
                      onPress={() =>
                        setBookForm((prev) => (prev ? { ...prev, color: hex } : prev))
                      }
                      accessibilityRole="button"
                      accessibilityLabel={`Select color ${hex}`}
                      accessibilityState={{ selected }}
                      style={[
                        styles.swatch,
                        {
                          backgroundColor: hex,
                          borderColor: selected ? colors.textPrimary : 'transparent',
                        },
                      ]}
                    >
                      {selected ? <Check size={12} color="#ffffff" strokeWidth={2.5} /> : null}
                    </Pressable>
                  );
                })}
              </View>
            ) : (
              <CapabilityGateNotice
                testID="drawer-book-form-color-gate"
                capability={MOBILE_CAPABILITIES.ADDRESS_BOOK_COLORS}
                capabilities={capabilities}
                featureLabel="Address Book colors"
                variant="inline"
              />
            )}

            <View style={styles.formButtons}>
              <Pressable
                testID="drawer-book-save-button"
                disabled={busy}
                onPress={() => void handleSaveBookForm()}
                accessibilityRole="button"
                accessibilityLabel="Save Address Book"
                style={({ pressed }) => [
                  styles.primaryButton,
                  {
                    borderRadius: radii.xs,
                    backgroundColor: pressed ? colors.accentHover : colors.accent,
                  },
                ]}
              >
                <Text style={[typography.caption, { color: colors.accentFg }]}>Save</Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {books.map((book) => {
          const isSelected = scope?.kind === 'book' && scope.bookId === book.id;
          const isSynced = isSyncedAddressBook(book);
          const isActionsOpen = expandedBookActionsId === book.id;
          const bookDeleteCopy = isSynced
            ? null
            : resolveLocalAddressBookDeleteCopy(book.name, capabilities, trashRetentionDays);

          return (
            <View key={book.id} style={styles.itemGroup}>
              <View style={styles.rowWithAction}>
                <Pressable
                  testID={`drawer-book-${book.id}`}
                  onPress={() => onSelectScope({ kind: 'book', bookId: book.id })}
                  accessibilityRole="button"
                  accessibilityLabel={`${book.name}, ${book.contact_count} contacts${book.writable ? '' : ', read-only'}`}
                  accessibilityState={{ selected: isSelected }}
                  style={({ pressed }) => [
                    styles.navRow,
                    styles.navRowFlex,
                    {
                      borderRadius: radii.sm,
                      backgroundColor: isSelected
                        ? colors.selectionBg
                        : pressed
                          ? colors.bgHover
                          : 'transparent',
                    },
                  ]}
                >
                  <View
                    testID={`drawer-book-swatch-${book.id}`}
                    style={[styles.bookSwatch, { backgroundColor: book.color }]}
                  />
                  <Text
                    numberOfLines={1}
                    style={[
                      typography.secondary,
                      styles.rowLabel,
                      { color: isSelected ? colors.accentText : colors.textPrimary },
                    ]}
                  >
                    {book.name}
                  </Text>
                  {!book.writable ? (
                    <Lock
                      testID={`drawer-book-lock-${book.id}`}
                      size={12}
                      color={colors.textMuted}
                      strokeWidth={1.9}
                    />
                  ) : null}
                  <Text style={[typography.caption, { color: colors.textMuted }]}>
                    {book.contact_count}
                  </Text>
                </Pressable>

                <Pressable
                  testID={`drawer-book-actions-${book.id}`}
                  onPress={() =>
                    setExpandedBookActionsId((prev) => (prev === book.id ? null : book.id))
                  }
                  accessibilityRole="button"
                  accessibilityLabel={`Actions for ${book.name}`}
                  accessibilityState={{ expanded: isActionsOpen }}
                  style={({ pressed }) => [
                    styles.moreBtn,
                    {
                      borderRadius: radii.xs,
                      backgroundColor: pressed ? colors.bgHover : 'transparent',
                    },
                  ]}
                >
                  <MoreHorizontal size={16} color={colors.textMuted} />
                </Pressable>
              </View>

              {isActionsOpen ? (
                <View
                  testID={`drawer-book-menu-${book.id}`}
                  style={[
                    styles.actionMenu,
                    {
                      backgroundColor: colors.bgSubtle,
                      borderColor: colors.borderHairline,
                      borderRadius: radii.sm,
                    },
                  ]}
                >
                  {isSynced ? (
                    hasAddressBookColors ? (
                      <Pressable
                        testID={`drawer-book-color-only-${book.id}`}
                        onPress={() =>
                          setBookForm({
                            mode: 'edit-synced-color',
                            book,
                            color: book.color || ADDRESS_BOOK_COLOR_PRESETS[0],
                          })
                        }
                        accessibilityRole="button"
                        accessibilityLabel={`Edit color for ${book.name}`}
                        style={({ pressed }) => [
                          styles.menuItem,
                          pressed && { backgroundColor: colors.bgHover },
                        ]}
                      >
                        <Palette size={14} color={colors.textSecondary} />
                        <Text style={[typography.caption, { color: colors.textPrimary }]}>
                          Edit color
                        </Text>
                      </Pressable>
                    ) : (
                      <CapabilityGateNotice
                        testID={`drawer-book-color-gate-${book.id}`}
                        capability={MOBILE_CAPABILITIES.ADDRESS_BOOK_COLORS}
                        capabilities={capabilities}
                        featureLabel="Edit color"
                        variant="inline"
                      />
                    )
                  ) : (
                    <>
                      <Pressable
                        testID={`drawer-book-edit-${book.id}`}
                        onPress={() =>
                          setBookForm({
                            mode: 'edit-local',
                            book,
                            name: book.name,
                            color: book.color || ADDRESS_BOOK_COLOR_PRESETS[0],
                          })
                        }
                        accessibilityRole="button"
                        accessibilityLabel={`Rename and color ${book.name}`}
                        style={({ pressed }) => [
                          styles.menuItem,
                          pressed && { backgroundColor: colors.bgHover },
                        ]}
                      >
                        <Pencil size={14} color={colors.textSecondary} />
                        <Text style={[typography.caption, { color: colors.textPrimary }]}>
                          {hasAddressBookColors ? 'Rename & color' : 'Rename'}
                        </Text>
                      </Pressable>
                      {bookDeleteCopy ? (
                        <Pressable
                          testID={`drawer-book-delete-${book.id}`}
                          onPress={() => {
                            setBookForm(null);
                            setPendingDeleteBook(book);
                          }}
                          accessibilityRole="button"
                          accessibilityLabel={
                            bookDeleteCopy.recoverable
                              ? `Move ${book.name} to Trash`
                              : `Delete ${book.name} permanently`
                          }
                          style={({ pressed }) => [
                            styles.menuItem,
                            pressed && { backgroundColor: colors.bgHover },
                          ]}
                        >
                          <Trash2 size={14} color={colors.statusErr} />
                          <Text style={[typography.caption, { color: colors.statusErr }]}>
                            {bookDeleteCopy.menuLabel}
                          </Text>
                        </Pressable>
                      ) : null}
                    </>
                  )}
                </View>
              ) : null}
            </View>
          );
        })}
      </View>

      {/* Contact Groups section */}
      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <Text style={[typography.caption, styles.sectionTitle, { color: colors.textMuted }]}>
            CONTACT GROUPS
          </Text>
          {writableBooks.length > 0 ? (
            <Pressable
              testID="drawer-create-group-button"
              onPress={() =>
                setGroupForm({
                  mode: 'create',
                  bookId: defaultWritableBookId,
                  name: '',
                })
              }
              accessibilityRole="button"
              accessibilityLabel="New Contact Group"
              style={({ pressed }) => [
                styles.sectionAction,
                {
                  borderRadius: radii.xs,
                  backgroundColor: pressed ? colors.bgHover : 'transparent',
                },
              ]}
            >
              <Plus size={14} color={colors.accentText} strokeWidth={2} />
              <Text style={[typography.caption, { color: colors.accentText }]}>New</Text>
            </Pressable>
          ) : null}
        </View>

        {groupForm ? (
          <View
            testID="drawer-group-form"
            style={[
              styles.inlineForm,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderStrong,
                borderRadius: radii.sm,
                padding: spacing.sm,
              },
            ]}
          >
            <View style={styles.formHeader}>
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                {groupForm.mode === 'create'
                  ? 'New Contact Group'
                  : groupForm.mode === 'rename'
                    ? 'Rename Contact Group'
                    : `Delete "${groupForm.group.name}" permanently?`}
              </Text>
              <Pressable
                testID="drawer-group-form-cancel"
                onPress={() => setGroupForm(null)}
                accessibilityRole="button"
                accessibilityLabel="Cancel"
                hitSlop={8}
              >
                <X size={15} color={colors.textMuted} />
              </Pressable>
            </View>

            {groupForm.mode === 'create' && writableBooks.length > 1 ? (
              <View style={styles.bookChoices}>
                {writableBooks.map((wb) => {
                  const chosen = groupForm.bookId === wb.id;
                  return (
                    <Pressable
                      key={wb.id}
                      testID={`drawer-group-book-choice-${wb.id}`}
                      onPress={() => setGroupForm({ ...groupForm, bookId: wb.id })}
                      accessibilityRole="button"
                      accessibilityState={{ selected: chosen }}
                      style={[
                        styles.bookChoiceChip,
                        {
                          borderRadius: radii.xs,
                          borderColor: chosen ? colors.selectionBorder : colors.borderHairline,
                          backgroundColor: chosen ? colors.selectionBg : colors.bgCanvas,
                        },
                      ]}
                    >
                      <View style={[styles.bookSwatchSmall, { backgroundColor: wb.color }]} />
                      <Text style={[typography.caption, { color: colors.textPrimary }]}>
                        {wb.name}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}

            {groupForm.mode === 'confirm-delete' ? (
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                Members stay in their Address Book; only the group is removed.
              </Text>
            ) : (
              <TextInput
                testID="drawer-group-name-input"
                value={groupForm.name}
                onChangeText={(text) => setGroupForm({ ...groupForm, name: text })}
                placeholder="Group name"
                placeholderTextColor={colors.textMuted}
                style={[
                  styles.textInput,
                  typography.secondary,
                  {
                    color: colors.textPrimary,
                    backgroundColor: colors.bgCanvas,
                    borderColor: colors.borderHairline,
                    borderRadius: radii.xs,
                  },
                ]}
              />
            )}

            <View style={styles.formButtons}>
              <Pressable
                testID="drawer-group-save-button"
                disabled={busy}
                onPress={() => void handleSaveGroupForm()}
                accessibilityRole="button"
                accessibilityLabel={
                  groupForm.mode === 'confirm-delete' ? 'Confirm delete group permanently' : 'Save group'
                }
                style={({ pressed }) => [
                  styles.primaryButton,
                  {
                    borderRadius: radii.xs,
                    backgroundColor:
                      groupForm.mode === 'confirm-delete'
                        ? colors.statusErr
                        : pressed
                          ? colors.accentHover
                          : colors.accent,
                  },
                ]}
              >
                <Text style={[typography.caption, { color: colors.accentFg }]}>
                  {groupForm.mode === 'confirm-delete' ? 'Delete permanently' : 'Save'}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {allGroups.length === 0 ? (
          <Text style={[typography.caption, styles.emptyHint, { color: colors.textMuted }]}>
            No groups yet
          </Text>
        ) : (
          allGroups.map((group) => {
            const ownerBook = booksById.get(group.address_book_id);
            const isWritable = Boolean(ownerBook?.writable);
            const isSelected = scope?.kind === 'group' && scope.groupId === group.id;
            const isActionsOpen = expandedGroupActionsId === group.id;

            return (
              <View key={group.id} style={styles.itemGroup}>
                <View style={styles.rowWithAction}>
                  <Pressable
                    testID={`drawer-group-${group.id}`}
                    onPress={() =>
                      onSelectScope({
                        kind: 'group',
                        bookId: group.address_book_id,
                        groupId: group.id,
                      })
                    }
                    accessibilityRole="button"
                    accessibilityLabel={`${group.name}, ${group.member_count ?? 0} members`}
                    accessibilityState={{ selected: isSelected }}
                    style={({ pressed }) => [
                      styles.navRow,
                      styles.navRowFlex,
                      {
                        borderRadius: radii.sm,
                        backgroundColor: isSelected
                          ? colors.selectionBg
                          : pressed
                            ? colors.bgHover
                            : 'transparent',
                      },
                    ]}
                  >
                    {ownerBook ? (
                      <View
                        style={[styles.bookSwatchSmall, { backgroundColor: ownerBook.color }]}
                      />
                    ) : null}
                    <Text
                      numberOfLines={1}
                      style={[
                        typography.secondary,
                        styles.rowLabel,
                        { color: isSelected ? colors.accentText : colors.textPrimary },
                      ]}
                    >
                      {group.name}
                    </Text>
                    <Text style={[typography.caption, { color: colors.textMuted }]}>
                      {group.member_count ?? 0}
                    </Text>
                  </Pressable>

                  <Pressable
                    testID={`drawer-group-actions-${group.id}`}
                    onPress={() =>
                      setExpandedGroupActionsId((prev) => (prev === group.id ? null : group.id))
                    }
                    accessibilityRole="button"
                    accessibilityLabel={`Actions for group ${group.name}`}
                    accessibilityState={{ expanded: isActionsOpen }}
                    style={({ pressed }) => [
                      styles.moreBtn,
                      {
                        borderRadius: radii.xs,
                        backgroundColor: pressed ? colors.bgHover : 'transparent',
                      },
                    ]}
                  >
                    <MoreHorizontal size={16} color={colors.textMuted} />
                  </Pressable>
                </View>

                {isActionsOpen ? (
                  <View
                    testID={`drawer-group-menu-${group.id}`}
                    style={[
                      styles.actionMenu,
                      {
                        backgroundColor: colors.bgSubtle,
                        borderColor: colors.borderHairline,
                        borderRadius: radii.sm,
                      },
                    ]}
                  >
                    <Pressable
                      testID={`drawer-group-email-${group.id}`}
                      onPress={() => {
                        setExpandedGroupActionsId(null);
                        void onEmailGroup(group);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={`Email group ${group.name}`}
                      style={({ pressed }) => [
                        styles.menuItem,
                        pressed && { backgroundColor: colors.bgHover },
                      ]}
                    >
                      <Mail size={14} color={colors.accentText} />
                      <Text style={[typography.caption, { color: colors.accentText }]}>
                        Email group
                      </Text>
                    </Pressable>

                    {isWritable ? (
                      <>
                        <Pressable
                          testID={`drawer-group-rename-${group.id}`}
                          onPress={() =>
                            setGroupForm({
                              mode: 'rename',
                              group,
                              name: group.name,
                            })
                          }
                          accessibilityRole="button"
                          accessibilityLabel={`Rename group ${group.name}`}
                          style={({ pressed }) => [
                            styles.menuItem,
                            pressed && { backgroundColor: colors.bgHover },
                          ]}
                        >
                          <Pencil size={14} color={colors.textSecondary} />
                          <Text style={[typography.caption, { color: colors.textPrimary }]}>
                            Rename
                          </Text>
                        </Pressable>
                        <Pressable
                          testID={`drawer-group-delete-${group.id}`}
                          onPress={() =>
                            setGroupForm({
                              mode: 'confirm-delete',
                              group,
                            })
                          }
                          accessibilityRole="button"
                          accessibilityLabel={`Delete group ${group.name} permanently`}
                          style={({ pressed }) => [
                            styles.menuItem,
                            pressed && { backgroundColor: colors.bgHover },
                          ]}
                        >
                          <Trash2 size={14} color={colors.statusErr} />
                          <Text style={[typography.caption, { color: colors.statusErr }]}>
                            Delete permanently
                          </Text>
                        </Pressable>
                      </>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })
        )}
      </View>

      {/* Workspace Trash entry */}
      <View style={[styles.trashSection, { borderTopColor: colors.borderHairline }]}>
        <Pressable
          testID="drawer-contacts-trash"
          onPress={() => onSelectScope({ kind: 'trash' })}
          accessibilityRole="button"
          accessibilityLabel={`Trash, ${trashRetentionDays}-day retention`}
          accessibilityState={{ selected: scope?.kind === 'trash' }}
          style={({ pressed }) => [
            styles.navRow,
            {
              borderRadius: radii.sm,
              backgroundColor:
                scope?.kind === 'trash'
                  ? colors.selectionBg
                  : pressed
                    ? colors.bgHover
                    : 'transparent',
            },
          ]}
        >
          <Trash2
            size={16}
            color={scope?.kind === 'trash' ? colors.accentText : colors.textSecondary}
            strokeWidth={1.85}
          />
          <View style={styles.trashCopy}>
            <Text
              style={[
                typography.secondary,
                { color: scope?.kind === 'trash' ? colors.accentText : colors.textPrimary },
              ]}
            >
              Trash
            </Text>
            <Text style={[typography.caption, { color: colors.textMuted }]}>
              {`${trashRetentionDays}-day retention`}
            </Text>
          </View>
          {trashCount > 0 ? (
            <Text style={[typography.caption, { color: colors.textMuted }]}>{trashCount}</Text>
          ) : null}
        </Pressable>
      </View>

      {pendingDeleteBook && pendingDeleteBookCopy ? (
        <ConfirmSheet
          visible
          destructive
          title={pendingDeleteBookCopy.confirmTitle}
          message={pendingDeleteBookCopy.confirmMessage}
          confirmLabel={pendingDeleteBookCopy.confirmButtonLabel}
          cancelLabel="Cancel"
          busy={busy || isOffline}
          onConfirm={handleConfirmDeleteBook}
          onDismiss={() => setPendingDeleteBook(null)}
          testID="drawer-book-delete-confirm"
        />
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: {
    flex: 1,
  },
  content: {
    paddingBottom: 24,
  },
  syncBanner: {
    borderWidth: 1,
    gap: 6,
  },
  syncBannerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  syncBannerTitle: {
    flex: 1,
  },
  syncBannerAction: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 5,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  errorBanner: {
    borderWidth: 1,
    padding: 8,
  },
  section: {
    gap: 4,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 6,
    marginBottom: 2,
  },
  sectionTitle: {
    letterSpacing: 0.6,
    fontWeight: '600',
  },
  sectionAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingHorizontal: 6,
    paddingVertical: 3,
  },
  itemGroup: {
    gap: 4,
  },
  rowWithAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  navRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 8,
    paddingVertical: 8,
    minHeight: 38,
  },
  navRowFlex: {
    flex: 1,
    minWidth: 0,
  },
  rowLabel: {
    flex: 1,
    minWidth: 0,
  },
  bookSwatch: {
    width: 10,
    height: 10,
    borderRadius: 5,
    flexShrink: 0,
  },
  bookSwatchSmall: {
    width: 8,
    height: 8,
    borderRadius: 4,
    flexShrink: 0,
  },
  moreBtn: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionMenu: {
    marginLeft: 16,
    borderWidth: 1,
    padding: 4,
    gap: 2,
  },
  menuItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 8,
    paddingVertical: 7,
    borderRadius: 6,
  },
  inlineForm: {
    borderWidth: 1,
    gap: 8,
    marginBottom: 4,
  },
  formHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  textInput: {
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 6,
    minHeight: 36,
  },
  swatchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  swatch: {
    width: 26,
    height: 26,
    borderRadius: 13,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bookChoices: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  bookChoiceChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  formButtons: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
  },
  primaryButton: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    minHeight: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyHint: {
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  trashSection: {
    borderTopWidth: 1,
    paddingTop: 10,
  },
  trashCopy: {
    flex: 1,
    minWidth: 0,
  },
});
