import { BookUser, RotateCcw, Tags, Trash2, WifiOff } from 'lucide-react-native';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ListRenderItemInfo,
} from 'react-native';

import { useOptionalCoreRuntime } from '@/core';
import {
  ConfirmSheet,
  SwipeDismissSheet,
  SwipeDismissSheetScrollView,
} from '@/surfaces';
import { useTheme } from '@/theme';

import {
  OFFLINE_CONTACTS_EDIT_MESSAGE,
  mergeContactsTrashEntries,
  type AddressBookTrashDetailResource,
  type AddressBookTrashSummaryResource,
  type ContactsTrashEntry,
  type ContactsTrashSummaryResource,
} from './contacts-queries';

const EMPTY_TRASH_BOOKS: readonly AddressBookTrashSummaryResource[] = [];

function formatDeletedDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso.slice(0, 10);
  }
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(date);
  } catch {
    return iso.slice(0, 10);
  }
}

function formatContactCount(count: number): string {
  return count === 1 ? '1 contact' : `${count} contacts`;
}

function formatGroupCount(count: number): string {
  return count === 1 ? '1 group' : `${count} groups`;
}

export interface ContactsTrashViewProps {
  readonly items: readonly ContactsTrashSummaryResource[];
  readonly books?: readonly AddressBookTrashSummaryResource[];
  /**
   * True when the Instance advertises `address_book_trash` so Empty Trash
   * confirmations warn about trashed Address Books even while loading or if
   * the trashed-books list failed to load.
   */
  readonly supportsAddressBookTrash?: boolean;
  readonly retentionDays: number;
  readonly isLoading: boolean;
  readonly isOffline?: boolean;
  readonly busy?: boolean;
  readonly errorMessage?: string | null;
  readonly loadErrorMessage?: string | null;
  readonly refreshControl?: React.ReactElement;
  readonly onRetry?: () => void | Promise<void>;
  readonly onRestore: (trashId: string) => void | Promise<void>;
  readonly onDeletePermanent: (trashId: string) => void | Promise<void>;
  readonly onRestoreBook?: (trashBookId: string) => void | Promise<void>;
  readonly onDeletePermanentBook?: (trashBookId: string) => void | Promise<void>;
  readonly onLoadBookDetail?: (
    trashBookId: string,
  ) => Promise<AddressBookTrashDetailResource>;
  readonly onEmptyTrash: () => void | Promise<void>;
}

/**
 * Workspace-wide Contacts Trash view (#1095, #1320):
 * - Displays 30-day retention notice and virtualized `FlatList` combining
 *   trashed local Address Book bundles and separately individually-trashed contacts
 * - Supports online-only Restore (atomic bundle restore for Address Books),
 *   optional bundle preview sheet, Delete permanently (with ConfirmSheet), and Empty Trash
 * - Never renders Mail VIP toggle
 * - Honors tablet Flat Architectural lock / surface metrics (Light & Dark) and
 *   offline `"Connect to edit contacts"`
 */
export function ContactsTrashView({
  items,
  books = EMPTY_TRASH_BOOKS,
  supportsAddressBookTrash,
  retentionDays,
  isLoading,
  isOffline: isOfflineProp,
  busy = false,
  errorMessage,
  loadErrorMessage,
  refreshControl,
  onRetry,
  onRestore,
  onDeletePermanent,
  onRestoreBook,
  onDeletePermanentBook,
  onLoadBookDetail,
  onEmptyTrash,
}: ContactsTrashViewProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const { theme } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;

  const isOffline =
    isOfflineProp !== undefined
      ? isOfflineProp
      : coreRuntime?.reachability.status === 'offline';

  const [pendingDeleteItem, setPendingDeleteItem] =
    useState<ContactsTrashSummaryResource | null>(null);
  const [pendingDeleteBook, setPendingDeleteBook] =
    useState<AddressBookTrashSummaryResource | null>(null);
  const [confirmEmptyOpen, setConfirmEmptyOpen] = useState(false);

  const [previewBook, setPreviewBook] = useState<AddressBookTrashSummaryResource | null>(null);
  const [previewDetail, setPreviewDetail] = useState<AddressBookTrashDetailResource | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const previewReqSeqRef = useRef(0);

  const actionsDisabled = isOffline || busy;
  const isCardSurface = surfaceMetrics.itemUsesCard;

  const entries = useMemo(
    () => mergeContactsTrashEntries(items, books),
    [books, items],
  );

  const closePreview = useCallback(() => {
    previewReqSeqRef.current += 1;
    setPreviewBook(null);
    setPreviewDetail(null);
    setPreviewLoading(false);
    setPreviewError(null);
  }, []);

  const handleOpenBookPreview = useCallback(
    async (book: AddressBookTrashSummaryResource) => {
      if (!onLoadBookDetail) {
        return;
      }
      const seq = ++previewReqSeqRef.current;
      setPreviewBook(book);
      setPreviewDetail(null);
      setPreviewError(null);
      setPreviewLoading(true);
      try {
        const detail = await onLoadBookDetail(book.id);
        if (previewReqSeqRef.current !== seq) {
          return;
        }
        setPreviewDetail(detail);
      } catch (err) {
        if (previewReqSeqRef.current !== seq) {
          return;
        }
        setPreviewError(
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : 'Could not load this trashed Address Book.',
        );
      } finally {
        if (previewReqSeqRef.current === seq) {
          setPreviewLoading(false);
        }
      }
    },
    [onLoadBookDetail],
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!pendingDeleteItem) {
      return;
    }
    const id = pendingDeleteItem.id;
    setPendingDeleteItem(null);
    await onDeletePermanent(id);
  }, [onDeletePermanent, pendingDeleteItem]);

  const handleConfirmDeleteBook = useCallback(async () => {
    if (!pendingDeleteBook) {
      return;
    }
    const id = pendingDeleteBook.id;
    setPendingDeleteBook(null);
    if (previewBook?.id === id) {
      closePreview();
    }
    await onDeletePermanentBook?.(id);
  }, [closePreview, onDeletePermanentBook, pendingDeleteBook, previewBook?.id]);

  const handleConfirmEmpty = useCallback(async () => {
    setConfirmEmptyOpen(false);
    closePreview();
    await onEmptyTrash();
  }, [closePreview, onEmptyTrash]);

  const handleRestoreBookPress = useCallback(
    async (bookId: string) => {
      if (previewBook?.id === bookId) {
        closePreview();
      }
      await onRestoreBook?.(bookId);
    },
    [closePreview, onRestoreBook, previewBook?.id],
  );

  const renderEntry = useCallback(
    ({ item: entry }: ListRenderItemInfo<ContactsTrashEntry>) => {
      const rowContainerStyle = isCardSurface
        ? {
            marginHorizontal: spacing.sm,
            marginVertical: 4,
            borderRadius: radii.md,
            borderWidth: 1,
            borderColor: colors.borderHairline,
            backgroundColor: colors.bgElevated,
            padding: spacing.md,
          }
        : {
            borderBottomWidth: StyleSheet.hairlineWidth,
            borderBottomColor: colors.borderHairline,
            paddingHorizontal: spacing.md,
            paddingVertical: spacing.md,
          };

      if (entry.kind === 'book') {
        const { book } = entry;
        const deletedLabel = formatDeletedDate(book.deleted_at);
        const subtitleParts = [
          formatContactCount(book.contact_count),
          book.group_count > 0 ? formatGroupCount(book.group_count) : '',
          deletedLabel ? `Deleted ${deletedLabel}` : '',
        ].filter(Boolean);

        const headerContent = (
          <View style={styles.rowMain}>
            <View style={styles.bookHeadRow}>
              <View
                testID={`contacts-trash-book-dot-${book.id}`}
                style={[styles.bookDot, { backgroundColor: book.color }]}
              />
              <BookUser size={15} color={colors.textSecondary} strokeWidth={1.85} />
              <Text
                numberOfLines={1}
                style={[typography.bodyMedium, styles.bookTitle, { color: colors.textPrimary }]}
              >
                {book.name}
              </Text>
              <View
                style={[
                  styles.bundleBadge,
                  {
                    backgroundColor: colors.bgSubtle,
                    borderColor: colors.borderHairline,
                    borderRadius: radii.xs,
                  },
                ]}
              >
                <Text style={[typography.caption, { color: colors.textSecondary }]}>
                  Address Book
                </Text>
              </View>
            </View>
            {subtitleParts.length > 0 ? (
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                {subtitleParts.join(' · ')}
              </Text>
            ) : null}
            <Text style={[typography.caption, { color: colors.textMuted }]}>
              Restores book, groups, memberships, and contacts together.
            </Text>
          </View>
        );

        return (
          <View
            testID={`contacts-trash-book-row-${book.id}`}
            style={[styles.row, rowContainerStyle]}
          >
            {onLoadBookDetail ? (
              <Pressable
                testID={`contacts-trash-book-preview-trigger-${book.id}`}
                onPress={() => void handleOpenBookPreview(book)}
                accessibilityRole="button"
                accessibilityLabel={`Preview trashed Address Book ${book.name}`}
              >
                {headerContent}
              </Pressable>
            ) : (
              headerContent
            )}

            <View style={styles.rowActions}>
              <Pressable
                testID={`contacts-trash-restore-book-${book.id}`}
                disabled={actionsDisabled || !onRestoreBook}
                onPress={() => void handleRestoreBookPress(book.id)}
                accessibilityRole="button"
                accessibilityLabel={`Restore Address Book ${book.name}`}
                accessibilityState={{ disabled: actionsDisabled || !onRestoreBook }}
                style={({ pressed }) => [
                  styles.actionBtn,
                  {
                    borderRadius: radii.sm,
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    opacity: actionsDisabled || !onRestoreBook ? 0.45 : 1,
                  },
                ]}
              >
                <RotateCcw size={13} color={colors.accentText} strokeWidth={2} />
                <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                  Restore Address Book
                </Text>
              </Pressable>

              <Pressable
                testID={`contacts-trash-delete-book-${book.id}`}
                disabled={actionsDisabled || !onDeletePermanentBook}
                onPress={() => setPendingDeleteBook(book)}
                accessibilityRole="button"
                accessibilityLabel={`Delete Address Book ${book.name} permanently`}
                accessibilityState={{ disabled: actionsDisabled || !onDeletePermanentBook }}
                style={({ pressed }) => [
                  styles.actionBtn,
                  {
                    borderRadius: radii.sm,
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    opacity: actionsDisabled || !onDeletePermanentBook ? 0.45 : 1,
                  },
                ]}
              >
                <Trash2 size={13} color={colors.statusErr} strokeWidth={1.9} />
                <Text style={[typography.caption, { color: colors.statusErr }]}>
                  Delete permanently
                </Text>
              </Pressable>
            </View>
          </View>
        );
      }

      const { contact: item } = entry;
      const deletedLabel = formatDeletedDate(item.deleted_at);
      const bookLabel = item.address_book_name
        ? item.address_book_id
          ? item.address_book_name
          : `Formerly in ${item.address_book_name}`
        : '';
      const subtitleParts = [
        item.organization?.trim(),
        bookLabel,
        deletedLabel ? `Deleted ${deletedLabel}` : '',
      ].filter(Boolean);

      return (
        <View testID={`contacts-trash-row-${item.id}`} style={[styles.row, rowContainerStyle]}>
          <View style={styles.rowMain}>
            <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
              {item.display_name || '(No name)'}
            </Text>
            {subtitleParts.length > 0 ? (
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                {subtitleParts.join(' · ')}
              </Text>
            ) : null}
          </View>

          <View style={styles.rowActions}>
            <Pressable
              testID={`contacts-trash-restore-${item.id}`}
              disabled={actionsDisabled}
              onPress={() => void onRestore(item.id)}
              accessibilityRole="button"
              accessibilityLabel={`Restore ${item.display_name || 'contact'}`}
              accessibilityState={{ disabled: actionsDisabled }}
              style={({ pressed }) => [
                styles.actionBtn,
                {
                  borderRadius: radii.sm,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  opacity: actionsDisabled ? 0.45 : 1,
                },
              ]}
            >
              <RotateCcw size={13} color={colors.accentText} strokeWidth={2} />
              <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                Restore
              </Text>
            </Pressable>

            <Pressable
              testID={`contacts-trash-delete-${item.id}`}
              disabled={actionsDisabled}
              onPress={() => setPendingDeleteItem(item)}
              accessibilityRole="button"
              accessibilityLabel={`Delete ${item.display_name || 'contact'} permanently`}
              accessibilityState={{ disabled: actionsDisabled }}
              style={({ pressed }) => [
                styles.actionBtn,
                {
                  borderRadius: radii.sm,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  opacity: actionsDisabled ? 0.45 : 1,
                },
              ]}
            >
              <Trash2 size={13} color={colors.statusErr} strokeWidth={1.9} />
              <Text style={[typography.caption, { color: colors.statusErr }]}>
                Delete permanently
              </Text>
            </Pressable>
          </View>
        </View>
      );
    },
    [
      actionsDisabled,
      colors.accentText,
      colors.bgElevated,
      colors.bgHover,
      colors.bgSubtle,
      colors.borderHairline,
      colors.statusErr,
      colors.textMuted,
      colors.textPrimary,
      colors.textSecondary,
      handleOpenBookPreview,
      handleRestoreBookPress,
      isCardSurface,
      onDeletePermanentBook,
      onLoadBookDetail,
      onRestore,
      onRestoreBook,
      radii.md,
      radii.sm,
      radii.xs,
      spacing.md,
      spacing.sm,
      typography.bodyMedium,
      typography.caption,
    ],
  );

  return (
    <View testID="contacts-trash-view" style={[styles.root, { backgroundColor: colors.bgCanvas }]}>
      {/* Retention banner + Empty Trash action */}
      <View
        style={[
          styles.retentionBar,
          {
            backgroundColor: colors.bgSubtle,
            borderBottomColor: colors.borderHairline,
            paddingHorizontal: spacing.md,
            paddingVertical: spacing.sm,
          },
        ]}
      >
        <View style={styles.retentionTextWrap}>
          <Trash2 size={15} color={colors.textMuted} strokeWidth={1.85} />
          <Text style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}>
            {`Items in Trash are kept for ${retentionDays} days before permanent removal.`}
          </Text>
        </View>

        {entries.length > 0 ? (
          <Pressable
            testID="contacts-trash-empty-button"
            disabled={actionsDisabled}
            onPress={() => setConfirmEmptyOpen(true)}
            accessibilityRole="button"
            accessibilityLabel="Empty Trash"
            accessibilityState={{ disabled: actionsDisabled }}
            style={({ pressed }) => [
              styles.actionBtn,
              {
                borderRadius: radii.sm,
                borderColor: colors.statusErr,
                backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                opacity: actionsDisabled ? 0.45 : 1,
              },
            ]}
          >
            <Trash2 size={13} color={colors.statusErr} strokeWidth={1.9} />
            <Text style={[typography.caption, { color: colors.statusErr, fontWeight: '600' }]}>
              Empty Trash
            </Text>
          </Pressable>
        ) : null}
      </View>

      {/* Offline guard banner */}
      {isOffline ? (
        <View
          testID="contacts-trash-offline-banner"
          style={[
            styles.banner,
            {
              backgroundColor: colors.waitingSurface,
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.sm,
            },
          ]}
        >
          <WifiOff size={14} color={colors.statusWarn} strokeWidth={1.9} />
          <Text style={[typography.caption, { color: colors.textPrimary, flex: 1 }]}>
            {OFFLINE_CONTACTS_EDIT_MESSAGE}
          </Text>
        </View>
      ) : null}

      {loadErrorMessage ? (
        <View
          testID="contacts-trash-load-error"
          style={[
            styles.banner,
            {
              backgroundColor: colors.bgSubtle,
              borderBottomColor: colors.statusErr,
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.sm,
            },
          ]}
        >
          <Text style={[typography.caption, { color: colors.statusErr, flex: 1 }]}>
            {loadErrorMessage}
          </Text>
          {onRetry ? (
            <Pressable
              testID="contacts-trash-retry-button"
              onPress={() => void onRetry()}
              accessibilityRole="button"
              accessibilityLabel="Try again"
              style={({ pressed }) => [
                styles.actionBtn,
                {
                  borderRadius: radii.sm,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                Try again
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {errorMessage ? (
        <View
          testID="contacts-trash-error"
          style={[
            styles.banner,
            {
              backgroundColor: colors.bgSubtle,
              borderBottomColor: colors.statusErr,
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.sm,
            },
          ]}
        >
          <Text style={[typography.caption, { color: colors.statusErr, flex: 1 }]}>
            {errorMessage}
          </Text>
        </View>
      ) : null}

      <ConfirmSheet
        visible={pendingDeleteItem !== null}
        destructive
        title={`Delete ${pendingDeleteItem?.display_name || 'this contact'} permanently?`}
        message="This contact will be permanently removed and cannot be recovered."
        confirmLabel="Delete permanently"
        cancelLabel="Cancel"
        busy={actionsDisabled}
        onConfirm={handleConfirmDelete}
        onDismiss={() => setPendingDeleteItem(null)}
        testID="contacts-trash-confirm-delete"
      />

      <ConfirmSheet
        visible={pendingDeleteBook !== null}
        destructive
        title={`Delete "${pendingDeleteBook?.name || 'Address Book'}" permanently?`}
        message={
          pendingDeleteBook
            ? `"${pendingDeleteBook.name}" and its ${formatContactCount(pendingDeleteBook.contact_count)} will be permanently removed and cannot be recovered.`
            : 'This address book and its contacts will be permanently removed and cannot be recovered.'
        }
        confirmLabel="Delete permanently"
        cancelLabel="Cancel"
        busy={actionsDisabled}
        onConfirm={handleConfirmDeleteBook}
        onDismiss={() => setPendingDeleteBook(null)}
        testID="contacts-trash-confirm-delete-book"
      />

      <ConfirmSheet
        visible={confirmEmptyOpen}
        destructive
        title="Empty Contacts Trash?"
        message={
          supportsAddressBookTrash || books.length > 0
            ? 'Every contact and address book in Contacts Trash will be permanently deleted. This cannot be undone.'
            : 'Every contact in Contacts Trash will be permanently deleted. This cannot be undone.'
        }
        confirmLabel="Empty Trash"
        cancelLabel="Cancel"
        busy={actionsDisabled}
        onConfirm={handleConfirmEmpty}
        onDismiss={() => setConfirmEmptyOpen(false)}
        testID="contacts-trash-confirm-empty"
      />

      <SwipeDismissSheet
        visible={previewBook !== null}
        onDismiss={closePreview}
        testID="contacts-trash-book-preview-sheet"
        backdropAccessibilityLabel="Close trashed Address Book preview"
      >
        {previewBook ? (
          <SwipeDismissSheetScrollView
            contentContainerStyle={[
              styles.previewBody,
              { paddingHorizontal: spacing.lg, paddingBottom: spacing.xl, gap: spacing.md },
            ]}
          >
            <View style={styles.bookHeadRow}>
              <View style={[styles.bookDotLarge, { backgroundColor: previewBook.color }]} />
              <BookUser size={18} color={colors.textSecondary} strokeWidth={1.85} />
              <Text
                style={[typography.heading, styles.bookTitle, { color: colors.textPrimary }]}
              >
                {previewBook.name}
              </Text>
            </View>

            <Text style={[typography.caption, { color: colors.textSecondary }]}>
              {[
                'Address Book in Trash',
                formatContactCount(previewDetail?.contact_count ?? previewBook.contact_count),
                (previewDetail?.group_count ?? previewBook.group_count) > 0
                  ? formatGroupCount(previewDetail?.group_count ?? previewBook.group_count)
                  : '',
                formatDeletedDate(previewBook.deleted_at)
                  ? `Deleted ${formatDeletedDate(previewBook.deleted_at)}`
                  : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </Text>

            <Text style={[typography.secondary, { color: colors.textSecondary }]}>
              Restoring brings back this address book, its groups, memberships, and contacts
              together.
            </Text>

            {previewLoading ? (
              <View style={styles.previewStatus}>
                <ActivityIndicator color={colors.accent} />
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  Loading bundle contents…
                </Text>
              </View>
            ) : previewError ? (
              <Text style={[typography.caption, { color: colors.statusErr }]}>
                {previewError}
              </Text>
            ) : previewDetail ? (
              <>
                {previewDetail.groups.length > 0 ? (
                  <View style={styles.previewSection}>
                    <View style={styles.previewSectionHeader}>
                      <Tags size={13} color={colors.textMuted} strokeWidth={1.9} />
                      <Text style={[typography.caption, { color: colors.textMuted }]}>
                        Groups
                      </Text>
                    </View>
                    <View style={styles.groupPills}>
                      {previewDetail.groups.map((group) => (
                        <View
                          key={group.id}
                          style={[
                            styles.groupPill,
                            {
                              backgroundColor: colors.bgSubtle,
                              borderColor: colors.borderHairline,
                              borderRadius: radii.xs,
                            },
                          ]}
                        >
                          <Text style={[typography.caption, { color: colors.textPrimary }]}>
                            {`${group.name} (${group.member_count})`}
                          </Text>
                        </View>
                      ))}
                    </View>
                  </View>
                ) : null}

                <View style={styles.previewSection}>
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    Contacts in this Address Book
                  </Text>
                  {previewDetail.contacts.length === 0 ? (
                    <Text style={[typography.caption, { color: colors.textMuted }]}>
                      No contacts were in this address book.
                    </Text>
                  ) : (
                    <View style={styles.previewContactList}>
                      {previewDetail.contacts.map((contact) => (
                        <View
                          key={contact.id}
                          style={[
                            styles.previewContactRow,
                            { borderBottomColor: colors.borderHairline },
                          ]}
                        >
                          <Text style={[typography.secondary, { color: colors.textPrimary }]}>
                            {contact.display_name?.trim() || '(No name)'}
                          </Text>
                          {contact.organization ? (
                            <Text style={[typography.caption, { color: colors.textSecondary }]}>
                              {contact.organization}
                            </Text>
                          ) : null}
                        </View>
                      ))}
                      {previewDetail.contact_count > previewDetail.contacts.length ? (
                        <Text style={[typography.caption, { color: colors.textMuted }]}>
                          {`Showing ${previewDetail.contacts.length} of ${previewDetail.contact_count} contacts.`}
                        </Text>
                      ) : null}
                    </View>
                  )}
                </View>
              </>
            ) : null}

            <View style={styles.rowActions}>
              <Pressable
                testID="contacts-trash-preview-restore-book"
                disabled={actionsDisabled || !onRestoreBook}
                onPress={() => void handleRestoreBookPress(previewBook.id)}
                accessibilityRole="button"
                accessibilityLabel={`Restore Address Book ${previewBook.name}`}
                accessibilityState={{ disabled: actionsDisabled || !onRestoreBook }}
                style={({ pressed }) => [
                  styles.actionBtn,
                  {
                    borderRadius: radii.sm,
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    opacity: actionsDisabled || !onRestoreBook ? 0.45 : 1,
                  },
                ]}
              >
                <RotateCcw size={13} color={colors.accentText} strokeWidth={2} />
                <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                  Restore Address Book
                </Text>
              </Pressable>

              <Pressable
                testID="contacts-trash-preview-delete-book"
                disabled={actionsDisabled || !onDeletePermanentBook}
                onPress={() => {
                  const target = previewBook;
                  closePreview();
                  setPendingDeleteBook(target);
                }}
                accessibilityRole="button"
                accessibilityLabel={`Delete Address Book ${previewBook.name} permanently`}
                accessibilityState={{ disabled: actionsDisabled || !onDeletePermanentBook }}
                style={({ pressed }) => [
                  styles.actionBtn,
                  {
                    borderRadius: radii.sm,
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    opacity: actionsDisabled || !onDeletePermanentBook ? 0.45 : 1,
                  },
                ]}
              >
                <Trash2 size={13} color={colors.statusErr} strokeWidth={1.9} />
                <Text style={[typography.caption, { color: colors.statusErr }]}>
                  Delete permanently
                </Text>
              </Pressable>
            </View>
          </SwipeDismissSheetScrollView>
        ) : null}
      </SwipeDismissSheet>

      <FlatList
        testID="contacts-trash-list"
        data={entries}
        keyExtractor={(entry) => `${entry.kind}:${entry.id}`}
        renderItem={renderEntry}
        refreshControl={refreshControl}
        removeClippedSubviews={false}
        contentContainerStyle={entries.length === 0 ? styles.emptyContainer : undefined}
        ListEmptyComponent={
          isLoading ? (
            <View style={styles.emptyState}>
              <ActivityIndicator color={colors.accent} />
              <Text style={[typography.secondary, { color: colors.textMuted }]}>
                Loading Trash…
              </Text>
            </View>
          ) : loadErrorMessage ? (
            <View testID="contacts-trash-load-error-empty" style={styles.emptyState}>
              <Trash2 size={26} color={colors.textMuted} strokeWidth={1.6} />
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                Could not load Trash
              </Text>
              {onRetry ? (
                <Pressable
                  testID="contacts-trash-empty-retry-button"
                  onPress={() => void onRetry()}
                  accessibilityRole="button"
                  accessibilityLabel="Try again"
                  style={({ pressed }) => [
                    styles.actionBtn,
                    {
                      borderRadius: radii.sm,
                      borderColor: colors.borderHairline,
                      backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                    Try again
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : (
            <View testID="contacts-trash-empty" style={styles.emptyState}>
              <Trash2 size={26} color={colors.textMuted} strokeWidth={1.6} />
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                Trash is empty
              </Text>
            </View>
          )
        }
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
  retentionBar: {
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 8,
  },
  retentionTextWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    minWidth: 180,
  },
  banner: {
    borderBottomWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  row: {
    gap: 10,
  },
  rowMain: {
    gap: 3,
  },
  bookHeadRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  bookDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    flexShrink: 0,
  },
  bookDotLarge: {
    width: 12,
    height: 12,
    borderRadius: 6,
    flexShrink: 0,
  },
  bookTitle: {
    flexShrink: 1,
  },
  bundleBadge: {
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  rowActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  actionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  previewBody: {
    paddingTop: 8,
  },
  previewStatus: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 8,
  },
  previewSection: {
    gap: 6,
  },
  previewSectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  groupPills: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  groupPill: {
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  previewContactList: {
    gap: 4,
  },
  previewContactRow: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingVertical: 6,
    gap: 2,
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
});
