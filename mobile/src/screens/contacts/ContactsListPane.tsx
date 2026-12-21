import {
  AlertTriangle,
  ArrowUpDown,
  Check,
  CheckSquare,
  ContactRound,
  ExternalLink,
  Lock,
  RotateCcw,
} from 'lucide-react-native';
import React, { memo, useCallback, useMemo } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ListRenderItemInfo,
} from 'react-native';

import { PersonAvatar } from '@/surfaces';
import { useTheme, type ResolvedTheme } from '@/theme';

import { AlphabetRail } from './AlphabetRail';
import { ContactsBulkBar } from './ContactsBulkBar';
import {
  formatContactDisplayName,
  getContactInitials,
  type AddressBook,
  type ContactIndexSection,
  type ContactSort,
  type ContactSummary,
  type ContactsSyncBannerInfo,
  type GroupSummary,
} from './contacts-queries';

interface ContactRowItemProps {
  readonly contact: ContactSummary;
  readonly book: AddressBook | undefined;
  readonly sort: ContactSort;
  readonly showBookColorBar: boolean;
  readonly selected: boolean;
  readonly selectionMode: boolean;
  readonly checked: boolean;
  readonly theme: ResolvedTheme;
  readonly onPress: (contact: ContactSummary) => void;
  readonly onLongPress: (contact: ContactSummary) => void;
}

const ContactRowItem = memo(function ContactRowItem({
  contact,
  book,
  sort,
  showBookColorBar,
  selected,
  selectionMode,
  checked,
  theme,
  onPress,
  onLongPress,
}: ContactRowItemProps) {
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;
  const displayName = formatContactDisplayName(contact, sort);
  const subtitle =
    contact.organization?.trim() || contact.email?.trim() || contact.phone?.trim() || '';
  const initials = getContactInitials(contact);
  const isReadOnly = book ? !book.writable : false;
  const isCard = surfaceMetrics.itemUsesCard;

  const accessibilityParts = [displayName];
  if (subtitle) {
    accessibilityParts.push(subtitle);
  }
  if (showBookColorBar && book?.name) {
    accessibilityParts.push(`Address Book ${book.name}`);
  }
  if (isReadOnly) {
    accessibilityParts.push('Read-only');
  }

  return (
    <Pressable
      testID={`contact-row-${contact.id}`}
      onPress={() => onPress(contact)}
      onLongPress={() => onLongPress(contact)}
      accessibilityRole="button"
      accessibilityLabel={accessibilityParts.join(', ')}
      accessibilityState={{ selected: selectionMode ? checked : selected }}
      style={({ pressed }) => [
        styles.row,
        isCard
          ? {
              marginHorizontal: spacing.sm,
              marginVertical: 3,
              borderRadius: radii.md,
              borderWidth: 1,
              borderColor:
                selected || checked ? colors.selectionBorder : colors.borderHairline,
              backgroundColor:
                selected || checked
                  ? colors.selectionBg
                  : pressed
                    ? colors.bgHover
                    : colors.bgElevated,
            }
          : {
              borderBottomWidth: StyleSheet.hairlineWidth,
              borderBottomColor: colors.borderHairline,
              backgroundColor:
                selected || checked
                  ? colors.selectionBg
                  : pressed
                    ? colors.bgHover
                    : 'transparent',
            },
      ]}
    >
      {showBookColorBar && book ? (
        <View
          testID={`contact-color-bar-${contact.id}`}
          accessible
          accessibilityLabel={book.name}
          style={[
            styles.colorBar,
            {
              width: 3,
              backgroundColor: book.color,
            },
          ]}
        />
      ) : null}

      <View style={[styles.rowContent, { paddingRight: 28 }]}>
        {selectionMode ? (
          <View
            testID={`contact-checkbox-${contact.id}`}
            style={[
              styles.checkbox,
              {
                borderRadius: radii.xs,
                borderColor: checked ? colors.accent : colors.borderStrong,
                backgroundColor: checked ? colors.accent : 'transparent',
              },
            ]}
          >
            {checked ? <Check size={12} color={colors.accentFg} strokeWidth={2.5} /> : null}
          </View>
        ) : null}

        <PersonAvatar
          testID={`contact-avatar-${contact.id}`}
          imageTestID={`contact-avatar-image-${contact.id}`}
          initialsTestID={`contact-avatar-initials-${contact.id}`}
          name={displayName}
          email={contact.email}
          initials={initials}
          colorSeed={contact.email?.trim() || contact.id || displayName}
          photoUrl={contact.photo_url}
          photoSource="contact"
          size={34}
        />

        <View style={styles.textBlock}>
          <View style={styles.nameRow}>
            <Text
              numberOfLines={1}
              style={[typography.bodyMedium, styles.nameText, { color: colors.textPrimary }]}
            >
              {displayName}
            </Text>
            {isReadOnly ? (
              <View
                testID={`contact-readonly-lock-${contact.id}`}
                accessible
                accessibilityLabel="Read-only Address Book"
                style={styles.lockWrap}
              >
                <Lock size={12} color={colors.textMuted} strokeWidth={1.9} />
              </View>
            ) : null}
          </View>
          {subtitle ? (
            <Text
              numberOfLines={1}
              style={[typography.caption, { color: colors.textSecondary }]}
            >
              {subtitle}
            </Text>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
});

export interface ContactsListPaneProps {
  readonly contacts: readonly ContactSummary[];
  readonly books: readonly AddressBook[];
  readonly groupsByBook: Readonly<Record<string, readonly GroupSummary[]>>;
  readonly sections: readonly ContactIndexSection[];
  readonly totalCount: number;
  readonly sort: ContactSort;
  readonly onToggleSort: () => void;
  readonly showBookColorBar: boolean;
  readonly selectedContactId: string | null;
  readonly onSelectContact: (contact: ContactSummary) => void;
  readonly selectionMode: boolean;
  readonly selectedIds: ReadonlySet<string>;
  readonly onToggleSelectionMode: () => void;
  readonly onToggleSelectContact: (contact: ContactSummary) => void;
  readonly onEnterSelectionWithContact: (contact: ContactSummary) => void;
  readonly onSelectAllContacts?: () => void;
  readonly onClearSelection: () => void;
  readonly activeLetter: string | null;
  readonly isJumped: boolean;
  readonly onJumpToLetter: (letter: string, section: ContactIndexSection) => void;
  readonly onJumpToTop: () => void;
  readonly onEndReached?: () => void;
  readonly hasMoreContacts?: boolean;
  readonly isLoading?: boolean;
  readonly isFetchingNextPage?: boolean;
  readonly refreshControl?: React.ReactElement;
  readonly syncBanner: ContactsSyncBannerInfo | null;
  readonly showInlineSyncBanner?: boolean;
  readonly onOpenSyncSettings: () => void;
  readonly bulkBusy: boolean;
  readonly isOffline?: boolean;
  readonly canDeleteOffline?: boolean;
  readonly showMailVip?: boolean;
  readonly singleSelectedIsVip?: boolean;
  readonly onCallSingle?: (contact: ContactSummary) => void | Promise<void>;
  readonly onMessageSingle?: (contact: ContactSummary) => void | Promise<void>;
  readonly onEmailSingle?: (contact: ContactSummary) => void | Promise<void>;
  readonly onEditSingle?: (contact: ContactSummary) => void | Promise<void>;
  readonly onAddToTasksSingle?: (contact: ContactSummary) => void | Promise<void>;
  readonly onAddToCalendarSingle?: (contact: ContactSummary) => void | Promise<void>;
  readonly onToggleMailVipSingle?: (contact: ContactSummary) => void | Promise<void>;
  readonly onEmailSelected?: (contacts: readonly ContactSummary[]) => void | Promise<void>;
  readonly onExportVCard?: (contacts: readonly ContactSummary[]) => void | Promise<void>;
  readonly onBulkCopyToBook: (destinationBookId: string) => void | Promise<void>;
  readonly onBulkMoveToBook: (destinationBookId: string) => void | Promise<void>;
  readonly onBulkAddToGroup: (group: GroupSummary) => void | Promise<void>;
  readonly onBulkDelete: () => void | Promise<void>;
  readonly flatListRef?: React.RefObject<FlatList<ContactSummary> | null>;
}

/**
 * Virtualized `FlatList` Contacts directory pane (#1094):
 * - Zero eager `<ScrollView>` row maps
 * - 3px left-edge `AddressBook.color` bars in unified view + read-only locks
 * - First/Last sort toggle & multi-select mode
 * - Right-edge scrubbable `A–Z #` rail with haptic ticks
 * - Mixed-book `ContactsBulkBar`
 */
export function ContactsListPane({
  contacts,
  books,
  groupsByBook,
  sections,
  totalCount,
  sort,
  onToggleSort,
  showBookColorBar,
  selectedContactId,
  onSelectContact,
  selectionMode,
  selectedIds,
  onToggleSelectionMode,
  onToggleSelectContact,
  onEnterSelectionWithContact,
  onSelectAllContacts,
  onClearSelection,
  activeLetter,
  isJumped,
  onJumpToLetter,
  onJumpToTop,
  onEndReached,
  hasMoreContacts = false,
  isLoading = false,
  isFetchingNextPage = false,
  refreshControl,
  syncBanner,
  showInlineSyncBanner = false,
  onOpenSyncSettings,
  bulkBusy,
  isOffline = false,
  canDeleteOffline = false,
  showMailVip = false,
  singleSelectedIsVip = false,
  onCallSingle,
  onMessageSingle,
  onEmailSingle,
  onEditSingle,
  onAddToTasksSingle,
  onAddToCalendarSingle,
  onToggleMailVipSingle,
  onEmailSelected,
  onExportVCard,
  onBulkCopyToBook,
  onBulkMoveToBook,
  onBulkAddToGroup,
  onBulkDelete,
  flatListRef,
}: ContactsListPaneProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;

  const booksById = useMemo(() => {
    const map = new Map<string, AddressBook>();
    for (const book of books) {
      map.set(book.id, book);
    }
    return map;
  }, [books]);

  const selectedContacts = useMemo(() => {
    if (!selectionMode || selectedIds.size === 0) {
      return [];
    }
    return contacts.filter((c) => selectedIds.has(c.id));
  }, [contacts, selectedIds, selectionMode]);

  const handleRowPress = useCallback(
    (contact: ContactSummary) => {
      if (selectionMode) {
        onToggleSelectContact(contact);
      } else {
        onSelectContact(contact);
      }
    },
    [onSelectContact, onToggleSelectContact, selectionMode],
  );

  const handleRowLongPress = useCallback(
    (contact: ContactSummary) => {
      if (!selectionMode) {
        onEnterSelectionWithContact(contact);
      } else {
        onToggleSelectContact(contact);
      }
    },
    [onEnterSelectionWithContact, onToggleSelectContact, selectionMode],
  );

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<ContactSummary>) => (
      <ContactRowItem
        contact={item}
        book={booksById.get(item.address_book_id)}
        sort={sort}
        showBookColorBar={showBookColorBar}
        selected={!selectionMode && selectedContactId === item.id}
        selectionMode={selectionMode}
        checked={selectedIds.has(item.id)}
        theme={theme}
        onPress={handleRowPress}
        onLongPress={handleRowLongPress}
      />
    ),
    [
      booksById,
      handleRowLongPress,
      handleRowPress,
      selectedContactId,
      selectedIds,
      selectionMode,
      showBookColorBar,
      sort,
      theme,
    ],
  );

  const keyExtractor = useCallback((item: ContactSummary) => item.id, []);

  const handleScrollToIndexFailed = useCallback(
    (info: { index: number; averageItemLength: number }) => {
      flatListRef?.current?.scrollToOffset({
        offset: Math.max(0, info.index * info.averageItemLength),
        animated: false,
      });
    },
    [flatListRef],
  );

  const displayCount = totalCount > 0 ? totalCount : contacts.length;

  return (
    <View style={styles.container}>
      {showInlineSyncBanner && syncBanner ? (
        <View
          testID="contacts-list-sync-banner"
          style={[
            styles.inlineSyncBanner,
            {
              backgroundColor: colors.waitingSurface,
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.sm,
            },
          ]}
        >
          <AlertTriangle size={14} color={colors.statusWarn} strokeWidth={2} />
          <Text
            numberOfLines={1}
            style={[typography.caption, styles.inlineBannerText, { color: colors.textPrimary }]}
          >
            {syncBanner.headline}
          </Text>
          <Pressable
            testID="contacts-list-sync-banner-action"
            onPress={onOpenSyncSettings}
            accessibilityRole="link"
            accessibilityLabel="Open Calendar & Contacts settings in browser"
            style={styles.inlineBannerLink}
          >
            <Text style={[typography.caption, { color: colors.accentText }]}>Settings</Text>
            <ExternalLink size={11} color={colors.accentText} />
          </Pressable>
        </View>
      ) : null}

      {/* Compact directory toolbar: count, First/Last sort toggle, multi-select */}
      <View
        testID="contacts-list-toolbar"
        style={[
          styles.toolbar,
          {
            borderBottomColor: colors.borderHairline,
            paddingHorizontal: spacing.md,
          },
        ]}
      >
        <Text style={[typography.caption, { color: colors.textMuted }]}>
          {`${displayCount} ${displayCount === 1 ? 'contact' : 'contacts'}`}
        </Text>

        <View style={styles.toolbarActions}>
          {isJumped || Boolean(activeLetter) ? (
            <Pressable
              testID="contacts-jump-top-button"
              onPress={onJumpToTop}
              accessibilityRole="button"
              accessibilityLabel="Back to top"
              style={({ pressed }) => [
                styles.toolbarChip,
                {
                  borderRadius: radii.xs,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                },
              ]}
            >
              <RotateCcw size={12} color={colors.accentText} strokeWidth={2} />
              <Text style={[typography.caption, { color: colors.accentText }]}>Top</Text>
            </Pressable>
          ) : null}

          <Pressable
            testID="contacts-sort-toggle"
            onPress={onToggleSort}
            accessibilityRole="button"
            accessibilityLabel={`Sort by ${sort === 'first' ? 'last name' : 'first name'}`}
            style={({ pressed }) => [
              styles.toolbarChip,
              {
                borderRadius: radii.xs,
                borderColor: colors.borderHairline,
                backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
              },
            ]}
          >
            <ArrowUpDown size={12} color={colors.textSecondary} strokeWidth={1.9} />
            <Text style={[typography.caption, { color: colors.textPrimary }]}>
              {sort === 'first' ? 'First' : 'Last'}
            </Text>
          </Pressable>

          <Pressable
            testID="contacts-select-mode-toggle"
            onPress={onToggleSelectionMode}
            accessibilityRole="button"
            accessibilityLabel={selectionMode ? 'Done selecting' : 'Select contacts'}
            accessibilityState={{ selected: selectionMode }}
            style={({ pressed }) => [
              styles.toolbarChip,
              {
                borderRadius: radii.xs,
                borderColor: selectionMode ? colors.selectionBorder : colors.borderHairline,
                backgroundColor: selectionMode
                  ? colors.selectionBg
                  : pressed
                    ? colors.bgHover
                    : colors.bgSubtle,
              },
            ]}
          >
            <CheckSquare
              size={12}
              color={selectionMode ? colors.accentText : colors.textSecondary}
              strokeWidth={1.9}
            />
            <Text
              style={[
                typography.caption,
                { color: selectionMode ? colors.accentText : colors.textPrimary },
              ]}
            >
              {selectionMode ? 'Done' : 'Select'}
            </Text>
          </Pressable>
        </View>
      </View>

      {/* Virtualized FlatList + right-edge AlphabetRail */}
      <View style={styles.listArea}>
        <FlatList
          ref={flatListRef}
          testID="contacts-flatlist"
          data={contacts}
          keyExtractor={keyExtractor}
          renderItem={renderItem}
          refreshControl={refreshControl}
          onEndReached={onEndReached}
          onEndReachedThreshold={0.4}
          onScrollToIndexFailed={handleScrollToIndexFailed}
          initialNumToRender={20}
          maxToRenderPerBatch={16}
          windowSize={9}
          removeClippedSubviews={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[
            contacts.length === 0 ? styles.emptyContainer : undefined,
            {
              paddingVertical: surfaceMetrics.itemUsesCard ? spacing.xs : 0,
              paddingBottom: selectedContacts.length > 0 ? 120 : spacing.xl,
            },
          ]}
          ListEmptyComponent={
            isLoading ? (
              <View testID="contacts-loading" style={styles.emptyState}>
                <ActivityIndicator color={colors.accent} />
                <Text style={[typography.secondary, { color: colors.textMuted }]}>
                  Loading contacts…
                </Text>
              </View>
            ) : (
              <View testID="contacts-empty-state" style={styles.emptyState}>
                <ContactRound size={26} color={colors.textMuted} strokeWidth={1.6} />
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  No contacts yet
                </Text>
                <Text style={[typography.secondary, styles.emptyCopy, { color: colors.textSecondary }]}>
                  Contacts in this view will appear here once synced.
                </Text>
              </View>
            )
          }
          ListFooterComponent={
            isFetchingNextPage ? (
              <View style={styles.footerSpinner}>
                <ActivityIndicator size="small" color={colors.accent} />
              </View>
            ) : undefined
          }
        />

        {sections.length > 0 ? (
          <AlphabetRail
            sections={sections}
            activeLetter={activeLetter}
            onSelectLetter={onJumpToLetter}
            onJumpToTop={onJumpToTop}
          />
        ) : null}
      </View>

      {selectionMode && selectedContacts.length > 0 ? (
        <ContactsBulkBar
          selectedContacts={selectedContacts}
          totalCount={contacts.length}
          selectAllLabel={
            hasMoreContacts || totalCount > contacts.length
              ? `Select ${contacts.length} loaded`
              : 'Select all'
          }
          countLabel={
            (hasMoreContacts || totalCount > contacts.length) &&
            selectedContacts.length === contacts.length
              ? `${selectedContacts.length} of ${Math.max(totalCount, contacts.length)} selected`
              : undefined
          }
          books={books}
          groupsByBook={groupsByBook}
          busy={bulkBusy}
          isOffline={isOffline}
          canDeleteOffline={canDeleteOffline}
          showMailVip={showMailVip}
          singleIsVip={singleSelectedIsVip}
          onSelectAll={onSelectAllContacts}
          onCallSingle={onCallSingle}
          onMessageSingle={onMessageSingle}
          onEmailSingle={onEmailSingle}
          onEditSingle={onEditSingle}
          onAddToTasksSingle={onAddToTasksSingle}
          onAddToCalendarSingle={onAddToCalendarSingle}
          onToggleMailVipSingle={onToggleMailVipSingle}
          onEmailSelected={onEmailSelected}
          onExportVCard={onExportVCard}
          onCopyToBook={onBulkCopyToBook}
          onMoveToBook={onBulkMoveToBook}
          onAddToGroup={onBulkAddToGroup}
          onDelete={onBulkDelete}
          onClearSelection={onClearSelection}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  inlineSyncBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderBottomWidth: 1,
  },
  inlineBannerText: {
    flex: 1,
    minWidth: 0,
  },
  inlineBannerLink: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  toolbar: {
    minHeight: 40,
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  toolbarActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  toolbarChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 4,
    minHeight: 28,
  },
  listArea: {
    flex: 1,
    minHeight: 0,
    position: 'relative',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'stretch',
    minHeight: 56,
    overflow: 'hidden',
  },
  colorBar: {
    flexShrink: 0,
  },
  rowContent: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    minWidth: 0,
  },
  checkbox: {
    width: 18,
    height: 18,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  textBlock: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  nameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  nameText: {
    flexShrink: 1,
  },
  lockWrap: {
    flexShrink: 0,
  },
  emptyContainer: {
    flexGrow: 1,
  },
  emptyState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 28,
    gap: 8,
  },
  emptyCopy: {
    textAlign: 'center',
  },
  footerSpinner: {
    paddingVertical: 14,
    alignItems: 'center',
  },
});
