import { Copy, FolderInput, Trash2, Users, X } from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { shadowTokenToStyle } from '@/surfaces';
import { useTheme } from '@/theme';

import {
  evaluateBulkSelectionGuards,
  type AddressBook,
  type ContactSummary,
  type GroupSummary,
} from './contacts-queries';

type ActivePicker = 'copy' | 'move' | 'group' | null;

export interface ContactsBulkBarProps {
  readonly selectedContacts: readonly ContactSummary[];
  readonly books: readonly AddressBook[];
  readonly groupsByBook: Readonly<Record<string, readonly GroupSummary[]>>;
  readonly busy: boolean;
  readonly onCopyToBook: (destinationBookId: string) => void | Promise<void>;
  readonly onMoveToBook: (destinationBookId: string) => void | Promise<void>;
  readonly onAddToGroup: (group: GroupSummary) => void | Promise<void>;
  readonly onDelete: () => void | Promise<void>;
  readonly onClearSelection: () => void;
  readonly testID?: string;
}

/**
 * Mixed-book multi-select bulk bar for the Contacts directory (#1094):
 * - Copy to Address Book…: always enabled (fans out per source book)
 * - Move to Address Book… & Delete: enabled when every selected contact is in a writable book
 * - Add to Group…: enabled only when all selected contacts belong to the same writable book
 *   (disabled with `"Select contacts from one Address Book to add to a group"` when mixed)
 * - Intentionally omits manual Contact Merge (web-only in v1)
 */
export function ContactsBulkBar({
  selectedContacts,
  books,
  groupsByBook,
  busy,
  onCopyToBook,
  onMoveToBook,
  onAddToGroup,
  onDelete,
  onClearSelection,
  testID = 'contacts-bulk-bar',
}: ContactsBulkBarProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, shadows, spacing, typography } = theme;
  const [activePicker, setActivePicker] = useState<ActivePicker>(null);

  const booksById = useMemo(() => {
    const map = new Map<string, AddressBook>();
    for (const book of books) {
      map.set(book.id, book);
    }
    return map;
  }, [books]);

  const guards = useMemo(
    () => evaluateBulkSelectionGuards(selectedContacts, booksById),
    [booksById, selectedContacts],
  );

  const writableBooks = useMemo(() => books.filter((b) => b.writable), [books]);

  const singleBookGroups = useMemo(() => {
    if (!guards.singleBookId) {
      return [];
    }
    return groupsByBook[guards.singleBookId] ?? [];
  }, [groupsByBook, guards.singleBookId]);

  if (guards.selectedCount === 0) {
    return null;
  }

  const disabledExplanations: string[] = [];
  if (guards.addToGroupDisabledReason) {
    disabledExplanations.push(guards.addToGroupDisabledReason);
  }
  if (guards.moveDisabledReason) {
    disabledExplanations.push(guards.moveDisabledReason);
  }

  const cardRadius = effectiveSurface === 'flat' ? radii.xs : radii.md;

  const handleBookPick = (bookId: string) => {
    const mode = activePicker;
    setActivePicker(null);
    if (mode === 'copy') {
      void onCopyToBook(bookId);
    } else if (mode === 'move') {
      void onMoveToBook(bookId);
    }
  };

  const handleGroupPick = (group: GroupSummary) => {
    setActivePicker(null);
    void onAddToGroup(group);
  };

  return (
    <View
      testID={testID}
      style={[
        styles.container,
        {
          backgroundColor: colors.bgElevated,
          borderColor: colors.borderStrong,
          borderRadius: cardRadius,
          margin: spacing.sm,
        },
        shadowTokenToStyle(shadows.shadowOverlay),
      ]}
    >
      {activePicker !== null ? (
        <View
          testID={`${testID}-picker`}
          style={[
            styles.pickerPanel,
            {
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.sm,
            },
          ]}
        >
          <View style={styles.pickerHeader}>
            <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
              {activePicker === 'copy'
                ? 'Copy to Address Book…'
                : activePicker === 'move'
                  ? 'Move to Address Book…'
                  : 'Add to Group…'}
            </Text>
            <Pressable
              testID={`${testID}-picker-close`}
              onPress={() => setActivePicker(null)}
              accessibilityRole="button"
              accessibilityLabel="Close picker"
              hitSlop={8}
            >
              <X size={16} color={colors.textMuted} />
            </Pressable>
          </View>

          {activePicker === 'group' ? (
            singleBookGroups.length === 0 ? (
              <Text style={[typography.caption, { color: colors.textMuted }]}>
                No Contact Groups in this Address Book yet.
              </Text>
            ) : (
              <View style={styles.pickerOptions}>
                {singleBookGroups.map((group) => (
                  <Pressable
                    key={group.id}
                    testID={`contacts-bulk-picker-group-${group.id}`}
                    onPress={() => handleGroupPick(group)}
                    accessibilityRole="button"
                    accessibilityLabel={`Add to ${group.name}`}
                    style={({ pressed }) => [
                      styles.pickerOption,
                      {
                        borderColor: colors.borderHairline,
                        borderRadius: radii.sm,
                        backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                      },
                    ]}
                  >
                    <Users size={14} color={colors.textSecondary} />
                    <Text style={[typography.secondary, { color: colors.textPrimary }]}>
                      {group.name}
                    </Text>
                  </Pressable>
                ))}
              </View>
            )
          ) : writableBooks.length === 0 ? (
            <Text style={[typography.caption, { color: colors.textMuted }]}>
              No writable Address Books available.
            </Text>
          ) : (
            <View style={styles.pickerOptions}>
              {writableBooks.map((book) => (
                <Pressable
                  key={book.id}
                  testID={`contacts-bulk-picker-book-${book.id}`}
                  onPress={() => handleBookPick(book.id)}
                  accessibilityRole="button"
                  accessibilityLabel={
                    activePicker === 'copy'
                      ? `Copy to ${book.name}`
                      : `Move to ${book.name}`
                  }
                  style={({ pressed }) => [
                    styles.pickerOption,
                    {
                      borderColor: colors.borderHairline,
                      borderRadius: radii.sm,
                      backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                    },
                  ]}
                >
                  <View
                    style={[styles.bookDot, { backgroundColor: book.color }]}
                  />
                  <Text style={[typography.secondary, { color: colors.textPrimary }]}>
                    {book.name}
                  </Text>
                </Pressable>
              ))}
            </View>
          )}
        </View>
      ) : null}

      <View style={styles.topRow}>
        <Text
          testID={`${testID}-count`}
          style={[typography.bodyMedium, { color: colors.textPrimary }]}
        >
          {`${guards.selectedCount} selected`}
        </Text>
        <Pressable
          testID={`${testID}-clear`}
          onPress={onClearSelection}
          accessibilityRole="button"
          accessibilityLabel="Clear selection"
          style={({ pressed }) => [
            styles.clearBtn,
            {
              borderRadius: radii.xs,
              backgroundColor: pressed ? colors.bgHover : 'transparent',
            },
          ]}
        >
          <X size={14} color={colors.textSecondary} />
          <Text style={[typography.caption, { color: colors.textSecondary }]}>Cancel</Text>
        </Pressable>
      </View>

      <View style={styles.actionsRow}>
        <Pressable
          testID="contacts-bulk-copy"
          disabled={busy || !guards.canCopy}
          onPress={() => setActivePicker((prev) => (prev === 'copy' ? null : 'copy'))}
          accessibilityRole="button"
          accessibilityLabel="Copy to Address Book…"
          accessibilityState={{ disabled: busy || !guards.canCopy }}
          style={({ pressed }) => [
            styles.actionButton,
            {
              borderColor: activePicker === 'copy' ? colors.selectionBorder : colors.borderHairline,
              borderRadius: radii.sm,
              backgroundColor:
                activePicker === 'copy'
                  ? colors.selectionBg
                  : pressed
                    ? colors.bgHover
                    : colors.bgCanvas,
              opacity: busy || !guards.canCopy ? 0.45 : 1,
            },
          ]}
        >
          <Copy size={14} color={colors.textPrimary} strokeWidth={1.85} />
          <Text style={[typography.caption, { color: colors.textPrimary }]} numberOfLines={1}>
            Copy…
          </Text>
        </Pressable>

        <Pressable
          testID="contacts-bulk-move"
          disabled={busy || !guards.canMove}
          onPress={() => setActivePicker((prev) => (prev === 'move' ? null : 'move'))}
          accessibilityRole="button"
          accessibilityLabel="Move to Address Book…"
          accessibilityHint={guards.moveDisabledReason ?? undefined}
          accessibilityState={{ disabled: busy || !guards.canMove }}
          style={({ pressed }) => [
            styles.actionButton,
            {
              borderColor: activePicker === 'move' ? colors.selectionBorder : colors.borderHairline,
              borderRadius: radii.sm,
              backgroundColor:
                activePicker === 'move'
                  ? colors.selectionBg
                  : pressed
                    ? colors.bgHover
                    : colors.bgCanvas,
              opacity: busy || !guards.canMove ? 0.45 : 1,
            },
          ]}
        >
          <FolderInput size={14} color={colors.textPrimary} strokeWidth={1.85} />
          <Text style={[typography.caption, { color: colors.textPrimary }]} numberOfLines={1}>
            Move…
          </Text>
        </Pressable>

        <Pressable
          testID="contacts-bulk-add-to-group"
          disabled={busy || !guards.canAddToGroup}
          onPress={() => setActivePicker((prev) => (prev === 'group' ? null : 'group'))}
          accessibilityRole="button"
          accessibilityLabel="Add to Group…"
          accessibilityHint={guards.addToGroupDisabledReason ?? undefined}
          accessibilityState={{ disabled: busy || !guards.canAddToGroup }}
          style={({ pressed }) => [
            styles.actionButton,
            {
              borderColor:
                activePicker === 'group' ? colors.selectionBorder : colors.borderHairline,
              borderRadius: radii.sm,
              backgroundColor:
                activePicker === 'group'
                  ? colors.selectionBg
                  : pressed
                    ? colors.bgHover
                    : colors.bgCanvas,
              opacity: busy || !guards.canAddToGroup ? 0.45 : 1,
            },
          ]}
        >
          <Users size={14} color={colors.textPrimary} strokeWidth={1.85} />
          <Text style={[typography.caption, { color: colors.textPrimary }]} numberOfLines={1}>
            Group…
          </Text>
        </Pressable>

        <Pressable
          testID="contacts-bulk-delete"
          disabled={busy || !guards.canDelete}
          onPress={() => {
            setActivePicker(null);
            void onDelete();
          }}
          accessibilityRole="button"
          accessibilityLabel="Delete selected contacts"
          accessibilityHint={guards.deleteDisabledReason ?? undefined}
          accessibilityState={{ disabled: busy || !guards.canDelete }}
          style={({ pressed }) => [
            styles.actionButton,
            {
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
              backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
              opacity: busy || !guards.canDelete ? 0.45 : 1,
            },
          ]}
        >
          <Trash2 size={14} color={colors.statusErr} strokeWidth={1.85} />
          <Text style={[typography.caption, { color: colors.statusErr }]} numberOfLines={1}>
            Delete
          </Text>
        </Pressable>
      </View>

      {disabledExplanations.length > 0 ? (
        <View
          testID="contacts-bulk-guard-hint"
          style={[styles.hintBox, { backgroundColor: colors.bgSubtle, borderRadius: radii.xs }]}
        >
          {disabledExplanations.map((reason) => (
            <Text key={reason} style={[typography.caption, { color: colors.textMuted }]}>
              {reason}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    borderWidth: 1,
    overflow: 'hidden',
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingTop: 10,
    paddingBottom: 6,
  },
  clearBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 4,
  },
  actionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    paddingHorizontal: 12,
    paddingBottom: 10,
  },
  actionButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 7,
    minHeight: 34,
    flexGrow: 1,
  },
  hintBox: {
    marginHorizontal: 12,
    marginBottom: 10,
    paddingHorizontal: 8,
    paddingVertical: 6,
    gap: 3,
  },
  pickerPanel: {
    borderBottomWidth: 1,
    gap: 8,
  },
  pickerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  pickerOptions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  pickerOption: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  bookDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
});
